// checks/run-suite.mjs — 零依赖跨文件有界并发测试调度器（ESM）。
// 事实单源：直接从同目录 package.json 既有批次脚本展开测试成员，绝不维护第二份硬编码文件清单。
// 调度策略：LPT（重型测试优先入队）+ 有界并发池；任一子进程非 0 / 信号终止 / spawn 错误即
// fail-closed 退出 1，完整保留失败子进程 stdout/stderr，并等待全部在途子进程自然收尾
// （不强杀，避免中断他人 finally 的临时目录清理造成磁盘残留）。
//
// 退出码分流契约（二态 fail-closed）：runner 自身坏（配置/CLI/未捕获异常）一律 exit 1 且 stderr
//   带 `RUN-SUITE ERROR:` 前缀；成员测试红靠 `SUITE-SUMMARY failed=` 区分。CI 侧若需三态分流
//   （0 绿/1 红/2 工具坏）须据该前缀，不得把 exit 1 一律读作测试红。本调度器有意取二态收敛。
// 无成员级超时是有意语义：不给单成员加超时上限，避免假阳性击杀慢而正确的成员；超时治理交给
//   CI/npm 外层与夹具级提速，不在调度器内做击杀。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHECKS_BATCH_KEYS = [
  'test:static',
  'test:workflows',
  'test:client',
  'test:e2e',
  'test:badges',
];

export const CHECKS_PRIORITY = [
  'golden-behavior.test.mjs',
  'execution-trace-selftest.mjs',
  'selftest.mjs',
  'sync-cleanup-workflow.test.mjs',
  'scoped-edit-mode-selftest.mjs',
  'replacement-contract-selftest.mjs',
  'platform-inventory-selftest.mjs',
  'auto-fill-pr-workflow-selftest.mjs',
];

const MEMBER_CMD_RE = /^node\s+(--test\s+)?([A-Za-z0-9_][A-Za-z0-9._/-]*\.mjs)$/;
const MAX_CONCURRENCY = 16;

export function defaultConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(4, Math.max(2, cpus - 1));
}

// 并发度解析：合法正整数照用（>16 钳制 16）；缺省用 defaultConcurrency()；
// 退化输入（''、'0'、'-2'、'1.5'、'4abc'、NaN、Infinity 等）一律 fail-closed 抛出，
// 绝不静默回落到默认值或 1（避免 --concurrency=0 或拼写错误被吞成静默串行/假绿）。
export function parseConcurrency(raw, fallback = defaultConcurrency()) {
  if (raw === undefined || raw === null) return fallback;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error('invalid concurrency value (must be positive integer): ' + JSON.stringify(raw));
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error('invalid concurrency integer: ' + JSON.stringify(raw));
  }
  return Math.min(MAX_CONCURRENCY, n);
}

export function parseCliArgs(argv) {
  let serial = false;
  let concurrencyRaw;
  let batch = null;
  let verbose = false;
  for (const arg of argv) {
    if (arg === '--serial') serial = true;
    else if (arg === '--verbose') verbose = true;
    else if (arg.startsWith('--concurrency=')) concurrencyRaw = arg.slice('--concurrency='.length);
    else if (arg.startsWith('--batch=')) {
      batch = arg.slice('--batch='.length).trim();
      if (!batch) throw new Error('empty --batch value');
    } else throw new Error('unknown CLI flag: ' + arg);
  }
  if (serial && concurrencyRaw !== undefined && concurrencyRaw.trim() !== '1') {
    throw new Error('conflicting flags: --serial cannot be combined with --concurrency=' + concurrencyRaw);
  }
  return { serial, concurrencyRaw, batch, verbose };
}

// 批次单源展开：批次键集为入参（由调用方常量给定，避免第二事实源），逐段校验单文件形态、
// 磁盘在场与跨批次唯一性；任何退化输入结构化抛出，绝不跳过或静默去重。
export function parsePackageMembers(pkg, batchKeys, suiteDir) {
  if (!pkg || typeof pkg !== 'object' || !pkg.scripts || typeof pkg.scripts !== 'object') {
    throw new Error('invalid package.json: missing scripts object');
  }
  const members = [];
  const seen = new Set();
  for (const key of batchKeys) {
    const script = pkg.scripts[key];
    if (typeof script !== 'string' || !script.trim()) {
      throw new Error('missing batch script in package.json: ' + key);
    }
    for (const part of script.split('&&')) {
      const cmd = part.trim();
      if (!cmd) throw new Error('empty command segment in batch script: ' + key);
      const m = MEMBER_CMD_RE.exec(cmd);
      if (!m) throw new Error('invalid/unparseable batch member command in ' + key + ': ' + cmd);
      const isNodeTest = Boolean(m[1]);
      const file = m[2];
      if (seen.has(file)) throw new Error('duplicate suite member across batches: ' + file);
      if (file.split('/').some((seg) => seg === '..')) throw new Error('member path must not contain .. segment: ' + file);
      if (!fs.existsSync(path.join(suiteDir, file))) throw new Error('missing suite member file on disk: ' + file);
      seen.add(file);
      members.push({ key, cmd, file, argv: isNodeTest ? ['--test', file] : [file] });
    }
  }
  return members;
}

