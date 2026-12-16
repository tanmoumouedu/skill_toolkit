#!/usr/bin/env node
/**
 * webui.js —— Plan-Governor WebUI 工作台（零 npm 依赖、零构建步骤；SPA 外置为 webui-client.html）
 *
 * 运行：node mcp/webui.js   （默认 http://127.0.0.1:3300，可用 MCP_WEBUI_PORT 改端口）
 *
 * 包含：
 *   1. Node 原生 HTTP 服务（127.0.0.1 绑定、Host 校验、Bearer Token 守卫、2-Step Challenge 放宽确认）
 *   2. 真实策略读写与 HMAC-SHA256 签名热重载（落盘 ~/.config/kilo/governor-policy.json）
 *   3. 真实裁决端点（调用生产 plan-governor.js 的 auditCommand）
 *   4. 真实 bash 审计流水（读 ~/.config/kilo/governor-audit.jsonl，事件全量记录，会话字段恒空）
 *   5. 真实回归实机执行（异步作业模型 spawn mcp/tests/plan-governor-regress.mjs）
 *   6. 外置 SPA（webui-client.html：5 套主题 × 41 CSS 变量、38 个 Lucide 矢量图标、4 大工作台）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

// —— 启动序 1：环境守卫（阻断 AI 经受控 MCP 终端自举拉起本服务而提权）——
if (process.env.MCP_ROLE) {
  process.stderr.write('[webui] 拒绝启动：检测到受控 MCP 环境（MCP_ROLE）。请在普通终端启动。\n');
  process.exit(2);
}

// —— 启动序 2：工作区锚定（必须先 chdir 再 require，否则内核 WORKSPACE/MODE_DIR 会锚错 cwd）——
const REPO_ROOT = path.resolve(__dirname, '..');
process.chdir(REPO_ROOT);

// —— 启动序 3：引入生产内核 ——
const governor = require('./plan-governor.js');
const { createRevisions, persistAtomic, withPolicyLock } = require('./webui-state.js');
const revisions = createRevisions(() => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(governor.POLICY_FILE)).digest('hex'); }
  catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
});

const PORT = Number(process.env.MCP_WEBUI_PORT || process.env.ADMIN_PORT || 3300);

// —— 启动序 4：生成单枚 admin token，写入用户级 Kilo 配置目录（与审计流/密钥同源）——
const TOKEN_DIR = path.join(os.homedir(), '.config', 'kilo');
try { fs.mkdirSync(TOKEN_DIR, { recursive: true }); } catch { /* 目录已存在 */ }
// —— 首轮凭证独占创建（fail-closed）——
// 独占创建（wx）消除首轮双实例互踩竞态；EEXIST 时回读已完整发布的凭证继续使用；
// 写入最终失败且取不到已发布凭证 → 非 0 退出、不启动服务（服务若带内存 token 启动，
//   MCP/调用方读文件将永远拿不到对应凭证，属静默故障面）。
const TOKEN_VALID_RE = /^[0-9a-f]{64}$/;
// 凭证残件有界清扫：无效改名残件（.invalid-<hex>，隔离审计用）与崩溃残留临时件（.tmp-<hex>）
//   此前没有任何回收路径，目录随重启单调增长。每族按 mtime 只保留最近 KEEP 个，其余删除；
//   保留窗口足以覆盖并发实例在途的临时件（同一时刻活跃残件远小于窗口）。全程尽力而为、
//   逐项吞错——清扫失败绝不影响凭证主流程。fsImpl 参数化（与状态模块单源同款，可注入）。
const TOKEN_RESIDUE_KEEP = 5;
function pruneTokenResidues(fsImpl, dirPath, baseName, keep) {
  for (const suffix of ['.invalid-', '.tmp-']) {
    let names;
    try { names = fsImpl.readdirSync(dirPath); } catch { continue; }
    const residues = [];
    for (const name of names) {
      if (typeof name !== 'string' || !name.startsWith(baseName + suffix)) continue;
      try { residues.push({ name, mtimeMs: fsImpl.statSync(path.join(dirPath, name)).mtimeMs }); } catch { continue; }
    }
    if (residues.length <= keep) continue;
    residues.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of residues.slice(keep)) {
      try { fsImpl.unlinkSync(path.join(dirPath, entry.name)); } catch { /* 尽力而为 */ }
    }
  }
}
// =========================================================================
// /api/status 审计统计读侧有界化——偏移增量计数
// =========================================================================
// 选型理由（二选一取「偏移增量计数」而非「有界尾读+近似标记」）：auditRecordCount 为前端
// 既有契约字段，改为近似值即破坏计数语义还须新增契约字段（auditRecordCountApprox）；
// 增量计数保持精确记录语义（非空行＝记录，与旧全量 split 逐行一致），每轮轮询工作量
// 仅 O(新增字节)；文件截断或 ino 变化（轮转换件）触发一次全量重算（只在文件生命周期
// 边界发生）。写侧轮转由 plan-governor.js 侧独立负责，本处只读。
// 不变量：AUDIT_COUNT_CACHE.count 只含「以换行结束的完整行」计数；tail 为 offset 至已扫描
// 位置间的未终结尾串（不含换行），返回计数时非空白 tail 记 1 条——与旧全量 split 语义逐行一致。
const AUDIT_COUNT_CACHE = { ino: null, offset: 0, count: 0, tail: '' };
function countAuditRecordsCached(fsImpl, filePath, cache) {
  const MAX_TAIL_BYTES = 8 * 1024 * 1024;  // 单条记录行上限：审计记录为单行 JSON，超限视为异常流水
  const countNonEmptyLines = (s) => s.split(/\r?\n/).filter((l) => l.trim() !== '').length;
  let st;
  try { st = fsImpl.statSync(filePath); }
  catch (e) { if (!e || e.code === 'ENOENT') return { exists: false, count: null }; throw e; }
  if (!st || typeof st.isFile !== 'function' || !st.isFile()) return { exists: false, count: null };
  if (cache.ino !== st.ino || st.size < cache.offset) {
    // 首次 / 截断 / 换 ino：全量重算一次（文件生命周期边界）。
    const text = fsImpl.readFileSync(filePath, 'utf8');
    const lastNl = text.lastIndexOf('\n');
    const processed = lastNl === -1 ? '' : text.slice(0, lastNl + 1);
    cache.count = countNonEmptyLines(processed);
    cache.tail = lastNl === -1 ? text : text.slice(lastNl + 1);
    cache.offset = Buffer.byteLength(processed, 'utf8');
    cache.ino = st.ino;
  }
  if (Buffer.byteLength(cache.tail, 'utf8') > MAX_TAIL_BYTES) throw new Error('audit-tail-overflow');
  if (st.size > cache.offset) {
    // 仅读取新增区间（offset..size），分块推进防单次大分配。work = O(st.size - offset)。
    const CHUNK = 4 * 1024 * 1024;
    const target = st.size - cache.offset;
    const chunks = [];
    let total = 0;
    const fd = fsImpl.openSync(filePath, 'r');
    try {
      while (total < target) {
        const buf = Buffer.alloc(Math.min(CHUNK, target - total));
        const got = fsImpl.readSync(fd, buf, 0, buf.length, cache.offset + total);
        if (!got) break;
        chunks.push(got === buf.length ? buf : buf.subarray(0, got));
        total += got;
      }
    } finally { fsImpl.closeSync(fd); }
    if (total > 0) {
      const text = Buffer.concat(chunks).toString('utf8');
      const lastNl = text.lastIndexOf('\n');
      if (lastNl === -1) {
        cache.tail = text;  // 新增区间仍无完整行：全部留作 tail
      } else {
        const processed = text.slice(0, lastNl + 1);
        // tail 恒不含换行，故本次完整行全部为新增行，累加无重复。
        cache.count += countNonEmptyLines(processed);
        cache.tail = text.slice(lastNl + 1);
        cache.offset += Buffer.byteLength(processed, 'utf8');
      }
    }
  }
  if (Buffer.byteLength(cache.tail, 'utf8') > MAX_TAIL_BYTES) throw new Error('audit-tail-overflow');
  return { exists: true, count: cache.count + (/\S/.test(cache.tail) ? 1 : 0) };
}

