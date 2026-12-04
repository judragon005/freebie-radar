import { pathToFileURL } from "node:url";
import { all, get, migrate, run } from "./db.ts";
import { enforceFreebieEvidence, enrichItem, isCategory } from "./enrich/index.ts";
import { finalizeItemClassification } from "./enrich/finalize.ts";
import { resolveDbMergeKey } from "./enrich/alias.ts";
import { backfillAi } from "./ai-admin.ts";
import { runAll, runSource, ensureSources } from "./collectors/index.ts";
import { lastDigests, runDaily } from "./digest.ts";
import { getPushSettings, passesPushFilters } from "./push.ts";
import { guessObtain } from "./enrich/obtain.ts";
import { isContentKind, isObtainMode } from "../shared/taxonomy.ts";
import { extractPrice } from "./enrich/pricing.ts";
import { getSourceHints, reconcileSourceCategory, getManualClassification } from "./source-settings.ts";

export function reclassifyAllItems(): { scanned: number; changed: number } {
  // 规则调整后重算历史条目的分类 / 标签 / 评分 / title_key（永久保留 review / ignored 状态与 AI 结论双写）
  const rows = all<{
    id: number; source_id: string; external_id: string; url: string; title: string;
    summary: string | null; content: string | null; author: string | null; published_at: string | null;
    expires_at: string | null; tags: string; category: string | null; kind: string | null;
    ai: string | null; ai_keep: number | null; obtain: string | null; status: string;
  }>("SELECT id, source_id, external_id, url, title, summary, content, author, published_at, expires_at, tags, category, kind, ai, ai_keep, obtain, status FROM items");
  let changed = 0;
  for (const row of rows) {
    const hints = getSourceHints(row.source_id);
    let tags: string[] = [];
    try { tags = JSON.parse(row.tags) as string[]; } catch { tags = []; }
    const e = enrichItem({
      externalId: row.external_id,
      url: row.url,
      title: row.title,
      summary: row.summary ?? "",
      content: row.content,
      author: row.author,
      publishedAt: row.published_at,
      expiresAt: row.expires_at,
      tags,
    }, row.source_id, hints);
    if (!e) continue;
    let parsedAiObj: Record<string, unknown> | null = null;
    let proposedCategory: string | null = e.category;
    let proposedObtain: string | null = row.obtain ?? e.obtain;
    let finalQuality: number | null = null;
    let aiKind: string | undefined;
    if (row.ai) {
      try {
        const parsed: unknown = JSON.parse(row.ai);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedAiObj = parsed as Record<string, unknown>;
          if (isCategory(parsedAiObj.category)) proposedCategory = parsedAiObj.category;
          if (isObtainMode(parsedAiObj.obtain)) proposedObtain = parsedAiObj.obtain;
          if (typeof parsedAiObj.quality === "number") finalQuality = parsedAiObj.quality;
          if (typeof parsedAiObj.kind === "string") aiKind = parsedAiObj.kind;
        }
      } catch { /* preserve malformed legacy AI */ }
    }
    const aiKeepBool = row.ai_keep === null ? null : row.ai_keep === 1;
    const finalized = finalizeItemClassification({
      title: row.title,
      summary: row.summary ?? "",
      content: row.content ?? "",
      url: row.url,
      sourceId: row.source_id,
      publishedAt: e.publishedAt ?? null,
      price: e.price,
      isFree: e.isFree,
      codes: e.codes,
      hints,
      proposedCategory,
      fallbackCategory: e.category,
      proposedKind: aiKind ?? row.kind ?? e.kind,
      proposedObtain,
      aiKeep: aiKeepBool,
      aiQuality: finalQuality,
      aiPayload: parsedAiObj,
      evaluateReview: false,
      currentStatus: row.status,
      keepAlive: e.keep,
      manualOverride: getManualClassification(row.id),
      baseScore: e.baseScore,
    });
    if (finalized.category !== row.category) changed += 1;
    const titleKey = resolveDbMergeKey(row.title, row.summary ?? "");
    const nextAi = finalized.aiJson ?? row.ai;
    run(
      "UPDATE items SET category = ?, obtain = ?, kind = ?, ai_quality = COALESCE(?, ai_quality), ai = ?, tags = ?, base_score = ?, score = ?, expires_at = ?, price = ?, is_free = ?, codes = ?, title_key = ?, status = ? WHERE id = ?",
      finalized.category, finalized.obtain, finalized.kind, finalized.aiQuality, nextAi, JSON.stringify(e.tags),
      e.baseScore, finalized.score, e.expiresAt,
      e.price, e.isFree ? 1 : 0, JSON.stringify(e.codes), titleKey,
      finalized.status, row.id,
    );
  }
  return { scanned: rows.length, changed };
}

