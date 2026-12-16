// 替换块保真度闸：校验主计划冻结的 REPL[...] 是否等于声明块、是否以完整行落位，产紧凑机读清单。
// 只上报候选（applied/not_applied/missing_file/prose_skip/malformed），绝不改写任何 verdict。
// 由 Files 表派生代码文件集，代码文件必须以非 prose REPL 冻结，prose 不得指向代码扩展名目标。
// --out 与 target 读写面做工作区根锚定 + 符号链接 + 已存在即拒（O_EXCL）收容。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scanFences } from './invariants.mjs';
import { parseFilesTables, isCodePath } from './plan-files.mjs';

const BACKTICK = String.fromCharCode(96);
const BEGIN_RE = /^REPL\[([^\]]+)\]_BEGIN\s+target=(\S+)\s+mode=(modify|create|prose)\s*$/;
const MALFORMED_BEGIN_RE = /^REPL\[([^\]]+)\]_BEGIN\b/;
const FENCE_RE = new RegExp('^' + BACKTICK.repeat(3) + '|~{3}');
function endRe(id) { return new RegExp('^REPL\\[' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\]_END\\s*$'); }

function fencedMask(text) {
  const src = String(text || '');
  const lines = src.split(/\r?\n/);
  const { pairs, unclosed } = scanFences(src);
  const fenced = new Array(lines.length).fill(false);
  for (const p of pairs) {
    for (let i = Math.max(0, p.openLine - 1); i <= Math.min(lines.length - 1, p.closeLine - 1); i += 1) fenced[i] = true;
  }
  for (const openLine of unclosed) {
    for (let i = Math.max(0, openLine - 1); i < lines.length; i += 1) fenced[i] = true;
  }
  return { lines, fenced };
}

// REPL body／围栏声明块共享边界归一（单一事实源）：先剥最外层空行，再确认首尾围栏为
//   覆盖全 body 的同一对（scanFences 配对 openLine=1..closeLine=length）才脱围栏。
//   parseReplacementContract 的 body 侧与 parseDeclaredReplacementBlocks 的 selfFenced
//   判定共用本函数——修复：BEGIN 后隔一空行的合法围栏声明块此前在声明侧因 bodyFirst
//   为空行被判 selfFenced=false，整个正文域被中和（declared 集丢失 → 误报
//   body-not-a-declared-block 假红）。非围栏 body 与非同对围栏保留原行为。
function normalizeFencedBody(bodyLines) {
  const body = bodyLines.slice();
  while (body.length && body[0].trim() === '') body.shift();
  while (body.length && body[body.length - 1].trim() === '') body.pop();
  let selfFenced = false;
  if (body.length >= 2 && FENCE_RE.test(body[0].trim()) && FENCE_RE.test(body[body.length - 1].trim())) {
    const { pairs } = scanFences(body.join('\n'));
    if (pairs.some((pair) => pair.openLine === 1 && pair.closeLine === body.length)) {
      body.shift(); body.pop(); selfFenced = true;
    }
  }
  return { body, selfFenced };
}

export function parseReplacementContract(planText) {
  const { lines, fenced } = fencedMask(planText);
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const m = lines[i].match(BEGIN_RE);
    if (!m) {
      const bad = lines[i].match(MALFORMED_BEGIN_RE);
      if (bad) entries.push({ id: bad[1], target: '-', mode: 'malformed', body: null, error: 'malformed-begin' });
      continue;
    }
    const id = m[1]; const target = m[2]; const mode = m[3];
    const re = endRe(id);
    let j = -1;
    for (let k = i + 1; k < lines.length; k += 1) {
      if (!fenced[k] && re.test(lines[k])) { j = k; break; }
    }
    if (j < 0) { entries.push({ id, target, mode, body: null, error: 'unterminated' }); continue; }
    const body = normalizeFencedBody(lines.slice(i + 1, j)).body;
    entries.push({ id, target, mode, body: body.join('\n'), error: null });
  }
  return entries;
}

