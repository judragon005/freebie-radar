import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.SESSION_SECRET = "";
process.env.TOKEN_ENCRYPTION_KEY = "";
process.env.LINUXDO_MIN_TRUST_LEVEL = "1";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const {
  encryptSecret,
  decryptSecret,
  resetCryptoCache,
  maskBotToken,
  randomToken,
  generateInviteCode,
  timingSafeEqualStr,
  signToken,
  verifySignedToken,
} = await import("../src/server/crypto.ts");
const {
  defaultAccessControl,
  getAccessControl,
  saveAccessControl,
  userQuota,
  admissionBlocked,
  getOnboarding,
  saveOnboarding,
  listInviteCodes,
  createInviteCodes,
  toggleInviteCode,
  deleteInviteCode,
  redeemInviteCode,
  findUserByLinuxdoId,
  listUsers,
  setUserDisabled,
  countUsers,
} = await import("../src/server/access.ts");

function seedUser(linuxdoId: number, username: string): number {
  const now = new Date().toISOString();
  const res = run(
    `INSERT INTO users (linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, created_at, last_login_at)
     VALUES (?, ?, ?, NULL, 2, 0, ?, ?, ?)`,
    linuxdoId,
    username,
    username,
    randomToken(24),
    now,
    now,
  );
  return Number(res.lastInsertRowid);
}

before(() => {
  migrate();
});

after(() => {
  closeDb();
});

/* ------------------------------------------------------------------ *
 * 1. crypto.ts: 主密鑰推導、AES-256-GCM、簽章權杖、遮罩與常數時間比對
 * ------------------------------------------------------------------ */

test("主密鑰自動生成並持久化至 settings，重置快取後可重讀且換密鑰即拒絕舊密文", () => {
  resetCryptoCache();
  assert.equal(get("SELECT value FROM settings WHERE key = ?", "internal_secret"), undefined);

  const cipher = encryptSecret("bot-secret-value");
  const persisted = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", "internal_secret");
  assert.ok(persisted?.value && persisted.value.length === 64, "應自動生成 32-byte hex internal_secret");

  // 清除記憶體快取後，應從 settings 讀回同一密鑰並成功解密
  resetCryptoCache();
  assert.equal(decryptSecret(cipher), "bot-secret-value");

  // 輪替 internal_secret 並清除快取後，舊密文必須解密失敗
  run("UPDATE settings SET value = ? WHERE key = ?", "0".repeat(64), "internal_secret");
  resetCryptoCache();
  assert.throws(() => decryptSecret(cipher));

  // 恢復原密鑰並重設快取
  run("UPDATE settings SET value = ? WHERE key = ?", persisted.value, "internal_secret");
  resetCryptoCache();
  assert.equal(decryptSecret(cipher), "bot-secret-value");
});

test("主密鑰優先順序：TOKEN_ENCRYPTION_KEY 優先於 SESSION_SECRET，且不寫入 internal_secret", () => {
  const script = `
    process.env.DATABASE_PATH = ":memory:";
    const db = await import("./src/server/db.ts");
    db.migrate();
    const crypto = await import("./src/server/crypto.ts");
    const enc = crypto.encryptSecret("hello");
    const row = db.get("SELECT value FROM settings WHERE key = ?", "internal_secret");
    console.log(JSON.stringify({ dec: crypto.decryptSecret(enc), hasInternal: Boolean(row), enc }));
    db.closeDb();
  `;
  const r1 = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, TOKEN_ENCRYPTION_KEY: "key-A", SESSION_SECRET: "session-B" },
    encoding: "utf8",
  });
  assert.equal(r1.status, 0, r1.stderr);
  const out1 = JSON.parse(r1.stdout.trim()) as { dec: string; hasInternal: boolean; enc: string };
  assert.equal(out1.dec, "hello");
  assert.equal(out1.hasInternal, false);

  // 若僅提供 SESSION_SECRET="session-B" 而無 TOKEN_ENCRYPTION_KEY，無法解開用 key-A 加密的密文
  const verifyScript = `
    process.env.DATABASE_PATH = ":memory:";
    const db = await import("./src/server/db.ts");
    db.migrate();
    const crypto = await import("./src/server/crypto.ts");
    let failed = false;
    try { crypto.decryptSecret(${JSON.stringify(out1.enc)}); } catch { failed = true; }
    console.log(JSON.stringify({ failed }));
    db.closeDb();
  `;
  const r2 = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", verifyScript], {
    cwd: process.cwd(),
    env: { ...process.env, TOKEN_ENCRYPTION_KEY: "", SESSION_SECRET: "session-B" },
    encoding: "utf8",
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal((JSON.parse(r2.stdout.trim()) as { failed: boolean }).failed, true);
});

