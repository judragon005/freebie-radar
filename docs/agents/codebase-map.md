# Codebase Map & Seam Reference (v1.4.0 Baseline + dev Spec 1–3)

> Disclosed reference for agents exploring `freebie-radar`. Load on demand when modifying architecture, seams, security boundaries, tests, or upstream docs. Canonical domain terms live in `GLOSSARY.md`; hard-to-reverse decisions live in `docs/adr/0001..0011`.

## 1. Subsystem Topology & Primary Entrypoints

| Subsystem | Key Files | Verified Scope |
|---|---|---|
| Runtime / HTTP | `src/server/index.ts`, `src/server/routes.ts` (2,401L), `src/server/config.ts`, `src/server/security.ts` | Hono 4.9 + Node >=22.5 (Docker Node 24); 116 endpoints (105 in `routes.ts`, 10 in `auth.ts`, `/health`); 16 in-flight cap; 10s anonymous public cache |
| Storage | `src/server/db.ts` (655L), `src/server/migrate.ts` | `node:sqlite` WAL (`busy_timeout=20000`, `cache_size=-8000`, `mmap_size=0`); 22 tables, 30 unique indexes, 3 manual-override triggers, 0 FTS5, 33 sequential migrations (no per-step tx) |
| Shared Contracts | `src/shared/taxonomy.ts`, `channel-query.ts`, `source-classification.ts`, `ai-protocol.ts` | 26 categories (5 groups), 6 `ContentKind`, 6 `ObtainMode`, 8 `CHANNELS` vs 13 `channel-query` presets, `AiProtocol = "" \| "response"` |
| Enrich & AI | `src/server/enrich/*.ts` (21 files), `src/server/ai-admin.ts` (527L) | Deterministic `enrichItem` → `persist` + `TitleAlias` → `dispatchFresh` (`wait_ai`/`instant_first`) → `ai-queue` (in-memory max 500) → `enforceFreebieEvidence` → `shouldQueueForReview` → `ai-dedup` (`canonical_id`) |
| Collectors | `src/server/collectors/*.ts` (20 files), `src/server/http.ts`, `flaresolverr.ts`, `cookie-store.ts`, `local/cdp.ts` | 18 drivers, 117 built-in `SEEDS`; `curl`-first HTTP; FlareSolverr 15min idle destroy (v1.4.0); 3-way login-site scrapers (`vps-cookie-runner.py`, `pw-collect.mjs`, `local/cdp.ts`) |
| Delivery & Jobs | `src/server/push.ts` (1,387L), `user-push.ts` (1,117L), `telegram.ts`, `webhook.ts`, `rss.ts`, `digest.ts`, `hot.ts`, `cron.ts`, `retention.ts`, `updater.ts` | Global push (in-memory queue, TG only, AI dedup) vs User push (SQLite `user_push_deliveries`, TG + SSRF-hardened Webhook, no AI dedup); `COLLECT_CRON` is wired to a no-op (sources use `interval_sec`) |
| Auth & Multi-Tenant | `src/server/auth.ts` (644L), `access.ts`, `crypto.ts` | `selfhost` vs `public` (`user_*` 10 tables); LINUX DO + GitHub OAuth (negative `linuxdo_id`); AES-256-GCM for user bot token; `ADMIN_TOKEN` + `ADMIN_HOSTS` strictly orthogonal to OAuth |
| External Search (v1.3.0) | `src/server/external/*.ts` (7 files) | Ephemeral SSE fan-out + 6h `external_cache`; 13 catalog entries (3 code built-ins `searchgal`/`pansou`/`searxng` + 10 declarative `GenericSpec`); read-only `url_key` match fills `existingItemId`, never writes `items` |
| Frontend Web | `src/web/src/App.tsx` (2,007L), 28 `components/*.tsx`, `lib/*.ts`, `lib/i18n/en/*.ts` (11 slices) | React 19 + Tailwind v4; 0 Router, 0 Context; Hash = Tab, Search = Feed/Workspace; 8 `React.lazy` panels; `zh`/`en` only (no `ja`) |

## 2. God-Files & Leaky Seams (Refactors to Scope Carefully)

