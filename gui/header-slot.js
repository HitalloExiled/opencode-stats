// Compact tok/s strip for the session header (`session.header` slot; port of
// src/gui/header.tsx).
//
// Shows the current/last turn's rate, duration, reasoning tokens and tool
// calls; clicking opens the Statistics tab. Parity gaps vs the legacy strip
// (the contract has no DOM): the 66 ms duration tick runs at the shared
// redraw cadence instead, and the pulsing live dot is a static accent dot.

const ui = require("@opencode/ui");
const { metrics } = require("./pure");
const { messagePath } = require("./live-store");

/**
 * Build the header strip.
 * @param {object} bundle
 * @param {any} bundle.ctx window context
 * @param {object} bundle.liveStore the shared live sampler store
 * @param {object} bundle.obs the shared observability switch
 * @param {object} bundle.fmt the locale formatters
 * @param {any} bundle.redraw the shared redraw signal
 */
function createHeaderSlot(bundle) {
    const ctx = bundle.ctx;
    const { I18n, Sessions, Server, Layout } = ctx.services;
    const liveStore = bundle.liveStore;
    const obs = bundle.obs;
    const fmt = bundle.fmt;
    const redraw = bundle.redraw;

    const T = (key, args) => I18n.T(key, args);

    function render(view, props) {
        const sessionId = props.sessionId;
        if (!sessionId) return null;
        // Tie the strip to the shared redraw signal: the host re-renders the
        // slot when it fires (the same pattern the plans pill uses).
        redraw.Version();

        const session = Sessions.Get(sessionId);
        if (!session) return null;
        const server = session.serverId;
        if (!obs.enabled()) return null;

        // Keep the sampler registered for this session: idempotent, and it
        // refreshes the server reference when the session moved servers.
        liveStore.track(sessionId, server);

        const running = session.busy;
        const msgRes = Server.Resource(messagePath(sessionId), session.messagesVersion, undefined, { server });
        const listed =
            msgRes && msgRes.status === "ready" && Array.isArray(msgRes.json?.data) ? msgRes.json.data : [];
        // Newest first from the endpoint; the turn analysis wants chronological order.
        const loaded = listed.slice().reverse();

        const lastTurn = metrics.lastAssistantTurn(metrics.findTurns(loaded));
        if (!lastTurn) return null;
        const now = Date.now();
        const turn = metrics.analyzeTurn(lastTurn, now, running);
        if (turn.steps.length === 0) return null;

        // Idle: the session is not generating, so the rate is zero instead of
        // freezing on the last reading (the chart draws the same flat zero).
        let rate;
        if (!running) {
            rate = 0;
        } else {
            // Same source as the chart: the latest live point of the shared sampler.
            const latest = liveStore.latestSample(sessionId);
            if (latest !== undefined) rate = latest.value;
            else {
                const steps = turn.steps;
                rate = steps[steps.length - 1]?.rate ?? turn.rate;
            }
        }

        // The dot follows the turn, not the step: a tool execution between two
        // streaming steps must not flash the live indicator off.
        const live = running && rate !== undefined;
        const tools = turn.toolCalls.length;
        const reasoning = turn.reasoningTokens > 0 ? turn.reasoningTokens : turn.reasoningTextTokens;
        const duration = turn.durationMs;

        const title = `${T("header.open")} — ${[
            `${T("stats.rate")}: ${fmt.formatRate(rate)}`,
            `${T("stats.duration")}: ${fmt.formatDuration(duration)}`,
            `${T("stats.reasoning")}: ${fmt.formatTokens(reasoning)}`,
            `${T("stats.tools")}: ${tools}`,
        ].join(" · ")}`;

        return ui.box(
            {
                key: "stats-header-strip",
                h: 29,
                px: 10,
                radius: 8,
                fill: "surface-1",
                border: "border-weak",
                hover: "surface-hover",
                role: "button",
                label: title,
                help: title,
                onPress: view.Handler(() => Layout.OpenPanel("stats", { sessionId })),
            },
            [
                live ? ui.box({ w: 6, h: 6, radius: 3, fill: "accent", shrink: false }) : null,
                ui.icon("bolt", { size: 12, color: "text-muted" }),
                ui.text(`${fmt.formatRate(rate)} ${T("stats.rate")}`, {
                    size: 11,
                    weight: 650,
                    color: "icon-accent",
                    tabular: true,
                    noWrap: true,
                }),
                ui.text("·", { size: 11, color: "text-faint" }),
                ui.icon("clock", { size: 12, color: "text-muted" }),
                ui.text(fmt.formatDuration(duration), { size: 11, color: "text-muted", tabular: true, noWrap: true }),
                reasoning > 0 ? ui.text("·", { size: 11, color: "text-faint" }) : null,
                reasoning > 0 ? ui.icon("brain", { size: 12, color: "text-muted" }) : null,
                reasoning > 0
                    ? ui.text(fmt.formatTokens(reasoning), { size: 11, color: "text-muted", tabular: true, noWrap: true })
                    : null,
                ui.text("·", { size: 11, color: "text-faint" }),
                ui.icon("terminal", { size: 12, color: "text-muted" }),
                ui.text(`${tools} ${T("header.tools")}`, { size: 11, color: "text-muted", tabular: true, noWrap: true }),
            ].filter(Boolean),
        );
    }

    return { render };
}

module.exports = { createHeaderSlot };