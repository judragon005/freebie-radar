import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.PUSH_CHANNEL = "telegram";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "test-chat";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const pushMod = await import("../src/server/push.ts");
const {
  DEFAULT_SETTINGS,
  canEnterBatch,
  decide,
  pushInstant,
  queueSize,
  resetPushQueueForTests,
  savePushSettings,
} = pushMod;
const {
  dispatchUserPush,
  previewUserPush,
  saveUserPushConfig,
} = await import("../src/server/user-push.ts");

const outbox: Array<{ url: string; body: string }> = [];
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  outbox.push({ url: String(url), body: String(init?.body ?? "") });
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

before(() => {
  migrate();
  ensureSources();
});

beforeEach(() => {
  outbox.length = 0;
  resetPushQueueForTests();
  run("DELETE FROM users");
});

after(() => {
  closeDb();
});

let seq = 0;
function seedItem(overrides: Partial<{
  sourceId: string;
  title: string;
  summary: string | null;
  category: string;
  kind: string;
  score: number;
  price: number | null;
  isFree: boolean;
  obtain: string;
  aiKeep: boolean | null;
  publishedAt: string;
  canonicalId: number | null;
}> = {}): number {
  seq += 1;
  const now = overrides.publishedAt ?? new Date().toISOString();
  const ai = overrides.aiKeep === null
    ? null
    : JSON.stringify({
        keep: overrides.aiKeep ?? true,
        kind: overrides.kind ?? "freebie",
        category: overrides.category ?? "ai",
        obtain: overrides.obtain ?? "free",
        quality: 5,
        reason: "测试理由",
      });
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, summary, category, kind, score, published_at,
                        status, is_free, obtain, ai, ai_keep, codes, price, canonical_id, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
    overrides.sourceId ?? "linuxdo-welfare",
    "u-ext-" + seq,
    "https://example.com/u/" + seq,
    "example/u/" + seq,
    overrides.title ?? "测试免费福利 " + seq,
    "utk-" + seq,
    overrides.summary ?? null,
    overrides.category ?? "ai",
    overrides.kind ?? "freebie",
    overrides.score ?? 85,
    now,
    overrides.isFree === false ? 0 : 1,
    overrides.obtain ?? "free",
    ai,
    overrides.aiKeep === null ? null : overrides.aiKeep === false ? 0 : 1,
    overrides.price === undefined ? 0 : overrides.price,
    overrides.canonicalId ?? null,
    now,
    now,
  );
  return (get<{ id: number }>("SELECT last_insert_rowid() AS id") as { id: number }).id;
}

let userSeq = 0;
function seedUser(): number {
  userSeq += 1;
  const now = new Date().toISOString();
  run(
    `INSERT INTO users (linuxdo_id, username, name, trust_level, disabled, rss_token, created_at, last_login_at)
     VALUES (?, ?, ?, 2, 0, ?, ?, ?)`,
    10000 + userSeq,
    "tester" + userSeq,
    "Tester " + userSeq,
    "rss-token-" + userSeq,
    now,
    now,
  );
  return (get<{ id: number }>("SELECT last_insert_rowid() AS id") as { id: number }).id;
}

function freshOf(id: number, overrides: Partial<{
  title: string;
  score: number;
  price: number | null;
  isFree: boolean;
  kind: string;
  category: string;
  obtain: string;
  aiKeep: boolean | null;
  publishedAt: string;
  canonicalId: number | null;
}> = {}) {
  return {
    id,
    title: overrides.title ?? "测试免费福利 " + id,
    url: "https://example.com/u/" + id,
    score: overrides.score ?? 85,
    codes: [] as string[],
    expiresAt: null,
    publishedAt: overrides.publishedAt ?? new Date().toISOString(),
    price: overrides.price === undefined ? 0 : overrides.price,
    isFree: overrides.isFree === false ? false : true,
    aiKeep: overrides.aiKeep === undefined ? true : overrides.aiKeep,
    aiReason: "测试理由",
    kind: overrides.kind ?? "freebie",
    category: overrides.category ?? "ai",
    obtain: overrides.obtain ?? "free",
    summary: "",
    canonicalId: overrides.canonicalId ?? null,
  };
}

