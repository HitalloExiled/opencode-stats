/**
 * Spend capture tests — the two gateway headers, the call-cost and cache-miss
 * shapes, the request-order fence between sessions and the sampled series.
 */

import { describe, expect, test } from "bun:test";

import { createSpendCapture, SPEND_SERIES_MAX } from "../src/server/gateway";

describe("spend capture", () => {
  const headers = (values: Record<string, string>) => new Headers(values);

  test("reads the key spend and budget from a response", () => {
    let now = 5_000;
    const capture = createSpendCapture({ now: () => now });
    capture.record(
      "insi",
      headers({
        "x-litellm-key-spend": "12.721631784000019",
        "x-litellm-key-max-budget": "100.0",
      }),
    );
    expect(capture.read("insi")).toEqual({
      spend: 12.721631784000019,
      limit: 100,
      at: 5_000,
      series: [{ at: 5_000, spend: 12.721631784000019 }],
    });
  });

  test("a response without the spend is ignored", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "" }));
    capture.record("insi", headers({ "x-litellm-key-spend": "not a number" }));
    capture.record("insi", headers({}));
    expect(capture.read("insi")).toBeUndefined();
  });

  test("a zero spend is a cache miss, never a total", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "0" }));
    expect(capture.read("insi")).toBeUndefined();
    capture.record("insi", headers({ "x-litellm-key-spend": "12.9" }));
    capture.record("insi", headers({ "x-litellm-key-spend": "0.0" }));
    expect(capture.read("insi")?.spend).toBe(12.9);
  });

  test("a non-streaming answer repeats the call cost in both headers: ignored", () => {
    const capture = createSpendCapture();
    capture.record(
      "insi",
      headers({ "x-litellm-key-spend": "0.0002439", "x-litellm-response-cost": "0.0002439" }),
    );
    expect(capture.read("insi")).toBeUndefined();
    // Streaming has no `x-litellm-response-cost` and carries the key total.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.93" }));
    expect(capture.read("insi")?.spend).toBe(12.93);
    // A non-streaming answer while a total exists must not look like a reset.
    capture.record(
      "insi",
      headers({ "x-litellm-key-spend": "0.00001", "x-litellm-response-cost": "0.00001" }),
    );
    expect(capture.read("insi")?.spend).toBe(12.93);
  });

  test("a budget of zero or missing reads as no limit", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "1" }));
    expect(capture.read("insi")?.limit).toBeNull();
    capture.record("insi", headers({ "x-litellm-key-spend": "2", "x-litellm-key-max-budget": "0" }));
    expect(capture.read("insi")?.limit).toBeNull();
  });

  test("a late response with an older spend never moves the total back", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "12.7" }));
    capture.record("insi", headers({ "x-litellm-key-spend": "12.6" }));
    expect(capture.read("insi")?.spend).toBe(12.7);
  });

  test("a response from a request that started before the reset cannot revive the old total", () => {
    const capture = createSpendCapture();
    // Request 1 starts before the budget window restarts.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.9" }), 100);
    // Request 2 starts after it and reports the new cycle's total.
    capture.record("insi", headers({ "x-litellm-key-spend": "0.08" }), 200);
    expect(capture.read("insi")?.spend).toBe(0.08);
    // Request 1's slow response lands last: its start is older, so it loses even
    // though it carries the highest number.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.9" }), 100.5);
    expect(capture.read("insi")?.spend).toBe(0.08);
  });

  test("a newer request with a higher total is accepted", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "12.5" }), 100);
    capture.record("insi", headers({ "x-litellm-key-spend": "12.9" }), 200);
    expect(capture.read("insi")?.spend).toBe(12.9);
  });

  test("an older request with a much lower spend is not mistaken for a reset", () => {
    const capture = createSpendCapture();
    // Request 2 starts later and reports the current total.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.9" }), 200);
    // Request 1 started when the key had spent only 4.0 and lands last: without
    // the start order this >50% drop would pass as a budget reset.
    capture.record("insi", headers({ "x-litellm-key-spend": "4.0" }), 100);
    expect(capture.read("insi")?.spend).toBe(12.9);
  });

  test("a record without a start stamp keeps the last known fence", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "12.5" }), 100);
    // A hot reload can lose the stamp of a request already in flight.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.6" }));
    expect(capture.read("insi")?.spend).toBe(12.6);
    // The fence from request 1 still rejects anything that started before it.
    capture.record("insi", headers({ "x-litellm-key-spend": "12.7" }), 50);
    expect(capture.read("insi")?.spend).toBe(12.6);
  });

  test("a reset-sized drop (the budget window restarted) is accepted", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "90" }));
    capture.record("insi", headers({ "x-litellm-key-spend": "0.02" }));
    expect(capture.read("insi")?.spend).toBe(0.02);
  });

  test("keeps one value per provider and clears on demand", () => {
    const capture = createSpendCapture();
    capture.record("insi", headers({ "x-litellm-key-spend": "1" }));
    capture.record("other", headers({ "x-litellm-key-spend": "2" }));
    expect(capture.read("insi")?.spend).toBe(1);
    expect(capture.read("other")?.spend).toBe(2);
    expect(capture.providers()).toEqual(["insi", "other"]);
    capture.clear("insi");
    expect(capture.read("insi")).toBeUndefined();
    expect(capture.read("other")?.spend).toBe(2);
    expect(capture.providers()).toEqual(["other"]);
  });
});

