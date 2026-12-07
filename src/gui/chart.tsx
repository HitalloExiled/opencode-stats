/**
 * Line + area chart for the tok/s history.
 *
 * The chart draws a fixed window of the last 1, 3 or 5 minutes, mixing the
 * exact point of every completed step with the live samples of the recent turns
 * (the store spans turns, so the previous turn's curve stays visible while a
 * new one runs), so the window keeps running while the agent is active (prefill
 * and tool wait included). Idle periods — including the gap between turns —
 * show a flat zero baseline: the rate only rises while the agent is producing.
 * The y axis and the average are derived from the samples actually shown. The
 * area fill only renders once the visible data reaches both edges of the window
 * and there are enough points for a real area; otherwise it would read as an
 * empty blob. The 33 ms clock stops once the last point > 0 leaves the window,
 * so an idle session costs no re-renders; when data arrives after a pause the
 * window jumps to the newest sample. The chart is plain SVG so the GUI bundle
 * carries no chart dependency.
 */

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";

import { formatClock, formatRate } from "../format";
import {
  areaPath,
  averageValue,
  chartScale,
  fillIdleGaps,
  isWindowFull,
  linePath,
  maxValue,
  normalizeSeries,
  stepPointIndices,
  type RateSample,
} from "../history";
import { useLocale, useT } from "./i18n";
import chartCss from "./chart.scss?inline";

export type ChartRange = "1m" | "3m" | "5m";

/** Minutes spanned by each sliding window, keyed by its range label. */
const WINDOW_MINUTES: Record<ChartRange, number> = {
  "1m": 1,
  "3m": 3,
  "5m": 5,
};

const CSS = chartCss;

const W = 360;
const H = 108;
const LEFT = 28;
const RIGHT = 8;
const TOP = 8;
const BOTTOM = 18;
const PH = H - TOP - BOTTOM;
const MIN_WIDTH = LEFT + RIGHT + 24;

