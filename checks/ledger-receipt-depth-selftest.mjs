// ledger-receipt-depth-selftest.mjs — ROUTINE 最小 receipt 深度 vs GOVERNED 全套深度契约单测。
// [PASS-RED] 期望从契约推导：ROUTINE 只校验 canonical base fields（schema/scanner/params/state），
//   对 counts/excluded/hitsFingerprint 漂移不判红；GOVERNED 仍全套校验。
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const core = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'ledger-scan-core.cjs'));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const params = core.normalizeParams({ reviewMode: 'single', scanMode: 'fine', scopeDirs: ['.'], domainWords: [], selfReferenceMode: 'external' }, REPO_ROOT);
const actual = core.scanLedger({ workspace: REPO_ROOT, params });
const token = core.encodeReceipt({
  schema: core.RECEIPT_SCHEMA,
  scannerSha256: actual.scannerSha256,
  params,
  state: actual.state,
  counts: actual.counts,
  excluded: actual.excluded,
  hitsFingerprint: actual.hitsFingerprint,
});

const drifted = {
  ...actual,
  counts: { high: actual.counts.high + 1, medium: actual.counts.medium, low: actual.counts.low },
  excluded: actual.excluded + 1,
  hitsFingerprint: '0'.repeat(64),
};

const routine = core.verifyReceipt(token, params, drifted, { depth: 'minimal' });
check('routine-receipt-minimal-depth-ignores-summary-drift', routine.ok === true, JSON.stringify(routine.errors));
const governed = core.verifyReceipt(token, params, drifted, { depth: 'full' });
check('governed-receipt-full-depth-detects-summary-drift', governed.ok === false && governed.errors.length >= 3, JSON.stringify(governed.errors));
const defaultFull = core.verifyReceipt(token, params, drifted);
check('receipt-default-depth-is-full', defaultFull.ok === false, JSON.stringify(defaultFull.errors));

// —— 红夹具：解码为 JSON null 的回执必须返回结构化错误（契约：verifyReceipt 不抛 TypeError）——
{
  const nullToken = Buffer.from('null', 'utf8').toString('base64url');
  let nullRes = null, nullErr = null;
  try { nullRes = core.verifyReceipt(nullToken, params, actual, { depth: 'full' }); } catch (err) { nullErr = err; }
  check('receipt-json-null-structured-error', !nullErr && nullRes.ok === false && nullRes.receipt === null && nullRes.depth === 'full' && nullRes.errors.includes('ledger-receipt-schema-invalid') && nullRes.errors.includes('ledger-receipt-scanner-mismatch'), nullErr ? 'threw ' + nullErr.name + ': ' + nullErr.message : JSON.stringify(nullRes.errors));
}

console.log(failures === 0 ? 'LEDGER-RECEIPT-DEPTH-SELFTEST ALL OK' : 'LEDGER-RECEIPT-DEPTH-SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
