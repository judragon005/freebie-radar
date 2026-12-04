export const TABS = ["feed", "hot", "digest", "search", "me", "rules", "push", "ai", "ops", "site", "admin"] as const;
export type Tab = typeof TABS[number];
export type WorkspaceScope = "personal" | "site";

export function readTab(hash: string): Tab {
  // #search?q=xxx 这种带参数的 tab 也要认得，问号后是页面自己的状态
  const value = hash.replace(/^#/, "").split("?")[0];
  return TABS.includes(value as Tab) ? value as Tab : "feed";
}

export function tabUrl(pathname: string, search: string, tab: Tab, currentHash = ""): string {
  if (tab === "feed") return pathname + search;
  if (tab === "search" && readTab(currentHash) === "search") {
    const qIdx = currentHash.indexOf("?");
    if (qIdx !== -1 && qIdx < currentHash.length - 1) {
      return pathname + search + "#search" + currentHash.slice(qIdx);
    }
  }
  return pathname + search + "#" + tab;
}

/** 搜索页的 URL 状态：?q=关键词&sources=a,b，刷新和分享都要能还原。 */
export function readSearchState(hash: string): { q: string; sources: string[] } {
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  const params = new URLSearchParams(query);
  return {
    q: params.get("q") ?? "",
    sources: (params.get("sources") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

export function searchUrl(pathname: string, search: string, q: string, sources: string[]): string {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (sources.length) params.set("sources", sources.join(","));
  const tail = params.toString();
  return pathname + search + "#search" + (tail ? `?${tail}` : "");
}

export function readWorkspaceScope(search: string): WorkspaceScope {
  return new URLSearchParams(search).get("workspace") === "site" ? "site" : "personal";
}

export function configurationScope(requested: WorkspaceScope, publicSite: boolean, signedIn: boolean): WorkspaceScope {
  return publicSite && signedIn ? requested : "site";
}

/** Admin credentials do not silently replace a signed-in user's personal workspace. */
export function configurationBase(requested: WorkspaceScope, publicSite: boolean, signedIn: boolean, adminReady: boolean): "/api" | "/api/me" | null {
  const scope = configurationScope(requested, publicSite, signedIn);
  return scope === "site" ? adminReady ? "/api" : null : signedIn ? "/api/me" : null;
}
