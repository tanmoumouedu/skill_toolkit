// 常驻不变式检查入口：遍历仓库文档 → 分类 → 跑检测器 → 打印 OK/FAIL 与汇总 → 置退出码。
// 退出码：0 = 全部通过；1 = 存在违反。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allInvariantIds,
  classify,
  runAll,
  SCAN_ROOTS,
  scanEntryDirNames,
  unclassifiedPlatformFiles,
  unscannedRoots,
} from './invariants.mjs';
// 新鲜度闸直连命名导入：空桩期守卫删除——导出缺失时 ESM 链接期即抛 SyntaxError（fail-loud），
// 杜绝「守卫降级为空函数导致闸静默停用而输出逐字不变」的失效模式。
import { checkFreshness, freshnessFailures } from './build-agents.mjs';
import { loadGovernanceSchema } from './governance-schema.mjs';
import { evaluateSchemaRules } from './schema-rule-executor.mjs';
import { checkParity, loadParity } from './tool-table-parity.mjs';
import { checkCommandBoundaryParity, loadCommandBoundaryParity } from './command-boundary-parity.mjs';
import { branchParityGate, BRANCH_PARITY_GATE_IDS } from './branch-parity.mjs';
import { RUNTIME_GATE_IDS } from './registry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
}

const abs = [];
for (const r of SCAN_ROOTS) {
  const d = path.join(root, r);
  if (fs.existsSync(d)) walk(d, abs);
}

let failures = 0;
const violations = [];
const pushGate = (id, p, msg) => violations.push({ id, path: p, msg });
// 闸 A：扫描根差集 fail-loud——SCAN_ROOTS 硬编码意味着新顶层平台目录从不被 walk，其下文件
// 对全部闸门不可达；未登记顶层目录必须在此大声报错，严禁静默跳过。点目录、显式登记的
// 非平台工具根（NON_PLATFORM_ROOTS）与本地构建产物根（BUILD_ARTIFACT_ROOTS，如 node_modules）
// 不触发；新增平台须显式登记 SCAN_ROOTS 与 CLASSES/键集。
const entryDirNames = scanEntryDirNames(
  fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
);
for (const r of unscannedRoots(entryDirNames, SCAN_ROOTS)) {
  pushGate('unscanned-root-directory', r, '顶层目录未登记扫描根或非平台根（SCAN_ROOTS/NON_PLATFORM_ROOTS），其下文件全部闸门不可达——新平台须显式登记 SCAN_ROOTS 与 CLASSES/键集，非平台工具目录须显式登记 NON_PLATFORM_ROOTS，本地构建产物根须显式登记 BUILD_ARTIFACT_ROOTS');
}
const allFiles = abs
  .map((p) => ({
    path: path.relative(root, p).split(path.sep).join('/'),
    text: fs.readFileSync(p, 'utf8'),
  }));
// 闸 B：未登记平台 fail-loud——已扫描根内平台治理/代理形态文件未被 CLASSES 登记即在此大声
// 报错，严禁随 classify 过滤静默丢弃。新增平台须显式登记 CLASSES 与逐平台键集
// （AGENT_KEYS/PRIVATE_AGENT_KEYS，键集不可自动推导）。
for (const p of unclassifiedPlatformFiles(allFiles)) {
  pushGate('unclassified-platform-file', p, '平台治理/代理文件未登记扫描分类（CLASSES 未含该平台），闸门对其静默失效——新增平台须显式登记 CLASSES 与键集');
}
const files = allFiles
  .filter((f) => classify(f.path) !== null)
  .sort((x, y) => (x.path < y.path ? -1 : 1));