describe("capture state", () => {
  test("state() is what hydrate() restores, gap included", () => {
    let now = 0;
    const source = createSpendCapture({ now: () => now });
    source.record("insi", new Headers({ "x-litellm-key-spend": "1", "x-litellm-key-max-budget": "100" }));
    now = 1_000;
    source.record("insi", new Headers({ "x-litellm-key-spend": "2" }));
    const state = source.state("insi")!;

    const target = createSpendCapture();
    target.hydrate("insi", state);

    expect(target.read("insi")).toEqual({
      spend: 2,
      limit: 100,
      at: 1_000,
      series: [
        { at: 0, spend: 1 },
        { at: 1_000, spend: 2 },
      ],
    });
  });

  test("a live reading is not overwritten by hydration", () => {
    const capture = createSpendCapture({ now: () => 5_000 });
    capture.record("insi", new Headers({ "x-litellm-key-spend": "2" }));
    capture.hydrate("insi", {
      spend: 99,
      limit: null,
      at: 1_000,
      series: [{ at: 1_000, spend: 99 }],
      minGap: 0,
    });
    expect(capture.read("insi")?.spend).toBe(2);
    expect(capture.read("insi")?.series).toEqual([{ at: 5_000, spend: 2 }]);
  });
});

describe("spend series", () => {
  const headers = (spend: number) => new Headers({ "x-litellm-key-spend": String(spend) });

  test("keeps the readings oldest first", () => {
    let now = 1_000;
    const capture = createSpendCapture({ now: () => now });
    for (const spend of [1, 2, 3]) {
      capture.record("insi", headers(spend));
      now += 30_000;
    }
    expect(capture.read("insi")?.series).toEqual([
      { at: 1_000, spend: 1 },
      { at: 31_000, spend: 2 },
      { at: 61_000, spend: 3 },
    ]);
  });

  test("two readings of the same instant collapse into the newest one", () => {
    let now = 0;
    const capture = createSpendCapture({ now: () => now });
    capture.record("insi", headers(1));
    capture.record("insi", headers(1.1));
    expect(capture.read("insi")?.series).toEqual([{ at: 0, spend: 1.1 }]);
  });

  test("after a decimation, readings inside the new gap collapse too", () => {
    let now = 0;
    const capture = createSpendCapture({ now: () => now });
    for (let step = 1; step <= SPEND_SERIES_MAX + 1; step++) {
      now += 1_000;
      capture.record("insi", headers(step));
    }
    const before = capture.read("insi")!.series.length;
    // The gap is now a minute: a reading 30 s later is the same slot.
    now += 30_000;
    capture.record("insi", headers(SPEND_SERIES_MAX + 2));
    expect(capture.read("insi")!.series.length).toBe(before);
    expect(capture.read("insi")!.series[before - 1]).toEqual({
      at: now,
      spend: SPEND_SERIES_MAX + 2,
    });
    // Past the gap it is a new point.
    now += 90_000;
    capture.record("insi", headers(SPEND_SERIES_MAX + 3));
    expect(capture.read("insi")!.series.length).toBe(before + 1);
  });

  test("a budget reset starts a new series", () => {
    let now = 0;
    const capture = createSpendCapture({ now: () => now });
    capture.record("insi", headers(90));
    now = 10_000;
    capture.record("insi", headers(90.4));
    now = 20_000;
    capture.record("insi", headers(0.02));
    expect(capture.read("insi")?.series).toEqual([{ at: 20_000, spend: 0.02 }]);
  });

  test("an oversized series halves its resolution and keeps the newest", () => {
    let now = 0;
    const capture = createSpendCapture({ now: () => now });
    for (let step = 1; step <= SPEND_SERIES_MAX + 40; step++) {
      now += 1_000;
      capture.record("insi", headers(step));
    }
    const series = capture.read("insi")?.series ?? [];
    expect(series.length).toBeLessThanOrEqual(SPEND_SERIES_MAX);
    expect(series[series.length - 1]!.spend).toBe(SPEND_SERIES_MAX + 40);
    // The oldest reading survives the decimation.
    expect(series[0]!.spend).toBe(1);
    // Strictly increasing timestamps.
    const times = series.map((point) => point.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
});
