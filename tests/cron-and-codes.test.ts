import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";

const { config } = await import("../src/server/config.ts");
const mutableConfig = config as { -readonly [K in keyof typeof config]: typeof config[K] };
const { migrate, run } = await import("../src/server/db.ts");
migrate();
const { updateCookieSettings } = await import("../src/server/cookie-store.ts");
const {
  listDueSourceIds,
  matchCron,
  matchField,
  startIntervalScheduler,
  startScheduler,
  stopIntervalScheduler,
  stopScheduler,
} = await import("../src/server/cron.ts");
const { extractCodes, URGENT } = await import("../src/server/enrich/codes.ts");

const origEnabledSources = [...config.enabledSources];
const origEnableScheduler = config.enableScheduler;
const origCollectCron = config.collectCron;
const origDailyCron = config.dailyCron;

function resetDb(): void {
  run("DELETE FROM sources");
  run("DELETE FROM settings");
}

function insertSource(opts: {
  id: string;
  kind?: string;
  enabled?: number;
  intervalSec?: number;
  lastRunAt?: string | null;
}): void {
  run(
    `INSERT INTO sources (id, name, kind, enabled, config, interval_sec, last_run_at, created_at)
     VALUES (?, ?, ?, ?, '{}', ?, ?, ?)`,
    opts.id,
    opts.id,
    opts.kind ?? "mock",
    opts.enabled ?? 1,
    opts.intervalSec ?? 3600,
    opts.lastRunAt ?? null,
    "2026-01-01T00:00:00.000Z",
  );
}

beforeEach(() => {
  resetDb();
  mutableConfig.enabledSources = [];
  mutableConfig.enableScheduler = origEnableScheduler;
  mutableConfig.collectCron = origCollectCron;
  mutableConfig.dailyCron = origDailyCron;
});

afterEach(() => {
  stopScheduler();
  stopIntervalScheduler();
  mutableConfig.enabledSources = [...origEnabledSources];
  mutableConfig.enableScheduler = origEnableScheduler;
  mutableConfig.collectCron = origCollectCron;
  mutableConfig.dailyCron = origDailyCron;
});

test("matchField：覆蓋萬用字元、步長、區間、清單、起始步長與非法輸入防禦", () => {
  assert.equal(matchField("*", 0, 0, 59), true);
  assert.equal(matchField("*/15", 0, 0, 59), true);
  assert.equal(matchField("*/15", 30, 0, 59), true);
  assert.equal(matchField("*/15", 14, 0, 59), false);

  assert.equal(matchField("10-20", 10, 0, 59), true);
  assert.equal(matchField("10-20", 20, 0, 59), true);
  assert.equal(matchField("10-20", 21, 0, 59), false);

  assert.equal(matchField("10-20/3", 10, 0, 59), true);
  assert.equal(matchField("10-20/3", 16, 0, 59), true);
  assert.equal(matchField("10-20/3", 15, 0, 59), false);

  // 單一數字搭步長：從 start 到 max 按 step 遞增
  assert.equal(matchField("5/10", 5, 0, 59), true);
  assert.equal(matchField("5/10", 25, 0, 59), true);
  assert.equal(matchField("5/10", 4, 0, 59), false);

  // 清單與混合表達式
  assert.equal(matchField("0,10-14/2,55", 12, 0, 59), true);
  assert.equal(matchField("0,10-14/2,55", 55, 0, 59), true);
  assert.equal(matchField("0,10-14/2,55", 13, 0, 59), false);

  // 非法步長與非數字區間一律拒絕
  assert.equal(matchField("*/0", 0, 0, 59), false);
  assert.equal(matchField("*/-5", 0, 0, 59), false);
  assert.equal(matchField("*/abc", 0, 0, 59), false);
  assert.equal(matchField("foo-bar", 10, 0, 59), false);
});

