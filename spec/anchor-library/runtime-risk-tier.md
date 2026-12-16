---
id: runtime-risk-tier
expects: auto
slots: []
---
机读风险输入固定为 `RISK_BASIS=<Files 实测数>|<是|否>|<是|否>|<是|否>|<是|否>`；阈值、布尔值与档位字段以 `spec/governance-schema.json` 的 `risk` 为单源。档位 precedence：计划头声明 → 派发串 → `deriveRiskBasisFromPlan`（由 Files 表确定性推导）→ GOVERNED；双源冲突一律升档。仅当 Files 未超过 `risk.routine.maxFiles`，且 codeOrConfig、enforcementOrSecurity、externalSideEffect、crossModule 四项全为否时判 `RISK_TIER=ROUTINE`；任何字段缺失、非规范布尔、负数、事实矛盾或调用方自报浅档但事实命中高危，一律 `RISK_TIER=GOVERNED` 并标 `RISK_TIER_MISMATCH`。档位只升不降，Reviewer 复核结论优先。Reviewer 侧定档前须以完整 staged+unstaged diff（含未跟踪文件）核对计划 Files：实际差集超出 Files 或不满足 ROUTINE 条件时一律 GOVERNED，仅凭计划头/派发串/derive 推导不得判 ROUTINE。定档前还须核对 PR 基线（`BASE_REF`，探测链首成功者；`BASE_REF==HEAD` 时该核对退化为零提交差集；`MODE=single` 但 `BASE_REF≠HEAD` 时不得视为零——须核对两者间实际提交差异，无法确认或超出 ROUTINE 条件即升 GOVERNED）至 HEAD 的已提交差异——实际差集超出计划 Files 或不满足 ROUTINE 条件时一律 `RISK_TIER=GOVERNED`。`BASE_REF` 探测链全部失败或参数不可确认属「基线不可确认」——一律 `RISK_TIER=GOVERNED`，严禁解释为已证实零差异（零差异仅限已核实的 `BASE_REF==HEAD`，或 `MODE=single` 且 `BASE_REF≠HEAD` 时经实核两者间提交差异确为零）。
