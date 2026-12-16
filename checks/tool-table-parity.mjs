// tool-table-parity.mjs — MCP tools/list 与三端 agent 工具面（Kilo permission / ZCode tools:）对账器。
// 零外部依赖，ESM；判据事实源=mcp/plan-governor.js 的工具注册表与平台 manifest 的权限/工具声明。
// 触发域：新增/移除 MCP 工具时三端能力声明必须同步；Kilo 方言输入缺 permission 块时 fail-loud 拒析；
//   不该触发域：移除集（SUBAGENT_RETIRED_TOOLS）与探针工具（debug_identity_echo，仅 MCP_IDENTITY_PROBE=1 注册）不参与对账。
// 退化语义：缺 kilocode key、缺 zcode mount、面声明 server 未注册工具（反向）、retired-set drift 均结构化返回违规项；装载失败 fail-loud。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// 从 plan-governor 源码提取 tools/list 注册名——区域限定提取单源：先核实唯一 `tools: [`
//   注册数组锚（>1 锚拒绝猜测抛 ambiguous），字符串/注释感知的括号配对扫描找到配对 `]`；
//   区域内掩码注释与反引号模板内容（等长空格、换行保留）后提取行首 `name: '...'` 字段行。
//   区域外与注释/模板/字符串内的 name 文本不再进入注册集（旧「全文件行首 name 提取」面退役）；
//   找不到注册面 fail-loud。（探针条件展开名照旧计入，豁免由 checkParity 承载。）
// 注册区域掩码：注释与各类字符串正文按等长空格替换（换行保留、引号定界符保留），
//   供逐元素 name 字段匹配使用——description 字符串里的 name: 文本不得成为注册事实。
//   掩码只用于匹配，索引与原文保持一致；转义字符成对跳过，避免字符串内转义引号误闭。
function maskRegionComments(text) {
  const src = String(text || '');
  const out = [];
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      // 单/双引号正文整段等长掩码；定界符与转义对原样保留，换行按原样。
      out.push(ch === '\n' ? '\n' : (ch === quote || ch === '\\' ? ch : ' '));
      if (ch === '\\' && i + 1 < src.length) {
        const next = src[i + 1];
        out.push(next === '\n' ? '\n' : ' ');
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out.push(ch); i += 1; continue; }
    if (ch === '`') {
      out.push(ch);
      i += 1;
      while (i < src.length && src[i] !== '`') { out.push(src[i] === '\n' ? '\n' : ' '); i += 1; }
      if (i < src.length) { out.push('`'); i += 1; }
      continue;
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
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

// 锚探测在词法级掩码域进行——注释/字符串/正则/模板内 `tools: [` 字面量
//   不得制造假锚（旧全文 matchAll 会计入诱饵锚 → 假 ambiguous 拒判或错误区域提取）。
//   掩码为等长替换（换行保留），锚索引对原文仍有效供区域扫描。
// 词法上下文三规则（旧「同行平衡引号」口径的两处误形在此关闭）：
//   - 正则字面量：在值位置（= ( , [ ! & | ? : ; return 等之后）识别，字符类 [..] 内的
//     引号/斜线不终止、`\/` 转义跳过，flags 一并掩——修复正则内引号与后续真实字符串
//     误配对、以及正则字符类内 `/*` 被误判块注释吞掉真实锚的形态；
//   - 反引号模板：跨行掩至闭合反引号（多行模板体内的 `tools: [` 不再成为诱饵锚）；
//     `${}` 插值体按模板一部分保守掩（限制注记：真实锚恰在插值体内时被遮为
//     registry-missing fail-loud，非静默假阳性）；
//   - 单/双引号：同行扫描至行尾（未闭合串按行尾截断，符合 JS 单行字符串语义）。
//   真实 plan-governor.js 的正则字面量内含引号字符，故必须按词法上下文识别而非全字符串掩码
//   （以本仓真实源码为活夹具由 tool-parity-extract-real-registry-stable 守卫，不写死行号——
//   行号随提交漂移，语义锚"含引号的正则字面量"不漂移）。
//   （fail-loud）——两方向均显式拒绝，无静默通过。
function maskCommentsAndStrings(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  let prevSig = '';   // 上一非空白字符（词内为末字符）——正则值位置判定
  let prevWord = '';  // 上一完整标识符/关键字——return /re/ 形态判定
  // 控制头括号栈：if/while/for/switch 的 `(` 标记为真，其余为假；
  // `)` 弹出时据此区分「控制头结束后是正则位」与「表达式分组结束后是除号位」。
  const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'switch']);
  const parenControlStack = [];
  let lastCloseWasControl = false;
  const blank = (j) => { out[j] = out[j] === '\n' ? '\n' : ' '; };
  const regexCanStart = () => {
    if (prevWord && /^(?:return|typeof|instanceof|in|of|case|throw|new|delete|void|yield|await)$/.test(prevWord)) return true;
    if (!prevSig) return true;
    if (prevSig === ')' && lastCloseWasControl) return true;
    if (/[A-Za-z0-9_$)\]}]/.test(prevSig)) return false; // 操作数结尾 ⇒ 除号
    return true; // 操作符/标点/词首 ⇒ 正则
  };
  while (i < n) {
    const ch = src[i];
    const wordBeforeToken = prevWord;
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') { blank(i); i += 1; } continue; }
    if (ch === '/' && src[i + 1] === '*') {
      blank(i); blank(i + 1); i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { blank(i); i += 1; }
      if (i < n) blank(i); if (i + 1 < n) blank(i + 1); i += 2;
      prevSig = '/'; prevWord = ''; continue;
    }
    if (ch === '/' && regexCanStart()) {
      let j = i + 1; let inClass = false; let closed = -1;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[' && !inClass) { inClass = true; j += 1; continue; }
        if (src[j] === ']' && inClass) { inClass = false; j += 1; continue; }
        if (src[j] === '/' && !inClass) { closed = j; break; }
        j += 1;
      }
      if (closed > 0) {
        for (let k = i; k <= closed; k += 1) blank(k);
        let f = closed + 1;
        while (f < n && /[A-Za-z]/.test(src[f])) { blank(f); f += 1; }
        i = f; prevSig = '/'; prevWord = ''; continue;
      }
      // 未闭合正则形态（含跨行歧义）：不掩，按普通字符继续（欠掩方向 fail-loud）
    }
    if (ch === '`') {
      blank(i); i += 1;
      while (i < n && src[i] !== '`') { blank(i); i += 1; }
      if (i < n) { blank(i); i += 1; }
      prevSig = '`'; prevWord = ''; continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch; let j = i + 1; let closed = -1;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) { closed = j; break; }
        j += 1;
      }
      if (closed > 0) {
        for (let k = i; k <= closed; k += 1) blank(k);
        i = closed + 1; prevSig = q; prevWord = ''; continue;
      }
      blank(i); prevSig = q; prevWord = ''; i += 1; continue;
    }
    if (ch === ')') {
      const isControlClose = parenControlStack.pop() === true;
      prevSig = ')'; lastCloseWasControl = isControlClose; prevWord = '';
      i += 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) prevWord += ch;
    else if (!/\s/.test(ch)) prevWord = ''; // 空白不重置 prevWord——使 `return /re/` 关键字判定跨空白生效
    if (!/\s/.test(ch)) {
      if (ch === '(') parenControlStack.push(CONTROL_KEYWORDS.has(wordBeforeToken));
      prevSig = ch;
      if (ch !== '(') lastCloseWasControl = false;
    }
    i += 1;
  }
  return out.join('');
}

