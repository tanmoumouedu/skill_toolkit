#!/usr/bin/env bash
# 承接 pr-cleanup-reset.yml「Reset Ephemeral Branch wip」内联 shell（逐字平移）。
# CI 引擎只负责环境/密钥/触发：以下变量由 YAML `env:` 注入（事件数据零 run: 插值）——
#   TARGET_BRANCH, PR_HEAD, MIRROR_BRANCH, GH_TOKEN_PAT, GITHUB_TOKEN；
#   GITHUB_REPOSITORY 为 runner 自带 env。凭证经 env 注入，可脱离引擎本地运行（Linux/git-bash/WSL）。
# 测试覆写面：PUSH_URL 覆写——注入本仓库（github.com/<GITHUB_REPOSITORY>）之外的
#   推送 URL 供集成测试指向本地 bare 仓库；生产环境缺省（CI/local 均不设该变量）不受影响。
set -euo pipefail

# 关键：actions/checkout 会注入 http.extraheader=GITHUB_TOKEN，优先级高于 URL 内嵌凭证，必须先清除
git config --unset-all http.https://github.com/.extraheader || true
# 选择推送凭证：PUSH_TOKEN（PAT，可更新工作流文件）优先，否则 GITHUB_TOKEN
# （${VAR:-} 形态：set -u 下 env 未注入该键时安全取空——本工作流不注入 GH_TOKEN_PAT，本地直接运行不崩）
if [ -n "${GH_TOKEN_PAT:-}" ]; then
  PUSH_URL="https://x-access-token:${GH_TOKEN_PAT}@github.com/${GITHUB_REPOSITORY}.git"
else
  PUSH_URL="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
  echo "::warning::未配置 PUSH_TOKEN；wip 含注入的工作流文件，回退推送可能被拒。"
fi
if [ -n "${PUSH_URL_OVERRIDE:-}" ]; then
  PUSH_URL="${PUSH_URL_OVERRIDE}"
fi

# 控制面 ref——与 sync-upstream.sh 同 env 键名同源；缺省保留 hub。
CONTROL_REF="${CONTROL_REF:-hub}"
# 预期远端目标 SHA（PR 合并提交 merge_commit_sha）——清理推送仅当远端仍指向该 SHA 时生效。
EXPECTED_SHA="${EXPECTED_SHA:-}"
if [ -z "${EXPECTED_SHA}" ]; then
  echo "::error::缺少 EXPECTED_SHA（PR merge_commit_sha）：无法以预期 SHA 约束远端 ${TARGET_BRANCH}，拒绝清理推送。"
  exit 1
fi
echo "PR successfully merged into temporary branch [${TARGET_BRANCH}]."
echo "PR source branch [${PR_HEAD}] will be left untouched."

# 上游同步源变量死依赖移除——本脚本重置流程（fetch 镜像/控制 ref → checkout → overlay → push）
#   全程不消费该仓库变量；原「校验非空否则 exit 1」只会造成私有仓/本地场景的误中止。
#   workflow YAML 注入面不动（env 键注入后无人消费，零副作用）。

