# Codebase Map & Seam Reference (v1.3.0 Baseline)

> Disclosed reference for agents exploring `freebie-radar`. Load on demand when modifying architecture, seams, security boundaries, tests, or upstream docs. Canonical domain terms live in `GLOSSARY.md`; hard-to-reverse decisions live in `docs/adr/0001..0007`.

## 1. Subsystem Topology & Primary Entrypoints

| Subsystem | Key Files | Verified Scope |
|---|---|---|
| Runtime / HTTP | `src/server/index.ts`, `src/server/routes.ts` (2,401L), `src/server/config.ts`, `src/server/security.ts` | Hono 4.9 + Node >=22.5 (Docker Node 24); 116 endpoints (105 in `routes.ts`, 10 in `auth.ts`, `/health`); 16 in-flight cap; 10s anonymous public cache |
| Storage | `src/server/db.ts` (655L), `src/server/migrate.ts` | `node:sqlite` WAL (`busy_timeout=20000`, `cache_size=-8000`, `mmap_size=0`); 22 tables, 30 unique indexes, 3 manual-override triggers, 0 FTS5, 33 sequential migrations (no per-step tx) |
| Shared Contracts | `src/shared/taxonomy.ts`, `channel-query.ts`, `source-classification.ts`, `ai-protocol.ts` | 26 categories (5 groups), 6 `ContentKind`, 6 `ObtainMode`, 8 `CHANNELS` vs 13 `channel-query` presets, `AiProtocol = "" \| "response"` |
| Enrich & AI | `src/server/enrich/*.ts` (21 files), `src/server/ai-admin.ts` (527L) | Deterministic `enrichItem` → `persist` + `TitleAlias` → `dispatchFresh` (`wait_ai`/`instant_first`) → `ai-queue` (in-memory max 500) → `enforceFreebieEvidence` → `shouldQueueForReview` → `ai-dedup` (`canonical_id`) |
| Collectors | `src/server/collectors/*.ts` (20 files), `src/server/http.ts`, `flaresolverr.ts`, `cookie-store.ts`, `local/cdp.ts` | 18 drivers, 116 built-in `SEEDS` (67 enabled, 49 disabled); `curl`-first HTTP; FlareSolverr 90s idle destroy; 3-way login-site scrapers (`vps-cookie-runner.py`, `pw-collect.mjs`, `local/cdp.ts`) |
| Delivery & Jobs | `src/server/push.ts` (1,387L), `user-push.ts` (1,117L), `telegram.ts`, `webhook.ts`, `rss.ts`, `digest.ts`, `hot.ts`, `cron.ts`, `retention.ts`, `updater.ts` | Global push (in-memory queue, TG only, AI dedup) vs User push (SQLite `user_push_deliveries`, TG + SSRF-hardened Webhook, no AI dedup); `COLLECT_CRON` is wired to a no-op (sources use `interval_sec`) |
| Auth & Multi-Tenant | `src/server/auth.ts` (644L), `access.ts`, `crypto.ts` | `selfhost` vs `public` (`user_*` 10 tables); LINUX DO + GitHub OAuth (negative `linuxdo_id`); AES-256-GCM for user bot token; `ADMIN_TOKEN` + `ADMIN_HOSTS` strictly orthogonal to OAuth |
| External Search (v1.3.0) | `src/server/external/*.ts` (7 files) | Ephemeral SSE fan-out + 6h `external_cache`; 13 catalog entries (3 code built-ins `searchgal`/`pansou`/`searxng` + 10 declarative `GenericSpec`); read-only `url_key` match fills `existingItemId`, never writes `items` |
| Frontend Web | `src/web/src/App.tsx` (2,007L), 28 `components/*.tsx`, `lib/*.ts`, `lib/i18n/en/*.ts` (11 slices) | React 19 + Tailwind v4; 0 Router, 0 Context; Hash = Tab, Search = Feed/Workspace; 8 `React.lazy` panels; `zh`/`en` only (no `ja`) |

## 2. God-Files & Leaky Seams (Refactors to Scope Carefully)

1. **5-site Final Classification Drift**: The 8-step finalization chain (`resolveKind` → `enforceFreebieEvidence` → `isSharedResource` → `demoteOfflineCategory` → `demoteEditorialGoods` → `categoryForSource` → `applyManualClassification` → `shouldQueueForReview` → `calibrateScoreByObtain`) is copy-pasted with drift across `enrich/index.ts`, `collectors/index.ts`, `enrich/ai-queue.ts`, `ai-admin.ts` (`backfillAi` & `reclassifyStoredItems`), and `cli.ts`. Only `ai-queue.ts` triggers `status='review'`; `reclassifyStoredItems` and `cli.ts` omit `demoteEditorialGoods`; `backfillAi` omits `content` and AI `tags`.
2. **Global vs User Push Duplication**: `push.ts` (1,387L) and `user-push.ts` (1,117L) duplicate route matching and preview logic; `user-push.ts` `matchRoute` omits `maxPrice` checks and lacks AI semantic dedup.
3. **Top Oversized Modules**: `routes.ts` (2,401L), `App.tsx` (2,007L), `PushPanel.tsx` (1,707L), `OpsPanel.tsx` (1,702L), `push.ts` (1,387L), `AiPanel.tsx` (1,256L), `user-push.ts` (1,117L), `ItemView.tsx` (1,027L), `collectors/index.ts` (1,001L).
4. **Module-Load Singletons Blocking Test Seams**: `config.ts` freezes env vars on import; `http.ts` freezes `CURL_OK` on import; `routes.ts` (`clusterIndexCache`, `regexBlockCache`, `externalQuota`), `push.ts` (`queue`), `hot.ts`, `flaresolverr.ts`, and `user-push.ts` lack state reset hooks.