test("matchCron：驗證 5 段欄位、UTC 與週期邊界以及非法表達式", () => {
  // 2026-01-31T23:59:00Z 為週六 (UTC day = 6)
  const satEnd = new Date("2026-01-31T23:59:00.000Z");
  assert.equal(matchCron("59 23 31 1 6", satEnd, true), true);
  assert.equal(matchCron("59 23 31 1 0", satEnd, true), false);

  // 2026-02-01T00:00:00Z 為週日 (UTC day = 0)
  const sunStart = new Date("2026-02-01T00:00:00.000Z");
  assert.equal(matchCron("0 0 1 2 0", sunStart, true), true);
  assert.equal(matchCron("*/15 */2 1-7 1,2 0,6", sunStart, true), true);

  // 預設使用本地時間（utc=false）
  const local = new Date(2026, 4, 15, 8, 30, 0); // 2026-05-15 08:30 local
  assert.equal(matchCron("30 8 15 5 *", local), true);
  assert.equal(matchCron("31 8 15 5 *", local), false);

  // 非法段數與空字串
  assert.equal(matchCron("", sunStart, true), false);
  assert.equal(matchCron("* * * *", sunStart, true), false);
  assert.equal(matchCron("* * * * * *", sunStart, true), false);
});

test("listDueSourceIds：依啟停、到期時間、排序、白名單與 Cookie 前置條件挑揀", () => {
  // 未跑過（最高優先）
  insertSource({ id: "s-never", intervalSec: 3600, lastRunAt: null });
  // 已過期且較早跑過
  insertSource({ id: "s-old", intervalSec: 60, lastRunAt: "2020-01-01 00:00:00" });
  // 已過期但較晚跑過
  insertSource({ id: "s-older-2", intervalSec: 60, lastRunAt: "2021-01-01 00:00:00" });
  // 尚未到期（距離現在極短）
  insertSource({ id: "s-fresh", intervalSec: 86400, lastRunAt: "2099-01-01 00:00:00" });
  // 已停用
  insertSource({ id: "s-disabled", enabled: 0, intervalSec: 60, lastRunAt: null });
  // ingest 類來源：需 Cookie 前置條件
  insertSource({ id: "nga-deals", kind: "ingest", intervalSec: 60, lastRunAt: null });
  insertSource({ id: "zhihu-search", kind: "ingest", intervalSec: 60, lastRunAt: null });

  // 未配置 Cookie 時，ingest 來源應被排除，其餘依 NULL 優先再依 last_run_at 升冪
  assert.deepEqual(listDueSourceIds(), ["s-never", "s-old", "s-older-2"]);

  // 配置 NGA Cookie（直連不需 runnerUrl）與 Zhihu Cookie（清空 runnerUrl 時仍不可用）
  updateCookieSettings({
    runnerUrl: "",
    cookies: {
      nga: "ngaPassportUid=1001; ngaPassportCid=abc",
      zhihu: "z_c0=token123",
    },
  });
  assert.deepEqual(listDueSourceIds(), ["s-never", "nga-deals", "s-old", "s-older-2"]);

  // 補上 runnerUrl 後，zhihu-search 才符合前置條件
  updateCookieSettings({ runnerUrl: "http://127.0.0.1:18790" });
  assert.deepEqual(listDueSourceIds(), ["s-never", "nga-deals", "zhihu-search", "s-old", "s-older-2"]);

  // enabledSources 過濾生效
  mutableConfig.enabledSources = ["s-old", "nga-deals"];
  assert.deepEqual(listDueSourceIds(), ["nga-deals", "s-old"]);
});

