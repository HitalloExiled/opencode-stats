var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

// ../../../../../../../tmp/opencode/stats-pure-entry.js
var stats_pure_entry_exports = {};
__export(stats_pure_entry_exports, {
  cost: () => cost_exports,
  history: () => history_exports,
  liveRate: () => live_rate_exports,
  metrics: () => metrics_exports
});
module.exports = __toCommonJS(stats_pure_entry_exports);

// src/metrics.ts
var metrics_exports = {};
__export(metrics_exports, {
  addTokens: () => addTokens,
  analyzeSession: () => analyzeSession,
  analyzeTurn: () => analyzeTurn,
  canonicalRate: () => canonicalRate,
  emptyTokens: () => emptyTokens,
  findTurns: () => findTurns,
  intervalLiveRate: () => intervalLiveRate,
  isAssistant: () => isAssistant,
  isToolWaiting: () => isToolWaiting,
  lastAssistantTurn: () => lastAssistantTurn,
  mergeMessages: () => mergeMessages,
  mergeTimeline: () => mergeTimeline,
  messageChars: () => messageChars,
  modelKey: () => modelKey,
  reuseToolCalls: () => reuseToolCalls,
  stepMetrics: () => stepMetrics,
  toolCallFromPart: () => toolCallFromPart,
  toolResultTokens: () => toolResultTokens,
  totalTokens: () => totalTokens
});
var emptyTokens = () => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 }
});
function addTokens(target, source) {
  if (!source) return target;
  target.input += source.input;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.cache.read += source.cache.read;
  target.cache.write += source.cache.write;
  return target;
}
function totalTokens(tokens) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}
function isAssistant(message) {
  return message.type === "assistant";
}
var isPrompt = (message) => message.type === "user" || message.type === "synthetic";
var toolStatus = (part) => {
  if (part.state.status === "completed") return "ok";
  if (part.state.status === "error") return "error";
  return "running";
};
var toolStart = (part) => part.time.ran ?? part.time.created;
var DETAIL_KEYS = [
  "description",
  "command",
  "code",
  "filePath",
  "path",
  "pattern",
  "query",
  "url",
  "prompt",
  "name"
];
var FULL_MAX = 2e3;
function toolArgument(part) {
  if (part.state.status === "streaming") return {};
  const input = part.state.input;
  for (const key of DETAIL_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      const raw = value.trim();
      const flat = raw.replace(/\s+/g, " ").trim();
      return {
        detail: flat,
        full: raw.length > FULL_MAX ? `${raw.slice(0, FULL_MAX - 1)}\u2026` : raw
      };
    }
  }
  return {};
}
function toolResultTokens(part) {
  const state = part.state;
  if (state.status !== "completed" && state.status !== "error") return 0;
  const content = state.content;
  if (!content) return 0;
  let chars = 0;
  for (const item of content) {
    if (item.type === "text") chars += item.text.length;
  }
  return Math.ceil(chars / 4);
}
function toolCallFromPart(part) {
  const status = toolStatus(part);
  const startedAt = toolStart(part);
  const { detail, full } = toolArgument(part);
  return {
    id: part.id,
    name: part.name,
    status,
    ...part.time.completed !== void 0 ? { durationMs: Math.max(0, part.time.completed - startedAt) } : {},
    ...status === "running" ? { startedAt } : {},
    ...detail ? { detail } : {},
    ...full ? { full } : {}
  };
}
function sameToolCall(a, b) {
  return a.id === b.id && a.name === b.name && a.status === b.status && a.durationMs === b.durationMs && a.startedAt === b.startedAt && a.detail === b.detail && a.full === b.full;
}
function reuseToolCalls(previous, next) {
  const before = /* @__PURE__ */ new Map();
  for (const call of previous) before.set(call.id, call);
  return next.map((call) => {
    const same = before.get(call.id);
    return same !== void 0 && sameToolCall(same, call) ? same : call;
  });
}
function stepMetrics(message) {
  const tokens = message.tokens;
  const output = (tokens?.output ?? 0) + (tokens?.reasoning ?? 0);
  const reasoning = tokens?.reasoning ?? 0;
  const completed = message.time.completed;
  const streamed = message.time.streamed;
  const durationMs = completed !== void 0 ? Math.max(0, completed - message.time.created) : void 0;
  const streamMs = streamed !== void 0 ? Math.max(0, streamed - message.time.created) : void 0;
  const rate = streamMs !== void 0 && streamMs > 0 && output > 0 ? output / (streamMs / 1e3) : void 0;
  let reasoningMs = 0;
  let reasoningChars = 0;
  let firstTokenMs;
  const toolCalls = [];
  let toolTokens = 0;
  for (const part of message.content) {
    if (part.type === "reasoning") {
      reasoningChars += part.text.length;
      const started = part.time?.created;
      const ended = part.time?.completed;
      if (started !== void 0 && ended !== void 0) reasoningMs += Math.max(0, ended - started);
      if (started !== void 0) {
        const delta = Math.max(0, started - message.time.created);
        firstTokenMs = firstTokenMs === void 0 ? delta : Math.min(firstTokenMs, delta);
      }
      continue;
    }
    if (part.type === "tool") {
      toolCalls.push(toolCallFromPart(part));
      toolTokens += toolResultTokens(part);
      const delta = Math.max(0, part.time.created - message.time.created);
      firstTokenMs = firstTokenMs === void 0 ? delta : Math.min(firstTokenMs, delta);
    }
  }
  return {
    message,
    ...durationMs !== void 0 ? { durationMs } : {},
    ...streamMs !== void 0 ? { streamMs } : {},
    ...rate !== void 0 ? { rate } : {},
    outputTokens: output,
    reasoningTokens: reasoning,
    reasoningTextTokens: Math.ceil(reasoningChars / 4),
    toolTokens,
    reasoningMs,
    ...firstTokenMs !== void 0 ? { firstTokenMs } : {},
    toolCalls
  };
}
function findTurns(messages) {
  const turns = [];
  let current;
  const flush = () => {
    if (!current) return;
    turns.push(current);
    current = void 0;
  };
  for (const message of messages) {
    if (isPrompt(message)) {
      flush();
      current = { prompt: message, messages: [message], assistants: [], closed: false };
      continue;
    }
    if (message.type === "idle") {
      if (!current) continue;
      current.messages.push(message);
      current.closed = true;
      flush();
      continue;
    }
    if (!current) current = { messages: [], assistants: [], closed: false };
    current.messages.push(message);
    if (isAssistant(message)) current.assistants.push(message);
  }
  flush();
  return turns;
}
function messageChars(message) {
  let chars = 0;
  for (const part of message.content) {
    if (part.type === "text") {
      chars += part.text.length;
      continue;
    }
    if (part.type === "reasoning") {
      chars += part.text.length;
      continue;
    }
    if (part.type === "tool") {
      if (part.state.status === "streaming") chars += part.state.input.length;
      else chars += JSON.stringify(part.state.input ?? {}).length;
    }
  }
  return chars;
}
function isToolWaiting(message) {
  const last = message.content[message.content.length - 1];
  return last?.type === "tool" && last.state.status === "running";
}
function intervalLiveRate(chars, now, prevChars, prevNow) {
  const deltaChars = chars - prevChars;
  const deltaMs = now - prevNow;
  if (deltaChars <= 0 || deltaMs <= 0) return void 0;
  return deltaChars / 4 / (deltaMs / 1e3);
}
function canonicalRate(steps) {
  if (steps.length === 0) return void 0;
  const durations = steps.flatMap(
    (step) => step.time.streamed === void 0 ? [] : [Math.max(0, step.time.streamed - step.time.created)]
  );
  if (durations.length !== steps.length) return void 0;
  const output = steps.reduce(
    (sum, step) => sum + (step.tokens?.output ?? 0) + (step.tokens?.reasoning ?? 0),
    0
  );
  const total = durations.reduce((sum, value) => sum + value, 0);
  if (output <= 0 || total <= 0) return void 0;
  return output / (total / 1e3);
}
function analyzeTurn(turn, now, running) {
  const steps = turn.assistants.map(stepMetrics);
  const last = steps[steps.length - 1];
  const first = steps[0];
  const promptAt = turn.prompt?.time.created;
  let durationMs;
  if (promptAt !== void 0) {
    if (last?.message.time.completed !== void 0) {
      durationMs = Math.max(0, last.message.time.completed - promptAt);
    } else if (running) {
      durationMs = Math.max(0, now - promptAt);
    }
  }
  const rate = canonicalRate(turn.assistants);
  return {
    ...turn.prompt ? { promptID: turn.prompt.id, promptAt } : {},
    steps,
    ...durationMs !== void 0 ? { durationMs } : {},
    ...rate !== void 0 ? { rate } : {},
    outputTokens: steps.reduce((sum, step) => sum + step.outputTokens, 0),
    reasoningTokens: steps.reduce((sum, step) => sum + step.reasoningTokens, 0),
    reasoningTextTokens: steps.reduce((sum, step) => sum + step.reasoningTextTokens, 0),
    reasoningMs: steps.reduce((sum, step) => sum + step.reasoningMs, 0),
    ...first?.firstTokenMs !== void 0 ? { firstTokenMs: first.firstTokenMs } : {},
    toolCalls: steps.flatMap((step) => step.toolCalls),
    running,
    ...last?.message.model ? { model: last.message.model } : {},
    ...last?.message.agent ? { agent: last.message.agent } : {}
  };
}
function messageUsage(message) {
  if (message.type === "assistant") return { tokens: message.tokens, cost: message.cost };
  if (message.type === "compaction" && message.status !== "running") {
    return { tokens: message.tokens, cost: message.cost };
  }
  return {};
}
function modelKey(model) {
  return `${model.providerID}/${model.id}#${model.variant ?? ""}`;
}
function analyzeSession(messages) {
  const turns = findTurns(messages);
  const assistants = messages.filter(isAssistant);
  const steps = assistants.map(stepMetrics);
  const tokens = emptyTokens();
  let cost = 0;
  let firstAt;
  let lastAt;
  for (const message of messages) {
    const createdAt = message.time.created;
    if (firstAt === void 0 || createdAt < firstAt) firstAt = createdAt;
    if (lastAt === void 0 || createdAt > lastAt) lastAt = createdAt;
    const usage = messageUsage(message);
    addTokens(tokens, usage.tokens);
    cost += usage.cost ?? 0;
  }
  const stepDurations = steps.flatMap(
    (step) => step.durationMs === void 0 ? [] : [step.durationMs]
  );
  const turnDurations = turns.flatMap((turn) => {
    const promptAt = turn.prompt?.time.created;
    const last = turn.assistants.at(-1);
    if (promptAt === void 0 || last?.time.completed === void 0) return [];
    return [Math.max(0, last.time.completed - promptAt)];
  });
  const ratedSteps = steps.filter(
    (step) => step.rate !== void 0 && step.streamMs !== void 0 && step.streamMs > 0
  );
  const ratedOutput = ratedSteps.reduce((sum, step) => sum + step.outputTokens, 0);
  const ratedMs = ratedSteps.reduce((sum, step) => sum + (step.streamMs ?? 0), 0);
  const rate = ratedOutput > 0 && ratedMs > 0 ? ratedOutput / (ratedMs / 1e3) : void 0;
  const maxRate = steps.length === 0 ? void 0 : steps.reduce(
    (max, step) => step.rate === void 0 ? max : max === void 0 ? step.rate : Math.max(max, step.rate),
    void 0
  );
  const tools = /* @__PURE__ */ new Map();
  const models = /* @__PURE__ */ new Map();
  let toolTokens = 0;
  let reasoningTextTokens = 0;
  let lastRequest;
  for (const step of steps) {
    toolTokens += step.toolTokens;
    reasoningTextTokens += step.reasoningTextTokens;
    if (step.message.tokens && step.message.time.completed !== void 0) {
      lastRequest = {
        tokens: step.message.tokens,
        toolTokens: step.toolTokens,
        reasoningTextTokens: step.reasoningTextTokens,
        model: step.message.model
      };
    }
    for (const call of step.toolCalls) {
      const stat2 = tools.get(call.name) ?? {
        name: call.name,
        calls: 0,
        ok: 0,
        error: 0,
        running: 0,
        totalMs: 0
      };
      stat2.calls++;
      if (call.status === "ok") stat2.ok++;
      else if (call.status === "error") stat2.error++;
      else stat2.running++;
      if (call.durationMs !== void 0) stat2.totalMs += call.durationMs;
      tools.set(call.name, stat2);
    }
    const model = step.message.model;
    const key = modelKey(model);
    const stat = models.get(key) ?? {
      providerID: String(model.providerID),
      id: String(model.id),
      ...model.variant ? { variant: String(model.variant) } : {},
      label: String(model.id),
      steps: 0,
      tokens: emptyTokens(),
      cost: 0
    };
    stat.steps++;
    addTokens(stat.tokens, step.message.tokens);
    stat.cost += step.message.cost ?? 0;
    models.set(key, stat);
  }
  const toolList = Array.from(tools.values()).map((stat) => {
    const finished = stat.ok + stat.error;
    return {
      ...stat,
      ...finished > 0 ? { averageMs: stat.totalMs / finished } : {}
    };
  }).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return {
    turns: turns.length,
    steps: assistants.length,
    messages: messages.length,
    tokens,
    toolTokens,
    ...lastRequest ? { lastRequest } : {},
    cost,
    ...firstAt !== void 0 ? { firstAt } : {},
    ...lastAt !== void 0 ? { lastAt } : {},
    ...stepDurations.length > 0 ? { averageStepMs: stepDurations.reduce((sum, value) => sum + value, 0) / stepDurations.length } : {},
    ...turnDurations.length > 0 ? { averageTurnMs: turnDurations.reduce((sum, value) => sum + value, 0) / turnDurations.length } : {},
    ...rate !== void 0 ? { rate } : {},
    ...maxRate !== void 0 ? { maxRate } : {},
    reasoningMs: steps.reduce((sum, step) => sum + step.reasoningMs, 0),
    reasoningTextTokens,
    toolCalls: steps.flatMap((step) => step.toolCalls),
    tools: toolList,
    models: Array.from(models.values()).sort((a, b) => b.steps - a.steps || a.label.localeCompare(b.label))
  };
}
function lastAssistantTurn(turns) {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn && turn.assistants.length > 0) return turn;
  }
  return void 0;
}
var byTime = (a, b) => {
  const delta = a.time.created - b.time.created;
  return delta !== 0 ? delta : a.id.localeCompare(b.id);
};
function mergeTimeline(full, loaded) {
  const byID = /* @__PURE__ */ new Map();
  for (const message of full) byID.set(message.id, message);
  for (const message of loaded) byID.set(message.id, message);
  return Array.from(byID.values()).sort(byTime);
}
function mergeMessages(full, loaded) {
  if (full.length === 0) return [...loaded];
  const byID = /* @__PURE__ */ new Map();
  let activeFrom = Number.POSITIVE_INFINITY;
  for (const message of full) {
    byID.set(message.id, message);
    if (message.time.created < activeFrom) activeFrom = message.time.created;
  }
  for (const message of loaded) {
    if (byID.has(message.id)) byID.set(message.id, message);
    else if (message.time.created >= activeFrom) byID.set(message.id, message);
  }
  return Array.from(byID.values()).sort(byTime);
}

