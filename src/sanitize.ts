// sanitize.ts — the allowlist between an author's saved HTML and every reader's
// browser.
//
// Every wiki here stores raw editor HTML and renders it through
// `dangerouslySetInnerHTML`, and `wiki-formant/block-views` renders three more
// such fields itself. A gate on who may write (an $XRD balance, say) is a price
// rather than a trust boundary. The renderer that trusts those fields ships
// from here, so the guard does too.
//
// Everything is an allowlist: unknown tags, unknown attributes (every on*
// handler among them) and non-http(s) URLs are dropped, not escaped. Run it
// server-side, on the render path, so it covers rows written before it existed
// and no sanitiser ships to the client.

import sanitizeHtml from 'sanitize-html';
import { DEFAULT_IFRAME_HOSTS } from './headers.js';

// Inline SVG, presentational elements only. The infographics pipeline embeds
// diagrams as inline SVG in two of the wikis, so a prose-only list would erase
// them. `foreignObject` (arbitrary HTML), `use`/`image` (external refs),
// `script` and the animation elements are deliberately absent.
const SVG_TAGS = [
  'svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse',
  'line', 'polyline', 'polygon', 'text', 'tspan', 'linearGradient',
  'radialGradient', 'stop', 'clipPath', 'mask', 'pattern',
];

// Inert geometry and paint values, applied to every SVG tag rather than per
// element: the tag list above is what bounds the surface.
const SVG_ATTRS = [
  'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points',
  'width', 'height', 'transform', 'viewBox', 'preserveAspectRatio', 'xmlns',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity',
  'font-family', 'font-size', 'font-weight', 'letter-spacing', 'text-anchor',
  'dominant-baseline', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits',
  'gradientTransform', 'clip-path', 'mask', 'role', 'aria-label', 'style',
];


// Layout and paint only. `position`, `z-index` and friends are left out so a
// page cannot lay a fake signing prompt over the site's chrome.
const STYLE_PROPS = [
  'width', 'height', 'max-width', 'max-height', 'min-width', 'min-height',
  'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
  'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
  'border', 'border-top', 'border-bottom', 'border-left', 'border-right',
  'border-radius', 'border-color', 'border-width', 'border-style',
  'background', 'background-color', 'color', 'opacity',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
  'text-align', 'vertical-align', 'display', 'overflow',
];

