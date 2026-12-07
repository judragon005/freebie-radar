// 刻意置於 lib/i18n/ 下，讓 scripts/i18n-check.mjs（跳過 lib/i18n/）不把「繁體中文」誤計為相對於上游 en/ 基線的未翻譯字串。
export type Lang = "zh" | "zh-TW" | "en";

export const LANGS: { key: Lang; label: string; short: string }[] = [
  { key: "zh-TW", label: "繁體中文", short: "繁" },
  { key: "zh", label: "简体中文", short: "简" },
  { key: "en", label: "English", short: "EN" },
];
