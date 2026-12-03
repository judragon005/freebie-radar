# 🛠️ Matt Pocock Agent Skills (繁體中文版)

本目錄已完整導入並建置 **Matt Pocock Agent Skills** 官方最新版之 **31 個穩定版技能**，採用 `中文 (Original English)` 雙語標註格式，並已對齊本專案（`judragon005/freebie-radar`）之 **GitHub Issues + `dev` 第二分支** 協作規約（詳見根目錄 [AGENTS.md](../../AGENTS.md) 與 [docs/agents/](../../docs/agents/)）。

> **設計哲學**：透過嚴謹的邊界對齊、決策尋路、測試縫隙（Test Seams）與自動化審查門禁，杜絕盲目編碼（Vibe Coding），並以事後回顧（`/retro`）持續強化專案環境與護欄。

---

## 📂 安裝技能檔案清單（31 個穩定版技能）

### 🛠️ 工程開發 (`.agents/skills/engineering/` - 20 個技能)
- [ask-matt](./engineering/ask-matt/SKILL.md) — 諮詢 Matt Pocock 思維 (Ask Matt)
- [code-review](./engineering/code-review/SKILL.md) — 程式碼審查 (Code Review)
- [codebase-design](./engineering/codebase-design/SKILL.md) — 程式碼庫架構設計 (Codebase Design)
- [diagnosing-bugs](./engineering/diagnosing-bugs/SKILL.md) — 錯誤診斷與排錯 (Diagnosing Bugs)
- [domain-modeling](./engineering/domain-modeling/SKILL.md) — 領域模型建構 (Domain Modeling)
- [grill-with-docs](./engineering/grill-with-docs/SKILL.md) — 結合文件進行深度審視 (Grill with Docs)
- [implement](./engineering/implement/SKILL.md) — 單一票券實作 (Implement)
- [implement-spec](./engineering/implement-spec/SKILL.md) — 全規格任務圖併發實作 (Implement Spec)
- [improve-codebase-architecture](./engineering/improve-codebase-architecture/SKILL.md) — 改善程式碼庫架構 (Improve Codebase Architecture)
- [pr](./engineering/pr/SKILL.md) — 標準化 PR 內容與風險揭露 (Pull Request)
- [prototype](./engineering/prototype/SKILL.md) — 快速原型開發 (Prototype)
- [research](./engineering/research/SKILL.md) — 技術調研 (Research)
- [retro](./engineering/retro/SKILL.md) — 會話回顧與環境強化 (Retrospective)
- [setup-matt-pocock-skills](./engineering/setup-matt-pocock-skills/SKILL.md) — 初始化技能庫設定 (Setup Skills)
- [tdd](./engineering/tdd/SKILL.md) — 測試驅動開發 (Test-Driven Development)
- [to-spec](./engineering/to-spec/SKILL.md) — 轉化為需求規格 (To Spec)
- [to-tickets](./engineering/to-tickets/SKILL.md) — 轉化為任務依賴圖票券 (To Tickets)
- [triage](./engineering/triage/SKILL.md) — 任務分類與分流 (Triage)
- [wayfinder](./engineering/wayfinder/SKILL.md) — 決策地圖尋路 (Wayfinder)
- [wizard](./engineering/wizard/SKILL.md) — 人機互動腳本精靈 (Interactive Wizard)

### ⚡ 生產力與對齊 (`.agents/skills/productivity/` - 7 個技能)
- [grill-me](./productivity/grill-me/SKILL.md) — 方案高強度拷問 (Grill Me)
- [grilling](./productivity/grilling/SKILL.md) — 拷問面試工作流 (Grilling)
- [handoff](./productivity/handoff/SKILL.md) — 跨會話上下文交接 (Handoff)
- [teach](./productivity/teach/SKILL.md) — 概念教學 (Teach)
- [to-questionnaire](./productivity/to-questionnaire/SKILL.md) — 決策問卷化 (To Questionnaire)
- [wait-what](./productivity/wait-what/SKILL.md) — 溝通失準即時重構 (Wait What)
- [writing-for-agents](./productivity/writing-for-agents/SKILL.md) — 撰寫高觸發 Agent 文件與技能 (Writing for Agents)

### 📦 工具與輔助 (`.agents/skills/misc/` - 4 個技能)
- [git-guardrails-claude-code](./misc/git-guardrails-claude-code/SKILL.md) — Git 安全護欄 (Git Guardrails)
- [migrate-to-shoehorn](./misc/migrate-to-shoehorn/SKILL.md) — 遷移至 Shoehorn (Migrate to Shoehorn)
- [scaffold-exercises](./misc/scaffold-exercises/SKILL.md) — 腳手架練習生成 (Scaffold Exercises)
- [setup-pre-commit](./misc/setup-pre-commit/SKILL.md) — 設定 Pre-commit 檢查 (Setup Pre-commit)

---

## 🚀 快速呼叫指引 (Quick Start Guide)

