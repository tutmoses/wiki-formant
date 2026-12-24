// category.ts – a category page as radix-wiki browses one, from the tree, the
// taxonomy and the store.
//
// The count, a sort toggle for any set with two pages to order, the facets
// its `select` keys give, a letter that exists, and a card per section listing
// what it holds. `CategoryListing` in `wiki-formant/react-server` draws the
// listing; the cards are the app's.

import type { ListSort, WikiPageRef } from './store.js';
import type { CategoryState, Control, FacetablePage, FacetFilters, Taxonomy } from './taxonomy.js';
import { wikiPath, type WikiNode, type WikiTree } from './tree.js';

/** What the view reads pages through: the store, or the app's cached and decorated wrappers over it. */
export interface CategoryReader<P> {
  list: (tagPath: string, opts: { sort: ListSort; limit: number }) => Promise<P[]>;
  subtree: (tagPath: string) => Promise<WikiPageRef[]>;
}

export interface CategoryOptions {
  /** A page's address. Defaults to `wikiPath`; a wiki mounted under a prefix adds it. */
  href?: (tagPath: string, slug: string) => string;
  /** The most pages one category reads. */
  limit?: number;
  /** False for a reader that lists in one order only, so no sort is offered. */
  sortable?: boolean;
}

export interface CategorySection {
  name: string;
  href: string;
  description?: string | undefined;
  /** Pages in the section's whole branch. */
  total: number;
  /** Its own pages, in that listing's order, then its sections, so neither half of a mixed one hides. `picture` is a page's own, for a cover. */
  links: { title: string; href: string; picture?: string | null }[];
}

export type CategoryQuery = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export type CategorySort = 'title' | 'recent';

/** The order a query asks for, or the category's own. */
export const categorySort = (query: CategoryQuery, fallback: CategorySort): CategorySort => {
  const asked = one(query.sort);
  return asked === 'title' || asked === 'recent' ? asked : fallback;
};

/** One order a listing can be read in, as a link. */
export type SortControl = Pick<Control, 'label' | 'href' | 'active'>;

/** The sort toggle: a link carries the sort only when it is not the category's own, so the bare category and its default are one address. */
export const sortControls = (taxonomy: Taxonomy, tagPath: string, sort: CategorySort, fallback: CategorySort, state: CategoryState = {}): SortControl[] =>
  ([['title', 'A–Z'], ['recent', 'Recent']] as const).map(([value, label]) => ({
    label,
    href: taxonomy.href(tagPath, { ...state, sort: value === fallback ? undefined : value }),
    active: value === sort,
  }));

/**
 * A category's pages, already read in `sort` order, narrowed by the query's
 * facets and letter, with every control that changes them: what
 * `CategoryListing` draws. Plain data, so it crosses to a client component,
 * and synchronous, so a prerendered page can narrow in the browser.
 */
export function narrowPages<P extends FacetablePage>(
  taxonomy: Taxonomy,
  tagPath: string,
  all: P[],
  query: CategoryQuery,
  { sort, fallback, sortable = all.length > 1 }: { sort: CategorySort; fallback: CategorySort; sortable?: boolean },
) {
  const filters: FacetFilters = taxonomy.facetFilters(tagPath, query);
  const letter = taxonomy.resolveLetter(all, filters, one(query.letter)?.toUpperCase());
  const state = { sort: sortable && sort !== fallback ? sort : undefined, filters, letter };
  /** How many controls narrow the listing. */
  const narrowed = Object.keys(filters).length + (letter ? 1 : 0);
  return {
    total: all.length,
    pages: taxonomy.filterPages(all, filters, letter),
    narrowed,
    facets: taxonomy.facetControls(tagPath, all, state),
    letters: taxonomy.alphaControls(tagPath, all, state),
    sorts: sortable ? sortControls(taxonomy, tagPath, sort, fallback, state) : [],
    clearHref: narrowed ? taxonomy.href(tagPath, { sort: state.sort }) : undefined,
  };
}

/** `narrowPages`' answer. */
export type Listing<P extends FacetablePage = FacetablePage> = ReturnType<typeof narrowPages<P>>;

/**
 * A category's pages narrowed by its facets and an A–Z letter, sorted A–Z or
 * newest first (by a `date` key where the category declares one), and a card
 * per visible child. The order is the category's own until the query asks for
 * the other, whatever the set's size: a blog of thirty posts is still newest
 * first, though it is too short for an A–Z index.
 */
export async function categoryView<P extends FacetablePage & { tagPath: string; slug: string; bannerImage?: string | null }>(
  { tree, taxonomy, pages: reader }: { tree: WikiTree<WikiNode>; taxonomy: Taxonomy; pages: CategoryReader<P> },
  tagPath: string,
  query: CategoryQuery,
  { href = wikiPath, limit = 2000, sortable = true }: CategoryOptions = {},
) {
  /** How many of a section's own pages its card lists. */
  const cardPages = 6;
  const resolved = tree.resolve(tagPath);
  const order = (path: string, sort: CategorySort): ListSort =>
    sort === 'recent' && tree.metadataKeys(path).some(k => k.key === 'date' && k.type === 'date') ? 'date' : sort;
  const fallback = (path: string): CategorySort => (tree.resolve(path).sort === 'title' ? 'title' : 'recent');
  const sort = categorySort(query, fallback(tagPath));
  const all = await reader.list(tagPath, { sort: order(tagPath, sort), limit });

  const children = (resolved.node?.children ?? []).filter(c => !c.hidden);
  const refs = children.length ? await reader.subtree(tagPath) : [];
  const sections: CategorySection[] = await Promise.all(
    children.map(async child => {
      const path = `${tagPath}/${child.slug}`;
      const direct = await reader.list(path, { sort: order(path, fallback(path)), limit: cardPages });
      return {
        name: child.name,
        href: href(path, ''),
        description: child.description,
        total: refs.filter(r => r.tagPath === path || r.tagPath.startsWith(`${path}/`)).length,
        links: [
          ...direct.slice(0, cardPages).map(p => ({ title: p.title, href: href(p.tagPath, p.slug), picture: p.bannerImage })),
          ...(child.children ?? []).filter(g => !g.hidden).map(g => ({ title: g.name, href: href(`${path}/${g.slug}`, '') })),
        ],
      };
    }),
  );

  return {
    listing: narrowPages(taxonomy, tagPath, all, query, { sort, fallback: fallback(tagPath), sortable: sortable && all.length > 1 }),
    /** Every page before narrowing, for what describes the category as a whole (its JSON-LD). */
    all,
    sections,
  };
}
