/**
 * Live store tests — the pure sampling step shared by the module ticker.
 *
 * The ticker itself just glues synced session data to `sampleLiveState`; these
 * tests pin the decisions that matter when a session keeps running in the
 * background: a new turn resets the tracker but keeps the series (the 1m/3m/5m
 * windows still show the previous turn), idle pushes nothing and prefill
 * reports zero instead of holding the last rate.
 */

import { describe, expect, test } from "bun:test";
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";

import { createRingBuffer } from "../src/history";
import { LiveRateTracker } from "../src/live-rate";
import { findTurns } from "../src/metrics";
import { latestLiveSample, sampleLiveState, type LiveState } from "../src/gui/live-store";

const assistant = (input: {
  id?: string;
  content?: SessionMessageAssistant["content"];
}): SessionMessageAssistant =>
  ({
    type: "assistant",
    id: input.id ?? "a1",
    time: { created: 1000 },
    agent: "build",
    model: { providerID: "local", id: "bonsai" },
    content: input.content ?? [{ type: "text", text: "hello" }],
  }) as SessionMessageAssistant;

const user = (id: string): SessionMessageInfo =>
  ({ type: "user", id, time: { created: 900 }, text: "go" }) as SessionMessageInfo;

const text = (n: number): SessionMessageAssistant["content"] => [
  { type: "text", text: "x".repeat(n) },
];

const turnFor = (promptID: string, step: SessionMessageAssistant) =>
  findTurns([user(promptID), step])[0]!;

const makeState = (): LiveState => ({
  buffer: createRingBuffer(300),
  tracker: new LiveRateTracker(),
  finalizedStep: undefined,
  turnKey: undefined,
});

describe("latestLiveSample", () => {
  test("returns the newest point by timestamp, not by array order", () => {
    const oldest = { t: 100, value: 5, kind: "live" as const };
    const newest = { t: 300, value: 7, kind: "live" as const };
    const middle = { t: 200, value: 9, kind: "step" as const };
    // An exact step point can be appended after a newer live tick.
    expect(latestLiveSample([oldest, newest, middle])).toBe(newest);
    expect(latestLiveSample([])).toBeUndefined();
  });
});

describe("sampleLiveState", () => {
  test("idle pushes nothing and keeps the series", () => {
    const state = makeState();
    const turn = turnFor("p1", assistant({ content: text(4) }));
    state.turnKey = "p1";
    state.buffer.push({ t: 1000, value: 12, kind: "live" });

    const result = sampleLiveState(state, { running: false, turn, now: 2000 });

    expect(result.sample).toBeUndefined();
    expect(result.turnChanged).toBe(false);
    expect(state.buffer.values()).toHaveLength(1);
  });

  test("a new turn keeps the previous series for the sliding windows", () => {
    const state = makeState();
    state.turnKey = "p0";
    state.buffer.push({ t: 1000, value: 12, kind: "live" });

    const result = sampleLiveState(state, {
      running: true,
      turn: turnFor("p1", assistant({ content: text(4) })),
      now: 2000,
    });

    expect(result.turnChanged).toBe(true);
    // The old point stays: the 1m/3m/5m windows still show the previous turn
    // while the new one runs; the new turn only adds its own zero sample.
    expect(state.buffer.values()).toEqual([
      { t: 1000, value: 12, kind: "live" },
      expect.objectContaining({ t: 2000, value: 0, kind: "live" }),
    ]);
    expect(state.turnKey).toBe("p1");

    // The tracker restarted with the turn: the first update of the new turn
    // only sets the baseline, it does not rate the previous turn's tokens.
    const streaming = turnFor("p1", assistant({ id: "a2", content: text(44) }));
    const second = sampleLiveState(state, { running: true, turn: streaming, now: 3000 });
    expect(second.sample?.value).toBe(0);
  });

  test("reports zero in prefill instead of holding the last rate", () => {
    const state = makeState();
    // First update only sets the baseline.
    sampleLiveState(state, {
      running: true,
      turn: turnFor("p1", assistant({ content: text(4) })),
      now: 1000,
    });
    const streaming = turnFor("p1", assistant({ content: text(44) }));
    const first = sampleLiveState(state, { running: true, turn: streaming, now: 2000 });
    // No new tokens: there is no active streaming, so the sample is zero.
    const held = sampleLiveState(state, { running: true, turn: streaming, now: 3000 });

    expect(first.sample?.value).toBeCloseTo(10, 5);
    expect(held.sample?.value).toBe(0);
    expect(state.buffer.values()).toHaveLength(3);
  });
});