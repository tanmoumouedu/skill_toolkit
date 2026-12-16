// 行为黄金集（行为回归守卫）：静态 grep 全绿 ≠ 行为闸真咬——「文本在 ≠ 行为合」的
//   行为级反证。每题自带「完整对照物→绿」反例，两向（缺陷形态红／对照物绿）都断言。
// 全部在 mkdtempSync tmp 副本内操作（剔除 .git/.kilo/node_modules），真实工作区零污染；
// 样板沿 checks/sync-cleanup-workflow.test.mjs 的 node:test 惯例；本文件已全面异步化（runCmd 聚合双流）。
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXCLUDED_TOP = new Set(['.git', '.kilo', 'node_modules']);
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'EMLINK']);
function rmDirRetry(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
// 常规文件优先同卷硬链接；仅 EXDEV/EPERM/EACCES/EMLINK 降级 copyFileSync，其余错误原样抛出。
// 绝不使用 symlink/junction（build-agents 拒绝输出路径含符号链接；ledger-scan 把符号链接计入
// excluded 会致回执漂移；rmSync 存在跟随链接反向删源树风险）。
function linkOrCopyFile(src, dst) {
  try {
    fs.linkSync(src, dst);
  } catch (e) {
    if (e && LINK_FALLBACK_CODES.has(e.code)) {
      fs.copyFileSync(src, dst);
      return;
    }
    throw e;
  }
}
function copyTreeHardlink(srcDir, dstDir, isRoot) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (isRoot && EXCLUDED_TOP.has(ent.name)) continue;
    if (ent.isSymbolicLink()) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyTreeHardlink(s, d, false);
    else if (ent.isFile()) linkOrCopyFile(s, d);
  }
}
// 硬链接 overlay 副本：副本与真实工作区共享 inode，故任何原地写必须先 unlink 断链（CoW），
// 否则会把篡改写回真实仓库。全部夹具写盘一律走 writeCow/appendCow。
function unlinkForCow(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
}
function writeCow(filePath, content) {
  unlinkForCow(filePath);
  fs.writeFileSync(filePath, content, 'utf8');
}
function appendCow(filePath, suffix) {
  const before = fs.readFileSync(filePath, 'utf8');
  writeCow(filePath, before + suffix);
}
// 硬链接 overlay 副本：跳过 .git/.kilo/node_modules 与符号链接（沿用原 filter 语义）。
function makeTmpCopy() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-behavior-'));
  copyTreeHardlink(repoRoot, tmp, true);
  return tmp;
}

import { createFixtureGitEnv } from './fixture-git-env.mjs';
const truthGitEnv = createFixtureGitEnv();

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const runNode = (tmp, args, env = truthGitEnv) => runCmd(process.execPath, args, { cwd: tmp, env });

