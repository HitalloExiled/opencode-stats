# AGENTS.md — working on `opencode-stats`

Agent-facing operating notes: how to build, typecheck, test, and how the running
OpenCode service hot-reloads the plugin. Read `README.md` for product docs.

## What this is

`opencode-stats` is a self-contained OpenCode (V2) plugin with two halves:

- **Server** — captures the composed system prompt and the provider's API spend.
  `index.ts` registers the `context`, `compaction`, `http.request` and
  `http.response` hooks plus the `StatsRpc` handlers; `src/server/` holds the
  capture store, the deferred/coalesced scheduler, the observability toggle, the
  gateway spend capture and the throttled spend persistence. Everything lives in
  in-memory stores and the plugin's `ctx.storage` — there is **no new database**.
- **GUI** — a Psychoscript side panel (`./gui-experimental`): a single CJS bundle
  (`gui/dist/init.js`) built by **esbuild** from `src/gui/*.ts`. Entry
  `src/gui/init.ts` → `plugin.defineWindow`; the panel carries the Estatísticas
  and System prompt tabs, three palette commands and two `session.panel` menu
  items. The GUI talks to the server only over RPC (`StatsRpc`) and never opens
  the DB.

The legacy session-header strip (the tok/s pill) was **not** ported to the
Psychoscript GUI (Rafael, 2026-12-18): Rune places the `session.header` slot away
from the legacy spot and the icon catalog does not resolve bolt/clock/brain/
terminal. The entry point is the panel + palette commands + `session.panel` menu.

## Repo layout

```
index.ts                 # Plugin.define: hooks + RPC registration (server entry)
src/server/              # server code — consumed by Bun as TypeScript (no build)
  contract.ts            # StatsRpc contract + Effect schemas (server ↔ GUI types)
  rpc.ts                 # RpcHandlers<typeof StatsRpc>
  runtime.ts             # global runtime (globalThis.__opencodeStatsRuntime__)
  capture.ts             # in-memory capture store (dedupe by SHA-256, LRU)
  prompt.ts              # PURE system-prompt classification
  scheduler.ts           # deferred, coalesced capture queue (setImmediate drain)
  observability.ts       # in-memory toggle + ctx.storage hydration/persistence
  gateway.ts             # API spend from provider response headers (server only)
  spend-store.ts         # throttled spend-series persistence in ctx.storage
  metrics.ts · history.ts · live-rate.ts · cost.ts · format.ts
                         # PURE modules — the source of the gui/pure.js bundle;
                         # NOT imported by the live server, but tested.
src/gui/                 # GUI TypeScript SOURCES — esbuild compiles them; the
                         # loader never sees these (outside the psychoscript folder)
  init.ts                # ./gui-experimental entry → defineWindow (IIFE +
                         # module.exports; the loader rejects `export =`)
  stats-body.ts          # the Estatísticas tab body
  prompt-view.ts         # the System prompt tab
  charts.ts              # gauge/rate/context/cost SVG+canvas builders (pure-ish)
  live-store.ts          # per-session live tok/s sampler (Psychoscript)
  rpc.ts · settings.ts · format.ts
  pure.js                # COMMITTED esbuild bundle of the pure modules
                         # (cost/history/liveRate/metrics) that the GUI requires
  types.d.ts             # ambient contract declarations (mirror of contract.ts)
  tsconfig.json          # typecheck:gui config (module Preserve + Bundler)
  package.json           # { "type": "commonjs" } — esbuild classifies the GUI
gui/                     # Psychoscript folder — the loader sees ONLY this
  plugin.toml            # manifest (contract 1.22, entry dist/init.js)
  dist/init.js           # BUILT CJS bundle (gitignored) — the only JS loaded
  locales/br.json        # PT-BR copy
  locales/en.json        # EN-US copy (fallback)
test/                    # bun tests (pure logic + GUI behavior)
```

`gui/pure.js` is a committed intermediate: the pure TS modules under `src/server/`
are bundled (via a throwaway entry) into it, and `gui:build` then bundles
`src/gui/init.ts` — which `require("./pure")` — into `gui/dist/init.js`. Rebuild
`pure.js` only when the pure modules change; `gui:build` does not regenerate it.

## Hard rules (do not violate)

