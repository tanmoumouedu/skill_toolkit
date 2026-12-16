# 两分支模型（main 产物支 / dev 生成器支）

本仓分两条长期分支，职责隔离：`main` 只承载可安装交付物、不跑检查；`dev` 承载生成器与全部闸门。产物支内容由投影脚本从 dev 生成态同步，勿手改 `main`。（products 为交付暂存支，见「投影」节）

## 分支职责

| 分支 | 定位 | 跟踪内容 | 闸门 |
| --- | --- | --- | --- |
| `main`（默认分支） | 产物支 / 安装下载入口 | 只含可安装交付物：MCP 运行时 5 件 + `mcp/README.md`；手写 skills（含 references）+ `skills/README.md`；12 平台入口（`kilocode`/`codebuddy`/`zcode` 的 `AGENTS.md` + `agents/`）；12 runtime packs；21 徽章（`.github/assets/badges/**`）；平台手写资产；`.github/workflows/*`（除 `sync-upstream.yml`）+ `.github/scripts/*`（除 `sync-upstream.sh`）+ `pull_request_template.md` + `rulesets/*.json` + `.coderabbit.yaml`；`README.md`、`LICENSE`、`.gitattributes`、`.gitignore`、`BRANCH-MODEL.md`、`PRODUCTS-MANIFEST.json` | 不跑 |
| `dev` | 生成器支 / 开发真相源 | `spec/**`、`checks/**`、根 `AGENTS.md`、`skill_toolkit.code-workspace`；手写 skills 源；生成态产物现生成、不跟踪（见 `.gitignore`） | checks + mcp + `build-agents --check` 全在此跑 |

## 生成态产物

- 24 件生成产物（12 平台入口 + 12 runtime packs）由 `node checks/build-agents.mjs` 生成。
- 21 件徽章（13 状态/风险 + 8 octicon）由 `node checks/build-status-badges.mjs` 生成。
- 二者在 dev 上 `ignore` 且不跟踪，由投影脚本复制进产物支。

## 投影（dev → main）

唯一入口：`node checks/publish-products.mjs <products-worktree>`。

- 白名单交付集（单一事实源 `checks/publish-products.mjs` 的 `DELIVERABLES`）。
- 前置（不该触发域即 fail-closed）：dev 源（`checks/run.mjs` 在场）/ 登记目标 / 交付集逐件在场。登记目标身份两级：basename 含 `products`（名称闸）＋父链收容（无链接/不可读段）；既有目标根携带 `.git` 时叠加强身份校验——HEAD 须逐字指向 `refs/heads/products`，他分支（含 dev）、游离 HEAD、gitdir 破损、`.git` 符号链接一律拒绝（`target-not-products-branch` / `target-git-unreadable` / `target-git-link`）；无 `.git` 目标根维持名称闸＋父链收容最小身份（分支身份不可由 git 证明，manifest 三方比对兜底内容完整性）。
- 事务：写目标 worktree → 三方比对（dev 字节 / main 当前字节 / manifest sha256）→ 全写校验后更新 `PRODUCTS-MANIFEST.json`。
- 手改产物支任一交付物即被三方比对判 `fail-closed`（`publish-refuses-non-dev-source`）。

### 投影命令速查（在 dev 工作树根顺序执行；提交/合并＝人类特权，Agent 只打印命令）

1. 建 products worktree（已有则跳过；产物为 `.git` 文件指向主仓 gitdir，HEAD=`ref: refs/heads/products`；路径以实际 worktree 目录名为准，名称闸只要求 basename 含 `products`——本仓现用 `..\products-dev`）：`git worktree add ..\products-dev products`
2. 投影（exit 0 输出 `PUBLISH OK written=N (manifest: PRODUCTS-MANIFEST.json)`；exit 1 逐条输出 `REJECT <path> :: <reason>`；前置：生成态产物已在 dev 侧生成——`node checks/build-agents.mjs` 与 `node checks/build-status-badges.mjs`）：`node checks/publish-products.mjs ..\products-dev`
3. 人工检查投影结果（`git -C ..\products-dev status --short -uall` 核对交付集与 PRODUCTS-MANIFEST 一致）
4. 确认无误后在 products worktree 提交并推送（提交/推送＝人类特权，Agent 只打印命令不代为执行）
5. 二象对账（逐路径比对交付集，CRLF→LF 归一；零漂移全 OK）：必须在提交之后执行——对账要求 products 检出干净，提交后的干净检出才是稳定对账对象：`node checks/branch-parity.mjs . ..\products-dev`
6. 对账全 OK 后经平台 PR 将 `products` 合入 `main`，随后移除临时 worktree：`git worktree remove ..\products-dev`

## 二象漂移对账

`checks/branch-parity.mjs`（常驻闸）：逐路径比 blob，要求生成件 / 徽章 / MCP 运行时 / 手写 skills / `.github/scripts` 两支逐字节相同；允许差异白名单＝`README.md`、`.gitignore`、根 `AGENTS.md`、`mcp/README.md`、`.coderabbit.yaml`、`PRODUCTS-MANIFEST.json`；产物支必须不含 `checks/`、`spec/`、`mcp/tests/`、`.github/workflows/sync-upstream.yml`、`.github/scripts/sync-upstream.sh`。 对账对文本做 CRLF→LF 归一后比对，含 NUL 的二进制原样；EOL 差异不判漂移（同一 LF blob 因 checkout 落地不同字节）。

- 常驻运行：`run.mjs` 仅在设置 `BRANCH_PARITY_PRODUCTS_ROOT` 时运行（不自动探测同级 `../products-dev`，避免过渡 worktree 的 untracked 源码残留误红）。显式三态：无该 env＝"不该触发域"（输出 SKIP 行明示）；显式设置但路径无效＝`FAIL branch-parity-config-invalid` 判红并非零退出（配置写错不得冒充检查通过）；有效配置＝实际比较两棵树。
- 合成回归：`node checks/branch-parity-selftest.mjs`（接入 `checks/package.json`）。

## 配置二象

- `.coderabbit.yaml`：dev 与 main 各一份。dev 侧 `base_branches` 含 `^dev$`（功能 PR 目标自动审查）；main 侧副本的 `path_filters` 不得屏蔽交付面（`!kilocode/**`、`!codebuddy/**`、`!zcode/**`、`!skills/runtime-*/**`）。
- `sync-upstream.yml` / `sync-upstream.sh`：仅 dev，产物支不携带（避免在 main 触发同步与强推 dev）。

## 工作流

- 改治理 / 生成器：在 `dev` 改 `spec/`、`checks/` 等，跑全套闸门取绿。
- 出交付物：dev 生成 → 投影到 products worktree → 经 PR 合入 `main`。
- 功能 PR 目标＝`dev`；`main` 保持默认分支（下载入口）。
