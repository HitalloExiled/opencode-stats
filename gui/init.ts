// Stats window half (Psychoscript): the side panel (stats + prompt tabs),
// three palette commands and the two session.panel menu items of the legacy.
// The panel has `list` (instance tabs), and instance panels are NOT offered
// in the + launcher (empirical: Rafael's report 2026-12-18 — Statistics was
// missing from the panel menu), so the menu items are the way in. Panels
// without `list` (notes/plans/memory) ARE listed by the launcher, and adding
// a menu item there would duplicate (note #385) — this distinction is why
// stats keeps the menu items.
//
// The legacy session header strip (the tok/s pill) is NOT ported: Rune places
// the session.header slot away from the legacy spot (it rendered twice in the
// window, clipped) and the icon catalog does not resolve bolt/clock/brain/
// terminal (FOLDER fallback). Rafael decided to drop the strip (2026-12-18).
//
// Static-title contributions (commands, panel) are re-registered on locale
// change (withdraw + re-add, the official pattern). The toggle command's
// title is reactive, so it is re-registered whenever the observability state
// moves (its own refresh or set fires the shared signal through a proxy).

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const plugin = require("@opencode/plugin");

    const { createRpc, createObservability } = require("./rpc");
    const { createSettings } = require("./settings");
    const { createLiveStore } = require("./live-store");
    const { createFormat } = require("./format");
    const { createStatsBody } = require("./stats-body");
    const { createPromptView } = require("./prompt-view");

    module.exports = plugin.defineWindow((ctx) => {
        const { Sessions, Server, Layout, I18n, Toast } = ctx.services;

        const T = (key: string, args?: any) => I18n.T(key, args);

        /* ---------- routed session bindings ---------- */

        function getPanelServer(): string | null {
            const routed = Sessions.Routed();
            return routed ? routed.serverId : null;
        }

        function getDirectory(): string {
            const routed = Sessions.Routed();
            return routed ? routed.directory ?? "" : "";
        }

        /* ---------- shared state ---------- */

        // One redraw signal drives every view (the stats body and the prompt tab).
        // The observability switch fires it through a proxy that also refreshes
        // the reactive toggle command title.
        const redraw = ctx.CreateSignal();
        const obsSignal = {
            Fire: () => {
                redraw.Fire();
                registerToggle();
            },
        };

        const rpc = createRpc(Server, getPanelServer, getDirectory);
        const obs = createObservability(rpc, obsSignal);
        const settings = createSettings(ctx);
        const liveStore = createLiveStore({ Sessions, Server, obs, sig: redraw });
        const fmt = createFormat(I18n);

        const statsBody = createStatsBody({ ctx, liveStore, settings, obs, rpc, fmt, redraw });
        const promptView = createPromptView({ ctx, obs, rpc, fmt, redraw });

        // A selection changed in this window or another: redraw the panels.
        settings.sig.Connect(() => redraw.Fire());

        /* ---------- commands ---------- */

        let openStatsReg: any = null;
        let openPromptReg: any = null;
        let toggleReg: any = null;

        function registerToggle() {
            if (toggleReg != null) toggleReg.Withdraw();
            toggleReg = ctx.AddCommand({
                id: "toggle-observability",
                title: obs.enabled() ? T("command.toggle.disable.title") : T("command.toggle.enable.title"),
                description: T("command.toggle.description"),
                group: "general",
                // No requiresSession: without one the command explains itself
                // with the "open a session first" toast (legacy parity).
                run: () => void toggleObservability(),
            });
        }

        function registerCommands() {
            if (openStatsReg != null) openStatsReg.Withdraw();
            if (openPromptReg != null) openPromptReg.Withdraw();
            if (toggleReg != null) toggleReg.Withdraw();
            openStatsReg = null;
            openPromptReg = null;
            toggleReg = null;

            openStatsReg = ctx.AddCommand({
                id: "open-stats",
                title: T("command.openStats.title"),
                description: T("command.openStats.description"),
                bind: "mod+shift+s",
                group: "general",
                requiresSession: true,
                run: () => {
                    const routed = Sessions.Routed();
                    if (!routed) return;
                    Layout.OpenPanel("stats", { sessionId: routed.id });
                },
            });

            openPromptReg = ctx.AddCommand({
                id: "open-prompt",
                title: T("command.openPrompt.title"),
                description: T("command.openPrompt.description"),
                bind: "mod+shift+i",
                group: "general",
                requiresSession: true,
                run: () => {
                    const routed = Sessions.Routed();
                    if (!routed) return;
                    Layout.OpenPanel("stats", { sessionId: routed.id, instance: "prompt" });
                },
            });

            registerToggle();
        }

        async function toggleObservability() {
            const routed = Sessions.Routed();
            if (!routed) {
                Toast.Error(T("toast.openSessionFirst"));
                return;
            }
            const scope = { server: routed.serverId, directory: routed.directory ?? "" };
            // The switch is server state and may have changed from another window.
            await obs.refresh(scope);
            const result = await obs.setEnabled(scope, !obs.enabled());
            if (!result) {
                Toast.Error(T("toast.observabilityFailed"));
            } else if (result.enabled) {
                Toast.Success(T("toast.observabilityEnabled"));
            } else {
                Toast.Success(T("toast.observabilityDisabled"));
            }
        }

        /* ---------- panel ---------- */

        let panelReg: any = null;
        let menuStatsReg: any = null;
        let menuPromptReg: any = null;

        // The two legacy menu items: Statistics (order 43) and System prompt
        // (order 44), opening the panel's instances. The launcher does not offer
        // instance panels, so these are the + menu entries (Rafael's report
        // 2026-12-18: Statistics was missing from the panel menu).
        //
        // Rafael's second report (2026-12-18): the entries stay in the + menu even
        // with the tab already open, while launcher-listed panels (notes/plans/
        // memory) drop out. The contract hides them: `when` gates the + menu list
        // and `opened` gates the New tab view, both per session, evaluated by the
        // host when the menu is built.
        //
        // The gate reads the LIVE strip state (PanelState), not the persisted key
        // list: a stale stored strip (host restarts, tabs closed in another
        // window) kept the + menu entry hidden while no tab was visible (Rafael,
        // 2026-12-24). PanelState tells whether the tab is in the session's strip
        // right now: "closed" | "listed" | "selected" | "visible".
        function instanceOpen(sessionId: string, instance: string): boolean {
            const state = Layout.PanelState(`stats:${instance}`, sessionId);
            return state != null && state !== "closed";
        }

        function registerMenuItems() {
            if (menuStatsReg != null) menuStatsReg.Withdraw();
            if (menuPromptReg != null) menuPromptReg.Withdraw();
            menuStatsReg = null;
            menuPromptReg = null;

            menuStatsReg = ctx.AddMenuItem({
                menu: "session.panel",
                id: "stats",
                title: T("stats.title"),
                order: 43,
                icon: "window-analytics",
                when: (sessionId: string) => !instanceOpen(sessionId, "stats"),
                opened: (sessionId: string) => instanceOpen(sessionId, "stats"),
                run: () => {
                    const routed = Sessions.Routed();
                    if (!routed) return;
                    Layout.OpenPanel("stats", { sessionId: routed.id });
                },
            });

            menuPromptReg = ctx.AddMenuItem({
                menu: "session.panel",
                id: "prompt",
                title: T("prompt.title"),
                order: 44,
                icon: "file-document",
                when: (sessionId: string) => !instanceOpen(sessionId, "prompt"),
                opened: (sessionId: string) => instanceOpen(sessionId, "prompt"),
                run: () => {
                    const routed = Sessions.Routed();
                    if (!routed) return;
                    Layout.OpenPanel("stats", { sessionId: routed.id, instance: "prompt" });
                },
            });
        }

        function registerPanel() {
            if (panelReg != null) panelReg.Withdraw();
            panelReg = null;

            panelReg = ctx.AddPanel({
                id: "stats",
                title: T("stats.title"),
                icon: "window-analytics",
                order: 43,
                mobile: { title: T("stats.title"), order: 50, kind: "menu", icon: "window-analytics" },
                closed: { icon: "window-analytics" },
                tabTitle: () => T("stats.title"),
                // Both tabs are closable; the list follows the host's open set
                // (the legacy gated on `input.open` the same way).
                list: (_sessionId: string, open: string[]) => {
                    const tabs: { instance: string; title: string }[] = [];
                    if (open.includes("stats")) tabs.push({ instance: "stats", title: T("stats.title") });
                    if (open.includes("prompt")) tabs.push({ instance: "prompt", title: T("prompt.title") });
                    return tabs;
                },
                render: (view, props) => {
                    if (props.instance === "prompt") return promptView.render(view, props);
                    return statsBody.render(view, props);
                },
            });
        }

        registerCommands();
        registerMenuItems();
        registerPanel();

        I18n.Changed.Connect(() => {
            registerCommands();
            registerMenuItems();
            registerPanel();
        });

        /* ---------- sampler + switch bootstrap ---------- */

        // Sample every session in an open tab, not only the routed one: a turn
        // keeps producing live points while another session is being viewed.
        // Entries are never removed; switching back keeps the current turn's chart.
        function trackOpenSessions() {
            for (const session of Sessions.Open() ?? []) {
                liveStore.track(session.id, session.serverId);
            }
        }

        Sessions.RoutedChanged.Connect(() => {
            trackOpenSessions();
        });

        // The switch lives on the server: read it once at start and again when a
        // server (re)connects, so a restored window never shows a stale state.
        task.spawn(() => {
            trackOpenSessions();
            void obs.refresh();
        });

        Server.Connected.Connect(() => {
            void obs.refresh();
        });
    });
})();