test("Slice 1: push.ts 原地匯出 decide、canEnterBatch 與 resetPushQueueForTests", async () => {
  assert.equal(typeof decide, "function", "push.ts 必須匯出 decide");
  assert.equal(typeof canEnterBatch, "function", "push.ts 必須匯出 canEnterBatch");
  assert.equal(typeof resetPushQueueForTests, "function", "push.ts 必須匯出 resetPushQueueForTests");

  const settings = { ...DEFAULT_SETTINGS, instantScore: 75, batchScore: 60, quietEnabled: false, dedupeByTitle: false };
  const batchOnlyItem = {
    id: seedItem({ title: "免費領取開發者額度", score: 65 }),
    title: "免費領取開發者額度",
    url: "https://example.com/batch",
    score: 65,
    codes: [] as string[],
    expiresAt: null,
    publishedAt: new Date().toISOString(),
    price: 0,
    isFree: true,
    aiKeep: true,
    aiReason: "免費額度",
    kind: "freebie",
    category: "ai",
    obtain: "free",
    summary: "",
  };
  const d = decide(batchOnlyItem, settings, [], null);
  assert.equal(d.push, false);
  assert.equal(canEnterBatch(batchOnlyItem, settings, d), true);

  // 透過 pushInstant 產生佇列項目，再用 resetPushQueueForTests 重置
  savePushSettings({ ...settings, maxPerInstant: 1, maxPerHour: 100, batchIntervalMin: 30 });
  const id1 = seedItem({ title: "佇列測試一", score: 90 });
  const id2 = seedItem({ title: "佇列測試二", score: 88 });
  await pushInstant("linuxdo-welfare", [
    { ...batchOnlyItem, id: id1, title: "佇列測試一", score: 90 },
    { ...batchOnlyItem, id: id2, title: "佇列測試二", score: 88 },
  ]);
  assert.ok(queueSize() >= 1, "超限項目應進入記憶體佇列");
  resetPushQueueForTests();
  assert.equal(queueSize(), 0, "resetPushQueueForTests 應清空記憶體佇列");
});

test("Slice 2: 個人路由套用 maxPrice（多路由不錯配）且空 kinds 排除 noise", async () => {
  const userId = seedUser();
  saveUserPushConfig(userId, {
    enabled: true,
    botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
    chatId: "999888777",
    quietEnabled: false,
    dedupeByTitle: false,
    aiFallbackMode: "ignore_ai",
    batchIntervalMin: 30,
    routes: [
      {
        id: "free-only",
        name: "純免費即時",
        enabled: true,
        kinds: [],
        categories: [],
        obtainModes: [],
        keywords: [],
        maxPrice: 0,
        minScore: 60,
        instant: true,
      },
      {
        id: "paid-batch",
        name: "百元內攢批",
        enabled: true,
        kinds: [],
        categories: [],
        obtainModes: [],
        keywords: [],
        maxPrice: 100,
        minScore: 60,
        instant: false,
      },
    ],
  });

  // 50 元特價商品：不應命中 maxPrice=0 的即時路由，而應命中 maxPrice=100 的僅攢批路由
  const paidId = seedItem({
    title: "雲端伺服器特價 50 元限時優惠",
    score: 90,
    price: 50,
    isFree: false,
    kind: "deal",
    obtain: "promo",
  });
  // noise 項目：空 kinds 必須預設排除 noise
  const noiseId = seedItem({
    title: "純水帖討論今天吃什麼",
    score: 95,
    price: 0,
    isFree: true,
    kind: "noise",
    obtain: "free",
  });

  const sent = await dispatchUserPush("linuxdo-welfare", [
    freshOf(paidId, { title: "雲端伺服器特價 50 元限時優惠", score: 90, price: 50, isFree: false, kind: "deal", obtain: "promo" }),
    freshOf(noiseId, { title: "純水帖討論今天吃什麼", score: 95, price: 0, isFree: true, kind: "noise", obtain: "free" }),
  ]);

  assert.equal(sent, 0, "50 元商品不應錯配到 maxPrice=0 的即時路由，noise 也不應被推送");
  assert.equal(outbox.length, 0, "不應送出任何即時推播");

  const paidDelivery = get<{ status: string; route_name: string | null }>(
    "SELECT status, route_name FROM user_push_deliveries WHERE user_id = ? AND item_id = ?",
    userId,
    paidId,
  );
  assert.equal(paidDelivery?.status, "queued", "50 元商品應正確進入百元內攢批路由佇列");
  assert.equal(paidDelivery?.route_name, "百元內攢批");

  const noiseDelivery = get<{ status: string }>(
    "SELECT status FROM user_push_deliveries WHERE user_id = ? AND item_id = ?",
    userId,
    noiseId,
  );
  assert.equal(noiseDelivery, undefined, "noise 項目在空 kinds 路由下不應入隊");
});

