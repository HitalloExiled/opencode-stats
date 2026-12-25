/**
 * Spend-store tests — hydration of a written series, the throttled writes and
 * the teardown flush, over an in-memory storage fake.
 */

import { describe, expect, test } from "bun:test";
import type { Schema } from "effect";

import { createSpendCapture } from "../src/server/gateway";
import { createSpendStore, type SpendStorage } from "../src/server/spend-store";

const headers = (spend: number, budget?: number) =>
  new Headers({
    "x-litellm-key-spend": String(spend),
    ...(budget === undefined ? {} : { "x-litellm-key-max-budget": String(budget) }),
  });

function fakeStorage(seed: Record<string, Schema.Json> = {}) {
  const values = new Map<string, Schema.Json>(Object.entries(seed));
  const writes: { key: string; value: Schema.Json }[] = [];
  const storage: SpendStorage = {
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      writes.push({ key, value });
      values.set(key, value);
    },
  };
  return { storage, writes, values };
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("spend store", () => {
  test("hydrates the series written by a previous run", async () => {
    const { storage } = fakeStorage({
      spend: {
        insi: {
          spend: 12.5,
          limit: 100,
          at: 2_000,
          minGap: 60_000,
          series: [
            { at: 1_000, spend: 1 },
            { at: 2_000, spend: 12.5 },
          ],
        },
      },
    });
    const capture = createSpendCapture();
    const store = createSpendStore({ capture, storage: () => storage });

    await store.hydrate();

    expect(capture.providers()).toEqual(["insi"]);
    expect(capture.read("insi")?.spend).toBe(12.5);
    expect(capture.state("insi")?.minGap).toBe(60_000);
    expect(capture.read("insi")?.series).toEqual([
      { at: 1_000, spend: 1 },
      { at: 2_000, spend: 12.5 },
    ]);
  });

  test("a live reading outranks the stored one", async () => {
    const { storage } = fakeStorage({
      spend: {
        insi: { spend: 99, limit: null, at: 1_000, minGap: 0, series: [{ at: 1_000, spend: 99 }] },
      },
    });
    const capture = createSpendCapture({ now: () => 5_000 });
    capture.record("insi", headers(2));
    const store = createSpendStore({ capture, storage: () => storage });

    await store.hydrate();

    expect(capture.read("insi")?.spend).toBe(2);
  });

  test("drops malformed entries instead of restoring them", async () => {
    const { storage } = fakeStorage({
      spend: {
        broken: { spend: "much", at: 1, series: [] },
        partial: {
          spend: 3,
          limit: "x",
          at: 10,
          series: [{ at: "nope" }, { at: 5, spend: 2 }],
        },
      },
    });
    const capture = createSpendCapture();
    const store = createSpendStore({ capture, storage: () => storage });

    await store.hydrate();

    expect(capture.providers()).toEqual(["partial"]);
    expect(capture.state("partial")).toEqual({
      spend: 3,
      limit: null,
      at: 10,
      series: [{ at: 5, spend: 2 }],
      minGap: 0,
    });
  });

  test("the first reading is written at once; the next waits for the gap", async () => {
    let now = 0;
    const { storage, writes } = fakeStorage();
    const capture = createSpendCapture({ now: () => now });
    const store = createSpendStore({
      capture,
      storage: () => storage,
      intervalMs: 40,
      now: () => now,
    });

    capture.record("insi", headers(1));
    store.touch();
    await tick(0);
    expect(writes).toHaveLength(1);

    // Inside the gap: the reading is kept in memory, not written.
    now = 10;
    capture.record("insi", headers(2));
    store.touch();
    await tick(0);
    expect(writes).toHaveLength(1);

    // The timer fires after the gap and writes the newest snapshot.
    now = 40;
    await tick(30);
    expect(writes).toHaveLength(2);
    expect((writes[1]!.value as Record<string, { spend: number }>).insi!.spend).toBe(2);
  });

  test("flush writes what is pending and stops the timer", async () => {
    let now = 0;
    const { storage, writes } = fakeStorage();
    const capture = createSpendCapture({ now: () => now });
    const store = createSpendStore({
      capture,
      storage: () => storage,
      intervalMs: 60_000,
      now: () => now,
    });

    capture.record("insi", headers(1));
    store.touch();
    await tick(0);
    expect(writes).toHaveLength(1);

    now = 1_000;
    capture.record("insi", headers(2));
    store.touch();
    await store.flush();

    expect(writes).toHaveLength(2);
    const last = writes[1]!.value as Record<string, { series: { spend: number }[] }>;
    expect(last.insi!.series.at(-1)!.spend).toBe(2);

    // Nothing changed: another flush is a no-op.
    await store.flush();
    expect(writes).toHaveLength(2);
  });

  test("a budget reset persists only the new window", async () => {
    let now = 0;
    const { storage, writes } = fakeStorage();
    const capture = createSpendCapture({ now: () => now });
    const store = createSpendStore({ capture, storage: () => storage, intervalMs: 0 });

    capture.record("insi", headers(90));
    store.touch();
    now = 1_000;
    store.touch();

    now = 2_000;
    capture.record("insi", headers(0.5));
    store.touch();
    await store.flush();

    const last = writes.at(-1)!.value as Record<
      string,
      { series: { at: number; spend: number }[] }
    >;
    expect(last.insi!.series).toEqual([{ at: 2_000, spend: 0.5 }]);
  });

  test("without storage, nothing is written and nothing throws", async () => {
    const capture = createSpendCapture();
    const store = createSpendStore({ capture, storage: () => undefined });

    capture.record("insi", headers(1));
    store.touch();
    await store.flush();

    expect(capture.read("insi")?.spend).toBe(1);
  });
});