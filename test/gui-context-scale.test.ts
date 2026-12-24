/**
 * Pinned Y-scale for the Context chart (gui/charts.js `contextSvg`).
 *
 * The chart windows by request count (`requestWindow`), so a new request
 * entering the window can drop the series' historical peak out of the
 * window. When the scale was recomputed from the windowed max on every
 * render, the area visibly jumped (measured: 6/281 frames in a real
 * recording). The caller pins the scale to the highest `tokenScale` seen
 * this mount, so the chart keeps its geometry across window cuts.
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
    if (key.endsWith("gui/charts.js")) delete req0.cache[key];
}
mock.module("@opencode/ui", () => stubUi);

const req = createRequire(import.meta.url);
const charts = req("../gui/charts.js") as {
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
    const before = build([sample(0, 150_000), sample(1, 55_000), sample(2, 60_000)]);
    const after = build([sample(1, 55_000), sample(2, 60_000), sample(3, 62_000)], {
        scaleMax: 200_000,
    });
    // The top gridline label (tokenScale(150k) = 200k) stays on both.
    expect(before).toContain("200k");
    expect(after).toContain("200k");
});

test("without a pinned scale the axis follows the windowed max", () => {
    const svg = build([sample(0, 150_000), sample(1, 55_000), sample(2, 60_000)]);
    expect(svg).toContain("200k");
    const cut = build([sample(1, 55_000), sample(2, 60_000), sample(3, 62_000)]);
    // tokenScale(62k) = 100k — the axis drops without the pin (the old flicker).
    expect(cut).toContain("100k");
    expect(cut).not.toContain("200k");
});

test("an invalid pinned scale falls back to the windowed max", () => {
    const svg = build([sample(0, 150_000), sample(1, 55_000), sample(2, 60_000)], {
        scaleMax: 0,
    });
    expect(svg).toContain("200k");
});
