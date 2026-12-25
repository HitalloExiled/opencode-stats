// Parity tests for the blink-free canvas mount (svgToShapes / chartCanvas).
//
// The host fades in fresh ImageIds, and chartImage allocates one per changed
// SVG string — that fade is the chart flicker the user reported. Canvas draws
// the same geometry GPU-side with no image id, so an update redraws in place.
// The converter maps the builders' self-closing path/line/circle/rect markup
// onto the shape kinds confirmed on desktop 2.6.7 (line/polyline/roundedRect
// render nothing with guessed fields, so lines and rects become paths).
import { test, expect, mock } from "bun:test";
import { createRequire } from "module";

let canvasThrows = false;
const stubUi = {
    surface: (p: unknown) => ({ kind: "surface", p }),
    text: (s: unknown, o?: unknown) => ({ kind: "text", s, o }),
    box: (o: unknown, c?: unknown) => ({ kind: "box", o, c }),
    col: (o: unknown, c?: unknown) => ({ kind: "col", o, c }),
    row: (o: unknown, c?: unknown) => ({ kind: "row", o, c }),
    image: (p: unknown, f?: unknown) => ({ kind: "image", p, f }),
    canvas: (p: unknown, c?: unknown) => {
        if (canvasThrows) throw new Error("host has no ui.canvas");
        return { kind: "canvas", p, c };
    },
};
const req0 = createRequire(import.meta.url);
// Another gui test may have loaded charts.js first with its own ui stub (no
// canvas); drop the cached module so this file's stub wins regardless of the
// file order bun picks.
for (const key of Object.keys(req0.cache)) {
    if (key.endsWith("gui/charts.ts")) delete req0.cache[key];
}
mock.module("@opencode/ui", () => stubUi);

const req = createRequire(import.meta.url);
const charts = req("../src/gui/charts.ts") as {
    svgToShapes: (svg: string, dark?: boolean) => Array<Record<string, unknown>>;
    chartCanvas: (images: unknown, svg: string, w: number, h: number, fallback: unknown, dark?: boolean) => unknown;
    mix: (a: string, b: string, pct: number) => string;
};

function fakeImages() {
    const ids: string[] = [];
    return {
        ids,
        FromSvg(svg: string) {
            const id = `img-${ids.length}`;
            ids.push(svg);
            return id;
        },
    };
}

test("svgToShapes maps line/circle/rect markup onto confirmed kinds", () => {
    const svg =
        '<svg viewBox="0 0 10 10"><line x1="1" y1="2" x2="3" y2="4" stroke="#abc" stroke-width="1.5" stroke-dasharray="2 4"/>' +
        '<circle cx="5" cy="6" r="2" fill="#def" stroke="none"/>' +
        '<rect x="1" y="1" width="4" height="2" fill="#123"/>' +
        '<path d="M 0 0 L 1 1" stroke="#456" stroke-opacity="0.6" stroke-linecap="round"/>' +
        "<text x=\"0\" y=\"0\">skip</text></svg>";
    const shapes = charts.svgToShapes(svg);
    expect(shapes).toHaveLength(4);
    expect(shapes[0]).toEqual({ kind: "path", d: "M 1 2 L 3 4", stroke: "#abc", strokeWidth: 1.5, dash: [2, 4] });
    expect(shapes[1]).toEqual({ kind: "circle", center: [5, 6], radius: 2, fill: "#def" });
    expect(shapes[2]).toEqual({ kind: "path", d: "M 1 1 L 5 1 L 5 3 L 1 3 Z", fill: "#123" });
    expect(shapes[3]).toEqual({
        kind: "path",
        d: "M 0 0 L 1 1",
        stroke: "#456",
        opacity: 0.6,
        cap: "round",
    });
});

test("svgToShapes skips non-finite geometry and non-shape tags", () => {
    expect(charts.svgToShapes("")).toEqual([]);
    expect(charts.svgToShapes(undefined as unknown as string)).toEqual([]);
    expect(charts.svgToShapes('<line x1="a" y1="1" x2="2" y2="3"/>')).toEqual([]);
    expect(charts.svgToShapes('<svg><g stroke="x"></g></svg>')).toEqual([]);
});

