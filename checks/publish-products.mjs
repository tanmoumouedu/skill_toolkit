// checks/publish-products.mjs — 产物投影（dev→products），三方比对 + provenance manifest。
// 校验 dev 源（devMarker）/ 登记目标（basename 含 products）/ 逐件在场后，按白名单逐字节投影；
// 事务语义：全件校验通过才写、写完逐件回读校验、最后写 PRODUCTS-MANIFEST.json；
// 首轮（manifest 不存在）按"创建"处理并记录基线 sha256；此后三方比对（dev 字节 / main 当前字节 /
// manifest sha256）：main 被手改即 fail-closed（non-dev-source），dev 前进且 main 未动才应用。
// 零外部依赖，仅 node:fs / node:path / node:crypto。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 交付集（从 dev 复制到 products 的白名单单一事实源）。
// 不在本列的「二象分歧文件」由 main 侧单独维护（本应不同，见 branch-parity ALLOW_DIFF）：
//   - PRODUCTS-MANIFEST.json：投影产生的 provenance（由 publish 写出），非从 dev 复制；
//   - .gitignore：products worktree 的 main 版由 bootstrap 单独落位（禁被投影覆盖）；
//   - .coderabbit.yaml：main 侧副本须删 4 条屏蔽交付面的 path_filters（≠ dev 版），单独维护；
//   - 根 AGENTS.md：dev-only，不进 main（非交付物）；
//   - README.md / mcp/README.md：二象分歧文件，main 侧独立维护，不参与默认投影与摘要清单
//     （与 branch-parity ALLOW_DIFF 一致）。
// 根 package.json 为受管投影件（非分歧文件）：进交付集并由 projectPackageBytes 在投影
// 管线内改写——剔除指向禁带面（checks/、mcp/tests/）与 dev-only 工具链的悬空脚本引用，
// 其余键原样保留（见 projectPackageBytes）。
export const DELIVERABLES = [
  'package.json',
  'mcp/plan-governor.js',
  'mcp/ledger-scan-core.cjs',
  'mcp/webui.js',
  'mcp/webui-state.js',
  'mcp/webui-client.html',
  'mcp/package.json',
  'skills/README.md',
  'skills/git-commit-msg/',
  'skills/lean-readme/',
  'skills/plan-file-first/',
  'skills/process-ledger-cleanup/',
  'skills/pwsh-gnu-bridge/',
  'skills/review-triage-archaeology/',
  'skills/zcode-plan-first/',
  'skills/branch-surgery/',
  'skills/rework-human-clean/',
  'skills/baseline-redlist/',
  'skills/command-delivery/',
  'skills/runtime-kilocode-execution-governance/',
  'skills/runtime-kilocode-plan-writer-governance/',
  'skills/runtime-kilocode-plan-reviewer-governance/',
  'skills/runtime-kilocode-pr-reviewer-governance/',
  'skills/runtime-codebuddy-execution-governance/',
  'skills/runtime-codebuddy-plan-writer-governance/',
  'skills/runtime-codebuddy-plan-reviewer-governance/',
  'skills/runtime-codebuddy-pr-reviewer-governance/',
  'skills/runtime-zcode-execution-governance/',
  'skills/runtime-zcode-plan-writer-governance/',
  'skills/runtime-zcode-plan-reviewer-governance/',
  'skills/runtime-zcode-pr-reviewer-governance/',
  'kilocode/AGENTS.md',
  'kilocode/agents/',
  'kilocode/README.md',
  'kilocode/permission-template.md',
  'kilocode/pic/',
  'codebuddy/AGENTS.md',
  'codebuddy/agents/',
  'codebuddy/README.md',
  'zcode/AGENTS.md',
  'zcode/agents/',
  'zcode/README.md',
  '.github/assets/badges/',
  '.github/workflows/auto-fill-pr.yml',
  '.github/workflows/bot-review-labeler.yml',
  '.github/workflows/pr-cleanup-reset.yml',
  '.github/scripts/auto-fill-pr.mjs',
  '.github/scripts/bot-review-labeler.mjs',
  '.github/scripts/gh-client.mjs',
  '.github/scripts/pr-cleanup-reset.sh',
  '.github/scripts/set-agnes-config.ps1',
  '.github/pull_request_template.md',
  '.github/rulesets/allow-bot-workflow-triggers.json',
  '.gitattributes',
  'LICENSE',
  'BRANCH-MODEL.md',
];

export const MANIFEST_NAME = 'PRODUCTS-MANIFEST.json';

// 可恢复发布记录（journal）：写盘前登记本次 planned 集与 dev 摘要，全部成功（写盘+回读+manifest）
//   后删除；重试时仅 journal 内且摘要==dev 摘要的文件放行（发布器自身写入的重试，非人工改动）。
export const JOURNAL_NAME = '.publish-journal.json';

// 包投影改写（纯函数）：仅对根 'package.json' 与 'mcp/package.json' 生效，其余 rel 原样
//   返回入参 Buffer（字节透传零变化）。products 支禁带 checks/ 与 mcp/tests/（见
//   branch-parity FORBIDDEN_IN_PRODUCTS），逐字投影会让根包 test/test:final-gate 链与
//   mcp 包 tests/ 脚本悬空——投影管线内改写剔除这些键：
//   根包：删 scripts 的 test / test:final-gate / prepare 与任何 lint*/format* 键，删顶层
//     devDependencies 与 lint-staged（开发态工具链不随交付物投影）；
//   mcp/package.json：删所有指向 tests/ 的脚本键（test、test:serial、test:contract、
//     test:regress、test:closure、test:policy、test:ledger、test:surface、probe、
//     probe:sandbox；另按命令值含 tests/ 路径段兜底），仅余 webui 等运行面包脚本。
//   JSON 解析失败一律 throw（fail-loud：悬空脚本投影比显式报错更坏，禁静默透传）；
//   输出确定性重序列化（JSON.stringify(obj, null, 2) + '\n'），保证 manifest sha、
//   journal 待写 sha、写盘与回读校验字节同源一致。
const ROOT_SCRIPT_DROP = new Set(['test', 'test:final-gate', 'prepare']);
const MCP_SCRIPT_DROP = new Set(['test', 'test:serial', 'test:contract', 'test:regress', 'test:closure', 'test:policy', 'test:ledger', 'test:surface', 'probe', 'probe:sandbox']);

