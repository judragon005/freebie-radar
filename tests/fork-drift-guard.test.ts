import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CATEGORY_KEYS, CHANNELS } from "../src/shared/taxonomy.ts";
import { applyChannelQuery } from "../src/shared/channel-query.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("物理斷路器：測試環境未設 :memory: 時 db.ts 拒絕開啟工作區磁碟資料庫，但放行 os.tmpdir()", () => {
  const forbiddenPath = join(ROOT, "data", "breaker-probe-must-not-exist.db");
  const env = { ...process.env, NODE_TEST_CONTEXT: "child-v8", DATABASE_PATH: forbiddenPath };
  const blocked = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      "--input-type=module",
      "-e",
      `const { getDb } = await import(${JSON.stringify(new URL("../src/server/db.ts", import.meta.url).href)}); getDb();`,
    ],
    { cwd: ROOT, env, encoding: "utf8" },
  );
  assert.notEqual(blocked.status, 0, "未設 :memory: 且位於工作區時應觸發測試資料庫斷路器並失敗");
  assert.match(blocked.stderr, /test-isolation|:memory:/i, `預期拋出隔離錯誤，實得：${blocked.stderr}`);
  assert.equal(existsSync(forbiddenPath), false, "斷路器觸發後不得於工作區建立資料庫檔");

  const tempDir = mkdtempSync(join(tmpdir(), "radar-db-allowed-tmp-"));
  try {
    const allowedPath = join(tempDir, "fixture.sqlite");
    const allowed = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        "--input-type=module",
        "-e",
        `const { getDb, closeDb } = await import(${JSON.stringify(new URL("../src/server/db.ts", import.meta.url).href)}); getDb(); closeDb();`,
      ],
      { cwd: ROOT, env: { ...process.env, NODE_TEST_CONTEXT: "child-v8", DATABASE_PATH: allowedPath }, encoding: "utf8" },
    );
    assert.equal(allowed.status, 0, `os.tmpdir() 內的暫存測試庫應被放行，實得錯誤：${allowed.stderr}`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("物理斷路器：測試環境不自動載入本機 .env，避免開發憑證與路徑洩漏", () => {
  const probeDir = mkdtempSync(join(tmpdir(), "radar-env-breaker-"));
  try {
    writeFileSync(join(probeDir, ".env"), "ADMIN_TOKEN=leaked-from-dotenv\nDATABASE_PATH=./leaked.db\n", "utf8");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: "child-v8" };
    delete env.ADMIN_TOKEN;
    delete env.DATABASE_PATH;
    const res = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        "--input-type=module",
        "-e",
        `const { config } = await import(${JSON.stringify(new URL("../src/server/config.ts", import.meta.url).href)}); console.log(JSON.stringify({ adminToken: config.adminToken, databasePath: config.databasePath }));`,
      ],
      { cwd: probeDir, env, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const loaded = JSON.parse(res.stdout.trim()) as { adminToken: string; databasePath: string };
    assert.equal(loaded.adminToken, "", "測試環境不得自動讀取 .env 中的 ADMIN_TOKEN");
    assert.notEqual(loaded.databasePath, "./leaked.db", "測試環境不得自動讀取 .env 中的 DATABASE_PATH");
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
});

test("靜態隔離守衛：凡導入 db.ts 或呼叫 migrate() 之測試檔必先設 DATABASE_PATH=:memory:", () => {
  const testsDir = join(ROOT, "tests");
  const offenders: string[] = [];
  for (const file of readdirSync(testsDir).filter((f) => f.endsWith(".test.ts"))) {
    if (file === "fork-drift-guard.test.ts") continue;
    const text = readFileSync(join(testsDir, file), "utf8");
    const touchesDb = /\bmigrate\s*\(/.test(text) || /["']\.\.\/src\/server\/db\.ts["']/.test(text);
    if (!touchesDb) continue;
    const hasStaticDbImport = /^import\s+[^;]*["']\.\.\/src\/server\/db\.ts["']/m.test(text);
    const setsMemory = /DATABASE_PATH["']?\s*[:=]\s*["']:memory:["']/.test(text);
    if (hasStaticDbImport || !setsMemory) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `下列測試檔未於動態導入 db.ts 前設 :memory:：${offenders.join(", ")}`);
});

test("認知護欄：AGENTS.md 維持精簡上下文預算（≤ 1,200 Tokens）與核心指標完整", () => {
  const text = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  const estTokens = Math.ceil(text.length / 4);
  assert.ok(estTokens <= 1200, `AGENTS.md 估算 ${estTokens} tokens 超出 1,200 上限`);
  for (const pointer of ["GLOSSARY.md", "docs/adr/", "docs/agents/codebase-map.md", "docs/agents/issue-tracker.md"]) {
    assert.ok(text.includes(pointer), `AGENTS.md 缺少必要揭露指標：${pointer}`);
  }
});

test("認知護欄：GLOSSARY.md 零實作滲漏且 ≤ 150 行", () => {
  const text = readFileSync(join(ROOT, "GLOSSARY.md"), "utf8");
  const lines = text.trimEnd().split(/\r?\n/);
  assert.ok(lines.length <= 150, `GLOSSARY.md 達 ${lines.length} 行，超出 150 行上限`);
  const leaks = text.match(/(\.ts\b|\/api\/|\bSELECT\s|\bINSERT\s|\bUPDATE\s|`)/g) ?? [];
  assert.deepEqual(leaks, [], `GLOSSARY.md 檢出實作細節滲漏：${leaks.join(", ")}`);
});

test("認知護欄：docs/adr/ 維持連續編號、每篇 ≤ 25 行，且與 AGENTS.md 範圍指標同步", () => {
  const adrDir = join(ROOT, "docs", "adr");
  const files = readdirSync(adrDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  assert.ok(files.length >= 7, `預期至少 7 篇 ADR，實得 ${files.length}`);
  files.forEach((file, idx) => {
    const expectedPrefix = String(idx + 1).padStart(4, "0") + "-";
    assert.ok(file.startsWith(expectedPrefix), `ADR 編號不連續：預期 ${expectedPrefix}*，實得 ${file}`);
    const lineCount = readFileSync(join(adrDir, file), "utf8").trimEnd().split(/\r?\n/).length;
    assert.ok(lineCount <= 25, `${file} 達 ${lineCount} 行，超出 25 行精簡門檻`);
  });
  const latestNum = String(files.length).padStart(4, "0");
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  assert.ok(
    agents.includes(`docs/adr/0001..${latestNum}`),
    `AGENTS.md 的 ADR 範圍指標過期：應包含 docs/adr/0001..${latestNum}`,
  );
});

test("機械安全守衛：http.ts 一律採 --data-raw 且 routes.ts 不可直讀裸 x-forwarded-for", () => {
  const httpSrc = readFileSync(join(ROOT, "src", "server", "http.ts"), "utf8");
  assert.equal(
    httpSrc.includes("--data-binary"),
    false,
    "src/server/http.ts 禁止使用 curl --data-binary（@ 開頭請求體會觸發本地檔讀取）；一律改用 --data-raw",
  );
  const routesSrc = readFileSync(join(ROOT, "src", "server", "routes.ts"), "utf8");
  assert.equal(
    /x-forwarded-for/i.test(routesSrc),
    false,
    "src/server/routes.ts 禁止直讀裸 x-forwarded-for 標頭；一律改用 security.ts 的 clientAddress(c)",
  );
});

test("零退化守衛：i18n:check 未覆蓋中文文案不得高於上游既有基線（≤ 5 條）", () => {
  const res = spawnSync(process.execPath, ["--no-warnings", join(ROOT, "scripts", "i18n-check.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const out = `${res.stdout}\n${res.stderr}`;
  if (res.status === 0) return;
  const m = /未覆盖\s+(\d+)\s+条/.exec(out);
  assert.ok(m, `無法解析 scripts/i18n-check.mjs 輸出：\n${out}`);
  const missing = Number(m![1]);
  assert.ok(missing <= 5, `新增了未翻譯中文文案（目前未覆蓋 ${missing} 條，上游基線為 5 條）：\n${out}`);
});

test("機械分類守衛：所有分類終態 UPDATE items SET 寫入 ai 時必同步寫入 ai_keep", () => {
  const serverDir = join(ROOT, "src", "server");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(serverDir);

  const offenders: string[] = [];
  const updateSqlRe = /(["'`])(UPDATE\s+items\s+SET[\s\S]*?WHERE[\s\S]*?)\1/g;
  for (const file of files) {
    const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(updateSqlRe)) {
      const sql = match[2] ?? "";
      const writesWholeAi = /\bai\s*=\s*(\?|COALESCE\s*\()/i.test(sql);
      const writesClassification = /\b(kind|category)\s*=/.test(sql);
      if (writesWholeAi && writesClassification && !/\bai_keep\s*=/.test(sql)) {
        offenders.push(`${rel}: ${sql.replace(/\s+/g, " ").slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `下列 UPDATE items 分類落庫語句寫入 ai 卻漏同步 ai_keep（違反 ADR-0003 雙寫契約）：\n${offenders.join("\n")}`,
  );
});

test("機械分類守衛：shouldQueueForReview 與 enforceFreebieEvidence 收斂於 finalize.ts 單一入口", () => {
  const serverDir = join(ROOT, "src", "server");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(serverDir);

  const reviewCallers: string[] = [];
  const evidenceCallers: string[] = [];
  const allowedReview = new Set(["src/server/enrich/classify.ts", "src/server/enrich/finalize.ts"]);
  const allowedEvidence = new Set([
    "src/server/enrich/index.ts",
    "src/server/enrich/finalize.ts",
    "src/server/cli.ts", // 既有 backfill-obtain 單欄維運子命令
  ]);

  for (const file of files) {
    const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    if (/\bshouldQueueForReview\s*\(/.test(text) && !allowedReview.has(rel)) {
      reviewCallers.push(rel);
    }
    if (/\benforceFreebieEvidence\s*\(/.test(text) && !allowedEvidence.has(rel)) {
      evidenceCallers.push(rel);
    }
  }
  assert.deepEqual(
    reviewCallers,
    [],
    `禁止繞過 finalize.ts 直接呼叫 shouldQueueForReview：${reviewCallers.join(", ")}`,
  );
  assert.deepEqual(
    evidenceCallers,
    [],
    `禁止繞過 finalize.ts 直接呼叫 enforceFreebieEvidence：${evidenceCallers.join(", ")}`,
  );
});

test("契約對齊：taxonomy.ts 分類總數與 AGENTS.md / channel-query.ts 保持一致", () => {
  assert.equal(CATEGORY_KEYS.length, 26, "CATEGORY_KEYS 變動時須同步檢視 AGENTS.md 與 GLOSSARY.md");
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  assert.ok(agents.includes(`${CATEGORY_KEYS.length} categories`), "AGENTS.md 分類數與 taxonomy.ts 漂移");
  for (const channel of CHANNELS) {
    if (channel.key === "free") continue;
    const resolved = applyChannelQuery({ preset: channel.key });
    assert.ok(Object.keys(resolved).length > 1, `channel-query.ts 缺少頻道預設展開：${channel.key}`);
  }
});
