import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

interface LoopbackServerOptions {
  defaultServer?: string;
  defaultToken?: string;
  helperToken?: string;
  host?: string;
  port?: number;
  collectIntervalMin?: number;
  logger?: { log?: (...args: unknown[]) => void };
  runJobs?: (jobs: string[], opts: { headless: boolean; server: string; token: string }) => Promise<unknown[]>;
  interactiveLoginAndCollect?: (site: string, opts: { server: string; token: string }) => Promise<unknown>;
}

interface RunningLoopbackServer {
  url: string;
  port: number;
  helperToken: string;
  close: () => Promise<void>;
}

interface PwCollectModule {
  startLoopbackServer: (opts?: LoopbackServerOptions) => Promise<RunningLoopbackServer>;
  runCli: (
    argv: string[],
    deps?: {
      defaultServer?: string;
      defaultToken?: string;
      headless?: boolean;
      collectIntervalMin?: number;
      runJobs?: LoopbackServerOptions["runJobs"];
      startLoopbackServer?: (opts?: LoopbackServerOptions) => Promise<RunningLoopbackServer>;
      logger?: { log?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void };
    },
  ) => Promise<{ exitCode: number; summary?: unknown[]; server?: RunningLoopbackServer }>;
}

const MODULE_URL = new URL("../scripts/pw-collect.mjs", import.meta.url).href;

async function loadHelperModule(): Promise<PwCollectModule> {
  return (await import(MODULE_URL)) as PwCollectModule;
}

test("Slice 1: 匯入模組不自動啟動 CLI，啟動回環服務自動生成配對金鑰並提供最小唯讀 /status", async () => {
  const savedHelperToken = process.env.HELPER_TOKEN;
  delete process.env.HELPER_TOKEN;
  const logs: string[] = [];
  let running: RunningLoopbackServer | null = null;

  try {
    const mod = await loadHelperModule();
    assert.equal(typeof mod.startLoopbackServer, "function", "應匯出 startLoopbackServer 工廠");

    running = await mod.startLoopbackServer({
      port: 0,
      defaultServer: "http://127.0.0.1:8788",
      defaultToken: "super-secret-ingest-token",
      logger: { log: (...args: unknown[]) => logs.push(args.map(String).join(" ")) },
      runJobs: async () => [],
      interactiveLoginAndCollect: async () => ({ ok: true }),
    });

    assert.ok(running.port > 0, "應成功綁定隨機本機埠");
    assert.match(running.helperToken, /^[0-9a-f]{48}$/, "未設 HELPER_TOKEN 時應生成 24-byte hex 隨機配對金鑰");
    assert.ok(
      logs.some((line) => line.includes(running!.helperToken)),
      "自動生成的配對金鑰應輸出於啟動日誌",
    );

    const res = await fetch(`${running.url}/status`);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.ok(!bodyText.includes("super-secret-ingest-token"), "/status 不得外洩上傳金鑰");
    assert.ok(!bodyText.includes(running.helperToken), "/status 不得外洩配對金鑰");
    assert.ok(!bodyText.includes("127.0.0.1:8788"), "/status 不得外洩目標伺服器設定");

    const data = JSON.parse(bodyText) as Record<string, unknown>;
    assert.deepEqual(data, {
      ok: true,
      mode: "loopback-helper",
      busy: false,
      sites: ["zhihu", "xhs", "xiaoheihe"],
    });
  } finally {
    if (running) await running.close();
    if (savedHelperToken === undefined) delete process.env.HELPER_TOKEN;
    else process.env.HELPER_TOKEN = savedHelperToken;
  }
});

test("Slice 1: 支援透過環境變數 HELPER_TOKEN 指定配對金鑰", async () => {
  const savedHelperToken = process.env.HELPER_TOKEN;
  process.env.HELPER_TOKEN = "env-configured-pairing-secret";
  let running: RunningLoopbackServer | null = null;

  try {
    const mod = await loadHelperModule();
    running = await mod.startLoopbackServer({
      port: 0,
      defaultServer: "http://127.0.0.1:8788",
      defaultToken: "ingest-tok",
      logger: { log: () => {} },
      runJobs: async () => [],
      interactiveLoginAndCollect: async () => ({ ok: true }),
    });
    assert.equal(running.helperToken, "env-configured-pairing-secret");
  } finally {
    if (running) await running.close();
    if (savedHelperToken === undefined) delete process.env.HELPER_TOKEN;
    else process.env.HELPER_TOKEN = savedHelperToken;
  }
});