test("AES-256-GCM 加解密往返、隨機 IV 與格式/竄改密文拒絕", () => {
  for (const plain of ["", "123456:ABC-DEF", "繁體中文與Emoji🚀", "x".repeat(4096)]) {
    const enc = encryptSecret(plain);
    const parts = enc.split(".");
    assert.equal(parts.length, 4);
    assert.equal(parts[0], "v1");
    assert.equal(decryptSecret(enc), plain);
  }

  // 相同明文兩次加密必產生不同 IV 與密文
  const a = encryptSecret("same-secret");
  const b = encryptSecret("same-secret");
  assert.notEqual(a, b);

  // 錯誤格式或版本前綴
  for (const bad of ["", "v1.onlytwo", "v2.aa.bb.cc", "plain-text"]) {
    assert.throws(() => decryptSecret(bad), /密文格式不支持/);
  }

  // 竄改 IV、AuthTag 或密文區段皆必須拋錯（透過位元組翻轉避免只改到 base64url 填充位）
  const [prefix, iv, tag, data] = a.split(".") as [string, string, string, string];
  const tamperB64 = (s: string) => {
    const buf = Buffer.from(s, "base64url");
    buf[0] = (buf[0] ?? 0) ^ 0x01;
    return buf.toString("base64url");
  };
  assert.throws(() => decryptSecret([prefix, tamperB64(iv), tag, data].join(".")));
  assert.throws(() => decryptSecret([prefix, iv, tamperB64(tag), data].join(".")));
  assert.throws(() => decryptSecret([prefix, iv, tag, tamperB64(data)].join(".")));
});

test("簽章權杖：合法解碼、竄改拒絕、格式錯誤與過期拒絕", () => {
  const token = signToken({ state: "abc123", invite: "FR-1234-5678" }, 300);
  const decoded = verifySignedToken<{ state: string; invite: string; exp: number }>(token);
  assert.ok(decoded);
  assert.equal(decoded.state, "abc123");
  assert.equal(decoded.invite, "FR-1234-5678");
  assert.ok(decoded.exp > Date.now());

  const [payloadB64, sig] = token.split(".") as [string, string];
  const tamperB64 = (s: string) => {
    const buf = Buffer.from(s, "base64url");
    buf[0] = (buf[0] ?? 0) ^ 0x01;
    return buf.toString("base64url");
  };

  // 竄改 payload 或簽章
  assert.equal(verifySignedToken(`${tamperB64(payloadB64)}.${sig}`), null);
  assert.equal(verifySignedToken(`${payloadB64}.${tamperB64(sig)}`), null);

  // 畸形權杖
  for (const malformed of ["", "no-dot", ".leadingdot", "bad.sig.extra"]) {
    assert.equal(verifySignedToken(malformed), null);
  }

  // 負 TTL 立即過期（零固定等待）
  const expired = signToken({ state: "old" }, -1);
  assert.equal(verifySignedToken(expired), null);
});

