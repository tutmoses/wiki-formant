'use client';

// react.tsx — the collapsible wiki sidebar, and the table of contents inside it.
//
// This is the one part of the package that needs React, so it is the one part
// behind its own subpath: `wiki-formant/react`. React is an optional peer, so a
// consumer that only wants the taxonomy or the MCP transport needs no React.
//
// What is shared here is behaviour, not appearance. Every class name is passed
// in, because the three wikis style their rails differently and always will;
// what they should not differ on is what the rail DOES. Icons are passed in for
// the same reason — and because a component library that hardcodes an icon set
// makes its consumers install that icon set.
//
// Two guards:
//
//   1. The breakpoint supplies the DEFAULT only, and never overrides a choice
//      already made, so resizing a window across it keeps the reader's collapse.
//   2. No desktop load flashes a closed rail before opening it. SSR cannot read
//      localStorage, so no amount of React fixes this on its own: the answer is
//      `sidebarBootScript`, a blocking inline script that stamps the remembered
//      state on <html> before first paint. The hook keeps that attribute in
//      sync afterwards, so CSS has one source of truth either side of hydration.

import { SIDEBAR_ATTRIBUTE, SIDEBAR_BREAKPOINT, SIDEBAR_KEY } from './sidebar.js';
import { activateTabGroups, addCopyButtons, hydrateTweetEmbeds, onTweetResize, sizeTweetEmbed, sortTables, startBeacon } from './dom.js';
import { EmptyState } from './empty-state.js';
import { cx } from './html.js';
import type { WikiLinkComponent } from './react-server.js';
import { answerOf, canStartSave, savePhaseAfter, type ActionAnswer, type SaveEvent, type SaveExtra, type SavePhase } from './save.js';
import {
  Component,
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DependencyList,
  type Ref,
  type RefObject,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type ThHTMLAttributes,
} from 'react';

// ---- collapse state ---------------------------------------------------------

export interface SidebarState {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** True below the breakpoint. Drives "close the rail after following a link". */
  isMobile: boolean;
  /**
   * False until the effect has read storage and matchMedia. Render the rail
   * without its open/closed transition while this is false, so a remembered
   * closed rail does not animate shut on every load.
   */
  ready: boolean;
}

const readStored = (): boolean | null => {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_KEY);
    return raw === null ? null : raw === '1';
  } catch {
    // Private browsing, or site data blocked. A rail that cannot remember is
    // fine; a rail that throws on load is not.
    return null;
  }
};

// ---- sharing that state across the layout -----------------------------------

// The rail and the button that toggles it are rarely siblings — the button
// usually lives in the header — so the state has to span them. A context is the
// smallest thing that does, and it means a consumer needs no store of its own.

const SidebarContext = createContext<SidebarState | null>(null);

// The article's headings, which the layout that mounts the rail cannot read:
// the page hands them up through `RailHeadings`. They are the ones the server
// pass gave ids (`wiki-formant/headings`), so "on this page" scans no DOM, runs
// no MutationObserver, and cannot list an anchor the article lacks.
const RailHeadingsContext = createContext<{ headings: TocHeading[]; set: (headings: TocHeading[]) => void } | null>(null);

/**
 * Wrap the layout that contains both the rail and its toggle. It holds the
 * rail's collapse state, remembered across loads and defaulted from the
 * viewport only when the reader has never chosen, and the article's headings.
 *
 * The reader's choice outranks the breakpoint. Someone who collapses the rail
 * on a laptop and then narrows the window has still collapsed the rail.
 */
export function SidebarProvider({ children }: { children: ReactNode }) {
  // Start open on the server and on the first client paint. SSR has no viewport
  // and no storage, so any other guess is a guaranteed mismatch on some loads.
  const [open, setOpenState] = useState(true);
  // Unknown until the effect has read matchMedia: one value, so the rail is
  // never mobile before it is ready, and `ready` is never set apart from it.
  const [viewport, setViewport] = useState<'unknown' | 'mobile' | 'desktop'>('unknown');
  const ready = viewport !== 'unknown';
  // Set as soon as the reader touches the control, so a later viewport change
  // cannot overwrite what they asked for.
  const chosen = useRef(false);

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${SIDEBAR_BREAKPOINT - 1}px)`);
    const stored = readStored();

    const apply = (matches: boolean) => {
      setViewport(matches ? 'mobile' : 'desktop');
      // The breakpoint supplies a default, never an override: a choice made
      // outranks what storage remembers, which outranks the viewport.
      setOpenState(current => (chosen.current ? current : stored ?? !matches));
      // The breakpoint is known twice, here and in the stylesheet's media
      // query, and neither can read the other. `--rail-floating: 1` inside that
      // query opts a stylesheet into this check, so the two cannot part quietly.
      // Development only: a wiring mistake, caught once at the desk.
      if (process.env.NODE_ENV !== 'production') {
        const floating = getComputedStyle(document.documentElement).getPropertyValue('--rail-floating').trim();
        if (floating && (floating === '1') !== matches) {
          console.error(
            `wiki-formant: the rail's breakpoint disagrees between CSS and JS. JS floats the rail below ${SIDEBAR_BREAKPOINT}px, ` +
              `while --rail-floating says it ${floating === '1' ? 'should float' : 'should be a column'} at this width. ` +
              `Set --rail-floating: 1 inside (max-width: ${SIDEBAR_BREAKPOINT - 1}px).`,
          );
        }
      }
    };

    apply(mql.matches);

    const handler = (e: MediaQueryListEvent) => apply(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  const setOpen = useCallback((next: boolean) => {
    chosen.current = true;
    setOpenState(next);
    try {
      window.localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0');
    } catch {
      /* storage unavailable — the choice still holds for this page */
    }
  }, []);

  // One source of truth either side of hydration: the boot script writes this
  // attribute before first paint, and once storage has been read the hook owns
  // it. Not before: this effect runs in the same commit as the read above, with
  // `open` still the server's `true`, and writing "open" there over a stamped
  // "closed" widened a remembered-closed rail for one frame and then slid it
  // shut — the very slide the boot script exists to prevent.
  useEffect(() => {
    if (!ready) return;
    document.documentElement.setAttribute(SIDEBAR_ATTRIBUTE, open ? 'open' : 'closed');
  }, [open, ready]);

  const state = useMemo(
    () => ({ open, setOpen, toggle: () => setOpen(!open), isMobile: viewport === 'mobile', ready }),
    [open, setOpen, viewport, ready],
  );
  const [headings, setHeadings] = useState<TocHeading[]>([]);
  const outline = useMemo(
    () => ({ headings, set: (next: TocHeading[]) => setHeadings(prev => (sameHeadings(prev, next) ? prev : next)) }),
    [headings],
  );
  return createElement(SidebarContext.Provider, { value: state }, createElement(RailHeadingsContext.Provider, { value: outline }, children));
}

/**
 * An article's headings, in the rail's "On this page" while this is mounted.
 * Render it in the page beside a rail its layout mounts; a page with none
 * leaves the list empty. The editor passes the headings of what is being
 * written, so the list follows the draft.
 */
export function RailHeadings({ headings }: { headings: TocHeading[] }) {
  const set = useContext(RailHeadingsContext)?.set;
  useLayoutEffect(() => {
    set?.(headings);
  }, [set, headings]);
  useLayoutEffect(() => () => set?.([]), [set]);
  return null;
}

/**
 * The rail's collapse state. Throws outside a provider rather than silently
 * handing back a second, unconnected copy — two sources of truth for one rail
 * is the failure this context exists to prevent.
 */
export function useSidebar(): SidebarState {
  const ctx = useContext(SidebarContext);
  if (!ctx) throw new Error('useSidebar must be used within a <SidebarProvider>');
  return ctx;
}

// ---- table of contents ------------------------------------------------------

export interface TocHeading {
  id: string;
  text: string;
  /** 1 for `<h1>`, 2 for `<h2>`, and so on. */
  level: number;
}

const sameHeadings = (a: TocHeading[], b: TocHeading[]): boolean =>
  a.length === b.length && a.every((h, i) => h.id === b[i]!.id && h.text === b[i]!.text);

interface TocOptions {
  /** Fallback offset in px when `--rail-top`, the sticky header's height the rail clears, is unset or unparseable. */
  offsetFallback?: number;
  /** Indent per heading level, in rem. Set 0 for a flat list, whose items then
   *  take their padding from the stylesheet: an inline `padding-left: 0` beat it. */
  indentRem?: number;
}

/**
 * An "on this page" list with scroll-spy, in the rail's `wiki-rail__*` classes:
 * an IntersectionObserver tracks the section under the viewport top, the
 * earliest visible heading in document order winning. `headings` carry the
 * ids the server gave them (`wiki-formant/headings`), never ids read from the
 * DOM: an id is a URL, and one minted in the browser is not the one the wiki
 * published.
 */
