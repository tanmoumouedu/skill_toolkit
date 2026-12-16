// checks/branch-parity-selftest.mjs — branch-parity.mjs 契约测试（Red-Light）。
// 断言名与攻击面台账逐字对齐：branch-parity-main-excludes-dev-only /
//   branch-parity-coderabbit-and-syncupstream / branch-parity-no-symlink-in-deliverables /
//   branch-parity-paths-literal / branch-parity-no-glob-paths。
// 另加核心漂移对账正反例（branch-parity-drift-detected / branch-parity-allowdiff-respected）。
// 合成两分支夹具驱动，期望值由行为契约推导，不抄录实现。零外部依赖。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOW_DIFF,
  checkMainExcludesDevOnly,
  checkCoderabbitAndSyncupstream,
  checkNoSymlink,
  checkPathsLiteral,
  checkNoGlob,
  compareTrees,
  branchParityGate,
} from './branch-parity.mjs';

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}

const CODERABBIT_DEV_OK = 'reviews:\n  auto_review:\n    base_branches:\n      - "^wip$"\n      - "^dev$"\n';
const CODERABBIT_MAIN_OK = 'reviews:\n  auto_review:\n    base_branches:\n      - "^wip$"\n  path_filters:\n    - "!**/node_modules/**"\n';

// 建临时树：files 为相对 posix 路径数组或 {path, content}；内容缺省 'x'。
function mkTree(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-fixture-'));
  for (const e of entries) {
    const rel = typeof e === 'string' ? e : e.path;
    const content = typeof e === 'string' ? 'x' : (e.content ?? 'x');
    const p = path.join(root, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return root;
}
const rm = (r) => fs.rmSync(r, { recursive: true, force: true });

// 1) branch-parity-main-excludes-dev-only：products 禁带 checks/spec/mcp/tests/dev-only
{
  const clean = mkTree(['mcp/plan-governor.js', '.github/workflows/auto-fill-pr.yml']);
  const dirty = mkTree(['mcp/plan-governor.js', 'checks/attack-ledger.mjs']);
  const cleanRes = checkMainExcludesDevOnly(clean);
  const dirtyRes = checkMainExcludesDevOnly(dirty);
  check('branch-parity-main-excludes-dev-only',
    cleanRes.ok === true && dirtyRes.ok === false
      && (dirtyRes.violations || []).some((v) => String(v.path).includes('checks')),
    JSON.stringify({ clean: cleanRes, dirty: dirtyRes }));
  rm(clean); rm(dirty);
}

// 2) branch-parity-coderabbit-and-syncupstream
{
  const devOk = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_DEV_OK }]);
  const prodOk = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK }]);
  const okRes = checkCoderabbitAndSyncupstream({ devRoot: devOk, productsRoot: prodOk });

  const devNoDev = mkTree([{ path: '.coderabbit.yaml', content: 'base_branches:\n  - "^wip$"\n' }]);
  const noDevRes = checkCoderabbitAndSyncupstream({ devRoot: devNoDev, productsRoot: prodOk });

  const prodBlocked = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK + '    - "!kilocode/**"\n' }]);
  const blockedRes = checkCoderabbitAndSyncupstream({ devRoot: devOk, productsRoot: prodBlocked });

  const prodSync = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK }, '.github/workflows/sync-upstream.yml']);
  const syncRes = checkCoderabbitAndSyncupstream({ devRoot: devOk, productsRoot: prodSync });

  check('branch-parity-coderabbit-and-syncupstream',
    okRes.ok === true && noDevRes.ok === false && blockedRes.ok === false && syncRes.ok === false,
    JSON.stringify({ ok: okRes, noDev: noDevRes, blocked: blockedRes, sync: syncRes }));
  rm(devOk); rm(prodOk); rm(devNoDev); rm(prodBlocked); rm(prodSync);
}

// 3) branch-parity-no-symlink-in-deliverables
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-symlink-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-symlink-out-'));
  fs.writeFileSync(path.join(outside, 'real.js'), 'x');
  const linkPath = path.join(base, 'mcp', 'ledger.js');
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  let linked = false;
  try { fs.symlinkSync(path.join(outside, 'real.js'), linkPath, 'file'); linked = true; } catch { /* 无权限 SKIP */ }
  const normal = mkTree(['mcp/ledger.js']);
  const normalRes = checkNoSymlink(normal, ['mcp/ledger.js']);
  if (linked) {
    const linkRes = checkNoSymlink(base, ['mcp/ledger.js']);
    check('branch-parity-no-symlink-in-deliverables', normalRes.ok === true && linkRes.ok === false, JSON.stringify({ normal: normalRes, link: linkRes }));
  } else {
    check('branch-parity-no-symlink-in-deliverables', normalRes.ok === true, 'symlink unavailable; positive-only ' + JSON.stringify(normalRes));
  }
  rm(base); rm(outside); rm(normal);
}

