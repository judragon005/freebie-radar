import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsImport } from "tsx/esm/api";
import { readSearchState, readTab, searchUrl, tabUrl } from "../src/web/src/lib/navigation.ts";
import {
  INITIAL_EXTERNAL_SEARCH_STATE,
  isExternalSearchRunning,
  reduceExternalSearchEvent,
  subscribeExternalSearch,
  type ExternalSearchState,
  type ExternalStatus,
} from "../src/web/src/lib/useExternalSearch.ts";

test("导航同步保留 #search?q=&sources= 查询参数，切去其他页签时正常替换", () => {
  const hash = "#search?q=clannad&sources=searchgal,pansou";
  assert.equal(readTab(hash), "search");
  assert.deepEqual(readSearchState(hash), { q: "clannad", sources: ["searchgal", "pansou"] });

  // 停留在外部检索页时，同步 search/workspace 必须保留既有 #search?... 参数
  assert.equal(
    tabUrl("/", "?workspace=site", "search", hash),
    "/?workspace=site#search?q=clannad&sources=searchgal,pansou",
  );
  assert.equal(
    tabUrl("/", "", "search", hash),
    "/#search?q=clannad&sources=searchgal,pansou",
  );

  // 从其他页签首次切入 search，或从 search 切往其他页签，不得残留旧参数
  assert.equal(tabUrl("/", "", "search", "#hot"), "/#search");
  assert.equal(tabUrl("/", "", "hot", hash), "/#hot");
  assert.equal(tabUrl("/", "?preset=free", "feed", hash), "/?preset=free");

  // searchUrl 往返一致
  const rebuilt = searchUrl("/", "", "clannad", ["searchgal", "pansou"]);
  assert.equal(rebuilt, "/#search?q=clannad&sources=searchgal%2Cpansou");
  assert.deepEqual(readSearchState(rebuilt.slice(rebuilt.indexOf("#"))), { q: "clannad", sources: ["searchgal", "pansou"] });
});

test("SSE 纯状态机：provider 合并去重、done 收尾、done 后断线不误报、坏帧忽略", () => {
  const s1: ExternalStatus = { provider: "searchgal", label: "SearchGal", ok: true, hits: [], elapsedMs: 120 };
  const s1Updated: ExternalStatus = {
    provider: "searchgal",
    label: "SearchGal",
    ok: true,
    hits: [{ title: "Clannad", url: "https://example.com/1", provider: "searchgal", providerLabel: "SearchGal", existingItemId: 7 }],
    elapsedMs: 140,
  };

  assert.equal(isExternalSearchRunning("clannad", INITIAL_EXTERNAL_SEARCH_STATE), true);
  assert.equal(isExternalSearchRunning("   ", INITIAL_EXTERNAL_SEARCH_STATE), false);

  // 畸形 JSON 不崩不关连接
  const bad = reduceExternalSearchEvent(INITIAL_EXTERNAL_SEARCH_STATE, { kind: "message", data: "{not-json" });
  assert.equal(bad.close, false);
  assert.deepEqual(bad.state, INITIAL_EXTERNAL_SEARCH_STATE);

  // provider 到达与同 provider 覆盖
  const r1 = reduceExternalSearchEvent(INITIAL_EXTERNAL_SEARCH_STATE, {
    kind: "message",
    data: JSON.stringify({ type: "provider", value: s1 }),
  });
  assert.equal(r1.close, false);
  assert.equal(r1.state.statuses.length, 1);

  const r2 = reduceExternalSearchEvent(r1.state, {
    kind: "message",
    data: JSON.stringify({ type: "provider", value: s1Updated }),
  });
  assert.equal(r2.close, false);
  assert.equal(r2.state.statuses.length, 1);
  assert.equal(r2.state.statuses[0]!.hits.length, 1);
  assert.equal(isExternalSearchRunning("clannad", r2.state), true);

  // done 完成并关闭连接
  const r3 = reduceExternalSearchEvent(r2.state, {
    kind: "message",
    data: JSON.stringify({ type: "done", providers: 1, hits: 1, existing: 1 }),
  });
  assert.equal(r3.close, true);
  assert.deepEqual(r3.state.done, { providers: 1, hits: 1, existing: 1 });
  assert.equal(r3.state.error, null);
  assert.equal(isExternalSearchRunning("clannad", r3.state), false);

  // done 之后服务端关流触发的连接错误不得覆盖 done 或写入空错
  const r4 = reduceExternalSearchEvent(r3.state, { kind: "error" });
  assert.equal(r4.close, true);
  assert.equal(r4.state.error, null);
  assert.deepEqual(r4.state.done, { providers: 1, hits: 1, existing: 1 });
});