describe('golden-behavior', { concurrency: 3 }, () => {
// 共享只读基线：对未篡改副本跑一次 checks/run.mjs 确认 Exit 0，供 4 处同构「对照副本绿」复用。
let sharedPristineVerified = false;
before(async () => {
  const good = makeTmpCopy();
  try {
    const ok = await runNode(good, ['checks/run.mjs']);
    assert.strictEqual(ok.status, 0, 'pristine copy must be green, got: ' + ok.stdout);
    sharedPristineVerified = true;
  } finally {
    rmDirRetry(good);
  }
});
function assertSharedPristineGreen() {
  assert.strictEqual(sharedPristineVerified, true, 'shared pristine run.mjs baseline must have passed');
}

test('makeTmpCopy hardlink CoW keeps real workspace untouched', () => {
  const tmp = makeTmpCopy();
  try {
    const srcReadme = path.join(repoRoot, 'README.md');
    const dstReadme = path.join(tmp, 'README.md');
    const origBytes = fs.readFileSync(srcReadme, 'utf8');
    appendCow(dstReadme, '\n<!-- cow-probe -->');
    assert.strictEqual(fs.readFileSync(srcReadme, 'utf8'), origBytes, 'appendCow must never mutate real workspace file');
    writeCow(dstReadme, 'cow-overwritten\n');
    assert.strictEqual(fs.readFileSync(srcReadme, 'utf8'), origBytes, 'writeCow must never mutate real workspace file');
    assert.strictEqual(fs.readFileSync(dstReadme, 'utf8'), 'cow-overwritten\n');
  } finally {
    rmDirRetry(tmp);
  }
});

test('fixture-git-environment', () => {
  const config = truthGitEnv.GIT_CONFIG_GLOBAL;
  const dir = path.dirname(config);
  assert.notEqual(dir, os.tmpdir());
  // 新契约：全局配置写入规范 [core] 段，excludesFile 指向夹具目录内的空忽略文件
  //   （覆盖 XDG 默认忽略文件泄漏面），不再允许空配置。
  const text = fs.readFileSync(config, 'utf8');
  assert.ok(text.trim().length > 0, 'fixture global git config must be non-empty');
  assert.match(text, /^\[core\]\r?\n/, 'fixture global git config must contain [core] section');
  const m = /^\s*excludesFile\s*=\s*(.+)$/m.exec(text);
  assert.ok(m, 'fixture global git config must set core.excludesFile');
  // 配置值按 Git config 语法引用/转义；直接拿带引号文本当路径是假绿——必须经真实 git 解析后比较。
  const parsed = spawnSync('git', ['config', '--file', config, '--get', 'core.excludesFile'], { encoding: 'utf8', env: truthGitEnv });
  assert.strictEqual(parsed.status, 0, 'git must parse fixture global config: ' + parsed.stderr);
  const excludes = parsed.stdout.trimEnd();
  assert.ok(path.isAbsolute(excludes), 'excludesFile must resolve to an absolute path: ' + excludes);
  const rel = path.relative(dir, excludes);
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), 'excludesFile must point inside fixture dir: ' + excludes);
  assert.ok(fs.existsSync(excludes), 'excludesFile target must exist: ' + excludes);
  assert.equal(truthGitEnv.GIT_CONFIG_NOSYSTEM, '1');
});

test('fixture-git-env config serializes quoted/special-character paths (git roundtrip)', () => {
  // 序列化必须按 Git config 值语法转义；含 " \ 空格 # ; 的路径用真实 git config --get 往返验证。
  // 令 temp 根含特殊字符（Windows 文件名禁 "，故用空格/#/;），createFixtureGitEnv 在该目录下
  // 生成路径必须经 Git 语法正确序列化；旧裸文本在 #/; 处会被 Git 截断为注释/新键。
  const specialParent = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-#special; '));
  try {
    const originalTmp = os.tmpdir;
    os.tmpdir = () => specialParent;
    let env;
    try { env = createFixtureGitEnv({ PATH: process.env.PATH }); }
    finally { os.tmpdir = originalTmp; }
    const config = env.GIT_CONFIG_GLOBAL;
    const parsed = spawnSync('git', ['config', '--file', config, '--get', 'core.excludesFile'], { encoding: 'utf8', env });
    assert.strictEqual(parsed.status, 0, 'git must parse fixture config with special-character tmp path: ' + parsed.stderr);
    const dir = path.dirname(config);
    const expected = path.join(dir, 'git-ignore').split(path.sep).join('/');
    assert.ok(fs.existsSync(path.join(dir, 'git-ignore')), 'fixture ignore file must exist');
    assert.strictEqual(parsed.stdout.trimEnd().replace(/\\/g, '/'), expected,
      'git roundtrip must preserve special-character path');
  } finally { rmDirRetry(specialParent); }
});

