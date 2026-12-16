import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { scanFences } from './invariants.mjs';
import { verifyReplacementFidelity, readFinalStepIds } from './replacement-contract.mjs';
import { hasCodeChanges } from './plan-files.mjs';

const FINAL_BEGIN = 'FINAL_REVIEW_CONTRACT_BEGIN';
const FINAL_END = 'FINAL_REVIEW_CONTRACT_END';
const REVIEW_BEGIN = 'REVIEW_INPUT_BEGIN';
const REVIEW_END = 'REVIEW_INPUT_END';
const STEP_BEGIN = 'STEP_EXECUTION_BEGIN';
const STEP_END = 'STEP_EXECUTION_END';
const LOCAL_KEYWORDS = ['只审', '重点审', '本次修复', '本次改动', '忽略', '不用管', '复跑指定命令'];
// 显式派发口径声明的行前缀。只按行首识别，避免 PR 报告必备节中的普通文本（如
// “契约清单：先枚举本次改动…”）被误判为额外审查口径；围栏内文本先行剔除。
const SCOPE_DECL_RE = /^(?:[-*+]\s*|\d+\.\s*)?(?:\*\*)?(?:审查口径|派发口径|审查范围|额外口径|附加口径|审查限定)(?:\*\*)?\s*[:：]/;

// 与 checks/invariants.mjs 共用 CommonMark 围栏状态机：围栏按字符与长度配对，
// 闭合标记后仅空白才关闭，反引号 info-string 含反引号不构成围栏。
function stripFences(text) {
  const source = String(text || '');
  const lines = source.split(/\r?\n/);
  const { pairs, unclosed } = scanFences(source);
  const fenced = new Array(lines.length).fill(false);
  for (const pair of pairs) {
    const start = Math.max(0, pair.openLine - 1);
    const end = Math.min(lines.length - 1, pair.closeLine - 1);
    for (let i = start; i <= end; i += 1) fenced[i] = true;
  }
  for (const openLine of unclosed) {
    for (let i = Math.max(0, openLine - 1); i < lines.length; i += 1) fenced[i] = true;
  }
  return lines.map((line, i) => (fenced[i] ? '' : line)).join('\n');
}

function collectBlock(text, begin, end, duplicateMessage) {
  const lines = stripFences(text).split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === begin) starts.push(i);
  }
  if (starts.length === 0) throw new Error(begin + ' block missing');
  if (starts.length > 1) throw new Error(duplicateMessage);
  const start = starts[0];
  const endIndex = lines.findIndex((line, i) => i > start && line.trim() === end);
  if (endIndex < 0) throw new Error(end + ' block missing');
  const rows = lines.slice(start + 1, endIndex);
  return rows;
}

function fenceOutsideValues(text, pattern) {
  const lines = stripFences(text).split(/\r?\n/);
  const values = [];
  for (const line of lines) {
    // 匹配前统一 trim——围栏外机读声明（VERDICT/REVIEW_SCOPE/REPORT_ROLE/LEDGER_SCAN/
    //   REPLACEMENT_* 等）与 parseRows 的块内解析同宽接受前导空白；此前只认行首零缩进，
    //   带缩进的 `VERDICT: NO-GO` 被后续 GO 洗白、缩进的 `REVIEW_SCOPE=LOCAL_PATCH` 不触发降级。
    //   围栏内示例仍由 stripFences 掩蔽，语义不变。
    const m = line.trim().match(pattern);
    if (m) values.push(m[1]);
  }
  return values;
}

function lastFenceOutsideValue(text, pattern) {
  const values = fenceOutsideValues(text, pattern);
  return values.length > 0 ? values[values.length - 1] : null;
}

function parseRows(rows) {
  const obj = {};
  for (const raw of rows) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    const key = m[1];
    const value = m[2];
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (key !== 'STEP_ID') throw new Error('duplicate field: ' + key);
      if (!Array.isArray(obj[key])) obj[key] = [obj[key]];
      obj[key].push(value);
    } else {
      obj[key] = value;
    }
  }
  return obj;
}

export function parseFinalContract(text) {
  const rows = collectBlock(text, FINAL_BEGIN, FINAL_END, 'duplicate FINAL_REVIEW_CONTRACT block');
  const obj = parseRows(rows);
  for (const key of ['REPORT_ROLE', 'REVIEW_SCOPE', 'DISPATCH_SOURCE', 'DISPATCH_UNMODIFIED']) {
    if (obj[key] === undefined) throw new Error('FINAL_REVIEW_CONTRACT field missing: ' + key);
  }
  return obj;
}

