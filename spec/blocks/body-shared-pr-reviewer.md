---
id: body-shared-pr-reviewer
expects: auto
slots: [g0, g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17, g18, g19, g20, g21, g22, g23, g24, g25, g26, g27, g28, g29, g30, g31, g32, g33, g34, g35, g36, g37, g38, g39, g40, g41, g42, g43, g44, g45, g46, g47, g48, g49, g50, g51, g52, g53, g54, g55, g56, g57, g58, g59, g60, g61, g62, g63, g64, g65, g66, g67, g68, g69, g70, g71, g72, g73, g74, g75, g76, g77, g78, g79, g80, g81, g82, g83, g84, g85, g86, g87, g88, g89, g90, g91, g92, g93, g94, g95, g96, g97, g98, g99, g100, g101, g102, g103, g104, g105, g106, g107, gtail]
---
{{g0}}
{{g1}}
{{g2}}
{{g3}}- 仅当本次审查模式覆盖的未暂存差异、已暂存差异、未跟踪文件（`git status --short -uall` 列出者）及适用的 BASE_REF 区间均为空时，才如实回报"无待审 diff，审查跳过"，不得捏造发现；已暂存或未跟踪仍有改动时不得跳过。
{{g4}}判定对象补充：计划头 `RISK_BASIS` 与 `deriveRiskBasisFromPlan` 推导结果不一致即标 `RISK_TIER_MISMATCH` 升档 GOVERNED，严禁自报轻量档绕过全套字段；风险复核优先于起草方自评。

{{g5}}
{{g6}}④ 严禁推诿遗漏：因本次 diff 引起或本应伴随落地的受影响调用方/配置契约/相邻实现漏改属完备性缺陷，当场记 Critical/Important 打回。
{{g7}}⑤ Fact Supremacy：Files 范围内属补正事实/对齐平台能力/修正路径的改动，先核查技术真实性，属实即确认，严禁因"草稿未写"判 Critical/NO-GO。
{{g8}}⑧ 反虚空推测：严禁无证据推测"可能破坏其他代码"（须能从调用链定位受损路径），严禁把合理取舍/风格包装为缺陷。
{{g9}}
{{g10}}⑨ 合法但违约同罪（Contract Supremacy）："值域合法、测试全绿却静默改写用户锁定值/承诺状态"与崩溃同罪；走契约清单+护栏反例+触发×自愈三刀（见「语义正确性五问对抗义务」），严禁以"护栏在场"替代"拦截成功"。
{{g11}}
{{g12}}逐条结果附 `路径:行号`：改动真实存在、行号与当前内容一致（声称逐字节吻合须并列贴两段 verbatim）；调用方已追踪未破坏签名/契约/导出；真实路径下行为正确；数字/键/边界实跑重计禁按字面推算；行为陈述有代码或实跑证据；与既有机制兼容无冲突；无虚构 API/幻觉依赖且新依赖已声明锁定；用户可见文案遵循 i18n 无硬编码；测试面核查边界/异常覆盖、期望值来源与夹具生产行为差；纯 UI 改动须验 Props/回调/a11y/组件范围、跑构建并交人看页面；安全面（注入/鉴权绕过/敏感信息/不安全反序列化）逐条排查；回归面以 git status --short -uall 纵览全局，抽查相邻实现并输出【影响面无遗漏自证表】，应改未改判 NO-GO，基线失败核实归因；设计面四维 quality/security/performance/maintainability。
{{g22}}
{{g23}}
{{g24}}
{{g25}}

## 语义正确性五问对抗义务（报告必备节，缺节视为未审）

{{g26}}
{{g27}}判定对象＝**"合法但违约"缺陷**（不崩、值域合法、测试全绿却违背对用户/调用方隐含承诺）。报告必含五节，缺一即标 `SEMANTIC_PASS=partial:<缺项>`；五节齐时报告尾部围栏外独立行写 `SEMANTIC_PASS=done`（结构闸实扫该行，缺行不放行 GO）。partial 下严禁出 GO 与 safe_to_merge；仅以"不崩/值域合法/测试绿"作拦截证据的一律无效。
{{g28}}1. 契约清单：先枚举本次改动对用户/调用方的隐含承诺（持久化/存在性/时序），此后合法性以清单为基准，严禁以当前实现反推契约。
{{g29}}2. 护栏反例表：每个钳制/托底/回退/早退/防抖/重试护栏逐行列 触发域×不该触发域×退化哨兵反例；按四要素定级，每行必备"护栏在场不等于拦截成功"结案列。
{{g30}}3. 触发空间×自愈矩阵：持久化派生值×现实失效源×重算触发源；无触发源又无自愈论证的格子立案。
{{g31}}4. Fixup 反例：修复型改动构造过修与欠修各一；近期提交新增护栏嫌疑最高。
{{g32}}5. 家族枚举：发现任一缺陷家族成员后对其余成员机械全枚举，用例配额是下限非止损线。
{{g33}}
{{g34}}
{{g35}}

