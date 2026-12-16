---
id: direct-dispatch-header
expects: auto
slots: []
---
## 直连派发参数头

ZCode 主会话拿不到可编辑的提示词层，平台不会替你补派发头；凡分派 `pr-reviewer-subagent-sp`，主会话须在 prompt 首行自行构造机读参数头，取值按当次实跑字面量填写，形态示范栏仅示意键位——`MODE=single; BASE_REF=主线基线; FROZEN_HEAD=冻结审查提交实串; SCOPE_DIRS=本次涉及的一级业务目录; DOMAIN_WORDS=本计划真实领域词逗号串; LEDGER_REVIEW_MODE=single; LEDGER_SCAN_MODE=fine; LEDGER_BASE_REF=; LEDGER_SELF_REFERENCE_MODE=external; PLAN_PATH=本计划真实路径; EVIDENCE_LOG=本计划真实证据日志路径; 报告路径：.kilo/plans/pr-review/本计划真实 PR 审查报告路径`；发出前把中文描述位换为真实字面量，全串零尖括号/花括号，勿原样发示范值。

1. **有主计划时**：逐字取用主计划步骤 N 已固化的派发串（见轨道 A），不另造第二套；派发串须来自冻结 `FINAL_REVIEW_CONTRACT`，调度者不得追加自由口径；追加局部限定/提示词即降 `REPORT_ROLE=local` / `REVIEW_SCOPE=LOCAL_PATCH`，不得作终验。
2. **无主计划时**（快通道产物、分支级全量审查等直连场景）现构，参数一律真实字面量：`MODE` 默认 `single`（审未提交变更集），跨提交区间必须传 `cumulative`；先固化 `FROZEN_HEAD=git rev-parse HEAD`（失败即停手报告）；Reviewer 须以 `FROZEN_HEAD` 冻结值确定审查提交，不得重新读取 HEAD；无法取得冻结值时停止并报告；`BASE_REF` 仅当确需跨已提交区间审查时按本次派发指令点名的目标基线取值：`git rev-parse <已名基线>` 仅将已名基线解析为真实提交串，严禁猜写；探测链 `origin/main` → `main` → `origin/master` → `master` 只作已名基线不可解析时的核实回退；目标基线未点名或无法解析即停并请调度者确认；`SCOPE_DIRS` 取变更集实际涉及的一级业务目录，计划涉及任一工作区根文件（如根 package.json）时 `SCOPE_DIRS` 以 `.`（工作区根）表示，接收端范围判定同步识别 `.` 覆盖根文件；`PLAN_PATH` 无主计划传 `.` 并同处声明“本分支下范围逃逸以 SCOPE_DIRS 为唯一判据，文档类/代码类按 SCOPE_DIRS 内每个变更文件的用途判定——仅非可执行纯文本规范（说明/文档且不改运行时逻辑、权限或安全策略）可豁免，影响运行时逻辑/权限/安全策略的配置/代码验真红——本流程 TDD 变更须先复现真红（未见红严禁开工）；派发前既有存量变更（非本流程产生、派发前已落位）由派发方附替代验证证据（提交溯源 SHA／既有 PR 审查路径／逐项 reasoned 核验）即可豁免新增真红，缺替代证据仍判 Critical，不得仅凭「无历史真红日志」把既有变更判 Critical”；本场景无冻结 `FINAL_REVIEW_CONTRACT`，报告默认 `REPORT_ROLE=local` / `REVIEW_SCOPE=LOCAL_PATCH`，仅可输出 `LOCAL_GO`/`LOCAL_NO-GO`，不得作终验、不得被 `--latest` 终验对账采信为 final；`EVIDENCE_LOG` 必须派发前实跑基线验证命令并落盘 `.kilo/plans/test-evidence/<时间戳>-<英文主题>-test-evidence.md`——该清单是**被审对象、非前提**：接收端先自地面真相自建图景，之后才读基线并逐条复跑、比对差集，基线在场不构成「已验证」背书；`报告路径：` 取 `.kilo/plans/pr-review/<本次审查标识>-pr-review.md`，唯一修复轮 r2（仅第一轮 `REWORK=IN_PLACE` 后）换 `<本次审查标识>-r2-pr-review.md`，两轮同目录同标识互不覆盖、禁写入 `.kilo/plans/review/`、禁以 ERRATA 追加冒充 r2。
3. **顺序恒定**：先 `git status --short -uall` 完成工作区卫生检查 → 实跑基线并落盘 → 构造参数头 → 派发；三步缺一即派发未完成。
4. **缺头缺省规则**（与上文自检去重，接收端据此判）：缺 `MODE` 按 `single` 处理（工作区干净时会得出"无待审 diff"）；`cumulative` 缺 `BASE_REF` 判"参数缺失，退回调度者"；缺 `FROZEN_HEAD` 即停（无法确定审查提交，不得重新读取 HEAD 代替冻结值）；缺 `PLAN_PATH` 时范围逃逸判定记"不可判"；缺 `EVIDENCE_LOG` 直接判 Critical——缺头派发产出被污染判定，父会话自查发现即撤回重派。缺 ledger 六参数的任一 canonical projection（四个 `LEDGER_*` 键或 `SCOPE_DIRS`/`DOMAIN_WORDS`），或报告缺 `LEDGER_RECEIPT`，同样判 Critical；禁止由 Reviewer 自猜模式、领域词或自引用范围。
5. **派发输入纪律（主张与前提分离）**：参数头之外自由文本最小化，且以「以下为主张、未经验证」显式标记；派发词严禁夹带"已验证"类断言——技术事实与基线指针进证据日志当被审对象，不进派发词当前提。
