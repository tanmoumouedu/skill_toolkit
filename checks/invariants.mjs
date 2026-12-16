// 常驻不变式检查器（机制层）：纯函数式检测器 + 全量扫描入口。
// 设计纪律：只报"违反即无歧义缺陷"的事实；不做语义/文风判断。
// 全部检测器以 [{ path, text }] 为输入，便于自测夹具直接构造（不依赖磁盘）。
import {
  AGENT_KEYS,
  SKILL_KEYS,
  PRIVATE_AGENT_KEYS,
  KILOCODE_FORBIDDEN_AGENT_KEYS,
  KILOCODE_MAP_KEYS,
  KILOCODE_REVIEWER_ROLES,
  KILOCODE_MAIN_DENY_KEYS,
  KILOCODE_SUBAGENT_ALLOW_KEYS,
  CLASSES,
  CLAUSES,
  DERIVED_CLAUSES,
  PLATFORM_GOVERNANCE_RE,
  PLATFORM_AGENT_FILE_RE,
  ORCHESTRATOR_AGENT_SUFFIX,
  GATES,
  PAIRED,
  REQUIRED_IDENTIFIERS,
  SIZE_BUDGET,
  SIZE_BUDGET_EXEMPT,
  RUNTIME_GATE_IDS,
  REQUIRED_SKILLS,
  REQUIRED_SKILL_GATE_IDS,
  RUNTIME_ROUTING_GATE_IDS,
} from './registry.mjs';
import { loadGovernanceSchema, runtimePackPath } from './governance-schema.mjs';
import { BRANCH_PARITY_GATE_IDS } from './branch-parity.mjs';

export const STRUCTURAL_IDS = [
  'fence-all-closed',
  'frontmatter-absent',
  'frontmatter-present',
  'frontmatter-terminated',
  'frontmatter-keys-whitelist',
  'frontmatter-keys-required',
  'platform-key-leak',
  'kilocode-m2-no-edit-key',
  'kilocode-m7-bash-must-be-map',
  'kilocode-reviewer-main-deny',
  'kilocode-reviewer-subagent-allow',
  'product-size-budget',
  'product-size-headroom',
  'product-size-budget-drift',
  'clause-target-missing',
  'gate-target-missing',
  'identifier-target-missing',
  'dispatch-carrier-derived',
  'md-ordered-list-continuous',
  'md-adjacent-duplicate-bullet',
  'md-heading-blank-line',
  'md-table-column-count',
  'runtime-profile-unknown',
  'runtime-marker-missing',
  'lease-occupancy-no-ttl',
];

export function allInvariantIds() {
  return [
    ...STRUCTURAL_IDS,
    ...ENTRY_GATE_IDS,
  ...FRESHNESS_GATE_IDS,
  ...TOOL_PARITY_GATE_IDS,
    ...BRANCH_PARITY_GATE_IDS,
    ...COMMAND_BOUNDARY_PARITY_GATE_IDS,
    ...REQUIRED_SKILL_GATE_IDS,
    ...RUNTIME_GATE_IDS,
    ...RUNTIME_ROUTING_GATE_IDS,
    ...CLAUSES.map((c) => 'clause-' + c.id),

    ...DERIVED_CLAUSES.map((c) => 'clause-' + c.id),
    ...GATES.map((g) => 'gate-' + g.id),
    ...PAIRED.map((p) => p.id),
    ...REQUIRED_IDENTIFIERS.map((r) => 'identifier-' + r.id),
  ];
}

export function countOccurrences(text, sub) {
  if (!sub) return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const at = text.indexOf(sub, i);
    if (at === -1) return n;
    n += 1;
    i = at + sub.length;
  }
}

export function classify(path) {
  for (const c of CLASSES) if (c.re.test(path)) return c;
  return null;
}

export function platformOf(path) {
  const head = path.split('/')[0];
  return ['kilocode', 'codebuddy', 'zcode'].includes(head) ? head : null;
}

export function roleOf(path) {
  const base = path.split('/').pop();
  for (const r of ['plan-writer', 'plan-reviewer', 'pr-reviewer']) {
    if (base.startsWith(r)) return r;
  }
  return null;
}
// 入口角色：AGENTS.md 归 execution，其余沿用 roleOf（plan-writer/plan-reviewer/pr-reviewer）。
export function entryRoleOf(path) {
  const base = path.split('/').pop();
  if (/^AGENTS\.md$/.test(base)) return 'execution';
  return roleOf(path);
}

// —— runtime bootstrap / effective bundle 纯函数——
// 1310：两解析器（runtimePackRef/runtimeProfileHits）输入先经 stripFencedCode 剥围栏再匹配——
//   围栏内示例 token 不构成入口正文的 always-on 声明（与 build-agents assertBootstrapTokens 的
//   scanFences 口径单源一致），否则围栏示例被计入候选且真声明被围栏遮蔽时零命中静默回退 legacy。
export function runtimePackRef(text) {
  const hits = [...stripFencedCode(String(text)).matchAll(/^RUNTIME_PACK=(skills\/runtime-[^\s]+\/SKILL\.md)$/gm)].map((m) => m[1]);
  return { hits, path: hits.length === 1 ? hits[0] : null };
}
export function nonWhitespaceCodePoints(text) {
  return [...String(text).replace(/\s/gu, '')].length;
}
export function effectiveRuntimeText(file, byPath) {
  const ref = runtimePackRef(file.text);
  if (ref.path === null) return file.text;
  const pack = byPath.get(ref.path);
  return pack ? file.text + '\n' + pack.text : file.text;
}
export function runtimeProfileHits(text) {
  return [...stripFencedCode(String(text)).matchAll(/^RUNTIME_PROFILE=([^\s]+)$/gm)].map((m) => m[1]);
}
function runtimeProfileOf(text) {
  const hits = runtimeProfileHits(text);
  return hits.length === 1 ? hits[0] : null;
}
export function stripFrontmatterAndMark(text) {
  const lines = String(text).split(/\r?\n/);
  let start = 0;
  if ((lines[0] || '').trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') { start = i + 1; break; }
    }
  }
  return lines.slice(start).filter((l) => !/^<!-- GENERATED from spec@/.test(l)).join('\n');
}
// 剥离围栏代码块：围栏内的示例 token 不构成入口正文的 always-on 声明。
// 闭合判定不再自带第二套规则，直接复用本文件 scanFences 的 pairs/unclosed 行集
// （CommonMark 三条件：同字符、长度≥开围栏、标记后仅空白；反引号 info 含反引号行不开启亦不闭合；
// 未闭合围栏→其后整段剥除），token 检查与正文剥除自此单源一致。
export function stripFencedCode(text) {
  const src = String(text);
  const lines = src.split(/\r?\n/);
  const { pairs, unclosed } = scanFences(src);
  const inFence = new Set();
  for (const p of pairs) for (let n = p.openLine; n <= p.closeLine; n += 1) inFence.add(n);
  for (const o of unclosed) for (let n = o; n <= lines.length; n += 1) inFence.add(n);
  return lines.filter((_, i) => !inFence.has(i + 1)).join('\n');
}

