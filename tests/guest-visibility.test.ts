import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.ADMIN_TOKEN = "test-admin-visibility";
process.env.ADMIN_HOSTS = "localhost,admin.example";
process.env.NODE_ENV = "development";
process.env.AUTH_DEV_MOCK = "true";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.GUEST_HIDDEN_CATEGORIES = "pan,course";
process.env.PRIVATE_EGRESS_HOSTS = "127.0.0.1";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { resolveVisibility, withActiveOnly, visibilitySql, isItemVisible } = await import("../src/server/visibility.ts");

const app = new Hono();
const adminHeaders = { authorization: "Bearer test-admin-visibility" };
let userCookie = "";
let userHeaders: Record<string, string> = {};

const ids = {
  activeSoft: 0,
  activeSoftPeer: 0,
  activeNullCat: 0,
  activePan: 0,
  activePanPeer: 0,
  activeCourse: 0,
  ignoredSoft: 0,
  reviewSoft: 0,
  expiredSoft: 0,
};

let extSeq = 0;
function seedItem(opts: {
  sourceId?: string;
  title: string;
  titleKey?: string;
  url?: string;
  urlKey?: string;
  category: string | null;
  kind?: string;
  status?: string;
  score?: number;
  starred?: number;
  codes?: string;
  publishedAt?: string;
}) {
  extSeq += 1;
  const now = opts.publishedAt ?? new Date().toISOString();
  const url = opts.url ?? `https://example.com/gv/${extSeq}`;
  const urlKey = opts.urlKey ?? `example.com/gv/${extSeq}`;
  run(
    `INSERT INTO items(
       source_id, external_id, url, url_key, title, title_key, summary,
       category, kind, score, is_free, obtain, status, starred, codes,
       ai_keep, ai_quality, published_at, first_seen_at, last_seen_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,1,'free',?,?,?,1,5,?,?,?)`,
    opts.sourceId ?? "linuxdo-welfare",
    `gv-${extSeq}`,
    url,
    urlKey,
    opts.title,
    opts.titleKey ?? `tk-gv-${extSeq}`,
    `${opts.title} 摘要`,
    opts.category,
    opts.kind ?? "freebie",
    opts.score ?? 88,
    opts.status ?? "active",
    opts.starred ?? 0,
    opts.codes ?? "[]",
    now,
    now,
    now,
  );
  return get<{ id: number }>("SELECT last_insert_rowid() AS id")!.id;
}

before(async () => {
  migrate();
  ensureSources();
  registerApi(app);
  const now = new Date().toISOString();
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)",
    "access_control",
    JSON.stringify({ loginEnabled: true, registrationMode: "open" }),
    now,
  );
  const login = await app.request("/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "alice" }),
  });
  assert.equal(login.status, 200);
  userCookie = login.headers.get("set-cookie")!.split(";")[0]!;
  userHeaders = { cookie: userCookie };

  // 写入站长私有关注词，确保公开站访客不会在详情/日报中泄露
  run("INSERT INTO subscriptions(keyword,created_at) VALUES('NebulaIDE',?)", now);

  ids.activeSoft = seedItem({
    sourceId: "linuxdo-welfare",
    title: "免费领取 NebulaIDE 永久许可证",
    titleKey: "nebulaide-license",
    url: "https://example.com/item-soft",
    urlKey: "example.com/item-soft",
    category: "software",
    kind: "freebie",
    status: "active",
    score: 95,
    starred: 1,
    codes: '["NEB-FREE"]',
  });
  ids.activeSoftPeer = seedItem({
    sourceId: "v2ex-free",
    title: "免费领取 NebulaIDE 永久许可证（社区转发）",
    titleKey: "nebulaide-license",
    category: "software",
    kind: "freebie",
    status: "active",
    score: 82,
  });
  ids.activeNullCat = seedItem({
    sourceId: "v2ex-free",
    title: "免费领取未分类工具包 NullCatTool",
    category: null,
    kind: "freebie",
    status: "active",
    score: 79,
  });
  ids.activePan = seedItem({
    sourceId: "linuxdo-resource",
    title: "夸克网盘绝密合集 ZenithArchive",
    titleKey: "zenith-pan",
    url: "https://pan.quark.cn/s/secret-pan-1",
    urlKey: "pan.quark.cn/s/secret-pan-1",
    category: "pan",
    kind: "freebie",
    status: "active",
    score: 92,
  });
  ids.activePanPeer = seedItem({
    sourceId: "v2ex-free",
    title: "夸克网盘绝密合集 ZenithArchive 备用",
    titleKey: "zenith-pan",
    category: "pan",
    kind: "freebie",
    status: "active",
    score: 85,
  });
  ids.activeCourse = seedItem({
    sourceId: "linuxdo-resource",
    title: "内部精品网课合集 ObsidianCourse",
    titleKey: "obsidian-course",
    url: "https://example.com/course-secret",
    urlKey: "example.com/course-secret",
    category: "course",
    kind: "info",
    status: "active",
    score: 90,
  });
  ids.ignoredSoft = seedItem({
    sourceId: "v2ex-free",
    title: "免费领取 NebulaIDE 永久许可证（已隐藏）",
    titleKey: "nebulaide-license",
    url: "https://example.com/item-ignored",
    urlKey: "example.com/item-ignored",
    category: "software",
    kind: "freebie",
    status: "ignored",
    score: 91,
  });
  ids.reviewSoft = seedItem({
    sourceId: "v2ex-free",
    title: "免费领取 NebulaIDE 永久许可证（待复核）",
    titleKey: "nebulaide-license",
    url: "https://example.com/item-review",
    urlKey: "example.com/item-review",
    category: "software",
    kind: "freebie",
    status: "review",
    score: 91,
  });
  ids.expiredSoft = seedItem({
    sourceId: "v2ex-free",
    title: "免费领取 NebulaIDE 永久许可证（已过期）",
    titleKey: "nebulaide-license",
    url: "https://example.com/item-expired",
    urlKey: "example.com/item-expired",
    category: "software",
    kind: "freebie",
    status: "expired",
    score: 91,
  });
});