export function RateChart(props: {
  sessionSamples: readonly RateSample[];
  liveSamples: readonly RateSample[];
  live: boolean;
  range: ChartRange;
  onRange: (range: ChartRange) => void;
}) {
  const t = useT();
  const locale = useLocale();

  // The window slides with real time; the panel's clock only ticks while the
  // session is running, so the chart keeps its own to stay live when idle.
  const [now, setNow] = createSignal(Date.now());

  // Measure the card and redraw at that width. A fixed viewBox with
  // `width: 100%` scaled the whole drawing (text, strokes and dots) when the
  // panel resized, which looked like zooming instead of adapting.
  const [width, setWidth] = createSignal(W);
  const pw = createMemo(() => Math.max(1, width() - LEFT - RIGHT));
  let host: HTMLDivElement | undefined;
  onMount(() => {
    if (!host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next && next > 0) setWidth(Math.max(MIN_WIDTH, Math.round(next)));
    });
    observer.observe(host);
    onCleanup(() => observer.disconnect());
  });

  // The sliding windows mix the exact step points of the whole session with the
  // live samples of the recent turns (the store spans turns, so the previous
  // curve stays visible while a new one runs; sorted, step after live on ties),
  // then fill the idle gaps between turns with a flat zero baseline instead of
  // a diagonal ramp between two distant points.
  const samples = createMemo(() =>
    fillIdleGaps(
      [...props.sessionSamples, ...props.liveSamples].sort(
        (a, b) => a.t - b.t || (a.kind === "step" ? 1 : -1),
      ),
    ),
  );

  // The domain is a fixed window over real time; idle and pre-activity periods
  // stay in it as a flat zero baseline instead of shrinking the axis.
  const domain = createMemo(() => {
    const t1 = now();
    return { t0: t1 - WINDOW_MINUTES[props.range] * 60_000, t1 };
  });

  // The axis and the average describe what is actually drawn: the turn's
  // samples or the whole session. Counting points outside the domain would
  // keep the scale high after a fast stretch leaves the window.
  const visible = createMemo(() => {
    const { t0, t1 } = domain();
    return samples().filter(
      (sample) => sample.t >= t0 && sample.t <= t1 && Number.isFinite(sample.value),
    );
  });

  // The chart only keeps updating while some visible point is positive; once
  // the last point > 0 leaves the window the drawing is static until new data
  // arrives (the re-sync effect below jumps the window to it).
  const hasPoint = createMemo(() => visible().some((sample) => sample.value > 0));

  createEffect(() => {
    if (!hasPoint()) return;
    const timer = setInterval(() => setNow(Date.now()), 33);
    onCleanup(() => clearInterval(timer));
  });

  // The samples are sorted by time, so the newest one is the last. When data
  // arrives after a pause, jump `now` to it so the fixed window never lags
  // behind the activity.
  const latestT = createMemo(() => {
    const last = samples()[samples().length - 1];
    return last !== undefined && Number.isFinite(last.t) ? last.t : undefined;
  });
  createEffect(() => {
    const t = latestT();
    if (t !== undefined && t > now()) setNow(t);
  });

  const scaleMax = createMemo(() => chartScale(maxValue(visible()) ?? 0));
  const average = createMemo(() => averageValue(visible()));

  const points = createMemo(() => {
    const { t0, t1 } = domain();
    const base = normalizeSeries(visible(), t0, t1, Math.max(1, scaleMax()));
    // While idle the sampler is off, so the series would end at the last
    // positive rate. Extend it with a flat zero baseline: drop to zero at the
    // last sample and stay flat to the right edge, so a stopped session reads
    // as stopped instead of a slow decay toward zero.
    if (!props.live && base.length > 0) {
      const last = base[base.length - 1]!;
      if (last.sample.value > 0) {
        base.push({ x: last.x, y: 0, sample: { t: last.sample.t, value: 0, kind: "live" } });
      }
      base.push({ x: 1, y: 0, sample: { t: t1, value: 0, kind: "live" } });
    }
    return base;
  });

  // The area fill only renders once the visible data reaches both edges of the
  // window and there are enough points to form a real area; otherwise it would
  // read as an empty blob.
  const windowFull = createMemo(() => {
    const { t0, t1 } = domain();
    return isWindowFull(visible(), t0, t1);
  });

  const line = createMemo(() => linePath(points(), pw(), PH));
  const area = createMemo(() => areaPath(points(), pw(), PH));
  const stepPoints = createMemo(() => {
    const indices = new Set(stepPointIndices(points()));
    return points().filter((_, index) => indices.has(index));
  });

  const averageY = createMemo(() => {
    const value = average();
    if (value === undefined || !Number.isFinite(value) || scaleMax() <= 0) return undefined;
    const ratio = Math.min(1, Math.max(0, value / scaleMax()));
    return TOP + PH * (1 - ratio);
  });

  // Must be a memo: the scale follows the displayed window, so the labels have
  // to move with it. Reading `scaleMax()` once at setup froze the labels at
  // the initial 40 while the line and the average already used the new scale.
  const grid = createMemo(() =>
    [0, 0.5, 1].map((ratio) => ({
      ratio,
      y: TOP + PH * (1 - ratio),
      label: formatRate(scaleMax() * ratio, locale, 0),
    })),
  );

  const lastPoint = createMemo(() => points()[points().length - 1]);

  const caption = () => t(`stats.window${props.range}`);

  return (
    <>
      <style>{CSS}</style>
      <div class="stats-chart" ref={host}>
        <div class="stats-chart-head">
          <span class="stats-chart-title">{t("stats.history")}</span>
          <span class="stats-chart-spacer" />
          <div class="stats-chart-seg" role="group" aria-label={t("stats.history")}>
            <button
              type="button"
              classList={{ "is-active": props.range === "1m" }}
              onClick={() => props.onRange("1m")}
            >
              {t("stats.window1m")}
            </button>
            <button
              type="button"
              classList={{ "is-active": props.range === "3m" }}
              onClick={() => props.onRange("3m")}
            >
              {t("stats.window3m")}
            </button>
            <button
              type="button"
              classList={{ "is-active": props.range === "5m" }}
              onClick={() => props.onRange("5m")}
            >
              {t("stats.window5m")}
            </button>
          </div>
        </div>

        <svg
          class="stats-chart-svg"
          viewBox={`0 0 ${width()} ${H}`}
          role="img"
          aria-label={`${t("stats.history")}: ${caption()}`}
          preserveAspectRatio="none"
        >
          <For each={grid()}>
            {(row) => (
              <>
                <line class="stats-chart-grid" x1={LEFT} x2={width() - RIGHT} y1={row.y} y2={row.y} />
                <text class="stats-chart-axis" x={LEFT - 4} y={row.y + 3} text-anchor="end">
                  {row.label}
                </text>
              </>
            )}
          </For>

          <Show when={averageY() !== undefined}>
            <line
              class="stats-chart-average"
              x1={LEFT}
              x2={width() - RIGHT}
              y1={averageY()!}
              y2={averageY()!}
            />
          </Show>

          <g transform={`translate(${LEFT} ${TOP})`}>
            <Show when={points().length > 0}>
              <Show when={windowFull()}>
                <path class="stats-chart-area" d={area()} />
              </Show>
              <path class="stats-chart-line" d={line()} />
              <For each={stepPoints()}>
                {(point) => (
                  <circle class="stats-chart-step" cx={point.x * pw()} cy={(1 - point.y) * PH} r={2.1} />
                )}
              </For>
              <Show when={props.live && lastPoint()}>
                <circle
                  class="stats-chart-live"
                  cx={lastPoint()!.x * pw()}
                  cy={(1 - lastPoint()!.y) * PH}
                  r={2.6}
                />
              </Show>
            </Show>
          </g>

          <text class="stats-chart-axis" x={LEFT} y={H - 4} text-anchor="start">
            {formatClock(domain().t0, locale)}
          </text>
          <text class="stats-chart-axis" x={width() - RIGHT} y={H - 4} text-anchor="end">
            {t("stats.now")}
          </text>

          <Show when={averageY() !== undefined}>
            <text
              class="stats-chart-average-label"
              x={width() - RIGHT}
              y={Math.max(TOP + 8, averageY()! - 3)}
              text-anchor="end"
            >
              {t("stats.avg")} {formatRate(average(), locale)}
            </text>
          </Show>
        </svg>
      </div>
    </>
  );
}
