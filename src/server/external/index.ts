/**
 * 外部检索注册表 + 并发扇出 + 结果缓存。
 *
 * 红线（改这里之前先读）：
 *  1. 外部结果永不落 items：不进时间线、不进 digest、不进 push、不参与 score/category。
 *  2. 上游 tags 不可信，UI 必须标「外部来源·未验证」。
 *  3. 唯一允许的交叉：url_key 命中 items 时回填 existingItemId，让前端复用已验证的卡片。
 *
 * 与 collectors 是两套平行通路，不共用 RawItem / cursor / enrich。
 */
import { config } from "../config.ts";
import { all, run } from "../db.ts";
import { urlKey } from "../enrich/normalize.ts";
import { createHttp } from "../http.ts";
import { resolveVisibility, visibilitySql, withActiveOnly, type VisibilityPolicy } from "../visibility.ts";
import { createGenericProvider } from "./generic.ts";
import { CATALOG, findCatalogEntry, type CatalogEntry } from "./catalog.ts";
import { pansouProvider } from "./pansou.ts";
import { searchgalProvider } from "./searchgal.ts";
import { searxngProvider } from "./searxng.ts";
import { pickStr, type ExternalHit, type ExternalProvider, type ProviderStatus } from "./types.ts";

const BUILTINS: Map<string, ExternalProvider> = new Map(
  [searchgalProvider, pansouProvider, searxngProvider].map((p) => [p.id, p]),
);

/** 缓存有效期：热门关键词不必每次打上游。0 表示禁用缓存。 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_HITS = 120;
/** 单次外部检索总体截止时间（毫秒），防止多入口串行重试拖延至 75s+ 并确保 SSE 干净收尾。 */
export const DEFAULT_SEARCH_DEADLINE_MS = 45_000;

type ProviderRow = {
  id: string;
  label: string;
  builtin: number;
  enabled: number;
  config: string;
  sort: number;
};

export type ExternalEvent =
  | { type: "provider"; value: ProviderStatus }
  | { type: "done"; providers: number; hits: number; existing: number };