after(() => {
  closeDb();
});

test("visibility policy: 准确区分公开站访客、登录用户、管理员与自建站，且安全放行 category IS NULL", () => {
  // 1. 公开站未登录访客：activeOnly=true + 排除 pan/course
  const guest = resolveVisibility({ publicMode: true, userId: null, adminView: false });
  assert.equal(guest.isPublicGuest, true);
  assert.equal(guest.activeOnly, true);
  assert.deepEqual(guest.hiddenCategories, ["pan", "course"]);

  const guestSql = visibilitySql(guest, "items");
  assert.deepEqual(guestSql.where, [
    "items.status = 'active'",
    "COALESCE(items.category, '') NOT IN (?,?)",
  ]);
  assert.deepEqual(guestSql.params, ["pan", "course"]);

  assert.equal(isItemVisible({ status: "active", category: "software" }, guest), true);
  assert.equal(isItemVisible({ status: "active", category: null }, guest), true, "category IS NULL 不应被隐藏分类误杀");
  assert.equal(isItemVisible({ status: "active", category: undefined }, guest), true);
  assert.equal(isItemVisible({ status: "active", category: "pan" }, guest), false);
  assert.equal(isItemVisible({ status: "active", category: "course" }, guest), false);
  assert.equal(isItemVisible({ status: "ignored", category: "software" }, guest), false);
  assert.equal(isItemVisible({ status: "review", category: "software" }, guest), false);
  assert.equal(isItemVisible({ status: "expired", category: "software" }, guest), false);

  // 2. 公开站已登录 OAuth 用户：activeOnly=true，但允许查看 pan/course
  const user = resolveVisibility({ publicMode: true, userId: 7, adminView: false });
  assert.equal(user.isPublicGuest, false);
  assert.equal(user.activeOnly, true);
  assert.deepEqual(user.hiddenCategories, []);
  assert.equal(isItemVisible({ status: "active", category: "pan" }, user), true);
  assert.equal(isItemVisible({ status: "ignored", category: "software" }, user), false);
  assert.notEqual(guest.cacheKey, user.cacheKey, "访客与登录用户缓存键必须隔离");

  // 3. 公开站管理员（无 OAuth Cookie 亦可）：允许 pan/course 及非 active
  const admin = resolveVisibility({ publicMode: true, userId: null, adminView: true });
  assert.equal(admin.isPublicGuest, false);
  assert.equal(admin.activeOnly, false);
  assert.deepEqual(admin.hiddenCategories, []);
  assert.deepEqual(visibilitySql(admin), { where: [], params: [] });
  assert.equal(isItemVisible({ status: "review", category: "pan" }, admin), true);

  // 4. requireActiveOnly / withActiveOnly：即使管理员或自建站也强制 active
  const adminActive = withActiveOnly(admin);
  assert.equal(adminActive.activeOnly, true);
  assert.deepEqual(adminActive.hiddenCategories, []);
  assert.equal(isItemVisible({ status: "review", category: "pan" }, adminActive), false);
  assert.equal(isItemVisible({ status: "active", category: "pan" }, adminActive), true);

  // 5. 自建站：无访客隐藏分类；显式 requireActiveOnly 才强制 active
  const selfhost = resolveVisibility({ publicMode: false, userId: null, adminView: false });
  assert.equal(selfhost.isPublicGuest, false);
  assert.equal(selfhost.activeOnly, false);
  assert.deepEqual(selfhost.hiddenCategories, []);

  const selfhostPublicEndpoint = resolveVisibility({ publicMode: false, userId: null, adminView: false, requireActiveOnly: true });
  assert.equal(selfhostPublicEndpoint.activeOnly, true);
  assert.deepEqual(selfhostPublicEndpoint.hiddenCategories, []);
  assert.equal(isItemVisible({ status: "ignored", category: "software" }, selfhostPublicEndpoint), false);
  assert.equal(isItemVisible({ status: "active", category: "pan" }, selfhostPublicEndpoint), true);

  // 6. 空隐藏分类列表不生成非法 NOT IN ()
  const emptyHidden = resolveVisibility({ publicMode: true, userId: null, adminView: false, guestHiddenCategories: [] });
  assert.deepEqual(visibilitySql(emptyHidden), { where: ["status = 'active'"], params: [] });
});

