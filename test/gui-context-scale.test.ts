/**
 * Pinned Y-scale for the Context chart (gui/charts.js `contextSvg`).
 *
 * The chart windows by request count (`requestWindow`), so a new request
 * entering the window can drop the series' historical peak out of the window.
 * The caller pins the scale to the highest `tokenScale` seen this mount — a
 * valid positive number even with no samples (tokenScale(0) is the floor) — so
 * the chart keeps its geometry across window cuts. There is no windowed-max
 * fallback: the pin is the single source of the Y axis (Rafael, 2026-12-24).
 */
import { test, expect, mock } from "bun:test";
import { createRequire } from "module";

const stubUi = {
    surface: (p: unknown) => ({ kind: "surface", p }),
    text: (s: unknown, o?: unknown) => ({ kind: "text", s, o }),
    box: (o: unknown, c?: unknown) => ({ kind: "box", o, c }),
    col: (o: unknown, c?: unknown) => ({ kind: "col", o, c }),
    row: (o: unknown, c?: unknown) => ({ kind: "row", o, c }),
    image: (p: unknown, f?: unknown) => ({ kind: "image", p, f }),
    canvas: (p: unknown, c?: unknown) => ({ kind: "canvas", p, c }),
};
const req0 = createRequire(import.meta.url);
for (const key of Object.keys(req0.cache)) {
    if (key.endsWith("gui/charts.ts")) delete req0.cache[key];
}
mock.module("@opencode/ui", () => stubUi);

const req = createRequire(import.meta.url);
const charts = req("../src/gui/charts.ts") as {
    contextSvg: (opts: Record<string, unknown>) => string;
};

type Sample = { t: number; value: number };

function sample(t: number, value: number): Sample {
    return { t, value };
}

function build(samples: Sample[], extra: Record<string, unknown> = {}) {
    return charts.contextSvg({
        samples,
        checkpoints: [],
        windowSize: 3,
        width: 800,
        fmt: {
            formatTokens: (n: number) =>
                n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)),
        },
        labels: { noSamples: "no samples", firstRequest: "first", lastRequest: "last" },
        dark: true,
        ...extra,
    });
}

test("pinned scaleMax keeps the axis labels across a window cut", () => {
    // Peak 150k at t=0 drops out of the window when the 4th request enters.
    const before = build([sample(0, 150_000), sample(1, 55_000), sample(2, 60_000)], {
        scaleMax: 200_000,
    });
    const after = build([sample(1, 55_000), sample(2, 60_000), sample(3, 62_000)], {
        scaleMax: 200_000,
    });
    // The top gridline label (tokenScale(150k) = 200k) stays on both.
    expect(before).toContain("200k");
    expect(after).toContain("200k");
});

test("the axis follows the pinned scale, not the windowed max", () => {
    // Peak 150k, but the pin is 100k: the axis shows the pin (100k), not the
    // windowed max (tokenScale(150k) = 200k) — the fallback is gone.
    const svg = build([sample(0, 150_000), sample(1, 55_000), sample(2, 60_000)], {
        scaleMax: 100_000,
    });
    expect(svg).toContain("100k");
    expect(svg).not.toContain("200k");
});