// maintenance.ts — what the `maintenance-log` and `mark-verified` bins share,
// kept pure: it never touches a database.
//
// A wiki-sweep routine keeps its memory between runs (the rotation cursor,
// source watermarks, backlog, feedback and run history) in one wiki page's
// `metadata.state`, and that page shows a capped rendering of it. radix-wiki
// and caper each had the script, with the same caps and rules and a different
// table. The rules are here; the table is the bin's arguments.
//
// Every write compacts first. `backlog` holds only open and flagged work
// items, since a run diary entry belongs in `runHistory`, which it duplicates,
// and the append-only lists are capped. Uncapped, radix-wiki's log page reached
// 384 KB of content and 710 KB of state, and a revision per run made it over
// half of its revisions table. Two kinds of entry are pinned against the caps
// because a run cannot recreate them: a backlog item flagged for a human, and a
// watermark that banks a verdict on a whole class of site (a bot wall, a 403),
// which is what lets an audit spend no probes on its flag list. Flags have a
// cap of their own, the page's backlog window: pinned without one, they grew to
// 48 on radix-wiki's log and held most of the backlog's sixty slots, and a flag
// that no longer fits on the page is one no human reads.
//
// No subpath exports this: the bins import it from dist.

import { escXml } from './feed.js';

export type SourceListItem = string | { handle?: string; name?: string; url?: string };
interface SourceEntry {
  lastChecked?: string | null;
  note?: string;
  list?: SourceListItem[];
}
/**
 * Where a backlog item stands. `flagged` is open work only a human can do, and
 * `reason` says why; `closed` is done or dropped, and `reason` says which and
 * how. `compact` keeps open and flagged items and deletes closed ones.
 */
export type BacklogStatus =
  | { status: 'open' }
  | { status: 'flagged'; reason: string }
  | { status: 'closed'; reason: string };
export type BacklogEntry = { date: string; item: string } & BacklogStatus;
type FeedbackEntry = string | { date?: string; note: string };
interface RunEntry {
  date?: string;
  category?: string;
  summary?: string;
  tweet?: string;
}
export interface LogState {
  mission?: string;
  positioning?: string;
  totalRuns?: number;
  lastRun?: string | null;
  rotation?: { order?: string[]; next?: string };
  sources?: Record<string, SourceEntry>;
  /** Typed once `parseLog` has read it; stored state may hold the older forms. */
  backlog?: BacklogEntry[];
  feedback?: FeedbackEntry[];
  runHistory?: RunEntry[];
  /** What `backlog-add` filed since the last `write`, by item: how a write tells a late item from one it closed. */
  filed?: string[];
  [key: string]: unknown;
}

/** Shown on the page. What a reader pays is words, and the entries run long. */
const SHOWN = { backlog: 15, runs: 5, feedback: 8, sources: 15 };
/** Held in state. */
const MAX = { backlog: 60, flags: SHOWN.backlog, runs: 30, feedback: 40, sources: 150 };

/** "run 214 (ecosystem): link audit CLEAN…" is a diary entry, not a work item. */
const JOURNAL = /^run\s+\d+\b/i;
/** How a flag was written before it had a status: in the item's prose, its reason in brackets after it. */
const MARKER = /FLAG FOR A HUMAN\b\s*(?:\(([^)]*)\))?\s*[:–—-]?\s*/i;
const BANKED = /\bbanked\b|bot[- ]?(wall|block)|\b(403|429|999)\b|cloudflare/i;

const unreachable = (x: never): never => {
  throw new Error(`unknown backlog status ${JSON.stringify(x)}`);
};

/**
 * One stored backlog entry as the typed one, or null when it names no item.
 * Reads the written form, `{ date, item, status, reason? }`, and the older
 * ones: a bare string, a missing or null status (open), any status word but
 * `open`, `flagged` and `closed` (done, dropped, blocked, superseded: closed,
 * the word kept as its reason), and an open item whose prose carries
 * FLAG FOR A HUMAN (flagged, the marker lifted out of the item and its
 * bracketed note, if any, taken as the reason).
 */
export function parseBacklog(raw: unknown, today = ''): BacklogEntry | null {
  const o = typeof raw === 'string' ? { item: raw } : raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const text = typeof o.item === 'string' ? o.item.trim() : '';
  const date = typeof o.date === 'string' && o.date ? o.date : today;
  const given = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null;
  const status = o.status ?? 'open';
  const marked = text.match(MARKER);
  const item = marked ? text.replace(MARKER, '').trim() : text;
  if (!item) return null;
  if (status === 'open' && !marked) return { date, item, status: 'open' };
  if (status === 'open' || status === 'flagged') {
    return { date, item, status: 'flagged', reason: given ?? (marked?.[1]?.trim() || 'unstated') };
  }
  return { date, item, status: 'closed', reason: given ?? (typeof status === 'string' && status !== 'closed' ? status : 'closed') };
}

