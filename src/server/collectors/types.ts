import type { HttpClient } from "../http.ts";

export type RawItem = {
  externalId: string;
  url: string;
  title: string;
  summary?: string | null;
  author?: string | null;
  publishedAt?: string | null;
  expiresAt?: string | null;
  tags?: string[];
  /** 来源自带的结构化分类提示（例如 GitHub 清单的分节名） */
  categoryHint?: string | null;
  /** Per-feed content-kind fallback; cannot bypass source-level fixed classification. */
  kindHint?: string | null;
  /** 正文全文（可选，用于抽取兑换码与留档，避免原帖被删后信息丢失） */
  content?: string | null;
  /** 封面/缩略图 URL（可选，仅限合法 http(s) 地址） */
  imageUrl?: string | null;
  /**
   * 去重键后缀：让同一个页面地址上的多条不同内容各自拥有独立的 url_key。
   *
   * 有些「变更流」类 feed 的 <link> 是页面级地址 —— 同一 provider 的多条变更共用一个 URL
   * （如 free-llm-intel 的 .../free-llm-intel#46-morph-labs 下挂着 4 个不同日期的变更）。
   * 而 normalizeUrl() 会主动剥掉 #锚点，于是这些条目全被 UNIQUE(url_key) 去重到只剩第一条。
   * 传了本字段后：url 保持原样（用户能正常点开），urlKey 追加 "|<suffix>" 以保证唯一。
   */
  urlKeySuffix?: string | null;
  raw?: unknown;
};

export type SourceSeed = {
  id: string;
  name: string;
  kind: string;
  enabled?: boolean;
  /** 采集间隔（秒）。越小越及时；送码类源建议 60-120 秒 */
  intervalSec?: number;
  config?: Record<string, unknown>;
};

export type CollectContext = {
  sourceId: string;
  config: Record<string, unknown>;
  cursor: string | null;
  maxItems: number;
  http: HttpClient;
  /** 仅非内置自定义 RSS 源置 true，禁止通过 FlareSolverr 等旁路绕过出口安全守卫 */
  egressGuarded?: boolean;
  log: (message: string) => void;
};

export type CollectResult = {
  items: RawItem[];
  /** 下一次采集的起点（翻页 token / 最后一条 id） */
  cursor?: string | null;
  /** 部分成功时写明降级原因，例如某板块 403 */
  degraded?: string | null;
};

export type Collector = {
  kind: string;
  label: string;
  defaults?: { config?: Record<string, unknown>; enabled?: boolean };
  collect(ctx: CollectContext): Promise<CollectResult>;
};
