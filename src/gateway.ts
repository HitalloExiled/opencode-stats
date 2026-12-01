/**
 * Gateway key spend, as the provider's own responses report it.
 *
 * The cost card needs the key's real total. The management route
 * (`GET {baseURL}/key/info`) is not an option: the key may carry
 * `allowed_routes: ["llm_api_routes"]`, which answers 403 for every management
 * call. LiteLLM therefore stamps the spend on every completion
 * (`x-litellm-key-spend`) together with the key's budget
 * (`x-litellm-key-max-budget`), and the server keeps the readings per provider
 * in memory from the `http.response` hook.
 *
 * Besides the last reading, the capture keeps a **sample series** per provider:
 * the card's curve is the key's own spend over time, not a local price estimate.
 * A budget reset (a drop larger than half) starts a new series.
 *
 * There is no key to configure: without a response there is no data, and the
 * card shows an empty state. The capture itself is in memory; `src/spend-store`
 * takes `state()` snapshots to storage so a restart keeps the curve.
 *
 * Everything here is pure and injectable (clock), so the header parsing, the
 * sampling rules and the ordering rules are testable without a gateway.
 */

/** The response headers a gateway reports its key on. */
export type SpendHeaders = {
  get(name: string): string | null;
};

/** One reading of the key's total. */
export type SpendPoint = {
  /** Clock of the reading, epoch milliseconds. */
  at: number;
  /** USD spent by the key at that instant. */
  spend: number;
};

/** The key spend a provider's own response carried. */
/** Everything the capture keeps for one provider, for persistence. */
export type SpendState = SpendSnapshot & {
  /** Smallest distance between two kept readings; 0 while the series is short. */
  minGap: number;
};

export type SpendSnapshot = {
  /** USD spent by the key, as the gateway counts it. */
  spend: number;
  /** The key's budget in USD, when the response carried it; `null` otherwise. */
  limit: number | null;
  /** Clock of the last reading. */
  at: number;
  /** Readings since the process started, oldest first. */
  series: SpendPoint[];
};

/**
 * The last spend a provider's model responses reported, plus its history.
 *
 * The capture is in memory: a fresh response refreshes it, and a restart simply
 * empties it until the next request.
 *
 * Two shapes of the same header are ignored: a `0.0` (the proxy's key cache
 * missed and it reports the default instead of the total) and a value that is
 * exactly `x-litellm-response-cost` (the non-streaming path repeats the call's
 * own cost under the key name). Streaming — what OpenCode uses — reports the
 * key total, a little behind the call it closes.
 *
 * Sessions overlay, so responses finish in any order. `startedAt` is the
 * monotonic instant the request was sent (the server stamps it in
 * `http.request`): a record from an earlier request is dropped even when it
 * carries a higher number, which is what keeps a pre-reset reading from coming
 * back after the budget window restarted. Without the stamp, only the value
 * rules below apply.
 *
 * The series is bounded: once it fills, every other point is dropped and the
 * minimum gap between readings doubles, so an old history keeps its shape
 * instead of growing without limit.
 */
export type SpendCapture = {
  record(providerID: string, headers: SpendHeaders, startedAt?: number): void;
  read(providerID: string): SpendSnapshot | undefined;
  /** Providers with a reading, in the order they first answered. */
  providers(): string[];
  /** The full entry, `minGap` included; `hydrate` takes it back. */
  state(providerID: string): SpendState | undefined;
  /**
   * Restores an entry read from storage. The value rules are skipped: the data
   * is this capture's own, and a stale total is corrected by the next response.
   */
  hydrate(providerID: string, state: SpendState): void;
  clear(providerID?: string): void;
};

/** Ceiling for one provider's series; past it, the resolution halves. */
export const SPEND_SERIES_MAX = 480;

/** First gap applied when the series overflows. */
const SERIES_MIN_GAP_MS = 60_000;

/** One provider's capture: the last reading, its history and the fence. */
type SpendEntry = {
  spend: number;
  limit: number | null;
  at: number;
  points: SpendPoint[];
  /** Smallest distance between two kept readings, 0 while the series is short. */
  minGap: number;
  /** Monotonic request start, when the caller knew it. */
  startedAt: number | undefined;
};

