# 发版与更新日志

版本号写在 `package.json`（`/health` 的 `version` 取自它），对应 `vX.Y.Z` 的 git tag，
Release 正文由脚本生成，不手写。

## 发版流程

```bash
# 1. CHANGELOG.md：把「未发布」那一节改成 `## 2026-12-07 · v1.5.0`
# 2. package.json 的 version 改成 1.5.0
pnpm test && pnpm typecheck && pnpm i18n:check

git add CHANGELOG.md package.json <改动的文件>
git commit -m "chore(release): v1.5.0"
git tag v1.5.0
git push origin main --tags
```

推 tag 之后 `.github/workflows/release.yml` 会跑 `scripts/release-notes.mjs` 建 Release；
同时 `docker.yml` 构建 `zichuanlan/freebie-radar:v1.5.0`（多架构 amd64/arm64）。
Release 已经存在时会改成更新正文，所以补写历史版本可以直接改 CHANGELOG 后重跑。

## 正文结构

骨架沿用 GitHub 官方格式，另加三块仓库自己的内容：

```markdown
## What's Changed
<CHANGELOG.md 里该版本那一节，原样搬过来>

### 提交
* <commit 标题> — @<作者> · [#PR](…)

## 贡献者
* @someone · 2 次提交

## New Contributors
* @someone made their first contribution in [#10](…)

## 镜像
`zichuanlan/freebie-radar:v1.5.0`

**Full Changelog**: https://github.com/ZiChuanLan/freebie-radar/compare/v1.4.0...v1.5.0
```

要点：

- `What's Changed` 的正文来自 CHANGELOG，所以**发版前必须先把 CHANGELOG 那一节写好**；
  没有对应分节时退化成纯提交列表。
- 提交列表里 `chore(release):` 这类发版提交会被跳过，PR 提交自动链到 `pull/N`，
  其余链到 `commit/<sha>`。仓库 owner 自己的提交不写 `@` 署名，`## 贡献者` 也只列外部贡献者
  —— GitHub 会把「提到自己」渲染成高亮，维护者看自己的 Release 没必要满屏黄块。
- 对比基线取 `git describe --tags --abbrev=0 <tag>^`，即最近的祖先 tag；
  tag 打在非主干分支上时可以用 `--prev` 手动指定。

## 归属规则

| 情况 | 归到 |
| --- | --- |
| 邮箱是 `123456+login@users.noreply.github.com` | 该 `login`（大小写按数字前缀那份） |
| 邮箱是 `login@users.noreply.github.com`（无前缀） | `login`，大小写回退到仓库 owner |
| 邮箱以 `@local` 结尾，或作者名是 `pi` / `YG` / `T3 Code` | 仓库 owner（跑在这台机器上的 agent，不是外部贡献者） |
| `github@nohara.eu.org`、`fjcqv@qq.com` | `noir017`、`fjcqv`（`EMAIL_ALIASES` 显式表） |
| 作者名本身就是合法 GitHub 登录名 | 用作者名 |

「首次贡献」按**登录名**判：取该人全量历史里最早一次提交，若晚于对比基线的提交位置就算新人。
同一个人换邮箱不会被判成新人。

## 本地预览与回填

```bash
# 打印某个 tag 的正文，不发任何请求
pnpm release:notes --tag v1.4.0

# 写到文件，再手动更新既有 Release
pnpm release:notes --tag v1.4.0 --out /tmp/notes.md
gh release edit v1.4.0 --notes-file /tmp/notes.md
```

脚本只读本地 git 与 `CHANGELOG.md`，不访问网络，也不修改仓库。