// src/history.ts
var history_exports = {};
__export(history_exports, {
  CONTEXT_WINDOW_DEFAULT: () => CONTEXT_WINDOW_DEFAULT,
  CONTEXT_WINDOW_SIZES: () => CONTEXT_WINDOW_SIZES,
  IDLE_GAP_MS: () => IDLE_GAP_MS,
  WINDOW_FULL_EDGE_MS: () => WINDOW_FULL_EDGE_MS,
  accumulatedTokens: () => accumulatedTokens,
  areaPath: () => areaPath,
  averageValue: () => averageValue,
  chartScale: () => chartScale,
  checkpointIndex: () => checkpointIndex,
  compactionCheckpoints: () => compactionCheckpoints,
  contextSamples: () => contextSamples,
  contextTokens: () => contextTokens,
  createRingBuffer: () => createRingBuffer,
  fillIdleGaps: () => fillIdleGaps,
  isWindowFull: () => isWindowFull,
  lastValue: () => lastValue,
  linePath: () => linePath,
  maxValue: () => maxValue,
  niceScale: () => niceScale,
  normalizeByIndex: () => normalizeByIndex,
  normalizeSeries: () => normalizeSeries,
  promptTokens: () => promptTokens,
  requestWindow: () => requestWindow,
  requestWindowCheckpoints: () => requestWindowCheckpoints,
  stepPointIndices: () => stepPointIndices,
  stepSamples: () => stepSamples,
  tokenScale: () => tokenScale
});
function createRingBuffer(capacity = 300) {
  const max = Math.max(1, Math.floor(capacity));
  let samples = [];
  return {
    push(sample) {
      if (!Number.isFinite(sample.value) || !Number.isFinite(sample.t)) return;
      samples.push(sample);
      if (samples.length > max) samples = samples.slice(samples.length - max);
    },
    clear() {
      samples = [];
    },
    values() {
      return [...samples];
    },
    get size() {
      return samples.length;
    },
    get capacity() {
      return max;
    }
  };
}
function stepSamples(messages) {
  return messages.filter(isAssistant).flatMap((message) => {
    const step = stepMetrics(message);
    if (step.rate === void 0 || message.time.streamed === void 0) return [];
    return [
      {
        t: message.time.streamed,
        value: step.rate,
        kind: "step",
        stepID: String(message.id)
      }
    ];
  }).sort((a, b) => a.t - b.t);
}
function averageValue(samples) {
  const values = samples.map((sample) => sample.value).filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return void 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function maxValue(samples) {
  const values = samples.map((sample) => sample.value).filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return void 0;
  return Math.max(...values);
}
function lastValue(samples) {
  for (let index = samples.length - 1; index >= 0; index--) {
    const sample = samples[index];
    if (sample && Number.isFinite(sample.value)) return sample.value;
  }
  return void 0;
}
var WINDOW_FULL_EDGE_MS = 2e3;
function isWindowFull(samples, t0, t1, edgeMs = WINDOW_FULL_EDGE_MS) {
  if (samples.length < 3) return false;
  const first = samples[0];
  const last = samples[samples.length - 1];
  return first.t <= t0 + edgeMs && last.t >= t1 - edgeMs;
}
var IDLE_GAP_MS = 2e3;
function fillIdleGaps(samples, gapMs = IDLE_GAP_MS) {
  if (samples.length < 2) return [...samples];
  const filled = [];
  for (let index = 0; index < samples.length; index++) {
    const current = samples[index];
    if (index > 0) {
      const prev = samples[index - 1];
      if (current.t - prev.t > gapMs) {
        filled.push({ t: prev.t, value: 0, kind: "live" });
        filled.push({ t: current.t, value: 0, kind: "live" });
      }
    }
    filled.push(current);
  }
  return filled;
}
var RATE_STEPS = [10, 20, 30, 40, 60, 80, 100, 120, 160, 200, 240, 320, 400, 600, 800, 1e3];
function niceScale(max, floor = 40) {
  const target = Math.max(floor, (Number.isFinite(max) ? max : floor) * 1.15);
  const found = RATE_STEPS.find((step) => step >= target);
  if (found !== void 0) return found;
  return Math.ceil(target / 200) * 200;
}
function chartScale(max) {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : RATE_STEPS[0];
  const found = RATE_STEPS.find((step) => step >= target);
  if (found !== void 0) return found;
  return Math.ceil(target / 200) * 200;
}
function normalizeSeries(samples, t0, t1, scaleMax) {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 || scaleMax <= 0) return [];
  return samples.filter((sample) => sample.t >= t0 && sample.t <= t1 && Number.isFinite(sample.value)).sort((a, b) => a.t - b.t).map((sample) => ({
    x: Math.min(1, Math.max(0, (sample.t - t0) / (t1 - t0))),
    y: Math.min(1, Math.max(0, sample.value / scaleMax)),
    sample
  }));
}
function normalizeByIndex(samples, scaleMax) {
  if (samples.length === 0 || scaleMax <= 0) return [];
  const last = samples.length - 1;
  return samples.map((sample, index) => ({
    x: last > 0 ? index / last : 0,
    y: Number.isFinite(sample.value) ? Math.min(1, Math.max(0, sample.value / scaleMax)) : 0,
    sample
  }));
}
var round = (value) => Math.round(value * 1e3) / 1e3;
function linePath(points, width, height) {
  if (points.length === 0) return "";
  return points.map((point, index) => {
    const x = round(point.x * width);
    const y = round((1 - point.y) * height);
    return `${index === 0 ? "M" : "L"}${x} ${y}`;
  }).join(" ");
}
function areaPath(points, width, height) {
  if (points.length === 0) return "";
  const line = linePath(points, width, height);
  const first = points[0];
  const last = points[points.length - 1];
  return `${line} L${round(last.x * width)} ${round(height)} L${round(first.x * width)} ${round(height)} Z`;
}
function stepPointIndices(points) {
  return points.flatMap((point, index) => point.sample.kind === "step" ? [index] : []);
}
function promptTokens(message) {
  const tokens = message.tokens;
  if (!tokens) return 0;
  return tokens.input + tokens.cache.read + tokens.cache.write;
}
function contextTokens(message) {
  const tokens = message.tokens;
  if (!tokens) return 0;
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}
function contextSamples(messages) {
  const samples = [];
  for (const message of messages) {
    if (!isAssistant(message) || message.tokens === void 0) continue;
    const value = contextTokens(message);
    if (!Number.isFinite(message.time.created) || !Number.isFinite(value) || value <= 0) {
      continue;
    }
    samples.push({ t: message.time.created, value, messageID: String(message.id) });
  }
  return samples.sort((a, b) => a.t - b.t || a.messageID.localeCompare(b.messageID));
}
function compactionCheckpoints(messages, samples = contextSamples(messages)) {
  const ordered = [...samples].sort(
    (a, b) => a.t - b.t || a.messageID.localeCompare(b.messageID)
  );
  const checkpoints = [];
  for (const message of messages) {
    if (message.type !== "compaction" || message.status !== "completed") continue;
    if (!Number.isFinite(message.time.created)) continue;
    const at = message.time.created;
    let before;
    let after;
    for (const sample of ordered) {
      if (sample.t < at) before = sample.value;
      else if (sample.t > at) {
        after = sample.value;
        break;
      }
    }
    checkpoints.push({
      id: String(message.id),
      t: at,
      reason: message.reason,
      ...before !== void 0 ? { before } : {},
      ...after !== void 0 ? { after } : {}
    });
  }
  return checkpoints.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
}
function accumulatedTokens(samples) {
  let total = 0;
  for (const sample of samples) {
    if (Number.isFinite(sample.value) && sample.value > 0) total += sample.value;
  }
  return total;
}
var CONTEXT_WINDOW_DEFAULT = 300;
var CONTEXT_WINDOW_SIZES = [100, 300, 500];
function requestWindow(samples, count = CONTEXT_WINDOW_DEFAULT) {
  if (samples.length === 0) return [];
  if (!Number.isFinite(count) || count <= 0) return [];
  if (count >= samples.length) return [...samples];
  return samples.slice(samples.length - count);
}
function requestWindowCheckpoints(checkpoints, windowed) {
  if (windowed.length === 0) return [];
  const t0 = windowed[0].t;
  const t1 = windowed[windowed.length - 1].t;
  return checkpoints.filter((checkpoint) => checkpoint.t >= t0 && checkpoint.t <= t1);
}
function checkpointIndex(checkpoint, windowed) {
  const last = windowed.length - 1;
  if (last < 0) return 0;
  for (let index = 0; index <= last; index++) {
    const sample = windowed[index];
    if (checkpoint.t <= sample.t) {
      if (index === 0) return 0;
      const previous = windowed[index - 1];
      const span = sample.t - previous.t;
      const fraction = span > 0 ? (checkpoint.t - previous.t) / span : 0;
      return index - 1 + Math.min(1, Math.max(0, fraction));
    }
  }
  return last;
}
var TOKEN_STEPS = [
  1e3,
  2e3,
  5e3,
  1e4,
  2e4,
  5e4,
  1e5,
  2e5,
  5e5,
  1e6
];
function tokenScale(max) {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : TOKEN_STEPS[0];
  const found = TOKEN_STEPS.find((step) => step >= target);
  if (found !== void 0) return found;
  return Math.ceil(target / 1e6) * 1e6;
}

