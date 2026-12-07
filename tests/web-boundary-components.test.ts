import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsImport } from "tsx/esm/api";
import type { Item } from "../src/web/src/types.ts";

const { AdminGate } = (await tsImport(
  "../src/web/src/components/AdminGate.tsx",
  import.meta.url,
)) as typeof import("../src/web/src/components/AdminGate.tsx");

const { WorkspaceScopeBar } = (await tsImport(
  "../src/web/src/components/WorkspaceScope.tsx",
  import.meta.url,
)) as typeof import("../src/web/src/components/WorkspaceScope.tsx");

const { ItemClassificationEditor } = (await tsImport(
  "../src/web/src/components/ItemClassificationEditor.tsx",
  import.meta.url,
)) as typeof import("../src/web/src/components/ItemClassificationEditor.tsx");

function extractButtonAttrs(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = html.match(new RegExp(`<button\\b([^>]*)>(?:(?!</button>)[\\s\\S])*${escaped}</button>`));
  assert.ok(match, `预期存在包含「${label}」的 <button> 标签`);
  return match[1] ?? "";
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 101,
    source_id: "epic-free",
    external_id: "ext-101",
    url: "https://example.com/item/101",
    title: "示例游戏限免",
    summary: "测试摘要",
    author: "tester",
    category: "game",
    kind: "deal",
    tags: [],
    codes: [],
    content: null,
    price: 0,
    is_free: 1,
    obtain: "free",
    matched: [],
    score: 80,
    expires_at: null,
    published_at: "2026-06-01T00:00:00.000Z",
    pushed_at: null,
    read: false,
    status: "active",
    starred: false,
    ai: null,
    first_seen_at: "2026-06-01T00:00:00.000Z",
    last_seen_at: "2026-06-01T00:00:00.000Z",
    manualClassification: null,
    ...overrides,
  };
}

describe("AdminGate: 管理区域名准入、校验门禁与密码墙边界", () => {
  const secretChild = createElement("div", { "data-secret": "admin-panel" }, "敏感管理面板");

  test("entryAllowed=false 时显示域名禁入告警且绝不泄露子内容或密码表单", () => {
    const html = renderToStaticMarkup(
      createElement(AdminGate, { protectedMode: true, authChecked: true, entryAllowed: false, children: secretChild }),
    );
    assert.match(html, /role="alert"/);
    assert.match(html, /此域名不开放管理登录/);
    assert.doesNotMatch(html, /敏感管理面板/);
    assert.doesNotMatch(html, /type="password"/);
  });

  test("authChecked=false 时 fail-closed 输出空内容，不提前放行也不显示密码表单", () => {
    const html = renderToStaticMarkup(
      createElement(AdminGate, { protectedMode: false, authChecked: false, entryAllowed: true, children: secretChild }),
    );
    assert.equal(html, "");
    assert.doesNotMatch(html, /敏感管理面板/);
  });

  test("protectedMode=false 且 authChecked=true 时免密直通子内容且不渲染登录横幅", () => {
    const html = renderToStaticMarkup(
      createElement(AdminGate, { protectedMode: false, authChecked: true, entryAllowed: true, children: secretChild }),
    );
    assert.match(html, /敏感管理面板/);
    assert.doesNotMatch(html, /已登录管理区/);
    assert.doesNotMatch(html, /退出登录/);
    assert.doesNotMatch(html, /管理区需要密码/);
  });

  test("protectedMode=true 未鉴权时拦截子内容，渲染密码表单且空输入禁用提交按钮", () => {
    const html = renderToStaticMarkup(
      createElement(AdminGate, { protectedMode: true, authChecked: true, entryAllowed: true, children: secretChild }),
    );
    assert.doesNotMatch(html, /敏感管理面板/);
    assert.match(html, /管理区需要密码/);
    assert.match(html, /ADMIN_TOKEN/);
    assert.match(html, /type="password"/);
    assert.match(html, /placeholder="管理密码"/);
    const submitAttrs = extractButtonAttrs(html, "进入管理区");
    assert.match(submitAttrs, /\btype="submit"/);
    assert.match(submitAttrs, /\bdisabled(?:=""|\b)/);
    assert.match(html, /凭据仅保存在当前标签页/);
  });
});