// 声明内容与 REPL body 用同一种 CRLF 分行规则；围栏内的空行属于正文。
// REPL 正文（BEGIN/END 域）内嵌围栏不构成声明块：先中和正文域内的行，再做全文围栏配对——
//   否则正文内围栏与他处声明围栏错位配对，正文内容被计为独立声明集成员（假声明放行）。
export function parseDeclaredReplacementBlocks(planText) {
  const src = String(planText || '');
  const { lines, fenced } = fencedMask(src);
  const bodyLines = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const m = lines[i].match(BEGIN_RE);
    if (!m) continue;
    const re = endRe(m[1]);
    for (let k = i + 1; k < lines.length; k += 1) {
      if (!fenced[k] && re.test(lines[k])) {
        // 仅当 REPL body 本身未被围栏包裹（归一后首/末行非围栏或非同对）时，中和其内部
        // 围栏；常规「围栏即 body 声明」形态保持原样，避免把合法声明块误中和。边界归一
        // （剥外围空行 + 同对围栏确认）与 parseReplacementContract 共用 normalizeFencedBody。
        const nb = normalizeFencedBody(lines.slice(i + 1, k));
        if (!nb.selfFenced) { for (let n = i + 1; n < k; n += 1) bodyLines.add(n); }
        break;
      }
    }
  }
  const masked = lines.map((l, i) => (bodyLines.has(i) ? '' : l));
  const { pairs } = scanFences(masked.join('\n'));
  return new Set(pairs.map(({ openLine, closeLine }) => masked.slice(openLine, closeLine - 1).join('\n')));
}

// 落位须命中连续完整行；返回全部匹配区间的起始行下标（可多区间）；丢弃分行产生的 EOF 空元素，不丢弃实际空行。
function lineAlignedRanges(text, body) {
  const tLines = text.split(/\r?\n/);
  if (tLines[tLines.length - 1] === '') tLines.pop();
  const bLines = body.split('\n');
  const ranges = [];
  if (bLines.length === 0) return ranges;
  outer:
  for (let i = 0; i + bLines.length <= tLines.length; i += 1) {
    for (let j = 0; j < bLines.length; j += 1) {
      if (tLines[i + j] !== bLines[j]) continue outer;
    }
    ranges.push(i);
  }
  return ranges;
}
// 仅对匹配区间做注释区判定——区间内所有行在注释掩码后均无可见字符（且原文至少有一处可见字符）
//   才视为完全位于注释内；含注释与代码的混合区间保留为有效匹配。
function rangeFullyInComments(textLines, maskedLines, start, len) {
  let hasContent = false;
  for (let k = start; k < start + len; k += 1) {
    if ((textLines[k] || '').trim() !== '') hasContent = true;
    if ((maskedLines[k] || '').trim() !== '') return false;
  }
  return hasContent;
}

