// Parity test for the rate-chart live surface.
//
// The slide path (charts.slideRate) rasterizes the whole frame at the current
// window each tick (the buffer is cleared and redrawn, so the dashed grid and
// average line never accumulate — an earlier incremental scroll blended the
// previous tick's dashes into the new gaps and merged them). A slid frame must
// match a full raster, a sub-pixel tick must upload nothing, and renders must
// build fresh node objects — the host throws when a node from an earlier render
// is reused — while the surface id persists and an unchanged model uploads
// nothing.
//
// The gui modules require `@opencode/ui`, which only the desktop host provides,
// so the test stubs it before loading charts.js. The sample data sits inside the
// window with margins on both edges, so the window filter keeps the visible set
// identical across slide ticks and the model key does not change.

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
// Fresh charts instance: the surface slots are module-level state and this test
// pins the FIRST surface creation (creates === 1). A sibling gui test may have
// loaded charts.ts already (the require cache is shared across files), so drop
// it from the cache first — the same isolation gui-context-scale /
// gui-svg-shapes use. Without it the slot can pre-exist and creates stays 0.
const req0 = createRequire(import.meta.url);
for (const key of Object.keys(req0.cache)) {
    if (key.endsWith("gui/charts.ts")) delete req0.cache[key];
}
mock.module("@opencode/ui", () => stubUi);

const req = createRequire(import.meta.url);

const charts = req("../src/gui/charts.ts") as {
    rateModel: (args: unknown) => { w: number; pw: number };
    rateRaster: (buf: Uint8Array, w: number, h: number, g: unknown, dark: boolean) => void;
    rateSurfaceNode: (images: unknown, args: unknown) => unknown;
    slideRate: (now: number) => boolean;
};

function fakeImages() {
    const uploads: Uint8Array[] = [];
    const counters = { creates: 0 };
    return {
        uploads,
        counters,
        CreateSurface: () => {
            counters.creates++;
            return 42;
        },
        UpdateRgba: (_id: number, buf: Uint8Array) => {
            uploads.push(Uint8Array.from(buf));
        },
        Release: () => {},
    };
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
    let equal = 0;
    for (let i = 0; i < a.length; i++) if (a[i] === b[i]) equal++;
    return equal / a.length;
}

test("a slide tick scrolls and matches a full raster; sub-pixel ticks upload nothing", () => {
    const now = 1_700_000_000_000;
    const samples: { t: number; value: number; kind: string; stepID?: string }[] = [];
    // A ramp spanning the window with ~1.9 s margins on both edges (area fill
    // active, and the margins exceed the total slide of the ticks below so the
    // window filter keeps the visible set identical: the scroll path runs).
    for (let i = 0; i < 58; i++) {
        samples.push({ t: now - 58_100 + i * 1_000, value: 10 + i * 2, kind: "live" });
    }
    samples.push({ t: now - 20_000, value: 50, kind: "step", stepID: "s1" });
    const fmt = { formatRate: (v: number) => String(Math.round(v)), formatClock: () => "00:00" };
    const base = {
        sessionSamples: samples,
        liveSamples: [],
        live: false,
        range: "1m",
        width: 400,
        fmt,
        labels: { avg: "avg" },
        dark: false,
    };

    const g1 = charts.rateModel({ ...base, now });
    // Two pixels of slide: dt = 2 / pxPerMs.
    const shiftMs = (2 * 60_000) / g1.pw;

    const images = fakeImages();
    const node1 = charts.rateSurfaceNode(images, { ...base, now });
    expect(images.uploads.length).toBe(1);
    // Renders build fresh node objects (the host forbids reuse); the surface
    // id persists and an unchanged model uploads nothing.
    const node2 = charts.rateSurfaceNode(images, { ...base, now });
    expect(node2).not.toBe(node1);
    expect(images.counters.creates).toBe(1);
    expect(images.uploads.length).toBe(1);

    // One slide tick of exactly 2 px: a full raster, one upload.
    expect(charts.slideRate(now + shiftMs)).toBe(true);
    expect(images.uploads.length).toBe(2);
    const scrolled = images.uploads[1]!;
    // The slide actually moved pixels (not a no-op frame).
    expect(sameBytes(scrolled, images.uploads[0]!)).toBeLessThan(0.999);

    const w = g1.w;
    const h = images.uploads[0]!.length / (w * 4);
    const full = new Uint8Array(w * h * 4);
    charts.rateRaster(full, w, h, charts.rateModel({ ...base, now: now + shiftMs }), false);
    expect(sameBytes(scrolled, full)).toBeGreaterThan(0.95);

    // Less than one pixel of time: nothing moves, nothing uploads.
    expect(charts.slideRate(now + shiftMs + 0.5 / (g1.pw / 60_000))).toBe(false);
    expect(images.uploads.length).toBe(2);

    // Three one-pixel ticks each raster a full frame.
    for (let i = 1; i <= 3; i++) {
        expect(charts.slideRate(now + shiftMs + (i * 60_000) / g1.pw)).toBe(true);
    }
    expect(images.uploads.length).toBe(5);
    const scrolled3 = images.uploads[4]!;
    const now5 = now + shiftMs + (3 * 60_000) / g1.pw;
    const full5 = new Uint8Array(w * h * 4);
    charts.rateRaster(full5, w, h, charts.rateModel({ ...base, now: now5 }), false);
    expect(sameBytes(scrolled3, full5)).toBeGreaterThan(0.95);

    // A data/range change forces the full raster again; the slot (and its id)
    // persists across the range change (same size).
    charts.rateSurfaceNode(images, { ...base, range: "3m", now: now5 });
    expect(images.uploads.length).toBe(6);
    expect(images.counters.creates).toBe(1);
});