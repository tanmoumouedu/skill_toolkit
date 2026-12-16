// checks/branch-parity.mjs — 二象漂移对账闸（dev 生成器支 vs products 产物支）。
// 逐路径比 blob：生成 24 件 + 21 badges + MCP 运行时 + 手写 skills + .github/scripts(5) 要求逐字节相同；
// 允许差异白名单（README/.gitignore/根AGENTS/mcp/README/.coderabbit.yaml/PRODUCTS-MANIFEST）本应不同；
// products 支禁带生成器专用面（checks/spec/mcp/tests/dev-only 工作流与脚本）。
// 纯函数式（吃 root 目录字符串，不假设仓库根），故 selftest 可用合成两分支夹具驱动。
// 零外部依赖，仅 node:fs / node:path / node:url；交付集单源复用 publish-products.mjs 的 DELIVERABLES。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DELIVERABLES, DIVERGENT_FILES, projectPackageBytes } from './publish-products.mjs';

// 二象分歧文件清单单一权威源＝publish-products.mjs 的 DIVERGENT_FILES（依赖方向固定为
//   branch-parity → publish-products 单向；历史上本文件曾另有同语义本地声明，靠交叉夹具防漂移，
//   现收敛单源——ALLOW_DIFF 为再导出别名（同一对象引用），引用同一性即漂移防护。
export const ALLOW_DIFF = DIVERGENT_FILES;

// products 支禁带项（生成器专用面 + 会在 main 触发检查/强推 dev 的 dev-only 项）。
export const FORBIDDEN_IN_PRODUCTS = [
  'checks/',
  'spec/',
  'mcp/tests/',
  '.github/workflows/sync-upstream.yml',
  '.github/scripts/sync-upstream.sh',
];

// main 侧 .coderabbit.yaml 不得屏蔽的交付面 path_filters（否则交付面在 main 上不被外部审）。
export const CODERABBIT_MAIN_FORBIDDEN_FILTERS = [
  '!kilocode/**',
  '!codebuddy/**',
  '!zcode/**',
  '!skills/runtime-*/**',
];

// glob 语义判定原语——字面成员判定漏宽 glob（`!*`、`!kilo*ode/**`）屏蔽交付面。
//   glob→正则：先转义正则特殊符（含 [ ]——minimatch 系字符类不在转义语义内，含方括号的模式
//   由不支持形态显式拒判 unsupported 承接，不依赖本函数的字面量语义），`**/`→`(.+/)?`、`**`→`.*`、`*`→`[^/]*`、`?`→`[^/]`；
//   裸 `*` 特判匹配一切（排除意图面）。样本＝交付面代表路径（main 上必受外部审）。
//   编译正则必须带 `i` 旗标——CodeRabbit 官方 path_filters 匹配为 case-insensitive
//   （Minimatch nocase 语义），`!KiLoCode/**` 在 CodeRabbit 端真实屏蔽交付面；闸内若大小写敏感
//   则零命中＝零违规＝假绿（fail-open），故匹配链全程按同一口径判。
export const CODERABBIT_DELIVERABLE_SAMPLES = [
  'kilocode/AGENTS.md', 'kilocode/README.md', 'kilocode/agents/plan-writer-sp.md',
  'codebuddy/AGENTS.md', 'codebuddy/README.md', 'codebuddy/agents/plan-writer-sp.md',
  'zcode/AGENTS.md', 'zcode/README.md', 'zcode/agents/plan-writer-sp.md',
  'skills/runtime-kilocode-execution-governance/SKILL.md',
  'skills/runtime-codebuddy-execution-governance/SKILL.md',
  'skills/runtime-zcode-execution-governance/SKILL.md',
  'skills/lean-readme/SKILL.md',
  '.github/scripts/auto-fill-pr.mjs',
  'mcp/plan-governor.js',
];
function coderabbitGlobToRe(glob) {
  if (glob === '*') return /.*/i;
  const esc = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/\*\*\//g, '␀SS␀').replace(/\*\*/g, '␀GS␀').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/␀SS␀/g, '(.+/)?').replace(/␀GS␀/g, '.*') + '$', 'i');
}
function coderabbitGlobMatches(glob, sample) {
  return coderabbitGlobToRe(glob).test(sample);
}
// 排除语义：被审 ⇔（无正向规则 ∨ 任一正向命中）∧ 无负向命中；
//   被排除 ⇔ 负向命中，或（存在正向规则且无正向命中——正向收窄域外即未被审）。
//   负向命中不因正向覆盖而豁免（收窄域内显式排除仍未被审）；
//   正向收窄域外交付文件由调用方逐文件点名 coverage-gap。
function coderabbitFiltersExcludeSample(filters, sample) {
  const neg = [];
  const pos = [];
  for (const f of filters) {
    if (typeof f !== 'string') continue;
    if (f.startsWith('!')) neg.push(f.slice(1));
    else pos.push(f);
  }
  if (neg.some((g) => coderabbitGlobMatches(g, sample))) return true;
  return pos.length > 0 && !pos.some((g) => coderabbitGlobMatches(g, sample));
}