export function projectPackageBytes(rel, devBytes) {
  if (rel !== 'package.json' && rel !== 'mcp/package.json') return devBytes;
  let obj;
  try { obj = JSON.parse(devBytes.toString('utf8')); }
  catch (e) { throw new Error('projectPackageBytes: ' + rel + ' JSON parse failed: ' + String((e && e.message) || e), { cause: e }); }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('projectPackageBytes: ' + rel + ' is not a JSON object');
  }
  if (obj.scripts && typeof obj.scripts === 'object') {
    for (const k of Object.keys(obj.scripts)) {
      const v = obj.scripts[k];
      if (rel === 'package.json'
        ? (ROOT_SCRIPT_DROP.has(k) || k.startsWith('lint') || k.startsWith('format'))
        : (MCP_SCRIPT_DROP.has(k) || (typeof v === 'string' && v.includes('tests/')))) {
        delete obj.scripts[k];
      }
    }
  }
  if (rel === 'package.json') {
    delete obj.devDependencies;
    delete obj['lint-staged'];
  }
  return Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

// SHA-256 摘要形态常量——64 位小写 hex（与本仓 sha256() 产物同口径）；manifest 摘要
//   校验闸（manifest-sha-invalid）判据，位置与 manifest-invalid 同点（先于任何读取/删除/写入）。
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// 二象分歧文件清单——**单一权威源**（branch-parity 的 ALLOW_DIFF 即本导出的再导出别名，
//   同一对象引用；依赖方向固定 branch-parity → publish-products 单向，禁止反向 import 成环）。
//   这些文件 main 侧独立维护，不参与默认投影与摘要清单；退役计算亦排除之——分歧文件从
//   manifest 移除后仅解除追踪（条目删除、目标保留、不尝试删除目标），防「retired-modified
//   拒绝」把独立维护的 main 副本卡死发布。单源性与引用同一性由 publish-products-selftest
//   的 single-source 夹具钉住。
export const DIVERGENT_FILES = new Set([
  'README.md',
  '.gitignore',
  'AGENTS.md',
  'mcp/README.md',
  '.coderabbit.yaml',
  'PRODUCTS-MANIFEST.json',
]);

const toOs = (rel) => rel.split('/').join(path.sep);
const stripSlash = (rel) => rel.replace(/\/+$/, '');
// 相对路径归一单源——反斜杠/中间 /./ 段/重复斜杠收敛为等价拼写
//（manifest 冲突检测键与 prevSha 单轨键；与 governance-schema pushPaths 归一同向）。
//   前导 ./ 须循环剥离（/^(\.\/)+/）——单次 replace 对 '././x' 只剥一层留下 './x'，
//   与 'x' 成为不同归一键，等价拼写冲突检查与退役判定对同一物理文件失联。
const normRelPath = (rel) => String(rel).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/\.(?=\/|$)/g, '').replace(/\/{2,}/g, '/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// dev 源链接校验（fail-closed）：自 devRoot 起逐段 lstat——既有段必须为非符号链接目录，
//   末件必须非链接且 isFile（FIFO/设备/目录形态一律拒）。ENOENT 段放行（expandFiles 判缺）。
//   junction 以 lstatSync().isSymbolicLink() 检测。TOCTOU（校验后、读取前被换）超出本修范围，
//   如实声明：本校验收窄而非闭合竞态窗口。
function devSourceFileFault(root, rel) {
  const segs = String(rel).split('/');
  let cur = root;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, toOs(segs[i]));
    let st;
    try { st = fs.lstatSync(cur); } catch { return null; }
    if (st.isSymbolicLink()) return 'source-link';
    if (i < segs.length - 1 && !st.isDirectory()) return 'source-link';
  }
  let last;
  try { last = fs.lstatSync(cur); } catch { return null; }
  if (!last.isFile()) return 'source-link';
  return null;
}

// 普通文件读取守卫单源——HEAD/manifest/journal/退役目标/写后回读五处共用。
//   非阻塞 openSync（O_RDONLY|O_NONBLOCK|O_NOFOLLOW，win32 缺失常量降级为 0）
//   + 同 fd fstatSync().isFile() 复核 + 经 fd 读取（参照 build-agents.mjs 既有读守卫范式）：
//   FIFO/设备/符号链接形态在被读之前即拒，且校验与读取之间无换目标竞态窗。
//   返回 { ok:true, buf } / { ok:false, code:'missing' }（ENOENT）/ { ok:false, code:<其他> }
//   ——消费方须区分「文件缺失」与「类型不合法/读取失败」两态。
function readRegularFile(abs) {
  const NONBLOCK = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  const NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | NONBLOCK | NOFOLLOW); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, code: 'missing' };
    return { ok: false, code: String((e && e.code) || e) };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { ok: false, code: 'ENOTREG' };
    return { ok: true, buf: fs.readFileSync(fd) };
  } catch (e) {
    return { ok: false, code: String((e && e.code) || e) };
  } finally {
    try { fs.closeSync(fd); } catch { /* 已关闭 */ }
  }
}

// 目标写收容校验（fail-closed）：自 targetRoot 起对 dst 的**祖先段**逐段 lstat——
//   既有段必须为非符号链接目录；ENOENT 段放行（mkdir 将建，对齐「不存在段放行」口径）。
//   末件本身不做目录语义要求（可为既有文件=覆盖、可为链接=由原子替换换目录项不穿透）。
function targetAncestorFault(root, rel) {
  const segs = String(rel).split('/').slice(0, -1);
  let cur = root;
  for (const seg of segs) {
    cur = path.join(cur, toOs(seg));
    let st;
    try { st = fs.lstatSync(cur); } catch { return null; }
    if (st.isSymbolicLink()) return 'target-ancestor-link';
    if (!st.isDirectory()) return 'target-ancestor-not-dir';
  }
  return null;
}