# 回退方案：wip 不删除，直接重置到本仓库镜像分支（= 上游最新提交）。
# 等效于"回退 wip 到 a111 并丢弃 a111..a222 的全部合并内容"，且 wip 永远在场，
# 不留"分支已删等下一次 sync 才重建"的真空期。
# 重置后叠加 .github/ 自动化层（同步/清理并发覆盖防护）：重置把 wip 回退到镜像分支后
#   wip 不再携带自动化层（脚本/工作流/模板）——下一次 PR 自 wip 切出时 auto-fill-pr.yml 检出 wip
#   将找不到配套脚本（MODULE_NOT_FOUND）。从 origin/hub（控制分支）整目录叠加回 .github/ 再提交，
#   与 sync-upstream.sh 第 4 步同口径（原子整体，杜绝 MODULE_NOT_FOUND）。
# 唯一远程写点＝脚本末尾的最终 force push（重置＋overlay 一次提交完成）：overlay 前不得中间
#   推送——中间强推会让远程 wip 短暂成为裸镜像（无自动化层），该窗口内切出的 PR 即
#   MODULE_NOT_FOUND。
# 命令级短期凭证——第 11 行清除 extraheader 后 fetch 仍需认证（私有仓必败）；
#   -c 配置仅本进程生效、不持久化凭据；仅对 github.com HTTPS URL 生效，本地 file:// 测试面零影响。
FETCH_CRED_TOKEN="${GH_TOKEN_PAT:-${GITHUB_TOKEN:-}}"
FETCH_AUTH=()
if [ -n "${FETCH_CRED_TOKEN}" ]; then
  FETCH_AUTH=(-c "http.https://github.com/.extraheader=AUTHORIZATION: Basic $(printf 'x-access-token:%s' "${FETCH_CRED_TOKEN}" | base64 | tr -d '\n')")
fi
# 重建前核对仓库实际默认分支（ls-remote --symref origin HEAD，带命令级凭证）——
#   解析为空 fail-closed 中止；仅 TARGET_BRANCH 等于默认分支即中止（本脚本唯一远程写点是推送 TARGET_BRANCH）。
#   CONTROL_REF 仅 fetch 与 .github/ overlay 读取、从不推送，不构成默认分支重写面；且生产部署形态
#   默认分支即控制分支（见 sync-upstream.yml「在默认分支 hub 上永久生效」/「Checkout Control Branch
#   (default branch)」），CONTROL_REF 等于默认分支时不得中止，否则正常清理（默认=hub/控制=hub/目标=wip）被误挡。
default_branch="$(git "${FETCH_AUTH[@]}" ls-remote --symref origin HEAD 2>/dev/null | awk '/^ref: refs\/heads\// { sub(/^refs\/heads\//, "", $2); print $2; exit }' || true)"
if [ -z "${default_branch}" ]; then
  echo "::error::无法解析 origin 默认分支（git ls-remote --symref origin HEAD 返回空）：无法核验目标分支非默认分支，拒绝重建。"
  exit 1
fi
if [ "${TARGET_BRANCH}" = "${default_branch}" ]; then
  echo "::error::TARGET_BRANCH（${TARGET_BRANCH}）等于仓库默认分支（${default_branch}）：拒绝重建以防重写默认分支。"
  exit 1
fi
# 镜像分支不得同时是重置目标：TARGET==MIRROR 时「重置基线」即被重写分支自身——重置语义
#   失效，且随后的 overlay 提交会叠在镜像分支上污染基线（自身不能作为重置基线）。首个 fetch 前拒绝。
if [ "${MIRROR_BRANCH}" = "${TARGET_BRANCH}" ]; then
  echo "::error::MIRROR_BRANCH 与 TARGET_BRANCH 相同（${TARGET_BRANCH}）：分支不能作为自身重置基线，重置语义失效且 overlay 提交将污染镜像分支，拒绝重建。"
  exit 1
fi
# 脏工作区/暂存区拒绝：未提交面会被后续 overlay 整体卷入（git add -A + git commit 提交整个
#   index）——调用者预暂存的无关修改会随本次重建落盘。拒绝脏状态且不代删不代提交；
#   干净 CI 检出（actions/checkout）工作区干净，本闸不拦。
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "::error::工作区或暂存区存在未提交修改：拒绝在脏状态上重建分支（不会清除、也不会提交你的修改）。"
  exit 1