test("Slice 3: previewUserPush 回傳與全站 previewPush 一致的細分過濾拒因", () => {
  run("DELETE FROM items");
  const userId = seedUser();
  saveUserPushConfig(userId, {
    enabled: true,
    botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
    chatId: "999888777",
    quietEnabled: false,
    dedupeByTitle: false,
    maxAgeHours: 24,
    sourceMode: "include",
    sourceIds: ["linuxdo-welfare"],
    langMode: "zh",
    aiFallbackMode: "rule_fallback",
    kinds: ["freebie"],
    categories: ["ai"],
    maxPrice: 10,
    obtainModes: ["free"],
    instantScore: 80,
    batchScore: 60,
    routes: [],
  });

  const oldDate = new Date(Date.now() - 48 * 3_600_000).toISOString();
  seedItem({ title: "過期中文免費 AI 福利", publishedAt: oldDate }); // stale
  seedItem({ title: "非白名單來源中文免費 AI 福利", sourceId: "v2ex-free" }); // source
  seedItem({ title: "Free AI API credits giveaway" }); // lang
  seedItem({ title: "AI 否決中文免費福利", aiKeep: false }); // ai
  seedItem({ title: "特價型態中文福利", kind: "deal" }); // kind
  seedItem({ title: "遊戲分類中文免費福利", category: "game" }); // category
  seedItem({ title: "超價中文免費 AI 福利", price: 50, isFree: false, obtain: "free" }); // price
  seedItem({ title: "抽獎方式中文 AI 福利", obtain: "lottery" }); // obtain
  seedItem({ title: "低分中文免費 AI 福利", score: 40 }); // lowScore
  const hiddenId = seedItem({ title: "已隱藏中文免費 AI 福利", score: 90 }); // hidden
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, updated_at) VALUES (?, ?, 1, ?)",
    userId,
    hiddenId,
    new Date().toISOString(),
  );
  seedItem({ title: "完全合規中文免費 AI 福利", score: 90 }); // matched -> instant

  const pv = previewUserPush(userId, 10);
  assert.equal(pv.matched, 2, "通過 checkPushFilter 的有低分項與合規項共 2 筆");
  assert.equal(pv.instantTotal, 1);
  assert.equal(pv.rejectedBy.filtered, undefined, "不應再回傳籠統的 filtered 鍵");
  assert.equal(pv.rejectedBy.stale, 1);
  assert.equal(pv.rejectedBy.source, 1);
  assert.equal(pv.rejectedBy.lang, 1);
  assert.equal(pv.rejectedBy.ai, 1);
  assert.equal(pv.rejectedBy.kind, 1);
  assert.equal(pv.rejectedBy.category, 1);
  assert.equal(pv.rejectedBy.price, 1);
  assert.equal(pv.rejectedBy.obtain, 1);
  assert.equal(pv.rejectedBy.lowScore, 1);
  assert.equal(pv.rejectedBy.hidden, 1);

  // 啟用路由時，未命中路由（含空 kinds 排除 noise 與超價）應計入 rejectedBy.route
  run("DELETE FROM items");
  saveUserPushConfig(userId, {
    aiFallbackMode: "ignore_ai",
    sourceMode: "all",
    langMode: "all",
    routes: [
      {
        id: "r-free",
        name: "免費路由",
        enabled: true,
        kinds: [],
        categories: [],
        obtainModes: [],
        keywords: [],
        maxPrice: 0,
        minScore: 60,
        instant: true,
      },
    ],
  });
  seedItem({ title: "超價 88 元", price: 88, isFree: false, obtain: "promo", score: 90 });
  seedItem({ title: "噪音水帖", kind: "noise", score: 90 });
  const pvRoute = previewUserPush(userId, 10);
  assert.equal(pvRoute.matched, 0);
  assert.equal(pvRoute.rejectedBy.route, 2, "超價與 noise 在空 kinds 路由下皆應歸類為 route 拒因");
});

test("Slice 4a: batchIntervalMin === 0 時非即時項目不寫入 user_push_deliveries 佇列", async () => {
  run("DELETE FROM items");
  const userId = seedUser();
  saveUserPushConfig(userId, {
    enabled: true,
    botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
    chatId: "999888777",
    quietEnabled: false,
    dedupeByTitle: false,
    instantScore: 80,
    batchScore: 60,
    batchIntervalMin: 0,
    routes: [],
  });

  // 分數 68：達 batchScore 但未達 instantScore（非即時項目）
  const batchOnlyId = seedItem({ title: "僅達攢批門檻的免費 AI 工具", score: 68 });
  const sent = await dispatchUserPush("linuxdo-welfare", [
    freshOf(batchOnlyId, { title: "僅達攢批門檻的免費 AI 工具", score: 68 }),
  ]);

  assert.equal(sent, 0);
  const queuedCount = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND item_id = ?",
    userId,
    batchOnlyId,
  )?.n ?? 0;
  assert.equal(queuedCount, 0, "batchIntervalMin=0 時非即時項目不應寫入 user_push_deliveries 造成永久卡死");
});