test("Path 1 (/api/items?ids= & /api/items): 公开站访客过滤隐藏分类与非活跃条目，登录用户与管理员维持权限", async () => {
  const allIds = [
    ids.activeSoft,
    ids.activeNullCat,
    ids.activePan,
    ids.activeCourse,
    ids.ignoredSoft,
    ids.reviewSoft,
    ids.expiredSoft,
  ].join(",");

  // 公开站访客：仅见 active 且非 pan/course（含 category IS NULL），且不泄露全局 starred
  const guestRes = await app.request(`/api/items?ids=${allIds}`);
  assert.equal(guestRes.status, 200);
  const guestJson = (await guestRes.json()) as { total: number; items: { id: number; starred: boolean }[] };
  assert.deepEqual(
    guestJson.items.map((i) => i.id).sort((a, b) => a - b),
    [ids.activeSoft, ids.activeNullCat].sort((a, b) => a - b),
  );
  assert.equal(guestJson.total, 2);
  assert.equal(guestJson.items.find((i) => i.id === ids.activeSoft)?.starred, false, "访客不得看到全局 starred=1");

  // 公开站 OAuth 登录用户：?ids= 不绕过正常查询与个人屏蔽规则；主列表可见 active 的 pan/course 且屏蔽词生效
  const signedInUserId = get<{ id: number }>("SELECT id FROM users LIMIT 1")!.id;
  run(
    "INSERT INTO user_block_rules(user_id,pattern,mode,scope,enabled,created_at) VALUES(?,'NebulaIDE','keyword','all',1,?)",
    signedInUserId,
    new Date().toISOString(),
  );
  try {
    const userRes = await app.request(`/api/items?merge=0&ids=${allIds}`, { headers: userHeaders });
    assert.equal(userRes.status, 200);
    const userJson = (await userRes.json()) as { items: { id: number }[] };
    assert.equal(userJson.items.some((i) => i.id === ids.activeSoft), false, "登录用户带 ?ids= 不得绕过个人屏蔽词");
    assert.ok(userJson.items.some((i) => i.id === ids.activePan), "登录用户可见 active pan");
    assert.ok(userJson.items.some((i) => i.id === ids.activeCourse), "登录用户可见 active course");
    assert.equal(userJson.items.some((i) => i.id === ids.reviewSoft), false, "登录用户不可见 review 条目");
  } finally {
    run("DELETE FROM user_block_rules WHERE user_id = ?", signedInUserId);
  }

  // 公开站管理员（无需 OAuth Cookie，通过 ADMIN_TOKEN 在合法管理 Host 访问）：可见 pan/course 与非活跃条目
  const adminList = await app.request("/api/items?merge=0&category=pan", { headers: adminHeaders });
  assert.equal(adminList.status, 200);
  const adminListJson = (await adminList.json()) as { items: { id: number }[] };
  assert.ok(adminListJson.items.some((i) => i.id === ids.activePan), "公开站管理员应能看到 pan 分类");

  const adminReviewList = await app.request("/api/items?merge=0&status=review", { headers: adminHeaders });
  assert.equal(adminReviewList.status, 200);
  const adminReviewJson = (await adminReviewList.json()) as { items: { id: number }[] };
  assert.ok(adminReviewJson.items.some((i) => i.id === ids.reviewSoft));

  // 非管理 Host 带 ADMIN_TOKEN 必须降级为访客，不可绕过 Guest Visibility
  const wrongHost = await app.request(`http://public.example/api/items?ids=${allIds}`, { headers: adminHeaders });
  assert.equal(wrongHost.status, 200);
  const wrongHostJson = (await wrongHost.json()) as { items: { id: number }[] };
  assert.deepEqual(
    wrongHostJson.items.map((i) => i.id).sort((a, b) => a - b),
    [ids.activeSoft, ids.activeNullCat].sort((a, b) => a - b),
  );
});

test("Path 2 (/api/items/:id): 公开站访客访问隐藏分类或非活跃条目返回 404，登录用户与管理员维持原有权限", async () => {
  // 访客：active 非隐藏 & category IS NULL -> 200
  assert.equal((await app.request(`/api/items/${ids.activeSoft}`)).status, 200);
  assert.equal((await app.request(`/api/items/${ids.activeNullCat}`)).status, 200);

  // 访客：pan / course / ignored / review / expired -> 一律 404
  for (const hiddenId of [ids.activePan, ids.activeCourse, ids.ignoredSoft, ids.reviewSoft, ids.expiredSoft]) {
    const res = await app.request(`/api/items/${hiddenId}`);
    assert.equal(res.status, 404, `访客访问条目 ${hiddenId} 应返回 404`);
  }

  // 登录用户：active pan/course -> 200（无 manualClassification），非 active -> 404
  const userPan = await app.request(`/api/items/${ids.activePan}`, { headers: userHeaders });
  assert.equal(userPan.status, 200);
  assert.equal("manualClassification" in ((await userPan.json()) as Record<string, unknown>), false);
  assert.equal((await app.request(`/api/items/${ids.activeCourse}`, { headers: userHeaders })).status, 200);
  for (const nonActiveId of [ids.ignoredSoft, ids.reviewSoft, ids.expiredSoft]) {
    assert.equal((await app.request(`/api/items/${nonActiveId}`, { headers: userHeaders })).status, 404);
  }

  // 公开站管理员：pan/course 与 ignored/review/expired -> 200（携带 manualClassification）
  for (const id of [ids.activePan, ids.activeCourse, ids.ignoredSoft, ids.reviewSoft, ids.expiredSoft]) {
    const res = await app.request(`/api/items/${id}`, { headers: adminHeaders });
    assert.equal(res.status, 200, `管理员访问条目 ${id} 应返回 200`);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal("manualClassification" in body, true);
  }
});

test("Path 3 (/api/items/:id/related): 拦截隐藏分类与非活跃主条目，且关联成员排除不可见条目", async () => {
  // 访客：pan/course 主条目 -> 404，不得借 /related 窥见同簇 pan 成员
  assert.equal((await app.request(`/api/items/${ids.activePan}/related`)).status, 404);
  assert.equal((await app.request(`/api/items/${ids.activeCourse}/related`)).status, 404);
  // 缺失条目同样返回 404（与不可见条目响应一致，无存在性侧信道）
  assert.equal((await app.request("/api/items/999999/related")).status, 404);

  // 非活跃主条目（ignored / review / expired）对所有请求均返回 404
  for (const nonActiveId of [ids.ignoredSoft, ids.reviewSoft, ids.expiredSoft]) {
    assert.equal((await app.request(`/api/items/${nonActiveId}/related`)).status, 404);
    assert.equal((await app.request(`/api/items/${nonActiveId}/related`, { headers: userHeaders })).status, 404);
  }

  // 访客查可见主条目 activeSoft：仅返回同簇活跃成员 activeSoftPeer，不含 ignored/review/expired
  const softRel = await app.request(`/api/items/${ids.activeSoft}/related`);
  assert.equal(softRel.status, 200);
  const softRelJson = (await softRel.json()) as { items: { id: number }[] };
  assert.deepEqual(softRelJson.items.map((i) => i.id), [ids.activeSoftPeer]);

  // 登录用户与管理员查 activePan：可正常展开同簇 activePanPeer
  const userPanRel = await app.request(`/api/items/${ids.activePan}/related`, { headers: userHeaders });
  assert.equal(userPanRel.status, 200);
  const userPanJson = (await userPanRel.json()) as { items: { id: number }[] };
  assert.deepEqual(userPanJson.items.map((i) => i.id), [ids.activePanPeer]);

  const adminPanRel = await app.request(`/api/items/${ids.activePan}/related`, { headers: adminHeaders });
  assert.equal(adminPanRel.status, 200);
  const adminPanJson = (await adminPanRel.json()) as { items: { id: number }[] };
  assert.deepEqual(adminPanJson.items.map((i) => i.id), [ids.activePanPeer]);
});

