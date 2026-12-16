import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// E3 契约：repoRoot 派生对空格/非 ASCII 路径的百分号编码免疫——fileURLToPath 正确解码，
//   手写 URL.pathname 正则保留 '%20' 字面量致坏路径。
// 并发域：五个重型用例互不共享写面（各自 mkdtemp 独立夹具）。架构回归用例对 process.env
// 的 GIT_* 改写窗口对其余用例免疫——1268/1271、A4、A5 均在用例开头以局部 cleanBase 剥离
// 全部 GIT_* 并注入本地 GIT_CONFIG_GLOBAL；空格路径探针的子进程同样只跑局部净化 env 的用例。
describe('sync-cleanup-workflow', { concurrency: 3 }, () => {

test('repoRoot derivation immune to spaced-path percent-encoding (fileURLToPath single source)', async () => {
  const spacedUrl = 'file:///C:/Users/x/syncwf%20spaced-abc/checks/sync-cleanup-workflow.test.mjs';
  const oldForm = new URL(spacedUrl).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const newForm = path.dirname(fileURLToPath(spacedUrl));
  assert.ok(oldForm.includes('%20'), 'old derivation must retain the percent-encoded literal, got: ' + oldForm);
  assert.ok(!newForm.includes('%20') && newForm.includes('syncwf spaced-abc'),
    'fileURLToPath derivation must decode to the real spaced path, got: ' + newForm);
  assert.equal(repoRoot, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    'module-level repoRoot must equal the fileURLToPath-derived root, got: ' + repoRoot);

  // ② 有界端到端复现（env 守卫防递归，深度恒 1）：把本套件与整个 .github 资产树复制到含空格
  //   的临时目录后以子进程运行。修复前 :9 按坏 repoRoot 读资产 ENOENT → 非零退出（红）；
  //   修复后 fileURLToPath 派生正确 → 全绿。复制整树而非手选清单——子进程跑全套件、消费面随
  //   套件演进，手选清单易漏件致 ENOENT 假红（E-E hollow green 反面）。
  if (process.env.SYNCWF_SPACED_PROBE === '1') return;
  const spaced = fs.mkdtempSync(path.join(os.tmpdir(), 'syncwf spaced-'));
  try {
    const self = fileURLToPath(import.meta.url);
    const ghSrc = path.join(repoRoot, '.github');
    if (fs.existsSync(ghSrc)) fs.cpSync(ghSrc, path.join(spaced, '.github'), { recursive: true });
    const checksDir = path.join(spaced, 'checks');
    fs.mkdirSync(checksDir, { recursive: true });
    fs.copyFileSync(self, path.join(checksDir, 'sync-cleanup-workflow.test.mjs'));
    const child = await new Promise((resolve, reject) => {
      // 剥 NODE_TEST_CONTEXT：孙进程 node --test 若继承父 runner 的该键会触发
      //   "run() is being called recursively... skipping running files"（exit 0 且 0 测试＝假绿）。
      const probeEnv = { ...process.env, SYNCWF_SPACED_PROBE: '1' };
      delete probeEnv.NODE_TEST_CONTEXT;
      const proc = spawn(process.execPath, [
        '--test',
        '--test-name-pattern', 'Static contract|A4: pr-cleanup-reset\\.sh',
        path.join(checksDir, 'sync-cleanup-workflow.test.mjs'),
      ], { stdio: ['ignore', 'pipe', 'pipe'], env: probeEnv });
      let out = '';
      let err = '';
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* 超时终止 */ } }, 120000);
      proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
      proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
      proc.on('error', (e) => { clearTimeout(timer); reject(e); });
      proc.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout: out, stderr: err }); });
    });
    const combined = String(child.stdout || '') + '\n' + String(child.stderr || '');
    assert.strictEqual(child.status, 0,
      'spaced-path copy must run green, tail: ' + combined.slice(-500));
    // 反假绿：--test-name-pattern 若因用例改名失配而命中 0 条，node --test 仍会 Exit 0；
    //   故必须断言实际执行数 >= 2（静态契约 + A4 集成），否则本探针退化为空跑。
    const passMatch = combined.match(/(?:^|\n)(?:#|ℹ)\s*pass\s+(\d+)/);
    const passCount = passMatch ? Number(passMatch[1]) : 0;
    assert.ok(passCount >= 2,
      'spaced-path probe must execute >=2 tests (anti-hollow-green), got pass=' + passCount + ', tail: ' + combined.slice(-500));
  } finally { fs.rmSync(spaced, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
const syncWfPath = path.join(repoRoot, '.github', 'workflows', 'sync-upstream.yml');
const cleanupWfPath = path.join(repoRoot, '.github', 'workflows', 'pr-cleanup-reset.yml');
const syncShPath = path.join(repoRoot, '.github', 'scripts', 'sync-upstream.sh');
const cleanupShPath = path.join(repoRoot, '.github', 'scripts', 'pr-cleanup-reset.sh');
// 存在性守卫读取：.sh 在场即脱离引擎的纯 shell 本体；缺席返回 '' 而非 ENOENT 击穿套件，
//   使 Red 由「YAML 仍内联未迁出」的形状断言（AssertionError）产生，非脚手架崩溃。
const readIfExists = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');

test('Static contract: inline shell externalized to .sh, YAML run lines carry zero interpolation (anti-drift + anti-injection)', () => {
  const syncWfYml = fs.readFileSync(syncWfPath, 'utf8');
  const cleanupWfYml = fs.readFileSync(cleanupWfPath, 'utf8');
  const syncSh = readIfExists(syncShPath);
  const cleanupSh = readIfExists(cleanupShPath);

  // 引擎面统一：main run 块改为单行 `run: bash .github/scripts/<name>.sh`，业务逻辑不再内联 YAML。
  //   本断言为 Red 立点（重构前 YAML 仍内联 shell，此处必抛 AssertionError，非 Cannot-find-module）。
  assert.ok(/run:\s*bash \.github\/scripts\/sync-upstream\.sh\b/.test(syncWfYml), 'sync workflow must delegate to sync-upstream.sh (inline shell externalized)');
  // upstream fetch 独立只读凭证经 environment secret 注入（与 PUSH_TOKEN 同 hub environment 信任域）。
  assert.ok(/UPSTREAM_FETCH_TOKEN: \$\{\{ secrets\.UPSTREAM_FETCH_TOKEN \}\}/.test(syncWfYml), 'sync workflow must inject UPSTREAM_FETCH_TOKEN from secrets');
  assert.ok(/run:\s*bash \.github\/scripts\/pr-cleanup-reset\.sh\b/.test(cleanupWfYml), 'cleanup workflow must delegate to pr-cleanup-reset.sh (inline shell externalized)');

  // 凭证选择原语（URL 内嵌 token）只存在于 .sh，绝不再内联 YAML（迁移完成的在场/缺席双向锁）。
  assert.ok(!syncWfYml.includes('x-access-token'), 'sync workflow YAML must not embed push credentials inline (moved to .sh)');
  assert.ok(syncSh.includes('x-access-token'), 'sync-upstream.sh carries the push-credential selection primitive');
  assert.ok(!cleanupWfYml.includes('x-access-token'), 'cleanup workflow YAML must not embed push credentials inline (moved to .sh)');
  assert.ok(cleanupSh.includes('x-access-token'), 'pr-cleanup-reset.sh carries the push-credential selection primitive');

  // 反注入闸：.sh 是脱离引擎的纯 shell，绝不含 ${{ }} GitHub Actions 插值。
  assert.ok(!syncSh.includes('${{'), 'sync-upstream.sh must not contain GitHub Actions interpolation');
  assert.ok(!cleanupSh.includes('${{'), 'pr-cleanup-reset.sh must not contain GitHub Actions interpolation');

  // 1268：overlay 源参数化为控制 ref（CONTROL_REF，缺省 hub）——两脚本同 env 键名。
  //   引用形态升级为 refs/remotes 全限定（tag-shadow 契约，见下方专项断言）。
  assert.ok(/checkout "refs\/remotes\/origin\/\$\{CONTROL_REF\}" -- \.github\/(?![\w.])/.test(syncSh), 'sync-upstream.sh overlays the whole .github/ automation layer via CONTROL_REF');
  assert.ok(/checkout "refs\/remotes\/origin\/\$\{CONTROL_REF\}" -- \.github\/(?![\w.])/.test(cleanupSh), 'pr-cleanup-reset.sh overlays via CONTROL_REF (same env key)');
  // 不得退回"单文件 cherry-pick"导致配套 mjs/模板缺失的旧形态（.sh 与 YAML 双向锁）。
  assert.ok(!/checkout "origin\/\$\{CONTROL_REF\}" -- \.github\/workflows\//.test(syncSh), 'sync-upstream.sh must NOT cherry-pick only a single workflow file');
  assert.ok(!/checkout origin\/hub -- \.github\/workflows\//.test(syncWfYml), 'sync workflow YAML must NOT cherry-pick only a single workflow file');
  // 旧 pr-cleanup.yml 名称零残留（YAML + .sh）。
  assert.ok(!/\bpr-cleanup\.yml\b/.test(syncWfYml), 'sync workflow must NOT reference the stale pr-cleanup.yml name');
  assert.ok(!/\bpr-cleanup\.yml\b/.test(syncSh), 'sync-upstream.sh must NOT reference the stale pr-cleanup.yml name');
  // 控制分支不得硬编码 main：YAML checkout 与 .sh git 操作均不得引用 origin/main 或 ref: main。
  assert.ok(!/ref:\s*main\b/.test(syncWfYml), 'sync workflow must not hardcode main as checkout ref');
  assert.ok(!/origin\/main\b/.test(syncWfYml), 'sync workflow YAML must not reference origin/main');
  assert.ok(!/origin\/main\b/.test(syncSh), 'sync-upstream.sh must not reference origin/main');

  // 分支变量口径对齐：sync 侧必须消费 vars.UPSTREAM_BRANCH/MIRROR_BRANCH（与 cleanup 侧同源，
  // inputs 优先、硬编码 'dev' 仅兜底）——仅 inputs 无 vars 时仓库变量设了也不生效。
  assert.ok(/UPSTREAM_BRANCH:\s*\$\{\{\s*inputs\.upstream_branch \|\| vars\.UPSTREAM_BRANCH \|\| 'dev'\s*\}\}/.test(syncWfYml), 'sync workflow must read vars.UPSTREAM_BRANCH with inputs precedence');
  // 镜像/沙盒绑定收敛：dispatch 不提供 mirror_branch/staging_branch 自定义覆盖——cleanup 触发
  //   硬编码 base.ref == 'wip'、MIRROR_BRANCH 仅 vars 解析，双侧必须共用同一配置源。
  //   sync 侧 env 锁定为 `vars.MIRROR_BRANCH || 'dev'`（无 inputs 前置段）＋ STAGING_BRANCH 固定 'wip'。
  assert.ok(/MIRROR_BRANCH:\s*\$\{\{\s*vars\.MIRROR_BRANCH \|\| 'dev'\s*\}\}/.test(syncWfYml), 'sync workflow must read vars.MIRROR_BRANCH with no dispatch override (same source as cleanup)');
  assert.ok(!/inputs\.mirror_branch/.test(syncWfYml), 'sync workflow must not accept dispatch mirror_branch override (cleanup never reads it)');
  assert.ok(/^\s*STAGING_BRANCH:\s*'wip'\s*$/m.test(syncWfYml), 'sync workflow staging branch must be fixed wip (cleanup trigger hardcodes base.ref == wip)');
  assert.ok(!/inputs\.staging_branch/.test(syncWfYml), 'sync workflow must not accept dispatch staging_branch override');
  // A06：dispatch inputs 不得携带 default——inputs 恒真值，default 会永久遮蔽
  //   仓库变量；留空（required:false，对齐既有 upstream_repo 可选先例）才能让
  //   `inputs.x || vars.X || 'dev'` 兜底链真正落到 vars。按输入名切段，
  //   仅对 upstream_branch 段判零 default＋required:false（mirror_branch/staging_branch
  //   输入已随绑定收敛移除，上方反向锚锁死不得回潮）。
  {
    const dispatchBlock = (syncWfYml.split(/workflow_dispatch:/)[1] || '').split(/^permissions:/m)[0];
    const segOf = (name) => {
      const at = dispatchBlock.indexOf(name + ':');
      if (at < 0) return null;
      const rest = dispatchBlock.slice(at + name.length + 1);
      const next = rest.search(/\n {6}\S+\s*:/); // 下一个同层输入键（6 空格缩进）
      return next < 0 ? rest : rest.slice(0, next);
    };
    for (const name of ['upstream_branch']) {
      const seg = segOf(name);
      assert.ok(seg !== null, name + ' input must exist in dispatch block');
      assert.ok(!/default:/.test(seg), name + ' dispatch input must not carry default (default shadows repo vars)');
      assert.ok(/required:\s*false/.test(seg), name + ' dispatch input must be optional (required:false)');
    }
    assert.ok(segOf('mirror_branch') === null, 'mirror_branch input must be gone from dispatch block');
    assert.ok(segOf('staging_branch') === null, 'staging_branch input must be gone from dispatch block');
  }

  // 唯一远程写点：pr-cleanup-reset.sh 在 overlay 完成前不得中间强推（远程 wip 短暂裸镜像＝
  // MODULE_NOT_FOUND 窗口）；最终 force push 是唯一远程写，重置与 overlay 一次提交。
  const cleanupForcePushes = (cleanupSh.match(/git push[^\n]*--force/g) || []).length;
  assert.ok(cleanupForcePushes === 1, `pr-cleanup-reset.sh must have exactly one force push (found ${cleanupForcePushes})`);
  // B5：workflow 注入合并结果 SHA；脚本非空校验后以 --force-with-lease=<target>:<expected> 推送，
  //   移除无条件 --force（旧任务不得覆盖后续提交）。
  assert.ok(/EXPECTED_SHA:\s*\$\{\{\s*github\.event\.pull_request\.merge_commit_sha\s*\}\}/.test(cleanupWfYml),
    'cleanup workflow must inject EXPECTED_SHA from github.event.pull_request.merge_commit_sha');
  assert.ok(cleanupSh.includes('--force-with-lease=refs/heads/${TARGET_BRANCH}:${EXPECTED_SHA}'),
    'pr-cleanup-reset.sh must push with an explicit expected-SHA force-with-lease');
  assert.ok(!/git push[^\n]*--force(?!-with-lease)/.test(cleanupSh),
    'pr-cleanup-reset.sh must not use unconditional --force on push');
  // B4：重建前用带 FETCH_AUTH 的 ls-remote --symref origin HEAD 解析默认分支（空/目标分支等于默认分支中止；CONTROL_REF 只读不构成重写面）。
  assert.ok(/git "\$\{FETCH_AUTH\[@\]\}" ls-remote --symref origin HEAD/.test(cleanupSh),
    'pr-cleanup-reset.sh must resolve the default branch via authenticated ls-remote --symref origin HEAD');
  // C2：默认分支保护闸只以推送目标（PUSH_URL_OVERRIDE）为键——仅 UPSTREAM_URL_OVERRIDE 在场仍须校验。
  assert.ok(/if \[ -z "\$\{PUSH_URL_OVERRIDE:-\}" \]; then\s*\n\s*sync_default_branch=/.test(syncSh),
    'sync default-branch gate must key only on PUSH_URL_OVERRIDE (upstream override must not skip it)');
  assert.ok(!/\[ -z "\$\{UPSTREAM_URL_OVERRIDE:-\}" \] && \[ -z "\$\{PUSH_URL_OVERRIDE:-\}" \]/.test(syncSh),
    'combined UPSTREAM/PUSH override gate must be gone');
  // fork-parent 自动探测原语（curl | jq .parent.full_name）迁入各自 .sh。
  assert.ok(/\.parent\.full_name/.test(syncSh), 'sync-upstream.sh carries fork-parent detection');
  // 探测失败必须保留错误形态：`|| true` 兜住 set -e 抢跑后，
  //   须以 curl 退出码/wc -c 区分「网络失败（连接拒绝/超时/404）」与「非 fork（parent 缺席）」两条路径，
  //   绝不把网络错误静默折叠进『本仓库不是 fork』诊断（否则本地 WSL 缺 jq/断网时误导排查方向）。
  for (const [name, sh] of [['sync-upstream.sh', syncSh]]) {
    assert.ok(/curl_exit=\$\{PIPESTATUS\[0\]\}/.test(sh), `${name} must capture curl exit code via PIPESTATUS`);
    assert.ok(/探测请求失败|probe request failed/.test(sh), `${name} must log a distinct network-failure diagnostic before the not-a-fork fallback`);
  }

  // 清理工作流触发面（仍属 YAML 引擎面）：仅 pull_request_target，禁止冗余 pull_request 双触发。
  const onBlock = cleanupWfYml.split(/^jobs:/m)[0];
  assert.ok(/pull_request_target:/.test(onBlock), 'cleanup workflow uses pull_request_target');
  assert.ok(!/^\s{2}pull_request:/m.test(onBlock), 'cleanup workflow must NOT declare redundant pull_request trigger');

  // 并发防护：sync 与 cleanup 都强推 wip——两工作流必须共享同一
  //   job 级 concurrency 组（ephemeral-staging-<repo>）+ queue:max + cancel-in-progress:false，
  //   否则并发运行互相覆盖（cleanup 的回退被随后 sync 覆盖，或反之）。
  const CONC_RE = /concurrency:\s*\n\s*group: ephemeral-staging-\$\{\{ github\.repository \}\}\s*\n\s*queue:\s*max\s*\n\s*cancel-in-progress:\s*false/;
  assert.ok(CONC_RE.test(syncWfYml), 'sync workflow must share the ephemeral-staging concurrency group');
  assert.ok(CONC_RE.test(cleanupWfYml), 'cleanup workflow must share the ephemeral-staging concurrency group');

  // 供应链闸：wip 上的工作流以仓库级凭证运行——上游 dev/PR 合并夹带的
  //   .github/workflows 不得存活到 wip：两脚本 overlay 前必须整目录清除 .github/workflows 再叠加；
  //   cleanup YAML 不得把仓库级 PAT（secrets.PUSH_TOKEN）注入 wip 执行面（回退 GITHUB_TOKEN）。
  for (const [name, sh] of [['sync-upstream.sh', syncSh], ['pr-cleanup-reset.sh', cleanupSh]]) {
    assert.ok(/git rm -rq --ignore-unmatch \.github\/workflows/.test(sh), `${name} must purge upstream-carried .github/workflows before overlay`);
    assert.ok(sh.indexOf('git rm -rq --ignore-unmatch .github/workflows') < sh.indexOf('git checkout "refs/remotes/origin/${CONTROL_REF}" -- .github/'), `${name} purge must precede the control-ref overlay`);
  }
  // 供应链闸（1274）静态契约：镜像推送必须在净化提交之后——净化 rm 先于镜像强推；
  //   原样透传推送形态（"upstream/…:refs/heads/…"）必须全缺席（防「先推后清」回归重构）。
  //   推送消费净化提交固化 SHA（MIRROR_BASE="$(git rev-parse HEAD)"，须落在净化 if/fi 之后）
  //   而非可被重置的本地分支名 __mirror_sanitized__。
  assert.ok(syncSh.includes('__mirror_sanitized__'), 'sync-upstream.sh must push a sanitized mirror commit');
  const mirrorBaseDef = syncSh.indexOf('MIRROR_BASE="$(git rev-parse HEAD)"');
  const sanitizeCommitIdx = syncSh.indexOf('strip upstream-carried workflows from mirror branch');
  assert.ok(mirrorBaseDef > sanitizeCommitIdx && sanitizeCommitIdx > -1, 'MIRROR_BASE must be captured after the sanitized mirror commit is determined');
  assert.ok(syncSh.indexOf('git rm -rq --ignore-unmatch .github/workflows') < syncSh.indexOf('"${MIRROR_BASE}:refs/heads/'), 'mirror sanitize rm must precede the sanitized mirror force push');
  assert.ok(!/"__mirror_sanitized__:refs\/heads\//.test(syncSh), 'mirror push must consume the pinned MIRROR_BASE SHA, not the resettable local branch name');
  assert.ok(!/"upstream\/\$\{UPSTREAM_BRANCH\}:refs\/heads/.test(syncSh), 'sync-upstream.sh must not force-push the raw upstream ref to the mirror branch');
  assert.ok(!cleanupWfYml.includes('secrets.PUSH_TOKEN'), 'cleanup workflow must not inject repo-level PUSH_TOKEN into the wip execution surface');
  assert.ok(!cleanupWfYml.includes('GH_TOKEN_PAT'), 'cleanup workflow must not alias the repo-level PAT');
  // E-3：sync 的 PAT 消费面必须绑定 environment——无 environment 时仓库级 PUSH_TOKEN 对任意 ref
  //   的 workflow_dispatch 全量可见（hub environment 的分支策略把授权范围钉死在受保护分支）。
  assert.ok(/\n\s{4}environment:\s*hub\b/.test(syncWfYml), 'sync workflow must bind sync-and-spawn to the hub environment so PUSH_TOKEN resolves as an environment secret');

  // 分支名安全闸：workflow_dispatch 入参直通 refs/heads 强推面——
  //   首次 push 前必须校验：不合 ref-format 的值拒绝；任一分支名为 hub 拒绝（覆盖控制面）；
  //   MIRROR==STAGING 拒绝（基线与沙盒互覆）。校验须先于脚本内首次 git push。
  {
    assert.ok(/check_branch_name/.test(syncSh), 'sync script must carry the branch-name validator');
    assert.ok(/不得为控制分支/.test(syncSh), 'sync script must reject CONTROL_REF as MIRROR/STAGING');
    assert.ok(/与 STAGING_BRANCH 相同|same as STAGING/.test(syncSh) || /STAGING_BRANCH.*相同/.test(syncSh), 'sync script must reject MIRROR==STAGING');
    const firstPush = syncSh.search(/git push[^\n]*"\$\{PUSH_URL\}"/);
    const gateStart = syncSh.indexOf('check_branch_name()');
    assert.ok(gateStart !== -1 && firstPush !== -1 && gateStart < firstPush, 'branch gate must be defined before the first push');
    // 1268：控制面预验闸在场且先于首个远程写（镜像强推）。
    assert.ok(syncSh.includes('CONTROL_REF="${CONTROL_REF:-hub}"'), 'sync script must define CONTROL_REF with hub default');
    assert.ok(cleanupSh.includes('CONTROL_REF="${CONTROL_REF:-hub}"'), 'cleanup script must define the same CONTROL_REF key');
    // C6 新契约锚：控制 ref 预验 fetch 携命令级凭证（平移 pr-cleanup-reset.sh A4 形态），防裸 fetch 回归。
    //   引用形态升级为 --no-tags＋显式 refspec＋refs/remotes 全限定消费（tag-shadow 契约）。
    const precheck = syncSh.indexOf('git "${FETCH_AUTH[@]}" fetch --no-tags origin "+refs/heads/${CONTROL_REF}:refs/remotes/origin/${CONTROL_REF}"');
    assert.ok(precheck !== -1 && precheck < firstPush, 'control-ref precheck must carry command-scoped credentials and precede the first remote write');
    assert.ok(syncSh.includes('git ls-tree "refs/remotes/origin/${CONTROL_REF}"'), 'control-ref precheck must verify automation layer presence via fully-qualified ref');
    // 1268（生产面注入通道）：两工作流 yml env 块注入同名键（脚本侧 ${CONTROL_REF:-hub} 兜底同源）。
    assert.ok(/CONTROL_REF: \$\{\{ vars\.CONTROL_REF \|\| 'hub' \}\}/.test(syncWfYml), 'sync workflow must inject CONTROL_REF env (vars surface, hub default)');
    assert.ok(/CONTROL_REF: \$\{\{ vars\.CONTROL_REF \|\| 'hub' \}\}/.test(cleanupWfYml), 'cleanup workflow must inject the same CONTROL_REF env key');
  }

  // hub 无根级 CodeRabbit 配置时 sync 脚本不得裸 git add 该文件而 fatal（set -e 生产中断）。
  const unguardedAdds = syncSh.split('\n').filter((l) => !/^\s*if\s*\[\s*-e\s+\.coderabbit\.yaml\s*\]/.test(l)).join('\n');
  assert.ok(!/git add\s+[^\n]*\.coderabbit\.yaml/.test(unguardedAdds), 'sync-upstream.sh must not add .coderabbit.yaml without an existence guard');
  assert.ok(/if \[ -e \.coderabbit\.yaml \]; then git add \.coderabbit\.yaml; fi/.test(syncSh), 'sync-upstream.sh must guard .coderabbit.yaml staging by existence');
  // A5：overlay 提交不吞错；镜像+wip 合并为一次原子推送；默认分支核对先于首个远程写。
  //   守消费点而非注释/函数名：伪造注释无法让这些主体结构断言通过。
  const firstRemoteWrite = syncSh.search(/git push[^\n]*"\$\{PUSH_URL\}"/);
  const defaultBranchGate = syncSh.indexOf('sync_default_branch="$(curl');
  const atomicPushLine = syncSh.split('\n').find((l) => /git push --atomic/.test(l)) || '';
  const mirrorRenameAt = atomicPushLine.indexOf('"${MIRROR_BASE}:refs/heads/${MIRROR_BRANCH}"');
  const stagingRenameAt = atomicPushLine.indexOf('"${STAGING_BRANCH}:refs/heads/${STAGING_BRANCH}"');
  const overlayCommit = 'git commit -m "ci: overlay full automation layer onto ephemeral staging [skip ci]"';
  const overlayIf = syncSh.indexOf('if git diff --cached --quiet; then');
  assert.ok(!syncSh.includes('onto ephemeral staging [skip ci]" || true'), 'sync overlay commit must not swallow failures with || true');
  assert.ok(syncSh.indexOf(overlayCommit) > overlayIf && overlayIf > -1 && !new RegExp(overlayCommit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\|\\|\\s*true').test(syncSh),
    'sync overlay commit must run under the no-swallow if-branch (not a dead/commented literal)');
  assert.ok(/git push --atomic/.test(syncSh) && mirrorRenameAt > -1 && stagingRenameAt > mirrorRenameAt,
    'sync must publish mirror+wip in a single atomic push (both refspecs on the push line)');
  assert.ok(!syncSh.includes('git push "${PUSH_URL}" "${STAGING_BRANCH}" --force'), 'standalone staging force push must be gone (atomic combined push)');
  assert.ok(defaultBranchGate > -1 && defaultBranchGate < firstRemoteWrite
    && /拒绝远程写/.test(syncSh.slice(defaultBranchGate, firstRemoteWrite)),
    'sync must verify the repo default branch before the first remote write');
  // A4：cleanup 脚本零消费 UPSTREAM_REPO（死依赖移除）；fetch 携命令级短期凭证。
  assert.ok(!cleanupSh.includes('UPSTREAM_REPO'), 'pr-cleanup-reset.sh must not require UPSTREAM_REPO (dead dependency removed)');
  assert.ok(/git "\$\{FETCH_AUTH\[@\]\}" fetch --no-tags origin "\+refs\/heads\/\$\{MIRROR_BRANCH\}:refs\/remotes\/origin\/\$\{MIRROR_BRANCH\}"/.test(cleanupSh),
    'cleanup mirror fetch must carry command-scoped credentials plus --no-tags and an explicit refspec');
  assert.ok(/git "\$\{FETCH_AUTH\[@\]\}" fetch --no-tags origin "\+refs\/heads\/\$\{CONTROL_REF\}:refs\/remotes\/origin\/\$\{CONTROL_REF\}"/.test(cleanupSh),
    'cleanup control-ref fetch must carry command-scoped credentials plus --no-tags and an explicit refspec');
  // C6：sync 侧控制分支 origin fetch 同样携命令级短期凭证（私有目标仓裸 fetch 必 401 阻断同步——
  //   前部清除 extraheader 后 fetch 失去认证，A4 同形态平移）；外部 upstream fetch 与本仓凭证
  //   无关，必须保持无凭证形态（FETCH_AUTH 严禁扩散到外部抓取）。
  assert.ok(/FETCH_CRED_TOKEN="\$\{GH_TOKEN_PAT:-\$\{GITHUB_TOKEN:-\}\}"/.test(syncSh), 'sync-upstream.sh must derive the fetch credential with the same PAT-over-token fallback chain as pr-cleanup-reset.sh');
  assert.ok(syncSh.includes('FETCH_AUTH=('), 'sync-upstream.sh must build the command-scoped FETCH_AUTH array');
  assert.ok(!/git "\$\{FETCH_AUTH\[@\]\}" fetch upstream/.test(syncSh), 'external upstream fetch must never consume FETCH_AUTH (credentials are repo-scoped)');
  // upstream fetch 使用独立只读凭证（UPSTREAM_FETCH_TOKEN）——仅作用于该次 upstream fetch 调用；
  //   凭证不得内嵌 remote URL、不得回退到本仓 PUSH_TOKEN/GITHUB_TOKEN 派生链（凭证按仓隔离）。
  assert.ok(/UPSTREAM_FETCH_AUTH=\(-c /.test(syncSh), 'sync-upstream.sh must build a dedicated command-scoped upstream fetch credential array');
  assert.ok(/git "\$\{UPSTREAM_FETCH_AUTH\[@\]\}" fetch --no-tags upstream "\+refs\/heads\/\$\{UPSTREAM_BRANCH\}:refs\/remotes\/upstream\/\$\{UPSTREAM_BRANCH\}"/.test(syncSh),
    'upstream fetch must consume the dedicated UPSTREAM_FETCH_AUTH array plus --no-tags and an explicit refspec');
  assert.ok(!/x-access-token:\$\{UPSTREAM_FETCH_TOKEN\}@/.test(syncSh), 'UPSTREAM_FETCH_TOKEN must stay command-scoped, never embedded in a remote URL');
  // 禁「回退到本仓凭证」的精确形（`${VAR:-}` 安全空值形态合法，不得误伤）：
  assert.ok(!/UPSTREAM_FETCH_TOKEN:-\$\{(GH_TOKEN_PAT|GITHUB_TOKEN)/.test(syncSh), 'UPSTREAM_FETCH_TOKEN must not fall back to any repo credential (credential isolation per repo)');
  assert.ok(/\[\[ "\$\{UPSTREAM_URL\}" == https:\/\/github\.com\/\* \]\]/.test(syncSh), 'upstream credential injection must be host-gated to https://github.com/* (local file:// test surfaces stay anonymous)');
});

// 重置基线自指闸＋脏状态闸＋tag 遮蔽防护的结构契约：
//   ① TARGET==MIRROR 时「重置基线」＝重写目标自身——重置语义失效且 overlay 提交污染镜像分支，
//      必须在首个 fetch 之前 fail-closed；
//   ② 脏工作区/预暂存面会被后续 git add -A / git commit 整体卷入（提交整个 index）——调用者
//      无关改动会随 overlay 提交落盘，必须在任何 git rm/add/commit 之前拒绝；
//   ③ Git 对歧义 short ref 的消歧顺序是 tag 先于 remotes——上游同名 tag 会遮蔽远程跟踪分支，
//      fetch 必须 --no-tags＋显式 refspec，消费点必须 refs/remotes 全限定，git 读命令不得
//      再以 origin/、upstream/ 短名引用远程跟踪分支。
test('Static contract: reset self-baseline gate, dirty-tree gate, and no tag-shadowable short refs', () => {
  const cleanupSh = readIfExists(cleanupShPath);
  const syncSh = readIfExists(syncShPath);

  // ① MIRROR != TARGET 闸：在场且先于首个 fetch。
  const mirrorGate = cleanupSh.indexOf('if [ "${MIRROR_BRANCH}" = "${TARGET_BRANCH}" ]');
  assert.ok(mirrorGate !== -1, 'pr-cleanup-reset.sh must reject TARGET_BRANCH == MIRROR_BRANCH (self-baseline reset is meaningless and pollutes the mirror)');
  const firstCleanupFetch = cleanupSh.search(/git "\$\{FETCH_AUTH\[@\]\}" fetch/);
  assert.ok(mirrorGate !== -1 && firstCleanupFetch !== -1 && mirrorGate < firstCleanupFetch,
    'mirror!=target gate must precede the first fetch');

  // ② 脏工作区/暂存区拒绝闸：在场且先于任何 git rm / git add / git commit。
  //   以「行首即 git 命令」为准（剥除注释/说明文本中的字面提及）。
  const dirtyGate = cleanupSh.search(/if ! git diff --quiet \|\| ! git diff --cached --quiet/);
  assert.ok(dirtyGate !== -1, 'pr-cleanup-reset.sh must refuse to rebuild on a dirty worktree or index');
  const mutationIdx = [];
  cleanupSh.split('\n').forEach((line, i, lines) => {
    const prefix = lines.slice(0, i).join('\n');
    const off = prefix.length === 0 ? 0 : prefix.length + 1;
    if (/^\s*git (rm|add|commit)\b/.test(line)) mutationIdx.push(off);
  });
  const firstMutation = mutationIdx.sort((a, b) => a - b)[0];
  assert.ok(dirtyGate !== -1 && firstMutation !== -1 && dirtyGate < firstMutation,
    'dirty-tree gate must precede any git rm/add/commit');
  // 闸不得清除调用者修改（诊断文案承诺不代删）——只拒绝，不做 clean/restore/reset --hard。
  assert.ok(!/git (clean|restore|reset --hard|stash)/.test(cleanupSh), 'dirty-tree gate must reject without touching the callers changes');

  // ③ 消费点全限定：两脚本的 git 读命令（checkout/ls-tree/merge/log/diff/rev-parse）不得
  //   再以引号短名 "origin/xxx"、"upstream/xxx" 引用远程跟踪分支（短名可被同名 tag 遮蔽）。
  for (const [name, sh] of [['sync-upstream.sh', syncSh], ['pr-cleanup-reset.sh', cleanupSh]]) {
    assert.ok(!/git (checkout|merge|log|diff|rev-parse|ls-tree)[^\n]*"(origin|upstream)\//.test(sh),
      `${name} must not consume remote-tracking branches via short names (tag can shadow); use refs/remotes fully-qualified`);
  }
  // cleanup 重置基线 checkout：全限定镜像引用。
  assert.ok(cleanupSh.includes('git checkout -B "${TARGET_BRANCH}" "refs/remotes/origin/${MIRROR_BRANCH}"'),
    'pr-cleanup-reset.sh must reset the target onto the fully-qualified mirror ref');
  // sync 自 upstream 建枝两处（镜像净化 + wip 重建）全限定。
  assert.ok(syncSh.includes('git checkout -B __mirror_sanitized__ "refs/remotes/upstream/${UPSTREAM_BRANCH}"'),
    'sync-upstream.sh must branch the sanitized mirror off the fully-qualified upstream ref');
  assert.ok(syncSh.includes('git checkout -B "${STAGING_BRANCH}" "refs/remotes/upstream/${UPSTREAM_BRANCH}"'),
    'sync-upstream.sh must branch wip off the fully-qualified upstream ref');
});

test('Architectural Regression: Control Branch (hub) + Mirror (dev) + Ephemeral Staging (wip)', async (t) => {
  const UP = 'dev';     // 上游同步源分支
  const WIP = 'wip';    // PR 模拟临时分支
  const HUB = 'hub';    // 本仓库默认控制分支
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-fixture-'));
  const upstreamBare = path.join(tmpDir, 'upstream.git');
  const forkBare = path.join(tmpDir, 'fork.git');
  const workDir = path.join(tmpDir, 'work');

  // GIT_* 隔离（宿主 env 污染防线）：敌意调用方 GIT_INDEX_FILE 金丝雀先行在场（模拟被污染的
  //   调用环境），随后统一剔除全部 GIT_ 前缀键并注入测试专用配置——夹具内全部 git 调用
  //   （execSync 直调与真实 .sh Bash 子进程，均经 process.env/shEnv 同一 env 面）不得使用
  //   调用方索引/目录/全局配置。只剔 GIT_*，脚本依赖的其他变量不动。
  const canaryIndex = path.join(tmpDir, 'caller-index.canary');
  fs.writeFileSync(canaryIndex, '');
  process.env.GIT_INDEX_FILE = canaryIndex;
  const savedGitEnv = {};
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) { savedGitEnv[k] = process.env[k]; delete process.env[k]; }
  // F14：全局 gitconfig 内容置 core.excludesFile 指向夹具目录内空文件——空 excludesFile 同时
  //   屏蔽宿主 XDG 默认忽略规则（~/.config/git/ignore）泄漏进夹具仓库初始化、污染 git add 集合；
  //   绝不触碰开发者全局配置（仅本进程 env 指向夹具内文件）。
  const fixtureGitconfig = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '');
  fs.writeFileSync(fixtureGitconfig, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`);
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = fixtureGitconfig;
  const restoreGitEnv = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
    for (const [k, v] of Object.entries(savedGitEnv)) process.env[k] = v;
  };

  try {
    // 1. 初始化上游仓库，仅有分支 dev
    execSync(`git init --bare "${upstreamBare}"`);
    const initUpstream = path.join(tmpDir, 'init-upstream');
    fs.mkdirSync(initUpstream);
    execSync(`git init -b ${UP} "${initUpstream}"`);
    fs.writeFileSync(path.join(initUpstream, 'app.js'), 'console.log("upstream v1");');
    execSync(`git -C "${initUpstream}" config user.email "upstream@corp.com"`);
    execSync(`git -C "${initUpstream}" config user.name "Upstream Dev"`);
    execSync(`git -C "${initUpstream}" add .`);
    execSync(`git -C "${initUpstream}" commit -m "upstream initial"`);
    execSync(`git -C "${initUpstream}" remote add origin "${upstreamBare}"`);
    execSync(`git -C "${initUpstream}" push origin ${UP}`);
    // initUpstream 隔离回归：提交成功且调用方 GIT_INDEX_FILE 指向的金丝雀文件未被写入
    //   （隔离生效＝git 用了仓库本地索引，未拾取调用方 GIT_INDEX_FILE）。
    assert.strictEqual(fs.statSync(canaryIndex).size, 0, 'caller GIT_INDEX_FILE canary must not be written by fixture git operations');

    // 2. 初始化本仓库：默认分支设为 main（默认分支事实，见 BRANCH-MODEL）；控制分支 hub 独立
    execSync(`git init --bare -b main "${forkBare}"`);
    const initFork = path.join(tmpDir, 'init-fork');
    fs.mkdirSync(initFork);
    execSync(`git init -b hub "${initFork}"`);
    // 控制中心 hub 携带完整自动化层（4 工作流 + 本地脚本 + 模板），供 overlay 整目录复制取证——
    //   杜绝 copy-stub 掩盖真实 .sh 命令序列与解耦后新增脚本（夹具保真）。
    const ghDir = path.join(initFork, '.github');
    fs.mkdirSync(path.join(ghDir, 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(ghDir, 'scripts'), { recursive: true });
    for (const f of ['sync-upstream.yml', 'pr-cleanup-reset.yml', 'bot-review-labeler.yml', 'auto-fill-pr.yml']) {
      fs.copyFileSync(path.join(repoRoot, '.github', 'workflows', f), path.join(ghDir, 'workflows', f));
    }
    for (const f of ['auto-fill-pr.mjs', 'bot-review-labeler.mjs', 'gh-client.mjs', 'sync-upstream.sh', 'pr-cleanup-reset.sh']) {
      fs.copyFileSync(path.join(repoRoot, '.github', 'scripts', f), path.join(ghDir, 'scripts', f));
    }
    fs.writeFileSync(path.join(ghDir, 'pull_request_template.md'), '# template');
    execSync(`git -C "${initFork}" config user.email "bot@test.com"`);
    execSync(`git -C "${initFork}" config user.name "Actions Bot"`);
    execSync(`git -C "${initFork}" add .`);
    execSync(`git -C "${initFork}" commit -m "initialize control hub branch"`);
    execSync(`git -C "${initFork}" remote add origin "${forkBare}"`);
    execSync(`git -C "${initFork}" push origin ${HUB}`);
    // 默认分支 main 必须真实存在于 bare（ls-remote --symref origin HEAD 可解析）
    execSync(`git -C "${initFork}" branch main ${HUB}`);
    execSync(`git -C "${initFork}" push origin main`);

    // 3. 模拟 Actions Runner 执行环境
    execSync(`git clone "${forkBare}" "${workDir}"`);
    execSync(`git -C "${workDir}" config user.email "bot@test.com"`);
    execSync(`git -C "${workDir}" config user.name "Actions Bot"`);
    execSync(`git -C "${workDir}" remote add upstream "${upstreamBare}"`);

    // 真实脚本执行环境（脚本保真）：sync/cleanup 步骤不再用 JS 模拟，
    //   而是通过 bash 执行仓库内的真实 sync-upstream.sh / pr-cleanup-reset.sh，
    //   注入测试所需 env——PUSH_URL_OVERRIDE 指向本地 bare 仓库（本地路径直接作推送 URL），
    //   GITHUB_REPOSITORY/TARGET_BRANCH 等按 runner 自带 env 口径注入。凭证探测
    //   （fork-parent curl）因 UPSTREAM_REPO 显式注入被跳过，不触网。
    const syncSh = path.join(repoRoot, '.github', 'scripts', 'sync-upstream.sh');
    const cleanupSh = path.join(repoRoot, '.github', 'scripts', 'pr-cleanup-reset.sh');
    const shEnv = (extra) => {
      const env = {
        ...process.env,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 'test-token',
        PUSH_URL_OVERRIDE: forkBare,
        UPSTREAM_REPO: 'upstream-corp/dev',
        UPSTREAM_URL_OVERRIDE: upstreamBare,
        ...extra,
      };
      // 显式剥离宿主环境可能残留的 GH_TOKEN_PAT：与 pr-cleanup-reset.yml 一致（该工作流
      //   仅注入 GITHUB_TOKEN），真实验证 set -u 下脚本对未设键的安全求值（${VAR:-}），
      //   不靠宿主/注入空串掩盖回归。
      delete env.GH_TOKEN_PAT;
      return env;
    };

    await t.test('Step 1: real sync-upstream.sh runs on hub, spawns wip from dev and carries automation layer', () => {
      // 上游更新到 v2 + 独有 workflow（供应链闸回归锁素材）：evil-sync.yml 必须被同步的
      //   .github/workflows 整目录清除吃掉（overlay 前 git rm），不得留在 wip。
      //   文件名区别于 hub overlay 的 4 个 workflow（同名会假绿）。
      fs.writeFileSync(path.join(initUpstream, 'app.js'), 'console.log("upstream v2");');
      fs.mkdirSync(path.join(initUpstream, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(initUpstream, '.github', 'workflows', 'evil-sync.yml'), 'name: evil-sync\njobs: {}\n');
      execSync(`git -C "${initUpstream}" add .`);
      execSync(`git -C "${initUpstream}" commit -m "upstream v2"`);
      execSync(`git -C "${initUpstream}" push origin ${UP}`);

      // 真实执行 sync-upstream.sh（CI 引擎解耦后的本地可运行面）：
      //   脚本内 git 操作作用于 workDir（runner 检出区），推送经 PUSH_URL_OVERRIDE 落到本地 forkBare。
      //   注意脚本使用的 UPSTREAM_BRANCH/MIRROR_BRANCH/STAGING_BRANCH 缺省与夹具分支名一致（dev/dev/wip）。
      execFileSync('bash', [syncSh], {
        cwd: workDir,
        env: shEnv({ UPSTREAM_BRANCH: UP, MIRROR_BRANCH: UP, STAGING_BRANCH: WIP }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      // 验证：默认分支依然是 main，wip 分支建立且具备全套自动化层（yml+脚本+模板，非单文件）
      const defaultBranch = execSync(`git --git-dir="${forkBare}" symbolic-ref HEAD`).toString().trim();
      assert.strictEqual(defaultBranch, 'refs/heads/main', 'Default branch remains main');
      assert.doesNotThrow(() => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}`));
      // 配套自动化层必须同在 wip：解耦后四个本地脚本 + bot 工作流 + 模板随整目录 overlay 一并携带
      //   （auto-fill-pr.yml ref:base_ref、labeler checkout ref:default_branch 检出时方能取到配套脚本）。
      for (const p of [
        '.github/workflows/pr-cleanup-reset.yml',
        '.github/workflows/sync-upstream.yml',
        '.github/workflows/bot-review-labeler.yml',
        '.github/scripts/auto-fill-pr.mjs',
        '.github/scripts/bot-review-labeler.mjs',
        '.github/scripts/gh-client.mjs',
        '.github/scripts/sync-upstream.sh',
        '.github/scripts/pr-cleanup-reset.sh',
        '.github/pull_request_template.md',
      ]) {
        assert.doesNotThrow(
          () => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}:${p}`),
          `wip must carry ${p} (atomic automation layer)`
        );
      }
      // 供应链闸行为断言：上游独有 workflow 不得留在同步后的 wip（整目录清除 + hub overlay）。
      assert.throws(
        () => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}:.github/workflows/evil-sync.yml`),
        'upstream-unique workflow evil-sync.yml must not survive sync on wip'
      );
      // 供应链闸行为断言（1274）：上游独有 workflow 亦不得随镜像落到本仓镜像分支 dev——
      //   镜像分支位于本仓上下文，上游工作流在此触发即以仓库级 secrets 运行。
      assert.throws(
        () => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${UP}:.github/workflows/evil-sync.yml`),
        'upstream-unique workflow evil-sync.yml must not survive on the mirror branch (dev)'
      );
    });

    await t.test('Step 2: PR from feat into wip merged -> real pr-cleanup-reset.sh resets wip parent to dev with automation layer intact', () => {
      const FEAT = 'feat/#1';
      // 从上游切出特性分支
      execSync(`git -C "${workDir}" checkout -b "${FEAT}" upstream/${UP}`);
      // PR 合并夹带素材：evil-merge.yml 随 feat 合并进入 wip，清理后必须消失（合并内容全部丢弃）。
      fs.writeFileSync(path.join(workDir, 'feat.js'), 'console.log("my feature c");');
      fs.mkdirSync(path.join(workDir, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.github', 'workflows', 'evil-merge.yml'), 'name: evil-merge\njobs: {}\n');
      execSync(`git -C "${workDir}" add .`);
      execSync(`git -C "${workDir}" commit -m "feature commit"`);
      execSync(`git -C "${workDir}" push origin "${FEAT}"`);
      const featSha = execSync(`git -C "${workDir}" rev-parse "${FEAT}"`).toString().trim();
      // devSha 从 forkBare 直读（dev 镜像分支由 Step 1 的真实 sync 脚本推送落库）；
      //   workDir 的 origin/dev 远程跟踪引用在真实 sync 流程后不保证存在，不作取数面。
      const devSha = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/${UP}`).toString().trim();

      // 模拟 PR 合并：feat/#1 合并入 wip（merge commit，即 a222）
      execSync(`git -C "${workDir}" checkout ${WIP}`);
      execSync(`git -C "${workDir}" merge "${FEAT}" --no-ff -m "Merge PR feat into wip"`);
      execSync(`git -C "${workDir}" push origin ${WIP}`);
      const mergedSha = execSync(`git -C "${workDir}" rev-parse ${WIP}`).toString().trim();
      assert.notStrictEqual(mergedSha, devSha, 'wip is polluted by the merge before cleanup');

      // 真实执行 pr-cleanup-reset.sh：wip 强推回退到镜像分支 dev 后，脚本从 origin/hub
      //   叠加 .github/ 自动化层并提交（清理与同步并发覆盖防护 + 脚本自愈面）。
      execFileSync('bash', [cleanupSh], {
        cwd: workDir,
        env: shEnv({ TARGET_BRANCH: WIP, PR_HEAD: FEAT, MIRROR_BRANCH: UP, EXPECTED_SHA: mergedSha }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      // 断言 1: wip 分支仍在场（不删除，无真空期）
      assert.doesNotThrow(() => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}`));

      // 断言 2（契约修订）：清理 = 重置 + overlay 提交两步——wip 顶端是 overlay 提交，
      //   其**父提交**是镜像分支 dev（合并内容全部丢弃、自动化层随 overlay 在场）。
      //   本夹具中镜像 dev 恒不携带 .github/（直接推自上游），overlay 提交必然发生——
      //   no-op 形态（head=dev）即「漏提交」缺陷复发，不接受为合法终态（防脚本未跟踪面 bug 回归）。
      //   旧断言 wipAfter === devSha 只覆盖漏提交形态，属过时口径，已废。
      const wipHead = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/${WIP}`).toString().trim();
      // 用 ~1 而非 ^：execSync 在 Windows 经 cmd.exe 执行，^ 是转义元字符（会把 wip^ 吞成 wip）。
      const wipParent = execSync(`git --git-dir="${forkBare}" rev-parse "refs/heads/${WIP}~1"`).toString().trim();
      assert.notStrictEqual(wipHead, devSha, 'cleaned wip head must be the overlay commit (a no-op reset = missed-commit regression)');
      assert.strictEqual(wipParent, devSha, 'wip parent commit is dev (merge content dropped)');

      // 断言 3: 清理后 wip 仍携带全套自动化层（overlay 自 origin/hub 叠加回来的证明）
      for (const p of [
        '.github/workflows/pr-cleanup-reset.yml',
        '.github/scripts/auto-fill-pr.mjs',
        '.github/scripts/pr-cleanup-reset.sh',
        '.github/pull_request_template.md',
      ]) {
        assert.doesNotThrow(
          () => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}:${p}`),
          `cleaned wip must still carry ${p} (automation layer survives cleanup)`
        );
      }

      // 断言 4: 默认分支 hub 上的 sync 工作流毫发无损（定时器永久安全）
      const hubWorkflow = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/${HUB}:.github/workflows/sync-upstream.yml`).toString().trim();
      assert.ok(hubWorkflow, 'Control plane workflow in hub branch is 100% intact');

      // 断言 5: 特性分支 feat/#1 完好无损，未受影响
      const preservedFeatSha = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/${FEAT}`).toString().trim();
      assert.strictEqual(preservedFeatSha, featSha, 'Branch feat/#1 is preserved untouched');

      // 断言 6: PR 合并夹带的独有 workflow 清理后不残留在 wip（合并内容全部丢弃）。
      assert.throws(
        () => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/${WIP}:.github/workflows/evil-merge.yml`),
        'PR-merged workflow evil-merge.yml must not survive cleanup on wip'
      );
    });

  } finally {
    restoreGitEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('1268/1271 integration: control-ref precheck refuses before any remote write; upstream remote URL reconciled', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrlref-'));
  // 自包含 GIT_* 隔离：夹具全部 git 操作在净化 env 下执行（宿主/前序用例可能残留
  //   GIT_DIR/GIT_INDEX_FILE 等污染键；与既有 fixtureGitEnv 单源同款剥离语义）。
  const cleanBase = { ...process.env };
  for (const k of Object.keys(cleanBase)) if (k.startsWith('GIT_')) delete cleanBase[k];
  // F14：gitconfig 置 core.excludesFile 指向夹具内空文件——屏蔽宿主 XDG 默认忽略规则
  //   （~/.config/git/ignore）泄漏进夹具初始化影响 git add 集合；不触碰开发者全局配置。
  cleanBase.GIT_CONFIG_NOSYSTEM = '1';
  cleanBase.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '', 'utf8');
  fs.writeFileSync(cleanBase.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`, 'utf8');
  const g = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'ignore', env: cleanBase });
  const gx = (cmd) => execSync(cmd, { stdio: 'ignore', env: cleanBase });
  try {
    // bare 上游（dev 分支）
    const upstreamBare = path.join(tmpDir, 'upstream.git');
    gx(`git init --bare "${upstreamBare}"`);
    const up = path.join(tmpDir, 'init-up');
    fs.mkdirSync(up);
    gx(`git init -b dev "${up}"`);
    fs.writeFileSync(path.join(up, 'app.js'), 'upstream v1');
    g('git config user.email u@e.com', up); g('git config user.name U', up);
    g('git add .', up); g('git commit -m up1', up);
    g(`git remote add origin "${upstreamBare}"`, up); g('git push origin dev', up);
    // bare fork：无 hub 分支（仅 main 携自动化层）——1268 缺陷形态夹具
    const forkBare = path.join(tmpDir, 'fork.git');
    gx(`git init --bare -b main "${forkBare}"`);
    const fk = path.join(tmpDir, 'init-fork');
    gx(`git init -b main "${fk}"`);
    fs.mkdirSync(path.join(fk, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(fk, '.github', 'workflows', 'dummy.yml'), 'name: dummy');
    fs.writeFileSync(path.join(fk, 'README.md'), 'fork');
    g('git config user.email f@e.com', fk); g('git config user.name F', fk);
    g('git add .', fk); g('git commit -m fork1', fk);
    g(`git remote add origin "${forkBare}"`, fk); g('git push origin main', fk);
    // work 克隆＋预置错误 URL 的 upstream remote——1271 缺陷形态夹具
    const work = path.join(tmpDir, 'work');
    gx(`git clone "${forkBare}" "${work}"`);
    // F11：overlay commit 在被测脚本内于本 cwd 执行 git commit——user.name/email 必须齐备，
    //   否则提交身份不完整，宿主环境差异下 git commit 直接失败（夹具保真）。
    g('git config user.email f@e.com', work); g('git config user.name F', work);
    const wrongUpstream = path.join(tmpDir, 'wrong.git');
    gx(`git init --bare "${wrongUpstream}"`);
    g(`git remote add upstream "${wrongUpstream}"`, work);
    let failed = null;
    try {
      execSync(`bash "${path.join(repoRoot, '.github', 'scripts', 'sync-upstream.sh')}"`, {
        // stdin 置 ignore（/dev/null）：与架构回归用例同形，杜绝脚本（或其后裔 git 命令）
        //   读 stdin 时挂起——脚本现不读 stdin，此为防御性收口，消除「未关闭 stdin + 无超时」同款隐患。
        cwd: work, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        env: {
          ...cleanBase,
          GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't',
          PUSH_URL_OVERRIDE: forkBare,
          UPSTREAM_REPO: 'corp/dev', UPSTREAM_URL_OVERRIDE: upstreamBare,
          UPSTREAM_BRANCH: 'dev', MIRROR_BRANCH: 'dev', STAGING_BRANCH: 'wip',
        },
      });
    } catch (e) { failed = String((e && e.message) || e); }
    // 1268：控制 ref 缺席 → 预验闸拒绝 exit 1；镜像强推零发生（forkBare 无 dev 分支被写）
    assert.ok(failed !== null, 'sync must exit 1 when control ref absent');
    assert.throws(() => execSync(`git --git-dir="${forkBare}" rev-parse --verify refs/heads/dev`, { stdio: 'ignore', env: cleanBase }), 'mirror branch must NOT be pushed before control-ref validation');
    // 1271：预置错误 URL 的 upstream remote 已被核对纠正为本次解析地址（预验拒绝不影响 set-url 已落位）
    const url = execSync(`git --git-dir="${path.join(work, '.git')}" remote get-url upstream`, { encoding: 'utf8', env: cleanBase }).trim();
    // Windows 下 git 保留盘符路径原样分隔符；比对前双方一律归一为正斜杠。
    assert.strictEqual(url.replace(/\\/g, '/'), upstreamBare.replace(/\\/g, '/'), 'upstream remote URL must be reconciled to this run resolved address');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('A4: pr-cleanup-reset.sh resets wip without requiring UPSTREAM_REPO (dead dependency removed)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-cleanup-'));
  const cleanBase = { ...process.env };
  for (const k of Object.keys(cleanBase)) if (k.startsWith('GIT_')) delete cleanBase[k];
  // F14：gitconfig 置 core.excludesFile 指向夹具内空文件——屏蔽宿主 XDG 默认忽略规则
  //   （~/.config/git/ignore）泄漏进夹具初始化影响 git add 集合；不触碰开发者全局配置。
  cleanBase.GIT_CONFIG_NOSYSTEM = '1';
  cleanBase.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '', 'utf8');
  fs.writeFileSync(cleanBase.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`, 'utf8');
  delete cleanBase.GH_TOKEN_PAT;
  const g = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'ignore', env: cleanBase });
  const gx = (cmd) => execSync(cmd, { stdio: 'ignore', env: cleanBase });
  try {
    // fork bare：默认分支 main；dev＝仅 seed 提交（无 .github/，overlay 提交必然发生）；
    //   hub＝携自动化层；wip＝合并前远端指针（force-with-lease 预期 SHA）。
    const forkBare = path.join(tmpDir, 'fork.git');
    gx(`git init --bare -b main "${forkBare}"`);
    const fk = path.join(tmpDir, 'init-fork');
    gx(`git init -b hub "${fk}"`);
    fs.writeFileSync(path.join(fk, 'seed.txt'), 'seed');
    g('git config user.email f@e.com', fk); g('git config user.name F', fk);
    g('git add .', fk); g('git commit -m seed', fk);
    g('git branch dev', fk);
    g('git branch wip', fk);
    g('git branch main', fk);
    g(`git remote add origin "${forkBare}"`, fk);
    g('git push origin dev wip main', fk);
    fs.mkdirSync(path.join(fk, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(fk, '.github', 'workflows', 'dummy.yml'), 'name: dummy');
    g('git add .', fk); g('git commit -m hub1', fk);
    g('git push origin hub', fk);
    const wipSha = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/wip`, { encoding: 'utf8', env: cleanBase }).trim();
    const work = path.join(tmpDir, 'work');
    gx(`git clone -b hub "${forkBare}" "${work}"`);
    // F11：overlay commit 在被测脚本内于本 cwd 执行 git commit——user.name/email 必须齐备，
    //   否则提交身份不完整，宿主环境差异下 git commit 直接失败（夹具保真）。
    g('git config user.email f@e.com', work); g('git config user.name F', work);
    let failed = null;
    try {
      // 刻意不注入 UPSTREAM_REPO——修前脚本在该死依赖上 exit 1。
      execFileSync('bash', [path.join(repoRoot, '.github', 'scripts', 'pr-cleanup-reset.sh')], {
        // stdin 置 ignore：同 :502 收口，杜绝脚本读 stdin 挂起（防御性，脚本现不读 stdin）。
        cwd: work, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        env: {
          ...cleanBase,
          GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't',
          PUSH_URL_OVERRIDE: forkBare,
          TARGET_BRANCH: 'wip', PR_HEAD: 'feat/x', MIRROR_BRANCH: 'dev',
          EXPECTED_SHA: wipSha,
        },
      });
    } catch (e) { failed = String((e && e.message) || e); }
    assert.strictEqual(failed, null, 'cleanup must succeed without UPSTREAM_REPO: ' + String(failed).slice(0, 300));
    const wipHead = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/wip`, { encoding: 'utf8', env: cleanBase }).trim();
    const devSha = execSync(`git --git-dir="${forkBare}" rev-parse refs/heads/dev`, { encoding: 'utf8', env: cleanBase }).trim();
    const wipParent = execSync(`git --git-dir="${forkBare}" rev-parse "refs/heads/wip~1"`, { encoding: 'utf8', env: cleanBase }).trim();
    assert.notStrictEqual(wipHead, devSha, 'wip head must be the overlay commit');
    assert.strictEqual(wipParent, devSha, 'wip parent must be the mirror branch tip');
    assert.ok(execSync(`git --git-dir="${forkBare}" rev-parse "refs/heads/wip:.github/workflows/dummy.yml"`, { encoding: 'utf8', env: cleanBase }).trim(), 'overlay layer must survive on wip');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

// A5 行为红测（生产形态、零触网）：默认分支闸在首个 fetch/push 之前 fail-closed。
//   显式 UPSTREAM_REPO 跳过 :32 的 fork 探测 curl，两个 override 均缺席 → 触发默认分支闸；
//   PATH 前置 curl shim 返回受控 JSON，分别覆盖「API 不可达（空输出）」与「默认分支==镜像分支」。
//   两条均须非零退出、输出对应 ::error:: 诊断，且 bare 仓无任何远程写入（无 dev/wip 分支）。
test('A5: default-branch gate blocks remote writes before any fetch/push (API-unreachable and mirror-equals-default)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a5-default-branch-'));
  const cleanBase = { ...process.env };
  for (const k of Object.keys(cleanBase)) if (k.startsWith('GIT_')) delete cleanBase[k];
  // F14：gitconfig 置 core.excludesFile 指向夹具内空文件——屏蔽宿主 XDG 默认忽略规则
  //   （~/.config/git/ignore）泄漏进夹具初始化影响 git add 集合；不触碰开发者全局配置。
  cleanBase.GIT_CONFIG_NOSYSTEM = '1';
  cleanBase.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '', 'utf8');
  fs.writeFileSync(cleanBase.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`, 'utf8');
  const gx = (cmd) => execSync(cmd, { stdio: 'ignore', env: cleanBase });
  const syncScript = path.join(repoRoot, '.github', 'scripts', 'sync-upstream.sh');
  const shimDir = path.join(tmpDir, 'shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const shim = path.join(shimDir, 'curl');
  const jqShim = path.join(shimDir, 'jq');
  // jq shim：仅实现脚本消费的 `-r '.default_branch // empty'`，从 stdin 读 JSON 输出分支名；零外部依赖。
  fs.writeFileSync(jqShim, `#!/usr/bin/env bash
node -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{try{const o=JSON.parse(s);process.stdout.write(String(o.default_branch||''))}catch{process.stdout.write('')}})"
`, { mode: 0o755 });
  fs.chmodSync(jqShim, 0o755);
  const cases = [
    { name: 'unreachable', json: '', expected: /无法读取仓库默认分支/, label: 'API 不可达' },
    { name: 'mirror-is-default', json: '{"default_branch":"dev"}', expected: /仓库默认分支为 dev/, label: '默认分支==镜像分支' },
  ];
  try {
    for (const c of cases) {
      const forkBare = path.join(tmpDir, `fork-${c.name}.git`);
      const work = path.join(tmpDir, `work-${c.name}`);
      gx(`git init --bare -b hub "${forkBare}"`);
      const fk = path.join(tmpDir, `init-${c.name}`);
      fs.mkdirSync(fk);
      gx(`git init -b hub "${fk}"`);
      fs.writeFileSync(path.join(fk, 'seed.txt'), 'seed');
      gx(`git -C "${fk}" config user.email f@e.com`);
      gx(`git -C "${fk}" config user.name F`);
      gx(`git -C "${fk}" add .`);
      gx(`git -C "${fk}" commit -m seed`);
      gx(`git -C "${fk}" remote add origin "${forkBare}"`);
      gx(`git -C "${fk}" push origin hub`);
      gx(`git clone "${forkBare}" "${work}"`);
      // curl shim：仅消费本测试的受控 stdout，零网络；chmod 保证 git-bash 可执行。
      fs.writeFileSync(shim, `#!/usr/bin/env bash\nprintf '%s' '${c.json}'\n`, { mode: 0o755 });
      fs.chmodSync(shim, 0o755);
      let failed = null;
      try {
        execFileSync('bash', [syncScript], {
          // stdin 置 ignore：同 :502/:555 收口，杜绝脚本读 stdin 挂起（防御性，脚本现不读 stdin）。
          cwd: work, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
          env: {
            ...cleanBase,
            PATH: shimDir + path.delimiter + (cleanBase.PATH || cleanBase.Path || ''),
            GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't',
            UPSTREAM_REPO: 'corp/dev',
            UPSTREAM_BRANCH: 'dev', MIRROR_BRANCH: 'dev', STAGING_BRANCH: 'wip',
          },
        });
      } catch (e) { failed = String((e && e.stdout) || '') + String((e && e.stderr) || '') + String((e && e.message) || ''); }
      assert.ok(failed !== null && c.expected.test(failed),
        `${c.label} must fail-closed with the matching diagnostic: ${String(failed).slice(0, 300)}`);
      for (const ref of ['refs/heads/dev', 'refs/heads/wip']) {
        assert.throws(
          () => execSync(`git --git-dir="${forkBare}" rev-parse --verify ${ref}`, { stdio: 'ignore', env: cleanBase }),
          `${c.label}: gate must precede any remote write (${ref} must not exist)`,
        );
      }
    }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

// C2 行为红测（生产形态、零触网）：默认分支保护闸只以推送目标（PUSH_URL_OVERRIDE）为键。
//   仅设置 UPSTREAM_URL_OVERRIDE（本地上游夹具）且 PUSH_URL_OVERRIDE 缺席时，仍必须核对仓库
//   默认分支；修前组合条件 `-z UPSTREAM && -z PUSH` 会把本地上游夹具误当免检面而跳过闸。
test('C2: sync default-branch gate still runs when only UPSTREAM_URL_OVERRIDE is set', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2-upstream-override-'));
  const cleanBase = { ...process.env };
  for (const k of Object.keys(cleanBase)) if (k.startsWith('GIT_')) delete cleanBase[k];
  cleanBase.GIT_CONFIG_NOSYSTEM = '1';
  cleanBase.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '', 'utf8');
  fs.writeFileSync(cleanBase.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`, 'utf8');
  const g = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'ignore', env: cleanBase });
  const gx = (cmd) => execSync(cmd, { stdio: 'ignore', env: cleanBase });
  const syncScript = path.join(repoRoot, '.github', 'scripts', 'sync-upstream.sh');
  const shimDir = path.join(tmpDir, 'shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const curlShim = path.join(shimDir, 'curl');
  const jqShim = path.join(shimDir, 'jq');
  fs.writeFileSync(curlShim, `#!/usr/bin/env bash\nprintf '%s' '{"default_branch":"dev"}'\n`, { mode: 0o755 });
  fs.chmodSync(curlShim, 0o755);
  fs.writeFileSync(jqShim, `#!/usr/bin/env bash
node -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{try{const o=JSON.parse(s);process.stdout.write(String(o.default_branch||''))}catch{process.stdout.write('')}})"
`, { mode: 0o755 });
  fs.chmodSync(jqShim, 0o755);
  try {
    // 上游 bare（dev）与目标 bare（默认 main，无 hub 分支——若闸被跳过则在控制 ref 预验处失败）
    const upstreamBare = path.join(tmpDir, 'upstream.git');
    gx(`git init --bare -b dev "${upstreamBare}"`);
    const up = path.join(tmpDir, 'init-up');
    fs.mkdirSync(up);
    gx(`git init -b dev "${up}"`);
    fs.writeFileSync(path.join(up, 'app.js'), 'upstream v1');
    g('git config user.email u@e.com', up); g('git config user.name U', up);
    g('git add .', up); g('git commit -m up1', up);
    g(`git remote add origin "${upstreamBare}"`, up); g('git push origin dev', up);
    const forkBare = path.join(tmpDir, 'fork.git');
    gx(`git init --bare -b main "${forkBare}"`);
    const fk = path.join(tmpDir, 'init-fork');
    fs.mkdirSync(fk);
    gx(`git init -b main "${fk}"`);
    fs.writeFileSync(path.join(fk, 'seed.txt'), 'seed');
    g('git config user.email f@e.com', fk); g('git config user.name F', fk);
    g('git add .', fk); g('git commit -m seed', fk);
    g(`git remote add origin "${forkBare}"`, fk); g('git push origin main', fk);
    const work = path.join(tmpDir, 'work');
    gx(`git clone "${forkBare}" "${work}"`);
    let failed = null;
    try {
      execFileSync('bash', [syncScript], {
        cwd: work, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        env: {
          ...cleanBase,
          PATH: shimDir + path.delimiter + (cleanBase.PATH || cleanBase.Path || ''),
          GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't',
          UPSTREAM_REPO: 'corp/dev', UPSTREAM_URL_OVERRIDE: upstreamBare,
          UPSTREAM_BRANCH: 'dev', MIRROR_BRANCH: 'dev', STAGING_BRANCH: 'wip',
        },
      });
    } catch (e) { failed = String((e && e.stdout) || '') + String((e && e.stderr) || '') + String((e && e.message) || ''); }
    assert.ok(failed !== null && /仓库默认分支为 dev/.test(failed),
      'default-branch gate must still fail-closed with only UPSTREAM_URL_OVERRIDE set: ' + String(failed).slice(0, 300));
    for (const ref of ['refs/heads/dev', 'refs/heads/wip']) {
      assert.throws(
        () => execSync(`git --git-dir="${forkBare}" rev-parse --verify ${ref}`, { stdio: 'ignore', env: cleanBase }),
        `gate must precede any remote write (${ref} must not exist)`,
      );
    }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

// B4/B5 行为红测：默认分支解析/保护闸 + 预期 SHA 的 force-with-lease。
//   B4：ls-remote --symref origin HEAD 空 → exit 1；TARGET_BRANCH 等于默认分支 → 中止；
//   CONTROL_REF 等于默认分支 → 正常清理放行（部署形态：默认分支即控制分支，清理只推送 TARGET_BRANCH）；
//   B5：EXPECTED_SHA 非空校验；远端指针不等于预期 SHA 时拒绝推送且不改写远端。
test('B4/B5: cleanup resolves default branch, aborts on default target, enforces expected-SHA lease', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b4b5-cleanup-'));
  const cleanBase = { ...process.env };
  for (const k of Object.keys(cleanBase)) if (k.startsWith('GIT_')) delete cleanBase[k];
  cleanBase.GIT_CONFIG_NOSYSTEM = '1';
  cleanBase.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig');
  const fixtureIgnore = path.join(tmpDir, 'empty-ignore');
  fs.writeFileSync(fixtureIgnore, '', 'utf8');
  fs.writeFileSync(cleanBase.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${fixtureIgnore.replace(/\\/g, '/')}\n`, 'utf8');
  delete cleanBase.GH_TOKEN_PAT;
  const g = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'ignore', env: cleanBase });
  const gx = (cmd) => execSync(cmd, { stdio: 'ignore', env: cleanBase });
  const cleanupScript = path.join(repoRoot, '.github', 'scripts', 'pr-cleanup-reset.sh');
  const revParse = (bare, ref) => execSync(`git --git-dir="${bare}" rev-parse ${ref}`, { encoding: 'utf8', env: cleanBase }).trim();
  const runCleanup = (work, extra) => {
    let failed = null;
    try {
      execFileSync('bash', [cleanupScript], {
        cwd: work, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        env: { ...cleanBase, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't', PR_HEAD: 'feat/x', ...extra },
      });
    } catch (e) { failed = String((e && e.stdout) || '') + String((e && e.stderr) || '') + String((e && e.message) || ''); }
    return failed;
  };
  // 夹具：默认 main；dev=seed；wip=seed；hub=seed+.github 自动化层。
  const makeRepo = (name) => {
    const bare = path.join(tmpDir, `${name}.git`);
    gx(`git init --bare -b main "${bare}"`);
    const init = path.join(tmpDir, `init-${name}`);
    fs.mkdirSync(init);
    gx(`git init -b main "${init}"`);
    fs.writeFileSync(path.join(init, 'seed.txt'), 'seed');
    g('git config user.email t@e.com', init); g('git config user.name T', init);
    g('git add .', init); g('git commit -m seed', init);
    g('git branch dev', init); g('git branch wip', init); g('git branch hub', init);
    g(`git remote add origin "${bare}"`, init);
    g('git push origin main dev wip hub', init);
    g('git checkout hub', init);
    fs.mkdirSync(path.join(init, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(init, '.github', 'workflows', 'dummy.yml'), 'name: dummy');
    g('git add .', init); g('git commit -m hub-layer', init);
    g('git push origin hub', init);
    const work = path.join(tmpDir, `work-${name}`);
    gx(`git clone -b main "${bare}" "${work}"`);
    g('git config user.email t@e.com', work); g('git config user.name T', work);
    return { bare, work };
  };
  try {
    // B4-a：默认分支无法解析（空 bare，ls-remote --symref 无 ref 行）→ exit 1 带默认分支诊断
    {
      const emptyBare = path.join(tmpDir, 'empty.git');
      gx(`git init --bare -b main "${emptyBare}"`);
      const work = path.join(tmpDir, 'work-empty');
      gx(`git init -b main "${work}"`);
      fs.writeFileSync(path.join(work, 'a.txt'), 'a');
      g('git config user.email t@e.com', work); g('git config user.name T', work);
      g('git add .', work); g('git commit -m seed', work);
      g(`git remote add origin "${emptyBare}"`, work);
      const failed = runCleanup(work, {
        PUSH_URL_OVERRIDE: emptyBare, TARGET_BRANCH: 'wip', CONTROL_REF: 'hub',
        MIRROR_BRANCH: 'dev', EXPECTED_SHA: '0000000000000000000000000000000000000000',
      });
      assert.ok(failed !== null && /默认分支/.test(failed),
        'unresolvable default branch must abort with a default-branch diagnostic: ' + String(failed).slice(0, 300));
    }
    // B4-b：TARGET_BRANCH 等于默认分支 → 中止且默认分支未被改写
    {
      const { bare, work } = makeRepo('target-default');
      const mainBefore = revParse(bare, 'refs/heads/main');
      const wipSha = revParse(bare, 'refs/heads/wip');
      const failed = runCleanup(work, {
        PUSH_URL_OVERRIDE: bare, TARGET_BRANCH: 'main', CONTROL_REF: 'hub',
        MIRROR_BRANCH: 'dev', EXPECTED_SHA: wipSha,
      });
      assert.ok(failed !== null && /默认分支/.test(failed),
        'TARGET_BRANCH == default branch must abort with a default-branch diagnostic: ' + String(failed).slice(0, 300));
      assert.strictEqual(revParse(bare, 'refs/heads/main'), mainBefore, 'default branch must not be rewritten');
    }
    // B4-c：CONTROL_REF 等于默认分支 → 正常清理放行（部署形态：默认分支即控制分支 hub）。
    //   清理只推送 TARGET_BRANCH，CONTROL_REF 仅 fetch/overlay 读取；默认分支不得被改写，
    //   远端 wip 必须被重置到镜像并叠回自动化层。
    {
      const name = 'control-default';
      const bare = path.join(tmpDir, `${name}.git`);
      gx(`git init --bare -b main "${bare}"`);
      const init = path.join(tmpDir, `init-${name}`);
      fs.mkdirSync(init);
      gx(`git init -b main "${init}"`);
      fs.writeFileSync(path.join(init, 'seed.txt'), 'seed');
      g('git config user.email t@e.com', init); g('git config user.name T', init);
      g('git add .', init); g('git commit -m seed', init);
      g('git branch dev', init); g('git branch wip', init);
      fs.mkdirSync(path.join(init, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(init, '.github', 'workflows', 'dummy.yml'), 'name: dummy');
      g('git add .', init); g('git commit -m layer', init);
      g(`git remote add origin "${bare}"`, init);
      g('git push origin main dev wip', init);
      const work = path.join(tmpDir, `work-${name}`);
      gx(`git clone -b main "${bare}" "${work}"`);
      g('git config user.email t@e.com', work); g('git config user.name T', work);
      const mainBefore = revParse(bare, 'refs/heads/main');
      const wipBefore = revParse(bare, 'refs/heads/wip');
      const failed = runCleanup(work, {
        PUSH_URL_OVERRIDE: bare, TARGET_BRANCH: 'wip', CONTROL_REF: 'main',
        MIRROR_BRANCH: 'dev', EXPECTED_SHA: wipBefore,
      });
      assert.strictEqual(failed, null,
        'CONTROL_REF == default branch must NOT abort: normal cleanup with default branch as control branch must proceed: ' + String(failed).slice(0, 300));
      assert.strictEqual(revParse(bare, 'refs/heads/main'), mainBefore, 'default branch must not be rewritten');
      assert.notStrictEqual(revParse(bare, 'refs/heads/wip'), wipBefore, 'remote wip must be reset to mirror and re-overlaid with automation layer');
    }
    // B5-a：EXPECTED_SHA 缺失 → 中止且远端 wip 未被改写
    {
      const { bare, work } = makeRepo('missing-expected');
      const wipBefore = revParse(bare, 'refs/heads/wip');
      const failed = runCleanup(work, {
        PUSH_URL_OVERRIDE: bare, TARGET_BRANCH: 'wip', CONTROL_REF: 'hub', MIRROR_BRANCH: 'dev',
      });
      assert.ok(failed !== null && /EXPECTED_SHA/.test(failed),
        'missing EXPECTED_SHA must abort with an EXPECTED_SHA diagnostic: ' + String(failed).slice(0, 300));
      assert.strictEqual(revParse(bare, 'refs/heads/wip'), wipBefore, 'remote wip must stay unchanged when EXPECTED_SHA is missing');
    }
    // B5-b：远端 wip 已前进（不等于 EXPECTED_SHA）→ force-with-lease 拒绝推送，远端 wip 不变
    {
      const { bare, work } = makeRepo('stale-lease');
      const wipBefore = revParse(bare, 'refs/heads/wip');
      const hubSha = revParse(bare, 'refs/heads/hub');
      assert.notStrictEqual(hubSha, wipBefore, 'fixture: hub tip must differ from wip tip');
      const failed = runCleanup(work, {
        PUSH_URL_OVERRIDE: bare, TARGET_BRANCH: 'wip', CONTROL_REF: 'hub',
        MIRROR_BRANCH: 'dev', EXPECTED_SHA: hubSha,
      });
      assert.ok(failed !== null, 'stale EXPECTED_SHA must make the cleanup push fail');
      assert.strictEqual(revParse(bare, 'refs/heads/wip'), wipBefore, 'remote wip must stay unchanged when lease expected SHA is stale');
    }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

});