function TableOfContents({ headings, offsetFallback = 64, indentRem = 0.75 }: TocOptions & { headings: TocHeading[] }) {
  const [expanded, setExpanded] = useState(true);
  const [activeId, setActiveId] = useState('');

  useEffect(() => {
    if (!headings.length) return;
    const order = new Map(headings.map((h, i) => [h.id, i]));
    const visible = new Set<string>();

    const styles = getComputedStyle(document.documentElement);
    const rem = parseFloat(styles.fontSize) || 16;
    const raw = styles.getPropertyValue('--rail-top').trim();
    // A custom property may be in rem or px; both appear across these wikis.
    const parsed = parseFloat(raw);
    const offset = Number.isNaN(parsed) ? offsetFallback : raw.endsWith('rem') ? parsed * rem : parsed;
    const topOffset = Math.round(offset + rem * 0.5);

    const observer = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target.id);
          else visible.delete(e.target.id);
        }
        // The earliest visible heading in document order is the section the
        // reader is in, not whichever entry fired last.
        const first = [...visible].sort((a, b) => order.get(a)! - order.get(b)!)[0];
        if (first) setActiveId(first);
      },
      { rootMargin: `-${topOffset}px 0px -75% 0px`, threshold: 0 },
    );

    for (const h of headings) {
      const el = document.getElementById(h.id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [headings, offsetFallback]);

  if (!headings.length) return null;
  // Until the observer reports a section, the first heading is the one the reader is in.
  const currentId = activeId || headings[0]!.id;
  const label = 'On this page';

  return (
    <div className="wiki-rail__group">
      <button type="button" onClick={() => setExpanded(v => !v)} className="wiki-rail__toc-btn" aria-expanded={expanded}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
          <path d={expanded ? 'm6 9 6 6 6-6' : 'm9 18 6-6-6-6'} />
        </svg>
        <span className="wiki-rail__label">{label}</span>
      </button>
      {expanded && (
        <nav className="wiki-rail__toc-list" aria-label={label}>
          {headings.map(h => (
            // A link, so the section is in the URL to share, Back returns to it,
            // and a modified click opens it elsewhere; a plain click scrolls
            // smoothly instead of jumping. Each site's `scroll-padding-top`
            // clears its header on both paths.
            <a
              key={h.id}
              href={`#${h.id}`}
              onClick={e => {
                const el = document.getElementById(h.id);
                if (!navigable(e) || !el) return;
                e.preventDefault();
                setActiveId(h.id);
                el.scrollIntoView({ behavior: 'smooth' });
                // The router's own state is kept, or Next treats Back as a new page.
                if (location.hash !== `#${h.id}`) history.pushState(history.state, '', `#${h.id}`);
              }}
              className={cx('wiki-rail__toc-item', currentId === h.id && 'wiki-rail__toc-item--active')}
              aria-current={currentId === h.id ? 'location' : undefined}
              style={(h.level - 1) * indentRem ? { paddingLeft: `${(h.level - 1) * indentRem}rem` } : undefined}
            >
              {h.text}
            </a>
          ))}
        </nav>
      )}
    </div>
  );
}

// ---- outside clicks ---------------------------------------------------------

/**
 * Calls `onClose` on any mousedown outside the returned ref's element.
 *
 * The `offsetParent` check is the whole reason this is shared: without it a
 * container that is `display: none` at the current breakpoint still claims outside-clicks
 * — so a tap anywhere on a phone dismisses a popover the reader is looking at,
 * because the hidden desktop copy of it answered first.
 *
 * `onClose` is an effect dependency: wrap it in `useCallback` or hoist it, or
 * the listener is torn down and rebuilt on every render.
 */
export function useClickOutside<T extends HTMLElement>(onClose: () => void) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const el = ref.current;
      if (el && el.offsetParent !== null && !el.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose]);
  return ref;
}

// ---- menu ---------------------------------------------------------------------

export interface MenuProps {
  /** The button's name and tooltip, and the panel's name. */
  label: string;
  /** What the button shows: an icon, an avatar. */
  trigger: ReactNode;
  children: ReactNode;
  /** The button's classes; a header's button by default. */
  triggerClassName?: string;
  className?: string | undefined;
}

/**
 * A panel that opens from a button and hangs from it: an account menu, a
 * page's tools. The browser's own `popover`, so a click outside and Escape shut
 * it, one open menu shuts another, and it sits above every stacking context
 * with no script; `base.css` anchors it to its button as `.menu`, its rows
 * `.menu__item`. A link or button inside shuts it once clicked, unless it
 * carries `data-keep-open`. Its contents render the first time it opens and
 * stay, so what they fetch is fetched when a reader first asks, not on every
 * page that has the button.
 */
export function Menu({ label, trigger, children, triggerClassName = 'header-btn', className }: MenuProps) {
  const id = useId();
  const anchor = `--menu-${id.replace(/[^\w-]/g, '')}`;
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button type="button" className={triggerClassName} popoverTarget={id} aria-label={label} title={label} style={{ anchorName: anchor } as CSSProperties}>
        {trigger}
      </button>
      <div
        id={id}
        popover="auto"
        role="group"
        aria-label={label}
        className={cx('menu', className)}
        style={{ positionAnchor: anchor } as CSSProperties}
        onBeforeToggle={e => e.newState === 'open' && setOpened(true)}
        onClick={e => {
          const hit = (e.target as Element).closest('a, button');
          if (hit && !hit.closest('[data-keep-open]')) e.currentTarget.hidePopover();
        }}
      >
        {opened && children}
      </div>
    </>
  );
}

export interface AccountSlotProps {
  /** `unknown` until the session is read, when neither the menu nor the sign-in shows: either could be the wrong one for a beat. */
  status: 'unknown' | 'signedIn' | 'signedOut';
  /** The signed-in menu's button: an avatar. */
  avatar: ReactNode;
  /** The signed-in menu's rows. */
  children: ReactNode;
  /** What a reader who is not signed in sees: a sign-in button, or a menu of ways in. */
  signIn: ReactNode;
  /** In place of either while the session is read; a disc the size of a header button by default. */
  pending?: ReactNode;
  label?: string;
  /** The menu's classes. */
  className?: string;
}

/**
 * The header's account corner: a placeholder while the session is read, the
 * account `Menu` once signed in, the way in otherwise.
 */
export function AccountSlot({ status, avatar, children, signIn, pending, label = 'Account menu', className }: AccountSlotProps) {
  if (status === 'unknown') return pending ?? <span className="account-slot__pending" aria-hidden />;
  if (status === 'signedOut') return signIn;
  return (
    <Menu label={label} trigger={avatar} className={className}>
      {children}
    </Menu>
  );
}

// ---- typeahead --------------------------------------------------------------

const TYPEAHEAD_IDLE = { status: 'idle' } as const;
const NO_ITEMS: never[] = [];

export interface TypeaheadOptions<T> {
  /**
   * Runs the search. MUST be referentially stable — a module function, a server
   * action, or something wrapped in `useCallback` — because it is an effect
   * dependency and an inline arrow re-runs the search on every render.
   *
   * The `signal` is optional to implement: a REST fetcher should forward it, a
   * server action simply declares one parameter and ignores it.
   */
  fetch: (query: string, signal: AbortSignal) => Promise<T[]>;
  onPick: (item: T) => void;
  /** Runs after Escape has cleared the list, for surface-level dismissal. */
  onEscape?: () => void;
  /** Queries shorter than this never reach `fetch`. */
  minLength?: number | undefined;
}

/**
 * What the list is answering. A failed search is its own state, never an empty
 * list: "no pages found" for a 429 tells the reader the page does not exist.
 * `searching` keeps the last answer's items on screen until this one lands.
 */
export type TypeaheadResults<T> =
  | { status: 'idle' }
  | { status: 'searching'; query: string; items: T[] }
  | { status: 'found'; query: string; items: T[] }
  | { status: 'failed'; query: string };

