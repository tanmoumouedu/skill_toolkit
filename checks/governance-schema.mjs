// checks/governance-schema.mjs — 治理 Schema 单源：严格校验、风险/深度分类与 runtime pack 路径派生。
// 纯函数与读盘装载分离：分类函数接受已校验 schema，不回退硬编码常量；任何非法输入均 fail-closed。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 围栏判定单源复用 invariants.scanFences（闭合三条件同一事实源；ESM 循环 import 依赖
// 双方均为函数声明的延迟求值——本文件被 invariants 以 loadGovernanceSchema/runtimePackPath 消费，
// 两模块顶层均无跨模块执行期调用，回归以 governance-schema-selftest 与 run.mjs 闸族全绿兜底）。
import { scanFences } from './invariants.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export const STRICT_TOP_KEYS = [
  'schemaVersion',
  'risk',
  'reviewDepths',
  'runtimeProfiles',
  'platformLoaders',
  'artifactNames',
  'toolInvocation',
  'executionTrace',
  'alwaysOnTokens',
  'ruleExecutor',
];
export const PLATFORM_IDS = ['kilocode', 'codebuddy', 'zcode'];
export const PROFILE_IDS = ['execution', 'plan-writer', 'plan-reviewer', 'pr-reviewer'];
const RISK_REGEX = /^RISK_BASIS=(\d+)\|(是|否)\|(是|否)\|(是|否)\|(是|否)$/;

