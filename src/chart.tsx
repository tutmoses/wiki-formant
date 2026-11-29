'use client';

// chart.tsx — one time series as an area chart: the token, activity and visitor
// charts on every site. Ranges run from 24 hours to all time, and a long range
// steps by day, week or month, so three years do not draw as a thousand points.
// A price that carries its open, high and low can be drawn as candles, and one
// that carries volume gets a volume pane under it. `lightweight-charts` is
// loaded on mount, so the page paints without it. Every colour is the canvas
// box's own `color`, its axis `--chart-axis`, and a candle `--chart-up` or
// `--chart-down`, each if set. A count's line is curved; a price's is straight,
// since a curve between two closes draws prices nobody paid. Events are marks
// on the point they fall in, named in a tooltip over it, so a spike carries the
// reason for it without words across the plot. A trading page can offer candle
// intervals in place of ranges, each loading its last 300 bars.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AutoscaleInfo, IChartApi, ISeriesApi, ISeriesMarkersPluginApi, LineType, SeriesMarker, Time, UTCTimestamp } from 'lightweight-charts';

/**
 * One value at a time in Unix seconds, UTC. A price may carry the rest of its
 * candle, `value` being the close, and the volume traded in it.
 */
export type ChartPoint = { time: number; value: number; open?: number; high?: number; low?: number; volume?: number };
export type ChartRange = '24h' | '7d' | '30d' | '90d' | '1y' | 'all';
/** What a loader is asked for: hours for 24H, four hours for 7D, days for every longer range. */
export type ChartResolution = 'hour' | '4h' | 'day';
/** How a range of days is drawn: each day, or a point per week or month. */
export type ChartStep = 'day' | 'week' | 'month';
/** Points by resolution, from `from` (Unix seconds, 0 for all time), oldest first. */
export type ChartLoader = (resolution: ChartResolution, from: number) => Promise<readonly ChartPoint[]>;
/** Something that happened at a time, in Unix seconds, marked on the point that holds it; `label` is its tooltip. */
export type ChartMarker = { time: number; label: string };
/** The range and step a reader has picked, for a page that keeps them in its URL; `step` is null while the chart picks its own. */
export type ChartView = { range: ChartRange; step: ChartStep | null };
/** How a week or month is made from its days: a price's last, a count's total, a rate's mean. */
export type ChartAggregate = 'last' | 'sum' | 'mean';
/** A candle's width, for a chart that offers intervals in place of ranges. */
export type ChartInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
/** Candles at `interval`, from `from` (Unix seconds), oldest first. */
export type ChartIntervalLoader = (interval: ChartInterval, from: number) => Promise<readonly ChartPoint[]>;

const DAY = 86_400;
const RANGE: Record<ChartRange, { label: string; span: number; resolution: ChartResolution }> = {
  '24h': { label: '24H', span: DAY, resolution: 'hour' },
  '7d': { label: '7D', span: 7 * DAY, resolution: '4h' },
  '30d': { label: '30D', span: 30 * DAY, resolution: 'day' },
  '90d': { label: '90D', span: 90 * DAY, resolution: 'day' },
  '1y': { label: '1Y', span: 365 * DAY, resolution: 'day' },
  all: { label: 'All', span: Infinity, resolution: 'day' },
};
const STEP: Record<ChartStep, { label: string; span: number }> = {
  day: { label: 'D', span: DAY },
  week: { label: 'W', span: 7 * DAY },
  month: { label: 'M', span: 30.44 * DAY },
};

const STEPS: readonly ChartStep[] = ['day', 'week', 'month'];

const INTERVAL: Record<ChartInterval, { label: string; seconds: number }> = {
  '1m': { label: '1m', seconds: 60 },
  '5m': { label: '5m', seconds: 300 },
  '15m': { label: '15m', seconds: 900 },
  '1h': { label: '1H', seconds: 3600 },
  '4h': { label: '4H', seconds: 4 * 3600 },
  '1d': { label: '1D', seconds: DAY },
};
/** Every interval, finest first. */
export const CHART_INTERVALS: readonly ChartInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d'];
/** The bars an interval loads: a screen of them, whatever the width. */
const INTERVAL_BARS = 300;

