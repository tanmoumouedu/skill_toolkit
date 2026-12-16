import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseReplacementContract, verifyReplacementFidelity } from './replacement-contract.mjs';
// 1343：动态命名空间导入——writeOutManifest 未落地时静态具名导入会致模块级 SyntaxError
//   （harness 自崩非有效真红）；命名空间形态优雅降级为 undefined，断言化为可引用的契约缺失红。
const rcNs = await import('./replacement-contract.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'replacement-contract.mjs');
const FENCE = String.fromCharCode(96).repeat(3);
let failures = 0;
function check(name, fn) { try { fn(); console.log('OK   ' + name); } catch (e) { failures += 1; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); } }
function sandbox(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repl-'));
  for (const rel of Object.keys(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, files[rel], 'utf8');
  }
  return dir;
}
function writePlan(dir, lines) { const p = path.join(dir, 'plan.md'); fs.writeFileSync(p, lines.join('\n'), 'utf8'); return p; }
const FILES_HEAD = ['## Files（Create / Modify / Test）', '**Create**', '| 文件 | 用途 | 类型 |', '|---|---|---|'];

check('parses-begin-end-with-mode', () => {
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const e = parseReplacementContract(plan);
  assert.equal(e.length, 1);
  assert.equal(e[0].id, 'a'); assert.equal(e[0].target, 'src/a.js'); assert.equal(e[0].mode, 'modify');
  assert.equal(e[0].body, 'HELLO');
});
check('applied-when-verbatim-contained', () => {
  const dir = sandbox({ 'src/a.js': 'x\nHELLO WORLD\ny\n' });
  const plan = [FENCE, 'HELLO WORLD', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
check('not_applied-when-not-verbatim', () => {
  const dir = sandbox({ 'src/a.js': 'x\nHELLO   WORLD\ny\n' });
  const plan = [FENCE, 'HELLO WORLD', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
check('missing_file-when-target-absent', () => {
  const dir = sandbox({});
  const plan = [FENCE, 'CONTENT', FENCE,
    'REPL[a]_BEGIN target=src/ghost.js mode=create', 'CONTENT', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=missing_file/);
});
check('no-contract-when-no-repl-blocks', () => {
  const r = verifyReplacementFidelity({ planText: 'nothing here', workspace: sandbox({}) });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=partial:no-contract');
});
check('prose-doc-mode-not-counted', () => {
  const plan = ['REPL[p]_BEGIN target=docs/x.md mode=prose', '散文正文', 'REPL[p]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: sandbox({}) });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=prose_skip/);
});
check('prose-on-code-target-is-malformed', () => {
  const dir = sandbox({ 'checks/x.mjs': 'CONTENT\n' });
  const plan = ['REPL[p]_BEGIN target=checks/x.mjs mode=prose', 'CONTENT', 'REPL[p]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:p$/);
  assert.match(r.rows[0], /reason=prose-on-code-target/);
});
check('code-file-not-frozen-blocks-done', () => {
  const dir = sandbox({ 'checks/x.mjs': 'CONTENT\n', 'docs/a.md': 'D\n' });
  const plan = [...FILES_HEAD, '| `checks/x.mjs` | 工具 | 代码 |', '| `docs/a.md` | 文档 | 文档 |',
    'REPL[a]_BEGIN target=docs/a.md mode=prose', 'D', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:code:checks\/x\.mjs$/);
  assert.ok(r.rows.some((row) => /code-file-not-frozen/.test(row) && /checks\/x\.mjs/.test(row)));
});
check('code-file-frozen-applied-is-done', () => {
  const dir = sandbox({ 'checks/x.mjs': 'CONTENT LINE\n' });
  const plan = [...FILES_HEAD, '| `checks/x.mjs` | 工具 | 代码 |',
    FENCE, 'CONTENT LINE', FENCE,
    'REPL[a]_BEGIN target=checks/x.mjs mode=create', 'CONTENT LINE', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
});
check('target-outside-workspace-is-malformed', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=../evil.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=target-outside-workspace/);
});
check('target-symlink-is-malformed-or-skipped', () => {
  const dir = sandbox({ 'src/real.js': 'HELLO\n' });
  let linked = false;
  try { fs.symlinkSync(path.join(dir, 'src/real.js'), path.join(dir, 'src/link.js')); linked = true; } catch { /* windows 无权限 */ }
  if (!linked) { console.log('SKIP target-symlink-is-malformed-or-skipped (symlink unsupported)'); return; }
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/link.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=target-symlink/);
});
check('crlf-normalized-containment', () => {
  const dir = sandbox({ 'src/a.js': 'line1\r\nTARGET\r\nline2\r\n' });
  const plan = [FENCE, 'TARGET', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'TARGET', 'REPL[a]_END'].join('\r\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
});
check('fenced-replacement-body-extracted', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\nCODE LINE\nKEEP2\n' });
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify', FENCE, 'CODE LINE', FENCE, 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
});
check('unterminated-is-malformed', () => {
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify', 'CODE'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: sandbox({}) });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=malformed/);
});
check('cli-exit-0-when-all-applied', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /REPLACEMENT_FIDELITY=done/);
});
check('malformed-begin-header-is-malformed', () => {
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=edit', 'CONTENT', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: sandbox({}) });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=malformed/);
});
check('missing-required-step-is-malformed', () => {
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: sandbox({ 'src/a.js': 'HELLO' }), requiredSteps: ['a', 'b'] });
  assert.match(r.fidelity, /partial:b$/);
  assert.ok(r.rows.some((row) => /step=b .*status=malformed/.test(row)));
});
check('cli-out-relative-file-matches-stdout', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', 'manifest.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'manifest.md'), 'utf8').trim(), r.stdout.trim());
});
check('cli-out-absolute-rejected-bad-out', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const planPath = writePlan(dir, ['REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', path.join(dir, 'm.md')], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /partial:bad-out/);
});
check('cli-out-existing-non-manifest-refuse-overwrite', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n', 'keep.md': 'OLD\n' });
  const planPath = writePlan(dir, ['REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', 'keep.md'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /partial:out-refuse-overwrite/);
  assert.equal(fs.readFileSync(path.join(dir, 'keep.md'), 'utf8'), 'OLD\n');
});
check('cli-out-manifest-dir-overwrite-allowed', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n', '.kilo/plans/test-evidence/m.md': 'OLD\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', '.kilo/plans/test-evidence/m.md', '--manifest', '.kilo/plans/test-evidence/m.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(dir, '.kilo/plans/test-evidence/m.md'), 'utf8'), /REPLACEMENT_FIDELITY=done/);
});
check('cli-bad-plan-is-partial-not-crash', () => {
  const dir = sandbox({});
  const r = spawnSync(process.execPath, [cli, '--plan', path.join(dir, 'nope.md')], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /REPLACEMENT_FIDELITY=partial:bad-plan/);
});
check('cli-required-steps-from-contract-block', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const planPath = writePlan(dir, [
    'FINAL_REVIEW_CONTRACT_BEGIN',
    'STEP_ID=a',
    'STEP_ID=b',
    'FINAL_REVIEW_CONTRACT_END',
    FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END',
  ]);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /partial:b/);
});
check('cli-exit-1-when-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'DIFFERENT\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /status=not_applied/);
});

