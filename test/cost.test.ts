/**
 * Cost projection tests — average, projection, limit crossing, scale, ticks and
 * formatting.
 */

import { describe, expect, test } from "bun:test";
import { createRequire } from "module";

const requireGui = createRequire(import.meta.url);
// The GUI call site binds the 0-100 percentOf scale to the locale formatter;
// pin that combination so a raw fraction can never sneak back into the KPI.
const guiPure = requireGui("../src/gui/pure.js");
const { createFormat } = requireGui("../src/gui/format.ts");
const guiFmt = createFormat({ Locale: () => ({ id: "en", tag: "en-US" }) });

import {
  averageDailyCost,
  axisEnd,
  COST_PROJECTION_MAX_DAYS,
  costAxisDigits,
  costScale,
  fitCheckpoints,
  forecastTicks,
  formatCost,
  formatCostAxis,
  formatCostDate,
  formatPercent,
  gatewayCycle,
  limitCrossing,
  monotoneCurve,
  percentOf,
  percentScale,
  projectionSeries,
  rateWindow,
  sampledDailyCost,
} from "../src/server/cost";

const DAY = 86_400_000;
const at = (year: number, month: number, day: number, hour = 12): number =>
  new Date(year, month - 1, day, hour, 0, 0, 0).getTime();

/** Calendar-ish day offset for the tick tests; no DST boundary is involved. */
const addDays = (t: number, days: number): number => t + days * DAY;

describe("averageDailyCost", () => {
  test("divides by calendar days", () => {
    expect(averageDailyCost(6, 3)).toBe(2);
    expect(averageDailyCost(410, 30)).toBeCloseTo(13.667, 2);
  });

  test("is zero without spending or a window", () => {
    expect(averageDailyCost(0, 30)).toBe(0);
    expect(averageDailyCost(6, 0)).toBe(0);
    expect(averageDailyCost(Number.NaN, 30)).toBe(0);
  });
});

describe("sampledDailyCost", () => {
  const at = (days: number) => days * DAY;

  test("uses the stretch the readings cover", () => {
    // $5 over two days.
    expect(
      sampledDailyCost({ t: at(0), value: 10 }, { t: at(2), value: 15 }),
    ).toBeCloseTo(2.5, 6);
  });

  test("floors a very young series at one hour", () => {
    // $0.1 in ten minutes is $2.4/day over the minimum stretch.
    expect(
      sampledDailyCost({ t: at(0), value: 10 }, { t: at(10 / 1440), value: 10.1 }),
    ).toBeCloseTo(2.4, 6);
  });

  test("a plateau has no rate and a nonsense span is zero", () => {
    expect(sampledDailyCost({ t: at(0), value: 10 }, { t: at(1), value: 10 })).toBe(0);
    expect(sampledDailyCost({ t: at(1), value: 12 }, { t: at(0), value: 10 })).toBe(0);
    expect(
      sampledDailyCost({ t: Number.NaN, value: 10 }, { t: at(1), value: 12 }),
    ).toBe(0);
  });
});

describe("rateWindow", () => {
  const now = at(2026, 12, 3, 12);
  const hoursAgo = (hours: number, value: number) => ({ t: now - hours * 3_600_000, value });

  test("a series younger than the window anchors on its first reading", () => {
    const span = rateWindow([hoursAgo(5, 2), hoursAgo(1, 3)], now);
    expect(span).toEqual({ first: hoursAgo(5, 2), last: hoursAgo(1, 3) });
    // $1 in four hours.
    expect(sampledDailyCost(span!.first, span!.last)).toBeCloseTo(6, 6);
  });

  test("a longer series starts at the last reading before the edge", () => {
    const points = [
      hoursAgo(96, 1),
      hoursAgo(72, 2),
      hoursAgo(48, 4),
      hoursAgo(26, 6),
      hoursAgo(20, 7),
      hoursAgo(4, 9),
      hoursAgo(1, 10),
    ];
    const span = rateWindow(points, now)!;
    // One sample before the edge is intentional: the measured stretch covers
    // the window instead of starting mid-way.
    expect(span.first.value).toBe(6);
    expect(span.last.value).toBe(10);
    // $4 over the 25 hours the anchor covers.
    expect(sampledDailyCost(span.first, span.last)).toBeCloseTo(4 / (25 / 24), 6);
  });

  test("keeps the reading exactly on the edge as the anchor", () => {
    const span = rateWindow([hoursAgo(48, 4), hoursAgo(24, 6), hoursAgo(1, 8)], now);
    expect(span?.first.value).toBe(6);
  });

  test("idle time inside the window spends nothing", () => {
    // Twelve hours without a response: the delta is the spend around it.
    const span = rateWindow([hoursAgo(23, 10), hoursAgo(12, 10), hoursAgo(1, 13)], now)!;
    expect(sampledDailyCost(span.first, span.last)).toBeCloseTo(3 / (22 / 24), 6);
  });

  test("a key quiet for the whole window has no rate", () => {
    expect(rateWindow([hoursAgo(72, 1), hoursAgo(30, 5)], now)).toBeUndefined();
  });

  test("needs two distinct instants", () => {
    expect(rateWindow([], now)).toBeUndefined();
    expect(rateWindow([hoursAgo(5, 2)], now)).toBeUndefined();
    expect(
      rateWindow([{ t: now, value: 2 }, { t: now, value: 3 }], now),
    ).toBeUndefined();
    expect(rateWindow([hoursAgo(5, 2), hoursAgo(1, 3)], Number.NaN)).toBeUndefined();
  });
});