export interface TypeaheadState<T> {
  query: string;
  setQuery: (query: string) => void;
  debouncedQuery: string;
  results: TypeaheadResults<T>;
  /** The rows on screen: `results.items` where it has any, else none. */
  items: T[];
  highlight: number;
  setHighlight: (index: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  /** Drop the results, keep the query. For an outside click. */
  clearItems: () => void;
  /**
   * Ask again for the query the field still holds, from the cache where it can.
   * For a field refocused after `clearItems`: setting the same query again
   * changes nothing, so it cannot bring the list back.
   */
  reopen: () => void;
  /** Drop everything. For a pick, or a closing popover. */
  reset: () => void;
  /**
   * The listbox contract a typeahead owes a screen reader, ready to spread:
   * `inputProps` on the field, `listProps` on the `role="listbox"` container,
   * `optionProps(i)` on each `role="option"` row, and `aria-activedescendant`,
   * which announces the highlighted row as the reader arrows through it. A
   * combobox without it is a text field that silently changes what Enter does.
   *
   * Pass a `listKey` when one hook feeds more than one rendered list — a header
   * with a desktop and a mobile field renders both into the same document, and
   * one id set across the two duplicates every option id. `open` is false
   * while the surface hides a list the hook still holds, so the field claims
   * no list that is not in the document.
   */
  combobox: (listKey?: string, open?: boolean) => {
    inputProps: {
      role: 'combobox';
      'aria-expanded': boolean;
      'aria-controls': string;
      'aria-autocomplete': 'list';
      'aria-activedescendant': string | undefined;
    };
    listProps: { id: string; role: 'listbox' };
    optionProps: (index: number) => { id: string; role: 'option'; 'aria-selected': boolean };
  };
}

/**
 * The debounced-search state machine behind every typeahead on these sites:
 *
 *   - a **request-id guard**, so a slow response cannot paint over a newer one:
 *     without it, the results you are reading can be for a query you have
 *     already replaced.
 *   - **keyboard navigation**, since a site's search is often its primary
 *     navigation.
 *   - **abort and a per-query cache**. The cache is
 *     per mount, not module-level, so a stale result cannot outlive the page.
 *
 * The debounce is inlined rather than pulled from a package: this one is nine
 * lines, and a dependency for nine lines is not worth one.
 */
export function useTypeahead<T>({
  fetch,
  onPick,
  onEscape,
  minLength = 1,
}: TypeaheadOptions<T>): TypeaheadState<T> {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [results, setResults] = useState<TypeaheadResults<T>>(TYPEAHEAD_IDLE);
  const [highlight, setHighlight] = useState(0);
  // Bumped by `reopen`, so the search effect runs again over an unchanged query.
  const [round, setRound] = useState(0);
  const requestId = useRef(0);
  const cached = useRef(new Map<string, T[]>());
  const items = results.status === 'searching' || results.status === 'found' ? results.items : NO_ITEMS;

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const q = debounced.trim();
    if (q.length < minLength) {
      // Bump the id so an in-flight request for a longer query cannot land
      // after the field has been cleared.
      requestId.current++;
      setResults(TYPEAHEAD_IDLE);
      return;
    }

    const hit = cached.current.get(q);
    if (hit) {
      requestId.current++;
      setResults({ status: 'found', query: q, items: hit });
      setHighlight(0);
      return;
    }

    const id = ++requestId.current;
    const controller = new AbortController();
    setResults(r => ({ status: 'searching', query: q, items: r.status === 'searching' || r.status === 'found' ? r.items : NO_ITEMS }));

    fetch(q, controller.signal).then(
      rows => {
        if (id !== requestId.current) return;
        cached.current.set(q, rows);
        setResults({ status: 'found', query: q, items: rows });
        setHighlight(0);
      },
      () => {
        // An abort is the expected path for every superseded query, and the id
        // check drops it. A real failure is never cached, so asking again retries.
        if (id !== requestId.current) return;
        setResults({ status: 'failed', query: q });
      },
    );

    return () => controller.abort();
  }, [debounced, fetch, minLength, round]);

  // Dismissing the list also drops the search in flight, or its answer would
  // bring back the list the reader just closed.
  const clearItems = useCallback(() => {
    requestId.current++;
    setResults(TYPEAHEAD_IDLE);
  }, []);

  const reopen = useCallback(() => setRound(r => r + 1), []);

  const reset = useCallback(() => {
    requestId.current++;
    setQuery('');
    setDebounced('');
    setResults(TYPEAHEAD_IDLE);
    setHighlight(0);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      clearItems();
      onEscape?.();
      return;
    }
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight(h => (h + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight(h => (h - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      // The list answers the last settled query. Typed past it, Enter falls
      // through to the form, so it submits what was typed, not a stale pick.
      if (query !== debounced || results.status !== 'found') return;
      e.preventDefault();
      const target = items[highlight];
      if (target) onPick(target);
    }
  };

  // The ids have to be stable per mount and unique per surface; `useId` is what
  // makes a second typeahead on the same page legal.
  const baseId = useId();
  const combobox = useCallback<TypeaheadState<T>['combobox']>(
    (listKey, open = true) => {
      const list = listKey ? `${baseId}-${listKey}` : `${baseId}-list`;
      const expanded = open && items.length > 0;
      // Omitted rather than emptied when nothing is highlighted or the list is
      // closed: an id that resolves to no element is worse than no attribute.
      const active = expanded && highlight >= 0 && highlight < items.length;
      return {
        inputProps: {
          role: 'combobox',
          'aria-expanded': expanded,
          'aria-controls': list,
          'aria-autocomplete': 'list',
          'aria-activedescendant': active ? `${list}-opt-${highlight}` : undefined,
        },
        listProps: { id: list, role: 'listbox' },
        optionProps: index => ({ id: `${list}-opt-${index}`, role: 'option', 'aria-selected': index === highlight }),
      };
    },
    [baseId, items.length, highlight],
  );

  return {
    query,
    setQuery,
    debouncedQuery: debounced,
    results,
    items,
    highlight,
    setHighlight,
    onKeyDown,
    clearItems,
    reopen,
    reset,
    combobox,
  };
}

// ---- link preview -----------------------------------------------------------

/** What a preview endpoint answers for a page: 200 with this, or 404 for an address that is no page. */
export interface LinkPreviewData {
  title: string;
  excerpt?: string | null;
  bannerImage?: string | null;
}

export interface WikiLinkPreviewProps {
  /** Asked `GET <endpoint>?path=<the link's path, no leading slash>`. */
  endpoint: string;
  /** The element whose links get a card: the article's column. */
  scope: string;
  /**
   * A query container the card is drawn inside. A fixed box inside one is placed
   * against it rather than the window, so the card's place is taken back to it.
   */
  container?: string;
}

/** A same-site page address: not another origin, not a file. */
const pageHref = (href: string): boolean => href.startsWith('/') && !href.startsWith('//') && !/\.\w+$/.test(href.split(/[?#]/)[0]!);

/** The card's size and least gap from the window's edge, in px, and its delays in ms. */
const CARD = { width: 320, height: 200, margin: 8, show: 350, hide: 200 };

/**
 * Wikipedia-style hover cards over the internal links in `scope`, each read
 * from `endpoint`. Its props are data, so a server layout mounts it as it is.
 *
 * One delegated listener on `document` rather than a component per link, which
 * is what makes this viable over an article holding hundreds of anchors. A
 * 350ms intent delay, a 200ms grace so the cursor can cross the gap into the
 * card, a viewport clamp and a per-href cache. Which links have a page is the
 * endpoint's answer, a 404, which is cached for the visit; a throw (a 429, a
 * 5xx) is asked again on the next hover.
 */
export function WikiLinkPreview({ endpoint, scope, container }: WikiLinkPreviewProps) {
  const [card, setCard] = useState<{ data: LinkPreviewData; left: number; top: number; above: boolean } | null>(null);
  const cache = useRef(new Map<string, LinkPreviewData | null>());
  const showTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeHref = useRef<string | null>(null);

  const hide = useCallback(() => {
    hideTimer.current = setTimeout(() => {
      activeHref.current = null;
      setCard(null);
    }, CARD.hide);
  }, []);

  useEffect(() => {
    const clearTimers = () => {
      clearTimeout(showTimer.current);
      clearTimeout(hideTimer.current);
    };

    const onOver = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest('a');
      if (!anchor?.closest(scope)) return;
      const href = (anchor.getAttribute('href') ?? '').replace(/[#?].*$/, '');
      if (!pageHref(href)) return;
      // Re-entering the link the card is already for: cancel the pending hide
      // rather than refetching and re-placing an identical card.
      if (activeHref.current === href) {
        clearTimeout(hideTimer.current);
        return;
      }
      // A new link retires the last one's card at once: the grace is for
      // crossing into that card, and the cursor has gone somewhere else.
      clearTimers();
      setCard(null);
      activeHref.current = href;

      showTimer.current = setTimeout(async () => {
        let data = cache.current.get(href);
        if (data === undefined) {
          // Only an answer is cached. A failed fetch shows no card this time and
          // is asked again on the next hover, where caching it as "no preview"
          // hid that link's card for the rest of the visit.
          try {
            const res = await fetch(`${endpoint}?${new URLSearchParams({ path: href.replace(/^\/+|\/+$/g, '') })}`);
            if (res.status !== 404 && !res.ok) return;
            data = res.status === 404 ? null : ((await res.json()) as LinkPreviewData);
          } catch {
            return;
          }
          cache.current.set(href, data);
        }
        // The cursor may have moved on during the fetch.
        if (activeHref.current !== href || data === null) return;
        const rect = anchor.getBoundingClientRect();
        const above = rect.bottom + CARD.height > window.innerHeight && rect.top > CARD.height;
        setCard({
          data,
          left: Math.max(CARD.margin, Math.min(rect.left, window.innerWidth - CARD.width - CARD.margin)),
          top: above ? rect.top - CARD.margin : rect.bottom + CARD.margin,
          above,
        });
      }, CARD.show);
    };

    const onOut = (e: MouseEvent) => {
      // Moving within the link (onto a <code> or <em> in it), or into the card
      // itself, is not leaving. Leaving cancels the pending show, and re-entering
      // the same link does not start it again.
      const to = e.relatedTarget as HTMLElement | null;
      if (to && ((e.target as HTMLElement | null)?.closest('a')?.contains(to) || to.closest('.link-preview-card'))) return;
      clearTimers();
      hide();
    };

    document.addEventListener('mouseover', onOver);
    document.addEventListener('mouseout', onOut);
    return () => {
      clearTimers();
      document.removeEventListener('mouseover', onOver);
      document.removeEventListener('mouseout', onOut);
    };
  }, [endpoint, scope, hide]);

  if (!card) return null;
  const { title, excerpt, bannerImage } = card.data;
  const box = container ? document.querySelector(container)?.getBoundingClientRect() : undefined;
  return (
    <div
      className="link-preview-card"
      style={{ left: card.left - (box?.left ?? 0), top: card.top - (box?.top ?? 0), transform: card.above ? 'translateY(-100%)' : undefined }}
      onMouseEnter={() => clearTimeout(hideTimer.current)}
      onMouseLeave={hide}
    >
      {bannerImage && <img src={bannerImage} alt="" className="link-preview-banner" loading="lazy" />}
      <div className="link-preview-body">
        <div className="link-preview-title">{title}</div>
        {excerpt && <p className="link-preview-excerpt">{excerpt}</p>}
      </div>
    </div>
  );
}

// ---- table sort -------------------------------------------------------------

export type SortDirection = 'asc' | 'desc';

export interface TableSortState<T, K extends string> {
  sorted: T[];
  sortKey: K;
  direction: SortDirection;
  /** Spread onto a header cell. `active` is what drives `aria-sort`. */
  headerProps: (key: K) => {
    sortKey: K;
    active: boolean;
    direction: SortDirection;
    onSort: (key: K) => void;
    'aria-sort': 'ascending' | 'descending' | 'none';
  };
  toggle: (key: K) => void;
}

/**
 * One active column, direction toggling on re-click, every table the same.
 * The comparators are a record, so adding a column is a map entry rather than
 * another branch.
 *
 * `aria-sort` is emitted here because a sortable column that never announces
 * its direction is a button whose effect a screen reader cannot observe.
 */
export function useTableSort<T, K extends string>(
  rows: readonly T[],
  config: {
    defaultKey: K;
    comparators: Record<K, (a: T, b: T) => number>;
    /**
     * Which way a column sorts when it is first pressed. A function because the
     * answer is per column, not per table: a name column wants A–Z and a
     * numeric one wants largest first, and a table that opens every column
     * descending puts Z at the top of its only text column.
     */
    defaultDirection?: SortDirection | ((key: K) => SortDirection);
  },
): TableSortState<T, K> {
  const { defaultKey, comparators, defaultDirection = 'desc' } = config;
  const directionFor = useCallback(
    (key: K): SortDirection =>
      typeof defaultDirection === 'function' ? defaultDirection(key) : defaultDirection,
    [defaultDirection],
  );
  const [sortKey, setSortKey] = useState<K>(defaultKey);
  const [direction, setDirection] = useState<SortDirection>(() => directionFor(defaultKey));

  const toggle = useCallback(
    (key: K) => {
      if (key === sortKey) setDirection(d => (d === 'desc' ? 'asc' : 'desc'));
      else {
        setSortKey(key);
        setDirection(directionFor(key));
      }
    },
    [sortKey, directionFor],
  );

  const sorted = useMemo(() => {
    const comparator = comparators[sortKey];
    if (!comparator) return [...rows];
    const multiplier = direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => multiplier * comparator(a, b));
  }, [rows, sortKey, direction, comparators]);

  const headerProps = useCallback(
    (key: K) => {
      const active = key === sortKey;
      return {
        sortKey: key,
        active,
        direction,
        onSort: toggle,
        'aria-sort': (active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none') as
          | 'ascending'
          | 'descending'
          | 'none',
      };
    },
    [sortKey, direction, toggle],
  );

  return { sorted, sortKey, direction, headerProps, toggle };
}

/**
 * The header cell `useTableSort` drives: spread `headerProps(key)` onto it.
 *
 * The press target is a `<button>` inside the `<th>`, never the cell itself: a
 * cell with an `onClick` cannot be reached or pressed from the keyboard. The markup is the
 * one `sortTables` in `wiki-formant/dom` writes for tables stored in articles,
 * so one stylesheet rule keyed on `aria-sort` draws both kinds of arrow.
 */
export function SortHeader<K extends string>({
  sortKey,
  onSort,
  active: _active,
  direction: _direction,
  'aria-sort': ariaSort,
  label,
  icon,
  children,
  ...th
}: Omit<ThHTMLAttributes<HTMLTableCellElement>, 'aria-sort' | 'children'> &
  ReturnType<TableSortState<unknown, K>['headerProps']> & {
    /** Names a header whose content is an icon, for the button and its tooltip. */
    label?: string;
    /** Drawn after the content, e.g. a sort glyph; CSS on `aria-sort` is the default. */
    icon?: ReactNode;
    children: ReactNode;
  }) {
  return (
    <th scope="col" {...th} aria-sort={ariaSort}>
      <button type="button" className="sort-header" onClick={() => onSort(sortKey)} title={label} aria-label={label}>
        {children}
        {icon}
      </button>
    </th>
  );
}

// ---- block editing ------------------------------------------------------------

export interface BlockOperations<T> {
  selectedIndex: number | null;
  setSelectedIndex: (i: number | null) => void;
  update: (i: number, block: T) => void;
  remove: (i: number) => void;
  duplicate: (i: number) => void;
  /** No-op when `to` is off either end. */
  move: (from: number, to: number) => void;
  insert: (block: T, at?: number) => void;
}

/**
 * The five edits every block editor makes to its list, with stable callbacks.
 *
 * The list and its setter are read through refs written after render, so a row
 * memoised on these callbacks does not re-render on every keystroke elsewhere
 * — and the setter may be a `useState` setter or a parent's `onChange`. Creating and
 * duplicating a block stay with the caller, whose union it is.
 */
export function useBlockOperations<T>(
  blocks: readonly T[],
  setBlocks: (next: T[]) => void,
  options: { duplicate: (block: T) => T },
): BlockOperations<T> {
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const latest = useRef({ blocks, setBlocks, clone: options.duplicate });
  useEffect(() => {
    latest.current = { blocks, setBlocks, clone: options.duplicate };
  });

  const update = useCallback((i: number, block: T) => {
    const { blocks, setBlocks } = latest.current;
    setBlocks(blocks.map((b, j) => (j === i ? block : b)));
  }, []);
  const remove = useCallback((i: number) => {
    const { blocks, setBlocks } = latest.current;
    setBlocks(blocks.filter((_, j) => j !== i));
    setSelectedIndex(null);
  }, []);
  const duplicate = useCallback((i: number) => {
    const { blocks, setBlocks, clone } = latest.current;
    const source = blocks[i];
    if (source === undefined) return;
    setBlocks([...blocks.slice(0, i + 1), clone(source), ...blocks.slice(i + 1)]);
    setSelectedIndex(i + 1);
  }, []);
  const move = useCallback((from: number, to: number) => {
    const { blocks, setBlocks } = latest.current;
    if (to < 0 || to >= blocks.length || from === to) return;
    const next = [...blocks];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    setBlocks(next);
    setSelectedIndex(to);
  }, []);
  const insert = useCallback((block: T, at?: number) => {
    const { blocks, setBlocks } = latest.current;
    const i = at ?? blocks.length;
    setBlocks([...blocks.slice(0, i), block, ...blocks.slice(i)]);
    setSelectedIndex(i);
  }, []);

  return { selectedIndex, setSelectedIndex, update, remove, duplicate, move, insert };
}

export interface BlockActionsProps {
  index: number;
  total: number;
  ops: Pick<BlockOperations<unknown>, 'move' | 'duplicate' | 'remove'>;
  icons: { up: ReactNode; down: ReactNode; duplicate?: ReactNode; remove: ReactNode };
  className?: string;
  buttonClassName?: string;
  /** Names the block in each button's label, e.g. "Move Table up". */
  blockLabel?: string;
}

/**
 * Move up, move down, duplicate, delete. Every button has an accessible name
 * and the moves are disabled at the ends. Clicks do not bubble, so a row that selects on
 * click is not also selected by pressing delete in it. Omit `icons.duplicate`
 * for a bar without it.
 */
export function BlockActions({ index, total, ops, icons, className, buttonClassName, blockLabel }: BlockActionsProps) {
  const name = (verb: string, rest = '') => (blockLabel ? `${verb} ${blockLabel}${rest}` : `${verb}${rest}`);
  const button = (label: string, icon: ReactNode, run: () => void, disabled = false) => (
    <button
      type="button"
      className={buttonClassName}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={e => {
        e.stopPropagation();
        run();
      }}
    >
      {icon}
    </button>
  );
  return (
    <span className={className}>
      {button(name('Move', ' up'), icons.up, () => ops.move(index, index - 1), index === 0)}
      {button(name('Move', ' down'), icons.down, () => ops.move(index, index + 1), index === total - 1)}
      {icons.duplicate !== undefined && button(name('Duplicate'), icons.duplicate, () => ops.duplicate(index))}
      {button(name('Delete'), icons.remove, () => ops.remove(index))}
    </span>
  );
}

// ---- leaving an edit ---------------------------------------------------------

/**
 * Asks before an edit with unsaved changes is left. While `dirty`, a reload or
 * a closed tab gets the browser's own prompt; an in-app exit (a Back link,
 * Cancel) never passes through `beforeunload`, so it asks `confirmLeave()`,
 * the function this returns, and goes only on a true.
 *
 * Pass false once a save has landed if the page then leaves by a full load
 * (`location.href = …`), or the save's own exit asks the question.
 */
export function useUnsavedChanges(dirty: boolean, message = 'Leave without saving your changes?'): () => boolean {
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return useCallback(() => !dirty || window.confirm(message), [dirty, message]);
}

/** Sent on `window` before a shortcut saves: a field that holds its edits back reports them, rendered, before it returns. */
export const REPORT_EDITS = 'wiki-formant:report-edits';

/**
 * ⌘S, or Ctrl+S, runs `save` in place of the browser saving the page as a
 * file. `save` is read when the key is pressed, so it may close over state,
 * and after `REPORT_EDITS`, so that state holds the last keystroke.
 */
export function useSaveShortcut(save: () => void): void {
  const latest = useRef(save);
  useEffect(() => {
    latest.current = save;
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        window.dispatchEvent(new Event(REPORT_EDITS));
        latest.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/**
 * The app's words for a failed save, in place of the body's `error` and the
 * defaults: `status` null and `response` null when nothing arrived. Undefined
 * leaves the default.
 */
export type SaveWords = (status: number | null, body: unknown, response: Response | null) => string | undefined;

export interface SaveSession<X extends SaveExtra = never> {
  phase: SavePhase<X>;
  /**
   * Send one save, unless one is in flight, the page is in conflict or the
   * app holds its own phase (`canStartSave`). `send` answers a `Response`
   * (its JSON is read here) or a server action's `ActionAnswer`; a throw is
   * an answer that never came. Resolves to the answer's body when this save
   * landed, else null, so a caller navigates on a landing and nothing else.
   */
  save: (send: () => Promise<Response | ActionAnswer>, words?: SaveWords) => Promise<{ body: unknown } | null>;
  /** The draft changed: a failure goes. */
  edit: () => void;
  /** Back to idle, after a reload, a restore or the app's own phase; an answer still on its way is dropped. */
  reset: () => void;
  /** Enter a phase directly: the app's own (`{ kind: 'deleting' }`), or a failure found before sending. */
  set: (phase: SavePhase<X>) => void;
}

/**
 * One save at a time, moved by `savePhaseAfter` (`wiki-formant/save`). Each
 * save is a new attempt and only its answer moves the phase, so a late answer
 * never lands over a newer save or after a reset; every send ends in a phase
 * of its own, so Saving… never sticks. What a save does after it lands
 * (navigate, refresh, clear a field) stays the caller's.
 */
export function useSavePhase<X extends SaveExtra = never>(initial: SavePhase<X> = { kind: 'idle' }): SaveSession<X> {
  const [phase, setPhase] = useState(initial);
  // The phase as of the last move, read synchronously so a second Save in the
  // same tick sees the first one's `saving`.
  const current = useRef(initial);
  const attempts = useRef(0);
  const move = useCallback((next: SavePhase<X>) => {
    current.current = next;
    setPhase(next);
  }, []);
  const step = useCallback((event: SaveEvent) => move(savePhaseAfter(current.current, event)), [move]);

  const save = useCallback<SaveSession<X>['save']>(
    async (send, words) => {
      if (!canStartSave(current.current)) return null;
      const attempt = ++attempts.current;
      step({ type: 'save-start', attempt });
      let status: number;
      let body: unknown;
      let response: Response | null = null;
      try {
        const answer = await send();
        if (typeof Response !== 'undefined' && answer instanceof Response) {
          response = answer;
          status = answer.status;
          body = await answer.json().catch(() => null);
        } else {
          ({ status, body } = answerOf(answer as ActionAnswer));
        }
      } catch {
        step({ type: 'network-error', attempt, error: words?.(null, null, null) });
        return null;
      }
      const mine = current.current.kind === 'saving' && (current.current as { attempt: number }).attempt === attempt;
      const landed = status >= 200 && status < 300;
      step({ type: 'answer', attempt, status, body, error: landed ? undefined : words?.(status, body, response) });
      return mine && landed ? { body } : null;
    },
    [step],
  );
  const edit = useCallback(() => step({ type: 'edit' }), [step]);
  const reset = useCallback(() => step({ type: 'reset' }), [step]);

  return { phase, save, edit, reset, set: move };
}

/**
 * "/" opens search from anywhere, Wikipedia's key, unless the reader is
 * already typing; ⌘K (Ctrl+K off a Mac) opens it even then, since the modifier
 * cannot be typed into a field by accident. `open` focuses the field, or opens
 * whatever holds it, and returns false when there is nothing to open (a field
 * hidden at this width), which leaves the key to the page.
 */
export function useSearchShortcut(open: () => boolean | void): void {
  const latest = useRef(open);
  useEffect(() => {
    latest.current = open;
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const commandK = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
      if (!commandK) {
        if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      }
      if (latest.current() !== false) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/**
 * Calls `read` every `ms` while the tab is visible: at once on start and on
 * coming back, never while hidden, since a backgrounded tab asking forever is
 * the whole cost of a live feed and nobody is reading it. Each read gets a
 * signal that aborts when the next one starts, the poll stops or the component
 * goes, so a late answer never lands over a newer one; `read` passes it to
 * `fetch` and writes nothing once it has aborted. `ms` null turns the poll off,
 * and a change in `deps` restarts it with an immediate read. `read` itself may
 * change on every render.
 */
export function usePoll(read: (signal: AbortSignal) => Promise<void>, ms: number | null, deps: DependencyList = []): void {
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
  });
  useEffect(() => {
    if (ms === null) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let current: AbortController | undefined;
    const tick = () => {
      current?.abort();
      const ctrl = (current = new AbortController());
      latest.current(ctrl.signal).catch(() => {});
    };
    const start = () => {
      if (timer) return;
      tick();
      timer = setInterval(tick, ms);
    };
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
      current?.abort();
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, ...deps]);
}

/** Focus a search field that is shown: `useSearchShortcut(() => focusShown(ref.current))`. */
const focusShown = (input: HTMLInputElement | null): boolean => {
  // A field hidden at this width has no offsetParent.
  if (!input?.offsetParent) return false;
  input.focus();
  return true;
};

// ---- search field -----------------------------------------------------------

/**
 * Classes added to the field's own, which are always drawn: `search-field`,
 * `__form`, `__input`, `__toggle`, `__list`, `__item` (`--active` on the row the
 * arrows chose), `__all` beside `__item` on the last row, and `__note`.
 * `base.css` draws the list and the note on the `--ui-*` tokens.
 */
export interface SearchFieldClassNames {
  /** The `<search>` landmark around everything. */
  root?: string;
  form?: string;
  input?: string;
  /** The magnifier a folded field shows in its place. */
  toggle?: string;
  list?: string;
  item?: string;
  /** On the row the arrows chose. */
  itemActive?: string;
  /** The list's last row, to the results page. */
  all?: string;
  /** The line a failed or empty search shows. */
  note?: string;
}

export interface SearchFieldProps<T> {
  /** The rows for `query`, first few only; a throw is a failed search, never "nothing". Module scope, so the reference is stable. */
  fetch: (query: string, signal: AbortSignal) => Promise<T[]>;
  minLength?: number;
  /** The results page, read with `?q=`: the form's GET target, Enter's destination and the list's last row. */
  action: string;
  /** Where a row leads. */
  hrefOf: (item: T) => string;
  /** A row's contents, inside the link the field draws. */
  renderRow: (item: T, query: string) => ReactNode;
  /** The router's push: a row and Enter navigate without a page load. */
  navigate: (href: string) => void;
  label: string;
  placeholder?: string;
  /** Given, the field is this magnifier until opened, and folds again when left empty. */
  icon?: ReactNode;
  /** Drawn in the form before the input: a leading magnifier. */
  before?: ReactNode;
  /** Drawn in the form after the input while a search is in flight. */
  spinner?: ReactNode;
  /** Shows a field "/" cannot reach because it is hidden: a closed rail opens. */
  reveal?: () => void;
  classNames?: SearchFieldClassNames;
  /** The last row's words. */
  all?: (query: string) => ReactNode;
  /** What a search that matched nothing says. */
  empty?: (query: string) => ReactNode;
  failed?: ReactNode;
}

const navigable = (e: ReactMouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

export interface SearchFoldProps {
  /** The magnifier's name and tooltip. */
  label: string;
  /** The magnifier shown while folded. None, and the field never folds. */
  icon?: ReactNode;
  /** Where the magnifier leads with no script: the search's own page. */
  href: string;
  /** Where the field was opened: when it changes, a page reached, the field folds again. */
  at?: string | number;
  /** The `<search>` landmark's classes. */
  className?: string;
  toggleClassName?: string;
  ref?: Ref<HTMLElement>;
  /** The field: any search form, or a function of `fold` that returns one. */
  children: ReactNode | ((fold: () => void) => ReactNode);
}

/**
 * A search in a header that is a magnifier until opened, by a click or "/",
 * when the field takes its place and the focus; Escape or leaving it empty
 * folds it again, and so does reaching another page (`at`). With no script the
 * magnifier is a link to the search's page. `SearchField`'s `icon` is this, and
 * a search form of a site's own can be wrapped in it.
 */
export function SearchFold({ label, icon, href, at = '', className, toggleClassName, ref, children }: SearchFoldProps) {
  const [openAt, setOpenAt] = useState<string | number | null>(null);
  const folded = !!icon && openAt !== at;
  const box = useRef<HTMLElement | null>(null);
  const setBox = (el: HTMLElement | null) => {
    box.current = el;
    if (typeof ref === 'function') ref(el);
    else if (ref) (ref as RefObject<HTMLElement | null>).current = el;
  };
  const fold = useCallback(() => setOpenAt(null), []);
  const input = () => box.current?.querySelector('input') ?? null;
  const foldIfEmpty = () => icon && !input()?.value && fold();

  useEffect(() => {
    if (icon && !folded) box.current?.querySelector('input')?.focus();
  }, [icon, folded]);
  useSearchShortcut(() => (folded ? (setOpenAt(at), true) : !!icon && focusShown(input())));

  if (folded)
    return (
      <search ref={setBox} className={className} data-folded="">
        <a
          href={href}
          className={toggleClassName}
          aria-label={label}
          title={label}
          onClick={e => {
            if (!navigable(e)) return;
            e.preventDefault();
            setOpenAt(at);
          }}
        >
          {icon}
        </a>
      </search>
    );
  return (
    <search
      ref={setBox}
      className={className}
      onKeyDown={e => e.key === 'Escape' && foldIfEmpty()}
      onBlur={e => !e.currentTarget.contains(e.relatedTarget) && foldIfEmpty()}
    >
      {typeof children === 'function' ? children(fold) : children}
    </search>
  );
}

/**
 * A search box with the first few rows under it, as the reader types. Enter
 * opens the results page, unless the arrows have chosen a row, which Enter then
 * opens; with no script the form's GET is all there is, and a row and the last
 * row are plain links. "/" reaches it from anywhere. Escape shuts the list, or
 * folds an empty iconified field; so does a click outside. The state machine is
 * `useTypeahead`; this is the one view of it the wikis' search boxes share.
 */
export function SearchField<T>({
  fetch,
  minLength,
  action,
  hrefOf,
  renderRow,
  navigate,
  label,
  placeholder = label,
  icon,
  before,
  spinner,
  reveal,
  classNames: c = {},
  all = q => <>Every result for “{q}”</>,
  empty = q => <>Nothing matches “{q}”.</>,
  failed = 'Search did not answer. Press Enter for the results page.',
}: SearchFieldProps<T>) {
  // The list under the box: open, open with a row chosen by the arrows, which Enter then opens, or shut. Shutting it forgets the choice.
  const [list, setList] = useState<'open' | 'chosen' | 'shut'>('open');
  // Each page left for counts up, which folds an iconified field (`SearchFold`'s `at`).
  const [left, setLeft] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const close = useCallback(() => setList('shut'), []);
  const ref = useClickOutside<HTMLElement>(close);
  const leave = (href: string) => {
    reset();
    setList('open');
    setLeft(n => n + 1);
    navigate(href);
  };
  const { query, setQuery, items, results, highlight, setHighlight, onKeyDown, reset, combobox } = useTypeahead<T>({
    fetch,
    minLength,
    onPick: item => leave(hrefOf(item)),
  });
  const q = query.trim();
  const resultsHref = `${action}?${new URLSearchParams({ q })}`;
  const chosen = list === 'chosen';
  const shut = list === 'shut';
  // What the box last heard for the words now in it.
  const answer = results.status !== 'idle' && results.query === q ? results.status : null;
  const open = !!q && !shut && items.length > 0;
  const { inputProps, listProps, optionProps } = combobox(undefined, open);

  useSearchShortcut(() => {
    if (focusShown(input.current) || !reveal) return;
    reveal();
    requestAnimationFrame(() => input.current?.focus());
  });

  const follow = (href: string) => (e: ReactMouseEvent) => {
    if (!navigable(e)) return;
    e.preventDefault();
    leave(href);
  };

  return (
    <SearchFold
      label={label}
      icon={icon}
      href={action}
      at={left}
      className={cx('search-field', c.root)}
      toggleClassName={cx('search-field__toggle', c.toggle)}
      ref={ref}
    >
      <form
        action={action}
        className={cx('search-field__form', c.form)}
        onSubmit={e => {
          e.preventDefault();
          if (q) leave(resultsHref);
        }}
      >
        {before}
        <input
          ref={input}
          type="search"
          name="q"
          autoComplete="off"
          className={cx('search-field__input', c.input)}
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setList('open');
          }}
          onFocus={() => setList(l => (l === 'shut' ? 'open' : l))}
          onKeyDown={e => {
            if (e.key === 'Escape') return close();
            if (e.key === 'Enter' && !chosen) return;
            // The first arrow chooses the first row (or the last, going up), not the one past the hook's resting highlight.
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !chosen && items.length) {
              e.preventDefault();
              setHighlight(e.key === 'ArrowDown' ? 0 : items.length - 1);
              setList('chosen');
              return;
            }
            onKeyDown(e);
          }}
          placeholder={placeholder}
          aria-label={label}
          {...inputProps}
          aria-activedescendant={chosen ? inputProps['aria-activedescendant'] : undefined}
        />
        {results.status === 'searching' && spinner}
        {open && (
          <div className={cx('search-field__list', c.list)} {...listProps}>
            {items.map((item, i) => {
              const href = hrefOf(item);
              const active = chosen && i === highlight;
              return (
                <a
                  key={href}
                  href={href}
                  className={cx('search-field__item', c.item, active && 'search-field__item--active', active && c.itemActive)}
                  onMouseEnter={() => setHighlight(i)}
                  onClick={follow(href)}
                  {...optionProps(i)}
                  aria-selected={active}
                >
                  {renderRow(item, q)}
                </a>
              );
            })}
            <a href={resultsHref} className={cx('search-field__item search-field__all', c.all)} onClick={follow(resultsHref)}>
              {all(q)}
            </a>
          </div>
        )}
        {q && !shut && answer === 'failed' && (
          <p className={cx('search-field__note', c.note)} aria-live="polite">
            {failed}
          </p>
        )}
        {q && !shut && answer === 'found' && !items.length && (
          <p className={cx('search-field__note', c.note)} aria-live="polite">
            {empty(q)}
          </p>
        )}
      </form>
    </SearchFold>
  );
}

// ---- category listing ----------------------------------------------------------

/**
 * `CategoryListing`'s one moving part: where the listing is too narrow for a
 * rail, the filters wait behind a button, so a phone gets the pages first. The
 * rail and the cards arrive rendered. @internal
 */
export function ListingFrame({ summary, sorts, rail, narrowed, children }: { summary: ReactNode; sorts: ReactNode; rail: ReactNode; narrowed: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="category-listing">
      <div className="results-bar">
        {summary}
        <div className="results-controls">
          {rail && (
            <button type="button" className="filter-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
              Filters{narrowed > 0 && ` · ${narrowed}`}
            </button>
          )}
          {sorts}
        </div>
      </div>
      <div className={rail ? 'category-with-rail' : undefined} data-open={open || undefined}>
        <div className="category-results">{children}</div>
        {rail}
      </div>
    </div>
  );
}

// ---- revision restore ---------------------------------------------------------

/** Resolves to an error message to show, or null on success. */
export type RestoreRevision<Id> = (id: Id) => Promise<string | null>;

/**
 * POST `{ revisionId }` to `endpoint`, the transport two of the wikis use; the
 * third passes its server action instead.
 */
export function restoreViaPost<Id>(endpoint: string): RestoreRevision<Id> {
  return async id => {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revisionId: id }),
      });
      if (res.ok) return null;
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return body?.error ?? 'Restore failed.';
    } catch {
      return 'Restore failed.';
    }
  };
}

/** A restore: one in flight, or the last one's failure. */
type RestoreState<Id> = { status: 'idle' } | { status: 'restoring'; id: Id } | { status: 'failed'; error: string };

/** What `RevisionHistory` draws its Restore buttons from. */
export interface RevisionRestore<Id> {
  restore: (id: Id, label: string) => Promise<void>;
  busyId: Id | null;
  error: string | null;
}

/**
 * Confirm, restore, report. A restore writes the old state forward as a new
 * revision, which is what the default question says. A `restore` that throws is a failure like one
 * that answers with its reason: it shows as `error`, never as nothing.
 */
export function useRevisionRestore<Id>(
  restore: RestoreRevision<Id>,
  options: { onRestored: () => void; confirm?: (label: string) => string | false },
): RevisionRestore<Id> {
  const [state, setState] = useState<RestoreState<Id>>({ status: 'idle' });
  // One restore at a time: a second, started while the first is in flight,
  // would have its "Restoring…" cleared by the first one finishing.
  const inFlight = useRef(false);
  const { onRestored, confirm = (label: string) => `Restore ${label}? The current state stays in the history.` } = options;

  const run = useCallback(
    async (id: Id, label: string) => {
      if (inFlight.current) return;
      const question = confirm(label);
      if (question && !window.confirm(question)) return;
      inFlight.current = true;
      setState({ status: 'restoring', id });
      let failure: string | null;
      try {
        failure = await restore(id);
      } catch (err) {
        failure = err instanceof Error && err.message ? err.message : 'Restore failed.';
      } finally {
        inFlight.current = false;
      }
      setState(failure ? { status: 'failed', error: failure } : { status: 'idle' });
      if (!failure) onRestored();
    },
    [restore, onRestored, confirm],
  );

  return {
    restore: run,
    busyId: state.status === 'restoring' ? state.id : null,
    error: state.status === 'failed' ? state.error : null,
  };
}

// ---- copy to clipboard ------------------------------------------------------

/**
 * "Copied", then not, after a beat. A denied clipboard permission is handled,
 * so the button never claims a success it did not have; so is the imperative
 * twin in `wiki-formant/dom`.
 *
 * The key form is for a surface with several copyable things and one indicator:
 * `copied === 'cite'` rather than a boolean per button.
 */
export function useCopy<K extends string = string>(revertAfter = 2000): {
  copied: K | null;
  copy: (text: string, key?: K) => Promise<boolean>;
} {
  const [copied, setCopied] = useState<K | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A component unmounted inside the revert window would otherwise set state on
  // a dead tree.
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = useCallback(
    async (text: string, key?: K) => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        return false;
      }
      setCopied((key ?? 'copied') as K);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(null), revertAfter);
      return true;
    },
    [revertAfter],
  );

  return { copied, copy };
}

