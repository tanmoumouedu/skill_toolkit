import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  parseFinalContract,
  parseReviewInput,
  parseStepExecution,
  verifyFinalReview,
} from './final-review-contract.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'final-review-contract.mjs');
let failures = 0;

function check(name, fn) {
  try {
    fn();
    console.log('OK   ' + name);
  } catch (e) {
    failures += 1;
    console.log('FAIL ' + name + ' :: ' + (e && e.message || e));
  }
}

function tmpFile(prefix, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-'));
  const p = path.join(dir, prefix);
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

const sha256 = (t) => createHash('sha256').update(String(t), 'utf8').digest('hex');

function makePlan(extraContractLines = []) {
  return [
    'FINAL_REVIEW_CONTRACT_BEGIN',
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'MODE=single',
    'BASE_REF=',
    'SCOPE_DIRS=checks',
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md',
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md',
    'STEP_EXECUTION_REQUIRED=true',
    'STEP_ID=step-1',
    'STEP_ID=step-2',
    ...extraContractLines,
    'FINAL_REVIEW_CONTRACT_END',
  ].join('\n');
}

function makeReport(planText, extraLines = []) {
  return [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=single',
    'BASE_REF=',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planText),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md',
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md',
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
    ...extraLines,
  ].join('\n');
}

const PLAN = makePlan();
const REPORT = makeReport(PLAN);

const EVIDENCE = [
  'STEP_EXECUTION_BEGIN',
  'STEP_ID=step-1 status=done evidence=note-a:1 test_exit=0',
  'STEP_ID=step-2 status=done evidence=note-b:2 test_exit=0',
  'STEP_EXECUTION_END',
].join('\n');

check('final-contract-parses-plan-block', () => {
  const c = parseFinalContract(PLAN);
  assert.equal(c.REPORT_ROLE, 'final');
  assert.equal(c.REVIEW_SCOPE, 'FULL_PLAN');
  assert.deepEqual(c.STEP_ID, ['step-1', 'step-2']);
});

// r2 轮契约容纳：报告为 r2 形态且冻结契约携 R2_REPORT_PATH/R2_DISPATCH_STRING 时，
//   以 R2 字段对账 FINAL_OK 可达；两字段缺席而报告为 r2 形态 → 维持 FINAL_UNVERIFIED。
{
  const R2_PATH = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const R2_DISPATCH = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2_PATH;
  const planR2 = makePlan([
    'R2_REPORT_PATH=' + R2_PATH,
    'R2_DISPATCH_STRING=' + R2_DISPATCH,
  ]);
  const r2Report = (planText) => [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=single',
    'BASE_REF=',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planText),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + R2_PATH,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + R2_DISPATCH,
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  check('final-contract-r2-with-frozen-fields-reachable', () => {
    const r = verifyFinalReview({ planText: planR2, reportText: r2Report(planR2), evidenceText: EVIDENCE });
    assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons || r));
  });
  check('final-contract-r2-without-frozen-fields-unverified', () => {
    const r = verifyFinalReview({ planText: PLAN, reportText: r2Report(PLAN), evidenceText: EVIDENCE });
    assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
  });
  check('final-contract-r2-missing-dispatch-field-unverified', () => {
    const planNoDispatch = makePlan(['R2_REPORT_PATH=' + R2_PATH]);
    const r = verifyFinalReview({ planText: planNoDispatch, reportText: r2Report(planNoDispatch), evidenceText: EVIDENCE });
    assert.notEqual(r.status, 'FINAL_OK', JSON.stringify(r));
    assert.ok((r.reasons || []).includes('R2_DISPATCH_STRING_MISSING'), JSON.stringify(r.reasons));
  });
}

// r2 模式/基线容纳——r1=single 且修复轮产生提交后 r2 切 cumulative，契约冻结
//   R2_MODE/R2_BASE_REF、报告回显 r2 值 → FINAL_OK 可达（修复前：契约 MODE/BASE_REF 冻结为
//   r1 值，合法 r2 报告必 MODE_MISMATCH——离线探针已证该危险形态，见攻击面台账）。
{
  const R2P = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const R2D = 'MODE=cumulative; BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P;
  const planR2c = makePlan([
    'R2_REPORT_PATH=' + R2P,
    'R2_DISPATCH_STRING=' + R2D,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r2cReport = [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=cumulative',
    'BASE_REF=0000000000000000000000000000000000000000',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planR2c),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + R2P,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + R2D,
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  check('final-contract-r2-mode-capable', () => {
    const r = verifyFinalReview({ planText: planR2c, reportText: r2cReport, evidenceText: EVIDENCE });
    assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons || r));
  });
  check('final-contract-r2-mode-base-ref-incomplete', () => {
    const planPartial = makePlan([
      'R2_REPORT_PATH=' + R2P,
      'R2_DISPATCH_STRING=' + R2D,
      'R2_MODE=cumulative',
    ]);
    const r = verifyFinalReview({ planText: planPartial, reportText: r2cReport, evidenceText: EVIDENCE });
    assert.ok((r.reasons || []).includes('R2_MODE_BASE_REF_INCOMPLETE'), JSON.stringify(r.reasons));
  });
}

// FROZEN_HEAD 条件校验——契约携带而报告回显失配 → FROZEN_HEAD_MISMATCH；
//   契约不携带该字段 → 既有夹具零新违规（正对照以 PLAN/REPORT 原样 FINAL_OK 承载）。
check('final-contract-frozen-head-mismatch', () => {
  const planF = makePlan(['FROZEN_HEAD=frozen123']);
  const repF = makeReport(planF).replace('REVIEW_INPUT_END', 'FROZEN_HEAD=deadbeef\nREVIEW_INPUT_END');
  const r = verifyFinalReview({ planText: planF, reportText: repF, evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('FROZEN_HEAD_MISMATCH'), JSON.stringify(r.reasons));
});
check('final-contract-frozen-head-match-and-absent', () => {
  const planF = makePlan(['FROZEN_HEAD=frozen123']);
  const repOk = makeReport(planF).replace('REVIEW_INPUT_END', 'FROZEN_HEAD=frozen123\nREVIEW_INPUT_END');
  const rOk = verifyFinalReview({ planText: planF, reportText: repOk, evidenceText: EVIDENCE });
  assert.equal(rOk.status, 'FINAL_OK', JSON.stringify(rOk.reasons || rOk));
  const rAbsent = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: EVIDENCE });
  assert.equal(rAbsent.status, 'FINAL_OK', JSON.stringify(rAbsent.reasons || rAbsent));
});

