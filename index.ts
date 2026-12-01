/**
 * Stats plugin — server entry.
 *
 * The server captures two things the window cannot see: the composed system
 * prompt (the base prompt, the AGENTS.md instructions and the blocks that
 * notes/memory/plans push into `system`) and the key spend the provider reports
 * on each response header, which is the cost card's only source of money.
 *
 * Prompt capture is deliberately non-blocking. The `context` hook covers normal
 * agent steps and the `compaction` hook covers the summarization request (the
 * server routes it through a separate hook, so `context` never sees it). Both
 * only snapshot the `system` array and hand it to the global scheduler; building
 * parts, counting bytes and hashing run on a later tick. Doing that work inline
 * would delay the request and distort the tok/s metrics this plugin measures.
 * The response hook only reads two headers into memory.
 *
 * Metrics and rate history are computed entirely in the GUI bundle.
 */

import { Plugin } from "@opencode/plugin";
import type {
  SessionCompaction,
  SessionContext,
  SessionHttpRequest,
  SessionHttpResponse,
} from "@opencode/plugin/promise/session";

import { StatsRpc } from "./src/gui/contract.js";
import { createRpcHandlers } from "./src/rpc.js";
import { statsRuntime } from "./src/runtime.js";

type Ctx = Plugin.Context;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Store, scheduler and switch are process-global (see `src/runtime.ts`) so a
 * hot reload keeps one queue and one switch across generations.
 */
const runtime = statsRuntime();

/**
 * When each model request started, keyed by the request object the server hands
 * to both HTTP hooks (verified: the same identity reaches `http.request` and
 * `http.response`).
 *
 * Responses can land out of order — two sessions finish in either order — and a
 * response that started earlier was built from an older key total. Stamping the
 * start lets `runtime.capture` drop the late one instead of letting it overwrite
 * a newer reading. `performance.now()` is monotonic for the process lifetime,
 * which is also the lifetime of the in-memory capture.
 */
const requestStartedAt = new WeakMap<Request, number>();

/**
 * Snapshots one model request's system array. Shared by the `context` hook
 * (normal agent steps) and the `compaction` hook (the summarization request
 * uses its own hook on the server, so `context` alone never sees it).
 */
function capture(event: SessionContext): void {
  if (!runtime.observability.enabled) return;
  try {
    runtime.scheduler.enqueue({
      sessionID: String(event.sessionID),
      agent: String(event.agent),
      model: {
        providerID: String(event.model.providerID),
        id: String(event.model.id),
        ...(event.model.variant ? { variant: String(event.model.variant) } : {}),
      },
      // Shallow copy only: the array is cheap, the strings are immutable.
      system: event.system.slice(),
      // Tool schemas are part of the prompt but live outside `system`.
      tools: event.tools,
    });
  } catch (error) {
    // Never break a model request because the prompt viewer failed.
    console.error(`[stats] could not queue system prompt: ${errorText(error)}`);
  }
}

export default Plugin.define({
  id: "stats",
  async setup(ctx: Ctx) {
    // Hydration is async because storage is async; the hook keeps its
    // synchronous default (enabled) until the stored value arrives. A stored
    // `false` clears whatever was captured in the meantime.
    void runtime.bindStorage(ctx.storage).catch((error: unknown) => {
      console.error(`[stats] could not read observability: ${errorText(error)}`);
    });

    const registrations = await Promise.all([
      ctx.session.hook("context", capture),
      ctx.session.hook("compaction", (event: SessionCompaction) => {
        // A previous hook supplied the summary, so no model request is made
        // and there is no system prompt to capture.
        if (event.result) return;
        capture(event);
      }),
      // LiteLLM stamps the key's spend on every completion. Reading it here
      // keeps the cost card on the gateway's numbers even when `allowed_routes`
      // blocks `/key/info`, and covers requests from every session at once.
      ctx.session.hook("http.request", (event: SessionHttpRequest) => {
        try {
          requestStartedAt.set(event.request, performance.now());
        } catch (error) {
          console.error(`[stats] could not stamp gateway request: ${errorText(error)}`);
        }
      }),
      ctx.session.hook("http.response", (event: SessionHttpResponse) => {
        try {
          // Not deleted: the same request can be reported more than once (a
          // retry/replay), and keeping the stamp keeps the fence. The WeakMap
          // entry dies with the request object.
          const startedAt = requestStartedAt.get(event.request);
          runtime.capture.record(
            String(event.model.providerID),
            event.response.headers,
            startedAt,
          );
          // Throttled: the write happens later, on a timer, or on teardown.
          runtime.spendStore.touch();
        } catch (error) {
          console.error(`[stats] could not read gateway headers: ${errorText(error)}`);
        }
      }),
      ctx.rpc.register(StatsRpc, createRpcHandlers(runtime)),
    ]);

    return async () => {
      for (const registration of registrations) {
        await registration.dispose().catch(() => undefined);
      }
      // Persist the samples taken since the last throttled write, so a reload
      // or a normal quit does not restart the curve. A hot reload can pair this
      // teardown with a runtime from an earlier version (the server keeps its
      // imported modules cached), so never let the flush break the cleanup.
      await runtime.spendStore?.flush().catch(() => undefined);
    };
  },
});
