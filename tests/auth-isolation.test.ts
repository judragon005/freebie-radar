import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Hono } from "hono";

// 啟動純本機回環 OAuth 模擬伺服器（零外部網路呼叫）
type MockOAuthState = {
  linuxdoTokenError?: string;
  linuxdoProfile: Record<string, unknown>;
  githubTokenError?: string;
  githubProfile: Record<string, unknown>;
};

const mockOAuth: MockOAuthState = {
  linuxdoProfile: {
    id: 50001,
    username: "ld_alice",
    name: "LD Alice",
    avatar_template: "/user_avatar/linux.do/ld_alice/{size}.png",
    trust_level: 2,
    active: true,
    silenced: false,
  },
  githubProfile: {
    id: 50001,
    login: "gh_alice",
    name: "GH Alice",
    avatar_url: "https://avatars.example/gh_alice.png",
  },
};

const oauthServer = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  res.setHeader("content-type", "application/json; charset=utf-8");

  if (url.pathname === "/linuxdo/token") {
    if (mockOAuth.linuxdoTokenError) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: mockOAuth.linuxdoTokenError }));
      return;
    }
    res.end(JSON.stringify({ access_token: "ld-access-token" }));
    return;
  }
  if (url.pathname === "/linuxdo/user") {
    res.end(JSON.stringify(mockOAuth.linuxdoProfile));
    return;
  }
  if (url.pathname === "/github/token") {
    if (mockOAuth.githubTokenError) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error_description: mockOAuth.githubTokenError }));
      return;
    }
    res.end(JSON.stringify({ access_token: "gh-access-token" }));
    return;
  }
  if (url.pathname === "/github/user") {
    res.end(JSON.stringify(mockOAuth.githubProfile));
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: "not_found" }));
});

await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
const oauthPort = (oauthServer.address() as AddressInfo).port;
const oauthBase = `http://127.0.0.1:${oauthPort}`;

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.ADMIN_TOKEN = "test-admin-ortho-token";
process.env.ADMIN_HOSTS = "localhost,127.0.0.1";
process.env.NODE_ENV = "development";
process.env.AUTH_DEV_MOCK = "true";
process.env.PUBLIC_BASE_URL = "http://localhost";
process.env.PRIVATE_EGRESS_HOSTS = "127.0.0.1";
process.env.HTTP_PROXY = "";
process.env.HTTPS_PROXY = "";
process.env.LINUXDO_PROXY = "";
process.env.GITHUB_PROXY = "";
process.env.LINUXDO_CLIENT_ID = "ld-client-id";
process.env.LINUXDO_CLIENT_SECRET = "ld-client-secret";
process.env.LINUXDO_AUTHORIZE_URL = `${oauthBase}/linuxdo/authorize`;
process.env.LINUXDO_TOKEN_URL = `${oauthBase}/linuxdo/token`;
process.env.LINUXDO_USER_URL = `${oauthBase}/linuxdo/user`;
process.env.GITHUB_CLIENT_ID = "gh-client-id";
process.env.GITHUB_CLIENT_SECRET = "gh-client-secret";
process.env.GITHUB_AUTHORIZE_URL = `${oauthBase}/github/authorize`;
process.env.GITHUB_TOKEN_URL = `${oauthBase}/github/token`;
process.env.GITHUB_USER_URL = `${oauthBase}/github/user`;

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const {
  createInviteCodes,
  findUserByLinuxdoId,
  saveAccessControl,
  setUserDisabled,
  countUsers,
} = await import("../src/server/access.ts");
const {
  SESSION_COOKIE,
  registerAuthRoutes,
  userByRssToken,
  sessionCount,
  purgeExpiredSessions,
  loadUserStates,
} = await import("../src/server/auth.ts");

const app = new Hono();

function extractCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const headers = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
  for (const h of headers) {
    const first = h.split(";")[0] ?? "";
    const idx = first.indexOf("=");
    if (idx > 0) out[first.slice(0, idx).trim()] = first.slice(idx + 1).trim();
  }
  return out;
}

function cookiePair(cookies: Record<string, string>, name: string): string {
  const val = cookies[name];
  assert.ok(val, `預期存在 Cookie ${name}`);
  return `${name}=${val}`;
}

before(() => {
  migrate();
  registerAuthRoutes(app);
  saveAccessControl({
    loginEnabled: true,
    suspendUserSessionsOnClose: false,
    registrationMode: "open",
    minTrustLevel: 1,
    maxUsers: 0,
  });
});

