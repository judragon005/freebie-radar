import { pickStr, safeHitUrl, safeOutboundUrl, type ExternalHit, type ExternalProvider } from "./types.ts";

/**
 * SearXNG（github.com/searxng/searxng）—— 通用网页元搜索兜底。
 *
 * 自建实例才有 json 输出，且必须在 settings.yml 的 search.formats 里加 json，否则一律 403。
 * 公开实例现在基本都被反爬挑战挡着（searx.be 跳 captcha、baresearch.org 是 Anubis），
 * 所以这里同样支持多实例 fallback，一个挂了继续试下一个。
 *
 * 响应：{ query, results: [{ title, content, url, engine, score, thumbnail, img_src }], unresponsive_engines }
 */
const DEFAULT_CANDIDATES: string[] = [];

type SxResult = {
  title?: unknown;
  content?: unknown;
  url?: unknown;
  engine?: unknown;
  thumbnail?: unknown;
  img_src?: unknown;
};

/** 抓来的 content 里可能混着控制字符，直接 JSON.parse 会整包失败。 */
function wash(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ");
}

async function tryBase(
  ctx: Parameters<ExternalProvider["search"]>[0],
  baseUrl: string,
  categories: string,
): Promise<ExternalHit[]> {
  const safeBase = safeOutboundUrl(baseUrl);
  if (!safeBase) throw new Error("SearXNG 实例地址必须是 http(s)");
  const params = new URLSearchParams({ q: ctx.query, format: "json" });
  if (categories) params.set("categories", categories);
  const res = await ctx.http.raw(`${safeBase}/search?${params.toString()}`, {
    headers: { accept: "application/json" },
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  });
  if (res.status === 403) throw new Error("实例未开启 json 输出（settings.yml 的 search.formats 加 json）");
  if (res.status === 429) throw new Error("实例限流（429）");
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

  let body: { results?: unknown };
  try {
    body = JSON.parse(wash(res.body)) as { results?: unknown };
  } catch {
    throw new Error("不是 SearXNG 的 JSON 响应（实例可能被反爬挑战挡住）");
  }
  if (!Array.isArray(body.results)) throw new Error("响应里没有 results 数组，实例可能被质询");

  const out: ExternalHit[] = [];
  const seen = new Set<string>();
  for (const raw of body.results) {
    if (out.length >= ctx.limit) break;
    const item = raw as SxResult;
    const url = safeHitUrl(item.url);
    const title = pickStr(item.title, 200);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const engine = pickStr(item.engine, 24);
    out.push({
      title,
      url,
      summary: pickStr(item.content, 160) || null,
      imageUrl: safeOutboundUrl(item.thumbnail) || safeOutboundUrl(item.img_src) || null,
      tags: engine ? [engine] : [],
      provider: "searxng",
      providerLabel: "SearXNG",
    });
  }
  return out;
}

export const searxngProvider: ExternalProvider = {
  id: "searxng",
  label: "SearXNG · 网页搜索",
  defaults: {
    enabled: false,
    timeoutMs: 15_000,
    config: { baseUrl: "", fallbacks: [], categories: "" },
  },
  async search(ctx) {
    const configured = pickStr(ctx.config.baseUrl).replace(/\/+$/, "");
    const extra = Array.isArray(ctx.config.fallbacks)
      ? (ctx.config.fallbacks as unknown[]).map((v) => pickStr(v).replace(/\/+$/, "")).filter(Boolean)
      : [];
    const bases = [...new Set([configured, ...extra, ...DEFAULT_CANDIDATES].filter(Boolean))];
    if (!bases.length) throw new Error("未配置 SearXNG 地址（管理区 → 外部检索源 → 编辑）");
    const categories = pickStr(ctx.config.categories, 60);

    let lastError: Error | null = null;
    for (const base of bases) {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("外部检索超时");
      }
      try {
        return await tryBase(ctx, base, categories);
      } catch (err) {
        if (ctx.signal?.aborted) {
          throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("外部检索超时");
        }
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error("SearXNG 无可用实例");
  },
};
