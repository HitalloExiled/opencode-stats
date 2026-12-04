/**
 * Live tok/s at a fixed pace: the rate is the tokens generated in the last
 * interval (chars ÷ 4 over the elapsed time). A tick only reports a positive
 * rate when new tokens arrived in that interval; with no active streaming
 * (prefill, tool wait, gap between steps, end of the response) the rate is
 * zero, so the gauge drops instead of freezing on the last value.
 *
 * The provider delivers a tool call's whole input in one event when the
 * response body ends (there are no input deltas), so the tick that first sees
 * it would report the entire input as a single 333 ms burst. That burst lands
 * exactly when the tool starts running; checking the wait first and skipping
 * the interval once the response ended keeps it out of the live rate. The
 * step's exact point still counts those tokens when the step completes.
 */

import type { SessionMessageAssistant } from "@opencode/client";

import { intervalLiveRate, isToolWaiting, messageChars } from "./metrics.js";

export class LiveRateTracker {
  private prevStepID: string | undefined;
  private prevChars: number | undefined;
  private prevNow: number | undefined;

  /**
   * Advance with the last assistant step. Returns the rate to show: the
   * interval rate when new tokens arrived since the previous tick, otherwise
   * zero. The baseline resets on each step, so the prefill of a new step is
   * not measured against the previous step's chars.
   */
  update(last: SessionMessageAssistant, now: number): number {
    const stepID = String(last.id);
    if (stepID !== this.prevStepID) {
      this.prevStepID = stepID;
      this.prevChars = undefined;
      this.prevNow = undefined;
    }
    const chars = messageChars(last);
    // Tool input arrives whole, so it cannot be measured per tick. The tool is
    // executing (or about to): the agent is not generating → zero.
    if (isToolWaiting(last)) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    // First tick of a step: there is no interval to measure yet.
    if (this.prevChars === undefined || this.prevNow === undefined) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    // The response body ended: the remaining input (the tool call) can arrive
    // in one burst, so there is no live interval left to measure.
    if (last.time.streamed !== undefined) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    const rate = intervalLiveRate(chars, now, this.prevChars, this.prevNow);
    this.prevChars = chars;
    this.prevNow = now;
    return rate ?? 0;
  }

  /** Discards the baseline (new turn or toggle). */
  reset(): void {
    this.prevStepID = undefined;
    this.prevChars = undefined;
    this.prevNow = undefined;
  }
}