const toOs = (rel) => rel.split('/').join(path.sep);
const stripSlash = (rel) => rel.replace(/\/+$/, '');

function readText(abs) {
  try { return fs.readFileSync(abs, 'utf8'); } catch { return null; }
}

// 文本 CRLF→LF 归一（消除 checkout EOL 噪声：同一 LF blob 因 autocrlf/eol 在两处落地不同字节）；
// 二进制（前 8000 字节含 NUL）原样比较。publish 为逐字节复制，故真实漂移不会只体现为 EOL 差异。
function normalizeEol(buf) {
  const probe = buf.subarray(0, Math.min(buf.length, 8000));
  if (probe.includes(0)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let o = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue; // drop CR of CRLF, keep LF
    out[o] = buf[i];
    o += 1;
  }
  return out.subarray(0, o);
}

function contentEquals(a, b) {
  if (a.length === b.length && a.equals(b)) return true;
  return normalizeEol(a).equals(normalizeEol(b));
}

// 递归列目录内全部文件（相对 root 的 posix 路径）；跳过 vcs/依赖/过程目录。
export function listFiles(root) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', '.kilo', '.zcode', '.cache']);
  const walk = (relDir) => {
    const absDir = relDir ? path.join(root, toOs(relDir)) : root;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const rel = relDir ? relDir + '/' + e.name : e.name;
      if (e.isDirectory()) walk(rel);
      else out.push(rel);
    }
  };
  walk('');
  return out.sort();
}

// 展开单个交付项为文件清单：目录递归展开；文件返回自身；缺失返回空（缺失由 compareTrees 判定）。
function expandDeliverableFiles(root, rel) {
  const norm = stripSlash(rel);
  const abs = path.join(root, toOs(norm));
  let st;
  try { st = fs.lstatSync(abs); } catch { return []; }
  if (st.isDirectory()) {
    const out = [];
    const walk = (relDir) => {
      const absDir = path.join(root, toOs(relDir));
      for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
        const childRel = relDir + '/' + e.name;
        if (e.isDirectory()) walk(childRel);
        else out.push(childRel);
      }
    };
    walk(norm);
    return out;
  }
  return [norm];
}

// 字面路径判定：非字符串/空/绝对/含反斜杠/含 .. 段 均非字面。
export function isLiteralPath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (path.isAbsolute(p)) return false;
  if (p.includes('\\')) return false;
  if (p.split('/').some((seg) => seg === '..')) return false;
  return true;
}

// glob 元字符判定（* ? [ ] { } $ 反引号）。
export function hasGlobMeta(p) {
  if (typeof p !== 'string') return false;
  return /[*?[\]{}]/.test(p) || p.includes('$') || p.includes('`');
}

