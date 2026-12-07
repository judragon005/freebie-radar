export type Lang = "zh" | "zh-TW" | "en";

export const LANGS: { key: Lang; label: string; short: string }[] = [
  { key: "zh-TW", label: "繁體中文", short: "繁" },
  { key: "zh", label: "简体中文", short: "简" },
  { key: "en", label: "English", short: "EN" },
];
