/**
 * Per-session live tok/s store.
 *
 * A single 333 ms ticker samples every session the app has seen, so a turn
 * keeps producing points while another session is routed (the panel unmounts
 * on a route change, and a sampler tied to that component would stop). The
 * registry is fed by `setup` from `ctx.sessions.list()` and, as an idempotent
 * fallback, by the views themselves. Entries are never removed: switching away
 * and back keeps the current turn's samples, which is what makes reopening the
 * panel show the chart instead of clearing it.
 *
 * Each entry reads its own session's synced data directly, outside a reactive
 * owner, so no component scope can dispose it. The map lives at module scope.
 */

import { createSignal, type Accessor } from "solid-js";
import type { ServerRef, SessionRef } from "@opencode/plugin/gui";

import { createRingBuffer, type RateSample, type RingBuffer } from "../history";
import { LiveRateTracker } from "../live-rate";
import { findTurns, lastAssistantTurn, type Turn } from "../metrics";
import { observabilityEnabled, observabilityHidden } from "./observability";

/** How often the shared sampler pushes a live point. */
const SAMPLE_MS = 333;

/**
 * Ring buffer size: ~5.5 min at 333 ms. The buffer spans turns on purpose: the
 * 1m/3m/5m windows keep showing the previous turn's curve while a new turn
 * runs, so it has to hold the widest window (5 min) of continuous activity.
 */
const SAMPLE_CAPACITY = 1024;

export type LiveState = {
  buffer: RingBuffer;
  tracker: LiveRateTracker;
  finalizedStep: string | undefined;
  turnKey: string | undefined;
};

/** What the ticker needs from a session; kept minimal so a closed tab still works. */
type SessionSnapshot = {
  id: string;
  server: ServerRef;
};

type Entry = {
  session: SessionSnapshot | undefined;
  state: LiveState;
  samples: [Accessor<RateSample[]>, (samples: RateSample[]) => void];
};

const store = new Map<string, Entry>();
let timer: ReturnType<typeof setInterval> | undefined;
let suspended = false;

function entryFor(key: string): Entry {
  let entry = store.get(key);
  if (!entry) {
    entry = {
      session: undefined,
      state: {
        buffer: createRingBuffer(SAMPLE_CAPACITY),
        tracker: new LiveRateTracker(),
        finalizedStep: undefined,
        turnKey: undefined,
      },
      samples: createSignal<RateSample[]>([]),
    };
    store.set(key, entry);
  }
  return entry;
}

/** Shared per-session state (buffer, tracker and turn bookkeeping). */
export function liveStateFor(key: string): LiveState {
  return entryFor(key).state;
}

/** Reactive snapshot of the session's live samples. */
export function liveSamplesFor(key: string): Accessor<RateSample[]> {
  return entryFor(key).samples[0];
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
export function pushLiveSample(key: string, sample: RateSample): void {
  const entry = entryFor(key);
  entry.state.buffer.push(sample);
  entry.samples[1](entry.state.buffer.values());
}

/** Clears the session's samples (observability toggled off). */
export function resetLiveTurn(key: string): void {
  const entry = store.get(key);
  if (!entry) return;
  clearState(entry);
}

function clearState(entry: Entry): void {
  entry.state.turnKey = undefined;
  entry.state.finalizedStep = undefined;
  entry.state.buffer.clear();
  entry.state.tracker.reset();
  entry.samples[1]([]);
}

/**
 * Registers (or refreshes) the session a view is showing. Idempotent, and it
 * starts the shared ticker on the first session; entries stay after the view
 * unmounts so a background turn keeps collecting.
 */
export function trackLiveSession(session: SessionRef): void {
  const entry = entryFor(session.key);
  entry.session = { id: session.id, server: session.server };
  if (timer === undefined) {
    timer = setInterval(tick, SAMPLE_MS);
  }
}

/**
 * Advances one entry by a tick and returns the sample to publish. Pure enough
 * to test: it only touches the passed state. A new turn resets the tracker but
 * keeps the buffer: the 1m/3m/5m windows still show the previous turn's curve
 * while the new turn runs (the buffer spans turns on purpose). When idle
 * nothing is pushed (the chart draws its own flat zero); during prefill, tool
 * wait and the gap between steps the tracker reports zero.
 */
export function sampleLiveState(
  state: LiveState,
  input: { running: boolean; turn: Turn | undefined; now: number },
): { sample: RateSample | undefined; turnChanged: boolean } {
  const turnKey = input.turn?.prompt?.id ?? "none";
  let turnChanged = false;
  if (turnKey !== state.turnKey) {
    state.turnKey = turnKey;
    state.finalizedStep = undefined;
    state.tracker.reset();
    turnChanged = true;
  }
  if (!input.running) return { sample: undefined, turnChanged };

  const last = input.turn?.assistants[input.turn.assistants.length - 1];
  // No assistant step yet: nothing is streaming, so the sample is zero.
  const rate = last ? state.tracker.update(last, input.now) : 0;

  const sample: RateSample = {
    t: input.now,
    value: rate,
    kind: "live",
    stepID: last ? String(last.id) : undefined,
  };
  state.buffer.push(sample);
  return { sample, turnChanged };
}

function sampleEntry(entry: Entry, now: number): void {
  const session = entry.session;
  if (!session) return;
  const { server, id } = session;
  // Idle sessions cost nothing: the chart draws its own flat zero and there is
  // no new interval to measure.
  if (server.data.session.status(id) !== "running") return;
  const messages = server.data.session.message.list(id);
  const turn = lastAssistantTurn(findTurns(messages));
  const result = sampleLiveState(entry.state, { running: true, turn, now });
  if (result.turnChanged || result.sample) entry.samples[1](entry.state.buffer.values());
}

function tick(): void {
  // A hidden window or a disabled switch costs nothing and never samples.
  if (observabilityHidden()) return;
  if (!observabilityEnabled()) {
    // Drop what was sampled before the switch went off, once.
    if (!suspended) {
      suspended = true;
      for (const entry of store.values()) clearState(entry);
    }
    return;
  }
  suspended = false;
  const now = Date.now();
  for (const entry of store.values()) {
    // A bad session/server must not stop the ticker for the others.
    try {
      sampleEntry(entry, now);
    } catch {
      // Ignore: the next tick retries.
    }
  }
}