/**
 * Statistics tab: gauge, rate history, current turn and session totals.
 *
 * The window computes everything from `session.server.data` and the session
 * history; the server is only used for the system prompt tab. The full history
 * comes from `session.context` because the timeline keeps only the initial
 * window (~20 messages), merged with the live copy the timeline already holds.
 */

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { MountedSession } from "@opencode/plugin/gui";
import { usePanel, usePlugin } from "@opencode/plugin/gui";
import type { SessionMessageInfo } from "@opencode/client";
import {
  SHARED_CSS,
  ScrollNav,
  StatusChip,
  createScrollNav,
  EmptyState,
  ErrorBanner,
  LoadingRow,
} from "opencode-shared/gui";

import { formatDuration, formatPercent, formatRate, formatTokens } from "../format";
import {
  analyzeSession,
  analyzeTurn,
  findTurns,
  lastAssistantTurn,
  mergeMessages,
  mergeTimeline,
  reuseToolCalls,
  stepMetrics,
  totalTokens,
  type ToolCall,
} from "../metrics";
import {
  accumulatedTokens,
  compactionCheckpoints,
  contextSamples,
  niceScale,
  requestWindow,
  stepSamples,
  CONTEXT_WINDOW_SIZES,
} from "../history";
import { RateChart } from "./chart";
import { viewSettingsFor } from "./view-settings";
import { ContextChart } from "./context-chart";
import { CostChart } from "./cost-chart";
import { Gauge } from "./gauge";
import { useLocale, useT } from "./i18n";
// Circular by design: setup.tsx renders StatsView, and the prompt line needs
// the tab id to route to it. The import is only used inside a click handler,
// after both modules are fully evaluated.
import { promptTabID } from "./setup";
import {
  latestLiveSample,
  liveSamplesFor,
  liveStateFor,
  pushLiveSample,
  resetLiveTurn,
  trackLiveSession,
} from "./live-store";
import { StatsRpc, type PromptCapture } from "./contract";
import { useObservability } from "./observability";
import statsCss from "./stats.scss?inline";

const CSS = statsCss;

const Icon = (props: { path: string; size?: number; fill?: string }) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    aria-hidden="true"
  >
    <path
      d={props.path}
      fill={props.fill ?? "none"}
      stroke={props.fill ? "none" : "currentColor"}
      stroke-width="1.3"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
);

const BRAIN =
  "M6.2 2.4a2 2 0 0 0-2 2 1.9 1.9 0 0 0-1.3 2.9 2 2 0 0 0 .4 2.7 2 2 0 0 0 1.9 2.2c.3.8 1 1.4 1.9 1.4.5 0 .9-.2 1.2-.5V3.1a1.7 1.7 0 0 0-2.1-.7Z M9.8 2.4a2 2 0 0 1 2 2 1.9 1.9 0 0 1 1.3 2.9 2 2 0 0 1-.4 2.7 2 2 0 0 1-1.9 2.2c-.3.8-1 1.4-1.9 1.4-.5 0-.9-.2-1.2-.5";
const TOOL =
  "M10.6 2.3a3.2 3.2 0 0 0-3.9 4.1l-4 4a1.4 1.4 0 0 0 2 2l4-4a3.2 3.2 0 0 0 4.1-3.9l-1.8 1.8-1.9-.2-.2-1.9 1.7-1.9Z";
const INFO = "M8 2.3A5.7 5.7 0 1 0 8 13.7 5.7 5.7 0 0 0 8 2.3Zm0 4.4v3.1M8 5.2v.1";
const CHEVRON_DOWN = "M4 6.5 8 10.5 12 6.5";