function hashConfig(obj: unknown): string {
  const s = JSON.stringify(obj, Object.keys((obj ?? {}) as Record<string, unknown>).sort());
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function parseConfig(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 表里的启用行 → 可执行 provider。builtin 行必须有对应的代码实现，否则跳过。 */
export function listProviders(): { provider: ExternalProvider; timeoutMs: number; config: Record<string, unknown> }[] {
  const rows = all<ProviderRow>("SELECT id, label, builtin, enabled, config, sort FROM external_providers WHERE enabled = 1 ORDER BY sort, id");
  const out: { provider: ExternalProvider; timeoutMs: number; config: Record<string, unknown> }[] = [];
  for (const row of rows) {
    const cfg = parseConfig(row.config);
    if (row.builtin) {
      const impl = BUILTINS.get(row.id);
      if (!impl) continue;
      out.push({
        provider: impl,
        timeoutMs: Number(cfg.timeoutMs ?? impl.defaults?.timeoutMs ?? 12_000) || 12_000,
        config: cfg,
      });
    } else {
      out.push({
        provider: createGenericProvider({ id: row.id, label: row.label, timeoutMs: 0, config: cfg }),
        timeoutMs: Number(cfg.timeoutMs ?? 10_000) || 10_000,
        config: cfg,
      });
    }
  }
  return out;
}

function readCache(provider: string, qKey: string): { hits: ExternalHit[]; fetchedAt: string } | null {
  const row = all<{ hits: string; fetched_at: string }>(
    "SELECT hits, fetched_at FROM external_cache WHERE provider = ? AND q_key = ?",
    provider,
    qKey,
  )[0];
  if (!row) return null;
  const age = Date.now() - new Date(row.fetched_at).getTime();
  if (!Number.isFinite(age) || age > CACHE_TTL_MS) return null;
  try {
    const hits = JSON.parse(row.hits) as ExternalHit[];
    return Array.isArray(hits) ? { hits, fetchedAt: row.fetched_at } : null;
  } catch {
    return null;
  }
}

function writeCache(provider: string, qKey: string, hits: ExternalHit[]): void {
  try {
    // 共享缓存永不落库视图相关的 existingItemId，每次读取均按当前访问者可见性现算
    const sanitized = hits.map(({ existingItemId: _omit, ...rest }) => rest);
    run(
      "INSERT OR REPLACE INTO external_cache (provider, q_key, hits, fetched_at) VALUES (?, ?, ?, ?)",
      provider,
      qKey,
      JSON.stringify(sanitized),
      new Date().toISOString(),
    );
  } catch {
    /* 缓存写失败不影响返回 */
  }
}

/** 外部链接命中库内条目时回填 id —— 这是两条通路唯一允许的交叉点（严格受当前视角可见性约束）。 */
function attachExisting(hits: ExternalHit[], visibility?: VisibilityPolicy): number {
  for (const hit of hits) hit.existingItemId = null;
  const keys = hits.map((h) => urlKey(h.url)).filter((k) => k.length >= 6);
  if (!keys.length) return 0;
  const uniq = [...new Set(keys)];
  const marks = uniq.map(() => "?").join(",");
  const effectiveVis = visibility
    ? withActiveOnly(visibility)
    : resolveVisibility({ publicMode: false, userId: null, requireActiveOnly: true });
  const { where: visWhere, params: visParams } = visibilitySql(effectiveVis);
  const rows = all<{ id: number; url_key: string }>(
    `SELECT id, url_key FROM items WHERE ${visWhere.join(" AND ")} AND url_key IN (${marks})`,
    ...visParams,
    ...uniq,
  );
  if (!rows.length) return 0;
  const byKey = new Map(rows.map((r) => [r.url_key, r.id]));
  let found = 0;
  for (const hit of hits) {
    const id = byKey.get(urlKey(hit.url));
    hit.existingItemId = id ?? null;
    if (id) found += 1;
  }
  return found;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const toError = () => (signal.reason instanceof Error ? signal.reason : new Error("外部检索超时"));
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(toError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

/**
 * 并发跑所有启用的源，谁先完成谁先 emit（SSE 逐帧），单源失败只标该源。
 * 每个源各自 createHttp：createHttp 内的 gap 是串行的，共用一个 client 会把并发扇出变成排队。
 */
export async function searchExternal(
  opts: {
    query: string;
    limit?: number;
    providerIds?: string[];
    skipCache?: boolean;
    deadlineMs?: number;
    signal?: AbortSignal;
    visibility?: VisibilityPolicy;
  },
  emit: (ev: ExternalEvent) => Promise<void> | void,
): Promise<void> {
  const query = opts.query.trim();
  if (!query) return;
  const all_ = listProviders().filter((p) => !opts.providerIds?.length || opts.providerIds.includes(p.provider.id));
  if (!all_.length) {
    if (!opts.signal?.aborted) await emit({ type: "done", providers: 0, hits: 0, existing: 0 });
    return;
  }

  const totalLimit = Math.min(Math.max(opts.limit ?? MAX_HITS, 1), MAX_HITS);
  const perProvider = Math.min(Math.max(Math.ceil(totalLimit / all_.length), 5), 30);
  const qKey = `${query.toLowerCase()}|${all_.map((p) => p.provider.id + hashConfig(p.config)).join(",")}`;
  const deadlineMs = Math.max(1, opts.deadlineMs ?? DEFAULT_SEARCH_DEADLINE_MS);

  const deadlineController = new AbortController();
  const timer = setTimeout(() => {
    if (!deadlineController.signal.aborted) deadlineController.abort(new Error("外部检索超时"));
  }, deadlineMs);
  const onCallerAbort = () => {
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(opts.signal?.reason ?? new Error("外部检索已取消"));
    }
  };
  if (opts.signal) {
    if (opts.signal.aborted) onCallerAbort();
    else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  let hitCount = 0;
  let existingCount = 0;

  try {
    await Promise.all(
      all_.map(async ({ provider, timeoutMs, config: cfg }) => {
        const started = Date.now();
        let status: ProviderStatus;
        const cached = opts.skipCache ? null : readCache(provider.id, qKey);
        if (cached) {
          const existing = attachExisting(cached.hits, opts.visibility);
          hitCount += cached.hits.length;
          existingCount += existing;
          if (!opts.signal?.aborted) {
            await emit({
              type: "provider",
              value: {
                provider: provider.id,
                label: provider.label,
                ok: true,
                hits: cached.hits,
                cached: true,
                elapsedMs: Date.now() - started,
              },
            });
          }
          return;
        }
        try {
          const effectiveTimeout = Math.max(1, Math.min(timeoutMs, deadlineMs));
          const http = createHttp({
            proxy: config.httpsProxy || config.httpProxy,
            timeoutMs: effectiveTimeout,
            gapMs: 0,
            signal: deadlineController.signal,
            egressGuard: true,
          });
          const hits = await raceWithSignal(
            provider.search({
              query,
              limit: perProvider,
              config: cfg,
              timeoutMs: effectiveTimeout,
              signal: deadlineController.signal,
              http,
              log: () => {},
            }),
            deadlineController.signal,
          );
          const trimmed = hits.slice(0, perProvider);
          writeCache(provider.id, qKey, trimmed);
          const existing = attachExisting(trimmed, opts.visibility);
          hitCount += trimmed.length;
          existingCount += existing;
          status = {
            provider: provider.id,
            label: provider.label,
            ok: true,
            hits: trimmed,
            elapsedMs: Date.now() - started,
          };
        } catch (err) {
          status = {
            provider: provider.id,
            label: provider.label,
            ok: false,
            hits: [],
            error: err instanceof Error ? err.message : String(err),
            elapsedMs: Date.now() - started,
          };
        }
        if (!opts.signal?.aborted) await emit({ type: "provider", value: status });
      }),
    );

    if (!opts.signal?.aborted) {
      await emit({ type: "done", providers: all_.length, hits: hitCount, existing: existingCount });
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/** 管理面板用：列出全部源（含未启用），绝不暴露 config 原文里的 token 之外的敏感项由调用方决定。 */
export function listProviderRows(): (ProviderRow & { configParsed: Record<string, unknown> })[] {
  return all<ProviderRow>("SELECT id, label, builtin, enabled, config, sort FROM external_providers ORDER BY sort, id").map(
    (r) => ({ ...r, configParsed: parseConfig(r.config) }),
  );
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * 新增或更新一个源。
 * 内置插件（有代码实现）只允许改启停与 config —— label 和实现都归代码，
 * 否则表里的 label 会和 BUILTINS 里的对不上，排查时先怀疑人生。
 */
export function saveProvider(input: { id: string; label?: string; enabled?: boolean; config?: Record<string, unknown> }): void {
  const id = input.id.trim().toLowerCase();
  if (!ID_RE.test(id)) throw new Error("id 只能是小写字母/数字/-/_，长度 2-32");
  const enabled = input.enabled === false ? 0 : 1;
  const cfg = input.config && typeof input.config === "object" && !Array.isArray(input.config) ? input.config : {};
  const json = JSON.stringify(cfg);
  const existing = all<{ builtin: number; label: string }>("SELECT builtin, label FROM external_providers WHERE id = ?", id)[0];
  if (existing?.builtin) {
    run("UPDATE external_providers SET enabled = ?, config = ? WHERE id = ?", enabled, json, id);
    return;
  }
  const label = pickStr(input.label, 80) || existing?.label || id;
  if (existing) {
    run("UPDATE external_providers SET label = ?, enabled = ?, config = ? WHERE id = ?", label, enabled, json, id);
    return;
  }
  run(
    "INSERT INTO external_providers (id, label, builtin, enabled, config, sort, created_at) VALUES (?,?,0,?,?,?,?)",
    id,
    label,
    enabled,
    json,
    100,
    new Date().toISOString(),
  );
}

export function deleteProvider(id: string): boolean {
  const row = all<{ builtin: number }>("SELECT builtin FROM external_providers WHERE id = ?", id)[0];
  if (!row) return false;
  if (row.builtin) throw new Error("内置插件不能删除，只能停用");
  run("DELETE FROM external_providers WHERE id = ?", id);
  run("DELETE FROM external_cache WHERE provider = ?", id);
  return true;
}

/** 导出时清空凭据：导出的目的是分享源定义，不是分享你的 token。 */
function scrubSecrets(cfg: Record<string, unknown>): Record<string, unknown> {
  const out = { ...cfg };
  if ("token" in out) out.token = "";
  const headers = out.headers;
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    const clean: Record<string, unknown> = { ...(headers as Record<string, unknown>) };
    for (const key of Object.keys(clean)) {
      if (/^(authorization|cookie|x-api-key|api-key)$/i.test(key)) clean[key] = "";
    }
    out.headers = clean;
  }
  return out;
}

export type ProviderShare = { id: string; label: string; config: Record<string, unknown> };

export function exportProvider(id: string): ProviderShare | null {
  const row = all<{ id: string; label: string; config: string }>(
    "SELECT id, label, config FROM external_providers WHERE id = ?",
    id,
  )[0];
  if (!row) return null;
  return { id: row.id, label: row.label, config: scrubSecrets(parseConfig(row.config)) };
}

export function exportAllProviders(): { version: 1; sources: ProviderShare[] } {
  const rows = all<{ id: string; label: string; config: string }>(
    "SELECT id, label, config FROM external_providers WHERE enabled = 1 ORDER BY sort, id",
  );
  return {
    version: 1,
    sources: rows.map((r) => ({ id: r.id, label: r.label, config: scrubSecrets(parseConfig(r.config)) })),
  };
}

/**
 * 导入源定义。接受三种形态：
 *   1. 单源对象 { id, label, config }
 *   2. 索引 { sources: [...] }
 *   3. 摊平的配置式源 { id, label, url, listPath, fieldMap }（方便手写和分享）
 * 内置 id 一律跳过 —— 那些的实现在代码里，覆盖 config 只会让人以为换了实现。
 */
export function importProviders(input: unknown): { imported: number; skipped: { id: string; reason: string }[] } {
  const list = Array.isArray(input)
    ? input
    : input && typeof input === "object" && Array.isArray((input as { sources?: unknown }).sources)
      ? ((input as { sources: unknown[] }).sources)
      : [input];

  let imported = 0;
  const skipped: { id: string; reason: string }[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      skipped.push({ id: "?", reason: "不是对象" });
      continue;
    }
    const item = raw as Record<string, unknown>;
    const id = pickStr(item.id, 32).toLowerCase();
    if (!id) {
      skipped.push({ id: "?", reason: "缺少 id" });
      continue;
    }
    if (BUILTINS.has(id)) {
      skipped.push({ id, reason: "内置插件由代码实现，导入会被忽略" });
      continue;
    }
    // 摊平写法：除了 id/label/config 之外的键都当成 config 的一部分
    const { id: _id, label: _label, config: _config, ...rest } = item;
    const config =
      _config && typeof _config === "object" && !Array.isArray(_config)
        ? { ...(rest as Record<string, unknown>), ...(_config as Record<string, unknown>) }
        : (rest as Record<string, unknown>);
    try {
      saveProvider({ id, label: pickStr(_label, 80) || id, enabled: true, config });
      imported += 1;
    } catch (err) {
      skipped.push({ id, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { imported, skipped };
}

export type CatalogStatus = CatalogEntry & { installed: boolean; enabled: boolean; needsSetup: boolean };

/** 商店目录 + 本机安装状态。needsSetup 表示「需要自建服务但还没填 baseUrl」。 */
export function catalogWithStatus(): CatalogStatus[] {
  const rows = all<{ id: string; enabled: number; config: string }>(
    "SELECT id, enabled, config FROM external_providers",
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return CATALOG.map((entry) => {
    const row = byId.get(entry.id);
    const cfg = row ? parseConfig(row.config) : {};
    const hasBase = Boolean(pickStr(cfg.baseUrl));
    return {
      ...entry,
      installed: Boolean(row),
      enabled: row?.enabled === 1,
      needsSetup: Boolean(entry.selfHosted) && !hasBase,
    };
  });
}

/**
 * 一键安装：写入源定义并启用。
 * 已存在时保留用户当前配置（baseUrl / token 之类填过就别清），只补目录里的缺省键。
 * 需自建且还没填地址的，装进来但保持停用，免得每次搜索都刷一条错误。
 */
export function installCatalogEntry(id: string): { installed: boolean; needsSetup: boolean; message: string } {
  const entry = findCatalogEntry(id);
  if (!entry) throw new Error("商店里没有这个源");
  const existing = all<{ config: string }>("SELECT config FROM external_providers WHERE id = ?", id)[0];
  const merged = { ...entry.config, ...(existing ? parseConfig(existing.config) : {}) };
  const needsSetup = Boolean(entry.selfHosted) && !pickStr(merged.baseUrl);
  saveProvider({ id, label: entry.name, enabled: !needsSetup, config: merged });
  return {
    installed: true,
    needsSetup,
    message: needsSetup ? "已添加，填好实例地址后启用" : "已安装并启用",
  };
}

/** 连通性自检：用当前配置真跑一次查询，失败把原因带回来。 */
export async function testProvider(id: string): Promise<{ ok: boolean; hits: number; elapsedMs: number; error?: string }> {
  const row = all<{ id: string; label: string; builtin: number; config: string }>(
    "SELECT id, label, builtin, config FROM external_providers WHERE id = ?",
    id,
  )[0];
  if (!row) throw new Error("源不存在");
  const cfg = parseConfig(row.config);
  const provider = row.builtin
    ? BUILTINS.get(id)
    : createGenericProvider({ id: row.id, label: row.label, timeoutMs: 0, config: cfg });
  if (!provider) throw new Error("内置实现缺失，镜像版本可能过旧");

  const timeoutMs = Number(cfg.timeoutMs ?? provider.defaults?.timeoutMs ?? 12_000) || 12_000;
  const started = Date.now();
  try {
    const http = createHttp({ proxy: config.httpsProxy || config.httpProxy, timeoutMs, gapMs: 0, egressGuard: true });
    const hits = await provider.search({
      query: pickStr(cfg.testQuery) || "test",
      limit: 5,
      config: cfg,
      timeoutMs,
      http,
      log: () => {},
    });
    return { ok: true, hits: hits.length, elapsedMs: Date.now() - started };
  } catch (err) {
    return { ok: false, hits: 0, elapsedMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
  }
}
