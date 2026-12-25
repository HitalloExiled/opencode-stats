// Ambient types shared by the stats GUI scripts (gui/*.ts).
//
// The gui modules are IIFE CommonJS scripts (the desktop loader reads the
// esbuild bundle, gui/dist/init.js), so they have no `import`/`export` and the
// shared types must be ambient globals, not a module. This file declares the
// data shapes the window computes, the RPC contract (mirrored from
// src/gui/contract.ts, the server's source of truth) and the export surface of
// every local module, so each local `require("./x")` can be cast to a real
// interface instead of falling into the host's `require(id: string): any`
// catch-all (note #483). The host's own ambient types (WindowContext, View,
// PanelProps, the services, task, console) come from
// node_modules/@opencode/plugin/gui-experimental/opencode.d.ts and are reused
// here, never redeclared.
//
// The shapes mirror the typed originals (src/history.ts, src/metrics.ts,
// src/cost.ts, src/live-rate.ts) that gui/pure.js bundles; the message model is
// the structural subset the window actually reads from `Server.Resource`.

/* ------------------------------------------------------------------ */
/* RPC contract (mirror src/gui/contract.ts)                          */
/* ------------------------------------------------------------------ */

type PromptGroup = "fixed" | "added" | "dynamic";

type PromptSource = "base" | "core" | "instructions" | "api" | "plugin";

type PromptPart = {
    order: number;
    key: string;
    label: string;
    labelKey?: string | undefined;
    detail?: string | undefined;
    group: PromptGroup;
    source: PromptSource;
    text: string;
    bytes: number;
};

type PromptModel = {
    providerID: string;
    id: string;
    variant?: string | undefined;
};

type PromptCapture = {
    sessionID: string;
    capturedAt: number;
    agent: string;
    model: PromptModel;
    parts: readonly PromptPart[];
    totalBytes: number;
    toolBytes: number;
    hash: string;
    requestCount: number;
};

type PromptResult =
    | { status: "missing" }
    | { status: "unchanged"; hash: string; capturedAt: number; requestCount: number }
    | { status: "capture"; capture: PromptCapture };

type ServerBlock = {
    pid: number;
    hostname?: string | undefined;
    appVersion: string;
    dbPath?: string | undefined;
};

type ObservabilityStatus = {
    enabled: boolean;
    since: number;
    sessions: number;
    bytes: number;
    pending: number;
    captured: number;
    coalesced: number;
    batches: number;
    maxLagMs: number;
    lastProcessMs: number;
    maxProcessMs: number;
    server?: ServerBlock | undefined;
};

type GatewayPoint = { at: number; spend: number };

type GatewayInfo = {
    spend?: number | undefined;
    limit?: number | null | undefined;
    series?: readonly GatewayPoint[] | undefined;
};

type GatewayProvider = { providerID: string; spend: number; limit: number | null };

type GatewayView = {
    providers: readonly GatewayProvider[];
    providerID?: string | undefined;
    info?: GatewayInfo | undefined;
};

/** The `{server, directory}` scope an RPC call may override with. */
type RpcScope = { server?: string | null; directory?: string | null };

/* ------------------------------------------------------------------ */
/* Transcript model (structural subset the window reads)              */
/* ------------------------------------------------------------------ */

type TokenUsage = {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
};

type ModelRef = { providerID: string; id: string; variant?: string | undefined };

type MessageTime = {
    created: number;
    completed?: number | undefined;
    streamed?: number | undefined;
};

type MessagePart = { type: string; text?: string | undefined };

/** One session message as `Server.Resource` delivers it. */
type StatsMessage = {
    id: string;
    type: string;
    status?: string | undefined;
    reason?: string | undefined;
    time: MessageTime;
    content: MessagePart[];
    tokens?: TokenUsage | undefined;
};

/* ------------------------------------------------------------------ */
/* Pure data shapes (mirror src/history.ts)                           */
/* ------------------------------------------------------------------ */

type RateSample = {
    t: number;
    value: number;
    kind: "live" | "step";
    stepID?: string | undefined;
};

type SeriesSample = { t: number; value: number };

type NormalizedPoint<T extends SeriesSample = RateSample> = { x: number; y: number; sample: T };

type ContextSample = { t: number; value: number; messageID: string };

type CompactionReason = "auto" | "manual";

type CompactionCheckpoint = {
    id: string;
    t: number;
    reason: CompactionReason;
    before?: number | undefined;
    after?: number | undefined;
};

type RingBuffer = {
    push(sample: RateSample): void;
    clear(): void;
    values(): RateSample[];
    readonly size: number;
    readonly capacity: number;
};