// ---- snap row ---------------------------------------------------------------

export interface SnapRow<T extends HTMLElement> {
  /** The row: give it `overflow-x: auto` and `scroll-snap-type: x mandatory`, and its children `scroll-snap-align: start`. */
  ref: RefObject<T | null>;
  /** The row's `onScroll`, which keeps `at` current. */
  onScroll: () => void;
  /** The item in view, or the last once the row is scrolled to its end: for a counter or dots. */
  at: number;
  /** Most of a view along, as an arrow or an arrow key moves it, wrapping round from either end. */
  step: (dir: 1 | -1) => void;
  /** Item `i` to the start of the row, as a dot moves it; `smooth: false` to open on it. */
  go: (i: number, smooth?: boolean) => void;
}

/**
 * A carousel as a row scrolled sideways and snapping into place. A finger
 * swipes it with no script at all, which a carousel that swaps one item for
 * the next in state cannot do. This is the rest, with no markup and no class names, since what the
 * row holds differs from one use to the next.
 *
 * `step` scrolls by most of a view and lets the snap settle it, so a row of
 * items narrower than itself pages a screenful at a time and a row of full-width
 * ones moves one. It wraps at either end, because an arrow that does nothing
 * there reads as broken. Motion honours `prefers-reduced-motion`.
 */
