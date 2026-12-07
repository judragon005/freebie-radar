import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.TRUST_PROXY = "false";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.PRIVATE_EGRESS_HOSTS = "127.0.0.1";

const { migrate, closeDb } = await import("../src/server/db.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { registerSecurity } = await import("../src/server/security.ts");
const { saveProvider, searchExternal, DEFAULT_SEARCH_DEADLINE_MS } = await import("../src/server/external/index.ts");

let mockServer: Server;
let mockBaseUrl = "";
let customHandler: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;

before(async () => {
  migrate();
  ensureSources();

  mockServer = createServer((req, res) => {
    if (customHandler) {
      customHandler(req, res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ title: "Mock Result", url: "https://example.com/mock" }] }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr === "object");
  mockBaseUrl = `http://127.0.0.1:${addr.port}`;

  saveProvider({ id: "searchgal", enabled: false });
  saveProvider({
    id: "mock-ext",
    label: "Mock Ext",
    enabled: true,
    config: {
      url: `${mockBaseUrl}/search?q={{query}}`,
      listPath: "items",
      fieldMap: { title: "title", url: "url" },
    },
  });
});

after(async () => {
  customHandler = null;
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  closeDb();
});

test("防伪造限流：TRUST_PROXY=false 时伪造不同 X-Forwarded-For 无法绕过外部检索 8 次/分钟上限", async () => {
  const app = new Hono();
  registerApi(app);

  for (let i = 1; i <= 8; i += 1) {
    const res = await app.request(`/api/external/search?q=spoof-${i}&refresh=1`, {
      headers: { "x-forwarded-for": `198.51.100.${i}` },
    });
    assert.equal(res.status, 200, `第 ${i} 次请求应放行`);
    const body = await res.text();
    assert.match(body, /"type":"done"/);
  }

  const blocked = await app.request("/api/external/search?q=spoof-9&refresh=1", {
    headers: { "x-forwarded-for": "203.0.113.99" },
  });
  assert.equal(blocked.status, 429, "伪造新 X-Forwarded-For 仍应命中同一真实连接限流桶并返回 429");
  assert.ok(blocked.headers.get("retry-after"));
});

test("独立 SSE 并发池：单客端上限 2、客户端中断立即释放槽位，且不占用全局 16 槽短请求并发池", async () => {
  let holding = true;
  const held: ServerResponse[] = [];
  const replyOk = (res: ServerResponse) => {
    if (!res.writableEnded) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ title: "Held Hit", url: "https://example.com/held" }] }));
    }
  };
  customHandler = (_req, res) => {
    if (!holding) { replyOk(res); return; }
    held.push(res);
  };
  const releaseHeld = () => {
    holding = false;
    while (held.length) replyOk(held.shift()!);
  };

  try {
    const app = new Hono();
    registerApi(app);

    const s1 = await app.request("/api/external/search?q=pool-1&refresh=1");
    const s2 = await app.request("/api/external/search?q=pool-2&refresh=1");
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);

    // 2 条并发进行中，第 3 条即使伪造 X-Forwarded-For 也必须立即返回 429
    const s3 = await app.request("/api/external/search?q=pool-3&refresh=1", {
      headers: { "x-forwarded-for": "198.51.100.77" },
    });
    assert.equal(s3.status, 429, "单客端 SSE 超过 2 条应返回 429");

    // SSE 并发打满时主时间线短请求仍不受阻
    const timeline = await app.request("/api/items?limit=1");
    assert.equal(timeline.status, 200);

    // 客户端中断第 1 条 SSE 后，槽位应干净释放
    await s1.body?.cancel();
    await new Promise((r) => setTimeout(r, 30));

    const s4 = await app.request("/api/external/search?q=pool-4&refresh=1");
    assert.equal(s4.status, 200, "中断释放后应允许新 SSE 接入");

    releaseHeld();
    await Promise.all([s2.text(), s4.text()]);
  } finally {
    releaseHeld();
    customHandler = null;
  }

  // 验证 security.ts 的 16 槽短请求守卫豁免 /api/external/search
  const gate = new Hono();
  registerSecurity(gate);
  let releaseShort!: () => void;
  const shortWait = new Promise<void>((resolve) => { releaseShort = resolve; });
  gate.get("/api/short-wait", async (c) => { await shortWait; return c.json({ ok: true }); });
  gate.get("/api/external/search", (c) => c.json({ ok: true }));

  const pendingShort = Array.from({ length: 16 }, () => gate.request("/api/short-wait"));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal((await gate.request("/api/short-wait")).status, 429, "第 17 个短请求仍应被 16 槽守卫拦截");
  assert.equal((await gate.request("/api/external/search?q=bypass")).status, 200, "/api/external/search 必须豁免 16 槽短请求并发池");
  releaseShort();
  await Promise.all(pendingShort);
});