// 逐元素提取注册名：按最外层逗号把 tools: [ ... ] 切成元素，每个元素只认自身
//   直接属性层的静态 name 字面量（值须单/双引号包裹）；嵌套对象/数组内的 name 不入面。
//   展开元素、无 name、计算键或非静态 name 值一律 fail-loud，绝不静默跳过。
function extractNamesByElement(region) {
  const unrecognized = (reason) => {
    throw new Error('tool-parity-registry-unrecognized-descriptor: ' + reason + ' (工具描述符无法静态识别，拒绝静默跳过或产出不完整注册表)');
  };
  const open = region.indexOf('[');
  const close = region.lastIndexOf(']');
  const body = region.slice(open + 1, close);
  const elements = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && body[i + 1] === '/') { while (i < body.length && body[i] !== '\n') i += 1; continue; }
    if (ch === '/' && body[i + 1] === '*') { i += 2; while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i += 1; i += 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) { elements.push(body.slice(start, i)); start = i + 1; }
  }
  elements.push(body.slice(start));

  const names = [];
  for (const raw of elements) {
    const element = raw.trim();
    if (!element) continue;
    const masked = maskRegionComments(element);
    if (!/[\w$]/.test(masked)) continue;
    // 条件字面量展开（...(条件 ? [{ name: '...' }] : [])）是注册面既有形态，
    // 其中静态 name 必须计入；其他展开仍是未知描述符，不得静默丢弃。
    const conditionalLiteral = /\.\.\.\s*\(\s*[^?]+\?\s*\[\s*\{([\s\S]*?)\}\s*\]\s*:\s*\[\s*\]\s*\)\s*$/.test(masked);
    if (/\.\.\./.test(masked) && !conditionalLiteral) unrecognized('spread element in tools registry');
    // 非对象片段（注释残留、模板/正则尾段）不含成对花括号，不是工具描述符。
    if (!masked.includes('{') || !masked.includes('}')) continue;
    let depth = 0;
    let quote = null;
    let nameAt = null;
    let sawSpread = false;
    for (let i = 0; i < masked.length; i += 1) {
      const ch = masked[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '.' && masked.slice(i, i + 3) === '...') { sawSpread = true; i += 2; continue; }
      if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; continue; }
      if (depth !== 1 && !(conditionalLiteral && depth === 3)) continue;
      const field = /^name\s*:/.exec(masked.slice(i));
      if (field) {
        if (nameAt !== null) unrecognized('duplicate direct name field');
        const colon = masked.indexOf(':', i);
        nameAt = colon + 1;
        i = colon;
      }
    }
    if (sawSpread && !conditionalLiteral) unrecognized('spread element in tools registry');
    if (nameAt === null) unrecognized('element without direct name field');
    // 掩码只用于定位直接 name 字段与结构性判断；值按同一索引回原文读取，
    // 保证静态字面量如实解析，而模板/变量/计算值仍被拒。
    const valueRe = /^\s*(['"])([a-z0-9_-]+)\1\s*(?:,|}|$)/.exec(element.slice(nameAt));
    if (!valueRe) unrecognized('non-static or malformed direct name value');
    names.push(valueRe[2]);
  }
  if (names.length === 0) unrecognized('empty tools registry');
  return names;
}

