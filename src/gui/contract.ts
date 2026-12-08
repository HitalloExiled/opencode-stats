/**
 * Stats server/GUI contract.
 *
 * The window talks to the server plugin over RPC for the system prompt and for
 * the key spend the provider's responses carry: the composed prompt exists only
 * inside the server's session context hook, and the spend header is seen only
 * by the server's `http.response` hook.
 *
 * Metrics and rate history are computed in the window from
 * `session.server.data`; they do not cross this contract.
 */

import { Rpc } from "@opencode/schema/rpc";
import { Schema } from "effect";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type PromptGroup = "fixed" | "added" | "dynamic";

export type PromptSource = "base" | "core" | "instructions" | "api" | "plugin";

export type PromptPart = {
  /** 1-based position in the request's system array. */
  order: number;
  /** Stable key: `base`, `core/instructions`, `api/<key>`, `plugin/<tag>`. */
  key: string;
  /** Neutral fallback label; the GUI translates `labelKey` when present. */
  label: string;
  /** Translation key for known sources. */
  labelKey?: string | undefined;
  /** Extra detail such as the `api/` key. */
  detail?: string | undefined;
  group: PromptGroup;
  source: PromptSource;
  text: string;
  bytes: number;
};

export type PromptModel = {
  providerID: string;
  id: string;
  variant?: string | undefined;
};

export type PromptCapture = {
  sessionID: string;
  capturedAt: number;
  agent: string;
  model: PromptModel;
  parts: readonly PromptPart[];
  totalBytes: number;
  /** Bytes of the tool definitions sent alongside `system`. */
  toolBytes: number;
  hash: string;
  requestCount: number;
};

/** `unchanged` skips the full payload when the caller already has the hash. */
export type PromptResult =
  | { status: "missing" }
  | {
      status: "unchanged";
      hash: string;
      capturedAt: number;
      requestCount: number;
    }
  | { status: "capture"; capture: PromptCapture };

/** Process-wide state of the capture pipeline, served to the panel. */
/** Server-process identity the panel shows: which server this plugin runs on. */
export type ServerBlock = {
  pid: number;
  hostname?: string | undefined;
  appVersion: string;
  /** Stats keeps no SQLite DB; the storage path is omitted. */
  dbPath?: string | undefined;
};

export type ObservabilityStatus = {
  enabled: boolean;
  /** When the current state was applied. */
  since: number;
  /** Sessions kept in the capture store. */
  sessions: number;
  /** Bytes kept in the capture store. */
  bytes: number;
  /** Snapshots waiting for the deferred flush. */
  pending: number;
  captured: number;
  coalesced: number;
  batches: number;
  maxLagMs: number;
  lastProcessMs: number;
  maxProcessMs: number;
  /** Which server process answered; absent on older servers. */
  server?: ServerBlock | undefined;
};

/** One reading of the key's total spend. */
export type GatewayPoint = {
  /** Clock of the reading, epoch milliseconds. */
  at: number;
  /** USD spent by the key at that instant. */
  spend: number;
};

/**
 * The key's spend, as the provider's own responses report it.
 *
 * LiteLLM stamps `x-litellm-key-spend` and `x-litellm-key-max-budget` on every
 * completion; the server keeps the readings per provider (and persists them, so
 * the curve survives a restart). There is no key to configure and no management
 * route to call: without a response the card has no data and shows an empty
 * state.
 */
export type GatewayInfo = {
  /** USD spent by the key, as the gateway counts it. */
  spend?: number | undefined;
  /** The key's budget in USD; `null` when it has none. */
  limit?: number | null | undefined;
  /** Readings captured since the server started, oldest first. */
  series?: readonly GatewayPoint[] | undefined;
};

/** One provider the capture has seen; the card's picker lists these. */
export type GatewayProvider = {
  providerID: string;
  /** USD spent by the key, as the gateway counts it. */
  spend: number;
  /** The key's budget in USD; `null` when it has none. */
  limit: number | null;
};

/**
 * Everything the card needs in one answer: the providers with data and the
 * details of the one it asked for (`info`), or of the highest spender when the
 * request named none.
 */
