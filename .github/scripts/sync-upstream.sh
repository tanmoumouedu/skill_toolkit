#!/usr/bin/env bash
# 承接 sync-upstream.yml「Fetch Upstream & Provision Ephemeral Branch wip」内联 shell（逐字平移）。
# CI 引擎只负责环境/密钥/触发：以下变量由 YAML `env:` 注入（事件数据零 run: 插值）——
#   UPSTREAM_REPO, GH_TOKEN_PAT, GITHUB_TOKEN, UPSTREAM_BRANCH, MIRROR_BRANCH, STAGING_BRANCH；
#   GITHUB_REPOSITORY 为 runner 自带 env。凭证经 env 注入，可脱离引擎本地运行（Linux/git-bash/WSL）。
set -euo pipefail

# 0. 选择推送凭证：PUSH_TOKEN（PAT，可更新工作流文件）优先，否则 GITHUB_TOKEN（无法推含工作流的分支）
#    （${VAR:-} 形态：set -u 下 env 未注入该键时安全取空——CI 恒注入，本地直接运行不崩）
# 关键：actions/checkout 会注入 http.extraheader=GITHUB_TOKEN，优先级高于 URL 内嵌凭证，
# 必须先清除，否则 PAT 永远不生效、推送恒以 App 身份被拒
git config --unset-all http.https://github.com/.extraheader || true
if [ -n "${GH_TOKEN_PAT:-}" ]; then
  PUSH_URL="https://x-access-token:${GH_TOKEN_PAT}@github.com/${GITHUB_REPOSITORY}.git"
  echo "使用 PUSH_TOKEN 推送（支持工作流文件）。"
else
  PUSH_URL="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
  echo "::warning::未配置 PUSH_TOKEN；若上游分支包含 .github/workflows/* 推送将被拒绝。Settings → Secrets and variables → Actions 新增 PUSH_TOKEN。"
fi

# 测试覆写面：PUSH_URL_OVERRIDE 指向本地 bare 仓库供集成测试免网执行；
#   生产环境缺省（CI/local 均不设该变量）不受影响。
if [ -n "${PUSH_URL_OVERRIDE:-}" ]; then
  PUSH_URL="${PUSH_URL_OVERRIDE}"
fi

# 控制面 ref——两脚本（sync/cleanup）同 env 键名同源；缺省保留经配置继续用 hub 的能力。
#   首个远程写前预验其在场且携带自动化层（见第 1b 步）。
CONTROL_REF="${CONTROL_REF:-hub}"

# 1. 探测上游仓库：手动输入 > 仓库变量 > 自动探测 fork parent（fork 仓库元数据自带，无需用户配置）
if [ -z "${UPSTREAM_REPO}" ]; then
  echo "UPSTREAM_REPO 未显式配置，自动探测 fork parent..."
  # 可观测性：curl 失败（连接拒绝/超时/404/jq 缺失）与「非 fork（parent 缺席）」必须区分——
  #   || true 仅兜住 set -e 抢跑（保证 ::error:: 诊断可达），curl 退出码经 PIPESTATUS 捕获后分路报形态。
  curl_exit=0
  UPSTREAM_REPO="$(curl -sf "https://api.github.com/repos/${GITHUB_REPOSITORY}" \
    -H "Authorization: Bearer ${GITHUB_TOKEN}" \
    | jq -r '.parent.full_name // empty')" || curl_exit=${PIPESTATUS[0]}
  if [ "${curl_exit}" -ne 0 ]; then
    echo "::warning::探测请求失败（curl exit=${curl_exit}：网络不可达/鉴权失败/响应非 JSON/jq 缺失），无法区分是否 fork；按 parent 缺席继续走缺省诊断。"
  fi
fi
if [ -z "${UPSTREAM_REPO}" ]; then
  echo "::error::无法确定上游仓库：本仓库不是 fork（无 parent）。请在 workflow_dispatch 表单填写 upstream_repo，或设置仓库变量 UPSTREAM_REPO。"
  exit 1
fi
# 自指闸（首个 fetch/push 前）：上游配置指向本仓库时同步退化为自我覆盖（fork 自抓自，
#   强推镜像/staging 分支改写自身历史）——GitHub 仓库名 owner/repo 大小写不敏感，故
#   不区分大小写比较。命中即跳过同步并成功退出，绝不触碰任何 fetch/push。
if [ "$(printf '%s' "${UPSTREAM_REPO}" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "${GITHUB_REPOSITORY}" | tr '[:upper:]' '[:lower:]')" ]; then
  echo "::notice::UPSTREAM_REPO (${UPSTREAM_REPO}) 与本仓库 (GITHUB_REPOSITORY) 相同，跳过自同步。"
  exit 0