export function useSnapRow<T extends HTMLElement = HTMLDivElement>(): SnapRow<T> {
  const ref = useRef<T>(null);
  const [at, setAt] = useState(0);

  const onScroll = useCallback(() => {
    const row = ref.current;
    if (!row) return;
    const items = [...row.children];
    const left = row.getBoundingClientRect().left;
    const offsets = items.map(el => Math.abs(el.getBoundingClientRect().left - left));
    setAt(row.scrollLeft >= snapEnd(row) - 1 ? items.length - 1 : offsets.indexOf(Math.min(...offsets)));
  }, []);

  const go = useCallback((i: number, smooth = true) => {
    const row = ref.current;
    const n = row?.children.length ?? 0;
    const el = row?.children[((i % n) + n) % n];
    if (row && el) snapTo(row, row.scrollLeft + el.getBoundingClientRect().left - row.getBoundingClientRect().left, smooth);
  }, []);

  const step = useCallback((dir: 1 | -1) => {
    const row = ref.current;
    if (!row) return;
    if (dir > 0 && row.scrollLeft >= snapEnd(row) - 1) snapTo(row, 0);
    else if (dir < 0 && row.scrollLeft <= 1) snapTo(row, snapEnd(row));
    else snapTo(row, row.scrollLeft + dir * row.clientWidth * 0.8);
  }, []);

  return { ref, onScroll, at, step, go };
}

