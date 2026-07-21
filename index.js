import {
  existsSync,
  readFileSync,
  writeFileSync,
  statSync,
  realpathSync,
  mkdirSync,
  copyFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, relative, sep, join } from 'node:path';
import { nodeFileTrace } from '@vercel/nft';

/**
 * @template T
 * @template {keyof T} K
 * @typedef {Partial<Omit<T, K>> & Required<Pick<T, K>>} PartialExcept
 */

/**
 * We use a custom `Builder` type here to support the minimum version of SvelteKit.
 * @typedef {PartialExcept<import('@sveltejs/kit').Builder, 'log' | 'rimraf' | 'mkdirp' | 'config' | 'prerendered' | 'routes' | 'createEntries' | 'findServerAssets' | 'generateFallback' | 'generateEnvModule' | 'generateManifest' | 'getBuildDirectory' | 'getClientDirectory' | 'getServerDirectory' | 'getAppPath' | 'writeClient' | 'writePrerendered' | 'writePrerendered' | 'writeServer' | 'copy' | 'compress'>} Builder2_4_0
 */

const name = '@edgeone/sveltekit';

/** @type {import('./index.js').default} */
export default function () {
  return {
    name,
    /** @param {Builder2_4_0} builder */
    async adapt(builder) {
      if (!builder.routes) {
        throw new Error(
          `${name} requires @sveltejs/kit version 1.5 or higher. Please upgrade @sveltejs/kit.`,
        );
      }

      const outputDir = '.edgeone';

      // Preserve the project.json file created by `edgeone pages link`
      let projectFile = null;
      if (existsSync(`${outputDir}/project.json`)) {
        builder.log.minor('Preserve the project.json file...');
        projectFile = readFileSync(`${outputDir}/project.json`, 'utf8');
      }

      builder.rimraf(outputDir);
      builder.mkdirp(outputDir);
      if (projectFile) {
        writeFileSync(`${outputDir}/project.json`, projectFile, 'utf8');
      }

      builder.log.minor('Copying assets...');
      const assetsDir = `${outputDir}/assets${builder.config.kit.paths.base}`;
      builder.writeClient(assetsDir);
      builder.writePrerendered(assetsDir);

      builder.log.minor('Generating serverless functions...');
      const serverDir = `${outputDir}/cloud-functions/ssr-node`;
      const tmpDir = builder.getBuildDirectory('edgeone-tmp');
      builder.rimraf(tmpDir);
      builder.writeServer(`${tmpDir}/server`);

      const files = fileURLToPath(new URL('./files', import.meta.url).href);
      builder.copy(files, tmpDir, {
        replace: {
          SHIMS: './shims.js',
          MANIFEST: './manifest.js',
          SERVER: './server/index.js',
        },
      });

      writeFileSync(
        `${tmpDir}/manifest.js`,
        `export const manifest = ${builder.generateManifest({ relativePath: './server' })};\n`,
      );

      builder.log.minor('Copying dependency packages...');
      await copyDependencyPackages(builder, resolve(`${tmpDir}/handler.js`), serverDir);

      builder.log.minor('Writing edgeone config file...');
      writeEdgeOneConfig(builder, serverDir);

      builder.log.minor('Writing ISR manifests...');
      writeIsrManifests(builder, serverDir);

      // clear tmp dir
      builder.rimraf(tmpDir);
    },
    supports: {
      read: () => true,
      instrumentation: () => false,
    },
  };
}

/**
 * @param {Builder2_4_0} builder
 * @param {string} entry
 * @param {string} dir
 */
