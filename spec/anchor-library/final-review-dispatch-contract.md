# final-review-dispatch-contract

## FINAL_REVIEW_CONTRACT

最终交付资格只来自主计划冻结契约与本地机读对账，不来自自由文本审查口径、审计日志或报告资格字段。

- 冻结块：主计划围栏外唯一 `FINAL_REVIEW_CONTRACT_BEGIN` / `FINAL_REVIEW_CONTRACT_END`，逐行锁定 `REPORT_ROLE=final`、`REVIEW_SCOPE=FULL_PLAN`、派发参数、`DISPATCH_STRING` 与 `STEP_ID`。
- 回显块：final 报告围栏外唯一 `REVIEW_INPUT_BEGIN` / `REVIEW_INPUT_END`，逐字回显冻结字段；缺失、重复、围栏内或字段不一致一律 `FINAL_UNVERIFIED`。
- 局部降级：参数头之外任何额外审查口径、局部关键词或自由文本限定即 `LOCAL_ONLY`，尾行只能写 `LOCAL_GO` / `LOCAL_NO-GO`，严禁升格 final GO。
- 步骤矩阵：证据日志缺 `STEP_ID`、状态非 `done`、缺证据路径或 `test_exit` 非 0 时判 `FINAL_UNVERIFIED`。
- NO-GO 保留：`VERDICT: NO-GO` 或 `ESCALATE_TO_HUMAN` 必须原样保留为 `NO_GO_PRESERVED`，不得升级为 `GO`。
- 语义边界：final 资格只证明输入未改口径且执行闭环可机检，不证明方案语义正确，不覆盖 reviewer 的语义结论。

## 机读锚文本

`FINAL_REVIEW_CONTRACT`、`REVIEW_INPUT_BEGIN`、`LOCAL_ONLY`、`FINAL_UNVERIFIED`
