// Chart SVG builders (Psychoscript port of src/gui/gauge.tsx, chart.tsx,
// context-chart.tsx and the cost-chart.tsx plot half).
//
// The Rune window has no DOM, so every chart is built as an SVG string,
// handed to `Images.FromSvg` and rendered through `ui.image`. The legacy's
// CSS variables become per-theme literals: the `--stats-*` palette and the
// `--v2-*` tokens they resolve to (verified against the theme tokens, both
// schemes). The `color-mix` blends are computed with a small RGB mix helper.
//
// The per-tick charts (gauge and rate history) instead rasterize into one
// live `ui.surface` (`Images.CreateSurface` + `UpdateRgba`): a changed svg
// allocates a new ImageId every tick, and a renderer that fades fresh ids in
// blinks the chart once per tick (recordings showed exactly that). The
// surface id is allocated once and updated in place; the axis texts are
// pinned DOM nodes over it. Degradation: the raster is 1x — the contract
// exposes no device-pixel ratio, so hidpi hosts upscale the frame slightly.
//
// Geometry is the legacy's, pixel for pixel (viewBox, margins, radii, stroke
// widths). The ResizeObserver that made the legacy charts follow the card
// width is gone — the caller passes the panel's width instead (accepted
// degradation: charts redraw at the panel width, not continuously).
//
// The gauge's aria-label and the checkpoint `<title>` tooltips do not survive
// the image pipeline; the caller passes the label strings it needs and the
// checkpoint marks stay visual-only.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    // `ui.canvas` is a runtime feature (contract 1.22+, verified on desktop
    // 2.6.7) that the 1.21 ambient declarations do not list yet; the cast adds
    // it without dropping the rest of the UiLibrary typing.
    const ui = require("@opencode/ui") as UiLibrary & { canvas(props: any, fallback?: any): any };
    const { history, cost } = require("./pure");

    const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    const DAY_MS = 86_400_000;

    /** Round a coordinate the way the legacy's `toFixed(2)` did. */
    function f2(value: number): string {
        return Number.isFinite(value) ? value.toFixed(2) : "0";
    }

    /* ---------- SVG element factories ---------- */

    /**
     * Minimal SVG element factories: the chart builders describe geometry only and
     * one place owns tag/attribute serialization (numbers: integers verbatim,
     * decimals through f2; undefined attributes are skipped). `children === null`
     * self-closes the element. Values are not escaped — inputs are controlled
     * (palette colors, numbers, i18n strings). Maintenance win: palettes, fonts
     * and rounding live here, not repeated per builder (Rafael, 2026-12-18).
     */
    function el(tag: string, at: Record<string, string | number | undefined | null>, children: string | null = null): string {
        let out = `<${tag}`;
        for (const key of Object.keys(at)) {
            const value = at[key];
            if (value === undefined || value === null) continue;
            const rendered = typeof value === "number" ? (Number.isInteger(value) ? String(value) : f2(value)) : value;
            out += ` ${key}="${rendered}"`;
        }
        return children === null ? `${out}/>` : `${out}>${children}</${tag}>`;
    }

    /** The chart root: xmlns, viewBox and aspect policy, optional a11y label. */
    function svgRoot(w: number, h: number, aspect: string | undefined, children: string, aria?: string): string {
        return el(
            "svg",
            {
                xmlns: "http://www.w3.org/2000/svg",
                viewBox: `0 0 ${w} ${h}`,
                preserveAspectRatio: aspect,
                role: aria === undefined ? undefined : "img",
                "aria-label": aria,
            },
            children,
        );
    }

    /** Text with the chart font stack and the 8px axis size as defaults. */
    function textEl(at: Record<string, string | number>, content: string): string {
        return el("text", { "font-family": FONT, "font-size": 8, ...at }, content);
    }

    /**
     * The chart palette per theme: the legacy `--stats-*` variables and the
     * `--v2-*` tokens they resolve to, both schemes (dark first).
     */
    function palette(dark: boolean) {
        return {
            input: "#4b7cc9",
            reason: "#b49cff",
            cache: "#7c7c7c",
            output: dark ? "#a2bcff" : "#3b5cf6",
            tools: dark ? "#f2cf76" : "#cb9f34",
            ok: dark ? "#6bd586" : "#198b43",
            error: dark ? "#f17471" : "#b82d35",
            run: dark ? "#7698fd" : "#3250df",
            card: dark ? "#3a3a3a" : "#f2f2f2",
            band: dark ? "#5c5c5c" : "#eeeeee",
            text: dark ? "#f2f2f2" : "#161616",
            muted: dark ? "#aeaeae" : "#5c5c5c",
            faint: "#808080",
            borderMuted: dark ? "#494949" : "#dfdfdf",
            borderStrong: dark ? "#616161" : "#c2c2c2",
        };
    }

    /** Linear RGB mix, like `color-mix(in srgb, a pct, b)`: `pct` share of `a`. */
    function mix(a: string, b: string, pct: number): string {
        const pa = parseInt(a.slice(1), 16);
        const pb = parseInt(b.slice(1), 16);
        const r = Math.round(((pa >> 16) & 255) * pct + ((pb >> 16) & 255) * (1 - pct));
        const g = Math.round(((pa >> 8) & 255) * pct + ((pb >> 8) & 255) * (1 - pct));
        const bl = Math.round((pa & 255) * pct + (pb & 255) * (1 - pct));
        return `#${((r << 16) | (g << 8) | bl).toString(16).padStart(6, "0")}`;
    }

    /** The forecast/end-dot blends of the cost card (55/45 and 45/55). */
    function costBlends(dark: boolean) {
        const p = palette(dark);
        return {
            forecast: mix(p.output, p.tools, 0.55),
            endDot: mix(p.output, p.tools, 0.45),
        };
    }

    /* ---------- gauge ---------- */

    const GAUGE_CX = 80;
    const GAUGE_CY = 78;
    const GAUGE_R = 60;
    const GAUGE_ARC = `M ${GAUGE_CX - GAUGE_R} ${GAUGE_CY} A ${GAUGE_R} ${GAUGE_R} 0 0 1 ${GAUGE_CX + GAUGE_R} ${GAUGE_CY}`;

    /**
     * The gauge's ratios and end dot, shared by the SVG and the raster paths.
     * `point(r)` is the position on the arc at ratio `r`, in viewBox units.
     */
    function gaugeModel({ value, average, max }: { value?: number | undefined; average?: number | undefined; max: number }) {
        const ratio =
            value === undefined || !Number.isFinite(value) || max <= 0
                ? 0
                : Math.min(1, Math.max(0, value / max));
        const avgRatio =
            average === undefined || !Number.isFinite(average) || max <= 0
                ? undefined
                : Math.min(1, Math.max(0, average / max));
        const point = (ratioValue: number) => {
            const theta = Math.PI * (1 - ratioValue);
            return {
                x: GAUGE_CX + GAUGE_R * Math.cos(theta),
                y: GAUGE_CY - GAUGE_R * Math.sin(theta),
            };
        };
        return {
            ratio,
            avgRatio,
            point,
            dot: value === undefined || !Number.isFinite(value) ? undefined : point(ratio),
        };
    }

    /**
     * The radial tok/s gauge: track, value arc, the session average tick and the
     * current value in the center. `fmt` formats the number; `unit` is the small
     * caption under it (uppercased like the legacy CSS); `aria` the accessible
     * label the image pipeline drops (kept for parity of the call sites).
     */
    function gaugeSvg({ value, average, max, unit, aria, fmt, dark }: { value?: number; average?: number; max: number; unit: string; aria?: string; fmt: any; dark: boolean }) {
        const p = palette(dark);
        const m = gaugeModel({ value, average, max });
        const number = value === undefined || !Number.isFinite(value) ? "—" : fmt.formatRate(value);

        const kids: string[] = [
            el("path", { d: GAUGE_ARC, fill: "none", stroke: p.borderStrong, "stroke-width": 11, "stroke-linecap": "round", pathLength: 100 }),
            el("path", { d: GAUGE_ARC, fill: "none", stroke: p.output, "stroke-width": 11, "stroke-linecap": "round", pathLength: 100, "stroke-dasharray": `${f2(m.ratio * 100)} 100` }),
        ];
        if (m.avgRatio !== undefined) {
            const theta = Math.PI * (1 - m.avgRatio);
            const inner = GAUGE_R - 9;
            const outer = GAUGE_R + 9;
            kids.push(el("line", {
                x1: GAUGE_CX + inner * Math.cos(theta),
                y1: GAUGE_CY - inner * Math.sin(theta),
                x2: GAUGE_CX + outer * Math.cos(theta),
                y2: GAUGE_CY - outer * Math.sin(theta),
                stroke: p.muted, "stroke-width": 1.4, "stroke-linecap": "round",
            }));
        }
        if (m.dot) kids.push(el("circle", { cx: m.dot.x, cy: m.dot.y, r: 3.2, fill: p.output }));
        kids.push(textEl({ x: GAUGE_CX, y: 70, "text-anchor": "middle", "font-size": 27, "font-weight": 720, "letter-spacing": "-0.8", fill: p.text }, number));
        kids.push(textEl({ x: GAUGE_CX, y: 86, "text-anchor": "middle", "font-size": 10, "font-weight": 600, "letter-spacing": "0.5", fill: p.faint }, unit.toUpperCase()));
        return svgRoot(160, 100, "xMidYMid meet", kids.join(""), aria);
    }

    /* ---------- rate history ---------- */

    const RATE_H = 108;
    const RATE_LEFT = 28;
    const RATE_RIGHT = 8;
    const RATE_TOP = 8;
    const RATE_BOTTOM = 18;
    const RATE_PH = RATE_H - RATE_TOP - RATE_BOTTOM;
    const RATE_MIN_WIDTH = RATE_LEFT + RATE_RIGHT + 24;

    /** Minutes spanned by each sliding window, keyed by its range label. */
    const WINDOW_MINUTES: Record<string, number> = { "1m": 1, "3m": 3, "5m": 5 };

    /**
     * The rate chart's geometry, shared by the SVG and the raster paths: merged
     * samples, the sliding window, the normalized points and the average line.
     * Merges the exact step points of the whole session with the live samples,
     * fills the idle gaps with a flat zero baseline and extends the line to the
     * right edge when the session is idle.
     */
    function rateModel({ sessionSamples, liveSamples, live, range, width, now }: { sessionSamples: any[]; liveSamples: any[]; live: boolean; range: string; width: number; now: number }) {
        const w = Math.max(RATE_MIN_WIDTH, Math.round(width));
        const pw = Math.max(1, w - RATE_LEFT - RATE_RIGHT);

        const merged = history.fillIdleGaps(
            [...sessionSamples, ...liveSamples].sort((a: any, b: any) => a.t - b.t || (a.kind === "step" ? 1 : -1)),
        );
        // The window slides with real time; a newest sample ahead of the clock
        // (data arriving after a pause) jumps it — the legacy's re-sync effect.
        // After a turn ends the window keeps sliding until the last positive point
        // leaves it (the 33 ms slide clock's hasPoint gate stops there), then the
        // chart freezes on its final frame.
        const lastT = merged.length > 0 ? merged[merged.length - 1].t : undefined;
        const t1 = Number.isFinite(lastT) && lastT > now ? lastT : now;
        const t0 = t1 - (WINDOW_MINUTES[range] ?? 5) * 60_000;

        const visible = merged.filter(
            (sample: any) => sample.t >= t0 && sample.t <= t1 && Number.isFinite(sample.value),
        );
        const scaleMax = history.chartScale(history.maxValue(visible) ?? 0);
        const average = history.averageValue(visible);

        let points = history.normalizeSeries(visible, t0, t1, Math.max(1, scaleMax));
        // Idle: drop to zero at the last sample and stay flat to the right edge,
        // so a stopped session reads as stopped instead of decaying toward zero.
        if (!live && points.length > 0) {
            const last = points[points.length - 1];
            if (last.sample.value > 0) {
                points.push({ x: last.x, y: 0, sample: { t: last.sample.t, value: 0, kind: "live" } });
            }
            points.push({ x: 1, y: 0, sample: { t: t1, value: 0, kind: "live" } });
        }

        const windowFull = history.isWindowFull(visible, t0, t1);
        const averageY =
            average !== undefined && Number.isFinite(average) && scaleMax > 0
                ? RATE_TOP + RATE_PH * (1 - Math.min(1, Math.max(0, average / scaleMax)))
                : undefined;
        const indices = new Set(history.stepPointIndices(points));
        const stepPoints = points.filter((_: any, index: number) => indices.has(index));

        return {
            w,
            pw,
            points,
            stepPoints,
            windowFull,
            averageY,
            average,
            scaleMax,
            t0,
            live,
            lastPoint: points[points.length - 1],
        };
    }

    /**
     * Newest positive sample time across the two drawn sets — the max `t` over the
     * transcript step points and the live buffer — or undefined when nothing is
     * positive. The slide gate uses it: the chart draws step points AND live
     * samples, but step points only reach the live buffer while the session is busy
     * (`sampleEntry` returns early when idle), so a turn's final step — pushed as
     * the session flips idle — never lands there. A gate that scans only the buffer
     * misses it and stops the clock while that point is still in the window,
     * stranding the frame with a positive point drawn (Rafael's clip,
     * 2026-12-18). Recording the max positive time at render keeps the gate honest
     * about every point the chart draws.
     */
    function lastPositiveTime(sessionSamples: any[], liveSamples: any[]): number | undefined {
        let last: number | undefined;
        for (const samples of [sessionSamples, liveSamples]) {
            for (const sample of samples) {
                if (Number.isFinite(sample.t) && Number.isFinite(sample.value) && sample.value > 0) {
                    if (last === undefined || sample.t > last) last = sample.t;
                }
            }
        }
        return last;
    }

    /**
     * The slide clock's gate: keep sliding while any drawn positive sample is still
     * inside the window (whose left edge is `t0`). `lastPositiveT` is the newest
     * positive recorded at the last render (covers the transcript step points that
     * never reach the buffer); the buffer scan is the fallback for a state that has
     * not rendered yet. A recorded positive ahead of the clock counts too — the
     * chart extends the window to the newest sample (`rateModel`'s `t1`), so the
     * point is drawn.
     */
    function hasPointInView(lastPositiveT: number | undefined, liveSamples: any[], t0: number, now: number): boolean {
        if (Number.isFinite(lastPositiveT) && (lastPositiveT as number) >= t0) return true;
        for (const sample of liveSamples) {
            if (sample.value > 0 && sample.t >= t0 && sample.t <= now) return true;
        }
        return false;
    }

    /**
     * The tok/s line + area chart for a fixed sliding window (1m/3m/5m).
     * `labels.avg` prefixes the average label; `fmt` formats the axis and the
     * clock.
     */
    function rateSvg({ sessionSamples, liveSamples, live, range, width, now, fmt, labels, dark }: { sessionSamples: any[]; liveSamples: any[]; live: boolean; range: string; width: number; now: number; fmt: any; labels: any; dark: boolean }) {
        const p = palette(dark);
        const { w, pw, points, stepPoints, windowFull, averageY, average, scaleMax, t0 } = rateModel({
            sessionSamples,
            liveSamples,
            live,
            range,
            width,
            now,
        });

        const line = history.linePath(points, pw, RATE_PH);
        const area = history.areaPath(points, pw, RATE_PH);
        const lastPoint = points[points.length - 1];

        const kids: string[] = [];
        for (const ratio of [0, 1]) {
            const y = RATE_TOP + RATE_PH * (1 - ratio);
            kids.push(el("line", { x1: RATE_LEFT, x2: w - RATE_RIGHT, y1: y, y2: y, stroke: p.borderMuted, "stroke-width": 1, "stroke-dasharray": "2 4" }));
            kids.push(textEl({ x: RATE_LEFT - 4, y: y + 3, "text-anchor": "end", fill: p.faint }, fmt.formatRate(scaleMax * ratio, 0)));
        }
        if (averageY !== undefined) {
            kids.push(el("line", { x1: RATE_LEFT, x2: w - RATE_RIGHT, y1: averageY, y2: averageY, stroke: p.muted, "stroke-width": 1, "stroke-dasharray": "3 4" }));
        }
        const plot: string[] = [];
        if (points.length > 0) {
            if (windowFull) plot.push(el("path", { d: area, fill: p.output, "fill-opacity": 0.12 }));
            plot.push(el("path", { d: line, fill: "none", stroke: p.output, "stroke-width": 1.8, "stroke-linejoin": "round", "stroke-linecap": "round" }));
            for (const point of stepPoints) {
                plot.push(el("circle", { cx: point.x * pw, cy: (1 - point.y) * RATE_PH, r: 2.1, fill: p.output, stroke: p.card, "stroke-width": 1 }));
            }
            if (live && lastPoint) {
                plot.push(el("circle", { cx: lastPoint.x * pw, cy: (1 - lastPoint.y) * RATE_PH, r: 2.6, fill: p.output }));
            }
        }
        kids.push(el("g", { transform: `translate(${RATE_LEFT} ${RATE_TOP})` }, plot.join("")));
        kids.push(textEl({ x: RATE_LEFT, y: RATE_H - 4, fill: p.faint }, fmt.formatClock(t0)));
        if (averageY !== undefined && average !== undefined) {
            kids.push(textEl({ x: w - RATE_RIGHT, y: Math.max(RATE_TOP + 8, averageY - 3), "text-anchor": "end", fill: p.muted }, `${labels.avg} ${fmt.formatRate(average)}`));
        }
        return svgRoot(w, RATE_H, "none", kids.join(""));
    }
    /* ---------- context growth ---------- */

    const CTX_H = 116;
    const CTX_LEFT = 34;
    const CTX_RIGHT = 8;
    const CTX_TOP = 10;
    const CTX_BOTTOM = 18;
    const CTX_PH = CTX_H - CTX_TOP - CTX_BOTTOM;
    const CTX_MIN_WIDTH = CTX_LEFT + CTX_RIGHT + 24;

    /** Above this count the per-request dots would be noise; the line carries it. */
    const MAX_DOTS = 120;

    /**
     * The context growth chart: one point per request, vertical checkpoints where
     * a compaction completed, the x axis in request index (not time). The caller
     * applies no window — the chart cuts `requestWindow` itself. `labels` carries
     * the empty-state text and the first/last request captions.
     */
    function contextSvg({ samples, checkpoints, windowSize, width, fmt, labels, dark, scaleMax: pinnedScale }: { samples: any[]; checkpoints: any[]; windowSize: number; width: number; fmt: any; labels: any; dark: boolean; scaleMax: number }) {
        const p = palette(dark);
        const w = Math.max(CTX_MIN_WIDTH, Math.round(width));
        const pw = Math.max(1, w - CTX_LEFT - CTX_RIGHT);

        const windowed = history.requestWindow(samples, windowSize);
        const windowedMarks = history.requestWindowCheckpoints(checkpoints, windowed);
        // The caller pins the scale (monotone over the mount, always a valid
        // positive number — tokenScale(0) is the floor). There is no windowed-max
        // fallback: the pin is the single source of the Y axis (Rafael, 2026-12-24).
        const scaleMax = pinnedScale;
        const points = history.normalizeByIndex(windowed, Math.max(1, scaleMax));
        const line = history.linePath(points, pw, CTX_PH);
        const area = history.areaPath(points, pw, CTX_PH);
        const dots = points.length <= MAX_DOTS;

        const last = windowed.length - 1;
        const marks =
            last < 0
                ? []
                : windowedMarks.map((checkpoint: any) => ({
                    x: last > 0 ? Math.min(1, Math.max(0, history.checkpointIndex(checkpoint, windowed) / last)) : 0,
                }));

        const kids: string[] = [];
        for (const ratio of [0, 0.5, 1]) {
            const y = CTX_TOP + CTX_PH * (1 - ratio);
            kids.push(el("line", { x1: CTX_LEFT, x2: w - CTX_RIGHT, y1: y, y2: y, stroke: p.borderMuted, "stroke-width": 1, "stroke-dasharray": "2 4" }));
            kids.push(textEl({ x: CTX_LEFT - 4, y: y + 3, "text-anchor": "end", fill: p.faint }, fmt.formatTokens(scaleMax * ratio)));
        }
        const plot: string[] = [];
        if (points.length > 0) {
            plot.push(el("path", { d: area, fill: p.input, "fill-opacity": 0.12 }));
            plot.push(el("path", { d: line, fill: "none", stroke: p.input, "stroke-width": 1.8, "stroke-linejoin": "round", "stroke-linecap": "round" }));
            if (dots) {
                for (const point of points) {
                    plot.push(el("circle", { cx: point.x * pw, cy: (1 - point.y) * CTX_PH, r: 1.5, fill: p.input, "fill-opacity": 0.55 }));
                }
            }
            for (const mark of marks) {
                plot.push(el("line", { x1: mark.x * pw, x2: mark.x * pw, y1: 0, y2: CTX_PH, stroke: p.reason, "stroke-width": 1, "stroke-dasharray": "2 3" }));
                plot.push(el("circle", { cx: mark.x * pw, cy: 0, r: 2.4, fill: p.reason, stroke: p.card, "stroke-width": 1 }));
            }
        }
        kids.push(el("g", { transform: `translate(${CTX_LEFT} ${CTX_TOP})` }, plot.join("")));
        if (points.length === 0) {
            kids.push(textEl({ x: w / 2, y: CTX_TOP + CTX_PH / 2, "text-anchor": "middle", "font-size": 9, fill: p.faint }, labels.noSamples));
        } else {
            kids.push(textEl({ x: CTX_LEFT, y: CTX_H - 4, fill: p.faint }, labels.firstRequest));
            kids.push(textEl({ x: w - CTX_RIGHT, y: CTX_H - 4, "text-anchor": "end", fill: p.faint }, labels.lastRequest));
        }
        return svgRoot(w, CTX_H, "none", kids.join(""));
    }

    /* ---------- context composition bar ---------- */

    /**
     * The composition bar under the context chart: the used width of the context
     * window split by source, plus the compaction marker and its caption. One SVG
     * because the marker is absolutely positioned (the ui primitives have no
     * absolute positioning) and the legacy drew bar + marker + scale together.
     *
     * `entries` are the source segments ({color, share}); `usedPct` the used
     * width against the window (100 when the limit is unknown); `compactionAt`
     * the 0..1 marker position (undefined hides marker and caption).
     */
    function contextBarSvg({ entries, usedPct, compactionAt, width, labels, dark }: { entries: { color: string; share: number }[]; usedPct: number; compactionAt: number | undefined; width: number; labels: any; dark: boolean }) {
        const p = palette(dark);
        const w = Math.max(120, Math.round(width));
        const BAR_H = 6;
        const H = 24;
        const usedW = (w * Math.min(100, Math.max(0, usedPct))) / 100;

        const kids: string[] = [];
        if (usedW > 0) {
            kids.push(el("defs", {}, el("clipPath", { id: "ctxbar-clip" }, el("rect", { x: 0, y: 0, width: usedW, height: BAR_H, rx: 3 }))));
        }
        kids.push(el("rect", { x: 0.5, y: 0.5, width: w - 1, height: BAR_H - 1, rx: 2.5, fill: p.band, stroke: p.borderMuted, "stroke-width": 1 }));
        if (usedW > 0) {
            const segs: string[] = [];
            let x = 0;
            for (const entry of entries) {
                const segW = (usedW * Math.max(0, entry.share)) / 100;
                if (segW > 0) {
                    segs.push(el("rect", { x, y: 0, width: segW + 0.5, height: BAR_H, fill: entry.color }));
                }
                x += segW;
            }
            kids.push(el("g", { "clip-path": "url(#ctxbar-clip)" }, segs.join("")));
        }
        if (compactionAt !== undefined && Number.isFinite(compactionAt)) {
            const x = w * Math.min(1, Math.max(0, compactionAt as number));
            // The legacy's 1px ring around the marker: a wider card-colored line
            // behind the warning-colored one.
            kids.push(el("line", { x1: x, x2: x, y1: 0, y2: BAR_H, stroke: p.card, "stroke-width": 4, opacity: 0.7 }));
            kids.push(el("line", { x1: x, x2: x, y1: 0, y2: BAR_H, stroke: p.tools, "stroke-width": 2 }));
            const labelX = (w * Math.min(90, Math.max(10, (compactionAt as number) * 100))) / 100;
            kids.push(textEl({ x: labelX, y: 20, "text-anchor": "middle", "font-size": 10, "font-weight": 600, "letter-spacing": "0.3", fill: p.tools }, labels.compactionPoint.toUpperCase()));
        }
        return svgRoot(w, H, undefined, kids.join(""));
    }

    /* ---------- cost + projection ---------- */

    const COST_H = 164;
    const COST_LEFT = 44;
    const COST_RIGHT = 12;
    const COST_TOP = 10;
    const COST_BOTTOM = 26;
    const COST_PH = COST_H - COST_TOP - COST_BOTTOM;
    const COST_MIN_WIDTH = COST_LEFT + COST_RIGHT + 24;

    /**
     * The cost card's math, width-independent: the key's own spend series, the
     * 24h slope, the projection, the limit crossing and the y axis (percentage of
     * the budget when there is one, USD otherwise). Pure — everything the KPI,
     * the footer and the SVG need comes from here.
     */
    function buildCostModel(loaded: any, selected: string | null, now: number) {
        const at = loaded?.at ?? now;
        const providers = loaded?.providers ?? [];
        const id =
            selected && providers.some((entry: any) => entry.providerID === selected)
                ? selected
                : providers[0]?.providerID ?? null;
        const info = loaded?.info ?? null;
        const cycle = info ? cost.gatewayCycle(info.spend, info.limit) : undefined;
        const gatewayBlocked = cycle === undefined;

        const readings = info?.series ?? [];
        let seriesPoints: any[] = [];
        if (readings.length > 0) {
            // The axis is capped 90 days back; an older point stays as the anchor
            // of the first segment instead of piling up on the left edge.
            const floor = at - cost.COST_AXIS_MAX_DAYS * DAY_MS;
            const found = readings.findIndex((reading: any) => reading.at >= floor);
            const from = found === -1 ? readings.length - 1 : found === 0 ? 0 : found - 1;
            seriesPoints = readings.slice(from).map((reading: any) => ({ t: reading.at, value: reading.spend }));
        }

        const current = cycle?.spent ?? 0;
        const rateSpan = cost.rateWindow(seriesPoints, at);
        const average = rateSpan ? cost.sampledDailyCost(rateSpan.first, rateSpan.last) : 0;
        const hasRate = rateSpan !== undefined;
        const limit = cycle?.limit;
        const crossing = cost.limitCrossing(current, limit, average, at);
        const budget = limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined;
        const startAt = Math.max(seriesPoints[0]?.t ?? at, at - cost.COST_AXIS_MAX_DAYS * DAY_MS);
        const projectionEnd = cost.axisEnd(current, budget, average, at);
        const projected = hasRate
            ? cost.projectionSeries({ t: at, value: current }, average, projectionEnd)
            : [];
        const crossingVisible = crossing !== undefined && crossing <= projectionEnd;
        const crossed = crossing !== undefined && crossing <= at;
        const domain = { t0: startAt, t1: Math.max(at, projectionEnd) };

        // One scale for both modes; the history peak is included: a budget reset
        // is the only drop, and it starts a new series.
        const values = [
            ...seriesPoints.map((point: any) => point.value),
            ...projected.map((point: any) => point.value),
            current,
        ];
        const top = values.length > 0 ? Math.max(...values) : 0;
        let yAxis: { percent: boolean; max: number; ticks: number[]; at: (value: number) => number };
        if (budget !== undefined) {
            const scale = cost.percentScale(Math.max(cost.percentOf(top, budget), 100));
            yAxis = { percent: true, max: scale.max, ticks: scale.ticks, at: (value: number) => cost.percentOf(value, budget) };
        } else {
            const max = cost.costScale(top);
            yAxis = { percent: false, max, ticks: [0, max / 2, max], at: (value: number) => value };
        }

        return {
            at,
            providers,
            id,
            info,
            cycle,
            gatewayBlocked,
            seriesPoints,
            current,
            readings: seriesPoints.length,
            rateSpan,
            average,
            hasRate,
            limit,
            crossing,
            budget,
            startAt,
            projectionEnd,
            projected,
            crossingVisible,
            crossed,
            domain,
            yAxis,
        };
    }

    /**
     * The cost card's SVG: usage curve (monotone), hatched forecast, the budget
     * cutoff, the now/crossing lines and the date strip with the hit date in
     * highlight. `labels.costLimit` prefixes the cutoff label; `fmt` formats the
     * axis, the dates and the forecast-end label.
     */
    function costSvg(model: any, width: number, fmt: any, labels: any, dark: boolean) {
        const p = palette(dark);
        const blends = costBlends(dark);
        const w = Math.max(COST_MIN_WIDTH, Math.round(width));
        const pw = Math.max(1, w - COST_LEFT - COST_RIGHT);
        const { domain, yAxis } = model;

        const xAt = (at: number) =>
            domain.t1 <= domain.t0
                ? COST_LEFT
                : COST_LEFT + pw * Math.min(1, Math.max(0, (at - domain.t0) / (domain.t1 - domain.t0)));
        const yAtAxis = (value: number) => {
            const max = yAxis.max;
            if (!(max > 0) || !Number.isFinite(value)) return COST_TOP + COST_PH;
            return COST_TOP + COST_PH * (1 - Math.min(1, Math.max(0, value / max)));
        };
        const yAt = (value: number) => yAtAxis(yAxis.at(value));

        const plotPoints = model.seriesPoints.map((point: any) => ({ x: xAt(point.t), y: yAt(point.value) }));
        const usagePath = cost.monotoneCurve(plotPoints);
        let usageArea = "";
        if (plotPoints.length >= 2) {
            const first = plotPoints[0];
            const last = plotPoints[plotPoints.length - 1];
            const bottom = f2(COST_TOP + COST_PH);
            usageArea = `${usagePath}L${f2(last.x)} ${bottom}L${f2(first.x)} ${bottom}Z`;
        }
        const projectionPath = model.projected
            .map((point: any, index: number) => `${index === 0 ? "M" : "L"}${f2(xAt(point.t))} ${f2(yAt(point.value))}`)
            .join(" ");

        const forecastEnd =
            model.projected.length > 0 && model.crossingVisible
                ? (() => {
                    const last = model.projected[model.projected.length - 1];
                    return {
                        x: xAt(last.t),
                        y: yAt(last.value),
                        label:
                            model.budget !== undefined
                                ? fmt.formatPercent((last.value / model.budget) * 100, 1)
                                : fmt.formatCost(last.value),
                    };
                })()
                : undefined;

        const grid = yAxis.ticks.map((tick: number) => ({
            y: yAtAxis(tick),
            label: yAxis.percent ? `${tick}%` : fmt.formatCostAxis(tick, yAxis.max),
        }));

        const hit = model.crossingVisible ? model.crossing : undefined;
        const rawTicks = cost.forecastTicks(model.at, domain.t1, hit).map((tick: any) => ({
            x: xAt(tick.t),
            label: fmt.formatCostDate(tick.t),
            current: tick.current,
            hit: tick.hit,
        }));
        // A short axis can put two labels on the same pixels; a colliding label
        // gives way, and the hit date never does.
        const ticks = cost.fitCheckpoints(rawTicks);
        const pillWidth = (label: string) => Math.round(label.length * 4.8 + 12);
        const tickX = (tick: any) => {
            const half = pillWidth(tick.label) / 2;
            return Math.min(Math.max(tick.x, COST_LEFT + half), w - COST_RIGHT - half);
        };

        const kids: string[] = [];
        kids.push(
            el("defs", {}, [
                el(
                    "linearGradient",
                    { id: "cost-area", x1: 0, y1: 0, x2: 0, y2: 1 },
                    el("stop", { offset: "0%", "stop-color": p.output, "stop-opacity": 0.24 }) +
                        el("stop", { offset: "100%", "stop-color": p.output, "stop-opacity": 0 }),
                ),
                el(
                    "pattern",
                    { id: "cost-hatch", width: 7, height: 7, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" },
                    el("line", { x1: 0, y1: 0, x2: 0, y2: 7, stroke: p.borderMuted, "stroke-width": 1 }),
                ),
            ].join("")),
        );

        for (const row of grid) {
            kids.push(el("line", { x1: COST_LEFT, x2: w - COST_RIGHT, y1: row.y, y2: row.y, stroke: p.borderMuted, "stroke-width": 1, "stroke-dasharray": "2 4" }));
            kids.push(textEl({ x: COST_LEFT - 5, y: row.y + 3, "text-anchor": "end", fill: p.faint }, row.label));
        }

        // Date checkpoints: a faint guide ties each labelled date to the plot.
        for (const tick of ticks) {
            if (tick.current || tick.hit) continue;
            kids.push(el("line", { x1: tick.x, x2: tick.x, y1: COST_TOP, y2: COST_TOP + COST_PH, stroke: p.borderMuted, "stroke-width": 1, "stroke-dasharray": "2 4", "stroke-opacity": 0.6 }));
        }

        if (model.projected.length > 0) {
            const hatchX = xAt(model.at);
            kids.push(el("rect", { x: hatchX, y: COST_TOP, width: Math.max(0, w - COST_RIGHT - hatchX), height: COST_PH, fill: "url(#cost-hatch)" }));
        }

        if (model.budget !== undefined) {
            const y = yAt(model.budget);
            kids.push(el("line", { x1: COST_LEFT, x2: w - COST_RIGHT, y1: y, y2: y, stroke: p.faint, "stroke-width": 1, "stroke-dasharray": "5 4" }));
            if (!yAxis.percent) {
                kids.push(textEl({ x: w - COST_RIGHT, y: Math.max(COST_TOP + 8, y - 3), "text-anchor": "end", fill: p.tools }, `${labels.costLimit} ${fmt.formatCostAxis(model.budget, yAxis.max)}`));
            }
        }

        if (usagePath.length > 0) {
            if (usageArea.length > 0) kids.push(el("path", { d: usageArea, fill: "url(#cost-area)" }));
            kids.push(el("path", { d: usagePath, fill: "none", stroke: p.output, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        }

        if (projectionPath.length > 0) {
            kids.push(el("path", { d: projectionPath, fill: "none", stroke: blends.forecast, "stroke-width": 1.8, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        }

        if (forecastEnd) {
            kids.push(el("circle", { cx: forecastEnd.x, cy: forecastEnd.y, r: 2.6, fill: blends.endDot, stroke: p.card, "stroke-width": 1.2 }));
            kids.push(textEl({ x: Math.min(forecastEnd.x, w - COST_RIGHT), y: Math.max(COST_TOP + 8, forecastEnd.y - 6), "text-anchor": "end", "font-size": 9, "font-weight": 650, fill: p.text }, forecastEnd.label));
        }

        const nowX = xAt(model.at);
        kids.push(el("line", { x1: nowX, x2: nowX, y1: COST_TOP, y2: COST_TOP + COST_PH, stroke: p.borderMuted, "stroke-width": 1 }));

        if (model.crossingVisible && model.crossing !== undefined) {
            const crossX = xAt(model.crossing);
            kids.push(el("line", { x1: crossX, x2: crossX, y1: COST_TOP, y2: COST_TOP + COST_PH, stroke: p.tools, "stroke-width": 1, "stroke-dasharray": "3 3", "stroke-opacity": 0.7 }));
            const dotY = yAt(model.crossed ? model.current : model.budget ?? 0);
            kids.push(el("circle", { cx: crossX, cy: dotY, r: 2.6, fill: p.tools, stroke: p.card, "stroke-width": 1.2 }));
        }

        // Date strip under the plot.
        kids.push(el("rect", { x: COST_LEFT, y: COST_H - 22, width: Math.max(0, w - COST_LEFT - COST_RIGHT), height: 18, rx: 5, fill: p.band, opacity: 0.5 }));
        for (const tick of ticks) {
            const half = pillWidth(tick.label) / 2;
            if (tick.current || tick.hit) {
                kids.push(el("rect", { x: tickX(tick) - half, y: COST_H - 20, width: pillWidth(tick.label), height: 16, rx: 4, fill: tick.hit ? p.tools : p.band, "fill-opacity": tick.hit ? 0.16 : undefined }));
            }
            const fill = tick.hit ? p.tools : tick.current ? p.text : p.faint;
            kids.push(textEl({ x: tickX(tick), y: COST_H - 8, "text-anchor": "middle", "font-weight": tick.current || tick.hit ? 700 : 400, fill }, tick.label));
        }

        return svgRoot(w, COST_H, "none", kids.join(""));
    }

    /**
     * Image ids by svg string: an unchanged chart keeps one id across redraws
     * instead of allocating a new one every tick. Bounded; the oldest entry is
     * dropped first (ids already drawn stay valid, nothing is released).
     */
    const svgIdCache = new Map<string, any>();
    const SVG_CACHE_MAX = 400;

    /**
     * Turn an SVG string into a `ui.image` node. Returns null when the host
     * refuses the SVG, so the caller can show its own fallback.
     *
     * Only for charts that change per step (context, cost, composition bar): a
     * per-tick redraw allocates a new id every tick and hosts that fade fresh ids
     * in blink — those charts go through `surfaceNode` instead. Stacking the
     * previous frame under the current one (an underlay box) was tried to hide
     * the loading gap, but a renderer that fades both renders them together: the
     * chart appeared doubled.
     */
    function chartImage(Images: any, svg: string, w: number, h: number, fallback: any) {
        let image = svgIdCache.get(svg);
        if (image === undefined) {
            image = Images.FromSvg(svg);
            if (!image) return null;
            if (svgIdCache.size >= SVG_CACHE_MAX) {
                for (const oldest of svgIdCache.keys()) {
                    svgIdCache.delete(oldest);
                    break;
                }
            }
            svgIdCache.set(svg, image);
        }
        return ui.image({ image, w, h }, fallback);
    }

    /* ---------- live raster (surface) helpers ---------- */

    /** "#rrggbb" -> [r, g, b]. */
    function hexRgb(hex: string): [number, number, number] {
        const n = parseInt(hex.slice(1), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }

    /** Source-over one pixel; `a` is 0..1 coverage. Out-of-bounds is dropped. */
    function putPx(buf: any, w: number, h: number, x: number, y: number, rgb: any, a: number) {
        if (a <= 0 || x < 0 || y < 0 || x >= w || y >= h) return;
        const i = (y * w + x) * 4;
        const da = buf[i + 3] / 255;
        const oa = a + da * (1 - a);
        if (oa <= 0) return;
        const inv = 1 - a;
        buf[i] = Math.round((rgb[0] * a + buf[i] * da * inv) / oa);
        buf[i + 1] = Math.round((rgb[1] * a + buf[i + 1] * da * inv) / oa);
        buf[i + 2] = Math.round((rgb[2] * a + buf[i + 2] * da * inv) / oa);
        buf[i + 3] = Math.round(oa * 255);
    }

    /** Antialiased filled disc of radius `r` at (cx, cy). */
    function disc(buf: any, w: number, h: number, cx: number, cy: number, r: number, rgb: any, a: number) {
        const x0 = Math.max(0, Math.floor(cx - r - 1));
        const x1 = Math.min(w - 1, Math.ceil(cx + r + 1));
        const y0 = Math.max(0, Math.floor(cy - r - 1));
        const y1 = Math.min(h - 1, Math.ceil(cy + r + 1));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
                const c = Math.min(1, Math.max(0, r - d + 0.5));
                if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
            }
        }
    }

    /**
     * Antialiased thick segment from (x0, y0) to (x1, y1); `dash` is an
     * [on, off] px pattern along the segment like SVG's stroke-dasharray.
     */
    function segment(buf: any, w: number, h: number, x0: number, y0: number, x1: number, y1: number, width: number, rgb: any, a: number, dash?: [number, number]) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len2 = dx * dx + dy * dy;
        const len = Math.sqrt(len2);
        const hw = width / 2;
        const pad = hw + 1;
        const bx0 = Math.max(0, Math.floor(Math.min(x0, x1) - pad));
        const bx1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + pad));
        const by0 = Math.max(0, Math.floor(Math.min(y0, y1) - pad));
        const by1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + pad));
        const period = dash ? dash[0] + dash[1] : 0;
        for (let y = by0; y <= by1; y++) {
            for (let x = bx0; x <= bx1; x++) {
                const t = len2 > 0 ? Math.min(1, Math.max(0, ((x + 0.5 - x0) * dx + (y + 0.5 - y0) * dy) / len2)) : 0;
                const d = Math.hypot(x + 0.5 - (x0 + t * dx), y + 0.5 - (y0 + t * dy));
                let c = Math.min(1, Math.max(0, hw - d + 0.5));
                if (c > 0 && dash) {
                    if ((t * len) % period > dash[0]) c = 0;
                }
                if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
            }
        }
    }

    /** Polyline with round joins and caps: discs on the vertices, thick segments between. */
    function polyline(buf: any, w: number, h: number, pts: any, width: number, rgb: any, a: number) {
        if (pts.length === 0) return;
        const hw = width / 2;
        for (const [x, y] of pts) disc(buf, w, h, x, y, hw, rgb, a);
        for (let i = 1; i < pts.length; i++) {
            segment(buf, w, h, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, rgb, a);
        }
    }

    /**
     * Antialiased annulus sector: pixels whose radius is within `width`/2 of `r`
     * and whose angle (math coords, y up) is inside [th0, th1]. The caller adds
     * round-cap discs at the ends for `stroke-linecap="round"` parity.
     */
    function arcBand(buf: any, w: number, h: number, cx: number, cy: number, r: number, width: number, th0: number, th1: number, rgb: any, a: number) {
        const hw = width / 2;
        const lo = Math.min(th0, th1);
        const hi = Math.max(th0, th1);
        const R0 = Math.max(0, r - hw - 1);
        const R1 = r + hw + 1;
        const x0 = Math.max(0, Math.floor(cx - R1));
        const x1 = Math.min(w - 1, Math.ceil(cx + R1));
        const y0 = Math.max(0, Math.floor(cy - R1));
        const y1 = Math.min(h - 1, Math.ceil(cy + R1));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const dx = x + 0.5 - cx;
                const dy = cy - (y + 0.5);
                const d = Math.hypot(dx, dy);
                if (d < R0 || d > R1) continue;
                const th = Math.atan2(dy, dx);
                if (th < 0 || th < lo || th > hi) continue;
                const c = Math.min(1, Math.max(0, hw - Math.abs(d - r) + 0.5));
                if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
            }
        }
    }

    /** Raster the gauge's arcs, average tick and dot; the texts stay DOM. */
    function gaugeRaster(buf: any, w: number, h: number, m: any, dark: boolean) {
        const p = palette(dark);
        // GAUGE_W/GAUGE_H keep the 160x100 viewBox ratio, so one scale factor fits.
        const sc = w / 160;
        const CX = GAUGE_CX * sc;
        const CY = GAUGE_CY * sc;
        const R = GAUGE_R * sc;
        const sw = 11 * sc;
        const track = hexRgb(p.borderStrong);
        const output = hexRgb(p.output);

        // Track: the full semicircle, round-capped like the legacy stroke.
        arcBand(buf, w, h, CX, CY, R, sw, 0, Math.PI, track, 1);
        disc(buf, w, h, CX - R, CY, sw / 2, track, 1);
        disc(buf, w, h, CX + R, CY, sw / 2, track, 1);

        // Value arc from the 0 end (theta = PI) to theta = PI * (1 - ratio).
        if (m.ratio > 0) {
            const thEnd = Math.PI * (1 - m.ratio);
            arcBand(buf, w, h, CX, CY, R, sw, thEnd, Math.PI, output, 1);
            for (const th of [Math.PI, thEnd]) {
                disc(buf, w, h, CX + R * Math.cos(th), CY - R * Math.sin(th), sw / 2, output, 1);
            }
        }

        // Average tick: a short radial line across the band, round-capped.
        if (m.avgRatio !== undefined) {
            const th = Math.PI * (1 - m.avgRatio);
            const muted = hexRgb(p.muted);
            const tw = 1.4 * sc;
            const cos = Math.cos(th);
            const sin = Math.sin(th);
            const x0 = CX + (R - 9 * sc) * cos;
            const y0 = CY - (R - 9 * sc) * sin;
            const x1 = CX + (R + 9 * sc) * cos;
            const y1 = CY - (R + 9 * sc) * sin;
            segment(buf, w, h, x0, y0, x1, y1, tw, muted, 1);
            disc(buf, w, h, x0, y0, tw / 2, muted, 1);
            disc(buf, w, h, x1, y1, tw / 2, muted, 1);
        }

        // The current-value dot on the arc.
        if (m.dot) disc(buf, w, h, m.dot.x * sc, m.dot.y * sc, 3.2 * sc, output, 1);
    }

    /** Raster the rate chart's plot: grid, average line, area, line and dots. */
    function rateRaster(buf: any, w: number, h: number, g: any, dark: boolean) {
        const p = palette(dark);
        const grid = hexRgb(p.borderMuted);
        const muted = hexRgb(p.muted);
        const output = hexRgb(p.output);
        const card = hexRgb(p.card);
        const x0 = RATE_LEFT;
        const x1 = w - RATE_RIGHT;

        // Grid at the top and bottom of the plot, dashed 2/4.
        for (const ratio of [0, 1]) {
            const y = RATE_TOP + RATE_PH * (1 - ratio);
            segment(buf, w, h, x0, y, x1, y, 1, grid, 1, [2, 4]);
        }
        if (g.averageY !== undefined) {
            segment(buf, w, h, x0, g.averageY, x1, g.averageY, 1, muted, 1, [3, 4]);
        }

        const { points, stepPoints, windowFull } = g;
        if (points.length === 0) return;
        const px = (point: any) => x0 + point.x * g.pw;
        const py = (point: any) => RATE_TOP + (1 - point.y) * RATE_PH;

        // Area under the curve (only when the window is full), 12% like the SVG.
        if (windowFull) {
            const bottom = RATE_TOP + RATE_PH;
            let i = 0;
            for (let x = x0; x < x0 + g.pw; x++) {
                const u = (x - x0) / g.pw;
                while (i < points.length - 2 && points[i + 1].x < u) i++;
                const a = points[i];
                const b = points[i + 1] ?? a;
                const span = b.x - a.x;
                const t = span > 0 ? Math.min(1, Math.max(0, (u - a.x) / span)) : 0;
                const yTop = RATE_TOP + (1 - (a.y + (b.y - a.y) * t)) * RATE_PH;
                for (let y = Math.max(RATE_TOP, Math.ceil(yTop)); y < bottom; y++) {
                    putPx(buf, w, h, x, y, output, 0.12);
                }
            }
        }

        polyline(buf, w, h, points.map((point: any) => [px(point), py(point)]), 1.8, output, 1);

        // Step dots with the card-colored ring.
        for (const point of stepPoints) {
            disc(buf, w, h, px(point), py(point), 2.6, card, 1);
            disc(buf, w, h, px(point), py(point), 2.1, output, 1);
        }
        if (g.live && g.lastPoint) {
            disc(buf, w, h, px(g.lastPoint), py(g.lastPoint), 2.6, output, 1);
        }
    }

    /**
     * Live surface slots: key -> { id, w, h, buf, last }. One surface per chart.
     */
    const surfaceSlots = new Map<string, any>();

    /** The slot for a surface chart: id allocated once, released on size change. */
    function surfaceSlot(Images: any, slot: string, w: number, h: number) {
        w = Math.max(1, Math.round(w));
        h = Math.max(1, Math.round(h));
        let st = surfaceSlots.get(slot);
        if (st && (st.w !== w || st.h !== h)) {
            try {
                Images.Release(st.id);
            } catch {
                /* the host already dropped it */
            }
            surfaceSlots.delete(slot);
            st = undefined;
        }
        if (!st) {
            const id = Images.CreateSurface(w, h);
            if (!id) return null;
            st = { id, w, h, buf: new Uint8Array(w * h * 4), last: null };
            surfaceSlots.set(slot, st);
        }
        return st;
    }

    /**
     * A `ui.surface` node fed by `Images.UpdateRgba` — the contract's live
     * streaming path. The surface id is allocated once and updated in place, so a
     * per-tick redraw never allocates a new ImageId and a renderer that fades
     * fresh ids in never fires. The node object is fresh per render — the host
     * throws when a node from an earlier render is reused ("build it again or use
     * view.Memo") — and the persistent id keeps the image already loaded, so the
     * fresh node draws without a blink. The raster is rebuilt each call and
     * uploaded only when it changed (an idle chart uploads nothing). Returns null
     * when the host refuses the surface, so the caller can fall back to the SVG.
     */
    function surfaceNode(Images: any, slot: string, w: number, h: number, raster: (buf: any, w: number, h: number) => void) {
        const st = surfaceSlot(Images, slot, w, h);
        if (!st) return null;
        st.buf.fill(0);
        raster(st.buf, st.w, st.h);
        let changed = st.last === null || st.last.length !== st.buf.length;
        if (!changed) {
            for (let i = 0; i < st.buf.length; i++) {
                if (st.buf[i] !== st.last[i]) {
                    changed = true;
                    break;
                }
            }
        }
        if (changed) {
            Images.UpdateRgba(st.id, st.buf, st.w, st.h);
            const old = st.last;
            st.last = st.buf;
            // The swapped-in buffer must exist: `last` is null on the first frame.
            st.buf = old ?? new Uint8Array(st.w * st.h * 4);
        }
        // Fresh node object per render: the host throws on reusing a node from an
        // earlier render; the persistent slot id keeps the image already loaded.
        return ui.surface({ image: st.id, w: st.w, h: st.h, fit: "fill" });
    }

    /**
     * The gauge as a live surface: arcs, average tick and dot rasterized per tick
     * into one surface id (no per-tick id churn), the number and the unit pinned
     * as DOM texts over it — the SVG baselines (y=70, y=86) map to DOM tops one
     * ascent above. Returns null when the host refuses the surface.
     */
    function gaugeSurfaceNode(Images: any, args: any) {
        const m = gaugeModel({ value: args.value, average: args.average, max: args.max });
        const w = args.w;
        const h = args.h;
        const surface = surfaceNode(Images, "stats-gauge", w, h, (buf, bw, bh) =>
            gaugeRaster(buf, bw, bh, m, args.dark),
        );
        if (!surface) return null;
        const sc = w / 160;
        const number =
            args.value === undefined || !Number.isFinite(args.value) ? "—" : args.fmt.formatRate(args.value);
        const numTop = Math.round((70 - 27 * 0.72) * sc);
        const unitTop = Math.round((86 - 10 * 0.72) * sc);
        return ui.box({ w, h, shrink: false }, [
            surface,
            // Explicit width: "full" does not resolve on an out-of-flow node, and
            // without a width the centered col collapses to the text.
            ui.col({ w, align: "center", pin: { top: numTop } }, [
                ui.text(number, {
                    size: Math.max(12, Math.round(27 * sc)),
                    weight: 720,
                    tracking: -0.6,
                    color: "text-base",
                    noWrap: true,
                }),
            ]),
            ui.col({ w, align: "center", pin: { top: unitTop } }, [
                ui.text(args.unit.toUpperCase(), {
                    size: Math.max(7, Math.round(10 * sc)),
                    weight: 600,
                    tracking: 0.5,
                    color: "text-faint",
                    noWrap: true,
                }),
            ]),
        ]);
    }

    /**
     * The rate chart as a live surface: grid, average line, area, line and dots
     * rasterized per tick into one surface id; the axis labels are pinned DOM
     * texts over it (the surface holds no text). Returns null when the host
     * refuses the surface.
     */
    function rateSurfaceNode(Images: any, args: any) {
        const g = rateModel(args);
        const w = g.w;
        const h = RATE_H;
        const key = rateKey(g, args.range);
        const st = surfaceSlot(Images, "stats-rate", w, h);
        if (!st) return null;
        st.images = Images;
        st.args = args;
        st.g = g;
        if (st.key !== key) {
            // A data event: full raster, and the pinned labels follow the new
            // scale. Sliding is slideRate()'s job, so a render never scrolls.
            st.key = key;
            st.chartNow = args.now;
            st.accum = 0;
            st.pxPerMs = g.pw / ((WINDOW_MINUTES[args.range] ?? 5) * 60_000);
            st.buf.fill(0);
            rateRaster(st.buf, st.w, st.h, g, args.dark);
            Images.UpdateRgba(st.id, st.buf, st.w, st.h);
        }
        // Fresh node object per render: the host throws on reusing a node from an
        // earlier render, and the body is rebuilt inside the stats-body view.Memo
        // anyway. The surface id persists, so the fresh node keeps the same
        // already-loaded image (no id churn, no blink); slideRate updates those
        // pixels in place between renders. args/g refresh every render so the
        // pinned labels track the current window; chartNow/accum stay with the
        // slide clock's baseline (a render must not rebase the slide).
        return rateNode(st, w, h);
    }

    /** The rate card's node tree: the live surface plus the pinned axis texts. */
    function rateNode(st: any, w: number, h: number) {
        const { args, g } = st;
        const surface = ui.surface({ image: st.id, w: st.w, h: st.h, fit: "fill" });
        const yRight = w - (RATE_LEFT - 4);
        const labels = [
            // Y labels, right-aligned in the gutter on the two grid lines.
            ui.text(args.fmt.formatRate(g.scaleMax), {
                size: 8,
                color: "text-faint",
                noWrap: true,
                pin: { right: yRight, top: RATE_TOP - 3 },
            }),
            ui.text(args.fmt.formatRate(0, 0), {
                size: 8,
                color: "text-faint",
                noWrap: true,
                pin: { right: yRight, top: RATE_TOP + RATE_PH - 3 },
            }),
            // Window-start clock, bottom-left.
            ui.text(args.fmt.formatClock(g.t0), {
                size: 8,
                color: "text-faint",
                noWrap: true,
                pin: { left: RATE_LEFT, top: RATE_H - 10 },
            }),
        ];
        // Average label, top-right inside the plot.
        if (g.averageY !== undefined && g.average !== undefined) {
            labels.push(
                ui.text(`${args.labels.avg} ${args.fmt.formatRate(g.average)}`, {
                    size: 8,
                    color: "text-muted",
                    noWrap: true,
                    pin: { right: RATE_RIGHT, top: Math.max(RATE_TOP + 2, g.averageY - 9) },
                }),
            );
        }
        return ui.box({ w, h, shrink: false }, [surface, ...labels]);
    }

    /** Everything the curve geometry derives from data. Time advancing is NOT in
     * the key: that advance is the slide itself (slideRate scrolls it). */
    function rateKey(g: any, range: string): string {
        return [
            g.scaleMax,
            g.averageY,
            g.windowFull,
            g.live,
            range,
            g.points.length,
            g.points.length > 0 ? g.points[0].t : 0,
            g.points.length > 0 ? g.points[g.points.length - 1].t : 0,
            g.stepPoints.length,
        ].join("|");
    }

    /**
     * Advance the rate surface by real time WITHOUT a render: the slide clock
     * (stats-body) calls this per tick instead of firing the shared redraw, so a
     * tick never re-renders the body or churns its UI nodes — the in-place patch
     * the Electron/Solid version did by rewriting path attributes on the same DOM
     * nodes. Returns true when the surface pixels changed.
     */
    function slideRate(now: number): boolean {
        const st = surfaceSlots.get("stats-rate");
        if (!st || !st.args || !st.images) return false;
        const g = rateModel({ ...st.args, now });
        if (rateKey(g, st.args.range) !== st.key) {
            // Data slipped in without a render in between: rebuild the full raster
            // so the frame never shows stale geometry.
            st.key = rateKey(g, st.args.range);
            st.g = g;
            st.chartNow = now;
            st.accum = 0;
            st.buf.fill(0);
            rateRaster(st.buf, st.w, st.h, g, st.args.dark);
            st.images.UpdateRgba(st.id, st.buf, st.w, st.h);
            return true;
        }
        const dt = Math.max(0, now - st.chartNow);
        st.chartNow = now;
        st.accum += dt * st.pxPerMs;
        if (st.accum < 1) return false; // less than one pixel of slide: upload nothing
        st.accum = 0;
        // Full raster at the current window. An earlier incremental path scrolled
        // the buffer and redrew the static grid/average dashes at fixed positions
        // on top, but `putPx` blends and the dash gaps were never cleared — the
        // previous tick's dashes landed inside the new tick's gaps and accumulated
        // until the dotted lines merged into solid ones (Rafael, 2026-12-18: "as
        // linhas pontilhadas chegam a se unir" / "sobreposição acumulada"). Clearing
        // and redrawing the whole frame every tick keeps the dashes crisp and the
        // curve on top; the raster is ~0.34 ms (note #413), cheap per tick, and a
        // stopped clock resuming with a large `dt` just redraws the current window —
        // no jump, no resync needed.
        st.buf.fill(0);
        rateRaster(st.buf, st.w, st.h, g, st.args.dark);
        st.images.UpdateRgba(st.id, st.buf, st.w, st.h);
        return true;
    }

    /* ---------- SVG -> canvas shapes (blink-free vector path) ---------- */

    /**
     * Convert the generated chart SVG markup into `ui.canvas` shapes. The host
     * fades in fresh ImageIds, and `chartImage` allocates one per changed string —
     * that fade is the flicker. Canvas draws the same geometry GPU-side with no
     * image id, so an update redraws in place. Kinds confirmed on desktop 2.6.7
     * (probes s5-probe2/s5-probe3): path (d/stroke/strokeWidth/fill/dash/opacity/
     * cap), circle (center/radius), polygon (points/fill/stroke); line/polyline/
     * roundedRect render nothing with the guessed fields, so lines and rects
     * become paths.
     */
    function svgAttrs(attrs: string): Record<string, string> {
        const at: Record<string, string> = {};
        const re = /([\w-]+)="([^"]*)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(attrs)) !== null) at[m[1] as string] = m[2] as string;
        return at;
    }

    /**
     * Canvas ignores fill-opacity and opacity on FILLS (probe s7-probe4: a
     * fillOpacity/opacity 0.15 fill renders fully opaque), so a translucent fill
     * is baked into an opaque color blended over the card background; `opacity`
     * still dims a stroke-only shape (probe s5-probe3).
     * @param at SVG attributes
     * @param card the card background hex the fill sits on
     */
    function styleOf(at: Record<string, string>, card: string) {
        const style: { stroke?: string; strokeWidth?: number; fill?: string; dash?: number[]; opacity?: number; cap?: string } = {};
        const stroke = at["stroke"] !== undefined && at["stroke"] !== "none" ? at["stroke"] : undefined;
        const fillAttr = at["fill"] !== undefined && at["fill"] !== "none" ? at["fill"] : undefined;
        const fillOpacity = Number(at["fill-opacity"]);
        const opacity = Number(at["opacity"]);
        const hasFill = fillAttr !== undefined;
        const hasStroke = stroke !== undefined;
        // fill transparency: bake the blend (fill-opacity, or a fill-only opacity).
        let fill = fillAttr;
        const alpha = Number.isFinite(fillOpacity) ? fillOpacity : Number.isFinite(opacity) && hasFill && !hasStroke ? opacity : Number.NaN;
        if (hasFill && fill !== undefined && Number.isFinite(alpha) && fill.startsWith("#")) fill = mix(fill, card, alpha);
        if (stroke !== undefined) style.stroke = stroke;
        if (at["stroke-width"] !== undefined && Number.isFinite(Number(at["stroke-width"]))) style.strokeWidth = Number(at["stroke-width"]);
        if (fill !== undefined) style.fill = fill;
        if (at["stroke-dasharray"] !== undefined) {
            const parts = at["stroke-dasharray"].trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n));
            if (parts.length >= 2) style.dash = parts;
        }
        if (at["stroke-opacity"] !== undefined && Number.isFinite(Number(at["stroke-opacity"]))) style.opacity = Number(at["stroke-opacity"]);
        else if (Number.isFinite(opacity) && hasStroke && !hasFill) style.opacity = opacity;
        if (at["stroke-linecap"] !== undefined) style.cap = at["stroke-linecap"];
        return style;
    }

    /** Every self-closing path/line/circle/rect the builders emit, as shapes. */
    /**
     * Offset the absolute coordinates of an SVG path `d` (M/L commands). The
     * canvas has no per-shape transform, so a `<g transform="translate(x y)">`
     * offset is baked into each shape instead of applied by a renderer.
     */
    function offsetPathD(d: string, dx: number, dy: number): string {
        if (dx === 0 && dy === 0) return d;
        return d.replace(
            /([ML])\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)/g,
            (_all, cmd: string, xs: string, ys: string) => {
                const x = Math.round((Number(xs) + dx) * 1000) / 1000;
                const y = Math.round((Number(ys) + dy) * 1000) / 1000;
                return `${cmd}${x} ${y}`;
            },
        );
    }

    function svgToShapes(svg: string, dark: boolean): any[] {
        if (typeof svg !== "string" || svg.indexOf("<") === -1) return [];
        const card = palette(dark).card;
        const shapes: any[] = [];
        // `<g transform="translate(x y)">` wraps the plot while the axis grid
        // lives outside it; the canvas draws shapes in absolute coords, so track
        // the group offset and bake it into every shape inside (otherwise the
        // plot lands offset from the gridlines — the misaligned context chart).
        const stack: Array<[number, number]> = [];
        let dx = 0;
        let dy = 0;
        const re = /<(\/)?(g|path|line|circle|rect)\b([^>]*?)(\/)?>/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(svg)) !== null) {
            const closing = m[1] === "/";
            const tag = m[2] as string;
            const attrs = m[3] ?? "";
            if (closing) {
                if (tag === "g") {
                    const popped = stack.pop();
                    if (popped) {
                        dx -= popped[0];
                        dy -= popped[1];
                    }
                }
                continue;
            }
            if (tag === "g") {
                const t = /translate\(\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)[\s,]*\)/.exec(attrs);
                if (t) {
                    const ox = Number(t[1]);
                    const oy = Number(t[2]);
                    stack.push([ox, oy]);
                    dx += ox;
                    dy += oy;
                }
                continue;
            }
            const at = svgAttrs(attrs);
            const style = styleOf(at, card);
            if (tag === "path") {
                if (at["d"] !== undefined) shapes.push({ kind: "path", d: offsetPathD(at["d"] as string, dx, dy), ...style });
            } else if (tag === "line") {
                const x1 = Number(at["x1"]) + dx;
                const y1 = Number(at["y1"]) + dy;
                const x2 = Number(at["x2"]) + dx;
                const y2 = Number(at["y2"]) + dy;
                if ([x1, y1, x2, y2].every(Number.isFinite)) {
                    shapes.push({ kind: "path", d: `M ${x1} ${y1} L ${x2} ${y2}`, ...style });
                }
            } else if (tag === "circle") {
                const cx = Number(at["cx"]) + dx;
                const cy = Number(at["cy"]) + dy;
                const r = Number(at["r"]);
                if ([cx, cy, r].every(Number.isFinite)) shapes.push({ kind: "circle", center: [cx, cy], radius: r, ...style });
            } else {
                const x = Number(at["x"]) + dx;
                const y = Number(at["y"]) + dy;
                const w = Number(at["width"]);
                const h = Number(at["height"]);
                if ([x, y, w, h].every(Number.isFinite)) {
                    shapes.push({
                        kind: "path",
                        d: `M ${x} ${y} L ${x + w} ${y} L ${x + w} ${y + h} L ${x} ${y + h} Z`,
                        ...style,
                    });
                }
            }
        }
        return shapes;
    }

    /** The canvas shape cap (docs, contract 1.22): beyond it the image path wins. */
    const CANVAS_SHAPE_CAP = 2048;

    /**
     * The blink-free mount: canvas first (in-place GPU draw, no ImageId churn),
     * the SVG image as fallback when the host refuses the canvas (contract
     * < 1.22) or the shape list is empty / over the cap.
     */
    function chartCanvas(Images: any, svg: string, w: number, h: number, fallback: any, dark: boolean) {
        const shapes = svgToShapes(svg, dark);
        // Gradient/pattern fills (url(#…)) have no canvas equivalent; keep the
        // faithful SVG image for those charts instead of a broken canvas.
        const hasPaintRef = shapes.some((s) => typeof s.fill === "string" && s.fill.startsWith("url("));
        if (!hasPaintRef && shapes.length > 0 && shapes.length <= CANVAS_SHAPE_CAP) {
            try {
                return ui.canvas({ w, h, viewBox: [w, h], shapes }, fallback ?? null);
            } catch {
                /* host without ui.canvas: fall through to the image path */
            }
        }
        return chartImage(Images, svg, w, h, fallback);
    }

    /**
     * The context chart renders through ui.canvas directly — no SVG-image
     * fallback (Rafael, 2026-12-24: drop the fallbacks). The context chart has no
     * gradient/pattern fills (transparency is baked into opaque colors, note
     * #473) and far fewer shapes than CANVAS_SHAPE_CAP, so the canvas path is the
     * only one contract 1.22 hosts need; a host without ui.canvas is not a target.
     */
    function contextCanvas(svg: string, w: number, h: number, dark: boolean) {
        return ui.canvas({ w, h, viewBox: [w, h], shapes: svgToShapes(svg, dark) });
    }

    module.exports = {
        svgToShapes,
        chartCanvas,
        palette,
        mix,
        costBlends,
        gaugeModel,
        gaugeSvg,
        gaugeRaster,
        rateModel,
        rateSvg,
        rateRaster,
        contextSvg,
        contextCanvas,
        contextBarSvg,
        buildCostModel,
        costSvg,
        chartImage,
        gaugeSurfaceNode,
        rateSurfaceNode,
        slideRate,
        lastPositiveTime,
        hasPointInView,
        WINDOW_MINUTES,
        RATE_MIN_WIDTH,
        CTX_MIN_WIDTH,
        COST_MIN_WIDTH,
    };
})();
