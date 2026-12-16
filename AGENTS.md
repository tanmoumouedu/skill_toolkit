# AGENTS.md

## 一、三态边界（先判所属，再决定能不能用）

### 1. 安装态：用户安装后目标工作区真实存在

- `skills/<skill-name>/`：通用技能，安装到 `~/.config/kilo/skills/`、`~/.zcode/skills/`、`~/.codebuddy/skills/`。
  - 通用：plan-file-first、pwsh-gnu-bridge、branch-surgery、rework-human-clean、process-ledger-cleanup、review-triage-archaeology、git-commit-msg、lean-readme、baseline-redlist、command-delivery、zcode-plan-first。
  - 运行包：`skills/runtime-<platform>-<role>-governance/SKILL.md`，三端 ×（execution / plan-writer / plan-reviewer / pr-reviewer）共 12 件。
- 平台入口：`kilocode/`、`codebuddy/`、`zcode/` 下的 `AGENTS.md` 与 `agents/*.md`，复制到对应配置目录。
- `mcp/plan-governor.js`：受控终端 / 受控写 / 租约 / 台账 MCP，以 main + subagent 双实例注册进平台配置；运行时硬加载同目录 `mcp/ledger-scan-core.cjs`（台账扫描/回执单一事实源）。可直接配置指向仓库入口，无需先安装平台产物；分发安装时两文件须同目录部署。
- 前置：便携版 PowerShell 7、PortableGit 加入 PATH。
- 目标工作区产物：计划目录（`.kilo` 下 `plans` 子目录）内的计划、证据、shadow、PR 报告、租约。

判定：只有宿主实际注册可用或已加载的组件才进入目标工作区的运行时门禁与交付流程。

### 2. 开发态：只在本 toolkit 仓库存在

- `spec/blocks/`、`spec/platform/*/manifest.json`、`spec/governance-schema.json`、`spec/anchor-library/`：规程与生成源。
- `checks/`：本仓质检脚本（selftest、run.mjs、build-agents.mjs、registry.mjs、invariants.mjs 等）。
- `mcp/` 其余源码与 `tests/`、`package.json`、`README.md`。

判定：开发态脚本不得写成目标工作区命令；目标工作区没有 `checks/`、没有 `spec/`、没有生成器。

### 3. 生成态：由开发态编译出的产物

- 三端共 24 件：12 件平台入口（3×`AGENTS.md` + 9×`agents/*.md`）+ 12 件 runtime packs。
- 头部标记 `<!-- GENERATED from spec@<hash>; do not edit -->`。
- 由 `node checks/build-agents.mjs` 从 `spec/` 生成，`node checks/build-agents.mjs --check` 验新鲜度。

判定：生成物不是事实源。改规则必须改 `spec/` 源并重生成；手改生成物必被 `--check` 判红。

## 二、跨态禁令

- 禁止把开发态命令写成安装后目标工作区的 gate：`node checks/build-agents.mjs --check`、`node checks/run.mjs`、`npm test --prefix checks` 只用于本仓开发验证。
- 禁止把生成物当事实源、把 selftest 夹具当生产证明、把本仓路径当目标工作区路径。
- 禁止硬编码目标工作区不存在的命令或路径；gate 组件缺失时只做自检并交人类裁决，不得伪造 Exit 0。
- 目标工作区的测试命令只能来自该工作区的计划 / 证据冻结字面量，且必须真实存在、走受控通道、如实记录退出码。

### 开发态验收与安装态验收分开

