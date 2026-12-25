/**
 * Persisted key-spend history.
 *
 * The capture lives in memory (`src/gateway.ts`): the `http.response` hook
 * writes one reading per model response. That is dozens of readings a minute,
 * and each write would serialize the whole series — so persistence is
 * **throttled**:
 *
 * - `touch()` marks the history dirty after a reading. The first one is written
 *   right away; after that at most one write happens every `intervalMs` (five
 *   minutes), and only when the snapshot actually changed.
 * - `flush()` writes whatever is pending and stops the timer. The plugin
 *   teardown calls it, so a hot reload or a normal quit loses nothing.
 *
 * A crash can therefore lose the last few minutes of samples, never the whole
 * series. On boot `hydrate()` restores what was written; a live reading wins
 * over a restored provider, and the next response corrects a stale total.
 */

import type { Schema } from "effect";

import type { SpendCapture, SpendState } from "./gateway.js";

export type SpendStorage = {
  get(key: string): Promise<Schema.Json | undefined>;
  set(key: string, value: Schema.Json): Promise<void>;
};

export type SpendStoreOptions = {
  capture: SpendCapture;
  /** Resolved per call: the runtime binds the setup's storage handle. */
  storage: () => SpendStorage | undefined;
  /** Minimum distance between two writes; five minutes by default. */
  intervalMs?: number | undefined;
  /** Injectable clock, for tests. */
  now?: (() => number) | undefined;
  /** Swallows storage failures; defaults to a console warning. */
  onError?: ((error: unknown) => void) | undefined;
};

export type SpendStore = {
  /** Reads the stored history once; live readings are never overwritten. */
  hydrate(): Promise<void>;
  /** Marks the history dirty, scheduling the next throttled write. */
  touch(): void;
  /** Writes now when something changed, and clears the timer. */
  flush(): Promise<void>;
};

/** Storage key of the spend history, next to `observability`. */
const KEY = "spend";

/** Five minutes between writes: small JSON, infrequent, bounded loss. */
const INTERVAL_MS = 5 * 60_000;

const defaultError = (error: unknown): void => {
  const text = error instanceof Error ? error.message : String(error);
  console.error(`[stats] could not persist key spend: ${text}`);
};

export function createSpendStore(options: SpendStoreOptions): SpendStore {
  const interval = Math.max(0, options.intervalMs ?? INTERVAL_MS);
  const clock = options.now ?? Date.now;
  const onError = options.onError ?? defaultError;

  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Serialized snapshot already on disk. */
  let written = "";
  /** Clock of the last scheduled write; -infinity so the first is immediate. */
  let lastWrite = Number.NEGATIVE_INFINITY;
  let chain: Promise<void> = Promise.resolve();

  const snapshot = (): Record<string, SpendState> => {
    const data: Record<string, SpendState> = {};
    for (const providerID of options.capture.providers()) {
      const state = options.capture.state(providerID);
      if (state) data[providerID] = state;
    }
    return data;
  };

  const write = (): Promise<void> => {
    const data = snapshot();
    const json = JSON.stringify(data);
    if (json === written) return chain;
    const storage = options.storage();
    if (!storage) return chain;
    lastWrite = clock();
    // Serialized: a slow write never overlaps the next one, and the newest
    // snapshot always lands last.
    chain = chain.then(async () => {
      try {
        await storage.set(KEY, data);
        written = json;
      } catch (error) {
        // `written` keeps the previous value, so the next flush retries this
        // snapshot instead of dropping it.
        onError(error);
      }
    });
    return chain;
  };

  const schedule = (delay: number): void => {
    if (timer !== undefined) return;
    const handle = setTimeout(() => {
      timer = undefined;
      void write();
    }, delay);
    // A pending write must not hold the process open on shutdown.
    (handle as { unref?: () => void }).unref?.();
    timer = handle;
  };

  return {
    async hydrate() {
      const storage = options.storage();
      if (!storage) return;
      try {
        const value = await storage.get(KEY);
        if (!isRecord(value)) return;
        for (const [providerID, raw] of Object.entries(value)) {
          const state = readState(raw);
          if (state) options.capture.hydrate(providerID, state);
        }
        // What is on disk is what was just restored; the first touch after boot
        // must not rewrite it.
        written = JSON.stringify(snapshot());
      } catch (error) {
        onError(error);
      }
    },
    touch() {
      if (timer !== undefined) return;
      const wait = Math.max(0, lastWrite + interval - clock());
      if (wait === 0) {
        void write();
        return;
      }
      schedule(wait);
    },
    async flush() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      await write();
    },
  };
}

/** A plain object from storage, without trusting its shape. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One provider's entry, dropping whatever does not fit the shape. */
function readState(raw: unknown): SpendState | undefined {
  if (!isRecord(raw)) return undefined;
  const spend = amount(raw.spend);
  const at = amount(raw.at);
  if (spend === undefined || at === undefined) return undefined;
  const series = (Array.isArray(raw.series) ? raw.series : []).flatMap((point) => {
    if (!isRecord(point)) return [];
    const pointAt = amount(point.at);
    const pointSpend = amount(point.spend);
    return pointAt === undefined || pointSpend === undefined
      ? []
      : [{ at: pointAt, spend: pointSpend }];
  });
  return {
    spend,
    limit: amount(raw.limit) ?? null,
    at,
    series,
    minGap: amount(raw.minGap) ?? 0,
  };
}

/** A non-negative number, or `undefined`. */
function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}