// metadata.ts — one page's canonical, markdown twin, Open Graph and Twitter
// card, from one input.
//
// Next *replaces* rather than merges these objects per route segment. It does
// fill a missing twitter title, description and image from `openGraph`, but
// only when no `twitter` object was inherited — so under a layout that sets its
// own card, a page that sets openGraph and forgets twitter shows the layout's
// generic card, and a page that restates `alternates` for its twin clobbers its
// canonical. So every field comes from one input, every time.
//
// Plain objects in the shape Next's `Metadata` wants, so no `next` import.
//
// The schema.org nodes live here too, because they state the same facts to a
// different reader: an article always carries an image, and a collection page
// its ItemList.

import { decodeEntities } from './markdown.js';
import { plainText } from './text.js';
import type { ReferenceItem } from './blocks.js';
import type { License } from './license.js';
import type { XAccount } from './social.js';
import type { ReactNode } from 'react';

export interface ArticleMeta {
  publishedTime?: string;
  modifiedTime?: string;
  section?: string;
  tags?: string[];
}

export interface PageMetadataOptions {
  /** The social title. */
  title: string;
  description?: string;
  /** Absolute canonical URL. Omit on a page that should not declare one (a layout default). */
  url?: string;
  type?: 'website' | 'article';
  /** Absolute URL of the card. Omit to let a file-convention `opengraph-image` supply it. */
  image?: string;
  /** Its intrinsic size. Defaults to the 1200×630 of a summary_large_image card. */
  imageSize?: { width: number; height: number };
  /** Defaults to `title`. */
  imageAlt?: string;
  siteName?: string;
  locale?: string;
  /** `@handle`, as both site and creator. */
  handle?: string;
  /**
   * Advertise the page's markdown twin at `${url}.md`, beside the canonical —
   * the only place it can go, since a separate `alternates` would replace this
   * one. Pages only: a section or index has no twin.
   */
  markdownTwin?: boolean;
  /** Open Graph article fields, for `type: 'article'`. */
  article?: ArticleMeta;
}

export function pageMetadata(o: PageMetadataOptions) {
  const { title, description, url, type = 'website', image, imageSize = { width: 1200, height: 630 }, siteName, locale, handle, markdownTwin, article } = o;
  const images = image ? [{ url: image, ...imageSize, alt: o.imageAlt ?? title }] : undefined;
  return {
    ...(url
      ? {
          alternates: {
            canonical: url,
            ...(markdownTwin ? { types: { 'text/markdown': `${url}.md` } } : {}),
          },
        }
      : {}),
    openGraph: {
      type,
      title,
      ...(description ? { description } : {}),
      ...(url ? { url } : {}),
      ...(siteName ? { siteName } : {}),
      ...(locale ? { locale } : {}),
      ...(images ? { images } : {}),
      ...(type === 'article' ? article : {}),
    },
    twitter: {
      card: 'summary_large_image' as const,
      title,
      ...(description ? { description } : {}),
      ...(handle ? { site: handle, creator: handle } : {}),
      ...(images ? { images: images.map(i => i.url) } : {}),
    },
  };
}

// ---- structured data ----------------------------------------------------------

/** A schema.org node: inline, or an `{ '@id' }` reference into the site's graph. */
export type LdNode = Record<string, unknown>;

const iso = (d: Date | string): string => new Date(d).toISOString();

export interface ArticleLdOptions {
  /** `Article` by default; `BlogPosting`, `TechArticle`, `ScholarlyArticle`… */
  type?: string;
  headline: string;
  /** Absolute canonical URL. */
  url: string;
  description?: string;
  /**
   * Absolute URL, and required: Google wants an image on every article. Pass
   * the card `pageMetadata` was given, so the two cannot disagree.
   */
  image: string;
  published?: Date | string;
  modified?: Date | string;
  publisher: LdNode;
  isPartOf?: LdNode;
  /** Omit rather than invent one: a system-authored row has no person to name. */
  author?: LdNode;
  license?: string;
  /** Defaults to `en`. */
  inLanguage?: string;
  /** See `citationsFromReferences`. Left out when empty. */
  citation?: LdNode[];
  /** What only this wiki states — wordCount, articleSection, about, hasPart. Spread last. */
  extra?: LdNode;
}