## 3. Verified Defect & Security Radar (v1.3.0 Baseline)

| Severity | Area | Verified Finding & Exact Location |
|---|---|---|
| P0 | Local Loopback RCE/Exfil | `scripts/pw-collect.mjs:333-390` (`127.0.0.1:18789`) sets `Access-Control-Allow-Origin: *`, accepts unauthenticated `GET /collect?server=...&token=...`, and has reflected XSS in `renderHtml`. |
| P0 | External & Custom SSRF | Only `src/server/webhook.ts` pins DNS + blocks private IPs. `external/generic.ts:68-81` (allows `magnet:`/`ed2k:`), `routes.ts:2281-2285` (`/api/external/providers/import` URL), custom RSS, and `test-runner` lack SSRF/redirect guards. |
| P0 | Public-Mode Isolation Bypass | `GUEST_HIDDEN_CATEGORIES` (`pan`/`course`) is bypassed in `routes.ts:757-765` (`?ids=`), `routes.ts:920-932` (`/api/items/:id`), `routes.ts:859-891` (`/related`), `routes.ts:1365-1374` (`/api/stats`), and `routes.ts:2191-2207` (`/rss.xml` hardcodes `publicMode: false`, leaking `status=ignored`). |
| P0 | Rate-Limit Bypass & SSE Cap | `routes.ts:2329-2331` trusts raw `x-forwarded-for` without `config.trustProxy`; SSE holds global 16 `inFlight` slots; `server/index.ts:154` `requestTimeout=30s` cuts off `searchgal` (up to 75s). |
| P0 | Frontend Search Bugs (3) | `SearchPage.tsx:165-187` nests `{finished}` inside `{running}` (dead JSX); `useExternalSearch.ts:59-76` misses named SSE `event: "error"`; `App.tsx:603-609` overwrites `#search?q=` with bare `#search`. |
| Resolved (dev) | CI & Test Hygiene | Resolved via `.github/workflows/dev-ci.yml` (Node 24, `dev` trigger), `config.ts`/`db.ts` test circuit breaker, `tests/score.test.ts` `:memory:` fix, `tests/fork-drift-guard.test.ts`, and `.githooks/pre-commit` (see `docs/adr/0008`). |
| P1 | Dedup / Scheduler / Leaks | `ai-dedup.ts:82` `linkCanonicalCluster` omits `rootSelf`; `alias.ts:51-82` skips `refreshTitleAliasMap()` on multi-key learn; `updater.ts:49-62` spawns 4 `git` procs per `/health`; `retention.ts` omits `runs`, `user_push_logs`, `user_push_deliveries`, `external_cache`; `cookie-store.ts` stores raw cookies in plaintext; `cookie-store.ts:58-64` misses `nga-carpool`/`nga-trade`; `scripts/backfill-mergekey.ts` & `review-strict.ts` have broken `./src/...` imports. |

## 4. Test Seams & Coverage Blind Spots

- **Working Seams**: `node:test` + `:memory:` `node:sqlite` + Hono `app.request()` + `webhook.ts` DI (`resolver`, `allowPrivate`). Baseline: 24 files, 257 pass (~9.1s).
- **Zero-Coverage Subsystems**: `src/server/external/*` (all 7 files + 11 routes), all 29 React UI files, 12 collectors (`bsky`, `cheapshark`, `epic`, `gamerpower`, `github`, `gog`, `linuxdo`, `mock`, `steam`, `telegram`, `v2ex`, `cookie`), `retention.ts` delete execution, `updater.ts`, `auth.ts` OAuth/bootstrap/reset, `access.ts`, `http.ts`, `flaresolverr.ts`, `telegram.ts`, `crypto.ts`, `cron.ts`, `local/*`, `enrich/codes.ts`, `enrich/prompt-sync.ts`.

## 5. Known Upstream Doc Drift (Do Not Trust Blindly)

Upstream `docs/` and `README*.md` contain **22 verified drifts** against v1.3.0 code. Always verify against `src/` before relying on upstream prose:
- **Categories**: Code has **26** (`src/shared/taxonomy.ts`); `README.md`, `docs/features.md`, `docs/push.md`, `docs/index.md` still claim 28 (or 27 in `README.ja.md`).
- **Fixed Categories**: `CHANGELOG.md` and `docs/ops/2026-11-24-分类与源治理.md` claim `linuxdo-resource` dropped `fixedCategory: pan` and NGA sources became `fixedCategory`, but `SEEDS` (`collectors/index.ts:56`) and `db.ts` v30 still set `linuxdo-resource` to `pan`.
- **AI / Prompt Sync**: `docs/ai.md` duplicates `## 云端提示词` twice and claims `If-None-Match` ETag sync (removed in `prompt-sync.ts:58-61`).
- **Env Defaults**: `docs/deploy.md` misstates defaults for `ADMIN_TOKEN` (fail-closed 403 in prod/Docker/public, not open), `HOST` (`127.0.0.1` in code), `PROMPT_SYNC_MINUTES` (`10` in code), and omits `COLLECT_CRON` being a no-op.
- **Push & Obtain**: `docs/push.md` misstates `aiFallbackMode` (`rule_fallback`), `instantScore` (`70`), `obtainModes` (`["free"]`), and table name (`user_push_configs`, not `user_push_settings`); `docs/obtain.md` still says `verified` allows only `free` (code allows `free,conditional`).
- **Schema & v1.3.0**: Actual migrations = **33** (docs say v32); `README.en.md`, `README.ja.md`, `PRODUCT.md`, `DESIGN.md`, `docs/workspace-architecture.md`, and `docs/security.md` predate v1.3.0 External Search & Plugin Store.
