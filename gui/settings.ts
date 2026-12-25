// Persisted chart selections (port of src/gui/view-settings.ts and
// src/gui/cost-settings.ts): the rate chart's history window, the context
// chart's request-count window and the cost card's selected provider.
//
// One global value for the whole app: the choices survive panel remounts,
// tab switches and window reloads. The new contract keeps every store value
// in memory before setup runs, so there is no ready/seed dance like the
// legacy's local-mirror-plus-touched pattern: Get() is the saved value,
// Set writes through, and Changed (which also fires when another window sets
// it) asks for a redraw.

// See gui/rpc.ts (threads pattern): the desktop GUI loader rejects `export =`;
// the IIFE keeps top-level names file-local for tsc and `module.exports` for
// the host.
(function () {
    const { CONTEXT_WINDOW_DEFAULT, CONTEXT_WINDOW_SIZES } = (require("./pure") as PureExports).history;

    const RANGES = ["1m", "3m", "5m"];
    const DEFAULT_RANGE = "5m";

    /**
     * Build the settings handles for the window.
     * @param ctx window context
     */
    function createSettings(ctx: WindowContext): SettingsHandle {
        const { Store } = ctx.services;
        const viewStore = Store.Value<ViewSettings>("view-settings", { range: DEFAULT_RANGE, contextWindow: CONTEXT_WINDOW_DEFAULT });
        const costStore = Store.Value<CostSettings>("cost-settings", { selected: null });

        // Another window's Set arrives through Changed: ask for a redraw so the
        // panels pick the new selection up.
        const sig = ctx.CreateSignal<[]>();
        viewStore.Changed.Connect(() => sig.Fire());
        costStore.Changed.Connect(() => sig.Fire());

        /** A stored range that no longer exists keeps the default. */
        function rangeOf(value: ViewSettings): string {
            const range = value.range;
            return RANGES.includes(range) ? range : DEFAULT_RANGE;
        }

        /** A window size that no longer exists in the selector keeps the default. */
        function contextWindowOf(value: ViewSettings): number {
            const size = value.contextWindow;
            return CONTEXT_WINDOW_SIZES.includes(size) ? size : CONTEXT_WINDOW_DEFAULT;
        }

        return {
            sig,
            range: () => rangeOf(viewStore.Get()),
            setRange: (next: string) => viewStore.Set({ range: next, contextWindow: contextWindowOf(viewStore.Get()) }),
            contextWindow: () => contextWindowOf(viewStore.Get()),
            setContextWindow: (size: number) => viewStore.Set({ range: rangeOf(viewStore.Get()), contextWindow: size }),
            selected: () => {
                const selected = costStore.Get().selected;
                return typeof selected === "string" && selected.length > 0 ? selected : null;
            },
            select: (providerID: string) => costStore.Set({ selected: providerID }),
            version: () => `${viewStore.Version()}:${costStore.Version()}`,
        };
    }

    module.exports = { createSettings, RANGES };
})();