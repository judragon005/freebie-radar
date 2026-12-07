import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";

const { closeDb, all, get, migrate } = await import("../src/server/db.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { urlKey, normalizeUrl } = await import("../src/server/enrich/normalize.ts");
const { enrichItem } = await import("../src/server/enrich/index.ts");

migrate();
ensureSources();

after(() => {
  closeDb();
});

test("SEED：rss-llm-intel 已注册且默认启用", () => {
  const row = get<{ id: string; enabled: number; kind: string; config: string }>(
    "SELECT id, enabled, kind, config FROM sources WHERE id = ?",
    "rss-llm-intel",
  );
  assert.ok(row, "rss-llm-intel 未注册到 sources 表");
  assert.equal(row.enabled, 1, "应默认启用");
  assert.equal(row.kind, "rss");
  const cfg = JSON.parse(row.config) as { feeds: { url: string; uniqueByExternalId?: boolean }[] };
  assert.ok(cfg.feeds.length > 0);
  assert.match(cfg.feeds[0]!.url, /llm-intel-changes\.xml$/);
  assert.equal(cfg.feeds[0]!.uniqueByExternalId, true, "变更流必须开启 uniqueByExternalId，否则同 provider 多条会被去重成 1 条");
});

test("urlKeySuffix：同一页面地址的多条内容各自拥有独立 url_key", () => {
  // 这是本源的实测痛点：feed 的 <link> 全是 https://github.com/rockbenben/free-llm-intel，
  // 只有 #锚点不同，而 normalizeUrl 会剥掉 hash → 30 条会被去重到 1 条
  const page = "https://github.com/rockbenben/free-llm-intel";
  assert.equal(normalizeUrl(page + "#a"), normalizeUrl(page + "#b"), "前提：normalizeUrl 确实会剥掉锚点");

  const mk = (extId: string) =>
    enrichItem(
      { externalId: extId, url: page, title: "额度变化 · 测试 " + extId, urlKeySuffix: extId },
      "rss-llm-intel",
      { kindHint: "freebie", categoryHint: "ai" },
    );

  const a = mk("changelog-2026-12-06-morph_labs")!;
  const b = mk("changelog-2026-12-05-cohere")!;
  const c = mk("changelog-2026-12-04-cohere")!;

  assert.notEqual(a.urlKey, b.urlKey, "不同日期的变更应有不同 url_key");
  assert.notEqual(b.urlKey, c.urlKey, "同一 provider 不同日期也应有不同 url_key");
  assert.equal(a.url, page, "url 必须保持原样，用户要能正常点开");
  assert.equal(a.urlKey, urlKey(page) + "|changelog-2026-12-06-morph_labs");
});

test("urlKeySuffix 为空时不影响原有去重行为", () => {
  const page = "https://example.com/a";
  const plain = enrichItem({ externalId: "x", url: page, title: "免费领取会员" }, "test", {})!;
  assert.equal(plain.urlKey, urlKey(page), "未传 suffix 时 urlKey 不应被改动");
});

test("rss.ts 的 uniqueByExternalId 开关已接线到 urlKeySuffix", async () => {
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/server/collectors/rss.ts", import.meta.url), "utf8"),
  );
  assert.match(src, /uniqueByExternalId/, "FeedSpec 应声明该开关");
  assert.match(src, /urlKeySuffix:\s*feed\.uniqueByExternalId/, "开关应接线到 urlKeySuffix");
});

test("URL 长度不会因为 urlKeySuffix 进入 url 而异常", () => {
  const page = "https://github.com/rockbenben/free-llm-intel";
  const e = enrichItem(
    { externalId: "changelog-2026-12-06-morph_labs", url: page, title: "测试", urlKeySuffix: "changelog-2026-12-06-morph_labs" },
    "rss-llm-intel",
    {},
  )!;
  assert.equal(e.url, page);
  assert.ok(e.urlKey.includes("|"));
  const rows = all<{ n: number }>("SELECT COUNT(*) AS n FROM items");
  assert.ok(rows[0]!.n >= 0);
});