/** Every range, shortest first. A chart fed daily points offers the ones from 30D up. */
export const CHART_RANGES: readonly ChartRange[] = ['24h', '7d', '30d', '90d', '1y', 'all'];
const DAILY_RANGES: readonly ChartRange[] = ['30d', '90d', '1y', 'all'];

/**
 * Every step is offered, however few points it makes, and the default is the finest
 * that makes 200 or fewer. None is finer than the points' own `spacing`: weekly
 * readings have no day.
 */
function chartSteps(span: number, spacing = DAY): { steps: ChartStep[]; fallback: ChartStep } {
  const fine = STEPS.filter(s => STEP[s].span >= spacing * 0.9);
  const steps = fine.length ? fine : ['month' as const];
  return { steps, fallback: steps.find(s => span / STEP[s].span <= 200) ?? steps.at(-1)! };
}

/** The points' own spacing: the median gap, so a missing day or a skipped week does not change it. */
function spacing(points: readonly ChartPoint[]): number {
  const gaps = points.slice(1).map((p, i) => p.time - points[i]!.time).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] ?? DAY;
}

/** The UTC day, Monday or first of the month a time falls in. */
function bucketStart(time: number, step: ChartStep): number {
  const day = Math.floor(time / DAY);
  if (step === 'day') return day * DAY;
  // 1 January 1970 was a Thursday, three days after a Monday.
  if (step === 'week') return (day - ((day + 3) % 7)) * DAY;
  const d = new Date(time * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

/**
 * Points, oldest first, one per step. A price keeps the last value in each
 * step, as a candle does its close: the first open, the highest high, the
 * lowest low. A count is the total of its days; a rate, their mean. Volume is
 * summed. The first step sits on its first point when the points start inside
 * it, so the axis never reaches back past the days that were counted.
 *
 * @internal
 */
function bucketChart(points: readonly ChartPoint[], step: ChartStep, aggregate: ChartAggregate): ChartPoint[] {
  const out: ChartPoint[] = [];
  let n = 0;
  let bucket: number | undefined;
  for (const p of points) {
    const start = bucketStart(p.time, step);
    if (bucket !== start) {
      out.push({ ...p, time: out.length ? start : p.time });
      bucket = start;
      n = 1;
      continue;
    }
    const last = out.at(-1)!;
    if (aggregate === 'last') last.value = p.value;
    else if (aggregate === 'sum') last.value += p.value;
    else last.value += (p.value - last.value) / ++n;
    if (last.high !== undefined && p.high !== undefined) last.high = Math.max(last.high, p.high);
    if (last.low !== undefined && p.low !== undefined) last.low = Math.min(last.low, p.low);
    if (p.volume !== undefined) last.volume = (last.volume ?? 0) + p.volume;
  }
  return out;
}

/**
 * Markers on the points drawn: each on the last point at or before it, so one
 * mid-week sits on its week. Markers on one point share it, a label a line; one
 * before the first point or after the last point's step is left off.
 *
 * @internal
 */
function placeMarkers(markers: readonly ChartMarker[], shown: readonly ChartPoint[], step: ChartStep | null): ChartMarker[] {
  const first = shown[0];
  const last = shown.at(-1);
  if (!first || !last) return [];
  const end = last.time + (step ? STEP[step].span : DAY);
  const placed = new Map<number, string[]>();
  for (const m of [...markers].sort((a, b) => a.time - b.time)) {
    if (m.time < first.time || m.time >= end) continue;
    let i = shown.length - 1;
    while (i > 0 && shown[i]!.time > m.time) i--;
    const time = shown[i]!.time;
    placed.set(time, [...(placed.get(time) ?? []), m.label]);
  }
  return [...placed].map(([time, labels]) => ({ time, label: labels.join('\n') }));
}

const isCandle = (p: ChartPoint) => p.open !== undefined && p.high !== undefined && p.low !== undefined;

/** The decimal places that write every multiple of `step` exactly: two for 0.25, none for 5000. */
export function stepDecimals(step: number): number {
  const exponent = Math.floor(Math.log10(step));
  // The axis steps by 1, 2, 2.5 or 5 times a power of ten; rounding drops float noise.
  const mantissa = String(Math.round((step / 10 ** exponent) * 1e6) / 1e6);
  return Math.min(20, Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - exponent));
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const precise = new Intl.NumberFormat('en', { maximumSignificantDigits: 4 });
/**
 * Compact from a thousand up, four significant figures below. An axis tick is
 * written to its step in the unit it reads in, so 4.845B is not a second 4.85B.
 */
export function formatChartValue(n: number, step?: number): string {
  if (step === undefined) return Math.abs(n) >= 1e3 ? compact.format(n) : precise.format(n);
  const unit = Math.abs(n) >= 1e3 ? 1e3 ** Math.min(4, Math.floor(Math.log10(Math.abs(n)) / 3)) : 1;
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: stepDecimals(step / unit) }).format(n);
}