const snapEnd = (row: HTMLElement) => row.scrollWidth - row.clientWidth;

const snapTo = (row: HTMLElement, left: number, smooth = true) =>
  row.scrollTo({ left, behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });

// ---- error boundary ---------------------------------------------------------

/** The boundary's children render, or what they threw does: a thrown `null` is still a failure. */
type BoundaryState = { status: 'ok' } | { status: 'failed'; error: unknown };

/**
 * The one thing hooks cannot express, so it is worth owning once.
 *
 * `fallback` is a render prop taking a `retry` closure, so a caller restyles
 * and relabels its own "Try again". Recovery is the
 * caller's, and the boundary only decides when to offer it.
 */
export class ErrorBoundary extends Component<
  {
    children: ReactNode;
    /**
     * `error` is passed as well as `retry` because a fallback that cannot see
     * what failed can only say "something went wrong".
     */
    fallback: (retry: () => void, error: unknown) => ReactNode;
    onError?: (error: unknown) => void;
  },
  BoundaryState
> {
  override state: BoundaryState = { status: 'ok' };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { status: 'failed', error };
  }

  override componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }

  override render() {
    if (this.state.status === 'failed') {
      return this.props.fallback(() => this.setState({ status: 'ok' }), this.state.error);
    }
    return this.props.children;
  }
}

