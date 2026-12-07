import { getLang, LANGS, setLang, t } from "../lib/i18n.ts";

/**
 * 界面语言切换：单按钮在「繁 → 简 → EN → 繁」之间依序循环切换。
 * 按钮主文案显示当前语系缩写，title / aria-label 提示下一个切换目标语系。
 * 切换走 setLang（写 localStorage + 整页重载），因此这里不需要任何订阅状态。
 */
export function LangSwitch({ className }: { className?: string }) {
  const current = getLang();
  const currentIdx = Math.max(0, LANGS.findIndex((l) => l.key === current));
  const currentLang = LANGS[currentIdx] ?? LANGS[0]!;
  const next = LANGS[(currentIdx + 1) % LANGS.length] ?? LANGS[0]!;
  const label = t("切换界面语言：{lang}", { lang: next.label });

  return (
    <button
      type="button"
      onClick={() => setLang(next.key)}
      className={
        className ??
        "inline-flex h-7 items-center gap-1 rounded-md border border-ink-200 bg-surface px-2 text-[12px] font-medium text-ink-700 transition-colors hover:bg-ink-100 hover:text-ink-950"
      }
      title={label}
      aria-label={label}
    >
      <span className="font-mono text-[11px] font-semibold tracking-tight">{currentLang.short}</span>
    </button>
  );
}
