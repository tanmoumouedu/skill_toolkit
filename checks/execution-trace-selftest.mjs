import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ROOT, stableStringify, formatTraceLine, validateTrace, parseTraceLines,
  currentGitContext, currentContext, requirementsFor, unknownTraceTriggers, reconcile,
  checkExecutionTraceGate,
} from './execution-trace.mjs';
// 命名空间导入：新导出（derivePlanId）缺席时属性访问为 undefined，不致模块加载期 SyntaxError 崩掉整个 runner。
import * as executionTraceNs from './execution-trace.mjs';
import { loadGovernanceSchema, validateGovernanceSchema } from './governance-schema.mjs';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('OK   ' + name); }
  catch (error) { failures += 1; console.log('FAIL ' + name + ' :: ' + String(error && error.message || error)); }
}
import { createFixtureGitEnv } from './fixture-git-env.mjs';
const truthGitEnv = createFixtureGitEnv();
const schema = loadGovernanceSchema();
// ROOT 快照缓存：本 selftest 对 ROOT 的 currentContext 调用全为「填充型」——只取一个合法的
//   当前仓库 ctx（head/worktree 指纹）嵌入 trace，再喂 validateTrace/checkExecutionTraceGate/reconcile，
//   不验证「采集能否反映实时状态」本身（那类验证一律走 tmpRepo(dir) 小仓，见 :55/:343 等）。
//   测试全程对 ROOT 的写盘只落 .kilo（:388 等），而 collectSnapshot 明确跳过 .kilo（execution-trace.mjs:126），
//   故 ROOT 的 head/worktree 指纹在整轮内恒定——缓存与逐次实时采集逐字段等价，却把约 45 次真实脏仓库
//   全量快照（每次 ~900ms，含双采集一致快照）压到 1 次。带注入 collector/verifyHead 的 currentGitContext
//   与 :326 的 GIT_DIR 锚定验证（必须真实采集）不经此缓存，语义不变。
// 残留基线：在所有夹具 mkdtemp 之前记录历史残留数（上次崩溃可能遗留），末尾核对本次运行未新增残留。
const _residuePrefixes = ['execution-trace-selftest-', 'execution-trace-tpl-', 'trace-evidence-', 'execution-trace-root-', 'execution-trace-outside-', 'trace-link-out-', 'trace-foreign-plans-', 'trace-plans-link-', 'trace-foreign-git-', 'trace-gate-root-', 'trace-hostile-cfg-', 'trace-link-checks-', 'trace-xdg-cfg-', 'execution-trace-index-'];
const _residueBefore = fs.readdirSync(os.tmpdir()).filter((n) => _residuePrefixes.some((p) => n.startsWith(p))).length;
let _rootCtxCache = null;
function rootContextCached(hint = {}) {
  if (_rootCtxCache === null) _rootCtxCache = currentGitContext(ROOT);
  return { ..._rootCtxCache, phase: hint.phase, reviewMode: hint.reviewMode, riskTier: hint.riskTier, role: hint.role };
}
function validTrace(overrides = {}) {
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  return {
    v: 1, trace_id: 't-1', clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun',
    result: 'E', assertion: 'UNVERIFIED', channel: 'read-only-probe',
    ctx: { ...ctx },
    observed: { blockedBy: 'readonly' }, expected: { blockedBy: 'readonly' },
    at: '2026-11-25T00:00:00Z', ...overrides,
  };
}
// 模板仓：单进程内只建一次带初始提交的只读模板，后续每次取独立副本（各自独立 .git，
// 互不共享 index/refs/objects 写状态；严禁硬链接 .git/ 内部文件）。
let _tmpRepoTpl = null;
function getTmpRepoTemplate() {
  if (_tmpRepoTpl !== null) return _tmpRepoTpl;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-trace-tpl-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'base'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    _tmpRepoTpl = dir;
    return dir;
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort 回收半成品模板 */ }
    throw e;
  }
}
function tmpRepo() {
  const tpl = getTmpRepoTemplate();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-trace-selftest-'));
  // 内部复制步骤失败时先回收临时仓再原样重抛（栈保真，不吞错）。
  try {
    fs.cpSync(path.join(tpl, '.git'), path.join(dir, '.git'), { recursive: true });
    fs.copyFileSync(path.join(tpl, 'a.txt'), path.join(dir, 'a.txt'));
    return dir;
  } catch (e) {
    // 清理包防护——rmSync 失败（如 EBUSY）不得覆盖原始错误栈（栈保真）。
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort 回收 */ }
    throw e;
  }
}