// LPT 排序：仅决定入队顺序，不增删任务；未登记权重的脚本按原批次顺序跟排（稳定）。
export function orderTasks(tasks, priorityList = []) {
  const rank = new Map();
  priorityList.forEach((f, idx) => rank.set(f, idx));
  const fallbackRank = priorityList.length;
  return tasks
    .map((task, idx) => ({ task, idx, prio: rank.has(task.file) ? rank.get(task.file) : fallbackRank }))
    .sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.idx - b.idx))
    .map((x) => x.task);
}

function runOneTask(task, suiteDir, env) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      const durationMs = Date.now() - start;
      const ok = !spawnError && code === 0 && signal === null;
      resolve({ task, ok, code, signal, spawnError, durationMs, stdout, stderr });
    };
    const child = spawn(process.execPath, task.argv, { cwd: suiteDir, stdio: ['ignore', 'pipe', 'pipe'], env });
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

export async function runSuite({ tasks, suiteDir, concurrency, verbose = false, env = process.env, onLog = (line) => console.log(line) }) {
  const wallStart = Date.now();
  const queue = tasks.slice();
  const results = [];
  const workerCount = Math.max(1, Math.min(concurrency, queue.length));
  const worker = async () => {
    while (queue.length > 0) {
      const task = queue.shift();
      const r = await runOneTask(task, suiteDir, env);
      results.push(r);
      if (r.ok) {
        onLog(`PASS ${task.file} (${r.durationMs}ms)`);
        if (verbose && r.stdout.trim()) onLog(r.stdout.trimEnd());
      } else {
        const errTag = r.spawnError ? `spawnError=${r.spawnError.message}` : `exit=${r.code} signal=${r.signal || 'none'}`;
        onLog(`FAIL ${task.file} (${errTag}, ${r.durationMs}ms)`);
        if (r.stdout.trim()) onLog('--- STDOUT [' + task.file + '] ---\n' + r.stdout.trimEnd());
        if (r.stderr.trim()) onLog('--- STDERR [' + task.file + '] ---\n' + r.stderr.trimEnd());
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const wallMs = Date.now() - wallStart;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const slowest = results.slice().sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  onLog('TOP-SLOWEST: ' + slowest.map((r) => `${r.task.file}=${r.durationMs}ms`).join(', '));
  onLog(`SUITE-SUMMARY total=${tasks.length} completed=${results.length} passed=${passed} failed=${failed} concurrency=${concurrency} wall_ms=${wallMs}`);
  return { ok: failed === 0 && results.length === tasks.length, total: tasks.length, completed: results.length, passed, failed, wallMs, results };
}

export async function runSuiteCli({ suiteDir, batchKeys, priorityList, argv = process.argv.slice(2), env = process.env }) {
  try {
    const cli = parseCliArgs(argv);
    if (cli.batch && !batchKeys.includes(cli.batch)) {
      throw new Error('unknown --batch key (not in registered batchKeys): ' + cli.batch);
    }
    const activeKeys = cli.batch ? [cli.batch] : batchKeys;
    const envRaw = Object.prototype.hasOwnProperty.call(env, 'TEST_SUITE_CONCURRENCY')
      ? env.TEST_SUITE_CONCURRENCY
      : undefined;
    const concurrency = cli.serial
      ? 1
      : parseConcurrency(cli.concurrencyRaw !== undefined ? cli.concurrencyRaw : envRaw);
    const pkg = JSON.parse(fs.readFileSync(path.join(suiteDir, 'package.json'), 'utf8'));
    const members = parsePackageMembers(pkg, activeKeys, suiteDir);
    const ordered = orderTasks(members, priorityList);
    const summary = await runSuite({ tasks: ordered, suiteDir, concurrency, verbose: cli.verbose, env });
    // Use process.exitCode instead of process.exit() to allow async stdout/stderr flush on pipes.
    // process.exit() on piped output may truncate before buffer flush; exitCode defers exit to natural
    // event loop drain, ensuring PASS/FAIL/SUITE-SUMMARY lines complete emission.
    process.exitCode = summary.ok ? 0 : 1;
  } catch (err) {
    console.error('RUN-SUITE ERROR: ' + String((err && err.message) || err));
    // Preserve full error diagnostics on pipes via exitCode; async flush completes stderr emission.
    process.exitCode = 1;
  }
}

// 1310：isMain 归一——经符号链接调用时 argv[1] 保留链接路径而 import.meta.url 已解析为真实路径，
//   裸比对不匹配 → CLI 静默无动作。两侧都经 realpathSync 规范化后比对（解析失败回退 path.resolve）。
const isMainPath = (p) => { try { return fs.realpathSync(String(p)); } catch { return path.resolve(String(p)); } };
const isMain = process.argv[1] && isMainPath(process.argv[1]) === isMainPath(fileURLToPath(import.meta.url));
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  await runSuiteCli({ suiteDir: here, batchKeys: CHECKS_BATCH_KEYS, priorityList: CHECKS_PRIORITY });
}