test("Path 4 (/api/stats): 公开站访客全部聚合指标严禁通过计数泄露隐藏分类与非活跃条目", async () => {
  type StatsResp = {
    totals: { total: number; active: number; starred: number; withCodes: number; last24h: number; aiKept: number; cleanFree: number };
    byCategory: { category: string | null; n: number }[];
    byKind: { kind: string | null; n: number }[];
    bySource: { source_id: string; n: number }[];
    price: { free: number; known: number };
  };

  // 1. 公开站访客（无筛选）
  const guestRes = await app.request("/api/stats");
  assert.equal(guestRes.status, 200);
  const guest = (await guestRes.json()) as StatsResp;
  assert.equal(guest.totals.total, 3);
  assert.equal(guest.totals.active, 3);
  assert.equal(guest.totals.last24h, 3);
  assert.equal(guest.totals.aiKept, 3);
  assert.equal(guest.totals.cleanFree, 3);
  assert.equal(guest.totals.withCodes, 1);
  assert.equal(guest.totals.starred, 0, "公开站访客不应看到全局 starred 计数");
  assert.ok(!guest.byCategory.some((c) => c.category === "pan" || c.category === "course"));
  assert.equal(guest.byCategory.find((c) => c.category === "software")?.n, 2);
  assert.equal(guest.byCategory.find((c) => c.category === null)?.n, 1);
  assert.deepEqual(guest.byKind, [{ kind: "freebie", n: 3 }]);
  assert.ok(!guest.bySource.some((s) => s.source_id === "linuxdo-resource"));
  assert.equal(guest.bySource.find((s) => s.source_id === "v2ex-free")?.n, 2);
  assert.equal(guest.bySource.find((s) => s.source_id === "linuxdo-welfare")?.n, 1);
  assert.equal(guest.price.free, 3);
  assert.equal(guest.price.known, 3);

  // 2. 公开站访客（带频道/状态筛选分支）
  const guestFiltered = (await (await app.request("/api/stats?preset=pan")).json()) as StatsResp;
  assert.deepEqual(guestFiltered.byCategory, []);
  const guestReview = (await (await app.request("/api/stats?status=review")).json()) as StatsResp;
  assert.ok(!guestReview.byCategory.some((c) => c.category === "pan" || c.category === "course"));
  assert.equal(guestReview.totals.total, 3);

  // 3. 公开站 OAuth 登录用户（必须绕过公共匿名缓存，看到 active 的 pan/course，但排除全局非活跃）
  const user = (await (await app.request("/api/stats", { headers: userHeaders })).json()) as StatsResp;
  assert.equal(user.totals.total, 6);
  assert.equal(user.totals.active, 6);
  assert.equal(user.totals.last24h, 6);
  assert.equal(user.byCategory.find((c) => c.category === "pan")?.n, 2);
  assert.equal(user.byCategory.find((c) => c.category === "course")?.n, 1);
  assert.equal(user.byKind.find((k) => k.kind === "info")?.n, 1);
  assert.equal(user.bySource.find((s) => s.source_id === "linuxdo-resource")?.n, 2);
  assert.equal(user.price.free, 6);

  // 4. 公开站管理员（看到全部 9 条及 status=review / preset=pan 分布）
  const adminStats = (await (await app.request("/api/stats", { headers: adminHeaders })).json()) as StatsResp;
  assert.equal(adminStats.totals.total, 9);
  assert.equal(adminStats.totals.active, 6);
  assert.equal(adminStats.totals.last24h, 9);
  const adminReview = (await (await app.request("/api/stats?status=review", { headers: adminHeaders })).json()) as StatsResp;
  assert.equal(adminReview.byCategory.find((c) => c.category === "software")?.n, 1);
  const adminPan = (await (await app.request("/api/stats?preset=pan", { headers: adminHeaders })).json()) as StatsResp;
  assert.equal(adminPan.byCategory.find((c) => c.category === "pan")?.n, 2);
  assert.equal(adminPan.byCategory.find((c) => c.category === "course")?.n, 1);
});

test("Path 5 (/rss.xml & /api/rss): 公开站严禁输出隐藏分类与非活跃条目，绕过参数无效；个人 RSS 仍可看 pan/course", async () => {
  for (const base of ["/rss.xml", "/api/rss"]) {
    const res = await app.request(base);
    assert.equal(res.status, 200);
    const xml = await res.text();
    assert.ok(xml.includes("NebulaIDE"), `${base} 应包含公开活跃条目`);
    assert.ok(xml.includes("NullCatTool"), `${base} 应保留 category IS NULL 活跃条目`);
    for (const forbidden of ["ZenithArchive", "ObsidianCourse", "（已隐藏）", "（待复核）", "（已过期）"]) {
      assert.equal(xml.includes(forbidden), false, `${base} 不得泄露 ${forbidden}`);
    }

    // 尝试用分类/频道/状态参数绕过均必须无效
    for (const qs of [
      "?preset=pan",
      "?category=pan,course",
      "?source=linuxdo-resource",
      "?status=ignored",
      "?status=review",
      "?status=expired",
      "?status=all",
      "?preset=hidden",
      "?preset=review",
    ]) {
      const attempt = await (await app.request(base + qs)).text();
      for (const forbidden of ["ZenithArchive", "ObsidianCourse", "（已隐藏）", "（待复核）", "（已过期）"]) {
        assert.equal(attempt.includes(forbidden), false, `${base}${qs} 不得泄露 ${forbidden}`);
      }
    }

    // 公开站公共 RSS 不得泄露站长全局收藏与站长全局关注词
    const starredXml = await (await app.request(`${base}?starred=1`)).text();
    assert.equal(starredXml.includes("NebulaIDE"), false, `${base}?starred=1 不得泄露全局 starred`);
    const subXml = await (await app.request(`${base}?subscribed=1`)).text();
    assert.equal(subXml.includes("NebulaIDE"), false, `${base}?subscribed=1 不得泄露站长 subscriptions`);
  }

  // 已登录用户的个人专属 RSS：可见 active 的 pan/course，但绝不泄露全局非活跃状态
  const token = get<{ rss_token: string }>("SELECT rss_token FROM users ORDER BY id ASC LIMIT 1")!.rss_token;
  const personalXml = await (await app.request(`/rss/u/${token}.xml`)).text();
  assert.ok(personalXml.includes("ZenithArchive"), "个人 RSS 应允许查看 active pan");
  assert.ok(personalXml.includes("ObsidianCourse"), "个人 RSS 应允许查看 active course");
  const personalBypass = await (await app.request(`/rss/u/${token}.xml?status=review`)).text();
  assert.equal(personalBypass.includes("（待复核）"), false, "个人 RSS 同样不得泄露全局 review 条目");
  assert.equal(personalBypass.includes("（已隐藏）"), false, "个人 RSS 不得泄露全局 ignored 条目");
});