// 1313：assume-unchanged/skip-worktree 标记文件的盘上改动对 status/diff 不可见——快照不可完整核对必须拒发。
check('trace-snapshot-assume-unchanged-refused', () => {
  const dir = tmpRepo();
  try {
    let clean = null;
    try { currentGitContext(dir); } catch (e) { clean = String((e && e.message) || e); }
    assert.equal(clean, null, 'clean repo must snapshot: ' + String(clean));
    execFileSync('git', ['update-index', '--assume-unchanged', 'a.txt'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    let flagged = null;
    try { currentGitContext(dir); } catch (e) { flagged = String((e && e.message) || e); }
    assert.match(flagged || '', /execution-trace-snapshot-index-flags/, 'assume-unchanged must refuse snapshot');
    execFileSync('git', ['update-index', '--no-assume-unchanged', 'a.txt'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    let restored = null;
    try { currentGitContext(dir); } catch (e) { restored = String((e && e.message) || e); }
    assert.equal(restored, null, 'cleared flag must restore snapshot: ' + String(restored));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

check('trace-schema-strict-top-keys', () => {
  assert.deepEqual(Object.keys(schema.executionTrace).sort(), ['assertionEnum', 'channelEnum', 'contextKeys', 'lastWinsKey', 'linePrefix', 'optionalKeys', 'phaseEnum', 'requiredKeys', 'requiredOps', 'resultEnum', 'reviewModeEnum', 'roleEnum', 'schemaVersion', 'version', 'worktreeHash']);
  assert.equal(schema.executionTrace.version, 1);
});
check('trace-evidence-planpath-uses-workspace-root', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-evidence-'));
  try {
    const present = path.join(base, 'present');
    const absent = path.join(base, 'absent');
    const rel = '.kilo/plans/note.md';
    fs.mkdirSync(path.join(present, '.kilo', 'plans'), { recursive: true });
    fs.mkdirSync(absent);
    fs.writeFileSync(path.join(present, rel), 'evidence\n', { flag: 'wx' });
    const trace = validTrace({ evidence: { planPath: rel } });
    assert.deepEqual(validateTrace(trace, schema, present), []);
    assert.ok(validateTrace(trace, schema, absent).some((error) => error.includes('evidence.planPath')));
    assert.equal(fs.readFileSync(path.join(present, rel), 'utf8'), 'evidence\n');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
check('trace-plan-identity-candidates-not-cross-plan', () => {
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const reqA = { clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: ctx.phase, reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' }, planId: 'planA' };
  const traceB = validTrace({ ctx, at: '2026-11-25T00:00:00Z', planId: 'planB' });
  const v = reconcile([{ path: 'b.md', text: formatTraceLine(traceB, schema), planId: 'planB' }], ctx, schema, [reqA]);
  assert.ok(v.some((x) => x.id === 'execution-trace-missing'), 'plan A requirement must not be satisfied by plan B receipt');
});
check('trace-canonical-line-parse', () => {
  const line = formatTraceLine(validTrace(), schema);
  const parsed = parseTraceLines('text\n' + line + '\n```\n' + line + '\n```', schema);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.entries[0].line, 2);
});
check('trace-fence-outside-not-trigger', () => {
  const line = formatTraceLine(validTrace(), schema);
  const parsed = parseTraceLines('```\nEXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n' + line + '\n```', schema);
  assert.equal(parsed.entries.length, 0);
  assert.equal(requirementsFor(schema, [{ path: 'x.md', text: '```\nEXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n```' }]).length, 0);
});
check('trace-risk-role-not-grouping', () => {
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const req = { clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: ctx.phase, reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' } };
  const a = validTrace({ clause: req.clause, op: req.op, ctx: { ...ctx, riskTier: 'ROUTINE', role: 'subagent' }, at: '2026-11-25T00:00:01Z', result: 'E', assertion: req.assertion, expected: req.expected, observed: req.expected });
  const b = validTrace({ clause: req.clause, op: req.op, ctx: { ...ctx, riskTier: 'GOVERNED', role: 'main' }, at: '2026-11-25T00:00:02Z', result: 'U' });
  const text = formatTraceLine(a, schema) + '\n' + formatTraceLine(b, schema);
  const parsed = parseTraceLines(text, schema);
  assert.equal(parsed.errors.length, 0);
  // riskTier/role 不参与分组：a、b 同入候选集，物理序最后的 b（result=U）胜出。
  const violations = reconcile([{ path: 'x.md', text }], ctx, schema, [req]);
  assert.ok(violations.some((v) => v.id === 'execution-trace-not-e'), '后写 b 必须胜出并产生 execution-trace-not-e');
});
check('trace-latest-u-overrides-old-e', () => {
  const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const e = validTrace({ ctx, at: '2099-01-01T00:00:00Z' });
  const u = validTrace({ ctx, result: 'U', at: '2000-01-01T00:00:00Z' });
  const violations = reconcile([{ path: 'x.md', text: formatTraceLine(e, schema) + '\n' + formatTraceLine(u, schema) }], ctx, schema, [{ clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: ctx.phase, reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' } }]);
  assert.ok(violations.some((v) => v.id === 'execution-trace-not-e'));
});
check('trace-context-anchor-current-head-worktree', () => {
  const dir = tmpRepo();
  try {
    const before = currentGitContext(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n', 'utf8');
    const after = currentGitContext(dir);
    assert.equal(after.head, before.head);
    assert.notEqual(after.worktree, before.worktree);
    assert.deepEqual(validateTrace(validTrace({ ctx: { ...currentContext(dir, { phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' }), head: after.head, worktree: after.worktree } }), schema), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
check('trace-missing-trigger-failclosed', () => {
  const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const violations = reconcile([{ path: 'x.md', text: 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun' }], ctx, schema);
  assert.ok(violations.some((v) => v.id === 'execution-trace-missing'));
});
check('trace-assertion-not-fabricated', () => {
  const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const trace = validTrace({ ctx, observed: { blockedBy: 'network' }, expected: { blockedBy: 'network' } });
  const violations = reconcile([{ path: 'x.md', text: formatTraceLine(trace, schema) }], ctx, schema, [{ clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: ctx.phase, reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' } }]);
  assert.ok(violations.some((v) => v.id === 'execution-trace-expected-mismatch'));
});
check('trace-blocked-readonly-go-forbidden', () => {
  const violations = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\nVERDICT: GO', violations, schema);
  assert.ok(violations.length > 0);
  const clean = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\n' + formatTraceLine(validTrace({ observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema), clean, schema);
  assert.equal(clean.length, 0);
});
check('trace-schema-changes-force-build', () => {
  const clone = JSON.parse(JSON.stringify(schema));
  clone.executionTrace.requiredOps = clone.executionTrace.requiredOps.slice(0, 7);
  assert.throws(() => validateGovernanceSchema(clone), /governance-schema-invalid/);
});
check('trace-report-format-anchored', () => {
  const violations = [];
  checkExecutionTraceGate('VERDICT: GO\nFIXTURE_RERUN=BLOCKED_READONLY', violations, schema);
  assert.ok(violations.length > 0);
});
check('trace-required-ops-eight', () => assert.equal(schema.executionTrace.requiredOps.length, 8));
check('trace-replay-checks-commit-set', () => {
  const req = schema.executionTrace.requiredOps.find((x) => x.op === 'rebase-m-count');
  assert.deepEqual(req.expected, { replayCommitSetVerified: true });
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const failuresFor = (observed) => {
    const entry = validTrace({ clause: req.clause, op: req.op, ctx, result: 'E', assertion: 'PASS', expected: req.expected, observed });
    return reconcile([{ path: 'trace.md', text: req.trigger + '\n' + formatTraceLine(entry, schema) }], ctx, schema, [req]);
  };
  assert.ok(failuresFor({ mEqualsOwnCommitCount: true }).some((v) => v.id === 'execution-trace-expected-mismatch'));
  assert.deepEqual(failuresFor({ replayCommitSetVerified: true }), []);
});
check('trace-branch-surgery-ops-enumerated', () => {
  const ops = schema.executionTrace.requiredOps.filter((op) => op.clause.startsWith('branch-surgery.')).map((op) => op.op).sort();
  assert.deepEqual(ops, ['git-version', 'merge-tree', 'merge-unique', 'rebase-m-count', 'z-ntfs-collision']);
});
check('trace-semantic-expected-mismatch', () => {
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const req = schema.executionTrace.requiredOps.find((op) => op.clause === 'branch-surgery.git-version');
  const trace = validTrace({ clause: req.clause, op: req.op, ctx, result: 'E', assertion: 'PASS', expected: req.expected, observed: { minVersion: '2.37', atLeast: false } });
  const violations = reconcile([{ path: 'x.md', text: 'EXECUTION_TRACE_REQUIRED=branch-surgery.git-version/git-version\n' + formatTraceLine(trace, schema) }], ctx, schema, [req]);
  assert.ok(violations.some((v) => v.id === 'execution-trace-expected-mismatch'));
});
check('trace-plan-path-must-exist', () => {
  const fixturePath = 'checks/fixtures/execution-trace-plan.md';
  const tracked = execFileSync('git', ['ls-files', fixturePath], { cwd: ROOT, encoding: 'utf8' }).trim();
  const visible = execFileSync('git', ['status', '--short', '--untracked-files=all', '--', fixturePath], { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.ok(tracked === fixturePath || visible.endsWith(fixturePath), 'fixture must be tracked or Git-visible for the human staging manifest');
  assert.equal(validateTrace(validTrace({ evidence: { planPath: 'checks/fixtures/execution-trace-plan.md' } }), schema).length, 0);
  assert.ok(validateTrace(validTrace({ evidence: { planPath: 'checks/fixtures/missing-execution-trace-plan.md' } }), schema).some((msg) => msg.includes('planPath')));
});
check('trace-plan-path-realpath-contained', () => {
  // root/outside 双 mkdtemp 原位于 try 之前，outside 抛出时 root 泄漏——与 8c/8e 同族。
  let root = null;
  let outside = null;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-trace-root-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-trace-outside-'));
    fs.writeFileSync(path.join(outside, 'plan.md'), '# outside\n', 'utf8');
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    const errors = validateTrace(validTrace({ evidence: { planPath: 'link/plan.md' } }), schema, root);
    assert.ok(errors.some((msg) => msg.includes('planPath')));
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (outside) fs.rmSync(outside, { recursive: true, force: true });
  }
});
check('trace-gate-last-physical-u-overrides-future-e', () => {
  const futureE = formatTraceLine(validTrace({ at: '2099-01-01T00:00:00Z', observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
  const laterU = formatTraceLine(validTrace({ result: 'U', at: '2000-01-01T00:00:00Z', observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
  const violations = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\nVERDICT: GO\n' + futureE + '\n' + laterU, violations, schema);
  assert.ok(violations.some((v) => v.msg.includes('最新回执非 E')));
});
check('trace-timeout-cannot-use-readonly-marker', () => {
  const line = formatTraceLine(validTrace({ result: 'U', assertion: 'UNVERIFIED', expected: { blockedBy: 'timeout' }, observed: { blockedBy: 'timeout' } }), schema);
  const violations = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\nVERDICT: GO\n' + line, violations, schema);
  assert.ok(violations.length > 0);
});
check('trace-fixture-production-path-required', () => {
  const line = formatTraceLine(validTrace({ observed: { blockedBy: 'readonly' } }), schema);
  const violations = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\nVERDICT: GO\n' + line, violations, schema);
  assert.ok(violations.some((v) => v.msg.includes('productionPath')));
});

// —— 红绿夹具 ——
check('trace-invalid-entry-not-reconciled', () => {
  const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const good = formatTraceLine(validTrace({ ctx }), schema);
  const bad = schema.executionTrace.linePrefix + stableStringify({ v: 1, trace_id: 'bad-1', clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', result: 'E', assertion: 'UNVERIFIED' });
  const reqs = [{ clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: 'PR_REVIEW', reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' } }];
  const violations = reconcile([{ path: 'x.md', text: good + '\n' + bad }], ctx, schema, reqs);
  // 契约：无效回执不入 reconcile 候选（错误仍照记），合法 E 回执必须满足义务——现实现 bad 入 entries 且在尾部被 latest 选中 → expected-mismatch → 红。
  assert.ok(violations.some((v) => v.id === 'execution-trace-schema-valid'), 'bad line must still be reported');
  assert.ok(!violations.some((v) => v.id === 'execution-trace-expected-mismatch' || v.id === 'execution-trace-missing' || v.id === 'execution-trace-not-e'), 'invalid entry must not hijack latest candidate');
});
check('trace-untracked-symlink-not-followed', () => {
  const dir = tmpRepo();
  let outside = null;
  try {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-link-out-'));
    const targetPath = path.join(outside, 'target.txt');
    fs.writeFileSync(targetPath, 'v1\n', 'utf8');
    let made = false;
    try { fs.symlinkSync(targetPath, path.join(dir, 'link.txt'), 'file'); made = true; } catch { /* 无权限环境 */ }
    if (!made) {
      // Windows 无文件符号链接权限时退 junction 同型判定（目录链接不被 ls-files 单文件枚举，跳过并记账）。
      console.log('SKIP trace-untracked-symlink-not-followed (file symlink unavailable)');
      return;
    }
    const before = currentGitContext(dir);
    fs.writeFileSync(targetPath, 'v2-changed-content\n', 'utf8');
    const after = currentGitContext(dir);
    assert.equal(after.worktree, before.worktree, '未跟踪链接的目标内容不得进入 worktree 指纹');
    fs.writeFileSync(path.join(dir, 'note.txt'), 'n1\n', 'utf8');
    const withNote = currentGitContext(dir);
    assert.notEqual(withNote.worktree, after.worktree, '普通未跟踪文件内容变化必须仍驱动指纹（对照护栏）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (outside) fs.rmSync(outside, { recursive: true, force: true });
  }
});
check('trace-fixture-ctx-mismatch-rejected', () => {
  const currentCtx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const stale = formatTraceLine(validTrace({ ctx: { ...currentCtx, head: '0'.repeat(40), worktree: '1'.repeat(64) }, observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
  const violations = [];
  checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\nVERDICT: NO-GO\n' + stale, violations, schema, currentCtx);
  assert.ok(violations.length > 0, 'ctx 失配的 fixture 回执在提供当前上下文时必须按缺合法 E 级 readonly 回执判红');
});
check('trace-git-version-exec-receipt-survives-head-drift', () => {
  const req = schema.executionTrace.requiredOps.find((op) => op.clause === 'branch-surgery.git-version' && op.op === 'git-version');
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const execCtx = { ...ctx, head: 'f'.repeat(40), worktree: 'a'.repeat(64) };
  const trace = validTrace({ clause: req.clause, op: req.op, ctx: execCtx, result: 'E', assertion: 'PASS', expected: req.expected, observed: req.expected });
  const violations = reconcile([{ path: 'x.md', text: 'EXECUTION_TRACE_REQUIRED=branch-surgery.git-version/git-version\n' + formatTraceLine(trace, schema) }], ctx, schema, [req]);
  // 契约：git-version 类回执为执行期快照，ctxIgnore 登记面（ctx.head/ctx.worktree）豁免后不得判 missing。
  assert.ok(!violations.some((v) => v.id === 'execution-trace-missing'), 'ctxIgnore 登记面豁免：HEAD 推进后 EXEC 期 git-version 回执必须仍命中');
});
check('trace-non-ignored-op-head-drift-still-missing', () => {
  const req = schema.executionTrace.requiredOps.find((op) => op.clause === 'branch-surgery.merge-unique' && op.op === 'merge-unique');
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const trace = validTrace({ clause: req.clause, op: req.op, ctx: { ...ctx, head: 'e'.repeat(40) }, result: 'E', assertion: 'PASS', expected: req.expected, observed: req.expected });
  const violations = reconcile([{ path: 'x.md', text: req.trigger + '\n' + formatTraceLine(trace, schema) }], ctx, schema, [req]);
  assert.ok(violations.some((v) => v.id === 'execution-trace-missing'), '仅 ctxIgnore 登记面豁免：非豁免 op 的 head 漂移必须仍判 missing（期望值注记：既有语义保持）');
});

check('trace-plans-dir-outside-root-rejected', () => {
  // foreign/linkRoot 双 mkdtemp 原位于 try 之前，linkRoot 抛出时 foreign 泄漏——与 8c/8e 同族。
  // 合并为单一外层 try/finally：mkdtemp 入 try、清理 null 守卫；symlink 失败仍走 SKIP 早退（finally 统一回收）。
  let foreign = null;
  let linkRoot = null;
  try {
    foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-foreign-plans-'));
    linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-plans-link-'));
    const linkPath = path.join(linkRoot, 'plans');
    try {
      fs.symlinkSync(foreign, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      console.log('SKIP trace-plans-dir-outside-root-rejected: 平台无符号链接/junction 创建权限');
      return;
    }
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)), '--check', '--plans-dir=' + linkPath], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').includes('execution-trace-plans-dir-outside-root'), 'plans 根越出 ROOT 必须产出专用失败码，实际输出：' + out.stdout);
  } finally {
    if (foreign) fs.rmSync(foreign, { recursive: true, force: true });
    if (linkRoot) fs.rmSync(linkRoot, { recursive: true, force: true });
  }
});
check('trace-git-text-anchors-passed-root', () => {
  const saved = process.env.GIT_DIR;
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-foreign-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: foreign, stdio: 'ignore', env: truthGitEnv });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'foreign'], { cwd: foreign, stdio: 'ignore', env: truthGitEnv });
    const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', env: truthGitEnv }).trim();
    process.env.GIT_DIR = path.join(foreign, '.git');
    const actual = currentGitContext(ROOT).head;
    assert.equal(actual, expected, 'inherited GIT_DIR must not redirect gitText away from passed root');
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    fs.rmSync(foreign, { recursive: true, force: true });
  }
});

check('trace-git-text-fsmonitor-not-executed', () => {
  const dir = tmpRepo();
  const sentinel = path.join(dir, 'fsmonitor-sentinel.txt');
  try {
    // core.fsmonitor 指向哨兵脚本：git status/diff 若执行该钩子即落哨兵文件。
    // 1310：写入后须设执行位（无 +x 的钩子被 git 静默跳过，负向断言即假阴性）；先跑一条
    //   未屏蔽 fsmonitor 的普通 git 命令作正向对照——哨兵必须真实生成（证明本环境钩子可执行），
    //   再删哨兵，验证 currentGitContext（-c core.fsmonitor= 屏蔽）不执行它。
    const hookPath = path.join(dir, 'fsmonitor-hook.sh');
    const hookScript = hookPath.split(path.sep).join('/');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho touched > "' + sentinel.split(path.sep).join('/') + '"\n', 'utf8');
    fs.chmodSync(hookPath, 0o755);
    execFileSync('git', ['config', 'core.fsmonitor', hookScript], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    execFileSync('git', ['status', '--porcelain'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    assert.equal(fs.existsSync(sentinel), true, '正向对照失败：普通 git 命令未执行 fsmonitor 钩子（哨兵未生成，负向断言将成假阴性）');
    fs.rmSync(sentinel, { force: true });
    const ctx = currentGitContext(dir);
    assert.ok(typeof ctx.head === 'string' && ctx.head.length === 40, 'currentGitContext must still return with fsmonitor configured');
    assert.equal(fs.existsSync(sentinel), false, 'fsmonitor hook must not be executed by read-only snapshot calls');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check('trace-snapshot-drift-failclosed', () => {
  const dir = tmpRepo();
  try {
    // 一致快照：采集后 HEAD 漂移 → 有界重试后 fail-closed。经注入 verifyHead 驱动漂移分支
    //（缺省行为不变：真实 rev-parse 双检）。
    let threw = '';
    try { currentGitContext(dir, () => 'f'.repeat(40)); } catch (e) { threw = String(e && e.message || e); }
    assert.match(threw, /execution-trace-snapshot-drift/, 'HEAD drift during collection must fail closed');
    const stable = currentGitContext(dir);
    assert.equal(stable.head.length, 40, 'stable repo must return normally');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check('trace-gate-root-passthrough-planpath', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-gate-root-'));
  try {
    fs.writeFileSync(path.join(root, 'plan.md'), '# p\n', 'utf8');
    const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
    const line = formatTraceLine(validTrace({ ctx, observed: { blockedBy: 'readonly', productionPath: 'probe:1' }, evidence: { planPath: 'plan.md' } }), schema);
    const violations = [];
    // planPath 相对注入 root 解析：以工具仓 ROOT 为根时该文件不存在（判红），以 root 为根时合法（零违规）。
    checkExecutionTraceGate('FIXTURE_RERUN=BLOCKED_READONLY\n' + line, violations, schema, null, root);
    assert.equal(violations.length, 0, 'evidence.planPath must resolve against injected root: ' + JSON.stringify(violations));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
check('trace-unknown-trigger-enumerated', () => {
  const unknown = unknownTraceTriggers(schema, [{ path: 'x.md', text: 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/git-vrsion' }]);
  assert.deepEqual(unknown, ['pr-reviewer.fixture-rerun/git-vrsion'], 'unregistered clause/op pair must be enumerated, not silently dropped');
  const known = schema.executionTrace.requiredOps.map((item) => 'EXECUTION_TRACE_REQUIRED=' + item.clause + '/' + item.op).join('\n');
  assert.deepEqual(unknownTraceTriggers(schema, [{ path: 'x.md', text: known }]), [], 'all 8 registered pairs must yield empty');
});

check('trace-cli-unknown-trigger-fails', () => {
  // 工作树收容：CLI 只扫本次运行的临时 plans 根（--plans-dir 位于 ROOT 下、过收容闸），
  // 不向真实 .kilo/plans/ 写固定名探针，亦不依赖真实树声明面（自封闭）。
  const tmpRoot = path.join(ROOT, '.kilo', '.cli-fixture-' + process.pid + '-' + Date.now());
  const tmpPlans = path.join(tmpRoot, 'plans');
  fs.mkdirSync(tmpPlans, { recursive: true });
  try {
    fs.writeFileSync(path.join(tmpPlans, '20261210-typo.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/git-vrsion\n', 'utf8');
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)), '--check', '--plans-dir=' + tmpPlans], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').includes('execution-trace-unknown-trigger'), '拼错的 clause/op 必须计入 CLI 失败，实际：' + out.stdout);
    assert.notEqual(out.status, 0);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});
check('trace-cli-plan-grouping-isolation', () => {
  const tmpRoot = path.join(ROOT, '.kilo', '.cli-fixture-' + process.pid + '-' + Date.now());
  const tmpPlans = path.join(tmpRoot, 'plans');
  fs.mkdirSync(tmpPlans, { recursive: true });
  try {
    const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
    const receipt = formatTraceLine(validTrace({ ctx, observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
    fs.writeFileSync(path.join(tmpPlans, '20261210-group-a.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n', 'utf8');
    fs.writeFileSync(path.join(tmpPlans, '20261210-group-b.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n' + receipt + '\n', 'utf8');
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)), '--check', '--phase=PR_REVIEW', '--plans-dir=' + tmpPlans], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').includes('execution-trace-missing'), 'A 计划义务不得被 B 计划回执满足，实际：' + out.stdout);
    assert.notEqual(out.status, 0);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});
check('trace-cli-invoked-via-symlink-dir', () => {
  // 1310：isMain 归一——经符号链接目录调用 --check 时 argv[1] 保留链接路径而 import.meta.url 已
  //   解析为真实路径；裸 URL 比对不匹配 → CLI 零输出静默退出（哨兵断言假阴性源）。经 checks 目录
  //   的 junction/symlink 调用，CLI 主支必须照常输出检查结论。
  const checksDir = path.dirname(fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)));
  const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-link-checks-'));
  const linkPath = path.join(linkRoot, 'checks');
  try {
    try {
      fs.symlinkSync(checksDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      console.log('SKIP trace-cli-invoked-via-symlink-dir: 平台无符号链接/junction 创建权限');
      return;
    }
    // plans 根收容于 ROOT 下（既有 CLI fixture 先例）：空 plans 目录 → 零义务零回执 → CHECK OK。
    const tmpRoot = path.join(ROOT, '.kilo', '.cli-fixture-' + process.pid + '-' + Date.now());
    const tmpPlans = path.join(tmpRoot, 'plans');
    fs.mkdirSync(tmpPlans, { recursive: true });
    try {
      const out = spawnSync(process.execPath, [path.join(linkPath, 'execution-trace.mjs'), '--check', '--plans-dir=' + tmpPlans], { encoding: 'utf8' });
      assert.ok(String(out.stdout || '').includes('EXECUTION-TRACE CHECK'), '经符号链接目录调用必须仍进入 CLI 主支，实际输出：' + String(out.stdout || '') + String(out.stderr || ''));
      assert.equal(out.status, 0);
    } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  } finally {
    // junction/linkRoot 回收带重试（并发批下 Windows 句柄延迟释放不得变成残留，污染尾部残留对账）。
    try { fs.rmSync(linkPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
    try { fs.rmSync(linkRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  }
});
check('derive-plan-id-companion-chain', () => {
  const fn = executionTraceNs.derivePlanId;
  assert.equal(typeof fn, 'function', 'derivePlanId must be exported');
  assert.equal(fn('.kilo/plans/20261210-demo.md'), '20261210-demo');
  assert.equal(fn('.kilo/plans/review/20261210-demo-r2-shadow-plan.md'), '20261210-demo');
  assert.equal(fn('.kilo/plans/pr-review/20261210-demo-shadow-plan.shadow-draft.lease.md'), '20261210-demo');
  assert.equal(fn('.kilo/plans/test-evidence/20261210-demo-test-evidence.md'), '20261210-demo');
  assert.equal(fn('weird/name-without-plan-shape.txt'), 'name-without-plan-shape.txt');
});

check('trace-git-text-user-config-isolated', () => {
  const dir = tmpRepo();
  let hostileDir = null;
  const savedKeys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].map((k) => [k, process.env[k]]);
  try {
    hostileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-hostile-cfg-'));
    // 敌意用户级配置（core.excludesFile 隐藏未跟踪文件）与 env 注入配置
    //（GIT_CONFIG_COUNT 三键——env 直注不经配置文件）均不得改变快照指纹。
    // 已实证当前代码泄漏（同仓两 env 指纹不等）——本用例即该坏行为的最小钉死。
    fs.writeFileSync(path.join(dir, 'u.txt'), 'untracked\n', 'utf8');
    const ignoreAll = path.join(hostileDir, 'ignore-all');
    fs.writeFileSync(ignoreAll, '*\n', 'utf8');
    const hostile = path.join(hostileDir, 'gitconfig');
    fs.writeFileSync(hostile, '[core]\n\texcludesFile = ' + ignoreAll.split(path.sep).join('/') + '\n', 'utf8');
    const clean = currentGitContext(dir);
    process.env.GIT_CONFIG_GLOBAL = hostile;
    const tainted = currentGitContext(dir);
    assert.equal(tainted.worktree, clean.worktree, 'user-level git config must not alter snapshot fingerprint');
    delete process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.excludesFile';
    process.env.GIT_CONFIG_VALUE_0 = ignoreAll;
    const injected = currentGitContext(dir);
    assert.equal(injected.worktree, clean.worktree, 'env-injected config must not alter snapshot fingerprint');
  } finally {
    for (const [k, v] of savedKeys) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
    if (hostileDir) fs.rmSync(hostileDir, { recursive: true, force: true });
  }
});

check('trace-snapshot-worktree-drift-failclosed', () => {
  const H = 'a'.repeat(40);
  let calls = 0;
  let threw = '';
  try {
    // 稳定双检：HEAD 稳定而两次采集间工作树漂移 → 有界重试后 fail-closed（worktree 归因）。
    // 当前实现忽略 collector 注入缝且无第二次采集——抛 HEAD 归因文案或正常返回，两类断言均红。
    currentGitContext(ROOT, () => H, () => { calls += 1; return { head: H, worktree: calls % 2 === 1 ? 'w1' : 'w2' }; });
  } catch (e) { threw = String(e && e.message || e); }
  assert.match(threw, /execution-trace-snapshot-drift/, 'worktree drift must fail closed');
  assert.match(threw, /worktree/, 'drift attribution must name worktree, not HEAD');
  const stable = currentGitContext(ROOT, () => H, () => ({ head: H, worktree: 'w' }));
  assert.equal(stable.worktree, 'w', 'two consistent collections must return normally');
});

check('trace-snapshot-final-head-recheck-failclosed', () => {
  // 第二次采集后、返回前 HEAD 漂移（残余 TOCTOU）必须触发有界重试并最终 fail-closed。
  // 状态化 verifyHead：第 1 次调用（snap 后 headAfter）返回 H，第 2 次（snap2 后最终复核）
  //   返回漂移值——当前实现（snap2 比对后直接 return）不会读第 2 次，故本用例先红。
  const H = 'a'.repeat(40);
  const DRIFTED = 'b'.repeat(40);
  let calls = 0;
  const verifyHead = () => {
    calls += 1;
    return calls === 1 ? H : DRIFTED;
  };
  let threw = '';
  try {
    currentGitContext(ROOT, verifyHead, () => ({ head: H, worktree: 'w' }));
  } catch (e) { threw = String(e && e.message || e); }
  assert.match(threw, /execution-trace-snapshot-drift/, 'HEAD drift after snap2 must fail closed');
  assert.ok(calls >= 2, 'final HEAD re-read must occur after the second collection: calls=' + calls);
});

check('derive-plan-group-root-stem-identity', () => {
  const fn = executionTraceNs.resolvePlanGroupKey;
  assert.equal(typeof fn, 'function', 'resolvePlanGroupKey must be exported');
  const stems = new Set(['20261210-auth', '20261210-auth-r2']);
  assert.equal(fn('20261210-auth-r2.md', stems), '20261210-auth-r2', 'independent root plan must keep full stem identity');
  assert.equal(fn('review/20261210-auth-r2-shadow-plan.md', stems), '20261210-auth-r2', 'companion must exact-match existing root stem');
  assert.equal(fn('review/20261210-auth-shadow-plan.md', stems), '20261210-auth');
  const stems2 = new Set(['20261210-auth']);
  assert.equal(fn('review/20261210-auth-r2-shadow-plan.md', stems2), '20261210-auth', 'round-suffixed companion aggregates into prefix plan when no same-name root exists');
  assert.ok(fn('review/orphan-shadow-plan.md', new Set()) !== null, 'orphan companion must not silently merge');
});

check('trace-cli-plan-group-root-stem-isolation', () => {
  const tmpRoot = path.join(ROOT, '.kilo', '.cli-fixture-' + process.pid + '-' + Date.now());
  const tmpPlans = path.join(tmpRoot, 'plans');
  fs.mkdirSync(tmpPlans, { recursive: true });
  try {
    const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
    const receipt = formatTraceLine(validTrace({ ctx, observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
    // 独立根计划 auth-r2 的义务不得被 auth 的回执满足（当前 derivePlanId 剥轮次后同组＝串组，探实）。
    fs.writeFileSync(path.join(tmpPlans, '20261210-auth.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n' + receipt + '\n', 'utf8');
    fs.writeFileSync(path.join(tmpPlans, '20261210-auth-r2.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n', 'utf8');
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)), '--check', '--phase=PR_REVIEW', '--plans-dir=' + tmpPlans], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').includes('execution-trace-missing'), 'independent root plan auth-r2 obligation must not be satisfied by auth receipt, actual: ' + out.stdout);
    assert.notEqual(out.status, 0);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

check('trace-cli-plan-group-companion-aggregates', () => {
  const tmpRoot = path.join(ROOT, '.kilo', '.cli-fixture-' + process.pid + '-' + Date.now());
  const tmpPlans = path.join(tmpRoot, 'plans');
  fs.mkdirSync(path.join(tmpPlans, 'review'), { recursive: true });
  try {
    const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
    const receipt = formatTraceLine(validTrace({ ctx, observed: { blockedBy: 'readonly', productionPath: 'probe:1' } }), schema);
    // 不变量：无同名根计划时，轮次段伴生物仍聚合进前缀计划（出生即绿的回归护栏）。
    fs.writeFileSync(path.join(tmpPlans, '20261210-demo.md'), 'EXECUTION_TRACE_REQUIRED=pr-reviewer.fixture-rerun/fixture-rerun\n', 'utf8');
    fs.writeFileSync(path.join(tmpPlans, 'review', '20261210-demo-r2-shadow-plan.md'), receipt + '\n', 'utf8');
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('./execution-trace.mjs', import.meta.url)), '--check', '--phase=PR_REVIEW', '--plans-dir=' + tmpPlans], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').includes('EXECUTION-TRACE CHECK OK'), 'true companion must aggregate into root plan and satisfy obligation, actual: ' + out.stdout);
    assert.equal(out.status, 0);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

check('trace-git-text-xdg-ignore-isolated', () => {
  const dir = tmpRepo();
  let xdg = null;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  try {
    fs.writeFileSync(path.join(dir, 'u.txt'), 'untracked\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'i1\n', 'utf8');
    const clean = currentGitContext(dir);
    // 仓库自身忽略规则必须保留：被 .gitignore 忽略的文件改动不进入指纹
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'i2\n', 'utf8');
    assert.equal(currentGitContext(dir).worktree, clean.worktree, 'repo .gitignore rules must still apply');
    xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-xdg-cfg-'));
    fs.mkdirSync(path.join(xdg, 'git'), { recursive: true });
    fs.writeFileSync(path.join(xdg, 'git', 'ignore'), '*\n', 'utf8');
    // 正向对照：未屏蔽 core.excludesFile 的普通 git 命令确实被宿主 XDG 忽略文件影响
    const rawStatus = execFileSync('git', ['status', '--short', '-uall'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(xdg, 'none.cfg'), XDG_CONFIG_HOME: xdg },
    });
    assert.equal(rawStatus.trim(), '', 'positive control: hostile XDG ignore must hide untracked files from plain git');
    process.env.XDG_CONFIG_HOME = xdg;
    const tainted = currentGitContext(dir);
    assert.equal(tainted.worktree, clean.worktree, 'host XDG ignore file must not alter snapshot fingerprint');
  } finally {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(dir, { recursive: true, force: true });
    if (xdg) fs.rmSync(xdg, { recursive: true, force: true });
  }
});

check('trace-snapshot-index-copy-failclosed', () => {
  const dir = tmpRepo();
  try {
    const clean = currentGitContext(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir, stdio: 'ignore', env: truthGitEnv });
    const staged = currentGitContext(dir);
    assert.notEqual(staged.worktree, clean.worktree, 'staged change must be captured through copied index');
    // 索引缺失：复制索引失败必须 fail-closed 拒发快照
    fs.rmSync(path.join(dir, '.git', 'index'), { force: true });
    let threw = '';
    try { currentGitContext(dir); } catch (e) { threw = String(e && e.message || e); }
    assert.match(threw, /execution-trace-snapshot-drift/, 'index copy failure must refuse snapshot as snapshot-drift');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

check('trace-reconcile-cross-file-conflict-failclosed', () => {
  const ctx = rootContextCached({ phase: 'PR_REVIEW', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const req = { clause: 'pr-reviewer.fixture-rerun', op: 'fixture-rerun', phase: ctx.phase, reviewMode: 'ANY', assertion: 'UNVERIFIED', expected: { blockedBy: 'readonly' } };
  const e = validTrace({ ctx, observed: { blockedBy: 'readonly', productionPath: 'probe:1' } });
  const u = validTrace({ ctx, result: 'U' });
  const conflicting = reconcile([
    { path: 'a.md', text: formatTraceLine(e, schema) },
    { path: 'b.md', text: formatTraceLine(u, schema) },
  ], ctx, schema, [req]);
  assert.ok(conflicting.some((v) => v.id === 'execution-trace-conflict'), 'cross-file conflicting candidates must fail closed');
  const agreeing = reconcile([
    { path: 'a.md', text: formatTraceLine(e, schema) },
    { path: 'b.md', text: formatTraceLine(e, schema) },
  ], ctx, schema, [req]);
  assert.deepEqual(agreeing, [], 'cross-file agreeing candidates must not be rejected');
});

check('derive-plan-group-round-single-segment', () => {
  const fn = executionTraceNs.resolvePlanGroupKey;
  const stems = new Set(['change-r1', 'change']);
  assert.equal(fn('review/change-r1-r2-shadow-plan.md', stems), 'change-r1', 'must strip one round segment at a time and hit change-r1 first');
  assert.equal(fn('change-r1-r2-shadow-plan.md', stems), 'change-r1', 'basename fallback must also strip one round segment at a time');
  assert.equal(fn('review/change-r1-r2-shadow-plan.md', new Set(['change'])), 'change', 'exhausted round stripping must still fall back to base plan');
});

check('trace-git-version-runtime-probe', () => {
  const ctx = rootContextCached({ phase: 'EXEC', reviewMode: 'N/A', riskTier: 'GOVERNED', role: 'main' });
  const req = schema.executionTrace.requiredOps.find((op) => op.clause === 'branch-surgery.git-version' && op.op === 'git-version');
  const run = (expected, observed) => {
    const trace = validTrace({ clause: req.clause, op: req.op, ctx, result: 'E', assertion: 'PASS', expected, observed });
    return reconcile([{ path: 'x.md', text: req.trigger + '\n' + formatTraceLine(trace, schema) }], ctx, schema, [req]);
  };
  const forged = run(req.expected, { ...req.expected, version: '1.0.0' });
  assert.ok(forged.some((v) => v.id === 'execution-trace-expected-mismatch'), 'observed self-reported version inconsistent with runtime git must mismatch');
  const tooLowExpected = { ...req.expected, minVersion: '99.0' };
  const tooLow = run(tooLowExpected, { ...tooLowExpected });
  assert.ok(tooLow.some((v) => v.id === 'execution-trace-expected-mismatch'), 'runtime git lower than minVersion must mismatch');
  const raw = execFileSync('git', ['--version'], { encoding: 'utf8' });
  const m = raw.match(/(\d+\.\d+(?:\.\d+)?)/);
  assert.ok(m, 'git --version must be parseable: ' + raw);
  const ok = run(req.expected, { ...req.expected, version: m[1] });
  assert.deepEqual(ok, [], 'receipt matching runtime git version must pass');
});

// 本 selftest 全部夹具临时目录零残留。
// 前缀集合＝本文件全部 mkdtempSync 前缀（逐一对账磁盘），覆盖 8a/8b/8c/8d/8e
// 既有修复面与补修的两处同族 pre-try 窄窗面（trace-plan-path-realpath-contained 与
// trace-plans-dir-outside-root-rejected 的 mkdtemp 路径）。
// 父进程此刻已真实跑过全部夹具（每个夹具的 finally 已执行 rmSync）——直接在内存对账
// 「本次运行新增残留数」即可，无需再 spawnSync 子进程把整个 selftest 重跑一遍（旧形态工作量翻倍）。
// 基线 _residueBefore 在所有夹具 mkdtemp 之前采样，故上次崩溃遗留不计入本轮。
// 模板仓在残留对账之前回收（其前缀 execution-trace-tpl- 已纳入 _residuePrefixes，
// 泄漏同样被本断言捕获，故必须先清理再对账）。
if (_tmpRepoTpl) {
  try { fs.rmSync(_tmpRepoTpl, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort 回收模板仓 */ }
  _tmpRepoTpl = null;
}
check('trace-selftest-leaves-no-tmprepo-residue', () => {
  const count = () => fs.readdirSync(os.tmpdir()).filter((n) => _residuePrefixes.some((p) => n.startsWith(p))).length;
  const after = count();
  assert.ok(after <= _residueBefore, 'tmpRepo residue must be reclaimed after run: before=' + _residueBefore + ' after=' + after);
});

check('derive-root-stems-preserves-role-word-topic', () => {
  const stems = executionTraceNs.buildRootStemsFromFiles([
    '20261012-pr-review.md',
    '20261012-test-evidence.md',
    '20261012-auth-pr-review.md',
    '20261012-auth.lease.md',
    '20261012-auth.md',
  ]);
  assert.ok(stems.has('20261012-pr-review'), 'bare role-word topic root plan must stay in rootStems: ' + JSON.stringify([...stems]));
  assert.ok(stems.has('20261012-test-evidence'), 'bare test-evidence topic root plan must stay in rootStems: ' + JSON.stringify([...stems]));
  assert.ok(stems.has('20261012-auth'));
  assert.ok(!stems.has('20261012-auth-pr-review'), 'true companion with non-empty topic prefix must stay excluded');
  assert.ok(!stems.has('20261012-auth.lease'), 'lease file must stay excluded');
  assert.equal(executionTraceNs.resolvePlanGroupKey('20261012-pr-review.md', stems), '20261012-pr-review');
  assert.equal(executionTraceNs.resolvePlanGroupKey('pr-review/20261012-pr-review-pr-review.md', stems), '20261012-pr-review');
});

// 声明载体回归：目录限定孤儿路径各自成组、纯基名旧语义逐字不变
//   （行为修复已在 attack-ledger-selftest 完成红→绿存证，本载体按计划 Files 表补齐）。
check('derive-plan-group-key-dir-orphans-distinct', () => {
  const empty = new Set();
  const a = executionTraceNs.resolvePlanGroupKey('x/foo.md', empty);
  const b = executionTraceNs.resolvePlanGroupKey('y/foo.md', empty);
  assert.notStrictEqual(a, b, 'directory-qualified orphans must not collide into one group');
  assert.strictEqual(a, 'path:x/foo.md');
  assert.strictEqual(executionTraceNs.resolvePlanGroupKey('foo.md', empty), executionTraceNs.derivePlanId('foo.md'), 'pure basename semantics unchanged');
});

console.log(failures === 0 ? 'EXECUTION-TRACE-SELFTEST ALL OK' : 'EXECUTION-TRACE-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