describe("WorkspaceScopeBar: Personal Scope 与 Site Scope 权限边界与语义属性", () => {
  const noop = () => {};

  test("Personal Scope + rules 且 canSwitch=false：仅展示个人作用域文案，不渲染切换组或通知渠道按钮", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceScopeBar, {
        scope: "personal",
        subject: "rules",
        canSwitch: false,
        siteAllowed: false,
        onChange: noop,
      }),
    );
    assert.match(html, /aria-label="设置作用范围"/);
    assert.match(html, /仅当前账号/);
    assert.match(html, /订阅与屏蔽只影响当前账号/);
    assert.doesNotMatch(html, /role="group"/);
    assert.doesNotMatch(html, /配置通知渠道/);
  });

  test("Personal Scope + push + siteAllowed=false：显示配置通知渠道，且全站设置按钮处于 disabled", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceScopeBar, {
        scope: "personal",
        subject: "push",
        canSwitch: true,
        siteAllowed: false,
        onChange: noop,
        onOpenProfile: noop,
      }),
    );
    assert.match(html, /仅当前账号/);
    assert.match(html, /这里设置你的通知规则/);
    assert.match(html, /配置通知渠道/);
    const groupMatch = html.match(/<div\b([^>]*\brole="group"[^>]*)>/);
    assert.ok(groupMatch, '预期存在 role="group" 切换容器');
    assert.match(groupMatch[1] ?? "", /\baria-label="切换设置范围"/);
    const personalBtnAttrs = extractButtonAttrs(html, "我的账号");
    assert.match(personalBtnAttrs, /\baria-pressed="true"/);
    const siteBtnAttrs = extractButtonAttrs(html, "全站设置");
    assert.match(siteBtnAttrs, /\baria-pressed="false"/);
    assert.match(siteBtnAttrs, /\bdisabled(?:=""|\b)/);
  });

  test("Site Scope + push + siteAllowed=true：隐藏个人通知渠道入口，全站设置按钮激活且非禁用", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceScopeBar, {
        scope: "site",
        subject: "push",
        canSwitch: true,
        siteAllowed: true,
        onChange: noop,
        onOpenProfile: noop,
      }),
    );
    assert.match(html, /作用全站/);
    assert.match(html, /这里管理站点统一推送，不修改个人通知规则/);
    assert.doesNotMatch(html, /配置通知渠道/);
    assert.match(html, /<button[^>]*aria-pressed="false"[^>]*>我的账号<\/button>/);
    assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>全站设置<\/button>/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>全站设置<\/button>/);
  });

  test("Site Scope + rules / admin 分别展示对应风险与管理员权限说明", () => {
    const rulesHtml = renderToStaticMarkup(
      createElement(WorkspaceScopeBar, {
        scope: "site",
        subject: "rules",
        canSwitch: true,
        siteAllowed: true,
        onChange: noop,
      }),
    );
    assert.match(rulesHtml, /作用全站/);
    assert.match(rulesHtml, /全站规则影响公开内容与统一推送/);

    const adminHtml = renderToStaticMarkup(
      createElement(WorkspaceScopeBar, {
        scope: "site",
        subject: "admin",
        canSwitch: false,
        siteAllowed: true,
        onChange: noop,
      }),
    );
    assert.match(adminHtml, /作用全站/);
    assert.match(adminHtml, /此页面为站点级配置，仅管理员可修改/);
    assert.doesNotMatch(adminHtml, /role="group"/);
  });
});

describe("ItemClassificationEditor: Manual Classification 锁定态与权限操作边界", () => {
  const noopSave = async () => {};

  test("未锁定条目：不显示已锁定徽标与恢复按钮，保存按钮初始禁用，完整渲染分类与形态下拉", () => {
    const html = renderToStaticMarkup(
      createElement(ItemClassificationEditor, {
        item: makeItem({ kind: "deal", category: "game", manualClassification: null }),
        onSave: noopSave,
      }),
    );
    assert.match(html, /调整分类（管理员）/);
    assert.doesNotMatch(html, /人工分类已锁定/);
    assert.match(html, /人工设置优先于源固定规则、关键词和 AI/);
    assert.match(html, /<select[^>]*aria-label="人工分类"/);
    assert.match(html, /保持自动分类/);
    assert.match(html, /<optgroup/);
    assert.match(html, /<select[^>]*aria-label="人工内容形态"/);
    assert.match(html, /保持自动形态/);
    assert.match(html, /当前：.*好价.*\/.*游戏/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>.*保存人工分类<\/button>/);
    assert.doesNotMatch(html, /恢复自动分类/);
  });

  test("已锁定条目：标题标注人工分类已锁定，并呈现恢复自动分类操作按钮", () => {
    const html = renderToStaticMarkup(
      createElement(ItemClassificationEditor, {
        item: makeItem({
          kind: "news",
          category: "tech",
          manualClassification: {
            category: "tech",
            kind: "news",
            note: "编辑手动校正",
            updated_at: "2026-06-10T00:00:00.000Z",
          },
        }),
        onSave: noopSave,
      }),
    );
    assert.match(html, /调整分类（管理员）.*人工分类已锁定/);
    assert.match(html, /恢复自动分类/);
    assert.match(html, /当前：.*重要新闻.*\/.*科技动态/);
  });

  test("空 kind / category 条目回落为未识别与其它分类文案", () => {
    const html = renderToStaticMarkup(
      createElement(ItemClassificationEditor, {
        item: makeItem({ kind: null, category: null, manualClassification: null }),
        onSave: noopSave,
      }),
    );
    assert.match(html, /当前：.*未识别.*\/.*其它/);
  });
});
