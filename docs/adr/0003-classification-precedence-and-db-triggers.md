# 分類優先權與 SQLite 觸發器鎖定人工分類覆寫

條目分類採五級確定優先序：**Manual Classification（人工分類鎖定） > Fixed Category（源固定分類） > Evidence Gate（白嫖證據閘） > 語意模型判決 > 關鍵字規則**。由於多條路徑（即時採集、AI 回填、CLI 重分類）皆直接寫入資料庫，因此以三支 SQLite Trigger 在資料庫層強制還原人工覆寫值，並將高頻篩選欄位自 JSON 攤平為獨立索引欄。

## Considered Options

- **僅在應用層統一套用人工覆寫**：無法防範維運腳本或新增寫入路徑漏呼覆寫邏輯；歷史 `json_extract` 查詢在 4,000 筆資料即逾時 90 秒，亦不可行。

## Consequences

- 任何 SQL 企圖直接覆寫已鎖定條目的 `category` 或 `kind` 都會被 Trigger 靜默改回鎖定值；但人工鎖定僅鎖定分類與形態，不鎖定 **Obtain Mode（獲取確定性）**。
- `items.ai` JSON 與攤平欄位（`ai_keep`、`ai_quality`、`kind`、`category`）為雙寫契約，所有寫入路徑必須同步維護並應收斂至單一終態裁決模組。
