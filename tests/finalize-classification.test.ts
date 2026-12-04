import assert from "node:assert/strict";
import { after, before, test } from "node:test";

Object.assign(process.env, {
  DATABASE_PATH: ":memory:",
  SITE_MODE: "selfhost",
  ADMIN_TOKEN: "",
  NODE_ENV: "development",
  RATE_LIMIT_ENABLED: "false",
  ENABLE_SCHEDULER: "false",
  PUSH_CHANNEL: "none",
  AI_BASE_URL: "",
  AI_MODEL: "",
});

const { finalizeItemClassification } = await import("../src/server/enrich/finalize.ts");
const { enrichItem } = await import("../src/server/enrich/index.ts");
const { migrate, get, run, closeDb } = await import("../src/server/db.ts");
const { ensureSources, ingestItems, persist } = await import("../src/server/collectors/index.ts");
const { backfillAi, reclassifyStoredItems } = await import("../src/server/ai-admin.ts");
const { reviewFreshNow } = await import("../src/server/enrich/ai-queue.ts");
const { saveAiSettings } = await import("../src/server/enrich/ai-settings.ts");

before(() => {
  migrate();
  ensureSources();
});

after(() => {
  closeDb();
});

test("finalizeItemClassification：五級優先序（Manual > Fixed > Evidence Gate > AI > 規則）與 items.ai 雙寫", () => {
  // 1. 存在 Manual Classification 時：攤平欄位採人工覆寫值，items.ai 保留自動終態
  const withManual = finalizeItemClassification({
    title: "ChatGPT 免费领取试用额度",
    summary: "官方活动直接领取",
    url: "https://example.com/ai-free",
    sourceId: "linuxdo-resource",
    price: 0,
    isFree: true,
    hints: { fixedCategory: "pan", guardEnabled: true },
    proposedCategory: "ai",
    fallbackCategory: "ai",
    proposedKind: "freebie",
    proposedObtain: "free",
    aiKeep: true,
    aiQuality: 4,
    aiPayload: { index: 0, keep: true, kind: "freebie", category: "ai", obtain: "free", quality: 4, reason: "AI 判定" },
    manualOverride: { category: "software", kind: "info" },
    evaluateReview: true,
    currentStatus: "active",
    baseScore: 70,
  });

  // 自動終態仍受 Fixed Category (pan) 鎖定
  assert.equal(withManual.autoCategory, "pan");
  assert.equal(withManual.autoKind, "freebie");
  // 攤平欄位套用 Manual Classification
  assert.equal(withManual.category, "software");
  assert.equal(withManual.kind, "info");
  // items.ai 保留自動終態以供追溯
  assert.ok(withManual.aiJson);
  const parsedAi = JSON.parse(withManual.aiJson) as { category: string; kind: string; keep: boolean };
  assert.equal(parsedAi.category, "pan");
  assert.equal(parsedAi.kind, "freebie");
  assert.equal(parsedAi.keep, true);
  // 有人工覆寫豁免 Review Quarantine
  assert.equal(withManual.needsReview, false);
  assert.equal(withManual.status, "active");

  // 2. Evidence Gate：抽獎標題強制轉 obtain=lottery、category=lottery（除非 Fixed Category 覆寫）
  const lottery = finalizeItemClassification({
    title: "转发抽奖送 10 份会员年卡",
    summary: "免费参与抽奖",
    url: "https://example.com/lottery",
    sourceId: "linuxdo-welfare",
    price: 0,
    isFree: true,
    proposedCategory: "media",
    proposedKind: "freebie",
    proposedObtain: "free",
    aiKeep: true,
    aiQuality: 4,
    aiPayload: { keep: true, kind: "freebie", category: "media", obtain: "free" },
    evaluateReview: true,
    currentStatus: "active",
    baseScore: 65,
  });
  assert.equal(lottery.autoObtain, "lottery");
  assert.equal(lottery.autoCategory, "lottery");
  assert.equal(lottery.category, "lottery");
});

