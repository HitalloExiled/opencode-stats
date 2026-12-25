// Gate tests for the rate chart slide clock (the stranded-frame fix).
//
// The chart draws the transcript step points AND the live buffer samples, but
// step points only reach the buffer while the session is busy — the turn's
// final step (pushed as the session flips idle) never lands there. The old gate
// scanned only the buffer, so once the session went idle it missed that final
// positive point, stopped the 33 ms clock while it was still drawn, and
// stranded the frame (Rafael's clip, 2026-12-18). The fix records the newest
// positive time at render (charts.lastPositiveTime) and the gate checks it
// first (charts.hasPointInView), with the buffer scan kept as fallback.
//
// The gui modules require `@opencode/ui`, which only the desktop host provides,
// so the test stubs it before loading charts.js.

import { test, expect, mock } from "bun:test";
import { createRequire } from "module";

const stubUi = {
    surface: (props: unknown) => ({ kind: "surface", props }),
    text: (s: unknown, o?: unknown) => ({ kind: "text", s, o }),
    box: (o: unknown, c?: unknown) => ({ kind: "box", o, c }),
    col: (o: unknown, c?: unknown) => ({ kind: "col", o, c }),
    row: (o: unknown, c?: unknown) => ({ kind: "row", o, c }),
    pill: (p: unknown) => ({ kind: "pill", p }),
    button: (p: unknown) => ({ kind: "button", p }),
};
mock.module("@opencode/ui", () => stubUi);

const req = createRequire(import.meta.url);

const charts = req("../src/gui/charts.ts") as {
    lastPositiveTime: (sessionSamples: unknown[], liveSamples: unknown[]) => number | undefined;
    hasPointInView: (lastPositiveT: number | undefined, liveSamples: unknown[], t0: number, now: number) => boolean;
    rateModel: (args: unknown) => {
        points: { sample: { t: number; value: number; stepID?: string } }[];
    };
    rateSurfaceNode: (images: unknown, args: unknown) => unknown;
    rateRaster: (buf: Uint8Array, w: number, h: number, g: unknown, dark: boolean) => void;
    slideRate: (now: number) => boolean;
};

function fakeImages() {
    const uploads: Uint8Array[] = [];
    return {
        uploads,
        CreateSurface: () => 42,
        UpdateRgba: (_id: number, buf: Uint8Array) => {
            uploads.push(Uint8Array.from(buf));
        },
        Release: () => {},
    };
}

test("lastPositiveTime is the max positive time across both drawn sets", () => {
    const sessionSamples = [
        { t: 100, value: 50, kind: "step" },
        { t: 300, value: 0, kind: "step" }, // zero: not positive
        { t: 200, value: 120, kind: "step" },
    ];
    const liveSamples = [
        { t: 150, value: 30, kind: "live" },
        { t: 400, value: -1, kind: "live" }, // negative: not positive
    ];
    expect(charts.lastPositiveTime(sessionSamples, liveSamples)).toBe(200);
    // Each set alone works too (the buffer is all the old gate saw).
    expect(charts.lastPositiveTime([], liveSamples)).toBe(150);
    expect(charts.lastPositiveTime(sessionSamples, [])).toBe(200);
});

test("lastPositiveTime ignores non-positive and non-finite samples", () => {
    expect(charts.lastPositiveTime([], [])).toBeUndefined();
    expect(
        charts.lastPositiveTime(
            [{ t: 10, value: 0 }, { t: 20, value: Number.NaN }],
            [{ t: 30, value: Number.POSITIVE_INFINITY }],
        ),
    ).toBeUndefined();
    // A positive value with a non-finite time does not win.
    expect(
        charts.lastPositiveTime([{ t: 5, value: 10 }, { t: Number.NaN, value: 99 }], []),
    ).toBe(5);
});

test("the gate keeps sliding while a recorded positive is in the window — even with an empty buffer", () => {
    // The stranded-frame scenario: the turn's final step point lives only in
    // the transcript (the buffer never received it — the session went idle).
    const t0 = 1_000_000;
    const now = t0 + 60_000;
    expect(charts.hasPointInView(now - 30_000, [], t0, now)).toBe(true);
    // A recorded positive ahead of the clock counts too: the chart extends the
    // window to the newest sample, so the point is drawn.
    expect(charts.hasPointInView(now + 5_000, [], t0, now)).toBe(true);
});

