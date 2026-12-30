// stats.tsx — a site's own analytics as one page, from `digest` in `wiki-formant/analytics`.
//
// A server component, like `react-server`, but on its own subpath: the daily
// chart is `TimeChart` from `wiki-formant/chart`, which needs the optional
// peer `lightweight-charts`, and a consumer that only wants a facet bar should
// not have to install it. The figures and the chart are `StatsFigures`, the
// one part that holds state.
//
// The page's state is its query: `?days=` picks the window, and `?segment=`,
// `?page=`, `?entry=`, `?source=`, `?country=` and `?device=` narrow it. Every
// row in a list is a link that adds its own, the segments sit beside the
// windows, and every narrowing is a link that drops it. Each is `link`, so a site passing its router's link component
// changes the window or the filter without reloading the page, and the chart
// redraws in place. None is prefetched: each is a digest query.

import type { CSSProperties, ReactNode } from 'react';
import { ACTIVITIES, STATS_FILTERS, STATS_SEGMENTS, count, type Digest, type StatsFilter } from './analytics.js';
import type { PasskeyGate } from './passkey.js';
import { Anchor, type WikiLinkComponent } from './react-server.js';
import { PasskeyButton, PasskeySignOut, StatsFigures } from './stats-figures.js';

export interface StatsProps {
  /** One window's figures, from `digest` in `wiki-formant/analytics`. */
  digest: Digest;
  /** The window the digest covers, in days; `Infinity` for all time. */
  days: number;
  /** What the digest was narrowed to, as `digest` was given it. */
  filter?: StatsFilter;
  /** The windows offered as `?days=` links on the same page. */
  ranges?: readonly number[];
  /** Every link on the page: `next/link`, say, so a window or a filter does not reload it. Each is given `prefetch={false}`. */
  link?: WikiLinkComponent;
}

/** The windows the stats page offers, in days; `Infinity` is all time. */
const STATS_RANGES = [1, 7, 30, 90, 365, Infinity] as const;

/** A window as its `?days=` value. */
const daysParam = (n: number) => (Number.isFinite(n) ? String(n) : 'all');
/** A window as `TimeChart` names its ranges, since its buttons are where the windows sit. */
const windowLabel = (n: number) => (n === 1 ? '24H' : n === 365 ? '1Y' : Number.isFinite(n) ? `${n}D` : 'All');

/** A `?days=` value as one of `ranges`, else `fallback`. @internal */
const statsDays = (param: unknown, ranges: readonly number[] = STATS_RANGES, fallback = 30) =>
  ranges.find(n => daysParam(n) === param) ?? fallback;

/**
 * A stats page's query as the window and the filter, both ready for `digest`
 * and `Stats`: `const q = statsQuery(await searchParams)`. A repeated or empty
 * parameter is ignored.
 */
export function statsQuery(params: Record<string, string | string[] | undefined>, ranges: readonly number[] = STATS_RANGES) {
  const filter: StatsFilter = {};
  for (const k of STATS_FILTERS) {
    const v = params[k];
    if (typeof v === 'string' && v) filter[k] = v.slice(0, 500);
  }
  return { days: statsDays(params.days, ranges), filter };
}

/** The page at a window and a filter, as a query string. */
const href = (days: number, filter: StatsFilter) => {
  const q = new URLSearchParams({ days: daysParam(days) });
  for (const k of STATS_FILTERS) if (filter[k]) q.set(k, filter[k]);
  return `?${q}`;
};

const regions = new Intl.DisplayNames(['en'], { type: 'region' });
const country = (code: string) => {
  try {
    return regions.of(code) ?? code;
  } catch {
    return code;
  }
};
const NAMES: Record<keyof StatsFilter, string> = { segment: 'Segment', page: 'Page', entry: 'Entry page', source: 'Source', country: 'Country', device: 'Device' };
/** The segments as the switch names them: what a visitor did. */
const SEGMENTS: Record<(typeof STATS_SEGMENTS)[number], string> = { engaged: 'Engaged', opened: 'Opened', fetched: 'Fetched', called: 'Called a tool', all: 'All' };
const DAY_MS = 86_400_000;

