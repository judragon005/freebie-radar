import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";

const { migrate, closeDb, get, run } = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");
const {
  SITE_BY_SOURCE,
  siteKeyOfSource,
  updateCookieSettings,
  hasCookieConfiguredForSource,
} = await import("../src/server/cookie-store.ts");
const { DEFAULT_RETENTION, runCleanup } = await import("../src/server/retention.ts");
const {
  getBuildInfo,
  runUpdate,
  resetBuildInfoCacheForTest,
} = await import("../src/server/updater.ts");

before(() => {
  migrate();
});

after(() => {
  closeDb();
});

test("S4-1 NGA Cookie 映射：nga-carpool 與 nga-trade 對應至 nga 站點鍵並共用登入態", () => {
  assert.equal(SITE_BY_SOURCE["nga-carpool"], "nga");
  assert.equal(SITE_BY_SOURCE["nga-trade"], "nga");
  assert.equal(siteKeyOfSource("nga-carpool"), "nga");
  assert.equal(siteKeyOfSource("nga-trade"), "nga");

  updateCookieSettings({ runnerUrl: "", cookies: { nga: "" } });
  assert.equal(hasCookieConfiguredForSource("nga-carpool"), false);
  assert.equal(hasCookieConfiguredForSource("nga-trade"), false);

  updateCookieSettings({ cookies: { nga: "ngaPassportUid=12345; ngaPassportCid=abcdef" } });
  assert.equal(hasCookieConfiguredForSource("nga-carpool"), true);
  assert.equal(hasCookieConfiguredForSource("nga-trade"), true);
});

test("S4-2 資料保留清理：4 張表 dryRun 統計、實刪與保護邊界", () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const daysAgo = (d: number) => hoursAgo(d * 24);
  const nowIso = new Date().toISOString();

  // 準備外鍵依賴：1 位使用者與 4 筆條目
  run(
    `INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at)
     VALUES (1, 9001, 'alice', 'tok-alice', ?, ?)`,
    nowIso,
    nowIso,
  );
  for (let id = 1; id <= 4; id += 1) {
    run(
      `INSERT INTO items (id, source_id, external_id, url, url_key, title, first_seen_at, last_seen_at)
       VALUES (?, 'src-test', ?, ?, ?, ?, ?, ?)`,
      id,
      `ext-${id}`,
      `https://example.com/${id}`,
      `example.com/${id}`,
      `Item ${id}`,
      nowIso,
      nowIso,
    );
  }

  // 1) runs：舊的已完成(刪)、舊的執行中(保)、新的已完成(保)
  run(`INSERT INTO runs (source_id, started_at, status) VALUES ('s1', ?, 'ok')`, daysAgo(5));
  run(`INSERT INTO runs (source_id, started_at, status) VALUES ('s1', ?, 'running')`, daysAgo(5));
  run(`INSERT INTO runs (source_id, started_at, status) VALUES ('s1', ?, 'ok')`, hoursAgo(6));

  // 2) user_push_logs：舊的(刪)、新的(保)
  run(`INSERT INTO user_push_logs (user_id, kind, created_at) VALUES (1, 'realtime', ?)`, daysAgo(5));
  run(`INSERT INTO user_push_logs (user_id, kind, created_at) VALUES (1, 'realtime', ?)`, hoursAgo(6));

  // 3) user_push_deliveries（測試 pushLogDays = 1 時仍至少保留 2 天）：
  //    - item 1: 36h 前已發送（> 1 天但 < 2 天）→ 必須保護！
  //    - item 2: 3 天前已發送 → 應刪除
  //    - item 3: sent_at=NULL，queued_at 3 天前，status='skipped' → 應刪除
  //    - item 4: sent_at=NULL，queued_at 3 天前，status='queued' → 必須保護！
  run(
    `INSERT INTO user_push_deliveries (user_id, item_id, status, queued_at, sent_at) VALUES (1, 1, 'sent', ?, ?)`,
    hoursAgo(40),
    hoursAgo(36),
  );
  run(
    `INSERT INTO user_push_deliveries (user_id, item_id, status, queued_at, sent_at) VALUES (1, 2, 'sent', ?, ?)`,
    daysAgo(4),
    daysAgo(3),
  );
  run(
    `INSERT INTO user_push_deliveries (user_id, item_id, status, queued_at, sent_at) VALUES (1, 3, 'skipped', ?, NULL)`,
    daysAgo(3),
  );
  run(
    `INSERT INTO user_push_deliveries (user_id, item_id, status, queued_at, sent_at) VALUES (1, 4, 'queued', ?, NULL)`,
    daysAgo(3),
  );

  // 4) external_cache：25h 前(刪)、23h 前(保)
  run(`INSERT INTO external_cache (provider, q_key, hits, fetched_at) VALUES ('searchgal', 'old', '[]', ?)`, hoursAgo(25));
  run(`INSERT INTO external_cache (provider, q_key, hits, fetched_at) VALUES ('searchgal', 'fresh', '[]', ?)`, hoursAgo(23));

  const settings = { ...DEFAULT_RETENTION, pushLogDays: 1 };

  const count = (table: string) => get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? -1;

  // dryRun 只統計不刪除
  const dry = runCleanup(settings, true);
  assert.equal(dry.deleted["采集记录"], 1);
  assert.equal(dry.deleted["个人推送日志"], 1);
  assert.equal(dry.deleted["个人投递记录"], 2);
  assert.equal(dry.deleted["外部检索缓存"], 1);
  assert.equal(count("runs"), 3);
  assert.equal(count("user_push_logs"), 2);
  assert.equal(count("user_push_deliveries"), 4);
  assert.equal(count("external_cache"), 2);

  // 實刪後數量與保護邊界驗證
  const real = runCleanup(settings, false);
  assert.equal(real.deleted["采集记录"], 1);
  assert.equal(real.deleted["个人推送日志"], 1);
  assert.equal(real.deleted["个人投递记录"], 2);
  assert.equal(real.deleted["外部检索缓存"], 1);

  assert.equal(count("runs"), 2);
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) AS n FROM runs WHERE status = 'running'`)?.n, 1);
  assert.equal(count("user_push_logs"), 1);
  assert.equal(count("user_push_deliveries"), 2);
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) AS n FROM user_push_deliveries WHERE item_id IN (1, 4)`)?.n, 2);
  assert.equal(count("external_cache"), 1);
  assert.equal(get<{ q_key: string }>(`SELECT q_key FROM external_cache`)?.q_key, "fresh");
});

