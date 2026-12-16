import { test as check } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createStdioProbeClient } from './probe-stdio-client.mjs';
const require = createRequire(import.meta.url);
const { auditCommand } = require('../plan-governor.js');

check('operand-prefix-classification', () => {
  const classify = (label) => /浪号/.test(auditCommand(label).reason || '');
  assert.equal(classify('说明 ~注记'), true);
  assert.equal(classify('说明 注~记'), false);
  assert.equal(classify('说明 "~注记"'), false);
});

check('policy-confirmation-current-revision', () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  assert.ok(require('node:fs').existsSync(file), '缺少策略/作业状态模块');
  const { createRevisions } = require(file);
  let source = 'first';
  const store = createRevisions(() => source);
  const grant = { revision: store.capture(), expiresAt: 100 };
  assert.equal(store.inspect(grant, 99, 99), 'ok');
  assert.equal(store.inspect(grant, 100, 0), 'expired');
  assert.equal(store.inspect(grant, 90, 91), 'locked');
  source = 'second';
  assert.equal(store.inspect(grant, 90, 0), 'stale');
  source = 'first'; store.committed();
  assert.equal(store.inspect(grant, 90, 0), 'stale');
  const fresh = { revision: store.capture(), expiresAt: 110 };
  assert.equal(store.inspect(fresh, 99, 0), 'ok');
});

check('regress-poll-terminal-outcomes', async () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  assert.ok(require('node:fs').existsSync(file), '缺少作业状态模块');
  const { followJob } = require(file);
  async function play(statuses) {
    let calls = 0;
    const result = await followJob(async () => {
      const value = statuses[calls++];
      if (typeof value === 'number') return { ok: false, status: value };
      if (!value) throw new Error('暂时不可读');
      return { ok: true, json: async () => value };
    }, async () => {}, () => true);
    return [result, calls];
  }
  // 缺陷 9 同步：404/410 分支新增 notFound 判别标志——前端仅在最终报告或 notFound 时
  // 清除持久化 jobId，暂时性读取失败保留 ID 允许重试。
  assert.deepEqual(await play([404]), [{ notFound: true, message: '作业已失效，请重新运行' }, 1]);
  assert.deepEqual(await play([500, null, 503]), [{ message: '无法读取作业状态，请重新运行' }, 3]);
  const job = { status: 'done', exitCode: 0 };
  assert.deepEqual(await play([500, 500, { status: 'running' }, 500, 500, job]), [{ job }, 6]);
  let active = true;
  assert.deepEqual(await followJob(async () => { active = false; return { ok: true, json: async () => job }; }, async () => {}, () => active), { stale: true });
});

// 原子持久化单源——每次提交独占唯一临时文件名；rename 失败清理临时件并上抛（旧目标不经本函数触碰）。
check('policy-persist-atomic-unique-tmp', () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  assert.ok(require('node:fs').existsSync(file), '缺少状态模块');
  const { persistAtomic } = require(file);
  assert.equal(typeof persistAtomic, 'function', 'persistAtomic must be exported');
  const ops = [];
  const mkFs = (mode) => ({
    writeFileSync: (p, _b, opt) => {
      ops.push(['write', p, opt]);
      if (mode === 'eexist') { const e = new Error('exists'); e.code = 'EEXIST'; throw e; }
    },
    renameSync: () => { ops.push(['rename']); if (mode === 'renameFails') { const e = new Error('rename failed'); e.code = 'EACCES'; throw e; } },
    unlinkSync: (p) => { ops.push(['unlink', p]); },
  });
  persistAtomic(mkFs('ok'), '/tmp/policy.json', 'A', 'n1');
  persistAtomic(mkFs('ok'), '/tmp/policy.json', 'B', 'n2');
  const writeOps = ops.filter((o) => o[0] === 'write');
  assert.equal(writeOps[0][1], '/tmp/policy.json.tmp-n1');
  assert.equal(writeOps[1][1], '/tmp/policy.json.tmp-n2');
  assert.notEqual(writeOps[0][1], writeOps[1][1], '每次提交独占唯一临时文件名');
  assert.equal(writeOps[0][2]?.flag, 'wx', '临时文件必须以独占标志 wx 创建');
  ops.length = 0;
  assert.throws(() => persistAtomic(mkFs('renameFails'), '/tmp/policy.json', 'C', 'n3'));
  assert.ok(ops.some((o) => o[0] === 'unlink' && o[1] === '/tmp/policy.json.tmp-n3'), '失败清理自建临时件：' + JSON.stringify(ops));
  ops.length = 0;
  assert.throws(() => persistAtomic(mkFs('eexist'), '/tmp/policy.json', 'D', 'n4'));
  assert.ok(!ops.some((o) => o[0] === 'unlink'), 'EEXIST 说明非本次创建文件，不得删除既有占位文件：' + JSON.stringify(ops));
});

check('policy-relax-lock-rechecks-expiry-and-lockout', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function commitPolicyUnderLock\([\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'webui.js must define commitPolicyUnderLock');
  assert.ok(m[0].includes('revisions.inspect(') && m[0].includes('policyLockedUntil'),
    'commitPolicyUnderLock must re-verify grant expiry and policyLockedUntil inside lock');
  const relaxCall = /commitPolicyUnderLock\([^)]*relaxSession/.exec(src);
  assert.ok(relaxCall, 'PUT /api/policy relaxSession path must pass relaxSession into commitPolicyUnderLock');
});

// 行为级测试（E-1 回灌）：从 webui.js 源码逐字提取 commitPolicyUnderLock 函数体，
//   以依赖注入构造闭包后真实调用——锁内对 relaxGrant 的 expired/locked/ok 三态复验、
//   无 grant 时 revision 漂移判 stale、ok 路径落盘且仅落盘一次。正则绿不证行为绿，本用例证。
check('policy-relax-lock-behavioral-under-lock', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function commitPolicyUnderLock\([\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'webui.js must define commitPolicyUnderLock');
  const mkHarness = (opts) => {
    const state = { persists: 0, inspectCalls: 0 };
    const revisions = {
      capture: () => opts.revision,
      inspect: () => { state.inspectCalls++; return opts.inspectState; },
    };
    const persistPolicyFile = () => { state.persists++; return { persisted: true }; };
    const withPolicyLock = (_fs, _lock, fn) => fn();
    const factory = new Function(
      'fs', 'POLICY_LOCK_FILE', 'withPolicyLock', 'revisions', 'persistPolicyFile', 'policyLockedUntil',
      'return (' + m[0] + '\n)',
    );
    const commit = factory({}, '/tmp/policy.lock', withPolicyLock, revisions, persistPolicyFile, opts.lockedUntil);
    return { commit, state };
  };
  // ① relaxGrant 过期：锁内复验判 expired，不落盘、不改策略文件。
  {
    const h = mkHarness({ revision: 'r1', inspectState: 'expired', lockedUntil: 0 });
    const r = h.commit(['a'], [], 'r1', { digest: 'd1' });
    assert.deepEqual(r, { grantState: 'expired' }, 'expired grant must short-circuit: ' + JSON.stringify(r));
    assert.equal(h.state.persists, 0, 'expired grant must not persist');
    assert.equal(h.state.inspectCalls, 1, 'lock-in inspect must run exactly once');
  }
  // ② 全局锁定：锁内复验判 locked，不落盘。
  {
    const h = mkHarness({ revision: 'r1', inspectState: 'locked', lockedUntil: Date.now() + 60000 });
    const r = h.commit(['a'], [], 'r1', { digest: 'd1' });
    assert.deepEqual(r, { grantState: 'locked' }, 'locked grant must short-circuit: ' + JSON.stringify(r));
    assert.equal(h.state.persists, 0, 'locked grant must not persist');
  }
  // ③ 锁竞争窗口内 revision 漂移（无 grant 路径）：判 stale，不落盘。
  {
    const h = mkHarness({ revision: 'r2-drifted', inspectState: 'ok', lockedUntil: 0 });
    const r = h.commit(['a'], [], 'r1', null);
    assert.deepEqual(r, { stale: true }, 'drifted revision must be stale: ' + JSON.stringify(r));
    assert.equal(h.state.persists, 0, 'stale revision must not persist');
    assert.equal(h.state.inspectCalls, 0, 'non-grant path must not consult inspect');
  }
  // ④ 合法放宽：grant ok 且 revision 一致——落盘一次并回执 persisted。
  {
    const h = mkHarness({ revision: 'r1', inspectState: 'ok', lockedUntil: 0 });
    const r = h.commit(['a'], [], 'r1', { digest: 'd1' });
    assert.equal(r.persisted && r.persisted.persisted, true, 'valid relax must persist: ' + JSON.stringify(r));
    assert.equal(h.state.persists, 1, 'valid relax persists exactly once');
  }
  // ⑤ 锁抛 EAGAIN：映射 busy，不掩盖为成功。
  {
    const h = mkHarness({ revision: 'r1', inspectState: 'ok', lockedUntil: 0 });
    const busyCommit = new Function(
      'fs', 'POLICY_LOCK_FILE', 'withPolicyLock', 'revisions', 'persistPolicyFile', 'policyLockedUntil',
      'return (' + m[0] + '\n)',
    )({}, '/tmp/policy.lock', () => { const e = new Error('busy'); e.code = 'EAGAIN'; throw e; },
      h && { capture: () => 'r1', inspect: () => 'ok' }, () => ({ persisted: true }), 0);
    assert.deepEqual(busyCommit(['a'], [], 'r1', null), { busy: true }, 'EAGAIN must map to busy');
  }
});

// 契约：锁获取与 stale 回收统一经同一跨进程守卫串行化——守卫件 lockPath+'.mutex' 以
//   'wx' 独占创建并携 pid 载荷，正常提交结束后守卫与公共锁一并释放，不留残件。
check('policy-lock-unified-mutex-guard-j5', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { withPolicyLock } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-j5-'));
  const lock = pathx.join(dir, '.policy.lock');
  try {
    // ① 正常提交：守卫件必须以 wx 实际参与（记录 open 路径），提交后守卫与公共锁同时释放。
    const seen = [];
    const recorder = Object.assign({}, fsx, {
      openSync: (p, flag) => { seen.push([String(p), String(flag || '')]); return fsx.openSync(p, flag); },
    });
    assert.equal(withPolicyLock(recorder, lock, () => 'a'), 'a');
    assert.ok(seen.some(([p, f]) => p === lock + '.mutex' && f === 'wx'),
      'J5: acquire/reclaim must serialize through wx-exclusive .mutex guard: ' + JSON.stringify(seen));
    assert.equal(fsx.existsSync(lock), false, 'lock released after fn');
    assert.equal(fsx.existsSync(lock + '.mutex'), false, 'J5: guard must be released after fn');
    // ② 守卫件新鲜在场（外部持有）：获取方必须被守卫串行化为有界 EAGAIN，不得绕过守卫直动公共锁。
    const guard = lock + '.mutex';
    fsx.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'external-guard' }), 'utf8');
    let caught = null;
    try { withPolicyLock(fsx, lock, () => 'b', { timeoutMs: 60 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN',
      'J5: fresh externally-held guard must bound acquisition to EAGAIN, got=' + JSON.stringify(caught && caught.code));
    assert.ok(fsx.existsSync(guard), 'J5: fresh guard must not be touched by waiters');
    fsx.unlinkSync(guard);
    // ③ 守卫件陈旧残留（龄满+含本进程 pid 载荷＝历史死件）：守卫可被回收，主路径照常获锁。
    fsx.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'dead-guard' }), 'utf8');
    const old = new Date(Date.now() - 60000);
    fsx.utimesSync(guard, old, old);
    assert.equal(withPolicyLock(fsx, lock, () => 'c', { staleMs: 1 }), 'c',
      'J5: stale dead-holder guard must be reclaimed, not block forever');
    assert.equal(fsx.existsSync(guard), false, 'J5: reclaimed guard must not linger');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

