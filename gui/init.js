// Stats window half (Psychoscript): the side panel (stats + prompt tabs),
// three palette commands and the session header strip. The legacy panel
// registered two session.panel menu items alongside it; the new contract
// drops them — the panel's own launcher (AddPanel, `launcher` defaults to
// true) is the + menu and New tab entry, so a menu item alongside it would
// show the panel twice.
//
// Static-title contributions (commands, panel) are re-registered on locale
// change (withdraw + re-add, the official pattern). The toggle command's
// title is reactive, so it is re-registered whenever the observability state
// moves (its own refresh or set fires the shared signal through a proxy).

const plugin = require("@opencode/plugin");

const { createRpc, createObservability } = require("./rpc");
const { createSettings } = require("./settings");
const { createLiveStore } = require("./live-store");
const { createFormat } = require("./format");
const { createStatsBody } = require("./stats-body");
const { createPromptView } = require("./prompt-view");
const { createHeaderSlot } = require("./header-slot");

module.exports = plugin.defineWindow((ctx) => {
    const { Sessions, Server, Layout, I18n, Toast } = ctx.services;

    const T = (key, args) => I18n.T(key, args);

    /* ---------- routed session bindings ---------- */

    function getPanelServer() {
        const routed = Sessions.Routed();
        return routed ? routed.serverId : null;
    }

    function getDirectory() {
        const routed = Sessions.Routed();
        return routed ? routed.directory ?? "" : "";
    }

    /* ---------- shared state ---------- */

    // One redraw signal drives every view (the stats body, the prompt tab and
    // the header strip). The observability switch fires it through a proxy
    // that also refreshes the reactive toggle command title.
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
    const headerSlot = createHeaderSlot({ ctx, liveStore, obs, fmt, redraw });

    // A selection changed in this window or another: redraw the panels.
    settings.sig.Connect(() => redraw.Fire());

    /* ---------- commands ---------- */

    let openStatsReg = null;
    let openPromptReg = null;
    let toggleReg = null;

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

    let panelReg = null;

    function registerPanel() {
        if (panelReg != null) panelReg.Withdraw();
        panelReg = null;

        // No session.panel menu items: the launcher already lists the panel.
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
            list: (sessionId, open) => {
                const tabs = [];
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
    registerPanel();

    ctx.AddSlot({
        id: "header-strip",
        at: "session.header",
        order: 40,
        render: (view, props) => headerSlot.render(view, props),
    });

    I18n.Changed.Connect(() => {
        registerCommands();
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