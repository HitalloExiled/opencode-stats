/**
 * Cost projection math.
 *
 * The chart plots the key's own spend readings (`x-litellm-key-spend`) as a
 * cumulative curve, then continues from the last one with a straight projection
 * whose slope is the average daily cost the readings show. A horizontal limit
 * line is optional; when the projection crosses it, the caller marks the date.
 *
 * Everything here is pure so the series, the crossing and the scale can be
 * tested without a browser. Dates are formatted in local time.
 */

const DAY_MS = 86_400_000;

/** Ceiling for the projection, in days, before the limit counts as unreachable. */
export const COST_PROJECTION_MAX_DAYS = 365;

/** A point of the cumulative (or projected) series. */
export type CostPoint = {
  /** Epoch milliseconds. */
  t: number;
  /** Cumulative cost in USD. */
  value: number;
};

/**
 * The cycle as the gateway reports it: the key's total spend and, when the key
 * has one, its budget. There is no manual baseline — the card never subtracts
 * anything, it draws the key's own numbers.
 */
export type GatewayCycle = {
  /** Total spend of the key, in USD. */
  spent: number;
  /** The key's budget, in USD; `undefined` when it has no limit. */
  limit: number | undefined;
};

/**
 * Reads the cycle out of a gateway answer. `budget` is the key's `max_budget`
 * (null/0 = no limit). Returns `undefined` when the spend is not usable.
 */
export function gatewayCycle(
  spend: number | undefined,
  budget: number | null | undefined,
): GatewayCycle | undefined {
  if (spend === undefined || !Number.isFinite(spend) || spend < 0) return undefined;
  const cap =
    budget !== undefined && budget !== null && Number.isFinite(budget) && budget > 0
      ? budget
      : undefined;
  return { spent: spend, limit: cap };
}

/** Spend per day over the stretch it was measured. */
export function averageDailyCost(total: number, days: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(days) || days <= 0) return 0;
  return total / days;
}

/** Shortest stretch the measured rate is projected from: one hour. */
export const COST_RATE_MIN_DAYS = 1 / 24;

/** Width of the window the projection rate is measured over: one day. */
export const COST_RATE_WINDOW_MS = 24 * 3_600_000;

/**
 * The stretch the projection rate is measured over: the readings of the last
 * `windowMs`, anchored on the last reading at or before that edge (so the
 * delta covers the window instead of starting mid-way). A series younger than
 * the window anchors on its own first reading.
 *
 * `undefined` when there is no stretch to measure — fewer than two distinct
 * instants, e.g. the whole series is older than the window (an idle key).
 * Idle time inside the window is part of the stretch on purpose: it spends
 * nothing, which is exactly what "when does the balance run out" needs.
 */
export function rateWindow(
  points: readonly CostPoint[],
  now: number,
  windowMs: number = COST_RATE_WINDOW_MS,
): { first: CostPoint; last: CostPoint } | undefined {
  const last = points[points.length - 1];
  if (!last || !Number.isFinite(now) || !Number.isFinite(windowMs)) return undefined;
  const edge = now - Math.max(0, windowMs);
  let anchor = points[0]!;
  for (const point of points) {
    if (point.t > edge) break;
    anchor = point;
  }
  if (anchor.t >= last.t) return undefined;
  return { first: anchor, last };
}

/**
 * Daily rate the readings show: the spend they gained over the stretch they
 * cover. The stretch is floored at an hour, so two responses a few seconds
 * apart do not project a whole day from one burst — without the floor a series
 * just born projects a rate close to zero and the forecast looks flat.
 */
export function sampledDailyCost(
  first: { t: number; value: number },
  last: { t: number; value: number },
): number {
  const span = (last.t - first.t) / DAY_MS;
  if (!Number.isFinite(span) || span < 0) return 0;
  return averageDailyCost(
    last.value - first.value,
    Math.max(COST_RATE_MIN_DAYS, span),
  );
}

/** Straight projection from `from` to `until` with a constant daily slope. */
export function projectionSeries(
  from: { t: number; value: number },
  perDay: number,
  until: number,
): CostPoint[] {
  if (!Number.isFinite(perDay) || perDay <= 0) return [];
  if (!Number.isFinite(until) || until <= from.t) return [];
  const days = (until - from.t) / DAY_MS;
  return [
    { t: from.t, value: from.value },
    { t: until, value: from.value + perDay * days },
  ];
}

/**
 * When the projection reaches `limit`, from the current cumulative `current`.
 * `now` means it is already reached; `undefined` means there is no limit, the
 * slope is zero or the crossing is beyond `maxDays`.
 */
