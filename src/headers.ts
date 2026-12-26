// headers.ts — the response headers every origin sends, and the CSP they share.
//
// A `next.config.ts` can import this because every subpath has a `default`
// condition: Next resolves a config's imports the way `require` does, and Node
// 24 loads the ESM module there unchanged. `frame-src` and the sanitiser's
// `DEFAULT_IFRAME_HOSTS` are one list read twice, so an embed the sanitiser
// keeps is never one the policy then blocks.
//
// Zero imports, so a config pays for nothing it does not use. `withWikiDefaults`
// is here for the same reason: next.config.ts is its only caller.

import { createHash } from 'node:crypto';

/** A header as Next's `headers()` wants it. */
export interface HeaderEntry {
  key: string;
  value: string;
}

/**
 * The embed hosts the editor's iframe, YouTube, tweet and map nodes produce:
 * the sanitiser's default `iframeHosts` and the default `frame-src`, so an
 * embed that clears one clears the other.
 */
export const DEFAULT_IFRAME_HOSTS: readonly string[] = [
  'www.youtube.com', 'youtube.com',
  'www.youtube-nocookie.com', 'youtube-nocookie.com',
  'platform.twitter.com',
  'www.google.com', 'maps.google.com',
  'embed.apple.com', 'maps.apple.com',
];

/** `frame-src` sources for a host list — the one a sanitiser was given. @internal */
const frameSources = (hosts: readonly string[] = DEFAULT_IFRAME_HOSTS): string[] =>
  hosts.length ? hosts.map(h => `https://${h}`) : ["'none'"];

/** CSP directive names this builder writes, in the order it writes them. */
export type CspDirective =
  | 'default-src' | 'base-uri' | 'object-src' | 'frame-ancestors' | 'form-action'
  | 'script-src' | 'style-src' | 'font-src' | 'img-src' | 'media-src'
  | 'connect-src' | 'frame-src' | 'worker-src' | 'manifest-src';

/**
 * The policy all four origins shared line for line. Everything a site adds is
 * a source list it hands `contentSecurityPolicy`, which replaces the default
 * for that directive rather than appending, so a reader sees the whole list.
 *
 * @internal
 */
