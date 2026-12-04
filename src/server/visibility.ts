import { config } from "./config.ts";
import type { SqlValue } from "./db.ts";

export type ViewerScope = {
  publicMode: boolean;
  userId: number | null;
  adminView?: boolean;
  /**
   * 强制仅可见 status = 'active' 条目（用于公开订阅源、同事件关联、日报、热榜与外部检索反查等
   * 任何场景都不应暴露 ignored/review/expired 的只读路径）。
   */
  requireActiveOnly?: boolean;
  /** 可选覆盖访客隐藏分类（默认使用 config.guestHiddenCategories） */
  guestHiddenCategories?: readonly string[];
};

export type VisibilityPolicy = {
  /** 是否处于公开站未登录访客视角（publicMode && userId === null && !adminView） */
  readonly isPublicGuest: boolean;
  /** 是否强制要求 status = 'active' */
  readonly activeOnly: boolean;
  /** 当前视角下必须排除的分类列表（去空去重） */
  readonly hiddenCategories: readonly string[];
  /** 稳定缓存键片段，防止不同可见性视角间互相污染内存缓存或 ETag */
  readonly cacheKey: string;
};

export type VisibilitySql = {
  where: string[];
  params: SqlValue[];
};

export type VisibilityCandidate = {
  status?: string | null;
  category?: string | null;
};

function normalizeHidden(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const cleaned = entry.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function makeCacheKey(activeOnly: boolean, hiddenCategories: readonly string[]): string {
  const catPart = hiddenCategories.length ? [...hiddenCategories].sort().join(",") : "*";
  return `${activeOnly ? "a1" : "a0"}:${catPart}`;
}

/**
 * 统一解析当前请求视角的 Guest Visibility（访客可见边界）与活跃状态约束：
 * - 公开站未登录访客（publicMode && userId === null && !adminView）：
 *     强制 status = 'active' 且排除 GUEST_HIDDEN_CATEGORIES。
 * - 公开站已登录普通用户（publicMode && userId !== null && !adminView）：
 *     强制 status = 'active'，允许查看全部分类（含 pan/course）。
 * - 公开站管理员（publicMode && adminView）：
 *     允许查看全部分类；除非路径显式设置 requireActiveOnly，否则可查看非 active 状态。
 * - 自建站（!publicMode）：
 *     无访客隐藏分类；仅在路径显式设置 requireActiveOnly 时强制 status = 'active'。
 */
export function resolveVisibility(scope: ViewerScope): VisibilityPolicy {
  const isPublicGuest = Boolean(scope.publicMode && scope.userId === null && !scope.adminView);
  const activeOnly = Boolean(scope.requireActiveOnly || (scope.publicMode && !scope.adminView));
  const hiddenCategories = isPublicGuest
    ? normalizeHidden(scope.guestHiddenCategories ?? config.guestHiddenCategories)
    : [];
  return {
    isPublicGuest,
    activeOnly,
    hiddenCategories,
    cacheKey: makeCacheKey(activeOnly, hiddenCategories),
  };
}

/** 返回强制要求 activeOnly=true 的可见性策略副本（保留原有隐藏分类集合） */
export function withActiveOnly(policy: VisibilityPolicy): VisibilityPolicy {
  if (policy.activeOnly) return policy;
  return {
    ...policy,
    activeOnly: true,
    cacheKey: makeCacheKey(true, policy.hiddenCategories),
  };
}

/**
 * 生成参数化 SQLite 过滤条件（安全处理 category IS NULL：使用 COALESCE(col, '') NOT IN (...)）。
 * tableAlias 可选（如 "items" 用于 JOIN 查询）。
 */
export function visibilitySql(policy: VisibilityPolicy, tableAlias?: string): VisibilitySql {
  const prefix = tableAlias ? `${tableAlias}.` : "";
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (policy.activeOnly) {
    where.push(`${prefix}status = 'active'`);
  }
  if (policy.hiddenCategories.length) {
    const placeholders = policy.hiddenCategories.map(() => "?").join(",");
    where.push(`COALESCE(${prefix}category, '') NOT IN (${placeholders})`);
    params.push(...policy.hiddenCategories);
  }
  return { where, params };
}

/** 内存态条目可见性判定，与 visibilitySql 语义严格同构（category 为 null/undefined/"" 时不被隐藏分类误杀）。 */
export function isItemVisible(item: VisibilityCandidate, policy: VisibilityPolicy): boolean {
  if (policy.activeOnly && item.status !== "active") return false;
  if (policy.hiddenCategories.length && item.category) {
    if (policy.hiddenCategories.includes(item.category)) return false;
  }
  return true;
}
