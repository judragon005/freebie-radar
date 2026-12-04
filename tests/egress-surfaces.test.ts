import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { Hono } from "hono";

// 故意在 selfhost 模式下且不配置 PRIVATE_EGRESS_HOSTS 启动，验证默认全拒绝私网与元数据
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.PRIVATE_EGRESS_HOSTS = "";
process.env.COOKIE_RUNNER_URL = "";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { ensureSources, runSource, BUILTIN_SOURCE_IDS } = await import("../src/server/collectors/index.ts");
const { saveProvider, searchExternal } = await import("../src/server/external/index.ts");

const app = new Hono();
let blockedServer: Server;
let blockedPort = 0;
let blockedHits: string[] = [];

let runnerServer: Server;
let runnerPort = 0;
let runnerHits: string[] = [];

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Local Feed</title>
  <item><title>免费领取测试工具永久版</title><link>https://example.com/tool-1</link><description>限时免费</description></item>
</channel></rss>`;

before(async () => {
  migrate();
  ensureSources();
  registerApi(app);

  blockedServer = createServer((req, res) => {
    blockedHits.push(req.url ?? "/");
    if (req.url === "/rss.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(SAMPLE_RSS);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, items: [{ title: "Leaked", url: "https://example.com/leak" }] }));
  });
  await new Promise<void>((r) => blockedServer.listen(0, "127.0.0.1", r));
  blockedPort = (blockedServer.address() as { port: number }).port;

  runnerServer = createServer((req, res) => {
    runnerHits.push(req.url ?? "/");
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, chrome: true }));
      return;
    }
    if (req.url === "/collect") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: [] }));
      return;
    }
    if (req.url === "/redirect-blocked") {
      res.writeHead(302, { location: `http://127.0.0.1:${blockedPort}/secret.json` });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "imported-local",
        label: "Imported Local",
        url: `http://127.0.0.1:${runnerPort}/search?q={{query}}`,
        listPath: "items",
        fieldMap: { title: "title", url: "url" },
      }),
    );
  });
  await new Promise<void>((r) => runnerServer.listen(0, "127.0.0.1", r));
  runnerPort = (runnerServer.address() as { port: number }).port;
});

after(async () => {
  blockedServer.closeAllConnections();
  runnerServer.closeAllConnections();
  await Promise.all([
    new Promise<void>((r) => blockedServer.close(() => r())),
    new Promise<void>((r) => runnerServer.close(() => r())),
  ]);
  closeDb();
});

test("出口面 1 (selfhost): External Provider 测试与查询默认拦截私网与云端元数据", async () => {
  blockedHits = [];
  saveProvider({
    id: "ssrf-priv",
    label: "SSRF Priv",
    enabled: true,
    config: {
      url: `http://127.0.0.1:${blockedPort}/search?q={{query}}`,
      listPath: "items",
      fieldMap: { title: "title", url: "url" },
    },
  });
  saveProvider({
    id: "ssrf-meta",
    label: "SSRF Meta",
    enabled: false,
    config: {
      url: "http://169.254.169.254/latest/meta-data/?q={{query}}",
      listPath: "items",
      fieldMap: { title: "title", url: "url" },
    },
  });

  const testPriv = await app.request("/api/external/providers/ssrf-priv/test", { method: "POST" });
  const privBody = (await testPriv.json()) as { ok: boolean; error?: string };
  assert.equal(privBody.ok, false);
  assert.match(privBody.error ?? "", /内网|保留/);

  const testMeta = await app.request("/api/external/providers/ssrf-meta/test", { method: "POST" });
  const metaBody = (await testMeta.json()) as { ok: boolean; error?: string };
  assert.equal(metaBody.ok, false);
  assert.match(metaBody.error ?? "", /元数据|metadata/i);

  const events: { type: string; value?: { ok: boolean; error?: string } }[] = [];
  await searchExternal({ query: "hello", providerIds: ["ssrf-priv"], skipCache: true }, (ev) => {
    events.push(ev as { type: string; value?: { ok: boolean; error?: string } });
  });
  const provEv = events.find((e) => e.type === "provider");
  assert.equal(provEv?.value?.ok, false);
  assert.match(provEv?.value?.error ?? "", /内网|保留/);
  assert.equal(blockedHits.length, 0, "被拦截的外部源不得发出任何请求");
});

