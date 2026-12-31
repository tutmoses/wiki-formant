// crawlers.ts — one roster of AI crawler tokens, for every surface that needs it.
//
// The proxy counts an "AI Bot Visit" by user-agent substring, `robots.ts` gives
// each agent its own group, and `next.config.ts` holds a streamed `<head>` for
// them (`AI_FETCHERS`). All read this one roster. The proxy also counts any
// agent reading the machine surface, roster or not.
//
// One difference between the uses is deliberate. `Applebot-Extended`
// never fetches a page: it is a robots.txt-only token that Applebot consults
// before using already-crawled data for AI, so counting it would count nothing.
// That belongs in robots and not in the matcher, and it is declared here.
//
// Every other token appears in all, because a crawler obeys only its
// most-specific matching group: an agent with no group of its own falls through
// to `*` and is granted whatever that grants.

import type { Tracker } from './analytics.js';
import { accepts } from './http.js';
import type { HeaderReader } from './rate-limit.js';

export interface AiCrawler {
  /** Matched as a substring of the User-Agent, and the robots.txt token. */
  token: string;
  /** Event label. Several tokens deliberately share one. */
  label: string;
  /**
   * False for a robots.txt-only token that never issues a request. Such a token
   * still needs its group — that is the entire point of it — but matching it in
   * a proxy counts a visit that cannot happen.
   */
  fetches: boolean;
}

/**
 * Order is significant: `detectAiBot` returns the first token the user agent
 * contains, so a token that is a substring of another must come after it.
 *
 * @internal
 */
const AI_CRAWLERS: readonly AiCrawler[] = [
  { token: 'GPTBot', label: 'GPTBot', fetches: true },
  { token: 'ChatGPT-User', label: 'ChatGPT', fetches: true },
  { token: 'OAI-SearchBot', label: 'OAISearchBot', fetches: true },
  { token: 'ClaudeBot', label: 'ClaudeBot', fetches: true },
  { token: 'Claude-Web', label: 'ClaudeBot', fetches: true },
  { token: 'Claude-User', label: 'ClaudeUser', fetches: true },
  { token: 'Claude-SearchBot', label: 'ClaudeSearchBot', fetches: true },
  { token: 'PerplexityBot', label: 'PerplexityBot', fetches: true },
  { token: 'Perplexity-User', label: 'PerplexityUser', fetches: true },
  { token: 'Amazonbot', label: 'Amazonbot', fetches: true },
  // Like Applebot-Extended, this is a preference token rather than a fetcher —
  // Googlebot does the crawling. It is kept matchable because every proxy in the
  // workspace already matched it, and a token that never arrives costs nothing.
  { token: 'Google-Extended', label: 'GoogleExtended', fetches: true },
  { token: 'Bytespider', label: 'Bytespider', fetches: true },
  { token: 'CCBot', label: 'CCBot', fetches: true },
  { token: 'cohere-ai', label: 'CohereBot', fetches: true },
  { token: 'Meta-ExternalAgent', label: 'MetaExternalAgent', fetches: true },
  { token: 'Meta-ExternalFetcher', label: 'MetaExternalFetcher', fetches: true },
  { token: 'MistralAI-User', label: 'MistralAI', fetches: true },
  { token: 'DuckAssistBot', label: 'DuckAssistBot', fetches: true },
  { token: 'Applebot-Extended', label: 'AppleExtended', fetches: false },
];

/**
 * The tokens of the crawlers that fetch pages, to match in a user agent: what
 * an app that streams its metadata adds to Next's `htmlLimitedBots`, so an AI
 * crawler finds the `<title>` in `<head>`.
 */
export const AI_FETCHERS: readonly string[] = AI_CRAWLERS.filter(c => c.fetches).map(c => c.token);

/** The event label for a user agent, or null when it is not a known crawler. @internal */
function detectAiBot(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null;
  for (const crawler of AI_CRAWLERS) {
    if (crawler.fetches && userAgent.includes(crawler.token)) return crawler.label;
  }
  return null;
}

/**
 * Structurally what Next's `MetadataRoute.Robots['rules']` wants, without
 * importing Next: this package does not depend on Next and is not going to for
 * a shape that is three optional string fields.
 */
export interface RobotsGroup {
  userAgent: string;
  allow?: string | string[];
  disallow?: string | string[];
}

/**
 * The agent surface an S10 origin serves, with its MCP endpoint, allowed in
 * every group. A path missing from one group is an endpoint the origin
 * advertises and then closes to the callers it named.
 *
 * @internal
 */
const AGENT_SURFACE_PATHS: readonly string[] = [
  '/llms.txt',
  '/openapi.json',
  '/.well-known/',
];

/**
 * The React Server Components payload a `<Link>` prefetches. A crawler that
 * renders a page runs those prefetches too — 43% of Googlebot's requests on
 * one wiki, against 10% for HTML — and nothing that reads robots.txt can use
 * one. Every group gets it.
 *
 * @internal
 */
const RSC_DISALLOW: readonly string[] = ['/*?_rsc=', '/*&_rsc='];

