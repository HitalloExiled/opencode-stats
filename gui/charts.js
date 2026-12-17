// Chart SVG builders (Psychoscript port of src/gui/gauge.tsx, chart.tsx,
// context-chart.tsx and the cost-chart.tsx plot half).
//
// The Rune window has no DOM, so every chart is built as an SVG string,
// handed to `Images.FromSvg` and rendered through `ui.image`. The legacy's
// CSS variables become per-theme literals: the `--stats-*` palette and the
// `--v2-*` tokens they resolve to (verified against the theme tokens, both
// schemes). The `color-mix` blends are computed with a small RGB mix helper.
//
// Geometry is the legacy's, pixel for pixel (viewBox, margins, radii, stroke
// widths). The ResizeObserver that made the legacy charts follow the card
// width is gone — the caller passes the panel's width instead (accepted
// degradation: charts redraw at the panel width, not continuously).
//
// The gauge's aria-label and the checkpoint `<title>` tooltips do not survive
// the image pipeline; the caller passes the label strings it needs and the
// checkpoint marks stay visual-only.

const ui = require("@opencode/ui");
const { history, cost } = require("./pure");

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
const DAY_MS = 86_400_000;

/** Round a coordinate the way the legacy's `toFixed(2)` did. */
function f2(value) {
    return Number.isFinite(value) ? value.toFixed(2) : "0";
}

/**
 * The chart palette per theme: the legacy `--stats-*` variables and the
 * `--v2-*` tokens they resolve to, both schemes (dark first).
 */
