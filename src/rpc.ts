/**
 * Server-side RPC handlers for the Stats panel.
 *
 * The system prompt, the observability switch and the key spend cross the RPC:
 * the composed prompt is built by the server and cannot be reconstructed in the
 * window, the switch has to gate the server hook, and the spend header is only
 * seen by the server's `http.response` hook. All other metrics stay in the
 * window.
 */

import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { hostname } from "node:os";

import {
  StatsRpc,
  type GatewayView,
  type ObservabilityStatus,
  type PromptResult,
} from "./gui/contract.js";
import type { StatsRuntime } from "./runtime.js";

function status(runtime: StatsRuntime, appVersion: string): ObservabilityStatus {
  const scheduler = runtime.scheduler.stats();
  return {
    enabled: runtime.observability.enabled,
    since: runtime.observability.since,
    sessions: runtime.store.size,
    bytes: runtime.store.bytes,
    pending: scheduler.pending,
    captured: scheduler.captured,
    coalesced: scheduler.coalesced,
    batches: scheduler.batches,
    maxLagMs: scheduler.maxLagMs,
    lastProcessMs: scheduler.lastProcessMs,
    maxProcessMs: scheduler.maxProcessMs,
    server: {
      pid: process.pid,
      hostname: hostname(),
      appVersion,
    },
  };
}

export function createRpcHandlers(runtime: StatsRuntime, appVersion: string): RpcHandlers<typeof StatsRpc> {
  return {
    systemPrompt: async (input): Promise<PromptResult> => {
      const sessionID = String(input.sessionID);
      // A runtime created before `peek` existed can still serve a hot-reloaded
      // window for a moment; fall back instead of failing the RPC.
      const store = runtime.store;
      const capture =
        typeof store.peek === "function" ? store.peek(sessionID) : store.get(sessionID);
      if (!capture) return { status: "missing" };
      if (input.ifNoneMatch && input.ifNoneMatch === capture.hash) {
        return {
          status: "unchanged",
          hash: capture.hash,
          capturedAt: capture.capturedAt,
          requestCount: capture.requestCount,
        };
      }
      return { status: "capture", capture };
    },
    observability: async () => status(runtime, appVersion),
    setObservability: async (input) => {
      await runtime.observability.setEnabled(Boolean(input.enabled));
      return status(runtime, appVersion);
    },
    gateway: async (input): Promise<GatewayView> => {
      // A hot reload can pair this handler with a runtime built by an earlier
      // generation, whose capture never had `providers` (the server keeps the
      // imported modules cached). Degrade to the empty state the card already
      // handles instead of failing the RPC.
      const capture = runtime.capture;
      if (typeof capture?.providers !== "function") return { providers: [] };
      const read = (providerID: string) => {
        const snapshot = capture.read(providerID);
        if (!snapshot) return undefined;
        // The sampled series only exists since the capture learned to keep one;
        // an older snapshot still carries the total the card needs.
        return {
          spend: snapshot.spend,
          limit: snapshot.limit,
          series: Array.isArray(snapshot.series) ? snapshot.series : [],
        };
      };
      // The picker ranks by the key's own total, so the order is the gateway's
      // money, not a local estimate.
      const providers = capture
        .providers()
        .flatMap((providerID) => {
          const snapshot = read(providerID);
          if (!snapshot) return [];
          return [{ providerID, spend: snapshot.spend, limit: snapshot.limit }];
        })
        .sort((a, b) => b.spend - a.spend || a.providerID.localeCompare(b.providerID));
      if (providers.length === 0) return { providers };

      const wanted = input.providerID === undefined ? undefined : String(input.providerID);
      const id = providers.some((entry) => entry.providerID === wanted)
        ? wanted!
        : providers[0]!.providerID;
      const info = read(id);
      if (!info) return { providers };
      return { providers, providerID: id, info };
    },
  };
}
