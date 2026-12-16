// checks/test-chain-coverage-selftest.mjs — 测试链分批完整性钉
// 期望值由契约推导：两侧 scripts.test 绑定零依赖调度器（run-suite.mjs）；调度器绑定的批次键集
// 与本钉逐字一致，且经单源解析器展开的成员集 == 批次脚本并集（无重复、成员格式合法且在场）；
// 根 test:final-gate 三段逐字完好（并行调度不得稀释终局闸）。批次全绿≠全量绿，终局仍以 final-gate 为准。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKS_BATCH_KEYS, parsePackageMembers } from './run-suite.mjs';
import { MCP_BATCH_KEYS } from '../mcp/tests/run-suite.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const splitChain = (s) => String(s || '').split('&&').map((x) => x.trim()).filter(Boolean);
const checksPkg = readJson(path.join(root, 'checks', 'package.json'));
const mcpPkg = readJson(path.join(root, 'mcp', 'package.json'));
const rootPkg = readJson(path.join(root, 'package.json'));

// 批次键集（单一事实源：本钉；两侧 package.json 的批次脚本与调度器键集按此对账）。
const BATCH_KEYS = {
  checks: ['test:static', 'test:workflows', 'test:client', 'test:e2e', 'test:badges'],
  mcp: ['test:contract', 'test:regress', 'test:closure', 'test:policy', 'test:ledger', 'test:surface'],
};
const RUNNER_BINDINGS = {
  checks: { script: 'node run-suite.mjs', keys: CHECKS_BATCH_KEYS },
  mcp: { script: 'node tests/run-suite.mjs', keys: MCP_BATCH_KEYS },
};

for (const dir of ['checks', 'mcp']) {
  const pkg = dir === 'checks' ? checksPkg : mcpPkg;
  const binding = RUNNER_BINDINGS[dir];
  check('test-chain-coverage-' + dir + '-runner-bound',
    String(pkg.scripts.test || '').trim() === binding.script,
    'actual=' + JSON.stringify(pkg.scripts.test) + ' expected=' + JSON.stringify(binding.script));
  check('test-chain-coverage-' + dir + '-runner-keys-match',
    JSON.stringify(binding.keys) === JSON.stringify(BATCH_KEYS[dir]),
    JSON.stringify(binding.keys));
  const batch = [];
  for (const key of BATCH_KEYS[dir]) {
    if (!pkg.scripts[key]) { check('test-chain-coverage-' + dir + '-batch-' + key, false, '批次脚本缺失：' + key); continue; }
    batch.push(...splitChain(pkg.scripts[key]));
  }
  const uniqueCount = new Set(batch).size;
  check('test-chain-coverage-' + dir + '-batch-no-duplicates',
    uniqueCount === batch.length,
    'total=' + batch.length + ' unique=' + uniqueCount);
  let resolved = [];
  let resolveErr = null;
  try {
    resolved = parsePackageMembers(pkg, binding.keys, path.join(root, dir)).map((m) => m.cmd);
  } catch (e) {
    resolveErr = String((e && e.message) || e);
  }
  const a = resolved.slice().sort().join('\n');
  const b = batch.slice().sort().join('\n');
  check('test-chain-coverage-' + dir + '-union-equals-chain', resolveErr === null && a === b,
    resolveErr ? 'resolveErr=' + resolveErr : ('runner=' + resolved.length + ' batch=' + batch.length));
  const missing = [];
  for (const cmd of batch) {
    const m = /^node\s+(?:--test\s+)?(\S+\.mjs)$/.exec(cmd);
    if (!m) { missing.push(cmd + ' (无法解析成员)'); continue; }
    if (!fs.existsSync(path.join(root, dir, m[1]))) missing.push(cmd);
  }
  check('test-chain-coverage-' + dir + '-members-exist', missing.length === 0, missing.join(' | '));
}

const finalGate = splitChain(rootPkg.scripts['test:final-gate']);
// 三段值域由「攻击台账对账机制整套退役」决策推导，非抄录实现。
const EXPECTED_GATE = ['npm test --prefix checks', 'npm test --prefix mcp', 'node checks/build-agents.mjs --check'];
check('test-chain-coverage-final-gate-intact', JSON.stringify(finalGate) === JSON.stringify(EXPECTED_GATE), JSON.stringify(finalGate));

console.log('summary: invariants=test-chain-coverage failures=' + failures);
process.exit(failures === 0 ? 0 : 1);