// —— 派发权载体派生（按编排拓扑，不枚举平台名）——
// 平台根＝现场文件集中出现 <dir>/AGENTS.md 或 <dir>/agents/<file>.md 的 dir；深一层即非平台根
// （故 skills/<name>/SKILL.md 不构成平台根），从而新增平台自动纳入推导。
export function platformRoots(files) {
  const roots = new Set();
  for (const f of files) {
    const gov = PLATFORM_GOVERNANCE_RE.exec(f.path);
    if (gov) roots.add(gov[1]);
    const ag = PLATFORM_AGENT_FILE_RE.exec(f.path);
    if (ag) roots.add(ag[1]);
  }
  return [...roots].sort();
}

// 扫描根差集（纯函数，只吃目录名数组）：SCAN_ROOTS 硬编码意味着新顶层平台目录从不被 walk、
// 其文件对全部闸门不可达；本函数把"未登记顶层目录"显式化，由扫描入口大声报错（fail-loud）。
// 点目录（. 开头的内部内存）不触发；非平台工具根与本地构建产物根由入口经 scanEntryDirNames
// 单点过滤后再传入——本函数只做 SCAN_ROOTS 差集，不重复登记非平台根（双处过滤即口径漂移面）。
export function unscannedRoots(topLevelDirNames, scanRoots) {
  const known = new Set(scanRoots);
  return topLevelDirNames.filter((n) => !n.startsWith('.') && !known.has(n)).sort();
}

// —— 扫描根登记常量（机制层单一事实源，run.mjs 与 selftest 共用，防名实漂移）——
// NON_PLATFORM_ROOTS＝显式登记的非平台工具根；BUILD_ARTIFACT_ROOTS＝gitignore 的本地构建产物
// 根（如任何 checkout 跑过包管理器都会出现的 node_modules），不构成"未登记平台目录"。
// 零依赖纪律：不引 child_process 调 git 做 gitignore 语义过滤（子进程使 checks 套件脱离纯函数
// 可测域、引入平台二进制依赖与输出解析脆弱面），采用显式登记表 + 漂移断言同级兜底。
export const SCAN_ROOTS = ['kilocode', 'codebuddy', 'zcode', 'skills'];
export const NON_PLATFORM_ROOTS = ['checks', 'mcp', 'spec'];
export const BUILD_ARTIFACT_ROOTS = ['node_modules'];
export const ENTRY_GATE_IDS = ['unscanned-root-directory', 'unclassified-platform-file'];
// 新鲜度闸 id 登记（单一事实源）：检测逻辑由 run.mjs 消费 freshnessFailures 承载，id 登记于此使
// allInvariantIds() 正向枚举含该闸（run.mjs 零违规时输出 OK <id> 行），杜绝绿色盲区。
export const FRESHNESS_GATE_IDS = ['generated-product-stale', 'generated-product-spec-error'];
// 工具表对账闸 id 登记（单一事实源）：检测逻辑由 run.mjs 消费 tool-table-parity 承载，id 登记于此使
// allInvariantIds() 正向枚举含该闸（run.mjs 零违规时输出 OK <id> 行），杜绝绿色盲区。
export const TOOL_PARITY_GATE_IDS = ['tool-parity-kilocode-missing', 'tool-parity-kilocode-unknown', 'tool-parity-zcode-missing', 'tool-parity-zcode-unknown', 'tool-parity-retired-drift', 'tool-parity-load-fault'];
// 命令边界三源对账闸 id 登记（单一事实源）：检测逻辑由 run.mjs 消费 command-boundary-parity 承载，
//   装载失败归 command-boundary-parity-load-fault；host-only 差异只告警不阻断（宿主权限层非 MCP 执法源）。
export const COMMAND_BOUNDARY_PARITY_GATE_IDS = [
  'command-boundary-parity-load-fault',
  'command-boundary-host-baseline-not-ask',
  'command-boundary-host-baseline-invalid',
  'command-boundary-host-baseline-unknown',
  'command-boundary-host-allow-conflicts-deny',
  'command-boundary-host-allow-asymmetric-broader',
  'command-boundary-host-deny-conflicts-allow',
  'command-boundary-forbidden-empty',
  'command-boundary-pwsh-prefixes-empty',
  'command-boundary-pwsh-prefixes-misaligned',
  'command-boundary-doc-missing',
  'command-boundary-doc-single-source-missing',
  'command-boundary-doc-heading-missing',
  'command-boundary-doc-authorization-missing',
  'command-boundary-doc-structure-missing',
  'command-boundary-structure-anchor-incomplete',
  'command-boundary-doc-structure-anchor-missing',
  'command-boundary-doc-structure-duplicated',
  'command-boundary-doc-key-table',
];

// 入口目录名过滤（纯函数）：点目录（内部内存）、显式登记的非平台工具根与本地构建产物根
// 都不是"未登记扫描根"；其余顶层目录全部进入 unscannedRoots 差集判定。
export function scanEntryDirNames(topLevelDirNames) {
  const skip = new Set([...NON_PLATFORM_ROOTS, ...BUILD_ARTIFACT_ROOTS]);
  return topLevelDirNames.filter((n) => !n.startsWith('.') && !skip.has(n));
}

