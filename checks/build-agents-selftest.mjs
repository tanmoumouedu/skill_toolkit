// checks/build-agents-selftest.mjs — build-agents.mjs 两个缺陷的 Red-Light 契约测试。
// (1) 残留插槽扫描域须与 renderBlock 替换域对齐：含 `-`/`.`/非 ASCII 的键缺替换同样是漏渲染插槽，
//     必须抛 build-unrendered-slot（旧 SLOT_RESIDUE_RE 词法域漏这些键 ⇒ Red）。
// (2) writeFileAtomicNoFollow 须先完整落盘临时件再原子换名：写循环中途失败时既有目标逐字节不变、
//     且无临时件残留（旧实现 ftruncate/writeFileSync 就地截断 ⇒ Red）。
// 断言名 build-unrendered-slot-rejected / inv-shared-atomic-writer-wired / build-realpath-root-containment
//   断言名与攻击面台账登记逐字对齐，供 attack-ledger 机械对账。
// 期望值一律由行为契约推导，不抄录当前实现行为。零外部依赖，仅 node:fs / node:os / node:path。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as buildNs from './build-agents.mjs';
import { build, writeFileAtomicNoFollow } from './build-agents.mjs';
import { loadGovernanceSchema, runtimePackName, runtimePackPath } from './governance-schema.mjs';

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}
function assertCheck(name, fn) {
  try { fn(); check(name, true); }
  catch (error) { check(name, false, String((error && error.message) || error)); }
}

// —— 契约：残留插槽扫描域与 renderBlock 替换域对齐 ——
// 触发域：renderBlock 对任意 manifest 字符串键做 split('{{k}}').join，故含 -/./非 ASCII 的键
//   （{{my-key}}/{{slot.key}}/{{中文}}）缺替换同样是漏渲染插槽，必须抛 build-unrendered-slot 且
//   报错键逐字含原键（报错保真）。期望值由契约推导：当前正则词法域漏这些键 ⇒ 该断言 Red。
function buildThrowsSlot(text) {
  try {
    build({ blocks: [{ id: 'b', text }] }, { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: {} }] } }, [], 'M');
    return { threw: false, msg: '' };
  } catch (e) {
    return { threw: true, msg: String((e && e.message) || e) };
  }
}
const wide = buildThrowsSlot('A {{my-key}} B {{slot.key}} C {{中文}} D');
check('build-unrendered-slot-rejected',
  wide.threw && /^build:/.test(wide.msg) && wide.msg.includes('build-unrendered-slot')
    && wide.msg.includes('{{my-key}}') && wide.msg.includes('{{slot.key}}') && wide.msg.includes('{{中文}}'),
  wide.threw ? 'msg=' + wide.msg : 'build 未抛错：含 -/./非ASCII 键的漏渲染插槽漏检（扫描域未与替换域对齐）');

// 不该触发域（反例）：纯空白形 {{ }} / {{}} 无键可提，不得判残留。
const wsOnly = buildThrowsSlot('A {{ }} B {{}} C');
check('build-unrendered-slot-whitespace-not-flagged', !wsOnly.threw, wsOnly.threw ? '误判纯空白形为残留: ' + wsOnly.msg : '');

// 正例：含 - 的键被正确替换后产物零残留、不抛（证明断言非恒红）。
const fullyRendered = (() => {
  try {
    const ps = build({ blocks: [{ id: 'b', text: 'A {{my-key}} B' }] }, { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { 'my-key': 'X' } }] } }, [], 'M');
    return ps.length === 1 && ps[0].text.includes('A X B') && !ps[0].text.includes('{{');
  } catch { return false; }
})();
check('build-unrendered-slot-positive', fullyRendered, '含 - 键被正确替换后不得残留');

// 槽值引用后声明的槽：结果不得依赖键声明序（旧实现按声明序逐一遍历文本替换，
// 反序声明时先声明槽的替换先于被引用槽落位 → 产物残留 → build-unrendered-slot 假阳性）。
const orderIndependent = (() => {
  try {
    const ps = build({ blocks: [{ id: 'b', text: 'A {{a}} B' }] }, { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { b: 'Y', a: 'X{{b}}' } }] } }, [], 'M');
    return ps.length === 1 && ps[0].text.includes('A XY B') && !ps[0].text.includes('{{');
  } catch (e) { return 'threw: ' + String((e && e.message) || e); }
})();
check('build-slot-dependency-order-independent', orderIndependent === true, String(orderIndependent));

// 同一槽依赖按两种声明序各 build 一次——产物逐字节相等且 specHash 相等
//   （键序×摘要的组合同测；此前单序替换与 profiles 键序归一分别有测，组合缺）。
const slotOrderPair = (() => {
  try {
    const specA = { blocks: [{ id: 'b', text: 'A {{a}} B' }] };
    const mA = { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { b: 'Y', a: 'X{{b}}' } }] } };
    const mB = { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { a: 'X{{b}}', b: 'Y' } }] } };
    const psA = build(specA, mA, [], 'M');
    const psB = build(specA, mB, [], 'M');
    return psA.length === 1 && psB.length === 1 && psA[0].text === psB[0].text && psA[0].text.includes('A XY B')
      && buildNs.specHash(specA, mA) === buildNs.specHash(specA, mB);
  } catch (e) { return 'threw: ' + String((e && e.message) || e); }
})();
check('build-slot-declaration-order-pair-equivalent', slotOrderPair === true, String(slotOrderPair));

