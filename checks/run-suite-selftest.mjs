// checks/run-suite-selftest.mjs — 跨文件有界并发调度器行为自测（零外部依赖，真实子进程）。
// 期望值全部溯源至调度器行为契约：单源批次展开、非法并发度 fail-closed、LPT 保集合重排、
// 真实子进程并发与失败不强杀在途任务、完整错误输出保留与严格非零退出码。
// 调度器缺失时必须触发四维真红 [PASS-RED] 契约缺失，而非脚手架自崩：故仅吞 ERR_MODULE_NOT_FOUND。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runnerPath = path.join(here, 'run-suite.mjs');

let suiteMod = {};
try {
  suiteMod = await import('./run-suite.mjs');
} catch (e) {
  if (!e || e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('OK   ' + name);
  } catch (err) {
    failures += 1;
    console.log('FAIL ' + name + ' :: ' + String((err && err.message) || err));
  }
}

await check('run-suite-exports-present', () => {
  assert.equal(typeof suiteMod.parseConcurrency, 'function', 'parseConcurrency must be exported');
  assert.equal(typeof suiteMod.parseCliArgs, 'function', 'parseCliArgs must be exported');
  assert.equal(typeof suiteMod.parsePackageMembers, 'function', 'parsePackageMembers must be exported');
  assert.equal(typeof suiteMod.orderTasks, 'function', 'orderTasks must be exported');
  assert.equal(typeof suiteMod.runSuite, 'function', 'runSuite must be exported');
  assert.ok(Array.isArray(suiteMod.CHECKS_BATCH_KEYS) && suiteMod.CHECKS_BATCH_KEYS.length > 0, 'CHECKS_BATCH_KEYS must be exported');
});

await check('run-suite-parse-concurrency-domain-and-clamp', () => {
  const fn = suiteMod.parseConcurrency;
  assert.equal(typeof fn, 'function');
  assert.equal(fn(undefined, 4), 4);
  assert.equal(fn(null, 3), 3);
  assert.equal(fn('1', 4), 1);
  assert.equal(fn('4', 2), 4);
  assert.equal(fn('16', 2), 16);
  assert.equal(fn('32', 2), 16, 'values above 16 must clamp to 16');
  assert.equal(fn(8, 2), 8);
  for (const bad of ['', '   ', '0', '-1', '1.5', '4abc', 'NaN', 'Infinity', 0, -3, 2.5, Number.NaN]) {
    assert.throws(() => fn(bad, 4), /concurrency/i, 'degenerate concurrency must fail-closed: ' + JSON.stringify(bad));
  }
});

await check('run-suite-cli-args-conflict-and-unknown-flag-fail-closed', () => {
  const fn = suiteMod.parseCliArgs;
  assert.equal(typeof fn, 'function');
  assert.deepEqual(fn(['--serial']), { serial: true, concurrencyRaw: undefined, batch: null, verbose: false });
  assert.deepEqual(fn(['--concurrency=3', '--verbose']), { serial: false, concurrencyRaw: '3', batch: null, verbose: true });
  assert.throws(() => fn(['--serial', '--concurrency=2']), /serial.*concurrency|conflict/i);
  assert.throws(() => fn(['--unknown-flag']), /unknown/i);
});

