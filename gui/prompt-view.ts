// System prompt tab (Psychoscript port of src/gui/prompt.tsx).
//
// The server captures the composed prompt on every request; this view reads
// the latest capture over RPC and groups the parts into Fixed, Added and
// Dynamic sources. Copying and saving are explicit actions; the prompt stays
// local.
//
// Parity gaps vs the legacy panel (the contract has no DOM): the ScrollNav
// keyboard navigation and the part bodies' internal scroll are gone (the
// panel's scrollY container replaces them); the raw view uses the native
// `ui.code` node instead of a <pre> (same pre-wrap picture, virtualized);
// the copy flash relies on the toast plus the icon swap; the render-mode
// preference lives at module scope like the legacy's module-level signal.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const ui = require("@opencode/ui");
    const { rpcErrorMessage } = require("./rpc");

    /** Parts longer than this are previewed until "Show all" (legacy: 4000). */
    const PREVIEW_LIMIT = 4000;

    const GROUPS = ["fixed", "added", "dynamic"];
    const FILTERS = ["all", "fixed", "added", "dynamic"];

    /** Segmented icons for the source filter (the contract requires one per item). */
    const FILTER_ICON = {
        all: "checklist",
        fixed: "lock",
        added: "plus",
        dynamic: "waveform",
    };

    // Viewing preference, kept at module scope so it survives the panel remounts
    // and session switches (the legacy keeps it in a module-level signal).
    let renderMode = "markdown";

    /**
     * Build the System prompt tab.
     */
    function createPromptView(bundle: { ctx: any; obs: any; rpc: any; fmt: any; redraw: any }) {
        const ctx = bundle.ctx;
        const { I18n, Sessions, Toast, System, Workspace } = ctx.services;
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
                    sessionId,
                    initialized: false,
                    prevActive: false,
                    prevBusy: false,
                    prevEnabled: true,
                    capture: null,
                    loading: false,
                    error: null,
                    seq: 0,
                    filter: "all",
                    mode: "source",
                    query: ctx.CreateEditor(""),
                    expanded: new Set<string>(),
                    fullExpanded: new Set<string>(),
                    copied: null,
                    copiedTimer: null,
                };
                // The search filters client-side: any keystroke needs a redraw.
                state.query.Changed.Connect(() => redraw.Fire());
                states.set(sessionId, state);
            }
            return state;
        }

        /* ---------- shared states ---------- */

        function disabledState(view: any, frame: any) {
            return ui.col({ w: "full", grow: 1, gap: 6, align: "center", justify: "center", py: 44, px: 16 }, [
                ui.icon("info", { size: 22, color: "icon-weaker" }),
                ui.text(T("prompt.disabled"), { size: 13, weight: 600, color: "text-muted", textAlign: "center" }),
                ui.text(T("prompt.disabledHint"), { size: 11, color: "text-faint", textAlign: "center" }),
                ui.button({
                    key: "prompt-enable",
                    text: T("observability.enable"),
                    size: "small",
                    variant: "outline",
                    disabled: frame.obsBusy,
                    onPress: view.Handler(() => frame.handlers.enable()),
                }),
            ]);
        }

        function noCaptureState() {
            return ui.col({ w: "full", grow: 1, gap: 6, align: "center", justify: "center", py: 44, px: 16 }, [
                ui.icon("file-document", { size: 22, color: "icon-weaker" }),
                ui.text(T("prompt.empty"), { size: 13, weight: 600, color: "text-muted", textAlign: "center" }),
                ui.text(T("prompt.emptyHint"), { size: 11, color: "text-faint", textAlign: "center" }),
            ]);
        }

        function errorBox(message: string) {
            return ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
                ui.text(message, { size: 13, color: "status-danger-strong", wrap: true }),
            ]);
        }

        function banner(text: string) {
            return ui.box({ w: "full", pad: 8, px: 9, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.text(text, { size: 11, color: "text-muted", wrap: true }),
            ]);
        }

        function loadingRow(label: string) {
            return ui.row({ w: "full", gap: 8, align: "center", py: 4 }, [
                ui.loader({ size: 16 }),
                ui.text(label, { size: 13, color: "text-weak" }),
            ]);
        }

        /* ---------- async load ---------- */

        function load(state: any, scope: { server?: string | undefined; directory?: string | undefined }, silent: boolean) {
            const sessionId = state.sessionId;
            if (!sessionId) return;
            const seq = ++state.seq;
            if (!silent) {
                state.loading = true;
                redraw.Fire();
            }
            task.spawn(() => {
                void (async () => {
                    let result: any = null;
                    let failure: string | null = null;
                    try {
                        result = await rpc.systemPrompt(
                            { sessionID: sessionId, ifNoneMatch: state.capture?.hash },
                            scope,
                        );
                    } catch (cause) {
                        failure = rpcErrorMessage(cause);
                    }
                    if (seq !== state.seq || task.signal.aborted) return;
                    if (failure !== null) {
                        state.error = failure;
                    } else {
                        if (result && result.status === "capture") state.capture = result.capture;
                        else if (result && result.status === "missing") state.capture = null;
                        // `unchanged` keeps the parts already on screen; the
                        // refresh only needs the new metadata, which it does not
                        // render separately.
                        state.error = null;
                    }
                    state.loading = false;
                    redraw.Fire();
                })();
            });
        }

        /* ---------- actions ---------- */

        function copy(state: any, text: string, key: string) {
            try {
                System.CopyText(text);
                state.copied = key;
                if (state.copiedTimer !== null) task.cancel(state.copiedTimer);
                state.copiedTimer = task.delay(1.5, () => {
                    state.copiedTimer = null;
                    if (task.signal.aborted) return;
                    if (state.copied === key) state.copied = null;
                    redraw.Fire();
                });
                Toast.Success(T("toast.copied"));
            } catch {
                Toast.Error(T("toast.copyFailed"));
            }
            redraw.Fire();
        }

        function save(_state: any, text: string) {
            task.spawn(() => {
                void (async () => {
                    try {
                        // The legacy saved under the plain catalog name (the host
                        // owns overwrite semantics); no timestamp is appended.
                        const result = await Workspace.SaveDownloadAsync(T("prompt.saveName"), text);
                        if (result && !result.error) Toast.Success(T("toast.saved"));
                        else Toast.Error(T("toast.saveFailed"));
                    } catch {
                        Toast.Error(T("toast.saveFailed"));
                    }
                })();
            });
        }

        function enable(state: any, scope: { server?: string | undefined; directory?: string | undefined }) {
            task.spawn(() => {
                void (async () => {
                    const result = await obs.setEnabled(scope, true);
                    if (result) load(state, scope, false);
                })();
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
            const running = session ? session.busy : false;

            const firstRender = !state.initialized;
            const mounting = state.prevActive === false && props.active;

            // Mount or re-show: load with the loading row (the legacy onMount).
            if (enabled && (firstRender || mounting)) load(state, scope, false);
            // Busy -> idle: silent refresh so the parts land without a flash.
            if (enabled && !firstRender && state.prevBusy && !running) load(state, scope, true);
            // Re-enabling from another view must refresh, not leave stale parts.
            if (!firstRender && !state.prevEnabled && enabled) load(state, scope, true);

            state.initialized = true;
            state.prevActive = props.active;
            state.prevBusy = running;
            state.prevEnabled = enabled;

            /* ---------- derivations ---------- */

            const capture = state.capture;
            const needle = state.query.Text().trim().toLowerCase();
            const labelFor = (part: any) => (part.labelKey ? T(part.labelKey) : part.label);

            const filtered: any[] = [];
            for (const part of capture?.parts ?? []) {
                if (state.filter !== "all" && part.group !== state.filter) continue;
                if (
                    needle &&
                    !(
                        part.key.toLowerCase().includes(needle) ||
                        labelFor(part).toLowerCase().includes(needle) ||
                        part.text.toLowerCase().includes(needle)
                    )
                ) {
                    continue;
                }
                filtered.push(part);
            }

            const grouped: { group: string; parts: any[] }[] = [];
            for (const group of GROUPS) {
                const parts = filtered.filter((part: any) => part.group === group);
                if (parts.length > 0) grouped.push({ group, parts });
            }

            const fullText = filtered
                .map((part: any) => {
                    const detail = part.detail ? ` · ${part.detail}` : "";
                    return `# ${part.order} · ${labelFor(part)}${detail}\n${part.text}`;
                })
                .join("\n\n---\n\n");

            let errorHint: string | null = null;
            if (state.error) {
                errorHint = /not found|no such|unavailable|rpc|method/i.test(state.error)
                    ? T("prompt.unavailable")
                    : state.error;
            }

            const frame = {
                state,
                capture,
                grouped,
                fullText,
                errorHint,
                enabled,
                obsBusy: obs.busy(),
                handlers: {
                    refresh: () => load(state, scope, false),
                    enable: () => enable(state, scope),
                    copy: (text: string, key: string) => copy(state, text, key),
                    save: () => save(state, fullText),
                    toggle: (part: any) => {
                        const key = `${part.order}:${part.key}`;
                        if (state.expanded.has(key)) state.expanded.delete(key);
                        else state.expanded.add(key);
                        redraw.Fire();
                    },
                    toggleFull: (part: any) => {
                        const key = `${part.order}:${part.key}`;
                        if (state.fullExpanded.has(key)) state.fullExpanded.delete(key);
                        else state.fullExpanded.add(key);
                        redraw.Fire();
                    },
                    setFilter: (value: string) => {
                        state.filter = value;
                        redraw.Fire();
                    },
                    setMode: (value: string) => {
                        state.mode = value;
                        redraw.Fire();
                    },
                    setRenderMode: (value: string) => {
                        renderMode = value;
                        redraw.Fire();
                    },
                },
            };

            const version = [
                I18n.Locale().id,
                redraw.Version(),
                session ? `${session.version}:${session.messagesVersion}` : "none",
                capture?.hash ?? "",
                state.loading ? "1" : "0",
                state.error ?? "",
                state.filter,
                state.mode,
                renderMode,
                state.query.Version(),
                [...state.expanded].join(","),
                [...state.fullExpanded].join(","),
                state.copied ?? "",
                enabled ? "1" : "0",
                obs.busy() ? "1" : "0",
            ].join("|");

            void version; // s8: tracking guard only; Memo wrap removed (pointer-focus killer)
            return buildBody(view, frame);
        }

        /* ---------- body ---------- */

        function buildBody(view: any, frame: any) {
            const state = frame.state;

            const head = ui.row({ w: "full", gap: 8, align: "center", pt: 1, px: 2 }, [
                ui.text(T("prompt.title"), { size: 13, weight: 600, color: "text-base" }),
                ui.box({ grow: 1 }),
                ui.row({ gap: 5, align: "center", shrink: false }, [
                    ui.icon("info", { size: 11, color: "text-faint" }),
                    ui.text(T("prompt.scope"), { size: 11, color: "text-faint", noWrap: true }),
                ]),
                frame.enabled
                    ? ui.iconButton({
                          key: "prompt-refresh",
                          icon: "outline-rotate-clockwise",
                          label: T("prompt.refresh"),
                          variant: "ghost-muted",
                          size: "small",
                          onPress: view.Handler(() => frame.handlers.refresh()),
                      })
                    : null,
            ]);

            const children: any[] = [];
            if (!frame.enabled) {
                children.push(disabledState(view, frame));
            } else {
                if (state.error) children.push(errorBox(`${T("prompt.error")}: ${frame.errorHint}`));
                if (state.loading) children.push(loadingRow(T("prompt.loading")));
                if (!state.capture) {
                    if (!state.loading) children.push(noCaptureState());
                } else {
                    children.push(summaryCard(frame.capture));
                    children.push(controls(view, frame));
                    children.push(searchRow(state));
                    if (state.mode === "source") {
                        if (frame.grouped.length === 0) {
                            children.push(banner(T("prompt.noMatch")));
                        } else {
                            for (const entry of frame.grouped) {
                                children.push(groupBlock(view, frame, entry));
                            }
                        }
                    } else {
                        children.push(fullBlock(frame));
                    }
                }
                children.push(
                    ui.row({ w: "full", gap: 6, align: "center", px: 2 }, [
                        ui.icon("info", { size: 10, color: "text-faint" }),
                        ui.text(T("prompt.privacy"), { size: 10, color: "text-faint", wrap: true }),
                    ]),
                );
            }

            return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, [
                head,
                ui.col({ w: "full", grow: 1, gap: 10, scrollY: true }, children),
            ]);
        }

        /* ---------- summary ---------- */

        function summaryCard(capture: any) {
            const model = capture.model ?? {};
            const modelLabel = `${model.providerID ?? ""}/${model.id ?? ""}${model.variant ? `#${model.variant}` : ""}`;
            return ui.col({ w: "full", gap: 4, pad: 10, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.row({ w: "full", gap: 7, align: "center", wrap: true }, [
                    ui.text(capture.agent ?? "—", { size: 12, weight: 650, color: "text-muted", noWrap: true }),
                    ui.text(modelLabel, { size: 10, mono: true, color: "text-faint", noWrap: true }),
                ]),
                ui.row({ w: "full", gap: 10, wrap: true }, [
                    ui.rich(
                        [
                            { text: String(capture.parts?.length ?? 0), bold: true, color: "text-muted" },
                            ` · ${fmt.formatBytes(capture.totalBytes ?? 0)}`,
                        ],
                        { size: 10, color: "text-faint" },
                    ),
                    ui.text(T("prompt.capturedAt", { time: fmt.formatClock(capture.capturedAt) }), {
                        size: 10,
                        color: "text-faint",
                    }),
                    ui.text(T("prompt.requests", { count: capture.requestCount }), {
                        size: 10,
                        color: "text-faint",
                    }),
                ]),
            ]);
        }

        /* ---------- controls ---------- */

        function controls(view: any, frame: any) {
            return ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
                ui.segmented({
                    key: "prompt-filter",
                    label: T("prompt.filter"),
                    items: FILTERS.map((entry) => ({
                        id: entry,
                        icon: FILTER_ICON[entry as keyof typeof FILTER_ICON],
                        label: T(`prompt.${entry}`),
                    })),
                    value: frame.state.filter,
                    onChange: view.Handler((event: any) => frame.handlers.setFilter(event.value)),
                }),
                ui.segmented({
                    key: "prompt-mode",
                    label: T("prompt.title"),
                    items: [
                        { id: "source", icon: "filetree", label: T("prompt.bySource") },
                        { id: "full", icon: "file-document", label: T("prompt.fullText") },
                    ],
                    value: frame.state.mode,
                    onChange: view.Handler((event: any) => frame.handlers.setMode(event.value)),
                }),
                ui.button({
                    key: "prompt-copy-all",
                    icon: frame.state.copied === "all" ? "check" : "copy",
                    text: T("prompt.copyAll"),
                    size: "small",
                    variant: "outline",
                    onPress: view.Handler(() => frame.handlers.copy(frame.fullText, "all")),
                }),
                ui.button({
                    key: "prompt-save",
                    icon: "download",
                    text: T("prompt.save"),
                    size: "small",
                    variant: "outline",
                    onPress: view.Handler(() => frame.handlers.save()),
                }),
                ui.box({ grow: 1 }),
                ui.segmented({
                    key: "prompt-render",
                    label: T("prompt.render"),
                    items: [
                        { id: "markdown", icon: "file-document", label: T("prompt.markdown") },
                        { id: "raw", icon: "code", label: T("prompt.raw") },
                    ],
                    value: renderMode,
                    onChange: view.Handler((event: any) => frame.handlers.setRenderMode(event.value)),
                }),
            ]);
        }

        function searchRow(state: any) {
            return ui.row({ w: "full" }, [
                ui.field({
                    key: "prompt-search",
                    editor: state.query,
                    placeholder: T("prompt.searchPlaceholder"),
                    icon: "magnifying-glass",
                    grow: 1,
                    clearable: true,
                }),
            ]);
        }

        /* ---------- groups and parts ---------- */

        function groupBlock(view: any, frame: any, entry: { group: string; parts: any[] }) {
            return ui.col({ w: "full", gap: 4 }, [
                ui.row({ w: "full", gap: 7, align: "center", px: 2 }, [
                    ui.text(T(`prompt.${entry.group}`).toUpperCase(), {
                        size: 10,
                        weight: 700,
                        tracking: 0.5,
                        color: "text-faint",
                    }),
                    ui.text(String(entry.parts.length), { size: 10, color: "text-faint" }),
                ]),
                ui.col({ w: "full", gap: 4 }, entry.parts.map((part: any) => partBlock(view, frame, part))),
            ]);
        }

        function partBlock(view: any, frame: any, part: any) {
            const key = `${part.order}:${part.key}`;
            const open = frame.state.expanded.has(key);
            const label = part.labelKey ? T(part.labelKey) : part.label;

            const head = ui.row({ w: "full", gap: 4, align: "center", pr: 4 }, [
                ui.box(
                    {
                        grow: 1,
                        role: "button",
                        hover: "surface-hover",
                        onPress: view.Handler(() => frame.handlers.toggle(part)),
                    },
                    [
                        ui.box(
                            {
                                h: 17,
                                px: 4,
                                minW: 20,
                                radius: 4,
                                fill: "surface-3",
                                shrink: false,
                                align: "center",
                                justify: "center",
                            },
                            [ui.text(`#${part.order}`, { size: 9, mono: true, color: "text-faint", noWrap: true })],
                        ),
                        ui.text(label, { size: 11, weight: 600, color: "text-base", noWrap: true, grow: 1 }),
                        part.detail
                            ? ui.text(part.detail, { size: 9, mono: true, color: "text-faint", noWrap: true })
                            : null,
                        ui.text(fmt.formatBytes(part.bytes), {
                            size: 10,
                            color: "text-faint",
                            tabular: true,
                            noWrap: true,
                        }),
                    ],
                ),
                ui.iconButton({
                    key: `prompt-copy-${key}`,
                    icon: frame.state.copied === key ? "check" : "copy",
                    label: T("prompt.copyPart"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: view.Handler(() => frame.handlers.copy(part.text, key)),
                }),
            ]);

            const children: any[] = [head];
            if (open) {
                children.push(ui.box({ w: "full", h: 1, fill: "border-weak", shrink: false }));
                children.push(partBody(view, frame, part, key));
            }
            return ui.col({ w: "full", radius: 8, fill: "surface-1", border: open ? "border-strong" : "border-weak" }, children);
        }

        function partBody(view: any, frame: any, part: any, key: string) {
            const expanded = frame.state.fullExpanded.has(key);
            const preview =
                part.text.length <= PREVIEW_LIMIT || expanded ? part.text : `${part.text.slice(0, PREVIEW_LIMIT)}…`;
            const hasMore = part.text.length > PREVIEW_LIMIT;

            const children: any[] = [
                renderMode === "markdown"
                    ? ui.markdown({ source: part.text, size: 12, selectable: true })
                    : ui.code({ content: preview, wrap: true }),
            ];
            if (hasMore && renderMode === "raw") {
                children.push(
                    ui.button({
                        key: `prompt-more-${key}`,
                        text: expanded ? T("prompt.showLess") : T("prompt.showMore"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => frame.handlers.toggleFull(part)),
                    }),
                );
            }
            return ui.col({ w: "full", gap: 6, pad: 8 }, children);
        }

        /* ---------- full text ---------- */

        function fullBlock(frame: any) {
            const card = { w: "full", pad: 9, radius: 8, fill: "surface-1", border: "border-weak" } as const;
            return ui.col({ w: "full", gap: 6 }, [
                ui.row({ w: "full", gap: 7, align: "center" }, [
                    ui.icon("info", { size: 11, color: "text-faint" }),
                    ui.text(T("prompt.fullHint"), { size: 10, color: "text-faint", wrap: true }),
                ]),
                renderMode === "markdown"
                    ? ui.box(card, [ui.markdown({ source: frame.fullText, size: 12, selectable: true })])
                    : ui.box(card, [ui.code({ content: frame.fullText, wrap: true })]),
            ]);
        }

        return { render };
    }

    module.exports = { createPromptView };
})();