fi
# fetch --no-tags ＋ 显式 refspec：同名 tag 会在短名消歧中先于远程跟踪分支（tag 遮蔽），
#   禁用 tag 自动抓取并把两个消费 ref 精确落到 refs/remotes 命名空间。
git "${FETCH_AUTH[@]}" fetch --no-tags origin "+refs/heads/${MIRROR_BRANCH}:refs/remotes/origin/${MIRROR_BRANCH}"
git "${FETCH_AUTH[@]}" fetch --no-tags origin "+refs/heads/${CONTROL_REF}:refs/remotes/origin/${CONTROL_REF}"
# 本地 HEAD 必须先对齐「重置后的目标分支」再叠加：runner 检出面（hub）上 TARGET_BRANCH 的本地
#   分支可能停留在旧合并态——overlay 若叠在旧 HEAD 上会把合并内容带回远程 wip（污染回潮）。
#   checkout -B 强制把本地 TARGET_BRANCH 指到 origin/MIRROR_BRANCH（与 sync-upstream.sh 建枝同口径）。
git checkout -B "${TARGET_BRANCH}" "refs/remotes/origin/${MIRROR_BRANCH}"
# 【供应链闸】PR 合并进 wip 可夹带 .github/workflows/*（PR 面文件随合并存活）；overlay 只覆盖同名
#   路径、不删除 hub 没有的文件——夹带工作流会以仓库级凭证运行（pull_request_target 语义）。
#   叠加前整目录清除 .github/workflows，使 wip 仅保留 origin/hub（受信控制面）声明的工作流。
if [ -d .github/workflows ]; then
  git rm -rq --ignore-unmatch .github/workflows
fi
git checkout "refs/remotes/origin/${CONTROL_REF}" -- .github/
# 注意：镜像分支上 .github/ 可能整树未跟踪，`git diff HEAD -- .github/` 不显示未跟踪差异——
#   空差异判 no-op 会漏提交（实测夹具回归）。故先 `git add -A .github/` 收编未跟踪面，
#   再以「暂存区 vs HEAD 是否真有差异」决定是否提交（镜像分支恰与 hub 层同树时才 no-op）。
git add -A .github/
if git diff --cached --quiet; then
  echo ".github/ automation layer already aligned with origin/${CONTROL_REF}; no overlay commit needed."
else
  git commit -m "ci: overlay full automation layer onto ephemeral staging [skip ci]"
fi
# overlay 提交只在本地 TARGET_BRANCH 上成立——必须随重置一并推送到目标分支，
#   否则远程 wip 仍是裸镜像（无自动化层），下一次 PR 自 wip 切出即 MODULE_NOT_FOUND。
# 【推送诊断】overlay 提交恢复的工作流文件与 hub 逐字相同（同路径同内容已存在于同仓另一分支 →
#   免 workflow scope，GITHUB_TOKEN 可推）。若仍被远端拒（hub 上游变更致内容不同等），带行动指引
#   报拒绝原因后 fail-closed——绝不静默吞掉：远程 wip 缺自动化层即下一次 PR 的 MODULE_NOT_FOUND。
push_log="$(mktemp)"
if ! git push "${PUSH_URL}" "${TARGET_BRANCH}" "--force-with-lease=refs/heads/${TARGET_BRANCH}:${EXPECTED_SHA}" 2>&1 | tee "${push_log}"; then
  if grep -q 'without .workflows. permission' "${push_log}"; then
    echo "::error::最终推送被 GitHub 拒绝：GITHUB_TOKEN 无 workflow scope 且 overlay 工作流文件与 hub 不再逐字一致（豁免失效）。"
    echo "::error::处置：在 hub 分支核对 .github/workflows 与 wip 历史差异；需人工以带 workflow scope 的凭证推送一次，或恢复 hub 侧文件一致性。"
  else
    echo "::error::最终推送失败（详见上方 git 输出）：远程 wip 未获得 overlay 提交。"
  fi
  rm -f "${push_log}"
  exit 1
fi
rm -f "${push_log}"
echo "Ephemeral branch [${TARGET_BRANCH}] has been reset to [${MIRROR_BRANCH}] (= upstream latest)."
echo "Ephemeral branch [${TARGET_BRANCH}] automation layer re-overlaid from origin/${CONTROL_REF}."
