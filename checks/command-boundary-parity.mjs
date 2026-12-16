import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 共享掩码扫描器（单源）：字符串感知（'…'、"…"、`…` 与 \ 转义），区分真实注释与引号内文本。
//   mode='mask'：注释与反引号模板内容→等长空格（换行保留），位置语义不变；' 与 " 字符串逐字保留（键值/名称值须在）。
//   mode='strip'：注释直接移除；字符串（含模板内容）逐字保留。
export function maskSourceComments(source, mode) {
  const src = String(source || '');
  const out = [];
  let i = 0;
  let quote = null;
  // 1307：最后有效（非空白）输出字符——正则字面量允许位判定（前导为串首或运算符/分隔符集）。
  let lastSig = '';
  // 尾部标识符词——return/typeof/case 等关键字后是正则允许位（`return /[/*]+/` 不得误判块注释）。
  let lastWord = '';
  const REGEX_ALLOWED_AFTER_KEYWORDS = new Set(['return', 'typeof', 'case', 'delete', 'void', 'throw', 'new', 'in', 'of', 'yield', 'await', 'instanceof', 'else', 'do']);
  // 控制语句头 `if (…)`/`while (…)`/`for (…)`/`switch (…)` 的闭合 `)` 后是正则允许位
  //   （`if (x) /[/*]/.test(y);` 中的 `/[/*]/` 是正则字面量，不是除法+块注释）。
  //   用括号栈只标记由控制关键字直接开启的 `(`，避免把普通分组 `(a)/(b)` 的 `)` 误判为正则位。
  const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'switch']);
  const parenControlStack = [];
  // 最近一次 `)` 是否关闭控制头（供其后的 `/` 走正则允许位）；普通分组 `)` 为 false/null。
  let lastCloseWasControl = false;
  const regexAllowedAfter = () => lastSig === '' || '(,=:[!&|?{};+-*%~^<>'.includes(lastSig) || (lastSig === ')' && lastCloseWasControl) || REGEX_ALLOWED_AFTER_KEYWORDS.has(lastWord);
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < src.length) { out.push(src[i + 1]); i += 2; continue; }
      if (ch === quote) { quote = null; lastSig = ch; lastWord = ''; }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out.push(ch); lastSig = ch; lastWord = ''; i += 1; continue; }
    if (ch === '`') {
      out.push(ch);
      i += 1;
      while (i < src.length && src[i] !== '`') {
        out.push(mode === 'strip' || src[i] === '\n' ? src[i] : ' ');
        i += 1;
      }
      if (i < src.length) { out.push('`'); i += 1; }
      lastSig = '`';
      lastWord = '';
      continue;
    }
    // 1307：正则字面量允许位上的 `/`（后随非 `/`、非 `*`——`//` 与 `/*` 开头恒为注释，JS 无空正则）
    //   按正则消费：扫至未转义 `/`（`[..]` 类内 `/` 不终止），转义对整体跳过；未遇终止即换行→
    //   回落除法处理（保守与修复前一致，不吞行）。
    if (ch === '/' && regexAllowedAfter() && src[i + 1] !== '/' && src[i + 1] !== '*' && src[i + 1] !== undefined) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length) {
        const c2 = src[j];
        if (c2 === '\n') break;
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '[') inClass = true;
        else if (c2 === ']') inClass = false;
        else if (c2 === '/' && !inClass) { closed = true; j += 1; break; }
        j += 1;
      }
      if (closed) {
        for (let k = i; k < j; k += 1) out.push(mode === 'strip' ? src[k] : ' ');
        i = j;
        lastSig = '/';
        lastWord = '';
        continue;
      }
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { if (mode === 'mask') out.push(' '); i += 1; }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (mode === 'mask') out.push(src[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      i += 2;
      continue;
    }
    // `)` 关闭控制头时，其后的 `/` 可能是正则字面量；先把显著字符/栈状态落定，
    //   使下方正则消费分支能读到 lastSig===')' && lastCloseWasControl。
    if (ch === ')' && !quote) {
      const isControlClose = parenControlStack.pop() === true;
      out.push(ch);
      lastSig = ')';
      lastCloseWasControl = isControlClose;
      lastWord = '';
      i += 1;
      continue;
    }
    out.push(ch);
    if (!/\s/.test(ch)) {
      if (ch === '(') parenControlStack.push(CONTROL_KEYWORDS.has(lastWord));
      lastSig = ch;
      lastWord = /[\w$]/.test(ch) ? lastWord + ch : '';
    }
    i += 1;
  }
  return out.join('');
}