test("SSE 订阅同时处理具名 event:error 载荷、匿名 error 帧与连接中断，收到错误立即停转并关连接", () => {
  // 1. 具名 SSE `event: error` + JSON payload（通过 addEventListener("error") 派发 MessageEvent）
  const namedTarget = new EventTarget() as EventTarget & { close(): void; closed: boolean };
  namedTarget.closed = false;
  namedTarget.close = () => { namedTarget.closed = true; };
  let namedState: ExternalSearchState = INITIAL_EXTERNAL_SEARCH_STATE;
  const unsub1 = subscribeExternalSearch(namedTarget, (next) => { namedState = next; });

  namedTarget.dispatchEvent(new MessageEvent("error", { data: JSON.stringify({ error: "外部检索超时" }) }));
  assert.equal(namedState.error, "外部检索超时");
  assert.equal(isExternalSearchRunning("gal", namedState), false);
  assert.equal(namedTarget.closed, true);
  // 关流后若再收到无 data 的 error 事件，已记录的明确错误不得被冲掉
  namedTarget.dispatchEvent(new Event("error"));
  assert.equal(namedState.error, "外部检索超时");
  unsub1();

  // 2. 匿名 message 帧里的 type: "error"
  const anonTarget = new EventTarget() as EventTarget & { close(): void; closed: boolean };
  anonTarget.closed = false;
  anonTarget.close = () => { anonTarget.closed = true; };
  let anonState: ExternalSearchState = INITIAL_EXTERNAL_SEARCH_STATE;
  const unsub2 = subscribeExternalSearch(anonTarget, (next) => { anonState = next; });

  anonTarget.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "error", error: "限流触发" }) }));
  assert.equal(anonState.error, "限流触发");
  assert.equal(isExternalSearchRunning("gal", anonState), false);
  assert.equal(anonTarget.closed, true);
  unsub2();

  // 3. 无 data 的连接中断：error 置空串由 UI 翻译，立即停转关连接
  const dropTarget = new EventTarget() as EventTarget & { close(): void; closed: boolean };
  dropTarget.closed = false;
  dropTarget.close = () => { dropTarget.closed = true; };
  let dropState: ExternalSearchState = INITIAL_EXTERNAL_SEARCH_STATE;
  const unsub3 = subscribeExternalSearch(dropTarget, (next) => { dropState = next; });

  dropTarget.dispatchEvent(new Event("error"));
  assert.equal(dropState.error, "");
  assert.equal(isExternalSearchRunning("gal", dropState), false);
  assert.equal(dropTarget.closed, true);
  unsub3();
});

