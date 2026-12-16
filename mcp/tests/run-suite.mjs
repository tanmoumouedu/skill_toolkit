// mcp/tests/run-suite.mjs — MCP 测试套件跨文件有界并发调度入口（复用 checks/run-suite.mjs 单源核心）。
// 仅存在于 dev 分支 mcp/tests/（branch-parity FORBIDDEN_IN_PRODUCTS 已宣告 dev-only，不入产物投影）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuiteCli } from '../../checks/run-suite.mjs';

export const MCP_BATCH_KEYS = [
  'test:contract',
  'test:regress',
  'test:closure',
  'test:policy',
  'test:ledger',
  'test:surface',
];

export const MCP_PRIORITY = [
  'tests/plan-governor-regress.mjs',
  'tests/ledger-scan-selftest.mjs',
  'tests/state-contract-selftest.mjs',
  'tests/verify-commit-closure-helper-selftest.mjs',
  'tests/lease-surface-lock-selftest.mjs',
  'tests/whitelist-audit.mjs',
];

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  await runSuiteCli({ suiteDir, batchKeys: MCP_BATCH_KEYS, priorityList: MCP_PRIORITY });
}