/* ------------------------------------------------------------------ */
/* Metrics shapes (mirror src/metrics.ts)                             */
/* ------------------------------------------------------------------ */

type ToolStatus = "ok" | "error" | "running";

type ToolCall = {
    id: string;
    name: string;
    status: ToolStatus;
    durationMs?: number | undefined;
    startedAt?: number | undefined;
    detail?: string | undefined;
    full?: string | undefined;
};

type StepMetrics = {
    message: StatsMessage;
    durationMs?: number | undefined;
    streamMs?: number | undefined;
    rate?: number | undefined;
    outputTokens: number;
    reasoningTokens: number;
    reasoningTextTokens: number;
    toolTokens: number;
    reasoningMs: number;
    firstTokenMs?: number | undefined;
    toolCalls: ToolCall[];
};

type Turn = {
    prompt?: StatsMessage | undefined;
    messages: StatsMessage[];
    assistants: StatsMessage[];
    closed: boolean;
};

type TurnMetrics = {
    promptID?: string | undefined;
    promptAt?: number | undefined;
    steps: StepMetrics[];
    durationMs?: number | undefined;
    rate?: number | undefined;
    outputTokens: number;
    reasoningTokens: number;
    reasoningTextTokens: number;
    reasoningMs: number;
    firstTokenMs?: number | undefined;
    toolCalls: ToolCall[];
    running: boolean;
    model?: ModelRef | undefined;
    agent?: string | undefined;
};

type RequestUsage = {
    tokens: TokenUsage;
    toolTokens: number;
    reasoningTextTokens: number;
    model: ModelRef;
};

type SessionMetrics = {
    turns: number;
    steps: number;
    messages: number;
    tokens: TokenUsage;
    toolTokens: number;
    reasoningTextTokens: number;
    lastRequest?: RequestUsage | undefined;
    cost: number;
    firstAt?: number | undefined;
    lastAt?: number | undefined;
    averageStepMs?: number | undefined;
    averageTurnMs?: number | undefined;
    rate?: number | undefined;
    maxRate?: number | undefined;
    reasoningMs: number;
};

/* ------------------------------------------------------------------ */
/* Cost shapes (mirror src/cost.ts)                                   */
/* ------------------------------------------------------------------ */

type CostPoint = { t: number; value: number };

type GatewayCycle = { spent: number; limit: number | undefined };

type CostTick = { t: number; current: boolean; hit: boolean };

type CostCheckpoint = { x: number; label: string; current: boolean; hit: boolean };

type PlotPoint = { x: number; y: number };

/* ------------------------------------------------------------------ */
/* Live rate tracker (mirror src/live-rate.ts, bundled 3-arg update)  */
/* ------------------------------------------------------------------ */

declare class LiveRateTracker {
    update(last: StatsMessage, now: number, extraChars?: number): number;
    reset(): void;
}

/* ------------------------------------------------------------------ */
/* The `./pure` bundle's export surface                               */
/* ------------------------------------------------------------------ */

interface PureHistoryExports {
    CONTEXT_WINDOW_DEFAULT: number;
    CONTEXT_WINDOW_SIZES: readonly number[];
    IDLE_GAP_MS: number;
    WINDOW_FULL_EDGE_MS: number;
    accumulatedTokens(samples: readonly ContextSample[]): number;
    areaPath(points: readonly NormalizedPoint<SeriesSample>[], width: number, height: number): string;
    averageValue(samples: readonly SeriesSample[]): number | undefined;
    chartScale(max: number): number;
    checkpointIndex(checkpoint: CompactionCheckpoint, windowed: readonly ContextSample[]): number;
    compactionCheckpoints(messages: readonly StatsMessage[], samples?: readonly ContextSample[]): CompactionCheckpoint[];
    contextSamples(messages: readonly StatsMessage[]): ContextSample[];
    createRingBuffer(capacity?: number): RingBuffer;
    fillIdleGaps(samples: readonly RateSample[], gapMs?: number): RateSample[];
    isWindowFull(samples: readonly SeriesSample[], t0: number, t1: number, edgeMs?: number): boolean;
    lastValue(samples: readonly SeriesSample[]): number | undefined;
    linePath(points: readonly NormalizedPoint<SeriesSample>[], width: number, height: number): string;
    maxValue(samples: readonly SeriesSample[]): number | undefined;
    niceScale(max: number, floor?: number): number;
    normalizeByIndex<T extends SeriesSample>(samples: readonly T[], scaleMax: number): NormalizedPoint<T>[];
    normalizeSeries<T extends SeriesSample>(samples: readonly T[], t0: number, t1: number, scaleMax: number): NormalizedPoint<T>[];
    promptTokens(message: StatsMessage): number;
    requestWindow(samples: readonly ContextSample[], count?: number): ContextSample[];
    requestWindowCheckpoints(checkpoints: readonly CompactionCheckpoint[], windowed: readonly ContextSample[]): CompactionCheckpoint[];
    stepPointIndices(points: readonly NormalizedPoint[]): number[];
    stepSamples(messages: readonly StatsMessage[]): RateSample[];
    tokenScale(max: number): number;
}

