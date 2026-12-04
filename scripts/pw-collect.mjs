// 用 Playwright 操作本机持久化 Chrome profile（Cookie 100% 留在本机磁盘，绝不上传服务端），
// 采集知乎 / 小红书 / 小黑盒公开帖子并回传 freebie-radar。
//
// 用法：
//   node scripts/pw-collect.mjs serve            # 启动本机回环助手 (http://127.0.0.1:18789)，平时无常驻浏览器
//   node scripts/pw-collect.mjs                  # 一次性跑全部三站后立即退出释放内存
//   node scripts/pw-collect.mjs xhs              # 仅跑小红书

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.NODE_TEST_CONTEXT) {
  try { process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url))); } catch { /* 没有 .env 时忽略 */ }
}

const PROFILE_DIR = process.env.PROFILE_DIR || join(homedir(), "AppData", "Local", "freebie-radar-chrome");
const DEFAULT_SERVER = (process.env.SERVER_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");
const DEFAULT_TOKEN = (process.env.INGEST_TOKEN || "").trim();
const CDP_URL = (process.env.CDP_URL || "").trim();
const MAX_KEYWORDS = Math.min(Math.max(Number(process.env.MAX_KEYWORDS || 10), 2), 20);
const HELPER_HOST = process.env.HELPER_HOST || "127.0.0.1";
const HELPER_PORT = Number(process.env.HELPER_PORT || 18789);
const COLLECT_INTERVAL_MIN = Math.max(Number(process.env.COLLECT_INTERVAL_MIN || 0), 0);

const BASE_KEYWORDS = {
  zhihu: ["免费领取", "免费额度", "白嫖", "免费积分", "白嫖算力", "开发者福利"],
  xhs: ["免费领取", "白嫖", "免费会员", "白嫖额度", "免费积分", "免费算力", "开发者福利"],
  xiaoheihe: ["免费领取", "Epic 喜加一"],
};
const SOURCE_IDS = { zhihu: "zhihu-search", xhs: "xhs-search", xiaoheihe: "xiaoheihe-search" };
const LOGIN_URLS = {
  zhihu: "https://www.zhihu.com/signin",
  xhs: "https://www.xiaohongshu.com/explore",
  xiaoheihe: "https://www.xiaoheihe.cn/app/bbs/home",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadKeywords(server, token) {
  let extra = [];
  if (process.env.EXTRA_KEYWORDS) {
    extra.push(...process.env.EXTRA_KEYWORDS.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean));
  }
  if (token) {
    try {
      const res = await fetch(server + "/api/ingest/keywords", {
        headers: { authorization: "Bearer " + token },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.keywords)) extra.push(...data.keywords.map((k) => String(k).trim()).filter(Boolean));
      }
    } catch { /* 拉取订阅词失败时退回内置词表 */ }
  }
  const uniq = (list) => [...new Set(list)].slice(0, MAX_KEYWORDS);
  return {
    zhihu: uniq([...BASE_KEYWORDS.zhihu, ...extra]),
    xhs: uniq([...BASE_KEYWORDS.xhs, ...extra]),
    xiaoheihe: uniq(BASE_KEYWORDS.xiaoheihe),
  };
}

async function reportFailure(server, token, sourceId, reason, status = "degraded") {
  console.log("[" + sourceId + "] 上报 " + status + ":", reason);
  if (!token) return { sourceId, reported: status, skipped: "no-token" };
  try {
    const res = await fetch(server + "/api/ingest/failed", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ sourceId, reason, status }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.text();
    return { sourceId, reported: status, status: res.status, body: body.slice(0, 120) };
  } catch (err) {
    return { sourceId, reported: status, error: String(err).slice(0, 120) };
  }
}