- 开发态验收源码、生成一致性和本地回归；这些检查通过即可判定开发工作完成。生成平台入口、代理和运行包不等于安装。MCP 可调用不代表其他产物已加载；只改仓库的任务不要求当前宿主安装新版，也不假设热重载。
- 不得用新版门禁检验旧安装态是否产出新版凭据。若新版门禁实跑拒绝旧版报告（如缺 `REVIEW_INPUT` 或台账机读回执），如实记录退出码与版本错配，既不算作新版开发回归，也不算正式放行；不补造凭据、不把失败记为绿。现有正式交付门禁不变。
- 新版安装态端到端验收另做：先确认相应版本已安装并由宿主实际加载，再用该环境产生的报告走与其契约匹配的门禁。正确版本实跑仍缺必需字段或回执，才按新版安装态缺陷处理；未执行则标「安装态未验证」。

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
- 期望值若依赖运行时事实，必须实跑核验并记录八类证据字段；跑不动标"未验证"，不得伪造 Exit 0。
- 提交前必须自跑 lint 至零 error 再交提交：pre-commit 钩子（husky + lint-staged）会对暂存 JS 跑 `eslint --fix`、对 `spec/**/*.md` 跑 `markdownlint-cli2 --fix`、对 README 跑 `prettier --write`，任一失败即整体回滚拒绝提交；JS 面改动先跑 `npm run lint:js`、spec 文档面改动先跑 `npm run lint:md` 自检。
- `eslint --fix` 修不掉的 error（如 no-useless-assignment、no-useless-escape、no-unused-vars）必须先手工修复再交提交；不得把钩子拦截当 lint 发现机制——拦截即回滚暂存与工作区，本轮 auto-fix 一并丢弃，须重新暂存重提、徒增往返。
- 每实施波次（一批相关改动）收口前必须经唯一终验入口 `npm run test:final-gate`（三段链：checks→mcp→build-agents --check）或其对本波全部改动的等价重跑；局部套件绿、单文件 selftest 绿一律不算收口，不得据此宣布完成或派发下游审查。

## 五、报告与交付语义

- local 报告只能输出 `LOCAL_GO` / `LOCAL_NO-GO`，不得输出最终 `VERDICT: GO`。
- 局部关键词（"只审""重点审""本次修复""E<n> 是否闭环""复跑指定命令"）触发即降级为 local；否定语境不触发。
- 报告资格类字段只能证明报告格式/自我声明完整，不证明代码正确；代码结论仍以 reviewer 的 `VERDICT` 为准。
- 目标工作区缺少可用 gate 时只能自检并交人类裁决，不得把 local GO 汇总为 final GO。

## 六、双分支模型（main 交付支 / dev 生成器支；products 为交付暂存支）

本仓分**两条长期分支**（`main` 产物支 / `dev` 生成器支），另设 **`products` 交付暂存支**：dev 投影 → PR 合入 main。

- **dev（生成器支，开发真相源）**：跟踪 `spec/`、`checks/`、`mcp/` 源码与手写 skills、二象/分歧文件、工作流；生成态产物现生成、不跟踪（见 `.gitignore`）。全部闸门（checks + mcp + `build-agents --check`）只在 dev 跑，唯一入口＝根 `package.json` 的 `npm run test:final-gate`（冻结命令链，禁 prompt 临时列命令）。
- **products（交付暂存支）**：只含可安装交付物（MCP 运行时、手写 skills、三端入口与 runtime 包、徽章、自动化层副本），由 dev 经 `node checks/publish-products.mjs <products-worktree>` 投影而来；经 PR 合入 `main`。
- **main（交付默认支 / 安装下载入口）**：等于 products 的交付物集；不跑检查。

规则：

- 改治理/生成器只在 dev；产物支不手改（`publish` 三方比对手改交付物判 `non-dev-source` fail-closed）。
- 二象分歧文件（`README.md`、`.gitignore`、`mcp/README.md`、`.coderabbit.yaml`）两支各自维护、不投影：`.gitignore` 按 bootstrap 落 main 版；`.coderabbit.yaml` main 侧删屏蔽交付面的 `path_filters`。
- 二象对账：`node checks/branch-parity.mjs <devRoot> <productsRoot>`（`run.mjs` **仅经 `BRANCH_PARITY_PRODUCTS_ROOT` env 触发、不自动探测 `../products-dev`**），逐字节比对交付集（文本 **CRLF→LF 归一**后比对，二进制原样）。
- 详见 `BRANCH-MODEL.md`。
