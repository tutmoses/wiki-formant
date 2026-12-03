'use client';

// stats-figures.tsx — the stats page's client half: the headline figures and
// the chart under them, and `StatsGate`'s passkey buttons. Each figure is a
// button that charts that figure by day, week or month, so the chart is not only
// visitors. Its own module because it holds state; `Stats` stays a server
// component and hands it the digest, which is plain JSON.

import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useMemo, useState, type ReactNode } from 'react';
import { count, type Digest, type DigestDay } from './analytics.js';
import { TimeChart, stepDecimals, type ChartAggregate, type ChartPoint } from './chart.js';

// Whole percentages, unless an axis tick's step needs more to tell it from the next.
const places = (step?: number) => (step ? stepDecimals(step) : 0);
const percent = (n: number, step?: number) => `${n.toFixed(places(step))}%`;
// Views per visit sit between one and a few, so a tenth tells them apart.
const perVisit = (n: number, step?: number) => n.toFixed(step ? stepDecimals(step) : 1);
/** Seconds as `42s` or `3m 05s`. */
const duration = (n: number) => {
  const s = Math.round(n);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
interface Delta {
  text: string;
  /** Whether the change is the good way; absent when there is none. */
  better?: boolean;
}

/**
 * The change from the window before: a share of the figure before, or for a
 * rate its difference in points, since a bounce rate up 10% of itself reads
 * as ten points. Unsigned and unmarked at zero, so no change never reads as
 * growth. A lower bounce rate is the better one; every other figure, higher.
 */
function change(now: number | null, before: number | null, { points = false, lowerIsBetter = false } = {}): Delta | null {
  if (now == null || before == null || (!points && !before)) return null;
  const n = Math.round(points ? now - before : (100 * (now - before)) / before);
  const text = `${n > 0 ? '+' : ''}${n}${points ? ' pp' : '%'}`;
  return n ? { text, better: n > 0 !== lowerIsBetter } : { text };
}

interface Figure {
  label: string;
  value: string;
  delta: Delta | null;
  /** The figure on one day; null where the day has nothing to divide by. */
  day: (d: DigestDay) => number | null;
  format?: (n: number, step?: number) => string;
  /** A week or month of a count is its total; of a rate, the mean of its days. */
  aggregate?: ChartAggregate;
  /** The first UTC day the figure was counted, before which the chart draws nothing. */
  from?: string;
}

/**
 * The segment's visitors, people unless the segment is agents or all, and what they
 * did. Among people the engaged come second, so the page opens on a different
 * figure from the engaged segment's. They and the bounce rate are drawn from the
 * day engagement was first counted: before it is nothing, not days of no one
 * engaging, and time on page from the day it was first reported.
 */
const figuresOf = ({ previous: p, ...d }: Digest, people: boolean): Figure[] => [
  { label: 'Unique visitors', value: count(d.visitors), delta: change(d.visitors, p.visitors), day: r => r.visitors },
  ...(people
    ? [{ label: 'Engaged visitors', value: count(d.engaged), delta: change(d.engaged, p.engaged), day: (r: DigestDay) => r.engaged, from: d.engaged_from ?? '9999' }]
    : []),
  { label: 'Page views', value: count(d.pageviews), delta: change(d.pageviews, p.pageviews), day: r => r.pageviews },
  {
    label: 'Views per visit',
    value: d.visits ? perVisit(d.pageviews / d.visits) : '–',
    delta: change(d.visits ? d.pageviews / d.visits : null, p.pageviews != null && p.visits ? p.pageviews / p.visits : null),
    day: r => (r.visits ? r.pageviews / r.visits : null),
    format: perVisit,
    aggregate: 'mean',
  },
  {
    label: 'Bounce rate',
    value: d.bounce_rate == null ? '–' : percent(d.bounce_rate),
    delta: change(d.bounce_rate, p.bounce_rate, { points: true, lowerIsBetter: true }),
    day: r => (r.visits ? (100 * r.bounces) / r.visits : null),
    format: percent,
    aggregate: 'mean',
    from: d.engaged_from ?? '9999',
  },
  {
    label: 'Time on page',
    value: d.seconds == null ? '–' : duration(d.seconds),
    delta: change(d.seconds, p.seconds),
    day: r => r.seconds,
    format: duration,
    aggregate: 'mean',
    from: d.timed_from ?? '9999',
  },
];

const DAY = 86_400;
const EMPTY: DigestDay = { date: '', visitors: 0, engaged: 0, pageviews: 0, visits: 0, bounces: 0, agents: 0, follow_clicks: 0, seconds: null };

/**
 * The figures as `.stats-figures button[aria-pressed]`, each with its change
 * as `.stats-delta[data-better]` for a stylesheet to colour, and the pressed one per
 * day from `first` (a UTC day number) to today. A count's empty day is a zero;
 * a rate's is left out, since no visits is not a bounce rate of nothing.
 */
export function StatsFigures({ digest, people, first, controls }: { digest: Digest; people: boolean; first: number; controls: ReactNode }) {
  const figures = useMemo(() => figuresOf(digest, people), [digest, people]);
  // By name, so the chosen figure holds when a new window arrives without a reload.
  const [chosen, choose] = useState(figures[0]!.label);
  const figure = figures.find(f => f.label === chosen) ?? figures[0]!;
  const byDay = useMemo(() => new Map(digest.by_day.map(r => [r.date, r])), [digest.by_day]);
  const series = useMemo<ChartPoint[]>(() => {
    const today = Math.floor(Date.now() / 1000 / DAY);
    return Array.from({ length: today - first + 1 }, (_, i) => {
      const time = (first + i) * DAY;
      const date = new Date(time * 1000).toISOString().slice(0, 10);
      const value = figure.from && date < figure.from ? null : figure.day(byDay.get(date) ?? EMPTY);
      return value == null ? null : { time, value };
    }).filter(p => p !== null);
  }, [byDay, first, figure]);

  return (
    <>
      <div className="stats-figures" role="group" aria-label="Chart">
        {figures.map(f => (
          <button key={f.label} type="button" aria-pressed={f === figure} onClick={() => choose(f.label)}>
            <span>{f.label}</span>
            <strong>
              {f.value}
              {f.delta && (
                <small className="stats-delta" data-better={f.delta.better}>
                  {f.delta.text}
                </small>
              )}
            </strong>
          </button>
        ))}
      </div>
      <TimeChart
        series={series}
        label={figure.label}
        ranges={['all']}
        aggregate={figure.aggregate ?? 'sum'}
        fromZero
        format={figure.format}
        controls={controls}
        className="stats-chart"
      />
    </>
  );
}

// ---- the gate's buttons -----------------------------------------------------
// The browser half of `wiki-formant/passkey`. With an invite it saves a new
// passkey; otherwise it signs in with a saved one. Either way, success reloads
// the page without the invite, and the server sees the new cookie.
// `PasskeySignOut` calls the route's DELETE (`gate.signOut`) and reloads.

export interface PasskeyButtonProps {
  /** The route that serves `gate.route`. */
  endpoint: string;
  /** The invite token from the link, when there is one. */
  invite?: string | undefined;
  className?: string;
  errorClassName?: string;
}

async function post(endpoint: string, body: unknown) {
  const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? 'Sign-in failed.');
  return res.status === 204 ? null : res.json();
}