// 4) branch-parity-paths-literal
{
  const good = checkPathsLiteral(['mcp/ledger-scan-core.cjs', 'README.md', 'skills/foo/']);
  const traversal = checkPathsLiteral(['../etc/passwd']);
  const absolute = checkPathsLiteral(['/abs/path']);
  const nonString = checkPathsLiteral([{ path: 'x' }]);
  check('branch-parity-paths-literal',
    good.ok === true && traversal.ok === false && absolute.ok === false && nonString.ok === false,
    JSON.stringify({ good, traversal, absolute, nonString }));
}

// 5) branch-parity-no-glob-paths
{
  const good = checkNoGlob(['skills/foo/SKILL.md', 'mcp/plan-governor.js']);
  const star = checkNoGlob(['skills/*/SKILL.md']);
  const brace = checkNoGlob(['skills/{a,b}/SKILL.md']);
  const dollar = checkNoGlob(['skills/$name/SKILL.md']);
  check('branch-parity-no-glob-paths',
    good.ok === true && star.ok === false && brace.ok === false && dollar.ok === false,
    JSON.stringify({ good, star, brace, dollar }));
}

// 6) branch-parity-drift-detected：逐字节漂移与缺件
{
  const dev = mkTree([{ path: 'mcp/x.cjs', content: 'same' }, { path: 'skills/foo/SKILL.md', content: 'v1' }]);
  const prodSame = mkTree([{ path: 'mcp/x.cjs', content: 'same' }, { path: 'skills/foo/SKILL.md', content: 'v1' }]);
  const prodDrift = mkTree([{ path: 'mcp/x.cjs', content: 'same' }, { path: 'skills/foo/SKILL.md', content: 'v2' }]);
  const prodMissing = mkTree([{ path: 'mcp/x.cjs', content: 'same' }]);
  const deliverables = ['mcp/x.cjs', 'skills/foo/SKILL.md'];
  const sameRes = compareTrees(dev, prodSame, { deliverables });
  const driftRes = compareTrees(dev, prodDrift, { deliverables });
  const missingRes = compareTrees(dev, prodMissing, { deliverables });
  check('branch-parity-drift-detected',
    sameRes.ok === true && driftRes.ok === false && missingRes.ok === false
      && (driftRes.violations || []).some((v) => v.reason === 'content-drift')
      && (missingRes.violations || []).some((v) => v.reason === 'missing-in-products'),
    JSON.stringify({ same: sameRes, drift: driftRes, missing: missingRes }));
  rm(dev); rm(prodSame); rm(prodDrift); rm(prodMissing);
}

// 7) branch-parity-allowdiff-respected：白名单项差异不判红
{
  const dev = mkTree([{ path: 'README.md', content: 'dev readme' }, { path: 'mcp/x.cjs', content: 'same' }]);
  const prod = mkTree([{ path: 'README.md', content: 'main readme' }, { path: 'mcp/x.cjs', content: 'same' }]);
  const res = compareTrees(dev, prod, { deliverables: ['README.md', 'mcp/x.cjs'] });
  check('branch-parity-allowdiff-respected', res.ok === true && ALLOW_DIFF.has('README.md'), JSON.stringify(res));
  rm(dev); rm(prod);
}

// 8) branch-parity-gate-ids-tagged：聚合入口把漂移归入登记 id（run.mjs 常驻闸消费面）
{
  const dev = mkTree([{ path: 'mcp/x.cjs', content: 'a' }]);
  const prod = mkTree([{ path: 'mcp/x.cjs', content: 'b' }]);
  const tagged = branchParityGate(dev, prod, { deliverables: ['mcp/x.cjs'] });
  check('branch-parity-gate-ids-tagged', tagged.some((v) => v.id === 'branch-parity-deliverable-drift' && v.path === 'mcp/x.cjs'), JSON.stringify(tagged));
  rm(dev); rm(prod);
}