// ---- route error ------------------------------------------------------------

export interface RouteErrorProps {
  /** Next's `retry`, which fetches the segment again and re-renders it. */
  retry: () => void;
  title?: string;
  description?: ReactNode;
  /** The way out beside Try again: the site's home unless given. */
  home?: { href: string; label: string };
  /** The Try again button's classes: `.btn-primary`, every site's primary button, unless given. */
  buttonClassName?: string;
  /** The Home link's classes. */
  linkClassName?: string;
}

/**
 * What `error.tsx` draws: the page's one heading, Try again, and the way home,
 * as an `EmptyState`.
 *
 *   export default function Error({ retry }: { retry: () => void }) {
 *     return <RouteError retry={retry} />;
 *   }
 *
 * `retry`, not `reset`: `reset` clears the boundary and renders the same
 * failed payload again, where `retry` fetches it anew.
 */
export function RouteError({ retry, title = 'This page did not load', description, home = { href: '/', label: 'Home' }, buttonClassName = 'btn-primary', linkClassName }: RouteErrorProps) {
  return (
    <EmptyState
      as="h1"
      title={title}
      description={description}
      action={
        <div className="row-md route-error__actions">
          <button type="button" onClick={() => retry()} className={buttonClassName}>
            Try again
          </button>
          <a href={home.href} className={linkClassName}>
            {home.label}
          </a>
        </div>
      }
    />
  );
}

export interface GlobalRouteErrorProps extends RouteErrorProps {
  /** `<html>`'s classes: the font variables the root layout sets there. */
  htmlClassName?: string;
  /** Added to `.app-shell`, as on `SiteShell`. */
  className?: string;
}

/**
 * What `global-error.tsx` draws: the root layout itself failed, so this is the
 * document, the shell's box and its main, around a `RouteError`. The file still
 * imports the site's stylesheet and fonts, which only it can name.
 *
 *   'use client';
 *   import '@/styles/globals.css';
 *   import { fontVariables } from '@/app/fonts';
 *   export default function GlobalError({ retry }: { retry: () => void }) {
 *     return <GlobalRouteError retry={retry} htmlClassName={fontVariables} />;
 *   }
 */
export function GlobalRouteError({ htmlClassName, className, ...error }: GlobalRouteErrorProps) {
  return (
    <html lang="en" className={htmlClassName}>
      <body>
        <div className={className ? `app-shell ${className}` : 'app-shell'}>
          <main id="main" className="app-main page-frame">
            <RouteError {...error} />
          </main>
        </div>
      </body>
    </html>
  );
}

/**
 * The rail's open/close button: a menu glyph, a cross while the rail is open.
 *
 * It goes at the leading edge of the site's header, outside the rail: a closed
 * rail is gone, and on a phone an open one is a drawer above the article, so a
 * button anywhere below the header ends up under the menu it closes. Render it
 * on every route, inside the same `SidebarProvider`: `base.css` hides it on a
 * page with no rail.
 *
 * `wiki-formant/base.css` draws it as every header button, `.header-btn`.
 */
export function RailToggle() {
  const { open, toggle } = useSidebar();
  return (
    <button
      type="button"
      className="wiki-rail__toggle header-btn"
      onClick={toggle}
      aria-expanded={open}
      aria-label="Toggle menu"
      title={open ? 'Close menu' : 'Open menu'}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
        <path d={open ? 'M18 6 6 18M6 6l12 12' : 'M4 5h16M4 12h16M4 19h16'} />
      </svg>
    </button>
  );
}

/** One of the header's links. */
export interface HeaderNavLink {
  href: string;
  label: ReactNode;
  title?: string;
  /** Lit for the pages beneath it too. */
  tree?: boolean;
  /** Classes of its own: one hidden at a width where another way in stands. */
  className?: string;
}

export interface HeaderNavProps {
  links: readonly HeaderNavLink[];
  /** The landmark's name. */
  label: string;
  /** The address being read. */
  pathname: string;
  /** `next/link`, or whatever navigates on this site; another origin's link is an `<a>`. */
  link: WikiLinkComponent;
  /** False where the header is on every page and a prefetch per link per view costs more than it saves. */
  prefetch?: boolean;
  className?: string;
}

/**
 * The header's links, the one being read `aria-current` as a rail's are: one
 * row that scrolls sideways where the window is too narrow, drawn by
 * `base.css` as `.header-nav`.
 */
export function HeaderNav({ links, label, pathname, link: Link, prefetch, className }: HeaderNavProps) {
  return (
    <nav className={cx('header-nav', className)} aria-label={label}>
      {links.map(({ href, label: words, title, tree, className: own }) => {
        const lit = isRailLinkActive(pathname, href, tree);
        const props = { title, className: cx('header-nav__link', own) };
        return href.startsWith('/') ? (
          <Link key={href} href={href} {...props} aria-current={lit ? (isRailLinkActive(pathname, href) ? 'page' : 'true') : undefined} {...(prefetch === undefined ? {} : { prefetch })}>
            {words}
          </Link>
        ) : (
          <a key={href} href={href} {...props}>
            {words}
          </a>
        );
      })}
    </nav>
  );
}

/**
 * Is this rail link the one the reader is on?
 *
 * `tree` marks a link that owns its descendants — a section that should stay lit
 * while you read a page inside it. It matches on the PATH ONLY, deliberately: `?edit=` and `?history=` are modes a
 * page enters, not destinations a rail selects, and reading them would drag
 * `useSearchParams` into a statically-rendered wiki.
 *
 * The path is decoded first. Next serves a catch-all route's prerender with the
 * joined segments percent-encoded — `/wiki/tech%2Fcore-concepts` for
 * `/wiki/tech/core-concepts` — so an encoded path matches neither its own href
 * nor its section's prefix, and React does not patch a className on hydration,
 * so the rail would mark nothing until a client navigation.
 */
export function isRailLinkActive(
  activePath: string,
  href: string,
  tree = false,
): boolean {
  const path = decodePath(activePath);
  return tree ? path === href || path.startsWith(`${href}/`) : path === href;
}