// targetRoot 祖先收容——自文件系统根逐段 lstat 既有祖先段：链接段拒、
//   非 ENOENT 错误拒、ENOENT 缺失段上行续查（缺失段之上仍可能存在真实段）。
//   既有根分支与待创建分支共用——此前既有根分支零祖先校验：中间链接段被 OS
//   透明解析，lstat(targetRoot) 只见链接目标自身，manifest/journal/产物读写可经
//   链接段逸出 targetRoot。
function targetRootParentFault(targetRoot) {
  const abs = path.resolve(targetRoot);
  const rootSeg = path.parse(abs).root;
  let cur = path.dirname(abs);
  while (cur && cur !== rootSeg) {
    let st;
    try { st = fs.lstatSync(cur); }
    catch (e) {
      if (e && e.code === 'ENOENT') { cur = path.dirname(cur); continue; }
      return 'target-root-parent-unreadable';
    }
    if (st.isSymbolicLink()) return 'target-root-parent-symlink';
    cur = path.dirname(cur);
  }
  return null;
}

// 交付路径收容校验：归一后必须为 targetRoot 内相对路径（拒绝绝对路径、盘符、'..' 越界、
//   解析等于根本身）。manifest 是读取/删除操作的信任边界——结构合法（path/sha256 为字符串）
//   不等于位置合法。
// POSIX 逃逸修复：收容校验必须在统一归一身份（normRelPath：反斜杠转 '/'、循环剥前导 ./）
//   之上执行——POSIX 上反斜杠是合法文件名字符，manifest 条目 `a\..\..\x` 按字面单段解析
//   「在根内」，归一后实为 `a/../../x` 越根；后续文件操作消费归一值，故校验口径必须同源。
//   另拒 resolved===base（'.' 等指向根本身的条目——原判定 `resolved !== base &&` 使其过闸）。
function deliverablePathFault(root, rel) {
  const raw = String(rel || '');
  if (raw.length === 0 || path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) return true;
  const norm = normRelPath(raw);
  if (norm.length === 0) return true;
  const base = path.resolve(root || '.');
  const resolved = path.resolve(base, toOs(norm));
  return resolved === base || !resolved.startsWith(base + path.sep);
}

// 原子+不跟随写：同目录唯一临时件（O_EXCL）写入 → mkdir 后收容复跑 → renameSync 覆盖
//   （rename 替换目录项本身，不穿透目标符号链接写）。失败清临时件、旧目标逐字不变。
function writeFileContainAtomic(targetRoot, rel, bytes) {
  const fault = targetAncestorFault(targetRoot, rel);
  if (fault) return { ok: false, reason: fault };
  const dst = path.join(targetRoot, toOs(rel));
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const fault2 = targetAncestorFault(targetRoot, rel);
  if (fault2) return { ok: false, reason: fault2 };
  const tmp = dst + '.tmp-' + crypto.randomBytes(6).toString('hex');
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不改判定 */ }
    return { ok: false, reason: 'write-failed:' + String(e && e.code || e) };
  }
  return { ok: true };
}

// 展开单个交付项为文件清单：目录递归展开；文件返回自身；缺失返回空。
//   返回值 { files, unsafe }：unsafe 收纳文件系统枚举得到、但 normRelPath 下无法无损映射
//   的名字（如含反斜杠——normRelPath 会把 '\' 重释为路径分隔符，校验目标与实际读取目标
//   将不同源）。调用方拼写（files 内条目）不受此闸——'mcp/./x.js' 等归一折叠是既定契约。
function expandFiles(root, rel) {
  const norm = stripSlash(rel);
  const abs = path.join(root, toOs(norm));
  let st;
  try { st = fs.lstatSync(abs); } catch { return { files: [], unsafe: [] }; }
  if (st.isDirectory()) {
    const out = [];
    const unsafe = [];
    const walk = (rd) => {
      for (const e of fs.readdirSync(path.join(root, toOs(rd)), { withFileTypes: true })) {
        const child = rd + '/' + e.name;
        if (normRelPath(child) !== child) { unsafe.push(child); continue; }
        if (e.isDirectory()) walk(child);
        else out.push(child);
      }
    };
    walk(norm);
    return { files: out, unsafe };
  }
  return { files: [norm], unsafe: [] };
}

// 校验 dev 源 / 登记目标 / 逐件在场；任一不过即 fail-closed（ok:false，逐条 rejected），不写任何字节。
// 全过才按事务投影：首轮创建并记基线；此后三方比对（main 手改→non-dev-source；dev 前进→应用；
// 已同步→跳过）；全部写后逐件回读校验，最后写 PRODUCTS-MANIFEST.json。meta 为仅追溯字段（合并入 manifest）。
// 跨进程串行锁：同一 targetRoot 发布全程互斥（锁文件＝目标根同名兄弟 `<name>.publish-lock`，
//   O_EXCL 创建即占）；锁在场即拒 publish-lock-held（不抢占——过期锁交人工清理，fail-closed）。
const PUBLISH_LOCK_SUFFIX = '.publish-lock';
export function publish(options = {}) {
  return acquireLockAndPublish(options, false);
}