test("finalizeItemClassification：Review Quarantine 判定與非審核路徑保護 review/ignored 狀態", () => {
  // AI 判 freebie 但無任何可領取實證 → 進入 review
  const hallucinated = finalizeItemClassification({
    title: "聊聊最近 AI 圈的變化趨勢",
    summary: "個人隨筆紀錄",
    url: "https://example.com/chat",
    sourceId: "linuxdo-welfare",
    price: null,
    isFree: false,
    proposedCategory: "ai",
    proposedKind: "freebie",
    proposedObtain: "free",
    aiKeep: true,
    aiQuality: 3,
    aiPayload: { keep: true, kind: "freebie", category: "ai", obtain: "free" },
    evaluateReview: true,
    currentStatus: "active",
    baseScore: 50,
  });
  assert.equal(hallucinated.needsReview, true);
  assert.equal(hallucinated.status, "review");

  // 非審核重算路徑（evaluateReview=false）：永久保留 review 與 ignored
  for (const lockedStatus of ["review", "ignored"] as const) {
    const preserved = finalizeItemClassification({
      title: "免費領取軟體永久授權",
      summary: "直接免費領取",
      url: "https://example.com/keep-status",
      sourceId: "linuxdo-welfare",
      price: 0,
      isFree: true,
      proposedCategory: "software",
      proposedKind: "freebie",
      proposedObtain: "free",
      aiKeep: true,
      evaluateReview: false,
      currentStatus: lockedStatus,
      keepAlive: true,
      baseScore: 70,
    });
    assert.equal(preserved.status, lockedStatus);
  }
});

test("finalizeItemClassification：共享資源識別 pan 與社論商品 demoteEditorialGoods 一致降級", () => {
  // content 含夸克網盤連結 → pan
  const shared = finalizeItemClassification({
    title: "設計素材與教學文件打包",
    summary: "",
    content: "載點：https://pan.quark.cn/s/abcdef123456 提取碼 8888",
    url: "https://example.com/pack",
    sourceId: "linuxdo-welfare",
    price: null,
    isFree: false,
    proposedCategory: "design",
    proposedKind: "freebie",
    proposedObtain: "free",
    aiKeep: true,
    baseScore: 60,
  });
  assert.equal(shared.autoCategory, "pan");
  assert.equal(shared.category, "pan");

  // 社論測評文在 goods 下無價無促銷 → demoteEditorialGoods 降為 tech
  const editorialGoods = finalizeItemClassification({
    title: "2026 扫地机器人深度评测与选购避坑攻略",
    summary: "实测五款主流机型对比",
    url: "https://example.com/review",
    sourceId: "rss-smzdm",
    price: null,
    isFree: false,
    proposedCategory: "goods",
    proposedKind: "info",
    proposedObtain: "free",
    aiKeep: true,
    baseScore: 55,
  });
  assert.equal(editorialGoods.autoCategory, "tech");
  assert.equal(editorialGoods.category, "tech");
});

test("Slice 2：enrichItem 委派終態裁決（demoteEditorialGoods 一致生效）", () => {
  const now = new Date().toISOString();
  const e = enrichItem(
    {
      externalId: "editorial-goods-1",
      url: "https://example.com/editorial-goods-1",
      title: "京东好物深度测评与选购避坑攻略",
      summary: "实测对比多款日用品优缺点",
      publishedAt: now,
    },
    "rss-smzdm",
  );
  assert.ok(e);
  assert.equal(e.category, "tech");
});