export function articleLd(o: ArticleLdOptions): LdNode {
  return {
    '@context': 'https://schema.org',
    '@type': o.type ?? 'Article',
    headline: o.headline,
    url: o.url,
    mainEntityOfPage: { '@type': 'WebPage', '@id': o.url },
    ...(o.description ? { description: o.description } : {}),
    image: o.image,
    ...(o.published ? { datePublished: iso(o.published) } : {}),
    ...(o.modified ? { dateModified: iso(o.modified) } : {}),
    inLanguage: o.inLanguage ?? 'en',
    ...(o.author ? { author: o.author } : {}),
    publisher: o.publisher,
    ...(o.isPartOf ? { isPartOf: o.isPartOf } : {}),
    ...(o.license ? { license: o.license } : {}),
    ...(o.citation?.length ? { citation: o.citation } : {}),
    ...o.extra,
  };
}

export interface CollectionLdOptions {
  name: string;
  /** Absolute. */
  url: string;
  description?: string;
  isPartOf?: LdNode;
  license?: string;
  /** In display order; `url` absolute. */
  items: readonly { name: string; url: string }[];
  /** How many are listed. `numberOfItems` still counts every one. Defaults to 100. */
  max?: number;
  extra?: LdNode;
}

/** An index page and the pages it lists, as a CollectionPage over an ItemList. */
export function collectionLd(o: CollectionLdOptions): LdNode {
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: o.name,
    url: o.url,
    ...(o.description ? { description: o.description } : {}),
    ...(o.isPartOf ? { isPartOf: o.isPartOf } : {}),
    ...(o.license ? { license: o.license } : {}),
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: o.items.length,
      itemListElement: o.items.slice(0, o.max ?? 100).map((item, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: item.name,
        url: item.url,
      })),
    },
    ...o.extra,
  };
}

/**
 * A page's `references` items as `Article.citation`, read off the block data
 * rather than re-parsed out of rendered HTML. Tags out and entities decoded, so
 * an authored `&amp;` is not what a crawler reads.
 */