// 初始化自愈——原实现在 existing 无效后直写正名（wx）→ 首轮 openSync 与 write 之间崩溃
//   留下 0 字节/半写残件后，后续每次重启都走 EEXIST→回读 rival 仍无效→exit 5 死路（永不愈）；
//   且直写正名非原子，并发读者（MCP 侧读同一文件鉴权）可读到半写内容。
//   修复：无效残件先改名隔离（.invalid-<随机hex>，唯一名天然不覆盖；ENOENT 容错），再一次重试——
//   tmp 文件（wx、0600、完整内容）→回读校验→linkSync(tmp, 正名) 原子发布（EEXIST 即并发竞者
//   刚发布，回读复用其凭证）→unlink tmp。最终失败仍 exit 5（拒绝启动语义不变）。
function ensureTokenFile(filePath, label) {
  const attemptPublish = (generated) => {
    const tmpPath = filePath + '.tmp-' + crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(tmpPath, generated, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      const back = fs.readFileSync(tmpPath, 'utf8').trim();
      if (!TOKEN_VALID_RE.test(back)) throw new Error('临时件写后回读校验失败');
      try {
        fs.linkSync(tmpPath, filePath);  // 原子发布：读者永远只见「不存在」或「完整内容」
      } catch (e) {
        if (e && e.code === 'EEXIST') {
          // 并发竞者实例刚发布了凭证：回读其已发布凭证继续使用（复用优先语义不变）。
          const rival = fs.readFileSync(filePath, 'utf8').trim();
          if (TOKEN_VALID_RE.test(rival)) return rival;
          throw e;
        }
        // 不支持硬链接的文件系统（EPERM/ENOSYS 等）：降级为 wx 直写正名（旧路径语义）。
        //   直写同样要与硬链接路径对称处理竞者：若直写撞 EEXIST（回读与直写之间竞者刚
        //   发布），回读其凭证——有效则复用（本次临时件由 finally 清理），无效才上抛。
        try {
          fs.writeFileSync(filePath, generated, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        } catch (writeError) {
          if (writeError && writeError.code === 'EEXIST') {
            const rival = fs.readFileSync(filePath, 'utf8').trim();
            if (TOKEN_VALID_RE.test(rival)) return rival;
          }
          throw writeError;
        }
      }
      const published = fs.readFileSync(filePath, 'utf8').trim();
      if (!TOKEN_VALID_RE.test(published)) throw new Error('发布后回读未取得有效凭证');
      return published;
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* 临时件清理失败不改判定 */ }
    }
  };
  let existing = '';
  let readOk = false;
  try { existing = fs.readFileSync(filePath, 'utf8').trim(); readOk = true; } catch { /* 不存在或不可读则进入创建流程 */ }
  if (TOKEN_VALID_RE.test(existing)) return existing;  // 有效凭证复用优先（语义不变）
  try {
    if (readOk) {
      // 无效残件（0 字节/半写/损坏）：改名隔离后进入重试发布流程——唯一名天然不覆盖；
      // ENOENT（竞者已同步隔离/删除）容错；其他错误不阻断，发布流程的 EEXIST 分支兜底复用竞者凭证。
      try { fs.renameSync(filePath, filePath + '.invalid-' + crypto.randomBytes(6).toString('hex')); } catch { /* ENOENT 等容错 */ }
    }
    return attemptPublish(crypto.randomBytes(32).toString('hex'));
  } catch (e) {
    process.stderr.write('[webui] ' + label + ' 凭证初始化失败，拒绝启动: ' + (e && e.message ? e.message : String(e)) + '\n');
    process.exit(5);
  }
}

// —— 启动序 4a：Admin Token 复用优先（不再每次启动轮换；浏览器已存 token 跨重启有效）——
// 信任边界如实声明：本机信任模型下 AI 有宿主 shell，能读/改本文件与 webui.js 本身，
//   token 只防误用与无关本地进程，不防蓄意绕过（那需要不同的威胁模型）。
let ADMIN_TOKEN = ensureTokenFile(path.join(TOKEN_DIR, 'webui-token.txt'), 'Admin Token');
// —— 启动序 5：生成 Sandbox 专用窄权限凭证（仅允许调用 /api/sandbox/exec，AI 进程只读此文件）——
// 复用优先：文件已存在则沿用旧值，避免双 WebUI 实例竞态互踩导致 MCP 侧读到失效 Token。
const SANDBOX_TOKEN_FILE = path.join(TOKEN_DIR, 'webui-sandbox-token.txt');
let SANDBOX_TOKEN = ensureTokenFile(SANDBOX_TOKEN_FILE, 'Sandbox Token');
// 凭证目录残件有界清扫（两族凭证各扫一遍；best-effort，见函数注释）。
pruneTokenResidues(fs, TOKEN_DIR, 'webui-token.txt', TOKEN_RESIDUE_KEEP);
pruneTokenResidues(fs, TOKEN_DIR, 'webui-sandbox-token.txt', TOKEN_RESIDUE_KEEP);

// 放宽确认挑战表：challengeId -> { payload, code, expiresAt, attempts }
const challenges = new Map();
// 策略确认全局失败计数与锁定窗口（跨挑战累计；成功确认不重置——锁定窗内失败即锁）。
let policyFailures = 0;
let policyLockedUntil = 0;
// 放宽验证会话：一次成功验证后 60s 内的后续放宽操作免重复输码（单例）
let relaxSession = null;