// 交付清单字面性校验（对账面不接受对象/拼接/穿越）。
export function checkPathsLiteral(paths = []) {
  const violations = [];
  for (const p of paths) {
    if (!isLiteralPath(p)) violations.push({ path: typeof p === 'string' ? p : JSON.stringify(p), reason: 'non-literal-path' });
  }
  return { ok: violations.length === 0, violations };
}

// 交付清单 glob 校验（不接受通配/变量展开/花括号）。
export function checkNoGlob(paths = []) {
  const violations = [];
  for (const p of paths) {
    if (hasGlobMeta(p)) violations.push({ path: String(p), reason: 'glob-meta' });
  }
  return { ok: violations.length === 0, violations };
}

// 交付路径链接校验（禁 junction/软链接跨 root 承接）：逐项父目录链与其展开文件 lstat；
//   父目录链任一既有段为符号链接即记违规并跳过该项展开（否则 expandDeliverableFiles
//   会经链接目录把外树文件当交付内容收走）。
export function checkNoSymlink(root, deliverables = DELIVERABLES) {
  const violations = [];
  const seen = new Set();
  const parentHasLink = (rel) => {
    let probe = root;
    for (const seg of rel.split('/').slice(0, -1)) {
      probe = path.join(probe, toOs(seg));
      let st;
      try { st = fs.lstatSync(probe); } catch { return false; }
      if (st.isSymbolicLink()) return true;
    }
    return false;
  };
  const consider = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    let st;
    try { st = fs.lstatSync(path.join(root, toOs(rel))); } catch { return; }
    if (st.isSymbolicLink()) violations.push({ path: rel, reason: 'symlink' });
  };
  for (const rel of deliverables) {
    const norm = stripSlash(rel);
    if (parentHasLink(norm)) {
      violations.push({ path: norm, reason: 'parent-symlink' });
      continue;
    }
    consider(norm);
    for (const f of expandDeliverableFiles(root, norm)) consider(f);
  }
  return { ok: violations.length === 0, violations };
}

// products 支禁带生成器专用面。
export function checkMainExcludesDevOnly(productsRoot) {
  const violations = [];
  for (const rel of FORBIDDEN_IN_PRODUCTS) {
    const norm = stripSlash(rel);
    if (fs.existsSync(path.join(productsRoot || '', toOs(norm)))) violations.push({ path: norm, reason: 'dev-only-in-products' });
  }
  return { ok: violations.length === 0, violations };
}

// 剥离行内/整行注释（引号内 # 不剥），返回去注释文本。
function stripYamlComment(line) {
  let out = '';
  let quote = null;
  for (const ch of line) {
    if (quote) { out += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '#') break;
    out += ch;
  }
  return out;
}

// 行级解析 YAML 列表段：仅统计声明键实际所在块内的列表项（注释提及不计入）。
//   parentKey 约束嵌套（如 auto_review 之下的 base_branches、reviews 之下的 path_filters）；
//   parentKey 未在场时该段不生效（顶层同名键不算声明）。
function parseInlineStrings(value) {
  if (!value.startsWith('[') || !value.endsWith(']')) return null;
  let rest = value.slice(1, -1).trim();
  const items = [];
  while (rest) {
    const item = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[a-zA-Z0-9_./^$*?-]+)\s*(,|$)/.exec(rest);
    if (!item) return null;
    const token = item[1];
    try {
      items.push(token.startsWith('"') ? JSON.parse(token) : token.startsWith("'") ? token.slice(1, -1).replace(/''/g, "'") : token);
    } catch { return null; }
    rest = rest.slice(item[0].length).trimStart();
  }
  return items;
}