export function citationsFromReferences(items: readonly ReferenceItem[], max = 50): LdNode[] {
  return items
    .flatMap(ref => {
      const name = decodeEntities(ref.text.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return name ? [{ '@type': 'CreativeWork', name: name.slice(0, 250), ...(ref.url ? { url: ref.url } : {}) }] : [];
    })
    .slice(0, max);
}

export interface QaPair {
  q: string;
  a: string;
}

/**
 * The question/answer pairs in a page's HTML: every `h2`/`h3` that ends in a
 * question mark, with the text up to the next such heading as its answer.
 *
 * It never turns a statement heading into a question. Markup that rewrites
 * "Protocol fees" as "What is Protocol fees?" claims a question the page never
 * asked, so a page earns an FAQ by being written as one. An answer under 40
 * characters is a heading with no section, and is skipped.
 */
export function questionPairs(html: string): QaPair[] {
  // Plain text, not `stripHtml`, which keeps an href in parentheses for a model
  // following citations: a heading's permalink anchor would end it in "(#id)"
  // rather than "?". A permalink and a `#ref-n` citation mark go whole; any
  // other link to a place on the page is words of the sentence it sits in.
  const plain = (s: string) =>
    decodeEntities(s.replace(/<a\b(?=[^>]*(?:\bheading-anchor\b|href="#ref-\d))[^>]*>[\s\S]*?<\/a>/gi, '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
  const pairs: QaPair[] = [];
  const sections = html.split(/<h[23][^>]*>/i);
  for (const section of sections.slice(1)) {
    const [heading = '', ...rest] = section.split(/<\/h[23]>/i);
    const q = plain(heading).replace(/\s+([?.,;:!])/g, '$1');
    if (!q.endsWith('?')) continue;
    const a = plain(rest.join('')).replace(/\s+([?.,;:!])/g, '$1');
    if (a.length >= 40) pairs.push({ q, a: a.slice(0, 1000) });
  }
  return pairs;
}

/**
 * `FAQPage` over question/answer pairs, or null under two. One question is an
 * article with a question for a heading, not an FAQ. Pairs come from
 * `questionPairs` on stored HTML, or from a list the caller authors directly
 * as plain text, so a home-page FAQ and a wiki article render the same node.
 */
export function faqPageLd(pairs: readonly QaPair[], url: string): LdNode | null {
  if (pairs.length < 2) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    url,
    mainEntity: pairs.map(p => ({
      '@type': 'Question',
      name: p.q,
      acceptedAnswer: { '@type': 'Answer', text: p.a },
    })),
  };
}

/**
 * Characters a document `<title>` has before a search result truncates it.
 *
 * Google measures pixels, not characters, so this is the round number that
 * approximates ~580px of the default result font and is what every audit in
 * these repos has counted against. The budget covers the WHOLE rendered title,
 * template included: a wiki spending 13 of it on " | RADIX Wiki" has 47 left,
 * which is the number that matters to whoever writes the title.
 */
export const TITLE_BUDGET = 60;

/**
 * Past this, a title is not merely trimmed but cut into.
 *
 * Between the budget and this limit a title loses its tail, which is often the
 * site name and no loss at all. Past it, the words carrying what the page is
 * about are going too. That is the line worth
 * failing a build over; the band below it is worth reporting and no more.
 *
 * @internal
 */
export const TITLE_LIMIT = 70;

/**
 * The document `<title>` for a page: its short form where the page carries one,
 * else its own title.
 *
 * A wiki title is written for the H1 and the listing card, where a prefix that
 * groups the page earns its space — "Governance WG · ", "Radix Week in Review: ".
 * In a search result the same prefix spends the budget before the topic arrives,
 * so a page may store a short form under `key` and the document title takes it.
 * Nothing else does: the H1, the listing card, the markdown twin and the social
 * card all keep the page's own title, and `pageMetadata` above is deliberately
 * not wired to this, because a social card is not length-constrained the same
 * way and the full title reads better on one.
 */
export function documentTitle(title: string, metadata: unknown, key = 'seoTitle'): string {
  const short = (metadata as Record<string, unknown> | null | undefined)?.[key];
  return typeof short === 'string' && short.trim() ? short : title;
}

/**
 * The longest of `variants` whose rendered length fits, or the shortest one
 * when none of them do.
 *
 * `documentTitle` above is for a page whose short form someone wrote down. A
 * generated page has no one to write it: acuiq.com composes a point's title
 * from its code, its pinyin and its English name, which is 37 characters for
 * LI04 Hegu and 148 for a point carrying three names and three pinyin
 * readings. A single template cannot serve both, and truncating mid-word
 * serves neither. Ordering the forms from fullest to barest and taking the
 * first that fits keeps the English name on the pages where a result would
 * show it and drops it only where it would have been cut off anyway.
 *
 * `suffix` is the template's, counted but not returned - Next applies it.
 */
export function fittingTitle(
  variants: readonly string[],
  opts: { suffix?: string; limit?: number } = {},
): string {
  const { suffix = '', limit = TITLE_LIMIT } = opts;
  const usable = variants.map(v => v.trim()).filter(Boolean);
  if (!usable.length) return '';
  return usable.find(v => v.length + suffix.length <= limit) ?? usable[usable.length - 1]!;
}

/** Rendered length under which a document title names where the page sits. */
const TITLE_FLOOR = 30;

/**
 * A title too short to say what the page is, with `context` after it: the
 * section, the shelf, whatever a reader would need to place "RSwap" or
 * "Pricing". Bing reports titles under about 20 characters as too short, and
 * a wiki's hubs and one-word project names render at 15 to 20 with the site's
 * suffix. A title that already reaches `floor`, or already names its context,
 * is returned as it is.
 *
 * `suffix` is the template's, counted but not returned, as in `fittingTitle`.
 */
export function placedTitle(
  title: string,
  context: string | null | undefined,
  opts: { suffix?: string; floor?: number } = {},
): string {
  const { suffix = '', floor = TITLE_FLOOR } = opts;
  const where = context?.trim();
  if (!where || title.length + suffix.length >= floor || title.toLowerCase().includes(where.toLowerCase())) return title;
  return `${title} – ${where}`;
}

/** Characters a search result shows of a meta description before it cuts. */
const DESCRIPTION_LIMIT = 160;

/**
 * A meta description from any prose: HTML, markdown or plain. Tags, entities,
 * link targets and bare URLs go; what is left is fitted to `limit` as whole
 * sentences where they fill two thirds of it, else cut at a word and marked
 * with an ellipsis. Never longer than `limit`. A first sentence of 90
 * characters ending there reads as a thin result, and Bing reports any
 * description under 100 as too short.
 *
 * Pass a page's own excerpt where it has one and its
 * opening (`openingText`) where it does not: `describe(excerpt || openingText(blocks))`.
 */
export function describe(text: string | null | undefined, limit = DESCRIPTION_LIMIT): string {
  const t = plainText(text ?? '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\((?:https?:\/\/|mailto:|\/|#)[^)\s]*\)/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (t.length <= limit) return t;
  const sentences = t.slice(0, limit + 1).match(/^.*[.!?](?=\s)/)?.[0];
  if (sentences && sentences.length >= (limit * 2) / 3) return sentences;
  const cut = t.lastIndexOf(' ', limit - 1);
  return `${t.slice(0, cut > 0 ? cut : limit - 1).replace(/[\s,;:–—-]+$/, '')}…`;
}

// ---- the site's own identity ----------------------------------------------------

/**
 * `pageMetadata` bound to a site's name, locale and handle, the three fields
 * Next drops from every page that sets its own card.
 */
export function sitePageMetadata(site: { siteName: string; locale?: string; handle?: string; card?: string }) {
  const { card: base, ...rest } = site;
  const bound = { locale: 'en_US', ...rest };
  return ({ card, ...o }: Omit<PageMetadataOptions, 'siteName' | 'locale' | 'handle'> & { card?: CardFields }) => {
    if (card && !base) throw new Error('sitePageMetadata: a page passed `card` but the site bound no card route');
    return pageMetadata({ ...o, ...(card ? { image: cardUrl(base!, card) } : {}), ...bound });
  };
}

export interface RootMetadataOptions {
  /** The site's name: the title template's suffix, `og:site_name`, and the default title. */
  name: string;
  /** The canonical origin, `metadataBase`. */
  url: string;
  description: string;
  /** The homepage's title, when it is longer than the name. */
  title?: string;
  /** Absolute URL of the default card, 1200×630. */
  image?: string;
  /** `@handle`, as both site and creator. */
  handle?: string;
  locale?: string;
  keywords?: string[];
  icons?: { icon: string; apple?: string };
}

/**
 * The root layout's `metadata`: the title template, the robots directives and
 * the card every page inherits until it sets its own.
 *
 * The inherited card carries no title, description or URL. Next fills a missing
 * `og:title` and `og:description` from the page's own, and the Twitter card from
 * the Open Graph one, so a page that sets no card still describes itself; a URL
 * here would tell every such page's unfurler it was the homepage.
 *
 * The site is its own author, creator and publisher. Search Console and Bing
 * verify the origin from `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION`
 * where the environment sets them.
 */
function rootMetadata(o: RootMetadataOptions) {
  const google = process.env.GOOGLE_SITE_VERIFICATION;
  const bing = process.env.BING_SITE_VERIFICATION;
  return {
    metadataBase: new URL(o.url),
    title: { default: o.title ?? o.name, template: `%s | ${o.name}` },
    description: o.description,
    authors: [{ name: o.name }],
    creator: o.name,
    publisher: o.name,
    ...(google || bing
      ? { verification: { ...(google ? { google } : {}), ...(bing ? { other: { 'msvalidate.01': [bing] } } : {}) } }
      : {}),
    ...(o.keywords?.length ? { keywords: o.keywords } : {}),
    ...(o.icons ? { icons: o.icons } : {}),
    robots: {
      index: true,
      follow: true,
      'max-snippet': -1,
      'max-image-preview': 'large' as const,
      'max-video-preview': -1,
    },
    openGraph: {
      type: 'website' as const,
      siteName: o.name,
      locale: o.locale ?? 'en_US',
      ...(o.image ? { images: [{ url: o.image, width: 1200, height: 630, alt: o.name }] } : {}),
    },
    twitter: {
      card: 'summary_large_image' as const,
      ...(o.handle ? { site: o.handle, creator: o.handle } : {}),
    },
  };
}

/**
 * What a generated card draws: the text, and a banner that replaces its art.
 * Any other key is a parameter only one site's route reads, such as the palette
 * a radix-wiki section picks.
 */
export interface CardFields {
  title?: string;
  eyebrow?: string;
  description?: string;
  banner?: string | null;
  [param: string]: string | null | undefined;
}

const CARD_HEAD = ['title', 'eyebrow', 'description'];

/**
 * The address of a card route drawing `fields`, e.g. `cardUrl(`${SITE_URL}/og`, { title })`.
 * Empty fields are left out, and the order is fixed (title, eyebrow,
 * description, any site key, banner) whatever order the caller wrote, so one
 * card has one URL and the CDN and X cache it once. The route that reads it is
 * each site's own.
 */
export function cardUrl(base: string, fields: CardFields): string {
  const keys = [...CARD_HEAD, ...Object.keys(fields).filter(k => !CARD_HEAD.includes(k) && k !== 'banner'), 'banner'];
  const q = new URLSearchParams();
  for (const k of keys) if (fields[k]) q.set(k, fields[k]!);
  const query = q.toString();
  return query ? `${base}?${query}` : base;
}

/** The `@id` references a page's own node points at for `publisher` and `isPartOf`. */
export function siteRefs(url: string): { organization: LdNode; website: LdNode } {
  const base = url.replace(/\/$/, '');
  return { organization: { '@id': `${base}/#organization` }, website: { '@id': `${base}/#website` } };
}

export interface SiteGraphOptions {
  name: string;
  /** The canonical origin, no trailing slash needed. */
  url: string;
  description?: string;
  /** Absolute URL of the logo. */
  logo?: string;
  /** Public profiles. */
  sameAs?: readonly string[];
  /**
   * Site search, with `{search_term_string}` where the query goes. Defaults to
   * `/search?q=` on the origin, every site's results page (STRUCTURE.md S10);
   * `false` states none.
   */
  searchUrl?: string | false;
  /** The machine surface, as a `WebAPI` the Organization provides; its documentation defaults to the origin's `llms.txt`. */
  api?: { name?: string; description: string; url: string; documentation?: string };
  /** What only this site states about itself — `knowsAbout`, `publishingPrinciples`. */
  organizationExtra?: LdNode;
  websiteExtra?: LdNode;
}

/**
 * The Organization, WebSite and (optionally) WebAPI nodes as one `@graph`,
 * rendered once in the root layout.
 *
 * Each node carries an `@id`, and `siteRefs` hands out the same ids for every
 * page's `publisher` and `isPartOf`, so no page restates a node and gets it
 * wrong.
 */
export function siteGraphLd(o: SiteGraphOptions): LdNode {
  const url = o.url.replace(/\/$/, '');
  const { organization, website } = siteRefs(url);
  const searchUrl = o.searchUrl ?? `${url}/search?q={search_term_string}`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        ...organization,
        name: o.name,
        url,
        ...(o.logo ? { logo: { '@type': 'ImageObject', url: o.logo } } : {}),
        ...(o.description ? { description: o.description } : {}),
        ...(o.sameAs?.length ? { sameAs: [...o.sameAs] } : {}),
        ...o.organizationExtra,
      },
      {
        '@type': 'WebSite',
        ...website,
        name: o.name,
        url,
        ...(o.description ? { description: o.description } : {}),
        publisher: organization,
        ...(searchUrl
          ? {
              potentialAction: {
                '@type': 'SearchAction',
                target: { '@type': 'EntryPoint', urlTemplate: searchUrl },
                'query-input': 'required name=search_term_string',
              },
            }
          : {}),
        ...o.websiteExtra,
      },
      ...(o.api
        ? [{
            '@type': 'WebAPI',
            '@id': `${url}/#api`,
            name: o.api.name ?? `${o.name} API`,
            description: o.api.description,
            url: o.api.url,
            documentation: o.api.documentation ?? `${url}/llms.txt`,
            provider: organization,
          }]
        : []),
    ],
  };
}

/** What every page ends on, as `SiteShell` draws it in `SiteFooter`. */
export interface SiteFooterOptions {
  /** What nothing else on the page links to: about, policies, `llms.txt`. */
  links: readonly { href: string; label: string }[];
  /** Who holds the copyright, set as `© <this year> <owner>`; the site's name unless given. */
  owner?: string;
  /** The licence the site's content is under, named and linked. */
  license?: License;
  /** The closing line: a disclaimer, a credit. */
  note?: string;
}

export interface SiteOptions extends Omit<RootMetadataOptions, 'handle'> {
  /** The site's X account: the cards' handle, the graph's `sameAs`, the footer's follow link. */
  x?: XAccount;
  /** The site's RSS feeds, linked from every page's head. */
  feeds?: readonly { href: string; title: string }[];
  /** Whether the origin serves `/AGENTS.md`. */
  agentsMd?: boolean;
  /** The browser chrome's colour on a phone: the page's ground. */
  themeColor?: string;
  /** What the graph states beyond the name, origin, description and X account, or in place of them. */
  graph?: Partial<SiteGraphOptions>;
  /** The footer's links, owner, licence and closing line. */
  footer?: SiteFooterOptions;
  /** The site's mark, which `SiteShell` leads the header with as the link home. */
  logo?: ReactNode;
  /** What `NotFound` says. */
  notFound?: SiteNotFoundOptions;
}

/** A 404's words: what is missing, and the one way on every visitor has. */
export interface SiteNotFoundOptions {
  /** Under the title, "Page not found". */
  description?: string;
  /** The way on: the front page, labelled Home, unless named. */
  home?: { href: string; label: string };
}

/** A site's identity as `defineSite` returns it: the facts, and each surface's object built from them. */
export interface SiteDefinition {
  name: string;
  url: string;
  description: string;
  x?: XAccount;
  /** The root layout's `metadata`. */
  metadata: ReturnType<typeof rootMetadata>;
  /** The root layout's `viewport`. */
  viewport: { themeColor?: string };
  /** `SiteDocument`'s head links. */
  links: { feeds?: readonly { href: string; title: string }[]; agentsMd?: boolean };
  /** `SiteDocument`'s JSON-LD graph. */
  graph: LdNode;
  /** `SiteShell`'s footer. */
  footer?: SiteFooterOptions;
  /** `SiteShell`'s header mark. */
  logo?: ReactNode;
  /** `NotFound`'s words. */
  notFound?: SiteNotFoundOptions;
}

/**
 * One site's identity, stated once in `@/lib/site` and read by the root layout
 * (`metadata`, `viewport`, `<SiteDocument site>`, `<SiteShell site>`, whose
 * footer it is).
 * Each root layout had passed the same name, origin and account three times,
 * to `rootMetadata`, to the document's links and graph and to the footer, from
 * constants each repo named its own way.
 */
export function defineSite({ x, feeds, agentsMd, themeColor, graph, footer, logo, notFound, ...root }: SiteOptions): SiteDefinition {
  return {
    name: root.name,
    url: root.url,
    description: root.description,
    ...(x ? { x } : {}),
    metadata: rootMetadata({ ...root, ...(x ? { handle: x.handle } : {}) }),
    viewport: themeColor ? { themeColor } : {},
    links: { ...(feeds ? { feeds } : {}), ...(agentsMd ? { agentsMd } : {}) },
    graph: siteGraphLd({
      name: root.name,
      url: root.url,
      description: root.description,
      ...(x ? { sameAs: [x.url] } : {}),
      ...graph,
    }),
    ...(footer ? { footer: { owner: root.name, ...footer } } : {}),
    ...(logo ? { logo } : {}),
    ...(notFound ? { notFound } : {}),
  };
}