// 契约：stale 回收必须确认持有者已死（ESRCH/本进程）后才可直接 unlink——
//   无 pid 载荷/不可解析载荷一律 fail-closed EAGAIN，绝不按龄盲收（旧格式残件宁可 429 不可误删）。
check('policy-lock-stale-reclaim-requires-dead-holder-pid-j7', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { withPolicyLock } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const old = new Date(Date.now() - 60000);
  // ① 旧格式无 pid 载荷（不可解析）：龄满也不得回收 → EAGAIN，原锁原内容保留。
  const dir1 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-j7a-'));
  const lock1 = pathx.join(dir1, '.policy.lock');
  try {
    fsx.writeFileSync(lock1, 'legacy-token-no-pid', 'utf8');
    fsx.utimesSync(lock1, old, old);
    let caught = null;
    try { withPolicyLock(fsx, lock1, () => 'x', { staleMs: 1, timeoutMs: 300 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN',
      'J7: unparseable payload must fail-closed EAGAIN regardless of age, got=' + JSON.stringify(caught && caught.code));
    assert.equal(fsx.readFileSync(lock1, 'utf8'), 'legacy-token-no-pid', 'J7: fail-closed must not touch the lock');
    assert.equal(fsx.existsSync(lock1 + '.mutex'), false, 'guard released even on fail-closed path');
  } finally { fsx.rmSync(dir1, { recursive: true, force: true }); }
  // ② pid 载荷且持有者真实已死（子进程退出 → ESRCH）：正常回收并获锁。
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid));'], { encoding: 'utf8', timeout: 10000 });
  const deadPid = parseInt(String(dead.stdout || '').trim(), 10);
  assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'failed to capture a real dead pid');
  let alive = true;
  try { process.kill(deadPid, 0); } catch (e) { alive = !(e && e.code === 'ESRCH'); }
  assert.equal(alive, false, 'precondition: captured pid must be dead (ESRCH)');
  const dir2 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-j7b-'));
  const lock2 = pathx.join(dir2, '.policy.lock');
  try {
    fsx.writeFileSync(lock2, JSON.stringify({ pid: deadPid, token: 'dead-holder' }), 'utf8');
    fsx.utimesSync(lock2, old, old);
    assert.equal(withPolicyLock(fsx, lock2, () => 'reclaimed'), 'reclaimed');
    assert.equal(fsx.existsSync(lock2), false, 'dead-holder stale lock must be reclaimed');
  } finally { fsx.rmSync(dir2, { recursive: true, force: true }); }
});

