import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import type { HttpClient, HttpResponse } from "../src/server/http.ts";
import type { CollectContext } from "../src/server/collectors/types.ts";

// Must isolate SQLite & egress env before importing server modules
process.env.DATABASE_PATH = ":memory:";
process.env.PRIVATE_EGRESS_HOSTS = "";
process.env.COOKIE_RUNNER_URL = "";
process.env.FLARESOLVERR_URL = "";

const { migrate, run, closeDb } = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");
const { releaseFlareSession } = await import("../src/server/flaresolverr.ts");
const { updateCookieSettings } = await import("../src/server/cookie-store.ts");
const { EgressGuardError } = await import("../src/server/egress-guard.ts");
const { linuxdoCollector } = await import("../src/server/collectors/linuxdo.ts");
const { telegramCollector } = await import("../src/server/collectors/telegram.ts");
const { v2exCollector } = await import("../src/server/collectors/v2ex.ts");
const { cookieIngestCollector } = await import("../src/server/collectors/cookie.ts");

type FakeJsonResult = { status?: number; data?: unknown; response?: HttpResponse };

function makeHttp(handlers: {
  json?: (url: string) => Promise<FakeJsonResult> | FakeJsonResult;
  text?: (url: string) => Promise<Partial<HttpResponse>> | Partial<HttpResponse>;
}) {
  const calls: string[] = [];
  const client = {
    raw: async (url: string) => {
      calls.push(url);
      throw new Error(`unexpected raw call: ${url}`);
    },
    text: async (url: string) => {
      calls.push(url);
      if (!handlers.text) throw new Error(`unexpected text call: ${url}`);
      const r = await handlers.text(url);
      return {
        url: r.url ?? url,
        status: r.status ?? 200,
        headers: r.headers ?? {},
        body: r.body ?? "",
      };
    },
    json: async <T = unknown>(url: string) => {
      calls.push(url);
      if (!handlers.json) throw new Error(`unexpected json call: ${url}`);
      const r = await handlers.json(url);
      const status = r.status ?? 200;
      const body = r.response?.body ?? JSON.stringify(r.data ?? null);
      return {
        status,
        data: (r.data ?? null) as T,
        response: r.response ?? { url, status, headers: {}, body },
      };
    },
  } as unknown as HttpClient;
  return { client, calls };
}

function makeCtx(http: HttpClient, over: Partial<Omit<CollectContext, "http">> = {}): CollectContext {
  return {
    sourceId: over.sourceId ?? "test-source",
    config: over.config ?? {},
    cursor: over.cursor ?? null,
    maxItems: over.maxItems ?? 50,
    http,
    log: over.log ?? (() => {}),
  };
}

/**
 * Helper to run a test with stubbed FlareSolverr endpoint via globalThis.fetch,
 * ensuring releaseFlareSession() and restoration of globals on exit.
 */