// 从 tools/list 注册数组逐元素提取注册名，重复名去重。
export function extractToolsList(source) {
  const src = String(source || '');
  const anchors = [...maskCommentsAndStrings(src).matchAll(/tools:\s*\[/g)].map((m) => m.index);
  if (anchors.length === 0) throw new Error('tool-parity-registry-missing: source has no tools: [ registry array (tools/list registration surface not found, refusing whole-file text extraction)');
  if (anchors.length > 1) throw new Error('tool-parity-registry-anchor-ambiguous: ' + anchors.length + ' tools: [ anchors found (refuse to guess which one is the tools/list registry surface)');
  const start = anchors[0];
  let depth = 0;
  let end = -1;
  let quote = null;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 1; continue; }
    if (ch === '[') depth += 1;
    else if (ch === ']') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) throw new Error('tool-parity-registry-missing: tools: [ registry array has no matching closing bracket (source form damaged, fail-loud)');
  const region = src.slice(start, end + 1);
  return [...new Set(extractNamesByElement(region))];
}

// 从平台 agent 文本解析能力面：Kilo frontmatter 的 plan-governor-(main|subagent)_<tool>，
//   ZCode frontmatter tools: 数组的 mcp__plan-governor-(main|subagent)__<tool>。
// 方言隔离：zcode token 只计入 zcode 面，kilo permission 键只计入 kilocode 面；
//   散文里出现的异方言 token 不得污染本面集合。
// Kilo 方言仅取 permission 对象键：无 permission 块时 fail-loud 拒析，全文回退通道已移除——
//   真实三端 agent 均有 permission 块，缺块输入只可能是残缺生成物或夹具笔误，
//   静默全文拾取会让 description/options/注释中的同名伪键混入对账面造成假阴性。
function kiloPermissionScope(text) {
  const src = String(text);
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => /^permission:\s*(?:$|\S)/.test(l));
  if (start < 0) throw new Error('tool-parity-kilocode-no-permission-block: Kilo 方言输入缺 permission 块，拒绝全文回退解析（agent frontmatter 与自测夹具均须携带 permission: 块）');
  const buf = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    // 块内整行注释（含顶格 # 行）不终结 permission 块——旧 /^\S/ 判顶格新键，
    // 注释后的真实声明漏面（假阴性）；下游 stripYamlCommentLines 统一剔除。
    if (/^\s*#/.test(line)) { buf.push(line); continue; }
    if (line.trim() && /^\S/.test(line)) break; // 回到顶格新键，permission 块结束
    buf.push(line);
  }
  // 仅保留 permission 的直接子键层级——首个内容行的缩进即直接子键缩进，
  //   更深缩进行（如 bash: 命令规则嵌套映射）不属 Kilo 工具权限键面。
  let directIndent = -1;
  for (const line of buf) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    directIndent = /^[ \t]*/.exec(line)[0].length;
    break;
  }
  if (directIndent < 0) return buf.join('\n');
  return buf.filter((line) => {
    if (!line.trim() || /^\s*#/.test(line)) return true;
    return /^[ \t]*/.exec(line)[0].length === directIndent;
  }).join('\n');
}
// YAML 整行注释剔除单源——解析前统一过滤「首非空白字符为 #」的行（触发域收敛在整行注释；
// 行尾 `#` 语义依赖上下文，不处理）。全注释输入 → 空集合（空面合法，与既有口径一致）。
function stripYamlCommentLines(text) {
  return String(text).split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
}
// ZCode 挂载面区域解析：存在零缩进 `tools:` 声明键时只计该声明区——内联数组为整行，
//   块清单为后续列表项行（首个非列表项非空行终结），散文、他键与行尾注释不入面；
//   无声明键→空面（移除全文回退——「只将 YAML tools 序列中的实际元素计入」，
//   无声明键＝无序列＝零实际元素；归因交 checkParity 逐工具 zcode-missing 违规，
//   与 kilo 方言「全文回退通道已移除」先例同构；'' 为无 frontmatter 条目合法输入，不得抛）。
//   工具 token 不含 '#'，行尾注释剥离对声明区形态无损。多行内联数组（'tools: [' 换行
//   续写）不在支持形态内：token 丢失方向为 missing 违规（fail-loud），不产生静默假阴性。
function zcodeToolsScope(text) {
  const src = String(text);
  const stripTrailing = (line) => { const h = line.indexOf('#'); return h < 0 ? line : line.slice(0, h); };
  if (!/^tools[ \t]*:/m.test(src)) {
    return '';
  }
  const out = [];
  let inTools = false;
  let itemIndent = -1;
  for (const line of src.split(/\r?\n/)) {
    const code = stripTrailing(line);
    const m = /^tools[ \t]*:[ \t]*(.*)$/.exec(code);
    if (m) {
      if (m[1].trim() !== '') out.push(code);
      else { inTools = true; itemIndent = -1; }
      continue;
    }
    if (!inTools) continue;
    if (code.trim() === '') { out.push(code); continue; }
    const indent = /^[ \t]*/.exec(code)[0].length;
    if (/^[ \t]*-[ \t]/.test(code) && (itemIndent < 0 || indent >= itemIndent)) {
      if (itemIndent < 0) itemIndent = indent;
      out.push(code);
      continue;
    }
    inTools = false; itemIndent = -1;
  }
  return out.join('\n');
}
// 按角色（main/subagent）分面解析；返回 { main, subagent } 两个 Set——角色键数断言与分面对账单源。
export function parseAgentToolSurfaceByRole(text, dialect = 'all') {
  const facets = { main: new Set(), subagent: new Set() };
  let m;
  if (dialect === 'all' || dialect === 'kilocode') {
    const kilo = /^[ \t]*(?:-[ \t]*)?plan-governor-(main|subagent)_([a-z0-9_]+)\s*:/gm;
    while ((m = kilo.exec(stripYamlCommentLines(kiloPermissionScope(text))))) facets[m[1]].add(m[2]);
  }
  if (dialect === 'all' || dialect === 'zcode') {
    // 元素级提取——旧实现以合法前缀子串扫描，畸形元素 `mcp__plan-governor-main__write-`
    //   （尾随多余 `-`）只捕获合法前缀 `write` 静默计入；新约束进一步要求 token 起始边界——
    //   `tools: [bad_mcp__plan-governor-main__write_scoped_file]` 从子串 mcp__ 起匹配，捕获合法
    //   write_scoped_file 静默入面（前缀污染未 fail-loud）；`tools: [see mcp__...write_scoped_file]`
    //   说明文字前缀同样误计。改为按 YAML 元素语义切分声明区，再逐元素完整锚定校验：
    //   ① 流式序列 `[a, b, c]` 以逗号分隔（plain scalar 内含空格属同一元素，故 `see mcp__x` 是一个
    //      畸形元素而非两个），块式序列每行 `- ` 列表标记剥离后为单元素；
    //   ② 元素含 `mcp__plan-governor-` 子串即视为 mcp 工具候选：完整命中锚定合法形态才整体入面
    //      （多段 `-` 名如 write-v2 保持完整），否则整元素 fail-loud 抛
    //      tool-parity-zcode-malformed-token——绝不静默取合法前缀或跨边界借子串；
    //   ③ 不含 `mcp__plan-governor-` 的元素（Read/Grep/Kilo 方言键等）跳过，不参与 zcode 面。
    const zcodeValid = /^mcp__plan-governor-(main|subagent)__([a-z0-9_]+(?:-[a-z0-9_]+)*)$/;
    const scope = zcodeToolsScope(String(text));
    for (const line of scope.split(/\r?\n/)) {
      const flow = /\[([^\]]*)\]/.exec(line);
      let elements;
      if (flow) {
        // 流式：取 [ ] 内文本按逗号切元素（行尾注释已由 zcodeToolsScope 先行剔除）。
        elements = flow[1].split(',');
      } else {
        // 块式：`tools:` 键行（无列表项）跳过；`- ` 标记行剥标记后为单元素。
        if (/^[ \t]*tools[ \t]*:/.test(line)) continue;
        elements = [line.replace(/^[ \t]*-[ \t]+/, '')];
      }
      for (const raw of elements) {
        const element = raw.trim();
        if (!element.includes('mcp__plan-governor-')) continue;
        const vm = zcodeValid.exec(element);
        if (!vm) {
          throw new Error('tool-parity-zcode-malformed-token: ' + element + '（ZCode tools: 声明区元素非合法工具标识符，拒绝静默计入挂载面）');
        }
        facets[vm[1]].add(vm[2]);
      }
    }
  }
  return facets;
}
// 合并面（main+subagent 并集）；与改造前语义逐字等价（并集=合并面由自测等价断言守护）。
export function parseAgentToolSurface(text, dialect = 'all') {
  const facets = parseAgentToolSurfaceByRole(text, dialect);
  return new Set([...facets.main, ...facets.subagent]);
}

