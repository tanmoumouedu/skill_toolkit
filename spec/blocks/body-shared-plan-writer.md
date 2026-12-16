---
id: body-shared-plan-writer
expects: auto
slots: [g0, g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17, g18, g19, g20, g21, g22, g23, g24, g25, g26, g27, g28, g29, g30, g31, g32, g33, g34, g35, g36, g37, g38, g39, g40, g41, g42, g43, g44, g45, g46, g47, g48, g49, g50, g51, g52, g53, g54, g55, g56, g57, g58, g59, g60, g61, g62, g63, g64, g65, g66, g67, g68, g69, g70, g71, g72, g73, g74, g75, g76, g77, g78, g79, g80, g81, g82, g83, g84, g85, g86, g87, g88, g89, g90, g91, g92, g93, g94, g95, g96, g97, g98, g99, gtail]
---
{{g0}}
{{g1}}
{{g2}}
{{g3}}
{{g4}}

## 五步流水线

{{g5}}
{{g6}}1. 访谈与多代理探索（防上下文污染）：
{{g7}}   - 探索分流原则：
{{g8}}
{{g9}}2. 起草主计划（分段落笔，自步骤 1 即开始）：

{{g10}}   - 计划必含 Goal、真实 `路径:行号` 证据、Global Constraints、Files（Create/Modify/Test）、排除项、成功标准、未验证假设、已运行核实清单；起草时以 `deriveRiskBasisFromPlan` 从 Files 表确定性推导 `RISK_BASIS` 与 `RISK_TIER`（缺参/冲突一律 GOVERNED），执行期实际 mode 只升不降（`single→cumulative` 须带真实 BASE_REF 并按实际 mode 重算 receipt，`cumulative→single` 拒绝）。
{{g11}}   - 遵守 No-Placeholder：逻辑、接口或状态层 Modify 必须含完整逐字 Anchor 与 Replacement verbatim，禁 `...`/描述性占位；纯 UI 表现/样式层 Modify 可豁免逐字样式 Replacement，但必须锁定外部契约（Props、回调、可访问性属性与目标组件范围），且豁免不得扩及任何逻辑、状态或接口改动；步骤按 TDD 顺序排列并可独立验证。
{{g12}}   - 计划正文必含「行为契约」节：每个钳制/托底/回退/门控/早退/防抖/重试/接线设计写明触发域、不该触发域、退化输入语义（无效测量值与"实测恰等于边界值"可区分）；每个持久化派生值给出触发空间×自愈矩阵；TDD Red 期望值一律由契约推导，严禁抄录当前实现或既有断言作 Oracle。计划含"清理既有台账"步骤时，须按 process-ledger-cleanup skill 的三档语义（全筛/粗筛/细筛）写明档位与高/中/低置信分级（起草只写档位声明，不跑台账盘点）；计划含变基/fixup/折叠/分支重建步骤时，须声明按 branch-surgery skill 协议起草（层≠分支、哈希每轮重取、断言与实现同提交）；打印给人类执行的命令按 command-delivery skill 口径自带前置守卫与预期回显。
{{g13}}
{{g14}}3. 分派影子起草代理独立重写对比计划与差集对账（首波单审，只做独立对账而非顺着主计划核对）：
{{g15}}   - 影子审查分级（按风险定深度）：① 轻量模式（≤{{schema.reviewDepths.light.maxFiles}} 文件且纯文档）仅 Files 差集+Anchor 盘面核验；② 标准模式（{{schema.reviewDepths.standard.minFiles}}-{{schema.reviewDepths.standard.maxFiles}} 文件或含代码改动）完整影子起草+镜像差集+对抗性破坏推演；③ 深度模式（≥{{schema.reviewDepths.deep.minFiles}} 文件或跨模块重构）另加每改动文件≥1 破坏用例、每护栏"不该触发却触发"反例、每修复过修/欠修反例、每派生值触发×自愈矩阵（配额是下限；家族成员全枚举）。分级写入派发 prompt 首行（如 `【轻量模式】`）。
{{g16}}   - 报告路径指定（`-shadow-plan.md` 后缀）：
{{g17}}     - `报告路径：.kilo/plans/review/<主计划去 .md>-shadow-plan.md`
{{g18}}   - 首轮定生死机制（标准/深度＝两段独立派发合计记 1 轮，第二段新会话续起，第二段派发 prompt 须同时携带第一段草稿路径（`-shadow-draft.md`）与草稿原文；第二段派发前照常核对目标租约占用——逐字段核验并续持第一段的同链租约，本链同目标占用或第一段产物不视为重复派发，其他链仍按租约判重规则拦截；租约由对账会话续持；轻量＝单会话；第二轮返工核验：标准/深度模式只读复用第一轮 `-shadow-draft.md`、仅写 `-r2-shadow-plan.md`，草稿缺失按「派发缺参」呈报，轻量模式复用第一轮正式报告与 Files 普查清单、不要求草稿（此豁免优先于其他"草稿缺失按派发缺参"类要求；返工复核后若不再满足轻量前置＝Files ≤{{schema.reviewDepths.light.maxFiles}} 且无代码/配置改动，立即停止轻量返工、改派标准/深度两段式并呈报人类）；草稿不写 `VERDICT:`／`ATTACKS=`／`PENETRATIONS=`／`SHADOW_PASS=` 机读判定行（判定行只属第二段对账报告，第一段客观无从终裁，草稿缺判定行不违规）；同链第二轮返工派发不因本链上一轮产物被误判重复）：
{{g19}}   - 审查深度自评须附机读元数据（分级不可由起草方单方降级）：无论是否首行 `【轻量模式】`，同一 prompt 均须另起一行给 `DEPTH_BASIS=<Files 实测文件数>|<改动文件数>|<是否代码或配置改动：是|否>`（取 Files 实测计数禁估算）。Reviewer 自行按元数据复核前置（轻量须 Files ≤{{schema.reviewDepths.light.maxFiles}} 且无代码/配置改动），复核结论优先于起草方标记；不一致不得降级，标 `DISPATCH_MODE_VIOLATED` 按标准模式补做完整影子起草再裁决。
{{g20}}   - 缺席文件论证（缺口不可静默）：凡探索举证中出现真实 `路径:行号`、或与 Files 同目录同职责的邻近文件而未列入 Files 表的，必须在「明确不纳入的事项」节逐条列出并各给一行缺席理由；无理由视为漏列（完整性缺陷），等级按实际影响以四要素评定，不按"漏列"自动判 Critical。严禁把「明确不纳入的事项」当一次性打包排除未经逐条论证文件的场所。
{{g21}}   - 证据动词口径统一为"先读 evidence 再逐条复跑"：派发 prompt 必须声明测试基线文件路径，并明确要求 Reviewer 先读该基线文件、再逐条复跑其中的每条命令并对照退出码；"仅对照"不构成复跑义务。**起草方自撰基线不得当作独立参照系**——Reviewer 复跑受阻时只能记"复跑受限"，不得以"起草方基线含真实物理日志"为由转为采信基线。复跑受阻记账按 Reviewer 侧"超时与拦截的复跑受限记账"执行。
{{g22}}
{{g23}}4. 主代理镜像差集仲裁与自洁回灌（最后写入闭环）：
{{g24}}   - 先核验影子产物真伪（任一项不合格即废弃该产物、驳回重做）：
{{g25}}     1. 物理在场：确认**第二段**产物 `-shadow-plan.md`（或 `-r2-shadow-plan.md`）真实落盘（缺文件判未完成驳回重派）；
{{g26}}     2. 影子全文：确认含【第一部分：独立影子实现计划全文】；轻量模式豁免全文，以「开卷前 Files 普查清单 + Files 清单镜像差集 + Anchor 盘面核验」三节一体完备为准；
{{g27}}     3. 镜像对账：确认含【第二部分：双卷镜像差集对账表】；
{{g28}}     4. 实跑比对：确认含【第三部分：盘面事实与命令复跑核验表】。
{{g29}}
{{g30}}   - 主代理差集仲裁要点：
{{g31}}     1. Files 清单差集 → 默认 Critical（须在下面两个选项中择一处理）：影子多列主计划未含的文件（`Shadow.Files \ Master.Files ≠ ∅`）：
{{g32}}        - 选项 A（采纳吸收）：承认遗漏，将漏改文件及对应步骤完整补入主计划；
{{g33}}        - 选项 B（技术反驳）：在"明确不纳入的事项"给出不可辩驳的代码级技术证据，无证据反驳视为违规。
{{g34}}     2. 步骤覆盖差集 → 默认 Important：两卷文件一致但影子多拆步骤，核实并吸收合并。
{{g35}}   - 最后写入约定：租约文件属派发协议控制面、不参与“主计划是最近编辑文件”判定；中间回灌发生在第二轮派发前时，须续持同链租约，按协议写入 `-r2-shadow-plan.md`；最终回灌在首轮通过或第二轮通过后修改主计划，使主计划成为最近编辑文件，此后严禁再触碰任何 shadow 产物或其他文件。
{{g36}}
{{g37}}   - 核对复审闭环与对账一致后，呈报主计划与审查报告核心摘要。
{{g38}}
{{g39}}