export function extractKeyArray(source, name) {
  const re = new RegExp('(?:(?<=^)|(?<=\\n))[ \\t]*const\\s+' + name + '\\s*=\\s*\\[([^\\]]*)\\]');
  const match = re.exec(maskSourceComments(String(source || '').replace(/^\uFEFF/, ''), 'mask'));
  if (!match) throw new Error('missing key array: ' + name);
  const keys = [...match[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] || m[2]);
  return keys;
}

// 尾逗号移除（字符串感知）：`,` 后随空白再遇 `}`/`]` 即丢弃；"…" 字符串内逗号不移除。
function stripJsonTrailingCommas(text) {
  const src = String(text || '');
  const out = [];
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < src.length) { out.push(src[i + 1]); i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') { quote = ch; out.push(ch); continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j += 1;
      if (src[j] === '}' || src[j] === ']') continue;
    }
    out.push(ch);
  }
  return out.join('');
}

function parseJsoncText(text) {
  const src = stripJsonTrailingCommas(maskSourceComments(text, 'strip'));
  try { return JSON.parse(src); } catch (error) { throw new Error('kilo-jsonc-invalid: ' + error.message, { cause: error }); }
}

function normalizePermissionBash(bash) {
  // 合法字符串白名单（字符串 "allow" 应作为审批基线违规报告，而非加载错误）：
  //   trim+fold ∈ {allow,ask,deny} 包装为 {"*": 原值} 进既有三态；包装保留原值，大小写折叠由既有判定面承载。
  if (typeof bash === 'string') {
    const folded = bash.trim().toLowerCase();
    if (['allow', 'ask', 'deny'].includes(folded)) return { '*': bash };
    throw new Error('missing permission.bash map');
  }
  // 非白名单字符串已在上行抛出；数字/布尔/null/数组维持现有校验面（missing 抛，与现状不可区分＝「保留对其他无效配置的现有校验」）。
  if (typeof bash !== 'object' || bash === null || Array.isArray(bash)) throw new Error('missing permission.bash map');
  return bash;
}

function classifyHostBashMap(bash) {
  // `*` 作为基线规则保留其声明位置一并纳入有序 rules，供终局 last-match-wins
  //   （从基线默认 'ask' 起按声明序覆盖）；baseline 单独保留供三态检查原样不动。
  //   selected（allow/deny）继续剔除 `*`，避免基线值被当作具体键进入方向性冲突循环。
  const selected = (decision) => Object.keys(bash).filter((k) => k !== '*' && bash[k] === decision);
  const rules = Object.keys(bash).map((key) => ({ key, value: bash[key] }));
  return { baseline: bash['*'] === undefined ? null : bash['*'], allow: selected('allow'), deny: selected('deny'), rules, undeclared: false };
}

export function parseHostBashMap(text) {
  const parsed = parseJsoncText(text);
  const bash = parsed && parsed.permission && parsed.permission.bash;
  // 缺键（undefined）＝未声明状态，返回不抛错（与 checkCommandBoundaryParity 的 baseline===null
  //   warning 设计对齐——宿主默认 Ask）；显式格式错误（null/数字/布尔/空串/数组/非白名单字符串）仍抛。
  if (bash === undefined) return { baseline: null, allow: [], deny: [], rules: [], undeclared: true };
  if (!bash) throw new Error('missing permission.bash map');
  return classifyHostBashMap(normalizePermissionBash(bash));
}