async function push(server, token, sourceId, items) {
  if (!items.length) {
    return reportFailure(server, token, sourceId, "本轮未抓到任何条目：登录态可能失效，或页面结构变化", "degraded");
  }
  if (!token) {
    console.log("[" + sourceId + "] 缺少 INGEST_TOKEN，跳过回传（抓到 " + items.length + " 条）");
    return { sourceId, fetched: items.length, skipped: "no-token" };
  }
  const payload = JSON.stringify({ sourceId, items });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(server + "/api/ingest", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: payload,
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.text();
      console.log("[" + sourceId + "] 回传", res.status, body.slice(0, 140));
      return { sourceId, status: res.status, body: body.slice(0, 140) };
    } catch (err) {
      const cause = err && err.cause ? (err.cause.code || err.cause.message || "") : "";
      const msg = (err && err.message) || String(err);
      console.log("[" + sourceId + "] 回传第 " + attempt + " 次失败:", msg, cause);
      if (attempt === 3) return { sourceId, error: msg + " " + cause };
      await sleep(3000 * attempt);
    }
  }
}

async function collectZhihu(page, keywords, server, token) {
  const seen = new Map();
  for (const kw of keywords.zhihu) {
    await page.goto("https://www.zhihu.com/search?type=content&q=" + encodeURIComponent(kw), { waitUntil: "domcontentloaded" });
    await sleep(3500);
    const items = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll(".SearchResult-Card, .List-item"));
      return cards.map((c) => {
        const a = c.querySelector("h2 a, .ContentItem-title a");
        const t = c.querySelector(".RichText");
        return {
          title: ((a && a.textContent) || "").trim(),
          url: (a && a.href) || "",
          summary: ((t && t.textContent) || "").trim().slice(0, 300),
        };
      }).filter((x) => x.title && x.url);
    });
    console.log("[zhihu]", kw, "->", items.length);
    for (const it of items) if (!seen.has(it.url)) seen.set(it.url, it);
  }
  return push(server, token, "zhihu-search", [...seen.values()].map((x) => ({
    externalId: x.url, url: x.url, title: x.title, summary: x.summary,
    author: null, publishedAt: null, tags: ["zhihu", "playwright"], raw: { site: "zhihu" },
  })));
}

async function collectXhs(page, keywords, server, token) {
  const seen = new Map();
  for (const kw of keywords.xhs) {
    await page.goto("https://www.xiaohongshu.com/search_result?keyword=" + encodeURIComponent(kw) + "&source=web_search_result_notes", { waitUntil: "domcontentloaded" });
    await sleep(3500);
    await page.locator("text=最新").first().click({ timeout: 2000 }).catch(() => {});
    await sleep(1500);
    for (let i = 0; i < 3; i += 1) {
      await page.mouse.wheel(0, 1800);
      await sleep(1200);
    }
    const state = await page.evaluate(() => ({
      needLogin: /登录后查看搜索结果/.test(document.body.innerText || ""),
      items: Array.from(document.querySelectorAll("section.note-item")).map((c) => {
        const a = c.querySelector('a.cover, a[href*="/explore/"], a[href*="/search_result/"]');
        const t = c.querySelector(".title span, .footer .title, .title");
        const au = c.querySelector(".author .name, .name");
        return {
          title: ((t && t.textContent) || "").trim(),
          url: (a && a.href) || "",
          author: ((au && au.textContent) || "").trim(),
        };
      }).filter((x) => x.title && x.url),
    }));
    console.log("[xhs]", kw, "needLogin=", state.needLogin, "->", state.items.length);
    if (state.needLogin) {
      return reportFailure(server, token, "xhs-search", "登录态失效：搜索页出现「登录后查看搜索结果」", "degraded");
    }
    for (const it of state.items) if (!seen.has(it.url)) seen.set(it.url, it);
  }
  return push(server, token, "xhs-search", [...seen.values()].map((x) => ({
    externalId: x.url, url: x.url, title: x.title, summary: "",
    author: x.author || null, publishedAt: null,
    tags: ["xiaohongshu", "playwright"], raw: { site: "xhs" },
  })));
}