check('prose-on-extensionless-code-target-is-malformed', () => {
  const dir = sandbox({ 'bin/foo': 'CONTENT\n' });
  const plan = ['## Files（Create / Modify / Test）', '**Create**', '| 文件 | 用途 | 类型 |', '|---|---|---|',
    '| `bin/foo` | CLI | 代码 |', 'REPL[p]_BEGIN target=bin/foo mode=prose', 'CONTENT', 'REPL[p]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  // Files 表把无扩展名的 `bin/foo` 标为「代码」⇒ codeFiles 亦含该路径，
  // 故 prose 命中后同时记 p（prose-on-code-target）与 code:bin/foo（未冻结）。
  assert.match(r.fidelity, /partial:p,code:bin\/foo$/);
  assert.match(r.rows[0], /reason=prose-on-code-target/);
});
check('code-file-extensionless-not-frozen-blocks-done', () => {
  const dir = sandbox({ 'bin/foo': 'CONTENT\n' });
  const plan = ['## Files（Create / Modify / Test）', '**Create**', '| 文件 | 用途 | 类型 |', '|---|---|---|',
    '| `bin/foo` | CLI | 代码 |', 'REPL[a]_BEGIN target=docs/a.md mode=prose', 'D', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:code:bin\/foo$/);
  assert.ok(r.rows.some((row) => /code-file-not-frozen/.test(row) && /bin\/foo/.test(row)));
});
check('fenced-step-id-not-counted', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const planPath = writePlan(dir, [
    'FINAL_REVIEW_CONTRACT_BEGIN', 'STEP_ID=a', '```', 'STEP_ID=ghost', '```', 'FINAL_REVIEW_CONTRACT_END',
    FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END',
  ]);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /ghost/);
});
check('duplicate-step-id-no-phantom-malformed', () => {
  const dir = sandbox({ 'src/a.js': 'DIFFERENT\n' });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[x]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[x]_END',
    'REPL[x]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[x]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.scan, 1, JSON.stringify(r.rows));
  assert.match(r.fidelity, /partial:x$/);
});