export function StatsView(props: { session: MountedSession }) {
  const ctx = usePlugin();
  const settings = viewSettingsFor(ctx);
  const panel = usePanel();
  const t = useT();
  const locale = useLocale();
  const session = props.session;
  const data = session.server.data;
  const observability = useObservability(session);
  const enabled = observability.enabled;
  const nav = createScrollNav({
    hasMore: () => false,
    loadingMore: () => false,
    loadMore: () => {},
    visible: () => panel.visible(),
  });

  const loaded = createMemo(() =>
    session.id ? data.session.message.list(session.id) : ([] as SessionMessageInfo[]),
  );
  const status = createMemo(() => (session.id ? data.session.status(session.id) : "idle"));
  const running = createMemo(() => status() === "running");

  const [full, setFull] = createSignal<SessionMessageInfo[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const [gaugeMax, setGaugeMax] = createSignal(40);
  const [capture, setCapture] = createSignal<PromptCapture | null>(null);

  // Reading (rate, last turn, reasoning, totals): the union keeps the
  // pre-compaction window, so a compaction or a model switch followed by one
  // does not zero the card.
  const timeline = createMemo(() => mergeTimeline(full(), loaded()));
  // Active window: what the next request would send, used by the context view.
  const messages = createMemo(() => mergeMessages(full(), loaded()));
  const turns = createMemo(() => findTurns(timeline()));
  const lastTurn = createMemo(() => lastAssistantTurn(turns()));
  const turnMetrics = createMemo(() => {
    const turn = lastTurn();
    return turn ? analyzeTurn(turn, now(), running()) : undefined;
  });
  const sessionMetrics = createMemo(() => analyzeSession(timeline()));
  const activeMetrics = createMemo(() => analyzeSession(messages()));
  const sessionSamples = createMemo(() => stepSamples(timeline()));
  // Context growth spans the whole timeline; completed compactions are drawn
  // as checkpoints where the prompt size drops. The accumulated total always
  // covers the full session; the request-count sliding window the chart
  // itself applies for drawing is the chart's own concern (its x axis is
  // request index, selectable from a control in its header).
  const contextSeries = createMemo(() => contextSamples(timeline()));
  const contextMarks = createMemo(() => compactionCheckpoints(timeline(), contextSeries()));
  const contextAccumulated = createMemo(() => accumulatedTokens(contextSeries()));
  // Head meta: the last plotted request and the window it belongs to. The
  // selector lives here too, so the chart only receives the chosen size.
  const contextVisible = createMemo(() => requestWindow(contextSeries(), settings.contextWindow()));
  const contextLast = createMemo(() => contextVisible()[contextVisible().length - 1]);

  // Live samples live in a module store fed by the shared ticker, keyed by the
  // session key so the state follows the session across remounts. Setup already
  // registers every open tab; re-registering the routed session is an
  // idempotent fallback that also refreshes its server reference.
  const liveKey = session.key;
  const liveState = liveStateFor(liveKey);
  const liveSamples = liveSamplesFor(liveKey);
  createEffect(() => trackLiveSession(props.session));

  // The panel keeps its own 333 ms clock while generating so the turn duration
  // and reasoning counters move; the samples come from the shared sampler.
  createEffect(() => {
    if (!enabled() || observability.hidden() || !running()) return;
    const timer = setInterval(() => setNow(Date.now()), 333);
    onCleanup(() => clearInterval(timer));
  });

  // Append the exact point as soon as a step completes.
  createEffect(() => {
    if (!enabled()) return;
    const turn = lastTurn();
    const last = turn?.assistants[turn.assistants.length - 1];
    if (!last || last.time.completed === undefined) return;
    const id = String(last.id);
    if (liveState.finalizedStep === id) return;
    liveState.finalizedStep = id;
    const step = stepMetrics(last);
    if (step.rate === undefined || last.time.streamed === undefined) return;
    pushLiveSample(liveKey, { t: last.time.streamed, value: step.rate, kind: "step", stepID: id });
  });

  createEffect(() => {
    const values = [
      sessionMetrics().maxRate,
      sessionMetrics().rate,
      turnMetrics()?.rate,
      ...sessionSamples().map((sample) => sample.value),
      ...liveSamples().map((sample) => sample.value),
    ].filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value) && value > 0,
    );
    const observed = values.length > 0 ? Math.max(...values) : 0;
    const next = niceScale(observed);
    if (next > gaugeMax()) setGaugeMax(next);
  });

  let controller: AbortController | undefined;
  async function refreshFull(silent = false) {
    if (!session.id) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    if (!silent) setLoading(true);
    try {
      const result = await session.server.client.session.context(
        { sessionID: session.id },
        { signal },
      );
      if (signal.aborted) return;
      setFull(result);
      setError(null);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  let captureController: AbortController | undefined;
  async function loadCapture() {
    if (!session.id || !enabled()) return;
    captureController?.abort();
    captureController = new AbortController();
    const signal = captureController.signal;
    try {
      const result = await session.server.client
        .rpc(StatsRpc)
        .systemPrompt(
          { sessionID: session.id, ifNoneMatch: capture()?.hash },
          { location: { directory: session.directory }, signal },
        );
      if (signal.aborted) return;
      if (result.status === "capture") setCapture(result.capture);
      else if (result.status === "missing") setCapture(null);
      // `unchanged` keeps the capture already shown.
    } catch {
      // The source breakdown degrades to the provider total.
    }
  }

  onMount(() => {
    if (enabled()) {
      void refreshFull();
      void loadCapture();
    }
  });
  createEffect(
    on(
      status,
      (next, previous) => {
        if (!enabled()) return;
        if (previous === "running" && next === "idle") {
          void refreshFull(true);
          void loadCapture();
        }
      },
      { defer: true },
    ),
  );

  // A compaction changes the active history. Refresh as soon as it completes so
  // the totals drop to the new range instead of waiting for the whole turn to
  // end (auto-compaction happens mid-turn).
  createEffect(
    on(
      () => {
        const list = loaded();
        for (let index = list.length - 1; index >= 0; index--) {
          const message = list[index];
          if (message?.type === "compaction" && message.status === "completed") {
            return String(message.id);
          }
        }
        return undefined;
      },
      (id, previous) => {
        if (id && id !== previous) {
          void refreshFull(true);
          void loadCapture();
        }
      },
      { defer: true },
    ),
  );
  onCleanup(() => {
    controller?.abort();
    captureController?.abort();
  });

  const toggle = async (next: boolean) => {
    const result = await observability.setEnabled(next);
    if (!result) return;
    resetLiveTurn(liveKey);
    if (next) {
      void refreshFull();
      void loadCapture();
    }
  };

  // The Taxa card's status chip already says whether a turn is in progress;
  // the rate itself has no approximation marker.
  const currentRate = createMemo(() => {
    const metrics = turnMetrics();
    if (!metrics) return undefined;
    // Idle: the gauge drops to zero like the chart; the last step's rate is
    // only a fallback while the first live sample of a new turn is missing.
    if (!running()) return 0;
    const lastLive = latestLiveSample(liveSamples());
    if (lastLive !== undefined) return lastLive.value;
    const last = metrics.steps[metrics.steps.length - 1];
    return last?.rate ?? metrics.rate;
  });

  const averageRate = createMemo(() => {
    const metrics = sessionMetrics();
    if (metrics.rate !== undefined) return metrics.rate;
    const values = sessionSamples()
      .map((sample) => sample.value)
      .filter((value) => value > 0);
    if (values.length === 0) return undefined;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  });

  const reasoningTokens = createMemo(() => {
    const metrics = turnMetrics();
    if (!metrics) return 0;
    return metrics.reasoningTokens > 0 ? metrics.reasoningTokens : metrics.reasoningTextTokens;
  });

  const reasoningShare = createMemo(() => {
    const metrics = turnMetrics();
    if (!metrics || metrics.outputTokens <= 0) return undefined;
    return (reasoningTokens() / metrics.outputTokens) * 100;
  });

  // The sampler rebuilds every call on each tick; reuseToolCalls keeps the
  // object of the untouched ones so the rows below do not re-render.
  let lastToolCalls: ToolCall[] = [];
  const turnTools = createMemo(() => {
    const calls = reuseToolCalls(lastToolCalls, turnMetrics()?.toolCalls ?? []);
    lastToolCalls = calls;
    return {
      calls,
      ok: calls.filter((call) => call.status === "ok").length,
      error: calls.filter((call) => call.status === "error").length,
      running: calls.filter((call) => call.status === "running").length,
      totalMs: calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0),
    };
  });

  // Follow new tool calls only while the list is already at the bottom; if the
  // user scrolled up to read an earlier call, leave their position alone. A
  // pointer resting on the list pauses the follow: a new call would otherwise
  // slide the hovered row out from under the pointer and drop its tooltip.
  // The floating button brings the view back and re-arms the follow.
  let toolList: HTMLDivElement | undefined;
  const [atBottom, setAtBottom] = createSignal(true);
  let pointerInside = false;
  const followBottom = () => {
    const element = toolList;
    if (!element || !atBottom()) return;
    element.scrollTop = element.scrollHeight;
  };
  createEffect(
    on(
      () => `${turnMetrics()?.promptID ?? ""}:${turnTools().calls.length}`,
      () => {
        if (pointerInside) return;
        followBottom();
      },
    ),
  );

  const tokenParts = createMemo(() => {
    // The context view describes the active window: the prompt of the last
    // completed request (uncached input + tools + the cached prefix).
    const metrics = activeMetrics();
    const request = metrics.lastRequest;
    if (!request) return { entries: [], total: 0, hasRequest: false };
    const tokens = request.tokens;
    // The context window of the last request is its prompt: uncached input
    // plus the cached prefix. Output/reasoning are generated, not part of it.
    const toolTokens = Math.min(request.toolTokens, tokens.input);
    const entries = [
      {
        key: "input",
        value: Math.max(0, tokens.input - toolTokens),
        color: "var(--stats-input)",
        share: 0,
      },
      { key: "toolResults", value: toolTokens, color: "var(--stats-tools)", share: 0 },
      {
        key: "cache",
        value: tokens.cache.read + tokens.cache.write,
        color: "var(--stats-cache)",
        share: 0,
      },
    ];
    const total = entries.reduce((sum, entry) => sum + entry.value, 0);
    for (const entry of entries) {
      entry.share = total > 0 ? (entry.value / total) * 100 : 0;
    }
    return { entries, total, hasRequest: true };
  });

  const modelLimit = createMemo(() => {
    const request = activeMetrics().lastRequest;
    if (!request) return undefined;
    const models = data.location.model.list(session.location);
    const entry = models?.find(
      (item) => item.providerID === request.model.providerID && item.id === request.model.id,
    );
    return entry?.limit;
  });

  const contextLimit = createMemo(() => {
    const limit = modelLimit();
    if (!limit) return undefined;
    // The server caps the prompt at the smaller of the input and context
    // windows; mirror that so the marker lines up with the real trigger.
    const window =
      limit.input && limit.context
        ? Math.min(limit.input, limit.context)
        : limit.input || limit.context;
    return window > 0 ? window : undefined;
  });

  const contextUsage = createMemo(() => {
    const limit = contextLimit();
    const total = tokenParts().total;
    if (limit === undefined || total <= 0) return undefined;
    return (total / limit) * 100;
  });

  const compactionAt = createMemo(() => {
    const window = contextLimit();
    if (window === undefined) return undefined;
    // Mirrors the server's calculateCeiling: 15% of the window, at least 16k
    // when the window has room for two reserves.
    const reserve = Math.max(
      Math.floor(window * 0.15),
      window >= 2 * 16_000 ? 16_000 : 0,
    );
    return Math.min(1, Math.max(0, (window - reserve) / window));
  });

  const contextSources = createMemo(() => {
    const metrics = activeMetrics();
    const request = metrics.lastRequest;
    if (!request) return { entries: [], total: 0 };
    const tokens = request.tokens;
    const total = tokens.input + tokens.cache.read + tokens.cache.write;
    // The system prompt comes from the capture (bytes ÷ 4). Tool schemas are
    // sent on every request, and the prompt carries the results of every tool
    // call in the active history, so use the accumulated estimate instead of
    // only the last step's.
    const system = Math.min(total, Math.ceil((capture()?.totalBytes ?? 0) / 4));
    const toolDefinitions = Math.ceil((capture()?.toolBytes ?? 0) / 4);
    // The last request's own tool results and reasoning were produced after it,
    // so they are not in its prompt yet; subtract them from the accumulated
    // estimates. Prior reasoning is replayed by providers that keep it.
    const toolResults = Math.max(0, metrics.toolTokens - request.toolTokens);
    const reportedReasoning = Math.max(
      0,
      metrics.tokens.reasoning - request.tokens.reasoning,
    );
    const estimatedReasoning = Math.max(
      0,
      metrics.reasoningTextTokens - request.reasoningTextTokens,
    );
    // Providers that report reasoning tokens give the exact count; otherwise
    // estimate from the reasoning text that is still in the active history.
    const reasoning = Math.min(
      Math.max(0, total - system),
      reportedReasoning > 0 ? reportedReasoning : estimatedReasoning,
    );
    const tools = Math.min(
      Math.max(0, total - system - reasoning),
      toolResults + toolDefinitions,
    );
    const conversation = Math.max(0, total - system - reasoning - tools);
    const entries = [
      {
        key: "system",
        labelKey: "stats.contextSystem",
        value: system,
        color: "var(--stats-input)",
        share: 0,
      },
      {
        key: "reasoning",
        labelKey: "stats.contextReasoning",
        value: reasoning,
        color: "var(--stats-reason)",
        share: 0,
      },
      {
        key: "tools",
        labelKey: "stats.contextTools",
        value: tools,
        color: "var(--stats-tools)",
        share: 0,
      },
      {
        key: "conversation",
        labelKey: "stats.contextConversation",
        value: conversation,
        color: "var(--stats-output)",
        share: 0,
      },
    ];
    for (const entry of entries) {
      entry.share = total > 0 ? (entry.value / total) * 100 : 0;
    }
    return { entries, total };
  });

  // The prompt line links to the System prompt tab; the token estimate is the
  // capture's own bytes ÷ 4, the same basis as the system segment above.
  const systemPromptTokens = createMemo(() => {
    const cap = capture();
    return cap ? Math.ceil(cap.totalBytes / 4) : 0;
  });

  const currency = createMemo(
    () => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }),
  );

  const empty = createMemo(() => sessionMetrics().steps === 0);
  const modelLabel = createMemo(() => turnMetrics()?.model?.id ?? t("stats.unknownModel"));

  const toolDuration = (call: ToolCall) => {
    if (call.durationMs !== undefined) return call.durationMs;
    if (call.startedAt !== undefined) return Math.max(0, now() - call.startedAt);
    return undefined;
  };

  return (
    <div class="stats">
      <style>{CSS}</style>
      <style>{SHARED_CSS}</style>

      <div class="stats-head">
        <h2 class="stats-title">{t("stats.title")}</h2>
        <span class="stats-spacer" />
        <ctx.ui.Tooltip value={enabled() ? t("observability.stop") : t("observability.start")}>
          <ctx.ui.IconButton
            icon={enabled() ? "stop" : "fill-triangle-down"}
            label={enabled() ? t("observability.stop") : t("observability.start")}
            variant="ghost-muted"
            size="small"
            busy={observability.busy()}
            onClick={() => void toggle(!enabled())}
          />
        </ctx.ui.Tooltip>
        <Show when={enabled()}>
          <ctx.ui.Tooltip value={t("stats.refresh")}>
            <ctx.ui.IconButton
              icon="refresh"
              label={t("stats.refresh")}
              variant="ghost-muted"
              size="small"
              onClick={() => void refreshFull()}
            />
          </ctx.ui.Tooltip>
        </Show>
      </div>

      <div class="stats-body">
        <div
          class="stats-scroll os-scroll"
          ref={nav.ref}
          onKeyDown={nav.onKeyDown}
          tabIndex={nav.scrollable() ? 0 : undefined}
          role="region"
          aria-label={t("stats.title")}
        >
      <Show when={!enabled()}>
        {/* The header toggle is the only start action; no duplicate button here. */}
        <EmptyState icon="stop" title={t("stats.disabled")} hint={t("stats.disabledHint")} />
      </Show>

      <Show when={enabled()}>
      <Show when={error()}>
        <ErrorBanner message={`${t("stats.historyError")}: ${error()}`} />
      </Show>

      <Show when={loading()}>
        <LoadingRow label={t("stats.loading")} />
      </Show>

      <Show
        when={!empty()}
        fallback={
          <EmptyState
            icon="window-analytics"
            title={t("stats.empty")}
            hint={t("stats.emptyHint")}
          />
        }
      >
        <section class="stats-card">
          <div class="stats-card-head">
            <h3>{t("stats.rateCard")}</h3>
            <span class="stats-spacer" />
            <StatusChip
              label={running() ? t("stats.generating") : t("stats.stopped")}
              tone={running() ? "info" : "neutral"}
            />
          </div>

          <div class="stats-hero">
            <div class="stats-gauge-wrap">
              <Gauge
                value={currentRate()}
                average={averageRate()}
                max={gaugeMax()}
              />
            </div>
            <div class="stats-hero-meta">
              <span class="stats-model" title={modelLabel()}>{modelLabel()}</span>
              <Show when={running() && currentRate() === undefined}>
                <span class="stats-waiting">{t("stats.waiting")}</span>
              </Show>
              <Show when={averageRate() !== undefined}>
                <span class="stats-hero-stat">
                  {t("stats.sessionAvg")} <b>{formatRate(averageRate(), locale)}</b>{" "}
                  {t("stats.rate")}
                </span>
              </Show>
              <span class="stats-hero-stat">
                {t("stats.max")} <b>{formatRate(gaugeMax(), locale, 0)}</b> {t("stats.rate")}
              </span>
            </div>
          </div>

          <RateChart
            sessionSamples={sessionSamples()}
            liveSamples={liveSamples()}
            live={running()}
            range={settings.range()}
            onRange={settings.setRange}
          />
        </section>

        <section class="stats-card">
          <div class="stats-card-head">
            <h3>{t("stats.turnCard")}</h3>
            <span class="stats-spacer" />
            <span class="stats-agent">{turnMetrics()?.agent ?? "—"}</span>
          </div>

          <div class="stats-quick">
            <div class="stats-quick-cell">
              <span class="stats-quick-label">{t("stats.duration")}</span>
              <span class="stats-quick-value">{formatDuration(turnMetrics()?.durationMs)}</span>
            </div>
            <div class="stats-quick-cell">
              <span class="stats-quick-label">{t("stats.output")}</span>
              <span class="stats-quick-value">
                {formatTokens(turnMetrics()?.outputTokens ?? 0, locale)}{" "}
                <small>{t("stats.tokens")}</small>
              </span>
            </div>
            <div class="stats-quick-cell">
              <span class="stats-quick-label">{t("stats.firstToken")}</span>
              <span class="stats-quick-value">{formatDuration(turnMetrics()?.firstTokenMs)}</span>
            </div>
          </div>

          <div class="stats-metric-row">
            <div class="stats-metric">
              <span class="stats-metric-lead is-reason">
                <Icon path={BRAIN} size={13} />
              </span>
              <span class="stats-metric-text">
                <span class="stats-metric-key">{t("stats.reasoning")}</span>
                <span class="stats-metric-value">
                  <b>{formatTokens(reasoningTokens(), locale)}</b> {t("stats.tokens")} ·{" "}
                  <b>{formatDuration(turnMetrics()?.reasoningMs)}</b> ·{" "}
                  <b>{formatPercent(reasoningShare(), locale)}</b> {t("stats.shareOfOutput")}
                </span>
              </span>
            </div>

            <div class="stats-metric">
              <span class="stats-metric-lead is-tool">
                <Icon path={TOOL} size={13} />
              </span>
              <span class="stats-metric-text">
                <span class="stats-metric-key">{t("stats.tools")}</span>
                <span class="stats-metric-value">
                  <b>{turnTools().calls.length}</b> {t("stats.calls")} · <b>{turnTools().ok}</b>{" "}
                  {t("tool.ok")} · <b>{turnTools().error}</b> {t("tool.error")} ·{" "}
                  <b>{formatDuration(turnTools().totalMs)}</b>
                </span>
              </span>
            </div>
          </div>

          <Show when={turnTools().calls.length > 0}>
            <div class="stats-tool-wrap">
              <div
                class="stats-tool-list"
                ref={toolList}
                onScroll={(event) => {
                  const element = event.currentTarget;
                  setAtBottom(
                    element.scrollHeight - element.scrollTop - element.clientHeight <= 4,
                  );
                }}
                onPointerEnter={() => {
                  pointerInside = true;
                }}
                onPointerLeave={() => {
                  pointerInside = false;
                  followBottom();
                }}
              >
                <For each={turnTools().calls}>
                  {(call) => {
                    const row = (
                      <div class="stats-tool-row">
                        <span class={`stats-status is-${call.status}`} />
                        <span class="stats-tool-name">{call.name}</span>
                        <Show when={call.detail}>
                          <span class="stats-tool-detail">{call.detail}</span>
                        </Show>
                        <span class="stats-spacer" />
                        <span
                          class="stats-tool-duration"
                          classList={{
                            "is-error": call.status === "error",
                            "is-live": call.status === "running",
                          }}
                        >
                          {call.durationMs !== undefined
                            ? formatDuration(call.durationMs)
                            : call.startedAt !== undefined
                              ? formatDuration(toolDuration(call))
                              : t("tool.running")}
                        </span>
                      </div>
                    );
                    return call.full !== undefined ? (
                      <ctx.ui.Tooltip value={<div class="stats-tool-full">{call.full}</div>}>
                        {row}
                      </ctx.ui.Tooltip>
                    ) : (
                      row
                    );
                  }}
                </For>
              </div>
              <Show when={!atBottom()}>
                <button
                  type="button"
                  class="stats-tool-bottom"
                  title={t("stats.toolsBottom")}
                  aria-label={t("stats.toolsBottom")}
                  onClick={() => {
                    setAtBottom(true);
                    const element = toolList;
                    if (element) element.scrollTop = element.scrollHeight;
                  }}
                >
                  <Icon path={CHEVRON_DOWN} size={12} />
                </button>
              </Show>
            </div>
          </Show>
        </section>

        <section class="stats-card">
          <div class="stats-card-head">
            <h3>{t("stats.session")}</h3>
          </div>

          <div class="stats-stat-grid">
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.turns")}</div>
              <div class="stats-stat-value">{sessionMetrics().turns}</div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.steps")}</div>
              <div class="stats-stat-value">{sessionMetrics().steps}</div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.avgResponse")}</div>
              <div class="stats-stat-value">{formatDuration(sessionMetrics().averageStepMs)}</div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.avgTurn")}</div>
              <div class="stats-stat-value">{formatDuration(sessionMetrics().averageTurnMs)}</div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.avgRate")}</div>
              <div class="stats-stat-value">
                {formatRate(averageRate(), locale)}{" "}
                <small>{t("stats.rate")}</small>
              </div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.tokens")}</div>
              <div class="stats-stat-value">
                {formatTokens(totalTokens(sessionMetrics().tokens), locale)}
              </div>
            </div>
            <div class="stats-stat">
              <div class="stats-stat-key">{t("stats.cost")}</div>
              <div class="stats-stat-value">
                {currency().format(sessionMetrics().cost)} <small>USD</small>
              </div>
            </div>
          </div>
        </section>

        <section class="stats-card">

          <div class="stats-card-head">
            <h3>{t("stats.contextCard")}</h3>
            <span class="stats-spacer" />
            <Show when={contextLast()}>
              <span class="stats-context-last">
                {formatTokens(contextLast()!.value, locale)}
              </span>
            </Show>
            <Show when={contextAccumulated() > 0}>
              <span class="stats-context-total" title={t("stats.contextAccumulatedHint")}>
                {t("stats.contextAccumulated", formatTokens(contextAccumulated(), locale))}
              </span>
            </Show>
            <div class="stats-token-view" role="group" aria-label={t("stats.contextWindowSize")}>
              <For each={CONTEXT_WINDOW_SIZES}>
                {(size) => (
                  <button
                    type="button"
                    classList={{ "is-active": settings.contextWindow() === size }}
                    onClick={() => settings.setContextWindow(size)}
                    title={t("stats.contextWindowSizeOption", size)}
                  >
                    {size}
                  </button>
                )}
              </For>
            </div>
          </div>

          <ContextChart
            samples={contextSeries()}
            checkpoints={contextMarks()}
            windowSize={settings.contextWindow()}
          />

          <Show when={tokenParts().hasRequest}>
            <div class="stats-context">
              <div class="stats-context-head">
                <b>{formatTokens(tokenParts().total, locale)}</b>
                <Show when={contextLimit() !== undefined}>
                  <span class="stats-context-sep">/</span>
                  <span>{formatTokens(contextLimit() ?? 0, locale)}</span>
                  <span class="stats-spacer" />
                  <b
                    classList={{
                      "is-warn": (contextUsage() ?? 0) >= 60 && (contextUsage() ?? 0) < 85,
                      "is-danger": (contextUsage() ?? 0) >= 85,
                    }}
                  >
                    {formatPercent(contextUsage(), locale, 1)}
                  </b>
                </Show>
              </div>
              <div
                class="stats-context-bar"
                role="img"
                aria-label={
                  contextLimit() !== undefined
                    ? t("stats.contextUsage", formatPercent(contextUsage(), locale, 1))
                    : t("stats.contextComposition")
                }
              >
                <span
                  class="stats-context-used"
                  style={{
                    width: `${contextLimit() !== undefined ? Math.min(100, contextUsage() ?? 0) : 100}%`,
                  }}
                >
                  <For each={contextSources().entries}>
                    {(entry) => (
                      <span
                        class="stats-context-seg"
                        title={`${t(entry.labelKey)}: ${formatTokens(entry.value, locale)} · ${formatPercent(entry.share, locale)}`}
                        style={{ width: `${entry.share}%`, background: entry.color }}
                      />
                    )}
                  </For>
                </span>
                <Show when={compactionAt() !== undefined}>
                  <span
                    class="stats-context-marker"
                    title={t(
                      "stats.compactionAt",
                      formatPercent((compactionAt() ?? 0) * 100, locale, 0),
                    )}
                    style={{ left: `${(compactionAt() ?? 0) * 100}%` }}
                  />
                </Show>
              </div>
              <Show when={compactionAt() !== undefined}>
                <div class="stats-context-scale">
                  <span
                    class="stats-context-marker-label"
                    title={t(
                      "stats.compactionAt",
                      formatPercent((compactionAt() ?? 0) * 100, locale, 0),
                    )}
                    style={{
                      left: `${Math.min(90, Math.max(10, (compactionAt() ?? 0) * 100))}%`,
                    }}
                  >
                    {t("stats.compactionPoint")}
                  </span>
                </div>
              </Show>
              <div class="stats-legend">
                <For each={contextSources().entries}>
                  {(entry) => (
                    <span class="stats-legend-item">
                      <span class="stats-legend-swatch" style={{ background: entry.color }} />
                      {t(entry.labelKey)} <b>{formatTokens(entry.value, locale)}</b>{" "}
                      <span class="stats-legend-share">{formatPercent(entry.share, locale)}</span>
                    </span>
                  )}
                </For>
              </div>

              <Show
                when={capture()}
                fallback={
                  <div class="stats-note">
                    <Icon path={INFO} size={10} />
                    <span>{t("stats.contextNoSystem")}</span>
                  </div>
                }
              >
                <button
                  type="button"
                  class="stats-prompt-line"
                  onClick={() => {
                    ctx.layout.open(`${ctx.id}:${promptTabID}`, session);
                  }}
                >
                  {t("stats.promptLine", formatTokens(systemPromptTokens(), locale))}
                </button>
              </Show>
            </div>
          </Show>
        </section>

        <CostChart
          active={enabled() && !observability.hidden() && panel.visible()}
        />

        <div class="stats-note">
          <Icon path={INFO} size={11} />
          <span>{t("stats.note")}</span>
        </div>
      </Show>
      </Show>
        </div>
        <ScrollNav nav={nav} topLabel={t("scroll.top")} bottomLabel={t("scroll.bottom")} />
      </div>
    </div>
  );
}
