import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";

const { config } = await import("../src/server/config.ts");
const mutableConfig = config as { -readonly [K in keyof typeof config]: typeof config[K] };
const { detectTelegramChatIds, sendTelegram, sendTelegramWith } = await import("../src/server/telegram.ts");
const { flaresolverrGet, hasFlare, releaseFlareSession } = await import("../src/server/flaresolverr.ts");

const origFetch = globalThis.fetch;
const origTelegramApiBase = config.telegramApiBase;
const origTelegramBotToken = config.telegramBotToken;
const origTelegramChatId = config.telegramChatId;
const origTelegramProxy = config.telegramProxy;
const origFlareUrl = config.flaresolverrUrl;
const origFlareTimeout = config.flaresolverrTimeoutMs;

afterEach(async () => {
  // 確保每個案例結束後釋放 FlareSolverr 會話與 idleTimer，避免殘留計時器
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  await releaseFlareSession();

  globalThis.fetch = origFetch;
  mutableConfig.telegramApiBase = origTelegramApiBase;
  mutableConfig.telegramBotToken = origTelegramBotToken;
  mutableConfig.telegramChatId = origTelegramChatId;
  mutableConfig.telegramProxy = origTelegramProxy;
  mutableConfig.flaresolverrUrl = origFlareUrl;
  mutableConfig.flaresolverrTimeoutMs = origFlareTimeout;
});

test("Telegram sendTelegramWith：成功送出並正規化 apiBase 尾斜線與請求負載", async () => {
  mutableConfig.telegramProxy = "";
  const calls: { url: string; method?: string; headers?: HeadersInit; body?: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      headers: init?.headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  await sendTelegramWith(
    { botToken: "123:ABC", chatId: "-100999", apiBase: "https://tg.example.test///" },
    "限免快報",
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://tg.example.test/bot123:ABC/sendMessage");
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]!.body!), {
    chat_id: "-100999",
    text: "限免快報",
    disable_web_page_preview: true,
  });
});

test("Telegram sendTelegramWith / sendTelegram：HTTP 錯誤碼分類、超長錯誤截斷、網路失敗與目標缺漏", async () => {
  mutableConfig.telegramProxy = "";
  mutableConfig.telegramApiBase = "https://tg.example.test";

  // 400 / 401 / 429 / 500 皆應回報對應狀態碼並截斷至 150 字元
  for (const status of [400, 401, 429, 500]) {
    const longBody = "E".repeat(220);
    globalThis.fetch = (async () => new Response(longBody, { status })) as typeof fetch;
    await assert.rejects(
      () => sendTelegramWith({ botToken: "tok", chatId: "123" }, "hello"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`^Telegram HTTP ${status} `));
        assert.equal(err.message.length, `Telegram HTTP ${status} `.length + 150);
        return true;
      },
    );
  }

  // 網路錯誤應原樣拋出
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed: ECONNREFUSED");
  }) as typeof fetch;
  await assert.rejects(
    () => sendTelegramWith({ botToken: "tok", chatId: "123" }, "hello"),
    /ECONNREFUSED/,
  );

  // sendTelegram 委派全域設定，目標缺漏時送出空 chat_id 並將遠端 400 錯誤原樣上拋
  mutableConfig.telegramBotToken = "";
  mutableConfig.telegramChatId = "";
  let seenBody = "";
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    seenBody = String(init?.body ?? "");
    return new Response("Bad Request: chat_id is empty", { status: 400 });
  }) as typeof fetch;
  await assert.rejects(() => sendTelegram("ping"), /Telegram HTTP 400 Bad Request: chat_id is empty/);
  assert.equal((JSON.parse(seenBody) as { chat_id: string }).chat_id, "");
});

test("Telegram sendTelegramWith / detectTelegramChatIds：傳遞 AbortSignal 超時控制並正確傳播 TimeoutError / AbortError", async () => {
  mutableConfig.telegramProxy = "";
  mutableConfig.telegramApiBase = "https://tg.example.test";

  // 1) sendTelegramWith 必傳遞有效 AbortSignal，且 TimeoutError 原樣傳播
  let sendSignal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sendSignal = init?.signal;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  await assert.rejects(
    () => sendTelegramWith({ botToken: "tok", chatId: "123" }, "timeout-check"),
    (err: unknown) => err instanceof DOMException && err.name === "TimeoutError",
  );
  assert.ok(sendSignal instanceof AbortSignal, "sendTelegramWith 必須傳遞 AbortSignal 給 fetch");
  assert.equal(sendSignal.aborted, false);

  // 2) detectTelegramChatIds 必傳遞有效 AbortSignal，且 AbortError 原樣傳播
  let detectSignal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    detectSignal = init?.signal;
    throw new DOMException("The operation was aborted", "AbortError");
  }) as typeof fetch;
  await assert.rejects(
    () => detectTelegramChatIds("tok"),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );
  assert.ok(detectSignal instanceof AbortSignal, "detectTelegramChatIds 必須傳遞 AbortSignal 給 fetch");
  assert.equal(detectSignal.aborted, false);
});