// 9) branch-parity-eol-insensitive：仅 CRLF/LF 差异不判漂移（checkout EOL 噪声，git 按 eol=lf 归一），
//    真实内容差异仍判红。原因：同一 LF blob 在两处 checkout 因 autocrlf/eol 落地不同字节。
{
  const dev = mkTree([{ path: 'mcp/x.cjs', content: 'a\r\nb\r\nc' }]);
  const prodEol = mkTree([{ path: 'mcp/x.cjs', content: 'a\nb\nc' }]);
  const prodReal = mkTree([{ path: 'mcp/x.cjs', content: 'a\nb\nd' }]);
  const eolRes = compareTrees(dev, prodEol, { deliverables: ['mcp/x.cjs'] });
  const realRes = compareTrees(dev, prodReal, { deliverables: ['mcp/x.cjs'] });
  check('branch-parity-eol-insensitive', eolRes.ok === true && realRes.ok === false, JSON.stringify({ eolRes, realRes }));
  rm(dev); rm(prodEol); rm(prodReal);
}

// 10) branch-parity-parent-symlink-chain：交付项父目录链含既有链接目录（指向 root 外树）→
//     reason=parent-symlink 且跳过展开（否则 expandDeliverableFiles 经链接把外树文件收走）。
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-parent-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-parent-out-'));
  fs.writeFileSync(path.join(outside, 'secret.js'), 'x');
  fs.mkdirSync(path.join(base, 'skills'), { recursive: true });
  const linkPath = path.join(base, 'skills', 'link');
  let linked = false;
  try { fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch { /* 无权限降级 */ }
  if (linked) {
    const res = checkNoSymlink(base, ['skills/link/plan-file-first/']);
    check('branch-parity-parent-symlink-chain',
      res.ok === false && (res.violations || []).some((v) => v.reason === 'parent-symlink')
        && !(res.violations || []).some((v) => String(v.path).includes('secret')),
      JSON.stringify(res));
  } else {
    check('branch-parity-parent-symlink-chain', true, 'SKIP 环境限制：无法创建目录链接（夹具不可得）');
  }
  rm(base); rm(outside);
}

// 11) branch-parity-only-in-products：products 端交付目录多放 dev 端不存在的文件 →
//     reason=only-in-products（反向对账，防单向枚举漏报）。
{
  const dev = mkTree([{ path: 'mcp/x.cjs', content: 'a' }]);
  const prod = mkTree([{ path: 'mcp/x.cjs', content: 'a' }, { path: 'mcp/extradrop.js', content: 'b' }]);
  const res = compareTrees(dev, prod, { deliverables: ['mcp/'] });
  check('branch-parity-only-in-products',
    res.ok === false && (res.violations || []).some((v) => v.reason === 'only-in-products' && v.path === 'mcp/extradrop.js'),
    JSON.stringify(res));
  rm(dev); rm(prod);
}

// 12) branch-parity-coderabbit-comment-proof：声明段解析剥注释——注释提及 ^dev$ 不算声明；
//     声明段缺 auto_review 父键不算声明；products 声明段内注释提及屏蔽滤镜不算屏蔽。
{
  const devOk = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_DEV_OK }]);
  const prodOk = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK }]);
  const devCommentOnly = mkTree([{ path: '.coderabbit.yaml', content: '# 需要 ^dev$ 在 base_branches 内，但忘了加\nreviews:\n  auto_review:\n    base_branches:\n      - "^wip$"\n' }]);
  const devTopLevel = mkTree([{ path: '.coderabbit.yaml', content: '# top level must not count\nbase_branches:\n  - "^dev$"\n' }]);
  const prodCommentFilter = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  path_filters:\n    # 不要屏蔽 !kilocode/**，仅备注\n    - "!**/node_modules/**"\n' }]);
  const commentDevRes = checkCoderabbitAndSyncupstream({ devRoot: devCommentOnly, productsRoot: prodOk });
  const topDevRes = checkCoderabbitAndSyncupstream({ devRoot: devTopLevel, productsRoot: prodOk });
  const commentProdRes = checkCoderabbitAndSyncupstream({ devRoot: devOk, productsRoot: prodCommentFilter });
  check('branch-parity-coderabbit-comment-proof',
    commentDevRes.ok === false && topDevRes.ok === false && commentProdRes.ok === true,
    JSON.stringify({ commentDev: commentDevRes, topDev: topDevRes, commentProd: commentProdRes }));
  rm(devOk); rm(prodOk); rm(devCommentOnly); rm(devTopLevel); rm(prodCommentFilter);
}

