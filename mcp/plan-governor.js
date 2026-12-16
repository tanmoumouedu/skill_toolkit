#!/usr/bin/env node
/**
 * plan-governor.js（恒定最严档 + 受控 scoped 写面，零外部依赖）
 *
 * 机制 = 双实例能力绑定（capability binding），非 server 端 RBAC——
 * server 不解析调用者身份，身份由实例注册 env 在启动期静态绑定。
 *
 * 写面 = 受控 scoped 写：早期写工具（write_plan/write_review_report/write_pr_review_report）已从工具表移除，
 *   调用落到统一 -32601 Tool not found；落盘只经受控写工具 write_scoped_file/edit_scoped_file/append_scoped_file。
 *   受控写命中记 stderr/审计行（tool/role/mode），供宿主日志审计。
 * 本 server 默认对文件系统零写入：不备份、不写产物。
 * 显式例外一（落工作区）：受控写工具 write_scoped_file 命中时写受控计划目录（.kilo 下 plans 子目录）中的 .md，
 *   并按需创建其父目录骨架（仅该工具触发；是唯一落工作区的写面）。
 *   受控写双模（env MCP_WRITE_MODE，缺省 sub，作用于 write/edit/append_scoped_file）：sub=主实例加宿主声明的 runtime_scope（ZCode 路）；
 *   all=实例即身份锚（CodeBuddy 路，宿主工具表物理路由主/子到不同实例）；两模式共用同一受控计划目录路径锁，锁域零差异。
 * 显式例外二（工作区之外）：宿主以 MCP_AUDIT_LOG=1 注册时，每次命令裁决与执行结果追加一行 JSON 至
 *   ~/.config/kilo/governor-audit.jsonl（用户级，与工作区 cwd 解耦；供本地 WebUI 监控真实审计流）；
 *   未开启时零副作用。
 * 边界：本服务的计划与报告落盘统一走受控 scoped 写，早期写工具不在工具表中。
 *   ZCode 子代理使用受控写；Kilo Code 三份 SP 代理的原生 edit/write 为标量 deny，经 MCP 落盘；
 *   CodeBuddy 由宿主工具表路由到对应实例。宿主 jsonc 内联权限表与 code 执行模式的原生写权限
 *   是独立放行面，不由本服务控制；细节见 mcp/README.md「注意事项与暗坑」。
 * 显式例外三（ensureVirtualDrive 写面）：沙箱就绪阶段创建 T 盘 README 及目录骨架，
 *   探针 sandbox-readme-auto-created 实证该写入；另 subst 挂载操作（subst T: /D 拆挂 + 重挂）
 *   属 OS 虚拟盘映射，不等同文件写入。密钥 token 写入归属 webui.js（admin/sandbox token 定义处），不在本文件。
 *
 * 双实例（同一份代码，两份注册）：
 *   - plan-governor-main    : env { MCP_ROLE: "main" }
 *   - plan-governor-subagent: env { MCP_ROLE: "subagent" }
 *
 * 模式通道：本 server 不依赖会话模式信号——MCP 协议不向 server 注入模式状态，
 *   故 main 实例一律按最严档（plan）执法。密钥文件 policy-key 的唯一职责是策略文件 HMAC 签名与验签。
 *
 * main 实例执法（每次 tools/call，结构闸/黑名单/禁入恒先于模式，任何模式都拒）：
 *   - 恒 plan 最严档：只允许白名单只读/测试命令；灰区、写命令一律 deny 并引导走宿主原生交互。
 *   本 server 绝不弹 OS 窗。
 *
 * subagent 实例执法（恒定最严）：
 *   白名单只读/测试静默放行；灰区/禁入/黑名单/结构闸一律静默 deny（0 弹窗）；写面受控工具按实例身份档放行（早期写工具不存在）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { exec, execSync, spawnSync, spawn } = require('child_process');
const ledgerScanCore = require('./ledger-scan-core.cjs');

const WORKSPACE = process.cwd();


// 身份 = 实例绑定（启动期 env 静态确定；未登记值按最严 subagent fail-closed）
const ROLE = process.env.MCP_ROLE === 'main' ? 'main' : 'subagent';

// 受控写模式 = 部署期 env 锚（与 MCP_ROLE 同信任级：人手配置于 MCP 注册，代理进程不可伪造）：
//   仅作用于 write_scoped_file / edit_scoped_file 两工具的裁决分发，不参与任何其他 MCP 工具。
//   sub : 缺省。调用方须经 params._meta.runtime_scope 自声明（ZCode 注入路）；双锚执法不变，subagent 实例恒拒。
//   all : 「调用打到哪个实例」即身份锚（CodeBuddy 宿主工具表把主/子物理路由到不同实例，无需自声明）。
//   未设/非逐字 'all' 一律 fail-closed 到 sub；两模式共用同一 resolveScopedPlanTarget 锁域，锁域零差异。
const WRITE_MODE = process.env.MCP_WRITE_MODE === 'all' ? 'all' : 'sub';

// 临时身份探针：单一事实源谓词，
//   同时门控 initialize 抓取 / tools/list 注册 / tools/call 分发，杜绝视图-执行分叉。
//   仅字面量 "1" 判定启用（fail-closed）；探针零副作用（不落盘/不执行/不外发）。
const PROBE_FLAG_ON = process.env.MCP_IDENTITY_PROBE === '1';
let _lastInitializeClientInfo = null;
// 探针 _meta 白名单投影：仅回显身份信号类字段原值，其余键值置占位（值隐键存，
//   非机密键名保留可诊断性，机密值不外泄）。判据不依赖值内容，无法用特定 key 名绕过。
function redactProbeMeta(m) {
  if (!m || typeof m !== 'object') return {};
  const allow = ['runtime_scope', 'transport', 'report_path', 'session_id', 'lease_sid'];
  const out = {};
  for (const k of Object.keys(m)) out[k] = allow.includes(k) ? m[k] : '<redacted>';
  return out;
}

// —— 宿主身份契约（可验证路径收紧，不声称物理身份绑定）——
const REPORT_SURFACE_RE = /^(?:review|pr-review)\/.+\.md$/;
// 文件系统大小写敏感性探测（缓存，惰性求值）——写混合大小写探针文件，查异大小写名是否可见。
// 探测失败 → 按大小写不敏感处理（fail-closed：报告面判定更宽，main 报告面拒绝更严）。
let _fsCaseInsensitiveCache = null;
function fsCaseInsensitive() {
  if (_fsCaseInsensitiveCache !== null) return _fsCaseInsensitiveCache;
  let sensitive = false;
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-case-'));
    fs.writeFileSync(path.join(d, 'CaseProbe'), 'x');
    sensitive = !fs.existsSync(path.join(d, 'caseprobe'));
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不改判定 */ }
  } catch { /* 探测失败：保持初始 false → 按大小写不敏感处理（fail-closed） */ }
  _fsCaseInsensitiveCache = !sensitive;
  return _fsCaseInsensitiveCache;
}
function surfaceFirstSeg(rel) {
  const s = String(rel || '');
  const seg = s.split('/')[0];
  return fsCaseInsensitive() ? seg.toLowerCase() : seg;
}
function reportSurfaceHit(rel) {
  const s = String(rel || '');
  return REPORT_SURFACE_RE.test(fsCaseInsensitive() ? s.toLowerCase() : s);
}
// 路径比较折叠谓词：大小写不敏感卷上租约文件名与正文 target 映射按小写归一比较（与 surfaceFirstSeg 同族），
//   大小写敏感卷保持逐字比较。
function foldCaseRel(s) {
  const v = String(s || '');
  return fsCaseInsensitive() ? v.toLowerCase() : v;
}
function canonicalScopedRel(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (!s || s.includes('..') || /[\r\n]/.test(s) || /^[A-Za-z]:/.test(s) || s.startsWith('/')) return null;
  const clean = s.replace(/^\.\/+/, '');
  return /^[\w.-]+(?:\/[\w.-]+)*\.md$/.test(clean) ? clean : null;
}
function scopedReportMeta(params) {
  const m = params && params._meta ? params._meta : {};
  const out = {};
  const rpRaw = m.report_path;
  const rp = typeof rpRaw === 'string' ? canonicalScopedRel(rpRaw) : null;
  const rpSurface = rp ? (rp.startsWith('.kilo/plans/') ? rp.slice('.kilo/plans/'.length) : rp) : '';
  out.reportPathInvalid = Object.prototype.hasOwnProperty.call(m, 'report_path')
    && (typeof rpRaw !== 'string' || !rp || (!reportSurfaceHit(rpSurface) && !/^[^/]+\.md$/.test(rpSurface)));
  if (rp) out.report_path = rp;
  if (typeof m.lease_sid === 'string' && m.lease_sid && !/[|\r\n]/.test(m.lease_sid)) out.lease_sid = m.lease_sid;
  if (typeof m.session_id === 'string' && m.session_id && !/[|\r\n]/.test(m.session_id)) out.session_id = m.session_id;
  return out;
}
function enforceReportPathBinding(g, meta) {
  if (meta.reportPathInvalid) return '[report-path-binding] _meta.report_path 字段存在但无效（须 canonical review/*.md 或 pr-review/*.md），fail-closed 拒绝，不按未提供处理';
  if (!meta.report_path) return null;
  const targetRel = '.kilo/plans/' + g.rel;
  if (targetRel !== meta.report_path) {
    return '[report-path-binding] 报告路径绑定失败：目标 ' + targetRel + ' 与 _meta.report_path ' + meta.report_path + ' 不一致（canonical rel 必须逐字一致）';
  }
  return null;
}
function readActiveLeaseHolder(leaseRelArg, expectedBodyRel) {
  const leaseRel = String(leaseRelArg || '');
  if (!leaseRel) return null;
  const p = path.join(WORKSPACE, leaseRel);
  let text;
  try { text = fs.readFileSync(p, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; return { corrupt: true }; }
  const first = String(text).split(/\r?\n/)[0] || '';
  // 单一事实源：首行解析收敛到 parseLeaseFirstLine（与 lease_acquire/inspectOtherLeases 同口径）。
  const parsed = parseLeaseFirstLine(first);
  if (parsed.state === 'corrupt') return { corrupt: true };
  if (parsed.state === 'released') return null;
  // 新契约：LEASE: 即表示目标被占用；timestamp 只做格式/CAS 校验，不参与任何新鲜/陈旧判断。
  // 映射校验——首行 target 必须映射到该正文（target+'.md'===expectedBodyRel），失配按 corrupt 同级 fail-closed。
  if (expectedBodyRel && foldCaseRel(parsed.target + '.md') !== foldCaseRel(expectedBodyRel)) {
    // 合法他者租约（文件名可由首行 target 与 role 自解释）只跳过，不按 corrupt 阻塞正文写入。
    const leaseRel = String(leaseRelArg || '');
    const prefix = '.kilo/plans/';
    const fileRel = leaseRel.startsWith(prefix) ? leaseRel.slice(prefix.length) : path.basename(leaseRel);
    const role = parsed.role;
    const selfExplained = foldCaseRel(fileRel) === foldCaseRel(parsed.target + '.lease.md')
      || (role && foldCaseRel(fileRel) === foldCaseRel(parsed.target + '.' + role + '.lease.md'));
    if (selfExplained) return null;
    return { corrupt: true };
  }
  return { holder: parsed.sid };
}
// 正文租约候选族单源——同目录一层内 X.lease.md（无角色）与 X.<role>.lease.md（role＝[A-Za-z0-9._-]+）。
// 目录不存在（ENOENT/ENOTDIR）按无候选处理（与 readActiveLeaseHolder ENOENT→null 口径一致）；
// 其他读取错误经 { ok:false, error } 上浮交调用方 fail-closed（不冒充无租约）。候选族枚举只扫同目录一层（与 LEASE_SCAN_DIRS 域一致）。
// 非 canonical rel（含空格/非 ASCII 文件名——canonicalScopedRel 的 \w 为 ASCII-only，而
//   resolveScopedPlanTarget 接受之）同样经 { ok:false, error } fail-closed，不得静默当「无租约」
//   放过租约闸——enforceActiveLeaseHolder 拒绝写入，hasMatchingActiveLease 返回 false 使 sub 档
//   报告面走既有拒绝路；lease_acquire 侧 targetId 已先行 ASCII 校验，本分支不改变其可达面。
function resolveBodyLeaseCandidates(rel) {
  const clean = canonicalScopedRel(rel);
  if (!clean) return { ok: false, list: [], error: 'lease-target-not-canonical:' + String(rel) };
  const base = clean.replace(/\.md$/, '');
  const slash = base.lastIndexOf('/');
  const dirRel = slash === -1 ? '' : base.slice(0, slash);
  const name = slash === -1 ? base : base.slice(slash + 1);
  const dirAbs = path.join(WORKSPACE, '.kilo', 'plans', ...(dirRel ? [dirRel] : []));
  let entries;
  try { entries = fs.readdirSync(dirAbs); }
  catch (e) {
    // ENOENT/ENOTDIR＝目录不存在或被非目录占位：无候选（与 leaseCandidates 扫描域语义一致）；
    //   其他错误（EACCES 等）＝无法证明缺席，不得冒充「无租约」，返回 error 交调用方 fail-closed。
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { ok: true, list: [] };
    return { ok: false, list: [], error: 'lease-candidates-unreadable:' + String((e && e.code) || e) };
  }
  const suffix = '.lease.md';
  const nameFolded = foldCaseRel(name);
  const out = [];
  for (const e of entries) {
    const eFolded = foldCaseRel(e);
    if (eFolded === nameFolded + suffix) { out.push((dirRel ? dirRel + '/' : '') + e); continue; }
    if (eFolded.startsWith(nameFolded + '.') && eFolded.endsWith(suffix)) {
      const roleSeg = e.slice(name.length + 1, e.length - suffix.length);
      if (roleSeg && /^[A-Za-z0-9._-]+$/.test(roleSeg)) out.push((dirRel ? dirRel + '/' : '') + e);
    }
  }
  out.sort();
  return { ok: true, list: out };
}
function enforceActiveLeaseHolder(g, meta, args) {
  // 候选目录不可读或目标 rel 非 canonical ≠ 无候选——fail-closed 拒绝写入，
  //   与申请侧 leaseCandidates throw→CORRUPT_LEASE 口径一致（resolved.error 携带具体成因）。
  const resolved = resolveBodyLeaseCandidates(g.rel);
  if (!resolved.ok) return '[lease-holder-binding] 租约候选解析失败（' + resolved.error + '），fail-closed 拒绝写入（不冒充无租约）';
  const candidates = resolved.list;
  if (candidates.length === 0) return null;
  const signals = [meta.lease_sid, meta.session_id, args && args.leaseSid, args && args.sessionEntropy].filter((v) => typeof v === 'string' && v);
  for (const candRel of candidates) {
    const state = readActiveLeaseHolder('.kilo/plans/' + candRel, g.rel);
    if (state && state.corrupt) return '[lease-holder-binding] 租约文件损坏/不可读或 target 映射失配，fail-closed 拒绝写入（不冒充无租约）';
    if (!state || !state.holder) continue;
    if (signals.length === 0) return '[lease-holder-binding] 目标存在已占用 LEASE，未提供持有人信号（arguments leaseSid/sessionEntropy 或 _meta.lease_sid/session_id），fail-closed 拒绝';
    if (!signals.includes(state.holder)) return '[lease-holder-binding] 目标 LEASE 已被占用，持有人与调用方 sid 不一致，拒绝写入';
  }
  return null;
}
function hasMatchingActiveLease(g, meta, args) {
  const signals = [meta.lease_sid, meta.session_id, args && args.leaseSid, args && args.sessionEntropy].filter((v) => typeof v === 'string' && v);
  if (signals.length === 0) return false;
  const resolved = resolveBodyLeaseCandidates(g.rel);
  if (!resolved.ok) return false;
  for (const candRel of resolved.list) {
    const state = readActiveLeaseHolder('.kilo/plans/' + candRel, g.rel);
    if (!state || state.corrupt || !state.holder) continue;
    if (signals.includes(state.holder)) return true;
  }
  return false;
}
function scopedBindingError(g, params, args, writeMode) {
  const meta = scopedReportMeta(params);
  const rp = enforceReportPathBinding(g, meta);
  if (rp) return rp;
  const lh = enforceActiveLeaseHolder(g, meta, args);
  if (lh) return lh;
  if (writeMode !== 'all' && reportSurfaceHit(g.rel) && !meta.report_path) {
    if (!hasMatchingActiveLease(g, meta, args)) {
      return '[zcode-sub-report-binding] sub 模式写入复审报告面须提供匹配 _meta.report_path 或已取得并匹配本会话 sid 的活跃 LEASE';
    }
  }
  return null;
}

// ============ 统一路径布局（用户级 + 项目级两层）============
//   布局分两层，与宿主 .kilo 同族：
//     · 用户级：~/.config/kilo/   —— 密钥 / Token / 审计流水（全局唯一，与工作区解耦）
//     · 项目级：<工作区>/.kilo/   —— 策略与模式文件（随项目走，与宿主既有 .kilo 同族）
//   回退路径只读：主路径缺失时自动采用，无需手工迁移。
const KILO_USER_DIR = path.join(os.homedir(), '.config', 'kilo');

// 策略/模式目录：工作区 .kilo/（主）；.zcode/（回退）。
const MODE_DIR = fs.existsSync(path.resolve(WORKSPACE, '.kilo'))
  ? path.resolve(WORKSPACE, '.kilo')
  : path.resolve(WORKSPACE, '.zcode');

// 策略签名密钥：~/.config/kilo/policy-key（用户级，工作区之外），唯一职责是 governor-policy.json 的 HMAC 签名与验签。
//   解析序：policy-key 在场即主路径；否则从既有回退位（mode-key → .zcode/cli/mode-key）复制迁移；皆不存在时新生成。
//   主路径优先存在即胜出，防回退位陈旧密钥反向覆盖生效链。
//   迁移与生成共用同一落点 policy-key。
function resolvePolicyKeyFile() {
  const primary = path.join(KILO_USER_DIR, 'policy-key');
  const legacy = path.join(KILO_USER_DIR, 'mode-key');
  const legacyCli = path.join(os.homedir(), '.zcode', 'cli', 'mode-key');
  // 主路径存在即直接胜出：防回退位陈旧密钥覆盖生效链。
  if (fs.existsSync(primary)) return primary;
  for (const src of [legacy, legacyCli]) {
    if (fs.existsSync(src)) {
      try {
        if (!fs.existsSync(KILO_USER_DIR)) fs.mkdirSync(KILO_USER_DIR, { recursive: true });
        fs.copyFileSync(src, primary);
        fs.chmodSync(primary, 0o600); // 迁移与生成路径权限声明一致（Windows 上仅声明性）
        return primary;
      } catch { return src; }
    }
  }
  try {
    if (!fs.existsSync(KILO_USER_DIR)) fs.mkdirSync(KILO_USER_DIR, { recursive: true });
    fs.writeFileSync(primary, crypto.randomBytes(16).toString('hex') + '\n', { mode: 0o600 });
  } catch { /* 生成失败则 loadPolicy 按"密钥缺失"回退出厂基线 */ }
  return primary;
}
const POLICY_KEY_FILE = resolvePolicyKeyFile();

// =========================================================================
//          【 《命令边界总表》核心规则定义（已并入旧命令守卫键表全集） 】
// =========================================================================

// ledger_scan 规则、参数归一化、状态指纹与回执格式单一事实源＝mcp/ledger-scan-core.cjs；本文件只做 MCP 工具转发。
// 允许清单 (ALLOW)：全角色只读探测与测试放行（含增量键 whoami* / diff*）
const ALLOW_KEYS = [
  // Git 只读
  'git status*', 'git log*', 'git diff*', 'git show*', 'git rev-parse*', 'git grep*',
  'git ls-files*', 'git ls-tree*', 'git rev-list*', 'git shortlog*', 'git blame*',
  'git cat-file*', 'git for-each-ref*', 'git describe*', 'git merge-base*',
  'git tag', 'git tag -l*', 'git tag --list*',
  // git branch 全部登记为精确键：matchKey 对 * 后缀键做前缀匹配，而
  //   `git branch -v <名称>` 是创建分支的真实写形态（审查快照实测），前缀键必然直通。
  //   组合形态（--list -v 等）未登记即落灰区拒绝，属有意的 fail-closed 取舍。
  'git branch', 'git branch -a', 'git branch -r', 'git branch -v', 'git branch -vv',
  'git branch -a -v', 'git branch --all', 'git branch --list', 'git branch --show-current',
  // POSIX / 系统只读
  'ls*', 'cat*', 'grep*', 'head*', 'tail*', 'wc*', 'pwd*', 'date*', 'where.exe*', 'rg*',
  'whoami*', 'diff*',
  // PowerShell 7 Cmdlet 只读（与 pwsh-gnu-bridge skill 的 GNU→Cmdlet 对译面对齐；全部为纯查询语义，无写盘副作用）
  'get-childitem*', 'get-content*', 'get-date*', 'select-string*', 'test-path*', 'measure-object*', 'out-string*',
  'get-process*', 'get-service*', 'get-command*', 'get-member*', 'get-help*', 'get-item*', 'get-location*',
  'get-variable*', 'get-host*', 'get-history*', 'get-random*', 'get-psdrive*', 'get-itemproperty*',
  'get-acl*', 'get-authenticodesignature*', 'get-filehash*', 'get-computerinfo*', 'get-culture*', 'get-uiculture*',
    // 自动化测试套件（登记即等价于"可执行该文件"的入口，新增键前须自问：它是否等于任意代码执行？）
    //   'node --test*' / 'node --run*' 曾在此登记，二者把任意 .mjs/.js 当作测试文件执行，
    //   属任意 JS 执行入口，与「收紧模式下 exec 通道已封死」的信任环声明冲突，已移除。
    //   保留项的边界：仅登记"固定语义的测试运行器入口"（npm test / pytest / go test …），
    //   其执行对象由宿主工程自身决定；不登记任何"把指定文件当脚本执行"的入口。
  'pytest*', 'python -m pytest*', 'py -m pytest*', 'npm test*', 'pnpm test*',
  'cargo test*', 'go test*', 'mvn test*', 'vitest*', 'jest*', 'python -m unittest*'
];

// 拒绝清单 (DENY)：全角色全模式绝不执行（高危破坏/写通道/状态变更；含 Git Bash 现实补盲 25 键）
const DENY_KEYS = [
  'set-content*', 'add-content*', 'out-file*', 'new-item*', 'remove-item*',
  'clear-content*', 'move-item*', 'copy-item*', 'rename-item*',
  'cp*', 'xcopy*', 'robocopy*', 'rm*', 'del*', 'rd*', 'rmdir*',
  'git difftool*', 'git add*', 'git commit*', 'git push*', 'git reset*', 'git checkout*', 'git stash*',
  'npm install*', 'pip install*',
  // —— Git Bash 现实补盲（bash 原生写通道，段首前缀匹配，与旧守卫键序一致）——
  'mv *', 'mv', 'touch*', 'tee*', 'dd*', 'ln *', 'chmod*', 'chown*', 'truncate*', 'sed -i*',
  'node -e*', 'node --eval*', 'node -p*', 'node --print*', 'python -c*', 'python3 -c*', 'py -c*',
  'perl -e*', 'ruby -e*', 'php -r*',
  'npm ci*', 'git clean*', 'git restore*', 'git apply*', 'git switch*'
];

// 禁入清单 (FORBIDDEN)：隐式写操作或任意执行，全角色全模式一律 deny（main 实例不再弹窗代收）
const FORBIDDEN_KEYS = [
  'find*', 'awk*', 'sed*', 'sort*', 'uniq*', 'xargs*',
  'select-object*', 'where-object*', 'sort-object*', 'format-table*', 'format-list*'
];

const PWSH_CMDLET_PREFIXES = [
  // 必须与 ALLOW_KEYS 的 PowerShell Cmdlet 子集逐一对齐：
  // 白名单放行的每个 cmdlet 都在此登记路由前缀，否则错路由到 Git Bash → exit 127。
  'get-childitem', 'get-content', 'get-date', 'select-string', 'test-path', 'measure-object', 'out-string',
  'get-process', 'get-service', 'get-command', 'get-member', 'get-help', 'get-item', 'get-location',
  'get-variable', 'get-host', 'get-history', 'get-random', 'get-psdrive', 'get-itemproperty',
  'get-acl', 'get-authenticodesignature', 'get-filehash', 'get-computerinfo', 'get-culture', 'get-uiculture'
];

// =========================================================================
//   【 外部策略文件（HMAC 验真 + mtime 热重载）与可选审计流（opt-in） 】
// =========================================================================

// 策略文件 = 黑白名单的唯一事实源，用户级全局唯一（~/.config/kilo/）。
//   为什么不放工作区：WebUI 是全局单实例（127.0.0.1 一台机器一个），其策略写面天然全局；
//   MCP 是每会话一实例，裁决读面锚在各自 WORKSPACE。全局写面 × 局部读面必然错位——
//   在工作区 B 的会话里经 WebUI 加的规则会落到源码仓库 A，B 永远读不到。
//   黑白名单语义本就是「这台机器上哪些命令危险」，全局一份才自洽；密钥 policy-key 亦在用户区，验签链不变。
//   迁移：工作区旧策略在场且用户区无策略时，启动搬迁一次（保留签名，原样复制）。
const POLICY_FILE = path.join(KILO_USER_DIR, 'governor-policy.json');
(() => {
  if (fs.existsSync(POLICY_FILE)) return;
  const legacy = path.resolve(WORKSPACE, '.kilo', 'governor-policy.json');
  const legacyZcode = path.resolve(WORKSPACE, '.zcode', 'governor-policy.json');
  for (const old of [legacy, legacyZcode]) {
    if (fs.existsSync(old)) {
      try {
        fs.copyFileSync(old, POLICY_FILE);
        process.stderr.write(`[plan-governor] POLICY-MIGRATED ${old} -> ${POLICY_FILE}\n`);
      } catch { /* 迁移失败按无策略处理（回退出厂基线） */ }
      return;
    }
  }
})();

// 审计流水：用户级，全局唯一（~/.config/kilo/）。
//   为什么不放工作区：server 的 WORKSPACE 锚在自身启动 cwd，若日志跟着工作区走，
//   宿主从别的项目根拉起本 server 时流水会散落到那个项目下，WebUI 将读不到（静默空态）。
//   放用户级后任何工作区起的实例都汇到同一处；每条记录带 workspace 字段标明来源。
const AUDIT_LOG_DIR = KILO_USER_DIR;
const AUDIT_LOG_FILE = path.join(AUDIT_LOG_DIR, 'governor-audit.jsonl');

// 规范串带独立域前缀（governor-policy），与其他 HMAC 用途密码学隔离。
function canonicalPolicy(p) {
  return JSON.stringify([
    'governor-policy', 1,
    [...(Array.isArray(p.customAllow) ? p.customAllow : [])].sort(),
    [...(Array.isArray(p.customDeny) ? p.customDeny : [])].sort(),
  ]);
}

function signPolicy(p, keyHex) {
  return crypto.createHmac('sha256', keyHex).update(canonicalPolicy(p)).digest('hex');
}

// 缓存：以单次 readFileSync 读到的字节 sha256 摘要为键——同一份字节（无论 mtimeMs 是否
//   碰撞/回拨/同尺寸改写）判 revision/验签/规则并复用缓存；缺失 / 损坏 / 验签失败一律回退
//   出厂基线并向 stderr 告警。mtimeMs-only 键在 mtime 碰撞下会以旧字节冒充当前策略（缓存击穿）。
let policyCache = { sha256: null, allow: [], deny: [] };

function loadPolicy() {
  let raw;
  try { raw = fs.readFileSync(POLICY_FILE); }
  catch { if (policyCache.sha256 !== null) policyCache = { sha256: null, allow: [], deny: [] }; return policyCache; }
  const digest = crypto.createHash('sha256').update(raw).digest('hex');
  if (policyCache.sha256 === digest) return policyCache;

  const fail = (why) => {
    process.stderr.write(`[plan-governor] POLICY-FAIL ${why}；已回退出厂基线\n`);
    policyCache = { sha256: digest, allow: [], deny: [] };
    return policyCache;
  };

  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); }
  catch { return fail('策略文件 JSON 损坏'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('策略文件顶层非对象');

  let key;
  try { key = fs.readFileSync(POLICY_KEY_FILE, 'utf8').trim(); }
  catch { return fail('密钥缺失，无法验签策略'); }

  const sig = typeof parsed.sig === 'string' ? parsed.sig.toLowerCase() : '';
  const expect = signPolicy(parsed, key);
  if (!/^[0-9a-f]{64}$/i.test(sig) || !crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expect, 'hex'))) {
    return fail('策略签名校验失败（疑似篡改）');
  }

  policyCache = {
    sha256: digest,
    allow: Array.isArray(parsed.customAllow) ? parsed.customAllow : [],
    deny: Array.isArray(parsed.customDeny) ? parsed.customDeny : [],
  };
  return policyCache;
}

// 生效键表：出厂基线 ∪ 策略自定义。customDeny 只会更严；customAllow 仅在全部结构硬闸与黑名单之后被消费。
function effectiveDenyKeys() { const p = loadPolicy(); return p.deny.length ? DENY_KEYS.concat(p.deny) : DENY_KEYS; }
function effectiveAllowKeys() { const p = loadPolicy(); return p.allow.length ? ALLOW_KEYS.concat(p.allow) : ALLOW_KEYS; }

// 裁决分类：auditCommand 只返回 { ok, reason }，此处按回执前缀派生稳定枚举供 UI 展示与统计。
function deriveGateType(reason) {
  const r = String(reason || '');
  if (r.startsWith('[黑名单拒绝]')) return 'blacklist';
  if (r.startsWith('[禁入清单拒绝]')) return 'forbidden';
  if (r.startsWith('[子代理越权阻断]')) return 'rbac';
  if (r.startsWith('[模式闸拦截')) return 'mode';
  if (r.startsWith('当前权限模式下未登记命令一律拒绝')) return 'mode';
  if (r.startsWith('[跨区闸拦截]')) return 'path_domain';
  if (r.startsWith('[时钟闸拦截]')) return 'clock_write';
  if (r.startsWith('[结构闸拦截]')) return 'structure';
  return 'unknown';
}

// 可选真实审计流：默认关闭（守住零写入不变式）；MCP_AUDIT_LOG=1 时每次裁决/执行追加一行 JSON。
// 大小上限与轮转（单代归档）：审计文件只增不减会无限膨胀——每 AUDIT_ROTATE_CHECK_EVERY 次追加
//   statSync 一次尺寸（摊销 stat 开销，不做每调用 stat），超过 AUDIT_ROTATE_MAX_BYTES（64MB 常量）
//   即 renameSync 归档为 <file>.1，单代轮转。rename 对已存在的目标为原子替换（POSIX rename(2)；
//   Windows libuv 走 ReplaceFile），故无需先删旧归档——「先删后 rename」在任何 rename 失败路径上
//   都会把旧代与新代一起丢掉，审计史永久丢失；单次 rename 失败时旧归档原样保留、原文件继续追加。
//   检查/轮转失败一律静默，维持「审计失败绝不中断主通道」契约。
const AUDIT_ROTATE_MAX_BYTES = 64 * 1024 * 1024; // 64MB 轮转阈值（常量，不可经 env 配置）
const AUDIT_ROTATE_CHECK_EVERY = 64; // 每 64 次追加检查一次文件大小
let auditAppendCounter = 0;
function appendAuditRecord(record) {
  if (process.env.MCP_AUDIT_LOG !== '1') return;
  try {
    if (!fs.existsSync(AUDIT_LOG_DIR)) fs.mkdirSync(AUDIT_LOG_DIR, { recursive: true });
    auditAppendCounter++;
    if (auditAppendCounter % AUDIT_ROTATE_CHECK_EVERY === 1) {
      try {
        if (fs.statSync(AUDIT_LOG_FILE).size > AUDIT_ROTATE_MAX_BYTES) {
          try { fs.renameSync(AUDIT_LOG_FILE, AUDIT_LOG_FILE + '.1'); } catch { /* 轮转失败静默：旧归档保留、原文件继续追加 */ }
        }
      } catch { /* stat 失败（文件尚不存在等）：本轮不检查 */ }
    }
    fs.appendFileSync(AUDIT_LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch { /* 审计写入失败绝不中断主命令通道 */ }
}

// =========================================================================
//                   【 引号感知掩码（对齐旧命令守卫） 】
// =========================================================================

// 单引号内：`; | & < >` 掩成空格（死分隔符），`` ` `` 与 `$` 掩成占位符 `_`；双引号内只掩 ; | & < >，保留 $ 与反引号
// （bash 双引号内 $(...) 与反引号是活命令替换，掩掉会把 deny 的命令变为放行）。
// 为什么单引号内的 $ / 反引号用 `_` 而不用空格：空格是 token 分隔符，会把一个实参凭空切两段——
//   实测 `git grep -F '-s$/.test(a)'` 被切成 `-s` + `/.test`，`/.test` 被闸 3.8 判成区外绝对路径（误伤）。
//   单引号内 bash 不做任何展开，故只需让这两个字符对闸 0.5（判 base 含 `$`/反引号）隐身，
//   不必制造边界；`_` 非 PD_SPLIT 成员、亦不被任何键表匹配，属中性占位符（与 maskQuotedRegions 同风格）。
// 转义：引号外与双引号内 \X 逐字复制不参与开闭/掩码；单引号内 bash 不处理转义。
// 引号不闭合返回 null，调用方回退原始小写（保守基线，不更松不更严）。
function quoteMask(low) {
  let out = '', quote = null;
  for (let i = 0; i < low.length; i++) {
    const c = low[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      out += ';|&<>'.includes(c) ? ' ' : ('`$'.includes(c) ? '_' : c);
    } else if (quote === '"') {
      if (c === '\\' && i + 1 < low.length) { out += c + low[i + 1]; i++; continue; }
      if (c === '"') quote = null;
      out += ';|&<>'.includes(c) ? ' ' : c;
    } else {
      if (c === '\\' && i + 1 < low.length) { out += c + low[i + 1]; i++; continue; }
      if (c === '"' || c === "'") quote = c;
      out += c;
    }
  }
  return quote === null ? out : null;
}

// 去引号基底：把 quoteMask 输出里的引号字符删掉、把 \X 解析为 X，逼近 bash 执行视图
// （bash 执行前会做 quote removal 与转义解析）。
// 为什么必须在 quoteMask 之后做：quoteMask 已把引号内的 ;|&<> 掩成空格，再删引号不会
//   让它们复活；若顺序颠倒（先去引号再掩码），git log --format="%h; %s" 的引号内 ; 会
//   变成活分隔符，被误判为复合命令，破坏既有 struct-quotemask-allow 用例。
// 为什么不会制造新放行：quoteMask 只会把危险字符替换为空格或逐字复制，dequote 只做
//   删除与解析、不新增任何字符 ⇒ 去引号后不可能凭空出现 ; & | > <。
// 偏严说明：bash 在单引号内不处理 \，此处统一解析为 X，属 fail-closed 方向的偏差。
function dequote(masked) {
  let out = '';
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '\\' && i + 1 < masked.length) { out += masked[i + 1]; i++; continue; }
    if (c === "'" || c === '"') continue; // 引号仅是语法标记，bash 执行视图不保留
    out += c;
  }
  return out;
}

