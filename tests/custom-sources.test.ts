process.env.DATABASE_PATH = ":memory:";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import type { HttpClient } from "../src/server/http.ts";
import { CATEGORY_KEYS } from "../src/shared/taxonomy.ts";

const { closeDb, get, migrate, run } = await import("../src/server/db.ts");
const {
  BUILTIN_SOURCE_IDS,
  COLLECTORS,
  MANAGED_SOURCE_IDS,
  SEEDS,
  addCustomRssSource,
  deleteCustomSource,
  ensureSources,
  runSource,
} = await import("../src/server/collectors/index.ts");
const { CUSTOM_SEEDS } = await import("../src/server/custom/sources.ts");
const { registerApi } = await import("../src/server/routes.ts");

before(() => {
  migrate();
});

after(() => {
  closeDb();
});

test("S1: 獨立模組匯出首波 4 條台灣 Fork Source，且上游 SEEDS 不受汙染", () => {
  assert.deepEqual(
    CUSTOM_SEEDS.map((s) => s.id),
    ["tw-briian", "tw-mrmad", "tw-ithome", "tw-technews"],
  );

  for (const s of CUSTOM_SEEDS) {
    assert.equal(BUILTIN_SOURCE_IDS.has(s.id), false, `Fork Source ${s.id} 不得列入上游 BUILTIN_SOURCE_IDS（以維持 egressGuard 開啟）`);
    assert.equal(MANAGED_SOURCE_IDS.has(s.id), true, `Fork Source ${s.id} 應列入 MANAGED_SOURCE_IDS`);
    assert.equal(SEEDS.some((u) => u.id === s.id), false, `上游 SEEDS 不得包含 Fork Source ${s.id}`);
  }
  assert.ok(COLLECTORS.some((c) => c.kind === "rss"));
});

test("S1: /api/sources 對 Fork Source 回傳 builtIn=true（隱藏刪除鈕），對動態自訂 RSS 回傳 builtIn=false", async () => {
  ensureSources();
  const dynamicId = addCustomRssSource({
    name: "UI BuiltIn Flag Probe",
    url: "https://example.com/ui-probe.xml",
  });
  try {
    const app = new Hono();
    registerApi(app);
    const res = await app.request("/api/sources");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { sources: Array<{ id: string; builtIn: boolean }> };
    const byId = new Map(body.sources.map((s) => [s.id, s]));
    for (const s of CUSTOM_SEEDS) {
      assert.equal(byId.get(s.id)?.builtIn, true, `/api/sources 應將 Fork Source ${s.id} 標記為 builtIn=true`);
    }
    assert.equal(byId.get(dynamicId)?.builtIn, false, "動態自訂 RSS 應標記為 builtIn=false");
  } finally {
    deleteCustomSource(dynamicId);
  }
});

test("S1: ensureSources 自動同步 4 條 Fork Source 並保留管理員手動啟停開關", () => {
  ensureSources();

  const expectedEnabled: Record<string, number> = {
    "tw-briian": 1,
    "tw-mrmad": 0,
    "tw-ithome": 0,
    "tw-technews": 0,
  };
  for (const [id, enabled] of Object.entries(expectedEnabled)) {
    const row = get<{ id: string; kind: string; enabled: number; interval_sec: number }>(
      "SELECT id, kind, enabled, interval_sec FROM sources WHERE id = ?",
      id,
    );
    assert.ok(row, `預期 sources 表包含 ${id}`);
    assert.equal(row.kind, "rss");
    assert.equal(row.enabled, enabled, `${id} 預設啟停狀態不符`);
    assert.equal(row.interval_sec, 3600);
  }

  run("UPDATE sources SET enabled = 1 WHERE id = ?", "tw-ithome");
  run("UPDATE sources SET enabled = 0 WHERE id = ?", "tw-briian");

  ensureSources();

  assert.equal(get<{ enabled: number }>("SELECT enabled FROM sources WHERE id = ?", "tw-ithome")?.enabled, 1);
  assert.equal(get<{ enabled: number }>("SELECT enabled FROM sources WHERE id = ?", "tw-briian")?.enabled, 0);
});

test("S1: deleteCustomSource 拒絕刪除 Fork Source，且動態新增自訂 RSS 經 rss- 前綴隔離不覆蓋 Fork Source", () => {
  ensureSources();

  for (const s of CUSTOM_SEEDS) {
    const res = deleteCustomSource(s.id);
    assert.equal(res.ok, false, `不應允許刪除 Fork Source ${s.id}`);
  }

  const addedId = addCustomRssSource({
    id: "tw-briian",
    name: "User Custom Collision Probe",
    url: "https://example.com/feed.xml",
  });
  assert.equal(addedId, "rss-tw-briian", "非 rss- 前綴 slug 應由 rss- 前綴隔離，不覆蓋 tw-briian");
  assert.equal(deleteCustomSource(addedId).ok, true, "動態新增自訂 RSS 仍應可正常刪除");
});

