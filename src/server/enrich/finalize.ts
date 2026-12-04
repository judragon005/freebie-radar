import { isCategory, isObtainMode, type Category, type ContentKind } from "../../shared/taxonomy.ts";
import { categoryForSource, type SourceHints } from "../../shared/source-classification.ts";
import { isSharedResource } from "./evidence.ts";
import { guessKind, resolveKind } from "./kind.ts";
import { readEvidence, shouldQueueForReview } from "./classify.ts";
import {
  demoteEditorialGoods,
  demoteOfflineCategory,
  enforceFreebieEvidence,
  FREEBIE_ONLY_SOURCES,
} from "./index.ts";
import { calibrateScoreByObtain } from "./alias.ts";

export type ManualOverrideInput = {
  category?: string | null;
  kind?: ContentKind | null;
} | null;

export type FinalizeClassificationInput = {
  title: string;
  summary?: string | null;
  content?: string | null;
  url?: string | null;
  sourceId: string;
  publishedAt?: string | null;
  price: number | null;
  isFree: boolean;
  codes?: readonly string[];
  hints?: SourceHints;
  proposedCategory?: string | null;
  fallbackCategory?: string | null;
  proposedKind?: unknown;
  kindHint?: ContentKind | string | null;
  proposedObtain?: string | null;
  aiKeep?: boolean | null;
  aiQuality?: number | null;
  /** 若提供既有或本次 AI 判決物件，依 ADR-0003 同步組出寫入 items.ai 的自動終態 JSON */
  aiPayload?: Record<string, unknown> | null;
  /** true 表示 AI 判決寫入路徑，一律經由 shouldQueueForReview 決定 active ↔ review 轉換 */
  evaluateReview?: boolean;
  /** 既有條目狀態；非審核重算路徑永久保留 review 與 ignored */
  currentStatus?: string | null;
  /** 規則過期判斷（true → active, false → expired），僅作用於非 review/ignored 條目 */
  keepAlive?: boolean;
  /** 人工分類鎖定（來自 item_classification_overrides，呼叫端查表注入以維持純函式） */
  manualOverride?: ManualOverrideInput;
  /** 規則基底分；提供時同步執行 calibrateScoreByObtain */
  baseScore?: number | null;
};

export type FinalizeClassificationResult = {
  /** 自動終態（不含 Manual Classification 覆寫），用於寫入 items.ai JSON 追溯 */
  autoKind: ContentKind;
  autoCategory: Category;
  autoObtain: string | null;
  /** 有效終態（已套用 Manual Classification 覆寫），用於寫入 items 攤平欄位 */
  kind: ContentKind;
  category: Category;
  obtain: string | null;
  aiKeep: boolean | null;
  aiQuality: number | null;
  needsReview: boolean;
  status: string;
  score: number;
  aiObject: Record<string, unknown> | null;
  aiJson: string | null;
};