async function copyDependencyPackages(builder, entry, dir) {
  let base = entry;
  while (base !== (base = dirname(base)));

  const traced = await nodeFileTrace([entry], { base });

  /** @type {Map<string, string[]>} */
  const resolutionFailures = new Map();
  traced.warnings.forEach((error) => {
    // pending https://github.com/vercel/nft/issues/284
    if (error.message.startsWith('Failed to resolve dependency node:')) return;

    // parse errors are likely not js and can safely be ignored,
    // such as this html file in "main" meant for nw instead of node:
    // https://github.com/vercel/nft/issues/311
    if (error.message.startsWith('Failed to parse')) return;

    if (error.message.startsWith('Failed to resolve dependency')) {
      const match = /Cannot find module '(.+?)' loaded from (.+)/;
      const [, module, importer] = match.exec(error.message) ?? [, error.message, '(unknown)'];

      if (!resolutionFailures.has(importer)) {
        resolutionFailures.set(importer, []);
      }

      /** @type {string[]} */ (resolutionFailures.get(importer)).push(module);
    } else {
      throw error;
    }
  });

  if (resolutionFailures.size > 0) {
    const cwd = process.cwd();
    builder.log.warn(
      'Warning: The following modules failed to locate dependencies that may (or may not) be required for your app to work:',
    );

    for (const [importer, modules] of resolutionFailures) {
      console.error(`  ${relative(cwd, importer)}`);
      for (const module of modules) {
        console.error(`    - \u001B[1m\u001B[36m${module}\u001B[39m\u001B[22m`);
      }
    }
  }

  const files = Array.from(traced.fileList);

  // find common ancestor directory
  /** @type {string[]} */
  let commonParts = files[0]?.split(sep) ?? [];

  for (let i = 1; i < files.length; i += 1) {
    const file = files[i];
    const parts = file.split(sep);

    for (let j = 0; j < commonParts.length; j += 1) {
      if (parts[j] !== commonParts[j]) {
        commonParts = commonParts.slice(0, j);
        break;
      }
    }
  }

  const ancestor = base + commonParts.join(sep);

  for (const file of traced.fileList) {
    const source = base + file;
    const dest = join(dir, relative(ancestor, source));

    const stats = statSync(source);
    const isDir = stats.isDirectory();

    const realpath = realpathSync(source);

    try {
      mkdirSync(dirname(dest), { recursive: true });
    } catch (error) {
      builder.log.warn(`Failed to create ${dirname(dest)}: ${error.message}`);
    }

    if (!isDir) {
      try {
        copyFileSync(realpath, dest);
      } catch (error) {
        builder.log.warn(`Failed to copy ${file}: ${error.message}`);
      }
    }
  }

  const fn = `import { handler } from './${relative(base + ancestor, entry)}';\n\nexport default handler;\n`;
  writeFileSync(`${dir}/handler.js`, fn, 'utf8');

  writeFileSync(`${dir}/package.json`, JSON.stringify({ type: 'module' }), 'utf8');
}

/**
 * @param {Builder2_4_0} builder
 * @param {string} serverDir
 */
async function writeEdgeOneConfig(builder, serverDir) {
  /**
   * @type {{ src: string; status: number; headers: { Location: string; }}[]}
   */
  const prerenderedRedirects = [];
	for (let [src, redirect] of builder.prerendered.redirects) {
		if (src.replace(/\/$/, '') === redirect.location.replace(/\/$/, '')) {
			// ignore the extreme edge case of a `/foo` -> `/foo/` redirect,
			// which would only arise if the response was generated by a
			// `handle` hook or outside the app altogether (since you
			// can't declaratively create both routes)
		} else {
			// redirect both `/foo` and `/foo/` to `redirect.location`
			src = src.replace(/\/?$/, '/?');
		}

		prerenderedRedirects.push({
			src: anchorRegex(src),
			status: redirect.status,
      headers: { Location: redirect.location },
		});
	}
	for (const [path] of builder.prerendered.pages) {
		if (path !== '/') {
			/** @type {string | undefined} */
			let counterpartRoute = path + '/';

			if (path.endsWith('/')) {
				counterpartRoute = path.slice(0, -1);
			}

      prerenderedRedirects.push({
        src: anchorRegex(counterpartRoute),
        status: 308,
        headers: { Location: path },
      });
		}
	}

  /**
   * @type Record<string, any>[]}
   */
  const routes = [
    ...prerenderedRedirects,
    {
      src: `/${builder.getAppPath()}/immutable/.+`,
      headers: {
				'cache-control': 'public, immutable, max-age=31536000',
			},
    },
    {
      handle: 'filesystem',
    },
  ];

  for (const route of builder.routes) {
    if (isPrerendered(route)) {
      continue;
    }

    const patternSrc = patternToSrc(route.pattern.toString());
    const regexPath = `${patternSrc}(${patternSrc.endsWith('/') ? '' : '/'}__data.json)?`;
    routes.push({
      src: regexPath,
    });
  }

  // add fallback route
  routes.push({
    src: '/.*',
  });

  const config = {
    version: 3,
    routes,
  };
  writeFileSync(`${serverDir}/config.json`, JSON.stringify(config, null, 2), 'utf8');
}