// 契约：零字节锁/守卫件＝openSync 与 token 写入之间的崩溃残件（从未发布——已发布持有者必携
//   完整 JSON token）——龄满后在同实例＋内容核验下可回收，不再永久 429 需人工清理；
//   新鲜零字节件（可能正被在途获取）与非空不可解析载荷（旧格式锁）仍 fail-closed，安全边界不变。
check('policy-lock-zero-byte-residue-reclaim-e3', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { withPolicyLock } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const old = new Date(Date.now() - 60000);
  // ① 龄满零字节公共锁：回收并获锁成功（旧码：缺 pid 载荷 → 永久 EAGAIN）。
  const dir1 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-e3a-'));
  const lock1 = pathx.join(dir1, '.policy.lock');
  try {
    fsx.writeFileSync(lock1, '', 'utf8');
    fsx.utimesSync(lock1, old, old);
    assert.equal(withPolicyLock(fsx, lock1, () => 'reclaimed-lock', { staleMs: 1, timeoutMs: 2000 }), 'reclaimed-lock');
    assert.equal(fsx.existsSync(lock1), false, 'E3: lock released after fn');
  } finally { fsx.rmSync(dir1, { recursive: true, force: true }); }
  // ② 龄满零字节守卫件：回收并获锁成功（旧码：guardPid null → 自旋至 deadline EAGAIN）。
  const dir2 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-e3b-'));
  const lock2 = pathx.join(dir2, '.policy.lock');
  const guard2 = lock2 + '.mutex';
  try {
    fsx.writeFileSync(guard2, '', 'utf8');
    fsx.utimesSync(guard2, old, old);
    assert.equal(withPolicyLock(fsx, lock2, () => 'reclaimed-guard', { staleMs: 1, timeoutMs: 2000 }), 'reclaimed-guard');
    assert.equal(fsx.existsSync(guard2), false, 'E3: guard released after fn');
  } finally { fsx.rmSync(dir2, { recursive: true, force: true }); }
  // ③ 对照：新鲜零字节锁（可能正被在途获取）不得回收——龄未满 → EAGAIN，原件保留。
  const dir3 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-e3c-'));
  const lock3 = pathx.join(dir3, '.policy.lock');
  try {
    fsx.writeFileSync(lock3, '', 'utf8');
    let caught = null;
    try { withPolicyLock(fsx, lock3, () => 'x', { staleMs: 60000, timeoutMs: 150 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN', 'E3: fresh zero-byte lock must not be reclaimed, got=' + JSON.stringify(caught && caught.code));
    assert.equal(fsx.readFileSync(lock3, 'utf8'), '', 'E3: fresh zero-byte lock must stay untouched');
  } finally { fsx.rmSync(dir3, { recursive: true, force: true }); }
});

// 契约（终验补立）：新鲜零字节守卫件（龄未满，可能正被在途获取）不得回收——
//   自旋收敛于 deadline EAGAIN，守卫件原样保留、公共锁不得被创建（与零字节锁案例③
//   新鲜零字节公共锁对称；龄满零字节守卫件的回收正例见零字节残件回收案例②）。
check('policy-lock-zero-byte-fresh-guard-not-reclaimed-e4', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { withPolicyLock } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-e4-'));
  const lock = pathx.join(dir, '.policy.lock');
  const guard = lock + '.mutex';
  try {
    fsx.writeFileSync(guard, '', 'utf8');
    let caught = null;
    try { withPolicyLock(fsx, lock, () => 'x', { staleMs: 60000, timeoutMs: 150 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN', 'E4: fresh zero-byte guard must not be reclaimed, got=' + JSON.stringify(caught && caught.code));
    assert.equal(fsx.readFileSync(guard, 'utf8'), '', 'E4: fresh zero-byte guard must stay untouched');
    assert.equal(fsx.existsSync(lock), false, 'E4: lock must not be created while the guard is unreclaimable');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

// 契约：holderToken 写入失败不得吞错——fn() 绝不执行；关闭本进程 fd、unlink 本进程锁件后
//   原错误上抛（写入方重试），杜绝「空锁在场却无持有者标识」被龄回收误判。
check('policy-lock-holder-token-write-failure-j6', () => {
  const { withPolicyLock } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const ops = [];
  let writes = 0;
  const mockFs = {
    openSync: (p) => { ops.push(['open', String(p)]); return String(p).endsWith('.mutex') ? 1 : 2; },
    writeFileSync: (fd, data) => {
      ops.push(['write', fd, String(data).slice(0, 8)]);
      writes += 1;
      if (writes === 1) return;  // 第 1 次＝守卫载荷写入（成功）；第 2 次＝holderToken 写入（失败）
      const e = new Error('disk full'); e.code = 'ENOSPC'; throw e;
    },
    closeSync: (fd) => { ops.push(['close', fd]); },
    unlinkSync: (p) => { ops.push(['unlink', String(p)]); },
  };
  let fnCalled = false;
  assert.throws(() => withPolicyLock(mockFs, '/tmp/lock', () => { fnCalled = true; }),
    (e) => e && e.code === 'ENOSPC', 'J6: token write failure must rethrow original error');
  assert.equal(fnCalled, false, 'J6: fn must not run when holder token write failed');
  assert.ok(ops.some((o) => o[0] === 'close'), 'J6: fd must be closed on write failure');
  assert.ok(ops.some((o) => o[0] === 'unlink' && o[1] === '/tmp/lock'),
    'J6: this process lock must be unlinked after write failure: ' + JSON.stringify(ops));
});

// 跨进程临界区锁——独占创建、有界自旋 EAGAIN、stale 龄回收、fn 抛错必释放；单进程串行零介入。
check('policy-lock-cross-process-mutual-exclusion', () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  assert.ok(require('node:fs').existsSync(file), '缺少状态模块');
  const { withPolicyLock } = require(file);
  assert.equal(typeof withPolicyLock, 'function', 'withPolicyLock must be exported');
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-'));
  const lock = pathx.join(dir, '.policy.lock');
  try {
    assert.equal(withPolicyLock(fsx, lock, () => 'a'), 'a');
    assert.equal(fsx.existsSync(lock), false, 'lock released after fn');
    const fd = fsx.openSync(lock, 'wx');
    try {
      assert.throws(() => withPolicyLock(fsx, lock, () => 'b', { timeoutMs: 60 }), (e) => e && e.code === 'EAGAIN');
    } finally { fsx.closeSync(fd); fsx.unlinkSync(lock); }
    //   形态：非空旧格式锁必须携可解析 pid 载荷（含本进程＝历史死件）方可回收；
    //   零字节锁件按龄满契约回收（见零字节残件回收用例）；非空旧格式盲收分支已被 fail-closed 用例取代。
    const fd2 = fsx.openSync(lock, 'wx');
    fsx.writeFileSync(fd2, JSON.stringify({ pid: process.pid, token: 'self-residue' }), 'utf8');
    const old = new Date(Date.now() - 60000);
    fsx.utimesSync(lock, old, old);
    fsx.closeSync(fd2);
    assert.equal(withPolicyLock(fsx, lock, () => 'c', { staleMs: 1000 }), 'c');
    assert.throws(() => withPolicyLock(fsx, lock, () => { throw new Error('boom'); }));
    assert.equal(fsx.existsSync(lock), false, 'lock released even when fn throws');
    assert.equal(fsx.existsSync(lock + '.mutex'), false, 'guard must not linger after final release');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

check('stdio-framer-preserves-unicode-line-separators', () => {
  const { createStdioLineFramer, encodeJsonRpcLine } = require('../plan-governor.js');
  assert.equal(typeof createStdioLineFramer, 'function', 'createStdioLineFramer must be exported');
  assert.equal(typeof encodeJsonRpcLine, 'function', 'encodeJsonRpcLine must be exported');

  // 单元分帧：字面 U+2028/U+2029 与裸 \r 不切帧；空行与空白行按帧原样交付（由上层 handleLine 跳过）；
  // 跨 chunk UTF-8 与 CRLF 边界完整还原；EOF 刷尾帧。
  const frames = [];
  const framer = createStdioLineFramer((line) => frames.push(line));
  const payload = 'A\u2028B\u2029C\rD';
  const rawBuf = Buffer.from(payload + '\r\n', 'utf8');
  const splitAt = rawBuf.indexOf(0xe2) + 2; // 刻意切在 U+2028（E2 80 A8）多字节序列内部
  framer.push(rawBuf.subarray(0, splitAt));
  framer.push(rawBuf.subarray(splitAt, rawBuf.length - 1)); // 刻意切在 \r 与 \n 之间
  framer.push(rawBuf.subarray(rawBuf.length - 1));
  framer.push('\n   \n');
  framer.push('tail-without-lf');
  framer.end();
  assert.deepEqual(frames, [payload, '', '   ', 'tail-without-lf']);

  // 出站编码：普通消息逐字节一致；含 U+2028/U+2029 时转义为等价 JSON 序列且 JSON.parse 还原逐字相等。
  const plain = { jsonrpc: '2.0', id: 1, result: { ok: true, msg: 'hello 中文' } };
  assert.equal(encodeJsonRpcLine(plain), JSON.stringify(plain) + '\n');
  const encoded = encodeJsonRpcLine({ text: 'X\u2028Y\u2029Z' });
  assert.equal(encoded.endsWith('\n'), true);
  assert.equal(/[\u2028\u2029]/.test(encoded), false, 'encoded line must not contain raw U+2028/U+2029');
  assert.deepEqual(JSON.parse(encoded), { text: 'X\u2028Y\u2029Z' });

  // 端到端真实 MCP 子进程：前置空/空白行被 handleLine 跳过，含字面 U+2028/U+2029 的 write_scoped_file 请求返回匹配 id 且完整落盘。
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { spawnSync } = require('node:child_process');
  const govPath = require('node:url').fileURLToPath(new URL('../plan-governor.js', import.meta.url));
  const tmpWs = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'mcp-u2028-frame-'));
  try {
    const body = 'line1\u2028line2\u2029line3';
    const req = '\n   \n' + JSON.stringify({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'write_scoped_file', arguments: { filename: 'u2028-test.md', content: body } },
    }) + '\n';
    const res = spawnSync(process.execPath, [govPath], {
      cwd: tmpWs,
      input: req,
      encoding: 'utf8',
      env: { ...process.env, MCP_ROLE: 'main', MCP_WRITE_MODE: 'all' },
      timeout: 15000,
    });
    assert.equal(res.status, 0, 'stderr=' + String(res.stderr || ''));
    const outLines = String(res.stdout || '').split('\n').filter((l) => l.trim().length > 0);
    assert.equal(outLines.length, 1, 'stdout=' + JSON.stringify(res.stdout));
    assert.equal(/[\u2028\u2029]/.test(outLines[0]), false);
    const resp = JSON.parse(outLines[0]);
    assert.equal(resp.id, 77, JSON.stringify(resp));
    assert.equal(resp.error, undefined, JSON.stringify(resp));
    assert.equal(Boolean(resp.result && resp.result.isError), false, JSON.stringify(resp));
    const written = fsx.readFileSync(pathx.join(tmpWs, '.kilo', 'plans', 'u2028-test.md'), 'utf8');
    assert.equal(written, body);
  } finally {
    fsx.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// 契约：任何重试路径都必须受 deadline 约束——stat 持久失败（非 ENOENT）上抛；
// stale 锁回收持久失败（非 ENOENT）上抛；ENOENT 可恢复态有界重试至 EAGAIN。均不得无限自旋。
check('policy-lock-retry-paths-bounded', () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  const { withPolicyLock } = require(file);
  const heldFs = (overrides) => Object.assign({
    openSync: () => { const e = new Error('exists'); e.code = 'EEXIST'; throw e; },
    closeSync: () => {}, unlinkSync: () => {}, readFileSync: () => '', writeFileSync: () => '',
    statSync: () => ({ mtimeMs: Date.now() }),
    // 回收面契约夹具同步：回收走隔离 rename 面，假 fs 供给 no-op renameSync。
    renameSync: () => {},
  }, overrides);
  // ① statSync 持久失败（EPERM）：必须带错误终止，不得绕过 deadline 死循环。
  //    夹具护栏：超过上限后改返「新鲜锁 stat」让 deadline 闸收敛（修前 catch 吞错不会挂死夹具）；
  //    修前落 EAGAIN（断言 EPERM 失败＝真红），修后首调即上抛 EPERM。
  {
    let n = 0;
    const statSync = () => {
      n += 1;
      if (n > 500) return { mtimeMs: Date.now() };
      const e = new Error('busy'); e.code = 'EPERM'; throw e;
    };
    let caught = null;
    try { withPolicyLock(heldFs({ statSync }), '/tmp/lock', () => 'x', { timeoutMs: 50 }); } catch (e) { caught = e; }
    assert.ok(caught !== null, 'stat persistent failure must terminate with an error');
    assert.equal(caught && caught.code, 'EPERM', 'non-ENOENT stat failure must propagate, got=' + JSON.stringify(caught && caught.code));
  }
  // ② statSync ENOENT（锁刚被他人删除，可恢复态）：有界重试直至 EAGAIN，不死循环（对照组）。
  {
    let n = 0;
    const statSync = () => {
      n += 1;
      if (n > 100000) return { mtimeMs: Date.now() };
      const e = new Error('gone'); e.code = 'ENOENT'; throw e;
    };
    assert.throws(() => withPolicyLock(heldFs({ statSync }), '/tmp/lock', () => 'x', { timeoutMs: 60 }),
      (e) => e && e.code === 'EAGAIN', 'ENOENT retry must stay bounded by deadline to EAGAIN');
  }
  // ③ stale 锁回收 unlink 持久失败（EPERM）：上抛，不静默自旋。
  //    夹具按路径区分：.mutex 守卫可创建，公共锁 EEXIST→stale→pid 死件载荷→unlink(lockPath) 抛 EPERM。
  //    夹具护栏：stat 计数超上限后返新鲜锁令 deadline 闸收敛；修前落 EAGAIN（真红），修后首调上抛 EPERM。
  {
    const staleMs = new Date(Date.now() - 60000).getTime();
    let n = 0;
    const statSync = () => (++n > 500 ? { mtimeMs: Date.now() } : { mtimeMs: staleMs });
    const reclaimFs = Object.assign({}, heldFs(), {
      openSync: (p) => {
        if (String(p).endsWith('.mutex')) return 1;
        const e = new Error('exists'); e.code = 'EEXIST'; throw e;
      },
      readFileSync: () => JSON.stringify({ pid: process.pid, token: 'stale-residue' }),
      unlinkSync: (p) => {
        if (String(p).endsWith('.mutex')) return;
        const e = new Error('busy'); e.code = 'EPERM'; throw e;
      },
      statSync,
    });
    let caught = null;
    try { withPolicyLock(reclaimFs, '/tmp/lock', () => 'x', { staleMs: 1000, timeoutMs: 200 }); } catch (e) { caught = e; }
    assert.ok(caught !== null, 'stale reclaim persistent failure must terminate with an error');
    assert.equal(caught && caught.code, 'EPERM', 'non-ENOENT reclaim failure must propagate, got=' + JSON.stringify(caught && caught.code));
  }
});

// 契约：释放仅在锁仍归属本实例时删除——获锁后写入唯一持有人标识；持有期间锁被替换为他者内容时
// 释放不得 unlink（防误删他人活锁）；正常路径（内容仍属本实例）照常删除。
check('policy-lock-release-ownership-checked', () => {
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  const { withPolicyLock } = require(file);
  const mkFs = (swapped) => {
    const ops = [];
    let content = null;
    return {
      ops,
      openSync: (p) => { ops.push(['open', p]); content = ''; return 1; },
      writeFileSync: (p, data) => { ops.push(['write', p]); content = String(data); },
      readFileSync: () => (swapped ? 'other-holder-token' : content),
      closeSync: () => { ops.push(['close']); },
      unlinkSync: (p) => { ops.push(['unlink', p]); content = null; },
    };
  };
  {
    const fsx = mkFs(false);
    assert.equal(withPolicyLock(fsx, '/tmp/lock', () => 'a'), 'a');
    assert.ok(fsx.ops.some((o) => o[0] === 'write'), 'B2: holder token must be written after acquiring the lock');
    assert.ok(fsx.ops.some((o) => o[0] === 'unlink'), 'lock still owned by this instance must be unlinked on release');
  }
  {
    const fsx = mkFs(true);
    assert.equal(withPolicyLock(fsx, '/tmp/lock', () => 'b'), 'b');
    assert.ok(!fsx.ops.some((o) => o[0] === 'unlink' && o[1] === '/tmp/lock'),
      'B2: foreign-content lock must not be unlinked on release: ' + JSON.stringify(fsx.ops));
  }
});

// （交接文档）回收面契约（等价重构）：stale 回收在守卫内先观测内容、再重读核验——
//   观测与重读之间内容漂移（锁被他进程重建）→ 放弃本次回收并 fail-closed EAGAIN，不删他者活锁；
//   正常 stale 回收（内容稳定 + 持有者已死）照常进行且受 deadline 约束（持续漂移落 EAGAIN，不无限回收）。
check('policy-lock-reclaim-content-verified', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  const { withPolicyLock } = require(file);
  const old = new Date(Date.now() - 60000);
  const payloadA = JSON.stringify({ pid: process.pid, token: 'holder-a' });
  const payloadB = JSON.stringify({ pid: process.pid, token: 'holder-b' });
  // 漂移形态：观测读返 payloadA、重读核验返 payloadB → 内容漂移 → EAGAIN 且锁原样保留。
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-b2r-'));
  const lock = pathx.join(dir, '.policy.lock');
  try {
    fsx.writeFileSync(lock, payloadA, 'utf8');
    fsx.utimesSync(lock, old, old);
    let reads = 0;
    const hostiler = Object.assign({}, fsx, {
      readFileSync: () => { reads += 1; return reads % 2 === 1 ? payloadA : payloadB; },
    });
    let caught = null;
    try { withPolicyLock(hostiler, lock, () => 'x', { staleMs: 1, timeoutMs: 300 }); } catch (e) { caught = e; }
    assert.ok(caught !== null && caught.code === 'EAGAIN',
      'perpetual content drift must stay bounded to EAGAIN, got=' + JSON.stringify(caught && caught.code));
    assert.ok(fsx.existsSync(lock), 'drifted lock must not be deleted (another holder live lock preserved)');
    assert.equal(fsx.readFileSync(lock, 'utf8'), payloadA, 'drifted lock bytes must stay untouched');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
  // 对照：正常 stale 回收（无漂移 + 本进程历史死件载荷）——锁被回收且本实例正常获锁/释放。
  const dir2 = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-b2r2-'));
  const lock2 = pathx.join(dir2, '.policy.lock');
  try {
    fsx.writeFileSync(lock2, JSON.stringify({ pid: process.pid, token: 'holder-old' }), 'utf8');
    fsx.utimesSync(lock2, old, old);
    assert.equal(withPolicyLock(fsx, lock2, () => 'ok'), 'ok');
    assert.equal(fsx.existsSync(lock2), false, 'stale lock must be reclaimed and released on normal path');
  } finally { fsx.rmSync(dir2, { recursive: true, force: true }); }
});

// 契约：策略 JSON 顶层非对象（null）时 loadPolicy 不得抛 TypeError，须回退出厂基线结构。
// 子进程隔离：伪用户目录（USERPROFILE/HOME 覆写）放置 null 策略，绝不触碰真实用户配置。
check('policy-null-json-failsafe-not-throw', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { spawnSync } = require('node:child_process');
  const govPath = require('node:url').fileURLToPath(new URL('../plan-governor.js', import.meta.url));
  const fakeHome = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-null-home-'));
  const ws = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-null-ws-'));
  try {
    fsx.mkdirSync(pathx.join(fakeHome, '.config', 'kilo'), { recursive: true });
    fsx.mkdirSync(pathx.join(ws, '.kilo'), { recursive: true });
    fsx.writeFileSync(pathx.join(fakeHome, '.config', 'kilo', 'governor-policy.json'), 'null', 'utf8');
    const script = 'const g=require(process.argv[1]);let o;try{const p=g.loadPolicy();o={ok:true,arr:Array.isArray(p.allow)&&Array.isArray(p.deny)};}catch(e){o={ok:false,error:String(e&&e.message)};}process.stdout.write(JSON.stringify(o));';
    const res = spawnSync(process.execPath, ['-e', script, govPath], {
      cwd: ws, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome, MCP_ROLE: 'main' },
    });
    assert.equal(res.status, 0, 'child must not crash: stderr=' + String(res.stderr || ''));
    const out = JSON.parse(String(res.stdout || '').trim() || '{}');
    assert.equal(out.ok, true, 'loadPolicy must not throw on non-object policy JSON: ' + JSON.stringify(out));
    assert.equal(out.arr, true, 'fallback must return factory-baseline structure');
  } finally {
    fsx.rmSync(fakeHome, { recursive: true, force: true });
    fsx.rmSync(ws, { recursive: true, force: true });
  }
});

// 契约（UI 层静态形态断言）：回归 jobId 必须持久化并在刷新后恢复续追；
// 409 响应必须接管服务端回传的 jobId。轮询行为面已由 followJob 既有单测覆盖，此处只钉持久化与接管形态。
check('regress-job-persistence-and-takeover-shape', () => {
  const fsx = require('node:fs');
  const file = require('node:url').fileURLToPath(new URL('../webui-client.html', import.meta.url));
  const src = fsx.readFileSync(file, 'utf8');
  assert.ok(/localStorage\.setItem\(REGRESS_JOB_KEY/.test(src), 'regress jobId must be persisted under REGRESS_JOB_KEY');
  assert.ok(/localStorage\.getItem\(REGRESS_JOB_KEY\)/.test(src), 'regress jobId must be restored on reload');
  assert.ok(/res\.status === 409[\s\S]{0,400}followRegressJob\(data\.jobId\)/.test(src), '409 must take over the server-returned jobId for tracking');
});

// 契约：探针 stdio 客户端有界性——请求级截止、子进程 exit 拒绝、正常响应对照组。
check('probe-stdio-client-request-deadline-bounded', async () => {
  const fsx = require('node:fs'); const pathx = require('node:path'); const osx = require('node:os');
  const { spawn } = require('node:child_process');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'probe-client-deadline-'));
  try {
    const script = pathx.join(dir, 'silent-child.mjs');
    fsx.writeFileSync(script, 'setTimeout(() => {}, 60000);\n', 'utf8');
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    const client = createStdioProbeClient(child, { requestTimeoutMs: 300 });
    let outcome = 'unsettled';
    try {
      await Promise.race([
        client.send({ jsonrpc: '2.0', id: 7, method: 'ping' }).then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; }),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    } finally { client.close(); try { child.kill(); } catch { /* noop */ } }
    assert.strictEqual(outcome, 'rejected', 'E4: unresponsive child must reject within deadline, outcome=' + outcome);
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});
check('probe-stdio-client-child-exit-rejects-pending', async () => {
  const fsx = require('node:fs'); const pathx = require('node:path'); const osx = require('node:os');
  const { spawn } = require('node:child_process');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'probe-client-exit-'));
  try {
    const script = pathx.join(dir, 'silent-child.mjs');
    fsx.writeFileSync(script, 'setTimeout(() => {}, 60000);\n', 'utf8');
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    const client = createStdioProbeClient(child, { requestTimeoutMs: 30000 });
    const inflight = client.send({ jsonrpc: '2.0', id: 8, method: 'ping' }).then(() => 'resolved', () => 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill();
    const outcome = await Promise.race([inflight, new Promise((resolve) => setTimeout(() => resolve('unsettled'), 2000))]);
    client.close();
    assert.strictEqual(outcome, 'rejected', 'E4: child exit must reject pending, outcome=' + outcome);
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});
check('probe-stdio-client-resolves-on-response', async () => {
  const fsx = require('node:fs'); const pathx = require('node:path'); const osx = require('node:os');
  const { spawn } = require('node:child_process');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'probe-client-echo-'));
  try {
    const script = pathx.join(dir, 'echo-child.cjs');
    fsx.writeFileSync(script, [
      "const lines = require('node:readline').createInterface({ input: process.stdin });",
      "lines.on('line', (l) => { try { const m = JSON.parse(l); if (m && m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echoed: true } }) + '\\n'); } catch {} });",
      'setTimeout(() => {}, 60000);',
    ].join('\n'), 'utf8');
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    const client = createStdioProbeClient(child, { requestTimeoutMs: 5000 });
    let outcome = 'unsettled'; let echoed = false;
    try {
      const r = await Promise.race([
        client.send({ jsonrpc: '2.0', id: 9, method: 'ping' }),
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      if (r) { outcome = 'resolved'; echoed = Boolean(r.result && r.result.echoed) && r.id === 9; }
    } finally { client.close(); try { child.kill(); } catch { /* noop */ } }
    assert.ok(outcome === 'resolved' && echoed, 'E4 control: response must resolve with matching id, outcome=' + outcome);
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

// 契约（单元面）：webui.js verifyPolicySignature 与 plan-governor.js loadPolicy 同款判定——
//   仅签名逐字相符才认可磁盘列表可采用；密钥缺失/签名格式非法/签名不符/顶层非对象一律 false。
//   行为级：从源码提取函数体后依赖注入真实调用（正则绿不证行为绿）。
check('policy-disk-signature-verification-unit', () => {
  const fsx = require('node:fs');
  const cryptox = require('node:crypto');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function verifyPolicySignature\(disk\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'webui.js must define verifyPolicySignature');
  const governor = require('../plan-governor.js');
  const KEY = 'a'.repeat(32);
  const mkFn = (overrides) => {
    const fakeFs = Object.assign({ readFileSync: () => KEY + '\n' }, overrides);
    return new Function('fs', 'governor', 'crypto', 'return (' + m[0] + '\n)')(fakeFs, governor, cryptox);
  };
  const sign = (obj) => governor.signPolicy(obj, KEY);
  // ① 签名相符 → 可采用
  {
    const disk = { version: 1, customAllow: ['git status*'], customDeny: [] };
    disk.sig = sign(disk);
    assert.equal(mkFn()({ ...disk }), true, 'valid HMAC must be accepted');
  }
  // ② 篡改条目（签名格式合法但不符）→ 拒绝
  {
    const disk = { version: 1, customAllow: ['git status*'], customDeny: [], sig: '0'.repeat(64) };
    assert.equal(mkFn()(disk), false, 'well-formed but invalid HMAC must be rejected');
  }
  // ③ 签名缺失 / 非 64 位十六进制 → 拒绝
  assert.equal(mkFn()({ version: 1, customAllow: ['x'] }), false, 'missing sig must be rejected');
  assert.equal(mkFn()({ customAllow: ['x'], sig: 'zz' }), false, 'malformed sig must be rejected');
  // ④ 密钥缺失（读取抛错）→ 拒绝
  assert.equal(mkFn({ readFileSync: () => { const e = new Error('no key'); e.code = 'ENOENT'; throw e; } })
    ({ customAllow: ['x'], sig: '0'.repeat(64) }), false, 'missing key must be rejected');
  // ⑤ 顶层非对象 → 拒绝
  assert.equal(mkFn()(null), false, 'null disk must be rejected');
  assert.equal(mkFn()([]), false, 'array disk must be rejected');
});

// 契约（端到端）：真实 WebUI 子进程 + 隔离 HOME。磁盘 governor-policy.json 被改为含危险
//   customAllow 且 HMAC 无效（loadPolicy 运行时忽略）时，GET /api/policy 必须返回空
//   customAllow/customDeny 且 signatureValid=false——篡改条目绝不外泄为可回写快照。
//   对照组：签名有效时列表照常返回（修复不得一刀切清空）；密钥缺失时同样回退空列表。
check('policy-get-unsigned-disk-never-leaks-to-client', async () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const httpx = require('node:http');
  const { spawn } = require('node:child_process');
  const governor = require('../plan-governor.js');
  const webuiPath = require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url));

  const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-e1-'));
  const isoHome = pathx.join(root, 'home');
  const kiloDir = pathx.join(isoHome, '.config', 'kilo');
  fsx.mkdirSync(kiloDir, { recursive: true });
  const policyFile = pathx.join(kiloDir, 'governor-policy.json');
  const keyFile = pathx.join(kiloDir, 'policy-key');

  const freePort = await new Promise((resolve, reject) => {
    const s = httpx.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
  const cleanEnv = {};
  for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) cleanEnv[k] = process.env[k];
  const child = spawn(process.execPath, [webuiPath], {
    env: { ...cleanEnv, USERPROFILE: isoHome, HOME: isoHome, MCP_WEBUI_PORT: String(freePort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childErr = '';
  child.stderr.on('data', (d) => { childErr += d.toString(); });

  const get = (token) => new Promise((resolve, reject) => {
    const req = httpx.request({
      host: '127.0.0.1', port: freePort, path: '/api/policy', method: 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, json: j, raw: buf }); });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('e1-get-timeout')));
    req.end();
  });

  try {
    // 等就绪（未鉴权 GET 返回 401 即路由可达）
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      try { const r = await get(null); ready = r.status === 401 || r.status === 200; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    assert.ok(ready, 'webui must become ready: ' + childErr.slice(0, 300));
    const token = fsx.readFileSync(pathx.join(kiloDir, 'webui-token.txt'), 'utf8').trim();
    assert.ok(/^[0-9a-f]{64}$/.test(token), 'admin token must be generated in isolated home');
    const key = fsx.readFileSync(keyFile, 'utf8').trim();
    assert.ok(/^[0-9a-f]{32,}$/.test(key), 'policy key must be generated in isolated home');

    const TAMPERED = 'rm -rf /*';
    // ① 篡改形态：危险 customAllow 条目 + 格式合法但无效的 HMAC
    fsx.writeFileSync(policyFile, JSON.stringify({
      version: 1, customAllow: [TAMPERED], customDeny: [TAMPERED], sig: '0'.repeat(64),
    }), 'utf8');
    {
      const r = await get(token);
      assert.equal(r.status, 200, 'GET must succeed with fail-safe baseline, raw=' + r.raw.slice(0, 200));
      assert.equal(r.json.signatureValid, false, 'invalid HMAC must be reported as signatureValid=false');
      assert.deepEqual(r.json.customAllow, [], 'unsigned disk customAllow must not leak: ' + JSON.stringify(r.json.customAllow));
      assert.deepEqual(r.json.customDeny, [], 'unsigned disk customDeny must not leak: ' + JSON.stringify(r.json.customDeny));
      assert.ok(!r.raw.includes(TAMPERED), 'tampered entry must be absent from the whole response body');
    }
    // ② 对照组：签名有效 → 列表照常返回（不得一刀切清空）
    const signed = { version: 1, customAllow: ['git status*'], customDeny: ['docker*'] };
    signed.sig = governor.signPolicy(signed, key);
    fsx.writeFileSync(policyFile, JSON.stringify(signed), 'utf8');
    {
      const r = await get(token);
      assert.equal(r.status, 200);
      assert.equal(r.json.signatureValid, true, 'valid HMAC must verify against governor key: ' + JSON.stringify(r.json));
      assert.deepEqual(r.json.customAllow, ['git status*'], 'signed customAllow must be returned');
      assert.deepEqual(r.json.customDeny, ['docker*'], 'signed customDeny must be returned');
    }
    // ③ 密钥缺失：即使磁盘签名原本有效，取不到密钥也无法验签 → 回退空列表
    fsx.rmSync(keyFile, { force: true });
    {
      const r = await get(token);
      assert.equal(r.status, 200);
      assert.equal(r.json.signatureValid, false, 'missing key must report signatureValid=false');
      assert.deepEqual(r.json.customAllow, [], 'missing key must fall back to empty customAllow');
      assert.deepEqual(r.json.customDeny, [], 'missing key must fall back to empty customDeny');
    }
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// 契约（写面接线）：PUT /api/policy 的 isRelaxing 判定基准 cur 必须同样只采信验签通过的
//   disk 列表——否则篡改条目会被当作既有生效列表，用户「收紧」操作静默重签落盘。
check('policy-put-baseline-uses-verified-disk', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const put = /if \(req\.method === 'PUT' && pathname === '\/api\/policy'\)[\s\S]*?\n {6}const isRelaxing/.exec(src);
  assert.ok(put, 'PUT /api/policy block must be locatable');
  assert.ok(/verifyPolicySignature\(disk\)/.test(put[0]),
    'PUT cur baseline must be gated by verifyPolicySignature: ' + put[0].slice(-400));
  assert.ok(/const cur = \{[\s\S]{0,300}diskVerified[\s\S]{0,120}customAllow/.test(put[0]),
    'cur.allow must derive from diskVerified-gated customAllow');
});

// 契约：GET 每轮读取先重置 disk/sig/signatureValid（读取失败不得残留上一轮旧值），
//   且 revision 只在 revBefore===revAfter 的那一轮采信；三轮全漂移返回 409 而非不一致快照。
check('policy-get-reread-snapshot-consistency', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const block = /if \(req\.method === 'GET' && pathname === '\/api\/policy'\)[\s\S]*?\n {6}return;/.exec(src);
  assert.ok(block, 'GET /api/policy block must be locatable');
  const body = block[0];
  // 每轮重置必须先于本轮读取出现在循环体内
  const loop = /for \(let attempt[\s\S]*?\n {6}\}/.exec(body);
  assert.ok(loop, 'bounded re-read loop must exist');
  const resetIdx = loop[0].indexOf('disk = null');
  const readIdx = loop[0].indexOf('fs.readFileSync(governor.POLICY_FILE');
  assert.ok(resetIdx !== -1 && readIdx !== -1 && resetIdx < readIdx,
    'each attempt must reset disk before reading (stale value must not survive a failed read)');
  assert.ok(/snapshotConsistent/.test(body) && /sendJson\(res, 409/.test(body),
    'perpetual drift must return 409 instead of an inconsistent snapshot');
  assert.ok(/if \(revBefore === revAfter\)/.test(body), 'revision must be adopted only from a consistent round');
});

// （等价重构）：stale 锁回收须在守卫内以二次 stat 核验仍是原观测实例——
//   dev/ino/mtimeMs 失配（观测与回收之间锁被重建）→ 放弃回收并 fail-closed EAGAIN，锁原样保留。
//   旧 rename 隔离机制已取消：不再有「公共锁被移空」的无锁窗口，公共锁只经受确认后的直接 unlink。
check('policy-lock-reclaim-instance-reread-fail-closed', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  const { withPolicyLock } = require(file);
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-j5i-'));
  const lock = pathx.join(dir, '.policy.lock');
  try {
    const payload = JSON.stringify({ pid: process.pid, token: 'holder-old-dead-token' });
    fsx.writeFileSync(lock, payload, 'utf8');
    const old = new Date(Date.now() - 60000);
    fsx.utimesSync(lock, old, old);
    // 注入实例漂移：观测 stat 与复核 stat 恒不一致（dev/ino 交替）→ 恒放弃回收。
    let statCalls = 0;
    const hostiler = Object.assign({}, fsx, {
      statSync: (p) => {
        const real = fsx.statSync(p);
        statCalls += 1;
        const odd = statCalls % 2 === 1;
        return { mtimeMs: real.mtimeMs, dev: odd ? 11 : 22, ino: odd ? 111 : 222 };
      },
    });
    let caught = null;
    try { withPolicyLock(hostiler, lock, () => 'x', { staleMs: 1, timeoutMs: 300 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN', 'J5: instance mismatch must fail-closed with EAGAIN, got=' + JSON.stringify(caught && caught.code));
    assert.ok(statCalls >= 2, 'J5: reclaim must re-stat to verify the observed instance (mismatch path actually reached)');
    assert.equal(fsx.readFileSync(lock, 'utf8'), payload, 'J5: mismatched lock must be preserved untouched');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

// 对照：stale 龄满但载荷 pid 指向存活的他进程（kill 探活成功）→ 返回忙 EAGAIN，
//   绝不回收活锁（持有者可能正在 fn() 中提交，锁被夺会造成并发进入临界区）。
check('policy-lock-stale-reclaim-refuses-live-holder', async () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const { spawn } = require('node:child_process');
  const file = require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url));
  const { withPolicyLock } = require(file);
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'policy-lock-i5-'));
  const lock = pathx.join(dir, '.policy.lock');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000);'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 100));
    const payload = JSON.stringify({ pid: child.pid, token: 'live-holder' });
    fsx.writeFileSync(lock, payload, 'utf8');
    const old = new Date(Date.now() - 60000);
    fsx.utimesSync(lock, old, old);
    let caught = null;
    try { withPolicyLock(fsx, lock, () => 'x', { staleMs: 1, timeoutMs: 150 }); } catch (e) { caught = e; }
    assert.ok(caught && caught.code === 'EAGAIN', 'I5: live holder stale lock must not be reclaimed, got=' + JSON.stringify(caught && caught.code));
    assert.equal(fsx.readFileSync(lock, 'utf8'), payload, 'I5: live holder lock must stay untouched');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    fsx.rmSync(dir, { recursive: true, force: true });
  }
});

// 契约：回归脚本缺失时不得 spawn 误报失败——/api/run-regress 在 spawn 前以 fs.existsSync(scriptPath)
//   守卫并返回 503+「请切换到 dev 分支」提示；/api/status 附带 regressScriptAvailable；
//   前端 renderTestsTab 据此禁用按钮。
check('regress-script-missing-guard-j3', () => {
  const fsx = require('node:fs');
  const webuiSrc = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const start = webuiSrc.indexOf("pathname === '/api/run-regress'");
  assert.ok(start !== -1, 'run-regress route must be locatable');
  const seg = webuiSrc.slice(start, start + 6000);
  const guardIdx = seg.indexOf('fs.existsSync(scriptPath)');
  const spawnIdx = seg.indexOf('child = spawn(');
  assert.ok(guardIdx !== -1, 'J3: /api/run-regress must guard script existence via fs.existsSync(scriptPath)');
  assert.ok(spawnIdx !== -1 && guardIdx < spawnIdx, 'J3: existence guard must precede spawn');
  assert.ok(/sendJson\(res, 503/.test(seg), 'J3: missing script must return 503');
  assert.ok(/dev 分支/.test(seg), 'J3: 503 message must prompt switching to dev branch');
  const statusIdx = webuiSrc.indexOf("pathname === '/api/status'");
  const policyIdx = webuiSrc.indexOf("pathname === '/api/policy'", statusIdx);
  assert.ok(statusIdx !== -1 && policyIdx > statusIdx, 'status route block must be locatable');
  assert.ok(/regressScriptAvailable/.test(webuiSrc.slice(statusIdx, policyIdx)),
    'J3: /api/status response must carry regressScriptAvailable');
  const clientSrc = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui-client.html', import.meta.url)), 'utf8');
  const tab = /function renderTestsTab\(\)[\s\S]*?(?=function renderChallengeDialog)/.exec(clientSrc);
  assert.ok(tab, 'renderTestsTab must be locatable');
  assert.ok(/regressScriptAvailable/.test(tab[0]), 'J3: renderTestsTab must consult regressScriptAvailable');
  assert.ok(/disabled/.test(tab[0]), 'J3: renderTestsTab must disable submit button when script unavailable');
});

// 契约：删除对话框打开时冻结 {policy 列表, revision} 快照，确认回调以快照列表+快照 revision 调用
//   updatePolicy（第三参）；updatePolicy 仅在第三参非空时写入 body.revision（未传时沿用页面快照，兼容直加路径）。
check('policy-delete-dialog-snapshot-revision-j8', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui-client.html', import.meta.url)), 'utf8');
  const upd = /async function updatePolicy\(customAllow, customDeny, revision\) \{[\s\S]*?\n {4}\}/.exec(src);
  assert.ok(upd, 'J8: updatePolicy must accept third parameter revision');
  assert.ok(/typeof revision === 'string'/.test(upd[0]), 'J8: updatePolicy must use the revision parameter when non-empty');
  assert.ok(/body\.revision/.test(upd[0]), 'J8: updatePolicy must still write body.revision');
  for (const name of ['removeWhitelist', 'removeBlacklist']) {
    const block = new RegExp('function ' + name + '\\(p, cmd\\) \\{[\\s\\S]*?\\n {4}\\}').exec(src);
    assert.ok(block, name + ' must be locatable');
    const confirm = /onConfirm: function \(\) \{([\s\S]*?)\n {8}\}/.exec(block[0]);
    assert.ok(confirm, name + ': onConfirm must be locatable');
    assert.ok(!/state\.policyRevision/.test(confirm[1]),
      name + ': confirm callback must not read live global state.policyRevision at submit time');
    assert.ok(/updatePolicy\([^\n]*,\s*snapshotRevision\s*\)/.test(confirm[1]),
      name + ': confirm callback must pass frozen snapshot revision as third arg to updatePolicy: ' + confirm[1]);
  }
});

// =========================================================================
// 回归面（webui 缺陷修复自测）
// =========================================================================

// —— e2e 共用助手：隔离 HOME + 动态端口 + 真实 HTTP（webui 子进程级自测） ——
const webuiHelpers = (() => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const httpx = require('node:http');
  const { spawn } = require('node:child_process');
  const WEBUI = require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cleanEnv = () => {
    const e = {};
    for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) e[k] = process.env[k];
    return e;
  };
  const freePort = () => new Promise((resolve, reject) => {
    const s = httpx.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
  const request = (port, method, p, token, body) => new Promise((resolve, reject) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = httpx.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, json: j, raw: buf }); });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('webui-selftest-request-timeout')));
    req.end(body);
  });
  const spawnWebui = (env) => spawn(process.execPath, [WEBUI], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const waitForReady = async (port) => {
    for (let i = 0; i < 120; i += 1) {
      try { const r = await request(port, 'GET', '/api/status', null); if (r.status === 200) return true; } catch { /* 尚未监听 */ }
      await sleep(150);
    }
    return false;
  };
  const readAdminToken = (kiloDir) => require('node:fs').readFileSync(pathx.join(kiloDir, 'webui-token.txt'), 'utf8').trim();
  return { fsx, osx, pathx, WEBUI, sleep, cleanEnv, freePort, request, spawnWebui, waitForReady, readAdminToken };
})();

// 契约：forgetRegressJob 必须以 jobId 条件删除共享恢复键——跨标签页交错时键已被另一
// （更新）作业覆写，本作业迟到的终报不得删除他作业的恢复指针（否则刷新后他作业不可续追）；
// 键仍属本作业时照常删除；state.regressJobId 无条件清空。
// 行为级：从 webui-client.html 源码逐字提取函数体，注入 mock localStorage/state 后真实调用。
check('client-forget-regress-job-conditional-key-f69', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui-client.html', import.meta.url)), 'utf8');
  const m = /function forgetRegressJob\(jobId\) \{[\s\S]*?\n {4}\}/.exec(src);
  assert.ok(m, 'F69: forgetRegressJob must take a jobId parameter');
  assert.ok(/result\.job \|\| result\.notFound\) forgetRegressJob\(jobId\)/.test(src),
    'F69: call site must pass the followed job id into forgetRegressJob(jobId)');
  const mkStore = (initial) => {
    const map = new Map();
    if (initial !== undefined) map.set('pg_regress_job_id', initial);
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); },
    };
  };
  const call = (store, state) => {
    const factory = new Function('localStorage', 'REGRESS_JOB_KEY', 'state', 'return (' + m[0] + '\n)');
    return factory(store, 'pg_regress_job_id', state);
  };
  // ① 键已被他标签页的 J2 覆写：J1 迟到终报 → 清空本标签页 state，但共享键必须保留 J2。
  {
    const store = mkStore('J2');
    const state = { regressJobId: 'J1' };
    call(store, state)('J1');
    assert.equal(state.regressJobId, null, 'F69: state.regressJobId must clear unconditionally');
    assert.equal(store.getItem('pg_regress_job_id'), 'J2', 'F69: foreign jobId must not delete the shared restore pointer');
  }
  // ② 键仍属本作业 J2：照常删除。
  {
    const store = mkStore('J2');
    const state = { regressJobId: 'J2' };
    call(store, state)('J2');
    assert.equal(state.regressJobId, null, 'F69: state cleared on matching path');
    assert.equal(store.getItem('pg_regress_job_id'), null, 'F69: matching jobId must remove the pointer');
  }
  // ③ 无参/空 jobId 调用（缺参防回归）：不得删除共享键。
  {
    const store = mkStore('J2');
    const state = { regressJobId: 'J2' };
    call(store, state)();
    assert.equal(store.getItem('pg_regress_job_id'), 'J2', 'F69: unknown jobId must not delete the shared key');
  }
  // ④ 键不存在时也照常清空 state（不误删即已无键）。
  {
    const store = mkStore(undefined);
    const state = { regressJobId: 'J3' };
    call(store, state)('J3');
    assert.equal(state.regressJobId, null);
    assert.equal(store.getItem('pg_regress_job_id'), null);
  }
});

