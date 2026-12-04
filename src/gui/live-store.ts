/**
 * Per-session live tok/s store shared by the stats panel and the header strip.
 *
 * The header and the chart used to own independent LiveRateTracker instances
 * (ticking at 66 ms and 333 ms), so they could disagree on the current rate —
 * when the session went idle the strip fell back to the last step's average
 * while the chart kept the last interval sample. This module keeps one tracker
 * and one ring buffer per session and runs a single 333 ms sampler while any
 * consumer (panel or header) is mounted, so both read the same samples.
 *
 * The map lives at module scope, so the state survives a remount and a session
 * switch: reopening the panel keeps the current turn's samples instead of
 * clearing the chart.
 */

import { createSignal, type Accessor } from "solid-js";
import type { SessionMessageAssistant } from "@opencode/client";

import { createRingBuffer, type RateSample, type RingBuffer } from "../history";
import { LiveRateTracker } from "../live-rate";

/** How often the shared sampler pushes a live point. */
const SAMPLE_MS = 333;

/** Ring buffer size: ~100 s at 333 ms; older points come from the transcript. */
const SAMPLE_CAPACITY = 300;

export type LiveState = {
  buffer: RingBuffer;
  tracker: LiveRateTracker;
  finalizedStep: string | undefined;
  turnKey: string | undefined;
};

/** Accessors the shared sampler needs from a mounted consumer. */
export type LiveDeps = {
  /** Observability toggle; sampling pauses while it is off. */
  enabled: () => boolean;
  /** Session status; live points are only pushed while a turn is generating. */
  running: () => boolean;
  /** Last assistant step of the latest turn. */
  last: () => SessionMessageAssistant | undefined;
  /** Identity of the current turn (a new key resets the buffer). */
  turnKey: () => string | undefined;
};

type Entry = {
  state: LiveState;
  samples: [Accessor<RateSample[]>, (samples: RateSample[]) => void];
  consumers: Set<LiveDeps>;
  timer: ReturnType<typeof setInterval> | undefined;
};

const store = new Map<string, Entry>();

function entryFor(sessionID: string): Entry {
  let entry = store.get(sessionID);
  if (!entry) {
    entry = {
      state: {
        buffer: createRingBuffer(SAMPLE_CAPACITY),
        tracker: new LiveRateTracker(),
        finalizedStep: undefined,
        turnKey: undefined,
      },
      samples: createSignal<RateSample[]>([]),
      consumers: new Set(),
      timer: undefined,
    };
    store.set(sessionID, entry);
  }
  return entry;
}

/** Shared per-session state (buffer, tracker and turn bookkeeping). */
export function liveStateFor(sessionID: string): LiveState {
  return entryFor(sessionID).state;
}

/** Reactive snapshot of the session's live samples. */
export function liveSamplesFor(sessionID: string): Accessor<RateSample[]> {
  return entryFor(sessionID).samples[0];
}

/** Newest sample by timestamp: exact step points can be appended out of order. */
export function latestLiveSample(samples: readonly RateSample[]): RateSample | undefined {
  let latest: RateSample | undefined;
  for (const sample of samples) {
    if (latest === undefined || sample.t >= latest.t) latest = sample;
  }
  return latest;
}

/** Appends one sample (live tick or exact step point) and notifies readers. */
export function pushLiveSample(sessionID: string, sample: RateSample): void {
  const entry = entryFor(sessionID);
  entry.state.buffer.push(sample);
  entry.samples[1](entry.state.buffer.values());
}

/** Clears the session's samples (observability toggled off). */
export function resetLiveTurn(sessionID: string): void {
  const entry = entryFor(sessionID);
  entry.state.turnKey = undefined;
  entry.state.finalizedStep = undefined;
  entry.state.buffer.clear();
  entry.state.tracker.reset();
  entry.samples[1]([]);
}

function tick(entry: Entry): void {
  const deps = entry.consumers.values().next().value as LiveDeps | undefined;
  if (!deps) return;
  const { state } = entry;
  // A new turn starts a new series, whether or not it is already generating.
  const key = deps.turnKey();
  if (key !== state.turnKey) {
    state.turnKey = key;
    state.finalizedStep = undefined;
    state.buffer.clear();
    state.tracker.reset();
    entry.samples[1](state.buffer.values());
  }
  if (!deps.enabled() || !deps.running()) return;
  const time = Date.now();
  const last = deps.last();
  const rate = last ? state.tracker.update(last, time) : (state.tracker.lastValue ?? 0);
  if (rate === undefined) return;
  state.buffer.push({
    t: time,
    value: rate,
    kind: "live",
    stepID: last ? String(last.id) : undefined,
  });
  entry.samples[1](state.buffer.values());
}

function start(entry: Entry): void {
  if (entry.timer !== undefined) return;
  entry.timer = setInterval(() => tick(entry), SAMPLE_MS);
}

function stop(entry: Entry): void {
  if (entry.timer === undefined) return;
  clearInterval(entry.timer);
  entry.timer = undefined;
}

/**
 * Registers a consumer of the session's live samples and starts the shared
 * sampler. The returned function releases it; the timer stops once the last
 * consumer is gone, so no work runs with both the panel and the header closed.
 */
export function acquireLiveSampler(sessionID: string, deps: LiveDeps): () => void {
  const entry = entryFor(sessionID);
  entry.consumers.add(deps);
  start(entry);
  return () => {
    entry.consumers.delete(deps);
    if (entry.consumers.size === 0) stop(entry);
  };
}