const COMPOUND_RE = /[;&]|\|\||\n/;
const NONFLAT_RE = /[<>]|\$\(|`/;

// —— 结构硬闸正则集中定义（模块级常量）——
// 为什么提到模块级：原先这些正则是 auditCommand 内的 const，每次调用都要重建一次正则对象；
//   集中到模块级与 COMPOUND_RE / NONFLAT_RE 同风格，也让"键表 + 闸面"能在同一处对账。
const WRAPPER_RE = /^\s*(?:command|env|nohup|eval|exec|builtin|time)\s+\S/;
// 为什么允许路径前缀：壳可以带绝对路径/相对路径调用（/bin/bash、/usr/bin/sh、./bash、
//   C:/…/bash.exe），只认裸 `bash` 会让整族绕过——实测 `/bin/bash -c "rm -rf x"` 曾 ALLOW。
//   路径段字符类须含 `:` 与空格：Windows 盘符/含空格目录（`C:/…`、`C:/Program Files/…`）
//   的段首带 `:` 与空格，缺任一字符则路径段吞不下 ⇒ 整族漏网（起草期实测两轮 MISS，已补）。
//   路径段限定为 [\w.:\\\/\s-]* 后紧跟 / 或 \，避免把 `git show`、`git status` 这类含 sh
//   但不以 sh 收尾的合法命令误判为壳（负向基准见用例 shellpath-status-s/show-stat/ls-o）。
// —— 壳的非 -c 任意执行 ——
// 为什么必须有第二条：仅认"壳 + -c 系参数"会漏掉 `sh script.sh`、`bash script.sh`、
//   `/bin/bash script.sh`、`sh < script.sh` 这类把任意脚本交给壳执行的形态——与 `-c` 同性质。
//   脚本本体可含任意命令，黑名单前缀匹配对它整体失效。
// 形态：壳名（可带路径前缀）+ 至少一个参数（脚本路径 / `<` 重定向 / 任意其它参数）。
//   只要"壳 + 参数"即拒——壳本身在只读探测里没有合法用途。
const SHELL_ANY_RE = /^\s*(?:[\w.:\\/\\s-]*[/\\])?(?:ba|z|k|da)?sh(?:\.exe)?\s+\S/;
const EXEC_DERIVE_RE = /(?:^|\s)(?:--op(?:e(?:n(?:-(?:f(?:i(?:l(?:e(?:s(?:-(?:i(?:n(?:-(?:p(?:a(?:g(?:e(?:r)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?|--ext-diff|--paginate|--config-env|--pre(?:-command|-glob)?|--textc(?:onv)?|--filters)(?:=|\s|$)/i;
// 为什么 -c 后从 \s+ 放宽为 \s*：git 支持紧贴式 `-c<key>=<value>`，强求空白会让
//   `git -ccore.pager=sh log` 整族绕过。放宽不会误伤良性键——执行面键列表外的键
//   （如 core.quotepath）本就不在匹配集合内，见用例 exec-derive-tight-c-benign-allow。
const GIT_EXEC_CONFIG_RE = /^\s*git\s+-c\s*(?:core\.pager|core\.editor|core\.sshcommand|core\.hookspath|core\.fsmonitor|diff\.external|interactive\.difffilter)\s*=/i;

// —— git -c 异形键名 ——
// 为什么改用"键名前缀族"而非精确键名：实测 `git -ccore.pagerX=sh log`、`git -c core.pager2=sh log`
//   均 ALLOW。逐个登记异形键名不收敛（后缀可任意变形），故按执行面键名的**前缀**收紧——
//   凡以 core.pager / core.editor / core.sshcommand / core.hookspath / core.fsmonitor /
//   diff.external / interactive.difffilter 打头的键一律拦（含任意后缀）。
// 为什么不误伤良性键：core.quotepath 等良性键不以任何执行面键名为前缀，
//   见负向基准 gitkey-quotepath-allow-kept。
const GIT_EXEC_KEY_PREFIX_RE = /^\s*git\s+-c\s*(?:core\.pager|core\.editor|core\.sshcommand|core\.hookspath|core\.fsmonitor|diff\.external|interactive\.difffilter)/i;

// —— git 别名执行面 ——
// 为什么必须拦：`git config alias.x '!cmd'` 可写入别名，之后 `git x` 即为**任意命令通道**
//   （段首是 `git x`，不命中任何拒绝键；真命令藏在别名定义里）。别名定义属配置写操作，
//   按黑名单同级别处理。
// 为什么放行明确只读标志：`git config --list` / `--get` 是常用只读探测手段，
//   全拦会引入不必要的假拒绝。读标志必须**紧跟** `git config`，
//   故 `git config --global --list` 仍会被拦（登记为已知假拒绝）。
const GIT_CONFIG_RE = /^\s*git\s+config(?:\s|$)/;
const GIT_CONFIG_READ_RE = /^\s*git\s+config\s+(?:-l|--list|--get|--get-all|--get-regexp)(?:\s|$)/;

// —— 环境变量注入面 ——
// 为什么必须拦前置赋值：`GIT_PAGER=sh git log`、`PAGER=sh git log`、
//   `GIT_EXTERNAL_DIFF=sh git diff`、`BASH_ENV=x sh -c true` 这类形态可静默派生外部进程。
//   参数面闸（3.6）只查 `-c` 与 `--*`，对"命令前的前置 VAR=VAL 赋值"完全无效，
//   而这些变量恰能派生外部进程。段首形如 `IDENT=值` 且后跟命令 ⇒ 一律硬拒。
// 判 base（去引号视图）：`GIT_PAGER='sh' git log` 之类引号变形同样须拦。
// 偏严取舍：`FOO=bar ls -o` 这类良性前置赋值也会被拒，属 fail-closed 方向的可接受代价。
const ENV_ASSIGN_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*=/;

// —— 花括号 / 浪号 / glob 展开族 ——
// 为什么必须拦：已实跑证实 shell 会真实展开这三族——`echo {echo,BRACEWORKS}` 输出
//   `echo BRACEWORKS`（**命令位**可被花括号构造）、`echo ~` 展开为 home 绝对路径、
//   `echo zebra*` 展开为真实文件名。闸 0.5 只拒 `$` 与反引号，对这三族无效。
// 偏严取舍：`grep -c 'a{2}'` 这类把花括号当字面量的合法正则也会被拒。
//   取舍理由：花括号在只读探测命令中极少作字面量，而命令位可构造属高危，按 fail-closed 拒。
const BRACE_EXPAND_RE = /\{[^{}]*,[^{}]*\}|\{[^{}]*\.\.[^{}]*\}/; // 逗号序列 {a,b} 或范围 {1..5}
const TILDE_EXPAND_RE = /(?:^|\s)~/;
//   关键：判"引号外视图"（maskQuotedRegions）。`find . -name "*.md"` 的 `*` 在引号内，
//   shell 不展开 ⇒ 被屏蔽，不命中。若误对 base 判 `*`，会把既有用例
//   subagent-forbidden-deny 的回执从"禁入清单拒绝"改成"展开构造"（实测复现的回归破坏）。
const GLOB_WILDCARD_RE = /[*?]/; // 引号外残留的字面量 * 或 ? = shell 会展开 ⇒ 拒

function matchKey(segLower, key) {
  const kLower = key.toLowerCase();
  if (kLower.endsWith('*')) return segLower.startsWith(kLower.slice(0, -1));
  return segLower === kLower;
}

// —— 测试运行器参数规则表（1382：exec/verify 两入口共用单源）——
//   exec 入口此前仅前缀通配零参数审查：`go test -exec=…`、`pytest -p …` 经 runner 前缀直通放行。
//   段视图为小写；deny 旗标全部小写字面（真实工具旗标大小写敏感，大写变体非合法旗标形态）。
const VERIFY_TEST_KEYS = ['npm test', 'pnpm test', 'pytest', 'python -m pytest', 'py -m pytest', 'cargo test', 'go test', 'mvn test', 'vitest', 'jest', 'python -m unittest'];
// 被验仓库配置须可信；插件/配置加载/只编译旗标禁止以宿主权限加载任意代码或不实跑测试。
//   匹配一律带 i 旗标：两条消费路的参数视图大小写不同（audit 段视图为小写、verify 入口为原始
//   串），真实旗标大小写敏感（-Zscript、--passWithNoTests 混合大小写）——不带 i 会让混合大小写
//   形态在任一视图逃出 deny 表（fail-closed 方向，不放宽既有放行面）。
const VERIFY_TEST_FLAG_DENY = [
  { keys: ['pytest', 'python -m pytest', 'py -m pytest'], re: /(?:^|\s)(?:-p\S*|--plugin(?:=|\b)|-c\S*|--confcutdir\b|--rootdir(?:=|\b)|-o\S*|--override-ini(?:=|\b))/i },
  { keys: ['jest'], re: /(?:^|\s)(?:--config\S*|--setupFiles(?:AfterEnv)?\b|--passwithnotests\b)/i },
  { keys: ['vitest'], re: /(?:^|\s)(?:--config\S*|--setupFiles\b|--passwithnotests\b)/i },
  { keys: ['go test'], re: /(?:^|\s)-{1,2}(?:toolexec|exec)(?:=|\b)|(?:^|\s)-{1,2}(?:c|o|output)(?:=|\s|$)/i },
  { keys: ['cargo test'], re: /(?:^|\s)(?:--config(?:=|\b)|-Z\S*)/i },
];
const testRunnerOf = (command) => VERIFY_TEST_KEYS.find((k) => command === k || command.startsWith(k + ' '));
const testRunnerArgsAllowed = (command) => {
  const runner = testRunnerOf(command);
  const rest = runner ? command.slice(runner.length) : '';
  for (const rule of VERIFY_TEST_FLAG_DENY) if (rule.keys.includes(runner) && rule.re.test(rest)) return false;
  //   --if-present 族：测试脚本缺失时静默 exit 0——「未跑测试」不得记 PASS，跳过缺失选项一律拒
  //   （含 --no- 与 =值粘连形态；既有 -- 分隔符转义分支逐字保留，仅新增裸旗标分支）。
  if ((runner === 'npm test' || runner === 'pnpm test') && /(?:^|\s)(?:--\s*(?:-r\b|--require\b)|-+\s*-{0,2}(?:no-)?if-?present\b)/i.test(rest)) return false;
  return true;
};
const testRunnerFlagDenyReason = (segment) => {
  if (!testRunnerOf(segment) || testRunnerArgsAllowed(segment)) return null;
  return '测试命令不得携带插件/配置加载/只编译旗标（与 verify 入口共用单源规则表；被验仓库配置须可信）';
};
const stagesRunnerFlagDeny = (stages) => {
  for (const s of stages) {
    const r = testRunnerFlagDenyReason(s);
    if (r) return r;
  }
  return null;
};

// 隐式 diff 派生防御：.gitattributes 可声明 diff=xxx / textconv 驱动，使白名单内普通的
//   git diff/log/show 在执行时隐式调起外部程序——EXEC_DERIVE_RE 只拦显式旗标，拦不住
//   这类仓库侧配置派生。故对放行的 git diff/log/show 在 exec 前自动追加
//   --no-ext-diff --no-textconv（已显式携带的旗标不重复追加）；对 git grep 追加
//   --no-textconv --no-open-files-in-pager（grep 不识别 --no-ext-diff，勿误加）。
//   旗标插在子命令词之后、参数区之前，绝不落进带引号参数内部；仅按顶层的 "|" 切段，
//   仅改写 git diff/log/show/grep 段。不加新黑名单键、不改白名单匹配面、不动 EXEC_DERIVE_RE。
function splitTopLevelPipe(input) {
  const out = [];
  let buf = '', quote = null;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < input.length) { buf += c + input[i + 1]; i++; continue; }
      if (c === quote) quote = null;
      buf += c; continue;
    }
    if (c === '"' || c === "'") { quote = c; buf += c; continue; }
    if (c === '\\' && i + 1 < input.length) { buf += c + input[i + 1]; i++; continue; }
    if (c === '|') { out.push(buf); buf = ''; continue; }
    buf += c;
  }
  out.push(buf);
  return out;
}
function hardenGitDiffCommand(cmd) {
  return splitTopLevelPipe(String(cmd || '')).map((seg) => {
    const m = /^(\s*git\s+)(diff|log|show|grep)\b/i.exec(seg);
    if (!m) return seg;
    const sub = (m[2] || '').toLowerCase();
    return seg.replace(/^(\s*git\s+)(diff|log|show|grep)\b/i, (m0) => {
      let h = m0;
      if (sub === 'grep') {
        if (!/(?:^|\s)--no-textconv(?:\s|$)/i.test(seg)) h += ' --no-textconv';
        if (!/(?:^|\s)--no-open-files-in-pager(?:\s|$)/i.test(seg)) h += ' --no-open-files-in-pager';
      } else {
        if (!/(?:^|\s)--no-ext-diff(?:\s|$)/i.test(seg)) h += ' --no-ext-diff';
        if (!/(?:^|\s)--no-textconv(?:\s|$)/i.test(seg)) h += ' --no-textconv';
      }
      return h;
    });
  }).join('|');
}

// 视图一致性判定：与 auditCommand 同一基底管线（quoteMask → dequote → fd 重定向掩码 → 分段），
//   判定按 "|" 逐段进行，与 hardenGitDiffCommand 的分段口径同构；任一段"去引号命中而原始形未命中"即整体拒绝
//   成立即意味着命令名词被引号包裹（'git' diff、git "diff"）：白名单在去引号视图上放行，
//   而 hardenGitDiffCommand 的原始串锚定失配、旗标无处可插 ⇒ 隐式派生防御被整体旁路。
//   返回 true 时调用方必须拒绝，不得尝试回填旗标——把旗标塞进引号内会改变语义。
function hardenViewDiverges(cmd) {
  const segs = splitTopLevelPipe(String(cmd || ''));
  for (const seg of segs) {
    const low = seg.toLowerCase();
    const masked = quoteMask(low);
    const base = dequote(masked === null ? low : masked).replace(/\s*\d?>&\d/g, ' ').trim();
    if (!/^git\s+(diff|log|show|grep)\b/i.test(base)) continue;
    if (!/^(\s*git\s+)(diff|log|show|grep)\b/i.test(seg)) return true;
  }
  return false;
}

// 只在【引号外】查找字符：引号内的 `*`、`?`、`~` 是字面量，shell 不展开，不应触发展开闸。
// 为什么需要它：quoteMask 只掩 `; | & < > ` 与 $`，**不掩** `*` 与 `?`；
//   dequote 又会把引号字符删掉但保留内部内容 ⇒ base 里仍有 `"*.md"` 的 `*`。
//   若直接对 base 判 `*`，会把既有用例 `find . -name "*.md"` 误判为 glob 展开，
//   把回执从"禁入清单拒绝"改成"展开构造"——属回归破坏（实测复现）。
// 转义引号处理（完全对齐 quoteMask 状态机）：
//   - 引号外 `\X`：逐字复制两个字符，跳过后续解析——`\"` 属字面引号，**不**开启引用区；
//   - 双引号内 `\X`：逐字复制两个字符——双引号内 `\"` 属字面引号，**不**闭合引用区；
//   - 单引号内：`\` 属字面量（bash 单引号内无转义），逐字替换为占位符 `_`。
// 返回：把引号内区域整体替换为占位符后的字符串（长度不变，便于后续定位）。
function maskQuotedRegions(s) {
  let out = '', quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") { quote = null; out += c; continue; }
      out += '_'; continue;
    } else if (quote === '"') {
      if (c === '\\' && i + 1 < s.length) { out += '__'; i++; continue; } // 转义字符连同反斜杠整体占位
      if (c === '"') { quote = null; out += c; continue; }
      out += '_'; continue;
    } else {
      if (c === '\\' && i + 1 < s.length) { out += c + s[i + 1]; i++; continue; } // 引号外转义：保留原样（\" 不开启引用）
      if (c === '"' || c === "'") { quote = c; out += c; continue; }
      out += c;
    }
  }
  return out;
}

// pwsh 语法的引号外视图（专供结构硬闸 0.7）：与 maskQuotedRegions（bash 语义）的关键分叉——
//   ① pwsh 中反斜杠不是转义符："abc\" 于末引号处闭合，其后的 ( ) 是活子表达式；
//     bash 视图分支把 \" 消费为转义对、引号态永不回闭 ⇒ 载荷区被整体掩为占位符，
//     引号外判据对 `"abc\" (evil)` 形态隐身——执行视图与裁决视图分叉即绕过。
//   ② pwsh 的转义形态：双引号内转义双引号 = 反引号 `" 或成对 ""；单引号内转义单引号 = 成对 ''。
//   未闭合引号尾部按"掩码内"处理：pwsh 对未闭合串是解析错误、零执行，不构成放行风险。
function maskPwshQuotedRegions(s) {
  let out = '', quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") { if (s[i + 1] === "'") { out += '__'; i++; continue; } quote = null; out += c; continue; }
      out += '_'; continue;
    } else if (quote === '"') {
      if (c === '`') { out += '__'; i++; continue; }
      if (c === '"') { if (s[i + 1] === '"') { out += '__'; i++; continue; } quote = null; out += c; continue; }
      out += '_'; continue;
    } else {
      if (c === '"' || c === "'") { quote = c; out += c; continue; }
      out += c;
    }
  }
  return out;
}

// =========================================================================
//                 【 模式读取（硬编码最严档） 】
// =========================================================================

// 本 server 不依赖会话模式信号，一律按最严档（plan）执法。
//   主通道白名单（只读与测试命令）不受影响；灰区/写命令一律拒绝并引导走宿主原生交互。
//   本函数为策略校验的唯一入口，供各消费点稳定调用。
function readVerifiedMode() {
  return { mode: 'plan', note: null };
}

// =========================================================================
//          【 能力绑定执法引擎 (全角色恒定最严档) 】
// =========================================================================