// 契约：close 信号收敛提为纯三分支函数 settleOnClose——
//  (0,null,null)→done/0；(null,'SIGTERM')→done/1 且 signal 随快照落盘；
//  无 code 无 signal 的极端 close 也收敛为整数退出码（followJob 的 Number.isInteger(exitCode)
//  闸要求终态快照恒有整数退出码，否则归档终态报告不可显示）。接线：close 回调必须读
//  (code, signal) 双参；完成簿归档快照必须增补 signal 字段。
check('settle-on-close-signal-branches-f72', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function settleOnClose\(code, signal\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'F72: webui.js must define settleOnClose(code, signal)');
  const settle = new Function('return (' + m[0] + '\n)')();
  const a = settle(0, null);
  assert.deepEqual([a.status, a.exitCode, a.signal], ['done', 0, null], 'normal exit must keep done/code');
  const b = settle(null, 'SIGTERM');
  assert.deepEqual([b.status, b.exitCode, b.signal], ['done', 1, 'SIGTERM'],
    'signal-terminated close must settle to done/1 with signal preserved');
  assert.ok(typeof b.note === 'string' && b.note.length > 0, 'F72: signal branch must carry a stderr note');
  const c = settle(null, null);
  assert.ok(Number.isInteger(c.exitCode), 'F72: terminal snapshot must always carry an integer exit code');
  // 接线断言：close 双参 + 完成簿含 signal
  assert.ok(/child\.on\('close', \(code, signal\)/.test(src), "F72: close handler must receive (code, signal)");
  assert.ok(/signal: job\.signal/.test(src), 'F72: archiveCompletedJob snapshot must include signal');
  // 链路契约：exitCode 为整数的信号形态快照必须能被 followJob 判为最终报告 {job}。
  const { followJob } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  const archived = { status: 'error', exitCode: 1, signal: 'SIGKILL', stdout: '', stderr: '' };
  return followJob(
    async () => ({ ok: true, status: 200, json: async () => archived }),
    async () => {}, () => true
  ).then((r) => {
    assert.deepEqual(r, { job: archived }, 'F72: archived signal snapshot must be consumable as final {job} report');
  });
});