function parseCoderabbitListSection(text, parentKey, sectionKey) {
  const expected = parentKey === 'reviews' ? ['reviews', sectionKey] : ['reviews', parentKey, sectionKey];
  const chain = [];
  const out = [];
  let listIndent = null;
  let skipIndent = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const clean = stripYamlComment(raw);
    const line = clean.trim();
    if (!line) continue;
    const indent = clean.length - clean.trimStart().length;
    // 非目标键 YAML 块标量内容区：整段跳过不参与键值解析（否则内容行含
    // 冒号会误触 unsupported-coderabbit-list）。
    if (skipIndent !== null) {
      if (indent > skipIndent) continue;
      skipIndent = null;
    }
    if (listIndent !== null && indent >= listIndent && /^-\s/.test(line)) {
      const values = parseInlineStrings('[' + line.slice(1).trim() + ']');
      if (!values || values.length !== 1) return null;
      out.push(values[0]); continue;
    }
    if (listIndent !== null && indent > listIndent) return null;
    listIndent = null;
    while (chain.length && chain[chain.length - 1].indent >= indent) chain.pop();
    if (line.startsWith('<<:') && chain.every((node, i) => node.key === expected[i])) return null;
    // 引号键容转义（`"((?:[^"\\]|\\.)*)"` / 单引号 `''` 转义）——识别超集。
    const pair = /^(?:([A-Za-z_][\w-]*)|"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')\s*:\s*(.*)$/.exec(line);
    if (!pair) {
      if (indent === 0 && line.startsWith('{')) return null;
      // 键形但不可解析 → 显式报错（不得当「无过滤规则」放行）；列表项（- 前缀）保留 continue。
      if (!line.startsWith('-') && line.includes(':')) return null;
      continue;
    }
    // 引号键解码——双引号键经 JSON 反转义（坏转义→null 上拒，不回落原样转义串：
    //   回落串永不匹配目标键，采集为空即被当「无过滤规则」放行——与「键形但不可解析须显式
    //   报错」教义相悖的 fail-open），单引号键 `''`→`'`。
    const keyRaw = pair[1] !== undefined ? pair[1]
      : pair[2] !== undefined ? (() => { try { return JSON.parse('"' + pair[2] + '"'); } catch { return null; } })()
      : (pair[3] !== undefined ? pair[3].replace(/''/g, "'") : undefined);
    // 引号键不可解析 → null → 上游落成 unsupported-coderabbit-list 拒绝（fail-closed）。
    if (keyRaw === null) return null;
    // 非目标键 YAML 块标量（`key: |`/`>`，可带 +/- 修饰符）：其缩进内容区整体跳过；
    // 目标键前缀自身的块标量维持原判定（parseInlineStrings 失败仍走 unsupported，fail-loud 不变）。
    if (pair[4] && /^[|>][+-]?$/.test(pair[4].trim())
      && ![...chain, { key: keyRaw }].every((node, i) => node.key === expected[i])) {
      skipIndent = indent;
      continue;
    }
    chain.push({ key: keyRaw, indent });
    if (!chain.every((node, i) => node.key === expected[i])) continue;
    if (chain.length < expected.length) { if (pair[4]) return null; continue; }
    if (!pair[4]) listIndent = indent;
    else {
      const values = parseInlineStrings(pair[4]);
      if (!values) return null;
      out.push(...values);
    }
  }
  return out;
}