// 对账：server 注册的工具集合 vs 各平台声明的工具集合。missing=server 有而平台无；
//   unknown=平台面声明了 server 未注册的工具（反向）；retired 集两向均豁免——
//   retired 工具不参与 missing 判定，平台面对已移除工具的残留声明不判 unknown
//   （该场景由 retired-drift 对 retired 集本身的漂移判定负责）。
// surfaces=null → 旧调用形态（合并面）；显式 surfaces 时按平台面（kilocode/zcode）单独判定。
export function checkParity({ serverTools, kilocodeSurface, zcodeSurface, retired = [], surfaces = null }) {
  const violations = [];
  const retiredSet = new Set(retired);
  const serverSet = new Set(serverTools.filter((t) => !retiredSet.has(t) && t !== 'debug_identity_echo'));
  const pairs = surfaces ? [
    ['tool-parity-kilocode-missing', 'tool-parity-kilocode-unknown', surfaces.kilocode || new Set(), 'Kilo 权限面'],
    ['tool-parity-zcode-missing', 'tool-parity-zcode-unknown', surfaces.zcode || new Set(), 'ZCode tools: 面'],
  ] : [
    ['tool-parity-kilocode-missing', 'tool-parity-kilocode-unknown', kilocodeSurface, 'Kilo permission 面'],
    ['tool-parity-zcode-missing', 'tool-parity-zcode-unknown', zcodeSurface, 'ZCode tools: 面'],
  ];
  for (const t of serverSet) {
    for (const [id, , surface, label] of pairs) {
      if (!surface.has(t)) violations.push({ id, tool: t, msg: label + '缺工具声明：' + t });
    }
  }
  // 反向检测：面声明了 server 未注册的工具即违规；retired 集照旧豁免。
  for (const [, idUnknown, surface, label] of pairs) {
    for (const t of surface) {
      if (!serverTools.includes(t) && !retiredSet.has(t)) {
        violations.push({ id: idUnknown, tool: t, msg: label + '声明了 server 未注册的工具：' + t });
      }
    }
  }
  for (const t of retiredSet) {
    if (!serverTools.includes(t)) violations.push({ id: 'tool-parity-retired-drift', tool: t, msg: 'retired 集含 server 已不注册的工具：' + t });
  }
  return { violations };
}

