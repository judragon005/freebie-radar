#!/usr/bin/env node
/**
 * 生成 GitHub Release 正文。
 *
 * 骨架用 GitHub 官方格式（## What's Changed / ## New Contributors / **Full Changelog**），
 * 另外补三块仓库自己的东西：CHANGELOG 对应版本的中文分节、贡献者计数、镜像标签。
 *
 * 用法：
 *   node scripts/release-notes.mjs --tag v1.4.0
 *   node scripts/release-notes.mjs --tag v1.4.0 --out notes.md
 *   node scripts/release-notes.mjs --tag v1.4.0 --prev v1.3.1   # 手动指定对比基线
 *
 * 归属规则（谁算贡献者、谁算机器人、谁算首次贡献）见 docs/release.md。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_BOT_NAMES = new Set(["pi", "YG", "T3 Code"]);
const EMAIL_ALIASES = new Map([
  ["github@nohara.eu.org", "noir017"],
  ["fjcqv@qq.com", "fjcqv"],
]);
const SKIP_SUBJECT = /^(chore\(release\)|chore:\s*(release|bump)|Release\s+v?\d)/i;
const IMAGE = "zichuanlan/freebie-radar";
let preferredCache = null; // 懒加载：登录名大小写偏好表，见 canonicalLogin

const opts = parseArgs(process.argv.slice(2));
const tag = opts.tag || process.env.GITHUB_REF_NAME || "";
if (!tag) die("缺少 --tag（或环境变量 GITHUB_REF_NAME）");

const { owner, repo } = repoSlug();
const prev = opts.prev ? opts.prev : nearestTag(`${tag}^`);
const version = normalizeVersion(tag);

const changelog = changelogSection(version);
const commits = commitsIn(prev ? `${prev}..${tag}` : tag);
const contributors = collectContributors(commits);
const newContributors = findNewContributors(commits, prev);

const body = render({ tag, prev, commits, contributors, newContributors, changelog });

if (opts.out) {
  writeFileSync(path.resolve(ROOT, opts.out), body + "\n", "utf8");
  process.stderr.write(`已写入 ${opts.out}（${body.split("\n").length} 行）\n`);
} else {
  process.stdout.write(body + "\n");
}

/* ---------------------------------------------------------------- git 读取 */

