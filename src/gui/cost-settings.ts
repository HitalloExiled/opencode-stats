/**
 * Persisted settings for the cost projection chart.
 *
 * One global value for the whole app: the selected provider survives panel
 * remounts, tab switches and window reloads. The money is not stored here — the
 * key total, its series and the limit come from the provider's own responses
 * (`x-litellm-key-spend` and `x-litellm-key-max-budget`) — so there is nothing
 * else to keep.
 *
 * The selection keeps an authoritative local copy in a signal and writes
 * through to storage. Reading `Persisted.value` straight from the memos was not
 * enough: the host store did not push a re-render after a nested `update`.
 */

import { createEffect, createRoot, createSignal } from "solid-js";
import { Schema } from "effect";
import type { Context } from "@opencode/plugin/gui";

const costSettingsSchema = Schema.Struct({
  selected: Schema.NullOr(Schema.String),
});

export type CostSettingsValue = Schema.Schema.Type<typeof costSettingsSchema>;

const INITIAL: CostSettingsValue = {
  selected: null,
};

/** Read/write access to the chart's settings, local-first and persisted. */
export type CostSettingsHandle = {
  /** The stored value has been applied to the local state. */
  ready(): boolean;
  selected(): string | null;
  select(providerID: string | null): void;
};

const handles = new Map<Context, CostSettingsHandle>();

/** One handle per GUI context, so every view shares the same reactive state. */
export function costSettingsFor(ctx: Context): CostSettingsHandle {
  const cached = handles.get(ctx);
  if (cached) return cached;

  const persisted = ctx.storage.store("cost:settings", {
    schema: costSettingsSchema,
    initial: INITIAL,
  });

  const [value, setValue] = createSignal<CostSettingsValue>(INITIAL);
  const [loaded, setLoaded] = createSignal(false);
  let touched = false;

  const sync = (next: CostSettingsValue): void => {
    touched = true;
    setValue(next);
    persisted.set(next);
  };

  const seed = (): void => {
    if (loaded()) return;
    if (!persisted.ready()) return;
    setLoaded(true);
    // A queued write already applied locally; the stored value is stale.
    if (touched) return;
    const stored = persisted.value;
    if (stored) setValue(stored);
  };

  // On desktop the store loads after setup. Seed once it is ready, but never
  // overwrite an edit made before the load finished: `sync` marks it loaded.
  createRoot(() => {
    createEffect(() => {
      if (persisted.ready()) seed();
    });
  });
  seed();

  const current = (): CostSettingsValue => value();

  const handle: CostSettingsHandle = {
    ready: () => loaded(),
    selected: () => current().selected,
    select: (providerID) => {
      sync({ selected: providerID });
    },
  };

  handles.set(ctx, handle);
  return handle;
}