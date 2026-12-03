# Fork 專屬 CI 隔離、測試環境物理斷路器與零依賴本地 Hook

為了保護 `dev` 整合分支同時對 `upstream/main` 維持零合併衝突，新增獨立工作流 `.github/workflows/dev-ci.yml`（對齊生產 `Dockerfile` 之 Node 24、執行型別/測試/前端/文件建置與 Drift Guard，並以告警模式監控 `i18n:check`），不修改上游 `ci.yml` 與 `action.yml`。同時於 `config.ts` 與 `db.ts` 植入 `NODE_TEST_CONTEXT` 物理斷路器，在測試期禁讀本機 `.env` 並拒開工作區磁碟資料庫（僅放行 `:memory:` 與 `os.tmpdir()`），輔以零依賴 `.githooks/pre-commit` 本地阻斷 `main` 誤提交。

## Considered Options

- **直接修改上游 `ci.yml` 並導入 Husky + Prettier**：每次同步 `upstream/main` 皆須解 CI 與整倉格式化衝突，維護成本過高。
- **僅靠各測試檔手動設定 `:memory:`**：已被 `score.test.ts` 證實容易遺漏並靜默寫入 `data/radar.db`，且無法阻擋靜態導入洩漏本機 `.env`。

## Consequences

- `main` 同步保持零 CI 檔案衝突；未來測試若忘設 `:memory:` 將於 `getDb()` 立刻失敗且寫入 0 bytes 至磁碟。
- 開發者於新 clone 啟用本地防誤提交鉤子需執行一次 `git config --local core.hooksPath .githooks`。
