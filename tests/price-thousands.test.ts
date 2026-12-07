import assert from "node:assert/strict";
import { after, test } from "node:test";

// 与其它测试保持一致：必须在 import db 之前隔离数据库
process.env.DATABASE_PATH = ":memory:";

const { closeDb, migrate } = await import("../src/server/db.ts");
const { extractPrice } = await import("../src/server/enrich/pricing.ts");

migrate();

after(() => {
  closeDb();
});

const USD_TO_CNY = 7.2;

/** 期望值统一换算成人民币，便于断言 */
const usd = (n: number) => Math.round(n * USD_TO_CNY * 100) / 100;

test("千分位美元价：$1,299 不能被截成 $1", () => {
  // 修复前：/\$\s*(\d+(?:\.\d+)?)/ 只吃到 "1"，下游取最小值 → ¥7.2
  const p = extractPrice("Dell XPS 13 Laptop $1,299 + free shipping", "");
  assert.equal(p.price, usd(1299), `期望 ${usd(1299)}，实际 ${p.price}`);
});

test("千分位美元价：多位数连续千分位（$12,345）", () => {
  const p = extractPrice("MacBook Pro $12,345", "");
  assert.equal(p.price, usd(12345));
});

test("千分位人民币价：¥1,299 不能被截成 ¥1", () => {
  const p = extractPrice("限时特价 ¥1,299 入手", "");
  assert.equal(p.price, 1299);
});

test("真实标题：度假套餐 From $2,978 解析为 2978 美元而不是 2 美元", () => {
  const p = extractPrice("9-Night Greece Flight and Hotel Vacation for From $2,978 for 2", "");
  assert.equal(p.price, usd(2978), `期望 ${usd(2978)}，实际 ${p.price}`);
});

test("不带千分位的价格不受影响（回归）", () => {
  assert.equal(extractPrice("Baleine Storage Bag for $23 + free shipping", "").price, usd(23));
  assert.equal(extractPrice("Some Game $9.99", "").price, usd(9.99));
  assert.equal(extractPrice("Tomb Raider $4.99", "").price, usd(4.99));
  assert.equal(extractPrice("新人领 ¥3.5 体验额", "").price, 3.5);
});

test("千分位不会把「省了 1,299 元」当成售价", () => {
  // NEGATIVE 里有「省」，应当被排除；这里没有其它价格 → null
  const p = extractPrice("这个套餐省了 1,299 元，非常划算", "");
  assert.equal(p.price, null);
});

test("超过上限的异常数字被忽略", () => {
  // > 1,000,000 直接跳过（防止把订单号/年份当价格）
  const p = extractPrice("订单号 $9,999,999", "");
  assert.ok(p.price === null || p.price <= 1_000_000);
});