// 异步回归作业（单例）
let regressJob = null;
// 回归作业挂起判定上限：回归脚本（plan-governor-regress.mjs）正常耗时为分钟量级
//  （前端文案亦自述"耗时分钟量级"），10 分钟为宽松兜底上限，不误杀正常执行。
// 到期先置非终态 'stopping' 再整树终止（见 run-regress 处理），close 收敛后才入终态。
const REGRESS_JOB_TIMEOUT_MS = 10 * 60 * 1000;
// 测试 harness 注入缝——MCP_WEBUI_REGRESS_TIMEOUT_MS 覆盖期限（非法值回退默认），
//   仅影响本服务实例，默认路径语义不变。
const _regressTimeoutEnv = Number(process.env.MCP_WEBUI_REGRESS_TIMEOUT_MS || '');
const REGRESS_JOB_DEADLINE_MS = Number.isFinite(_regressTimeoutEnv) && _regressTimeoutEnv > 0
  ? _regressTimeoutEnv : REGRESS_JOB_TIMEOUT_MS;
// 进入 stopping 后的有界兜底——taskkill 失败/close 不来时强制收敛，绝不永久锁死。
const STOPPING_FALLBACK_MS = 5 * 1000;
// 回归脚本入口路径——/api/status 探活与 /api/run-regress 缺失守卫共用同一路径源。
// MCP_WEBUI_REGRESS_SCRIPT 为测试 harness 注入缝（自测拉起合成脚本）；未设时默认路径不变。
const REGRESS_SCRIPT_PATH = process.env.MCP_WEBUI_REGRESS_SCRIPT
  ? path.resolve(REPO_ROOT, process.env.MCP_WEBUI_REGRESS_SCRIPT)
  : path.join(REPO_ROOT, 'mcp', 'tests', 'plan-governor-regress.mjs');

// close 收敛纯函数（可单测）——终态字段计算与闭包状态解耦，三分支：
//  (0,null)→done/code；(null,signal)→done/1 且 signal 随行——被信号终止（taskkill 直杀、
//  OS 崩溃恢复等外部 kill）时原码丢弃 signal → code null → 终态快照 exitCode:null，
//  令 followJob 的 Number.isInteger(exitCode) 闸恒返 message 分支（归档终态报告不可显示）；
//  (null,null)→收敛为整数退出码（极端 close 也绝不产出 null 退出码）。
function settleOnClose(code, signal) {
  if (code === null && signal) {
    return {
      status: 'done', exitCode: 1, signal: String(signal),
      note: '\n[webui] 回归进程被信号终止，退出码归一为 1（原始信号=' + signal + '，详见快照 signal 字段）'
    };
  }
  if (Number.isInteger(code)) {
    return { status: 'done', exitCode: code, signal: null, note: '' };
  }
  return {
    status: 'done', exitCode: 1, signal: null,
    note: '\n[webui] 回归进程退出事件未取得退出码与信号名，退出码归一为 1'
  };
}

// 回归作业有界完成簿（jobId → 终态快照）——已完成但结果尚未被客户端取走的作业
//   不因新回归作业整体覆盖 regressJob 而即时失效（否则旧 jobId 的 GET 即 404，
//   客户端 followJob 收到 notFound 后静默丢失最终退出码与输出）。
//   快照保留 jobId/status/exitCode/signal/stdout/stderr/durationMs/truncated/startedAt 全字段
//   （增补 signal；客户端契约不变），另附 finishedAt 供 TTL 判定。容量与 TTL 双重逐出，防内存无界增长。
const completedJobs = new Map();
const COMPLETED_JOB_CAPACITY = 8;
const COMPLETED_JOB_TTL_MS = 30 * 60 * 1000;
function archiveCompletedJob(job) {
  const now = Date.now();
  for (const [id, rec] of completedJobs.entries()) {
    if (now - rec.finishedAt >= COMPLETED_JOB_TTL_MS) completedJobs.delete(id);
  }
  completedJobs.set(job.jobId, {
    jobId: job.jobId, status: job.status, exitCode: job.exitCode, signal: job.signal || null,
    stdout: job.stdout, stderr: job.stderr, durationMs: job.durationMs,
    truncated: job.truncated, startedAt: job.startedAt, finishedAt: now
  });
  while (completedJobs.size > COMPLETED_JOB_CAPACITY) {
    completedJobs.delete(completedJobs.keys().next().value);  // Map 保插入序：逐出最旧
  }
}
function pruneCompletedJobs() {
  const now = Date.now();
  for (const [id, rec] of completedJobs.entries()) {
    if (now - rec.finishedAt >= COMPLETED_JOB_TTL_MS) completedJobs.delete(id);
  }
}

// =========================================================================
//         【 临时实验环境（T 盘沙箱）：内核原语已迁入 plan-governor.js 】
// =========================================================================
// ensureVirtualDrive / ensureVirtualDriveReadme / sandboxEscape / sandboxExec
// 全部由 plan-governor.js 进程内导出（与 MCP exec_sandboxed_command 共享同一套实现，
// 去重防漂移）；本文件仅经 governor.* 调用。
// webui.js 的 VIRTUAL_DRIVE_LETTER 旧死常量（无任何引用）随迁移一并删除。

// 15 族结构硬闸出厂元数据（只读展示，锁定不可禁用）
const STRUCTURE_GATES = [
  { id: 'gate-0.5', name: '展开构造硬闸 ($ / 反引号)', pattern: '$ 或 `', desc: 'bash 展开可改写命令 token 边界，一律拒绝', fatal: true },
  { id: 'gate-0.5b', name: '花括号 / 浪号 / 通配符展开硬闸 ({a,b} ~ * ?)', pattern: '展开族元字符', desc: '执行时刻展开令裁决视图与执行视图分叉，一律拒绝', fatal: true },
  { id: 'gate-0.5c', name: '前置环境变量赋值闸 (VAR=val)', pattern: '^VAR=val', desc: 'GIT_PAGER / PAGER / BASH_ENV 可绕过参数闸派生外部进程，一律拒绝', fatal: true },
  { id: 'gate-0.6', name: '命令包装前缀闸 (command/env/nohup/eval/sh/bash)', pattern: '包装前缀族', desc: '把真命令推到参数位使黑名单前缀匹配失效，一律拒绝', fatal: true },
  { id: 'gate-0', name: 'pwsh / powershell -c 包装闸', pattern: 'powershell -c', desc: '解释器内联执行即任意命令通道，逐段拦截', fatal: true },
  { id: 'gate-0.7', name: 'pwsh 子表达式 / 脚本块 / @ 包裹 / 智能引号闸', pattern: '[(){}@]\u2018\u2019\u201A\u201B\u201C\u201D\u201E（pwsh 掩码视图）', desc: 'pwsh 参数位 ( ) 立即求值、{ } 延迟绑定、@( / @{ 包裹构造，或 Unicode 引号定界符使引号视图与执行视图分叉，均可在参数位执行任意命令；仅 cmdlet 路由段判定，引号内为 pwsh 字面量', fatal: true },
  { id: 'gate-1', name: '黑名单绝对阻断闸 (' + governor.DENY_KEYS.length + ' 键)', pattern: 'DENY_KEYS (' + governor.DENY_KEYS.length + ')', desc: '破坏性与状态写操作严禁执行，全角色全模式死拦', fatal: true },
  { id: 'gate-1.5', name: 'Git 别名执行面写入闸 (git config 写形态)', pattern: 'git config 写形态', desc: '防止定义 !cmd 别名形成任意命令通道', fatal: true },
  { id: 'gate-2', name: '禁入清单绝对阻断闸 (' + governor.FORBIDDEN_KEYS.length + ' 键)', pattern: 'FORBIDDEN_KEYS (' + governor.FORBIDDEN_KEYS.length + ')', desc: '隐式写能力或管道任意执行风险，一律 deny', fatal: true },
  { id: 'gate-3.5', name: '--output 写逃逸参数闸', pattern: '--output', desc: '禁止只读命令携带输出重定向参数写盘', fatal: false },
  { id: 'gate-3.6', name: '外部进程派生参数闸 (--open* / --pre* / --textconv / --filters / --ext-diff / --paginate / -O / git -c)', pattern: '派生参数族 / 执行面键注入', desc: '只读命令不得派生外部进程', fatal: true },
  { id: 'gate-3.8', name: '跨工作区路径闸 (路径越界实解析)', pattern: '盘符绝对 / POSIX 绝对 / UNC / .. 上跳', desc: '命令字面量中的路径经 resolve 后超出工作区一律拦截', fatal: true },
  { id: 'gate-3.7', name: '时钟写入闸 (date -s / hwclock / timedatectl)', pattern: 'date 只读白名单（默认即写）+ 时钟设置写形态', desc: 'date 仅放行只读形态，其余参数一律按写拒（宁可误伤）；读时间允许，改系统/硬件时钟一律拒绝（防打穿模式新鲜度判定）', fatal: true },
  { id: 'gate-3', name: '复合 / 链式连接符硬闸 (; & && || 换行)', pattern: '[;&|\\n]', desc: '必须拆为单行单命令逐条执行', fatal: true },
  { id: 'gate-4', name: '非平铺字符硬闸 (< > $() 反引号)', pattern: '非平铺字符', desc: '写操作走宿主专用编辑工具', fatal: true }
];