describe("projectionSeries", () => {
  const now = at(2026, 11, 26, 18);

  test("extends with a constant daily slope", () => {
    const points = projectionSeries({ t: now, value: 16 }, 2, now + 5 * DAY);
    expect(points).toHaveLength(2);
    expect(points[0]!.value).toBe(16);
    expect(points[1]!.value).toBeCloseTo(26, 5);
  });

  test("is empty without a positive slope or a future end", () => {
    expect(projectionSeries({ t: now, value: 16 }, 0, now + 5 * DAY)).toEqual([]);
    expect(projectionSeries({ t: now, value: 16 }, 2, now)).toEqual([]);
  });
});

describe("limitCrossing", () => {
  const now = at(2026, 11, 26, 18);

  test("returns the crossing instant", () => {
    expect(limitCrossing(16, 30, 2, now)).toBe(now + 7 * DAY);
  });

  test("reports an already reached limit as now", () => {
    expect(limitCrossing(16, 16, 2, now)).toBe(now);
    expect(limitCrossing(20, 10, 2, now)).toBe(now);
  });

  test("has no date without a limit or a positive slope", () => {
    expect(limitCrossing(16, undefined, 2, now)).toBeUndefined();
    expect(limitCrossing(16, 0, 2, now)).toBeUndefined();
    expect(limitCrossing(16, 30, 0, now)).toBeUndefined();
  });

  test("gives up beyond the horizon", () => {
    expect(limitCrossing(0, 1_000_000, 2, now)).toBeUndefined();
    expect(limitCrossing(0, 2 * COST_PROJECTION_MAX_DAYS, 2, now)).toBe(
      now + COST_PROJECTION_MAX_DAYS * DAY,
    );
  });
});

describe("costScale", () => {
  test("rounds up to a readable step", () => {
    expect(costScale(0)).toBe(0.1);
    expect(costScale(0.2)).toBe(0.25);
    expect(costScale(3)).toBe(5);
    expect(costScale(410)).toBe(500);
    expect(costScale(1_200)).toBe(2_000);
    expect(costScale(200_000)).toBe(300_000);
  });
});

describe("formatting", () => {
  test("formats USD for the locale", () => {
    expect(formatCost(1.234, "en-US")).toBe("$1.23");
    expect(formatCost(undefined, "en-US")).toBe("—");
    expect(formatCostAxis(500, "en-US", 500)).toBe("$500");
  });

  test("picks the axis precision from the scale", () => {
    expect(costAxisDigits(0.5)).toBe(2);
    expect(costAxisDigits(50)).toBe(1);
    expect(costAxisDigits(500)).toBe(0);
  });

  test("formats a short local date", () => {
    expect(formatCostDate(at(2026, 11, 26), "en-US")).toContain("26");
  });
});

describe("percentOf / percentScale", () => {
  test("converts a cost into a percentage of the limit", () => {
    expect(percentOf(412.55, 500)).toBeCloseTo(82.51, 2);
    expect(percentOf(500, 500)).toBe(100);
    expect(percentOf(0, 500)).toBe(0);
  });

  test("an unusable limit or value yields zero", () => {
    expect(percentOf(10, undefined)).toBe(0);
    expect(percentOf(10, 0)).toBe(0);
    expect(percentOf(10, Number.NaN)).toBe(0);
    expect(percentOf(Number.NaN, 500)).toBe(0);
  });

  test("keeps the 100% line with headroom and rounds up to 50", () => {
    const base = percentScale(100);
    expect(base.max).toBe(150);
    expect(base.ticks).toEqual([0, 50, 100, 150]);
    expect(percentScale(150).max).toBe(150);
    expect(percentScale(130).max).toBe(150);
    expect(percentScale(160).max).toBe(200);
    expect(percentScale(260).ticks).toEqual([0, 50, 100, 150, 200, 250, 300]);
  });

  test("an invalid max falls back to the minimum axis", () => {
    expect(percentScale(Number.NaN).max).toBe(150);
    expect(percentScale(-10).max).toBe(150);
  });
});

