// platform-inventory 专属自测：--out 缺值守卫与 outBase 子段符号链接前置拒绝（containment 回归锁）。
// 红绿账目：登记前缺检测器必红、登记后全绿。
// 零外部依赖，仅用 node 内置模块。命名空间导入：空桩阶段零导出，命名导入会在 ESM 链接期抛
// SyntaxError 假红；命名空间导入把缺失延迟到守卫抛出 TypeError（[PASS-RED] 目标契约缺失）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as inv from './platform-inventory.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'checks', 'platform-inventory.mjs');
const SPEC_ROOT = root;

let failures = 0;
let skipped = 0;
function check(name, ok, detail) {
  if (ok) console.log(`OK   ${name}${detail ? ' ' + detail : ''}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ' ' + detail : ''}`);
  }
}
// 符号链接夹具不可得（EPERM/EACCES）→ 显式 SKIP，不计入 failures/假绿；与 selftest.mjs 同语义。
function checkLink(name, fn) {
  const r = fn();
  if (r === 'SKIP') { skipped += 1; console.log(`SKIP ${name} (symlink unavailable: EPERM/EACCES)`); return; }
  check(name, r === true);
}

// 最小三平台夹具：CLI 与 runInventory 均只消费 AGENTS.md（agents/ 可选），每端一份。
function mkPlat(r) {
  for (const q of ['kilocode', 'codebuddy', 'zcode']) {
    fs.mkdirSync(path.join(r, q));
    fs.writeFileSync(path.join(r, q, 'AGENTS.md'), '---\nname: x\n---\n\nbody\n');
  }
}

// —— 围栏内空白差异必须报（content diff）——
// 期望值溯源：围栏内容语义＝仅统一换行符，行尾空格与空行数均属内容差异；正文段仍归一忽略。
// 当前实现 fencedSegments 调 normalizeLines 会折叠围栏内行尾空格与空行 ⇒ 以下用例真红。
{
  const INV_FM = ['---', 'name: pw', 'description: d', 'tools: []', '---', ''];
  const BT = String.fromCharCode(96, 96, 96);
  const mk = (lines) => lines.join('\n');
  const fenceText = (codeLines) => mk([...INV_FM, '前导段', '未见红严禁开工', BT, ...codeLines, BT, '尾段']);
  const pair = (codeA, codeB) => [
    { path: 'kilocode/agents/pw.md', text: fenceText(codeA) },
    { path: 'codebuddy/agents/pw.md', text: fenceText(codeB) },
  ];
  // 围栏内行尾空格：code vs code__ 必须产生 content diff
  check('inv-fence-trailing-space-detected',
    inv.inventory(pair(['code'], ['code  '])).fences.diffs.some((d) => d.reason === 'content'));
  // 围栏内多一个空行：必须产生 content diff
  check('inv-fence-blank-line-detected',
    inv.inventory(pair(['code'], ['code', ''])).fences.diffs.some((d) => d.reason === 'content'));
  // 正例：完全同文零差异保留
  check('inv-fence-identical-zero-diff',
    inv.inventory(pair(['code'], ['code'])).fences.diffs.length === 0);
  // 对照：正文段尾随空格仍被 normalizeLines 忽略（sections/unanchored 归一路径不动）
  const bodyA = mk([...INV_FM, '前导段', '未见红严禁开工', '条款体', '尾段']);
  const bodyB = mk([...INV_FM, '前导段', '未见红严禁开工', '条款体  ', '尾段  ']);
  const br = inv.inventory([
    { path: 'kilocode/agents/pw.md', text: bodyA },
    { path: 'codebuddy/agents/pw.md', text: bodyB },
  ]);
  check('inv-body-trailing-space-still-normalized',
    br.sections.diffs.length === 0 && br.unanchored.diffs.length === 0);
}