test("Slice 2：persist 重抓更新永久保留 review 與 ignored，且不覆寫人工鎖定", () => {
  const now = new Date().toISOString();
  ingestItems("linuxdo-welfare", [
    {
      externalId: "recrawl-review-1",
      url: "https://example.com/recrawl-review-1",
      title: "聊聊最近 AI 圈的变化趋势",
      summary: "个人随笔",
      publishedAt: now,
    },
    {
      externalId: "recrawl-ignored-1",
      url: "https://example.com/recrawl-ignored-1",
      title: "免费领取云服务试用额度",
      summary: "限时领取",
      publishedAt: now,
    },
  ]);
  run("UPDATE items SET status = 'review' WHERE source_id = 'linuxdo-welfare' AND external_id = 'recrawl-review-1'");
  run("UPDATE items SET status = 'ignored' WHERE source_id = 'linuxdo-welfare' AND external_id = 'recrawl-ignored-1'");

  // 模擬重抓更新
  ingestItems("linuxdo-welfare", [
    {
      externalId: "recrawl-review-1",
      url: "https://example.com/recrawl-review-1",
      title: "聊聊最近 AI 圈的变化趋势（更新）",
      summary: "个人随笔更新",
      publishedAt: now,
    },
    {
      externalId: "recrawl-ignored-1",
      url: "https://example.com/recrawl-ignored-1",
      title: "免费领取云服务试用额度（更新）",
      summary: "限时领取更新",
      publishedAt: now,
    },
  ]);

  const reviewRow = get<{ status: string }>(
    "SELECT status FROM items WHERE source_id = 'linuxdo-welfare' AND external_id = 'recrawl-review-1'",
  );
  const ignoredRow = get<{ status: string }>(
    "SELECT status FROM items WHERE source_id = 'linuxdo-welfare' AND external_id = 'recrawl-ignored-1'",
  );
  assert.equal(reviewRow?.status, "review", "re-crawl 絕不可將 review 洗回 active");
  assert.equal(ignoredRow?.status, "ignored", "re-crawl 絕不可將 ignored 洗回 active");
});

test("Slice 2：帶 aiMap 之 persist 入庫幻覺 freebie 一律觸發 Review Quarantine", () => {
  const now = new Date().toISOString();
  const aiMap = new Map([
    [
      0,
      {
        index: 0,
        keep: true,
        kind: "freebie" as const,
        category: "ai" as const,
        obtain: "free" as const,
        quality: 4,
        reason: "幻覺福利",
      },
    ],
  ]);
  const res = persist(
    "linuxdo-welfare",
    [
      {
        externalId: "persist-ai-review-1",
        url: "https://example.com/persist-ai-review-1",
        title: "聊聊最近 AI 圈的变化趋势",
        summary: "个人随笔记录",
        publishedAt: now,
      },
    ],
    aiMap,
  );
  assert.equal(res.inserted, 1);
  const row = get<{ status: string; kind: string; ai: string }>(
    "SELECT status, kind, ai FROM items WHERE source_id = 'linuxdo-welfare' AND external_id = 'persist-ai-review-1'",
  );
  assert.equal(row?.status, "review");
  assert.equal(row?.kind, "freebie");
  assert.equal(JSON.parse(row!.ai).kind, "freebie");
});

