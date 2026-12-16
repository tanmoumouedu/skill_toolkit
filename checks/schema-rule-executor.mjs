// checks/schema-rule-executor.mjs — first-stage deterministic executor for machine-readable schema rules.
// Pure evaluator only: consumes already-loaded schema rules plus in-memory file artifacts; no shell,
// no file reads/writes, no Git, no environment mutation.
import { scanFences } from './invariants.mjs';

const SUPPORTED_KINDS = new Set(['required_text', 'forbidden_cooccurrence', 'required_all_tokens', 'forbidden_pattern']);

// forbidden_cooccurrence 专用围栏剥离（围栏状态机单一事实源＝checks/invariants.mjs scanFences，
//   口径与 final-review-contract.mjs stripFences 一致）：共现判定仅在围栏外文本生效。合规的
//   ERRATA 形态报告（spec/blocks/body-shared-pr-reviewer.md g105：原 VERDICT 行引用以闭合围栏
//   承载）+ 非零 LEDGER_SCAN 不得再被误拦——围栏内示例/复写行不参与共现匹配。
function stripFenced(text) {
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

// 「末次有效裁决」：按行序扫描围栏外文本，取最末一条 `VERDICT:` 行；无裁决行返回 null。
//   forbidden_cooccurrence 共现（非零 LEDGER_SCAN + 任一 GO 行）成立时，若末次裁决为
//   NO-GO/ESCALATE_TO_HUMAN，说明报告旧 GO 行已被后续裁决覆盖，本规则不拦——缺裁决/保留旧 GO 行
//   由 final-review-contract 的 VERDICT_MISSING/NO_GO_PRESERVED 闸管，不在此重复。
//   无 VERDICT 行的其他共现规则不受影响（last 为 null 时维持原共现判定）。
const LAST_VERDICT_RE = /^VERDICT:\s*(GO|NO-GO|ESCALATE_TO_HUMAN)\b/;
function lastEffectiveVerdict(outsideFence) {
  let last = null;
  for (const line of String(outsideFence || '').split('\n')) {
    const m = LAST_VERDICT_RE.exec(line);
    if (m) last = m[1];
  }
  return last;
}
// 末次有效裁决语义的作用域收窄——该豁免只对 ledger-nonzero-go-forbidden 一条规则成立
//   （其 second 即 `^VERDICT: GO$`，GO 行可被后续 NO-GO 覆盖，故需看末次裁决）。
//   其余 forbidden_cooccurrence 规则（自定义 first/second 与裁决行无关）一律维持原顺序无关
//   共现判定：firstRe && secondRe 命中即违规，绝不因文本里存在 VERDICT: NO-GO 而放行。
//   按 rule.id 精确匹配判定（不按 second 形态推断——形态推断会让任何 second 写成 VERDICT GO
//   的自定义规则蹭到豁免，正是旧实现的过宽成因）。
const LAST_VERDICT_RULE_IDS = new Set(['ledger-nonzero-go-forbidden']);

function ensureLoaded(rules, options) {
  if (!Array.isArray(rules) || rules.length === 0) throw new Error('ruleExecutor.rules empty: 装载失败');
  const ids = new Set(rules.map((r) => r && r.id));
  for (const id of options && options.requiredRuleIds ? options.requiredRuleIds : []) {
    if (!ids.has(id)) throw new Error('missing required rule ' + id + ': 装载失败');
  }
  const markers = options && options.requiredRuntimeMarkers ? options.requiredRuntimeMarkers : [];
  const allText = rules.map((r) => JSON.stringify(r)).join('\n');
  for (const marker of markers) {
    if (!allText.includes(marker)) throw new Error('missing runtime marker ' + marker + ': 装载失败');
  }
}

function compileRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('invalid rule entry');
  if (typeof rule.id !== 'string' || rule.id.length === 0) throw new Error('invalid rule id');
  if (typeof rule.kind !== 'string' || !SUPPORTED_KINDS.has(rule.kind)) throw new Error('unknown rule kind: ' + String(rule.kind));
  if (typeof rule.scope !== 'string' || typeof rule.msg !== 'string') throw new Error('invalid rule scope/msg: ' + rule.id);
  if (rule.kind === 'required_all_tokens' && (!Array.isArray(rule.values) || rule.values.length === 0 || !rule.values.every((v) => typeof v === 'string' && v.length > 0))) throw new Error('invalid required_all_tokens values: ' + rule.id);
  if (rule.kind === 'forbidden_pattern' && (typeof rule.value !== 'string' || rule.value.length === 0)) throw new Error('invalid forbidden_pattern value: ' + rule.id);
  if (rule.kind === 'required_text' && (typeof rule.value !== 'string' || rule.value.length === 0)) throw new Error('invalid required_text value: ' + rule.id);
  if (rule.kind === 'forbidden_cooccurrence' && (typeof rule.first !== 'string' || rule.first.length === 0 || typeof rule.second !== 'string' || rule.second.length === 0)) throw new Error('invalid forbidden_cooccurrence first/second: ' + rule.id);
  try {
    return {
      ...rule,
      scopeRe: new RegExp(rule.scope, 'm'),
      valueRe: rule.kind === 'forbidden_pattern' ? new RegExp(rule.value, 'm') : null,
      firstRe: rule.kind === 'forbidden_cooccurrence' ? new RegExp(rule.first, 'm') : null,
      secondRe: rule.kind === 'forbidden_cooccurrence' ? new RegExp(rule.second, 'm') : null,
    };
  } catch (error) {
    throw new Error('invalid rule regex: ' + rule.id, { cause: error });
  }
}