export function createSpendCapture(
  options: { now?: () => number } = {},
): SpendCapture {
  const clock = options.now ?? Date.now;
  const entries = new Map<string, SpendEntry>();
  return {
    record(providerID, headers, startedAt) {
      const id = providerID.trim();
      if (id === "") return;
      const previous = entries.get(id);
      // Responses can land out of order. A record whose request started before
      // the accepted one belongs to an older key total, even when the number is
      // higher (the reading taken before a budget reset), so it never wins.
      if (
        previous?.startedAt !== undefined &&
        startedAt !== undefined &&
        startedAt < previous.startedAt
      ) {
        return;
      }
      const spend = headerAmount(headers, "x-litellm-key-spend");
      // `0.0` is the proxy's cache-miss default: with no snapshot it would read
      // as a fresh start and, worse, wipe a real total from the same process.
      if (spend === undefined || spend === 0) return;
      // Non-streaming answers carry the call's cost in both headers; that pair
      // says nothing about the key total (a $0.0002 call would look like a
      // reset), so it is skipped. Streaming has no `x-litellm-response-cost`.
      const callCost = headerAmount(headers, "x-litellm-response-cost");
      if (callCost !== undefined && callCost === spend) return;
      // A response that omits the budget says nothing about it, so the last
      // known value stays; an explicit `0` means the key has no budget.
      const budget = headerAmount(headers, "x-litellm-key-max-budget");
      const limit = budget === undefined ? (previous?.limit ?? null) : formatLimit(budget);
      // Keep the highest value of the period; only a reset-sized drop (the
      // key's spend falling by more than half) replaces it.
      if (
        previous &&
        spend < previous.spend &&
        spend * 2 >= previous.spend
      ) {
        return;
      }
      const at = clock();
      const reset = previous !== undefined && spend * 2 < previous.spend;
      // A reset opens a new budget window: the old curve belongs to the total
      // the gateway just dropped.
      const entry: SpendEntry = reset
        ? { spend, limit, at, points: [], minGap: 0, startedAt: undefined }
        : {
            spend,
            limit,
            at,
            points: previous?.points ?? [],
            minGap: previous?.minGap ?? 0,
            startedAt: undefined,
          };
      pushPoint(entry, { at, spend });
      entries.set(id, {
        ...entry,
        // Keep the fence when this record had no stamp: a future stamped record
        // is still compared against the last known request start.
        startedAt: startedAt ?? previous?.startedAt,
      });
    },
    read(providerID) {
      const entry = entries.get(providerID);
      if (!entry) return undefined;
      return {
        spend: entry.spend,
        limit: entry.limit,
        at: entry.at,
        series: [...entry.points],
      };
    },
    providers() {
      return [...entries.keys()];
    },
    state(providerID) {
      const entry = entries.get(providerID);
      if (!entry) return undefined;
      return {
        spend: entry.spend,
        limit: entry.limit,
        at: entry.at,
        series: [...entry.points],
        minGap: entry.minGap,
      };
    },
    hydrate(providerID, state) {
      const id = providerID.trim();
      if (id === "") return;
      // Hydration races the response hook; a reading that already arrived is
      // this process's own and outranks what was last written to disk.
      if (entries.has(id)) return;
      const spend = clean(state.spend);
      const at = clean(state.at);
      if (spend === undefined || at === undefined) return;
      const points = (Array.isArray(state.series) ? state.series : [])
        .flatMap((point) => {
          const pointAt = clean(point.at);
          const pointSpend = clean(point.spend);
          return pointAt === undefined || pointSpend === undefined
            ? []
            : [{ at: pointAt, spend: pointSpend }];
        })
        .sort((a, b) => a.at - b.at)
        .slice(-SPEND_SERIES_MAX);
      if (points.length === 0) points.push({ at, spend });
      entries.set(id, {
        spend,
        limit: clean(state.limit ?? undefined) ?? null,
        at,
        points,
        minGap: clean(state.minGap) ?? 0,
        startedAt: undefined,
      });
    },
    clear(providerID) {
      if (providerID === undefined) entries.clear();
      else entries.delete(providerID);
    },
  };
}

/** A usable non-negative number, or `undefined`. */
function clean(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** The positive budget of a response, or `null` when it has none. */
function formatLimit(budget: number | undefined): number | null {
  return budget !== undefined && budget > 0 ? budget : null;
}

/**
 * Appends a reading to the provider's series.
 *
 * Two readings inside the current gap are the same slot: the newest wins (the
 * counter only grows). A full series halves its resolution — every other point
 * goes, the newest always stays and the gap doubles — so months of readings
 * still fit in a fixed budget of points.
 */
function pushPoint(entry: SpendEntry, point: SpendPoint): void {
  const points = entry.points;
  const last = points[points.length - 1];
  if (last && (point.at === last.at || point.at - last.at <= entry.minGap)) {
    points[points.length - 1] = point;
    return;
  }
  points.push(point);
  if (points.length <= SPEND_SERIES_MAX) return;
  const kept: SpendPoint[] = [];
  for (let index = 0; index < points.length; index += 2) kept.push(points[index]!);
  if (kept[kept.length - 1] !== points[points.length - 1]) {
    kept.push(points[points.length - 1]!);
  }
  points.length = 0;
  points.push(...kept);
  entry.minGap = Math.max(SERIES_MIN_GAP_MS, entry.minGap * 2);
}

/** A non-negative number from one response header, or `undefined`. */
function headerAmount(headers: SpendHeaders, name: string): number | undefined {
  let raw: string | null;
  try {
    raw = headers.get(name);
  } catch {
    return undefined;
  }
  const value = asNumber(raw);
  return value !== undefined && value >= 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}