// coderabbit 二象配置（dev 须在 reviews.auto_review.base_branches 声明 ^dev$、products 的
//   reviews.path_filters 不得屏蔽交付面；注释内容不参与判定）+ sync-upstream 不得进 products。
export function checkCoderabbitAndSyncupstream({ devRoot, productsRoot, deliverables = DELIVERABLES, skip = new Set() } = {}) {
  const violations = [];
  const devCfg = readText(path.join(devRoot || '', '.coderabbit.yaml'));
  const devBases = devCfg === null ? [] : parseCoderabbitListSection(devCfg, 'auto_review', 'base_branches');
  if (devBases === null) {
    violations.push({ path: '.coderabbit.yaml', reason: 'unsupported-coderabbit-list:base_branches' });
  } else if (devCfg === null || !devBases.includes('^dev$')) {
    violations.push({ path: '.coderabbit.yaml', reason: 'dev-coderabbit-missing-dev-base' });
  }
  const prodCfg = readText(path.join(productsRoot || '', '.coderabbit.yaml'));
  if (prodCfg === null) {
    violations.push({ path: '.coderabbit.yaml', reason: 'products-coderabbit-missing' });
  } else {
    const prodFilters = parseCoderabbitListSection(prodCfg, 'reviews', 'path_filters');
    if (prodFilters === null) violations.push({ path: '.coderabbit.yaml', reason: 'unsupported-coderabbit-list:path_filters' });
    // 不支持的 glob 形态显式拒判——花括号展开（{a,b}）不在转义语义内，
    //   静默字面匹配会误导维护者以为展开生效（fail-open）——显式记违规交人工。
    //   方括号 [ ]（扩面）同判：minimatch 系语义中为字符类而 coderabbitGlobToRe
    //   按字面量转义，含字符类的排除模式在闸内不命中造成假绿——显式拒绝，不参与通过判定。
    if (Array.isArray(prodFilters)) {
      for (const f of prodFilters) {
        if (typeof f === 'string' && /[{}[\]]/.test(f)) violations.push({ path: '.coderabbit.yaml', reason: 'unsupported-coderabbit-glob:' + f });
      }
    }
    // 字面成员判定＋glob 语义判定并行——字面清单先行（既有 reason 序稳定），glob 增量随后。
    // 样本域＝静态代表样本 ∪ dev 侧真实交付文件展开（分歧白名单项除外）——静态 15 样本
    // mcp 面仅 1 件，逐件排除规则可绕静态域。
    const sampleSet = new Set(CODERABBIT_DELIVERABLE_SAMPLES);
    if (devRoot) {
      // 样本展开只吃调用方传入的交付清单；链接预检被拒项（skip，按去尾斜杠归一）
      //   不得再经展开进入样本域——否则同一被拒项既判 symlink 违规，又被展开参与过滤匹配。
      const skipSet = new Set([...skip].map(stripSlash));
      for (const d of deliverables) {
        const norm = stripSlash(d);
        if (ALLOW_DIFF.has(norm) || skipSet.has(norm)) continue;
        for (const f of expandDeliverableFiles(devRoot, d)) sampleSet.add(f);
      }
    }
    const globExcluded = new Set();
    const coverageGaps = [];
    if (Array.isArray(prodFilters)) {
      for (const sample of sampleSet) {
        if (!coderabbitFiltersExcludeSample(prodFilters, sample)) continue;
        let attributed = false;
        for (const f of prodFilters) {
          if (typeof f === 'string' && f.startsWith('!') && coderabbitGlobMatches(f.slice(1), sample)) { globExcluded.add(f); attributed = true; }
        }
        if (!attributed) coverageGaps.push(sample);
      }
    }
    // 本行字面 includes 为大小写敏感的快路径（原样登记 reason 稳定）——大小写错位变体
    //   （如 !KiLoCode/**）由上方 glob 语义判定（coderabbitGlobMatches 带 i 旗标，与 CodeRabbit
    //   nocase 口径一致）承接：命中样本后落入下方 globExcluded 循环，reason 按原始过滤规则登记，
    //   不在此处重复判等以免双计违规。
    for (const f of CODERABBIT_MAIN_FORBIDDEN_FILTERS) {
      if (prodFilters?.includes(f)) violations.push({ path: '.coderabbit.yaml', reason: 'products-blocks-deliverable:' + f });
    }
    for (const f of globExcluded) {
      if (!CODERABBIT_MAIN_FORBIDDEN_FILTERS.includes(f)) violations.push({ path: '.coderabbit.yaml', reason: 'products-blocks-deliverable:' + f });
    }
    // 正向收窄域外交付文件：配置了正向规则但交付文件未被任一正向命中——逐文件点名。
    for (const f of coverageGaps) {
      violations.push({ path: '.coderabbit.yaml', reason: 'products-coderabbit-coverage-gap:' + f });
    }
  }
  for (const p of ['.github/workflows/sync-upstream.yml', '.github/scripts/sync-upstream.sh']) {
    if (fs.existsSync(path.join(productsRoot || '', toOs(p)))) violations.push({ path: p, reason: 'products-has-sync-upstream' });
  }
  return { ok: violations.length === 0, violations };
}

