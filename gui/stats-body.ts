// Stats tab body (Psychoscript port of src/gui/stats.tsx, wiring the gauge,
// rate, context and cost chart halves).
//
// Everything is computed in the window from two server resources: the live
// message list (version-cached with the shared sampler) and the session
// context endpoint (refetched whenever `fullVersion` bumps). Derivations run
// in render; the whole body is built inside one `view.Memo`, so a frame that
// did not change costs no UI call.
//
// Parity gaps vs the legacy panel (the contract has no DOM): the tool list's
// follow-bottom button and the floating selection toolbar are gone (native
// scrolling keeps the list usable); the rate chart's independent 33 ms clock
// runs as a self-rearming loop gated on a visible positive point (the legacy
// hasPoint), the panel's 333 ms cadence is the sampler; the gauge aria label
// and the checkpoint tooltips do not survive the image pipeline; the document
// visibility gate is replaced by the panel's `active` prop.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const ui = require("@opencode/ui");
    const charts = require("./charts");
    const { metrics, history, cost } = require("./pure");
    const { messagePath } = require("./live-store");
    const { rpcErrorMessage } = require("./rpc");
    const { RANGES } = require("./settings");

    /** The cost card re-reads the gateway RPC every this many seconds (legacy: a 60 s interval). */
    const COST_RELOAD_SECONDS = 60;

    /** Chart inset: the panel pads 12 each side, the card pads 10 each side. */
    const CHART_INSET = 44;

    // TEMPORARY flicker trace: logs every render and every memo build with the
    // context snapshot, so a stale one-frame body (render without a matching
    // build) is identifiable in the host log. Remove once the cause is pinned.
    // (Kept for the s2 diagnosis — the stale-frame report now also covers host
    // sessions, not just remote; drop at the stats merge.)
    const TRACE = true;
    let traceN = 0;

    /** Displayed chart sizes (the legacy viewBox geometry). */
    const GAUGE_W = 120;
    const GAUGE_H = 75;
    const RATE_H = 108;
    const CONTEXT_H = 116;
    const CONTEXT_BAR_H = 24;
    const COST_H = 164;

    /** Tool list: five rows of 32 px plus four 1 px gaps (the legacy fixed height). */
    const TOOL_LIST_H = 164;

    /** The prompt composition bar's used width against the window, and its segments. */
    function tokenPartsOf(activeMetrics: any, palette: any) {
        const request = activeMetrics.lastRequest;
        if (!request) return { entries: [], total: 0, hasRequest: false };
        const tokens = request.tokens;
        // The context window of the last request is its prompt: uncached input
        // plus the cached prefix. Output/reasoning are generated, not part of it.
        const toolTokens = Math.min(request.toolTokens, tokens.input);
        const entries = [
            { key: "input", value: Math.max(0, tokens.input - toolTokens), color: palette.input, share: 0 },
            { key: "toolResults", value: toolTokens, color: palette.tools, share: 0 },
            { key: "cache", value: tokens.cache.read + tokens.cache.write, color: palette.cache, share: 0 },
        ];
        const total = entries.reduce((sum, entry) => sum + entry.value, 0);
        for (const entry of entries) {
            entry.share = total > 0 ? (entry.value / total) * 100 : 0;
        }
        return { entries, total, hasRequest: true };
    }

    /** What the last request's prompt is made of (capture-based estimates). */
    function contextSourcesOf(activeMetrics: any, capture: any, palette: any) {
        const request = activeMetrics.lastRequest;
        if (!request) return { entries: [], total: 0 };
        const tokens = request.tokens;
        const total = tokens.input + tokens.cache.read + tokens.cache.write;
        // The system prompt comes from the capture (bytes ÷ 4). Tool schemas are
        // sent on every request, and the prompt carries the results of every tool
        // call in the active history, so use the accumulated estimate instead of
        // only the last step's.
        const system = Math.min(total, Math.ceil((capture?.totalBytes ?? 0) / 4));
        const toolDefinitions = Math.ceil((capture?.toolBytes ?? 0) / 4);
        // The last request's own tool results and reasoning were produced after it,
        // so they are not in its prompt yet; subtract them from the accumulated
        // estimates. Prior reasoning is replayed by providers that keep it.
        const toolResults = Math.max(0, activeMetrics.toolTokens - request.toolTokens);
        const reportedReasoning = Math.max(0, activeMetrics.tokens.reasoning - request.tokens.reasoning);
        const estimatedReasoning = Math.max(0, activeMetrics.reasoningTextTokens - request.reasoningTextTokens);
        // Providers that report reasoning tokens give the exact count; otherwise
        // estimate from the reasoning text that is still in the active history.
        const reasoning = Math.min(
            Math.max(0, total - system),
            reportedReasoning > 0 ? reportedReasoning : estimatedReasoning,
        );
        const tools = Math.min(Math.max(0, total - system - reasoning), toolResults + toolDefinitions);
        const conversation = Math.max(0, total - system - reasoning - tools);
        const entries = [
            { key: "system", labelKey: "stats.contextSystem", value: system, color: palette.input, share: 0 },
            { key: "reasoning", labelKey: "stats.contextReasoning", value: reasoning, color: palette.reason, share: 0 },
            { key: "tools", labelKey: "stats.contextTools", value: tools, color: palette.tools, share: 0 },
            { key: "conversation", labelKey: "stats.contextConversation", value: conversation, color: palette.output, share: 0 },
        ];
        for (const entry of entries) {
            entry.share = total > 0 ? (entry.value / total) * 100 : 0;
        }
        return { entries, total };
    }

    /**
     * Build the stats tab body.
     */
    function createStatsBody(bundle: { ctx: any; liveStore: any; settings: any; obs: any; rpc: any; fmt: any; redraw: any }) {
        const ctx = bundle.ctx;
        const { I18n, Layout, Sessions, Server, Models, Theme } = ctx.services;
        const Images = ctx.GetService("Images");
        const liveStore = bundle.liveStore;
        const settings = bundle.settings;
        const obs = bundle.obs;
        const rpc = bundle.rpc;
        const fmt = bundle.fmt;
        const redraw = bundle.redraw;

        const T = (key: string, args?: any) => I18n.T(key, args);

        /* ---------- per-session state ---------- */

        const states = new Map<string, any>();

        function stateFor(sessionId: string): any {
            let state = states.get(sessionId);
            if (!state) {
                state = {
                    initialized: false,
                    prevActive: false,
                    prevBusy: false,
                    tabVisible: false,
                    chartNow: undefined,
                    lastPositiveT: undefined,
                    prevEnabled: true,
                    lastCompactionId: undefined,
                    fullVersion: 0,
                    full: [],
                    // Last good live message list. The message-list resource
                    // refetches on every `messagesVersion` bump; while the answer
                    // travels the status is "loading" and the chart would fall back
                    // to the older context snapshot (the stale frame on the remote
                    // app). Keep the last good list so the chart holds its frame
                    // until fresh data lands — the same keep-last-good rule `full`
                    // already follows.
                    loaded: [],
                    error: null,
                    refreshing: false,
                    capture: null,
                    captureSeq: 0,
                    gaugeMax: 40,
                    // Context chart stability: the Y scale is the highest tokenScale
                    // seen this mount (never shrink on a window cut), and the window
                    // fingerprint (first/last sample identity + count) lets the
                    // memo below skip rebuilds whose context chart would be
                    // identical. The rest of the panel (gauge/rate/tool list) still
                    // rebuilds on messagesVersion as before.
                    contextScaleMax: undefined,
                    contextFingerprint: undefined,
                    toolCalls: [],
                    cost: {
                        loaded: null,
                        loading: false,
                        error: null,
                        reloadCounter: 0,
                        lastLoadKey: null,
                        seq: 0,
                        timer: null,
                    },
                };
                states.set(sessionId, state);
            }
            return state;
        }

        /* ---------- shared states ---------- */

        function emptyState(icon: string, title: string, hint: string | null) {
            return ui.col({ w: "full", grow: 1, gap: 4, align: "center", justify: "center", py: 24 }, [
                ui.icon(icon, { size: 24, color: "icon-weaker" }),
                ui.text(title, { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
                hint ? ui.text(hint, { size: 12, color: "text-weak", textAlign: "center" }) : null,
            ]);
        }

        function errorBox(message: string, retryLabel?: string | null, onRetry?: any) {
            return ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.text(message, { size: 13, color: "status-danger-strong", wrap: true, grow: 1 }),
                    retryLabel
                        ? ui.button({ text: retryLabel, size: "small", variant: "ghost", onPress: onRetry })
                        : null,
                ]),
            ]);
        }

        function loadingRow(label: string) {
            return ui.row({ w: "full", gap: 8, align: "center", py: 4 }, [
                ui.loader({ size: 16 }),
                ui.text(label, { size: 13, color: "text-weak" }),
            ]);
        }

        function card(children: any[]) {
            return ui.col({ w: "full", gap: 6, pad: 10, radius: 8, fill: "surface-1", border: "border-weak" }, children);
        }

        function cardHead(title: string, help: string | null, right: any[] | null) {
            const titleProps: UiTextProps = { size: 12, weight: 600, color: "text-muted" };
            if (help !== null) titleProps.help = help;
            return ui.row({ w: "full", gap: 7, align: "center" }, [
                ui.text(title, titleProps),
                ui.box({ grow: 1 }),
                ...(right ?? []),
            ]);
        }

        /* ---------- async loads ---------- */

        function loadCapture(state: any, sessionId: string, scope: any) {
            if (!sessionId) return;
            const seq = ++state.captureSeq;
            task.spawn(() => {
                void (async () => {
                    let result: any = null;
                    try {
                        result = await rpc.systemPrompt(
                            { sessionID: sessionId, ifNoneMatch: state.capture?.hash },
                            scope,
                        );
                    } catch {
                        // The source breakdown degrades to the provider total.
                    }
                    if (seq !== state.captureSeq || task.signal.aborted) return;
                    if (result && result.status === "capture") state.capture = result.capture;
                    else if (result && result.status === "missing") state.capture = null;
                    // `unchanged` keeps the capture already shown.
                    redraw.Fire();
                })();
            });
        }

        function loadCost(state: any, scope: any, selected: string | null) {
            const costState = state.cost;
            const seq = ++costState.seq;
            costState.loading = true;
            costState.error = null;
            task.spawn(() => {
                void (async () => {
                    let result: any = null;
                    let failure: string | null = null;
                    try {
                        // One call: the providers seen by the capture plus the
                        // details of the selected one (the server falls back to the
                        // highest spender).
                        result = await rpc.gateway(selected ? { providerID: selected } : {}, scope);
                    } catch (cause) {
                        failure = rpcErrorMessage(cause);
                    }
                    if (seq !== costState.seq || task.signal.aborted) return;
                    if (failure !== null) {
                        costState.error = failure;
                        costState.loaded = null;
                    } else {
                        costState.loaded = {
                            at: Date.now(),
                            providers: result?.providers ?? [],
                            providerID: result?.providerID ?? null,
                            info: result?.info ?? null,
                        };
                        costState.error = null;
                    }
                    costState.loading = false;
                    redraw.Fire();
                })();
            });
        }

        function disarmCost(state: any) {
            const costState = state.cost;
            if (costState.timer !== null) {
                task.cancel(costState.timer);
                costState.timer = null;
            }
            ++costState.seq; // invalidate whatever is in flight
            costState.loading = false;
        }

        /* ---------- handlers ---------- */

        // The header toggle is silent: the refresh comes from the obs-flip
        // transition in render (the command toggle keeps its own refresh-first
        // flow with toasts in init).
        function toggleHeader(sessionId: string, scope: any) {
            task.spawn(() => {
                void (async () => {
                    const result = await obs.setEnabled(scope, !obs.enabled());
                    if (!result) return;
                    liveStore.reset(sessionId);
                })();
            });
        }

        /* ---------- 30 fps slide clock ---------- */

        // The legacy rate chart keeps its own 33 ms clock while some visible sample
        // is positive (hasPoint), so the sliding window moves at 30 fps; it stops
        // once the last positive point leaves the window and new data re-arms it.
        // The port mirrors the gate event-driven: the loop ticks only while a stats
        // tab is the visible instance and its session has a visible positive rate
        // point (it advances the rate surface in place via charts.slideRate, so the
        // window slides); when there is nothing to slide the loop stays stopped
        // instead of polling — every render (a store push, a tab switch, a range
        // change) re-arms it, so a new turn or a re-shown tab resumes the slide with
        // no extra wiring. A stopped loop costs nothing: the panel closed, hidden
        // tab or idle session with no point in view all end the slide and keep the
        // process idle (Rafael, 2026-12-18: the unconditional 30 Hz poll raised CPU
        // while the panel was open, and the per-tick whole-view redraw flickered).
        const SLIDE_SECONDS = 0.033;

        function anySliding(): boolean {
            const now = Date.now();
            const minutes = charts.WINDOW_MINUTES[settings.range()] ?? 5;
            const t0 = now - minutes * 60_000;
            let sliding = false;
            for (const [sessionId, state] of states) {
                // Visibility is a render-time fact, not a freshness window: a tab
                // gone from view flips its state at the next render and the clock
                // stops with it (ticks no longer re-render, so nothing would keep a
                // stale timestamp alive).
                if (!state.tabVisible) continue;
                // The gate reads the newest positive recorded at render: the
                // transcript step points never reach the live buffer once the
                // session goes idle, so a buffer-only scan stopped the clock while
                // the turn's final point was still drawn and stranded the frame
                // (Rafael's clip, 2026-12-18). The buffer scan stays as fallback.
                if (charts.hasPointInView(state.lastPositiveT, liveStore.samplesFor(sessionId), t0, now)) {
                    // The window slides only at these ticks: stamp the chart clock
                    // so a host-driven re-render between ticks keeps the same frame.
                    state.chartNow = now;
                    sliding = true;
                }
            }
            return sliding;
        }

        let slideArmed = false;
        function armSlide() {
            if (slideArmed || task.signal.aborted) return;
            slideArmed = true;
            task.delay(SLIDE_SECONDS, () => {
                slideArmed = false;
                if (task.signal.aborted) return;
                if (!anySliding()) {
                    // One final frame before stopping. The last tick that drew the
                    // newest positive point ran with its dot straddling the plot's
                    // left edge (the point left the window between ticks), and an
                    // idle session never re-renders to clear it — the stranded
                    // frame kept the dot (Rafael, 2026-12-18: "o bug persiste").
                    // The gate just proved no positive point is left in the window,
                    // so this raster — the model key changed, the point left the
                    // visible set — draws the clean idle frame and freezes on it.
                    charts.slideRate(Date.now());
                    return;
                }
                // Advance the surface in place: no redraw.Fire, so a tick never
                // re-renders the body or churns its nodes (Rafael, 2026-12-18).
                charts.slideRate(Date.now());
                armSlide();
            });
        }
        /* ---------- render ---------- */

        function render(view: any, props: any) {
            const sessionId = props.sessionId;
            const state = stateFor(sessionId);
            const session = sessionId ? Sessions.Get(sessionId) : null;
            const server = session ? session.serverId : undefined;
            const scope = { server, directory: props.directory };
            const enabled = obs.enabled();
            const busy = obs.busy();
            const running = session ? session.busy : false;

            // Keep the sampler registered for this session: idempotent, and it
            // refreshes the server reference when the session moved servers.
            liveStore.track(sessionId, server);

            // This render is the stats tab being the visible instance: record the
            // visibility the slide clock gates on (a tab gone from view stops the
            // clock at its next tick) and re-arm it — the loop is event-driven, so
            // this render is what resumes a stopped slide when a positive point is
            // back in view.
            state.tabVisible = Boolean(props.active && enabled);
            if (state.tabVisible) armSlide();

            /* ---------- resources ---------- */

            const msgRes = session
                ? Server.Resource(messagePath(sessionId), session.messagesVersion, undefined, { server })
                : null;
            // Keep the last good list while the resource refetches (status
            // "loading"/"error"): emptying it here would rebuild the context chart
            // from the older context snapshot for the duration of the fetch — the
            // stale frame the remote app showed. Newest first from the endpoint;
            // the turn analysis wants chronological order.
            if (msgRes && msgRes.status === "ready" && Array.isArray(msgRes.json?.data)) {
                state.loaded = msgRes.json.data.slice().reverse();
            }
            const loaded = state.loaded;

            /* ---------- transitions ---------- */

            const firstRender = !state.initialized;
            const mounting = state.prevActive === false && props.active;

            // A remount starts the chart clock fresh (the legacy chart component
            // mounts with Date.now()).
            if (mounting) state.chartNow = undefined;

            // Mount or re-show: load the active history (with the loading row) and
            // the capture.
            if (enabled && (firstRender || mounting)) {
                state.fullVersion++;
                state.refreshing = true;
                loadCapture(state, sessionId, scope);
            }

            // Busy -> idle: refresh silently so the totals drop to the finished
            // turn without a loading row.
            if (enabled && !firstRender && state.prevBusy && !running) {
                state.fullVersion++;
                loadCapture(state, sessionId, scope);
            }

            // A compaction changes the active history. Refresh as soon as it
            // completes so the totals drop to the new range instead of waiting for
            // the whole turn to end (auto-compaction happens mid-turn). Not gated
            // on the switch (the history itself changed) and not on the mount
            // render (the mount already loads).
            if (!firstRender && !mounting) {
                let compactionId: string | undefined;
                for (let index = loaded.length - 1; index >= 0; index--) {
                    const message = loaded[index];
                    if (message && message.type === "compaction" && message.status === "completed") {
                        compactionId = String(message.id);
                        break;
                    }
                }
                if (compactionId !== undefined && compactionId !== state.lastCompactionId) {
                    state.fullVersion++;
                    loadCapture(state, sessionId, scope);
                }
                state.lastCompactionId = compactionId;
            }

            // The switch came back on (from another window or a refresh): reload
            // with the loading row.
            if (!firstRender && !state.prevEnabled && enabled) {
                state.fullVersion++;
                state.refreshing = true;
                loadCapture(state, sessionId, scope);
            }

            const ctxRes = session
                ? Server.Resource(
                      `/api/session/${encodeURIComponent(sessionId)}/context`,
                      String(state.fullVersion),
                      undefined,
                      { server },
                  )
                : null;
            if (ctxRes && ctxRes.status === "ready") {
                state.full = Array.isArray(ctxRes.json?.data) ? ctxRes.json.data : [];
                state.error = null;
                state.refreshing = false;
            } else if (ctxRes && ctxRes.status === "error") {
                // Keep the last good data; the banner reports the failure.
                state.error = ctxRes.error ?? "unknown error";
                state.refreshing = false;
            }

            /* ---------- derivations ---------- */

            const now = Date.now();
            const dark = Theme.IsDark();
            const palette = charts.palette(dark);

            const timeline = metrics.mergeTimeline(state.full, loaded);
            const activeMessages = metrics.mergeMessages(state.full, loaded);
            const turns = metrics.findTurns(timeline);
            const lastTurn = metrics.lastAssistantTurn(turns);
            const turnMetrics = lastTurn ? metrics.analyzeTurn(lastTurn, now, running) : undefined;
            const sessionMetrics = metrics.analyzeSession(timeline);
            const activeMetrics = metrics.analyzeSession(activeMessages);
            const sessionSamples = history.stepSamples(timeline);
            const contextSeries = history.contextSamples(timeline);
            const contextMarks = history.compactionCheckpoints(timeline, contextSeries);
            // The header's accumulated figure stays the prompt sum (how much
            // prompt the session sent); the chart now plots native context
            // tokens (contextTokens), so accumulate the prompt separately
            // instead of summing the chart series.
            let contextAccumulated = 0;
            for (const message of timeline) contextAccumulated += history.promptTokens(message);
            const contextVisible = history.requestWindow(contextSeries, settings.contextWindow());
            const contextLast = contextVisible.length > 0 ? contextVisible[contextVisible.length - 1] : undefined;
            // Y scale only grows: a new window cut (one request entering) must not
            // rescale the chart and make the area jump. Reset on remount so a
            // reopened panel starts from the current series.
            if (mounting) {
                state.contextScaleMax = undefined;
                state.contextFingerprint = undefined;
            }
            // Pin on every build, not only when there are samples: tokenScale(0) is
            // the floor (TOKEN_STEPS[0]), so the scale is always a valid positive
            // number and contextSvg needs no windowed-max fallback.
            const seenMax = history.tokenScale(history.maxValue(contextSeries) ?? 0);
            if (state.contextScaleMax === undefined || seenMax > state.contextScaleMax) {
                state.contextScaleMax = seenMax;
            }
            // The context chart normalizes by index against the pinned scale, so
            // a streaming delta that adds no new context sample produces an
            // identical chart geometry — the memo key below includes the window
            // fingerprint so such rebuilds are cheap no-ops in the chart path.
            const contextFingerprint = [
                contextVisible.length,
                contextVisible[0] ? `${contextVisible[0].t}:${contextVisible[0].value}` : "-",
                contextVisible.length > 0
                    ? `${contextVisible[contextVisible.length - 1].t}:${contextVisible[contextVisible.length - 1].value}`
                    : "-",
                state.contextScaleMax ?? 0,
                contextMarks.length,
                contextMarks.length > 0 ? `${contextMarks[0].t}:${contextMarks[contextMarks.length - 1].t}` : "-",
            ].join("|");

            const liveSamples = liveStore.samplesFor(sessionId);
            const latestLive = liveStore.latestSample(sessionId);

            // The slide gate's source of truth: the newest positive sample the chart
            // draws (step points + live buffer). The buffer only receives step points
            // while the session is busy, so the turn's final point — pushed as it
            // flips idle — is invisible to a buffer-only scan; recording it here keeps
            // the clock sliding until that point leaves the window instead of
            // stranding the frame with it still drawn.
            state.lastPositiveT = charts.lastPositiveTime(sessionSamples, liveSamples);

            // The rate window slides only at the 33 ms slide clock's ticks (the
            // stored chartNow): a host-driven re-render between ticks — a streamed
            // delta bumping the message version — keeps the same frame instead of
            // sliding at the token cadence. A newest sample ahead of the clock
            // resyncs it (the legacy's re-sync effect).
            let chartNow = state.chartNow;
            if (chartNow === undefined) chartNow = state.chartNow = now;
            else if (latestLive !== undefined && latestLive.t > chartNow) {
                chartNow = state.chartNow = latestLive.t;
            }

            // Idle: the gauge drops to zero like the chart; the last step's rate is
            // only a fallback while the first live sample of a new turn is missing.
            let currentRate: number | undefined;
            if (turnMetrics) {
                if (!running) currentRate = 0;
                else if (latestLive !== undefined) currentRate = latestLive.value;
                else {
                    const steps = turnMetrics.steps;
                    const last = steps[steps.length - 1];
                    currentRate = last?.rate ?? turnMetrics.rate;
                }
            }

            let averageRate: number | undefined = sessionMetrics.rate;
            if (averageRate === undefined) {
                const values = sessionSamples
                    .map((sample: any) => sample.value)
                    .filter((value: any) => value > 0);
                if (values.length > 0) {
                    averageRate = values.reduce((sum: number, value: number) => sum + value, 0) / values.length;
                }
            }

            const reasoningTokens = turnMetrics
                ? turnMetrics.reasoningTokens > 0
                    ? turnMetrics.reasoningTokens
                    : turnMetrics.reasoningTextTokens
                : 0;
            const reasoningShare =
                turnMetrics && turnMetrics.outputTokens > 0
                    ? (reasoningTokens / turnMetrics.outputTokens) * 100
                    : undefined;

            // The sampler rebuilds every call on each tick; reuseToolCalls keeps
            // the object of the untouched ones so the rows below do not rebuild.
            const toolCalls = metrics.reuseToolCalls(state.toolCalls, turnMetrics?.toolCalls ?? []);
            state.toolCalls = toolCalls;
            const turnTools = {
                calls: toolCalls,
                ok: toolCalls.filter((call: any) => call.status === "ok").length,
                error: toolCalls.filter((call: any) => call.status === "error").length,
                running: toolCalls.filter((call: any) => call.status === "running").length,
                totalMs: toolCalls.reduce((sum: number, call: any) => sum + (call.durationMs ?? 0), 0),
            };

            const tokenParts = tokenPartsOf(activeMetrics, palette);
            const contextSources = contextSourcesOf(activeMetrics, state.capture, palette);

            // The context limit of the last request's model (the server caps the
            // prompt at the model's context window).
            const lastRequest = activeMetrics.lastRequest;
            let contextLimit: number | undefined;
            if (lastRequest && lastRequest.model) {
                try {
                    const info = Models.Get(String(lastRequest.model.providerID), String(lastRequest.model.id));
                    if (info && typeof info.contextLimit === "number" && info.contextLimit > 0) {
                        contextLimit = info.contextLimit;
                    }
                } catch {
                    // Unknown model: no limit marker.
                }
            }

            // The context line reads the native context value (the same counter
            // the chart's last sample carries), so "context / limit" is in sync
            // with the native readout; fall back to the prompt total when there
            // is no sample yet.
            const contextTotal = contextLast ? contextLast.value : tokenParts.total;
            const contextUsage =
                contextLimit !== undefined && contextTotal > 0
                    ? (contextTotal / contextLimit) * 100
                    : undefined;

            // Mirrors the server's calculateCeiling: 15% of the window, at least
            // 16k when the window has room for two reserves.
            let compactionAt: number | undefined;
            if (contextLimit !== undefined) {
                const reserve = Math.max(
                    Math.floor(contextLimit * 0.15),
                    contextLimit >= 2 * 16_000 ? 16_000 : 0,
                );
                compactionAt = Math.min(1, Math.max(0, (contextLimit - reserve) / contextLimit));
            }

            // The prompt line links to the System prompt tab; the token estimate is
            // the capture's own bytes ÷ 4, the same basis as the system segment.
            const systemPromptTokens = state.capture ? Math.ceil(state.capture.totalBytes / 4) : 0;

            // The gauge scale only grows during a session, so the arc never jumps.
            const observedValues = [
                sessionMetrics.maxRate,
                sessionMetrics.rate,
                turnMetrics?.rate,
                ...sessionSamples.map((sample: any) => sample.value),
                ...liveSamples.map((sample: any) => sample.value),
            ].filter(
                (value: any) => typeof value === "number" && Number.isFinite(value) && value > 0,
            );
            const observed = observedValues.length > 0 ? Math.max(...observedValues) : 0;
            const nextGaugeMax = history.niceScale(observed);
            if (nextGaugeMax > state.gaugeMax) state.gaugeMax = nextGaugeMax;

            /* ---------- cost card ---------- */

            const selected = settings.selected();
            const costActive = props.active && enabled;
            const costState = state.cost;
            const costKey = `${costActive ? "1" : "0"}|${selected ?? ""}|${costState.reloadCounter}`;
            if (costState.lastLoadKey !== costKey) {
                costState.lastLoadKey = costKey;
                if (costActive) loadCost(state, scope, selected);
                else disarmCost(state);
            }
            // New readings arrive with every response; the periodic reload keeps
            // the card current while the panel stays open. The next render re-arms.
            if (costActive) {
                if (costState.timer === null) {
                    costState.timer = task.delay(COST_RELOAD_SECONDS, () => {
                        costState.timer = null;
                        if (task.signal.aborted) return;
                        if (Layout.PanelState("stats", sessionId) === "closed") return;
                        costState.reloadCounter++;
                        redraw.Fire();
                    });
                }
            } else if (costState.timer !== null) {
                task.cancel(costState.timer);
                costState.timer = null;
            }

            const costModel = costState.loaded ? charts.buildCostModel(costState.loaded, selected, now) : null;

            /* ---------- frame ---------- */

            const frame = {
                props,
                sessionId,
                state,
                enabled,
                busy,
                running,
                now,
                rateNow: chartNow,
                dark,
                palette,
                loaded,
                turnMetrics,
                sessionMetrics,
                sessionSamples,
                liveSamples,
                currentRate,
                averageRate,
                reasoningTokens,
                reasoningShare,
                turnTools,
                tokenParts,
                contextSources,
                contextSeries,
                contextMarks,
                contextAccumulated,
                contextLast,
                contextTotal,
                contextScaleMax: state.contextScaleMax,
                contextFingerprint,
                contextLimit,
                contextUsage,
                compactionAt,
                systemPromptTokens,
                gaugeMax: state.gaugeMax,
                range: settings.range(),
                contextWindow: settings.contextWindow(),
                empty: sessionMetrics.steps === 0,
                modelLabel: turnMetrics?.model?.id ?? T("stats.unknownModel"),
                costModel,
                costActive,
                toolDuration: (call: any) => {
                    if (call.durationMs !== undefined) return call.durationMs;
                    if (call.startedAt !== undefined) return Math.max(0, now - call.startedAt);
                    return undefined;
                },
                handlers: {
                    toggle: () => toggleHeader(sessionId, scope),
                    refresh: () => {
                        // No redraw.Fire(): the refetch bumps the generations and
                        // rebuilds once when data lands; an extra immediate rebuild
                        // re-composites every chart layer for a frame (flicker).
                        state.fullVersion++;
                        state.refreshing = true;
                    },
                    setRange: (range: string) => settings.setRange(range),
                    setContextWindow: (size: number) => settings.setContextWindow(size),
                    selectProvider: (providerID: string) => settings.select(providerID),
                    costRetry: () => {
                        costState.reloadCounter++;
                        redraw.Fire();
                    },
                    openPrompt: () => Layout.OpenPanel("stats", { sessionId, instance: "prompt" }),
                },
            };

            state.initialized = true;
            state.prevActive = props.active;
            state.prevBusy = running;
            state.prevEnabled = enabled;

            const version = [
                I18n.Locale().id,
                redraw.Version(),
                session ? `${session.version}:${session.messagesVersion}` : "none",
                state.fullVersion,
                state.full.length,
                state.error ?? "",
                state.refreshing ? "1" : "0",
                running ? "1" : "0",
                state.gaugeMax,
                settings.version(),
                state.capture?.hash ?? "",
                costState.reloadCounter,
                costState.loading ? "1" : "0",
                costState.error ?? "",
                costState.loaded?.at ?? "",
                ctxRes ? ctxRes.generation : "",
                msgRes ? msgRes.generation : "",
                // Context chart: only a window-content change (fingerprint) or a
                // scale growth rebuilds it; streaming deltas that do not change
                // the windowed series keep the same memo key so the chart is not
                // re-composited on every bump.
                contextFingerprint,
            ].join("|");

            if (TRACE) {
                traceN += 1;
                console.log(
                    `[stats-trace] #${traceN} render v=${version} acc=${frame.contextAccumulated} pts=${frame.contextSeries.length}` +
                        ` full=${state.full.length} msgGen=${msgRes ? msgRes.generation : "-"} ctxGen=${ctxRes ? ctxRes.generation : "-"}`,
                );
            }
            return view.Memo("stats-body", version, () => {
                if (TRACE) console.log(`[stats-trace] #${traceN} build acc=${frame.contextAccumulated} pts=${frame.contextSeries.length}`);
                return buildBody(view, frame);
            });
        }

    /* ---------- body ---------- */

    function buildBody(view: any, frame: any) {
        const width = Math.max(0, frame.props.width - CHART_INSET);

        const head = ui.row({ w: "full", gap: 8, align: "center", pt: 1, px: 2 }, [
            ui.text(T("stats.title"), { size: 13, weight: 600, color: "text-base" }),
            ui.box({ grow: 1 }),
            ui.iconButton({
                key: "stats-toggle",
                icon: frame.enabled ? "stop" : "fill-triangle-down",
                label: frame.enabled ? T("observability.stop") : T("observability.start"),
                variant: "ghost-muted",
                size: "small",
                disabled: frame.busy,
                onPress: view.Handler(() => frame.handlers.toggle()),
            }),
            frame.enabled
                ? ui.iconButton({
                      key: "stats-refresh",
                      icon: "outline-rotate-clockwise",
                      label: T("stats.refresh"),
                      variant: "ghost-muted",
                      size: "small",
                      onPress: view.Handler(() => frame.handlers.refresh()),
                  })
                : null,
        ]);

        if (!frame.enabled) {
            // The header toggle is the only start action; no duplicate button here.
            return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, [
                head,
                ui.col({ w: "full", grow: 1 }, [emptyState("stop", T("stats.disabled"), T("stats.disabledHint"))]),
            ]);
        }

        const children: any[] = [];
        if (frame.state.error) {
            children.push(errorBox(`${T("stats.historyError")}: ${frame.state.error}`));
        }
        // Only blank-out on the first load / when there is nothing to show:
        // a refresh must keep the current charts on screen (a refresh that
        // swaps in a loading row and rebuilds every chart layer flickers).
        if (frame.state.refreshing && frame.empty) {
            children.push(loadingRow(T("stats.loading")));
        }
        if (frame.empty) {
            children.push(emptyState("window-analytics", T("stats.empty"), T("stats.emptyHint")));
        } else {
            children.push(rateCard(view, frame, width));
            children.push(turnCard(view, frame));
            children.push(sessionCard(frame));
            children.push(contextCard(view, frame, width));
            children.push(costCard(view, frame, width));
            children.push(
                ui.row({ w: "full", gap: 6, align: "center", px: 2 }, [
                    ui.icon("info", { size: 11, color: "text-faint" }),
                    ui.text(T("stats.note"), { size: 10, color: "text-faint", wrap: true }),
                ]),
            );
        }

        return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, [
            head,
            ui.col({ w: "full", grow: 1, gap: 10, scrollY: true }, children),
        ]);
    }

    /* ---------- rate card ---------- */

    function rateCard(view: any, frame: any, width: number) {
        const gaugeArgs = {
            value: frame.currentRate,
            average: frame.averageRate,
            max: frame.gaugeMax,
            unit: T("stats.rate"),
            aria: `${T("stats.rate")}: ${fmt.formatRate(frame.currentRate)}, ${T("stats.avg")}: ${fmt.formatRate(frame.averageRate)}, ${T("stats.max")}: ${fmt.formatRate(frame.gaugeMax, 0)}`,
            fmt,
            dark: frame.dark,
        };

        const meta = [
            ui.text(frame.modelLabel, { size: 11, weight: 650, color: "text-muted", noWrap: true, label: frame.modelLabel }),
        ];
        if (frame.running && frame.currentRate === undefined) {
            meta.push(ui.text(T("stats.waiting"), { size: 11, color: "status-info" }));
        }
        if (frame.averageRate !== undefined) {
            meta.push(
                ui.rich(
                    [
                        `${T("stats.sessionAvg")} `,
                        { text: fmt.formatRate(frame.averageRate), bold: true, color: "text-base" },
                        ` ${T("stats.rate")}`,
                    ],
                    { size: 11, color: "text-faint" },
                ),
            );
        }
        meta.push(
            ui.rich(
                [
                    `${T("stats.max")} `,
                    { text: fmt.formatRate(frame.gaugeMax, 0), bold: true, color: "text-base" },
                    ` ${T("stats.rate")}`,
                ],
                { size: 11, color: "text-faint" },
            ),
        );

        const hero = ui.row({ w: "full", gap: 8, align: "center" }, [
            charts.gaugeSurfaceNode(Images, { ...gaugeArgs, w: GAUGE_W, h: GAUGE_H }) ??
                charts.chartImage(Images, charts.gaugeSvg(gaugeArgs), GAUGE_W, GAUGE_H, null),
            ui.col({ grow: 1, gap: 2, align: "start" }, meta),
        ]);

        const chartHead = ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.text(T("stats.history").toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-muted" }),
            ui.box({ grow: 1 }),
            // Text buttons, not ui.segmented: the contract's segmented item is
            // icon-only (icon required), and the legacy shows the window text.
            ui.row({ gap: 4, align: "center" }, RANGES.map((range: any) =>
                ui.button({
                    key: `stats-range-${range}`,
                    text: T(`stats.window${range}`),
                    size: "small",
                    variant: frame.range === range ? "neutral" : "ghost-muted",
                    pressed: frame.range === range,
                    onPress: view.Handler(() => frame.handlers.setRange(range)),
                }),
            )),
        ]);

        const rateW = Math.max(charts.RATE_MIN_WIDTH, Math.round(width));
        const rateArgs = {
            sessionSamples: frame.sessionSamples,
            liveSamples: frame.liveSamples,
            live: frame.running,
            range: frame.range,
            width: rateW,
            now: frame.rateNow,
            fmt,
            labels: { avg: T("stats.avg") },
            dark: frame.dark,
        };

        const pillProps: UiPillProps = { text: frame.running ? T("stats.generating") : T("stats.stopped") };
        if (frame.running) pillProps.tone = "accent";
        return card([
            cardHead(T("stats.rateCard"), null, [ui.pill(pillProps)]),
            hero,
            ui.col({ w: "full", gap: 6 }, [
                chartHead,
                charts.rateSurfaceNode(Images, rateArgs) ??
                    charts.chartImage(Images, charts.rateSvg(rateArgs), rateW, RATE_H, null),
            ]),
        ]);
    }

    /* ---------- turn card ---------- */

    function turnCard(_view: any, frame: any) {
        const turn = frame.turnMetrics;
        const tools = frame.turnTools;

        const quick = ui.col({ w: "full", cols: 3, gap: 6 }, [
            quickCell(T("stats.duration"), fmt.formatDuration(turn?.durationMs), null),
            quickCell(T("stats.output"), fmt.formatTokens(turn?.outputTokens ?? 0), T("stats.tokens")),
            quickCell(T("stats.firstToken"), fmt.formatDuration(turn?.firstTokenMs), null),
        ]);

        const reasonTint = charts.mix(frame.palette.reason, frame.palette.card, 0.12);
        const toolTint = charts.mix(frame.palette.tools, frame.palette.card, 0.12);

        const metricsRow = ui.col({ w: "full", cols: 2, gap: 6 }, [
            ui.row({ grow: 1, gap: 6, align: "center" }, [
                ui.box({ w: 20, h: 20, radius: 7, fill: reasonTint, align: "center", justify: "center", shrink: false }, [
                    ui.icon("brain", { size: 13, color: frame.palette.reason }),
                ]),
                ui.col({ grow: 1, gap: 1 }, [
                    ui.text(T("stats.reasoning"), { size: 10, weight: 600, color: "text-muted" }),
                    ui.rich(
                        [
                            { text: fmt.formatTokens(frame.reasoningTokens), bold: true, color: "text-base" },
                            ` ${T("stats.tokens")} · `,
                            { text: fmt.formatDuration(turn?.reasoningMs), bold: true, color: "text-base" },
                            " · ",
                            { text: fmt.formatPercent(frame.reasoningShare), bold: true, color: "text-base" },
                            ` ${T("stats.shareOfOutput")}`,
                        ],
                        { size: 10, color: "text-faint", noWrap: true },
                    ),
                ]),
            ]),
            ui.row({ grow: 1, gap: 6, align: "center" }, [
                ui.box({ w: 20, h: 20, radius: 7, fill: toolTint, align: "center", justify: "center", shrink: false }, [
                    ui.icon("terminal", { size: 13, color: frame.palette.tools }),
                ]),
                ui.col({ grow: 1, gap: 1 }, [
                    ui.text(T("stats.tools"), { size: 10, weight: 600, color: "text-muted" }),
                    ui.rich(
                        [
                            { text: String(tools.calls.length), bold: true, color: "text-base" },
                            ` ${T("stats.calls")} · `,
                            { text: String(tools.ok), bold: true, color: "text-base" },
                            ` ${T("tool.ok")} · `,
                            { text: String(tools.error), bold: true, color: "text-base" },
                            ` ${T("tool.error")} · `,
                            { text: fmt.formatDuration(tools.totalMs), bold: true, color: "text-base" },
                        ],
                        { size: 10, color: "text-faint", noWrap: true },
                    ),
                ]),
            ]),
        ]);

        const toolRows =
            tools.calls.length === 0
                ? [ui.col({ w: "full", grow: 1, align: "center", justify: "center" }, [
                      ui.text(T("stats.noToolCalls"), { size: 10, color: "text-faint" }),
                  ])]
                : tools.calls.map((call: any) => {
                      const dotColor =
                          call.status === "ok"
                              ? "status-success"
                              : call.status === "error"
                                ? "status-danger"
                                : "status-info";
                      const duration = frame.toolDuration(call);
                      const durationColor =
                          call.status === "error"
                              ? "status-danger"
                              : call.status === "running"
                                ? "status-info"
                                : "text-faint";
                      return ui.row(
                          {
                              key: `stats-tool-${call.id}`,
                              w: "full",
                              gap: 7,
                              align: "center",
                              pad: 4,
                              px: 6,
                              radius: 6,
                              help: call.full,
                          },
                          [
                              ui.box({ w: 6, h: 6, radius: 3, fill: dotColor, shrink: false }),
                              // Long rows truncate instead of bursting the panel width
                              // (legacy parity); the row help keeps call.full.
                              ui.text(call.name, { size: 10, mono: true, color: "text-base", truncate: true, shrink: true }),
                              call.detail
                                  ? ui.text(call.detail, { size: 10, mono: true, color: "text-faint", truncate: true, grow: 1, pr: 6 })
                                  : ui.box({ grow: 1 }),
                              // The duration column keeps a margin from the row edge
                              // so the truncated end never crowds it (Rafael, 2026-12-18).
                              ui.text(
                                  duration !== undefined ? fmt.formatDuration(duration) : T("tool.running"),
                                  { size: 10, tabular: true, color: durationColor, noWrap: true, shrink: false, pr: 4 },
                              ),
                          ],
                      );
                  });

        return card([
            cardHead(T("stats.turnCard"), null, [
                ui.text(turn?.agent ?? "—", { size: 10, mono: true, color: "text-faint", noWrap: true }),
            ]),
            quick,
            metricsRow,
            ui.col({ w: "full", h: TOOL_LIST_H, gap: 1, scrollY: true }, toolRows),
        ]);
    }

    function quickCell(label: string, value: any, small: string | null) {
        const children = [
            ui.text(label.toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-faint" }),
        ];
        if (small === null) {
            children.push(ui.text(value, { size: 12.5, weight: 650, color: "text-base", tabular: true, noWrap: true }));
        } else {
            children.push(
                ui.rich(
                    [
                        value,
                        { text: ` ${small}`, size: 10, color: "text-faint" },
                    ],
                    { size: 12.5, weight: 650, color: "text-base", tabular: true },
                ),
            );
        }
        return ui.col({ grow: 1, gap: 2 }, children);
    }

    /* ---------- session card ---------- */

    function sessionCard(frame: any) {
        const session = frame.sessionMetrics;
        return card([
            cardHead(T("stats.session"), null, null),
            ui.col({ w: "full", cols: 2, gap: 6 }, [
                statCell(T("stats.turns"), String(session.turns), null),
                statCell(T("stats.steps"), String(session.steps), null),
                statCell(T("stats.avgResponse"), fmt.formatDuration(session.averageStepMs), null),
                statCell(T("stats.avgTurn"), fmt.formatDuration(session.averageTurnMs), null),
                statCell(T("stats.avgRate"), fmt.formatRate(frame.averageRate), T("stats.rate")),
                statCell(T("stats.tokens"), fmt.formatTokens(metrics.totalTokens(session.tokens)), null),
                statCell(T("stats.cost"), fmt.formatCost(session.cost), "USD"),
            ]),
        ]);
    }

    function statCell(label: string, value: any, small: string | null) {
        const children = [
            ui.text(label.toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-faint" }),
        ];
        if (small === null) {
            children.push(ui.text(value, { size: 14.5, weight: 650, color: "text-base", tabular: true, noWrap: true }));
        } else {
            children.push(
                ui.rich(
                    [
                        value,
                        { text: ` ${small}`, size: 10, color: "text-faint" },
                    ],
                    { size: 14.5, weight: 650, color: "text-base", tabular: true },
                ),
            );
        }
        return ui.col({ grow: 1, gap: 1 }, children);
    }

    /* ---------- context card ---------- */

    function contextCard(view: any, frame: any, width: number) {
        // The last-value and accumulated figures moved to the context line below
        // (the red row), so the header keeps only the window selector.
        const headRight: any[] = [];
        // Text buttons, not ui.segmented: the contract's segmented item is
        // icon-only (icon required), and the legacy shows the request counts.
        headRight.push(
            ui.row({ gap: 4, align: "center" }, history.CONTEXT_WINDOW_SIZES.map((size: any) =>
                ui.button({
                    key: `stats-context-window-${size}`,
                    text: String(size),
                    size: "small",
                    variant: frame.contextWindow === size ? "neutral" : "ghost-muted",
                    pressed: frame.contextWindow === size,
                    onPress: view.Handler(() => frame.handlers.setContextWindow(size)),
                }),
            )),
        );

        const ctxW = Math.max(charts.CTX_MIN_WIDTH, Math.round(width));
        const ctxSvg = charts.contextSvg({
            samples: frame.contextSeries,
            checkpoints: frame.contextMarks,
            windowSize: frame.contextWindow,
            scaleMax: frame.contextScaleMax,
            width: ctxW,
            fmt,
            labels: {
                noSamples: T("stats.noContextSamples"),
                firstRequest: T("stats.contextFirstRequest"),
                lastRequest: T("stats.contextLastRequest"),
            },
            dark: frame.dark,
        });

        const children = [cardHead(T("stats.contextCard"), null, headRight), charts.contextCanvas(ctxSvg, ctxW, CONTEXT_H, frame.dark)];

        if (frame.tokenParts.hasRequest) {
            children.push(contextBlock(view, frame));
        }
        return card(children);
    }

    function contextBlock(view: any, frame: any) {
        const limit = frame.contextLimit;
        const usage = frame.contextUsage;

        const headChildren = [
            ui.text(fmt.formatTokens(frame.contextTotal), { size: 11, weight: 650, color: "text-base", tabular: true }),
        ];
        if (limit !== undefined) {
            headChildren.push(ui.text("/", { size: 11, color: "text-faint" }));
            headChildren.push(ui.text(fmt.formatTokens(limit), { size: 11, color: "text-faint", tabular: true }));
            // The accumulated prompt sum sits beside the context line (moved out
            // of the card header, which kept only the window selector).
            if (frame.contextAccumulated > 0) {
                headChildren.push(
                    ui.text(T("stats.contextAccumulated", { total: fmt.formatTokens(frame.contextAccumulated) }), {
                        size: 10,
                        color: "text-faint",
                        tabular: true,
                        help: T("stats.contextAccumulatedHint"),
                    }),
                );
            }
            headChildren.push(ui.box({ grow: 1 }));
            const usageColor =
                usage !== undefined && usage >= 85
                    ? "status-danger"
                    : usage !== undefined && usage >= 60
                      ? "status-warning"
                      : "text-base";
            headChildren.push(
                ui.text(fmt.formatPercent(usage, 1), { size: 11, weight: 650, color: usageColor, tabular: true }),
            );
        }

        const usedPct = limit !== undefined ? Math.min(100, usage ?? 0) : 100;
        const barW = Math.max(120, Math.round(frame.props.width - CHART_INSET));
        const barSvg = charts.contextBarSvg({
            entries: frame.contextSources.entries,
            usedPct,
            compactionAt: frame.compactionAt,
            width: barW,
            labels: { compactionPoint: T("stats.compactionPoint") },
            dark: frame.dark,
        });

        const legend = frame.contextSources.entries.map((entry: any) =>
            ui.row({ gap: 4, align: "center" }, [
                ui.box({ w: 7, h: 7, radius: 2, fill: entry.color, shrink: false }),
                ui.rich(
                    [
                        `${T(entry.labelKey)} `,
                        { text: fmt.formatTokens(entry.value), bold: true, color: "text-base" },
                        " ",
                        // No `tabular`: the host validates ui.rich segment props
                        // and rejects unknown ones (2.6.4 halts the whole panel);
                        // ui.text keeps it.
                        { text: fmt.formatPercent(entry.share), color: "text-faint" },
                    ],
                    { size: 10, color: "text-faint" },
                ),
            ]),
        );

        const blockChildren = [
            ui.row({ w: "full", gap: 5, align: "end" }, headChildren),
            charts.chartCanvas(Images, barSvg, barW, CONTEXT_BAR_H, null, frame.dark),
            ui.row({ w: "full", gap: 8, wrap: true }, legend),
        ];

        if (frame.state.capture) {
            blockChildren.push(
                ui.button({
                    key: "stats-prompt-line",
                    text: T("stats.promptLine", { tokens: fmt.formatTokens(frame.systemPromptTokens) }),
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => frame.handlers.openPrompt()),
                }),
            );
        } else {
            blockChildren.push(
                ui.row({ w: "full", gap: 6, align: "center", mt: 3 }, [
                    ui.icon("info", { size: 10, color: "text-faint" }),
                    ui.text(T("stats.contextNoSystem"), { size: 10, color: "text-faint", wrap: true }),
                ]),
            );
        }

        return ui.col({ w: "full", gap: 3 }, blockChildren);
    }

    /* ---------- cost card ---------- */

    function costCard(view: any, frame: any, width: number) {
        const costState = frame.state.cost;
        const model = frame.costModel;

        const headRight: any[] = [];
        if (model && model.providers.length > 0) {
            headRight.push(
                ui.select({
                    key: "stats-cost-provider",
                    label: T("stats.costProvider"),
                    options: model.providers.map((entry: any) => ({
                        value: entry.providerID,
                        label: `${entry.providerID} · ${fmt.formatCost(entry.spend)}`,
                    })),
                    value: model.id ?? "",
                    onChange: view.Handler((event: any) => frame.handlers.selectProvider(event.value || null)),
                }),
            );
        }
        headRight.push(
            ui.iconButton({
                key: "stats-cost-refresh",
                icon: "outline-rotate-clockwise",
                label: T("stats.refresh"),
                variant: "ghost-muted",
                size: "small",
                onPress: view.Handler(() => frame.handlers.costRetry()),
            }),
        );

        const children = [cardHead(T("stats.costTitle"), T("stats.costHint"), headRight)];

        if (costState.error) {
            children.push(
                errorBox(
                    `${T("stats.costError")}: ${costState.error}`,
                    T("stats.costRetry"),
                    view.Handler(() => frame.handlers.costRetry()),
                ),
            );
        }
        if (costState.loading && !costState.loaded) {
            children.push(loadingRow(T("stats.costLoading")));
        }
        if (costState.loaded && model && model.gatewayBlocked) {
            children.push(emptyState("stop", T("stats.costGatewayEmpty"), T("stats.costGatewayEmptyHint")));
        }
        if (model && model.id !== null && !model.gatewayBlocked) {
            children.push(costBody(view, frame, model, width));
        }
        return card(children);
    }

    function costBody(_view: any, frame: any, model: any, width: number) {
        const currentLabel =
            model.budget !== undefined
                ? fmt.formatPercent(cost.percentOf(model.current, model.budget))
                : fmt.formatCost(model.current);
        const limitMeta =
            model.budget !== undefined
                ? T("stats.costOfLimit", { spent: fmt.formatCost(model.current), limit: fmt.formatCost(model.budget) })
                : T("stats.costNoLimit");
        let summary: string;
        if (model.budget === undefined) summary = T("stats.costNoLimit");
        else if (model.crossed) summary = T("stats.costReached");
        else if (model.crossing === undefined) summary = T("stats.costUnreachable");
        else summary = T("stats.costBalanceEnds", { date: fmt.formatCostDate(model.crossing, true) });

        const kpi = ui.row({ w: "full", gap: 6, align: "end", wrap: true }, [
            ui.text(T("stats.costCurrent").toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-faint" }),
            ui.text(currentLabel, {
                size: 15,
                weight: 650,
                color: model.crossed ? "status-warning" : "text-base",
                tabular: true,
            }),
            ui.text(limitMeta, { size: 10, color: "text-muted", tabular: true }),
            ui.box({ grow: 1 }),
            ui.text(summary, { size: 10, color: model.crossed ? "status-warning" : "text-muted" }),
        ]);

        const costW = Math.max(charts.COST_MIN_WIDTH, Math.round(width));
        const costSvg = charts.costSvg(model, costW, fmt, { costLimit: T("stats.costLimit") }, frame.dark);

        const averageLabel =
            model.budget !== undefined
                ? T("stats.costAverageLine", { value: fmt.formatPercent(cost.percentOf(model.average, model.budget)) })
                : T("stats.costAverageLine", { value: fmt.formatCost(model.average) });
        const averageText = model.hasRate
            ? averageLabel
            : model.readings >= 2
              ? T("stats.costAverageIdle")
              : T("stats.costWaiting");

        const legend = [
            ui.row({ gap: 4, align: "center" }, [
                ui.box({ w: 9, h: 2, radius: 1, fill: frame.palette.output, shrink: false }),
                ui.text(T("stats.costLegendUsage").toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-muted" }),
            ]),
        ];
        if (model.projected.length > 0) {
            legend.push(
                ui.row({ gap: 4, align: "center" }, [
                    ui.box({ w: 9, h: 2, radius: 1, fill: charts.costBlends(frame.dark).forecast, shrink: false }),
                    ui.text(T("stats.costLegendForecast").toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-muted" }),
                ]),
            );
        }
        if (model.budget !== undefined) {
            legend.push(
                ui.row({ gap: 4, align: "center" }, [
                    ui.box({ w: 9, h: 2, radius: 1, fill: "text-faint", shrink: false }),
                    ui.text(T("stats.costLegendLimit").toUpperCase(), { size: 10, weight: 600, tracking: 0.5, color: "text-muted" }),
                ]),
            );
        }

        const footer = ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
            ui.text(averageText, {
                size: 10,
                color: "text-muted",
                tabular: true,
                help: model.hasRate ? T("stats.costAverageHint") : undefined,
            }),
            ui.box({ grow: 1 }),
            ui.row({ gap: 10, align: "center" }, legend),
        ]);

        return ui.col({ w: "full", gap: 6 }, [
            kpi,
            charts.chartCanvas(Images, costSvg, costW, COST_H, null, frame.dark),
            footer,
            ui.text(T("stats.costNote"), { size: 10, color: "text-faint", wrap: true }),
        ]);
    }

    return { render };
}

module.exports = { createStatsBody };
})();