fi
echo "上游仓库: ${UPSTREAM_REPO}"
# 测试覆写面：UPSTREAM_URL_OVERRIDE 指向本地 bare 仓库供集成测试免网执行；
#   生产环境缺省（CI/local 不设该变量）仍走 https://github.com/<UPSTREAM_REPO>.git。
if [ -n "${UPSTREAM_URL_OVERRIDE:-}" ]; then
  UPSTREAM_URL="${UPSTREAM_URL_OVERRIDE}"
else
  UPSTREAM_URL="https://github.com/${UPSTREAM_REPO}.git"
fi
# 1a. 分支名安全闸（首个网络/推送动作前强制执行）：workflow_dispatch 入参直通 refs/heads 强推面——
#   ① 不合 Git 分支名规则（ref-format 检查）的值会让 push 失败或产生歧义 ref；
#   ② 任一分支名为 hub 会把上游内容强推覆盖控制分支（自动化层被抹，引擎自毁）；
#   ③ MIRROR_BRANCH == STAGING_BRANCH 会让"镜像基线"与"PR 沙盒"互相覆盖，基线失守。
#   校验失败立即退出，绝不触碰任何 fetch/push。
check_branch_name() {
  case "$1" in
    ''|-*|*..*|*[@[:space:]~^:?*\[]*|*.lock|*/'|'*) return 1 ;;
  esac
  case "$1" in
    */.|/.|/./*|*./|*/.|*//|*.) return 1 ;;
  esac
  return 0
}
for _b in "${MIRROR_BRANCH}" "${STAGING_BRANCH}"; do
  if ! check_branch_name "${_b}"; then
    echo "::error::分支名不合法：${_b}（含空格/控制符/../*/@{/尾点尾斜杠/.lock 等，见 git check-ref-format）。"
    exit 1
  fi
done
if [ "${MIRROR_BRANCH}" = "${CONTROL_REF}" ] || [ "${STAGING_BRANCH}" = "${CONTROL_REF}" ]; then
  echo "::error::MIRROR_BRANCH/STAGING_BRANCH 不得为控制分支（CONTROL_REF=${CONTROL_REF}）：强推将覆盖自动化层所在的控制面。"
  exit 1
fi
if [ "${MIRROR_BRANCH}" = "${STAGING_BRANCH}" ]; then
  echo "::error::MIRROR_BRANCH 与 STAGING_BRANCH 相同（${MIRROR_BRANCH}）：镜像基线与 PR 沙盒共用分支会互相覆盖。"
  exit 1
fi
# 默认分支保护——首个远程写前核对仓库默认分支不是镜像/沙盒分支（默认分支被配成
#   二者之一时强推将以上游内容覆盖默认分支）。API 不可达/解析失败 → fail-closed 拒绝。
#   闸只以推送目标（PUSH_URL_OVERRIDE）为键——仅 UPSTREAM_URL_OVERRIDE 指向本地上游夹具时
#   仍必须核对默认分支（本地推送夹具零网络仍由 PUSH_URL_OVERRIDE 免检）。
if [ -z "${PUSH_URL_OVERRIDE:-}" ]; then
  sync_default_branch="$(curl -sf "https://api.github.com/repos/${GITHUB_REPOSITORY}" -H "Authorization: Bearer ${GITHUB_TOKEN}" | jq -r '.default_branch // empty' || true)"
  if [ -z "${sync_default_branch}" ]; then
    echo "::error::无法读取仓库默认分支（API 不可达/解析失败）：无法核验镜像/沙盒分支非默认分支，拒绝远程写。"
    exit 1
  fi
  if [ "${sync_default_branch}" = "${MIRROR_BRANCH}" ] || [ "${sync_default_branch}" = "${STAGING_BRANCH}" ]; then
    echo "::error::仓库默认分支为 ${sync_default_branch}，与镜像/沙盒分支相同——强推将覆盖默认分支，拒绝远程写。"
    exit 1
  fi