// 13) branch-parity-coderabbit-trailing-comment：条目行尾注释不得吃掉条目本身
//     （真实 .coderabbit.yaml 条目带行尾注释，解析器须剥注释保条目）。
{
  const devReal = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  auto_review:\n    base_branches:\n      - "^wip$" # wip 锚定\n      - "^dev$" # 生成器支\n' }]);
  const prodReal = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  path_filters:\n    - "!**/node_modules/**" # 仅过程目录\n' }]);
  const devRes = checkCoderabbitAndSyncupstream({ devRoot: devReal, productsRoot: prodReal });
  const fakeBlocked = devRes.ok === true && !checkCoderabbitAndSyncupstream({ devRoot: devReal, productsRoot: mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  path_filters:\n    - "!kilocode/**" # 屏蔽\n' }]) }).ok;
  check('branch-parity-coderabbit-trailing-comment', fakeBlocked, JSON.stringify(devRes));
  rm(devReal); rm(prodReal);
}

{
  const dev = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  auto_review:\n    base_branches: ["^dev$"]\n' }]);
  const prod = mkTree([]);
  try {
    const file = path.join(prod, '.coderabbit.yaml');
    const assess = (value) => {
      fs.writeFileSync(file, `reviews:\n  path_filters: ${value}\n`);
      return checkCoderabbitAndSyncupstream({ devRoot: dev, productsRoot: prod });
    };
    // 语义更新（夹具同步）：正向收窄域外交付文件逐文件点名 coverage-gap——
    //   正向规则未覆盖交付面不再零违规放行（旧断言固化 fail-open 语义，按契约反转）。
    const narrowed = assess('["docs,a/**", \'docs/**\']');
    check('branch-parity-flow-controls', assess('[]').ok && !narrowed.ok
      && narrowed.violations.some((v) => String(v.reason).startsWith('products-coderabbit-coverage-gap:')));
    const blocked = assess('["docs,a/**", "!kilocode/**"]');
    check('branch-parity-flow-excluded-surface', !blocked.ok && blocked.violations.some((v) => v.reason === 'products-blocks-deliverable:!kilocode/**'));
    const bad = assess('{other: value}');
    check('branch-parity-list-shape-error', !bad.ok && bad.violations.some((v) => v.reason === 'unsupported-coderabbit-list:path_filters'));
  } finally { rm(dev); rm(prod); }
}

// glob 语义排除判定＋不可解析键行 fail-loud＋引号键识别。
{
  const dev = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  auto_review:\n    base_branches: ["^dev$"]\n' }]);
  const prod = mkTree([]);
  try {
    const file = path.join(prod, '.coderabbit.yaml');
    const assessYaml = (content) => {
      fs.writeFileSync(file, content);
      return checkCoderabbitAndSyncupstream({ devRoot: dev, productsRoot: prod });
    };
    // 宽 glob 屏蔽交付面必判红（字面成员判定漏 `!*`、`!kilo*ode/**`）
    const star = assessYaml('reviews:\n  path_filters:\n    - "!*"\n');
    check('branch-parity-glob-star-exclusion-red', !star.ok && star.violations.some((v) => v.reason === 'products-blocks-deliverable:!*'), JSON.stringify(star));
    const wide = assessYaml('reviews:\n  path_filters:\n    - "!kilo*ode/**"\n');
    check('branch-parity-glob-wide-exclusion-red', !wide.ok && wide.violations.some((v) => v.reason === 'products-blocks-deliverable:!kilo*ode/**'), JSON.stringify(wide));
    // node_modules-only 排除仍通过（关闭标准明文）
    const nm = assessYaml('reviews:\n  path_filters:\n    - "!**/node_modules/**"\n');
    check('branch-parity-glob-nodes-modules-only-ok', nm.ok === true, JSON.stringify(nm));
    // 引号键识别（与无引号等价）
    const quoted = assessYaml('reviews:\n  "path_filters": ["!kilocode/**"]\n');
    check('branch-parity-quoted-key-recognized', !quoted.ok && quoted.violations.some((v) => v.reason === 'products-blocks-deliverable:!kilocode/**'), JSON.stringify(quoted));
    // 块序列内不可解析键行 → 显式报错，不当「无规则」放行
    const badKey = assessYaml('reviews:\n  path_filters: ["!node_modules/**"]\n  not  a key here: oops\n');
    check('branch-parity-unparsable-key-line-fails-loud', !badKey.ok && badKey.violations.some((v) => v.reason === 'unsupported-coderabbit-list:path_filters'), JSON.stringify(badKey));
    // 双引号键坏转义（\q 非合法 JSON 转义）不得回落原样转义串当键——回落串永不匹配
    //   目标键 path_filters，采集为空即被当「无过滤规则」放行（fail-open）→ 必须 unsupported。
    const badQuoteKey = assessYaml('reviews:\n  "path\\qfilters": ["!node_modules/**"]\n');
    check('branch-parity-bad-escape-quoted-key-unsupported',
      !badQuoteKey.ok && badQuoteKey.violations.some((v) => v.reason === 'unsupported-coderabbit-list:path_filters'), JSON.stringify(badQuoteKey));
  } finally { rm(dev); rm(prod); }
}

// 非目标键块标量跳过／排除语义／花括号拒判／真实交付展开。
//   对照面（防误伤）：纯负向过滤零违规（nodes-modules-only-ok 语义保持）；目标键自身的块标量
//   维持 unsupported fail-loud（仅非目标键块标量被跳过）。
{
  const dev = mkTree([{ path: '.coderabbit.yaml', content: 'reviews:\n  auto_review:\n    base_branches: ["^dev$"]\n' }]);
  const prod = mkTree([]);
  try {
    const file = path.join(prod, '.coderabbit.yaml');
    const assessYaml = (content) => { fs.writeFileSync(file, content); return checkCoderabbitAndSyncupstream({ devRoot: dev, productsRoot: prod }); };
    // 非目标键 YAML 块标量（内容行含冒号）不得误触 unsupported。
    const blockScalar = assessYaml('reviews:\n  high_level_summary_instructions: |\n    1. 注意: 保持简洁\n    2. 另一行: 带冒号\n  path_filters:\n    - "!**/node_modules/**"\n');
    check('branch-parity-block-scalar-not-unsupported', blockScalar.ok === true, JSON.stringify(blockScalar.violations));
    // 对照：目标键自身的块标量维持 fail-loud。
    const targetBlock = assessYaml('reviews:\n  path_filters: |\n    - "!**/node_modules/**"\n');
    check('branch-parity-target-key-block-scalar-still-unsupported',
      !targetBlock.ok && targetBlock.violations.some((v) => v.reason === 'unsupported-coderabbit-list:path_filters'), JSON.stringify(targetBlock.violations));
    // 负向命中不因正向覆盖而豁免——收窄域内显式排除仍判屏蔽；
    //   同夹具另一交付文件不在正向域内 → 逐文件点名 coverage-gap。
    const negated = assessYaml('reviews:\n  path_filters:\n    - "kilocode/**"\n    - "!kilocode/agents/plan-writer-sp.md"\n');
    check('branch-parity-negation-not-cancelled-by-positive',
      !negated.ok
      && negated.violations.some((v) => v.reason === 'products-blocks-deliverable:!kilocode/agents/plan-writer-sp.md')
      && negated.violations.some((v) => String(v.reason).startsWith('products-coderabbit-coverage-gap:')),
      JSON.stringify(negated.violations).slice(0, 400));
    // 不支持的 glob 形态（花括号）显式拒判，不静默退化为字面匹配。
    const brace = assessYaml('reviews:\n  path_filters:\n    - "!skills/{a,b}/**"\n');
    check('branch-parity-brace-glob-rejected',
      !brace.ok && brace.violations.some((v) => v.reason === 'unsupported-coderabbit-glob:!skills/{a,b}/**'), JSON.stringify(brace.violations));
    // 方括号字符类（与花括号拒判同族）在 minimatch 系语义中是字符类而闸内转义器按字面量处理，
    //   含字符类的排除模式在闸内不命中造成假绿 → 显式拒判 unsupported（正向对照：node_modules
    //   排除仍通过，见 branch-parity-glob-nodes-modules-only-ok 与非目标键块标量对照面）。
    const charClass = assessYaml('reviews:\n  path_filters:\n    - "!skills/[a-z]*/**"\n');
    check('branch-parity-bracket-glob-rejected',
      !charClass.ok && charClass.violations.some((v) => v.reason === 'unsupported-coderabbit-glob:!skills/[a-z]*/**'), JSON.stringify(charClass.violations));
    // CodeRabbit path_filters 匹配为 case-insensitive（Minimatch nocase）——大小写错位的
    //   排除（!KiLoCode/**）在 CodeRabbit 端真实屏蔽交付面；闸内正则须带 i 旗标同口径判定，
    //   否则零命中＝零违规＝假绿（fail-open）。既有正向对照（node_modules-only-ok 通过）与
    //   字符类拒判（上方 charClass）维持不变。
    const caseShift = assessYaml('reviews:\n  path_filters:\n    - "!KiLoCode/**"\n');
    check('branch-parity-coderabbit-glob-case-insensitive',
      !caseShift.ok && caseShift.violations.some((v) => v.reason === 'products-blocks-deliverable:!KiLoCode/**'),
      JSON.stringify(caseShift.violations).slice(0, 400));
    // dev 侧真实交付展开——mcp 面第二文件（webui-client.html）逐件排除必判
    //   （静态 15 样本 mcp 面仅 1 件，逐件规则可绕静态域）。
    fs.mkdirSync(path.join(dev, 'mcp'), { recursive: true });
    fs.writeFileSync(path.join(dev, 'mcp', 'webui-client.html'), 'x');
    const expanded = assessYaml('reviews:\n  path_filters:\n    - "!mcp/webui-client.html"\n');
    check('branch-parity-real-deliverable-expansion',
      !expanded.ok && expanded.violations.some((v) => v.reason === 'products-blocks-deliverable:!mcp/webui-client.html'),
      JSON.stringify(expanded.violations).slice(0, 400));
  } finally { rm(dev); rm(prod); }
}

// 15) branch-parity-missing-both-sides：必交付项 dev 与 products 两端都缺＝交付缺口
//     （旧实现 dev 侧展开为空即静默跳过＝fail-open 盲区）。
{
  const dev = mkTree(['mcp/plan-governor.js']);
  const prod = mkTree(['mcp/plan-governor.js']);
  const res = compareTrees(dev, prod, { deliverables: ['README.md', 'mcp/plan-governor.js'], allowDiff: new Set() });
  check('branch-parity-missing-both-sides-detected',
    res.ok === false && (res.violations || []).some((v) => v.reason === 'missing-both-sides' && v.path === 'README.md'),
    JSON.stringify(res));
  rm(dev); rm(prod);
}

// 16) 链接核对先于任何字节读取；被拒交付项在 dev / products 两侧均零 readFileSync。
{
  const dev = mkTree(['mcp/plan-governor.js']);
  const prod = mkTree(['mcp/plan-governor.js']);
  const outside = mkTree(['mcp/plan-governor.js']);
  const linkRel = path.join('mcp');
  const link = path.join(prod, linkRel);
  fs.rmSync(link, { recursive: true, force: true });
  let made = false;
  try { fs.symlinkSync(path.join(outside, 'mcp'), link, process.platform === 'win32' ? 'junction' : 'dir'); made = true; }
  catch (e) { const c = e && e.code; if (c !== 'EPERM' && c !== 'EACCES') throw e; }
  if (!made) {
    console.log('SKIP branch-parity-link-rejected-before-any-read (symlink unsupported)');
  } else {
    const origRead = fs.readFileSync;
    const reads = [];
    fs.readFileSync = function (...a) { reads.push(String(a[0])); return origRead.apply(this, a); };
    let res;
    try { res = branchParityGate(dev, prod, { deliverables: ['mcp/plan-governor.js'] }); }
    finally { fs.readFileSync = origRead; }
    check('branch-parity-products-link-rejected-before-any-read',
      res.some((v) => v.id === 'branch-parity-deliverable-symlink' && v.path === 'mcp/plan-governor.js')
        && !reads.some((p) => p.includes('plan-governor.js')),
      'reads=' + JSON.stringify(reads) + ' res=' + JSON.stringify(res));
  }
  rm(dev); rm(prod); rm(outside);
}
{
  const dev = mkTree(['mcp/plan-governor.js']);
  const prod = mkTree(['mcp/plan-governor.js']);
  const outside = mkTree(['mcp/plan-governor.js']);
  const link = path.join(dev, 'mcp');
  fs.rmSync(link, { recursive: true, force: true });
  let made = false;
  try { fs.symlinkSync(path.join(outside, 'mcp'), link, process.platform === 'win32' ? 'junction' : 'dir'); made = true; }
  catch (e) { const c = e && e.code; if (c !== 'EPERM' && c !== 'EACCES') throw e; }
  if (!made) {
    console.log('SKIP branch-parity-dev-link-rejected-before-any-read (symlink unsupported)');
  } else {
    const origRead = fs.readFileSync;
    const reads = [];
    fs.readFileSync = function (...a) { reads.push(String(a[0])); return origRead.apply(this, a); };
    let res;
    try { res = branchParityGate(dev, prod, { deliverables: ['mcp/plan-governor.js'] }); }
    finally { fs.readFileSync = origRead; }
    check('branch-parity-dev-link-rejected-before-any-read',
      res.some((v) => v.id === 'branch-parity-deliverable-symlink' && v.path === 'mcp/plan-governor.js')
        && !reads.some((p) => p.includes('plan-governor.js')),
      'reads=' + JSON.stringify(reads) + ' res=' + JSON.stringify(res));
  }
  rm(dev); rm(prod); rm(outside);
}

// branch-parity-coderabbit-sample-skip：checkCoderabbitAndSyncupstream 样本展开须尊重
//   可选 deliverables/skip 参数——显式清单参与展开、被拒项跳过不再进入样本域。
{
  const dev = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_DEV_OK }, 'mcp/extra-surface.js']);
  const prod = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK + '    - "!mcp/extra-surface.js"\n' }]);
  const honRes = checkCoderabbitAndSyncupstream({ devRoot: dev, productsRoot: prod, deliverables: ['mcp/'] });
  const skipRes = checkCoderabbitAndSyncupstream({ devRoot: dev, productsRoot: prod, deliverables: ['mcp/'], skip: new Set(['mcp/']) });
  check('branch-parity-coderabbit-sample-skip',
    !honRes.ok && (honRes.violations || []).some((v) => v.reason === 'products-blocks-deliverable:!mcp/extra-surface.js')
      && skipRes.ok === true,
    JSON.stringify({ hon: honRes, skip: skipRes }));
  rm(dev); rm(prod);
}