// R2 系新增（四例）：token 矛盾、模式降档、回显缺失、空冻结锚。
// 报告构造函数：PLAN_SHA256 必须逐 plan 现算（夹具间不共享）；R2 路径与上方块解耦为独立常量。
const R2P2 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
const r2ReportFor = (planText) => [
  'REPORT_ROLE=final',
  'REVIEW_SCOPE=FULL_PLAN',
  'REVIEW_INPUT_BEGIN',
  'MODE=cumulative',
  'BASE_REF=0000000000000000000000000000000000000000',
  'SCOPE_DIRS=checks',
  'PLAN_SHA256=' + sha256(planText),
  'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
  'REPORT_PATH=' + R2P2,
  'DISPATCH_SOURCE=plan-contract',
  'DISPATCH_UNMODIFIED=true',
  'DISPATCH_STRING=' + String(planText).match(/^R2_DISPATCH_STRING=(.*)$/m)[1],
  'REVIEW_INPUT_END',
  'VERDICT: GO',
  'LEDGER_SCAN=0',
].join('\n');
check('final-contract-r2-mode-dispatch-token-conflict-rejected', () => {
  // R2_MODE=cumulative 而 R2_DISPATCH_STRING 内 token MODE=single——组合自相矛盾不得放行。
  const planC = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=' + 'MODE=single; BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P2,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r = verifyFinalReview({ planText: planC, reportText: r2ReportFor(planC), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('R2_DISPATCH_FIELD_CONFLICT'), JSON.stringify(r.reasons));
});
check('final-contract-r2-mode-invalid-downgrade-rejected', () => {
  // r1 契约 MODE=cumulative（基座行原位改写防重复键），冻结 R2_MODE=single（降档）即拒。
  const planD = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=' + 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P2,
    'R2_MODE=single',
    'R2_BASE_REF=',
  ]).replace('MODE=single\n', 'MODE=cumulative\n').replace('BASE_REF=\n', 'BASE_REF=1111111111111111111111111111111111111111\n');
  // r2 绑定态报告（REPORT_PATH 为 -r2- 形态）才进入 R2 系闸；字段回显与契约 R2 值经改道对账，
  //   降档判定独立成立（不依赖 r1 字段通道）。
  const r = verifyFinalReview({ planText: planD, reportText: r2ReportFor(planD), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('R2_MODE_INVALID'), JSON.stringify(r.reasons));
});
check('final-contract-frozen-head-echo-missing-rejected', () => {
  // 契约携 FROZEN_HEAD 非空值，r1 报告 REVIEW_INPUT 块完全无该键回显 → FROZEN_HEAD_MISSING。
  const planM = makePlan(['FROZEN_HEAD=frozen123']);
  const r = verifyFinalReview({ planText: planM, reportText: makeReport(planM), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('FROZEN_HEAD_MISSING'), JSON.stringify(r.reasons));
});
check('final-contract-frozen-head-empty-contract-rejected', () => {
  // 契约 FROZEN_HEAD=（空值声明＝rev 探测失败未停手的泄漏形态）→ FROZEN_HEAD_EMPTY，
  //   禁止 空==空 vacuous match 放行（T: 沙箱实弹已证当前实现 FINAL_OK，回执见证据日志探针节）。
  const planE = makePlan(['FROZEN_HEAD=']);
  const r = verifyFinalReview({ planText: planE, reportText: makeReport(planE), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('FROZEN_HEAD_EMPTY'), JSON.stringify(r.reasons));
});

// FROZEN_HEAD 双写分叉，人类裁决补对称机检：契约独立键 `FROZEN_HEAD=frozen123` 而派发串
//   `DISPATCH_STRING` 内 `FROZEN_HEAD=deadbeef`——报告把两处各自值分别逐字回显（独立键对回显、串对回显
//   各自匹配既有闸），但契约键与串内 token 分叉违 0b「同值同源」。对齐 MODE 同族 `R2_DISPATCH_FIELD_CONFLICT`，
//   机闸必须判 `FROZEN_HEAD_DISPATCH_CONFLICT`。口径＝仅当串内确有该 token 且与契约键值异时触发（不强制串内
//   必须有该键，故既有「只写契约键、串内不含 FROZEN_HEAD」的夹具零波及）。
check('final-contract-frozen-head-dispatch-conflict', () => {
  const base = makePlan(['FROZEN_HEAD=frozen123']);
  const planC = base.replace('DISPATCH_STRING=MODE=single;', 'DISPATCH_STRING=MODE=single; FROZEN_HEAD=deadbeef;');
  const repC = makeReport(planC)
    .replace('DISPATCH_STRING=MODE=single;', 'DISPATCH_STRING=MODE=single; FROZEN_HEAD=deadbeef;')
    .replace('REVIEW_INPUT_END', 'FROZEN_HEAD=frozen123\nREVIEW_INPUT_END');
  const r = verifyFinalReview({ planText: planC, reportText: repC, evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('FROZEN_HEAD_DISPATCH_CONFLICT'), JSON.stringify(r.reasons));
});

// R2 合并闸输入域闭合三变体（token 缺席／大小写变异降档／双空串声明）——均为"字段各自
// 合法、组合自相矛盾"形态，闸面必须逐变体判红（否则可经容纳通道制造一致）。
check('final-contract-r2-dispatch-token-absent-conflict-rejected', () => {
  const planT = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=' + 'BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P2,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r = verifyFinalReview({ planText: planT, reportText: r2ReportFor(planT), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('R2_DISPATCH_FIELD_CONFLICT'), JSON.stringify(r.reasons));
});
check('final-contract-r2-mode-case-normalized-and-empty-declaration', () => {
  // 变体二：'Single' 大小写变异降档（r1=cumulative）——方向闸按大小写归一比较，必须 INVALID。
  const planC2 = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=' + 'MODE=Single; BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P2,
    'R2_MODE=Single',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]).replace('MODE=single\n', 'MODE=cumulative\n');
  const r2 = verifyFinalReview({ planText: planC2, reportText: r2ReportFor(planC2), evidenceText: EVIDENCE });
  assert.ok((r2.reasons || []).includes('R2_MODE_INVALID'), JSON.stringify(r2.reasons));
  // 变体三：双空串声明（R2_MODE= 与 R2_BASE_REF=）——在场判据按 trim 非空、声明而空判 INVALID，
  //   双空串在场时「INCOMPLETE 不触＋方向闸不触＋空值对账全等」的零闸形态被封堵。
  const planE2 = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=' + 'MODE=; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P2,
    'R2_MODE=',
    'R2_BASE_REF=',
  ]);
  const r3 = verifyFinalReview({ planText: planE2, reportText: r2ReportFor(planE2), evidenceText: EVIDENCE });
  assert.ok((r3.reasons || []).includes('R2_MODE_INVALID'), JSON.stringify(r3.reasons));
});