after(async () => {
  oauthServer.closeAllConnections?.();
  await new Promise<void>((resolve) => oauthServer.close(() => resolve()));
  closeDb();
});

test("工作階段生命週期：建立、解析、登出吊銷、停用帳號立即失效與過期清理", async () => {
  saveAccessControl({ loginEnabled: true, registrationMode: "open", maxUsers: 0 });

  const loginRes = await app.request("http://localhost/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "alice" }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = (await loginRes.json()) as { ok: boolean; user: { id: number; username: string } };
  assert.equal(loginBody.ok, true);
  assert.equal(loginBody.user.username, "alice_ld");

  const setCookieHeader = loginRes.headers.get("set-cookie") ?? "";
  assert.match(setCookieHeader, /HttpOnly/i);
  assert.match(setCookieHeader, /SameSite=Lax/i);
  const aliceCookies = extractCookies(loginRes);
  const aliceCookie = cookiePair(aliceCookies, SESSION_COOKIE);

  // 有效工作階段可解析出登入者
  const me1 = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: aliceCookie } })).json()) as {
    user: { id: number; username: string } | null;
    isAdmin: boolean;
  };
  assert.equal(me1.user?.id, loginBody.user.id);
  assert.equal(me1.isAdmin, false);
  assert.ok(sessionCount() >= 1);

  // 登出後立即吊銷，重放舊 Cookie 必回傳 user: null
  const logoutRes = await app.request("http://localhost/api/auth/logout", {
    method: "POST",
    headers: { cookie: aliceCookie },
  });
  assert.equal(logoutRes.status, 200);
  const meAfterLogout = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: aliceCookie } })).json()) as {
    user: unknown;
  };
  assert.equal(meAfterLogout.user, null);

  // 重新登入並停用帳號：工作階段立即失效
  const relogin = await app.request("http://localhost/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "alice" }),
  });
  const aliceCookie2 = cookiePair(extractCookies(relogin), SESSION_COOKIE);
  assert.equal(setUserDisabled(loginBody.user.id, true), true);
  const meDisabled = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: aliceCookie2 } })).json()) as {
    user: unknown;
  };
  assert.equal(meDisabled.user, null);
  assert.equal(setUserDisabled(loginBody.user.id, false), true);

  // 過期工作階段：查詢時自動失效並刪除，purgeExpiredSessions 僅清理過期項
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", "sid-expired-read", loginBody.user.id, past, now);
  run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", "sid-expired-purge", loginBody.user.id, past, now);
  run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", "sid-active-keep", loginBody.user.id, future, now);

  const meExpired = (await (await app.request("http://localhost/api/auth/me", {
    headers: { cookie: `${SESSION_COOKIE}=sid-expired-read` },
  })).json()) as { user: unknown };
  assert.equal(meExpired.user, null);
  assert.equal(get("SELECT id FROM sessions WHERE id = ?", "sid-expired-read"), undefined);

  const purged = purgeExpiredSessions();
  assert.equal(purged, 1);
  assert.equal(get("SELECT id FROM sessions WHERE id = ?", "sid-expired-purge"), undefined);
  assert.ok(get("SELECT id FROM sessions WHERE id = ?", "sid-active-keep"));
  assert.equal(sessionCount(), 1);
});