/**
 * A CSS colour at an opacity, as the rgba() the chart's parser reads. Drawn to
 * a pixel and read back, because a site's colour may be oklch() or a named one.
 */
function rgba(colour: string, alpha = 1): string {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!ctx) return colour;
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, 1, 1);
  return `rgba(${Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).join(', ')}, ${alpha})`;
}

// A count's axis starts at zero and stops there: the scale's bottom margin is off and
// a few pixels below zero hold its label, where a margin would draw negative ticks.
const fromZeroScale = (base: () => AutoscaleInfo | null) => {
  const info = base();
  if (info?.priceRange) info.priceRange.minValue = 0;
  return info && { ...info, margins: { above: info.margins?.above ?? 0, below: 8 } };
};
const ownScale = (base: () => AutoscaleInfo | null) => base();
const MARGIN_TOP = 0.15;

interface TimeChartCommon {
  /** Read by assistive technology, as the chart's name. */
  label: string;
  /** A week or month of prices keeps its last; of counts, the total of its days; of rates, their mean. */
  aggregate?: ChartAggregate;
  /** The value axis starts at zero, so a quiet week does not read as a collapse. */
  fromZero?: boolean;
  /**
   * The value axis and crosshair label. Read on every draw, so it need not be stable.
   * An axis tick passes the spacing between ticks, so neighbours never read alike.
   */
  format?: (n: number, step?: number) => string;
  /** Open on candles, where the points carry them. A candles toggle shows either way. */
  candles?: boolean;
  /** In pixels. Otherwise the stylesheet's `--chart-height`, else 15rem. */
  height?: number;
  /**
   * Groups pinned before the chart's own, styled as its buttons: a stats page's
   * window links, which load another digest rather than slice this one.
   */
  controls?: ReactNode;
  /** Events marked on the points that hold them, each named in a tooltip. */
  markers?: readonly ChartMarker[];
  className?: string;
}

/** A chart by range: daily points, or a loader for every resolution the ranges need. */
interface TimeChartRanges extends TimeChartCommon {
  series: readonly ChartPoint[] | ChartLoader;
  /** The ranges offered. A single one draws no buttons and shows every point. */
  ranges?: readonly ChartRange[];
  /** The range shown first. */
  range?: ChartRange;
  /** The step shown first, where the range can make it. */
  step?: ChartStep;
  /** Called with the range and step on mount and on every change. */
  onView?: (view: ChartView) => void;
  intervals?: undefined;
  interval?: undefined;
}

/** A chart by candle interval: each interval offered loads its last 300 bars, drawn as they come. */
interface TimeChartIntervals extends TimeChartCommon {
  series: ChartIntervalLoader;
  intervals: readonly ChartInterval[];
  /** The interval shown first; 15m where it is offered. */
  interval?: ChartInterval;
  ranges?: undefined;
  range?: undefined;
  step?: undefined;
  onView?: undefined;
}