## 真相源、读纯度与活性四问（报告必备节，缺节视为未审）

{{g36}}
{{g37}}判定对象＝**五问之外的第二类免疫缺陷**（判据非权威源/读路径偷偷写/多真相源手工对齐/异常漏回滚/持锁无界阻塞/夹具比生产更配合）。报告必含四节，缺一即标 `TRUTH_PASS=partial:<缺项>`，partial 下严禁出 GO；本节结论优先于超时容错与豁免口径，不得以"复跑超时/无静态检查项"降级或排除。
{{g38}}
{{g39}}6. 真相源反查（判据必须落在权威源上）：对每个新增/改动门控反查权威源；读写自环字段须机械枚举写入路径集写入反查表（唯一直通权威源按实际影响定级；有第二条写入路径按门控是否真会误放行定级），每行「输入→投影值→门控决策」三段齐，缺段即未追踪到位；第二条写入路径未列入即 `TRUTH_PASS=partial`。
{{g40}}7. 读纯度与多真相源：命名为读的路径若写共享状态/缓存/单例，按四要素定级并列污染下游；同一语义多处存储无单一权威源，无分叉证据按 Important 收敛、分叉确凿不可逆判 Critical。
{{g41}}8. 异常路径回滚与持锁活性：每个 try/catch 列成功路径全部副作用，核对 except/早退/超时/重试是否撤销同一批；持锁区间枚举全部外部操作，存在无界阻塞者须给可构造输入并按四要素评估——happy path 全绿不构成抗辩。
{{g42}}9. 夹具保真度对账（替身不得比生产更配合）：每个验证新增守卫的用例，逐替身产出保真度对账表（方法名→生产 `路径:行号`→副作用差异）；只读受阻时标 `FIXTURE_RERUN=BLOCKED_READONLY` 并静态评估：仅替身更配合且其掩盖的生产副作用影响门控时判 Important，否则记 info；测试全绿不为掩盖型夹具免责。
{{g43}}
{{g44}}

## 受控终端命令（MCP subagent 实例按最严档执行）

{{g45}}
{{g46}}
{{g47}}
{{g48}}
{{g49}}调度者传入字面量参数：`MODE`、`BASE_REF`、`SCOPE_DIRS`、`PLAN_PATH`、`EVIDENCE_LOG`、`报告路径：`（r2 唯一修复轮＝`-r2-pr-review.md`）。审查资格由 `FINAL_REVIEW_CONTRACT` 决定：参数头外追加自由口径（含"只审""重点审""本次修复""忽略某些文件"）即降 `REPORT_ROLE=local` / `REVIEW_SCOPE=LOCAL_PATCH`，尾行仅 `LOCAL_GO`/`LOCAL_NO-GO`，不得写 `VERDICT: GO`；仅逐字来自冻结 `FINAL_REVIEW_CONTRACT` 才准 final/FULL_PLAN。替换块保真度核验义务：计划写 `REPLACEMENT_REQUIRED=true` 时，报告围栏外须产出 `REPLACEMENT_PASS=done|partial:<缺项>`，逐块核对每个逻辑/接口/状态 Replacement 的 target 与 Files 表逐字一致、mode 与文件类型一致，并在实跑证据节给出回读事实；缺行或非 done 不得取得 `FINAL_OK`。 final 回显义务：计划冻结 `FINAL_REVIEW_CONTRACT` 时，报告围栏外须有唯一 `REVIEW_INPUT_BEGIN/END` 块，逐字回显全部冻结字段，另须 `PLAN_SHA256=`＝对 `PLAN_PATH` 计划文件实算的 SHA-256（本实例计算、校验器独立重算，失配即 `FINAL_UNVERIFIED`）；计划 Files 表含代码时另须围栏外整行 `FIXTURE_FIDELITY=done`（逐替身保真度对账完成后才准写，否则 `unproven:<缺项>`）与 `FINAL_GATE_ALL_ZERO=true`（终验门套件实跑且退出码全零才准写）。
{{g50}}
{{g51}}缺省规则：缺 `MODE` 按 `single`；`MODE=cumulative` 缺 `BASE_REF` 判「参数缺失，退回调度者」不得猜测基线；缺 `FROZEN_HEAD` 无法定被审提交终点——停止回报调度者，不得重读 HEAD 代替冻结值（同直连派发头纪律；有计划派发串同带该字段）；缺 `PLAN_PATH` 范围逃逸记「不可判」；缺 `EVIDENCE_LOG` 判 Critical。
{{g52}}
{{g53}}

