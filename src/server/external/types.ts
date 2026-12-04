/**
 * 外部检索（external search）契约。
 *
 * 与 collectors 刻意保持两套：collector 是「无参 + cursor + 增量 + 自动进 enrich/dedup/push」，
 * 这里是「有参 + 一次性 + 用户触发 + 永不进 items」。
 * 两者唯一允许的交叉是按 url_key 认出「库内已有」的那条，复用它已验证的卡片。
 */
import type { HttpClient } from "../http.ts";

/** 一条外部命中。字段是各源的交集，拿不到就留空，不做臆测填充。 */
export type ExternalHit = {
  title: string;
  url: string;
  summary?: string | null;
  imageUrl?: string | null;
  publishedAt?: string | null;
  /** 上游自己标的门槛标签（NoReq/Login/...），未经核实，UI 必须标出处 */
  tags?: string[];
  /** 网盘提取码 —— SearchGal 没有，但网盘类搜索一定有，先留好位置 */
  extractCode?: string | null;
  size?: string | null;
  provider: string;
  providerLabel: string;
  /** 命中 items.url_key 时回填，UI 用它把「库内已有」置顶 */
  existingItemId?: number | null;
};

export type ExternalContext = {
  query: string;
  limit: number;
  config: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  http: HttpClient;
  log: (message: string) => void;
};

export type ExternalProvider = {
  id: string;
  label: string;
  defaults?: { enabled?: boolean; timeoutMs?: number; config?: Record<string, unknown> };
  search(ctx: ExternalContext): Promise<ExternalHit[]>;
};

/** 一个源跑完的结果，也是 SSE 单帧的载荷 */
export type ProviderStatus = {
  provider: string;
  label: string;
  ok: boolean;
  hits: ExternalHit[];
  error?: string;
  cached?: boolean;
  elapsedMs?: number;
};

export function pickStr(v: unknown, max = 400): string {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s.length > max ? s.slice(0, max) : s;
}

/** 仅用于外呼请求或图片拉取：严格只放行无凭据的 http(s) 协议，绝不放行 magnet:/ed2k:/file:。 */
export function safeOutboundUrl(v: unknown): string {
  const s = pickStr(v, 2048);
  if (!s) return "";
  try {
    const u = new URL(s);
    const ok = (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
    return ok ? s : "";
  } catch {
    return "";
  }
}

/** 仅用于 External Hit（外部命中）展示链接：放行 http(s) 与 magnet/ed2k，挡掉 javascript:/data:/file:。 */
export function safeHitUrl(v: unknown): string {
  const s = pickStr(v, 2048);
  if (!s) return "";
  // ed2k://|file|...| 含管道符，WHATWG URL 构造器会将其视作非法 host，需独立按协议放行
  if (/^ed2k:\/\/[^\x00-\x1f\x7f<>"]+$/i.test(s)) return s;
  try {
    const u = new URL(s);
    // 用原串而非 u.toString()：URL 规范化会改写 magnet/ed2k 的参数顺序，破坏客户端识别
    const ok = u.protocol === "http:" || u.protocol === "https:" || u.protocol === "magnet:" || u.protocol === "ed2k:";
    return ok ? s : "";
  } catch {
    return "";
  }
}

/** 兼容别名：等价于 safeHitUrl（供展示链接使用；外呼请求请务必用 safeOutboundUrl）。 */
export const safeUrl = safeHitUrl;