interface PureMetricsExports {
    addTokens(target: TokenUsage, source: TokenUsage | undefined): TokenUsage;
    analyzeSession(messages: readonly StatsMessage[]): SessionMetrics;
    analyzeTurn(turn: Turn, now: number, running: boolean): TurnMetrics;
    findTurns(messages: readonly StatsMessage[]): Turn[];
    intervalLiveRate(chars: number, now: number, prevChars: number, prevNow: number): number | undefined;
    isAssistant(message: StatsMessage): boolean;
    isToolWaiting(message: StatsMessage): boolean;
    lastAssistantTurn(turns: readonly Turn[]): Turn | undefined;
    mergeMessages(full: readonly StatsMessage[], loaded: readonly StatsMessage[]): StatsMessage[];
    mergeTimeline(full: readonly StatsMessage[], loaded: readonly StatsMessage[]): StatsMessage[];
    messageChars(message: StatsMessage): number;
    reuseToolCalls(previous: readonly ToolCall[], next: readonly ToolCall[]): ToolCall[];
    stepMetrics(message: StatsMessage): StepMetrics;
    totalTokens(tokens: TokenUsage): number;
}

interface PureCostExports {
    COST_AXIS_MAX_DAYS: number;
    COST_FUTURE_DAYS: number;
    COST_PROJECTION_MAX_DAYS: number;
    COST_RATE_MIN_DAYS: number;
    COST_RATE_WINDOW_MS: number;
    COST_TICK_DAYS: number;
    averageDailyCost(total: number, days: number): number;
    axisEnd(current: number, limit: number | undefined, average: number, now: number): number;
    costAxisDigits(scale: number): number;
    costScale(max: number): number;
    fitCheckpoints(list: readonly CostCheckpoint[], minGap?: number): CostCheckpoint[];
    forecastTicks(now: number, end: number, hit?: number, stepDays?: number): CostTick[];
    gatewayCycle(spend: number | undefined, budget: number | null | undefined): GatewayCycle | undefined;
    limitCrossing(current: number, limit: number | undefined, perDay: number, now: number, maxDays?: number): number | undefined;
    monotoneCurve(points: readonly PlotPoint[]): string;
    percentOf(value: number, limit: number | undefined): number;
    percentScale(max: number): { max: number; ticks: number[] };
    projectionSeries(from: CostPoint, perDay: number, until: number): CostPoint[];
    rateWindow(points: readonly CostPoint[], now: number, windowMs?: number): { first: CostPoint; last: CostPoint } | undefined;
    sampledDailyCost(first: CostPoint, last: CostPoint): number;
}

interface PureExports {
    cost: PureCostExports;
    history: PureHistoryExports;
    liveRate: { LiveRateTracker: typeof LiveRateTracker };
    metrics: PureMetricsExports;
}

/* ------------------------------------------------------------------ */
/* `./rpc`                                                            */
/* ------------------------------------------------------------------ */

interface RpcClient {
    call(method: string, input: unknown, scope?: RpcScope): Promise<unknown>;
    systemPrompt(input: { sessionID: string; ifNoneMatch?: string | undefined }, scope?: RpcScope): Promise<PromptResult>;
    observability(input: Record<string, never>, scope?: RpcScope): Promise<ObservabilityStatus>;
    setObservability(input: { enabled: boolean }, scope?: RpcScope): Promise<ObservabilityStatus>;
    gateway(input: { providerID?: string | undefined }, scope?: RpcScope): Promise<GatewayView>;
}

interface ObservabilityHandle {
    refresh(scope?: RpcScope): Promise<void>;
    setEnabled(scope: RpcScope | null | undefined, enabled: boolean): Promise<ObservabilityStatus | null>;
    enabled(): boolean;
    busy(): boolean;
    status(): ObservabilityStatus | null;
}

interface RpcExports {
    RPC_ID: string;
    createRpc(Server: ServerService, getServer: () => string | null | undefined, getDirectory: () => string | null | undefined): RpcClient;
    createObservability(api: RpcClient, sig: { Fire(): void }): ObservabilityHandle;
    rpcErrorMessage(e: unknown): string;
}

