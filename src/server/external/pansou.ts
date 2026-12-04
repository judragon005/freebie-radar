import { pickStr, safeHitUrl, safeOutboundUrl, type ExternalHit, type ExternalProvider } from "./types.ts";

/**
 * PanSou（github.com/fish2018/pansou）—— 网盘 / 磁力资源聚合。
 *
 * 必须走代码插件而不是配置式：它的 `merged_by_type` 是「网盘类型 → 链接数组」的嵌套对象，
 * 一条资源还可能挂多个网盘链接，配置式的点路径表达不了这种展开。
 *
 * 实测（2026-12，自建实例，res=merge）：
 *   data.merged_by_type.quark[] = { url, password, note, datetime, source, images? }
 *   source = "tg:频道名" | "plugin:插件名"，datetime 有两种时区写法，另有 0001-01-01 占位。
 */
const TYPE_LABEL: Record<string, string> = {
  baidu: "百度网盘",
  aliyun: "阿里云盘",
  quark: "夸克网盘",
  uc: "UC网盘",
  mobile: "移动云盘",
  tianyi: "天翼云盘",
  "115": "115网盘",
  pikpak: "PikPak",
  xunlei: "迅雷云盘",
  "123": "123网盘",
  guangya: "光鸭云盘",
  magnet: "磁力链接",
  ed2k: "电驴链接",
  others: "其他网盘",
};

type MergedLink = {
  url?: unknown;
  password?: unknown;
  note?: unknown;
  datetime?: unknown;
  source?: unknown;
  images?: unknown;
};

function timeOf(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

export const pansouProvider: ExternalProvider = {
  id: "pansou",
  label: "PanSou · 网盘资源",
  defaults: {
    enabled: true,
    // TG 频道 + 插件并发聚合，实测十几秒才齐，异步插件还会补后台
    timeoutMs: 25_000,
    config: { baseUrl: "", perType: 6 },
  },
  async search(ctx) {
    const rawBaseUrl = pickStr(ctx.config.baseUrl).replace(/\/+$/, "");
    if (!rawBaseUrl) throw new Error("未配置 PanSou 地址（管理区 → 外部检索源 → 编辑）");
    const baseUrl = safeOutboundUrl(rawBaseUrl);
    if (!baseUrl) throw new Error("PanSou 地址必须是 http(s)");
    const perType = Math.min(Math.max(Number(ctx.config.perType ?? 6) || 6, 1), 20);
    const token = pickStr(ctx.config.token);

    const endpoint = `${baseUrl}/api/search?kw=${encodeURIComponent(ctx.query)}&res=merge`;
    const res = await ctx.http.raw(endpoint, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });
    if (res.status === 401 || res.status === 403) throw new Error(`PanSou 鉴权失败（HTTP ${res.status}），检查 token`);
    if (res.status >= 400) throw new Error(`PanSou HTTP ${res.status}`);

    let body: { data?: { merged_by_type?: unknown }; message?: unknown };
    try {
      body = JSON.parse(res.body) as typeof body;
    } catch {
      throw new Error("PanSou 返回的不是 JSON（地址是否指向前端而不是 API？）");
    }
    const merged = body.data?.merged_by_type;
    if (!merged || typeof merged !== "object") return [];

    const out: ExternalHit[] = [];
    for (const [type, raw] of Object.entries(merged as Record<string, unknown>)) {
      if (!Array.isArray(raw) || raw.length === 0) continue;
      // 每种网盘各取最近几条：quark 动辄两百条，不截断会把抽屉塞满单一来源
      const links = (raw as MergedLink[])
        .filter((l) => l && typeof l === "object")
        .sort((a, b) => timeOf(b.datetime) - timeOf(a.datetime))
        .slice(0, perType);
      for (const link of links) {
        const url = safeHitUrl(link.url);
        const title = pickStr(link.note, 200).replace(/^(资源名称|标题)[:：]\s*/, "");
        if (!url || !title) continue;
        const source = pickStr(link.source, 60);
        const images = Array.isArray(link.images) ? link.images : [];
        out.push({
          title,
          url,
          summary: TYPE_LABEL[type] ?? type,
          imageUrl: safeOutboundUrl(images[0]) || null,
          publishedAt: timeOf(link.datetime) ? String(link.datetime) : null,
          extractCode: pickStr(link.password, 20) || null,
          tags: source ? [source] : [],
          provider: "pansou",
          providerLabel: "PanSou",
        });
      }
    }
    // 去重两道：同一分享链接的「带 ?pwd=」与「不带」两种形态按裸路径折叠；
    // 同网盘同标题的不同分享（TG 频道转来转去很常见）只留最新一条，否则抽屉会被同一个资源刷屏。
    // magnet/ed2k 不能切 query（切完只剩协议名，会把所有磁力链并成一条）。
    const byUrl = new Map<string, ExternalHit>();
    const seenTitle = new Set<string>();
    for (const hit of out) {
      const cut = hit.url.indexOf("?");
      const urlKey = cut === -1 || hit.url.startsWith("magnet:") || hit.url.startsWith("ed2k:") ? hit.url : hit.url.slice(0, cut);
      const prev = byUrl.get(urlKey);
      if (prev) {
        if (!prev.extractCode && hit.extractCode) byUrl.set(urlKey, hit);
        continue;
      }
      const titleKey = `${hit.summary}|${hit.title}`;
      if (seenTitle.has(titleKey)) continue;
      seenTitle.add(titleKey);
      byUrl.set(urlKey, hit);
    }
    return [...byUrl.values()].slice(0, ctx.limit);
  },
};