// 交付集逐字节漂移对账（白名单项跳过内容比对，本应不同）。
export function compareTrees(devRoot, productsRoot, { deliverables = DELIVERABLES, allowDiff = ALLOW_DIFF, skip = new Set() } = {}) {
  const violations = [];
  for (const rel of deliverables) {
    const norm = stripSlash(rel);
    if (allowDiff.has(norm) || skip.has(norm)) continue;
    // 尾斜杠定类型期望——无 `/` 项须两侧均普通文件、带 `/` 项须两侧均目录；
    //   双侧同型但违期望同样判红（不得静默把「目录当文件/文件当目录」继续比对）。
    //   ENOENT 沿用既有 missing 语义（missing-both-sides / missing-in-products 承接）。
    const wantDir = rel.endsWith('/');
    let typeMismatch = false;
    for (const sideRoot of [devRoot, productsRoot]) {
      let st;
      try { st = fs.lstatSync(path.join(sideRoot || '', toOs(norm))); } catch { continue; }
      if (!(wantDir ? st.isDirectory() : st.isFile())) typeMismatch = true;
    }
    if (typeMismatch) { violations.push({ path: norm, reason: 'deliverable-type-mismatch:' + norm }); continue; }
    const devFiles = expandDeliverableFiles(devRoot, norm);
    // 必交付项两端都缺＝交付缺口：dev 侧展开为空不得静默跳过（fail-open 盲区），
    //   products 侧同域展开亦空时记 missing-both-sides。
    if (devFiles.length === 0 && expandDeliverableFiles(productsRoot, norm).length === 0) {
      violations.push({ path: norm, reason: 'missing-both-sides' });
    }
    for (const f of devFiles) {
      const pf = path.join(productsRoot || '', toOs(f));
      if (!fs.existsSync(pf)) { violations.push({ path: f, reason: 'missing-in-products' }); continue; }
      let a;
      let b;
      try { a = fs.readFileSync(path.join(devRoot, toOs(f))); b = fs.readFileSync(pf); }
      catch { violations.push({ path: f, reason: 'unreadable' }); continue; }
      // 投影改写面（package.json / mcp/package.json）：dev 期望字节先经与 publish 同源的
      //   投影管线改写再比对——否则 products 侧的改写版会被逐字节误判 content-drift。
      //   顺序＝先改写后 EOL 归一：改写输出为确定性 LF 序列化，products 侧按其比对；
      //   dev 侧 checkout 的 CRLF 噪声由 contentEquals 的 CRLF→LF 归一承接（改写产出的
      //   规范字节本身即 LF，两侧同口径）。非包文件原样透传，判定零变化。
      if (!contentEquals(projectPackageBytes(f, a), b)) violations.push({ path: f, reason: 'content-drift' });
    }
    const devSet = new Set(devFiles);
    for (const f of expandDeliverableFiles(productsRoot, norm)) {
      if (!devSet.has(f)) violations.push({ path: f, reason: 'only-in-products' });
    }
  }
  return { ok: violations.length === 0, violations };
}

