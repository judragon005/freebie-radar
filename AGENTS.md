## Branching & Fork Discipline

- Mirror `upstream/main` (`ZiChuanLan/freebie-radar`) cleanly on `main`; keep all custom work off `main`.
- Integrate all custom development on `dev`: branch from `dev`, diff reviews against `dev`, and target PRs with `--base dev`.
- Confirm `gh repo view --json nameWithOwner` returns `judragon005/freebie-radar` before creating any issue or PR.

## Hard Invariants

- **Test isolation**: Set `process.env.DATABASE_PATH = ":memory:"` before importing `src/server/db.ts` in tests so local disk databases remain untouched.
- **External search isolation**: Keep **External Hit** results strictly outside `items`; only read-only `url_key` lookup to populate `existingItemId` is permitted.
- **Public-mode multi-tenancy**: Enforce `publicMode` and `GUEST_HIDDEN_CATEGORIES` on every item list, detail, related, stats, digest, and RSS query path; keep OAuth sessions strictly orthogonal to `ADMIN_TOKEN`.
- **Classification precedence**: Preserve **Manual Classification** (enforced by SQLite triggers) > **Fixed Category** > **Evidence Gate** > AI verdict > keyword rules; update `items.ai` JSON and flattened columns together.
- **Taxonomy & UI truth**: Treat `src/shared/taxonomy.ts` (26 categories) and `src/shared/channel-query.ts` as authoritative over upstream prose docs, which carry verified v1.3.0 drift.

## Context Pointers (Load Only When Relevant)

- **Domain vocabulary & architectural decisions** (before naming concepts, writing specs, or changing architecture): read `GLOSSARY.md` and relevant `docs/adr/0001..0011`. Rules in `docs/agents/domain.md`.
- **Codebase seams, God-Files, verified P0/P1 defects, test gaps, Windows worktree rules & upstream doc drift** (before refactoring, fixing security/isolation bugs, adding tests, or creating/removing `.worktrees/`): read `docs/agents/codebase-map.md`.
- **GitHub Issues, native dependencies & `/wayfinder` operations** (before creating, claiming, or linking issues): read `docs/agents/issue-tracker.md`.
- **Issue triage labels** (canonical 5-label mapping): read `docs/agents/triage-labels.md`.
- **Matt Pocock skills catalog & closed-loop workflow**: read `.agents/skills/README.md`.