test("startScheduler / stopScheduler：冪等啟動、同分鐘去重、錯誤捕獲與乾淨釋放", async (t) => {
  const startMs = new Date(2026, 4, 15, 8, 30, 0).getTime();
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: startMs });

  const logs: string[] = [];
  let collectCalls = 0;
  let dailyCalls = 0;

  mutableConfig.enableScheduler = true;
  mutableConfig.collectCron = "* * * * *";
  mutableConfig.dailyCron = "30 8 * * *";

  try {
    startScheduler({
      collect: async () => {
        collectCalls += 1;
        if (collectCalls === 2) throw new Error("boom-collect");
      },
      daily: async () => {
        dailyCalls += 1;
      },
      log: (m) => logs.push(m),
    });

    // 重複呼叫應被忽略
    startScheduler({
      collect: async () => { collectCalls += 100; },
      daily: async () => { dailyCalls += 100; },
      log: (m) => logs.push(m),
    });
    assert.equal(logs.filter((l) => l.includes("scheduler started")).length, 1);

    // 第一次 30s tick：08:30:30 → 觸發 collect 與 daily
    t.mock.timers.tick(30_000);
    await Promise.resolve();
    assert.equal(collectCalls, 1);
    assert.equal(dailyCalls, 1);

    // 同一分鐘內（08:30:59）不再重複觸發
    t.mock.timers.tick(29_000);
    await Promise.resolve();
    assert.equal(collectCalls, 1);
    assert.equal(dailyCalls, 1);

    // 進入下一分鐘（08:31:00）→ collect 再次觸發並捕獲例外，daily 不符 cron
    t.mock.timers.tick(31_000);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(collectCalls, 2);
    assert.equal(dailyCalls, 1);
    assert.ok(logs.some((l) => l.includes("采集失败") && l.includes("boom-collect")));

    // 關閉排程開關後不再執行回呼
    mutableConfig.enableScheduler = false;
    t.mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(collectCalls, 2);

    // 停止排程後即使重新開啟開關也不會再觸發
    stopScheduler();
    mutableConfig.enableScheduler = true;
    t.mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(collectCalls, 2);
  } finally {
    stopScheduler();
  }
});

test("startIntervalScheduler / stopIntervalScheduler：立即執行首輪並捕獲單源失敗且乾淨停止", async () => {
  // 放入一個不支援的 kind，讓 runSource 在本機同步/非同步拋錯且不觸發任何外部網路
  insertSource({ id: "broken-local-source", kind: "nonexistent-driver", intervalSec: 60, lastRunAt: null });

  const logs: string[] = [];
  try {
    startIntervalScheduler({
      tickMs: 60_000,
      log: (m) => logs.push(m),
    });

    // 等待首輪微任務完成（無固定 sleep）
    for (let i = 0; i < 10 && !logs.some((l) => l.includes("broken-local-source")); i += 1) {
      await Promise.resolve();
    }

    assert.ok(logs.some((l) => l.includes("interval scheduler started")));
    assert.ok(logs.some((l) => l.includes("[cron] broken-local-source 失败:")));
  } finally {
    stopIntervalScheduler();
  }
});

test("extractCodes：覆蓋三類白名單格式、停用詞與雜訊過濾、去重與上限截斷", () => {
  // 三類有效格式：顯式標註、分段連字號、超長大寫串 + 尾端標點剝離
  const codes = extractCodes(
    "【福利】邀请码：AB12CD34，兑换码: GIFT_2026!",
    "分段码 A1B2-C3D4-E5F6 与长码 FREEBIE2026VIP，重复 AB12CD34，invite code: INV9988.",
  );
  assert.deepEqual(codes, ["AB12CD34", "GIFT_2026", "INV9988", "A1B2-C3D4-E5F6", "FREEBIE2026VIP"]);

  // 停用詞、URL 類前綴、純數字、無字母分段碼與過短碼一律過濾
  const filtered = extractCodes(
    "code: FREE code: STEAM code: GIVEAWAY code: https1234 code: linuxdo888 code: 12345678 code: ABC",
    "1234-5678-9012 987654321098 PASSWORD12345678901234567890123456789012345",
  );
  assert.deepEqual(filtered, []);

  // 預設上限 6 與自訂上限截斷
  const manyText = [
    "code: CODE0001",
    "code: CODE0002",
    "code: CODE0003",
    "code: CODE0004",
    "code: CODE0005",
    "code: CODE0006",
    "code: CODE0007",
    "code: CODE0008",
  ].join(" ");
  assert.equal(extractCodes(manyText, null).length, 6);
  assert.deepEqual(extractCodes(manyText, undefined, 2), ["CODE0001", "CODE0002"]);

  // URGENT 重新匯出維持正則契約
  assert.ok(URGENT instanceof RegExp);
});
