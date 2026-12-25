// Stats RPC over the Psychoscript contract (rpcId `opencode.stats`).
// Same envelope pattern as the memory and plans ports: RpcAsync may or may
// not unwrap `output`, so unwrap defensively (no stats output has an `output`
// key of its own). The server plugin owns the capture store and the gateway
// readings; the window never touches either directly.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const RPC_ID = "opencode.stats";

    /**
     * Build the stats RPC client for the panel.
     * @param {any} Server the Server service
     * @param {() => string | undefined | null} getServer default server key
     * @param {() => string | undefined | null} getDirectory default directory scope
     */
    function createRpc(Server: any, getServer: () => string | null | undefined, getDirectory: () => string | null | undefined) {
        /**
         * Call one RPC method. `scope` ({server, directory}) overrides the
         * defaults: a restored tab may show a session that is not the routed one.
         */
        async function call(method: string, input: any, scope?: { server?: string | null; directory?: string | null }) {
            const server = (scope && scope.server) || getServer() || null;
            const scoped = scope && scope.directory !== undefined && scope.directory !== null ? scope.directory : getDirectory ? getDirectory() : null;
            const options: { server?: string; directory?: string } = {};
            if (server) options.server = server;
            if (scoped) options.directory = scoped;
            const res = await Server.RpcAsync(RPC_ID, method, input, Object.keys(options).length > 0 ? options : undefined);
            if (!res.ok) {
                throw new Error(res.error || `stats RPC ${method} failed (HTTP ${res.status})`);
            }
            let json = res.json;
            if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
                json = json.output;
            }
            return json;
        }

        return {
            call,
            systemPrompt: (input: any, scope?: { server?: string | null; directory?: string | null }) => call("systemPrompt", input, scope),
            observability: (input: any, scope?: { server?: string | null; directory?: string | null }) => call("observability", input || {}, scope),
            setObservability: (input: any, scope?: { server?: string | null; directory?: string | null }) => call("setObservability", input, scope),
            gateway: (input: any, scope?: { server?: string | null; directory?: string | null }) => call("gateway", input || {}, scope),
        };
    }

    /**
     * The shared observability switch state (port of src/gui/observability.ts).
     *
     * The switch lives on the server (it gates the context hook), so every view
     * reads it over RPC. The state is process-wide, not per session: the stats
     * body, the prompt view and the header slot share one copy instead of each
     * keeping one that could drift after a toggle. The document-visibility gate
     * of the legacy is gone: the new contract has no DOM, and the panel's
     * `active`/`shown` props replace it.
     */
    function createObservability(api: any, sig: any) {
        let status: any = null;
        let busy = false;
        let inflight: any = null;
        let inflightScope: string | null = null;

        function scopeKey(scope: { server?: string | null; directory?: string | null } | null | undefined): string {
            if (!scope) return "";
            return `${scope.server ?? ""}|${scope.directory ?? ""}`;
        }

        /** Reads the server switch. Coalesces concurrent callers on the same scope. */
        async function refresh(scope?: { server?: string | null; directory?: string | null }) {
            const key = scopeKey(scope);
            if (inflight && inflightScope === key) return inflight;
            inflightScope = key;
            inflight = (async () => {
                try {
                    const result = await api.observability({}, scope);
                    status = result;
                } catch {
                    // Keep the last known status; the panel still works with it.
                } finally {
                    inflight = null;
                    inflightScope = null;
                }
                sig.Fire();
            })();
            return inflight;
        }

        /** Flips the switch and returns the new status (or null on failure). */
        async function setEnabled(scope: { server?: string | null; directory?: string | null } | null | undefined, enabled: boolean) {
            if (busy) return null;
            busy = true;
            sig.Fire();
            try {
                const result = await api.setObservability({ enabled }, scope);
                status = result;
                return result;
            } catch {
                return null;
            } finally {
                busy = false;
                sig.Fire();
            }
        }

        /** Optimistic default: the pipeline starts enabled until storage says otherwise. */
        function enabled(): boolean {
            return status?.enabled ?? true;
        }

        return { refresh, setEnabled, enabled, busy: () => busy, status: () => status };
    }

    /** Human-readable message for a caught RPC error. */
    function rpcErrorMessage(e: any): string {
        if (e && typeof e.message === "string" && e.message.length > 0) return e.message;
        return String(e);
    }

    module.exports = { createRpc, createObservability, rpcErrorMessage, RPC_ID };
})();