test("Telegram detectTelegramChatIds：解析 message 與 channel_post、去重與錯誤回報", async () => {
  mutableConfig.telegramProxy = "";
  mutableConfig.telegramApiBase = "https://tg.example.test/";

  let requestedUrl = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input);
    return new Response(
      JSON.stringify({
        ok: true,
        result: [
          { message: { chat: { id: 1001, username: "alice", type: "private" } } },
          { message: { chat: { id: 1001, title: "Duplicate Should Ignore", type: "private" } } },
          { channel_post: { chat: { id: -1002002, title: "福利頻道", type: "channel" } } },
          { message: { chat: { id: 3003 } } },
          { message: { chat: {} } }, // 無 id 應略過
          {}, // 無 chat 應略過
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const chats = await detectTelegramChatIds("999:XYZ");
  assert.match(requestedUrl, /^https:\/\/tg\.example\.test\/bot999:XYZ\/getUpdates\?limit=20&allowed_updates=/);
  assert.deepEqual(chats, [
    { chatId: "1001", title: "@alice", type: "private" },
    { chatId: "-1002002", title: "福利頻道", type: "channel" },
    { chatId: "3003", title: "3003", type: "private" },
  ]);

  // API ok=false 且帶 description
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 })) as typeof fetch;
  await assert.rejects(() => detectTelegramChatIds("bad-token"), /Unauthorized/);

  // 非 JSON 錯誤回應時回退預設訊息
  globalThis.fetch = (async () => new Response("Bad Gateway", { status: 502 })) as typeof fetch;
  await assert.rejects(() => detectTelegramChatIds("tok"), /Telegram getUpdates 失败（HTTP 502）/);
});