// 契约：凭证初始化自愈——首轮 openSync/write 之间崩溃留下的 0 字节/损坏 token 残件
//   不得造成后续每次重启 exit 5 死路（初始化失败后重启可重新初始化）；无效残件被改名隔离
//   可审计；有效凭证复用与重启复用同一凭证的既有语义不变；并发双实例绝不落入 exit 5。
check('webui-token-invalid-residue-self-heal-f73', async () => {
  const { fsx, osx, pathx, sleep, cleanEnv, freePort, spawnWebui, waitForReady, readAdminToken } = webuiHelpers;
  const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'token-f73-'));
  const isoHome = pathx.join(root, 'home');
  const kiloDir = pathx.join(isoHome, '.config', 'kilo');
  fsx.mkdirSync(kiloDir, { recursive: true });
  const tokenFile = pathx.join(kiloDir, 'webui-token.txt');
  const children = [];
  const spawnIn = (port) => {
    const c = spawnWebui(Object.assign(cleanEnv(), { USERPROFILE: isoHome, HOME: isoHome, MCP_WEBUI_PORT: String(port) }));
    c.stderr.resume();
    children.push(c);
    return c;
  };
  try {
    // ① 0 字节残件（openSync 与 write 之间崩溃形态）：重启必须自愈发布、监听成功。
    fsx.writeFileSync(tokenFile, '', 'utf8');
    const p1 = await freePort();
    let exit1 = null;
    let err1 = '';
    const child1 = spawnIn(p1);
    child1.on('exit', (code) => { exit1 = code; });
    child1.stderr.on('data', (d) => { err1 += d.toString(); });
    const ready1 = await waitForReady(p1);
    assert.ok(ready1 && exit1 === null,
      'F73: 0-byte residue must self-heal and start, not exit 5, ready=' + ready1 + ' exit=' + exit1 + ' stderr=' + err1.slice(0, 200));
    const tok1 = readAdminToken(kiloDir);
    assert.ok(/^[0-9a-f]{64}$/.test(tok1), 'F73: valid token must be published after self-heal');
    const aside = fsx.readdirSync(kiloDir).filter((f) => f.startsWith('webui-token.txt.invalid-'));
    assert.ok(aside.length >= 1, 'F73: invalid residue must be renamed aside (auditable, never overwritten)');
    // ② 重启复用：同一凭证（复用优先语义不变）。
    try { child1.kill(); } catch { /* 已退出 */ }
    for (let i = 0; i < 40 && exit1 === null; i += 1) await sleep(100);
    const p2 = await freePort();
    let exit2 = null;
    const child2 = spawnIn(p2);
    child2.on('exit', (code) => { exit2 = code; });
    const ready2 = await waitForReady(p2);
    assert.ok(ready2 && exit2 === null, 'F73: second start must also succeed, exit=' + exit2);
    assert.equal(readAdminToken(kiloDir), tok1, 'F73: restart must reuse the same valid credential');
    try { child2.kill(); } catch { /* 已退出 */ }
    for (let i = 0; i < 40 && exit2 === null; i += 1) await sleep(100);
    // ③ 并发双实例（50ms 间隔、同端口、非空损坏残件）：绝不落入 exit 5 死路，
    //    最终凭证文件收敛为唯一有效 64-hex 凭证。
    fsx.writeFileSync(tokenFile, 'corrupted-not-a-token', 'utf8');
    const p3 = await freePort();
    const env3 = Object.assign(cleanEnv(), { USERPROFILE: isoHome, HOME: isoHome, MCP_WEBUI_PORT: String(p3) });
    const childA = spawnWebui(env3); childA.stderr.resume(); children.push(childA);
    await sleep(50);
    const childB = spawnWebui(env3); childB.stderr.resume(); children.push(childB);
    let exitA = null;
    let exitB = null;
    childA.on('exit', (code) => { exitA = code; });
    childB.on('exit', (code) => { exitB = code; });
    const ready3 = await waitForReady(p3);
    for (let i = 0; i < 60 && (exitA === null && exitB === null); i += 1) await sleep(100);
    await sleep(300);  // 等待迟到退出事件
    assert.ok(ready3, 'F73 concurrent: at least one instance must reach listen');
    assert.notEqual(exitA, 5, 'F73 concurrent: instance A must not take the exit-5 dead path');
    assert.notEqual(exitB, 5, 'F73 concurrent: instance B must not take the exit-5 dead path');
    assert.ok(/^[0-9a-f]{64}$/.test(readAdminToken(kiloDir)), 'F73 concurrent: final credential file must be a valid 64-hex token');
  } finally {
    for (const c of children) { try { c.kill(); } catch { /* 已退出 */ } }
    await sleep(300);
    for (const c of children) { try { c.kill('SIGKILL'); } catch { /* 已退出 */ } }
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// 契约（静态接线）：期限触发先置非终态 'stopping'，POST 单例守卫覆盖 running||stopping；
//   超时与脚本入口均有测试 harness 注入缝。同时充当行为用例的红线闸——未实现注入缝时
//   绝不以默认路径实拉数分钟量级的生产回归脚本。
check('regress-stopping-wiring-f74', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  assert.ok(/MCP_WEBUI_REGRESS_SCRIPT/.test(src), 'F74: harness script injection seam must exist');
  assert.ok(/MCP_WEBUI_REGRESS_TIMEOUT_MS/.test(src), 'F74: timeout injection seam must exist');
  assert.ok(/regressJob\.status = 'stopping'/.test(src), 'F74: deadline must enter non-terminal stopping first');
  assert.ok(/'running' \|\| regressJob\.status === 'stopping'/.test(src),
    'F74: POST singleton guard must cover running || stopping');
  assert.ok(/verifyKillTree|taskkill/.test(src), 'F74: win32 must kill the whole process tree, not just the direct child');
});