export function limitCrossing(
  current: number,
  limit: number | undefined,
  perDay: number,
  now: number,
  maxDays: number = COST_PROJECTION_MAX_DAYS,
): number | undefined {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return undefined;
  if (!Number.isFinite(current)) return undefined;
  if (limit <= current) return now;
  if (!Number.isFinite(perDay) || perDay <= 0) return undefined;
  const days = (limit - current) / perDay;
  if (!Number.isFinite(days) || days > maxDays) return undefined;
  return now + days * DAY_MS;
}

/** Round step for the y axis, in USD. */
const COST_STEPS = [
  0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1_000, 2_000,
  2_500, 5_000, 10_000, 20_000, 50_000, 100_000,
];

/**
 * Stable, round maximum for the cost axis. Follows the series on screen, so it
 * may shrink when the window or the provider changes.
 */
export function costScale(max: number): number {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : COST_STEPS[0]!;
  const found = COST_STEPS.find((step) => step >= target);
  if (found !== undefined) return found;
  return Math.ceil(target / 100_000) * 100_000;
}

/** Formats a USD amount for the locale; `undefined` becomes an em dash. */
export function formatCost(value: number | undefined, locale: string, digits = 2): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

/** Decimal places that keep the axis labels readable at the given scale. */
export function costAxisDigits(scale: number): number {
  if (!Number.isFinite(scale) || scale < 1) return 2;
  if (scale < 100) return 1;
  return 0;
}

/** Axis label for a cost value, with the precision the scale needs. */
export function formatCostAxis(value: number, locale: string, scale: number): string {
  return formatCost(value, locale, costAxisDigits(scale));
}

/** Short local date (day + month) for the crossing label; add the year when it matters. */
export function formatCostDate(t: number, locale: string, withYear = false): string {
  if (!Number.isFinite(t)) return "—";
  return new Intl.DateTimeFormat(
    locale,
    withYear ? { day: "2-digit", month: "short", year: "numeric" } : { day: "2-digit", month: "short" },
  ).format(new Date(t));
}

/** Axis step of the percentage mode, in points. */
const PERCENT_STEP = 50;

/** Minimum top of the percentage axis, so the 100% limit line has headroom. */
const PERCENT_MIN_MAX = 150;

/** Cost as a percentage of `limit`; zero when the limit is not usable. */
export function percentOf(value: number, limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return 0;
  if (!Number.isFinite(value)) return 0;
  return (value / limit) * 100;
}

/**
 * Round top and gridlines for the percentage axis: multiples of 50 with a 150%
 * minimum, mirroring the reference chart (0/50/100/150).
 */
export function percentScale(max: number): { max: number; ticks: number[] } {
  const target =
    Number.isFinite(max) && max > 0 ? Math.max(max, PERCENT_MIN_MAX) : PERCENT_MIN_MAX;
  const top = Math.ceil(target / PERCENT_STEP) * PERCENT_STEP;
  const ticks: number[] = [];
  for (let tick = 0; tick <= top; tick += PERCENT_STEP) ticks.push(tick);
  return { max: top, ticks };
}

/** One date label on the x axis. */
export type CostTick = {
  /** Epoch milliseconds. */
  t: number;
  /** Today, the first checkpoint. */
  current: boolean;
  /** The date the forecast reaches the limit. */
  hit: boolean;
};

/** Days between the forecast checkpoints. */
export const COST_TICK_DAYS = 10;

/** A date checkpoint already mapped into plot pixels. */
export type CostCheckpoint = {
  /** Pixel position on the x axis. */
  x: number;
  /** Label shown in the axis strip. */
  label: string;
  /** Today, the first checkpoint. */
  current: boolean;
  /** The date the forecast reaches the limit. */
  hit: boolean;
};

/**
 * Drops checkpoints that would collide at the current width. The hit date wins
 * over today and both win over an earlier checkpoint, so the date the budget
 * ends is never the one that disappears.
 */
export function fitCheckpoints(
  list: readonly CostCheckpoint[],
  minGap = 26,
): CostCheckpoint[] {
  const rank = (tick: CostCheckpoint): number => (tick.hit ? 2 : tick.current ? 1 : 0);
  const kept: CostCheckpoint[] = [];
  for (const tick of list) {
    const previous = kept[kept.length - 1];
    if (previous && Math.abs(tick.x - previous.x) < minGap) {
      if (rank(tick) > rank(previous)) kept[kept.length - 1] = tick;
      continue;
    }
    kept.push(tick);
  }
  return kept;
}

/**
 * Date labels for the axis: today first, then one every `stepDays` into the
 * forecast, and the date the budget ends last. Checkpoints that would sit on or
 * past the hit are dropped so the hit is the closing label; the chart then
 * drops any that would collide at the current width.
 */