test("FlareSolverr：未配置拒絕、端點正規化、會話建立重用與顯式釋放", async () => {
  mutableConfig.flaresolverrUrl = "";
  assert.equal(hasFlare(), false);
  await assert.rejects(() => flaresolverrGet("https://target.test/a"), /FLARESOLVERR_URL 未配置/);

  mutableConfig.flaresolverrUrl = "http://flare.local:8191/";
  mutableConfig.flaresolverrTimeoutMs = 5_000;
  assert.equal(hasFlare(), true);

  const requests: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(input), body });
    if (body.cmd === "sessions.create") {
      return new Response(JSON.stringify({ status: "ok", session: "radar" }), { status: 200 });
    }
    if (body.cmd === "sessions.destroy") {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        status: "ok",
        solution: {
          status: 200,
          url: "https://target.test/final",
          response: "<html><body><pre>{&quot;ok&quot;:true,&quot;amp&quot;:&quot;a&amp;b&quot;}</pre></body></html>",
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  // 首次請求：建立 session + request.get，並解開 <pre> 與 HTML 實體
  const r1 = await flaresolverrGet("https://target.test/a");
  assert.equal(r1.status, 200);
  assert.equal(r1.url, "https://target.test/final");
  assert.equal(r1.body, '{"ok":true,"amp":"a&b"}');

  // 第二次請求：重用既有的 radar session，不再呼叫 sessions.create
  const r2 = await flaresolverrGet("https://target.test/b");
  assert.equal(r2.status, 200);
  assert.deepEqual(
    requests.map((r) => [r.url, r.body.cmd, r.body.session ?? null]),
    [
      ["http://flare.local:8191/v1", "sessions.create", "radar"],
      ["http://flare.local:8191/v1", "request.get", "radar"],
      ["http://flare.local:8191/v1", "request.get", "radar"],
    ],
  );

  // 顯式釋放會話後再釋放一次應為空操作
  await releaseFlareSession();
  await releaseFlareSession();
  assert.equal(requests.filter((r) => r.body.cmd === "sessions.destroy").length, 1);

  // 保留既有 /v2 端點不重複附加 /v1，並驗證 session 重建與非 200 內層狀態碼透傳
  mutableConfig.flaresolverrUrl = "http://flare.local:8191/v2";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(input), body });
    if (body.cmd === "sessions.create") {
      return new Response(JSON.stringify({ status: "error", message: "Session already exists" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        status: "ok",
        solution: { status: 403, response: "<html>Forbidden</html>" },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const r3 = await flaresolverrGet("https://target.test/c");
  assert.equal(r3.status, 403);
  assert.equal(r3.url, "https://target.test/c");
  assert.equal(r3.body, "<html>Forbidden</html>");
  assert.equal(requests.at(-1)!.url, "http://flare.local:8191/v2");
});

test("FlareSolverr：會話失效自動重建、一般失敗降級無會話請求與非 JSON 錯誤回報", async () => {
  mutableConfig.flaresolverrUrl = "http://flare.local:8191/v1";
  mutableConfig.flaresolverrTimeoutMs = 5_000;

  // 情境 1：request.get 回報 session invalid → destroy + create + 重試帶 session
  const seq1: Array<string> = [];
  let reqCount1 = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seq1.push(`${String(body.cmd)}:${String(body.session ?? "none")}`);
    if (body.cmd === "sessions.create" || body.cmd === "sessions.destroy") {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    reqCount1 += 1;
    if (reqCount1 === 1) {
      return new Response(JSON.stringify({ status: "error", message: "Session not found" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ status: "ok", solution: { status: 200, url: "https://ok.test", response: "recovered" } }),
      { status: 200 },
    );
  }) as typeof fetch;

  const recovered = await flaresolverrGet("https://ok.test");
  assert.equal(recovered.body, "recovered");
  assert.deepEqual(seq1, [
    "sessions.create:radar",
    "request.get:radar",
    "sessions.destroy:radar",
    "sessions.create:radar",
    "request.get:radar",
  ]);

  // 情境 2：非 session 錯誤 → 降級為不帶 session 的 request.get
  const seq2: Array<string> = [];
  let reqCount2 = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seq2.push(`${String(body.cmd)}:${String(body.session ?? "none")}`);
    reqCount2 += 1;
    if (reqCount2 === 1) {
      return new Response(JSON.stringify({ status: "error", message: "Challenge timeout" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ status: "ok", solution: { status: 200, url: "https://fallback.test", response: "stateless" } }),
      { status: 200 },
    );
  }) as typeof fetch;

  const fallback = await flaresolverrGet("https://fallback.test");
  assert.equal(fallback.body, "stateless");
  assert.deepEqual(seq2, ["request.get:radar", "request.get:none"]);

  // 情境 3：releaseFlareSession 遇到 destroy 網路錯誤不應拋出，且會清除會話狀態
  globalThis.fetch = (async () => {
    throw new Error("destroy failed");
  }) as typeof fetch;
  await assert.doesNotReject(() => releaseFlareSession());

  // 情境 4：FlareSolverr 回傳非 JSON 時拋出明確錯誤
  globalThis.fetch = (async () => new Response("<html>502 Bad Gateway</html>", { status: 502 })) as typeof fetch;
  await assert.rejects(() => flaresolverrGet("https://bad.test"), /FlareSolverr 返回非 JSON \(502\)/);
});

test("FlareSolverr：閒置超過 15 分鐘自動觸發 sessions.destroy 釋放瀏覽器會話（mock.timers 零真實等待）", async () => {
  mutableConfig.flaresolverrUrl = "http://flare.local:8191/v1";
  mutableConfig.flaresolverrTimeoutMs = 5_000;

  const cmds: string[] = [];
  let resolveDestroy!: () => void;
  const destroyCalled = new Promise<void>((resolve) => {
    resolveDestroy = resolve;
  });

  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const cmd = String(body.cmd ?? "");
      cmds.push(cmd);
      if (cmd === "sessions.create") {
        return new Response(JSON.stringify({ status: "ok", session: "radar" }), { status: 200 });
      }
      if (cmd === "sessions.destroy") {
        resolveDestroy();
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ status: "ok", solution: { status: 200, url: "https://idle.test", response: "ok" } }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await flaresolverrGet("https://idle.test");
    assert.equal(res.status, 200);
    assert.deepEqual(cmds, ["sessions.create", "request.get"]);

    // 推進 899 秒：尚未到達 15 分鐘（900s）閒置門檻，不應銷毀
    mock.timers.tick(899_000);
    assert.equal(cmds.includes("sessions.destroy"), false);

    // 再推進 2 秒（累計 901 秒 > 900 秒）：自動觸發 sessions.destroy
    mock.timers.tick(2_000);
    await destroyCalled;
    assert.deepEqual(cmds, ["sessions.create", "request.get", "sessions.destroy"]);
  } finally {
    mock.timers.reset();
    await releaseFlareSession();
  }
});