test("ADMIN_TOKEN 與 OAuth 使用者工作階段嚴格正交隔離，且受 ADMIN_HOSTS 與維護模式約束", async () => {
  saveAccessControl({ loginEnabled: true, suspendUserSessionsOnClose: false, registrationMode: "open", maxUsers: 0 });

  const loginRes = await app.request("http://localhost/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "bob" }),
  });
  assert.equal(loginRes.status, 200);
  const bobCookie = cookiePair(extractCookies(loginRes), SESSION_COOKIE);
  const validAdmin = { authorization: "Bearer test-admin-ortho-token" };
  const wrongAdmin = { authorization: "Bearer wrong-token" };

  // 1) 僅 OAuth Cookie：user 有值、isAdmin 必為 false
  const onlyUser = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: bobCookie } })).json()) as {
    user: { username: string } | null;
    isAdmin: boolean;
  };
  assert.equal(onlyUser.user?.username, "bob_ld");
  assert.equal(onlyUser.isAdmin, false);

  // 2) 僅 ADMIN_TOKEN：isAdmin 為 true、user 必為 null
  const onlyAdmin = (await (await app.request("http://localhost/api/auth/me", { headers: validAdmin })).json()) as {
    user: unknown;
    isAdmin: boolean;
  };
  assert.equal(onlyAdmin.user, null);
  assert.equal(onlyAdmin.isAdmin, true);

  // 2b) 雙向正交驗證：僅攜帶合法 ADMIN_TOKEN（無 OAuth Cookie）存取個人介面必回傳 401
  const adminOnPersonal = await app.request("http://localhost/api/me/rss-token/reset", {
    method: "POST",
    headers: validAdmin,
  });
  assert.equal(adminOnPersonal.status, 401);

  // 3) 兩者同時攜帶：各自獨立生效
  const both = (await (await app.request("http://localhost/api/auth/me", {
    headers: { cookie: bobCookie, ...validAdmin },
  })).json()) as { user: { username: string } | null; isAdmin: boolean };
  assert.equal(both.user?.username, "bob_ld");
  assert.equal(both.isAdmin, true);

  // 4) 錯誤 ADMIN_TOKEN：即使有合法 OAuth Cookie 也絕不提權
  const badAdmin = (await (await app.request("http://localhost/api/auth/me", {
    headers: { cookie: bobCookie, ...wrongAdmin },
  })).json()) as { user: { username: string } | null; isAdmin: boolean };
  assert.equal(badAdmin.user?.username, "bob_ld");
  assert.equal(badAdmin.isAdmin, false);

  // 5) 非允許管理 Host：即使攜帶正確 ADMIN_TOKEN 也不授與 isAdmin
  const disallowedHost = (await (await app.request("http://public.example/api/auth/me", {
    headers: validAdmin,
  })).json()) as { isAdmin: boolean };
  assert.equal(disallowedHost.isAdmin, false);

  // 6) bootstrap 回傳正確站點與正交權限狀態
  const boot = (await (await app.request("http://localhost/api/site/bootstrap", {
    headers: { cookie: bobCookie },
  })).json()) as {
    siteMode: string;
    isAdmin: boolean;
    adminConfigured: boolean;
    adminLocked: boolean;
    oauthConfigured: boolean;
    githubConfigured: boolean;
    user: { username: string } | null;
  };
  assert.equal(boot.siteMode, "public");
  assert.equal(boot.isAdmin, false);
  assert.equal(boot.adminConfigured, true);
  assert.equal(boot.adminLocked, false);
  assert.equal(boot.oauthConfigured, true);
  assert.equal(boot.githubConfigured, true);
  assert.equal(boot.user?.username, "bob_ld");

  // 7) 維護模式（關閉登入 + suspendUserSessionsOnClose）：個人寫介面回傳 403
  saveAccessControl({ loginEnabled: false, suspendUserSessionsOnClose: true });
  const suspended = await app.request("http://localhost/api/me/rss-token/reset", {
    method: "POST",
    headers: { cookie: bobCookie },
  });
  assert.equal(suspended.status, 403);
  saveAccessControl({ loginEnabled: true, suspendUserSessionsOnClose: false });
});