// Ordinary CSS tokens plus rgb()/rgba(), and var() naming a custom property, so
// a run of words can take the site's own colour or web font. Excluding quotes,
// backslashes, angle brackets and any other `(` keeps `url(...)` and
// `expression(...)` out of every property without a per-property regex.
const SAFE_CSS_VALUE = /^(?:[a-z0-9#%.,\-+/ ]|rgba?\([\d\s,.%]+\)|var\(--[a-z0-9-]+\))*$/i;

const PROSE_TAGS = [
  'p', 'br', 'hr', 'div', 'span', 'blockquote', 'pre', 'code',
  'strong', 'em', 'b', 'i', 's', 'u', 'sub', 'sup', 'mark', 'small',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'iframe',
];

const PROSE_ATTRS: Record<string, string[]> = {
  a: ['href', 'target', 'rel', 'id', 'title', 'aria-label', 'tabindex'],
  img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
  // Every data attribute the `wiki-formant/tiptap` nodes store: the embed
  // wrappers, and the tab markup `activateTabGroups` reads back. An allowlist
  // written without the tab pair strips them, and stored tabs never activate.
  div: [
    'id', 'style',
    'data-twitter-embed', 'data-tweet-id', 'data-url', 'data-map-embed', 'data-iframe-embed', 'data-youtube-video',
    'data-tabs', 'data-active-tab', 'data-tab-item', 'data-tab-title',
  ],
  iframe: ['src', 'width', 'height', 'frameborder', 'allowfullscreen', 'scrolling', 'loading', 'referrerpolicy', 'title'],
  figure: ['style', 'data-graphic'],
  figcaption: ['style'],
  span: ['id', 'style', 'title'],
  p: ['id', 'style'],
  // `cite-n` back-link targets ride on the superscript.
  sup: ['id'],
  sub: ['id'],
  th: ['colspan', 'rowspan', 'colwidth', 'scope'],
  td: ['colspan', 'rowspan', 'colwidth'],
  col: ['span', 'width'],
  // Heading ids back the crawlable anchors `injectHeadingIds` writes.
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
  li: ['id'],
  blockquote: ['cite'],
};

/**
 * Classes are allowed by NAME, never by attribute. Restricting `style` to
 * layout and paint means nothing while `class` is free: every wiki here ships
 * utility classes like `fixed inset-0 z-50`, which lay a fake prompt over the
 * chrome as well as `position` would. These are the classes the package's own
 * editor nodes write; a wiki adds the ones its stored content uses.
 */
const EDITOR_CLASSES: Record<string, string[]> = {
  a: ['link'],
  code: ['language-*'],
  div: ['iframe-embed', 'map-embed', 'twitter-embed'],
  img: ['rounded-lg', 'max-w-full'],
  table: ['tiptap-table'],
  th: ['p-2', 'font-semibold', 'bg-surface-1'],
  td: ['p-2'],
};

// The editor keeps a pasted image inline as base64 (`allowBase64`), so an
// `<img>` may carry data: — where nothing it holds can run.
const EDITOR_SCHEMES: Record<string, string[]> = { img: ['http', 'https', 'data'] };

export interface HtmlSanitizerOptions {
  /** Hosts an `<iframe src>` may point at. Defaults to `DEFAULT_IFRAME_HOSTS`. */
  iframeHosts?: readonly string[];
  /** Keep the presentational SVG subset. Defaults to true. */
  svg?: boolean;
  /** Tags this wiki's stored HTML needs beyond the prose set. */
  tags?: readonly string[];
  /** Attributes to add, per tag. Merged with the defaults, never replacing them. Not `class`: see `classes`. */
  attributes?: Readonly<Record<string, readonly string[]>>;
  /** Class names to allow, per tag (`'language-*'` globs work). Merged with the editor's own. */
  classes?: Readonly<Record<string, readonly string[]>>;
  /** URL schemes per tag, where one tag needs more than http/https/mailto. `img` already takes data:. */
  schemesByTag?: Readonly<Record<string, readonly string[]>>;
}

/**
 * A sanitiser bound to one wiki's allowlist.
 *
 * Derive `tags`, `attributes` and `classes` from the HTML actually stored in
 * your pages and revisions, not from guesswork: that is how the SVG set above
 * got here, and a list written from memory erases content on the first render.
 */
export function createHtmlSanitizer(options: HtmlSanitizerOptions = {}): (html: string) => string {
  const { iframeHosts = DEFAULT_IFRAME_HOSTS, svg = true, tags = [], attributes = {}, classes = {}, schemesByTag = {} } = options;

  const merge = (base: Record<string, string[]>, extra: Readonly<Record<string, readonly string[]>>) => {
    const out = { ...base };
    for (const [tag, more] of Object.entries(extra)) out[tag] = [...new Set([...(out[tag] ?? []), ...more])];
    return out;
  };
  const allowedAttributes = merge(
    svg ? { ...PROSE_ATTRS, ...Object.fromEntries(SVG_TAGS.map(t => [t, SVG_ATTRS])) } : PROSE_ATTRS,
    attributes,
  );
  // `class` only ever arrives through `allowedClasses`, which admits the
  // attribute for the tags it names and filters its value by name.
  for (const tag of Object.keys(allowedAttributes)) {
    allowedAttributes[tag] = allowedAttributes[tag]!.filter(a => a !== 'class');
  }

  const config: sanitizeHtml.IOptions = {
    allowedTags: [...PROSE_TAGS, ...(svg ? SVG_TAGS : []), ...tags],
    allowedAttributes,
    allowedClasses: merge(EDITOR_CLASSES, classes),
    allowedSchemesByTag: merge(EDITOR_SCHEMES, schemesByTag),
    allowedStyles: { '*': Object.fromEntries(STYLE_PROPS.map(p => [p, [SAFE_CSS_VALUE]])) },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
    allowProtocolRelative: false,
    allowedIframeHostnames: [...iframeHosts],
    // SVG names are camelCase (clipPath, viewBox). Lower-casing them would still
    // render, since the HTML parser re-adjusts known SVG names, but keeping the
    // case means what is stored is what was allowlisted.
    parser: { lowerCaseTags: false, lowerCaseAttributeNames: false },
    // Drop the contents of a disallowed <script> or <style>, not just the tags.
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript'],
    transformTags: {
      // A link opening a new browsing context gets rel="noopener noreferrer",
      // so the opened page can't reach back through `window.opener` or carry a
      // referrer. Modern browsers imply noopener for target=_blank, but storing
      // it makes the guarantee explicit and covers older engines. `rel` is in
      // the `a` attribute allowlist, so the value set here survives.
      a: (tagName, attribs) => {
        if (attribs.target && attribs.target !== '_self') {
          const rel = new Set((attribs.rel ?? '').split(/\s+/).filter(Boolean));
          rel.add('noopener');
          rel.add('noreferrer');
          attribs.rel = [...rel].join(' ');
        }
        return { tagName, attribs };
      },
    },
  };

  return (html: string): string => (!html || !html.includes('<') ? html : asYouTubeNodes(sanitizeHtml(html, config)));
}

// What a `WikiLine` keeps: its marks, the link's class, and `wikiTextStyle`'s
// three properties, each held to the same safe value as an article's.
const LINE_TAGS = ['strong', 'em', 'b', 'i', 'code', 'span', 'a'];
const LINE_STYLES = Object.fromEntries(['font-family', 'color', 'font-size'].map(p => [p, [SAFE_CSS_VALUE]]));

/**
 * A one-line field's HTML, cleaned: bold, italic, code, a link and a styled
 * span, and nothing else, so a heading or a caption drawn from it as HTML holds
 * no block, picture or script. `links: false` drops a link's tag and keeps its
 * words, for a field drawn inside a link already, a button's label.
 */
export function sanitizeLine(html: string, { links = true }: { links?: boolean } = {}): string {
  if (!html || !html.includes('<')) return html;
  return sanitizeHtml(html, {
    allowedTags: links ? LINE_TAGS : LINE_TAGS.filter(t => t !== 'a'),
    allowedAttributes: { a: ['href'], span: ['style'] },
    allowedClasses: { a: ['link'] },
    allowedStyles: { span: LINE_STYLES },
    allowedSchemesByTag: { a: ['http', 'https', 'mailto', 'tel'] },
    allowProtocolRelative: false,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript'],
  });
}

// A YouTube player the editor did not write: an agent's, an import's, a pasted
// embed code. Run over the sanitiser's own output, whose markup is regular.
const BARE_YOUTUBE = /(<div data-youtube-video>)?(<iframe\b[^>]*\bsrc="https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/[^"]*"[^>]*><\/iframe>)/g;

/**
 * Every YouTube iframe in the markup the `YouTube` node stores, so the editor
 * opens it as that node and base.css draws it as one player, whoever wrote it.
 */
const asYouTubeNodes = (html: string) =>
  html.includes('youtube') ? html.replace(BARE_YOUTUBE, (all, wrapped, frame) => (wrapped ? all : `<div data-youtube-video>${frame}</div>`)) : html;

type Leaf = Record<string, unknown> & { type: string };

const each = (v: unknown, map: (item: Record<string, unknown>) => Record<string, unknown>): unknown =>
  Array.isArray(v) ? v.map(item => (item && typeof item === 'object' ? map(item as Record<string, unknown>) : item)) : v;

const str = (v: unknown): v is string => typeof v === 'string';

/** The named one-line fields of `o` that hold words, each through `sanitizeLine`. */
const lines = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(keys.filter(k => str(o[k])).map(k => [k, sanitizeLine(o[k] as string)]));

/**
 * The core leaf types' HTML fields, cleaned: `content.text`, `linkGrid` group
 * descriptions, `references` and `events` item text, and a place's note, by
 * `clean`; and their one-line fields, a figure's value and label, a quote and
 * who said it, the events' headings and a place's heading and name, by
 * `sanitizeLine`. Every other field those blocks carry renders as a React text
 * node and is escaped already.
 *
 * Returns any other block untouched, so it drops straight into a
 * `mapBlockTree` pass — a repo whose own types render HTML cleans those itself.
 *
 * `codeTabs` passes through: its `code` is source text, which `CodeTabsView`
 * escapes. Cleaning it as HTML would drop every `<T>` in a signature.
 */
export function sanitizeCoreLeaf<B extends { type: string }>(block: B, clean: (html: string) => string): B {
  const b = block as unknown as Leaf;
  switch (b.type) {
    case 'content':
      return str(b.text) ? ({ ...b, text: clean(b.text) } as unknown as B) : block;
    case 'linkGrid':
      return {
        ...b,
        groups: each(b.groups, g => (str(g.description) ? { ...g, description: clean(g.description) } : g)),
      } as unknown as B;
    case 'references':
      return { ...b, items: each(b.items, i => (str(i.text) ? { ...i, text: clean(i.text) } : i)) } as unknown as B;
    case 'events':
      return { ...b, ...lines(b, 'upcoming', 'past'), items: each(b.items, i => (str(i.text) ? { ...i, text: clean(i.text) } : i)) } as unknown as B;
    case 'locations':
      return { ...b, ...lines(b, 'heading'), items: each(b.items, p => ({ ...p, ...lines(p, 'name'), ...(str(p.note) && { note: clean(p.note) }) })) } as unknown as B;
    case 'stats':
      return { ...b, items: each(b.items, s => ({ ...s, ...lines(s, 'value', 'label') })) } as unknown as B;
    case 'testimonial':
      return { ...b, ...lines(b, 'quote', 'author', 'role') } as unknown as B;
    default:
      return block;
  }
}