// 跨区路径闸（3.8）判定用：把两个视图各切成 token，识别路径形态后逐个实解析判定。
// 视图取并集：low 保留反斜杠（抓 C:\…），base 保留去引号/转义后的真实执行视图（抓 r'm'-类混淆与转义路径）。
const PD_EXEMPT = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2', 'nul']);
const PD_SPLIT = /[\s'"`;<>(){}[\],;|&]+/;
const PD_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

// 剥掉选项前缀，取出可能被 `--k=v` 粘连的路径本体。
function pdNormalize(tok) {
  let t = tok;
  const eq = t.indexOf('=');
  if (/^-/.test(t) && eq > 0) t = t.slice(eq + 1);
  t = t.replace(/^-+/, '');
  t = t.replace(/[\\]+$/, '');
  return t;
}

// 紧贴式选项实参：`-fC:\…` / `-CC:/…` / `-o/etc/x` 把区外绝对路径藏在 token 中段。
//   pdNormalize 只剥前导横线，pdIsPathShape 又锚定 token 首字符，二者叠加使整类形态漏判。
//   本函数在剥掉前导横线后于 token 中段再取一次路径候选（优先盘符绝对路径，其次 POSIX 绝对路径）。
function pdEmbedded(tok) {
  if (!tok || PD_SCHEME.test(tok)) return null; // 带 scheme 的 URL 不是路径，先排除（否则 http:// 的 "p:/" 会误命中）
  const t = String(tok).replace(/^-+/, '');
  if (!t) return null;
  const drv = t.match(/[a-z]:[\\/][^\s'"`|;&]*/i);
  if (drv) return drv[0].replace(/[\\]+$/, '');
  // POSIX 形态只在「选项值本身以 / 开头」时取：token 须形如 `-f/etc/x`（1~2 个短旗标字母紧跟 `/`）。
  //   语义依据：POSIX 绝对路径必以 `/` 起头，故真绕过的形态就是"旗标字母 + /"。
  //   这样一并挡掉两类误伤（旧判据"从首个 / 起取候选"都会打死）：
  //     `-s$/.test(a)` → `-s` 后是 `$`，值不是路径（实测撞到的只读 git grep）；
  //     `-Ffoo/bar`    → 值是相对路径，其 `..` 上跳本就由 pdNormalize + pdIsPathShape 那条通路负责。
  //   不放过计划内样本 `-f/etc/x`；`-oC:/…` 一类盘符形态由上方 drv 分支先取。
  if (/^-{1,2}[A-Za-z]\//.test(String(tok))) {
    const posix = t.match(/\/[^\s'"`|;&]*/);
    if (posix) return posix[0].replace(/[\\]+$/, '');
  }
  return null;
}

// 路径形态判据：裸盘符 token、带分隔符的盘符绝对路径、POSIX 绝对路径、UNC、`..` 上跳。
function pdIsPathShape(p) {
  if (!p) return false;
  if (/^[a-z]:$/i.test(p)) return true;
  if (/^[a-z]:[\\/]/i.test(p)) return true;
  // 驱动器相对路径（C:foo / C:Windows）：以盘符的"当前目录"为起点，仍锚定物理盘，同属跨区面
  if (/^[a-z]:[^\\/]/i.test(p)) return true;
  if (p.startsWith('/') || p.startsWith('\\\\')) return true;
  if (p === '..' || /^\.\.[\\/]/.test(p) || /[\\/]\.\.([\\/]|$)/.test(p)) return true;
  return false;
}

// 1364：普通相对操作数（含路径分隔符、非 URL scheme/旗标/盘符形）——pdIsPathShape 不收的
//   相对形态此前永不进复检；纳入后由既有 execCwd 词法解析＋realpath 二次判定收容
//   （词法解析恒落 execCwd 内，新增命中仅来自符号链接/junction 段的物理逸出）。
function pdIsRelativeOperand(tok) {
  if (!tok || tok.startsWith('-')) return false;
  if (/^[a-z]+:\/\//i.test(tok)) return false;
  if (/^[a-z]:/i.test(tok)) return false;
  if (!/[\\/]/.test(tok)) return false;
  return true;
}

function pdIsBareRelativeOperand(tok) {
  if (!tok || tok === '.' || tok === '..' || tok.startsWith('-')) return false;
  if (/^[a-z]+:\/\//i.test(tok)) return false;
  if (/^[a-z]:/i.test(tok)) return false;
  if (/[\\/]/.test(tok)) return false;
  if (/^\d+$/.test(tok)) return false;
  return true;
}

function pdHarvest(view) {
  // 引号区间掩码切词：完整引号 span（含内部空白）作为一个操作数送入同一词法+realpath 判定，
  //   杜绝区内带空格的合法路径被 PD_SPLIT 逐片段误拒；引号外区域仍按 PD_SPLIT 切词，
  //   与旧实现逐项等价（各 PD_SPLIT 字符在引号外逐字命中，token 序列不变）。
  //   token 序号语义保持：段首 token（i=0，命令动词）不参与裸相对操作数采集，与旧实现一致。
  const out = [];
  const consider = (raw, idx) => {
    const n = pdNormalize(raw);
    if (pdIsPathShape(n) || pdIsRelativeOperand(n) || (idx > 0 && !raw.startsWith('-') && pdIsBareRelativeOperand(n))) out.push(n);
    const e = pdEmbedded(raw);
    if (e && (pdIsPathShape(e) || pdIsRelativeOperand(e))) out.push(e);
  };
  for (const stage of String(view || '').split(/[;&|\n]+/)) {
    let idx = 0; let buf = ''; let i = 0;
    const flushBuf = () => {
      for (const raw of buf.split(PD_SPLIT).filter(Boolean)) { consider(raw, idx); idx += 1; }
      buf = '';
    };
    while (i < stage.length) {
      const c = stage[i];
      if (c === '"' || c === "'") {
        flushBuf(); // 引号前的未引号区先按 PD_SPLIT 切词入序
        let j = i + 1; let operand = '';
        while (j < stage.length && stage[j] !== c) { operand += stage[j]; j += 1; }
        if (operand) { consider(operand, idx); } // 完整引号 span 作为一个操作数（含内部空白）
        idx += 1;
        i = j + 1; // 闭合引号跳过；未闭合尾部自然到串尾（fail-closed：残串仍作完整操作数受检）
      } else { buf += c; i += 1; }
    }
    flushBuf();
  }
  return out;
}

function pathDomainHits(lowView, baseView, execCwd) {
  const cand = new Set([...pdHarvest(lowView), ...pdHarvest(baseView)]);
  const hits = [];
  for (const p of cand) {
    if (!p || PD_EXEMPT.has(p)) continue;
    if (PD_SCHEME.test(p)) continue;
    // 裸盘符（`ls C:`）在 Windows 上是"该盘当前目录"的相对语义，resolve 可能恰好落回工作区，
    //   故不解析、直接判为区外引用。
    if (/^[a-z]:$/i.test(p)) { hits.push(p); continue; }
    // 驱动器相对路径（`C:Windows`）同理：以该盘"当前目录"为起点解析，WORKSPACE 恰在同盘时会落回区内，
    //   与裸盘符同源，须不解析、直接判区外引用。
    if (/^[a-z]:[^\\/]/i.test(p)) { hits.push(p); continue; }
    // 相对操作数按实际执行目录（execCwd，safeWorkdir 已 realpath 归一）解析，
    // 收容边界仍为 WORKSPACE——受检对象＝子进程消费对象；execCwd 缺省时行为与旧一致。
    const absLex = path.resolve(execCwd || WORKSPACE, p);
    const rel = path.relative(WORKSPACE, absLex);
    if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) { hits.push(p); continue; }
    // 词法区内≠物理区内：对实际存在的候选（lstat 成功）补 realpathSync 二次判定，
    //   解析结果越出 WORKSPACE 即入 hits（防符号链接/junction 操作数经链接逃逸区界）。
    //   悬空符号链接以 readlinkSync 解析目标并检验是否越出工作区；不存在操作数不误拒。
    let candSt;
    try { candSt = fs.lstatSync(absLex); } catch { candSt = null; }
    if (candSt !== null) {
      let wsReal;
      try { wsReal = fs.realpathSync(WORKSPACE); } catch { wsReal = WORKSPACE; }
      try {
        const real = fs.realpathSync(absLex);
        const relReal = path.relative(wsReal, real);
        if (relReal !== '' && (relReal.startsWith('..') || path.isAbsolute(relReal))) hits.push(p);
      } catch {
        if (candSt.isSymbolicLink()) {
          try {
            const linkTarget = path.resolve(path.dirname(absLex), fs.readlinkSync(absLex));
            const relLink = path.relative(wsReal, linkTarget);
            if (relLink !== '' && (relLink.startsWith('..') || path.isAbsolute(relLink))) hits.push(p);
          } catch { hits.push(p); }
        }
      }
    }
  }
  return [...new Set(hits)];
}

function auditCommand(rawCmd, execCwd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd) return { ok: false, reason: '[结构闸拦截] 空命令：无可执行内容。' };
  const low = cmd.toLowerCase();

  // 判定基底：引号掩码 → 去引号，逼近 bash 实际执行视图。
  // 为什么必须去引号：quoteMask 保留引号字符本身，会让 r'm' -rf / 这类"引号插入命令名"
//   的段首变成 r'm'，使 DENY_KEYS 的 startsWith 前缀匹配失配，引号插入的黑名单命令
//   因此逃出段首前缀匹配面。去引号后段首还原为 rm，前缀匹配恢复。
  // 引号不闭合（quoteMask 返回 null）：对原始 low 同样做去引号（dequote 无引号状态依赖，
  //   纯删除/解析），避免"引号不闭合 + 反斜杠"组合退回未解析形态而漏判。
  // fd 复制重定向（2>&1、>&2 等）在拆段前掩码：其中的 & 不是命令分隔符。
  const masked = quoteMask(low);
  const base = dequote(masked === null ? low : masked).replace(/\s*\d?>&\d/g, ' ').trim();
  const stages = base.split(/[;&|\n]+/).map((s) => s.trim()).filter(Boolean);
  if (stages.length === 0) return { ok: false, reason: '[结构闸拦截] 空命令：无可执行内容。' };

  // 结构硬闸 0.5（展开构造闸）：判定基底中出现 `$` 或反引号一律硬拒，全角色全模式不豁免。
  // 为什么用"拒绝"而非"建模"：bash 的展开语义（ANSI-C 引号 $'…'、$IFS 词分割、$(…) 命令替换、
  //   参数展开 ${VAR}）都能改写命令的 token 边界，使判定视图与执行视图分叉。逐一建模这些
  //   语义不收敛——每补一族就会暴露出新一族。拒绝不需要理解载荷，
  //   因此改为结构性 fail-closed：凡是能改写 token 边界的构造，一律不进入白名单快路径。
  // 为什么判 base 而非原始 cmd：base 是 quoteMask→dequote 后的视图，单引号内的 `$` 已被
  //   quoteMask 掩为空格（bash 单引号内 `$` 确为字面量），故此判定与 bash 语义一致，
  //   不会误伤 `cat '$HOME'` 这类合法只读命令。
  // 既有用例的命令串均不含字面 `$` 或反引号，本闸不改红既有断言面。
  if (/\$|`/.test(base)) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含展开构造（$ 或反引号）。展开可改写命令 token 边界，使裁决视图与执行视图分叉，故一律拒绝。请改写为不含变量/命令替换/ANSI-C 引号的平铺命令。` };
  }

  // 结构硬闸 0.5b（花括号 / 浪号 / glob 展开族）：与 0.5 同一 fail-closed 思路。
  //   0.5 只覆盖 `$` 与反引号，这三族同样能改写 token 边界却完全漏网——已实跑证实：
  //   `echo {echo,BRACEWORKS}` 输出 `echo BRACEWORKS`（命令位可被花括号构造，等同任意命令通道）；
  //   `echo ~` 展开为 home 绝对路径（可把路径指向判定视图看不到的位置）；
  //   `echo zebra*` 展开为真实文件名（可把黑名单命令名藏在 glob 结果里）。
  // 为什么按族整体拒绝而非建模展开结果：展开结果依赖执行时刻的文件系统状态与 shell 选项
  //   （nullglob / failglob / braceexpand 等），判定视图无法静态复现 ⇒ 建模不收敛。
  // 引号外视图：引号内的 * ? ~ { } 是字面量（shell 不展开），必须排除，否则会误伤
  //   `find . -name "*.md"`、`grep -c 'a{2}'` 这类把元字符当字面量的合法命令。
  const unquoted = maskQuotedRegions(low);
  if (BRACE_EXPAND_RE.test(unquoted) || TILDE_EXPAND_RE.test(unquoted) || GLOB_WILDCARD_RE.test(unquoted)) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含花括号/浪号/通配符展开构造。展开由 shell 在执行时刻完成，可改写命令 token 与路径，使裁决视图与执行视图分叉，故一律拒绝。请改写为不含 {a,b}、~、* ? 的平铺命令。` };
  }

  // 结构硬闸 0.5c（环境变量注入面）：**任一段**段首前置 `VAR=值` 赋值一律硬拒。
//   参数面闸（3.6）只查 `-c`/`--*`，对 `GIT_PAGER=sh git log`、`PAGER=sh git log`、
//   `GIT_EXTERNAL_DIFF=sh git diff`、`BASH_ENV=x sh -c true` 这类前置赋值形态完全无效。
  //   这些变量可在不触碰任何参数的情况下派生外部进程，使只读白名单整体失效。
  //   逐段判定：段锚（stages 每段）替代整串段首锚，
  //   `git status | PAGER=sh git log` 的管道第二段不再漏网——与 0.6/黑名单闸同一形态。
  if (stages.some((seg) => ENV_ASSIGN_RE.test(seg))) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含前置环境变量赋值。GIT_PAGER / PAGER / GIT_EXTERNAL_DIFF / BASH_ENV 等变量可绕过参数面闸派生外部进程，故一律拒绝。请把命令写为不含前置赋值的平铺形式。` };
  }

  // 结构硬闸 0.6（命令包装前缀闸）：段首出现 command / env / nohup / eval / bash -c / sh -c
  //   等包装前缀一律硬拒，全角色全模式不豁免。
  // 为什么必须拦：这些前缀把真命令推到参数位，使 DENY_KEYS 的段首 startsWith 前缀匹配整体失效——
  //   `command rm -rf x` 段首是 `command`（不命中 `rm*`）；`bash -c "rm -rf x"` / `sh -c …` 更是
  //   完整的任意命令通道（与既有的 pwsh -c 闸同一性质）。
  // 为什么判 base（去引号视图）：`comm'and' rm -rf x` 之类的引号插入同样会把段首改成 `comm'and'`，
  //   沿用与黑名单同一视图可复用已证闭环的 dequote 防线。
  // 为何不并入 DENY_KEYS：DENY_KEYS 只在段首精确前缀匹配，而 `bash -c` 需要"前缀 + -c 参数"的
  //   组合判定，且本闸须先于 allow 快路径触发，故独立成闸（与 3.5/3.6 同）。
  // 壳 -c 的簇形态（必须覆盖，否则整族绕过）：`-c` 常与其它短选项并成一个簇（`-lc` `-ec` `-xc`
  //   `-eux`），也可能前有长选项（`--login -c`）或紧贴参数（`-c"…"`）。只认裸 `-c` 的正则会把
  //   这些形态全部放过（实测 `bash -lc "rm -rf x"` 曾 ALLOW 且目录真被删除）。这里用两段判定：
  //   ① 含 `-c`/`-e` 的短选项簇（不限位置，只要簇内出现 c 或 e）；② 显式长选项形态。
  //   偏严取舍：`bash -e script.sh`（非 -c）也会被拒，属 fail-closed 方向的可接受代价。
  // 说明：正则本体已移至模块级（见模块级定义），此处仅保留调用点。
  for (const seg of stages) {
    // SHELL_ANY_RE 覆盖"壳 + 任意参数"（含 -c 形态，为显式 -c 档的超集）；
    //   单条判定即覆盖全部壳调用形态。
    if (WRAPPER_RE.test(seg) || SHELL_ANY_RE.test(seg)) {
      return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含命令包装前缀（command/env/nohup/eval/exec/builtin/time 或 sh/bash 类壳调用；xargs 由禁入清单承担）。包装会把真命令推到参数位使黑名单前缀匹配失效，且壳（含 \`sh script.sh\` 这类非 -c 形态）属任意命令通道；请平铺单行直调。` };
    }
  }

  // 结构硬闸 0：pwsh/powershell -c|-Command 包装执行——逐段段首判定（管道中段同样拦截）。
  for (const seg of stages) {
    if (/^(?:&\s*)?(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/.test(seg) && /(^|\s)-(?:c|command)(?:\s|$)/.test(seg)) {
      return { ok: false, reason: `[结构闸拦截] 严禁 pwsh/powershell -c 包装执行（任意命令通道）。请平铺单行直调: '${cmd.slice(0, 40)}'` };
    }
  }

  // 结构硬闸 0.7（pwsh 子表达式 / 脚本块 / @ 包裹构造）：cmdlet 路由（hasPwshStage）命令的
  //   【pwsh 语法】引号外视图含 ( ) { } @ 一律拒绝。为什么必须独立成闸且必须换用 pwsh 掩码：
  //   ① pwsh 对参数位 `( ... )` 立即求值、对管道参数位 `{ ... }` 延迟绑定执行、`@(` / `@{` 包裹构造，
  //      `Get-ChildItem (Remove-Item -Recurse -Force src)` 段首命中 get-childitem* 直通白名单，
  //      黑名单（段首匹配）与只读铁律整体失效；
  //   ② 闸 0.5 只拒 $ 与反引号，闸 0.5b 的 BRACE_EXPAND_RE 只认含逗号/范围的花括号，
  //      NONFLAT_RE 不含圆括号类字符——( ) 与无逗号 { } 与 @ 三条通路全部漏网；
  //   ③ 判定视图若复用 bash 语义的 maskQuotedRegions，`"abc\" (evil)` 会被引号语义分叉隐身
  //      （pwsh 中 \ 非转义、串已闭合、子表达式激活），故引号视图语法必须匹配执行语法（Global Constraints）。
  //   引号内 ( ) { } @ 是 pwsh 字面量（双引号内 $() 插值已由闸 0.5 对 base 的 $ 判定闭环拦截）。
  //   Git Bash 侧不判本闸：其括号构造由 0.5/0.5b/0.6 与 NONFLAT 既有闸族覆盖。
  //   ④ 智能引号：pwsh 词法把 U+2018/2019/201A/201B（单引号族）与 U+201C/201D/201E（双引号族）
  //     视为与 ASCII 引号互换、可混合开闭的定界符（lang spec ch.02/15；CharTraits.cs
  //     ::IsSingleQuote/IsDoubleQuote），但 maskPwshQuotedRegions 只建模 ASCII ⇒ 引号视图与执行
  //     视图分叉：ASCII 开串 + 智能引号闭串（或反之）使 ( ) 在掩码视图隐身、在 pwsh 成活子表达式，
  //     直通 get-childitem 白名单执行任意命令。建模串语义不收敛（既定判定），故与 0.5
  //     同法 fail-closed：全串含任一引号定界符（7 枚有限闭集，hasPwshStage 为闸前准入 + 正则扫整条 low）
  //     一律拒（合法只读 cmdlet 不含之）。注意：判定遍历整条命令串而非仅 pwsh 段——"grep won\u2019t | get-childitem x"
  //     亦触发（hasPwshStage true 且全串含 \u2019），此为 fail-closed 安全方向。
  if (hasPwshStage(stages) && (/[\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/.test(low) || /[(){}@]/.test(maskPwshQuotedRegions(low)))) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含 pwsh 子表达式/脚本块/包裹构造或 Unicode 引号定界符（( ) { } @ / U+2018-201B / U+201C-201E）。它们会在参数位执行任意命令或令引号视图与执行视图分叉，故一律拒绝。` };
  }
  // pwsh 与 bash 引号语义分裂。pwsh 中反引号才是转义、"" 与 '' 为成对转义，
  //   bash 的 \" 在 pwsh 会闭合双引号。凡某一 stage 路由到 pwsh，须用 pwsh 视图重新取基底，
  //   若 pwsh 视图暴露 bash 视图隐藏的结构连接符/重定向或引号不闭合（掩码后仍含 live 分隔符），
  //   即判视图分叉，fail-closed 拒绝。仅拒「实际暴露的危险构造」，不对纯视图差异误伤。
  if (hasPwshStage(stages)) {
    const pwshView = maskPwshQuotedRegions(low);
    const pwshBase = dequote(pwshView).replace(/\s*\d?>&\d/g, ' ').trim();
    const pwshStages = pwshBase.split(/[;&|\n]+/).map((s) => s.trim()).filter(Boolean);
    // 只拒 pwsh 视图「相对 bash 视图新增暴露」的结构/命令名；两视图都可见的管道（如
    //   get-childitem seed.txt | measure-object）属合法只读命令，不得误伤（控制组契约）。
    const pwshDenyHit = pwshStages.find((s) => DENY_KEYS.some((k) => matchKey(s, k)));
    const bashDenyHit = stages.find((s) => DENY_KEYS.some((k) => matchKey(s, k)));
    // 重定向差集：\" 在 bash 转义、在 pwsh 闭引号，可令 bash 视图掩掉 `>`/`<` 而 pwsh 视图暴露为 live 重定向。
    //   bash base 与 pwshBase 均为去引号视图，故「pwshBase 含 <>/而 base 不含」即 bash 隐藏、pwsh 暴露的重定向。
    const pwshExposedRedirect = /[<>]/.test(pwshBase) && !/[<>]/.test(base);
    if ((pwshDenyHit && !bashDenyHit) || pwshStages.length > stages.length || pwshExposedRedirect) {
      return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 的 pwsh 执行视图暴露 bash 视图隐藏的结构连接符/重定向或命令名（引号视图分叉），故拒绝。` };
    }
  }

  // 结构硬闸 1：任一段命中黑名单（全角色全模式死拦，模式不豁免）。
  const denyHit = stages.find((s) => effectiveDenyKeys().some((k) => matchKey(s, k)));
  if (denyHit) {
    return { ok: false, reason: `[黑名单拒绝] 命令段落 '${denyHit.slice(0, 40)}' 命中绝不执行清单（主工作区保护）。写操作走宿主原生编辑工具。如需破坏性测试/脚本验证/高危命令推演：可调用沙箱工具 \`exec_sandboxed_command\`，它会先把所需文件复制到虚拟 T: 盘（物理 ~/.config/kilo/virtual-t/）再在盘内执行，切勿在主工作区操作。` };
  }

  // 结构硬闸 1.25（Git 出厂只读集合）：customAllow 只能扩张非 Git 灰区，不能扩张 Git。
  // Git 同一子命令常同时具有读/写语义（branch/tag/config/remote 等），仅靠前缀 deny 无法安全分型；
  // 因此只承认 ALLOW_KEYS 中出厂登记的 Git 读形态，其余 Git 段在消费 effectiveAllowKeys 前 fail-closed。
  // 消息归因按既有更具体的闸族输出：pager/alias 配置写优先保留原拒绝理由，避免破坏既有测试契约；
  // 无论展示哪条理由，判定都来自本硬闸，且发生在 effectiveAllowKeys 消费之前。
  const factoryGitAllowKeys = ALLOW_KEYS.filter((k) => k.toLowerCase().startsWith('git '));
  const rawStages = cmd.split(/[;&|\n]+/).map((s) => s.trim()).filter(Boolean);
  const rawDeriveHit = rawStages.some((seg) => EXEC_DERIVE_RE.test(seg) || GIT_EXEC_CONFIG_RE.test(seg) || GIT_EXEC_KEY_PREFIX_RE.test(seg));
  const rawGrepOpenHit = rawStages.some((seg) => {
    const d = dequote(seg);
    return /^\s*git\b(?:[^;\n]*\s)?grep\b/i.test(d) && /(?:^|\s)-O/.test(d);
  });
  const undeclaredGit = stages.find((s) => /^git(?:\s|$)/.test(s) && !factoryGitAllowKeys.some((k) => matchKey(s, k)));
  if (undeclaredGit) {
    if (stages.some((seg) => GIT_CONFIG_RE.test(seg) && !GIT_CONFIG_READ_RE.test(seg))) {
      return { ok: false, reason: `[黑名单拒绝] 命令 '${cmd.slice(0, 40)}' 命中 git 配置写操作（可定义 \`!cmd\` 别名）。只读查询请用 git config --list / --get。如需测试别名或脚本，可调用沙箱工具 \`exec_sandboxed_command\`：把相关文件复制到虚拟 T: 盘后在盘内验证。` };
    }
    if (stages.some((seg) => EXEC_DERIVE_RE.test(seg) || GIT_EXEC_CONFIG_RE.test(seg) || GIT_EXEC_KEY_PREFIX_RE.test(seg)) || rawDeriveHit || rawGrepOpenHit || stages.some((seg) => {
      const d = dequote(seg);
      return /^\s*git\s+cat-file\b/i.test(d) && /(?:^|\s)--t(?:e(?:x(?:t)?)?)?(?==|\s|$)/.test(d);
    })) {
      return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 携带外部进程派生参数（--open-files-in-pager / --ext-diff / --paginate / --config-env / --pre / --textconv / --filters / -O / 缩写族 / 执行面配置注入），只读命令不得派生外部进程。` };
    }
    return { ok: false, reason: `[Git只读闸拦截] 命令段落 '${undeclaredGit.slice(0, 40)}' 不在出厂 Git 只读探测集合中。customAllow 不得放宽 Git 写入或未登记参数组合；需要新增只读形态时必须更新 ALLOW_KEYS 与审计夹具。` };
  }

  // 结构硬闸 1.5（git 别名执行面）：**任一段**的 `git config` 写入形态
  //   可定义 `!cmd` 别名，之后 `git x` 即任意命令通道。仅放行紧跟的显式只读标志（--list/--get 等）。
  //   逐段判定：段锚（stages 每段）替代整串段首锚，`git status | git config alias.x '!id'`
  //   的第二段不再漏网。段级判定须同时满足"该段是 git config 且非只读标志"；
  //   只要存在任一写形态段即拒——同一命令里混只读段不豁免。
  const hasConfigWrite = stages.some((seg) => GIT_CONFIG_RE.test(seg) && !GIT_CONFIG_READ_RE.test(seg));
  if (hasConfigWrite) {
    return { ok: false, reason: `[黑名单拒绝] 命令 '${cmd.slice(0, 40)}' 命中 git 配置写操作（可定义 \`!cmd\` 别名）。只读查询请用 git config --list / --get。如需测试别名或脚本，可调用沙箱工具 \`exec_sandboxed_command\`：把相关文件复制到虚拟 T: 盘后在盘内验证。` };
  }

  // 结构硬闸 2：禁入清单（隐式写/任意执行；全角色全模式一律 deny，main 不再弹窗代收）。
  const forbHit = stages.find((s) => FORBIDDEN_KEYS.some((k) => matchKey(s, k)));
  if (forbHit) {
    return { ok: false, reason: `[禁入清单拒绝] 命令段落 '${forbHit.slice(0, 40)}' 命中禁入清单。如需管道推演或测试，可调用沙箱工具 \`exec_sandboxed_command\`：将所需文件复制到虚拟 T: 盘后在盘内独立执行。` };
  }

  // 结构硬闸 3.5：--output 写逃逸参数——git diff/log/show 等只读命令可借
  //   `--output=<path>` / `--output <path>` 向磁盘任意路径写盘，白名单前缀对其整体失效。
  //   在任何 allow 判定（含纯白名单管道）之前拦截，命中即 deny，模式不豁免。
  //   判定对象改为 base（去引号 + 转义解析视图）：原判原始 cmd 时，--out'put'=x /
  //   --out\put=x / "--output" x / \-\-output=x 等变体因引号或反斜杠打断字面量而漏判。
  //   末尾补 (?:=|\s|$)：覆盖 `... --output` 无值结尾形态。
  if (/(?:^|\s)--output(?:=|\s|$)/i.test(base)) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 含 --output 参数，禁止写盘。只读命令不得携带输出重定向参数。` };
  }

  // 结构硬闸 3.6（扩展加固）：外部进程派生参数闸。
  //   白名单只读命令可借特定参数派生外部进程，使前缀白名单整体失效：
  //   ① `git grep --open-files-in-pager=<cmd>` 直接执行 <cmd>；
  //   ② `git diff/log --ext-diff` 调用 diff.external 配置的外部程序；
  //   ③ `git log/diff/show --paginate` 启动 pager；
  //   ④ `git -c core.pager=<cmd>` / `--config-env` 注入上述执行面配置。
  //   命中即 deny，全角色全模式不豁免（与黑名单同级不变量）。
  //   刻意不拦裸 `-c <普通键>`（如 core.quotepath=false）——只拦确会派生外部进程的键，
  //   避免把合法只读命令大面积误拒。
  //   逐段判定：段锚（stages 每段）替代整串段首锚，`git status | git -c core.pager=sh log` 的第二段不再漏网。
  //   两正则随之保持段锚形态（去掉整串行首锚定即可复用，`seg` 已是单段trim视图）。
  // -O 短旗标：仅在 git grep 有 pager 义（--open-files-in-pager）；git log/diff -O<orderfile> 为良性，
  // 故逐段判 git grep 段（大小写敏感，左边界锚定；`--grep=x` 内的 grep 前有 `-` 不命中）。dequote(seg) 剥引号但保留大小写，引号内 -O 仍命中。
  // git 全局选项前缀形态（git -C <dir> grep -O）同样命中：段锚允许 git 与 grep 之间的选项段。
  // cat-file 的 --t/--te/--tex/--text 缩写 = --textconv 派生（全局缩写链止于 --textc，此四形由命令感知分支覆盖，大小写敏感）。
  // stages 为小写视图（源自 low），而 -O 判定须大小写敏感 ⇒ 另取原始 cmd 的分段视图（同分隔符、同 trim 口径）。
    const grepOpenShortHit = rawStages.some((seg) => {
      const d = dequote(seg);
      return /^\s*git\b(?:[^;\n]*\s)?grep\b/i.test(d) && /(?:^|\s)-O/.test(d);
    });
    const catFileTextAbbrevHit = stages.some((seg) => {
      const d = dequote(seg);
      return /^\s*git\s+cat-file\b/i.test(d) && /(?:^|\s)--t(?:e(?:x(?:t)?)?)?(?==|\s|$)/.test(d);
    });

  const deriveHit = stages.some((seg) =>
    EXEC_DERIVE_RE.test(seg) || GIT_EXEC_CONFIG_RE.test(seg) || GIT_EXEC_KEY_PREFIX_RE.test(seg)) || rawDeriveHit || grepOpenShortHit || catFileTextAbbrevHit;
  if (deriveHit) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 携带外部进程派生参数（--open-files-in-pager / --ext-diff / --paginate / --config-env / --pre / --textconv / --filters / -O / 缩写族 / 执行面配置注入），只读命令不得派生外部进程。` };
  }

  // 结构硬闸 3.8（跨工作区路径闸）：命令字面量中出现的任何路径形态，解析后必须仍落在工作区内。
  // 拦四类：Windows 盘符绝对路径（含反斜杠与裸盘符）、POSIX 绝对路径（含 Git Bash 的 msys 盘根 `/`）、
  //   UNC、`..` 上跳。放行相对路径、`.`、解析后确在工作区内的绝对路径；豁免 `/dev/null` 类无写语义黑洞
  //   与 `http(s)://` 等带 scheme 的 URL（否则 `curl http://x/y` 被误拒）。
  // 判定视图取 low ∪ base 并集：单用 base 会因 dequote 吃掉反斜杠而整体漏拦（实测已证）。
  // 闸位排在 3.6 之后、白名单快路径之前：既有各闸的拒绝理由串因此逐字不变（防回归），
  //   而 `ls C:/`、`cat "C:\…\id_rsa"` 这类"白名单命令 + 越界路径"从此不再直通。
  // 定性：只管命令字面量里的路径，管不住脚本内部构造或下载后再引用的路径；属 policy 级
  //   越界面收紧，不是内核围栏（与其余各族同一定位）。
  // 时钟写入候选集与判据（date 已改为【只读白名单】判据，见下注释）
  const CLOCK_WRITERS = ['date', 'hwclock', 'timedatectl', 'set-date', 'w32tm'];
  const clockWriteHit = (stage) => {
    const t = String(stage).trim();
    const head = (t.split(/\s+/)[0] || '').replace(/\.exe$/, '');
    if (!CLOCK_WRITERS.includes(head)) return false;
    // date 的只读白名单状态位：上一 token 是取值型读旗标（-d/--date、-r/--reference）时，本 token 落其值位。
    let dateArgIsValue = false;
    for (const raw of t.split(/\s+/).slice(1)) {
      const a = raw.replace(/^["']+|["']+$/g, '');
      if (!a) continue;
      if (head === 'date') {
        // date 判据反向写成【默认即写】：凡不能确指为只读形态的参数，一律按时钟写入拦（宁可误伤）。
        //   为什么必须反着写：`date*` 在 ALLOW_KEYS 内，白名单直通会把命令交给真实 exec；
        //   而 date 的设值入口是开放集合（-s / --set / 紧贴实参 / 位置实参 / cmd.exe 的 MMDDYYYY…），
        //   正向枚举写形态必然漏——本仓已实测漏过一次 `-s<紧贴>`，并真的改动了本机时钟。
        //   视图为小写（low→quoteMask→dequote 派生），故短旗标按小写匹配；
        //   小写下 `-r` 兼指 --reference(取值) 与 -R(rfc-2822,布尔)，二者皆读，按取值消费不影响安全性。
        if (dateArgIsValue) { dateArgIsValue = false; continue; }
        if (/^\+/.test(a)) continue;                                                        // +FORMAT 输出格式
        if (/^--(?:utc|universal|iso-?8601|rfc-?2822|resolution|help|version)(?:=.*)?$/.test(a)) continue;
        if (/^--(?:date|reference)=/.test(a)) continue;                                     // 值已内联
        if (/^--(?:date|reference)$/.test(a)) { dateArgIsValue = true; continue; }
        if (/^-[uibhv]$/.test(a) || /^-i=/.test(a)) continue;                               // 布尔读旗标
        if (/^-[dr]$/.test(a)) { dateArgIsValue = true; continue; }                         // 取值读旗标
        return true;                                                                        // 其余一切形态 → 按写拦
      }
      if (head === 'hwclock') {
        if (/^(?:-w|-s|-a)$/.test(a) || /^--(?:systohc|hctosys|set|adjust)/.test(a)) return true;
        continue;
      }
      if (head === 'timedatectl') {
        if (/^set[-_]?(?:time|timezone|local-rtc|ntp|ntp-servers)$/.test(a) || a === 'set') return true;
        continue;
      }
      if (head === 'set-date') return true;
      if (head === 'w32tm') {
        if (/^\/(?:config|resync|register|unregister|monitor)(?::|\/|$)/i.test(a)) return true;
        continue;
      }
    }
    return false;
  };

  const clockHits = stages.filter(clockWriteHit);
  if (clockHits.length > 0) {
    return { ok: false, reason: `[时钟闸拦截] 命令 '${cmd.slice(0, 40)}' 试图设置系统时钟/硬件时钟（读时间允许，改系统时间一律拒绝：它会连带打穿模式文件的新鲜度判定）。` };
  }

  const pdHits = pathDomainHits(low, base, execCwd);
  if (pdHits.length > 0) {
    return { ok: false, reason: `[跨区闸拦截] 命令 '${cmd.slice(0, 40)}' 包含工作区之外的路径（${pdHits.slice(0, 3).join('、')}）。主通道严禁触碰区外路径；若要读写这些文件做实验，可调用沙箱工具 \`exec_sandboxed_command\`：先把文件复制到虚拟 T: 盘再在盘内执行。` };
  }

  const allAllow = stages.every((s) => effectiveAllowKeys().some((k) => matchKey(s, k)));

  // 尾随分隔符：以 ; & || 结尾同判复合（全模式 deny）；以单个 | 结尾形态不完整 → 落灰区，不得直通 allow。
  const tailCompound = /[;&]$/.test(base) || base.endsWith('||');
  const tailPipe = base.endsWith('|') && !base.endsWith('||');

  // 纯白名单管道（唯一结构例外）：多段、无链式连接符、无非平铺字符、无尾随管道、每段命中 ALLOW；
  //   放行前对全段统一复检测试运行器危险参数表，防管道快路径绕过单源规则。
  if (stages.length > 1 && !COMPOUND_RE.test(base) && !NONFLAT_RE.test(base) && !tailPipe && allAllow) {
    const runnerDeny = stagesRunnerFlagDeny(stages);
    if (runnerDeny) return { ok: false, reason: `[test-runner-flag-deny] 命令 '${cmd.slice(0, 40)}' ${runnerDeny}` };
    return { ok: true, isPwshCmdlet: hasPwshStage(stages) };
  }

  // 结构硬闸 3：复合/链式（多段含 ; & && || 换行，或尾随连接符）全模式 deny。
  if ((stages.length > 1 && COMPOUND_RE.test(base)) || tailCompound) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 包含复合/链式连接符 (; & && || 换行)。必须拆为单行单命令逐条执行！` };
  }

  // 结构硬闸 4：非平铺（单段含 < > $( `）。豁免无写语义空黑洞重定向（>/dev/null 类）后再测。
  if (stages.length === 1 && !tailPipe && effectiveAllowKeys().some((k) => matchKey(stages[0], k))) {
    const stripped = stages[0].replace(/\s*(?:&|\d*)>{1,2}\s*\/dev\/null/g, ' ').trim();
    if (!NONFLAT_RE.test(stripped)) {
      const runnerDeny = stagesRunnerFlagDeny(stages);
      if (runnerDeny) return { ok: false, reason: `[test-runner-flag-deny] 命令 '${cmd.slice(0, 40)}' ${runnerDeny}` };
      return { ok: true, isPwshCmdlet: hasPwshStage(stages) };
    }
  }
  if (stages.length === 1 && NONFLAT_RE.test(base)) {
    return { ok: false, reason: `[结构闸拦截] 命令 '${cmd.slice(0, 40)}' 包含非平铺字符 (< > $() 反引号)。写操作走宿主专用编辑工具！` };
  }

  // 单段命中 ALLOW（无尾随管道）→ 白名单直通（测试运行器段经单源规则表复检）。
  if (stages.length === 1 && !tailPipe && allAllow) {
    const runnerDeny = stagesRunnerFlagDeny(stages);
    if (runnerDeny) return { ok: false, reason: `[test-runner-flag-deny] 命令 '${cmd.slice(0, 40)}' ${runnerDeny}` };
    return { ok: true, isPwshCmdlet: hasPwshStage(stages) };
  }

  // —— 灰区（未登记命令 / 非白名单管道 / 尾随管道）：subagent 恒拒，main 按 plan 档拒绝 ——
  if (ROLE === 'subagent') {
    return { ok: false, reason: `[子代理越权阻断] 命令 '${cmd.slice(0, 40)}' 未在子代理允许清单中。子代理只允许执行只读探测与测试命令！` };
  }
  const { mode, note } = readVerifiedMode();
  if (mode === 'yolo' || mode === 'build') {
    // 不可达分支：mode 恒为 'plan'；保留以固化裁决面形状。
    return { ok: true, isPwshCmdlet: hasPwshStage(stages) };
  }
  if (mode === 'plan') {
    const prefix = note ? `[模式闸拦截·可信验证失败→按plan最严档：${note}] ` : '[模式闸拦截] ';
    return { ok: false, reason: `${prefix}计划模式仅允许只读与测试命令。未登记命令 '${cmd.slice(0, 40)}' 一律拒绝。` };
  }
  return { ok: false, reason: `当前权限模式下未登记命令一律拒绝，请改用宿主原生 Bash 按宿主交互流程执行 ['${cmd.slice(0, 40)}']` };
}

function hasPwshStage(stages) {
  return stages.some((s) => PWSH_CMDLET_PREFIXES.some((p) => s.startsWith(p)));
}

// =========================================================================
//                   【 终端环境探测与双轨分流器 】
// =========================================================================

// PATH 反查：where.exe 取首行且必须实际存在（找不到/被拒 → null，静默续链）。
// 系统 where.exe 绝对路径：不经 cmd.exe 解析 PATH，消除模块加载期被 PATH 劫持的初始化面。
const SYSTEM_WHERE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');

function firstWhereLine(exe) {
  try {
    const r = spawnSync(SYSTEM_WHERE, [exe], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });
    const out = r.stdout || '';
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

// —— 受信任安装根闸（PATH 注入面）——
// 为什么需要：where.exe 首行可被 PATH 前段植入的恶意义向目录劫持——伪 git.exe 能同时供给
//   分支 c 的兄弟 bash 推导、伪 bash.exe 能直接过分支 d，攻击者的 shell 就此获得受控命令族
//   的完整执行面。信任闸口径：仅 realpath 归一（分隔符与大小写不敏感）后位于受信任安装根
//   集合内的路径才接受；集合＝标准 5 候选安装前缀 ∪ MCP_GIT_BASH 钉路径所在安装树。
//   显式钉路径（分支 a）、标准候选（分支 b）、全部落空后的 COMSPEC/降级链不受影响。
function normalizeTrustPath(p) {
  let s = String(p || '');
  try { s = String(fs.realpathSync(s)); } catch { /* 不可解析（不存在/悬空）：按词法形归一 */ }
  return s.replace(/\//g, '\\').toLowerCase();
}

// Git Bash 标准安装 5 候选（findGitBash 分支 b 与信任根推导同源，防两处漂移）。
function gitBashStdCandidates() {
  return [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Git', 'bin', 'bash.exe')
  ];
}

// 从 bash.exe 路径反推安装根：.../Git/bin/bash.exe 与 .../Git/usr/bin/bash.exe → .../Git
//   （usr 层剥除，令 cmd\git.exe 等同树兄弟可判信任）；非标准布局回落直接父目录（保守收紧）。
function rootOfBashInstall(bashPath) {
  const norm = String(bashPath || '').replace(/[\\/]+/g, '\\');
  const m = /^(.*)\\(usr\\)?bin\\bash\.exe$/i.exec(norm);
  return m ? (m[1] || norm) : path.dirname(norm);
}

function gitBashTrustedRoots() {
  const roots = [];
  const push = (r) => {
    if (!r) return;
    const n = normalizeTrustPath(r);
    if (n && !roots.includes(n)) roots.push(n);
  };
  // 仅收绝对形态候选：env 变量缺位时 path.join('','Programs',…) 产出相对形，
  //   会随服务进程 cwd 漂移成可植入根（相对路径不进信任集）。
  for (const p of gitBashStdCandidates()) if (p && /^[A-Za-z]:[\\/]/.test(p)) push(rootOfBashInstall(p));
  const pinned = process.env.MCP_GIT_BASH;
  if (pinned && fs.existsSync(pinned) && /^[A-Za-z]:[\\/]/.test(pinned)) push(rootOfBashInstall(pinned));
  // scoop/chocolatey 装的 Git 同属受信安装树（与 pwshTrustedRoots 的 scoop/chocolatey 根对称）：
  //   缺失会把这两处安装的 git.exe/bash.exe 误拒出信任闸 → findGitBash 落空 → 全命令族降级。
  //   env 缺位时 path.join 产出相对形，由绝对形闸拦下（相对路径不进信任集）。
  for (const p of [
    path.join(process.env.LOCALAPPDATA || '', 'scoop'),
    path.join(process.env.ProgramData || '', 'chocolatey')
  ]) if (p && /^[A-Za-z]:[\\/]/.test(p)) push(p);
  return roots;
}

function isUnderTrustedRoot(p, roots) {
  const n = normalizeTrustPath(p);
  return roots.some((r) => { const base = r.replace(/\\+$/, ''); return n === base || n.startsWith(base + '\\'); });
}

// %WINDIR% 内判定：System32\bash.exe 是 WSL 启动器（文件系统视图与 Git Bash 完全不同），必须排除。
function isUnderWindir(p) {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const rel = path.relative(path.resolve(windir), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Git Bash 发现链（按序，命中即返；全空返 null → 调用方回退 COMSPEC 并标注降级）：
//   a 显式 env 钉路径 → b 标准安装 5 候选 → c where git 反推兄弟 bin/usr\bin → d where bash（排除 %WINDIR%）
// 信任闸：分支 c/d 的 where 反查结果仅当 realpath 归一后位于受信任安装根集合内才接受
//   （PATH 前段植入的伪 git.exe/bash.exe 不再能供给发现链）；分支 c 的派生兄弟候选逐个复核信任。
function findGitBash() {
  if (process.platform !== 'win32') return null;

  const pinned = process.env.MCP_GIT_BASH;
  if (pinned && fs.existsSync(pinned)) return pinned;

  const candidates = gitBashStdCandidates();
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }

  const roots = gitBashTrustedRoots();
  const gitExe = firstWhereLine('git.exe');
  if (gitExe && isUnderTrustedRoot(gitExe, roots)) {
    const gitDir = path.dirname(gitExe);
    const derived = [
      path.resolve(gitDir, '..', 'bin', 'bash.exe'),
      path.resolve(gitDir, '..', 'usr', 'bin', 'bash.exe'),
      path.resolve(gitDir, 'bash.exe')
    ];
    for (const p of derived) {
      if (fs.existsSync(p) && isUnderTrustedRoot(p, roots)) return p;
    }
  }

  const bashExe = firstWhereLine('bash.exe');
  if (bashExe && !isUnderWindir(bashExe) && isUnderTrustedRoot(bashExe, roots)) return bashExe;

  return null;
}

// pwsh 受信任安装根（findPwsh 首行闸）：标准 MSI 布局（Program Files[ (x86)]\PowerShell*）、
//   MSIX/商店位（Program Files\WindowsApps）、scoop 与 chocolatey 常见落点。
//   未命中即回退 powershell.exe（系统自带 5.1，cmd 时代即默认可用），降级链不变。
function pwshTrustedRoots() {
  const roots = [];
  const push = (r) => {
    // 仅收绝对形态根：env 缺位的相对形不进信任集（同 gitBashTrustedRoots 口径）。
    if (!r || !/^[A-Za-z]:[\\/]/.test(r)) return;
    const n = normalizeTrustPath(r);
    if (n && !roots.includes(n)) roots.push(n);
  };
  push(path.join(process.env.PROGRAMFILES || '', 'PowerShell'));
  push(path.join(process.env['ProgramFiles(x86)'] || '', 'PowerShell'));
  push(path.join(process.env.PROGRAMFILES || '', 'WindowsApps'));
  // MSIX/商店 pwsh 的 App Execution Alias 存根位：where.exe 首行常落此目录
  push(path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps'));
  push(path.join(process.env.LOCALAPPDATA || '', 'scoop'));
  push(path.join(process.env.ProgramData || '', 'chocolatey'));
  push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'PowerShell'));
  return roots;
}

function findPwsh() {
  if (process.platform !== 'win32') return null;
  try {
    const r = spawnSync(SYSTEM_WHERE, ['pwsh.exe'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });
    const firstLine = (r.stdout || '').split(/\r?\n/)[0].trim();
    if (firstLine && fs.existsSync(firstLine) && isUnderTrustedRoot(firstLine, pwshTrustedRoots())) return firstLine;
  } catch { /* where 查询失败则走下方 powershell.exe 回退 */ }
  return 'powershell.exe';
}

const GIT_BASH_PATH = findGitBash();
const PWSH_PATH = findPwsh();

// 返回 { shell, displayShell }：shell 供 child_process 使用，displayShell 供回报行展示
// （COMSPEC 降级时 displayShell 附带 ⚠ 标注，把静默降级变为可见降级；显式 MCP_FORCE_SHELL 不标注）。
// 1373：Bash 裁决语法保守清单——命令替换/进程替换/heredoc/Bash 条件与花括号展开出现时，
//   cmd.exe 语义无法执行。裸 $VAR 不在集合（结构闸先拦 $；漏检方向＝维持现状 COMSPEC 尝试）。
function detectBashOnlySyntax(cmd) {
  const s = String(cmd || '');
  return s.includes('$(') || s.includes('`') || s.includes('<<') || s.includes('[[ ') || s.includes('<(') || s.includes('>(') || s.includes('${') || s.includes('~/');
}

function resolveShellForCommand(isPwshCmdlet, rawCmd) {
  if (process.env.MCP_FORCE_SHELL) {
    return { shell: process.env.MCP_FORCE_SHELL, displayShell: process.env.MCP_FORCE_SHELL };
  }
  if (process.platform !== 'win32') {
    const sh = process.env.SHELL || '/bin/bash';
    return { shell: sh, displayShell: sh };
  }
  if (isPwshCmdlet) {
    const pwsh = PWSH_PATH || 'powershell.exe';
    return { shell: pwsh, displayShell: pwsh };
  }
  if (GIT_BASH_PATH) {
    return { shell: GIT_BASH_PATH, displayShell: GIT_BASH_PATH };
  }
  const fallback = process.env.COMSPEC || 'cmd.exe';
  // 1373：Bash 裁决语法在场时 COMSPEC 无法执行——返回错误而非降级执行静默失败。
  if (detectBashOnlySyntax(rawCmd)) {
    return { denied: `未检出 Git Bash 且命令含 Bash 裁决语法，拒绝 COMSPEC（${fallback}）降级执行。可在 MCP 注册 env 设 MCP_GIT_BASH 固定 Git Bash，或改用 pwsh cmdlet 形态。` };
  }
  // %VAR% 环境变量展开 fail-closed：cmd.exe 会在裁决后展开 %NAME% 并可能重新引入
  //   分隔符/token 边界，裁决视图与执行视图分叉。COMSPEC 可执行路径上一律拒绝。
  if (/%[A-Za-z0-9_][A-Za-z0-9_]*%/.test(String(rawCmd || ''))) {
    return { denied: `未检出 Git Bash 且命令含 %VAR% 环境变量展开：cmd.exe 将在裁决后展开并可能重新引入分隔符，裁决参数与实际执行参数分叉，拒绝 COMSPEC（${fallback}）降级执行。请改用字面量参数，或在 MCP 注册 env 设 MCP_GIT_BASH 固定 Git Bash。` };
  }
  return {
    shell: fallback,
    displayShell: `${fallback}（⚠ 未检出 Git Bash，已降级 COMSPEC；可在 MCP 注册 env 设 MCP_GIT_BASH 固定）`
  };
}

// =========================================================================
//                   【 文件沙箱与备份辅助函数 】
// =========================================================================

// workdir 锁回工作区：path.relative 判定，越权即拒（全角色同口径）。
function safeWorkdir(rawWorkdir) {
  if (!rawWorkdir) return { ok: true, cwd: WORKSPACE };
  const r = resolveInsideWorkspace(String(rawWorkdir));
  if (!r.ok) {
    return { ok: false, reason: `[工作区越权] workdir '${rawWorkdir}' 解析到工作区之外，拒绝执行。` };
  }
  // 词法判定不解析符号链接：工作区内指向区外的链接会把 exec 的 cwd 带出去，
  //   而跨区闸只扫命令字面量、不扫 cwd。此处与 sandboxCopyInto 的源闸同口径补一次 realpath 二次判定。
  try {
    const real = stripDeviceNamespace(fs.realpathSync(r.abs));
    const rel2 = path.relative(WORKSPACE, real);
    if (rel2 !== '' && (rel2.startsWith('..') || path.isAbsolute(rel2))) {
      return { ok: false, reason: `[工作区越权] workdir '${rawWorkdir}' 经链接解析到工作区之外，拒绝执行。` };
    }
    return { ok: true, cwd: real === WORKSPACE ? WORKSPACE : real };
  } catch {
    return { ok: false, reason: `[工作区越权] workdir '${rawWorkdir}' 不存在或无法解析，拒绝执行。` };
  }
}

// Windows 设备命名空间前缀清洗（fail-safe）：\\?\C:\… 与 \\?\T:\… 形归一回盘符形，
//   保证 path.relative 同命名空间比较；仅处理盘符 ns 形，UNC 扩展形不在此面。
function stripDeviceNamespace(p) {
  return String(p || '').replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1');
}

// 共享工作区锁回判定原语（safeWorkdir 与沙箱复制源闸共用同一实现，去重防漂移）：
//   逐字执行既有判定序列 path.resolve → path.relative → rel==='' 放行 / 越权拒绝。
function resolveInsideWorkspace(rawPath) {
  const target = path.resolve(WORKSPACE, String(rawPath));
  const rel = path.relative(WORKSPACE, target);
  if (rel === '') return { ok: true, abs: WORKSPACE, rel };
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, abs: target, rel };
  }
  return { ok: true, abs: target, rel };
}

// Windows 保留名与段尾点判定（dest 三步闸第 3 步）：任一段命中 con/prn/aux/nul/com\d/lpt\d
//   （不区分大小写）或以 '.' 结尾一律拒绝（尾点目录在 Windows 下创建即出错）。
function isReservedOrTrailingDotDest(destSubdir) {
  const segs = String(destSubdir || '').split(/[\\/]/).filter((s) => s !== '');
  return segs.some((s) => /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s) || /\.$/.test(s));
}

// 沙箱受控复制内核：把主工作区内的文件/目录复制进虚拟 T: 盘。
//   动机：沙箱路径护栏禁止命令字面量引用 T: 以外的绝对路径 ⇒ cp -r 无法跨盘搬运；
//   本通道在 MCP 进程内完成复制，源经工作区锁回判定（越权即拒），目标恒在 T 盘内。
//   已知限制（同步 API）：复制超大目录（如 node_modules）会阻塞 MCP stdio 事件循环
//   甚至触发客户端 -32001 超时；体量与条数由调用方自律，本版本不设上限、不改为异步。
// 返回 { ok, copied[], errors[], destRoot }；ok = errors.length === 0（部分失败即整体判失败）。
function findSourceTreeSymlink(rootDir) {
  const stack = [{ dir: rootDir, rel: '' }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { return (rel || '.') + ':unreadable(' + String(e && e.code || e) + ')'; }
    for (const ent of entries) {
      const childPath = path.join(dir, ent.name);
      const childRel = rel ? rel + '/' + ent.name : ent.name;
      let lst;
      try { lst = fs.lstatSync(childPath); }
      catch (e) { return childRel + ':unreadable(' + String(e && e.code || e) + ')'; }
      if (lst.isSymbolicLink()) return childRel;
      if (lst.isDirectory()) stack.push({ dir: childPath, rel: childRel });
    }
  }
  return null;
}

function sandboxCopyInto(paths, destSubdir) {
  // 入口防御（先于任何校验）
  const list = Array.isArray(paths) ? paths.map(String) : [];

  // 目标路径闸（三步闸，缺一不可）+ 兜底 path.relative 回判
  const dest = String(destSubdir || '');
  let destReject = null;
  if (dest.includes('..')) {
    destReject = 'dest 含 .. 上跳，拒绝';
  } else if (dest !== '' && !/^(?!\.)[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*$/.test(dest)) {
    destReject = 'dest 含非法字符/绝对路径/盘符形态，拒绝';
  } else if (isReservedOrTrailingDotDest(dest)) {
    destReject = 'dest 含 Windows 保留名或段尾点，拒绝';
  }
  const destRoot = path.join(VIRTUAL_DRIVE_DIR, dest);
  const destRel = path.relative(VIRTUAL_DRIVE_DIR, destRoot);
  if (!destReject && (destRel === '' ? false : (destRel.startsWith('..') || path.isAbsolute(destRel)))) {
    destReject = 'dest 解析后越出 T 盘，拒绝';
  }
  // 目标祖先链接守卫（mkdir/复制/挂载等任何 IO 前 fail-closed）：VIRTUAL_DRIVE_DIR→destRoot
  //   逐段 lstat——既有段为符号链接/junction、非目录或不可解析即拒；ENOENT 段放行（将建目录）。
  //   junction 以 lstatSync().isSymbolicLink() 检测（实测 junction 返 true）。
  if (!destReject) {
    let cur = VIRTUAL_DRIVE_DIR;
    for (const seg of destRel.split(path.sep)) {
      if (!seg || seg === '.') continue;
      cur = path.join(cur, seg);
      let st;
      try { st = fs.lstatSync(cur); }
      catch (e) { if (e && e.code === 'ENOENT') continue; destReject = 'dest 祖先段不可解析（' + cur + '），拒绝'; break; }
      if (st.isSymbolicLink()) { destReject = 'dest 祖先段为符号链接/junction（' + cur + '），拒绝'; break; }
      if (!st.isDirectory()) { destReject = 'dest 祖先段为非目录（' + cur + '），拒绝'; break; }
    }
  }

  const errors = [];
  if (destReject) {
    appendAuditRecord({
      event: 'sandbox_copy',
      role: 'webui-sandbox',
      command: 'copy_into_sandbox ' + JSON.stringify(list).slice(0, 500),
      workspace: WORKSPACE,
      sessionId: null,
      allowed: false,
      gateType: 'path_guard',
      reason: destReject,
      timestamp: new Date().toISOString(),
    });
    return { ok: false, copied: [], errors: [{ path: dest, reason: destReject }], destRoot: VIRTUAL_DRIVE_DIR };
  }

  // 源路径闸（强制，先于任何 IO）：共享原语 → realpath 归一 → 二次过闸 → 存在性
  const resolved = [];
  for (const p of list) {
    const r = resolveInsideWorkspace(p);
    if (!r.ok) { errors.push({ path: p, reason: '越权' }); continue; }
    let abs = r.abs;
    try {
      abs = stripDeviceNamespace(fs.realpathSync(abs));
      const rel2 = path.relative(WORKSPACE, abs);
      if (rel2 !== '' && (rel2.startsWith('..') || path.isAbsolute(rel2))) {
        errors.push({ path: p, reason: '越权' }); continue;
      }
    } catch {
      errors.push({ path: p, reason: '不存在' }); continue;
    }
    if (!fs.existsSync(abs)) { errors.push({ path: p, reason: '不存在' }); continue; }
    resolved.push({ raw: p, abs });
  }

  if (resolved.length === 0 && errors.length === 0) {
    // 空 paths：不进行任何 IO
    return { ok: true, copied: [], errors, destRoot };
  }

  let outRoot = destRoot;
  if (resolved.length > 0) {
    const driveInfo = ensureVirtualDrive();
    if (driveInfo.mounted) outRoot = 'T:\\' + path.relative(VIRTUAL_DRIVE_DIR, destRoot).split(path.sep).join('\\');
    try { fs.mkdirSync(destRoot, { recursive: true }); } catch { /* 逐条复制时再收敛 */ }
  }

  const copied = [];
  for (const { raw, abs } of resolved) {
    // dst 语义钉死：恒为 destRoot + basename（fs.cpSync 对已存在目录的"复制进内部"不对称行为由此规避）
    const dst = path.join(destRoot, path.basename(abs));
    const outDst = outRoot === destRoot ? dst : path.join(outRoot, path.basename(abs));
    try {
      // 复制循环内 dst 祖先同检（入口扫描后的窗口漂移收口；ENOENT 段放行——将建目录）。
      //   末段（目标 basename）豁免"必须是目录"：fs.copyFileSync 本可普通文件覆盖普通文件，
      //   旧实现把既存普通文件 dst 判 not-dir 整条拒绝；末段仍拒绝符号链接与非普通类型冲突。
      const ancSegs = path.relative(VIRTUAL_DRIVE_DIR, dst).split(path.sep);
      let ancCur = VIRTUAL_DRIVE_DIR;
      let ancFault = null;
      for (let si = 0; si < ancSegs.length; si++) {
        const seg = ancSegs[si];
        if (!seg || seg === '.') continue;
        const isLast = si === ancSegs.length - 1;
        ancCur = path.join(ancCur, seg);
        let st = null;
        try { st = fs.lstatSync(ancCur); }
        catch (e) { if (e && e.code === 'ENOENT') continue; ancFault = 'unreadable(' + String(e && e.code || e) + ')'; break; }
        if (st.isSymbolicLink()) { ancFault = 'link'; break; }
        if (isLast) {
          // 末段：普通文件（copyFileSync 覆盖目标）与目录（cpSync 递归目标）均合法；其余类型拒绝。
          if (!st.isFile() && !st.isDirectory()) { ancFault = 'not-regular'; break; }
        } else if (!st.isDirectory()) { ancFault = 'not-dir'; break; }
      }
      if (ancFault) { errors.push({ path: raw, reason: 'dst 祖先段守卫失败（' + ancFault + '），拒绝本条' }); continue; }
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        const badEntry = findSourceTreeSymlink(abs);
        if (badEntry) {
          errors.push({ path: raw, reason: '源目录包含符号链接或不可读子项（' + badEntry + '），拒绝递归复制以防沙箱越界回指工作区' });
          continue;
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(abs, dst, { recursive: true, overwrite: true });
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(abs, dst);
      }
      copied.push(outDst);
    } catch (err) {
      // Windows 下源占用会同步抛 EBUSY/EPERM；逐条收敛，不炸穿 tools/call 主循环
      errors.push({ path: raw, reason: err.message });
    }
  }

  const ok = errors.length === 0;
  appendAuditRecord({
    event: 'sandbox_copy',
    role: 'webui-sandbox',
    command: 'copy_into_sandbox ' + JSON.stringify(list).slice(0, 500),
    workspace: WORKSPACE,
    sessionId: null,
    allowed: ok,
    gateType: ok ? 'allow' : 'path_guard',
    copied: copied.length,
    destRoot,
    ...(ok ? {} : { reason: errors.map((e) => e.path + ': ' + e.reason).join('; ') }),
    timestamp: new Date().toISOString(),
  });

  return { ok, copied, errors, destRoot: outRoot };
}

function encodeJsonRpcLine(msg) {
  return JSON.stringify(msg).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n';
}

function send(msg) {
  process.stdout.write(encodeJsonRpcLine(msg));
}

// 严格 LF（\n）stdio JSON-RPC 分帧器：不按 U+2028/U+2029 或裸 \r 断帧；
// 经 StringDecoder 处理跨 chunk 多字节 UTF-8，仅剥离紧邻 \n 前的可选 \r，EOF 时刷出尾帧。
function createStdioLineFramer(onLine) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  const emitLines = (flush) => {
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
    }
    if (flush && buf.length > 0) {
      let line = buf;
      buf = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
    }
  };
  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      buf += typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk);
      emitLines(false);
    },
    end() {
      buf += decoder.end();
      emitLines(true);
    },
  };
}