export type GatewayView = {
  /** Providers with a captured reading, highest spend first. */
  providers: readonly GatewayProvider[];
  /** The provider `info` describes; absent when nothing was captured yet. */
  providerID?: string | undefined;
  /** Spend, budget and history of `providerID`. */
  info?: GatewayInfo | undefined;
};

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const optString = Schema.optional(Schema.String);

export const promptPartSchema = Schema.Struct({
  order: Schema.Number,
  key: Schema.String,
  label: Schema.String,
  labelKey: optString,
  detail: optString,
  group: Schema.Union([
    Schema.Literal("fixed"),
    Schema.Literal("added"),
    Schema.Literal("dynamic"),
  ]),
  source: Schema.Union([
    Schema.Literal("base"),
    Schema.Literal("core"),
    Schema.Literal("instructions"),
    Schema.Literal("api"),
    Schema.Literal("plugin"),
  ]),
  text: Schema.String,
  bytes: Schema.Number,
});

export const promptModelSchema = Schema.Struct({
  providerID: Schema.String,
  id: Schema.String,
  variant: optString,
});

export const promptCaptureSchema = Schema.Struct({
  sessionID: Schema.String,
  capturedAt: Schema.Number,
  agent: Schema.String,
  model: promptModelSchema,
  parts: Schema.Array(promptPartSchema),
  totalBytes: Schema.Number,
  toolBytes: Schema.Number,
  hash: Schema.String,
  requestCount: Schema.Number,
});

const promptMissingSchema = Schema.Struct({
  status: Schema.Literal("missing"),
});

const promptUnchangedSchema = Schema.Struct({
  status: Schema.Literal("unchanged"),
  hash: Schema.String,
  capturedAt: Schema.Number,
  requestCount: Schema.Number,
});

const promptCaptureResultSchema = Schema.Struct({
  status: Schema.Literal("capture"),
  capture: promptCaptureSchema,
});

export const promptResultSchema = Schema.Union([
  promptMissingSchema,
  promptUnchangedSchema,
  promptCaptureResultSchema,
]);

export const serverBlockSchema = Schema.Struct({
  pid: Schema.Number,
  hostname: optString,
  appVersion: Schema.String,
  dbPath: optString,
});

export const observabilityStatusSchema = Schema.Struct({
  enabled: Schema.Boolean,
  since: Schema.Number,
  sessions: Schema.Number,
  bytes: Schema.Number,
  pending: Schema.Number,
  captured: Schema.Number,
  coalesced: Schema.Number,
  batches: Schema.Number,
  maxLagMs: Schema.Number,
  lastProcessMs: Schema.Number,
  maxProcessMs: Schema.Number,
  server: Schema.optional(serverBlockSchema),
});

export const gatewayPointSchema = Schema.Struct({
  at: Schema.Number,
  spend: Schema.Number,
});

export const gatewayInfoSchema = Schema.Struct({
  spend: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
  series: Schema.optional(Schema.Array(gatewayPointSchema)),
});

export const gatewayProviderSchema = Schema.Struct({
  providerID: Schema.String,
  spend: Schema.Number,
  limit: Schema.NullOr(Schema.Number),
});

export const gatewayViewSchema = Schema.Struct({
  providers: Schema.Array(gatewayProviderSchema),
  providerID: optString,
  info: Schema.optional(gatewayInfoSchema),
});

const systemPromptInputSchema = Schema.Struct({
  sessionID: Schema.String,
  /** Hash the caller already holds; a match returns `unchanged` without parts. */
  ifNoneMatch: optString,
});

const gatewayInputSchema = Schema.Struct({
  /** Omitted asks for the highest spender. */
  providerID: optString,
});

/* ------------------------------------------------------------------ */
/* The RPC                                                             */
/* ------------------------------------------------------------------ */

export const StatsRpc = Rpc.define({
  id: "opencode.stats",
  methods: {
    systemPrompt: {
      input: Schema.toStandardSchemaV1(systemPromptInputSchema),
      output: Schema.toStandardSchemaV1(promptResultSchema),
    },
    observability: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(observabilityStatusSchema),
    },
    setObservability: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ enabled: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(observabilityStatusSchema),
    },
    gateway: {
      input: Schema.toStandardSchemaV1(gatewayInputSchema),
      output: Schema.toStandardSchemaV1(gatewayViewSchema),
    },
  },
  events: {},
});