check('body-fragment-of-declared-block-is-malformed', () => {
  const dir = sandbox({ 'src/a.js': 'AAA\nBBB\nCCC\n' });
  const plan = [FENCE, 'AAA', 'BBB', 'CCC', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'BBB', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=body-not-a-declared-block/);
});
check('code-body-without-any-declared-block-is-malformed', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=body-not-a-declared-block/);
});
check('body-equal-to-declared-multiline-block-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\nAAA\nBBB\nCCC\nKEEP2\n' });
  const plan = [FENCE, 'AAA', 'BBB', 'CCC', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', FENCE, 'AAA', 'BBB', 'CCC', FENCE, 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
check('prose-body-not-subject-to-r4', () => {
  const plan = ['REPL[p]_BEGIN target=docs/x.md mode=prose', '任意散文', 'REPL[p]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: sandbox({}) });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
});
check('midline-substring-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'XHELLOX\n' });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
check('declared-trailing-blank-is-significant', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\r\n' });
  const plan = [FENCE, 'HELLO', '', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\r\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=body-not-a-declared-block/);
});
check('fenced-body-trailing-blank-must-be-present-in-target', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n' });
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify',
    FENCE, 'HELLO', '', FENCE, 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});

check('target-dir-symlink-is-malformed', () => {
  const dir = sandbox({});
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'repl-outside-'));
  fs.writeFileSync(path.join(outside, 'a.js'), 'HELLO\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(dir, 'sub', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch { /* windows 无权限 */ }
  if (!linked) { console.log('SKIP target-dir-symlink-is-malformed (dir symlink unsupported)'); return; }
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=sub/link/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /reason=target-dir-symlink/);
  fs.rmSync(outside, { recursive: true, force: true });
});
check('cli-out-manifest-dir-without-manifest-flag-refuses-overwrite', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n', '.kilo/plans/test-evidence/m.md': 'OLD\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', '.kilo/plans/test-evidence/m.md'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /partial:out-refuse-overwrite/);
  assert.equal(fs.readFileSync(path.join(dir, '.kilo/plans/test-evidence/m.md'), 'utf8'), 'OLD\n');
});
check('cli-out-manifest-dir-with-matching-manifest-flag-overwrites', () => {
  const dir = sandbox({ 'src/a.js': 'HELLO\n', '.kilo/plans/test-evidence/m.md': 'OLD\n' });
  const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
  const r = spawnSync(process.execPath, [cli, '--plan', planPath, '--workspace', dir, '--out', '.kilo/plans/test-evidence/m.md', '--manifest', '.kilo/plans/test-evidence/m.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(dir, '.kilo/plans/test-evidence/m.md'), 'utf8'), /REPLACEMENT_FIDELITY=done/);
});

check('replacement-only-paired-envelope', () => {
  const literal = 'const label = "a ~~~ b";';
  for (const [lines, expected] of [
    [[literal, 'more'], [literal, 'more']], [['more', literal], ['more', literal]],
    [[FENCE, literal, FENCE], [literal]], [['~~~~', literal, '~~~~'], [literal]],
  ]) {
    const text = ['REPL[word]_BEGIN target=src/a.js mode=modify', ...lines, 'REPL[word]_END'].join('\n');
    const [row] = parseReplacementContract(text);
    assert.equal(row.error, null);
    assert.equal(row.body, expected.join('\n'));
  }
});

// 围栏剥离仅当同对围栏完整包住正文（首行为开围栏、末行为其配对闭围栏）；否则原样保留
check('replacement-partial-fence-not-stripped', () => {
  // 闭围栏后仍有散文字行：围栏对未完整包住正文，整体原样保留（不得误剥 body[0] 的开围栏行而损坏正文）。
  const plan = ['REPL[a]_BEGIN target=src/a.js mode=modify', FENCE, 'HELLO', FENCE, 'WORLD', 'REPL[a]_END'].join('\n');
  const [row] = parseReplacementContract(plan);
  assert.equal(row.error, null, JSON.stringify(row));
  assert.equal(row.body, [FENCE, 'HELLO', FENCE, 'WORLD'].join('\n'));
});

// 1343：manifest 目标写出原子性——唯一临时件＋原子换名；rename 失败清临时件、旧目标逐字不变、绝不触碰旧目标。
check('out-manifest-atomic-write-failure-keeps-old', () => {
  assert.equal(typeof rcNs.writeOutManifest, 'function', 'writeOutManifest must be exported');
  const ops = [];
  const failFs = {
    writeFileSync: (p) => { ops.push(['write', p]); },
    renameSync: () => { ops.push(['rename']); const e = new Error('rename fault'); e.code = 'EACCES'; throw e; },
    unlinkSync: (p) => { ops.push(['unlink', p]); },
  };
  assert.throws(() => rcNs.writeOutManifest('/ws/m.md', 'NEW\n', failFs));
  const tmpPath = ops.find((o) => o[0] === 'write')[1];
  assert.ok(String(tmpPath).startsWith('/ws/m.md.tmp-'), '唯一临时文件名：' + String(tmpPath));
  assert.ok(ops.some((o) => o[0] === 'unlink' && o[1] === tmpPath), '失败必须清理临时件：' + JSON.stringify(ops));
  assert.ok(!ops.some((o) => o[0] === 'unlink' && o[1] === '/ws/m.md'), '旧目标绝不可被删除');
});
// 1343：正对照（真实 FS）——成功替换、零临时件残留。
check('out-manifest-atomic-write-replaces-and-leaves-no-tmp', () => {
  assert.equal(typeof rcNs.writeOutManifest, 'function', 'writeOutManifest must be exported');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repl-atomic-'));
  try {
    const target = path.join(dir, 'm.md');
    fs.writeFileSync(target, 'OLD\n', 'utf8');
    rcNs.writeOutManifest(target, 'NEW\n');
    assert.equal(fs.readFileSync(target, 'utf8'), 'NEW\n');
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')).length, 0, '零临时件残留');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// REPL 正文域内嵌围栏不构成声明块——否则正文内围栏与他处声明围栏错位配对，
//   正文内容被计为独立声明集成员（假声明放行）。正文域外的声明围栏照常计入。
check('declared-blocks-ignore-repl-body-fences', () => {
  assert.equal(typeof rcNs.parseDeclaredReplacementBlocks, 'function');
  const plan = [
    'REPL[x]_BEGIN target=a.txt mode=modify',
    'body before fence',
    '```',
    'body inside nested fence',
    '```',
    'REPL[x]_END',
    '```',
    'declared body',
    '```',
  ].join('\n');
  const declared = rcNs.parseDeclaredReplacementBlocks(plan);
  assert.ok(![...declared].some((s) => s.includes('body inside nested fence')), 'REPL body nested fence must not become a declared block: ' + JSON.stringify([...declared]));
  assert.ok([...declared].some((s) => s.includes('declared body')), 'outside REPL declared fence still recognized');
});

// 红夹具：替换块整体位于注释区不得判 applied——匹配前按扩展名掩码注释区（等长空白、保持行结构）；
//   对照夹具：字符串字面量内的 `//` 不得被当注释吞行，合法代码行照常命中。
check('js-line-comment-block-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\n// HELLO\n// WORLD\nKEEP2\n' });
  const plan = [FENCE, '// HELLO', '// WORLD', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', '// HELLO', '// WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
check('js-block-comment-block-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\n/*\nHELLO\n*/\nKEEP2\n' });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
check('sh-hash-comment-block-not-applied', () => {
  const dir = sandbox({ 'run.sh': '#!/bin/sh\n# export A=1\n' });
  const plan = [FENCE, '#!/bin/sh', '# export A=1', FENCE,
    'REPL[a]_BEGIN target=run.sh mode=modify', '#!/bin/sh', '# export A=1', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
// 红夹具：匹配区间含注释行与代码行（非完全位于注释内）必须判 applied——
//   旧实现先掩码整份目标再与未掩码冻结块比对，注释行被抹空 → 合法混合块误判 not_applied。
check('mixed-comment-and-code-block-still-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\n// note\nHELLO\nKEEP2\n' });
  const plan = [FENCE, '// note', 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', '// note', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 红夹具：同一冻结块先命中注释区内区间、后命中代码区区间——注释内区间拒绝后须继续搜索下一区间。
check('comment-range-rejected-then-code-range-applied', () => {
  const dir = sandbox({ 'src/a.js': '/*\nHELLO\n*/\nHELLO\n' });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 红夹具：无法可靠掩码注释区的扩展名（.rs/.go/.java 等块注释语言）返回 unverifiable 计入 failures，
//   不得把原文匹配（如位于 /* ... */ 注释区内）当 applied。
check('block-comment-language-extension-unverifiable', () => {
  for (const target of ['src/a.rs', 'src/b.go', 'src/C.java']) {
    const dir = sandbox({ [target]: 'fn main() {\n/*\nHELLO\n*/\n}\n' });
    const plan = [FENCE, 'HELLO', FENCE,
      'REPL[a]_BEGIN target=' + target + ' mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
    const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
    assert.match(r.fidelity, /partial:a$/, target + ' :: ' + JSON.stringify(r.rows));
    assert.match(r.rows[0], /status=unverifiable/, target + ' :: ' + r.rows[0]);
  }
});
check('md-html-comment-block-not-applied', () => {
  const dir = sandbox({ 'docs/a.md': 'T\n<!--\nHELLO MD\n-->\nU\n' });
  const plan = [FENCE, 'HELLO MD', FENCE,
    'REPL[a]_BEGIN target=docs/a.md mode=modify', 'HELLO MD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/);
  assert.match(r.rows[0], /status=not_applied/);
});
check('string-literal-slashes-do-not-swallow-following-code', () => {
  const dir = sandbox({ 'src/a.js': "const u = 'http://a';\nHELLO\n" });
  const plan = [FENCE, 'HELLO', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
check('sh-code-line-still-applied', () => {
  const dir = sandbox({ 'run.sh': '#!/bin/sh\nexport A=1\n' });
  const plan = [FENCE, 'export A=1', FENCE,
    'REPL[a]_BEGIN target=run.sh mode=modify', 'export A=1', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
});
// 红夹具：含正则字面量的合法替换行不得被注释掩码误伤——旧实现把正则体整段置空格，
//   `const re = /xyz/;` 掩码后变 `const re =        ;` → lineAlignedContains 失配 → 误判 not_applied。
//   修复后正则字面量原样保留（仅用于跳过其内容、避免串内 // 或 /* 误判为注释起点）。
check('js-regex-literal-line-still-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\nconst re = /xyz/;\nKEEP2\n' });
  const plan = [FENCE, 'const re = /xyz/;', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'const re = /xyz/;', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 对照：正则体内含 `//`、`/*` 形态字符时仍按正则消费、不误判为注释起点（掩码后整行原样保留）。
check('js-regex-with-slash-chars-not-masked-as-comment', () => {
  const dir = sandbox({ 'src/a.js': "KEEP\nconst re = /a\\/\\/*b/g;\nKEEP2\n" });
  const plan = [FENCE, 'const re = /a\\/\\/*b/g;', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'const re = /a\\/\\/*b/g;', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});

// ---- 红夹具：.ps1 `<# ... #>` 块注释——旧实现将 .ps1 与 # 行注释同掩（无块注释状态），
//   块注释内冻结行掩码后原文可见 → rangeFullyInComments 判混合 → 误报 applied（假阳）。
check('ps1-block-comment-frozen-not-applied', () => {
  const dir = sandbox({ 'a.ps1': '$keep = 1\n<#\nHELLO\nWORLD\n#>\n$tail = 2\n' });
  const plan = [FENCE, 'HELLO', 'WORLD', FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', 'HELLO', 'WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 对照：同块在注释外（纯代码区）必须照常判 applied，防修复过度掩码。
check('ps1-block-comment-outside-still-applied', () => {
  const dir = sandbox({ 'a.ps1': '$keep = 1\nHELLO\nWORLD\n$tail = 2\n' });
  const plan = [FENCE, 'HELLO', 'WORLD', FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', 'HELLO', 'WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// ③a：`<#` 未闭合掩至 EOF——匹配区间唯一落在注释区内必须判 not_applied。
check('ps1-unclosed-block-sole-match-not-applied', () => {
  const dir = sandbox({ 'a.ps1': '$keep = 1\n<# never closes\nHELLO\nWORLD\n' });
  const plan = [FENCE, 'HELLO', 'WORLD', FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', 'HELLO', 'WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// ③b：混合区间回归——未闭合 `<#` 之后仍有代码区有效匹配，不得被误吞。
check('ps1-unclosed-block-g2-code-range-still-applied', () => {
  const dir = sandbox({ 'a.ps1': 'HELLO\nWORLD\n<# never closes\nHELLO\nWORLD\n' });
  const plan = [FENCE, 'HELLO', 'WORLD', FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', 'HELLO', 'WORLD', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 对照：.ps1 `#` 行注释照常掩码。
check('ps1-hash-line-comment-still-not-applied', () => {
  const dir = sandbox({ 'a.ps1': '# HELLO LINE\n$x = 1\n' });
  const plan = [FENCE, '# HELLO LINE', FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', '# HELLO LINE', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 对照：here-string（@'...'@）内容逐字保真——内含引号与 # 前缀不得被掩码吞行。
check('ps1-herestring-content-verbatim-still-applied', () => {
  const dir = sandbox({ 'a.ps1': "$s = @'\nit's # HELLO\n'@\n$x = 1\n" });
  const plan = [FENCE, "it's # HELLO", FENCE,
    'REPL[a]_BEGIN target=a.ps1 mode=modify', "it's # HELLO", 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});

// ---- 红夹具：经符号链接目录调用 CLI——旧 isMain 裸 URL 比对：argv[1] 保留链接路径而
//   import.meta.url 已解析为真实路径 → CLI 主支整体不执行，exit 0 零输出（假绿退出）。
check('cli-invoked-via-symlink-dir', () => {
  const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-link-checks-'));
  const linkPath = path.join(linkRoot, 'checks');
  try {
    try {
      fs.symlinkSync(here, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      console.log('SKIP cli-invoked-via-symlink-dir: 平台无符号链接/junction 创建权限');
      return;
    }
    const dir = sandbox({ 'src/a.js': 'DIFFERENT\n' });
    const planPath = writePlan(dir, [FENCE, 'HELLO', FENCE,
      'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO', 'REPL[a]_END']);
    const out = spawnSync(process.execPath, [path.join(linkPath, 'replacement-contract.mjs'), '--plan', planPath, '--workspace', dir], { encoding: 'utf8' });
    assert.ok(String(out.stdout || '').trim() !== '', '经符号链接目录调用必须仍进入 CLI 主支并有输出，实际：' + String(out.stdout || '') + String(out.stderr || ''));
    assert.match(String(out.stdout), /status=not_applied/, '链接调用下 fidelity=partial 计划必须如实输出');
    assert.equal(out.status, 1, 'partial 计划链接调用必须非零退出：' + String(out.stdout || '') + String(out.stderr || ''));
  } finally {
    // junction 回收带重试（并发批下 Windows 句柄延迟释放不得残留）。
    try { fs.rmSync(linkPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
    try { fs.rmSync(linkRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  }
});

// ---- 红夹具：模板字面量 ${} 插值体内的 JavaScript 注释必须被掩码——旧实现整模板进入
//   不透明 quote 态，插值注释原文可见 → 误判 applied（假阳）。
check('js-template-interp-comment-frozen-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'const a = 1\nconst s = `x ${\n/*\nHELLO\n*/\n} y`;\nconst b = 2\n' });
  const plan = [FENCE, '/*', 'HELLO', '*/', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', '/*', 'HELLO', '*/', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 对照 1：模板文本中的 /* */ 为声明的正确设计（逐字保留），不得扩大掩码 → 合法行照常 applied。
check('js-template-text-block-comment-still-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\nconst q = `text /* keep */ tail`;\nKEEP2\n' });
  const line = 'const q = `text /* keep */ tail`;';
  const plan = [FENCE, line, FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', line, 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 对照 2：${} 插值内的有效代码行不得被误吞 → applied。
check('js-template-interp-code-line-still-applied', () => {
  const dir = sandbox({ 'src/a.js': 'const q = `v ${\nHELLO VALUE\n} end`;\n' });
  const plan = [FENCE, 'HELLO VALUE', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'HELLO VALUE', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.equal(r.fidelity, 'REPLACEMENT_FIDELITY=done', JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=applied/);
});
// 对照 3：嵌套模板插值（花括号深度计数）——内层插值注释照常掩码、扫描不崩溃。
check('js-template-nested-interp-frozen-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'KEEP\nconst q = `a ${ `b ${ /*\nNESTED FROZEN\n*/ } c ` } z`;\nKEEP2\n' });
  const plan = [FENCE, 'NESTED FROZEN', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', 'NESTED FROZEN', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});

// ---- 红夹具：模板插值闭合之后扫描器必须已弹回正确状态——插值升栈帧若不携带 depth，
//   闭合 `}` 无法弹帧，扫描器停留错误状态，插值之后的真实块注释不再被掩码（假 applied）。
check('js-interp-closed-frozen-block-after-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'const s = `x ${v} y`;\n/*\nFROZEN\n*/\n' });
  const plan = [FENCE, '/*', 'FROZEN', '*/', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', '/*', 'FROZEN', '*/', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 红夹具：多段插值后同断言——两个 `${}` 之后的真实块注释必须仍被掩码（not_applied）。
check('js-multi-interp-frozen-block-after-not-applied', () => {
  const dir = sandbox({ 'src/a.js': 'const s = `a ${x} b ${y} c`;\n/*\nFROZEN\n*/\n' });
  const plan = [FENCE, '/*', 'FROZEN', '*/', FENCE,
    'REPL[a]_BEGIN target=src/a.js mode=modify', '/*', 'FROZEN', '*/', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 红夹具：PowerShell 字符串不以反斜杠转义引号（转义符是反引号）——`"C:\path\"` 中结尾
//   `\"` 不是转义对，字符串在第二个引号处真实闭合，其后的 `#` 注释必须被掩码。
//   旧实现按反斜杠转义吞掉闭合引号，串态越过真实串尾，后续注释不掩（假 applied）。
check('ps1-backslash-not-quote-escape-comment-after-not-applied', () => {
  const dir = sandbox({ 'src/a.ps1': '$p = "C:\\Program Files\\" # note\n# FROZEN\n' });
  const plan = [FENCE, '# FROZEN', FENCE,
    'REPL[a]_BEGIN target=src/a.ps1 mode=modify', '# FROZEN', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});
// 红夹具：here-string 终结符首尾对称 trim——缩进终结行（编辑习惯形）`  "@` 必须被识别为
//   终结行；旧实现只 trim 尾部，缩进终结不匹配 → 吞到 EOF，终结行之后的真实注释欠掩。
check('ps1-indented-herestring-terminator-comment-after-not-applied', () => {
  const dir = sandbox({ 'src/a.ps1': "$s = @\"\nline\n  \"@\n# FROZEN\n" });
  const plan = [FENCE, '# FROZEN', FENCE,
    'REPL[a]_BEGIN target=src/a.ps1 mode=modify', '# FROZEN', 'REPL[a]_END'].join('\n');
  const r = verifyReplacementFidelity({ planText: plan, workspace: dir });
  assert.match(r.fidelity, /partial:a$/, JSON.stringify(r.rows));
  assert.match(r.rows[0], /status=not_applied/);
});

console.log(failures === 0 ? 'REPLACEMENT-CONTRACT SELFTEST ALL OK' : 'REPLACEMENT-CONTRACT SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