test("Path 6 (/api/hot & buildHotReport): 公开站访客热词/分类/形态/榜单排除隐藏分类与非活跃条目，且缓存跨视角隔离", async () => {
  type HotResp = {
    scanned: number;
    rawScanned: number;
    words: { w: string; n: number }[];
    categories: { key: string; n: number }[];
    kinds: { key: string; n: number }[];
    top: { id: number; category: string | null }[];
    topNews: { id: number; title: string; category: string | null }[];
  };

  // 额外写入两条不同标题但共用热词 "secretvault" 的 pan/course 条目，确保词云门槛 (>=2) 能被命中
  const extraPan = seedItem({
    sourceId: "linuxdo-resource",
    title: "SecretVault 蓝光电影夸克合集",
    category: "pan",
    kind: "freebie",
    status: "active",
    score: 94,
  });
  const extraCourse = seedItem({
    sourceId: "linuxdo-resource",
    title: "SecretVault 架构师进阶网课视频",
    category: "course",
    kind: "info",
    status: "active",
    score: 93,
  });

  try {
    // 1. 登录用户先请求（预热热榜缓存）：应能看到 pan/course、secretvault 热词与 topNews 中的 course
    const userRes = await app.request("/api/hot?hours=24", { headers: userHeaders });
    assert.equal(userRes.status, 200);
    const userHot = (await userRes.json()) as HotResp;
    assert.ok(userHot.words.some((w) => w.w === "secretvault"), "登录用户热词应包含 pan/course 中的热词");
    assert.ok(userHot.categories.some((c) => c.key === "pan"));
    assert.ok(userHot.categories.some((c) => c.key === "course"));
    assert.ok(userHot.topNews.some((it) => it.category === "course"));

    // 2. 紧接着公开站访客请求：绝不可命中登录用户缓存，所有指标严格排除 pan/course 与非活跃条目
    const guestRes = await app.request("/api/hot?hours=24");
    assert.equal(guestRes.status, 200);
    const guestHot = (await guestRes.json()) as HotResp;
    assert.equal(guestHot.rawScanned, 3, "访客 rawScanned 应仅统计 3 条公开活跃条目");
    assert.ok(!guestHot.words.some((w) => w.w === "secretvault"), "访客热词不得泄露隐藏分类词汇");
    assert.ok(!guestHot.categories.some((c) => c.key === "pan" || c.key === "course"));
    assert.ok(!guestHot.kinds.some((k) => k.key === "info"), "访客 kinds 不得泄露仅存在于 course 的 info 计数");
    assert.ok(!guestHot.top.some((it) => it.category === "pan" || it.category === "course"));
    assert.ok(!guestHot.topNews.some((it) => it.category === "pan" || it.category === "course"));

    // 3. 紧接着公开站管理员请求：绝不可被访客缓存污染
    const adminHot = (await (await app.request("/api/hot?hours=24", { headers: adminHeaders })).json()) as HotResp;
    assert.ok(adminHot.categories.some((c) => c.key === "pan"));
    assert.ok(adminHot.categories.some((c) => c.key === "course"));
    assert.ok(adminHot.topNews.some((it) => it.category === "course"));
  } finally {
    run("DELETE FROM items WHERE id IN (?, ?)", extraPan, extraCourse);
  }
});