async function collectXiaoheihe(page, keywords, server, token) {
  const seen = new Map();
  let captured = [];
  const onResp = async (res) => {
    if (!res.url().includes("general/search")) return;
    try { captured.push(await res.text()); } catch { /* 忽略已释放的响应 */ }
  };
  page.on("response", onResp);

  try {
    for (const kw of keywords.xiaoheihe) {
      captured = [];
      await page.goto("https://www.xiaoheihe.cn/app/bbs/home?t=" + Date.now(), { waitUntil: "domcontentloaded" });
      await sleep(3500);
      try {
        await page.fill(".el-input__inner", kw, { timeout: 8000 });
        await page.press(".el-input__inner", "Enter");
      } catch (err) {
        console.log("[xhh]", kw, "填输入框失败:", String(err).slice(0, 80));
        continue;
      }
      for (let i = 0; i < 12 && !captured.length; i += 1) await sleep(1000);
      const items = [];
      for (const txt of captured) {
        try {
          const parsed = JSON.parse(txt);
          for (const it of (parsed.result && parsed.result.items) || []) {
            if (it.type !== "link" || !it.info) continue;
            const n = it.info;
            items.push({
              linkid: n.linkid,
              title: String(n.title || "").replace(/<[^>]+>/g, ""),
              summary: String(n.description || "").replace(/<[^>]+>/g, "").slice(0, 300),
              createdAt: n.create_at,
              topics: (n.topics || []).map((t) => t.name),
            });
          }
        } catch { /* 跳过无法解析的响应 */ }
      }
      console.log("[xhh]", kw, "->", items.length);
      for (const it of items) if (!seen.has(it.linkid)) seen.set(it.linkid, it);
    }
  } finally {
    page.off("response", onResp);
  }

  return push(server, token, "xiaoheihe-search", [...seen.values()].map((x) => ({
    externalId: String(x.linkid),
    url: "https://www.xiaoheihe.cn/app/bbs/link/" + x.linkid,
    title: x.title, summary: x.summary, author: null,
    publishedAt: x.createdAt ? new Date(x.createdAt * 1000).toISOString() : null,
    tags: ["xiaoheihe", ...(x.topics || []).slice(0, 2)],
    raw: { site: "xiaoheihe", linkid: x.linkid },
  })));
}

async function openContext(headless) {
  const { chromium } = await import("playwright");
  const browser = CDP_URL ? await chromium.connectOverCDP(CDP_URL) : null;
  const ctx = browser
    ? (browser.contexts()[0] ?? (await browser.newContext({ viewport: { width: 1280, height: 860 } })))
    : await chromium.launchPersistentContext(PROFILE_DIR, {
        channel: process.env.CHROME_CHANNEL || "chrome",
        headless,
        viewport: { width: 1280, height: 860 },
        args: ["--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled"],
      });
  const page = browser ? (await ctx.newPage()) : (ctx.pages()[0] ?? (await ctx.newPage()));
  page.setDefaultTimeout(45000);
  return {
    page,
    close: async () => {
      if (browser) await page.close().catch(() => {});
      else await ctx.close().catch(() => {});
    },
  };
}

async function runJobs(jobs, { headless, server, token }) {
  const keywords = await loadKeywords(server, token);
  const { page, close } = await openContext(headless);
  const summary = [];
  try {
    for (const job of jobs) {
      try {
        if (job === "zhihu") summary.push(await collectZhihu(page, keywords, server, token));
        else if (job === "xhs") summary.push(await collectXhs(page, keywords, server, token));
        else if (job === "xiaoheihe") summary.push(await collectXiaoheihe(page, keywords, server, token));
      } catch (err) {
        console.log("[" + job + "] 失败", String(err).slice(0, 200));
        summary.push(await reportFailure(server, token, SOURCE_IDS[job] || job, "抓取异常: " + String(err).slice(0, 140), "failed"));
      }
    }
  } finally {
    await close();
  }
  return summary;
}