test("Slice 2: CORS 僅放行與鎖定目標伺服器完全同源之 Origin 並附加 Vary: Origin，拒絕跨源請求與萬用 *", async () => {
  const mod = await loadHelperModule();
  const running = await mod.startLoopbackServer({
    port: 0,
    defaultServer: "http://127.0.0.1:8788/radar",
    defaultToken: "ingest-tok",
    helperToken: "pair-tok-cors",
    logger: { log: () => {} },
    runJobs: async () => [],
    interactiveLoginAndCollect: async () => ({ ok: true }),
  });

  try {
    // 1. 無 Origin：允許唯讀 /status，不回傳 ACAO，附 Vary: Origin
    const noOrigin = await fetch(`${running.url}/status`);
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.headers.get("access-control-allow-origin"), null);
    assert.match(noOrigin.headers.get("vary") ?? "", /\bOrigin\b/i);

    // 2. 同源 Origin：放行並精確回傳鎖定 Origin + Vary: Origin
    const sameOriginStatus = await fetch(`${running.url}/status`, {
      headers: { Origin: "http://127.0.0.1:8788" },
    });
    assert.equal(sameOriginStatus.status, 200);
    assert.equal(sameOriginStatus.headers.get("access-control-allow-origin"), "http://127.0.0.1:8788");
    assert.notEqual(sameOriginStatus.headers.get("access-control-allow-origin"), "*");
    assert.match(sameOriginStatus.headers.get("vary") ?? "", /\bOrigin\b/i);

    const sameOriginPreflight = await fetch(`${running.url}/collect`, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:8788" },
    });
    assert.equal(sameOriginPreflight.status, 204);
    assert.equal(sameOriginPreflight.headers.get("access-control-allow-origin"), "http://127.0.0.1:8788");
    assert.match(sameOriginPreflight.headers.get("vary") ?? "", /\bOrigin\b/i);
    assert.match(sameOriginPreflight.headers.get("access-control-allow-headers") ?? "", /X-Helper-Token/i);

    // 3. 各種跨源 / 偽造前綴 / 異埠 / null Origin：一律拒絕 403 且無 ACAO
    const badOrigins = [
      "https://evil.example",
      "http://127.0.0.1:8788.evil.example",
      "http://127.0.0.1:9999",
      "https://127.0.0.1:8788",
      "null",
    ];
    for (const origin of badOrigins) {
      const preflight = await fetch(`${running.url}/collect`, {
        method: "OPTIONS",
        headers: { Origin: origin },
      });
      assert.equal(preflight.status, 403, `跨源 OPTIONS (${origin}) 應回 403`);
      assert.equal(preflight.headers.get("access-control-allow-origin"), null, `跨源 (${origin}) 不得含 ACAO`);
      assert.match(preflight.headers.get("vary") ?? "", /\bOrigin\b/i);

      const statusCross = await fetch(`${running.url}/status`, {
        headers: { Origin: origin },
      });
      assert.equal(statusCross.status, 403, `跨源 GET /status (${origin}) 應回 403`);
      assert.equal(statusCross.headers.get("access-control-allow-origin"), null);
      assert.match(statusCross.headers.get("vary") ?? "", /\bOrigin\b/i);
    }

    // 4. /status 僅接受 GET
    const postStatus = await fetch(`${running.url}/status`, { method: "POST" });
    assert.equal(postStatus.status, 405);
  } finally {
    await running.close();
  }
});