test("独立 SSE 并发池（TRUST_PROXY=true）：全站上限 6、单客端上限 2，且 6 条满载时不挤压 16 槽短请求", async () => {
  let holding = true;
  const held: ServerResponse[] = [];
  const replyOk = (res: ServerResponse) => {
    if (!res.writableEnded) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ title: "Released", url: "https://example.com/rel" }] }));
    }
  };
  customHandler = (req, res) => {
    if (req.url === "/release") {
      holding = false;
      while (held.length) replyOk(held.shift()!);
      res.writeHead(200);
      res.end("ok");
      return;
    }
    if (!holding) { replyOk(res); return; }
    held.push(res);
  };

  const script = `
    import assert from "node:assert/strict";
    import { Hono } from "hono";
    const { migrate, closeDb } = await import("./src/server/db.ts");
    const { ensureSources } = await import("./src/server/collectors/index.ts");
    const { registerApi } = await import("./src/server/routes.ts");
    const { saveProvider } = await import("./src/server/external/index.ts");

    migrate();
    ensureSources();
    saveProvider({ id: "searchgal", enabled: false });
    saveProvider({
      id: "mock-ext",
      label: "Mock Ext",
      enabled: true,
      config: { url: ${JSON.stringify(`${mockBaseUrl}/search?q={{query}}`)}, listPath: "items", fieldMap: { title: "title", url: "url" } },
    });

    const app = new Hono();
    let releaseShort;
    const shortGate = new Promise((r) => { releaseShort = r; });
    registerApi(app);
    app.get("/api/items/999999/probe", async (c) => { await shortGate; return c.json({ ok: true }); });

    const streams = [];
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      const a = await app.request("/api/external/search?q=g1&refresh=1", { headers: { "x-forwarded-for": ip } });
      const b = await app.request("/api/external/search?q=g2&refresh=1", { headers: { "x-forwarded-for": ip } });
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      streams.push(a, b);
    }

    // 第 4 个新 IP 被全站 6 槽上限拦截
    const seventh = await app.request("/api/external/search?q=g7&refresh=1", { headers: { "x-forwarded-for": "198.51.100.4" } });
    assert.equal(seventh.status, 429);

    // 全站 6 条 SSE 满载时，短请求池仍保留完整 16 槽预算（第 17 个才 429），主时间线亦正常
    const shortBatch = Array.from({ length: 16 }, () => app.request("/api/items/999999/probe"));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal((await app.request("/api/items/999999/probe")).status, 429);
    releaseShort();
    for (const r of await Promise.all(shortBatch)) assert.equal(r.status, 200);
    const timeline = await app.request("/api/items?limit=1", { headers: { "x-forwarded-for": "198.51.100.5" } });
    assert.equal(timeline.status, 200);

    // 取消 1 条 SSE 后，第 4 个 IP 立即获准接入
    await streams[0].body?.cancel();
    await new Promise((r) => setTimeout(r, 30));
    const eighth = await app.request("/api/external/search?q=g8&refresh=1", { headers: { "x-forwarded-for": "198.51.100.4" } });
    assert.equal(eighth.status, 200);
    streams.push(eighth);

    // 释放所有上游响应并清空流
    await fetch(${JSON.stringify(`${mockBaseUrl}/release`)});
    releaseShort();
    await Promise.all(streams.slice(1).map((r) => r.text()));
    closeDb();
  `;

  try {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_PATH: ":memory:",
          SITE_MODE: "public",
          TRUST_PROXY: "true",
          RATE_LIMIT_ENABLED: "false",
          PRIVATE_EGRESS_HOSTS: "127.0.0.1",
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
    assert.equal(result.status, 0, `TRUST_PROXY=true 子进程断言失败:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  } finally {
    while (held.length) {
      const target = held.shift()!;
      if (!target.writableEnded) {
        target.writeHead(200, { "content-type": "application/json" });
        target.end('{"items":[]}');
      }
    }
    customHandler = null;
  }
});

test("45s 总体截止时间透传：SearchGal 多入口串行重试超时立即中止、不继续试剩余入口，快源结果仍保留", async () => {
  assert.equal(DEFAULT_SEARCH_DEADLINE_MS, 45_000);

  const hitPaths: string[] = [];
  const held: ServerResponse[] = [];
  customHandler = (req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    hitPaths.push(path);
    if (path === "/search") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ title: "Fast Sibling", url: "https://example.com/fast" }] }));
      return;
    }
    if (path === "/sg-1/gal") {
      res.writeHead(500);
      res.end("upstream error");
      return;
    }
    if (path === "/sg-2/gal") {
      held.push(res);
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end('{"done":true}\n');
  };

  try {
    saveProvider({
      id: "searchgal",
      enabled: true,
      config: {
        baseUrl: `${mockBaseUrl}/sg-1`,
        fallbacks: [`${mockBaseUrl}/sg-2`, `${mockBaseUrl}/sg-3`],
        timeoutMs: 25_000,
      },
    });

    const events: unknown[] = [];
    const started = Date.now();
    await searchExternal(
      {
        query: "deadline-check",
        providerIds: ["searchgal", "mock-ext"],
        skipCache: true,
        // 1500ms 使 curl --max-time Math.round(1500/1000)=2s (2000ms) > 1500ms，確保總 AbortSignal 必先於單次 curl 超時觸發
        deadlineMs: 1_500,
      },
      (ev) => { events.push(ev); },
    );
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 4000, `总体截止时间 1500ms 应迅速收敛，实际耗时 ${elapsed}ms`);
    assert.ok(hitPaths.includes("/sg-1/gal"), "应先尝试第 1 个入口");
    assert.ok(hitPaths.includes("/sg-2/gal"), "第 1 个入口失败后应切到第 2 个入口");
    assert.equal(hitPaths.includes("/sg-3/gal"), false, "总体截止时间到期后不得再尝试第 3 个入口");

    const providerEvents = events.filter((e): e is { type: "provider"; value: { provider: string; ok: boolean; hits: unknown[]; error?: string } } =>
      Boolean(e && typeof e === "object" && (e as { type?: string }).type === "provider"),
    );
    const fast = providerEvents.find((e) => e.value.provider === "mock-ext");
    const slow = providerEvents.find((e) => e.value.provider === "searchgal");
    const done = events.find((e): e is { type: "done"; providers: number; hits: number; existing: number } =>
      Boolean(e && typeof e === "object" && (e as { type?: string }).type === "done"),
    );

    assert.ok(fast && fast.value.ok && fast.value.hits.length === 1, "同轮快速源的结果应完整保留");
    assert.ok(slow && !slow.value.ok, "超时源应标记为失败");
    assert.match(slow!.value.error ?? "", /超时|abort/i);
    assert.deepEqual(done, { type: "done", providers: 2, hits: 1, existing: 0 });
  } finally {
    saveProvider({ id: "searchgal", enabled: false });
    while (held.length) {
      const target = held.shift()!;
      if (!target.writableEnded) target.end();
    }
    customHandler = null;
  }
});

test("客户端中断 SSE 时向外部检索传播取消信号并中止上游请求；服务器 requestTimeout 高于 45s 截止线", async () => {
  let upstreamArrived!: () => void;
  const arrived = new Promise<void>((resolve) => { upstreamArrived = resolve; });
  let upstreamClosed!: () => void;
  const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
  const held: ServerResponse[] = [];

  customHandler = (req, res) => {
    held.push(res);
    req.on("close", () => upstreamClosed());
    upstreamArrived();
  };

  try {
    const app = new Hono();
    registerApi(app);

    const sseRes = await app.request("/api/external/search?q=cancel-me&refresh=1");
    assert.equal(sseRes.status, 200);
    await arrived;

    const cancelStarted = Date.now();
    await sseRes.body?.cancel();
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("上游请求未在客户端中断后及时取消")), 2000)),
    ]);
    assert.ok(Date.now() - cancelStarted < 2000);
  } finally {
    while (held.length) {
      const target = held.shift()!;
      if (!target.writableEnded) target.end();
    }
    customHandler = null;
  }

  // 服务器层短请求超时必须大于 45s 外部检索截止时间，不再于 30s 腰斩合法 SSE
  const serverIndex = readFileSync(resolve(import.meta.dirname, "../src/server/index.ts"), "utf8");
  const match = /server\.requestTimeout\s*=\s*([0-9_]+)/.exec(serverIndex);
  assert.ok(match, "src/server/index.ts 应显式设置 server.requestTimeout");
  const requestTimeoutMs = Number(match![1]!.replace(/_/g, ""));
  assert.ok(requestTimeoutMs >= 60_000, `server.requestTimeout 应 >= 60_000ms，实得 ${requestTimeoutMs}`);
});

test("SSE 路由在内部检索异常时输出具名 event: error 帧并释放并发槽位", async () => {
  const { run } = await import("../src/server/db.ts");
  const app = new Hono();
  registerApi(app);

  // 通过临时改名 external_providers 触发 searchExternal 真实抛错，经由真实 /api/external/search SSE 接缝验证
  run("ALTER TABLE external_providers RENAME TO external_providers_bak");
  try {
    const res = await app.request("/api/external/search?q=trigger-error&refresh=1");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/i);
    const body = await res.text();
    assert.match(body, /^event:\s*error$/m, `应输出具名 event: error 帧，实得：\n${body}`);
    const dataLine = body.split(/\r?\n/).find((l) => l.startsWith("data:"));
    assert.ok(dataLine, "具名 error 帧应携带 data 载荷");
    const payload = JSON.parse(dataLine!.slice(5).trim()) as { error?: string };
    assert.ok(payload.error && payload.error.length > 0, "error 字段应为非空错误描述");
  } finally {
    run("ALTER TABLE external_providers_bak RENAME TO external_providers");
  }

  // 异常收尾后 SSE 并发槽位已正确释放，后续正常请求不受阻
  const okRes = await app.request("/api/external/search?q=after-error&refresh=1");
  assert.equal(okRes.status, 200);
  await okRes.text();
});