// 按宿主装载顺序（kilo.json → kilo.jsonc）读取多个存在配置文件，浅合并 permission.bash
//   （后面的文件覆盖同名键），合并结果交统一校验/分类面；全部缺 permission.bash＝未声明状态。
export function parseHostBashMapMerged(texts) {
  let merged = null;
  for (const text of Array.isArray(texts) ? texts : []) {
    const parsed = parseJsoncText(text);
    const bash = parsed && parsed.permission && parsed.permission.bash;
    if (bash === undefined) continue;
    if (!bash) throw new Error('missing permission.bash map');
    merged = Object.assign({}, merged || {}, normalizePermissionBash(bash));
  }
  if (merged === null) return { baseline: null, allow: [], deny: [], rules: [], undeclared: true };
  return classifyHostBashMap(merged);
}

export function parseBoundaryDoc(text, path) {
  const src = String(text || '');
  const heading = /^##\s+命令边界总表/m.test(src);
  const pointer = /mcp\/plan-governor\.js/.test(src) && /ALLOW_KEYS/.test(src) && /DENY_KEYS/.test(src) && /FORBIDDEN_KEYS/.test(src);
  const authorization = /其余.*Ask|人工授权/.test(src);
  const structure = /结构面警示/.test(src) || /结构闸/.test(src);
  const keyLines = src.split(/\r?\n/).filter((line) => /^\s*-\s*(?:\*\*)?(?:允许|拒绝|禁入|allow|deny)(?:\*\*)?\s*[：:]/.test(line));
  const keyTable = keyLines.some((line) => {
    const stripped = line
      .replace(/`mcp\/plan-governor\.js`/g, '')
      .replace(/`ALLOW_KEYS`/g, '')
      .replace(/`DENY_KEYS`/g, '')
      .replace(/`FORBIDDEN_KEYS`/g, '');
    const tokens = [...stripped.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    return tokens.filter((token) => /\s|\*/.test(token)).length >= 2;
  });
  return { path, heading, pointer, authorization, structure, keyTable, text: src };
}

export function checkCommandBoundaryParity(input) {
  const violations = [];
  const warnings = [];
  const governor = input && input.governor ? String(input.governor) : '';
  const allow = extractKeyArray(governor, 'ALLOW_KEYS');
  const deny = extractKeyArray(governor, 'DENY_KEYS');
  const forbidden = extractKeyArray(governor, 'FORBIDDEN_KEYS');
  const prefixes = extractKeyArray(governor, 'PWSH_CMDLET_PREFIXES');
  const host = input && input.host ? input.host : { baseline: null, allow: [], deny: [] };
  // permission.bash["*"] 基线三态：'allow'＝未登记键默认放行，记违规（command-boundary-host-baseline-not-ask，
  //   id 已登记于 invariants COMMAND_BOUNDARY_PARITY_GATE_IDS）；null＝缺键（宿主默认 Ask），记 warning；
  //   'ask' 零动作。字符串值一律 fold 小写后比较（大小写变体不逃判）；非字符串非 null 值为
  //   畸形声明，记 command-boundary-host-baseline-invalid 违规（id 同登记面），不静默降为 'ask' 面。
  const fold = (value) => String(value).toLowerCase();
  const keyMatches = (left, right) => {
    const a = fold(left);
    const b = fold(right);
    if (a.endsWith('*')) return b.startsWith(a.slice(0, -1));
    return a === b;
  };
  const hostAllow = (host.allow || []).map(fold);
  const hostDeny = (host.deny || []).map(fold);
  // 冲突判定分两档：宿主键精确/更窄于 governor deny/forbidden 键（方向性命中）＝真冲突，
  //   记违规；宿主通配键更宽（覆盖 governor deny 子形态）＝权限不对称，降 warning 不阻断——
  //   宿主权限层与 MCP 执法面非叠加链，宽化可能是用户有意区分，仅提示核对。
  //   unknown 告警路径保持既有方向性匹配，不在此对称化。
  //   不对称（宿主键更宽）判定：反向匹配命中而正向未命中——宿主 allow `git*` 覆盖 governor
  //   deny `git add*` 时正向 keyMatches(deny, host)=false、反向 keyMatches(host, deny)=true。
  //   对称面：宿主 deny 宽于 governor allow 走同一判定（hostBroaderConflict(hostDeny, govAllow)）
  //   并同样降级 warning——两向不对称一律 warning 不阻断；两向精确/更窄冲突一律违规。
  const hostBroaderConflict = (hostKey, govKey) => keyMatches(hostKey, govKey) && !keyMatches(govKey, hostKey);
  const baselineRaw = host.baseline;
  const baselineFolded = typeof baselineRaw === 'string' ? fold(baselineRaw) : null;
  if (baselineFolded === 'allow') {
    violations.push({ id: 'command-boundary-host-baseline-not-ask', path: 'kilo.jsonc', key: '*', msg: 'host permission.bash["*"] baseline allow: 未登记键默认放行，绕开治理审批' });
  } else if (baselineRaw === null) {
    warnings.push({ id: 'command-boundary-host-baseline-unknown', path: 'kilo.jsonc', msg: 'host permission.bash["*"] 基线未声明（宿主默认 Ask），按未知基线记录 warning' });
  } else if (baselineFolded !== 'ask') {
    violations.push({ id: 'command-boundary-host-baseline-invalid', path: 'kilo.jsonc', key: '*', msg: 'host permission.bash["*"] 基线畸形（仅允许 allow/ask/缺键三形态）: ' + JSON.stringify(baselineRaw) });
  }
  for (const rawKey of host.allow || []) {
    if (deny.some((key) => keyMatches(key, rawKey)) || forbidden.some((key) => keyMatches(key, rawKey))) {
      violations.push({ id: 'command-boundary-host-allow-conflicts-deny', path: 'kilo.jsonc', key: rawKey, msg: 'host allow key conflicts with governor deny/forbidden: ' + rawKey });
    } else if (deny.some((key) => hostBroaderConflict(rawKey, key)) || forbidden.some((key) => hostBroaderConflict(rawKey, key))) {
      warnings.push({ id: 'command-boundary-host-allow-asymmetric-broader', path: 'kilo.jsonc', key: rawKey, msg: 'host allow key 宽于 governor deny/forbidden 键（权限不对称，可能是用户有意区分；宿主与 MCP 非叠加执法链，仅提示核对）: ' + rawKey });
    } else if (!allow.some((key) => keyMatches(key, rawKey))) warnings.push({ id: 'command-boundary-host-allow-unknown', path: 'kilo.jsonc', key: rawKey, msg: 'host-only allow key: ' + rawKey });
  }
  for (const rawKey of host.deny || []) {
    if (allow.some((key) => keyMatches(key, rawKey))) {
      violations.push({ id: 'command-boundary-host-deny-conflicts-allow', path: 'kilo.jsonc', key: rawKey, msg: 'host deny key conflicts with governor allow: ' + rawKey });
    } else if (allow.some((key) => hostBroaderConflict(rawKey, key))) {
      warnings.push({ id: 'command-boundary-host-deny-asymmetric-broader', path: 'kilo.jsonc', key: rawKey, msg: 'host deny key 宽于 governor allow 键（权限不对称，与 host-allow-asymmetric-broader 对称降级为 warning；宿主与 MCP 非叠加执法链，仅提示核对）: ' + rawKey });
    } else if (!deny.some((key) => keyMatches(rawKey, key))) warnings.push({ id: 'command-boundary-host-deny-unknown', path: 'kilo.jsonc', key: rawKey, msg: 'host-only deny key: ' + rawKey });
  }
  // 按规则原始声明序、以 Kilo「后匹配规则优先」计算每条宿主规则的终局决策（代表命令＝键去通配符），
  //   与 governor 决策比对；极性冲突复用既有已登记阻断 id（精确比对已按同键记违规的不重复记）。
  //   既有精确冲突阻断（上方两循环）全部保留不动。
  const hostRules = Array.isArray(host.rules) ? host.rules : [];
  if (hostRules.length > 0) {
    const foldRules = hostRules.map((rule) => ({
      key: fold(String(rule && rule.key)),
      value: rule && rule.value !== undefined && rule.value !== null ? fold(String(rule.value)) : '',
    }));
    const hostFinalDecision = (rep) => {
      let decision = baselineFolded === null ? 'ask' : baselineFolded;
      for (const rule of foldRules) if (keyMatches(rule.key, rep)) decision = rule.value;
      return decision;
    };
    const govDecision = (rep) => {
      if (forbidden.some((key) => keyMatches(fold(key), rep))) return 'forbidden';
      if (deny.some((key) => keyMatches(fold(key), rep))) return 'deny';
      if (allow.some((key) => keyMatches(fold(key), rep))) return 'allow';
      return 'ask';
    };
    for (const rule of hostRules) {
      const rawKey = String(rule && rule.key);
      const rep = fold(rawKey).replace(/\*/g, '').trim();
      if (!rep) continue;
      const hostDecision = hostFinalDecision(rep);
      const gov = govDecision(rep);
      let conflictId = null;
      if (hostDecision === 'allow' && (gov === 'deny' || gov === 'forbidden')) conflictId = 'command-boundary-host-allow-conflicts-deny';
      else if (hostDecision === 'deny' && gov === 'allow') conflictId = 'command-boundary-host-deny-conflicts-allow';
      if (conflictId && !violations.some((v) => v.id === conflictId && v.key === rawKey)) {
        violations.push({ id: conflictId, path: 'kilo.jsonc', key: rawKey, msg: 'host 规则按声明序后匹配优先的终局决策与 governor 冲突: ' + rawKey + ' → host=' + hostDecision + ' governor=' + gov });
      }
    }
  }
  for (const key of allow) {
    if (!hostAllow.some((hostKey) => keyMatches(key, hostKey))) warnings.push({ id: 'command-boundary-governor-allow-missing-in-host', path: 'kilo.jsonc', key, msg: 'governor allow key missing from host allow map: ' + key });
  }
  for (const key of deny) {
    if (!hostDeny.some((hostKey) => keyMatches(key, hostKey))) warnings.push({ id: 'command-boundary-governor-deny-missing-in-host', path: 'kilo.jsonc', key, msg: 'governor deny key missing from host deny map: ' + key });
  }
  if (!Array.isArray(forbidden) || forbidden.length === 0) violations.push({ id: 'command-boundary-forbidden-empty', path: 'mcp/plan-governor.js', msg: 'FORBIDDEN_KEYS must be non-empty' });
  if (!Array.isArray(prefixes) || prefixes.length === 0) violations.push({ id: 'command-boundary-pwsh-prefixes-empty', path: 'mcp/plan-governor.js', msg: 'PWSH_CMDLET_PREFIXES must be non-empty' });
  const prefixSet = new Set(prefixes.map(fold));
  for (const key of allow) {
    const stem = fold(key).endsWith('*') ? fold(key).slice(0, -1) : fold(key);
    if (/^[a-z]+-[a-z-]+$/.test(stem) && !prefixSet.has(stem)) {
      violations.push({ id: 'command-boundary-pwsh-prefixes-misaligned', path: 'mcp/plan-governor.js', key, msg: 'PowerShell cmdlet allow key missing from PWSH_CMDLET_PREFIXES: ' + key });
    }
  }
  const structureAnchor = input && typeof input.structureAnchor === 'string' ? input.structureAnchor : null;
  let structureAnchorParsed = null;
  if (structureAnchor !== null) {
    const requiredTokens = ['-c', '-Command', '复合链', '命令内换行', '重定向', '命令替换', '反引号', '$', '--output', '外部进程派生参数'];
    const missing = requiredTokens.filter((token) => !structureAnchor.includes(token));
    structureAnchorParsed = { present: true, missing, duplicated: false };
    if (missing.length > 0) {
      violations.push({ id: 'command-boundary-structure-anchor-incomplete', path: 'spec/anchor-library/command-structure-gates.md', msg: 'structure anchor missing tokens: ' + missing.join(',') });
    }
  }
  const srcHas = (parsed, token) => Boolean(parsed && parsed.text && parsed.text.includes(token));
  const docs = (input && input.docs) || [];
  const requiredDocs = ['skills/plan-file-first/SKILL.md', 'skills/pwsh-gnu-bridge/SKILL.md', 'skills/README.md'];
  for (const required of requiredDocs) {
    if (!docs.some((d) => d.path === required)) violations.push({ id: 'command-boundary-doc-missing', path: required, msg: 'required command-boundary document input missing' });
  }
  const docsParsed = docs.map((doc) => parseBoundaryDoc(doc.text, doc.path));
  const antiRegressionDocs = (input && Array.isArray(input.antiRegressionDocs)) ? input.antiRegressionDocs : [];
  const antiRegressionDocsParsed = antiRegressionDocs.map((doc) => parseBoundaryDoc(doc.text, doc.path));
  for (const parsed of docsParsed) {
    if (parsed.path === 'skills/README.md') {
      if (!parsed.pointer) violations.push({ id: 'command-boundary-doc-single-source-missing', path: parsed.path, msg: 'README must point to ALLOW_KEYS/DENY_KEYS/FORBIDDEN_KEYS in mcp/plan-governor.js' });
      continue;
    }
    if (!parsed.heading) violations.push({ id: 'command-boundary-doc-heading-missing', path: parsed.path, msg: 'command boundary heading missing' });
    if (!parsed.pointer) violations.push({ id: 'command-boundary-doc-single-source-missing', path: parsed.path, msg: 'single-source pointer missing' });
    if (!parsed.authorization) violations.push({ id: 'command-boundary-doc-authorization-missing', path: parsed.path, msg: 'Ask/authorization semantics missing' });
    if (!parsed.structure) violations.push({ id: 'command-boundary-doc-structure-missing', path: parsed.path, msg: 'structure-gate semantics missing' });
    if (structureAnchor !== null && parsed.path !== 'skills/README.md') {
      const hasRef = srcHas(parsed, 'spec/anchor-library/command-structure-gates.md') && srcHas(parsed, 'command-boundary-structure-gate');
      if (!hasRef) violations.push({ id: 'command-boundary-doc-structure-anchor-missing', path: parsed.path, msg: 'command boundary section must reference the shared structure anchor' });
      const duplicatedTokens = ['复合链', '命令内换行', '命令替换', '--output', '外部进程派生参数'];
      if (duplicatedTokens.some((token) => srcHas(parsed, token))) {
        violations.push({ id: 'command-boundary-doc-structure-duplicated', path: parsed.path, msg: 'shared structure-gate prose must live only in the anchor file' });
      }
    }
    if (parsed.keyTable) violations.push({ id: 'command-boundary-doc-key-table', path: parsed.path, msg: 'full key table must not be reproduced in skill prose' });
  }
  for (const parsed of antiRegressionDocsParsed) {
    if (parsed.keyTable) violations.push({ id: 'command-boundary-doc-key-table', path: parsed.path, msg: 'full key table must not be reproduced in generated runtime docs' });
  }
  return { violations, warnings, docsParsed: docsParsed.concat(antiRegressionDocsParsed), antiRegressionDocsParsed, structureAnchorParsed, extracted: { allow, deny, forbidden, prefixes } };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');

export function loadCommandBoundaryParity(root = DEFAULT_ROOT, options = {}) {
  const governor = fs.readFileSync(path.join(root, 'mcp', 'plan-governor.js'), 'utf8');
  // 默认装载按宿主顺序 kilo.json → kilo.jsonc 读取所有存在文件，浅合并 permission.bash
  //   （jsonc 覆盖同名键）后交统一校验/分类面；皆无时回落首候选（未知基线警告照旧）。
  //   显式 configPath 行为不变；无效 JSONC 与已声明但格式无效的 Bash 规则仍抛（parseHostBashMap 同源面）。
  const hostConfigDir = path.join(os.homedir(), '.config', 'kilo');
  let host;
  let configPath;
  if (options.configPath) {
    configPath = options.configPath;
    const hostText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
    host = hostText === null ? { baseline: null, allow: [], deny: [] } : parseHostBashMap(hostText);
  } else {
    const defaultCandidates = ['kilo.json', 'kilo.jsonc'].map((name) => path.join(hostConfigDir, name));
    const existing = defaultCandidates.filter((p) => fs.existsSync(p));
    configPath = existing[0] || defaultCandidates[0];
    host = existing.length === 0
      ? { baseline: null, allow: [], deny: [] }
      : parseHostBashMapMerged(existing.map((p) => fs.readFileSync(p, 'utf8')));
  }
  const docs = [
    'skills/plan-file-first/SKILL.md',
    'skills/pwsh-gnu-bridge/SKILL.md',
    'skills/README.md',
  ].map((rel) => ({ path: rel, text: fs.readFileSync(path.join(root, rel), 'utf8') }));
  const generatedEntryPaths = [
    'kilocode/AGENTS.md',
    'kilocode/agents/plan-writer-sp.md',
    'kilocode/agents/plan-reviewer-sp.md',
    'kilocode/agents/pr-reviewer-sp.md',
    'codebuddy/AGENTS.md',
    'codebuddy/agents/plan-writer-sp.md',
    'codebuddy/agents/plan-reviewer-sp.md',
    'codebuddy/agents/pr-reviewer-sp.md',
    'zcode/AGENTS.md',
    'zcode/agents/plan-writer-subagent-sp.md',
    'zcode/agents/plan-reviewer-subagent-sp.md',
    'zcode/agents/pr-reviewer-subagent-sp.md',
  ];
  const runtimePackPaths = [];
  for (const platform of ['kilocode', 'codebuddy', 'zcode']) {
    for (const role of ['plan-writer', 'plan-reviewer', 'pr-reviewer', 'execution']) {
      runtimePackPaths.push(`skills/runtime-${platform}-${role}-governance/SKILL.md`);
    }
  }
  const antiRegressionDocs = ['skills/README.md', ...runtimePackPaths, ...generatedEntryPaths]
    .map((rel) => ({ path: rel, text: fs.readFileSync(path.join(root, rel), 'utf8') }));
  const structureAnchor = fs.readFileSync(path.join(root, 'spec', 'anchor-library', 'command-structure-gates.md'), 'utf8');
  return { governor, host, docs, antiRegressionDocs, configPath, structureAnchor };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const result = checkCommandBoundaryParity(loadCommandBoundaryParity());
    for (const v of result.violations) console.log(`FAIL ${v.id} :: ${v.msg}`);
    for (const w of result.warnings || []) console.log(`WARN ${w.id} :: ${w.msg}`);
    if (result.violations.length === 0) console.log('COMMAND-BOUNDARY-PARITY ALL OK');
    else console.log('COMMAND-BOUNDARY-PARITY FAILURES=' + result.violations.length);
    process.exit(result.violations.length === 0 ? 0 : 1);
  } catch (error) {
    console.log('COMMAND-BOUNDARY-PARITY LOAD-FAULT: ' + (error && error.message ? error.message : String(error)));
    process.exit(2);
  }
}
