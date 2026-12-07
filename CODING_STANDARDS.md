# Coding Standards (Review-Time Judgement Calls)

Loaded automatically by `/code-review` (Standards axis). Mechanical rules (typecheck, `:memory:` DB isolation, `curl --data-raw`, no raw `x-forwarded-for`, ADR numbering, `i18n:check` zero-regression) are enforced deterministically by `tests/fork-drift-guard.test.ts`; this file holds only cross-file judgement calls.

## 1. Cross-Tenant Config Isolation (`public` vs `selfhost`)

- Keep admin/selfhost environment allowlists (`PRIVATE_EGRESS_HOSTS`, `COOKIE_RUNNER_URL`, `WEBHOOK_ALLOW_PRIVATE`) strictly isolated from `public`-mode end-user paths (`webhook.ts`, `user-push.ts`, `/api/me/*`).
- Preserve strict orthogonality between OAuth user sessions and `ADMIN_TOKEN` (`ADR-0002`); never let an end-user route inherit server-side trust just because the deployment also runs internal selfhost services.

## 2. Cross-Viewer Cache & Derived-Payload Isolation

- Any in-memory or SQLite cache shared across viewers (hot reports, `external_cache`, public HTTP cache, stored digest payloads) must either partition keys by `visibility.cacheKey` or strip/recompute viewer-specific fields (`existingItemId`, weekly hot keywords, filtered counts) on every read.
- Verify both viewer orders (privileged viewer populates cache first → guest reads second, and guest first → privileged second) plus legacy dirty cache rows.

## 3. Dual-Transport Security Symmetry (`curl` vs Node)

- Whenever a security policy applies across both `curl` and Node `http`/`https`, normalize hostnames (e.g., strip trailing dots) before URL serialization and `--resolve` pinning so both transports enforce identical DNS pinning, hop-by-hop redirect re-validation, cross-origin sensitive-header stripping, and proxy bypass semantics.

## 4. Low-Conflict Fork Minimalism (`ADR-0009` / `ADR-0011`)

- Keep edits to upstream God-Files (`routes.ts`, `App.tsx`, `collectors/index.ts`, `push.ts`, `OpsPanel.tsx`) to minimal thin delegations into new focused modules (`egress-guard.ts`, `visibility.ts`, `finalize.ts`).
- Consolidate repeated route/transport boilerplate (such as `viewerVisibility`, `execCurl`, `sendJson`) within the files touched by a change, and omit speculative parameters or hooks with zero callers.
- When splitting an authority or lifecycle ID set (e.g., `BUILTIN_SOURCE_IDS` vs `MANAGED_SOURCE_IDS`), audit every API serializer (`routes.ts`) and verify branch reachability in tests so security exemptions and UI delete-protection flags stay aligned.

## 5. Disabled-Schedule Queue Safety & Upstream Rule Freezing

- When a scheduled delivery interval is disabled (e.g., `batchIntervalMin === 0`), guard every enqueue path—including rate-limit `overflow` and preview deduper `markSeen`—so non-instant items neither leak into persistent `queued` rows that no scheduler will ever flush nor poison deduplication for subsequent instant items.
- When converging scattered call sites into a shared module (`finalize.ts`, `push.ts`), freeze existing upstream rule predicates (e.g., `isOfflineWorthy`) and existing test assertions unless a spec explicitly asks to change rule semantics.
