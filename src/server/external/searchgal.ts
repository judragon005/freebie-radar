import { pickStr, safeHitUrl, safeOutboundUrl, type ExternalHit, type ExternalProvider } from "./types.ts";

type SgalResult = { name?: unknown; tags?: unknown; items?: unknown };

/**
 * SearchGal（github.com/Moe-Sakura/SearchGal）的 POST /gal 返回 SSE：
 * 每行一条 JSON，`{progress,result:{name,tags,items}}` 是某个站点的结果，`{done:true}` 收尾。
 *
 * 这里不做真正的流式消费：http 层拿完整 body 后逐行解析，坏行直接跳过 ——
 * 上游 26 个站聚合，超时被切断时最后一行必然是残缺的，容错比精细更重要。
 *
 * 实测（2026-11）：作者公开的三个边缘入口里只有 netlify 还活着，
 * cf 被 Cloudflare 人机挑战挡在门外、vercel 欠费停用。所以 baseUrl 默认指向 netlify，
 * 并允许配 fallbacks 依次重试 —— 单一公共服务随时会挂，这是设计前提而不是意外。
 */
const DEFAULT_CANDIDATES = [
  "https://netlify.api.searchgal.top",
  "https://cf.api.searchgal.top",
  "https://vercel.api.searchgal.top",
];

/** 一个候选入口跑一次；没解析到任何 SSE 帧就当成入口失效（CF 挑战页也是 200 + HTML）。 */
async function tryBase(ctx: Parameters<ExternalProvider["search"]>[0], baseUrl: string, perSite: number): Promise<ExternalHit[]> {
  const safeBase = safeOutboundUrl(baseUrl);
  if (!safeBase) throw new Error("SearchGal 入口地址必须是 http(s)");
  const res = await ctx.http.raw(`${safeBase}/gal`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/event-stream, application/json",
    },
    body: `game=${encodeURIComponent(ctx.query)}`,
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  });
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

  const out: ExternalHit[] = [];
  const seen = new Set<string>();
  let sawFrame = false;
  for (const rawLine of res.body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let frame: { result?: SgalResult; done?: boolean };
    try {
      frame = JSON.parse(line) as { result?: SgalResult; done?: boolean };
    } catch {
      continue; // 截断行
    }
    sawFrame = true;
    const result = frame.result;
    if (!result || !Array.isArray(result.items)) continue;
    const site = pickStr(result.name, 60) || "未知站";
    const tags = Array.isArray(result.tags)
      ? result.tags.map((t) => pickStr(t, 24)).filter(Boolean).slice(0, 6)
      : [];
    let taken = 0;
    for (const raw of result.items) {
      if (taken >= perSite || out.length >= ctx.limit) break;
      const item = raw as { name?: unknown; url?: unknown };
      const url = safeHitUrl(item.url);
      const title = pickStr(item.name, 200);
      if (!url || !title) continue;
      const titleKey = title.toLowerCase();
      if (seen.has(url) || seen.has(titleKey)) continue;
      seen.add(url);
      seen.add(titleKey);
      taken += 1;
      out.push({
        title,
        url,
        summary: site,
        tags,
        provider: "searchgal",
        providerLabel: "SearchGal",
      });
    }
    if (out.length >= ctx.limit) break;
  }
  if (!sawFrame) throw new Error("不是 SearchGal 的 SSE 响应（入口可能被质询或已下线）");
  return out;
}

export const searchgalProvider: ExternalProvider = {
  id: "searchgal",
  label: "SearchGal · Galgame",
  defaults: {
    enabled: true,
    // 26 个站聚合实测约 12s，留一倍余量
    timeoutMs: 25_000,
    config: { baseUrl: DEFAULT_CANDIDATES[0], perSite: 8 },
  },
  async search(ctx) {
    const perSite = Math.min(Math.max(Number(ctx.config.perSite ?? 8) || 8, 1), 30);
    const configured = pickStr(ctx.config.baseUrl).replace(/\/+$/, "");
    const extra = Array.isArray(ctx.config.fallbacks)
      ? (ctx.config.fallbacks as unknown[]).map((v) => pickStr(v).replace(/\/+$/, "")).filter(Boolean)
      : [];
    const bases = [...new Set([configured, ...extra, ...DEFAULT_CANDIDATES].filter(Boolean))];

    let lastError: Error | null = null;
    for (const base of bases) {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("外部检索超时");
      }
      try {
        return await tryBase(ctx, base, perSite);
      } catch (err) {
        if (ctx.signal?.aborted) {
          throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("外部检索超时");
        }
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error("SearchGal 无可用入口");
  },
};