// BRANCH_PARITY_PRODUCTS_ROOT 显式空串＝配置无效，非零退出且 FAIL 行在场；
//   未设置维持 SKIP 退出 0（既有三态用例态1 覆盖）。纯子进程子进程形态，零 workspace 污染。
test('run.mjs branch-parity 空串 env 判 invalid 非零退出（BC-1）', async () => {
  const tmp = makeTmpCopy();
  try {
    const emptyEnv = { ...truthGitEnv, BRANCH_PARITY_PRODUCTS_ROOT: '' };
    const empty = await runCmd(process.execPath, [path.join(tmp, 'checks', 'run.mjs')], { cwd: tmp, env: emptyEnv });
    assert.notStrictEqual(empty.status, 0, 'explicit empty config must fail loud, got: ' + String(empty.stdout).slice(-400));
    assert.ok(String(empty.stdout).includes('FAIL branch-parity-config-invalid'), 'empty config must produce dedicated FAIL line, got: ' + String(empty.stdout).slice(-400));
    assert.ok(!String(empty.stdout).includes('OK   branch-parity-deliverable-drift'), 'empty config must not emit OK false-green line, got: ' + String(empty.stdout).slice(-400));
    assert.ok(String(empty.stdout).includes('SKIP branch-parity-deliverable-drift (BRANCH_PARITY_PRODUCTS_ROOT 配置无效'), 'invalid state must emit explicit SKIP with 配置无效 reason (闸未运行), got: ' + String(empty.stdout).slice(-400));
  } finally {
    rmDirRetry(tmp);
  }
});

// 契约：默认测试 env 单源剔除宿主 branch-parity 控制键与全部 GIT_*。
test('fixture-git-env strips host branch-parity control key and GIT_* keys', () => {
  const env = createFixtureGitEnv({ BRANCH_PARITY_PRODUCTS_ROOT: 'leak-probe', GIT_DIR: '/somewhere', PATH: 'p' });
  assert.ok(!('BRANCH_PARITY_PRODUCTS_ROOT' in env), 'branch-parity control key must not leak from host env into fixture env');
  assert.ok(!('GIT_DIR' in env), 'GIT_* keys must remain stripped');
  assert.equal(env.PATH, 'p', 'non-control keys must pass through');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1', 'injected isolation keys must remain');
});

// 反例共享断言：未篡改副本 run.mjs 必全绿（Exit 0）。用于同一副本「改前绿 / 改后红」对照。
async function assertPristineGreen(tmp) {
  const ok = await runNode(tmp, ['checks/run.mjs']);
  assert.strictEqual(ok.status, 0, 'pristine copy must be green, got: ' + ok.stdout);
}