/** An entry as state stores it: `reason` only on the variants that carry one. */
export function formatBacklog(b: BacklogEntry): BacklogEntry {
  switch (b.status) {
    case 'open':
      return { date: b.date, item: b.item, status: b.status };
    case 'flagged':
    case 'closed':
      return { date: b.date, item: b.item, status: b.status, reason: b.reason };
    default:
      return unreachable(b);
  }
}

/** A stored state with its backlog typed, and `filed` naming items as the typed backlog does. */
export function parseLog(raw: unknown): LogState {
  const state = (raw && typeof raw === 'object' ? raw : {}) as LogState;
  const parsed: LogState = {
    ...state,
    backlog: ((state.backlog ?? []) as unknown[]).map(b => parseBacklog(b)).filter(b => b !== null),
  };
  if (state.filed) parsed.filed = state.filed.map(f => parseBacklog(f)?.item ?? f);
  return parsed;
}

const keep = (b: BacklogEntry) => {
  switch (b.status) {
    case 'open':
    case 'flagged':
      return true;
    case 'closed':
      return false;
    default:
      return unreachable(b);
  }
};
const recency = (a: [string, SourceEntry], b: [string, SourceEntry]) =>
  String(b[1]?.lastChecked ?? '').localeCompare(String(a[1]?.lastChecked ?? ''));

/** Drops what is closed or a diary entry, and caps what is append-only. Newest first. */
export function compact(state: LogState): LogState {
  // Undated items fall back to append order: a later index is newer.
  const open = (state.backlog ?? [])
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => keep(b) && (b.status === 'flagged' || !JOURNAL.test(b.item)))
    .sort((x, y) => y.b.date.localeCompare(x.b.date) || y.i - x.i)
    .map(({ b }) => b);
  const backlog = [...open.filter(b => b.status === 'flagged').slice(0, MAX.flags), ...open.filter(b => b.status !== 'flagged')]
    .slice(0, MAX.backlog)
    .map(formatBacklog);

  // Most source keys are one-off verdicts on a single site. Sorting by
  // lastChecked lets the cap age out only probes no run has touched since.
  const entries = Object.entries(state.sources ?? {});
  const banked = ([, v]: [string, SourceEntry]) => BANKED.test(String(v?.note ?? ''));
  const sources = Object.fromEntries(
    [...entries.filter(banked), ...entries.filter(e => !banked(e)).sort(recency).slice(0, MAX.sources)].sort(recency),
  );

  return {
    ...state,
    backlog,
    sources,
    feedback: (state.feedback ?? []).slice(-MAX.feedback),
    runHistory: (state.runHistory ?? []).slice(-MAX.runs),
  };
}

/**
 * Why a `write` of `next` over `stored` would lose runs, or null. A run that
 * writes back a state it read before another run wrote (a copy left in /tmp, a
 * stale variable) carries a lower `totalRuns`, and replacing the whole state
 * with it silently erases what the later run recorded.
 */
export function staleWrite(stored: LogState, next: LogState): string | null {
  const [had, has] = [stored.totalRuns ?? 0, next.totalRuns ?? 0];
  return has < had
    ? `refusing a state with totalRuns ${has} over the stored ${had}: it predates a run that has already written. Read the log again and reapply this run's changes.`
    : null;
}

/**
 * The items another routine filed with `backlog-add` after `next` was read,
 * which `next` therefore cannot carry: in the stored `filed` list and not in
 * the one `next` was read with. A run's `write` replaces the whole state, so
 * without this an item filed mid-run was lost. Merged rather than refused,
 * because a run that has done its work should not be sent back over another
 * routine's note.
 */
export function lateBacklog(stored: LogState, next: LogState, today: string): BacklogEntry[] {
  const filed = new Set(stored.filed ?? []);
  const seen = new Set(next.filed ?? []);
  return addBacklog(next, (stored.backlog ?? []).filter(b => filed.has(b.item) && !seen.has(b.item)), today);
}

/**
 * New backlog items, read with `parseBacklog`, deduplicated against what is
 * there and dated today unless they carry a date. A closed item adds nothing.
 */
export function addBacklog(state: LogState, items: readonly unknown[], today: string): BacklogEntry[] {
  const seen = new Set((state.backlog ?? []).map(b => b.item));
  const added: BacklogEntry[] = [];
  for (const raw of items) {
    const b = parseBacklog(raw, today);
    if (!b || !keep(b) || seen.has(b.item)) continue;
    seen.add(b.item);
    added.push(formatBacklog(b));
  }
  return added;
}