// src/cost.ts
var cost_exports = {};
__export(cost_exports, {
  COST_AXIS_MAX_DAYS: () => COST_AXIS_MAX_DAYS,
  COST_FUTURE_DAYS: () => COST_FUTURE_DAYS,
  COST_PROJECTION_MAX_DAYS: () => COST_PROJECTION_MAX_DAYS,
  COST_RATE_MIN_DAYS: () => COST_RATE_MIN_DAYS,
  COST_RATE_WINDOW_MS: () => COST_RATE_WINDOW_MS,
  COST_TICK_DAYS: () => COST_TICK_DAYS,
  averageDailyCost: () => averageDailyCost,
  axisEnd: () => axisEnd,
  costAxisDigits: () => costAxisDigits,
  costScale: () => costScale,
  fitCheckpoints: () => fitCheckpoints,
  forecastTicks: () => forecastTicks,
  formatCost: () => formatCost,
  formatCostAxis: () => formatCostAxis,
  formatCostDate: () => formatCostDate,
  formatPercent: () => formatPercent,
  gatewayCycle: () => gatewayCycle,
  limitCrossing: () => limitCrossing,
  monotoneCurve: () => monotoneCurve,
  percentOf: () => percentOf,
  percentScale: () => percentScale,
  projectionSeries: () => projectionSeries,
  rateWindow: () => rateWindow,
  sampledDailyCost: () => sampledDailyCost
});
var DAY_MS = 864e5;
var COST_PROJECTION_MAX_DAYS = 365;
function gatewayCycle(spend, budget) {
  if (spend === void 0 || !Number.isFinite(spend) || spend < 0) return void 0;
  const cap = budget !== void 0 && budget !== null && Number.isFinite(budget) && budget > 0 ? budget : void 0;
  return { spent: spend, limit: cap };
}
function averageDailyCost(total, days) {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(days) || days <= 0) return 0;
  return total / days;
}
var COST_RATE_MIN_DAYS = 1 / 24;
var COST_RATE_WINDOW_MS = 24 * 36e5;
function rateWindow(points, now, windowMs = COST_RATE_WINDOW_MS) {
  const last = points[points.length - 1];
  if (!last || !Number.isFinite(now) || !Number.isFinite(windowMs)) return void 0;
  const edge = now - Math.max(0, windowMs);
  let anchor = points[0];
  for (const point of points) {
    if (point.t > edge) break;
    anchor = point;
  }
  if (anchor.t >= last.t) return void 0;
  return { first: anchor, last };
}
function sampledDailyCost(first, last) {
  const span = (last.t - first.t) / DAY_MS;
  if (!Number.isFinite(span) || span < 0) return 0;
  return averageDailyCost(
    last.value - first.value,
    Math.max(COST_RATE_MIN_DAYS, span)
  );
}
function projectionSeries(from, perDay, until) {
  if (!Number.isFinite(perDay) || perDay <= 0) return [];
  if (!Number.isFinite(until) || until <= from.t) return [];
  const days = (until - from.t) / DAY_MS;
  return [
    { t: from.t, value: from.value },
    { t: until, value: from.value + perDay * days }
  ];
}
function limitCrossing(current, limit, perDay, now, maxDays = COST_PROJECTION_MAX_DAYS) {
  if (limit === void 0 || !Number.isFinite(limit) || limit <= 0) return void 0;
  if (!Number.isFinite(current)) return void 0;
  if (limit <= current) return now;
  if (!Number.isFinite(perDay) || perDay <= 0) return void 0;
  const days = (limit - current) / perDay;
  if (!Number.isFinite(days) || days > maxDays) return void 0;
  return now + days * DAY_MS;
}
var COST_STEPS = [
  0.1,
  0.25,
  0.5,
  1,
  2,
  5,
  10,
  20,
  25,
  50,
  100,
  200,
  250,
  500,
  1e3,
  2e3,
  2500,
  5e3,
  1e4,
  2e4,
  5e4,
  1e5
];
function costScale(max) {
  const target = Number.isFinite(max) && max > 0 ? max * 1.05 : COST_STEPS[0];
  const found = COST_STEPS.find((step) => step >= target);
  if (found !== void 0) return found;
  return Math.ceil(target / 1e5) * 1e5;
}
function formatCost(value, locale, digits = 2) {
  if (value === void 0 || !Number.isFinite(value)) return "\u2014";
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(value);
}
function costAxisDigits(scale) {
  if (!Number.isFinite(scale) || scale < 1) return 2;
  if (scale < 100) return 1;
  return 0;
}
function formatCostAxis(value, locale, scale) {
  return formatCost(value, locale, costAxisDigits(scale));
}
function formatCostDate(t, locale, withYear = false) {
  if (!Number.isFinite(t)) return "\u2014";
  return new Intl.DateTimeFormat(
    locale,
    withYear ? { day: "2-digit", month: "short", year: "numeric" } : { day: "2-digit", month: "short" }
  ).format(new Date(t));
}
var PERCENT_STEP = 50;
var PERCENT_MIN_MAX = 150;
function percentOf(value, limit) {
  if (limit === void 0 || !Number.isFinite(limit) || limit <= 0) return 0;
  if (!Number.isFinite(value)) return 0;
  return value / limit * 100;
}
function percentScale(max) {
  const target = Number.isFinite(max) && max > 0 ? Math.max(max, PERCENT_MIN_MAX) : PERCENT_MIN_MAX;
  const top = Math.ceil(target / PERCENT_STEP) * PERCENT_STEP;
  const ticks = [];
  for (let tick = 0; tick <= top; tick += PERCENT_STEP) ticks.push(tick);
  return { max: top, ticks };
}
var COST_TICK_DAYS = 10;
function fitCheckpoints(list, minGap = 26) {
  const rank = (tick) => tick.hit ? 2 : tick.current ? 1 : 0;
  const kept = [];
  for (const tick of list) {
    const previous = kept[kept.length - 1];
    if (previous && Math.abs(tick.x - previous.x) < minGap) {
      if (rank(tick) > rank(previous)) kept[kept.length - 1] = tick;
      continue;
    }
    kept.push(tick);
  }
  return kept;
}
function forecastTicks(now, end, hit, stepDays = COST_TICK_DAYS) {
  if (!Number.isFinite(now)) return [];
  const reached = hit !== void 0 && Number.isFinite(hit) && hit <= now;
  const ticks = [{ t: now, current: true, hit: reached }];
  if (reached) return ticks;
  const step = Math.max(1, stepDays) * DAY_MS;
  const stop = hit !== void 0 && Number.isFinite(hit) ? hit : Number.isFinite(end) && end > now ? end : now;
  for (let t = now + step; t <= stop; t += step) {
    if (hit !== void 0 && t >= hit) break;
    ticks.push({ t, current: false, hit: false });
  }
  if (hit !== void 0 && Number.isFinite(hit) && hit > now) {
    ticks.push({ t: hit, current: false, hit: true });
  }
  return ticks;
}
var scaled = (value) => Number.isFinite(value) ? value.toFixed(2) : "0";
function monotoneCurve(points) {
  const count = points.length;
  const first = points[0];
  if (!first) return "";
  if (count === 1) return `M${scaled(first.x)} ${scaled(first.y)}`;
  if (count === 2) {
    const last = points[1];
    return `M${scaled(first.x)} ${scaled(first.y)}L${scaled(last.x)} ${scaled(last.y)}`;
  }
  const widths = [];
  const slopes = [];
  for (let index = 0; index < count - 1; index++) {
    const left = points[index];
    const right = points[index + 1];
    const width = right.x - left.x;
    widths.push(width);
    slopes.push(width > 0 ? (right.y - left.y) / width : 0);
  }
  const tangent = new Array(count);
  tangent[0] = slopes[0];
  tangent[count - 1] = slopes[count - 2];
  for (let index = 1; index < count - 1; index++) {
    const before = slopes[index - 1];
    const after = slopes[index];
    tangent[index] = before * after <= 0 ? 0 : (before + after) / 2;
  }
  for (let index = 0; index < count - 1; index++) {
    const delta = slopes[index];
    if (delta === 0) {
      tangent[index] = 0;
      tangent[index + 1] = 0;
      continue;
    }
    const left = tangent[index] / delta;
    const right = tangent[index + 1] / delta;
    const magnitude = left * left + right * right;
    if (magnitude > 9) {
      const shrink = 3 / Math.sqrt(magnitude);
      tangent[index] = shrink * left * delta;
      tangent[index + 1] = shrink * right * delta;
    }
  }
  let path = `M${scaled(first.x)} ${scaled(first.y)}`;
  for (let index = 0; index < count - 1; index++) {
    const width = widths[index];
    if (!(width > 0)) continue;
    const left = points[index];
    const right = points[index + 1];
    const third = width / 3;
    path += `C${scaled(left.x + third)} ${scaled(left.y + tangent[index] * third)}`;
    path += ` ${scaled(right.x - third)} ${scaled(right.y - tangent[index + 1] * third)}`;
    path += ` ${scaled(right.x)} ${scaled(right.y)}`;
  }
  return path;
}
function formatPercent(ratio, locale) {
  if (!Number.isFinite(ratio)) return "\u2014";
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1
  }).format(ratio);
}
var COST_AXIS_MAX_DAYS = 90;
var COST_FUTURE_DAYS = 30;
var COST_CROSS_PAD_DAYS = 3;
function axisEnd(current, limit, average, now) {
  const fallback = now + COST_FUTURE_DAYS * DAY_MS;
  const cross = limitCrossing(current, limit, average, now, COST_AXIS_MAX_DAYS);
  if (cross === void 0) return fallback;
  return Math.min(
    cross + COST_CROSS_PAD_DAYS * DAY_MS,
    now + COST_AXIS_MAX_DAYS * DAY_MS
  );
}