// e2e：生成态产物缺失 ⇒ selftest 大声可读报错（标记+指引在场、无裸 ENOENT 形态），对照副本绿。
// 期望值由行为契约推导：缺件时守卫在首个生成态硬读前 exit(1)；修复前形态＝裸 ENOENT 崩（无标记）⇒ 本测红。
test('生成态产物缺失 → selftest 大声可读报错（非裸 ENOENT）', async () => {
  const bad = makeTmpCopy();
  try {
    fs.rmSync(path.join(bad, 'kilocode', 'AGENTS.md'));
    const red = await runNode(bad, ['checks/selftest.mjs']);
    const output = String(red.stdout || '') + String(red.stderr || '');
    assert.notStrictEqual(red.status, 0, 'missing product must fail the suite');
    assert.ok(output.includes('generated-products-missing'), 'guard marker must be present, got tail: ' + output.slice(-600));
    assert.ok(output.includes('build-agents.mjs'), 'build guidance must be present, got tail: ' + output.slice(-600));
    assert.ok(!/ENOENT|readFileUtf8/.test(output), 'must not degrade to raw ENOENT, got tail: ' + output.slice(-600));
  } finally { fs.rmSync(bad, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  const good = makeTmpCopy();
  try {
    const okRun = await runNode(good, ['checks/selftest.mjs']);
    assert.strictEqual(okRun.status, 0, 'pristine copy must pass selftest: ' + String(okRun.stdout || '').slice(-400));
  } finally { fs.rmSync(good, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('产物篡改 → generated-product-stale 判红（对照副本绿）', async () => {
  const bad = makeTmpCopy();
  appendCow(path.join(bad, 'kilocode', 'AGENTS.md'), 'x');
  const red = await runNode(bad, ['checks/run.mjs']);
  assert.notStrictEqual(red.status, 0);
  assert.ok(red.stdout.includes('FAIL generated-product-stale'),
    'stale gate must bite on tampered product, got: ' + red.stdout);
  assert.ok(red.stdout.includes('TOOLKIT-INVARIANTS FAILURES='));
  assertSharedPristineGreen();
  rmDirRetry(bad);
});

test('删 11 字短语（runtime pack）→ clause-git-write-confirm-execution 判红（对照副本绿）', async () => {
  const PHRASE = 'Git 写二次确认执行门';
  const bad = makeTmpCopy();
  const entry = path.join(bad, 'kilocode', 'agents', 'plan-writer-sp.md');
  const entryText = fs.readFileSync(entry, 'utf8');
  const packRel = /^RUNTIME_PACK=(\S+)$/m.exec(entryText)[1];
  const target = path.join(bad, ...packRel.split('/'));
  const rootReal = fs.realpathSync(bad);
  const targetReal = fs.realpathSync(target);
  assert.notStrictEqual(targetReal, rootReal, 'fixture target must not be the temporary-copy root itself');
  assert.ok(targetReal.startsWith(rootReal + path.sep), 'fixture target must stay strictly inside the temporary copy');
  const before = fs.readFileSync(targetReal, 'utf8');
  assert.ok(before.includes(PHRASE), 'fixture precondition: phrase present in linked runtime pack');
  writeCow(targetReal, before.replace(PHRASE, 'Git 写确认门'));
  const red = await runNode(bad, ['checks/run.mjs']);
  assert.notStrictEqual(red.status, 0);
  assert.ok(red.stdout.includes('FAIL clause-git-write-confirm-execution'),
    'cross-substring clause must bite on phrase removal, got: ' + red.stdout);
  assertSharedPristineGreen();
  rmDirRetry(bad);
});

// —— 人话化不破坏咬合 + 粘连端到端（期望值由行为契约推导，非抄现状）——

// 字节中性注入：按 UTF-8 字节数同长替换（CJK 每字 3 字节、ASCII 1 字节），避免臃肿双闸噪音。
function replaceByteNeutral(text, token) {
  assert.ok(text.includes(token), 'fixture precondition: token present — ' + token);
  const replacement = '替'.repeat(Buffer.byteLength(token, 'utf8') / Buffer.byteLength('替', 'utf8'))
    + 'x'.repeat(Buffer.byteLength(token, 'utf8') % Buffer.byteLength('替', 'utf8'));
  assert.strictEqual(Buffer.byteLength(replacement, 'utf8'), Buffer.byteLength(token, 'utf8'), 'byte-neutral replacement');
  return text.replace(token, replacement);
}

test('删 CLAUSES token → build fail-closed 拒产（run 报 spec-error、不写盘）', async () => {
  const bad = makeTmpCopy();
  const manifest = path.join(bad, 'spec', 'platform', 'kilocode', 'manifest.json');
  const before = fs.readFileSync(manifest, 'utf8');
  const after = replaceByteNeutral(before, '未跟踪新文件铁律');
  writeCow(manifest, after);
  const build = await runNode(bad, ['checks/build-agents.mjs']);
  assert.strictEqual(build.status, 1, 'build must fail-closed on swallowed CLAUSES token, got: ' + build.stdout);
  assert.ok(build.stdout.includes('build-no-anchor-swallow') && build.stdout.includes('[untracked-iron-law]'),
    'build must name the swallowed clause, got: ' + build.stdout);
  const run = await runNode(bad, ['checks/run.mjs']);
  assert.notStrictEqual(run.status, 0);
  assert.ok(run.stdout.includes('FAIL generated-product-spec-error'),
    'run must report spec-error when build refuses to produce, got: ' + run.stdout);
  assert.ok(!run.stdout.includes('FAIL clause-untracked-iron-law'),
    'products were not written, so stale clause must not be blamed on products, got: ' + run.stdout);
  assertSharedPristineGreen();
  rmDirRetry(bad);
});

test('删 DERIVED token → build 放行 → run 派生载体闸 clause 判红', async () => {
  for (const token of ['派发去重租约', '写后立即回读核验首行', '严禁复用固定字面量', '全局 guard 与目标租约取得受同一 guard 锁保护']) {
    const tmp = makeTmpCopy();
    const manifest = path.join(tmp, 'spec', 'platform', 'kilocode', 'manifest.json');
    const before = fs.readFileSync(manifest, 'utf8');
    assert.ok(before.includes(token), 'fixture precondition: token present in source manifest: ' + token);
    const after = replaceByteNeutral(before, token);
    writeCow(manifest, after);
    const build = await runNode(tmp, ['checks/build-agents.mjs']);
    assert.strictEqual(build.status, 0, 'DERIVED tokens are outside build swallow domain, got: ' + build.stdout);
    assert.ok(build.stdout.includes('WROTE kilocode/agents/plan-writer-sp.md') && build.stdout.includes('BUILD OK'),
      'build must regenerate products, got: ' + build.stdout);
    const run = await runNode(tmp, ['checks/run.mjs']);
    assert.notStrictEqual(run.status, 0);
    const expectedClause = {
      '派发去重租约': 'clause-dispatch-lease',
      '写后立即回读核验首行': 'clause-lease-exclusive-readback',
      '严禁复用固定字面量': 'clause-lease-identity-entropy',
      '全局 guard 与目标租约取得受同一 guard 锁保护': 'clause-lease-dispatch-guard',
    }[token];
    assert.ok(run.stdout.includes(`FAIL ${expectedClause} kilocode/agents/plan-writer-sp.md`),
      'run derived-carrier gate must catch the DERIVED clause loss for ' + token + ', got: ' + run.stdout);
    assert.ok(!run.stdout.includes('FAIL generated-product-stale'),
      'spec and products are in sync after regeneration, got: ' + run.stdout);
    rmDirRetry(tmp);
  }
  assertSharedPristineGreen();
});

test('人话化重写 token 周边 → 咬合不破；删 token 本身 → build 拒产', async () => {
  const good = makeTmpCopy();
  const block = path.join(good, 'spec', 'blocks', 'agents-md-execution-iron-laws.md');
  const before = fs.readFileSync(block, 'utf8');
  const TOKEN = 'Git 写二次确认执行门';
  assert.ok(before.includes(TOKEN), 'fixture precondition: phrase present in source block');
  // 只改 token 周边：把 **token**（EXECUTING...）的粗体包裹改为「」，token 本体不动。
  const final = before.replace('**' + TOKEN + '（', '「' + TOKEN + '（').replace('**: `git', '」: `git');
  assert.ok(final.includes(TOKEN), 'token must survive prose rewrite');
  writeCow(block, final);
  // good/bad 两副本的 build 相互独立，并发执行；run 仍串行（依赖各自 build 产物）。
  const bad = makeTmpCopy();
  const badBlock = path.join(bad, 'spec', 'blocks', 'agents-md-execution-iron-laws.md');
  const badBefore = fs.readFileSync(badBlock, 'utf8');
  const badAfter = replaceByteNeutral(badBefore, TOKEN);
  assert.ok(!badAfter.includes(TOKEN), 'token must be removed in red control');
  writeCow(badBlock, badAfter);
  const [build, badBuild] = await Promise.all([
    runNode(good, ['checks/build-agents.mjs']),
    runNode(bad, ['checks/build-agents.mjs']),
  ]);
  assert.strictEqual(build.status, 0, 'rewriting around token must still build, got: ' + build.stdout);
  const run = await runNode(good, ['checks/run.mjs']);
  assert.strictEqual(run.status, 0, 'rewriting around token must keep all invariants green, got: ' + run.stdout);
  assert.ok(run.stdout.includes('OK   clause-git-write-confirm-execution') && run.stdout.includes('TOOLKIT-INVARIANTS ALL OK'),
    'clause must remain green after prose rewrite, got: ' + run.stdout);

  // 红向对照：同处 token 本体删除（等量不同汉字替换）→ build fail-closed。
  assert.strictEqual(badBuild.status, 1, 'deleting token itself must fail-closed, got: ' + badBuild.stdout);
  assert.ok(badBuild.stdout.includes('build-no-anchor-swallow') && badBuild.stdout.includes('[git-write-confirm-execution]'),
    'build must name the deleted clause, got: ' + badBuild.stdout);
  rmDirRetry(good);
  rmDirRetry(bad);
});

test('源块注入粘连 → 重生成成功 → md-heading-blank-line 判红；修复 → 全绿', async () => {
  const tmp = makeTmpCopy();
  const block = path.join(tmp, 'spec', 'blocks', 'body-doctrine-writer-laws.md');
  const before = fs.readFileSync(block, 'utf8');
  const HEADING = '### 事务三问与设计律';
  // 行尾形态按实际磁盘探测（本仓 .gitattributes 强制 LF，但编辑后可短暂 CRLF；夹具不能假设其一）。
  const nl = before.includes('\r\n') ? '\r\n' : '\n';
  const headingBlock = HEADING + nl + nl;
  assert.ok(before.includes(headingBlock), 'fixture precondition: heading blank line present');
  // 红向：删标题后空行（源块级粘连）。
  const glued = before.replace(headingBlock, HEADING + nl);
  writeCow(block, glued);
  const build = await runNode(tmp, ['checks/build-agents.mjs']);
  assert.strictEqual(build.status, 0, 'adhesion is not a clause token, build must write products, got: ' + build.stdout);
  const red = await runNode(tmp, ['checks/run.mjs']);
  assert.notStrictEqual(red.status, 0);
  assert.ok(red.stdout.includes('FAIL md-heading-blank-line'),
    'new gate must catch glued heading after assembly, got: ' + red.stdout);
  // 绿向：恢复标题后空行 → 重生成 → 全绿。
  writeCow(block, before);
  const rebuild = await runNode(tmp, ['checks/build-agents.mjs']);
  assert.strictEqual(rebuild.status, 0, 'rebuild after fix must succeed, got: ' + rebuild.stdout);
  const green = await runNode(tmp, ['checks/run.mjs']);
  assert.strictEqual(green.status, 0, 'fix must restore all invariants, got: ' + green.stdout);
  assert.ok(green.stdout.includes('OK   md-heading-blank-line'),
    'heading gate must appear green in restored products, got: ' + green.stdout);
  rmDirRetry(tmp);
});

test('run.mjs branch-parity three-state: unset SKIP / invalid config FAIL / valid runs', async () => {
  const tmp = makeTmpCopy();
  try {
    // 态1：未设置 → SKIP 行明示，六个 branch-parity id 不得出 OK 假绿行，整体仍全绿（unset 契约）。
    const unset = await runNode(tmp, ['checks/run.mjs']);
    assert.strictEqual(unset.status, 0, 'pristine copy must be green, got: ' + String(unset.stdout).slice(-400));
    assert.ok(unset.stdout.includes('SKIP branch-parity-deliverable-drift'), 'unset must emit explicit SKIP line, got: ' + String(unset.stdout).slice(-400));
    assert.ok(!unset.stdout.includes('OK   branch-parity-deliverable-drift'), 'unset must not emit OK false-green line, got: ' + String(unset.stdout).slice(-400));
    // 态2：显式设置但路径不存在 → FAIL branch-parity-config-invalid 判红且非零退出（invalid 契约）。
    const badEnv = { ...truthGitEnv, BRANCH_PARITY_PRODUCTS_ROOT: path.join(tmp, 'no-such-products-root') };
    const bad = await runCmd(process.execPath, [path.join(tmp, 'checks', 'run.mjs')], { cwd: tmp, env: badEnv });
    assert.notStrictEqual(bad.status, 0, 'invalid products root must fail loud, got: ' + String(bad.stdout).slice(-400));
    assert.ok(String(bad.stdout).includes('FAIL branch-parity-config-invalid'), 'invalid config must produce dedicated FAIL line, got: ' + String(bad.stdout).slice(-400));
    assert.ok(!String(bad.stdout).includes('OK   branch-parity-deliverable-drift'), 'invalid config must not emit OK false-green line, got: ' + String(bad.stdout).slice(-400));
    // 态3：有效配置 → 闸实跑比较两棵树（自副本为 products 根：dev-only 路径在场判 main-excludes 红，
    //   证明比较发生）。断言完整 `FAIL <id>` 行而非裸 id 子串——SKIP 行文本
    //   `SKIP branch-parity-main-excludes-dev-only (…)` 同含该 id 子串，只断子串留假绿窗口；
    //   负断言：有效配置不得出 config-invalid FAIL 行；违规路径须归因到夹具的 checks 目录
    //   （FAIL 行格式 `FAIL ${id} ${path} :: ${msg}`，第三字段即 path）。
    const goodEnv = { ...truthGitEnv, BRANCH_PARITY_PRODUCTS_ROOT: tmp };
    const good = await runCmd(process.execPath, [path.join(tmp, 'checks', 'run.mjs')], { cwd: tmp, env: goodEnv });
    assert.notStrictEqual(good.status, 0);
    assert.ok(String(good.stdout).includes('FAIL branch-parity-main-excludes-dev-only '),
      'valid config must emit a dedicated FAIL line, got: ' + String(good.stdout).slice(-400));
    assert.ok(!String(good.stdout).includes('FAIL branch-parity-config-invalid'),
      'valid config must not emit config-invalid FAIL line, got: ' + String(good.stdout).slice(-400));
    const mainExcludesLines = String(good.stdout).split(/\r?\n/).filter((l) => l.startsWith('FAIL branch-parity-main-excludes-dev-only '));
    assert.ok(mainExcludesLines.some((l) => l.split(' ')[2] === 'checks'),
      'main-excludes violation must attribute to fixture checks path, got: ' + JSON.stringify(mainExcludesLines));
  } finally {
    rmDirRetry(tmp);
  }
});

test('租约扫描 CLI 接线：副本租约源文件注入 TTL token → 真实 run.mjs 判红且归因该文件', async () => {
  const tmp = makeTmpCopy();
  try {
    // 正对照：同副本改前基线（本用例随后原地篡改同一副本，改前绿必须现取，不并入共享基线）。
    await assertPristineGreen(tmp);
    // 篡改对象＝run.mjs 注入租约扫描面的四个 mcp 源文件之一（checks/selftest.mjs 的既有
    //   用例只测向 runAll 注入的文件集，本用例钉住"真实 CLI 从磁盘发现并读入"的接线）：
    //   向 mcp/plan-governor.js 注入 LEASE_TTL_MS token（lease-occupancy-no-ttl 闸的登记 token）。
    const gov = path.join(tmp, 'mcp', 'plan-governor.js');
    const before = fs.readFileSync(gov, 'utf8');
    writeCow(gov, before + '\n// lease-scan-cli-wiring-probe LEASE_TTL_MS\n');
    const run = await runNode(tmp, ['checks/run.mjs']);
    assert.notStrictEqual(run.status, 0, 'tampered lease source file must fail the lease gate, got: ' + String(run.stdout).slice(-400));
    assert.ok(run.stdout.includes('FAIL lease-occupancy-no-ttl mcp/plan-governor.js'),
      'run must attribute the violation to the tampered lease source file, got: ' + String(run.stdout).slice(-400));
  } finally {
    rmDirRetry(tmp);
  }
});

});