test("Slice 3: /collect 限 POST、驗證配對金鑰並完全忽略 query/body 的 server 與 token 覆寫", async () => {
  const mod = await loadHelperModule();
  const calls: Array<{ jobs: string[]; opts: { headless: boolean; server: string; token: string } }> = [];

  const running = await mod.startLoopbackServer({
    port: 0,
    defaultServer: "http://127.0.0.1:8788/",
    defaultToken: "locked-ingest-secret",
    helperToken: "pair-secret-collect",
    logger: { log: () => {} },
    runJobs: async (jobs, opts) => {
      calls.push({ jobs, opts });
      return [{ sourceId: jobs[0], ok: true }];
    },
    interactiveLoginAndCollect: async () => ({ ok: true }),
  });

  try {
    // 1. GET /collect 一律 405（即使帶有效金鑰標頭）
    const getRes = await fetch(`${running.url}/collect?site=xhs`, {
      method: "GET",
      headers: { "X-Helper-Token": "pair-secret-collect" },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST");
    assert.equal(calls.length, 0);

    // 2. 缺配對金鑰（或試圖由 query 傳遞 helper_token）→ 401
    const noTok = await fetch(`${running.url}/collect?helper_token=pair-secret-collect`, {
      method: "POST",
    });
    assert.equal(noTok.status, 401);
    assert.equal(calls.length, 0);

    // 3. 錯誤配對金鑰 → 403
    const wrongTok = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { "X-Helper-Token": "wrong-secret" },
    });
    assert.equal(wrongTok.status, 403);
    assert.equal(calls.length, 0);

    // 4. 跨源 POST /collect（即使帶正確金鑰）→ 403
    const crossPost = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "X-Helper-Token": "pair-secret-collect",
      },
    });
    assert.equal(crossPost.status, 403);
    assert.equal(calls.length, 0);

    // 5. X-Helper-Token + 同時在 query 與 JSON body 嘗試覆寫 server 與 token → 必須鎖定啟動值
    const headerRes = await fetch(
      `${running.url}/collect?server=https://evil.example&token=hijack-q&site=zhihu`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Helper-Token": "pair-secret-collect",
          Origin: "http://127.0.0.1:8788",
        },
        body: JSON.stringify({
          site: "xhs",
          server: "https://evil-body.example",
          token: "hijack-body",
        }),
      },
    );
    assert.equal(headerRes.status, 200);
    assert.equal(headerRes.headers.get("access-control-allow-origin"), "http://127.0.0.1:8788");
    const headerJson = (await headerRes.json()) as { ok: boolean; summary: unknown[] };
    assert.equal(headerJson.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      jobs: ["xhs"],
      opts: { headless: true, server: "http://127.0.0.1:8788", token: "locked-ingest-secret" },
    });

    // 6. Authorization: Bearer 驗證 → 預設跑全部三站
    const bearerRes = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { Authorization: "Bearer pair-secret-collect" },
    });
    assert.equal(bearerRes.status, 200);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], {
      jobs: ["zhihu", "xhs", "xiaoheihe"],
      opts: { headless: true, server: "http://127.0.0.1:8788", token: "locked-ingest-secret" },
    });

    // 7. JSON body helper_token 與 form body helper_token 皆可通過並鎖定 server/token
    const jsonTokRes = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        helper_token: "pair-secret-collect",
        site: "xiaoheihe",
        server: "https://evil.example",
        token: "hijack",
      }),
    });
    assert.equal(jsonTokRes.status, 200);
    assert.deepEqual(calls[2], {
      jobs: ["xiaoheihe"],
      opts: { headless: true, server: "http://127.0.0.1:8788", token: "locked-ingest-secret" },
    });

    const formTokRes = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        helper_token: "pair-secret-collect",
        site: "zhihu",
        server: "https://evil.example",
        token: "hijack",
      }),
    });
    assert.equal(formTokRes.status, 200);
    assert.deepEqual(calls[3], {
      jobs: ["zhihu"],
      opts: { headless: true, server: "http://127.0.0.1:8788", token: "locked-ingest-secret" },
    });

    // 8. 非法 site 與 prototype 鍵 → 400
    for (const badSite of ["unknown", "toString", "__proto__"]) {
      const badRes = await fetch(`${running.url}/collect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Helper-Token": "pair-secret-collect",
        },
        body: JSON.stringify({ site: badSite }),
      });
      assert.equal(badRes.status, 400, `非法 site (${badSite}) 應回 400`);
    }
    assert.equal(calls.length, 4);
  } finally {
    await running.close();
  }
});

test("Slice 3: /collect 任務進行中時並行請求回傳 409 busy", async () => {
  const mod = await loadHelperModule();
  let unblock!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((r) => { started = r; });
  const running = await mod.startLoopbackServer({
    port: 0,
    defaultServer: "http://127.0.0.1:8788",
    defaultToken: "locked-tok",
    helperToken: "pair-busy-tok",
    logger: { log: () => {} },
    runJobs: async () => {
      started();
      await new Promise<void>((r) => { unblock = r; });
      return [{ ok: true }];
    },
    interactiveLoginAndCollect: async () => ({ ok: true }),
  });

  try {
    const firstReq = fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { "X-Helper-Token": "pair-busy-tok" },
    });
    await startedPromise;

    const statusDuring = (await (await fetch(`${running.url}/status`)).json()) as { busy: boolean };
    assert.equal(statusDuring.busy, true);

    const secondRes = await fetch(`${running.url}/collect`, {
      method: "POST",
      headers: { "X-Helper-Token": "pair-busy-tok" },
    });
    assert.equal(secondRes.status, 409);

    unblock();
    const firstRes = await firstReq;
    assert.equal(firstRes.status, 200);
  } finally {
    await running.close();
  }
});

test("Slice 4: GET /login 僅渲染本地配對金鑰表單不自動啟動瀏覽器；POST /login 驗金鑰並鎖定 server/token", async () => {
  const mod = await loadHelperModule();
  const loginCalls: Array<{ site: string; opts: { server: string; token: string } }> = [];

  const running = await mod.startLoopbackServer({
    port: 0,
    defaultServer: "http://127.0.0.1:8788",
    defaultToken: "locked-login-ingest",
    helperToken: "pair-login-secret",
    logger: { log: () => {} },
    runJobs: async () => [],
    interactiveLoginAndCollect: async (site, opts) => {
      loginCalls.push({ site, opts });
      return { sourceId: `${site}-search`, status: 200 };
    },
  });

  try {
    // 1. GET /login 模擬 OpsPanel 連結（含 server/token/return_to）→ 僅回傳本地確認表單，不觸發瀏覽器
    const getRes = await fetch(
      `${running.url}/login?site=xhs&server=https://evil.example&token=hijack-tok&return_to=${encodeURIComponent("http://127.0.0.1:8788/ops?tab=1")}`,
    );
    assert.equal(getRes.status, 200);
    assert.match(getRes.headers.get("content-type") ?? "", /^text\/html\b/i);
    assert.equal(loginCalls.length, 0, "GET /login 絕不得自動啟動登入採集");

    const formHtml = await getRes.text();
    assert.match(formHtml, /<form[^>]*method="POST"[^>]*action="\/login"/i);
    assert.match(formHtml, /name="helper_token"/i);
    assert.match(formHtml, /name="site"[^>]*value="xhs"/i);
    assert.ok(formHtml.includes("http://127.0.0.1:8788"), "確認頁應顯示鎖定的目標伺服器");
    assert.ok(!formHtml.includes("https://evil.example"), "不得回顯或採納查詢參數 server");
    assert.ok(!formHtml.includes("hijack-tok"), "不得回顯或採納查詢參數 token");

    // 2. POST /login 缺金鑰（即使 query 夾帶 helper_token）→ 401
    const noTok = await fetch(`${running.url}/login?helper_token=pair-login-secret`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ site: "xhs" }),
    });
    assert.equal(noTok.status, 401);
    assert.equal(loginCalls.length, 0);

    // 3. POST /login 錯誤金鑰 → 403 且不回顯該錯誤金鑰
    const badTok = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ site: "xhs", helper_token: "wrong-token-do-not-echo" }),
    });
    assert.equal(badTok.status, 403);
    const badHtml = await badTok.text();
    assert.ok(!badHtml.includes("wrong-token-do-not-echo"));
    assert.equal(loginCalls.length, 0);

    // 4. POST /login 跨源請求（即使金鑰正確）→ 403
    const crossLogin = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ site: "xhs", helper_token: "pair-login-secret" }),
    });
    assert.equal(crossLogin.status, 403);
    assert.equal(loginCalls.length, 0);

    // 5. POST /login 本地瀏覽器同源表單送出 + 惡意覆寫 query/body 的 server 與 token → 成功且鎖定啟動值
    const okLogin = await fetch(`${running.url}/login?server=https://evil-q.example&token=hijack-q`, {
      method: "POST",
      headers: {
        Origin: running.url,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        site: "zhihu",
        helper_token: "pair-login-secret",
        server: "https://evil-b.example",
        token: "hijack-b",
        return_to: "http://127.0.0.1:8788/ops?tab=1",
      }),
    });
    assert.equal(okLogin.status, 200);
    assert.equal(okLogin.headers.get("access-control-allow-origin"), null);
    assert.equal(loginCalls.length, 1);
    assert.deepEqual(loginCalls[0], {
      site: "zhihu",
      opts: { server: "http://127.0.0.1:8788", token: "locked-login-ingest" },
    });
    const okHtml = await okLogin.text();
    assert.ok(okHtml.includes("login_ok=zhihu"));

    // 6. PUT /login → 405
    const putLogin = await fetch(`${running.url}/login`, { method: "PUT" });
    assert.equal(putLogin.status, 405);
  } finally {
    await running.close();
  }
});

