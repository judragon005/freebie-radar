import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { HttpClient, HttpResponse } from "../src/server/http.ts";
import type { CollectContext } from "../src/server/collectors/types.ts";
import { bskyCollector } from "../src/server/collectors/bsky.ts";
import { cheapsharkCollector } from "../src/server/collectors/cheapshark.ts";
import { epicCollector } from "../src/server/collectors/epic.ts";
import { gamerpowerCollector } from "../src/server/collectors/gamerpower.ts";
import { githubCollector } from "../src/server/collectors/github.ts";
import { gogCollector } from "../src/server/collectors/gog.ts";
import { mockCollector } from "../src/server/collectors/mock.ts";
import { steamCollector } from "../src/server/collectors/steam.ts";

type FakeCall = { method: "json" | "text" | "raw"; url: string; headers?: Record<string, string> };
type FakeJsonResult = { status?: number; data?: unknown; response?: HttpResponse };

function makeHttp(handlers: {
  json?: (url: string, opts?: { headers?: Record<string, string> }) => Promise<FakeJsonResult> | FakeJsonResult;
  text?: (url: string, opts?: { headers?: Record<string, string> }) => Promise<Partial<HttpResponse>> | Partial<HttpResponse>;
}) {
  const calls: FakeCall[] = [];
  const client = {
    raw: async (url: string, opts?: { headers?: Record<string, string> }) => {
      calls.push({ method: "raw", url, headers: opts?.headers });
      throw new Error(`unexpected raw call: ${url}`);
    },
    text: async (url: string, opts?: { headers?: Record<string, string> }) => {
      calls.push({ method: "text", url, headers: opts?.headers });
      if (!handlers.text) throw new Error(`unexpected text call: ${url}`);
      const r = await handlers.text(url, opts);
      return {
        url: r.url ?? url,
        status: r.status ?? 200,
        headers: r.headers ?? {},
        body: r.body ?? "",
      };
    },
    json: async <T = unknown>(url: string, opts?: { headers?: Record<string, string> }) => {
      calls.push({ method: "json", url, headers: opts?.headers });
      if (!handlers.json) throw new Error(`unexpected json call: ${url}`);
      const r = await handlers.json(url, opts);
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

function makeCtx(
  http: HttpClient,
  over: Partial<Omit<CollectContext, "http">> = {},
): CollectContext {
  return {
    sourceId: over.sourceId ?? "test-source",
    config: over.config ?? {},
    cursor: over.cursor ?? null,
    maxItems: over.maxItems ?? 50,
    http,
    log: over.log ?? (() => {}),
  };
}

describe("bskyCollector", () => {
  test("解析外链 embed 与纯文本帖子，跳过无 uri/空文本条目并遵守 maxItems", async () => {
    const { client, calls } = makeHttp({
      json: () => ({
        status: 200,
        data: {
          feed: [
            {
              post: {
                uri: "at://did:plc:1/app.bsky.feed.post/rkey1",
                author: { handle: "deals.bsky.social", displayName: "Deals Bot" },
                record: { text: "限时免费领取！\n详情见链接", createdAt: "2026-05-01T10:00:00Z" },
                embed: {
                  external: {
                    uri: "https://store.example.com/free-game",
                    title: "Free Game Deal",
                    description: "100% off today",
                    thumb: "https://cdn.example.com/thumb1.jpg",
                  },
                },
              },
            },
            {
              post: {
                uri: "at://did:plc:1/app.bsky.feed.post/rkey2",
                author: { handle: "deals.bsky.social" },
                record: { text: "纯文本福利帖", createdAt: "2026-05-01T09:00:00Z" },
                embed: { images: [{ fullsize: "https://cdn.example.com/img2.png" }] },
              },
            },
            { post: { uri: "at://did:plc:1/app.bsky.feed.post/empty", record: { text: "   " } } },
            { post: { record: { text: "no uri" } } },
          ],
        },
      }),
    });

    const res = await bskyCollector.collect(
      makeCtx(client, { config: { actors: ["deals.bsky.social"], limitPerActor: 99 }, maxItems: 10 }),
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /limit=30/, "limitPerActor 应被上限截断到 30");
    assert.equal(res.degraded, null);
    assert.equal(res.cursor, null);
    assert.equal(res.items.length, 2);

    assert.equal(res.items[0]!.externalId, "at://did:plc:1/app.bsky.feed.post/rkey1");
    assert.equal(res.items[0]!.url, "https://store.example.com/free-game");
    assert.match(res.items[0]!.title, /^Free Game Deal — 限时免费领取！/);
    assert.equal(res.items[0]!.author, "Deals Bot");
    assert.equal(res.items[0]!.imageUrl, "https://cdn.example.com/thumb1.jpg");
    assert.deepEqual(res.items[0]!.tags, ["bsky", "deals.bsky.social"]);

    assert.equal(res.items[1]!.url, "https://bsky.app/profile/deals.bsky.social/post/rkey2");
    assert.equal(res.items[1]!.imageUrl, "https://cdn.example.com/img2.png");
  });

  test("多账号部分失败时返回降级信息；全部失败或未配置 actors 时抛错", async () => {
    const { client: partialClient } = makeHttp({
      json: (url) => {
        if (url.includes("bad.bsky")) return { status: 500, data: {} };
        return {
          status: 200,
          data: {
            feed: [
              {
                post: {
                  uri: "at://did:plc:2/app.bsky.feed.post/ok1",
                  author: { handle: "good.bsky" },
                  record: { text: "免费额度" },
                },
              },
            ],
          },
        };
      },
    });
    const partial = await bskyCollector.collect(
      makeCtx(partialClient, { config: { actors: ["bad.bsky", "good.bsky"] } }),
    );
    assert.equal(partial.items.length, 1);
    assert.match(String(partial.degraded), /bad\.bsky HTTP 500/);

    const { client: failClient } = makeHttp({
      json: () => {
        throw new Error("socket hang up");
      },
    });
    await assert.rejects(
      () => bskyCollector.collect(makeCtx(failClient, { config: { actors: ["a.bsky"] } })),
      /全部 Bluesky 账号失败/,
    );

    await assert.rejects(
      () => bskyCollector.collect(makeCtx(failClient, { config: { actors: [] } })),
      /未配置 actors/,
    );
  });
});

describe("cheapsharkCollector", () => {
  test("解析免费与低价游戏，映射商店名、Steam 链接与封面、categoryHint", async () => {
    const { client, calls } = makeHttp({
      json: () => ({
        status: 200,
        data: [
          {
            dealID: "deal-free-1",
            title: "Portal Free",
            storeID: "1",
            gameID: "100",
            salePrice: "0.00",
            normalPrice: "19.99",
            savings: "100.00",
            steamRatingPercent: "98",
            steamAppID: "400",
            thumb: "https://example.com/fallback.jpg",
          },
          {
            dealID: "deal-paid-2",
            title: "Indie Bargain",
            storeID: "99",
            gameID: "200",
            salePrice: "0.99",
            normalPrice: "9.99",
            savings: "90.09",
            thumb: "https://example.com/indie.jpg",
          },
        ],
      }),
    });

    const res = await cheapsharkCollector.collect(
      makeCtx(client, { config: { upperPrice: 1, pageSize: 20 }, maxItems: 10 }),
    );
    assert.match(calls[0]!.url, /upperPrice=1&pageSize=10&onSale=1/);
    assert.equal(res.items.length, 2);

    const [freeItem, paidItem] = res.items;
    assert.equal(freeItem!.externalId, "deal-free-1");
    assert.equal(freeItem!.url, "https://store.steampowered.com/app/400");
    assert.match(freeItem!.title, /^【免费领】 Portal Free \(Steam 原价 \$19\.99\)$/);
    assert.match(freeItem!.summary ?? "", /Steam 好评 98%/);
    assert.equal(freeItem!.categoryHint, "game");
    assert.deepEqual(freeItem!.tags, ["game", "steam", "free"]);
    assert.match(freeItem!.imageUrl ?? "", /steam\/apps\/400\/header\.jpg$/);

    assert.equal(paidItem!.url, "https://www.cheapshark.com/redirect?dealID=deal-paid-2");
    assert.match(paidItem!.title, /^【\$0\.99】 Indie Bargain \(Store#99 原价 \$9\.99\)$/);
    assert.deepEqual(paidItem!.tags, ["game", "store#99", "deal"]);
    assert.equal(paidItem!.imageUrl, "https://example.com/indie.jpg");
  });

  test("空/非数组响应返回空列表，非 200 状态抛错", async () => {
    const { client: emptyClient } = makeHttp({ json: () => ({ status: 200, data: { bad: true } }) });
    const empty = await cheapsharkCollector.collect(makeCtx(emptyClient));
    assert.deepEqual(empty.items, []);

    const { client: errClient } = makeHttp({ json: () => ({ status: 503, data: null }) });
    await assert.rejects(() => cheapsharkCollector.collect(makeCtx(errClient)), /CheapShark HTTP 503/);
  });
});

describe("epicCollector", () => {
  const catalogPayload = {
    data: {
      Catalog: {
        searchStore: {
          elements: [
            {
              id: "epic-now",
              title: "Control",
              description: "超自然动作冒险",
              productSlug: "control/home",
              price: { totalPrice: { originalPrice: 2999, fmtPrice: { originalPrice: "$29.99" } } },
              promotions: {
                promotionalOffers: [
                  {
                    promotionalOffers: [
                      {
                        startDate: "2026-05-01T15:00:00Z",
                        endDate: "2026-05-08T15:00:00Z",
                        discountSetting: { discountPercentage: 0 },
                      },
                    ],
                  },
                ],
              },
              keyImages: [
                { type: "Thumbnail", url: "https://cdn.epic.com/thumb.jpg" },
                { type: "OfferImageWide", url: "https://cdn.epic.com/wide.jpg" },
              ],
            },
            {
              id: "epic-f2p",
              title: "Always Free MMO",
              price: { totalPrice: { originalPrice: 0 } },
              promotions: {
                promotionalOffers: [{ promotionalOffers: [{ discountSetting: { discountPercentage: 0 } }] }],
              },
            },
            {
              id: "epic-half-off",
              title: "Half Off Game",
              price: { totalPrice: { originalPrice: 1999 } },
              promotions: {
                promotionalOffers: [{ promotionalOffers: [{ discountSetting: { discountPercentage: 50 } }] }],
              },
            },
            {
              id: "epic-next",
              title: "Next Week Mystery",
              offerMappings: [{ pageSlug: "next-week-mystery" }],
              price: { totalPrice: { originalPrice: 1999, fmtPrice: { originalPrice: "$19.99" } } },
              promotions: {
                upcomingPromotionalOffers: [
                  {
                    promotionalOffers: [
                      {
                        startDate: "2026-05-08T15:00:00Z",
                        endDate: "2026-05-15T15:00:00Z",
                        discountSetting: { discountPercentage: 0 },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    },
  };

  test("过滤非免费与常驻免费网游，按 includeUpcoming 控制即将免费条目", async () => {
    const { client } = makeHttp({ json: () => ({ status: 200, data: catalogPayload }) });

    const nowOnly = await epicCollector.collect(makeCtx(client, { config: { includeUpcoming: false } }));
    assert.equal(nowOnly.items.length, 1);
    assert.equal(nowOnly.items[0]!.externalId, "epic-now");
    assert.equal(nowOnly.items[0]!.url, "https://store.epicgames.com/zh-CN/p/control");
    assert.equal(nowOnly.items[0]!.title, "【本周免费】Control");
    assert.equal(nowOnly.items[0]!.imageUrl, "https://cdn.epic.com/wide.jpg");
    assert.equal(nowOnly.items[0]!.publishedAt, "2026-05-01T15:00:00Z");
    assert.equal(nowOnly.items[0]!.expiresAt, "2026-05-08T15:00:00Z");

    const withUpcoming = await epicCollector.collect(makeCtx(client, { config: { includeUpcoming: true } }));
    assert.equal(withUpcoming.items.length, 2);
    assert.equal(withUpcoming.items[1]!.title, "【即将免费】Next Week Mystery");
    assert.equal(withUpcoming.items[1]!.url, "https://store.epicgames.com/zh-CN/p/next-week-mystery");
    assert.deepEqual(withUpcoming.items[1]!.tags, ["epic", "即将免费"]);
  });

  test("空目录安全返回空数组，非 200 抛错", async () => {
    const { client: emptyClient } = makeHttp({ json: () => ({ status: 200, data: {} }) });
    assert.deepEqual((await epicCollector.collect(makeCtx(emptyClient))).items, []);

    const { client: errClient } = makeHttp({ json: () => ({ status: 502, data: {} }) });
    await assert.rejects(() => epicCollector.collect(makeCtx(errClient)), /Epic HTTP 502/);
  });
});

describe("gamerpowerCollector", () => {
  test("仅保留 Active 赠送，处理 N/A 过期时间与链接兜底", async () => {
    const { client } = makeHttp({
      json: () => ({
        status: 200,
        data: [
          {
            id: 101,
            title: "Steam Indie Giveaway",
            worth: "$14.99",
            description: "Limited keys",
            open_giveaway_url: "https://giveaway.example.com/101",
            published_date: "2026-05-01 12:00:00",
            end_date: "N/A",
            platforms: "PC, Steam",
            type: "Game",
            status: "Active",
            image: "https://cdn.gamerpower.com/101.jpg",
          },
          {
            id: 102,
            title: "Expired One",
            status: "Expired",
          },
          {
            id: 103,
            title: "Fallback URL Deal",
            gamerpower_url: "https://www.gamerpower.com/deal-103",
            end_date: "2026-05-10 23:59:00",
            platforms: "GOG",
            type: "DLC",
            status: "Active",
            thumbnail: "https://cdn.gamerpower.com/103-thumb.jpg",
          },
        ],
      }),
    });

    const res = await gamerpowerCollector.collect(makeCtx(client, { config: { query: "type=game", limit: 10 } }));
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0]!.externalId, "101");
    assert.equal(res.items[0]!.expiresAt, null);
    assert.equal(res.items[0]!.author, "PC");
    assert.deepEqual(res.items[0]!.tags, ["PC", "Steam", "Game"]);
    assert.equal(res.items[1]!.url, "https://www.gamerpower.com/deal-103");
    assert.equal(res.items[1]!.expiresAt, "2026-05-10 23:59:00");
    assert.equal(res.items[1]!.imageUrl, "https://cdn.gamerpower.com/103-thumb.jpg");
  });

  test("非数组响应安全返回空列表，非 200 抛错", async () => {
    const { client: emptyClient } = makeHttp({ json: () => ({ status: 200, data: null }) });
    assert.deepEqual((await gamerpowerCollector.collect(makeCtx(emptyClient))).items, []);

    const { client: errClient } = makeHttp({ json: () => ({ status: 500, data: null }) });
    await assert.rejects(() => gamerpowerCollector.collect(makeCtx(errClient)), /GamerPower HTTP 500/);
  });
});

describe("githubCollector", () => {
  test("解析列表与表格条目，按分节映射 categoryHint，过滤徽章与重复链接，透传 token", async () => {
    const markdown = [
      "## Generative AI",
      "- [**OpenAI Free Tier**](https://ai.example.com) — Free [credits](https://docs.example.com) monthly",
      "- [Badge](https://img.shields.io/badge/free-green) — ignored badge",
      "- [Duplicate](https://ai.example.com) — ignored duplicate",
      "## DNS & Web Hosting",
      "| [FreeDNS](https://dns.example.com) | Free subdomain hosting |",
      "### Education",
      "* [GitHub Student Pack](https://edu.example.com) - Free student perks",
      "## Monitoring & CI and CD",
      "+ [Sentry Free](https://sentry.example.com): Error tracking",
      "## Misc Unmatched",
      "- [CloudThing](https://cloud.example.com) - Generic free tier",
    ].join("\n");

    const { client, calls } = makeHttp({
      text: () => ({ status: 200, body: markdown }),
    });

    const res = await githubCollector.collect(
      makeCtx(client, {
        config: {
          repos: [{ repo: "owner/free-list", path: "LIST.md", limit: 20 }],
          token: "ghp_test_token",
        },
      }),
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.github.com/repos/owner/free-list/contents/LIST.md");
    assert.equal(calls[0]!.headers?.authorization, "Bearer ghp_test_token");
    assert.equal(res.degraded, null);
    assert.equal(res.items.length, 5);

    assert.equal(res.items[0]!.title, "OpenAI Free Tier — Free credits monthly");
    assert.equal(res.items[0]!.categoryHint, "ai");
    assert.equal(res.items[0]!.author, "owner");
    assert.equal(res.items[1]!.categoryHint, "domain");
    assert.equal(res.items[2]!.categoryHint, "edu");
    assert.equal(res.items[3]!.categoryHint, "software");
    assert.equal(res.items[4]!.categoryHint, "cloud");
  });

  test("多仓库部分失败返回 degraded，空 README 返回空数组", async () => {
    const { client } = makeHttp({
      text: (url) => {
        if (url.includes("missing/repo")) return { status: 404, body: "Not Found" };
        return { status: 200, body: "## Empty\n" };
      },
    });

    const res = await githubCollector.collect(
      makeCtx(client, {
        config: { repos: [{ repo: "missing/repo" }, { repo: "ok/empty" }] },
      }),
    );
    assert.deepEqual(res.items, []);
    assert.match(String(res.degraded), /missing\/repo HTTP 404/);
  });
});

describe("gogCollector", () => {
  test("仅保留价格为 0 的免费游戏，解析日期与图片优先级", async () => {
    const { client } = makeHttp({
      json: () => ({
        status: 200,
        data: {
          products: [
            {
              id: "g1",
              title: "Free Classic",
              slug: "free_classic",
              releaseDate: "2024.03.15",
              genres: [{ name: "RPG" }, { name: "Adventure" }],
              tags: [{ name: "Classic" }],
              price: { finalMoney: { amount: "0.00" }, base: "$9.99", discount: "-100%" },
              coverHorizontal: "https://images.gog.com/g1-h.jpg",
            },
            {
              id: "g2",
              title: "Paid Game",
              price: { finalMoney: { amount: "4.99" } },
            },
            {
              id: "g3",
              title: "Dollar Zero",
              storeLink: "https://www.gog.com/game/dollar_zero",
              releaseDate: "invalid-date",
              price: { final: "$0" },
              coverVertical: "https://images.gog.com/g3-v.jpg",
            },
          ],
        },
      }),
    });

    const res = await gogCollector.collect(makeCtx(client));
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0]!.externalId, "g1");
    assert.equal(res.items[0]!.url, "https://www.gog.com/en/game/free_classic");
    assert.ok(res.items[0]!.publishedAt);
    assert.equal(res.items[0]!.imageUrl, "https://images.gog.com/g1-h.jpg");
    assert.deepEqual(res.items[0]!.tags, ["gog", "100% off", "Classic"]);

    assert.equal(res.items[1]!.url, "https://www.gog.com/game/dollar_zero");
    assert.equal(res.items[1]!.publishedAt, null);
    assert.equal(res.items[1]!.imageUrl, "https://images.gog.com/g3-v.jpg");
  });

  test("空目录返回空数组，非 200 抛错", async () => {
    const { client: emptyClient } = makeHttp({ json: () => ({ status: 200, data: {} }) });
    assert.deepEqual((await gogCollector.collect(makeCtx(emptyClient))).items, []);

    const { client: errClient } = makeHttp({ json: () => ({ status: 500, data: {} }) });
    await assert.rejects(() => gogCollector.collect(makeCtx(errClient)), /GOG HTTP 500/);
  });
});

describe("mockCollector", () => {
  test("游标按 0 -> 1 -> 2 -> 0 循环推进，遵守 maxItems", async () => {
    const { client } = makeHttp({});
    const p0 = await mockCollector.collect(makeCtx(client, { cursor: null, maxItems: 10 }));
    assert.equal(p0.cursor, "1");
    assert.deepEqual(p0.items.map((i) => i.externalId), ["mock-0", "mock-1"]);

    const p1 = await mockCollector.collect(makeCtx(client, { cursor: p0.cursor, maxItems: 1 }));
    assert.equal(p1.cursor, "2");
    assert.deepEqual(p1.items.map((i) => i.externalId), ["mock-2"]);

    const p2 = await mockCollector.collect(makeCtx(client, { cursor: p1.cursor, maxItems: 10 }));
    assert.equal(p2.cursor, "0");
    assert.deepEqual(p2.items.map((i) => i.externalId), ["mock-4", "mock-5"]);
  });

  test("fail=true 时明确抛错验证失败隔离", async () => {
    const { client } = makeHttp({});
    await assert.rejects(
      () => mockCollector.collect(makeCtx(client, { config: { fail: true } })),
      /mock: 故意失败/,
    );
  });
});

describe("steamCollector", () => {
  test("解析 Steam AJAX HTML，去重 appId、清理 query 与 HTML 实体并处理长属性", async () => {
    const longAttr = "x".repeat(1500);
    const resultsHtml = [
      `<a href="https://store.steampowered.com/app/570/Dota_2/?snr=1_7_7_2300" data-long="${longAttr}"><span class="title">Dota 2 &amp; Free DLC</span></a>`,
      `<a href="https://store.steampowered.com/app/570/Dota_2/?snr=dup"><span class="title">Duplicate App</span></a>`,
      `<a href="https://store.steampowered.com/app/730/CS2/?snr=2"><span class="title">Counter-Strike 2</span></a>`,
    ].join("\n");

    const { client } = makeHttp({
      json: () => ({ status: 200, data: { total_count: 2, results_html: resultsHtml } }),
    });

    const res = await steamCollector.collect(makeCtx(client, { config: { count: 20 } }));
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0]!.externalId, "570");
    assert.equal(res.items[0]!.url, "https://store.steampowered.com/app/570/Dota_2/");
    assert.equal(res.items[0]!.title, "Dota 2 & Free DLC");
    assert.equal(res.items[0]!.imageUrl, "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/570/header.jpg");
    assert.equal(res.items[1]!.externalId, "730");
  });

  test("空/畸形 HTML 返回空数组，非 200 抛错", async () => {
    const { client: emptyClient } = makeHttp({
      json: () => ({ status: 200, data: { total_count: 0, results_html: "<div>nothing</div>" } }),
    });
    assert.deepEqual((await steamCollector.collect(makeCtx(emptyClient))).items, []);

    const { client: errClient } = makeHttp({ json: () => ({ status: 429, data: {} }) });
    await assert.rejects(() => steamCollector.collect(makeCtx(errClient)), /Steam HTTP 429/);
  });
});
