import assert from "node:assert/strict";
import { after, test } from "node:test";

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

const { migrate, get, closeDb } = await import("../src/server/db.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { enrichItem } = await import("../src/server/enrich/index.ts");
const { REVOKED_FREE, contentSignals } = await import("../src/server/enrich/evidence.ts");

migrate();
ensureSources();

after(() => {
  closeDb();
});

/**
 * 「免费档缩水」这类反向变化：主体写在前面（免费档/额度），动词在后面（不再含/缩水）。
 * 旧词表的动词只有「不再提供/取消/下线」，名词表没有「档」，于是这类通告漏检，
 * 被当成「完全免费」加成 15 分并归到 freebie。
 */
test("免费档不再含某项：识别为免费被收回", () => {
  const title = "额度变化 · Zed：Personal 免费档不再含 2,000 次编辑预测";
  assert.equal(REVOKED_FREE.test(title), true, "「免费档不再含」应判为收回");
  assert.equal(contentSignals(title).claim, false, "缩水通告不构成可领证据");
});

test("免费额度缩水/减少/收紧：识别为免费被收回", () => {
  for (const title of [
    "某站免费额度缩水为每月 10 次",
    "免费额度减少到每月 1,000 次",
    "免费层配额收紧，超出部分按量计费",
  ]) {
    assert.equal(REVOKED_FREE.test(title), true, `未识别：${title}`);
  }
});

test("回归：原有撤销说法不受影响", () => {
  for (const title of [
    "已取消免费额度，套餐恢复原价 ￥99/月",
    "免费额度不再提供",
    "停用免费层",
    "free tier has been removed",
  ]) {
    assert.equal(REVOKED_FREE.test(title), true, `回归失败：${title}`);
  }
});

test("误伤检查：额度没变、或福利增加时不算收回", () => {
  for (const title of [
    "额度变化 · Kiro：Kiro Free 每月 50 credits 规则未变",
    "Google Gemini：限速文档新增 gemini-4-live，免费层提供 TPM 额度",
    "免费领取 30 天会员",
    "免费额度提升到每月 50,000 次",
  ]) {
    assert.equal(REVOKED_FREE.test(title), false, `误判为收回：${title}`);
  }
});

test("缩水通告在规则侧不会落进 freebie", () => {
  const e = enrichItem(
    {
      externalId: "changelog-2026-12-06-zed",
      url: "https://github.com/rockbenben/free-llm-intel#82-zed",
      title: "额度变化 · Zed：Personal 免费档不再含 2,000 次编辑预测",
      urlKeySuffix: "changelog-2026-12-06-zed",
    },
    "rss-llm-intel",
    { kindHint: "info", categoryHint: "ai" },
  )!;
  assert.notEqual(e.kind, "freebie", "缩水通告仍被判成福利");
});

test("rss-llm-intel 的默认 kindHint 是 info", () => {
  const row = get<{ config: string }>("SELECT config FROM sources WHERE id = ?", "rss-llm-intel");
  assert.ok(row, "rss-llm-intel 未注册");
  const cfg = JSON.parse(row.config) as { kindHint?: string };
  assert.equal(cfg.kindHint, "info", "变更流默认应是资讯，真福利交给 AI 判定升级");
});
