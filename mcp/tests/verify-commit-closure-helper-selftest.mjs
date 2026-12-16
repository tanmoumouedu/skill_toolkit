// verify-commit-closure-helper-selftest.mjs — 隔离与执行原语契约单测。
// 断言从行为契约推导：lockfile 指纹变化可检出、reuse 建只读联接、超时杀树调用形态正确。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// GIT_* 清障（首次 spawnSync('git') 之前）：宿主残留的 GIT_DIR/GIT_INDEX_FILE 等会污染
//   夹具仓库的 git 语义；只清 GIT_ 前缀，其他环境变量不动。
// 夹具与宿主用户级 Git 配置的敌意隔离——GIT_CONFIG_GLOBAL 指向进程唯一空配置＋
//   GIT_CONFIG_NOSYSTEM=1，屏蔽系统/用户级配置（commit.gpgSign、core.hooksPath 外挂钩子、
//   签名等）；夹具 git 包装器统一经 fixtureGitEnv 与 -c core.hooksPath 空目录，
//   宿主配置与夹具互不影响（普通与定制宿主设置得到相同夹具结果）。
const fixtureGitEnv = (() => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-fixture-gitconfig-'));
  env.GIT_CONFIG_GLOBAL = path.join(cfgDir, 'empty');
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '', 'utf8');
  return env;
})();
const governor = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plan-governor.js'));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-helper-'));
try {
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}', 'utf8');
  const h1 = governor.verifyLockfileHash(root);
  check('verify-lockfile-hash-nonempty', h1.length > 0 && h1.includes('|'), h1.slice(0, 20));
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":4}', 'utf8');
  const h2 = governor.verifyLockfileHash(root);
  check('verify-lockfile-drift-detected', h1 !== h2, h1.slice(0, 12) + ' -> ' + h2.slice(0, 12));

  // reuse 依赖准备改为独立副本（原 verifyReuseHostModules 可写联接已移除，断言见下方 verify-deps-independent-copy）。

  // kill-tree：无 pid 显式失败；当前进程组不可用时不抛错（fail-soft）。
  check('verify-kill-tree-no-pid-failsoft', governor.verifyKillTree(null) === false, 'no pid must fail soft');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// —— verify_commit_closure 隔离与执行原语（range 展开 / 逐提交工作树 / 检出后哈希 / 独立依赖 / 异步测试）——
{
  const safe = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String(e && e.message) }; } };
  const safeAsync = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: String(e && e.message) }; } };
  const fixtureHooksDir = path.join(path.dirname(fixtureGitEnv.GIT_CONFIG_GLOBAL), 'hooks');
  fs.mkdirSync(fixtureHooksDir, { recursive: true });
  const git = (cwd, args) => spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'core.hooksPath=' + fixtureHooksDir, ...args], { cwd, encoding: 'utf8', env: fixtureGitEnv });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-closure-'));
  const hashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-hash-'));
  let verifyRoot = null;
  try {
    if (git(repo, ['init', '-q']).status !== 0) throw new Error('git init failed');
    const commit = (text, message) => {
      fs.writeFileSync(path.join(repo, 'package-lock.json'), text, 'utf8');
      if (git(repo, ['add', 'package-lock.json']).status !== 0) throw new Error('git add failed');
      if (git(repo, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', message]).status !== 0) throw new Error('git commit failed');
      return git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    };
    const emptyCommit = (message) => {
      if (git(repo, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', message]).status !== 0) throw new Error('empty commit failed');
    };
    const oid0 = commit('{"v":1}', 'base');
    const oid1 = commit('{"v":2}', 'c1');
    const oid2 = commit('{"v":3}', 'c2');
    const oid3 = commit('{"v":4}', 'c3');
    fs.writeFileSync(path.join(hashDir, 'package-lock.json'), '{"v":1}', 'utf8');
    const hashV1 = governor.verifyLockfileHash(hashDir);

    // range 两端允许 ref/OID，经 rev-list --reverse 展开为逐提交 OID；展开后 ≤15。
    const exp = safe(() => governor.expandVerifyTargets({ range: oid0 + '..' + oid3, workspace: repo }));
    check('verify-range-expands-and-caps', exp.ok === true && exp.value.ok === true && exp.value.baseline === oid0 && Array.isArray(exp.value.commitList) && exp.value.commitList.length === 3 && exp.value.commitList[0] === oid1 && exp.value.commitList[1] === oid2 && exp.value.commitList[2] === oid3, JSON.stringify(exp));

    // —— 红夹具：显式有效 baseRef 优先为基线；缺省回退 range 起点；非法形态结构化拒绝；revs 携 baseRef 互斥拒绝 ——
    // 契约：range 自身两端展开提交，baseRef 只选独立基线行；range=oid1..oid3（B..D）且 base=oid0（A）时
    // 提交清单须为 range 自身区间 oid2/oid3（C、D），不得含 range 起点 oid1（B），不得并入 base oid0（A）。
    const expBase = safe(() => governor.expandVerifyTargets({ range: oid1 + '..' + oid3, baseRef: oid0, workspace: repo }));
    check('verify-base-ref-override-preferred', expBase.ok === true && expBase.value.ok === true && expBase.value.baseline === oid0 && JSON.stringify(expBase.value.commitList) === JSON.stringify([oid2, oid3]), JSON.stringify(expBase));
    const expAbsent = safe(() => governor.expandVerifyTargets({ range: oid0 + '..' + oid3, workspace: repo }));
    check('verify-base-ref-absent-falls-back', expAbsent.ok === true && expAbsent.value.ok === true && expAbsent.value.baseline === oid0, JSON.stringify(expAbsent));
    const expInvalid = safe(() => governor.expandVerifyTargets({ range: oid0 + '..' + oid3, baseRef: '..x', workspace: repo }));
    check('verify-base-ref-invalid-rejected', expInvalid.ok === true && expInvalid.value.ok === false, JSON.stringify(expInvalid));
    const expRevsWithBase = safe(() => governor.expandVerifyTargets({ revs: [oid3], baseRef: oid1, workspace: repo }));
    check('verify-base-ref-revs-exclusive-rejected', expRevsWithBase.ok === true && expRevsWithBase.value.ok === false && String(expRevsWithBase.value.error).includes('baseRef'), JSON.stringify(expRevsWithBase));

    for (let i = 0; i < 13; i++) emptyCommit('cap' + i); // base 之后共 16 提交
    const capped = safe(() => governor.expandVerifyTargets({ range: oid0 + '..HEAD', workspace: repo }));
    check('verify-range-cap-15', capped.ok === true && capped.value.ok === false && String(capped.value.error).includes('越界'), JSON.stringify(capped));
    const capRevs = safe(() => governor.expandVerifyTargets({ revs: Array(16).fill('HEAD'), workspace: repo }));
    check('verify-revs-cap-15', capRevs.ok === true && capRevs.value.ok === false, JSON.stringify(capRevs));

    // Windows npm/pnpm 垫片经 node.exe + npm-cli.js argv 直跑。
    const lr = safe(() => governor.resolveTestLauncher('npm test'));
    if (process.platform === 'win32') check('verify-test-launcher-windows-argv', lr.ok === true && lr.value.exe === process.execPath && String(lr.value.argv[0]).endsWith('npm-cli.js') && lr.value.argv[1] === 'test', JSON.stringify(lr));
    else check('verify-test-launcher-windows-argv', lr.ok === true && lr.value.exe === 'npm' && lr.value.argv[0] === 'test', JSON.stringify(lr));

    // —— 红夹具：win32 下 pnpm 头绝不经裸 exe 返回（node 直跑真实 CLI 或 unavailable 结构化结果）——
    const lrp = safe(() => governor.resolveTestLauncher('pnpm test'));
    if (process.platform === 'win32') check('verify-pnpm-launcher-never-bare-exe', lrp.ok === true && (lrp.value.unavailable === true || (lrp.value.exe === process.execPath && fs.existsSync(String(lrp.value.argv[0])) && lrp.value.argv[1] === 'test')), JSON.stringify(lrp));
    // POSIX 分支双态对照经平台桩执行，任意宿主可达（原 else 裸名
    //   断言在任何装/未装 pnpm 的 POSIX 宿主上都必假红——实现命中实体时返回解析出的
    //   完整路径、未命中返回 unavailable，从不返回裸名 'pnpm'）。期望值由契约推导：
    //   有实体 → exe === 桩目录内 pnpm 的解析绝对路径（非裸名）；空 PATH → unavailable===true。
    {
      const savedPlatform = process.platform;
      const savedPath = process.env.PATH;
      const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-pnpm-stub-'));
      try {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        process.env.PATH = stubDir;
        const absent = governor.resolveTestLauncher('pnpm test');
        check('verify-posix-pnpm-unavailable', absent && absent.unavailable === true, JSON.stringify(absent));
        fs.writeFileSync(path.join(stubDir, 'pnpm'), '#!/bin/sh\nexit 0\n', 'utf8');
        const found = governor.resolveTestLauncher('pnpm test');
        check('verify-posix-pnpm-found-in-path', found && found.unavailable !== true
          && typeof found.exe === 'string' && path.isAbsolute(found.exe)
          && path.basename(found.exe) === 'pnpm'
          && path.resolve(path.dirname(found.exe)) === path.resolve(stubDir)
          && found.argv[0] === 'test', JSON.stringify(found));
      } finally {
        Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
        process.env.PATH = savedPath;
        fs.rmSync(stubDir, { recursive: true, force: true });
      }
    }
    // handler 拒绝分支单源（verifyLauncherDeny 契约：unavailable → verify-test-launcher-unavailable 稳定标识；正常 null）。
    const vld = typeof governor.verifyLauncherDeny === 'function' ? governor.verifyLauncherDeny : null;
    check('verify-launcher-deny-contract', vld !== null && String(vld({ unavailable: true, reason: 'pnpm-cli-not-resolved' }) || '').includes('verify-test-launcher-unavailable') && vld({ exe: 'node', argv: [] }) === null && vld({ unavailable: false }) === null, vld === null ? 'verifyLauncherDeny not exported' : 'contract mismatch');

    // —— 敌意配置夹具：模拟宿主用户级配置携带 gpgSign=true 与写哨兵的外挂 hooksPath，
    //   经夹具包装器（fixtureGitEnv 隔离）提交仍须成功且哨兵零触发——隔离层有独立判别力：
    //   修复前包装器不带 env 隔离，process.env.GIT_CONFIG_GLOBAL 直透敌意配置 → 提交失败＝真红。——
    {
      const hostileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-hostile-git-'));
      const sentinel = path.join(hostileDir, 'hook-fired');
      try {
        const hooksDir = path.join(hostileDir, 'hooks');
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.writeFileSync(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\ntouch "' + sentinel.replace(/\\/g, '/') + '"\nexit 0\n', 'utf8');
        const hostileConfig = path.join(hostileDir, 'hostile');
        fs.writeFileSync(hostileConfig, '[commit]\n\tgpgSign = true\n[core]\n\thooksPath = ' + hooksDir.replace(/\\/g, '/') + '\n', 'utf8');
        process.env.GIT_CONFIG_GLOBAL = hostileConfig;
        process.env.GIT_CONFIG_NOSYSTEM = '1';
        try {
          const probeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-hostile-repo-'));
          try {
            if (git(probeRepo, ['init', '-q']).status !== 0) throw new Error('init failed');
            fs.writeFileSync(path.join(probeRepo, 'package-lock.json'), '{"v":1}', 'utf8');
            if (git(probeRepo, ['add', 'package-lock.json']).status !== 0) throw new Error('add failed');
            const c = git(probeRepo, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'hostile']);
            check('verify-hostile-user-config-cannot-break-fixture', c.status === 0 && !fs.existsSync(sentinel),
              'status=' + c.status + ' sentinel=' + fs.existsSync(sentinel) + ' err=' + String(c.stderr || '').slice(0, 120));
          } finally { fs.rmSync(probeRepo, { recursive: true, force: true }); }
        } finally { delete process.env.GIT_CONFIG_GLOBAL; delete process.env.GIT_CONFIG_NOSYSTEM; }
      } finally { fs.rmSync(hostileDir, { recursive: true, force: true }); }
    }


    // reuse 用独立副本，绝不建指回宿主 node_modules 的可写链接。
    const modsHost = path.join(repo, 'node_modules', 'pkg');
    fs.mkdirSync(modsHost, { recursive: true });
    fs.writeFileSync(path.join(modsHost, 'index.js'), 'x', 'utf8');
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-deps-'));
    const dep = safe(() => governor.prepareVerifyDeps(repo, dest, 'reuse'));
    const depPath = path.join(dest, 'node_modules');
    check('verify-deps-independent-copy', dep.ok === true && dep.value.ok === true && fs.existsSync(depPath) && fs.lstatSync(depPath).isSymbolicLink() === false && fs.readFileSync(path.join(depPath, 'pkg', 'index.js'), 'utf8') === 'x', JSON.stringify(dep));
    fs.rmSync(dest, { recursive: true, force: true });

    // —— 红夹具：link_strict 锁文件匹配时同样走独立复制（不再早退成功致验证目录无依赖可跑）——
    const destLs = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-deps-ls-'));
    try {
      const depLs = safe(() => governor.prepareVerifyDeps(repo, destLs, 'link_strict'));
      const depLsPath = path.join(destLs, 'node_modules');
      check('verify-link-strict-matched-commit-gets-deps', depLs.ok === true && depLs.value.ok === true && fs.existsSync(depLsPath) && fs.lstatSync(depLsPath).isSymbolicLink() === false && fs.readFileSync(path.join(depLsPath, 'pkg', 'index.js'), 'utf8') === 'x', JSON.stringify(depLs));
    } finally { fs.rmSync(destLs, { recursive: true, force: true }); }

    // —— 1355：宿主 env GIT_* 注入不得劫持验证 git 操作对象（sanitizedGitEnv 剥离）——
    {
      const poisonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-poison-repo-'));
      try {
        if (git(poisonRepo, ['init', '-q']).status !== 0) throw new Error('init failed');
        fs.writeFileSync(path.join(poisonRepo, 'f1.txt'), '1', 'utf8');
        if (git(poisonRepo, ['add', '.']).status !== 0) throw new Error('add failed');
        if (git(poisonRepo, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'c1']).status !== 0) throw new Error('commit1 failed');
        fs.writeFileSync(path.join(poisonRepo, 'f2.txt'), '2', 'utf8');
        if (git(poisonRepo, ['add', '.']).status !== 0) throw new Error('add2 failed');
        if (git(poisonRepo, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'c2']).status !== 0) throw new Error('commit2 failed');
        const saved = {};
        for (const k of ['GIT_DIR', 'GIT_WORK_TREE']) { saved[k] = process.env[k]; process.env[k] = path.join(os.tmpdir(), 'verify-poison-gitdir-' + process.pid); }
        try {
          const sanitized = safe(() => governor.sanitizedGitEnv());
          check('verify-git-env-sanitized-strips-git-vars',
            sanitized.ok === true && Object.keys(sanitized.value).every((k) => !k.startsWith('GIT_') || k === 'GIT_CONFIG_NOSYSTEM' || k === 'GIT_CONFIG_GLOBAL')
              && sanitized.value.GIT_CONFIG_NOSYSTEM === '1',
            JSON.stringify(sanitized.ok ? Object.keys(sanitized.value).filter((k) => k.startsWith('GIT_')) : sanitized));
          const expanded = safe(() => governor.expandVerifyTargets({ range: 'HEAD~1..HEAD', workspace: poisonRepo }));
          check('verify-rev-list-ignores-host-git-dir', expanded.ok === true && expanded.value.ok === true, JSON.stringify(expanded));
        } finally {
          for (const k of ['GIT_DIR', 'GIT_WORK_TREE']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
        }
      } finally { fs.rmSync(poisonRepo, { recursive: true, force: true }); }
    }

    // —— 1358：workspace 链接包不得物化当前源码进旧提交验证目录（重建指检出树/缺席拒绝复用）——
    {
      const wsRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ws-repo-'));
      try {
        if (git(wsRepo, ['init', '-q']).status !== 0) throw new Error('init failed');
        fs.mkdirSync(path.join(wsRepo, 'mypkg'), { recursive: true });
        fs.writeFileSync(path.join(wsRepo, 'mypkg', 'index.js'), 'HOST-CURRENT-SOURCE', 'utf8');
        fs.mkdirSync(path.join(wsRepo, 'node_modules'), { recursive: true });
        fs.mkdirSync(path.join(wsRepo, 'node_modules', 'plainpkg'), { recursive: true });
        fs.writeFileSync(path.join(wsRepo, 'node_modules', 'plainpkg', 'index.js'), 'plain', 'utf8');
        let made = false;
        try { fs.symlinkSync(path.join(wsRepo, 'mypkg'), path.join(wsRepo, 'node_modules', 'mypkg'), process.platform === 'win32' ? 'junction' : 'dir'); made = true; } catch { /* 无权限 */ }
        if (!made) { console.log('SKIP verify-ws-link-rebuild (symlink unsupported)'); }
        else {
          const destW = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ws-dest-'));
          try {
            fs.mkdirSync(path.join(destW, 'mypkg'), { recursive: true });
            fs.writeFileSync(path.join(destW, 'mypkg', 'index.js'), 'CHECKOUT-BYTES', 'utf8');
            const depW = safe(() => governor.prepareVerifyDeps(wsRepo, destW));
            const linked = path.join(destW, 'node_modules', 'mypkg');
            check('verify-ws-link-rebuilt-to-checkout',
              depW.ok === true && depW.value.ok === true && fs.lstatSync(linked).isSymbolicLink() === true
                && fs.readFileSync(path.join(linked, 'index.js'), 'utf8') === 'CHECKOUT-BYTES'
                && fs.readFileSync(path.join(destW, 'node_modules', 'plainpkg', 'index.js'), 'utf8') === 'plain',
              JSON.stringify(depW));
          } finally { fs.rmSync(destW, { recursive: true, force: true }); }
          const destX = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ws-destx-'));
          try {
            const depX = safe(() => governor.prepareVerifyDeps(wsRepo, destX));
            check('verify-ws-link-missing-in-checkout-refused',
              depX.ok === true && depX.value.ok === false && String((depX.value && depX.value.reason) || '').startsWith('workspace-package-not-in-checkout'),
              JSON.stringify(depX));
          } finally { fs.rmSync(destX, { recursive: true, force: true }); }
        }
      } finally { fs.rmSync(wsRepo, { recursive: true, force: true }); }
    }


    // 断言后收敛清理：杀树并轮询至 ESRCH，替代原先固定 2300ms 盲等。
    //   定义前置：杀树断言的 finally 兜底复用本函数。
    const reapPidBounded = async (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return;
      try { governor.verifyKillTree(pid); } catch { /* 清理尽力而为 */ }
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        try { process.kill(pid, 0); } catch (e) { if (e && e.code === 'ESRCH') return; }
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // 异步 spawn + 超时杀整棵进程树，close 收敛不悬挂。
    const okRun = await safeAsync(() => governor.runTestDetached(process.execPath, ['-e', 'process.exit(0)'], { cwd: repo, timeoutMs: 5000 }));
    check('verify-test-detached-exit-zero', okRun.ok === true && okRun.value.status === 0 && okRun.value.timedOut === false, JSON.stringify(okRun));

    // 杀「树」语义证明——原形态被杀的是直接子进程本身，孙进程存活不可见。
    //   子进程 spawn 一个 60s 睡眠孙进程（stdio ignore），经 stdout 打 GRAND 标记＋
    //   marker 文件落 gcPid（runTestDetached 的 stdout 仅经结算结果可见，标记文件是
    //   超时前取 pid 的唯一有界观测通道）；测试以有界轮询（< timeoutMs）取得 gcPid，
    //   再等 timedOut 结算，随后有界轮询 process.kill(gcPid,0) 至 ESRCH 断言孙进程已死。
    //   实现依据：win32 taskkill /T /F 沿父 PID 树清杀；POSIX detached 进程组 kill(-pid)
    //   连坐孙进程——仅杀直接子进程的假实现必然 gcDead=false 判红。
    {
      const gcMarker = path.join(os.tmpdir(), 'verify-gc-marker-' + process.pid + '-' + Date.now() + '.txt');
      let gcPid = null;
      let gcDead = false;
      let slowPromise = null;
      try {
        const childScript = [
          "const { spawn } = require('node:child_process');",
          "const fsx = require('node:fs');",
          "const gc = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });",
          "console.log('GRAND ' + gc.pid);",
          "fsx.writeFileSync(" + JSON.stringify(gcMarker) + ", String(gc.pid));",
          "setTimeout(function(){}, 60000);",
        ].join('\n');
        slowPromise = governor.runTestDetached(process.execPath, ['-e', childScript], { cwd: repo, timeoutMs: 4000 });
        // 有界轮询等 GRAND marker（3s < timeoutMs 4s，确保树杀发生前已取得 pid）
        const gcDeadline = Date.now() + 3000;
        while (Date.now() < gcDeadline && gcPid === null) {
          try { const t = fs.readFileSync(gcMarker, 'utf8').trim(); if (/^\d+$/.test(t)) gcPid = Number(t); } catch { /* 尚未落盘 */ }
          if (gcPid === null) await new Promise((r) => setTimeout(r, 20));
        }
        const slow = await safeAsync(() => slowPromise);
        slowPromise = null;
        const settle = slow.ok ? slow.value : null;
        if (gcPid !== null) {
          // 有界轮询孙进程死透：process.kill(pid,0) 至 ESRCH
          const deadDeadline = Date.now() + 3000;
          while (Date.now() < deadDeadline) {
            let alive = false;
            try { process.kill(gcPid, 0); alive = true; } catch (e) { if (e && e.code === 'ESRCH') alive = false; else alive = true; }
            if (!alive) { gcDead = true; break; }
            await new Promise((r) => setTimeout(r, 25));
          }
        }
        check('verify-timeout-kills-tree',
          gcPid !== null && slow.ok === true && slow.value.timedOut === true && slow.value.status !== 0 && gcDead === true,
          JSON.stringify({ gcPid, gcDead, settle: settle ? { timedOut: settle.timedOut, status: settle.status } : slow }));
      } finally {
        try { fs.rmSync(gcMarker, { force: true }); } catch { /* 清理失败不阻断 */ }
        if (slowPromise) await safeAsync(() => slowPromise); // 异常路径下仍收结算，防子进程无人认领
        if (gcPid !== null) await reapPidBounded(gcPid); // 兜底：孙进程未死则显式回收
      }
    }

    // —— 红夹具：分离测试进程 env 白名单保留制（服务端敏感变量绝不泄漏进测试子进程）——
    process.env.MCP_SECRET_CANARY = 'canary-mcp';
    process.env.GOV_SECRET_CANARY = 'canary-gov';
    try {
      const envRun = await safeAsync(() => governor.runTestDetached(process.execPath, ['-e', 'console.log(JSON.stringify(Object.keys(process.env)))'], { cwd: repo, timeoutMs: 15000 }));
      check('verify-test-detached-env-sanitized', envRun.ok === true && envRun.value.status === 0 && !String(envRun.value.stdout).includes('MCP_SECRET_CANARY') && !String(envRun.value.stdout).includes('GOV_SECRET_CANARY'), JSON.stringify({ ok: envRun.ok, status: envRun.value && envRun.value.status, leak: /CANARY/.test(String(envRun.value && envRun.value.stdout)) }));
      check('verify-test-detached-keeps-path', envRun.ok === true && /"Path"|"PATH"/.test(String(envRun.value.stdout)) && (process.platform !== 'win32' || /"PATHEXT"|"USERPROFILE"|"SystemRoot"/.test(String(envRun.value.stdout))), JSON.stringify(envRun.ok ? { hasPath: /"Path"|"PATH"/.test(String(envRun.value.stdout)) } : envRun));
    } finally { delete process.env.MCP_SECRET_CANARY; delete process.env.GOV_SECRET_CANARY; }

    // —— 红夹具：杀树未收敛时 promise 必须有界 settle（注入 killTree 桩恒 false，禁真实不可杀进程；
    //   桩仅记录 pid 不杀进程，清理推迟到断言之后）——
    let boundedPid = null;
    const bounded = await safeAsync(() => Promise.race([
      governor.runTestDetached(process.execPath, ['-e', 'setTimeout(function(){process.exit(0)},2000)'], { cwd: repo, timeoutMs: 300, killGraceMs: 200, killTree: (pid) => { boundedPid = pid; return false; } }),
      new Promise((res) => setTimeout(() => res('NEVER_SETTLED'), 6000)),
    ]));
    check('verify-timeout-unkillable-bounded-settle', bounded.ok === true && bounded.value !== 'NEVER_SETTLED' && bounded.value.timedOut === true && bounded.value.status === null && String(bounded.value.stderr).includes('[verify-timeout-settle]'), JSON.stringify(bounded));
    await reapPidBounded(boundedPid);

    // killTree 有界 settle：报告成功（但 close 不到）时仍必须有界 settle，不得无界悬挂。
    let killSuccessPid = null;
    const killSaysSuccess = await safeAsync(() => Promise.race([
      governor.runTestDetached(process.execPath, ['-e', 'setTimeout(function(){process.exit(0)},2000)'], { cwd: repo, timeoutMs: 300, killGraceMs: 200, killTree: (pid) => { killSuccessPid = pid; return true; } }),
      new Promise((res) => setTimeout(() => res('NEVER_SETTLED'), 6000)),
    ]));
    check('verify-kill-reported-close-never-settles-bounded', killSaysSuccess.ok === true && killSaysSuccess.value !== 'NEVER_SETTLED' && killSaysSuccess.value.timedOut === true && killSaysSuccess.value.status === null, JSON.stringify(killSaysSuccess));
    await reapPidBounded(killSuccessPid);


    // 逐提交独立工作树 + 检出后锁文件哈希（link_strict 漂移阻断该提交，非全 true 硬编码）。
    verifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-root-'));
    const testExe = process.execPath, testArgs = ['-e', 'process.exit(0)'];
    const runOpts = (rev) => ({ rev, workspace: repo, verifyRoot, testExe, testArgs, depMode: 'link_strict', hostHash: hashV1, retainLogs: false });
    const oneA = await safeAsync(() => governor.runVerifyOne(runOpts(oid0)));
    const oneC = await safeAsync(() => governor.runVerifyOne(runOpts(oid3)));
    check('verify-lockfile-match-after-checkout', oneA.ok === true && oneC.ok === true && oneA.value.lockfileMatch === true && oneA.value.exitCode === 0 && oneC.value.lockfileMatch === false && String(oneC.value.failedSummary).includes('LOCKFILE_DRIFT_BLOCKED'), JSON.stringify({ oneA, oneC }));

    // —— 红夹具：日志写失败不得污染裁决字段——测试退出码 0 且日志设施故障时，
    //   failedSummary 必须保持 'PASS'（裁决判定 `=== 'PASS'` 的消费语义），
    //   故障以独立字段 logWriteFailed === true 表达。
    {
      const origWrite = fs.writeFileSync;
      fs.writeFileSync = function (p, ...rest) {
        if (typeof p === 'string' && p.includes(path.join('logs', ''))) throw new Error('ENOSPC injected');
        return origWrite.call(this, p, ...rest);
      };
      let rowLog = null;
      try {
        const rLog = await safeAsync(() => governor.runVerifyOne({ ...runOpts(oid0), retainLogs: true }));
        rowLog = rLog.ok ? rLog.value : null;
      } finally { fs.writeFileSync = origWrite; }
      check('verify-log-failure-independent-field', rowLog !== null && rowLog.failedSummary === 'PASS' && rowLog.logWriteFailed === true, JSON.stringify(rowLog));
    }

    const origMk = fs.mkdtempSync;
    const seenDirs = [];
    fs.mkdtempSync = function (...args) { const d = origMk.apply(this, args); seenDirs.push(d); return d; };
    try {
      const a = await safeAsync(() => governor.runVerifyOne(runOpts(oid1)));
      const b = await safeAsync(() => governor.runVerifyOne(runOpts(oid2)));
      check('verify-per-commit-fresh-worktree', a.ok === true && b.ok === true && seenDirs.length === 2 && seenDirs[0] !== seenDirs[1], JSON.stringify(seenDirs));
    } finally { fs.mkdtempSync = origMk; }
  } finally {
    if (verifyRoot) fs.rmSync(verifyRoot, { recursive: true, force: true });
    fs.rmSync(hashDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 契约：workspace 链接按「链接目标相对路径」在检出树重建（monorepo node_modules/@scope/pkg → packages/lib），
// 不再按链接名拼接；.bin 中指向 workspace 源码的符号链接同等映射；.cache 仍跳过。
{
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-wsdep-host-'));
  const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-wsdep-checkout-'));
  const mklink = (target, linkPath) => {
    try { fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir'); return true; }
    catch { try { fs.symlinkSync(target, linkPath); return true; } catch { return false; } }
  };
  let made;
  try {
    fs.mkdirSync(path.join(host, 'packages', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(host, 'packages', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(host, 'node_modules', '@scope'), { recursive: true });
    fs.mkdirSync(path.join(host, 'node_modules', '.bin'), { recursive: true });
    fs.mkdirSync(path.join(host, 'node_modules', '.cache'), { recursive: true });
    fs.writeFileSync(path.join(host, 'node_modules', '.cache', 'keep.txt'), 'x', 'utf8');
    made = mklink(path.join(host, 'packages', 'lib'), path.join(host, 'node_modules', '@scope', 'pkg'))
      && mklink(path.join(host, 'packages', 'cli'), path.join(host, 'node_modules', '.bin', 'cli'));
    fs.mkdirSync(path.join(verifyDir, 'packages', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(verifyDir, 'packages', 'cli'), { recursive: true });
    if (!made) { console.log('SKIP verify-wslinks-target-relative-rebuild (symlink unsupported)'); }
    else {
      const r = governor.prepareVerifyDeps(host, verifyDir);
      const resolvesTo = (rel, targetRel) => {
        try { return fs.realpathSync(path.join(verifyDir, 'node_modules', rel)) === fs.realpathSync(path.join(verifyDir, targetRel)); }
        catch { return false; }
      };
      check('verify-wslinks-monorepo-target-relative', r.ok === true && resolvesTo('@scope/pkg', 'packages/lib'), JSON.stringify(r));
      check('verify-wslinks-bin-mapped', resolvesTo('.bin/cli', 'packages/cli'), 'B3: .bin symlink into workspace source must be mapped like other workspace links');
    }
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
    fs.rmSync(verifyDir, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? 'VERIFY-HELPER-SELFTEST ALL OK' : 'VERIFY-HELPER-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