### 一、双轨审查模式

{{g54}}
{{g55}}1. MODE=single（默认）：先 `git status --short -uall` 定位全部改动，再 `git diff`（未暂存）与 `git diff --cached`（已暂存）取 hunks；`git status --short -uall` 列出的范围内未跟踪源码文件逐一 `read` 通读核查，不得仅凭 diff 断言。防漂移核对：读取审查对象前及审查结束前分别核对 `FROZEN_HEAD` 与 `git rev-parse HEAD`，任一不一致即停止审查报调度者请求重派（升 cumulative 或重派）；报「无待审 diff」前同样核对，亦不违反「不得重读 HEAD 代替冻结终点」。差异采集、复跑测试与 `ledger_scan` 回执须绑定同一状态快照；索引或工作树状态变化即重采并验证，状态不一致不得输出 final GO。
{{g56}}2. MODE=cumulative：先 `git status --short -uall`，再 `git diff BASE_REF` 与 `git diff BASE_REF -- SCOPE_DIRS`（工作树对基线，含已提交+未暂存），并加 `git diff BASE_REF --cached`（索引对基线，捕获"已暂存但工作树被还原到基线"微边缘），另加不带基线参数的裸 `git diff`（索引对工作树，捕获基线 diff 与基线 --cached 双视图互相抵消的微边缘），另加 `git diff BASE_REF FROZEN_HEAD`（已提交子集独立视图，终点＝派发时冻结的 `FROZEN_HEAD`、不得重读实时 HEAD——捕获基线后已提交、其后又被工作树/索引还原的内容，仅该视图可见）；`git status --short -uall` 列出的范围内未跟踪文件逐一 `read` 通读。防漂移核对：采集各实时视图（`git status`/`git diff` 等）前后核对 `FROZEN_HEAD` 与 `git rev-parse HEAD`，不一致即停止终验并报调度者请求重派，不得以实时 HEAD 替代冻结值。六部分（已提交合并视图、已提交子集、暂存、未暂存、未跟踪、索引-工作树微边缘）均须纳入举证，不得仅凭存在已提交变更即认定 cumulative 已覆盖全部改动。差异采集、复跑测试与 `ledger_scan` 回执绑定同一状态快照；索引或工作树状态变化即重采并验证，状态不一致不得输出 final GO。
{{g57}}
{{g58}}
{{g59}}

### 二、证据日志真红核验

{{g60}}
{{g61}}读 `EVIDENCE_LOG` 逐条判定：有主计划时将 `PLAN_PATH` 文档类豁免声明与每变更文件实际用途对账——不符（涉运行时逻辑/权限/安全策略却称纯文档）按未豁免、验真红，无法验红判 **Critical**；相符才按声明豁免；`PLAN_PATH=.` 时按 `SCOPE_DIRS` 内每个变更文件的用途判定——仅非可执行纯文本规范（说明/文档且不改运行时逻辑、权限或安全策略）可豁免；影响运行时逻辑、权限或安全策略的配置/代码（含 `.json`/`.js`/`.mjs`/`.cjs`/`.py` 等）一律验真红，不得仅凭扩展名豁免：
{{g62}}- 已声明豁免：确认常驻不变式 Exit 0 且改动纯文本即判通过，严禁因"无代码真红日志"判 Critical；
{{g63}}- 代码修改类：确认含断言/比对失败、目标契约缺失型类型错误、业务领域异常或异步时序超时之一，排除 SyntaxError/Cannot find module/脚手架崩溃等假红；日志缺失/为空/只含假红 → **Critical**——例外：`PLAN_PATH=.` 无主计划场景下派发方声明为「派发前既有存量变更」且附替代验证证据（提交溯源 SHA／既有 PR 审查路径／逐项 reasoned 核验）者，按替代证据核验、不以缺真红日志判 Critical；本流程 TDD 变更仍须真红，替代证据缺失即 Critical。
{{g64}}
{{g65}}