/* ------------------------------------------------------------------ */
/* `./settings`                                                       */
/* ------------------------------------------------------------------ */

type ViewSettings = { range: string; contextWindow: number };
type CostSettings = { selected: string | null };

interface SettingsHandle {
    sig: ScriptSignal<[]>;
    range(): string;
    setRange(next: string): void;
    contextWindow(): number;
    setContextWindow(size: number): void;
    selected(): string | null;
    select(providerID: string): void;
    version(): string;
}

interface SettingsExports {
    RANGES: readonly string[];
    createSettings(ctx: WindowContext): SettingsHandle;
}

/* ------------------------------------------------------------------ */
/* `./format`                                                         */
/* ------------------------------------------------------------------ */

interface Formatter {
    isPt(): boolean;
    formatNumber(value: number): string;
    formatRate(value: number | undefined, digits?: number): string;
    formatTokens(value: number): string;
    formatBytes(value: number): string;
    formatPercent(value: number | undefined, digits?: number): string;
    formatDuration(ms: number | undefined): string;
    formatClock(epoch: number): string;
    formatCost(value: number | undefined, digits?: number): string;
    formatCostAxis(value: number, scale: number): string;
    formatCostDate(t: number, withYear?: boolean): string;
}

interface FormatExports {
    createFormat(I18n: I18nService): Formatter;
}

/* ------------------------------------------------------------------ */
/* `./live-store`                                                     */
/* ------------------------------------------------------------------ */

type LiveState = {
    buffer: RingBuffer;
    tracker: LiveRateTracker;
    finalizedStep: string | undefined;
    turnKey: string | undefined;
    reasoning: Map<string, number>;
};

type LiveSampleInput = {
    running: boolean;
    turn: Turn | undefined;
    now: number;
};

type LiveSampleResult = { sample: RateSample | undefined; turnChanged: boolean };

interface LiveStoreHandle {
    track(sessionId: string, serverId: string | null | undefined): void;
    stateFor(sessionId: string): LiveState;
    samplesFor(sessionId: string): RateSample[];
    latestSample(sessionId: string): RateSample | undefined;
    push(sessionId: string, sample: RateSample): void;
    reset(sessionId: string): void;
    sampleLiveState(state: LiveState, input: LiveSampleInput): LiveSampleResult;
    sig: ScriptSignal<[]>;
}

interface LiveStoreExports {
    SAMPLE_SECONDS: number;
    SAMPLE_CAPACITY: number;
    createLiveStore(bundle: { Sessions: SessionsService; Server: ServerService; obs: ObservabilityHandle; sig: ScriptSignal<[]> }): LiveStoreHandle;
    messagePath(sessionId: string): string;
    sampleLiveState(state: LiveState, input: LiveSampleInput): LiveSampleResult;
}

/* ------------------------------------------------------------------ */
/* `./charts`                                                         */
/* ------------------------------------------------------------------ */

type ChartPalette = ReturnType<ChartsExports["palette"]>;

interface GaugeArgs {
    value?: number | undefined;
    average?: number | undefined;
    max: number;
    unit: string;
    aria?: string | undefined;
    fmt: Formatter;
    dark: boolean;
    w?: number | undefined;
    h?: number | undefined;
}

interface RateArgs {
    sessionSamples: RateSample[];
    liveSamples: RateSample[];
    live: boolean;
    range: string;
    width: number;
    now: number;
    fmt: Formatter;
    labels: { avg: string };
    dark: boolean;
}

interface CostModel {
    at: number;
    providers: readonly GatewayProvider[];
    id: string | null;
    info: GatewayInfo | null;
    cycle: GatewayCycle | undefined;
    gatewayBlocked: boolean;
    seriesPoints: CostPoint[];
    current: number;
    readings: number;
    rateSpan: { first: CostPoint; last: CostPoint } | undefined;
    average: number;
    hasRate: boolean;
    limit: number | undefined;
    crossing: number | undefined;
    budget: number | undefined;
    startAt: number;
    projectionEnd: number;
    projected: CostPoint[];
    crossingVisible: boolean;
    crossed: boolean;
    domain: { t0: number; t1: number };
    yAxis: { percent: boolean; max: number; ticks: number[]; at: (value: number) => number };
}