// src/live-rate.ts
var live_rate_exports = {};
__export(live_rate_exports, {
  LiveRateTracker: () => LiveRateTracker
});
var LiveRateTracker = class {
  constructor() {
    __publicField(this, "prevStepID");
    __publicField(this, "prevChars");
    __publicField(this, "prevNow");
  }
  /**
   * Advance with the last assistant step. Returns the rate to show: the
   * interval rate when new tokens arrived since the previous tick, otherwise
   * zero. The baseline resets on each step, so the prefill of a new step is
   * not measured against the previous step's chars.
   */
  update(last, now, extraChars = 0) {
    const stepID = String(last.id);
    if (stepID !== this.prevStepID) {
      this.prevStepID = stepID;
      this.prevChars = void 0;
      this.prevNow = void 0;
    }
    // extraChars carries reasoning text the message read does not expose yet:
    // the message endpoint only publishes the reasoning part once the step
    // ends, so the live rate would otherwise read zero through a whole
    // reasoning phase. The caller adds the delta chars already seen.
    const chars = messageChars(last) + extraChars;
    if (isToolWaiting(last)) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    if (this.prevChars === void 0 || this.prevNow === void 0) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    if (last.time.streamed !== void 0) {
      this.prevChars = chars;
      this.prevNow = now;
      return 0;
    }
    const rate = intervalLiveRate(chars, now, this.prevChars, this.prevNow);
    this.prevChars = chars;
    this.prevNow = now;
    return rate ?? 0;
  }
  /** Discards the baseline (new turn or toggle). */
  reset() {
    this.prevStepID = void 0;
    this.prevChars = void 0;
    this.prevNow = void 0;
  }
};