export type TimeChartProps = TimeChartRanges | TimeChartIntervals;

// Keyed by what was asked for: a range's resolution, or an interval.
type Loaded = { resolution: ChartResolution | ChartInterval; points: readonly ChartPoint[] } | { resolution: ChartResolution | ChartInterval; error: string };

type Series = {
  api: IChartApi;
  area: ISeriesApi<'Area'>;
  curved: LineType;
  straight: LineType;
  candle: ISeriesApi<'Candlestick'>;
  volume: ISeriesApi<'Histogram'> | null;
  addVolume: () => ISeriesApi<'Histogram'>;
  areaMarkers: ISeriesMarkersPluginApi<Time>;
  candleMarkers: ISeriesMarkersPluginApi<Time>;
  ink: string;
  up: string;
  down: string;
};

/**
 * A time series with its range, step and style buttons. The buttons are
 * `.chart-controls button[aria-pressed]`, and a site's stylesheet gives them
 * and the box their look; the line and fill are the canvas box's `color`.
 */
export function TimeChart(props: TimeChartProps) {
  const {
    series,
    label,
    aggregate = 'last',
    fromZero = false,
    format = formatChartValue,
    candles: initialCandles = false,
    height,
    controls,
    markers,
    step: initialStep,
    onView,
    className,
  } = props;
  const intervals = props.intervals ?? null;
  const ranges = intervals ? [] : props.ranges ?? (typeof series === 'function' ? CHART_RANGES : DAILY_RANGES);
  const initial = props.range ?? (ranges.includes('30d') ? '30d' : ranges[0] ?? '30d');
  const box = useRef<HTMLDivElement>(null);
  const formatRef = useRef(format);
  formatRef.current = format;
  const onViewRef = useRef(onView);
  onViewRef.current = onView;
  // The charting library: the handle is the readiness, so no flag can say ready
  // over a chart that is gone, and a library that never arrives (deploy skew,
  // offline) says so instead of leaving the skeleton up.
  const [lib, setLib] = useState<{ status: 'loading' } | { status: 'ready'; series: Series } | { status: 'failed' }>({ status: 'loading' });
  const chart = lib.status === 'ready' ? lib.series : null;
  const [range, setRange] = useState(initial);
  const [interval, setChartInterval] = useState<ChartInterval>(
    props.interval ?? (intervals?.includes('15m') ? '15m' : intervals?.[0] ?? '1d'),
  );
  const [step, setStep] = useState<ChartStep | null>(initialStep ?? null);
  const [candles, setCandles] = useState(initialCandles);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The marker under the crosshair, at the cursor, in the box's pixels.
  const [tip, setTip] = useState<{ x: number; y: number; label: string } | null>(null);
  const placed = useRef(new Map<number, string>());
  // What the loader is asked for and what its answer is cached under.
  const resolution = intervals ? interval : RANGE[range].resolution;
  const daily = resolution === 'day';

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let disposed = false;
    let built: Series | null = null;
    import('lightweight-charts').then(({ createChart, createSeriesMarkers, AreaSeries, CandlestickSeries, HistogramSeries, ColorType, CrosshairMode, LineStyle, LineType }) => {
      if (disposed) return;
      const style = getComputedStyle(el);
      const axis = style.getPropertyValue('--chart-axis').trim();
      const ink = rgba(style.color);
      const up = rgba(style.getPropertyValue('--chart-up').trim() || style.color);
      const down = rgba(style.getPropertyValue('--chart-down').trim() || style.color, style.getPropertyValue('--chart-down').trim() ? 1 : 0.45);
      const priceFormat = {
        type: 'custom',
        formatter: (n: number) => formatRef.current(n),
        // Ticks are evenly spaced, so the gap between any two is the step. Each is snapped to
        // it, since the library's zero can arrive as -1e-18.
        tickmarksFormatter: (ticks: number[]) => {
          const step = ticks.length > 1 ? Math.abs(ticks[0]! - ticks[1]!) : 0;
          return ticks.map(n => (step ? formatRef.current(Math.round(n / step) * step, step) : formatRef.current(n)));
        },
        minMove: 1e-12,
      } as const;
      const guide = { color: rgba(style.color, 0.4), width: 1, style: LineStyle.Dotted, labelBackgroundColor: ink } as const;
      const grid = rgba(axis || style.color, 0.1);
      const api = createChart(el, {
        autoSize: true,
        layout: {
          background: { type: ColorType.Solid, color: 'transparent' },
          textColor: axis ? rgba(axis) : rgba(style.color, 0.7),
          fontFamily: style.fontFamily,
          fontSize: parseFloat(style.fontSize) || 11,
          // The volume pane's border is a grid line, not the library's light-theme rule.
          panes: { separatorColor: grid, separatorHoverColor: 'transparent', enableResize: false },
        },
        grid: { vertLines: { color: grid }, horzLines: { color: grid } },
        crosshair: { mode: CrosshairMode.Magnet, vertLine: guide, horzLine: guide },
        rightPriceScale: { borderVisible: false },
        // The value axis settles its width after the points are fitted; the range holds through it.
        timeScale: { borderVisible: false, secondsVisible: false, lockVisibleTimeRangeOnResize: true },
        handleScroll: false,
        handleScale: false,
      });
      const area = api.addSeries(AreaSeries, {
        lineColor: ink,
        topColor: rgba(style.color, 0.4),
        bottomColor: rgba(style.color, 0.02),
        lineWidth: 2,
        crosshairMarkerBackgroundColor: ink,
        crosshairMarkerBorderColor: ink,
        priceFormat,
      });
      const candle = api.addSeries(CandlestickSeries, {
        visible: false,
        upColor: up,
        downColor: down,
        borderUpColor: up,
        borderDownColor: down,
        wickUpColor: up,
        wickDownColor: down,
        priceFormat,
      });
      api.subscribeCrosshairMove(({ time, point }) => {
        const label = time === undefined || !point ? undefined : placed.current.get(time as number);
        setTip(label ? { x: point!.x, y: point!.y, label } : null);
      });
      // The chart cannot be scrolled or zoomed, so every size it takes shows every point,
      // the first included: data drawn before autoSize has measured the box fits nothing.
      api.timeScale().subscribeSizeChange(() => api.timeScale().fitContent());
      // Volume takes a pane of its own under the price, a fifth of the height.
      const addVolume = () => {
        const volume = api.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, 1);
        api.panes()[0]?.setStretchFactor(4);
        api.panes()[1]?.setStretchFactor(1);
        return volume;
      };
      built = {
        api, area, candle, volume: null, addVolume, up, down, ink,
        curved: LineType.Curved, straight: LineType.Simple,
        areaMarkers: createSeriesMarkers(area, []),
        candleMarkers: createSeriesMarkers(candle, []),
      };
      setLib({ status: 'ready', series: built });
    }, () => {
      if (!disposed) setLib({ status: 'failed' });
    });
    return () => {
      disposed = true;
      built?.api.remove();
      setLib({ status: 'loading' });
    };
  }, []);

  // Applied to the chart in place: rebuilding it would leave a new chart with nothing drawn on it.
  useEffect(() => {
    const c = chart;
    if (!c) return;
    c.api.priceScale('right').applyOptions({ scaleMargins: { top: MARGIN_TOP, bottom: fromZero ? 0 : 0.1 } });
    c.area.applyOptions({ lineType: aggregate === 'last' ? c.straight : c.curved, autoscaleInfoProvider: fromZero ? fromZeroScale : ownScale });
  }, [chart, fromZero, aggregate]);

  // One request per resolution for the life of the loader: every range from 30D up reads the same days.
  const cache = useRef(new Map<ChartResolution | ChartInterval, Promise<readonly ChartPoint[]>>());
  useEffect(() => {
    cache.current.clear();
  }, [series]);
  useEffect(() => {
    if (typeof series !== 'function') return;
    let current = true;
    let request = cache.current.get(resolution);
    if (!request) {
      const now = Math.floor(Date.now() / 1000);
      request = intervals
        ? (series as ChartIntervalLoader)(interval, now - INTERVAL_BARS * INTERVAL[interval].seconds)
        : (series as ChartLoader)(resolution as ChartResolution, daily ? 0 : now - RANGE[range].span);
      cache.current.set(resolution, request);
      request.catch(() => cache.current.delete(resolution));
    }
    request.then(
      points => current && setLoaded({ resolution, points }),
      (e: unknown) => current && setLoaded({ resolution, error: e instanceof Error ? e.message : 'The chart could not load' }),
    );
    return () => {
      current = false;
    };
  }, [series, resolution, range, interval]);

  const source = useMemo<Loaded | null>(
    () => (typeof series === 'function' ? (loaded?.resolution === resolution ? loaded : null) : { resolution: 'day', points: series }),
    [series, loaded, resolution],
  );
  const points = source && 'points' in source ? source.points : null;

  const view = useMemo(() => {
    if (!points?.length) return null;
    const end = points.at(-1)!.time;
    const span = RANGE[range].span;
    const windowed = span === Infinity || ranges.length < 2 ? points : points.filter(p => p.time > Date.now() / 1000 - span);
    const drawn = (shown: readonly ChartPoint[], steps: ChartStep[], step: ChartStep | null) => ({
      shown,
      steps,
      step,
      ohlc: aggregate === 'last' && shown.length > 0 && shown.every(isCandle),
      volume: shown.some(p => p.volume !== undefined),
    });
    if (!daily || !windowed.length) return drawn(windowed, [], null);
    const { steps, fallback } = chartSteps(end - windowed[0]!.time, spacing(points));
    const chosen = step && steps.includes(step) ? step : fallback;
    // The points' own step draws them as they are: a Sunday's reading stays on its Sunday.
    if (chosen === steps[0]) return drawn(windowed, steps, chosen);
    // A stepped range starts on a whole week or month, so its first total is not a few days of one.
    const from = bucketStart(windowed[0]!.time, chosen);
    return drawn(bucketChart(points.filter(p => p.time >= from), chosen, aggregate), steps, chosen);
  }, [points, range, ranges.length, daily, step, aggregate]);

  // While a resolution loads, the last one stays under the skeleton; an empty or failed one clears it.
  useEffect(() => {
    const c = chart;
    if (!c || !source) return;
    const shown = view?.shown ?? [];
    const asCandles = candles && !!view?.ohlc;
    const time = (p: { time: number }) => p.time as UTCTimestamp;
    // A point with no volume is a stretch nothing traded in: its candle and its bar leave the slot
    // empty rather than draw a flat dash. The last one always draws, as the price now.
    const idle = (p: ChartPoint, i: number) => p.volume === 0 && i < shown.length - 1;
    c.api.applyOptions({ timeScale: { timeVisible: source.resolution !== 'day' && source.resolution !== '1d' } });
    c.area.applyOptions({ visible: !asCandles });
    c.candle.applyOptions({ visible: asCandles });
    c.area.setData(asCandles ? [] : shown.map(p => ({ time: time(p), value: p.value })));
    c.candle.setData(
      asCandles ? shown.map((p, i) => (idle(p, i) ? { time: time(p) } : { time: time(p), open: p.open!, high: p.high!, low: p.low!, close: p.value })) : [],
    );
    if (view?.volume && !c.volume) c.volume = c.addVolume();
    else if (!view?.volume && c.volume) {
      c.api.removeSeries(c.volume);
      c.volume = null;
      if (c.api.panes().length > 1) c.api.removePane(1);
    }
    c.volume?.setData(
      shown.map((p, i) => {
        if (!p.volume) return { time: time(p) };
        const rising = p.value >= (p.open ?? shown[i - 1]?.value ?? p.value);
        return { time: time(p), value: p.volume ?? 0, color: (rising ? c.up : c.down).replace(/[\d.]+\)$/, '0.5)') };
      }),
    );
    const marks = placeMarkers(markers ?? [], shown, view?.step ?? null);
    placed.current = new Map(marks.map(m => [m.time, m.label]));
    const drawn: SeriesMarker<Time>[] = marks.map(m => ({ time: time(m), position: 'aboveBar', shape: 'arrowDown', color: c.ink }));
    c.areaMarkers.setMarkers(asCandles ? [] : drawn);
    c.candleMarkers.setMarkers(asCandles ? drawn : []);
    c.api.timeScale().fitContent();
  }, [chart, source, view, candles, markers]);

  // Reported once there are points to step, so a step read from a URL is not cleared while they load.
  const shown = !!view;
  const picked = step && step === view?.step ? step : null;
  useEffect(() => {
    if (shown) onViewRef.current?.({ range, step: picked });
  }, [shown, range, picked]);

  // The steps always show where a range is drawn by day, so the buttons do not jump about; one
  // the range cannot make (any, under 24H and 7D) is disabled.
  const stepped = ranges.some(r => RANGE[r].resolution === 'day');
  const status =
    lib.status === 'failed'
      ? 'The chart could not load. Reload the page.'
      : source && 'error' in source
        ? source.error
        : points && !view?.shown.length
          ? 'No data in this range'
          : null;

  return (
    <figure className={className ? `chart ${className}` : 'chart'}>
      <div ref={box} className="chart-canvas" role="img" aria-label={label} style={height ? { height } : undefined} />
      {tip && box.current && (
        // Over the cursor, or under it near the top; growing away from the nearer side.
        <span
          className="chart-tip"
          role="tooltip"
          style={{
            top: box.current.offsetTop + tip.y,
            ...(tip.x < box.current.clientWidth / 2 ? { left: tip.x } : { right: box.current.clientWidth - tip.x }),
            translate: tip.y < 48 ? '0 1rem' : '0 calc(-100% - 0.75rem)',
          }}
        >
          {tip.label}
        </span>
      )}
      {!status && (!chart || !points) && <div className="chart-status skeleton" aria-hidden />}
      {status && <p className="chart-status">{status}</p>}
      {(controls || ranges.length > 1 || stepped || (intervals?.length ?? 0) > 1 || view?.ohlc) && (
        <div className="chart-controls">
          {controls}
          {ranges.length > 1 && (
            <div role="group" aria-label="Range">
              {ranges.map(r => (
                <button key={r} type="button" aria-pressed={r === range} onClick={() => setRange(r)}>
                  {RANGE[r].label}
                </button>
              ))}
            </div>
          )}
          {intervals && intervals.length > 1 && (
            <div role="group" aria-label="Interval">
              {intervals.map(i => (
                <button key={i} type="button" aria-pressed={i === interval} onClick={() => setChartInterval(i)} title={`One candle per ${i}`}>
                  {INTERVAL[i].label}
                </button>
              ))}
            </div>
          )}
          {stepped && (
            <div role="group" aria-label="Step">
              {STEPS.map(s => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={s === view?.step}
                  disabled={!view?.steps.includes(s)}
                  onClick={() => setStep(s)}
                  title={`One point per ${s}`}
                >
                  {STEP[s].label}
                </button>
              ))}
            </div>
          )}
          {view?.ohlc && (
            <div>
              {/* One switch, pressed while the candles show: two candlesticks in currentColor. */}
              <button type="button" aria-pressed={candles} aria-label="Candles" title="Candles" onClick={() => setCandles(c => !c)}>
                <svg className="chart-icon" viewBox="0 0 12 12" aria-hidden>
                  <path d="M3.5 1v2M3.5 9v2M8.5 2v3M8.5 9v1" stroke="currentColor" />
                  <rect x="2" y="3" width="3" height="6" rx="0.5" fill="currentColor" />
                  <rect x="7" y="5" width="3" height="4" rx="0.5" fill="currentColor" />
                </svg>
              </button>
            </div>
          )}
        </div>
      )}
    </figure>
  );
}