/** `decodeURIComponent` throws on a stray `%`; a path it cannot read is its own answer. */
const decodePath = (path: string): string => {
  if (!path.includes('%')) return path;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/** One entry in a rail group. `children` open beneath it while the reader is on its trail. */
export interface RailLink {
  href: string;
  label: ReactNode;
  /** Drawn before the label: an icon component, as it is. */
  icon?: ReactNode;
  /** Drawn before the label in `.wiki-rail__glyph`, hidden from a screen reader: an emoji, a tree mark, a small icon. */
  glyph?: ReactNode;
  title?: string | undefined;
  /** Lit for the pages beneath it too, not only its own. A link with `children` is one. */
  tree?: boolean;
  children?: RailLink[];
}

export interface RailGroupProps {
  /** The group's heading, and the name of its landmark. */
  label?: string;
  links: RailLink[];
  /** The address being read. */
  pathname: string;
  /** `next/link`, or whatever navigates on this site. */
  link: WikiLinkComponent;
}

const onTrail = (pathname: string, link: RailLink): boolean =>
  isRailLinkActive(pathname, link.href, link.tree || !!link.children?.length);

function RailList({ links, pathname, link: Link, nested }: Omit<RailGroupProps, 'label'> & { nested?: boolean }) {
  return (
    <ul className={nested ? 'wiki-rail__list wiki-rail__subtree' : 'wiki-rail__list'}>
      {links.map(entry => {
        const trail = onTrail(pathname, entry);
        const open = trail ? entry.children ?? [] : [];
        // The deepest link on the trail is the one lit: an ancestor is the way here, not where the reader is.
        const lit = trail && !open.some(child => onTrail(pathname, child));
        return (
          <li key={entry.href}>
            <Link
              href={entry.href}
              title={entry.title}
              className={lit ? 'wiki-rail__item wiki-rail__item--active' : 'wiki-rail__item'}
              aria-current={lit ? (isRailLinkActive(pathname, entry.href) ? 'page' : 'true') : undefined}
            >
              {entry.icon}
              {entry.glyph !== undefined && (
                <span className="wiki-rail__glyph" aria-hidden>
                  {entry.glyph}
                </span>
              )}
              <span className="wiki-rail__text">{entry.label}</span>
            </Link>
            {open.length > 0 && <RailList links={open} pathname={pathname} link={Link} nested />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A labelled group of rail links, in the `wiki-rail__*` classes `base.css`
 * draws. The link being read is lit and `aria-current="page"`; a section is lit
 * and `aria-current="true"` while the reader is on a page beneath it.
 */
function RailGroup({ label, ...list }: RailGroupProps) {
  const id = useId();
  return (
    <nav className="wiki-rail__group" aria-labelledby={label ? id : undefined}>
      {label && (
        <span id={id} className="wiki-rail__label">
          {label}
        </span>
      )}
      <RailList {...list} />
    </nav>
  );
}

export interface RailProps {
  /** The rail's accessible name. */
  label: string;
  /** A heading at its top, `.wiki-rail__title`: what this is the rail of. */
  title?: ReactNode;
  /** A search box, ahead of the links. */
  search?: ReactNode;
  /** The unlabelled links that lead: home, the site's own surfaces. */
  nav?: RailLink[];
  /** Labelled groups after "On this page": sections, categories. An empty one is left out. */
  groups?: readonly { label: string; links: RailLink[] }[];
  /** The article's headings, where the page mounts the rail itself; otherwise those `RailHeadings` handed up. */
  headings?: TocHeading[];
  /** How "On this page" is drawn. */
  toc?: TocOptions;
  /** The address being read. */
  pathname: string;
  /** `next/link`, or whatever navigates on this site. */
  link: WikiLinkComponent;
}

/**
 * Every site's rail, one order: a title, a search box, the leading links, "On
 * this page", then the labelled groups, so the contents are never buried
 * under a long tree.
 *
 * A client component: a site's thin wrapper passes its router link and
 * pathname, and its layout passes the data. `wiki-formant/base.css` lays it
 * out as `.wiki-sidebar`, column and drawer both.
 *
 * THE THREE STATES ARE NOT TWO. `--open` / `--closed` is the reader's choice;
 * `--instant` suppresses the transition until that choice has been read out of
 * storage. Without the third, a rail the reader left closed renders open and
 * then *slides shut* on every single load — and because the fix is invisible
 * once it works, it is the part a reimplementation drops. The class is not
 * authoritative: `sidebarBootScript` stamps `html[data-sidebar]` before first
 * paint and the stylesheet lets that attribute win.
 *
 * A followed link closes the rail on mobile only, where it is a drawer above
 * the article; on a desktop it is a column, and one that folds itself away on
 * every click is a rail that cannot be used. Only a link closes it: a search
 * field inside the rail must not shut it on focus.
 */
export function Rail({ label, title, search, nav = [], groups = [], headings, toc, pathname, link }: RailProps) {
  const handed = useContext(RailHeadingsContext)?.headings ?? [];
  const { open, setOpen, isMobile, ready } = useSidebar();
  return (
    <aside className={cx('wiki-sidebar', open ? 'wiki-sidebar--open' : 'wiki-sidebar--closed', !ready && 'wiki-sidebar--instant')} aria-label={label}>
      <div className="wiki-sidebar__scroll" onClick={e => isMobile && (e.target as Element).closest('a[href]') && setOpen(false)}>
      {title !== undefined && <span className="wiki-rail__title">{title}</span>}
      {search}
      {nav.length > 0 && <RailGroup links={nav} pathname={pathname} link={link} />}
      <TableOfContents {...toc} headings={headings ?? handed} />
      {groups
        .filter(group => group.links.length > 0)
        .map(group => (
          <RailGroup key={group.label} label={group.label} links={group.links} pathname={pathname} link={link} />
        ))}
      </div>
    </aside>
  );
}

export type { WikiLinkComponent, WikiLinkProps } from './react-server.js';

// ---- toasts -----------------------------------------------------------------

export type ToastTone = 'success' | 'error';

export interface ToastOptions {
  /** A link beside the message: a transaction in the explorer, the page just made. */
  action?: { label: string; href: string };
  /** Milliseconds before it goes: 5s, or 10s for an error, unless given. */
  duration?: number;
}

interface ToastEntry extends ToastOptions {
  id: number;
  message: string;
  tone: ToastTone;
}

const CARRIED_TOAST = 'wiki-formant:toast';
let toastList: ToastEntry[] = [];
let toastSeq = 0;
const toastListeners = new Set<() => void>();
const NO_TOASTS: ToastEntry[] = [];

const setToasts = (next: ToastEntry[]) => {
  toastList = next;
  for (const listener of toastListeners) listener();
};
const subscribeToasts = (listener: () => void) => {
  toastListeners.add(listener);
  return () => toastListeners.delete(listener);
};
const showToast = (tone: ToastTone, message: string, options: ToastOptions = {}): number => {
  const id = ++toastSeq;
  setToasts([...toastList, { id, message, tone, ...options }]);
  return id;
};

/**
 * Raise a toast from anywhere, a component or not: `toast.success('Saved')`,
 * `toast.error(err.message)`. The shell's `Toaster` draws it.
 */
export const toast = {
  success: (message: string, options?: ToastOptions) => showToast('success', message, options),
  error: (message: string, options?: ToastOptions) => showToast('error', message, options),
  /** Shown by the next page a full load reaches: for an action that leaves by `location.assign`. */
  carry(message: string, tone: ToastTone = 'success') {
    try {
      sessionStorage.setItem(CARRIED_TOAST, JSON.stringify({ message, tone }));
    } catch {
      /* storage unavailable: the page that loads says nothing */
    }
  },
  dismiss: (id: number) => setToasts(toastList.filter(t => t.id !== id)),
};

function ToastCard({ entry }: { entry: ToastEntry }) {
  const { id, message, tone, action, duration = tone === 'error' ? 10_000 : 5_000 } = entry;
  useEffect(() => {
    const timer = setTimeout(() => toast.dismiss(id), duration);
    return () => clearTimeout(timer);
  }, [id, duration]);
  const external = action && /^https?:/.test(action.href);
  return (
    <div className={`toast toast--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span className="toast__message">{message}</span>
      {action && (
        <a href={action.href} className="toast__action" {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
          {action.label}
        </a>
      )}
      <button type="button" className="toast__close" onClick={() => toast.dismiss(id)} aria-label="Dismiss">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden focusable="false">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}

/** The toasts `toast()` raised, stacked at the foot of the window. `SiteShell` mounts it; a site mounts none of its own. */
export function Toaster() {
  const list = useSyncExternalStore(subscribeToasts, () => toastList, () => NO_TOASTS);
  useEffect(() => {
    try {
      const carried = sessionStorage.getItem(CARRIED_TOAST);
      if (!carried) return;
      sessionStorage.removeItem(CARRIED_TOAST);
      const { message, tone } = JSON.parse(carried) as { message: string; tone: ToastTone };
      showToast(tone, message);
    } catch {
      /* storage unavailable, or not ours to read */
    }
  }, []);
  if (!list.length) return null;
  return (
    <div className="toast-stack">
      {list.map(entry => (
        <ToastCard key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

// ---- maths ------------------------------------------------------------------

// Here rather than in `dom.ts` because of its stylesheet import: `dom.ts` is
// reached from server modules (`headings.ts`), and a bundler cannot chunk a
// CSS import from plain server code. This module is a client one.

/** What marks maths in stored prose. No single `$`: prose writes $XRD, and two cashtags in one block would read as a formula. */
const MATH = /\$\$|\\\(|\\\[/;

/**
 * Typeset the maths under `root` with KaTeX: `$$…$$` and `\[…\]` as a display,
 * `\(…\)` inline. KaTeX and its stylesheet load only when the text holds a
 * delimiter, so a page with no maths fetches nothing. KaTeX is an optional peer
 * the app installs. Typeset maths carries no delimiter, so a second pass finds
 * nothing to do.
 */
async function renderMath(root: HTMLElement): Promise<void> {
  if (!MATH.test(root.textContent ?? '')) return;
  const [{ default: render }] = await Promise.all([import('katex/contrib/auto-render'), import('katex/dist/katex.min.css' as string)]);
  render(root, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\(', right: '\\)', display: false },
      { left: '\\[', right: '\\]', display: true },
    ],
    throwOnError: false,
  });
}

// ---- rendered-article passes --------------------------------------------------

/**
 * The `wiki-formant/dom` passes over a rendered article: tab groups, copy
 * buttons, sortable tables, maths typeset, and each post on X hydrated and kept
 * at the height it posts. All three renderers ran the same passes in an effect, and they
 * disagreed on when: two ran it once on mount, so a page swapped in without a
 * remount kept its old tables unsortable. Each pass is idempotent, so running
 * on every `deps` change is safe.
 */
export function useArticlePasses(ref: RefObject<HTMLElement | null>, deps: DependencyList): void {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    activateTabGroups(root);
    addCopyButtons(root);
    sortTables(root);
    void renderMath(root);
    hydrateTweetEmbeds(root);
    return onTweetResize((height, source) => sizeTweetEmbed(root, height, source));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/**
 * A page's blocks as a `.block-stack`, each in a slot of its own, with the article
 * passes run over them whenever they change. The switch over a block's type is
 * the caller's (`render`), as the block union is.
 */
export function BlockStack<B extends { id: string }>({ blocks, render, className }: {
  blocks: readonly B[];
  render: (block: B) => ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useArticlePasses(ref, [blocks]);
  if (!blocks.length) return null;
  return (
    <div ref={ref} className={cx('block-stack', className)}>
      {blocks.map(block => <div key={block.id}>{render(block)}</div>)}
    </div>
  );
}

/**
 * Counts the page views of the app it is mounted in: place it once, in the root
 * layout. `endpoint` is the route that hands the beacon to `collect`.
 */
export function Beacon({ endpoint = '/api/view' }: { endpoint?: string }): null {
  useEffect(() => startBeacon(endpoint), [endpoint]);
  return null;
}