function invalid(reason) {
  return new Error('governance-schema-invalid: ' + reason);
}
function isRecord(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function int(v, name) {
  if (!Number.isInteger(v) || v < 0) throw invalid(name + ' 必须为非负整数');
  return v;
}
function bool(v, name) {
  if (typeof v !== 'boolean') throw invalid(name + ' 必须为规范布尔');
  return v;
}
function str(v, name) {
  if (typeof v !== 'string' || v.length === 0) throw invalid(name + ' 必须为非空字符串');
  return v;
}
function stringMap(v, keys, label) {
  if (!isRecord(v)) throw invalid(label + ' 必须为对象');
  for (const k of keys) str(v[k], label + '.' + k);
  const unexpected = Object.keys(v).filter((k) => !keys.includes(k));
  if (unexpected.length > 0) throw invalid(label + ' 未知键: ' + unexpected.join(','));
  return v;
}

function nonEmptyStringArray(value, name) {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === 'string' && item.length > 0)) throw invalid(name + ' 必须为非空字符串数组');
  return value;
}
function validateExecutionTrace(value) {
  const label = 'executionTrace';
  if (!isRecord(value)) throw invalid(label + ' 必须为对象');
  const keys = ['schemaVersion', 'linePrefix', 'version', 'resultEnum', 'assertionEnum', 'phaseEnum', 'reviewModeEnum', 'roleEnum', 'channelEnum', 'worktreeHash', 'lastWinsKey', 'requiredKeys', 'optionalKeys', 'contextKeys', 'requiredOps'];
  const unexpected = Object.keys(value).filter((k) => !keys.includes(k));
  if (unexpected.length > 0) throw invalid(label + ' 未知键: ' + unexpected.join(','));
  if (value.schemaVersion !== 1) throw invalid(label + '.schemaVersion 必须为 1');
  if (value.version !== 1) throw invalid(label + '.version 必须为 1');
  if (value.linePrefix !== 'EXECUTION_TRACE=') throw invalid(label + '.linePrefix 非法');
  for (const key of ['resultEnum', 'assertionEnum', 'phaseEnum', 'reviewModeEnum', 'roleEnum', 'channelEnum', 'lastWinsKey', 'requiredKeys', 'optionalKeys', 'contextKeys']) nonEmptyStringArray(value[key], label + '.' + key);
  // lastWinsKey 完整上下文身份守门：生产契约为 clause/op + ctx.head/worktree/phase/reviewMode 六键；
  //   contextKeys 派生的其余 ctx.* 键（如 ctx.riskTier/ctx.role）允许出现但非必含——
  //   强行必含会改变 execution-trace 末胜出键语义（lastWinsKey 被逐字消费），超出本守卫范围。
  //   退化形态（纯 ["op"]、缺任一核心上下文键）与未知键一律拒绝。
  const coreLastWinsKeys = ['clause', 'op', 'ctx.head', 'ctx.worktree', 'ctx.phase', 'ctx.reviewMode'];
  const allowedLastWinsKeys = new Set([...coreLastWinsKeys, ...value.contextKeys.map((k) => 'ctx.' + k)]);
  for (const key of coreLastWinsKeys) {
    if (!value.lastWinsKey.includes(key)) throw invalid(label + '.lastWinsKey 缺 ' + key);
  }
  for (const key of value.lastWinsKey) {
    if (!allowedLastWinsKeys.has(key)) throw invalid(label + '.lastWinsKey 含未知键 ' + key);
  }
  for (const token of ['T', 'U', 'BLOCKED', 'SKIP', 'E', 'F']) if (!value.resultEnum.includes(token)) throw invalid(label + '.resultEnum 缺 ' + token);
  for (const token of ['PASS', 'FAIL', 'UNVERIFIED', 'INFO']) if (!value.assertionEnum.includes(token)) throw invalid(label + '.assertionEnum 缺 ' + token);
  if (!isRecord(value.worktreeHash) || value.worktreeHash.algorithm !== 'sha256') throw invalid(label + '.worktreeHash 非 sha256');
  nonEmptyStringArray(value.worktreeHash.exclude, label + '.worktreeHash.exclude');
  nonEmptyStringArray(value.worktreeHash.inputs, label + '.worktreeHash.inputs');
  if (!Array.isArray(value.requiredOps) || value.requiredOps.length !== 8) throw invalid(label + '.requiredOps 必须恰为 8 项');
  const identities = new Set();
  for (const op of value.requiredOps) {
    if (!isRecord(op)) throw invalid(label + '.requiredOps 条目非法');
    const opKeys = ['clause', 'op', 'phase', 'reviewMode', 'assertion', 'trigger', 'expected', 'ctxIgnore'];
    const opUnexpected = Object.keys(op).filter((k) => !opKeys.includes(k));
    if (opUnexpected.length > 0) throw invalid(label + '.requiredOps 未知键: ' + opUnexpected.join(','));
    str(op.clause, label + '.requiredOps.clause');
    str(op.op, label + '.requiredOps.op');
    str(op.trigger, label + '.requiredOps.trigger');
    if (!value.phaseEnum.includes(op.phase)) throw invalid(label + '.requiredOps.phase 不在值域');
    if (!value.reviewModeEnum.includes(op.reviewMode) && op.reviewMode !== 'ANY') throw invalid(label + '.requiredOps.reviewMode 不在值域');
    if (!value.assertionEnum.includes(op.assertion)) throw invalid(label + '.requiredOps.assertion 不在值域');
    if (!isRecord(op.expected)) throw invalid(label + '.requiredOps.expected 必须为对象');
    // ctxIgnore 可选条目键——数组，每项 "ctx.<k>" 且 k ∈ contextKeys（闭集派生），允许空数组；
    // 消费侧 makeContextMatcher 仅豁免 contextKeys 成员（豁免面不外溢）。
    if ('ctxIgnore' in op) {
      if (!Array.isArray(op.ctxIgnore)) throw invalid(label + '.requiredOps.ctxIgnore 必须为数组');
      for (const key of op.ctxIgnore) {
        if (typeof key !== 'string' || !key.startsWith('ctx.') || !value.contextKeys.includes(key.slice(4))) throw invalid(label + '.requiredOps.ctxIgnore 项须为 ctx.* 且属 contextKeys 值域');
      }
    }
    const identity = JSON.stringify([op.clause, op.op, op.phase, op.reviewMode]);
    if (identities.has(identity)) throw invalid(label + '.requiredOps 重复: ' + identity);
    identities.add(identity);
  }
  return value;
}

