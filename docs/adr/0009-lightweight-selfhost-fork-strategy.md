# 輕量緊跟上游與 selfhost 優先之 Fork 演進策略

本 Fork（`judragon005/freebie-radar`）之 `dev` 分支定錨為「**輕量補丁 + 定期合併 `upstream/main`**」模式，目標以 `selfhost` 自建單人／小圈運行（單檔 `node:sqlite`、零外部 DB/Redis）為主，保留 v1.3.0 **External Provider（外部檢索源）** 為核心能力，暫不啟用知乎／小紅書／小黑盒三軌登入態爬蟲。

## Considered Options

- **深度獨立分叉（Hard Fork）並大拆 God-File／改寫上游 22 處過期文件**：能徹底重整模組邊界，但將喪失低成本吸收上游 116+ **Source（採集源）** 更新的紅利，且每次同步必爆大面積衝突。
- **全面投入公開多用戶站（`public`）與登入態三站維運**：超出自用實需，稀釋首波穩定性與安全加固火力。

## Consequences

- 嚴禁大範圍拆改 `routes.ts`/`App.tsx` 或修改上游 22 處過期文件；新能力與加固優先以獨立模組或最小手術補丁落地，通用 Bug 修復保持乾淨 commit 以保留選擇性回推 `upstream` PR 之彈性。
- 首波聚焦安全與精準度加固（外部檢索 3 Bug、SSRF 治理、5 處分類終態漂移與去重修復）；自訂來源、繁體中文化與公開多租戶營運擴展延後至後續迭代。