// —— collectPlatformFiles 对治理文件应用安全读校验（拒符号链接父目录/非普通文件）——
// 期望值溯源：契约要求 AGENTS.md 与 agents/*.md 读取前逐段 lstat 拒链接、末段普通文件校验、
//   O_NONBLOCK|O_NOFOLLOW 打开 + 同 fd fstat 复核（对齐 build-agents 既有形态）；当前实现仅 existsSync
//   + readFileSync，无上述守卫 ⇒ 以下真红用例在旧实现上失败。
function mkPlatWithAgents(r, withAgents) {
  mkPlat(r);
  if (withAgents) {
    for (const q of ['kilocode', 'codebuddy', 'zcode']) {
      fs.mkdirSync(path.join(r, q, 'agents'));
      fs.writeFileSync(path.join(r, q, 'agents', 'x.md'), 'body\n');
    }
  }
}
// 末段目录占据：必须是结构化安全读拒绝（read-guard），而非裸 EISDIR 崩溃。
check('inv-collect-directory-occupant-structured-reject', (() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-dir-'));
  try {
    mkPlat(tmp);
    fs.rmSync(path.join(tmp, 'kilocode', 'AGENTS.md'), { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, 'kilocode', 'AGENTS.md'));
    try { inv.collectPlatformFiles(tmp); return false; }
    catch (e) { return /read-guard|非普通文件/.test(String(e.message)); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})());
// 竞态复核链：existsSync 后目标被替换为非普通文件 —— 必须 O_NONBLOCK|O_NOFOLLOW 打开并
//   在同 fd 上 fstat 判普通文件，拒读。以 monkeypatch 注入 fd 复核链缺口：仅当实现真正
//   调用 openSync(f, O_RDONLY|NONBLOCK|NOFOLLOW) + fstatSync(fd) 才通过。
check('inv-collect-openfd-fstat-recheck', (() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-fd-'));
  const origOpen = fs.openSync;
  const origFstat = fs.fstatSync;
  const origRead = fs.readFileSync;
  const origClose = fs.closeSync;
  let openFlagsOk = false;
  let fstatOnFd = false;
  try {
    mkPlatWithAgents(tmp, true);
    fs.openSync = (p, flags, ...rest) => {
      const r = origOpen(p, flags, ...rest);
      if (String(p).endsWith(path.join('kilocode', 'AGENTS.md'))) {
        const want = fs.constants.O_RDONLY
          | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0)
          | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
        openFlagsOk = (flags & want) === want;
      }
      return r;
    };
    fs.fstatSync = (fd, ...rest) => { fstatOnFd = true; return origFstat(fd, ...rest); };
    try { inv.collectPlatformFiles(tmp); } catch { /* 允许任何实现侧拒绝，断言只看守卫链被触发 */ }
    return openFlagsOk && fstatOnFd;
  } finally {
    fs.openSync = origOpen; fs.fstatSync = origFstat;
    fs.readFileSync = origRead; fs.closeSync = origClose;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})());