function acquireLockAndPublish(options, dirRetry) {
  const targetRoot = options.targetRoot;
  if (!targetRoot) return publishOnce(options);
  const abs = path.resolve(targetRoot);
  const lockPath = path.join(path.dirname(abs), path.basename(abs) + PUBLISH_LOCK_SUFFIX);
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
  } catch (e) {
    if (e && e.code === 'EEXIST') return { ok: false, rejected: [{ path: lockPath, reason: 'publish-lock-held' }] };
    // ENOENT（锁父目录缺失——首投/CI 场景）：先做收容校验（锁路径必须仍落于目标根父目录内），
    //   通过后 mkdirSync recursive 创建缺失目录并以 dirRetry 标志重试一次取锁；重试仍失败或
    //   收容不过 → publish-lock-fault 拒绝。绝不无锁调用 publishOnce，dirRetry 防无限递归。
    if (e && e.code === 'ENOENT' && !dirRetry) {
      const parentAbs = path.dirname(abs);
      const lockAbs = path.resolve(lockPath);
      if (!lockAbs.startsWith(parentAbs + path.sep)) {
        return { ok: false, rejected: [{ path: lockPath, reason: 'publish-lock-fault:parent-unsafe' }] };
      }
      try { fs.mkdirSync(parentAbs, { recursive: true }); }
      catch (me) {
        return { ok: false, rejected: [{ path: lockPath, reason: 'publish-lock-fault:mkdir-' + String((me && me.code) || me) }] };
      }
      return acquireLockAndPublish(options, true);
    }
    return { ok: false, rejected: [{ path: lockPath, reason: 'publish-lock-fault:' + String((e && e.code) || e) }] };
  }
  // PID 写入失败：关闭本次运行刚打开的 fd 并 unlink 本进程以 wx 创建的锁文件（fd 与锁文件双泄漏
  //   修复）；EEXIST 分支的他人锁不在此分支语义内，保持不删。
  try {
    fs.writeSync(lockFd, String(process.pid));
  } catch (e) {
    try { fs.closeSync(lockFd); } catch { /* 已关闭 */ }
    try { fs.unlinkSync(lockPath); } catch { /* 清理失败不改判定，残留锁交人工 */ }
    return { ok: false, rejected: [{ path: lockPath, reason: 'publish-lock-fault:pid-write-' + String((e && e.code) || e) }] };
  }
  try {
    return publishOnce(options);
  } finally {
    try { fs.closeSync(lockFd); } catch { /* 已关闭 */ }
    try { fs.unlinkSync(lockPath); } catch { /* 残留锁交人工清理，不掩盖原始结果 */ }
  }
}