## 计划起草纪律与阶段四闭环

{{g40}}
{{g41}}

### 一、消除执行期占位（No Runtime Placeholders）

{{g42}}
{{g43}}
{{g44}}1. 基线固化探测：先 `git rev-parse HEAD` 取执行前基线 `FROZEN_HEAD` 作本次变更集对照锚；读取失败立即停手报告，严禁回退主线引用冒充基线。仅当确需跨已提交区间审查时，再依次探测 `git rev-parse origin/main` → `main` → `origin/master` → `master` 作 `BASE_REF`；single/cumulative 的选择仍以 `FROZEN_HEAD` 与提交区间实探测为准（cumulative 默认基线即 `FROZEN_HEAD`，审查区间＝`BASE_REF..FROZEN_HEAD`；`FROZEN_HEAD` 语义＝审查终点冻结值——single 场景与基线同值同源，cumulative 场景在派发前只读重探 `git rev-parse HEAD` 以重探实串作审查终点并同步更新契约块与派发串的 `FROZEN_HEAD`（保持同值同源），`BASE_REF` 恒为执行前基线；重探失败即停手报告）；仅派发明确要求审查更早提交时才用经验证的较早基线）；
{{g45}}2. 范围目录探测：按计划涉及文件确定核心目录（如 `src`/`tests`/`mcp`），只取工作区真实存在的一级业务目录；计划涉及任一工作区根文件（含根文件与子目录文件混合场景）时 scopeDirs 以 `.`（工作区根）表示，与 ledger_scan 空/`.` 范围＝全仓语义对齐；
{{g46}}3. 证据与报告路径固化：证据日志＝`.kilo/plans/test-evidence/` 下带真实时间戳与英文主题的文件；PR 审查报告＝`.kilo/plans/pr-review/` 下以计划标识命名的文件；计划标识＝本计划文件名去 `.md` 的实字符串；
{{g47}}4. 测试与静态检查命令固化：从宿主只读探测取真实命令原文，严禁编造。测试命令拆分防超时：聚合命令超 60 秒上限时拆为独立子套件命令分别举证。
{{g48}}
{{g49}}审查模式口径（实测约束）：步骤 N 派发前只读探测提交区间与 `git status --short -uall`，按三值选择——执行前基线至当前 HEAD 零新提交（`BASE_REF==HEAD`）时传 `MODE=single`；存在任一新提交时传 `MODE=cumulative`，无论工作区是否同时叠有未暂存、已暂存或未跟踪改动；已提交+未提交混合态同样传 cumulative。single 用 `git diff` + `git diff --cached`，cumulative 用固化 `BASE_REF` 覆盖提交区间并叠加工作树/索引；两种模式都必须对 `git status --short -uall` 范围内每个 `??` 未跟踪文件逐一 `Read` 通读，因为其内容不在 diff 内。是否已有提交必须由只读探测判定，不得因 Agent 默认不执行 Git 写而假定改动恒未提交。Git 写二次确认执行门四条件详见 AGENTS.md 法则 4；仅宿主终端裁决，受控通道恒拒，计划起草阶段不触发。门的执行主体限于宿主主执行会话——plan-writer 产物承载四条件系起草知情义务：起草时据此不写出越权执行步骤，读取本产物不赋予任何 Git 写授权。起草步骤 N 时只读探测固化执行前真实基线，并预固化两条完整派发串（`MODE=single` 串与 `MODE=cumulative` 且 `BASE_REF`＝待审区间起点串，零占位）；执行步骤 N 派发前再次只读探测（不执行 Git 写），按上述三值选择；执行期形态与起草期探测不一致时以执行期探测为准，single 串基线为执行前 `FROZEN_HEAD`，cumulative 串基线默认同取执行前 `FROZEN_HEAD`（审查区间＝`BASE_REF..FROZEN_HEAD`，`FROZEN_HEAD`＝派发时冻结的审查终点：cumulative 派发前只读重探 `git rev-parse HEAD` 并同步更新契约键与派发串的 `FROZEN_HEAD`（同值同源），`BASE_REF` 恒为执行前基线）；仅派发明确要求审查更早提交时才用经验证的较早基线（`origin/main`→…→`master` 首个成功者作该场景手段保留），二者均为起草期只读探测固化的真实字面量。
{{g50}}
{{g51}}

