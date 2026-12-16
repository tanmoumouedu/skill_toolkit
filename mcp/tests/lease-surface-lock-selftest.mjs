// mcp/tests/lease-surface-lock-selftest.mjs — 受控面/沙箱/租约/锁回收契约单测（零外部依赖）。
// 全部期望值由行为契约推导，不抄录实现返回值。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const modPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plan-governor.js');

// 隔离用户根：KILO_USER_DIR/POLICY_KEY_FILE/POLICY_FILE/AUDIT_LOG_DIR/VIRTUAL_DRIVE_DIR 均在
//   plan-governor 模块加载期由 os.homedir() 冻结，故必须在任何 load() 前一次设定进程级 HOME/
//   USERPROFILE；全程不还原（进程随套件退出销毁），确保宿主机真实策略/密钥/审计零混入。
const ISO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-iso-home-'));
process.env.USERPROFILE = ISO_HOME;
process.env.HOME = ISO_HOME;

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}
const safe = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String(e && e.message) }; } };
const mkWs = () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-fixture-'));
  fs.mkdirSync(path.join(ws, '.kilo', 'plans'), { recursive: true });
  return ws;
};
const load = (ws) => {
  delete require.cache[require.resolve(modPath)];
  const cwd = process.cwd();
  try { process.chdir(ws); return require(modPath); }
  finally { process.chdir(cwd); }
};