fi
# upstream remote 已存在时核对并纠正 URL——`|| true` 静默吞 remote-add 冲突会让后续
#   fetch 用旧地址抓取错误源；缺席时正常 add。随后 fetch 恒按本次解析地址。
if git remote get-url upstream >/dev/null 2>&1; then
  CUR_UPSTREAM_URL="$(git remote get-url upstream)"
  if [ "${CUR_UPSTREAM_URL}" != "${UPSTREAM_URL}" ]; then
    echo "upstream remote 已存在且 URL 不一致，纠正为本次解析地址。"
    git remote set-url upstream "${UPSTREAM_URL}"
  fi
else
  git remote add upstream "${UPSTREAM_URL}"
fi
# upstream fetch 独立只读凭证——私有 UPSTREAM_REPO 需仅具备该仓读取权限的凭证
#   （UPSTREAM_FETCH_TOKEN，如对上游只授 Contents: Read 的 fine-grained PAT）；严禁复用
#   PUSH_TOKEN/GITHUB_TOKEN（凭证按仓隔离：同步凭证不得顺带获得上游读取权）。未设时
#   保持匿名 fetch（公开上游照常；私有上游 401 按 set -e 中止——fail-closed 语义不变）。
#   仅对 https://github.com/* 上游 URL 生效（与 FETCH_AUTH 同主机匹配面）；UPSTREAM_URL_OVERRIDE
#   指向 file:// 等本地测试面不命中该主机，凭证不注入（本地集成测试零影响）。
UPSTREAM_FETCH_AUTH=()
if [ -n "${UPSTREAM_FETCH_TOKEN:-}" ] && [[ "${UPSTREAM_URL}" == https://github.com/* ]]; then
  UPSTREAM_FETCH_AUTH=(-c "http.https://github.com/.extraheader=AUTHORIZATION: Basic $(printf 'x-access-token:%s' "${UPSTREAM_FETCH_TOKEN}" | base64 | tr -d '\n')")
fi
# fetch --no-tags ＋ 显式 refspec：同名 tag 会在短名消歧中先于远程跟踪分支（tag 遮蔽），
#   禁用 tag 自动抓取并把上游消费 ref 精确落到 refs/remotes 命名空间。
git "${UPSTREAM_FETCH_AUTH[@]}" fetch --no-tags upstream "+refs/heads/${UPSTREAM_BRANCH}:refs/remotes/upstream/${UPSTREAM_BRANCH}"

# 平移（同 pr-cleanup-reset.sh:43-49 形态）：命令级短期凭证——本脚本前部已清除 checkout
#   注入的 extraheader，控制分支 fetch 仍需认证（私有目标仓必 401 → exit 1 阻断整个同步）；
#   -c 配置仅本进程生效、不持久化凭据；仅对 github.com HTTPS URL 生效，本地 file:// 测试面零影响。
#   仅对控制分支 origin fetch 生效——外部 upstream fetch 与本仓凭证无关，严禁复用；凭证清除行为不变。
FETCH_CRED_TOKEN="${GH_TOKEN_PAT:-${GITHUB_TOKEN:-}}"
FETCH_AUTH=()
if [ -n "${FETCH_CRED_TOKEN}" ]; then
  FETCH_AUTH=(-c "http.https://github.com/.extraheader=AUTHORIZATION: Basic $(printf 'x-access-token:%s' "${FETCH_CRED_TOKEN}" | base64 | tr -d '\n')")
fi

# 控制面预验（首个远程写之前）——控制 ref 必须在 origin 在场且携带 .github/ 自动化层；
#   缺席即退出，绝不强推任何镜像分支（修复「镜像先推、随后 fetch 崩」的顺序缺陷）。
# fetch --no-tags ＋ 显式 refspec：同名 tag 会在短名消歧中先于远程跟踪分支（tag 遮蔽），
#   禁用 tag 自动抓取并把控制 ref 消费面精确落到 refs/remotes 命名空间。
if ! git "${FETCH_AUTH[@]}" fetch --no-tags origin "+refs/heads/${CONTROL_REF}:refs/remotes/origin/${CONTROL_REF}"; then
  echo "::error::控制 ref origin/${CONTROL_REF} 不存在或无法拉取（CONTROL_REF=${CONTROL_REF}）；拒绝推送任何镜像分支。"
  exit 1
fi
if [ -z "$(git ls-tree "refs/remotes/origin/${CONTROL_REF}" --name-only -- .github/)" ]; then
  echo "::error::控制 ref origin/${CONTROL_REF} 缺少 .github/ 自动化层；拒绝继续（overlay 将无可信源）。"
  exit 1
fi

# 2. 更新本仓库镜像 dev（强制对齐上游 dev，丢弃本地镜像上的任何漂移）。
# 【供应链闸】上游 .github/workflows/* 不得随镜像进入本仓执行面：镜像分支位于本仓上下文，
#   恶意上游工作流（如 on:push branches:[dev]）会在本仓带 secrets 触发。故镜像推送前先在上游
#   tip 上整目录剥离 .github/workflows 再推净化树；wip 仍自 upstream/ 引用建枝（第 3 步）并另行
#   整目录清除＋overlay（第 4 步），本净化不影响 wip 构建，仅使镜像分支本身不携带未受信工作流。
git checkout -B __mirror_sanitized__ "refs/remotes/upstream/${UPSTREAM_BRANCH}"
if [ -d .github/workflows ]; then
  git rm -rq --ignore-unmatch .github/workflows
fi
if git diff --cached --quiet; then
  echo "上游未携带 .github/workflows，镜像分支保持上游树逐字。"
else
  git commit -m "ci: strip upstream-carried workflows from mirror branch [skip ci]"
fi
# 已核验镜像提交固化：净化提交确定后（含无需净化的路径——此时 HEAD 即上游树顶）保存提交 ID。
#   推送消费该 SHA 而非本地分支名——__mirror_sanitized__ 是可被重置的可变状态，按 SHA 推送
#   确保落到的是刚核验过的净化树提交。
MIRROR_BASE="$(git rev-parse HEAD)"
# 镜像推送延后——与 wip 合并为脚本末尾的一次原子推送（任一 ref 失败两分支皆不落）。

# 3. 基于上游最新提交重建临时分支 wip（若存在旧 wip 直接覆盖，等效回退到上游最新提交）
git checkout -B "${STAGING_BRANCH}" "refs/remotes/upstream/${UPSTREAM_BRANCH}"

# 4. 【关键破局步】：从默认分支（中转控制分支）overlay 整个 .github/ 自动化层到 wip
# 触发 yml + 脚本 + 模板 + 资产是一个原子整体，整目录覆盖结构上杜绝 MODULE_NOT_FOUND；
# 只盖 .github/ 不碰产品代码，PR diff 干净。wip 上有了 auto-fill-pr.yml，
# 其 ref:base_ref 检出 wip 时即可看到配套的 auto-fill-pr.mjs。
# 【供应链闸】overlay 只覆盖同名路径、不删除控制 ref 没有的文件——上游 dev 若携带 .github/workflows/*，
#   会被原样带进 wip；wip 上的工作流以仓库级 PUSH_TOKEN 运行（pull_request_target 语义），攻击者
#   借 PR 合并夹带的工作流即可窃取凭证。故叠加前先整目录清除上游带来的 .github/workflows，
#   使 wip 仅保留控制 ref（受信控制面）声明的工作流。控制 ref 已在第 1b 步预验时 fetch，
#   此处不重复 fetch。
if [ -d .github/workflows ]; then
  git rm -rq --ignore-unmatch .github/workflows
fi
git checkout "refs/remotes/origin/${CONTROL_REF}" -- .github/
# 控制面若携带根级 CodeRabbit 配置一并 overlay 为受信版本；缺席则不 fatal（生产同步不因上游无该文件而中断）
git checkout "refs/remotes/origin/${CONTROL_REF}" -- .coderabbit.yaml 2>/dev/null || true
git add .github/
if [ -e .coderabbit.yaml ]; then git add .coderabbit.yaml; fi

# overlay 提交不再吞错——有暂存差异时提交失败立即中止（set -e 语义恢复，参照
#   pr-cleanup-reset.sh 的 diff --cached 判定口径）；原 `|| true` 会让提交失败仍推送、远程 wip 丢自动化层。
if git diff --cached --quiet; then
  echo "wip tree already aligned with the automation layer; no overlay commit needed."
else
  git commit -m "ci: overlay full automation layer onto ephemeral staging [skip ci]"
fi

# 5. 一次原子推送——镜像与 wip 原子发布（GitHub 支持多 ref 原子推送）；
#    任一 ref 被拒 → 两分支皆不落，杜绝半程远端状态。
git push --atomic "${PUSH_URL}" "${MIRROR_BASE}:refs/heads/${MIRROR_BRANCH}" "${STAGING_BRANCH}:refs/heads/${STAGING_BRANCH}" --force
echo "Ephemeral staging branch [${STAGING_BRANCH}] is ready for PR testing."
