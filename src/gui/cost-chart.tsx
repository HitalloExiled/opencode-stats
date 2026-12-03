/**
 * Cost + projection card.
 *
 * The curve is the **key's own spend over time**, as the provider's responses
 * report it: the server keeps a sample series of `x-litellm-key-spend` per
 * gateway and the card plots it. Nothing here estimates cost — the old local
 * price estimate (`session.stats`) is gone, so the total, the curve, the
 * average and the crossing all come from the same money.
 *
 * The budget (`x-litellm-key-max-budget`) is a horizontal cutoff; when the
 * projection crosses it, the card shows the date. The card is read-only and
 * without a response it shows a short empty state.
 *
 * All the math lives in `../cost`; this file only fetches the capture, maps
 * time and cost into pixels and renders.
 */

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { usePlugin } from "@opencode/plugin/gui";

import {
  axisEnd,
  COST_AXIS_MAX_DAYS,
  costScale,
  fitCheckpoints,
  forecastTicks,
  formatCost,
  formatCostAxis,
  formatCostDate,
  formatPercent,
  gatewayCycle,
  limitCrossing,
  monotoneCurve,
  percentOf,
  percentScale,
  projectionSeries,
  rateWindow,
  sampledDailyCost,
  type PlotPoint,
} from "../cost";
import { costSettingsFor } from "./cost-settings";
import { StatsRpc, type GatewayInfo, type GatewayProvider } from "./contract";
import { useLocale, useT } from "./i18n";
import chartCss from "./chart.scss?inline";
import costCss from "./cost-chart.scss?inline";

const BASE_CSS = chartCss;
const CSS = costCss;

const W = 360;
const H = 164;
const LEFT = 44;
const RIGHT = 12;
const TOP = 10;
const BOTTOM = 26;
const PH = H - TOP - BOTTOM;
const MIN_WIDTH = LEFT + RIGHT + 24;
const DAY_MS = 86_400_000;

/** Unique ids for the per-instance gradient and hatch pattern. */
let instances = 0;

type Loaded = {
  /** Clock of the load, so the axis and the projection share one "now". */
  at: number;
  /** Providers with a captured reading, highest spend first. */
  providers: readonly GatewayProvider[];
  /** Provider the details describe. */
  id: string | null;
  /** Spend, budget and history of that provider. */
  info: GatewayInfo | null;
};