- **UI copy is PT-BR; code is English.** Localized strings live in
  `gui/locales/br.json` + `gui/locales/en.json` (EN-US fallback), read through
  `I18n.T`. Never hardcode a displayed string in a single language.
- **Never read OpenCode's `opencode.db` directly.** The GUI app data comes from
  the official `ctx.client.*` / `ctx.services.*` APIs only.
- **Do not write data inside the repo.** Persistence goes to the plugin's
  `ctx.storage` (`observability`, `spend`); the captured prompt stays in memory.
- **The capture hook must not block the request path.** It only snapshots
  `event.system`, `event.agent` and `event.model` and enqueues on the scheduler;
  classification, byte counting and hashing run on the next tick. Never let a
  capture exception take down the model request (the callback has try/catch and
  logs to `console.error`).
- **Compaction does NOT fire the `context` hook** — it uses its own `compaction`
  hook, so both must capture. If a compaction event already carries `result`
  (another plugin supplied the summary), there is no request and the capture is
  skipped.
- **The runtime is global to the process** (`globalThis.__opencodeStatsRuntime__`)
  and survives hot reloads; teardown does not clear it (only turning
  observability off clears store/queue). Bump `RUNTIME_VERSION` when the
  store/scheduler/observability/spend format changes — but the bump only takes
  effect after a **service restart** (hot reload keeps the old modules cached, so
  both ends degrade instead of crashing; the entry logs
  `[stats] runtime from an earlier generation` once per process).
- **Gateway spend ordering:** `http.request` stamps the request start on a
  `WeakMap`; `http.response` reads `x-litellm-key-spend`/`x-litellm-key-max-budget`
  and `record` discards a reading whose request began before the accepted one —
  so a late answer from an older session cannot overwrite the current one, even
  with a larger number (a reading taken before a budget reset). Without the stamp,
  value rules apply (higher wins; a drop above 50% is a reset). `0.0` (proxy cache
  miss) and the non-streaming `x-litellm-response-cost` pair are ignored.
- **Spend persistence is throttled** (`src/server/spend-store.ts`): the first
  reading writes immediately, then at most one write per 5 minutes and only when
  the snapshot changed; the series is capped at 480 points/provider; teardown
  calls `flush()`. There is **no configurable key and no `/key/info`** — the insi
  key only allows `llm_api_routes`, so the management path was removed.
- **Load order matters:** `stats` loads after `memory`, `notes` and `plans`
  (alphabetical directory order), so it sees the blocks they push into `system`.
  A plugin loaded after `stats` may be unclassified; document a fallback if added.
- **The GUI has no `opencode-shared` dependency** — the Psychoscript contract has
  no DOM access, so the Solid kit (ScrollNav, MultiSelect, shared states) does not
  apply; controls come from the named `ui.*` imports and the theme tokens.
- **esbuild is the only GUI compiler** — there is no `tsc` emit and no vite. The
  server has no build step: Bun consumes `index.ts`/`src/server/**` as TypeScript.

## Build, typecheck and tests

From the plugin directory (`plugins/stats/`):

```bash
npm install --legacy-peer-deps
bun run typecheck          # tsc --noEmit → index.ts + src/server/**
bun run typecheck:gui      # tsc -p src/gui/tsconfig.json --noEmit → src/gui/**
bun run gui:build          # esbuild bundle → gui/dist/init.js (the only build)
bun test test              # pure logic + GUI behavior tests
```

From the **parent** `opencode-tools/` root, `bun run typecheck` typechecks
`plugins/**/*.ts` — the `.ts` files only. The GUI sources live in `src/gui/` and
are excluded from the root tsconfig; they are covered by the plugin's own
`typecheck:gui`. Tests are verified by `bun test` only and are **not** in any
typecheck program: the GUI ambient contract (`opencode.d.ts`) declares an ambient
module for the host package that shadows the real npm package, so the server half
and the GUI half cannot share one TS program. See the parent ADR
`docs/adr/0001-gui-psychoscript-esbuild.md` (§ "Typecheck e testes").

`gui/dist/` is gitignored; the parent `setup.sh` runs `npm install` and
`npm run gui:build` inside `plugins/stats`.

## GUI guideline (Psychoscript contract)