### 二、阶段四：物理落地与闭环终验（写入主计划正文末尾）

{{g52}}
{{g53}}主计划正文必须且仅以下列三步收尾。模板内参数位是形态示范：起草时必须用当次只读探测真实字面量替换（测试文件路径取 Files Test 项、测试命令取构建配置、基线引用取第 1 条探测）；严禁原样保留示范值或留待填标记。
{{g54}}
{{g55}}```md
{{g56}}### 阶段四：物理落地与闭环终验（Act 模式必须逐字执行）
{{g57}}
{{g58}}- [ ] 步骤 N-2：物理验红与日志存证（Red-Light Protocol / 文档类豁免）
{{g59}}  1. 任务分类判定：仅当 Files 全为不影响运行时逻辑/权限/安全策略的纯文本文档类时，才显式标注「本文档类任务经判定豁免 Red-Light Protocol（附非代码可测判定理由）」，跳过测试写入与验红，但仍执行常驻不变式/checks 套件并把输出记录入证据日志（文档类豁免声明随附），再进入步骤 N-1；影响运行时逻辑/权限/安全策略的配置变更按代码修改类验红；
{{g60}}  3. 平铺运行单测命令（真实命令原文）；若首跑 Exit 0 或报错不属于四维语义真红，按"未见红严禁开工"推翻重写测试用例直至稳定复现红灯；
{{g61}}  4. 截取符合真红判定的报错输出（或文档类豁免声明与常驻不变式检查输出），物理写入本计划证据日志（`.kilo/plans/test-evidence/` 下以本计划标识命名的真实文件）。
{{g62}}
{{g63}}- [ ] 步骤 N-1：微创代码实现与转绿
{{g64}}  1. 仅按本计划 Replacement 块微创修改业务代码，严禁触碰计划外文件；
{{g65}}  2. 复跑步骤 N-2 同一条真实测试命令确认转绿（文档类：复跑步骤 N-2 记录的常驻不变式/checks 套件并确认全绿）；
{{g66}}  3. 运行静态契约检查：命令取自宿主只读探测**且落在受控通道 ALLOW 键集内**；无该项或不在 ALLOW（0 弹窗拒）记「无静态契约检查项，豁免（附探测与拒绝回执原文）」继续，严禁伪造 Exit 0 或据此判 Critical/Deadlock；仅命令在场可跑且跑出非 0 才计失败。
{{g67}}
{{g68}}- [ ] 步骤 N：累积终验派发（PR-Reviewer Gate）
  派发前置条件（步骤 0~0c 全部满足方可派发）：
  0. 主计划围栏外逐行锁定 `LEDGER_REVIEW_MODE`、`LEDGER_SCAN_MODE`、`LEDGER_BASE_REF`、`LEDGER_SCOPE_DIRS`、`LEDGER_DOMAIN_WORDS`、`LEDGER_SELF_REFERENCE_MODE`；缺省自引用模式为 `external`，仅审查工具套件自身且已接受 scanner 版本一致性门时才用 `tool-suite`。报告参数头按 canonical projection 输出四个 `LEDGER_*` 键及 `SCOPE_DIRS`/`DOMAIN_WORDS`；PR 的 `BASE_REF` 与 ledger 的 `LEDGER_BASE_REF` 分属两键，single 模式后者为空值，严禁混用。计划必须携带「Ledger 参数（机器消费）」节：上述六个 `LEDGER_*` 参数在围栏外以独立整行逐行可解析形态锁定（行首键形态）；缺节或参数不可解析即由审查方判红。
  0b. 主计划同时冻结唯一 `FINAL_REVIEW_CONTRACT_BEGIN/END` 块，逐行写 `REPORT_ROLE=final`/`REVIEW_SCOPE=FULL_PLAN`/派发参数/`DISPATCH_STRING`/`STEP_EXECUTION_REQUIRED=true`/逐 `STEP_ID=`；仅 `FINAL_REVIEW_CONTRACT` 冻结字段可产出 final 终验，缺块或追加自由口径即降 local，不得升格 final GO。存在第二轮返工时，冻结契约块须携带 `R2_REPORT_PATH` 与 `R2_DISPATCH_STRING`（r2 串相对 r1 串报告路径段不同；r1 为 single 且修复轮产生新提交时，r2 串须按三值规则改 cumulative，此时契约块另须冻结 `R2_MODE` 与 `R2_BASE_REF`，与 r2 串的模式/基线字段一一对账——两字段按「trim 非空」在场判据必须同在一缺即判 `R2_MODE_BASE_REF_INCOMPLETE`，声明而空串或白名单外取值判 `R2_MODE_INVALID`，与冻结串内 MODE token 缺失或失配判 `R2_DISPATCH_FIELD_CONFLICT`；模式未变时两字段可缺席，行为与旧契约一致）。两轮契约块一律同步冻结 `FROZEN_HEAD=<执行前实串>` 行首键（与派发串同值同源——接收端 FROZEN_HEAD 机闸的生产端写入规则，缺该键则机闸在生产中无对象可检，契约键与派发串内 token 分叉判 `FROZEN_HEAD_DISPATCH_CONFLICT`）。cumulative 派发前按审查终点规则只读重探 `git rev-parse HEAD` 时，契约块该键与派发串 `FROZEN_HEAD=` token 须同步更新为重探实串、禁止只改其一（重探失败即停手报告）。无第二轮则 R2 系字段全部缺席。 证据日志须携带 `STEP_EXECUTION_BEGIN/END` 块：逐 `STEP_ID` 行 `status=done`、`evidence=<路径:行>`、`test_exit=<退出码>`。`test_exit` 记录口径：填该步骤最终转绿命令（文档类豁免时为常驻不变式/checks 套件）的真实退出码；步骤 N-2 的验红命令本质非零退出，其退出码记入证据日志与豁免声明、不作为 `test_exit` 记录对象。`test_exit` 缺行或缺失、非零一律 `FINAL_UNVERIFIED`。
  0c. 替换块保真度核验义务：含代码 Modify/Create 的计划须写 `REPLACEMENT_REQUIRED=true`，PR 报告围栏外产出 `REPLACEMENT_PASS=done|partial:<缺项>`；Writer 须对每个逻辑/接口/状态 Replacement 逐块核 target 与 Files 表逐字一致、mode 与文件类型一致，REPL body 必须等于正文声明的围栏代码块完整内容（等值闸，禁收敛为片段），核验事实冻结进证据日志，否则 `FINAL_OK` 不可达。

  派发执行（前置条件 0~0c 已满足后进行）：派发前按 `git status --short -uall` 与提交区间探测选定串，随后按下述指令派发，选定的完整串形态如下；两种模式均须对 `??` 未跟踪文件逐一 `Read`：
{{g69}}
      - `MODE=single; BASE_REF=<执行前 FROZEN_HEAD 实串>; FROZEN_HEAD=<执行前实串>; SCOPE_DIRS=mcp; DOMAIN_WORDS=本计划真实领域词逗号串; LEDGER_REVIEW_MODE=single; LEDGER_SCAN_MODE=fine; LEDGER_BASE_REF=; LEDGER_SELF_REFERENCE_MODE=external; PLAN_PATH=本计划真实路径; EVIDENCE_LOG=本计划真实证据日志路径; 报告路径：.kilo/plans/pr-review/<计划标识>-pr-review.md`
      - `MODE=cumulative; BASE_REF=<执行前 FROZEN_HEAD 实串>; FROZEN_HEAD=<执行前实串>; SCOPE_DIRS=mcp; DOMAIN_WORDS=本计划真实领域词逗号串; LEDGER_REVIEW_MODE=cumulative; LEDGER_SCAN_MODE=fine; LEDGER_BASE_REF=<同 BASE_REF 实串>; LEDGER_SELF_REFERENCE_MODE=external; PLAN_PATH=本计划真实路径; EVIDENCE_LOG=本计划真实证据日志路径; 报告路径：.kilo/plans/pr-review/<计划标识>-pr-review.md`
    第一轮报告＝上述 `.kilo/plans/pr-review/<计划标识>-pr-review.md`；仅第一轮判 `REWORK=IN_PLACE` 且完成唯一就地修复轮后，才以相同 single/cumulative 规则各派一条仅把 `报告路径：` 换为 `.kilo/plans/pr-review/<计划标识>-r2-pr-review.md` 的串（同目录同标识、互不覆盖，禁入 `.kilo/plans/review/`、禁以 ERRATA 替代）；第 2 次仍 NO-GO 终止呈报人类。
{{g70}}  2. 若无 `task` 工具，降级为受控终端运行只读 `git status --short -uall`、`git diff` 与 `git diff --cached`、未跟踪文件内容须逐一读取供审阅、复跑测试自检，输出结构化报告交人类处置；cumulative 模式（已冻结 `FROZEN_HEAD`/`BASE_REF` 时）另采集冻结起点到冻结审查终点的已提交差异 `git diff BASE_REF FROZEN_HEAD` 作为独立视图，纳入降级报告的举证范围；
{{g71}}  3. 收到 GO 判定后呈报交付报告与 PR-Reviewer 的 Staging Manifest，提示人类在宿主终端物理提交。
{{g72}}```
{{g73}}
{{g74}}