function validateRuleExecutor(value) {
  const label = 'ruleExecutor';
  if (!isRecord(value)) throw invalid(label + ' 必须为对象');
  const unexpected = Object.keys(value).filter((k) => k !== 'rules');
  if (unexpected.length > 0) throw invalid(label + ' 未知键: ' + unexpected.join(','));
  if (!Array.isArray(value.rules)) throw invalid(label + '.rules 必须为数组');
  const ids = new Set();
  const kinds = new Set(['required_text', 'forbidden_cooccurrence', 'required_all_tokens', 'forbidden_pattern']);
  for (const rule of value.rules) {
    if (!isRecord(rule)) throw invalid(label + '.rules 条目必须为对象');
    const ruleKeys = ['id', 'kind', 'scope', 'msg', 'value', 'values', 'first', 'second'];
    const ruleUnexpected = Object.keys(rule).filter((k) => !ruleKeys.includes(k));
    if (ruleUnexpected.length > 0) throw invalid(label + '.rules 未知键: ' + ruleUnexpected.join(','));
    str(rule.id, label + '.rules.id');
    str(rule.kind, label + '.rules.kind');
    str(rule.scope, label + '.rules.scope');
    str(rule.msg, label + '.rules.msg');
    if (ids.has(rule.id)) throw invalid(label + '.rules 重复 id: ' + rule.id);
    ids.add(rule.id);
    if (!kinds.has(rule.kind)) throw invalid(label + '.rules 未知 kind: ' + rule.kind);
    if (rule.kind === 'required_text') {
      str(rule.value, label + '.rules.value');
      if ('first' in rule || 'second' in rule || 'values' in rule) throw invalid(label + '.required_text 不得含 first/second/values');
    } else if (rule.kind === 'required_all_tokens') {
      if (!Array.isArray(rule.values) || rule.values.length === 0) throw invalid(label + '.required_all_tokens.values 必须为非空数组');
      for (const token of rule.values) str(token, label + '.required_all_tokens.values item');
      if ('value' in rule || 'first' in rule || 'second' in rule) throw invalid(label + '.required_all_tokens 不得含 value/first/second');
    } else if (rule.kind === 'forbidden_pattern') {
      str(rule.value, label + '.rules.value');
      if ('values' in rule || 'first' in rule || 'second' in rule) throw invalid(label + '.forbidden_pattern 不得含 values/first/second');
      try { new RegExp(rule.value, 'm'); } catch { throw invalid(label + '.forbidden_pattern 非法正则: ' + rule.id); }
    } else {
      str(rule.first, label + '.rules.first');
      str(rule.second, label + '.rules.second');
      if ('value' in rule || 'values' in rule) throw invalid(label + '.forbidden_cooccurrence 不得含 value/values');
    }
    try { new RegExp(rule.scope, 'm'); } catch { throw invalid(label + '.rules.scope 非法正则: ' + rule.id); }
    if (rule.kind === 'forbidden_cooccurrence') {
      try { new RegExp(rule.first, 'm'); } catch { throw invalid(label + '.rules.first 非法正则: ' + rule.id); }
      try { new RegExp(rule.second, 'm'); } catch { throw invalid(label + '.rules.second 非法正则: ' + rule.id); }
    }
  }
  return value;
}