test("LINUX DO OAuth2：防 CSRF State 校驗拒絕偽造，本機模擬交換與准入閘門全路徑", async () => {
  saveAccessControl({ loginEnabled: true, registrationMode: "open", minTrustLevel: 2, maxUsers: 0 });

  async function startLinuxdoLogin(invite?: string): Promise<{ state: string; stateCookie: string }> {
    const q = invite ? `?invite=${encodeURIComponent(invite)}` : "";
    const res = await app.request(`http://localhost/api/auth/linuxdo/login${q}`);
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assert.equal(loc.origin + loc.pathname, `${oauthBase}/linuxdo/authorize`);
    const state = loc.searchParams.get("state")!;
    assert.ok(state.length >= 16);
    const stateCookie = cookiePair(extractCookies(res), "radar_oauth_state");
    return { state, stateCookie };
  }

  // 缺少 code -> login-failed
  const { state, stateCookie } = await startLinuxdoLogin();
  const noCode = await app.request(`http://localhost/api/auth/linuxdo/callback?state=${state}`, {
    headers: { cookie: stateCookie },
  });
  assert.equal(noCode.headers.get("location"), "/#login-failed");

  // 缺少 state Cookie / 竄改 state / 不符 state -> login-state-mismatch
  const noCookie = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${state}`);
  assert.equal(noCookie.headers.get("location"), "/#login-state-mismatch");

  const mismatch = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=forged-state`, {
    headers: { cookie: stateCookie },
  });
  assert.equal(mismatch.headers.get("location"), "/#login-state-mismatch");

  const tamperedCookie = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${state}`, {
    headers: { cookie: "radar_oauth_state=forged.signature" },
  });
  assert.equal(tamperedCookie.headers.get("location"), "/#login-state-mismatch");

  // 帳號未啟用 / 禁言 / 信任等級不足
  mockOAuth.linuxdoProfile = { id: 50010, username: "inactive_u", trust_level: 3, active: false, silenced: false };
  const s1 = await startLinuxdoLogin();
  const rInactive = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s1.state}`, {
    headers: { cookie: s1.stateCookie },
  });
  assert.equal(rInactive.headers.get("location"), "/#login-inactive");

  mockOAuth.linuxdoProfile = { id: 50011, username: "silenced_u", trust_level: 3, active: true, silenced: true };
  const s2 = await startLinuxdoLogin();
  const rSilenced = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s2.state}`, {
    headers: { cookie: s2.stateCookie },
  });
  assert.equal(rSilenced.headers.get("location"), "/#login-silenced");

  mockOAuth.linuxdoProfile = { id: 50012, username: "low_tl", trust_level: 1, active: true, silenced: false };
  const s3 = await startLinuxdoLogin();
  const rTrust = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s3.state}`, {
    headers: { cookie: s3.stateCookie },
  });
  assert.equal(rTrust.headers.get("location"), "/#login-trust");

  // registrationMode = closed 擋新用戶
  saveAccessControl({ registrationMode: "closed" });
  mockOAuth.linuxdoProfile = { id: 50013, username: "closed_u", trust_level: 3, active: true, silenced: false };
  const s4 = await startLinuxdoLogin();
  const rClosed = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s4.state}`, {
    headers: { cookie: s4.stateCookie },
  });
  assert.equal(rClosed.headers.get("location"), "/#register-closed");

  // maxUsers 額滿擋新用戶
  saveAccessControl({ registrationMode: "open", maxUsers: countUsers() });
  const s5 = await startLinuxdoLogin();
  const rFull = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s5.state}`, {
    headers: { cookie: s5.stateCookie },
  });
  assert.equal(rFull.headers.get("location"), "/#quota-full");

  // 正常開放註冊：建號、頭像相對路徑補全、簽發工作階段
  saveAccessControl({ registrationMode: "open", maxUsers: 0 });
  mockOAuth.linuxdoProfile = {
    id: 50020,
    username: "ld_ok",
    name: "LD OK",
    avatar_template: "/user_avatar/linux.do/ld_ok/{size}.png",
    trust_level: 3,
    active: true,
    silenced: false,
  };
  const s6 = await startLinuxdoLogin();
  const rOk = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s6.state}`, {
    headers: { cookie: s6.stateCookie },
  });
  assert.equal(rOk.headers.get("location"), "/#home");
  const okCookie = cookiePair(extractCookies(rOk), SESSION_COOKIE);
  const okMe = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: okCookie } })).json()) as {
    user: { linuxdoId: number; username: string; avatarUrl: string | null } | null;
  };
  assert.equal(okMe.user?.linuxdoId, 50020);
  assert.equal(okMe.user?.avatarUrl, "https://linux.do/user_avatar/linux.do/ld_ok/120.png");

  // 已封禁老用戶重登 -> login-banned
  const existing = findUserByLinuxdoId(50020)!;
  setUserDisabled(existing.id, true);
  const s7 = await startLinuxdoLogin();
  const rBanned = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${s7.state}`, {
    headers: { cookie: s7.stateCookie },
  });
  assert.equal(rBanned.headers.get("location"), "/#login-banned");
  setUserDisabled(existing.id, false);
});

