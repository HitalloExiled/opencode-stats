/**
 * Rate history helpers: a bounded sample buffer for the live turn, the session
 * series derived from the transcript, and the geometry used by the SVG chart.
 *
 * Everything here is pure so the buffer, scale and paths can be tested without
 * a browser.
 */

import type {
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client";

import { isAssistant, stepMetrics } from "./metrics.js";

export type RateSample = {
  /** Epoch milliseconds. */
  t: number;
  /** Tokens per second. */
  value: number;
  /** Live estimates are drawn as a line; exact step points get a dot. */
  kind: "live" | "step";
  stepID?: string | undefined;
};

export type RingBuffer = {
  push(sample: RateSample): void;
  clear(): void;
  values(): RateSample[];
  readonly size: number;
  readonly capacity: number;
};

export function createRingBuffer(capacity = 300): RingBuffer {
  const max = Math.max(1, Math.floor(capacity));
  let samples: RateSample[] = [];
  return {
    push(sample) {
      if (!Number.isFinite(sample.value) || !Number.isFinite(sample.t)) return;
      samples.push(sample);
      if (samples.length > max) samples = samples.slice(samples.length - max);
    },
    clear() {
      samples = [];
    },
    values() {
      return [...samples];
    },
    get size() {
      return samples.length;
    },
    get capacity() {
      return max;
    },
  };
}

/** Exact rate points for every completed step in the transcript. */
export function stepSamples(messages: readonly SessionMessageInfo[]): RateSample[] {
  return messages
    .filter(isAssistant)
    .flatMap((message) => {
      const step = stepMetrics(message);
      if (step.rate === undefined || message.time.streamed === undefined) return [];
      return [
        {
          t: message.time.streamed,
          value: step.rate,
          kind: "step" as const,
          stepID: String(message.id),
        },
      ];
    })
    .sort((a, b) => a.t - b.t);
}

export function averageValue(samples: readonly SeriesSample[]): number | undefined {
  const values = samples.map((sample) => sample.value).filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return undefined;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function maxValue(samples: readonly SeriesSample[]): number | undefined {
  const values = samples.map((sample) => sample.value).filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return undefined;
  return Math.max(...values);
}

export function lastValue(samples: readonly SeriesSample[]): number | undefined {
  for (let index = samples.length - 1; index >= 0; index--) {
    const sample = samples[index];
    if (sample && Number.isFinite(sample.value)) return sample.value;
  }
  return undefined;
}

/** Tolerance, in milliseconds, for a visible sample to count as covering an edge of the window. */
export const WINDOW_FULL_EDGE_MS = 2_000;

/**
 * Whether the visible samples cover the whole window: at least three points,
 * the first within `edgeMs` of the left edge and the last within `edgeMs` of
 * the right edge. The tolerance absorbs the sampler tick, so the fill only
 * appears once the data really reaches both borders of the fixed window.
 */
export function isWindowFull(
  samples: readonly SeriesSample[],
  t0: number,
  t1: number,
  edgeMs = WINDOW_FULL_EDGE_MS,
): boolean {
  if (samples.length < 3) return false;
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  return first.t <= t0 + edgeMs && last.t >= t1 - edgeMs;
}

/**
 * A gap longer than this between two consecutive samples is idle time: the
 * sampler ticks every 333 ms, so two ticks without a sample mean the session
 * was idle (or unread) — typically the pause between two turns.
 */
export const IDLE_GAP_MS = 2_000;

/**
 * Fills the idle gaps of a time-sorted series with a flat zero baseline: after
 * a gap > `gapMs` the line drops to zero at the previous sample's time and
 * stays there until the next one, instead of ramping diagonally between two
 * distant points. The buffer spans turns, so the gap between the last sample
 * of one turn and the first of the next is exactly this case. Zeros are
 * excluded from the average and the max by their `value > 0` filters.
 */
export function fillIdleGaps(samples: readonly RateSample[], gapMs = IDLE_GAP_MS): RateSample[] {
  if (samples.length < 2) return [...samples];
  const filled: RateSample[] = [];
  for (let index = 0; index < samples.length; index++) {
    const current = samples[index]!;
    if (index > 0) {
      const prev = samples[index - 1]!;
      if (current.t - prev.t > gapMs) {
        filled.push({ t: prev.t, value: 0, kind: "live" });
        filled.push({ t: current.t, value: 0, kind: "live" });
      }
    }
    filled.push(current);
  }
  return filled;
}

/**
 * Chooses a stable, round maximum for the gauge. The scale only grows during a
 * session, so the arc does not jump every second.
 */
const RATE_STEPS = [10, 20, 30, 40, 60, 80, 100, 120, 160, 200, 240, 320, 400, 600, 800, 1000];

export function niceScale(max: number, floor = 40): number {
  const target = Math.max(floor, (Number.isFinite(max) ? max : floor) * 1.15);
  const found = RATE_STEPS.find((step) => step >= target);
  if (found !== undefined) return found;
  return Math.ceil(target / 200) * 200;
}

/**
 * Round maximum for the chart's y axis. Unlike the gauge, the chart follows the
 * window on screen, so the axis may shrink when the window changes. The small
 * headroom keeps the peak just below the top edge; the half tick stays round.
 */
export function chartScale(max: number): number {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : RATE_STEPS[0]!;
  const found = RATE_STEPS.find((step) => step >= target);
  if (found !== undefined) return found;
  return Math.ceil(target / 200) * 200;
}

/** Anything the chart geometry can plot: a time and a magnitude. */
export type SeriesSample = {
  t: number;
  value: number;
};

export type NormalizedPoint<T extends SeriesSample = RateSample> = {
  x: number;
  y: number;
  sample: T;
};

/** Maps samples to 0..1 coordinates; y=0 is zero and y=1 is scaleMax. */
export function normalizeSeries<T extends SeriesSample>(
  samples: readonly T[],
  t0: number,
  t1: number,
  scaleMax: number,
): NormalizedPoint<T>[] {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 || scaleMax <= 0) return [];
  return samples
    .filter((sample) => sample.t >= t0 && sample.t <= t1 && Number.isFinite(sample.value))
    .sort((a, b) => a.t - b.t)
    .map((sample) => ({
      x: Math.min(1, Math.max(0, (sample.t - t0) / (t1 - t0))),
      y: Math.min(1, Math.max(0, sample.value / scaleMax)),
      sample,
    }));
}

/**
 * Maps samples to 0..1 coordinates by position instead of time: x is the
 * sample's index over the count of samples minus one (single sample pins to
 * x=0), y is the usual value/scaleMax. Used by the context chart, whose x
 * axis is "request number", not a time span.
 */
export function normalizeByIndex<T extends SeriesSample>(
  samples: readonly T[],
  scaleMax: number,
): NormalizedPoint<T>[] {
  if (samples.length === 0 || scaleMax <= 0) return [];
  const last = samples.length - 1;
  return samples.map((sample, index) => ({
    x: last > 0 ? index / last : 0,
    y: Number.isFinite(sample.value) ? Math.min(1, Math.max(0, sample.value / scaleMax)) : 0,
    sample,
  }));
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** SVG path in the given plot size; x grows right, y grows down. */
export function linePath(
  points: readonly NormalizedPoint<SeriesSample>[],
  width: number,
  height: number,
): string {
  if (points.length === 0) return "";
  return points
    .map((point, index) => {
      const x = round(point.x * width);
      const y = round((1 - point.y) * height);
      return `${index === 0 ? "M" : "L"}${x} ${y}`;
    })
    .join(" ");
}

/** Closes the line along the bottom edge for the area fill. */
export function areaPath(
  points: readonly NormalizedPoint<SeriesSample>[],
  width: number,
  height: number,
): string {
  if (points.length === 0) return "";
  const line = linePath(points, width, height);
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return `${line} L${round(last.x * width)} ${round(height)} L${round(first.x * width)} ${round(height)} Z`;
}

/** Smooths nothing; returns the indices of exact step points for dots. */
export function stepPointIndices(points: readonly NormalizedPoint[]): number[] {
  return points.flatMap((point, index) => (point.sample.kind === "step" ? [index] : []));
}

/* ------------------------------------------------------------------ */
/* Context growth                                                      */
/* ------------------------------------------------------------------ */

/** One request's prompt size: uncached input plus the cached prefix. */
export type ContextSample = {
  /** Epoch milliseconds of the request. */
  t: number;
  /** Prompt tokens: input + cache read + cache write. */
  value: number;
  messageID: string;
};

export type CompactionReason = "auto" | "manual";

export type CompactionCheckpoint = {
  id: string;
  /** Epoch milliseconds, when the compaction was recorded. */
  t: number;
  reason: CompactionReason;
  /** Prompt size of the last request before the compaction. */
  before?: number | undefined;
  /** Prompt size of the first request after the compaction. */
  after?: number | undefined;
};

/**
 * Prompt tokens of one request. Providers report the uncached input and the
 * cached prefix separately; both are sent to the model, so both count. This is
 * the same convention the context composition card uses.
 */
export function promptTokens(message: SessionMessageAssistant): number {
  const tokens = message.tokens;
  if (!tokens) return 0;
  return tokens.input + tokens.cache.read + tokens.cache.write;
}

/**
 * Context tokens of one request, matching the OpenCode native counter: the
 * prompt actually sent plus the response this request produced (output and
 * reasoning), which is what the next request will carry. The native `context()`
 * is `input + cache_read + cache_write + output + reasoning`, so the growth
 * chart plots this and the header value lines up with the native readout.
 */
export function contextTokens(message: SessionMessageAssistant): number {
  const tokens = message.tokens;
  if (!tokens) return 0;
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

/** One point per completed request, in timeline order. */
export function contextSamples(messages: readonly SessionMessageInfo[]): ContextSample[] {
  const samples: ContextSample[] = [];
  for (const message of messages) {
    if (!isAssistant(message) || message.tokens === undefined) continue;
    const value = contextTokens(message);
    if (
      !Number.isFinite(message.time.created) ||
      !Number.isFinite(value) ||
      value <= 0
    ) {
      continue;
    }
    samples.push({ t: message.time.created, value, messageID: String(message.id) });
  }
  return samples.sort((a, b) => a.t - b.t || a.messageID.localeCompare(b.messageID));
}

/**
 * Visual checkpoints for completed compactions. Only `completed` counts: a
 * running compaction may still fail and a failed one never reset the context.
 * `before`/`after` let the marker describe the drop.
 */
export function compactionCheckpoints(
  messages: readonly SessionMessageInfo[],
  samples: readonly ContextSample[] = contextSamples(messages),
): CompactionCheckpoint[] {
  const ordered = [...samples].sort(
    (a, b) => a.t - b.t || a.messageID.localeCompare(b.messageID),
  );
  const checkpoints: CompactionCheckpoint[] = [];
  for (const message of messages) {
    if (message.type !== "compaction" || message.status !== "completed") continue;
    if (!Number.isFinite(message.time.created)) continue;
    const at = message.time.created;
    let before: number | undefined;
    let after: number | undefined;
    for (const sample of ordered) {
      if (sample.t < at) before = sample.value;
      else if (sample.t > at) {
        after = sample.value;
        break;
      }
    }
    checkpoints.push({
      id: String(message.id),
      t: at,
      reason: message.reason,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    });
  }
  return checkpoints.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
}

/**
 * Sum of every request's prompt in the timeline. Compactions reset the series
 * but not this total: it is how much context the model was sent overall.
 */
export function accumulatedTokens(samples: readonly ContextSample[]): number {
  let total = 0;
  for (const sample of samples) {
    if (Number.isFinite(sample.value) && sample.value > 0) total += sample.value;
  }
  return total;
}

/** Sliding window label of the rate chart; each spans its `WINDOW_MINUTES`. */
export type ChartRange = "1m" | "3m" | "5m";

/**
 * Default number of requests the context chart's sliding window shows,
 * selectable from `CONTEXT_WINDOW_SIZES`.
 */
export const CONTEXT_WINDOW_DEFAULT = 300;

/** Window sizes offered by the chart's selector, in requests. */
export const CONTEXT_WINDOW_SIZES = [100, 300, 500] as const;

/**
 * Keeps only the most recent `count` samples (by position, not by a time or
 * token cutoff) — the x axis plots one tick per request, so the window is a
 * request count, not a token sum. A session shorter than `count` keeps every
 * sample it has; `count <= 0` or a non-finite count yields an empty window.
 */
export function requestWindow(
  samples: readonly ContextSample[],
  count: number = CONTEXT_WINDOW_DEFAULT,
): ContextSample[] {
  if (samples.length === 0) return [];
  if (!Number.isFinite(count) || count <= 0) return [];
  if (count >= samples.length) return [...samples];
  return samples.slice(samples.length - count);
}

/**
 * Keeps only the checkpoints that fall within the time span of the windowed
 * samples. A checkpoint older than the window is still real (it happened),
 * but nothing around it is drawn anymore, so showing it would be confusing;
 * `before`/`after` on the ones that remain still come from the full series.
 */
export function requestWindowCheckpoints(
  checkpoints: readonly CompactionCheckpoint[],
  windowed: readonly ContextSample[],
): CompactionCheckpoint[] {
  if (windowed.length === 0) return [];
  const t0 = windowed[0]!.t;
  const t1 = windowed[windowed.length - 1]!.t;
  return checkpoints.filter((checkpoint) => checkpoint.t >= t0 && checkpoint.t <= t1);
}

/**
 * Places each checkpoint between the two requests it falls between in the
 * windowed series, as a fractional index (e.g. 2.5 = halfway between the
 * 3rd and 4th request, 0-based). Used to draw checkpoints on an x axis that
 * plots request index instead of time. A checkpoint newer than the last
 * windowed request clamps to the last index (it just happened); checkpoints
 * are expected to already be inside the window's time span (see
 * `requestWindowCheckpoints`), so there is nothing older than the first
 * sample to clamp on the low end.
 */
export function checkpointIndex(
  checkpoint: CompactionCheckpoint,
  windowed: readonly ContextSample[],
): number {
  const last = windowed.length - 1;
  if (last < 0) return 0;
  for (let index = 0; index <= last; index++) {
    const sample = windowed[index]!;
    if (checkpoint.t <= sample.t) {
      if (index === 0) return 0;
      const previous = windowed[index - 1]!;
      const span = sample.t - previous.t;
      const fraction = span > 0 ? (checkpoint.t - previous.t) / span : 0;
      return index - 1 + Math.min(1, Math.max(0, fraction));
    }
  }
  return last;
}

/** Round step for the context chart's y axis, in tokens. */
const TOKEN_STEPS = [
  1_000,
  2_000,
  5_000,
  10_000,
  20_000,
  50_000,
  100_000,
  200_000,
  500_000,
  1_000_000,
];

export function tokenScale(max: number): number {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : TOKEN_STEPS[0]!;
  const found = TOKEN_STEPS.find((step) => step >= target);
  if (found !== undefined) return found;
  return Math.ceil(target / 1_000_000) * 1_000_000;
}
