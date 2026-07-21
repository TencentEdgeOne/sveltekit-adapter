/**
 * ISR (Incremental Static Regeneration) runtime for the EdgeOne SvelteKit adapter.
 *
 * ISR on EdgeOne is a "CDN cache + purge" model. This module:
 *   - reads the build-time isr-manifest.json / tag-manifest.json,
 *   - tags matching origin responses with `eo-cdn-cache-control` / `cache-tag`
 *     so the edge caches + revalidates them (time-based ISR),
 *   - purges the edge cache on demand via the EdgeOne purge API.
 *
 * ISR is declared per route via SvelteKit page options:
 *   export const config = { isr: { expiration: 3600, tags: ['posts'] } };
 * `expiration: false` caches until explicitly purged.
 *
 * This file is bundled into handler.js by rollup (it is not an external).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import process from 'node:process';

const ISR_SWR_WINDOW = 31536000; // 1 year stale-while-revalidate window
export const REVALIDATE_ENDPOINT = '/__edgeone_revalidate';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Candidate locations for a manifest file (bundle root may be an ancestor of this module).
 * @param {string} filename */
function manifestCandidates(filename) {
  const candidates = [resolve(process.cwd(), filename)];
  let dir = __dirname;
  for (let i = 0; i < 10; i++) {
    candidates.push(resolve(dir, filename));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return candidates;
}

/**
 * @param {string} filename
 * @param {any} fallback
 */
function loadJson(filename, fallback) {
  for (const candidate of manifestCandidates(filename)) {
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf-8'));
      } catch {
        // try next candidate
      }
    }
  }
  return fallback;
}

/** @type {{ re: RegExp, revalidate: number | false, tags: string[] }[] | null} */
let _isrRoutes = null;
function getIsrRoutes() {
  if (_isrRoutes) return _isrRoutes;
  _isrRoutes = [];
  const manifest = loadJson('isr-manifest.json', { version: 1, routes: [] });
  for (const r of manifest?.routes || []) {
    if (!r?.src) continue;
    try {
      _isrRoutes.push({
        re: new RegExp(r.src),
        revalidate: r.revalidate,
        tags: Array.isArray(r.tags) ? r.tags : [],
      });
    } catch {
      // skip invalid pattern
    }
  }
  return _isrRoutes;
}

/** @type {{ version: number, tags: Record<string, string[]> } | null} */
let _tagManifest = null;
function getTagManifest() {
  if (!_tagManifest) _tagManifest = loadJson('tag-manifest.json', { version: 1, tags: {} });
  return _tagManifest;
}

/** Real user-facing host. EdgeOne rewrites Host to the origin; the real host is in `eo-pages-host`.
 * @param {any} req */
function getRealHost(req) {
  const h = req?.headers || {};
  return h['eo-pages-host'] || h['host'] || process.env.SITE_HOST || '';
}

/** Expand cache tags to concrete paths (unknown tag -> treated as a path).
 * @param {string[]} tags */
function expandTagsToPaths(tags) {
  const manifest = getTagManifest();
  /** @type {Set<string>} */
  const paths = new Set();
  for (const tag of tags) {
    const mapped = manifest?.tags?.[tag];
    if (Array.isArray(mapped) && mapped.length) {
      for (const p of mapped) paths.add(p);
    } else {
      paths.add(tag);
    }
  }
  return Array.from(paths);
}

/** Purge the EdgeOne CDN cache for a set of paths on the given host.
 * @param {string[]} paths
 * @param {string} host */