// branch-parity-coderabbit-hop-skip-rejected-link：聚合入口须把链接预检被拒的交付项
//   从 checkCoderabbitAndSyncupstream 样本展开中跳过——被拒链接项不得再经展开进入 coderabbit
//   覆盖样本域（否则同一被拒项既判 symlink 违规又被展开参与过滤匹配）。
//   被拒项选非静态样本文件（'mcp/webui-state.js' 不在 CODERABBIT_DELIVERABLE_SAMPLES），
//   违规只可能来自 dev 侧展开，判别才有区分度。
{
  const outside = mkTree(['mcp/webui-state.js']);
  const dev = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_DEV_OK }]);
  const prod = mkTree([{ path: '.coderabbit.yaml', content: CODERABBIT_MAIN_OK + '    - "!mcp/webui-state.js"\n' }]);
  const link = path.join(dev, 'mcp', 'webui-state.js');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  let made = false;
  try { fs.symlinkSync(path.join(outside, 'mcp', 'webui-state.js'), link, 'file'); made = true; }
  catch (e) { const c = e && e.code; if (c !== 'EPERM' && c !== 'EACCES') throw e; }
  if (!made) {
    console.log('SKIP branch-parity-coderabbit-hop-skip-rejected-link (symlink unsupported)');
  } else {
    const res = branchParityGate(dev, prod, { deliverables: ['mcp/webui-state.js'] });
    check('branch-parity-coderabbit-hop-skip-rejected-link',
      res.some((v) => v.id === 'branch-parity-deliverable-symlink')
        && !res.some((v) => v.msg === 'products-blocks-deliverable:!mcp/webui-state.js'),
      'res=' + JSON.stringify(res));
  }
  rm(dev); rm(prod); rm(outside);
}