// =========================================================================
//                   【 stdio JSON-RPC 主通信循环 】
// =========================================================================

// —— verify_commit_closure 可测辅助（隔离/执行契约单源）——
const VERIFY_LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum'];
function verifyLockfileHash(dir) {
  return VERIFY_LOCKFILES.map((f) => {
    try { return require('crypto').createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'); }
    catch { return ''; }
  }).join('|');
}
// 1355：验证链 git 调用的显式净化 env——剥离宿主继承的全部 GIT_* 选择变量（GIT_DIR/GIT_WORK_TREE/
//   GIT_INDEX_FILE 等可把操作劫持到宿主工作树或任意目录），并封锁 system/用户级配置注入
//  （GIT_CONFIG_GLOBAL 指向进程唯一不存在路径，git 静默忽略——execution-trace.mjs 同族先例语义）。
function sanitizedGitEnv() {
  const osx = require('os');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(osx.tmpdir(), 'kilo-verify-isolated-global-' + process.pid + '.cfg');
  return env;
}

function prepareVerifyDeps(host, verifyDir) {
  // link_strict 不再早退成功——锁文件匹配的提交检出同样需要独立复制依赖（漂移拒绝在 runVerifyOne 的 LOCKFILE_DRIFT_BLOCKED，逐字不动）。
  const hostModules = path.join(host, 'node_modules');
  if (!fs.existsSync(hostModules)) return { ok: true }; // 无依赖目录（纯脚本仓）：无依赖可复用
  const dest = path.join(verifyDir, 'node_modules');
  // 1358：枚举宿主 node_modules 中的 workspace 链接包——符号链接且 realpath 落宿主源码树内
  //   （host 根内、node_modules 外）。dereference 复制会把它物化为当前源码副本落入旧提交验证目录。
  const wsLinks = [];
  let hostReal = host;
  try { hostReal = fs.realpathSync(host); } catch { /* 不可解析：按无 workspace 链接处理 */ }
  const modulesReal = path.join(hostReal, 'node_modules');
  for (const entry of fs.readdirSync(hostModules)) {
    if (entry === '.cache') continue;
    const entryPath = path.join(hostModules, entry);
    let entrySt;
    try { entrySt = fs.lstatSync(entryPath); } catch { continue; }
    const candidates = [];
    if (entry === '.bin') {
      // .bin 内指向 workspace 源码的符号链接同属 workspace 链接（按目标相对路径映射，不物化当前源码）。
      if (entrySt.isDirectory() && !entrySt.isSymbolicLink()) {
        for (const sub of fs.readdirSync(entryPath)) candidates.push(['.bin/' + sub, path.join(entryPath, sub)]);
      }
    } else if (entrySt.isDirectory() && entry.startsWith('@') && !entrySt.isSymbolicLink()) {
      for (const sub of fs.readdirSync(entryPath)) candidates.push([entry + '/' + sub, path.join(entryPath, sub)]);
    } else {
      candidates.push([entry, entryPath]);
    }
    for (const [rel, p] of candidates) {
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isSymbolicLink()) continue;
      let target;
      try { target = fs.realpathSync(p); } catch { continue; } // 悬空：按树外处理（照常物化复制）
      if ((target === hostReal || target.startsWith(hostReal + path.sep)) && !target.startsWith(modulesReal + path.sep)) {
        wsLinks.push({ rel, targetRel: path.relative(hostReal, target).split(path.sep).join('/') });
      }
    }
  }
  try {
    // 独立副本：验证目录内自持，绝不指向宿主 node_modules 的可写链接。
    fs.cpSync(hostModules, dest, { recursive: true, dereference: true, verbatimSymlinks: false });
  } catch (e) { return { ok: false, reason: e && e.message ? e.message : 'copy-failed' }; }
  // 1358：workspace 链接重建——按链接目标的相对路径在检出树定位对应源码（monorepo
  //   node_modules/@scope/pkg -> packages/lib 不再按链接名拼检出路径）；检出树缺席或重建失败
  //   即拒绝复用（绝不以当前源码冒充旧提交字节）。win32 目录用 junction（免权限，须绝对目标）。
  for (const { rel, targetRel } of wsLinks) {
    const checkoutTarget = path.join(verifyDir, ...targetRel.split('/'));
    const linkPath = path.join(dest, ...rel.split('/'));
    try { fs.rmSync(linkPath, { recursive: true, force: true }); } catch { return { ok: false, reason: 'workspace-link-rebuild-failed: ' + rel }; }
    let targetSt;
    try { targetSt = fs.statSync(checkoutTarget); } catch { return { ok: false, reason: 'workspace-package-not-in-checkout: ' + targetRel }; }
    try {
      const linkType = targetSt.isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
      fs.symlinkSync(path.resolve(checkoutTarget), linkPath, linkType);
    } catch { return { ok: false, reason: 'workspace-link-rebuild-failed: ' + rel }; }
  }
  return { ok: true };
}
function verifyKillTree(pid) {
  try {
    if (!pid) return false;
    if (process.platform === 'win32') return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).status === 0;
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch { return false; }
}
// 结果行构造单源：retainLogs=false 或日志写入失败（logPath=null）时结果对象不得含 logPath 键。
function buildVerifyResultRow(base, retain, logPath) {
  const row = { ...base };
  if (retain === true && typeof logPath === 'string' && logPath) row.logPath = logPath;
  return row;
}
// range 两端允许 HEAD/ref 名，先 rev-parse 校验；range 经 rev-list --reverse 展开为逐提交 OID。
// 调用方显式有效 baseRef 仅作独立基线行（stacked 分支真实基线≠range 起点场景）；
//   range 自身的两端恒定展开区间提交，baseRef 绝不并入区间；缺省时基线回退 range 起点。
// 显式携带但非法（空白/.. /前导连字符/空白字符）结构化拒绝不静默回退；revs 形态与 baseRef 互斥。
function expandVerifyTargets({ revs, range, workspace, baseRef }) {
  const revOk = (r) => typeof r === 'string' && r.length > 0 && !/^[-\s.]/.test(r) && !/[.\s;|&\r\n]$/.test(r) && !/[\s;|&\r\n]/.test(r) && !r.includes('..');
  let baseline = null;
  let commitList;
  const baseRefGiven = baseRef !== undefined && baseRef !== null && String(baseRef) !== '';
  if (Array.isArray(revs)) {
    if (revs.length === 0 || revs.length > 15 || !revs.every(revOk)) return { ok: false, error: '[verify-input] revs 非法或数量越界（≤15）' };
    if (baseRefGiven) return { ok: false, error: '[verify-input] revs 与 baseRef 互斥（revs 形态无基线概念）' };
    commitList = revs.slice();
  } else if (typeof range === 'string') {
    const sep = range.indexOf('..');
    const left = sep < 0 ? '' : range.slice(0, sep);
    const right = sep < 0 ? '' : range.slice(sep + 2);
    if (sep < 0 || left.includes('..') || right.includes('..') || !revOk(left) || !revOk(right)) return { ok: false, error: '[verify-input] range 非法（须唯一 base..tip，端点允许点号）' };
    // 端点固定：区间两端先 rev-parse --verify 钉死为 40 位 OID 再交 rev-list 展开，
    //   展开期间引用漂移不再影响被检对象；任一端点解析失败即结构化拒绝不静默。
    const pinEndpointOid = (refStr) => {
      const rp = spawnSync('git', ['-c', 'core.quotePath=false', 'rev-parse', '--verify', refStr + '^{commit}'], { cwd: workspace, encoding: 'utf8', env: sanitizedGitEnv() });
      if (!rp || rp.status !== 0) return null;
      const oid = String(rp.stdout || '').trim();
      return /^[0-9a-f]{40}$/i.test(oid) ? oid : null;
    };
    const leftOid = pinEndpointOid(left);
    const rightOid = pinEndpointOid(right);
    if (!leftOid || !rightOid) return { ok: false, error: '[verify-range] 无法把区间端点固定为提交 OID：' + String(!leftOid ? left : right).slice(0, 20) };
    if (baseRefGiven) {
      const ref = String(baseRef).trim();
      if (!ref || !revOk(ref)) return { ok: false, error: '[verify-input] baseRef 非法（空白/.. /前导连字符/空白字符不接受，不回退不猜）' };
      baseline = ref;
    } else baseline = leftOid; // 默认基线复用已固定的左端 OID（不再回带用户引用串）
    // range 自身两端展开提交，baseRef 只参与 baseline 行，不并入区间。
    const rl = spawnSync('git', ['-c', 'core.quotePath=false', 'rev-list', '--reverse', leftOid + '..' + rightOid], { cwd: workspace, encoding: 'utf8', env: sanitizedGitEnv() });
    if (!rl || rl.status !== 0) return { ok: false, error: '[verify-range] rev-list 展开失败：' + String((rl && rl.stderr) || '').slice(0, 100) };
    commitList = String(rl.stdout || '').split(/\r?\n/).filter(Boolean);
    if (commitList.length === 0) return { ok: false, error: '[verify-range] 区间内无提交' };
    if (commitList.length > 15) return { ok: false, error: '[verify-input] 展开后提交数 ' + commitList.length + ' 越界（≤15）' };
  } else return { ok: false, error: '[verify-input] revs 与 range 必须恰提供一个；单提交未提交现场请用 exec_guarded_command' };
  return { ok: true, baseline, commitList };
}
// Windows 下 npm/pnpm 是 .cmd 垫片，spawn 不经 shell 无法执行；改由 node.exe 直跑 CLI 入口。
// pnpm 头经部署侧可信路径显式候选清单探测（逐字可检）——① execPath 同层 node_modules/pnpm/bin/pnpm.cjs；
// ② npm prefix -g 输出的 node_modules/pnpm/bin/pnpm.cjs；③ pnpm 自报全局位（PNPM_HOME）与同层 corepack
// 垫片所引真实入口（pnpm config get global-dir 的等价只读探测）。npm 分支现行为零变化；
// pnpm 全部候选未命中 → unavailable 结构化结果（由 handler 在逐提交执行前统一拒绝，不计测试失败）。
function resolvePnpmCliCandidates() {
  const dir = path.dirname(process.execPath);
  const out = [path.join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')];
  try {
    const npmCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(npmCli)) {
      const pr = spawnSync(process.execPath, [npmCli, 'prefix', '-g'], { encoding: 'utf8', timeout: 15000 });
      if (pr.status === 0) {
        const prefix = String(pr.stdout || '').trim();
        if (prefix) out.push(path.join(prefix, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
      }
    }
  } catch { /* 候选探测失败即跳过，fail 向 unavailable 收敛 */ }
  if (process.env.PNPM_HOME) out.push(path.join(String(process.env.PNPM_HOME), 'pnpm.cjs'), path.join(String(process.env.PNPM_HOME), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
  out.push(path.join(dir, 'node_modules', 'corepack', 'dist', 'pnpm.js'));
  // 同层 pnpm .CMD/.cmd 垫片解析：%~dp0 相对引径或绝对 .js 引径 → 真实 CLI 入口。
  for (const shim of ['pnpm.CMD', 'pnpm.cmd']) {
    try {
      const t = fs.readFileSync(path.join(dir, shim), 'utf8');
      const mRel = /%~dp0[/\\]?([^"\r\n]+\.js)/i.exec(t);
      if (mRel) { out.push(path.join(dir, mRel[1].replace(/^[/\\]+/, ''))); break; }
      const mAbs = /"([A-Za-z]:[^"]+\.js)"/.exec(t);
      if (mAbs) { out.push(mAbs[1]); break; }
    } catch { /* 无垫片 */ }
  }
  return out;
}
function resolveTestLauncher(cmd) {
  const parts = String(cmd).trim().split(/\s+/).filter(Boolean);
  const head = parts.shift();
  if (process.platform === 'win32' && head === 'npm') {
    const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (cli && fs.existsSync(cli)) return { exe: process.execPath, argv: [cli, ...parts] };
  }
  if (process.platform === 'win32' && head === 'pnpm') {
    for (const cli of resolvePnpmCliCandidates()) {
      try { if (fs.existsSync(cli)) return { exe: process.execPath, argv: [cli, ...parts] }; } catch { /* 继续下一候选 */ }
    }
    return { unavailable: true, reason: 'pnpm-cli-not-resolved' };
  }
  // POSIX pnpm：PATH 实体检索；候选未决 → unavailable 结构化结果（复用 verifyLauncherDeny
  //   在逐提交执行前统一拒绝，不落 spawn ENOENT 记逐提交失败）。
  if (head === 'pnpm' && process.platform !== 'win32') {
    for (const d of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const cand = path.join(d, 'pnpm');
      try { if (fs.existsSync(cand)) return { exe: cand, argv: parts }; } catch { /* 继续下一候选 */ }
    }
    return { unavailable: true, reason: 'pnpm-not-in-path' };
  }
  return { exe: head, argv: parts };
}
// handler 拒绝分支单源——unavailable 启动器在进入逐提交循环前统一 deny，绝不产测试失败行。
function verifyLauncherDeny(launcher) {
  if (launcher && launcher.unavailable === true) return '[verify-test-launcher-unavailable] 无法定位测试启动器 CLI 入口（' + String(launcher.reason || 'unknown') + '），已在逐提交执行前中止：该情形不计任何提交测试失败';
  return null;
}
// 分离测试进程 env 白名单保留制（非黑名单剔除制，防新增敏感变量静默漏剥）。
// 清单即对账面：MCP_*/令牌类/宿主身份类变量一律不入子进程。
const VERIFY_TEST_ENV_ALLOW = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'WINDIR'];
// 净化 env 构造单源（键名大小写不敏感匹配，保留原键名写入，win32/posix 共用同一条目集）。
function buildVerifyTestEnv(sourceEnv) {
  const src = sourceEnv || process.env;
  const out = {};
  for (const key of Object.keys(src)) {
    if (VERIFY_TEST_ENV_ALLOW.includes(String(key).toUpperCase())) out[key] = src[key];
  }
  return out;
}
// —— 零收集签名与测试执行证据（runTestDetached 流式扫描与 runVerifyOne 终判共用单源）——
// 零收集签名族：运行器 exit 0 但收集/执行计数为空的形态（含 python unittest `Ran 0 tests`——
//   零发现用例输出 `Ran 0 tests in …` + OK 且 exit 0，缺席即假绿）。
const ZERO_COLLECTED_SIG_RE = /no test files found|no tests found|no tests ran|no tests to run|no tests collected|\[no test files\]|running 0 tests\b|\b0 passing\b|ran 0 tests\b/i;
// 测试执行证据：同输出中已有包/用例真实执行的痕迹（go `ok pkg`、pytest/jest `--- PASS/FAIL`、
//   `\d+ passed|failed`、python unittest `Ran N tests`（N≥1）、cargo `test result: ok`）。
//   混合多包运行（go test ./... 部分包 `[no test files]` + 其余包 ok 通过）与混合 workspace
//   （零测试 crate 的 `running 0 tests` + 已跑 crate 的 `test result: ok`）命中签名但存在
//   执行证据 → 不判零收集（去假红）。
//   为什么不收裸 `ok` 形态：独立 `OK` 行正是零收集 unittest（`Ran 0 tests` + OK + exit 0）的
//   伴随输出，收下会把零收集判定整体抹掉；`Ran N tests` 仅在 N≥1 时才算执行证据。
const TEST_EXEC_EVIDENCE_RE = /(?:^|\n)\s*(?:ok\s+\S|--- (?:PASS|FAIL)\b|\d+ (?:passed|failed)\b|ran [1-9]\d* tests\b|test result:\s*ok)/i;

// testCommand 的 --prefix 包目录解析（runVerifyOne 预检专用）：testArgs 中 `--prefix=<rel>` 粘连形
//   与 `--prefix <rel>` 分离形都识别；解析规则与 verify 入口 dirTokBody 同源口径——盘符/UNC/绝对/
//   上级跳形态入口已统一拒绝（verify-test-command-path-deny），此处纵深防御只收相对安全形，并再做
//   检出树锁回。未命中/不安全形回落检出根。monorepo `--prefix=packages/foo` 场景下预检须读目标包
//   package.json 的 scripts.test，而非恒读检出根（根无 scripts.test 时不得误判 NO_TESTS_COLLECTED）。
// npm/pnpm 对重复 --prefix 为 last-wins（后值覆盖前值）：反向遍历取最后一个合法值，
//   不安全形跳过后继续向前找（跳过语义不变）。
function resolveVerifyPkgDir(checkoutDir, testArgs) {
  const prefixArgs = Array.isArray(testArgs) ? testArgs : [];
  for (let i = prefixArgs.length - 1; i >= 0; i--) {
    const t = String(prefixArgs[i] || '');
    let rel = null;
    if (t.startsWith('--prefix=')) rel = t.slice('--prefix='.length);
    else if (t === '--prefix' && i + 1 < prefixArgs.length) rel = String(prefixArgs[i + 1]);
    if (rel === null) continue;
    rel = rel.trim();
    if (!rel) continue;
    if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('/') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rel)) continue;
    const abs = path.resolve(checkoutDir, rel);
    const r = path.relative(checkoutDir, abs);
    if (r.startsWith('..') || path.isAbsolute(r)) continue; // 检出树锁回兜底，越界视为无前缀
    return abs;
  }
  return checkoutDir;
}

// spawn 子进程（POSIX detached 建独立进程组以便 kill(-pid)），超时先杀树再等 close 收敛。
// 杀树未收敛时二次定时器有界 settle（killGraceMs 宽限窗），promise 绝不无限悬挂；opts.killTree 为故障注入单源。
function runTestDetached(exe, argv, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 60000;
  const killGraceMs = (opts && typeof opts.killGraceMs === 'number') ? opts.killGraceMs : 5000;
  const killTree = (opts && typeof opts.killTree === 'function') ? opts.killTree : verifyKillTree;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, argv, { cwd: opts.cwd, env: buildVerifyTestEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) { resolve({ status: null, timedOut: false, stdout: '', stderr: String(e && e.message) }); return; }
    let stdout = ''; let stderr = ''; let timedOut = false; let settled = false;
    const CAP = 65536;
    const appendCapped = (cur, chunk) => {
      const text = String(chunk || '');
      if (cur.length + text.length <= CAP) return cur + text;
      const remain = Math.max(0, CAP - cur.length - 64);
      return cur + text.slice(0, remain) + '\n[截断 ' + String(text.length - remain) + ' 字符]\n';
    };
    // 流式签名/证据扫描：appendCapped 只保头部 64KiB，>64KiB 输出尾部的零收集结果签名会被
    //   丢弃 → 零收集判定假绿。每流在 chunk 上累积布尔标志（保留 128 字符跨 chunk 边界重叠
    //   复扫，签名跨块不丢），结果对象以 sigHit/evidenceHit 携带；显示日志的 appendCapped
    //   截断行为保持不变（head 窗口语义、截断标记、有界内存均不动）。
    const sigScan = { stdout: false, stderr: false };
    const evScan = { stdout: false, stderr: false };
    const scanCarry = { stdout: '', stderr: '' };
    const streamScan = (which, chunk) => {
      const text = String(chunk || '');
      if (!text) return;
      const buf = scanCarry[which] + text;
      if (!sigScan[which] && ZERO_COLLECTED_SIG_RE.test(buf)) sigScan[which] = true;
      if (!evScan[which] && TEST_EXEC_EVIDENCE_RE.test(buf)) evScan[which] = true;
      scanCarry[which] = buf.slice(-128);
    };
    const hitFlags = () => ({ sigHit: sigScan.stdout || sigScan.stderr, evidenceHit: evScan.stdout || evScan.stderr });
    // 超时后宽限窗内不阻塞父进程退出（POSIX 下 detached 进程组已独立）；正常 close 仍由事件回收。
    try { if (typeof child.unref === 'function') child.unref(); } catch { /* 不影响 close 事件 */ }
    child.stdout.on('data', (d) => { stdout = appendCapped(stdout, d); streamScan('stdout', d); });
    child.stderr.on('data', (d) => { stderr = appendCapped(stderr, d); streamScan('stderr', d); });
    let graceTimer = null;
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); if (graceTimer) clearTimeout(graceTimer); resolve(result); };
    const timer = setTimeout(() => {
      timedOut = true;
      const killed = killTree(child.pid);
      // 只要尚未 close，就起宽限计时器；killTree 报告成功但 close 不到时不得无界悬挂。
      if (!settled) {
        graceTimer = setTimeout(() => {
          // 宽限窗耗尽仍未 close：有界返回，结果行走既有 TIMED_OUT 分支语义（exitCode null，不伪造 PASS/FAILED）。
          try { killTree(child.pid); } catch { /* settle 后清理不阻塞返回 */ }
          // 有界返回后不再消费子进程流，避免悬挂监听器持有句柄。
          try { child.stdout.destroy(); } catch { /* 已关闭 */ }
          try { child.stderr.destroy(); } catch { /* 已关闭 */ }
          finish({ status: null, timedOut: true, stdout, stderr: stderr + (killed ? '' : '\n[verify-timeout-settle] kill-tree 未收敛，有界返回'), ...hitFlags() });
        }, killGraceMs);
      }
    }, timeoutMs);
    child.on('error', (e) => { finish({ status: null, timedOut, stdout, stderr: stderr + String(e && e.message), ...hitFlags() }); });
    child.on('close', (code) => { finish({ status: code, timedOut, stdout, stderr, ...hitFlags() }); });
  });
}
// 逐提交独立干净工作树；每次 clone --no-checkout 到独立目录，检出该 rev 后再比对锁文件哈希。
// rev 恒为 handler 固化的 40 位 OID；ref 仅作结果行显示字段（回显原引用，不参与检出）。
async function runVerifyOne({ rev, ref, workspace, verifyRoot, testExe, testArgs, depMode, hostHash, retainLogs, runner }) {
  const started = Date.now();
  const dir = fs.mkdtempSync(path.join(verifyRoot, 'run-'));
  const withRef = (row) => (typeof ref === 'string' && ref ? { ...row, ref } : row);
  let cloneOk = false;
  try {
    const clone = spawnSync('git', ['-c', 'core.quotePath=false', 'clone', '--local', '--shared', '--no-checkout', workspace, dir], { encoding: 'utf8', env: sanitizedGitEnv() });
    if (clone.status !== 0) throw new Error('clone 失败：' + String(clone.stderr).slice(0, 120));
    cloneOk = true;
    const co = spawnSync('git', ['-c', 'core.quotePath=false', 'checkout', '--detach', '--quiet', '--force', rev], { cwd: dir, encoding: 'utf8', env: sanitizedGitEnv() });
    if (co.status !== 0) return withRef({ rev, lockfileMatch: true, exitCode: co.status, failedSummary: 'CHECKOUT_FAILED:' + String(co.stderr).slice(0, 60), durationMs: Date.now() - started });
    // 检出后再比对锁文件哈希（link_strict：漂移即阻断本提交，不跑测试）。
    const lockfileMatch = depMode !== 'link_strict' || verifyLockfileHash(dir) === hostHash;
    if (!lockfileMatch) return withRef({ rev, lockfileMatch: false, exitCode: null, failedSummary: 'LOCKFILE_DRIFT_BLOCKED', durationMs: Date.now() - started });
    const dep = prepareVerifyDeps(workspace, dir);
    if (!dep.ok) return withRef({ rev, lockfileMatch: true, exitCode: null, failedSummary: 'DEP_PREPARE_FAILED:' + String(dep.reason).slice(0, 60), durationMs: Date.now() - started });
    // npm/pnpm 运行器要求检出树在场 scripts.test——脚本缺失时「未跑测试」不得记 PASS；
    //   缺失走 NO_TESTS_COLLECTED 专道（allPass 判定 === 'PASS' 自动不通过），不 spawn。
    // --prefix=<rel> 时预检读目标包 package.json（monorepo 根无 scripts.test 而目标包有时
    //   不得假红阻断）；目标包 package.json 缺失回落根包（pnpm workspace 兼容）。
    if (runner === 'npm test' || runner === 'pnpm test') {
      const pkgDir = resolveVerifyPkgDir(dir, testArgs);
      const readTestScript = (d) => {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
          return !!(pkg && pkg.scripts && typeof pkg.scripts.test === 'string' && pkg.scripts.test.trim() !== '');
        } catch { return false; }
      };
      let hasTestScript = readTestScript(pkgDir);
      if (!hasTestScript && pkgDir !== dir) hasTestScript = readTestScript(dir);
      if (!hasTestScript) return withRef({ rev, lockfileMatch: true, exitCode: null, failedSummary: 'NO_TESTS_COLLECTED', durationMs: Date.now() - started });
    }
    const tr = await runTestDetached(testExe, testArgs, { cwd: dir, timeoutMs: 60000 });
    // 零测试收集形态不判 PASS：运行器 exit 0 但收集为空（"no test files" 系签名，含 unittest
    //   `Ran 0 tests`）时，闭环证据是假绿；结果行走 NO_TESTS_COLLECTED 专道（allPass 判定
    //   === 'PASS'，自动不通过）。
    // 判定须同时满足两条（去单一正则误判的两向缺陷）：
    //   ① 签名命中——流式扫描标志（tr.sigHit，跨 chunk 与 >64KiB 截断安全）优先，头部缓冲正则兜底；
    //   ② 输出中无任何测试执行证据（tr.evidenceHit / 缓冲正则）——混合多包运行（含 ok 包＋零收集包）
    //      不得假红。
    const mergedOut = String(tr.stdout || '') + '\n' + String(tr.stderr || '');
    const zeroSigHit = tr.sigHit === true || ZERO_COLLECTED_SIG_RE.test(mergedOut);
    const execEvidenceHit = tr.evidenceHit === true || TEST_EXEC_EVIDENCE_RE.test(mergedOut);
    const zeroCollected = !tr.timedOut && tr.status === 0 && zeroSigHit && !execEvidenceHit;
    const summary = tr.timedOut ? 'TIMED_OUT'
      : zeroCollected ? 'NO_TESTS_COLLECTED'
      : tr.status === 0 ? 'PASS'
      : String(tr.stdout || '').split(/\r?\n/).filter((l) => /\bFAIL\b|AssertionError|failed\b/.test(l)).slice(-3).join(' | ').slice(0, 120) || String(tr.stderr || '').slice(0, 120) || 'FAILED';
    let logPath = null;
    let logFailed = false;
    if (retainLogs) {
      const logDir = path.join(verifyRoot, 'logs');
      try {
        fs.mkdirSync(logDir, { recursive: true });
        const stamp = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
        const logFile = path.join(logDir, rev.replace(/[^0-9a-fA-F]/g, '').slice(0, 12) + '-' + stamp + '.log');
        fs.writeFileSync(logFile, String(tr.stdout || '') + '\n--- stderr ---\n' + String(tr.stderr || ''), 'utf8');
        logPath = logFile;
      } catch { logFailed = true; }
    }
    const row = buildVerifyResultRow(withRef({ rev, lockfileMatch: true, exitCode: tr.status, failedSummary: summary, durationMs: Date.now() - started }), retainLogs, logPath);
    // 日志设施故障走独立字段：failedSummary 保持测试结果语义（裁决判定 `=== 'PASS'` 不被污染）。
    if (logFailed) row.logWriteFailed = true;
    return row;
  } catch (err) {
    return withRef({ rev, lockfileMatch: false, exitCode: null, failedSummary: 'VERIFY_SETUP_FAILED:' + String(err.message).slice(0, 80), durationMs: Date.now() - started });
  } finally {
    try { if (cloneOk) spawnSync('git', ['-c', 'core.quotePath=false', 'gc'], { cwd: dir, stdio: 'ignore', env: sanitizedGitEnv() }); } catch { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
  }
}

