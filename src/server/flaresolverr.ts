import { config } from "./config.ts";
import { decodeEntities } from "./enrich/normalize.ts";

export type FlareResult = { status: number; body: string; url: string };

const SESSION = "radar";
/**
 * 空闲 15 分钟后才销毁 FlareSolverr 浏览器实例。
 *
 * session 复用是这条链路的命门：冷启动一次要付 19-33 秒 CF 挑战，
 * 复用同一 session 之后每次只要 0.6-1 秒。原先设 90 秒，而 linux.do
 * 福利羊毛源是 60 秒一轮，每次抓取都刚好赶上 session 已销毁 —— 等于
 * 永远在冷启动，5 个源每轮要 165 秒，在 4 核小机上把磁盘 IO 打满
 * （PSI io 78%）、load 冲到 15，连 SSH 都连不进去。
 *
 * 代价是一个 Chromium 常驻约 600MB，内存紧张的机器请同步调大
 * flaresolverr 容器的 mem_limit。
 */
const SESSION_IDLE_MS = 900_000;

function endpointOf(base: string): string {
  return /\/v\d+$/.test(base) ? base : base.replace(/\/+$/, "") + "/v1";
}

type FlarePayload = {
  status?: string;
  message?: string;
  solution?: { status?: number; url?: string; response?: string };
};

async function post(endpoint: string, body: Record<string, unknown>, timeoutMs = config.flaresolverrTimeoutMs + 15_000): Promise<FlarePayload> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as FlarePayload;
  } catch {
    throw new Error(`FlareSolverr 返回非 JSON (${res.status}): ${text.slice(0, 160)}`);
  }
}

let sessionUp = false;
let lastSessionUse = 0;
let idleTimer: NodeJS.Timeout | null = null;

function touchSessionIdle(endpoint: string): void {
  lastSessionUse = Date.now();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (sessionUp && Date.now() - lastSessionUse >= SESSION_IDLE_MS - 1000) {
      void dropSession(endpoint);
    }
  }, SESSION_IDLE_MS);
  idleTimer.unref?.();
}

async function ensureSession(endpoint: string): Promise<void> {
  if (sessionUp && Date.now() - lastSessionUse < 20 * 60_000) return;
  const created = await post(endpoint, { cmd: "sessions.create", session: SESSION });
  if (created.status !== "ok" && !/already exists/i.test(created.message ?? "")) {
    throw new Error(`创建 session 失败: ${created.message ?? created.status}`);
  }
  sessionUp = true;
  touchSessionIdle(endpoint);
}

async function dropSession(endpoint: string): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  sessionUp = false;
  try {
    await post(endpoint, { cmd: "sessions.destroy", session: SESSION }, 10_000);
  } catch {
    /* 销毁失败无所谓，下次会重建 */
  }
}

export async function releaseFlareSession(): Promise<void> {
  if (!sessionUp || !config.flaresolverrUrl) return;
  await dropSession(endpointOf(config.flaresolverrUrl));
}

async function request(endpoint: string, url: string, timeoutMs: number, session: string | null): Promise<FlareResult> {
  const payloadBody: Record<string, unknown> = { cmd: "request.get", url, maxTimeout: timeoutMs };
  if (session) payloadBody.session = session;

  const payload = await post(endpoint, payloadBody, timeoutMs + 15_000);
  if (payload.status !== "ok" || !payload.solution) {
    throw new Error(
      `FlareSolverr 失败: ${payload.message ?? payload.status ?? "unknown"} (${JSON.stringify(payload).slice(0, 120)})`,
    );
  }
  const raw = String(payload.solution.response ?? "");
  const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(raw);
  if (session) touchSessionIdle(endpoint);
  return {
    status: payload.solution.status ?? 0,
    url: payload.solution.url ?? url,
    body: pre ? decodeEntities(pre[1]!) : raw,
  };
}

/**
 * 通过 FlareSolverr 取页面。使用 session 复用并在空闲 90 秒后自动销毁释放浏览器内存。
 */
export async function flaresolverrGet(url: string, timeoutMs = config.flaresolverrTimeoutMs): Promise<FlareResult> {
  if (!config.flaresolverrUrl) throw new Error("FLARESOLVERR_URL 未配置，无法访问被 Cloudflare 保护的源");
  const endpoint = endpointOf(config.flaresolverrUrl);

  await ensureSession(endpoint);
  try {
    return await request(endpoint, url, timeoutMs, SESSION);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/session|not found|invalid/i.test(message)) {
      await dropSession(endpoint);
      await ensureSession(endpoint);
      return request(endpoint, url, timeoutMs, SESSION);
    }
    return request(endpoint, url, timeoutMs, null);
  }
}

export function hasFlare(): boolean {
  return Boolean(config.flaresolverrUrl);
}
