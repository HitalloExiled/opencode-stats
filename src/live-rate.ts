/**
 * Live tok/s at a fixed pace: the rate is the tokens generated in the last
 * interval (chars ÷ 4 over the elapsed time). When nothing is generated
 * during prefill the last positive rate is held, so the chart stays flat
 * instead of dipping. While the agent is waiting on a tool the rate is zero,
 * but that zero is not held: once the tool finishes, the prefill that follows
 * shows the last rate instead of staying glued to zero.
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
  private heldRate: number | undefined;

  /**
   * Advance with the last assistant step. Returns the rate to show: zero while
   * the agent waits on a tool, the rate held through prefill and the end of the
   * response, or the interval rate when new tokens arrived since the previous
   * tick. The baseline resets on each step, but the held rate survives, so the
   * next step's prefill keeps the previous step's rate.
   */
  update(last: SessionMessageAssistant, now: number): number | undefined {
    const stepID = String(last.id);
    if (stepID !== this.prevStepID) {
      this.prevStepID = stepID;
      this.prevChars = undefined;
      this.prevNow = undefined;
    }
    const chars = messageChars(last);
    // Tool input arrives whole, so it cannot be measured per tick. The tool is
    // executing (or about to): the agent is not generating → zero. The last
    // positive rate is kept apart, not overwritten, so the prefill after the
    // tool holds that rate instead of staying at zero.
    if (isToolWaiting(last)) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    if (this.prevChars === undefined || this.prevNow === undefined) {
      this.prevChars = chars;
      this.prevNow = now;
      return this.heldRate;
    }
    // The response body ended: the remaining input (the tool call) can arrive
    // in one burst, so there is no live interval left to measure.
    if (last.time.streamed !== undefined) {
      this.prevChars = chars;
      this.prevNow = now;
      return this.heldRate;
    }
    const rate = intervalLiveRate(chars, now, this.prevChars, this.prevNow);
    this.prevChars = chars;
    this.prevNow = now;
    if (rate !== undefined && rate > 0) this.heldRate = rate;
    return rate ?? this.heldRate;
  }

  /** Last positive rate, used to hold through prefill and the step gap. */
  get lastValue(): number | undefined {
    return this.heldRate;
  }

  /** Discards the baseline and the held rate (new turn or toggle). */
  reset(): void {
    this.prevStepID = undefined;
    this.prevChars = undefined;
    this.prevNow = undefined;
    this.heldRate = undefined;
  }
}