function git(argv) {
  try {
    return execFileSync("git", argv, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : String(error && error.message);
    die(`git ${argv.join(" ")} 失败：${stderr}`);
  }
}

function nearestTag(ref) {
  try {
    const out = execFileSync("git", ["describe", "--tags", "--abbrev=0", ref], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null; // 首个 tag：没有可比对的基线
  }
}

function repoSlug() {
  const raw = process.env.GITHUB_REPOSITORY || git(["remote", "get-url", "origin"]);
  const match = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(raw.trim());
  if (!match) die(`认不出 GitHub 仓库地址：${raw}`);
  return { owner: match[1], repo: match[2] };
}

/* ------------------------------------------------------- CHANGELOG 与提交 */

function normalizeVersion(value) {
  const match = /v?(\d+\.\d+\.\d+)/.exec(value);
  return match ? match[1] : value;
}

/** 取 CHANGELOG 里 `## 2026-12-06 · v1.4.0` 到下一个 `## ` 之间的正文 */
function changelogSection(ver) {
  let lines;
  try {
    lines = readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
  const start = lines.findIndex((line) => {
    const match = /^##\s+(.*?)\s*·\s*v?(\d+\.\d+\.\d+)\s*$/.exec(line);
    return Boolean(match) && match[2] === ver;
  });
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  const slice = (end === -1 ? rest : rest.slice(0, end)).join("\n");
  return slice.replace(/^\s*\n/, "").replace(/\s+$/, "") || null;
}

function commitsIn(range) {
  const format = "%H%x1f%an%x1f%ae%x1f%s";
  const out = git(["log", "--no-merges", "--reverse", `--format=${format}`, range]);
  if (!out) return [];
  return out
    .split("\n")
    .map((line) => {
      const [sha, author, email, subject] = line.split("\x1f");
      return { sha, author, email, subject: subject || "" };
    })
    .filter((commit) => commit.sha && !SKIP_SUBJECT.test(commit.subject))
    .map((commit) => {
      const pr = /\(#(\d+)\)\s*$/.exec(commit.subject) || /\s#(\d+)\s*$/.exec(commit.subject);
      const subject = commit.subject.replace(/\s*\(#\d+\)\s*$/, "").trim();
      return {
        ...commit,
        subject,
        login: canonicalLogin(loginOf(commit.author, commit.email)),
        pr: pr ? Number(pr[1]) : null,
      };
    });
}

function loginOf(author, email) {
  const alias = EMAIL_ALIASES.get(email);
  if (alias) return alias;
  if (FAKE_BOT_NAMES.has(author) || email.endsWith("@local")) return owner;
  const noreply = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/.exec(email);
  if (noreply) return noreply[1];
  if (/^[A-Za-z0-9][A-Za-z0-9-]{1,38}$/.test(author)) return author;
  return owner;
}

/**
 * GitHub 登录名大小写敏感：同一个人的邮箱可能一条是 `139305401+ZiChuanLan@…`，
 * 另一条是 `zichuanlan@…`（无数字前缀）。优先用仓库 owner 与带数字前缀的那份写法。
 */
function canonicalLogin(login) {
  if (login.toLowerCase() === owner.toLowerCase()) return owner;
  preferredCache ||= preferredLogin(git(["log", "--format=%ae"]).split("\n"));
  return preferredCache.get(login.toLowerCase()) || login;
}

function preferredLogin(logins) {
  const map = new Map();
  map.set(owner.toLowerCase(), owner);
  for (const [email, login] of EMAIL_ALIASES) map.set(login.toLowerCase(), login);
  for (const email of logins) {
    const numbered = /^\d+\+([A-Za-z0-9-]+)@users\.noreply\.github\.com$/.exec(email);
    if (numbered) map.set(numbered[1].toLowerCase(), numbered[1]);
  }
  return map;
}


/* -------------------------------------------------------------- 贡献者 */

function collectContributors(commits) {
  const map = new Map();
  for (const commit of commits) {
    const entry = map.get(commit.login) || { login: commit.login, count: 0, first: commit };
    entry.count += 1;
    map.set(commit.login, entry);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login));
}

function findNewContributors(commits, base) {
  if (!base) return [];
  // 首次贡献按「登录名」判，不按邮箱：同一个人换邮箱（zichuanlan@ 无数字前缀的那份）
  // 会被误判成新人，所以先把整段历史的每次提交都归到登录名，再取每人最早出现的位置。
  const history = git(["log", "--reverse", "--format=%H%x1f%ae%x1f%an"])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, email, author] = line.split("\x1f");
      return { sha, login: canonicalLogin(loginOf(author, email)) };
    });
  const baseIndex = history.findIndex((entry) => entry.sha === shaOf(base));
  if (baseIndex === -1) return [];

  const firstSeen = new Map();
  history.forEach((entry, index) => {
    if (!firstSeen.has(entry.login)) firstSeen.set(entry.login, index);
  });

  const firstInRange = new Map();
  for (const commit of commits) {
    if (!firstInRange.has(commit.login)) firstInRange.set(commit.login, commit);
  }

  return [...firstInRange.entries()]
    .filter(([login]) => (firstSeen.get(login) ?? Number.MAX_SAFE_INTEGER) > baseIndex)
    .sort((a, b) => firstSeen.get(a[0]) - firstSeen.get(b[0]))
    .map(([login, first]) => ({
      login,
      ref: first.pr ? `#${first.pr}` : first.sha.slice(0, 7),
      url: first.pr
        ? `https://github.com/${owner}/${repo}/pull/${first.pr}`
        : `https://github.com/${owner}/${repo}/commit/${first.sha}`,
    }));
}

function shaOf(ref) {
  return git(["rev-parse", `${ref}^{commit}`]); // 注解 tag 的 sha 是 tag 对象，必须剥到 commit
}

/* ---------------------------------------------------------------- 输出 */

function render({ tag: currentTag, prev: base, commits, contributors, newContributors, changelog }) {
  const lines = [];
  const baseUrl = `https://github.com/${owner}/${repo}`;
  // 仓库 owner 自己不用署名：既没信息量，GitHub 又会把「提到自己」渲染成高亮，
  // 维护者看自己的 release 时满屏黄块
  const others = contributors.filter((contributor) => contributor.login !== owner);

  lines.push("## What's Changed");
  if (changelog) lines.push("", changelog);
  if (commits.length) {
    lines.push("", "### 提交", "");
    for (const commit of commits) {
      const ref = commit.pr ? `#${commit.pr}` : commit.sha.slice(0, 7);
      const url = commit.pr ? `${baseUrl}/pull/${commit.pr}` : `${baseUrl}/commit/${commit.sha}`;
      const author = commit.login === owner ? "" : ` — @${commit.login}`;
      lines.push(`* ${commit.subject}${author} · [${ref}](${url})`);
    }
  }

  if (others.length) {
    lines.push("", "## 贡献者", "");
    for (const contributor of others) {
      lines.push(`* @${contributor.login} · ${contributor.count} 次提交`);
    }
  }

  if (newContributors.length) {
    lines.push("", "## New Contributors", "");
    for (const contributor of newContributors) {
      lines.push(`* @${contributor.login} made their first contribution in [${contributor.ref}](${contributor.url})`);
    }
  }

  lines.push("", "## 镜像", "", `\`${IMAGE}:${currentTag}\``);
  lines.push(
    "",
    base
      ? `**Full Changelog**: ${baseUrl}/compare/${base}...${currentTag}`
      : `**Full Changelog**: ${baseUrl}/releases/tag/${currentTag}`,
  );

  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/* ---------------------------------------------------------------- 小工具 */

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      parsed[key] = next;
      index += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

function die(message) {
  process.stderr.write(`release-notes: ${message}\n`);
  process.exit(1);
}
