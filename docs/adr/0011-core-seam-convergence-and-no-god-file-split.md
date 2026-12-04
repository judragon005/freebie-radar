# 核心接縫深模組收斂、雙推播最小原地匯出與零主動拆解 God-File

延續輕量緊跟上游與 `selfhost` 優先策略（ADR-0009／0010），核心重構確立四項邊界：（1）將 5 檔 8 處終態分類漂移收斂至獨立純函式深模組 `src/server/enrich/finalize.ts`（**Classification Finalization（終態分類裁決）**），統一承載規則／語意模型／**Evidence Gate（白嫖證據閘）**／**Fixed Category（源固定分類）**／**Manual Classification（人工分類鎖定）** 優先序、**Review Quarantine（人工待複核隔離）** 狀態保護與 `items.ai` 雙寫契約，既有規則函式留守原檔位址、8 處採最小委派；（2）雙推播改由 `push.ts` 原地最小匯出共用過濾與決策純函式，由 `user-push.ts` 刪除重複副本以根治 `maxPrice`／`noise`／預覽拒因與 `batchIntervalMin=0` 漂移，保留各自投遞管線且個人端零新增 LLM 語意去重呼叫；（3）零主動拆解 `routes.ts`、`App.tsx` 等千行 God-File，模組載入期單例僅於重構與測試實觸處按需補測試重置縫隙／DI；（4）登入態三軌 DOM 分叉正式列為不整併（Out of scope）。

## Considered Options

- **主動拆解 `routes.ts`／`App.tsx`、拆出獨立 `push-policy.ts` 並將雙推播合併為單一持久化引擎**：可徹底消除大檔與雙佇列，但在上游高異動檔案造成大面積合併衝突，且為暫不營運的 `public` 多用戶推播引入過度重寫債。
- **8 處分類漂移與 `user-push.ts` 僅就地零散修補不收斂**：短期 diff 最小，但每次新增分類閘門或調整推播路由皆會再度分裂漂移。

## Consequences

- 全部 AI 判決寫入路徑皆須經過 `shouldQueueForReview`，且重抓更新與 `cli reclassify` 永久保留 `status='review'` 與 `status='ignored'` 不得靜默洗回 `'active'`；存在 **Manual Classification（人工分類鎖定）** 時攤平欄位採人工覆寫值、`items.ai` 保留自動終態以供追溯。
- 周邊 P1 結構修復（`ai-dedup` 孤兒簇、`alias` 快取刷新、NGA 兩源 Cookie 映射、`retention` 4 表零 Schema 清理與 `updater` 60s 進程快取）獨立切分為 Spec 2（S1→S4），排於首波 P0（Spec 1）之後依序落地並維持單切片可回推上游。
