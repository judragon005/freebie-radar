# 容器端 curl 優先 HTTP 傳輸與登入態三軌採集邊界

因 Node 內建 `undici` 的 TLS 指紋易遭 Cloudflare 攔截 403，HTTP 傳輸層於啟動時偵測 `curl` 並優先以子進程發起請求，僅在未達逾時門檻的快速失敗時回退 `fetch`（避免雙倍逾時放大）。需登入態的社群網站（知乎、小紅書、小黑盒）則刻意不與主程序共用瀏覽器，拆為 VPS 無頭執行器、本機回環助手與本機 CDP 三種模式，確保使用者 Cookie 可依信任邊界選擇留在本機或獨立執行器。

## Considered Options

- **主容器內建 Playwright Chromium 常駐**：單一 Chromium 即耗 300MB+ 記憶體，直接擊穿 `256m` 容器限額。
- **全面改用 `fetch` 搭配 FlareSolverr**：FlareSolverr 延遲與記憶體成本過高，僅適合作為少數站點的降級通道。

## Consequences

- `curl` 路徑與 `fetch` 路徑跨平台行為並不完全對稱（`curl` 丟棄除 `content-type` 外的回應標頭且忽略自訂 User-Agent）。
- 三套登入態採集實作目前重複維護 DOM 選擇器且能力已漂移；本機回環助手涉及跨域與鑑權風險，後續必須收斂安全邊界。