/**
 * Emit ISR metadata consumed by the runtime handler (src/isr.js):
 *   - isr-manifest.json : [{ src, revalidate, tags }] — which routes the edge caches, and for how long
 *   - tag-manifest.json : { tag: [routeIds] } — reverse index for on-demand tag revalidation
 *
 * ISR is declared per route via `export const config = { isr: { expiration, tags } }`.
 * `expiration: false` (or omitted number) => cache until explicitly purged.
 * @param {Builder2_4_0} builder
 * @param {string} serverDir
 */
function writeIsrManifests(builder, serverDir) {
  /** @type {{ src: string; revalidate: number | false; tags: string[]; path: string; score: number }[]} */
  const entries = [];

  for (const route of builder.routes) {
    if (isPrerendered(route)) continue;

    const isr = route.config && route.config.isr;
    if (!isr) continue;

    const expiration = 'expiration' in isr ? isr.expiration : isr.revalidate;
    const revalidate = typeof expiration === 'number' ? expiration : false;
    const tags = Array.isArray(isr.tags) ? isr.tags.map(String).filter(Boolean) : [];

    // Score so the runtime's first-match wins the MOST specific pattern:
    // catch-all (`[...rest]`) last, deeper paths first, fewer dynamic segments preferred.
    const id = route.id || '';
    const segs = id.split('/').filter(Boolean);
    const dynamicCount = segs.filter((s) => s.includes('[')).length;
    const score = (id.includes('[...') ? -10000 : 0) + segs.length * 10 - dynamicCount;

    entries.push({
      // Use the raw route regex source so the runtime can match the pathname exactly.
      src: route.pattern.source,
      revalidate,
      tags,
      path: route.id,
      score,
    });
  }

  entries.sort((a, b) => b.score - a.score);

  /** @type {Record<string, string[]>} */
  const tags = {};
  for (const entry of entries) {
    for (const tag of entry.tags) {
      if (!tags[tag]) tags[tag] = [];
      if (!tags[tag].includes(entry.path)) tags[tag].push(entry.path);
    }
  }

  writeFileSync(
    `${serverDir}/isr-manifest.json`,
    JSON.stringify({ version: 1, routes: entries.map(({ src, revalidate, tags }) => ({ src, revalidate, tags })) }, null, 2),
    'utf8',
  );
  writeFileSync(`${serverDir}/tag-manifest.json`, JSON.stringify({ version: 1, tags }, null, 2), 'utf8');
  builder.log.minor(
    `ISR: ${entries.length} route(s), ${Object.keys(tags).length} cache tag(s)`,
  );
}

/** @param {import('@sveltejs/kit').RouteDefinition} route */
function isPrerendered(route) {
	return (
		route.prerender === true ||
		(route.prerender === 'auto' && route.segments.every((segment) => !segment.dynamic))
	);
}

/**
 * Adjusts the stringified route regex for EdgeOne's routing system
 * @param {string} pattern stringified route regex
 */
function patternToSrc(pattern) {
  let src = pattern
    // remove leading / and trailing /?$/
    .slice(1, -5)
    // replace escaped \/ with /
    .replace(/\\\//g, '/');

  if (src === '') {
    src = '^/';
  }

  // Replace unsupported regex
  src = src.replace(/\(\?:\/\((.+?)\)\)/g, '(/$1)');
  src = src.replace(/\[\^\]\*/g, '.*');

  return src;
}

/**
 * Ensures a regex string is anchored with ^ at the start and $ at the end
 * @param {string} src
 */
function anchorRegex(src) {
  return `${src.startsWith('^') ? '' : '^'}${src}${src.endsWith('$') ? '' : '$'}`;
}