test("Path 7 (/api/digests/:date & /api/digests): 过滤隐藏分类与非活跃条目并即时重算 text/count，零 Schema 变更", async () => {
  type DigestResp = {
    date: string;
    text: string;
    count: number;
    items: { id: number; matched: string[]; starred: boolean }[];
  };
  const now = new Date().toISOString();
  const mixedIds = [ids.activeSoft, ids.activePan, ids.activeCourse, ids.ignoredSoft, ids.reviewSoft, ids.expiredSoft];
  const rawStoredText = "🛰 资源雷达 · 12月1日 精选 6 条\n1. NebulaIDE\n2. ZenithArchive\n3. ObsidianCourse\n4. （已隐藏）\n5. （待复核）\n6. （已过期）";

  run(
    "INSERT OR REPLACE INTO digests(date, item_ids, payload, created_at, pushed_at, kind) VALUES(?,?,?,?,NULL,'daily')",
    "2026-12-01",
    JSON.stringify(mixedIds),
    JSON.stringify({ text: rawStoredText, count: mixedIds.length }),
    now,
  );
  run(
    "INSERT OR REPLACE INTO digests(date, item_ids, payload, created_at, pushed_at, kind) VALUES(?,?,?,?,NULL,'daily')",
    "2026-12-02",
    JSON.stringify([ids.activePan]),
    JSON.stringify({ text: "ORIG-PAN-ONLY ZenithArchive", count: 1 }),
    now,
  );
  run(
    "INSERT OR REPLACE INTO digests(date, item_ids, payload, created_at, pushed_at, kind) VALUES(?,?,?,?,NULL,'weekly')",
    "2026-11-25~12-01",
    JSON.stringify([ids.activeSoft, ids.activePan]),
    JSON.stringify({ text: "ORIG-WEEKLY ZenithArchive", count: 2 }),
    now,
  );

  try {
    // 1. 混合日报：公开站访客仅保留 activeSoft，并即时重算 text 与 count
    const guestMixed = (await (await app.request("/api/digests/2026-12-01")).json()) as DigestResp;
    assert.deepEqual(guestMixed.items.map((i) => i.id), [ids.activeSoft]);
    assert.equal(guestMixed.count, 1);
    assert.deepEqual(guestMixed.items[0]!.matched, [], "公开站访客日报不得泄露站长 subscriptions 匹配词");
    assert.equal(guestMixed.items[0]!.starred, false);
    assert.ok(guestMixed.text.includes("12月1日 精选 1 条"), `重算后标题应体现过滤后数量，实得: ${guestMixed.text}`);
    assert.ok(guestMixed.text.includes("NebulaIDE"));
    for (const forbidden of ["ZenithArchive", "ObsidianCourse", "（已隐藏）", "（待复核）", "（已过期）"]) {
      assert.equal(guestMixed.text.includes(forbidden), false, `访客日报 text 不得泄露 ${forbidden}`);
    }

    // 2. 混合日报：登录用户保留 activeSoft + activePan + activeCourse，过滤掉非活跃条目并重算 text/count
    const userMixed = (await (await app.request("/api/digests/2026-12-01", { headers: userHeaders })).json()) as DigestResp;
    assert.deepEqual(userMixed.items.map((i) => i.id), [ids.activeSoft, ids.activePan, ids.activeCourse]);
    assert.equal(userMixed.count, 3);
    assert.ok(userMixed.text.includes("12月1日 精选 3 条"));
    assert.ok(userMixed.text.includes("ZenithArchive"));
    assert.ok(userMixed.text.includes("ObsidianCourse"));
    for (const forbidden of ["（已隐藏）", "（待复核）", "（已过期）"]) {
      assert.equal(userMixed.text.includes(forbidden), false, `登录用户日报 text 不得泄露 ${forbidden}`);
    }

    // 3. 混合日报：管理员同样仅输出 active 条目（绝不泄露 ignored/review/expired）
    const adminMixed = (await (await app.request("/api/digests/2026-12-01", { headers: adminHeaders })).json()) as DigestResp;
    assert.deepEqual(adminMixed.items.map((i) => i.id), [ids.activeSoft, ids.activePan, ids.activeCourse]);
    assert.equal(adminMixed.count, 3);
    assert.equal(adminMixed.text.includes("（已隐藏）"), false);

    // 4. 全被过滤的日报：访客得到 count=0 且不含隐藏标题；登录用户无过滤则保留原 payload.text
    const guestEmpty = (await (await app.request("/api/digests/2026-12-02")).json()) as DigestResp;
    assert.deepEqual(guestEmpty.items, []);
    assert.equal(guestEmpty.count, 0);
    assert.equal(guestEmpty.text.includes("ZenithArchive"), false);
    assert.ok(guestEmpty.text.includes("12月2日"));

    const userFull = (await (await app.request("/api/digests/2026-12-02", { headers: userHeaders })).json()) as DigestResp;
    assert.deepEqual(userFull.items.map((i) => i.id), [ids.activePan]);
    assert.equal(userFull.count, 1);
    assert.equal(userFull.text, "ORIG-PAN-ONLY ZenithArchive");

    // 5. 周报过滤：访客重算周报文本，不含 ZenithArchive
    const guestWeekly = (await (await app.request("/api/digests/2026-11-25~12-01")).json()) as DigestResp;
    assert.deepEqual(guestWeekly.items.map((i) => i.id), [ids.activeSoft]);
    assert.equal(guestWeekly.count, 1);
    assert.ok(guestWeekly.text.includes("本周精选（11/25 ~ 12/01）"));
    assert.ok(guestWeekly.text.includes("共 1 条"));
    assert.equal(guestWeekly.text.includes("ZenithArchive"), false);

    // 5b. 周报全部 item_ids 均可见但存储正文混入隐藏分类热词：公开访客仍强制按可见性重算周报正文
    run(
      "INSERT INTO digests(date,item_ids,payload,created_at,pushed_at,kind) VALUES('2026-11-18~11-24',?,?,?,NULL,'weekly')",
      JSON.stringify([ids.activeSoft]),
      JSON.stringify({ text: "WEEKLY-RAW-HOT ZenithArchive 泄露热词", count: 1 }),
      new Date().toISOString(),
    );
    const guestWeeklyAllVisible = (await (await app.request("/api/digests/2026-11-18~11-24")).json()) as DigestResp;
    assert.deepEqual(guestWeeklyAllVisible.items.map((i) => i.id), [ids.activeSoft]);
    assert.equal(guestWeeklyAllVisible.text.includes("ZenithArchive"), false, "即便 item_ids 全可见，周报热词段也不得泄露隐藏分类");
    assert.equal(guestWeeklyAllVisible.text.includes("WEEKLY-RAW-HOT"), false);

    // 6. /api/digests 列表同步遵守可见性边界
    const guestList = (await (await app.request("/api/digests")).json()) as {
      digests: { date: string; count: number; item_ids: string }[];
    };
    const d1Guest = guestList.digests.find((d) => d.date === "2026-12-01")!;
    const d2Guest = guestList.digests.find((d) => d.date === "2026-12-02")!;
    assert.equal(d1Guest.count, 1);
    assert.deepEqual(JSON.parse(d1Guest.item_ids), [ids.activeSoft]);
    assert.equal(d2Guest.count, 0);

    const userList = (await (await app.request("/api/digests", { headers: userHeaders })).json()) as {
      digests: { date: string; count: number }[];
    };
    assert.equal(userList.digests.find((d) => d.date === "2026-12-01")?.count, 3);
    assert.equal(userList.digests.find((d) => d.date === "2026-12-02")?.count, 1);

    // 数据库原 payload 保持不变（零写入 / 零 Schema 变更）
    const stored = get<{ payload: string }>("SELECT payload FROM digests WHERE date = '2026-12-01'")!;
    assert.equal((JSON.parse(stored.payload) as { text: string }).text, rawStoredText);
  } finally {
    run("DELETE FROM digests WHERE date IN ('2026-12-01', '2026-12-02', '2026-11-25~12-01', '2026-11-18~11-24')");
  }
});

