// Parity test for the incremental rate-chart surface: a slide tick scrolls the
// buffer (memmove) and rasterizes only the uncovered columns, while a full
// raster rebuilds everything. The two must produce the same pixels (up to the
// few columns where a polyline's antialiased ends differ), and a tick that
// moves less than one pixel must upload nothing.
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

const charts = req("../gui/charts.js") as {
    rateModel: (args: unknown) => { w: number; pw: number };
    rateRaster: (buf: Uint8Array, w: number, h: number, g: unknown, dark: boolean) => void;
    rateSurfaceNode: (images: unknown, args: unknown) => unknown;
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

test("a slide tick scrolls and matches a full raster; sub-pixel ticks upload nothing", () => {
    const now = 1_700_000_000_000;
    const samples: { t: number; value: number; kind: string; stepID?: string }[] = [];
    // A ramp spanning the whole 1m window (area fill active) plus one step dot.
    for (let i = 0; i < 40; i++) {
        samples.push({ t: now - 60_000 + i * 1_500, value: 10 + i * 2, kind: "live" });
    }
    samples.push({ t: now - 30_000, value: 50, kind: "step", stepID: "s1" });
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
    // One pixel of scroll in milliseconds: window = 60 s over g1.pw pixels.
    const shiftMs = 3 / (g1.pw / 60_000);

    const images = fakeImages();
    charts.rateSurfaceNode(images, { ...base, now });
    charts.rateSurfaceNode(images, { ...base, now: now + shiftMs });
    expect(images.uploads.length).toBe(2);

    const w = g1.w;
    const h = images.uploads[0]!.length / (w * 4);
    const scrolled = images.uploads[1]!;
    const g2 = charts.rateModel({ ...base, now: now + shiftMs });
    const full = new Uint8Array(w * h * 4);
    charts.rateRaster(full, w, h, g2, false);

    let equal = 0;
    for (let i = 0; i < scrolled.length; i++) {
        if (scrolled[i] === full[i]) equal++;
    }
    expect(equal / scrolled.length).toBeGreaterThan(0.95);

    // Less than a pixel of time: nothing moves, nothing uploads.
    charts.rateSurfaceNode(images, { ...base, now: now + shiftMs + 1 });
    expect(images.uploads.length).toBe(2);

    // A data/range change forces the full raster again.
    charts.rateSurfaceNode(images, { ...base, range: "3m", now: now + shiftMs });
    expect(images.uploads.length).toBe(3);
});