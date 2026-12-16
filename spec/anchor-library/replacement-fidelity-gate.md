---
id: replacement-fidelity-gate
expects: auto
slots: []
---

# replacement-fidelity-gate

## 替换块保真度核验

Replacement 如约逐字落位由机械对账判定，不靠肉眼与「测试全绿」背书。

- 起草冻结：逻辑/接口/状态 Modify 与 Create 须产围栏外 `REPL[<STEP_ID>]_BEGIN target=<路径> mode=<modify|create>`＋逐字 Replacement＋`REPL[<STEP_ID>]_END`；body 必须等于正文某围栏代码块完整内容（等值，禁止把多行块收敛为片段）；纯 UI/纯文档豁免。
- 机械判定：`checks/replacement-contract.mjs` 经等值闸＋连续完整行匹配（CRLF 归一），产出 applied/not_applied/missing_file/prose_skip/malformed（含 `body-not-a-declared-block`）紧凑清单与 `REPLACEMENT_SCAN` 计数，只上报候选、不改写 verdict。局限：连续完整行匹配不绑定计划冻结位置——同一正文在同一目标文件多处出现时，任一命中即判 applied，落位唯一性由 Reviewer 复核。
- 交付门：`checks/final-review-contract.mjs` 当计划 `REPLACEMENT_REQUIRED=true` 时消费报告 `REPLACEMENT_SCAN`/`REPLACEMENT_PASS`，非零或缺行即非 `FINAL_OK`。
- PR 归因：每处 not_applied/missing_file 落一刀 NOT_APPLIED / REPLACEMENT_DEFECT / BETTER_ALTERNATIVE；机读行 `REPLACEMENT_PASS=done|partial:<STEP_IDS>`，partial 禁 GO。

## 机读锚文本

`替换块保真度核验`、`REPLACEMENT_PASS=`、`REPLACEMENT_SCAN=`、`REPL[<STEP_ID>]_BEGIN`、`REPLACEMENT_FIDELITY=done`、`body-not-a-declared-block`
