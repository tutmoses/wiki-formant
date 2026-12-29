// maps.ts — turn a map URL a human pasted into one an <iframe> will accept.
//
// Pure string work over Google and Apple Maps URL shapes. The shortener hop at
// the bottom is the one part that makes a request.

import type { Command, Editor } from '@tiptap/core';

export interface MapCoords {
  lat: number;
  lon: number;
  zoom?: number | undefined;
}

/** A plain embed URL for a coordinate pair. */
function mapsEmbedUrl(lat: number, lon: number, zoom = 15): string {
  return `https://maps.google.com/maps?q=${lat},${lon}&z=${zoom}&output=embed`;
}

/**
 * Dig a coordinate pair out of a maps URL. Four shapes in descending
 * specificity: the `@lat,lon,zoom` path segment, a `/search/lat,lon`, the
 * `!3d…!4d…` data blob, and finally an `ll`/`sll` query parameter.
 *
 * @internal
 */
function extractCoordsFromUrl(url: string): MapCoords | null {
  const coords = url.match(/@(-?\d+\.?\d*),(-?\d+\.?\d*),?(\d+\.?\d*)?z?/);
  if (coords) return { lat: +coords[1]!, lon: +coords[2]!, zoom: coords[3] ? +coords[3] : undefined };

  const search = url.match(/\/search\/(-?\d+\.?\d*),[\s+]*(-?\d+\.?\d*)/);
  if (search) return { lat: +search[1]!, lon: +search[2]! };

  const data = url.match(/!3d(-?\d+\.?\d*)!4d(-?\d+\.?\d*)/);
  if (data) return { lat: +data[1]!, lon: +data[2]! };

  try {
    const params = new URL(url).searchParams;
    const ll = params.get('ll') ?? params.get('sll');
    if (ll) {
      const [lat, lon] = ll.split(',').map(Number);
      if (lat !== undefined && lon !== undefined && !isNaN(lat) && !isNaN(lon)) return { lat, lon };
    }
  } catch {
    /* not a valid URL */
  }
  return null;
}

/**
 * An embeddable URL for `url`, or null when it is not a map link this
 * understands. Already-embeddable URLs pass through untouched.
 */
export function toMapEmbedUrl(url: string): string | null {
  if (/google\.[a-z.]+\/maps\/embed/.test(url)) return url;
  if (/embed\.apple\.com\/maps/.test(url)) return url;

  const c = extractCoordsFromUrl(url);
  if (c) return mapsEmbedUrl(c.lat, c.lon, c.zoom);

  if (/google\.[a-z.]+\/maps/.test(url)) {
    const place = url.match(/\/place\/([^/@]+)/);
    if (place) {
      // A stray `%` makes decodeURIComponent throw; the segment is then used as pasted.
      let name = place[1]!;
      try {
        name = decodeURIComponent(name);
      } catch {}
      const q = encodeURIComponent(name.replace(/\+/g, ' '));
      return `https://maps.google.com/maps?q=${q}&output=embed`;
    }
  }

  if (/maps\.apple\.com/.test(url)) {
    try {
      const u = new URL(url);
      const ll = u.searchParams.get('ll') ?? u.searchParams.get('sll');
      const q = u.searchParams.get('q') ?? u.searchParams.get('address');
      const params = new URLSearchParams();
      if (ll) params.set('ll', ll);
      if (q) params.set('q', q);
      return `https://embed.apple.com/maps?${params.toString()}`;
    } catch {
      return null;
    }
  }
  return null;
}

// ---- shortened links ---------------------------------------------------------
//
// A `maps.app.goo.gl` link only resolves through a redirect, which the editor
// cannot read cross-origin, so each wiki runs a route that follows it. It
// follows one hop, between exact host lists, with a timeout, for signed-in
// members only: anything looser is an anonymous fetcher for any URL.

const SHORTLINK_HOSTS = new Set(['goo.gl', 'maps.app.goo.gl']);
/**
 * Where a resolved shortlink may land: Google Maps on a Google country domain
 * (google.com, maps.google.com, www.google.co.uk, www.google.com.au). An
 * anchored list, because a suffix match, `google\.[a-z.]+`, admits
 * google.evil.com.
 */
const RESOLVED_HOST = /^(?:www\.|maps\.)?google\.(?:com|com?\.[a-z]{2}|[a-z]{2})$/;

const parse = (url: string, base?: URL): URL | null => {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
};

/** True for the shortener forms only a redirect can resolve. Exact hostnames, never a substring. */
export function isShortMapUrl(url: string): boolean {
  const u = parse(url);
  if (!u || !SHORTLINK_HOSTS.has(u.hostname)) return false;
  return u.hostname === 'maps.app.goo.gl' || u.pathname.startsWith('/maps');
}