test("Slice 3：backfillAi 補齊 Review Quarantine、content 傳入、AI tags 合併與人工覆寫雙寫", async () => {
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;
  // 清空待審干擾，插入兩筆待補審條目：1. 幻覺 freebie（需進 review + 合併 tags）；2. 含網盤 content 且有人工覆寫
  run("DELETE FROM items WHERE ai IS NULL");
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, summary, content, category, kind, score, base_score, is_free, obtain, status, tags, published_at, first_seen_at, last_seen_at)
     VALUES
       ('linuxdo-welfare', 'bf-review-1', 'https://example.com/bf-review-1', 'example.com/bf-review-1', '聊聊最近 AI 圈的变化趋势', '个人随笔记录', '', 'other', 'info', 40, 40, 0, 'free', 'active', '["旧标签"]', ?, ?, ?),
       ('linuxdo-welfare', 'bf-pan-1', 'https://example.com/bf-pan-1', 'example.com/bf-pan-1', '设计素材与教程打包分享', '', '下载地址：https://pan.quark.cn/s/abcdef123456 提取码 8888', 'design', 'freebie', 55, 55, 1, 'free', 'active', '["素材"]', ?, ?, ?)`,
    now, now, now, now, now, now,
  );
  const reviewId = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'bf-review-1'")!.id;
  const panId = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'bf-pan-1'")!.id;
  run(
    "INSERT INTO item_classification_overrides (item_id, category, kind, note, updated_at) VALUES (?, 'course', 'info', '人工鎖定', ?)",
    panId,
    now,
  );

  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const payload = JSON.parse(body.messages[1]!.content) as { index: number; title: string }[];
    const verdicts = payload.map((p) => ({
      index: p.index,
      keep: true,
      kind: "freebie",
      category: p.title.includes("趋势") ? "ai" : "design",
      obtain: "free",
      quality: 4,
      tags: ["AI标签", "精选"],
      reason: "模擬補審",
    }));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdicts) } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  saveAiSettings({ enabled: true, baseUrl: "https://example.invalid/v1", model: "fake-model", aiDedupEnabled: false });
  try {
    const res = await backfillAi(20, "pending");
    assert.equal(res.reviewed, 2);

    const r1 = get<{ status: string; tags: string }>("SELECT status, tags FROM items WHERE id = ?", reviewId)!;
    assert.equal(r1.status, "review", "backfillAi 幻覺 freebie 必須進 review");
    const tags1 = JSON.parse(r1.tags) as string[];
    assert.ok(tags1.includes("AI标签"), `backfillAi 必須合併 AI tags，實得：${r1.tags}`);
    assert.ok(tags1.includes("旧标签"), `backfillAi 必須保留舊標籤，實得：${r1.tags}`);

    const r2 = get<{ category: string; kind: string; ai: string }>("SELECT category, kind, ai FROM items WHERE id = ?", panId)!;
    assert.equal(r2.category, "course", "攤平欄位保留人工覆寫 category");
    assert.equal(r2.kind, "info", "攤平欄位保留人工覆寫 kind");
    assert.equal(JSON.parse(r2.ai).category, "pan", "items.ai 保留 content 網盤自動終態 pan");
  } finally {
    saveAiSettings({ enabled: false });
    globalThis.fetch = originalFetch;
  }
});

test("Slice 3：ai-queue 使用新提取 priceInfo.price 進行 demoteEditorialGoods", async () => {
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;
  // DB 中殘留過時 price=99，但標題與摘要完全無價格且無促銷（應降為 tech，而非保留 goods）
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, summary, category, kind, score, base_score, price, is_free, obtain, status, published_at, first_seen_at, last_seen_at)
     VALUES ('rss-smzdm', 'aiq-stale-price', 'https://example.com/aiq-stale-price', 'example.com/aiq-stale-price', '扫地机器人长期使用心得分享', '家用清洁设备日常体验总结', 'goods', 'info', 50, 50, 99, 0, 'free', 'active', ?, ?, ?)`,
    now, now, now,
  );
  const id = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'aiq-stale-price'")!.id;

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify([
                { index: 0, keep: true, kind: "info", category: "goods", obtain: "free", quality: 3, reason: "體驗分享" },
              ]),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  saveAiSettings({ enabled: true, baseUrl: "https://example.invalid/v1", model: "fake-model", aiDedupEnabled: false });
  try {
    await reviewFreshNow([
      {
        itemId: id,
        sourceId: "rss-smzdm",
        url: "https://example.com/aiq-stale-price",
        title: "扫地机器人长期使用心得分享",
        summary: "家用清洁设备日常体验总结",
      },
    ]);
    const row = get<{ category: string; price: number | null }>("SELECT category, price FROM items WHERE id = ?", id)!;
    assert.equal(row.price, null);
    assert.equal(row.category, "tech", "ai-queue 應傳入新提取的 priceInfo.price=null，使無價無促銷 goods 降為 tech");
  } finally {
    saveAiSettings({ enabled: false });
    globalThis.fetch = originalFetch;
  }
});