test("邀請制 OAuth 補碼與預填碼：失敗不殘留空帳號，合法碼核銷後建立工作階段", async () => {
  saveAccessControl({ loginEnabled: true, registrationMode: "invite", minTrustLevel: 0, maxUsers: 0 });
  const [inv1, inv2] = createInviteCodes({ count: 2, maxUses: 1 });
  assert.ok(inv1 && inv2);

  // 1) 未帶邀請碼 -> 導向 invite-required 並發放待補碼憑證，DB 尚未建號
  mockOAuth.linuxdoProfile = { id: 50030, username: "pending_u", trust_level: 2, active: true, silenced: false };
  const login1 = await app.request("http://localhost/api/auth/linuxdo/login");
  const state1 = new URL(login1.headers.get("location")!).searchParams.get("state")!;
  const stateCookie1 = cookiePair(extractCookies(login1), "radar_oauth_state");

  const cb1 = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${state1}`, {
    headers: { cookie: stateCookie1 },
  });
  assert.equal(cb1.headers.get("location"), "/#invite-required");
  assert.equal(findUserByLinuxdoId(50030), undefined);
  const pendingCookie = cookiePair(extractCookies(cb1), "radar_pending_reg");

  // 缺少待補碼憑證 -> 400 expired
  const noPending = await app.request("http://localhost/api/auth/redeem-invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: inv1.code }),
  });
  assert.equal(noPending.status, 400);
  assert.equal(((await noPending.json()) as { expired?: boolean }).expired, true);

  // 錯誤邀請碼 -> 400 且不殘留空用戶
  const badRedeem = await app.request("http://localhost/api/auth/redeem-invite", {
    method: "POST",
    headers: { cookie: pendingCookie, "content-type": "application/json" },
    body: JSON.stringify({ code: "INVALID-CODE" }),
  });
  assert.equal(badRedeem.status, 400);
  assert.equal(findUserByLinuxdoId(50030), undefined);

  // 正確邀請碼 -> 200 建號、核銷並發放工作階段
  const okRedeem = await app.request("http://localhost/api/auth/redeem-invite", {
    method: "POST",
    headers: { cookie: pendingCookie, "content-type": "application/json" },
    body: JSON.stringify({ code: inv1.code }),
  });
  assert.equal(okRedeem.status, 200);
  const redeemCookies = extractCookies(okRedeem);
  assert.ok(redeemCookies[SESSION_COOKIE]);
  assert.ok(findUserByLinuxdoId(50030));

  // 2) 預填無效邀請碼 -> invite-invalid 且不殘留空用戶
  mockOAuth.linuxdoProfile = { id: 50031, username: "prefill_u", trust_level: 2, active: true, silenced: false };
  const loginBad = await app.request("http://localhost/api/auth/linuxdo/login?invite=BAD-PREFILL");
  const stateBad = new URL(loginBad.headers.get("location")!).searchParams.get("state")!;
  const cbBad = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${stateBad}`, {
    headers: { cookie: cookiePair(extractCookies(loginBad), "radar_oauth_state") },
  });
  assert.equal(cbBad.headers.get("location"), "/#invite-invalid");
  assert.equal(findUserByLinuxdoId(50031), undefined);

  // 3) 預填有效邀請碼 -> 直接建號並導向 home
  const loginGood = await app.request(`http://localhost/api/auth/linuxdo/login?invite=${inv2.code}`);
  const stateGood = new URL(loginGood.headers.get("location")!).searchParams.get("state")!;
  const cbGood = await app.request(`http://localhost/api/auth/linuxdo/callback?code=c1&state=${stateGood}`, {
    headers: { cookie: cookiePair(extractCookies(loginGood), "radar_oauth_state") },
  });
  assert.equal(cbGood.headers.get("location"), "/#home");
  assert.ok(findUserByLinuxdoId(50031));
  assert.ok(extractCookies(cbGood)[SESSION_COOKIE]);
});

test("GitHub OAuth2：防 CSRF State 校驗與負數 ID 命名空間隔離", async () => {
  saveAccessControl({ loginEnabled: true, registrationMode: "open", maxUsers: 0 });
  mockOAuth.githubProfile = {
    id: 50020, // 與前述 LINUX DO 用戶 50020 同數值，驗證負數命名空間不碰撞
    login: "gh_same_num",
    name: "GH Same Num",
    avatar_url: "https://avatars.example/gh.png",
  };

  const loginRes = await app.request("http://localhost/api/auth/github/login");
  assert.equal(loginRes.status, 302);
  const loc = new URL(loginRes.headers.get("location")!);
  assert.equal(loc.origin + loc.pathname, `${oauthBase}/github/authorize`);
  const state = loc.searchParams.get("state")!;
  const stateCookie = cookiePair(extractCookies(loginRes), "radar_oauth_state");

  // State 不符 -> login-state-mismatch
  const badState = await app.request("http://localhost/api/auth/github/callback?code=ghcode&state=wrong", {
    headers: { cookie: stateCookie },
  });
  assert.equal(badState.headers.get("location"), "/#login-state-mismatch");

  // 合法回調 -> 建立負數 ID 用戶且與 LINUX DO 正數 ID 獨立
  const okRes = await app.request(`http://localhost/api/auth/github/callback?code=ghcode&state=${state}`, {
    headers: { cookie: stateCookie },
  });
  assert.equal(okRes.headers.get("location"), "/#home");
  const ghCookie = cookiePair(extractCookies(okRes), SESSION_COOKIE);
  const ghMe = (await (await app.request("http://localhost/api/auth/me", { headers: { cookie: ghCookie } })).json()) as {
    user: { linuxdoId: number; username: string } | null;
  };
  assert.equal(ghMe.user?.linuxdoId, -50020);
  assert.equal(ghMe.user?.username, "gh_same_num");
  assert.ok(findUserByLinuxdoId(50020));
  assert.ok(findUserByLinuxdoId(-50020));
});