// 契约（行为级）：注入合成回归脚本（直子挂起＋派生一个孙进程）——短超时触发后：
//   running/stopping 期间 POST 一律 409（不叠新作业）；close 收敛后终态 error 且 exitCode
//   为整数（followJob 闸可消费）、期限注记可见；孙进程被整树终止真正杀死（旧码 child.kill
//   只杀直子 → 孙进程存活 → 此处红）；终态后可再次启动新作业。
check('regress-timeout-tree-kill-and-stopping-guard-f74', async () => {
  const { fsx, osx, pathx, sleep, cleanEnv, freePort, request, spawnWebui, waitForReady, readAdminToken } = webuiHelpers;
  const src0 = fsx.readFileSync(webuiHelpers.WEBUI, 'utf8');
  assert.ok(/MCP_WEBUI_REGRESS_SCRIPT/.test(src0) && /MCP_WEBUI_REGRESS_TIMEOUT_MS/.test(src0),
    'F74 precondition: harness injection seams must exist before spawning');
  const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'regress-f74-'));
  const isoHome = pathx.join(root, 'home');
  const scriptPath = pathx.join(root, 'hang-with-grandchild.cjs');
  fsx.writeFileSync(scriptPath, [
    '// harness：直子挂起＋派生一个孙进程（验证期限整树终止覆盖后代）',
    "const { spawn } = require('node:child_process');",
    "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000);'], { stdio: 'inherit' });",
    "process.stdout.write('GC_PID:' + gc.pid + '\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n'), 'utf8');
  const port = await freePort();
  const env = Object.assign(cleanEnv(), {
    USERPROFILE: isoHome, HOME: isoHome,
    MCP_WEBUI_PORT: String(port),
    MCP_WEBUI_REGRESS_SCRIPT: scriptPath,
    MCP_WEBUI_REGRESS_TIMEOUT_MS: '2000',
  });
  const child = spawnWebui(env);
  let childErr = '';
  child.stderr.on('data', (d) => { childErr += d.toString(); });
  const { spawnSync } = require('node:child_process');
  const knownOrphanPids = new Set();
  try {
    assert.ok(await waitForReady(port), 'webui must become ready: ' + childErr.slice(0, 300));
    const token = readAdminToken(pathx.join(isoHome, '.config', 'kilo'));
    const started = await request(port, 'POST', '/api/run-regress', token);
    assert.equal(started.status, 202, 'POST run-regress must be accepted: ' + started.raw.slice(0, 200));
    const jobId = started.json.jobId;

    let gcPid = null;
    let sawRunning409 = false;
    let sawStopping409 = false;
    let raceJobId = null;  // 观察窗竞态合法替换出的新作业（见 stopping 分支的竞态容忍说明）
    let snap = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const r = await request(port, 'GET', '/api/run-regress/' + jobId, token);
      snap = r.json;
      if (!gcPid && snap && typeof snap.stdout === 'string' && snap.stdout.includes('GC_PID:')) {
        gcPid = parseInt(snap.stdout.split('GC_PID:')[1].split(/\s/)[0], 10);
        if (gcPid > 0) knownOrphanPids.add(gcPid);
      }
      if (snap && (snap.status === 'done' || snap.status === 'error')) break;
      if (snap && snap.status === 'running' && !sawRunning409) {
        const p = await request(port, 'POST', '/api/run-regress', token);
        assert.equal(p.status, 409, 'running job must reject a second POST with 409');
        sawRunning409 = true;
      }
      if (snap && snap.status === 'stopping' && !sawStopping409) {
        // stopping＝已发终止但直子未死透：后代可能仍在跑，此窗口内 POST 必须同样 409。
        // 竞态容忍：终止动作（taskkill）阻塞服务事件循环，close 可能在「观察（GET）之后、
        // POST 抵达之前」收敛为终态——此时 202 是原作业终态之后合法启动新作业的形态，
        // 真实不变量（无两个非终态作业并存）以「原 jobId 必须取回终态归档快照」复核；
        // 无条件断言 409 会把这一合法竞态判成假红。竞态产生的作业由尾段等待收敛。
        const p = await request(port, 'POST', '/api/run-regress', token);
        if (p.status === 409) {
          sawStopping409 = true;
        } else {
          assert.equal(p.status, 202,
            'POST at observed stopping must be 409 or legitimately-replaced 202, got ' + p.status + ' ' + p.raw.slice(0, 120));
          const archived = await request(port, 'GET', '/api/run-regress/' + jobId, token);
          assert.ok(archived.json && (archived.json.status === 'error' || archived.json.status === 'done') && Number.isInteger(archived.json.exitCode),
            '202 in this window requires the original job to have terminalized before replacement: ' + JSON.stringify(archived.json).slice(0, 200));
          raceJobId = p.json && p.json.jobId;
          sawStopping409 = true;
        }
      }
      await sleep(100);
    }
    assert.ok(snap, 'F74: regression snapshot must be observable');
    assert.equal(snap.status, 'error', 'timeout job must settle to error: ' + JSON.stringify(snap.status));
    assert.ok(Number.isInteger(snap.exitCode),
      'F72/F74: timeout terminal snapshot must carry an integer exit code (followJob gate)');
    assert.ok(String(snap.stderr || '').includes('时限'), 'timeout note must be visible in stderr');
    assert.ok(sawRunning409, 'singleton guard must have rejected a second POST while running');
    assert.ok(gcPid > 0, 'grandchild pid must be observable from snapshot stdout');
    // 孙进程必须已被整树终止杀死（win32 taskkill /T /F；旧码仅杀直子 → 孙进程存活 → 红）。
    let gcDead = false;
    for (let i = 0; i < 50 && !gcDead; i += 1) {
      try { process.kill(gcPid, 0); } catch (e) {
        if (e && e.code === 'ESRCH') { gcDead = true; break; }
      }
      await sleep(100);
    }
    assert.ok(gcDead, 'F74: grandchild must be dead after tree kill (observed ESRCH within 5s)');
    // 终态后可再次启动（守卫不因 stopping/error 卡死）。竞态容忍路径下，竞态替换出的
    // 作业本身已证明「可再次启动」，不再叠加 POST；其进程树同样要等收敛避免残留。
    let secondJobId = raceJobId;
    if (!secondJobId) {
      const second = await request(port, 'POST', '/api/run-regress', token);
      assert.equal(second.status, 202, 'a new job must be startable after terminal state: ' + second.raw.slice(0, 200));
      assert.notEqual(second.json.jobId, jobId, 'new job must get a fresh jobId');
      secondJobId = second.json.jobId;
    } else {
      assert.notEqual(secondJobId, jobId, 'race-replacement job must be a fresh job');
    }
    // 第二/竞态作业同样走 2s 期限（其进程树由本服务的期限逻辑清理），等其收敛避免残留。
    const t1 = Date.now();
    let secondSettled = false;
    while (Date.now() - t1 < 20000) {
      const r = await request(port, 'GET', '/api/run-regress/' + secondJobId, token);
      const s = r.json;
      if (s && !secondSettled && s.stdout && s.stdout.includes('GC_PID:')) {
        const pid = parseInt(s.stdout.split('GC_PID:')[1].split(/\s/)[0], 10);
        if (pid > 0) knownOrphanPids.add(pid);
      }
      if (s && (s.status === 'done' || s.status === 'error')) { secondSettled = true; break; }
      await sleep(100);
    }
    assert.ok(secondSettled, 'second (timeout) job must also settle via the deadline mechanism');
  } finally {
    // 无论成败：先以进程树终止清扫 webui 及其派生（win32），再兜底处理已知孤儿 pid。
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGKILL');
    } catch { /* 已退出 */ }
    for (const pid of knownOrphanPids) {
      try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    await sleep(300);
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// （单元）：/api/status 审计统计读侧偏移增量计数——首调全量重算、后续仅读新增字节
//   （工作量 O(新增量)，二次调用不得全量重读）；计数与逐行 split oracle 逐字一致；
//   无尾换行残尾按原语义计 1 条；截断与 ino 变化触发一次全量重算。
check('audit-count-incremental-cache-f75', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function countAuditRecordsCached\(fsImpl, filePath, cache\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'F75: webui.js must define countAuditRecordsCached(fsImpl, filePath, cache)');
  assert.ok(/countAuditRecordsCached\(fs, governor\.AUDIT_LOG_FILE, AUDIT_COUNT_CACHE\)/.test(src),
    'F75: /api/status must be wired to the incremental counter');
  const statusIdx = src.indexOf("pathname === '/api/status'");
  const policyIdx = src.indexOf("pathname === '/api/policy'", statusIdx);
  assert.ok(statusIdx !== -1 && policyIdx > statusIdx);
  assert.ok(!src.slice(statusIdx, policyIdx).includes('readFileSync'),
    'F75: /api/status must no longer read the whole audit file synchronously');
  const count = new Function('return (' + m[0] + '\n)')();  // 求值为函数本体（Buffer 走全局）
  const naive = (text) => text.split(/\r?\n/).filter((l) => l.trim() !== '').length;
  const mkEnv = () => {
    let content = Buffer.from('', 'utf8');
    const stats = { ino: 1, fullReads: 0, incrBytes: 0 };
    const fakeFs = {
      statSync: () => ({ ino: stats.ino, size: content.length, isFile: () => true }),
      readFileSync: () => { stats.fullReads += 1; return content.toString('utf8'); },
      openSync: () => 7,
      readSync: (_fd, buf, off, len, pos) => {
        const n = Math.min(len, content.length - pos);
        if (n <= 0) return 0;
        content.copy(buf, off, pos, pos + n);
        stats.incrBytes += n;
        return n;
      },
      closeSync: () => {},
    };
    return { fakeFs, stats, setContent: (s) => { content = Buffer.from(s, 'utf8'); } };
  };
  const line = (i) => JSON.stringify({ session: 's', allowed: i % 2 === 0, cmd: 'cmd-' + i }) + '\n';
  const env = mkEnv();
  const cache = { ino: null, offset: 0, count: 0, tail: '' };
  let cur = '';
  for (let i = 0; i < 120; i += 1) cur += line(i);
  env.setContent(cur);
  // ① 首次：全量重算 120 条。
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 120 }, 'first call must count 120');
  assert.equal(env.stats.fullReads, 1, 'first call must full-count once');
  // ② 追加 5 条：仅读新增字节，绝不全量重读；计数与 oracle 一致。
  const appended = line(120) + line(121) + line(122) + line(123) + line(124);
  cur += appended;
  env.setContent(cur);
  const before = env.stats.incrBytes;
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 125 }, 'incremental count must be exact');
  assert.equal(env.stats.fullReads, 1, 'incremental call must not trigger any full re-read');
  assert.equal(env.stats.incrBytes - before, Buffer.byteLength(appended, 'utf8'),
    'incremental read must be O(new bytes) only');
  // ③ 无新增字节：不重读、计数不变。
  const before2 = env.stats.incrBytes;
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 125 });
  assert.equal(env.stats.incrBytes, before2, 'no new bytes must not re-read');
  // ④ 无尾换行残尾：按原逐行 split 语义计 1 条（125 条完整行 + 残尾 1 = 126）。
  cur += '{"partial":1}';
  env.setContent(cur);
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 126 }, 'unterminated tail must count as one record');
  assert.equal(count(env.fakeFs, 'audit.jsonl', cache).count, naive(cur), 'count must equal per-line split oracle');
  cur += '\n' + line(200);
  env.setContent(cur);
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: naive(cur) }, 'completed tail plus new line');
  // ⑤ 截断（写小了）：触发一次全量重算。
  cur = line(1) + line(2) + line(3);
  env.setContent(cur);
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 3 }, 'truncation must full-recount');
  assert.equal(env.stats.fullReads, 2, 'truncation must trigger exactly one full re-read');
  // ⑥ ino 变化（轮转换新文件）：再次全量重算。
  env.stats.ino = 2;
  assert.deepEqual(count(env.fakeFs, 'audit.jsonl', cache), { exists: true, count: 3 });
  assert.equal(env.stats.fullReads, 3, 'ino change must trigger a full re-count');
  // ⑦ 文件不存在：exists=false / count=null（原语义）。
  env.setContent('');
  env.stats.ino = 3;
  const goneFs = Object.assign({}, env.fakeFs, { statSync: () => { const e = new Error('no'); e.code = 'ENOENT'; throw e; } });
  assert.deepEqual(count(goneFs, 'audit.jsonl', { ino: null, offset: 0, count: 0, tail: '' }), { exists: false, count: null });
});