test("Path 8 (/api/external/search & attachExisting): 外部命中库内反查遵守 Guest Visibility，且缓存命中绝不跨视角泄露 existingItemId", async () => {
  const { saveProvider, deleteProvider } = await import("../src/server/external/index.ts");

  const parseSseEvents = (text: string) =>
    text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()) as {
        type: string;
        value?: { provider: string; ok: boolean; cached?: boolean; hits: { url: string; existingItemId?: number | null }[] };
        existing?: number;
      });

  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const q = u.searchParams.get("q") ?? "";
    const items = q === "pan-only-check"
      ? [{ title: "Pan Only Hit", url: "https://pan.quark.cn/s/secret-pan-1" }]
      : [
          { title: "Soft Hit", url: "https://example.com/item-soft" },
          { title: "Pan Hit", url: "https://pan.quark.cn/s/secret-pan-1" },
          { title: "Course Hit", url: "https://example.com/course-secret" },
          { title: "Ignored Hit", url: "https://example.com/item-ignored" },
          { title: "Review Hit", url: "https://example.com/item-review" },
          { title: "Expired Hit", url: "https://example.com/item-expired" },
        ];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  saveProvider({ id: "searchgal", enabled: false });
  saveProvider({
    id: "vis-mock-ext",
    label: "Vis Mock Ext",
    enabled: true,
    config: {
      url: `http://127.0.0.1:${addr.port}/search?q={{query}}`,
      listPath: "items",
      fieldMap: { title: "title", url: "url" },
    },
  });

  try {
    // 1. 登录用户先搜索（写入 external_cache）：可见 activeSoft + activePan + activeCourse，不可见非活跃条目
    const userRes = await app.request("/api/external/search?q=cross-check&providers=vis-mock-ext&refresh=1", {
      headers: userHeaders,
    });
    assert.equal(userRes.status, 200);
    const userEvents = parseSseEvents(await userRes.text());
    const userHits = userEvents.find((e) => e.type === "provider")!.value!.hits;
    const userByUrl = new Map(userHits.map((h) => [h.url, h.existingItemId ?? null]));
    assert.equal(userByUrl.get("https://example.com/item-soft"), ids.activeSoft);
    assert.equal(userByUrl.get("https://pan.quark.cn/s/secret-pan-1"), ids.activePan);
    assert.equal(userByUrl.get("https://example.com/course-secret"), ids.activeCourse);
    assert.equal(userByUrl.get("https://example.com/item-ignored"), null);
    assert.equal(userByUrl.get("https://example.com/item-review"), null);
    assert.equal(userByUrl.get("https://example.com/item-expired"), null);
    assert.equal(userEvents.find((e) => e.type === "done")?.existing, 3);

    // 2. 紧接着公开站访客搜索同一词（命中缓存 cached=true）：必须仅回填 activeSoft，pan/course 绝不可泄露
    const guestCachedRes = await app.request("/api/external/search?q=cross-check&providers=vis-mock-ext");
    assert.equal(guestCachedRes.status, 200);
    const guestEvents = parseSseEvents(await guestCachedRes.text());
    const guestProvider = guestEvents.find((e) => e.type === "provider")!.value!;
    assert.equal(guestProvider.cached, true);
    const guestByUrl = new Map(guestProvider.hits.map((h) => [h.url, h.existingItemId ?? null]));
    assert.equal(guestByUrl.get("https://example.com/item-soft"), ids.activeSoft);
    assert.equal(guestByUrl.get("https://pan.quark.cn/s/secret-pan-1"), null, "访客不得获得 pan 条目 existingItemId");
    assert.equal(guestByUrl.get("https://example.com/course-secret"), null, "访客不得获得 course 条目 existingItemId");
    assert.equal(guestByUrl.get("https://example.com/item-ignored"), null);
    assert.equal(guestByUrl.get("https://example.com/item-review"), null);
    assert.equal(guestByUrl.get("https://example.com/item-expired"), null);
    assert.equal(guestEvents.find((e) => e.type === "done")?.existing, 1);

    // 3. 仅有 pan 命中的查询 + 模拟遗留带 existingItemId 的脏缓存：访客必须清零为 null（不因 0 行提前返回而残存）
    const userPanOnly = await app.request("/api/external/search?q=pan-only-check&providers=vis-mock-ext&refresh=1", {
      headers: userHeaders,
    });
    assert.equal(parseSseEvents(await userPanOnly.text()).find((e) => e.type === "done")?.existing, 1);
    run(
      "UPDATE external_cache SET hits = ? WHERE provider = 'vis-mock-ext' AND q_key LIKE 'pan-only-check|%'",
      JSON.stringify([{ provider: "vis-mock-ext", title: "Pan Only Hit", url: "https://pan.quark.cn/s/secret-pan-1", existingItemId: ids.activePan }]),
    );
    const guestPanOnly = await app.request("/api/external/search?q=pan-only-check&providers=vis-mock-ext");
    const guestPanEvents = parseSseEvents(await guestPanOnly.text());
    assert.equal(guestPanEvents.find((e) => e.type === "provider")!.value!.hits[0]?.existingItemId, null);
    assert.equal(guestPanEvents.find((e) => e.type === "done")?.existing, 0);

    // 4. 反向顺序：访客先搜索（写缓存），管理员再搜索同一词（命中缓存）：管理员仍应正确回填 pan/course existingItemId
    const guestFirst = await app.request("/api/external/search?q=guest-first&providers=vis-mock-ext&refresh=1");
    assert.equal(parseSseEvents(await guestFirst.text()).find((e) => e.type === "done")?.existing, 1);

    const adminSecond = await app.request("/api/external/search?q=guest-first&providers=vis-mock-ext", {
      headers: adminHeaders,
    });
    const adminEvents = parseSseEvents(await adminSecond.text());
    assert.equal(adminEvents.find((e) => e.type === "provider")!.value!.cached, true);
    assert.equal(adminEvents.find((e) => e.type === "done")?.existing, 3);
  } finally {
    deleteProvider("vis-mock-ext");
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Selfhost 回归：保留 pan/course 正常可见性，但未鉴权公开端（RSS / related / digests）绝不泄露 ignored/review/expired", () => {
  const script = `
    import assert from "node:assert/strict";
    import { Hono } from "hono";
    const { migrate, run, get, closeDb } = await import("./src/server/db.ts");
    const { ensureSources } = await import("./src/server/collectors/index.ts");
    const { registerApi } = await import("./src/server/routes.ts");

    migrate();
    ensureSources();
    const app = new Hono();
    registerApi(app);

    const now = new Date().toISOString();
    const ins = (title, category, status, tk) => {
      run(
        \`INSERT INTO items(source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,ai_keep,ai_quality,published_at,first_seen_at,last_seen_at)
         VALUES('linuxdo-resource',?,?,'ex/'||?,?,?,?,'freebie',90,1,'free',?,1,5,?,?,?)\`,
        title, "https://example.com/" + encodeURIComponent(title), title, title, tk, category, status, now, now, now,
      );
      return get("SELECT last_insert_rowid() AS id").id;
    };

    const panA = ins("SelfhostPanAlpha", "pan", "active", "sh-pan");
    const panB = ins("SelfhostPanBeta", "pan", "active", "sh-pan");
    const ign = ins("SelfhostSecretIgnored", "software", "ignored", "sh-soft");
    const rev = ins("SelfhostSecretReview", "software", "review", "sh-soft");
    const exp = ins("SelfhostSecretExpired", "software", "expired", "sh-soft");
    const soft = ins("SelfhostActiveSoft", "software", "active", "sh-soft");

    // 1. selfhost 保留 pan 在列表/详情/关联/统计/热榜/RSS/日报中的可见性
    assert.equal((await app.request("/api/items/" + panA)).status, 200);
    const relPan = await (await app.request("/api/items/" + panA + "/related")).json();
    assert.deepEqual(relPan.items.map((i) => i.id), [panB]);

    const stats = await (await app.request("/api/stats")).json();
    assert.equal(stats.byCategory.find((c) => c.category === "pan")?.n, 2);

    const hot = await (await app.request("/api/hot?hours=24")).json();
    assert.ok(hot.categories.some((c) => c.key === "pan"));

    // 2. selfhost 下未鉴权 RSS 绝不泄露 ignored/review/expired（即便显式传 status/preset 参数），但输出 active pan
    for (const url of ["/rss.xml", "/api/rss", "/rss.xml?status=ignored", "/api/rss?status=review", "/rss.xml?status=all", "/rss.xml?preset=hidden", "/rss.xml?preset=review"]) {
      const xml = await (await app.request(url)).text();
      assert.ok(xml.includes("SelfhostPanAlpha"), url + " selfhost 应保留 active pan");
      assert.equal(xml.includes("SelfhostSecretIgnored"), false, url + " 不得泄露 ignored");
      assert.equal(xml.includes("SelfhostSecretReview"), false, url + " 不得泄露 review");
      assert.equal(xml.includes("SelfhostSecretExpired"), false, url + " 不得泄露 expired");
    }

    // 3. selfhost 下 /related 绝不泄露 ignored/review/expired
    for (const badId of [ign, rev, exp]) {
      assert.equal((await app.request("/api/items/" + badId + "/related")).status, 404);
    }
    const relSoft = await (await app.request("/api/items/" + soft + "/related")).json();
    assert.deepEqual(relSoft.items, []);

    // 4. selfhost 下 /api/digests/:date 保留 active pan，但过滤 ignored/review/expired 并重算 text/count
    run(
      "INSERT INTO digests(date,item_ids,payload,created_at,pushed_at,kind) VALUES('2026-12-03',?,?,?,NULL,'daily')",
      JSON.stringify([panA, soft, ign, rev, exp]),
      JSON.stringify({ text: "OLD SelfhostSecretIgnored SelfhostSecretReview", count: 5 }),
      now,
    );
    const dg = await (await app.request("/api/digests/2026-12-03")).json();
    assert.deepEqual(dg.items.map((i) => i.id), [panA, soft]);
    assert.equal(dg.count, 2);
    assert.ok(dg.text.includes("SelfhostPanAlpha"));
    assert.equal(dg.text.includes("SelfhostSecretIgnored"), false);
    assert.equal(dg.text.includes("SelfhostSecretReview"), false);
    assert.equal(dg.text.includes("SelfhostSecretExpired"), false);

    // 5. selfhost 仍允许通过 /api/items/:id 查看 ignored 条目（不误伤单人自建管理体验）
    assert.equal((await app.request("/api/items/" + ign)).status, 200);

    closeDb();
  `;
  const res = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_PATH: ":memory:",
      SITE_MODE: "selfhost",
      ADMIN_TOKEN: "",
      NODE_ENV: "development",
      RATE_LIMIT_ENABLED: "false",
      GUEST_HIDDEN_CATEGORIES: "pan,course",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `selfhost 子进程验证失败:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});