const BASE_CSP: Readonly<Partial<Record<CspDirective, readonly string[]>>> = {
  'default-src': ["'self'"],
  'base-uri': ["'self'"],
  'object-src': ["'none'"],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'"],
  // Next's hydration scripts are inline. A nonce removes this, and a nonce
  // makes every page it covers render per request, so an origin that wants one
  // takes it on its dynamic routes only.
  'script-src': ["'self'", "'unsafe-inline'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'font-src': ["'self'", 'data:'],
  'img-src': ["'self'", 'data:'],
  'connect-src': ["'self'"],
  'frame-src': frameSources(),
};

/** A `'sha256-…'` source for one inline script's body, so a nonced policy still runs it. */
const scriptHash = (body: string): string => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;

/**
 * The policy string: `BASE_CSP` with each directive in `directives` replacing
 * its default. An empty list drops the directive. With a `nonce`, `script-src`
 * is that nonce and the hashes of `inlineScripts` instead of `'unsafe-inline'`:
 * the per-request policy an origin sets in its proxy, which Next reads from
 * the request's `content-security-policy` header to nonce its own scripts.
 */
export function contentSecurityPolicy(
  directives: Partial<Record<CspDirective, readonly string[]>> = {},
  { nonce, inlineScripts = [] }: { nonce?: string | null; inlineScripts?: readonly string[] } = {},
): string {
  const scripts = nonce
    ? { 'script-src': ["'self'", `'nonce-${nonce}'`, ...inlineScripts.map(scriptHash)] }
    : {};
  return Object.entries({ ...BASE_CSP, ...directives, ...scripts })
    .filter(([, sources]) => sources?.length)
    .map(([name, sources]) => `${name} ${sources!.join(' ')}`)
    .join('; ');
}

/**
 * The six headers every route sends, plus the policy when one is given.
 *
 * Pass the policy only where it is enforced — production. Next's dev runtime
 * is inline and `eval`, so every origin here exempts dev, and the switch is the
 * caller's because only the caller knows what dev means for it. An origin that
 * sets its policy per request (a nonce) passes none.
 */
function securityHeaders(csp?: string | null): HeaderEntry[] {
  return [
    ...(csp ? [{ key: 'Content-Security-Policy', value: csp }] : []),
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    { key: 'X-DNS-Prefetch-Control', value: 'on' },
  ];
}

/**
 * The host this project's Blob store serves public files from: its id,
 * lowercased, so store_AbC… serves from abc….public.blob.vercel-storage.com.
 * Null where `BLOB_STORE_ID` is unset.
 */
export function blobStoreHost(): string | null {
  const id = process.env.BLOB_STORE_ID?.replace(/^store_/, '').toLowerCase();
  return id ? `${id}.public.blob.vercel-storage.com` : null;
}

/** The parts of a Next config `withWikiDefaults` fills in. */
interface WikiNextConfig {
  distDir?: string;
  poweredByHeader?: boolean;
  experimental?: object;
  images?: object & { remotePatterns?: readonly unknown[] };
  headers?: () => Promise<unknown[]> | unknown[];
  rewrites?: () => Promise<WikiRewrites> | WikiRewrites;
}

/** A Next `rewrites()` answer: a bare list (run after the file system) or the three phases. */
type WikiRewrites = unknown[] | { beforeFiles?: unknown[]; afterFiles?: unknown[]; fallback?: unknown[] };

/** The OpenAPI document at the bare path an agent guesses beside `/.well-known/openapi.json`. */
const OPENAPI_REWRITE = { source: '/openapi.json', destination: '/.well-known/openapi.json' };

/**
 * An app's Next config with the settings every app here shares:
 *
 * - `distDir` from `STUDIO_DIST_DIR`, set only by radix-studio's renders, which
 *   boot a second dev server beside the running one, and Next allows one per
 *   distDir.
 * - `turbopackFileSystemCacheForBuild: false`. Next 16.3 turns Turbopack's
 *   build cache on and Vercel restores it from the last deployment, which can
 *   ship a stale stylesheet.
 * - `agentUpgrade: false`, so `next dev` writes no upgrade block into AGENTS.md,
 *   and no `x-powered-by`, which only names the stack.
 * - AVIF before WebP from the image optimiser, three widths per kind and a month
 *   in its cache: each width a srcset names is its own billed transformation
 *   and cache write. It suits a picture whose address changes with its content.
 * - The optimiser fetches from the project's own Blob store, `blobStoreHost()`,
 *   and from the `remotePatterns` the app adds.
 * - `securityHeaders` on every route, with `csp` enforced in production only:
 *   Next's dev runtime is inline and `eval`. An origin that sets its policy
 *   per request (a nonce) passes none.
 * - `/openapi.json` rewritten to `/.well-known/openapi.json` ahead of the file
 *   system, so the spec answers at both paths S10 publishes it at.
 *
 * Anything else the app sets wins, and its own `headers()` follow these; its
 * `rewrites()`, in either form, keep their phases with this one first in
 * `beforeFiles`. Pass `NextConfig` as `T` so the object is typed as Next's own
 * config.
 */
export function withWikiDefaults<T extends WikiNextConfig>(config: T, { csp }: { csp?: string } = {}): T {
  const store = blobStoreHost();
  return {
    ...(process.env.STUDIO_DIST_DIR ? { distDir: process.env.STUDIO_DIST_DIR } : {}),
    poweredByHeader: false,
    ...config,
    experimental: { turbopackFileSystemCacheForBuild: false, agentUpgrade: false, ...config.experimental },
    images: {
      formats: ['image/avif', 'image/webp'],
      deviceSizes: [640, 1080, 1920],
      imageSizes: [96, 256, 384],
      minimumCacheTTL: 31 * 24 * 60 * 60,
      ...config.images,
      remotePatterns: [...(store ? [{ protocol: 'https', hostname: store }] : []), ...(config.images?.remotePatterns ?? [])],
    },
    async headers() {
      return [
        { source: '/:path*', headers: securityHeaders(process.env.NODE_ENV === 'production' ? csp : null) },
        ...((await config.headers?.()) ?? []),
      ];
    },
    async rewrites() {
      const own = (await config.rewrites?.()) ?? {};
      const phases = Array.isArray(own) ? { afterFiles: own } : own;
      return { ...phases, beforeFiles: [OPENAPI_REWRITE, ...(phases.beforeFiles ?? [])] };
    },
  };
}