### 三、复审轮次熔断与人类终局

{{g75}}
{{g76}}3. 编号方言归一化：`rA`-`rF` 字母编号、`r1a`/`r1b` 半号、`p1`/`p2`/`pr1`/`t2`/`x1` 并行前缀一律折算轮次序数；同轮两段派发合计记 1 轮。
{{g77}}4. 同编号覆盖只许一次：沿用原编号驳回重派以 1 次为限；第二次同编号派发按新轮次计入。
{{g78}}6. 分级口径澄清：首波并发 Reviewer 数严格收敛为 1，彻底废除同质多并发；总轮次上限严格 ≤2，第二轮仅限返工闭环验证。
{{g79}}
{{g80}}

## 计划正文纯净性（防止过程信息泄漏进产物）

{{g81}}
{{g82}}计划是给执行者的变更指令，不是过程日志；会随执行进入长期产物（代码注释/README/runbook/配置）的内容一律不得携带过程元数据：
{{g83}}
{{g84}}1. 禁入词类：决策日期戳、轮次标记（`r1 回灌·E3`、`V1/V2/V3`）、闸门转达/台账/进度行话。
{{g85}}2. 中性事实口径：文档措辞终稿与 Replacement 只写"是什么、为什么"，不写"何时何人决定"；决策历史归 Git 与计划自身。
{{g86}}3. 轮次溯源限定位置：复审轮次、E 清单引用只出现在计划头部"复审轮次"行或文末"变更记录"节（标注"仅过程追溯，不随执行落盘"）；严禁混入 Anchor/Replacement/Files/措辞/命令。
{{g87}}4. 回灌同标准：依 E 清单回灌时对既有正文执行同一纯净性标准，发现历史泄漏一并清理并登记。
{{g88}}
{{g89}}
{{g90}}
{{g91}}
{{g92}}
{{g93}}

