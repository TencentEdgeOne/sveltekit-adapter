import { Adapter } from '@sveltejs/kit';

export default function plugin(): Adapter;

/**
 * Per-route ISR (Incremental Static Regeneration) config for the EdgeOne adapter.
 *
 * Declare it on a route via SvelteKit page options, e.g. in `+page.server.js`:
 *
 * ```js
 * export const config = { isr: { expiration: 3600, tags: ['posts'] } };
 * ```
 */
export interface EdgeOneISRConfig {
  /** Revalidation window in seconds. `false` caches until explicitly purged. */
  expiration: number | false;
  /** Cache tags for on-demand revalidation (POST /__edgeone_revalidate). */
  tags?: string[];
}

declare module '@sveltejs/kit' {
  interface Config {
    isr?: EdgeOneISRConfig;
  }
}