export function forecastTicks(
  now: number,
  end: number,
  hit?: number,
  stepDays: number = COST_TICK_DAYS,
): CostTick[] {
  if (!Number.isFinite(now)) return [];
  const reached = hit !== undefined && Number.isFinite(hit) && hit <= now;
  const ticks: CostTick[] = [{ t: now, current: true, hit: reached }];
  if (reached) return ticks;

  const step = Math.max(1, stepDays) * DAY_MS;
  const stop =
    hit !== undefined && Number.isFinite(hit)
      ? hit
      : Number.isFinite(end) && end > now
        ? end
        : now;
  for (let t = now + step; t <= stop; t += step) {
    if (hit !== undefined && t >= hit) break;
    ticks.push({ t, current: false, hit: false });
  }
  if (hit !== undefined && Number.isFinite(hit) && hit > now) {
    ticks.push({ t: hit, current: false, hit: true });
  }
  return ticks;
}

/** A point already mapped into plot space. */
export type PlotPoint = { x: number; y: number };

const scaled = (value: number): string => (Number.isFinite(value) ? value.toFixed(2) : "0");

/**
 * Monotone cubic (Fritsch–Carlson) path through the points: it touches every
 * point, keeps the direction of the data and never overshoots, so the smoothed
 * line cannot suggest spending between two days that did not happen. Zero-width
 * segments (a cycle that started minutes ago) degrade to a straight jump.
 */
export function monotoneCurve(points: readonly PlotPoint[]): string {
  const count = points.length;
  const first = points[0];
  if (!first) return "";
  if (count === 1) return `M${scaled(first.x)} ${scaled(first.y)}`;
  if (count === 2) {
    const last = points[1]!;
    return `M${scaled(first.x)} ${scaled(first.y)}L${scaled(last.x)} ${scaled(last.y)}`;
  }

  const widths: number[] = [];
  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index++) {
    const left = points[index]!;
    const right = points[index + 1]!;
    const width = right.x - left.x;
    widths.push(width);
    slopes.push(width > 0 ? (right.y - left.y) / width : 0);
  }

  const tangent: number[] = new Array(count);
  tangent[0] = slopes[0]!;
  tangent[count - 1] = slopes[count - 2]!;
  for (let index = 1; index < count - 1; index++) {
    const before = slopes[index - 1]!;
    const after = slopes[index]!;
    tangent[index] = before * after <= 0 ? 0 : (before + after) / 2;
  }
  // Fritsch–Carlson: shrink the tangents that would overshoot the segment.
  for (let index = 0; index < count - 1; index++) {
    const delta = slopes[index]!;
    if (delta === 0) {
      tangent[index] = 0;
      tangent[index + 1] = 0;
      continue;
    }
    const left = tangent[index]! / delta;
    const right = tangent[index + 1]! / delta;
    const magnitude = left * left + right * right;
    if (magnitude > 9) {
      const shrink = 3 / Math.sqrt(magnitude);
      tangent[index] = shrink * left * delta;
      tangent[index + 1] = shrink * right * delta;
    }
  }

  let path = `M${scaled(first.x)} ${scaled(first.y)}`;
  for (let index = 0; index < count - 1; index++) {
    const width = widths[index]!;
    if (!(width > 0)) continue;
    const left = points[index]!;
    const right = points[index + 1]!;
    const third = width / 3;
    path += `C${scaled(left.x + third)} ${scaled(left.y + tangent[index]! * third)}`;
    path += ` ${scaled(right.x - third)} ${scaled(right.y - tangent[index + 1]! * third)}`;
    path += ` ${scaled(right.x)} ${scaled(right.y)}`;
  }
  return path;
}

/** Locale-aware percentage from a ratio (0.035 → "3,5%"). */
export function formatPercent(ratio: number, locale: string): string {
  if (!Number.isFinite(ratio)) return "—";
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(ratio);
}

/** Furthest the axis may reach past the crossing, in days. */
export const COST_AXIS_MAX_DAYS = 90;

/** Stretch drawn past today when no crossing is in reach, in days. */
export const COST_FUTURE_DAYS = 30;

/** Padding drawn past the crossing, so the line visibly passes the limit. */
const COST_CROSS_PAD_DAYS = 3;

/**
 * End of the drawn axis: a little past the limit crossing, capped at 90 days
 * from now. Without a crossing in reach — no limit, no spending, or a date too
 * far away — it falls back to a fixed 30-day future, so the forecast never
 * stretches the axis to a year.
 */
export function axisEnd(
  current: number,
  limit: number | undefined,
  average: number,
  now: number,
): number {
  const fallback = now + COST_FUTURE_DAYS * DAY_MS;
  const cross = limitCrossing(current, limit, average, now, COST_AXIS_MAX_DAYS);
  if (cross === undefined) return fallback;
  return Math.min(
    cross + COST_CROSS_PAD_DAYS * DAY_MS,
    now + COST_AXIS_MAX_DAYS * DAY_MS,
  );
}
