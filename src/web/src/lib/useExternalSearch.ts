import { useEffect, useRef, useState } from "react";

/* 错误统一用空串表示「连接断了、拿不到原因」，由 UI 翻成当地语言，别在这里写死文案 */

export type ExternalHit = {
  title: string;
  url: string;
  summary?: string | null;
  imageUrl?: string | null;
  publishedAt?: string | null;
  tags?: string[];
  extractCode?: string | null;
  size?: string | null;
  provider: string;
  providerLabel: string;
  existingItemId?: number | null;
};

export type ExternalStatus = {
  provider: string;
  label: string;
  ok: boolean;
  hits: ExternalHit[];
  error?: string;
  cached?: boolean;
  elapsedMs?: number;
};

export type ExternalDone = { providers: number; hits: number; existing: number };

export type ExternalSearchState = {
  statuses: ExternalStatus[];
  done: ExternalDone | null;
  error: string | null;
};

export type ExternalSseAction =
  | { kind: "message"; data: string }
  | { kind: "error"; data?: string | null };

export type ExternalEventSourceLike = {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  close(): void;
};

export const INITIAL_EXTERNAL_SEARCH_STATE: ExternalSearchState = {
  statuses: [],
  done: null,
  error: null,
};

export function isExternalSearchRunning(query: string, state: ExternalSearchState): boolean {
  return Boolean(query.trim()) && state.done === null && state.error === null;
}

/** 纯 SSE 帧状态机：统一处理匿名 message、具名 event:error 载荷与断线收尾。 */
export function reduceExternalSearchEvent(
  state: ExternalSearchState,
  action: ExternalSseAction,
): { state: ExternalSearchState; close: boolean } {
  if (action.kind === "message") {
    let ev: { type?: string; value?: ExternalStatus; error?: string } & Partial<ExternalDone>;
    try {
      ev = JSON.parse(action.data);
    } catch {
      return { state, close: false };
    }
    if (!ev || typeof ev !== "object") return { state, close: false };
    if (ev.type === "provider" && ev.value) {
      const value = ev.value;
      return {
        state: {
          ...state,
          statuses: [...state.statuses.filter((s) => s.provider !== value.provider), value],
        },
        close: false,
      };
    }
    if (ev.type === "done") {
      return {
        state: {
          ...state,
          done: { providers: ev.providers ?? 0, hits: ev.hits ?? 0, existing: ev.existing ?? 0 },
        },
        close: true,
      };
    }
    if (ev.type === "error") {
      return {
        state: {
          ...state,
          error: typeof ev.error === "string" ? ev.error : "",
        },
        close: true,
      };
    }
    return { state, close: false };
  }

  // 具名 `event: error` 携带字符串载荷时优先提取后端错误文案
  if (typeof action.data === "string") {
    let message = "";
    try {
      const parsed = JSON.parse(action.data) as { error?: unknown };
      message = parsed && typeof parsed === "object" && typeof parsed.error === "string"
        ? parsed.error
        : action.data.trim();
    } catch {
      message = action.data.trim();
    }
    return {
      state: { ...state, error: message },
      close: true,
    };
  }

  // 服务端主动关流或网络断开时：若已完成或已记录具体错误，保持原状态不覆盖
  if (state.done !== null || state.error !== null) {
    return { state, close: true };
  }
  return {
    state: { ...state, error: "" },
    close: true,
  };
}

/** 绑定 EventSource 的匿名 message 与具名/连接 error 监听，返回清理函数。 */
export function subscribeExternalSearch(
  source: ExternalEventSourceLike,
  onUpdate: (state: ExternalSearchState) => void,
): () => void {
  let current = INITIAL_EXTERNAL_SEARCH_STATE;
  let disposed = false;

  const dispatch = (action: ExternalSseAction) => {
    if (disposed) return;
    const next = reduceExternalSearchEvent(current, action);
    if (next.state !== current) {
      current = next.state;
      onUpdate(current);
    }
    if (next.close) source.close();
  };

  const onMessage: EventListener = (event) => {
    const data = "data" in event && typeof (event as MessageEvent).data === "string"
      ? (event as MessageEvent).data
      : "";
    dispatch({ kind: "message", data });
  };

  const onError: EventListener = (event) => {
    const data = "data" in event && typeof (event as MessageEvent).data === "string"
      ? (event as MessageEvent).data
      : undefined;
    dispatch({ kind: "error", data });
  };

  source.addEventListener("message", onMessage);
  source.addEventListener("error", onError);
  return () => {
    disposed = true;
    source.removeEventListener("message", onMessage);
    source.removeEventListener("error", onError);
    source.close();
  };
}

/**
 * 外部检索的 SSE 订阅。
 * 抽屉和独立搜索页共用这一个 hook —— 两边看到的帧语义必须一致，
 * 各写一份迟早会在「谁先关连接」「怎么算完成」上分叉。
 */
export function useExternalSearch(
  query: string,
  opts: { providers?: string[]; skipCache?: boolean; nonce?: number } = {},
): { statuses: ExternalStatus[]; done: ExternalDone | null; error: string | null; running: boolean } {
  const [state, setState] = useState<ExternalSearchState>(INITIAL_EXTERNAL_SEARCH_STATE);
  const providerKey = (opts.providers ?? []).join(",");
  const skipCache = opts.skipCache === true;
  const nonce = opts.nonce ?? 0;
  const startedAt = useRef(0);

  useEffect(() => {
    setState(INITIAL_EXTERNAL_SEARCH_STATE);
    const q = query.trim();
    if (!q) return;
    startedAt.current = Date.now();
    const params = new URLSearchParams({ q });
    if (providerKey) params.set("providers", providerKey);
    if (skipCache) params.set("refresh", "1");

    const es = new EventSource(`/api/external/search?${params.toString()}`);
    return subscribeExternalSearch(es, setState);
  }, [query, providerKey, skipCache, nonce]);

  return {
    statuses: state.statuses,
    done: state.done,
    error: state.error,
    running: isExternalSearchRunning(query, state),
  };
}
