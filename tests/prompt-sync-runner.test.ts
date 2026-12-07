import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";

const { config } = await import("../src/server/config.ts");
const mutableConfig = config as { -readonly [K in keyof typeof config]: typeof config[K] };
const { get, migrate, run } = await import("../src/server/db.ts");
migrate();
const { getAiSettings, saveAiSettings } = await import("../src/server/enrich/ai-settings.ts");
const { PROMPT_MAX_CHARS } = await import("../src/server/enrich/prompt-source.ts");
const {
  promptSyncConfigured,
  readSyncState,
  startPromptSync,
  syncPromptsNow,
} = await import("../src/server/enrich/prompt-sync.ts");

const origFetch = globalThis.fetch;
const origPromptUrl = config.promptUrl;
const origPromptExtraUrl = config.promptExtraUrl;
const origPromptSyncMinutes = config.promptSyncMinutes;

beforeEach(() => {
  run("DELETE FROM settings");
  mutableConfig.promptUrl = "";
  mutableConfig.promptExtraUrl = "";
  mutableConfig.promptSyncMinutes = 0;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  mutableConfig.promptUrl = origPromptUrl;
  mutableConfig.promptExtraUrl = origPromptExtraUrl;
  mutableConfig.promptSyncMinutes = origPromptSyncMinutes;
});

test("promptSyncConfigured 與 readSyncState：未設定、損壞 JSON 與正常狀態讀取", async () => {
  assert.equal(promptSyncConfigured(), false);
  assert.deepEqual(readSyncState(), {});

  mutableConfig.promptUrl = "https://prompts.example.test/system.md";
  assert.equal(promptSyncConfigured(), true);

  // 未配置任何 URL 時 syncPromptsNow 回傳 disabled 且不呼叫 fetch
  mutableConfig.promptUrl = "";
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    return new Response("ok");
  }) as typeof fetch;

  const disabledRes = await syncPromptsNow();
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.disabled, true);
  assert.equal(fetchCalled, false);

  // settings.prompt_sync 寫入損壞 JSON 時應安全回退空物件
  run(
    "INSERT INTO settings (key, value, updated_at) VALUES ('prompt_sync', '{broken', ?)",
    new Date().toISOString(),
  );
  assert.deepEqual(readSyncState(), {});
});

test("syncPromptsNow：合法網址抓取落庫、內容未變略過且不重寫 settings.ai，304 保留既有設定", async () => {
  mutableConfig.promptUrl = "https://prompts.example.test/system.md";
  mutableConfig.promptExtraUrl = "http://127.0.0.1:8080/extra.md";

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/system.md")) {
      return new Response("  你是系統審核員  \n", { status: 200, headers: { etag: '"sys-v1"' } });
    }
    return new Response("  優先放行開源項目  ", { status: 200, headers: { etag: '"ext-v1"' } });
  }) as typeof fetch;

  const first = await syncPromptsNow();
  assert.equal(first.ok, true);
  assert.deepEqual(first.changed, ["system", "extra"]);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.failed, []);
  assert.equal(first.state.lastError, null);
  assert.ok(first.state.lastCheckAt);
  assert.equal(first.state.system?.etag, '"sys-v1"');
  assert.equal(first.state.system?.chars, "你是系統審核員".length);
  assert.equal(first.state.extra?.chars, "優先放行開源項目".length);

  // 驗證已落庫至 settings.ai 與 settings.prompt_sync
  const ai = getAiSettings();
  assert.equal(ai.systemPrompt, "你是系統審核員");
  assert.equal(ai.extraPrompt, "優先放行開源項目");
  assert.equal(readSyncState().system?.url, config.promptUrl);

  // 固定 settings.ai 的 updated_at，驗證內容未變時不重寫 settings.ai
  run("UPDATE settings SET updated_at = '2026-01-01T00:00:00.000Z' WHERE key = 'ai'");
  const second = await syncPromptsNow();
  assert.equal(second.ok, true);
  assert.deepEqual(second.changed, []);
  assert.deepEqual(second.skipped, ["system", "extra"]);
  assert.equal(
    get<{ updated_at: string }>("SELECT updated_at FROM settings WHERE key = 'ai'")?.updated_at,
    "2026-01-01T00:00:00.000Z",
  );

  // HTTP 304 視為 skipped 並保留既有提示詞
  globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;
  const third = await syncPromptsNow();
  assert.equal(third.ok, true);
  assert.deepEqual(third.skipped, ["system", "extra"]);
  assert.equal(getAiSettings().systemPrompt, "你是系統審核員");
});