- **專案初始化／重設**：`/setup-matt-pocock-skills`
- **跨會話大型模糊需求**：`/wayfinder`（先解清決策地圖，不急著寫碼）
- **需求拷問與領域建模**：`/grill-with-docs`（或輕量版 `/grill-me`）
- **規格化與拆票**：`/to-spec` → `/to-tickets` → `/triage`
- **實作開發**：單張票券用 `/implement`（內嵌 `/tdd`）；整份規格多票依賴圖用 `/implement-spec`
- **審查與交付**：`/code-review` → `/pr`（目標分支鎖定 `--base dev`）→ `/retro`

---

## 💡 專案適配使用建議 (Adaptation & Usage Recommendations)

1. **雙分支紀律（Fork 保護）**：`main` 僅用於乾淨同步原作者 `upstream/main`（`ZiChuanLan/freebie-radar`）；所有功能分支、審查比對與 `/pr` 合併一律以 `dev` 為基底（`--base dev`）。
2. **Issue 追蹤對齊**：本專案已鎖定 `judragon005/freebie-radar` 的 GitHub Issues（`gh repo set-default` 已固定），`/wayfinder`、`/to-spec`、`/to-tickets` 與 `/triage` 皆直接讀寫該倉儲之 Issue 與原生依賴關係。
3. **防範 Vibe Coding**：大型或陌生領域先跑 `/wayfinder` 繪製決策地圖；明確需求先跑 `/grill-with-docs` 逼出隱性假設、建立 `GLOSSARY.md` 與 ADR 後再拆票。
4. **遵守縫隙（Seam）測試**：使用 `/tdd` 時只在公開介面切片測試，不鎖定私有內部實作細節。
5. **長會話防禦與人機邊界**：會話過長時隨時用 `/handoff` 產出精準交接點再換新視窗；涉及金鑰、雲端後台或一次性遷移等僅人類可執行步驟，改用 `/wizard` 生成互動腳本。

---

## 🔄 閉環工作流程建議 (Closed-Loop Workflow Blueprint)

```mermaid
flowchart TD
    A["1. 初始化配置 /setup-matt-pocock-skills"] --> B{"需求清晰度分流"}
    B -->|"跨會話模糊／大型議題"| W["2a. 決策地圖尋路 /wayfinder"]
    W --> C["2b. 文件驅動深度拷問 /grill-with-docs"]
    B -->|"單會話可對齊需求"| C
    C --> D["3. 產出規格 /to-spec"]
    D --> E["4. 建立依賴圖票券 /to-tickets & /triage"]
    E --> F{"實作規模分流"}
    F -->|"單一票券"| G1["5a. 單票實作 /implement (含 /tdd)"]
    F -->|"整份規格多票圖"| G2["5b. Worktree 併發編排 /implement-spec (含 /tdd)"]
    G1 --> H["6. 雙軸程式碼審查 /code-review"]
    G2 --> H
    H -->|"審查未通過"| F
    H -->|"審查通過"| I["7. 標準化交付 /pr (--base dev)"]
    I --> J["8. 會話回顧與環境強化 /retro (連動 /writing-for-agents)"]
    J -.->|"沉澱指標與門禁至 AGENTS.md / CI"| B
```

### 工作流階段解析：

1. **初始化階段 (Alignment)**：執行 `/setup-matt-pocock-skills` 綁定 GitHub Issues（`judragon005/freebie-radar`）、Triage 標籤與領域文件規則（僅首次或變更追蹤器時執行）。
2. **尋路與拷問階段 (Wayfinding & Grilling)**：大型未知議題先以 `/wayfinder` 透過決策票券釐清方向；收斂後執行 `/grill-with-docs` 精準鎖定領域詞彙（`GLOSSARY.md`）與架構決策（`docs/adr/`）。
3. **規格與依賴圖階段 (Specification & Triage)**：執行 `/to-spec` 產出具備驗收邊界與測試接縫的規格，接著由 `/to-tickets` 拆解為具阻塞依賴（Task Graph）的 GitHub Issues，並經 `/triage` 分流標記。
4. **實作與驗證階段 (Implementation & Gate)**：
   - **單一票券**：呼叫 `/implement` 搭配 `/tdd`（紅-綠-重構切片）完成後進入 `/code-review`。
   - **整份規格**：呼叫 `/implement-spec` 依任務前沿（Frontier）以獨立 worktree 子代理併發執行 `/tdd`，全數合併後自動觸發 `/code-review` 進行「標準 (Standards)」與「規格 (Spec)」雙軸審查。
5. **交付與反哺閉環階段 (Delivery & Retrospective)**：審查通過後透過 `/pr` 產出含變更摘要、前後實證與風險評估的 PR 並合併至 `dev`；最後執行 `/retro`（自動呼叫 `/writing-for-agents`），將本次開發踩坑沉澱為 `AGENTS.md` 路由指標、`CODING_STANDARDS.md` 或自動化檢查門禁，真正閉環反哺下一輪開發。

### 跨階段隨選輔助工具（不綁定單一節點）
- `/handoff`：長會話 Token 緊繃或切換視窗前，產生無損交接脈絡。
- `/wizard`：需要人類執行外部金鑰設定、雲端後台操作或一次性切換時，產出逐步互動腳本。
- `/diagnosing-bugs`：遇到線上或測試異常時，執行人機協同根因排錯。
- `/wait-what`／`/to-questionnaire`：對話訊號失準時即時重構表達，或將多選決策轉為結構化問卷。