function cleanExpiredChallenges() {
  const now = Date.now();
  for (const [id, c] of challenges.entries()) {
    if (c.expiresAt <= now) challenges.delete(id);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 累积 Buffer 而非字符串：`buf += d`（String + Buffer）会对每个 data 分片独立
    // toString('utf8')，多字节字符跨 TCP 分片边界时被裂成 U+FFFD。改为攒 Buffer、
    // 末尾一次性 concat + 解码，保证 UTF-8 字节序列完整还原。上限按字节计。
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      chunks.push(d);
      size += d.length;
      if (size > 1024 * 1024) {
        req.destroy();
        reject(new Error('请求体过大（上限 1MB）'));
        return;
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, code, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    // 不下发 ACAO：本服务自带同源 SPA，通配 CORS 会让本机任意网页跨源读取策略与审计流水。
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS'
  });
  res.end(payload);
}

// Token 校验：定长比较，失败不回显任何细节
function verifyToken(req) {
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+([0-9a-fA-F]{64})$/);
  if (!m) return false;
  try {
    const a = Buffer.from(m[1].toLowerCase(), 'hex');
    const b = Buffer.from(ADMIN_TOKEN.toLowerCase(), 'hex');
    if (a.length !== 32 || b.length !== 32) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// 校验 Sandbox 专用凭证（或 Admin 凭证均可执行）
function verifySandboxToken(req) {
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+([0-9a-fA-F]{64})$/);
  if (!m) return false;
  try {
    const tok = Buffer.from(m[1].toLowerCase(), 'hex');
    if (tok.length !== 32) return false;
    const isSb = crypto.timingSafeEqual(tok, Buffer.from(SANDBOX_TOKEN.toLowerCase(), 'hex'));
    const isAdm = crypto.timingSafeEqual(tok, Buffer.from(ADMIN_TOKEN.toLowerCase(), 'hex'));
    return isSb || isAdm;
  } catch {
    return false;
  }
}

// 磁盘策略验签单源——复用 governor.signPolicy + POLICY_KEY_FILE，判定与 plan-governor.js
//   loadPolicy 同款（timingSafeEqual 定长比较）。GET/PUT 读取原始 disk 后必须经本函数验签
//   通过，才可采用 disk.customAllow/customDeny；验签失败/密钥缺失/JSON 损坏/顶层非对象一律
//   返回 false，调用方据此回退空数组（出厂基线）。绝不把未验签磁盘列表作为可回写快照——
//   否则磁盘被改为含危险 customAllow 且 HMAC 无效时，loadPolicy 忽略（运行时不生效），
//   但 UI 仍渲染为生效列表，用户任意「收紧」操作回传完整列表 → persistPolicyFile 重签落盘
//   → 篡改条目转为运行时有效（绕过验签攻击链）。
function verifyPolicySignature(disk) {
  if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return false;
  let key;
  try { key = fs.readFileSync(governor.POLICY_KEY_FILE, 'utf8').trim(); } catch { return false; }
  const sig = typeof disk.sig === 'string' ? disk.sig.toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  let expect;
  try { expect = governor.signPolicy(disk, key); } catch { return false; }
  if (!/^[0-9a-f]{64}$/.test(expect)) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expect, 'hex'));
  } catch { return false; }
}

// 原子落盘：先写唯一临时件再 rename，避免半写状态被内核热重载读到；
// 1391：临时文件名携 crypto 随机 nonce（每次提交独占）——固定共享 .tmp 路径会令
//   并发保存互踩（后写截断先写、rename ENOENT 崩溃或半写字节入正名）；失败清理
//   临时件并上抛（服务器层 500 兜底不变），旧目标逐字不变。
function persistPolicyFile(payload) {
  const key = fs.readFileSync(governor.POLICY_KEY_FILE, 'utf8').trim();
  const sig = governor.signPolicy(payload, key);
  const toWrite = {
    version: 1,
    updatedAt: new Date().toISOString(),
    customAllow: Array.isArray(payload.customAllow) ? payload.customAllow : [],
    customDeny: Array.isArray(payload.customDeny) ? payload.customDeny : [],
    sig
  };
  const modeDir = path.dirname(governor.POLICY_FILE);
  if (!fs.existsSync(modeDir)) fs.mkdirSync(modeDir, { recursive: true });
  persistAtomic(fs, governor.POLICY_FILE, JSON.stringify(toWrite, null, 2), crypto.randomBytes(6).toString('hex'));
  revisions.committed();
  challenges.clear();
  relaxSession = null;
  return { persisted: true, signatureValid: true, policyPath: governor.POLICY_FILE, sig };
}