function startServer() {
  const handleLine = async (line) => {
    if (!line.trim()) return;
  let msgId = null;
  try {
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (id !== undefined) msgId = id;

    // 1. 初始化握手
    if (method === 'initialize') {
      if (PROBE_FLAG_ON) _lastInitializeClientInfo = params && params.clientInfo ? params.clientInfo : null;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'plan-governor', version: '6.3.0' }
        }
      });
      return;
    }

    if (method === 'notifications/initialized') return;

    // 2. 暴露受控治理工具（exec 为唯一实执行工具；三写工具已移除；产物读工具已移除）
    if (method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'exec_guarded_command',
              description: `【统一受控终端执行通道】在《命令边界总表》与本实例角色（env MCP_ROLE=${ROLE}）约束下安全执行终端命令。main 实例一律按最严档（plan）执法；结构闸/黑名单/禁入恒先于模式；subagent 实例恒定最严（灰区静默 deny）。绝不弹窗。Windows 下自动分流 Git Bash / pwsh（含 PortableGit 自动探测与降级可见化）。`,
              inputSchema: {
                type: 'object',
                properties: {
                  command: {
                    type: 'string',
                    description: '单行平铺的待执行命令。例如: "git diff HEAD~1", "pytest tests/ -v"'
                  },
                  workdir: {
                    type: 'string',
                    description: '执行目标目录，可选。默认为工作区根目录；path.relative 判定锁回工作区，越权拒绝。'
                  },
                  timeoutSeconds: {
                    type: 'number',
                    description: '最大等待超时秒数，默认 60 秒，clamp [1, 600]。'
                  }
                },
                required: ['command']
              }
            },
            {
              name: 'exec_sandboxed_command',
              description: ROLE === 'subagent'
                ? '【临时实验环境·不可用】subagent 实例不得调用沙箱执行通道。'
                : '【临时实验环境执行通道（T 盘沙箱）】在独立的虚拟 T: 盘（物理路径 ~/.config/kilo/virtual-t/）中真实执行高危命令（支持 node -e、rm、mv、npm install 等在主通道被禁的操作）。目的=工作区防误伤，不承诺对抗性内核隔离。共三道护栏：路径护栏（拦跨出 T 盘的路径与 .. 上跳）、展开构造结构闸（命令含 $ 或反引号即整体拒绝，故盘内实验不得使用变量展开与命令替换）、销毁护栏（subst <盘符>、diskpart、format <盘符>:、盘根递归删除即拒）。执行前自动确保 T: 盘映射与使用说明就绪。',
              inputSchema: {
                type: 'object',
                properties: {
                  command: {
                    type: 'string',
                    description: '待在 T: 盘中真实执行的命令（支持复合命令与高危写操作；不得含 $ 或反引号——展开构造会被结构闸整体拒绝）。'
                  },
                  timeoutSeconds: {
                    type: 'number',
                    description: '最大等待超时秒数，默认 60 秒，clamp [1, 600]。'
                  }
                },
                required: ['command']
              }
            },
            {
              name: 'copy_into_sandbox',
              description: ROLE === 'subagent'
                ? '【临时实验环境·不可用】subagent 实例不得调用沙箱复制通道。'
                : '【临时实验环境·受控复制通道】把主工作区内的指定文件/目录复制到虚拟 T: 盘（物理 ~/.config/kilo/virtual-t/）后再在盘内用 exec_sandboxed_command 操作。为什么需要它：沙箱路径护栏禁止命令字面量引用 T: 以外的绝对路径，故 cp -r 无法直接跨盘复制；本通道在 MCP 进程内完成复制，源路径先经"工作区锁回"判定（越权即拒），目标恒在 T 盘内。同步复制，大目录会阻塞 MCP 通道，请按需复制。',
              inputSchema: {
                type: 'object',
                properties: {
                  paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '待复制的文件/目录路径数组，相对工作区根目录；目录递归复制。'
                  },
                  dest: {
                    type: 'string',
                    description: 'T 盘内目标子目录名，可选。非法值含 ..、绝对路径、盘符、Windows 保留名、段尾点一律拒绝。'
                  }
                },
                required: ['paths']
              }
            },
            {
              name: 'lease_acquire',
              description: ROLE === 'subagent'
                 ? '【租约取得·完全封装】原子完成「全局 guard 内目标租约 CAS + 首行四字段」，服务端强制租约协议。其他目标租约仅作为 `peer_leases` advisory 回显、不阻断派发；同目标只要 `LEASE:` 存在即 `HELD_BY_OTHER`，调用方应换新的目标文件；`RELEASED:` 可重取，损坏行 `CORRUPT_LEASE` fail-closed。租约为占用登记而非路障：未释放的租约不阻塞任何新租约派发，只表明该文件不得再派给新对话；租约无需判活、无需人工清理（持锁会话存活与否均无清理价值），已释放租约同样无后续使用价值；目标路径不可换时，直接另派新子代理携新租约用新文件。入参 targetId（确定性命名 <targetId>[.<role>].lease.md，允许 review/ 与 pr-review/ 子目录但禁 .. 穿越），role 可选，sessionEntropy 可选（缺省服务端 crypto 随机熵，禁固定字面量）。返回 JSON：acquired + reason(CREATED/REHELD_SELF/RECOVERED_RELEASED/HELD_BY_OTHER/CORRUPT_LEASE) + sid/holder_lease/peer_leases。仅 .kilo/plans/ 面，guard→target 固定锁序，回执前释放两层锁。'
                 : '【租约取得·完全封装】主会话派发 Reviewer 前调此工具原子取得租约。其他目标租约仅作为 `peer_leases` advisory 回显、不阻断派发；同目标只要 `LEASE:` 存在即 `HELD_BY_OTHER`，调用方应换新的目标文件；`RELEASED:` 可重取，损坏行 `CORRUPT_LEASE` fail-closed。租约为占用登记而非路障：未释放租约不阻塞新租约派发，只表明该文件不得再派给新对话；无需判活、无需人工清理；路径不可换时另派新子代理携新租约用新文件。返回 acquired/reason/sid/holder_lease/peer_leases。',
              inputSchema: {
                type: 'object',
                properties: {
                  targetId: { type: 'string', description: '租约目标标识，生成 .kilo/plans/<targetId>[.<role>].lease.md' },
                  role: { type: 'string', description: '可选，同目标多角色区分，写入文件名与首行第二字段' },
                  sessionEntropy: { type: 'string', description: '可选，缺省服务端随机生成；禁固定字面量' }
                },
                required: ['targetId']
              }
            },
            {
              name: 'lease_release',
              description: ROLE === 'subagent'
                  ? '【租约释放·完全封装】本会话持锁下整行 CAS 首行 LEASE:→RELEASED:（其余三字段逐字不动），与 acquire 共享全局 guard 并固定 guard→target 锁序。返回 released + reason(RELEASED/NOT_OWNER/ALREADY_RELEASED/NO_LEASE/CORRUPT_LEASE)。'
                   : '【租约释放·完全封装】产物回读通过后调此工具释放租约；服务端在同一全局 guard 内做整行 CAS 与 sid 归属校验，改变全局 guard 活跃集合。NOT_OWNER/NO_LEASE 不抛错、早退回报。',
              inputSchema: {
                type: 'object',
                properties: {
                  targetId: { type: 'string', description: '与 acquire 同的目标标识' },
                  role: { type: 'string', description: '可选，与 acquire 同' },
                  sessionEntropy: { type: 'string', description: '本会话 sid，须与现存 LEASE 首行第四字段逐字相符方释放' }
                },
                required: ['targetId']
              }
            },
            {
              name: 'ledger_scan',
              description: ROLE === 'subagent'
                ? '【台账扫描·只读】服务端固定只读 git 子命令（数组参数、无 shell 解析、恒加 --no-ext-diff --no-textconv、-c core.quotePath=false）扫描过程台账注记。mode∈fine/coarse/full（缺省 fine，仅 diff hunk 新增行 + 未跟踪文件）；scope 限工作区内；domainWords 数组把同形合法领域词由 high 降 low。返回结构化 hits[]、counts{}、状态指纹与 LEDGER_RECEIPT。纯只读、不改文件、不自动清理；内置分级为建议置信非终裁。'
                : '【台账扫描·只读】主会话/Reviewer 交付前调此工具取变更面台账命中结构化清单，取代手工 git grep。mode/scope/domainWords 同 subagent 档口径；支持 single/cumulative、resolved BASE_REF 与 LEDGER_RECEIPT。',
              inputSchema: {
                type: 'object',
                properties: {
                  reviewMode: { type: 'string', description: 'single（仅工作区）或 cumulative（resolved base 至工作区）' },
                  mode: { type: 'string', description: 'fine(默认,仅新增行+未跟踪)/coarse(变更文件全文)/full(全仓)' },
                  baseRef: { type: 'string', description: 'cumulative 必填；single 不得携带' },
                  scopeDirs: { type: 'array', items: { type: 'string' }, description: '工作区内相对范围列表；为空表示全仓' },
                  scope: { type: 'string', description: '兼容旧单范围参数；scopeDirs 在场时忽略' },
                  domainWords: { type: 'array', items: { type: 'string' }, description: '可选，本仓合法领域词；命中同形者由 high 降 low 交人裁决' },
                  selfReferenceMode: { type: 'string', enum: ['external', 'tool-suite'], description: '缺省 external；tool-suite 仅在计划与派发头显式锁定时排除扫描器/规范源自引用路径' },
                  planPath: { type: 'string', description: '可选，计划相对路径，纳入回执参数' },
                  planSha256: { type: 'string', description: '可选，计划内容 SHA-256，纳入回执参数' },
                  reportPath: { type: 'string', description: '可选，报告相对路径，纳入回执参数' }
                },
                required: []
              }
            },
            {
              name: 'append_scoped_file',
              description: ROLE === 'subagent'
                ? '【受控追加·增量落盘原语】对 .kilo/plans/ 下既有 .md 持同目录 O_EXCL 锁原子追加，免"每节先 read 全文取锚"开销。expectSentinel=true 时把末行 <!-- LANDER:CONTINUE:* --> 哨兵替换为 content+新哨兵；false 时追加到文件末。可选 expectedSentinelId 声明正文准备所依据的当前尾标识（末行 LANDER id），服务端持锁后核对、不符即拒 STALE_TAIL_ID。目标须已存在（先 write_scoped_file 建骨架）、无哨兵而 expectSentinel=true 即拒 NO_SENTINEL。仅 .md、路径锁同 write_scoped_file。'
                : '【受控追加·增量落盘原语】主会话计划分段落笔时调此工具逐节续写，消费 write_scoped_file(createOnly) 撞半成品回执的 `[RESUMABLE] RESUME_PATH=` 路径；取锁与 write/edit 同名互斥且先取锁再读正文（锁后读，杜绝并发丢更新）。expectSentinel=true 时把末行独立整行 `<!-- LANDER:CONTINUE:* -->` 哨兵（与 createOnly 共用非空标识正则）替换为 content+可选新哨兵；false 时追加到文件末。可选 expectedSentinelId 声明正文准备所依据的当前尾标识（末行 LANDER id），服务端持锁后核对、不符即拒 STALE_TAIL_ID。落盘走同目录 temp+rename 原子替换，失败旧目标不变。末段收尾用 edit_scoped_file 清哨兵或本工具 expectSentinel 末次替换。',
              inputSchema: {
                type: 'object',
                properties: {
                  filename: { type: 'string', description: '.kilo/plans/ 下既有 .md 相对路径' },
                  content: { type: 'string', description: '本段正文（含尾部哨兵行，由调用方决定续写是否未完）' },
                  expectSentinel: { type: 'boolean', description: '缺省 true：替换末行 LANDER 哨兵为 content+新哨兵；false：纯追加文件末' },
                  expectedSentinelId: { type: 'string', description: '可选：续写请求准备正文时依据的当前尾标识（末行 LANDER id）；在场时服务端持锁后核对，不符即拒（STALE_TAIL_ID，提示回读尾部后按新尾重备正文）' },
                  leaseSid: { type: 'string', description: '可选：当前会话租约 sid（host 未注入 _meta 时的可测信号）；与 _meta.lease_sid/session_id 共用持有人校验' },
                  sessionEntropy: { type: 'string', description: '可选：会话熵；用于显式声明当前持有人身份，不写审计日志' }
                },
                required: ['filename', 'content']
              }
            },
            {
              name: 'write_scoped_file',
              description: (WRITE_MODE === 'all'
                ? '【受控写·实例身份档】本实例受控写模式=部署期 MCP_WRITE_MODE=all：凡达本实例的调用即按实例角色放行受控写（主实例=计划主笔面，子实例=复审报告面），无需 _meta 自声明；路径锁不放宽——仅 .kilo/plans/ 下 .md（主实例写面＝根级计划与 test-evidence/，review/、pr-review/ 复审报告面拒绝——报告必须由子实例落盘，防代写终审报告；子实例仅限 review/、pr-review/ 复审报告面，写 test-evidence/ 或根目录被拒，且子实例面闸对目录组件逐一 lstat 拒符号链接/junction），拒 `..`、绝对路径、盘符、非 `.md`，≤256KB；符号链接检查与 O_EXCL 锁互斥与 sub 档完全同码同锁。'
                : ROLE === 'subagent'
                ? '【受控写·复审报告面】subagent 实例在 sub 档可写 .kilo/plans/ 下 review/ 与 pr-review/ 复审报告面（须 _meta.runtime_scope=subagent 且匹配 _meta.report_path 或持有本会话活跃 LEASE）；根级主计划与 test-evidence/ 服务端拒绝。'
                : '【受控写·zcode 子代理专用】仅在 .kilo/plans/ 下写 .md 产物（计划/证据）。仅 runtime_scope=subagent 且服务端实例角色为 main 放行；路径锁 `.kilo/plans/`（含 `test-evidence/` 子目录；`review/`、`pr-review/` 复审报告面两档同拒 main-report-surface-denied——报告必须由 subagent 实例落盘），拒 `..`、绝对路径、盘符、非 `.md`，≤256KB。主代理与未知调用方一律拒绝。新建文件按默认权限创建（新建场景无既有权限可继承）；如需保留既有权限位请改用 edit_scoped_file。写入全程持与 edit_scoped_file 同名的同目录 O_EXCL 锁文件互斥（陈旧崩溃残留锁自愈回收，Atomics.wait 零 CPU 退避，取得超时以 isError 拒绝并审计）。') + ' createOnly（可选布尔，缺省 false）：租约独占创建——为 true 时目标已存在即拒（回执含 `lease-target-exists`）；撞含末行独立整行 LANDER 哨兵的半成品则回执 `[RESUMABLE] RESUME_PATH=<canonical rel>` 引导对该路径调 append_scoped_file 续写，不覆盖；缺省维持覆盖写（同目录 temp+rename 原子替换，失败旧目标不变）。 若误用已移除的 write_plan/write_review_report/write_pr_review_report 名（现均不存在），正确通道即本工具。',
              inputSchema: {
                type: 'object',
                properties: {
                  filename: { type: 'string', description: '.kilo/plans/ 下的相对 .md 路径，如 YYYYMMDD-<英文主题>.md 或 review/xxx-review.md' },
                  content: { type: 'string', description: 'Markdown 正文' },
                  createOnly: { type: 'boolean', description: '租约独占创建：true 时目标已存在即拒（回执含 lease-target-exists）；缺省 false 维持覆盖写' },
                  leaseSid: { type: 'string', description: '可选：当前会话租约 sid（host 未注入 _meta 时的可测信号）；与 _meta.lease_sid/session_id 共用持有人校验' },
                  sessionEntropy: { type: 'string', description: '可选：会话熵；用于显式声明当前持有人身份，不写审计日志' }
                },
                required: ['filename', 'content']
              }
            },
            {
              name: 'edit_scoped_file',
              description: WRITE_MODE === 'all'
                ? '【受控编辑·实例身份档】受控写模式同上（all 档）：达本实例即按实例身份放行对 .kilo/plans/ 下既有 .md 的精确串替换（主实例写面＝根级计划与 test-evidence/，review/、pr-review/ 复审报告面拒绝；子实例仅限 review/、pr-review/ 复审报告面，目录组件经 lstat 拒符号链接/junction）；oldString 逐字命中 expectedCount 次才放行的计数闸、路径锁、符号链接校验、O_EXCL 锁互斥与 sub 档完全同码同锁，零放宽。'
                : ROLE === 'subagent'
                ? '【受控编辑·复审报告面】subagent 实例在 sub 档可编辑 review/ 与 pr-review/ 复审报告面（须匹配 _meta.report_path 或持有本会话活跃 LEASE 且 oldString 逐字命中 expectedCount 次）；根级主计划与 test-evidence/ 服务端拒绝。'
                : '【受控编辑·zcode 子代理专用】对 .kilo/plans/ 下已存在 .md 做精确串替换（oldString 逐字命中 expectedCount 次才放行，缺省 1；计数不符即拒并报实际计数）。仅 runtime_scope=subagent 且服务端实例角色为 main 放行；路径锁与符号链接校验同 write_scoped_file；新建文件请用 write_scoped_file。主代理与未知调用方一律拒绝。编辑既有文件时尽力保留其权限位（不跟随符号链接读取，读取失败回退默认写行为），与 write_scoped_file 新建文件的默认权限为有意差异；读-改-写全程持同目录 O_EXCL 锁文件互斥，取得超时以 isError 拒绝并审计。',
              inputSchema: {
                type: 'object',
                properties: {
                  filename: { type: 'string', description: '.kilo/plans/ 下的相对 .md 路径（必须已存在）' },
                  oldString: { type: 'string', description: '被替换的逐字原文（必须与文件内容精确匹配）' },
                  newString: { type: 'string', description: '替换后的新文本' },
                  expectedCount: { type: 'integer', description: 'oldString 预期出现次数，缺省 1' },
                  leaseSid: { type: 'string', description: '可选：当前会话租约 sid（host 未注入 _meta 时的可测信号）；与 _meta.lease_sid/session_id 共用持有人校验' },
                  sessionEntropy: { type: 'string', description: '可选：会话熵；用于显式声明当前持有人身份，不写审计日志' }
                },
                required: ['filename', 'oldString', 'newString']
              }
            },
            {
              name: 'verify_commit_closure',
              description: ROLE === 'subagent'
                ? '【提交闭环验证·子代理】多提交/基线区间逐提交闭环与基线红归因必须用本工具；单提交未提交现场（含 staged/untracked）禁止用本工具，请用 exec_guarded_command。仅固定 argv 内部 git clone/checkout/clean，用户字符串不进 privileged argv；testCommand 仅测试运行器入口。测试进程仅继承白名单净化环境（VERIFY_TEST_ENV_ALLOW 单源，MCP_*/令牌类变量一律剥离）、cwd 为独立克隆工作树；准入语义不变。'
                : '【提交闭环验证·主实例】MODE=cumulative、branch-surgery、<BASE_REF>..HEAD 多提交逐提交闭环与基线红归因必须用本工具；单提交未提交现场（含 staged/untracked）禁止用本工具并指向 exec_guarded_command。不开放 rm/node -e/任意 shell，不支持 envOverrides；单提交/未提交现场在行为上拒绝。测试进程仅继承白名单净化环境（VERIFY_TEST_ENV_ALLOW 单源，MCP_*/令牌类变量一律剥离）、cwd 为独立克隆工作树；准入语义不变。',
              inputSchema: {
                type: 'object',
                properties: {
                  revs: { type: 'array', items: { type: 'string' }, description: '待验证提交 rev 列表（≤15，与 range 互斥）' },
                  range: { type: 'string', description: '提交区间 <old>..<tip>（与 revs 互斥）' },
                  baseRef: { type: 'string', description: '可选基线引用；缺失以区间起点为基线' },
                  testCommand: { type: 'string', description: '测试运行器入口（npm test* / pnpm test* / pytest* 等），先过 auditCommand 与 VERIFY_TEST_KEYS；被验仓库配置须可信，插件/配置/外部工具加载旗标（pytest -p/-c/--rootdir/-o、jest/vitest --config、go test -toolexec/--toolexec/-exec/--exec、cargo test --config/-Z 等）被拒' },
                  depMode: { type: 'string', enum: ['link_strict', 'isolated_install', 'reuse'], description: '依赖模式；link_strict 下 lockfile 漂移阻断，isolated_install 显式拒绝' },
                  retainLogs: { type: 'boolean', description: '缺省 false；true 时结果附 logPath' }
                },
                required: ['testCommand']
              }
            },
            ...(PROBE_FLAG_ON ? [{
              name: 'debug_identity_echo',
              description: '【临时身份探针·实验后移除】仅当启动环境 MCP_IDENTITY_PROBE=1 时注册。零副作用：不落盘/不执行/不外发；回显服务端内存身份上下文（role/envMcpRole/workspace/clientInfo/meta/transport/timestamp），用于探明宿主主/子代理 MCP 调用面可区分信号。',
              inputSchema: { type: 'object', properties: {} }
            }] : [])
          ].filter((tool) => ROLE !== 'subagent' || !SUBAGENT_RETIRED_TOOLS.has(tool.name))
        }
      });
      return;
    }

    // 3. 执行工具分发
    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};

      // 工具 1: 受控终端执行

      if (toolName === 'exec_guarded_command') {
        const rawCmd = (args.command || '').trim();

        const wd = safeWorkdir(args.workdir);
        if (!wd.ok) {
          send({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: wd.reason }] }
          });
          return;
        }

        const auditStartedAt = Date.now();
        const audit = auditCommand(rawCmd, wd.cwd);
        if (!audit.ok) {
          appendAuditRecord({
            event: 'audit_verdict',
            command: rawCmd,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: deriveGateType(audit.reason),
            reason: audit.reason || null,
            timestamp: new Date(auditStartedAt).toISOString(),
            durationMs: Date.now() - auditStartedAt,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: audit.reason }] }
          });
          return;
        }

        const secs = Number(args.timeoutSeconds) || 60;
        const timeoutMs = Math.min(600, Math.max(1, secs)) * 1000;
        const shellInfo = resolveShellForCommand(audit.isPwshCmdlet, rawCmd);
        if (shellInfo.denied) {
          appendAuditRecord({
            event: 'audit_verdict',
            command: rawCmd,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'deny',
            reason: shellInfo.denied,
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '[bash-syntax-deny] ' + shellInfo.denied }] }
          });
          return;
        }
        const selectedShell = shellInfo.shell;
        const displayShell = shellInfo.displayShell;

        // 白名单放行的 git diff/log/show 追加 --no-ext-diff --no-textconv，封死
        //   .gitattributes diff=xxx / textconv 驱动的隐式派生通道；裁决仍对原始命令进行。
        const guardedCmd = hardenGitDiffCommand(rawCmd);

        // 视图一致性闸（fail-closed）：按段独立判定。不以"整串是否被加固过"为前提——
        //   混合管道中一段加固成功，不能成为另一引号段裸奔的豁免理由。
        if (hardenViewDiverges(rawCmd)) {
          const divergeReason = '[结构闸拦截] 命令 \'' + rawCmd.slice(0, 40) + '\' 的命令名词被引号包裹（如 \'git\' diff / git "diff"）：白名单在去引号视图上放行，而 --no-ext-diff --no-textconv 无处回填，.gitattributes 的 diff=/textconv 隐式派生通道会因此重开，故拒绝执行。请去掉命令名词上的引号后重试。';
          appendAuditRecord({
            event: 'audit_verdict',
            command: rawCmd,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'git_derive_guard',
            reason: divergeReason,
            timestamp: new Date(auditStartedAt).toISOString(),
            durationMs: Date.now() - auditStartedAt,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: divergeReason }] }
          });
          return;
        }

        // 测试运行器入口命令（与 verify_commit_closure 同一规则表）：子进程 env 复用
        //   buildVerifyTestEnv() 白名单净化（MCP_*/令牌类变量一律剥离，与 runTestDetached 同口径）；
        //   普通受控命令不注入 env、行为零变化。
        // 分段判定（auditCommand 同源 splitTopLevelPipe + testRunnerOf 单源）：`git status | npm test`
        //   之类管道经纯白名单管道放行，但整串不以测试键开头——旧整串前缀判定会漏注入，测试阶段
        //   子进程继承完整宿主 env（含 MCP_*/令牌）。任一段命中测试键即注入净化 env；
        //   普通只读管道各段均不命中 → 行为零变化。
        // 段视图与 audit 放行基底同一管线（lowercase → quoteMask → dequote → fd 重定向掩码 → trim）：
        //   白名单在去引号小写视图上放行命令名词被引号包裹（"npm" test）或大小写混合（NPM test）
        //   的段，注入判定若锚原始段就会在同一批形态上漏注入——判定面必须与放行面一致。
        const testSegView = (s) => {
          const low = String(s || '').toLowerCase();
          const masked = quoteMask(low);
          return dequote(masked === null ? low : masked).replace(/\s*\d?>&\d/g, ' ').trim();
        };
        const isTestRunnerCmd = splitTopLevelPipe(rawCmd).some((s) => testRunnerOf(testSegView(s)));
        // stdin EOF 收口：exec() 默认子进程 stdin 是未关闭管道；读 stdin 的命令（裸 git shortlog /
        //   cat / rg 无路径形态等）会一路阻塞至 timeout 被强杀（实测烧满 timeoutSeconds，且回执
        //   是普通 result 无 isError——「只慢不红」）。立即 end() 造即时 EOF；EPIPE 防护兜住子进程
        //   极快退出。命令内部管道/重定向由 shell 子进程自行处理，不依赖父进程 stdin，故零功能回归。
        const guardedChild = exec(guardedCmd, { cwd: wd.cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 * 4, shell: selectedShell, ...(isTestRunnerCmd ? { env: buildVerifyTestEnv() } : {}) }, (error, stdout, stderr) => {
          const exitCode = error ? (error.code !== undefined ? error.code : 1) : 0;
          appendAuditRecord({
            event: 'exec_result',
            command: guardedCmd,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: true,
            gateType: 'allow',
            isPwshCmdlet: !!audit.isPwshCmdlet,
            dispatchedShell: displayShell,
            exitCode,
            durationMs: Date.now() - auditStartedAt,
            stdoutBytes: stdout.length,
            stderrBytes: stderr.length,
            stdoutHead: stdout.slice(0, 400),
            timestamp: new Date(auditStartedAt).toISOString(),
          });
          const maxChars = 10000;
          const cleanStdout = stdout.length > maxChars
            ? stdout.slice(0, 3000) + `\n\n...[截断 ${stdout.length - 6000} 字符]...\n\n` + stdout.slice(-3000)
            : stdout;

          const report = [
            `【受控终端执行回报】`,
            `执行命令: ${guardedCmd}`,
            `实例角色: ${ROLE}`,
            `调度 Shell: ${displayShell}`,
            `退出代码: ${exitCode} (${exitCode === 0 ? 'SUCCESS' : 'FAILED'})`,
            `--- [STDOUT] ---`,
            cleanStdout || '(无输出)',
            stderr ? `--- [STDERR] ---\n${stderr}` : ''
          ].filter(Boolean).join('\n');

          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: report }] }
          });
        });
        if (guardedChild && guardedChild.stdin) {
          guardedChild.stdin.on('error', () => { /* 子进程极快退出时 EPIPE/ERR_STREAM_DESTROYED 忽略 */ });
          guardedChild.stdin.end();
        }
        return;
      }

      // 临时实验环境旁路: 仅 main 实例；进程内直调沙箱内核原语（零 HTTP 依赖，WebUI 离线亦可用）
      if (toolName === 'exec_sandboxed_command' && ROLE === 'main') {
        if (!sandboxCallerAllowed(args)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[临时环境·调用方未授权] 本实例要求显式声明调用方身份（args.caller），未声明或非白名单调用方一律拒绝。' }] } });
          return;
        }
        sandboxExec(String(args.command || ''), { timeout_seconds: args.timeoutSeconds }).then((data) => {
          if (!data.ok) {
            send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `[临时环境·执行拦截] ${data.error || '护栏拦截'}` }] } });
            return;
          }
          const head = [
            `【T:\\ 虚拟盘沙箱执行回报】`,
            `执行命令: ${args.command}`,
            `执行位置: ${data.targetCwd || 'T:\\'}`,
            `退出代码: ${data.exitCode} (${data.exitCode === 0 ? 'SUCCESS' : 'FAILED'})`,
            `耗时: ${data.durationMs}ms`,
            `--- [STDOUT] ---`,
            String(data.stdout || '(无输出)').slice(0, 10000),
            data.stderr ? `--- [STDERR] ---\n${String(data.stderr).slice(0, 4000)}` : ''
          ].filter(Boolean).join('\n');
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: head }] } });
        }).catch((err) => {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `[临时环境·执行失败] ${err.message}` }] } });
        });
        return;
      }

      // 沙箱受控复制通道: 仅 main 实例；门禁先于任何 IO 与参数解析
      if (toolName === 'copy_into_sandbox' && ROLE === 'main') {
        if (!sandboxCallerAllowed(args)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[临时环境·调用方未授权] 本实例要求显式声明调用方身份（args.caller），未声明或非白名单调用方一律拒绝。' }] } });
          return;
        }
        const r = sandboxCopyInto(args.paths, args.dest);
        if (r.ok) {
          const lines = [
            '【T:\\ 受控复制回报】',
            `目标根: ${r.destRoot}`,
            ...r.copied.map((c) => `已复制: ${c}`),
            '（提示：exec_sandboxed_command 可直接引用上述路径或相对路径。）'
          ].join('\n');
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: lines }] } });
        } else {
          const lines = [
            '【T:\\ 受控复制失败】',
            ...r.errors.map((e) => `- ${e.path}: ${e.reason}`)
          ].join('\n');
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: lines }] } });
        }
        return;
      }

      // 受控写工具: 仅 zcode 子代理（runtime_scope=subagent）可写 .kilo/plans/ 下 .md
      if (toolName === 'write_scoped_file') {
        // sub 档首闸：调用方身份信号 runtime_scope 须为 subagent（宿主注入，位于 params._meta）；
        //   实例角色 main（计划主笔代理）与 subagent（复审代理）均在此放行，后者由下方
        //   `ROLE === 'subagent'` 复审面闸在服务端把写面收窄到 review/ 与 pr-review/。
        const _m = params?._meta || {};
        const scope = _m.runtime_scope || (_m['com.zcode/request-context'] && _m['com.zcode/request-context'].runtime_scope) || null;
        if (WRITE_MODE !== 'all' && scope !== 'subagent') {
          process.stderr.write(`[write_scoped_file] REJECTED mode=${WRITE_MODE} role=${ROLE} scope=${JSON.stringify(scope)}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '主代理/未知调用方不得直接写计划文件，请派 plan-writer 子代理。' }] } });
          return;
        }
        // 信任边界：scope 信号来自 params._meta.runtime_scope，由 ZCode 宿主注入
        // （宿主注入 main/subagent 两态实测在场）；ROLE 为服务端启动期
        // 模块变量、客户端不可伪造。若未来宿主把客户端可控 _meta 原样透传，scope 锚
        // 可被伪造——届时须在宿主侧收紧，server 侧双锚仅为纵深。
        const g = resolveScopedPlanTarget(args.filename);
        if (!g.ok) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: g.text }] } });
          return;
        }
        // 服务端角色写面闸（all 档与 sub 档同口径）：子实例=复审报告面，仅放行 review/ 与 pr-review/ 子目录；
        //   主实例（计划主笔面）放行范围不变。角色判定读模块级 ROLE（启动期 env，客户端不可伪造），
        //   与工具描述"主实例=计划主笔面，子实例=复审报告面"口径一致（事实单源见 README）。
        // 写面闸必须消费与目标解析同一段归一化相对路径。resolveScopedPlanTarget 已对
        //   filename 做 `\` → `/` 归一并剥离冗余 `./` 前缀，拒绝绝对/盘符/`..`；此处改用 `g.rel`，
        //   杜绝 `./review/x.md` 与 `review\x.md` 在视图与执行两侧各走一套归一化口径的旧式分叉。
        //   主实例越面闸两档同拒（见下方）；`isSubagentReviewSurfacePath`
        //   仍 fail-closed（空串/仅前缀/前缀外均 false）。
        if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) {
          process.stderr.write(`[write_scoped_file] REJECTED all-mode subagent write outside review surface: ${JSON.stringify(String(args.filename || ''))}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控写拦截] 实例身份档：子实例仅可写 review/ 与 pr-review/ 子目录（复审报告面），根目录计划主笔面属主实例写面。' }] } });
          return;
        }
        // 主实例报告面拒绝闸（镜像子实例越面闸，谓词同源 isSubagentReviewSurfacePath；两档同拒）：
        // review/ 与 pr-review/ 是 reviewer/subagent 报告面，main 实例代写＝终审报告伪造通道，拒绝。
        // 接线依据（spec/platform/zcode/manifest.json 实核）：plan-reviewer/pr-reviewer 子代理绑定
        //   subagent 实例的 write/edit/append——sub 档 main→review/ 写面无消费方，故本闸不再限定
        //   WRITE_MODE==='all'；ROLE==='subagent' 分支（上方）零改动，reviewer 经 subagent 实例
        //   写自身报告面保留。
        if (ROLE === 'main' && !mainPlanSurfaceAllowed(g)) {
          process.stderr.write(`[write_scoped_file] REJECTED main write on report surface: ${JSON.stringify(String(args.filename || ''))}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[main-report-surface-denied] 实例身份档：main 实例写面＝根级计划与 test-evidence/；review/、pr-review/ 复审报告面必须由 reviewer/subagent 实例落盘，拒绝代写或经目录链接跨面写入。' }] } });
          return;
        }
        if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控写拦截] [sub-surface-link-denied] 目标目录包含符号链接/junction，拒绝经别名跨面写入。' }] } });
          return;
        }
        if (isLeaseArtifactRel(g.rel)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[LEASE_TOOL_REQUIRED] .lease.md 仅允许 lease_acquire/lease_release 管理。' }] } });
          return;
        }
        const target = g.target;
        const withinReal = g.withinReal;
        const expectRoot = g.expectRoot;
        const content = String(args.content || '');
        if (Buffer.byteLength(content, 'utf8') > 262144) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控写拦截] 内容超 256KB。' }] } });
          return;
        }
        const lockPath = scopedLockPath(target);
        let lockFd = null;
        let lockMeta = { pid: null, time: null };
        let lockMetaWritten = false;
        // unlink 前经 releaseScopedLock 校验锁的 pid+time 标识本进程本次持锁，
        //   防止陈旧恢复竞态后路径上已是替换锁时误删他者活锁。
        const releaseLock = () => {
          if (lockFd === null) return { released: false, error: 'NO_FD' };
          const result = releaseScopedLock(lockPath, lockFd, lockMeta, lockMetaWritten);
          lockFd = null;
          return result;
        };
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const acq = acquireScopedLock(lockPath);
          if (acq.error) {
            send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控写失败] 无法创建写锁：' + acq.error }] } });
            return;
          }
          if (acq.timeout) {
            appendAuditRecord({
              event: 'scoped_write',
              command: null,
              role: ROLE,
              workspace: WORKSPACE,
              sessionId: null,
              allowed: false,
              gateType: 'scoped-write',
              reason: 'scoped-write-lock-timeout',
              timestamp: new Date().toISOString(),
              durationMs: 0,
            });
            send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-write-lock-timeout] 另一会话正持有 .kilo/plans/ 写锁（' + path.relative(WORKSPACE, lockPath) + '），' + LOCK_TIMEOUT_MS + 'ms 内未能取得，拒绝写入以免覆盖其修改；请稍后重试。' }] } });
            return;
          }
          lockFd = acq.fd;
          lockMeta = acq.meta;
          lockMetaWritten = acq.wroteMeta;
          // 建后复核：recursive 可能沿区外链接新建中间目录，创建完成后以真实路径重判一次；
          //   目标文件本身若在写入瞬间成为链接同样拒写（ENOENT 视为可创建的合法新文件）。
          //   残余窗口（本复核与 writeFileSync 之间的本机进程级抢占竞态）超出恶意仓库威胁模型，
          //   见「明确不纳入的事项」，如实声明不入码。
          const realDir = fs.realpathSync(path.dirname(target));
          if (!withinReal(realDir, expectRoot)) throw new Error('目标经符号链接越出 .kilo/plans/');
          if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) throw new Error('目标经目录符号链接/junction 越出复审报告面（写盘前复核）');
          if (ROLE === 'main' && (!mainPlanSurfaceAllowed(g) || realDirInsideReviewSurface(expectRoot, realDir))) throw new Error('[main-report-surface-denied] 目标经目录符号链接/junction 落入复审报告面（写盘前复核）');
          if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) throw new Error('[sub-surface-link-denied] 目标目录包含符号链接/junction（写盘前复核）');
          try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error('目标文件为符号链接，禁止写入'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          const bindErr = scopedBindingError(g, { _meta: _m }, args, WRITE_MODE);
          if (bindErr) throw new Error(bindErr);
          if (args.createOnly === true) {
            let exists = false;
            try { fs.lstatSync(target); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
            if (exists) {
              // Resume：撞见末行独立整行 LANDER:CONTINUE 哨兵的超时半成品 → 不覆盖、不报错，
              //   回执 RESUMABLE 引导调用方改走 append_scoped_file 续写；成品/他链仍 lease-target-exists 让位。
              let half = false;
              try {
                const txt = fs.readFileSync(target, 'utf8');
                half = hasTrailingLanderSentinel(txt);
              } catch (e) { if (e.code !== 'ENOENT') throw e; }
              if (half) {
                releaseLock();
                appendAuditRecord({ event: 'scoped_write', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'scoped-write', reason: 'resumable:' + path.relative(WORKSPACE, target), timestamp: new Date().toISOString(), durationMs: 0 });
                send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `[RESUMABLE] RESUME_PATH=${g.rel} 目标为含 LANDER 哨兵的半成品，未覆盖；请对该路径调用 append_scoped_file 续写。` }] } });
                return;
              }
              throw new Error('[lease-target-exists] 目标已存在（createOnly 独占创建被拒）：' + path.relative(WORKSPACE, target));
            }
          }
          // 权限口径：createOnly 新建按默认权限独占创建（O_EXCL 为线性化点，失败仅清理本次创建的目标）；
          //   普通 overwrite 走同目录 temp+rename 并保留既有权限位——旧目标在 rename 成功前绝不截断。
          if (args.createOnly === true) {
            writeExclusivePath(target, content);
          } else {
            let existingMode = null;
            try { existingMode = fs.lstatSync(target).mode & 0o7777; } catch (e) { if (e.code !== 'ENOENT') throw e; }
            atomicReplacePath(target, content, 'write', existingMode);
          }
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: true,
            gateType: 'scoped-write',
            reason: path.relative(WORKSPACE, target),
            bytes: Buffer.byteLength(content, 'utf8'),
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          // 时序纠偏（release-before-send）：成功回执前必须先释放锁。
          //   Windows 上 stdout 管道写经 libuv uv_try_write 可同步送达，若 send 先于
          //   releaseLock，客户端在收到「已写入」回执的瞬间 readdir 仍可能观测到锁残留
          //   （实弹复现：write 成功路 9/10 即时 readdir 见 .tmp-lock- 残留，50ms 延迟
          //   复读全部干净——释放本身正确，纯属回执与释放的观测次序缺陷）。本行与
          //   edit 成功路同型；终末 releaseLock() 保留作异常汇合点，成功路此处已置空、
          //   终末调用为幂等 no-op。
          const writeRelease = releaseLock();
          if (writeRelease && !writeRelease.released) {
            appendAuditRecord({
              event: 'scoped_write',
              command: null,
              role: ROLE,
              workspace: WORKSPACE,
              sessionId: null,
              allowed: true,
              gateType: 'scoped-write',
              reason: path.relative(WORKSPACE, target),
              bytes: Buffer.byteLength(content, 'utf8'),
              timestamp: new Date().toISOString(),
              durationMs: 0,
              releaseStatus: writeRelease,
            });
          }
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '已写入 ' + path.relative(WORKSPACE, target) + '（' + Buffer.byteLength(content, 'utf8') + ' 字节）' }] } });
        } catch (err) {
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'scoped-write',
            reason: err.message,
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          // 时序纠偏（release-before-send）：错误回执前必须先释放锁——与成功路时序纠偏同型。
          //   createOnly 拒绝等错误回执若先于释放抵达，客户端立即重试将撞上 mtime 新鲜的
          //   残留锁（不得自愈）被 scoped-write-lock-timeout 拒绝；回归锚＝regress
          //   createonly-default-overwrite-ok（无 mtime 回拨形态）、
          //   createonly-error-path-released-before-receipt 与 editrace 族三断言。
          //   审计形态与成功路 writeRelease 捕获处同型（含 ENOENT_GONE：释放竞态的正常形态也
          //   留审计痕迹，与 edit 闭包内置 scoped_lock_release 口径对齐）；但本站与成功路前提
          //   不对称——成功路 writeRelease 处 lockFd 必非空（acq.fd 赋值后无释放点直达成功 send），
          //   NO_FD 结构不可达故无排除域；本站 catch 可经 try 首行 mkdirSync（早于 lockFd 赋值）
          //   抛错进入，此时 lockFd 仍为 null，NO_FD 可达——故须与汇合点 writeErrorRelease 消费点
          //   同型加 NO_FD 排除域，避免「无锁可释放」这一非失败被记成伪失败审计（NO_FD 经
          //   try 首行 mkdirSync 早抛可达，彼时 lockFd 尚未赋值）。两消费点按路径互斥，同一失败至多一条审计（单源）。
          const writeErrorEarlyRelease = releaseLock();
          if (writeErrorEarlyRelease && !writeErrorEarlyRelease.released && writeErrorEarlyRelease.error !== 'NO_FD') {
            appendAuditRecord({
              event: 'scoped_write',
              command: null,
              role: ROLE,
              workspace: WORKSPACE,
              sessionId: null,
              allowed: false,
              gateType: 'scoped-write',
              reason: writeErrorEarlyRelease.error,
              timestamp: new Date().toISOString(),
              durationMs: 0,
              releaseStatus: writeErrorEarlyRelease,
            });
          }
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控写失败] ' + err.message }] } });
        }
        // WRITE_CONVERGE_AUDIT: 本块为 write 成功路与错误路的显式汇合点——两路 send() 后均落至
        //   此处且不加 return，属有意设计（两路各加 return 会跳过对方需要的
        //   汇合释放审计；finally 重构会把成功路 NO_FD 幂等域的旁路消费改成必经判定——均拒用，
        //   仅以本锚把有意性声明为机读事实）。
        // 释放状态审计（release-before-send 扩展）：
        //   write 路闭包不内置 scoped_lock_release 审计，释放失败（Windows EBUSY/EPERM、NOT_OWNER、
        //   ENOENT_GONE 等）须就近补记——成功路在 writeRelease 捕获处、错误路在 catch 内
        //   writeErrorEarlyRelease 捕获处（均在各自 send 之前，回执先于释放的观测次序缺陷已闭环）。
        //   两处消费点按路径互斥、各自至多一条审计；本汇合点 releaseLock() 保留作未预期路径的
        //   异常汇合，成功路与错误路至此 lockFd 均已置空 → NO_FD 幂等 no-op，经排除域不重复计
        //   审计（单源）；锁从未取得的预抛错路径亦为 NO_FD。
        // AUDIT-SLICE-BEGIN: write-error-release
        /* AUDIT-SLICE-BEGIN */
        const writeErrorRelease = releaseLock();
        if (writeErrorRelease && !writeErrorRelease.released && writeErrorRelease.error !== 'NO_FD') {
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'scoped-write',
            reason: writeErrorRelease.error,
            timestamp: new Date().toISOString(),
            durationMs: 0,
            releaseStatus: writeErrorRelease,
          });
        }
        /* AUDIT-SLICE-END */
        // AUDIT-SLICE-END: write-error-release
        return;
      }

      // 受控编辑工具: 对 .kilo/plans/ 下已存在 .md 做精确串替换（同 write 的双锚与路径锁；
      // 严禁建目录——目标必须已存在，readFileSync ENOENT 早拒保证）
      if (toolName === 'edit_scoped_file') {
        const _m = params?._meta || {};
        const scope = _m.runtime_scope || (_m['com.zcode/request-context'] && _m['com.zcode/request-context'].runtime_scope) || null;
        if (WRITE_MODE !== 'all' && scope !== 'subagent') {
          process.stderr.write(`[edit_scoped_file] REJECTED mode=${WRITE_MODE} role=${ROLE} scope=${JSON.stringify(scope)}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-no-meta] 主代理/未知调用方不得直接编辑计划文件，请派 plan-writer 子代理。' }] } });
          return;
        }
        const g = resolveScopedPlanTarget(args.filename);
        if (!g.ok) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: g.text }] } });
          return;
        }
        // 服务端角色写面闸（all 档与 sub 档同口径，与 write_scoped_file 同型）：子实例=复审报告面，
        //   仅放行 review/ 与 pr-review/ 子目录；主实例放行范围不变。
        // 同 write 路——消费 resolveScopedPlanTarget 归一后的 `g.rel`，禁止在调用点再做第二套
        //   字符串归一化（视图-执行分叉）。`g.ok === false` 已在上方早退，此处 `g.rel` 必为已归一串。
        if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) {
          process.stderr.write(`[edit_scoped_file] REJECTED all-mode subagent edit outside review surface: ${JSON.stringify(String(args.filename || ''))}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-all-mode-surface] 实例身份档：子实例仅可编辑 review/ 与 pr-review/ 子目录（复审报告面），根目录计划主笔面属主实例写面。' }] } });
          return;
        }
        // 主实例报告面拒绝闸（与 write 路同型，谓词同源；两档同拒——接线依据见 write 路闸注释：
        //   spec/platform/zcode/manifest.json 核实 reviewer 子代理均绑定 subagent 实例写工具）。
        if (ROLE === 'main' && !mainPlanSurfaceAllowed(g)) {
          process.stderr.write(`[edit_scoped_file] REJECTED main edit on report surface: ${JSON.stringify(String(args.filename || ''))}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[main-report-surface-denied] 实例身份档：main 实例编辑面＝根级计划与 test-evidence/；review/、pr-review/ 复审报告面必须由 reviewer/subagent 实例落盘，拒绝代编或经目录链接跨面写入。' }] } });
          return;
        }
        if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控编辑拦截] [sub-surface-link-denied] 目标目录包含符号链接/junction，拒绝经别名跨面写入。' }] } });
          return;
        }
        if (isLeaseArtifactRel(g.rel)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[LEASE_TOOL_REQUIRED] .lease.md 仅允许 lease_acquire/lease_release 管理。' }] } });
          return;
        }
        const oldS = String(args.oldString ?? '');
        const newS = String(args.newString ?? '');
        if (!oldS) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-empty-args] oldString 不得为空（空参拒绝）。' }] } });
          return;
        }
        if (oldS === newS) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-identical-args] oldString 不得与 newString 相同（无操作拒绝）。' }] } });
          return;
        }
        if (Buffer.byteLength(oldS, 'utf8') > 262144 || Buffer.byteLength(newS, 'utf8') > 262144) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-input-size-cap] oldString/newString 任一超 256KB。' }] } });
          return;
        }
        // 缺省仅认 undefined；JSON 无 NaN 值，JS 侧 NaN 经 JSON.stringify 序列化为 null，故 null 必须走值域拒绝而非静默缺省
        const expected = args.expectedCount === undefined ? 1 : args.expectedCount;
        if (!Number.isInteger(expected) || expected < 1) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-expected-count-domain] expectedCount 必须为正整数（缺省 1），0/负数/小数/字符串数字一律拒绝。' }] } });
          return;
        }
        // —— 跨进程文件级互斥（O_EXCL 锁文件；锁名/陈旧回收/退避的单一事实源 = 模块级
        //   scopedLockPath + isStaleScopedLock + acquireScopedLock，与 write_scoped_file 共用同一锁名）：
        //   同进程 tools/call 同步串行，但不同会话 main 实例可共享同一工作区；两实例同读同计划、
        //   各自改不同片段时双方 expectedCount 均可通过，后提交的 renameSync 会用旧快照覆盖先前
        //   修改（静默丢失更新）。持锁贯穿 读→expectedCount 校验→替换体构造→renameSync；取得失败
        //   （非 EEXIST）立刻 isError 拒绝不退避；陈旧锁（崩溃残留）由 isStaleScopedLock 按
        //   LOCK_STALE_MS + 同机 PID 判活自愈回收；活锁以 Atomics.wait 零 CPU 退避至 LOCK_TIMEOUT_MS
        //   超时 fail-closed 拒绝并审计；各退出路径经 releaseLock() 释放（先 closeSync 后 unlinkSync）。
        //   残余窗口：锁仅对遵守本协议且共享同一文件系统的同机进程互斥，跨主机/NFS 与宿主原生
        //   写工具直写不经本锁（见「明确不纳入的事项」）。
        const lockPath = scopedLockPath(g.target);
        let lockFd = null;
        let lockMeta = { pid: null, time: null };
        let lockMetaWritten = false;
        // unlink 前经 releaseScopedLock 校验锁的 pid+time 标识本进程本次持锁，
        //   防止陈旧恢复竞态后路径上已是替换锁时误删他者活锁。
        const releaseLock = () => {
          if (lockFd === null) return { released: false, error: 'NO_FD' };
          const result = releaseScopedLock(lockPath, lockFd, lockMeta, lockMetaWritten);
          lockFd = null;
          if (!result.released) {
            appendAuditRecord({
              event: 'scoped_lock_release',
              command: null,
              role: ROLE,
              workspace: WORKSPACE,
              sessionId: null,
              allowed: result.released,
              gateType: 'scoped-edit',
              reason: result.error,
              timestamp: new Date().toISOString(),
              durationMs: 0,
              releaseStatus: result,
            });
          }
          return result;
        };
        const acq = acquireScopedLock(lockPath);
        if (acq.error) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控编辑失败] 无法创建编辑锁：' + acq.error }] } });
          releaseLock();
          return;
        }
        if (acq.timeout) {
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'scoped-edit',
            reason: 'scoped-edit-lock-timeout',
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-lock-timeout] 另一会话正持有 .kilo/plans/ 编辑锁（' + path.relative(WORKSPACE, lockPath) + '），' + LOCK_TIMEOUT_MS + 'ms 内未能取得，拒绝编辑以免覆盖其修改；请稍后重试。' }] } });
          releaseLock();
          return;
        }
        lockFd = acq.fd;
        lockMeta = acq.meta;
        lockMetaWritten = acq.wroteMeta;
        // 取锁至终末整段 try/finally：finally 幂等 releaseLock()（lockFd 已空即 NO_FD no-op），
        //   异常路径不再依赖逐分支手工释放；成功路 release-before-send 时序不变（下方显式先释）。
        try {
        let text;
        try {
          text = fs.readFileSync(g.target, 'utf8');
        } catch (err) {
          const hint = err.code === 'ENOENT' ? '目标不存在，新建文件请用 write_scoped_file。' : err.message;
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-missing] ' + hint }] } });
          return;
        }
        const actual = text.split(oldS).length - 1;
        if (actual !== expected) {
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `[scoped-edit-count-guard] oldString 逐字匹配计数与 expectedCount 不符（actual=${actual}，expected=${expected}）；oldString 必须逐字取自 Read 的实际内容。` }] } });
          return;
        }
        // 字节预算前置：非重叠 split 计数 n(=actual) 下结果字节数公式精确
        //   （byteLength(text) − n·byteLength(oldS) + n·byteLength(newS)），超限即拒——
        //   避免持锁构造超限结果串的分配成本；回执标识与后置校验路一致（单一契约值）。
        const budgetBytes = Buffer.byteLength(text, 'utf8') - actual * Buffer.byteLength(oldS, 'utf8') + actual * Buffer.byteLength(newS, 'utf8');
        if (budgetBytes > 262144) {
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-result-size-cap] 替换后结果体超 256KB。' }] } });
          return;
        }
        const result = text.split(oldS).join(newS);
        if (Buffer.byteLength(result, 'utf8') > 262144) {
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[scoped-edit-result-size-cap] 替换后结果体超 256KB。' }] } });
          return;
        }
        try {
          // 写盘前复核（同 write 建后复核口径，但不含 mkdirSync——edit 禁建目录）：
          const realDir = fs.realpathSync(path.dirname(g.target));
          if (!g.withinReal(realDir, g.expectRoot)) throw new Error('目标经符号链接越出 .kilo/plans/');
          if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) throw new Error('目标经目录符号链接/junction 越出复审报告面（写盘前复核）');
          if (ROLE === 'main' && (!mainPlanSurfaceAllowed(g) || realDirInsideReviewSurface(g.expectRoot, realDir))) throw new Error('[main-report-surface-denied] 目标经目录符号链接/junction 落入复审报告面（写盘前复核）');
          if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) throw new Error('[sub-surface-link-denied] 目标目录包含符号链接/junction（写盘前复核）');
          try { if (fs.lstatSync(g.target).isSymbolicLink()) throw new Error('目标文件为符号链接，禁止写入'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          const bindErrEdit = scopedBindingError(g, { _meta: _m }, args, WRITE_MODE);
          if (bindErrEdit) throw new Error(bindErrEdit);
          // 权限继承（helper 内置 temp+rename 原子替换，单一事实源）：rename 前以 lstatSync 读既有目标
          //   权限位、传 atomicReplacePath 对临时件 chmodSync，避免原子替换后权限位丢失。lstat 不跟随符号
          //   链接，与上方符号链接拒绝语义一致；lstat 失败（含复核与写盘之间目标消失）时 existingMode 置 null，
          //   回退默认写行为不报错——继承是尽力而为，不阻断编辑主流程。残余窗口如实声明：本 lstat 与 helper
          //   renameSync 之间目标仍可被本机进程替换，但 renameSync 替换的是目录项本身、不穿透链接写，故无写出
          //   逃逸，仅权限读取可能取错。ENOSPC/部分写/rename 失败：helper 关闭 fd、unlink 临时件，旧目标逐字不变。
          let existingMode = null;
          try { existingMode = fs.lstatSync(g.target).mode & 0o7777; } catch { /* 目标不可 lstat：回退默认写行为 */ }
          atomicReplacePath(g.target, result, 'edit', existingMode);
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: true,
            gateType: 'scoped-edit',
            reason: path.relative(WORKSPACE, g.target) + ' matched=' + actual,
            bytes: Buffer.byteLength(result, 'utf8'),
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          // 时序纠偏（release-before-send）：成功回执前必须先释放锁——与
          //   write_scoped_file 成功路同型；renameSync 已落盘、锁可即刻释放，终末
          //   releaseLock() 保留作异常汇合点（成功路此处 lockFd 已置空，终末为幂等 no-op）。
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '已编辑 ' + path.relative(WORKSPACE, g.target) + '（' + Buffer.byteLength(text, 'utf8') + ' → ' + Buffer.byteLength(result, 'utf8') + ' 字节，matched=' + actual + '）' }] } });
        } catch (err) {
          appendAuditRecord({
            event: 'scoped_write',
            command: null,
            role: ROLE,
            workspace: WORKSPACE,
            sessionId: null,
            allowed: false,
            gateType: 'scoped-edit',
            reason: err.message,
            timestamp: new Date().toISOString(),
            durationMs: 0,
          });
          releaseLock();
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控编辑失败] ' + err.message }] } });
        }
        } finally {
          // 幂等汇合：成功路已先释（lockFd 置空→NO_FD no-op）；异常/早退路径由此兜底释放。
          releaseLock();
        }
        return;
      }

      // 临时身份探针：注册视图与调用视图同源 PROBE_FLAG_ON。
      //   flag 关闭 → 条件为假 → 落到下方 -32601；flag 开启 → 回显内存态，零副作用。
      if (toolName === 'debug_identity_echo' && PROBE_FLAG_ON) {
        const echo = {
          role: ROLE,
          envMcpRole: process.env.MCP_ROLE || null,
          workspace: WORKSPACE,
          clientInfo: _lastInitializeClientInfo,
          meta: redactProbeMeta(params && params._meta ? params._meta : null),
          transport: 'stdio',
          timestamp: new Date().toISOString()
        };
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(echo, null, 2) }] } });
        return;
      }

      // lease_acquire：租约独占取得（服务端强制协议；与 write_scoped_file 同锁名互斥；release-before-send）
      if (toolName === 'lease_acquire') {
        const targetId = String(args.targetId || '');
        const roleRaw = args.role ? String(args.role) : '';
        const sidRaw = String(args.sessionEntropy || crypto.randomBytes(8).toString('hex'));
        const sid = sidRaw.trim();
        // 租约目标深度与扫描面同域：可建租约 ⊆ 可被扫描/占用判重域（LEASE_SCAN_DIRS 仅根/review/pr-review 一层）。
        const tidSegs = targetId.split('/');
        const tidDepthOk = tidSegs.length === 1 || (tidSegs.length === 2 && (tidSegs[0] === 'review' || tidSegs[0] === 'pr-review'));
        if (!tidDepthOk || !/^[A-Za-z0-9._/-]{1,128}$/.test(targetId) || targetId.includes('..') || (roleRaw && !/^[A-Za-z0-9._-]{1,64}$/.test(roleRaw)) || !sid || sid !== sidRaw || /[|\r\n]/.test(sid)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_acquire] targetId/role/sessionEntropy 含分隔符、路径穿越、换行、首尾空白或为空，或 targetId 深度超出扫描面（仅允许根/review/pr-review 一层），拒绝落盘。合法 sessionEntropy 不限于 hex。' }] } });
          return;
        }
        const roleTag = roleRaw ? '.' + roleRaw : '';
        const g = resolveScopedPlanTarget(targetId + roleTag + '.lease.md');
        if (!g.ok) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: g.text }] } }); return; }
        // 服务端角色租约面闸（all 档与 sub 档同口径，谓词与 write/edit/append 单源
        //   subagentReviewSurfaceAllowed——见「写/编/追/租约入口对同一实际目录给出同一角色判定」契约注释）：
        //   子实例（ROLE=subagent，启动期 env 锚，客户端不可伪造）仅可在复审报告面（review/ 与 pr-review/）
        //   取得租约；根计划面与 test-evidence/ 租约属主实例派发面，越面一律拒绝，且不落盘不取锁。
        if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) {
          process.stderr.write(`[lease_acquire] REJECTED role=${ROLE} outside review surface: ${JSON.stringify(String(targetId))}\n`);
          appendAuditRecord({ event: 'lease_acquire', command: null, role: ROLE, workspace: WORKSPACE, sessionId: sid || null, allowed: false, gateType: 'lease', reason: 'subagent-lease-outside-review-surface:' + g.rel, timestamp: new Date().toISOString(), durationMs: 0 });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_acquire 拦截] 实例身份档：子实例仅可在 review/ 与 pr-review/ 复审报告面取得租约；根计划面与 test-evidence/ 租约属主实例派发面。' }] } });
          return;
        }
        // 取锁前逐段守卫——链接中间段一律结构化拒绝（send isError 通道，不落盘不取锁）。
        const segBlockAcq = leaseTargetSegmentGuard(g.rel);
        if (segBlockAcq) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: segBlockAcq }] } }); return; }
        const lockPath = scopedLockPath(g.target);
        // 派生正文目标：租约变更期间与受控写/编辑共用同一体锁（scopedLockPath(目标.md)），
        //   使「租约变更」与「报告体写」串行；锁序固定 guard → body → lease，释放逆序。
        const bodyG = resolveScopedPlanTarget(targetId + '.md');
        const bodyLockPath = bodyG.ok ? scopedLockPath(bodyG.target) : null;
        const guardPath = leaseDispatchGuardPath();
        let guardFd = null; let guardMeta = { pid: null, time: null }; let guardMetaWritten = false;
        let bodyFd = null; let bodyMeta = { pid: null, time: null }; let bodyMetaWritten = false;
        let targetFd = null; let targetMeta = { pid: null, time: null }; let targetMetaWritten = false;
        // 其他目标租约只作 advisory（同主题多会话可并发对比）；同正文候选族（resolveBodyLeaseCandidates）
        //   的角色租约在 body 锁临界内做跨角色互斥——他 sid 活跃 `LEASE:` 即拒（HELD_BY_OTHER），
        //   不同正文候选族互不交集、天然并发。
        //   finish 统一附加，覆盖成功、同目标拒绝与锁失败等所有 JSON 回执分支。
        let peerAdvisory = [];
        const releaseAll = () => {
          const targetRelease = targetFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(lockPath, targetFd, targetMeta, targetMetaWritten);
          targetFd = null;
          const bodyRelease = bodyFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(bodyLockPath, bodyFd, bodyMeta, bodyMetaWritten);
          bodyFd = null;
          const guardRelease = guardFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(guardPath, guardFd, guardMeta, guardMetaWritten);
          guardFd = null;
          return { targetRelease, bodyRelease, guardRelease };
        };
        const finish = (out, event) => {
          if (event === 'lease_acquire' && !Array.isArray(out.peer_leases)) out.peer_leases = peerAdvisory;
          appendAuditRecord({ event, command: null, role: ROLE, workspace: WORKSPACE, sessionId: sid || null, allowed: !!out.acquired, gateType: 'lease', reason: out.reason, holderLease: out.holder_lease || null, guard: 'global', timestamp: new Date().toISOString(), durationMs: 0 });
          const rel = releaseAll();
          if (rel.targetRelease && !rel.targetRelease.released && rel.targetRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.targetRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.targetRelease });
          if (rel.bodyRelease && !rel.bodyRelease.released && rel.bodyRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.bodyRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.bodyRelease });
          if (rel.guardRelease && !rel.guardRelease.released && rel.guardRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.guardRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.guardRelease });
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
        };
        try {
          fs.mkdirSync(path.dirname(g.target), { recursive: true });
          const gacq = acquireScopedLock(guardPath);
          if (gacq.error) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_acquire] 无法创建全局 guard：' + gacq.error }] } }); return; }
          if (gacq.timeout) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_acquire] 另一会话正持有全局派发 guard，' + LOCK_TIMEOUT_MS + 'ms 内未取得，请稍后重试。' }] } }); return; }
          guardFd = gacq.fd; guardMeta = gacq.meta; guardMetaWritten = gacq.wroteMeta;
          try { peerAdvisory = inspectOtherLeases(path.resolve(WORKSPACE, '.kilo', 'plans'), g.target).peers; }
          catch { peerAdvisory = []; }
          // 先锁派生正文（与受控写/编辑同路径），再锁租约文件；体锁超时即拒绝，杜绝与报告写交错。
          if (bodyLockPath) {
            const bodyAcq = acquireScopedLock(bodyLockPath);
            if (bodyAcq.error) { finish({ acquired: false, reason: 'CORRUPT_LEASE', first_line: String(bodyAcq.error).slice(0, 120), lease: g.rel }, 'lease_acquire'); return; }
            if (bodyAcq.timeout) { finish({ acquired: false, reason: 'BODY_LOCK_TIMEOUT' }, 'lease_acquire'); return; }
            bodyFd = bodyAcq.fd; bodyMeta = bodyAcq.meta; bodyMetaWritten = bodyAcq.wroteMeta;
            // 同正文跨角色互斥（body 锁临界内）：枚举映射到同一正文的全部角色租约文件，
            //   存在他 sid 的活跃 `LEASE:` 租约即拒（HELD_BY_OTHER 语义）。
            //   REHELD_SELF（同 sid 续租）与 RECOVERED_RELEASED 不受影响——本检查只拒他 sid 活跃占用。
            let crossBodyHold = null;
            // 目录级与文件级故障收敛单源——目录不可读→CORRUPT_LEASE；
            //   候选读取统一走 readActiveLeaseHolder（与写侧同源）：不可读/损坏/首行 target
            //   映射失配一律 corrupt→CORRUPT_LEASE fail-closed，杜绝申请侧旧 catch→continue
            //   与写侧 corrupt 判定的分叉（同输入两种裁决；映射失配不再误报 HELD_BY_OTHER）。
            const bodyCands = resolveBodyLeaseCandidates(targetId + '.md');
            if (!bodyCands.ok) { finish({ acquired: false, reason: 'CORRUPT_LEASE', first_line: String(bodyCands.error).slice(0, 120), lease: g.rel }, 'lease_acquire'); return; }
            for (const candRel of bodyCands.list) {
              if (candRel === g.rel) continue;
              const candState = readActiveLeaseHolder('.kilo/plans/' + candRel, targetId + '.md');
              if (candState && candState.corrupt) { finish({ acquired: false, reason: 'CORRUPT_LEASE', first_line: 'candidate-lease-unreadable-or-mismatched:' + candRel, lease: g.rel }, 'lease_acquire'); return; }
              if (candState && candState.holder && candState.holder !== sid) { crossBodyHold = candRel; break; }
            }
            if (crossBodyHold) { finish({ acquired: false, reason: 'HELD_BY_OTHER', body_lease: crossBodyHold, lease: g.rel }, 'lease_acquire'); return; }
          }
          const acq = acquireScopedLock(lockPath);
          if (acq.error) { finish({ acquired: false, reason: 'CORRUPT_LEASE', first_line: acq.error.slice(0, 120), lease: g.rel }, 'lease_acquire'); return; }
          if (acq.timeout) { finish({ acquired: false, reason: 'HELD_BY_OTHER', holder_lease: g.rel, lease: g.rel }, 'lease_acquire'); return; }
          targetFd = acq.fd; targetMeta = acq.meta; targetMetaWritten = acq.wroteMeta;
          let cur = null; let exists = false;
          try { cur = fs.readFileSync(g.target, 'utf8'); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
          const nowIso = new Date().toISOString();
          const newFirst = `LEASE: ${targetId}|${roleRaw || 'n/a'}|${nowIso}|${sid}`;
          let out;
          if (!exists) { writeExclusivePath(g.target, newFirst + '\n'); out = { acquired: true, reason: 'CREATED', sid, lease: g.rel }; }
          else {
            const firstLine = (String(cur).split(/\r?\n/)[0] || '').trim();
            const parsed = parseLeaseFirstLine(firstLine);
            // 首行身份核对：文件命名存在 (a,"b.c") 与 (a.b,"c") 同映射歧义（role 允许点号），
            //   CAS 续租/回收前必须核对首行 target 与 role 与本请求一致，不符按 CORRUPT_LEASE 拒绝——
            //   杜绝"文件名撞上他人租约、仅凭 sid 相同即误续租/误回收"。复用 parseLeaseFirstLine 单源解析。
            const expectedRoleAcq = roleRaw || 'n/a';
            if (parsed.state !== 'corrupt' && (parsed.target !== targetId || parsed.role !== expectedRoleAcq)) {
              out = { acquired: false, reason: 'CORRUPT_LEASE', first_line: firstLine.slice(0, 120), lease: g.rel };
            } else if (parsed.state === 'active') {
              const holder = parsed.sid;
              if (holder === sid) { atomicReplacePath(g.target, newFirst + '\n', 'lease', fs.statSync(g.target).mode & 0o7777); out = { acquired: true, reason: 'REHELD_SELF', sid, lease: g.rel }; }
              else out = { acquired: false, reason: 'HELD_BY_OTHER', lease: g.rel };
            } else if (parsed.state === 'released') { atomicReplacePath(g.target, newFirst + '\n', 'lease', fs.statSync(g.target).mode & 0o7777); out = { acquired: true, reason: 'RECOVERED_RELEASED', sid, lease: g.rel }; }
            else out = { acquired: false, reason: 'CORRUPT_LEASE', first_line: firstLine.slice(0, 120), lease: g.rel };
          }
          out.peer_leases = peerAdvisory;
          if (out.acquired) {
            let readback;
            try { readback = fs.readFileSync(g.target, 'utf8').split(/\r?\n/)[0] || ''; }
            catch (e) { readback = '[readback-error] ' + (e && e.code || e); }
            if (readback !== newFirst) {
              try {
                if (!exists) fs.unlinkSync(g.target);
                else atomicReplacePath(g.target, String(cur), 'lease', fs.statSync(g.target).mode & 0o7777);
              } catch (rollbackError) {
                process.stderr.write('[lease_acquire] 读回失配回滚失败: ' + String((rollbackError && rollbackError.message) || rollbackError) + '\n');
              }
              out = { acquired: false, reason: 'CORRUPT_LEASE', first_line: String(readback).slice(0, 120), lease: g.rel };
            }
          }
          finish(out, 'lease_acquire');
        } catch (err) {
          const rel = releaseAll();
          appendAuditRecord({ event: 'lease_acquire', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: err.message, timestamp: new Date().toISOString(), durationMs: 0 });
          if (rel.targetRelease && !rel.targetRelease.released && rel.targetRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.targetRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.targetRelease });
          if (rel.guardRelease && !rel.guardRelease.released && rel.guardRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.guardRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.guardRelease });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_acquire 失败] ' + err.message }] } });
        }
        return;
      }
      // lease_release：租约整行 CAS 释放（sid 归属校验；不抛错早退；release-before-send）
      if (toolName === 'lease_release') {
        const targetId = String(args.targetId || '');
        const roleTag = args.role ? '.' + String(args.role) : '';
        const g = resolveScopedPlanTarget(targetId + roleTag + '.lease.md');
        if (!g.ok) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: g.text }] } }); return; }
        // 释放侧与取得侧对称的逐段守卫。
        const segBlockRel = leaseTargetSegmentGuard(g.rel);
        if (segBlockRel) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: segBlockRel }] } }); return; }
        const sid = String(args.sessionEntropy || '').trim();
        const lockPath = scopedLockPath(g.target);
        // 释放侧与取得侧对称：同样在 guard → body → lease 锁序下持派生正文体锁，避免与报告写交错。
        const bodyG = resolveScopedPlanTarget(targetId + '.md');
        const bodyLockPath = bodyG.ok ? scopedLockPath(bodyG.target) : null;
        const guardPath = leaseDispatchGuardPath();
        let guardFd = null; let guardMeta = { pid: null, time: null }; let guardMetaWritten = false;
        let bodyFd = null; let bodyMeta = { pid: null, time: null }; let bodyMetaWritten = false;
        let targetFd = null; let targetMeta = { pid: null, time: null }; let targetMetaWritten = false;
        const releaseAll = () => {
          const targetRelease = targetFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(lockPath, targetFd, targetMeta, targetMetaWritten);
          targetFd = null;
          const bodyRelease = bodyFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(bodyLockPath, bodyFd, bodyMeta, bodyMetaWritten);
          bodyFd = null;
          const guardRelease = guardFd === null ? { released: false, error: 'NO_FD' } : releaseScopedLock(guardPath, guardFd, guardMeta, guardMetaWritten);
          guardFd = null;
          return { targetRelease, bodyRelease, guardRelease };
        };
        const finish = (out) => {
          appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: sid || null, allowed: !!out.released, gateType: 'lease', reason: out.reason, guard: 'global', timestamp: new Date().toISOString(), durationMs: 0 });
          const rel = releaseAll();
          if (rel.targetRelease && !rel.targetRelease.released && rel.targetRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.targetRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.targetRelease });
          if (rel.bodyRelease && !rel.bodyRelease.released && rel.bodyRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.bodyRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.bodyRelease });
          if (rel.guardRelease && !rel.guardRelease.released && rel.guardRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.guardRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.guardRelease });
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
        };
        try {
          const gacq = acquireScopedLock(guardPath);
          if (gacq.error) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_release] 无法创建全局 guard：' + gacq.error }] } }); return; }
          if (gacq.timeout) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_release] 全局派发 guard 忙，' + LOCK_TIMEOUT_MS + 'ms 内未取得。' }] } }); return; }
          guardFd = gacq.fd; guardMeta = gacq.meta; guardMetaWritten = gacq.wroteMeta;
          if (bodyLockPath) {
            const bodyAcq = acquireScopedLock(bodyLockPath);
            if (bodyAcq.error) { finish({ released: false, reason: 'CORRUPT_LEASE', lease: g.rel }); return; }
            if (bodyAcq.timeout) { finish({ released: false, reason: 'BODY_LOCK_TIMEOUT', lease: g.rel }); return; }
            bodyFd = bodyAcq.fd; bodyMeta = bodyAcq.meta; bodyMetaWritten = bodyAcq.wroteMeta;
          }
          const acq = acquireScopedLock(lockPath);
          if (acq.error) { finish({ released: false, reason: 'CORRUPT_LEASE', lease: g.rel }); return; }
          if (acq.timeout) { finish({ released: false, reason: 'HELD_BY_OTHER', lease: g.rel }); return; }
          targetFd = acq.fd; targetMeta = acq.meta; targetMetaWritten = acq.wroteMeta;
          let cur = null;
          try { cur = fs.readFileSync(g.target, 'utf8'); } catch (e) { if (e.code === 'ENOENT') { finish({ released: false, reason: 'NO_LEASE', lease: g.rel }); return; } throw e; }
          const firstLine = String(cur).split(/\r?\n/, 1)[0]; const parsed = parseLeaseFirstLine(firstLine);
          let out;
          // 首行身份核对（与 lease_acquire 同口径）：命名同映射歧义下，CAS 释放前核对 target/role 与本请求一致，
          //   不符按 CORRUPT_LEASE 拒绝——杜绝仅凭 sid 相同即误释放撞上文件名的他人租约。
          const expectedRoleRel = args.role ? String(args.role) : 'n/a';
          if (parsed.state !== 'corrupt' && (parsed.target !== targetId || parsed.role !== expectedRoleRel)) out = { released: false, reason: 'CORRUPT_LEASE', lease: g.rel };
          else if (parsed.state === 'released') out = { released: false, reason: 'ALREADY_RELEASED', lease: g.rel };
          else if (parsed.state === 'active') {
            const holder = parsed.sid;
            if (!sid) out = { released: false, reason: 'MISSING_SID', lease: g.rel };
            else if (holder !== sid) out = { released: false, reason: 'NOT_OWNER', lease: g.rel };
            else {
              const next = String(cur).replace(/^(\s*?)LEASE:/, '$1RELEASED:'); atomicReplacePath(g.target, next, 'lease', fs.statSync(g.target).mode & 0o7777);
              const readback = fs.readFileSync(g.target, 'utf8').split(/\r?\n/, 1)[0] || '';
              out = readback === next.split(/\r?\n/, 1)[0] ? { released: true, reason: 'RELEASED', lease: g.rel } : { released: false, reason: 'CORRUPT_LEASE', lease: g.rel };
            }
          } else out = { released: false, reason: 'CORRUPT_LEASE', lease: g.rel };
          finish(out);
        } catch (err) {
          const rel = releaseAll();
          appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: err.message, timestamp: new Date().toISOString(), durationMs: 0 });
          if (rel.targetRelease && !rel.targetRelease.released && rel.targetRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.targetRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.targetRelease });
          if (rel.guardRelease && !rel.guardRelease.released && rel.guardRelease.error !== 'NO_FD') appendAuditRecord({ event: 'lease_release', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'lease', reason: rel.guardRelease.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: rel.guardRelease });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[lease_release 失败] ' + err.message }] } });
        }
        return;
      }
      // ledger_scan：只读台账扫描（共享核心单源；纯只读，不写文件、不自动清理）
      if (toolName === 'ledger_scan') {
        try {
          const params = ledgerScanCore.normalizeParams({
            reviewMode: args.reviewMode,
            scanMode: args.mode,
            baseRef: args.baseRef,
            scopeDirs: Array.isArray(args.scopeDirs) ? args.scopeDirs : (args.scope ? [String(args.scope)] : []),
            domainWords: args.domainWords,
            selfReferenceMode: args.selfReferenceMode,
            planPath: args.planPath,
            planSha256: args.planSha256,
            reportPath: args.reportPath,
          }, WORKSPACE);
          const out = ledgerScanCore.scanLedger({ workspace: WORKSPACE, params });
          appendAuditRecord({ event: 'ledger_scan', command: 'git:' + params.scanMode, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: true, gateType: 'allow', reason: 'mode=' + params.selfReferenceMode + ' scanner=' + out.scannerSha256.slice(0, 12) + ' high=' + out.counts.high + ' med=' + out.counts.medium + ' low=' + out.counts.low + ' state=' + out.state.stateFingerprint, timestamp: new Date().toISOString(), durationMs: 0 });
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
        } catch (err) {
          appendAuditRecord({ event: 'ledger_scan', command: 'git:ledger_scan', role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'allow', reason: String(err && err.message || err), timestamp: new Date().toISOString(), durationMs: 0 });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: (String(err && err.message || err).startsWith('ledger-scope-outside-workspace:') ? '[ledger_scan 拒绝] scope 越出工作区：' : '[ledger_scan 拒绝] 扫描失败：') + String(err && err.message || err) }] } });
        }
        return;
      }
      // append_scoped_file：增量追加原语（持同目录 O_EXCL 锁；免全文回读取锚；release-before-send）
      if (toolName === 'append_scoped_file') {
        const _ma = params?._meta || {};
        const scopeA = _ma.runtime_scope || (_ma['com.zcode/request-context'] && _ma['com.zcode/request-context'].runtime_scope) || null;
        if (WRITE_MODE !== 'all' && scopeA !== 'subagent') {
          process.stderr.write(`[append_scoped_file] REJECTED mode=${WRITE_MODE} role=${ROLE} scope=${JSON.stringify(scopeA)}\n`);
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '主代理/未知调用方不得直接写计划文件，请派 plan-writer 子代理。' }] } });
          return;
        }
        const g = resolveScopedPlanTarget(args.filename);
        if (!g.ok) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: g.text }] } }); return; }
        if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加拦截] 子实例仅可追加 review/ 与 pr-review/ 复审报告面。' }] } }); return; }
        // 主实例报告面拒绝闸（与 write/edit 路同型，谓词同源；两档同拒——接线依据见 write 路闸注释）。
        if (ROLE === 'main' && !mainPlanSurfaceAllowed(g)) { process.stderr.write(`[append_scoped_file] REJECTED main append on report surface: ${JSON.stringify(String(args.filename || ''))}\n`); send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[main-report-surface-denied] 实例身份档：main 实例追加面＝根级计划与 test-evidence/；review/、pr-review/ 复审报告面必须由 reviewer/subagent 实例落盘，拒绝代追加或经目录链接跨面写入。' }] } }); return; }
        if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加拦截] [sub-surface-link-denied] 目标目录包含符号链接/junction，拒绝经别名跨面写入。' }] } }); return; }
        if (isLeaseArtifactRel(g.rel)) {
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[LEASE_TOOL_REQUIRED] .lease.md 仅允许 lease_acquire/lease_release 管理。' }] } });
          return;
        }
        const target = g.target;
        const content = String(args.content || '');
        const expectSentinel = args.expectSentinel !== false;
        if (Buffer.byteLength(content, 'utf8') > 262144) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加拦截] 内容超 256KB。' }] } }); return; }
        const lockPath = scopedLockPath(target);
        let lockFd = null; let lockMeta = { pid: null, time: null }; let lockMetaWritten = false;
        const releaseLock = () => { if (lockFd === null) return { released: false, error: 'NO_FD' }; const r = releaseScopedLock(lockPath, lockFd, lockMeta, lockMetaWritten); lockFd = null; return r; };
        try {
          const acq = acquireScopedLock(lockPath);
          if (acq.error) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加失败] 无法创建写锁：' + acq.error }] } }); return; }
          if (acq.timeout) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[append-lock-timeout] 另一会话正持有写锁，' + LOCK_TIMEOUT_MS + 'ms 内未取得。' }] } }); return; }
          lockFd = acq.fd; lockMeta = acq.meta; lockMetaWritten = acq.wroteMeta;
          const realDirAppend = fs.realpathSync(path.dirname(target));
          if (!g.withinReal(realDirAppend, g.expectRoot)) throw new Error('目标经符号链接越出 .kilo/plans/');
          if (ROLE === 'subagent' && !subagentReviewSurfaceAllowed(g)) throw new Error('目标经目录符号链接/junction 越出复审报告面（追加前复核）');
          if (ROLE === 'main' && (!mainPlanSurfaceAllowed(g) || realDirInsideReviewSurface(g.expectRoot, realDirAppend))) throw new Error('[main-report-surface-denied] 目标经目录符号链接/junction 落入复审报告面（追加前复核）');
          if (WRITE_MODE !== 'all' && !planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel)) throw new Error('[sub-surface-link-denied] 目标目录包含符号链接/junction（追加前复核）');
          const bindErrAppend = scopedBindingError(g, { _meta: _ma }, args, WRITE_MODE);
          if (bindErrAppend) { releaseLock(); send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加拦截] ' + bindErrAppend }] } }); return; }
          // 锁后读：先持锁再读正文，杜绝「先读后锁」窗口的并发丢更新。
          let cur;
          try { cur = fs.readFileSync(target, 'utf8'); } catch (e) { if (e.code === 'ENOENT') { releaseLock(); send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'NO_FILE', hint: '须先 write_scoped_file 建骨架' }) }] } }); return; } throw e; }
          const st = fs.lstatSync(target);
          if (st.isSymbolicLink()) throw new Error('目标为符号链接，禁止追加');
          let next, mode; let landedSentinelId = null; let consumedSentinelId = null; let historyWarning = false;
          if (expectSentinel) {
            if (!hasTrailingLanderSentinel(cur)) { releaseLock(); send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'NO_SENTINEL' }) }] } }); return; }
          }
          // 形态闸（模式无关，先于标识比较）＋哨兵标识服务端强制——碰撞（X===Y，回执丢失
          // 双写面）/重放（X∈历史）/历史表不可读。历史表仅 expectSentinel 域读取；NO_SENTINEL 闸
          // 先行（锚 :8 判据次序不变）。
          const histPath = sentinelHistoryPath(target);
          const hist = expectSentinel ? readSentinelHistory(histPath) : { state: 'empty', ids: [] };
          const guard = evaluateSentinelContinuation(cur, content, hist.ids, hist.state === 'unreadable' ? 'unreadable' : 'ok', expectSentinel ? 'expectSentinel' : 'tail');
          if (!guard.ok) {
            releaseLock();
            const hint = guard.reason === 'SENTINEL_SHAPE_INVALID'
              ? '内容不得携带非法哨兵形态（哨兵尾随文字/中段哨兵/多枚哨兵）；清哨兵段应零哨兵'
              : (guard.reason === 'SENTINEL_ID_COLLISION'
                ? '尾标识已等于本操作标识，本操作很可能已落位；先回读尾部再决定，不得双写'
                : (guard.reason === 'SENTINEL_HISTORY_UNREADABLE'
                  ? '哨兵历史表损坏/不可读，需人工清理；不得静默当空'
                  : '历史标识重放被拒，请换新的唯一标识（产物标识+序号或短随机后缀）'));
            send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: guard.reason, hint }) }] } });
            return;
          }
          if (expectSentinel) {
            consumedSentinelId = trailingLanderSentinelId(cur);
            // 尾标识核对：expectedSentinelId 在场时声明正文准备所依据的尾标识（末行 LANDER id）；
            //   持锁后核对，不符＝尾部已被他人续写、本正文陈旧——在任何变更（正文与历史表）之前整体拒绝。
            //   首次合法续写（依 A、当前尾仍 A）不受影响：相符（或不适用）照常消费 A→B 替换。
            if (typeof args.expectedSentinelId === 'string' && args.expectedSentinelId !== consumedSentinelId) {
              releaseLock();
              send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'STALE_TAIL_ID', hint: '尾标识已变，请回读尾部后按新尾重备正文' }) }] } });
              return;
            }
            next = cur.replace(LANDER_CONTINUE_SENTINEL_RE, () => content);
            mode = 'SENTINEL_REPLACED';
            landedSentinelId = guard.id || null;
          } else { next = cur.replace(/\s*$/, '') + '\n' + content; mode = 'TAIL_APPENDED'; }
          atomicReplacePath(target, next, 'append', st.mode & 0o7777);
          // 历史表落盘（被消费 Y 与落位 X，去重保序、有界截断）。清哨兵段携 consumedSentinelId
          //   无 landedSentinelId 亦入表（防「清哨兵后异标识重植」时已消费标识未记录、陈旧段复活）。
          //   写失败不改落位判定——回执附 historyWarning 并入审计（已申报降级面：紧邻重试仍被碰撞规则拦截，见契约）。
          if (consumedSentinelId || landedSentinelId) {
            const histPath2 = sentinelHistoryPath(target);
            const hist2 = readSentinelHistory(histPath2);
            const ids = hist2.state === 'ok' ? hist2.ids.slice() : [];
            for (const cand of [consumedSentinelId, landedSentinelId]) { if (cand && !ids.includes(cand)) ids.push(cand); }
            if (!writeSentinelHistoryAtomic(histPath2, ids.slice(-SENTINEL_HISTORY_LIMIT))) {
              historyWarning = true;
              appendAuditRecord({ event: 'scoped_append', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: true, gateType: 'scoped-write', reason: g.rel + ':sentinel-history-write-failed', bytes: 0, timestamp: new Date().toISOString(), durationMs: 0 });
            }
          }
          appendAuditRecord({ event: 'scoped_append', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: true, gateType: 'scoped-write', reason: g.rel + ':' + mode, bytes: Buffer.byteLength(content, 'utf8'), timestamp: new Date().toISOString(), durationMs: 0 });
          const ar = releaseLock();
          if (ar && !ar.released && ar.error !== 'NO_FD') appendAuditRecord({ event: 'scoped_append', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: true, gateType: 'scoped-write', reason: g.rel, bytes: 0, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: ar });
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(Object.assign({ ok: true, mode, bytes: Buffer.byteLength(next, 'utf8'), file: g.rel }, historyWarning ? { historyWarning: true } : {})) }] } });
        } catch (err) {
          const early = releaseLock();
          appendAuditRecord({ event: 'scoped_append', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'scoped-write', reason: err.message, timestamp: new Date().toISOString(), durationMs: 0 });
          if (early && !early.released && early.error !== 'NO_FD') appendAuditRecord({ event: 'scoped_append', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'scoped-write', reason: early.error, timestamp: new Date().toISOString(), durationMs: 0, releaseStatus: early });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[受控追加失败] ' + err.message }] } });
        }
        return;
      }
      if (toolName === 'verify_commit_closure') {
        const deny = (reason) => {
          appendAuditRecord({ event: 'verify_commit_closure', command: null, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: false, gateType: 'verify', reason, timestamp: new Date().toISOString(), durationMs: 0 });
          send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '[verify-commit-closure] ' + reason }] } });
        };
        const cmd = String(args.testCommand || '');
        // 引号歧义 fail-closed：auditCommand 走去引号视图（引号参数=1 token），
        //   resolveTestLauncher 对原始串独立 split(/\s+/)——含引号时空格引号参数在
        //   spawn argv 裂成多 token，裁决参数与实际执行参数分叉。歧义一律拒绝，指向去引号写法。
        if (cmd.includes('"') || cmd.includes("'")) {
          deny('[verify-test-command-quote-deny] testCommand 含引号字符（" 或 \'）：审计视图（去引号）与实际 spawn 参数的 token 边界不一致，裁决检查的参数无法保证与真实执行参数一致，歧义一律拒绝。请改写为不含引号字符、参数不含空格的平铺测试命令。');
          return;
        }
        // testCommand 必须是测试运行器入口（auditCommand 放行只读命令不等于测试通过）。
        // 1382：规则表上移模块级单源（VERIFY_TEST_KEYS/VERIFY_TEST_FLAG_DENY/testRunnerArgsAllowed），
        //   exec 入口白名单直通点共用同一表复检——两入口不得再各持一份。
        if (!VERIFY_TEST_KEYS.some((k) => cmd === k || cmd.startsWith(k + ' '))) { deny('[verify-test-command-non-test-deny] testCommand 必须为测试运行器入口'); return; }
        if (!testRunnerArgsAllowed(cmd)) { deny('[verify-test-command-plugin-flag-deny] testCommand 不得携带插件/配置加载旗标（被验仓库配置须可信）'); return; }
        // 目录语义路径 token 复检：spawn cwd 已锚在逐 rev 检出根（runVerifyOne 独立克隆树），
        //   盘符/UNC/绝对形态 token 绕过检出锚定——宿主工作区内的绝对路径虽可经越界闸（区内不拒），
        //   却真实命中宿主文件树而非被检提交；上级跳 token 可向上逸出检出根。一律拒绝；
        //   相对包路径以检出根为基准解释，保留合法。
        // `--k=v` 粘连形态：npm/pnpm 惯用 `--prefix=<路径>` 以 `-` 起头，串首锚定判定被逃出——
        //   先剥旗标前缀取本体再作盘符/UNC/绝对/上级跳判定。
        const dirTokBody = (t) => { const m = /^--[^=]+=([\s\S]*)$/.exec(t); return m ? m[1] : t; };
        const dirTok = cmd.split(/\s+/).filter(Boolean).find((t) => { const b = dirTokBody(t); return /^[A-Za-z]:[\\/]/.test(b) || b.startsWith('\\\\') || b.startsWith('/') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(b); });
        if (dirTok) { deny('[verify-test-command-path-deny] testCommand 不得携带盘符/UNC/绝对路径或上级跳目录语义 token（测试须针对被检检出树，不得指向宿主工作树或外部目录；相对包路径以检出根为基准解释保留）：' + dirTok.slice(0, 60)); return; }
        const audit = auditCommand(cmd);
        if (!audit.ok) { deny('[verify-audit-command-deny] ' + audit.reason); return; }
        // rev/range 互斥且必须存在（单提交/未提交现场禁用本工具）。
        if ((args.revs === undefined) === (args.range === undefined)) { deny('[verify-input] revs 与 range 必须恰提供一个；单提交未提交现场请用 exec_guarded_command'); return; }
        const expanded = expandVerifyTargets({ revs: args.revs, range: args.range, workspace: WORKSPACE, baseRef: args.baseRef });
        if (!expanded.ok) { deny(expanded.error); return; }
        const { baseline, commitList } = expanded;
        const depMode = args.depMode || 'reuse';
        if (depMode === 'isolated_install') { deny('[verify-isolated-install-unsupported] isolated_install 未实装，显式拒绝'); return; }
        if (args.envOverrides !== undefined) { deny('[verify-input] envOverrides 不支持'); return; }
        const allTargets = baseline ? [baseline, ...commitList] : commitList;
        // 固定 argv 的 git rev-parse 校验（用户字符串只作为 rev 参数，不进入选项位）。
        // 同一环把每个目标固化为 40 位 OID（校验通过即解析结果，检出与结果行一律用 OID；
        // 等待/执行期间引用漂移不再影响被检对象；解析失败按 deny 处理不静默）。
        const resolved = [];
        const seenOid = new Set();
        for (const r of allTargets) {
          const res = spawnSync('git', ['-c', 'core.quotePath=false', 'rev-parse', '--verify', r + '^{commit}'], { cwd: WORKSPACE, encoding: 'utf8', env: sanitizedGitEnv() });
          const oid = res.status === 0 ? String(res.stdout || '').trim() : '';
          if (res.status !== 0 || !/^[0-9a-f]{40}$/i.test(oid)) { deny('[verify-rev] 无法解析提交 rev：' + String(r).slice(0, 20)); return; }
          if (seenOid.has(oid)) continue;   // baseRef 与 range 端点同 OID 时只验证一次
          seenOid.add(oid);
          resolved.push({ ref: r, oid });
        }
        // 去重后仅剩 1 项（revs 单元素、或 baseRef 与区间端点同 OID 收敛等）：
        //   单提交/未提交现场禁用本工具，指回 exec_guarded_command（与单提交指引同族口径），不作为多提交闭环验证。
        if (resolved.length <= 1) { deny('[verify-input] 解析去重后仅剩一个提交：单提交未提交现场禁止用本工具，请用 exec_guarded_command'); return; }
        // 逐提交独立干净工作树；测试异步执行、超时杀整棵进程树；锁文件在检出后比对。
        const os = require('os');
        const verifyRoot = path.join(os.tmpdir(), 'governor-verify');
        try { fs.mkdirSync(verifyRoot, { recursive: true }); } catch (err) { deny('[verify-temp] 无法创建临时区：' + err.message); return; }
        const launcher = resolveTestLauncher(cmd);
        const launcherDeny = verifyLauncherDeny(launcher);
        if (launcherDeny) { deny(launcherDeny); return; }
        const { exe: testExe, argv: testArgs } = launcher;
        const results = [];
        const hostHash = verifyLockfileHash(WORKSPACE);
        for (const t of resolved) {
          results.push(await runVerifyOne({ rev: t.oid, ref: t.ref, workspace: WORKSPACE, verifyRoot, testExe, testArgs, depMode, hostHash, runner: testRunnerOf(cmd), retainLogs: args.retainLogs === true }));
        }
        const allPass = results.length === resolved.length && results.every((r) => r.exitCode === 0 && r.failedSummary === 'PASS');
        appendAuditRecord({ event: 'verify_commit_closure', command: cmd, role: ROLE, workspace: WORKSPACE, sessionId: null, allowed: allPass, gateType: 'verify', reason: 'revs=' + resolved.length + ' depMode=' + depMode + ' pass=' + allPass, timestamp: new Date().toISOString(), durationMs: results.reduce((a, r) => a + r.durationMs, 0) });
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: allPass, results }) }] } });
        return;
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Tool '${toolName}' not found` } });
      return;
    }

    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method '${method}' not implemented` } });
    }
    } catch (err) {
      send({ jsonrpc: '2.0', id: (typeof msgId !== 'undefined' ? msgId : null), error: { code: -32000, message: err.message } });
    }
  };
  const framer = createStdioLineFramer(handleLine);
  process.stdin.on('data', (chunk) => framer.push(chunk));
  process.stdin.on('end', () => framer.end());
}