// r2 轮次方言折入 + 无覆盖生效值冲突闸（20261216 缺陷修复配套）：
//   ① 报告路径为轮次方言变体（-r2b-，execution-trace DERIVE_ROUND_RE 同口径折入序数 2）
//      时须进入 r2 对账通道可达 FINAL_OK（修复前按 r1 字段对账必致假红 FINAL_UNVERIFIED）；
//   ② R2_MODE/R2_BASE_REF 无非空覆盖时生效值继承首轮——R2_DISPATCH_STRING 内 MODE/BASE_REF
//      token 与继承值分叉必须判 R2_DISPATCH_FIELD_CONFLICT（此前教义只封显式覆盖单方向，
//      无覆盖 token 分叉零判定）；
//   ③ 无覆盖且生效基线为空时，逐字回显 single/空基线的派发串照常 FINAL_OK（不误伤）。
{
  const mkR2Report = (planText, r2Path, dispatchStr, modeValue, baseValue) => [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=' + modeValue,
    'BASE_REF=' + baseValue,
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planText),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + r2Path,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + dispatchStr,
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  check('final-contract-r2-dialect-variant-reachable', () => {
    const R2PB = '.kilo/plans/pr-review/frc-r2b-pr-review.md';
    const DISPB = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2PB;
    const planB = makePlan([
      'R2_REPORT_PATH=' + R2PB,
      'R2_DISPATCH_STRING=' + DISPB,
    ]);
    const r = verifyFinalReview({ planText: planB, reportText: mkR2Report(planB, R2PB, DISPB, 'single', ''), evidenceText: EVIDENCE });
    assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons || r));
  });
  check('final-contract-r2-inherited-mode-token-divergence-rejected', () => {
    const R2PM = '.kilo/plans/pr-review/frc-r2-pr-review.md';
    // R2_MODE 缺席（无显式覆盖）→ 生效模式继承首轮 single；派发串 token MODE=cumulative 分叉 → 判冲突。
    const DISPM = 'MODE=cumulative; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2PM;
    const planM = makePlan([
      'R2_REPORT_PATH=' + R2PM,
      'R2_DISPATCH_STRING=' + DISPM,
    ]);
    const r = verifyFinalReview({ planText: planM, reportText: mkR2Report(planM, R2PM, DISPM, 'single', ''), evidenceText: EVIDENCE });
    assert.ok((r.reasons || []).includes('R2_DISPATCH_FIELD_CONFLICT'), JSON.stringify(r.reasons));
  });
  check('final-contract-r2-inherited-base-token-divergence-rejected', () => {
    const R2PB2 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
    // R2_BASE_REF 缺席 → 生效基线继承首轮 BASE_REF（原位改写基座行为 1111…）；
    //   派发串 token BASE_REF=cafe 与继承值分叉 → 判冲突。
    const DISPBF = 'MODE=single; BASE_REF=cafe; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2PB2;
    const planBF = makePlan([
      'R2_REPORT_PATH=' + R2PB2,
      'R2_DISPATCH_STRING=' + DISPBF,
    ]).replace('BASE_REF=\n', 'BASE_REF=1111111111111111111111111111111111111111\n');
    const r = verifyFinalReview({ planText: planBF, reportText: mkR2Report(planBF, R2PB2, DISPBF, 'single', '1111111111111111111111111111111111111111'), evidenceText: EVIDENCE });
    assert.ok((r.reasons || []).includes('R2_DISPATCH_FIELD_CONFLICT'), JSON.stringify(r.reasons));
    // ③ 正对照：无覆盖且生效基线为空（首轮 BASE_REF= 空），派发串逐字回显空基线 token → FINAL_OK。
    const DISE = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2PB2;
    const planBE = makePlan([
      'R2_REPORT_PATH=' + R2PB2,
      'R2_DISPATCH_STRING=' + DISE,
    ]);
    const r2 = verifyFinalReview({ planText: planBE, reportText: mkR2Report(planBE, R2PB2, DISE, 'single', ''), evidenceText: EVIDENCE });
    assert.equal(r2.status, 'FINAL_OK', JSON.stringify(r2.reasons || r2));
  });
}

check('final-contract-duplicate-block-denied', () => {
  assert.throws(() => parseFinalContract(PLAN + '\n' + PLAN), /duplicate FINAL_REVIEW_CONTRACT/);
});

check('review-input-fenced-block-not-counted', () => {
  const fenced = '```md\nREVIEW_INPUT_BEGIN\nMODE=single\nREVIEW_INPUT_END\n```';
  assert.throws(() => parseReviewInput(fenced), /REVIEW_INPUT block missing/);
});

check('review-input-mismatch-blocks-final', () => {
  const bad = REPORT.replace('SCOPE_DIRS=checks', 'SCOPE_DIRS=mcp');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('SCOPE_DIRS')));
});

check('dispatch-string-tampered-blocks-final', () => {
  const bad = REPORT.replace('DISPATCH_STRING=MODE=single; BASE_REF=; SCOPE_DIRS=checks;', 'DISPATCH_STRING=MODE=single; BASE_REF=; SCOPE_DIRS=mcp;');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('DISPATCH_STRING')));
});