test("Slice 3：reclassifyStoredItems 補齊 demoteEditorialGoods 降級", () => {
  const now = new Date().toISOString();
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, summary, category, kind, score, base_score, price, is_free, obtain, ai_keep, ai, status, published_at, first_seen_at, last_seen_at)
     VALUES ('rss-smzdm', 'reclass-ed-goods', 'https://example.com/reclass-ed-goods', 'example.com/reclass-ed-goods', '京东家电选购避坑评测榜单', '无价格无促销的纯科普文', 'goods', 'info', 55, 55, NULL, 0, 'free', 1, ?, 'active', ?, ?, ?)`,
    JSON.stringify({ keep: true, kind: "info", category: "goods", obtain: "free" }),
    now, now, now,
  );
  const id = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'reclass-ed-goods'")!.id;
  reclassifyStoredItems("all", { itemId: id });
  const row = get<{ category: string; ai: string }>("SELECT category, ai FROM items WHERE id = ?", id)!;
  assert.equal(row.category, "tech");
  assert.equal(JSON.parse(row.ai).category, "tech");
});

test("Slice 4：cli reclassify 保留 review/ignored、雙寫 items.ai（含人工鎖定分離）與 demoteEditorialGoods", async () => {
  const { reclassifyAllItems } = await import("../src/server/cli.ts");
  const now = new Date().toISOString();
  run("DELETE FROM items");
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, summary, content, category, kind, score, base_score, price, is_free, obtain, ai_keep, ai, status, published_at, first_seen_at, last_seen_at)
     VALUES
       ('rss-smzdm', 'cli-review-1', 'https://example.com/cli-review-1', 'example.com/cli-review-1', '京东好物选购避坑评测攻略', '无价格无促销科普文', '', 'goods', 'info', 50, 50, NULL, 0, 'free', 1, ?, 'review', ?, ?, ?),
       ('linuxdo-welfare', 'cli-ignored-1', 'https://example.com/cli-ignored-1', 'example.com/cli-ignored-1', '免费领取云服务试用额度', '限时领取', '', 'cloud', 'freebie', 70, 70, 0, 1, 'free', 1, ?, 'ignored', ?, ?, ?),
       ('linuxdo-welfare', 'cli-manual-1', 'https://example.com/cli-manual-1', 'example.com/cli-manual-1', '设计素材与教程打包', '', 'https://pan.quark.cn/s/xyz987654 提取码 6666', 'design', 'freebie', 60, 60, NULL, 0, 'free', 1, ?, 'active', ?, ?, ?)`,
    JSON.stringify({ keep: true, kind: "info", category: "goods", obtain: "free" }),
    now, now, now,
    JSON.stringify({ keep: true, kind: "freebie", category: "cloud", obtain: "free" }),
    now, now, now,
    JSON.stringify({ keep: true, kind: "freebie", category: "design", obtain: "free" }),
    now, now, now,
  );
  const manualId = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'cli-manual-1'")!.id;
  run(
    "INSERT INTO item_classification_overrides (item_id, category, kind, note, updated_at) VALUES (?, 'course', 'info', '人工分類', ?)",
    manualId,
    now,
  );

  const summary = reclassifyAllItems();
  assert.equal(summary.scanned, 3);

  const r1 = get<{ status: string; category: string; ai: string }>(
    "SELECT status, category, ai FROM items WHERE external_id = 'cli-review-1'",
  )!;
  assert.equal(r1.status, "review", "cli reclassify 絕不可將 review 洗回 active");
  assert.equal(r1.category, "tech", "cli reclassify 必須經 demoteEditorialGoods 降級為 tech");
  assert.equal(JSON.parse(r1.ai).category, "tech", "cli reclassify 必須雙寫 items.ai");

  const r2 = get<{ status: string }>("SELECT status FROM items WHERE external_id = 'cli-ignored-1'")!;
  assert.equal(r2.status, "ignored", "cli reclassify 絕不可將 ignored 洗回 active");

  const r3 = get<{ category: string; kind: string; ai: string }>(
    "SELECT category, kind, ai FROM items WHERE id = ?",
    manualId,
  )!;
  assert.equal(r3.category, "course", "攤平欄位保留人工覆寫 category");
  assert.equal(r3.kind, "info", "攤平欄位保留人工覆寫 kind");
  assert.equal(JSON.parse(r3.ai).category, "pan", "items.ai 保留 content 網盤自動終態 pan");
});

