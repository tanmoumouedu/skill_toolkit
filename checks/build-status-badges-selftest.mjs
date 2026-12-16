// build-status-badges-selftest.mjs — 受限资产写入契约测试（Red-Light）。
// 断言名与攻击面台账对齐：badges-constrained-write-* / badges-generate-*。期望值由行为契约推导。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 1304：tmpdir 归一单源——临时目录祖先含 junction/symlink 时生产 symlinkFreeAncestors 逐段 lstat
//   会对成功路径用例假红；夹具一律从 realpath 归一根创建（负例的 link 断言不受影响：断言对象是自建 link 段）。
const TMP_ROOT = fs.realpathSync(os.tmpdir());

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('OK   ' + name); }
  catch (e) { failures += 1; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
}

// 动态导入守卫：重构前模块无导出——属性访问为 undefined 判红，不致 runner 崩溃；
// 重构前 import 的顶层生成副作用为确定性同字节重写（冻结资产），不污染工作区。
const mod = await import('./build-status-badges.mjs').catch(() => null);

check('badges-module-constrained-write-exported', () => {
  assert.ok(mod, 'checks/build-status-badges.mjs must be importable');
  assert.equal(typeof mod.constrainedWriteAsset, 'function', 'constrainedWriteAsset must be exported');
  assert.equal(typeof mod.generateBadges, 'function', 'generateBadges must be exported');
});

check('badges-constrained-write-plain-and-overwrite', () => {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-plain-'));
  try {
    const target = path.join(dir, 'x-flat.svg');
    mod.constrainedWriteAsset(target, '<svg>1</svg>');
    assert.equal(fs.readFileSync(target, 'utf8'), '<svg>1</svg>');
    mod.constrainedWriteAsset(target, '<svg>2</svg>');
    assert.equal(fs.readFileSync(target, 'utf8'), '<svg>2</svg>');
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')).length, 0, 'no temp residue');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

check('badges-constrained-write-symlink-ancestor-rejected', () => {
  const base = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-link-'));
  const outside = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-outside-'));
  try {
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    let made = false;
    try { fs.symlinkSync(outside, path.join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); made = true; } catch { /* 平台无权限 */ }
    if (!made) { console.log('SKIP badges-constrained-write-symlink-ancestor-rejected (symlink unsupported)'); return; }
    assert.throws(() => mod.constrainedWriteAsset(path.join(base, 'link', 'x.svg'), 'data'), /asset-path-symlink/);
    assert.equal(fs.readdirSync(outside).length, 0, 'must not write through link');
  } finally { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

check('badges-generate-symlink-ancestors-rejected-before-mkdir', () => {
  const base = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-genlink-'));
  const outside = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-genoutside-'));
  try {
    const real = path.join(base, 'real');
    fs.mkdirSync(real);
    let made = false;
    try { fs.symlinkSync(outside, path.join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); made = true; } catch { /* 平台无权限 */ }
    if (!made) { console.log('SKIP badges-generate-symlink-ancestors-rejected-before-mkdir (symlink unsupported)'); return; }
    assert.throws(() => mod.generateBadges(path.join(base, 'link', 'badges')), /asset-path-symlink/);
    // 零目录副作用：拒绝发生在 mkdirSync 之前——外部链接目标目录保持空、outDir 未被创建。
    assert.equal(fs.readdirSync(outside).length, 0, 'must not create directories through symlink before rejection');
    assert.equal(fs.existsSync(path.join(base, 'link', 'badges')), false, 'outDir must not exist before rejection');
  } finally { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

check('badges-generate-missing-outdir-first-create-ok', () => {
  // 首建成功回归钉（成功路径）：全真实祖先、outDir 两级缺失的首建必须成功产出全部资产——
  //   钉住上行续查"缺失段续查不误拒"方向；既有 writes-all-assets 的 outDir 由 mkdtemp 实建，
  //   属既存 outDir 形态，不能替代本钉。
  const base = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-first-create-'));
  try {
    const out = path.join(base, 'nested', 'badges');
    assert.equal(fs.existsSync(out), false, 'outDir must not exist before generation');
    const failures = mod.generateBadges(out);
    assert.equal(failures, 0, 'first-create must pass self-check');
    assert.ok(fs.readdirSync(out).length > 0, 'first-create must write assets');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

check('badges-generate-writes-all-assets', () => {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-gen-'));
  try {
    const genFailures = mod.generateBadges(dir);
    assert.equal(genFailures, 0, 'badge canvas self-check must pass');
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.endsWith('-flat.svg')), 'badges present');
    assert.ok(files.some((f) => f.startsWith('icon-')), 'icons present');
    assert.equal(files.filter((f) => f.includes('.tmp-')).length, 0, 'no temp residue');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 1304 复现用例：tmpdir 视图（TEMP/TMP）经含链接段的目录呈现时，raw os.tmpdir() 派生目标
//   触发 asset-path-symlink 假红（修复前夹具语义）；realpath 归一根派生目标免疫。
check('badges-tmpdir-symlink-ancestor-normalized', () => {
  const realBase = fs.mkdtempSync(path.join(TMP_ROOT, 'badges-env-'));
  const linkDir = path.join(realBase, 'tmp-link');
  let made = false;
  try { fs.symlinkSync(TMP_ROOT, linkDir, 'junction'); made = true; } catch { /* 无权限 */ }
  if (!made) { console.log('SKIP badges-tmpdir-symlink-ancestor-normalized (symlink unsupported)'); return; }
  const savedTemp = process.env.TEMP;
  const savedTmp = process.env.TMP;
  const savedTmpdir = process.env.TMPDIR;
  try {
    process.env.TEMP = linkDir;
    process.env.TMP = linkDir;
    process.env.TMPDIR = linkDir;
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badges-raw-'));
    let rawThrew = null;
    try { mod.constrainedWriteAsset(path.join(rawDir, 'x.svg'), 'v'); } catch (e) { rawThrew = String((e && e.message) || e); }
    assert.match(rawThrew || '', /asset-path-symlink/, 'raw tmpdir with linked ancestors must reproduce the false red');
    const normDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'badges-norm-'));
    mod.constrainedWriteAsset(path.join(normDir, 'y.svg'), 'v');
    assert.equal(fs.readFileSync(path.join(normDir, 'y.svg'), 'utf8'), 'v');
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP; else process.env.TEMP = savedTemp;
    if (savedTmp === undefined) delete process.env.TMP; else process.env.TMP = savedTmp;
    if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
    fs.rmSync(realBase, { recursive: true, force: true });
  }
});

// 静态形状钉（win32 行为红不可达的等价真红载体）：TMPDIR 须与 TEMP/TMP 三元对称——
//   保存、临时设置、finally 恢复三行齐备。修复前三行缺席 → AssertionError（[PASS-RED]）。
check('badges-tmpdir-symlink-ancestor-restores-tmpdir-triple', () => {
  const src = fs.readFileSync(new URL(import.meta.url), 'utf8');
  assert.ok(/const savedTmpdir = process\.env\.TMPDIR;/.test(src), 'E2: TMPDIR must be saved alongside TEMP/TMP');
  assert.ok(/process\.env\.TMPDIR = linkDir;/.test(src), 'E2: TMPDIR must be set to linkDir');
  assert.ok(/if \(savedTmpdir === undefined\) delete process\.env\.TMPDIR; else process\.env\.TMPDIR = savedTmpdir;/.test(src), 'E2: TMPDIR must be restored in finally');
});

console.log(failures === 0 ? 'BUILD-STATUS-BADGES-SELFTEST ALL OK' : 'BUILD-STATUS-BADGES-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