function publishOnce({ devRoot, targetRoot, deliverables = DELIVERABLES, devMarker = 'checks/run.mjs', copy = true, manifestName = MANIFEST_NAME, meta = {} } = {}) {
  const rejected = [];
  if (!devRoot || !fs.existsSync(path.join(devRoot, toOs(devMarker)))) {
    rejected.push({ path: devMarker, reason: 'non-dev-source' });
  }
  const base = targetRoot ? path.basename(path.resolve(targetRoot)) : '';
  if (!targetRoot || !/products/i.test(base)) {
    rejected.push({ path: targetRoot || '', reason: 'unregistered-target' });
  }
  // targetRoot 真身校验（先于任何读取/写入）：既有目标根不得为符号链接——path.resolve 纯词法，
  //   链接根会让 manifest 读写/journal 穿透至链接目标；ENOENT（待创建目标）放行，其祖先段
  //   收容由写入前 targetAncestorFault 复跑保证（mkdir 后二次校验既有机制）。
  if (targetRoot && !rejected.some((r) => r.reason === 'unregistered-target')) {
    // 祖先收容先行（既有根与待创建分支共用）——既有祖先段逐段 lstat：
    //   链接段/不可读段拒，ENOENT 缺失段上行续查。此前既有根分支零祖先校验：
    //   中间链接段被 OS 透明解析，manifest/journal/产物读写可经链接段逸出 targetRoot。
    const parentFault = targetRootParentFault(targetRoot);
    if (parentFault) rejected.push({ path: targetRoot, reason: parentFault });
    let rootStat = null;
    let statFault = false;
    try { rootStat = fs.lstatSync(targetRoot); } catch (e) { if (!(e && e.code === 'ENOENT')) statFault = true; }
    if (statFault) rejected.push({ path: targetRoot, reason: 'target-root-unreadable' });
    else if (rootStat && rootStat.isSymbolicLink()) rejected.push({ path: targetRoot, reason: 'target-root-symlink' });
    else if (rootStat) {
      // 强身份（既有目标根携 .git）：worktree/clone 身份必须可证——HEAD（trim 后）须逐字
      //   为 ref: refs/heads/products；他分支（含 dev）、游离 HEAD、gitdir 破损、.git 链接一律
      //   fail-closed 拒绝——「投影落到错分支」从静默事故变为显式拒绝。无 .git 目标根维持
      //   名称闸＋父链收容最小身份（申报收窄：非 git 目录的分支身份不可由 git 证明，
      //   manifest 三方比对兜底内容完整性；见 BRANCH-MODEL.md「投影」节）。
      const gitPath = path.join(targetRoot, '.git');
      let gSt = null; let gErr = false;
      try { gSt = fs.lstatSync(gitPath); } catch (e) { gErr = !(e && e.code === 'ENOENT'); }
      if (gErr) rejected.push({ path: targetRoot, reason: 'target-git-unreadable' });
      else if (gSt && gSt.isSymbolicLink()) rejected.push({ path: targetRoot, reason: 'target-git-link' });
      else if (gSt) {
        let gitdir = null;
        if (gSt.isFile()) {
          // worktree 形态：.git 文件携 `gitdir: <路径>`（相对路径以 targetRoot 为基解析）。
          let dot = null;
          try { dot = fs.readFileSync(gitPath, 'utf8'); } catch { /* 不可读→保持 null（eslint no-useless-assignment：catch 内重赋 null 冗余） */ }
          const m = dot === null ? null : /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(dot);
          if (!m) rejected.push({ path: targetRoot, reason: 'target-git-unreadable' });
          else { const gd = m[1]; gitdir = path.isAbsolute(gd) ? gd : path.resolve(targetRoot, gd); }
        } else if (gSt.isDirectory()) {
          gitdir = gitPath; // 普通 clone/主工作树形态
        } else {
          rejected.push({ path: targetRoot, reason: 'target-git-unreadable' }); // 异常形态（FIFO/设备等）
        }
        if (gitdir) {
          // HEAD 读取走普通文件守卫（非跟随 open＋同 fd fstat 复核），missing 与
          //   类型不合法/读取失败同归 null（reason 沿用 target-git-unreadable 口径）。
          const hr = readRegularFile(path.join(gitdir, 'HEAD'));
          const head = hr.ok ? hr.buf.toString('utf8') : null;
          if (head === null) rejected.push({ path: targetRoot, reason: 'target-git-unreadable' });
          else if (head.trim() !== 'ref: refs/heads/products') rejected.push({ path: targetRoot, reason: 'target-not-products-branch' });
        }
      }
    }
  }
  // 实时交付集与 prevSha/filesSet 走同一归一键（normRelPath 单源）——等价拼写收敛并去重，
  //   杜绝退役判定与 known 查找对同一文件因字面拼写不齐（expandFiles 仅 stripSlash）而误删现役交付物。
  //   dev 源/路径安全校验仍按 expandFiles 原始键判定（贴近磁盘真实形态），归一只在入集这一刻发生。
  const files = [];
  const filesSeen = new Set();
  for (const rel of deliverables) {
    const expanded = expandFiles(devRoot || '', rel);
    if (expanded.files.length === 0 && expanded.unsafe.length === 0) { rejected.push({ path: stripSlash(rel), reason: 'missing-deliverable' }); continue; }
    // 枚举名无损映射闸——文件系统枚举出的名字在 normRelPath 下不等价（如含 '\'）
    //   即拒（校验/展开/读取必须同一源路径），不得把已校验的目录项重释为另一路径。
    for (const raw of expanded.unsafe) rejected.push({ path: raw, reason: 'enumerated-name-unsafe' });
    for (const raw of expanded.files) {
      const fault = devSourceFileFault(devRoot || '', raw);
      if (fault) { rejected.push({ path: raw, reason: fault }); continue; }
      if (deliverablePathFault(targetRoot, raw)) { rejected.push({ path: raw, reason: 'deliverable-path-unsafe' }); continue; }
      const f = normRelPath(raw);
      if (filesSeen.has(f)) continue;
      filesSeen.add(f);
      files.push(f);
    }
  }
  if (rejected.length > 0) return { ok: false, rejected };
  if (!copy) return { ok: true, rejected: [], files };

  const manifestPath = path.join(targetRoot, manifestName);
  let manifest = null;
  // manifest 存在≠有效：解析失败或缺 deliverables 数组/条目结构非法一律拒发（manifest-invalid），
  //   不得静默降级为首轮触发基线重置——那会让 non-dev-source 手改检测整体失效。
  //   仅文件真正不存在才走首轮。
  //   存在性判定改 lstatSync——existsSync 跟随符号链接，dangling manifest 链接被误判
  //   「不存在」静默走首发（基线重置使 non-dev-source 手改检测整体失效）；目录项存在时要求
  //   普通文件——符号链接拒 manifest-symlink，目录形态仍走既有读取通道（EISDIR→
  //   manifest-unreadable，既有夹具语义保持）。
  let manifestStat = null;
  try { manifestStat = fs.lstatSync(manifestPath); }
  catch (e) {
    if (!(e && e.code === 'ENOENT')) {
      rejected.push({ path: manifestName, reason: 'manifest-unreadable:' + String((e && e.code) || 'stat-failed') });
      return { ok: false, rejected };
    }
  }
  if (manifestStat) {
    if (manifestStat.isSymbolicLink()) {
      rejected.push({ path: manifestName, reason: 'manifest-symlink' });
      return { ok: false, rejected };
    }
    // manifest 读取走普通文件守卫——读取失败（EISDIR/EACCES/EPERM/ENOTREG 等）独立
    //   reason 浮出（manifest-unreadable:<code>）；解析失败≠读取失败≠结构非法，四态分立保持。
    const mr = readRegularFile(manifestPath);
    if (!mr.ok) {
      rejected.push({ path: manifestName, reason: 'manifest-unreadable:' + mr.code });
      return { ok: false, rejected };
    }
    let parsed = null;
    let parseFault = null;
    try { parsed = JSON.parse(mr.buf.toString('utf8')); }
    catch (e) { parseFault = String(e && e.message || e); }
    if (parseFault !== null || parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.deliverables)
      || !parsed.deliverables.every((d) => d && typeof d.path === 'string' && typeof d.sha256 === 'string')) {
      rejected.push({ path: manifestName, reason: 'manifest-invalid' });
      return { ok: false, rejected };
    }
    // 摘要形态闸——64 位小写 hex（与 sha256() 产物同口径）；无效摘要≠
    //   结构非法：独立 reason 携带首个坏登记路径（manifest-sha-invalid:<path>，诊断点名）；
    //   位置与 manifest-invalid 同点——先于任何读取、删除与写入（错误输入在处理其他产物前停止）。
    if (!parsed.deliverables.every((d) => SHA256_HEX_RE.test(d.sha256))) {
      const shaBad = parsed.deliverables.find((d) => !SHA256_HEX_RE.test(d.sha256));
      rejected.push({ path: manifestName, reason: 'manifest-sha-invalid:' + String(shaBad && shaBad.path || '?') });
      return { ok: false, rejected };
    }
    // 清单路径收容：全部登记路径归一后必须仍在 targetRoot 内（绝对路径/'..' 越界即拒发），
    //   校验先于任何读取与删除——manifest 条目不得成为根外文件的读写把手。
    for (const d of parsed.deliverables) {
      if (deliverablePathFault(targetRoot, d.path)) {
        rejected.push({ path: manifestName, reason: 'manifest-path-unsafe:' + d.path });
        return { ok: false, rejected };
      }
      // 归一后仍含 '..' 段的条目——根内 '..'（如 a/../x）被 path.resolve 静默消解而
      //   过收容闸，prevSha 保留字面键与干净键构成不同键，等价拼写冲突检查与退役判定对
      //   该键失联（退役循环可经解析读取命中摘要后删除目标）。一律 fail-closed 为
      //   manifest-path-ambiguous 拒发，先于任何读取/删除动作；normRelPath 已把 '\' 归一
      //   为 '/'，逐段判 '/' 分隔即同时覆盖两种分隔符拼写。合法根内相对路径不受影响。
      if (normRelPath(d.path).split('/').includes('..')) {
        rejected.push({ path: manifestName, reason: 'manifest-path-ambiguous:' + d.path });
        return { ok: false, rejected };
      }
    }
    manifest = parsed;
  }
  // 退役摘要读取与 planned 摘要读取之前完成祖先收容预检。
  //   预检集＝当前交付展开文件 ∪ manifest 登记退役候选 ∪ manifestName（退役候选自
  //   manifest.deliverables 直接取）。manifest 为根级文件（无祖先段），其读取收容由
  //   目标根真身校验（先于读取）承载；写入/删除前既有复检不变——预检是第一道闸，不是唯一闸。
  //   预检消费归一身份（normRelPath）——与收容校验/文件操作同一口径，POSIX 反斜杠拼写不再漏检。
  const precheckSet = new Set([...files, ...deliverables.map((x) => stripSlash(normRelPath(x))), manifestName]);
  if (manifest && Array.isArray(manifest.deliverables)) {
    for (const d of manifest.deliverables) if (d && typeof d.path === 'string') precheckSet.add(normRelPath(d.path));
  }
  for (const f of precheckSet) {
    const fault = targetAncestorFault(targetRoot, f);
    if (fault) return { ok: false, rejected: [{ path: f, reason: fault }] };
  }
  const prevSha = new Map();
  if (manifest && Array.isArray(manifest.deliverables)) {
    // 等价拼写收敛为同一归一键——同键异摘要＝双轨绕行面（字面轨与归一轨
    //   各消费一次），显式拒发（fail-closed 交人工）；同键同摘要（纯重复登记）维持
    //   旧行为（幂等覆盖）。prevSha 单轨键＝归一相对路径，与 filesSet 对齐。
    const seenNorm = new Map();
    for (const d of manifest.deliverables) if (d && typeof d.path === 'string') {
      const np = normRelPath(d.path);
      const prev = seenNorm.get(np);
      if (prev !== undefined && prev !== d.sha256) {
        rejected.push({ path: manifestName, reason: 'manifest-equivalent-spelling-collision:' + d.path });
        return { ok: false, rejected };
      }
      seenNorm.set(np, d.sha256);
      prevSha.set(np, d.sha256);
    }
  }

  // journal 归属谓词——目标字节仍等于 journal 登记摘要（＝发布器中断写入的字节原样在场）。
  //   journal 结构任何一段不符（planned 非数组/sha256 非对象）一律 false（fail-closed）。
  //   摘要灭失修复：登记摘要接受「本次待写摘要（sha256）或保留摘要（preserved）」命中——
  //   多次崩溃重试下先前待写摘要经 preserved 结转后仍可作归属证据。
  // journal 加载谓词前移至退役循环之前——退役判定与提交前复核共用同一归属规则。
  const journalOwnsInterruptedWrite = (jr, file, targetSha) => {
    if (!jr || !Array.isArray(jr.planned) || !jr.planned.includes(file)) return false;
    if (!jr.sha256 || typeof jr.sha256 !== 'object') return false;
    if (jr.sha256[file] === targetSha) return true;
    return Boolean(jr.preserved && typeof jr.preserved === 'object'
      && Object.prototype.hasOwnProperty.call(jr.preserved, file) && jr.preserved[file] === targetSha);
  };
  const journalPath = path.join(targetRoot, JOURNAL_NAME);
  // journal 加载走普通文件守卫；missing 与类型不合法/解析失败同归「无 journal」（null）——
  //   journal 是恢复证据而非信任根，读取失败只意味着归属不可主张，写盘通道会显式报错。
  let journal;
  try {
    const jr = readRegularFile(journalPath);
    journal = jr.ok ? JSON.parse(jr.buf.toString('utf8')) : null;
  } catch { journal = null; }

  // 退役文件判定（副作用延后到拒绝闸之后执行）：manifest 登记而当前交付集不再包含者——
  //   目标摘要==manifest 记录 → 删除目标（父目录空则清理）；目标已被修改 → retired-modified
  //   拒绝并保留。归属扩为「==manifest 基线 或 journal 判定为发布器写入版本在场」，
  //   两者皆不符（人工修改/journal 陈旧）仍拒绝并保留。分歧文件（DIVERGENT_FILES）与
  //   manifest 自身排除——分歧文件仅解除追踪。
  const filesSet = new Set(files);
  const retiredDecisions = [];
  for (const f of prevSha.keys()) {
    if (filesSet.has(f) || DIVERGENT_FILES.has(f) || f === manifestName) continue;
    // 大小写重合查重——大小写不敏感卷上退役候选与现役交付项仅大小写不同即
    //   解析到同一文件，unlink 将毁现役交付物字节。存在现役路径的大小写变体（非
    //   精确相同）一律拒发（fail-closed 交人工；大小写敏感卷该形态不可达，零误伤）。
    //   查重先于任何目标字节读取，判定跨平台一致。
    if ([...filesSet].some((a) => a !== f && a.toLowerCase() === f.toLowerCase())) {
      rejected.push({ path: f, reason: 'retired-case-collision' });
      continue;
    }
    const tgtAbs = path.join(targetRoot, toOs(f));
    // 退役目标读取走普通文件守卫；区分 missing（无需动作）与类型不合法/读取失败。
    const rr = readRegularFile(tgtAbs);
    if (!rr.ok && rr.code === 'missing') continue; // 目标已不在场——无需动作
    if (!rr.ok) { rejected.push({ path: f, reason: 'retired-read-failed:' + rr.code }); continue; }
    const tgtShaR = sha256(rr.buf);
    // 非读取类判定不变；journal 归属作为与基线并列的删除依据。
    if (tgtShaR === prevSha.get(f)) retiredDecisions.push({ f, action: 'delete' });
    else if (journalOwnsInterruptedWrite(journal, f, tgtShaR)) retiredDecisions.push({ f, action: 'delete' });
    else { retiredDecisions.push({ f, action: 'reject' }); rejected.push({ path: f, reason: 'retired-modified' }); }
  }

  const planned = [];
  const nextDeliverables = [];
  const tgtDigest = new Map(); // 当前已验证目标摘要（f→sha256|null）——journal 并集保留判据消费。
  for (const f of files) {
    const rawDevBytes = fs.readFileSync(path.join(devRoot, toOs(f)));
    // 包投影改写：命中 rel 的字节在计算摘要前改写——manifest sha、journal 待写摘要、
    // 写盘与回读校验一律消费改写后字节（三方一致）；非包文件返回同一 Buffer 零变化。
    const devBytes = projectPackageBytes(f, rawDevBytes);
    const devSha = sha256(devBytes);
    nextDeliverables.push({ path: f, sha256: devSha });
    const tgtAbs = path.join(targetRoot, toOs(f));
    const tgtExists = fs.existsSync(tgtAbs);
    const tgtSha = tgtExists ? sha256(fs.readFileSync(tgtAbs)) : null;
    tgtDigest.set(f, tgtSha);
    if (manifest === null) {
      // 首轮：按"创建"处理——缺失或内容不同则写，记录基线。
      if (!tgtExists || tgtSha !== devSha) planned.push({ f, devBytes });
      continue;
    }
    const known = prevSha.has(f) ? prevSha.get(f) : null;
    if (known === null && tgtExists) {
      if (tgtSha !== devSha) {
        // 首次纳管边界：prev manifest 未登记该件而 products 侧在场版本恰等于 dev 原始
        //   （未应用投影改写）字节——即旧逐字投影遗留（改写管线上线前已投影的包文件）。
        //   视为合法遗留：采纳并计划投影改写后字节、随当前 manifest 登记。非包文件
        //   raw==改写后（同一 Buffer），tgtSha!==devSha 蕴含 tgtSha!==rawSha，本分支天然
        //   只对包改写件可达，不放宽其他未登记路径的 non-dev-source 判定。
        if (tgtSha === sha256(rawDevBytes)) {
          planned.push({ f, devBytes });
          continue;
        }
        // journal 归属恢复：目标字节==journal 登记摘要（发布器中断写入原样在场）→ 安全重试，
        //   以当前 dev 字节重计划（dev 在中断后前进是合法前进；journal 记录中断时刻字节，不作
        //   终态断言）；摘要不符（人工改动/journal 陈旧）→ 保留原字节拒发。
        if (journalOwnsInterruptedWrite(journal, f, tgtSha)) {
          planned.push({ f, devBytes });
          continue;
        }
        rejected.push({ path: f, reason: 'non-dev-source' });
      }
      continue;
    }
    if (!tgtExists) {
      // 首投创建：旧基线未登记且目标不存在＝合法 dev 前进（新增交付物），允许投影创建；
      //   基线已登记但目标缺失仍是手删，维持拒绝。
      // journal.retired 退役证据——退役删除后的中断重试（journal 持久化该件
      //   退役摘要且等于登记基线）放行重建；无证据手删仍拒。
      if (known === null) { planned.push({ f, devBytes }); continue; }
      if (journal && journal.retired && typeof journal.retired === 'object'
        && Object.prototype.hasOwnProperty.call(journal.retired, f) && journal.retired[f] === known) {
        planned.push({ f, devBytes }); continue;
      }
      rejected.push({ path: f, reason: 'missing-in-target' }); continue;
    }
    if (known !== null && tgtSha !== known) {
      // 重试放宽为「归属＋当前 dev 重计划」——目标摘要等于 journal 待写摘要即归属
      //   成立（发布器字节原样在场），dev 中断后前进合法（与未登记路径同语义）；目标
      //   摘要等于旧目标摘要（prior 登记值）经 tgtSha===known 正常路径放行；两摘要均不匹配
      //   →仍拒绝，人工改动被保留并显式浮出，不当「发布器重试」覆盖。
      // 判定收敛为 journal 归属单源谓词（逐字等价——planned 在场＋sha256 对象形＋该件登记摘要等于目标摘要）。
      if (journalOwnsInterruptedWrite(journal, f, tgtSha)) {
        planned.push({ f, devBytes });
        continue;
      }
      rejected.push({ path: f, reason: 'non-dev-source' }); continue; // main 被手改
    }
    if (tgtSha === devSha) continue; // 已同步
    planned.push({ f, devBytes }); // dev 前进且 main 未动 → 应用
  }
  if (rejected.length > 0) return { ok: false, rejected }; // fail-closed：不写任何字节

  const retiring = retiredDecisions.filter((d) => d.action === 'delete');
  const hasChanges = planned.length > 0 || retiring.length > 0;
  const destinations = [manifestName, ...planned.map((p) => p.f), ...retiring.map((d) => d.f)];
  if (hasChanges) destinations.push(JOURNAL_NAME);
  for (const f of destinations) {
    const fault = targetAncestorFault(targetRoot, f);
    if (fault) return { ok: false, rejected: [{ path: f, reason: fault }] };
  }
  if (hasChanges) {
    // journal 双摘要——sha256=待写（dev）摘要、prior=已验证旧目标摘要（planned 中
    //   有登记基线者）；提交前不清理（唯一清理点＝全部成功后的既有 unlink）。
    // 摘要灭失修复：替换 journal 时对旧 journal 的 planned/sha256 条目做并集保留——旧登记
    //   摘要仍等于当前已验证目标摘要或本次待写摘要者转入 preserved（多次崩溃后先前待写摘要
    //   仍可作恢复归属证据）；与两者皆不符的条目丢弃（拒绝由逐文件既有通道处理）。
    const pendingSha = Object.fromEntries(planned.map((p) => [p.f, sha256(p.devBytes)]));
    const preservedSha = {};
    if (journal && Array.isArray(journal.planned) && journal.sha256 && typeof journal.sha256 === 'object') {
      for (const file of journal.planned) {
        if (typeof file !== 'string') continue;
        // 双键候选收集——读取侧 journalOwnsInterruptedWrite 为双源判定（sha256/preserved
        //   皆查），重建侧不得在 sha256 键在场时跳过 preserved：两键各自按自有键检查，收集
        //   为候选集。随后 tgtDigest（当前已验证目标字节）命中优先结转，其次 pendingSha；
        //   两者皆不命中仍丢弃，不放宽拒绝通道。
        const cands = [];
        if (Object.prototype.hasOwnProperty.call(journal.sha256, file)) cands.push(journal.sha256[file]);
        if (journal.preserved && typeof journal.preserved === 'object'
          && Object.prototype.hasOwnProperty.call(journal.preserved, file)) cands.push(journal.preserved[file]);
        const tgtSha = tgtDigest.get(file);
        if (tgtSha !== undefined && cands.includes(tgtSha)) preservedSha[file] = tgtSha;
        else if (pendingSha[file] !== undefined && cands.includes(pendingSha[file])) preservedSha[file] = pendingSha[file];
      }
    }
    // retired 凭证结转修复：新 journal 结转旧 journal.retired 证据（重建闸依赖
    //   journal.retired[f]===known），再叠加本次 retiring——凭证保留至对应文件成功重建
    //   并提交 manifest（成功时随 journal unlink 一并解除）；无凭证手删仍走既有拒绝。
    const retiredMerged = {};
    if (journal && journal.retired && typeof journal.retired === 'object') {
      for (const k of Object.keys(journal.retired)) retiredMerged[k] = journal.retired[k];
    }
    for (const d of retiring) retiredMerged[d.f] = prevSha.get(d.f);
    const journalBody = JSON.stringify({
      planned: planned.map((p) => p.f),
      sha256: pendingSha,
      preserved: preservedSha,
      prior: Object.fromEntries(planned.filter((p) => prevSha.has(p.f)).map((p) => [p.f, prevSha.get(p.f)])),
      retired: retiredMerged,
    }, null, 2) + '\n';
    const jw = writeFileContainAtomic(targetRoot, JOURNAL_NAME, Buffer.from(journalBody, 'utf8'));
    if (!jw.ok) return { ok: false, rejected: [{ path: JOURNAL_NAME, reason: 'journal-write-failed:' + jw.reason }] };
    let recorded;
    try { recorded = fs.readFileSync(journalPath, 'utf8'); } catch { recorded = null; }
    if (recorded !== journalBody) return { ok: false, rejected: [{ path: JOURNAL_NAME, reason: 'journal-verify-failed' }] };
  }
  for (const { f, devBytes } of planned) {
    const w = writeFileContainAtomic(targetRoot, f, devBytes);
    if (!w.ok) return { ok: false, rejected: [{ path: f, reason: w.reason }] };
  }
  for (const { f, devBytes } of planned) {
    // 写后回读走普通文件守卫——missing/类型不合法/读取失败同归 write-verify-failed。
    const rb = readRegularFile(path.join(targetRoot, toOs(f)));
    if (!rb.ok || sha256(rb.buf) !== sha256(devBytes)) return { ok: false, rejected: [{ path: f, reason: 'write-verify-failed' }] };
  }
  for (const { f } of retiring) {
    const tgtAbs = path.join(targetRoot, toOs(f));
    const fault = targetAncestorFault(targetRoot, f);
    if (fault) return { ok: false, rejected: [{ path: f, reason: fault }] };
    // 提交前复核同规则——读走普通文件守卫；目标字节须等于基线摘要或 journal
    //   归属成立（发布器写入版本在场），既不匹配基线也不匹配 journal 的人工修改拒绝删除。
    try {
      const cur = readRegularFile(tgtAbs);
      if (!cur.ok && cur.code === 'missing') continue; // 已不在场——竞态删除幂等放行
      if (!cur.ok) return { ok: false, rejected: [{ path: f, reason: 'retired-delete-failed' }] };
      const curSha = sha256(cur.buf);
      if (curSha !== prevSha.get(f) && !journalOwnsInterruptedWrite(journal, f, curSha)) {
        return { ok: false, rejected: [{ path: f, reason: 'retired-modified' }] };
      }
      fs.unlinkSync(tgtAbs);
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return { ok: false, rejected: [{ path: f, reason: 'retired-delete-failed' }] };
    }
    let dir = path.dirname(tgtAbs);
    const rootAbs = path.resolve(targetRoot);
    while (dir !== rootAbs && dir.startsWith(rootAbs + path.sep)) {
      let entries;
      try { entries = fs.readdirSync(dir); } catch { break; }
      if (entries.length !== 0) break;
      try { fs.rmdirSync(dir); dir = path.dirname(dir); } catch { break; }
    }
  }
  const outManifest = { ...meta, deliverables: nextDeliverables, timestamp: new Date().toISOString() };
  const mw = writeFileContainAtomic(targetRoot, manifestName, Buffer.from(JSON.stringify(outManifest, null, 2) + '\n', 'utf8'));
  if (!mw.ok) return { ok: false, rejected: [{ path: manifestName, reason: mw.reason }] };
  // 全部成功后删除 journal（删除失败仅告警语义：残留 journal 只会放行下轮同摘要重试，无扩面）。
  try { fs.unlinkSync(journalPath); } catch { /* ENOENT 或残留——均不改变成功判定 */ }
  return { ok: true, rejected: [], written: planned.map((p) => p.f) };
}

// CLI：node checks/publish-products.mjs <targetRoot> [devRoot]
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch { return false; }
})();
if (invokedDirectly) {
  const [targetRoot, devRoot = process.cwd()] = process.argv.slice(2);
  if (!targetRoot) {
    console.error('用法: node checks/publish-products.mjs <products-target> [devRoot]');
    process.exit(2);
  }
  const res = publish({ devRoot, targetRoot });
  if (!res.ok) {
    for (const r of res.rejected) console.error('REJECT ' + r.path + ' :: ' + r.reason);
    console.log('PUBLISH FAILED rejections=' + res.rejected.length);
    process.exit(1);
  }
  console.log('PUBLISH OK written=' + (res.written ? res.written.length : 0) + ' (manifest: ' + MANIFEST_NAME + ')');
}
