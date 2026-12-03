# 出口私網白名單契約、SSE 連線隔離與零新依賴前端測試邊界

為收斂首波 P0 安全加固與外部檢索穩定性，系統確立三項防禦邊界：（1）所有可配置／外部出口面（**External Provider（外部檢索源）**、源匯入、自訂 RSS、Cookie 執行器測試與 Webhook）在 `public` 與 `selfhost` 模式下預設皆阻斷私網／回環與雲端 Metadata（`169.254.169.254`／`fd00:ec2::254`），僅放行由環境變數 `PRIVATE_EGRESS_HOSTS`（不可經 Web UI 改寫）宣告之本機自建服務，並繞過 `HTTP(S)_PROXY` 直連；（2）外部檢索 SSE 脫離全站 16 槽短請求併發池，改採獨立 SSE 併發上限（全站 6／單客端 2）與 45 秒總體逾時紅線；（3）前端外部檢索與導航回歸測試全面沿用 `node:test` 與既有 `react-dom/server`，不引入 Vitest／jsdom 或重型 CI 瀏覽器 E2E。

## Considered Options

- **`selfhost` 全面放行私網出口**：省去填寫白名單步驟，但匯入惡意第三方插件 JSON 或自訂 RSS 即可探測本機敏感埠與雲端 Metadata，風險不可接受。
- **引進 Vitest + jsdom 或常態 Playwright UI E2E**：覆蓋完整 DOM 互動，但引入額外測試框架與瀏覽器下載債，破壞現行 ~35 秒輕量 CI 與低上游衝突策略（ADR-0008／0009）。

## Consequences

- 116 個程式碼內建 `SEEDS` 採集源不經此私網守衛，避免誤殺既有代理與 CDN 路徑；`COOKIE_RUNNER_URL` 僅對執行器與 Cookie 採集隱式放行，`WEBHOOK_ALLOW_PRIVATE` 維持向後相容。
- 公開站 **Guest Visibility（訪客可見邊界）** 與非活躍狀態隔離統一收口至全部 8 條讀取／彙整／交叉反查路徑；`pw-collect.mjs` 採本機表單配對金鑰與鎖定目標伺服器加固，零修改 `OpsPanel.tsx`。
