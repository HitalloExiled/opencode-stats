/**
 * Stats RPC handler tests — prompt payloads and the observability switch.
 */

import { describe, expect, test } from "bun:test";

import { createCaptureStore } from "../src/server/capture";
import { createSpendCapture } from "../src/server/gateway";
import type { GatewayView } from "../src/server/contract";
import { createObservability, type ObservabilityStorage } from "../src/server/observability";
import type { CaptureInput } from "../src/server/prompt";
import { createRpcHandlers } from "../src/server/rpc";
import { RUNTIME_VERSION, type StatsRuntime } from "../src/server/runtime";
import { createCaptureScheduler } from "../src/server/scheduler";

const input = (sessionID: string, text: string): CaptureInput => ({
  sessionID,
  agent: "build",
  model: { providerID: "local", id: "bonsai" },
  system: [{ type: "text", text }],
});

type Unary<F> = F extends (input: infer I, ...rest: never[]) => infer R ? (input: I) => R : never;

function setup(initial?: boolean) {
  const store = createCaptureStore({ now: () => 1000 });
  const scheduler = createCaptureScheduler({ store });
  const values = new Map<string, unknown>();
  if (initial !== undefined) values.set("observability", initial);
  const writes: unknown[] = [];
  const storage = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => {
      values.set(key, value);
      writes.push(value);
    },
  } as unknown as ObservabilityStorage;
  const observability = createObservability({
    storage: () => storage,
    store,
    scheduler,
    now: () => 1000,
  });
  const capture = createSpendCapture();
  const runtime = {
    version: RUNTIME_VERSION,
    store,
    scheduler,
    observability,
    capture,
    spendStore: {
      hydrate: async () => undefined,
      touch: () => undefined,
      flush: async () => undefined,
    },
    bindStorage: async () => undefined,
  } as StatsRuntime;
  const handlers = createRpcHandlers(runtime, "2.4.5-test") as unknown as {
    [K in keyof ReturnType<typeof createRpcHandlers>]: Unary<
      ReturnType<typeof createRpcHandlers>[K]
    >;
  };
  return { store, scheduler, observability, capture, values, writes, handlers };
}

describe("stats RPC handlers", () => {
  test("observability reports the initial enabled state", async () => {
    const { handlers } = setup();

    const status = await handlers.observability({});

    expect(status.enabled).toBe(true);
    expect(status.since).toBe(1000);
    expect(status.sessions).toBe(0);
    expect(status.bytes).toBe(0);
    expect(status.pending).toBe(0);
    // The server-process identity block lets the panel show which server it is.
    expect(status.server?.pid).toBe(process.pid);
    expect(status.server?.appVersion).toBe("2.4.5-test");
    expect(typeof status.server?.hostname).toBe("string");
  });

  test("setObservability persists and clears the captures", async () => {
    const { store, values, writes, handlers } = setup(true);
    store.capture(input("s1", "one"));
    expect(store.size).toBe(1);

    const status = await handlers.setObservability({ enabled: false });

    expect(status.enabled).toBe(false);
    expect(status.sessions).toBe(0);
    expect(values.get("observability")).toBe(false);
    expect(writes).toEqual([false]);

    const back = await handlers.setObservability({ enabled: true });
    expect(back.enabled).toBe(true);
    expect(values.get("observability")).toBe(true);
  });

  test("gateway lists the providers the responses reported, highest spend first", async () => {
    const { capture, handlers } = setup();

    expect(await handlers.gateway({})).toEqual({ providers: [] });

    capture.record(
      "insi",
      new Headers({
        "x-litellm-key-spend": "0.82",
        "x-litellm-key-max-budget": "100.0",
      }),
    );
    capture.record(
      "other",
      new Headers({ "x-litellm-key-spend": "4.5" }),
    );

    const view = await handlers.gateway({});
    expect(view.providers).toEqual([
      { providerID: "other", spend: 4.5, limit: null },
      { providerID: "insi", spend: 0.82, limit: 100 },
    ]);
    // Without a request, the server describes the highest spender.
    expect(view.providerID).toBe("other");
    expect(view.info).toMatchObject({ spend: 4.5, limit: null });

    const picked = await handlers.gateway({ providerID: "insi" });
    expect(picked.providerID).toBe("insi");
    expect(picked.info?.spend).toBe(0.82);
    expect(picked.info?.series?.at(-1)).toMatchObject({ spend: 0.82 });

    // An unknown provider falls back to the top of the list instead of failing.
    const stale = await handlers.gateway({ providerID: "gone" });
    expect(stale.providerID).toBe("other");
  });

  test("gateway degrades instead of failing on a runtime from an earlier generation", async () => {
    // The server keeps imported modules cached across a hot reload, so this
    // handler can meet a capture built before `providers`/`series` existed.
    type Gateway = (input: { providerID?: string }) => Promise<GatewayView>;
    const previous = (value: unknown) =>
      (createRpcHandlers(value as StatsRuntime, "2.4.5-test") as unknown as { gateway: Gateway }).gateway;

    // Generation without `providers`: the card's empty state, not an RPC error.
    expect(await previous({ capture: {} })({})).toEqual({ providers: [] });

    // Generation with `providers` but no sampled series: the total still works.
    const older = {
      capture: {
        providers: () => ["insi"],
        read: () => ({ spend: 2, limit: 100 }),
      },
    };
    const view = await previous(older)({});
    expect(view.providers).toEqual([{ providerID: "insi", spend: 2, limit: 100 }]);
    expect(view.info).toEqual({ spend: 2, limit: 100, series: [] });
  });

  test("systemPrompt reports a missing capture", async () => {
    const { handlers } = setup();
    const result = await handlers.systemPrompt({ sessionID: "missing" });
    expect(result.status).toBe("missing");
  });

  test("systemPrompt returns the capture and supports ifNoneMatch", async () => {
    const { store, handlers } = setup();
    const capture = store.capture(input("s1", "one"));

    const fresh = await handlers.systemPrompt({ sessionID: "s1" });
    expect(fresh.status).toBe("capture");
    if (fresh.status !== "capture") throw new Error("expected a capture");
    expect(fresh.capture.parts[0]!.text).toBe("one");

    const unchanged = await handlers.systemPrompt({
      sessionID: "s1",
      ifNoneMatch: capture.hash,
    });
    expect(unchanged.status).toBe("unchanged");
    if (unchanged.status !== "unchanged") throw new Error("expected unchanged");
    expect(unchanged.hash).toBe(capture.hash);
    expect(unchanged.requestCount).toBe(1);

    const changed = await handlers.systemPrompt({
      sessionID: "s1",
      ifNoneMatch: "stale-hash",
    });
    expect(changed.status).toBe("capture");
  });
});
