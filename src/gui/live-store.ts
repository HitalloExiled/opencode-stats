// Per-session live tok/s store (Psychoscript port of the former Solid store).
//
// A single ~3 Hz ticker samples every session the window has seen, so a turn
// keeps producing points while another session is routed (the panel remounts
// on a session switch, and a sampler tied to it would stop). The registry is
// fed by init from `Sessions.Open()` and, as an idempotent fallback, by the
// views themselves. Entries are never removed: switching away and back keeps
// the current turn's samples, which is what makes reopening the panel show the
// chart instead of clearing it.
//
// Each entry reads its own session's messages through `Server.Resource`
// (version-cached, shared with the panel's render): the call kicks the fetch
// when the version changed, so the tick keeps the cache warm even while the
// panel is closed. One shared signal drives the redraws; the store fires it
// only when something actually changed.

// See the threads pattern: the desktop GUI loader rejects `export =`; the IIFE
// keeps top-level names file-local for tsc and `module.exports` for the host.
(function () {
    const { createRingBuffer } = require("./pure").history;
    const { LiveRateTracker } = require("./pure").liveRate;
    const { findTurns, lastAssistantTurn, stepMetrics } = require("./pure").metrics;

    /** How often the shared sampler pushes a live point (seconds; `task.delay` takes seconds). */
    const SAMPLE_SECONDS = 0.333;

    /**
     * Ring buffer size: ~5.5 min at 333 ms. The buffer spans turns on purpose: the
     * 1m/3m/5m windows keep showing the previous turn's curve while a new turn
     * runs, so it has to hold the widest window (5 min) of continuous activity.
     */
    const SAMPLE_CAPACITY = 1024;

    function messagePath(sessionId: string): string {
        return `/api/session/${encodeURIComponent(sessionId)}/message?limit=200&order=desc`;
    }

    /** Reasoning chars the message read already exposes (its reasoning parts). */
    function reasoningChars(message: any): number {
        let chars = 0;
        for (const part of message.content) {
            if (part.type === "reasoning") chars += part.text.length;
        }
        return chars;
    }

    /**
     * Reasoning delta chars seen on the event bus but not in the message read yet.
     * The read publishes the reasoning part only once the step ends, so through a
     * reasoning phase the read shows none while the bus carries every delta.
     */
    function liveReasoningExtra(state: any, message: any): number {
        if (!state.reasoning) return 0;
        const seen = state.reasoning.get(String(message.id)) ?? 0;
        return Math.max(0, seen - reasoningChars(message));
    }

    /**
     * Advances one entry's state by a tick and returns whether the caller should
     * publish. Pure enough to test: it only touches the passed state. A new turn
     * resets the tracker but keeps the buffer: the 1m/3m/5m windows still show the
     * previous turn's curve while the new turn runs (the buffer spans turns on
     * purpose). When idle nothing is pushed (the chart draws its own flat zero);
     * during prefill, tool wait and the gap between steps the tracker reports zero.
     */
    function sampleLiveState(state: any, input: any): { sample: any; turnChanged: boolean } {
        const turnKey = input.turn?.prompt?.id ?? "none";
        let turnChanged = false;
        if (turnKey !== state.turnKey) {
            state.turnKey = turnKey;
            state.finalizedStep = undefined;
            if (state.reasoning) state.reasoning.clear();
            state.tracker.reset();
            turnChanged = true;
        }
        if (!input.running) return { sample: undefined, turnChanged };

        const last = input.turn?.assistants?.[input.turn.assistants.length - 1];
        // No assistant step yet: nothing is streaming, so the sample is zero.
        const rate = last
            ? state.tracker.update(last, input.now, liveReasoningExtra(state, last))
            : 0;

        const sample = {
            t: input.now,
            value: rate,
            kind: "live",
            stepID: last ? String(last.id) : undefined,
        };
        state.buffer.push(sample);
        return { sample, turnChanged };
    }

    /**
     * Build the live store for the window.
     */
    function createLiveStore({ Sessions, Server, obs, sig }: { Sessions: any; Server: any; obs: any; sig: any }) {
        /** sessionId -> { serverId, state } */
        const store = new Map<string, any>();
        let armed = false;
        let suspended = false;

        // The message read publishes the reasoning part only when the step ends, so
        // a rate built from the read alone reads zero through a reasoning phase.
        // The event bus carries `session.reasoning.delta` while it streams: keep a
        // per-message char count per session and let the tracker add what the read
        // misses. Sessions the window never tracked get no entry and sample as
        // before. `server: "*"` keeps every connected server's deltas flowing, but
        // a REMOTE plugin may not subscribe to other servers — the host throws
        // "Remote plugin cannot subscribe to events from another server" at load
        // and kills every contribution (menu, commands, panel). Degrade instead:
        // try "*", then the window's active server (omitted option), then no bus
        // at all — the tick reads still sample, only reasoning-phase chars are
        // missed for sessions on other servers.
        const onReasoningDelta = (event: any) => {
            if (event.type !== "session.reasoning.delta") return;
            const data = event.data;
            const entry = data && data.assistantMessageID ? store.get(data.sessionID) : null;
            if (!entry || !entry.state.reasoning) return;
            const id = String(data.assistantMessageID);
            entry.state.reasoning.set(
                id,
                (entry.state.reasoning.get(id) ?? 0) + String(data.delta ?? "").length,
            );
        };
        for (const opts of [{ server: "*" }, undefined]) {
            try {
                Server.OnEvent("session.", opts).Connect(onReasoningDelta);
                break;
            } catch {
                // remote plugin: try the next (narrower) subscription
            }
        }

        function entryFor(sessionId: string, serverId: string | null | undefined) {
            let entry = store.get(sessionId);
            if (!entry) {
                entry = {
                    serverId: serverId ?? null,
                    wasBusy: false,
                    // Last pushed live sample value: a repeated value is invisible
                    // (flat idle, tool wait), so it must not fire a redraw.
                    lastValue: undefined,
                    state: {
                        buffer: createRingBuffer(SAMPLE_CAPACITY),
                        tracker: new LiveRateTracker(),
                        finalizedStep: undefined,
                        turnKey: undefined,
                        reasoning: new Map(),
                    },
                };
                store.set(sessionId, entry);
            } else if (serverId) {
                entry.serverId = serverId;
            }
            return entry;
        }

        /** Shared per-session state (buffer, tracker and turn bookkeeping). */
        function stateFor(sessionId: string) {
            return entryFor(sessionId, null).state;
        }

        /** Snapshot of the session's live samples. */
        function samplesFor(sessionId: string) {
            return entryFor(sessionId, null).state.buffer.values();
        }

        /** Newest sample by timestamp: exact step points can be appended out of order. */
        function latestSample(sessionId: string) {
            const samples = samplesFor(sessionId);
            let latest: any;
            for (const sample of samples) {
                if (latest === undefined || sample.t >= latest.t) latest = sample;
            }
            return latest;
        }

        /** Appends one sample (live tick or exact step point) and asks for a redraw. */
        function push(sessionId: string, sample: any) {
            entryFor(sessionId, null).state.buffer.push(sample);
            sig.Fire();
        }

        /** Clears the session's samples (observability toggled off). */
        function reset(sessionId: string) {
            const entry = store.get(sessionId);
            if (!entry) return;
            clearState(entry);
        }

        function clearState(entry: any) {
            entry.state.turnKey = undefined;
            entry.state.finalizedStep = undefined;
            entry.state.buffer.clear();
            entry.state.tracker.reset();
            entry.lastValue = undefined;
        }

        /**
         * Registers (or refreshes) the session a view is showing. Idempotent, and
         * it starts the shared ticker on the first session; entries stay after the
         * view unmounts so a background turn keeps collecting.
         */
        function track(sessionId: string, serverId: string | null | undefined) {
            if (!sessionId) return;
            entryFor(sessionId, serverId);
            arm();
        }

        /** Self-rearming ticker: one delay at a time, stopped by the VM's signal. */
        function arm() {
            if (armed || task.signal.aborted) return;
            armed = true;
            task.delay(SAMPLE_SECONDS, () => {
                armed = false;
                if (task.signal.aborted) return;
                tick();
                arm();
            });
        }

        /** One sampling pass over every registered session. */
        function tick() {
            // A disabled switch costs nothing and never samples. (The legacy also
            // stopped on a hidden document; the new contract has no DOM.)
            if (!obs.enabled()) {
                // Drop what was sampled before the switch went off, once.
                if (!suspended) {
                    suspended = true;
                    for (const entry of store.values()) clearState(entry);
                    sig.Fire();
                }
                return;
            }
            suspended = false;
            const now = Date.now();
            let changed = false;
            for (const [sessionId, entry] of store) {
                // A bad session/server must not stop the ticker for the others.
                try {
                    if (sampleEntry(entry, sessionId, now)) changed = true;
                } catch {
                    // Ignore: the next tick retries.
                }
            }
            if (changed) sig.Fire();
        }

        /** Advances one entry by a tick; returns whether anything changed. */
        function sampleEntry(entry: any, sessionId: string, now: number): boolean {
            const session = Sessions.Get(sessionId, entry.serverId ?? undefined);
            if (!session) return false;
            // Idle sessions cost nothing: the chart draws its own flat zero and
            // there is no new interval to measure. The one thing an idle tick
            // still owes is firing ONCE when the session goes idle, so the views
            // re-render and pick up the final state (the last busy tick already
            // pushed the exact step point).
            if (!session.busy) {
                if (entry.wasBusy) {
                    entry.wasBusy = false;
                    return true;
                }
                return false;
            }
            entry.wasBusy = true;
            const res = Server.Resource(
                messagePath(sessionId),
                session.messagesVersion,
                undefined,
                { server: entry.serverId ?? undefined },
            );
            // A stale body while reloading would under-count the interval; wait
            // for the fresh answer instead.
            if (res.status !== "ready" || !res.json) return false;
            const listed = Array.isArray(res.json.data) ? res.json.data : [];
            // Newest first from the endpoint; the turn analysis wants chronological order.
            const messages = listed.slice().reverse();
            const turn = lastAssistantTurn(findTurns(messages));
            const result = sampleLiveState(entry.state, { running: true, turn, now });
            // A live sample only redraws when it changes what the chart shows: a new
            // value (the rate moved) or the entry's first sample. Repeated zeros —
            // flat idle, tool wait, the gap between steps — are invisible (the last
            // frame already drew them), so they push the sample without firing: the
            // legacy's fine-grained reactivity re-rendered the gauge/line only when
            // the value changed, and the port's whole-view redraw must match that
            // (Rafael, 2026-12-18: the 3 Hz redraw of a static frame raised CPU).
            let changed = result.turnChanged;
            if (result.sample !== undefined) {
                if (entry.lastValue === undefined || result.sample.value !== entry.lastValue) changed = true;
                entry.lastValue = result.sample.value;
            }

            // Append the exact point as soon as a step completes. The legacy order
            // matters: finalizedStep is set BEFORE the rate check, so a step whose
            // rate never arrives is not retried forever.
            const last = turn?.assistants?.[turn.assistants.length - 1];
            if (last && last.time && last.time.completed !== undefined) {
                const id = String(last.id);
                if (entry.state.finalizedStep !== id) {
                    entry.state.finalizedStep = id;
                    const step = stepMetrics(last);
                    if (step.rate !== undefined && last.time.streamed !== undefined) {
                        entry.state.buffer.push({
                            t: last.time.streamed,
                            value: step.rate,
                            kind: "step",
                            stepID: id,
                        });
                        changed = true;
                    }
                }
            }

            return changed;
        }

        return { track, stateFor, samplesFor, latestSample, push, reset, sampleLiveState, sig };
    }

    module.exports = { createLiveStore, sampleLiveState, messagePath, SAMPLE_SECONDS, SAMPLE_CAPACITY };
})();