1. **5-file / 8-site Final Classification Drift** _(Resolved in dev, PR #17)_: Converged into pure deep module `src/server/enrich/finalize.ts` (**Classification Finalization**; `ADR-0011`) with minimal delegation across all 5 files / 8 sites, unified **Review Quarantine** & `review`/`ignored` status preservation, and synchronized `items.ai` + `ai_keep` dual-write (guarded by `tests/fork-drift-guard.test.ts`).
2. **Global vs User Push Duplication** _(Resolved in dev, PR #17)_: `push.ts` exports shared policy pure functions in-place (`Decision`, `decide`, `canEnterBatch`, `resetPushQueueForTests`); `user-push.ts` deleted duplicate route/decision/preview copies, aligned `maxPrice`/empty-`kinds` noise exclusion/preview rejection reasons, and guarded `batchIntervalMin === 0` (including `overflow` & preview deduper).
3. **Top Oversized Modules**: `routes.ts` (2,401L), `App.tsx` (2,007L), `PushPanel.tsx` (1,707L), `OpsPanel.tsx` (1,702L), `push.ts` (1,387L), `AiPanel.tsx` (1,256L), `user-push.ts` (1,117L), `ItemView.tsx` (1,027L), `collectors/index.ts` (1,001L).
4. **Module-Load Singletons Blocking Test Seams**: `config.ts` freezes env vars on import; `http.ts` freezes `CURL_OK` on import; `routes.ts` (`clusterIndexCache`, `regexBlockCache`, `externalQuota`), `push.ts` (`queue`), `hot.ts`, `flaresolverr.ts`, and `user-push.ts` lack state reset hooks.

## 3. Verified Defect & Security Radar (v1.3.0 Baseline)

| Severity | Area | Verified Finding & Exact Location |
|---|---|---|
| Resolved (dev, PR #11) | Local Loopback RCE/Exfil | Hardened `scripts/pw-collect.mjs` with `HELPER_TOKEN` pairing auth, `POST`-only `/collect`, same-origin CORS, locked server/token, `GET /login` local form, full `escapeHtml`, and same-origin `return_to` (zero `OpsPanel.tsx` edits; `ADR-0010`). |
| Resolved (dev, PR #11) | External & Custom SSRF | Added shared `src/server/egress-guard.ts` + guarded `src/server/http.ts` (`curl --resolve/--data-raw` & Node DNS Pinning + hop-by-hop 3xx + unconditional IMDS hard block + `PRIVATE_EGRESS_HOSTS` proxy bypass) across all 5 configurable egress surfaces; public webhooks isolated from `PRIVATE_EGRESS_HOSTS`; 116 built-in `SEEDS` exempted (`ADR-0010`). |
| Resolved (dev, PR #11) | Public-Mode Isolation Bypass | Added `src/server/visibility.ts` enforcing **Guest Visibility** & active-only isolation across all 8 read/aggregate/reverse-lookup paths (`/api/items?ids=`, `/api/items/:id`, `/related`, `/api/stats`, `/rss.xml` & `/api/rss`, `/api/hot`, `/api/digests/:date` w/ live text recomputation including weekly hot words, and `external/index.ts` `attachExisting`). |
| Resolved (dev, PR #11) | Rate-Limit Bypass & SSE Cap | `/api/external/search` now uses `clientAddress(c)`, runs on dedicated `ConcurrencyPool` (6 global / 2 per-IP, exempted from 16-slot `inFlight`), with `server.requestTimeout = 60_000` and 45s `searchExternal` `AbortSignal` deadline. |
| Resolved (dev, PR #11) | Frontend Search Bugs (3) | Fixed `SearchPage.tsx` dead JSX, `useExternalSearch.ts` named `event: "error"`, and `navigation.ts`/`App.tsx` `#search?q=` preservation; covered by zero-dep `tsImport` + `react-dom/server` tests (`ADR-0010`). |
| Resolved (dev) | CI & Test Hygiene | Resolved via `.github/workflows/dev-ci.yml` (Node 24, ~35s), `config.ts`/`db.ts` test circuit breaker, `tests/score.test.ts` `:memory:` fix, `tests/fork-drift-guard.test.ts`, and `.githooks/pre-commit` (`ADR-0008`). |
| Resolved (dev, PR #17) | Core Seams & P1 Hardening | Converged 5-file/8-site classification into `src/server/enrich/finalize.ts`; converged `user-push.ts` onto in-place `push.ts` exports + `batchIntervalMin=0` guard; fixed `ai-dedup.ts` `rootSelf` orphan cluster & `alias.ts` multi-key `refreshTitleAliasMap()`; mapped `nga-carpool`/`nga-trade` in `cookie-store.ts`; added 4-table zero-schema cleanup in `retention.ts`; added 60s `getBuildInfo()` cache + invalidation in `updater.ts` (`ADR-0011`). |
| Deferred (Out of Scope) | Low-Priority Legacy | `cookie-store.ts` plaintext cookie storage (deferred per `ADR-0011`, selfhost-first); unused legacy scripts `scripts/backfill-mergekey.ts` & `scripts/review-strict.ts` (`./src/...` imports). |

## 4. Test Seams & Coverage Blind Spots

- **Working Seams**: `node:test` + `:memory:` `node:sqlite` + Hono `app.request()` + `egress-guard.ts` / `http.ts` dual-transport (`node` & `curl`) DI (`resolver`, `transport`) + `visibility.ts` policy seam + `enrich/finalize.ts` pure finalization seam + `push.ts` in-place policy & `resetPushQueueForTests` seam + `updater.ts` `resetBuildInfoCacheForTest` seam + `crypto.ts` `resetCryptoCache` / `auth.ts` `registerAuthRoutes` / `flaresolverr.ts` `releaseFlareSession` + `Collector.collect(ctx)` stub `ctx.http` & loopback runner seam + `scripts/pw-collect.mjs` `createLoopbackHandler`/`startLoopbackServer({ port: 0 })` factory + zero-dep `.tsx` SSR testing inside plain `node --test` via `import { tsImport } from "tsx/esm/api"` + `react-dom/server` `renderToStaticMarkup`. Baseline: **46 files, 434 pass** (~14s; Spec 3 added 9 test files / +78 tests with zero prod-code edits; upstream v1.4.0 added 3 test files / +21 tests).
- **Windows Worktree Gotcha**: When running parallel `git worktree` checkouts under `.worktrees/` (git-excluded via `.git/info/exclude`), link dependencies at zero disk cost with `cmd /c mklink /J "<wt>\node_modules" "d:\APP\freebie-radar\node_modules"`, and ALWAYS remove the junction first (`cmd /c rmdir "<wt>\node_modules"`) before `git worktree remove`.
- **Remaining Uncovered Subsystems (Intentionally Deferred per ADR-0009 / ADR-0010)**: Large interactive React admin/view panels (excluding covered `SearchPage.tsx`, `AdminGate.tsx`, `WorkspaceScope.tsx`, `ItemClassificationEditor.tsx`, `useExternalSearch.ts`, `navigation.ts`, `session.ts`, `auth.ts`, `feedQuery.ts`, `i18n.ts`, `sources.ts`, `theme.ts`) and login-site local helper `src/server/local/*`.

## 5. Known Upstream Doc Drift (Do Not Trust Blindly)

Upstream `docs/` and `README*.md` contain **22 verified drifts** against v1.3.0 code. Always verify against `src/` before relying on upstream prose:
- **Categories**: Code has **26** (`src/shared/taxonomy.ts`); `README.md`, `docs/features.md`, `docs/push.md`, `docs/index.md` still claim 28 (or 27 in `README.ja.md`).
- **Fixed Categories**: `CHANGELOG.md` and `docs/ops/2026-11-24-分类与源治理.md` claim `linuxdo-resource` dropped `fixedCategory: pan` and NGA sources became `fixedCategory`, but `SEEDS` (`collectors/index.ts:56`) and `db.ts` v30 still set `linuxdo-resource` to `pan`.
- **AI / Prompt Sync**: `docs/ai.md` duplicates `## 云端提示词` twice and claims `If-None-Match` ETag sync (removed in `prompt-sync.ts:58-61`).
- **Env Defaults**: `docs/deploy.md` misstates defaults for `ADMIN_TOKEN` (fail-closed 403 in prod/Docker/public, not open), `HOST` (`127.0.0.1` in code), `PROMPT_SYNC_MINUTES` (`10` in code), and omits `COLLECT_CRON` being a no-op.
- **Push & Obtain**: `docs/push.md` misstates `aiFallbackMode` (`rule_fallback`), `instantScore` (`70`), `obtainModes` (`["free"]`), and table name (`user_push_configs`, not `user_push_settings`); `docs/obtain.md` still says `verified` allows only `free` (code allows `free,conditional`).
- **Schema & v1.3.0**: Actual migrations = **33** (docs say v32); `README.en.md`, `README.ja.md`, `PRODUCT.md`, `DESIGN.md`, `docs/workspace-architecture.md`, and `docs/security.md` predate v1.3.0 External Search & Plugin Store.