test("syncPromptsNow：非法網址、空內容、超長內容、HTTP 失敗與網路錯誤均攔截並保留既有設定", async () => {
  saveAiSettings({ systemPrompt: "既有主提示詞", extraPrompt: "既有補充規則" });

  // 1. 非法網址（非 https 且非本機回環）：不應呼叫 fetch
  mutableConfig.promptUrl = "http://evil.example.com/system.md";
  let fetched = 0;
  globalThis.fetch = (async () => {
    fetched += 1;
    return new Response("should-not-run");
  }) as typeof fetch;
  const badUrl = await syncPromptsNow();
  assert.equal(badUrl.ok, false);
  assert.deepEqual(badUrl.failed, ["system"]);
  assert.match(badUrl.state.lastError ?? "", /system: 只允许 https/);
  assert.equal(fetched, 0);
  assert.equal(getAiSettings().systemPrompt, "既有主提示詞");

  // 2. 空內容攔截
  mutableConfig.promptUrl = "https://prompts.example.test/system.md";
  globalThis.fetch = (async () => new Response("   \n\t  ", { status: 200 })) as typeof fetch;
  const emptyRes = await syncPromptsNow();
  assert.equal(emptyRes.ok, false);
  assert.deepEqual(emptyRes.failed, ["system"]);
  assert.match(emptyRes.state.lastError ?? "", /system: 内容为空/);
  assert.equal(getAiSettings().systemPrompt, "既有主提示詞");

  // 3. 超長內容攔截
  globalThis.fetch = (async () => new Response("x".repeat(PROMPT_MAX_CHARS + 1), { status: 200 })) as typeof fetch;
  const overRes = await syncPromptsNow();
  assert.equal(overRes.ok, false);
  assert.deepEqual(overRes.failed, ["system"]);
  assert.match(overRes.state.lastError ?? "", new RegExp(`内容超过 ${PROMPT_MAX_CHARS}`));
  assert.equal(getAiSettings().systemPrompt, "既有主提示詞");

  // 4. HTTP 500 與部分失敗（system 成功、extra 網路錯誤）
  mutableConfig.promptExtraUrl = "https://prompts.example.test/extra.md";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/system.md")) return new Response("新主提示詞", { status: 200 });
    throw new Error("socket hang up");
  }) as typeof fetch;
  const partialRes = await syncPromptsNow();
  assert.equal(partialRes.ok, false);
  assert.deepEqual(partialRes.changed, ["system"]);
  assert.deepEqual(partialRes.failed, ["extra"]);
  assert.match(partialRes.state.lastError ?? "", /extra: socket hang up/);
  assert.equal(getAiSettings().systemPrompt, "新主提示詞");
  assert.equal(getAiSettings().extraPrompt, "既有補充規則");

  // 5. HTTP 500 狀態碼回報
  mutableConfig.promptExtraUrl = "";
  globalThis.fetch = (async () => new Response("server error", { status: 500 })) as typeof fetch;
  const httpErr = await syncPromptsNow();
  assert.equal(httpErr.ok, false);
  assert.match(httpErr.state.lastError ?? "", /system: HTTP 500/);
  assert.equal(getAiSettings().systemPrompt, "新主提示詞");
});

test("startPromptSync：未配置不觸發，promptSyncMinutes=0 時僅執行首輪同步且不殘留計時器", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response("首輪提示詞", { status: 200 });
  }) as typeof fetch;

  // 未配置 URL：直接返回
  startPromptSync();
  assert.equal(calls, 0);

  // 配置 URL 且分鐘數為 0：僅啟動一次同步
  mutableConfig.promptUrl = "https://prompts.example.test/system.md";
  mutableConfig.promptSyncMinutes = 0;
  startPromptSync();

  for (let i = 0; i < 20 && getAiSettings().systemPrompt !== "首輪提示詞"; i += 1) {
    await Promise.resolve();
  }
  assert.equal(calls, 1);
  assert.equal(getAiSettings().systemPrompt, "首輪提示詞");
});