// 按来源方言分别构建平台工具面（单一事实源）：Kilo 只读 files[].frontmatter 的 Kilo 方言键，
//   ZCode 只读 files[].tools 的 ZCode 方言键；散文/异方言 token 不进入对方面。
//   facets（增量，向后兼容）：按角色（main/subagent）分面集合；合并面＝两分面并集（单源，
//   等价性由自测 tool-parity-build-surfaces-role-facets 守护），角色键数断言由此推导。
export function buildSurfaces(kiloManifest, zcodeManifest) {
  const facets = { kilocode: { main: new Set(), subagent: new Set() }, zcode: { main: new Set(), subagent: new Set() } };
  for (const f of (kiloManifest && kiloManifest.files) || []) {
    if (!f.frontmatter) continue; // 非 Kilo 代理条目（如 AGENTS.md 执行档）不携 frontmatter，跳过不入 Kilo 面；携 frontmatter 而缺 permission 块的代理条目仍 fail-loud。
    const role = parseAgentToolSurfaceByRole(f.frontmatter || '', 'kilocode');
    for (const k of role.main) facets.kilocode.main.add(k);
    for (const k of role.subagent) facets.kilocode.subagent.add(k);
  }
  for (const f of (zcodeManifest && zcodeManifest.files) || []) {
    const role = parseAgentToolSurfaceByRole(f.tools || f.frontmatter || '', 'zcode');
    for (const k of role.main) facets.zcode.main.add(k);
    for (const k of role.subagent) facets.zcode.subagent.add(k);
  }
  const kilocode = new Set([...facets.kilocode.main, ...facets.kilocode.subagent]);
  const zcode = new Set([...facets.zcode.main, ...facets.zcode.subagent]);
  return { kilocode, zcode, facets };
}