/** The search engines that get the HTML site and none of its twins. @internal */
const SEARCH_ENGINES: readonly string[] = ['Googlebot', 'Bingbot'];

/** The same engines in a user agent, where Bing writes itself `bingbot`. */
const SEARCH_ENGINE = new RegExp(SEARCH_ENGINES.join('|'), 'i');

/**
 * Every group robots.txt needs: the wildcard, one per AI crawler, one per
 * search engine.
 *
 * Every named agent gets an explicit `disallow`. Omitting it is the failure the
 * comment in all three `robots.ts` files warned about and all three then
 * committed for five agents: a named group that disallows nothing grants that
 * agent everything, because it stops matching `*` the moment it matches itself.
 *
 * The search-engine groups exist because `*` keeps the machine surface open to
 * an agent the origin has never heard of, which is right for an agent and wrong
 * for Google: a `.md` twin or its JSON is a page it already has in another
 * format. The homepage's twin is the exception: the homepage links it, and a
 * linked URL that robots.txt closes is indexed without its `noindex` ever being
 * read, so `/index.md` stays open and drops out by its header.
 */
export function crawlerRules(opts: {
  allow: string | string[];
  disallow: string | string[];
  /** Beyond `AGENT_SURFACE_PATHS` and `mcpPath`, which every group gets regardless. */
  aiAllow?: string | string[];
  /** The origin's MCP endpoint. Defaults to `/api/mcp`. */
  mcpPath?: string;
  /** What search engines are refused beyond `disallow`. `/*.md$` always is, `/index.md` excepted. */
  searchDisallow?: string | string[];
}): RobotsGroup[] {
  const aiAllow = [...new Set([...[opts.aiAllow ?? []].flat(), opts.mcpPath ?? '/api/mcp', ...AGENT_SURFACE_PATHS])];
  const disallow = [...new Set([...[opts.disallow].flat(), ...RSC_DISALLOW])];
  const searchDisallow = [...new Set([...disallow, '/*.md$', ...[opts.searchDisallow ?? []].flat()])];
  return [
    // `aiAllow` rides on the default group too, not only on the named roster.
    // The agent surface an origin advertises has to be reachable by a caller it
    // has never heard of: two origins here disallowed `/api/` under `*` while
    // their own agent card named `/api/mcp`, so an MCP client that identified
    // honestly as itself was told the endpoint was off limits. The roster is
    // for indexing policy, not for hiding a documented endpoint.
    { userAgent: '*', allow: [...new Set([...[opts.allow].flat(), ...aiAllow])], disallow },
    ...AI_CRAWLERS.map(({ token: userAgent }) => ({ userAgent, allow: aiAllow, disallow })),
    ...SEARCH_ENGINES.map(userAgent => ({ userAgent, allow: ['/', '/index.md$'], disallow: searchDisallow })),
  ];
}

/**
 * What only an agent asks for: a markdown twin, an `llms` export, the OpenAPI
 * document, a well-known descriptor. MCP is left out, since "MCP Call" counts it.
 */
const AGENT_ONLY = /\.md$|^\/llms[\w-]*\.txt$|^\/openapi\.json$|^\/\.well-known\//;

/** A browser's user agent, or one posing as it: `Mozilla/…` with no product after `compatible;`, all `digest` could call it. */
const BROWSER = /^Mozilla\/(?!.*compatible;)/;

/**
 * Count an agent's visit from a proxy, without holding up its response: a
 * crawler on the roster wherever it goes, and anything but a search engine
 * that asks for what only agents read, since most agents are on no roster.
 * The user agent is kept beside the label, so `digest` can name an agent the
 * roster does not know and leave out the site's own.
 *
 * An agent is one address and user agent a day, so a caller under a browser's
 * name is counted only where its `Accept` names `text/markdown`, which no
 * browser sends and no link leads to. The address of a twin is not enough from
 * it: a scraper that changes address and browser at every request asks for the
 * same, and each request would be an agent. `text/plain` is no request for
 * markdown here, since link crawlers list it on every page.
 *
 * `load` is a dynamic import of the module that records it, because that
 * module pulls in a database client, and a static import would load it for
 * every request the proxy sees, bots or not. Returns whether the request was
 * counted.
 */
export function trackAiBot(
  request: { url: string; headers: HeaderReader },
  event: { waitUntil(promise: Promise<unknown>): void },
  load: () => Promise<Pick<Tracker, 'trackEvent'>>,
): boolean {
  const ua = request.headers.get('user-agent') ?? '';
  const bot = detectAiBot(ua);
  const agent =
    bot !== null ||
    (!!ua &&
      !SEARCH_ENGINE.test(ua) &&
      (accepts(request, 'text/markdown') || (!BROWSER.test(ua) && AGENT_ONLY.test(new URL(request.url).pathname))));
  if (agent) {
    const props = { ...(bot ? { bot } : {}), ua: ua.slice(0, 80) };
    event.waitUntil(load().then(m => m.trackEvent('AI Bot Visit', request.url, props, request.headers)));
  }
  return agent;
}
