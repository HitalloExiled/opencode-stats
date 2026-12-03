/**
 * LiveRateTracker tests — fixed-pace rate that holds the last value during
 * prefill and tool wait.
 */

import { describe, expect, test } from "bun:test";
import type { SessionMessageAssistant } from "@opencode/client";

import { LiveRateTracker } from "../src/live-rate";

const assistant = (input: {
  id?: string;
  created?: number;
  content?: SessionMessageAssistant["content"];
}): SessionMessageAssistant =>
  ({
    type: "assistant",
    id: input.id ?? "a1",
    time: { created: input.created ?? 1000 },
    agent: "build",
    model: { providerID: "local", id: "bonsai" },
    content: input.content ?? [{ type: "text", text: "hello" }],
  }) as SessionMessageAssistant;

const text = (n: number): SessionMessageAssistant["content"] => [{ type: "text", text: "x".repeat(n) }];

describe("LiveRateTracker", () => {
  test("computes the interval rate between ticks", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
  });

  test("holds the last rate while no new token arrives", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    // No new token: the rate stays flat at the last value.
    expect(tracker.update(streamed, 3000)).toBeCloseTo(10, 5);
    expect(tracker.lastValue).toBeCloseTo(10, 5);
  });

  test("resets the baseline on a new step but keeps the held rate", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });
    const nextStep = assistant({ id: "a2", created: 3000, content: text(0) });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    // Prefill of the next step: holds the previous step's rate.
    expect(tracker.update(nextStep, 4000)).toBeCloseTo(10, 5);
    // The new step's tokens measure from the step's baseline.
    const nextStreamed = assistant({ id: "a2", created: 3000, content: text(40) });
    expect(tracker.update(nextStreamed, 5000)).toBeCloseTo(10, 5);
  });

  test("reset clears the baseline and the held rate", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    tracker.reset();
    const nextStep = assistant({ id: "a3", created: 5000, content: text(0) });
    expect(tracker.update(nextStep, 6000)).toBeUndefined();
    expect(tracker.lastValue).toBeUndefined();
  });
});