// 读盘装载（供 run.mjs CLI 使用）：装载失败由调用方归因，本函数抛错。
export function loadParity(root = ROOT) {
  const src = fs.readFileSync(path.join(root, 'mcp', 'plan-governor.js'), 'utf8');
  const serverTools = extractToolsList(src);
  const kiloManifest = JSON.parse(fs.readFileSync(path.join(root, 'spec', 'platform', 'kilocode', 'manifest.json'), 'utf8'));
  const zcodeManifest = JSON.parse(fs.readFileSync(path.join(root, 'spec', 'platform', 'zcode', 'manifest.json'), 'utf8'));
  // 单一事实源＝按来源方言隔离的 buildSurfaces；不再用全文双正则的合并面。
  const surfaces = buildSurfaces(kiloManifest, zcodeManifest);
  const retiredMatch = /SUBAGENT_RETIRED_TOOLS\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(src);
  const retired = retiredMatch ? [...retiredMatch[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
  return { serverTools, kilocodeSurface: surfaces.kilocode, zcodeSurface: surfaces.zcode, surfaces, retired };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const r = checkParity(loadParity(ROOT));
    for (const v of r.violations) console.log('FAIL ' + v.id + ' :: ' + v.msg);
    console.log(r.violations.length === 0 ? 'TOOL-TABLE-PARITY ALL OK' : 'TOOL-TABLE-PARITY FAILURES=' + r.violations.length);
    process.exit(r.violations.length === 0 ? 0 : 1);
  } catch (err) {
    console.log('TOOL-TABLE-PARITY LOAD-FAULT: ' + (err && err.message || err));
    process.exit(2);
  }
}