// —— 跨进程文件级互斥锁原语（write_scoped_file 与 edit_scoped_file 共用；单一事实源）——
const LOCK_TIMEOUT_MS = 2000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 10000;

// 零 CPU 退避 sleep；主路径用 Atomics.wait（Node>=20 SharedArrayBuffer 默认在场），
//   极端环境（禁用 SharedArrayBuffer）降级为有界忙等兜底，仅作防御不计入主路径 CPU 预算。
//   实测 node v22：Atomics.wait 对非共享 Int32Array 恒抛 "not a shared typed array"——
//   无 SAB 时 JS 不存在同步零 CPU 睡眠原语，同步函数也无法让出，忙等是唯一同步兜底；
//   故保留忙等，仅在首次降级时输出一次性 stderr 警告使该环境可观测（退避语义不变）。
let scopedLockSleepFallbackWarned = false;
function scopedLockSleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    if (!scopedLockSleepFallbackWarned) {
      scopedLockSleepFallbackWarned = true;
      process.stderr.write('[scopedLockSleep] SharedArrayBuffer 不可用，锁退避降级为有界忙等（同步上下文无零 CPU 睡眠原语）\n');
    }
    const end = Date.now() + ms;
    while (Date.now() < end) { /* DESIGN-NOT-BUG: 有界忙等兜底（仅极端环境触发）——同步持锁域内唯一可行退避原语，setImmediate 需异步化整条 acquire 链、破坏同步串行锁语义 */ }
  }
}
function scopedLockPath(target) {
  return path.join(path.dirname(target), '.tmp-lock-' + path.basename(target) + '.lock');
}
const LEASE_DISPATCH_GUARD_FILE = '.tmp-lock-lease-dispatch-guard.lock';
function leaseDispatchGuardPath() {
  return path.join(path.resolve(WORKSPACE, '.kilo', 'plans'), LEASE_DISPATCH_GUARD_FILE);
}
function isLeaseArtifactRel(rel) {
  return String(rel || '').toLowerCase().endsWith('.lease.md');
}
function parseLeaseFirstLine(firstLine) {
  const line = String(firstLine || '').trim();
  const prefix = line.startsWith('RELEASED:') ? 'RELEASED:' : 'LEASE:';
  if (!line.startsWith(prefix)) return { state: 'corrupt', firstLine: line.slice(0, 120) };
  const parts = line.split('|');
  const target = String(parts[0] || '').slice(prefix.length).trim();
  const role = String(parts[1] || '').trim();
  const timestamp = String(parts[2] || '').trim();
  const sid = String(parts[3] || '').trim();
  const ts = Date.parse(timestamp);
  if (parts.length !== 4 || !target || !role || !sid || Number.isNaN(ts)) return { state: 'corrupt', firstLine: line.slice(0, 120) };
  return { state: prefix === 'LEASE:' ? 'active' : 'released', target, role, timestamp, sid };
}
const LEASE_SCAN_DIRS = ['', 'review', 'pr-review'];
// 租约目标路径逐段守卫——plans 根到目标文件之间任一真实存在的中间段为符号链接/junction/非目录
// 即结构化拒绝（稳定标识 [lease-path-symlink]）。堵住「acquire 经目录链接成功、leaseCandidates 因
// lstat 跳过链接目录而枚举不到」的占用判重盲区。段不存在（ENOENT）放行——acquire 为 createOnly 语义，
// mkdirSync 将自建真实目录；受控写面（write/edit/append）不消费本守卫，深层目录写仍按既有设计。
function leaseTargetSegmentGuard(rel) {
  const plansRoot = path.resolve(WORKSPACE, '.kilo', 'plans');
  const segs = String(rel || '').split('/');
  let cur = plansRoot;
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = path.join(cur, segs[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      return '[lease-path-symlink] 租约目标路径段不可读，fail-closed 拒绝：' + segs.slice(0, i + 1).join('/') + '（' + String(err && err.code) + '）';
    }
    if (st.isSymbolicLink()) return '[lease-path-symlink] 租约目标路径含符号链接/junction 中间段：' + segs.slice(0, i + 1).join('/');
    if (!st.isDirectory()) return '[lease-path-symlink] 租约目标路径中间段非目录：' + segs.slice(0, i + 1).join('/');
  }
  return null;
}
function leaseCandidates(plansRoot) {
  const out = [];
  for (const relDir of LEASE_SCAN_DIRS) {
    const dir = relDir ? path.join(plansRoot, relDir) : plansRoot;
    let st;
    try { st = fs.lstatSync(dir); } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.lease.md')) continue;
      out.push({ full: path.join(dir, entry.name), rel: relDir ? relDir + '/' + entry.name : entry.name });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files: out };
}
function inspectOtherLeases(plansRoot, currentTarget) {
  const peers = [];
  const candidates = leaseCandidates(plansRoot);
  if (candidates.error) return { block: { acquired: false, reason: 'CORRUPT_LEASE', holder_lease: null, first_line: candidates.error.slice(0, 120) }, peers };
  for (const entry of candidates.files) {
    if (path.resolve(entry.full) === path.resolve(currentTarget)) continue;
    let firstLine;
    try { firstLine = fs.readFileSync(entry.full, 'utf8').split(/\r?\n/)[0] || ''; }
    catch { peers.push({ target: entry.rel, state: 'unreadable' }); continue; }
    const parsed = parseLeaseFirstLine(firstLine);
    // 租约只证明"写下四字段行"，不能区分活/死；一律 advisory，不产生派发阻断。
    if (parsed.state === 'released') peers.push({ target: entry.rel, state: 'released' });
    else if (parsed.state === 'corrupt') peers.push({ target: entry.rel, state: 'corrupt' });
    else peers.push({ target: entry.rel, role: parsed.role, state: 'held' });
  }
  peers.sort((a, b) => String(a.target).localeCompare(String(b.target)));
  return { block: null, peers };
}
function isStaleScopedLock(lockPath) {
  // 实装显式区分两段判定：① 龄项判定（mtime 项 OR JSON.time 项，任一满即交 pid 域）；
  //   ② pid 域判定（龄满之后判 pid 是否可解析/存活）。两段不得混用 early-return：
  //   旧稿把「龄未满」写成串行 return false（AND），并把「无效 pid / 内容不可解析」写成
  //   return false（与「陈旧判定必须回收」（回收=true）的要求相反），直接击穿陈旧锁自愈。
  // 返回 { stale, raw } 携带"陈旧判定时观测到的原始内容"，供 acquireScopedLock
  //   以 quarantine 捕获比对（避免 TOCTOU 误删替换活锁）；raw 为 null 表示观测时不可读。
  let s;
  try { s = fs.statSync(lockPath); } catch { return { stale: false, raw: null }; }  // 锁已消失→走正常重试
  const ageFull = (Date.now() - s.mtimeMs >= LOCK_STALE_MS);  // mtime 龄项
  let meta = null, timeFull = false;
  const raw = (() => { try { return fs.readFileSync(lockPath, 'utf8'); } catch { return null; } })();
  if (raw !== null) {
    try {
      meta = JSON.parse(raw);
      if (typeof meta.time === 'number') timeFull = (Date.now() - meta.time >= LOCK_STALE_MS);  // time 龄项
    } catch { /* 内容不可解析→交龄判定（仅看 mtime 项） */ }
  }
  // 见墓碑即时判 stale：released:true 由释放方在 unlink 失败后 best-effort 写入——释放失败
  //   不意味进程退出，持有者 pid 可能持续存活；墓碑是全体竞争者都可靠识别的已释放声明，
  //   故绕过两龄项与 pid 探活判活；回收仍走既有 quarantine 内容绑定，观测后继任活锁照旧
  //   受 CONTENT_MISMATCH 保护（内容逐字比对，继任者写入的 {pid,time} 无 released 键必不命中）。
  if (meta && meta.released === true) return { stale: true, raw };
  if (!ageFull && !timeFull) return { stale: false, raw };  // 两龄项均未满
  if (!meta || typeof meta.pid !== 'number' || !Number.isInteger(meta.pid) || meta.pid <= 0) return { stale: true, raw };  // 不可解析/无效 pid→回收
  // 自身遗留锁（pid === 本进程）且龄满 → 必判陈旧回收，杜绝 Windows 下 release 失败残留的永久孤儿锁与
  //   后续编辑/写入 2000ms 永久超时。process.kill(self,0) 恒返回存活（缺陷直接原因），故 self-pid 短路须位于探活之前；
  //   已通过 isStaleScopedLock 的龄满门，未龄满的本进程活锁仍判活不被误伤（fail-closed 不变）。
  if (meta && meta.pid === process.pid) return { stale: true, raw };
  try { process.kill(meta.pid, 0); return { stale: false, raw }; } catch (e) { return { stale: e.code === 'ESRCH', raw }; }
}
// 串行化陈旧锁回收：通过每个锁专属的 reaper 锁实现互斥回收，杜绝 TOCTOU 误删替换活锁。
function acquireReaperLock(reaperPath) {
  const token = crypto.randomUUID();
  const createFresh = () => {
    const fd = fs.openSync(reaperPath, 'wx');
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: Date.now(), token })); } catch { /* 写入失败不回收：openSync 'wx' 已占位，锁语义由存在性承担 */ }
    return { fd, token };
  };
  try {
    return createFresh();
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const v = isStaleScopedLock(reaperPath);
      if (v.stale) {
        // 严禁凭陈旧观测盲删：走内容绑定回收 helper——先 rename 至唯一隔离名再比对隔离件
        //   字节，unlink 只 targeting 唯一隔离件路径、公共路径仅经 rename 退场；消除
        //   「比对通过但继任者已接管公共路径」的比对→unlink 窗口（只能回收所观察到的旧实例）。
        if (v.raw === null) {
          // DESIGN-NOT-BUG: stderr 诊断写包内层 catch 是有意隔离——诊断写自身失败（EPIPE）
          //   时裸抛会击穿 acquireReaperLock 返回值协议；REAPER_HELD 语义不变。
          try { process.stderr.write(`[acquireReaperLock] 观测不可读，保留 reaper 锁: ${reaperPath}\n`); } catch { /* 诊断写失败不改判定 */ }
          return { code: 'REAPER_HELD' };
        }
        const r = reclaimStaleByObserved(reaperPath, v.raw);
        if (r.reclaimed) {
          try {
            return createFresh();
          } catch (e2) {
            return { code: (e2 && e2.code) || 'REAPER_BUSY' };
          }
        }
        // 未回收（ENOENT=他者已回收／失配=内容已变）：fail-closed 让位，调用方按其 deadline 重试。
        return { code: 'REAPER_HELD' };
      }
      return { code: 'REAPER_HELD' };
    }
    return { code: (e && e.code) || 'REAPER_ERROR' };
  }
}
// 内容绑定回收（单一事实源，acquireReaperLock/quarantineScopedLock 两陈旧回收分支共用）：
//   先把公共锁路径 rename 到唯一隔离名（原子退场；公共路径的存在性是唯一线性化面），
//   再对隔离件字节与观测原文逐字比对（TOCTOU 防误删闸，逐字比对不采 JSON 归一化——
//   锁内容由单写者一次写出，同一未变文件两次读到恒等字节串）。
//   匹配 → unlink 唯一隔离件路径（reaper 唯一 unlink 面，永不指向公共路径——
//   旧持有人退出后继任实例可能已接管公共路径）；
//   失配 → 以 linkSync 原子回贴（公共路径已有实例时 EEXIST 绝不覆盖；POSIX 下
//   renameSync 回贴会直接覆盖目的地，故不可用），失败保留隔离件字节为证。
//   返回 { reclaimed: true } 或 { code: 'MISSING_OBSERVATION'|'ENOENT'|'QUARANTINE_UNREADABLE'|'CONTENT_MISMATCH'|'CONTENT_MISMATCH_RESTORE_FAILED'|'RENAME_FAILED'|<fs 错误码> }。
function reclaimStaleByObserved(absPath, observedRaw) {
  if (observedRaw === null || observedRaw === undefined) return { code: 'MISSING_OBSERVATION' };
  const quarantinePath = absPath + '.stale-' + crypto.randomUUID();
  try {
    fs.renameSync(absPath, quarantinePath);
  } catch (e) {
    return { code: (e && e.code) || 'RENAME_FAILED' };
  }
  let quarantineRaw;
  try { quarantineRaw = fs.readFileSync(quarantinePath, 'utf8'); } catch { return { code: 'QUARANTINE_UNREADABLE' }; }
  if (quarantineRaw === null) {
    // 隔离件不可读：留证、不删、不回贴（回贴会在公共路径已有实例时覆盖之）。
    return { code: 'QUARANTINE_UNREADABLE' };
  }
  if (quarantineRaw === observedRaw) {
    try {
      fs.unlinkSync(quarantinePath);
    } catch (e) {
      // 隔离件 unlink 失败：公共路径已经 rename 退场、回收目标已达成；孤儿隔离件留证（罕见路径，stderr 可观测）。
      process.stderr.write(`[reclaimStaleByObserved] 隔离件 unlink 失败（孤儿留证）: ${e && e.code}\n`);
    }
    return { reclaimed: true };
  }
  // 失配：观测后内容已变（继任实例可能已接管）——link 原子回贴，公共路径已有实例时 EEXIST 绝不覆盖。
  //   fail-closed 铁律：公共路径已被占据（EEXIST ⇒ 隔离窗内有新持有者 wx 接管）时，
  //   绝不移动/驱逐占据者的锁——驱逐会令新持有者释放必经 NOT_OWNER、互斥被静默击穿。
  //   本分支保留占据者与隔离件双证据，仅返回 CONTENT_MISMATCH 让调用方按 fail-closed 让位。
  try {
    fs.linkSync(quarantinePath, absPath);
    try { fs.unlinkSync(quarantinePath); } catch { /* 回贴已就位；隔离件目录项清理失败不改判定 */ }
    return { code: 'CONTENT_MISMATCH' };
  } catch (e) {
    if (!e || e.code !== 'EEXIST') return { code: 'CONTENT_MISMATCH_RESTORE_FAILED' };
    return { code: 'CONTENT_MISMATCH' };
  }
}