test("S1: 執行 Fork Source 強制啟用 egressGuard 阻擋私有/IMDS 位址，且離線 stub RSS 可正確解析落庫", async () => {
  ensureSources();

  // 1) 驗證 egressGuard 在真實 runSource 管線下生效：將 tw-mrmad 暫改為 IMDS 位址，應遭 egress-guard 攔截而非發起連線
  const original = get<{ config: string }>("SELECT config FROM sources WHERE id = ?", "tw-mrmad")?.config;
  assert.ok(original);
  try {
    run(
      "UPDATE sources SET config = ? WHERE id = ?",
      JSON.stringify({ feeds: [{ id: "imds-probe", url: "http://169.254.169.254/latest/meta-data/" }] }),
      "tw-mrmad",
    );
    const blocked = await runSource("tw-mrmad", { log: () => {} });
    assert.notEqual(blocked.status, "ok", "Fork Source 存取 IMDS 位址時應受 egressGuard 阻斷");
    assert.match(blocked.error ?? "", /egress|169\.254|私网|内网|禁止|blocked|failed/i);
  } finally {
    run("UPDATE sources SET config = ? WHERE id = ?", original, "tw-mrmad");
  }

  // 2) 驗證離線 stub RSS 正常解析並套用 kindHint/categoryHint
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>重灌狂人</title>
    <item>
      <title>免費開源截圖工具 v2.0 繁體中文版</title>
      <link>https://briian.com/999999/</link>
      <guid>https://briian.com/?p=999999</guid>
      <pubDate>Mon, 07 Dec 2026 02:00:00 +0000</pubDate>
      <description>實用免費桌面截圖與標註工具介紹。</description>
    </item>
  </channel>
</rss>`;

  const seenUrls: string[] = [];
  const stubHttp = {
    async text(url: string) {
      seenUrls.push(url);
      return { status: 200, body: xml, headers: {} };
    },
    async json<T>() {
      return { status: 200, data: {} as T, headers: {} };
    },
  } as unknown as HttpClient;

  const summary = await runSource("tw-briian", { http: stubHttp, log: () => {} });
  assert.equal(summary.status, "ok");
  assert.equal(summary.fetched, 1);
  assert.equal(summary.inserted, 1);
  assert.deepEqual(seenUrls, ["https://briian.com/feed"]);

  const item = get<{ title: string; kind: string; category: string }>(
    "SELECT title, kind, category FROM items WHERE source_id = ? LIMIT 1",
    "tw-briian",
  );
  assert.ok(item, "預期落庫一筆條目");
  assert.equal(item.title, "免費開源截圖工具 v2.0 繁體中文版");
  assert.equal(item.kind, "info");
  assert.equal(item.category, "software");
});

function normalizeFeedUrl(raw: string): string {
  const u = new URL(raw.trim());
  const host = u.host.toLowerCase();
  const path = u.pathname.replace(/\/+$/, "").toLowerCase();
  const search = u.search.toLowerCase();
  return `${host}${path}${search}`;
}

function extractFeedUrls(seeds: ReadonlyArray<{ config?: Record<string, unknown> }>): string[] {
  const urls: string[] = [];
  for (const s of seeds) {
    const feeds = (s.config?.feeds as Array<{ url?: unknown }> | undefined) ?? [];
    for (const f of feeds) {
      if (typeof f.url === "string" && f.url.trim()) {
        urls.push(f.url.trim());
      }
    }
  }
  return urls;
}

test("S2: 所有 Fork Source 強制採用 tw-/custom- 前綴且內部無重複 ID", () => {
  const seen = new Set<string>();
  for (const s of CUSTOM_SEEDS) {
    assert.match(s.id, /^(tw|custom)-[a-z0-9-]+$/, `Fork Source ID "${s.id}" 必須以 tw- 或 custom- 開頭`);
    assert.equal(seen.has(s.id), false, `Fork Source 內部重複 ID：${s.id}`);
    seen.add(s.id);
  }
});

test("S2: Fork Source 與上游 SEEDS 維持 ID 零碰撞且正規化 Feed URL 零重複", () => {
  const upstreamIds = new Set(SEEDS.map((s) => s.id));
  for (const s of CUSTOM_SEEDS) {
    assert.equal(upstreamIds.has(s.id), false, `Fork Source ID 與上游 SEEDS 碰撞：${s.id}`);
  }

  const upstreamUrls = new Set(extractFeedUrls(SEEDS).map(normalizeFeedUrl));
  const customSeen = new Set<string>();
  for (const rawUrl of extractFeedUrls(CUSTOM_SEEDS)) {
    const norm = normalizeFeedUrl(rawUrl);
    assert.equal(upstreamUrls.has(norm), false, `Fork Source Feed URL 與上游 SEEDS 重複：${rawUrl}`);
    assert.equal(customSeen.has(norm), false, `Fork Source 內部 Feed URL 重複：${rawUrl}`);
    customSeen.add(norm);
  }
});

test("S2: 所有 Fork Source 之 categoryHint 皆屬於系統 26 類權威分類表", () => {
  const valid = new Set<string>(CATEGORY_KEYS);
  for (const s of CUSTOM_SEEDS) {
    const topHint = s.config?.categoryHint;
    if (typeof topHint === "string") {
      assert.equal(valid.has(topHint), true, `${s.id} 外層 categoryHint "${topHint}" 不在 CATEGORY_KEYS 中`);
    }
    const feeds = (s.config?.feeds as Array<{ categoryHint?: unknown }> | undefined) ?? [];
    for (const f of feeds) {
      if (typeof f.categoryHint === "string") {
        assert.equal(valid.has(f.categoryHint), true, `${s.id} feed categoryHint "${f.categoryHint}" 不在 CATEGORY_KEYS 中`);
      }
    }
  }
});
