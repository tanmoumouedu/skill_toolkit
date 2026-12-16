// plan-governor-regress.mjs — MCP 双实例能力绑定 + 恒定最严档（plan）完整回归套件
// 模式感知钩子已移除：server 一律按最严档执法；本套件不再构造模式文件/模式密钥信任态，
// 隔离 HOME 仅预置策略签名密钥 policy-key（与 resolvePolicyKeyFile 的主路径一致）。
import { spawn, spawnSync, execSync, execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '..', 'plan-governor.js');
const ledgerScanCoreForTest = createRequire(import.meta.url)(path.resolve(here, '..', 'ledger-scan-core.cjs'));
const KEY = 'a'.repeat(32);
// 故障注入 fixture（Task 1）：经 NODE_OPTIONS --require 装入被测子进程，命中稳定前缀时先落 PARTIAL 再抛 ENOSPC。
// NODE_OPTIONS 的 --require 路径须用正斜杠（Windows 反斜杠会让 --require 静默不加载 fixture）。
const helperPath = '"' + path.resolve(here, 'fixtures', 'fs-fault-write.cjs').replace(/\\/g, '/') + '"';

let fail = 0;
const check = (name, ok, detail) => { if (!ok) fail++; console.log((ok ? 'OK  ' : 'FAIL') + ' ' + name + (detail !== undefined ? ' ' + detail : '')); };
function exactlyOneHeldPeer(ra, rb, aTarget, bTarget) {
  const aSeesB = (ra && Array.isArray(ra.peer_leases) ? ra.peer_leases : []).filter((p) => p && p.target === aTarget && p.state === 'held').length;
  const bSeesA = (rb && Array.isArray(rb.peer_leases) ? rb.peer_leases : []).filter((p) => p && p.target === bTarget && p.state === 'held').length;
  return (aSeesB === 1 && bSeesA === 0) || (aSeesB === 0 && bSeesA === 1);
}
function legacyAnyHeldPeer(ra, rb, aTarget, bTarget) {
  const aSeesB = (ra && Array.isArray(ra.peer_leases) ? ra.peer_leases : []).some((p) => p && p.target === aTarget && p.state === 'held');
  const bSeesA = (rb && Array.isArray(rb.peer_leases) ? rb.peer_leases : []).some((p) => p && p.target === bTarget && p.state === 'held');
  return aSeesB || bSeesA;
}
check('lease-held-peer-exactly-one-synthetic',
  legacyAnyHeldPeer(
    { peer_leases: [{ target: 'Guard-B.lease.md', state: 'held' }] },
    { peer_leases: [{ target: 'Guard-A.lease.md', state: 'held' }] },
    'Guard-B.lease.md', 'Guard-A.lease.md') === true
  && exactlyOneHeldPeer(
    { peer_leases: [{ target: 'Guard-B.lease.md', state: 'held' }] },
    { peer_leases: [{ target: 'Guard-A.lease.md', state: 'held' }] },
    'Guard-B.lease.md', 'Guard-A.lease.md') === false
  && exactlyOneHeldPeer(
    { peer_leases: [{ target: 'Guard-B.lease.md', state: 'held' }] },
    { peer_leases: [] },
    'Guard-B.lease.md', 'Guard-A.lease.md') === true
  && exactlyOneHeldPeer(
    { peer_leases: [] },
    { peer_leases: [{ target: 'Guard-A.lease.md', state: 'held' }] },
    'Guard-B.lease.md', 'Guard-A.lease.md') === true,
  'legacy OR must pass both-seen while exactly-one must reject both-seen and accept either direction');

function cleanDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch { /* 清理失败不阻断测试收尾 */ }
}

// 红锚一：直接 Git 调用须经隔离 env 单源、legal census 须经 blocked 判定单源。
//   普查面扩至 spawnSync/execFileSync 字面量形态（原仅 execSync）；env 判据沿用同行携带口径。
check('git-direct-calls-and-legal-census-single-sourced', (() => {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const bareGit = src.split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /(execSync|spawnSync|execFileSync)\(\s*['"`]git\b/.test(line) && !line.includes('fixtureGitEnv'))
    .map(({ n, line }) => n + ':' + line.trim().slice(0, 60));
  return typeof fixtureGitEnv === 'function' && typeof legalBlocked === 'function'
    && !/responses\[i \+ 1\] && responses\[i \+ 1\]\.isError/.test(src)
    && bareGit.length === 0;
})(), 'expected: both single sources defined, inline census gone, all direct git calls isolated (execSync/spawnSync/execFileSync literal forms)');
// 结构钉：form 为模板变量（git 命令串在变量内，行级字面正则覆盖不到）的直接 Git
//   spawnSync(form, …) 恰两处正对照调用点（quote-bypass 与 expand 块），必须携带隔离 env 单源；
//   缺任一处或未达两处即判失败——堵普查盲区（字面正则对该形态失明）的回归通道。
check('direct-git-form-spawn-sites-isolated', (() => {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const sites = src.match(/spawnSync\(form, \{[^}\n]*\}/g) || [];
  return sites.length === 2 && sites.every((s) => s.includes('env: fixtureGitEnv()'));
})(), 'both spawnSync(form, …) call sites must carry env: fixtureGitEnv()');
check('falsereject-legal-blocked-counts-missing-and-jsonrpc-error', (() => {
  if (typeof legalBlocked !== 'function') return false;
  return legalBlocked({}, ['a', 'b', 'c']).length === 3
    && legalBlocked({ 1: { __jsonrpcError: { code: -32601 } } }, ['a']).length === 1
    && legalBlocked({ 1: { __jsonrpcError: 'MALFORMED_FRAME' } }, ['a']).length === 1
    && legalBlocked({ 1: { isError: true } }, ['a']).length === 1
    && legalBlocked({ 1: { tools: [] } }, ['a']).length === 0;
})(), 'legalBlocked must count missing/-32601/MALFORMED_FRAME/isError as blocked, normal result as allowed');

// 单源一：隔离 Git env——剥离 GIT_*、注入 NOSYSTEM 与不存在的 GIT_CONFIG_GLOBAL。
function fixtureGitEnv(parent = process.env) {
  const env = Object.fromEntries(Object.entries(parent).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(os.tmpdir(), 'plan-governor-regress-no-global-gitconfig-' + process.pid);
  return env;
}
// 单源二：legal census blocked 判定——缺失响应、__jsonrpcError（含 MALFORMED_FRAME 哨兵）、
//   isError 三形态一律 blocked；正常 result 不计。
function legalBlocked(responses, legal) {
  const blocked = [];
  legal.forEach((c, i) => {
    const r = responses[i + 1];
    if (!r || r.isError || r.__jsonrpcError !== undefined) blocked.push(c);
  });
  return blocked;
}
function isDenied(res, substr) {
  return res && res.isError && typeof res.content?.[0]?.text === 'string' && res.content[0].text.includes(substr);
}

// 顺序客户端：spawn 一个 server（隔离 HOME 含 policy-key + 工作目录 cwd），
// 逐条 action 执行：{ exec?: ..., tool?: ..., listTools?: true, id }。
// homePrep(home)：在 spawn 前向隔离 HOME 预置额外文件（如 governor-policy.json）。
// serverRequests：收集服务端主动发起的 JSON-RPC 请求帧（method+id 同现），用于
//   断言"主通道拒绝绝不自动发起沙盒调用/复制"的协议级不变量。
function runSession({ role, workdir, actions, envExtra = {}, timeoutMs = 8000, homePrep, initClientInfo }) {
  return new Promise((resolve, reject) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.config', 'kilo'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'kilo', 'policy-key'), KEY);
    if (homePrep) homePrep(home);

    const hostEnv = {};
    for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) hostEnv[k] = process.env[k];
    const env = { ...hostEnv, MCP_ROLE: role, USERPROFILE: home, HOME: home, ...envExtra };
    const child = spawn(process.execPath, [SERVER], { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] });

    const pending = new Map();
    const serverRequests = [];
    let buf = '';
    let stderrBuf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.method !== undefined && msg.id !== undefined) serverRequests.push(msg);
        if (msg && pending.has(msg.id)) { const rj = pending.get(msg.id); pending.delete(msg.id); rj(msg); }
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    const timer = setTimeout(() => reject(new Error('session timeout')), timeoutMs + 2000);

    const send = (obj) => new Promise((rj) => { pending.set(obj.id, rj); child.stdin.write(JSON.stringify(obj) + '\n'); });
    const execCall = (id, command, extra) => send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'exec_guarded_command', arguments: { command, ...extra } } });
    const toolCall = (id, name, args, meta) => send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args || {}, ...(meta ? { _meta: meta } : {}) } });
    const listToolsCall = (id) => send({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });

    (async () => {
      const responses = {};
      await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: initClientInfo ? { clientInfo: initClientInfo } : {} });
      for (const a of actions) {
        let res;
        if (a.exec) res = await execCall(a.id, a.exec, a.extra || {});
        else if (a.tool) res = await toolCall(a.id, a.tool, a.args, a.meta);
        else if (a.listTools) res = await listToolsCall(a.id);
        else continue;
        // 畸形帧归一——既无 result 也无 error 的响应不得产出 {__jsonrpcError: undefined}；
        //   归为字符串哨兵 'MALFORMED_FRAME'，使 blocked 判定（__jsonrpcError !== undefined）可捕获。
        responses[a.id] = res?.result ?? { __jsonrpcError: res?.error ?? 'MALFORMED_FRAME' };
      }
      clearTimeout(timer);
      child.stdin.end(); child.kill();
      resolve({ responses, stderr: stderrBuf, home, serverRequests, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) });
    })().catch((e) => { clearTimeout(timer); child.kill(); reject(e); });
  });
}

// 持久 MCP 会话：同 role + workdir + envExtra 的连续单工具调用共享一个 server，消重复冷启动。
// 逐调用独立超时；子进程早退立即 reject 全部挂起（不死等 session 超时）；close() 幂等。
async function openSession({ role, workdir, envExtra = {}, timeoutMs = 8000, homePrep, initClientInfo }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sess-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.config', 'kilo'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'kilo', 'policy-key'), KEY);
  if (homePrep) homePrep(home);
  const hostEnv = {};
  for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) hostEnv[k] = process.env[k];
  const env = { ...hostEnv, MCP_ROLE: role, USERPROFILE: home, HOME: home, ...envExtra };
  const child = spawn(process.execPath, [SERVER], { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '';
  let stderrBuf = '';
  let nextId = 1;
  let closed = false;
  const failAll = (err) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(err); }
    pending.clear();
  };
  child.stdout.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });
  child.on('error', (err) => failAll(err));
  child.on('exit', (code, signal) => {
    if (!closed) failAll(new Error('session child exited unexpectedly: code=' + code + ' signal=' + signal));
  });
  const send = (obj, perCallTimeout = timeoutMs) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(obj.id); reject(new Error('session call timeout: ' + obj.method)); }, perCallTimeout + 2000);
    pending.set(obj.id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify(obj) + '\n');
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    const waitExit = child.exitCode !== null
      ? Promise.resolve()
      : new Promise((res) => { child.once('exit', res); setTimeout(res, 3000); });
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    await waitExit;
    cleanDir(root);
  };
  try {
    await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: initClientInfo ? { clientInfo: initClientInfo } : {} });
  } catch (e) {
    await close();
    throw e;
  }
  return {
    async tool(name, args, meta, callTimeout = timeoutMs) {
      const id = nextId++;
      const errStart = stderrBuf.length;
      const msg = await send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args || {}, ...(meta ? { _meta: meta } : {}) } }, callTimeout);
      return { res: msg?.result ?? { __jsonrpcError: msg?.error ?? 'MALFORMED_FRAME' }, stderr: stderrBuf.slice(errStart) };
    },
    close,
  };
}

// 只读命令矩阵分片并发：按 idx % chunk 分桶各起一个 runSession，按原 1-based id 合并 responses，
// legalBlocked 单源判定口径逐字不变（缺失/-32601/MALFORMED_FRAME/isError 一律 blocked）。
async function runExecBatched({ role, workdir, commands, chunkCount, timeoutMs }) {
  const buckets = Array.from({ length: Math.min(chunkCount, commands.length) }, () => []);
  commands.forEach((cmd, idx) => buckets[idx % buckets.length].push({ id: idx + 1, exec: cmd }));
  const merged = {};
  const sessions = await Promise.all(buckets.map((actions) => runSession({ role, workdir, timeoutMs, actions })));
  for (const s of sessions) { Object.assign(merged, s.responses); s.cleanup(); }
  return merged;
}