test("出口面 2 (selfhost): /api/external/providers/import 拦截私网、十六进制 IP 与云端元数据", async () => {
  blockedHits = [];
  for (const url of [
    `http://127.0.0.1:${blockedPort}/def.json`,
    "http://0x7f000001/def.json",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
  ]) {
    const res = await app.request("/api/external/providers/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
    assert.equal(res.status, 400, `import 应拒绝 ${url}`);
  }
  assert.equal(blockedHits.length, 0);
});

test("出口面 3 (selfhost): 自訂 RSS 源建立/編輯/採集攔截私網與 FlareSolverr 繞過；內建種子源不受私網守衛干預", async () => {
  blockedHits = [];

  // 1) POST /api/sources 拒绝私网、整数 IP 与元数据，且不写入数据库
  for (const url of [
    `http://127.0.0.1:${blockedPort}/rss.xml`,
    "http://2130706433/rss.xml",
    "http://169.254.169.254/rss.xml",
  ]) {
    const res = await app.request("/api/sources", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Evil RSS", url }),
    });
    assert.equal(res.status, 400, `POST /api/sources 应拒绝 ${url}`);
  }
  assert.equal(get("SELECT id FROM sources WHERE name = 'Evil RSS'"), undefined);
  assert.equal(blockedHits.length, 0);

  // 2) 自定义源写入合法公网后，PATCH 改为私网或 flaresolverr 均被拒绝
  run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at) VALUES (?, ?, 'rss', 1, ?, 1800, ?)",
    "rss-custom-guard-test",
    "Custom Guard Test",
    JSON.stringify({ feeds: [{ id: "custom-guard-test", url: "https://example.com/feed.xml" }] }),
    new Date().toISOString(),
  );
  const badPatchPriv = await app.request("/api/sources/rss-custom-guard-test", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { feeds: [{ id: "x", url: `http://127.0.0.1:${blockedPort}/rss.xml` }] } }),
  });
  assert.equal(badPatchPriv.status, 400);

  const badPatchFlare = await app.request("/api/sources/rss-custom-guard-test", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { feeds: [{ id: "x", url: "https://example.com/feed.xml", via: "flaresolverr" }] } }),
  });
  assert.equal(badPatchFlare.status, 400);

  // 3) 即使数据库已有遗留私网/flaresolverr 自定义源，runSource 采集期仍强制拦截
  run(
    "UPDATE sources SET config = ? WHERE id = 'rss-custom-guard-test'",
    JSON.stringify({ feeds: [{ id: "x", url: `http://127.0.0.1:${blockedPort}/rss.xml` }] }),
  );
  const failedRun = await runSource("rss-custom-guard-test", { log: () => {} });
  assert.equal(failedRun.status, "failed");
  assert.match(failedRun.error ?? "", /内网|保留/);
  assert.equal(blockedHits.length, 0);

  run(
    "UPDATE sources SET config = ? WHERE id = 'rss-custom-guard-test'",
    JSON.stringify({ feeds: [{ id: "x", url: "https://example.com/feed.xml", via: "flaresolverr" }] }),
  );
  const failedFlare = await runSource("rss-custom-guard-test", { log: () => {} });
  assert.equal(failedFlare.status, "failed");
  assert.match(failedFlare.error ?? "", /FlareSolverr/);

  // 4) 新建同名自定义 RSS 不得覆盖内置种子 ID（防借壳绕过守卫）
  const collisionRes = await app.request("/api/sources", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "nodeseek", url: "https://example.invalid/override.xml" }),
  });
  const collisionJson = (await collisionRes.json()) as { id?: string };
  assert.ok(collisionJson.id && !BUILTIN_SOURCE_IDS.has(collisionJson.id), "自定义 RSS 不得占用内置种子 ID");

  // 5) 内置种子源（116 个 SEEDS）不受私网出口守卫干预
  const seedId = "rss-nodeseek";
  assert.equal(BUILTIN_SOURCE_IDS.has(seedId), true);
  const prevSeed = get<{ config: string }>("SELECT config FROM sources WHERE id = ?", seedId)!;
  try {
    run(
      "UPDATE sources SET config = ? WHERE id = ?",
      JSON.stringify({ feeds: [{ id: "nodeseek", url: `http://127.0.0.1:${blockedPort}/rss.xml`, limit: 5 }] }),
      seedId,
    );
    const seedRun = await runSource(seedId, { log: () => {} });
    assert.equal(seedRun.status, "ok", `内置种子源应保持不受私网守卫干預，实得 error=${seedRun.error}`);
    assert.equal(seedRun.fetched, 1);
  } finally {
    run("UPDATE sources SET config = ? WHERE id = ?", prevSeed.config, seedId);
  }
});

