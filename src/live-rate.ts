/**
 * Live tok/s at a fixed pace: the rate is the tokens generated in the last
 * interval (chars ÷ 4 over the elapsed time). When nothing is generated
 * during prefill the last rate is held, so the chart stays flat instead of
 * dipping. When the agent is waiting on a tool the rate drops to zero.
 */

import type { SessionMessageAssistant } from "@opencode/client";

import { intervalLiveRate, isToolWaiting, messageChars } from "./metrics.js";

export class LiveRateTracker {
  private prevStepID: string | undefined;
  private prevChars: number | undefined;
  private prevNow: number | undefined;
  private heldRate: number | undefined;

  /**
   * Advance with the last assistant step. Returns the rate to show: the
   * interval rate when new tokens arrived since the previous tick, zero when
   * the agent is waiting on a tool, otherwise the last rate. The baseline
   * resets on each step, but the held rate survives, so the next step's
   * prefill keeps the previous step's rate.
   */
  update(last: SessionMessageAssistant, now: number): number | undefined {
    const stepID = String(last.id);
    if (stepID !== this.prevStepID) {
      this.prevStepID = stepID;
      this.prevChars = undefined;
      this.prevNow = undefined;
    }
    const chars = messageChars(last);
    if (this.prevChars === undefined || this.prevNow === undefined) {
      this.prevChars = chars;
      this.prevNow = now;
      return this.heldRate;
    }
    const rate = intervalLiveRate(chars, now, this.prevChars, this.prevNow);
    this.prevChars = chars;
    this.prevNow = now;
    if (rate !== undefined) {
      this.heldRate = rate;
      return rate;
    }
    if (isToolWaiting(last)) {
      this.heldRate = 0;
      return 0;
    }
    return this.heldRate;
  }

  /** Last emitted rate, used to hold through prefill and tool wait. */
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