async function purgeEdgeCache(paths, host) {
  if (!paths || paths.length === 0) return { purged: 0 };
  if (!host) {
    console.error('[sveltekit] Cannot purge: no host (eo-pages-host header or SITE_HOST env)');
    return { purged: 0, error: 'no-host' };
  }

  // Only concrete paths can be purged as URLs. Route patterns (containing
  // dynamic segments like `**`, `:id`, `[id]`) can't be expanded to a single
  // URL here — skip them and warn so tag revalidation of dynamic routes is
  // done with explicit concrete paths instead.
  /** @param {unknown} p */
  const isConcrete = (p) => typeof p === 'string' && !/[*:\[\]]/.test(p);
  const skipped = paths.filter((p) => !isConcrete(p));
  if (skipped.length) {
    console.warn(
      '[sveltekit] Skipped non-concrete purge target(s) — pass explicit paths to revalidate dynamic routes:',
      skipped,
    );
  }

  const fullUrls = paths
    .filter(isConcrete)
    .map((p) => `https://${host}${p.startsWith('/') ? p : `/${p}`}`);

  if (fullUrls.length === 0) return { purged: 0, skipped };

  const endpoint =
    process.env.IS_MAINLAND === 'true'
      ? 'https://pages-api.cloud.tencent.com/eo/pages/hook/eo_purge'
      : 'https://pages-api.edgeone.ai/eo/pages/hook/eo_purge?site=intl';

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        RequestId: `purge-${Date.now()}`,
        Token: process.env.PURGE_TOKEN,
        paths: fullUrls,
      }),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      console.error(`[sveltekit] Purge API non-JSON (${res.status}): ${text.slice(0, 200)}`);
      return { purged: 0, error: 'bad-response' };
    }
    if (data?.error) {
      console.error('[sveltekit] Purge API error:', JSON.stringify(data.error));
      return { purged: 0, error: data.error };
    }
    return { purged: fullUrls.length, urls: fullUrls };
  } catch (error) {
    console.error('[sveltekit] Purge request failed:', error?.message || error);
    return { purged: 0, error: String(error?.message || error) };
  }
}

/**
 * Apply ISR CDN cache headers to a response if the path matches an ISR route.
 * Only cacheable GET/HEAD 200 responses are tagged. Returns the response.
 * @param {Response} response
 * @param {string} pathname
 * @param {string} method
 */
export function applyIsr(response, pathname, method) {
  if (method !== 'GET' && method !== 'HEAD') return response;
  if (response.status !== 200) return response;
  // Never CDN-cache a personalized response (Set-Cookie) — it would be shared
  // across users. Such responses stay dynamic.
  if (response.headers.has('set-cookie')) return response;
  // Respect an explicit "don't share" directive set by the app at runtime.
  if (/no-store|private/i.test(response.headers.get('cache-control') || '')) return response;

  // Client-side navigation fetches `<route>/__data.json`; match it to the page
  // route so the data response is cached with the same window as its page.
  const matchPath = pathname.replace(/\/__data\.json$/, '') || '/';

  for (const route of getIsrRoutes()) {
    if (!route.re.test(matchPath)) continue;

    const revalidate = typeof route.revalidate === 'number' ? route.revalidate : ISR_SWR_WINDOW;
    try {
      response.headers.set(
        'eo-cdn-cache-control',
        `s-maxage=${revalidate}, stale-while-revalidate=${ISR_SWR_WINDOW}, durable`,
      );
      if (!response.headers.has('cache-control')) {
        response.headers.set('cache-control', 'public, max-age=0, must-revalidate');
      }
      if (route.tags.length > 0) {
        response.headers.set('cache-tag', route.tags.join(','));
      }
    } catch {
      // headers immutable — ignore, ISR simply won't apply
    }
    break;
  }
  return response;
}

/**
 * Handle POST /__edgeone_revalidate — on-demand purge.
 * Body: { token?, tags?: string[], paths?: string[] }
 * @param {import('node:http').IncomingMessage} req
 * @param {string} body
 * @returns {Promise<Response>}
 */
export async function handleRevalidate(req, body) {
  const token = process.env.PURGE_TOKEN;
  // Secure by default: without a configured token the endpoint is disabled,
  // so it can't be used as an open trigger for outbound purge requests.
  if (!token) {
    return new Response(JSON.stringify({ revalidated: false, error: 'purge-not-configured' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  /** @type {{ token?: string, tags?: string[], paths?: string[] }} */
  let payload = {};
  try {
    payload = body ? JSON.parse(body) : {};
  } catch {
    // ignore
  }

  const provided = payload.token || req?.headers?.['x-revalidate-token'];
  if (provided !== token) {
    return new Response(JSON.stringify({ revalidated: false, error: 'invalid-token' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const tags = Array.isArray(payload.tags) ? payload.tags : [];
  const explicitPaths = Array.isArray(payload.paths) ? payload.paths : [];
  const paths = Array.from(new Set([...expandTagsToPaths(tags), ...explicitPaths]));

  const result = await purgeEdgeCache(paths, getRealHost(req));
  return new Response(JSON.stringify({ revalidated: !result.error, ...result }), {
    status: result.error ? 500 : 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
