import { useEffect, useMemo, useRef, useState } from "react";
import { Globe, Loader2, Search, X } from "lucide-react";
import { ExternalProviderBlock } from "./ExternalHitList.tsx";
import { t } from "../lib/i18n.ts";
import { searchUrl } from "../lib/navigation.ts";
import { useExternalSearch, type ExternalDone, type ExternalStatus } from "../lib/useExternalSearch.ts";

type ProviderRow = { id: string; label: string; builtin: boolean; enabled: boolean };

export type SearchPageStateOverride = {
  statuses: ExternalStatus[];
  done: ExternalDone | null;
  error: string | null;
  running: boolean;
};

const RECENT_KEY = "radar-external-recent";
const RECENT_MAX = 8;

function readRecent(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function pushRecent(word: string): string[] {
  const next = [word, ...readRecent().filter((v) => v !== word)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式忽略 */
  }
  return next;
}

/**
 * 独立的「外部资源检索」页。跟搜索框旁的抽屉是同一套来源与渲染，区别在于：
 * 这里没有"当前列表"的上下文，是一个可以空手进来找东西的入口，
 * 状态挂在 URL 上（#search?q=&sources=），刷新和分享都能还原。
 */
export function SearchPage({
  initialQuery,
  initialSources,
  searchState,
}: {
  initialQuery: string;
  initialSources: string[];
  searchState?: SearchPageStateOverride;
}) {
  const [input, setInput] = useState(initialQuery);
  const [submitted, setSubmitted] = useState(initialQuery.trim());
  const [sources, setSources] = useState<string[]>(initialSources);
  const [nonce, setNonce] = useState(0);
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [recent, setRecent] = useState<string[]>(() => readRecent());
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    fetch("/api/external/providers")
      .then((r) => (r.ok ? r.json() : { providers: [] }))
      .then((d: { providers?: ProviderRow[] }) => setProviders(d.providers ?? []))
      .catch(() => setProviders([]));
  }, []);

  useEffect(() => {
    if (submitted) setRecent(pushRecent(submitted));
  }, [submitted]);

  const enabled = useMemo(() => (providers ?? []).filter((p) => p.enabled), [providers]);
  const liveSearch = useExternalSearch(searchState ? "" : submitted, { providers: sources, nonce });
  const { statuses, done, error, running } = searchState ?? liveSearch;

  function submit(next: string, nextSources: string[] = sources) {
    const word = next.trim();
    setSubmitted(word);
    setInput(word);
    setNonce((n) => n + 1);
    history.replaceState(null, "", searchUrl(location.pathname, location.search, word, nextSources));
  }

  function toggleSource(id: string) {
    const next = sources.includes(id) ? sources.filter((s) => s !== id) : [...sources, id];
    setSources(next);
    if (submitted) history.replaceState(null, "", searchUrl(location.pathname, location.search, submitted, next));
  }

  const total = statuses.reduce((n, s) => n + s.hits.length, 0);
  const finished = done !== null || error !== null;

  return (
    <div className="mx-auto max-w-[900px] space-y-4 px-1 py-2">
      <header>
        <h1 className="flex items-center gap-2 text-[18px] font-semibold text-ink-950">
          <Globe size={18} className="text-accent" />
          {t("外部资源检索")}
        </h1>
        <p className="mt-1 text-[12px] leading-5 text-ink-500">
          {t("跨第三方站点直接找资源。结果未经验证，不进时间线、不进推送，也不参与打分。")}
        </p>
      </header>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(input);
        }}
        className="panel flex items-center gap-2 p-2"
      >
        <Search size={15} className="ml-1 shrink-0 text-ink-400" />
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t("搜 galgame、网盘资源、网页线索…")}
          className="min-w-0 flex-1 bg-transparent py-1.5 text-[14px] text-ink-950 outline-none placeholder:text-ink-400"
          autoFocus
        />
        {input ? (
          <button
            type="button"
            onClick={() => {
              setInput("");
              inputRef.current?.focus();
            }}
            className="shrink-0 rounded p-1 text-ink-400 hover:bg-ink-100"
            title={t("清空")}
          >
            <X size={13} />
          </button>
        ) : null}
        <button
          type="submit"
          className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
        >
          {t("搜索")}
        </button>
      </form>

      {enabled.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-ink-400">{t("来源")}</span>
          <button
            type="button"
            onClick={() => {
              setSources([]);
              if (submitted) history.replaceState(null, "", searchUrl(location.pathname, location.search, submitted, []));
            }}
            className={
              "rounded-full border px-2 py-0.5 transition-colors " +
              (sources.length === 0 ? "border-accent bg-accent/10 text-accent" : "border-ink-200 text-ink-500 hover:border-accent")
            }
          >
            {t("全部")}
          </button>
          {enabled.map((p) => {
            const on = sources.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => toggleSource(p.id)}
                className={
                  "rounded-full border px-2 py-0.5 transition-colors " +
                  (on ? "border-accent bg-accent/10 text-accent" : "border-ink-200 text-ink-500 hover:border-accent")
                }
              >
                {p.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {running ? (
        <div className="flex items-center gap-2 text-[11px] text-ink-400">
          <Loader2 size={12} className="animate-spin text-accent" />
          {t("已完成 {n}/{m} 个源", { n: statuses.length, m: Math.max(done?.providers ?? statuses.length, statuses.length) })}
          {total > 0 ? ` · ${t("{n} 条结果", { n: total })}` : ""}
        </div>
      ) : null}

      {finished && statuses.length ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-ink-200 pt-2 text-[11px] text-ink-400">
          <span>{t("已完成 {n}/{m} 个源", { n: statuses.length, m: done?.providers ?? statuses.length })}</span>
          <span>·</span>
          <span>{t("{n} 条结果", { n: total })}</span>
          {done && done.existing > 0 ? <span className="text-emerald-700">· {t("{n} 条库内已有", { n: done.existing })}</span> : null}
          <button
            type="button"
            onClick={() => submit(submitted, sources)}
            className="ml-auto rounded px-1.5 py-0.5 text-ink-500 transition-colors hover:text-accent"
          >
            {t("重新查询")}
          </button>
        </div>
      ) : null}

      {statuses.length ? (
        <div className="space-y-4">
          {statuses.map((status) => (
            <ExternalProviderBlock key={status.provider} status={status} collapsedSize={8} />
          ))}
        </div>
      ) : null}

      {!submitted ? (
        <div className="space-y-3">
          {recent.length ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-ink-400">{t("最近搜索")}</span>
              {recent.map((word) => (
                <button
                  key={word}
                  type="button"
                  onClick={() => submit(word)}
                  className="rounded-full border border-ink-200 px-2 py-0.5 text-ink-600 transition-colors hover:border-accent hover:text-accent"
                >
                  {word}
                </button>
              ))}
            </div>
          ) : null}
          <p className="panel px-4 py-6 text-center text-[12px] text-ink-400">
            {enabled.length ? t("输入关键词，并发查询上面这些来源。") : t("还没有启用任何外部源 —— 到「管理区 → 数据源运维 → 外部检索源」里启用一个。")}
          </p>
        </div>
      ) : null}

      {done !== null && error === null && total === 0 && statuses.length > 0 ? (
        <p className="py-4 text-center text-[12px] text-ink-400">{t("这些源都没有找到这个关键词")}</p>
      ) : null}

      {error !== null ? (
        <p className="py-4 text-center text-[12px] text-red-600">
          {error || t("外部检索连接中断：可能过于频繁，或外部源当前不可用")}
        </p>
      ) : null}

      {done !== null && error === null && statuses.length === 0 ? (
        <p className="py-4 text-center text-[12px] text-red-600">{t("外部检索没有可用来源")}</p>
      ) : null}

      {done && done.existing > 0 ? (
        <p className="text-center text-[11px] text-emerald-700">{t("{n} 条结果已在库内，标绿置顶", { n: done.existing })}</p>
      ) : null}
    </div>
  );
}
