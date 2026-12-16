import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanFences } from './invariants.mjs';
import { loadGovernanceSchema as baseLoadGovernanceSchema } from './governance-schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }
  return value;
}
export function stableStringify(value) { return JSON.stringify(stableValue(value)); }
export function formatTraceLine(value, schema = loadGovernanceSchema()) { return schema.executionTrace.linePrefix + stableStringify(value); }
function fencedLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  const { pairs, unclosed } = scanFences(String(text || ''));
  const set = new Set();
  for (const pair of pairs) for (let n = pair.openLine; n <= pair.closeLine; n += 1) set.add(n);
  for (const open of unclosed) for (let n = open; n <= lines.length; n += 1) set.add(n);
  return { lines, set };
}
export function loadGovernanceSchema() { return baseLoadGovernanceSchema(); }
export function loadExecutionTraceSchema(schema = loadGovernanceSchema()) { return schema.executionTrace; }
function parseContext(value, schema = loadGovernanceSchema()) {
  if (!value || typeof value !== 'object') return [];
  const cfg = schema.executionTrace.contextKeys;
  return cfg.filter((key) => value[key] === undefined).map((key) => '缺字段 ctx.' + key);
}
export function validateTrace(value, schema = loadGovernanceSchema(), root = ROOT) {
  const cfg = schema.executionTrace;
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['回执必须为 JSON 对象'];
  for (const key of cfg.requiredKeys) if (!(key in value)) errors.push('缺字段 ' + key);
  if (value.v !== cfg.version) errors.push('v 必须为 ' + cfg.version);
  if (!cfg.resultEnum.includes(value.result)) errors.push('result 不在值域');
  if (!cfg.assertionEnum.includes(value.assertion)) errors.push('assertion 不在值域');
  if (!cfg.channelEnum.includes(value.channel)) errors.push('channel 不在值域');
  if (typeof value.trace_id !== 'string' || value.trace_id.length === 0) errors.push('trace_id 必须为非空字符串');
  if (typeof value.clause !== 'string' || value.clause.length === 0) errors.push('clause 必须为非空字符串');
  if (typeof value.op !== 'string' || value.op.length === 0) errors.push('op 必须为非空字符串');
  const ctx = value.ctx;
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) errors.push('ctx 必须为对象');
  else errors.push(...parseContext(ctx, schema));
  if (!value.observed || typeof value.observed !== 'object' || Array.isArray(value.observed)) errors.push('observed 必须为对象');
  if (!value.expected || typeof value.expected !== 'object' || Array.isArray(value.expected)) errors.push('expected 必须为对象');
  if (typeof value.at !== 'string' || Number.isNaN(Date.parse(value.at))) errors.push('at 必须为 ISO 时间字符串');
  const evidence = value.evidence;
  if (evidence && typeof evidence === 'object' && typeof evidence.planPath === 'string' && evidence.planPath !== '.') {
    const abs = path.resolve(root, evidence.planPath);
    const lexicalInside = abs === root || abs.startsWith(root + path.sep);
    let realRoot = '';
    let real = '';
    try { realRoot = fs.realpathSync(root); real = fs.realpathSync(abs); } catch { /* realpath 失败则 physicalInside 按 false 判定 */ }
    const physicalInside = real !== '' && (real === realRoot || real.startsWith(realRoot + path.sep));
    const physicalFile = physicalInside && fs.existsSync(real) && fs.statSync(real).isFile();
    if (!lexicalInside || !physicalFile) errors.push('evidence.planPath 必须解析为工作区内真实文件');
  }
  return errors;
}
export function parseTraceLines(text, schema = loadGovernanceSchema(), root = ROOT) {
  const { lines, set } = fencedLines(text);
  const prefix = schema.executionTrace.linePrefix;
  const entries = [];
  const errors = [];
  lines.forEach((line, index) => {
    if (set.has(index + 1) || !line.startsWith(prefix)) return;
    const raw = line.slice(prefix.length).trim();
    let value;
    try { value = JSON.parse(raw); } catch (error) { errors.push({ line: index + 1, msg: 'JSON 解析失败: ' + error.message }); return; }
    const validationErrors = validateTrace(value, schema, root);
    validationErrors.forEach((msg) => errors.push({ line: index + 1, msg }));
    const canonical = stableStringify(value) === raw;
    if (!canonical) errors.push({ line: index + 1, msg: '非 canonical JSON 字面' });
    // 校验失败或非 canonical 字面只记错误，不入 entries——无效数据绝不流入 reconcile 候选
    // （否则可被 latest 选中满足报告闸）；errors 记账形状与数量与改动前一致。
    if (validationErrors.length === 0 && canonical) entries.push({ line: index + 1, raw, value });
  });
  return { entries, errors };
}
function gitText(root, args, extraEnv = null) {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[k];
  // 只读快照调用不得执行仓库/全局配置指定的外部 fsmonitor，也不读系统级配置：
  //   argv 前置 -c core.fsmonitor= 屏蔽配置钩子；-c core.excludesFile= 屏蔽宿主全局/XDG 忽略文件
  //   （仓库自身 .gitignore 规则不受影响）；GIT_CONFIG_NOSYSTEM=1 拒绝 system 配置注入。
  // snapshot-config-isolation-gate：用户级与 env 注入配置隔离——GIT_CONFIG_COUNT/KEY_*/VALUE_*
  //   可经环境变量直注任意配置（与用户级配置文件同效、不经文件），覆写 GLOBAL 不阻断它；
  //   旧式 GIT_CONFIG/GIT_CONFIG_SYSTEM 指针形态与 GIT_CONFIG_PARAMETERS（git config.h 消费面）一并剥除。GIT_CONFIG_GLOBAL 指向进程唯一的
  // 不存在路径（git 对缺失配置文件静默忽略，起草期实弹核验 Exit 0），封锁继承 env 与
  //   HOME ~/.gitconfig 两条向量，使用户级 core.excludesFile/core.quotePath/diff.renames 等
  //   不能改变快照指纹（实证修复前泄漏：敌意 excludesFile 下两 env 指纹不等）。
  //   声明残余：仓库级 .git/config 属被检仓库自身状态，不隔离；隔离后 safe.directory 依赖
  //   用户级配置时 git 对非本人仓库 fail-loud（可解释失败，不静默漂移指纹）；隔离路径被外部
  //   创建则回落修复前形态（SEMANTIC_GAP 残余，常驻测试每轮复验 git 缺失容忍面）。
  for (const k of Object.keys(env)) {
    if (k === 'GIT_CONFIG' || k === 'GIT_CONFIG_SYSTEM' || k === 'GIT_CONFIG_PARAMETERS' || k === 'GIT_CONFIG_COUNT' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) delete env[k];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(os.tmpdir(), 'kilo-execution-trace-isolated-global-' + process.pid + '.cfg');
  if (extraEnv) Object.assign(env, extraEnv);
  try {
    return execFileSync('git', ['-C', root, '--no-optional-locks', '-c', 'core.fsmonitor=', '-c', 'core.excludesFile=', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, env });
  } catch (error) {
    const detail = String(error && error.stderr || error && error.message || error);
    throw new Error('execution-trace-git-unavailable: ' + detail, { cause: error });
  }
}
function collectSnapshot(root) {
  let indexDir = null;
  try {
    // 采集前把索引复制为临时文件并以 GIT_INDEX_FILE 指向副本执行索引相关命令，
    //   使 diff 与 diff --cached 基于同一份固定索引；复制/读取失败 fail-closed 拒发快照。
    let indexEnv;
    try {
      const indexPathRaw = gitText(root, ['rev-parse', '--git-path', 'index']).trim();
      if (!indexPathRaw) throw new Error('无法定位索引文件');
      const indexPath = path.isAbsolute(indexPathRaw) ? indexPathRaw : path.resolve(root, indexPathRaw);
      indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-trace-index-'));
      const copyPath = path.join(indexDir, 'index');
      fs.copyFileSync(indexPath, copyPath);
      fs.accessSync(copyPath, fs.constants.R_OK);
      indexEnv = { GIT_INDEX_FILE: copyPath };
    } catch (error) {
      throw new Error('execution-trace-snapshot-drift: 索引复制失败，拒绝混合状态快照: ' + String(error && error.message || error), { cause: error });
    }
    const head = gitText(root, ['rev-parse', 'HEAD']).trim();
    const status = gitText(root, ['status', '--short', '-uall'], indexEnv);
    const diff = gitText(root, ['diff', '--no-ext-diff', '--no-textconv'], indexEnv);
    const cached = gitText(root, ['diff', '--cached', '--no-ext-diff', '--no-textconv'], indexEnv);
    const raw = gitText(root, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'], indexEnv);
    const untracked = [];
    for (const rel of raw.split('\0').filter(Boolean).sort()) {
      const posix = rel.split(path.sep).join('/');
      if (posix === '.kilo' || posix.startsWith('.kilo/')) continue;
      const abs = path.resolve(root, rel);
      const inside = abs === root || abs.startsWith(root + path.sep);
      if (!inside) continue;
      // 未跟踪快照 lstat 不跟随——符号链接只记「路径→目标」形态（哈希恒 'link' 哨兵，
      // 目标内容/悬空与否都不进入指纹）；普通文件仍哈希内容；lstat 非 ENOENT 错误维持既有 throw 语义。
      let st;
      try { st = fs.lstatSync(abs); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      if (st.isSymbolicLink()) {
        let linkTarget = '<unreadable>';
        try { linkTarget = fs.readlinkSync(abs); } catch { /* 悬空/竞态：目标字面不可读仍以哨兵记录 */ }
        untracked.push([posix + '->' + linkTarget, 'link']);
        continue;
      }
      if (!st.isFile()) continue;
      untracked.push([posix, createHash('sha256').update(fs.readFileSync(abs)).digest('hex')]);
    }
    // 1313：索引标记只读枚举——assume-unchanged/skip-worktree 标记文件的盘上改动对 status/diff
    //   不可见，快照指纹不完整不可信 → fail-closed 拒发快照（不尝试逐文件核对，保守且确定）。
    //   枚举结果不进指纹（仅准入判定），合法全 H 标记仓的指纹值零变化。
    const flagsRaw = gitText(root, ['ls-files', '-v', '-z'], indexEnv);
    for (const rec of flagsRaw.split('\0').filter(Boolean)) {
      const sp = rec.indexOf(' ');
      const flag = sp === -1 ? '' : rec.slice(0, sp);
      if (flag && flag !== 'H') throw new Error('execution-trace-snapshot-index-flags: ' + flag + ' ' + rec.slice(sp + 1));
    }
    const worktree = createHash('sha256').update(stableStringify([head, status, diff, cached, untracked])).digest('hex');
    return { head, worktree };
  } finally {
    if (indexDir) { try { fs.rmSync(indexDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort 回收索引副本 */ } }
  }
}
// 一致快照：HEAD 双检＋全量快照双采集。HEAD 漂移，或两次采集间工作树/索引/未跟踪内容
//   漂移（HEAD 不变而指纹由从未同时存在的状态组成），均有界重试；超限 fail-closed
//   拒绝快照（标记不可用），避免 reconcile 接受基于混合状态生成的回执。
// verifyHead 与 collector 为测试注入缝：缺省用真实 rev-parse 双检与真实采集，行为不变。
export function currentGitContext(root = ROOT, verifyHead = null, collector = null) {
  const revHead = typeof verifyHead === 'function' ? verifyHead : () => gitText(root, ['rev-parse', 'HEAD']).trim();
  const collect = typeof collector === 'function' ? collector : () => collectSnapshot(root);
  for (let attempt = 0; ; attempt += 1) {
    const snap = collect();
    const headAfter = revHead(root);
    if (headAfter !== snap.head) {
      if (attempt >= 2) throw new Error('execution-trace-snapshot-drift: HEAD 在指纹采集期间漂移，拒绝混合状态快照');
      continue;
    }
    // 第二次全量采集双检——HEAD 稳定不蕴含工作树稳定；两快照 head 与 worktree
    //   指纹均一致才接受为「同一稳定状态」，否则重试，超限 fail-closed。
    const snap2 = collect();
    if (snap2.head === snap.head && snap2.worktree === snap.worktree) {
      // snap2 采集完成后、返回前再次核对 HEAD——snap2.head 在其 collectSnapshot 起始
      //   一次性读取，其后多次 git 调用期间 HEAD 仍可能漂移；最终读不一致则不返回，
      //   落入同一有界重试（attempt 上限后 throw）。
      if (revHead(root) === snap.head) return snap;
    }
    if (attempt >= 2) throw new Error('execution-trace-snapshot-drift: worktree 在指纹采集期间漂移（HEAD 不变），拒绝混合状态快照');
  }
}
export function currentContext(root = ROOT, hint = {}) {
  return { ...currentGitContext(root), phase: hint.phase, reviewMode: hint.reviewMode, riskTier: hint.riskTier, role: hint.role };
}
// 按 requiredOps 条目构造豁免集——req.ctxIgnore（"ctx.<k>" 形态，值域闭集由 schema 校验保证）
// 中的 contextKeys 成员不参与 last-wins 严格比对（执行期快照类回执的合法豁免面）；未登记即零变化。
function makeContextMatcher(schema, req) {
  const keys = schema.executionTrace.lastWinsKey.map((key) => (key.startsWith('ctx.') ? key.slice(4) : key));
  const ctxKeys = schema.executionTrace.contextKeys;
  const ignore = new Set((req && Array.isArray(req.ctxIgnore) ? req.ctxIgnore : []).map((k) => (k.startsWith('ctx.') ? k.slice(4) : k)));
  return (ctx, expected) => keys.every((key) => (ignore.has(key) && ctxKeys.includes(key)) || expected[key] === 'ANY' || ctx[key] === expected[key]);
}
function subset(expected, observed) {
  return Object.keys(expected || {}).every((key) => key in (observed || {}) && stableStringify(expected[key]) === stableStringify(observed[key]));
}
export function requirementsFor(schema, artifacts) {
  const required = new Set();
  for (const artifact of artifacts) {
    const { lines, set } = fencedLines(artifact.text);
    lines.forEach((line, index) => {
      if (set.has(index + 1)) return;
      const match = line.match(/^EXECUTION_TRACE_REQUIRED=([^/]+)\/(.+)$/);
      if (match) required.add(match[1] + '/' + match[2]);
    });
  }
  return schema.executionTrace.requiredOps.filter((item) => required.has(item.clause + '/' + item.op));
}
// requiredOps 是封闭集合（governance-schema 强校验恰 8 项）：声明了但未登记的 clause/op 对
//   不得静默丢弃（义务凭空消失），由本函数枚举差集，调用方记账判红。
export function unknownTraceTriggers(schema, artifacts) {
  const known = new Set(schema.executionTrace.requiredOps.map((item) => item.clause + '/' + item.op));
  const declared = new Set();
  for (const artifact of artifacts) {
    const { lines, set } = fencedLines(artifact.text);
    lines.forEach((line, index) => {
      if (set.has(index + 1)) return;
      const match = line.match(/^EXECUTION_TRACE_REQUIRED=([^/]+)\/(.+)$/);
      if (match) declared.add(match[1] + '/' + match[2]);
    });
  }
  return [...declared].filter((pair) => !known.has(pair));
}

// 计划身份派生（仅供 CLI 分组）：文件名剥离伴生后缀链与尾部轮次变体段得计划基名；
// 不可识别名回退全名（独立组，不并入任何计划组）。本函数不参与报告选择或链序判定
//（那两面各有身份判据），派生失败方向为「分组更碎」而非「误并」，fail-closed。
const DERIVE_SUFFIX_RE = /(?:\.lease|(?:-|\.)shadow-draft|(?:-|\.)shadow-plan|-pr-review|-test-evidence)$/;
const DERIVE_ROUND_RE = /(?:-[rp]\d[a-z]?)+$/;
// 轮次后缀单段剥离——每次仅剥一段，便于逐步命中已登记根计划基名（change-r1-r2 → change-r1）。
const DERIVE_ROUND_SEGMENT_RE = /(?:-[rp]\d[a-z]?)$/;
export function derivePlanId(relPath) {
  const file = String(relPath).split('/').pop() || '';
  let stem = file.replace(/\.md$/, '');
  let prev = null;
  while (prev !== stem) { prev = stem; stem = stem.replace(DERIVE_SUFFIX_RE, ''); }
  stem = stem.replace(DERIVE_ROUND_RE, '');
  return stem || null;
}
// plan-group-root-stem-gate：分组身份单源——根计划（plans 根直下、无伴生后缀的文件）取完整
//   基名为身份（本名恰以轮次段结尾的独立计划不再并入前缀计划组，实证修复前三者同键）；
//   伴生物先剥伴生后缀链再优先精确命中根计划基名集，回退剥轮次段归并前缀计划（真实轮次伴生
//   仍聚合）；孤儿回退 derivePlanId 旧派生或独立组。派生失败方向为「分组更碎」而非「误并」，fail-closed。
export function resolvePlanGroupKey(relPath, rootStems) {
  const norm = String(relPath).split(path.sep).join('/');
  const stem = (norm.split('/').pop() || '').replace(/\.md$/, '');
  // 含 `/` 的孤儿路径（无根计划伴生命中）以 `path:<norm>` 独立成组，
  //   不与纯基名同名计划误并；纯基名维持 derivePlanId 旧语义逐字不变。
  const hasDir = norm.includes('/');
  if (hasDir && !rootStems.has(stem)) {
    let s = stem;
    let prev = null;
    while (prev !== s) { prev = s; s = s.replace(DERIVE_SUFFIX_RE, ''); if (rootStems.has(s)) return s; }
    while (DERIVE_ROUND_SEGMENT_RE.test(s)) {
      s = s.replace(DERIVE_ROUND_SEGMENT_RE, '');
      if (rootStems.has(s)) return s;
    }
    return 'path:' + norm;
  }
  if (rootStems.has(stem)) return stem;
  // 伴生链逐级剥离：中间基名命中根计划集即归并（最长前缀优先）——
  //   以角色词为主题的根计划（如 20261012-pr-review）其 pr-review/ 伴生件
  //   （20261012-pr-review-pr-review.md）剥一层后恰命中该根计划，不得跳过。
  let s = stem;
  let prev = null;
  while (prev !== s) {
    prev = s; s = s.replace(DERIVE_SUFFIX_RE, '');
    if (rootStems.has(s)) return s;
  }
  while (DERIVE_ROUND_SEGMENT_RE.test(s)) {
    s = s.replace(DERIVE_ROUND_SEGMENT_RE, '');
    if (rootStems.has(s)) return s;
  }
  return derivePlanId(norm) || ('path:' + norm);
}

// 1289：plan-group-root-stem-gate 单源提取——剥不出伴生后缀链的基名集＝根计划身份登记面。
//   CLI 分组（本文件）与 attack-ledger 报告归属解析（chainRootStems）共用此判据；输入为
//   plans 根直下文件列表（调用方过滤），只消费文件名不读内容。
const ROOT_DATE_PREFIX_RE = /^\d{8}(?:-?\d{4,8})?-/;
const BARE_ROLE_TOPIC_RE = /^(?:pr-review|shadow-plan|shadow-draft|test-evidence)$/;

export function buildRootStemsFromFiles(files) {
  const rootStems = new Set();
  for (const file of files || []) {
    const base = path.basename(String(file));
    if (!base.endsWith('.md')) continue;
    const stem = base.slice(0, -3);
    if (stem.endsWith('.lease')) continue;
    const topic = stem.replace(ROOT_DATE_PREFIX_RE, '');
    if (BARE_ROLE_TOPIC_RE.test(topic)) {
      rootStems.add(stem);
      continue;
    }
    let s = topic;
    let prev = null;
    while (prev !== s) { prev = s; s = s.replace(DERIVE_SUFFIX_RE, ''); }
    if (s === topic) rootStems.add(stem);
  }
  return rootStems;
}
// git 版本回执运行期校验辅助——探测当前执行环境真实 git 版本，不采信回执自报 observed。
function parseGitVersion(raw) {
  const match = String(raw || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}
function compareGitVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}
function probeRuntimeGitVersion() {
  try {
    const out = execFileSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 });
    return parseGitVersion(out);
  } catch {
    return null;
  }
}
export function reconcile(artifacts, context, schema = loadGovernanceSchema(), requirements = null) {
  const violations = [];
  const entries = [];
  for (const artifact of artifacts) {
    const parsed = parseTraceLines(artifact.text, schema, artifact.root || ROOT);
    parsed.errors.forEach((error) => violations.push({ id: 'execution-trace-schema-valid', path: artifact.path, msg: '第 ' + error.line + ' 行 ' + error.msg }));
    parsed.entries.forEach((entry) => entries.push({ ...entry, path: artifact.path, planId: artifact.planId }));
  }
  for (const req of requirements || requirementsFor(schema, artifacts)) {
    const contextMatches = makeContextMatcher(schema, req);
    if (req.phase !== context.phase) continue;
    if (req.reviewMode !== 'ANY' && req.reviewMode !== context.reviewMode) continue;
    const planMatches = (entry) => req.planId === undefined || entry.planId === req.planId || req.allowCrossPlan === true;
    const candidates = entries.filter((entry) => entry.value.clause === req.clause && entry.value.op === req.op && contextMatches(entry.value.ctx, context) && planMatches(entry));
    const label = req.clause + '/' + req.op;
    if (candidates.length === 0) { violations.push({ id: 'execution-trace-missing', path: '', msg: '触发域缺当前上下文回执: ' + label }); continue; }
    // 跨文件候选无权威产物顺序——冲突候选 fail-closed 拒绝（不依赖目录枚举顺序）；
    //   同一文件内仍按物理行序裁决（`at` 仅是审计元数据，禁止自声明时间改变 last-wins）。
    const byPath = new Map();
    for (const candidate of candidates) {
      if (!byPath.has(candidate.path)) byPath.set(candidate.path, []);
      byPath.get(candidate.path).push(candidate);
    }
    let latest;
    if (byPath.size === 1) {
      const list = [...byPath.values()][0];
      latest = list[list.length - 1];
    } else {
      const perPathLatest = [...byPath.values()].map((list) => list[list.length - 1]);
      const outcomeKey = (entry) => stableStringify({ result: entry.value.result, assertion: entry.value.assertion, observed: entry.value.observed });
      if (new Set(perPathLatest.map(outcomeKey)).size > 1) {
        violations.push({ id: 'execution-trace-conflict', path: [...byPath.keys()].join(','), msg: label + ' 跨文件候选冲突，拒绝依赖目录枚举顺序裁决' });
        continue;
      }
      latest = perPathLatest[perPathLatest.length - 1];
    }
    if (latest.value.result !== 'E') { violations.push({ id: 'execution-trace-not-e', path: latest.path, msg: label + ' 最新 result=' + latest.value.result }); continue; }
    if (latest.value.assertion !== req.assertion) { violations.push({ id: 'execution-trace-assertion-mismatch', path: latest.path, msg: label + ' assertion=' + latest.value.assertion }); continue; }
    if (!subset(req.expected, latest.value.observed)) { violations.push({ id: 'execution-trace-expected-mismatch', path: latest.path, msg: label + ' observed 不满足 expected' }); continue; }
    if (req.clause === 'branch-surgery.git-version' && req.op === 'git-version') {
      const actual = probeRuntimeGitVersion();
      const mismatch = (reason) => violations.push({ id: 'execution-trace-expected-mismatch', path: latest.path, msg: label + ' 运行期 git 版本校验失败: ' + reason });
      if (!actual) { mismatch('git --version 探测失败或输出不可解析'); continue; }
      let failed = false;
      for (const [sourceName, source] of [['expected', req.expected], ['observed', latest.value.observed]]) {
        if (!source || typeof source !== 'object') continue;
        if (typeof source.minVersion === 'string' && source.minVersion.length > 0) {
          const min = parseGitVersion(source.minVersion);
          if (!min) { mismatch(sourceName + '.minVersion 非法: ' + source.minVersion); failed = true; }
          else if (compareGitVersions(actual, min) < 0) { mismatch('实际 git 版本 ' + actual.join('.') + ' 低于 ' + sourceName + '.minVersion=' + source.minVersion); failed = true; }
        }
        const claimedRaw = typeof source.version === 'string' ? source.version : (typeof source.gitVersion === 'string' ? source.gitVersion : null);
        if (claimedRaw !== null) {
          const claimed = parseGitVersion(claimedRaw);
          if (!claimed || compareGitVersions(actual, claimed) !== 0) { mismatch(sourceName + ' 自报版本 ' + claimedRaw + ' 与运行期探测 ' + actual.join('.') + ' 不一致'); failed = true; }
        }
      }
      if (failed) continue;
    }
  }
  return violations;
}
// context 可选参数——提供时 fixture 回执的 ctx 必须与当前执行上下文一致（fixture-rerun 属
// PR_REVIEW 期回执，schema 未对其登记 ctxIgnore，head/worktree 仍严格比对）；缺省维持纯形态校验
// （向后兼容既有直调面）。ctx 失配的 E 级回执按「缺合法 E 级 readonly 回执」同语义判红（fail-closed）。
export function checkExecutionTraceGate(reportText, violations, schema = loadGovernanceSchema(), context = null, root = ROOT) {
  if (!reportText) return;
  const parsed = parseTraceLines(reportText, schema, root);
  parsed.errors.forEach((error) => violations.push({ msg: 'EXECUTION_TRACE 第 ' + error.line + ' 行非法: ' + error.msg }));
  const { lines, set } = fencedLines(reportText);
  const outside = lines.filter((line, index) => !set.has(index + 1));
  const blocked = outside.some((line) => /^FIXTURE_RERUN=BLOCKED_READONLY[ \t]*$/.test(line));
  const go = outside.some((line) => /^VERDICT:[ \t]*GO[ \t]*$/.test(line));
  const fixture = parsed.entries.filter((entry) => entry.value.clause === 'pr-reviewer.fixture-rerun' && entry.value.op === 'fixture-rerun').pop();
  const fixtureCtxOk = !!fixture && (!context || makeContextMatcher(schema, null)(fixture.value.ctx, context));
  if (blocked && (!fixture || !fixtureCtxOk || fixture.value.result !== 'E' || fixture.value.assertion !== 'UNVERIFIED' || fixture.value.observed.blockedBy !== 'readonly')) violations.push({ msg: 'FIXTURE_RERUN=BLOCKED_READONLY 缺合法 E 级 readonly 回执' + (fixture && !fixtureCtxOk ? '（execution-trace-fixture-ctx-mismatch：回执 ctx 与当前执行上下文不一致，按无合法回执处理）' : '') });
  if (blocked && fixture && !String(fixture.value.observed.productionPath || '').includes(':')) violations.push({ msg: 'FIXTURE_RERUN=BLOCKED_READONLY 回执缺 productionPath:line' });
  if (go && fixture && ['U', 'BLOCKED', 'F'].includes(fixture.value.result)) violations.push({ msg: 'fixture-rerun 最新回执非 E，严禁 VERDICT: GO' });
}
// 拒放判据单源——报告在场 BLOCKED_READONLY 声明或 fixture 回执时，必须有 EXECUTION_TRACE_REQUIRED
// 触发进入 reconcile 对账；requirements 为空却携上述声明即拒放（调用方 attack-ledger 记账）。
export function hasFixtureTrigger(reportText, schema = loadGovernanceSchema(), root = ROOT) {
  if (!reportText) return false;
  const { lines, set } = fencedLines(reportText);
  const outside = lines.filter((line, index) => !set.has(index + 1));
  if (outside.some((line) => /^FIXTURE_RERUN=BLOCKED_READONLY[ \t]*$/.test(line))) return true;
  return parseTraceLines(reportText, schema, root).entries.some((entry) => entry.value.clause === 'pr-reviewer.fixture-rerun' && entry.value.op === 'fixture-rerun');
}
function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  // 目录枚举按名排序，使 artifacts 构造顺序确定（不依赖文件系统 readdir 返回顺序）。
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(target, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(target);
  }
}
function arg(name) {
  const hit = process.argv.slice(2).find((value) => value.startsWith(name + '='));
  return hit ? hit.slice(name.length + 1) : null;
}
// 1310：isMain 归一——经符号链接调用时 argv[1] 保留链接路径而 import.meta.url 已解析为真实路径，
//   裸 URL 比对不匹配 → CLI 静默退出。两侧都经 realpathSync 规范化后比对（解析失败回退 path.resolve）。
const isMainPath = (p) => { try { return fs.realpathSync(String(p)); } catch { return path.resolve(String(p)); } };
const isMain = process.argv[1] && isMainPath(process.argv[1]) === isMainPath(fileURLToPath(import.meta.url));
if (isMain) {
  if (process.argv.includes('--snapshot')) { console.log(stableStringify(currentGitContext())); process.exit(0); }
  if (process.argv.includes('--check')) {
    const files = [];
    const plansDir = arg('--plans-dir') || path.join(ROOT, '.kilo', 'plans');
    let plansReal = '';
    if (fs.existsSync(plansDir)) {
      const rootReal = fs.realpathSync(ROOT);
      plansReal = fs.realpathSync(plansDir);
      if (plansReal !== rootReal && !plansReal.startsWith(rootReal + path.sep)) {
        console.log('FAIL execution-trace-plans-dir-outside-root ' + plansReal);
        process.exit(1);
      }
      walk(plansReal, files);
    }
    if (process.argv.includes('--require') && files.length === 0) { console.log('EXECUTION-TRACE CHECK FAILURES=1'); process.exit(1); }
    const schema = loadGovernanceSchema();
    // plan-group-root-stem-gate：根计划基名集（plans 根直下、剥不出伴生后缀的文件）为分组
    //   身份登记面；根计划取完整基名，伴生物优先精确命中根基名、回退剥轮次段归并。
    //   1289：单源化进 buildRootStemsFromFiles（与 attack-ledger 报告归属解析共用判据，
    //   行为逐字等价）。
    const rootStems = plansReal
      ? buildRootStemsFromFiles(files.filter((f) => !path.relative(plansReal, f).split(path.sep).join('/').includes('/')))
      : new Set();
    const artifacts = files.map((file) => {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const relToPlans = plansReal ? path.relative(plansReal, file).split(path.sep).join('/') : rel;
      return { path: rel, text: fs.readFileSync(file, 'utf8'), planId: resolvePlanGroupKey(relToPlans, rootStems) };
    });
    const context = currentContext(ROOT, { phase: arg('--phase') || 'EXEC', reviewMode: arg('--review-mode') || 'N/A', riskTier: arg('--risk-tier') || 'GOVERNED', role: arg('--role') || 'main' });
    const failures = [];
    for (const pair of unknownTraceTriggers(schema, artifacts)) {
      failures.push({ id: 'execution-trace-unknown-trigger', path: '', msg: '声明的 EXECUTION_TRACE_REQUIRED=' + pair + ' 不在 requiredOps 封闭集合内（义务不得静默丢弃）' });
    }
    // 分组隔离对账：不同计划的声明与回执不得互相满足义务；派生不出身份的文件按
    //   全路径回退独立组（与 planMatches 身份语义同源）。reconcile 逐组携带本组义务。
    const groups = new Map();
    for (const artifact of artifacts) {
      const key = artifact.planId || ('path:' + artifact.path);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(artifact);
    }
    for (const groupArtifacts of groups.values()) {
      failures.push(...reconcile(groupArtifacts, context, schema));
    }
    failures.forEach((item) => console.log('FAIL ' + item.id + ' ' + item.path + ' :: ' + item.msg));
    console.log(failures.length === 0 ? 'EXECUTION-TRACE CHECK OK' : 'EXECUTION-TRACE CHECK FAILURES=' + failures.length);
    process.exit(failures.length === 0 ? 0 : 1);
  }
  console.log('usage: node checks/execution-trace.mjs --snapshot | --check --require --phase=EXEC --review-mode=cumulative --risk-tier=GOVERNED --role=main');
  process.exit(2);
}