check('local-report-never-final', () => {
  const local = REPORT
    .replace('REPORT_ROLE=final', 'REPORT_ROLE=local')
    .replace('REVIEW_SCOPE=FULL_PLAN', 'REVIEW_SCOPE=LOCAL_PATCH')
    .replace('VERDICT: GO', 'LOCAL_GO');
  const r = verifyFinalReview({ planText: PLAN, reportText: local, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY');
});

check('required-report-sections-not-downgraded-local', () => {
  const realistic = REPORT + '\n\n## 语义正确性五问对抗义务\n\n1. 契约清单：先枚举本次改动对用户/调用方的隐含承诺（持久化/存在性/时序）。\n\n## 真相源、读纯度与活性四问\n\n读纯度与多真相源检查完成。';
  const r = verifyFinalReview({ planText: PLAN, reportText: realistic, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

// —— STEP 字段独立 token：evidence 值不得冒充 test_exit；重复键 fail-closed ——
check('step-field-not-extracted-from-evidence-value', () => {
  const bad = EVIDENCE.replace('STEP_ID=step-1 status=done evidence=note-a:1 test_exit=0', 'STEP_ID=step-1 status=done evidence=/p/test_exit=0');
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: bad });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('STEP_TEST_NOT_ZERO')), JSON.stringify(r.reasons));
});
check('step-field-duplicate-rejected', () => {
  const bad = EVIDENCE.replace('status=done evidence=note-a:1', 'status=done status=done evidence=note-a:1');
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: bad });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('STEP_EXECUTION_PARSE')), JSON.stringify(r.reasons));
});
check('step-field-well-formed-still-final-ok', () => {
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

// —— 角色/范围声明全量收集：任一局部声明保持否决；冲突声明拒绝 ——
check('role-declaration-veto-not-overridable-by-later-final', () => {
  const bad = REPORT.replace('REPORT_ROLE=final', 'REPORT_ROLE=local\nREPORT_ROLE=final');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY');
});
check('scope-declaration-conflict-rejected', () => {
  const bad = REPORT.replace('REVIEW_SCOPE=FULL_PLAN', 'REVIEW_SCOPE=FULL_PLAN\nREVIEW_SCOPE=garbage');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.includes('REVIEW_SCOPE_CONFLICT'), JSON.stringify(r.reasons));
});

// —— REVIEW_INPUT 块内声明同样触发降级 ——
check('in-block-scope-declaration-downgrades-local', () => {
  const bad = REPORT.replace('REVIEW_INPUT_END', '审查范围：只审本次修复\nREVIEW_INPUT_END');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY');
});

check('extra-dispatch-scope-downgrades-local', () => {
  const bad = REPORT + '\n审查口径：只审本次修复';
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY');
  assert.ok(r.reasons.some((s) => s.includes('LOCAL_KEYWORD')));
});

check('dispatch-string-extra-scope-downgrades-local', () => {
  const bad = REPORT.replace('DISPATCH_STRING=MODE=single;', 'DISPATCH_STRING=只审本次修复; MODE=single;');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY');
  assert.ok(r.reasons.some((s) => s.includes('LOCAL_KEYWORD')));
});

check('bold-closing-scope-declaration-downgrades-local', () => {
  const bold = REPORT + '\n**审查口径**：只审 X';
  const r = verifyFinalReview({ planText: PLAN, reportText: bold, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY', JSON.stringify(r.reasons));
  const listBold = REPORT + '\n- **派发口径**：重点审 Y';
  const r2 = verifyFinalReview({ planText: PLAN, reportText: listBold, evidenceText: EVIDENCE });
  assert.equal(r2.status, 'LOCAL_ONLY', JSON.stringify(r2.reasons));
});

check('ledger-scan-ambiguous-and-missing', () => {
  const dup = REPORT + '\nLEDGER_SCAN=5';
  const r = verifyFinalReview({ planText: PLAN, reportText: dup, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.includes('LEDGER_SCAN_AMBIGUOUS'), JSON.stringify(r.reasons));
  const nonzero = REPORT.replace('LEDGER_SCAN=0', 'LEDGER_SCAN=5');
  const r2 = verifyFinalReview({ planText: PLAN, reportText: nonzero, evidenceText: EVIDENCE });
  assert.ok(r2.reasons.includes('LEDGER_SCAN_NOT_ZERO'), JSON.stringify(r2.reasons));
  const missing = REPORT.replace('LEDGER_SCAN=0', '');
  const r3 = verifyFinalReview({ planText: PLAN, reportText: missing, evidenceText: EVIDENCE });
  assert.ok(r3.reasons.includes('LEDGER_SCAN_MISSING'), JSON.stringify(r3.reasons));
});

// —— LEDGER_SCAN 畸形声明可见面（混存歧义／单独畸形／行尾空白容忍） ——
check('ledger-scan-malformed-coexistence-ambiguous', () => {
  // 畸形（值含前导空白）与合法共存：畸形侧必须进入判重可见面——旧收集正则把它滤掉，
  // 共存被洗白成「唯一合法声明」（假绿）
  const mix = REPORT + '\nLEDGER_SCAN= 0';
  const r = verifyFinalReview({ planText: PLAN, reportText: mix, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.includes('LEDGER_SCAN_AMBIGUOUS'), JSON.stringify(r.reasons));
});
check('ledger-scan-malformed-alone-not-zero', () => {
  // 单独畸形 ' 0'：可见且判 NOT_ZERO（旧行为＝不可见 → MISSING，畸形声明未点名）
  const bad = REPORT.replace('LEDGER_SCAN=0', 'LEDGER_SCAN= 0');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.ok(r.reasons.includes('LEDGER_SCAN_NOT_ZERO'), JSON.stringify(r.reasons));
});
check('ledger-scan-trailing-whitespace-tolerated', () => {
  // 出生绿守卫：行尾空白容忍（与 VERDICT/ATTACKS 机读行 [ \t]*$ 同宽），值严格 '0'
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT.replace('LEDGER_SCAN=0', 'LEDGER_SCAN=0  '), evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

check('report-role-garbage-not-final', () => {
  const bad = REPORT.replace('REPORT_ROLE=final', 'REPORT_ROLE=garbage');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPORT_ROLE_MISMATCH')));
});

check('review-scope-garbage-not-final', () => {
  const bad = REPORT.replace('REVIEW_SCOPE=FULL_PLAN', 'REVIEW_SCOPE=garbage');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REVIEW_SCOPE_MISMATCH')));
});

check('missing-step-evidence-unverified', () => {
  const missing = EVIDENCE.replace('STEP_ID=step-2 status=done evidence=note-b:2 test_exit=0\n', '');
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: missing });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('step-2')));
});

check('no-go-preserved', () => {
  const noGo = REPORT.replace('VERDICT: GO', 'VERDICT: NO-GO');
  const r = verifyFinalReview({ planText: PLAN, reportText: noGo, evidenceText: EVIDENCE });
  assert.equal(r.status, 'NO_GO_PRESERVED');
});

check('verdict-early-no-go-not-overridden-by-later-go', () => {
  const bad = REPORT.replace('VERDICT: GO', 'VERDICT: NO-GO\nVERDICT: GO');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'NO_GO_PRESERVED');
});

check('verdict-escalate-not-overridden-by-later-go', () => {
  const bad = REPORT.replace('VERDICT: GO', 'VERDICT: ESCALATE_TO_HUMAN\nVERDICT: GO');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'NO_GO_PRESERVED');
});

check('duplicate-scalar-field-rejected', () => {
  const badPlan = PLAN.replace('MODE=single', 'MODE=single\nMODE=cumulative');
  assert.throws(() => parseFinalContract(badPlan), /duplicate field: MODE/);
  const badReport = REPORT.replace('MODE=single', 'MODE=single\nMODE=cumulative');
  assert.throws(() => parseReviewInput(badReport), /duplicate field: MODE/);
});

check('fenced-pseudo-verdict-not-counted', () => {
  const fenced = REPORT + '\n' + [
    '````md',
    'example:',
    '```',
    'VERDICT: NO-GO',
    '```',
    '````',
  ].join('\n');
  const r = verifyFinalReview({ planText: PLAN, reportText: fenced, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

check('backtick-info-string-not-a-fence', () => {
  // 配套修正（Fact Supremacy，理由与 Receipt 见证据日志追记 F）：首行 info 含反引号不开启
  //   围栏（scanFences CommonMark 语义），但原第三行 ``` 在栈空时开启新围栏且从不闭合——
  //   未闭合围栏闸（触发域明文：NO_GO_PRESERVED 等早退通道同被前置覆盖）必然接管本形态。
  //   补配对闭围栏行使报告围栏闭合：开围栏仍为第三行（首行不开的判别力保留——若首行误开则
  //   第三行闭合首行、NO-GO 被掩蔽，断言同样击穿），断言判据 NO_GO_PRESERVED 逐字不变。
  const info = REPORT.replace('VERDICT: GO', '```not`a`fence\nVERDICT: NO-GO\n```\nVERDICT: GO\n```');
  const r = verifyFinalReview({ planText: PLAN, reportText: info, evidenceText: EVIDENCE });
  assert.equal(r.status, 'NO_GO_PRESERVED');
});

check('step-execution-parser-reads-done-rows', () => {
  const p = parseStepExecution(EVIDENCE);
  assert.deepEqual(p.steps.map((s) => s.id), ['step-1', 'step-2']);
  assert.equal(p.steps.every((s) => s.status === 'done' && s.testExit === '0'), true);
});

// —— evidence 整值引号＋未引号空白值显式拒绝 ——
check('step-evidence-quoted-verbatim-kept', () => {
  const ev = EVIDENCE.replace('STEP_ID=step-1 status=done evidence=note-a:1 test_exit=0',
    'STEP_ID=step-1 status=done evidence="ran suites green test_exit=9 all ok" test_exit=0');
  const p = parseStepExecution(ev);
  const s1 = p.steps.find((s) => s.id === 'step-1');
  assert.equal(s1.evidence, 'ran suites green test_exit=9 all ok');
  assert.equal(s1.testExit, '0');
});
check('step-evidence-unquoted-spaces-rejected', () => {
  // 未引号含空白值：显式判歧义抛（旧行为＝静默截断为首 token、其余丢弃）
  const ev = EVIDENCE.replace('evidence=note-a:1', 'evidence=ran tests all green');
  let threw = null;
  try { parseStepExecution(ev); } catch (e) { threw = e; }
  assert.ok(threw && /STEP evidence ambiguous/.test(String(threw.message)), String(threw && threw.message));
});
check('step-evidence-quote-unterminated-rejected', () => {
  const ev = EVIDENCE.replace('STEP_ID=step-1 status=done evidence=note-a:1 test_exit=0',
    'STEP_ID=step-1 status=done evidence="oops test_exit=0');
  let threw = null;
  try { parseStepExecution(ev); } catch (e) { threw = e; }
  assert.ok(threw && /quote unterminated/.test(String(threw.message)), String(threw && threw.message));
});

// 经 junction/symlink 目录调用 CLI 时 argv[1] 保留链接路径，isMain 必须双侧归一后仍然执行。
//   无链接权限环境显式 SKIP（不伪造 OK）。
check('cli-via-symlink-directory-executes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-link-'));
  const linkDir = path.join(dir, 'linked-checks');
  try {
    const plan = tmpFile('plan.md', PLAN);
    const report = tmpFile('report.md', REPORT);
    const evidence = tmpFile('evidence.md', EVIDENCE);
    try {
      // junction 指向真实 checks 目录：CLI 及其相对 import 均可解析，仅 argv[1] 保留链接路径。
      fs.symlinkSync(here, linkDir, 'junction');
    } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EINVAL'].includes(e.code)) {
        console.log('SKIP cli-via-symlink-directory-executes (link unavailable: ' + e.code + ')');
        return;
      }
      throw e;
    }
    const linkedCli = path.join(linkDir, 'final-review-contract.mjs');
    const r = spawnSync(process.execPath, [linkedCli, '--plan', plan, '--report', report, '--evidence', evidence], { encoding: 'utf8' });
    assert.equal(r.status, 0, 'linked CLI must execute and reach FINAL_OK: ' + r.stdout + r.stderr);
    assert.match(r.stdout, /FINAL_OK/, 'linked CLI must not silently no-op: ' + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 配套：普通 import 不得触发 CLI（模块导入静默是既有契约，修复后仍须保持）。
check('import-does-not-trigger-cli', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', "import './final-review-contract.mjs'; console.log('IMPORTED')"], { encoding: 'utf8', cwd: here });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /IMPORTED/);
  assert.doesNotMatch(r.stdout, /FINAL_OK|FINAL_UNVERIFIED/);
});

check('cli-final-ok', () => {
  const plan = tmpFile('plan.md', PLAN);
  const report = tmpFile('report.md', REPORT);
  const evidence = tmpFile('evidence.md', EVIDENCE);
  const r = spawnSync(process.execPath, [cli, '--plan', plan, '--report', report, '--evidence', evidence], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /FINAL_OK/);
});

check('cli-strict-report-path-mismatch-exit-1', () => {
  const plan = tmpFile('plan.md', PLAN);
  const report = tmpFile('frc-pr-review.md', REPORT);
  const evidence = tmpFile('frc.md', EVIDENCE);
  const r = spawnSync(process.execPath, [cli, '--plan', plan, '--report', report, '--evidence', evidence, '--strict-paths'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /REPORT_PATH_MISMATCH/);
});

check('cli-mismatch-exit-1', () => {
  const plan = tmpFile('plan.md', PLAN);
  const report = tmpFile('report.md', REPORT.replace('PLAN_SHA256=' + sha256(PLAN), 'PLAN_SHA256=deadbeef'));
  const evidence = tmpFile('evidence.md', EVIDENCE);
  const r = spawnSync(process.execPath, [cli, '--plan', plan, '--report', report, '--evidence', evidence], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FINAL_UNVERIFIED/);
});

check('replacement-gate-absent-still-final-ok', () => {
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

check('replacement-gate-required-scan-nonzero-blocks-final', () => {
  const reqPlan = PLAN.replace('STEP_EXECUTION_REQUIRED=true', 'STEP_EXECUTION_REQUIRED=true\nREPLACEMENT_REQUIRED=true');
  const reqReport = REPORT + '\nREPLACEMENT_SCAN=2\nREPLACEMENT_PASS=partial:s1,s2';
  const r = verifyFinalReview({ planText: reqPlan, reportText: reqReport, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_SCAN_NOT_ZERO')));
});

check('replacement-gate-required-pass-missing-blocks-final', () => {
  const reqPlan = PLAN.replace('STEP_EXECUTION_REQUIRED=true', 'STEP_EXECUTION_REQUIRED=true\nREPLACEMENT_REQUIRED=true');
  const reqReport = REPORT + '\nREPLACEMENT_SCAN=0';
  const r = verifyFinalReview({ planText: reqPlan, reportText: reqReport, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_PASS_MISSING')));
});

check('replacement-gate-required-pass-partial-blocks-final', () => {
  const reqPlan = PLAN.replace('STEP_EXECUTION_REQUIRED=true', 'STEP_EXECUTION_REQUIRED=true\nREPLACEMENT_REQUIRED=true');
  const reqReport = REPORT + '\nREPLACEMENT_SCAN=0\nREPLACEMENT_PASS=partial:s1';
  const r = verifyFinalReview({ planText: reqPlan, reportText: reqReport, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_PASS_NOT_DONE')));
});

check('replacement-gate-required-all-clean-final-ok', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-clean-ws-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'A\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.mjs'), 'B\n', 'utf8');
    const reqPlan = PLAN.replace('FINAL_REVIEW_CONTRACT_END', 'REPLACEMENT_REQUIRED=true\nFINAL_REVIEW_CONTRACT_END')
      + '\n```js\nA\n```\n```js\nB\n```'
      + '\nREPL[step-1]_BEGIN target=a.mjs mode=create\nA\nREPL[step-1]_END'
      + '\nREPL[step-2]_BEGIN target=b.mjs mode=create\nB\nREPL[step-2]_END';
    const reqReport = makeReport(reqPlan, ['REPLACEMENT_SCAN=0', 'REPLACEMENT_PASS=done']);
    const r = verifyFinalReview({ planText: reqPlan, reportText: reqReport, evidenceText: EVIDENCE, workspace: dir });
    assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

check('replacement-gate-derived-from-code-files-activates', () => {
  const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/x.mjs` | 工具 | 代码 |';
  const r = verifyFinalReview({ planText: codePlan, reportText: REPORT, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_SCAN_MISSING')));
});

check('replacement-gate-recompute-positive-control', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-ws-'));
  fs.mkdirSync(path.join(dir, 'checks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'checks/a.mjs'), 'A\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'checks/b.mjs'), 'B\n', 'utf8');
  const replPlan = PLAN.replace('FINAL_REVIEW_CONTRACT_END', 'REPLACEMENT_REQUIRED=true\nFINAL_REVIEW_CONTRACT_END')
    + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/a.mjs` | a | 代码 |\n| `checks/b.mjs` | b | 代码 |'
    + '\n```js\nA\n```\n\n```js\nB\n```'
    + '\nREPL[step-1]_BEGIN target=checks/a.mjs mode=create\nA\nREPL[step-1]_END'
    + '\nREPL[step-2]_BEGIN target=checks/b.mjs mode=create\nB\nREPL[step-2]_END';
  const rep = makeReport(replPlan, ['REPLACEMENT_SCAN=0', 'REPLACEMENT_PASS=done', 'FIXTURE_FIDELITY=done', 'FINAL_GATE_ALL_ZERO=true']);
  const r = verifyFinalReview({ planText: replPlan, reportText: rep, evidenceText: EVIDENCE, workspace: dir });
  assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
});

check('replacement-gate-recompute-actual-not-done', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-ws-'));
  fs.mkdirSync(path.join(dir, 'checks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'checks/a.mjs'), 'DIFFERENT\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'checks/b.mjs'), 'B\n', 'utf8');
  const replPlan = PLAN.replace('FINAL_REVIEW_CONTRACT_END', 'REPLACEMENT_REQUIRED=true\nFINAL_REVIEW_CONTRACT_END')
    + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/a.mjs` | a | 代码 |\n| `checks/b.mjs` | b | 代码 |'
    + '\n```js\nA\n```\n\n```js\nB\n```'
    + '\nREPL[step-1]_BEGIN target=checks/a.mjs mode=create\nA\nREPL[step-1]_END'
    + '\nREPL[step-2]_BEGIN target=checks/b.mjs mode=create\nB\nREPL[step-2]_END';
  const rep = REPORT + '\nREPLACEMENT_SCAN=0\nREPLACEMENT_PASS=done';
  const r = verifyFinalReview({ planText: replPlan, reportText: rep, evidenceText: EVIDENCE, workspace: dir });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_SCAN_MISMATCH') || s.includes('REPLACEMENT_ACTUAL_NOT_DONE')));
});

// Files 清单列有代码文件、报告伪称 done、workspace 中该文件**不存在**（仅建 b.mjs）——
//   缺文件不得仅凭声明通过重算闸。与内容不符重算用例互补：本例钉住 missing_file 分支
//   经 verifyFinalReview 组合路径的可达性（库层 replacement-contract-selftest 只测纯函数层）。
check('replacement-gate-recompute-file-missing-not-done', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-ws-miss-'));
  const replPlan = PLAN.replace('FINAL_REVIEW_CONTRACT_END', 'REPLACEMENT_REQUIRED=true\nFINAL_REVIEW_CONTRACT_END')
    + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/a.mjs` | a | 代码 |\n| `checks/b.mjs` | b | 代码 |'
    + '\n```js\nA\n```\n\n```js\nB\n```'
    + '\nREPL[step-1]_BEGIN target=checks/a.mjs mode=create\nA\nREPL[step-1]_END'
    + '\nREPL[step-2]_BEGIN target=checks/b.mjs mode=create\nB\nREPL[step-2]_END';
  fs.mkdirSync(path.join(dir, 'checks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'checks/b.mjs'), 'B\n', 'utf8');
  const rep = REPORT + '\nREPLACEMENT_SCAN=0\nREPLACEMENT_PASS=done';
  const r = verifyFinalReview({ planText: replPlan, reportText: rep, evidenceText: EVIDENCE, workspace: dir });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('REPLACEMENT_ACTUAL_NOT_DONE') || s.includes('REPLACEMENT_SCAN_MISMATCH')));
  // 严格契约：replRequired 激活时缺失 workspace 必须拒放行，不得退回纯文本自证。
  const rNo = verifyFinalReview({ planText: replPlan, reportText: rep, evidenceText: EVIDENCE });
  assert.equal(rNo.status, 'FINAL_UNVERIFIED');
  assert.ok(rNo.reasons.includes('REPLACEMENT_WORKSPACE_MISSING'), JSON.stringify(rNo.reasons));
  fs.rmSync(dir, { recursive: true, force: true });
});

check('replacement-gate-missing-workspace-unverified', () => {
  const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/missing.mjs` | 工具 | 代码 |';
  const rep = makeReport(codePlan, ['REPLACEMENT_SCAN=0', 'REPLACEMENT_PASS=done', 'FIXTURE_FIDELITY=done', 'FINAL_GATE_ALL_ZERO=true']);
  const r = verifyFinalReview({ planText: codePlan, reportText: rep, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.includes('REPLACEMENT_WORKSPACE_MISSING'), JSON.stringify(r.reasons));
});

check('plan-sha256-mismatch-rejected', () => {
  const bad = REPORT.replace('PLAN_SHA256=' + sha256(PLAN), 'PLAN_SHA256=deadbeef');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('PLAN_SHA256_MISMATCH')), JSON.stringify(r.reasons));
});

check('plan-sha256-missing-rejected', () => {
  const bad = REPORT.replace('PLAN_SHA256=' + sha256(PLAN) + '\n', '');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('PLAN_SHA256_MISSING')), JSON.stringify(r.reasons));
});

check('fixture-fidelity-missing-rejected', () => {
  const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/x.mjs` | 工具 | 代码 |';
  const r = verifyFinalReview({ planText: codePlan, reportText: makeReport(codePlan), evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('FIXTURE_FIDELITY_MISSING')), JSON.stringify(r.reasons));
});

check('fixture-fidelity-unproven-rejected', () => {
  const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/x.mjs` | 工具 | 代码 |';
  const r = verifyFinalReview({ planText: codePlan, reportText: makeReport(codePlan, ['FIXTURE_FIDELITY=unproven:missing-table']), evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('FIXTURE_FIDELITY_NOT_DONE')), JSON.stringify(r.reasons));
});

check('final-gate-all-zero-missing-rejected', () => {
  const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/x.mjs` | 工具 | 代码 |';
  const r = verifyFinalReview({ planText: codePlan, reportText: makeReport(codePlan), evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED');
  assert.ok(r.reasons.some((s) => s.includes('FINAL_GATE_ALL_ZERO_MISSING')), JSON.stringify(r.reasons));
});

check('final-gate-code-clean-positive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-code-ws-'));
  try {
    fs.mkdirSync(path.join(dir, 'checks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'checks/a.mjs'), 'A\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'checks/b.mjs'), 'B\n', 'utf8');
    const codePlan = PLAN + '\n## Files（Create / Modify / Test）\n**Create**\n| 文件 | 用途 | 类型 |\n|---|---|---|\n| `checks/a.mjs` | a | 代码 |\n| `checks/b.mjs` | b | 代码 |\n```js\nA\n```\n```js\nB\n```\nREPL[step-1]_BEGIN target=checks/a.mjs mode=create\nA\nREPL[step-1]_END\nREPL[step-2]_BEGIN target=checks/b.mjs mode=create\nB\nREPL[step-2]_END';
    const rep = makeReport(codePlan, ['REPLACEMENT_SCAN=0', 'REPLACEMENT_PASS=done', 'FIXTURE_FIDELITY=done', 'FINAL_GATE_ALL_ZERO=true']);
    const r = verifyFinalReview({ planText: codePlan, reportText: rep, evidenceText: EVIDENCE, workspace: dir });
    assert.equal(r.status, 'FINAL_OK', JSON.stringify(r.reasons));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 计划契约块之后追加未闭合围栏可掩蔽其后内容；即便报告合法且 PLAN_SHA256 重算同步，
//   也必须拒绝（PLAN_UNCLOSED_FENCE）。闭合围栏正对照仍按现有规则。
check('final-contract-plan-unclosed-fence-unverified', () => {
  const F = String.fromCharCode(96).repeat(3);
  const planU = PLAN + '\n' + F + '\nsome unclosed example\n';
  const r = verifyFinalReview({ planText: planU, reportText: makeReport(planU), evidenceText: EVIDENCE });
  assert.notEqual(r.status, 'FINAL_OK', JSON.stringify(r));
  assert.ok((r.reasons || []).some((x) => String(x).startsWith('PLAN_UNCLOSED_FENCE')), JSON.stringify(r.reasons));
  const planC = PLAN + '\n' + F + '\nsome closed example\n' + F + '\n';
  const rc = verifyFinalReview({ planText: planC, reportText: makeReport(planC), evidenceText: EVIDENCE });
  assert.equal(rc.status, 'FINAL_OK', JSON.stringify(rc.reasons));
});

// 派发串内 SCOPE_DIRS/EVIDENCE_LOG/REPORT_PATH 与兄弟生效字段分叉或重复异值 token
//   不得被逐字回显掩盖；r1 与 r2Bound 两通道均覆盖，一致串正对照保留。
check('final-contract-r1-dispatch-internal-field-divergence-rejected', () => {
  const baseDisp = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md';
  for (const badDisp of [
    baseDisp.replace('SCOPE_DIRS=checks', 'SCOPE_DIRS=mcp'),
    baseDisp.replace('EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md', 'EVIDENCE_LOG=.kilo/plans/test-evidence/other.md'),
    baseDisp.replace('REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md', 'REPORT_PATH=.kilo/plans/pr-review/other.md'),
  ]) {
    const plan = makePlan().replace('DISPATCH_STRING=' + baseDisp, 'DISPATCH_STRING=' + badDisp);
    const rep = makeReport(plan).replace('DISPATCH_STRING=' + baseDisp, 'DISPATCH_STRING=' + badDisp);
    const r = verifyFinalReview({ planText: plan, reportText: rep, evidenceText: EVIDENCE });
    assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
    assert.ok((r.reasons || []).some((s) => s.startsWith('DISPATCH_FIELD_CONFLICT:')), JSON.stringify(r.reasons));
  }
});
check('final-contract-r2-dispatch-internal-field-divergence-rejected', () => {
  const R2P6 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const baseDisp = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P6;
  const mk = (disp) => {
    const plan = makePlan(['R2_REPORT_PATH=' + R2P6, 'R2_DISPATCH_STRING=' + disp]);
    const report = [
      'REPORT_ROLE=final', 'REVIEW_SCOPE=FULL_PLAN', 'REVIEW_INPUT_BEGIN',
      'MODE=single', 'BASE_REF=', 'SCOPE_DIRS=checks',
      'PLAN_SHA256=' + sha256(plan),
      'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md', 'REPORT_PATH=' + R2P6,
      'DISPATCH_SOURCE=plan-contract', 'DISPATCH_UNMODIFIED=true', 'DISPATCH_STRING=' + disp,
      'REVIEW_INPUT_END', 'VERDICT: GO', 'LEDGER_SCAN=0',
    ].join('\n');
    return verifyFinalReview({ planText: plan, reportText: report, evidenceText: EVIDENCE });
  };
  for (const badDisp of [
    baseDisp.replace('SCOPE_DIRS=checks', 'SCOPE_DIRS=mcp'),
    baseDisp.replace('EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md', 'EVIDENCE_LOG=.kilo/plans/test-evidence/other.md'),
    baseDisp.replace('REPORT_PATH=' + R2P6, 'REPORT_PATH=.kilo/plans/pr-review/other.md'),
  ]) {
    const r = mk(badDisp);
    assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
    assert.ok((r.reasons || []).some((s) => s.startsWith('DISPATCH_FIELD_CONFLICT:')), JSON.stringify(r.reasons));
  }
  assert.equal(mk(baseDisp).status, 'FINAL_OK', JSON.stringify(mk(baseDisp).reasons));
});
check('final-contract-duplicate-dispatch-key-different-value-rejected', () => {
  const baseDisp = 'MODE=single; BASE_REF=; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=.kilo/plans/pr-review/frc-pr-review.md';
  const dupDisp = baseDisp + '; SCOPE_DIRS=mcp';
  const plan = makePlan().replace('DISPATCH_STRING=' + baseDisp, 'DISPATCH_STRING=' + dupDisp);
  const rep = makeReport(plan).replace('DISPATCH_STRING=' + baseDisp, 'DISPATCH_STRING=' + dupDisp);
  const r = verifyFinalReview({ planText: plan, reportText: rep, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
  assert.ok((r.reasons || []).some((s) => s.startsWith('DISPATCH_DUPLICATE:')), JSON.stringify(r.reasons));
});

// 未闭合围栏闸——报告含未闭合围栏一律 FINAL_UNVERIFIED（围栏后一切不再被采信）；
//   正确闭合围栏内示例仍不参裁（既有语义零变化）。
check('final-contract-unclosed-fence-unverified', () => {
  const F = String.fromCharCode(96).repeat(3);
  const repU = REPORT + '\n' + F + '\nVERDICT: NO-GO\n';
  const r = verifyFinalReview({ planText: PLAN, reportText: repU, evidenceText: EVIDENCE });
  assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
  assert.ok((r.reasons || []).some((x) => String(x).startsWith('REPORT_UNCLOSED_FENCE')), JSON.stringify(r.reasons));
  const repC = REPORT + '\n' + F + '\nVERDICT: NO-GO\n' + F + '\n';
  const rc2 = verifyFinalReview({ planText: PLAN, reportText: repC, evidenceText: EVIDENCE });
  assert.equal(rc2.status, 'FINAL_OK', JSON.stringify(rc2.reasons));
});

// HEAD 冻结启用时 r2Bound 要求 R2 派发串含非空 FROZEN_HEAD token 并核回显一致——
//   不得仅凭派发串逐字匹配跳过 HEAD 检查；未启用冻结的旧契约保留兼容路径。
check('final-contract-r2-frozen-head-required', () => {
  const R2P3 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const R2D3 = 'MODE=cumulative; BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P3;
  const mkR2Frozen = (dispatchStr) => makePlan([
    'R2_REPORT_PATH=' + R2P3,
    'R2_DISPATCH_STRING=' + dispatchStr,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
    'FROZEN_HEAD=frozen123',
  ]);
  const r2fReport = (planText, dispatchStr, frozenEcho) => [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=cumulative',
    'BASE_REF=0000000000000000000000000000000000000000',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planText),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + R2P3,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + dispatchStr,
    ...(frozenEcho ? ['FROZEN_HEAD=' + frozenEcho] : []),
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  // ① 派发串无 FROZEN_HEAD token → R2_FROZEN_HEAD_MISSING（修复前：r2Bound 跳过冻结校验 → FINAL_OK）。
  const p1 = mkR2Frozen(R2D3);
  const r1 = verifyFinalReview({ planText: p1, reportText: r2fReport(p1, R2D3, 'frozen123'), evidenceText: EVIDENCE });
  assert.ok((r1.reasons || []).includes('R2_FROZEN_HEAD_MISSING'), JSON.stringify(r1.reasons));
  // ② 派发串 FROZEN_HEAD token 与契约独立键异值 → R2_FROZEN_HEAD_CONFLICT。
  const R2D3bad = R2D3 + '; FROZEN_HEAD=deadbeef';
  const p2 = mkR2Frozen(R2D3bad);
  const r2 = verifyFinalReview({ planText: p2, reportText: r2fReport(p2, R2D3bad, 'frozen123'), evidenceText: EVIDENCE });
  assert.ok((r2.reasons || []).includes('R2_FROZEN_HEAD_CONFLICT'), JSON.stringify(r2.reasons));
  // ③ token 在场同值＋回显一致 → FINAL_OK（正对照）。
  const R2D3ok = R2D3 + '; FROZEN_HEAD=frozen123';
  const p3 = mkR2Frozen(R2D3ok);
  const r3 = verifyFinalReview({ planText: p3, reportText: r2fReport(p3, R2D3ok, 'frozen123'), evidenceText: EVIDENCE });
  assert.equal(r3.status, 'FINAL_OK', JSON.stringify(r3.reasons));
  // ④ 未启用冻结（FROZEN_HEAD 键缺席）的 r2Bound → 零新违规（既有兼容面）。
  const planR2n = makePlan([
    'R2_REPORT_PATH=' + R2P3,
    'R2_DISPATCH_STRING=' + R2D3,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r4 = verifyFinalReview({ planText: planR2n, reportText: r2fReport(planR2n, R2D3, null), evidenceText: EVIDENCE });
  assert.equal(r4.status, 'FINAL_OK', JSON.stringify(r4.reasons));
  // ⑤ 空值契约键变体：契约 FROZEN_HEAD 空＋token 在场 → FROZEN_HEAD_EMPTY（空冻结锚禁 vacuous match，与 r1 面同语义）。
  const R2D3e = R2D3 + '; FROZEN_HEAD=frozen123';
  const planR2e = makePlan([
    'R2_REPORT_PATH=' + R2P3,
    'R2_DISPATCH_STRING=' + R2D3e,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
    'FROZEN_HEAD=',
  ]);
  const r5 = verifyFinalReview({ planText: planR2e, reportText: r2fReport(planR2e, R2D3e, 'frozen123'), evidenceText: EVIDENCE });
  assert.ok((r5.reasons || []).includes('FROZEN_HEAD_EMPTY'), JSON.stringify(r5.reasons));
  // ⑥ 回显缺失变体：token 在场同值而报告回显缺失 → FROZEN_HEAD_MISSING（r2 面回显校验）。
  const planR2m = makePlan([
    'R2_REPORT_PATH=' + R2P3,
    'R2_DISPATCH_STRING=' + R2D3e,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
    'FROZEN_HEAD=frozen123',
  ]);
  const r6 = verifyFinalReview({ planText: planR2m, reportText: r2fReport(planR2m, R2D3e, null), evidenceText: EVIDENCE });
  assert.ok((r6.reasons || []).includes('FROZEN_HEAD_MISSING'), JSON.stringify(r6.reasons));
});

// R2 派发串 BASE_REF 与冻结 R2_BASE_REF 对账——cumulative 缺 token／重复 token／
//   异值全拒；两基线一致的正常 R2 路径保留（既有 r2-mode-capable 夹具承载正对照）。
check('final-contract-r2-base-ref-reconciled', () => {
  const R2P4 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const base = 'MODE=cumulative; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P4;
  const mkR2b = (dispatchStr) => makePlan([
    'R2_REPORT_PATH=' + R2P4,
    'R2_DISPATCH_STRING=' + dispatchStr,
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r2bReport = (planText, dispatchStr) => [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=cumulative',
    'BASE_REF=0000000000000000000000000000000000000000',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(planText),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + R2P4,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + dispatchStr,
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  // ① cumulative＋R2_BASE_REF 已声明＋派发串无 BASE_REF token → R2_BASE_REF_MISSING（修复前：从不解析 → FINAL_OK）。
  const p1 = mkR2b(base);
  const r1 = verifyFinalReview({ planText: p1, reportText: r2bReport(p1, base), evidenceText: EVIDENCE });
  assert.ok((r1.reasons || []).includes('R2_BASE_REF_MISSING'), JSON.stringify(r1.reasons));
  // ② 派发串 BASE_REF 与 R2_BASE_REF 异值 → R2_DISPATCH_FIELD_CONFLICT（MODE 同族）。
  const d2 = base + '; BASE_REF=deadbeef';
  const p2 = mkR2b(d2);
  const r2 = verifyFinalReview({ planText: p2, reportText: r2bReport(p2, d2), evidenceText: EVIDENCE });
  assert.ok((r2.reasons || []).includes('R2_DISPATCH_FIELD_CONFLICT'), JSON.stringify(r2.reasons));
  // ③ 重复 BASE_REF token → R2_BASE_REF_DUPLICATE。
  const d3 = 'MODE=cumulative; BASE_REF=0000000000000000000000000000000000000000; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; BASE_REF=0000000000000000000000000000000000000000; REPORT_PATH=' + R2P4;
  const p3 = mkR2b(d3);
  const r3 = verifyFinalReview({ planText: p3, reportText: r2bReport(p3, d3), evidenceText: EVIDENCE });
  assert.ok((r3.reasons || []).includes('R2_BASE_REF_DUPLICATE'), JSON.stringify(r3.reasons));
});

// R2 冻结串 trim 后为空＝视同缺席（R2_DISPATCH_STRING_EMPTY），不放行双空串在场。
check('final-contract-r2-dispatch-empty-string-rejected', () => {
  const plan = makePlan([
    'R2_REPORT_PATH=' + R2P2,
    'R2_DISPATCH_STRING=',
    'R2_MODE=cumulative',
    'R2_BASE_REF=0000000000000000000000000000000000000000',
  ]);
  const r = verifyFinalReview({ planText: plan, reportText: r2ReportFor(plan), evidenceText: EVIDENCE });
  assert.ok((r.reasons || []).includes('R2_DISPATCH_STRING_EMPTY'), JSON.stringify(r.reasons || r));
});

// —— 围栏外机读声明按行首零缩进识别会漏掉带前导空白的声明——
//   缩进的 `VERDICT: NO-GO` 曾被后续 GO 洗白、缩进的 `REVIEW_SCOPE=LOCAL_PATCH` 曾不触发降级。
//   收集统一 trim 后匹配（与 parseRows 块内规则同宽）；围栏内示例仍由 stripFences 掩蔽。
check('indented-verdict-no-go-vetoes-later-go', () => {
  const bad = REPORT.replace('VERDICT: GO', '  VERDICT: NO-GO\nVERDICT: GO');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'NO_GO_PRESERVED', JSON.stringify(r));
});
check('indented-review-scope-local-downgrades-local-only', () => {
  const bad = REPORT.replace('REVIEW_SCOPE=FULL_PLAN', 'REVIEW_SCOPE=FULL_PLAN\n  REVIEW_SCOPE=LOCAL_PATCH');
  const r = verifyFinalReview({ planText: PLAN, reportText: bad, evidenceText: EVIDENCE });
  assert.equal(r.status, 'LOCAL_ONLY', JSON.stringify(r));
});

// —— 跨行重复 STEP_ID——此前后条经 Map 覆盖前条，失败记录可被
//   后置 done 记录洗白；parseStepExecution 对重复 STEP_ID fail-closed 抛错
//   （→ STEP_EXECUTION_PARSE → FINAL_UNVERIFIED）。
check('step-duplicate-step-id-across-rows-rejected', () => {
  const bad = [
    'STEP_EXECUTION_BEGIN',
    'STEP_ID=step-1 status=failed evidence=note-a:1 test_exit=1',
    'STEP_ID=step-1 status=done evidence=note-a:1 test_exit=0',
    'STEP_ID=step-2 status=done evidence=note-b:2 test_exit=0',
    'STEP_EXECUTION_END',
  ].join('\n');
  let threw = null;
  try { parseStepExecution(bad); } catch (e) { threw = e; }
  assert.ok(threw && /duplicate STEP_ID/.test(String(threw.message)), String(threw && threw.message));
  const r = verifyFinalReview({ planText: PLAN, reportText: REPORT, evidenceText: bad });
  assert.equal(r.status, 'FINAL_UNVERIFIED', JSON.stringify(r));
  assert.ok((r.reasons || []).some((s) => s.startsWith('STEP_EXECUTION_PARSE:') && /duplicate STEP_ID/.test(s)), JSON.stringify(r.reasons));
});

// —— R2_BASE_REF_MISSING 改用生效值判定——r1=cumulative＋冻结基线、
//   R2_MODE/R2_BASE_REF 两字段均缺席（无显式覆盖）时生效基线继承首轮非空值，R2 派发串
//   缺 BASE_REF token 必须判 MISSING（旧判据仅看 R2 显式覆盖 → 漏检）；
//   single＋空运行的兼容形态（r2-dialect-variant/逐字回显空基线）不受影响。
check('final-contract-r2-inherited-cumulative-base-missing-rejected', () => {
  const R2P5 = '.kilo/plans/pr-review/frc-r2-pr-review.md';
  const DISP = 'MODE=cumulative; SCOPE_DIRS=checks; EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md; REPORT_PATH=' + R2P5;
  const plan = makePlan([
    'R2_REPORT_PATH=' + R2P5,
    'R2_DISPATCH_STRING=' + DISP,
  ]).replace('MODE=single\n', 'MODE=cumulative\n').replace('BASE_REF=\n', 'BASE_REF=1111111111111111111111111111111111111111\n');
  const report = [
    'REPORT_ROLE=final',
    'REVIEW_SCOPE=FULL_PLAN',
    'REVIEW_INPUT_BEGIN',
    'MODE=cumulative',
    'BASE_REF=1111111111111111111111111111111111111111',
    'SCOPE_DIRS=checks',
    'PLAN_SHA256=' + sha256(plan),
    'EVIDENCE_LOG=.kilo/plans/test-evidence/frc.md',
    'REPORT_PATH=' + R2P5,
    'DISPATCH_SOURCE=plan-contract',
    'DISPATCH_UNMODIFIED=true',
    'DISPATCH_STRING=' + DISP,
    'REVIEW_INPUT_END',
    'VERDICT: GO',
    'LEDGER_SCAN=0',
  ].join('\n');
  const r = verifyFinalReview({ planText: plan, reportText: report, evidenceText: EVIDENCE });
  assert.notEqual(r.status, 'FINAL_OK', JSON.stringify(r));
  assert.ok((r.reasons || []).includes('R2_BASE_REF_MISSING'), JSON.stringify(r.reasons));
});

console.log(failures === 0 ? 'FINAL-REVIEW-CONTRACT SELFTEST ALL OK' : 'FINAL-REVIEW-CONTRACT SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