interface ChartsExports {
    CTX_MIN_WIDTH: number;
    COST_MIN_WIDTH: number;
    RATE_MIN_WIDTH: number;
    WINDOW_MINUTES: Record<string, number>;
    buildCostModel(loaded: { at?: number | undefined; providers?: readonly GatewayProvider[] | undefined; providerID?: string | undefined; info?: GatewayInfo | undefined } | null, selected: string | null, now: number): CostModel;
    chartCanvas(Images: ImagesService, svg: string, w: number, h: number, fallback: UiNode | null, dark: boolean): UiNode | null;
    chartImage(Images: ImagesService, svg: string, w: number, h: number, fallback: UiNode | null): UiNode | null;
    costBlends(dark: boolean): { forecast: string; endDot: string };
    costSvg(model: CostModel, width: number, fmt: Formatter, labels: { costLimit: string }, dark: boolean): string;
    contextBarSvg(args: { entries: { color: string; share: number }[]; usedPct: number; compactionAt: number | undefined; width: number; labels: { compactionPoint: string }; dark: boolean }): string;
    contextCanvas(svg: string, w: number, h: number, dark: boolean): UiNode;
    contextSvg(args: { samples: ContextSample[]; checkpoints: CompactionCheckpoint[]; windowSize: number; width: number; fmt: Formatter; labels: { noSamples: string; firstRequest: string; lastRequest: string }; dark: boolean; scaleMax: number }): string;
    gaugeModel(args: { value?: number | undefined; average?: number | undefined; max: number }): { ratio: number; avgRatio: number | undefined; point: (ratioValue: number) => { x: number; y: number }; dot: { x: number; y: number } | undefined };
    gaugeRaster(buf: Uint8Array, w: number, h: number, m: ReturnType<ChartsExports["gaugeModel"]>, dark: boolean): void;
    gaugeSvg(args: { value?: number | undefined; average?: number | undefined; max: number; unit: string; aria?: string | undefined; fmt: Formatter; dark: boolean }): string;
    gaugeSurfaceNode(Images: ImagesService, args: GaugeArgs): UiNode | null;
    hasPointInView(lastPositiveT: number | undefined, liveSamples: RateSample[], t0: number, now: number): boolean;
    lastPositiveTime(sessionSamples: RateSample[], liveSamples: RateSample[]): number | undefined;
    mix(a: string, b: string, pct: number): string;
    palette(dark: boolean): ChartPalette;
    rateModel(args: { sessionSamples: RateSample[]; liveSamples: RateSample[]; live: boolean; range: string; width: number; now: number }): { w: number; pw: number; points: NormalizedPoint<RateSample>[]; stepPoints: NormalizedPoint<RateSample>[]; windowFull: boolean; averageY: number | undefined; average: number | undefined; scaleMax: number; t0: number; live: boolean; lastPoint: NormalizedPoint<RateSample> | undefined };
    rateRaster(buf: Uint8Array, w: number, h: number, g: ReturnType<ChartsExports["rateModel"]>, dark: boolean): void;
    rateSvg(args: RateArgs): string;
    rateSurfaceNode(Images: ImagesService, args: RateArgs): UiNode | null;
    slideRate(now: number): boolean;
    svgToShapes(svg: string, dark: boolean): CanvasShape[];
}

/** One `ui.canvas` shape (probe-confirmed kinds on desktop 2.6.7, note #471). */
type CanvasShape =
    | { kind: "path"; d: string; stroke?: string; strokeWidth?: number; fill?: string; dash?: number[]; opacity?: number; cap?: string }
    | { kind: "circle"; center: [number, number]; radius: number; stroke?: string; strokeWidth?: number; fill?: string; dash?: number[]; opacity?: number; cap?: string };

/** `ui.canvas` props (contract 1.22 runtime feature; not in the 1.21 ambient d.ts). */
type CanvasProps = { w: number; h: number; viewBox: [number, number]; shapes: CanvasShape[] };

/* ------------------------------------------------------------------ */
/* `./stats-body` and `./prompt-view`                                 */
/* ------------------------------------------------------------------ */

interface StatsBodyExports {
    createStatsBody(bundle: {
        ctx: WindowContext;
        liveStore: LiveStoreHandle;
        settings: SettingsHandle;
        obs: ObservabilityHandle;
        rpc: RpcClient;
        fmt: Formatter;
        redraw: ScriptSignal<[]>;
    }): { render(view: View, props: PanelProps): UiNode | null };
}

interface PromptViewExports {
    createPromptView(bundle: {
        ctx: WindowContext;
        obs: ObservabilityHandle;
        rpc: RpcClient;
        fmt: Formatter;
        redraw: ScriptSignal<[]>;
    }): { render(view: View, props: PanelProps): UiNode | null };
}