async function main() {
  const [cmd = "help", ...args] = process.argv.slice(2);
  migrate();
  ensureSources();
  switch (cmd) {
    case "collect": {
      if (args.length) {
        for (const id of args) await runSource(id);
      } else {
        const results = await runAll();
        const failed = results.filter((r) => r.status === "failed").length;
        console.log(`[collect] done: ${results.length} sources, ${failed} failed, ${results.reduce((n, r) => n + r.inserted, 0)} inserted`);
        if (failed && failed === results.length) process.exitCode = 1;
      }
      break;
    }
    case "sources": {
      const rows = all<Record<string, unknown>>("SELECT id, name, kind, enabled, last_status, last_run_at, cursor FROM sources ORDER BY id");
      for (const r of rows) console.log(`${r.enabled ? "on " : "off"} ${r.id}\t${r.kind}\t${r.last_status ?? "-"}\t${r.last_run_at ?? "-"}\tcursor=${r.cursor ?? "-"}`);
      break;
    }
    case "enable": {
      for (const id of args) run("UPDATE sources SET enabled = 1 WHERE id = ?", id);
      console.log("enabled:", args.join(","));
      break;
    }
    case "disable": {
      for (const id of args) run("UPDATE sources SET enabled = 0 WHERE id = ?", id);
      console.log("disabled:", args.join(","));
      break;
    }
    case "config": {
      const [id, json] = args;
      if (!id || json === undefined) throw new Error("usage: config <sourceId> <json>");
      JSON.parse(json);
      run("UPDATE sources SET config = ? WHERE id = ?", json, id);
      reconcileSourceCategory(id);
      console.log("config updated:", id);
      break;
    }
    case "daily": {
      const dryRun = args.includes("--dry-run");
      const dateArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
      const date = dateArg ? new Date(dateArg + "T08:00:00") : new Date();
      const result = await runDaily({ dryRun, date });
      if (!dryRun) console.log("[daily] " + result.date + " count=" + result.count + " pushed=" + result.pushed);
      break;
    }
    case "digests": {
      console.log(lastDigests(10));
      break;
    }
    case "reclassify": {
      const { scanned, changed } = reclassifyAllItems();
      console.log("[reclassify] " + scanned + " items, category changed " + changed);
      break;
    }
    case "ai-review": {
      const limit = Number(args[0] ?? 200);
      const modeArg = args[1] === "recent" || args[1] === "rejected" ? args[1] : "pending";
      const out = await backfillAi(limit, modeArg);
      console.log(`[ai-review:${out.mode}] 扫描 ${out.scanned}，有结论 ${out.reviewed}，判非福利 ${out.rejected}`);
      break;
    }
    case "stats": {
      console.log(get("SELECT COUNT(*) AS items FROM items"));
      console.log(get("SELECT source_id, COUNT(*) AS n FROM items GROUP BY source_id"));
      break;
    }
    case "diagnose": {
      // 推送体检：确认全套筛选下没有非白嫖条目漏进来，并给出各维度分布
      const s = getPushSettings();
      console.log("筛选条件", JSON.stringify({ maxPrice: s.maxPrice, obtainModes: s.obtainModes, onlyAiKeep: s.onlyAiKeep, langMode: s.langMode, categories: s.categories }));
      const rows = all<{
        title: string;
        score: number;
        codes: string;
        price: number | null;
        is_free: number;
        obtain: string | null;
        ai: string | null;
        category: string | null;
      }>(
        `SELECT title, score, codes, price, is_free, obtain, ai, category FROM items
         WHERE status = 'active' AND pushed_at IS NULL AND COALESCE(published_at, first_seen_at) >= ?
         ORDER BY score DESC LIMIT 500`,
        new Date(Date.now() - 7 * 86_400_000).toISOString(),
      );
      const pass: Record<string, number> = {};
      for (const r of rows) {
        const aiKeep = r.ai ? (JSON.parse(r.ai) as { keep?: boolean }).keep ?? null : null;
        const ok = passesPushFilters(
          { title: r.title, score: r.score, codes: JSON.parse(r.codes || "[]"), price: r.price, isFree: r.is_free === 1, aiKeep, category: r.category, obtain: r.obtain },
          s,
        );
        if (ok) pass[r.obtain ?? "?"] = (pass[r.obtain ?? "?"] ?? 0) + 1;
      }
      console.log("候选池", rows.length, "通过筛选", JSON.stringify(pass));
      const leak = Object.keys(pass).filter((k) => k !== "free" && k !== "conditional");
      console.log(leak.length ? "⚠️  非白嫖泄漏: " + leak.join(",") : "✅ 没有抽奖/试用/推广/需付费条目漏进推送");
      break;
    }
    case "obtain": {
      // 重新判定全库获取方式（AI 提示词更新后跑一次）
      const rows = all<{ id: number; title: string; summary: string | null; ai: string | null; kind: string | null; category: string | null }>(
        "SELECT id, title, summary, ai, kind, category FROM items WHERE obtain IS NULL OR ? = 1",
        args.includes("--all") ? 1 : 0,
      );
      const dist: Record<string, number> = {};
      for (const r of rows) {
        let fromAi: string | null = null;
        let parsedAi: Record<string, unknown> | null = null;
        if (r.ai) {
          try {
            const parsed: unknown = JSON.parse(r.ai);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedAi = parsed as Record<string, unknown>;
              if (isObtainMode(parsedAi.obtain)) fromAi = parsedAi.obtain;
            }
          } catch { /* preserve malformed legacy AI */ }
        }
        const price = extractPrice(r.title, r.summary);
        const fallback = guessObtain(r.title, r.summary ?? "", price);
        const mode = enforceFreebieEvidence(isContentKind(r.kind) ? r.kind : "info", fromAi ?? fallback, r.title, r.category, { summary: r.summary, ...price }).obtain ?? fallback;
        const ai = parsedAi ? JSON.stringify({ ...parsedAi, obtain: mode }) : r.ai;
        dist[mode] = (dist[mode] ?? 0) + 1;
        run("UPDATE items SET obtain = ?, ai = ? WHERE id = ?", mode, ai, r.id);
      }
      console.log(`[obtain] ${rows.length} 条`, JSON.stringify(dist));
      break;
    }
    default:
      console.log(
        "usage: cli.ts <collect [sourceId...] | sources | enable <id...> | disable <id...> | config <id> <json> | reclassify | ai-review [limit] | obtain [--all] | diagnose | stats>",
      );
  }
}

const isDirectRun = Boolean(process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
