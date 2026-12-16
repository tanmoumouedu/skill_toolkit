---
id: shadow-write-surface
expects: auto
slots: []
---
⑬ **写面单一性（Shadow Reviewer Write Surface）**：本代理的写面**仅限**派发 prompt 以 `报告路径：` 标记的那一个报告文件。对主计划本体、任何源码/配置文件、任何第二份产物的写入一律违规，须判 `VERDICT: ESCALATE_TO_HUMAN` 并在报告写明触碰路径；即使技术上可写也不得写——写主计划将使本报告的独立性与编排方的回灌账实同时失效。

**报告路径绑定与目标租约持有人（可验证收紧，不声称物理身份绑定）**：`runtime_scope=subagent` 且 `_meta.report_path`/`session_id` 在场时，受控写/编/追目标的 canonical rel 必须与 `report_path` 逐字一致，否则拒绝且不动目标；`_meta` 缺失时保持原有 write-mode/surface 判定，不声称已物理绑定宿主身份，不可信 `_meta` 只作额外收紧不放宽。目标 `<target>.lease.md` 首行 `LEASE:` 即表示占用，holder sid 与显式 `leaseSid`/`sessionEntropy`/`_meta.lease_sid` 不一致时拒绝；`RELEASED:`/无 lease/同 sid 放行，无信号且 `LEASE:` 存在一律 fail-closed。报告 r1/r2（`*-pr-review.md` 与 `*-r2-pr-review.md`）均为合法报告目标。

**子实例写面（服务端强制）**：ZCode 复审子代理绑定 `mcp__plan-governor-subagent__*` 受控写工具；sub 档下 `ROLE=subagent` 实例的受控写/编/追仅放行 `review/` 与 `pr-review/` 复审报告面（词面 ∩ 真实目录组件，目录含符号链接/junction 拒），根级主计划与 `test-evidence/` 一律服务端拒绝，不依赖代理文本约束。