/**
 * Follow a shortened maps link ONE hop, server-side, and return where it
 * lands — or null unless both ends are on the allowlists. Never follows a
 * redirect chain: every hop is a request to a host this code did not choose.
 */
export async function resolveShortMapUrl(
  url: string,
  { timeoutMs = 5_000 }: { timeoutMs?: number } = {},
): Promise<string | null> {
  const source = parse(url);
  if (!source || source.protocol !== 'https:' || !isShortMapUrl(url)) return null;
  try {
    const res = await fetch(source, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const location = res.headers.get('location');
    const target = location ? parse(location, source) : null;
    return target && target.protocol === 'https:' && RESOLVED_HOST.test(target.hostname) ? target.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The whole `GET /api/resolve-map?url=…` route. `authorize` is the wiki's own
 * sign-in check: the route makes an outbound request per call, so it belongs
 * behind the same gate as the editor that calls it.
 */
export function resolveMapHandler(opts: {
  authorize: (request: Request) => boolean | Promise<boolean>;
  timeoutMs?: number;
}): (request: Request) => Promise<Response> {
  return async request => {
    if (!(await opts.authorize(request))) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const url = new URL(request.url).searchParams.get('url') ?? '';
    if (!url.startsWith('https:') || !isShortMapUrl(url)) {
      return Response.json({ error: 'Invalid URL' }, { status: 400 });
    }
    const resolved = await resolveShortMapUrl(url, opts);
    return resolved
      ? Response.json({ resolved })
      : Response.json({ error: 'Failed to resolve' }, { status: 502 });
  };
}

/**
 * A pasted map URL as an embeddable one, following a shortener through the
 * wiki's resolve route when the URL cannot be read directly. The editor's map
 * node and embed dialog both take this as their `resolveMapUrl`.
 */
export async function resolveMapUrl(url: string, endpoint = '/api/resolve-map'): Promise<string | null> {
  const direct = toMapEmbedUrl(url);
  if (direct || !isShortMapUrl(url)) return direct;
  try {
    const res = await fetch(`${endpoint}?url=${encodeURIComponent(url)}`);
    if (!res.ok) return null;
    const { resolved } = (await res.json()) as { resolved?: string };
    return resolved ? toMapEmbedUrl(resolved) : null;
  } catch {
    return null;
  }
}

/**
 * Ends every embed's insertion: the caret goes on after it, in the text that
 * follows or a new paragraph where none does. Inserted alone, an embed is left
 * selected, and the next keystroke replaces it. Here because the paste rules
 * and the embed dialog both load this module and not each other's.
 *
 * @internal
 */
export const caretAfterEmbed: Command = ({ tr, state, commands, dispatch }) => {
  if (!dispatch) return true;
  const { pos, nodeAfter } = tr.selection.$to;
  if (!nodeAfter?.isTextblock) tr.insert(pos, state.schema.nodes.paragraph!.create());
  return commands.setTextSelection(pos + 1);
};

/** The `src` a shortened map link's node wears while its redirect is followed. */
export const MAP_RESOLVING = 'about:blank';

/**
 * Settle the placeholder a shortened map link inserted: the embed once the
 * redirect resolves, or, when it cannot (a dead link, a rate limit, a dropped
 * request), the pasted link itself as text, so a blank frame is never left to
 * be saved. The node is re-found by its `url`, never a captured position: the
 * document stays editable throughout the hop, and the selection is left where
 * the author has it by then.
 */
export function settleMapEmbed(editor: Editor, url: string, resolve: (url: string) => Promise<string | null>): void {
  void resolve(url)
    .catch(() => null)
    .then(src => {
      if (editor.isDestroyed) return;
      let found: { pos: number; size: number } | null = null;
      editor.state.doc.descendants((node, pos) => {
        if (found) return false;
        if (node.type.name === 'mapEmbed' && node.attrs.url === url && node.attrs.src === MAP_RESOLVING) {
          found = { pos, size: node.nodeSize };
          return false;
        }
        return true;
      });
      if (!found) return;
      const { pos, size } = found as { pos: number; size: number };
      if (src) {
        editor.commands.command(({ tr }) => {
          tr.setNodeAttribute(pos, 'src', src);
          return true;
        });
        return;
      }
      const marks = editor.schema.marks.link ? [{ type: 'link', attrs: { href: url } }] : [];
      editor
        .chain()
        .insertContentAt({ from: pos, to: pos + size }, { type: 'paragraph', content: [{ type: 'text', text: url, marks }] }, { updateSelection: false })
        .run();
    });
}