test("S4-3 建置資訊快取：60s TTL 命中、過期重算與 runUpdate 成功後主動失效", async () => {
  let fakeNow = 10_000;
  let calls = 0;
  const makeInfo = (n: number) => ({
    version: `1.0.${n}`,
    commit: `commit-${n}`.padEnd(40, "0"),
    commitShort: `c00000${n}`,
    commitTime: "2026-01-01T00:00:00Z",
    branch: "dev",
    buildTime: null,
    runtimeMode: "docker-webhook" as const,
    repo: "judragon005/freebie-radar",
  });

  const origFetch = globalThis.fetch;
  const mutableConfig = config as { updateWebhookUrl: string };
  const origWebhookUrl = mutableConfig.updateWebhookUrl;

  try {
    resetBuildInfoCacheForTest({
      now: () => fakeNow,
      loader: async () => {
        calls += 1;
        return makeInfo(calls);
      },
    });

    // 1) 首次計算並快取
    const first = await getBuildInfo();
    assert.equal(calls, 1);
    assert.equal(first.version, "1.0.1");

    // 2) 59,999ms 內命中快取，不重算
    fakeNow = 69_999;
    const hit = await getBuildInfo();
    assert.equal(calls, 1);
    assert.equal(hit.version, "1.0.1");

    // 3) 滿 60,000ms 後過期重算
    fakeNow = 70_000;
    const refreshed = await getBuildInfo();
    assert.equal(calls, 2);
    assert.equal(refreshed.version, "1.0.2");

    // 4) runUpdate 失敗時不誤清快取
    mutableConfig.updateWebhookUrl = "https://updater.test/hook";
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const failedJob = await runUpdate();
    for (let i = 0; i < 50 && failedJob.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(failedJob.status, "failed");
    const stillCached = await getBuildInfo();
    assert.equal(calls, 2);
    assert.equal(stillCached.version, "1.0.2");

    // 5) runUpdate 成功後主動清除快取，即使時鐘未推進仍立刻重算
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const okJob = await runUpdate();
    for (let i = 0; i < 50 && okJob.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(okJob.status, "done");
    const afterUpdate = await getBuildInfo();
    assert.equal(calls, 3);
    assert.equal(afterUpdate.version, "1.0.3");
  } finally {
    globalThis.fetch = origFetch;
    mutableConfig.updateWebhookUrl = origWebhookUrl;
    resetBuildInfoCacheForTest();
  }
});
