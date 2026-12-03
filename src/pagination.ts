// pagination.ts — one offset-pagination shape, everywhere.
//
// The response shape is the contract a client codes against, so reshaping it
// per repo is a breaking change nobody declared.

export interface Pagination {
  page: number;
  pageSize: number;
}

/** `search_wiki`'s own ceiling: the page is an OFFSET in SQL, so it is bounded. */
const MAX_PAGE = 100_000;
const PAGE_SIZE = 20;

/** `page` clamped to 1–100,000 and `pageSize` to 1–`max`; a route whose rows are whole pages passes a lower `max`. */
export function parsePagination(searchParams: URLSearchParams, { max = 100 }: { max?: number } = {}): Pagination {
  const read = (name: string, fallback: number, ceiling: number) => {
    const n = parseInt(searchParams.get(name) ?? '', 10);
    return Number.isFinite(n) ? Math.min(ceiling, Math.max(1, n)) : fallback;
  };
  return { page: read('page', 1, MAX_PAGE), pageSize: read('pageSize', Math.min(max, PAGE_SIZE), max) };
}

/**
 * The envelope every listing answers with, over MCP and plain GET alike. A model
 * has no spec to read and stops at twenty rows unless told otherwise, so it
 * states `totalPages`, whether there is more, and the page number to ask for next.
 */
export function listEnvelope<T>(
  pages: T[],
  total: number,
  page: number,
  pageSize: number,
  emptyNote?: string,
): {
  total: number; page: number; pageSize: number; totalPages: number;
  hasMore: boolean; nextPage?: number; note?: string; pages: T[];
} {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const hasMore = page < totalPages;
  return {
    total, page, pageSize, totalPages, hasMore,
    ...(hasMore ? { nextPage: page + 1 } : {}),
    // Nought results is the one answer a model cannot act on, and an envelope
    // of zeroes does not say whether the term was wrong, the filter too narrow,
    // or the wiki simply silent on it. One surface here answered that with a
    // note and two answered it with `pages: []`.
    ...(total === 0 && emptyNote ? { note: emptyNote } : {}),
    pages,
  };
}