// （集成）：真实 webui 子进程 + 隔离 HOME —— /api/status 的 auditRecordCount 对
//   种子流水计数正确；追加记录后下一轮询反映增量；截断后反映重算，全程无全量重读语义破坏。
check('api-status-audit-count-live-f75', async () => {
  const { fsx, osx, pathx, sleep, cleanEnv, freePort, request, spawnWebui, waitForReady } = webuiHelpers;
  const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'audit-f75-'));
  const isoHome = pathx.join(root, 'home');
  const kiloDir = pathx.join(isoHome, '.config', 'kilo');
  fsx.mkdirSync(kiloDir, { recursive: true });
  const auditFile = pathx.join(kiloDir, 'governor-audit.jsonl');
  const line = (i) => JSON.stringify({ timestamp: 't' + i, cmd: 'cmd-' + i, allowed: true }) + '\n';
  let seed = '';
  for (let i = 0; i < 130; i += 1) seed += line(i);
  fsx.writeFileSync(auditFile, seed, 'utf8');
  const port = await freePort();
  const child = spawnWebui(Object.assign(cleanEnv(), { USERPROFILE: isoHome, HOME: isoHome, MCP_WEBUI_PORT: String(port) }));
  child.stderr.resume();
  try {
    assert.ok(await waitForReady(port), 'webui must become ready');
    let r = await request(port, 'GET', '/api/status', null);
    assert.equal(r.json.auditFileExists, true, 'audit file must be detected');
    assert.equal(r.json.auditRecordCount, 130, 'seeded 130 records must be counted exactly');
    // 追加 3 条 → 下一轮询反映 133（增量路径，不破坏计数）。
    fsx.appendFileSync(auditFile, line(130) + line(131) + line(132), 'utf8');
    let got = 0;
    for (let i = 0; i < 40 && got !== 133; i += 1) {
      r = await request(port, 'GET', '/api/status', null);
      got = r.json.auditRecordCount;
      if (got !== 133) await sleep(120);
    }
    assert.equal(got, 133, 'appended records must be reflected incrementally');
    // 截断（写小）→ 重算为 5。
    fsx.writeFileSync(auditFile, line(1) + line(2) + line(3) + line(4) + line(5), 'utf8');
    let got2 = 0;
    for (let i = 0; i < 40 && got2 !== 5; i += 1) {
      r = await request(port, 'GET', '/api/status', null);
      got2 = r.json.auditRecordCount;
      if (got2 !== 5) await sleep(120);
    }
    assert.equal(got2, 5, 'truncated file must recount without stale cache');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    await sleep(200);
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

// =========================================================================
//  webui 对抗审查修复回归面（stopping 态跟踪 / 凭证降级写竞态 / 残件清扫 / 兜底二次杀树）
// =========================================================================

// 修复项 1：'stopping'＝期限兜底已发起树终止、等待后代收队的非终态中间态。客户端 1s 轮询下
// stopping 可持续多个轮次；若不计入进行中（重置连续失败票数），>3s 即误报「无法读取作业
// 状态」并在终态到来之前弃追。红线：连续多轮 stopping 不得累积失败票、不得落 message 分支。
check('follow-job-treats-stopping-as-in-progress', async () => {
  const { followJob } = require(require('node:url').fileURLToPath(new URL('../webui-state.js', import.meta.url)));
  let calls = 0;
  const stopping = { status: 'stopping', exitCode: null };
  const terminal = { status: 'error', exitCode: 1 };
  const result = await followJob(async () => {
    calls += 1;
    const job = calls <= 5 ? stopping : terminal;  // 5 轮 stopping（远超 3 次失败阈值）后收敛终态
    return { ok: true, status: 200, json: async () => job };
  }, async () => {}, () => true);
  assert.deepEqual(result, { job: terminal },
    'stopping must be treated as in-progress until terminal state: ' + JSON.stringify(result));
  assert.equal(calls, 6, 'must keep polling through stopping rounds');
});

// 修复项 2：linkSync 不可用（EPERM/ENOSYS）降级 wx 直写正名的路径缺少 EEXIST 对称处理——
//   竞者恰在此刻发布时直接落启动终止死路（exit 5），而硬链接路径同场景是回读复用竞者凭证。
//   行为级：从 webui.js 逐字提取 ensureTokenFile，注入假 fs（linkSync 抛 EPERM、竞者在
//   降级写之前已发布有效凭证）真实调用；同时以正常硬链接路径作对照。
check('token-fallback-write-eexist-reuses-valid-rival', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function ensureTokenFile\(filePath, label\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'token init function must be locatable');
  const cryptox = require('node:crypto');
  const mkEnsure = (fakeFs, exitSpy) => new Function(
    'fs', 'crypto', 'TOKEN_VALID_RE', 'process', 'return (' + m[0] + '\n)',
  )(fakeFs, cryptox, /^[0-9a-f]{64}$/, exitSpy);
  const rival = 'f'.repeat(64);
  const tokenFile = 'C:\\iso\\home\\.config\\kilo\\webui-token.txt';
  // ① 硬链接不可用＋竞者刚发布：降级写必须撞 EEXIST 后回读复用竞者凭证，不得启动终止。
  {
    const tmpStore = new Map();
    const state = { published: false };
    const fakeFs = {
      readFileSync: (p) => {
        if (p === tokenFile) {
          if (!state.published) { const e = new Error('nf'); e.code = 'ENOENT'; throw e; }
          return rival;
        }
        if (!tmpStore.has(String(p))) { const e = new Error('nf'); e.code = 'ENOENT'; throw e; }
        return tmpStore.get(String(p));
      },
      writeFileSync: (p, data, opt) => {
        const key = String(p);
        if (opt && opt.flag === 'wx' && (key === tokenFile ? state.published : tmpStore.has(key))) {
          const e = new Error('exists'); e.code = 'EEXIST'; throw e;
        }
        if (key === tokenFile) state.published = true; else tmpStore.set(key, String(data));
      },
      linkSync: (s, d) => {
        if (String(d) === tokenFile) {
          // 硬链接不可用：模拟竞者在直写前一刻发布了凭证，再抛 EPERM（文件系统不支持）。
          state.published = true;
          const e = new Error('perm'); e.code = 'EPERM'; throw e;
        }
        tmpStore.set(String(d), tmpStore.get(String(s)));
      },
      renameSync: () => {},
      unlinkSync: (p) => { tmpStore.delete(String(p)); },
    };
    const exitSentinel = new Error('exit-sentinel');
    const exitSpy = { stderr: { write: () => {} }, exit: () => { throw exitSentinel; } };
    let result = null;
    let exitedWith = null;
    try { result = mkEnsure(fakeFs, exitSpy)(tokenFile, 'Admin Token'); }
    catch (e) { if (e !== exitSentinel) throw e; exitedWith = 5; }
    assert.equal(exitedWith, null,
      'EEXIST after hardlink failure must not take the exit-5 dead path while a valid rival is published');
    assert.equal(result, rival, 'must reuse the rival published credential byte-for-byte');
    assert.equal(tmpStore.size, 0, 'this round temp residue must be cleaned on the reuse path');
  }
  // ② 对照：硬链接可用路径行为不变——原子发布后回读有效凭证。
  {
    const files = new Map();
    const fakeFs = {
      readFileSync: (p) => {
        if (!files.has(String(p))) { const e = new Error('nf'); e.code = 'ENOENT'; throw e; }
        return files.get(String(p));
      },
      writeFileSync: (p, data, opt) => {
        if (opt && opt.flag === 'wx' && files.has(String(p))) { const e = new Error('exists'); e.code = 'EEXIST'; throw e; }
        files.set(String(p), String(data));
      },
      linkSync: (s, d) => {
        if (files.has(String(d))) { const e = new Error('exists'); e.code = 'EEXIST'; throw e; }
        files.set(String(d), files.get(String(s)));
      },
      renameSync: () => {},
      unlinkSync: (p) => { files.delete(String(p)); },
    };
    const exitSpy = { stderr: { write: () => {} }, exit: () => { throw new Error('unexpected exit'); } };
    const r = mkEnsure(fakeFs, exitSpy)(tokenFile, 'Admin Token');
    assert.ok(/^[0-9a-f]{64}$/.test(r), 'hardlink control must publish a valid hex credential');
    assert.equal(files.get(tokenFile), r);
    assert.ok(![...files.keys()].some((kk) => kk.startsWith(tokenFile + '.tmp-')),
      'control path must leave no tmp residue');
  }
});