async function isLoggedIn(page, site) {
  return page.evaluate((s) => {
    const text = document.body?.innerText || "";
    if (s === "xhs") return !/扫码登录|手机号登录|登录后查看搜索结果/.test(text) && Boolean(document.querySelector(".user, .side-bar-component .user, a[href*='/user/profile/']"));
    if (s === "zhihu") return !/登录\/注册|扫码登录/.test(text) && !location.pathname.includes("/signin");
    if (s === "xiaoheihe") return !/登录\/注册/.test(text) && Boolean(document.querySelector(".user-info, .avatar, .el-avatar"));
    return true;
  }, site).catch(() => false);
}

/** 弹出可见登录窗等待用户扫码（Cookie 仅留在本机 PROFILE_DIR），登完立即采集公开帖并关窗释放内存 */
async function interactiveLoginAndCollect(site, { server, token }) {
  const { page, close } = await openContext(false);
  try {
    await page.goto(LOGIN_URLS[site], { waitUntil: "domcontentloaded" });
    const deadline = Date.now() + 180_000;
    let logged = false;
    while (Date.now() < deadline) {
      if (page.isClosed()) break;
      if (await isLoggedIn(page, site)) {
        logged = true;
        break;
      }
      await sleep(1500);
    }
    if (!logged) throw new Error("等待登录超时或窗口已关闭（180s）");

    const keywords = await loadKeywords(server, token);
    let result;
    if (site === "zhihu") result = await collectZhihu(page, keywords, server, token);
    else if (site === "xhs") result = await collectXhs(page, keywords, server, token);
    else result = await collectXiaoheihe(page, keywords, server, token);
    return result;
  } finally {
    await close();
  }
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeReturnUrl(raw, site, allowedOrigin) {
  if (!raw || typeof raw !== "string" || !allowedOrigin) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    if (u.origin !== allowedOrigin) return "";
    if (site) u.searchParams.set("login_ok", site);
    return u.toString();
  } catch {
    return "";
  }
}

function renderHtml(title, bodyHtml, redirectTo = "") {
  const safeRedirect = redirectTo ? escapeHtml(redirectTo) : "";
  const meta = safeRedirect ? `<meta http-equiv="refresh" content="1;url=${safeRedirect}" />` : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${meta}<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0}.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 32px;max-width:460px;box-shadow:0 6px 24px rgba(15,23,42,.06)}h2{margin:0 0 10px;font-size:18px}p{margin:6px 0;color:#475569;font-size:14px;line-height:1.6}a{color:#2563eb;text-decoration:none;font-weight:500}</style></head><body><div class="card">${bodyHtml}</div></body></html>`;
}

function sendHtml(res, status, title, bodyHtml, redirectTo = "") {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  });
  res.end(renderHtml(title, bodyHtml, redirectTo));
}

function resolvePairingToken(explicitToken) {
  const fromOpt = typeof explicitToken === "string" ? explicitToken.trim() : "";
  if (fromOpt) return { token: fromOpt, generated: false };
  const fromEnv = (process.env.HELPER_TOKEN || "").trim();
  if (fromEnv) return { token: fromEnv, generated: false };
  return { token: randomBytes(24).toString("hex"), generated: true };
}