// 聚合对账入口（投影前/后皆可调）：逐字节漂移 + 禁带面 + 二象配置 + 链接 + 清单字面/glob。
export function precheckDeliverableLinks(devRoot, productsRoot, deliverables = DELIVERABLES) {
  const p = checkNoSymlink(productsRoot, deliverables);
  const d = checkNoSymlink(devRoot, deliverables);
  const skip = new Set([...p.violations, ...d.violations].map((v) => stripSlash(String(v.path).split('/').slice(-1)[0] === '' ? v.path : deliverables.find((x) => stripSlash(x) === v.path || String(v.path).startsWith(stripSlash(x) + '/')) || v.path)));
  return { violations: [...p.violations, ...d.violations], skip };
}
export function runBranchParity(devRoot, productsRoot, { deliverables = DELIVERABLES, allowDiff = ALLOW_DIFF } = {}) {
  const violations = [];
  const merge = (r) => violations.push(...r.violations);
  const pre = precheckDeliverableLinks(devRoot, productsRoot, deliverables);
  const allowed = deliverables.filter((d) => !pre.skip.has(stripSlash(d)));
  merge(compareTrees(devRoot, productsRoot, { deliverables, allowDiff, skip: pre.skip }));
  merge(checkMainExcludesDevOnly(productsRoot));
  merge(checkCoderabbitAndSyncupstream({ devRoot, productsRoot, deliverables: allowed }));
  merge({ violations: pre.violations });
  merge(checkPathsLiteral(deliverables));
  merge(checkNoGlob(deliverables));
  return { ok: violations.length === 0, violations };
}

// 常驻闸 id 登记（单一事实源）：与 invariants.mjs BRANCH_PARITY_GATE_IDS / run.mjs 探测器同源。
// run.mjs 在能定位 products 根时调用 branchParityGate 并逐 id 出报表，杜绝绿色盲区。
export const BRANCH_PARITY_GATE_IDS = [
  'branch-parity-deliverable-drift',
  'branch-parity-main-excludes-dev-only',
  'branch-parity-coderabbit-and-syncupstream',
  'branch-parity-deliverable-symlink',
  'branch-parity-paths-non-literal',
  'branch-parity-paths-glob',
];

// 打 id 的聚合（供 run.mjs 常驻闸消费）：每个检查的 violations 归入其登记 id。
export function branchParityGate(devRoot, productsRoot, opts = {}) {
  const deliverables = opts.deliverables ?? DELIVERABLES;
  const allowDiff = opts.allowDiff ?? ALLOW_DIFF;
  const out = [];
  const tag = (id, v) => out.push({ id, path: v.path, msg: v.reason });
  const pre = precheckDeliverableLinks(devRoot, productsRoot, deliverables);
  const allowed = deliverables.filter((d) => !pre.skip.has(stripSlash(d)));
  for (const v of compareTrees(devRoot, productsRoot, { deliverables, allowDiff, skip: pre.skip }).violations) tag('branch-parity-deliverable-drift', v);
  for (const v of checkMainExcludesDevOnly(productsRoot).violations) tag('branch-parity-main-excludes-dev-only', v);
  for (const v of checkCoderabbitAndSyncupstream({ devRoot, productsRoot, deliverables: allowed }).violations) tag('branch-parity-coderabbit-and-syncupstream', v);
  for (const v of pre.violations) tag('branch-parity-deliverable-symlink', v);
  for (const v of checkPathsLiteral(deliverables).violations) tag('branch-parity-paths-non-literal', v);
  for (const v of checkNoGlob(deliverables).violations) tag('branch-parity-paths-glob', v);
  return out;
}

// CLI：node checks/branch-parity.mjs <devRoot> <productsRoot>
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch { return false; }
})();
if (invokedDirectly) {
  const [devRoot, productsRoot] = process.argv.slice(2);
  if (!devRoot || !productsRoot) {
    console.error('用法: node checks/branch-parity.mjs <devRoot> <productsRoot>');
    process.exit(2);
  }
  const res = runBranchParity(devRoot, productsRoot);
  for (const v of res.violations) console.error('DRIFT ' + v.path + ' :: ' + v.reason);
  console.log(res.ok ? 'BRANCH-PARITY OK' : 'BRANCH-PARITY DRIFT=' + res.violations.length);
  process.exit(res.ok ? 0 : 1);
}