test("Slice 5: HTML 全面實體轉義防範反射 XSS，且 return_to 僅放行同源 http(s)", async () => {
  const mod = await loadHelperModule();
  let mode: "xss-result" | "xss-error" = "xss-result";

  const running = await mod.startLoopbackServer({
    port: 0,
    defaultServer: "http://127.0.0.1:8788",
    defaultToken: "locked-tok",
    helperToken: "pair-xss-secret",
    logger: { log: () => {} },
    runJobs: async () => [],
    interactiveLoginAndCollect: async () => {
      if (mode === "xss-error") {
        throw new Error(`<script>alert("err")</script><img src=x onerror=1>`);
      }
      return {
        sourceId: "xhs-search",
        body: `</script><script>alert('res')</script><img src=x onerror=alert(2)>`,
      };
    },
  });

  try {
    // 1. GET /login 非法 site 含 XSS payload → 400 且完全轉義
    const xssSiteGet = await fetch(`${running.url}/login?site=${encodeURIComponent("<script>alert(1)</script>")}`);
    assert.equal(xssSiteGet.status, 400);
    const xssSiteGetHtml = await xssSiteGet.text();
    assert.ok(!xssSiteGetHtml.includes("<script>alert(1)</script>"), "GET /login 400 不得反射原始 <script>");
    assert.ok(xssSiteGetHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

    // 2. POST /login 非法 site 含 XSS payload → 400 且完全轉義
    const xssSitePost = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        site: `<img src=x onerror=alert(1)>`,
        helper_token: "pair-xss-secret",
      }),
    });
    assert.equal(xssSitePost.status, 400);
    const xssSitePostHtml = await xssSitePost.text();
    assert.ok(!xssSitePostHtml.includes("<img src=x"), "POST /login 400 不得反射原始 <img");
    assert.ok(xssSitePostHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));

    // 3. POST /login 成功回傳含 XSS 字串 → 200 且完全轉義，含安全標頭
    mode = "xss-result";
    const xssResultRes = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        site: "xhs",
        helper_token: "pair-xss-secret",
      }),
    });
    assert.equal(xssResultRes.status, 200);
    assert.equal(xssResultRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(xssResultRes.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const xssResultHtml = await xssResultRes.text();
    assert.ok(!xssResultHtml.includes("<script>"), "成功頁不得出現任何未轉義 <script>");
    assert.ok(!xssResultHtml.includes("<img src=x"), "成功頁不得出現未轉義 <img");
    assert.ok(xssResultHtml.includes("&lt;script&gt;alert(&#39;res&#39;)&lt;/script&gt;"));

    // 4. POST /login 拋出含 XSS 錯誤訊息 → 500 且完全轉義，且不含 javascript: 連結
    mode = "xss-error";
    const xssErrRes = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        site: "xhs",
        helper_token: "pair-xss-secret",
      }),
    });
    assert.equal(xssErrRes.status, 500);
    const xssErrHtml = await xssErrRes.text();
    assert.ok(!xssErrHtml.includes("<script>"), "錯誤頁不得反射原始 <script>");
    assert.ok(!xssErrHtml.includes("<img src=x"), "錯誤頁不得反射原始 <img");
    assert.ok(!xssErrHtml.toLowerCase().includes("javascript:"), "錯誤頁不得含 javascript: 連結");
    assert.ok(xssErrHtml.includes("&lt;script&gt;alert(&quot;err&quot;)&lt;/script&gt;"));

    // 5. 各種非法 / 跨源 return_to → 在 GET /login 與 POST /login 一律丟棄，不產生跳轉連結或腳本
    mode = "xss-result";
    const badReturns = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://evil.example/phish",
      "http://127.0.0.1:9999/other-port",
      "https://127.0.0.1:8788/wrong-scheme",
      "http://user:pass@127.0.0.1:8788/creds",
      "//evil.example/proto-relative",
    ];
    for (const badReturn of badReturns) {
      const formRes = await fetch(
        `${running.url}/login?site=xhs&return_to=${encodeURIComponent(badReturn)}`,
      );
      assert.equal(formRes.status, 200);
      const formHtml = await formRes.text();
      assert.ok(!formHtml.includes('name="return_to"'), `GET /login 應丟棄非法 return_to: ${badReturn}`);
      assert.ok(!formHtml.includes("evil.example"), `GET /login 不得反射跨源域名: ${badReturn}`);
      assert.ok(!formHtml.toLowerCase().includes("javascript:"), `GET /login 不得反射 javascript:: ${badReturn}`);

      const postRes = await fetch(`${running.url}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          site: "xhs",
          helper_token: "pair-xss-secret",
          return_to: badReturn,
        }),
      });
      assert.equal(postRes.status, 200);
      const postHtml = await postRes.text();
      assert.ok(!postHtml.includes("http-equiv=\"refresh\""), `POST /login 應丟棄非法 return_to meta refresh: ${badReturn}`);
      assert.ok(!postHtml.includes("立即返回"), `POST /login 應丟棄非法 return_to 連結: ${badReturn}`);
      assert.ok(!postHtml.includes("<script>"), `POST /login 不得輸出跳轉腳本: ${badReturn}`);
      assert.ok(!postHtml.includes("evil.example"), `POST /login 不得包含跨源位址: ${badReturn}`);
    }

    // 6. 同源 return_to（含特殊字元）→ 安全保留並轉義，無屬性逃逸或腳本注入
    const sameOriginReturn = `http://127.0.0.1:8788/ops?q="><script>alert(4)</script>&tab=1`;
    const formGood = await fetch(
      `${running.url}/login?site=xhs&return_to=${encodeURIComponent(sameOriginReturn)}`,
    );
    assert.equal(formGood.status, 200);
    const formGoodHtml = await formGood.text();
    assert.ok(formGoodHtml.includes('name="return_to"'));
    assert.ok(!formGoodHtml.includes("<script>alert(4)</script>"));

    const postGood = await fetch(`${running.url}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        site: "xhs",
        helper_token: "pair-xss-secret",
        return_to: sameOriginReturn,
      }),
    });
    assert.equal(postGood.status, 200);
    const postGoodHtml = await postGood.text();
    assert.ok(!postGoodHtml.includes("<script>"), "同源 return_to 不得造成腳本注入");
    assert.ok(postGoodHtml.includes("http-equiv=\"refresh\""));
    assert.ok(postGoodHtml.includes("login_ok=xhs"));
    assert.ok(postGoodHtml.includes("&amp;login_ok=xhs"));
  } finally {
    await running.close();
  }
});

test("Slice 6: 保留單次 CLI 執行模式原有參數與行為相容", async () => {
  const mod = await loadHelperModule();
  const jobCalls: Array<{ jobs: string[]; opts: { headless: boolean; server: string; token: string } }> = [];
  const logs: string[] = [];

  // 1. 無參數預設採集三站
  const allRes = await mod.runCli([], {
    defaultServer: "http://127.0.0.1:8788",
    defaultToken: "cli-ingest-tok",
    headless: false,
    runJobs: async (jobs, opts) => {
      jobCalls.push({ jobs, opts });
      return [{ ok: true }];
    },
    logger: { log: (...args: unknown[]) => logs.push(args.map(String).join(" ")), error: () => {} },
  });
  assert.equal(allRes.exitCode, 0);
  assert.deepEqual(jobCalls[0], {
    jobs: ["zhihu", "xhs", "xiaoheihe"],
    opts: { headless: false, server: "http://127.0.0.1:8788", token: "cli-ingest-tok" },
  });
  assert.ok(logs.some((line) => line.startsWith("SUMMARY ")));

  // 2. 指定單站參數 + HEADLESS=1
  const singleRes = await mod.runCli(["xhs"], {
    defaultServer: "http://127.0.0.1:8788",
    defaultToken: "cli-ingest-tok",
    headless: true,
    runJobs: async (jobs, opts) => {
      jobCalls.push({ jobs, opts });
      return [{ sourceId: "xhs-search" }];
    },
    logger: { log: () => {}, error: () => {} },
  });
  assert.equal(singleRes.exitCode, 0);
  assert.deepEqual(jobCalls[1], {
    jobs: ["xhs"],
    opts: { headless: true, server: "http://127.0.0.1:8788", token: "cli-ingest-tok" },
  });

  // 3. 真實子行程直接執行單次 CLI 模式且缺 INGEST_TOKEN → 依原行為 exit 1 並印出提示
  const scriptPath = fileURLToPath(new URL("../scripts/pw-collect.mjs", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: "child-v8" };
  delete env.INGEST_TOKEN;
  const child = spawnSync(process.execPath, [scriptPath, "xhs"], {
    env,
    encoding: "utf8",
  });
  assert.equal(child.status, 1, `缺少 INGEST_TOKEN 時應以 1 結束，實得 stderr: ${child.stderr}`);
  assert.match(child.stderr, /缺少 INGEST_TOKEN/);
});