test("跨路徑一致性：同一筆 Item 經 enrichItem / persist / reclassifyStoredItems / cli reclassify 結果完全一致", async () => {
  const { reclassifyAllItems } = await import("../src/server/cli.ts");
  const now = new Date().toISOString();
  const sample = {
    externalId: "parity-item-1",
    url: "https://example.com/parity-item-1",
    title: "20261110 移动领 1-9 元话费福利",
    summary: "官方限时免费领取话费",
    publishedAt: now,
  };

  // 1. enrichItem
  const enriched = enrichItem(sample, "v2ex-deals")!;
  assert.ok(enriched);

  // 2. persist insert
  run("DELETE FROM items");
  persist("v2ex-deals", [sample], null);
  const afterInsert = get<{ id: number; category: string; kind: string; obtain: string | null }>(
    "SELECT id, category, kind, obtain FROM items WHERE external_id = 'parity-item-1'",
  )!;
  assert.equal(afterInsert.category, enriched.category);
  assert.equal(afterInsert.kind, enriched.kind);
  assert.equal(afterInsert.obtain, enriched.obtain);

  // 3. persist re-crawl update
  persist("v2ex-deals", [sample], null);
  const afterRecrawl = get<{ category: string; kind: string; obtain: string | null }>(
    "SELECT category, kind, obtain FROM items WHERE id = ?",
    afterInsert.id,
  )!;
  assert.deepEqual({ ...afterRecrawl }, { category: enriched.category, kind: enriched.kind, obtain: enriched.obtain });

  // 4. reclassifyStoredItems
  reclassifyStoredItems("all", { itemId: afterInsert.id });
  const afterReclassify = get<{ category: string; kind: string; obtain: string | null }>(
    "SELECT category, kind, obtain FROM items WHERE id = ?",
    afterInsert.id,
  )!;
  assert.deepEqual({ ...afterReclassify }, { category: enriched.category, kind: enriched.kind, obtain: enriched.obtain });

  // 5. cli reclassify
  reclassifyAllItems();
  const afterCli = get<{ category: string; kind: string; obtain: string | null }>(
    "SELECT category, kind, obtain FROM items WHERE id = ?",
    afterInsert.id,
  )!;
  assert.deepEqual({ ...afterCli }, { category: enriched.category, kind: enriched.kind, obtain: enriched.obtain });
});