// 注释掩码（保持行结构与等长空白）：替换块整体位于注释区（//、/* */、#、<!-- -->）时，
//   原文直读仍可产出连续整行匹配而误报 applied——匹配前按目标扩展名把注释区替换为等长空白。
//   JS 面状态机思路参考 checks/command-boundary-parity.mjs 的 maskSourceComments；差异：
//   字符串字面量内容逐字保留（含串内 `//`、模板内容不掩码），只掩注释区。
function maskJsComments(source) {
  const src = String(source || '');
  const out = [];
  // 上下文栈——code 为普通 JS 扫描（正则/行与块注释/引号/花括号计数）；str/tpl 为逐字
  //   推入的文本态。模板文本遇 `${` 升入插值 code 子状态（depth 记插值嵌套深度），配对 `}`
  //   回模板文本态——插值体内的 JavaScript 注释被正常掩码，模板文本 `/*` 按设计逐字保留。
  //   未闭合形态（模板/`${`）按已产出结果保守收敛（掩到 EOF 或原样保留，均有夹具钉住）。
  const stack = [{ kind: 'code', depth: 0, brace: 0 }];
  let i = 0;
  let lastSig = '';
  const regexAllowedAfter = () => lastSig === '' || '(,=:[!&|?{};+-*%~^<>'.includes(lastSig);
  while (i < src.length) {
    const ctx = stack[stack.length - 1];
    const ch = src[i];
    if (ctx.kind === 'str' || ctx.kind === 'tpl') {
      out.push(ch);
      if (ch === '\\' && i + 1 < src.length) { out.push(src[i + 1]); i += 2; continue; }
      if (ch === ctx.ch) { stack.pop(); lastSig = ch; i += 1; continue; }
      if (ctx.kind === 'tpl' && ch === '$' && src[i + 1] === '{') {
        // `$` 与 `{` 在此一次性消费完（i 跳过二者）：源 `{` 不得留给代码帧再计 brace 与二次输出，
        //   否则等长掩码被破坏（`${v}` 变 `${{v}`）且花括号计数虚高。
        out.push('{'); i += 2; lastSig = '{';
        stack.push({ kind: 'code', depth: ctx.depth + 1, brace: 0 });
        continue;
      }
      i += 1;
      continue;
    }
    // str/tpl 帧必须携带外层 code 帧的 depth：插值升栈帧的深度由它 +1 派生，
    //   缺失则闭合 `}` 的深度判定为 NaN 恒 false，帧永不弹出、扫描器停在错误状态。
    if (ch === '"' || ch === "'" || ch === '`') { stack.push({ kind: ch === '`' ? 'tpl' : 'str', ch, depth: ctx.depth || 0 }); out.push(ch); lastSig = ch; i += 1; continue; }
    // 正则字面量允许位上的 `/`（后随非 `//`、`/*`）按正则消费，串内 `//` 不误判为行注释起点。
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
      // 正则字面量原样保留（非注释体，不参与掩码）——本分支只为跳过正则内容、避免其中的
      //   `//`、`/*` 被误判为注释起点；旧实现把整段置空格，含正则的合法替换行（如
      //   `const re = /xyz/;`）掩码后变形 → lineAlignedContains 失配 → 误判 not_applied。
      if (closed) { out.push(src.slice(i, j)); i = j; lastSig = '/'; continue; }
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out.push(' '); i += 1; }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out.push(src[i] === '\n' ? '\n' : ' '); i += 1; }
      i += 2;
      continue;
    }
    if (ch === '{') { ctx.brace += 1; out.push(ch); lastSig = ch; i += 1; continue; }
    if (ch === '}') {
      // 插值 code 子状态：花括号深度归零处的 `}` 闭合 `${`（弹回模板文本态）；
      //   其余为对象/嵌套结构花括号，深度计数后原样推入。
      if (ctx.depth > 0) {
        if (ctx.brace === 0) { stack.pop(); out.push(ch); lastSig = ch; i += 1; continue; }
        ctx.brace -= 1;
      }
      out.push(ch); lastSig = ch; i += 1; continue;
    }
    out.push(ch);
    if (!/\s/.test(ch)) lastSig = ch;
    i += 1;
  }
  return out.join('');
}
// `#` 行注释（.sh/.ps1/.yml/.yaml）：仅行首或空白后且不在引号内时掩至行尾。
function maskHashComments(source) {
  const src = String(source || '');
  const out = [];
  let i = 0;
  let quote = null;
  let atLineStart = true;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < src.length) { out.push(src[i + 1]); i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out.push(ch); i += 1; continue; }
    if (ch === '#' && (atLineStart || /\s/.test(src[i - 1] || '\n'))) {
      while (i < src.length && src[i] !== '\n') { out.push(' '); i += 1; }
      atLineStart = true;
      continue;
    }
    out.push(ch);
    atLineStart = ch === '\n';
    i += 1;
  }
  return out.join('');
}
// PowerShell 注释掩码——`<# ... #>` 块注释（等长空白、换行保留，仿 maskHtmlComments 行保持
//   写法；`#>` 未闭合则掩至 EOF）与 `#` 行注释（仅行首或空白后且不在引号内）。字符串按既
//   有 quote 分支逐字保真；@'…"@ / @"…"@ here-string 逐行逐字推入直到终结行（行首同引号+@）。
function maskPs1Comments(source) {
  const src = String(source || '');
  const out = [];
  let i = 0;
  let quote = null;
  let inBlock = false;
  let atLineStart = true;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      // PowerShell 字符串不以反斜杠转义引号（转义符是反引号）：`"C:\path\"` 的结尾 `\"`
      //   不是转义对，字符串在第二个引号处闭合——不得吞掉闭合引号致串态越尾、后续注释欠掩。
      out.push(ch);
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (inBlock) {
      if (ch === '#' && src[i + 1] === '>') { out.push(' ', ' '); i += 2; inBlock = false; continue; }
      out.push(ch === '\n' ? '\n' : ' ');
      i += 1;
      continue;
    }
    // here-string @'…'@ / @"…"@：内容逐字保真（引号与 # 形态字符不触发任何掩码），
    //   终结行为同引号+@（首尾对称 trim，容忍缩进终结与行尾空白）；未终结则保真到 EOF（保守方向）。
    if (ch === '@' && (src[i + 1] === "'" || src[i + 1] === '"')) {
      const q = src[i + 1];
      out.push('@', q); i += 2;
      while (i < src.length && src[i] !== '\n') { out.push(src[i]); i += 1; }
      while (i < src.length) {
        const lineStart = i;
        while (i < src.length && src[i] !== '\n') { out.push(src[i]); i += 1; }
        const line = src.slice(lineStart, i);
        if (line.trim() === q + '@') break;
        if (i >= src.length) break;
        out.push('\n'); i += 1;
      }
      continue;
    }
    if (ch === '<' && src[i + 1] === '#') { out.push(' ', ' '); i += 2; inBlock = true; continue; }
    if (ch === '"' || ch === "'") { quote = ch; out.push(ch); i += 1; continue; }
    if (ch === '#' && (atLineStart || /\s/.test(src[i - 1] || '\n'))) {
      while (i < src.length && src[i] !== '\n') { out.push(' '); i += 1; }
      atLineStart = true;
      continue;
    }
    out.push(ch);
    atLineStart = ch === '\n';
    i += 1;
  }
  return out.join('');
}
// `<!-- -->` 块注释（.md）：等长空白替换，换行保留。
function maskHtmlComments(source) {
  return String(source || '').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}