describe("forecastTicks", () => {
  const now = at(2026, 11, 26, 18);

  test("today first, then one every 10 days, up to the axis end", () => {
    const ticks = forecastTicks(now, addDays(now, 30));
    expect(ticks).toEqual([
      { t: now, current: true, hit: false },
      { t: addDays(now, 10), current: false, hit: false },
      { t: addDays(now, 20), current: false, hit: false },
      { t: addDays(now, 30), current: false, hit: false },
    ]);
  });

  test("the hit date closes the axis", () => {
    const hit = addDays(now, 12);
    const ticks = forecastTicks(now, addDays(hit, 3), hit);
    expect(ticks.map((tick) => tick.t)).toEqual([now, addDays(now, 10), hit]);
    expect(ticks[ticks.length - 1]!.hit).toBe(true);
  });

  test("a hit before the first step leaves only today and the hit", () => {
    const hit = addDays(now, 9);
    expect(forecastTicks(now, addDays(hit, 3), hit).map((tick) => tick.t)).toEqual([
      now,
      hit,
    ]);
  });

  test("a step that lands on the hit is not duplicated", () => {
    const hit = addDays(now, 30);
    const ticks = forecastTicks(now, addDays(hit, 3), hit);
    expect(ticks.map((tick) => tick.t)).toEqual([
      now,
      addDays(now, 10),
      addDays(now, 20),
      hit,
    ]);
    expect(ticks.filter((tick) => tick.hit)).toHaveLength(1);
  });

  test("an already reached limit marks today as the hit", () => {
    expect(forecastTicks(now, addDays(now, 30), now)).toEqual([
      { t: now, current: true, hit: true },
    ]);
    expect(forecastTicks(now, addDays(now, 30), now - 1_000)).toEqual([
      { t: now, current: true, hit: true },
    ]);
  });

  test("a fractional hit keeps its exact instant", () => {
    const hit = now + 12.5 * DAY;
    const ticks = forecastTicks(now, addDays(hit, 3), hit);
    expect(ticks[ticks.length - 1]!.t).toBe(hit);
  });

  test("a degenerate axis keeps just today", () => {
    expect(forecastTicks(now, now)).toEqual([{ t: now, current: true, hit: false }]);
    expect(forecastTicks(now, now - DAY)).toEqual([{ t: now, current: true, hit: false }]);
  });

  test("honors a custom step", () => {
    const ticks = forecastTicks(now, addDays(now, 21), undefined, 7);
    expect(ticks.map((tick) => tick.t)).toEqual([
      now,
      addDays(now, 7),
      addDays(now, 14),
      addDays(now, 21),
    ]);
  });
});

describe("fitCheckpoints", () => {
  const tick = (x: number, extra: { current?: boolean; hit?: boolean } = {}) => ({
    x,
    label: `d${x}`,
    current: extra.current ?? false,
    hit: extra.hit ?? false,
  });

  test("keeps checkpoints that fit", () => {
    const list = [tick(0), tick(100), tick(200, { current: true })];
    expect(fitCheckpoints(list)).toEqual(list);
  });

  test("drops an earlier checkpoint that would collide with today", () => {
    const list = [tick(0), tick(200), tick(210, { current: true })];
    expect(fitCheckpoints(list)).toEqual([tick(0), tick(210, { current: true })]);
  });

  test("the hit date wins over today", () => {
    const list = [tick(0), tick(200, { current: true }), tick(206, { hit: true })];
    expect(fitCheckpoints(list)).toEqual([tick(0), tick(206, { hit: true })]);
  });

  test("a lone hit close to today keeps only the hit", () => {
    const list = [tick(210, { current: true }), tick(213, { hit: true })];
    expect(fitCheckpoints(list)).toEqual([tick(213, { hit: true })]);
  });

  test("the hit is appended after the measured stretch", () => {
    const list = [
      tick(0),
      tick(120),
      tick(240, { current: true }),
      tick(300, { hit: true }),
    ];
    expect(fitCheckpoints(list).map((item) => item.x)).toEqual([0, 120, 240, 300]);
  });
});

