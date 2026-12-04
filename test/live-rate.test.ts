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
  streamed?: number;
  content?: SessionMessageAssistant["content"];
}): SessionMessageAssistant =>
  ({
    type: "assistant",
    id: input.id ?? "a1",
    time: {
      created: input.created ?? 1000,
      ...(input.streamed !== undefined ? { streamed: input.streamed } : {}),
    },
    agent: "build",
    model: { providerID: "local", id: "bonsai" },
    content: input.content ?? [{ type: "text", text: "hello" }],
  }) as SessionMessageAssistant;

const text = (n: number): SessionMessageAssistant["content"] => [{ type: "text", text: "x".repeat(n) }];

const runningTool = (): SessionMessageAssistant["content"] => [
  {
    type: "tool",
    id: "t1",
    name: "read",
    state: { status: "running", input: { filePath: "src/a.ts" }, metadata: {} },
    time: { created: 1100 },
  },
];

const completedTool = (): SessionMessageAssistant["content"] => [
  {
    type: "tool",
    id: "t1",
    name: "read",
    state: {
      status: "completed",
      input: { filePath: "src/a.ts" },
      metadata: {},
      content: [{ type: "text", text: "ok" }],
    },
    time: { created: 1100, completed: 1200 },
  },
];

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

  test("drops to zero on the tick that sees the tool input and the tool running", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });
    // The provider sends the whole tool input in one event, at the same instant
    // the tool starts running: the tick must not report it as a 333 ms burst.
    const toolWaiting = assistant({
      id: "a1",
      created: 1000,
      content: [...text(44), ...runningTool()],
    });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    expect(tracker.update(toolWaiting, 3000)).toBe(0);
    expect(tracker.update(toolWaiting, 3333)).toBe(0);
    expect(tracker.update(toolWaiting, 3666)).toBe(0);
    // The tool's zero is not held: the last real rate survives for the prefill.
    expect(tracker.lastValue).toBeCloseTo(10, 5);
  });

  test("holds the last rate through the prefill after the tool finishes", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });
    const toolWaiting = assistant({
      id: "a1",
      created: 1000,
      content: [...text(44), ...runningTool()],
    });
    // The tool finished and the response body ended: the agent is prefilling
    // the next step, so the gauge holds the last rate instead of staying at 0.
    const toolDone = assistant({
      id: "a1",
      created: 1000,
      streamed: 3200,
      content: [...text(44), ...completedTool()],
    });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    expect(tracker.update(toolWaiting, 3000)).toBe(0);
    expect(tracker.update(toolDone, 3333)).toBeCloseTo(10, 5);
    expect(tracker.update(toolDone, 3666)).toBeCloseTo(10, 5);
    expect(tracker.lastValue).toBeCloseTo(10, 5);
  });

  test("ignores an input burst after the response body ended", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });
    // Between `tool.input.ended` and `tool.called` the whole input is already
    // in the part but the tool is not running yet; `time.streamed` says the
    // response ended, so there is no live interval left to measure.
    const ended = assistant({
      id: "a1",
      created: 1000,
      streamed: 2500,
      content: [
        ...text(44),
        {
          type: "tool",
          id: "t1",
          name: "shell",
          time: { created: 1100 },
          state: { status: "streaming", input: "x".repeat(4000) },
        },
      ],
    });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    expect(tracker.update(ended, 3000)).toBeCloseTo(10, 5);
    expect(tracker.lastValue).toBeCloseTo(10, 5);
  });

  test("resumes the interval rate after the tool wait", () => {
    const tracker = new LiveRateTracker();
    const first = assistant({ id: "a1", created: 1000, content: text(4) });
    const streamed = assistant({ id: "a1", created: 1000, content: text(44) });
    const toolWaiting = assistant({
      id: "a1",
      created: 1000,
      content: [...text(44), ...runningTool()],
    });
    // The tool result starts a new step; its baseline begins at zero.
    const next = assistant({ id: "a2", created: 4000, content: text(0) });
    const nextStreamed = assistant({ id: "a2", created: 4000, content: text(40) });

    expect(tracker.update(first, 1000)).toBeUndefined();
    expect(tracker.update(streamed, 2000)).toBeCloseTo(10, 5);
    expect(tracker.update(toolWaiting, 3000)).toBe(0);
    expect(tracker.update(toolWaiting, 3333)).toBe(0);
    // The new step's prefill holds the last rate, not the tool's zero.
    expect(tracker.update(next, 4000)).toBeCloseTo(10, 5);
    expect(tracker.update(nextStreamed, 5000)).toBeCloseTo(10, 5);
    expect(tracker.lastValue).toBeCloseTo(10, 5);
  });
});