test("chartCanvas draws canvas when the host has ui.canvas", () => {
    canvasThrows = false;
    const node = charts.chartCanvas(fakeImages(), '<path d="M 0 0 L 4 4" stroke="#111"/>', 40, 20, null);
    expect(node).toMatchObject({ kind: "canvas" });
    expect((node as { p: { viewBox: number[]; shapes: unknown[] } }).p.viewBox).toEqual([40, 20]);
});

test("chartCanvas falls back to the image when the host refuses canvas", () => {
    canvasThrows = true;
    const images = fakeImages();
    const node = charts.chartCanvas(images, '<path d="M 0 0 L 4 4" stroke="#111"/>', 40, 20, null);
    expect(node).toMatchObject({ kind: "image" });
    expect(images.ids).toHaveLength(1);
    canvasThrows = false;
});

test("chartCanvas falls back over the shape cap", () => {
    const many = Array.from({ length: 2049 }, (_, i) => `<line x1="0" y1="${i}" x2="4" y2="${i}"/>`).join("");
    const images = fakeImages();
    const node = charts.chartCanvas(images, many, 40, 20, null);
    expect(node).toMatchObject({ kind: "image" });
});

// Canvas ignores fill-opacity/opacity on fills (probe s7-probe4), so the
// converter bakes the transparency into an opaque blend over the card bg.
test("svgToShapes bakes fill-opacity into an opaque blend over the card", () => {
    const shapes = charts.svgToShapes('<path d="M 0 0 H 4" fill="#4b7cc9" fill-opacity="0.12"/>', false);
    expect(shapes[0]!.fill).toBe(charts.mix("#4b7cc9", "#f2f2f2", 0.12));
    expect(shapes[0]).not.toHaveProperty("fillOpacity");
});

test("svgToShapes bakes a fill-only opacity and keeps stroke opacity", () => {
    const fillOnly = charts.svgToShapes('<rect x="0" y="0" width="2" height="2" fill="#eeeeee" opacity="0.5"/>', false);
    expect(fillOnly[0]!.fill).toBe(charts.mix("#eeeeee", "#f2f2f2", 0.5));
    expect(fillOnly[0]).not.toHaveProperty("opacity");
    const strokeOnly = charts.svgToShapes('<line x1="0" y1="0" x2="4" y2="4" stroke="#dfdfdf" opacity="0.7"/>', false);
    expect(strokeOnly[0]!.opacity).toBe(0.7);
    expect(strokeOnly[0]).not.toHaveProperty("fill");
});

test("chartCanvas falls back to the image for url(#…) gradient/pattern fills", () => {
    canvasThrows = false;
    const images = fakeImages();
    const node = charts.chartCanvas(images, '<path d="M 0 0 H 4" fill="url(#cost-area)"/>', 40, 20, null);
    expect(node).toMatchObject({ kind: "image" });
    expect(images.ids).toHaveLength(1);
});

// The context chart wraps its plot in <g transform="translate(CTX_LEFT CTX_TOP)">
// while the axis grid lives outside the group. The canvas has no per-shape
// transform, so the converter must bake the group offset into the shapes inside
// it — otherwise the plot lands offset from the gridlines (the misaligned chart).
test("svgToShapes bakes a <g transform=translate> offset and restores it after </g>", () => {
    const svg =
        '<svg viewBox="0 0 100 50">' +
        '<line x1="1" y1="2" x2="3" y2="4" stroke="#aaa"/>' +
        '<g transform="translate(34 10)">' +
        '<path d="M0 0 L10 20" stroke="#111"/>' +
        '<circle cx="5" cy="6" r="2" fill="#def" stroke="none"/>' +
        "</g>" +
        '<line x1="1" y1="2" x2="3" y2="4" stroke="#bbb"/>' +
        "</svg>";
    const shapes = charts.svgToShapes(svg);
    expect(shapes).toHaveLength(4);
    // Before the group: unchanged.
    expect(shapes[0]!.d).toBe("M 1 2 L 3 4");
    // Inside the group: path offset by (34, 10) -> M34 10 L44 30.
    expect(shapes[1]!.d).toBe("M34 10 L44 30");
    // Inside the group: circle offset -> center (5+34, 6+10).
    expect(shapes[2]!.center).toEqual([39, 16]);
    // After </g>: offset popped, unchanged.
    expect(shapes[3]!.d).toBe("M 1 2 L 3 4");
});