export function CostChart(props: { active: boolean }) {
  const ctx = usePlugin();
  const t = useT();
  const locale = useLocale();
  const settings = costSettingsFor(ctx);

  const [loaded, setLoaded] = createSignal<Loaded | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [reload, setReload] = createSignal(0);

  let pending: { aborted: boolean } | undefined;
  onCleanup(() => {
    if (pending) pending.aborted = true;
  });

  const now = createMemo(() => loaded()?.at ?? Date.now());

  const providers = createMemo(() => loaded()?.providers ?? []);

  const provider = createMemo(() => {
    const list = providers();
    const selected = settings.selected();
    if (selected && list.some((entry) => entry.providerID === selected)) return selected;
    return list[0]?.providerID;
  });

  /** The key's total and budget; the card draws exactly these numbers. */
  const cycle = createMemo(() => {
    const data = loaded();
    const info = data?.info;
    if (!data?.id || !info) return undefined;
    return gatewayCycle(info.spend, info.limit);
  });

  /** The key's own readings, oldest first. The curve is never an estimate. */
  const series = createMemo<{ points: { t: number; value: number }[] } | undefined>(() => {
    const readings = loaded()?.info?.series ?? [];
    if (readings.length === 0) return undefined;
    // The axis is capped 90 days back; an older point stays as the anchor of
    // the first segment instead of piling up on the left edge.
    const floor = now() - COST_AXIS_MAX_DAYS * DAY_MS;
    const found = readings.findIndex((reading) => reading.at >= floor);
    const from =
      found === -1 ? readings.length - 1 : found === 0 ? 0 : found - 1;
    const points = readings
      .slice(from)
      .map((reading) => ({ t: reading.at, value: reading.spend }));
    return { points };
  });

  const current = createMemo(() => cycle()?.spent ?? 0);

  /** Readings the card has; two of them are the minimum for a slope. */
  const readings = createMemo(() => series()?.points.length ?? 0);

  /**
   * Stretch the projection is measured over: the readings of the last 24 hours
   * (`rateWindow`), so a change of pace shows up instead of being averaged into
   * the whole history. A younger series uses what it has; a key that spent
   * nothing inside the window has no stretch at all.
   */
  const rateSpan = createMemo(() => rateWindow(series()?.points ?? [], now()));

  /**
   * Rate the key itself shows over that stretch. The stretch has a one-hour
   * floor (see `sampledDailyCost`), so a series minutes old still has a slope
   * instead of projecting zero.
   */
  const average = createMemo(() => {
    const span = rateSpan();
    return span ? sampledDailyCost(span.first, span.last) : 0;
  });

  /** A projection needs a slope: two readings inside the window. */
  const hasRate = createMemo(() => rateSpan() !== undefined);

  const limit = createMemo(() => cycle()?.limit);

  const crossing = createMemo(() =>
    limitCrossing(current(), limit(), average(), now()),
  );

  /** A positive limit is what switches the axis to percentage of the budget. */
  const budget = createMemo(() => {
    const value = limit();
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
  });

  /** First instant on the axis: the oldest reading, capped at 90 days back. */
  const startAt = createMemo(() => {
    const first = series()?.points[0]?.t ?? now();
    return Math.max(first, now() - COST_AXIS_MAX_DAYS * DAY_MS);
  });

  // The drawn future: a little past the crossing, capped at 90 days; without a
  // crossing in reach, a fixed 30-day horizon.
  const projectionEnd = createMemo(() =>
    axisEnd(current(), budget(), average(), now()),
  );

  const projected = createMemo(() =>
    hasRate()
      ? projectionSeries(
          { t: now(), value: current() },
          average(),
          projectionEnd(),
        )
      : [],
  );

  /** The crossing is only drawn when the axis reaches it. */
  const crossingVisible = createMemo(() => {
    const cross = crossing();
    return cross !== undefined && cross <= projectionEnd();
  });

  const domain = createMemo(() => ({
    t0: startAt(),
    t1: Math.max(now(), projectionEnd()),
  }));

  // One scale for both modes: percentage of the limit (the 100% line always in
  // view, like the reference chart) or USD. `at` maps a USD value into axis
  // units, so the paths and the grid share the same mapping. The history peak is
  // included: a budget reset is the only drop, and it starts a new series.
  const yAxis = createMemo(() => {
    const values = [
      ...(series()?.points ?? []).map((point) => point.value),
      ...projected().map((point) => point.value),
      current(),
    ];
    const top = values.length > 0 ? Math.max(...values) : 0;
    const cap = budget();
    if (cap !== undefined) {
      const { max, ticks } = percentScale(Math.max(percentOf(top, cap), 100));
      return { percent: true, max, ticks, at: (value: number) => percentOf(value, cap) };
    }
    const max = costScale(top);
    return { percent: false, max, ticks: [0, max / 2, max], at: (value: number) => value };
  });

  // Measure the card and redraw at that width, like the other charts: scaling a
  // fixed viewBox would scale the labels too.
  const [width, setWidth] = createSignal(W);
  const pw = createMemo(() => Math.max(1, width() - LEFT - RIGHT));
  let host: HTMLElement | undefined;
  onMount(() => {
    if (!host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next && next > 0) setWidth(Math.max(MIN_WIDTH, Math.round(next)));
    });
    observer.observe(host);
    onCleanup(() => observer.disconnect());
  });

  const xAt = (at: number): number => {
    const { t0, t1 } = domain();
    if (t1 <= t0) return LEFT;
    return LEFT + pw() * Math.min(1, Math.max(0, (at - t0) / (t1 - t0)));
  };
  const yAtAxis = (value: number): number => {
    const max = yAxis().max;
    if (!(max > 0) || !Number.isFinite(value)) return TOP + PH;
    return TOP + PH * (1 - Math.min(1, Math.max(0, value / max)));
  };
  const yAt = (value: number): number => yAtAxis(yAxis().at(value));

  const plotPoints = createMemo<PlotPoint[]>(() =>
    (series()?.points ?? []).map((point) => ({ x: xAt(point.t), y: yAt(point.value) })),
  );

  const usagePath = createMemo(() => monotoneCurve(plotPoints()));

  const usageArea = createMemo(() => {
    const points = plotPoints();
    if (points.length < 2) return "";
    const first = points[0]!;
    const last = points[points.length - 1]!;
    const bottom = (TOP + PH).toFixed(2);
    return `${usagePath()}L${last.x.toFixed(2)} ${bottom}L${first.x.toFixed(2)} ${bottom}Z`;
  });

  const projectionPath = createMemo(() => {
    const points = projected();
    return points
      .map((point, index) => `${index === 0 ? "M" : "L"}${xAt(point.t).toFixed(2)} ${yAt(point.value).toFixed(2)}`)
      .join(" ");
  });

  /** End of the forecast: dot plus label, drawn only when the limit is in view. */
  const forecastEnd = createMemo(() => {
    const points = projected();
    if (points.length === 0 || !crossingVisible()) return undefined;
    const last = points[points.length - 1]!;
    const cap = budget();
    return {
      x: xAt(last.t),
      y: yAt(last.value),
      label:
        cap !== undefined
          ? formatPercent(last.value / cap, locale)
          : formatCost(last.value, locale),
    };
  });

  const grid = createMemo(() => {
    const axis = yAxis();
    return axis.ticks.map((tick) => ({
      y: yAtAxis(tick),
      label: axis.percent ? `${tick}%` : formatCostAxis(tick, locale, axis.max),
    }));
  });

  const ticks = createMemo(() => {
    // Today first, then one checkpoint every 10 days into the forecast, and the
    // hit date last: the axis answers "when does the budget end".
    const hit = crossingVisible() ? crossing() : undefined;
    const list = forecastTicks(now(), domain().t1, hit).map((tick) => ({
      x: xAt(tick.t),
      label: formatCostDate(tick.t, locale),
      current: tick.current,
      hit: tick.hit,
    }));
    // A short axis can put two labels on the same pixels; a colliding label
    // gives way, and the hit date never does.
    return fitCheckpoints(list);
  });

  const crossed = createMemo(() => {
    const cross = crossing();
    return cross !== undefined && cross <= now();
  });

  const summary = createMemo(() => {
    const cap = budget();
    if (cap === undefined) return t("stats.costNoLimit");
    if (crossed()) return t("stats.costReached");
    if (crossing() === undefined) return t("stats.costUnreachable");
    return t("stats.costBalanceEnds", formatCostDate(crossing()!, locale, true));
  });

  const gatewayBlocked = createMemo(() => cycle() === undefined);

  const refresh = (): void => {
    setReload((value) => value + 1);
  };

  const uid = `stats-cost-${++instances}`;

  const currentLabel = createMemo(() => {
    const cap = budget();
    return cap !== undefined
      ? formatPercent(current() / cap, locale)
      : formatCost(current(), locale);
  });

  const limitMeta = createMemo(() => {
    const cap = budget();
    return cap !== undefined
      ? t("stats.costOfLimit", formatCost(current(), locale), formatCost(cap, locale))
      : t("stats.costNoLimit");
  });

  const averageLabel = createMemo(() => {
    const cap = budget();
    return cap !== undefined
      ? t("stats.costAverageLine", formatPercent(average() / cap, locale))
      : t("stats.costAverageLine", formatCost(average(), locale));
  });

  /** Pill behind the current date label; SVG has no text background. */
  const pillWidth = (label: string): number => Math.round(label.length * 4.8 + 12);

  /** Centers a date label, clamped so the first and the last never clip. */
  const tickX = (tick: { x: number; label: string }): number => {
    const half = pillWidth(tick.label) / 2;
    return Math.min(Math.max(tick.x, LEFT + half), width() - RIGHT - half);
  };

  const readGateway = async (providerID: string | null) => {
    return ctx.client.rpc(StatsRpc).gateway(
      providerID === null ? {} : { providerID },
    );
  };

  const load = async (): Promise<void> => {
    if (pending) pending.aborted = true;
    const token = { aborted: false };
    pending = token;
    setLoading(true);
    setError(null);
    try {
      // One call: the providers seen by the capture plus the details of the
      // selected one (the server falls back to the highest spender).
      const view = await readGateway(settings.selected());
      if (token.aborted) return;
      setLoaded({
        at: Date.now(),
        providers: view.providers ?? [],
        id: view.providerID ?? null,
        info: view.info ?? null,
      });
    } catch (cause) {
      if (token.aborted) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (pending === token) {
        pending = undefined;
        setLoading(false);
      }
    }
  };

  // A different provider changes what the server describes, so it reloads.
  const baseKey = createMemo(() =>
    [
      props.active ? "1" : "0",
      settings.selected() ?? "",
      reload(),
    ].join("|"),
  );

  createEffect(
    on(baseKey, () => {
      if (!props.active) {
        if (pending) pending.aborted = true;
        return;
      }
      void load();
    }),
  );

  // New readings arrive with every response; a periodic reload keeps the card
  // current while the panel stays open.
  let timer: ReturnType<typeof setInterval> | undefined;
  createEffect(
    on(
      () => props.active,
      (active) => {
        if (timer) {
          clearInterval(timer);
          timer = undefined;
        }
        if (!active) return;
        timer = setInterval(() => setReload((value) => value + 1), 60_000);
      },
    ),
  );
  onCleanup(() => {
    if (timer) clearInterval(timer);
  });

  const retry = (): void => {
    setReload((value) => value + 1);
  };

  return (
    <>
      <style>{BASE_CSS}</style>
      <style>{CSS}</style>
      <section class="stats-card" ref={host}>
        <div class="stats-card-head">
          <h3 title={t("stats.costHint")}>{t("stats.costTitle")}</h3>
          <span class="stats-spacer" />
          <Show when={providers().length > 0}>
            <select
              class="stats-cost-select"
              aria-label={t("stats.costProvider")}
              value={provider() ?? ""}
              onChange={(event) => settings.select(event.currentTarget.value || null)}
            >
              <For each={providers()}>
                {(entry) => (
                  <option value={entry.providerID}>
                    {entry.providerID} · {formatCost(entry.spend, locale)}
                  </option>
                )}
              </For>
            </select>
          </Show>
          <ctx.ui.Tooltip value={t("stats.refresh")}>
            <ctx.ui.IconButton
              icon="refresh"
              label={t("stats.refresh")}
              variant="ghost-muted"
              size="small"
              onClick={retry}
            />
          </ctx.ui.Tooltip>
        </div>

        <Show when={error()}>
          <div class="stats-banner is-error">
            <span>{t("stats.costError")}: {error()}</span>
            <span class="stats-spacer" />
            <ctx.ui.Button size="small" variant="contrast" onClick={retry}>
              {t("stats.costRetry")}
            </ctx.ui.Button>
          </div>
        </Show>

        <Show when={loading() && !loaded()}>
          <div class="stats-banner">
            <span class="stats-spinner" />
            <span>{t("stats.costLoading")}</span>
          </div>
        </Show>

        <Show when={loaded() && gatewayBlocked()}>
          <div class="stats-note">
            <span>{t("stats.costGatewayEmpty")}</span>
          </div>
        </Show>

        <Show when={provider() && !gatewayBlocked()}>
          <div class="stats-cost-kpi">
            <span class="stats-cost-kpi-key">{t("stats.costCurrent")}</span>
            <b class="stats-cost-kpi-value" classList={{ "is-warn": crossed() }}>
              {currentLabel()}
            </b>
            <span class="stats-cost-kpi-meta">{limitMeta()}</span>
            <span class="stats-spacer" />
            <span class="stats-cost-kpi-status" classList={{ "is-warn": crossed() }}>
              {summary()}
            </span>
          </div>

          <div class="stats-chart stats-cost-chart">
            <svg
              class="stats-chart-svg stats-cost-svg"
              viewBox={`0 0 ${width()} ${H}`}
              role="img"
              aria-label={`${t("stats.costTitle")}: ${summary()}`}
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id={`${uid}-area`} x1="0" y1="0" x2="0" y2="1">
                  <stop class="stats-cost-area-stop" offset="0%" stop-opacity="0.24" />
                  <stop class="stats-cost-area-stop" offset="100%" stop-opacity="0" />
                </linearGradient>
                <pattern
                  id={`${uid}-hatch`}
                  width="7"
                  height="7"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <line class="stats-cost-hatch-line" x1="0" y1="0" x2="0" y2="7" />
                </pattern>
              </defs>

              <For each={grid()}>
                {(row) => (
                  <>
                    <line
                      class="stats-chart-grid"
                      x1={LEFT}
                      x2={width() - RIGHT}
                      y1={row.y}
                      y2={row.y}
                    />
                    <text
                      class="stats-chart-axis"
                      x={LEFT - 5}
                      y={row.y + 3}
                      text-anchor="end"
                    >
                      {row.label}
                    </text>
                  </>
                )}
              </For>

              {/* Date checkpoints: a faint guide ties each labelled date to the
                  plot, so the axis reads as a timeline. Today and the hit date
                  already have their own vertical lines. */}
              <For each={ticks()}>
                {(tick) => (
                  <Show when={!tick.current && !tick.hit}>
                    <line
                      class="stats-cost-checkpoint"
                      x1={tick.x}
                      x2={tick.x}
                      y1={TOP}
                      y2={TOP + PH}
                    />
                  </Show>
                )}
              </For>

              <Show when={projected().length > 0}>
                <rect
                  class="stats-cost-hatch"
                  x={xAt(now())}
                  y={TOP}
                  width={Math.max(0, width() - RIGHT - xAt(now()))}
                  height={PH}
                  fill={`url(#${uid}-hatch)`}
                />
              </Show>

              <Show when={budget()}>
                {(cap) => (
                  <>
                    <line
                      class="stats-cost-cutoff"
                      x1={LEFT}
                      x2={width() - RIGHT}
                      y1={yAt(cap())}
                      y2={yAt(cap())}
                    />
                    <Show when={!yAxis().percent}>
                      <text
                        class="stats-cost-cutoff-label"
                        x={width() - RIGHT}
                        y={Math.max(TOP + 8, yAt(cap()) - 3)}
                        text-anchor="end"
                      >
                        {t("stats.costLimit")} {formatCostAxis(cap(), locale, yAxis().max)}
                      </text>
                    </Show>
                  </>
                )}
              </Show>

              <Show when={usagePath().length > 0}>
                <path class="stats-cost-area" d={usageArea()} fill={`url(#${uid}-area)`} />
                <path class="stats-cost-line" d={usagePath()} />
              </Show>

              <Show when={projectionPath().length > 0}>
                <path class="stats-cost-projection" d={projectionPath()} />
              </Show>

              <Show when={forecastEnd()}>
                {(end) => (
                  <>
                    <circle
                      class="stats-cost-end-dot"
                      cx={end().x}
                      cy={end().y}
                      r={2.6}
                    />
                    <text
                      class="stats-cost-end-label"
                      x={Math.min(end().x, width() - RIGHT)}
                      y={Math.max(TOP + 8, end().y - 6)}
                      text-anchor="end"
                    >
                      {end().label}
                    </text>
                  </>
                )}
              </Show>

              <line
                class="stats-cost-now"
                x1={xAt(now())}
                x2={xAt(now())}
                y1={TOP}
                y2={TOP + PH}
              />

              <Show when={crossingVisible()}>
                <line
                  class="stats-cost-crossing"
                  x1={xAt(crossing()!)}
                  x2={xAt(crossing()!)}
                  y1={TOP}
                  y2={TOP + PH}
                />
                <circle
                  class="stats-cost-crossing-dot"
                  cx={xAt(crossing()!)}
                  cy={yAt(crossed() ? current() : budget() ?? 0)}
                  r={2.6}
                />
              </Show>

              <rect
                class="stats-cost-axis-band"
                x={LEFT}
                y={H - 22}
                width={Math.max(0, width() - LEFT - RIGHT)}
                height={18}
                rx={5}
              />

              <For each={ticks()}>
                {(tick) => (
                  <g>
                    <Show when={tick.current || tick.hit}>
                      <rect
                        class="stats-cost-tick-pill"
                        classList={{ "is-hit": tick.hit }}
                        x={tickX(tick) - pillWidth(tick.label) / 2}
                        y={H - 20}
                        width={pillWidth(tick.label)}
                        height={16}
                        rx={4}
                      />
                    </Show>
                    <text
                      class="stats-chart-axis stats-cost-tick"
                      classList={{
                        "is-current": tick.current && !tick.hit,
                        "is-hit": tick.hit,
                      }}
                      x={tickX(tick)}
                      y={H - 8}
                      text-anchor="middle"
                    >
                      {tick.label}
                    </text>
                  </g>
                )}
              </For>
            </svg>
          </div>

          <div class="stats-cost-footer">
            <span
              class="stats-cost-average"
              title={hasRate() ? t("stats.costAverageHint") : undefined}
            >
              {hasRate()
                ? averageLabel()
                : readings() >= 2
                  ? t("stats.costAverageIdle")
                  : t("stats.costWaiting")}
            </span>
            <span class="stats-spacer" />
            <div class="stats-cost-legend">
              <span class="stats-cost-legend-item">
                <i class="stats-cost-swatch is-usage" />
                {t("stats.costLegendUsage")}
              </span>
              <Show when={projected().length > 0}>
                <span class="stats-cost-legend-item">
                  <i class="stats-cost-swatch is-forecast" />
                  {t("stats.costLegendForecast")}
                </span>
              </Show>
              <Show when={budget() !== undefined}>
                <span class="stats-cost-legend-item">
                  <i class="stats-cost-swatch is-limit" />
                  {t("stats.costLegendLimit")}
                </span>
              </Show>
            </div>
          </div>

          <div class="stats-note">
            <span>{t("stats.costNote")}</span>
          </div>
        </Show>
      </section>
    </>
  );
}