// branch-parity-deliverable-type-check：DELIVERABLES 尾斜杠类型双侧校验——
//   无 `/` 项须两侧均普通文件、带 `/` 项须两侧均目录；两侧同型但违期望仍判红；
//   ENOENT 沿用既有 missing 语义；合法目录项维持既有展开与比对。
{
  // a) 期望文件但两侧均为目录（同型违期望仍须判红）
  const devA = mkTree(['mcp/x.cjs/inner.txt']);
  const prodA = mkTree(['mcp/x.cjs/inner.txt']);
  const aRes = compareTrees(devA, prodA, { deliverables: ['mcp/x.cjs'] });
  // b) 期望目录但两侧均为文件
  const devB = mkTree(['skills/foo']);
  const prodB = mkTree(['skills/foo']);
  const bRes = compareTrees(devB, prodB, { deliverables: ['skills/foo/'] });
  // c) 正向：目录=目录漂移检测不受影响
  const devC = mkTree([{ path: 'skills/foo/SKILL.md', content: 'a' }]);
  const prodC = mkTree([{ path: 'skills/foo/SKILL.md', content: 'b' }]);
  const cRes = compareTrees(devC, prodC, { deliverables: ['skills/foo/'] });
  // d) ENOENT 沿用 missing-both-sides 语义（不做类型判定）
  const devD = mkTree(['x/placeholder.txt']);
  const prodD = mkTree(['x/placeholder.txt']);
  const dRes = compareTrees(devD, prodD, { deliverables: ['README.md'], allowDiff: new Set() });
  check('branch-parity-deliverable-type-check',
    !aRes.ok && (aRes.violations || []).some((v) => v.reason === 'deliverable-type-mismatch:mcp/x.cjs')
      && !bRes.ok && (bRes.violations || []).some((v) => v.reason === 'deliverable-type-mismatch:skills/foo')
      && !cRes.ok && (cRes.violations || []).some((v) => v.reason === 'content-drift')
      && !dRes.ok && (dRes.violations || []).some((v) => v.reason === 'missing-both-sides'),
    JSON.stringify({ a: aRes, b: bRes, c: cRes, d: dRes }));
  rm(devA); rm(prodA); rm(devB); rm(prodB); rm(devC); rm(prodC); rm(devD); rm(prodD);
}