test("出口面 4 (selfhost): /api/cookies/test-runner 与 cookieIngestCollector 仅信任 COOKIE_RUNNER_URL 或 PRIVATE_EGRESS_HOSTS", async () => {
  blockedHits = [];
  runnerHits = [];
  const prevRunner = config.cookieRunnerUrl;

  try {
    // 1) 未配置或配置为其他地址时，请求体任意 runnerUrl（私网/公网/元数据）一律拒绝 400
    (config as { cookieRunnerUrl: string }).cookieRunnerUrl = `http://127.0.0.1:${runnerPort}`;

    for (const badUrl of [
      `http://127.0.0.1:${blockedPort}`,
      "http://169.254.169.254",
      "https://untrusted.example.com",
      `http://127.0.0.1:${runnerPort}/admin?x=1#`,
      `http://127.0.0.1:${runnerPort}?override=1`,
    ]) {
      const res = await app.request("/api/cookies/test-runner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runnerUrl: badUrl }),
      });
      assert.equal(res.status, 400, `未受信任的 runnerUrl 应返回 400: ${badUrl}`);
      const json = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(json.ok, false);
    }
    assert.equal(blockedHits.length, 0);

    // 2) 即使通过 PATCH /api/cookies 把数据库 settings.runnerUrl 改成未受信任地址，test-runner 与采集期仍一律拦截
    await app.request("/api/cookies", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runnerUrl: `http://127.0.0.1:${blockedPort}`,
        cookies: { xhs: "web_session=abc" },
      }),
    });
    const storedBlockedTest = await app.request("/api/cookies/test-runner", { method: "POST", body: "{}" });
    assert.equal(storedBlockedTest.status, 400);
    const storedBlockedCollect = await runSource("xhs-search", { log: () => {} });
    assert.equal(storedBlockedCollect.status, "failed");
    assert.equal(blockedHits.length, 0, "数据库里未受信任的 runnerUrl 严禁被探测或接收 Cookie");

    // 3) 匹配服务器环境变量 COOKIE_RUNNER_URL 时隐式放行
    const okTest = await app.request("/api/cookies/test-runner", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runnerUrl: `http://127.0.0.1:${runnerPort}` }),
    });
    assert.equal(okTest.status, 200);
    const okJson = (await okTest.json()) as { ok: boolean; chrome?: boolean };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.chrome, true);

    await app.request("/api/cookies", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runnerUrl: `http://127.0.0.1:${runnerPort}` }),
    });
    const okCollect = await runSource("xhs-search", { log: () => {} });
    assert.equal(okCollect.status, "ok");
    assert.ok(runnerHits.includes("/health"));
    assert.ok(runnerHits.includes("/collect"));

    // 4) 即使 COOKIE_RUNNER_URL 被误配为云端元数据，仍永久硬封锁
    (config as { cookieRunnerUrl: string }).cookieRunnerUrl = "http://169.254.169.254";
    const metaRunner = await app.request("/api/cookies/test-runner", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runnerUrl: "http://169.254.169.254" }),
    });
    assert.equal(metaRunner.status, 400);
    assert.match(((await metaRunner.json()) as { error?: string }).error ?? "", /元数据|metadata/i);
  } finally {
    (config as { cookieRunnerUrl: string }).cookieRunnerUrl = prevRunner;
  }
});

test("PRIVATE_EGRESS_HOSTS 环境变量在 public 模式下按白名单精确放行并拦截越界重定向", async () => {
  blockedHits = [];
  const script = `
    import assert from "node:assert/strict";
    import { Hono } from "hono";
    const { migrate, closeDb } = await import("./src/server/db.ts");
    const { ensureSources } = await import("./src/server/collectors/index.ts");
    const { registerApi } = await import("./src/server/routes.ts");

    migrate();
    ensureSources();
    const app = new Hono();
    registerApi(app);
    const admin = { authorization: "Bearer test-admin-tok", "content-type": "application/json" };

    // 白名单端口允许 import
    const okImport = await app.request("/api/external/providers/import", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ url: "http://127.0.0.1:${runnerPort}/provider.json" }),
    });
    assert.equal(okImport.status, 200);
    const imp = await okImport.json();
    assert.equal(imp.imported, 1);

    // 白名单源 302 重定向到未放行端口必须被逐跳守卫拦截
    const redirImport = await app.request("/api/external/providers/import", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ url: "http://127.0.0.1:${runnerPort}/redirect-blocked" }),
    });
    assert.equal(redirImport.status, 400);

    // 未在白名单的同机其他端口仍拦截
    const deniedImport = await app.request("/api/external/providers/import", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ url: "http://127.0.0.1:${blockedPort}/provider.json" }),
    });
    assert.equal(deniedImport.status, 400);

    // 白名单里的服务也可在 test-runner 通过
    const okRunner = await app.request("/api/cookies/test-runner", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ runnerUrl: "http://127.0.0.1:${runnerPort}" }),
    });
    assert.equal(okRunner.status, 200);
    assert.equal((await okRunner.json()).ok, true);

    // 公开多用户站下，普通用户个人 Webhook 严禁继承站长侧 PRIVATE_EGRESS_HOSTS（防跨租户 SSRF）
    const { validateWebhookUrl } = await import("./src/server/webhook.ts");
    assert.throws(
      () => validateWebhookUrl("http://127.0.0.1:${runnerPort}/hook"),
      /内网|保留|不允许/,
      "public 模式下个人 Webhook 不得继承 PRIVATE_EGRESS_HOSTS",
    );

    closeDb();
  `;
  const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_PATH: ":memory:",
        SITE_MODE: "public",
        ADMIN_TOKEN: "test-admin-tok",
        RATE_LIMIT_ENABLED: "false",
        PRIVATE_EGRESS_HOSTS: `127.0.0.1:${runnerPort}`,
        COOKIE_RUNNER_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("subprocess timeout")); }, 15_000);
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  assert.equal(res.status, 0, `public 模式白名单子进程测试失败:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  assert.equal(blockedHits.length, 0, "越界重定向与未放行端口不得触达目标服务");
});
