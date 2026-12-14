'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const RECEIPT_SCHEMA = 'ledger-receipt-v1';
const LEDGER_PARAM_KEYS = ['LEDGER_REVIEW_MODE', 'LEDGER_SCAN_MODE', 'LEDGER_BASE_REF', 'LEDGER_SCOPE_DIRS', 'LEDGER_DOMAIN_WORDS', 'LEDGER_SELF_REFERENCE_MODE'];
const SELF_REFERENCE_MODES = ['external', 'tool-suite'];
const LEDGER_HIGH_RULES = [
  { rule: 'round-ledger', re: /(本轮|上一轮|r\d+\s*(审查|复审|返工)|第\s*\d+\s*轮)/ },
  { rule: 'task-ref', re: /(Task\s*\d|计划\s*[:：]\s*\d|PR\s*#\d)/ },
  { rule: 'evidence-ref', re: /(见证据日志|落此文件|实测零命中|取证|在册|定稿|裁定|必红|真红)/ },
  { rule: 'section-ref', re: /§\d+(\.\d+)+/ },
  { rule: 'review-trace', re: /(Nitpick|Minor|Major|Critical)\s*(发现|问题|评审|审查)/ },
  { rule: 'ignored-path-ref', re: /\.kilo\/plans/ },
  { rule: 'methodology-name', re: /(Fact[- ]Supremacy|Contract[- ]Supremacy|Red[- ]Light|baseline[- ]redlist)/ },
  { rule: 'bug-ref', re: /(Bug\s?\d|缺陷\s?\d)/ },
  { rule: 'fix-id-ref', re: /(根因修复|误拒根因|收口批次|人类改判|人类定版|Bot\s?意见|review\s?契约|CodeRabbit\s?#\d|批次\s?\d|Batch\s?\d|P\d+-O\d+|防过修|负控|方案\s?\d|契约\s?\d+[abc]?（|契约\s?[①②③④⑤⑥⑦⑧⑨]|父契约|行为契约\s?[0-9DW]|契约\s?§|契约\s?A\d|契约\s?:\d|(^|[^A-Za-z0-9])F\d{1,2}[a-z]?([^A-Za-z0-9]|$)|(^|[^A-Za-z0-9])E\d{1,2}([^A-Za-z0-9]|$)|(^|[^A-Za-z0-9])G\d{1,2}([^A-Za-z0-9]|$))/ },
  { rule: 'line-cross-ref', re: /\.(mjs|cjs|js|json|ya?ml|md):[0-9]+|（:[0-9]{2,4}|\(:[0-9]{2,4}/ },
];
const LEDGER_MEDIUM_HINT_RE = /(本轮改为|经.*修正|复审后|回灌|返工|已按.*调整|定版|退役|旧口径|收口|根因|修复契约|锚测)/;
const EXCLUDED_PATH_RE = /(^|\/)(tests?|__tests__|fixtures?)\/|\.test\.[cm]?js$|regress\.mjs$|selftest\.mjs$/;
const SELF_REFERENCE_PATH_RE = /((^|\/)skills\/process-ledger-cleanup\/)|((^|\/)skills\/baseline-redlist\/SKILL\.md$)|((^|\/)skills\/(branch-surgery|git-commit-msg|plan-file-first|zcode-plan-first)\/SKILL\.md$)|((^|\/)skills\/runtime-[^/]+-governance\/SKILL\.md$)|((^|\/)mcp\/(ledger-scan-core\.cjs|plan-governor\.js)$)|((^|\/)checks\/(attack-ledger|registry|build-status-badges|tool-table-parity)(?:-selftest)?\.mjs$)|((^|\/)spec\/(blocks\/|anchor-library\/|governance-schema\.json$))|((^|\/)spec\/platform\/[^/]+\/manifest\.json$)|((^|\/)(codebuddy|kilocode|zcode)\/AGENTS\.md$)|((^|\/)(codebuddy|kilocode|zcode)\/README\.md$)|((^|\/)(codebuddy|kilocode|zcode)\/agents\/)/;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => canonicalJson(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function encodeReceipt(value) {
  return Buffer.from(canonicalJson(value), 'utf8').toString('base64url');
}
function decodeReceipt(token) {
  return JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
}
function toPosixRel(value) {
  return String(value).split(path.sep).join('/');
}
function splitList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean);
  return [];
}
function normalizeScopeDirs(value, workspace) {
  const out = [];
  const seen = new Set();
  for (const item of splitList(value)) {
    const abs = path.resolve(workspace, item);
    if (abs !== workspace && !abs.startsWith(workspace + path.sep)) throw new Error('ledger-scope-outside-workspace:' + item);
    const rel = toPosixRel(path.relative(workspace, abs));
    const normalized = rel === '' ? '.' : rel;
    if (!seen.has(normalized)) { seen.add(normalized); out.push(normalized); }
  }
  return out;
}
function normalizeParams(input, workspace) {
  const reviewMode = input && input.reviewMode === 'cumulative' ? 'cumulative' : 'single';
  const scanMode = input && ['fine', 'coarse', 'full'].includes(input.scanMode) ? input.scanMode : 'fine';
  const baseRef = input && typeof input.baseRef === 'string' ? input.baseRef.trim() : '';
  const selfReferenceMode = input && typeof input.selfReferenceMode === 'string' && input.selfReferenceMode.trim() ? input.selfReferenceMode.trim() : 'external';
  if (reviewMode === 'single' && baseRef) throw new Error('ledger-base-ref-forbidden-in-single');
  if (reviewMode === 'cumulative' && !baseRef) throw new Error('ledger-base-ref-missing');
  // 选项注入形态（- 或空白起始）在参数层即拒：baseRef 直通 git 参数面，不得以旗标形态触达
  //   rev-parse（参照 expandVerifyTargets.revOk 的既有拒绝形态）。
  if (/^[-\s]/.test(baseRef)) throw new Error('ledger-base-ref-invalid:' + baseRef);
  if (!SELF_REFERENCE_MODES.includes(selfReferenceMode)) throw new Error('ledger-self-reference-mode-invalid:' + selfReferenceMode);
  return {
    schemaVersion: 1,
    reviewMode,
    scanMode,
    baseRef,
    selfReferenceMode,
    scopeDirs: normalizeScopeDirs(input && input.scopeDirs, workspace),
    domainWords: [...new Set(splitList(input && input.domainWords))].sort(),
    planPath: toPosixRel((input && input.planPath) || ''),
    planSha256: String((input && input.planSha256) || ''),
    reportPath: toPosixRel((input && input.reportPath) || ''),
  };
}
function parseLedgerParams(planText, workspace) {
  const values = new Map();
  const errors = [];
  let fence = null;
  for (const line of String(planText).split(/\r?\n/)) {
    const fm = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fm) {
      const mark = fm[1];
      const tail = fm[2];
      if (fence === null) fence = { ch: mark[0], len: mark.length };
      else if (mark[0] === fence.ch && mark.length >= fence.len && tail.trim() === '') fence = null;
      continue;
    }
    if (fence !== null) continue;
    const match = line.match(/^(LEDGER_[A-Z_]+)=(.*)$/);
    if (!match) continue;
    if (values.has(match[1])) errors.push('ledger-param-duplicate:' + match[1]);
    else values.set(match[1], match[2]);
  }
  for (const key of LEDGER_PARAM_KEYS) if (!values.has(key)) errors.push('ledger-param-missing:' + key);
  if (errors.length > 0) return { ok: false, params: null, errors };
  try {
    return { ok: true, params: normalizeParams({ reviewMode: values.get('LEDGER_REVIEW_MODE'), scanMode: values.get('LEDGER_SCAN_MODE'), baseRef: values.get('LEDGER_BASE_REF'), scopeDirs: values.get('LEDGER_SCOPE_DIRS'), domainWords: values.get('LEDGER_DOMAIN_WORDS'), selfReferenceMode: values.get('LEDGER_SELF_REFERENCE_MODE') }, workspace), errors: [] };
  } catch (error) {
    return { ok: false, params: null, errors: [String(error && error.message || error)] };
  }
}
function makeGit(workspace) {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[k];
  // 每次调用独占私有临时目录作空全局配置来源；不写固定共享路径（并发扫描互不踩踏），仍屏蔽用户级配置。
  const emptyConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-ledger-gitconfig-'));
  const emptyGitConfig = path.join(emptyConfigDir, 'empty');
  const emptyHooksDir = path.join(emptyConfigDir, 'hooks');
  try { fs.writeFileSync(emptyGitConfig, '', { mode: 0o600 }); } catch { /* 只读环境回落：由 Git 自身处理 */ }
  try { fs.mkdirSync(emptyHooksDir, { recursive: true }); } catch { /* 只读环境回落：Git 仍按空 hooks 路径处理 */ }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  const git = function git(args, allowStatuses = [0]) {
    // -c color.ui/color.diff=false 覆盖用户全局着色配置；仅靠 --no-color 不覆盖 grep/status 等 diff 子命令面的 color.ui。
    // 同时隔离外部钩子/监视器/外部 diff 与 grep 列号配置，避免只读扫描被用户级配置改变输出形态。
    const result = spawnSync('git', [
      '--no-optional-locks',
      '-c', 'core.quotePath=false',
      '-c', 'color.ui=false',
      '-c', 'color.diff=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=' + emptyHooksDir,
      '-c', 'diff.external=',
      '-c', 'grep.column=false',
      '--no-pager',
      ...args,
    ], { cwd: workspace, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env });
    if (result.error) throw result.error;
    if (!allowStatuses.includes(result.status)) throw new Error('git-failed:' + args.join(' ') + ':exit=' + result.status + ':' + String(result.stderr || ''));
    return { stdout: String(result.stdout || ''), status: result.status };
  };
  // R4 回收：私有空配置临时目录由调用方（scanLedger wrapper）在 finally best-effort 回收；
  // 回收失败不得推翻扫描结果；幂等（目录已不存在时 force 静默）。
  git.cleanup = () => { try { fs.rmSync(emptyConfigDir, { recursive: true, force: true }); } catch { /* best-effort 回收 */ } };
  return git;
}
function containsDomainWord(line, domainWords) {
  for (const word of domainWords) {
    if (!word) continue;
    const re = new RegExp('(^|[^A-Za-z0-9_])' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Za-z0-9_]|$)');
    if (re.test(line)) return true;
  }
  return false;
}
function classify(line, domainWords) {
  const domain = containsDomainWord(line, domainWords);
  for (const item of LEDGER_HIGH_RULES) if (item.re.test(line)) return { confidence: domain ? 'low' : 'high', matched_rule: item.rule };
  if (LEDGER_MEDIUM_HINT_RE.test(line)) return { confidence: domain ? 'low' : 'medium', matched_rule: 'narrative' };
  return null;
}
// JS 正则源 → POSIX ERE 翻译单源：POSIX ERE 不支持 \d/\s（GNU 回落字面 d、歧义字符类可致报错），
// 直拼 git grep -E 会预筛漏行。契约：仅翻译既有规则族合法构造；不可表达构造（\D/\S、悬空转义、
// 未闭合类）显式抛错 fail-closed，绝不产零命中回执。JS 侧 classify 仍以原正则为准（本函数只服务预筛）。
// git grep 内建引擎按字节匹配括号表达式，非 ASCII 字符（如全角冒号＝3 字节）在 `[..]` 内无法按整字命中：
// emitClass 把含非 ASCII 的类改写为「ASCII 字节类 | 非 ASCII 字面多字节序列」交替组，保持与 JS 整字语义一致。
function emitClass(expanded) {
  const chars = Array.from(expanded);
  const nonAscii = chars.filter((cc) => cc.codePointAt(0) > 0x7f);
  if (nonAscii.length === 0) return '[' + expanded + ']';
  const ascii = chars.filter((cc) => cc.codePointAt(0) <= 0x7f);
  if (ascii.includes('-') || ascii.includes('\\')) throw new Error('toPosixEre: not-supported:ascii-range-in-mixed-class');
  const parts = [];
  if (ascii.length === 1) parts.push(ascii[0] === '^' ? '\\^' : ascii[0]);
  else if (ascii.length > 1) parts.push('[' + ascii.join('') + ']');
  for (const cc of nonAscii) parts.push(cc);
  return '(' + parts.join('|') + ')';
}
// 取反类在字节引擎下无法表达多字节整字取反（会漏掉非 ASCII 字节序列的“不属于”语义）——当前规则族无此形态，显式抛错。
function emitNegatedClass(expanded) {
  if (Array.from(expanded).some((cc) => cc.codePointAt(0) > 0x7f)) throw new Error('toPosixEre: not-supported:negated-class-non-ascii');
  return '[^' + expanded + ']';
}
// 1352：JS \s 空白集的显式交替超集——ASCII 控制空白（\t\n\v\f\r 与空格）由 [[:space:]] 覆盖；
//   其余 JS \s 成员为字面多字节序列（字节引擎按字面匹配，LC_ALL=C 下 U+3000 亦命中——emitClass 同语义）。
const JS_SPACE_NON_ASCII = ['\u0085', '\u00A0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200A', '\u2028', '\u2029', '\u202F', '\u205F', '\u3000'];
const JS_SPACE_SUPERSET_ERE = '([[:space:]]|' + JS_SPACE_NON_ASCII.join('|') + ')';

function toPosixEre(jsSource) {
  const src = String(jsSource);
  const translateAtom = (body) => {
    let expanded = '';
    for (let k = 0; k < body.length; k += 1) {
      const ch = body[k];
      if (ch !== '\\') { expanded += ch; continue; }
      const n = body[k + 1];
      if (n === undefined) throw new Error('toPosixEre: unterminated-escape');
      if (n === 'd') { expanded += '0-9'; k += 1; continue; }
      // 1352：类内 \s 在字节引擎无保守超集表达（交替组不能入括号表达式）——显式 fail-closed。
      //   现规则族（LEDGER_HIGH_RULES/MEDIUM）实核全部 \s 在类外，零消费方波及。
      if (n === 's') throw new Error('toPosixEre: not-supported:s-in-class');
      if (n === 'D' || n === 'S') throw new Error('toPosixEre: not-supported:' + n);
      expanded += ch + n; k += 1;
    }
    return expanded;
  };
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1];
      if (n === undefined) throw new Error('toPosixEre: unterminated-escape');
      if (n === 'd') { out += '[0-9]'; i += 2; continue; }
      if (n === 's') { out += JS_SPACE_SUPERSET_ERE; i += 2; continue; }
      if (n === 'D' || n === 'S') throw new Error('toPosixEre: not-supported:' + n);
      out += c + n; i += 2; continue;
    }
    if (c === '[') {
      let j = i + 1;
      if (src[j] === '^') j += 1;
      if (src[j] === ']') j += 1; // 首位 ] 为字面量
      while (j < src.length && src[j] !== ']') { if (src[j] === '\\') j += 1; j += 1; }
      if (j >= src.length) throw new Error('toPosixEre: unterminated-class');
      let body = src.slice(i + 1, j);
      let neg = '';
      if (body.startsWith('^')) { neg = '^'; body = body.slice(1); }
      const expanded = translateAtom(body);
      out += neg ? emitNegatedClass(expanded) : emitClass(expanded);
      i = j + 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}
function decodeGitQuotedPath(s) {
  let i = 1, out = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '"') return out;
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) return null;
      const map = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v' };
      if (map[n] !== undefined) { out += map[n]; i += 2; continue; }
      const oct = s.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) { out += String.fromCharCode(parseInt(oct, 8)); i += 4; continue; }
      return null;
    }
    out += c; i += 1;
  }
  return null;
}
function readContainedFile(fs, path, workspace, abs) {
  const realRoot = fs.realpathSync(workspace);
  const realParent = fs.realpathSync(path.dirname(abs));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) { const err = new Error('ledger-read-escape: ' + abs); err.code = 'EPERM'; throw err; }
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) { const err = new Error('ledger-read-restricted: ' + abs); err.code = 'ERESTRICTED'; throw err; }
  return fs.readFileSync(abs, 'utf8');
}
function scanLedger(options) {
  // R4 回收 wrapper：自建 makeGit（未注入 gitRunner）时，扫描结束（含抛错路径）在 finally 回收；
  // 注入 gitRunner 时本层不做任何清理（不删他人目录，旧式替身语义不变）。
  const ownsGit = !options.gitRunner;
  const gitRunner = ownsGit ? makeGit(options.workspace) : options.gitRunner;
  try {
    return scanLedgerCore({ ...options, gitRunner });
  } finally {
    if (ownsGit && gitRunner && typeof gitRunner.cleanup === 'function') {
      try { gitRunner.cleanup(); } catch { /* best-effort 回收 */ }
    }
  }
}
function scanLedgerCore(options) {
  const workspace = options.workspace;
  const params = normalizeParams(options.params, workspace);
  const applySelfReferenceExclusions = params.selfReferenceMode === 'tool-suite';
  const scannerSha256 = sha256(fs.readFileSync(__filename));
  const git = options.gitRunner || makeGit(workspace);
  const readFile = options.readFile || ((filePath) => readContainedFile(fs, path, workspace, filePath));
  const grepOutputFormat = options.grepOutputFormat === 'colon' ? 'colon' : 'nul';
  const scopeArgs = params.scopeDirs.length > 0 ? ['--', ...params.scopeDirs.map((d) => (d === '.' || d === '' ? d : ':(literal)' + d))] : [];
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  // baseRef 解析三道收口：--verify --end-of-options 阻断旗标注入面；解析结果仅 40-64 位
  //   十六进制 OID 才入差面（ref 名/路径回显等形态一律拒——baseArgs 会进后续 diff 参数面）。
  let baseRefResolved = '';
  if (params.baseRef) {
    baseRefResolved = git(['rev-parse', '--verify', '--end-of-options', params.baseRef + '^{commit}']).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(baseRefResolved)) throw new Error('ledger-base-ref-unresolved:' + params.baseRef);
  }
  const baseArgs = params.reviewMode === 'cumulative' ? [baseRefResolved] : [];
  const statusOut = git(['status', '--short', '-uall', '-z', ...scopeArgs]).stdout;
  const hits = [];
  const seenHits = new Set();
  let excluded = 0;
  function addHit(file, lineNo, line, added) {
    const normalizedFile = toPosixRel(file);
    const selfReference = applySelfReferenceExclusions && SELF_REFERENCE_PATH_RE.test(normalizedFile);
    if (EXCLUDED_PATH_RE.test(normalizedFile) || selfReference) { excluded += 1; return; }
    const verdict = classify(line, params.domainWords);
    if (!verdict) return;
    const hit = { file: normalizedFile, line: lineNo, snippet: line.trim().slice(0, 200), confidence: verdict.confidence, matched_rule: verdict.matched_rule, added: added === true };
    const key = canonicalJson(hit);
    if (!seenHits.has(key)) { seenHits.add(key); hits.push(hit); }
  }
  function scanDiff(text) {
    let file = null, lineNo = 0, oldLeft = 0, newLeft = 0;
    for (const line of String(text).split(/\r?\n/)) {
      if (oldLeft || newLeft) {
        const tag = line[0];
        if (tag === '+' && newLeft > 0) { if (file !== null) addHit(file, lineNo, line.slice(1), true); newLeft--; lineNo++; }
        else if (tag === '-' && oldLeft > 0) oldLeft--;
        else if (tag === ' ' && oldLeft > 0 && newLeft > 0) {
          if (file !== null && params.scanMode === 'coarse') addHit(file, lineNo, line.slice(1), false);
          oldLeft--; newLeft--; lineNo++;
        }
        continue;
      }
      if (line.startsWith('diff --git ')) { file = null; continue; }
      if (line.startsWith('+++ ')) {
        let p = line.slice(4);
        if (p.startsWith('"')) {
          // C 风格引号路径（含 " \ 控制字符）先解码；无法解码即抛错，不产零命中回执。
          const decoded = decodeGitQuotedPath(p);
          if (decoded === null) throw new Error('scanLedger: 无法解码 +++ 头路径: ' + line.slice(0, 80));
          p = decoded;
        }
        if (p === '/dev/null') { file = null; continue; }
        file = p.startsWith('b/') ? p.slice(2) : p;
        continue;
      }
      const h = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (h) { oldLeft = Number(h[1] ?? 1); lineNo = Number(h[2]); newLeft = Number(h[3] ?? 1); }
    }
  }
  // 显式固定 a/ b/ 前缀，覆盖用户 diff.noprefix / diff.mnemonicPrefix 配置；--no-color/--word-diff=none 同族抑制着色与词级差异形态，保 scanDiff 固定格式解析。
  const diffCommon = ['--no-ext-diff', '--no-textconv', '--text', '--no-color', '--word-diff=none', '--src-prefix=a/', '--dst-prefix=b/', '-U0', ...baseArgs, ...scopeArgs];
  const diffs = [
    git(['diff', ...diffCommon]).stdout,
    git(['diff', '--cached', ...diffCommon]).stdout,
  ];
  if (params.scanMode !== 'full') diffs.forEach(scanDiff);
  const records = statusOut.split('\0').filter(Boolean);
  const untracked = records.filter((record) => record.startsWith('?? ')).map((record) => record.slice(3));
  const untrackedHashes = Object.create(null);
  for (const file of untracked) {
    const abs = path.resolve(workspace, file);
    if (!abs.startsWith(workspace + path.sep)) continue;
    let content;
    try { content = readFile(abs); } catch (err) { if (err.code === 'EPERM' || err.code === 'ERESTRICTED') { excluded += 1; continue; } throw err; }
    untrackedHashes[file] = sha256(content);
    content.split(/\r?\n/).forEach((line, index) => addHit(file, index + 1, line, true));
  }
  if (params.scanMode === 'coarse') {
    const changed = new Set(), deleted = new Set();
    for (const prefix of [['diff'], ['diff', '--cached']]) {
      const entries = git([...prefix, '--no-renames', '--name-status', '-z', ...baseArgs, ...scopeArgs]).stdout.split('\0');
      for (let i = 0; i + 1 < entries.length && entries[i]; i += 2) {
        const name = entries[i + 1];
        changed.add(name);
        if (entries[i] === 'D') deleted.add(name);
      }
    }
    for (let i = 0; i < records.length; i++) {
      const xy = records[i].slice(0, 2), name = records[i].slice(3);
      if (xy !== '??') changed.add(name);
      if (xy.includes('D')) deleted.add(name);
      if (/[RC]/.test(xy)) i++;
    }
    for (const file of changed) {
      if (untracked.includes(file)) continue;
      const abs = path.join(workspace, file);
      let content;
      try { content = readFile(abs); } catch (err) {
        if (err.code === 'ENOENT' && deleted.has(file) && !fs.lstatSync(abs, { throwIfNoEntry: false })) continue;
        if (err.code === 'EPERM' || err.code === 'ERESTRICTED') { excluded += 1; continue; }
        throw err;
      }
      content.split(/\r?\n/).forEach((line, index) => addHit(file, index + 1, line, false));
    }
  }
  if (params.scanMode === 'full') {
    // 预筛 pattern 经 toPosixEre 翻译：与 JS 侧 classify（原正则单源）对同一台账行的命中集合一致。
    const pattern = LEDGER_HIGH_RULES.map((item) => toPosixEre(item.re.source)).concat([toPosixEre(LEDGER_MEDIUM_HINT_RE.source)]).join('|');
    // 同时扫工作树与暂存索引：仅索引含命中（工作树已改回）也不得漏检；addHit 按 canonicalJson 去重。
     const views = [
       git(['grep', '-z', '-nE', '--text', pattern, ...scopeArgs], [0, 1]),
       git(['grep', '--cached', '-z', '-nE', '--text', pattern, ...scopeArgs], [0, 1]),
     ];
    for (const result of views) {
      const raw = result.stdout || '';
      if (grepOutputFormat === 'colon') {
        for (const line of raw.split(/\r?\n/)) {
          const match = line.match(/^(.+?):(\d+):(.*)$/);
          if (match) addHit(match[1], Number(match[2]), match[3], false);
        }
        continue;
      }
      // 严格 git grep -z：每条命中记录为 <file>\0<line>\0<content>，记录之间以换行分隔。
      // 先按 NUL 读取路径与行号，再从内容起点查找记录末换行；路径自身含换行时也不会错位。
      let pos = 0;
      while (pos < raw.length) {
        const fileEnd = raw.indexOf('\0', pos);
        if (fileEnd < 0) throw new Error('git-grep-nul-malformed: missing path terminator');
        const file = raw.slice(pos, fileEnd);
        const lineEnd = raw.indexOf('\0', fileEnd + 1);
        if (lineEnd < 0) throw new Error('git-grep-nul-malformed: missing line terminator');
        const lineRaw = raw.slice(fileEnd + 1, lineEnd);
        if (!/^[1-9]\d*$/.test(lineRaw)) throw new Error('git-grep-nul-malformed: line=' + lineRaw);
        const contentStart = lineEnd + 1;
        let contentEnd = raw.indexOf('\n', contentStart);
        if (contentEnd < 0) contentEnd = raw.length;
        let content = raw.slice(contentStart, contentEnd);
        if (content.endsWith('\r')) content = content.slice(0, -1);
        addHit(file, Number(lineRaw), content, false);
        pos = contentEnd < raw.length ? contentEnd + 1 : raw.length;
      }
    }
  }
  const counts = { high: 0, medium: 0, low: 0 };
  hits.forEach((hit) => { counts[hit.confidence] += 1; });
  const state = {
    head,
    baseRefResolved,
    statusSha256: sha256(statusOut),
    diffSha256: sha256(diffs.join('\n\u0000\n')),
    untrackedContentSha256: sha256(canonicalJson(untrackedHashes)),
    stateFingerprint: '',
  };
  state.stateFingerprint = sha256(canonicalJson({ head: state.head, baseRefResolved: state.baseRefResolved, statusSha256: state.statusSha256, diffSha256: state.diffSha256, untrackedContentSha256: state.untrackedContentSha256 }));
  const hitsFingerprint = sha256(canonicalJson(hits));
  const receiptValue = { schema: RECEIPT_SCHEMA, scannerSha256, params, state, counts, excluded, hitsFingerprint };
  return { ...receiptValue, hits, receipt: encodeReceipt(receiptValue) };
}
function verifyReceipt(token, expectedParams, actual, options) {
  let receipt;
  try { receipt = decodeReceipt(token); } catch { return { ok: false, errors: ['ledger-receipt-invalid'], receipt: null }; }
  const errors = [];
  const depth = options && options.depth === 'minimal' ? 'minimal' : 'full';
  if (!receipt || typeof receipt !== 'object') {
    // 解码为 null/布尔/数字/字符串（如 base64("null")）：与既有 !receipt 分支同形记账后立即收敛，
    // 不做任何后续解引用——契约是返回结构化错误数组，绝不抛 TypeError 绕过调用方的单报告容错。
    errors.push('ledger-receipt-schema-invalid');
    errors.push('ledger-receipt-scanner-mismatch');
    return { ok: false, errors, receipt: null, depth };
  }
  if (receipt.schema !== RECEIPT_SCHEMA) errors.push('ledger-receipt-schema-invalid');
  if (receipt.scannerSha256 !== actual.scannerSha256) errors.push('ledger-receipt-scanner-mismatch');
  if (canonicalJson(receipt.params) !== canonicalJson(expectedParams)) errors.push('ledger-receipt-params-mismatch');
  if (canonicalJson(receipt.state) !== canonicalJson(actual.state)) errors.push('ledger-receipt-state-stale');
  // ROUTINE 最小通道：canonical base fields 必验，summary 字段（counts/excluded/hits）不参与。
  if (depth === 'full') {
    if (canonicalJson(receipt.counts) !== canonicalJson(actual.counts)) errors.push('ledger-receipt-counts-mismatch');
    if (receipt.excluded !== actual.excluded) errors.push('ledger-receipt-excluded-mismatch');
    if (receipt.hitsFingerprint !== actual.hitsFingerprint) errors.push('ledger-receipt-hits-mismatch');
  }
  return { ok: errors.length === 0, errors, receipt, depth };
}

module.exports = { RECEIPT_SCHEMA, LEDGER_HIGH_RULES, LEDGER_MEDIUM_HINT_RE, EXCLUDED_PATH_RE, SELF_REFERENCE_PATH_RE, sha256, canonicalJson, encodeReceipt, decodeReceipt, normalizeParams, parseLedgerParams, scanLedger, toPosixEre, verifyReceipt, makeGit };