// 18) branch-parity-projected-package-parity：包投影改写对账面——dev 侧带完整 dev
//     脚本链的 package.json 经投影管线改写后与 products 侧改写版判一致；dev 侧 CRLF
//     EOL 噪声不干扰（先改写后 EOL 归一，两侧同口径）；products 侧被手改成第三种
//     内容 → content-drift。
{
  const devRootObj = { name: 'skill-toolkit', version: '1.0.0', scripts: { test: 'npm test --prefix checks', prepare: 'husky', 'lint:js': 'eslint', docs: 'echo docs' }, devDependencies: { eslint: '1.0.0' } };
  const devMcpObj = { name: 'plan-governor-mcp', scripts: { test: 'node tests/run-suite.mjs', probe: 'node tests/live-probe.mjs', webui: 'node webui.js' } };
  // 契约推导的投影期望（确定性序列化：2 空格缩进 + 末尾换行；根包仅余 docs 脚本）。
  const expectedRoot = JSON.stringify({ name: 'skill-toolkit', version: '1.0.0', scripts: { docs: 'echo docs' } }, null, 2) + '\n';
  const expectedMcp = JSON.stringify({ name: 'plan-governor-mcp', scripts: { webui: 'node webui.js' } }, null, 2) + '\n';
  const deliverables = ['package.json', 'mcp/package.json'];
  const dev = mkTree([
    { path: 'package.json', content: JSON.stringify(devRootObj, null, 2) + '\n' },
    { path: 'mcp/package.json', content: JSON.stringify(devMcpObj, null, 2) + '\n' },
  ]);
  const devCrlf = mkTree([
    { path: 'package.json', content: (JSON.stringify(devRootObj, null, 2) + '\n').split('\n').join('\r\n') },
    { path: 'mcp/package.json', content: (JSON.stringify(devMcpObj, null, 2) + '\n').split('\n').join('\r\n') },
  ]);
  const prod = mkTree([
    { path: 'package.json', content: expectedRoot },
    { path: 'mcp/package.json', content: expectedMcp },
  ]);
  const prodTainted = mkTree([
    { path: 'package.json', content: '{"name":"third"}\n' },
    { path: 'mcp/package.json', content: expectedMcp },
  ]);
  const sameRes = compareTrees(dev, prod, { deliverables });
  const crlfRes = compareTrees(devCrlf, prod, { deliverables });
  const driftRes = compareTrees(dev, prodTainted, { deliverables });
  check('branch-parity-projected-package-parity',
    sameRes.ok === true && crlfRes.ok === true
      && driftRes.ok === false && (driftRes.violations || []).some((v) => v.path === 'package.json' && v.reason === 'content-drift'),
    JSON.stringify({ same: sameRes, crlf: crlfRes, drift: driftRes }));
  rm(dev); rm(devCrlf); rm(prod); rm(prodTainted);
}

process.exit(failures === 0 ? 0 : 1);