function StatsList({
  title,
  rows,
  label = v => v,
  to,
  empty,
  link: Link,
}: {
  title: string;
  /** Each value with its count, or with how many engaged and how many came. */
  rows: [string, number, number?][];
  label?: (v: string) => string;
  /** Where a row narrows the page to; a list of events, which no visit filter reaches, has none. */
  to?: (v: string) => string;
  /** What an empty list says, for one that is kept when empty; without it, an empty list is left out. */
  empty?: string;
  link: WikiLinkComponent;
}) {
  if (!rows.length)
    return empty ? (
      <section className="stats-list">
        <h2>{title}</h2>
        <p>{empty}</p>
      </section>
    ) : null;
  const max = Math.max(...rows.map(([, n, came = n]) => came));
  return (
    <section className="stats-list">
      <h2>{title}</h2>
      <ol>
        {rows.map(([v, n, came]) => (
          <li key={v} style={{ '--share': (came ?? n) / max } as CSSProperties}>
            <span>
              {to ? (
                <Link href={to(v)} prefetch={false}>
                  {label(v)}
                </Link>
              ) : (
                label(v)
              )}
            </span>
            <span className="stats-count">{came === undefined ? count(n) : `${count(n)} of ${count(came)} engaged`}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * A site's own analytics on one page: the headline figures against the window
 * before, for the visitors who engaged, opened a page, fetched one or called a tool, or for all of them, as the segment switch picks,
 * whichever of them is chosen per day, and every ranked list the
 * digest carries, those of where visitors came from saying how many engaged, each row a link that narrows the page to it, and what agents
 * reported through `send_feedback`. Lists with nothing in them are left out,
 * but for the searches, the failed calls and the feedback, which say they found none, so a quiet
 * window never reads as one not counted. The chart and the bars are `currentColor`
 * until the importing stylesheet gives them a colour.
 */
export function Stats({ digest: d, days, filter = {}, ranges = STATS_RANGES, link: Link = Anchor }: StatsProps) {
  const today = Math.floor(Date.now() / DAY_MS);
  const segment = filter.segment ?? 'engaged';
  // A page starts where its figures do: on the first day its activity was counted, or, for opened and all, on the site's.
  const segmented = segment !== 'opened' && segment !== 'all';
  const since = segmented ? d.engaged_from : d.counted_from;
  const counted = since ? Date.parse(since) / DAY_MS : today;
  // The segment shows as the switch beside the windows, so only the other narrowings are chips.
  const chips = STATS_FILTERS.filter(k => k !== 'segment' && filter[k]);
  /** Whether the figures leave out `ViewDay`, whose days are older. */
  const bounded = segmented || chips.length > 0;
  // A rolling window of n days touches n + 1 UTC dates, the first of them in
  // part. All time starts at the first day anything was counted, and a
  // bounded window at `since`.
  const start = Number.isFinite(days) ? today - days : -Infinity;
  const first = bounded
    ? Math.max(start, counted)
    : Number.isFinite(start) ? start : Math.min(today, ...d.by_day.map(r => Date.parse(r.date) / DAY_MS));
  const rows = <K extends string, M extends string>(list: Array<Record<K, string> & Record<M, number>>, k: K, m: M) =>
    list.map(r => [r[k], r[m]] as [string, number]);
  const at = (f: StatsFilter, n = days) => href(n, f);
  const came = <K extends string>(list: Array<Record<K, string> & Record<'engaged' | 'opened', number>>, k: K) =>
    list.map(r => [r[k], r.engaged, r.engaged + r.opened] as [string, number, number]);
  const to = (k: keyof StatsFilter) => (v: string) => at({ ...filter, [k]: v });

  // Each window or segment is another digest, so a link rather than a button, pinned with the chart's own controls.
  const controls = (
    <>
      <div role="group" aria-label="Window">
        {ranges.map(n => (
          <Link key={n} href={at(filter, n)} aria-current={n === days ? 'page' : undefined} prefetch={false}>
            {windowLabel(n)}
          </Link>
        ))}
      </div>
      <div role="group" aria-label="Segment">
        {STATS_SEGMENTS.map(s => (
          <Link key={s} href={at({ ...filter, segment: s === 'engaged' ? undefined : s })} aria-current={s === segment ? 'page' : undefined} prefetch={false}>
            {SEGMENTS[s]} <span className="stats-count">{count(s === 'all' ? ACTIVITIES.reduce((n, k) => n + d[k], 0) : d[s])}</span>
          </Link>
        ))}
      </div>
    </>
  );

  const late = bounded && start < counted && since;

  return (
    <div className="stats">
      {(chips.length > 0 || late) && (
        <div className="stats-filters">
          {chips.length > 0 && (
            <ul aria-label="Narrowed to">
              {chips.map(k => (
                <li key={k}>
                  <Link href={at({ ...filter, [k]: undefined })} title="Remove" prefetch={false}>
                    {NAMES[k]}: {k === 'country' ? country(filter[k]!) : filter[k]} ×
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {late && (
            <p>
              These figures start on {since}, the first day this {segmented ? 'activity was counted' : 'site counted its own visits'}.
            </p>
          )}
        </div>
      )}
      <StatsFigures digest={d} first={first} controls={controls} />
      <div className="stats-lists">
        <StatsList link={Link} title="Pages" rows={rows(d.top_pages, 'page', 'visitors')} to={to('page')} />
        <StatsList link={Link} title="Entry pages" rows={rows(d.entry_pages, 'page', 'visitors')} to={to('entry')} />
        <StatsList link={Link} title="Sources" rows={came(d.top_sources, 'source')} to={to('source')} />
        <StatsList
          link={Link}
          title="From X posts"
          rows={came(d.from_posts, 'page')}
          to={v => at({ ...filter, source: 'x', entry: v })}
        />
        <StatsList link={Link} title="Sibling sites" rows={came(d.sibling_referrals, 'source')} to={to('source')} />
        <StatsList link={Link} title="Countries" rows={came(d.countries, 'country')} label={country} to={to('country')} />
        <StatsList link={Link} title="Devices" rows={rows(d.devices, 'device', 'visitors')} to={to('device')} />
        <StatsList link={Link} title="User agents" rows={rows(d.top_agents, 'agent', 'visitors')} />
        <StatsList link={Link} title="Agent tool calls" rows={rows(d.agent_tool_calls, 'tool', 'events')} />
        <StatsList link={Link} title="Searches" rows={rows(d.searches, 'query', 'events')} empty="None in this window." />
        <StatsList link={Link} title="Agent searches" rows={rows(d.agent_searches, 'query', 'events')} empty="None in this window." />
        <StatsList link={Link} title="Searches that found nothing" rows={rows(d.gaps, 'query', 'events')} empty="None in this window." />
        <StatsList
          link={Link}
          title="Failed tool calls"
          rows={d.agent_errors.map(r => [`${r.tool}: ${r.error}`, r.events] as [string, number])}
          empty="None in this window."
        />
        <section className="stats-list">
          <h2>Agent feedback</h2>
          {d.agent_feedback.length ? (
            <ol>
              {d.agent_feedback.map((f, i) => (
                <li key={i}>
                  <span>
                    {f.kind}: {f.message}
                    {f.page && ` (${f.page})`} · {f.by === 'person' ? `a person, through ${f.agent}` : f.agent}
                  </span>
                  <span className="stats-count">{f.date}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p>None in this window.</p>
          )}
        </section>
      </div>
    </div>
  );
}

export interface StatsGateProps {
  gate: PasskeyGate;
  /** The gate's cookie from the request: `(await cookies()).get(gate.cookie)?.value`. */
  session: string | undefined;
  /** `?invite=` from the link, when there is one. */
  invite?: string | undefined;
  /** The site's host, named in the prompt. */
  host: string;
  /** The route that serves `gate.route` as POST and `gate.signOut` as DELETE. */
  endpoint?: string;
  /** What a signed-in reader sees, rendered only for one. */
  children: () => ReactNode | Promise<ReactNode>;
  classNames?: { text?: string; actions?: string; button?: string; error?: string };
}

/**
 * A stats page's door: `children` and a sign-out button for a signed-in
 * reader, else a line saying what the passkey prompt will do and the button
 * that does it. With an invite it saves a passkey; otherwise it signs in.
 */
export async function StatsGate({ gate, session, invite, host, endpoint = '/api/passkey', children, classNames: c = {} }: StatsGateProps) {
  if (!invite && (await gate.signedIn(session))) {
    return (
      <>
        {await children()}
        <div className={c.actions}>
          <PasskeySignOut endpoint={endpoint} className={c.button} errorClassName={c.error} />
        </div>
      </>
    );
  }
  return (
    <>
      <p className={c.text}>
        {invite ? `Save a passkey on this device to open ${host}'s stats.` : 'Sign in with a passkey saved for this site.'}
      </p>
      <div className={c.actions}>
        <PasskeyButton endpoint={endpoint} invite={invite} className={c.button} errorClassName={c.error} />
      </div>
    </>
  );
}