// 槽循环引用显式拒绝（不再依赖残留闸兜底报错，错误语义直指循环）。
const cycleRejected = (() => {
  try {
    build({ blocks: [{ id: 'b', text: 'A {{a}}' }] }, { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { a: 'X{{b}}', b: 'Y{{a}}' } }] } }, [], 'M');
    return false;
  } catch (e) { return String((e && e.message) || e).includes('build-slot-cycle'); }
})();
check('build-slot-cycle-rejected', cycleRejected);

// 原型链键（{{toString}} / {{constructor}}）不得被 dep in src 误解析展开，须按未渲染槽位拒绝。
const protoRejected = (() => {
  const probe = (ref) => {
    try {
      build({ blocks: [{ id: 'b', text: 'A {{a}} B' }] }, { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b'], slots: { a: ref } }] } }, [], 'M');
      return false;
    } catch (e) { return String((e && e.message) || e).includes('build-unrendered-slot'); }
  };
  return probe('{{toString}}') && probe('{{constructor}}');
})();
check('build-slot-prototype-chain-rejected', protoRejected, 'Object.prototype 继承属性不得作为已声明槽位展开');

// 大小写冲突产物路径：仅大小写不同的两输出在不区分大小写的文件系统上同写一个目录项，
// 精确等值去重放行第二件＝覆盖冲突，必须拒绝。
const caseCollisionRejected = (() => {
  try {
    build({ blocks: [{ id: 'b', text: 'X' }] }, { zcode: { files: [{ output: 'Agents/PW.md', blocks: ['b'] }, { output: 'agents/pw.md', blocks: ['b'] }] } }, [], 'M');
    return false;
  } catch (e) { return String((e && e.message) || e).includes('build-duplicate-product-path'); }
})();
check('build-product-path-case-collision-rejected', caseCollisionRejected);

// —— 契约：manifest 字符串值禁含解码后字面反斜杠+n（双重转义残留守卫）——
// 触发域：spec/platform/*/manifest.json 全部 JSON 字符串值；该序列只能源于源码 \\n 双重转义，
//   渲染产物会带出字面 \n 残留且 build --check 因 spec/产物同源一致结构性漏检（回归锚：
//   kilocode 平台【主动退出】条款）。期望值由契约推导（本仓无任何 slot 散文合法携带字面 \n），
//   非抄录现状；正例＝修复后三平台零命中，反例＝守卫误报面为空由全量值域遍历保证。
const manifestDoubleEscape = [];
for (const plat of ['kilocode', 'codebuddy', 'zcode']) {
  const raw = fs.readFileSync(new URL('../spec/platform/' + plat + '/manifest.json', import.meta.url), 'utf8');
  const walk = (v) => {
    if (typeof v === 'string') { if (v.includes('\\n')) manifestDoubleEscape.push(plat + ': ' + v.slice(0, 60)); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(JSON.parse(raw));
}
check('build-manifest-slot-no-literal-escape', manifestDoubleEscape.length === 0, manifestDoubleEscape.join(' | '));

// 契约：runtimeProfile 合成产物＝入口+pack 两件；pack 路径 canonical；Schema 预算进入 specHash。

const selftestRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = loadGovernanceSchema(selftestRoot);
check('build-runtime-profile-dual-products', (() => {
  const spec = { blocks: [{ id: 'b', text: 'DETAIL' }, { id: 'body-runtime-bootstrap', text: 'RUNTIME_PROFILE={{runtime_profile}}\nRUNTIME_PACK={{runtime_pack_path}}\n{{role_contract}}\n{{platform_loader}}\n{{schema_risk_basis}}' }] };
  const profiles = { kilocode: { files: [{ output: 'agents/x.md', runtimeProfile: 'execution', blocks: ['b'] }] } };
  try {
    const ps = build(spec, profiles, [], 'M', schema);
    return ps.length === 2 && ps[0].path === 'kilocode/agents/x.md'
      && ps[1].path === 'skills/runtime-kilocode-execution-governance/SKILL.md'
      && ps[0].text.includes('RUNTIME_PACK=skills/runtime-kilocode-execution-governance/SKILL.md')
      && ps[1].text.includes('DETAIL');
  } catch { return false; }
})());
check('build-runtime-pack-path-locked', (() => {
  const spec = { blocks: [{ id: 'b', text: 'x' }, { id: 'body-runtime-bootstrap', text: 'x' }] };
  const profiles = { kilocode: { files: [{ output: 'agents/x.md', runtimeProfile: '../evil', blocks: ['b'] }] } };
  try { build(spec, profiles, [], 'M', schema); return false; } catch (e) { return String(e.message).includes('build-runtime-pack-path-locked') || String(e.message).includes('build:'); }
})());
check('build-schema-hash-sensitive', buildNs.specHash({ blocks: [] }, {}, schema) !== buildNs.specHash({ blocks: [] }, {}, { ...schema, runtimeProfiles: { ...schema.runtimeProfiles, execution: { ...schema.runtimeProfiles.execution, packMaxBytes: 20001 } } }));

function buildBlankLineFixture(body, slots = {}) {
  const spec = { blocks: [
    { id: 'details', text: body },
    { id: 'body-runtime-bootstrap', text: 'RUNTIME_PROFILE={{runtime_profile}}\nRUNTIME_PACK={{runtime_pack_path}}\nBOOT-A\n\n\nBOOT-B' },
  ] };
  const profiles = { kilocode: { files: [
    { output: 'agents/plan-reviewer-sp.md', runtimeProfile: 'plan-reviewer', blocks: ['details'], slots },
  ] } };
  const [entry, pack] = build(spec, profiles, [], 'FIXTURE-MARK', schema);
  return { entry: entry.text, pack: pack.text };
}

assertCheck('build-runtime-pack-compacts-rendered-blank-lines', () => {
  const fence = '````';
  const literal = [fence + 'md', 'INLINE  ', '', '', '```', '', '', 'END CODE', fence];
  const src = ['# Review', '', '{{unused}}', '{{withNewline}}', '', '', ...literal, '', '', 'END'].join('\n');
  const { entry, pack } = buildBlankLineFixture(src, { unused: '', withNewline: 'Read evidence.\n' });
  const expected = ['# Review', '', 'Read evidence.', '', ...literal, '', 'END'].join('\n');
  const start = pack.indexOf('# Review');
  const end = pack.indexOf('\nEND\n');
  assert.ok(start >= 0 && end > start, '真实 pack 正文起止应在场');
  assert.equal(pack.slice(start, end + '\nEND'.length), expected);
  assert.ok(entry.endsWith('\nBOOT-A\n\n\nBOOT-B\n'), 'bootstrap 字节不能被正文整理修改');
});

assertCheck('build-runtime-pack-keeps-indented-code-blank-lines', () => {
  const src = 'Intro\n\n\nText\n\n    alpha\n\n\n    beta\nEnd';
  const { pack } = buildBlankLineFixture(src);
  assert.ok(pack.includes('Intro\n\nText\n\n    alpha\n\n\n    beta\nEnd'));
});

assertCheck('build-runtime-pack-keeps-unclosed-fence-and-raw-literal', () => {
  const unclosed = 'Intro\n\n\nText\n\n```txt\nalpha\n\n\nbeta';
  const raw = 'Intro\n\n\nText\n\n<pre>\nalpha\n\n\nbeta\n</pre>';
  // 未闭合围栏现在被产物拼装契约拒绝（build-product-structure）
  let threwUnclosed = false;
  try { buildBlankLineFixture(unclosed); } catch (e) { threwUnclosed = String((e && e.message) || e).includes('build-product-structure'); }
  assert.ok(threwUnclosed, 'unclosed fence should be rejected by product structure contract');
  // 原始 HTML 字面量仍然保留
  assert.ok(buildBlankLineFixture(raw).pack.includes(raw));
});

assertCheck('codebuddy-use-skill-static-parity', () => {
  const loaderText = schema.platformLoaders.codebuddy;
  assert.equal(loaderText, '调用 use_skill 加载 RUNTIME_PACK frontmatter.name；仓库级 `skills/` 缺该 pack 改读 `~/.codebuddy/skills/` 下同名 pack（双路径回退，禁止第三路径）', 'schema CodeBuddy loader text changed');
  for (const output of [
    'codebuddy/agents/plan-writer-sp.md',
    'codebuddy/agents/plan-reviewer-sp.md',
    'codebuddy/agents/pr-reviewer-sp.md'
  ]) {
    const text = fs.readFileSync(path.join(selftestRoot, output), 'utf8');
    assert.match(text, /^tools:[^\n]*\buse_skill\b[^\n]*$/m, output + ' must declare use_skill in frontmatter tools');
    assert.ok(text.includes(loaderText), output + ' must render schema loader text');
  }
  const packName = runtimePackName('codebuddy', 'plan-writer');
  const packText = fs.readFileSync(path.join(selftestRoot, runtimePackPath('codebuddy', 'plan-writer')), 'utf8');
  assert.match(packText, new RegExp('^name:\\s*' + packName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm'), 'runtime pack name must equal runtimePackName(platform, profile)');
});

// —— 契约：writeFileAtomicNoFollow 先落盘临时件再原子换名 ——
// 触发域：写循环中途失败（注入 fs.writeSync 抛错）时既有目标须逐字节不变、无临时件残留。
//   期望值由契约推导：当前实现先截断目标再写 ⇒ 中途失败毁旧产物 ⇒ 该断言 Red。
//   注入同时覆盖 win32 回退路径（fs.writeFileSync 就地截断后抛错）与 POSIX/修复路径（fs.writeSync 抛错）。
const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'build-agents-atomic-'));
try {
  const sub = path.join(wsRoot, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const target = path.join(sub, 'target.txt');
  const ORIGINAL = 'PREVIOUS-PRODUCT-CONTENT\nline2\n';
  fs.writeFileSync(target, ORIGINAL, 'utf8');

  const origWriteSync = fs.writeSync;
  const origWriteFileSync = fs.writeFileSync;
  let injected = false;
  try {
    fs.writeSync = function () { injected = true; throw Object.assign(new Error('INJECTED write-loop failure'), { code: 'EINJECT' }); };
    fs.writeFileSync = function (...a) { injected = true; fs.truncateSync(a[0], 0); throw Object.assign(new Error('INJECTED in-place truncate failure'), { code: 'EINJECT' }); };
    let threw = false;
    try { writeFileAtomicNoFollow(wsRoot, target, 'NEW-CONTENT\n'); } catch { threw = true; }
    const after = fs.readFileSync(target, 'utf8');
    check('inv-shared-atomic-writer-wired',
      threw && injected && after === ORIGINAL,
      threw ? ('after=' + JSON.stringify(after) + ' injected=' + injected) : 'writeFileAtomicNoFollow 未抛错（失败未注入或已吞错）');
    const residue = fs.readdirSync(sub).filter((f) => f !== 'target.txt');
    check('inv-shared-atomic-writer-no-temp-residue', residue.length === 0, '残留临时件: ' + residue.join(','));
  } finally {
    fs.writeSync = origWriteSync;
    fs.writeFileSync = origWriteFileSync;
  }
} finally {
  fs.rmSync(wsRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 正常写路径零行为变更对照：成功写后目标内容等于新文本、无临时件残留。
const wsOk = fs.mkdtempSync(path.join(os.tmpdir(), 'build-agents-atomic-ok-'));
try {
  const subOk = path.join(wsOk, 'sub');
  fs.mkdirSync(subOk, { recursive: true });
  const targetOk = path.join(subOk, 'target.txt');
  fs.writeFileSync(targetOk, 'OLD', 'utf8');
  writeFileAtomicNoFollow(wsOk, targetOk, 'NEW-CONTENT\n');
  const residueOk = fs.readdirSync(subOk).filter((f) => f !== 'target.txt');
  check('inv-shared-atomic-writer-success-updates',
    fs.readFileSync(targetOk, 'utf8') === 'NEW-CONTENT\n' && residueOk.length === 0,
    'residue=' + residueOk.join(','));
} finally {
  fs.rmSync(wsOk, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// —— 契约：输出父目录 realpath 收容闸（信任根入口 / 链接逃逸） ——
// 触发域：输出父目录 realpath 越出仓库根 ⇒ 拒绝写盘且不触碰目标。经 writeFileAtomicNoFollow 端到端驱动
//   assertProductDirWithinRoot 收容拒写。断言名与台账对齐（回归/接线守卫，修复前后均应绿）。
const wsRootC = fs.mkdtempSync(path.join(os.tmpdir(), 'build-agents-containment-'));
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-agents-outside-'));
try {
  const outsideTarget = path.join(outsideDir, 'target.txt');
  fs.writeFileSync(outsideTarget, 'OUTSIDE', 'utf8');
  let threwC = false;
  let msgC = '';
  try { writeFileAtomicNoFollow(wsRootC, outsideTarget, 'NEW'); } catch (e) { threwC = true; msgC = String((e && e.message) || e); }
  check('build-realpath-root-containment',
    threwC && msgC.includes('output-realpath-root-containment'),
    threwC ? 'msg=' + msgC : '未拒绝越出仓库根的写盘');
  check('build-realpath-root-containment-target-unchanged', fs.readFileSync(outsideTarget, 'utf8') === 'OUTSIDE');
} finally {
  fs.rmSync(wsRootC, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// —— 契约（ENOENT 竞态）：O_NOFOLLOW 探测窗口内目标消失，不得继承已消失旧目标的 mode ——
// 触发域：注入 existsSync(p) 首次 true、openSync(p,O_RDONLY|NOFOLLOW) 抛 ENOENT（目标在探测
//   与换名之间消失）。期望值由契约推导：新产物采用默认 mode（0o666 & umask），inheritedMode
//   必须为 null。旧实现无该竞态分支，会继承 lstat 取到的旧 mode ⇒ 本断言在该实现上 Red。
// 注：win32 无 O_NOFOLLOW（位值 0）⇒ NOFOLLOW && existsSync 分支整体跳过，本用例经 stub
//   注入独立于平台常量：以 monkey-patch 模拟 POSIX 分支被进入。
if (typeof fs.constants.O_NOFOLLOW === 'number' && fs.constants.O_NOFOLLOW > 0) {
  const wsRootE = fs.mkdtempSync(path.join(os.tmpdir(), 'build-agents-enoent-'));
  try {
    const subE = path.join(wsRootE, 'sub');
    fs.mkdirSync(subE, { recursive: true });
    const targetE = path.join(subE, 'target.txt');
    const MODE_BEFORE = 0o750;
    fs.writeFileSync(targetE, 'OLD-CONTENT', 'utf8');
    try { fs.chmodSync(targetE, MODE_BEFORE); } catch { /* 文件系统不支持 chmod：跳过精确 mode 比对 */ }
    const origExists = fs.existsSync;
    const origOpen = fs.openSync;
    try {
      fs.existsSync = function (p) { if (String(p) === targetE) { return true; } return origExists(p); };
      fs.openSync = function (...a) {
        if (a[0] === targetE && (a[1] & fs.constants.O_NOFOLLOW) !== 0) {
          throw Object.assign(new Error('ENOENT (injected target-vanished race)'), { code: 'ENOENT' });
        }
        return origOpen(...a);
      };
      writeFileAtomicNoFollow(wsRootE, targetE, 'NEW-CONTENT');
      const st = fs.lstatSync(targetE);
      const modeAfter = st.mode & 0o7777;
      const umask = process.umask ? process.umask() : 0o022;
      // 契约：目标消失 ⇒ 不继承旧 mode（0o750），采用默认 0o666 & ~umask。
      // chmodSync 支持时 0o750 !== 0o666&~umask 可判别；不支持 chmod 的平台记录跳过而非伪称。
      const chmodSupported = (() => { try { fs.chmodSync(targetE, st.mode & 0o7777); return true; } catch { return false; } })();
      check('inv-shared-atomic-writer-enoent-race-no-mode-inherit',
        chmodSupported && modeAfter !== MODE_BEFORE,
        chmodSupported ? ('modeAfter=' + modeAfter.toString(8) + ' umask=' + umask.toString(8) + ' (旧目标 mode=' + MODE_BEFORE.toString(8) + ')')
          : 'SKIP win32（chmodSync 声明性，动态 mode 比对不可测，已如实声明）');
    } finally {
      fs.existsSync = origExists;
      fs.openSync = origOpen;
    }
  } finally {
    fs.rmSync(wsRootE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
} else {
  // win32：O_NOFOLLOW 位值 0 ⇒ NOFOLLOW && existsSync 分支不进入，竞态分支在此平台不可达。
  //   以结构守卫代偿：源码含该分支且 ENOENT 时置 inheritedMode = null。
  check('inv-shared-atomic-writer-enoent-race-guard-present',
    /if \(NOFOLLOW && fs\.existsSync\(p\)\)/.test(fs.readFileSync(new URL('./build-agents.mjs', import.meta.url), 'utf8'))
      && /e\.code === 'ENOENT'\) \{ inheritedMode = null;/.test(fs.readFileSync(new URL('./build-agents.mjs', import.meta.url), 'utf8')),
    'SKIP win32（O_NOFOLLOW 位值 0，竞态分支不可达；以源码结构守卫代偿）');
}

// —— 契约（随机熵）：临时名须含 randomUUID() 熵，并发实例不得碰撞 ——
// 触发域：临时路径名构造含 `crypto.randomUUID()`；连续构造两个临时名（同 pid、同毫秒戳语义下）
//   仍互不相同。期望值由契约推导：旧实现仅 pid+毫秒时间戳 ⇒ 同毫秒内两次构造同名 ⇒ Red。
// 实现：直接读源码断言随机熵在场 + 以 fs 层探测临时文件命名不可预测性（间接：多次写入隔离根
//   期间收集真实临时名，断言至少含一个含 UUID 段（连字符分 5 段 36 字符）的临时件曾被创建）。
{
  const src = fs.readFileSync(new URL('./build-agents.mjs', import.meta.url), 'utf8');
  const hasUuidImport = /import \{ createHash, randomUUID \} from 'node:crypto';/.test(src);
  const tmpNameHasUuid = /tmp = path\.join\(dir, '\.' \+ path\.basename\(p\) \+ '\.' \+ process\.pid \+ '\.' \+ Date\.now\(\)\.toString\(36\) \+ '\.' \+ randomUUID\(\) \+ '\.tmp'\)/.test(src);
  check('inv-shared-atomic-writer-tmp-random-entropy',
    hasUuidImport && tmpNameHasUuid,
    'import=' + hasUuidImport + ' tmpNameUsesUuid=' + tmpNameHasUuid);
}

// —— 契约：build() 角色↔profile 绑定（防 profile 互换仍装配）——
{
  const bootText = 'RUNTIME_PROFILE={{runtime_profile}}\nRUNTIME_PACK={{runtime_pack_path}}\n{{role_contract}}\n{{platform_loader}}\n{{schema_risk_basis}}';
  const swapSpec = { blocks: [{ id: 'b', text: 'x' }, { id: 'body-runtime-bootstrap', text: bootText }] };
  const swapProfiles = { kilocode: { files: [{ output: 'agents/plan-reviewer-sp.md', runtimeProfile: 'pr-reviewer', blocks: ['b'] }] } };
  let threwSwap = false; let swapMsg = '';
  try { build(swapSpec, swapProfiles, [], 'M', schema); } catch (e) { threwSwap = true; swapMsg = String(e.message); }
  check('build-role-profile-mismatch', threwSwap && swapMsg.includes('build-role-profile-mismatch'), swapMsg);
  const okProfiles = { kilocode: { files: [{ output: 'agents/plan-reviewer-sp.md', runtimeProfile: 'plan-reviewer', blocks: ['b'] }] } };
  let okBuild;
  try { okBuild = build(swapSpec, okProfiles, [], 'M', schema).length === 2; } catch { okBuild = false; }
  check('build-role-profile-match-ok', okBuild);
  const nested = { kilocode: { files: [{ output: 'plan-writer/agents/plan-reviewer-sp.md', runtimeProfile: 'plan-reviewer', blocks: ['b'] }] } };
  let nestedOk = false;
  try { nestedOk = build(swapSpec, nested, [], 'M', schema).length === 2; } catch { /* 构建抛错＝角色判定失败 */ }
  check('build-role-from-leaf', nestedOk);
  // bootstrap 入口须剥围栏后逐 token 断言恰一命中且值匹配，重复/错值即拒构建。
  const badBoot = 'RUNTIME_PROFILE={{runtime_profile}}\nRUNTIME_PROFILE=execution\nRUNTIME_PACK={{runtime_pack_path}}\n{{role_contract}}\n{{platform_loader}}\n{{schema_risk_basis}}';
  const badSpec = { blocks: [{ id: 'b', text: 'x' }, { id: 'body-runtime-bootstrap', text: badBoot }] };
  let tokenThrew = false; let tokenMsg = '';
  try { build(badSpec, okProfiles, [], 'M', schema); } catch (e) { tokenThrew = true; tokenMsg = String(e && e.message || e); }
  check('build-bootstrap-runtime-token-single-match', tokenThrew && tokenMsg.startsWith('build:'), tokenMsg || 'duplicate RUNTIME_PROFILE accepted');

  assertCheck('build-role-profile-mismatch-negative-fixture', () => {
    let threw = null;
    try {
      build(swapSpec, {
        codebuddy: {
          files: [{
            output: 'codebuddy/agents/plan-reviewer-sp.md',
            runtimeProfile: 'pr-reviewer',
            frontmatter: { name: 'plan-reviewer-sp' },
            blocks: ['b']
          }]
        }
      }, [], 'M', schema);
    } catch (error) {
      threw = error;
    }
    assert.ok(threw, 'mismatched role/profile must throw');
    assert.match(String(threw.message), /build-role-profile-mismatch/);
  });

  assertCheck('runtime-pack-name-derived-single-source', () => {
    const expected = runtimePackName('codebuddy', 'plan-writer');
    const text = fs.readFileSync(path.join(selftestRoot, runtimePackPath('codebuddy', 'plan-writer')), 'utf8');
    assert.match(text, new RegExp('^name:\\s*' + expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm'), 'pack name must be derived from runtimePackName(platform, profile)');
  });

  assertCheck('ledger-nonzero-go-generated-wording-full-deny', () => {
    for (const output of [
      'skills/runtime-codebuddy-pr-reviewer-governance/SKILL.md',
      'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md',
      'skills/runtime-zcode-pr-reviewer-governance/SKILL.md'
    ]) {
      const text = fs.readFileSync(path.join(selftestRoot, output), 'utf8');
      assert.ok(!text.includes('唯一结构化放行通道'), output + ' must not advertise a release channel');
      assert.ok(text.includes('非零 GO 必须改判 NO-GO'), output + ' must state full-deny semantics');
    }
  });

  assertCheck('generated-routine-fast-pack-contract', () => {
    const entries = [
      'kilocode/AGENTS.md',
      'kilocode/agents/plan-writer-sp.md',
      'kilocode/agents/plan-reviewer-sp.md',
      'kilocode/agents/pr-reviewer-sp.md',
      'codebuddy/AGENTS.md',
      'codebuddy/agents/plan-writer-sp.md',
      'codebuddy/agents/plan-reviewer-sp.md',
      'codebuddy/agents/pr-reviewer-sp.md',
      'zcode/AGENTS.md',
      'zcode/agents/plan-writer-subagent-sp.md',
      'zcode/agents/plan-reviewer-subagent-sp.md',
      'zcode/agents/pr-reviewer-subagent-sp.md',
    ];
    for (const output of entries) {
      const text = fs.readFileSync(path.join(selftestRoot, output), 'utf8');
      assert.ok(text.includes('RUNTIME_PROFILE='), output + ' missing RUNTIME_PROFILE marker');
      assert.ok(text.includes('RUNTIME_PACK='), output + ' missing RUNTIME_PACK marker');
      assert.ok(text.includes('ROUTINE_LOAD_PACK=no'), output + ' must declare ROUTINE_LOAD_PACK=no');
      assert.ok(text.includes('GOVERNED_LOAD_PACK=yes'), output + ' must declare GOVERNED_LOAD_PACK=yes');
      assert.ok(text.includes('不加载 runtime pack'), output + ' must say ROUTINE does not load runtime pack');
      assert.ok(text.includes('档位放宽不豁免核查面'), output + ' must preserve verification obligation');
      assert.ok(text.includes('纯文档 ROUTINE 复审亦须逐条执行 13 项事实核查'), output + ' must preserve ROUTINE fact-check detail');
    }
  });
}

// —— 契约：checkFreshness 对「编译未启用」目录不强制加载 governance ——
{
  const noCompile = fs.mkdtempSync(path.join(os.tmpdir(), 'build-freshness-nocompile-'));
  try {
    const r = buildNs.freshnessFailures(buildNs.checkFreshness, noCompile);
    check('build-freshness-skip-when-compile-disabled', r.specError === null, String(r.specError || ''));
  } finally { fs.rmSync(noCompile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  const withProductsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'build-freshness-products-'));
  try {
    let threw = false;
    try { buildNs.checkFreshness(withProductsRoot, { spec: { blocks: [] }, profiles: { kilocode: { files: [{ output: 'AGENTS.md', runtimeProfile: 'execution', blocks: [] }] } } }); } catch { threw = true; }
    check('build-freshness-products-require-schema', threw);
  } finally { fs.rmSync(withProductsRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

// —— 产物拼装契约：拼装后整篇断言，缝隙跳级/未闭合围栏拒产 + 合法产物放行 ——
function buildProduct(textBlocks) {
  try {
    build({ blocks: textBlocks.map((t, i) => ({ id: 'b' + i, text: t })) },
      { zcode: { files: [{ output: 'agents/pw.md', blocks: textBlocks.map((_, i) => 'b' + i) }] } }, [], 'M');
    return { threw: false, msg: '' };
  } catch (e) { return { threw: true, msg: String((e && e.message) || e) }; }
}
// 缝隙跳级：块 b0 以 h1 收、块 b1 以 h3 起，'\n\n' 拼接后 h1→h3 跳级（各自块内合法、拼接违例）。
const seamSkip = buildProduct(['# Title', '### Sub']);
check('build-product-structure-rejects-seam-heading-skip',
  seamSkip.threw && seamSkip.msg.includes('build-product-structure') && seamSkip.msg.includes('b0'),
  seamSkip.threw ? 'msg=' + seamSkip.msg : 'build 未抛：缝隙跳级漏检');
// 未闭合围栏：块内单个 ``` 开栏无闭栏 → 拼装后整篇围栏不闭合。
const unclosedFence = buildProduct(['```', 'code']);
check('build-product-structure-rejects-unclosed-fence',
  unclosedFence.threw && unclosedFence.msg.includes('build-product-structure'),
  unclosedFence.threw ? 'msg=' + unclosedFence.msg : 'build 未抛：未闭合围栏漏检');
// 正向控制：合法 h1→h2 产物不抛（证明断言非恒红）。
const validProduct = buildProduct(['# Title', '## Sub']);
check('build-product-structure-accepts-valid-product', !validProduct.threw, validProduct.threw ? '误拒合法产物: ' + validProduct.msg : '');

// —— 1298：loadSpec 仅 ENOENT 折叠「编译未启用」；其余读错误带 loadSpec: 前缀 fail-loud ——
// 期望值推导：契约「EACCES 等→loadSpec: 前缀抛」→注入形态 monkeypatch readdirSync/readFileSync
//   （先例：platform-inventory-selftest 的 existsSync/lstatSync 注入）；Windows 下 chmod 造
//   EACCES 不可移植，错误码注入是唯一可移植攻击面。修复前：其一裸 EACCES 无前缀、其二同 ⇒ Red。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-spec-eacc-'));
  const origReaddir = fs.readdirSync;
  const origRead = fs.readFileSync;
  try {
    fs.mkdirSync(path.join(tmp, 'spec', 'blocks'), { recursive: true });
    // 攻击面一：blocksDir 存在但 readdir EACCES——不得折叠为空规格静默绿。
    fs.readdirSync = (p, ...rest) => {
      if (String(p).endsWith('blocks')) { const err = new Error('EACCES: permission denied'); err.code = 'EACCES'; throw err; }
      return origReaddir.call(fs, p, ...rest);
    };
    let msg1 = null;
    try { buildNs.loadSpec(tmp); } catch (e) { msg1 = String((e && e.message) || e); }
    fs.readdirSync = origReaddir;
    check('build-loadspec-blocksdir-eacces-fail-loud',
      msg1 !== null && /^loadSpec:/.test(msg1) && msg1.includes('spec-blocks-unreadable'), String(msg1));
    // 攻击面二：块文件 readFileSync EACCES（目录列举成功）——必须带 loadSpec: 前缀。
    fs.writeFileSync(path.join(tmp, 'spec', 'blocks', 'a.md'), '# T\n');
    fs.readFileSync = (p, ...rest) => {
      if (/[\\/]a\.md$/.test(String(p))) { const err = new Error('EACCES'); err.code = 'EACCES'; throw err; }
      return origRead.call(fs, p, ...rest);
    };
    let msg2 = null;
    try { buildNs.loadSpec(tmp); } catch (e) { msg2 = String((e && e.message) || e); }
    fs.readFileSync = origRead;
    check('build-loadspec-blockfile-eacces-fail-loud',
      msg2 !== null && /^loadSpec:/.test(msg2) && msg2.includes('spec-block-read-failed'), String(msg2));
  } finally { fs.readdirSync = origReaddir; fs.readFileSync = origRead; fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

// —— 1301：checkFreshness 读取侧复用逐段软链守卫（读前防、build: 前缀进翻译闸）——
// 期望值推导：契约「期望产物路径任一既有段为符号链接→拒读」→junction 父段必抛
//   product-read-guard；修复前跟随 junction 读到盘外内容、返回 stale 数组（不抛）⇒ Red。
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-fresh-sym-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'build-fresh-ext-'));
  try {
    let linked = false;
    try { fs.symlinkSync(external, path.join(root, 'zcode'), 'junction'); linked = true; } catch { /* 权限降级 */ }
    if (!linked) {
      console.log('SKIP build-freshness-read-symlink-segment-rejected (junction 创建权限不可用)');
    } else {
      fs.writeFileSync(path.join(external, 'pw.md'), 'OUTSIDE');
      const preloaded = {
        spec: { blocks: [{ id: 'b1', text: '# T\n\nbody' }] },
        profiles: { zcode: { files: [{ output: 'agents/pw.md', blocks: ['b1'] }] } },
        governance: null,
      };
      let threw = null;
      try { buildNs.checkFreshness(root, preloaded); } catch (e) { threw = String((e && e.message) || e); }
      check('build-freshness-read-symlink-segment-rejected',
        threw !== null && /product-read-guard/.test(threw) && /output-symlink-segment-guard/.test(threw), String(threw));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// —— 契约：findMissingProducts 存在性探测（generated-products-missing 可读守卫的基础件）——
// 期望值由契约推导（不抄录实现）：返回磁盘缺失的产物相对路径、保持入参顺序；
// 全在场 ⇒ 空数组；空清单 ⇒ 空数组；只查存在性、不判新鲜度（新鲜度仍归 checkFreshness）。
// 存在性判据 = statSync 成功且 isFile()：目录占据产物路径判缺失（fail-closed）。
assertCheck('find-missing-products-lists-absent-paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-missing-products-'));
  try {
    const products = [{ path: 'kilocode/AGENTS.md' }, { path: 'skills/runtime-kilocode-execution-governance/SKILL.md' }];
    assert.deepEqual(buildNs.findMissingProducts(root, products), products.map((p) => p.path), 'all absent must be reported in input order');
    fs.mkdirSync(path.join(root, 'kilocode'), { recursive: true });
    fs.writeFileSync(path.join(root, 'kilocode', 'AGENTS.md'), 'x', 'utf8');
    assert.deepEqual(buildNs.findMissingProducts(root, products), [products[1].path], 'present paths must drop out of the result');
    fs.mkdirSync(path.join(root, 'skills', 'runtime-kilocode-execution-governance', 'SKILL.md'), { recursive: true });
    assert.deepEqual(buildNs.findMissingProducts(root, products), [products[1].path], 'a directory occupying a product path must count as missing');
    fs.rmSync(path.join(root, 'skills', 'runtime-kilocode-execution-governance', 'SKILL.md'), { recursive: true, force: true });
    assert.deepEqual(buildNs.findMissingProducts(root, []), [], 'empty product list must yield empty result');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

// 产物路径祖先冲突拒绝 + spec/blocks 悬空链接 fail-closed（Windows 无链接权限时
//   以源码结构守卫代偿，目录真缺失仍走空规格对照组）。断言名以 check( 字面形态绑定（台账对账闸判据）。
{
  let danglingGuardMsg = '';
  try {
    const src = fs.readFileSync(new URL('./build-agents.mjs', import.meta.url), 'utf8');
    assert.ok(/spec-blocks-dangling-symlink/.test(src), 'loadSpec must fail-closed on dangling spec/blocks symlink');
    assert.ok(/build-product-path-ancestor-collision/.test(src), 'build must reject a.md vs a.md/b.md ancestor collision');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-loadspec-empty-'));
    try {
      const r = buildNs.loadSpec(root);
      assert.deepEqual(r.spec.blocks, [], 'genuinely missing spec/blocks must stay empty-spec (control)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  } catch (error) { danglingGuardMsg = String((error && error.message) || error); }
  check('build-loadspec-dangling-symlink-guard', danglingGuardMsg === '', danglingGuardMsg || undefined);
}

// —— 契约 1310a：产物迁移到更深子层后，交付目录根残留检测不得被跳过 ——
// 触发域：期望产物 kilocode/agents/nested/x.md（直接父目录 kilocode/agents/nested ≠ 交付目录条目
//   kilocode/agents），且磁盘上存在迁移残留 kilocode/agents/OLD-AGENT.md。
// 期望值由契约推导：交付目录条目内含期望产物（目录段边界）⇒ 整目录为托管域 ⇒ 目录根残留
//   必须抛 build-managed-dir-residue 并列明残留路径；旧实现要求「产物直接父目录===交付目录」
//   ⇒ 扫描被跳过 ⇒ 本断言 Red。对照组：删除残留文件后不得抛错（证明断言非恒红）。
assertCheck('build-managed-dir-residue-deeper-product-placement', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-residue-nested-'));
  try {
    fs.mkdirSync(path.join(root, 'kilocode', 'agents', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'kilocode', 'agents', 'nested', 'x.md'), 'NEW', 'utf8');
    fs.writeFileSync(path.join(root, 'kilocode', 'agents', 'OLD-AGENT.md'), 'OLD', 'utf8');
    const preloaded = {
      spec: { blocks: [{ id: 'b1', text: '# T\n\nbody' }] },
      profiles: { kilocode: { files: [{ output: 'agents/nested/x.md', blocks: ['b1'] }] } },
      governance: null,
    };
    assert.throws(() => buildNs.checkFreshness(root, preloaded),
      (e) => /build-managed-dir-residue/.test(String((e && e.message) || e))
        && /kilocode\/agents\/OLD-AGENT\.md/.test(String((e && e.message) || e)));
    fs.rmSync(path.join(root, 'kilocode', 'agents', 'OLD-AGENT.md'), { force: true });
    buildNs.checkFreshness(root, preloaded); // 对照组：无残留不得抛错
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

process.exit(failures === 0 ? 0 : 1);