export function validateGovernanceSchema(schema) {
  if (!isRecord(schema)) throw invalid('顶层必须为对象');
  const unexpected = Object.keys(schema).filter((k) => !STRICT_TOP_KEYS.includes(k));
  if (unexpected.length > 0) throw invalid('未知顶层键: ' + unexpected.join(','));
  if (!Number.isInteger(schema.schemaVersion) || schema.schemaVersion !== 2) throw invalid('schemaVersion 必须为 2');

  const risk = schema.risk;
  if (!isRecord(risk)) throw invalid('risk 必须为对象');
  const riskKeys = ['basisKey', 'basisFormat', 'tierKey', 'routine', 'fallbackTier'];
  const rUnexpected = Object.keys(risk).filter((k) => !riskKeys.includes(k));
  if (rUnexpected.length > 0) throw invalid('risk 未知键: ' + rUnexpected.join(','));
  str(risk.basisKey, 'risk.basisKey');
  if (risk.basisKey !== 'RISK_BASIS') throw invalid('risk.basisKey 必须为 RISK_BASIS');
  str(risk.basisFormat, 'risk.basisFormat');
  if (risk.basisFormat !== 'RISK_BASIS=<Files>|<是|否>|<是|否>|<是|否>|<是|否>') throw invalid('risk.basisFormat 非闭集');
  str(risk.tierKey, 'risk.tierKey');
  if (risk.tierKey !== 'RISK_TIER') throw invalid('risk.tierKey 必须为 RISK_TIER');
  if (risk.fallbackTier !== 'GOVERNED') throw invalid('risk.fallbackTier 必须为 GOVERNED');
  const routine = risk.routine;
  if (!isRecord(routine)) throw invalid('risk.routine 必须为对象');
  const rk = ['maxFiles', 'codeOrConfig', 'enforcementOrSecurity', 'externalSideEffect', 'crossModule'];
  const rkUnexpected = Object.keys(routine).filter((k) => !rk.includes(k));
  if (rkUnexpected.length > 0) throw invalid('risk.routine 未知键: ' + rkUnexpected.join(','));
  int(routine.maxFiles, 'risk.routine.maxFiles');
  for (const k of rk.slice(1)) bool(routine[k], 'risk.routine.' + k);

  const depths = schema.reviewDepths;
  if (!isRecord(depths)) throw invalid('reviewDepths 必须为对象');
  const dkUnexpected = Object.keys(depths).filter((k) => !['light', 'standard', 'deep'].includes(k));
  if (dkUnexpected.length > 0) throw invalid('reviewDepths 未知键: ' + dkUnexpected.join(','));
  if (!isRecord(depths.light) || !isRecord(depths.standard) || !isRecord(depths.deep)) throw invalid('reviewDepths 档位必须为对象');
  int(depths.light.maxFiles, 'reviewDepths.light.maxFiles');
  bool(depths.light.docsOnly, 'reviewDepths.light.docsOnly');
  int(depths.standard.minFiles, 'reviewDepths.standard.minFiles');
  int(depths.standard.maxFiles, 'reviewDepths.standard.maxFiles');
  int(depths.deep.minFiles, 'reviewDepths.deep.minFiles');
  bool(depths.deep.crossModule, 'reviewDepths.deep.crossModule');
  if (routine.maxFiles >= depths.standard.maxFiles) throw invalid('routine.maxFiles 必须小于 standard.maxFiles');
  if (depths.light.maxFiles !== routine.maxFiles) throw invalid('reviewDepths.light.maxFiles 必须等于 risk.routine.maxFiles');
  if (depths.standard.minFiles !== depths.light.maxFiles + 1) throw invalid('reviewDepths.standard.minFiles 必须等于 light.maxFiles + 1');
  if (depths.standard.minFiles > depths.standard.maxFiles) throw invalid('reviewDepths.standard.minFiles 不得大于 standard.maxFiles');
  if (depths.deep.minFiles !== depths.standard.maxFiles + 1) throw invalid('reviewDepths.deep.minFiles 必须等于 standard.maxFiles + 1');

  const profiles = schema.runtimeProfiles;
  if (!isRecord(profiles)) throw invalid('runtimeProfiles 必须为对象');
  const pUnexpected = Object.keys(profiles).filter((k) => !PROFILE_IDS.includes(k));
  if (pUnexpected.length > 0) throw invalid('runtimeProfiles 未知 profile: ' + pUnexpected.join(','));
  for (const id of PROFILE_IDS) {
    const p = profiles[id];
    if (!isRecord(p)) throw invalid('runtimeProfiles.' + id + ' 必须为对象');
    const pk = ['bootstrapMaxNonWhitespace', 'productMaxBytes', 'packMaxBytes', 'alwaysOnTokens'];
    const pkUnexpected = Object.keys(p).filter((k) => !pk.includes(k));
    if (pkUnexpected.length > 0) throw invalid('runtimeProfiles.' + id + ' 未知键: ' + pkUnexpected.join(','));
    int(p.bootstrapMaxNonWhitespace, 'runtimeProfiles.' + id + '.bootstrapMaxNonWhitespace');
    int(p.productMaxBytes, 'runtimeProfiles.' + id + '.productMaxBytes');
    int(p.packMaxBytes, 'runtimeProfiles.' + id + '.packMaxBytes');
    if (!Array.isArray(p.alwaysOnTokens) || !p.alwaysOnTokens.every((t) => typeof t === 'string' && t.length > 0)) {
      throw invalid('runtimeProfiles.' + id + '.alwaysOnTokens 必须为非空字符串数组');
    }
  }
  stringMap(schema.platformLoaders, PLATFORM_IDS, 'platformLoaders');
  stringMap(schema.toolInvocation, PLATFORM_IDS, 'toolInvocation');
  stringMap(schema.artifactNames, [
    'plan', 'evidence', 'shadowDraft', 'shadowR1', 'shadowR2', 'prR1', 'prR2', 'lease',
  ], 'artifactNames');
  validateExecutionTrace(schema.executionTrace);
  if (!Array.isArray(schema.alwaysOnTokens) || schema.alwaysOnTokens.length === 0
    || !schema.alwaysOnTokens.every((t) => typeof t === 'string' && t.length > 0)) {
    throw invalid('alwaysOnTokens 必须为非空字符串数组');
  }
  validateRuleExecutor(schema.ruleExecutor);
  return schema;
}