// 1394：策略提交临界区——跨进程锁内复校 revision 后再 persist（PUT 两写入点唯一接线）。
//   stale＝revision 已漂移（409）；busy＝锁超时（429）；无并发时有效提交语义不变。
const POLICY_LOCK_FILE = path.join(path.dirname(governor.POLICY_FILE), '.policy.lock');
function commitPolicyUnderLock(nextAllow, nextDeny, sourceRevision, relaxGrant) {
  try {
    return withPolicyLock(fs, POLICY_LOCK_FILE, () => {
      if (relaxGrant) {
        const state = revisions.inspect(relaxGrant, Date.now(), policyLockedUntil);
        if (state !== 'ok') return { grantState: state };
      } else if (sourceRevision !== revisions.capture()) {
        return { stale: true };
      }
      return { persisted: persistPolicyFile({ customAllow: nextAllow, customDeny: nextDeny }) };
    });
  } catch (e) {
    if (e && e.code === 'EAGAIN') return { busy: true };
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  // Host 校验（防 DNS 重绑定 / 局域网旁路）
  const host = String(req.headers['host'] || '');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: 仅允许本地访问 (127.0.0.1 / localhost)');
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      // 同上：OPTIONS 预检亦不下发 ACAO（本服务不接受跨源调用，SPA 为同源）。
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS'
    });
    res.end();
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, 'http://' + host).pathname;
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request: 畸形请求 URL');
    return;
  }

  try {
    if (req.method === 'GET' && pathname === '/webui-state.js') {
      const script = fs.readFileSync(path.join(__dirname, 'webui-state.js'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(script);
      return;
    }
    if (req.method === 'GET' && pathname === '/') {
      const body = Buffer.from(CLIENT_HTML, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store'
      });
      res.end(body);
      return;
    }

    // —— 状态：workspace / modeDir 一律取自内核导出，不用 process.cwd() 重算 ——
    if (req.method === 'GET' && pathname === '/api/status') {
      let auditRecordCount = null;
      let auditFileExists = false;
      try {
        // 偏移增量计数缓存——前端 10s 轮询下全量读入随审计流水单调增长（O(文件大小)/次）；
        // 增量计数使工作量降为 O(新增字节)，计数语义不变（见 countAuditRecordsCached 定义处注释）。
        const counted = countAuditRecordsCached(fs, governor.AUDIT_LOG_FILE, AUDIT_COUNT_CACHE);
        auditFileExists = counted.exists;
        auditRecordCount = counted.count;
      } catch { auditRecordCount = null; }
      sendJson(res, 200, {
        workspace: governor.WORKSPACE,
        modeDir: governor.MODE_DIR,
        policyPath: governor.POLICY_FILE,
        auditPath: governor.AUDIT_LOG_FILE,
        auditEnabled: process.env.MCP_AUDIT_LOG === '1',
        auditFileExists: auditFileExists,
        auditRecordCount: auditRecordCount,
        regressScriptAvailable: fs.existsSync(REGRESS_SCRIPT_PATH),
        port: PORT
      });
      return;
    }

    // —— 策略读取 ——
    if (req.method === 'GET' && pathname === '/api/policy') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。策略全表（含签名串）属敏感读取面，需与写入面同等鉴权。' });
        return;
      }
      // revision 与本响应内容绑定同一快照：readIdentity 会重读策略文件，故用两次
      // capture 夹住正文读取，两次一致即以该 revision 返回；三轮有界重读后仍漂移则
      // 直接返回 409（可重试冲突）——绝不返回「旧正文绑定新 revision」的不一致快照。
      // customAllow/customDeny 改由该次验签读取的 disk 原始内容派生（弃用
      //   loadPolicy 的 mtimeMs 键缓存字段）——内容变更而 mtime 未变时缓存会滞留
      //   旧列表，致响应策略与 revision 不同源。
      // disk 列表须经 governor 同款 HMAC 验签通过才可采用（见 verifyPolicySignature）；
      //   验签失败/密钥缺失/JSON 损坏一律回退空数组，signatureValid:false 仅供 UI 告警。
      // 每次读取先重置 disk/sig/signatureValid，杜绝读取失败残留前次旧值；最终 revision
      //   必须与所采用 disk 属同一次读取快照（revBefore===revAfter 才采信该轮）。三轮全漂移即
      //   返回 409，绝不返回「旧列表绑定新 revision」的不一致快照。
      let revision = '';
      let disk = null;
      let sig = '';
      let signatureValid = false;
      let snapshotConsistent = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        disk = null;
        sig = '';
        signatureValid = false;
        const revBefore = revisions.capture();
        try { disk = JSON.parse(fs.readFileSync(governor.POLICY_FILE, 'utf8')); } catch { /* 未落盘/损坏 */ }
        const revAfter = revisions.capture();
        if (revBefore === revAfter) {
          revision = revAfter;
          snapshotConsistent = true;
          sig = disk && typeof disk.sig === 'string' ? disk.sig : '';
          signatureValid = verifyPolicySignature(disk);
          break;
        }
        revision = revAfter;  // 本次读取漂移：记最新 revision 供下次读取，但本次 disk 不采信
      }
      if (!snapshotConsistent) {
        sendJson(res, 409, { error: '策略已变化，请刷新后重试' });
        return;
      }
      // 仅验签通过才把 disk 自定义列表作为可回写快照外泄；否则回退出厂空基线。
      const customAllowOut = signatureValid && Array.isArray(disk && disk.customAllow) ? disk.customAllow : [];
      const customDenyOut = signatureValid && Array.isArray(disk && disk.customDeny) ? disk.customDeny : [];

      sendJson(res, 200, {
        allow: governor.ALLOW_KEYS,
        deny: governor.DENY_KEYS,
        forbidden: governor.FORBIDDEN_KEYS,
        customAllow: customAllowOut,
        customDeny: customDenyOut,
        structureGates: STRUCTURE_GATES,
        signatureValid,
        policyPath: governor.POLICY_FILE,
        sig: sig,
        sigPersisted: !!sig,
        revision
      });
      return;
    }

    // —— 策略写入（需 Token；放宽类走 2-Step Challenge）——
    if (req.method === 'PUT' && pathname === '/api/policy') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。请在「策略配置」页录入终端输出的 Admin Token。' });
        return;
      }
      cleanExpiredChallenges();
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: '请求体非合规 JSON' });
        return;
      }

      const nextAllow = Array.isArray(payload.customAllow) ? payload.customAllow.map(String) : [];
      const nextDeny = Array.isArray(payload.customDeny) ? payload.customDeny.map(String) : [];
      // 客户端携带的页面快照 revision（GET /api/policy 响应附带）：携带时以其为
      //   sourceRevision——commitPolicyUnderLock 在策略锁内以当前版本逐字比对，不一致
      //   409 要求刷新，杜绝陈旧页面快照直接覆盖已保存规则；不带 revision 的旧客户端
      //   保持原有服务端自采行为（兼容）。
      const clientRevision = (typeof payload.revision === 'string' && payload.revision.trim()) ? payload.revision.trim() : '';
      // cur/isRelaxing 判定基准改为锁前重读原始文件解析（与 revisions.capture 同一
      //   内容快照：capture 前后夹读，两次一致才认定基准有效），不再依赖 loadPolicy 的
      //   mtimeMs 键缓存内容——内容变更而 mtime 未变时缓存基准会与 revision 快照脱节。
      //   锁内（commitPolicyUnderLock）的 sourceRevision 复校本就经 readIdentity 逐字比对
      //   文件内容 sha256，与本基准同源，无需改动。
      // 判定基准 cur 同样只采信验签通过的 disk 列表——验签失败回退空数组（出厂基线）。
      //   篡改条目因此被判为「新增 customAllow」即放宽，强制走 2-Step Challenge，
      //   不再被当作可静默落盘的收紧操作。
      const revBefore = revisions.capture();
      let disk = null;
      try { disk = JSON.parse(fs.readFileSync(governor.POLICY_FILE, 'utf8')); } catch { /* 未落盘/损坏 → 空基准 */ }
      const revRead = revisions.capture();
      if (revBefore !== revRead) { sendJson(res, 409, { error: '策略已变化，请刷新后重试' }); return; }
      const diskVerified = verifyPolicySignature(disk);
      const cur = {
        allow: diskVerified && Array.isArray(disk && disk.customAllow) ? disk.customAllow : [],
        deny: diskVerified && Array.isArray(disk && disk.customDeny) ? disk.customDeny : []
      };
      const sourceRevision = clientRevision || revRead;
      if (sourceRevision !== revisions.capture()) { sendJson(res, 409, { error: '策略已变化，请刷新后重试' }); return; }

      // 放宽判定：新增 customAllow 项 或 删除 customDeny 项
      const isRelaxing = nextAllow.some((a) => cur.allow.indexOf(a) === -1)
        || cur.deny.some((d) => nextDeny.indexOf(d) === -1);

      if (isRelaxing) {
        // 会话豁免绑定被确认变更的 payload 摘要（排序规范化后 SHA-256）：确认 A 不得授权 B；
        //   命中一次即失效，后续放宽重新走独立挑战。
        const relaxDigest = crypto.createHash('sha256').update(JSON.stringify({ customAllow: [...nextAllow].sort(), customDeny: [...nextDeny].sort() })).digest('hex');
        if (relaxSession && relaxSession.digest === relaxDigest && revisions.inspect(relaxSession, Date.now(), policyLockedUntil) === 'ok') {
          const committed = commitPolicyUnderLock(nextAllow, nextDeny, sourceRevision, relaxSession);
          if (committed.grantState === 'locked') {
            relaxSession = null;
            sendJson(res, 429, { error: '确认已锁定，请稍后再试。' });
            return;
          }
          if (committed.grantState === 'stale' || committed.stale) {
            relaxSession = null;
            sendJson(res, 409, { error: '策略已变化，请刷新' });
            return;
          }
          if (committed.busy) { sendJson(res, 429, { error: '另有策略写入正在进行，请稍后重试。' }); return; }
          if (committed.grantState === 'expired') {
            relaxSession = null;
          } else {
            sendJson(res, 200, committed.persisted);
            return;
          }
        }
        const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
        const challengeId = crypto.randomBytes(16).toString('hex');
        // 单活动挑战：新挑战替换旧挑战，杜绝多挑战并存绕过（逐挑战 5 次上限被并行稀释）。
        challenges.clear();
        challenges.set(challengeId, {
          revision: sourceRevision,
          payload: { customAllow: nextAllow, customDeny: nextDeny },
          code,
          expiresAt: Date.now() + 60000,
          attempts: 0
        });
        process.stdout.write('\n=========================================================\n');
        process.stdout.write('  [Plan-Governor 策略放宽确认码]  ==>  ' + code + '  <==\n');
        process.stdout.write('  （60 秒内有效，请在 WebUI 弹窗中输入此验证码以确认放宽）\n');
        process.stdout.write('=========================================================\n\n');
        sendJson(res, 202, {
          status: 'require_confirmation',
          challengeId,
          message: '检测到权限放宽类变更（新增白名单或删减黑名单）。已在启动本服务的终端输出 8 位动态验证码，请在 60 秒内核实输入。'
        });
        return;
      }

      const committed = commitPolicyUnderLock(nextAllow, nextDeny, sourceRevision);
      if (committed.stale) { sendJson(res, 409, { error: '策略已变化，请刷新' }); return; }
      if (committed.busy) { sendJson(res, 429, { error: '另有策略写入正在进行，请稍后重试。' }); return; }
      sendJson(res, 200, committed.persisted);
      return;
    }

    // —— 放宽确认 ——
    if (req.method === 'POST' && pathname === '/api/policy/confirm') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。' });
        return;
      }
      cleanExpiredChallenges();
      // 全局失败计数与锁定：跨挑战累计确认失败，超限锁 60s（对齐挑战有效期，不自设时长）。
      if (policyLockedUntil > Date.now()) {
        sendJson(res, 429, { error: '确认失败次数超限，已临时锁定，请在 ' + Math.ceil((policyLockedUntil - Date.now()) / 1000) + ' 秒后重试。' });
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: '请求体非合规 JSON' });
        return;
      }
      const ch = challenges.get(body?.challengeId);
      const state = revisions.inspect(ch, Date.now(), policyLockedUntil);
      if (state === 'locked') { sendJson(res, 429, { error: '确认暂时锁定，请稍后再试。' }); return; }
      if (state !== 'ok') {
        challenges.delete(body?.challengeId);
        sendJson(res, state === 'stale' ? 409 : 400, { error: '确认已失效，请重新发起策略修改。' });
        return;
      }
      ch.attempts += 1;
      if (ch.attempts > 5) {
        challenges.delete(body.challengeId);
        policyFailures += 1;
        if (policyFailures > 5) { policyLockedUntil = Date.now() + 60000; policyFailures = 0; }
        sendJson(res, 400, { error: '尝试次数超限（上限 5 次），该挑战已作废，请重新发起。' });
        return;
      }
      if (String(body.code || '').trim().toUpperCase() !== ch.code) {
        policyFailures += 1;
        if (policyFailures > 5) { policyLockedUntil = Date.now() + 60000; policyFailures = 0; }
        sendJson(res, 400, { error: '验证码不正确，请重新输入（剩余 ' + (5 - ch.attempts) + ' 次机会）。' });
        return;
      }
      // 1394：持锁期间复校 revision 并提交——不保存过期的 ch.payload；无并发时有效确认仍正常保存。
      const payloadToCommit = ch.payload;
      let confirmCommitted;
      try {
        confirmCommitted = withPolicyLock(fs, POLICY_LOCK_FILE, () => {
          const state2 = revisions.inspect(ch, Date.now(), policyLockedUntil);
          if (state2 !== 'ok') return { confirmState: state2 };
          challenges.delete(body.challengeId);
          const persisted = persistPolicyFile(payloadToCommit);
          // 1394b：revision 必须在锁内、persist 完成后捕获并随返回值带出——锁外
          //   capture 会让窗口内他次提交的 generation 递增把确认摘要绑定到后续
          //   revision，重放同摘要 PUT 时锁内仅核对 relaxGrant（跳过 sourceRevision），
          //   已撤销权限借豁免免新确认复原。
          return { persisted, revision: revisions.capture() };
        });
      } catch (e) {
        if (e && e.code === 'EAGAIN') { sendJson(res, 429, { error: '另有策略写入正在进行，请稍后重试。' }); return; }
        throw e;
      }
      if (confirmCommitted.confirmState) {
        challenges.delete(body.challengeId);
        sendJson(res, confirmCommitted.confirmState === 'stale' ? 409 : 400, { error: '确认已失效，请重新发起策略修改。' });
        return;
      }
      relaxSession = { digest: crypto.createHash('sha256').update(JSON.stringify({ customAllow: [...payloadToCommit.customAllow].sort(), customDeny: [...payloadToCommit.customDeny].sort() })).digest('hex'), expiresAt: Date.now() + 60000, revision: confirmCommitted.revision };
      sendJson(res, 200, confirmCommitted.persisted);
      return;
    }

    // —— 真实裁决（只读演练；仍需 Token：可枚举闸门归因面，且被探针当就绪探针使用，敞口无必要）——
    if (req.method === 'POST' && pathname === '/api/audit') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。' });
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: '请求体非合规 JSON' });
        return;
      }
      const command = String(body.command || '');
      const t0 = Date.now();
      const result = governor.auditCommand(command);
      const durationMs = Date.now() - t0;
      sendJson(res, 200, {
        ok: result.ok,
        reason: result.reason || (result.ok ? '规则匹配放行' : '被拦截'),
        gateType: governor.deriveGateType(result.reason),
        isPwshCmdlet: !!result.isPwshCmdlet,
        durationMs
      });
      return;
    }

    // —— 临时实验环境：挂载检查与 README 生成（需凭证，防任意本地进程触发挂载）——
    if (req.method === 'POST' && pathname === '/api/sandbox/ensure') {
      if (!verifySandboxToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。' });
        return;
      }
      const status = governor.ensureVirtualDrive();
      sendJson(res, 200, Object.assign({ ok: true }, status));
      return;
    }

    // —— 临时实验环境：命令执行（受控放行高危操作）——
    if (req.method === 'POST' && pathname === '/api/sandbox/exec') {
      if (!verifySandboxToken(req)) {
        sendJson(res, 401, { error: '未授权：Sandbox Token 无效或缺失。' });
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: '请求体非合规 JSON' });
        return;
      }

      const command = String(body.command || '').trim();
      if (!command) {
        sendJson(res, 400, { error: '命令不能为空' });
        return;
      }

      const result = await governor.sandboxExec(command, { timeout_seconds: body.timeout_seconds });
      sendJson(res, 200, result);
      return;
    }

    // —— 真实 bash 审计流水（事件全量记录，会话字段恒空）——
    if (req.method === 'GET' && pathname === '/api/audit-logs') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。审计流水含真实命令输出，不得匿名读取。' });
        return;
      }
      let content = '';
      let exists = false;
      try {
        content = fs.readFileSync(governor.AUDIT_LOG_FILE, 'utf8');
        exists = true;
      } catch { /* 未开启审计或文件尚未生成 */ }

      const logs = [];
      for (const line of content.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try { logs.push(JSON.parse(t)); } catch { /* 跳过坏行 */ }
      }

      const sessionMap = new Map();
      for (const entry of logs) {
        const sid = entry.sessionId === undefined ? null : entry.sessionId;
        const key = sid === null ? '__unattributed__' : String(sid);
        let s = sessionMap.get(key);
        if (!s) {
          s = { sessionId: sid, count: 0, allowed: 0, denied: 0, firstAt: entry.timestamp, lastAt: entry.timestamp };
          sessionMap.set(key, s);
        }
        s.count += 1;
        if (entry.allowed) s.allowed += 1;
        else s.denied += 1;
        s.lastAt = entry.timestamp;
      }

      sendJson(res, 200, {
        logs: logs.slice(-200).reverse(),
        sessions: Array.from(sessionMap.values()).sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || ''))),
        path: governor.AUDIT_LOG_FILE,
        exists
      });
      return;
    }

    // —— 回归实机执行（异步作业模型，需 Token）——
    if (req.method === 'POST' && pathname === '/api/run-regress') {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。' });
        return;
      }
      // 单例守卫覆盖 running 与 stopping 双态——stopping＝期限已发起进程树终止但 close
      // 未归（后代可能仍在跑），若此时放行会叠起第二个与在灭进程并存的作业。
      if (regressJob && (regressJob.status === 'running' || regressJob.status === 'stopping')) {
        sendJson(res, 409, { error: '回归作业进行中，请等待完成', jobId: regressJob.jobId, status: regressJob.status });
        return;
      }

      pruneCompletedJobs();  // 新作业启动时清理过期完成项（容量侧由 archive 写入时逐出）

      const scriptPath = REGRESS_SCRIPT_PATH;
      // 入口可用性守卫——回归脚本缺失（如工作区未切到 dev 分支）直接 503 并提示切换分支，
      //   绝不 spawn 不存在的脚本把「文件缺失」误报为「测试失败」。
      if (!fs.existsSync(scriptPath)) {
        sendJson(res, 503, { error: '回归脚本缺失（mcp/tests/plan-governor-regress.mjs），请切换到 dev 分支后重试' });
        return;
      }

      const jobId = 'job-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
      const MAX_OUTPUT = 2 * 1024 * 1024;
      let stdout = '';
      let stderr = '';
      const startedAt = Date.now();

      regressJob = { jobId, status: 'running', exitCode: null, signal: null, stdout: '', stderr: '', startedAt, durationMs: 0, truncated: false };

      // 终态守卫：close 之后迟到的 error 不得把 done 翻成 error；终态后 stdout/stderr
      // 回调不得再改写输出。jobId 不符（已被他作业替换）同样忽略。
      const isTerminal = () => !regressJob || regressJob.jobId !== jobId
        || regressJob.status === 'done' || regressJob.status === 'error';

      let child;
      let deadlineTimer = null;
      let stoppingTimer = null;
      try {
        // 子进程 env 白名单化：全量剥离 MCP_* 前缀（仅覆写 4 键会漏其余 MCP_* 变量，
        //   任何受控上下文都可能经 webui→node 一跳被继承而污染角色钉定），再显式钉入回归所需角色。
        const _childEnv = {};
        for (const k of Object.keys(process.env)) if (!/^MCP_/.test(k)) _childEnv[k] = process.env[k];
        child = spawn(process.execPath, [scriptPath], { cwd: REPO_ROOT, env: Object.assign(_childEnv, { MCP_ROLE: 'main' }) });
      } catch (e) {
        regressJob.status = 'error';
        regressJob.stderr = e.message;
        sendJson(res, 500, { error: '回归进程派生失败: ' + e.message });
        return;
      }

      // 有限期限定时器——到期先置非终态 'stopping'（POST 单例守卫拦截直到真终态，
      // 杜绝旧「立即 error 终态」与进程树实际死亡之间的窗口叠起并发作业），随后整树终止：
      // Windows TerminateProcess 只杀直子、派生后代存活无人管，win32 走 taskkill /T /F
      // （governor.verifyKillTree 导出面）；其余平台 child.kill()（SIGKILL）即可。
      // 收敛仍依赖 child close（stopping 非终态故 finalize 放行）；极端情况 taskkill 失败
      // 且 close 不来，另有 STOPPING_FALLBACK_MS 有界兜底强制收敛，绝不永久锁死。
      deadlineTimer = setTimeout(() => {
        if (isTerminal()) return;
        regressJob.status = 'stopping';
        stderr += '\n[webui] 回归作业超过时限 ' + Math.round(REGRESS_JOB_DEADLINE_MS / 60000) + ' 分钟（' + REGRESS_JOB_DEADLINE_MS + ' ms），正在终止进程树（直子＋后代）';
        regressJob.stderr = stderr;
        regressJob.stdout = stdout;
        let treeKilled = false;
        if (process.platform === 'win32') {
          try { treeKilled = governor.verifyKillTree(child.pid); } catch { treeKilled = false; }
        }
        try { child.kill(); } catch { /* 已退出 */ }
        stoppingTimer = setTimeout(() => {
          if (isTerminal()) return;
          if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
          // 置 error 强收敛前再尽力杀一次树：首轮 taskkill 可能失败、后代仍泄漏无人管，
          // 收敛前补一刀；失败吞错（本回调已是兜底路径，不再上抛）。
          if (process.platform === 'win32') {
            try { governor.verifyKillTree(child.pid); } catch { /* 尽力而为 */ }
          } else {
            try { child.kill(); } catch { /* 已退出 */ }
          }
          regressJob.status = 'error';
          regressJob.exitCode = Number.isInteger(regressJob.exitCode) ? regressJob.exitCode : 1;
          regressJob.durationMs = Date.now() - startedAt;
          regressJob.stdout = stdout;
          regressJob.stderr = stderr + (treeKilled ? '' : '\n[webui] best-effort：终止后 5 秒内未取得进程退出事件，已强制置为终态（后代进程可能仍在收尾）');
          archiveCompletedJob(regressJob);  // 兜底终态同步写入完成簿
        }, STOPPING_FALLBACK_MS);
        if (typeof stoppingTimer.unref === 'function') stoppingTimer.unref();
      }, REGRESS_JOB_DEADLINE_MS);
      if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

      child.stdout.on('data', (d) => {
        if (isTerminal()) return;
        if (stdout.length < MAX_OUTPUT) { stdout += d.toString(); } else { regressJob.truncated = true; }
        regressJob.stdout = stdout;
      });
      child.stderr.on('data', (d) => {
        if (isTerminal()) return;
        if (stderr.length < MAX_OUTPUT) { stderr += d.toString(); } else { regressJob.truncated = true; }
        regressJob.stderr = stderr;
      });

      // 终态收敛：close 与 error 双回调统一经 finalize 收敛，任何分支都不得永久锁死；
      // 已终态（含期限兜底抢先置 error）则忽略；stopping 语义下 close 归为 error
      // （期限触发的死亡是超时失败而非正常完成）。终态后允许再次启动新作业。
      const finalize = (status, settled, errNote) => {
        if (isTerminal()) return;
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
        if (stoppingTimer) { clearTimeout(stoppingTimer); stoppingTimer = null; }
        regressJob.status = status;
        regressJob.exitCode = settled.exitCode;
        if (settled.signal) regressJob.signal = settled.signal;
        regressJob.durationMs = Date.now() - startedAt;
        regressJob.stdout = stdout;
        regressJob.stderr = stderr + (settled.note || '') + (errNote || '');
        archiveCompletedJob(regressJob);  // 终态同步写入完成簿
      };
      // close 读取 (code, signal) 双参——被信号终止时 settleOnClose 把退出码归一为
      // 整数并携带信号名，防终态快照 exitCode:null 令 followJob 恒返 message 分支。
      child.on('close', (code, signal) => {
        const settled = settleOnClose(code, signal);
        finalize(regressJob && regressJob.status === 'stopping' ? 'error' : 'done', settled, null);
      });
      child.on('error', (err) => finalize('error', settleOnClose(null, null), '\n' + err.message));

      sendJson(res, 202, { jobId, status: 'running' });
      return;
    }

    // —— 回归作业快照 ——
    if (req.method === 'GET' && pathname.indexOf('/api/run-regress/') === 0) {
      if (!verifyToken(req)) {
        sendJson(res, 401, { error: '未授权：Token 无效或缺失。回归快照含真实 stdout/stderr，需鉴权。' });
        return;
      }
      const jobId = pathname.slice('/api/run-regress/'.length);
      if (regressJob && regressJob.jobId === jobId) {
        sendJson(res, 200, regressJob);
        return;
      }
      // 当前槽未命中再查完成簿——终态但未被取走的作业仍可取回；两路均未中才 404
      //   （notFound 语义保留，客户端 forgetRegressJob 路径不变）。
      const archived = completedJobs.get(jobId);
      if (archived) {
        sendJson(res, 200, archived);
        return;
      }
      sendJson(res, 404, { error: '未找到指定回归作业' });
      return;
    }

    sendJson(res, 404, { error: '端点不存在: ' + pathname });
  } catch (err) {
    sendJson(res, 500, { error: '服务器内部错误: ' + err.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write('\n');
  process.stdout.write('===============================================================\n');
  process.stdout.write('  Plan-Governor WebUI 工作台已启动\n');
  process.stdout.write('  地址       : http://127.0.0.1:' + PORT + '\n');
  process.stdout.write('  工作区     : ' + governor.WORKSPACE + '\n');
  process.stdout.write('  策略文件   : ' + governor.POLICY_FILE + '\n');
  process.stdout.write('  审计文件   : ' + governor.AUDIT_LOG_FILE + '\n');
  process.stdout.write('  管理凭证   : 复用 ~/.config/kilo/webui-token.txt（跨启动有效）\n');
  process.stdout.write('===============================================================\n\n');
});

// EADDRINUSE 等监听错误：干净退出，不覆盖任何磁盘状态（Token 复用优先策略的配套保障）
server.on('error', (err) => {
  process.stderr.write('[webui] 监听失败 (端口 ' + PORT + '): ' + (err && err.code === 'EADDRINUSE'
    ? 'EADDRINUSE —— 端口已被占用，检测到另一实例在运行，本实例退出。'
    : (err && err.message) || String(err)) + '\n');
  process.exit(3);
});

// =========================================================================
//      【 前端：外置单页应用 HTML = mcp/webui-client.html（含 38 图标字典、5 主题 CSS、4 工作台） 】
// =========================================================================

// —— 启动序 6：SPA 客户端自外置 webui-client.html 读入（源码多行、可直接编辑；缺失即退出）——
const CLIENT_HTML_FILE = path.join(__dirname, 'webui-client.html');
let CLIENT_HTML;
try {
  CLIENT_HTML = fs.readFileSync(CLIENT_HTML_FILE, 'utf8');
} catch (e) {
  process.stderr.write('[webui] 无法读取 ' + CLIENT_HTML_FILE + ': ' + e.message + '\n');
  process.exit(4);
}