test("個人 RSS Token 反查／重置與 Personal Scope 互動狀態跨帳號隔離", async () => {
  saveAccessControl({ loginEnabled: true, suspendUserSessionsOnClose: false, registrationMode: "open", maxUsers: 0 });

  // 未登入重置 RSS Token -> 401
  const guestReset = await app.request("http://localhost/api/me/rss-token/reset", { method: "POST" });
  assert.equal(guestReset.status, 401);

  const loginA = await app.request("http://localhost/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "alice" }),
  });
  const alice = ((await loginA.json()) as { user: { id: number; rssToken: string } }).user;
  const aliceCookie = cookiePair(extractCookies(loginA), SESSION_COOKIE);

  const loginB = await app.request("http://localhost/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset: "bob" }),
  });
  const bob = ((await loginB.json()) as { user: { id: number; rssToken: string } }).user;

  // RSS Token 反查與防短字串/不存在
  assert.equal(userByRssToken(alice.rssToken)?.id, alice.id);
  assert.equal(userByRssToken("short"), null);
  assert.equal(userByRssToken("non-existent-rss-token"), null);

  // 重置 RSS Token：舊 Token 立即失效，新 Token 可反查
  const resetRes = await app.request("http://localhost/api/me/rss-token/reset", {
    method: "POST",
    headers: { cookie: aliceCookie },
  });
  assert.equal(resetRes.status, 200);
  const newToken = ((await resetRes.json()) as { ok: boolean; rssToken: string }).rssToken;
  assert.notEqual(newToken, alice.rssToken);
  assert.equal(userByRssToken(alice.rssToken), null);
  assert.equal(userByRssToken(newToken)?.id, alice.id);

  // 停用帳號後其 RSS Token 亦立即失效
  setUserDisabled(alice.id, true);
  assert.equal(userByRssToken(newToken), null);
  setUserDisabled(alice.id, false);
  assert.equal(userByRssToken(newToken)?.id, alice.id);

  // Personal Scope 互動狀態批次載入與跨帳號隔離
  const now = new Date().toISOString();
  const itemIds: number[] = [];
  for (const idx of [1, 2]) {
    run(
      `INSERT INTO items (source_id, external_id, url, url_key, title, first_seen_at, last_seen_at)
       VALUES ('src-iso', ?, ?, ?, ?, ?, ?)`,
      `iso-${idx}`,
      `https://example.com/iso/${idx}`,
      `example.com/iso/${idx}`,
      `Iso Item ${idx}`,
      now,
      now,
    );
    itemIds.push(get<{ id: number }>("SELECT last_insert_rowid() AS id")!.id);
  }
  const [item1, item2] = itemIds as [number, number];

  // Alice 收藏 item1 + 隱藏 item2；Bob 僅已讀 item1
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 0, 1, NULL, ?)",
    alice.id,
    item1,
    now,
  );
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)",
    alice.id,
    item2,
    now,
    now,
  );
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 0, 0, ?, ?)",
    bob.id,
    item1,
    now,
    now,
  );

  const aliceStates = loadUserStates(alice.id, [item1, item2]);
  assert.deepEqual(aliceStates.get(item1), { hidden: false, starred: true, read: false });
  assert.deepEqual(aliceStates.get(item2), { hidden: true, starred: false, read: true });

  const bobStates = loadUserStates(bob.id, [item1, item2]);
  assert.deepEqual(bobStates.get(item1), { hidden: false, starred: false, read: true });
  assert.equal(bobStates.has(item2), false, "Alice 的隱藏/已讀狀態絕不可洩漏給 Bob");

  // 邊界輸入：空清單或無效 userId 回傳空 Map
  assert.equal(loadUserStates(alice.id, []).size, 0);
  assert.equal(loadUserStates(0, [item1]).size, 0);
});