export function parseReviewInput(text) {
  let rows;
  try {
    rows = collectBlock(text, REVIEW_BEGIN, REVIEW_END, 'duplicate REVIEW_INPUT block');
  } catch (e) {
    if (/^REVIEW_INPUT_BEGIN block missing$/.test(e.message)) throw new Error('REVIEW_INPUT block missing', { cause: e });
    throw e;
  }
  return parseRows(rows);
}

export function parseStepExecution(text) {
  const lines = stripFences(text).split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === STEP_BEGIN) starts.push(i);
  }
  if (starts.length === 0) return { steps: [] };
  if (starts.length > 1) throw new Error('duplicate STEP_EXECUTION block');
  const endIndex = lines.findIndex((line, i) => i > starts[0] && line.trim() === STEP_END);
  if (endIndex < 0) throw new Error('STEP_EXECUTION_END block missing');
  const steps = [];
  // 跨行重复 STEP_ID fail-closed——此前同 ID 多行经消费侧 Map 逐条覆盖，
  //   失败记录（status=failed/test_exit≠0）可被后置 done 记录洗白成 FINAL_OK。
  //   解析期即抛 duplicate STEP_ID（→ STEP_EXECUTION_PARSE → FINAL_UNVERIFIED），
  //   重试历史若需保留应引入显式尝试标识，不得依赖记录顺序覆盖。
  const seenStepIds = new Set();
  for (const raw of lines.slice(starts[0] + 1, endIndex)) {
    const line = raw.trim();
    if (!line.startsWith('STEP_ID=')) continue;
    // evidence 支持整值引号（evidence="…" 或 evidence='…'，值可含空白；引号内
    //   status=/test_exit= 文本永不参与字段扫描——引号段先提取再以等长空格掩码）；
    //   未引号 evidence 仍为单 token，其后行内出现非字段内容（＝含空白续写）即判歧义
    //   fail-closed 抛出，不再静默截断。其余字段仍按空白分隔 token；同行重复键即歧义
    //   （抛出），未知键不参与字段提取（evidence 后续写面除外）。
    const fields = new Map();
    let work = line;
    const qm = /(^|\s)evidence=(["'])/.exec(work);
    if (qm) {
      const keyStart = qm.index + qm[1].length;   // evidence= token 起点（整段含键掩码，杜绝残留 `evidence=` token 撞重复键闸）
      const qPos = qm.index + qm[0].length - 1;   // 引号字符位
      const q = work[qPos];
      const close = work.indexOf(q, qPos + 1);
      if (close < 0) throw new Error('STEP evidence quote unterminated');
      fields.set('evidence', work.slice(qPos + 1, close));
      // 掩码段＝[keyStart, close]（含键与闭引号），闭引号后的行尾（如 ` test_exit=0`）必须原样保留
      work = work.slice(0, keyStart) + ' '.repeat(close + 1 - keyStart) + work.slice(close + 1);
    }
    const tokens = work.split(/\s+/);
    let sawUnquotedEvidence = false;
    for (const token of tokens) {
      if (token === '') continue;
      const eq = token.indexOf('=');
      const key = eq > 0 ? token.slice(0, eq) : null;
      const isField = key === 'STEP_ID' || key === 'status' || key === 'evidence' || key === 'test_exit';
      if (sawUnquotedEvidence && !isField) throw new Error('STEP evidence ambiguous: unquoted evidence value contains spaces (quote the whole value)');
      if (!isField) continue;
      if (fields.has(key)) throw new Error('duplicate STEP field: ' + key);
      if (key === 'evidence') sawUnquotedEvidence = true;
      fields.set(key, token.slice(eq + 1));
    }
    const id = fields.get('STEP_ID') || '';
    if (seenStepIds.has(id)) throw new Error('duplicate STEP_ID: ' + id);
    seenStepIds.add(id);
    steps.push({
      id,
      status: fields.get('status') || '',
      evidence: fields.get('evidence') || '',
      testExit: fields.get('test_exit') || '',
    });
  }
  return { steps };
}

function asArray(v) {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

// r2 轮次识别方言（与 checks/execution-trace.mjs DERIVE_ROUND_RE 同源口径）：文件名先剥伴生
//   后缀链（DERIVE_SUFFIX_RE 同集合），再从尾部提取末次轮次变体段 -r2-/-r2b-/-p2- 等
//   （(?:-[rp]\d[a-z]?) 方言，变体折入同一次序数）；末次轮次序数===2 判 r2 形态。
//   仅用于「是否第二轮报告」的形态识别；reportPathValue 与冻结 R2_REPORT_PATH 的逐字
//   精确匹配（r2Bound）不变——方言折入不放宽绑定对账。
const R2_DERIVE_SUFFIX_RE = /(?:\.lease|(?:-|\.)shadow-draft|(?:-|\.)shadow-plan|-pr-review|-test-evidence)$/;
const R2_ROUND_TAIL_RE = /-([rp])(\d)[a-z]?$/;
function isR2FormPath(reportPath) {
  let stem = String(reportPath).split('/').pop().replace(/\.md$/i, '');
  let prev = null;
  while (prev !== stem) { prev = stem; stem = stem.replace(R2_DERIVE_SUFFIX_RE, ''); }
  const m = stem.match(R2_ROUND_TAIL_RE);
  return m !== null && m[2] === '2';
}

function hasLocalKeyword(text, includeDispatchString = true) {
  const clean = stripFences(text);
  const lines = clean.split(/\r?\n/).filter((line) => includeDispatchString || !line.trim().startsWith('DISPATCH_STRING='));
  const scoped = lines.join('\n');
  return LOCAL_KEYWORDS.some((k) => scoped.includes(k));
}

function hasDispatchScopeTamper(input) {
  return ['DISPATCH_STRING', 'DISPATCH_SOURCE'].some((key) => {
    const value = input[key];
    return typeof value === 'string' && hasLocalKeyword(value, true);
  });
}

// 人类裁决：按行识别显式派发口径声明（如 `审查口径：只审本次修复`），
// 同时允许 PR 报告必备节中的普通文本包含相同关键词。
// REVIEW_INPUT 块内外的声明同检：块内裸声明同样触发 LOCAL_ONLY 降级，
// 不被当作合规报告；围栏剥离与散文豁免语义不变（行首键集＋围栏内已剔除）。
function hasExplicitScopeDeclaration(text) {
  const clean = stripFences(text);
  const lines = clean.split(/\r?\n/);
  return lines.some((raw) => {
    const line = raw.trim();
    return SCOPE_DECL_RE.test(line) && LOCAL_KEYWORDS.some((k) => line.includes(k));
  });
}

// 派发串不再仅逐字回显——按 ';' 拆 KEY=VALUE，重复键异值 fail-closed，
//   SCOPE_DIRS/EVIDENCE_LOG/REPORT_PATH 与各自生效字段逐项对账。
// 返回 { values, duplicates }；未知键原样保留（MODE/BASE_REF/FROZEN_HEAD 由既有闸承载）。
// 值域前提：三键（SCOPE_DIRS/EVIDENCE_LOG/REPORT_PATH）的值域为仓内相对路径，禁含分号——
//   分号是派发串的分隔符，值内出现分号会被误拆成伪 KEY=VALUE token，破坏对账基准。
function parseDispatchString(raw) {
  const values = new Map();
  const duplicates = [];
  for (const token of String(raw || '').split(';')) {
    const i = token.indexOf('=');
    if (i <= 0) continue;
    const key = token.slice(0, i).trim();
    const value = token.slice(i + 1).trim();
    if (!values.has(key)) values.set(key, value);
    else if (values.get(key) !== value) duplicates.push(key);
  }
  return { values, duplicates };
}

function reconcileDispatchFields(reasons, label, raw, expected, r2Bound = false) {
  const { values, duplicates } = parseDispatchString(raw);
  for (const key of new Set(duplicates)) reasons.push('DISPATCH_DUPLICATE:' + label + ':' + key);
  for (const key of ['SCOPE_DIRS', 'EVIDENCE_LOG', 'REPORT_PATH']) {
    if (!values.has(key)) continue;
    let want = expected[key];
    if (r2Bound && key === 'REPORT_PATH' && expected.R2_REPORT_PATH !== undefined) want = expected.R2_REPORT_PATH;
    if (want !== undefined && values.get(key) !== String(want)) {
      reasons.push('DISPATCH_FIELD_CONFLICT:' + label + ':' + key);
    }
  }
}

export function verifyFinalReview({ planText, reportText, evidenceText, paths = null, workspace = null } = {}) {
  const reasons = [];
  // 1316：未闭合围栏闸——未闭合围栏掩蔽其后一切行（VERDICT/LEDGER_SCAN/角色声明全部不可见），
  //   「GO 后接未闭合围栏」形态可达 FINAL_OK；报告存在未闭合围栏即返回 FINAL_UNVERIFIED，
  //   不再采信任何围栏后判定。正确闭合围栏的示例语义不变（scanFences 同类标记＋长度足够配对）。
  // 计划契约块之后的未闭合围栏同样能掩蔽其后一切行（含 Files/REPL 清单），
  //   stripFences 会吞掉其后文本而仍判 FINAL_OK——parseFinalContract 前独立闸拒绝。
  const unclosedPlan = scanFences(String(planText || '')).unclosed;
  if (unclosedPlan.length > 0) {
    return { status: 'FINAL_UNVERIFIED', reasons: ['PLAN_UNCLOSED_FENCE:' + unclosedPlan.length] };
  }
  const unclosedReport = scanFences(String(reportText || '')).unclosed;
  if (unclosedReport.length > 0) {
    return { status: 'FINAL_UNVERIFIED', reasons: ['REPORT_UNCLOSED_FENCE:' + unclosedReport.length] };
  }
  let contract;
  let input;
  let steps;
  try {
    contract = parseFinalContract(planText);
  } catch (e) {
    return { status: 'FINAL_UNVERIFIED', reasons: ['CONTRACT_PARSE:' + e.message] };
  }
  try {
    input = parseReviewInput(reportText);
  } catch (e) {
    return { status: 'FINAL_UNVERIFIED', reasons: ['REVIEW_INPUT_PARSE:' + e.message] };
  }
  try {
    steps = parseStepExecution(evidenceText);
  } catch (e) {
    return { status: 'FINAL_UNVERIFIED', reasons: ['STEP_EXECUTION_PARSE:' + e.message] };
  }

  // 角色/范围声明全量收集（围栏外、去重、保留首条声明序）：任一局部声明保持否决
  //   作用（不论位置先后）；相互冲突的声明被拒绝（不再末条覆盖），仅一致单值
  //   声明集继续终验对账。
  const roleValues = [...new Set(fenceOutsideValues(reportText, /^REPORT_ROLE=(\S+)\s*$/))];
  const scopeValues = [...new Set(fenceOutsideValues(reportText, /^REVIEW_SCOPE=(\S+)\s*$/))];
  const reportRole = roleValues[0] || '';
  const reviewScope = scopeValues[0] || '';
  const scopeTamper = hasDispatchScopeTamper(input);
  const explicitScope = hasExplicitScopeDeclaration(reportText);
  if (roleValues.includes('local') || scopeValues.includes('LOCAL_PATCH') || scopeTamper || explicitScope) {
    if (scopeTamper || explicitScope) reasons.push('LOCAL_KEYWORD');
    return { status: 'LOCAL_ONLY', reasons };
  }
  if (roleValues.length > 1) reasons.push('REPORT_ROLE_CONFLICT');
  if (scopeValues.length > 1) reasons.push('REVIEW_SCOPE_CONFLICT');

  if (paths && paths.strict) {
    const root = path.resolve(paths.root || process.cwd());
    if (paths.reportPath && path.resolve(paths.reportPath) !== path.resolve(root, String(input.REPORT_PATH || ''))) {
      reasons.push('REPORT_PATH_MISMATCH');
    }
    if (paths.evidencePath && path.resolve(paths.evidencePath) !== path.resolve(root, String(input.EVIDENCE_LOG || ''))) {
      reasons.push('EVIDENCE_PATH_MISMATCH');
    }
  }

  const fields = ['MODE', 'BASE_REF', 'SCOPE_DIRS', 'EVIDENCE_LOG', 'REPORT_PATH', 'DISPATCH_SOURCE', 'DISPATCH_UNMODIFIED', 'DISPATCH_STRING'];
  // r2 轮容纳：报告 REPORT_PATH 为 r2 形态且与契约 R2_REPORT_PATH 一致 → 该报告为第二轮派发产物，
  //   REPORT_PATH/DISPATCH_STRING 两字段改与 R2_REPORT_PATH/R2_DISPATCH_STRING 对账（r1 字段的
  //   必然失配不参与裁决）；R2 字段缺席而报告为 r2 形态 → 无豁免通道，维持既有失配判定
  //   （FINAL_UNVERIFIED，不放宽）。
  const reportPathValue = String(input.REPORT_PATH || '').replace(/\\/g, '/');
  const r2Form = isR2FormPath(reportPathValue);
  const r2Bound = contract.R2_REPORT_PATH !== undefined && r2Form
    && reportPathValue === String(contract.R2_REPORT_PATH).replace(/\\/g, '/');
  // r1 串与 contract 三键对账；r2Bound 串与 R2_REPORT_PATH（在场优先）及其余契约键对账。
  reconcileDispatchFields(reasons, r2Bound ? 'R2' : 'R1',
    r2Bound ? contract.R2_DISPATCH_STRING : contract.DISPATCH_STRING,
    { SCOPE_DIRS: contract.SCOPE_DIRS, EVIDENCE_LOG: contract.EVIDENCE_LOG, REPORT_PATH: contract.REPORT_PATH, R2_REPORT_PATH: contract.R2_REPORT_PATH },
    r2Bound);
  if (r2Bound) {
    if (contract.R2_DISPATCH_STRING === undefined) reasons.push('R2_DISPATCH_STRING_MISSING');
    else if (String(contract.R2_DISPATCH_STRING).trim() === '') reasons.push('R2_DISPATCH_STRING_EMPTY');
    else if (String(input.DISPATCH_STRING || '') !== String(contract.R2_DISPATCH_STRING)) reasons.push('R2_DISPATCH_STRING_MISMATCH');
    // R2 系完整性与方向闸——「trim 非空」在场判据（空串声明视同缺席，封堵双空串在场时
    //   INCOMPLETE 不触、方向闸不触、空值对账全等放行的零闸形态）；方向与模式值大小写不敏感，
    //   白名单（single/cumulative）外取值与声明而空串一律 INVALID；R2_MODE 在场而冻结串内
    //   无 MODE token 判 CONFLICT（声明模式与冻结串暗示不同＝组合自相矛盾，不得经容纳通道制造一致）。
    //   双向封合：先解析第二轮生效模式与基线——无非空覆盖值时继承首轮值；R2_DISPATCH_STRING
    //   含 MODE/BASE_REF token 时与生效值比对（无覆盖 token 与继承值分叉同样判 CONFLICT，
    //   不再只封「显式覆盖单方向」）；生效基线为空且无覆盖时，逐字回显 single/空基线的
    //   派发串（BASE_REF= 空 token）照常通过。
    const r2ModeVal = contract.R2_MODE === undefined ? undefined : String(contract.R2_MODE).trim();
    const r2BaseVal = contract.R2_BASE_REF === undefined ? undefined : String(contract.R2_BASE_REF).trim();
    const hasMode = r2ModeVal !== undefined && r2ModeVal !== '';
    const hasBase = r2BaseVal !== undefined && r2BaseVal !== '';
    if (hasMode !== hasBase) reasons.push('R2_MODE_BASE_REF_INCOMPLETE');
    if (contract.R2_MODE !== undefined && r2ModeVal === '') reasons.push('R2_MODE_INVALID');
    const r1Mode = String(contract.MODE || '').trim().toLowerCase();
    const r1BaseVal = String(contract.BASE_REF || '').trim();
    const r2ModeNorm = hasMode ? r2ModeVal.toLowerCase() : '';
    if (hasMode && r2ModeNorm !== 'single' && r2ModeNorm !== 'cumulative') reasons.push('R2_MODE_INVALID');
    if (r1Mode === 'cumulative' && r2ModeNorm === 'single') reasons.push('R2_MODE_INVALID');
    if (r2ModeNorm === 'cumulative' && !hasBase) reasons.push('R2_BASE_REF_EMPTY');
    const effModeNorm = hasMode ? r2ModeNorm : r1Mode;
    const effBaseVal = hasBase ? r2BaseVal : r1BaseVal;
    const r2DispMode = String(contract.R2_DISPATCH_STRING || '').match(/(?:^|;\s*)MODE=([^;]*)/);
    if (r2DispMode) {
      if (r2DispMode[1].trim().toLowerCase() !== effModeNorm) reasons.push('R2_DISPATCH_FIELD_CONFLICT');
    } else if (hasMode) {
      reasons.push('R2_DISPATCH_FIELD_CONFLICT');
    }
    // R2 派发串 BASE_REF 解析并与冻结 R2_BASE_REF 对账——此前仅解析 MODE token，
    //   BASE_REF 从不比对，派发串可冻结与契约不一致的基线。重复 token 一律判
    //   R2_BASE_REF_DUPLICATE；cumulative 已声明基线而串缺 token 判 R2_BASE_REF_MISSING；
    //   单 token 且与生效基线（显式覆盖优先，否则继承首轮 BASE_REF）trim 后异值判
    //   R2_DISPATCH_FIELD_CONFLICT（MODE 同族）。无覆盖且生效基线为空时，空 token
    //   （逐字回显 single/空基线派发串）照常通过，异值 token（无覆盖分叉）判冲突。
    const r2DispRaw = String(contract.R2_DISPATCH_STRING || '');
    const r2BaseTokens = [...r2DispRaw.matchAll(/(?:^|;\s*)BASE_REF=([^;]*)/g)];
    if (r2BaseTokens.length > 1) reasons.push('R2_BASE_REF_DUPLICATE');
    else if (r2BaseTokens.length === 1 && r2BaseTokens[0][1].trim() !== effBaseVal) reasons.push('R2_DISPATCH_FIELD_CONFLICT');
    // MISSING 判定改用生效值——此前仅看 R2 显式覆盖（hasBase），r1=cumulative＋冻结基线而
    //   R2_MODE/R2_BASE_REF 两字段均缺席时生效基线继承首轮非空值，漏检 R2 派发串缺 BASE_REF token。
    //   生效模式/基线（覆盖优先、否则继承首轮）为 cumulative 且基线非空即要求 token 在场；
    //   single＋空基线的兼容形态（逐字回显空基线派发串）不受影响。
    if (effModeNorm === 'cumulative' && effBaseVal !== '' && r2BaseTokens.length === 0) reasons.push('R2_BASE_REF_MISSING');
    // HEAD 冻结启用时 r2Bound 要求 R2_DISPATCH_STRING 含非空 FROZEN_HEAD token 并核
    //   回显一致——不得仅凭派发串逐字匹配跳过 HEAD 检查。未启用冻结（FROZEN_HEAD 键缺席）
    //   的旧契约保留兼容路径（零破坏）。
    if (contract.FROZEN_HEAD !== undefined) {
      const frozenR2 = String(contract.FROZEN_HEAD).trim();
      const dispTok = String(contract.R2_DISPATCH_STRING || '').match(/(?:^|;\s*)FROZEN_HEAD=([^;]*)/);
      if (!dispTok || dispTok[1].trim() === '') reasons.push('R2_FROZEN_HEAD_MISSING');
      else if (frozenR2 === '') reasons.push('FROZEN_HEAD_EMPTY');
      else if (dispTok[1].trim() !== frozenR2) reasons.push('R2_FROZEN_HEAD_CONFLICT');
      else {
        const echoedR2 = input.FROZEN_HEAD === undefined ? '' : String(input.FROZEN_HEAD).trim();
        if (echoedR2 === '') reasons.push('FROZEN_HEAD_MISSING');
        else if (echoedR2 !== frozenR2) reasons.push('FROZEN_HEAD_MISMATCH');
      }
    }
  }
  // FROZEN_HEAD 条件校验——契约携带才进入（旧契约零破坏）；MISSING（不回显）与
  //   MISMATCH（回显失配）区分拒收；契约空值判 EMPTY（空冻结锚＝无法定位被审提交，禁 vacuous match）；
  //   r2Bound 时本块不重复校验（r2 面由 r2Bound 块内 R2_FROZEN_HEAD 族闸承载——
  //   不得仅凭派发串逐字匹配跳过 HEAD 检查）。
  if (!r2Bound && contract.FROZEN_HEAD !== undefined) {
    const frozenVal = String(contract.FROZEN_HEAD).trim();
    if (frozenVal === '') reasons.push('FROZEN_HEAD_EMPTY');
    else {
      const echoed = input.FROZEN_HEAD === undefined ? '' : String(input.FROZEN_HEAD).trim();
      if (echoed === '') reasons.push('FROZEN_HEAD_MISSING');
      else if (echoed !== frozenVal) reasons.push('FROZEN_HEAD_MISMATCH');
      // 人类裁决补对称机检：契约独立键 FROZEN_HEAD 与派发串 DISPATCH_STRING 内 FROZEN_HEAD token
      //   同值同源机检——两处均写且分叉（违 0b「同值同源」）时即便报告各自逐字回显仍拒收（对齐 MODE 同族
      //   R2_DISPATCH_FIELD_CONFLICT）；仅当串内含该 token 时判、缺 token 不强制（不波及单写夹具）。
      const dispFrozen = String(contract.DISPATCH_STRING || '').match(/(?:^|;\s*)FROZEN_HEAD=([^;]*)/);
      if (dispFrozen && dispFrozen[1].trim() !== frozenVal) reasons.push('FROZEN_HEAD_DISPATCH_CONFLICT');
    }
  }
  // PLAN_SHA256 真哈希绑定：报告回显本实例对计划文件实算的 SHA-256，校验器对 planText 独立重算比对。
  // 契约块不承载自身哈希（自引用悖论）；缺失与失配可区分，占位串不再冒充真哈希。
  const echoedPlanHash = input.PLAN_SHA256;
  const actualPlanHash = createHash('sha256').update(String(planText), 'utf8').digest('hex');
  if (echoedPlanHash === undefined || echoedPlanHash === null || echoedPlanHash === '') reasons.push('PLAN_SHA256_MISSING');
  else if (String(echoedPlanHash) !== actualPlanHash) reasons.push('PLAN_SHA256_MISMATCH');
  for (const field of fields) {
    if (r2Bound && (field === 'REPORT_PATH' || field === 'DISPATCH_STRING')) continue;
    // r2 绑定态且契约携对应 R2 值时，MODE/BASE_REF 两字段改与 R2 值对账
    //   （r1=single 且修复轮产生新提交后 r2 依三值规则切 cumulative，r1 冻结值必然失配、
    //   不得参与裁决；R2 值缺席时逐字维持既有 r1 对账——兼容通道）。
    let planValue = contract[field];
    if (r2Bound && field === 'MODE' && contract.R2_MODE !== undefined) planValue = contract.R2_MODE;
    if (r2Bound && field === 'BASE_REF' && contract.R2_BASE_REF !== undefined) planValue = contract.R2_BASE_REF;
    const reportValue = input[field];
    if (planValue === undefined || reportValue === undefined) {
      reasons.push(field === 'DISPATCH_STRING' ? 'DISPATCH_STRING_MISMATCH' : field + '_MISSING');
      continue;
    }
    if (String(planValue) !== String(reportValue)) {
      reasons.push(field === 'DISPATCH_STRING' ? 'DISPATCH_STRING_MISMATCH' : field + '_MISMATCH');
    }
  }
  if (contract.REPORT_ROLE !== 'final' || contract.REVIEW_SCOPE !== 'FULL_PLAN') reasons.push('CONTRACT_NOT_FINAL');
  if (reportRole !== contract.REPORT_ROLE) reasons.push('REPORT_ROLE_MISMATCH');
  if (reviewScope !== contract.REVIEW_SCOPE) reasons.push('REVIEW_SCOPE_MISMATCH');
  if (input.DISPATCH_UNMODIFIED !== 'true') reasons.push('DISPATCH_MODIFIED');
  if (!r2Bound && contract.DISPATCH_STRING !== undefined && input.DISPATCH_STRING !== contract.DISPATCH_STRING) {
    reasons.push('DISPATCH_STRING_MISMATCH');
  }

  if (contract.STEP_EXECUTION_REQUIRED !== 'true') reasons.push('STEP_EXECUTION_REQUIRED_MISSING');
  const required = asArray(contract.STEP_ID);
  if (required.length === 0) reasons.push('STEP_ID_MISSING');
  const done = new Map(steps.steps.map((s) => [s.id, s]));
  for (const id of required) {
      const row = done.get(id);
      if (!row) {
        reasons.push('MISSING_STEP:' + id);
        continue;
      }
      if (row.status !== 'done') reasons.push('STEP_NOT_DONE:' + id);
      if (!row.evidence) reasons.push('STEP_NO_EVIDENCE:' + id);
      if (row.testExit !== '0') reasons.push('STEP_TEST_NOT_ZERO:' + id);
    }

  // 围栏外全部 VERDICT 行参与判定：任何 NO-GO / ESCALATE_TO_HUMAN 均不得被后续 GO 覆盖；
  // 只有唯一 GO 且无否决/无冲突值才继续。围栏内示例由 stripFences 掩蔽。
  const verdicts = fenceOutsideValues(reportText, /^VERDICT:\s*(GO|NO-GO|ESCALATE_TO_HUMAN)\s*$/);
  const hasNoGo = verdicts.includes('NO-GO');
  const hasEscalate = verdicts.includes('ESCALATE_TO_HUMAN');
  if (hasNoGo || hasEscalate) {
    const vetoReasons = [];
    if (hasNoGo) vetoReasons.push('NO_GO_NOT_UPGRADED');
    if (hasEscalate) vetoReasons.push('ESCALATE_TO_HUMAN');
    return { status: 'NO_GO_PRESERVED', reasons: reasons.concat(vetoReasons) };
  }
  if (verdicts.length === 0) reasons.push('VERDICT_MISSING');
  else if (verdicts.length > 1) reasons.push('VERDICT_AMBIGUOUS');
  else if (verdicts[0] !== 'GO') reasons.push('VERDICT_MISSING');
  // LEDGER_SCAN 契约收紧为恰好一条且值为 0：独立 CLI 面可能重复声明或以早条掩盖非零值，
  //   取末条（last-value）语义会让重复/非零早条不可见。围栏内示例仍由 stripFences 掩蔽。
  // 收集正则不再要求值非空白——`LEDGER_SCAN= 0` 类含内部空白的畸形声明同样进入判重
  //   可见面（畸形与合法混存→AMBIGUOUS，不再被洗白成「唯一合法声明」）；行尾空白容忍
  //   （(.*?)[ \t]*$，与 VERDICT/ATTACKS 机读行同宽），值严格等于 '0'（不 trim，' 0' 判 NOT_ZERO）。
  const ledgerScanValues = fenceOutsideValues(reportText, /^LEDGER_SCAN=(.*?)[ \t]*$/);
  if (ledgerScanValues.length === 0) reasons.push('LEDGER_SCAN_MISSING');
  else if (ledgerScanValues.length > 1) reasons.push('LEDGER_SCAN_AMBIGUOUS');
  else if (ledgerScanValues[0] !== '0') reasons.push('LEDGER_SCAN_NOT_ZERO');

  // 替换块保真度交付门：显式 REPLACEMENT_REQUIRED=true 或计划 Files 表含代码
  // Create/Modify（hasCodeChanges）即激活；无 Files 节的存量计划与合成夹具零变化。
  // 重算绑定：有 workspace（CLI 真实路径恒传 cwd）时重算真实 scan/fidelity 与报告对账，
  // 报告无法以手抄 SCAN=0 洗白被重算判 partial 的计划；无 workspace（单元夹具）退回纯文本校验。
  const codeActive = hasCodeChanges(planText);
  const replRequired = contract.REPLACEMENT_REQUIRED === 'true' || codeActive;
  if (replRequired) {
    const replScan = lastFenceOutsideValue(reportText, /^REPLACEMENT_SCAN=(\S+)\s*$/);
    if (replScan === null) reasons.push('REPLACEMENT_SCAN_MISSING');
    else if (replScan !== '0') reasons.push('REPLACEMENT_SCAN_NOT_ZERO');
    const replPass = lastFenceOutsideValue(reportText, /^REPLACEMENT_PASS=(\S+)\s*$/);
    if (replPass === undefined || replPass === null || replPass === '') reasons.push('REPLACEMENT_PASS_MISSING');
    else if (replPass !== 'done') reasons.push('REPLACEMENT_PASS_NOT_DONE');
    if (typeof workspace === 'string' && workspace.trim().length > 0) {
      const actual = verifyReplacementFidelity({ planText, workspace, requiredSteps: readFinalStepIds(planText) });
      if (replScan !== null && replScan !== String(actual.scan)) reasons.push('REPLACEMENT_SCAN_MISMATCH');
      if (actual.fidelity !== 'REPLACEMENT_FIDELITY=done' && replPass === 'done') reasons.push('REPLACEMENT_ACTUAL_NOT_DONE');
    } else {
      reasons.push('REPLACEMENT_WORKSPACE_MISSING');
    }
  }

  // 夹具保真度与终验门机读字段：代码类计划（Files 表含代码 Create/Modify）激活，与替换门代码分支
  // 同构派生；纯文档计划不要求。done/true 是执行者声称，机器验存在性与值域，不验证据真伪（语义边界与步骤矩阵一致）。
  if (codeActive) {
    const fixtureFid = lastFenceOutsideValue(reportText, /^FIXTURE_FIDELITY=(\S+)\s*$/);
    if (fixtureFid === null || fixtureFid === undefined || fixtureFid === '') reasons.push('FIXTURE_FIDELITY_MISSING');
    else if (fixtureFid !== 'done') reasons.push('FIXTURE_FIDELITY_NOT_DONE');
    const gateZero = lastFenceOutsideValue(reportText, /^FINAL_GATE_ALL_ZERO=(\S+)\s*$/);
    if (gateZero === null || gateZero === undefined || gateZero === '') reasons.push('FINAL_GATE_ALL_ZERO_MISSING');
    else if (gateZero !== 'true') reasons.push('FINAL_GATE_ALL_ZERO_NOT_TRUE');
  }

  if (reasons.length > 0) return { status: 'FINAL_UNVERIFIED', reasons };
  return { status: 'FINAL_OK', reasons: [] };
}

function readArg(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0 || i + 1 >= argv.length) return null;
  return argv[i + 1];
}

// 经 junction/symlink 调用时 argv[1] 保留链接路径，import.meta.url 已解析为真实路径；
//   两侧均经 realpathSync 归一（失败回退 path.resolve），与 execution-trace 同 Pattern。
const isMainPath = (p) => { try { return fs.realpathSync(String(p)); } catch { return path.resolve(String(p)); } };
const isMain = process.argv[1] && isMainPath(process.argv[1]) === isMainPath(fileURLToPath(import.meta.url));
if (isMain) {
  const planPath = readArg(process.argv.slice(2), '--plan');
  const reportPath = readArg(process.argv.slice(2), '--report');
  const evidencePath = readArg(process.argv.slice(2), '--evidence');
  const strictPaths = process.argv.includes('--strict-paths');
  if (!planPath || !reportPath || !evidencePath) {
    console.log('FINAL_UNVERIFIED: 缺 --plan/--report/--evidence');
    process.exit(1);
  }
  let result;
  try {
    result = verifyFinalReview({
      planText: fs.readFileSync(planPath, 'utf8'),
      reportText: fs.readFileSync(reportPath, 'utf8'),
      evidenceText: fs.readFileSync(evidencePath, 'utf8'),
      paths: strictPaths ? { strict: true, root: process.cwd(), reportPath, evidencePath } : null,
      workspace: process.cwd(),
    });
  } catch (e) {
    console.log('FINAL_UNVERIFIED: ' + (e && e.message || e));
    process.exit(1);
  }
  if (result.status === 'FINAL_OK') {
    console.log('FINAL_OK');
    process.exit(0);
  }
  console.log(result.status + ': ' + result.reasons.join(', '));
  process.exit(1);
}