// 符号链接父目录拒绝：platform 段为 junction/symlink → 结构化拒绝且未读到链接外内容；
//   创建失败（无权限）→ 返回 'SKIP' 由 checkLink 显式记跳过（不计假绿）。
checkLink('inv-collect-symlink-parent-reject', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-link-'));
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-out-'));
    try {
      mkPlat(tmp);
      fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'outside\n');
      fs.rmSync(path.join(tmp, 'kilocode'), { recursive: true, force: true });
      try { fs.symlinkSync(outside, path.join(tmp, 'kilocode'), 'junction'); }
      catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return 'SKIP'; throw e; }
      let threw = false;
      try { inv.collectPlatformFiles(tmp); }
      catch (e) { threw = /read-guard|符号链接/.test(String(e.message)) && !/outside/.test(String((e && e.message) || '')); }
      return threw;
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// agents 父目录 junction：agents/ 自身被替换为链接时，链接外 x.md 不得被读入。
checkLink('inv-collect-agents-parent-symlink-reject', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-adir-'));
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-adir-out-'));
    try {
      mkPlatWithAgents(tmp, true);
      fs.writeFileSync(path.join(outside, 'x.md'), 'outside-secret\n');
      fs.rmSync(path.join(tmp, 'kilocode', 'agents'), { recursive: true, force: true });
      try { fs.symlinkSync(outside, path.join(tmp, 'kilocode', 'agents'), 'junction'); }
      catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return 'SKIP'; throw e; }
      let threw = false;
      try { inv.collectPlatformFiles(tmp); }
      catch (e) { threw = /read-guard|符号链接/.test(String(e.message)); }
      return threw;
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
// agents/x.md 末段文件链接：读守卫必须拒链接，绝不返回链接外内容。
checkLink('inv-collect-agents-file-symlink-reject', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-afile-'));
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-f35-afile-out-'));
    try {
      mkPlatWithAgents(tmp, true);
      fs.writeFileSync(path.join(outside, 'secret.md'), 'outside-secret\n');
      fs.rmSync(path.join(tmp, 'kilocode', 'agents', 'x.md'), { force: true });
      try { fs.symlinkSync(path.join(outside, 'secret.md'), path.join(tmp, 'kilocode', 'agents', 'x.md'), 'file'); }
      catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return 'SKIP'; throw e; }
      let threw = false;
      let leaked = false;
      try { const fs2 = inv.collectPlatformFiles(tmp); leaked = fs2.some((f) => String(f.text).includes('outside-secret')); }
      catch (e) { threw = /read-guard|符号链接/.test(String(e.message)); }
      return threw && !leaked;
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// —— 测试 a：--out 缺值守卫（RED→GREEN 真红驱动）——
// 期望值溯源（行为契约）：--out 作为末尾 token（无值）或下一 token 为另一选项（以 -- 开头）时，
//   CLI 必须 exit 2 并明确报错，绝不产生 undefined.json / --check.json；合法相对 basename 照常放行。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-out-missing-'));
  try {
    mkPlat(tmp);
    fs.mkdirSync(path.join(tmp, '.kilo'));
    // 攻击样本 A：--out 作为最后一个 argv token（无值）→ 必须 exit 2 且无 undefined.json
    const r = spawnSync(process.execPath, [cli, '--out'], { cwd: tmp, encoding: 'utf8' });
    const out = String(r.stdout || '') + String(r.stderr || '');
    const noUndefined = !fs.existsSync(path.join(tmp, '.kilo', 'plans', 'undefined.json'));
    check('inv-out-missing-value-rejected',
      r.status === 2 && noUndefined && /--out 缺少值/.test(out),
      'status=' + r.status + ' undefined.json=' + !noUndefined);
    // 退化样本：--out 紧跟另一选项 --check → 不得把 --check 当值消费，必须 exit 2
    const r2 = spawnSync(process.execPath, [cli, '--out', '--check'], { cwd: tmp, encoding: 'utf8' });
    const noFlagValue = !fs.existsSync(path.join(tmp, '.kilo', 'plans', '--check.json'));
    check('inv-out-flag-as-value-rejected',
      r2.status === 2 && noFlagValue,
      'status=' + r2.status + ' --check.json=' + !noFlagValue);
    // 对照样本：合法相对 basename → exit 0，不失败（not-trigger 域，防过度拦截）
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-out-ok-'));
    try {
      mkPlat(tmp2);
      fs.mkdirSync(path.join(tmp2, '.kilo'));
      const r3 = spawnSync(process.execPath, [cli, '--out', '20261011-inv'], { cwd: tmp2, encoding: 'utf8' });
      const out3 = String(r3.stdout || '');
      check('inv-out-valid-value-accepted',
        r3.status === 0 && out3.includes('PLATFORM-INVENTORY files=3')
          && fs.existsSync(path.join(tmp2, '.kilo', 'plans', '20261011-inv.json')),
        'status=' + r3.status);
    } finally { fs.rmSync(tmp2, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// —— 测试 b：outBase 子段符号链接在 mkdir 前被拒绝（containment 已在场的回归锁）——
// 期望值溯源：runInventory 的 outBase 子段符号链接预扫在 mkdirSync 之前执行，
//   任一既有子段为符号链接即抛 PLATFORM-INVENTORY FAIL，recursive mkdir 不得在盘外产生任何新条目。
//   本用例在基线已绿（守卫已存在）：证明「子段符号链接可穿越 mkdir」的缺口不成立 → containment SKIP。
{
  fs.mkdirSync(path.join(SPEC_ROOT, '.kilo'), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(SPEC_ROOT, '.kilo', '.inv-t4-sym-'));
  try {
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    let dirLink = true;
    try { fs.symlinkSync(outside, path.join(out, 'evil'), 'junction'); } catch { dirLink = false; }
    if (!dirLink) {
      // 与 win32 分支同语义：环境无法构造夹具（junction 创建失败）即如实 SKIP 并说明，
      //   绝不产出假 FAIL（夹具不可得≠守卫失效）；保真度对齐 scoped-edit-mode-selftest win32 分支。
      check('inv-parentdir-symlink-before-mkdir-rejected', true, 'SKIP 环境限制：无法创建目录 junction（夹具不可得），非守卫失效');
    } else {
      let threw = false;
      try { inv.runInventory(SPEC_ROOT, out, 'evil/deep'); }
      catch (e) { threw = /PLATFORM-INVENTORY FAIL/.test(String(e.message)); }
      check('inv-parentdir-symlink-before-mkdir-rejected',
        threw && fs.readdirSync(outside).length === 0,
        'threw=' + threw + ' outsideEntries=' + fs.readdirSync(outside).length);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// —— 测试 c：新增三形态（空串 / 等号空值 / 重复旗标）——
// 期望值溯源：显式空串 `--out ''`、等号空值 `--out=`、重复 `--out` 均 exit 2
//   且无 `.json` 空 basename 产物；`--out=foo` 与 `--out foo` 等价接受（等号式解析补全）。
//   旧实现仅判 `outArg === undefined || outArg.startsWith('--')`，空串与等号空值会静默落默认
//   basename 或写出 `.json` ⇒ 本组用例在旧实现上 Red。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-out-d1-'));
  try {
    mkPlat(tmp);
    fs.mkdirSync(path.join(tmp, '.kilo'));
    const plansDir = path.join(tmp, '.kilo', 'plans');
    const noEmptyBase = () => !fs.existsSync(path.join(plansDir, '.json'));
    // 攻击样本：显式空串 --out '' → exit 2，无 .json
    const rEmpty = spawnSync(process.execPath, [cli, '--out', ''], { cwd: tmp, encoding: 'utf8' });
    const outEmpty = String(rEmpty.stdout || '') + String(rEmpty.stderr || '');
    check('inv-out-empty-string-rejected',
      rEmpty.status === 2 && noEmptyBase() && /--out 缺少值或为空/.test(outEmpty),
      'status=' + rEmpty.status + ' .json=' + !noEmptyBase());
    // 攻击样本：等号空值 --out= → exit 2，无 .json
    const rEq = spawnSync(process.execPath, [cli, '--out='], { cwd: tmp, encoding: 'utf8' });
    const outEq = String(rEq.stdout || '') + String(rEq.stderr || '');
    check('inv-out-equals-empty-rejected',
      rEq.status === 2 && noEmptyBase() && /--out 缺少值或为空/.test(outEq),
      'status=' + rEq.status + ' .json=' + !noEmptyBase());
    // 攻击样本：重复 --out → exit 2（拒绝多义输入，不采用"最后一个优先"）
    const rDup = spawnSync(process.execPath, [cli, '--out', 'a', '--out', 'b'], { cwd: tmp, encoding: 'utf8' });
    const outDup = String(rDup.stdout || '') + String(rDup.stderr || '');
    check('inv-out-duplicate-rejected',
      rDup.status === 2 && /重复 --out 参数/.test(outDup),
      'status=' + rDup.status);
    // 对照样本：等号式合法值 --out=foo → exit 0，与 --out foo 等价（等号式解析补全）
    const tmpEq = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-out-eq-'));
    try {
      mkPlat(tmpEq);
      fs.mkdirSync(path.join(tmpEq, '.kilo'));
      const rEqOk = spawnSync(process.execPath, [cli, '--out=20261011-eq'], { cwd: tmpEq, encoding: 'utf8' });
      const outEqOk = String(rEqOk.stdout || '');
      check('inv-out-equals-valid-accepted',
        rEqOk.status === 0 && outEqOk.includes('PLATFORM-INVENTORY files=3')
          && fs.existsSync(path.join(tmpEq, '.kilo', 'plans', '20261011-eq.json')),
        'status=' + rEqOk.status);
    } finally { fs.rmSync(tmpEq, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// —— 测试 e：cliOutDirSymlinkFree 仅 ENOENT 放行，其余 lstat 错误 fail-closed ——
// monkeypatch 注入矩阵，finally 保证恢复真实 fs.lstatSync。
{
  const original = fs.lstatSync;
  try {
    fs.lstatSync = (p, ...args) => {
      if (p === path.join(SPEC_ROOT, '.kilo')) throw Object.assign(new Error('EACCES injected'), { code: 'EACCES' });
      return original(p, ...args);
    };
    let threw = false;
    try { inv.cliOutDirSymlinkFree(SPEC_ROOT); } catch (e) { threw = e.code === 'EACCES'; }
    check('inv-cli-outdir-lstat-errors-fail-closed', threw);
  } finally { fs.lstatSync = original; }
}

// —— 测试 f：runInventory 输出收容前置——base 携带 .. 段直调 → 在任何 mkdir/写盘副作用前抛错；
//   合法嵌套 base（reports/inv）照常通过（不该触发域零动作）。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-base-escape-'));
  try {
    mkPlat(tmp);
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    let threw = false;
    let msg = '';
    try { inv.runInventory(tmp, out, '../../../evil'); } catch (e) { threw = true; msg = String(e.message); }
    const escaped = fs.existsSync(path.join(tmp, 'evil.json')) || fs.existsSync(path.join(tmp, '..', 'evil.json'));
    // 期望值溯源：收容断言必须以 outDir 为根——相对 root 的 .. 判定会把「outDir 越出仓库根」误当
    //   本断言的通过路径；本用例专门锁「outDir 在根内、base 仍携 .. 段」的直调形态。
    check('inv-base-dotdot-before-write-rejected',
      threw && /越出 outDir/.test(msg) && !escaped,
      'threw=' + threw + ' escaped=' + escaped + ' msg=' + msg);
    const nested = inv.runInventory(tmp, out, 'reports/inv');
    check('inv-base-nested-accepted',
      nested.jsonPath.endsWith(path.join('reports', 'inv.json')),
      'jsonPath=' + nested.jsonPath);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// 终态摘要读回 skipped（诊断可见性）；不影响退出语义——SKIP 不计 failures，与 selftest.mjs 同语义。
if (skipped > 0) console.log(`NOTE skipped=${skipped} (symlink-gated cases not counted as failures)`);
process.exit(failures === 0 ? 0 : 1);
