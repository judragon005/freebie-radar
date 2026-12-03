# 前端零 Router / 零 Context 雙軌 URL 狀態機與中文原文即 Key i18n

為維持極小前端依賴體積與零框架鎖定，前端不引入第三方 Router、全域狀態庫或 React Context：以 URL Hash 控制頁籤、Search Query 控制列表篩選與 **Workspace Scope（工作台作用域）**，透過 2 個 `useSyncExternalStore` 與頂層 props 傳遞狀態；**UI Locale（介面語系）** 直接以中文原文作為鍵名查英文切片詞典，切換語系時採整頁重載避開模組頂層常數重算。

## Considered Options

- **引入 React Router + Zustand + i18next**：可緩解 props drilling 與 URL 同步競態，但會增加依賴與升級成本，對原單人工具台屬過度架構。

## Consequences

- 狀態集中導致主殼層與設定面板膨脹為超過千行的巨型元件，且 Hash 與 Search 同步 effect 容易互相覆寫（例如切往外部檢索頁時抹除查詢參數）。
- 新增 UI 中文文案必須同步維護英文詞典並通過 `i18n:check`，但前端目前完全缺乏元件級 DOM/E2E 自動化測試。
