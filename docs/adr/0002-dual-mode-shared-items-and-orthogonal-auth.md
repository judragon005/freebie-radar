# selfhost 與 public 雙模共庫及 OAuth/Admin 正交授權

為避免維護兩套前後端程式碼，自建單人模式（`selfhost`）與公開多用戶模式（`public`）共用同一張 `items` 表；公開站下所有個人狀態隔離至十張 `user_*` 投影表，且 OAuth 登入會話與 `ADMIN_TOKEN` 嚴格正交（登入任何 OAuth 帳號永不自動提權為管理員）。

## Considered Options

- **以 RBAC 角色欄位讓 OAuth 帳號直接提權為管理員**：操作較省事，但 OAuth 供應商異常或帳號遭盜將直接導致全站管理淪陷，因此拒絕。
- **獨立 `user_identities` 關聯表**：現有實作為了免遷移加入第二 OAuth 供應商，將 GitHub ID 以負整數寫入 `users.linuxdo_id`；若日後接入第三個供應商或帳號合併，須重構為獨立身份關聯表。

## Consequences

- 所有讀取 `items` 的查詢與匯出路徑皆須顯式檢查 `publicMode` 與訪客隱藏分類（`GUEST_HIDDEN_CATEGORIES`），漏檢即造成多租戶資料洩漏。
- 公開站管理員修改規則或推播時，必須透過 **Workspace Scope（工作台作用域）** 顯式切換 **Personal Scope** 與 **Site Scope**，防止誤改全站設定。