// 相对 .. 操作数按实际执行目录解析；子目录内合法的 ../inside.txt 不得被误拒。
{
  const ws = mkWs();
  const g = load(ws);
  const sub = path.join(ws, 'sub'); fs.mkdirSync(sub);
  fs.writeFileSync(path.join(ws, 'inside.txt'), 'ok');
  const withCwd = safe(() => g.auditCommand('git diff -- ../inside.txt', sub));
  const rootReject = safe(() => g.auditCommand('git diff -- ../outside.txt'));
  const deepReject = safe(() => g.auditCommand('git diff -- ../../outside.txt', sub));
  check('governor-workdir-path-domain-uses-execution-cwd',
    withCwd.ok === true && withCwd.value.ok === true
      && rootReject.ok === true && rootReject.value.ok === false
      && deepReject.ok === true && deepReject.value.ok === false,
    JSON.stringify({ withCwd, rootReject, deepReject }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// C-M01b（1364）：普通相对操作数（无 ..、无盘符、含分隔符）同入 realpath 收容——junction 段逸出区界必拒。
{
  const ws = mkWs();
  const g = load(ws);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  let made = false;
  try { fs.symlinkSync(outside, path.join(ws, 'esc'), 'junction'); made = true; } catch { try { fs.symlinkSync(outside, path.join(ws, 'esc')); made = true; } catch { /* 无权限 */ } }
  if (!made) { console.log('SKIP governor-relative-operand-symlink-escape (symlink unsupported)'); }
  else {
    const r = safe(() => g.auditCommand('git diff -- esc/secret.txt'));
    check('governor-relative-operand-realpath-escape-rejected',
      r.ok === true && r.value.ok === false && String(r.value.reason).includes('跨区闸拦截'),
      JSON.stringify(r));
    const benign = safe(() => g.auditCommand('git diff -- inside.txt'));
    check('governor-relative-operand-inside-allowed', benign.ok === true && benign.value.ok === true, JSON.stringify(benign));
  }
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

// win32（大小写不敏感 FS）上 REVIEW/Review/review 视为同一报告面（三入口共用 isSubagentReviewSurfacePath 单谓词）。
{
  const ws = mkWs();
  const g = load(ws);
  if (process.platform !== 'win32') {
    console.log('SKIP governor-report-surface-casefold-shared-predicate (case-sensitive platform)');
  } else {
    const plansRoot = path.join(ws, '.kilo', 'plans');
    fs.mkdirSync(path.join(plansRoot, 'REVIEW'), { recursive: true });
    const isReview = (rel) => { const r = safe(() => g.isSubagentReviewSurfacePath(rel)); return r.ok === true && r.value === true; };
    const realOk = (rel) => { const r = safe(() => g.surfaceComponentsReal(plansRoot, rel)); return r.ok === true && r.value === true; };
    const folded = ['REVIEW/a.md', 'Review/a.md', 'review/a.md'].every(isReview);
    check('governor-report-surface-casefold-shared-predicate', folded && realOk('REVIEW/a.md'),
      JSON.stringify({ folded }));
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

// 降级态（mounted=false）下 T: 词元不得豁免；物理根与相对路径维持可用。
{
  const ws = mkWs();
  const g = load(ws);
  const physRoot = String(g.VIRTUAL_DRIVE_DIR).replace(/\\/g, '/');
  const tOnly = safe(() => g.sandboxEscape('cat T:/x', { mounted: false }));
  const phys = safe(() => g.sandboxEscape('cat ' + physRoot + '/x', { mounted: false }));
  const rel = safe(() => g.sandboxEscape('cat x', { mounted: false }));
  const mounted = safe(() => g.sandboxEscape('cat T:/x', { mounted: true }));
  check('governor-sandbox-drive-exemption-follows-mount-state',
    tOnly.ok === true && tOnly.value.includes('T:/x')
      && phys.ok === true && phys.value.length === 0
      && rel.ok === true && rel.value.length === 0
      && mounted.ok === true && mounted.value.length === 0,
    JSON.stringify({ tOnly, phys, rel, mounted }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 候选目录不可读不得冒充不存在；ENOENT 保持无候选。
{
  const ws = mkWs();
  const g = load(ws);
  const orig = fs.readdirSync;
  const marker = path.join('.kilo', 'plans', 'review');
  fs.readdirSync = function (...a) {
    if (String(a[0]).endsWith(marker)) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
    return orig.apply(this, a);
  };
  let r;
  try { r = safe(() => g.resolveBodyLeaseCandidates('review/x.md')); } finally { fs.readdirSync = orig; }
  const r2 = safe(() => g.resolveBodyLeaseCandidates('nope/x.md'));
  check('governor-lease-candidates-unreadable-dir-failclosed',
    r && r.ok === true && r.value && r.value.ok === false
      && String(r.value.error).startsWith('lease-candidates-unreadable'), JSON.stringify(r));
  check('governor-lease-candidates-enoent-is-empty',
    r2 && r2.ok === true && r2.value && r2.value.ok === true
      && Array.isArray(r2.value.list) && r2.value.list.length === 0, JSON.stringify(r2));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 回收只删所观察到的旧实例；继任者新内容必须保留；观测缺失 fail-closed。
{
  const ws = mkWs();
  const g = load(ws);
  const lock = path.join(ws, '.kilo', 'plans', '.tmp-lock-a');
  const observed = '{"pid":1,"time":0}';
  fs.writeFileSync(lock, observed);
  const ok = safe(() => g.quarantineScopedLock(lock, observed));
  check('governor-stale-lock-reclaims-observed-instance',
    ok.ok === true && ok.value && ok.value.deleted === true && !fs.existsSync(lock), JSON.stringify(ok));
  fs.writeFileSync(lock, '{"pid":2,"time":1}');
  const blocked = safe(() => g.quarantineScopedLock(lock, observed));
  check('governor-stale-lock-keeps-successor-instance',
    blocked.ok === true && blocked.value && blocked.value.code === 'CONTENT_MISMATCH'
      && fs.readFileSync(lock, 'utf8') === '{"pid":2,"time":1}', JSON.stringify(blocked));
  const missing = safe(() => g.quarantineScopedLock(lock, null));
  check('governor-stale-lock-missing-observation-failclosed',
    missing.ok === true && missing.value && missing.value.code === 'MISSING_OBSERVATION'
      && fs.existsSync(lock), JSON.stringify(missing));
  fs.rmSync(ws, { recursive: true, force: true });
}

// report_path 绑定消费点大小写变体翻转——reportSurfaceHit 为绑定强制的单源谓词。
{
  const ws = mkWs();
  const g = load(ws);
  if (process.platform !== 'win32') {
    console.log('SKIP governor-report-path-binding-casefold (case-sensitive platform)');
  } else {
    const hit = (rel) => { const r = safe(() => g.reportSurfaceHit(rel)); return r.ok === true && r.value === true; };
    check('governor-report-path-binding-casefold',
      hit('REVIEW/a.md') && hit('Review/a.md') && hit('review/a.md')
        && !hit('a/review/a.md') && !hit('reviews/a.md') && !hit('review/'),
      'win32 谓词级断言（绑定消费点与该谓词单源共享）');
  }
  fs.rmSync(ws, { recursive: true, force: true });
  // 结构断言（回灌）：REPORT_SURFACE_RE.test 消费点必须收敛单源——全文件仅允许
  //   reportSurfaceHit 谓词体内 1 处；scopedReportMeta/enforceReportPathBinding 等绑定
  //   消费点回退为字面正则即红（win32 上产生与谓词相反的身份判定，防绿洗）。
  const implText = fs.readFileSync(modPath, 'utf8');
  const consumerCount = (implText.match(/REPORT_SURFACE_RE\.test\(/g) || []).length;
  check('governor-report-binding-consumer-single-source',
    consumerCount === 1,
    'REPORT_SURFACE_RE.test 消费点=' + consumerCount + '（须恰 1 处：reportSurfaceHit 谓词体内）');
}

// 沙箱 env 声明面跟随挂载态——结构断言（降级态行为断言需真实映射变更，声明未覆盖）。
{
  const implText = fs.readFileSync(modPath, 'utf8');
  check('governor-sandbox-env-decl-follows-mount-state',
    /VIRTUAL_DRIVE: driveInfo\.mounted \? 'T:' : driveInfo\.physicalPath/.test(implText)
      && !/VIRTUAL_DRIVE: 'T:'/.test(implText),
    'env 声明面未跟随挂载态');
}

// 申请侧 lease_acquire 文件级候选故障 → CORRUPT_LEASE（与写侧同源）。
// 形态：候选租约文件被同名目录占据 → readFileSync 非 ENOENT → readActiveLeaseHolder corrupt。
// bodyLockPath 前提已盘面核实（targetId='x' → resolveScopedPlanTarget('x.md').ok → 恒进候选循环）；
// 参数形态以实测为准，若夹具不可达分叉点按盘面事实调整，不得弱化断言。
{
  const ws = mkWs();
  const plansDir = path.join(ws, '.kilo', 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  fs.mkdirSync(path.join(plansDir, 'x.reviewer.lease.md'));
  const child = spawn(process.execPath, [modPath], { cwd: ws, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { HOME: ISO_HOME, USERPROFILE: ISO_HOME, MCP_ROLE: 'main' }) });
  const RPC_DEADLINE_MS = 30000;
  let buf = ''; const pending = new Map(); let seq = 0; let deadlineTimer = null;
  // 全量结算残余 pending（到期/子进程死亡/收尾共用）：拒绝而非永挂，幂等可重入。
  const discardAllPending = (err) => {
    if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    const snapshot = Array.from(pending.values());
    pending.clear();
    for (const p of snapshot) p.reject(err);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    for (;;) {
      const i = buf.indexOf('\n'); if (i < 0) break;
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; } p.resolve(m); }
    }
  });
  child.stdin.setDefaultEncoding('utf8');
  // 子进程提前退出/启动失败时结算残余 pending：无截止时间的裸 Promise 在提前退出下永不触发 → 永久挂起。
  child.on('error', () => discardAllPending(new Error('child-error-before-response')));
  child.on('close', () => discardAllPending(new Error('child-closed-before-response')));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    // 硬截止：到期拒绝并清全部 pending，杜绝等待永不响应回包时永挂。
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(() => discardAllPending(new Error('rpc-deadline-exceeded')), RPC_DEADLINE_MS);
  });
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const res = await rpc('tools/call', { name: 'lease_acquire', arguments: { targetId: 'x', role: 'primary', sessionEntropy: 'e1-fixture-sid' } });
    const text = String((res && res.result && res.result.content && res.result.content[0] && res.result.content[0].text) || '');
    check('governor-lease-acquire-candidate-fault-failclosed',
      /"acquired":\s*false/.test(text) && text.includes('CORRUPT_LEASE'),
      'text=' + text.slice(0, 240));
  } finally {
    // 幂等清理：正常/异常/到期路径统一回收——kill 已死进程返回 false 无害，rmSync force 幂等。
    discardAllPending(new Error('lease-block-teardown'));
    try { child.kill(); } catch { /* 进程已退出则 kill 失败忽略 */ }
    // 等 close 再删工作区：Windows 下子进程存活会钉住文件句柄致 rmSync 失败。
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', resolve);
    });
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 纯函数直驱：正常/碰撞/重放/清哨兵/历史表不可读/哨兵尾随文字/中段双携/
// 纯尾追加模式携合法尾哨兵八态。期望由契约推导。
{
  const ws = mkWs();
  const g = load(ws);
  const cur = 'HEAD\n<!-- LANDER:CONTINUE:y1 -->\n';
  const t1 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y2 -->\n', ['y0'], 'ok', 'expectSentinel'));
  const t2 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y1 -->\n', [], 'ok', 'expectSentinel'));
  const t3 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y0 -->\n', ['y0', 'y9'], 'ok', 'expectSentinel'));
  const t4 = safe(() => g.evaluateSentinelContinuation(cur, 'closing\n', [], 'ok', 'expectSentinel'));
  const t5 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y2 -->\n', [], 'unreadable', 'expectSentinel'));
  const t6 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y3 --> tail-text\n', [], 'ok', 'expectSentinel'));
  const t7 = safe(() => g.evaluateSentinelContinuation(cur, 'A\n<!-- LANDER:CONTINUE:y4 -->\nB\n<!-- LANDER:CONTINUE:y5 -->\n', [], 'ok', 'expectSentinel'));
  const t8 = safe(() => g.evaluateSentinelContinuation(cur, 'S\n<!-- LANDER:CONTINUE:y6 -->\n', [], 'unreadable', 'tail'));
  check('governor-sentinel-guard-contract-states',
    t1.ok === true && t1.value.ok === true && t1.value.id === 'y2'
      && t2.value.ok === false && t2.value.reason === 'SENTINEL_ID_COLLISION'
      && t3.value.ok === false && t3.value.reason === 'SENTINEL_ID_REPLAY'
      && t4.value.ok === true
      && t5.value.ok === false && t5.value.reason === 'SENTINEL_HISTORY_UNREADABLE'
      && t6.value.ok === false && t6.value.reason === 'SENTINEL_SHAPE_INVALID'
      && t7.value.ok === false && t7.value.reason === 'SENTINEL_SHAPE_INVALID'
      && t8.value.ok === true && t8.value.id === 'y6',
    JSON.stringify({ t1, t2, t3, t4, t5, t6, t7, t8 }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 写侧 enforceActiveLeaseHolder 判别力——无候选通过 / corrupt 拒 / 持有人不符拒 / 持有人相符通过 /
// EACCES 注入 fail-closed（不冒充无候选）。期望由契约推导，仅断言拒绝前缀，不抄实现全文。
{
  const ws = mkWs();
  const g = load(ws);
  const plansDir = path.join(ws, '.kilo', 'plans');
  const none = safe(() => g.enforceActiveLeaseHolder({ rel: 'x.md' }, { lease_sid: 'sid-a' }, {}));
  check('governor-lease-holder-writer-no-candidates-pass', none.ok === true && none.value === null, JSON.stringify(none));
  fs.mkdirSync(path.join(plansDir, 'x.lease.md')); // 同名目录占据候选 → 读非 ENOENT → corrupt
  const corrupt = safe(() => g.enforceActiveLeaseHolder({ rel: 'x.md' }, { lease_sid: 'sid-a' }, {}));
  check('governor-lease-holder-writer-corrupt-rejected',
    corrupt.ok === true && typeof corrupt.value === 'string' && corrupt.value.startsWith('[lease-holder-binding]'), JSON.stringify(corrupt));
  fs.rmSync(path.join(plansDir, 'x.lease.md'), { recursive: true, force: true });
  fs.writeFileSync(path.join(plansDir, 'x.lease.md'), 'LEASE: x|primary|2026-12-12T00:00:00.000Z|sid-other\nBODY\n');
  const mismatch = safe(() => g.enforceActiveLeaseHolder({ rel: 'x.md' }, { lease_sid: 'sid-mine' }, {}));
  check('governor-lease-holder-writer-holder-mismatch-rejected',
    mismatch.ok === true && typeof mismatch.value === 'string' && mismatch.value.startsWith('[lease-holder-binding]'), JSON.stringify(mismatch));
  const owner = safe(() => g.enforceActiveLeaseHolder({ rel: 'x.md' }, { lease_sid: 'sid-other' }, {}));
  check('governor-lease-holder-writer-owner-pass', owner.ok === true && owner.value === null, JSON.stringify(owner));
  const origReaddir = fs.readdirSync;
  fs.readdirSync = function () { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
  let eacc;
  try { eacc = safe(() => g.enforceActiveLeaseHolder({ rel: 'x.md' }, { lease_sid: 'sid-a' }, {})); }
  finally { fs.readdirSync = origReaddir; }
  check('governor-lease-holder-writer-eacces-failclosed',
    eacc.ok === true && typeof eacc.value === 'string' && eacc.value.includes('lease-candidates-unreadable'), JSON.stringify(eacc));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：大小写不敏感卷上租约候选枚举与 target 映射按大小写折叠归一——
// 磁盘上的 Plan.lease.md 与请求体 plan.md 视为同一正文，候选不得枚举为空放行写入（Fail-Open 封堵）。
{
  const ws = mkWs();
  const g = load(ws);
  if (process.platform !== 'win32') {
    console.log('SKIP governor-lease-candidates-casefold (case-sensitive platform)');
  } else {
    const plansDir = path.join(ws, '.kilo', 'plans');
    fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
    fs.writeFileSync(path.join(plansDir, 'review', 'Plan.lease.md'), 'LEASE: review/plan|shadow-plan|2026-12-14T00:00:00.000Z|sid-fold\nBODY\n', 'utf8');
    const r = safe(() => g.resolveBodyLeaseCandidates('review/plan.md'));
    check('governor-lease-candidates-casefold',
      r.ok === true && r.value.ok === true && Array.isArray(r.value.list)
        && r.value.list.includes('review/Plan.lease.md'),
      'B5: candidates must fold-match on case-insensitive volumes, actual=' + JSON.stringify(r));
    const holder = safe(() => g.enforceActiveLeaseHolder({ rel: 'review/plan.md' }, { lease_sid: 'sid-other' }, {}));
    check('governor-lease-holder-casefold-not-failopen',
      holder.ok === true && typeof holder.value === 'string' && holder.value.startsWith('[lease-holder-binding]'),
      'B5: case-variant lease must participate in holder enforcement, actual=' + JSON.stringify(holder));
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：哨兵 ID 提取复用「末行独立整行」判据——嵌在正文行末的内联哨兵不得被放行
// （否则续写链在下一轮断裂）；独立整行哨兵照常通过（对照组）。
{
  const ws = mkWs();
  const g = load(ws);
  const inlineCur = 'S\n<!-- LANDER:' + 'CONTINUE:z8 -->\n';
  const inlineContent = 'S\n正文 <!-- LANDER:' + 'CONTINUE:z9 -->\n';
  const standalone = 'S\n<!-- LANDER:' + 'CONTINUE:z7 -->\n';
  const idInline = safe(() => g.trailingLanderSentinelId(inlineContent));
  const guardInline = safe(() => g.evaluateSentinelContinuation(inlineCur, inlineContent, [], 'ok', 'expectSentinel'));
  const guardStandalone = safe(() => g.evaluateSentinelContinuation(inlineCur, standalone, [], 'ok', 'expectSentinel'));
  check('governor-sentinel-id-standalone-line-only',
    idInline.ok === true && idInline.value === null
      && guardInline.ok === true && guardInline.value.ok === false && guardInline.value.reason === 'SENTINEL_SHAPE_INVALID'
      && guardStandalone.ok === true && guardStandalone.value.ok === true && guardStandalone.value.id === 'z7',
    'B6: inline end-of-line sentinel must be rejected; standalone sentinel still passes, actual=' + JSON.stringify({ idInline, guardInline, guardStandalone }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：纯白名单管道快路径同样执行测试运行器危险旗标检查，合法测试管道保持放行。
{
  const ws = mkWs();
  const g = load(ws);
  const pipePytest = safe(() => g.auditCommand('pytest -p evilplugin | head -5'));
  const pipeGoC = safe(() => g.auditCommand('go test -c | cat'));
  const pipeSecond = safe(() => g.auditCommand('git status --short | pytest -o addopts=-x'));
  const pipeBenign = safe(() => g.auditCommand('pytest -q | head -5'));
  check('governor-pipeline-runner-flag-denied',
    pipePytest.ok === true && pipePytest.value.ok === false && String(pipePytest.value.reason).includes('[test-runner-flag-deny]')
      && pipeGoC.ok === true && pipeGoC.value.ok === false && String(pipeGoC.value.reason).includes('[test-runner-flag-deny]')
      && pipeSecond.ok === true && pipeSecond.value.ok === false && String(pipeSecond.value.reason).includes('[test-runner-flag-deny]')
      && pipeBenign.ok === true && pipeBenign.value.ok === true,
    JSON.stringify({ pipePytest, pipeGoC, pipeSecond, pipeBenign }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：无路径分隔符的裸相对文件名符号链接指向工作区外时必须命中跨区闸；工作区普通文件与不存在词元不误拒。
{
  const ws = mkWs();
  const g = load(ws);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-bare-out-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOPSECRET');
  fs.writeFileSync(path.join(ws, 'normal.txt'), 'ok');
  let made = false;
  try { fs.symlinkSync(outside, path.join(ws, 'barelink'), 'junction'); made = true; }
  catch { try { fs.symlinkSync(outside, path.join(ws, 'barelink')); made = true; } catch { /* 平台不支持链接 */ } }
  if (!made) { console.log('SKIP governor-bare-relative-symlink-escape-rejected (symlink unsupported)'); }
  else {
    const bareEsc = safe(() => g.auditCommand('ls barelink'));
    const bareOk = safe(() => g.auditCommand('ls normal.txt'));
    const verbOk = safe(() => g.auditCommand('git status --short -uall'));
    check('governor-bare-relative-symlink-escape-rejected',
      bareEsc.ok === true && bareEsc.value.ok === false && String(bareEsc.value.reason).includes('跨区闸拦截')
        && bareOk.ok === true && bareOk.value.ok === true
        && verbOk.ok === true && verbOk.value.ok === true,
      JSON.stringify({ bareEsc, bareOk, verbOk }));
  }
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

// 契约：sandboxCopyInto 递归复制源目录前必须扫描并拒绝源子树内任意符号链接/junction，无链接目录继续放行。
{
  const ws = mkWs();
  const g = load(ws);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-src-out-'));
  const srcBad = path.join(ws, 'src-bad');
  const srcGood = path.join(ws, 'src-good');
  fs.mkdirSync(srcBad, { recursive: true });
  fs.mkdirSync(srcGood, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
  fs.writeFileSync(path.join(srcGood, 'ok.txt'), 'OK');
  let made = false;
  try { fs.symlinkSync(outside, path.join(srcBad, 'backlink'), 'junction'); made = true; }
  catch { try { fs.symlinkSync(outside, path.join(srcBad, 'backlink')); made = true; } catch { /* 平台不支持链接 */ } }
  const destTag = 'selftest-cp-' + process.pid + '-' + Date.now();
  const destPhys = path.join(g.VIRTUAL_DRIVE_DIR, destTag);
  try {
    if (!made) { console.log('SKIP governor-sandbox-copy-source-symlink-rejected (symlink unsupported)'); }
    else {
      const badRes = safe(() => g.sandboxCopyInto(['src-bad'], destTag));
      const goodRes = safe(() => g.sandboxCopyInto(['src-good'], destTag));
      check('governor-sandbox-copy-source-symlink-rejected',
        badRes.ok === true && badRes.value && badRes.value.ok === false
          && Array.isArray(badRes.value.errors) && badRes.value.errors.some((e) => /符号链接/.test(String(e.reason)))
          && !fs.existsSync(path.join(destPhys, 'src-bad', 'backlink', 'secret.txt'))
          && goodRes.ok === true && goodRes.value && goodRes.value.ok === true,
        JSON.stringify({ badRes, goodRes }));
    }
  } finally {
    fs.rmSync(destPhys, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// 同步 JSON-RPC 子进程助手：供端到端验证主实例目录别名与 ZCode sub 写面。
async function callGov(ws, envExtra, reqs, totalMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modPath], { cwd: ws, env: { HOME: ISO_HOME, USERPROFILE: ISO_HOME, ...process.env, ...envExtra }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    // 总时限：从请求开始计时的硬截止（区别于任何按数据/按请求的重置面）；所有结算路径统一清除。
    let timer = setTimeout(() => {
      timer = null;
      try { child.kill(); } catch { /* 到期时进程可能已退出 */ }
      reject(new Error('callGov-total-timeout'));
    }, totalMs);
    const settle = (fn, arg) => { if (timer) { clearTimeout(timer); timer = null; } fn(arg); };
    // UTF-8 分帧解码：流层 setEncoding 经 StringDecoder 持有跨 chunk 的半字符字节，
    //   逐 chunk toString('utf8') 会在多字节字符中间断裂产生 U+FFFD（中文关键词匹配假红）。
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => settle(reject, e));
    child.on('close', () => settle(resolve, (() => {
      const resps = {};
      for (const line of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
        try { const m = JSON.parse(line); if (m && m.id !== undefined) resps[m.id] = m; } catch { /* 忽略非 JSON 行 */ }
      }
      return { resps, stderr: err };
    })()));
    // 总时限触发后 close 仍会到达：settle 幂等（首个结算方获胜），无需额外守卫。
    const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
    child.stdin.write(JSON.stringify(init) + '\n');
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\n');
    child.stdin.end();
  });
}

// 契约：main 实例（all 档）经目录符号链接/junction 别名（test-evidence -> review）写/编/追复审报告面必须全部拒绝。
{
  const ws = mkWs();
  const plansDir = path.join(ws, '.kilo', 'plans');
  fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(plansDir, 'review', 'existing.md'), 'KEEP\n' + '<!-- LANDER:' + 'CONTINUE:k1 -->\n', 'utf8');
  let made = false;
  try { fs.symlinkSync(path.join(plansDir, 'review'), path.join(plansDir, 'test-evidence'), 'junction'); made = true; }
  catch { try { fs.symlinkSync(path.join(plansDir, 'review'), path.join(plansDir, 'test-evidence')); made = true; } catch { /* 平台不支持链接 */ } }
  if (!made) { console.log('SKIP governor-main-surface-symlink-alias-rejected (symlink unsupported)'); }
  else {
    const r = await callGov(ws, { MCP_ROLE: 'main', MCP_WRITE_MODE: 'all' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'test-evidence/hijack.md', content: '# hijack' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'edit_scoped_file', arguments: { filename: 'test-evidence/existing.md', oldString: 'KEEP', newString: 'PWN' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'append_scoped_file', arguments: { filename: 'test-evidence/existing.md', content: 'PWN\n', expectSentinel: true } } },
    ]);
    const txt = (id) => String(r.resps[id]?.result?.content?.[0]?.text || '');
    const deniedAll = [1, 2, 3].every((id) => r.resps[id]?.result?.isError === true && txt(id).includes('main-report-surface-denied'));
    check('governor-main-surface-symlink-alias-rejected',
      deniedAll
        && !fs.existsSync(path.join(plansDir, 'review', 'hijack.md'))
        && fs.readFileSync(path.join(plansDir, 'review', 'existing.md'), 'utf8').startsWith('KEEP'),
      JSON.stringify({ t1: txt(1), t2: txt(2), t3: txt(3) }));
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：ZCode sub 模式携 _meta.report_path 绑定时禁止写根级计划（[report-path-binding]）；
//   main 实例写复审报告面（review/、pr-review/）两档同拒，统一 [main-report-surface-denied]——
//   无 _meta.report_path、持匹配活跃 LEASE、持匹配 _meta.report_path 三路均拒且不落盘。
//   租约申请（main 实例）仍正常放行；根级主计划写面在 sub 档仍放行。
//   reviewer 经 ROLE=subagent 实例写报告面的放行路径由后续用例覆盖。
{
  const ws = mkWs();
  const plansDir = path.join(ws, '.kilo', 'plans');
  fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
  const r = await callGov(ws, { MCP_ROLE: 'main', MCP_WRITE_MODE: 'sub' }, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: '20261214-plan.md', content: '# pwn' }, _meta: { runtime_scope: 'subagent', report_path: '.kilo/plans/review/r-shadow-plan.md' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'review/unbound.md', content: '# unbound' }, _meta: { runtime_scope: 'subagent' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lease_acquire', arguments: { targetId: 'review/bound-by-lease', sessionEntropy: 'zsub-sid-0001' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'review/bound-by-lease.md', content: '# bound', leaseSid: 'zsub-sid-0001' }, _meta: { runtime_scope: 'subagent' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'review/r-shadow-plan.md', content: '# meta-bound' }, _meta: { runtime_scope: 'subagent', report_path: '.kilo/plans/review/r-shadow-plan.md' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: '20261214-writer.md', content: '# writer-ok' }, _meta: { runtime_scope: 'subagent' } } },
  ]);
  const txt = (id) => String(r.resps[id]?.result?.content?.[0]?.text || '');
  check('governor-zcode-sub-report-path-binding-enforced',
    r.resps[1]?.result?.isError === true && txt(1).includes('[report-path-binding]')
      && !fs.existsSync(path.join(plansDir, '20261214-plan.md'))
      && r.resps[2]?.result?.isError === true && txt(2).includes('[main-report-surface-denied]')
      && !fs.existsSync(path.join(plansDir, 'review', 'unbound.md'))
      && r.resps[3]?.result?.isError !== true
      && fs.existsSync(path.join(plansDir, 'review', 'bound-by-lease.lease.md'))
      && r.resps[4]?.result?.isError === true && txt(4).includes('[main-report-surface-denied]')
      && !fs.existsSync(path.join(plansDir, 'review', 'bound-by-lease.md'))
      && r.resps[5]?.result?.isError === true && txt(5).includes('[main-report-surface-denied]')
      && !fs.existsSync(path.join(plansDir, 'review', 'r-shadow-plan.md'))
      && r.resps[6]?.result?.isError !== true && fs.existsSync(path.join(plansDir, '20261214-writer.md')),
    JSON.stringify({ t1: txt(1), t2: txt(2), t3: txt(3), t4: txt(4), t5: txt(5), t6: txt(6) }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：sub 模式下子代理实例（ROLE=subagent，受信 env 锚）仅可在复审报告面
// （review/ 与 pr-review/）受控写/编/追；根级主计划面与 test-evidence/ 一律服务端拒绝——
// 不依赖代理文本约束。写/追两路各带匹配 report_path 的放行对照。
{
  const ws = mkWs();
  const plansDir = path.join(ws, '.kilo', 'plans');
  fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
  // 显式锁定 MCP_WRITE_MODE='sub'，确保本用例在实现落地前必红，
  // 不受执行环境预设 all 影响（all 档下子实例本就被老代码放行，会假绿）。
  const r = await callGov(ws, { MCP_ROLE: 'subagent', MCP_WRITE_MODE: 'sub' }, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: '20261214-main-plan.md', content: '# pwn' }, _meta: { runtime_scope: 'subagent' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'review/w6-report.md', content: '# w6' }, _meta: { runtime_scope: 'subagent', report_path: '.kilo/plans/review/w6-report.md' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write_scoped_file', arguments: { filename: 'test-evidence/w6.md', content: '# x' }, _meta: { runtime_scope: 'subagent' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'append_scoped_file', arguments: { filename: 'review/w6-report.md', content: 'APPEND\n', expectSentinel: false }, _meta: { runtime_scope: 'subagent', report_path: '.kilo/plans/review/w6-report.md' } } },
  ]);
  const txt = (id) => String(r.resps[id]?.result?.content?.[0]?.text || '');
  check('governor-zcode-sub-subagent-instance-review-surface-only',
    r.resps[1]?.result?.isError === true && !fs.existsSync(path.join(plansDir, '20261214-main-plan.md'))
      && r.resps[2]?.result?.isError !== true && fs.existsSync(path.join(plansDir, 'review', 'w6-report.md'))
      && r.resps[3]?.result?.isError === true && !fs.existsSync(path.join(plansDir, 'test-evidence', 'w6.md'))
      && r.resps[4]?.result?.isError !== true && fs.readFileSync(path.join(plansDir, 'review', 'w6-report.md'), 'utf8').includes('APPEND'),
    JSON.stringify({ t1: txt(1), t2: txt(2), t3: txt(3), t4: txt(4) }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约（租约面）：子实例（ROLE=subagent，启动期 env 锚）取得租约面与写/编/追同口径，
//   仅复审报告面（review/ 与 pr-review/）；根计划面租约属主实例派发面一律服务端拒绝。
//   与前述写面用例同源谓词 subagentReviewSurfaceAllowed，钉「写/编/追/租约四入口同一角色判定」（见写面契约注释）。
//   all 档实测（生产部署态）；本用例在 lease_acquire ROLE 闸落地前必红（现状子实例可越面占根租约）。
{
  const ws = mkWs();
  const plansDir = path.join(ws, '.kilo', 'plans');
  fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
  fs.mkdirSync(path.join(plansDir, 'pr-review'), { recursive: true });
  const r = await callGov(ws, { MCP_ROLE: 'subagent', MCP_WRITE_MODE: 'all' }, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lease_acquire', arguments: { targetId: 'main-plan-lease', sessionEntropy: 'sub-root-lease-01' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lease_acquire', arguments: { targetId: 'test-evidence/sub-ev', sessionEntropy: 'sub-ev-lease-01' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lease_acquire', arguments: { targetId: 'review/sub-report', sessionEntropy: 'sub-rev-lease-01' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lease_acquire', arguments: { targetId: 'pr-review/sub-pr', sessionEntropy: 'sub-pr-lease-01' } } },
  ]);
  const txt = (id) => String(r.resps[id]?.result?.content?.[0]?.text || '');
  check('governor-subagent-lease-review-surface-only',
    r.resps[1]?.result?.isError === true && txt(1).includes('[lease_acquire 拦截]')
      && !fs.existsSync(path.join(plansDir, 'main-plan-lease.lease.md'))
      && r.resps[2]?.result?.isError === true
      && !fs.existsSync(path.join(plansDir, 'test-evidence', 'sub-ev.lease.md'))
      && r.resps[3]?.result?.isError !== true && fs.existsSync(path.join(plansDir, 'review', 'sub-report.lease.md'))
      && r.resps[4]?.result?.isError !== true && fs.existsSync(path.join(plansDir, 'pr-review', 'sub-pr.lease.md')),
    JSON.stringify({ t1: txt(1), t2: txt(2), t3: txt(3), t4: txt(4) }));
  fs.rmSync(ws, { recursive: true, force: true });
}

// 契约：套件模块加载使用隔离用户根——KILO_USER_DIR 冻结跨重载恒等 ISO 派生，
//   出厂基线键表不含宿主 customAllow('*')。
{
  const expectedUserDir = path.join(ISO_HOME, '.config', 'kilo');
  const wsA = mkWs(); const g0 = load(wsA);
  const wsB = mkWs(); const g1 = load(wsB);
  // 跨重载恒等：独立断言（父进程 load 面）。
  const frozen = safe(() => g0.KILO_USER_DIR === expectedUserDir && g1.KILO_USER_DIR === expectedUserDir);
  check('governor-isolated-user-root-frozen-across-reload',
    frozen.ok === true && frozen.value === true,
    JSON.stringify({ expectedUserDir, k0: g0.KILO_USER_DIR, k1: g1.KILO_USER_DIR }));
  const allow = safe(() => g0.effectiveAllowKeys());
  check('suite-isolated-user-root-factory-policy',
    allow.ok === true && Array.isArray(allow.value) && !allow.value.includes('*'),
    JSON.stringify(allow));
  fs.rmSync(wsA, { recursive: true, force: true }); fs.rmSync(wsB, { recursive: true, force: true });
}

// 契约：子进程策略链落点随子进程 HOME——请求前 home2 无 policy-key；
//   经 initialize + ALLOW 无副作用请求（exec_guarded_command: git status，完整走
//   子进程模块加载 resolvePolicyKeyFile → 请求处理 auditCommand/loadPolicy 链）后，
//   home2 内 policy-key 已写入且非空，且响应真实到达。
//   判别力：若子进程策略写入逸出其 HOME（写 ISO_HOME/真实用户目录），home2 断言必红。
{
  const wsC = mkWs();
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-iso-home-child-'));
  const home2Key = path.join(home2, '.config', 'kilo', 'policy-key');
  try {
    const keyAbsentBefore = !fs.existsSync(home2Key);
    // callGov env 拼装序 envExtra 最后——HOME/USERPROFILE 覆盖 ISO_HOME 指向 home2。
    const r = await callGov(wsC, { HOME: home2, USERPROFILE: home2, MCP_ROLE: 'main' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'exec_guarded_command', arguments: { command: 'git status' } } },
    ]);
    let keyNonEmpty = false;
    try { keyNonEmpty = fs.readFileSync(home2Key, 'utf8').trim().length > 0; } catch { /* 缺失/不可读 */ }
    check('governor-child-policy-key-lands-in-child-home',
      keyAbsentBefore && r.resps[1] !== undefined && fs.existsSync(home2Key) && keyNonEmpty,
      JSON.stringify({ keyAbsentBefore, keyLanded: fs.existsSync(home2Key), keyNonEmpty, resp: r.resps[1] !== undefined ? JSON.stringify(r.resps[1]).slice(0, 160) : null }));
  } finally {
    fs.rmSync(wsC, { recursive: true, force: true });
    fs.rmSync(home2, { recursive: true, force: true, maxRetries: 3 });
  }
}

console.log('summary: invariants=governor-surface-lock failures=' + failures);
try { fs.rmSync(ISO_HOME, { recursive: true, force: true }); } catch { /* 收尾清理失败不阻断（OS 兜底） */ }
process.exit(failures === 0 ? 0 : 1);