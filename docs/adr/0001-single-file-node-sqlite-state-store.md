# 單檔同步 SQLite (node:sqlite WAL) 作為唯一狀態倉

為了讓整套系統在 ≤512MB 低配 VPS（容器上限 `256m`、`--max-old-space-size=192`）以零外部基礎設施運行，採用 Node 內建同步 `node:sqlite`（`WAL`、`cache_size=-8000`、`mmap_size=0`、`temp_store=FILE`）承載全部持久化資料，並不引入 Postgres、Redis、外部佇列或 FTS5 虛擬表。

## Considered Options

- **Postgres + Redis/BullMQ**：可消除單寫入者與揮發性佇列問題，但大幅超出低配自託管記憶體與維運門檻。
- **SQLite FTS5**：可取代中文 `LIKE` 掃描，但額外索引體積與 CJK 分詞維護成本在萬級資料規模下暫未啟用。

## Consequences

- 同步 I/O 直接佔用事件迴圈，因此 API 層必須保留全站 `16` in-flight 併發背壓、列表裁剪 `LIST_COLUMNS`、`dbRevision()` 匿名快取與 `600` 筆聚類分頁硬截斷。
- 全域推播佇列、AI 審核佇列與遙測均為單進程記憶體態，進程重啟會遺失待處理項目，需仰賴資料庫補審。