function parseFrontmatter(text) {
  const lines = String(text || '').split(/\r?\n/);
  if ((lines[0] || '').trim() !== '---') return { present: false, tools: [] };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return { present: false, tools: [] };
  const tools = [];
  let inTools = false;
  let toolsIndent = -1;
  let blockScalarIndent = -1;
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const blockMatch = /^([ \t]*)(?:[\w-]+[ \t]*:[ \t]*)?[|>][+-]?[ \t]*$/.exec(line);
    if (blockMatch) { blockScalarIndent = blockMatch[1].length; continue; }
    if (blockScalarIndent >= 0) {
      if (line.trim() === '') continue;
      const indent = /^([ \t]*)/.exec(line)[1].length;
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    // 根级锚定：仅零缩进 `tools:` 作为挂载面清单头——缩进的 `metadata.tools` 等嵌套
    //   形态不激活解析，其子项不得冒充根级挂载面（use_skill 豁免只认根级声明）。
    if (/^tools[ \t]*:[ \t]*$/.test(line)) {
      inTools = true;
      toolsIndent = -1;   // 成员基准层待首个直接列表项确定（零缩进与缩进列表皆为合法直接成员形态）
      continue;
    }
    if (!inTools) continue;
    // 纯标记行（裸 `-`）不携带成员 token。基准未确立时（toolsIndent === -1）它设立
    //   成员基准层但不记入 tools——若不识别，基准会留待其后更深缩进的行确立，使嵌套成员
    //   反而冒充首个「直接成员」误触 allowUseSkill 豁免。基准已确立后，缩进更浅的裸 `-` 行
    //   意味着 tools 列表已终结（YAML 语义）——必须终止解析，防止后续更深缩进的行被
    //   错误收编为 tools 直接成员。
    const bareMarker = /^([ \t]*)-[ \t]*$/.exec(line);
    if (bareMarker) {
      if (toolsIndent === -1) toolsIndent = bareMarker[1].length;
      else if (bareMarker[1].length < toolsIndent) inTools = false;
      continue;
    }
    const item = /^([ \t]*)-\s*([^\s]+)[ \t]*$/.exec(line);
    if (item) {
      const indent = item[1].length;
      if (toolsIndent === -1) { toolsIndent = indent; tools.push(item[2]); continue; }
      if (indent < toolsIndent) { inTools = false; continue; }  // 列表终结语义
      if (indent === toolsIndent) { tools.push(item[2]); continue; }
      continue;           // 更深缩进＝嵌套序列成员，非直接成员——不计入也不终止 tools 解析
    }
    if (line.trim() !== '' && !/^[ \t]+/.test(line)) inTools = false;
  }
  return { present: true, tools };
}

export function evaluateSchemaRules(files, options) {
  const rules = options && options.schema && options.schema.ruleExecutor && options.schema.ruleExecutor.rules;
  ensureLoaded(rules, options);
  const compiled = rules.map(compileRule);
  const violations = [];
  const requiredIds = new Set((options && options.requiredRuleIds) || []);
  for (const rule of compiled) {
    for (const file of files || []) {
      const path = file && typeof file.path === 'string' ? file.path : '';
      const text = file && typeof file.text === 'string' ? file.text : '';
      const fm = parseFrontmatter(text);
      if (!rule.scopeRe.test(path)) continue;
      if (rule.kind === 'required_text') {
        const satisfied = text.includes(rule.value) || (rule.allowUseSkill === true && fm.present && fm.tools.includes('use_skill'));
        if (!satisfied) {
          violations.push({ id: 'schema-rule-' + rule.id, path, msg: rule.msg });
        }
        continue;
      }
      if (rule.kind === 'required_all_tokens') {
        const missing = rule.values.filter((token) => !text.includes(token));
        if (missing.length > 0) {
          violations.push({ id: 'schema-rule-' + rule.id, path, msg: rule.msg + ' missing: ' + missing.join(',') });
        }
        continue;
      }
      if (rule.kind === 'forbidden_pattern') {
        if (rule.valueRe.test(text)) {
          violations.push({ id: 'schema-rule-' + rule.id, path, msg: rule.msg });
        }
        continue;
      }
      const outsideFence = stripFenced(text);
      if (rule.firstRe.test(outsideFence) && rule.secondRe.test(outsideFence)) {
        // 末次有效裁决感知（作用域收窄）：仅 ledger-nonzero-go-forbidden 适用——该规则下
        //   末次裁决为 GO（或全文无裁决行）时记违规，末次为 NO-GO/ESCALATE 时放行
        //   （覆盖场景见 lastEffectiveVerdict 注释）。其他共现规则不看 VERDICT 行，
        //   顺序无关共现即违规（自定义 {first:'^A$',second:'^B$'} 遇 A\nB\nVERDICT: NO-GO
        //   必须仍判违规，不得蹭末次裁决豁免）。
        if (LAST_VERDICT_RULE_IDS.has(rule.id)) {
          const last = lastEffectiveVerdict(outsideFence);
          if (last !== null && last !== 'GO') continue;
        }
        violations.push({ id: 'schema-rule-' + rule.id, path, msg: rule.msg });
      }
    }
  }
  // 零命中守卫：requiredRuleIds 内的规则若在生产传入 files 中 scope 零命中，说明规则未到达
  //   任何应检文件——闸静默失效，按该规则自身 id 记违规（id 已在 RUNTIME_GATE_IDS 登记）。
  for (const rule of compiled) {
    if (!requiredIds.has(rule.id)) continue;
    let hits = 0;
    for (const file of files || []) {
      const path = file && typeof file.path === 'string' ? file.path : '';
      if (rule.scopeRe.test(path)) hits += 1;
    }
    if (hits === 0) violations.push({ id: 'schema-rule-' + rule.id, path: rule.scope, msg: rule.msg + '（scope 零命中：规则未覆盖任何生产文件）' });
  }
  return violations;
}

export { parseFrontmatter };