test("Slice 4b: 個人推播保留 canonical_id 零 Token 折疊且不呼叫 LLM 語意去重", async () => {
  run("DELETE FROM items");
  const userId = seedUser();
  saveUserPushConfig(userId, {
    enabled: true,
    botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
    chatId: "999888777",
    quietEnabled: false,
    dedupeByTitle: true,
    instantScore: 70,
    batchScore: 60,
    batchIntervalMin: 30,
    routes: [],
  });

  const firstId = seedItem({ title: "完全不同的標題甲：官方免費領取 Pro 會員", score: 90 });
  // 兩筆完全不同標題但共享同一個 canonical_id
  run("UPDATE items SET canonical_id = ? WHERE id = ?", firstId, firstId);
  const secondId = seedItem({
    title: "毫無相似詞的標題乙：年度活動送出訂閱資格",
    score: 88,
    canonicalId: firstId,
  });

  const sent = await dispatchUserPush("linuxdo-welfare", [
    freshOf(firstId, { title: "完全不同的標題甲：官方免費領取 Pro 會員", score: 90, canonicalId: firstId }),
    freshOf(secondId, { title: "毫無相似詞的標題乙：年度活動送出訂閱資格", score: 88, canonicalId: firstId }),
  ]);

  assert.equal(sent, 1, "同 canonical_id 的第二筆項目應被零 Token 折疊");
  assert.equal(outbox.length, 1, "僅應發出 1 次 Telegram 請求，無任何 LLM 去重請求");
  assert.ok(outbox[0]!.url.includes("api.telegram.org"), "唯一出站請求應為 Telegram");
});

test("回歸：batchIntervalMin === 0 時即時溢位（overflow）不可寫入 queued，且 previewUserPush 不受捨棄項去重污染", async () => {
  run("DELETE FROM items");
  const userId = seedUser();
  saveUserPushConfig(userId, {
    enabled: true,
    botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
    chatId: "999888777",
    quietEnabled: false,
    dedupeByTitle: false,
    instantScore: 80,
    batchScore: 60,
    maxPerInstant: 1,
    maxPerHour: 10,
    batchIntervalMin: 0,
    routes: [],
  });

  // 1. dispatchUserPush：2 筆即時達標項目超過 maxPerInstant=1，第 2 筆 overflow 不應寫入 queued
  const instant1 = seedItem({ title: "即時達標項目一：免費領取開發者額度", score: 92 });
  const instant2 = seedItem({ title: "即時達標項目二：免費領取雲端儲存空間", score: 90 });
  const sent = await dispatchUserPush("linuxdo-welfare", [
    freshOf(instant1, { title: "即時達標項目一：免費領取開發者額度", score: 92 }),
    freshOf(instant2, { title: "即時達標項目二：免費領取雲端儲存空間", score: 90 }),
  ]);
  assert.equal(sent, 1);
  const overflowCount = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND item_id = ?",
    userId,
    instant2,
  )?.n ?? 0;
  assert.equal(overflowCount, 0, "batchIntervalMin=0 時 overflow 項目不可寫入 user_push_deliveries(queued)");

  // 2. previewUserPush：開啟標題去重且 batchIntervalMin=0 時，較新的僅達攢批項不可污染後續同題即時項，且計入 lowScore
  run("DELETE FROM items");
  saveUserPushConfig(userId, {
    dedupeByTitle: true,
    maxPerInstant: 5,
    batchIntervalMin: 0,
  });
  const nowMs = Date.now();
  const newerBatchOnlyAt = new Date(nowMs).toISOString();
  const olderInstantAt = new Date(nowMs - 60_000).toISOString();
  const sharedTitle = "限時免費領取年度專業版工具授權";
  seedItem({ title: sharedTitle, score: 68, publishedAt: newerBatchOnlyAt });
  seedItem({ title: sharedTitle, score: 90, publishedAt: olderInstantAt });

  const pv = previewUserPush(userId, 10);
  assert.equal(pv.instantTotal, 1, "較舊的即時達標項不應被已捨棄的同題攢批項標記為重複");
  assert.equal(pv.rejectedBy.duplicate, 0, "不應出現誤判去重");
  assert.equal(pv.rejectedBy.lowScore, 1, "batchIntervalMin=0 時被捨棄的僅達攢批項應計入 rejectedBy.lowScore");
});