function releaseReaperLock(reaperPath, fd, token) {
  if (typeof fd === 'number') {
    try { fs.closeSync(fd); } catch { /* fd 已失效则跳过，删除判定走盘面内容 */ }
  }
  // 仅当盘面内容仍匹配本次 token 才删；否则视为他者替换活锁，close fd 保留不删。
  let cur;
  try { cur = JSON.parse(fs.readFileSync(reaperPath, 'utf8')); } catch { cur = null; }
  if (cur && cur.token === token) {
    try { fs.unlinkSync(reaperPath); } catch { /* 删除失败不抛：释放方无重试语义，孤儿锁由 reaper 兜底 */ }
  }
}
// 回收状态模型：lockPath 的合法删除者只有两类——
//   ① 持 reaper 锁的回收者（reaper 锁只互斥回收者，不互斥持有者 createFresh）；
//   ② 经 pid+time 校验的持有者本人释放（锁陈旧判定蕴含持有者 pid 已死/无效，死进程不再执行释放路径）。
//   已覆盖格（逐字内容比对 currentRaw===observedRaw 证明）：读前继任者重建——锁内容由
//   acquireScopedLock 单写者为 {pid, time:Date.now()}，继任者 pid/time 必异、内容必相异，
//   必然命中 CONTENT_MISMATCH 而保留。
//   残余已关闭：比对与删除改为「先 rename 至唯一隔离名、比对隔离件字节、
//   unlink 只 targeting 隔离件」——公共路径在比对前已原子退场，比对后窗内的继任接管
//   触及的是隔离件之外的路径，回收对象恒为所观察旧实例（reclaimStaleByObserved，
//   确定性交错证明见 checks/scoped-edit-mode-selftest.mjs 的交错证明用例）。
//   全部失败分支（MISSING_OBSERVATION / CONTENT_MISMATCH / REAPER_BUSY / UNLINK_BUSY）一律
//   原样保留锁文件，绝不解除继任者保护。本函数经 module.exports 导出供单元级状态模型测试直驱。
function quarantineScopedLock(lockPath, observedRaw) {
  // DESIGN-NOT-BUG: 观测不可读时放弃回收是 fail-closed 有意设计。
  //   "quarantine 时再读"＝以观测窗之后的内容裁决回收，正是 reaper-restore-no-clobber 链修掉的
  //   TOCTOU 误删形态（他者可能已重建新活锁）。非永久不可恢复：acquire 每轮重新 statSync/
  //   readFileSync 观测（瞬态不可读下轮自愈），真不可读锁龄满后由 mtime 龄项走同一回收域。
  if (observedRaw === null || observedRaw === undefined) {
    process.stderr.write(`[quarantineScopedLock] 缺观测值，放弃回收: ${lockPath}\n`);
    return { code: 'MISSING_OBSERVATION' };
  }
  const reaperPath = lockPath + '.reaper';
  const reaper = acquireReaperLock(reaperPath);
  if (!reaper || typeof reaper.fd !== 'number') {
    return { code: (reaper && reaper.code) || 'REAPER_BUSY' };
  }
  try {
    // 内容绑定回收——先 rename 至唯一隔离名（公共路径原子退场），再对隔离件字节与
    //   观测原文逐字比对（DESIGN-NOT-BUG: 逐字比对是刻意设计，TOCTOU 防误删闸——锁内容由
    //   单写者一次写出，同一未变文件两次读到恒等字节串；不采 JSON 归一化）。
    //   匹配 → unlink 唯一隔离件路径（reaper 唯一 unlink 面）；
    //   失配 → link 原子回贴（公共路径已有实例时 EEXIST 绝不覆盖），失败保留隔离件字节为证。
    //   reaper 不再直接 unlink 公共锁路径：旧持有人退出、新持有人接管时只能回收所观察到的旧实例。
    const r = reclaimStaleByObserved(lockPath, observedRaw);
    if (r.reclaimed) return { deleted: true };
    return { code: r.code };
  } finally {
    releaseReaperLock(reaperPath, reaper.fd, reaper.token);
  }
}
function acquireScopedLock(lockPath) {
  const start = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      let wroteMeta = false;
      const meta = { pid: process.pid, time: Date.now() };
      try { fs.writeSync(fd, JSON.stringify(meta)); wroteMeta = true; } catch { /* 元数据写失败回退纯 mtime 判龄，不解除持锁 */ }
      return { fd, meta, wroteMeta };
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        const v = isStaleScopedLock(lockPath);
        if (v.stale) {
          // 回收路径同样受 deadline 约束（「回收成功仍受 deadline
          //   约束，防病态循环」）；回收失败（Windows 上 AV/索引器以无 FILE_SHARE_DELETE 方式
          //   打开锁 → renameSync EBUSY/EPERM；ACL 受限 → EACCES）时带 Atomics.wait 退避重试，
          //   到期 fail-closed 返回 timeout，杜绝 stale 分支无界忙轮询挂死单线程 server。
          if (Date.now() - start >= LOCK_TIMEOUT_MS) return { timeout: true };
          const q = quarantineScopedLock(lockPath, v.raw);
          if (q.code && q.code !== 'ENOENT') {
            scopedLockSleep(LOCK_RETRY_MS);
          }
          // ENOENT = 他者已先回收：立即重试（下一轮 openSync 视锁文件在场性再裁决，受 deadline 兜底）
          continue;
        }
        if (Date.now() - start >= LOCK_TIMEOUT_MS) return { timeout: true };
        scopedLockSleep(LOCK_RETRY_MS);
        continue;
      }
      return { error: e.message };
    }
  }
}
// releaseLock 身份校验（共用）：unlink 前必须确认锁的 pid+time 标识本进程本次持锁——
//   本进程 pid 在场且 time 与获取时一致 → 删除；元数据写失败（wroteMeta=false）时文件无时间戳
//   可比，仅当仍属本进程 pid 方可删；否则视为他者替换活锁，保留不删（调用方 close fd 即可，
//   POSIX 下他者锁以路径名存续，与捕获件无关）。
//   返回 { released, error? } 供调用方程序化审计释放结果（行为增量仅返回值，控制流不变）：
//   released=true 删除完成；error='ENOENT_GONE' 锁已被陈旧回收/并发释放（正常竞态，不打日志）；
//   error='NOT_OWNER' 他者替换活锁（既有静默保留语义）；error='NO_FD' 无 fd 可释放；
//   其余 error 为 unlinkSync 实际错误码（同时输出既有 stderr 日志，单源不重复）。
function releaseScopedLock(lockPath, lockFd, meta, wroteMeta) {
  if (lockFd === null) return { released: false, error: 'NO_FD' };
  try { fs.closeSync(lockFd); } catch { /* 已关闭 */ }
  // lockPath 恒为 scopedLockPath() 返回的字符串，删冗余 null 守卫。
  let cur = null;
  try { cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* 不可读/不可解析 */ }
  const mine = !!(cur && cur.pid === process.pid) && (wroteMeta ? (cur.time === meta.time) : true);
  if (!mine) return { released: false, error: 'NOT_OWNER' };
  // unlinkSync 失败（Windows EBUSY/EPERM/EACCES 等残留孤儿锁成因）须可观测，仅 ENOENT（已被陈旧回收/并发释放）静默。
  try {
    fs.unlinkSync(lockPath);
    return { released: true };
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      process.stderr.write(`[releaseScopedLock] unlinkSync 失败（可能残留孤儿锁）: ${e && e.code}\n`);
      // unlink 失败即打 mtime 老化戳，使下轮 acquire 经 mtime 龄项即时回收
      //   self-pid/死 pid 孤儿锁，消灭"未龄满判活" ~10s 空窗；utimes 失败静默回退龄满自然回收。
      //   不该触发域：ENOENT_GONE 不入本分支；NOT_OWNER 已早退，他者活锁 mtime 不被改写。残余窗口
      //   mine 校验读与本释放域写非原子，跨进程 swap + unlink 失败时 utimes 可能触及
      //   替换锁 mtime，受双龄项约束（JSON.time 新鲜 + pid 存活判活）不误伤健康竞争者，误伤仅
      //   wroteMeta=false 退化链，与既有锁协议同机进程互斥口径一致。
      try {
        const aged = new Date(Date.now() - LOCK_STALE_MS - 1000);
        fs.utimesSync(lockPath, aged, aged);
      } catch { /* 老化失败：龄满自然回收兜底 */ }
      // released 墓碑改写（best-effort）：把锁内容改写为 {pid,time,released:true}——竞争者
      //   读到墓碑即时判 stale（不论 pid 存活/龄闸满），经既有 quarantine 内容绑定回收，
      //   消灭「仅凭龄+死 pid 才回收」下活 pid 释放失败的永久占用窗口。墓碑写也失败
      //   （占用拒写）时回退到上方 mtime 老化戳龄满自然回收。
      //   残余窗口：mine 校验读与墓碑写非原子，跨进程 swap 后墓碑可能触及替换锁内容——
      //   替换锁由 acquire 以 wx 单写者写入且 unlink 失败即锁文件仍在场，swap 形态不可达；
      //   与既有 utimes 老化戳同机同风险口径。
      try {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), released: true }));
      } catch { /* 墓碑写失败：已打 mtime 老化戳，龄满自然回收兜底 */ }
    }
    return { released: false, error: (e && e.code === 'ENOENT') ? 'ENOENT_GONE' : ((e && e.code) || 'UNLINK_ERROR') };
  }
}
// 受控写/受控编辑共用守卫：filename 归一 → .kilo/plans/ 路径锁 → 符号链接祖先重锚 →
// 目标自身 lstat。返回 { ok: true, target, expectRoot, withinReal } 或 { ok: false, text }。
// write 与 edit 必须共用本函数，严禁复制两份（单一事实源）。
// all 档子实例（ROLE=subagent）写面谓词（词面层）：仅复审报告面（review/ 或 pr-review/ 之下，允许其下任意深度子路径）。
// 输入为已归一（反斜杠转正斜杠、resolveScopedPlanTarget 已拒 .. 与绝对路径）的相对路径。
// 退化输入语义：空串/仅前缀（"review/"）/前缀外（"a/review/x.md"、"reviews/x.md"）均判 false（fail-closed）。
// 注：本词面谓词不单独构成面闸——真实 junction/符号链接逃逸由 surfaceComponentsReal 拦截，两者经 subagentReviewSurfaceAllowed 合成。
function isSubagentReviewSurfacePath(rel) {
  // 首段经 surfaceFirstSeg 判定（大小写不敏感 FS 上折叠），与 surfaceComponentsReal /
  // reportSurfaceHit 共用同一谓词族——写/编/追/租约入口对同一实际目录给出同一角色判定。
  // 退化语义与旧一致：仅前缀（review/）、前缀外（a/review/x.md）均 false（fail-closed）。
  const s = String(rel || '');
  const first = surfaceFirstSeg(s);
  if (first !== 'review' && first !== 'pr-review') return false;
  const rest = s.slice(s.split('/')[0].length + 1);
  return rest.length > 0 && !rest.endsWith('/');
}
// 词法前缀闸可被"留在 .kilo/plans/ 内的 junction/符号链接"击穿（review→.kilo/plans
//   使 review/X.md 词面判真、字节却沿链接落到根主笔面）。故面闸判定必须吃"真实目录组件态"，
//   不吃纯词法 rel。lexRoot 与 resolveScopedPlanTarget 同一事实源（WORKSPACE/.kilo/plans）。
// 契约：逐段 lstat 目标 rel 的目录组件（末段文件名除外）——命中符号链接或 Windows junction
//   （lstatSync().isSymbolicLink()，探针 A 实测 junction 在此返 true）或非目录即 fail-closed；
//   某目录段"尚未创建"即 return true 早停（mkdirSync(recursive) 将建真实目录，非经链接建到面外）。
// 退化输入：空串/仅前缀/首段非面由词面闸先拒，本函数不触达；目标文件自身链接由写盘前对 target 的 lstat 自检拦截（同文件内 write/edit 各自的写盘前复判点）。
// 不该触发域：main 实例（调用侧 ROLE==='subagent' 短路）、首建 review/、真实 review/ 下任意深度——均放行。
function planDirComponentsReal(lexRoot, rel) {
  if (typeof rel !== 'string' || !rel) return false;
  const segs = rel.split('/');
  if (segs[segs.length - 1] === '') return false;
  let cur = lexRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st; try { st = fs.lstatSync(cur); } catch (e) { if (e.code === 'ENOENT') return true; return false; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}
function surfaceComponentsReal(lexRoot, rel) {
  const segs = rel.split('/');
  // 首段与 isSubagentReviewSurfacePath 同一折叠；后续段 join 用原大小写 segs[i]
  //   （大小写不敏感 FS 上 lstat 自然命中同一实际目录，真实组件核验语义不变）。
  const firstSeg = fsCaseInsensitive() ? segs[0].toLowerCase() : segs[0];
  if (segs.length < 2 || (firstSeg !== 'review' && firstSeg !== 'pr-review')) return false;
  return planDirComponentsReal(lexRoot, rel);
}
// 写面闸唯一消费点：词面 ∩ 真实（单一事实源，write/edit/append 三路 + 建目录前后/写盘前后共用同一谓词，
//   杜绝视图-执行分叉）。WORKSPACE 为模块级 const，lexRoot 解析与 resolveScopedPlanTarget 恒等。
function subagentReviewSurfaceAllowed(g) {
  return isSubagentReviewSurfacePath(g.rel) && surfaceComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel);
}
function realDirInsideReviewSurface(expectRoot, realDir) {
  if (!expectRoot || !realDir) return true;
  const relDir = path.relative(expectRoot, realDir).replace(/\\/g, '/');
  if (!relDir || relDir === '.') return false;
  return isSubagentReviewSurfacePath(relDir + '/_.md');
}
function mainPlanSurfaceAllowed(g) {
  if (!g || typeof g.rel !== 'string' || !g.rel) return false;
  if (isSubagentReviewSurfacePath(g.rel)) return false;
  return planDirComponentsReal(path.resolve(WORKSPACE, '.kilo', 'plans'), g.rel);
}
// —— 受控写原子事务 helper（write/edit/append 三路共用，单一事实源；禁止再内联第二套 temp 写法）——
//   统一 LANDER 哨兵正则（非空无空白标识 + 末行独立整行）：createOnly 半成品判定与 append 续写消费同一判据。
const LANDER_CONTINUE_SENTINEL_RE = /<!--\s*LANDER:CONTINUE:\S+\s*-->\s*$/;
//   subagent 不再提供的沙箱工具集：tools/list 不注册、tools/call 落到统一 -32601（main 实例不受影响）。
const SUBAGENT_RETIRED_TOOLS = new Set(['exec_sandboxed_command', 'copy_into_sandbox']);
function hasTrailingLanderSentinel(text) {
  // 契约「末行独立整行」：哨兵须独占文件末个非空行（行首仅容空白），拒绝 `正文 <!-- … -->` 同行内联形态。
  return /(?:^|\r?\n)[ \t]*<!--\s*LANDER:CONTINUE:\S+\s*-->[ \t]*(?:\r?\n)*$/.test(String(text || ''));
}
// 哨兵标识捕获（与 hasTrailingLanderSentinel 同源判据「行首锚定的独立整行」、带捕获组）——
//   追加强制提取内容 X / 正文 Y；行末内联形态（正文 + 哨兵注释同行）不匹配，返回 null。
const LANDER_SENTINEL_ID_RE = /^<!--\s*LANDER:CONTINUE:(\S+)\s*-->[ \t]*$/;
function trailingLanderSentinelId(text) {
  const ls = String(text || '').split(/\r?\n/);
  for (let i = ls.length - 1; i >= 0; i -= 1) {
    const t = ls[i].trim();
    if (!t) continue;
    const m = LANDER_SENTINEL_ID_RE.exec(t);
    return m ? m[1] : null;
  }
  return null;
}
// 服务端强制纯谓词（可单测直驱）。判定顺序：形态闸（模式无关，置前）——内容含完整哨兵
// 形态计数 >1，或有形态而无合法末行哨兵 → SENTINEL_SHAPE_INVALID（尾随文字/中段双携）；
// 零形态（清哨兵段/纯内容）→通过；非 expectSentinel 模式形态合法即通过（无消费对）；
// 历史表不可读→fail-closed；X===Y→碰撞；X∈历史→重放。
// historyState：'ok'|'unreadable'（ENOENT 由调用方归一为 'ok'+空表）；mode：'expectSentinel'|'tail'。
const SENTINEL_FORM_RE = /<!--\s*LANDER:CONTINUE:\S+\s*-->/g;
function evaluateSentinelContinuation(curText, contentText, historyIds, historyState, mode) {
  const src = String(contentText || '');
  const forms = src.match(SENTINEL_FORM_RE) || [];
  const x = trailingLanderSentinelId(src);
  if (forms.length === 0) return { ok: true };
  if (forms.length > 1 || x === null) return { ok: false, reason: 'SENTINEL_SHAPE_INVALID' };
  if (mode !== 'expectSentinel') return { ok: true, id: x };
  if (historyState === 'unreadable') return { ok: false, reason: 'SENTINEL_HISTORY_UNREADABLE' };
  const y = trailingLanderSentinelId(curText);
  if (x === y) return { ok: false, reason: 'SENTINEL_ID_COLLISION' };
  if (Array.isArray(historyIds) && historyIds.includes(x)) return { ok: false, reason: 'SENTINEL_ID_REPLAY' };
  return { ok: true, id: x };
}
// 哨兵历史 sidecar（服务器内部状态，与目标同目录同名前缀；不属任何用户面扫描域）。有界截断、原子替换写。
const SENTINEL_HISTORY_LIMIT = 64;
function sentinelHistoryPath(targetAbs) { return targetAbs + '.sentinel-history.json'; }
function readSentinelHistory(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { state: 'empty', ids: [] }; return { state: 'unreadable', ids: [] }; }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string' && v.length > 0)) return { state: 'unreadable', ids: [] };
    return { state: 'ok', ids: parsed };
  } catch { return { state: 'unreadable', ids: [] }; }
}
function writeSentinelHistoryAtomic(p, ids) {
  try {
    const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(ids) + '\n', 'utf8');
    fs.renameSync(tmp, p);
    return true;
  } catch { return false; }
}
//   独占创建：目标 openSync('wx') 为线性化点；取得 fd 后任一写入/flush 失败 → 仅清理本次自己创建的目标
//   （created 标志保证不会删除竞态下由他者创建的同名目标），fd 恒关闭。
function writeExclusivePath(target, content, createMode) {
  let fd = null;
  let created = false;
  try {
    fd = createMode === undefined ? fs.openSync(target, 'wx') : fs.openSync(target, 'wx', createMode);
    created = true;
    fs.writeFileSync(fd, content, { encoding: 'utf8' });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 清理路径 close 失败不掩盖原始错误 */ } }
    if (created) { try { fs.unlinkSync(target); } catch { /* 清理路径 unlink 失败不掩盖原始错误 */ } }
    throw err;
  }
}
//   原子替换：同目录唯一临时件（.name.<tag>-<uuid>.tmp）完整写入并继承 mode，再 renameSync 替换目录项；
//   ENOSPC/部分写/rename 失败均不动旧目标（temp 已尽力清理），旧状态只在 renameSync 成功时退场。
function atomicReplacePath(target, content, tag, mode = null) {
  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + tag + '-' + crypto.randomUUID() + '.tmp');
  let finalMode = mode;
  if (finalMode === null) {
    try { finalMode = fs.statSync(target).mode & 0o777; }
    catch { finalMode = 0o666 & ~process.umask(); }
  }
  try {
    // 临时件先以 0600 私有创建写正文，换名前无条件定权到目标最终 mode。
    writeExclusivePath(tmp, content, 0o600);
    fs.chmodSync(tmp, finalMode);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 临时件清理失败不掩盖原始错误 */ }
    throw err;
  }
}
function resolveScopedPlanTarget(filename) {
  // 归一口径为单一 canonical rel——反斜杠转正斜杠后剥离冗余 `./` 前缀（可重复），
  //   使 `./review/x.md`、`review\x.md`、`review/x.md` 三形态收敛到同一 rel 串；
  //   后续校验与成功返回统一消费该 canonical rel（view/execution 同源）。
  let rel = String(filename || '').replace(/\\/g, '/');
  while (rel.startsWith('./')) rel = rel.slice(2);
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..') || !rel.endsWith('.md')) {
    return { ok: false, text: '[受控写拦截] filename 必须为 .kilo/plans/ 下相对 .md 路径。', rel: null };
  }
  const root = path.resolve(WORKSPACE, '.kilo', 'plans');
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { ok: false, text: '[受控写拦截] 目标越出 .kilo/plans/。' };
  }
  // 攻击面台账 block@ 闸名锚对齐：本文件须逐字可检——resolveScopedPlanTarget、scopedLockPath、
  //   isStaleScopedLock、acquireScopedLock、scoped-edit-count-guard、
  //   scoped-edit-expected-count-domain、符号链接、主代理/未知调用方不得直接编辑计划文件。
  //   其中 scopedLockPath/isStaleScopedLock/acquireScopedLock 由下方模块级锁原语引入，
  //   write 取锁与 edit 取锁共用同一套标识，台账 block@ 断言因此可复跑命中。
  // 符号链接二次判定（祖先重锚版）：此前实现以 realpathSync(root) 为对照基准，存在两处失明——
  //   ① `.kilo` 整体为指向区外的链接时，realRoot 与 realParent 同在区外且互为前缀（区外 plans
  //      预建时直接判等放行），root 尚不存在时 realRoot 为 null，判定被整体跳过；
  //   ② `link/sub/x.md` 中段 link 指区外而 sub 未创建时 realParent 为 null，判定跳过，
  //      随后 mkdirSync(recursive) 直接把 sub 建到区外并写盘。
  // 新口径：基准锚"真实工作区派生的 expectRoot"（与 root 的词法路径解耦，
  //   root 在场与否、是否经链接解析均不参与判据），对 target 父路径取最近存在祖先三态判定：
  //   a) 祖先在 expectRoot 内或其下 → 放行（正常路径）；
  //   b) 祖先是 expectRoot 自身祖先且仍在工作区真实根内 → 放行（plans 尚未创建的合法首写）；
  //   c) 其余（含祖先经链接落到区外、WORKSPACE 无法解析）→ fail-closed 拒绝。
  const withinReal = (p, base) => p === base || p.startsWith(base + path.sep);
  const nearestReal = (p) => { let c = p; for (;;) { try { return fs.realpathSync(c); } catch { const up = path.dirname(c); if (up === c) return null; c = up; } } };
  const realWs = nearestReal(WORKSPACE);
  const expectRoot = realWs ? path.join(realWs, '.kilo', 'plans') : null;
  const anc = nearestReal(path.dirname(target));
  if (!realWs || !anc || !(withinReal(anc, expectRoot) || (withinReal(expectRoot, anc) && withinReal(anc, realWs)))) {
    return { ok: false, text: '[受控写拦截] 目标经符号链接越出 .kilo/plans/。' };
  }
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      return { ok: false, text: '[受控写拦截] 目标文件为符号链接，禁止写入。' };
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // 成功返回携带归一化 rel，供 write/edit 两路写面闸共用（面闸与目标解析同源事实）。
  return { ok: true, target, expectRoot, withinReal, rel };
}