test("SearchPage 四种状态渲染互斥正确：进行中、已完成含库内已有与重查、查无结果、错误", async () => {
  const { SearchPage } = (await tsImport(
    "../src/web/src/components/SearchPage.tsx",
    import.meta.url,
  )) as typeof import("../src/web/src/components/SearchPage.tsx");

  const statusWithHits: ExternalStatus = {
    provider: "searchgal",
    label: "SearchGal",
    ok: true,
    hits: [
      { title: "Clannad Full Voice", url: "https://example.com/clannad", provider: "searchgal", providerLabel: "SearchGal", existingItemId: 42 },
    ],
    elapsedMs: 120,
  };
  const statusSecond: ExternalStatus = {
    provider: "pansou",
    label: "PanSou",
    ok: true,
    hits: [
      { title: "Clannad OST", url: "https://example.com/ost", provider: "pansou", providerLabel: "PanSou" },
    ],
    elapsedMs: 210,
  };
  const statusEmpty: ExternalStatus = {
    provider: "searchgal",
    label: "SearchGal",
    ok: true,
    hits: [],
    elapsedMs: 90,
  };

  // 1. 进行中：展示加载进度，不展示完毕摘要栏或重查按钮
  const runningHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "clannad",
      initialSources: [],
      searchState: { statuses: [statusWithHits], done: null, error: null, running: true },
    }),
  );
  assert.match(runningHtml, /animate-spin/);
  assert.match(runningHtml, /已完成 1\/1 个源/);
  assert.match(runningHtml, /1 条结果/);
  assert.doesNotMatch(runningHtml, /重新查询/);
  assert.doesNotMatch(runningHtml, /这些源都没有找到这个关键词/);

  // 2. 已完成（含命中与库内已有）：隐藏转圈，呈现完毕摘要列、库内已有数与「重新查询」按钮
  const finishedHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "clannad",
      initialSources: [],
      searchState: {
        statuses: [statusWithHits, statusSecond],
        done: { providers: 2, hits: 2, existing: 1 },
        error: null,
        running: false,
      },
    }),
  );
  assert.doesNotMatch(finishedHtml, /animate-spin/);
  assert.match(finishedHtml, /已完成 2\/2 个源/);
  assert.match(finishedHtml, /2 条结果/);
  assert.match(finishedHtml, /1 条库内已有/);
  assert.match(finishedHtml, /重新查询/);
  assert.match(finishedHtml, /Clannad Full Voice/);
  assert.match(finishedHtml, /1 条结果已在库内，标绿置顶/);

  // 3. 查无结果：显示完毕摘要、重查按钮与无结果提示；0 启用源时提示无可用来源
  const emptyHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "notfound",
      initialSources: [],
      searchState: {
        statuses: [statusEmpty],
        done: { providers: 1, hits: 0, existing: 0 },
        error: null,
        running: false,
      },
    }),
  );
  assert.doesNotMatch(emptyHtml, /animate-spin/);
  assert.match(emptyHtml, /已完成 1\/1 个源/);
  assert.match(emptyHtml, /0 条结果/);
  assert.match(emptyHtml, /重新查询/);
  assert.match(emptyHtml, /这些源都没有找到这个关键词/);

  const noSourceHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "notfound",
      initialSources: [],
      searchState: {
        statuses: [],
        done: { providers: 0, hits: 0, existing: 0 },
        error: null,
        running: false,
      },
    }),
  );
  assert.match(noSourceHtml, /外部检索没有可用来源/);

  // 4. 错误态：具名错误文案、断线空错回落文案，以及已有部分源状态后的错误都清晰显示
  const namedErrorHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "clannad",
      initialSources: [],
      searchState: { statuses: [], done: null, error: "外部检索超时", running: false },
    }),
  );
  assert.doesNotMatch(namedErrorHtml, /animate-spin/);
  assert.match(namedErrorHtml, /外部检索超时/);
  assert.doesNotMatch(namedErrorHtml, /外部检索没有可用来源/);

  const dropErrorHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "clannad",
      initialSources: [],
      searchState: { statuses: [], done: null, error: "", running: false },
    }),
  );
  assert.match(dropErrorHtml, /外部检索连接中断/);
  assert.doesNotMatch(dropErrorHtml, /外部检索没有可用来源/);

  const partialErrorHtml = renderToStaticMarkup(
    createElement(SearchPage, {
      initialQuery: "clannad",
      initialSources: [],
      searchState: { statuses: [statusEmpty], done: null, error: "上游流中断", running: false },
    }),
  );
  assert.match(partialErrorHtml, /上游流中断/);
  assert.doesNotMatch(partialErrorHtml, /这些源都没有找到这个关键词/);
});