function parseLockedOrigin(serverUrl) {
  let u;
  try {
    u = new URL(serverUrl);
  } catch {
    throw new Error(`Invalid SERVER_URL: ${serverUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`SERVER_URL must use http: or https:: ${serverUrl}`);
  }
  return u.origin;
}

function verifyHelperToken(provided, expected) {
  if (typeof provided !== "string" || !provided || !expected) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

const MAX_BODY_BYTES = 64 * 1024;

async function parseRequestBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("payload_too_large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!total) return Object.create(null);
  const raw = Buffer.concat(chunks).toString("utf8");
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (ct.includes("application/json")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const err = new Error("invalid_json");
      err.status = 400;
      throw err;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("invalid_json_object");
      err.status = 400;
      throw err;
    }
    return Object.assign(Object.create(null), parsed);
  }
  const params = new URLSearchParams(raw);
  const obj = Object.create(null);
  for (const [k, v] of params.entries()) obj[k] = v;
  return obj;
}

function extractPairingToken(req, body) {
  const headerTok = req.headers["x-helper-token"];
  if (typeof headerTok === "string" && headerTok.trim()) return headerTok.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) return match[1].trim();
  }
  const bodyTok = body && typeof body.helper_token === "string" ? body.helper_token.trim() : "";
  return bodyTok;
}

function isLoopbackSelfOrigin(origin, req) {
  const localPort = req.socket?.localPort;
  if (!localPort) return false;
  return (
    origin === `http://127.0.0.1:${localPort}` ||
    origin === `http://localhost:${localPort}` ||
    origin === `http://[::1]:${localPort}`
  );
}

export function createLoopbackHandler(options = {}) {
  const lockedServer = (options.defaultServer ?? DEFAULT_SERVER).replace(/\/+$/, "");
  const lockedOrigin = parseLockedOrigin(lockedServer);
  const lockedToken = (options.defaultToken ?? DEFAULT_TOKEN).trim();
  const { token: helperToken, generated } = resolvePairingToken(options.helperToken);
  const runJobsFn = options.runJobs ?? runJobs;
  const interactiveLoginFn = options.interactiveLoginAndCollect ?? interactiveLoginAndCollect;
  let busy = false;

  const handler = async (req, res) => {
    try {
      res.setHeader("Vary", "Origin");
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
      if (origin) {
        if (origin === lockedOrigin) {
          res.setHeader("Access-Control-Allow-Origin", lockedOrigin);
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Helper-Token");
          if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
          }
        } else if (req.method !== "OPTIONS" && isLoopbackSelfOrigin(origin, req)) {
          // Same-origin request to the loopback helper itself (e.g., local POST /login form); do not emit CORS headers.
        } else {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "origin_not_allowed" }));
          return;
        }
      } else if (req.method === "OPTIONS") {
        res.writeHead(204, { allow: "GET, POST, OPTIONS" });
        res.end();
        return;
      }

      let u;
      try {
        u = new URL(req.url || "/", `http://${HELPER_HOST}:${HELPER_PORT}`);
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "invalid_url" }));
        return;
      }
      if (u.pathname === "/status") {
        if (req.method !== "GET") {
          res.writeHead(405, { allow: "GET", "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, mode: "loopback-helper", busy, sites: Object.keys(SOURCE_IDS) }));
        return;
      }

      if (u.pathname === "/login") {
        if (req.method === "GET") {
          const site = (u.searchParams.get("site") || "xhs").trim();
          if (!Object.hasOwn(LOGIN_URLS, site)) {
            sendHtml(res, 400, "参数错误", `<h2>不支持的站点：${escapeHtml(site)}</h2>`);
            return;
          }
          const safeBack = safeReturnUrl(u.searchParams.get("return_to") || "", "", lockedOrigin);
          const hiddenReturn = safeBack ? `<input type="hidden" name="return_to" value="${escapeHtml(safeBack)}" />` : "";
          sendHtml(
            res,
            200,
            "确认本机登录采集",
            `<h2>确认启动 ${escapeHtml(site)} 本机登录采集</h2>` +
              `<p>目标服务器已锁定为：<code>${escapeHtml(lockedServer)}</code>（Cookie 仅留在本机，不接受 URL 覆写服务器或上传密钥）。</p>` +
              `<form method="POST" action="/login">` +
              `<input type="hidden" name="site" value="${escapeHtml(site)}" />` +
              hiddenReturn +
              `<p><label>请输入本机终端输出的配对密钥（HELPER_TOKEN）：<br /><input type="password" name="helper_token" required autocomplete="off" style="width:100%;margin-top:6px;padding:8px;border:1px solid #cbd5e1;border-radius:8px;box-sizing:border-box" /></label></p>` +
              `<p><button type="submit" style="padding:8px 16px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer">确认并启动登录窗口</button></p>` +
              `</form>`,
          );
          return;
        }

        if (req.method !== "POST") {
          res.writeHead(405, { allow: "GET, POST", "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
          return;
        }

        let body;
        try {
          body = await parseRequestBody(req);
        } catch (err) {
          const status = err && err.status ? err.status : 400;
          sendHtml(res, status, "请求无效", `<h2>请求体格式错误</h2><p>${escapeHtml((err && err.message) || "bad_request")}</p>`);
          return;
        }

        const providedToken = extractPairingToken(req, body);
        if (!providedToken) {
          sendHtml(res, 401, "缺少配对密钥", "<h2>缺少本机配对密钥</h2><p>请返回上一页并输入终端输出的 HELPER_TOKEN。</p>");
          return;
        }
        if (!verifyHelperToken(providedToken, helperToken)) {
          sendHtml(res, 403, "配对密钥无效", "<h2>配对密钥校验失败</h2><p>请核对本机终端输出的 HELPER_TOKEN 后重试。</p>");
          return;
        }

        const site = (typeof body.site === "string" && body.site.trim())
          ? body.site.trim()
          : (u.searchParams.get("site") || "xhs").trim();
        if (!Object.hasOwn(LOGIN_URLS, site)) {
          sendHtml(res, 400, "参数错误", `<h2>不支持的站点：${escapeHtml(site)}</h2>`);
          return;
        }
        if (busy) {
          sendHtml(res, 409, "任务进行中", "<h2>已有登录或采集窗口正在运行</h2><p>请先完成或关闭当前浏览器窗口后再试。</p>");
          return;
        }

        const rawReturnTo = typeof body.return_to === "string" ? body.return_to : (u.searchParams.get("return_to") || "");
        const back = safeReturnUrl(rawReturnTo, site, lockedOrigin);

        busy = true;
        try {
          const result = await interactiveLoginFn(site, { server: lockedServer, token: lockedToken });
          const link = back ? `<p><a href="${escapeHtml(back)}">立即返回白嫖雷达</a></p>` : "";
          sendHtml(
            res,
            200,
            "登录并采集完成",
            `<h2>已完成 ${escapeHtml(site)} 登录与公开帖子采集</h2><p>Cookie 仅保存在本机目录，未向服务器上传。浏览器已自动关闭释放内存。</p><p>回传结果：<code>${escapeHtml(JSON.stringify(result))}</code></p>${link}`,
            back,
          );
        } catch (err) {
          sendHtml(
            res,
            500,
            "登录未完成",
            `<h2>${escapeHtml(site)} 登录/采集未完成</h2><p>${escapeHtml(String(err))}</p><p><a href="/login?site=${encodeURIComponent(site)}">返回登录确认页</a></p>`,
          );
        } finally {
          busy = false;
        }
        return;
      }

      if (u.pathname === "/collect") {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
          return;
        }
        let body;
        try {
          body = await parseRequestBody(req);
        } catch (err) {
          const status = err && err.status ? err.status : 400;
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: (err && err.message) || "bad_request" }));
          return;
        }
        const providedToken = extractPairingToken(req, body);
        if (!providedToken) {
          res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "missing_helper_token" }));
          return;
        }
        if (!verifyHelperToken(providedToken, helperToken)) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid_helper_token" }));
          return;
        }
        const rawSite = (typeof body.site === "string" ? body.site : u.searchParams.get("site") || "").trim();
        if (rawSite && !Object.hasOwn(SOURCE_IDS, rawSite)) {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid_site" }));
          return;
        }
        if (busy) {
          res.writeHead(409, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "busy" }));
          return;
        }
        const jobs = rawSite ? [rawSite] : ["zhihu", "xhs", "xiaoheihe"];
        busy = true;
        try {
          const summary = await runJobsFn(jobs, { headless: true, server: lockedServer, token: lockedToken });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, summary }));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: String(err) }));
        } finally {
          busy = false;
        }
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Freebie Radar Loopback Helper");
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "internal_error" }));
      } else {
        res.end();
      }
    }
  };

  return {
    handler,
    helperToken,
    generated,
    lockedServer,
    lockedToken,
    isBusy: () => busy,
    setBusy: (v) => { busy = v; },
    runJobsFn,
  };
}