function palette(dark) {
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
function mix(a, b, pct) {
    const pa = parseInt(a.slice(1), 16);
    const pb = parseInt(b.slice(1), 16);
    const r = Math.round(((pa >> 16) & 255) * pct + ((pb >> 16) & 255) * (1 - pct));
    const g = Math.round(((pa >> 8) & 255) * pct + ((pb >> 8) & 255) * (1 - pct));
    const bl = Math.round((pa & 255) * pct + (pb & 255) * (1 - pct));
    return `#${((r << 16) | (g << 8) | bl).toString(16).padStart(6, "0")}`;
}

/** The forecast/end-dot blends of the cost card (55/45 and 45/55). */
function costBlends(dark) {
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
 * The radial tok/s gauge: track, value arc, the session average tick and the
 * current value in the center. `fmt` formats the number; `unit` is the small
 * caption under it (uppercased like the legacy CSS); `aria` the accessible
 * label the image pipeline drops (kept for parity of the call sites).
 */
function gaugeSvg({ value, average, max, unit, aria, fmt, dark }) {
    const p = palette(dark);
    const ratio =
        value === undefined || !Number.isFinite(value) || max <= 0
            ? 0
            : Math.min(1, Math.max(0, value / max));
    const avgRatio =
        average === undefined || !Number.isFinite(average) || max <= 0
            ? undefined
            : Math.min(1, Math.max(0, average / max));

    const point = (ratioValue) => {
        const theta = Math.PI * (1 - ratioValue);
        return {
            x: f2(GAUGE_CX + GAUGE_R * Math.cos(theta)),
            y: f2(GAUGE_CY - GAUGE_R * Math.sin(theta)),
        };
    };

    let avgTick = "";
    if (avgRatio !== undefined) {
        const theta = Math.PI * (1 - avgRatio);
        const inner = GAUGE_R - 9;
        const outer = GAUGE_R + 9;
        avgTick =
            `<line x1="${f2(GAUGE_CX + inner * Math.cos(theta))}" y1="${f2(GAUGE_CY - inner * Math.sin(theta))}" ` +
            `x2="${f2(GAUGE_CX + outer * Math.cos(theta))}" y2="${f2(GAUGE_CY - outer * Math.sin(theta))}" ` +
            `stroke="${p.muted}" stroke-width="1.4" stroke-linecap="round"/>`;
    }

    const dot =
        value === undefined || !Number.isFinite(value)
            ? ""
            : (() => {
                const d = point(ratio);
                return `<circle cx="${d.x}" cy="${d.y}" r="3.2" fill="${p.output}"/>`;
            })();

    const number = value === undefined || !Number.isFinite(value) ? "—" : fmt.formatRate(value);

    return (
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${aria}">` +
        `<path d="${GAUGE_ARC}" fill="none" stroke="${p.borderStrong}" stroke-width="11" stroke-linecap="round" pathLength="100"/>` +
        `<path d="${GAUGE_ARC}" fill="none" stroke="${p.output}" stroke-width="11" stroke-linecap="round" pathLength="100" stroke-dasharray="${f2(ratio * 100)} 100"/>` +
        avgTick +
        dot +
        `<text x="${GAUGE_CX}" y="70" text-anchor="middle" font-family="${FONT}" font-size="27" font-weight="720" letter-spacing="-0.8" fill="${p.text}">${number}</text>` +
        `<text x="${GAUGE_CX}" y="86" text-anchor="middle" font-family="${FONT}" font-size="10" font-weight="600" letter-spacing="0.5" fill="${p.faint}">${unit.toUpperCase()}</text>` +
        `</svg>`
    );
}

/* ---------- rate history ---------- */

const RATE_W = 360;
const RATE_H = 108;
const RATE_LEFT = 28;
const RATE_RIGHT = 8;
const RATE_TOP = 8;
const RATE_BOTTOM = 18;
const RATE_PH = RATE_H - RATE_TOP - RATE_BOTTOM;
const RATE_MIN_WIDTH = RATE_LEFT + RATE_RIGHT + 24;

/** Minutes spanned by each sliding window, keyed by its range label. */
const WINDOW_MINUTES = { "1m": 1, "3m": 3, "5m": 5 };

/**
 * The tok/s line + area chart for a fixed sliding window (1m/3m/5m). Merges
 * the exact step points of the whole session with the live samples, fills the
 * idle gaps with a flat zero baseline and extends the line to the right edge
 * when the session is idle. `labels.avg` prefixes the average label; `fmt`
 * formats the axis and the clock.
 */
function rateSvg({ sessionSamples, liveSamples, live, range, width, now, fmt, labels, dark }) {
    const p = palette(dark);
    const w = Math.max(RATE_MIN_WIDTH, Math.round(width));
    const pw = Math.max(1, w - RATE_LEFT - RATE_RIGHT);

    const merged = history.fillIdleGaps(
        [...sessionSamples, ...liveSamples].sort((a, b) => a.t - b.t || (a.kind === "step" ? 1 : -1)),
    );
    // The legacy jumped its clock to the newest sample after a pause; the same
    // guard keeps the window from lagging behind the activity.
    const lastT = merged.length > 0 ? merged[merged.length - 1].t : undefined;
    // Idle: anchor the window at the newest sample — the legacy re-synced its
    // clock to the last sample after a pause and stopped rendering once the
    // last positive point left the window. Freezing here keeps an idle chart
    // on one svg string and one image id instead of sliding every tick.
    const t1 = Number.isFinite(lastT) && (lastT > now || !live) ? lastT : now;
    const t0 = t1 - (WINDOW_MINUTES[range] ?? 5) * 60_000;

    const visible = merged.filter(
        (sample) => sample.t >= t0 && sample.t <= t1 && Number.isFinite(sample.value),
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
    const line = history.linePath(points, pw, RATE_PH);
    const area = history.areaPath(points, pw, RATE_PH);
    const indices = new Set(history.stepPointIndices(points));
    const stepPoints = points.filter((_, index) => indices.has(index));
    const lastPoint = points[points.length - 1];

    const averageY =
        average !== undefined && Number.isFinite(average) && scaleMax > 0
            ? RATE_TOP + RATE_PH * (1 - Math.min(1, Math.max(0, average / scaleMax)))
            : undefined;

    let svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${RATE_H}" preserveAspectRatio="none">`;
    for (const ratio of [0, 1]) {
        const y = f2(RATE_TOP + RATE_PH * (1 - ratio));
        svg +=
            `<line x1="${RATE_LEFT}" x2="${w - RATE_RIGHT}" y1="${y}" y2="${y}" stroke="${p.borderMuted}" stroke-width="1" stroke-dasharray="2 4"/>` +
            `<text x="${RATE_LEFT - 4}" y="${f2(RATE_TOP + RATE_PH * (1 - ratio) + 3)}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.faint}">${fmt.formatRate(scaleMax * ratio, 0)}</text>`;
    }
    if (averageY !== undefined) {
        const y = f2(averageY);
        svg += `<line x1="${RATE_LEFT}" x2="${w - RATE_RIGHT}" y1="${y}" y2="${y}" stroke="${p.muted}" stroke-width="1" stroke-dasharray="3 4"/>`;
    }
    svg += `<g transform="translate(${RATE_LEFT} ${RATE_TOP})">`;
    if (points.length > 0) {
        if (windowFull) {
            svg += `<path d="${area}" fill="${p.output}" fill-opacity="0.12"/>`;
        }
        svg += `<path d="${line}" fill="none" stroke="${p.output}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`;
        for (const point of stepPoints) {
            svg += `<circle cx="${f2(point.x * pw)}" cy="${f2((1 - point.y) * RATE_PH)}" r="2.1" fill="${p.output}" stroke="${p.card}" stroke-width="1"/>`;
        }
        if (live && lastPoint) {
            svg += `<circle cx="${f2(lastPoint.x * pw)}" cy="${f2((1 - lastPoint.y) * RATE_PH)}" r="2.6" fill="${p.output}"/>`;
        }
    }
    svg += `</g>`;
    svg += `<text x="${RATE_LEFT}" y="${RATE_H - 4}" text-anchor="start" font-family="${FONT}" font-size="8" fill="${p.faint}">${fmt.formatClock(t0)}</text>`;
    if (averageY !== undefined && average !== undefined) {
        svg += `<text x="${w - RATE_RIGHT}" y="${f2(Math.max(RATE_TOP + 8, averageY - 3))}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.muted}">${labels.avg} ${fmt.formatRate(average)}</text>`;
    }
    svg += `</svg>`;
    return svg;
}

/* ---------- context growth ---------- */

const CTX_W = 360;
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
function contextSvg({ samples, checkpoints, windowSize, width, fmt, labels, dark }) {
    const p = palette(dark);
    const w = Math.max(CTX_MIN_WIDTH, Math.round(width));
    const pw = Math.max(1, w - CTX_LEFT - CTX_RIGHT);

    const windowed = history.requestWindow(samples, windowSize);
    const windowedMarks = history.requestWindowCheckpoints(checkpoints, windowed);
    const scaleMax = history.tokenScale(history.maxValue(windowed) ?? 0);
    const points = history.normalizeByIndex(windowed, Math.max(1, scaleMax));
    const line = history.linePath(points, pw, CTX_PH);
    const area = history.areaPath(points, pw, CTX_PH);
    const dots = points.length <= MAX_DOTS;

    const last = windowed.length - 1;
    const marks =
        last < 0
            ? []
            : windowedMarks.map((checkpoint) => ({
                x: last > 0 ? Math.min(1, Math.max(0, history.checkpointIndex(checkpoint, windowed) / last)) : 0,
            }));

    let svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${CTX_H}" preserveAspectRatio="none">`;
    for (const ratio of [0, 0.5, 1]) {
        const y = CTX_TOP + CTX_PH * (1 - ratio);
        svg +=
            `<line x1="${CTX_LEFT}" x2="${w - CTX_RIGHT}" y1="${f2(y)}" y2="${f2(y)}" stroke="${p.borderMuted}" stroke-width="1" stroke-dasharray="2 4"/>` +
            `<text x="${CTX_LEFT - 4}" y="${f2(y + 3)}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.faint}">${fmt.formatTokens(scaleMax * ratio)}</text>`;
    }
    svg += `<g transform="translate(${CTX_LEFT} ${CTX_TOP})">`;
    if (points.length > 0) {
        svg += `<path d="${area}" fill="${p.input}" fill-opacity="0.12"/>`;
        svg += `<path d="${line}" fill="none" stroke="${p.input}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`;
        if (dots) {
            for (const point of points) {
                svg += `<circle cx="${f2(point.x * pw)}" cy="${f2((1 - point.y) * CTX_PH)}" r="1.5" fill="${p.input}" fill-opacity="0.55"/>`;
            }
        }
        for (const mark of marks) {
            const x = f2(mark.x * pw);
            svg +=
                `<line x1="${x}" x2="${x}" y1="0" y2="${CTX_PH}" stroke="${p.reason}" stroke-width="1" stroke-dasharray="2 3"/>` +
                `<circle cx="${x}" cy="0" r="2.4" fill="${p.reason}" stroke="${p.card}" stroke-width="1"/>`;
        }
    }
    svg += `</g>`;
    if (points.length === 0) {
        svg += `<text x="${w / 2}" y="${CTX_TOP + CTX_PH / 2}" text-anchor="middle" font-family="${FONT}" font-size="9" fill="${p.faint}">${labels.noSamples}</text>`;
    } else {
        svg += `<text x="${CTX_LEFT}" y="${CTX_H - 4}" text-anchor="start" font-family="${FONT}" font-size="8" fill="${p.faint}">${labels.firstRequest}</text>`;
        svg += `<text x="${w - CTX_RIGHT}" y="${CTX_H - 4}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.faint}">${labels.lastRequest}</text>`;
    }
    svg += `</svg>`;
    return svg;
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
function contextBarSvg({ entries, usedPct, compactionAt, width, labels, dark }) {
    const p = palette(dark);
    const w = Math.max(120, Math.round(width));
    const BAR_H = 6;
    const H = 24;
    const usedW = (w * Math.min(100, Math.max(0, usedPct))) / 100;

    let svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${H}">`;
    if (usedW > 0) {
        svg +=
            `<defs><clipPath id="ctxbar-clip"><rect x="0" y="0" width="${f2(usedW)}" height="${BAR_H}" rx="3"/></clipPath></defs>`;
    }
    svg += `<rect x="0.5" y="0.5" width="${w - 1}" height="${BAR_H - 1}" rx="2.5" fill="${p.band}" stroke="${p.borderMuted}" stroke-width="1"/>`;
    if (usedW > 0) {
        svg += `<g clip-path="url(#ctxbar-clip)">`;
        let x = 0;
        for (const entry of entries) {
            const segW = (usedW * Math.max(0, entry.share)) / 100;
            if (segW > 0) {
                svg += `<rect x="${f2(x)}" y="0" width="${f2(segW + 0.5)}" height="${BAR_H}" fill="${entry.color}"/>`;
            }
            x += segW;
        }
        svg += `</g>`;
    }
    if (compactionAt !== undefined && Number.isFinite(compactionAt)) {
        const x = f2(w * Math.min(1, Math.max(0, compactionAt)));
        // The legacy's 1px ring around the marker: a wider card-colored line
        // behind the warning-colored one.
        svg += `<line x1="${x}" x2="${x}" y1="0" y2="${BAR_H}" stroke="${p.card}" stroke-width="4" opacity="0.7"/>`;
        svg += `<line x1="${x}" x2="${x}" y1="0" y2="${BAR_H}" stroke="${p.tools}" stroke-width="2"/>`;
        const labelX = f2((w * Math.min(90, Math.max(10, compactionAt * 100))) / 100);
        svg += `<text x="${labelX}" y="20" text-anchor="middle" font-family="${FONT}" font-size="10" font-weight="600" letter-spacing="0.3" fill="${p.tools}">${labels.compactionPoint.toUpperCase()}</text>`;
    }
    svg += `</svg>`;
    return svg;
}

/* ---------- cost + projection ---------- */

const COST_W = 360;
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
 *
 * @param {{at: number, providers: any[], id: string | null, info: any}} loaded
 * @param {string | null} selected the persisted provider choice
 * @param {number} now clock of the load
 */
function buildCostModel(loaded, selected, now) {
    const at = loaded?.at ?? now;
    const providers = loaded?.providers ?? [];
    const id =
        selected && providers.some((entry) => entry.providerID === selected)
            ? selected
            : providers[0]?.providerID ?? null;
    const info = loaded?.info ?? null;
    const cycle = info ? cost.gatewayCycle(info.spend, info.limit) : undefined;
    const gatewayBlocked = cycle === undefined;

    const readings = info?.series ?? [];
    let seriesPoints = [];
    if (readings.length > 0) {
        // The axis is capped 90 days back; an older point stays as the anchor
        // of the first segment instead of piling up on the left edge.
        const floor = at - cost.COST_AXIS_MAX_DAYS * DAY_MS;
        const found = readings.findIndex((reading) => reading.at >= floor);
        const from = found === -1 ? readings.length - 1 : found === 0 ? 0 : found - 1;
        seriesPoints = readings.slice(from).map((reading) => ({ t: reading.at, value: reading.spend }));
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
        ...seriesPoints.map((point) => point.value),
        ...projected.map((point) => point.value),
        current,
    ];
    const top = values.length > 0 ? Math.max(...values) : 0;
    let yAxis;
    if (budget !== undefined) {
        const scale = cost.percentScale(Math.max(cost.percentOf(top, budget), 100));
        yAxis = { percent: true, max: scale.max, ticks: scale.ticks, at: (value) => cost.percentOf(value, budget) };
    } else {
        const max = cost.costScale(top);
        yAxis = { percent: false, max, ticks: [0, max / 2, max], at: (value) => value };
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
function costSvg(model, width, fmt, labels, dark) {
    const p = palette(dark);
    const blends = costBlends(dark);
    const w = Math.max(COST_MIN_WIDTH, Math.round(width));
    const pw = Math.max(1, w - COST_LEFT - COST_RIGHT);
    const { domain, yAxis } = model;

    const xAt = (at) =>
        domain.t1 <= domain.t0
            ? COST_LEFT
            : COST_LEFT + pw * Math.min(1, Math.max(0, (at - domain.t0) / (domain.t1 - domain.t0)));
    const yAtAxis = (value) => {
        const max = yAxis.max;
        if (!(max > 0) || !Number.isFinite(value)) return COST_TOP + COST_PH;
        return COST_TOP + COST_PH * (1 - Math.min(1, Math.max(0, value / max)));
    };
    const yAt = (value) => yAtAxis(yAxis.at(value));

    const plotPoints = model.seriesPoints.map((point) => ({ x: xAt(point.t), y: yAt(point.value) }));
    const usagePath = cost.monotoneCurve(plotPoints);
    let usageArea = "";
    if (plotPoints.length >= 2) {
        const first = plotPoints[0];
        const last = plotPoints[plotPoints.length - 1];
        const bottom = f2(COST_TOP + COST_PH);
        usageArea = `${usagePath}L${f2(last.x)} ${bottom}L${f2(first.x)} ${bottom}Z`;
    }
    const projectionPath = model.projected
        .map((point, index) => `${index === 0 ? "M" : "L"}${f2(xAt(point.t))} ${f2(yAt(point.value))}`)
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

    const grid = yAxis.ticks.map((tick) => ({
        y: yAtAxis(tick),
        label: yAxis.percent ? `${tick}%` : fmt.formatCostAxis(tick, yAxis.max),
    }));

    const hit = model.crossingVisible ? model.crossing : undefined;
    const rawTicks = cost.forecastTicks(model.at, domain.t1, hit).map((tick) => ({
        x: xAt(tick.t),
        label: fmt.formatCostDate(tick.t),
        current: tick.current,
        hit: tick.hit,
    }));
    // A short axis can put two labels on the same pixels; a colliding label
    // gives way, and the hit date never does.
    const ticks = cost.fitCheckpoints(rawTicks);
    const pillWidth = (label) => Math.round(label.length * 4.8 + 12);
    const tickX = (tick) => {
        const half = pillWidth(tick.label) / 2;
        return Math.min(Math.max(tick.x, COST_LEFT + half), w - COST_RIGHT - half);
    };

    let svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${COST_H}" preserveAspectRatio="none">` +
        `<defs>` +
        `<linearGradient id="cost-area" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="${p.output}" stop-opacity="0.24"/>` +
        `<stop offset="100%" stop-color="${p.output}" stop-opacity="0"/>` +
        `</linearGradient>` +
        `<pattern id="cost-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
        `<line x1="0" y1="0" x2="0" y2="7" stroke="${p.borderMuted}" stroke-width="1"/>` +
        `</pattern>` +
        `</defs>`;

    for (const row of grid) {
        svg +=
            `<line x1="${COST_LEFT}" x2="${w - COST_RIGHT}" y1="${f2(row.y)}" y2="${f2(row.y)}" stroke="${p.borderMuted}" stroke-width="1" stroke-dasharray="2 4"/>` +
            `<text x="${COST_LEFT - 5}" y="${f2(row.y + 3)}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.faint}">${row.label}</text>`;
    }

    // Date checkpoints: a faint guide ties each labelled date to the plot.
    for (const tick of ticks) {
        if (tick.current || tick.hit) continue;
        svg += `<line x1="${f2(tick.x)}" x2="${f2(tick.x)}" y1="${COST_TOP}" y2="${COST_TOP + COST_PH}" stroke="${p.borderMuted}" stroke-width="1" stroke-dasharray="2 4" stroke-opacity="0.6"/>`;
    }

    if (model.projected.length > 0) {
        const hatchX = xAt(model.at);
        svg += `<rect x="${f2(hatchX)}" y="${COST_TOP}" width="${f2(Math.max(0, w - COST_RIGHT - hatchX))}" height="${COST_PH}" fill="url(#cost-hatch)"/>`;
    }

    if (model.budget !== undefined) {
        const y = yAt(model.budget);
        svg += `<line x1="${COST_LEFT}" x2="${w - COST_RIGHT}" y1="${f2(y)}" y2="${f2(y)}" stroke="${p.faint}" stroke-width="1" stroke-dasharray="5 4"/>`;
        if (!yAxis.percent) {
            svg += `<text x="${w - COST_RIGHT}" y="${f2(Math.max(COST_TOP + 8, y - 3))}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${p.tools}">${labels.costLimit} ${fmt.formatCostAxis(model.budget, yAxis.max)}</text>`;
        }
    }

    if (usagePath.length > 0) {
        if (usageArea.length > 0) {
            svg += `<path d="${usageArea}" fill="url(#cost-area)"/>`;
        }
        svg += `<path d="${usagePath}" fill="none" stroke="${p.output}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    }

    if (projectionPath.length > 0) {
        svg += `<path d="${projectionPath}" fill="none" stroke="${blends.forecast}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`;
    }

    if (forecastEnd) {
        svg += `<circle cx="${f2(forecastEnd.x)}" cy="${f2(forecastEnd.y)}" r="2.6" fill="${blends.endDot}" stroke="${p.card}" stroke-width="1.2"/>`;
        svg += `<text x="${f2(Math.min(forecastEnd.x, w - COST_RIGHT))}" y="${f2(Math.max(COST_TOP + 8, forecastEnd.y - 6))}" text-anchor="end" font-family="${FONT}" font-size="9" font-weight="650" fill="${p.text}">${forecastEnd.label}</text>`;
    }

    const nowX = xAt(model.at);
    svg += `<line x1="${f2(nowX)}" x2="${f2(nowX)}" y1="${COST_TOP}" y2="${COST_TOP + COST_PH}" stroke="${p.borderMuted}" stroke-width="1"/>`;

    if (model.crossingVisible && model.crossing !== undefined) {
        const crossX = xAt(model.crossing);
        svg += `<line x1="${f2(crossX)}" x2="${f2(crossX)}" y1="${COST_TOP}" y2="${COST_TOP + COST_PH}" stroke="${p.tools}" stroke-width="1" stroke-dasharray="3 3" stroke-opacity="0.7"/>`;
        const dotY = yAt(model.crossed ? model.current : model.budget ?? 0);
        svg += `<circle cx="${f2(crossX)}" cy="${f2(dotY)}" r="2.6" fill="${p.tools}" stroke="${p.card}" stroke-width="1.2"/>`;
    }

    // Date strip under the plot.
    svg += `<rect x="${COST_LEFT}" y="${COST_H - 22}" width="${f2(Math.max(0, w - COST_LEFT - COST_RIGHT))}" height="18" rx="5" fill="${p.band}" opacity="0.5"/>`;
    for (const tick of ticks) {
        const half = pillWidth(tick.label) / 2;
        if (tick.current || tick.hit) {
            svg += `<rect x="${f2(tickX(tick) - half)}" y="${COST_H - 20}" width="${pillWidth(tick.label)}" height="16" rx="4" fill="${tick.hit ? p.tools : p.band}"${tick.hit ? ' fill-opacity="0.16"' : ""}/>`;
        }
        const fill = tick.hit ? p.tools : tick.current ? p.text : p.faint;
        const weight = tick.current || tick.hit ? "700" : "400";
        svg += `<text x="${f2(tickX(tick))}" y="${COST_H - 8}" text-anchor="middle" font-family="${FONT}" font-size="8" font-weight="${weight}" fill="${fill}">${tick.label}</text>`;
    }

    svg += `</svg>`;
    return svg;
}

/**
 * Image ids by svg string: an unchanged chart keeps one id across redraws
 * instead of allocating a new one every tick. Bounded; the oldest entry is
 * dropped first (ids already drawn stay valid, nothing is released).
 */
const svgIdCache = new Map();
const SVG_CACHE_MAX = 400;

/** Chart slot -> { top, under }: the frame stack that hides the loading gap. */
const chartSlots = new Map();

/**
 * Turn an SVG string into a `ui.image` node. Returns null when the host
 * refuses the SVG, so the caller can show its own fallback.
 *
 * The host draws nothing while a freshly allocated image loads, and a changed
 * svg allocates a new id every tick: on a slower renderer the chart blinks
 * blank once per tick (a recording showed a 1-2 frame void every 333 ms). The
 * previous frame stays underneath as an out-of-flow underlay — a loaded id
 * renders immediately — so the loading gap shows the last drawn chart instead
 * of an empty box.
 * @param {any} Images the Images service (`ctx.GetService("Images")`)
 * @param {string|undefined} slot stable chart identity for the underlay stack;
 *   omit it to get the plain single-image node
 */
function chartImage(Images, svg, w, h, fallback, slot) {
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
    const top = ui.image({ image, w, h }, fallback);
    if (slot === undefined) return top;
    const key = String(slot);
    const state = chartSlots.get(key);
    const under = !state ? undefined : state.top !== image ? state.top : state.under;
    chartSlots.set(key, { top: image, under });
    if (!under) return top;
    return ui.box({ w, h, shrink: false }, [
        ui.image({ image: under, w: "full", h: "full", pin: { left: 0, top: 0 } }, null),
        top,
    ]);
}

module.exports = {
    palette,
    mix,
    costBlends,
    gaugeSvg,
    rateSvg,
    contextSvg,
    contextBarSvg,
    buildCostModel,
    costSvg,
    chartImage,
    RATE_MIN_WIDTH,
    CTX_MIN_WIDTH,
    COST_MIN_WIDTH,
};