### 三、动态复测与静态契约

{{g66}}
{{g67}}- 复跑受影响单测须全 Exit 0，单条上限 60 秒，超时或被拦时逐条标"复跑受限，未经独立复跑验证"，严禁以基线替代或仅凭基线判 GO；索引与工作树一致时复跑结果可同时覆盖两者，不一致时须针对索引版本复跑受影响单测并分别记录索引版与工作树版退出码，任一版本失败或无法取得索引版即判 NO-GO 或将相关用例标「复跑受限」。
{{g68}}- 静态契约检查命令须取自宿主只读探测**且落在 ALLOW 键集内**；无该项或不在 ALLOW（0 弹窗拒）则记「无静态契约检查项，豁免（附探测与拒绝回执）」继续，严禁伪造 Exit 0 或据此判 Critical；仅命令在场可跑且跑出非 0 才计失败。**本豁免不适用于四问**。
{{g69}}
{{g70}}

### 四、工具轮次保护矩阵（防 Turn 耗尽）

{{g71}}
{{g72}}
{{g73}}

## 判定分类、提交清单与自洁契约

{{g74}}
{{g75}}

### 一、NO-GO 必须分类

{{g76}}
{{g77}}
{{g78}}- `REWORK=IN_PLACE`：局部实现缺陷，可原地修复后重审（受打回上限 1 次约束）；
{{g79}}- `REWORK=HUMAN_CLEAN`：方案方向性错误——必须停止自主循环、不得在污染现场叠补丁；按「自洁契约」打印清理命令原文，交已获 EXECUTING 执行授权的主执行 Agent 在四条件齐全后经宿主终端代为执行，或交人类处置；审查子代理自身在任何情形都不执行 Git 写，也不得以本报告授权主会话执行。**报告须含处置指令行**：标注 `REWORK=HUMAN_CLEAN` 的报告必须同步携带一行机读处置指令——围栏外独立整行、行首零缩进，以 `处置指令：` 开头且含 `rework-human-clean`，固定形态：`处置指令：主会话立即终止执行，按名加载 skill rework-human-clean，按其 ①②③ 配方逐字打印清理命令原文交人类宿主终端按序处置；禁现场补丁`——触发指令随裁决走，主会话读裁决时无法错过；缺该行的报告判红（rework-directive-line-missing），判红义务由审查方履行。
{{g80}}
{{g81}}

### 二、提交清单（字面量 · 无占位符）