const esc = (s: unknown) => escXml(String(s ?? ''));
const more = (shown: number, total: number, what: string) =>
  total > shown ? `<p><em>${total - shown} older ${what} held in state.</em></p>` : '';
const table = (head: string[], rows: string[]) =>
  `<table><tbody><tr>${head.map(h => `<td><strong>${h}</strong></td>`).join('')}</tr>` +
  (rows.join('') || `<tr>${head.map(() => '<td>–</td>').join('')}</tr>`) +
  '</tbody></table>';

const shown = (b: BacklogEntry) => {
  switch (b.status) {
    case 'open':
      return esc(b.item);
    case 'flagged':
      return `<strong>For a human</strong> (${esc(b.reason)}): ${esc(b.item)}`;
    case 'closed':
      return `<s>${esc(b.item)}</s> (${esc(b.reason)})`;
    default:
      return unreachable(b);
  }
};

/** The page's content blocks, re-rendered from state on every write. `routine` names who keeps it. */
export function render(state: LogState, routine: string, newId: () => string = () => crypto.randomUUID()) {
  const rot = state.rotation ?? {};
  const backlog = state.backlog ?? [];
  const feedback = state.feedback ?? [];
  const sources = Object.entries(state.sources ?? {}).sort(recency);
  const block = (text: string) => ({ id: newId(), type: 'content' as const, text });

  const label = (x: SourceListItem) => (typeof x === 'string' ? x : (x.handle ?? x.name ?? x.url ?? ''));
  const sourceRows = sources.slice(0, SHOWN.sources).map(([key, v]) => {
    // `v?.`: the state is a routine's own JSON, and `compact` keeps a null entry.
    const watch = (v?.list ?? []).map(label).filter(Boolean);
    const watching = watch.length ? ` — watching: ${esc(watch.slice(0, 8).join(', '))}${watch.length > 8 ? '…' : ''}` : '';
    return `<tr><td>${esc(key)}</td><td>${esc(v?.lastChecked || '–')}</td><td>${esc(v?.note)}${watching}</td></tr>`;
  });
  const runRows = (state.runHistory ?? []).slice(-SHOWN.runs).reverse().map(r => {
    const tweet = r.tweet && /^https?:\/\//.test(r.tweet) ? `<a href="${esc(r.tweet)}">link</a>` : esc(r.tweet);
    return `<tr><td>${esc(r.date)}</td><td>${esc(r.category)}</td><td>${esc(r.summary)}</td><td>${tweet}</td></tr>`;
  });

  return [
    block(
      `<p><em>Auto-maintained by the <code>${esc(routine)}</code> routine. Each run records what was swept, ` +
        'advances the category rotation, logs ecosystem signals, and tracks community reception. ' +
        'Do not hand-edit the state block – the routine overwrites it.</em></p>' +
        (state.mission ? `<p><strong>Mission:</strong> ${esc(state.mission)}</p>` : '') +
        (state.positioning ? `<p><strong>Positioning:</strong> ${esc(state.positioning)}</p>` : ''),
    ),
    block(
      '<h2>Current status</h2><table><tbody>' +
        `<tr><td><strong>Next category in rotation</strong></td><td>${esc(rot.next || '–')}</td></tr>` +
        `<tr><td><strong>Rotation order</strong></td><td>${esc((rot.order ?? []).join(' → '))}</td></tr>` +
        `<tr><td><strong>Last run</strong></td><td>${esc(state.lastRun || '–')}</td></tr>` +
        `<tr><td><strong>Total runs</strong></td><td>${esc(state.totalRuns ?? 0)}</td></tr>` +
        '</tbody></table>',
    ),
    block(
      `<h2>Signal watermarks</h2>${table(['Source', 'Last checked', 'Note'], sourceRows)}` +
        more(SHOWN.sources, sources.length, 'watermarks'),
    ),
    block(
      '<h2>Open backlog</h2>' +
        (backlog.length
          ? `<ul>${backlog.slice(0, SHOWN.backlog).map(b => `<li>${shown(b)}</li>`).join('')}</ul>` +
            more(SHOWN.backlog, backlog.length, 'open items')
          : '<p><em>Empty.</em></p>'),
    ),
    block(
      '<h2>Community feedback &amp; reception</h2>' +
        (feedback.length
          ? `<ul>${feedback
              .slice(-SHOWN.feedback)
              .reverse()
              .map(f => `<li>${esc(typeof f === 'string' ? f : `${f.date ?? ''} – ${f.note}`)}</li>`)
              .join('')}</ul>` + more(SHOWN.feedback, feedback.length, 'entries')
          : '<p><em>Nothing logged yet.</em></p>'),
    ),
    block(`<h2>Recent runs</h2>${table(['Date', 'Category', 'Summary', 'Tweet'], runRows)}`),
  ];
}