// 未登记平台 fail-loud 检测（纯函数，只吃路径，不读磁盘）：平台治理/代理形态路径命中
// 通用拓扑正则却未被 CLASSES 登记分类 ⇒ 已扫描根内该类文件在 classify 过滤面被静默
// 丢弃、全部闸门失效；本函数把该态显式化，由扫描入口大声报错（fail-loud）。
// 触发域收窄声明：本函数输入面=已扫描根内文件；未登记顶层目录由 unscannedRoots 先行拦截。
export function unclassifiedPlatformFiles(files) {
  return files
    .filter((f) => (PLATFORM_GOVERNANCE_RE.test(f.path) || PLATFORM_AGENT_FILE_RE.test(f.path)) && classify(f.path) === null)
    .map((f) => f.path);
}

// 派生规则：平台存在编排器代理文件 <plat>/agents/plan-writer-sp.md ⇒ 派发权载体＝该 agent 文件；
// 否则（子代理-only 平台，父会话即编排器）⇒ 派发权载体＝<plat>/AGENTS.md。精确等值判定，
// 不用「前缀通配」——前缀通配会把派发义务扩散到无派发权的兄弟子代理文件上。
export function deriveDispatchCarrier(files, platform) {
  const paths = new Set(files.map((f) => f.path));
  const orchestrator = `${platform}/${ORCHESTRATOR_AGENT_SUFFIX}`;
  return paths.has(orchestrator) ? orchestrator : `${platform}/AGENTS.md`;
}

// —— 围栏状态机（CommonMark 语义）——
// 开启：行首 0~3 空格后的连续 >=3 个 ` 或 ~
// 闭合：同字符、长度 >= 开启长度、且标记后除空白外无内容（无 info string）
// 围栏内部的其它行一律按内容处理，不开启新围栏（故 4 反引号可安全包住 3 反引号）
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

export function scanFences(text) {
  const lines = text.split(/\r?\n/);
  const pairs = [];
  const stack = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = FENCE_RE.exec(lines[i]);
    if (!m) continue;
    const marks = m[2];
    const info = m[3];
    const ch = marks[0];
    const len = marks.length;
    // CommonMark：反引号围栏的 info string 不得含反引号（含则该行是行内代码，既不开启也不闭合围栏）；
    // 波浪号围栏无此限制（info 可含反引号）。
    if (ch === '`' && info.includes('`')) continue;
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ch === top.ch && len >= top.len && info.trim() === '') {
        pairs.push({ ...top, closeLine: i + 1 });
        stack.pop();
      }
      continue;
    }
    stack.push({ ch, len, info: info.trim(), openLine: i + 1 });
  }
  return { pairs, unclosed: stack.map((f) => f.openLine) };
}

// Markdown 文档层常驻检测器：有序列表连续性 + 相邻重复 bullet（内联，复用本文件 scanFences）。
function fencedSet(text) {
  const { pairs } = scanFences(text);
  const s = new Set();
  for (const p of pairs) for (let n = p.openLine; n <= p.closeLine; n += 1) s.add(n);
  return s;
}

export function fenceAllClosedFailures(files) {
  const out = [];
  for (const f of files) {
    const fence = scanFences(f.text);
    if (fence.unclosed.length > 0) out.push({ id: 'fence-all-closed', path: f.path, msg: `未闭合围栏开于行: ${fence.unclosed.join(', ')}` });
  }
  return out;
}

export function orderedListGapFailures(files) {
  const out = [];
  const ORD = /^(\s{0,3})(\d+)[.)]\s+(.*)$/;
  const HEAD = /^\s{0,3}#{1,6}\s/;
  for (const f of files) {
    const fenced = fencedSet(f.text);
    const lines = f.text.split(/\r?\n/);
    const prevByIndent = new Map(); // 缩进空格数 -> 该层前项序号
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (fenced.has(ln)) { prevByIndent.clear(); continue; }
      const line = lines[i];
      if (HEAD.test(line)) { prevByIndent.clear(); continue; }
      const m = ORD.exec(line);
      if (!m) {
        // 无序 bullet / 普通段落打断连续列表；空行不打断（沿用现状）
        if (line.trim() !== '') prevByIndent.clear();
        continue;
      }
      const indent = m[1].length;
      const num = parseInt(m[2], 10);
      for (const key of [...prevByIndent.keys()]) {
        if (key > indent) prevByIndent.delete(key); // 返回较浅层级时移除更深层状态
      }
      const prev = prevByIndent.get(indent);
      if (prev !== undefined && num !== prev + 1 && num !== prev) {
        out.push({ id: 'md-ordered-list-continuous', path: f.path, msg: `有序列表断号：行 ${ln} 序号 ${num} 未接续前项 ${prev}` });
      }
      prevByIndent.set(indent, num);
    }
  }
  return out;
}