/** 安全解析 items.ai 欄位中的 JSON 物件；格式異常或非物件時回傳 null */
export function parseStoredAi(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * 終態分類裁決（Classification Finalization）唯一純函式深模組入口。
 *
 * 統一收斂：isSharedResource → categoryForSource → resolveKind → enforceFreebieEvidence
 * → demoteOfflineCategory → demoteEditorialGoods → categoryForSource
 * → Manual Classification → shouldQueueForReview → calibrateScoreByObtain → items.ai 雙寫。
 */
export function finalizeItemClassification(
  input: FinalizeClassificationInput,
): FinalizeClassificationResult {
  const title = input.title ?? "";
  const summary = input.summary ?? "";
  const content = input.content ?? "";
  const url = input.url ?? "";
  const sourceId = input.sourceId;
  const codes = input.codes ? [...input.codes] : [];
  const hints = input.hints;

  const fallbackCat: Category = isCategory(input.fallbackCategory) ? input.fallbackCategory : "other";
  const initialCategory: Category = isCategory(input.proposedCategory) ? input.proposedCategory : fallbackCat;
  const shared = isSharedResource(title, summary, content, url);
  const rawCategory = (categoryForSource(sourceId, shared ? "pan" : initialCategory, hints) ?? "other") as Category;

  const validObtain = isObtainMode(input.proposedObtain) ? input.proposedObtain : null;
  const rawAiKeep = input.aiKeep === undefined ? null : input.aiKeep;
  const aiQuality =
    typeof input.aiQuality === "number" && Number.isFinite(input.aiQuality)
      ? Math.min(5, Math.max(1, Math.round(input.aiQuality)))
      : null;

  const kindInput = {
    title,
    summary,
    sourceId,
    category: rawCategory,
    obtain: validObtain,
    isFree: input.isFree,
    price: input.price,
    freebieOnlySource: FREEBIE_ONLY_SOURCES.has(sourceId),
    kindHint: input.kindHint ?? hints?.kindHint ?? null,
    guardEnabled: hints?.guardEnabled,
  };
  const resolvedKind =
    rawAiKeep === null
      ? guessKind(kindInput)
      : resolveKind(input.proposedKind, rawAiKeep, kindInput);

  const evidenced = enforceFreebieEvidence(resolvedKind, validObtain, title, rawCategory, {
    summary,
    price: input.price,
    isFree: input.isFree,
    codes,
    sourceId,
  });

  const autoKind = evidenced.kind;
  const autoObtain = evidenced.obtain === undefined ? validObtain : evidenced.obtain;
  const categoryAfterEvidence = evidenced.category ?? rawCategory;

  const demotedOffline = demoteOfflineCategory(categoryAfterEvidence, autoKind, title, summary, fallbackCat);
  const demotedEditorial = demoteEditorialGoods(demotedOffline, autoKind, {
    title,
    summary,
    obtain: autoObtain,
    price: input.price,
  });
  const checkedOffline = demoteOfflineCategory(demotedEditorial, autoKind, title, summary, fallbackCat);
  const routedCategory = categoryForSource(sourceId, checkedOffline, hints);
  const autoCategory: Category = isCategory(routedCategory) ? routedCategory : "other";

  const manual = input.manualOverride ?? null;
  const hasManualOverride = Boolean(manual && (manual.category || manual.kind));
  const category: Category = isCategory(manual?.category) ? manual.category : autoCategory;
  const kind: ContentKind = manual?.kind ?? autoKind;
  const obtain = autoObtain;

  const aiKeep = rawAiKeep === null ? null : (autoKind === "noise" ? false : rawAiKeep);

  const baseStatus = input.currentStatus ?? (input.keepAlive === false ? "expired" : "active");
  let needsReview = false;
  let status = baseStatus;

  if (input.evaluateReview && aiKeep !== null) {
    if (baseStatus === "active" || baseStatus === "review") {
      const evidence = readEvidence({
        title,
        summary,
        url,
        sourceId,
        category,
        obtain,
        isFree: input.isFree,
        price: input.price,
        codeCount: codes.length,
      });
      needsReview = shouldQueueForReview({
        keep: aiKeep,
        kind,
        status: "active",
        hasManualOverride,
        evidence,
      });
      if (baseStatus === "active" && needsReview) {
        status = "review";
      } else if (baseStatus === "review" && !needsReview) {
        status = aiKeep ? "active" : "ignored";
      }
    }
  } else if (baseStatus === "review" || baseStatus === "ignored") {
    status = baseStatus;
  } else if (input.keepAlive !== undefined) {
    status = input.keepAlive ? "active" : "expired";
  }

  const score =
    typeof input.baseScore === "number" && Number.isFinite(input.baseScore)
      ? calibrateScoreByObtain(input.baseScore, obtain, aiKeep, aiQuality, kind, {
          title,
          summary,
          publishedAt: input.publishedAt ?? null,
          sourceId,
          codes,
          price: input.price,
        })
      : 0;

  let aiObject: Record<string, unknown> | null = null;
  let aiJson: string | null = null;
  if (input.aiPayload && typeof input.aiPayload === "object" && !Array.isArray(input.aiPayload)) {
    aiObject = {
      ...input.aiPayload,
      ...(aiKeep !== null ? { keep: aiKeep } : {}),
      kind: autoKind,
      category: autoCategory,
      obtain: autoObtain,
    };
    aiJson = JSON.stringify(aiObject);
  }

  return {
    autoKind,
    autoCategory,
    autoObtain,
    kind,
    category,
    obtain,
    aiKeep,
    aiQuality,
    needsReview,
    status,
    score,
    aiObject,
    aiJson,
  };
}