await check('run-suite-parse-package-members-single-source-and-guards', () => {
  const fn = suiteMod.parsePackageMembers;
  assert.equal(typeof fn, 'function');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-members-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'b.test.mjs'), 'process.exit(0);\n', 'utf8');
    const pkg = {
      scripts: {
        test: 'node run-suite.mjs',
        'test:one': 'node a.mjs',
        'test:two': 'node --test b.test.mjs',
        probe: 'node unrelated.mjs',
      },
    };
    const members = fn(pkg, ['test:one', 'test:two'], tmp);
    assert.equal(members.length, 2);
    assert.deepEqual(members.map((m) => m.file), ['a.mjs', 'b.test.mjs']);
    assert.deepEqual(members[0].argv, ['a.mjs']);
    assert.deepEqual(members[1].argv, ['--test', 'b.test.mjs']);
    assert.throws(() => fn({ scripts: { 'test:one': 'node a.mjs', 'test:two': 'node a.mjs' } }, ['test:one', 'test:two'], tmp), /duplicate/i);
    assert.throws(() => fn({ scripts: { 'test:one': 'node missing.mjs' } }, ['test:one'], tmp), /missing/i);
    assert.throws(() => fn({ scripts: { 'test:one': 'node a.mjs; echo evil' } }, ['test:one'], tmp), /invalid|unparseable/i);
    assert.throws(() => fn({ scripts: { 'test:one': 'node ../outside.mjs' } }, ['test:one'], tmp), /invalid|unparseable|\.\./i);
    assert.throws(() => fn({ scripts: { 'test:one': 'node ./x.mjs' } }, ['test:one'], tmp), /invalid|unparseable/i);
    assert.throws(() => fn({ scripts: { 'test:one': 'node a/../b.mjs' } }, ['test:one'], tmp), /\.\./i);
    assert.throws(() => fn(pkg, ['test:one', 'test:nope'], tmp), /missing batch/i);
    assert.throws(() => fn({ scripts: {} }, ['test:one'], tmp), /missing batch/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

await check('run-suite-order-tasks-lpt-preserves-exact-multiset', () => {
  const fn = suiteMod.orderTasks;
  assert.equal(typeof fn, 'function');
  const tasks = [
    { file: 'fast1.mjs' },
    { file: 'slow2.mjs' },
    { file: 'fast2.mjs' },
    { file: 'slow1.mjs' },
  ];
  const ordered = fn(tasks, ['slow1.mjs', 'slow2.mjs']);
  assert.deepEqual(ordered.map((t) => t.file), ['slow1.mjs', 'slow2.mjs', 'fast1.mjs', 'fast2.mjs']);
  assert.deepEqual(ordered.map((t) => t.file).sort(), tasks.map((t) => t.file).sort(), 'reordering must not add or drop tasks');
});

await check('run-suite-real-subprocesses-parallel-pass-and-fail-closed', async () => {
  const fn = suiteMod.runSuite;
  assert.equal(typeof fn, 'function');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-exec-'));
  try {
    for (const id of ['p1', 'p2', 'p3']) {
      fs.writeFileSync(
        path.join(tmp, id + '.mjs'),
        `import fs from 'node:fs'; setTimeout(() => { fs.writeFileSync('${id}.done', 'ok'); console.log('PASS_${id}'); }, 60);\n`,
        'utf8',
      );
    }
    const okTasks = ['p1.mjs', 'p2.mjs', 'p3.mjs'].map((file) => ({ key: 'b', cmd: 'node ' + file, file, argv: [file] }));
    const okLogs = [];
    const okRes = await fn({ tasks: okTasks, suiteDir: tmp, concurrency: 3, verbose: false, onLog: (line) => okLogs.push(line) });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.passed, 3);
    assert.equal(okRes.failed, 0);
    assert.equal(okRes.completed, 3);
    for (const id of ['p1', 'p2', 'p3']) {
      assert.equal(fs.readFileSync(path.join(tmp, id + '.done'), 'utf8'), 'ok');
    }

    fs.writeFileSync(
      path.join(tmp, 'bad.mjs'),
      `console.log('BAD_STDOUT_MARKER'); console.error('BAD_STDERR_MARKER'); process.exit(1);\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'sibling.mjs'),
      `import fs from 'node:fs'; setTimeout(() => { fs.writeFileSync('sibling.clean', 'finished'); }, 120);\n`,
      'utf8',
    );
    const failTasks = [
      { key: 'b', cmd: 'node bad.mjs', file: 'bad.mjs', argv: ['bad.mjs'] },
      { key: 'b', cmd: 'node sibling.mjs', file: 'sibling.mjs', argv: ['sibling.mjs'] },
    ];
    const failLogs = [];
    const failRes = await fn({ tasks: failTasks, suiteDir: tmp, concurrency: 2, verbose: false, onLog: (line) => failLogs.push(line) });
    const joined = failLogs.join('\n');
    assert.equal(failRes.ok, false, 'any failing child must fail the suite');
    assert.equal(failRes.failed, 1);
    assert.equal(failRes.completed, 2, 'in-flight sibling must settle naturally, not be killed');
    assert.ok(joined.includes('BAD_STDOUT_MARKER') && joined.includes('BAD_STDERR_MARKER'), 'failing child stdout/stderr must be preserved verbatim');
    assert.equal(fs.readFileSync(path.join(tmp, 'sibling.clean'), 'utf8'), 'finished', 'in-flight sibling must finish cleanup without abrupt kill');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

await check('run-suite-cli-serial-flag-and-invalid-env-exit-nonzero', () => {
  assert.ok(fs.existsSync(runnerPath), 'run-suite.mjs must exist');
  const badEnv = spawnSync(process.execPath, [runnerPath], {
    cwd: here,
    encoding: 'utf8',
    env: { ...process.env, TEST_SUITE_CONCURRENCY: '0' },
  });
  assert.notEqual(badEnv.status, 0, 'invalid TEST_SUITE_CONCURRENCY=0 must fail-closed nonzero');
  assert.match(String(badEnv.stderr || '') + String(badEnv.stdout || ''), /concurrency/i);
});

// process.exit truncation guard — subprocess pipe-capture asserts full stderr/stdout intact.
// Windows pipe-mode stdout is async; process.exit() before flush could truncate PASS/FAIL/SUITE-SUMMARY
// and RUN-SUITE ERROR lines. These cases pin the contract: exit status correct AND diagnostic output complete.
await check('run-suite-error-output-not-truncated-under-pipe', () => {
  assert.ok(fs.existsSync(runnerPath), 'run-suite.mjs must exist');
  // Trigger RUN-SUITE ERROR path via TEST_SUITE_CONCURRENCY=0 (parseConcurrency throws in runSuiteCli try block)
  const res = spawnSync(process.execPath, [runnerPath], {
    cwd: here,
    encoding: 'utf8',
    env: { ...process.env, TEST_SUITE_CONCURRENCY: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 1, 'fail-closed must exit 1');
  const stderr = String(res.stderr || '');
  assert.match(stderr, /^RUN-SUITE ERROR: /, 'stderr must start with RUN-SUITE ERROR: prefix and not be truncated');
  assert.match(stderr, /concurrency/i, 'stderr must contain full diagnostic detail');
});

await check('run-suite-summary-output-not-truncated-under-pipe', () => {
  assert.ok(fs.existsSync(runnerPath), 'run-suite.mjs must exist');
  // Run suite with known failure: pass a single task that exits 1.
  // runSuiteCli calls process.exit(1) after runSuite logs SUITE-SUMMARY under pipe.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-pipe-'));
  try {
    fs.writeFileSync(path.join(tmp, 'bad.mjs'), 'console.log("BAD_MARKER"); process.exit(1);\n', 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ scripts: { 'test:one': 'node bad.mjs' } }),
      'utf8',
    );
    // Invoke runSuiteCli programmatically: import then spawn a minimal wrapper script that
    //   calls the exported API with suiteDir=tmp, batchKeys=['test:one'].
    const wrapperPath = path.join(tmp, 'invoke.mjs');
    const runnerUrl = new URL(`file:///${runnerPath.replace(/\\/g, '/')}`)
      .href
      .replace(/^file:\/\/\//, 'file:///');
    fs.writeFileSync(
      wrapperPath,
      `import { runSuiteCli } from '${runnerUrl}';\n` +
        `await runSuiteCli({ suiteDir: '${tmp.replace(/\\/g, '/')}', batchKeys: ['test:one'], priorityList: [], argv: [] });\n`,
      'utf8',
    );
    // spawnSync captures pipe; if process.exit truncates, SUITE-SUMMARY line will be incomplete/missing.
    const res = spawnSync(process.execPath, [wrapperPath], { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(res.status, 1, 'suite with failing member must exit 1');
    const stdout = String(res.stdout || '');
    const stderr = String(res.stderr || '');
    // On failure, diagnostic info may go to stderr (error path) or stdout (member output preservation)
    const output = stdout + stderr;
    assert.match(output, /SUITE-SUMMARY total=1 completed=1 passed=0 failed=1/, 'SUITE-SUMMARY line must be present and complete under pipe');
    assert.ok(stdout.includes('BAD_MARKER') || stderr.includes('BAD_MARKER'), 'failing member stdout must be preserved');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

console.log(failures === 0 ? 'RUN-SUITE-SELFTEST ALL OK' : 'RUN-SUITE-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);