export async function startLoopbackServer(options = {}) {
  const host = options.host ?? HELPER_HOST;
  const port = options.port ?? HELPER_PORT;
  const logger = options.logger ?? console;
  const collectIntervalMin = options.collectIntervalMin ?? 0;

  const ctx = createLoopbackHandler(options);
  const srv = createServer(ctx.handler);

  await new Promise((resolveListen, rejectListen) => {
    srv.once("error", rejectListen);
    srv.listen(port, host, () => {
      srv.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = srv.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${boundPort}`;

  logger.log?.(`[pw-helper] listening on ${url} (locked server: ${ctx.lockedServer}, Cookie 仅留本机: ${PROFILE_DIR})`);
  if (ctx.generated) {
    logger.log?.(`[pw-helper] pairing token (auto-generated): ${ctx.helperToken}`);
  } else {
    logger.log?.("[pw-helper] pairing token: loaded from configuration");
  }

  let timer = null;
  if (collectIntervalMin > 0) {
    logger.log?.(`[pw-helper] 定时无头采集已开启，每 ${collectIntervalMin} 分钟按需运行并释放浏览器`);
    timer = setInterval(async () => {
      if (ctx.isBusy() || !ctx.lockedToken) return;
      ctx.setBusy(true);
      try {
        await ctx.runJobsFn(["zhihu", "xhs", "xiaoheihe"], { headless: true, server: ctx.lockedServer, token: ctx.lockedToken });
      } finally {
        ctx.setBusy(false);
      }
    }, collectIntervalMin * 60_000);
    timer.unref();
  }

  return {
    server: srv,
    host,
    port: boundPort,
    url,
    helperToken: ctx.helperToken,
    close: async () => {
      if (timer) clearInterval(timer);
      srv.closeAllConnections?.();
      await new Promise((resolveClose) => srv.close(() => resolveClose()));
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

export async function runCli(argv = [], deps = {}) {
  const cmd = argv[0];
  const logger = deps.logger ?? console;
  if (cmd === "serve") {
    const startFn = deps.startLoopbackServer ?? startLoopbackServer;
    const server = await startFn({
      collectIntervalMin: deps.collectIntervalMin ?? COLLECT_INTERVAL_MIN,
      logger,
    });
    return { exitCode: 0, server };
  }
  const server = (deps.defaultServer ?? DEFAULT_SERVER).replace(/\/+$/, "");
  const token = (deps.defaultToken ?? DEFAULT_TOKEN).trim();
  if (!token) {
    logger.error?.("缺少 INGEST_TOKEN：请在 .env 或环境变量里设置，需与服务器端一致");
    return { exitCode: 1 };
  }
  const jobs = cmd ? [cmd] : ["zhihu", "xhs", "xiaoheihe"];
  const runJobsFn = deps.runJobs ?? runJobs;
  const headless = deps.headless ?? (process.env.HEADLESS === "1");
  const summary = await runJobsFn(jobs, { headless, server, token });
  logger.log?.("SUMMARY", JSON.stringify(summary, null, 2));
  return { exitCode: 0, summary };
}

if (isMainModule()) {
  const result = await runCli(process.argv.slice(2));
  if (result.exitCode !== 0) process.exit(result.exitCode);
}
