import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsImport } from "tsx/esm/api";
import {
  applyDocumentLang,
  dateLocale,
  getLang,
  LANGS,
  setLang,
  t,
  tr,
  type Lang,
} from "../src/web/src/lib/i18n.ts";
import { EN_TAXONOMY } from "../src/web/src/lib/i18n/en/taxonomy.ts";
import { EN_CORE } from "../src/web/src/lib/i18n/en/core.ts";
import { EN_MISC } from "../src/web/src/lib/i18n/en/misc.ts";
import { EN_ADMIN } from "../src/web/src/lib/i18n/en/admin.ts";
import { EN_ITEMVIEW } from "../src/web/src/lib/i18n/en/itemview.ts";
import { EN_APP } from "../src/web/src/lib/i18n/en/app.ts";
import { EN_PUSH } from "../src/web/src/lib/i18n/en/push.ts";
import { EN_OPS } from "../src/web/src/lib/i18n/en/ops.ts";
import { EN_AI } from "../src/web/src/lib/i18n/en/ai.ts";
import { EN_USERPUSH } from "../src/web/src/lib/i18n/en/userpush.ts";
import { EN_EXTERNAL } from "../src/web/src/lib/i18n/en/external.ts";
import { ZH_TW_TAXONOMY } from "../src/web/src/lib/i18n/zh-TW/taxonomy.ts";
import { ZH_TW_CORE } from "../src/web/src/lib/i18n/zh-TW/core.ts";
import { ZH_TW_MISC } from "../src/web/src/lib/i18n/zh-TW/misc.ts";
import { ZH_TW_ADMIN } from "../src/web/src/lib/i18n/zh-TW/admin.ts";
import { ZH_TW_ITEMVIEW } from "../src/web/src/lib/i18n/zh-TW/itemview.ts";
import { ZH_TW_APP } from "../src/web/src/lib/i18n/zh-TW/app.ts";
import { ZH_TW_PUSH } from "../src/web/src/lib/i18n/zh-TW/push.ts";
import { ZH_TW_OPS } from "../src/web/src/lib/i18n/zh-TW/ops.ts";
import { ZH_TW_AI } from "../src/web/src/lib/i18n/zh-TW/ai.ts";
import { ZH_TW_USERPUSH } from "../src/web/src/lib/i18n/zh-TW/userpush.ts";
import { ZH_TW_EXTERNAL } from "../src/web/src/lib/i18n/zh-TW/external.ts";
import {
  expiresLabel,
  formatInterval,
  groupOfSource,
  timeAgo,
} from "../src/web/src/lib/sources.ts";
import {
  applyTheme,
  getCurrentTheme,
  getThemeMode,
  initTheme,
  resolveTheme,
  setThemeMode,
  subscribeTheme,
} from "../src/web/src/lib/theme.ts";
import type { Source } from "../src/web/src/types.ts";

function stubGlobals(overrides: Record<string, unknown>): () => void {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) {
      delete (globalThis as Record<string, unknown>)[key];
    } else {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }
  }
  return () => {
    for (const [key, desc] of prev) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  };
}