const CJK = /[\u4e00-\u9fff]+/g;
function normalize(s) {
  return s.replace(/^\s*(?:\d+[.)]|[-*+])\s+/, '').replace(/[`*_#[]\]()（）「」《》,.。、；;：:!！?？\s]/g, '');
}
export function longestSharedCjkRun(a, b) {
  const ra = (normalize(a).match(CJK) || []).join('');
  const rb = (normalize(b).match(CJK) || []).join('');
  let best = 0;
  let prev = new Array(rb.length + 1).fill(0);
  for (let i = 1; i <= ra.length; i += 1) {
    const cur = new Array(rb.length + 1).fill(0); // 每轮新行清零：不等分支天然归 0，无脏值残留
    for (let j = 1; j <= rb.length; j += 1) {
      if (ra[i - 1] === rb[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

export function adjacentDuplicateBulletFailures(files, threshold = 12) {
  const out = [];
  const BULLET = /^(\s*)(?:\d+[.)]|[-*+])\s+(.*)$/;
  for (const f of files) {
    const fenced = fencedSet(f.text);
    const lines = f.text.split(/\r?\n/);
    const items = [];
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (fenced.has(ln)) continue;
      const m = BULLET.exec(lines[i]);
      if (m) items.push({ ln, indent: m[1].length, text: m[2] });
    }
    for (let i = 1; i < items.length; i += 1) {
      const a = items[i - 1];
      const b = items[i];
      if (a.indent !== b.indent) continue;
      if (b.ln - a.ln > 2) continue; // 相隔超过 1 空行不算相邻
      const shared = longestSharedCjkRun(a.text, b.text);
      // 收窄：短免责话术（如「（绝不执行，全模式不豁免）」恰 12 汉字）属合法强调，
      // 不构成近重复；要求共享段同时占较短项 CJK 长度 ≥25%，才判为整段逐字复用。
      const ra = (normalize(a.text).match(CJK) || []).join('');
      const rb = (normalize(b.text).match(CJK) || []).join('');
      const minLen = Math.min(ra.length, rb.length);
      if (minLen === 0) continue;
      if (shared >= threshold && shared / minLen >= 0.25) {
        out.push({ id: 'md-adjacent-duplicate-bullet', path: f.path, msg: `相邻列表项 ${a.ln}-${b.ln} 共享大段逐字文本（近重复）` });
      }
    }
  }
  return out;
}

// ATX 标题前后空行闸（补 md-* 检测盲区）：围栏内示例标题、frontmatter 内 #、
//   文首/文末标题、标题与围栏/frontmatter 相邻的合法紧凑排版均不判。复用 fencedSet（含开闭行）与
//   parseFrontmatter().endLine。触发域＝围栏外且 frontmatter 外的 ATX 标题紧邻非空行。
export function headingBlankLineFailures(files) {
  const out = [];
  const HEAD = /^ {0,3}#{1,6}(\s|$)/;
  for (const f of files) {
    const fenced = fencedSet(f.text);
    const lines = f.text.split(/\r?\n/);
    const fm = parseFrontmatter(f.text);
    const fmEnd = fm.present && fm.terminated ? fm.endLine : 0;
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (fenced.has(ln) || ln <= fmEnd) continue;
      if (!HEAD.test(lines[i])) continue;
      if (ln > 1 && ln - 1 > fmEnd && !fenced.has(ln - 1) && lines[i - 1].trim() !== '') {
        out.push({ id: 'md-heading-blank-line', path: f.path, msg: `标题缺前置空行：行 ${ln}「${lines[i].trim()}」上一行非空` });
      }
      if (i + 1 < lines.length && lines[i + 1].trim() !== '' && !fenced.has(ln + 1)) {
        out.push({ id: 'md-heading-blank-line', path: f.path, msg: `标题缺后置空行：行 ${ln}「${lines[i].trim()}」下一行非空` });
      }
    }
  }
  return out;
}

// md 文档格式闸扩展①：文件末尾换行（非空文件须以恰一个行终止符结尾；缺换行或多空行均报；CRLF/LF 均识别；空文件豁免）。
export function finalNewlineFailures(files) {
  const out = [];
  for (const f of files) {
    const t = f.text;
    if (t.length === 0) continue;
    const m = /(\r?\n)$/.exec(t);
    if (!m) { out.push({ id: 'md-final-newline', path: f.path, msg: '文件末尾缺换行' }); continue; }
    const rest = t.slice(0, t.length - m[1].length);
    if (/(\r?\n)$/.test(rest)) out.push({ id: 'md-final-newline', path: f.path, msg: '文件末尾多空行（应恰一个换行）' });
  }
  return out;
}

// md 文档格式闸扩展②：表格列数一致（围栏外以 | 起首的连续表格行，各行列数按未转义 | 切分须相等）。
export function tableColumnCountFailures(files) {
  const out = [];
  for (const f of files) {
    const fenced = fencedSet(f.text);
    const lines = f.text.split(/\r?\n/);
    let block = [];
    const flush = () => {
      if (block.length >= 2) {
        const first = block[0].cols;
        for (const b of block) {
          if (b.cols !== first) out.push({ id: 'md-table-column-count', path: f.path, msg: `表格列数不一致：行 ${b.ln} 有 ${b.cols} 列，表头 ${first} 列` });
        }
      }
      block = [];
    };
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (fenced.has(ln) || !/^\s*\|/.test(lines[i])) { flush(); continue; }
      let s = lines[i].trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      const cols = s.split(/(?<!\\)\|/).length;
      block.push({ ln, cols });
    }
    flush();
  }
  return out;
}

// md 文档格式闸扩展③：标题层级不跳级（围栏外、frontmatter 外 ATX 标题，层级 > 前一层级+1 报；围栏内标题不更新基线）。
export function headingNoSkipFailures(files) {
  const out = [];
  const HEAD = /^ {0,3}(#{1,6})(\s|$)/;
  for (const f of files) {
    const fenced = fencedSet(f.text);
    const lines = f.text.split(/\r?\n/);
    const fm = parseFrontmatter(f.text);
    const fmEnd = fm.present && fm.terminated ? fm.endLine : 0;
    let prev = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (fenced.has(ln) || ln <= fmEnd) continue;
      const m = HEAD.exec(lines[i]);
      if (!m) continue;
      const level = m[1].length;
      if (prev > 0 && level > prev + 1) out.push({ id: 'md-heading-no-skip', path: f.path, msg: `标题层级跳级：行 ${ln} h${level} 紧随 h${prev}` });
      prev = level;
    }
  }
  return out;
}



// —— frontmatter：缩进感知浅解析（足以区分标量叶子与嵌套 map） ——
export function parseYamlish(lines) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  let blockScalarIndent = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^\s*/)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    const t = raw.trim();
    const at = t.indexOf(':');
    if (at <= 0) continue;
    const key = t.slice(0, at).trim().replace(/^["']|["']$/g, '');
    const val = t.slice(at + 1).trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].node;
    if (val === '') {
      const node = {};
      parent[key] = node;
      stack.push({ indent, node });
    } else {
      parent[key] = val;
      if (val === '>' || val === '|' || val === '>-' || val === '|-' || val === '>+' || val === '|+') {
        blockScalarIndent = indent;
      }
    }
  }
  return root;
}

export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if ((lines[0] || '').trim() !== '---') return { present: false };
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return { present: true, terminated: false, endLine: -1, keys: [], tree: {} };
  const tree = parseYamlish(lines.slice(1, endIdx));
  return { present: true, terminated: true, endLine: endIdx + 1, keys: Object.keys(tree), tree };
}

// —— 臃肿闸门：产物字节棘轮检出（纯函数，只吃 [{path, text}]，不读磁盘）——
// 度量＝utf8 字节数（Buffer.byteLength，与 PowerShell Get-Item .Length 同口径：run.mjs 传入的 text
//   为磁盘原样读入、不剥行尾。本仓 .gitattributes:1-3 对 */*.md/*.mjs/*.json 强制 eol=lf，受闸跟踪面
//   不存在 CRLF，故盘字节＝blob 字节；若将来放宽 eol 归一，本句须重述，否则字节口径将出现双源）。
//   分类由 classify 决定：仅 SIZE_BUDGET 命中
//   的类别（platform-agent / platform-governance）参与判定，其余类别（skill/doc/未分类）恒不触发。
// 触发域：某件产物字节数 > 生效上限（per-file 豁免登记的 cap 优先，否则取类别默认上限）。
// 不该触发域：≤ 上限；类别无上限（非 agent/AGENTS 文件）；豁免表缺省空即无豁免。
// 棘轮语义：超限即报「删散文、禁止调高上限凑绿」。上限自身漂移分两道拦截，均不在本器内判定：
//   人类批准层＝selftest 的 SIZE_BUDGET <= SIZE_BUDGET_CEILING（抬 budget 必须同步抬 ceiling）；
//   物理层＝本文件 productHeadroomFailures（生效 cap 不得宽于实测×1.15 上界，措辞无关，删注释绕不过）。
//   本器只测产物对上限的逾越，职责单一，不复制登记表事实源。
export function productSizeFailures(files, budget = SIZE_BUDGET, exempt = SIZE_BUDGET_EXEMPT) {
  const out = [];
  for (const f of files) {
    const cls = classify(f.path);
    if (!cls) continue;
    const cap = budget[cls.id];
    if (cap === undefined) continue;
    const ex = exempt[f.path];
    const effCap = ex && typeof ex.cap === 'number' ? ex.cap : cap;
    const size = Buffer.byteLength(f.text, 'utf8');
    if (size > effCap) {
      out.push({
        id: 'product-size-budget',
        path: f.path,
        msg: `产物字节 ${size}B 超当前批准上限 ${effCap}B（类别 ${cls.id}）：调整上限必须有人类明确授权并同步测试与 ceiling`,
      });
    }
  }
  return out;
}

// cap 漂移检出（纯函数）：登记 cap 高于「实测字节+512+tolerance」即判「疑似取整抬高」。
// 单向：只抓 cap 过高/过松（棘轮完整性受损）；余量收紧（cap < 实测+512）属期望方向不报；
// cap < 实测 已由 productSizeFailures 判红，本器不重复。实测恰等于 cap-512 不触发。
export function sizeBudgetDriftFailures(files, exempt = SIZE_BUDGET_EXEMPT, tolerance = 128) {
  const out = [];
  for (const f of files) {
    const ex = exempt[f.path];
    if (!ex || typeof ex.cap !== 'number') continue;
    const size = Buffer.byteLength(f.text, 'utf8');
    const headroom = ex.cap - size;
    if (headroom < 0) continue;
    if (headroom > 512 + tolerance) {
      out.push({
        id: 'product-size-budget-drift',
        path: f.path,
        msg: `登记 cap ${ex.cap}B 高于实测 ${size}B+512+${tolerance}（余量 ${headroom}B）：疑似取整抬高，须按实测+512 收紧`,
      });
    }
  }
  return out;
}

// —— 臃肿闸门·余量上界：生效上限不得宽于 ceil100(实测 × 1.15) ——
// 度量与 productSizeFailures 同源同口径（Buffer.byteLength，磁盘原样读入、不剥行尾；本仓 .gitattributes:1-3
//   强制 eol=lf，受闸跟踪面无 CRLF，故盘字节＝blob 字节），二者互补：
//   本器拦「上限凭空抬高 / 产物瘦身后 cap 高悬」，product-size-budget 拦「产物越界」。
// 触发域：measured>0 且 measured<=effCap 且 effCap>headroomBound(measured)。
// 不该触发域：非预算类别；SIZE_BUDGET 无该类别键；effCap<=bound；measured>effCap（越界由
//   product-size-budget 独占计账，防一次越界刷两行虚增缺陷数）。
// 退化输入：measured===0（空产物/空串）跳过——不得因 bound=0 全线误红，空产物归 frontmatter
//   与新鲜度闸管；measured 恰等 bound、measured 恰等 effCap 均为合法边界，判绿。
export const HEADROOM_RATIO = 1.15;
export function headroomBound(bytes) {
  return Math.ceil((bytes * HEADROOM_RATIO) / 100) * 100;
}
export function productHeadroomFailures(files, budget = SIZE_BUDGET, exempt = SIZE_BUDGET_EXEMPT) {
  const out = [];
  for (const f of files) {
    const cls = classify(f.path);
    if (!cls) continue;
    const cap = budget[cls.id];
    if (cap === undefined) continue;
    const ex = exempt[f.path];
    const effCap = ex && typeof ex.cap === 'number' ? ex.cap : cap;
    const size = Buffer.byteLength(f.text, 'utf8');
    if (size === 0) continue;
    if (size > effCap) continue;
    const bound = headroomBound(size);
    if (effCap > bound) {
      out.push({
        id: 'product-size-headroom',
        path: f.path,
        msg: `生效上限 ${effCap}B 宽于实测 ${size}B 的批准上界 ${bound}B（ceil100(实测×1.15)）：产物已瘦身则 cap 必须跟降；确需扩容须人类批准并同步 ceiling；若系内容意外丢失致实测骤减，先恢复产物再议 cap`,
      });
    }
  }
  return out;
}

// —— kilocode 权限键判定纯函数（permission 下标量 deny＝收回即合规） ——
// 输入为 frontmatter 解析树（parseFrontmatter().tree）。只负责 edit/write 两类键：
// ① permission.edit / permission.write 为标量字符串 'deny' ⇒ 合规跳过；
// ② 同键为 'allow' 或任意 map（对象）⇒ 违规；
// ③ 顶层（非 permission 下）出现 edit / write ⇒ 仍按原义违规；
// ④ permission 缺失或非对象 ⇒ 回退为原顶层检查。
// 返回 null 表示合规；返回违规描述字符串表示判红。
export function kilocodeAgentKeyFailure(tree) {
  const root = tree && typeof tree === 'object' ? tree : {};
  // 流式 permission：`permission: {edit: allow}` 被 parseYamlish 存为字符串，宿主 YAML 加载器
  //   会将其读为与块式同一权限——不得借解析差异绕过判定；未加引号的流式形态（以 { 起始）直接判红。
  if (typeof root.permission === 'string' && /^\s*\{/.test(root.permission)) return 'permission-flow-style';
  const perm = root.permission && typeof root.permission === 'object' ? root.permission : null;
  const bad = [];
  for (const k of KILOCODE_FORBIDDEN_AGENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(root, k)) {
      bad.push(k);
      continue;
    }
    if (!perm || !Object.prototype.hasOwnProperty.call(perm, k)) continue;
    const value = perm[k];
    if (typeof value === 'string' && value === 'deny') continue;
    bad.push(k);
  }
  return bad.length > 0 ? bad.join(', ') : null;
}

const RUNTIME_EXECUTION_PACKS = [
  'skills/runtime-kilocode-execution-governance/SKILL.md',
  'skills/runtime-codebuddy-execution-governance/SKILL.md',
  'skills/runtime-zcode-execution-governance/SKILL.md',
];

function checkRuntimeRouting(files, push) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const path of RUNTIME_EXECUTION_PACKS) {
    const f = byPath.get(path);
    if (!f) {
      push('runtime-three-tool-routing-declared', path, 'runtime execution pack missing: ' + path);
      continue;
    }
    const missing = ['exec_guarded_command', 'verify_commit_closure', 'exec_sandboxed_command'].filter((token) => !f.text.includes(token));
    if (missing.length > 0) push('runtime-three-tool-routing-declared', path, 'missing routing tokens: ' + missing.join(','));
  }
}

function checkRequiredSkills(files, push) {
  for (const required of REQUIRED_SKILLS) {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const skill = byPath.get(required.path);
    if (!skill) {
      push('skill-required-file-present', required.path, 'required skill file missing: ' + required.path);
      continue;
    }
    const fm = parseFrontmatter(skill.text);
    if (!fm.present || !fm.terminated || fm.tree.name !== required.dir) {
      push('skill-frontmatter-name-matches-dir', required.path, `frontmatter name must equal ${required.dir}`);
    }
    const descriptionLine = skill.text.split(/\r?\n/).find((line) => /^description:/.test(line)) || '';
    const missingDescription = required.descriptionTokens.filter((token) => !descriptionLine.includes(token));
    if (missingDescription.length > 0) {
      push('skill-description-trigger-terms', required.path, 'description missing trigger tokens: ' + missingDescription.join(','));
    }
    const bodyStart = skill.text.indexOf('\n---', 4);
    const body = bodyStart === -1 ? '' : skill.text.slice(bodyStart + 4);
    const missingBoundary = required.bodyTokens.filter((token) => !body.includes(token));
    if (missingBoundary.length > 0) {
      push('skill-boundaries-enforced', required.path, 'body missing boundary tokens: ' + missingBoundary.join(','));
    }
    const readme = byPath.get(required.readme);
    const readmeHasEntry = readme && readme.text.split(/\r?\n/).some((line) => /^\|/.test(line) && line.includes(required.dir) && line.includes(required.path));
    if (!readmeHasEntry) {
      push('skill-readme-entry-listed', required.readme, 'README core entry table must list ' + required.dir + ' with path ' + required.path);
    }
  }
}

// leaseScanFiles＝租约占用闸专用文件集（缺省回落 files）：run.mjs 将 mcp 根源文件显式注入，
// 使名义扫描面（LEASE_TOKEN_FILE_RE 含 mcp）真实可达；其余闸门仍只消费 files（文档类判据
// 不施加于代码文件）。
export function runAll(files, leaseScanFiles = files) {
  const v = [];
  const push = (id, path, msg) => v.push({ id, path, msg });
  const byPath = new Map(files.map((f) => [f.path, f]));
  // 1310：候选判定已按剥围栏后文本（runtimeProfileHits/runtimePackRef 内部 stripFencedCode）——
  //   围栏内示例不再计入候选。
  const runtimeCandidates = files.filter((f) => classify(f.path)?.id !== 'skill'
    && (runtimeProfileHits(f.text).length > 0 || runtimePackRef(f.text).hits.length > 0));
  // 1310：runtime 族零声明不再静默回退 legacy——平台入口文件（AGENTS.md + agents/*.md）全部由
  //   生成源以 runtimeProfile 声明（build 角色↔profile 绑定），围栏外零 RUNTIME_PROFILE/RUNTIME_PACK
  //   声明＝声明被删或整体迁入围栏，报 runtime-marker-missing，不得静默落入 legacy 预算面。
  for (const f of files) {
    if (!(PLATFORM_GOVERNANCE_RE.test(f.path) || PLATFORM_AGENT_FILE_RE.test(f.path))) continue;
    if (runtimeProfileHits(f.text).length === 0 && runtimePackRef(f.text).hits.length === 0) {
      push('runtime-marker-missing', f.path, '围栏外零 RUNTIME_PROFILE/RUNTIME_PACK 声明（runtime 族入口必须围栏外声明）');
    }
  }
  for (const f of runtimeCandidates) {
    const profileHits = runtimeProfileHits(f.text);
    if (profileHits.length === 0) push('runtime-profile-marker-missing', f.path, 'RUNTIME_PROFILE 必须恰为一条，实测 0');
    else if (profileHits.length > 1) push('runtime-profile-marker-single', f.path, `RUNTIME_PROFILE 必须恰为一条，实测 ${profileHits.length}`);
  }
  const runtimeEntries = runtimeCandidates.filter((f) => runtimeProfileOf(f.text) !== null);
  const runtimeEntryPaths = new Set(runtimeEntries.map((f) => f.path));
  const runtimeSchema = runtimeEntries.length > 0 ? loadGovernanceSchema() : null;
  const semanticText = (f) => runtimeEntryPaths.has(f.path) ? effectiveRuntimeText(f, byPath) : f.text;

  for (const f of files) {
    const cls = classify(f.path);
    if (!cls) continue;

    // 围栏全闭合（源侧兜底；产物拼装契约在 build-agents 复用同函数）
    for (const s of fenceAllClosedFailures([f])) push(s.id, s.path, s.msg);

    // frontmatter 在场 / 缺席
    const fm = parseFrontmatter(f.text);
    if (cls.frontmatter === 'absent' && fm.present) {
      push('frontmatter-absent', f.path, '该类文件不应含 frontmatter');
    }
    if (cls.frontmatter === 'present') {
      if (!fm.present) {
        push('frontmatter-present', f.path, '缺少 frontmatter');
        continue;
      }
      if (!fm.terminated) {
        push('frontmatter-terminated', f.path, 'frontmatter 未以 --- 结束');
        continue;
      }

      // 键集：白名单外 / 必需缺失
      const spec = cls.id === 'skill' ? SKILL_KEYS : AGENT_KEYS[platformOf(f.path) || ''];
      if (spec) {
        const extra = fm.keys.filter((k) => !spec.whitelist.includes(k));
        if (extra.length > 0) push('frontmatter-keys-whitelist', f.path, `白名单外键: ${extra.join(', ')}`);
        const missing = spec.required.filter((k) => !fm.keys.includes(k));
        if (missing.length > 0) push('frontmatter-keys-required', f.path, `缺少必需键: ${missing.join(', ')}`);
      }

      if (cls.id === 'platform-agent') {
        const plat = platformOf(f.path);

        // 平台私有键互斥（结构化面）
        for (const [owner, keys] of Object.entries(PRIVATE_AGENT_KEYS)) {
          if (owner === plat) continue;
          const leak = keys.filter((k) => fm.keys.includes(k));
          if (leak.length > 0) push('platform-key-leak', f.path, `混入 ${owner} 私有键: ${leak.join(', ')}`);
        }

        // kilocode 实测雷区（权限键判定收敛至纯函数）：
        // permission 下标量 deny 合规，allow/map 与顶层声明仍判红（复用 id，STRUCTURAL_IDS 不变）。
        if (plat === 'kilocode') {
          const keyFailure = kilocodeAgentKeyFailure(fm.tree);
          if (keyFailure !== null) push('kilocode-m2-no-edit-key', f.path, `MD 内不得声明: ${keyFailure}`);
          for (const k of KILOCODE_MAP_KEYS) {
            const inPerm = fm.tree.permission && typeof fm.tree.permission === 'object' ? fm.tree.permission[k] : undefined;
            const holder = inPerm === undefined ? fm.tree[k] : inPerm;
            if (typeof holder === 'string') {
              push('kilocode-m7-bash-must-be-map', f.path, `${k} 不得写成标量（会触发工具整体裁剪）`);
            }
          }
        }

        // kilocode 复审者的 main 实例全 deny + subagent allow
        if (plat === 'kilocode' && KILOCODE_REVIEWER_ROLES.includes(roleOf(f.path))) {
          const perm = fm.tree.permission && typeof fm.tree.permission === 'object' ? fm.tree.permission : {};
          const notDeny = KILOCODE_MAIN_DENY_KEYS.filter((k) => perm[k] !== 'deny');
          if (notDeny.length > 0) push('kilocode-reviewer-main-deny', f.path, `main 实例键未 deny: ${notDeny.join(', ')}`);
          const notAllow = KILOCODE_SUBAGENT_ALLOW_KEYS.filter((k) => perm[k] !== 'allow');
          if (notAllow.length > 0) {
            push('kilocode-reviewer-subagent-allow', f.path, `缺少 allow: ${notAllow.join(', ')}`);
          }
        }
      }
    }

    // 配对等式
    for (const p of PAIRED) {
      if (!p.scope.some((re) => re.test(f.path))) continue;
      const text = semanticText(f);
      const a = countOccurrences(text, p.a);
      const b = countOccurrences(text, p.b);
      if (a !== b) push(p.id, f.path, `${p.a} 出现 ${a} 次，其中带 -uall 的仅 ${b} 次`);
    }
  }

  // 条款必含集
  for (const c of CLAUSES) {
    for (const re of c.expect) {
      const hit = files.filter((f) => re.test(f.path));
      if (hit.length === 0) push('clause-target-missing', String(re), '该模式未匹配到任何文件');
      for (const f of hit) {
        const text = semanticText(f);
        if (!text.includes(c.text)) push('clause-' + c.id, f.path, `缺少必含条款: ${c.text}`);
      }
    }
  }

  // 派发权载体派生（dispatch-carrier-derived）：租约三闸的必含载体由编排拓扑现场推导，
  // 不采用平台名硬编码，也不用 */agents/plan-writer*.md 通配（该通配会把派发义务要求在场于
  // tools: [] 且无派发权的 plan-writer-subagent-sp.md）。载体缺场即判红（fail-closed）：
  // 治理文件被删或新平台漏配时，租约义务不得静默消失（残差竞态会随之复发）。
  for (const platform of platformRoots(files)) {
    const carrier = deriveDispatchCarrier(files, platform);
    const hit = files.filter((f) => f.path === carrier);
    if (hit.length === 0) {
      // 缺场去重：每平台只报 1 条（旧实现随条款循环重复上报 3 条同路径违规）。
      push('dispatch-carrier-derived', carrier, `派发权载体缺场（平台 ${platform}）：${carrier}`);
      continue;
    }
    for (const c of DERIVED_CLAUSES) {
      for (const f of hit) {
        const text = semanticText(f);
        if (!text.includes(c.text)) push('clause-' + c.id, f.path, `缺少必含条款: ${c.text}`);
      }
    }
  }

  // 闸门声明逐字（片段）
  for (const g of GATES) {
    for (const re of g.expect) {
      const hit = files.filter((f) => re.test(f.path));
      if (hit.length === 0) push('gate-target-missing', String(re), '该模式未匹配到任何文件');
      for (const f of hit) {
        const missing = g.parts.filter((part) => !semanticText(f).includes(part));
        if (missing.length > 0) push('gate-' + g.id, f.path, `闸门声明不完整，缺片段: ${missing.join(' | ')}`);
      }
    }
  }

  // 平台私有调用标识必含
  for (const r of REQUIRED_IDENTIFIERS) {
    const hit = files.filter(
      (f) => classify(f.path)?.id === 'platform-agent' && platformOf(f.path) === r.platform && roleOf(f.path) === r.role,
    );
    if (hit.length === 0) push('identifier-target-missing', `${r.platform}/${r.role}`, '未匹配到文件');
    for (const f of hit) {
      if (!semanticText(f).includes(r.text)) push('identifier-' + r.id, f.path, `缺少平台私有标识: ${r.text}`);
    }
  }

  // —— runtime bootstrap / pack 结构、预算与 always-on——
  for (const f of runtimeEntries) {
    const ref = runtimePackRef(f.text);
    if (ref.hits.length !== 1) {
      push('runtime-pack-marker-single', f.path, `RUNTIME_PACK 必须恰为一条，实测 ${ref.hits.length}`);
    }
    const plat = f.path.split('/')[0];
    const profile = runtimeProfileOf(f.text);
    // 未登记 profile：记违规并停止本入口后续检查（不静默跳过预算/always-on）。
    const cfg = runtimeSchema && runtimeSchema.runtimeProfiles[profile];
    if (runtimeSchema && !cfg) {
      push('runtime-profile-unknown', f.path, `RUNTIME_PROFILE=${profile} 未在 governance-schema.runtimeProfiles 登记`);
      continue;
    }
    // 角色↔profile 适用性：入口角色必须与 RUNTIME_PROFILE 一致（防 profile 互换仍装配）。
    const role = entryRoleOf(f.path);
    if (role && role !== profile) {
      push('runtime-pack-path-mismatch', f.path, `入口角色 ${role} 与 RUNTIME_PROFILE=${profile} 不匹配`);
      continue;
    }
    let expectedPack;
    try { expectedPack = runtimePackPath(plat, profile); } catch (e) {
      push('runtime-profile-unknown', f.path, `无法由 profile 派生 pack 路径: ${String(e && e.message)}`);
      continue;
    }
    if (expectedPack && ref.path !== null && ref.path !== expectedPack) {
      push('runtime-pack-path-mismatch', f.path, `RUNTIME_PACK=${ref.path} 与 Schema 派生 ${expectedPack} 不一致`);
    }
    const pack = ref.path ? byPath.get(ref.path) : null;
    if (ref.path && !pack) push('runtime-pack-target-missing', f.path, `runtime pack 缺盘: ${ref.path}`);
    if (pack && classify(pack.path)?.id !== 'skill') {
      push('runtime-pack-target-missing', f.path, `runtime pack 目标不是生成 skill: ${ref.path}`);
    }
    if (cfg) {
      const body = stripFrontmatterAndMark(f.text);
      const chars = nonWhitespaceCodePoints(body);
      if (chars > cfg.bootstrapMaxNonWhitespace) {
        push('runtime-bootstrap-character-budget', f.path, `bootstrap 非空白字符 ${chars} 超上限 ${cfg.bootstrapMaxNonWhitespace}`);
      }
      const bytes = Buffer.byteLength(f.text, 'utf8');
      if (bytes > cfg.productMaxBytes) {
        push('runtime-product-byte-budget', f.path, `入口字节 ${bytes} 超上限 ${cfg.productMaxBytes}`);
      }
      if (pack) {
        const packBytes = Buffer.byteLength(pack.text, 'utf8');
        if (packBytes > cfg.packMaxBytes) {
          push('runtime-pack-byte-budget', pack.path, `pack 字节 ${packBytes} 超上限 ${cfg.packMaxBytes}`);
        }
      }
      const bodyNoFence = stripFencedCode(body);
      const required = [...runtimeSchema.alwaysOnTokens, ...cfg.alwaysOnTokens];
      const missing = required.filter((t) => !bodyNoFence.includes(t));
      if (missing.length > 0) push('runtime-always-on-token', f.path, `入口正文缺 always-on token: ${missing.join(' | ')}`);
    }
  }

  // Markdown 文档格式闸（各纯函数已内联于本文件）。
  for (const s of orderedListGapFailures(files)) push(s.id, s.path, s.msg);
  for (const s of adjacentDuplicateBulletFailures(files)) push(s.id, s.path, s.msg);
  for (const s of headingBlankLineFailures(files)) push(s.id, s.path, s.msg);
  for (const s of tableColumnCountFailures(files)) push(s.id, s.path, s.msg);

  // 臃肿闸门（字节棘轮）：legacy 合成产物沿旧闸；runtimeProfile 产品由新三闸全权判定。
  for (const s of productSizeFailures(files.filter((f) => !runtimeEntryPaths.has(f.path)))) push(s.id, s.path, s.msg);
  for (const s of productHeadroomFailures(files.filter((f) => !runtimeEntryPaths.has(f.path)))) push(s.id, s.path, s.msg);
  // cap 漂移检测器（sizeBudgetDriftFailures）在 A 谱系留作选装：当前批准 cap 含人类核准的
  // headroom（与 productHeadroomFailures 的 ceil100 上界口径并存），启用会误伤已批准余量；
  // 待 cap 按实测收紧后再接入 runAll。id 已登记、纯函数与断言已实现（非实现孤儿）。

  // 租约占用契约：lease 派生状态不得再出现 TTL/陈旧/年龄语义；file-lock stale reaper 不在本闸范围。
  // 扫描面＝leaseScanFiles（run.mjs 注入 mcp 根源文件补全名义面；缺省回落 files，单元夹具语义不变）。
  const LEASE_TOKEN_FILE_RE = /^(mcp|mcp\/tests|checks|spec|skills|zcode|kilocode|codebuddy)\//;
  const LEASE_TTL_TOKENS = [
    'LEASE_TTL_MS', 'STALE_RECOVERED', 'STALE_OTHER_LEASE', 'TTL 过期自愈', 'TTL 自愈接管',
    'age_ms',
  ];
  for (const f of leaseScanFiles) {
    if (!LEASE_TOKEN_FILE_RE.test(f.path)) continue;
    if (f.path.includes('.kilo/plans/') || f.path.startsWith('mcp/tests/')) continue;
    for (const token of LEASE_TTL_TOKENS) {
      if (f.text.includes(token)) push('lease-occupancy-no-ttl', f.path, `租约占用契约禁止 TTL/陈旧/年龄 token: ${token}`);
    }
  }

  checkRequiredSkills(files, push);
  checkRuntimeRouting(files, push);
  return v;
}