## 攻击面台账与探针先行（安全执法类计划适用）

{{g94}}
{{g95}}适用范围：Files 命中登记执法实现文件（登记清单由派发 prompt 声明的检查套件执行；未声明时先从目标工程检查套件入口与注册清单发现并声明，无法唯一确定即停止并报告；结构判定只看围栏外行，Files 标题可带尾注）。义务由审查方对账：
{{g96}}
{{g97}}1. 台账必含：正文必须有 `## 攻击面台账` 节，每个已声明或发现的攻击类别一行（类别集由派发 prompt 声明，未声明时从目标工程检查套件发现，棘轮只进不退）。行格式＝边界标记式：以围栏外行首整行 `- 台账行` 为边界，随后缩进子字段逐键一行：`- 类别：`（逐字命中集合）／`- 处置：`（`block@<闸名>` 闸名 ≥2 字符且实现文件逐字可检；或 `exclude: <理由>` 另附 `- 证据：` 带真实 `路径:行号`）／`- 攻击样本：`（从类别变异，禁照搬被修复原始形态）／`- 对照样本：`（合法形态防误伤）／`- 断言名：`（须以 `check(` 形态在声明测试文件逐字检索到）／`- 探针回执：`（反引号命令字面量＋退出码实字符串）。
{{g98}}2. 探针先行律：凡新增拒绝面必须先用实弹/离线探针打到目标危险再立案。
{{g99}}{{gtail}}