function makeStorage(initial: Record<string, string> = {}, opts: { throwOnGet?: boolean; throwOnSet?: boolean } = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem(key: string) {
      if (opts.throwOnGet) throw new Error("storage read blocked");
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (opts.throwOnSet) throw new Error("storage write blocked");
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

function makeSource(id: string): Source {
  return {
    id,
    name: id,
    kind: "rss",
    enabled: true,
    interval_sec: 600,
    config: {},
    last_run_at: null,
    last_status: null,
    last_error: null,
    items: 0,
    latest_item_at: null,
  };
}

describe("i18n: UI Locale 切换、插值、缺键回退与日期语系", () => {
  test("默认中文下保留原文、支持占位插值且 tr 与 t 等价", () => {
    assert.equal(getLang(), "zh");
    assert.equal(dateLocale(), "zh-CN");
    assert.deepEqual(LANGS, [
      { key: "zh-TW", label: "繁體中文", short: "繁" },
      { key: "zh", label: "简体中文", short: "简" },
      { key: "en", label: "English", short: "EN" },
    ]);
    assert.equal(tr, t);

    assert.equal(t("刚刚"), "刚刚");
    assert.equal(t("{n} 分钟前", { n: 5 }), "5 分钟前");
    assert.equal(t("未提供的占位 {missing} 保持原样", {}), "未提供的占位 {missing} 保持原样");
  });

  test("setLang 切换简/繁/英、同步 <html lang>、更新 URL ?lang= 并触发重载；同语系为幂等空操作", () => {
    const storage = makeStorage();
    const htmlEl = { lang: "" };
    let reloads = 0;
    const replacedUrls: string[] = [];

    const mockWindow = {
      localStorage: storage,
      location: {
        href: "https://radar.example/?preset=free&lang=zh#feed",
        search: "?preset=free&lang=zh",
        reload: () => {
          reloads += 1;
        },
      },
      history: {
        state: { idx: 1 },
        replaceState: (_state: unknown, _title: string, url: URL | string) => {
          replacedUrls.push(String(url));
        },
      },
      navigator: { language: "zh-CN" },
    };

    const restore = stubGlobals({
      window: mockWindow,
      document: { documentElement: htmlEl },
    });

    try {
      // 同语言切换不触发持久化或重载
      setLang("zh");
      assert.equal(reloads, 0);
      assert.equal(storage.map.has("radar.lang"), false);

      // 切换为繁体中文
      setLang("zh-TW");
      assert.equal(getLang(), "zh-TW");
      assert.equal(dateLocale(), "zh-TW");
      assert.equal(htmlEl.lang, "zh-TW");
      assert.equal(storage.map.get("radar.lang"), "zh-TW");
      assert.equal(reloads, 1);
      assert.equal(replacedUrls.at(-1), "https://radar.example/?preset=free&lang=zh-TW#feed");

      // 繁体中文同语系切换幂等
      setLang("zh-TW");
      assert.equal(reloads, 1);

      // 繁体中文查表、参数插值与缺键回退（涵盖 S1 + S2a + S2b 全部面板切片）
      assert.equal(t("刷新数据"), "重新整理資料");
      assert.equal(t("{n} 分钟前", { n: 12 }), "12 分鐘前");
      assert.equal(t("切换界面语言：{lang}", { lang: "简体中文" }), "切換介面語言：简体中文");
      assert.equal(t("管理区需要密码"), "管理區需要密碼");
      assert.equal(t("AI 语义审核引擎"), "AI 語意審核引擎");
      assert.equal(
        t("已扫描 {n} 条「其它」，成功归类 {m} 条（零 Token）", { n: 10, m: 4 }),
        "已掃描 10 條「其他」，成功歸類 4 條（0 Token）",
      );
      assert.equal(t("已完成 {n}/{m} 个源", { n: 3, m: 5 }), "已完成 3/5 個外部檢索源");
      assert.equal(t("编辑数据源"), "編輯採集源");
      assert.equal(t("只推白嫖"), "僅推免費");
      assert.equal(t("加载个人推送配置中…"), "載入個人推播設定中…");
      assert.equal(t("这是一个不存在的词条：{v}", { v: 42 }), "这是一个不存在的词条：42");

      // 切换为英文
      setLang("en");
      assert.equal(getLang(), "en");
      assert.equal(dateLocale(), "en-US");
      assert.equal(htmlEl.lang, "en");
      assert.equal(storage.map.get("radar.lang"), "en");
      assert.equal(reloads, 2);
      assert.equal(replacedUrls.at(-1), "https://radar.example/?preset=free&lang=en#feed");

      // 英文查表、参数插值与缺键回退
      assert.equal(t("刚刚"), "just now");
      assert.equal(t("{n} 分钟前", { n: 12 }), "12 min ago");
      assert.equal(t("切换界面语言：{lang}", { lang: "English" }), "Switch UI language: English");
      assert.equal(t("这是一个不存在的词条：{v}", { v: 42 }), "这是一个不存在的词条：42");

      // 无 ?lang= 时不改写 history，但仍写 localStorage 与 html lang
      mockWindow.location.href = "https://radar.example/#hot";
      setLang("zh");
      assert.equal(getLang(), "zh");
      assert.equal(dateLocale(), "zh-CN");
      assert.equal(htmlEl.lang, "zh-CN");
      assert.equal(storage.map.get("radar.lang"), "zh");
      assert.equal(reloads, 3);
      assert.equal(replacedUrls.length, 2);

      // applyDocumentLang 可单独把当前语言同步到 documentElement
      htmlEl.lang = "";
      applyDocumentLang();
      assert.equal(htmlEl.lang, "zh-CN");
    } finally {
      if (getLang() !== "zh") {
        setLang("zh");
      }
      restore();
    }
  });

  test("初始化 detectLang 优先级：URL ?lang= > localStorage > navigator.language（含繁体前綴）> 默认 zh", async () => {
    type I18nMod = { getLang: () => Lang; dateLocale: () => string };

    // 1. URL ?lang=en 优先于 localStorage 的 zh，并回写 localStorage
    {
      const storage = makeStorage({ "radar.lang": "zh" });
      const restore = stubGlobals({
        window: {
          location: { search: "?lang=en" },
          localStorage: storage,
          navigator: { language: "zh-CN" },
        },
      });
      try {
        const mod = (await tsImport("../src/web/src/lib/i18n.ts?detect=url", import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), "en");
        assert.equal(mod.dateLocale(), "en-US");
        assert.equal(storage.map.get("radar.lang"), "en");
      } finally {
        restore();
      }
    }

    // 1b. URL ?lang=zh-TW 优先于 localStorage 的 zh，并回写 localStorage
    {
      const storage = makeStorage({ "radar.lang": "zh" });
      const restore = stubGlobals({
        window: {
          location: { search: "?lang=zh-TW" },
          localStorage: storage,
          navigator: { language: "en-US" },
        },
      });
      try {
        const mod = (await tsImport("../src/web/src/lib/i18n.ts?detect=url-zhtw", import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), "zh-TW");
        assert.equal(mod.dateLocale(), "zh-TW");
        assert.equal(storage.map.get("radar.lang"), "zh-TW");
      } finally {
        restore();
      }
    }

    // 1c. 隐私模式下 localStorage.setItem 抛错时，URL ?lang=zh-TW 仍生效
    {
      const storage = makeStorage({}, { throwOnSet: true });
      const restore = stubGlobals({
        window: {
          location: { search: "?lang=zh-TW" },
          localStorage: storage,
          navigator: { language: "en-US" },
        },
      });
      try {
        const mod = (await tsImport(
          "../src/web/src/lib/i18n.ts?detect=url-zhtw-throw-set",
          import.meta.url,
        )) as I18nMod;
        assert.equal(mod.getLang(), "zh-TW");
        assert.equal(mod.dateLocale(), "zh-TW");
      } finally {
        restore();
      }
    }

    // 2. 无 URL 参数时读取 localStorage（含 zh-TW）
    {
      const storage = makeStorage({ "radar.lang": "en" });
      const restore = stubGlobals({
        window: {
          location: { search: "" },
          localStorage: storage,
          navigator: { language: "zh-CN" },
        },
      });
      try {
        const mod = (await tsImport("../src/web/src/lib/i18n.ts?detect=storage", import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), "en");
      } finally {
        restore();
      }
    }

    {
      const storage = makeStorage({ "radar.lang": "zh-TW" });
      const restore = stubGlobals({
        window: {
          location: { search: "" },
          localStorage: storage,
          navigator: { language: "en-US" },
        },
      });
      try {
        const mod = (await tsImport("../src/web/src/lib/i18n.ts?detect=storage-zhtw", import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), "zh-TW");
        assert.equal(mod.dateLocale(), "zh-TW");
      } finally {
        restore();
      }
    }

    // 3. 无 URL / storage 时依据 navigator.language 分流：繁体前綴 → zh-TW、其余中文 → zh、非中文 → en
    const navCases: Array<{ tag: string; expected: Lang; locale: string }> = [
      { tag: "zh-TW", expected: "zh-TW", locale: "zh-TW" },
      { tag: "zh-HK", expected: "zh-TW", locale: "zh-TW" },
      { tag: "zh-MO", expected: "zh-TW", locale: "zh-TW" },
      { tag: "zh-Hant", expected: "zh-TW", locale: "zh-TW" },
      { tag: "zh-Hant-TW", expected: "zh-TW", locale: "zh-TW" },
      { tag: "zh-CN", expected: "zh", locale: "zh-CN" },
      { tag: "zh-SG", expected: "zh", locale: "zh-CN" },
      { tag: "en-GB", expected: "en", locale: "en-US" },
    ];
    for (const c of navCases) {
      const storage = makeStorage();
      const restore = stubGlobals({
        window: {
          location: { search: "" },
          localStorage: storage,
          navigator: { language: c.tag },
        },
      });
      try {
        const mod = (await tsImport(`../src/web/src/lib/i18n.ts?detect=nav-${c.tag}`, import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), c.expected, `navigator.language=${c.tag} 应解析为 ${c.expected}`);
        assert.equal(mod.dateLocale(), c.locale, `navigator.language=${c.tag} 日期语系应为 ${c.locale}`);
      } finally {
        restore();
      }
    }

    // 4. 隐私模式抛错回落 zh
    {
      const storage = makeStorage({}, { throwOnGet: true });
      const restore = stubGlobals({
        window: {
          location: { search: "" },
          localStorage: storage,
          navigator: { language: "en-US" },
        },
      });
      try {
        const mod = (await tsImport("../src/web/src/lib/i18n.ts?detect=err", import.meta.url)) as I18nMod;
        assert.equal(mod.getLang(), "zh");
      } finally {
        restore();
      }
    }
  });

  test("全量繁体词典契约守卫：全部 11 个切片与合并词典 100% 覆盖英文词条、零空字串且占位符全等", () => {
    const slices: Array<{ name: string; en: Record<string, string>; zhTw: Record<string, string> }> = [
      { name: "taxonomy", en: EN_TAXONOMY, zhTw: ZH_TW_TAXONOMY },
      { name: "core", en: EN_CORE, zhTw: ZH_TW_CORE },
      { name: "misc", en: EN_MISC, zhTw: ZH_TW_MISC },
      { name: "admin", en: EN_ADMIN, zhTw: ZH_TW_ADMIN },
      { name: "itemview", en: EN_ITEMVIEW, zhTw: ZH_TW_ITEMVIEW },
      { name: "app", en: EN_APP, zhTw: ZH_TW_APP },
      { name: "push", en: EN_PUSH, zhTw: ZH_TW_PUSH },
      { name: "ops", en: EN_OPS, zhTw: ZH_TW_OPS },
      { name: "ai", en: EN_AI, zhTw: ZH_TW_AI },
      { name: "userpush", en: EN_USERPUSH, zhTw: ZH_TW_USERPUSH },
      { name: "external", en: EN_EXTERNAL, zhTw: ZH_TW_EXTERNAL },
    ];

    const placeholders = (text: string): string[] =>
      [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort();

    for (const slice of slices) {
      const enKeys = Object.keys(slice.en);
      const missing: string[] = [];
      const empty: string[] = [];
      const badPlaceholders: string[] = [];

      for (const key of enKeys) {
        if (!(key in slice.zhTw)) {
          missing.push(key);
          continue;
        }
        const val = slice.zhTw[key]!;
        if (val.trim().length === 0) {
          empty.push(key);
          continue;
        }
        const expectedPh = placeholders(key);
        const actualPh = placeholders(val);
        if (JSON.stringify(expectedPh) !== JSON.stringify(actualPh)) {
          badPlaceholders.push(`${key} (expected ${JSON.stringify(expectedPh)}, got ${JSON.stringify(actualPh)})`);
        }
      }

      assert.deepEqual(missing, [], `zh-TW/${slice.name}.ts 缺少词条`);
      assert.deepEqual(empty, [], `zh-TW/${slice.name}.ts 存在空字串词条`);
      assert.deepEqual(badPlaceholders, [], `zh-TW/${slice.name}.ts 占位符不匹配`);
    }

    const mergedEn: Record<string, string> = {};
    const mergedZhTw: Record<string, string> = {};
    for (const slice of slices) {
      Object.assign(mergedEn, slice.en);
      Object.assign(mergedZhTw, slice.zhTw);
    }

    const mergedEnKeys = Object.keys(mergedEn);
    assert.ok(mergedEnKeys.length > 0, "合并英文词典应包含有效词条");

    const mergedMissing = mergedEnKeys.filter((k) => !(k in mergedZhTw));
    assert.deepEqual(mergedMissing, [], "合并繁体词典未 100% 覆盖合并英文词典");
  });

  test("LangSwitch 在 zh-TW / zh / en 下渲染当前语系缩写与三态循环目标提示", async () => {
    const cases: Array<{ lang: Lang; short: string; nextLabel: string }> = [
      { lang: "zh-TW", short: "繁", nextLabel: "切換介面語言：简体中文" },
      { lang: "zh", short: "简", nextLabel: "切换界面语言：English" },
      { lang: "en", short: "EN", nextLabel: "Switch UI language: 繁體中文" },
    ];

    for (const c of cases) {
      const restore = stubGlobals({
        window: {
          localStorage: makeStorage(),
          location: { href: `https://radar.example/?lang=${c.lang}`, search: `?lang=${c.lang}`, reload: () => {} },
          history: { state: null, replaceState: () => {} },
          navigator: { language: "zh-CN" },
        },
        document: { documentElement: { lang: "" } },
      });

      try {
        const { LangSwitch } = (await tsImport(
          `../src/web/src/components/LangSwitch.tsx?lang=${c.lang}`,
          import.meta.url,
        )) as typeof import("../src/web/src/components/LangSwitch.tsx");
        const html = renderToStaticMarkup(createElement(LangSwitch));
        assert.match(html, new RegExp(`>${c.short}</span>`), `lang=${c.lang} 应显示缩写 ${c.short}`);
        assert.ok(html.includes(`title="${c.nextLabel}"`), `lang=${c.lang} title 应指向下一语系: ${c.nextLabel}`);
        assert.ok(
          html.includes(`aria-label="${c.nextLabel}"`),
          `lang=${c.lang} aria-label 应指向下一语系: ${c.nextLabel}`,
        );
      } finally {
        restore();
      }
    }
  });
});

describe("sources: 分组、相对时间、过期倒数与采集间隔格式化", () => {
  test("groupOfSource 正确划分 news / community / game / software / deals 五大分组与优先级", () => {
    // news
    assert.equal(groupOfSource(makeSource("cctv-world")), "news");
    assert.equal(groupOfSource(makeSource("rss-chinanews-tech")), "news");
    assert.equal(groupOfSource(makeSource("rss-openai-blog")), "news");
    assert.equal(groupOfSource(makeSource("rss-hnrss")), "news");

    // community（含 rss-meta-appinn 优先于 software 的 /appinn/ 规则）
    assert.equal(groupOfSource(makeSource("linuxdo-free")), "community");
    assert.equal(groupOfSource(makeSource("v2ex-deals")), "community");
    assert.equal(groupOfSource(makeSource("rss-nodeseek-trade")), "community");
    assert.equal(groupOfSource(makeSource("rss-meta-appinn")), "community");
    assert.equal(groupOfSource(makeSource("custom-search")), "community");
    assert.equal(groupOfSource(makeSource("tg-cn-deals")), "community");

    // game
    assert.equal(groupOfSource(makeSource("epic-free")), "game");
    assert.equal(groupOfSource(makeSource("gamerpower-pc")), "game");
    assert.equal(groupOfSource(makeSource("rss-keylol-free")), "game");
    assert.equal(groupOfSource(makeSource("rss-isthereanydeal")), "game");

    // software
    assert.equal(groupOfSource(makeSource("github-trending")), "software");
    assert.equal(groupOfSource(makeSource("openrouter-free")), "software");
    assert.equal(groupOfSource(makeSource("rss-appinn")), "software");
    assert.equal(groupOfSource(makeSource("rss-giveawayoftheday")), "software");

    // deals fallback
    assert.equal(groupOfSource(makeSource("smzdm-deals")), "deals");
    assert.equal(groupOfSource(makeSource("unknown-source")), "deals");
  });

  test("timeAgo 覆盖空值/非法值、未来时间、过去各分段与超 30 天日期回退", () => {
    const fixedNow = Date.parse("2026-06-15T12:00:00.000Z");
    const origNow = Date.now;
    Date.now = () => fixedNow;

    try {
      assert.equal(timeAgo(null), "—");
      assert.equal(timeAgo(undefined), "—");
      assert.equal(timeAgo("not-a-date"), "—");

      // 未来时间戳（例如 Epic 即将免费）
      assert.equal(timeAgo(new Date(fixedNow + 30 * 60_000).toISOString()), "即将开始");
      assert.equal(timeAgo(new Date(fixedNow + 3 * 3_600_000).toISOString()), "3 小时后开始");
      assert.equal(timeAgo(new Date(fixedNow + 3 * 86_400_000).toISOString()), "3 天后开始");

      // 过去时间戳
      assert.equal(timeAgo(new Date(fixedNow - 10_000).toISOString()), "刚刚");
      assert.equal(timeAgo(new Date(fixedNow - 15 * 60_000).toISOString()), "15 分钟前");
      assert.equal(timeAgo(new Date(fixedNow - 5 * 3_600_000).toISOString()), "5 小时前");
      assert.equal(timeAgo(new Date(fixedNow - 7 * 86_400_000).toISOString()), "7 天前");

      // 超过 30 天回退为当前语系日期字符串（独立断言年月日与中英语系差异，避免同义反复）
      const oldIso = "2026-04-01T12:00:00.000Z";
      const prevLang = getLang();
      const restore = stubGlobals({
        window: {
          localStorage: makeStorage(),
          location: { href: "https://radar.example/", search: "", reload: () => {} },
          history: { state: null, replaceState: () => {} },
        },
        document: { documentElement: { lang: "" } },
      });
      try {
        setLang("zh");
        const zhDate = timeAgo(oldIso);
        assert.match(zhDate, /2026/);
        assert.match(zhDate, /(?:0?4)/);
        assert.match(zhDate, /(?:0?1)/);
        assert.doesNotMatch(zhDate, /天前|小时前|分钟前/);

        setLang("zh-TW");
        const zhTwDate = timeAgo(oldIso);
        assert.match(zhTwDate, /2026/);
        assert.match(zhTwDate, /(?:0?4)/);
        assert.match(zhTwDate, /(?:0?1)/);
        assert.doesNotMatch(zhTwDate, /天前|小時前|分鐘前/);

        setLang("en");
        const enDate = timeAgo(oldIso);
        assert.match(enDate, /2026/);
        assert.match(enDate, /(?:0?4)/);
        assert.match(enDate, /(?:0?1)/);
        assert.doesNotMatch(enDate, /ago/);
        assert.notEqual(zhDate, enDate, "zh-CN 与 en-US 的本地化日期格式应有差异");
        assert.notEqual(zhTwDate, enDate, "zh-TW 与 en-US 的本地化日期格式应有差异");
      } finally {
        setLang(prevLang);
        restore();
      }
    } finally {
      Date.now = origNow;
    }
  });

  test("expiresLabel 覆盖空值、已过期、今天截止、3 天内紧急与超过 3 天非紧急", () => {
    const fixedNow = Date.parse("2026-06-15T12:00:00.000Z");
    const origNow = Date.now;
    Date.now = () => fixedNow;

    try {
      assert.equal(expiresLabel(null), null);
      assert.equal(expiresLabel(undefined), null);
      assert.equal(expiresLabel("invalid"), null);

      assert.deepEqual(expiresLabel(new Date(fixedNow - 2 * 86_400_000).toISOString()), {
        text: "已过期",
        urgent: true,
      });
      // 刚过 1 小时：Math.ceil(-1/24) === 0 → 今天截止
      assert.deepEqual(expiresLabel(new Date(fixedNow - 3_600_000).toISOString()), {
        text: "今天截止",
        urgent: true,
      });
      // 距离截止 2.2 天：Math.ceil(2.2) === 3 → 紧急边界
      assert.deepEqual(expiresLabel(new Date(fixedNow + 2.2 * 86_400_000).toISOString()), {
        text: "3 天后截止",
        urgent: true,
      });
      // 距离截止 3.1 天：Math.ceil(3.1) === 4 → 非紧急
      assert.deepEqual(expiresLabel(new Date(fixedNow + 3.1 * 86_400_000).toISOString()), {
        text: "4 天后截止",
        urgent: false,
      });
    } finally {
      Date.now = origNow;
    }
  });

  test("formatInterval 覆盖秒、分钟、整小时与小数小时边界", () => {
    assert.equal(formatInterval(60), "60 秒");
    assert.equal(formatInterval(119), "119 秒");
    assert.equal(formatInterval(120), "2 分钟");
    assert.equal(formatInterval(900), "15 分钟");
    assert.equal(formatInterval(3599), "60 分钟");
    assert.equal(formatInterval(3600), "1 小时");
    assert.equal(formatInterval(5400), "1.5 小时");
    assert.equal(formatInterval(7200), "2 小时");
  });
});

describe("theme: 主题模式解析、DOM 同步、持久化与系统变化订阅", () => {
  test("getThemeMode 与 resolveTheme 覆盖合法值、非法值与存储/matchMedia 异常回退", () => {
    const storage = makeStorage();
    let prefersDark = true;
    const restore = stubGlobals({
      localStorage: storage,
      window: {
        matchMedia: () => ({ matches: prefersDark, addEventListener: () => {} }),
      },
    });

    try {
      assert.equal(getThemeMode(), "system");
      assert.equal(resolveTheme("system"), "dark");
      assert.equal(resolveTheme("light"), "light");
      assert.equal(resolveTheme("dark"), "dark");

      prefersDark = false;
      assert.equal(resolveTheme("system"), "light");

      storage.setItem("radar_theme", "dark");
      assert.equal(getThemeMode(), "dark");
      assert.equal(resolveTheme(), "dark");

      storage.setItem("radar_theme", "invalid-mode");
      assert.equal(getThemeMode(), "system");
    } finally {
      restore();
    }

    // localStorage / matchMedia 抛错时安全回退
    const restoreErr = stubGlobals({
      localStorage: makeStorage({}, { throwOnGet: true }),
      window: {
        matchMedia: () => {
          throw new Error("no matchMedia");
        },
      },
    });
    try {
      assert.equal(getThemeMode(), "system");
      assert.equal(resolveTheme("system"), "light");
    } finally {
      restoreErr();
    }
  });

  test("applyTheme、setThemeMode、subscribeTheme 与 initTheme 同步 DOM/meta 并响应系统切换", () => {
    const storage = makeStorage();
    const root = { dataset: {} as Record<string, string>, style: { colorScheme: "" } };
    const metaAttrs = new Map<string, string>();
    const metaEl = {
      setAttribute: (name: string, value: string) => {
        metaAttrs.set(name, value);
      },
    };

    let prefersDark = false;
    const mediaListeners: Array<() => void> = [];
    const restore = stubGlobals({
      localStorage: storage,
      document: {
        documentElement: root,
        querySelector: (selector: string) => (selector === 'meta[name="color-scheme"]' ? metaEl : null),
      },
      window: {
        matchMedia: () => ({
          matches: prefersDark,
          addEventListener: (event: string, cb: () => void) => {
            if (event === "change") mediaListeners.push(cb);
          },
        }),
      },
    });

    const events: string[] = [];
    const unsub = subscribeTheme(() => {
      events.push(getCurrentTheme());
    });

    try {
      // initTheme 按当前 system(light) 刷一次
      initTheme();
      assert.equal(getCurrentTheme(), "light");
      assert.equal(root.dataset.theme, "light");
      assert.equal(root.style.colorScheme, "only light");
      assert.equal(metaAttrs.get("content"), "only light");

      // 系统切深色 + 当前为 system → 自动更新并通知订阅者
      prefersDark = true;
      for (const cb of mediaListeners) cb();
      assert.equal(getCurrentTheme(), "dark");
      assert.equal(root.dataset.theme, "dark");
      assert.equal(root.style.colorScheme, "only dark");
      assert.equal(metaAttrs.get("content"), "only dark");
      assert.deepEqual(events, ["dark"]);

      // 手动锁定浅色：写存储、更新 DOM 并通知订阅者
      assert.equal(setThemeMode("light"), "light");
      assert.equal(storage.map.get("radar_theme"), "light");
      assert.equal(getCurrentTheme(), "light");
      assert.deepEqual(events, ["dark", "light"]);

      // 手动锁定后，系统主题变化不得覆盖或触发通知
      prefersDark = true;
      for (const cb of mediaListeners) cb();
      assert.equal(getCurrentTheme(), "light");
      assert.deepEqual(events, ["dark", "light"]);

      // applyTheme 直接应用深色
      assert.equal(applyTheme("dark"), "dark");
      assert.equal(root.dataset.theme, "dark");

      // 取消订阅后不再收到通知
      unsub();
      setThemeMode("dark");
      assert.deepEqual(events, ["dark", "light"]);
    } finally {
      unsub();
      // 清理至干净状态
      setThemeMode("light");
      restore();
    }
  });
});