test("回歸：ai_keep 與 items.ai.keep 在 persist / reclassifyStoredItems / reclassifyAllItems 同步收斂（不分裂）", async () => {
  const { reclassifyAllItems } = await import("../src/server/cli.ts");
  const now = new Date().toISOString();
  const noiseAi = JSON.stringify({ keep: false, kind: "noise", category: "software", obtain: "free", quality: 1 });

  run("DELETE FROM items");
  // 模擬歷史分裂：items.ai 已記錄 keep=false/kind=noise，但攤平欄位 ai_keep 為 NULL
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, summary, category, kind, score, base_score, is_free, obtain, ai_keep, ai, status, published_at, first_seen_at, last_seen_at)
     VALUES
       ('v2ex-deals', 'noise-sync-persist', 'https://example.com/noise-sync-persist', 'example.com/noise-sync-persist', '请问哪里买便宜软件', '', 'software', 'noise', 60, 60, 1, 'free', NULL, ?, 'active', ?, ?, ?),
       ('v2ex-deals', 'noise-sync-reclass', 'https://example.com/noise-sync-reclass', 'example.com/noise-sync-reclass', '请问哪里买便宜软件', '', 'software', 'noise', 60, 60, 1, 'free', NULL, ?, 'active', ?, ?, ?),
       ('v2ex-deals', 'noise-sync-cli', 'https://example.com/noise-sync-cli', 'example.com/noise-sync-cli', '请问哪里买便宜软件', '', 'software', 'noise', 60, 60, 1, 'free', NULL, ?, 'active', ?, ?, ?)`,
    noiseAi, now, now, now,
    noiseAi, now, now, now,
    noiseAi, now, now, now,
  );
  const reclassId = get<{ id: number }>("SELECT id FROM items WHERE external_id = 'noise-sync-reclass'")!.id;

  // 1. persist 更新分支（不帶新 verdict）
  persist(
    "v2ex-deals",
    [
      {
        externalId: "noise-sync-persist",
        url: "https://example.com/noise-sync-persist",
        title: "请问哪里买便宜软件",
        summary: "",
        publishedAt: now,
      },
    ],
    null,
  );
  const pRow = get<{ kind: string; ai_keep: number | null; ai: string }>(
    "SELECT kind, ai_keep, ai FROM items WHERE external_id = 'noise-sync-persist'",
  )!;
  assert.equal(pRow.kind, "noise");
  assert.equal(pRow.ai_keep, 0, "persist 更新分支必須同步將 ai_keep 收斂為 0");
  assert.equal(JSON.parse(pRow.ai).keep, false, "persist 更新分支 items.ai.keep 必須為 false");

  // 2. reclassifyStoredItems
  reclassifyStoredItems("all", { itemId: reclassId });
  const rRow = get<{ kind: string; ai_keep: number | null; ai: string }>(
    "SELECT kind, ai_keep, ai FROM items WHERE id = ?",
    reclassId,
  )!;
  assert.equal(rRow.kind, "noise");
  assert.equal(rRow.ai_keep, 0, "reclassifyStoredItems 必須同步將 ai_keep 收斂為 0");
  assert.equal(JSON.parse(rRow.ai).keep, false, "reclassifyStoredItems items.ai.keep 必須為 false");

  // 3. cli reclassifyAllItems
  reclassifyAllItems();
  const cRow = get<{ kind: string; ai_keep: number | null; ai: string }>(
    "SELECT kind, ai_keep, ai FROM items WHERE external_id = 'noise-sync-cli'",
  )!;
  assert.equal(cRow.kind, "noise");
  assert.equal(cRow.ai_keep, 0, "reclassifyAllItems 必須同步將 ai_keep 收斂為 0");
  assert.equal(JSON.parse(cRow.ai).keep, false, "reclassifyAllItems items.ai.keep 必須為 false");
});

test("回歸：enrichItem 與 persist 保留 raw.kindHint（不被靜默丟棄）", () => {
  const now = new Date().toISOString();
  const baseItem = {
    externalId: "raw-kind-hint-1",
    url: "https://example.com/raw-kind-hint-1",
    title: "亚太地区数字经济合作峰会在沪举行",
    summary: "多国代表围绕跨境数据治理展开交流",
    publishedAt: now,
  };

  // 無 kindHint 時，非權威新聞源預設落為 info
  const withoutHint = enrichItem(baseItem, "rss-meta-appinn");
  assert.ok(withoutHint);
  assert.equal(withoutHint.kind, "info");

  // 帶 raw.kindHint="news" 時，enrichItem 與 persist 均應保留 news
  const withHint = { ...baseItem, kindHint: "news" as const };
  const enriched = enrichItem(withHint, "rss-meta-appinn");
  assert.ok(enriched);
  assert.equal(enriched.kind, "news", "enrichItem 必須尊重 raw.kindHint");

  run("DELETE FROM items WHERE external_id = 'raw-kind-hint-1'");
  persist("rss-meta-appinn", [withHint], null);
  const stored = get<{ kind: string }>(
    "SELECT kind FROM items WHERE source_id = 'rss-meta-appinn' AND external_id = 'raw-kind-hint-1'",
  );
  assert.equal(stored?.kind, "news", "persist 入庫必須保留 raw.kindHint");
});
