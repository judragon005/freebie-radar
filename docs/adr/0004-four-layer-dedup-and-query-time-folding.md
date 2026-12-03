# 四層混合去重保留多源原文並於查詢與推播期折疊

不同 **Source（採集源）** 報導同一資源時，系統刻意保留多筆原 **Item（條目）** 以維持來源品質統計與熱度計算，僅以四層機制控管重複：`url_key` 入庫硬攔截、`title_key` + 雙語 `title_aliases` 合併鍵、查詢期 Union-Find 主題聚類，以及語意模型寫回的 `canonical_id`（**Canonical Cluster（語意主簇）**）。

## Considered Options

- **入庫時直接合併覆寫為單一紀錄**：查詢最簡單，但會抹除跨源熱度訊號、破壞來源留存率計算，且無法還原誤合併。

## Consequences

- 語意主簇的根條目本身亦會寫入 `canonical_id = rootId`，作為 SQL `PARTITION BY` 折疊契約；修改聚類合併邏輯時必須同步更新兩側簇成員以免留下孤兒指標。
- 查詢期 `merge=1` 須先執行窗口函數再以 5 分鐘快取索引二次聚類，導致總筆數為近似值且深分頁受 `600` 筆上限截斷。
