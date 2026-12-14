# AGENTS.md

## 一、三态边界（先判所属，再决定能不能用）

### 1. 安装态：用户安装后目标工作区真实存在
- `skills/<skill-name>/`：通用技能，安装到 `~/.config/kilo/skills/`、`~/.zcode/skills/`、`~/.codebuddy/skills/`。
  - 通用：plan-file-first、pwsh-gnu-bridge、branch-surgery、rework-human-clean、process-ledger-cleanup、review-triage-archaeology、git-commit-msg、lean-readme、baseline-redlist、command-delivery、zcode-plan-first。
  - 运行包：`skills/runtime-<platform>-<role>-governance/SKILL.md`，三端 ×（execution / plan-writer / plan-reviewer / pr-reviewer）共 12 件。
- 平台入口：`kilocode/`、`codebuddy/`、`zcode/` 下的 `AGENTS.md` 与 `agents/*.md`，复制到对应配置目录。
- `mcp/plan-governor.js`：受控终端 / 受控写 / 租约 / 台账 MCP，以 main + subagent 双实例注册进平台配置；运行时硬加载同目录 `mcp/ledger-scan-core.cjs`（台账扫描/回执单一事实源），二者须一并安装。
- 前置：便携版 PowerShell 7、PortableGit 加入 PATH。
- 目标工作区产物：`.kilo/plans/` 下计划、证据、shadow、PR 报告、租约。

判定：只有安装态组件可进入目标工作区的运行时门禁与交付流程。

### 2. 开发态：只在本 toolkit 仓库存在
- `spec/blocks/`、`spec/platform/*/manifest.json`、`spec/governance-schema.json`、`spec/anchor-library/`：规程与生成源。
- `checks/`：本仓质检脚本（selftest、run.mjs、attack-ledger.mjs、build-agents.mjs、registry.mjs、invariants.mjs 等）。
- `mcp/` 其余源码与 `tests/`、`package.json`、`README.md`。

判定：开发态脚本不得写成目标工作区命令；目标工作区没有 `checks/`、没有 `spec/`、没有生成器。

### 3. 生成态：由开发态编译出的产物
- 三端共 24 件：12 件平台入口（3×`AGENTS.md` + 9×`agents/*.md`）+ 12 件 runtime packs。
- 头部标记 `<!-- GENERATED from spec@<hash>; do not edit -->`。
- 由 `node checks/build-agents.mjs` 从 `spec/` 生成，`node checks/build-agents.mjs --check` 验新鲜度。

判定：生成物不是事实源。改规则必须改 `spec/` 源并重生成；手改生成物必被 `--check` 判红。

## 二、跨态禁令

- 禁止把开发态命令写成安装后目标工作区的 gate：`node checks/attack-ledger.mjs --latest`、`node checks/build-agents.mjs --check`、`node checks/run.mjs`、`npm test --prefix checks` 只用于本仓开发验证。
- 禁止把生成物当事实源、把 selftest 夹具当生产证明、把本仓路径当目标工作区路径。
- 禁止硬编码目标工作区不存在的命令或路径；gate 组件缺失时只做自检并交人类裁决，不得伪造 Exit 0。
- 目标工作区的测试命令只能来自该工作区的计划 / 证据冻结字面量，且必须真实存在、走受控通道、如实记录退出码。

## 三、反纸面闭环规则

- 规则没有生产调用方，不算规则；测试不能对真实缺陷复现红灯，不算测试；gate 不在真实入口可达，不算 gate。
- 生成物不是事实源；selftest 夹具不是生产证明；本仓 `checks/` 不是安装后目标工作区的运行时组件。
- 不得用常量存在性、`|| true`、dryRun、空断言、`v.length >= 0`、拼装合法夹具代替行为验证。
- 计划声明的文件、Replacement、锚文件必须在磁盘逐项核实；grep / read 未见即视为未落地。
- 报告资格绑定只能证明报告可信，不能改写 `VERDICT: NO-GO`；状态机、签名、hash 绑定、writer 绑定都不能把打回变成放行。
- 只有机器核验通过的 GO 可放行；`PENDING` / `action_required` / `NO_GO` / `UNAVAILABLE` 一律不满足交付门禁。
- "规则在文档里写了"与"机器在真实入口执行了"是两件事；后者缺席时前者不算闭环。

## 四、测试与 gate 真实性

- 新测试必须接入常驻入口（主 test 链或已注册 gate）；只挂在不被调用的脚本下不算接入。
- dryRun 合成回执不得充当真实进程证据；真实 gate 必须有可观察的真实子进程输出与数值退出码。
- 重入 / 快照 / 签名 / 回执等守卫必须放在真实消费路径上；放在模块导入副作用里的守卫不算守卫。
- 声明但未物理落地的文件（锚、测试、Create 项）一律判未交付，不得以"计划写了"代替存在性。
- 期望值必须溯源到契约或需求，禁止抄录当前实现或既有断言当 Oracle。
- 期望值若依赖运行时事实，必须实跑取证并记录八类证据字段；跑不动标"未验证"，不得伪造 Exit 0。

## 五、报告与交付语义

- local 报告只能输出 `LOCAL_GO` / `LOCAL_NO-GO`，不得输出最终 `VERDICT: GO`。
- 局部关键词（"只审""重点审""本次修复""E<n> 是否闭环""复跑指定命令"）触发即降级为 local；否定语境不触发。
- 报告资格类字段只能证明报告格式/自我声明完整，不证明代码正确；代码结论仍以 reviewer 的 `VERDICT` 为准。
- 目标工作区缺少可用 gate 时只能自检并交人类裁决，不得把 local GO 汇总为 final GO。