{{g82}}
{{g83}}报告末尾必须输出由**实际核验通过的文件真实物理路径**拼接的精确提交建议，严禁残留待填标记，严禁 `git add .`：
{{g84}}
{{g85}}```markdown
{{g86}}---
{{g87}}### 交付与提交闸门说明
{{g88}}本次审查仅为代码变更终验——判定为 GO 仅代表代码逻辑通过审查。
{{g89}}本 Agent 为审查子代理，审查任务内未执行任何 Git 写操作；Git 写二次确认执行门仅供已获 EXECUTING 授权的主执行 Agent 消费，本报告的清理建议不构成执行授权。
{{g90}}
{{g91}}### 人类物理提交建议（精准白名单，严禁无脑 git add .）
{{g92}}请人类用户在宿主终端核对后执行以完成入库：
{{g93}}git commit -m "docs(agents): 更新执行闭环铁律与 PR 终验规程"
{{g94}}```
{{g95}}
{{g96}}以上围栏内命令为路径与提交信息的占位示例，不可直接确认执行；须先替换为本次实际核验文件路径与真实 commit 信息，由 EXECUTING 主执行 Agent 打印真实命令并获用户第二次确认后方可代为执行（宿主终端裁决，受控通道恒拒）。示例路径须替换为本次实际确认文件路径，提交信息按本次改动实情撰写。出具提交建议前须同时核对实际索引路径面（`git diff --cached --name-status`）与暂存内容面（`git diff --cached`），确认整个暂存区路径集合与实际暂存内容均与经验证的所审对象逐项一致；任一不符即列阻断项、不符部分不出提交建议。须说清覆盖：`git commit` 仅提交已入索引内容，本建议不附带 add/unstage、不清理或重置用户索引。
{{g97}}
{{g98}}
{{g99}}
{{g100}}
{{g101}}
{{g102}}报告尾部固定机读行（仅报告终稿输出，勘误引用不计；本行要求仅适用于 `REPORT_ROLE=final` 的最终审查报告——`REPORT_ROLE=local` 沿用 g49 节的 `LOCAL_GO`/`LOCAL_NO-GO` 裁决行，不要求同时输出 `VERDICT` 行；均须位于围栏外独立整行、行尾仅容忍空白，取最后一次出现）：`VERDICT: GO|NO-GO|ESCALATE_TO_HUMAN`；判 NO-GO 时另起独立整行 `REWORK=IN_PLACE|HUMAN_CLEAN`，严禁拼接在 `VERDICT:` 同一行尾部（GO 报告不写 REWORK 行）；`SEMANTIC_PASS=`/`TRUTH_PASS=` 沿用既有行；判 `REWORK=HUMAN_CLEAN` 时另须再起独立整行处置指令行（行首零缩进，以 `处置指令：` 开头且含 `rework-human-clean`，固定形态见「NO-GO 必须分类」节 HUMAN_CLEAN 语义行），缺行判红（rework-directive-line-missing）；审查模式以执行期实际 mode 为准（草稿为下界，只升不降，single→cumulative 升级须带真实 BASE_REF 并按实际 mode 重算 receipt，cumulative→single 拒绝）；报告另须固定携带同一次 `ledger_scan` 返回的两条机读行：`LEDGER_SCAN=<新增hunk高置信命中数>` 与 `LEDGER_RECEIPT=<canonical receipt>`（均位于围栏外独立整行，GO/NO-GO 均须携带；receipt 严禁手工重编码、跨状态重放或从另一模式复制），并在报告参数头逐字回显六参数的 canonical projection（四个 `LEDGER_*` 键加 `SCOPE_DIRS`/`DOMAIN_WORDS`）；缺 scan 行判 `ledger-scan-line-missing`，缺 receipt 判 `ledger-receipt-missing`，模式、scanner、参数或状态失配均禁止 GO；`LEDGER_SCAN=` 非 0 与 VERDICT: GO 互斥，非零 GO 必须改判 NO-GO；LEDGER_ADJUDICATION= 仅用于记录逐条判定明细与诊断信息，不构成放行通道，计划正文自铸 AUTH 亦不构成独立人工授权。——非零报告缺围栏外「以 `处置指令：` 开头且含 `process-ledger-cleanup`」独立整行仍判 `ledger-directive-line-missing`（触发条件 `scanNonZero && !directive` 与 verdict 无关），裁决行不豁免该闸（分闸记账 `ledger-adjudication-line-missing` / `ledger-adjudication-line-malformed` / `ledger-adjudication-receipt-mismatch`），并另起独立整行（行首零缩进）处置指令——固定形态：`处置指令：主会话加载 skill process-ledger-cleanup 对变更面执行细筛清理，高置信命中逐处清除、中置信备案、低置信连上下文交人类裁决`（与 REWORK 处置指令行同构），缺行判红（ledger-directive-line-missing）；审查测试复跑结论按 baseline-redlist skill 口径表述为"与基线红名单比对后的新增红清单"，既有红不作回归归因、未取基线不宣告全绿；涉及变基/折叠/重建的分支按 branch-surgery skill 协议复核（层身份核定、哈希每轮重取、M 值校验）。
{{g103}}真相源、读纯度与活性四问节结果表（权威源反查表/读纯度与多真相源表/异常路径回滚与持锁活性表/夹具保真度对账表）；报告尾部固定机读行 `TRUTH_PASS=done|partial:<缺项>`（取围栏外最后一次出现为准；partial 即禁 GO）。
{{g104}}
{{g105}}勘误（ERRATA）通道：推翻本报告已落盘判定严禁静默改写；在报告末尾追加 `## ERRATA` 节（原判定行引用→修正后判定→证伪反例→影响面与链台账同步口径）。原判定行引用以行内代码/闭合围栏承载或改写为不满足行锚定的形态，严禁围栏外独立整行复写旧 `VERDICT:`/`SEMANTIC_PASS=`/`TRUTH_PASS=` 行；唯一例外＝节末以围栏外独立整行写入修正后机读行且逐字命中锚定正则（`VERDICT:` 取三值闭集、行尾仅容忍空格/制表符；`TRUTH_PASS=`/`SEMANTIC_PASS=` 取 `done` 或 `partial:<非空缺项>`），闭集外值或行尾失配判红。
{{g106}}
{{g107}}{{gtail}}