// 按目标扩展名分派掩码；返回 null 表示该扩展名注释区无法可靠识别（unverifiable，不得原文匹配定 applied）。
//   .json/.txt 无注释语法，原文即无注释基线。
function maskTargetComments(target, text) {
  const name = normTarget(target).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot < 0 ? '' : name.slice(dot);
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js' || ext === '.jsx' || ext === '.ts' || ext === '.tsx') return maskJsComments(text);
  if (ext === '.sh' || ext === '.bash' || ext === '.yml' || ext === '.yaml') return maskHashComments(text);
  if (ext === '.ps1') return maskPs1Comments(text); // .ps1 有 `<# … #>` 块注释，单独分派
  if (ext === '.md' || ext === '.html' || ext === '.htm') return maskHtmlComments(text);
  if (ext === '.json' || ext === '.txt') return text;
  return null;
}

function sha(s) { return createHash('sha256').update(s).digest('hex').slice(0, 12); }
function normTarget(t) { return String(t).replace(/\\/g, '/').replace(/^\.\//, ''); }
function withinRoot(root, abs) {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}
function isSymlink(p) { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }
function outRejected(out) {
  const s = String(out || '').replace(/\\/g, '/');
  if (!s) return true;
  if (path.isAbsolute(s) || /^[A-Za-z]:\//.test(s)) return true;
  if (s.split('/').includes('..')) return true;
  return false;
}

export function verifyReplacementFidelity({ planText, workspace = process.cwd(), requiredSteps = [] }) {
  const entries = parseReplacementContract(planText);
  const { codeFiles } = parseFilesTables(planText);
  const codeSet = new Set(codeFiles.map((p) => normTarget(p)));
  const declared = parseDeclaredReplacementBlocks(planText);
  const rows = []; const failures = [];
  const covered = new Set(entries.map((e) => e.id));
  for (const e of entries) {
    const short = e.body === null ? '-' : sha(e.body);
    if (e.error) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed sha=' + short); failures.push(e.id); continue; }
    if (e.mode === 'prose') {
      if (isCodePath(e.target) || codeSet.has(normTarget(e.target))) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=prose status=malformed reason=prose-on-code-target sha=' + short); failures.push(e.id); continue; }
      rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=prose status=prose_skip sha=' + short); continue;
    }
    if (!e.body || e.body.length === 0) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed sha=' + short); failures.push(e.id); continue; }
    if ((isCodePath(e.target) || codeSet.has(normTarget(e.target))) && !declared.has(e.body)) {
      rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed reason=body-not-a-declared-block sha=' + short);
      failures.push(e.id);
      continue;
    }
    const abs = path.resolve(workspace, normTarget(e.target));
    if (!withinRoot(workspace, abs)) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed reason=target-outside-workspace sha=' + short); failures.push(e.id); continue; }
    // 逐段收容：解析路径的既有目录段不得为符号链接（防中段链接逃逸而末级自身非链接）；
    //   末级链接拒绝文案保持 target-symlink，中段链接单独记 target-dir-symlink。
    const relDir = path.dirname(path.relative(path.resolve(workspace), abs));
    let cur = path.resolve(workspace);
    let segLink = false;
    for (const seg of relDir.split(path.sep)) {
      if (!seg || seg === '.') continue;
      cur = path.join(cur, seg);
      if (isSymlink(cur)) { segLink = true; break; }
    }
    if (segLink) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed reason=target-dir-symlink sha=' + short); failures.push(e.id); continue; }
    if (isSymlink(abs)) { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=malformed reason=target-symlink sha=' + short); failures.push(e.id); continue; }
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); }
    catch { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=missing_file sha=' + short); failures.push(e.id); continue; }
    // 无法可靠掩码注释区的扩展名返回 unverifiable（计入 failures），不得原文匹配定 applied。
    const masked = maskTargetComments(e.target, text);
    if (masked === null) {
      rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=unverifiable reason=comments-unverifiable sha=' + short);
      failures.push(e.id);
      continue;
    }
    // 原文先定位冻结块完整连续行匹配区间 → 仅对匹配区间做注释区判定 →
    //   区间完全位于注释内才拒绝并继续搜索下一区间；含注释与代码的混合区间保留为有效匹配。
    const ranges = lineAlignedRanges(text, e.body);
    const textLines = text.split(/\r?\n/);
    const maskedLines = masked.split(/\r?\n/);
    const bodyLen = e.body.split('\n').length;
    let applied = false;
    for (const start of ranges) {
      if (!rangeFullyInComments(textLines, maskedLines, start, bodyLen)) { applied = true; break; }
    }
    if (applied) rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=applied sha=' + short);
    else { rows.push('REPL step=' + e.id + ' target=' + e.target + ' mode=' + e.mode + ' status=not_applied sha=' + short); failures.push(e.id); }
  }
  const frozenTargets = new Set(entries.filter((e) => e.mode === 'create' || e.mode === 'modify').map((e) => normTarget(e.target)));
  for (const cf of codeFiles) {
    if (!frozenTargets.has(normTarget(cf))) { rows.push('REPL step=- target=' + cf + ' mode=- status=malformed reason=code-file-not-frozen sha=-'); failures.push('code:' + cf); }
  }
  for (const stepId of requiredSteps) {
    if (!covered.has(stepId)) { rows.push('REPL step=' + stepId + ' target=- mode=- status=malformed sha=-'); failures.push(stepId); }
  }
  const uniqFailures = [...new Set(failures)];
  let fidelity;
  if (entries.length === 0) fidelity = 'REPLACEMENT_FIDELITY=partial:no-contract';
  else if (uniqFailures.length === 0) fidelity = 'REPLACEMENT_FIDELITY=done';
  else fidelity = 'REPLACEMENT_FIDELITY=partial:' + uniqFailures.join(',');
  return { rows, fidelity, scan: uniqFailures.length, failures: uniqFailures };
}

function readArg(argv, flag) { const i = argv.indexOf(flag); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; }
export function readFinalStepIds(text) {
  const { lines, fenced } = fencedMask(text);
  const out = [];
  let inside = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const line = lines[i].trim();
    if (line === 'FINAL_REVIEW_CONTRACT_BEGIN') { inside = true; continue; }
    if (line === 'FINAL_REVIEW_CONTRACT_END') { inside = false; continue; }
    if (!inside) continue;
    const m = line.match(/^STEP_ID=(\S+)\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

function guardOut(out, workspace, manifestOut) {
  if (outRejected(out)) return 'bad-out';
  const abs = path.resolve(workspace, out);
  if (!withinRoot(workspace, abs)) return 'bad-out';
  if (isSymlink(abs)) return 'bad-out';
  const relDir = path.dirname(path.relative(path.resolve(workspace), abs));
  let cur = path.resolve(workspace);
  for (const seg of relDir.split(path.sep)) {
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    if (isSymlink(cur)) return 'bad-out';
  }
  const manifestTarget = manifestOut !== null && normTarget(manifestOut) === normTarget(out);
  if (fs.existsSync(abs) && !manifestTarget) return 'out-refuse-overwrite';
  return null;
}

// 1343：清单目标写出原子化——独占临时文件（O_EXCL）全量写入后 renameSync 原子换名
//   （先毁后建一票否决：旧清单字节在新字节完整落位前全程在场；中途失败清临时件、
//   旧目标逐字不变）。fsImpl 注入供单元级故障注入测试。
export function writeOutManifest(abs, content, fsImpl = fs) {
  const tmp = abs + '.tmp-' + randomBytes(6).toString('hex');
  try {
    fsImpl.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    fsImpl.renameSync(tmp, abs);
  } catch (e) {
    try { fsImpl.unlinkSync(tmp); } catch { /* 清理失败不改判定 */ }
    throw e;
  }
}

// isMain 归一——经符号链接调用时 argv[1] 保留链接路径而 import.meta.url 已解析为真实
//   路径，裸 URL 比对不匹配 → CLI 主支整体静默、exit 0 零输出（验证失败计划经链接调用假绿
//   退出）。两侧都经 realpathSync 规范化后比对（解析失败回退 path.resolve）。先例：
//   execution-trace.mjs / run-suite.mjs 的 isMainPath。
const isMainPath = (p) => { try { return fs.realpathSync(String(p)); } catch { return path.resolve(String(p)); } };
const isMain = process.argv[1] && isMainPath(process.argv[1]) === isMainPath(fileURLToPath(import.meta.url));
if (isMain) {
  const planPath = readArg(process.argv.slice(2), '--plan');
  const workspace = readArg(process.argv.slice(2), '--workspace') || process.cwd();
  const out = readArg(process.argv.slice(2), '--out');
  if (!planPath) { console.log('REPLACEMENT_FIDELITY=partial:bad-args'); process.exit(1); }
  if (!fs.existsSync(planPath)) { console.log('REPLACEMENT_FIDELITY=partial:bad-plan'); process.exit(1); }
  const planText = fs.readFileSync(planPath, 'utf8');
  const r = verifyReplacementFidelity({ planText, workspace, requiredSteps: readFinalStepIds(planText) });
  const manifest = r.rows.join('\n') + '\nREPLACEMENT_SCAN=' + r.scan + '\n' + r.fidelity + '\n';
  if (out) {
    // 截断写入须显式清单指定（--manifest 与 --out 逐字一致）才允许；其余一律独占创建，
    //   防证据目录内其他既有产物被截断覆盖。
    const manifestOut = readArg(process.argv.slice(2), '--manifest');
    const guard = guardOut(out, workspace, manifestOut);
    if (guard) { console.log('REPLACEMENT_FIDELITY=partial:' + guard); process.exit(1); }
    const abs = path.resolve(workspace, out);
    const isManifestTarget = manifestOut !== null && normTarget(manifestOut) === normTarget(out);
    try {
      // 1343：manifest 目标改经原子写（临时件＋换名）；其余目标维持 'wx' 独占创建。
      if (isManifestTarget) writeOutManifest(abs, manifest);
      else fs.writeFileSync(abs, manifest, { encoding: 'utf8', flag: 'wx' });
    }
    catch { console.log('REPLACEMENT_FIDELITY=partial:out-unwritable'); process.exit(1); }
  }
  console.log(manifest.trim());
  process.exit(r.fidelity === 'REPLACEMENT_FIDELITY=done' ? 0 : 1);
}