// 修复项 3：无效改名残件与崩溃临时件此前没有任何回收路径，目录单调增长。有界清扫：每族
// （.invalid- / .tmp-）按 mtime 只保留最近 N 个，其余删除；清扫全程尽力而为、失败吞错，
// 绝不影响凭证主流程。行为级：真实临时目录＋提取函数体注入真实 fs 调用。
check('token-residue-bounded-prune', () => {
  const fsx = require('node:fs');
  const osx = require('node:os');
  const pathx = require('node:path');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /function pruneTokenResidues\([\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'webui.js must define pruneTokenResidues for bounded residue cleanup');
  const prune = new Function('path', 'return (' + m[0] + '\n)')(pathx);
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'token-prune-'));
  try {
    // 预置 7 个 .invalid 残件（mtime 递增，可判定保留者）＋2 个 .tmp 残件＋1 个正名凭证＋1 个无关文件。
    const names = [];
    for (let i = 0; i < 7; i += 1) {
      const name = pathx.join(dir, 'webui-token.txt.invalid-' + String(i).padStart(2, '0'));
      fsx.writeFileSync(name, 'residue', 'utf8');
      const t = new Date(Date.now() - (7 - i) * 1000);
      fsx.utimesSync(name, t, t);
      names.push(name);
    }
    for (let i = 0; i < 2; i += 1) {
      const name = pathx.join(dir, 'webui-token.txt.tmp-x' + i);
      fsx.writeFileSync(name, 'tmp', 'utf8');
      const t = new Date(Date.now() - (2 - i) * 1000);
      fsx.utimesSync(name, t, t);
    }
    const tokenFile = pathx.join(dir, 'webui-token.txt');
    const valid = 'a'.repeat(64);
    fsx.writeFileSync(tokenFile, valid, 'utf8');
    const unrelated = pathx.join(dir, 'governor-policy.json');
    fsx.writeFileSync(unrelated, '{}', 'utf8');
    prune(fsx, dir, 'webui-token.txt', 5);
    const left = fsx.readdirSync(dir);
    const invalidLeft = left.filter((f) => f.startsWith('webui-token.txt.invalid-'));
    const tmpLeft = left.filter((f) => f.startsWith('webui-token.txt.tmp-'));
    assert.ok(invalidLeft.length <= 5, 'invalid residue must be bounded to kept count, left=' + invalidLeft.length);
    assert.ok(tmpLeft.length <= 5, 'tmp residue must be bounded to kept count, left=' + tmpLeft.length);
    assert.ok(invalidLeft.includes('webui-token.txt.invalid-06'), 'newest residue must be kept');
    assert.ok(!invalidLeft.includes('webui-token.txt.invalid-00'), 'oldest residue must be removed');
    assert.equal(fsx.readFileSync(tokenFile, 'utf8'), valid, 'the live credential must be untouched');
    assert.ok(left.includes('governor-policy.json'), 'unrelated files must be untouched');
    // sandbox 凭证同族名（webui-sandbox-token.txt）不受本次清扫波及。
    // 清扫失败不影响主流程：目录不可读时不得抛错。
    prune(fsx, pathx.join(dir, 'no-such-dir'), 'webui-token.txt', 5);
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
  // 接线断言：两类凭证族在启动序均有清扫调用。
  assert.ok(/pruneTokenResidues\(fs, TOKEN_DIR, 'webui-token\.txt'/.test(src),
    'admin token family must be pruned at startup');
  assert.ok(/pruneTokenResidues\(fs, TOKEN_DIR, 'webui-sandbox-token\.txt'/.test(src),
    'sandbox token family must be pruned at startup');
});

// 修复项 4：兜底定时器置 error 强收敛前，若首轮树终止失败（taskkill 失败/close 不来），
// 后代可能仍泄漏；置 error 前必须再尽力杀一次树。验证层级说明：webui 为独立子进程、
// 兜底回调闭包无法从测试注入计数桩，故以结构断言钉住「二次树杀存在于兜底回调且先于置
// error」；正常路径的整树终止行为已由上方行为级用例（孙进程 ESRCH 断言）覆盖。
check('stopping-fallback-second-tree-kill-before-error', () => {
  const fsx = require('node:fs');
  const src = fsx.readFileSync(require('node:url').fileURLToPath(new URL('../webui.js', import.meta.url)), 'utf8');
  const m = /stoppingTimer = setTimeout\(\(\) => \{([\s\S]*?)\n {8}\}, STOPPING_FALLBACK_MS\)/.exec(src);
  assert.ok(m, 'stopping fallback timer callback must be locatable');
  const body = m[1];
  const killIdx = body.indexOf('verifyKillTree(');
  const errIdx = body.indexOf("regressJob.status = 'error'");
  assert.ok(killIdx !== -1,
    'fallback callback must re-issue the tree kill: first terminate may fail and leak descendants');
  assert.ok(errIdx !== -1 && killIdx < errIdx,
    'second tree kill must precede forcing the error terminal state');
});