if (require.main === module) {
  startServer();
}

// =========================================================================
//   【 临时实验环境（T 盘沙箱）内核原语（进程内自足，零 HTTP 依赖） 】
//   原自 mcp/webui.js 整体迁入：webui 端点与 MCP exec_sandboxed_command
//   共享同一套实现；沙箱执行不再绑定 WebUI 进程存活。
// =========================================================================

// 物理目录锚定在用户级目录，不污染任何工作区
const VIRTUAL_DRIVE_DIR = path.join(KILO_USER_DIR, 'virtual-t');
const VIRTUAL_DRIVE_TMP = path.join(VIRTUAL_DRIVE_DIR, 'tmp');

// 确保 README.md 自动落盘
function ensureVirtualDriveReadme() {
  const readmePath = path.join(VIRTUAL_DRIVE_DIR, 'README.md');
  if (!fs.existsSync(readmePath)) {
    const content = [
      '# 虚拟 T: 盘临时实验环境 (Scratch Sandbox)',
      '',
      '> 这是一个由 Plan-Governor 自动挂载的临时实验盘符，用于执行高危命令推演、脚本测试与构建验证。',
      '',
      '## 1. 物理位置与特性',
      '- **物理真实路径**：`' + VIRTUAL_DRIVE_DIR + '`',
      '- **工作区防误伤**：在此盘内执行 `rm -rf`、`node -e`、`npm install` 不会影响主项目仓库；',
      '- **环境变量重定向**：`HOME`、`USERPROFILE`、`TEMP`、`TMP` 均已重定向至本盘符内的 `tmp/` 目录。',
      '',
      '## 2. 诚实安全声明（不承诺隔离）',
      '- 本通道为**防误操作的工作目录替代品**，不是安全隔离边界；',
      '- 进程以当前用户权限运行，`PATH` 环境变量保留；环境内脚本**依然有权以绝对路径读取当前用户的所有文件**；',
      '- 如需对恶意代码进行对抗性安全隔离，请使用 Windows Sandbox 或容器技术。',
      '',
      '## 3. 卸载盘符命令',
      '如需手动解除挂载，在终端运行：',
      '```cmd',
      'subst T: /D',
      '```',
      '（卸载后盘符消失，但物理文件依然保留在用户目录中，可手动清理）。',
      ''
    ].join('\n');
    fs.writeFileSync(readmePath, content, 'utf8');
  }
}

// 确保 T: 盘映射与目录就绪
// 挂载重定向：T: 被他方映射占用时**保留他方映射**（不拆除、不重挂——占用方可能是其他
//   进程/会话的合法使用）；最终确认判 mounted=false → drive 回退物理目录。
function ensureVirtualDrive() {
  if (!fs.existsSync(VIRTUAL_DRIVE_DIR)) fs.mkdirSync(VIRTUAL_DRIVE_DIR, { recursive: true });
  if (!fs.existsSync(VIRTUAL_DRIVE_TMP)) fs.mkdirSync(VIRTUAL_DRIVE_TMP, { recursive: true });
  ensureVirtualDriveReadme();

  let mounted = false;
  if (process.platform === 'win32') {
    try {
      let out = '';
      try { out = execSync('subst', { encoding: 'utf8' }) || ''; } catch { out = ''; }
      // 解析既有 T: 映射目标；形如 "T:\\: => C:\\some\\path"
      const tm = out.match(/^T:\\: => (.+)$/m);
      if (tm) {
        const existing = path.resolve(tm[1].trim());
        if (existing.toLowerCase() !== VIRTUAL_DRIVE_DIR.toLowerCase()) {
          // T: 被他方映射占用：不动作（不 /D、不重挂），落到最终确认判 mounted=false，
          //   drive 回退物理目录（VIRTUAL_DRIVE_DIR），复制回执侧天然引用物理路径。
        }
      } else {
        try { execSync('subst T: "' + VIRTUAL_DRIVE_DIR + '"'); } catch { /* 挂载失败走降级 */ }
      }
      // 最终确认：T: 是否已指向规范目录
      let final = '';
      try { final = execSync('subst', { encoding: 'utf8' }) || ''; } catch { final = ''; }
      const fm = final.match(/^T:\\: => (.+)$/m);
      mounted = !!fm && path.resolve(fm[1].trim()).toLowerCase() === VIRTUAL_DRIVE_DIR.toLowerCase();
    } catch {
      // subst 整体不可用（如权限不足），降级为直接使用物理目录
      mounted = false;
    }
  }
  return {
    mounted,
    drive: mounted ? 'T:' : VIRTUAL_DRIVE_DIR,
    physicalPath: VIRTUAL_DRIVE_DIR,
    readmePath: path.join(VIRTUAL_DRIVE_DIR, 'README.md'),
  };
}

// 默认路径防误伤护栏（拦截命令字面量中跨出 T 盘的路径形态，防误伤工作区与家目录）
// 拦五类：① Windows 盘符（含绝对、驱动器相对 C:foo、裸盘符 C:）② POSIX 根 / ③ .. 上跳 ④ UNC ⑤ 写逃逸标志
// 豁免：T:/t: 自身引用、/dev/null、http(s):// 等 URL（避免误伤 git clone / npm view）
// 诚实边界：本护栏为纯词法扫描，只拦"命令字面量中的路径形态"；
//   解释器运行时动态构造的路径（node -e 内拼接/解码、powershell 变量展开）不在防线内，
//   该限制已写入 README 与工具 description，属公开披露的固有属性而非缺陷。
const DEVNULL_RE = /(?:\d*>{1,2}|<)\s*\/dev\/null/g;
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// 沙箱物理根的归一比较形（豁免专用；大小写与分隔符不敏感，以路径分隔符为界）
const SANDBOX_ROOT_NORM = VIRTUAL_DRIVE_DIR.replace(/[\\/]/g, '/').toLowerCase();

// 沙箱调用方身份闸（纵深防御，默认关闭）：
//   仅在 MCP_SANDBOX_REQUIRE_CALLER=1 时生效，要求调用方显式声明 args.caller，
//   且该 caller 命中 MCP_SANDBOX_ALLOW_CALLERS（逗号分隔，默认 primary）。
//   关闭时恒放行——用于按平台注入能力后仍能区分「主编排」与「只读复审角色」。
function sandboxCallerAllowed(args) {
  if (String(process.env.MCP_SANDBOX_REQUIRE_CALLER || '') !== '1') return true;
  const allow = String(process.env.MCP_SANDBOX_ALLOW_CALLERS || 'primary')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return allow.includes(String((args && args.caller) || '').trim());
}

function sandboxEscape(rawCmd, driveInfo) {
  const cmd = String(rawCmd || '').replace(DEVNULL_RE, ' ');
  const hits = new Set();
  for (const rawTok of cmd.split(/\s+/)) {
    if (!rawTok) continue;
    // 剥掉 --k=v 的选项前缀，取路径本体再判
    let tok = rawTok;
    const eq = tok.indexOf('=');
    if (/^-/.test(tok) && eq > 0) tok = tok.slice(eq + 1);
    // 引号剥离须先于一切 ^ 锚定判定：整 token 被引号包裹时（`"--prefix=/"`）^ 会失配
    tok = tok.replace(/^["']+|["']+$/g, '');
    if (!tok) continue;
    // 豁免：URL（http:// https:// 等）
    if (URL_RE.test(tok)) continue;
    // ③ .. 上跳（相对路径中任一层）——必须前置于 T: 豁免：
    //    先判 T: 会让 `T:/../..` 整 token 跳过后续全部规则，而 virtual-t 的物理父目录
    //    恰是 KILO_USER_DIR（policy-key / governor-policy.json / WebUI 管理令牌所在）。
    //    注：此处刻意不写出该令牌的文件名字面量——探针套件的源码字面量断言以「源码不含该文件名字面量」
    //    证明 governor 从不读取管理令牌；注释里出现字面量会让该断言假红（本处只解释，不读取）。
    if (/(^|[\\/])\.\.([\\/]|$)/.test(tok)) { hits.add(rawTok); continue; }
    // 豁免：指向 T: 自身（T:\、T:/、T:），且不含 .. 段（.. 已在上方拦截）。
    // T: 豁免仅在 driveInfo 确认 mounted 时成立；降级态（T: 被他方占用或状态不可知）
    // T: 指向外部目标，命令不得依赖之，引用一律按越界处理（fail-closed）。
    // driveInfo 缺省（不传）时行为与旧一致——向后兼容导出面与既有探针。
    if ((!driveInfo || driveInfo.mounted !== false) && /^[Tt]:[\\/]?/i.test(tok)) continue;
    // 豁免：沙箱物理根 VIRTUAL_DRIVE_DIR 及其内（分隔符归一 + 小写比较；须以路径分隔符为界——
    //   virtual-t2、virtual-tb 等同前缀兄弟目录不豁免）。降级模式（subst 不可用）下 exec cwd 即此目录，
    //   不豁免则复制回执/绝对自引用全被死拦；挂载模式下同样放行（T: 形与物理形指向同一区域，无新增攻击面：
    //   .. 前置规则已封死借物理前缀上跳信任根，父目录本体不在豁免内）。
    const tokNorm = tok.replace(/[\\/]/g, '/').toLowerCase();
    if (tokNorm === SANDBOX_ROOT_NORM || tokNorm.startsWith(SANDBOX_ROOT_NORM + '/')) continue;
    // ① Windows 盘符三形态：绝对 C:\x 或 C:/x、驱动器相对 C:foo、裸盘符 C:
    //    （T: 豁免已在上方先行处理；任何以盘符前缀开头的 token 均视为越界）
    if (/^[A-Za-z]:/.test(tok)) { hits.add(rawTok); continue; }
    // ④ UNC
    if (tok.startsWith('\\\\')) { hits.add(rawTok); continue; }
    // ② POSIX 绝对路径（含 /etc /proc /sys 与 msys 盘根 /）
    if (tok.startsWith('/')) { hits.add(rawTok); continue; }
    // ⑤ 写逃逸参数显式指向根（判剥离引号后的视图，与上方同源，避免 rawTok 的 ^ 失配）
    if (/^(?:-C|--directory|--root|--prefix|--output)(?:=\/|=\.\.|[= ]$)/.test(tok)) { hits.add(rawTok); continue; }
  }
  // 整串兜底扫描：补 token 锚定的盲区——`node -e "…readFileSync('D:/x')"` 剥引号后整 token
  //   以代码开头，token 开头锚定（^[A-Za-z]:）对串内盘符漏判。先剥 URL 字面量
  //   （http(s):// 的 "s:/" 会假命中，沿用 URL_RE 的 scheme 语义），再抓串内任意位置的
  //   越界盘符；要求盘符后紧跟路径分隔符，避免扩大 `a:b` 类盘符相对形态的既有命中面；T: 豁免与既有规则不动。
  const noUrl = cmd.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ');
  // 沙箱物理根豁免（与 token 循环同一口径）：本扫描只负向排除 T:，会对其余盘符域的 VDIR 绝对
  //   路径再命中一次、抵消 token 层豁免。故在 matchAll 前从待扫串剥离 VDIR 两分隔形态字面量（段尾以路径分隔符
  //   或在串尾结束，故 virtual-t2 等兄弟目录与其父目录 KILO_USER_DIR 均不在剥离面内）。
  //   注：VDIR_LIT 用 SANDBOX_ROOT_NORM（正斜杠归一形）为基，对 noUrl 做 `[\\/]→/` 预归一，
  //   以保证正斜杠形与反斜杠形均被剥离（此前只剥离反斜杠形导致 fwd/instring 两正例恒红）。
  const noFwd = noUrl.replace(/[\\/]/g, '/');
  const ESC_NORM = SANDBOX_ROOT_NORM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const noVdir = noFwd.replace(new RegExp(ESC_NORM + '(?=[/]|$)', 'gi'), ' ');
  // 整串兜底扫描在降级态不再排除 T:（T: 指向外部）；VDIR 字面量剥离逻辑不变（物理根豁免恒立）。
  const driveScanRe = (!driveInfo || driveInfo.mounted !== false) ? /\b(?![Tt]:)[A-Za-z]:[\\/]/g : /\b[A-Za-z]:[\\/]/g;
  for (const m of noVdir.matchAll(driveScanRe)) hits.add(m[0]);
  return [...hits];
}

// —— 沙盒销毁护栏 ——
// 范围界定（唯一目标：盘消失，不拦盘内清理）：
//   拦：subst <盘符>: /D（拆盘符）、format <盘符>:（格式化盘符）、
//       rmdir|rd /s 命中盘根、递归/强制删除直指盘根（rm -rf T:\ 等）。
//   不拦：盘内一切文件级清理（rm -rf <子目录> / rm -f <文件> / rmdir <子目录> /
//       Remove-Item -Recurse <子目录> / node -e 删文件等）——清理方案无穷尽，
//       词法黑名单拦不住，强行罗列只制造误伤与假安全感。
// 盘根唯一口径：T:\ / T:/ / virtual-t 三种字面形态之一，且紧邻递归/强制删除语义。
// 注意：尾部不得用 \b —— `T:\` 与 `T:` 以反斜杠/冒号结尾（非词字符），\b 永不成立会整条漏拦；
//   改用 (?:$|[\s|;&]) 收尾，允许串尾或跟随分隔符/命令连接符；中段用非贪婪 [^\n]*? 收紧跨度。
const SANDBOX_DESTROY_PATTERNS = [
  // 顺序即口径：`/d` 专形排首位，保证 `subst T: /D` 的归因串不因新增泛形而漂移
  //   （既有断言 h-destroy-blocks 与 sandbox-guard-both-armed-subst-d 都按该署名核对）。
  /\bsubst\s+[A-Za-z]:\s*\/d\b/i,
  // 泛形：任何"subst + 盘符"都属盘符域变更（建挂/拆挂同为机器全局副作用），
  //   不再要求 `/D` 字面量——`subst T: "/D"`、`subst T: D:\somewhere` 同族必须落网。
  /\bsubst\s+[A-Za-z]:/i,
  /\bdiskpart\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\b(?:rmdir|rd)\s+\/s\b[^\n]*?(?:T:[\\/]?|virtual-t)\s*(?:$|[\s|;&])/i,
  /\b(?:rm|rmdir|rd|del|erase|remove-item)\s+(?:-[a-z]*\s+)*(?:-[a-z]*[rf][a-z]*|-[a-z]*[rf][a-z]*\s+)*(?:\/[sq]\s+)*[^\n]*?(?:T:[\\/]?|virtual-t)\s*(?:$|[\s|;&])/i,
];

function sandboxDestroyHit(rawCmd) {
  const cmd = String(rawCmd || '');
  for (const re of SANDBOX_DESTROY_PATTERNS) {
    if (re.test(cmd)) return re.source;
  }
  return null;
}

// 沙箱执行内核（进程内自足）：护栏 → 审计 → child_process.exec。
//   返回 Promise，成功形态 { ok, escaped:false, exitCode, stdout, stderr, durationMs, targetCwd, shell }，
//   拦截形态 { ok:false, escaped:true, gateType:'path_guard', hits, error }——
//   响应字段与 webui /api/sandbox/exec 契约一致。
//   审计字段口径：event:'sandbox_exec'、role:'webui-sandbox'。
function sandboxExec(command, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    // 结构硬闸（沙箱通道，先于两道词法护栏与任何挂载）：命令含 `$` 或反引号一律拒。
    //   销毁护栏与路径护栏都是词法判定，而 ANSI-C 引号（$'\057D'）、参数展开（$D）、
    //   命令替换与前置赋值（D=/D subst T: $D）都在 bash 执行期才改写 token 边界——
    //   判定视图看到的是字面量，执行视图看到的却是 /D，两闸同时失明。
    //   与主通道结构硬闸 0.5 同一 fail-closed 哲学：拒绝不需要理解载荷，逐一建模不收敛。
    if (/\$|`/.test(command)) {
      resolve({
        ok: false,
        escaped: true,
        gateType: 'sandbox_expand_guard',
        hits: [],
        error: '沙箱结构闸拦截：命令含展开构造（$ 或反引号）。展开在执行期改写命令 token 边界，会使销毁护栏与路径护栏的词法判定整体失效，故一律拒绝；请改写为不含变量、命令替换与 ANSI-C 引号的平铺命令。'
      });
      return;
    }
    // 销毁护栏：置于 ensureVirtualDrive() 之前——拦截路径必须零副作用，
    //   否则拦截 subst T: /D 的过程本身会先让内核跑一次拆挂-重挂（自相矛盾）。
    //   置于 sandboxEscape 之前是为了归因准确：sandboxEscape 对 T: 有显式豁免，
    //   subst T: /D 会命中其中的 POSIX 根规则（/D），应归因 destroy_guard 而非 path_guard。
    const destroyHit = sandboxDestroyHit(command);
    if (destroyHit) {
      appendAuditRecord({
        event: 'sandbox_exec',
        command,
        role: 'webui-sandbox',
        workspace: WORKSPACE,
        sessionId: null,
        allowed: false,
        gateType: 'destroy_guard',
        reason: '沙盒销毁护栏拦截：禁止拆盘/删盘根/格式化盘符（' + destroyHit + '）',
        hits: [destroyHit],
        timestamp: new Date().toISOString(),
      });
      resolve({
        ok: false,
        escaped: true,
        gateType: 'destroy_guard',
        hits: [destroyHit],
        error: '沙盒销毁护栏拦截：虚拟 T: 盘为机器全局共享资源，禁止经沙箱通道拆盘符、删除盘根或格式化盘符；盘内文件清理不受限制。销毁（subst T: /D）请由用户在宿主终端手工执行。'
      });
      return;
    }
    const driveInfo = ensureVirtualDrive();
    const hits = sandboxEscape(command, driveInfo);
    if (hits.length > 0) {
      // 护栏命中：拦截并记审计（受 MCP_AUDIT_LOG=1 门控，未开启时静默跳过——预期行为）
      appendAuditRecord({
        event: 'sandbox_exec',
        command,
        role: 'webui-sandbox',
        workspace: WORKSPACE,
        sessionId: null,
        allowed: false,
        gateType: 'path_guard',
        reason: '默认路径护栏拦截：命令包含跨出沙箱的路径 (' + hits.join(', ') + ')',
        hits,
        timestamp: new Date().toISOString(),
      });
      resolve({
        ok: false,
        escaped: true,
        gateType: 'path_guard',
        hits,
        error: '默认路径护栏拦截：禁止引用除 T: 以外的绝对路径或 .. 上跳以保护主工作区。命中: ' + hits.join('、')
      });
      return;
    }

    const t0 = Date.now();
    const targetCwd = driveInfo.mounted ? 'T:\\' : driveInfo.physicalPath;
    const timeoutSecs = Math.min(600, Math.max(1, Number(o.timeout_seconds) || 60));

    // 重定向 HOME / USERPROFILE / TEMP；VIRTUAL_DRIVE 声明跟随挂载态——
    //   降级态声明物理目录，杜绝 env 驱动写经无条件 'T:' 穿透第三方映射
    //   （命令体无盘符词元时 sandboxEscape 扫不到，声明面必须自洽）。
    const sbEnv = Object.assign({}, process.env, {
      HOME: targetCwd,
      USERPROFILE: targetCwd,
      TEMP: VIRTUAL_DRIVE_TMP,
      TMP: VIRTUAL_DRIVE_TMP,
      VIRTUAL_DRIVE: driveInfo.mounted ? 'T:' : driveInfo.physicalPath
    });

    // 显式分发 Git Bash（与主通道 resolveShellForCommand 同族逻辑），
    //   保证 rm/cat/管道等 POSIX 语义在 Windows 下可用；探测失败降级 COMSPEC 并标注。
    const shellInfo = resolveShellForCommand(false, command);
    if (shellInfo.denied) {
      resolve({ ok: false, escaped: false, error: shellInfo.denied, targetCwd, durationMs: Date.now() - t0, shell: null });
      return;
    }
    const sandboxShell = shellInfo.shell;
    const sandboxShellDisplay = shellInfo.displayShell;

    // stdin EOF 收口：与 exec_guarded_command 同源修复（exec() 子进程 stdin 未关闭管道，
    //   读 stdin 的命令烧满 timeout）。立即 end() 造即时 EOF；EPIPE 防护兜住极快退出。
    const sandboxChild = exec(command, {
      cwd: targetCwd,
      timeout: timeoutSecs * 1000,
      maxBuffer: 4 * 1024 * 1024,
      env: sbEnv,
      shell: sandboxShell
    }, (error, stdout, stderr) => {
      const exitCode = error ? (error.code !== undefined ? error.code : 1) : 0;
      const durationMs = Date.now() - t0;
      appendAuditRecord({
        event: 'sandbox_exec',
        command,
        role: 'webui-sandbox',
        workspace: WORKSPACE,
        sessionId: null,
        allowed: true,
        gateType: 'allow',
        exitCode,
        durationMs,
        dispatchedShell: sandboxShellDisplay,
        stdoutBytes: (stdout || '').length,
        stderrBytes: (stderr || '').length,
        timestamp: new Date(t0).toISOString(),
      });
      resolve({
        ok: true,
        escaped: false,
        exitCode,
        stdout: stdout || '',
        stderr: stderr || '',
        durationMs,
        targetCwd,
        shell: sandboxShellDisplay
      });
    });
    if (sandboxChild && sandboxChild.stdin) {
      sandboxChild.stdin.on('error', () => { /* 子进程极快退出时 EPIPE/ERR_STREAM_DESTROYED 忽略 */ });
      sandboxChild.stdin.end();
    }
  });
}

module.exports = {
  auditCommand,
  deriveGateType,
  hardenGitDiffCommand,
  loadPolicy,
  signPolicy,
  canonicalPolicy,
  effectiveAllowKeys,
  effectiveDenyKeys,
  appendAuditRecord,
  verifyLockfileHash,
  prepareVerifyDeps,
  verifyKillTree,
  buildVerifyResultRow,
  expandVerifyTargets,
  resolveTestLauncher,
  runTestDetached,
  runVerifyOne,
  sanitizedGitEnv,
  detectBashOnlySyntax,
  gitBashTrustedRoots,
  pwshTrustedRoots,
  VERIFY_TEST_ENV_ALLOW,
  buildVerifyTestEnv,
  verifyLauncherDeny,
  resolveBodyLeaseCandidates,
  acquireScopedLock,
  releaseScopedLock,
  quarantineScopedLock,
  enforceActiveLeaseHolder,
  evaluateSentinelContinuation,
  trailingLanderSentinelId,
  isSubagentReviewSurfacePath,
  surfaceComponentsReal,
  reportSurfaceHit,
  leaseTargetSegmentGuard,
  readVerifiedMode,
  resolveShellForCommand,
  ensureVirtualDrive,
  ensureVirtualDriveReadme,
  sandboxEscape,
  sandboxExec,
  sandboxCopyInto,
  resolveInsideWorkspace,
  sandboxDestroyHit,
  SANDBOX_DESTROY_PATTERNS,
  safeWorkdir,
  quoteMask,
  dequote,
  maskQuotedRegions,
  matchKey,
  hasPwshStage,
  ALLOW_KEYS,
  DENY_KEYS,
  FORBIDDEN_KEYS,
  PWSH_CMDLET_PREFIXES,
  WORKSPACE,
  MODE_DIR,
  POLICY_KEY_FILE,
  POLICY_FILE,
  AUDIT_LOG_FILE,
  AUDIT_LOG_DIR,
  KILO_USER_DIR,
  stripDeviceNamespace,
  encodeJsonRpcLine,
  createStdioLineFramer,
  VIRTUAL_DRIVE_DIR,
  VIRTUAL_DRIVE_TMP,
};
