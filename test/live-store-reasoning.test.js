/**
 * Reasoning-phase live rate tests (Psychoscript GUI port).
 *
 * The message read publishes the reasoning part only once the step ends, so a
 * rate built from the read alone reads zero through a whole reasoning phase.
 * The store compensates with the `session.reasoning.delta` chars the event bus
 * already carried: the tracker adds them, without double-counting what the read
 * exposes.
 */

import { describe, expect, test } from "bun:test";

import { history, liveRate } from "../src/gui/pure";
import { sampleLiveState } from "../src/gui/live-store";

const { LiveRateTracker } = liveRate;
const { createRingBuffer } = history;

const step = (id, content) => ({ id, time: { created: 1000 }, content });
const turnFor = (promptID, assistants) => ({ prompt: { id: promptID }, assistants });
const makeState = () => ({
  buffer: createRingBuffer(100),
  tracker: new LiveRateTracker(),
  finalizedStep: undefined,
  turnKey: undefined,
  reasoning: new Map(),
});

describe("LiveRateTracker extraChars", () => {
  test("counts chars the message read does not expose yet", () => {
    const tracker = new LiveRateTracker();
    const plain = step("a1", [{ type: "text", text: "x".repeat(400) }]);
    expect(tracker.update(plain, 1000)).toBe(0);
    // 400 reasoning chars arrived between the ticks: 400/4 tokens in 1 s.
    expect(tracker.update(plain, 2000, 400)).toBe(100);
  });

  test("extraChars defaults to zero (legacy call shape unchanged)", () => {
    const tracker = new LiveRateTracker();
    const plain = step("a1", [{ type: "text", text: "x".repeat(400) }]);
    tracker.update(plain, 1000);
    expect(tracker.update(plain, 2000)).toBe(0);
  });
});

describe("sampleLiveState reasoning deltas", () => {
  test("a reasoning delta between ticks produces a positive sample", () => {
    const state = makeState();
    const turn = turnFor("p1", [step("a1", [{ type: "text", text: "hello" }])]);
    const first = sampleLiveState(state, { running: true, turn, now: 2000 });
    expect(first.sample.value).toBe(0);
    state.reasoning.set("a1", 4000);
    const second = sampleLiveState(state, { running: true, turn, now: 3000 });
    expect(second.sample.value).toBe(1000);
  });

  test("no double count when the read already exposes the reasoning chars", () => {
    const state = makeState();
    const turn = turnFor("p1", [step("a1", [{ type: "reasoning", text: "r".repeat(100) }])]);
    state.reasoning.set("a1", 100);
    sampleLiveState(state, { running: true, turn, now: 2000 });
    const second = sampleLiveState(state, { running: true, turn, now: 3000 });
    expect(second.sample.value).toBe(0);
  });

  test("a new turn clears the accumulated deltas", () => {
    const state = makeState();
    state.reasoning.set("a1", 4000);
    const turn = turnFor("p2", [step("a2", [{ type: "text", text: "hello" }])]);
    const result = sampleLiveState(state, { running: true, turn, now: 2000 });
    expect(result.turnChanged).toBe(true);
    expect(state.reasoning.size).toBe(0);
  });
});