// 租约占用闸扫描面补全：规则名义面（LEASE_TOKEN_FILE_RE）含 mcp 根源文件，而 walk 只采
// SCAN_ROOTS 的 .md——mcp/plan-governor.js 等对闸门不可达（名义正则死面）。显式登记租约
// 相关源文件注入租约专用文件集（runAll 第二参），不入全量不变式文件集（代码文件不受
// 文档类闸判）。缺文件跳过（登记面与磁盘同源于本仓）。
const LEASE_SCAN_SOURCE_FILES = ['mcp/plan-governor.js', 'mcp/ledger-scan-core.cjs', 'mcp/webui.js', 'mcp/webui-client.html'];
const leaseScanFiles = [...files];
for (const rel of LEASE_SCAN_SOURCE_FILES) {
  const leasePath = path.join(root, rel);
  if (fs.existsSync(leasePath)) leaseScanFiles.push({ path: rel, text: fs.readFileSync(leasePath, 'utf8') });
}

violations.push(...runAll(files, leaseScanFiles));
let schemaRuleFailures = null;
try {
  const schema = loadGovernanceSchema(root);
  const ruleIds = new Set((schema.ruleExecutor && schema.ruleExecutor.rules || []).map((r) => r.id));
  // 必需规则全集从登记表派生（RUNTIME_GATE_IDS 中 schema-rule-* 前缀项去前缀），杜绝
  //   硬编码清单落后于登记面导致缺规则静默通过。
  const requiredIds = RUNTIME_GATE_IDS.filter((id) => id.startsWith('schema-rule-')).map((id) => id.slice('schema-rule-'.length));
  const missingIds = requiredIds.filter((id) => !ruleIds.has(id));
  if (missingIds.length > 0) throw new Error('missing required rule ids: ' + missingIds.join(','));
  schemaRuleFailures = evaluateSchemaRules(files, { root, schema, requiredRuleIds: requiredIds });
} catch (err) {
  violations.push({ id: 'generated-product-spec-error', path: 'spec', msg: 'schema rule executor 装载失败: ' + (err && err.message || err) });
}
if (schemaRuleFailures) violations.push(...schemaRuleFailures);
// 新鲜度闸（build-freshness-check）：generated-product-stale 已在 invariants.mjs FRESHNESS_GATE_IDS
// 登记，与其他登记 id 同一 OK/FAIL 循环出报表（零违规时输出 OK generated-product-stale，正向在场
// 证据）；违规计入 violations= 汇总行（口径统一：violations=0 即全绿）。spec 树不存在 / files 为空
// = 编译未启用，空真不触发（不该触发域）。坏配置（loadSpec fail-loud）经 freshnessFailures 翻译为
// 独立 id generated-product-spec-error 的 FAIL 行（与产物陈旧 generated-product-stale 可区分），
// 不再裸堆栈击穿（风格归一）。
const freshGate = freshnessFailures(checkFreshness, root);
if (freshGate.specError !== null) {
  violations.push({ id: 'generated-product-spec-error', path: 'spec', msg: '新鲜度闸无法评估（spec/manifest 装载失败，非产物陈旧）: ' + freshGate.specError });
}
for (const stalePath of freshGate.payload) {
  violations.push({ id: 'generated-product-stale', path: stalePath, msg: 'spec 已变更而三端产物未重生成，运行 node checks/build-agents.mjs 重生成' });
}
// 工具表对账闸（freshness-style）：server tools/list vs Kilo/ZCode 能力声明；装载失败归 tool-parity-load-fault。
try {
  const parity = checkParity(loadParity(root));
  for (const v of parity.violations) violations.push({ id: v.id, path: v.tool, msg: v.msg });
} catch (err) {
  violations.push({ id: 'tool-parity-load-fault', path: 'mcp/plan-governor.js', msg: '工具表对账装载失败（非缺声明）: ' + (err && err.message || err) });
}
// 命令边界三源对账闸：mcp/plan-governor.js 为执法单源；宿主 jsonc 差异只告警，
//   冲突/文档回退完整键表/缺单源指针才计 violations；装载失败归专用 load-fault id。
try {
  const boundary = checkCommandBoundaryParity(loadCommandBoundaryParity(root));
  for (const v of boundary.violations) violations.push({ id: v.id, path: v.path, msg: v.msg });
  for (const w of boundary.warnings || []) console.log(`WARN ${w.id} ${w.path} :: ${w.msg}`);
} catch (err) {
  violations.push({ id: 'command-boundary-parity-load-fault', path: 'mcp/plan-governor.js', msg: '命令边界对账装载失败（非文档回退）: ' + (err && err.message || err) });
}
// 分支二象漂移对账闸（freshness-style）：显式三态——未设置＝"不该触发域"（SKIP 行明示，非对账通过）；
// 显式设置但路径不存在或不是目录＝配置无效（FAIL branch-parity-config-invalid 判红且非零退出——
// 配置写错不得冒充检查通过，由维护者判定）；有效＝实际比较两棵树（OK/FAIL 按闸结果）。
// 不做 ../products-dev 自动探测——过渡期 products worktree 由 dev 克隆而来，git rm --cached 后
// checks/spec/mcp/tests 仍在磁盘（仅去跟踪），自动探测会误红；真树对账须显式指向干净检出
// （如投影提交后 git worktree add ../products-clean products 再设 env）。
// 逻辑正确性由 branch-parity-selftest 常驻证明；三态输出行为由 golden-behavior 三态测试钉死。
const productsRootRaw = process.env.BRANCH_PARITY_PRODUCTS_ROOT;
const productsRootState = (() => {
  // 显式设置（含空串）＝在触发域内；空串是配置错误而非未设置——不得冒充 SKIP 退出 0。
  if (productsRootRaw === undefined) return 'unset';
  if (!productsRootRaw) return 'invalid';
  try {
    const st = fs.statSync(productsRootRaw, { throwIfNoEntry: false });
    return st && st.isDirectory() ? 'valid' : 'invalid';
  } catch { return 'invalid'; }
})();
const productsRoot = productsRootState === 'valid' ? path.resolve(productsRootRaw) : null;
if (productsRootState === 'invalid') {
  // 未登记 id → 本文件尾部兜底面打 FAIL 并计入 failures（非零退出）；不注册进 allInvariantIds——
  // 注册反而会在闸未运行时打出假 OK 行，与三态契约相悖。
  violations.push({ id: 'branch-parity-config-invalid', path: productsRootRaw, msg: '显式配置的 BRANCH_PARITY_PRODUCTS_ROOT 不存在或不是目录——配置无效不得静默跳过' });
}
if (productsRoot) {
  for (const v of branchParityGate(root, productsRoot)) violations.push(v);
}
const branchParityIds = new Set(BRANCH_PARITY_GATE_IDS);
for (const id of allInvariantIds()) {
  const group = violations.filter((v) => v.id === id);
  if (group.length === 0) {
    // 闸未实际运行时六个 branch-parity id 不得出 OK 假绿行——SKIP 明示原因。
    if (branchParityIds.has(id) && productsRootState !== 'valid') {
      console.log(`SKIP ${id} (BRANCH_PARITY_PRODUCTS_ROOT ${productsRootState === 'unset' ? '未设置——不该触发域' : '配置无效——闸未运行'})`);
      continue;
    }
    console.log(`OK   ${id}`);
    continue;
  }
  for (const g of group) {
    failures += 1;
    console.log(`FAIL ${id} ${g.path} :: ${g.msg}`);
  }
}

// 未登记进登记表的 id 也要暴露，避免"加了断言却忘了登记"导致静默失效
for (const v of violations) {
  if (!allInvariantIds().includes(v.id)) {
    failures += 1;
    console.log(`FAIL ${v.id} ${v.path} :: ${v.msg}`);
  }
}

console.log(`scanned=${files.length} invariants=${allInvariantIds().length} violations=${violations.length}`);
console.log(failures === 0 ? 'TOOLKIT-INVARIANTS ALL OK' : 'TOOLKIT-INVARIANTS FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
