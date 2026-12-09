/**
 * Persisted view settings for the stats panel: the rate chart's history
 * window and the context chart's request-count window.
 *
 * One global value for the whole app, like the cost provider selection: the
 * choice survives panel remounts, tab switches, window reloads and bundle
 * re-evaluations (a rebuild or a plugin reload re-evaluates the window and
 * fresh module state would otherwise snap both selections back to the
 * defaults).
 *
 * Same local-first pattern as cost-settings: an authoritative signal copy
 * writes through to the persisted store, and the stored value is applied once
 * when the store is ready, never overwriting an edit made before the load.
 */

import { createEffect, createRoot, createSignal } from "solid-js";
import { Schema } from "effect";
import type { Context } from "@opencode/plugin/gui";
import { CONTEXT_WINDOW_DEFAULT, CONTEXT_WINDOW_SIZES, type ChartRange } from "../history";

const viewSettingsSchema = Schema.Struct({
  range: Schema.Union([Schema.Literal("1m"), Schema.Literal("3m"), Schema.Literal("5m")]),
  contextWindow: Schema.Number,
});

export type ViewSettingsValue = Schema.Schema.Type<typeof viewSettingsSchema>;

const INITIAL: ViewSettingsValue = {
  range: "5m",
  contextWindow: CONTEXT_WINDOW_DEFAULT,
};

/** Read/write access to the chart selections, local-first and persisted. */
export type ViewSettingsHandle = {
  range(): ChartRange;
  setRange(range: ChartRange): void;
  contextWindow(): number;
  setContextWindow(size: number): void;
};

const handles = new Map<Context, ViewSettingsHandle>();

/** One handle per GUI context, so every view shares the same reactive state. */
export function viewSettingsFor(ctx: Context): ViewSettingsHandle {
  const cached = handles.get(ctx);
  if (cached) return cached;

  const persisted = ctx.storage.store("view:settings", {
    schema: viewSettingsSchema,
    initial: INITIAL,
  });

  const [value, setValue] = createSignal<ViewSettingsValue>(INITIAL);
  let touched = false;

  const sync = (next: ViewSettingsValue): void => {
    touched = true;
    setValue(next);
    persisted.set(next);
  };

  const seed = (): void => {
    if (touched) return;
    if (!persisted.ready()) return;
    const stored = persisted.value;
    if (!stored) return;
    setValue({
      range: stored.range,
      // A window size that no longer exists in the selector keeps the default.
      contextWindow: (CONTEXT_WINDOW_SIZES as readonly number[]).includes(stored.contextWindow)
        ? stored.contextWindow
        : CONTEXT_WINDOW_DEFAULT,
    });
  };

  // On desktop the store loads after setup. Seed once it is ready, but never
  // overwrite an edit made before the load finished: `sync` marks it touched.
  createRoot(() => {
    createEffect(() => {
      if (persisted.ready()) seed();
    });
  });
  seed();

  const handle: ViewSettingsHandle = {
    range: () => value().range,
    setRange: (range) => sync({ ...value(), range }),
    contextWindow: () => value().contextWindow,
    setContextWindow: (contextWindow) => sync({ ...value(), contextWindow }),
  };

  handles.set(ctx, handle);
  return handle;
}