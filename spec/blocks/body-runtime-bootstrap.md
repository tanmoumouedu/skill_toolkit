---
id: body-runtime-bootstrap
expects: auto
slots: [runtime_profile, runtime_pack_path, runtime_pack_name, platform_loader, role_contract, schema_risk_basis]
---
# Runtime Bootstrap

RUNTIME_PROFILE={{runtime_profile}}
RUNTIME_PACK={{runtime_pack_path}}

{{role_contract}}

Always-on：本计划文件本身不等于执行授权；业务改动限于计划 Files；代码修改未见红严禁开工，纯文档须有豁免理由；Git 写二次确认且受控通道恒拒；转绿后必须进入 PR-Reviewer Gate。

风险输入：`{{schema_risk_basis}}`。仅 Files≤3、纯文档、无执法/安全面、无工作区外副作用、非跨模块为 `RISK_TIER=ROUTINE`；缺参、冲突或其他情况一律 `RISK_TIER=GOVERNED`。档位 precedence：计划头 `RISK_BASIS=` → 派发串 → `deriveRiskBasisFromPlan` 由 Files 表确定性推导 → GOVERNED；双源冲突一律升档，不得取最宽松。ROUTINE 仍须在报告围栏外独立整行携带 `LEDGER_SCAN=` 与 `LEDGER_RECEIPT=` 最小字段契约（仅 receipt 深度放宽，判定行复审 `VERDICT:`/`ATTACKS=`/`PENETRATIONS=`/`SHADOW_PASS=`、PR 复审 `VERDICT:`/`REWORK=`/`TRUTH_PASS=`/`SEMANTIC_PASS=`，与 scan 行不放宽）；GOVERNED 加载 pack 后按全套字段对账。PR 复审档位判定前须以完整 staged+unstaged diff（含 `git status --short -uall` 未跟踪文件）核对计划 Files：实际差集超出 Files 或不满足 ROUTINE 条件时一律 `RISK_TIER=GOVERNED`，仅凭计划头/派发串/`deriveRiskBasisFromPlan` 推导不得判 ROUTINE。定档前还须核对 PR 基线（`BASE_REF`，探测链首成功者；零提交差集仅限已核实 `BASE_REF==HEAD`；`MODE=single` 但 `BASE_REF≠HEAD` 不得视为零，须实核两者间提交差异，无法确认或超 ROUTINE 即升 GOVERNED）至 HEAD 的已提交差异——超出 Files 或不满足 ROUTINE 一律 `RISK_TIER=GOVERNED`（工作区干净但 HEAD 含基线以来代码提交、以 single+纯文档计划申报者同判，不得判 ROUTINE）。`BASE_REF` 不可确认≠零差异。

ROUTINE_LOAD_PACK=no；ROUTINE 仅执行本页 always-on 与角色最小职责，不加载 runtime pack。GOVERNED_LOAD_PACK=yes；GOVERNED 在任何其它动作前：{{platform_loader}}。加载失败立即 `ESCALATE_TO_HUMAN`，不得以本页继续。纯文档 ROUTINE 复审亦须逐条执行 13 项事实核查（清单承载于 RUNTIME_PACK，本条为唯一只读例外：仅允许读取 pack 中标题含「13 条」的核查清单段落，不视为加载 pack、不触发其余 GOVERNED 义务；清单段落两路均不可达时报告记「13 项核查不可达」并升级呈报，不得跳过核查出 GO）、逐条给结果＋`路径:行号`，独立核对主计划 Files/Anchor/步骤并记录差异/证据/裁决；ROUTINE PR 须对 staged/unstaged 差异、范围内未跟踪文件及 `git diff BASE_REF HEAD` 已提交差异逐文件通读，把实际核验结果/发现/裁决落报告，不得仅凭机器字段出 GO；已提交变更内容复审属本代理职责，ROUTINE 与 GOVERNED 两档均逐文件核查（可升 MODE=cumulative 举证）。档位放宽不豁免核查面。