The visual and behavioral contract for the side panels is
`docs/gui-guideline.md` (parent repo). This plugin's GUI has **no
`opencode-shared` dependency** — nothing is imported from `opencode-shared/gui`
and nothing is copied in. Non-negotiables:

- only theme tokens (the contract's semantic `Color` tokens); no raw hex.
- controls from the named `ui.*` imports (`button`, `col`, `row`, `text`, …);
  never a text action in a raw element.
- scrolling via the contract's windowing, not a DOM scroll container.
- every visible string in `gui/locales/br.json` + `gui/locales/en.json`
  (PT-BR + EN-US fallback), read through `I18n.T`.

The entry is `module.exports = plugin.defineWindow((ctx) => …)`. The GUI modules
are IIFE CommonJS scripts (the desktop loader reads the esbuild bundle, so they
have no top-level `import`/`export`); `src/gui/types.d.ts` declares their
interfaces so each local `require("./x")` casts to a real type instead of falling
into the host's `require(id): any` catch-all. The GUI cannot import chart
libraries or `@opencode/util/session-turn` — the tok/s formula and the SVG paths
are local.

Live data sources: `session.server.data.session.message.list(id)` (live metrics),
`client.session.context({ sessionID })` (active history), `data.session.status(id)`
(status), and the RPC `systemPrompt` / `observability` / `setObservability` /
`gateway`. The cost card reads only `gateway` — never `session.stats`, never a
local cost estimate.

## Hot reload (the dev loop)

The GUI sources live in `src/gui/`, OUTSIDE the psychoscript folder (`gui/`), so
editing them does NOT trigger a reload — only the rebuilt bundle does:

```
edit src/gui/*.ts  →  bun run typecheck:gui  →  bun run gui:build  →  service reloads the bundle
```

- Confirm in `~/.local/share/opencode/log/opencode.log`: `"loading plugin" …
  plugins/stats` = reloaded OK; any `level=ERROR`/`WARN` after the rebuild = read it.
- To verify the new code is in the deployed bundle, grep `gui/dist/init.js` for a
  symbol/label you just added.
- The server half (`index.ts`/`src/server/**`) needs a **service restart** to pick
  up changes; restarting the desktop app does NOT restart the service process
  (`main.log` shows `v2 CLI background service ready`).

## When the desktop is worth it

The desktop + devtools is an acceptance and timing tool, not a logic-verification
tool (full procedure: parent `README.md` § "Subir o OpenCode desktop para validar
UI"; parent `AGENTS.md` § "Validating plugin UI in the OpenCode desktop"). Worth
the setup when the change is temporal/live (streaming, gauge falling to zero on
idle, history crossing turns) or touches the plugin ↔ app-shell integration (panel
/ command / menu registration, palette, side region); for the sampling/calc logic
(`src/server/` pure modules + `bun test`) the tests prove it faster. Rule of thumb:
small pure fix → desktop optional; changed registration, GUI or visible timing →
desktop mandatory, with a screenshot as evidence. Remember: the panel opens from
the command palette (`Ctrl+K` → "Open Statistics") or the side-region "+", and the
`session.panel` menu items — not from the session "More options" menu.

## Git workflow (two-part)

`plugins/stats` is a **git submodule** in `opencode-tools/plugins/stats`; the
parent tracks the pointer. Never commit on `main`: `git switch -c <type>/<slug>`
from an up-to-date `main`, commit on the branch, and merge only after the user
approves (`git merge --no-ff`). Delete the branch once merged (local and
`origin`) — no dead branches.

1. Commit on the **submodule** branch first (`plugins/stats`, origin
   `opencode-stats`).
2. On approval, merge/push `main` here and delete the branch; then bump the
   pointer on a **parent** branch (`git add plugins/stats`), re-pointing at this
   repo's new `main` tip, and merge/push the parent last.

Never commit changes from here through the parent repo.

## Quick checklist for a change

1. Edit the code (keep UI strings in `gui/locales/*.json`; keep logic testable).
2. `bun run typecheck:gui` (and `bun run typecheck` if you touched the server).
3. `bun run gui:build` if you touched the GUI.
4. Confirm a clean reload in the opencode log.
5. Run `bun test plugins/stats/test` from the parent if logic changed.
6. Commit on a submodule branch, bump the pointer on a parent branch; merge both
   only after the user approves, deleting each branch.