async function withMockFlare(
  responder: (targetUrl: string) => { status: number; response: string },
  fn: (flareCmds: string[]) => Promise<void>,
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevUrl = config.flaresolverrUrl;
  const flareCmds: string[] = [];

  (config as { flaresolverrUrl: string }).flaresolverrUrl = "http://flare.test.local:8191";
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const reqBody = JSON.parse(String(init?.body ?? "{}")) as { cmd?: string; url?: string };
    flareCmds.push(String(reqBody.cmd ?? ""));
    if (reqBody.cmd === "sessions.create" || reqBody.cmd === "sessions.destroy") {
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const sol = responder(String(reqBody.url ?? ""));
    return new Response(
      JSON.stringify({
        status: "ok",
        solution: { status: sol.status, url: reqBody.url, response: sol.response },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    await fn(flareCmds);
  } finally {
    await releaseFlareSession();
    (config as { flaresolverrUrl: string }).flaresolverrUrl = prevUrl;
    globalThis.fetch = prevFetch;
  }
}

const SAMPLE_LINUXDO_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>LINUX DO - 福利羊毛</title>
    <item>
      <title>免费送 10 个 Cursor 兑换码</title>
      <link>https://linux.do/t/topic/3166375</link>
      <description><![CDATA[<p>限时免费领取<img src="https://linux.do/uploads/cover.png" /></p>]]></description>
      <dc:creator>alice</dc:creator>
      <category>福利羊毛</category>
      <pubDate>Fri, 01 May 2026 08:00:00 +0000</pubDate>
    </item>
    <item>
      <title>另一个板块帖子</title>
      <link>https://linux.do/t/topic/3166400</link>
      <description>普通讨论</description>
      <dc:creator>bob</dc:creator>
      <category>开发调优</category>
      <pubDate>Fri, 01 May 2026 09:00:00 +0000</pubDate>
    </item>
  </channel>
</rss>`;

const SAMPLE_TG_HTML = `
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message" data-post="freedeals/101">
    <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn.t.me/photo101.jpg')"></a>
    <div class="tgme_widget_message_text">名称：白蛇传 4K 修复版 描述：限时免费转存<br/>网盘链接 https://pan.example.com/1</div>
    <time datetime="2026-05-01T10:00:00+00:00"></time>
  </div>
</div>
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message" data-post="freedeals/102">
    <div class="tgme_widget_message_text">《漂流瓶》 分类: #教程 #资料 1. 【免费】TypeScript 实战电子书 2. 【限免】Node.js 性能调优指南</div>
    <time datetime="2026-05-01T11:00:00+00:00"></time>
  </div>
</div>`;

describe("linuxdoCollector", () => {
  test("直连分类 RSS 成功解析话题 ID、游标与封面图", async () => {
    const { client, calls } = makeHttp({
      text: () => ({ status: 200, body: SAMPLE_LINUXDO_RSS }),
    });

    const res = await linuxdoCollector.collect(
      makeCtx(client, { config: { categoryId: 36, rssSlug: "welfare", categoryName: "福利羊毛" } }),
    );
    assert.deepEqual(calls, ["https://linux.do/c/welfare/36.rss"]);
    assert.equal(res.degraded, null);
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0]!.externalId, "3166375");
    assert.equal(res.items[0]!.author, "alice");
    assert.equal(res.items[0]!.imageUrl, "https://linux.do/uploads/cover.png");
    assert.equal(res.cursor, "3166400");
  });

  test("HTTP 429 限流直接降级跳过，不回落 latest.rss 或 FlareSolverr", async () => {
    const { client, calls } = makeHttp({
      text: () => ({ status: 429, body: "Too Many Requests" }),
    });

    const res = await linuxdoCollector.collect(
      makeCtx(client, { cursor: "3100000", config: { categoryId: 36, rssSlug: "welfare", categoryName: "福利羊毛" } }),
    );
    assert.deepEqual(calls, ["https://linux.do/c/welfare/36.rss"]);
    assert.deepEqual(res.items, []);
    assert.equal(res.cursor, "3100000");
    assert.match(String(res.degraded), /429/);
  });

  test("分类 RSS 失败时兜底 latest.rss 并按 categoryName 过滤", async () => {
    const { client, calls } = makeHttp({
      text: (url) => {
        if (url.includes("/c/welfare/36.rss")) return { status: 500, body: "err" };
        return { status: 200, body: SAMPLE_LINUXDO_RSS };
      },
    });

    const res = await linuxdoCollector.collect(
      makeCtx(client, { config: { categoryId: 36, rssSlug: "welfare", categoryName: "福利羊毛" } }),
    );
    assert.equal(calls.length, 2);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]!.externalId, "3166375");
    assert.match(String(res.degraded), /分类 RSS 失败/);
  });

  test("直连 403 时降级 FlareSolverr 并正确释放会话", async () => {
    const { client } = makeHttp({
      text: () => ({ status: 403, body: "Cloudflare challenge" }),
    });

    await withMockFlare(
      () => ({ status: 200, response: SAMPLE_LINUXDO_RSS }),
      async (cmds) => {
        const res = await linuxdoCollector.collect(
          makeCtx(client, { config: { categoryId: 36, rssSlug: "welfare", categoryName: "福利羊毛" } }),
        );
        assert.equal(res.items.length, 2);
        assert.ok(cmds.includes("sessions.create"));
        assert.ok(cmds.includes("request.get"));
      },
    );
  });
});

describe("telegramCollector", () => {
  test("直连解析频道 HTML，清理脏标题并支持 splitNumbered 拆条", async () => {
    const { client } = makeHttp({
      text: () => ({ status: 200, body: SAMPLE_TG_HTML }),
    });

    const res = await telegramCollector.collect(
      makeCtx(client, { config: { channels: ["freedeals"], splitNumbered: true } }),
    );
    assert.equal(res.degraded, null);
    assert.equal(res.items.length, 3);

    assert.equal(res.items[0]!.externalId, "freedeals/101");
    assert.equal(res.items[0]!.title, "白蛇传 4K 修复版");
    assert.equal(res.items[0]!.imageUrl, "https://cdn.t.me/photo101.jpg");

    assert.equal(res.items[1]!.externalId, "freedeals/102-0");
    assert.equal(res.items[1]!.url, "https://t.me/s/freedeals/102?part=0");
    assert.match(res.items[1]!.title, /TypeScript 实战电子书/);
    assert.equal(res.items[2]!.externalId, "freedeals/102-1");
    assert.equal(res.items[2]!.url, "https://t.me/s/freedeals/102?part=1");
  });

  test("直连无消息时降级 FlareSolverr；未配置 channels 或全部失败时抛错", async () => {
    const { client: emptyDirect } = makeHttp({
      text: () => ({ status: 503, body: "" }),
    });

    await withMockFlare(
      () => ({ status: 200, response: SAMPLE_TG_HTML }),
      async (cmds) => {
        const res = await telegramCollector.collect(
          makeCtx(emptyDirect, { config: { channels: ["freedeals"] } }),
        );
        assert.equal(res.items.length, 2);
        assert.ok(cmds.includes("request.get"));
      },
    );

    await assert.rejects(
      () => telegramCollector.collect(makeCtx(emptyDirect, { config: { channels: ["badchan"] } })),
      /全部频道失败/,
    );
    await assert.rejects(
      () => telegramCollector.collect(makeCtx(emptyDirect, { config: { channels: [] } })),
      /未配置 channels/,
    );
  });
});

describe("v2exCollector", () => {
  const sampleTopics = [
    {
      id: 1001,
      title: "送 5 个域名优惠码",
      url: "https://www.v2ex.com/t/1001",
      content: "先到先得",
      content_rendered: '<p>先到先得 <img src="https://i.v2ex.co/a.png"></p>',
      created: 1_790_000_000,
      replies: 12,
      member: { username: "v2user" },
      node: { name: "free" },
    },
    {
      id: 1005,
      title: "免费 API 额度",
      url: "",
      content: "注册即送",
      created: 1_790_003_600,
      node: { name: "deals" },
    },
  ];

  test("直连 JSON 解析话题、游标推进与空列表保持原游标", async () => {
    const { client } = makeHttp({
      json: () => ({ status: 200, data: sampleTopics }),
    });

    const res = await v2exCollector.collect(makeCtx(client, { config: { node: "free" } }));
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0]!.externalId, "1001");
    assert.equal(res.items[0]!.author, "v2user");
    assert.equal(res.items[0]!.imageUrl, "https://i.v2ex.co/a.png");
    assert.equal(res.items[1]!.url, "https://www.v2ex.com/t/1005");
    assert.equal(res.cursor, "1005");

    const { client: emptyClient } = makeHttp({ json: () => ({ status: 200, data: [] }) });
    const empty = await v2exCollector.collect(makeCtx(emptyClient, { cursor: "999" }));
    assert.deepEqual(empty.items, []);
    assert.equal(empty.cursor, "999");
  });

  test("直连失败降级 FlareSolverr（含 <pre> 解包）；畸形响应或无 FlareSolverr 抛错", async () => {
    const { client: failDirect } = makeHttp({
      json: () => ({ status: 403, data: null }),
    });

    await withMockFlare(
      () => ({ status: 200, response: `<html><body><pre>${JSON.stringify(sampleTopics)}</pre></body></html>` }),
      async (cmds) => {
        const res = await v2exCollector.collect(makeCtx(failDirect, { config: { node: "free" } }));
        assert.equal(res.items.length, 2);
        assert.equal(res.cursor, "1005");
        assert.ok(cmds.includes("request.get"));
      },
    );

    await assert.rejects(
      () => v2exCollector.collect(makeCtx(failDirect, { config: { node: "free" } })),
      /V2EX HTTP 403/,
    );

    const { client: badPayload } = makeHttp({
      json: () => ({ status: 200, data: { message: "Rate Limit Exceeded" } }),
    });
    await assert.rejects(
      () => v2exCollector.collect(makeCtx(badPayload, { config: { node: "free" } })),
      /V2EX 返回异常/,
    );
  });
});

describe("cookieIngestCollector", () => {
  type CapturedReq = { method?: string; url?: string; auth?: string; body?: Record<string, unknown> };
  let runnerServer: Server;
  let runnerPort = 0;
  const captured: CapturedReq[] = [];
  let runnerMode: "ok" | "needLogin" | "error500" = "ok";
  let hitCount = 0;

  before(async () => {
    migrate();
    runnerServer = createServer(async (req, res) => {
      hitCount += 1;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      captured.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
      });
      if (runnerMode === "needLogin") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, needLogin: true, error: "session expired" }));
        return;
      }
      if (runnerMode === "error500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "chrome crashed" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          items: [
            {
              externalId: "xhs-1",
              url: "https://www.xiaohongshu.com/explore/1",
              title: "免费领取咖啡券",
              summary: "限今日",
              content: "  完整正文内容  ",
              author: "羊毛君",
            },
            {
              url: "https://www.xiaohongshu.com/explore/2",
              title: "   ",
            },
            {
              url: "https://www.xiaohongshu.com/explore/3",
              title: "第二条有效福利",
            },
          ],
        }),
      );
    });
    await new Promise<void>((r) => runnerServer.listen(0, "127.0.0.1", r));
    runnerPort = (runnerServer.address() as { port: number }).port;
  });

  after(async () => {
    runnerServer.closeAllConnections();
    await new Promise<void>((r) => runnerServer.close(() => r()));
    closeDb();
  });

  test("未知源、未配置 Cookie、私网未放行与含查询参数地址均被拒绝且零请求触达", async () => {
    const { client } = makeHttp({});
    hitCount = 0;

    await assert.rejects(
      () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "unknown-source" })),
      /未知登录态数据源/,
    );

    await assert.rejects(
      () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "xhs-search" })),
      /未配置 xhs Cookie/,
    );

    // 配置 Cookie 与本地回环地址，但未加入 COOKIE_RUNNER_URL 或 PRIVATE_EGRESS_HOSTS -> 出口守卫拒绝
    updateCookieSettings({
      runnerUrl: `http://127.0.0.1:${runnerPort}`,
      cookies: { xhs: "web_session=abc123" },
    });
    await assert.rejects(
      () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "xhs-search" })),
      EgressGuardError,
    );
    assert.equal(hitCount, 0, "私网未放行时不得发出任何请求");

    // 即使匹配 COOKIE_RUNNER_URL，携带 query 参数也必须被拒
    const prevRunner = config.cookieRunnerUrl;
    try {
      (config as { cookieRunnerUrl: string }).cookieRunnerUrl = `http://127.0.0.1:${runnerPort}`;
      updateCookieSettings({ runnerUrl: `http://127.0.0.1:${runnerPort}?evil=1` });
      await assert.rejects(
        () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "xhs-search" })),
        EgressGuardError,
      );
      assert.equal(hitCount, 0);
    } finally {
      (config as { cookieRunnerUrl: string }).cookieRunnerUrl = prevRunner;
    }
  });

  test("通过 COOKIE_RUNNER_URL / PRIVATE_EGRESS_HOSTS 放行回环执行器，完成抓取解析与错误语义转换", async () => {
    const { client } = makeHttp({});
    const prevRunner = config.cookieRunnerUrl;
    const prevHosts = config.privateEgressHosts;
    const prevIngest = config.ingestToken;

    run("INSERT OR IGNORE INTO subscriptions (keyword, created_at) VALUES (?, ?)", "自定义订阅词", new Date().toISOString());

    try {
      // 1) 通过 PRIVATE_EGRESS_HOSTS 白名单放行并携带 ingestToken
      (config as { cookieRunnerUrl: string }).cookieRunnerUrl = "";
      (config as { privateEgressHosts: string[] }).privateEgressHosts = [`127.0.0.1:${runnerPort}`];
      (config as { ingestToken: string }).ingestToken = "tok-secret";
      updateCookieSettings({
        runnerUrl: `http://127.0.0.1:${runnerPort}/`,
        xhsProxy: "http://proxy.internal:8080",
        cookies: { xhs: "web_session=abc123; a1=xyz" },
      });

      runnerMode = "ok";
      captured.length = 0;
      const res = await cookieIngestCollector.collect(
        makeCtx(client, { sourceId: "xhs-search", maxItems: 10 }),
      );

      const reqInfo = captured[captured.length - 1];
      assert.equal(reqInfo?.method, "POST");
      assert.equal(reqInfo?.url, "/collect");
      assert.equal(reqInfo?.auth, "Bearer tok-secret");
      assert.equal(reqInfo?.body?.site, "xhs");
      assert.equal(reqInfo?.body?.proxy, "http://proxy.internal:8080");
      assert.equal(Array.isArray(reqInfo?.body?.keywords), true);

      assert.equal(res.items.length, 2, "空标题条目应被过滤");
      assert.equal(res.items[0]!.externalId, "xhs-1");
      assert.equal(res.items[0]!.content, "完整正文内容");
      assert.deepEqual(res.items[0]!.tags, ["xhs", "cookie-vps"]);
      assert.equal(res.items[1]!.externalId, "https://www.xiaohongshu.com/explore/3");

      // 1b) PRIVATE_EGRESS_HOSTS 为空时，通过 COOKIE_RUNNER_URL 隐式白名单放行回环执行器
      (config as { privateEgressHosts: string[] }).privateEgressHosts = [];
      (config as { cookieRunnerUrl: string }).cookieRunnerUrl = `http://127.0.0.1:${runnerPort}`;
      updateCookieSettings({
        runnerUrl: `http://127.0.0.1:${runnerPort}`,
        cookies: { xhs: "web_session=abc123; a1=xyz" },
      });
      captured.length = 0;
      const resImplicit = await cookieIngestCollector.collect(
        makeCtx(client, { sourceId: "xhs-search", maxItems: 10 }),
      );
      assert.equal(captured.length, 1);
      assert.equal(captured[0]?.method, "POST");
      assert.equal(captured[0]?.url, "/collect");
      assert.equal(resImplicit.items.length, 2);

      // 2) needLogin=true 错误语义
      runnerMode = "needLogin";
      await assert.rejects(
        () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "xhs-search" })),
        /Cookie 已失效，请重新粘贴更新: session expired/,
      );

      // 3) 一般 500 错误透传
      runnerMode = "error500";
      await assert.rejects(
        () => cookieIngestCollector.collect(makeCtx(client, { sourceId: "xhs-search" })),
        /chrome crashed/,
      );
    } finally {
      (config as { cookieRunnerUrl: string }).cookieRunnerUrl = prevRunner;
      (config as { privateEgressHosts: readonly string[] }).privateEgressHosts = prevHosts;
      (config as { ingestToken: string }).ingestToken = prevIngest;
    }
  });
});