describe("monotoneCurve", () => {
  test("handles empty, one and two points", () => {
    expect(monotoneCurve([])).toBe("");
    expect(monotoneCurve([{ x: 1, y: 2 }])).toBe("M1.00 2.00");
    expect(monotoneCurve([{ x: 0, y: 0 }, { x: 10, y: 5 }])).toBe("M0.00 0.00L10.00 5.00");
  });

  test("touches every point without NaN", () => {
    const path = monotoneCurve([
      { x: 0, y: 0 },
      { x: 10, y: 12 },
      { x: 20, y: 13 },
      { x: 30, y: 40 },
    ]);
    expect(path).not.toContain("NaN");
    expect(path).not.toContain("Infinity");
    expect(path).toContain("10.00 12.00");
    expect(path).toContain("30.00 40.00");
  });

  test("a zero-width segment does not divide by zero", () => {
    const path = monotoneCurve([
      { x: 0, y: 0 },
      { x: 10, y: 5 },
      { x: 10, y: 7 },
      { x: 20, y: 20 },
    ]);
    expect(path).not.toContain("NaN");
    expect(path).not.toContain("Infinity");
  });

  test("never overshoots a segment: control points stay inside its y range", () => {
    const points = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 30 },
      { x: 30, y: 32 },
      { x: 40, y: 31 },
    ];
    const path = monotoneCurve(points);
    const segments = path.match(/C[^C]+/g) ?? [];
    expect(segments.length).toBe(points.length - 1);

    let startY = points[0]!.y;
    segments.forEach((segment, index) => {
      const numbers = [...segment.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
      const [c1y, c2y, endY] = [numbers[1]!, numbers[3]!, numbers[5]!];
      const low = Math.min(startY, endY);
      const high = Math.max(startY, endY);
      for (const control of [c1y, c2y]) {
        expect(control).toBeGreaterThanOrEqual(low - 1e-6);
        expect(control).toBeLessThanOrEqual(high + 1e-6);
      }
      startY = endY;
      expect(numbers[4]).toBeCloseTo(points[index + 1]!.x, 2);
    });
  });

  test("a flat stretch stays flat", () => {
    const path = monotoneCurve([
      { x: 0, y: 10 },
      { x: 10, y: 10 },
      { x: 20, y: 30 },
    ]);
    expect(path).toContain("C3.33 10.00 6.67 10.00 10.00 10.00");
  });
});

describe("formatPercent", () => {
  test("formats a ratio for the locale", () => {
    expect(formatPercent(0.035, "en-US")).toContain("3.5");
    expect(formatPercent(0.035, "pt-BR")).toContain("3,5");
    expect(formatPercent(1, "en-US")).toContain("100");
  });

  test("an invalid ratio becomes an em dash", () => {
    expect(formatPercent(Number.NaN, "en-US")).toBe("—");
  });
});

describe("axisEnd", () => {
  const now = at(2026, 11, 26, 18);

  test("pads a few days past the crossing", () => {
    // 50 left at 5/day = 10 days away, plus 3 days of tail.
    expect(axisEnd(50, 100, 5, now)).toBe(now + 13 * DAY);
  });

  test("caps the reach at 90 days", () => {
    // 88 days away, plus the tail, would pass the cap.
    expect(axisEnd(50, 100, 50 / 88, now)).toBe(now + 90 * DAY);
  });

  test("falls back to a 30-day future without a crossing", () => {
    expect(axisEnd(10, undefined, 2, now)).toBe(now + 30 * DAY);
    expect(axisEnd(10, 100, 0, now)).toBe(now + 30 * DAY);
    // 1000 days away is outside the reach of `limitCrossing`.
    expect(axisEnd(0, 100, 0.1, now)).toBe(now + 30 * DAY);
  });

  test("an already reached limit keeps a short future", () => {
    expect(axisEnd(120, 100, 5, now)).toBe(now + 3 * DAY);
  });
});

describe("gatewayCycle", () => {
  test("keeps the key total and its budget", () => {
    expect(gatewayCycle(12.5, 100)).toEqual({ spent: 12.5, limit: 100 });
  });

  test("a key without a budget has no limit", () => {
    expect(gatewayCycle(12.5, null)).toEqual({ spent: 12.5, limit: undefined });
    expect(gatewayCycle(12.5, 0)).toEqual({ spent: 12.5, limit: undefined });
    expect(gatewayCycle(12.5, undefined)).toEqual({ spent: 12.5, limit: undefined });
  });

  test("rejects a missing, invalid or negative spend", () => {
    expect(gatewayCycle(undefined, 100)).toBeUndefined();
    expect(gatewayCycle(Number.NaN, 100)).toBeUndefined();
    expect(gatewayCycle(-1, 100)).toBeUndefined();
  });
});

describe("cost KPI percent (GUI call-site contract)", () => {
  test("the KPI and the average line use percentOf (0-100), not the raw fraction", () => {
    // $95.14 of $100.00 must read 95%, not 1%: the fraction through the
    // 0-100 formatter rounded to "1%" (the stuck-percent bug).
    expect(guiFmt.formatPercent(guiPure.cost.percentOf(95.14, 100))).toBe("95%");
    expect(guiFmt.formatPercent(guiPure.cost.percentOf(0, 100))).toBe("0%");
    // Regression guard: the raw fraction is what broke it.
    expect(guiFmt.formatPercent(95.14 / 100)).toBe("1%");
  });
});

