// edit_scoped_file 原子替换权限位继承契约测试。
// 结构守卫断言（guard-present）全平台生效；POSIX 权限位动态断言仅非 win32 生效。
// 零外部依赖，仅用 node:child_process / node:fs / node:os / node:path。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'mcp', 'plan-governor.js');
const isWin = process.platform === 'win32';

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`OK   ${name}${detail ? ' ' + detail : ''}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ' ' + detail : ''}`);
  }
}

// 结构守卫（全平台）：实现必须在 rename 前以不跟随链接的方式读取既有 mode 并对临时文件 chmodSync。
// 期望值溯源：行为契约「临时文件继承既有目标权限位，lstat 失败回退默认写行为」。
// edit 的 temp+rename 收敛到 atomicReplacePath 单源 helper；该 helper 以 0600
//   私有权限创建临时文件，并在 rename 前无条件 chmod 到最终 mode（mode 为 null 时回退既有目标权限）。
//   守卫据当前真实实现更新为「0600 私有临时文件 ∩ chmodSync(tmp, finalMode) 先于 renameSync」。
const implText = fs.readFileSync(serverPath, 'utf8');
check(
  'scoped-edit-mode-inherit-guard-present',
  /existingMode = fs\.lstatSync\(g\.target\)\.mode & 0o7777/.test(implText) &&
    /atomicReplacePath\(g\.target, result, 'edit', existingMode\)/.test(implText) &&
    /writeExclusivePath\(tmp, content, 0o600\)/.test(implText) &&
    /let finalMode = mode;/.test(implText) &&
    /function atomicReplacePath\([\s\S]*?fs\.chmodSync\(tmp, finalMode\);\s*\r?\n\s*fs\.renameSync\(tmp, target\)/.test(implText),
  isWin ? '(Windows 动态 chmod 断言跳过，以结构守卫代偿)' : '',
);

// 集成测试：spawn 真实 MCP server，走 stdio JSON-RPC 调 edit_scoped_file。
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-edit-mode-'));
fs.mkdirSync(path.join(ws, '.kilo', 'plans'), { recursive: true });
const target = path.join(ws, '.kilo', 'plans', 'mode-inherit.md');
fs.writeFileSync(target, 'alpha-beta-gamma\n', 'utf8');
// 注：权限继承动态断言已参数化为 mode-fx-* 专用夹具（见下方 modeFixtures 块），
//   本文件不再承载权限初值角色（锁/内容/超时夹具继续使用）。

// 先剥离宿主 MCP_*，避免宿主注入的写档/角色/探针键污染被测 server；MCP_ROLE 仍显式置 main。
const cleanEnv = {};
for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) cleanEnv[k] = process.env[k];
const child = spawn(process.execPath, [serverPath], {
  cwd: ws,
  env: { ...cleanEnv, MCP_ROLE: 'main' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
function rpc(method, params, timeoutMs = 15000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('rpc timeout: ' + method)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mode-inherit-selftest', version: '0.0.0' } });
  const res = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'beta', newString: 'BETA', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-edit-replaces-content', !res.result?.isError && fs.readFileSync(target, 'utf8') === 'alpha-BETA-gamma\n');
  // 空参独立闸（行为契约②：空参与相同参分开报——合并文案曾把参数不可达根因藏进 identical-args）。
  //   期望值溯源＝行为契约「oldString 缺失/空串 → [scoped-edit-empty-args] 响亮拒绝且目标不动」。
  const resEmpty = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: '', newString: 'X' },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-edit-empty-args-rejected',
    !!resEmpty.result?.isError && String(resEmpty.result?.content?.[0]?.text || '').includes('[scoped-edit-empty-args]') && fs.readFileSync(target, 'utf8') === 'alpha-BETA-gamma\n');
  // 相同参闸（拆分不变量载体：红态下旧服务端合并文案恰含 identical-args 标签，本断言 green-on-add 属预期，
  //   真红载体是上一条空参断言——已在本计划行为契约②登记）。
  const resIdent = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'alpha-BETA-gamma\n', newString: 'alpha-BETA-gamma\n' },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-edit-identical-args-split-rejected',
    !!resIdent.result?.isError && String(resIdent.result?.content?.[0]?.text || '').includes('[scoped-edit-identical-args]'));

  // 权限继承动态断言参数化（POSIX）——单一 0600 夹具无法区分「正确继承初值」与
  //   「统一 chmod 0600」的错误实现（后者让 0600 用例照样通过）。夹具按初始权限位数组
  //   参数化（保留 0600 场景、新增 0640 场景），每个目标独立走一次 edit_scoped_file 原子
  //   替换，替换后权限位（mode & 0o777）与各自初值逐一比对，不硬编码单一权限值。
  //   0640 用例先 chmod 后复 stat 确认平台/文件系统实际施加了该权限位，不支持时如实
  //   SKIP 不假红；Windows mode 位声明性、动态断言不可测，按文件内既有平台分支模式
  //   （结构守卫全平台代偿）如实声明 SKIP。
  if (!isWin) {
    const modeFixtures = [
      { file: 'mode-fx-0600.md', initial: 0o600 },
      { file: 'mode-fx-0640.md', initial: 0o640 },
    ];
    for (const fx of modeFixtures) {
      const fxTarget = path.join(ws, '.kilo', 'plans', fx.file);
      const fxName = 'scoped-edit-mode-inherited-' + fx.initial.toString(8);
      fs.writeFileSync(fxTarget, 'seed-x\n', 'utf8');
      fs.chmodSync(fxTarget, fx.initial);
      const appliedInitial = fs.statSync(fxTarget).mode & 0o777;
      if (appliedInitial !== fx.initial) {
        check(fxName, true, 'SKIP 平台/文件系统不支持精确权限位（initial=' + fx.initial.toString(8) + ' actual=' + appliedInitial.toString(8) + '）');
        continue;
      }
      const resFx = await rpc('tools/call', {
        name: 'edit_scoped_file',
        arguments: { filename: fx.file, oldString: 'seed-x', newString: 'seed-X', expectedCount: 1 },
        _meta: { runtime_scope: 'subagent' },
      });
      const modeAfter = fs.statSync(fxTarget).mode & 0o777;
      // 结果判定与后文 write/reaper 成功路同口径：显式 result 在场且 isError 非 true（`!r?.isError` 在 result
      //   缺失时为 true 属假绿）；内容 + 双初值权限逐项比对，不硬编码 0600。
      check(fxName,
        !!resFx.result && resFx.result.isError !== true &&
          fs.readFileSync(fxTarget, 'utf8') === 'seed-X\n' && modeAfter === fx.initial,
        'expect=' + fx.initial.toString(8) + ' actual=' + modeAfter.toString(8) +
          (resFx.result ? '' : ' result=missing'));
    }
  } else {
    check('scoped-edit-mode-inherited-fixture-array', true, 'SKIP win32（mode 位声明性，动态权限断言不可测，已如实声明；结构守卫全平台代偿见文件头部）');
  }

  const leftovers = fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-edit-'));
  check('scoped-edit-no-tmp-left', leftovers.length === 0, leftovers.join(','));
  // 锁互斥断言（跨进程编辑互斥）：预置锁文件 → 编辑须 fail-closed 拒绝；释放后成功且无锁残留。
  const lockHold = path.join(ws, '.kilo', 'plans', '.tmp-lock-mode-inherit.md.lock');
  fs.writeFileSync(lockHold, 'held', 'utf8');
  const resLocked = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'BETA', newString: 'DELTA', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-edit-lock-held-rejected', !!resLocked.result?.isError && resLocked.result.content[0].text.includes('scoped-edit-lock-timeout'));
  fs.unlinkSync(lockHold);
  const resAfter = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'BETA', newString: 'GAMMA', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  // ④ 即时老化通道端到端回归载体：模拟"unlink 失败后已打 mtime 老化戳"的盘面态
  //   ＝ self-pid（server 子进程真实 pid，口径同 :128-130 既有用例的 child.pid 修正）+ JSON.time
  //   新鲜（time 龄项未满）+ mtime 已回拨 11000ms（utimes 生效态）→ edit 须即时成功回收且无锁残留。
  //   注：本用例在"龄满 self-pid 判陈旧"（161965d 已实现）语义下 Red 阶段即绿属预期——红灯职责
  //   由 scoped-release-failure-aging-stamp-guard 结构守卫承担，本块证明修复落点与既有回收域一致。
  const stampTarget = path.join(ws, '.kilo', 'plans', 'stamp-probe.md');
  fs.writeFileSync(stampTarget, 'stamp-p', 'utf8');
  const stampLock = path.join(ws, '.kilo', 'plans', '.tmp-lock-stamp-probe.md.lock');
  fs.writeFileSync(stampLock, JSON.stringify({ pid: child.pid, time: Date.now() }), 'utf8');
  const stampAged = new Date(Date.now() - 11000);
  fs.utimesSync(stampLock, stampAged, stampAged);
  const resStamp = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'stamp-probe.md', oldString: 'stamp-p', newString: 'stamp-P', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-release-failure-stamp-evicted',
    !resStamp.result?.isError &&
      fs.readFileSync(stampTarget, 'utf8') === 'stamp-P' &&
      fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0);
  try { fs.unlinkSync(stampLock); } catch { /* 已被回收则忽略 ENOENT */ }
  try { fs.unlinkSync(stampTarget); } catch { /* 已不存在则忽略 */ }
  check('scoped-edit-no-lock-residue', !resAfter.result?.isError && fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0);
  // 陈旧锁自愈回收断言：预置垃圾内容锁 + mtime 回拨满 LOCK_STALE_MS → 编辑须成功回收并落盘。
  const staleGarbage = path.join(ws, '.kilo', 'plans', '.tmp-lock-mode-inherit.md.lock');
  fs.writeFileSync(staleGarbage, 'held', 'utf8');
  const old = new Date(Date.now() - 11000);
  fs.utimesSync(staleGarbage, old, old);
  const resStaleGarbage = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'GAMMA', newString: 'EPSILON', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-lock-stale-garbage-evicted', !resStaleGarbage.result?.isError && fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0);
  // 无效 pid 域断言：预置 {"pid":"abc"} 锁 + mtime 回拨 → 编辑须按不可解析回收。
  const stalePidDomain = path.join(ws, '.kilo', 'plans', '.tmp-lock-mode-inherit.md.lock');
  fs.writeFileSync(stalePidDomain, JSON.stringify({ pid: 'abc', time: Date.now() - 11000 }), 'utf8');
  fs.utimesSync(stalePidDomain, old, old);
  const resPidDomain = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'mode-inherit.md', oldString: 'EPSILON', newString: 'ZETA', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-lock-pid-domain-evicted', !resPidDomain.result?.isError && fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0);
  // 回归载体（Red-Light 红灯用例）：本进程（MCP server）遗留锁 pid===server pid 且龄满
  //   → isStaleScopedLock 必须判 stale:true 并回收，杜绝 Windows 下 release 失败残留的永久孤儿锁与
  //   后续编辑 2000ms 永久超时。
  //   注：server 以子进程运行，其真实 pid 为 child.pid；本用例刻意预置 pid: child.pid 以模拟 server 自身
  //   遗留锁（计划原文写 process.pid 指 test runner 进程，与 server 不同进程，无法触发 self-pid 分支，
  //   故此处按 server 实际 pid 修正，确保 Red→Green 真实可验）。
  const selfPidTarget = path.join(ws, '.kilo', 'plans', 'selfpid.md');
  fs.writeFileSync(selfPidTarget, 'omega-pi-omega\n', 'utf8');
  const selfPidLock = path.join(ws, '.kilo', 'plans', '.tmp-lock-selfpid.md.lock');
  fs.writeFileSync(selfPidLock, JSON.stringify({ pid: child.pid, time: Date.now() - 11000 }), 'utf8');
  fs.utimesSync(selfPidLock, old, old);
  const resSelfPid = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'selfpid.md', oldString: 'pi', newString: 'PI', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-lock-self-pid-evicted',
    !resSelfPid.result?.isError &&
    fs.readFileSync(selfPidTarget, 'utf8') === 'omega-PI-omega\n' &&
    fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0);
  // 清理本用例残留（red 态下锁可能未被回收而残留孤儿锁），避免污染后续 residue 断言。
  try { fs.unlinkSync(selfPidLock); } catch { /* 已被回收则忽略 ENOENT */ }
  try { fs.unlinkSync(selfPidTarget); } catch { /* 已不存在则忽略 */ }
  // 回归夹具（回归覆盖非 Red 载体）：预置陈旧 scoped 锁 + 陈旧 reaper
  //   （pid:999999 失效 + time/mtime 龄满）→ edit_scoped_file 须成功回收且无锁/隔离件残留。
  const r1Target = path.join(ws, '.kilo', 'plans', 'r1regress.md');
  fs.writeFileSync(r1Target, 'X\n', 'utf8');
  const staleBoth = path.join(ws, '.kilo', 'plans', '.tmp-lock-r1regress.md.lock');
  fs.writeFileSync(staleBoth, JSON.stringify({ pid: 999999, time: Date.now() - 11000 }), 'utf8');
  fs.utimesSync(staleBoth, old, old);
  const staleReaper = staleBoth + '.reaper';
  fs.writeFileSync(staleReaper, JSON.stringify({ pid: 999999, time: Date.now() - 11000 }), 'utf8');
  fs.utimesSync(staleReaper, old, old);
  const resReaperOk = await rpc('tools/call', {
    name: 'edit_scoped_file',
    arguments: { filename: 'r1regress.md', oldString: 'X', newString: 'Y', expectedCount: 1 },
    _meta: { runtime_scope: 'subagent' },
  });
  // `!res?.result?.isError` 在 result 整体缺失时也为 true（假绿）；显式取 result 对象，
  //   成功条件要求 isError 明确非 true 且响应体文本在场，并追加落盘内容断言
  //   （锁回收后目标内容须真实替换为 'Y\n'——夹具初值 'X\n'，见上方 writeFileSync）。
  const rrr = resReaperOk.result;
  check('scoped-reaper-stale-recovery-regression',
    !!rrr && rrr.isError !== true && typeof rrr.content?.[0]?.text === 'string' &&
    fs.readFileSync(r1Target, 'utf8') === 'Y\n' &&
    fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-') || f.includes('.reaper') || f.includes('.stale-')).length === 0,
    'result=' + (rrr ? 'present' : 'missing') + ' content=' + (() => { try { return JSON.stringify(fs.readFileSync(r1Target, 'utf8')); } catch { return '<unreadable>'; } })());
  // write↔edit 混合并发互斥断言：预置锁 → write 须超时拒绝；正常 write 后无锁残留。
  const writeLockHold = path.join(ws, '.kilo', 'plans', '.tmp-lock-wtest.md.lock');
  fs.writeFileSync(writeLockHold, 'held', 'utf8');
  const resWriteLocked = await rpc('tools/call', {
    name: 'write_scoped_file',
    arguments: { filename: 'wtest.md', content: '# wtest' },
    _meta: { runtime_scope: 'subagent' },
  });
  check('scoped-write-lock-held-rejected', !!resWriteLocked.result?.isError && resWriteLocked.result.content[0].text.includes('scoped-write-lock-timeout'));
  fs.unlinkSync(writeLockHold);
  const resWriteOk = await rpc('tools/call', {
    name: 'write_scoped_file',
    arguments: { filename: 'wtest2.md', content: '# wtest2' },
    _meta: { runtime_scope: 'subagent' },
  });
  // write 成功路同口径加固——显式 result 对象判定 + 落盘内容断言钉住实际文件与内容
  //   （夹具 '# wtest2' 见上方 write_scoped_file 调用参数）。
  const wrr = resWriteOk.result;
  check('scoped-write-lock-released',
    !!wrr && wrr.isError !== true && typeof wrr.content?.[0]?.text === 'string' &&
    fs.readFileSync(path.join(ws, '.kilo', 'plans', 'wtest2.md'), 'utf8') === '# wtest2' &&
    fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-')).length === 0,
    'result=' + (wrr ? 'present' : 'missing'));
  // 回收失败有界性：陈旧锁可判龄但在 deadline 窗口内不可删除时，
  //   acquireScopedLock 须受 LOCK_TIMEOUT_MS 约束 fail-closed 超时拒绝，绝不无界忙轮询
  //   （stale 分支 continue 绕过 deadline 即单线程 server 永久挂死）。
  //   结构守卫全平台：acquireScopedLock 须含两处 deadline 检查（stale 回收分支 + 活锁等待分支）。
  check(
    'scoped-lock-stale-eviction-deadline-guard-present',
    (implText.match(/Date\.now\(\) - start >= LOCK_TIMEOUT_MS/g) || []).length >= 2,
    '拒收理由：stale 回收分支缺 deadline（无界忙轮询风险；本行仅在违约时属实）',
  );
  // 有界超时的契约上界冻结常量。契约来源：锁等待行为规约（锁被外部持有者占住时，
  //   edit_scoped_file 必须在「一个明示的冻结上界」内有界失败拒绝，而非无界忙轮询或缺省挂死）；
  //   冻结值 3000ms 由需求侧钉死——足以覆盖单次 RPC 往返 + 事件循环调度 + 锁重试退避粒度，
  //   又显著小于「永久挂死」量级（陈旧锁 10s 龄闸之后仍不释放即真实缺陷）。
  //   该常量不抄录实现源码字面量（实现改 100s 时本断言仍须判红才暴露超界回归）。
  //   TOLERANCE_MS=1000：事件循环调度 + Atomics.wait 唤醒粒度 + stdio 单进程往返抖动余量。
  const BOUNDED_TIMEOUT_BUDGET_MS = 3000;
  const TOLERANCE_MS = 1000;
  check(
    'scoped-edit-lock-timeout-budget-constant-valid',
    Number.isFinite(BOUNDED_TIMEOUT_BUDGET_MS) && BOUNDED_TIMEOUT_BUDGET_MS > 0 && BOUNDED_TIMEOUT_BUDGET_MS < 10000,
    '拒收理由：冻结上界常量非法（须为正且小于陈旧锁龄闸 10s，否则失去判真伪能力）',
  );
  // 实现侧 LOCK_TIMEOUT_MS 与冻结上界的一致性守卫：实现值必须 ≤ 冻结预算，
  //   否则实测 elapsed 天然超预算、动态断言失去判别力（实现回归时本行判红）。
  const lockTimeoutMatch = implText.match(/const LOCK_TIMEOUT_MS = (\d+);/);
  const LOCK_TIMEOUT_MS = lockTimeoutMatch ? Number(lockTimeoutMatch[1]) : null;
  check(
    'scoped-edit-lock-timeout-constant-parsed',
    LOCK_TIMEOUT_MS !== null && Number.isFinite(LOCK_TIMEOUT_MS) && LOCK_TIMEOUT_MS > 0
      && LOCK_TIMEOUT_MS <= BOUNDED_TIMEOUT_BUDGET_MS,
    '拒收理由：实现 LOCK_TIMEOUT_MS 缺失或超出冻结上界，有界性动态断言失去基准；当前解析值=' + LOCK_TIMEOUT_MS + ' 冻结预算=' + BOUNDED_TIMEOUT_BUDGET_MS,
  );
  // 动态夹具（win32）：以 PowerShell FileShare::Read 握住锁文件句柄 ~4 秒（允许 stat/read、按共享
  //   规则拒绝 DELETE——模拟 AV/索引器打开锁文件导致 libuv unlinkSync 报 EBUSY/EPERM），验证陈旧
  //   判定为真（mtime 龄满 + 内容不可解析）但删除受阻时仍须在 LOCK_TIMEOUT_MS 内超时拒绝。
  //   注：fs.chmodSync 0o444 只读夹具在 libuv 上无效（unlink 前自动清除 FILE_ATTRIBUTE_READONLY，
  //   实测编辑直接成功），故改用共享冲突夹具以保真实。
  if (isWin) {
    const shareLock = path.join(ws, '.kilo', 'plans', '.tmp-lock-mode-inherit.md.lock');
    const holderMarker = path.join(ws, 'holder-ready.marker');
    fs.writeFileSync(shareLock, 'held', 'utf8');
    fs.utimesSync(shareLock, old, old);
    // 就绪握手 + stdin EOF 释放：句柄打开并落 marker 后阻塞于 ReadLine，直到父进程在 RPC
    //   超时返回后关闭 stdin，随即 Dispose 句柄并退出——持锁时长从「固定 4s 睡眠」改为
    //   「恰好覆盖被测等待窗口」，既消除尾等也不缩短被测超时判据。
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$h=[System.IO.File]::Open($env:LOCK_PATH_SELFTEST,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read);try{[System.IO.File]::WriteAllText($env:MARKER_SELFTEST,'1');$null=[Console]::In.ReadLine()}finally{$h.Dispose()}`],
      { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, LOCK_PATH_SELFTEST: shareLock, MARKER_SELFTEST: holderMarker } });
    const spawnErr = await new Promise((res) => { holder.once('error', res); holder.once('spawn', () => res(null)); });
    let holderReady = false;
    if (!spawnErr) {
      const markerDeadline = Date.now() + 8000;
      while (Date.now() < markerDeadline) {
        if (fs.existsSync(holderMarker)) { holderReady = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (spawnErr || !holderReady) {
      try { if (holder.stdin) holder.stdin.end(); } catch { /* 未启动或已关闭 */ }
      try { holder.kill(); } catch { /* 未启动或已退出 */ }
      check('scoped-lock-stale-share-blocked-bounded-timeout', true, spawnErr ? 'SKIP powershell.exe 不可用（无法构造 FileShare::Read 持有夹具）' : 'SKIP 持有者就绪握手超时');
      } else {
      try {
        // 有界性计耗时——rpc() 自带 15000ms 看门狗只检测完全无响应；有界性还须证明
        //   实测 elapsed 落在冻结预算 BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS 之内（拒绝但迟到同样违规）。
        const t0 = performance.now();
        const resRo = await rpc('tools/call', {
          name: 'edit_scoped_file',
          arguments: { filename: 'mode-inherit.md', oldString: 'ZETA', newString: 'ETA', expectedCount: 1 },
          _meta: { runtime_scope: 'subagent' },
        });
        const elapsed = performance.now() - t0;
        check('scoped-lock-stale-share-blocked-bounded-timeout',
          !!resRo.result?.isError && resRo.result.content[0].text.includes('scoped-edit-lock-timeout') &&
            (LOCK_TIMEOUT_MS !== null) && elapsed <= BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS,
          'elapsed=' + elapsed.toFixed(0) + 'ms budget=' + (LOCK_TIMEOUT_MS === null ? '?' : BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS) + 'ms text=' + String(resRo.result?.content?.[0]?.text || '').slice(0, 60));
      } finally {
        // 句柄释放的精确时刻＝持有者进程退出：先关 stdin 解除 ReadLine 阻塞，再等 exit 事件；
        //   持有者挂死时 kill 兜底并再等一轮，避免僵尸进程锁死 ws 目录的 rmSync。
        const exitWait = holder.exitCode !== null
          ? Promise.resolve()
          : new Promise((res) => holder.once('exit', res));
        try { if (holder.stdin) holder.stdin.end(); } catch { /* 已关闭 */ }
        await Promise.race([exitWait, new Promise((res) => setTimeout(res, 3000))]);
        if (holder.exitCode === null) {
          try { holder.kill(); } catch { /* 已退出 */ }
          await Promise.race([exitWait, new Promise((res) => setTimeout(res, 2000))]);
        }
        try { fs.unlinkSync(shareLock); } catch { /* 清理尽力而为 */ }
      }
    }
  } else {
    // POSIX 动态复现有界超时：他进程持「活锁」（pid 存活 + time 新鲜）→ edit_scoped_file 必须有界超时拒绝，
    //   杜绝此前实现在非 Windows 上 check(...,true,...) 的假绿。锁文件路径必须与实现 scopedLockPath
    //   （mcp/plan-governor.js 锁名派生处：dirname(target)/.tmp-lock-<base>.lock）逐字一致；
    //   win32 夹具与本文件锁断言夹具同形。
    const posixLock = path.join(path.dirname(target), '.tmp-lock-' + path.basename(target) + '.lock');
    const holder = spawn(process.execPath, ['-e',
      'const fs=require("fs");const p=process.env.PLOCK;fs.writeFileSync(p,JSON.stringify({pid:process.pid,time:Date.now()}));setTimeout(()=>process.exit(0),6000);'],
      { stdio: 'ignore', env: { ...process.env, PLOCK: posixLock } });
    let ready = false;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try { const j = JSON.parse(fs.readFileSync(posixLock, 'utf8')); if (j && j.pid === holder.pid) { ready = true; break; } } catch { /* 等待持有者落锁 */ }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!ready) {
      try { holder.kill(); } catch { /* 未启动 */ }
      check('scoped-lock-stale-share-blocked-bounded-timeout', false, 'FAIL POSIX 活锁持有者未就绪，无法构造有界超时夹具');
    } else {
      try {
        // 与 win32 分支同构——rpc() 15000ms 看门狗只兜底完全无响应，
        //   有界性还须实测 elapsed ≤ 冻结预算 BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS。
        const t0 = performance.now();
        const resRo = await rpc('tools/call', {
          name: 'edit_scoped_file',
          arguments: { filename: 'mode-inherit.md', oldString: 'ZETA', newString: 'ETA', expectedCount: 1 },
          _meta: { runtime_scope: 'subagent' },
        });
        const elapsed = performance.now() - t0;
        check('scoped-lock-stale-share-blocked-bounded-timeout',
          !!resRo.result?.isError && String(resRo.result.content?.[0]?.text || '').includes('scoped-edit-lock-timeout') &&
            (LOCK_TIMEOUT_MS !== null) && elapsed <= BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS,
          'elapsed=' + elapsed.toFixed(0) + 'ms budget=' + (LOCK_TIMEOUT_MS === null ? '?' : BOUNDED_TIMEOUT_BUDGET_MS + TOLERANCE_MS) + 'ms text=' + String(resRo.result?.content?.[0]?.text || '').slice(0, 60));
      } finally {
        try { holder.kill(); } catch { /* 收尾 */ }
        try { fs.unlinkSync(posixLock); } catch { /* 清理尽力而为 */ }
      }
    }
  }
  // —— 双实例交接：A 释放 unlink 失败（持续运行）→ 墓碑对全体竞争者可见且即时判 stale
  //   （不论 pid 存活、不论龄闸满）；文件占用解除后 B（server edit 通道）可立即接手。
  //   win32-only 夹具：powershell 以 FileShare::Read|Write 握住锁文件（他人可读写、拒绝删除）
  //   —— 复现「unlink 报 EBUSY 但墓碑可写入」失败形态；A 以生产 releaseScopedLock
  //   （模块导出单源加载）走真实释放失败分支，占用解除后 B 经既有 quarantine 内容绑定回收链接手。
  if (isWin) {
    const dualTarget = path.join(ws, '.kilo', 'plans', 'dualinst.md');
    fs.writeFileSync(dualTarget, 'ALPHA\n', 'utf8');
    const dualLock = path.join(ws, '.kilo', 'plans', '.tmp-lock-dualinst.md.lock');
    const aReadyMarker = path.join(ws, 'a-ready.marker');
    const aResultMarker = path.join(ws, 'a-result.marker');
    const aGoMarker = path.join(ws, 'a-go.marker');
    fs.writeFileSync(aReadyMarker, '0', 'utf8');
    fs.writeFileSync(aResultMarker, '0', 'utf8');
    const aProc = spawn(process.execPath, ['-e', [
      "const fs=require('fs');",
      "try{",
      "const g=require(process.env.AGovServer);",
      "const a=g.acquireScopedLock(process.env.ALockPath);",
      "if (a.timeout || a.error) { fs.writeFileSync(process.env.AReadyMarker,'ACQUIRE_FAILED'); process.exit(1); }",
      "fs.writeFileSync(process.env.AReadyMarker,'1');",
      "const dl=Date.now()+60000; while(!fs.existsSync(process.env.AGoMarker)&&Date.now()<dl){const e=Date.now()+40;while(Date.now()<e){}}",
      "const r=g.releaseScopedLock(process.env.ALockPath,a.fd,a.meta,a.wroteMeta);",
      "fs.writeFileSync(process.env.AResultMarker,JSON.stringify(r));",
      "setTimeout(()=>process.exit(0),60000);",
      "}catch(err){try{require('fs').writeFileSync(process.env.AReadyMarker,'A_FAILED:'+err.message)}catch{}}",
    ].join('\n')], { stdio: 'ignore', cwd: ws, env: { ...process.env, AGovServer: serverPath, ALockPath: dualLock, AReadyMarker: aReadyMarker, AResultMarker: aResultMarker, AGoMarker: aGoMarker } });
    let aReady = false;
    {
      const dl = Date.now() + 15000;
      while (Date.now() < dl) {
        try { if (fs.readFileSync(aReadyMarker, 'utf8') !== '0') { aReady = true; break; } } catch { /* 尚未落盘 */ }
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    const holderMarker = path.join(ws, 'dual-holder.marker');
    let holder = null; let holderReady = false;
    if (aReady && fs.readFileSync(aReadyMarker, 'utf8') === '1') {
      holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$h=[System.IO.File]::Open($env:LOCK_PATH_DUAL,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,([System.IO.FileShare]::Read -bor [System.IO.FileShare]::Write));try{[System.IO.File]::WriteAllText($env:MARKER_DUAL,'1');$null=[Console]::In.ReadLine()}finally{$h.Dispose()}`],
        { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, LOCK_PATH_DUAL: dualLock, MARKER_DUAL: holderMarker } });
      const spawnErr = await new Promise((res) => { holder.once('error', () => res(true)); holder.once('spawn', () => res(false)); });
      if (!spawnErr) {
        const dl = Date.now() + 8000;
        while (Date.now() < dl) {
          if (fs.existsSync(holderMarker)) { holderReady = true; break; }
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
    if (!aReady || !holderReady) {
      try { if (holder) { try { holder.stdin.end(); } catch { /* 未启动 */ } holder.kill(); } } catch { /* 收尾 */ }
      try { aProc.kill(); } catch { /* 未启动或已退出 */ }
      for (const f of [dualTarget, dualLock, aReadyMarker, aResultMarker, aGoMarker, holderMarker]) { try { fs.unlinkSync(f); } catch { /* 不存在忽略 */ } }
      check('scoped-lock-tombstone-unlink-failure-state', false, 'FAIL I3 双实例夹具搭建失败（aReady=' + aReady + ' holderReady=' + holderReady + '）');
      check('scoped-lock-tombstone-written-on-unlink-failure', false, 'FAIL I3 双实例夹具搭建失败，墓碑落盘不可验');
      check('scoped-lock-tombstone-b-takeover-after-occupancy-release', false, 'FAIL I3 双实例夹具搭建失败，B 接手不可验');
    } else {
      try { fs.writeFileSync(aGoMarker, '1', 'utf8'); } catch { /* 写入失败下轮断言失败 */ }
      let aRes = null;
      {
        const dl = Date.now() + 12000;
        while (Date.now() < dl) {
          try { const v = fs.readFileSync(aResultMarker, 'utf8'); if (v !== '0') { aRes = JSON.parse(v); break; } } catch { /* 尚未落盘 */ }
          await new Promise((r) => setTimeout(r, 60));
        }
      }
      // 失败形态在场证明：占用态下 unlink 确实失败（released=false），本组断言才有证据力。
      check('scoped-lock-tombstone-unlink-failure-state', !!aRes && aRes.released === false && aRes.error !== 'NO_FD', JSON.stringify(aRes));
      // 墓碑落盘：生产 releaseScopedLock 失败分支须把锁内容 best-effort 改写为 released:true。
      const lockMeta = (() => { try { return JSON.parse(fs.readFileSync(dualLock, 'utf8')); } catch { return null; } })();
      check('scoped-lock-tombstone-written-on-unlink-failure', !!lockMeta && lockMeta.released === true, 'lock content=' + (() => { try { return fs.readFileSync(dualLock, 'utf8').slice(0, 120); } catch { return '<unreadable>'; } })());
      // 先解除占用（持有者进程退出＝句柄释放的精确时刻），B 须即时接手——不依赖 pid 死亡
      // 或 10s 龄闸满（A 此刻仍存活）。
      const exitWait = holder.exitCode !== null ? Promise.resolve() : new Promise((res) => holder.once('exit', res));
      try { holder.stdin.end(); } catch { /* 已关闭 */ }
      await Promise.race([exitWait, new Promise((res) => setTimeout(res, 3000))]);
      if (holder.exitCode === null) { try { holder.kill(); } catch { /* 已退出 */ } await Promise.race([exitWait, new Promise((res) => setTimeout(res, 2000))]); }
      const resB = await rpc('tools/call', {
        name: 'edit_scoped_file',
        arguments: { filename: 'dualinst.md', oldString: 'ALPHA', newString: 'BETA', expectedCount: 1 },
        _meta: { runtime_scope: 'subagent' },
      }, 20000);
      check('scoped-lock-tombstone-b-takeover-after-occupancy-release',
        !resB.result?.isError && fs.readFileSync(dualTarget, 'utf8') === 'BETA\n' && aProc.exitCode === null,
        'text=' + String(resB.result?.content?.[0]?.text || '').slice(0, 80) + ' aAlive=' + (aProc.exitCode === null));
      check('scoped-lock-tombstone-no-residue',
        fs.readdirSync(path.join(ws, '.kilo', 'plans')).filter((f) => f.startsWith('.tmp-lock-') || f.includes('.reaper') || f.includes('.stale-')).length === 0);
      try { aProc.kill(); } catch { /* 已退出 */ }
      for (const f of [dualTarget, dualLock, aReadyMarker, aResultMarker, aGoMarker, holderMarker]) { try { fs.unlinkSync(f); } catch { /* 不存在忽略 */ } }
    }
  } else {
    check('scoped-lock-tombstone-unlink-failure-state', true, 'SKIP I3 双实例夹具为 Windows FileShare 占用形态专用');
    check('scoped-lock-tombstone-written-on-unlink-failure', true, 'SKIP 同上');
    check('scoped-lock-tombstone-b-takeover-after-occupancy-release', true, 'SKIP 同上');
  }
  // 台账结构守卫（七类攻击面在实现文件中的拒绝面逐字在场）。
  check('scoped-edit-path-lock-guard-present', implText.includes('resolveScopedPlanTarget'));
  check('scoped-lock-path-domain-guard-present', implText.includes('scopedLockPath'));
  check('scoped-edit-count-guard-present', implText.includes('scoped-edit-count-guard'));
  check('scoped-edit-expected-count-domain-guard-present', implText.includes('scoped-edit-expected-count-domain'));
  check('scoped-lock-meta-domain-guard-present', implText.includes('isStaleScopedLock'));
  check('scoped-edit-symlink-guard-present', implText.includes('符号链接'));
  check('scoped-edit-trust-root-guard-present', implText.includes('主代理/未知调用方不得直接编辑计划文件'));
  // 线参数命名 parity 结构守卫（行为契约①⑨：schema 声明、required 数组、handler 读取三面统一 camelCase，
  //   且禁止括号读取与解构读取两种绕行形态（r1-E7 扩面）；
  //   snake 仅允许存在于 _meta 传输命名空间、sandboxExec 内部选项键与单词旧参数 scope——三面均不在本判据形态内）。
  //   期望值溯源＝线参数命名契约；宿主 snake→camel 改写缺陷修复后防 schema/handler 命名再分叉。
  {
    const wireTokens = ['old_string', 'new_string', 'expected_count', 'target_id', 'session_entropy', 'expect_sentinel', 'review_mode', 'base_ref', 'scope_dirs', 'domain_words', 'self_reference_mode', 'plan_path', 'plan_sha256', 'report_path', 'lease_sid', 'test_command', 'dep_mode', 'retain_logs', 'timeout_seconds'];
    check('wire-param-naming-parity-guard',
      wireTokens.every((t) => !implText.includes('args.' + t) && !new RegExp('(?:^|\\{\\s*)' + t + ':\\s*\\{', 'm').test(implText))
        && !/required:\s*\[[^\]]*'(?:old_string|new_string|expected_count|target_id|test_command)'/.test(implText)
        && !/args\[/.test(implText)
        && !new RegExp('const \\{[^}]*\\b(?:' + wireTokens.join('|') + ')\\b[^}]*\\}\\s*=\\s*args').test(implText),
      '拒收理由：实现文件残留 snake_case 线参数读取、schema 声明、required 引用或括号/解构读取形态（线参数命名契约；本行仅在违约时属实）');
  }
  // 锁原语结构守卫（零 CPU 退避 / 陈旧回收 / write↔edit 共用锁名）。
  check('scoped-lock-atomics-wait-guard-present', implText.includes('Atomics.wait') && !implText.includes('spinEnd'));
  check('scoped-lock-stale-eviction-guard-present', implText.includes('LOCK_STALE_MS') && implText.includes('isStaleScopedLock'));
  check('scoped-lock-write-shared-guard-present', implText.includes('scopedLockPath(target)') && implText.includes('scopedLockPath(g.target)'));
  // 无 SAB 兜底可观测守卫：期望值溯源＝「极端环境首次降级须一次性 stderr 警告」。
  check(
    'scoped-lock-sleep-fallback-warn-guard',
    implText.includes('scopedLockSleepFallbackWarned') &&
      implText.includes('[scopedLockSleep] SharedArrayBuffer 不可用，锁退避降级为有界忙等（同步上下文无零 CPU 睡眠原语）'),
    '拒收理由：scopedLockSleep 兜底缺一次性 stderr 警告（本行仅在违约时属实）',
  );
  // reaper 回收诊断可观测守卫：期望值溯源＝「观测不可读须记 stderr 诊断且判定语义不变」。
  check(
    'scoped-reaper-restore-link-fail-log-guard',
    implText.includes('观测不可读，保留 reaper 锁') &&
      /try \{ process\.stderr\.write\(`\[acquireReaperLock\] 观测不可读[^\n]*\); \} catch/.test(implText),
    '拒收理由：reaper 回收诊断缺 stderr 日志或未包隔离 try（本行仅在违约时属实）',
  );
  // 释放状态传播守卫：期望值溯源＝「releaseScopedLock 返回 { released, error? } 且两处闭包向上传播」。
  check(
    'scoped-lock-release-status-guard',
    /return \{ released: true \}/.test(implText) &&
      /error: 'NOT_OWNER'/.test(implText) &&
      /['"]ENOENT_GONE['"]/.test(implText) &&
      /error: 'NO_FD'/.test(implText) &&
      /const result = releaseScopedLock\(lockPath, lockFd, lockMeta, lockMetaWritten\);[\s\S]*?appendAuditRecord\(\{[\s\S]*?releaseStatus: result,[\s\S]*?\}\);/.test(implText) &&
      /const releaseLock = \(\) => \{[\s\S]*?return result;[\s\S]*?\r?\n {8}\};/.test(implText),
    '拒收理由：releaseScopedLock 未返回释放状态或两处闭包未真实审计失败状态（本行仅在违约时属实）',
  );
  // write 路汇合点释放状态审计守卫：期望值溯源＝「write 汇合点释放失败必须留审计痕迹，
  //   且 NO_FD（锁从未取得/成功路已释放的幂等落点）不得误记」——评审建议缺 NO_FD 排除，照抄会审计灌水。
  // 改用专用 AUDIT-SLICE 围栏切片（去 800 字符窗口）——围栏内逻辑齐全即绿，
  //   与错误汇合点的字符距离无关；围栏缺失或逻辑移出围栏才红。
  const sliceBetween = (text, begin, end) => {
    const b = text.indexOf(begin);
    const e = text.indexOf(end);
    return b >= 0 && e > b ? text.slice(b + begin.length, e) : null;
  };
  const releaseSlice = sliceBetween(implText, 'AUDIT-SLICE-BEGIN: write-error-release', 'AUDIT-SLICE-END: write-error-release');
  check(
    'scoped-write-error-release-audit-guard',
    releaseSlice !== null
      && /const writeErrorRelease = releaseLock\(\);/.test(releaseSlice)
      && /writeErrorRelease\.error !== 'NO_FD'/.test(releaseSlice)
      && /releaseStatus: writeErrorRelease,/.test(releaseSlice),
    '拒收理由：write 汇合点未捕获释放状态、未排除 NO_FD，或未锚定在错误汇合点之后（本行仅在违约时属实）',
  );
  // 宽跨度回归：围栏内逻辑相距 >800 字符仍绿；旧 800 窗口形态在同一输入上误红。
  {
    const pad = 'x'.repeat(900);
    const synthetic = '// AUDIT-SLICE-BEGIN: write-error-release\nconst writeErrorRelease = releaseLock();\n' + pad + '\nif (writeErrorRelease && writeErrorRelease.error !== \'NO_FD\') { append(releaseStatus: writeErrorRelease,); }\n// AUDIT-SLICE-END: write-error-release';
    const sl = sliceBetween(synthetic, 'AUDIT-SLICE-BEGIN: write-error-release', 'AUDIT-SLICE-END: write-error-release');
    const newOk = sl !== null && /const writeErrorRelease = releaseLock\(\);/.test(sl) && /writeErrorRelease\.error !== 'NO_FD'/.test(sl) && /releaseStatus: writeErrorRelease,/.test(sl);
    const oldOk = /\[受控写失败\] ' \+ err\.message[\s\S]{0,800}?const writeErrorRelease = releaseLock\(\);/.test(synthetic);
    check('scoped-write-error-release-slice-wide-span', newOk && !oldOk, 'new=' + newOk + ' old=' + oldOk);
  }
  // edit 路反过度审计守卫：期望值溯源＝「edit 路闭包已内置 scoped_lock_release 单源审计，
  //   调用点不得重复捕获审计」——防重复审计再引入。
  check(
    'scoped-edit-call-site-no-dup-audit-guard',
    !/const editRelease = releaseLock\(\);/.test(implText),
    '拒收理由：edit 路调用点出现重复审计捕获（应仅闭包内单源审计；本行仅在违约时属实）',
  );
  // —— 全收敛守卫：期望值溯源＝各行为契约条款 ——
  check(
    'scoped-comment-no-hardcoded-line-refs',
    !/:[0-9]{4}/.test(implText),
    '拒收理由：实现文件注释含硬编码行号引用（契约 ②；当前合规，本行仅在违约时属实）',
  );
  check(
    'scoped-write-converge-audit-anchor-present',
    /\/\/ WRITE_CONVERGE_AUDIT:/.test(implText),
    '拒收理由：write 汇合点缺 WRITE_CONVERGE_AUDIT 机读锚（契约 ①：fall-through 有意性未声明；本行仅在违约时属实）',
  );
  check(
    'scoped-audit-slice-fence-present',
    implText.includes('/* AUDIT-SLICE-BEGIN */') && implText.includes('/* AUDIT-SLICE-END */'),
    '拒收理由：审计块围栏标记缺失（契约 ⑧：切片无法标记锚定；本行仅在违约时属实）',
  );
  check(
    'scoped-release-failure-aging-stamp-guard',
    /if \(e && e\.code !== 'ENOENT'\) \{[\s\S]{0,600}?const aged = new Date\(Date\.now\(\) - LOCK_STALE_MS - 1000\);[\s\S]{0,120}?fs\.utimesSync\(lockPath, aged, aged\);/.test(implText),
    '拒收理由：unlink 失败路缺即时 mtime 老化戳（契约 ④：孤儿锁须下轮 mtime 龄项即满，消灭 self-pid 10s 空窗；本行仅在违约时属实）',
  );
  // 墓碑结构守卫：期望值溯源＝「unlink 失败分支 best-effort 改写 released:true 墓碑 +
  //   isStaleScopedLock 见墓碑即时判 stale（不论 pid 存活/龄闸）」。
  check(
    'scoped-release-tombstone-guard',
    /fs\.writeFileSync\(lockPath, JSON\.stringify\(\{ pid: process\.pid, time: Date\.now\(\), released: true \}\)\)/.test(implText) &&
      /if \(meta && meta\.released === true\) return \{ stale: true, raw \};/.test(implText),
    '拒收理由：unlink 失败路缺 released 墓碑改写，或 isStaleScopedLock 未对墓碑即时判 stale（I3 契约；本行仅在违约时属实）',
  );
  check(
    'scoped-reaper-stderr-catch-intentional-guard',
    implText.includes('DESIGN-NOT-BUG: stderr 诊断写') &&
      /try \{ process\.stderr\.write\(`\[acquireReaperLock\][^\n]*\); \} catch \{ \/\*/.test(implText),
    '拒收理由：stderr 空 catch 隔离或其声明缺失（契约 ⑤：防回灌误拆，拆即击穿 stderr-failure-still-held 实弹回归；本行仅在违约时属实）',
  );
  check(
    'scoped-missing-observation-failclosed-guard',
    implText.includes('DESIGN-NOT-BUG: 观测不可读') &&
      implText.includes("return { code: 'MISSING_OBSERVATION' };"),
    '拒收理由：MISSING_OBSERVATION fail-closed 声明缺失（契约 ⑥：防回灌"再读回收"重蹈 reaper-restore-no-clobber 修掉的 TOCTOU 误删；本行仅在违约时属实）',
  );
  check(
    'scoped-verbatim-compare-anti-normalization-guard',
    implText.includes('DESIGN-NOT-BUG: 逐字比对是刻意设计') &&
      !/JSON\.stringify\(JSON\.parse/.test(implText),
    '拒收理由：逐字比对声明缺失或已引入语义比对回灌形态（契约 ⑦；本行仅在违约时属实）',
  );
  check(
    'scoped-lock-sleep-fallback-design-guard',
    /while \(Date\.now\(\) < end\) \{ \/\* DESIGN-NOT-BUG: 有界忙等/.test(implText),
    '拒收理由：忙等兜底缺 DESIGN-NOT-BUG 声明（契约 ③：同步语义唯一兜底，防回灌异步化；本行仅在违约时属实）',
  );

  // —— 动态行为验证（切片注入，真实代码在 vm 沙箱执行；Oracle 全部由行为契约推导）——
  // 从真实实现切片 write 路汇合点审计块（含 if 闭合 `}`，切片为语法完整片段）；
  // 用受控 releaseLock stub 注入五态返回值，以 appendAuditRecord 捕获器验证行为契约
  // （NO_FD/released 不记；失败记且字段逐项正确）。实现未落盘（Red 阶段）时切片不存在 →
  // auditSlice 为 null → 动态断言以「行为未实现」真红。
  // 切片锚定口径：以实现文件显式围栏标记 /* AUDIT-SLICE-BEGIN */ 与
  //   /* AUDIT-SLICE-END */ 逐字定位，消除语句形态匹配与 8 空格缩进依赖（格式化重排不碎）；
  //   任一标记缺失 → auditSlice 为 null → 动态断言以「行为未实现」真红（与边界漂移误截可区分：
  //   后者表现为语法错/零捕获，非 null）。严禁用裸 indexOf('}')（既有红线）。
  const BEGIN_MARK = '/* AUDIT-SLICE-BEGIN */';
  const END_MARK = '/* AUDIT-SLICE-END */';
  // 围栏唯一性守卫：BEGIN/END 在实现文件中各须恰好一次。
  //   触发域：标记被复制/编辑造成重复或缺失；不该触发域：常规 BEGIN=1/END=1。
  //   退化语义：indexOf 取首次出现，重复 END 早于重复 BEGIN 会令 sliceEnd<=sliceBegin 而静默 null，
  //     下游动态断言误报「行为未实现」；本守卫以机读不变式响亮命名真实成因（标记卫生），
  //     与既有 scoped-audit-slice-fence-present 同族（Green-on-add 静态守卫）。
  const countMarker = (text, mark) => text.split(mark).length - 1;
  check(
    'scoped-audit-slice-fence-unique',
    countMarker(implText, BEGIN_MARK) === 1 && countMarker(implText, END_MARK) === 1,
    `围栏标记重复或缺失（BEGIN=${countMarker(implText, BEGIN_MARK)} END=${countMarker(implText, END_MARK)}）：切片按首次出现定位，重复将误截或静默置 null`,
  );
  const sliceBegin = implText.indexOf(BEGIN_MARK);
  // END 锚定在 BEGIN 之后搜索：杜绝「首个 END 早于首个 BEGIN」误判 null；唯一性守卫已保证常规情形二者各唯一且首次。
  const sliceEnd = sliceBegin >= 0 ? implText.indexOf(END_MARK, sliceBegin + BEGIN_MARK.length) : -1;
  const auditSlice = (sliceBegin >= 0 && sliceEnd > sliceBegin)
    ? implText.slice(sliceBegin + BEGIN_MARK.length, sliceEnd)
    : null;
  const runAuditSlice = (releaseRet) => {
    const captured = [];
    if (!auditSlice) return { captured, missing: true };
    const sandbox = {
      releaseLock: () => releaseRet,
      appendAuditRecord: (r) => { captured.push(r); },
      ROLE: 'main',
      WORKSPACE: '/ws',
    };
    vm.runInNewContext(auditSlice, sandbox);
    return { captured, missing: false };
  };
  // 公共判定：「恰好记一条」之外必须核对 releaseStatus 传播——只查 reason 的实现
  //   会把注入的 released/error 值换成任意常量仍绿；三态（EBUSY/NOT_OWNER/ENOENT_GONE）
  //   统一复用本判定，字段逐项等于注入值才算真。
  const statusMatches = (r, injected) =>
    !r.missing && r.captured.length === 1 &&
    r.captured[0].releaseStatus?.released === injected.released &&
    r.captured[0].releaseStatus?.error === injected.error;
  // 防假绿基线：先以「必记」注入（EBUSY）证明捕获通路活着，
  // 再跑零记录用例——若实现退化为永不 appendAuditRecord，EBUSY 用例先行 FAIL，
  // 零记录用例的「绿」才有证据力（该记时记已被同批用例证明）。
  let auditPathAlive = false;
  try {
    const aliveRet = { released: false, error: 'EBUSY' };
    const alive = runAuditSlice(aliveRet);
    auditPathAlive = statusMatches(alive, aliveRet);
  } catch { auditPathAlive = false; }
  check('scoped-audit-slice-ebusy-records-once', auditPathAlive, 'write 汇合点审计块切片不存在（行为未实现）或捕获通路失效或 releaseStatus 未逐项传播');
  const auditCases = [
    ['scoped-audit-slice-released-no-record', { released: true }, (r) => !r.missing && r.captured.length === 0],
    ['scoped-audit-slice-nofd-no-record', { released: false, error: 'NO_FD' }, (r) => !r.missing && r.captured.length === 0],
    ['scoped-audit-slice-not-owner-records-once', { released: false, error: 'NOT_OWNER' }, (r, injected) => statusMatches(r, injected)],
    ['scoped-audit-slice-enoent-gone-records-once', { released: false, error: 'ENOENT_GONE' }, (r, injected) => statusMatches(r, injected)],
  ];
  for (const [name, ret, verdict] of auditCases) {
    let r;
    try { r = runAuditSlice(ret); } catch (e) { r = { captured: [], missing: true, err: e.message }; }
    check(name, verdict(r, ret), r.missing ? 'write 汇合点审计块切片不存在（行为未实现）' : `captured=${r.captured.length}`);
  }
  // 内容绑定回收设计留痕守卫：比对必须发生在隔离件字节（rename 瞬间的精确字节）上，
  //   且 unlink 只 targeting 唯一化隔离件路径——公共锁路径不得被 reaper 直接 unlink
  //   （旧持有人退出后继任实例可能已接管公共路径）。
  check(
    'scoped-lock-quarantine-verbatim-compare-guard',
    implText.includes('TOCTOU 防误删闸') &&
      /quarantineRaw === observedRaw/.test(implText) &&
      !/fs\.unlinkSync\(lockPath\);\s*\r?\n\s*return \{ deleted: true \}/.test(implText),
    '拒收理由：陈旧锁回收未内容绑定（比对不在隔离件字节上，或仍直接 unlink 公共锁路径）',
  );
  // reaper 内容绑定回收结构守卫：陈旧 reaper 严禁盲删——回收走 reclaimStaleByObserved
  //   （先 rename 到唯一隔离名、比对隔离件字节、unlink 只 targeting 隔离件），
  //   acquireReaperLock 函数体内不得再出现对公共 reaper 路径的直接 unlink；
  //   release 须 token 身份校验。
  const reaperFnText = implText.slice(implText.indexOf('function acquireReaperLock('), implText.indexOf('function reclaimStaleByObserved('));
  check(
    'scoped-reaper-content-bound-guard-present',
    implText.includes('function reclaimStaleByObserved(') &&
      /reclaimStaleByObserved\(reaperPath, v\.raw\)/.test(reaperFnText) &&
      !/fs\.unlinkSync\(reaperPath\)/.test(reaperFnText),
    '拒收理由：reaper 回收未内容绑定（helper 缺失或未接线，或仍直接 unlink 公共 reaper 路径）',
  );
  check(
    'scoped-reaper-token-identity-guard-present',
    /function releaseReaperLock\(reaperPath, fd, token\)/.test(implText) &&
      implText.includes('cur.token === token'),
  );
  // —— 内容绑定回收契约 ——
  // Oracle：陈旧 reaper 旧实例 → rename 至唯一隔离名后比对隔离件字节，匹配 → unlink 隔离件
  //   + createFresh；内容被替换（竞争者重建新活锁/reaper）→ 失配让位（替换实例原样在场）；
  //   观测不可读 → fail-closed 且诊断写失败不击穿返回值协议。
  // 从真实实现切片在 vm 执行；真实 fs 原语，仅包装调用注入确定性交错。
  const reaperSrc = implText.slice(
    implText.indexOf('function acquireReaperLock('),
    implText.indexOf('function releaseReaperLock('),
  );
  check('scoped-reaper-slice-present', reaperSrc.includes('createFresh') && reaperSrc.includes('REAPER_HELD'));
  const runReaper = (opts) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-reaper-'));
    const p = path.join(dir, 'lock.reaper');
    fs.writeFileSync(p, opts.seed);
    const calls = { unlink: 0, read: 0, rename: 0 };
    const api = Object.create(fs);
    api.openSync = (...args) => fs.openSync(...args);
    api.writeSync = (...args) => fs.writeSync(...args);
    api.readFileSync = (q, e) => { calls.read += 1; if (opts.onRead) opts.onRead(p); return fs.readFileSync(q, e); };
    api.renameSync = (q, t) => { calls.rename += 1; const r = fs.renameSync(q, t); if (opts.onRenamed) opts.onRenamed(q, t, p); return r; };
    api.unlinkSync = (q) => { calls.unlink += 1; if (opts.unlinkError) throw Object.assign(new Error(opts.unlinkError), { code: opts.unlinkError }); return fs.unlinkSync(q); };
    let result = null, error = null;
    try {
      result = vm.runInNewContext(reaperSrc + '\nacquireReaperLock(p)', {
        fs: api, crypto, process, isStaleScopedLock: () => opts.stale, p,
      });
    } catch (e) { error = e.message; }
    const snap = {
      result, error, calls,
      target: fs.readFileSync(p, 'utf8'),
      quarantine: fs.readdirSync(dir).filter((f) => f.includes('.stale-')),
    };
    if (result && typeof result.fd === 'number') { try { fs.closeSync(result.fd); } catch { /* 已关闭 */ } }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return snap;
  };
  // 内容被替换（注入点＝rename 后）：旧实例已经 rename 退场，替换实例落公共路径 →
  //   隔离件字节仍等于观测值（被 rename 的正是所观察旧实例）→ 回收旧实例、unlink 隔离件，
  //   createFresh 遇替换实例 EEXIST 让位；替换实例原样在场、未被 reaper unlink。
  const race = runReaper({
    seed: 'OLD-STALE',
    stale: { stale: true, raw: 'OLD-STALE' },
    onRenamed: (q, t, p) => { if (t.includes('.stale-')) fs.writeFileSync(p, 'REPLACEMENT-LIVE'); },
  });
  check('scoped-reaper-race-no-clobber',
    race.target === 'REPLACEMENT-LIVE' && race.quarantine.length === 0 && race.calls.unlink === 1 &&
      !!race.result && race.result.code === 'EEXIST',
    `target=${race.target} unlink=${race.calls.unlink} code=${race.result && race.result.code}`);
  // 正常回收：内容未变 → 原地 unlink + createFresh（fd 在手、token 属本进程、零隔离件残留）。
  const normal = runReaper({ seed: 'OLD-STALE', stale: { stale: true, raw: 'OLD-STALE' } });
  check('scoped-reaper-normal-recovery-unchanged',
    normal.quarantine.length === 0 && normal.calls.unlink === 1 &&
      !!normal.result && typeof normal.result.fd === 'number' && JSON.parse(normal.target).pid === process.pid,
    `quarantine=${normal.quarantine.length} unlink=${normal.calls.unlink}`);
  // 隔离件 unlink 注入失败 → 公共路径已经 rename 退场、回收目标已达成：createFresh 接管，
  //   孤儿隔离件留证（stderr 诊断可观测），不回退公共路径。
  const unlinkFail = runReaper({
    seed: 'OLD-STALE',
    stale: { stale: true, raw: 'OLD-STALE' },
    unlinkError: 'EBUSY',
  });
  check('scoped-reaper-quarantine-unlink-failure-orphan-kept',
    unlinkFail.target.startsWith('{') && JSON.parse(unlinkFail.target).pid === process.pid && unlinkFail.calls.unlink === 1 &&
      unlinkFail.quarantine.length === 1 &&
      !!unlinkFail.result && typeof unlinkFail.result.fd === 'number',
    `target=${String(unlinkFail.target).slice(0, 40)} unlink=${unlinkFail.calls.unlink} orphans=${unlinkFail.quarantine.length}`);
  // 空串观测与 null 观测语义分离：'' 参与比对可回收；null＝观测不可读 fail-closed 零 unlink。
  const emptyRawReclaimed = runReaper({ seed: '', stale: { stale: true, raw: '' } });
  const nullRaw = runReaper({ seed: 'OLD-STALE', stale: { stale: true, raw: null } });
  check('scoped-reaper-empty-raw-distinct-from-null',
    emptyRawReclaimed.calls.unlink === 1 && typeof (emptyRawReclaimed.result || {}).fd === 'number' &&
      nullRaw.calls.unlink === 0 && nullRaw.target === 'OLD-STALE' && !!nullRaw.result && nullRaw.result.code === 'REAPER_HELD',
    `emptyUnlink=${emptyRawReclaimed.calls.unlink} nullUnlink=${nullRaw.calls.unlink}`);
  // 观测不可读诊断写失败（EPIPE）不得击穿返回值协议：仍 REAPER_HELD、零异常外抛。
  const origWriteThrow = process.stderr.write;
  let stderrThrowSnap;
  process.stderr.write = () => { throw new Error('injected stderr EPIPE'); };
  try {
    stderrThrowSnap = runReaper({ seed: 'OLD-STALE', stale: { stale: true, raw: null } });
  } finally {
    process.stderr.write = origWriteThrow;
  }
  check('scoped-reaper-restore-stderr-failure-still-held',
    !!stderrThrowSnap.result && stderrThrowSnap.result.code === 'REAPER_HELD' && stderrThrowSnap.error === null,
    `code=${stderrThrowSnap.result && stderrThrowSnap.result.code} error=${stderrThrowSnap.error}`);
  // 正常回收路径不得误发「观测不可读」诊断。
  const lines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return origWrite(chunk); };
  let freeSnap;
  try {
    freeSnap = runReaper({ seed: 'OLD-STALE', stale: { stale: true, raw: 'OLD-STALE' } });
  } finally {
    process.stderr.write = origWrite;
  }
  check('scoped-reaper-restore-link-success-no-log',
    !lines.some((l) => l.includes('观测不可读')) && freeSnap.calls.unlink === 1,
    `lines=${lines.length}`);
  // —— 受控状态模型：quarantineScopedLock 内容绑定回收的交错证明（交错证明用例）——
  // Oracle：旧持有人退出、新持有人接管时，只能回收所观察到的那个旧实例；失败不得解除
  //   新实例的保护。确定性交错经 fs 包装回调注入，零真实并发、零 sleep。
  // 切片覆盖 acquireReaperLock / reclaimStaleByObserved / releaseReaperLock / quarantineScopedLock。
  const quarantineSlice = implText.slice(
    implText.indexOf('function acquireReaperLock('),
    implText.indexOf('function acquireScopedLock('),
  );
  check('scoped-quarantine-slice-present',
    quarantineSlice.includes('function reclaimStaleByObserved(') && quarantineSlice.includes('function quarantineScopedLock('));
  const runQuarantine = (opts) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-quarantine-'));
    const p = path.join(dir, '.tmp-lock-target.md.lock');
    if (opts.seed !== null) fs.writeFileSync(p, opts.seed);
    const api = Object.create(fs);
    const hooks = opts.hooks || {};
    api.renameSync = (a, b) => {
      if (hooks.beforeRename) hooks.beforeRename(a, b);
      const r = fs.renameSync(a, b);
      if (hooks.afterRename) hooks.afterRename(a, b);
      return r;
    };
    api.linkSync = (a, b) => {
      if (hooks.beforeLink) hooks.beforeLink(a, b);
      return fs.linkSync(a, b);
    };
    let result = null; let error = null;
    try {
      result = vm.runInNewContext(quarantineSlice + '\nquarantineScopedLock(p, opts.observed)', {
        fs: api, crypto, process, p, opts,
      });
    } catch (e) { error = e.message; }
    const snap = {
      result, error,
      target: (() => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } })(),
      orphans: fs.readdirSync(dir).filter((f) => f.includes('.stale-')),
    };
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return snap;
  };
  // 正对照（交错证明用例）：内容未变 → 回收所观察旧实例、公共路径退场、零隔离件残留。
  const q0 = runQuarantine({ seed: 'OLD-INSTANCE', observed: 'OLD-INSTANCE' });
  check('scoped-quarantine-q0-reclaims-observed-only',
    q0.error === null && !!q0.result && q0.result.deleted === true && q0.target === null && q0.orphans.length === 0,
    `err=${q0.error} result=${JSON.stringify(q0.result)}`);
  // 交错证明用例（旧持有人先行退出，rename 时公共路径已空）：报 ENOENT，reaper 零删除。
  const q1 = runQuarantine({
    seed: 'OLD-INSTANCE', observed: 'OLD-INSTANCE',
    hooks: { beforeRename: (a) => { fs.rmSync(a, { force: true }); } },
  });
  check('scoped-quarantine-q1-gone-before-rename',
    q1.error === null && !!q1.result && q1.result.code === 'ENOENT' && q1.target === null && q1.orphans.length === 0,
    `code=${q1.result && q1.result.code}`);
  // 交错证明用例（新持有人在 rename 之后接管，继任实例落公共路径）：旧实例被回收、继任实例完好无损。
  const q2 = runQuarantine({
    seed: 'OLD-INSTANCE', observed: 'OLD-INSTANCE',
    hooks: { afterRename: (a, b) => { if (b.includes('.stale-')) fs.writeFileSync(a, 'NEW-INSTANCE'); } },
  });
  check('scoped-quarantine-q2-successor-intact',
    q2.error === null && !!q2.result && q2.result.deleted === true && q2.target === 'NEW-INSTANCE' && q2.orphans.length === 0,
    `target=${q2.target} orphans=${q2.orphans.length}`);
  // 交错证明用例（观测后内容已变，rename 时继任实例已在场）：link 原子回贴字节、继任字节原样、
  //   报 CONTENT_MISMATCH、零隔离件残留。
  const q3 = runQuarantine({ seed: 'NEW-INSTANCE', observed: 'OLD-INSTANCE' });
  check('scoped-quarantine-q3-mismatch-link-restore',
    q3.error === null && !!q3.result && q3.result.code === 'CONTENT_MISMATCH' && q3.target === 'NEW-INSTANCE' && q3.orphans.length === 0,
    `code=${q3.result && q3.result.code} target=${q3.target}`);
  // 交错证明用例（回贴被抢占，隔离窗内公共路径被新占据者占据）：fail-closed 铁律——linkSync 遇 EEXIST
  //   绝不覆盖/驱逐占据者（驱逐会令新持有者释放必经 NOT_OWNER、互斥静默击穿）；占据者字节
  //   原样保留在公共路径，隔离件留证不删，仅返回 CONTENT_MISMATCH 让调用方让位。
  let q4Occupied = false;
  const q4 = runQuarantine({
    seed: 'CHANGED-BYTES', observed: 'OLD-INSTANCE',
    hooks: { beforeLink: (a, b) => { if (!q4Occupied) { q4Occupied = true; fs.writeFileSync(b, 'THIRD-ACTOR'); } } },
  });
  check('scoped-quarantine-q4-occupant-never-evicted',
    q4.error === null && !!q4.result && q4.result.code === 'CONTENT_MISMATCH' &&
      q4.target === 'THIRD-ACTOR' && q4.orphans.length === 1,
    `code=${q4.result && q4.result.code} target=${q4.target} orphans=${q4.orphans.length}`);
} finally {
  // Windows 下子进程句柄未释放时 rmdir 会 EBUSY，先等其退出再清理
  if (child.exitCode === null) {
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 3000);
    });
  }
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

process.exit(failures === 0 ? 0 : 1);