export function loadGovernanceSchema(root = ROOT) {
  let raw;
  try { raw = fs.readFileSync(path.join(root, 'spec', 'governance-schema.json'), 'utf8'); }
  catch (e) { throw invalid('无法读取 spec/governance-schema.json: ' + e.message); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { throw invalid('JSON 解析失败: ' + e.message); }
  return validateGovernanceSchema(parsed);
}

export function deriveRiskBasis(input, schema) {
  const yes = (v) => v ? '是' : '否';
  const files = Number.isInteger(input && input.files) && input.files >= 0 ? input.files : -1;
  if (files < 0) throw invalid('deriveRiskBasis.files 必须为非负整数');
  const s = schema || loadGovernanceSchema(ROOT);
  const r = s.risk.routine;
  if (input.files > r.maxFiles) return 'RISK_BASIS=' + files + '|是|否|否|' + yes(input.crossModule);
  return 'RISK_BASIS=' + files + '|' + yes(input.codeOrConfig) + '|' + yes(input.enforcementOrSecurity) + '|' + yes(input.externalSideEffect) + '|' + yes(input.crossModule);
}

// —— 从计划正文确定性推导 RISK_BASIS（fail-closed）——
// 文档白名单制（倒置口径）——仅已知文档类型计文档；未命中白名单（含无扩展名 Makefile/Dockerfile
// 与 .rs/.go/.java/.c/.cpp/.rb/.php 等）一律 codeOrConfig=true；大小写不敏感。
const RISK_DOC_EXT_RE = /\.(?:md|txt|rst|adoc)$/i;
// 围栏外行集派生（scanFences 单源闭合规则：同字符、长度≥开围栏、标记后仅空白；
// 未闭合→该行至文末视为围栏内，示例不可被消费，fail-closed 方向）。
function outsideFenceLines(text) {
  const src = String(text || '');
  const all = src.split(/\r?\n/);
  const { pairs, unclosed } = scanFences(src);
  const set = new Set();
  for (const p of pairs) for (let n = p.openLine; n <= p.closeLine; n += 1) set.add(n);
  for (const o of unclosed) for (let n = o; n <= all.length; n += 1) set.add(n);
  return all.filter((_, i) => !set.has(i + 1));
}
// 无副作用声明消费面专用——在围栏外行集上再掩 HTML 注释内容。
// 语义：注释内置空（跨行的 `<!--`/`-->` 按状态机吞行）；未闭合注释保守吞到 EOF；
// 注释外的行原文不变。outsideFenceLines() 的围栏语义与其所有既有调用方不受影响。
function outsideFenceAndCommentLines(text) {
  const lines = outsideFenceLines(text);
  let inComment = false;
  return lines.map((line) => {
    let out = '';
    let cursor = 0;
    while (cursor < line.length) {
      if (inComment) {
        const end = line.indexOf('-->', cursor);
        if (end < 0) return out; // 未闭合：本行余下吞空，状态延续到 EOF
        inComment = false;
        cursor = end + 3;
      } else {
        const start = line.indexOf('<!--', cursor);
        if (start < 0) { out += line.slice(cursor); break; }
        out += line.slice(cursor, start);
        inComment = true;
        cursor = start + 4;
      }
    }
    return out;
  });
}
const RISK_ENFORCEMENT_RE = /(?:^|\/)(?:mcp\/plan-governor\.js|mcp\/webui\.js|checks\/attack-ledger\.mjs|checks\/build-agents\.mjs|checks\/governance-schema\.mjs|checks\/selftest\.mjs|checks\/invariants\.mjs|checks\/registry\.mjs)$/;
// Files 标题判定单源：编号前缀（## 5.Files清单）与中文后缀（清单/声明）识别；
// plan-files.mjs 复用本正则与 splitUnescapedTableRow，消除两卷解析分叉。
export const FILES_HEADING_RE = /^## (?:\d+(?:\.\d+)*\.?[ \t]*)?Files(?:[ \t]*(?:清单|声明))?(?![\w\u4e00-\u9fff-])/;
export function splitUnescapedTableRow(rowText) {
  const t = String(rowText).trim();
  const body = splitUnescapedPipes(t);
  if (t.startsWith('|')) body.shift();
  if (t.endsWith('|')) body.pop();
  return body;
}

function splitUnescapedPipes(rowText) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < rowText.length; i += 1) {
    const ch = rowText[i];
    if (ch === '\\' && rowText[i + 1] === '|') { cur += '|'; i += 1; continue; }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

// —— 显式 RISK_BASIS 非法不得自动降级为 ROUTINE ——
// 表格按未转义 `|` 分列，`\|` 保留在单元格正文；动作列无法解析时保守 GOVERNED。
export function deriveRiskBasisFromPlan(planText, schema) {
  const s = schema || loadGovernanceSchema(ROOT);
  const lines = outsideFenceLines(String(planText || ''));
  const declarationLines = outsideFenceAndCommentLines(String(planText || ''));
  let declared = null;
  let explicitInvalid = false;
  let inFiles = false;
  let actionCols = null;   // 表头形态：动作名所在的列索引集（Modify/Create/Test 在表头行）
  let fileCol = null;      // 粗体/三级子节表格：文件列索引（文件/File/Path 在表头行）
  const fileSet = new Set();
  let actionCellUnparsed = false;
  const pushPaths = (cell) => {
    if (!cell) return;
    for (const m of cell.matchAll(/`([^`]+)`/g)) {
      const normalized = m[1].replace(/\\/g, '/').trim().replace(/^\.\/+/, '');
      if (normalized) fileSet.add(normalized);
    }
  };
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo];
    // 表头身份必须靠结构证据确认（下一非空行为分隔行，或无布局时下一行含反引号路径
    //   的窄回落），不得仅凭「整行像短标签」；无结构证据的形似标签行必须进数据行分支
    //   做未解析格检查，不得被重分类为表头跳过检查。
    const nextNonEmpty = lines.slice(lineNo + 1).find((n) => n.trim() !== '');
    const nextIsSeparator = (() => {
      if (typeof nextNonEmpty !== 'string') return false;
      const t = nextNonEmpty.trim();
      if (!t.includes('|')) return false;
      const cells = splitUnescapedPipes(t);
      if (t.startsWith('|')) cells.shift();
      if (t.endsWith('|')) cells.pop();
      return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
    })();
    const nextHasPathToken = typeof nextNonEmpty === 'string' && nextNonEmpty.includes('`');
    const layoutEstablished = (actionCols && actionCols.length > 0) || fileCol !== null;
    // 表头身份靠结构证据确认：下一非空行为分隔行是强结构证据——同一 Files 节内的第二张
    //   表格即使首表已确认 layoutEstablished=true，其表头行（下一行为分隔行）仍可被重新
    //   确认为表头身份，豁免 layoutEstablished 限制；仅「无分隔行回落」（下一行含反引号
    //   路径）仍受限制，防止伪表头行（纯短标签行、无分隔行）在无分隔行时被误分类重编。
    const canConfirmHeader = nextIsSeparator || (!layoutEstablished && nextHasPathToken);
    if (/^## (?!#)/.test(line)) {
      inFiles = FILES_HEADING_RE.test(line);
      actionCols = null;
      fileCol = null;
      continue;
    }
    if (/^RISK_BASIS[ \t]*=/.test(line.trim())) {
      const rm = line.trim().match(/^RISK_BASIS[ \t]*=(\d+\|(?:是|否)\|(?:是|否)\|(?:是|否)\|(?:是|否))\s*$/);
      if (rm) declared = rm[1];
      else explicitInvalid = true;
    }
    if (!inFiles) continue;
    // 表行可省略前导/尾随 `|`。按真实存在的首尾管道符条件裁剪空单元，
    //   并兼容粗体/三级子节表格（| 文件 | 用途 | 类型 |）与 **Test**：行内路径形态。
    const rowText = line.trim();
    if (!rowText.includes('|')) {
      if (/^\*\*(?:Test|测试)\*\*\s*[：:]/i.test(rowText)) pushPaths(rowText);
      // 仅粗体/三级子节标题重置列态；空行不重置——表格与数据行之间的空行不得清空已记录列（防少计）。
      if (/^(?:\*\*|###\s+)/.test(rowText)) { actionCols = null; fileCol = null; }
      continue;
    }
    const body = splitUnescapedPipes(rowText);
    if (rowText.startsWith('|')) body.shift();
    if (rowText.endsWith('|')) body.pop();
    if (body.length === 0 || body.every((c) => /^:?-+:?$/.test(c))) continue;
    const actionIdxs = body.map((c, i) => (/^(?:Modify|Create|Test|修改|新增|测试)$/i.test(c) ? i : -1)).filter((i) => i >= 0);
    // 表头形态结构信号（修复：「整行无反引号」不得作表头唯一判据——无反引号的纯文本
    //   动作数据行曾被误收为表头：路径既不入 fileSet 也不置 actionCellUnparsed，
    //   保守分支被绕过且同时 fileCol=null 摧毁已识别布局）。可证表头＝各行格均为短标签
    //   （非空、无空白多词、无句读、不超长）且无任何路径形态 token（反引号/ASCII 段斜杠
    //   分隔/文件扩展名点）；不能证明表头身份的行落入下方数据抽取分支作保守判定。
    const isPathShape = (c) => c.includes('`')
      || /[A-Za-z0-9_.-]+[/\\][A-Za-z0-9_.-]+/.test(c)
      || /\.[A-Za-z][A-Za-z0-9]{0,5}(?:\b|$)/.test(c);
    const isCellLabel = (c) => c.length > 0 && c.length <= 24 && !/\s/.test(c)
      && !/[。，、；：,;:!?！？]/.test(c) && !isPathShape(c);
    if (canConfirmHeader && actionIdxs.length > 0 && body.every(isCellLabel)) { actionCols = actionIdxs; fileCol = null; continue; }
    const fileColIdx = body.findIndex((c) => /^(?:文件|文件路径|路径|File|Path)$/i.test(c));
    if (canConfirmHeader && fileColIdx >= 0 && !body.some((c) => c.includes('`'))) { fileCol = fileColIdx; actionCols = null; continue; }
    // 非空动作/文件格无反引号 token＝无法证明指向文件——记未解析并强制 GOVERNED；
    //   仅空单元格与「无/无工作区外副作用/N/A/-」等合法留空占位豁免（fileCol 与 actionCols
    //   各支路同规则）。此前还要求 looksLikePathDescription（CJK/斜杠/点/多词）才判未解析，
    //   单 token ASCII 裸路径（Makefile/Dockerfile/LICENSE 等）逃逸成「可解析」——无任何
    //   路径事实可证明其指向文件，保守 GOVERNED 才是唯一正确方向，故去掉该合取项。
    const isNoFilePlaceholder = (c) => /^(?:无|无工作区外副作用|n\/?a|none|-|—|不适用)$/i.test(c);
    if (actionCols && actionCols.length > 0) {
      // 数据行：从动作列单元格抽取全部反引号路径（支持一格多路径）。
      for (const i of actionCols) {
        const cell = (body[i] || '').trim();
        if (cell && !cell.includes('`') && !isNoFilePlaceholder(cell)) actionCellUnparsed = true;
        pushPaths(cell);
      }
    } else if (fileCol !== null && fileCol < body.length) {
      // 已确认的已知列布局（fileCol 在场）优先于简表规则：表头已登记文件列的表格中，
      //   数据行含动作词格（如 类型 列的 Test）且行内另有反引号时，旧顺序先落简表分支
      //   按 body[i+1] 取格，真正位于 fileCol 的路径永不抽取。fileCol 主表形态同样执行
      //   未解析判定（修复前裸 pushPaths：文件列无反引号多词散文静默少计文件，档位判定被绕开）。
      const cell = (body[fileCol] || '').trim();
      if (cell && !cell.includes('`') && !isNoFilePlaceholder(cell)) actionCellUnparsed = true;
      pushPaths(body[fileCol]);
    } else if (actionIdxs.length > 0) {
      // 简表形态（仅在没有已知列布局时使用）：动作格后紧跟路径格。
      for (const i of actionIdxs) {
        const cell = (body[i + 1] || '').trim();
        if (cell && !cell.includes('`') && !isNoFilePlaceholder(cell)) actionCellUnparsed = true;
        pushPaths(cell);
      }
    }
  }
  const files = [...fileSet];
  const topDirs = new Set();
  let codeOrConfig = false, enforcementOrSecurity = false, externalSideEffect = false, crossModule = false;
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length > 1) topDirs.add(parts[0]);
    if (!RISK_DOC_EXT_RE.test(f)) codeOrConfig = true;
    if (RISK_ENFORCEMENT_RE.test(f) || /(?:^|\/)checks\/(?!.*\.md$).*\.(?:mjs|cjs|js)$/.test(f)) enforcementOrSecurity = true;
    if (/(?:external|外部|副作用|side.?effect|网络|network|安装|install)/i.test(f)) externalSideEffect = true;
  }
  if (files.length > s.risk.routine.maxFiles) codeOrConfig = true;
  const businessDirs = [...topDirs].filter((d) => /^(?:mcp|checks|spec|skills|kilocode|codebuddy|zcode)$/.test(d));
  if (businessDirs.length > 1 || topDirs.size > 2) crossModule = true;
  else if (businessDirs.length === 1 && files.some((f) => /^(?:mcp|checks|spec)\//.test(f))) crossModule = true;
  // externalSideEffect 缺失 ⇒ GOVERNED（按是处理，不放行缺字段）；仅从围栏外内容判定。
  // 仅接受围栏外、HTML 注释外的行首零缩进独立整行逐字声明：缩进代码示例、注释内声明与
  // 长句内嵌「无副作用」均不算豁免（trim 会使缩进示例冒充声明，fail-open）。
  if (!declarationLines.some((l) => /^(?:无工作区外副作用|无外部副作用|无副作用|no external side effect)$/i.test(l))) externalSideEffect = true;
  // 空 Files ⇒ 强制 GOVERNED 并给明确理由（不得因「无副作用」误判 ROUTINE）。
  if (files.length === 0 || explicitInvalid || actionCellUnparsed) {
    const reasons = [];
    if (files.length === 0) reasons.push('no-files-resolved');
    if (explicitInvalid) reasons.push('risk-basis-explicit-invalid');
    if (actionCellUnparsed) reasons.push('files-action-cell-unparsed');
    // 解析异常分支保留已解析事实——已有文件时以保守位（风险旗标全置真）派生真实文件数的
    //   basis，此前无条件回落 0 文件字面量导致「11 路径＋1 未解析格」不再判 deep（深度信息
    //   丢失、保守方向被削弱）；仅零文件保留原字面量。tier 恒 GOVERNED 不放宽。
    if (files.length > 0) {
      return {
        basis: deriveRiskBasis({ files: files.length, codeOrConfig: true, enforcementOrSecurity: true, externalSideEffect: true, crossModule }, s),
        tier: 'GOVERNED',
        mismatch: false,
        reasons,
      };
    }
    return { basis: 'RISK_BASIS=0|是|否|是|否', tier: 'GOVERNED', mismatch: false, reasons };
  }
  const basis = deriveRiskBasis({ files: files.length, codeOrConfig, enforcementOrSecurity, externalSideEffect, crossModule }, s);
  const cls = classifyRisk(parseRiskBasis(basis), s);
  // 按位语义比对：文件数或风险档位不同才算 mismatch；files>maxFiles 时布尔位为保守推导
  //   （推导处硬编码 是|否|否），如实声明的其它布尔位不应触发全等误拒。
  const declaredParts = declared === null ? null : declared.split('|');
  const derivedParts = basis.slice('RISK_BASIS='.length).split('|');
  const declaredRisk = declared === null ? null : parseRiskBasis('RISK_BASIS=' + declared);
  const declaredTier = declaredRisk && declaredRisk.valid ? classifyRisk(declaredRisk, s).tier : 'GOVERNED';
  const mismatch = declared !== null
    && (Number(declaredParts[0]) !== Number(derivedParts[0]) || declaredTier !== cls.tier);
  return { basis, tier: mismatch ? 'GOVERNED' : cls.tier, mismatch, reasons: [] };
}

export function parseRiskBasis(line) {
  const m = typeof line === 'string' ? RISK_REGEX.exec(line) : null;
  if (!m) return { valid: false, files: 0, codeOrConfig: false, enforcementOrSecurity: false, externalSideEffect: false, crossModule: false };
  return {
    valid: true,
    files: Number(m[1]),
    codeOrConfig: m[2] === '是',
    enforcementOrSecurity: m[3] === '是',
    externalSideEffect: m[4] === '是',
    crossModule: m[5] === '是',
  };
}

export function classifyRisk(basis, schema) {
  const b = basis || parseRiskBasis('');
  if (!b.valid || !schema) return { tier: 'GOVERNED', mismatch: true };
  const r = schema.risk.routine;
  const ok = b.files <= r.maxFiles && b.codeOrConfig === r.codeOrConfig
    && b.enforcementOrSecurity === r.enforcementOrSecurity
    && b.externalSideEffect === r.externalSideEffect
    && b.crossModule === r.crossModule;
  return ok ? { tier: 'ROUTINE', mismatch: false } : { tier: 'GOVERNED', mismatch: false };
}

export function classifyReviewDepth(basis, schema) {
  const risk = classifyRisk(basis, schema);
  const b = basis || parseRiskBasis('');
  if (!schema) return { depth: 'deep', tier: risk.tier };
  const deep = schema.reviewDepths.deep;
  if ((deep.crossModule && b.crossModule) || b.files >= deep.minFiles) return { depth: 'deep', tier: risk.tier };
  if (risk.tier === 'ROUTINE') return { depth: 'light', tier: risk.tier };
  return { depth: 'standard', tier: risk.tier };
}

export function runtimePackName(platform, profile) {
  return 'runtime-' + platform + '-' + profile + '-governance';
}
export function runtimePackPath(platform, profile) {
  if (!PLATFORM_IDS.includes(platform)) throw invalid('未知 platform: ' + String(platform));
  if (!PROFILE_IDS.includes(profile)) throw invalid('未知 runtime profile: ' + String(profile));
  return 'skills/' + runtimePackName(platform, profile) + '/SKILL.md';
}
export function schemaSlots(schema) {
  const s = schema || loadGovernanceSchema(ROOT);
  return {
    'schema.reviewDepths.light.maxFiles': String(s.reviewDepths.light.maxFiles),
    'schema.reviewDepths.standard.minFiles': String(s.reviewDepths.standard.minFiles),
    'schema.reviewDepths.standard.maxFiles': String(s.reviewDepths.standard.maxFiles),
    'schema.reviewDepths.deep.minFiles': String(s.reviewDepths.deep.minFiles),
    'schema.risk.basisFormat': String(s.risk.basisFormat),
  };
}
