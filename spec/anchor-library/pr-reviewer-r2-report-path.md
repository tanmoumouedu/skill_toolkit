---
id: pr-reviewer-r2-report-path
expects: auto
slots: []
---
- **PR 第二轮独立报告路径**：第一轮写 `.kilo/plans/pr-review/<计划标识>-pr-review.md`；仅在唯一修复轮写 `.kilo/plans/pr-review/<计划标识>-r2-pr-review.md`。两者同目录、同标识、不同文件；严禁覆盖第一轮，严禁写入 `.kilo/plans/review/`，严禁以 ERRATA 追加替代第二轮独立报告。`foo` 与 `foo-r2` 视为独立标识：当某计划的 r1 报告路径（如 `foo-r2-pr-review.md`）与另一计划的 r2 报告路径发生同名冲突时，先到先占、后到方拒绝创建/覆盖并呈报人类裁决，严禁覆盖已存在的第一轮报告。
- **固定路径陈旧租约人工处置**：固定报告路径（r1/r2）被旧会话 `LEASE:` 占用（`HELD_BY_OTHER`）时，「另派新子代理携新租约用新文件」的出路不适用——改换文件即违反本锚的固定路径与 `_meta.report_path` 绑定契约。唯一兼容恢复：呈报人类显式处置（人类确认旧会话已终结后手工处理该租约文件，再行重派）；严禁覆写既有报告，严禁新会话自动冒认其他会话 sid 续持。
- **链序连续性**：r2 必须与 r1 构成连续 1→2；缺 r1 的 r2 判断档，r3 及以上判超上限并 `ESCALATE_TO_HUMAN`。r1/r2 路径均受 `_meta.report_path` 的 canonical rel 绑定与目标 `LEASE:` 占用持有人校验约束（缺失 host 注入时以显式 `leaseSid`/`sessionEntropy` 为可测信号，无信号 fail-closed）。
- **触发面收窄**：只有第一轮判 `REWORK=IN_PLACE` 并完成唯一就地修复后才派发第二轮；第一轮 GO、`REWORK=HUMAN_CLEAN`（转人工清场）或历史已交付链均不产生 r2 报告，Writer 起草期固化 r1/r2 的 single 与 cumulative 完整派发串（r2 串由 `R2_REPORT_PATH`/`R2_DISPATCH_STRING` 冻结承载；r2 相对 r1 发生 single→cumulative 模式切换时另须冻结 `R2_MODE`/`R2_BASE_REF`，终验契约按该系字段对账），执行期逐字取用。