test("權杖遮罩、隨機權杖、邀請碼字元集與常數時間字串比對", () => {
  assert.equal(maskBotToken(""), "");
  assert.equal(maskBotToken("   "), "");
  assert.equal(maskBotToken("1234567890"), "12***");
  assert.equal(maskBotToken("123456789:ABCDEFGH_123456789xyz"), "12345678***9xyz");

  const t1 = randomToken(24);
  const t2 = randomToken(24);
  assert.notEqual(t1, t2);
  assert.match(t1, /^[A-Za-z0-9_-]{32}$/);

  for (let i = 0; i < 40; i += 1) {
    const code = generateInviteCode();
    assert.match(code, /^FR-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
    assert.doesNotMatch(code.slice(3), /[0O1I]/);
  }
  assert.match(generateInviteCode("VIP"), /^VIP-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);

  assert.equal(timingSafeEqualStr("secret-token", "secret-token"), true);
  assert.equal(timingSafeEqualStr("secret-token", "secret-tokeN"), false);
  assert.equal(timingSafeEqualStr("short", "much-longer-string"), false);
  assert.equal(timingSafeEqualStr("", ""), false);
  assert.equal(timingSafeEqualStr("nonempty", ""), false);
});

/* ------------------------------------------------------------------ *
 * 2. access.ts: 註冊准入、名額、新手引導、邀請碼生命週期與使用者管理
 * ------------------------------------------------------------------ */

test("訪問控制配置：預設值、局部更新、數值夾限與損壞 JSON 回退", () => {
  const def = defaultAccessControl();
  assert.equal(def.loginEnabled, true);
  assert.equal(def.registrationMode, "invite");
  assert.equal(def.minTrustLevel, 1);
  assert.equal(def.maxUsers, 0);
  assert.deepEqual(getAccessControl(), def);

  const saved = saveAccessControl({
    registrationMode: "open",
    suspendUserSessionsOnClose: true,
    minTrustLevel: 99,
    maxUsers: -5,
  });
  assert.equal(saved.registrationMode, "open");
  assert.equal(saved.suspendUserSessionsOnClose, true);
  assert.equal(saved.minTrustLevel, 4);
  assert.equal(saved.maxUsers, 0);

  // 非法 registrationMode 不覆蓋原值
  const kept = saveAccessControl({ registrationMode: "invalid" as unknown as "open", maxUsers: 200000 });
  assert.equal(kept.registrationMode, "open");
  assert.equal(kept.maxUsers, 100000);

  // 切換至 closed
  assert.equal(saveAccessControl({ registrationMode: "closed" }).registrationMode, "closed");

  // settings 表中 JSON 損壞時安全回退預設值
  run("UPDATE settings SET value = ? WHERE key = ?", "{broken-json", "access_control");
  assert.deepEqual(getAccessControl(), def);
});

test("新手引導配置：預設值、更新不跳版與 bumpVersion 遞增版本", () => {
  const init = getOnboarding();
  assert.equal(init.enabled, true);
  assert.equal(init.version, 1);

  const updated = saveOnboarding({ title: "  新站點公告  ", content: "內容 A", showGuideCards: false });
  assert.equal(updated.title, "新站點公告");
  assert.equal(updated.content, "內容 A");
  assert.equal(updated.showGuideCards, false);
  assert.equal(updated.version, 1);

  const bumped = saveOnboarding({ bumpVersion: true });
  assert.equal(bumped.version, 2);
  assert.equal(bumped.title, "新站點公告");

  // 空白標題維持既有標題
  const blankTitle = saveOnboarding({ title: "   ", bumpVersion: true });
  assert.equal(blankTitle.title, "新站點公告");
  assert.equal(blankTitle.version, 3);
});

test("邀請碼完整生命週期與防濫用：建立、停用/啟用、過期、單次/多次額滿、重複核銷與刪除", () => {
  const u1 = seedUser(10001, "alice_inv");
  const u2 = seedUser(10002, "bob_inv");
  const u3 = seedUser(10003, "carol_inv");

  // 批次建立與自訂碼正規化/去重/非法字元跳過
  const custom = createInviteCodes({ count: 1, maxUses: 1, customCode: "  vip-one  ", note: "單次測試" });
  assert.equal(custom.length, 1);
  assert.equal(custom[0]!.code, "VIP-ONE");
  assert.equal(createInviteCodes({ count: 1, maxUses: 1, customCode: "VIP-ONE" }).length, 0);
  assert.equal(createInviteCodes({ count: 1, maxUses: 1, customCode: "bad code!" }).length, 0);

  const batch = createInviteCodes({ count: 3, maxUses: 2, expiresDays: 7, note: "批次" });
  assert.equal(batch.length, 3);
  assert.ok(batch.every((c) => c.max_uses === 2 && Boolean(c.expires_at)));

  // 空碼與不存在的碼
  assert.deepEqual(redeemInviteCode("   ", u1), { ok: false, error: "请输入邀请码" });
  assert.deepEqual(redeemInviteCode("NO-SUCH-CODE", u1), { ok: false, error: "邀请码不存在" });

  // 單次碼核銷成功，第二次核銷額滿被拒
  const rSingle1 = redeemInviteCode("vip-one", u1);
  assert.deepEqual(rSingle1, { ok: true, inviteId: custom[0]!.id, maxUses: 1, usedCount: 1 });
  const rSingle2 = redeemInviteCode("VIP-ONE", u2);
  assert.deepEqual(rSingle2, { ok: false, error: "该邀请码已用完" });

  // 停用與重新啟用
  const multi = batch[0]!;
  assert.equal(toggleInviteCode(multi.id, true), true);
  assert.deepEqual(redeemInviteCode(multi.code, u1), { ok: false, error: "该邀请码已被停用" });
  assert.equal(toggleInviteCode(multi.id, false), true);

  // 多次碼：u1 與 u2 核銷成功，u3 額滿被拒
  const rMulti1 = redeemInviteCode(multi.code, u1);
  assert.equal(rMulti1.ok, true);
  if (rMulti1.ok) assert.equal(rMulti1.usedCount, 1);
  const rMulti2 = redeemInviteCode(multi.code, u2);
  assert.equal(rMulti2.ok, true);
  if (rMulti2.ok) assert.equal(rMulti2.usedCount, 2);
  assert.deepEqual(redeemInviteCode(multi.code, u3), { ok: false, error: "该邀请码已用完" });

  // 同使用者重複核銷同一多次碼（確認不會因主鍵衝突崩潰，且受額度限制）
  const dupCode = batch[1]!;
  assert.equal(redeemInviteCode(dupCode.code, u1).ok, true);
  assert.equal(redeemInviteCode(dupCode.code, u1).ok, true);
  assert.deepEqual(redeemInviteCode(dupCode.code, u1), { ok: false, error: "该邀请码已用完" });

  // 已過期邀請碼被拒
  const expiredCode = batch[2]!;
  run("UPDATE invite_codes SET expires_at = ? WHERE id = ?", new Date(Date.now() - 60_000).toISOString(), expiredCode.id);
  assert.deepEqual(redeemInviteCode(expiredCode.code, u3), { ok: false, error: "该邀请码已过期" });

  // 列表包含核銷紀錄
  const listed = listInviteCodes();
  assert.ok(listed.codes.length >= 4);
  assert.ok(listed.redemptions.some((r) => r.code === "VIP-ONE" && r.username === "alice_inv"));
  assert.ok(listed.redemptions.some((r) => r.code === multi.code && r.username === "bob_inv"));

  // 刪除邀請碼
  assert.equal(deleteInviteCode(expiredCode.id), true);
  assert.equal(deleteInviteCode(999999), false);
  assert.deepEqual(redeemInviteCode(expiredCode.code, u3), { ok: false, error: "邀请码不存在" });
});

test("使用者配額上限、外部識別碼反查、列表統計與停用即時清工作階段", () => {
  const totalBefore = countUsers();
  const uid = seedUser(20001, "quota_user");
  const totalAfter = countUsers();
  assert.equal(totalAfter, totalBefore + 1);

  // 配額判定：maxUsers=0 不限；maxUsers > used 放行；maxUsers <= used 攔截
  saveAccessControl({ maxUsers: 0 });
  assert.equal(userQuota().full, false);
  assert.equal(admissionBlocked(), null);

  saveAccessControl({ maxUsers: totalAfter + 1 });
  assert.deepEqual(userQuota(), { used: totalAfter, max: totalAfter + 1, full: false });
  assert.equal(admissionBlocked(), null);

  saveAccessControl({ maxUsers: totalAfter });
  assert.deepEqual(userQuota(), { used: totalAfter, max: totalAfter, full: true });
  const reason = admissionBlocked();
  assert.ok(reason && reason.includes(`${totalAfter}/${totalAfter}`));

  // 外部識別碼反查
  const found = findUserByLinuxdoId(20001);
  assert.ok(found);
  assert.equal(found.id, uid);
  assert.equal(found.username, "quota_user");
  assert.equal(findUserByLinuxdoId(99999999), undefined);

  // 插入工作階段與互動狀態，驗證 listUsers 統計與 setUserDisabled 同步清除工作階段
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", "sess-disable-test", uid, future, now);
  run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, first_seen_at, last_seen_at)
     VALUES ('src-acc', 'acc-1', 'https://example.com/acc-1', 'example.com/acc-1', 'Acc Item', ?, ?)`,
    now,
    now,
  );
  const itemId = get<{ id: number }>("SELECT last_insert_rowid() AS id")!.id;
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, updated_at) VALUES (?, ?, 1, 1, ?)",
    uid,
    itemId,
    now,
  );

  const row = listUsers().find((u) => u.id === uid);
  assert.ok(row);
  assert.equal(row.hidden, 1);
  assert.equal(row.starred, 1);
  assert.equal(row.disabled, 0);

  assert.equal(setUserDisabled(uid, true), true);
  assert.equal(findUserByLinuxdoId(20001)?.disabled, 1);
  assert.equal(get("SELECT id FROM sessions WHERE user_id = ?", uid), undefined, "停用帳號應立即刪除所有工作階段");

  assert.equal(setUserDisabled(uid, false), true);
  assert.equal(findUserByLinuxdoId(20001)?.disabled, 0);
  assert.equal(setUserDisabled(99999999, true), false);
});
