---
name: rework-human-clean
description: REWORK=HUMAN_CLEAN 自洁契约与现场清理 runbook。当 PR-Reviewer 复审报告标注 REWORK=HUMAN_CLEAN（方案方向性错误）、执行现场被判定污染需要终止并清理、或人类要求按自洁契约处置在途改动时使用。承载①②③三步清理命令配方（git status 三态通读／git stash push -u 可逆通道／git restore＋git clean 限定路径破坏性清理）与 pathspec :(literal) 转义细则。
---

# 自洁契约（REWORK=HUMAN_CLEAN）现场清理配方

## 触发域

- PR-Reviewer 判定 `VERDICT: NO-GO` 且报告标注 `REWORK=HUMAN_CLEAN`（方案方向性错误）；
- 执行现场被判定污染（改动集含计划外文件、方向性返修）需要终止并清理；
- 人类明确要求按自洁契约处置在途改动。

不触发域：局部实现缺陷（`REWORK=IN_PLACE`）走就地修复，不适用本配方。

## 判定语义

`REWORK=HUMAN_CLEAN`＝设计方向错误，禁止在污染现场叠加补丁；`REWORK=IN_PLACE`＝局部缺陷，就地微创修复。判 HUMAN_CLEAN 时 Agent 必须**立即终止执行**，逐字打印下列清理命令原文，提示人类在宿主终端**按序处置、不得跳步**；严禁先打补丁再清理。

## 三步清理配方

① 先运行 `git status --short -uall` 通读，区分 `??`（未跟踪）／`M`（未暂存改动）／`M`（已暂存）三态，确认清理半径只覆盖本计划 Files 声明；

② 半径内若混有非本计划的在途改动，改用**可逆**通道 `git stash push -u -m "discarded-本计划标识" -- :(literal)<路径1> :(literal)<路径2> …`——`-m` 及消息参数必须置于 `--` 之前，`--` 之后仅逐一列出①中已核对、确认属于本计划的文件路径，每个路径**必须带 `:(literal)` 前缀**（Git 字面量 pathspec：路径中的 `*`、`?`、`[`、`]` 等特殊字符按字面匹配，不会作为 glob 展开到指定路径之外）；路径含 shell 特殊字符时，引用单位＝整个 `:(literal)` 参数（含前缀）按目标 shell 的引用规则整体加引号，不得只引路径部分（两层防护：shell 层引用防 shell 展开，`:(literal)` 防 Git pathspec glob 展开），**严禁**把 `git status` 的原始输出未经引用处理直接拼入可执行命令，严禁无 pathspec 的整仓 stash（会把不在本计划半径内的他方在途改动一并收起）；stash 命令**确认成功退出后方可**继续后续步骤；路径无法逐一确认时，不对该部分执行 stash，交人类逐项手工处置（`本计划标识` 替换为当次计划文件名去 `.md` 后缀的实字符串）；同一文件同时含本计划改动与他方改动（无法整文件归属本计划）时，停止对该文件的自动 stash——stash 为文件级，会把混入的他方改动一并收起——交人类分离后仅处理其余路径；

③ 仅在确认无保留价值时，才执行**限定路径**的破坏性清理，按 HEAD 是否含该路径分流：HEAD 中存在的路径用 `git restore --staged --worktree --source=HEAD -- :(literal)<路径1> :(literal)<路径2> …`（路径逐一带 `:(literal)` 前缀，防 pathspec glob 逃逸；同时从暂存区与工作树清除，确保已暂存与未暂存改动一并消除；仅恢复工作树的 `git checkout -- <路径>` 不清 index，不得替代）；HEAD 中不存在但已暂存的新增文件 `--source=HEAD` 无法恢复，须单独处理——先 `git restore --staged -- :(literal)<新增路径1> :(literal)<新增路径2> …` 摘出暂存，再将其工作树路径并入后续 `git clean` 清单；两类清单为空时跳过对应命令；最后对未跟踪/忽略文件逐一确认无保留价值后，先 `git clean -n -f -x -- ':(literal)<单文件>'` 干跑核对比清单仅含该路径，再 `git clean -f -x -- ':(literal)<单文件>'` 删除（清单含上句并入的新增文件工作树路径，逐一带 `:(literal)` 前缀，严禁目录路径参数与扩大范围）。本步所有 pathspec 参数与 ② 同款按目标 shell 引用规则整体引用整个 `:(literal)` 参数（含前缀），不得只引路径部分，路径含引号/变量展开字符时一并安全转义；路径无法逐一确认时，指示人类对未确认项逐项手工处置。严禁整仓无参形态 `git checkout -- .`、`git restore -- .` 与 `git clean -fd`。

## 代执行四条件门

Agent 先输出命令原文；用户经 EXECUTING 执行授权、明确点名完整命令、Agent 逐字打印零占位原文后第二次明确确认，四条件齐全时可由 Agent 经宿主终端代为执行；条件不齐只输出原文交人类在宿主终端处置（受控通道恒拒）。

## 红线

- Agent 自身永不执行 `git add`/`commit`/`push`/`reset`/`checkout`/`restore`/`stash`/`switch`/`clean`/`rm` 写形态（Git 只读铁律；代执行四条件门是唯一例外且仍走宿主终端）；
- 严禁整仓无参清理形态（`git checkout -- .`／`git restore -- .`／`git clean -fd`／无 pathspec stash）；
- 清理半径必须先经①核对收敛到本计划 Files 声明，未确认路径逐项交人类，不得代裁。