/**
 * A passkey button's request. `busy` holds through the reload that success
 * starts, so the button cannot be pressed twice on the way out.
 */
type Attempt = { status: 'idle' } | { status: 'busy' } | { status: 'failed'; error: string };
const IDLE: Attempt = { status: 'idle' };

export function PasskeyButton({ endpoint, invite, className, errorClassName }: PasskeyButtonProps) {
  const saving = !!invite;
  const [attempt, setAttempt] = useState<Attempt>(IDLE);

  async function go() {
    setAttempt({ status: 'busy' });
    try {
      const optionsJSON = await post(endpoint, { invite });
      const response = saving ? await startRegistration({ optionsJSON }) : await startAuthentication({ optionsJSON });
      await post(endpoint, { invite, response });
      location.replace(location.pathname + location.search.replace(/([?&])invite=[^&]*&?/, '$1').replace(/[?&]$/, ''));
    } catch (e) {
      // A prompt the person closed throws NotAllowedError, which needs no message.
      setAttempt(e instanceof Error && e.name !== 'NotAllowedError' ? { status: 'failed', error: e.message } : IDLE);
    }
  }

  return (
    <>
      <button type="button" className={className} onClick={go} disabled={attempt.status === 'busy'}>
        {saving ? 'Save a passkey' : 'Sign in with a passkey'}
      </button>
      {attempt.status === 'failed' && (
        <p role="alert" className={errorClassName}>
          {attempt.error}
        </p>
      )}
    </>
  );
}

/**
 * Ends the session at `endpoint` (`gate.signOut` as DELETE) and reloads the
 * page. A sign-out the server did not take says so, rather than reloading onto
 * the stats with no word of why.
 */
export function PasskeySignOut({ endpoint, className, errorClassName }: { endpoint: string; className?: string; errorClassName?: string }) {
  const [attempt, setAttempt] = useState<Attempt>(IDLE);
  async function go() {
    setAttempt({ status: 'busy' });
    const res = await fetch(endpoint, { method: 'DELETE' }).catch(() => null);
    if (res?.ok) return location.reload();
    setAttempt({ status: 'failed', error: res ? `Sign-out failed (${res.status}). Try again.` : 'Sign-out did not reach the server. Try again.' });
  }
  return (
    <>
      <button type="button" className={className} onClick={go} disabled={attempt.status === 'busy'}>
        Sign out
      </button>
      {attempt.status === 'failed' && (
        <p role="alert" className={errorClassName}>
          {attempt.error}
        </p>
      )}
    </>
  );
}