test("the gate stops once the recorded positive leaves the window", () => {
    const t0 = 1_000_000;
    const now = t0 + 60_000;
    expect(charts.hasPointInView(t0 - 1, [], t0, now)).toBe(false);
    // Nothing recorded and nothing positive in the buffer: stay stopped.
    expect(charts.hasPointInView(undefined, [], t0, now)).toBe(false);
    expect(
        charts.hasPointInView(undefined, [{ t: t0 + 10, value: 0, kind: "live" }], t0, now),
    ).toBe(false);
});

test("the gate falls back to the buffer scan when nothing was recorded", () => {
    const t0 = 1_000_000;
    const now = t0 + 60_000;
    const liveSamples = [
        { t: t0 - 5, value: 40, kind: "live" }, // older than the window
        { t: t0 + 10_000, value: 0, kind: "live" }, // zero
        { t: t0 + 20_000, value: 25, kind: "live" }, // positive inside
    ];
    expect(charts.hasPointInView(undefined, liveSamples, t0, now)).toBe(true);
});

test("rateModel draws a step point the live buffer never received", () => {
    // Parity pin for the divergence the gate must cover: with the session idle,
    // the final step point is drawn from the transcript while the buffer — what
    // the old gate scanned — is empty.
    const now = 1_700_000_000_000;
    const step = { t: now - 30_000, value: 200, kind: "step", stepID: "s-final" };
    const g = charts.rateModel({
        sessionSamples: [step],
        liveSamples: [],
        live: false,
        range: "1m",
        width: 400,
        fmt: { formatRate: (v: number) => String(Math.round(v)), formatClock: () => "00:00" },
        labels: { avg: "avg" },
        dark: false,
        now,
    });
    expect(g.points.some((p) => p.sample.stepID === "s-final" && p.sample.value === 200)).toBe(true);
    // The recorded newest positive is exactly that point's time: the gate stays
    // open until it leaves the window.
    expect(charts.lastPositiveTime([step], [])).toBe(step.t);
    const t0 = now - 60_000;
    expect(charts.hasPointInView(step.t, [], t0, now)).toBe(true);
    expect(charts.hasPointInView(step.t, [], step.t + 1, now)).toBe(false);
});

test("the stop tick rasterizes the clean window: the exited point's pixels are gone", () => {
    // The stranded-frame geometry at the flip: the newest positive point
    // slides to the plot's left edge and leaves the window. The last tick
    // that drew it ran with the dot straddling the edge, and once the gate
    // flips the loop stops — an idle session never re-renders, so without a
    // final raster the frozen frame keeps the dot (Rafael, 2026-12-18:
    // "o bug persiste"). The stop tick calls slideRate once; the model key
    // changes (the point left the visible set), so it rasterizes and uploads
    // the clean window instead of stranding the dot.
    const now0 = 1_700_000_000_000;
    const stepT = now0 - 59_000; // 1 s inside the 1 m window at the render
    const args = {
        sessionSamples: [{ t: stepT, value: 120, kind: "step", stepID: "s-1" }],
        liveSamples: [],
        live: false,
        range: "1m",
        width: 400,
        fmt: { formatRate: (v: number) => String(Math.round(v)), formatClock: () => "00:00" },
        labels: { avg: "avg" },
        dark: false,
        now: now0,
    };
    const images = fakeImages();
    charts.rateSurfaceNode(images, args);
    expect(images.uploads.length).toBe(1); // the render's frame

    const flip = stepT + 60_000 + 33; // the point just left the window
    // The last tick before the flip draws the dot straddling the left edge.
    expect(charts.slideRate(flip - 33)).toBe(true);
    const stranded = images.uploads[images.uploads.length - 1]!;
    // The stop tick's final raster: the window without the point.
    expect(charts.slideRate(flip)).toBe(true);
    const clean = images.uploads[images.uploads.length - 1]!;
    expect(clean.length).toBe(stranded.length);
    // Parity: the clean frame equals a full raster of the flipped window...
    const g = charts.rateModel({ ...args, now: flip });
    const ref = new Uint8Array(clean.length);
    charts.rateRaster(ref, 400, 108, g, false);
    let refEqual = 0;
    for (let i = 0; i < ref.length; i++) if (ref[i] === clean[i]) refEqual++;
    expect(refEqual / ref.length).toBe(1);
    // ...and it differs from the stranded frame: the dot (and the average
    // line it kept) cleared.
    let diff = 0;
    for (let i = 0; i < stranded.length; i++) if (stranded[i] !== clean[i]) diff++;
    expect(diff).toBeGreaterThan(0);
});