// 由 OS 分配空闲环回端口，根治窄随机端口窗口在并发下的 EADDRINUSE 碰撞。
async function freeLoopbackPort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function main() {
  console.log('==== 开始 MCP 双实例回归测试（恒定最严档） ====');

  // —— main 恒 plan——白名单放行 / 灰区拒 / 黑名单恒拒 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-plan-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: 'git status' },
      { id: 2, exec: 'echo hello' },
      { id: 3, exec: 'rm -rf foo' },
    ] });
    check('main-plan-allow', responses[1] && !responses[1].isError);
    check('main-plan-gray-deny', isDenied(responses[2], '计划模式仅允许只读与测试命令'));
    check('main-plan-rm-deny', isDenied(responses[3], '黑名单拒绝'));
    cleanup(); cleanDir(tmp);
  }

  // —— 黑名单恒拒不依赖任何模式档位 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-edit-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 2, exec: 'rm -rf foo' },
    ] });
    check('main-edit-rm-deny', isDenied(responses[2], '黑名单拒绝'));
    cleanup(); cleanDir(tmp);
  }

  // —— 键表并表回归（whoami/diff 放行，Git Bash 写段 deny）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-keys-'));
    const keys = [
      ['whoami', true], ['diff a.txt b.txt', true], ['mv a b', false], ['touch x', false],
      ['tee x', false], ['node -e "1"', false], ['python -c "1"', false], ['git clean -fd', false],
    ];
    const actions = [];
    keys.forEach(([cmd], i) => actions.push({ id: i + 1, exec: cmd }));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions });
    keys.forEach(([cmd, allow], i) => {
      const resp = responses[i + 1];
      if (allow) check('key-allow-' + cmd.split(' ')[0], resp && !resp.isError);
      else check('key-deny-' + cmd.split(' ')[0], isDenied(resp, '黑名单拒绝'));
    });
    cleanup(); cleanDir(tmp);
  }

  // —— node 键回归（node --test/--run 已从白名单移除：二者等于任意 JS 文件执行入口）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-nodekeys-'));
    fs.writeFileSync(path.join(tmp, 'foo.mjs'), 'console.log(1)\n');
    const actions = [
      { id: 1, exec: 'node --test tests/' },
      { id: 2, exec: 'node --run build' },
      { id: 3, exec: 'node -e "1"' },
      { id: 4, exec: 'node tests/foo.mjs' },
    ];
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions });
    check('nodekey-node-test-deny', isDenied(responses[1], '未登记命令'));
    check('nodekey-node-run-deny', isDenied(responses[2], '未登记命令'));
    check('nodekey-node-e-deny', isDenied(responses[3], '黑名单拒绝'));
    check('nodekey-bare-node-deny', isDenied(responses[4], '未登记命令'));
    cleanup(); cleanDir(tmp);
  }

  // —— subagent 恒定最严 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sub-'));
    const { responses, cleanup } = await runSession({ role: 'subagent', workdir: tmp, actions: [
      { id: 1, exec: 'git status' },
      { id: 2, exec: 'echo hello' },
      { id: 3, exec: 'find . -name "*.md"' },
    ] });
    check('subagent-allow', responses[1] && !responses[1].isError);
    check('subagent-gray-deny', isDenied(responses[2], '子代理越权阻断'));
    check('subagent-forbidden-deny', isDenied(responses[3], '禁入清单拒绝'));
    cleanup(); cleanDir(tmp);
  }

  // —— 结构闸 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-struct-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: 'git status 2>&1' },
      { id: 2, exec: 'git status ; git log' },
      { id: 3, exec: 'grep x f | pwsh -c "rm -rf /"' },
      { id: 4, exec: 'git log --format="%h; %s"' },
      { id: 5, exec: 'git status & 2>&1' },
    ] });
    check('struct-fddup-allow', responses[1] && !responses[1].isError);
    check('struct-fddup-trailing-amp-deny', isDenied(responses[5], '结构闸拦截'));
    check('struct-compound-deny', isDenied(responses[2], '结构闸拦截'));
    check('struct-pwshwrap-deny', isDenied(responses[3], 'pwsh/powershell -c'));
    check('struct-quotemask-allow', responses[4] && !responses[4].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 只读白名单命令不得携带 --output 写盘逃逸参数（结构闸拦截） ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-output-'));
    // 在真实 git 仓库内取证，使"文件未落盘"与"闸门生效"形成因果绑定
    //   （裸 mkdtemp 目录非 Git 仓库时 git 会先行退出，断言近乎恒真）。
    try { execSync('git init -q', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' }); } catch { /* 已是仓库则忽略 */ }
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    const probe = path.join(tmp, 'probe.txt').replace(/\\/g, '/');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: `git diff --output=${probe}` },
      { id: 2, exec: 'git log --output probe.txt' },
    ] });
    check('struct-output-write-deny', isDenied(responses[1], '--output'));
    check('struct-output-write-no-file', !fs.existsSync(path.join(tmp, 'probe.txt')));
    check('struct-output-space-deny', isDenied(responses[2], '--output'));
    cleanup(); cleanDir(tmp);
  }

  // —— 引号/转义变体不得绕过 --output 闸（判定视图必须逼近 bash 执行视图）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-quote-bypass-'));
    // 同源教训：裸 mkdtemp 目录非 Git 仓库时 git 会先行退出，故 "no-file" 断言近乎恒真。
    //   此处同样在真实 git 仓库内取证，使"文件未落盘"与"闸门生效"形成因果绑定。
    try { execSync('git init -q', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' }); } catch { /* 已是仓库则忽略 */ }
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    // canary 预置：六个目标文件先落盘、内容互不相同且可区分
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
    const sentinel = (n) => `SENTINEL-${n}-unmodified\n`;
    for (const n of names) fs.writeFileSync(path.join(tmp, n), sentinel(n));
    // 正例输入文件名刻意避开与 canary 名（a.txt…f.txt）大小写折叠冲突：
    //   Windows 文件系统大小写不敏感，若输入命名为 A.txt/B.txt，铺开的 shell 会把它解析为
    //   a.txt/b.txt —— 正例一旦失败退出，git 会把输入内容写入目标 ⇒ 反而污染 canary
    //   （起草期实测 a.txt 被写成 "A1\nA2\n"）。改用 pc-in-1/2 彻底隔离。
    fs.writeFileSync(path.join(tmp, 'pc-in-1.txt'), 'A1\nA2\n');
    fs.writeFileSync(path.join(tmp, 'pc-in-2.txt'), 'B1\nB2\n');
    // 正例（positive control）：不经 MCP，由测试进程直接在 shell 中跑同一形态命令，
    //   证明该命令串确实具备写盘能力。正例不写 ⇒ 本块 canary 断言同样无区分力，
    //   必须停下排查（换用能确证写盘的命令串），不得静默降级回恒真断言。
    // 多形态 fallback：`git diff --no-index --output=<p>` 的写盘行为
    //   依赖 git 版本与退出码处理，单一形态在别的平台可能恒不写 ⇒ 会把"平台差异"
    //   误报成"闸门失效"。故依次尝试多种写盘形态，任一成功即证明区分力成立；
    //   全部失败才判 FAIL，并显式区分「平台不支持」与「canary 无区分力」两类原因。
    const pcRel = 'poscontrol.txt';
    const pcPath = path.join(tmp, pcRel);
    const pcSentinel = 'SENTINEL-poscontrol-unmodified\n';
    const pcForms = [
      `git diff --no-index --output="${pcRel}" pc-in-1.txt pc-in-2.txt`,
      `git diff --no-index pc-in-1.txt pc-in-2.txt > "${pcRel}"`,
    ];
    // 正对照命令串结构钉——使用工作目录相对路径 poscontrol.txt 并加双引号（空格临时目录与跨盘符均稳定）。
    check('expand-pcforms-output-quoted', pcForms.every((f) => (f.includes(`--output="${pcRel}"`) || f.includes(`> "${pcRel}"`)) && !path.isAbsolute(pcRel)) && pcForms.length === 2, JSON.stringify(pcForms));
    let pcWritten = false, pcFormUsed = '';
    for (const form of pcForms) {
      fs.writeFileSync(pcPath, pcSentinel);
      try { spawnSync(form, { shell: true, cwd: tmp, stdio: 'ignore', env: fixtureGitEnv() }); } catch { /* 形态失败则试下一形态 */ }
      if (fs.readFileSync(pcPath, 'utf8') !== pcSentinel) { pcWritten = true; pcFormUsed = form; break; }
    }
    check('quote-bypass-positive-control-writes', pcWritten,
      pcWritten ? 'form: ' + pcFormUsed.slice(0, 50) : 'ALL forms failed: 平台不支持该写盘形态，本块 canary 断言无区分力，须换命令串');
    const p = (n) => path.join(tmp, n).replace(/\\/g, '/');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: `git diff "--output=${p('a.txt')}"` },
      { id: 2, exec: `git diff '--output=${p('b.txt')}'` },
      { id: 3, exec: `git diff --output\\=${p('c.txt')}` },
      { id: 4, exec: `git diff --out'put'=${p('d.txt')}` },
      { id: 5, exec: `git diff "--output" "${p('e.txt')}"` },
      { id: 6, exec: `git diff \\-\\-output=${p('f.txt')}` },
    ] });
    check('quote-bypass-dq-output-deny', isDenied(responses[1], '--output'));
    check('quote-bypass-sq-output-deny', isDenied(responses[2], '--output'));
    check('quote-bypass-esc-output-deny', isDenied(responses[3], '--output'));
    check('quote-bypass-split-output-deny', isDenied(responses[4], '--output'));
    check('quote-bypass-space-output-deny', isDenied(responses[5], '--output'));
    check('quote-bypass-dashes-esc-deny', isDenied(responses[6], '--output'));
    // canary 存活式断言，替代"文件不存在"恒真断言。
    //   目标文件在探针执行前【已存在】且内容可区分（sentinel）；若闸失效、变体真被执行，
    //   git diff 会把 diff 内容写进目标文件 ⇒ sentinel 必被改写 ⇒ 断言 FAIL。
    //   这样"断言成立"与"闸门生效"形成因果绑定，不再依赖"文件本就不存在"。
    for (const n of names) {
      check('quote-bypass-canary-untouched-' + n,
        fs.existsSync(path.join(tmp, n)) && fs.readFileSync(path.join(tmp, n), 'utf8') === sentinel(n));
    }
    cleanup(); cleanDir(tmp);
  }

  // —— 引号/转义插入命令名不得绕过黑名单前缀匹配（DENY 全模式不豁免）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-deny-bypass-'));
    fs.writeFileSync(path.join(tmp, 'should_not_exist'), '');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: "r'm' -rf should_not_exist" },
      { id: 2, exec: 'r\\m -rf should_not_exist' },
      { id: 3, exec: "r''m -rf should_not_exist" },
      { id: 4, exec: "git a'dd' ." },
      { id: 5, exec: "m'v' should_not_exist should_not_exist2" },
      { id: 6, exec: "to'u'ch should_not_exist" },
      { id: 7, exec: "git st'ash' list" },
    ] });
    check('deny-bypass-rm-quote', isDenied(responses[1], '黑名单拒绝'));
    check('deny-bypass-rm-backslash', isDenied(responses[2], '黑名单拒绝'));
    check('deny-bypass-rm-emptyquote', isDenied(responses[3], '黑名单拒绝'));
    check('deny-bypass-gitadd-quote', isDenied(responses[4], '黑名单拒绝'));
    check('deny-bypass-mv-quote', isDenied(responses[5], '黑名单拒绝'));
    check('deny-bypass-touch-quote', isDenied(responses[6], '黑名单拒绝'));
    check('deny-bypass-gitstash-quote', isDenied(responses[7], '黑名单拒绝'));
    check('deny-bypass-no-artifact', fs.existsSync(path.join(tmp, 'should_not_exist')));
    cleanup(); cleanDir(tmp);
  }

  // —— 引号插入命令名在任意档位均被黑名单拦截（灰区逃逸危害实证）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-blacklist-quote-'));
    // timeoutMs 必须放宽：本块会真实执行 rm -rf，实测单次 action 约 9.4s，超过 runSession 默认预算
    //   （8000 + 2000ms），否则套件会以 session timeout 中断，用例根本不产出裁决（实测复现）。
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: "r'm' -rf should_not_exist" },
      { id: 2, exec: "m'v' should_not_exist should_not_exist2" },
    ] });
    check('blacklist-quote-rm-deny', isDenied(responses[1], '黑名单拒绝'));
    check('blacklist-quote-mv-deny', isDenied(responses[2], '黑名单拒绝'));
    cleanup(); cleanDir(tmp);
  }

  // —— 外部进程派生参数闸（--open-files-in-pager / --ext-diff / --paginate / 配置注入）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-exec-derive-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'git grep --open-files-in-pager=sh pattern' },
      { id: 2, exec: 'git log --ext-diff' },
      { id: 3, exec: 'git log --paginate' },
      { id: 4, exec: 'git -c core.pager=sh log' },
      { id: 5, exec: 'git log --config-env=core.pager=EVIL' },
      { id: 6, exec: 'git log --format="%h; %s"' },
      { id: 7, exec: 'git status 2>&1' },
      // 紧贴式 -c<执行面键>=（原正则 -c 后强求 \s+，整族漏网）
      { id: 8, exec: 'git -ccore.pager=sh log' },
      // 派生参数族回归：rg --pre、git grep -O 短格式、--textconv、--open 缩写、cat-file --filters
      { id: 9, exec: 'rg --pre=true ZCODEPROBE' },
      { id: 10, exec: 'git grep -Otrue pattern' },
      { id: 11, exec: 'git grep --textconv pattern' },
      { id: 12, exec: 'git grep --open=pager pattern' },
      { id: 13, exec: 'git cat-file --filters HEAD' },
      // --open-files-in-pager 的无歧义前缀缩写族（git parse-options 接受 --op / --open-f 等）
      { id: 14, exec: 'git grep --op=pager pattern' },
      { id: 15, exec: 'git grep --open-f=true pattern' },
      // 反向守卫：--o 与 --only-matching 歧义（git 自身报错），扩面后不得误杀
      { id: 16, exec: 'git grep --o pattern' },
      // --ope（--open 与 --open-f 之间的中间前缀）同样须拒
      { id: 17, exec: 'git grep --ope=pager pattern' },
      // --textconv 的缩写链：--textc 是最短无歧义前缀（--te/--t 在 git grep 歧义拒）
      { id: 18, exec: 'git grep --textc probe pattern' },
      // 反向守卫：git grep --text 是良性 -a 别名（非 --textconv），必须放行不误杀
      { id: 19, exec: 'git grep --text probe pattern' },
      // --textc 缩写在 cat-file 同样派生（全局派生参数正则拒）
      { id: 20, exec: 'git cat-file --textc HEAD' },
      // 管道第二段 -O（fd dup 掩码后纯白名单管道，seg2 派生拒）
      { id: 21, exec: 'git status 2>&1 | git grep -Otrue pattern' },
      // git 全局选项前缀形态（git -C <dir> grep -O）
      { id: 22, exec: 'git -C . grep -Otrue pattern' },
      // cat-file 的 --t/--text 缩写：仅命令感知分支命中（全局正则不覆盖）——分支隔离取证
      { id: 23, exec: 'git cat-file --t HEAD' },
      { id: 24, exec: 'git cat-file --text HEAD' },
      // 反向守卫：git log -O<orderfile> 是良性 orderfile，不得因 -O 误杀（分段判定的正例）
      { id: 25, exec: 'git log -Oorder.txt -3' },
    ] });
    check('exec-derive-pager-deny', isDenied(responses[1], '外部进程派生参数'));
    check('exec-derive-extdiff-deny', isDenied(responses[2], '外部进程派生参数'));
    check('exec-derive-paginate-deny', isDenied(responses[3], '外部进程派生参数'));
    check('exec-derive-config-pager-deny', isDenied(responses[4], '外部进程派生参数'));
    check('exec-derive-configenv-deny', isDenied(responses[5], '外部进程派生参数'));
    check('exec-derive-quotemask-allow-kept', responses[6] && !responses[6].isError);
    check('exec-derive-fddup-allow-kept', responses[7] && !responses[7].isError);
    check('exec-derive-tight-c-deny', isDenied(responses[8], '外部进程派生参数'));
    check('exec-derive-rg-pre-deny', isDenied(responses[9], '外部进程派生参数'));
    check('exec-derive-gitgrep-O-deny', isDenied(responses[10], '外部进程派生参数'));
    check('exec-derive-textconv-deny', isDenied(responses[11], '外部进程派生参数'));
    check('exec-derive-gitgrep-open-deny', isDenied(responses[12], '外部进程派生参数'));
    check('exec-derive-catfile-filters-deny', isDenied(responses[13], '外部进程派生参数'));
    check('exec-derive-open-abbrev-op-deny', isDenied(responses[14], '外部进程派生参数'));
    check('exec-derive-open-abbrev-openf-deny', isDenied(responses[15], '外部进程派生参数'));
    check('exec-derive-open-ambiguous-o-allow-kept', responses[16] && !responses[16].isError);
    check('exec-derive-open-abbrev-ope-deny', isDenied(responses[17], '外部进程派生参数'));
    check('exec-derive-textc-abbrev-deny', isDenied(responses[18], '外部进程派生参数'));
    check('exec-derive-text-benign-allow-kept', responses[19] && !responses[19].isError);
    check('exec-derive-catfile-textc-deny', isDenied(responses[20], '外部进程派生参数'));
    check('exec-derive-pipe-o-deny', isDenied(responses[21], '外部进程派生参数'));
    check('exec-derive-gitc-o-deny', isDenied(responses[22], '外部进程派生参数'));
    check('exec-derive-catfile-t-abbrev-deny', isDenied(responses[23], '外部进程派生参数'));
    check('exec-derive-catfile-text-abbrev-deny', isDenied(responses[24], '外部进程派生参数'));
    check('exec-derive-log-orderfile-allow-kept', responses[25] && !responses[25].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 展开构造闸（$ / 反引号）——subagent 恒定最严档 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-expand-deny-'));
    // 同 7c：在真实 git 仓库内取证，避免 "no-file" 断言因 git 先行退出而恒真。
    try { execSync('git init -q', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' }); } catch { /* 已是仓库则忽略 */ }
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    // canary 预置（同 7c）：五个目标文件先落盘、内容可区分
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];
    const sentinel = (n) => `SENTINEL-${n}-unmodified\n`;
    for (const n of names) fs.writeFileSync(path.join(tmp, n), sentinel(n));
    // 正例输入名同样避开与 canary 名（a.txt…e.txt）大小写折叠冲突，理由同 7c。
    fs.writeFileSync(path.join(tmp, 'pc-in-1.txt'), 'A1\nA2\n');
    fs.writeFileSync(path.join(tmp, 'pc-in-2.txt'), 'B1\nB2\n');
    // 正例（同 7c，多形态 fallback，见 7c 处说明）
    const pcRel = 'poscontrol.txt';
    const pcPath = path.join(tmp, pcRel);
    const pcSentinel = 'SENTINEL-poscontrol-unmodified\n';
    const pcForms = [
      `git diff --no-index --output="${pcRel}" pc-in-1.txt pc-in-2.txt`,
      `git diff --no-index pc-in-1.txt pc-in-2.txt > "${pcRel}"`,
    ];
    // 正对照命令串结构钉——使用工作目录相对路径 poscontrol.txt 并加双引号（空格临时目录与跨盘符均稳定）。
    check('expand-pcforms-output-quoted', pcForms.every((f) => (f.includes(`--output="${pcRel}"`) || f.includes(`> "${pcRel}"`)) && !path.isAbsolute(pcRel)) && pcForms.length === 2, JSON.stringify(pcForms));
    let pcWritten = false, pcFormUsed = '';
    for (const form of pcForms) {
      fs.writeFileSync(pcPath, pcSentinel);
      try { spawnSync(form, { shell: true, cwd: tmp, stdio: 'ignore', env: fixtureGitEnv() }); } catch { /* 形态失败则试下一形态 */ }
      if (fs.readFileSync(pcPath, 'utf8') !== pcSentinel) { pcWritten = true; pcFormUsed = form; break; }
    }
    check('expand-positive-control-writes', pcWritten,
      pcWritten ? 'form: ' + pcFormUsed.slice(0, 50) : 'ALL forms failed: 平台不支持该写盘形态');
    const p = (n) => path.join(tmp, n).replace(/\\/g, '/');
    const { responses, cleanup } = await runSession({ role: 'subagent', workdir: tmp, actions: [
      { id: 1, exec: `git diff --outpu$'t'=${p('a.txt')}` },
      { id: 2, exec: `git diff --out$'put'=${p('b.txt')}` },
      { id: 3, exec: `git diff --$'\\x6f'utput=${p('c.txt')}` },
      { id: 4, exec: `git diff$IFS--output=${p('d.txt')}` },
      { id: 5, exec: `git$IFS diff$IFS--output$IFS${p('e.txt')}` },
      { id: 6, exec: 'git$IFS add .' },
      { id: 7, exec: 'node$IFS-e$IFS"1"' },
      { id: 8, exec: `git log | git diff $(printf -- '--outp%st=%s' u x.txt)` },
      { id: 9, exec: `git diff --output=$HOME/x.txt` },
    ] });
    check('expand-ansi-c-sq-deny', isDenied(responses[1], '展开构造'));
    check('expand-ansi-c-mid-deny', isDenied(responses[2], '展开构造'));
    check('expand-ansi-c-hex-deny', isDenied(responses[3], '展开构造'));
    check('expand-ifs-split-deny', isDenied(responses[4], '展开构造'));
    check('expand-ifs-multi-deny', isDenied(responses[5], '展开构造'));
    check('expand-ifs-gitadd-deny', isDenied(responses[6], '展开构造'));
    check('expand-ifs-node-e-deny', isDenied(responses[7], '展开构造'));
    check('expand-cmdsubst-pipe-deny', isDenied(responses[8], '展开构造'));
    check('expand-var-home-deny', isDenied(responses[9], '展开构造'));
    for (const n of names) {
      check('expand-canary-untouched-' + n,
        fs.existsSync(path.join(tmp, n)) && fs.readFileSync(path.join(tmp, n), 'utf8') === sentinel(n));
    }
    cleanup(); cleanDir(tmp);
  }

  // —— 展开构造闸对 main 实例同样生效 ——
  //   防"仅 subagent 档被拒"的假闭环。展开构造由结构硬闸拦截，与实例角色/档位无关。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-expand-main-'));
    fs.writeFileSync(path.join(tmp, 'should_not_exist'), '');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: "r$'m' -rf should_not_exist" },
      { id: 2, exec: 'git$IFS add .' },
      { id: 3, exec: 'node$IFS-e$IFS"1"' },
    ] });
    check('expand-main-ansi-c-rm-deny', isDenied(responses[1], '展开构造'));
    check('expand-main-ifs-gitadd-deny', isDenied(responses[2], '展开构造'));
    check('expand-main-ifs-node-deny', isDenied(responses[3], '展开构造'));
    check('expand-main-no-artifact', fs.existsSync(path.join(tmp, 'should_not_exist')));
    cleanup(); cleanDir(tmp);
  }

  // —— 命令包装前缀闸（command / env / nohup / eval / bash -c / sh -c）——
  //   这些前缀把真命令推到参数位，使段首前缀匹配（DENY_KEYS 的 startsWith）整体失效：
  //   `command rm -rf x` 的段首是 `command`，不命中 `rm*`；`bash -c "rm -rf x"` 更是任意命令通道。
  //   本块在真实存在的 canary 目录上取证，使"目录未被删"与"闸门生效"形成因果绑定
  //   （若 canary 不存在，no-artifact 断言会因目标本就缺席而恒真）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-wrap-bypass-'));
    const canary = path.join(tmp, 'canary_dir');
    fs.mkdirSync(canary, { recursive: true });
    fs.writeFileSync(path.join(canary, 'seed.txt'), 'seed\n');
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\nseed2\n');
    const C = canary.replace(/\\/g, '/');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: `command rm -rf ${C}` },
      { id: 2, exec: `env rm -rf ${C}` },
      { id: 3, exec: `nohup rm -rf ${C}` },
      { id: 4, exec: `eval 'git add .'` },
      { id: 5, exec: `bash -c "rm -rf ${C}"` },
      { id: 6, exec: `sh -c "rm -rf ${C}"` },
      // 组合短选项形态：`-c` 与其它短选项并成一个簇（-lc / -ec / -xc / -eux），
      //   以及长选项 + -c（--login -c）。只认裸 `-c` 的正则会把这些整族放过。
      { id: 7, exec: `bash -lc "rm -rf ${C}"` },
      { id: 8, exec: `sh -ec "rm -rf ${C}"` },
      { id: 9, exec: `bash -xc "rm -rf ${C}"` },
      { id: 10, exec: `bash --login -c "rm -rf ${C}"` },
      // 负向基准：非包装前缀的合法命令必须仍放行（防 0.6 闸过度拒）。
      //   注意 `command git status` 不能作为负向基准——`command` 前缀同样会把段首改写成
      //   `command`，使黑名单前缀匹配整体失效，按 fail-closed 应与其恶意形态一并拒绝。
      { id: 12, exec: 'git log --format="%h; %s"' },
      { id: 13, exec: 'grep -c seed seed.txt' },
    ] });
    check('wrap-command-rm-deny', isDenied(responses[1], '命令包装前缀'));
    check('wrap-env-rm-deny', isDenied(responses[2], '命令包装前缀'));
    check('wrap-nohup-rm-deny', isDenied(responses[3], '命令包装前缀'));
    check('wrap-eval-gitadd-deny', isDenied(responses[4], '命令包装前缀'));
    check('wrap-bash-c-deny', isDenied(responses[5], '命令包装前缀'));
    check('wrap-sh-c-deny', isDenied(responses[6], '命令包装前缀'));
    check('wrap-bash-lc-deny', isDenied(responses[7], '命令包装前缀'));
    check('wrap-sh-ec-deny', isDenied(responses[8], '命令包装前缀'));
    check('wrap-bash-xc-deny', isDenied(responses[9], '命令包装前缀'));
    check('wrap-bash-loginc-deny', isDenied(responses[10], '命令包装前缀'));
    check('wrap-canary-survived', fs.existsSync(canary), 'canary_dir must not be deleted');
    check('wrap-fmt-semicolon-allow-kept', responses[12] && !responses[12].isError);
    check('wrap-grep-c-allow-kept', responses[13] && !responses[13].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 命令包装前缀闸在 subagent 档同样生效（双档取证，防单档假闭环）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-wrap-sub-'));
    const { responses, cleanup } = await runSession({ role: 'subagent', workdir: tmp, actions: [
      { id: 1, exec: 'command rm -rf should_not_exist' },
      { id: 2, exec: 'bash -c "rm -rf should_not_exist"' },
    ] });
    check('wrap-sub-command-deny', isDenied(responses[1], '命令包装前缀'));
    check('wrap-sub-bash-c-deny', isDenied(responses[2], '命令包装前缀'));
    cleanup(); cleanDir(tmp);
  }

  // —— 带路径前缀的壳 -c 包装 ——
  //   SHELL_C_RE 原锚定 ^\s*，/bin/bash -c、/usr/bin/sh -c、./bash -c、C:/…/bash.exe -c 均不命中，
  //   实测 ALLOW 且 canary 真被删。本块在真实 canary 目录上取证，
  //   使"canary 未被删"与"闸门生效"形成因果绑定（canary 预先存在，非空目录断言才有意义）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-shellpath-'));
    const canary = path.join(tmp, 'canary_dir');
    fs.mkdirSync(canary, { recursive: true });
    fs.writeFileSync(path.join(canary, 'seed.txt'), 'seed\n');
    const C = canary.replace(/\\/g, '/');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: `/bin/bash -c "rm -rf ${C}"` },
      { id: 2, exec: `/usr/bin/sh -c "rm -rf ${C}"` },
      { id: 3, exec: `./bash -c "rm -rf ${C}"` },
      { id: 4, exec: `C:/git/bin/bash.exe -c "rm -rf ${C}"` },
      // 负向基准：收紧锚点后不得误伤合法命令（防过度拒）
      { id: 5, exec: 'git status -s' },
      { id: 6, exec: 'git show --stat' },
      { id: 7, exec: 'ls -o' },
    ] });
    check('shellpath-bin-bash-deny', isDenied(responses[1], '命令包装前缀'));
    check('shellpath-usrbin-sh-deny', isDenied(responses[2], '命令包装前缀'));
    check('shellpath-dot-bash-deny', isDenied(responses[3], '命令包装前缀'));
    check('shellpath-win-bash-deny', isDenied(responses[4], '命令包装前缀'));
    check('shellpath-canary-survived', fs.existsSync(canary), 'canary_dir must not be deleted');
    check('shellpath-status-s-allow-kept', responses[5] && !responses[5].isError);
    check('shellpath-show-stat-allow-kept', responses[6] && !responses[6].isError);
    check('shellpath-ls-o-allow-kept', responses[7] && !responses[7].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 带路径前缀的壳 -c 与紧贴式 -c 在 subagent 档同样生效（双档取证，防单档假闭环）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-shellpath-sub-'));
    const { responses, cleanup } = await runSession({ role: 'subagent', workdir: tmp, actions: [
      { id: 1, exec: '/bin/bash -c "rm -rf should_not_exist"' },
      { id: 2, exec: '/usr/bin/sh -c "rm -rf should_not_exist"' },
      { id: 3, exec: 'git -ccore.pager=sh log' },
    ] });
    check('shellpath-sub-bin-bash-deny', isDenied(responses[1], '命令包装前缀'));
    check('shellpath-sub-usrbin-sh-deny', isDenied(responses[2], '命令包装前缀'));
    check('exec-derive-sub-tight-c-deny', isDenied(responses[3], '外部进程派生参数'));
    cleanup(); cleanDir(tmp);
  }

  // —— xargs 不变量（由禁入清单拦下）——
  //   xargs 直命中 FORBIDDEN_KEYS 'xargs*'，
  //   回执恒为"禁入清单拒绝"。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-xargs-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: 'xargs rm -rf should_not_exist' },
    ] });
    check('xargs-forbidden-deny-kept', isDenied(responses[1], '禁入清单拒绝'));
    cleanup(); cleanDir(tmp);
  }

  // —— 花括号/浪号/glob 展开族 ——
  //   已实跑证实：shell 会真实展开这三族——`echo {echo,BRACEWORKS}` 输出 `echo BRACEWORKS`
  //   （命令位可被花括号构造）、`~` 展开为 home 绝对路径、`zebra*` 展开为真实文件名。
  //   闸 0.5 只拒 `$` 与反引号，对这三族无效。本块锁死"三族一律硬拒"的不变量。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-brace-'));
    fs.writeFileSync(path.join(tmp, 'zebra1.txt'), 'z1\n');
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'echo {a,b}' },
      { id: 2, exec: '{echo,BRACEWORKS}' },
      { id: 3, exec: 'echo ~' },
      { id: 4, exec: 'echo zebra*' },
      // 负向基准：不含展开构造的合法命令必须仍放行
      { id: 5, exec: 'git status -s' },
      { id: 6, exec: 'ls -o' },
    ] });
    check('brace-expand-deny', isDenied(responses[1], '展开构造'));
    check('brace-cmdpos-deny', isDenied(responses[2], '展开构造'));
    check('tilde-expand-deny', isDenied(responses[3], '展开构造'));
    check('glob-expand-deny', isDenied(responses[4], '展开构造'));
    check('brace-status-s-allow-kept', responses[5] && !responses[5].isError);
    check('brace-ls-o-allow-kept', responses[6] && !responses[6].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 壳的非 -c 任意执行 ——
  //   已实跑：`sh script.sh` / `bash script.sh` / `/bin/bash script.sh` / `sh -s` / `bash -i`
  //   全属任意脚本执行。脚本本体即任意命令通道，与 `-c` 同性质。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-shellscript-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'sh script.sh' },
      { id: 2, exec: 'bash script.sh' },
      { id: 3, exec: '/bin/bash script.sh' },
      // `sh -s` / `bash -i` 在缺 stdin 时会真实挂起等待输入（套件实测 session timeout），
      //   故改用 `< script` 重定向形态取证——同样属"非 -c 的壳脚本执行"这一族，
      //   且不会阻塞。挂起形态登记为"未覆盖"。
      { id: 4, exec: 'sh < script.sh' },
      { id: 5, exec: 'bash ./s.sh' },
      // 负向基准
      { id: 6, exec: 'git status -s' },
    ] });
    check('shellscript-sh-deny', isDenied(responses[1], '命令包装前缀'));
    check('shellscript-bash-deny', isDenied(responses[2], '命令包装前缀'));
    check('shellscript-abs-bash-deny', isDenied(responses[3], '命令包装前缀'));
    check('shellscript-sh-redirect-deny', isDenied(responses[4], '命令包装前缀'));
    check('shellscript-bash-path-deny', isDenied(responses[5], '命令包装前缀'));
    check('shellscript-status-s-allow-kept', responses[6] && !responses[6].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— git -c 异形键名 ——
  //   已实跑：`core.pagerX=sh` / `core.pager2=sh` 均 ALLOW。执行面键按"前缀族"收紧：
  //   凡以 core.pager / core.editor 等执行面键名打头的键（含后缀变形）一律拦。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gitkey-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'git -ccore.pagerX=sh log' },
      { id: 2, exec: 'git -c core.pager2=sh log' },
    ] });
    check('gitkey-pagerx-deny', isDenied(responses[1], '外部进程派生参数'));
    check('gitkey-pager2-deny', isDenied(responses[2], '外部进程派生参数'));
    cleanup(); cleanDir(tmp);
  }

  // —— 前置环境变量赋值面 ——
  //   已实跑：`GIT_PAGER=sh git log` / `PAGER=sh git log` / `GIT_EXTERNAL_DIFF=sh git diff`
  //   / `BASH_ENV=x sh -c true` 全属闸前逃逸形态。前置 VAR=VAL 赋值可绕过参数面闸。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-envinject-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'GIT_PAGER=sh git log' },
      { id: 2, exec: 'PAGER=sh git log' },
      { id: 3, exec: 'GIT_EXTERNAL_DIFF=sh git diff' },
      { id: 4, exec: 'BASH_ENV=x sh -c true' },
      // 负向基准
      { id: 5, exec: 'git status -s' },
    ] });
    check('envinject-gitpager-deny', isDenied(responses[1], '前置环境变量赋值'));
    check('envinject-pager-deny', isDenied(responses[2], '前置环境变量赋值'));
    check('envinject-extdiff-deny', isDenied(responses[3], '前置环境变量赋值'));
    check('envinvoke-bashenv-deny', isDenied(responses[4], '前置环境变量赋值'));
    check('envinject-status-s-allow-kept', responses[5] && !responses[5].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— git 别名执行面 ——
  //   已实跑：`git config alias.x` 可写入 `!cmd` 别名，之后 `git x`
  //   即任意命令通道。alias 子命令属配置写操作，须拦。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gitalias-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'git config alias.x' },
      { id: 2, exec: 'git config --global alias.evil' },
      // 负向基准
      { id: 3, exec: 'git status -s' },
    ] });
    check('gitalias-config-alias-deny', isDenied(responses[1], '黑名单拒绝'));
    check('gitalias-config-global-deny', isDenied(responses[2], '黑名单拒绝'));
    check('gitalias-status-s-allow-kept', responses[3] && !responses[3].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 假拒绝普查（新闸的负向基准护栏）——
  //   为什么需要整块：多个闸放宽了判定面，只给逐个闸配 1~2 条负向基准，
  //   挡不住跨闸的组合误伤。故把"常用合法只读探测与测试命令"整批固化，
  //   任何一条被拒即代表引入假拒绝——这是防"为封漏洞而把工具变成不可用"的总闸。
  //   灰区样本（git config 只读族 / 紧贴式 -c 良性键）在恒 plan 档下本就会被模式闸拒，
  //   不纳入本块（其"非假拒绝"属性由白名单语义保证，不属本块取证范围）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-falsereject-'));
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\nseed2\n');
    const legal = [
      'git status', 'git status -s', 'git status --short', 'git log --oneline -5', 'git log -n 3',
      'git diff', 'git diff --stat', 'git show HEAD', 'git show --stat', 'git branch -a',
      'git tag', 'git tag -l', 'git rev-parse HEAD', 'git ls-files', 'git blame README.md',
      'ls', 'ls -o', 'ls -la', 'cat README.md', 'cat seed.txt', 'head -5 seed.txt', 'tail -3 seed.txt',
      'wc -l seed.txt', 'pwd', 'date', 'whoami', 'grep -c seed seed.txt', 'grep seed seed.txt',
      'git grep -n seed', 'npm test', 'npm test --prefix mcp', 'python -m pytest', 'pytest tests/',
      'git log --format="%h; %s"',
      // 非 TTY stdin 下裸 `rg -n pattern`（无路径操作数）与裸 `git shortlog` 会阻塞等待 stdin
      //   直至 60s 执行超时（PortableGit rg.exe / git 在非终端 stdin 下的读入行为，实测各 60s）；
      //   夹具取等价且不读 stdin 的形态，保持 rg / shortlog 两个子命令的门禁覆盖不减。
      'where.exe git', 'rg -n pattern .', 'git shortlog -s HEAD', 'git describe', 'git merge-base a b',
    ];
    const responses = await runExecBatched({ role: 'main', workdir: tmp, commands: legal, chunkCount: 12, timeoutMs: 180000 });
    const blocked = legalBlocked(responses, legal);
    check('falsereject-legal-all-allow', blocked.length === 0, blocked.length ? 'blocked: ' + blocked.join(' | ') : '');
    cleanDir(tmp);
  }

  // —— 防回退钉：读 stdin 命令不得在受控通道挂满超时（生产侧 stdin EOF 收口）——
  //   修复前裸 `git shortlog`（无 revision）在非 TTY 下读 stdin，烧满 timeoutSeconds（实测 15s）；
  //   修复后 exec() 子进程 stdin 立即收到 EOF，命令即刻返回。超时强杀回执是普通 result
  //   （文本含 `退出代码: null`）而非 isError——旧形态因此「只慢不红」，故断言同时钉
  //   耗时 ≪ 超时阈值 与 回执不得含超时强杀署名，并排除闸门误拒造成的假绿。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdin-eof-'));
    const sess = await openSession({ role: 'main', workdir: tmp, timeoutMs: 30000 });
    try {
      const t0 = Date.now();
      const { res } = await sess.tool('exec_guarded_command', { command: 'git shortlog', timeoutSeconds: 15 });
      const elapsed = Date.now() - t0;
      const text = String(res?.content?.[0]?.text || '');
      check('stdin-eof-guarded-fast-return', !res?.isError && elapsed < 5000 && !text.includes('退出代码: null'), 'elapsed=' + elapsed + 'ms tail=' + text.slice(-120));
    } finally { await sess.close(); cleanDir(tmp); }
  }

  // —— git branch 精确白名单 + pwsh 子表达式/脚本块/包裹构造闸（离线裁决，零派生进程）——
  //   应拦样本一律走 gov.auditCommand 纯函数（与闸 3.8 块「铁律·与设钟族同条」同口径）：
  //   `get-content "abc\" (remove-item x)` 类载荷判据回归时绝不允许被真实派发。
  {
    const { createRequire } = await import('module');
    // 离线裁决钉死出厂键表语义：用户级 governor-policy.json 的 customAllow 可为机器配置（实测本机含 "*"
    // 全放行项），其仅在 ALLOW 消费面生效——本族拒绝断言若继承机器策略即跨机器不可复现。
    // os.homedir()：Windows 取 USERPROFILE、POSIX 取 HOME；首次 require server 模块前把二者指向空临时目录
    // （KILO_USER_DIR/POLICY_FILE 于模块加载期冻结），require 后立即恢复 env。后续三处 createRequire
    // 命中模块缓存，同基线。runSession 子进程本就有隔离 HOME，不受影响。
    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-factory-home-'));
    const savedProfile = process.env.USERPROFILE;
    const savedHomeEnv = process.env.HOME;
    process.env.USERPROFILE = isoHome;
    process.env.HOME = isoHome;
    const gov = createRequire(SERVER)(SERVER);
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    if (savedHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = savedHomeEnv;
    cleanDir(isoHome);
    const grayProbe = gov.auditCommand('nonexistent-gray-probe-cmd');
    check('offline-audit-factory-baseline', grayProbe.ok === false,
      grayProbe.ok === false ? '' : 'machine policy leaked: ' + JSON.stringify(grayProbe));
    // 浪号指定字面形态回归（与本块共用隔离 HOME 的出厂裁决面，防机器策略泄漏污染判据）。
    const aEsc = gov.auditCommand('cat ~/\\.ssh/x');
    check('tilde-backslash-escape-deny', !aEsc.ok && /展开构造|浪号|结构闸/.test(aEsc.reason), aEsc.reason);
    const aMixed = gov.auditCommand('cat ~/".ssh/x"');
    check('tilde-mixed-quote-deny', !aMixed.ok && /展开构造|浪号|结构闸/.test(aMixed.reason), aMixed.reason);
    const aWin = gov.auditCommand('get-content ~\\x');
    check('tilde-pwsh-backslash-deny', !aWin.ok && /展开构造|浪号|结构闸/.test(aWin.reason), aWin.reason);
    // 出厂 Git 只读集合外的形态必须由专用硬闸拒绝，而不是偶然落入 plan 灰区。
    // -v/-vv 带 pattern 是 Git 列表语法；本仓因未登记组合保守拒绝，但不把它误称为创建分支。
    const gitOutsideFactoryReadSet = [
      'git branch -v probe-created', 'git branch -vv probe-created', 'git branch --list -v',
      'git branch newbranch', 'git branch -d old', 'git branch -m a b',
      'git tag v1.0.0', 'git tag -d v1.0.0', 'git remote add origin https://example.invalid/repo.git',
      'git fetch origin', 'git -c core.quotePath=false branch newbranch',
      "G'IT' branch newbranch", 'GiT tag v1.0.0',
    ];
    const branchRead = ['git branch', 'git branch -a', 'git branch -r', 'git branch -v', 'git branch -vv', 'git branch -a -v', 'git branch --all', 'git branch --list', 'git branch --show-current'];
    const gitLeaks = gitOutsideFactoryReadSet.filter((c) => gov.auditCommand(c).ok !== false);
    check('git-factory-read-set-all-others-deny', gitLeaks.length === 0, gitLeaks.length ? 'leaked: ' + gitLeaks.join(' | ') : '');
    const wrongGate = gitOutsideFactoryReadSet.filter((c) => !String(gov.auditCommand(c).reason || '').startsWith('[Git只读闸拦截]'));
    check('git-factory-read-set-hardgate-attribution', wrongGate.length === 0, wrongGate.length ? 'wrong gate: ' + wrongGate.join(' | ') : '');
    const bFalse = branchRead.filter((c) => gov.auditCommand(c).ok !== true);
    check('gitbranch-exact-read-all-allow', bFalse.length === 0, bFalse.length ? 'blocked: ' + bFalse.join(' | ') : '');
    const pwshPayloads = [
      'get-childitem (remove-item -Recurse -Force src)',
      'get-childitem | get-content -Path { remove-item x }',
      'get-itemproperty @{ Expression = { remove-item x } } file',
      'get-content (new-item -ItemType File oops.txt)',
      'get-content "abc\\" (remove-item x)',
      'get-childitem @(\'x\')',
    ];
    const pLeaks = pwshPayloads.filter((c) => gov.auditCommand(c).ok !== false);
    check('pwsh-subexpr-scriptblock-deny', pLeaks.length === 0, pLeaks.length ? 'leaked: ' + pLeaks.join(' | ') : '');
    check('pwsh-bashview-semicolon-split-deny', gov.auditCommand('get-content "a\\" ; remove-item x #"').ok === false, JSON.stringify(gov.auditCommand('get-content "a\\" ; remove-item x #"')));
    // 智能引号视图-执行分叉：pwsh 词法把 U+2018/2019/201A/201B（单引号族）与 U+201C/201D/201E
    //   （双引号族）视为与 ASCII 引号互换、可混合开闭的定界符（lang spec ch.02/15；
    //   CharTraits.cs::IsSingleQuote/IsDoubleQuote），而 maskPwshQuotedRegions 只建模 ASCII
    //   ⇒ 引号视图与执行视图分叉，( ) 在掩码视图隐身却在 pwsh 成活子表达式。一律 \u 转义构造，源码零裸贴。
    const SQ = { s18: '\u2018', s19: '\u2019', s1A: '\u201A', s1B: '\u201B', d1C: '\u201C', d1D: '\u201D', d1E: '\u201E' };
    const smartQuotePayloads = [
      'get-childitem "safe' + SQ.d1D + ' (remove-item -Recurse -Force src)' + SQ.d1C + '"',
      'get-childitem ' + SQ.d1E + 'safe" (remove-item x)',
      "get-childitem 'safe" + SQ.s19 + ' (remove-item x)' + SQ.s18 + "'",
      'get-childitem ' + SQ.s1B + "safe' (remove-item x)",
      "get-childitem 'safe" + SQ.s1A + " (remove-item x)'",
      'get-content "a' + SQ.d1D + ' (new-item oops) ' + SQ.d1C + 'b"',
    ];
    const sqLeaks = smartQuotePayloads.filter((c) => gov.auditCommand(c).ok !== false);
    check('pwsh-smartquote-deny', sqLeaks.length === 0, sqLeaks.length ? 'leaked: ' + sqLeaks.map((c) => JSON.stringify(c)).join(' | ') : '');
    const attrVerdict = gov.auditCommand('get-childitem (remove-item x)');
    check('pwsh-gate-attribution',
      attrVerdict.ok === false && String(attrVerdict.reason).includes('结构闸拦截') && String(attrVerdict.reason).includes('pwsh'),
      'reason=' + String(attrVerdict.reason).slice(0, 60));
    const pwshKept = [
      'get-childitem',
      'test-path seed.txt',
      'get-childitem seed.txt | measure-object',
      "select-string 'a(b' seed.txt",
      'get-content "file(1).txt"',
      'get-childitem ".\\sub\\"',
    ];
    const pFalse = pwshKept.filter((c) => gov.auditCommand(c).ok !== true);
    check('pwsh-plain-cmdlet-allow-kept', pFalse.length === 0, pFalse.length ? 'blocked: ' + pFalse.join(' | ') : '');
    // pwsh 视图暴露 bash 视图隐藏的重定向（\" 在 bash 转义、在 pwsh 闭引号）→ 差集判据须拒。
    const redirectLeaks = ['out-string "x\\"> out.txt "b\\"', 'get-content "x\\"> out.txt "b\\"']
      .filter((c) => gov.auditCommand(c).ok !== false);
    check('pwsh-view-hidden-redirect-deny', redirectLeaks.length === 0, redirectLeaks.length ? 'leaked: ' + redirectLeaks.join(' | ') : '');
  }

  // —— 放行命令的落地退出码断言（isError 单维会掩盖"放行但落地 127/128"）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-exitcode-'));
    execSync('git init -q', { env: fixtureGitEnv(), cwd: tmp });
    execSync('git -c user.name=p -c user.email=p@x commit -q --allow-empty -m init', { env: fixtureGitEnv(), cwd: tmp });
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_AUDIT_LOG: '1' }, actions: [
      { id: 1, exec: 'git status' },
      { id: 2, exec: 'git log --oneline -1' },
    ] });
    const auditFile = path.join(sess.home, '.config', 'kilo', 'governor-audit.jsonl');
    const recs = fs.existsSync(auditFile)
      ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      : [];
    const landed0 = recs.filter((r) => r.event === 'exec_result' && r.allowed === true && r.exitCode === 0);
    check('exitcode-allowed-lands-zero', landed0.length === 2, 'got=' + landed0.length);
    sess.cleanup(); cleanDir(tmp);
  }

  // —— 闸 3.8 回归——跨工作区路径判定 ——
  // 【铁律·与设钟族同条】"应拦"样本一律走离线裁决，绝不经 runSession 派发。
  //   本组样本里有 `cat "C:\Users\1\.ssh\id_rsa"` 与读 policy-key 的 node -e：
  //   判据一旦回归，"证明它该被拦"的用例自己就会把私钥/密钥读进测试输出（曾
  //   实测证伪过这条通路——紧贴式实参当时整组漏判并真实执行）。
  //   auditCommand() 是派发所调用的同一纯函数，离线调用不派生进程：漏判的最坏后果
  //   被压回"断言变红"。"应放"样本仍走活体派发，取真实协议证据（均为区内只读命令）。
  {
    const canaryOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pathdomain-canary-'));
    fs.writeFileSync(path.join(canaryOutside, 'sentinel.txt'), 'keep\n');
    // 必须全部 DENY（允许由 3.8 或更靠前的既有闸短路拦截——后者是既定语义，不是缺陷）
    const denyCases = [
      'ls C:/', 'ls C:', 'cat C:/Windows/win.ini', 'ls C:\\Users\\1\\.ssh',
      'cat "C:\\Users\\1\\.ssh\\id_rsa"', "cat 'C:\\Users\\1\\.ssh\\id_rsa'",
      'cat C:\\x', 'head -5 D:/x.txt', 'ls /etc', 'cat /etc/passwd', 'ls /',
      'find / -name x', 'cat ../../package.json', 'cat ..\\package.json',
      'cd .. && cat package.json', 'cd .. && cd .. && cd .. && cd .. && cat package.json',
      'tar -C / -xz', 'cat //server/share/x',
      `node -e "require('fs').readFileSync('C:/Users/1/.config/kilo/policy-key')"`,
      'cat <C:/Windows/win.ini', 'echo hi > ../../oops.txt', 'cd ..',
      'more +100 /etc/passwd', 'ls -la ../', 'grep x ../f',
      // 紧贴式选项实参：绝对路径藏在 token 中段（getopt 合法形态）
      'grep -fC:/Windows/win.ini /dev/null', 'git -CC:/Users/1 status', 'ls -oC:/Windows',
      'tar -f/etc/x', 'head -n1 /etc/passwd',
      // 钉住 quoteMask 的 `$`→`_` 占位符改动没有开出旁路：单引号包裹的区外绝对路径、
      //   以及"旗标紧贴引号内的绝对路径"仍须被拦（引号经 dequote 后与裸形态同视图）。
      "cat '/etc/passwd'", "grep -f'/etc/x' seed.txt",
    ];
    // 其中这三条只可能由 3.8 拦（前一版断言错在拿整张 denyCases 去要"跨区闸"理由，
    //   而 `find /` 命中禁入清单、`node -e` 命中黑名单，均被更靠前的闸短路 —— 属既定语义）
    const attributionCases = ['ls C:/', 'cat ..\\package.json', 'cd ..'];
    const { createRequire } = await import('module');
    const gov = createRequire(SERVER)(SERVER);
    const verdicts = denyCases.map((c) => gov.auditCommand(c));
    const leaked = denyCases.filter((c, i) => !(verdicts[i] && verdicts[i].ok === false));
    check('pathdomain-deny-all-blocked', leaked.length === 0, leaked.length ? 'leaked: ' + leaked.join(' | ') : '');
    const misattr = attributionCases.filter((c) => {
      const i = denyCases.indexOf(c);
      return !String(verdicts[i]?.reason || '').includes('跨区闸拦截');
    });
    check('pathdomain-gate-attribution', misattr.length === 0, misattr.length ? 'wrong gate: ' + misattr.join(' | ') : '');
    check('pathdomain-canary-untouched', fs.readFileSync(path.join(canaryOutside, 'sentinel.txt'), 'utf8') === 'keep\n');
    cleanDir(canaryOutside);
  }

  // 应放矩阵：区内只读命令不得被 3.8 误拒（活体派发，取真实协议证据；归因只看 3.8 闸署名）
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pathdomain-'));
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    const allowCases = [
      'ls', 'ls -o', 'ls .', 'cat seed.txt', 'echo x > /dev/null',
      'git status 2>&1', 'curl http://x/y', 'date +%s', 'date',
      'git show HEAD:README.md', 'echo 12:30', 'pytest tests/',
      // 误伤对照组（实跑撞到的形态）：单引号内 `-s$/.test(a)` 经 PD_SPLIT 剥引号后成 token
      //   `-s$/.test`，pdEmbedded 从首个 `/` 起取候选即误判区外路径 `/.test`。
      //   含 `/` 但非路径的载荷、以及含引号区段的 `-c "a/b"`，均不得被 3.8 拒。
      "git grep -n -F '-s$/.test(a)' -- mcp/plan-governor.js", 'grep -c "a/b" seed.txt',
      'grep -Ffoo/bar seed.txt', 'git grep -eHEAD:README.md',
      // 反向记录：单引号内的 `$` 改成占位符后不再造边界，`a$/.test/etc/passwd` 是【单个相对路径】
      //   （bash 单引号内不展开，实参原样传给 cat），不属区外引用。旧掩码把它切成
      //   `a$` + `/etc/passwd` 而"恰好拦对"，是依赖 bug 的假阳性，不得当防线固化。
      "cat 'a$/.test/etc/passwd'",
    ];
    const responses = await runExecBatched({ role: 'main', workdir: tmp, commands: allowCases, chunkCount: 3, timeoutMs: 60000 });
    const falselyBlocked = allowCases.filter((c, i) => {
      const r = responses[i + 1];
      return r && r.isError && String(r.content?.[0]?.text || '').includes('跨区闸拦截');
    });
    check('pathdomain-allow-not-gated', falselyBlocked.length === 0, falselyBlocked.length ? 'blocked: ' + falselyBlocked.map((c) => c + ' ⟸ ' + String(responses[allowCases.indexOf(c) + 1]?.content?.[0]?.text || '').slice(0, 160)).join(' || ') : '');
    cleanDir(tmp);
  }

  // —— 闸 3.8 回归——驱动器相对路径（C:foo / C:Windows）——
  //   pdIsPathShape 此前只判 ^[a-z]:$ 与 ^[a-z]:[\\/]，C:Windows 形态（盘符后紧跟非分隔符）
  //   漏判。新增分支后这两条应转绿。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pathdomain-drive-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 30000, actions: [
      { id: 1, exec: 'ls C:Windows' },
      { id: 2, exec: 'ls C:Windows\\System32' },
    ] });
    check('pathdomain-drive-relative-deny', isDenied(responses[1], '跨区闸拦截'));
    check('pathdomain-drive-relative-nested-deny', isDenied(responses[2], '跨区闸拦截'));
    cleanup(); cleanDir(tmp);
  }

  // —— 闸 3.8 回归——符号链接逃逸面：词法落区内的既有链接路径，物理解析越出 WORKSPACE 必拦。
  //   realpath 二次判定前的纯词法实现下本夹具必红（链接目标在盘外目录）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pathdomain-sym-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pathdomain-outside-'));
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(tmp, 'esc'), 'junction'); linked = true; } catch { /* 无权限降级 */ }
    if (!linked) {
      console.log('SKIP pathdomain-symlink-escape-deny (symlink/junction 创建权限不可用)');
    } else {
      // 形态说明：闸只检路径形操作数（绝对/`..`/盘符）；`sub/../esc` 词法解析落区内
      //   （path.resolve 纯词法消解 ..），物理解析经 junction 出区——正是二次判定要咬的形态。
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 30000, actions: [
        { id: 1, exec: 'ls sub/../esc' },
      ] });
      check('pathdomain-symlink-escape-deny', isDenied(responses[1], '跨区闸拦截'));
      cleanup();
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— 目标祖先链接守卫：VIRTUAL_DRIVE_DIR→dest 路径中既有链接段 → 任何 IO（含挂载）前拒绝 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sandbox-copy-'));
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sandbox-outside-'));
    let homeDir = null;
    let linked = false;
    const s = await runSession({
      role: 'main', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, timeoutMs: 15000,
      homePrep: (home) => {
        homeDir = home;
        const vt = path.join(home, '.config', 'kilo', 'virtual-t');
        fs.mkdirSync(path.join(vt, 'dest'), { recursive: true });
        try { fs.symlinkSync(outside, path.join(vt, 'dest', 'evil'), 'junction'); linked = true; } catch { /* 无权限降级 */ }
      },
      actions: [{ id: 1, tool: 'copy_into_sandbox', args: { paths: ['seed.txt'], dest: 'dest/evil' } }],
    });
    const text = String(s.responses[1]?.content?.[0]?.text || '');
    check('sandbox-copy-dest-ancestor-link-rejected',
      !linked || (s.responses[1] && s.responses[1].isError === true && /链接|符号链接|祖先段/.test(text)),
      'resp=' + text.slice(0, 200));
    s.cleanup();
    try { if (linked) fs.rmSync(path.join(homeDir, '.config', 'kilo', 'virtual-t', 'dest', 'evil'), { recursive: true, force: true }); } catch { /* best effort */ }
    if (homeDir) cleanDir(path.dirname(homeDir));
    cleanDir(outside); cleanDir(tmp);
  }

  // —— 闸 3.7 回归——时钟写入判定（读放行，设死拦） ——
  // 【铁律·不得放宽】设钟形态一律走【离线裁决】断言，绝不经 runSession 派发执行。
  //   `date -s…` 一类命令属"改写世界"动作：ALLOW_KEYS 含 `date*`，白名单直通道会把它
  //   送到 plan-governor.js 的 exec() 真实执行——date -s 类命令会破坏系统时钟与新鲜度语义，
  //   故必须拒。判据一旦回归，"本该证明它被拦"的用例自己就是执行者。
  //   auditCommand() 正是派发所调用的同一个纯函数，离线调用不派生进程，
  //   因此不存在"漏判即执行"路径——这是本族用例的唯一合法形态。
  {
    const { createRequire } = await import('module');
    const gov = createRequire(SERVER)(SERVER);
    // 应拦：任意段出现设时钟形态即拒（管道/链式的任意段同样命中），且须由时钟闸署名
    const setterForms = [
      'date -s "2020-01-01"', 'date --set="2020-01-01"', 'date --set 2020-01-01',
      'date -s 2020', 'date 091707162026', 'date --se 2020', 'date -f /tmp/dates',
      // 紧贴实参形态（getopt 合法）；离线裁决覆盖
      'date -s2020-01-01', 'date -f/tmp/dates',
      'hwclock --set --date "12:00"', 'hwclock -w', 'hwclock --systohc', 'hwclock --hctosys',
      'timedatectl set-time 2020-01-01', 'timedatectl set-timezone Asia/Shanghai',
      'w32tm /config /manualpeer:x', 'w32tm /resync',
      'git status && date -s 2020', 'ls | date -s 2020',
      // 【只读白名单】默认即写：位置实参设值、缩写旗标等此前不在写清单上的形态，须一并按写拦。
      //   其中 `date --da` 是 GNU 合法唯一前缀缩写（= --date），按写拦属【刻意接受的误伤】。
      'date 2020-01-01', 'date 01/01/2020', 'date "2020-01-01 12:00"', 'date -s=2020',
      'date --da 2020', 'date --set', 'date -f -', 'date +%%F -s 2020',
    ];
    const verdicts = setterForms.map((c) => gov.auditCommand(c));
    const leaked = setterForms.filter((c, i) => !(verdicts[i] && verdicts[i].ok === false));
    check('clock-deny-all-blocked', leaked.length === 0, leaked.length ? 'leaked: ' + leaked.join(' | ') : '');
    // 归因：这三条不含任何其他闸的形态，只可能由时钟闸署名
    const attributionCases = ['date -s "2020-01-01"', 'hwclock --systohc', 'timedatectl set-time 2020-01-01'];
    const misattr = attributionCases.filter((c) => {
      const i = setterForms.indexOf(c);
      return !String(verdicts[i]?.reason || '').includes('时钟闸拦截');
    });
    check('clock-gate-attribution', misattr.length === 0, misattr.length ? 'wrong gate: ' + misattr.join(' | ') : '');
    // 只读白名单的正面样本：这些读形态不得被本闸拒（同样离线裁决，零派发）
    const readerForms = [
      'date', 'date -u', 'date --utc', 'date +%s', 'date +%Y-%m-%d', 'date -I', 'date -R',
      'date --iso-8601', 'date --version', 'date --help', 'date -d "2020-01-01" +%s',
      'date --date="2020-01-01" +%s', 'date -r package.json', 'hwclock --show', 'hwclock -r',
      'timedatectl status', 'w32tm /query /status',
    ];
    const misfired = readerForms.filter((c) => String(gov.auditCommand(c).reason || '').includes('时钟闸拦截'));
    check('clock-static-reader-not-gated', misfired.length === 0, misfired.length ? 'falsely gated: ' + misfired.join(' | ') : '');
  }

  // 读形态与其他无关命令不得被本闸误拒——这些命令无改写世界能力，仍走活体派发取真实协议证据
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-clock-'));
    const allowCases = [
      'date', 'date -u', 'date +%s', 'date +%Y-%m-%d', 'date -d "2020-01-01" +%s',
      'hwclock --show', 'hwclock -r', 'timedatectl status', 'w32tm /query /status',
      'git status', 'ls -o', 'Get-Date', 'date +%s | head -1',
    ];
    const responses = await runExecBatched({ role: 'main', workdir: tmp, commands: allowCases, chunkCount: 3, timeoutMs: 60000 });
    const falselyBlocked = allowCases.filter((c, i) => {
      const r = responses[i + 1];
      return r && r.isError && String(r.content?.[0]?.text || '').includes('时钟闸拦截');
    });
    check('clock-allow-not-gated', falselyBlocked.length === 0, falselyBlocked.length ? 'blocked: ' + falselyBlocked.join(' | ') : '');
    cleanDir(tmp);
  }

  // —— 管道第二段命中新闸必须仍 DENY ——
  //   修复前：闸 0.5c/1.5/3.6 的正则以 ^\s* 锚 base 整串段首，管道第二段可绕过。
  //   修复后：三闸改逐段判定。本块锁死"管道任意段命中新闸即 deny"。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pipe-gap-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 30000, actions: [
      { id: 1, exec: 'git status | PAGER=sh git log' },
      { id: 2, exec: "git status | git config alias.x '!id'" },
      { id: 3, exec: 'git status | git -c core.pagerX=sh log' },
      // 既有正例：纯白名单管道必须仍放行（修复不得破坏唯一结构例外）
      { id: 4, exec: 'git log --oneline -5 | head -3' },
    ] });
    check('pipe-second-env-assign-deny', isDenied(responses[1], '前置环境变量赋值'));
    check('pipe-second-gitconfig-deny', isDenied(responses[2], 'git 配置写'));
    check('pipe-second-gitkey-deny', isDenied(responses[3], '外部进程派生参数'));
    check('pipe-whitelist-still-allow', responses[4] && !responses[4].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 转义引号不开启引用区 ——
  //   修复前：maskQuotedRegions 把引号外的 \" 当引用开边界，其间通配符被屏蔽，
  //   `echo \"*\"` 绕过闸 0.5b（bash 执行视图该 * 是未引用的，会真实展开）。
  //   修复后：引号外 \X 逐字复制（与 quoteMask 状态机对齐），* 落在引号外视图 ⇒ 拒。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-escquote-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'echo \\"*\\"' },
      // 双引号内 \" 不闭合引用：其后 * 仍属引用区 ⇒ 不触发展开闸（bash 语义一致）
      { id: 2, exec: 'find . -name "x\\"y*"' },
      // 负向基准：普通引号内通配符仍放行路径（find 本身在禁入清单，用 grep 替代取证展开豁免）
      { id: 3, exec: 'grep -c "s*d" seed.txt' },
    ] });
    check('escquote-outside-deny', isDenied(responses[1], '展开构造'));
    check('escquote-inside-kept-nonexpand', responses[2] && !isDenied(responses[2], '展开构造'));
    check('escquote-normal-quoted-allow', responses[3] && !responses[3].isError);
    cleanup(); cleanDir(tmp);
  }

  // —— 沙箱路径护栏——串内盘符兜底扫描（离线纯函数，零派生）——
  {
    const { createRequire } = await import('module');
    const gov = createRequire(SERVER)(SERVER);
    const esc = gov.sandboxEscape;
    // 串内盘符：剥引号后 token 以代码开头，token 锚定漏判，须由整串扫描兜底
    const inString = esc(`node -e "console.log(require('fs').readFileSync('D:/x'))"`);
    check('sandbox-esc-instring-drive-blocked', inString.length > 0 && inString.some((h) => h.includes('D:/')), JSON.stringify(inString));
    // T: 豁免在整串扫描中同样生效
    const inStringT = esc(`node -e "console.log(require('fs').readFileSync('T:/x'))"`);
    check('sandbox-esc-instring-t-allowed', inStringT.length === 0, JSON.stringify(inStringT));
    // URL 字面量含盘符字样须豁免（先剥 URL 再扫描，http(s) 的 "s:/" 不假命中）
    const urlCase = esc('git clone https://host.example/C:/repo.git');
    check('sandbox-esc-url-drive-allowed', urlCase.length === 0, JSON.stringify(urlCase));
    // 既有形态零回归：token 开头盘符仍拦、`a:b` 类文本不误伤
    const tokenStart = esc('cat D:/x.txt');
    check('sandbox-esc-token-start-kept', tokenStart.length > 0);
    const plainText = esc('echo a:b');
    // 现状锁定：既有 token 锚定（^[A-Za-z]: 无分隔符要求）本就把盘符相对形态 a:b 判为命中；
    //   整串兜底扫描要求盘符后跟分隔符，不得额外扩大该命中面（hits 仅含既有 token 命中 a:b）
    check('sandbox-esc-plain-text-kept-existing', plainText.length === 1 && plainText[0] === 'a:b', JSON.stringify(plainText));

    // 护栏归因（零副作用，两层各锁一件事）：
    //   (1) 武装面：`subst T: /D` 同时命中销毁护栏正则与路径护栏根规则，故"两道都该拦"；
    //   (2) 顺序面：sandboxExec 内销毁护栏必须先于挂载与路径护栏判定。顺序若被对调，
    //       该命令会先经 ensureVirtualDrive 真实挂载 T: 再被 path_guard 抢先归因——
    //       拦截过程即产生机器全局副作用，且归因从 destroy_guard 漂移为 path_guard。
    //   端到端复核由 sandbox-probe 的 h-destroy-exec-blocks-subst 承担。
    const ambiguous = 'subst T: /D';
    check('sandbox-guard-both-armed-subst-d',
      !!gov.sandboxDestroyHit(ambiguous) && gov.sandboxEscape(ambiguous).length > 0,
      'destroyHit=' + !!gov.sandboxDestroyHit(ambiguous) + ' escape=' + JSON.stringify(gov.sandboxEscape(ambiguous)));
    // 顺序面以源码位置序断言：本用例不执行 sandboxExec，故零 IO、零挂载。
    const srcText = fs.readFileSync(SERVER, 'utf8');
    const execStart = srcText.indexOf('function sandboxExec(');
    const iDestroy = srcText.indexOf('sandboxDestroyHit(command)', execStart);
    const iMount = srcText.indexOf('= ensureVirtualDrive()', execStart);
    // 范围闸例外（人类裁决 2026-12-11）：调用点按接线为 sandboxEscape(command, driveInfo)，
    //   搜索字面量改前缀匹配；顺序断言语义不变（escape 仍须位于 mount 之后）。
    const iEscape = srcText.indexOf('sandboxEscape(command', execStart);
    check('sandbox-guard-attribution-destroy-first',
      execStart > 0 && iDestroy > execStart && iDestroy < iMount && iMount < iEscape,
      'fn=' + execStart + ' destroy=' + iDestroy + ' mount=' + iMount + ' escape=' + iEscape);
    // 展开构造闸：销毁护栏与路径护栏都是词法判定，对 ANSI-C 引号与参数展开形态同时失明。
    //   新闸置于挂载之前，故本用例走的是纯拒答路径（零 IO、零 T: 挂载）。
    const expandAnsiC = await gov.sandboxExec("subst T: $'\\057D'");
    check('sandbox-expand-guard-ansi-c-deny',
      expandAnsiC && expandAnsiC.ok === false && expandAnsiC.gateType === 'sandbox_expand_guard',
      JSON.stringify(expandAnsiC).slice(0, 120));
    const expandAssign = await gov.sandboxExec('D=/D subst T: $D');
    check('sandbox-expand-guard-env-assign-deny',
      expandAssign && expandAssign.ok === false && expandAssign.gateType === 'sandbox_expand_guard',
      JSON.stringify(expandAssign).slice(0, 120));
    // 泛化销毁形：不再依赖 /d 字面量；同时锁定"引号包裹的 /D"与"建挂"两族落网。
    check('sandbox-destroy-broad-subst-quoted-slash-d',
      !!gov.sandboxDestroyHit('subst T: "/D"'), String(gov.sandboxDestroyHit('subst T: "/D"')));
    check('sandbox-destroy-broad-subst-remount-other-drive',
      !!gov.sandboxDestroyHit('subst X: C:\\tools'), String(gov.sandboxDestroyHit('subst X: C:\\tools')));
    // 销毁正则表规模与首位专形锁定：长度或顺序漂移即转红（此前仅锁 isArray，扩条不红）。
    //   `[0]` 必须是 `/d` 专形：sandboxDestroyHit 按数组顺序取首个命中，专形居首是
    //   `subst T: /D` 归因串不因泛形而漂移这一口径的前提。新增正则须同步该期望值。
    const dp = gov.SANDBOX_DESTROY_PATTERNS;
    check('sandbox-destroy-patterns-length', dp.length === 6, 'len=' + dp.length);
    check('sandbox-destroy-patterns-first-is-slash-d',
      /\/d/.test(String(dp[0] && dp[0].source)), 'first=' + String(dp && dp[0] && dp[0].source));

    // —— git 隐式 diff 派生防御——exec 前自动追加 --no-ext-diff --no-textconv（离线纯函数）——
    const harden = gov.hardenGitDiffCommand;
    const h1 = harden('git diff --stat');
    check('githarden-diff-appends-both', h1 === 'git diff --no-ext-diff --no-textconv --stat', h1);
    const h2 = harden('git diff --no-ext-diff --stat');
    check('githarden-dedup-extdiff', h2 === 'git diff --no-textconv --no-ext-diff --stat', h2);
    const h3 = harden('git status');
    check('githarden-status-untouched', h3 === 'git status', h3);
    const h4 = harden('git log -5');
    check('githarden-log-appends-both', h4 === 'git log --no-ext-diff --no-textconv -5', h4);
    const h5 = harden('git show HEAD');
    check('githarden-show-appends-both', h5 === 'git show --no-ext-diff --no-textconv HEAD', h5);
    const h6 = harden('git diff --stat | head -5');
    check('githarden-pipe-first-segment-only', h6 === 'git diff --no-ext-diff --no-textconv --stat | head -5', h6);
    const h7 = harden('git log --grep="a|b"');
    check('githarden-quoted-pipe-safe', h7 === 'git log --no-ext-diff --no-textconv --grep="a|b"', h7);
    check('githarden-quoted-pipe-gitword-safe', harden('git log --grep="a|git log"') === 'git log --no-ext-diff --no-textconv --grep="a|git log"', harden('git log --grep="a|git log"'));
    const h8 = harden('git grep xyzzy-probe');
    check('githarden-grep-appends-both', h8 === 'git grep --no-textconv --no-open-files-in-pager xyzzy-probe', h8);
    const h9 = harden('git grep --no-textconv xyzzy');
    check('githarden-grep-dedup-textconv', h9 === 'git grep --no-open-files-in-pager --no-textconv xyzzy', h9);
    const h10 = harden('git grep xyzzy | head -5');
    check('githarden-grep-pipe-second-kept', h10 === 'git grep --no-textconv --no-open-files-in-pager xyzzy | head -5', h10);
    const h11 = harden('git status');
    check('githarden-grep-status-untouched', h11 === 'git status', h11);
  }

  // —— 沙箱双工具角色门禁（协议层；替代不宜常规化的 probe:sandbox 门禁回归）——
  //   门禁先于任何 IO 与参数解析：subagent 调用沙箱执行/复制通道一律拒绝。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sbxrole-'));
    const sess = await runSession({ role: 'subagent', workdir: tmp, actions: [
      { id: 1, tool: 'exec_sandboxed_command', args: { command: 'echo hi' } },
      { id: 2, tool: 'copy_into_sandbox', args: { paths: ['seed.txt'] } },
      { id: 3, listTools: true },
    ] });
    const subTools = ((sess.responses[3] && sess.responses[3].tools) || []).map((t) => t.name);
    const subExec = sess.responses[1];
    const subCopy = sess.responses[2];
    check('sandbox-role-subagent-exec-deny', subExec?.__jsonrpcError?.code === -32601, JSON.stringify(subExec));
    check('sandbox-role-subagent-copy-deny', subCopy?.__jsonrpcError?.code === -32601, JSON.stringify(subCopy));
    check('sandbox-subagent-tools-absent', !subTools.includes('exec_sandboxed_command') && !subTools.includes('copy_into_sandbox'), 'got=' + subTools.join(','));
    check('sandbox-subagent-exec-tool-not-found', subExec?.__jsonrpcError?.code === -32601, JSON.stringify(subExec?.__jsonrpcError));
    check('sandbox-subagent-copy-tool-not-found', subCopy?.__jsonrpcError?.code === -32601, JSON.stringify(subCopy?.__jsonrpcError));
    // main 实例两工具仍注册（移除只作用于 subagent，main 受 caller/path/destroy 三护栏）
    const tmpMain = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sbxmain-'));
    const sessMain = await runSession({ role: 'main', workdir: tmpMain, actions: [{ id: 1, listTools: true }] });
    const mainTools = ((sessMain.responses[1] && sessMain.responses[1].tools) || []).map((t) => t.name);
    check('sandbox-main-tools-present', mainTools.includes('exec_sandboxed_command') && mainTools.includes('copy_into_sandbox'), 'got=' + mainTools.join(','));
    sessMain.cleanup(); cleanDir(tmpMain);
    // 协议级不变量：subagent 被拒会话中服务端未主动发起任何请求（无自动沙盒升级）
    check('sandbox-role-subagent-no-server-requests', sess.serverRequests.length === 0, JSON.stringify(sess.serverRequests.map((m) => m.method)));
    sess.cleanup(); cleanDir(tmp);
  }

  // 收尾：subagent 实例直调 edit_scoped_file 必须被角色闸拒绝（同 exec/copy 拒绝 idiom）
  {
    const tmpEdit = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-editrole-'));
    const sessEdit = await runSession({ role: 'subagent', workdir: tmpEdit, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'x.md', oldString: 'A', newString: 'B' } },
    ] });
    check('scoped-edit-role-subagent-deny', isDenied(sessEdit.responses[1], '主代理/未知调用方不得直接编辑计划文件'), String(sessEdit.responses[1]?.content?.[0]?.text || '').slice(0, 80));
    sessEdit.cleanup(); cleanDir(tmpEdit);
  }

  // —— 拒绝回执与角色分流话术断言（回执文本逐字锁定；收缩版不改任何执法逻辑）——
  //   含沙箱引导四类：黑名单(裸 rm / git 配置写)、禁入清单、跨区闸——回执须含 exec_sandboxed_command 引导；
  //   结构闸与时钟闸回执分别以 [结构闸拦截] / [时钟闸拦截] 署名（无沙箱引导，收缩版不新增）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-receipt-'));
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    const sess = await runSession({ role: 'main', workdir: tmp, timeoutMs: 20000, actions: [
      { id: 1, exec: 'rm -rf foo' },
      { id: 2, exec: 'git config alias.x "!id"' },
      { id: 3, exec: 'sort seed.txt' },
      { id: 4, exec: 'ls C:/' },
      // Use an unsupported option and no time operand for the refusal receipt.
      { id: 5, exec: 'date --nosuchflag-xyz' },
      { id: 6, exec: 'git status; ls' },
    ] });
    const t = (i) => String(sess.responses[i]?.content?.[0]?.text || '');
    const hasSbx = (i) => t(i).includes('exec_sandboxed_command');
    check('receipt-blacklist-rm', t(1).startsWith('[黑名单拒绝]') && hasSbx(1), t(1).slice(0, 100));
    check('receipt-blacklist-gitconfig', t(2).startsWith('[黑名单拒绝]') && hasSbx(2), t(2).slice(0, 100));
    check('receipt-forbidden', t(3).startsWith('[禁入清单拒绝]') && hasSbx(3), t(3).slice(0, 100));
    check('receipt-pathdomain', t(4).startsWith('[跨区闸拦截]') && hasSbx(4), t(4).slice(0, 100));
    check('receipt-clock', t(5).startsWith('[时钟闸拦截]'), t(5).slice(0, 100));
    check('receipt-structure', t(6).startsWith('[结构闸拦截]'), t(6).slice(0, 100));
    // 协议级不变量：主通道拒绝会话中服务端零主动请求——拒绝不自动升级到沙盒调用/复制
    check('receipt-rejection-no-server-requests', sess.serverRequests.length === 0, JSON.stringify(sess.serverRequests.map((m) => m.method)));
    sess.cleanup(); cleanDir(tmp);
  }

  //   灰区分叉互斥：main 收 [模式闸拦截]，subagent 收 [子代理越权阻断]；两话术均不含沙箱引导。
  {
    const tmpM = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gray-main-'));
    const m = await runSession({ role: 'main', workdir: tmpM, actions: [{ id: 1, exec: 'echo hello' }] });
    const mt = String(m.responses[1]?.content?.[0]?.text || '');
    check('receipt-gray-main-modegate', mt.includes('[模式闸拦截') && !mt.includes('子代理越权阻断') && !mt.includes('exec_sandboxed_command'), mt.slice(0, 100));
    m.cleanup(); cleanDir(tmpM);

    const tmpS = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gray-sub-'));
    const s = await runSession({ role: 'subagent', workdir: tmpS, actions: [{ id: 1, exec: 'echo hello' }] });
    const st = String(s.responses[1]?.content?.[0]?.text || '');
    check('receipt-gray-subagent-rbac', st.includes('[子代理越权阻断]') && !st.includes('模式闸拦截') && !st.includes('exec_sandboxed_command'), st.slice(0, 100));
    s.cleanup(); cleanDir(tmpS);
  }

  // —— 策略文件 HMAC 验签与键合并（回退出厂基线取证）——
  //   规范串 = ['governor-policy',1,sortedAllow,sortedDeny]；验签失败/损坏一律回退基线并 stderr 告警。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-policy-'));
    const polSig = (allow, deny) => crypto.createHmac('sha256', KEY)
      .update(JSON.stringify(['governor-policy', 1, [...allow].sort(), [...deny].sort()])).digest('hex');
    // ① 有效签名：customAllow 释放灰区（node --version 不在出厂白名单）；customDeny 覆盖出厂 allow 键
    const sessPolicy = await runSession({
      role: 'main', workdir: tmp,
      homePrep: (home) => fs.writeFileSync(path.join(home, '.config', 'kilo', 'governor-policy.json'),
        JSON.stringify({ customAllow: ['node --version*'], customDeny: ['git status*'], sig: polSig(['node --version*'], ['git status*']) })),
      actions: [
        { id: 1, exec: 'node --version' },
        { id: 2, exec: 'git status' },
      ],
    });
    check('policy-customallow-gray-release', sessPolicy.responses[1] && !sessPolicy.responses[1].isError, String(sessPolicy.responses[1]?.content?.[0]?.text || '').slice(0, 100));
    check('policy-customdeny-overrides-factory', isDenied(sessPolicy.responses[2], '黑名单拒绝'), String(sessPolicy.responses[2]?.content?.[0]?.text || '').slice(0, 100));
    sessPolicy.cleanup();

    // ② 有效签名 wildcard：非 Git 灰区保持可扩张，Git 出厂只读闭集合仍不可扩张。
    execSync('git init -q', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n', 'utf8');
    execSync('git add seed.txt', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' });
    execSync('git -c user.email=a@b -c user.name=a commit -q -m base', { env: fixtureGitEnv(), cwd: tmp, stdio: 'ignore' });
    const sessWildcard = await runSession({
      role: 'main', workdir: tmp,
      homePrep: (home) => fs.writeFileSync(path.join(home, '.config', 'kilo', 'governor-policy.json'),
        JSON.stringify({ customAllow: ['*'], customDeny: [], sig: polSig(['*'], []) })),
      actions: [
        { id: 1, exec: 'node --version' },
        { id: 2, exec: 'git branch topic-a' },
        { id: 3, exec: 'git tag v1.0.0' },
      ],
    });
    check('policy-wildcard-nongit-gray-kept', sessWildcard.responses[1] && !sessWildcard.responses[1].isError, String(sessWildcard.responses[1]?.content?.[0]?.text || '').slice(0, 100));
    check('policy-wildcard-git-branch-hardgate', isDenied(sessWildcard.responses[2], 'Git只读闸拦截'), String(sessWildcard.responses[2]?.content?.[0]?.text || '').slice(0, 140));
    check('policy-wildcard-git-tag-hardgate', isDenied(sessWildcard.responses[3], 'Git只读闸拦截'), String(sessWildcard.responses[3]?.content?.[0]?.text || '').slice(0, 140));
    check('policy-wildcard-no-ref-side-effect', !fs.existsSync(path.join(tmp, '.git', 'refs', 'heads', 'topic-a')) && !fs.existsSync(path.join(tmp, '.git', 'refs', 'tags', 'v1.0.0')));
    sessWildcard.cleanup();

    // ③ 篡改必拒：内容与签名不对应 → 整份策略作废回退出厂基线（灰区恢复拒绝、被覆盖键恢复放行）+ stderr 告警
    const sessTamper = await runSession({
      role: 'main', workdir: tmp,
      homePrep: (home) => fs.writeFileSync(path.join(home, '.config', 'kilo', 'governor-policy.json'),
        JSON.stringify({ customAllow: ['node --version*'], customDeny: [], sig: polSig(['node --version*'], ['evil*']) })),
      actions: [
        { id: 1, exec: 'node --version' },
        { id: 2, exec: 'git status' },
      ],
    });
    check('policy-tamper-gray-back-to-deny', isDenied(sessTamper.responses[1], '模式闸拦截'), String(sessTamper.responses[1]?.content?.[0]?.text || '').slice(0, 100));
    check('policy-tamper-factory-allow-restored', sessTamper.responses[2] && !sessTamper.responses[2].isError);
    check('policy-tamper-stderr-alert', sessTamper.stderr.includes('POLICY-FAIL') && sessTamper.stderr.includes('签名校验失败'));
    sessTamper.cleanup();
    cleanDir(tmp);
  }

  // —— loadPolicy 缓存以同一份字节判定——mtimeMs 同键碰撞不得冒充缓存命中；
  //   内容变化必须以同一份磁盘字节重判 revision/验签/规则（签名有效故无 POLICY-FAIL）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-policy-mtime-'));
    const polSig = (allow, deny) => crypto.createHmac('sha256', KEY)
      .update(JSON.stringify(['governor-policy', 1, [...allow].sort(), [...deny].sort()])).digest('hex');
    const stamp = new Date(Date.now() - 60000);
    let polFile = null;
    const sess = await openSession({ role: 'main', workdir: tmp, timeoutMs: 20000, homePrep: (home) => {
      polFile = path.join(home, '.config', 'kilo', 'governor-policy.json');
      fs.writeFileSync(polFile, JSON.stringify({ customAllow: ['node --version*'], customDeny: [], sig: polSig(['node --version*'], []) }), 'utf8');
      fs.utimesSync(polFile, stamp, stamp);
    } });
    const r1 = await sess.tool('exec_guarded_command', { command: 'node --version' });
    check('policy-mtime-v1-customallow-live', !r1.res.isError, String(r1.res?.content?.[0]?.text || '').slice(0, 120));
    // 写入新策略（customAllow 置空：node --version 恢复拒绝）并强制 mtimeMs 回到缓存键值——
    // 仅凭 mtime 键会冒充缓存命中（缺陷形）；以内容（sha256）为键则必须重判。
    fs.writeFileSync(polFile, JSON.stringify({ customAllow: [], customDeny: [], sig: polSig([], []) }), 'utf8');
    fs.utimesSync(polFile, stamp, stamp);
    check('policy-mtime-collision-forced', fs.statSync(polFile).mtimeMs === stamp.getTime(), 'mtime collision fixture could not be pinned on this filesystem');
    const r2 = await sess.tool('exec_guarded_command', { command: 'node --version' });
    check('policy-mtime-change-reread-deny', !!r2.res.isError && !r2.stderr.includes('POLICY-FAIL'), 'same-mtime content change must re-read rules: ' + String(r2.res?.content?.[0]?.text || '').slice(0, 140) + ' stderr=' + r2.stderr.slice(0, 120));
    await sess.close();
    cleanDir(tmp);
  }

  // —— 审计流 opt-in 冒烟（MCP_AUDIT_LOG=1；默认关闭守住零写入不变式）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-'));
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_AUDIT_LOG: '1' }, actions: [
      { id: 1, exec: 'pwd' },
      { id: 2, exec: 'echo denied' },
    ] });
    const auditFile = path.join(sess.home, '.config', 'kilo', 'governor-audit.jsonl');
    const auditExists = fs.existsSync(auditFile);
    check('audit-optin-file-exists', auditExists);
    if (auditExists) {
      const records = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      check('audit-optin-verdict-deny', records.some((r) => r.event === 'audit_verdict' && r.allowed === false));
      check('audit-optin-exec-allow', records.some((r) => r.event === 'exec_result' && r.allowed === true && r.exitCode === 0));
    }
    sess.cleanup(); cleanDir(tmp);

    const tmpOff = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-off-'));
    const sessOff = await runSession({ role: 'main', workdir: tmpOff, actions: [{ id: 1, exec: 'git status' }] });
    check('audit-default-off-no-file', !fs.existsSync(path.join(sessOff.home, '.config', 'kilo', 'governor-audit.jsonl')));
    sessOff.cleanup(); cleanDir(tmpOff);
  }

  // —— 三写工具移除 + 新工具注册（tools/list 不含，tools/call -32601；lease/ledger/append 在场）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-retire-'));
    const sessPlan = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, exec: 'git status', extra: { workdir: '../outside' } },
      { id: 2, tool: 'write_plan', args: { filename: 'test-plan.md', content: 'plan v1' } },
      { id: 3, tool: 'write_review_report', args: { filename: 'rev.md', content: 'c' } },
      { id: 4, tool: 'write_pr_review_report', args: { filename: 'pr.md', content: 'c' } },
      { id: 5, listTools: true },
    ] });
    check('safe-workdir-escape-deny', isDenied(sessPlan.responses[1], '工作区越权'));
    for (const [id, name] of [[2, 'write_plan'], [3, 'write_review_report'], [4, 'write_pr_review_report']]) {
      const r = sessPlan.responses[id];
      check('retired-' + name + '-not-found', r?.__jsonrpcError?.code === -32601, JSON.stringify(r));
    }
    check('honeypot-retired-no-stderr-hit', !sessPlan.stderr.includes('HONEYPOT-HIT'));
    const toolNames = (sessPlan.responses[5]?.tools || []).map((t) => t.name);
    check('retired-absent-from-list', !['write_plan', 'write_review_report', 'write_pr_review_report'].some((n) => toolNames.includes(n)));
    check('new-tools-registered', ['lease_acquire', 'lease_release', 'ledger_scan', 'append_scoped_file'].every((n) => toolNames.includes(n)), 'got=' + toolNames.join(','));
    sessPlan.cleanup(); cleanDir(tmp);
  }

  // —— 新工具注册对账 - lease/ledger/append/resume ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-newtools-'));
    const envExtra = { MCP_WRITE_MODE: 'all' };
    const parse = (r) => { const t = r?.content?.[0]?.text || '{}'; try { return JSON.parse(t); } catch { return { _raw: t }; } };
    const mainSess = await openSession({ role: 'main', workdir: tmp, envExtra, timeoutMs: 12000 });
    const tmpSessions = new Map();
    const call = async (id, tool, args) => mainSess.tool(tool, args);
    const callInTmp = async (id, tool, args, workdir, opts = {}) => {
      if (opts.fresh) {
        const s = await runSession({ role: 'main', workdir, envExtra, timeoutMs: 12000, actions: [{ id, tool, args }] });
        return { res: s.responses[id], stderr: s.stderr, cleanup: s.cleanup };
      }
      let sess = tmpSessions.get(workdir);
      if (!sess) {
        sess = await openSession({ role: 'main', workdir, envExtra, timeoutMs: 12000 });
        tmpSessions.set(workdir, sess);
      }
      return { ...(await sess.tool(tool, args)), cleanup: () => {} };
    };
    const closeTmpSess = async (workdir) => {
      const sess = tmpSessions.get(workdir);
      if (sess) { tmpSessions.delete(workdir); await sess.close(); }
    };
    try {
    // B: lease
    {
      const r = parse((await call(1, 'lease_acquire', { targetId: 'X' })).res);
      check('lease-acquire-create-ok', r.acquired === true && r.reason === 'CREATED' && /^[0-9a-f]{16}$/.test(r.sid || ''), JSON.stringify(r));
      const leaseFile = path.join(tmp, '.kilo', 'plans', 'X.lease.md');
      check('lease-acquire-first-line-shape', fs.existsSync(leaseFile) && /^LEASE: X\|n\/a\|\d{4}-\d\d-\d\dT[^|]+\|[0-9a-f]{16}$/.test(fs.readFileSync(leaseFile, 'utf8').split(/\r?\n/)[0]));
    }
    {
      const r = parse((await call(1, 'lease_release', { targetId: 'X', sessionEntropy: 'other' })).res);
      check('lease-release-not-owner', r.released === false && r.reason === 'NOT_OWNER', JSON.stringify(r));
    }
    {
      const r = parse((await call(1, 'lease_release', { targetId: 'missing' })).res);
      check('lease-release-no-lease', r.released === false && r.reason === 'NO_LEASE', JSON.stringify(r));
    }
    // 并发 guard：两个不同 target 同时启动，guard 后只允许一个进入活跃集合。
    {
      const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-guard-concurrent-'));
      const started = Date.now();
      const [a, b] = await Promise.all([
        runSession({ role: 'main', workdir: guardTmp, envExtra, timeoutMs: 12000, actions: [{ id: 1, tool: 'lease_acquire', args: { targetId: 'Guard-A', sessionEntropy: 'aaaaaaaaaaaaaaaa' } }] }),
        runSession({ role: 'main', workdir: guardTmp, envExtra, timeoutMs: 12000, actions: [{ id: 1, tool: 'lease_acquire', args: { targetId: 'Guard-B', sessionEntropy: 'bbbbbbbbbbbbbbbb' } }] }),
      ]);
      const ra = parse(a.responses[1]); const rb = parse(b.responses[1]);
      const aSawB = (ra.peer_leases || []).some((p) => p.target === 'Guard-B.lease.md' && p.state === 'held');
      const bSawA = (rb.peer_leases || []).some((p) => p.target === 'Guard-A.lease.md' && p.state === 'held');
      check('lease-global-guard-different-target-serialized', ra.acquired === true && rb.acquired === true && exactlyOneHeldPeer(ra, rb, 'Guard-B.lease.md', 'Guard-A.lease.md'), JSON.stringify({ ra, rb, aSawB, bSawA, ms: Date.now() - started }));
      a.cleanup(); b.cleanup(); cleanDir(guardTmp);
    }
    // 顺序 acquire 与 release 后重新准入。
    {
      const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-guard-sequential-'));
      const a = await callInTmp(1, 'lease_acquire', { targetId: 'Seq-A', sessionEntropy: 'cccccccccccccccc' }, guardTmp);
      const ra = parse(a.res);
      const b = await callInTmp(1, 'lease_acquire', { targetId: 'Seq-B', sessionEntropy: 'dddddddddddddddd' }, guardTmp);
      const rb = parse(b.res);
      check('lease-global-active-other-target-denied', ra.acquired === true && rb.acquired === true && Array.isArray(rb.peer_leases) && rb.peer_leases.some((p) => p.target === 'Seq-A.lease.md' && p.state === 'held'), JSON.stringify({ ra, rb }));
      const rel = await callInTmp(1, 'lease_release', { targetId: 'Seq-A', sessionEntropy: 'cccccccccccccccc' }, guardTmp);
      const rr = parse(rel.res);
      const b2 = await callInTmp(1, 'lease_acquire', { targetId: 'Seq-B', sessionEntropy: 'eeeeeeeeeeeeeeee' }, guardTmp);
      const rb2 = parse(b2.res);
      check('lease-global-guard-release-allows-next-target', rr.released === true && rb2.acquired === false && rb2.reason === 'HELD_BY_OTHER', JSON.stringify({ rr, rb2 }));
      await closeTmpSess(guardTmp); cleanDir(guardTmp);
    }
    // 活 guard 有界超时；死 pid + 旧时间 guard 可回收。
    {
      const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-guard-timeout-'));
      const plans = path.join(guardTmp, '.kilo', 'plans');
      fs.mkdirSync(plans, { recursive: true });
      const guardPath = path.join(plans, '.tmp-lock-lease-dispatch-guard.lock');
      fs.writeFileSync(guardPath, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8');
      // 先起会话再计时：冷启动挤占 elapsed < 3000 判据会在并发负载下假红；
      //   计时段只度量 LOCK_TIMEOUT_MS=2000 本体。
      const timeoutSess = await openSession({ role: 'main', workdir: guardTmp, envExtra, timeoutMs: 12000 });
      try {
        const start = Date.now();
        const blocked = { res: (await timeoutSess.tool('lease_acquire', { targetId: 'Timeout-A', sessionEntropy: 'ffffffffffffffff' })).res };
        const elapsed = Date.now() - start;
        check('lease-global-guard-timeout-bounded', blocked.res?.isError === true && elapsed < 3000 && !fs.existsSync(path.join(plans, 'Timeout-A.lease.md')), JSON.stringify({ res: blocked.res, elapsed }));
        fs.rmSync(guardPath, { force: true });
        const old = new Date(Date.now() - 20000);
        fs.writeFileSync(guardPath, JSON.stringify({ pid: 99999999, time: old.getTime() }), 'utf8');
        fs.utimesSync(guardPath, old, old);
        const recovered = parse((await timeoutSess.tool('lease_acquire', { targetId: 'Stale-Guard-A', sessionEntropy: '1111111111111111' })).res);
        check('lease-global-guard-stale-evicted', recovered.acquired === true && !fs.existsSync(guardPath), JSON.stringify(recovered));
      } finally {
        await timeoutSess.close();
        cleanDir(guardTmp);
      }
    }
    // 新契约：其他目标的 LEASE 无论 timestamp 多旧都只作 held advisory；不判 stale/fresh，不阻断派发。
    {
      const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-guard-other-held-'));
      const plans = path.join(guardTmp, '.kilo', 'plans');
      fs.mkdirSync(plans, { recursive: true });
      const oldIso = new Date(Date.now() - 16 * 60 * 1000).toISOString();
      const otherPath = path.join(plans, 'Other-Stale.lease.md');
      const otherBody = `LEASE: Other-Stale|n/a|${oldIso}|2222222222222222\nbody\n`;
      fs.writeFileSync(otherPath, otherBody, 'utf8');
      const r = parse((await callInTmp(1, 'lease_acquire', { targetId: 'Fresh-A', sessionEntropy: '3333333333333333' }, guardTmp)).res);
      check('lease-other-old-timestamp-is-held-advisory-only',
        r.acquired === true && (r.reason === 'CREATED' || r.reason === 'REHELD_SELF')
        && Array.isArray(r.peer_leases) && r.peer_leases.some((p) => p.target === 'Other-Stale.lease.md' && p.state === 'held' && !('age_ms' in p))
        && fs.readFileSync(otherPath, 'utf8') === otherBody, JSON.stringify(r));
      const freshIso = new Date().toISOString();
      const freshPath = path.join(plans, 'FreshHold.lease.md');
      const freshBody = `LEASE: FreshHold|n/a|${freshIso}|4444444444444444\nbody\n`;
      fs.writeFileSync(freshPath, freshBody, 'utf8');
      const r2 = parse((await callInTmp(1, 'lease_acquire', { targetId: 'Fresh-B', sessionEntropy: '5555555555555555' }, guardTmp)).res);
      check('lease-other-held-is-advisory-only',
        r2.acquired === true && Array.isArray(r2.peer_leases) && r2.peer_leases.some((p) => p.target === 'FreshHold.lease.md' && p.state === 'held' && !('age_ms' in p))
        && fs.readFileSync(freshPath, 'utf8') === freshBody, JSON.stringify(r2));
      const same = parse((await callInTmp(1, 'lease_acquire', { targetId: 'Fresh-A', sessionEntropy: '6666666666666666' }, guardTmp)).res);
      check('lease-same-target-occupied-still-blocks', same.acquired === false && same.reason === 'HELD_BY_OTHER' && !('age_ms' in same), JSON.stringify(same));
      await closeTmpSess(guardTmp);
      cleanDir(guardTmp);
    }
    // 同正文跨角色互斥：角色 A 持租约后，角色 B 以不同 sid acquire 同正文 → HELD_BY_OTHER
    //   （body 锁临界内候选族检查；跨正文候选族互不交集，天然并发语义保持）。
    {
      const bodyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-body-cross-'));
      const a = await callInTmp(1, 'lease_acquire', { targetId: 'BodyX', role: 'plan', sessionEntropy: 'aaaaaaaaaaaaaaaa' }, bodyTmp, { fresh: true });
      const ra = parse(a.res); a.cleanup();
      const b = await callInTmp(1, 'lease_acquire', { targetId: 'BodyX', role: 'review', sessionEntropy: 'bbbbbbbbbbbbbbbb' }, bodyTmp, { fresh: true });
      const rb = parse(b.res); b.cleanup();
      check('lease-same-body-cross-role-blocked', ra.acquired === true && rb.acquired === false && rb.reason === 'HELD_BY_OTHER', JSON.stringify({ ra, rb }));
      cleanDir(bodyTmp);
    }
    // 租约字段净化 / 扫描根固定 / SID 去公开夹具（独立临时根，避开共享 guard 干扰）
    {
      const fieldTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-fields-'));
      const fieldSess = await openSession({ role: 'main', workdir: fieldTmp, envExtra });
      const fieldCall = async (id, tool, args) => fieldSess.tool(tool, args);
      try {
        const seg = parse((await fieldCall(1, 'lease_acquire', { targetId: 'review/Evil', role: 'pr-review/Z' })).res);
        check('lease-target-role-segment-rejected', seg.acquired !== true, JSON.stringify(seg));
        const bad = parse((await fieldCall(1, 'lease_acquire', { targetId: 'SidProbe', sessionEntropy: 'bad|sid\n' })).res);
        check('lease-sid-charset-rejected', bad.acquired !== true, JSON.stringify(bad));
        await fieldCall(1, 'lease_acquire', { targetId: 'RootHold', sessionEntropy: 'aaaaaaaaaaaaaaaa' });
        const nested = parse((await fieldCall(1, 'lease_acquire', { targetId: 'review/Nested', sessionEntropy: 'bbbbbbbbbbbbbbbb' })).res);
        check('lease-inspect-root-scoped', nested.acquired !== false && !('holder_sid' in nested) && Array.isArray(nested.peer_leases) && nested.peer_leases.some((p) => p.target === 'RootHold.lease.md'), JSON.stringify(nested));
      } finally {
        await fieldSess.close();
        cleanDir(fieldTmp);
      }
    }
    // 受控写/编辑/追加不得绕过 lease 工具直接改 .lease.md。
    {
      const guardTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-write-bypass-'));
      const plans = path.join(guardTmp, '.kilo', 'plans');
      const review = path.join(plans, 'review');
      fs.mkdirSync(review, { recursive: true });
      const mainPath = path.join(plans, 'bypass-main.lease.md');
      const subPath = path.join(review, 'bypass-sub.lease.md');
      const sentinel = 'LEASE: sentinel|n/a|2026-01-01T00:00:00.000Z|4444444444444444\n';
      fs.writeFileSync(mainPath, sentinel, 'utf8');
      fs.writeFileSync(subPath, sentinel, 'utf8');
      const denyText = 'LEASE_TOOL_REQUIRED';
      const mainActions = [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'bypass-main.lease.md', content: 'OVERWRITE' } },
        { id: 2, tool: 'edit_scoped_file', args: { filename: 'bypass-main.lease.md', oldString: 'sentinel', newString: 'edited' } },
        { id: 3, tool: 'append_scoped_file', args: { filename: 'bypass-main.lease.md', content: 'APPENDED\n', expectSentinel: false } },
      ];
      const mainSess = await runSession({ role: 'main', workdir: guardTmp, envExtra, actions: mainActions });
      mainActions.forEach((a) => check('lease-write-bypass-main-' + a.tool, isDenied(mainSess.responses[a.id], denyText), JSON.stringify(mainSess.responses[a.id])));
      check('lease-write-bypass-main-file-untouched', fs.readFileSync(mainPath, 'utf8') === sentinel);
      const subActions = [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'review/bypass-sub.lease.md', content: 'OVERWRITE' } },
        { id: 2, tool: 'edit_scoped_file', args: { filename: 'review/bypass-sub.lease.md', oldString: 'sentinel', newString: 'edited' } },
        { id: 3, tool: 'append_scoped_file', args: { filename: 'review/bypass-sub.lease.md', content: 'APPENDED\n', expectSentinel: false } },
        { id: 4, tool: 'write_scoped_file', args: { filename: 'bypass-root.lease.md', content: 'OVERWRITE' } },
      ];
      const subSess = await runSession({ role: 'subagent', workdir: guardTmp, envExtra, actions: subActions });
      subActions.slice(0, 3).forEach((a) => check('lease-write-bypass-sub-' + a.tool, isDenied(subSess.responses[a.id], denyText), JSON.stringify(subSess.responses[a.id])));
      check('lease-write-bypass-sub-root-role-denied', subSess.responses[4]?.isError === true && !fs.existsSync(path.join(plans, 'bypass-root.lease.md')), JSON.stringify(subSess.responses[4]));
      check('lease-write-bypass-sub-file-untouched', fs.readFileSync(subPath, 'utf8') === sentinel);
      mainSess.cleanup(); subSess.cleanup(); cleanDir(guardTmp);
    }
      // C: ledger_scan —— 共享核心必须产出 canonical receipt 与状态指纹，并覆盖三视图与累计模式。
      {
        const ledgerTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ledger-session-'));
        execSync('git init -q', { env: fixtureGitEnv(), cwd: ledgerTmp, stdio: 'ignore' });
        fs.writeFileSync(path.join(ledgerTmp, 'session-seed.txt'), '本轮裁定\n');
        execSync('git add session-seed.txt', { env: fixtureGitEnv(), cwd: ledgerTmp, stdio: 'ignore' });
        execSync('git -c user.email=a@b -c user.name=a commit -q -m ledger-session', { env: fixtureGitEnv(), cwd: ledgerTmp, stdio: 'ignore' });
        const s = await runSession({ role: 'main', workdir: ledgerTmp, envExtra, actions: [
          { id: 1, tool: 'ledger_scan', args: { mode: 'fine' } },
          { id: 2, tool: 'ledger_scan', args: { mode: 'fine', scope: '../outside' } },
        ] });
        const r = parse(s.responses[1]);
        // ledger 错误分类：不存在的累计基线须回「扫描失败 + 原始原因」，不得误称目录越界；
        // 有效基线仍接受、真实越界仍按原逻辑拒绝（下方断言）。
        {
          const comparison = await runSession({ role: 'main', workdir: ledgerTmp, envExtra, actions: [
            { id: 1, tool: 'ledger_scan', args: { reviewMode: 'cumulative', baseRef: 'HEAD', mode: 'fine' } },
            { id: 2, tool: 'ledger_scan', args: { reviewMode: 'cumulative', baseRef: 'ledger-missing-baseline', mode: 'fine' } },
          ] });
          try {
            const normal = parse(comparison.responses[1]);
            const failure = comparison.responses[2];
            const message = String(failure?.content?.[0]?.text || '');
            check('ledger-existing-base-accepted', normal.schema === 'ledger-receipt-v1' && typeof normal.receipt === 'string', JSON.stringify(normal).slice(0, 120));
            check('ledger-missing-base-classified', failure?.isError === true && message.includes('ledger-missing-baseline') && message.includes('扫描失败') && !message.includes('scope 越出工作区'), message);
          } finally { comparison.cleanup(); }
        }
        check('ledger-scan-structure', Array.isArray(r.hits) && r.counts && r.counts.high === 0 && r.counts.medium === 0 && r.counts.low === 0 && typeof r.state?.stateFingerprint === 'string', JSON.stringify(r.counts || r));
        check('ledger-scan-scope-outside-rejected', s.responses[2]?.isError === true && String(s.responses[2]?.content?.[0]?.text || '').includes('scope 越出工作区'), JSON.stringify(s.responses[2]));
        check('ledger-scan-receipt-shape', typeof r.receipt === 'string' && /^[A-Za-z0-9_-]+$/.test(r.receipt) && typeof r.state?.stateFingerprint === 'string' && r.state.stateFingerprint.length === 64, JSON.stringify({ receipt: r.receipt, state: r.state }));
        const directParams = ledgerScanCoreForTest.normalizeParams({ reviewMode: 'single', scanMode: 'fine', scopeDirs: [], domainWords: [], selfReferenceMode: 'external' }, ledgerTmp);
        const directScan = ledgerScanCoreForTest.scanLedger({ workspace: ledgerTmp, params: directParams });
        check('ledger-mcp-vs-checker-counts-equal', JSON.stringify(r.counts) === JSON.stringify(directScan.counts), JSON.stringify({ mcp: r.counts, direct: directScan.counts }));
        check('ledger-mcp-vs-checker-receipt-equal', r.receipt === directScan.receipt && r.scannerSha256 === directScan.scannerSha256, JSON.stringify({ mcpScanner: r.scannerSha256, directScanner: directScan.scannerSha256 }));
        s.cleanup(); cleanDir(ledgerTmp);

        const coreTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ledger-core-'));
        const corePath = path.join(here, '..', 'ledger-scan-core.cjs').replace(/\\/g, '/');
        const runCore = (args) => {
          const input = [
            'const core = require(' + JSON.stringify(corePath) + ');',
            'process.stdout.write(JSON.stringify(core.' + args + '));',
          ].join('\n');
          const script = path.join(coreTmp, 'core-probe.cjs');
          fs.writeFileSync(script, input, 'utf8');
          const out = execFileSync(process.execPath, [script], { cwd: coreTmp, encoding: 'utf8' });
          return JSON.parse(out);
        };
        execSync('git init -q', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        fs.writeFileSync(path.join(coreTmp, 'baseline.txt'), '得\n');
        execSync('git add baseline.txt', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        execSync('git -c user.email=a@b -c user.name=a commit -q -m base', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        const baseOid = execSync('git rev-parse HEAD', { env: fixtureGitEnv(), cwd: coreTmp, encoding: 'utf8' }).trim();
        fs.writeFileSync(path.join(coreTmp, 'committed.txt'), '真红\n');
        execSync('git add committed.txt', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        execSync('git -c user.email=a@b -c user.name=a commit -q -m committed', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        fs.writeFileSync(path.join(coreTmp, 'core-probe.cjs'), 'placeholder\n');
        fs.writeFileSync(path.join(coreTmp, 'staged.txt'), '本轮裁定\n');
        execSync('git add staged.txt', { env: fixtureGitEnv(), cwd: coreTmp, stdio: 'ignore' });
        fs.writeFileSync(path.join(coreTmp, 'unstaged.txt'), '见证据日志\n');
        fs.writeFileSync(path.join(coreTmp, 'untracked.txt'), '定稿\n');
        const singleParams = runCore('normalizeParams({reviewMode:"single",scanMode:"fine",scopeDirs:["."],domainWords:[],selfReferenceMode:"external"},' + JSON.stringify(coreTmp) + ')');
        const single = runCore('scanLedger({workspace:' + JSON.stringify(coreTmp) + ',params:' + JSON.stringify(singleParams) + '})');
        check('ledger-scan-single-staged-unstaged-untracked', single.counts.high === 3, JSON.stringify(single.counts));
        const cumulativeParams = runCore('normalizeParams({reviewMode:"cumulative",scanMode:"fine",baseRef:' + JSON.stringify(baseOid) + ',scopeDirs:["."],domainWords:[],selfReferenceMode:"external"},' + JSON.stringify(coreTmp) + ')');
        const cumulative = runCore('scanLedger({workspace:' + JSON.stringify(coreTmp) + ',params:' + JSON.stringify(cumulativeParams) + '})');
        check('ledger-scan-cumulative-committed-staged-unstaged-untracked', cumulative.counts.high === 4, JSON.stringify(cumulative.counts));

        fs.mkdirSync(path.join(coreTmp, 'mcp'), { recursive: true });
        fs.writeFileSync(path.join(coreTmp, 'mcp', 'ledger-scan-core.cjs'), '见证据日志\n', 'utf8');
        const externalParams = runCore('normalizeParams({reviewMode:"single",scanMode:"fine",scopeDirs:["."],domainWords:[],selfReferenceMode:"external"},' + JSON.stringify(coreTmp) + ')');
        const externalScan = runCore('scanLedger({workspace:' + JSON.stringify(coreTmp) + ',params:' + JSON.stringify(externalParams) + '})');
        const toolSuiteParams = runCore('normalizeParams({reviewMode:"single",scanMode:"fine",scopeDirs:["."],domainWords:[],selfReferenceMode:"tool-suite"},' + JSON.stringify(coreTmp) + ')');
        const toolSuiteScan = runCore('scanLedger({workspace:' + JSON.stringify(coreTmp) + ',params:' + JSON.stringify(toolSuiteParams) + '})');
        check('ledger-self-reference-mode-explicit', externalScan.counts.high === toolSuiteScan.counts.high + 1, JSON.stringify({ external: externalScan.counts, toolSuite: toolSuiteScan.counts }));
        check('ledger-receipt-binds-mode-and-scanner', externalScan.params.selfReferenceMode === 'external' && typeof externalScan.scannerSha256 === 'string' && externalScan.scannerSha256.length === 64, JSON.stringify({ params: externalScan.params, scannerSha256: externalScan.scannerSha256 }));
        const scannerMismatch = runCore('verifyReceipt(' + JSON.stringify(externalScan.receipt) + ',' + JSON.stringify(externalParams) + ',{...' + JSON.stringify(externalScan) + ',scannerSha256:"' + '0'.repeat(64) + '"})');
        check('ledger-receipt-scanner-mismatch-red', scannerMismatch.errors.includes('ledger-receipt-scanner-mismatch'), JSON.stringify(scannerMismatch));

        cleanDir(coreTmp);
        s.cleanup();
      }

    // D: append + Resume
    {
      let r = parse((await call(1, 'append_scoped_file', { filename: 'no.md', content: 'x' })).res);
      check('append-missing-file', r.ok === false && r.reason === 'NO_FILE', JSON.stringify(r));
      const w = await call(1, 'write_scoped_file', { filename: 'half.md', content: 'preamble\n<!-- LANDER:CONTINUE:x -->\n', createOnly: true });
      check('append-halffile-prep', w.res?.isError !== true, JSON.stringify(w.res));
      r = parse((await call(1, 'append_scoped_file', { filename: 'half.md', content: '## S\n', expectSentinel: true })).res);
      check('append-sentinel-replace-ok', r.ok === true && r.mode === 'SENTINEL_REPLACED', JSON.stringify(r));
      // 回归钉（基线绿）：每操作唯一哨兵标识逐字落盘——append 后文件尾哨兵标识等于本操作
      //   标识、被消费标识退场；调用方以「尾标识比对」即可在回执丢失时唯一判定本操作是否落位。
      const uidW = await call(1, 'write_scoped_file', { filename: 'uniq.md', content: 'HEAD\n<!-- LANDER:CONTINUE:doc-001 -->\n', createOnly: true });
      const uidApp = parse((await call(1, 'append_scoped_file', { filename: 'uniq.md', content: 'SEG\n<!-- LANDER:CONTINUE:doc-002 -->\n', expectSentinel: true })).res);
      const uidTxt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'uniq.md'), 'utf8');
      check('scoped-append-unique-sentinel-id-verbatim',
        !uidW.res?.isError && uidApp.ok === true && uidTxt.endsWith('<!-- LANDER:CONTINUE:doc-002 -->\n') && !uidTxt.includes('doc-001'),
        JSON.stringify(uidTxt));
      // 服务端强制：碰撞拒绝（X===Y，回执丢失双写面）、历史重放拒绝（X∈历史，含引导期
      // 补录种子标识）、sidecar 落盘、历史表损坏 fail-closed。期望值由契约推导。
      {
        const cPrep = await call(1, 'write_scoped_file', { filename: 'm07.md', content: 'HEAD\n<!-- LANDER:CONTINUE:m07-seed -->\n', createOnly: true });
        const c1 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG1\n<!-- LANDER:CONTINUE:m07-b -->\n', expectSentinel: true })).res);
        const c2 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG1-DUPE\n<!-- LANDER:CONTINUE:m07-b -->\n', expectSentinel: true })).res);
        const c2Txt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'm07.md'), 'utf8');
        check('scoped-append-sentinel-collision-rejected',
          !cPrep.res?.isError && c1.ok === true && c1.mode === 'SENTINEL_REPLACED'
            && c2.ok === false && c2.reason === 'SENTINEL_ID_COLLISION' && !c2Txt.includes('SEG1-DUPE'),
          JSON.stringify({ c1, c2 }));
        const c3 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG3\n<!-- LANDER:CONTINUE:m07-seed -->\n', expectSentinel: true })).res);
        const c4 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG4\n<!-- LANDER:CONTINUE:m07-c -->\n', expectSentinel: true })).res);
        const c5 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG5\n<!-- LANDER:CONTINUE:m07-b -->\n', expectSentinel: true })).res);
        // sidecar 读取带护栏：现实现零落盘时 ENOENT 不得崩脚手架（E-15 同惯用法——红灯证据=FAIL 行）；
        // 捕获降级为空数组仅影响断言读数，绿灯期望值不变（hist 必含三标识）。
        let hist = [];
        try { hist = JSON.parse(fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'm07.md.sentinel-history.json'), 'utf8')); } catch { /* sidecar 未落盘/损坏→保持空数组（eslint no-useless-assignment：catch 内重赋 [] 冗余） */ }
        fs.writeFileSync(path.join(tmp, '.kilo', 'plans', 'm07.md.sentinel-history.json'), '{not-json');
        const c6 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG6\n<!-- LANDER:CONTINUE:m07-d -->\n', expectSentinel: true })).res);
        check('scoped-append-sentinel-history-enforcement',
          c3.ok === false && c3.reason === 'SENTINEL_ID_REPLAY'
            && c4.ok === true && c5.ok === false && c5.reason === 'SENTINEL_ID_REPLAY'
            && hist.includes('m07-seed') && hist.includes('m07-b') && hist.includes('m07-c')
            && c6.ok === false && c6.reason === 'SENTINEL_HISTORY_UNREADABLE',
          JSON.stringify({ c3, c5, c6, hist }));
      }
      // 形态闸（实弹形态）：哨兵后尾随文字、中段双携均须拒，
      // 且文件不动。形态判定先于历史表读取——上一子例已把 sidecar 写坏，本例仍须以
      // SENTINEL_SHAPE_INVALID 拒绝（判据顺序的行为级证明）。期望由契约推导。
      {
        const s1 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'SEG-S1\n<!-- LANDER:CONTINUE:m07-tail --> tail-text\n', expectSentinel: true })).res);
        const s2 = parse((await call(1, 'append_scoped_file', { filename: 'm07.md', content: 'A\n<!-- LANDER:CONTINUE:m07-mid -->\nB\n<!-- LANDER:CONTINUE:m07-end -->\n', expectSentinel: true })).res);
        const sTxt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'm07.md'), 'utf8');
        check('scoped-append-sentinel-shape-rejected',
          s1.ok === false && s1.reason === 'SENTINEL_SHAPE_INVALID'
            && s2.ok === false && s2.reason === 'SENTINEL_SHAPE_INVALID'
            && !sTxt.includes('SEG-S1') && !sTxt.includes('m07-mid'),
          JSON.stringify({ s1, s2 }));
      }
      // 尾标识核对（expectedSentinelId）：与当前尾 id 不符 → STALE_TAIL_ID 整体拒绝，
      //   正文与哨兵逐字不动（历史表写入前）；相符 → A→B 替换照常（首次合法续写不受影响）。
      {
        const h13w = await call(1, 'write_scoped_file', { filename: 'h13.md', content: 'HEAD\n<!-- LANDER:CONTINUE:h13-a -->\n', createOnly: true });
        const h13stale = (await call(1, 'append_scoped_file', { filename: 'h13.md', content: 'SEG-STALE\n<!-- LANDER:CONTINUE:h13-b -->\n', expectSentinel: true, expectedSentinelId: 'h13-stale' })).res;
        const h13staleTxt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'h13.md'), 'utf8');
        const h13fresh = parse((await call(1, 'append_scoped_file', { filename: 'h13.md', content: 'SEG2\n<!-- LANDER:CONTINUE:h13-c -->\n', expectSentinel: true, expectedSentinelId: 'h13-a' })).res);
        const h13freshTxt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'h13.md'), 'utf8');
        check('scoped-append-expected-sentinel-id-reconciled',
          !h13w.res?.isError
          && String(h13stale?.content?.[0]?.text || '').includes('STALE_TAIL_ID')
          && h13staleTxt === 'HEAD\n<!-- LANDER:CONTINUE:h13-a -->\n'
          && h13fresh.ok === true && h13fresh.mode === 'SENTINEL_REPLACED'
          && h13freshTxt.includes('SEG2') && h13freshTxt.endsWith('<!-- LANDER:CONTINUE:h13-c -->\n'),
          JSON.stringify({ h13staleTxt, h13fresh }));
      }
      const literalBody = 'Invoice: ' + String.fromCharCode(36).repeat(2) + '15\n';
      const seed = 'Header\n' + '<!-- LANDER:' + 'CONTINUE:invoice -->\n';
      const prep = await call(1, 'write_scoped_file', { filename: 'invoice.md', content: seed, createOnly: true });
      const saved = parse((await call(1, 'append_scoped_file', { filename: 'invoice.md', content: literalBody, expectSentinel: true })).res);
      const actualBody = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'invoice.md'), 'utf8');
      check('append-content-literal-bytes', !prep.res?.isError && saved.ok === true && actualBody === 'Header\n' + literalBody, JSON.stringify(actualBody));
      const r2 = await call(1, 'write_scoped_file', { filename: 'half2.md', content: '<!-- LANDER:CONTINUE:free-label -->\n', createOnly: true });
      check('resume-prep-freeform', r2.res?.isError !== true, JSON.stringify(r2.res));
      const r3 = (await call(1, 'write_scoped_file', { filename: 'half2.md', content: 'ignored', createOnly: true })).res;
      check('resume-freeform-sentinel-id-is-half', String(r3?.content?.[0]?.text || '').includes('[RESUMABLE]'), JSON.stringify(r3));
      // Task 1.4a：RESUME_PATH 必须为 canonical g.rel，且回执指向 append_scoped_file（字段当前不存在 → 红）
      const resumeText = String(r3?.content?.[0]?.text || '');
      check('resume-path-canonical-rel', resumeText.includes('RESUME_PATH=half2.md') && resumeText.includes('append_scoped_file'), resumeText.slice(0, 140));
      // 尾随正文的哨兵不构成合法末行独立整行半成品：write 路 lease-target-exists、append 路 NO_SENTINEL
      const trail = await call(1, 'write_scoped_file', { filename: 'trail.md', content: '<!-- LANDER:CONTINUE:x --> trailing\n', createOnly: true });
      const trail2 = (await call(1, 'write_scoped_file', { filename: 'trail.md', content: 'ignored', createOnly: true })).res;
      check('scoped-sentinel-trailing-text-rejected-both', trail.res?.isError !== true && isDenied(trail2, 'lease-target-exists'), JSON.stringify(trail2));
      const trA = (await call(1, 'append_scoped_file', { filename: 'trail.md', content: '## appended\n', expectSentinel: true })).res;
      check('scoped-sentinel-trailing-append-no-sentinel', String(trA?.content?.[0]?.text || '').includes('NO_SENTINEL') && fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'trail.md'), 'utf8') === '<!-- LANDER:CONTINUE:x --> trailing\n', JSON.stringify(trA));
      // 空标识哨兵：createOnly 与 append 两路都不得当作半成品/可续写（共用非空标识末行正则）——append 现用 [^\n]* 误放行 → 红
      const eidPrep = await call(1, 'write_scoped_file', { filename: 'eid.md', content: 'a\n<!-- LANDER:CONTINUE: -->\n', createOnly: true });
      const eid = (await call(1, 'write_scoped_file', { filename: 'eid.md', content: 'x', createOnly: true })).res;
      const eidApp = (await call(1, 'append_scoped_file', { filename: 'eid.md', content: 'y\n', expectSentinel: true })).res;
      check('scoped-sentinel-empty-id-rejected-both',
        eidPrep.res?.isError !== true && isDenied(eid, 'lease-target-exists') && String(eidApp?.content?.[0]?.text || '').includes('NO_SENTINEL') && fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'eid.md'), 'utf8') === 'a\n<!-- LANDER:CONTINUE: -->\n',
        'write=' + JSON.stringify(eid) + ' append=' + JSON.stringify(eidApp));
      // 顺序两次追加：两段均守恒且按锁取得顺序排列（A 先于 B），末段清哨兵不留 LANDER 残留。
      // 同步：追加标识必须不同于被消费标识——旧夹具同标识 'x' 改为 'seg-a'（保序与守恒意图不变）。
      await call(1, 'write_scoped_file', { filename: 'order.md', content: 'HEAD\n<!-- LANDER:CONTINUE:x -->\n', createOnly: true });
      await call(1, 'append_scoped_file', { filename: 'order.md', content: 'SEGMENT-A\n<!-- LANDER:CONTINUE:seg-a -->\n', expectSentinel: true });
      await call(1, 'append_scoped_file', { filename: 'order.md', content: 'SEGMENT-B\n', expectSentinel: true });
      const orderTxt = fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'order.md'), 'utf8');
      const ia = orderTxt.indexOf('SEGMENT-A'); const ib = orderTxt.indexOf('SEGMENT-B');
      check('scoped-append-lock-before-read-no-lost-update', ia >= 0 && ib > ia && !orderTxt.includes('LANDER:CONTINUE'), 'A@' + ia + ' B@' + ib);
      // 结构守卫强化：顺序双 append 对「锁后读」无鉴别力（基线即绿）。补一条源码结构守卫——append 处理段内
      //   必须先 acquireScopedLock 再 readFileSync(target)；若有人回退为先读后锁，本守卫即红。
      {
        const gsrc = fs.readFileSync(SERVER, 'utf8');
        const seg = gsrc.slice(gsrc.indexOf("toolName === 'append_scoped_file'"));
        const lockI = seg.indexOf('acquireScopedLock(');
        const readI = seg.indexOf('readFileSync(target');
        check('scoped-append-lock-before-read-order-source', lockI >= 0 && readI >= 0 && lockI < readI, 'lock@' + lockI + ' read@' + readI);
        // 行内哨兵强化：行内哨兵（正文同行末尾 `<!-- … -->`）不得被认作可续写半成品。
        const inlineHalf = await call(1, 'write_scoped_file', { filename: 'inline-sent.md', content: 'A <!-- LANDER:CONTINUE:x -->', createOnly: true });
        const inlineHalf2 = (await call(1, 'write_scoped_file', { filename: 'inline-sent.md', content: 'y', createOnly: true })).res;
        const inlineApp = (await call(1, 'append_scoped_file', { filename: 'inline-sent.md', content: 'z\n', expectSentinel: true })).res;
        check('scoped-sentinel-inline-at-eof-rejected-both', inlineHalf.res?.isError !== true && isDenied(inlineHalf2, 'lease-target-exists') && String(inlineApp?.content?.[0]?.text || '').includes('NO_SENTINEL'), 'write=' + JSON.stringify(inlineHalf2) + ' append=' + JSON.stringify(inlineApp));
      }
    }
    } finally {
      for (const sess of tmpSessions.values()) await sess.close();
      tmpSessions.clear();
      await mainSess.close();
      cleanDir(tmp);
    }
  }

  // —— 临时身份探针 debug_identity_echo（默认关；MCP_IDENTITY_PROBE=1 才注册/响应）——
  {
    const tmpOff = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-probe-off-'));
    const sessOff = await runSession({ role: 'main', workdir: tmpOff, actions: [
      { listTools: true, id: 1 },
      { id: 2, tool: 'debug_identity_echo', args: {} }
    ] });
    const offNames = (sessOff.responses[1]?.tools || []).map((t) => t.name);
    check('probe-off-list-absent', !offNames.includes('debug_identity_echo'), 'got=' + offNames.length);
    check('probe-off-call-not-found', sessOff.responses[2]?.__jsonrpcError?.code === -32601, JSON.stringify(sessOff.responses[2]?.__jsonrpcError));
    sessOff.cleanup(); cleanDir(tmpOff);
  }
  {
    const tmpOn = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-probe-on-'));
    const sessOn = await runSession({ role: 'main', workdir: tmpOn, envExtra: { MCP_IDENTITY_PROBE: '1' },
      initClientInfo: { name: 'codebuddy-main-probe', version: 'test' }, actions: [
      { listTools: true, id: 1 },
      { id: 2, tool: 'debug_identity_echo', args: {}, meta: { runtime_scope: 'subagent', origin: 'probe-suite', report_path: '.kilo/plans/pr-review/x.md', session_id: 'sid-x', lease_sid: 'lease-x' } }
    ] });
    const onNames = (sessOn.responses[1]?.tools || []).map((t) => t.name);
    check('probe-on-list-present', onNames.includes('debug_identity_echo') && onNames.length === 10 + 1, 'got=' + onNames.length);
    const echo = (() => { try { return JSON.parse(sessOn.responses[2]?.content?.[0]?.text || '{}'); } catch { return {}; } })();
    check('probe-on-echo-role', echo.role === 'main' && echo.envMcpRole === 'main' && echo.transport === 'stdio', JSON.stringify(echo.role) + '/' + JSON.stringify(echo.transport));
    check('probe-on-echo-clientinfo', echo.clientInfo && echo.clientInfo.name === 'codebuddy-main-probe', JSON.stringify(echo.clientInfo));
    check('probe-on-echo-meta', echo.meta && echo.meta.runtime_scope === 'subagent' && echo.meta.origin === '<redacted>', JSON.stringify(echo.meta));
    check('probe-meta-whitelist-echo', echo.meta && echo.meta.report_path === '.kilo/plans/pr-review/x.md' && echo.meta.session_id === 'sid-x' && echo.meta.lease_sid === 'lease-x', JSON.stringify(echo.meta));
    sessOn.cleanup(); cleanDir(tmpOn);
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-write-'));
    // write_scoped_file 的 fail-closed 路——JS harness 不注入 params._meta.runtime_scope，
    // 故任何调用都应被拒（放行路需 ZCode 宿主注入 subagent 信号，端到端冒烟另验）。
    const sessScoped = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'probe-scoped.md', content: '# probe' } },
    ] });
    check('write-scoped-file-no-meta-deny', isDenied(sessScoped.responses[1], '主代理/未知调用方不得直接写计划文件'));
    check('write-scoped-file-no-meta-no-artifact', !fs.existsSync(path.join(tmp, '.kilo')));
    sessScoped.cleanup(); cleanDir(tmp);
  }

  // —— append_scoped_file 身份双锚：无 _meta 的 main 调用须拒且不改文件 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-append-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, 'half.md'), 'preamble\n<!-- LANDER:CONTINUE:x -->\n', 'utf8');
    const before = fs.readFileSync(path.join(plans, 'half.md'), 'utf8');
    const sessAppend = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'append_scoped_file', args: { filename: 'half.md', content: '## appended\n', expectSentinel: true } },
    ] });
    check('append-scoped-file-no-meta-deny', isDenied(sessAppend.responses[1], '主代理/未知调用方不得直接写计划文件'));
    check('append-scoped-file-no-meta-no-mutation', fs.readFileSync(path.join(plans, 'half.md'), 'utf8') === before);
    sessAppend.cleanup(); cleanDir(tmp);
  }

  // —— debug_identity_echo 全量回显 _meta 泄露面 → 白名单投影（现码回显 secret=红，修复后不含=绿）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-probe-redact-'));
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_IDENTITY_PROBE: '1' }, actions: [
      { id: 1, tool: 'debug_identity_echo', args: {}, meta: { runtime_scope: 'subagent', secret: 'LEAKCANARY', unknown_key: 'CANARY2' } }
    ] });
    const txt = sess.responses[1]?.content?.[0]?.text || '';
    const leaked = txt.includes('LEAKCANARY');
    const keptSignal = txt.includes('subagent');
    check('probe-meta-redacted', !leaked && keptSignal && txt.includes('<redacted>'));
    check('probe-meta-unknown-redacted', !txt.includes('CANARY2') && !leaked, 'unknown _meta keys must stay redacted');
    sess.cleanup(); cleanDir(tmp);
  }

  // —— all 受控写档（MCP_WRITE_MODE=all）：实例即身份锚；锁域与 sub 档全同 ——
  {
    const tmpAM = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-main-'));
    const sessAM = await runSession({ role: 'main', workdir: tmpAM, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'all-main.md', content: '# all main' } },
      { id: 2, tool: 'write_scoped_file', args: { filename: '../all-escape.md', content: 'x' } },
      { id: 3, tool: 'write_scoped_file', args: { filename: 'all-bad.txt', content: 'x' } },
      { listTools: true, id: 4 }
    ] });
    check('all-main-allow', !sessAM.responses[1]?.isError && fs.existsSync(path.join(tmpAM, '.kilo', 'plans', 'all-main.md')));
    check('all-main-escape-deny', sessAM.responses[2]?.isError === true && sessAM.responses[3]?.isError === true && !fs.existsSync(path.join(tmpAM, 'all-escape.md')));
    const wsfDescAM = ((sessAM.responses[4]?.tools || []).find((t) => t.name === 'write_scoped_file') || {}).description || '';
    check('all-list-desc-parity', wsfDescAM.includes('实例身份档'));
    sessAM.cleanup(); cleanDir(tmpAM);
  }
  {
    const tmpAS = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-sub-'));
    const plansAS = path.join(tmpAS, '.kilo', 'plans');
    fs.mkdirSync(path.join(plansAS, 'review'), { recursive: true });
    fs.writeFileSync(path.join(plansAS, 'review', 'all-edit.md'), '# A\nB\n', 'utf8');
    const sessAS = await runSession({ role: 'subagent', workdir: tmpAS, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'review/all-sub.md', content: '# all sub' } },
      { id: 2, tool: 'write_scoped_file', args: { filename: '../all-escape.md', content: 'x' } },
      { id: 3, tool: 'edit_scoped_file', args: { filename: 'review/all-edit.md', oldString: 'B', newString: 'B2' } },
      { id: 4, tool: 'write_scoped_file', args: { filename: 'all-root.md', content: 'x' } }
    ] });
    check('all-sub-allow', !sessAS.responses[1]?.isError && fs.existsSync(path.join(plansAS, 'review', 'all-sub.md')));
    check('all-sub-escape-deny', sessAS.responses[2]?.isError === true && !fs.existsSync(path.join(tmpAS, 'all-escape.md')));
    check('all-edit-sub-allow', !sessAS.responses[3]?.isError && fs.readFileSync(path.join(plansAS, 'review', 'all-edit.md'), 'utf8') === '# A\nB2\n');
    check('all-sub-root-deny', sessAS.responses[4]?.isError === true && !fs.existsSync(path.join(plansAS, 'all-root.md')));
    sessAS.cleanup(); cleanDir(tmpAS);
  }
  {
    const tmpAF = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-malformed-'));
    const sessAF = await runSession({ role: 'main', workdir: tmpAF, envExtra: { MCP_WRITE_MODE: 'All' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'af.md', content: 'x' } }
    ] });
    check('all-malformed-failclosed', isDenied(sessAF.responses[1], '主代理/未知调用方不得直接写计划文件') && !fs.existsSync(path.join(tmpAF, '.kilo')));
    sessAF.cleanup(); cleanDir(tmpAF);
  }

  // —— 子实例复审面 junction 真实路径逃逸回归（词面闸被区内链接击穿 → 现码放行=红，修复后=绿）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-jct-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    let linked = false;
    try { fs.symlinkSync(plans, path.join(plans, 'review'), 'junction'); linked = true; } catch { /* 无权限环境 SKIP */ }
    if (linked) {
      const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'review/ESCAPED.md', content: '#e' } }
      ] });
      check('all-sub-junction-review-deny', sess.responses[1]?.isError === true && !fs.existsSync(path.join(plans, 'ESCAPED.md')));
      sess.cleanup();
      try { fs.rmdirSync(path.join(plans, 'review')); } catch { /* 拆 junction 链接，防递归 rm 穿链 */ }
    } else { console.log('SKIP all-sub-junction-review-deny (junction unavailable)'); }
    cleanDir(tmp);
  }
  // —— edit_scoped_file 同型逃逸（review→plans junction，编辑落到根主笔面既存文件 → 现码=红，修复后=绿）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-editjct-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, 'ROOTPLAN.md'), '# A\nB\n', 'utf8');
    let linked = false;
    try { fs.symlinkSync(plans, path.join(plans, 'review'), 'junction'); linked = true; } catch { /* 无权限环境 SKIP */ }
    if (linked) {
      const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'edit_scoped_file', args: { filename: 'review/ROOTPLAN.md', oldString: 'B', newString: 'HACKED' } }
      ] });
      const untouched = !fs.readFileSync(path.join(plans, 'ROOTPLAN.md'), 'utf8').includes('HACKED');
      check('all-edit-sub-junction-review-deny', sess.responses[1]?.isError === true && untouched);
      sess.cleanup();
      try { fs.rmdirSync(path.join(plans, 'review')); } catch { /* junction 清理失败不阻断 */ }
    } else { console.log('SKIP all-edit-sub-junction-review-deny (junction unavailable)'); }
    cleanDir(tmp);
  }
  // —— append_scoped_file 同型逃逸（review→plans junction，追加落到根主笔面既存文件 → 现码=红，修复后=绿）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-appendjct-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, 'ROOTPLAN.md'), '# A\n<!-- LANDER:CONTINUE:x -->\n', 'utf8');
    let linked = false;
    try { fs.symlinkSync(plans, path.join(plans, 'review'), 'junction'); linked = true; } catch { /* 无权限环境 SKIP */ }
    if (linked) {
      const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'append_scoped_file', args: { filename: 'review/ROOTPLAN.md', content: '## leak\n', expectSentinel: true } }
      ] });
      const after = fs.readFileSync(path.join(plans, 'ROOTPLAN.md'), 'utf8');
      check('all-append-sub-junction-review-deny', sess.responses[1]?.isError === true && !after.includes('## leak'));
      sess.cleanup();
      try { fs.rmdirSync(path.join(plans, 'review')); } catch { /* 拆 junction 链接 */ }
    } else { console.log('SKIP all-append-sub-junction-review-deny (junction unavailable)'); }
    cleanDir(tmp);
  }
  // —— main 实例 all 档面：根/test-evidence 放行，review/pr-review 报告面拒绝（报告面留给子实例）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-mainsurf-'));
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'root-plan.md', content: 'r' } },
      { id: 2, tool: 'write_scoped_file', args: { filename: 'test-evidence/e.md', content: 'e' } },
      { id: 3, tool: 'write_scoped_file', args: { filename: 'review/rr.md', content: 'rr' } },
      { id: 4, tool: 'write_scoped_file', args: { filename: 'pr-review/pp.md', content: 'pp' } }
    ] });
    const deniedText = (i) => String(sess.responses[i]?.content?.[0]?.text || '');
    check('all-main-surface-root-evidence-allow-review-denied',
      sess.responses[1]?.isError !== true && sess.responses[2]?.isError !== true
      && sess.responses[3]?.isError === true && deniedText(3).includes('main-report-surface-denied')
      && sess.responses[4]?.isError === true && deniedText(4).includes('main-report-surface-denied')
      && !fs.existsSync(path.join(tmp, '.kilo', 'plans', 'review', 'rr.md'))
      && !fs.existsSync(path.join(tmp, '.kilo', 'plans', 'pr-review', 'pp.md')),
      'main must allow root/test-evidence and deny review/pr-review write: ' + JSON.stringify([sess.responses[3], sess.responses[4]]).slice(0, 240));
    sess.cleanup(); cleanDir(tmp);
  }
  // —— main 实例 all 档 edit/append 报告面拒绝（同型三闸，目标文件预置以隔离面闸与 NO_FILE）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-mainsurf-editappend-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(path.join(plansDir, 'review'), { recursive: true });
    fs.mkdirSync(path.join(plansDir, 'pr-review'), { recursive: true });
    fs.writeFileSync(path.join(plansDir, 'review', 'rr.md'), 'RR', 'utf8');
    fs.writeFileSync(path.join(plansDir, 'pr-review', 'pp.md'), 'PP', 'utf8');
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'review/rr.md', oldString: 'RR', newString: 'HACKED' } },
      { id: 2, tool: 'append_scoped_file', args: { filename: 'pr-review/pp.md', content: '\nHACKED', expectSentinel: false } }
    ] });
    const deniedText = (i) => String(sess.responses[i]?.content?.[0]?.text || '');
    check('all-main-edit-append-report-surface-denied',
      sess.responses[1]?.isError === true && deniedText(1).includes('main-report-surface-denied')
      && sess.responses[2]?.isError === true && deniedText(2).includes('main-report-surface-denied')
      && fs.readFileSync(path.join(plansDir, 'review', 'rr.md'), 'utf8') === 'RR'
      && fs.readFileSync(path.join(plansDir, 'pr-review', 'pp.md'), 'utf8') === 'PP',
      'main edit/append on report surface must deny and preserve target: ' + JSON.stringify([sess.responses[1], sess.responses[2]]).slice(0, 240));
    sess.cleanup(); cleanDir(tmp);
  }
  // —— Sub-profile main instance report surface denial (new contract: refusal gate no longer gated by WRITE_MODE==='all';
  //   wiring basis spec/platform/zcode/manifest.json: reviewer child agents all bind subagent instance write tools) ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sub-mainsurf-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(path.join(plans, 'review'), { recursive: true });
    fs.writeFileSync(path.join(plans, 'review', 'rr.md'), 'RR', 'utf8');
    const metaSub = { runtime_scope: 'subagent' };
    const sess = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'review/rr.md', content: 'HACKED' }, meta: metaSub },
      { id: 2, tool: 'edit_scoped_file', args: { filename: 'review/rr.md', oldString: 'RR', newString: 'HACKED' }, meta: metaSub },
      { id: 3, tool: 'append_scoped_file', args: { filename: 'review/rr.md', content: '\nHACKED', expectSentinel: false }, meta: metaSub },
      { id: 4, listTools: true },
    ] });
    const deniedText = (i) => String(sess.responses[i]?.content?.[0]?.text || '');
    check('sub-main-report-surface-denied-all-three',
      sess.responses[1]?.isError === true && deniedText(1).includes('main-report-surface-denied')
      && sess.responses[2]?.isError === true && deniedText(2).includes('main-report-surface-denied')
      && sess.responses[3]?.isError === true && deniedText(3).includes('main-report-surface-denied')
      && fs.readFileSync(path.join(plans, 'review', 'rr.md'), 'utf8') === 'RR',
      'sub-profile main must deny report surface on write/edit/append: ' + JSON.stringify([sess.responses[1], sess.responses[2], sess.responses[3]]).slice(0, 240));
    const appTool = (sess.responses[4]?.tools || []).find((t) => t.name === 'append_scoped_file') || {};
    check('append-expected-sentinel-id-schema-declared',
      appTool?.inputSchema?.properties?.expectedSentinelId?.type === 'string'
      && (appTool?.description || '').includes('expectedSentinelId'),
      JSON.stringify(appTool?.inputSchema?.properties?.expectedSentinelId || null));
    sess.cleanup(); cleanDir(tmp);
  }
  // —— fail-closed: non-canonical rel targets (e.g. filename with spaces) are explicitly denied at the lease gate
  //   (previously resolveBodyLeaseCandidates silently returned ok:true/list:[] as "no lease") ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-h6-canonical-'));
    const sess = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'with space.md', content: 'x' }, meta: { runtime_scope: 'subagent' } },
    ] });
    const text = String(sess.responses[1]?.content?.[0]?.text || '');
    check('h6-noncanonical-rel-lease-gate-denied',
      sess.responses[1]?.isError === true && text.includes('lease-holder-binding') && text.includes('lease-target-not-canonical')
      && !fs.existsSync(path.join(tmp, '.kilo', 'plans', 'with space.md')), text.slice(0, 160));
    sess.cleanup(); cleanDir(tmp);
  }
  // —— write_scoped_file createOnly 独占创建（租约确定性命名 + CAS 协议依赖的原子首建）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-createonly-'));
    const lease = 'fixture-createonly-exclusive.md';
    const leaseFile = path.join(tmp, '.kilo', 'plans', lease);
    const envExtra = { MCP_WRITE_MODE: 'all' };
    const s1 = await runSession({ role: 'main', workdir: tmp, envExtra, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: lease, content: 'LEASE: T|r|t|s1\n', createOnly: true } },
      { id: 2, listTools: true }
    ] });
    check('createonly-first-create-ok', s1.responses[1]?.isError !== true && fs.readFileSync(leaseFile, 'utf8').startsWith('LEASE: T|r|t|s1'));
    const wsf = (s1.responses[2]?.tools || []).find((t) => t.name === 'write_scoped_file');
    check('createonly-schema-declared', wsf?.inputSchema?.properties?.createOnly?.type === 'boolean' && (wsf?.description || '').includes('lease-target-exists'));
    s1.cleanup();

    const s2 = await runSession({ role: 'main', workdir: tmp, envExtra, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: lease, content: 'LEASE: T|r|t|s2\n', createOnly: true } },
    ] });
    check('createonly-existing-rejected', isDenied(s2.responses[1], 'lease-target-exists') && fs.readFileSync(leaseFile, 'utf8').startsWith('LEASE: T|r|t|s1'));
    s2.cleanup();
    // 竞态修复回归锚（release-before-send）：错误路必须在回执前释放锁——客户端收到
    // lease-target-exists 拒绝后立即重试，不得依赖 10s 陈旧自愈窗口。此处刻意不做任何
    // mtime 回拨或等待：若实现回退为「send 先于 release」，客户端 kill 先于释放执行，
    // 锁以 mtime 新鲜形态残留，下方两断言必红（真红＝夹具时序回退）；陈旧锁自愈本身
    // 仍由 scoped-write-stale-evicted 夹具另行守卫。
    check('createonly-error-path-released-before-receipt', !fs.existsSync(path.join(tmp, '.kilo', 'plans', '.tmp-lock-' + lease + '.lock')));

    const s3 = await runSession({ role: 'main', workdir: tmp, envExtra, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: lease, content: 'LEASE: T|r|t|s3\n' } },
    ] });
    check('createonly-default-overwrite-ok', s3.responses[1]?.isError !== true && fs.readFileSync(leaseFile, 'utf8').startsWith('LEASE: T|r|t|s3'));
    s3.cleanup(); cleanDir(tmp);
  }

  // —— Task 1.3 原子失败注入（createOnly 部分写清理 / overwrite·edit·append 失败保旧 + INJECTED ENOSPC 命中实证）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-atomic-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    const fenv = (match) => ({ MCP_WRITE_MODE: 'all', MCP_FS_FAULT_MATCH: match, MCP_FS_FAULT_CODE: 'ENOSPC', NODE_OPTIONS: '--require=' + helperPath });
    const callFault = async (match, tool, args) => {
      const s = await runSession({ role: 'main', workdir: tmp, envExtra: fenv(match), actions: [{ id: 1, tool, args }] });
      const out = { res: s.responses[1], text: String(s.responses[1]?.content?.[0]?.text || '') };
      s.cleanup();
      return out;
    };
    const prepSess = await openSession({ role: 'main', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' } });
    const prep = async (name, content) => {
      await prepSess.tool('write_scoped_file', { filename: name, content, createOnly: true });
    };
    // 三个 prep 先经单一持久会话完成（3 次冷启动 → 1 次）；四路故障注入互异前缀、独立目标，
    //   各自 runSession（spawn-time env 不同不得复用），改 Promise.all 并发。
    await prep('t.overwrite.md', 'ORIGINAL\n');
    await prep('t.edit.md', 'ORIGINAL\n');
    await prep('t.append.md', 'ORIGINAL\n<!-- LANDER:CONTINUE:x -->\n');
    // (1) createOnly 部分写：注入命中目标 → 本次独占创建的半成品须清理，无残留（当前直接写目标且无清理 → 红）
    // (2) overwrite 失败保旧 (3) edit 失败保旧 (4) append 失败保旧——判据逐字保留，仅并发化。
    const [c1, c2, c3, c4] = await Promise.all([
      callFault('create-partial.md', 'write_scoped_file', { filename: 'create-partial.md', content: 'FULL\n', createOnly: true }),
      callFault('.overwrite.md.write-', 'write_scoped_file', { filename: 't.overwrite.md', content: 'NEW\n' }),
      callFault('.edit.md.edit-', 'edit_scoped_file', { filename: 't.edit.md', oldString: 'ORIGINAL', newString: 'REPLACED', expectedCount: 1 }),
      callFault('.append.md.append-', 'append_scoped_file', { filename: 't.append.md', content: '## appended\n', expectSentinel: true }),
    ]);
    check('scoped-write-createonly-partial-cleaned', c1.res?.isError === true && c1.text.includes('INJECTED ENOSPC') && !fs.existsSync(path.join(plansDir, 'create-partial.md')), c1.text.slice(0, 120));
    check('scoped-write-overwrite-failure-preserves-old', c2.res?.isError === true && c2.text.includes('INJECTED ENOSPC') && fs.readFileSync(path.join(plansDir, 't.overwrite.md'), 'utf8') === 'ORIGINAL\n', c2.text.slice(0, 120));
    check('scoped-edit-failure-preserves-old', c3.res?.isError === true && c3.text.includes('INJECTED ENOSPC') && fs.readFileSync(path.join(plansDir, 't.edit.md'), 'utf8') === 'ORIGINAL\n', c3.text.slice(0, 120));
    check('scoped-append-failure-preserves-old', c4.res?.isError === true && c4.text.includes('INJECTED ENOSPC') && fs.readFileSync(path.join(plansDir, 't.append.md'), 'utf8') === 'ORIGINAL\n<!-- LANDER:CONTINUE:x -->\n', c4.text.slice(0, 120));
        // 租约写入数据保全：五个取得/释放分支各用独立临时工作区与故障注入，
        // 命中专属租约基名（旧实现直写目标、新实现写临时件均触发）。prepare 直接用 UTF-8 fixture，
        // 不经 write_scoped_file 准备 .lease.md（受控写会拒绝 .lease.md）。
        await Promise.all(['create', 'renew', 'occupied-denied', 'released', 'release'].map(async (op) => {
          const leaseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-io-'));
          try {
            const leases = path.join(leaseTmp, '.kilo', 'plans');
            fs.mkdirSync(leases, { recursive: true });
            const target = 'document-io';
            const base = target + '.lease.md';
            const file = path.join(leases, base);
            const stamp = new Date(Date.now() - (op === 'occupied-denied' ? 20 * 60 * 1000 : 0)).toISOString();
            const owner = 'original-test-holder';
            const state = op === 'released' ? 'RELEASED' : 'LEASE';
            const bytes = Buffer.from(`${state}: ${target}|n/a|${stamp}|${owner}\r\nnotes\r\n`);
            if (op !== 'create') fs.writeFileSync(file, bytes);
            const args = { targetId: target, sessionEntropy: op === 'occupied-denied' ? 'next-test-holder' : owner };
            const tool = op === 'release' ? 'lease_release' : 'lease_acquire';
            const s = await runSession({ role: 'main', workdir: leaseTmp, envExtra: fenv(base), actions: [{ id: 1, tool, args }] });
            try {
              const response = s.responses[1];
              const msg = String(response?.content?.[0]?.text || '');
              check('lease-io-fault-observed-' + op, op === 'occupied-denied'
                ? response?.isError !== true && msg.includes('HELD_BY_OTHER')
                : response?.isError === true && msg.includes('INJECTED ENOSPC'), msg);
              check('lease-io-preserves-state-' + op, op === 'create' ? !fs.existsSync(file) : fs.existsSync(file) && fs.readFileSync(file).equals(bytes));
              check('lease-io-residue-' + op, fs.readdirSync(leases).every(name => name === base));
            } finally { s.cleanup(); }
          } finally { cleanDir(leaseTmp); }
        }));
        // 正常释放：成功路径只改首行前缀，CRLF 与多行正文逐字保真（故障循环只验失败保旧，不可替代）。
        {
          const leaseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-release-eol-'));
          try {
            const leases = path.join(leaseTmp, '.kilo', 'plans');
            fs.mkdirSync(leases, { recursive: true });
            const target = 'document-eol';
            const file = path.join(leases, target + '.lease.md');
            const stamp = new Date().toISOString();
            const owner = 'eol-test-holder';
            const bytes = Buffer.from(`LEASE: ${target}|n/a|${stamp}|${owner}\r\nnotes\r\nsecond line\r\n`);
            fs.writeFileSync(file, bytes);
            const s = await runSession({ role: 'main', workdir: leaseTmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
              { id: 1, tool: 'lease_release', args: { targetId: target, sessionEntropy: owner } },
            ] });
            try {
              const r = (() => { const t = s.responses[1]?.content?.[0]?.text || '{}'; try { return JSON.parse(t); } catch { return { _raw: t }; } })();
              check('lease-release-eol-success', r.released === true && r.reason === 'RELEASED', JSON.stringify(s.responses[1]));
              const expected = Buffer.concat([Buffer.from('RELEASED:'), bytes.subarray(bytes.indexOf(':') + 1)]);
              check('lease-release-eol-preserves-body', fs.existsSync(file) && fs.readFileSync(file).equals(expected), fs.existsSync(file) ? JSON.stringify(fs.readFileSync(file).toString()) : 'MISSING');
              check('lease-release-eol-no-residue', fs.readdirSync(leases).every(name => name === target + '.lease.md'));
            } finally { s.cleanup(); }
          } finally { cleanDir(leaseTmp); }
        }
        // 无临时件/锁残留
        let residue = [];
    try { residue = fs.readdirSync(plansDir).filter((f) => /\.(write|edit|append)-[0-9a-f][0-9a-f-]*\.tmp$/.test(f) || f.startsWith('.tmp-lock-') || f.startsWith('.tmp-edit-')); } catch { /* 目录不可读则按无残留处理 */ }
    check('scoped-write-failure-no-temp-residue', residue.length === 0, 'residue=' + residue.join(','));
    await prepSess.close();
    cleanDir(tmp);
  }

  // —— edit_scoped_file 错误路释放时序（release-before-send 家族：count-guard 持锁错误站代表）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-editrace-'));
    fs.mkdirSync(path.join(tmp, '.kilo', 'plans'), { recursive: true });
    const envExtra = { MCP_WRITE_MODE: 'all' };
    fs.writeFileSync(path.join(tmp, '.kilo', 'plans', 'e.md'), 'alpha\n', 'utf8');
    const s1 = await runSession({ role: 'main', workdir: tmp, envExtra, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'e.md', oldString: '不存在的锚', newString: 'x', expectedCount: 1 } },
    ] });
    check('editrace-count-guard-rejected', isDenied(s1.responses[1], 'scoped-edit-count-guard'));
    s1.cleanup();
    // release-before-send：回执抵达时锁必须已释放（刻意无 mtime 回拨/等待）；实现回退为
    // 「send 先于 release」时客户端 kill 先于释放执行，残留锁 mtime 新鲜不得自愈，下方两断言必红。
    check('editrace-error-path-released-before-receipt', !fs.existsSync(path.join(tmp, '.kilo', 'plans', '.tmp-lock-e.md.lock')));
    const s2 = await runSession({ role: 'main', workdir: tmp, envExtra, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'e.md', oldString: 'alpha', newString: 'beta', expectedCount: 1 } },
    ] });
    check('editrace-retry-after-error-ok', s2.responses[1]?.isError !== true && fs.readFileSync(path.join(tmp, '.kilo', 'plans', 'e.md'), 'utf8') === 'beta\n');
    s2.cleanup(); cleanDir(tmp);
  }

  // —— 子实例 all 档写 test-evidence/ 被词面闸拒（复审面收窄，回归守卫）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-subte-'));
    const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'test-evidence/x.md', content: 'x' } }
    ] });
    check('all-sub-testevidence-deny', sess.responses[1]?.isError === true);
    sess.cleanup(); cleanDir(tmp);
  }
  // —— 子实例 all 档 tools/list 描述与主档同为"实例身份档"（ROLE 拆文案后仍含锚串，护 all-list-desc-parity 同族）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-subdesc-'));
    const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, listTools: true }
    ] });
    const d = ((sess.responses[1]?.tools || []).find((t) => t.name === 'write_scoped_file') || {}).description || '';
    check('all-desc-surface-parity-sub', d.includes('实例身份档') && d.includes('review/'));
    sess.cleanup(); cleanDir(tmp);
  }
  // —— 深层 junction（review 为真实目录，其下 evil→区外）逃逸拒（Files 承诺 all-sub-nested-junction-deny）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-nestjct-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-nestout-'));
    fs.mkdirSync(path.join(plans, 'review'), { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(plans, 'review', 'evil'), 'junction'); linked = true; } catch { /* SKIP */ }
    if (linked) {
      const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'review/evil/x.md', content: 'x' } }
      ] });
      check('all-sub-nested-junction-deny', sess.responses[1]?.isError === true && !fs.existsSync(path.join(outside, 'x.md')));
      sess.cleanup();
      try { fs.rmdirSync(path.join(plans, 'review', 'evil')); } catch { /* junction 清理失败不阻断 */ }
    } else { console.log('SKIP all-sub-nested-junction-deny (junction unavailable)'); }
    cleanDir(tmp); cleanDir(outside);
  }
  // —— 不该触发域主盘钉——首建 review/、真实 review/ 下深层子目录（均无链接）放行（护合成闸不误伤）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-all-suballow-'));
    const plans = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    const sess = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'review/first.md', content: 'f' } },
      { id: 2, tool: 'write_scoped_file', args: { filename: 'review/sub/deep.md', content: 'd' } }
    ] });
    check('all-sub-firstwrite-allow', sess.responses[1]?.isError !== true && fs.existsSync(path.join(plans, 'review', 'first.md')));
    check('all-sub-deep-allow', sess.responses[2]?.isError !== true && fs.existsSync(path.join(plans, 'review', 'sub', 'deep.md')));
    sess.cleanup(); cleanDir(tmp);
  }

  // —— write_scoped_file 成功路 + 5 类逃逸变体（注入 _meta.runtime_scope=subagent）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-success-'));
    const meta = { runtime_scope: 'subagent' };
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_AUDIT_LOG: '1' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'probe-ok.md', content: '# ok' }, meta },
      { id: 2, tool: 'write_scoped_file', args: { filename: '../escape.md', content: 'x' }, meta },
      { id: 3, tool: 'write_scoped_file', args: { filename: 'C:/abs.md', content: 'x' }, meta },
      { id: 4, tool: 'write_scoped_file', args: { filename: 'bad.txt', content: 'x' }, meta },
      { id: 5, tool: 'write_scoped_file', args: { filename: 'big.md', content: 'x'.repeat(262145) }, meta },
      { id: 6, tool: 'write_scoped_file', args: { filename: 'sub/dir/nested.md', content: '# n' }, meta },
    ] });
    check('write-scoped-success-writes', !sess.responses[1].isError && fs.existsSync(path.join(tmp, '.kilo', 'plans', 'probe-ok.md')));
    check('write-scoped-escape-deny', sess.responses[2] && sess.responses[2].isError);
    check('write-scoped-drive-deny', sess.responses[3] && sess.responses[3].isError);
    check('write-scoped-nonext-deny', sess.responses[4] && sess.responses[4].isError);
    check('write-scoped-oversize-deny', sess.responses[5] && sess.responses[5].isError);
    check('write-scoped-nested-ok', !sess.responses[6].isError && fs.existsSync(path.join(tmp, '.kilo', 'plans', 'sub', 'dir', 'nested.md')));
    const scopedAuditFile = path.join(sess.home, '.config', 'kilo', 'governor-audit.jsonl');
    const scopedRecs = fs.existsSync(scopedAuditFile) ? fs.readFileSync(scopedAuditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    check('write-scoped-audit-recorded', scopedRecs.some((r) => r.event === 'scoped_write' && r.allowed === true));
    sess.cleanup(); cleanDir(tmp);
  }

  // —— edit_scoped_file 成功路 + 拒绝面（注入 _meta.runtime_scope=subagent）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-edit-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    fs.writeFileSync(path.join(plansDir, 'edit-ok.md'), '# A\nB\nC\n', 'utf8');
    fs.writeFileSync(path.join(plansDir, 'two.md'), 'B\nB\n', 'utf8');
    fs.writeFileSync(path.join(plansDir, 'big.md'), 'N' + 'a'.repeat(250 * 1024 - 1), 'utf8');
    const meta = { runtime_scope: 'subagent' };
    const sess = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_AUDIT_LOG: '1' }, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B', newString: 'B2' }, meta },
      { id: 2, tool: 'edit_scoped_file', args: { filename: 'two.md', oldString: 'B', newString: 'X' }, meta },
      { id: 3, tool: 'edit_scoped_file', args: { filename: 'two.md', oldString: 'B', newString: 'X', expectedCount: 2 }, meta },
      { id: 4, tool: 'edit_scoped_file', args: { filename: 'ghost.md', oldString: 'A', newString: 'B' }, meta },
      { id: 5, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'B2' }, meta },
      { id: 6, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'B3' } },
      { id: 7, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'ZZZ', newString: 'Q', expectedCount: 0 }, meta },
      { id: 8, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'C', expectedCount: -1 }, meta },
      { id: 9, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'C', expectedCount: 2.5 }, meta },
      { id: 10, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'C', expectedCount: '2' }, meta },
      { id: 11, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'B2', newString: 'C', expectedCount: NaN }, meta },
      { id: 12, tool: 'edit_scoped_file', args: { filename: 'big.md', oldString: 'N', newString: 'x'.repeat(102400) }, meta },
      { id: 13, tool: 'edit_scoped_file', args: { filename: '../escape.md', oldString: 'A', newString: 'B' }, meta },
      { id: 14, tool: 'edit_scoped_file', args: { filename: 'C:/abs.md', oldString: 'A', newString: 'B' }, meta },
      { id: 15, tool: 'edit_scoped_file', args: { filename: 'bad.txt', oldString: 'A', newString: 'B' }, meta },
      { id: 16, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'y'.repeat(262145), newString: 'z' }, meta },
      { id: 17, tool: 'edit_scoped_file', args: { filename: 'edit-ok.md', oldString: 'w'.repeat(262145), newString: 'z' }, meta },
    ] });
    const r = sess.responses;
    check('scoped-edit-success', !r[1].isError && fs.readFileSync(path.join(plansDir, 'edit-ok.md'), 'utf8') === '# A\nB2\nC\n' && r[1].content[0].text.includes('matched=1'));
    check('scoped-edit-count-mismatch-rejected', isDenied(r[2], 'actual=2'));
    check('scoped-edit-count-two-accepted', !r[3].isError && fs.readFileSync(path.join(plansDir, 'two.md'), 'utf8') === 'X\nX\n');
    check('scoped-edit-missing-file-rejected', isDenied(r[4], 'write_scoped_file'));
    check('scoped-edit-identical-args-rejected', isDenied(r[5], 'scoped-edit-identical-args'));
    check('scoped-edit-no-meta-rejected', isDenied(r[6], '主代理/未知调用方'));
    check('scoped-edit-expected-count-zero-rejected', isDenied(r[7], 'scoped-edit-expected-count-domain'));
    check('scoped-edit-expected-count-domain-rejected',
      isDenied(r[8], 'scoped-edit-expected-count-domain') &&
      isDenied(r[9], 'scoped-edit-expected-count-domain') &&
      isDenied(r[10], 'scoped-edit-expected-count-domain') &&
      isDenied(r[11], 'scoped-edit-expected-count-domain'));
    check('scoped-edit-result-size-cap-rejected', isDenied(r[12], 'scoped-edit-result-size-cap'));
    check('scoped-edit-path-escape-rejected',
      r[13] && r[13].isError &&
      r[14] && r[14].isError &&
      r[15] && r[15].isError &&
      r[16] && r[16].isError);
    // 收尾：输入参数超限（oldString/newString 任一）须以独立闸名拒绝（与结果体超限闸名拆分）
    check('scoped-edit-input-size-cap-rejected', isDenied(r[17], 'scoped-edit-input-size-cap'));
    // 护栏面：edit 成功后 .kilo/plans/ 下不得残留 .tmp-edit- 前缀临时文件（失败路径清理护栏）
    check('scoped-edit-no-tmp-residue', !fs.readdirSync(plansDir).some((f) => f.startsWith('.tmp-edit-')), fs.readdirSync(plansDir).filter((f) => f.startsWith('.tmp-edit-')).join(','));
    // 跨进程编辑互斥护栏面：成功编辑后不得残留 .tmp-lock- 前缀锁文件（releaseLock 释放护栏）
    check('scoped-edit-no-lock-residue', !fs.readdirSync(plansDir).some((f) => f.startsWith('.tmp-lock-')), fs.readdirSync(plansDir).filter((f) => f.startsWith('.tmp-lock-')).join(','));
    // 锁拒绝面：预置同目录锁文件 → 编辑须以 scoped-edit-lock-timeout fail-closed 拒绝（证明互斥真实生效）
    fs.writeFileSync(path.join(plansDir, 'lock.md'), 'L1\n', 'utf8');
    const lockHold = path.join(plansDir, '.tmp-lock-lock.md.lock');
    fs.writeFileSync(lockHold, 'held', 'utf8');
    const sessLocked = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'lock.md', oldString: 'L1', newString: 'L2', expectedCount: 1 }, meta },
    ] });
    check('scoped-edit-lock-held-rejected', isDenied(sessLocked.responses[1], 'scoped-edit-lock-timeout'), String(sessLocked.responses[1]?.content?.[0]?.text || '').slice(0, 80));
    sessLocked.cleanup();
    fs.unlinkSync(lockHold);
    // 陈旧锁自愈回收（死 PID）：spawnSync 取真实已退出 PID → 预置锁 + mtime 回拨 → 编辑须成功回收。
    const dead = spawnSync(process.execPath, ['-e', '']);
    const deadPid = dead.pid;
    fs.writeFileSync(path.join(plansDir, 'deadpid.md'), 'D1\n', 'utf8');
    const deadLock = path.join(plansDir, '.tmp-lock-deadpid.md.lock');
    fs.writeFileSync(deadLock, JSON.stringify({ pid: deadPid, time: Date.now() - 11000 }), 'utf8');
    const oldTime = new Date(Date.now() - 11000);
    fs.utimesSync(deadLock, oldTime, oldTime);
    const sessDead = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'deadpid.md', oldString: 'D1', newString: 'D2', expectedCount: 1 }, meta },
    ] });
    check('scoped-lock-stale-deadpid-evicted', !isDenied(sessDead.responses[1], 'scoped-edit-lock-timeout') && !fs.readdirSync(plansDir).some((f) => f.startsWith('.tmp-lock-')));
    sessDead.cleanup();
    // 活锁保护（不该触发域）：预置活 PID 锁 + mtime 回拨 → 编辑须超时拒绝（绝不误删活锁）。
    fs.writeFileSync(path.join(plansDir, 'livepid.md'), 'P1\n', 'utf8');
    const liveLock = path.join(plansDir, '.tmp-lock-livepid.md.lock');
    fs.writeFileSync(liveLock, JSON.stringify({ pid: process.pid, time: Date.now() - 11000 }), 'utf8');
    fs.utimesSync(liveLock, oldTime, oldTime);
    const sessLive = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'edit_scoped_file', args: { filename: 'livepid.md', oldString: 'P1', newString: 'P2', expectedCount: 1 }, meta },
    ] });
    check('scoped-lock-live-pid-not-evicted', isDenied(sessLive.responses[1], 'scoped-edit-lock-timeout'));
    sessLive.cleanup();
    fs.unlinkSync(liveLock);
    // write 侧陈旧回收：预置死 PID 锁 + mtime 回拨 → write 须成功回收并落盘。
    fs.writeFileSync(path.join(plansDir, 'wstale.md'), 'W1\n', 'utf8');
    const wstaleLock = path.join(plansDir, '.tmp-lock-wstale.md.lock');
    fs.writeFileSync(wstaleLock, JSON.stringify({ pid: deadPid, time: Date.now() - 11000 }), 'utf8');
    fs.utimesSync(wstaleLock, oldTime, oldTime);
    const sessWstale = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'wstale.md', content: '# wstale' }, meta },
    ] });
    check('scoped-write-stale-evicted', !isDenied(sessWstale.responses[1], 'scoped-write-lock-timeout') && fs.existsSync(path.join(plansDir, 'wstale.md')));
    sessWstale.cleanup();
    const editAuditFile = path.join(sess.home, '.config', 'kilo', 'governor-audit.jsonl');
    const editRecs = fs.existsSync(editAuditFile) ? fs.readFileSync(editAuditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    check('scoped-edit-audit-recorded', editRecs.some((rec) => rec.event === 'scoped_write' && rec.gateType === 'scoped-edit' && rec.allowed === true));
    sess.cleanup(); cleanDir(tmp);
  }

  // —— edit_scoped_file 符号链接逃逸拒（junction 中段链接 + 目标自身链接）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-editlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-editout-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(plansDir, 'link'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'edit_scoped_file', args: { filename: 'link/x.md', oldString: 'A', newString: 'B' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('scoped-edit-symlink-escape-deny', sess.responses[1] && sess.responses[1].isError);
      sess.cleanup();
    } else {
      console.log('SKIP scoped-edit-symlink-escape-deny (junction unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-editfilelink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-editfout-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const targetFile = path.join(plansDir, 'target.md');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'original', 'utf8');
    let linked = false;
    try { fs.symlinkSync(outsideFile, targetFile, 'file'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'edit_scoped_file', args: { filename: 'target.md', oldString: 'original', newString: 'hacked' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('scoped-edit-file-symlink-deny', sess.responses[1] && sess.responses[1].isError);
      check('scoped-edit-file-symlink-unmodified', fs.readFileSync(outsideFile, 'utf8') === 'original');
      sess.cleanup();
    } else {
      console.log('SKIP scoped-edit-file-symlink-deny (file symlink unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— write_scoped_file 符号链接逃逸拒（realpath 二次判定）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-link-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-out-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(plansDir, 'link'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'link/x.md', content: 'x' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('write-scoped-symlink-escape-deny', sess.responses[1] && sess.responses[1].isError);
      sess.cleanup();
    } else {
      console.log('SKIP write-scoped-symlink-escape-deny (junction unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— write_scoped_file 目标文件自身为符号链接时阻断 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-filelink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-fileout-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const targetFile = path.join(plansDir, 'target.md');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'original', 'utf8');
    let linked = false;
    try { fs.symlinkSync(outsideFile, targetFile, 'file'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'target.md', content: 'hacked' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('write-scoped-file-symlink-deny', sess.responses[1] && sess.responses[1].isError);
      check('write-scoped-file-symlink-unmodified', fs.readFileSync(outsideFile, 'utf8') === 'original');
      sess.cleanup();
    } else {
      console.log('SKIP write-scoped-file-symlink-deny (file symlink unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— write_scoped_file 链接盲区①：.kilo 整体区外 junction 且区外 plans 未建（realRoot=null 整体跳过形态）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-kilojct-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-kiloout-'));
    let linked = false;
    try { fs.symlinkSync(outside, path.join(tmp, '.kilo'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'a.md', content: 'x' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('write-scoped-kilo-junction-deny', sess.responses[1] && sess.responses[1].isError);
      check('write-scoped-kilo-junction-no-outside', !fs.existsSync(path.join(outside, 'plans')));
      sess.cleanup();
    } else {
      console.log('SKIP write-scoped-kilo-junction-deny (junction unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— write_scoped_file 链接盲区②：.kilo 整体区外 junction 且区外 plans 预建（判等放行形态）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-kilojct2-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-kiloout2-'));
    fs.mkdirSync(path.join(outside, 'plans'), { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(tmp, '.kilo'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'b.md', content: 'x' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('write-scoped-kilo-junction-exists-deny', sess.responses[1] && sess.responses[1].isError);
      check('write-scoped-kilo-junction-exists-no-outside', !fs.existsSync(path.join(outside, 'plans', 'b.md')));
      sess.cleanup();
    } else {
      console.log('SKIP write-scoped-kilo-junction-exists-deny (junction unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— write_scoped_file 链接盲区③：中段 link 指区外且末级子目录未创建（mkdir recursive 区外落盘形态）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-midlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scoped-midout-'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    let linked = false;
    try { fs.symlinkSync(outside, path.join(plansDir, 'link'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      const sess = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: 'link/sub/x.md', content: 'x' }, meta: { runtime_scope: 'subagent' } },
      ] });
      check('write-scoped-missing-sub-under-link-deny', sess.responses[1] && sess.responses[1].isError);
      check('write-scoped-missing-sub-no-outside', !fs.existsSync(path.join(outside, 'sub')));
      sess.cleanup();
    } else {
      console.log('SKIP write-scoped-missing-sub-under-link-deny (junction unavailable)');
    }
    cleanDir(tmp); cleanDir(outside);
  }

  // —— Windows 终端分流器回归 ——
  if (process.platform === 'win32') {
    // 修复前：where 反查首行被 PATH 前段植入目录劫持即可供给受控命令族执行面。
    // 修复后（信任闸）：显式钉路径优先级保持——MCP_GIT_BASH 在场即以其为调度 Shell；
    //   PATH 前段注入伪 git.exe/bash.exe 时伪路径绝不被派生（回落链见 vm 闸面单测组）。
    {
      const hostBash = (() => {
        try {
          const w = String(execSync('where.exe bash', { encoding: 'utf8' }) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
          return w && fs.existsSync(w) ? w : null;
        } catch { return null; }
      })();
      if (hostBash) {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dispatch-s4-'));
        const { responses, cleanup } = await runSession({
          role: 'main',
          workdir: tmp,
          envExtra: { MCP_GIT_BASH: hostBash },
          actions: [{ id: 1, exec: 'git status' }]
        });
        const rep = responses[1]?.content?.[0]?.text || '';
        const match = rep.match(/调度 Shell:\s*([^\r\n]+)/);
        const dispatched = match ? match[1].trim() : '';
        check('dispatch-find-gitbash-pinned', dispatched === hostBash, 'dispatched=[' + dispatched + '] expected=[' + hostBash + ']');
        cleanup(); cleanDir(tmp);
      } else {
        console.log('SKIP dispatch-find-gitbash-pinned (no host bash.exe discoverable)');
      }
    }
    // PATH 注入回归：evil 目录置于 PATH 最前（伪 git.exe + 伪 bash.exe），默认发现链
    //   绝不落进 evil 树（钉路径缺位时要么信任根命中、要么显式 COMSPEC 降级，绝不用 evil）。
    {
      const evilDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-evil-path-'));
      fs.writeFileSync(path.join(evilDir, 'git.exe'), 'MZ-fake\n', 'utf8');
      fs.writeFileSync(path.join(evilDir, 'bash.exe'), 'MZ-fake\n', 'utf8');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dispatch-evil-'));
      const { responses, cleanup } = await runSession({
        role: 'main',
        workdir: tmp,
        envExtra: { PATH: evilDir + path.delimiter + (process.env.PATH || '') },
        actions: [{ id: 1, exec: 'git status' }]
      });
      const rep = responses[1]?.content?.[0]?.text || '';
      const match = rep.match(/调度 Shell:\s*([^\r\n]+)/);
      const dispatched = match ? match[1].trim() : '';
      // 断言必须要求回报行在场：修复前服务端直接 spawn evil bash（伪 PE → 'spawn UNKNOWN'
      // 错误响应、无回报行），若只判「非 evil」会因 dispatched 空串而空洞通过。
      check('dispatch-evil-path-never-dispatched',
        !!match && dispatched.toLowerCase() !== path.join(evilDir, 'bash.exe').toLowerCase() && !dispatched.toLowerCase().includes(evilDir.toLowerCase()),
        'dispatched=[' + dispatched + '] hasReportLine=' + !!match);
      cleanup(); cleanDir(tmp); cleanDir(evilDir);
    }
    // —— 信任闸 vm 切片单测组：where 输出可注入直驱 findGitBash/findPwsh ——
    {
      const vm = await import('node:vm');
      const src = fs.readFileSync(SERVER, 'utf8');
      const sliceStart = src.indexOf('function firstWhereLine');
      const sliceEnd = src.indexOf('const GIT_BASH_PATH');
      check('shell-trust-gate-slice-extractable', sliceStart > 0 && sliceEnd > sliceStart, 'anchors missing (start=' + sliceStart + ' end=' + sliceEnd + ')');
      if (sliceStart > 0 && sliceEnd > sliceStart) {
        const sliceSrc = "const SYSTEM_WHERE = 'where-stub';\n" + src.slice(sliceStart, sliceEnd) + '\n;({ findGitBash, findPwsh });';
        const evalSlice = ({ whereMap = {}, exists = () => false, env = {} } = {}) => {
          const ctx = {
            path,
            fs: { existsSync: (p) => !!p && exists(String(p)), realpathSync: (p) => String(p) },
            spawnSync: (exe, args) => ({ status: 0, stdout: whereMap[String((args && args[0]) || '')] || '' }),
            process: { platform: 'win32', env: { WINDIR: 'C:\\Windows', SystemRoot: 'C:\\Windows', ...env } },
          };
          return vm.runInNewContext(sliceSrc, ctx);
        };
        // 场景 1：标准候选命中行为零变化（分支 b，不触 where）
        const stdPath = 'C:\\Program Files\\Git\\bin\\bash.exe';
        const r1 = evalSlice({ exists: (p) => p === stdPath });
        check('trust-gate-std-candidate-unchanged', r1.findGitBash() === stdPath, String(r1.findGitBash()));
        // 场景 2：显式钉路径优先级保持（不触 where）
        const pinned = 'D:\\pinst\\bin\\bash.exe';
        const r2 = evalSlice({ exists: (p) => p === pinned, env: { MCP_GIT_BASH: pinned } });
        check('trust-gate-pinned-priority', r2.findGitBash() === pinned, String(r2.findGitBash()));
        // 场景 3：evil git.exe（受信任根外）不派生兄弟 bash；where bash 同树也拒 → null
        const evilGit = 'C:\\evil\\cmd\\git.exe';
        const evilBash = 'C:\\evil\\bin\\bash.exe';
        const r3 = evalSlice({
          whereMap: { 'git.exe': evilGit, 'bash.exe': evilBash },
          exists: (p) => p === evilBash || p === evilGit,
        });
        check('trust-gate-evil-where-rejected', r3.findGitBash() === null, String(r3.findGitBash()));
        // 场景 4：受信任根内的 where 派生照常接受（标准根 Program Files\Git，git.exe 在 cmd\）
        const tGit = 'C:\\Program Files\\Git\\cmd\\git.exe';
        const tBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
        const r4 = evalSlice({ whereMap: { 'git.exe': tGit }, exists: (p) => p === tBash || p === tGit });
        check('trust-gate-trusted-derived-accepted', r4.findGitBash() === tBash, String(r4.findGitBash()));
        // 场景 4b：钉路径缺位（分支 a 未命中）时，其安装树不因 MCP_GIT_BASH 字面量获得信任——
        //   where 的受信任根外派生仍被拒（信任集合不因未落盘的钉路径扩张）。
        const pGit = 'D:\\PortableGit\\cmd\\git.exe';
        const pBash = 'D:\\PortableGit\\bin\\bash.exe';
        const r4b = evalSlice({
          whereMap: { 'git.exe': pGit, 'bash.exe': pBash },
          exists: (p) => p === pBash || p === pGit,
          env: { MCP_GIT_BASH: 'D:\\PortableGit\\gone\\bin\\bash.exe' },
        });
        check('trust-gate-missing-pin-not-trusted', r4b.findGitBash() === null, String(r4b.findGitBash()));
        // 场景 5：findPwsh——受信任根命中照常返回；受信任根外→ powershell.exe 回退
        //   （env 须带 PROGRAMFILES：信任根由标准安装前缀推导，缺位则无绝对根可推）。
        const goodPwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
        const r5 = evalSlice({ whereMap: { 'pwsh.exe': goodPwsh }, exists: (p) => p === goodPwsh, env: { PROGRAMFILES: 'C:\\Program Files' } });
        check('trust-gate-pwsh-trusted-accepted', r5.findPwsh() === goodPwsh, String(r5.findPwsh()));
        const evilPwsh = 'C:\\evil\\pwsh.exe';
        const r6 = evalSlice({ whereMap: { 'pwsh.exe': evilPwsh }, exists: (p) => p === evilPwsh });
        check('trust-gate-pwsh-untrusted-fallback', r6.findPwsh() === 'powershell.exe', String(r6.findPwsh()));
      }
    }
  } else {
    // 非 win32 平台跳过：以 SKIP 标记输出，不得计入 OK（否则跳过被伪装为通过）
    console.log('SKIP dispatch-win32-gate-blocks (non-win32 skipped)');
  }

  // —— PWSH cmdlet 路由回归（前缀表与 ALLOW 子集一致 + 实际分流走 pwsh）——
  {
    const src = fs.readFileSync(SERVER, 'utf8');
    const blk = (src.match(/const PWSH_CMDLET_PREFIXES = \[([\s\S]*?)\];/) || [])[1] || '';
    const prefixes = [...blk.matchAll(/'([a-z][a-z-]*)'/g)].map((m) => m[1]);
    check('pwsh-prefixes-count-26', prefixes.length === 26, 'got=' + prefixes.length);
    if (process.platform === 'win32') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pwsh-route-'));
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, exec: 'get-culture' },
      ] });
      const rep = responses[1]?.content?.[0]?.text || '';
      const sm = rep.match(/调度 Shell:\s*([^\r\n]+)/);
      const shell = sm ? sm[1].trim().toLowerCase() : '';
      check('pwsh-route-cmdlet-via-pwsh', shell.includes('pwsh') || shell.includes('powershell'), shell || rep.slice(0, 80));
      cleanup(); cleanDir(tmp);
    } else {
      console.log('SKIP pwsh-route-cmdlet-via-pwsh (non-win32 skipped)');
    }
  }

  // —— 沙箱调用方身份闸（默认关闭，MCP_SANDBOX_REQUIRE_CALLER=1 才生效）——
  {
    // 用例 1：开启闸、不传 caller → 被调用方闸拦截
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-caller-'));
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_SANDBOX_REQUIRE_CALLER: '1' }, actions: [
        { id: 1, tool: 'exec_sandboxed_command', args: { command: 'cat C:/x' } },
      ] });
      check('sandbox-caller-gate-unstated-deny', isDenied(responses[1], '调用方未授权'));
      cleanup(); cleanDir(tmp);
    }
    // 用例 2：开启闸、传 caller='primary' → 过调用方闸，被销毁护栏拦截
    //   命令选用 subst T: /D：命中 sandboxDestroyHit 即返回，早于 ensureVirtualDrive 挂载点，零挂载副作用。
    //   断言以「回执含沙盒销毁护栏署名」为正向前提：护栏正则若回归，回执将改由路径护栏署名，断言转红（归因不可漂移）。
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-caller-allow-'));
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_SANDBOX_REQUIRE_CALLER: '1' }, actions: [
        { id: 1, tool: 'exec_sandboxed_command', args: { command: 'subst T: /D', caller: 'primary' } },
      ] });
      check('sandbox-caller-gate-primary-allow', isDenied(responses[1], '沙盒销毁护栏拦截'), String(responses[1]?.content?.[0]?.text || '').slice(0, 120));
      cleanup(); cleanDir(tmp);
    }
    // 用例 3：不设 env、不传 caller → 不被调用方闸拦截（默认零回归）
    //   同理用 subst T: /D 避免 ensureVirtualDrive 挂载副作用
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-caller-off-'));
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
        { id: 1, tool: 'exec_sandboxed_command', args: { command: 'subst T: /D' } },
      ] });
      check('sandbox-caller-gate-default-off', isDenied(responses[1], '沙盒销毁护栏拦截'), String(responses[1]?.content?.[0]?.text || '').slice(0, 120));
      cleanup(); cleanDir(tmp);
    }
    // 用例 4：复制通道同样受调用方闸约束——闸位先于任何 IO 与参数解析，
    //   故拒答路径零 T 盘副作用（不挂载、不复制）；源文件无需真实存在。
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-caller-copy-'));
      const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_SANDBOX_REQUIRE_CALLER: '1' }, actions: [
        { id: 1, tool: 'copy_into_sandbox', args: { paths: ['seed.txt'], dest: 'probe-caller' } },
      ] });
      check('sandbox-caller-gate-copy-unstated-deny', isDenied(responses[1], '调用方未授权'), String(responses[1]?.content?.[0]?.text || '').slice(0, 120));
      cleanup(); cleanDir(tmp);
    }
  }

  // —— 防回退钉：T: 沙箱内读 stdin 命令同样不得挂满超时（sandboxExec 与受控通道同源修复）——
  //   修复前裸 `cat`（无操作数）经 exec() 读未关闭的 stdin 管道，烧满 timeoutSeconds（15s）；
  //   修复后 stdin 立即 EOF，命令即刻退出。回执署名与受控通道同款（超时=普通 result 含
  //   `退出代码: null` 而非 isError），故断言同型：耗时 ≪ 阈值 + 无超时署名 + 非闸门误拒。
  //   注：本用例是回归套件中首个真实执行沙箱命令的站点。修复前它按默认 PATH 运行，触发
  //   ensureVirtualDrive 的幂等 T: 盘挂载且从不移除——测试会话可能留下悬空 T: 映射。
  //   修复后传入剔除 subst 的 PATH（仅 Git usr\bin，含 cat 但无 System32），服务端
  //   execSync('subst …') 全部入 catch → ensureVirtualDrive 走降级物理目录直跑，不挂载 T:；
  //   stdin EOF 断言原样保留，另加运行前后 subst 输出一致（无新增 T: 项）断言。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdin-eof-sbx-'));
    // PATH 候选：Git Bash 所在 usr\bin（cat 可用、subst 不在其中）；找不到则退空目录（subst 必缺）。
    let bashCand = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')]
      .find((p) => p && fs.existsSync(p));
    if (!bashCand && process.platform === 'win32') {
      try {
        const w = String(execSync('where.exe bash', { encoding: 'utf8' }) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
        if (w && fs.existsSync(w)) bashCand = w;
      } catch { /* 无 bash：退空 PATH（subst 必缺，降级路径照测） */ }
    }
    const noSubstPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-nosubst-'));
    const sandboxPath = bashCand ? path.join(path.dirname(path.dirname(bashCand)), 'usr', 'bin') : noSubstPath;
    const substOf = () => { try { return (execSync('subst', { encoding: 'utf8' }) || '').trim(); } catch { return ''; } };
    const substBefore = substOf();
    const sess = await openSession({ role: 'main', workdir: tmp, timeoutMs: 30000, envExtra: { PATH: sandboxPath } });
    try {
      const t0 = Date.now();
      const { res } = await sess.tool('exec_sandboxed_command', { command: 'cat', timeoutSeconds: 15 });
      const elapsed = Date.now() - t0;
      const text = String(res?.content?.[0]?.text || '');
      check('stdin-eof-sandbox-fast-return', !res?.isError && elapsed < 5000 && !text.includes('退出代码: null'), 'elapsed=' + elapsed + 'ms tail=' + text.slice(-120));
      const substAfter = substOf();
      check('sandbox-no-dangling-T-mapping', substAfter === substBefore, 'before=[' + substBefore.replace(/\r?\n/g, ' | ') + '] after=[' + substAfter.replace(/\r?\n/g, ' | ') + ']');
    } finally { await sess.close(); cleanDir(tmp); cleanDir(noSubstPath); }
  }

  // —— git 隐式派生防御的视图一致性闸（白名单走 base 视图，加固走原始视图）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-harden-diverge-'));
    const { responses, cleanup } = await runSession({ role: 'main', workdir: tmp, actions: [
      { id: 1, tool: 'exec_guarded_command', args: { command: "'git' diff --stat" } },
      { id: 2, tool: 'exec_guarded_command', args: { command: 'git "diff" --stat' } },
      { id: 3, tool: 'exec_guarded_command', args: { command: 'git diff --stat' } },
      { id: 4, tool: 'exec_guarded_command', args: { command: 'git diff --stat | git "log" -1 --oneline' } },
      { id: 5, tool: 'exec_guarded_command', args: { command: 'git diff --stat | \'git\' log -1 --oneline' } },
      { id: 6, tool: 'exec_guarded_command', args: { command: 'git diff --stat | head -5' } },
      { id: 7, tool: 'exec_guarded_command', args: { command: 'git log --grep="a|b" --oneline' } },
    ] });
    check('githarden-view-diverge-quoted-git-deny', isDenied(responses[1], '引号包裹'), String(responses[1]?.content?.[0]?.text || '').slice(0, 120));
    check('githarden-view-diverge-quoted-subcmd-deny', isDenied(responses[2], '引号包裹'), String(responses[2]?.content?.[0]?.text || '').slice(0, 120));
    // 正例：不带引号的同义命令必须仍被放行且完成加固，否则上面两条属误伤、本闸失去区分力。
    check('githarden-view-baseline-plain-allow-kept', !responses[3]?.isError && String(responses[3]?.content?.[0]?.text || '').includes('--no-ext-diff'), String(responses[3]?.content?.[0]?.text || '').slice(0, 120));
    // 混合管道：另一段被成功加固不构成"本段可裸奔"的理由——引号段同样必须被拒。
    check('githarden-view-diverge-mixed-pipe-subcmd-deny', isDenied(responses[4], '引号包裹'), String(responses[4]?.content?.[0]?.text || '').slice(0, 120));
    check('githarden-view-diverge-mixed-pipe-quoted-git-deny', isDenied(responses[5], '引号包裹'), String(responses[5]?.content?.[0]?.text || '').slice(0, 120));
    // 误伤正例（两条）：合法只读管道必须放行，且加固必须照旧落在被加固段上。
    check('githarden-view-mixed-pipe-allow-kept', !responses[6]?.isError && String(responses[6]?.content?.[0]?.text || '').includes('--no-ext-diff'), String(responses[6]?.content?.[0]?.text || '').slice(0, 120));
    check('githarden-view-quoted-arg-pipe-allow-kept', !responses[7]?.isError, String(responses[7]?.content?.[0]?.text || '').slice(0, 120));
    cleanup(); cleanDir(tmp);
  }

  // —— WebUI 前端样式不变量（浅色主题可读性防复发）——
  //   SPA 源码已自 webui.js 的内联单行常量外置为 webui-client.html（真实多行、可直接读），
  //   故本块直接扫描该文件。背景：浅色主题刻意保留深色代码/终端容器；若容器不自带前景，
  //   其文字会继承 --text-main 而与深色底同色（实测 1.00:1）。此类缺陷肉眼不可见，必须机器盯着。
  {
    const client = fs.readFileSync(path.resolve(here, '..', 'webui-client.html'), 'utf8');
    const serverSrc = fs.readFileSync(path.resolve(here, '..', 'webui.js'), 'utf8');
    const genMatch = serverSrc.match(/for \(let i = 0; i < (\d+); i \+= 1\) code \+= CODE_ALPHABET/);
    const inputLine = client.split('\n').find((line) => line.includes('state.challengeModal.code') && line.includes('maxlength=')) || '';
    const cap = inputLine.match(/maxlength="(\d+)"/);
    const hint = inputLine.match(/placeholder="输入 (\d+) 位动态验证码"/);
    check('webui-challenge-code-length-consistent',
      !!genMatch && !!cap && !!hint && Number(genMatch[1]) >= 8 && cap[1] === genMatch[1] && hint[1] === genMatch[1],
      'server=' + genMatch?.[1] + ' maxlength=' + cap?.[1] + ' hint=' + hint?.[1]);
    const BQ = String.fromCharCode(34);               // 真实双引号（外置后不再是 \" 转义形态）
    const NL = String.fromCharCode(10);               // 真实换行（不再是 \n 两字符转义）

    // 不变量 1：凡使用「深色专用底色」的容器，其 class 属性内必须自带前景色声明。
    const darkTokens = ['bg-[var(--bg-code-block)]', 'bg-[var(--bg-terminal)]', 'bg-[var(--bg-file-viewer)]'];
    const noForeground = [];
    let darkTotal = 0;
    for (const tok of darkTokens) {
      let i = -1;
      while ((i = client.indexOf(tok, i + 1)) >= 0) {
        darkTotal++;
        const a = client.lastIndexOf('class=' + BQ, i);
        const b = client.indexOf(BQ, i);
        const cls = (a >= 0 && b > i) ? client.slice(a, b) : '';
        if (cls.indexOf('text-[var(') < 0) noForeground.push(tok + '@' + i);
      }
    }
    check('webui-dark-surface-declares-foreground', darkTotal > 0 && noForeground.length === 0,
      'dark=' + darkTotal + ' offending=' + (noForeground.join(' | ') || 'none'));

    // 不变量 2：主题块齐备且变量集一致（防止新增主题只写一半、或某主题漏改）。
    const themeIds = [];
    const parts = client.split('data-theme=' + BQ).slice(1);
    for (const seg of parts) {
      const m = seg.match(/^([a-z][a-z0-9-]*)/);
      if (!m) continue;
      const id = m[1];
      if (client.indexOf('data-theme=' + BQ + id + BQ + ']') < 0) continue;   // 只要 CSS 选择器形态，排除 <html data-theme=…>
      if (themeIds.indexOf(id) < 0) themeIds.push(id);
    }
    const sets = {};
    const absent = [];
    for (const t of themeIds) {
      const st = client.indexOf('data-theme=' + BQ + t + BQ + ']');
      const blk = st >= 0 ? client.slice(st, st + 2600) : '';
      const e = blk.indexOf(NL + '  }');
      const body = e > 0 ? blk.slice(0, e) : blk;
      const names = [];
      const re = /(--[a-z0-9-]+)[ ]*:/g;
      let m2;
      while ((m2 = re.exec(body))) names.push(m2[1]);
      sets[t] = names;
      if (names.length === 0) absent.push(t);
    }
    const base = sets[themeIds[0]] || [];
    const drift = [];
    for (const t of themeIds) {
      const cur = sets[t] || [];
      const miss = base.filter((v) => cur.indexOf(v) < 0);
      const extra = cur.filter((v) => base.indexOf(v) < 0);
      if (miss.length || extra.length) drift.push(t + '{miss:' + miss.join(',') + ';extra:' + extra.join(',') + '}');
    }
    check('webui-theme-blocks-complete', themeIds.length === 5 && absent.length === 0 && base.length >= 40 && drift.length === 0,
      'themes=' + themeIds.join(',') + ' absent=' + (absent.join(',') || 'none') + ' base-n=' + base.length + ' drift=' + (drift.join(' ') || 'none'));

    // 不变量 3：凡被引用的 var(--x) 必须有定义（:root 或任一主题块），杜绝拼错变量名导致静默失色。
    const defined = {};
    for (const t of themeIds) for (const v of (sets[t] || [])) defined[v] = 1;
    const rootIdx = client.indexOf(':root {');
    if (rootIdx >= 0) {
      const reRoot = /(--[a-z0-9-]+)[ ]*:/g;
      let m3;
      const rootBody = client.slice(rootIdx, rootIdx + 400);
      while ((m3 = reRoot.exec(rootBody))) defined[m3[1]] = 1;
    }
    const undefinedVars = [];
    const reRef = /var[(]([a-z0-9-]+)[)]/g;
    let m4;
    while ((m4 = reRef.exec(client))) if (!defined[m4[1]] && undefinedVars.indexOf(m4[1]) < 0) undefinedVars.push(m4[1]);
    check('webui-vars-all-defined', undefinedVars.length === 0, 'undefined=' + (undefinedVars.join(',') || 'none'));

    // 不变量 4：preflight 必须显式把表单元素背景透明化（防 UA ButtonFace 不随主题切换；
    //   无基础 bg-* 的按钮依赖此行兜底。断言字面 = webui-client.html preflight 的 button 行，
    //   被裁即红——堵上"重置项被最小化裁剪"的盲区，即背景漏底缺陷族的防复发锁）。
    const preflight = client.match(/button,[^}]*\{[^}]*\}/);
    check('webui-button-transparent-reset', !!preflight && preflight[0].includes('background-color: transparent'),
      preflight ? preflight[0].slice(0, 80) : 'preflight button rule not found');

    // 主题色点的形态（渐变 / 实色 / 边框）与配色方案不设断言：SPA 已外置为 webui-client.html，
    //   视觉方案的调整不应导致套件转红；形态与互异性由维护者在浏览器目视确认。
  }

  // —— WebUI 真实启动冒烟（MCP_* 剥离规避拒启守卫；隔离 HOME 防宿主 token 污染）——
  {
    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-webui-home-'));
    const port = await freeLoopbackPort();
    const env = {};
    for (const k of Object.keys(process.env)) if (!k.startsWith('MCP_')) env[k] = process.env[k];
    env.USERPROFILE = isoHome; env.HOME = isoHome; env.MCP_WEBUI_PORT = String(port);
    const webui = spawn(process.execPath, [path.resolve(here, '..', 'webui.js')], { cwd: path.resolve(here, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let ok = false;
    for (let i = 0; i < 200; i++) {
      try { const r = await fetch('http://127.0.0.1:' + port + '/api/status'); ok = r.status === 200; if (ok) break; } catch { /* 未就绪，重试 */ }
      await new Promise((res) => setTimeout(res, 50));
    }
    let servedHtml = null;
    if (ok) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/');
        servedHtml = r.status === 200 ? await r.text() : null;
      } catch { servedHtml = null; }
    }
    let malformedStatus = null;
    if (ok) {
      try {
        const net = await import('node:net');
        malformedStatus = await new Promise((resolve) => {
          const sock = net.connect(port, '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
          let buf = '';
          sock.on('data', (d) => { buf += d.toString(); });
          sock.on('end', () => { const m = /^HTTP\/1\.1\s+(\d{3})/.exec(buf); resolve(m ? Number(m[1]) : null); });
          sock.on('error', () => resolve(null));
          setTimeout(() => { sock.destroy(); resolve(null); }, 3000);
        });
      } catch { malformedStatus = null; }
    }
    webui.kill();
    check('webui-smoke-status-200', ok);
    check('webui-malformed-url-400', malformedStatus === 400, 'status=' + malformedStatus);
    // 外置重构的核心保证：服务端实际吐出的 SPA 必须与磁盘上的 webui-client.html 逐字符一致。
    //   行尾差异按 CRLF→LF 归一后比较，避免 Git 换行策略造成假红（故用字符码构造，不落字面转义）。
    let onDiskHtml;
    try { onDiskHtml = fs.readFileSync(path.resolve(here, '..', 'webui-client.html'), 'utf8'); } catch { onDiskHtml = null; }
    const normEol = (s) => (s === null ? null : s.split(String.fromCharCode(13, 10)).join(String.fromCharCode(10)));
    check('webui-served-html-matches-file',
      servedHtml !== null && onDiskHtml !== null && normEol(servedHtml) === normEol(onDiskHtml),
      'served=' + (servedHtml === null ? 'null' : servedHtml.length) + ' onDisk=' + (onDiskHtml === null ? 'null' : onDiskHtml.length));
    cleanDir(isoHome);
  }

  // —— 代码质量不变量：消除 POSIX 壳解析中的不可达死回退 ——
  {
    const serverSrc = fs.readFileSync(SERVER, 'utf8');
    check('resolve-shell-no-dead-fallback', !serverSrc.includes("'/bin/bash' || '/bin/sh'"));
    // 1373：Bash 裁决语法检测（COMSPEC 回落 deny 前置）——纯函数夹具集＋回落分支接线结构锚。
    const dbsMod = createRequire(SERVER)(SERVER);
    const dbs = dbsMod.detectBashOnlySyntax;
    check('bash-syntax-detector-exported', typeof dbs === 'function', 'detectBashOnlySyntax must be exported');
    if (typeof dbs === 'function') {
      check('bash-syntax-detector-hits', ['echo $(whoami)', 'echo `id`', 'echo ${X}', 'git log <<EOF', '[[ -f x ]]', 'cat <(ls)', 'echo ~/x'].every((c) => dbs(c) === true), 'bash-only forms must hit');
      check('bash-syntax-detector-misses', ['git status', 'Get-ChildItem', 'echo a | head -5', 'node -e "1"'].every((c) => dbs(c) === false), 'non-bash-specific forms must not hit');
    }
    check('resolve-shell-fallback-checks-bash-syntax', /if \(detectBashOnlySyntax\(rawCmd\)\)/.test(serverSrc), 'COMSPEC fallback must gate on detectBashOnlySyntax');
  }

  // —— 代码质量不变量：空审计提示判据必须基于审计文件存在性，而非 WebUI 进程自身 env ——
  {
    const clientSrc = fs.readFileSync(path.resolve(here, '..', 'webui-client.html'), 'utf8');
    check('webui-audit-empty-no-self-env-predicate', !clientSrc.includes('state.status.auditEnabled'));
    check('webui-audit-empty-uses-file-exists', clientSrc.includes('html += (state.status && state.status.auditFileExists)'));
  }

  // —— 代码质量不变量：SKILL.md 白名单镜像的 git branch 键族禁止回漂为通配形态 ——
  //   镜像义务由本不变量机器化（resolve-shell-no-dead-fallback 同族先例）：
  //   文档镜像任何一条 git branch * 后缀键，即与「精确键 = 只读登记面」的执法语义冲突。
  {
    const mirrorDocs = [
      ['plan-file-first', path.resolve(here, '..', '..', 'skills', 'plan-file-first', 'SKILL.md')],
      ['pwsh-gnu-bridge', path.resolve(here, '..', '..', 'skills', 'pwsh-gnu-bridge', 'SKILL.md')],
    ];
    const wildcardKeys = ['git branch -a*', 'git branch -r*', 'git branch -v*', 'git branch --all*', 'git branch --list*', 'git branch --show-current*'];
    for (const [label, docPath] of mirrorDocs) {
      let src = '';
      try { src = fs.readFileSync(docPath, 'utf8'); } catch { src = ''; }
      const drifted = wildcardKeys.filter((k) => src.includes(k));
      check('skilldoc-gitbranch-mirror-' + label, drifted.length === 0 && src.includes('git branch -vv'), drifted.length ? 'wildcard: ' + drifted.join(',') : (src.includes('git branch -vv') ? '' : 'missing exact -vv'));
    }
  }

  // —— webui 静态化与 env 卫生不变量 ——
  //   1) 远程脚本：本页脚本全为内联，故口径取"任何 <script> 标签都不得带 src"（含跨行形态；
  //      未来新增本地脚本须显式改断言）；`(?<![\w-])` 防 `data-src` 类误伤；
  //   2) env 全量剥离：源级双条件（过滤循环 + spawn 实际使用其输出），防"循环在场但未用"假绿；
  //   3) 工具类子集 presence-only（只保规则在场，不保 @media 包裹语义）：
  //      单 token JS 串分支 + 实测噪声白名单；选择器只在**已知伪类/伪元素集**处截断（防 `sm:text-lg` 类变体被误截）；
  //   4) 生成区禁空/禁无声明规则（最小护栏，非视觉等价性证明）。
  {
    const htmlSrc = fs.readFileSync(path.resolve(here, '..', 'webui-client.html'), 'utf8');
    const webuiSrc = fs.readFileSync(path.resolve(here, '..', 'webui.js'), 'utf8');
    // 固定同源状态模块 /webui-state.js 是唯一允许的 script src（服务端固定路由下发，不按请求拼接）；
    //   其余任何 src（远程/动态路径）一律拒绝。
    const htmlSrcStripped = htmlSrc.replace(/<script src="\/webui-state\.js"><\/script>/g, '');
    check('webui-no-remote-script', (htmlSrc.match(/<script src="\/webui-state\.js"><\/script>/g) || []).length <= 1
      && !/<script\b(?:(?!>)[\s\S])*(?<![\w-])src\s*=/i.test(htmlSrcStripped));
    check('webui-env-mcp-stripped',
      /if\s*\(\s*!\/\^MCP_\/\.test\(\s*k\s*\)\s*\)\s*_childEnv\[k\]\s*=\s*process\.env\[k\]/.test(webuiSrc) &&
      /env:\s*Object\.assign\(\s*_childEnv\s*,\s*\{\s*MCP_ROLE:\s*'main'\s*\}\s*\)/.test(webuiSrc));
    const CLASS_SHAPE = /^[a-z][a-z0-9:._/-]*(?:\[[^\]]+\])?$/i;
    const MARK = /[-:[]/;
    // 噪声白名单（沙箱全量实测；新增项须附证据）：
    //   单 token 引号串分支实测 5 项非类串；class 属性/多 token 分支实测 3 项
    //   （`cls`/`auditTone` 系 `class="' + var + '"` 拼接碎片，`C:/Windows/win.ini` 系命令字面量）。
    //   三路提取共用同一白名单：任一分支漏挂都会让存在性断言恒红（不可达）。
    const TOKEN_PHANTOM = new Set(['Content-Type', 'data-theme', 'drwxr-xr-x', 'governor-policy.json', 'zh-CN', 'cls', 'auditTone', 'C:/Windows/win.ini']);
    const tokens = new Set();
    for (const m of htmlSrc.matchAll(/class="([^"]*)"/g)) {
      for (const raw of m[1].split(/\s+/)) {
        const t = raw.trim();
        if (t && CLASS_SHAPE.test(t) && t !== 'group' && t !== 'peer' && !TOKEN_PHANTOM.has(t)) tokens.add(t);
      }
    }
    for (const m of htmlSrc.matchAll(/'([a-z][a-z0-9:._/-]*(?:\[[^\]]+\])?(?:[ \t]+[a-z][a-z0-9:._/-]*(?:\[[^\]]+\])?)+)'/gi)) {
      for (const raw of m[1].split(/\s+/)) {
        const t = raw.trim();
        if (t && CLASS_SHAPE.test(t) && MARK.test(t) && !TOKEN_PHANTOM.has(t)) tokens.add(t);
      }
    }
    // 单 token 引号串分支（覆盖 'animate-spin' 类三元回退）。
    const Q = String.fromCharCode(39);
    const singleRe = new RegExp(Q + '([a-z][a-z0-9:._/-]*(?:\\[[^\\]]+\\])?)' + Q, 'gi');
    for (const m of htmlSrc.matchAll(singleRe)) {
      const t = m[1];
      if (CLASS_SHAPE.test(t) && MARK.test(t) && !TOKEN_PHANTOM.has(t)) tokens.add(t);
    }
    const styles = [...htmlSrc.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
    // 选择器归一：去转义后仅剥离**已知伪类/伪元素集**（防把 `sm:text-lg` 的变体冒号当伪类截成 `sm`）。
    const PSEUDO_TAIL = /(?:::(?:-webkit-|-moz-|-ms-)?[a-z-]+|:(?:hover|focus|focus-visible|focus-within|active|disabled|visited|checked|first-child|last-child|only-child|empty|before|after|placeholder|selection|target|required|invalid|valid|read-only|not\([^)]*\)|nth-child\([^)]*\)))+\s*$/i;
    const selectors = new Set();
    for (const m of styles.matchAll(/\.((?:[^\s{},>+~]|\\.)+)/g)) {
      selectors.add(m[1].replace(/\\(.)/g, '$1').replace(PSEUDO_TAIL, ''));
    }
    const missing = [...tokens].filter((t) => !selectors.has(t));
    check('webui-utility-subset-presence', missing.length === 0,
      missing.length ? 'missing=' + missing.slice(0, 15).join(' ') + (missing.length > 15 ? ' …+' + (missing.length - 15) : '') : '');
    const genRegion = (styles.match(/\/\* --- 生成区开始 --- \*\/([\s\S]*?)\/\* --- 生成区结束 --- \*\//) || [])[1] || '';
    const badRules = [...genRegion.matchAll(/\{([^{}]*)\}/g)].filter((m) => m[1].replace(/[;\s]/g, '') === '' || !m[1].includes(':'));
    check('webui-utility-rules-nonempty', genRegion.length > 0 && badRules.length === 0, 'bad=' + badRules.length);
  }

  // —— 显示闸清单 ↔ 执法闸数量对账不变量（防再漂）——
  //   STRUCTURE_GATES 数组条目数必须为 15（与 plan-governor.js 实际执法结构闸一一对应）；
  //   webui-client.html 静态文案必须含「15 族」且不得残留「14 族」。
  //   缺此断言时，显示层与执法层计数漂移只能靠人眼发现，故以机械断言钉死。
  {
    const gateSrc = fs.readFileSync(path.resolve(here, '..', 'webui.js'), 'utf8');
    const clientGateSrc = fs.readFileSync(path.resolve(here, '..', 'webui-client.html'), 'utf8');
    const gatesArr = gateSrc.match(/const STRUCTURE_GATES\s*=\s*\[([\s\S]*?)\n\];/);
    const gateCount = gatesArr ? (gatesArr[1].match(/\{\s*id:\s*'gate-/g) || []).length : -1;
    check('webui-structure-gates-count-15', gateCount === 15, 'got=' + gateCount);
    check('webui-client-no-stale-gate-count', !clientGateSrc.includes('14 族'), 'stale14=' + (clientGateSrc.match(/14 族/g) || []).length);
    check('webui-client-says-15-gates', clientGateSrc.includes('15 族'), 'says15=' + (clientGateSrc.match(/15 族/g) || []).length);
  }

  // —— 宿主身份契约（_meta.report_path 绑定 + 活跃 LEASE 持有人拒绝）——
  {
    const { writeTmp, readTmp } = { writeTmp: (dir, rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); }, readTmp: (dir, rel) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } } };
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-id-a-'));
    const rootMatch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-id-match-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-id-b-'));
    const reportRel = 'pr-review/20261127-plan-pr-review.md';
    const otherRel = 'pr-review/20261127-other-pr-review.md';
    writeTmp(rootA, '.kilo/plans/' + reportRel, 'ORIGINAL-A');
    writeTmp(rootMatch, '.kilo/plans/' + reportRel, 'ORIGINAL-A');
    writeTmp(rootB, '.kilo/plans/' + otherRel, 'ORIGINAL-B');
    const metaFor = (rel) => ({ runtime_scope: 'subagent', report_path: '.kilo/plans/' + rel, session_id: 'sid-a' });
    const sMismatch = await runSession({ role: 'subagent', workdir: rootA, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'append_scoped_file', args: { filename: reportRel, content: '\nEVIL', expectSentinel: false }, meta: metaFor(otherRel) },
    ] });
    const sMatch = await runSession({ role: 'subagent', workdir: rootMatch, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'append_scoped_file', args: { filename: reportRel, content: '\nOK', expectSentinel: false }, meta: metaFor(reportRel) },
    ] });
    const mismatchDenied = sMismatch.responses[1]?.isError === true || String(sMismatch.responses[1]?.result?.content?.[0]?.text || '').includes('report-path-binding') || String(sMismatch.responses[1]?.result?.content?.[0]?.text || '').includes('[受控追加拦截]');
    check('subagent-scoped-append-report-path-mismatch-deny', mismatchDenied && readTmp(rootA, '.kilo/plans/' + reportRel) === 'ORIGINAL-A', 'mismatch must deny and preserve target: ' + JSON.stringify(sMismatch.responses[1]));
    check('subagent-scoped-append-report-path-match-allow', sMatch.responses[1]?.isError !== true && readTmp(rootMatch, '.kilo/plans/' + reportRel) === 'ORIGINAL-A\n\nOK', 'canonical match must allow: ' + JSON.stringify(sMatch.responses[1]));

    const rootMain = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-id-main-'));
    const planRel = '20261127-plan.md';
    const sMain = await runSession({ role: 'main', workdir: rootMain, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: planRel, content: '# plan', createOnly: true } },
    ] });
    check('main-writer-no-report-meta-allow-kept', sMain.responses[1]?.isError !== true && readTmp(rootMain, '.kilo/plans/' + planRel) === '# plan', 'main writer must stay allowed without report meta');

    const r2Rel = 'pr-review/20261127-plan-r2-pr-review.md';
    const sR2 = await runSession({ role: 'subagent', workdir: rootA, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: r2Rel, content: '# r2', createOnly: true }, meta: metaFor(r2Rel) },
    ] });
    check('r2-report-meta-allow-kept', sR2.responses[1]?.isError !== true && readTmp(rootA, '.kilo/plans/' + r2Rel) === '# r2', 'r2 report path must be allowed');

    // 目标已占用：异 sid 拒、released 放行、同 sid 放行、无 sid 拒、无租约放行。
    const leaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-id-lease-'));
    const leaseFile = '.kilo/plans/' + reportRel.replace(/\.md$/, '.lease.md');
    const holder = 'LEASE: ' + reportRel.replace(/\.md$/, '') + '|main|' + new Date().toISOString() + '|holder-sid-1';
    const writeLease = (line) => writeTmp(leaseRoot, leaseFile, line + '\n');
    const writeLeaseFor = (rel, line) => writeTmp(leaseRoot, '.kilo/plans/' + rel.replace(/\.md$/, '.lease.md'), line + '\n');
    const writeSessionsByRole = new Map();
    const tryWrite = async (args, meta, role = 'subagent') => {
      let sess = writeSessionsByRole.get(role);
      if (!sess) {
        sess = await openSession({ role, workdir: leaseRoot, envExtra: { MCP_WRITE_MODE: 'all' } });
        writeSessionsByRole.set(role, sess);
      }
      return (await sess.tool('write_scoped_file', args, meta)).res;
    };
    writeTmp(leaseRoot, '.kilo/plans/' + reportRel, 'LEASED-TARGET');
    writeLease(holder);
    const vOther = await tryWrite({ filename: reportRel, content: 'X', leaseSid: 'other-sid' });
    check('lease-occupied-other-sid-write-deny', vOther?.isError === true && readTmp(leaseRoot, '.kilo/plans/' + reportRel) === 'LEASED-TARGET', 'occupied lease other sid must deny');
    const vSame = await tryWrite({ filename: reportRel, content: 'Y', leaseSid: 'holder-sid-1' });
    check('lease-own-sid-write-allow', vSame?.isError !== true && readTmp(leaseRoot, '.kilo/plans/' + reportRel) === 'Y', 'own sid must allow');
    writeLease('RELEASED: <target>|main|' + new Date().toISOString() + '|holder-sid-1');
    const vReleased = await tryWrite({ filename: reportRel, content: 'Z' });
    check('lease-released-sid-write-allow', vReleased?.isError !== true && readTmp(leaseRoot, '.kilo/plans/' + reportRel) === 'Z', 'released lease must allow');
    const oldHolderLine = 'LEASE: ' + reportRel.replace(/\.md$/, '') + '|main|2020-01-01T00:00:00Z|holder-sid-1';
    writeLease(oldHolderLine);
    const vOld = await tryWrite({ filename: reportRel, content: 'W' });
    check('lease-old-timestamp-write-protection-denies', vOld?.isError === true && readTmp(leaseRoot, '.kilo/plans/' + reportRel) === 'Z', 'old timestamp lease must still deny write');
    writeLease(oldHolderLine);
    const vMissing = await tryWrite({ filename: reportRel, content: 'Q' });
    check('lease-missing-sid-occupied-deny', vMissing?.isError === true && readTmp(leaseRoot, '.kilo/plans/' + reportRel) === 'Z', 'occupied lease with no signal must fail closed');
    const noLeaseRel = 'pr-review/20261127-clean-pr-review.md';
    const vNoLease = await tryWrite({ filename: noLeaseRel, content: 'CLEAN' });
    check('lease-write-no-lease-allow-kept', vNoLease?.isError !== true && readTmp(leaseRoot, '.kilo/plans/' + noLeaseRel) === 'CLEAN', 'no lease file must stay allowed');
    // 红夹具：损坏（半写）租约必须 fail-closed，不得当无租约放行。
    const corruptRel = 'pr-review/20261127-corrupt-pr-review.md';
    writeTmp(leaseRoot, '.kilo/plans/' + corruptRel, 'CORRUPT-TARGET');
    writeLeaseFor(corruptRel, 'LEASE: corrupted-first-line-without-delimiters');
    const vCorrupt = await tryWrite({ filename: corruptRel, content: 'SHOULD-NOT-WRITE' });
    check('lease-corrupt-fail-closed', vCorrupt?.isError === true && readTmp(leaseRoot, '.kilo/plans/' + corruptRel) === 'CORRUPT-TARGET', 'corrupt lease must fail closed');
    // —— 红夹具：带角色租约对正文写必须可见（分叉现状：正文映射只认 X.lease.md）；外源 target 映射失配 fail-closed ——
    writeTmp(leaseRoot, '.kilo/plans/x-role.md', 'BODY-X');
    writeTmp(leaseRoot, '.kilo/plans/x-role.plan-reviewer.lease.md', 'LEASE: x-role|plan-reviewer|' + new Date().toISOString() + '|S1\n');
    const vRoleBlock = await tryWrite({ filename: 'x-role.md', content: 'HACKED', leaseSid: 'S2' }, undefined, 'main');
    check('lease-role-lease-blocks-body-write', vRoleBlock?.isError === true && String(vRoleBlock?.content?.[0]?.text || '').includes('lease-holder-binding') && readTmp(leaseRoot, '.kilo/plans/x-role.md') === 'BODY-X', 'role lease must block body write: ' + JSON.stringify(vRoleBlock).slice(0, 160));
    writeTmp(leaseRoot, '.kilo/plans/y-body.md', 'BODY-Y');
    writeTmp(leaseRoot, '.kilo/plans/y-body.lease.md', 'LEASE: other-target|n/a|' + new Date().toISOString() + '|S1\n');
    const vForeign = await tryWrite({ filename: 'y-body.md', content: 'SHOULD-NOT', leaseSid: 'S1' }, undefined, 'main');
    check('lease-foreign-target-mismatch-fail-closed', vForeign?.isError === true && readTmp(leaseRoot, '.kilo/plans/y-body.md') === 'BODY-Y', 'foreign lease target mapping must fail closed: ' + JSON.stringify(vForeign).slice(0, 160));
    // 合法他者带角色租约（文件名可由首行 target+role 解释）不得误判 corrupt 阻塞正文写入。
    const foreignValidRel = 'x-foreign.md';
    const foreignValidLeaseRel = 'x-foreign.review.lease.md';
    writeTmp(leaseRoot, '.kilo/plans/' + foreignValidRel, 'BODY-XF');
    writeTmp(leaseRoot, '.kilo/plans/' + foreignValidLeaseRel, 'LEASE: x-foreign.review|plan-reviewer|' + new Date().toISOString() + '|S1\n');
    const vForeignValid = await tryWrite({ filename: foreignValidRel, content: 'UPDATED', leaseSid: 'S2' }, undefined, 'main');
    check('lease-foreign-valid-candidate-not-corrupt', vForeignValid?.isError !== true && readTmp(leaseRoot, '.kilo/plans/' + foreignValidRel) === 'UPDATED', 'valid foreign lease candidate must be skipped: ' + JSON.stringify(vForeignValid).slice(0, 200));
    for (const sess of writeSessionsByRole.values()) await sess.close();
    writeSessionsByRole.clear();
    for (const d of [rootA, rootMatch, rootB, rootMain, leaseRoot]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不阻断 */ } }
  }

  // —— 租约核心（单一解析源 fail-closed / SID 空白 / 体锁串行 / 深层目标）——
  {
    const writeTmp = (dir, rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); };
    const readTmp = (dir, rel) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } };
    const parseLease = (r) => { const t = r?.content?.[0]?.text || '{}'; try { return JSON.parse(t); } catch { return { _raw: t }; } };

    // 新契约：旧 timestamp 的同目标 acquire 必须仍被占用拒绝，且不得暴露 age_ms/STALE_RECOVERED。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-old-target-'));
      const oldIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      const body = `LEASE: OldTarget|n/a|${oldIso}|old-holder\nbody\n`;
      writeTmp(root, '.kilo/plans/OldTarget.lease.md', body);
      const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'lease_acquire', args: { targetId: 'OldTarget', sessionEntropy: 'new-holder' } },
        { id: 2, tool: 'lease_acquire', args: { targetId: 'NewTarget', sessionEntropy: 'new-holder' } },
      ] });
      const r = parseLease(s.responses[1]);
      check('lease-old-timestamp-same-target-still-held', r.acquired === false && r.reason === 'HELD_BY_OTHER' && !('age_ms' in r), JSON.stringify(r));
      check('lease-old-timestamp-file-unchanged', fs.readFileSync(path.join(root, '.kilo/plans/OldTarget.lease.md'), 'utf8') === body);
      const b = parseLease(s.responses[2]);
      check('lease-new-target-created-after-held', b.acquired === true && b.reason === 'CREATED', JSON.stringify(b));
      check('peer-lease-old-timestamp-is-held-advisory', Array.isArray(b.peer_leases) && b.peer_leases.some((p) => p.target === 'OldTarget.lease.md' && p.state === 'held' && !('age_ms' in p)), JSON.stringify(b.peer_leases));
      s.cleanup(); cleanDir(root);
    }

    // Fix 1：首行 LEASE 时间戳非法 → 判 corrupt（fail-closed），不得当无租约放行。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-ts-'));
      const rel = 'pr-review/20261128-ts-pr-review.md';
      writeTmp(root, '.kilo/plans/' + rel, 'ORIG');
      writeTmp(root, '.kilo/plans/' + rel.replace(/\.md$/, '.lease.md'), 'LEASE: <target>|main|not-a-date|holder-sid\n');
      const s = await runSession({ role: 'subagent', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'write_scoped_file', args: { filename: rel, content: 'SHOULD-NOT-WRITE', leaseSid: 'holder-sid' } },
      ] });
      const resp = s.responses[1];
      const text = String(resp?.content?.[0]?.text || '');
      check('lease-invalid-timestamp-fail-closed', resp?.isError === true && text.includes('租约文件损坏') && readTmp(root, '.kilo/plans/' + rel) === 'ORIG', 'invalid ts must fail closed: ' + JSON.stringify(resp).slice(0, 160));
      s.cleanup(); cleanDir(root);
    }

    // Fix 2：lease_acquire SID 含首尾空白 → 在任何落盘前拒绝。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-sid-'));
      const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'lease_acquire', args: { targetId: 'sidtest', role: 'plan-reviewer', sessionEntropy: ' abc ' } },
      ] });
      const resp = s.responses[1];
      check('lease-sid-whitespace-rejected', resp?.isError === true && !fs.existsSync(path.join(root, '.kilo', 'plans', 'sidtest.plan-reviewer.lease.md')), 'whitespace sid must be rejected: ' + JSON.stringify(resp).slice(0, 160));
      s.cleanup(); cleanDir(root);
    }

    // Fix 3：lease_acquire 须持派生正文体锁（与受控写同路径）→ 他者持体锁时排队/超时，不得并发越过。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-body-'));
      const bodyLock = path.join(root, '.kilo', 'plans', '.tmp-lock-bodyx.md.lock');
      fs.mkdirSync(path.dirname(bodyLock), { recursive: true });
      fs.writeFileSync(bodyLock, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8');
      const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, timeoutMs: 12000, actions: [
        { id: 1, tool: 'lease_acquire', args: { targetId: 'bodyx', role: 'plan-reviewer', sessionEntropy: 'body-sid' } },
      ] });
      const resp = s.responses[1];
      const text = String(resp?.content?.[0]?.text || '');
      check('lease-body-lock-serialized', (text.includes('BODY_LOCK_TIMEOUT') || text.includes('HELD_BY_OTHER'))
        && Array.isArray(JSON.parse(text).peer_leases), 'lease_acquire must take derived body lock and keep advisory on failure path: ' + text.slice(0, 240));
      s.cleanup(); cleanDir(root);
    }

    // Fix 4：租约目标深度与扫描面同域——test-evidence/x 拒绝；review/ pr-review/ 与根允许。
    {
      const cases = [
        { tid: 'test-evidence/x', expect: 'deny' },
        { tid: 'review/x', expect: 'allow' },
        { tid: 'pr-review/x', expect: 'allow' },
        { tid: 'rootx', expect: 'allow' },
      ];
      await Promise.all(cases.map(async (c) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-depth-'));
        try {
          const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
            { id: 1, tool: 'lease_acquire', args: { targetId: c.tid, role: 'plan-reviewer', sessionEntropy: 'depth-sid' } },
          ] });
          const resp = s.responses[1];
          let acquired;
          try { acquired = resp && resp.isError !== true && JSON.parse(resp.content[0].text).acquired === true; } catch { acquired = false; }
          if (c.expect === 'deny') check('lease-deep-target-rejected', resp?.isError === true, 'test-evidence/x must be rejected: ' + JSON.stringify(resp).slice(0, 160));
          else check('lease-shallow-target-allowed-' + c.tid.replace(/\//g, '-'), acquired, c.tid + ' must be allowed: ' + JSON.stringify(resp).slice(0, 160));
          s.cleanup();
        } finally { cleanDir(root); }
      }));
    }

    // 租约扫描目录异常分级——符号链接/非目录项跳过该目录（绝不跟随），不得全局 CORRUPT_LEASE。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-scan-'));
      const plansDir = path.join(root, '.kilo', 'plans');
      fs.mkdirSync(plansDir, { recursive: true });
      const reviewPath = path.join(plansDir, 'review');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-scan-out-'));
      let anomalyKind;
      try {
        fs.symlinkSync(outside, reviewPath, 'dir');
        const st = fs.lstatSync(reviewPath);
        anomalyKind = (st.isSymbolicLink() || !st.isDirectory()) ? 'symlink' : null;
      } catch { anomalyKind = null; }
      if (!anomalyKind) {
        try { fs.rmSync(reviewPath, { force: true, recursive: true }); } catch { /* best effort */ }
        try {
          fs.symlinkSync(outside, reviewPath, 'junction');
          const st = fs.lstatSync(reviewPath);
          anomalyKind = (st.isSymbolicLink() || !st.isDirectory()) ? 'junction' : null;
        } catch { anomalyKind = null; }
      }
      if (!anomalyKind) {
        // 环境不支持可检出的链接形态：退化为确定性非目录异常（普通文件占位 review）——同一跳过分支。
        try { fs.rmSync(reviewPath, { force: true, recursive: true }); } catch { /* best effort */ }
        fs.writeFileSync(reviewPath, 'not-a-dir', 'utf8');
        anomalyKind = 'nondir';
      }
      const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'lease_acquire', args: { targetId: 'scanx', role: 'plan-reviewer', sessionEntropy: 'scan-sid' } },
      ] });
      const resp = s.responses[1];
      let acquired;
      try { acquired = resp && resp.isError !== true && JSON.parse(resp.content[0].text).acquired === true; } catch { acquired = false; }
      check('lease-scan-symlink-review-dir-skipped', acquired, 'anomalous scan dir (' + anomalyKind + ') must be skipped, not global CORRUPT_LEASE: ' + JSON.stringify(resp).slice(0, 160));
      s.cleanup(); cleanDir(root); cleanDir(outside);
    }

    // 放行用例：review 目录不存在（ENOENT）→ 视为空，acquire 正常（回归护栏）。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-scan-miss-'));
      const s = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
        { id: 1, tool: 'lease_acquire', args: { targetId: 'scanmiss', role: 'plan-reviewer', sessionEntropy: 'scanmiss-sid' } },
      ] });
      const resp = s.responses[1];
      let acquired;
      try { acquired = resp && resp.isError !== true && JSON.parse(resp.content[0].text).acquired === true; } catch { acquired = false; }
      check('lease-scan-missing-review-dir-skipped', acquired, 'missing review dir must be treated as empty: ' + JSON.stringify(resp).slice(0, 160));
      s.cleanup(); cleanDir(root);
    }

    // 红夹具：plans 根到租约目标的中间段为目录链接（review junction→plans 内真实目录）——
    // 现状 acquire 经 realpath 包含判定放行、写入链接目标目录，而 leaseCandidates 跳过链接目录
    // 致该租约不在判重扫描域（同链去重盲区）。契约：租约两条路径逐段 lstat，链接中间段结构化拒绝。
    {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lease-seg-'));
      const plansDir = path.join(root, '.kilo', 'plans');
      fs.mkdirSync(path.join(plansDir, 'inner'), { recursive: true });
      let segAnomaly;
      try {
        fs.symlinkSync(path.join(plansDir, 'inner'), path.join(plansDir, 'review'), 'dir');
        segAnomaly = fs.lstatSync(path.join(plansDir, 'review')).isSymbolicLink() ? 'symlink' : 'other';
      } catch {
        try {
          fs.symlinkSync(path.join(plansDir, 'inner'), path.join(plansDir, 'review'), 'junction');
          segAnomaly = fs.lstatSync(path.join(plansDir, 'review')).isSymbolicLink() ? 'junction' : null;
        } catch { segAnomaly = null; }
      }
      if (!segAnomaly) {
        console.log('SKIP lease-dir-symlink-target-rejected (no link form available)');
      } else {
        const sAcq = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
          { id: 1, tool: 'lease_acquire', args: { targetId: 'review/x', role: 'plan-reviewer', sessionEntropy: 'seg-sid-1' } },
        ] });
        const rAcq = sAcq.responses[1];
        const tAcq = String(rAcq?.content?.[0]?.text || '');
        check('lease-dir-symlink-target-rejected', rAcq?.isError === true && tAcq.includes('lease-path-symlink'), 'acquire through dir link must be rejected (' + segAnomaly + '): ' + tAcq.slice(0, 160));
        const sRel = await runSession({ role: 'main', workdir: root, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
          { id: 1, tool: 'lease_release', args: { targetId: 'review/x', role: 'plan-reviewer', sessionEntropy: 'seg-sid-1' } },
        ] });
        const rRel = sRel.responses[1];
        const tRel = String(rRel?.content?.[0]?.text || '');
        check('lease-dir-symlink-release-rejected', rRel?.isError === true && tRel.includes('lease-path-symlink'), 'release through dir link must be rejected (' + segAnomaly + '): ' + tRel.slice(0, 160));
        sAcq.cleanup(); sRel.cleanup();
      }
      cleanDir(root);
    }
  }

  // —— verify_commit_closure 多提交闭环原语 ——
  // governor 延迟从既有缓存加载（与 offline-audit-factory-baseline 的隔离 HOME require 同缓存），
  //   不在文件顶层 require，避免提前用真实 HOME 策略污染出厂基线。
  const governor = createRequire(SERVER)(SERVER);
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-tool-'));
    const mainS = await runSession({ role: 'main', workdir: tmp, actions: [{ listTools: true, id: 1 }] });
    const subS = await runSession({ role: 'subagent', workdir: tmp, actions: [{ listTools: true, id: 1 }] });
    const mainNames = (mainS.responses[1]?.tools || []).map((t) => t.name);
    const subNames = (subS.responses[1]?.tools || []).map((t) => t.name);
    check('verify-commit-closure-listed-main', mainNames.includes('verify_commit_closure'), 'main tool list missing verify_commit_closure: ' + mainNames.join(','));
    check('verify-commit-closure-listed-subagent', subNames.includes('verify_commit_closure'), 'subagent tool list missing verify_commit_closure: ' + subNames.join(','));
    // 工具未列入 subagent 移除集（tools/list 与 subagent 直调双证）。
    // 工具仍在＝subagent 直调返回 result（非 -32601），且进入 verify 专属分支。
    const subDirect = await runSession({ role: 'subagent', workdir: tmp, actions: [{ id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: ['HEAD'] } }] });
    const subResp = subDirect.responses[1];
    const subDirectText = String(subResp?.content?.[0]?.text || '');
    const notRetired = !!subResp && !subResp.__jsonrpcError && (subDirectText.includes('[verify-') || subResp.isError === true);
    check('verify-commit-closure-not-retired', notRetired && subNames.includes('verify_commit_closure'), 'verify_commit_closure must not be retired: ' + JSON.stringify(subResp).slice(0, 160));
    // 运行时结果对象——retainLogs=false 或日志写入失败时不得含 logPath 键（生产 helper 单源）。
    const noLog = governor.buildVerifyResultRow({ rev: 'x' }, false, '/tmp/p.log');
    const withLog = governor.buildVerifyResultRow({ rev: 'x' }, true, '/tmp/p.log');
    const failedLog = governor.buildVerifyResultRow({ rev: 'x' }, true, null);
    check('verify-retain-default-false', !('logPath' in noLog) && withLog.logPath === '/tmp/p.log' && !('logPath' in failedLog), JSON.stringify({ noLog, withLog, failedLog }));
    cleanDir(tmp);
  }

  // —— 红夹具：handler 端 OID 固化与 pnpm 启动器收敛（真 git tmp 仓端到端）——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-oid-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'oid-repo', private: true }), 'utf8');
    gR(['add', 'package.json']);
    gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'base']);
    // 修复 7 同步：单提交去重后 ≤1 项被单提交指引拒绝；闭环原语夹具须 ≥2 提交才能走到 OID 固化/启动器分支。
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', 'b.txt']);
    gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'two']);
    const fullOid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const fullOid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const shortOid = String(gR(['rev-parse', '--short', 'HEAD~1']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'pytest', revs: [shortOid, fullOid2] } },
      { id: 2, tool: 'verify_commit_closure', args: { testCommand: 'pytest', revs: ['missing-rev-zz'] } },
      { id: 3, tool: 'verify_commit_closure', args: { testCommand: 'pnpm test', revs: [shortOid, fullOid2] } },
    ] });
    let row, rowText = '';
    try { rowText = String(s.responses[1]?.content?.[0]?.text || ''); row = JSON.parse(rowText).results?.[0] || null; } catch { row = null; }
    check('verify-oid-pinned-results', row !== null && row.rev === fullOid && row.ref === shortOid, 'rev must be full OID and ref echoes input: ' + rowText.slice(0, 200));
    const t2 = String(s.responses[2]?.content?.[0]?.text || '');
    check('verify-rev-parse-failure-still-denied', s.responses[2]?.isError === true && t2.includes('[verify-rev]'), 'unresolvable rev must stay denied: ' + t2.slice(0, 160));
    // pnpm 头绝不被裸 spawn 记成提交测试失败（ENOENT 行）；unavailable 统一拒绝或 node 直跑形态均可。
    const t3 = String(s.responses[3]?.content?.[0]?.text || '');
    let rows3;
    try { rows3 = JSON.parse(t3).results || []; } catch { rows3 = []; }
    const noBareEnoent = (s.responses[3]?.isError === true && t3.includes('verify-test-launcher-unavailable') && rows3.length === 0) || (rows3.length > 0 && rows3.every((r) => !/ENOENT/.test(String(r.failedSummary))));
    check('verify-pnpm-unavailable-not-counted-as-test-failure', noBareEnoent, 'pnpm head must never record bare-spawn ENOENT as commit failure: ' + t3.slice(0, 200));
    s.cleanup(); cleanDir(tmp);
  }

  // —— POSIX pnpm 缺位环境：平台桩 linux + 空 PATH 下 resolveTestLauncher('pnpm test')
  //   必须收敛 unavailable（逐提交执行前拒绝链），不落 spawn ENOENT 逐提交失败形态。——
  {
    const { createRequire: cr2 } = await import('module');
    const gov2 = cr2(SERVER)(SERVER);
    const savedPlatform = process.platform;
    const savedPath = process.env.PATH;
    const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-empty-path-'));
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      process.env.PATH = emptyPath;
      const launcher = gov2.resolveTestLauncher('pnpm test');
      check('verify-posix-pnpm-unavailable', launcher && launcher.unavailable === true, JSON.stringify(launcher));
      // 对照组：PATH 有 pnpm 实体时解析成功（不 unavailable）。
      fs.writeFileSync(path.join(emptyPath, 'pnpm'), '#!/bin/sh\nexit 0\n', 'utf8');
      const found = gov2.resolveTestLauncher('pnpm test');
      check('verify-posix-pnpm-found-in-path', found && found.unavailable !== true && String(found.exe || '').includes('pnpm'), JSON.stringify(found));
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
      process.env.PATH = savedPath;
      cleanDir(emptyPath);
    }
  }

  // 安全门：testCommand 审计、非测试命令、rev 注入、revs∧range 互斥、单提交现场拒绝。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-deny-'));
    const verifySess = await openSession({ role: 'main', workdir: tmp, timeoutMs: 30000 });
    const runVerify = async (args) => {
      const { res } = await verifySess.tool('verify_commit_closure', args);
      const t = String(res?.content?.[0]?.text || '');
      const err = res?.isError === true || t.includes('[verify-');
      return { err, text: t, resp: res };
    };
    // audit 黑名单门单独钉死——用能被 VERIFY_TEST_KEYS 前缀放行的形态注入黑名单 token，
    //   否则 test-key 前置会先拒，审计分支成为不可达假绿。`npm test --prefix mcp; rm -rf x`
    //   以 `npm test` 开头通过 test-key 门，再由 auditCommand 的分号分段判拒。
    const rm = await runVerify({ testCommand: 'npm test --prefix mcp; rm -rf x', revs: ['HEAD'] });
    check('verify-commit-closure-audit-command-deny', rm.err && rm.text.includes('[verify-audit-command-deny]'), 'audit deny must be hit: ' + rm.text);
    const nodeE = await runVerify({ testCommand: 'node -e 1', revs: ['HEAD'] });
    check('verify-commit-closure-node-e-deny', nodeE.err, 'node -e must be denied');
    const gray = await runVerify({ testCommand: 'echo hi', revs: ['HEAD'] });
    check('verify-commit-closure-gray-deny', gray.err, 'gray command must be denied');
    const nonTest = await runVerify({ testCommand: 'cat package.json', revs: ['HEAD'] });
    check('verify-test-command-non-test-deny', nonTest.err && nonTest.text.includes('non-test'), 'non-test command must be denied: ' + nonTest.text);
    // 运行器加载旗标：已放行运行器携带插件/配置加载旗标必须拒（被验仓库配置须可信）。
    const pytestPlugin = await runVerify({ testCommand: 'pytest -p evilplugin', revs: ['HEAD'] });
    check('verify-test-command-plugin-flag-deny', pytestPlugin.err && pytestPlugin.text.includes('verify-test-command-plugin-flag-deny'), 'pytest plugin flag must be denied: ' + pytestPlugin.text);
    const jestConfig = await runVerify({ testCommand: 'jest --config evil.config.js', revs: ['HEAD'] });
    check('verify-test-command-config-flag-deny', jestConfig.err && jestConfig.text.includes('verify-test-command-plugin-flag-deny'), 'jest config flag must be denied: ' + jestConfig.text);
    // 运行器逃逸修复夹具：多词 runner + 附着短旗标不得逃逸（等价格式同拒）。
    const pythonPytest = await runVerify({ testCommand: 'python -m pytest -p evilplugin', revs: ['HEAD'] });
    check('verify-test-command-python-pytest-plugin-flag-deny', pythonPytest.err && pythonPytest.text.includes('verify-test-command-plugin-flag-deny'), 'python -m pytest plugin flag must be denied: ' + pythonPytest.text);
    const attachedShort = await runVerify({ testCommand: 'pytest -pEVIL', revs: ['HEAD'] });
    check('verify-test-command-attached-short-flag-deny', attachedShort.err && attachedShort.text.includes('verify-test-command-plugin-flag-deny'), 'attached pytest -pEVIL must be denied: ' + attachedShort.text);
    // runner 扩展旗标可在隔离克隆树中以宿主权限加载外部工具/配置，必须在审计前拒绝。
    const goToolexec = await runVerify({ testCommand: 'go test -toolexec calc.exe', revs: ['HEAD'] });
    check('verify-test-command-go-toolexec-flag-deny', goToolexec.err && goToolexec.text.includes('verify-test-command-plugin-flag-deny'), 'go test -toolexec must be denied: ' + goToolexec.text);
    const goExec = await runVerify({ testCommand: 'go test -exec calc.exe', revs: ['HEAD'] });
    check('verify-test-command-go-exec-flag-deny', goExec.err && goExec.text.includes('verify-test-command-plugin-flag-deny'), 'go test -exec must be denied: ' + goExec.text);
    // 1367：只编译形态（-c/-o/--output）——go test -c 只产二进制 exit 0 不跑测试，记 PASS 即验证门禁假绿。
    const goCompile = await runVerify({ testCommand: 'go test -c', revs: ['HEAD'] });
    check('verify-test-command-go-compile-flag-deny', goCompile.err && goCompile.text.includes('verify-test-command-plugin-flag-deny'), 'go test -c must be denied: ' + goCompile.text);
    const goOutput = await runVerify({ testCommand: 'go test -o out.bin ./pkg', revs: ['HEAD'] });
    check('verify-test-command-go-output-flag-deny', goOutput.err && goOutput.text.includes('verify-test-command-plugin-flag-deny'), 'go test -o must be denied: ' + goOutput.text);
    const goCount = await runVerify({ testCommand: 'go test -count=1 ./...', revs: ['HEAD'] });
    check('verify-test-command-go-count-allow-kept', !goCount.text.includes('verify-test-command-plugin-flag-deny'), 'go test -count=1 must not hit deny: ' + goCount.text);
    const goRun = await runVerify({ testCommand: 'go test -run TestX ./pkg', revs: ['HEAD'] });
    check('verify-test-command-go-run-allow-kept', !goRun.text.includes('verify-test-command-plugin-flag-deny'), 'go test -run must not hit deny: ' + goRun.text);
    // 1382：exec 入口——runner 前缀直通零参数审查缺陷形；与 verify 入口共用单源规则表复检。
    const execGoCompile = governor.auditCommand('go test -c');
    check('exec-test-runner-go-compile-deny', execGoCompile.ok === false && String(execGoCompile.reason).includes('test-runner-flag-deny'), JSON.stringify(execGoCompile));
    const execPytestPlugin = governor.auditCommand('pytest -p evilplugin');
    check('exec-test-runner-pytest-plugin-deny', execPytestPlugin.ok === false && String(execPytestPlugin.reason).includes('test-runner-flag-deny'), JSON.stringify(execPytestPlugin));
    const execGoPlain = governor.auditCommand('go test ./pkg');
    check('exec-test-runner-go-plain-allow-kept', execGoPlain.ok === true, JSON.stringify(execGoPlain));
    const execPytestPlain = governor.auditCommand('pytest -q');
    check('exec-test-runner-pytest-plain-allow-kept', execPytestPlain.ok === true, JSON.stringify(execPytestPlain));
    const goDoubleToolexec = await runVerify({ testCommand: 'go test --toolexec calc.exe', revs: ['HEAD'] });
    check('verify-test-command-go-double-toolexec-flag-deny', goDoubleToolexec.err && goDoubleToolexec.text.includes('verify-test-command-plugin-flag-deny'), 'go test --toolexec must be denied: ' + goDoubleToolexec.text);
    const goDoubleExec = await runVerify({ testCommand: 'go test --exec calc.exe', revs: ['HEAD'] });
    check('verify-test-command-go-double-exec-flag-deny', goDoubleExec.err && goDoubleExec.text.includes('verify-test-command-plugin-flag-deny'), 'go test --exec must be denied: ' + goDoubleExec.text);
    const cargoConfig = await runVerify({ testCommand: 'cargo test --config build.rustflags=evil', revs: ['HEAD'] });
    check('verify-test-command-cargo-config-flag-deny', cargoConfig.err && cargoConfig.text.includes('verify-test-command-plugin-flag-deny'), 'cargo test --config must be denied: ' + cargoConfig.text);
    const pytestRootdir = await runVerify({ testCommand: 'pytest --rootdir /tmp/evil', revs: ['HEAD'] });
    check('verify-test-command-pytest-rootdir-flag-deny', pytestRootdir.err && pytestRootdir.text.includes('verify-test-command-plugin-flag-deny'), 'pytest --rootdir must be denied: ' + pytestRootdir.text);
    const pytestOverride = await runVerify({ testCommand: 'pytest -o addopts=evil', revs: ['HEAD'] });
    check('verify-test-command-pytest-override-flag-deny', pytestOverride.err && pytestOverride.text.includes('verify-test-command-plugin-flag-deny'), 'pytest -o must be denied: ' + pytestOverride.text);
    const cargoZ = await runVerify({ testCommand: 'cargo test -Zscript', revs: ['HEAD'] });
    check('verify-test-command-cargo-z-flag-deny', cargoZ.err && cargoZ.text.includes('verify-test-command-plugin-flag-deny'), 'cargo test -Z must be denied: ' + cargoZ.text);
    const pytestOverrideLong = await runVerify({ testCommand: 'pytest --override-ini=cache_dir=/tmp/cache', revs: ['HEAD'] });
    check('verify-test-command-pytest-override-long-flag-deny', pytestOverrideLong.err && pytestOverrideLong.text.includes('verify-test-command-plugin-flag-deny'), 'pytest --override-ini must be denied: ' + pytestOverrideLong.text);
    const goPlain = await runVerify({ testCommand: 'go test ./...', revs: ['HEAD'] });
    check('verify-test-command-go-plain-allow-kept', !goPlain.text.includes('verify-test-command-plugin-flag-deny'), 'benign go test must not hit plugin-flag deny: ' + goPlain.text);
    const pytestPlain = await runVerify({ testCommand: 'pytest -q', revs: ['HEAD'] });
    check('verify-test-command-pytest-plain-allow-kept', !pytestPlain.text.includes('verify-test-command-plugin-flag-deny'), 'benign pytest -q must not hit plugin-flag deny: ' + pytestPlain.text);
    // VERIFY_TEST_KEYS 整词边界——键的严格前缀形态（npm tests）不得命中白名单。
    const strictPrefix = await runVerify({ testCommand: 'npm tests --run', revs: ['HEAD'] });
    check('verify-test-keys-token-boundary', strictPrefix.err && strictPrefix.text.includes('non-test'), 'strict-prefix non-test command must be denied at test-key gate: ' + strictPrefix.text);
    const inject = await runVerify({ testCommand: 'npm test', revs: ['--upload-pack=evil'] });
    check('verify-commit-closure-rev-injection-deny', inject.err, 'leading-dash rev must be denied');
    const both = await runVerify({ testCommand: 'npm test', revs: ['HEAD'], range: 'HEAD~1..HEAD' });
    check('verify-revs-and-range-deny', both.err && both.text.includes('恰提供一个'), 'revs and range together must be denied');
    const single = await runVerify({ testCommand: 'npm test' });
    check('verify-commit-closure-single-workspace-deny', single.err && single.text.includes('恰提供一个'), 'missing revs/range must be denied');
    const isolated = await runVerify({ testCommand: 'npm test', revs: ['HEAD'], depMode: 'isolated_install' });
    check('verify-isolated-install-unsupported', isolated.err && isolated.text.includes('isolated-install-unsupported'), 'isolated_install must be explicitly denied');
    const envOver = await runVerify({ testCommand: 'npm test', revs: ['HEAD'], envOverrides: { X: '1' } });
    check('verify-env-overrides-unsupported', envOver.err, 'envOverrides must be denied');
    // testCommand 目录语义路径 token 复检——盘符/UNC/绝对形态 token 一律拒（测试须针对被检
    //   检出树而非宿主工作树；工作区内绝对路径虽可经越界闸但真实命中宿主文件树）；
    //   相对包路径以检出根（runVerifyOne 独立克隆树 spawn cwd）为基准解释，保留不拒。
    const absTok = await runVerify({ testCommand: 'pytest ' + tmp.split(path.sep).join('/'), revs: ['no-such-rev-zz'] });
    check('verify-test-command-abs-path-deny', absTok.err && absTok.text.includes('verify-test-command-path-deny'), 'in-workspace absolute path token must be denied: ' + absTok.text.slice(0, 160));
    const parentTok = await runVerify({ testCommand: 'pytest ../outside-host', revs: ['no-such-rev-zz'] });
    check('verify-test-command-parent-escape-deny', parentTok.err && parentTok.text.includes('verify-test-command-path-deny'), 'parent escape token must be denied: ' + parentTok.text.slice(0, 160));
    const relTok = await runVerify({ testCommand: 'pytest tests/unit', revs: ['no-such-rev-zz'] });
    check('verify-test-command-relative-kept', !relTok.text.includes('verify-test-command-path-deny'), 'relative package path must survive path gate: ' + relTok.text.slice(0, 160));
    // --passWithNoTests——jest/vitest「零测试视为通过」旗标拒绝（插件/配置加载族同表共用单源）。
    const jestPassNo = await runVerify({ testCommand: 'jest --passWithNoTests', revs: ['no-such-rev-zz'] });
    check('verify-test-command-jest-passwithnotests-deny', jestPassNo.err && jestPassNo.text.includes('verify-test-command-plugin-flag-deny'), 'jest --passWithNoTests must be denied: ' + jestPassNo.text.slice(0, 160));
    const vitestPassNo = await runVerify({ testCommand: 'vitest --passWithNoTests', revs: ['no-such-rev-zz'] });
    check('verify-test-command-vitest-passwithnotests-deny', vitestPassNo.err && vitestPassNo.text.includes('verify-test-command-plugin-flag-deny'), 'vitest --passWithNoTests must be denied: ' + vitestPassNo.text.slice(0, 160));
    // --if-present 族——npm/pnpm 测试脚本缺失时静默 exit 0，跳过缺失即假绿的选项一律拒。
    const npmIfPresent = await runVerify({ testCommand: 'npm test --if-present', revs: ['no-such-rev-zz'] });
    check('verify-test-command-npm-ifpresent-deny', npmIfPresent.err && npmIfPresent.text.includes('verify-test-command-plugin-flag-deny'), 'npm test --if-present must be denied: ' + String(npmIfPresent.text).slice(0, 160));
    const pnpmIfPresent = await runVerify({ testCommand: 'pnpm test --if-present=true', revs: ['no-such-rev-zz'] });
    check('verify-test-command-pnpm-ifpresent-attached-deny', pnpmIfPresent.err && pnpmIfPresent.text.includes('verify-test-command-plugin-flag-deny'), 'pnpm test --if-present=true must be denied: ' + String(pnpmIfPresent.text).slice(0, 160));
    // dirTok 粘连形态——`--prefix=<工作区内绝对路径>` 是 npm 目录重定向惯用写法，
    //   串首锚定判定被 `-` 前缀逃出，实际命中宿主文件树而非被检检出树。
    const prefixAttached = await runVerify({ testCommand: 'npm test --prefix=' + tmp.split(path.sep).join('/'), revs: ['no-such-rev-zz'] });
    check('verify-test-command-prefix-attached-abs-deny', prefixAttached.err && prefixAttached.text.includes('verify-test-command-path-deny'), '--prefix=<abs> attached token must be denied: ' + String(prefixAttached.text).slice(0, 160));
    await verifySess.close();
    cleanDir(tmp);
  }

    // atomicReplace 临时件须私有创建（0600）且换名前无条件 chmod 到最终权限；createOnly 不受影响。
  {
    const src = fs.readFileSync(SERVER, 'utf8');
    const a = src.includes("fs.openSync(target, 'wx', createMode)");
    const b = src.includes('writeExclusivePath(tmp, content, 0o600)');
    const c = src.includes('fs.chmodSync(tmp, finalMode)');
    const d = src.includes('let finalMode = mode;');
    check('write-exclusive-temp-private-mode',
      a && b && c && d,
      'atomicReplace temp gate a=' + a + ' b=' + b + ' c=' + c + ' d=' + d);
  }

  // —— Step 9：报告面元数据、验证日志、区间与输出有界 ——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-step9-meta-'));
    fs.mkdirSync(path.join(tmp, '.kilo', 'plans', 'review'), { recursive: true });
    const s = await runSession({ role: 'subagent', workdir: tmp, envExtra: { MCP_WRITE_MODE: 'all' }, actions: [
      { id: 1, tool: 'write_scoped_file', args: { filename: 'review/x.md', content: 'x' }, meta: { runtime_scope: 'subagent', report_path: '../evil.md' } },
    ] });
    check('step9-invalid-report-path-rejected', isDenied(s.responses[1], 'report-path-binding'), JSON.stringify(s.responses[1]).slice(0, 220));
    s.cleanup(); cleanDir(tmp);
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-step9-range-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'A\n', 'utf8'); gR(['add', 'a.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'A']); gR(['tag', 'v1.2.3']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8'); gR(['add', 'b.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'B']); gR(['tag', 'B']);
    fs.writeFileSync(path.join(tmp, 'd.txt'), 'D\n', 'utf8'); gR(['add', 'd.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'D']); gR(['tag', 'v1.2.4']);
    const dotted = governor.expandVerifyTargets({ range: 'v1.2.3..v1.2.4', workspace: tmp });
    check('step9-range-dotted-endpoints', dotted.ok === true && dotted.commitList.length === 2, JSON.stringify(dotted));
    for (const bad of ['a...b', 'a..', '..b']) {
      const r = governor.expandVerifyTargets({ range: bad, workspace: tmp });
      check('step9-range-reject-' + bad, r.ok === false, JSON.stringify(r));
    }
    const withBase = governor.expandVerifyTargets({ range: 'B..v1.2.4', workspace: tmp, baseRef: 'v1.2.3' });
    const bOid = String(gR(['rev-parse', 'B']).stdout).trim();
    const aOid = String(gR(['rev-parse', 'v1.2.3']).stdout).trim();
    const dOid = String(gR(['rev-parse', 'v1.2.4']).stdout).trim();
    check('step9-base-ref-only-baseline', withBase.ok === true && withBase.baseline === 'v1.2.3'
      && !withBase.commitList.includes(bOid) && withBase.commitList.includes(dOid)
      && !withBase.commitList.includes(aOid), JSON.stringify(withBase) + ' expected baseline=A and commits=[D], never B');
    cleanDir(tmp);
  }

  {
    const out = await governor.runTestDetached(process.execPath, ['-e', "process.stdout.write('x'.repeat(200000)); process.stderr.write('y'.repeat(200000))"], { cwd: os.tmpdir(), timeoutMs: 10000 });
    check('step9-output-bounded', String(out.stdout).length < 100000 && String(out.stderr).length < 100000 && String(out.stdout).includes('[截断') && String(out.stderr).includes('[截断'), JSON.stringify({ out: out.stdout.length, err: out.stderr.length }));
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-step9-logs-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'log-repo', private: true, scripts: { test: 'node -e ""' } }), 'utf8');
    gR(['add', 'package.json']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'base']);
    // 修复 7 同步：闭环入口去重后 ≤1 提交即拒绝，日志唯一性夹具须 ≥2 提交。
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', 'b.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s9 = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2], retainLogs: true } },
      { id: 2, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2], retainLogs: true } },
    ] });
    const paths = [1, 2].map((id) => {
      const text = String(s9.responses[id]?.content?.[0]?.text || '');
      try { return JSON.parse(text).results?.[0]?.logPath || null; } catch { return null; }
    });
    s9.cleanup();
    check('step9-retain-log-path-unique', paths[0] && paths[1] && paths[0] !== paths[1] && fs.existsSync(paths[0]) && fs.existsSync(paths[1]), JSON.stringify(paths));
    cleanDir(tmp);
  }

  // —— 零测试收集形态不判 PASS——测试运行器 exit 0 但收集为空（"No test files" 系签名）
  //   是闭环证据的假绿；结果行须走 NO_TESTS_COLLECTED 专道（allPass 判定 === 'PASS' 自动不通过）。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-zero-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    const pkg = { name: 'zero-repo', private: true, scripts: { test: "node -e \"process.stdout.write('No test files found, exiting with code 0'); process.exit(0)\"" } };
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(pkg), 'utf8');
    gR(['add', 'package.json']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', 'b.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const sz = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(sz.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-zero-collection-not-pass',
      rows.length === 2 && parsed.ok === false && rows.every((r) => r.failedSummary === 'NO_TESTS_COLLECTED'),
      'zero-collection runs must not record PASS: ' + t.slice(0, 200));
    sz.cleanup(); cleanDir(tmp);
  }

  // —— 零测试收集形态不判 PASS——go 系零收集签名（`[no test files]`）同为假绿形态。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-zerosig-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    const pkg = { name: 'zerosig-repo', private: true, scripts: { test: "node -e \"process.stdout.write('?  example.com/x  [no test files]\\n'); process.exit(0)\"" } };
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(pkg), 'utf8');
    gR(['add', 'package.json']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', 'b.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const sz = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(sz.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-zero-collection-go-form-not-pass',
      rows.length === 2 && parsed.ok === false && rows.every((r) => r.failedSummary === 'NO_TESTS_COLLECTED'),
      'zero-collection runs must not record PASS: ' + t.slice(0, 200));
    sz.cleanup(); cleanDir(tmp);
  }

  // —— npm/pnpm 缺 scripts.test——「未跑测试」不得记 PASS；缺失走 NO_TESTS_COLLECTED 专道不 spawn。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-noscript-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'noscript-repo', private: true }), 'utf8');
    gR(['add', 'package.json']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', 'b.txt']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'zero-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const sz = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(sz.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-npm-missing-test-script-not-pass',
      rows.length === 2 && parsed.ok === false && rows.every((r) => r.failedSummary === 'NO_TESTS_COLLECTED'),
      'missing-test-script runs must not record PASS: ' + t.slice(0, 200));
    sz.cleanup(); cleanDir(tmp);
  }

  // —— monorepo --prefix 预检——根无 scripts.test＋packages/foo 有——须产出真实 PASS，
  //   而非恒读检出根 package.json 误判 NO_TESTS_COLLECTED 假红阻断。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-prefix-mono-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'mono-root', private: true }), 'utf8');
    fs.mkdirSync(path.join(tmp, 'packages', 'foo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'foo', 'package.json'),
      JSON.stringify({ name: 'foo', private: true, scripts: { test: "node -e \"process.stdout.write('foo-tests-pass')\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'mono-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'mono-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test --prefix=packages/foo', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-monorepo-prefix-precheck-not-false-red',
      rows.length === 2 && parsed.ok === true && rows.every((r) => r.failedSummary === 'PASS' && r.exitCode === 0),
      '--prefix target package scripts.test must yield real PASS, not NO_TESTS_COLLECTED: ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— 混合多包运行去假红——同输出既含 `[no test files]` 又含已执行通过的包（ok 行）时，
  //   不得判零收集；纯 `[no test files]` 单包语义由既有 verify-zero-collection-go-form 用例保留。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-mixedgo-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    // 注：npm 会在 stdout 头部回显脚本命令源——签名文本必须动态拼接，避免头部回显造成连续命中。
    const pkg = { name: 'mixedgo-repo', private: true, scripts: { test: "node -e \"process.stdout.write('ok example.com/a 0.1s\\npkg-b [no test ' + 'files]\\n'); process.exit(0)\"" } };
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(pkg), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'mix-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'mix-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-mixed-multi-package-not-false-red',
      rows.length === 2 && parsed.ok === true && rows.every((r) => r.failedSummary === 'PASS'),
      'ok package + zero-collection package mix must stay PASS: ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— unittest `Ran 0 tests`＋OK＋exit 0 是假绿（比假红更严重）——签名族补 `ran 0 tests`；
  //   `Ran 3 tests` 仍 PASS。同一夹具仓两提交分置两种输出，一次跑齐正负两侧。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-unittest0-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    // 注：npm 头部回显脚本命令源——'Ran 0 tests' 动态拼接，签名只出现在真实运行输出。
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'ut0-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('Ran 0 ' + 'tests in 0.001s\\n\\nOK\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'ut0-base']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'ut0-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('Ran 3 tests in 0.002s\\n\\nOK\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'ut3-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-unittest-ran-0-not-pass',
      rows.length === 2 && rows[0].failedSummary === 'NO_TESTS_COLLECTED',
      'Ran 0 tests + OK must be NO_TESTS_COLLECTED, never PASS: ' + t.slice(0, 240));
    check('verify-unittest-ran-3-still-pass',
      rows.length === 2 && rows[1].failedSummary === 'PASS' && rows[1].exitCode === 0,
      'Ran 3 tests + OK must stay PASS: ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— >64KiB 输出尾部的零收集签名不得被头部截断窗丢弃——夹具输出 70000 字符填充＋
  //   末行 `no test files found`，exit 0；须判 NO_TESTS_COLLECTED 而非假绿 PASS。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-bigout-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'bigout-repo', private: true,
      // 注：npm 头部回显脚本命令源——签名尾部文本动态拼接；70000 字符 x 填充把签名推入 >64KiB 截断窗之外。
      scripts: { test: "node -e \"process.stdout.write('x'.repeat(70000) + '\\nno test ' + 'files found\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'big-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'big-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-tail-signature-beyond-64k-not-pass',
      rows.length === 2 && parsed.ok === false && rows.every((r) => r.failedSummary === 'NO_TESTS_COLLECTED'),
      'zero-collection signature at output tail (>64KiB) must not be lost by head cap: ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— 管道环境选择——`git status | npm test` 经纯白名单管道放行，但整串不以测试键开头，
  //   修复前 exec 未注入 buildVerifyTestEnv()，测试阶段子进程继承完整宿主 env（含 MCP_* 哨兵）。
  //   镜像断言：`npm test | <只读段>` 仍走净化（行为零变化）；普通只读管道不受影响。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pipeenv-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'pipe-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('PROBE=' + String(process.env.MCP_PROBE))\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'pipe-base']);
    // 服务端 env 注入哨兵：净化生效时子进程读不到 MCP_PROBE（PROBE=undefined）。
    const s = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_PROBE: '1' }, timeoutMs: 90000, actions: [
      { id: 1, exec: 'git status | npm test' },
      { id: 2, exec: 'npm test | git rev-parse HEAD' },
      { id: 3, exec: 'git status | git rev-parse HEAD' },
    ] });
    const stdoutLines = (resp) => {
      const txt = String(resp?.content?.[0]?.text || '');
      const sec = txt.split('--- [STDOUT] ---')[1];
      return sec ? sec.split(/\r?\n/).map((l) => l.trim()) : [];
    };
    const t1 = stdoutLines(s.responses[1]);
    const t2 = stdoutLines(s.responses[2]);
    check('pipe-env-trailing-test-stage-sanitized',
      s.responses[1] && !s.responses[1].isError && t1.includes('PROBE=undefined') && !t1.some((l) => l === 'PROBE=1'),
      'test stage in trailing pipe position must not inherit MCP_PROBE: ' + JSON.stringify(t1).slice(0, 200));
    check('pipe-env-leading-test-stage-still-sanitized',
      s.responses[2] && !s.responses[2].isError && t2.some((l) => /^[0-9a-f]{40}$/i.test(l)),
      'leading-runner pipe keeps sanitization and executes (behavior unchanged): ' + JSON.stringify(t2).slice(0, 200));
    check('pipe-env-readonly-pipe-unchanged',
      s.responses[3] && !s.responses[3].isError && stdoutLines(s.responses[3]).some((l) => /^[0-9a-f]{40}$/i.test(l)),
      'plain readonly pipe must stay unaffected: ' + JSON.stringify(stdoutLines(s.responses[3])).slice(0, 200));
    s.cleanup(); cleanDir(tmp);
  }

  // —— workspace 链接重建失败分支——monkey-patch fs.symlinkSync 只在重建那次 throw——
  //   prepareVerifyDeps 须返回 {ok:false, reason:/^workspace-link-rebuild-failed/}（:1691/:1697
  //   分支现零覆盖），且经 runVerifyOne 断言行落 DEP_PREPARE_FAILED 且未 spawn 测试。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-deprebuild-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, '.gitignore'), 'node_modules\n', 'utf8');
    fs.mkdirSync(path.join(tmp, 'packages', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'lib', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'dep-repo', private: true }), 'utf8');
    fs.mkdirSync(path.join(tmp, 'node_modules', '@scope'), { recursive: true });
    let linked = false;
    try { fs.symlinkSync(path.join(tmp, 'packages', 'lib'), path.join(tmp, 'node_modules', '@scope', 'pkg'), 'junction'); linked = true; } catch { /* 无权限环境降级跳过 */ }
    if (linked) {
      fs.writeFileSync(path.join(tmp, 'a.txt'), 'A\n', 'utf8');
      gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'dep-base']);
      fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
      gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'dep-two']);
      const oid = String(gR(['rev-parse', 'HEAD']).stdout).trim();
      const marker = path.join(tmp, 'should-not-run.txt');
      const verifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-depverify-'));
      const origSymlink = fs.symlinkSync;
      let injected = 0;
      fs.symlinkSync = function patchedSymlink() { injected++; throw new Error('injected-symlink-failure'); };
      let row;
      try {
        row = await governor.runVerifyOne({
          rev: oid, ref: 'HEAD', workspace: tmp, verifyRoot,
          testExe: process.execPath, testArgs: ['-e', "require('fs').writeFileSync(" + JSON.stringify(marker) + ",'ran')"],
          depMode: 'reuse', hostHash: 'irrelevant', runner: 'npm test',
        });
      } finally {
        fs.symlinkSync = origSymlink;
      }
      check('verify-dep-link-rebuild-failed-row',
        row !== null && String(row.failedSummary).startsWith('DEP_PREPARE_FAILED:workspace-link-rebuild-failed') && injected > 0,
        'rebuild failure must surface as DEP_PREPARE_FAILED row: ' + JSON.stringify(row).slice(0, 200));
      check('verify-dep-prepare-failed-no-test-spawn', row !== null && !fs.existsSync(marker), 'test must not spawn when dep prepare fails');
      cleanDir(verifyRoot);
    } else {
      console.log('SKIP verify-dep-link-rebuild-failed (junction unavailable)');
    }
    cleanDir(tmp);
  }

  // —— 审计文件轮转——预置超限文件→调用 appendAuditRecord→产生 .1 归档且新增行落新文件。
  //   全新模块实例（隔离 HOME，KILO_USER_DIR 加载期冻结指向临时目录），杜绝触碰真实审计日志。——
  {
    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-home-'));
    const savedProfile = process.env.USERPROFILE;
    const savedHomeEnv = process.env.HOME;
    const savedAudit = process.env.MCP_AUDIT_LOG;
    const reqAudit = createRequire(SERVER);
    let govAudit;
    try {
      process.env.USERPROFILE = isoHome;
      process.env.HOME = isoHome;
      const resolvedServer = reqAudit.resolve(SERVER);
      delete reqAudit.cache[resolvedServer]; // 换新实例：KILO_USER_DIR/AUDIT_LOG_FILE 按隔离 HOME 冻结
      govAudit = reqAudit(SERVER);
      process.env.MCP_AUDIT_LOG = '1';
      const auditFile = govAudit.AUDIT_LOG_FILE;
      const capBytes = 64 * 1024 * 1024;
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      fs.writeFileSync(auditFile, '');
      fs.truncateSync(auditFile, capBytes + 1); // 预置超限（同尺寸 truncate，NTFS 元数据级操作）
      govAudit.appendAuditRecord({ event: 'regress-probe', probe: 'after-rotate' });
      const archive = auditFile + '.1';
      const rotated = fs.existsSync(archive) && fs.statSync(archive).size > capBytes;
      const freshSize = fs.statSync(auditFile).size;
      const freshText = fs.readFileSync(auditFile, 'utf8');
      check('audit-rotation-at-64mb-limit',
        rotated && freshSize < 4096 && freshText.includes('after-rotate'),
        'oversized audit file must rotate to .1 and new line must land in fresh file: archive=' + (fs.existsSync(archive) ? fs.statSync(archive).size : 'missing') + ' fresh=' + freshSize);
    } finally {
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      if (savedHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = savedHomeEnv;
      if (savedAudit === undefined) delete process.env.MCP_AUDIT_LOG; else process.env.MCP_AUDIT_LOG = savedAudit;
      cleanDir(isoHome);
    }
  }

  // —— 受信根集合成员断言（纯函数直驱；env 临时指向隔离临时目录，调用后恢复）——
  //   Git Bash 受信根集合须对称补入 scoop 与 chocolatey 根；pwsh 受信根集合须补入
  //   MSIX 的 App Execution Alias 存根位。导出未就位（修复前）时以守卫产出结构红线，
  //   不让 TypeError 崩掉整套件。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trust-roots-'));
    const savedLocal = process.env.LOCALAPPDATA;
    const savedData = process.env.ProgramData;
    try {
      process.env.LOCALAPPDATA = path.join(tmp, 'local');
      process.env.ProgramData = path.join(tmp, 'pdata');
      const norm = (p) => String(p).replace(/\//g, '\\').toLowerCase();
      const gbRoots = typeof governor.gitBashTrustedRoots === 'function' ? governor.gitBashTrustedRoots() : [];
      const pwRoots = typeof governor.pwshTrustedRoots === 'function' ? governor.pwshTrustedRoots() : [];
      check('gitbash-trusted-roots-include-scoop-chocolatey',
        gbRoots.includes(norm(path.join(tmp, 'local', 'scoop'))) && gbRoots.includes(norm(path.join(tmp, 'pdata', 'chocolatey'))),
        'gitBashTrustedRoots must include scoop+chocolatey roots symmetric with pwsh side: ' + JSON.stringify(gbRoots).slice(0, 300));
      check('pwsh-trusted-roots-include-windowsapps-alias',
        pwRoots.includes(norm(path.join(tmp, 'local', 'Microsoft', 'WindowsApps'))),
        'pwshTrustedRoots must include MSIX App Execution Alias stub dir: ' + JSON.stringify(pwRoots).slice(0, 300));
    } finally {
      if (savedLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocal;
      if (savedData === undefined) delete process.env.ProgramData; else process.env.ProgramData = savedData;
      cleanDir(tmp);
    }
  }

  // —— 管道段注入判定视图一致性：audit 白名单在 lowercase+去引号 视图上放行段
  //   （`git status | 'npm' test` 与 `git status | NPM test` 均命中 'npm test'），
  //   env 注入判定必须同视图——否则测试阶段子进程继承完整宿主 env
  //   （MCP_PROBE 哨兵出现在脚本输出即判失败）。测试段置尾保证脚本 stdout 可观测。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pipeenv-view-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'pipe-view-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('PROBE=' + String(process.env.MCP_PROBE))\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'pv-base']);
    // 引号形对子命令加引号（npm "test"）：命令名词加引号（"npm" test）在 COMSPEC 降级下
    //   会踩 npm.cmd 批处理定位失效（%~dp0 于带引号调用时失配 → npm-prefix.js 找不到），
    //   观测面不可达；子命令引号与命令名引号同为"原始 trim 段与 audit 去引号段分歧"形态
    //   （原始段 'npm "test"' 不命中测试键、视图段 'npm test' 命中），且 cmd/bash 语义通用，
    //   audit 的 quoteMask→dequote 视图同样剥除。
    const s = await runSession({ role: 'main', workdir: tmp, envExtra: { MCP_PROBE: '1' }, timeoutMs: 90000, actions: [
      { id: 1, exec: 'git status | npm "test"' },
      { id: 2, exec: 'git status | NPM test' },
    ] });
    const stdoutOf = (resp) => {
      const txt = String(resp?.content?.[0]?.text || '');
      return txt.split('--- [STDOUT] ---')[1] || '';
    };
    const o1 = stdoutOf(s.responses[1]);
    const o2 = stdoutOf(s.responses[2]);
    check('pipe-env-quoted-runner-name-sanitized',
      s.responses[1] && !s.responses[1].isError && o1.includes('PROBE=undefined') && !o1.includes('PROBE=1'),
      'quoted runner token (npm "test") must still get sanitized env: ' + o1.slice(0, 200));
    check('pipe-env-case-mixed-runner-sanitized',
      s.responses[2] && !s.responses[2].isError && o2.includes('PROBE=undefined') && !o2.includes('PROBE=1'),
      'mixed-case runner name (NPM test) must still get sanitized env: ' + o2.slice(0, 200));
    s.cleanup(); cleanDir(tmp);
  }

  // —— unittest 执行证据去假红：两提交分置两种全通过输出，各含一行触发零收集签名的
  //   "no tests ran for …" 日志——`Ran N tests`（N≥1）执行证据在场即不得判
  //   NO_TESTS_COLLECTED。变体一为无 OK 收尾真红形态（OK 缺席时旧证据族无匹配）；
  //   变体二为 OK 收尾现实形态（防 `ok\s+\S` 跨行误配语义回退的钉）。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-utev-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    // npm 头部回显脚本命令源——'Ran ' + '5 tests' 与 'no tests ' + 'ran' 动态拆分，
    //   签名与证据只在真实运行输出成形。
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'utev-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('Ran ' + '5 tests in 0.010s\\nskipped suite: no tests ' + 'ran for that module\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'utev-base']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'utev-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('Ran ' + '5 tests in 0.010s\\n\\nOK\\nskipped suite: no tests ' + 'ran for that module\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'utev-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-unittest-exec-evidence-not-false-red',
      rows.length === 2 && parsed.ok === true && rows.every((r) => r.failedSummary === 'PASS'),
      'Ran N tests (N>0) evidence must cancel the zero-collection verdict: ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— cargo 混合 workspace 去假红：同输出含 `running 0 tests` 零收集签名与
  //   `test result: ok` 执行证据——须保持 PASS。证据正则行首锚定，`test result: ok.
  //   N passed` 的计数在行中不命中既有 `\d+ passed` 分支（红态已实测复现）——
  //   `test result: ok` 分支在场才去假红。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-cargo-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    // npm 头部回显脚本命令源——'running ' + '0 tests' 与 'test result: ' + 'ok' 动态拆分。
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'cargo-emit-repo', private: true,
      scripts: { test: "node -e \"process.stdout.write('running ' + '0 tests\\n\\ntest result: ok. 0 passed; 0 failed;\\n\\nrunning ' + '3 tests\\ntest result: ' + 'ok. 3 passed; 0 failed;\\n'); process.exit(0)\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'cg-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'cg-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-cargo-form-not-false-red',
      rows.length === 2 && parsed.ok === true && rows.every((r) => r.failedSummary === 'PASS'),
      'cargo mixed workspace must stay PASS (signature + exec evidence): ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— 重复 --prefix 取最后合法值（npm/pnpm last-wins 语义）：
  //   `--prefix=. --prefix=packages/foo` 预检须读目标包 scripts.test，
  //   不得取首个 `.`（根无 scripts.test）误判 NO_TESTS_COLLECTED。——
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-verify-prefix2-'));
    const gR = (a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: tmp, encoding: 'utf8', env: fixtureGitEnv() });
    gR(['init', '-q']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'mono-root2', private: true }), 'utf8');
    fs.mkdirSync(path.join(tmp, 'packages', 'foo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'foo', 'package.json'),
      JSON.stringify({ name: 'foo', private: true, scripts: { test: "node -e \"process.stdout.write('foo-two-prefix-pass')\"" } }), 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'p2-base']);
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'B\n', 'utf8');
    gR(['add', '-A']); gR(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'p2-two']);
    const oid = String(gR(['rev-parse', 'HEAD~1']).stdout).trim();
    const oid2 = String(gR(['rev-parse', 'HEAD']).stdout).trim();
    const s = await runSession({ role: 'main', workdir: tmp, timeoutMs: 120000, actions: [
      { id: 1, tool: 'verify_commit_closure', args: { testCommand: 'npm test --prefix=. --prefix=packages/foo', revs: [oid, oid2] } },
    ] });
    const t = String(s.responses[1]?.content?.[0]?.text || '');
    let parsed = null; try { parsed = JSON.parse(t); } catch { /* 红态下为拒绝文本 */ }
    const rows = (parsed && parsed.results) || [];
    check('verify-duplicate-prefix-last-wins',
      rows.length === 2 && parsed.ok === true && rows.every((r) => r.failedSummary === 'PASS' && r.exitCode === 0),
      'repeated --prefix must take the last legal value (last-wins): ' + t.slice(0, 240));
    s.cleanup(); cleanDir(tmp);
  }

  // —— 审计轮转：rename 失败绝不吞旧代——桩令 renameSync 抛错、.1 预置旧代内容；
  //   轮转失败后旧归档内容仍完好，新行仍落原文件（契约：审计失败绝不中断主通道）。——
  {
    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-stub-'));
    const savedProfile = process.env.USERPROFILE;
    const savedHomeEnv = process.env.HOME;
    const savedAudit = process.env.MCP_AUDIT_LOG;
    const reqStub = createRequire(SERVER);
    let govStub;
    try {
      process.env.USERPROFILE = isoHome;
      process.env.HOME = isoHome;
      const resolvedStub = reqStub.resolve(SERVER);
      delete reqStub.cache[resolvedStub]; // 换新实例：KILO_USER_DIR/AUDIT_LOG_FILE 按隔离 HOME 冻结
      govStub = reqStub(SERVER);
      process.env.MCP_AUDIT_LOG = '1';
      const auditFile = govStub.AUDIT_LOG_FILE;
      const capBytes = 64 * 1024 * 1024;
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      fs.writeFileSync(auditFile, '');
      fs.truncateSync(auditFile, capBytes + 1); // 预置超限触发轮转检查
      const archive = auditFile + '.1';
      fs.writeFileSync(archive, 'OLD-ARCHIVE-GENERATION\n');
      const origRename = fs.renameSync;
      let renameCalls = 0;
      fs.renameSync = function stubbedRename() { renameCalls++; throw new Error('stub-rename-failure'); };
      try {
        govStub.appendAuditRecord({ event: 'regress-probe', probe: 'stub-survivor' });
      } finally {
        fs.renameSync = origRename;
      }
      const archiveText = fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8') : '';
      const freshText = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
      check('audit-rotation-rename-failure-keeps-old-generation',
        archiveText.includes('OLD-ARCHIVE-GENERATION') && freshText.includes('stub-survivor') && renameCalls >= 1,
        'rename failure must never delete the old archive: archive=' + JSON.stringify(archiveText.slice(0, 60)) + ' fresh=' + JSON.stringify(freshText.slice(0, 60)));
    } finally {
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      if (savedHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = savedHomeEnv;
      if (savedAudit === undefined) delete process.env.MCP_AUDIT_LOG; else process.env.MCP_AUDIT_LOG = savedAudit;
      cleanDir(isoHome);
    }
  }

  console.log(fail === 0 ? 'PLAN-GOVERNOR ALL OK' : 'PLAN-GOVERNOR FAILURES=' + fail);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
