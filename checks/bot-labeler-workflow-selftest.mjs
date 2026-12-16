import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = path.join(root, '.github', 'workflows', 'bot-review-labeler.yml');
const labelerMjsPath = path.join(root, '.github', 'scripts', 'bot-review-labeler.mjs');
// CI 引擎解耦（2b 实现阶段）：业务逻辑已迁入 .mjs，脚本级结构锚改读模块本体（text）；
//   YAML 级锚（触发/权限/双 job/concurrency/checkout/run 行零插值）读 wfText。
const wfText = fs.readFileSync(workflowPath, 'utf8');
const text = fs.readFileSync(labelerMjsPath, 'utf8');

// 结构断言用 check（首错即停）；行为 harness 用非抛出 record 以逐格留证。
function check(name, ok, detail = '') {
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  console.log(`OK   ${name}`);
}
let behaviorFailures = 0;

check('bot-labeler-resolve-pr-job',
  wfText.includes('resolve-pr:') &&
  text.includes('listPullRequestsAssociatedWithCommit') &&
  text.includes("core.setOutput('numbers', JSON.stringify(numbers))"));
// 触发收敛（🤝 上游实质变化才重评，人类确认）：issue_comment 事件里 review 内联评论的
//   created/edited 也被 GitHub 投递为 issue_comment（实测运行证实：kilo 内联 edited 触发全量
//   重评）。顶层摘要评论无 pull_request_url 字段、内联评论有——job-gate 据此排除内联事件，
//   杜绝「内联编辑也全量跑 resolve-pr+sync-labels」的过程浪费。
check('bot-labeler-job-gate-excludes-inline-comment-events',
  /github\.event\.comment\.pull_request_url == null/.test(wfText) &&
  (wfText.match(/github\.event\.comment\.pull_request_url == null/g) || []).length >= 2);
check('bot-labeler-pr-concurrency',
  wfText.includes('needs: resolve-pr') &&
  wfText.includes('group: bot-sync-${{ matrix.pr_number }}') &&
  wfText.includes("needs.resolve-pr.outputs.numbers != '[]'") &&
  wfText.includes('matrix:') && wfText.includes('pr_number: ${{ fromJSON(needs.resolve-pr.outputs.numbers'));
// queue: max 必须落在 sync-labels concurrency 内，group 之后、cancel-in-progress: false 之前。
check('bot-labeler-queue-max-pending',
  /group: bot-sync-\$\{\{ matrix\.pr_number \}\}\s*\n\s*queue:\s*max\s*\n\s*cancel-in-progress:\s*false/.test(wfText));
check('bot-labeler-head-recheck-before-label-writes',
  (text.match(/assertCurrentHead/g) || []).length >= 3 &&
  text.includes('latestPr.head.sha !== eventHeadSha'));
// 清理写操作前的 head 复核（闭合清理期 TOCTOU 窗口）：复核调用必须出现在
// removeLabel 循环之前，而非仅存在于 addLabels 之前。
const cleanupSectionIdx = text.indexOf('// 5. 应用标签与旧标清洗');
const cleanupLoopIdx = text.indexOf('for (const l of allManagedLabels)', cleanupSectionIdx);
const cleanupRemoveIdx = text.indexOf('github.rest.issues.removeLabel', cleanupLoopIdx);
const preCleanupRecheck = cleanupSectionIdx !== -1 && cleanupLoopIdx !== -1 &&
  text.slice(cleanupSectionIdx, cleanupLoopIdx).includes('await assertCurrentHead()');
check('bot-labeler-head-recheck-before-cleanup',
  cleanupRemoveIdx !== -1 && preCleanupRecheck);
// 正向标签（ai-reviewed/risk）语义改为「全部必需 bot 通过」：正向门以 requiredKeys 为准，
// 可选 bot 缺席不再阻塞（计划决策 1）。
check('bot-labeler-all-bots-rated-gate',
  text.includes('const ratingByBot') &&
  text.includes("requiredKeys.length > 0 && requiredKeys.every(key => ratingByBot[key] !== null)") &&
  text.includes('if (hasParseableRating)') === false &&
  text.includes('if (allBotsRated)'));
check('bot-labeler-incomplete-rating-needs-work',
  text.includes('partialRating || hasCheckFailure') &&
  text.includes("toAdd.add('review:needs-work')"));
// 完整评级分支状态表达式不得残留恒假的 !allBotsRated 子条件。
check('bot-labeler-status-verdict-no-dead-allbotsrated',
  text.includes('const targetStatusLabel = (hasCheckFailure || hasLatestChangesRequested || finalScore >= 3)'));

// --- 每次托管标签删除前必须复核 head，且复核必须落在"删除条件"与
// --- "removeLabel 调用"之间（守的是真实写操作，不是文件中某处存在调用）。
// --- 期望值由契约推导：guard 索引须严格大于条件索引且严格小于删除调用索引。
// --- 防假绿硬闸：任一锚 indexOf 返回 -1（符号漂移）一律判红，绝不允许「-1 < 条件 < -1」式
// --- 的索引比较在错提取文本上静默通过（符号迁进 .mjs 后源文本即此函数输入，drift 必咬红）。
function guardBeforeDelete(conditionIdx, deleteIdx, guardIdx) {
  if (conditionIdx < 0 || deleteIdx < 0 || guardIdx < 0) return false;
  return conditionIdx >= 0 && deleteIdx >= 0 && guardIdx > conditionIdx && guardIdx < deleteIdx;
}

// --- 旧标清洗循环（5. 应用标签与旧标清洗 → for (const l of allManagedLabels)）
const cleanupLoopStart = text.indexOf('for (const l of allManagedLabels)', cleanupSectionIdx);
const cleanupCondition = text.indexOf('if (!toAdd.has(l) && existing.has(l))', cleanupLoopStart);
const cleanupDeleteIdx = text.indexOf('github.rest.issues.removeLabel', cleanupCondition);
const cleanupGuardIdx = text.indexOf('await assertCurrentHead()', cleanupCondition);
check('bot-labeler-cleanup-loop-per-delete-head-recheck',
  cleanupLoopStart >= 0 && guardBeforeDelete(cleanupCondition, cleanupDeleteIdx, cleanupGuardIdx));

// --- 同家族：barrier 清理循环（检查未就绪路径）同样逐个删除托管标签，
// --- 删除条件 if (existing.has(l)) 与 removeLabel 之间也必须有 head 复核。
const barrierStartIdx = text.indexOf('if (!allReady)');
const barrierLoopStart = text.indexOf('for (const l of Object.keys(SYSTEM_LABELS))', barrierStartIdx);
const barrierCondition = text.indexOf('if (existing.has(l))', barrierLoopStart);
const barrierDeleteIdx = text.indexOf('github.rest.issues.removeLabel', barrierCondition);
const barrierGuardIdx = text.indexOf('await assertCurrentHead()', barrierCondition);
check('bot-labeler-barrier-loop-per-delete-head-recheck',
  barrierLoopStart >= 0 && guardBeforeDelete(barrierCondition, barrierDeleteIdx, barrierGuardIdx));

// --- TDZ 不变量：assertCurrentHead 是 const 箭头函数（不提升），其定义必须
// --- 早于第一个调用点；barrier 循环在脚本前段执行，定义后移即 ReferenceError。
const assertDefIdx = text.indexOf('const assertCurrentHead');
const assertFirstCallIdx = text.indexOf('await assertCurrentHead()');
check('bot-labeler-assert-current-head-defined-before-use',
  assertDefIdx >= 0 && assertFirstCallIdx >= 0 && assertDefIdx < assertFirstCallIdx);

// --- Fixture fidelity: extract the real regex literals from the workflow text and
// --- assert their behavior, so a regression in the production anchor is caught.
// 4.5 载体分解析重构后，三个 bare 正则内联在 kiloScoreOf 函数体内（不再有独立 const）——
//   从 kiloScoreOf 体按出现顺序抓取（critical→warning→suggestion 各恰一处正则字面），
//   保真语义不变（行锚定 + 解析行为）。
function extractKiloBareRegexes() {
  const fnStart = text.indexOf('const kiloScoreOf = (text) =>');
  const fnEnd = text.indexOf('let kiloScore = null', fnStart);
  if (fnStart === -1 || fnEnd === -1) return null;
  const body = text.slice(fnStart, fnEnd);
  const regexes = [...body.matchAll(/\/((?:\^\|\\n\)|\(\?:\^\|\\n\))[^/]+)\/([a-z]+)/g)].map(m => new RegExp(m[1], m[2]));
  return regexes;
}
const kiloBareRegexes = extractKiloBareRegexes();
const prodBareCritical = kiloBareRegexes && kiloBareRegexes[0];
const prodBareWarning = kiloBareRegexes && kiloBareRegexes[1];
const prodBareSuggestion = kiloBareRegexes && kiloBareRegexes[2];
check('workflow-bare-critical-regex-extractable', prodBareCritical instanceof RegExp);
check('workflow-bare-warning-regex-extractable', prodBareWarning instanceof RegExp);
check('workflow-bare-suggestion-regex-extractable', prodBareSuggestion instanceof RegExp);

// --- Line-anchor invariant: every bare-severity regex must be line-anchored.
check('workflow-bare-critical-regex-line-anchored', prodBareCritical && /\(\?:\^\|\\n\)/.test(prodBareCritical.source));
check('workflow-bare-warning-regex-line-anchored', prodBareWarning && /\(\?:\^\|\\n\)/.test(prodBareWarning.source));
check('workflow-bare-suggestion-regex-line-anchored', prodBareSuggestion && /\(\?:\^\|\\n\)/.test(prodBareSuggestion.source));

// --- Behavior cases run against the production-extracted regexes (not a copy).
check('workflow-bare-critical-parses', prodBareCritical.test('**CRITICAL:**\nIssue'));
check('workflow-bare-blocker-parses', prodBareCritical.test('- **BLOCKER:**\nIssue'));
check('workflow-bare-warning-parses', prodBareWarning.test('**WARNING:**\nIssue'));
check('workflow-bare-suggestion-parses', prodBareSuggestion.test('**SUGGESTION:**\nNice work'));
check('workflow-ordinary-warning-text-does-not-parse', !prodBareWarning.test('The WARNING is only mentioned in prose.'));
check('workflow-ordinary-suggestion-text-does-not-parse', !prodBareSuggestion.test('A SUGGESTION is noted inline.'));

// ================================================================
// T1 — review-based barrier 契约断言（完成判据从 check run
// 存在性切换为官方 bot 在 currentHeadSha 上的 authenticated review 存在性）。
// 这些断言在业务改动前必须红灯（four-dimension 真红：断言与比对失败）。
// ================================================================

// --- 触发域：pull_request_review submitted/dismissed 必须显式声明（R1＋评审撤销触发重算）---
check('workflow-declares-pull-request-review-submitted-trigger',
  /pull_request_review:\s*\n\s*types:\s*\[submitted, dismissed\]/.test(wfText));
// --- A04：auto-fill 完成唤醒——commit status 写入无 Actions 触发器类型，workflow_run
//     （仅 Auto Fill 工作流、types:[completed]）是消费端获知"生产端已完成"的唯一可信唤醒面。---
check('workflow-declares-workflow-run-completed-trigger',
  /workflow_run:\s*\n\s*workflows:\s*\['Auto Fill PR Title and Body'\]\s*\n\s*types:\s*\[completed\]/.test(wfText));
check('workflow-sync-labels-if-admits-workflow-run-event',
  /github\.event_name == 'workflow_run'\)/.test(wfText));
check('workflow-resolve-pr-derives-head-from-workflow-run',
  /const lookupHeadSha = context\.payload\.check_run\?\.head_sha \|\| context\.payload\.workflow_run\?\.head_sha;/.test(text) &&
  /commit_sha: lookupHeadSha/.test(text));
check('workflow-run-event-head-sha-fallback',
  /: context\.payload\.workflow_run\?\.head_sha \|\| checkRun\?\.head_sha;/.test(text));
// --- A05：fork 评审活性限制为声明性设计（单写者），恢复路径必须明文（任一后续可信事件即重评刷新）。---
check('workflow-declares-fork-liveness-recovery',
  /declared liveness gap/.test(wfText) && /Recovery paths/.test(wfText) && /pull_request_target:synchronize/.test(wfText));

// --- 触发域：sync-labels.if 必须放行 review 事件---
// 断言：if 表达式块内含 pull_request_review 事件名放行；精确锚定 job if 表达式片段，
// 避免仅匹配到别处的 event_name 字符串。
check('workflow-sync-labels-if-admits-review-event',
  /if:\s*>\s*\n\s*needs\.resolve-pr\.outputs\.numbers != '' && needs\.resolve-pr\.outputs\.numbers != '\[\]' &&\s*\n\s*\(github\.event_name == 'pull_request_target' \|\|\s*\n\s*github\.event_name == 'pull_request_review' \|\|/.test(wfText));

// --- step-0 head 解析：review 事件须从 payload.pull_request.head.sha 取 head（R3）---
check('workflow-step0-resolves-review-head',
  /context\.eventName === 'pull_request_target' \|\|\s*\n\s*context\.eventName === 'pull_request_review'\)\s*\n\s*\? context\.payload\.pull_request\?\.head\?\.sha/.test(text));

// --- 栅栏：存在按 currentHeadSha 过滤并排除 DISMISSED 的 head 评审集合（R4）---
// 注意：listReviews 分页调用跨多行，用 dotall 旗标让 `.` 跨行匹配。
check('workflow-barrier-collects-head-reviews',
  /const headReviews = [\s\S]*?\.filter\(r => r\.commit_id === currentHeadSha && r\.state !== 'DISMISSED'\)/.test(text));

// --- F-3r：listReviews 同参分页调用在脚本内必须恰出现 1 次（去重配额）---
// 基线形态（修复前）=2 次（栅栏处 + 评分处），此锚先红后绿。
check('workflow-listreviews-paginate-called-exactly-once',
  (text.match(/github\.rest\.pulls\.listReviews/g) || []).length === 1);

// --- 栅栏：完成判据基于官方 bot 在当前 head 的 authenticated review（任意非 DISMISSED state，含 COMMENTED）
//     或完成 check run（app.id 防伪）之一；评论顶层无 commit_id 不能满足完成。---
check('workflow-barrier-requires-bindable-head-carrier',
  /const hasHeadReview = headReviews\.some\([\s\S]{0,180}?\(def\.logins \|\| \[\]\)\.includes\(r\.user\.login\)/.test(text) &&
  /hasHeadReview \|\| hasCompletedRun/.test(text) &&
  /const hasCompletedRun = boundRuns\.some\(r => r\.status === 'completed'\)/.test(text) &&
  /r\.commit_id === currentHeadSha && r\.state !== 'DISMISSED'/.test(text) &&
  !/\['APPROVED',\s*'CHANGES_REQUESTED'\]\.includes\(r\.state\)/.test(text));
check('workflow-no-bindable-carrier-diagnostic',
  /No bindable carrier this round for:/.test(text));

// --- pull_request_review 事件 actor 类型门（新形态）——review.user.type 非 Bot 即跳过 ---

// --- 评分：review 正文采集与栅栏同源排除 DISMISSED，已撤销评审不得灌入评分管道 ---
check('workflow-scoring-bodies-exclude-dismissed',
  /for \(const rev of reviews\.filter\(r => r\.commit_id === currentHeadSha && r\.state !== 'DISMISSED'\)\)/.test(text));

// --- 栅栏：此前实现的死等不再残留——等待日志不得再以 "check run has not appeared" 兜底 ---
// 断言：文本中不得再出现旧 "check run has not appeared yet" 死等措辞（已被 review 判据取代）。
check('workflow-barrier-no-stale-checkrun-wait',
  // 结构式（非散文缺失式）：BARRIER 未完成分支不得出现旧「check run has not appeared yet」死等措辞，
  //   且 barrier 判据必须包含 head-review 存在性（hasHeadReview）与终态 state 词（APPROVED/
  //   CHANGES_REQUESTED）——死等已被 review 终态门取代。
  !text.includes('check run has not appeared yet') &&
  /hasHeadReview\s*=\s*headReviews\.some\(/.test(text) &&
  text.includes('APPROVED') && text.includes('CHANGES_REQUESTED'));

// --- 身份闸 fail-closed：app.id 缺失必须排除（R5，不得退回 slug-only）---
// 断言：check-run 身份闸使用 "typeof r.app?.id !== 'number'" 的 fail-closed 形态，
// 而非旧的 "typeof r.app?.id === 'number' && r.app.id !== def.appId" 退回形态。
check('workflow-checkrun-identity-fail-closed',
  // 既有迁移改写：app.id 闸多行化（if (…) { console.log(…); return false; }），以 dotall 锚整块；
  //   反向夹具 workflow-no-stale-appid-slug-fallback 仍锁旧单行退回形态不得复活，二者不冲突。
  /if \(typeof r\.app\?\.id !== 'number' \|\| r\.app\.id !== def\.appId\) \{[\s\S]{0,400}?return false;/.test(text));
// 反向锚：旧的退回形态必须已从文件中消失。
check('workflow-no-stale-appid-slug-fallback',
  !text.includes("if (typeof r.app?.id === 'number' && r.app.id !== def.appId) return false;"));

// --- CI 引擎解耦：抛弃 actions/github-script，两 job 改 run: node 调本地脚本；run 行零插值；
// --- checkout 钉默认分支（禁 base_ref/head_ref，供应链 RCE 防护）。
//   原 workflow-github-script-node24-sha（锁 actions/github-script@ed597411… pin）按"抛弃 github-script"
//   改判为以下三条结构锚；v7 反向锚并入「不再出现任何 github-script」总闸。
//
// T06：结构化步骤收集——job/steps/run 两级小型状态机（仅服务本断言族，不引 YAML 依赖）：
//   job id＝2 空格缩进键、steps 项＝6 空格 `- `、run＝8 空格（内联/块标量 | > 收集后续更深缩进行、
//   短式 `- run:` 同权）。返回 [{job, stepIndex, runText}]——「漏一个 job/一个步骤」与
//   「run 文本归属错 job」成为可直接判别的断言，不再依赖全文计数。
function runStepsByJob(yml) {
  const lines = String(yml).split(/\r?\n/);
  const out = [];
  let inJobs = false, job = null, jobIndent = null, stepIndex = -1, inRun = false, runIndent = 0, buf = [];
  const flush = () => { if (buf.length) { out.push({ job, stepIndex, runText: buf.join('\n') }); buf = []; } inRun = false; };
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) { inJobs = true; continue; }
    if (!inJobs) continue;
    if (/^\S/.test(line.trim()) && !/^\s/.test(line)) { flush(); inJobs = false; job = null; continue; }
    if (inRun) {
      const indent = line.length - line.trimStart().length;
      if (line.trim() && indent > runIndent) { buf.push(line.trimStart()); continue; }
      flush();
    }
    const jm = /^(\s*)([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (jm && (jobIndent === null || jm[1].length === jobIndent)) {
      if (jobIndent === null) jobIndent = jm[1].length;
      if (jm[1].length === jobIndent) { job = jm[2]; stepIndex = -1; continue; }
    }
    // 短式列表项先行计步；`- run:` 短式在本分支内就地处理（独立 rm 分支会被本分支的
    // continue 吞成死代码——合成夹具 `- run: node c.mjs` 将漏计）。块形 `run:` 走 8 空格分支。
    if (/^ {6}- /.test(line)) {
      stepIndex += 1;
      const shortRun = /^ {6}- run:(.*)$/.exec(line);
      if (shortRun) {
        const inline = shortRun[1].replace(/^[ \t]+/, '');
        if (!inline) { inRun = true; runIndent = 8; continue; }
        if (!/^[|>]/.test(inline)) { if (job !== null && stepIndex >= 0) out.push({ job, stepIndex, runText: inline }); continue; }
        inRun = true; runIndent = 8; continue;
      }
      continue;
    }
    const rm = /^ {8}run:(.*)$/.exec(line);
    if (rm && job !== null && stepIndex >= 0) {
      const inline = rm[1].replace(/^[ \t]+/, '');
      if (!inline) { inRun = true; runIndent = 8; continue; }
      if (!/^[|>]/.test(inline)) { out.push({ job, stepIndex, runText: inline }); continue; }
      inRun = true; runIndent = 8; continue;
    }
  }
  flush();
  return out;
}
// run: 块解析器：提取每个 step 的 run 命令文本（兼容内联单行与块标量 | / >），统计其中 ${{ }} 出现次数。
function runBlockInterpolations(yml) {
  const lines = yml.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    // '- run:' 短式（列表项形）与 'run:' 块形同权计数——零插值闸对列表形不得失明。
    const m = /^(\s*)(?:- )?run:(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const inline = m[2].replace(/^[ \t]+/, '');
    let block;
    if (inline && !/^[|>]/.test(inline)) {
      block = inline;
    } else {
      const parts = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === '') { parts.push(l); continue; }
        if (l.match(/^[ \t]*/)[0].length <= indent) break;
        parts.push(l);
      }
      block = parts.join('\n');
    }
    count += (block.match(/\$\{\{/g) || []).length;
  }
  return count;
}

// '- run:' 短式步骤的内插必须计数（零插值闸对列表形不得失明）：含 ${{ }} 的短式形计 1，
// 无内插短式形计 0。
check('workflow-run-interpolations-list-form-counted',
  runBlockInterpolations('jobs:\n  j:\n    steps:\n      - run: echo ${{ github.sha }}\n') === 1 &&
  runBlockInterpolations('jobs:\n  j:\n    steps:\n      - run: echo plain\n') === 0);

check('workflow-abandons-github-script',
  !/uses:\s*actions\/github-script/.test(wfText) &&
  !/^\s*script:\s*\|/.test(wfText) &&
  (wfText.match(/run:\s*node \.github\/scripts\/bot-review-labeler\.mjs/g) || []).length === 2,
  'githubScriptUses=' + (wfText.match(/uses:\s*actions\/github-script/g) || []).length +
    ' nodeRuns=' + (wfText.match(/run:\s*node \.github\/scripts\/bot-review-labeler\.mjs/g) || []).length);
// 反向锚：github-script 的 setOutput 注入面不得残留在 YAML（已迁至 .mjs，由 CLI 写 $GITHUB_OUTPUT）。
check('workflow-no-github-script-setoutput-in-yaml',
  !wfText.includes('core.setOutput') && !wfText.includes('actions/github-script@v7'));
// 反注入闸：所有 run 行零 ${{ }} 内联插值（事件/凭证只经 env 传参）。
check('workflow-run-lines-zero-interpolation',
  runBlockInterpolations(wfText) === 0,
  'interpInRunLines=' + runBlockInterpolations(wfText));
// T06：真实 yml 的 job 归属判别——resolve-pr 与 sync-labels 各恰 1 处 `bot-review-labeler.mjs`
//   运行步（一为 resolve-pr 子命令、一为主跑），归属错 job 或漏 job 即红。
check('workflow-run-steps-by-job-attribution', (() => {
  try {
    const steps = runStepsByJob(wfText);
    const rp = steps.filter((s) => s.job === 'resolve-pr' && s.runText.includes('bot-review-labeler.mjs resolve-pr')).length;
    const sl = steps.filter((s) => s.job === 'sync-labels' && s.runText.includes('bot-review-labeler.mjs') && !s.runText.includes('resolve-pr')).length;
    return rp === 1 && sl === 1 && steps.length === 2;
  } catch { return false; }
})());
// T06：合成 YAML 夹具——两 job、块标量/内联/短式三形态、含 ${{ }} 插值行：计数与归属全判别。
check('workflow-run-steps-synthetic-fixture', (() => {
  try {
    const synth = ['jobs:', '  job-a:', '    steps:', '      - name: s1', '        run: node a.mjs',
      '      - name: s2', '        run: |', '          node b.mjs', '      - run: node c.mjs',
      '  job-b:', '    steps:', '      - name: s3', '        run: echo ${{ github.event.number }}'].join('\n');
    const steps = runStepsByJob(synth);
    return steps.length === 4 &&
      steps[0].job === 'job-a' && steps[0].runText.includes('a.mjs') &&
      steps[1].job === 'job-a' && steps[1].runText.includes('b.mjs') &&
      steps[2].job === 'job-a' && steps[2].runText.includes('c.mjs') &&
      steps[3].job === 'job-b' && steps[3].runText.includes('github.event.number');
  } catch { return false; }
})());
// T06：诱饵夹具——jobs 区外文本、注释行、name 字段携带同串者均不得计入 run 步骤；
//   漏一个真实步骤/多计一条诱饵在此双向暴露（逐行全文匹配型退化必红）。
check('workflow-run-steps-decoy-ignored', (() => {
  try {
    const decoy = [
      '# run: node ghost.mjs  (commented)',
      'jobs:',
      '  job-a:',
      '    # run: node ghost2.mjs',
      '    steps:',
      '      - name: run: node ghost3.mjs',
      '        run: node real.mjs',
      '  outputs:',
      '    note: "run: node ghost4.mjs"',
      'top-level: run: node ghost5.mjs',
    ].join('\n');
    const steps = runStepsByJob(decoy);
    return steps.length === 1 && steps[0].job === 'job-a' && steps[0].runText === 'node real.mjs';
  } catch { return false; }
})());
// 迁移后的脚本本体必须彻底脱离引擎插值（.mjs 内零 ${{ }}）。
check('workflow-mjs-source-has-no-interpolation',
  !text.includes('${{'),
  'interpInMjs=' + (text.match(/\$\{\{/g) || []).length);
// checkout 配置面：钉默认分支（非 base_ref/head_ref），不持久化凭证；绝不传 event.repository 派生 repository
//   （fork 可控脚本供应链 RCE）；resolve-pr 步保留 `id: resolve`（job.outputs 读取面）。
// L3 结构感知：checkout 是 JS action 无 run——`id: resolve`/`run:` 必须落在**独立 step** 上，
//   不得与 checkout 步融合（融合＝脚本永不执行 + outputs.number 恒空 + sync-labels 门恒假＝主链路静默全停）。
//   判据：checkout uses 行与其后的首个 run: node 行之间必须隔着新的 `- name:` step 键（6 空格缩进）；
//   `id: resolve` 必须以 8 空格 step 键缩进（`^        id: resolve$`）出现在 `- name: Resolve PR number` 步内。
check('workflow-checkout-pins-default-branch-not-base-head',
  (wfText.match(/ref: \$\{\{ github\.event\.repository\.default_branch \}\}/g) || []).length === 2 &&
  !/^\s*ref:\s*\$\{\{[^}]*(?:base_ref|head_ref)/m.test(wfText) &&
  !/^\s+repository:\s*\$\{\{/m.test(wfText) &&
  (wfText.match(/persist-credentials: false/g) || []).length === 2 &&
  /^ {8}id: resolve$/m.test(wfText) &&
  /^ {6}- name: Resolve PR number$/m.test(wfText),
  'defaultBranchRefs=' + (wfText.match(/ref: \$\{\{ github\.event\.repository\.default_branch \}\}/g) || []).length +
    ' repositoryInputs=' + (wfText.match(/^\s+repository:\s*\$\{\{/gm) || []).length +
    ' resolveStepKey=' + /^ {8}id: resolve$/m.test(wfText));
// L3 step 边界闸（按 job 解析）：每个含 run: node 的 job 内，其 checkout 步必须在该 run 步
//   之前且其间存在 step 键——全文首现判定依赖 job 排布，跨 job 交错可致假绿。
check('workflow-run-node-in-independent-step-after-checkout',
  (() => {
    const jobStarts = [...wfText.matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9_-]*):\s*$/gm)].map((m) => m.index);
    const jobEnds = [...jobStarts.slice(1).map((i) => i), wfText.length];
    let nodeJobs = 0;
    for (let k = 0; k < jobStarts.length; k += 1) {
      const slice = wfText.slice(jobStarts[k], jobEnds[k]);
      if (!slice.includes('run: node .github/scripts/bot-review-labeler.mjs')) continue;
      nodeJobs += 1;
      const co = slice.indexOf('uses: actions/checkout@');
      const rn = slice.indexOf('run: node .github/scripts/bot-review-labeler.mjs');
      if (co === -1 || rn === -1 || rn < co) return false;
      if (!/(^|\n) {6}- name: /.test(slice.slice(co, rn))) return false;
    }
    return nodeJobs === 2;
  })(),
  'perJob=' + [...wfText.matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9_-]*):\s*$/gm)].filter((m) => wfText.slice(m.index, wfText.length).includes('run: node .github/scripts/bot-review-labeler.mjs')).length);

// --- T2 — fork PR review 受信写面契约：fork PR 的 pull_request_review 触发器运行在
// ---   非受信 merge commit、GITHUB_TOKEN 被 clamp 为只读，无法完成标签写入。受信写面
// ---   必须由基仓库上下文的事件承担：本工作流声明 issue_comment（投递到基仓库、以基
// ---   仓库 token 执行默认分支工作流），仅作评论唤醒（Bot 作者闸 + 无 head 绑定 currentHead），
// ---   评审证据仍由栅栏的 head-matching authenticated review 提供。

// --- 受信写面：issue_comment 触发必须显式声明 created/edited（fork review 的受信唤醒路）---
check('workflow-declares-issue-comment-trusted-writer-trigger',
  /issue_comment:\s*\n\s*types:\s*\[created, edited\]/.test(wfText));

// 评审撤销必须触发重算：DISMISSED 评审被评级面排除，但无 dismissed 订阅时被撤销评审的
// 陈旧标签要等到下一事件才清理——订阅面必须含 dismissed。
check('workflow-review-trigger-subscribes-dismissed',
  /pull_request_review:\s*\n\s*types:\s*\[submitted, dismissed\]/.test(wfText));

// --- 唤醒闸：评论唤醒必须限官方 Bot 作者（type=Bot），人类评论不得触发写标签求值 ---
check('workflow-comment-wake-gates-bot-author',
  /context\.payload\.comment\?\.user\?\.type !== 'Bot'/.test(text) &&
  /isCommentWake = context\.eventName === 'issue_comment'/.test(text));

// --- step-0：评论唤醒在无 head sha 时放行（不提前 return），head 绑定延后到轮次校验 ---
check('workflow-comment-wake-defers-head-binding',
  /\(!isCommentWake && !eventHeadSha\)/.test(text) &&
  /isCommentWake && !eventHeadSha\)\s*\{\s*\n\s*eventHeadSha = currentHeadSha;/.test(text));

// --- sync-labels.if 必须放行 issue_comment（受信唤醒进入 job 求值）---
check('workflow-sync-labels-if-admits-issue-comment',
  /github\.event_name == 'issue_comment'/.test(wfText));

// --- resolve-pr：issue 顶层评论事件必须可归因 PR 编号（issue.pull_request 存在性闸）---
check('workflow-resolve-pr-admits-issue-comment-number',
  /context\.payload\.issue\?\.pull_request \? context\.payload\.issue\.number/.test(text));

// --- 4.3 轮次下界（fail-closed）：不得以 head commit 的 committer/author date 充当轮次下界
// ---   （该日期是 PR 作者可控伪造的元数据）；且无可信 per-head 下界时不得消费未绑定 head 的
// ---   顶层 issue 评论。评级只采信 head 绑定且身份鉴权的 review 正文（4.2）与 check run output（4.1）。
check('workflow-no-untrusted-commit-date-boundary',
  !/github\.rest\.repos\.getCommit\(/.test(text) &&
  !/currentHeadCommit\.commit\?\.committer\?\.date/.test(text) &&
  !/currentHeadStartedAt/.test(text));
check('workflow-no-unbound-top-level-comment-consumption',
  text.includes('github.rest.issues.listComments') &&
  text.includes('comment.body?.includes(STATUS_COMMENT_MARKER)') &&
  (() => {
    // 可执行化重锚（旧版负夹具正则与 yml 实消费形永不匹配——paginate 传参形 `listComments, {`、
    //   注入行 `codeRabbitText += text` 均逃逸，锚空心恒绿）：评分切片内顶层评论消费按「闸先行」判定——
    //   marker 闸声明（TOP_LEVEL_MARKERS）偏移必须先于任何顶层注入点；身份+login+marker 三谓词文本在场；
    //   无注入点且无 marker 闸的 fail-closed 原形态同样合法。
    //   注入谓词只认顶层消费注入形（`codeRabbitText += text` 裸变量、`kiloCarrierTexts.push`），
    //   不认 4.1/4.2 的合法注入（`codeRabbitText += \`…\`` 模板字面量，源自 head 绑定的 check output /
    //   review 正文，非顶层评论面，且本就先于 marker 闸声明，若纳入必误判直消费回潮）。
    const start = text.indexOf('4.1 提取 Checks API');
    const end = text.indexOf('4.4 CodeRabbit');
    if (start === -1 || end === -1 || end <= start) return false;
    const scoring = text.slice(start, end);
    const markerGate = scoring.indexOf('TOP_LEVEL_MARKERS');
    const injectRe = /codeRabbitText\s*\+=\s*text\b|kiloCarrierTexts\.push/g;
    if (markerGate === -1) return !injectRe.test(scoring); // 零顶层消费原形态：不得有注入
    injectRe.lastIndex = 0;
    let m;
    while ((m = injectRe.exec(scoring)) !== null) {
      if (m.index < markerGate) return false; // 注入必须先于闸＝直消费回潮，咬红
    }
    return /c\.user\?\.type === 'Bot'/.test(scoring) &&
      /BOT_DEFINITIONS\[key\]\?\.logins/.test(scoring) &&
      /c\.body\.includes\(marker\)/.test(scoring);
  })() &&
  !/botRoundBoundaries/.test(text) &&
  !/latestBotComment/.test(text));
// 反向锚：此前实现（按 bot 最新 head review submitted_at 推边界 / run started_at 兜底）必须消失。
check('workflow-round-boundary-no-review-submitted-at-inference',
  !text.includes('latestHeadReview') && !text.includes('headReviewForBot') &&
  !/matchingRun && matchingRun\.started_at/.test(text));

// ================================================================
// 护栏回归夹具组（结构式双锚：新形态在场 + 旧形态零残留）
// 登录白名单、review actor 门、barrier 裁决组跳过、
//   无评级 needs-work 保留四护栏此前无任何专属断言；旧断言用宽松子串匹配，
//   对新旧实现同绿（如 login 白名单判定里的 type!=='Bot' 子串在旧形态同样存在）。
// 现各补一条结构式断言（锚新形态关键表达式）与一条反向锚（锁旧形态不得复活）。
// ================================================================

// --- 评论唤醒登录名白名单（新形态）——受信登录名从 BOT_DEFINITIONS 派生 + 多条件 AND 取反门；
//     触发收敛第三条件＝内联评论事件排除（payload.pull_request_url 在场即退出）。
check('workflow-comment-wake-trusted-login-whitelist',
  /const trustedCommentLogins = new Set\(Object\.values\(BOT_DEFINITIONS\)\.flatMap\(d => d\.logins \|\| \[\]\)\)/.test(text) &&
  /if \(isCommentWake &&\s*\n\s*\(context\.payload\.comment\?\.user\?\.type !== 'Bot' \|\|\s*\n\s*!trustedCommentLogins\.has\(context\.payload\.comment\?\.user\?\.login\) \|\|\s*\n\s*context\.payload\.comment\?\.pull_request_url != null\)\)/.test(text));
// 反向锚：硬编码登录名集合不得复活（单一事实源 = BOT_DEFINITIONS 派生）。
check('workflow-no-stale-hardcoded-trusted-login-set',
  !/const trustedCommentLogins = new Set\(\[/.test(text));
// 反向锚：仅 type!=='Bot' 无登录名白名单的旧形态不得复活（任意 Bot 登录名即可唤醒）。
check('workflow-no-stale-comment-wake-type-only-gate',
  !/if \(isCommentWake && context\.payload\.comment\?\.user\?\.type !== 'Bot'\)/.test(text));

// --- 附加（bot login 单一事实源）：BOT_DEFINITIONS 唯一定义且早于唤醒门消费（const 不提升/TDZ 约束）---
check('workflow-bot-definitions-single-source-before-use',
  (() => {
    const defs = text.match(/const BOT_DEFINITIONS = \{/g) || [];
    const defIdx = text.indexOf('const BOT_DEFINITIONS');
    const useIdx = text.indexOf('trustedCommentLogins = new Set(Object.values(BOT_DEFINITIONS)');
    return defs.length === 1 && defIdx >= 0 && useIdx >= 0 && defIdx < useIdx;
  })());

// --- pull_request_review 事件 actor 类型门（新形态）——review.user.type 非 Bot 即跳过 ---
check('workflow-pull-request-review-actor-type-gate',
  /if \(context\.eventName === 'pull_request_review' && context\.payload\.review\?\.user\?\.type !== 'Bot'/.test(text) &&
  /REVIEW_ADJUDICATION_ACTIONS\.has\(context\.payload\.action\)/.test(text) &&
  text.includes('[PR Check] Non-adjudicative human review event; skipping label sync.'));
// 反向锚：无 actor 门的旧形态（review 事件直接进入标签同步，step-0 无 review user 判定）不得复活。
//   新形态在 eventHeadSha 解析与 prNumber 校验之间插入 pull_request_review actor 门；旧形态无该门，
//   故断言「review actor 门文本在场」即等价锁定旧形态缺席（与正向断言 workflow-pull-request-review-actor-type-gate 互补）。
check('workflow-no-stale-review-event-without-actor-gate',
  text.includes("context.eventName === 'pull_request_review' && context.payload.review?.user?.type !== 'Bot'"));

// --- barrier 未完成清理循环只保留本次运行状态标签（pending 或 unavailable），删除陈旧 approved/risk。
//     注：hasLatestChangesRequested 分支（B2/B7）在其之前也有一个 SYSTEM_LABELS 同步清理循环，
//     故以 waitingStatusLabel 声明为锚定位等待分支清理循环本身（避免误取前一分支的循环）。
check('workflow-barrier-cleanup-retains-waiting-status-label',
  (() => {
    const barrierIdx = text.indexOf('if (!allReady)');
    if (barrierIdx === -1) return false;
    const waitingDeclIdx = text.indexOf('const waitingStatusLabel', barrierIdx);
    if (waitingDeclIdx === -1) return false;
    const loopStart = text.indexOf('for (const l of Object.keys(SYSTEM_LABELS))', waitingDeclIdx);
    if (loopStart === -1) return false;
    const skipIdx = text.indexOf("if (l === waitingStatusLabel) continue;", loopStart);
    const existingIdx = text.indexOf('if (existing.has(l))', loopStart);
    return skipIdx !== -1 && existingIdx !== -1 && skipIdx < existingIdx;
  })());
// 反向锚：旧的「跳过整个 review:/risk: 裁决组」通用前缀 skip 不得复活（它与 barrier 清理的白名单保留语义相反）。
check('workflow-no-stale-barrier-cleanup-skips-all-verdict',
  !/if \(\(l\.startsWith\('review:'\) \|\| l\.startsWith\('risk:'\)\)\) continue;/.test(text));
// --- 等待分支循环后必须按 waitingStatusLabel 添加 pending/unavailable，且为 ensure-before-add ---
check('workflow-barrier-waiting-ensures-waiting-status-label',
  (() => {
    const barrierIdx = text.indexOf('if (!allReady)');
    if (barrierIdx === -1) return false;
    const ensureIdx = text.indexOf('if (!existing.has(waitingStatusLabel))', barrierIdx);
    const addIdx = text.indexOf('labels: [waitingStatusLabel]', ensureIdx);
    if (ensureIdx === -1 || addIdx === -1) return false;
    const block = text.slice(ensureIdx, addIdx);
    const guardIdx = block.indexOf('await assertCurrentHead()');
    const provIdx = block.indexOf('ensureLabelsProvisioned()');
    return guardIdx !== -1 && provIdx !== -1 && guardIdx < provIdx &&
      text.includes("'review:pending'") && text.includes("'review:unavailable'");
  })());
// 反向锚：无裁决组跳过的旧循环（直接 `if (existing.has(l))` 起删）不得复活。
check('workflow-no-stale-barrier-cleanup-deletes-verdict',
  !/for \(const l of Object\.keys\(SYSTEM_LABELS\)\) \{\s*\n\s*if \(existing\.has\(l\)\) \{/.test(text));

// --- 无评级显式态（契约翻转）：纯无评级 → verdict=no-rating 显式态（旧「无条件 needs-work」移除）；
//     needs-work 仅由 check failure / CHANGES_REQUESTED 单独决定（新文案分支锚 + 排序锚保留）。
check('workflow-no-rating-preserves-needs-work-verdict',
  /No parseable rating with check failure \/ CHANGES_REQUESTED; marking review:needs-work\./.test(text) &&
  /No parseable rating; verdict falls back to no-rating \(N\/A\)\./.test(text) &&
  (() => {
    const elseIdx = text.lastIndexOf('Neither bot produced a parseable rating');
    if (elseIdx !== -1) return false; // 旧"清空裁决"文案零残留
    const partialIdx = text.indexOf('Partial ratings or failed check');
    const noRateIdx = text.indexOf('No parseable rating; verdict falls back');
    const noRateFailIdx = text.indexOf('No parseable rating with check failure');
    return partialIdx !== -1 && noRateIdx !== -1 && noRateFailIdx !== -1 &&
      noRateIdx > partialIdx && noRateFailIdx > partialIdx;
  })());
// 反向锚：旧"无评级即清空全部裁决"语义不得复活。
check('workflow-no-stale-no-rating-clears-verdict',
  !/Neither bot produced a parseable rating\. Clearing review labels\./.test(text));

// ================================================================
// 在途改动双锚（护栏组之外的两处执行前已存在的加固）
// 这两处不在本计划 Replacement 集内，故此前无断言保护——补入防止被无红灯回退。
// ================================================================

// 在途等待面：明确绑定其他 PR 的在途检查不参与本 PR 等待；关联缺失/不明仍保守等待。
// 结构锚只钉谓词语义（非空且无一命中当前 PR 才排除），与最小实现的局部变量名解耦。
check('workflow-active-runs-exclude-explicitly-foreign-pr',
  /r\.status !== 'completed'/.test(text) &&
  /Array\.isArray\(r\?\.pull_requests\)/.test(text) &&
  /r\.pull_requests\.length > 0/.test(text) &&
  /\.some\(pr => pr && pr\.number === prNumber\)/.test(text) &&
  /def\.required && activeRuns\.length > 0/.test(text) &&
  /def\.required && !\(state === 'completed' \|\| state === 'failed'\)/.test(text) &&
  text.includes("'review:pending'"));
// 反向锚：活跃 run 阻塞不受 required 门控的旧形态不得复活（可选 bot in_progress 误阻塞 barrier）。
check('workflow-no-stale-unconditional-active-run-block',
  !/if \(activeRuns\.length > 0 \|\| \(def\.required/.test(text));
// 结构断言：targetRuns 聚合必须以「最新已 completed attempt」为
//   源——barrier 为可选 bot 放行后，此门是 4.1 不误纳在途 run 的唯一保证，且重试窗口不得
//   丢弃旧失败证据；恒 push 与「latestRun 门控」旧形态均不得复活。
check('workflow-aggregation-gates-on-completed-run',
  /const latestCompletedRun = boundRuns\.filter\(r => r\.status === 'completed'\)\.sort\(/.test(text) &&
  /if \(latestCompletedRun\) targetRuns\.push\(latestCompletedRun\)/.test(text) &&
  !/if \(latestRun\) targetRuns\.push\(latestRun\)/.test(text) &&
  !/if \(latestRun && latestRun\.status === 'completed'\) targetRuns\.push\(latestRun\)/.test(text));
// 反向锚：旧形态把 required bot 的 failed 也当作非完成阻塞 barrier，导致必需 bot 永久 pending；
//   该表达式不得复活。
check('workflow-no-stale-block-on-failed-required-state',
  !/def\.required && state !== 'completed'/.test(text));
// 反向锚：不再保留 barrier 之后的旧静默状态门；活跃 run 必须在写 status label/comment 的 barrier 路径表达。
check('workflow-no-stale-barrier-passed-without-status-gate',
  !/if \(targetRuns\.some\(run => run\.status !== 'completed'\)\)/.test(text) &&
  /activeRuns\.length > 0/.test(text));

// --- 在途 2：`skipped` check run 结论不算失败检查（新形态）——
// 正向：conclusion 条件显式排除 `skipped`；`skipped` 是"未跑"而非"跑挂"。
check('workflow-skipped-conclusion-not-failure',
  /run\.conclusion !== 'success' && run\.conclusion !== 'neutral' && run\.conclusion !== 'skipped'/.test(text));
// 反向锚：把 `skipped` 当失败的旧形态（三条件无排除）不得复活。
check('workflow-no-stale-skipped-as-failure',
  !/run\.conclusion !== 'success' && run\.conclusion !== 'neutral'\s*\n\s*\{/
    .test(text.slice(text.indexOf('let hasCheckFailure'), text.indexOf('// 4.2 提取 Pull Request'))));

check('workflow-status-labels-declared',
  /'review:pending':\s*\{/.test(text) && /'review:unavailable':\s*\{/.test(text));
check('workflow-required-bot-field-and-thresholds',
  /'coderabbit': \{[^}]*required: false/.test(text) &&
  /'kilocode': \{[^}]*required: true/.test(text) &&
  /^ {6}CODERABBIT_MAX_FILES: '100'$/m.test(wfText) &&
  /^ {6}CODERABBIT_MIN_STARS: '10'$/m.test(wfText) &&
  /const CODERABBIT_MAX_FILES = Number\(process\.env\.CODERABBIT_MAX_FILES/.test(text) &&
  /const CODERABBIT_MIN_STARS = Number\(process\.env\.CODERABBIT_MIN_STARS/.test(text));
check('workflow-file-limit-and-manual-required-signals',
  /prData\.changed_files\s*>\s*CODERABBIT_MAX_FILES/.test(text) &&
  /repositoryData\.stargazers_count\s*<\s*CODERABBIT_MIN_STARS/.test(text));
check('workflow-status-comment-marker-and-bot-owner-lookup',
  text.includes("const STATUS_COMMENT_MARKER = '<!-- bot-review-labeler:status -->'") &&
  text.includes("comment.body?.includes(STATUS_COMMENT_MARKER)") &&
  text.includes("comment.user?.type === 'Bot'") &&
  text.includes("comment.user?.login === 'github-actions[bot]'") &&
  /github\.rest\.issues\.updateComment\(/.test(text) &&
  /github\.rest\.issues\.createComment\(/.test(text));

// --- 确定形态结构锚（表格 + 证据链接 + 进度表 + 统一 flat 两段式徽章 + emoji 零使用）。
//     期望值溯源：确定契约，非抄录当前实现。

// 表格确定形态：审查表表头/进度表表头/统一 flat 两段式徽章在场（plastic 形态已移除，负向锁死不回退）。
check('workflow-status-comment-finalized-table-form',
  text.includes('| 审查节点 | 执行结果 | 风险量化 | 附注 |') &&
  text.includes('| 组件 | 状态 | 附注 |') &&
  /BADGE\([^)]*'flat'/.test(text) &&
  !/BADGE\([^)]*'plastic'/.test(text));
// 徽章/图标本仓固化 + HEAD 徽章 shields 化：iconify 零出现；静态徽章经
//   BADGE_FILES 登记表走本仓 raw URL（缺映射即抛，防静默裂图；图标 raw URL 由 octicon 锚覆盖）；
//   HEAD 徽章走 shields 动态外链，writeStatusComment 内绝不出现仓库文件写入 API（getContent/
//   createOrUpdate）——负向锁死"去 contents:write 写库"这一收紧不被回退。
check('workflow-status-comment-badges-repo-localized',
  (() => {
    const fnStart = text.indexOf('async function writeStatusComment');
    if (fnStart === -1) return false;
    const section41 = text.indexOf('4.1 提取 Checks API');
    const body = text.slice(fnStart, section41 > fnStart ? section41 : text.length);
    return body.includes('img.shields.io/badge/HEAD-') &&
      !body.includes('createOrUpdateFileContents') &&
      !body.includes('repos.getContent') &&
      !body.includes('api.iconify.design');
  })() &&
  /const BADGE_FILES = new Set\(\[/.test(text) &&
  /unknown badge asset/.test(text) &&
  !/^[ \t]*contents:[ \t]*write[ \t]*(#.*)?$/m.test(wfText) &&
  (text.match(/img\.shields\.io/g) || []).length === 1); // 仅 HEAD 徽章 shields 外链一处// S2 图标确定形态（本仓固化后修订）：octicon path 固化于 .github/assets/badges/（icon-*.svg 六枚，
//   生成器 checks/build-status-badges.mjs 着色 #57606a），工作流以 ICON(name,size) 引用本仓 raw URL；
//   emoji 零使用（负向锚：status comment 区段（常量区 BOT_STATE_META 起）不匹配 emoji 码点区间，
//   区间含 U+2600-27BF（✅ U+2705 等杂项符号）与 U+1F300-1FAFF）。
check('workflow-status-comment-octicon-icons-no-emoji',
  ['git-pull-request', 'tasklist', 'link-external', 'code', 'pencil', 'file', 'link', 'issue-opened']
    .every((ic) => text.includes(`ICON('${ic}'`)) &&
  text.includes("BADGE_BASE}/icon-${name}.svg") &&
  (() => {
    const start = text.indexOf('BOT_STATE_META');
    const end = text.indexOf('// 3. 栅栏汇合');
    if (start === -1 || end === -1 || end <= start) return false;
    return !/[\u{2600}-\u{27BF}\u{1F300}-\u{1FAFF}]/u.test(text.slice(start, end));
  })());
// S2b 徽章清单单源漂移闸：build-status-badges.mjs 的 BADGES 手抄了
//   labeler 五表（BOT_STATE_META/RISK/VERDICT/AUTOFILL），单一事实源在 labeler、生成侧为冻结镜像；
//   本闸解析两侧并断言产物 .svg 文件名集（`${file}-${shape}.svg` 口径）逐字相等，缺/多即红。
{
  const genText = fs.readFileSync(path.join(root, 'checks', 'build-status-badges.mjs'), 'utf8');
  const gStart = genText.indexOf('const BADGES = [');
  const gEnd = gStart === -1 ? -1 : genText.indexOf('];', gStart);
  const genNames = new Set();
  if (gEnd !== -1) {
    for (const m of genText.slice(gStart, gEnd).matchAll(/\[\s*'([^']+)'\s*,\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'[^']*'\s*\]/g)) {
      genNames.add(`${m[1]}-flat.svg`);
    }
  }
  const bStart = text.indexOf('const BADGE_FILES = new Set([');
  const bEnd = bStart === -1 ? -1 : text.indexOf(']);', bStart);
  const labelerNames = new Set();
  if (bEnd !== -1) {
    for (const m of text.slice(bStart, bEnd).matchAll(/'([^']+\.svg)'/g)) labelerNames.add(m[1]);
  }
  const onlyGen = [...genNames].filter((x) => !labelerNames.has(x));
  const onlyLabeler = [...labelerNames].filter((x) => !genNames.has(x));
  check('badge-registry-no-drift',
    genNames.size > 0 && labelerNames.size > 0 && onlyGen.length === 0 && onlyLabeler.length === 0,
    'onlyGenerator=' + JSON.stringify(onlyGen) + ' onlyLabeler=' + JSON.stringify(onlyLabeler));
}
// 结论区徽章整排移除 + 风险量化列逐 bot。
//   期望值由行为契约推导，非抄录当前实现。
const wscStart = text.indexOf('async function writeStatusComment');
const wscEnd = text.indexOf('// 3. 栅栏汇合');
const wscBody = wscStart !== -1 && wscEnd > wscStart ? text.slice(wscStart, wscEnd) : '';
check('workflow-conclusion-badges-retired',
  wscBody !== '' &&
    !wscBody.includes('verdictBadges') &&
    !text.includes('BOT_VERDICT_META') &&
    !wscBody.includes('verdictMeta.risk') &&
    !wscBody.includes('BOT_RISK_LABELS[riskScore]') &&
    !text.includes('本轮结论-') && !text.includes('风险等级-'),
  'wsc=' + wscBody.length + ' hasVerdictBadges=' + wscBody.includes('verdictBadges'));
check('workflow-risk-cell-per-bot',
  wscBody.includes('perBotRatings['),
  'hasPerBot=' + wscBody.includes('perBotRatings['));
// review:approved 门收紧——裁决分支含 allExpectedResolved 且判定串内含之。
{
  const verdictStart = text.indexOf('4.6 裁决汇总');
  const verdictBody = verdictStart !== -1 ? text.slice(verdictStart) : '';
  const gateBlock = (verdictBody.match(/const targetStatusLabel = [\s\S]*?review:pending'/) || [''])[0];
  check('workflow-approved-gate-all-expected',
    verdictBody.includes('const allExpectedResolved') && gateBlock.includes('allExpectedResolved'),
    'gate=' + gateBlock.replace(/\s+/g, ' ').slice(0, 160));
}
// 资产移除：磁盘 svg 存在性（结论 6 枚 + 风险等级 4 枚全无；风险评级 3 + 状态 6 全在）。
const badgeDir = path.join(root, '.github', 'assets', 'badges');
check('workflow-conclusion-badge-assets-retired-on-disk',
  ['本轮结论-等待审查结果-fbca04', '本轮结论-无可用审查来源-8c959f', '本轮结论-全部必需_Bot_已核准-2da44e',
    '本轮结论-存在风险发现-d93f0b', '本轮结论-部分_Bot_已评级-fbca04', '本轮结论-无评级-fbca04',
    '风险等级-低-2da44e', '风险等级-中-d97706', '风险等级-高-d93f0b', '风险等级-严重-dc3545',
  ].every((n) => !fs.existsSync(path.join(badgeDir, `${n}-flat.svg`))) &&
    ['风险评级-高-d93f0b', '风险评级-中-d97706', '风险评级-低-2da44e',
      '状态-缺席-8c959f', '状态-跳过审查-8c959f', '状态-审查中-d97706',
      '状态-审查完成-2da44e', '状态-审查失败-crimson', '状态-需人工触发-d97706',
    ].every((n) => fs.existsSync(path.join(badgeDir, `${n}-flat.svg`))),
  'dir=' + badgeDir);
// S3 内联采集区段隔离：pulls.listComments 仅出现在 writeStatusComment 区段（4.1 节头之前）。
//   CI 引擎解耦后区段边界以节标题「4.1 提取 Checks API」锚定（原按 YAML 12 空格缩进闭括号定位，
//   .mjs 缩进不同已失效）；并强化为全局恰出现 1 次，杜绝评分/栅栏管道误接内联面。
check('workflow-inline-comments-fetched-in-status-comment-only',
  text.includes('github.rest.pulls.listComments') &&
  (() => {
    const fnStart = text.indexOf('async function writeStatusComment');
    const section41 = text.indexOf('4.1 提取 Checks API');
    if (fnStart === -1 || section41 === -1 || section41 < fnStart) return false;
    const body = text.slice(fnStart, section41);
    return (body.match(/github\.rest\.pulls\.listComments/g) || []).length === 1 &&
      (text.match(/github\.rest\.pulls\.listComments/g) || []).length === 1;
  })());
// S4 证据链接确定形态：HEAD 徽章 commit 链接 + bot 执行结果徽章 html_url 包裹 + 进度表 auto-fill 三态解析。
// S4b 取末次 sentinel 双保险：实现侧用 matchAll 取末次标记（first-match 跨轮累积时取最旧）。
check('workflow-autofill-sentinel-last-match-resolution',
  /syncSentinelRe|matchAll\s*\(/.test(text) &&
  /lastSyncMatch|\.at\(-1\)|\[matches\.length - 1\]/.test(text));
check('workflow-status-comment-evidence-links',
  text.includes('/commits/${') &&
  text.includes('auto-fill-pr: synced head=') &&
  text.includes('已更新') && text.includes('已生成_但head过期') && text.includes('未生成'));
// S5 采集 fail-safe：try/catch 降级行在场。
check('workflow-inline-comments-fetch-fail-safe',
  text.includes('catch (err)') &&
  text.includes('内联评论采集失败'));
// S6 自引用收敛：ownComment?.html_url 单一事实源 + fenced 链接块（确定形态：本评论链接节）。
check('workflow-status-comment-self-url-converges',
  text.includes('ownComment?.html_url') &&
  text.includes('本评论链接'));
// S7 BOT-METADATA 转义器在场。
check('workflow-bot-metadata-tail-with-escaping',
  text.includes('BOT-METADATA') &&
  text.includes("replace(/</g, '\\\\u003c')") &&
  text.includes("replace(/>/g, '\\\\u003e')") &&
  text.includes('comment_url'));

// ================================================================
// 行为级 harness（actor 门 + 载体矩阵）：提取 workflow sync-labels 内联脚本并真实执行，
// mock github/context/core/process，断言标签 API 真实调用（不以文本位置为 Oracle）。
// 契约：完成信号=已认证 bot 的 head-bound 可绑定载体；顶层 comment 仅唤醒。
// 期望值由契约推导，不以当前实现为 Oracle；gate-removal 变异必须被捕获（突变验证）。
// ================================================================
function extractSyncLabelsScript(y) {
  // CI 引擎解耦：从 .mjs 的 run(deps) 体取出原 sync-labels 脚本源（逐字），供变异 .replace 注入。
  //   YAML 已无 script 块；run() 体是同一脚本逐字平移（仅以形参取代 github-script 注入面）。
  const runOpen = 'export async function run(deps) {';
  const ri = y.indexOf(runOpen);
  if (ri === -1) throw new Error('未定位 run(deps) 导出（疑似结构变动）');
  const rp = y.indexOf('\nexport async function resolvePr(deps) {');
  if (rp === -1 || rp <= ri) throw new Error('未定位 resolvePr 导出边界（疑似结构变动）');
  let inner = y.slice(ri + runOpen.length, rp)
    .replace(/^[ \t]*\r?\n/, '')                                         // 去 '{' 后首换行
    .replace(/^[ \t]*const \{[^}]*\} = deps;[ \t]*\r?\n/, '')          // 去 deps 解构注入行
    .replace(/}[ \t]*\r?\n?[ \t]*\r?\n?[ \t]*$/, '');                  // 去 run() 闭合 '}' 与尾随空行
  const lines = inner.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim() !== '');
  if (nonEmpty.length === 0) throw new Error('run() 脚本体为空');
  const common = Math.min(...nonEmpty.map((l) => l.match(/^ */)[0].length));
  const script = lines.map((l) => (l.trim() === '' ? '' : l.slice(common))).join('\n');
  // 错提取防呆：脚本体必引用标签写调用 addLabels/removeLabel（行为契约级结构锚）。
  if (!/\baddLabels\s*\(/.test(script) || !/\bremoveLabel\s*\(/.test(script))
    throw new Error('提取到的 run 体未引用标签写调用 addLabels/removeLabel（疑似提取错区间）');
  return script;
}

// 防假绿硬闸：变异必须真实改写源文本（命中 ≥1 次）。
//   符号迁入 .mjs 后，若变异锚在源文本上命中 0 次（符号漂移/提取源错配/结构重组），
//   则 .replace 返回原文＝变异未生效＝gate-removal 静默假绿。命中 0 立即判红，绝不静默通过。
function mutateOrThrow(originalSource, from, to) {
  const mutated = originalSource.replace(from, to);
  if (mutated === originalSource) {
    throw new Error('mutation no-op: 变异锚未命中源文本（命中 0 次）——符号漂移/提取源错配，gate-removal 假绿风险');
  }
  return mutated;
}

// 从 sync-labels 内联脚本真实执行；mock github/context/process，记录标签 API 调用。
// 不复制谓词：完成/不完成完全由脚本在真实数据上的执行结果决定。
// 可用性模型扩展：pulls.get 携 changed_files（file_limit 信号，与 head.sha 同一响应，
//   零额外调用）；repos.get 携 stargazers_count（manual_required 信号，一次读取）；
//   issues.listComments/createComment/updateComment 承载 D 系列契约 Action 自持状态评论——
//   mock 内维护 comments 数组，使定位(create/update)与断言(update 而非 create)可观测。
async function runWorkflow({ eventName, payload, env, headSha, headBranchRef, baseRef, reviews, checkRuns, issueLabels, repoLabels, changedFiles, stars, comments, pullComments, prBody, headShaAfter, switchAfterCall, commitStatuses, autofillRunRecord, scriptSrc, linkedItems, timelineError, issueTypes }) {
  const labelsAdded = []; const labelsRemoved = []; const provisioned = [];
  const calls = { add: 0, remove: 0, create: 0, pullsGet: 0, reposGet: 0, listComments: 0, pullsListComments: 0, createComment: 0, updateComment: 0 };
  const logs = [];
  const repo = { owner: 'o', repo: 'r' };
  const revs = reviews || [];
  const runs = checkRuns || [];
  // 可变评论集（引用传入数组，使 updateComment 就地生效、断言可查最终正文）。
  const commentList = comments || [];
  // 桩保真（GitHub REST checks/listForRef 官方默认 filter=latest——每个 name 只回最新
  //   attempt）：调用方未显式传 filter:'all' 时按 name 折叠到最大 run_attempt，旧 attempt 不可见。
  //   期望值取官方文档口径（两次核对），非抄录当前实现（现实现未传 filter）。
  const latestAttemptOnly = (rs) => {
    const best = new Map();
    for (const r of rs) {
      const prev = best.get(r.name);
      if (!prev || Number(r.run_attempt || 0) > Number(prev.run_attempt || 0)) best.set(r.name, r);
    }
    return [...best.values()];
  };
  const github = {
    paginate: async (fn, params) => {
      const result = await fn(params);
      if (Array.isArray(result)) return result;
      const data = result?.data;
      if (Array.isArray(data)) return data;
      return data?.reviews || data?.check_runs || data?.comments || [];
    },
    rest: {
      pulls: {
        // head drift simulation: pulls.get returns headSha for the first switchAfterCall reads,
        // then headShaAfter (TOCTOU/self-heal fixture). Defaults keep every existing case stable.
        get: async () => {
          calls.pullsGet += 1;
          const sha = (typeof switchAfterCall === 'number' && calls.pullsGet > switchAfterCall)
            ? (headShaAfter || headSha)
            : headSha;
          return { data: { head: { sha, ref: headBranchRef || 'feature-branch' }, base: { ref: baseRef || 'wip' }, changed_files: changedFiles, body: prBody } };
        },
        listReviews: async () => ({ data: revs }),
        // D2 契约：内联评论采集面（pulls.listComments）——返回 data 数组供 paginate 展开；
        //   元素形如 { id, pull_request_review_id, user: {type, login}, html_url }。
        listComments: async () => { calls.pullsListComments += 1; return { data: pullComments || [] }; },
      },
      repos: {
        get: async () => { calls.reposGet += 1; return { data: { stargazers_count: stars } }; },
        // D8c 终局佐证桩：回放 currentHeadSha 上的 commit status 列表（context/state 筛选由被测代码自持）。
        listCommitStatusesForRef: async () => { calls.listStatuses = (calls.listStatuses || 0) + 1; return { data: commitStatuses || [] }; },
      },
      // 桩保真：未显式 filter:'all' 时模拟官方默认 latest（每 name 仅最新 attempt 可见）。
      checks: { listForRef: async (params) => ({ data: { check_runs: params && params.filter === 'all' ? runs : latestAttemptOnly(runs) } }) },
      // D8c 终局佐证桩：repos.listCommitStatusesForRef 回放注入的 commitStatuses（currentHeadSha
      //   上的 status 列表，由被测代码自行按 context/state 筛选）；actions.getWorkflowRun 回放
      //   autofillRunRecord（权威 run 记录：path 文件部分/event/conclusion 本体身份 + pull_requests[]
      //   head 关联，被测代码自行核对本体身份与 head 关联两段）。
      actions: {
        getWorkflowRun: async (params) => {
          calls.getWorkflowRun = (calls.getWorkflowRun || 0) + 1;
          calls.lastRunId = params.run_id;
          const pool = Array.isArray(autofillRunRecord) ? autofillRunRecord : [autofillRunRecord];
          return { data: pool.find((run) => run && run.id === params.run_id) || { id: params.run_id, pull_requests: [] } };
        },
      },
      issues: {
        listLabelsForRepo: async () => ({ data: (repoLabels || []).map((n) => ({ name: n })) }),
        listLabelsOnIssue: async () => ({ data: (issueLabels || []).map((n) => ({ name: n })) }),
        addLabels: async (p) => { calls.add += 1; labelsAdded.push(p.labels); },
        removeLabel: async (p) => { calls.remove += 1; labelsRemoved.push(p.name); },
        createLabel: async (p) => { calls.create += 1; provisioned.push(p.name); },
        listComments: async () => { calls.listComments += 1; return { data: commentList }; },
        // 双保险类型闸桩面：issueTypes 显式登记「#N 实为 PR」（issues.get 带 pull_request 字段）；
        //   未登记编号默认纯 issue 形态（无 pull_request 字段）。
        get: async (p) => {
          calls.issueGet = (calls.issueGet || 0) + 1;
          const n = Number(p.issue_number);
          if ((issueTypes || []).includes(n)) return { data: { number: n, pull_request: { url: 'x' } } };
          return { data: { number: n } };
        },
        // 关联小节桩面（issues.listEventsForTimeline = GET /issues/N/timeline，与运行时同端点）：
        //   linkedItems 形态＝[{event:'cross-referenced',source:{issue:{number,pull_request?}}} |
        //   {event:'connected',subject:{number,pull_request?}}]；timelineError 模拟反查 5xx。
        listEventsForTimeline: async () => {
          calls.listEventsForTimeline = (calls.listEventsForTimeline || 0) + 1;
          if (timelineError) { const e = new Error('timeline 5xx'); e.status = timelineError; throw e; }
          return { data: linkedItems || [] };
        },
        createComment: async (p) => {
          calls.createComment += 1;
          const id = 900 + commentList.length;
          const htmlUrl = `https://github.com/o/r/pull/8#issuecomment-${id}`;
          commentList.push({ id, body: p.body, html_url: htmlUrl, user: { type: 'Bot', login: 'github-actions[bot]' } });
          return { data: { id, html_url: htmlUrl } };
        },
        updateComment: async (p) => {
          calls.updateComment += 1;
          const target = commentList.find((c) => c.id === p.comment_id);
          if (target) target.body = p.body;
          return { data: {} };
        },
      },
    },
  };
  const context = { eventName, payload: payload || {}, repo };
  const core = { setOutput: () => {} };
  const process = { env: env || {} };
  const consoleMock = { log: (...a) => logs.push(a.join(' ')) };
  // 行为 harness 注入面：与 github-script 同形 (context, github, core, process, console)，mock 夹具逐字复用。
  const deps = { context, github, core, process, console: consoleMock };
  // CI 引擎解耦：默认（干净）用例经 import 调用本地模块导出的 run(deps)（证明"业务逻辑脱离引擎、本地可运行"）；
  //   变异用例（显式 scriptSrc）改在脚本源文本上 .replace 注入变异体，经 new Function 执行——二者共用同一 mock。
  //   提取/构造/运行三级 err 通道保持不变：extractErr > constructErr > runtimeErr，逐例上报不裸穿。
  const isMutation = Boolean(scriptSrc);
  let extractErr = null;
  let constructErr = null;
  let runtimeErr = null;
  if (isMutation) {
    let fn = null;
    try {
      fn = new Function('context', 'github', 'core', 'process', 'console',
        'return (async () => {\n' + scriptSrc + '\n})()');
    } catch (e) {
      constructErr = e;
    }
    if (!constructErr && fn) {
      runtimeErr = await fn(context, github, core, process, consoleMock).then(() => null, (e) => e);
    }
  } else {
    let mod = null;
    try {
      mod = await import(new URL('file:///' + labelerMjsPath.replace(/\\/g, '/')).href);
    } catch (e) {
      constructErr = e;
    }
    if (!constructErr && typeof mod.run === 'function') {
      runtimeErr = await mod.run(deps).then(() => null, (e) => e);
    } else if (!constructErr) {
      constructErr = new Error('bot-review-labeler.mjs 未导出 run(deps)');
    }
  }
  const err = extractErr || constructErr || runtimeErr;
  return { calls, labelsAdded, labelsRemoved, provisioned, comments: commentList, logs, err };
}

const COMMENTED = { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } };

// --- 完成判据矩阵：官方 bot 在当前 head 的 COMMENTED/APPROVED/CHANGES_REQUESTED review 均满足栅栏；
//     DISMISSED / 非当前 head / login 不匹配 / 作者缺失 / 无载体 一律不满足（顶层 comment 仅唤醒）。
async function barrierCase(opts) {
  const r = await runWorkflow({
    eventName: opts.eventName || 'issue_comment',
    payload: opts.payload || { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: opts.expectedBots || 'coderabbit,kilocode' },
    headSha: 'HEAD',
    reviews: opts.reviews || [],
    checkRuns: opts.checkRuns || [],
    issueLabels: opts.issueLabels || [],
    repoLabels: opts.repoLabels || ['ai-reviewed', 'risk:low', 'review:approved', 'review:needs-work', 'review:pending', 'review:unavailable'],
    changedFiles: opts.changedFiles,
    stars: opts.stars,
    comments: opts.comments,
    pullComments: opts.pullComments,
    prBody: opts.prBody,
    headBranchRef: opts.headBranchRef,
    commitStatuses: opts.commitStatuses,
    autofillRunRecord: opts.autofillRunRecord,
    linkedItems: opts.linkedItems,
    timelineError: opts.timelineError,
    issueTypes: opts.issueTypes,
  });
  return r;
}
// 行为 harness 用非抛出记录器（区别于上方结构断言的抛出 check），以便逐格输出红/绿。
function record(name, ok, detail) {
  if (ok) console.log(`OK   ${name}${detail ? ' ' + detail : ''}`);
  else { behaviorFailures += 1; console.log(`FAIL ${name}${detail ? ' ' + detail : ''}`); }
}

// 触发收敛行为锚（上游实质变化才重评）：白名单 bot 的**内联**评论编辑事件（payload 带
// pull_request_url）在脚本内纵深闸即被退出——零标签写入、零状态评论、零护栏轮询。
{
  const r = await barrierCase({
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' }, pull_request_url: 'https://github.com/o/r/pull/8' } },
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
  });
  record('workflow-inline-comment-edit-event-not-consumed',
    r.err === null && r.calls.add === 0 && r.calls.createComment === 0 && r.calls.pullsGet === 0,
    'add=' + r.calls.add + ' createComment=' + r.calls.createComment + ' logs=' + r.logs.join('|').slice(0, 120));
}
// 顶层摘要评论（无 pull_request_url）仍正常消费（正例：不误杀白名单 bot 顶层事件）。
{
  const r = await barrierCase({
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
  });
  record('workflow-top-level-comment-edit-still-consumed',
    r.err === null && r.calls.add > 0 && r.calls.createComment > 0,
    'add=' + r.calls.add + ' createComment=' + r.calls.createComment);
}
// 1. COMMENTED head-bound bot review → 满足栅栏（真实载体形态示例）→ 进入 verdict 写标签 + 状态评论。
{
  const r = await barrierCase({ reviews: [ { ...COMMENTED, body: 'WARNING: minor' } ] });
  record('workflow-completes-on-commented-head-review',
    r.err === null && r.calls.add > 0 && r.calls.createComment > 0,
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'add=' + r.calls.add + ' createComment=' + r.calls.createComment
  );
}
// 2. APPROVED / CHANGES_REQUESTED 仍满足（回归：旧终态仍合法）——标签语义同断言：
//    APPROVED 落 review:approved 不落 needs-work；CHANGES_REQUESTED 落 review:needs-work
//    不落 approved（调用计数不构成裁决语义，反例各自可观测）。
//    事实修正（Fact Supremacy，2026-12-11 Act 期）：核准门要求全部 expected bot 落定
//    （bot-review-labeler.mjs allExpectedResolved——缺席 bot → review:pending 诚实等待），
//    仅携 kilo review 的形态永远到不了 approved；rA 补 head 绑定 CR 载体（ready）使双 bot
//    齐评，APPROVED 的标签语义才可判别。rC 无需补——CHANGES_REQUESTED 分支不经核准门。
{
  const rA = await barrierCase({
    reviews: [
      { ...COMMENTED, state: 'APPROVED', body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' }, body: 'Merge Readiness band: ready' },
    ],
  });
  const rC = await barrierCase({ reviews: [{ ...COMMENTED, state: 'CHANGES_REQUESTED', body: 'SUGGESTION: ok' }] });
  const flatA = (rA.labelsAdded || []).flat();
  const flatC = (rC.labelsAdded || []).flat();
  const noWait = (labels) => !labels.includes('review:unavailable') && !labels.includes('review:pending');
  record('workflow-completes-on-approved-and-changes-requested',
    rA.calls.add > 0 && rC.calls.add > 0 && rA.calls.createComment > 0 && rC.calls.createComment > 0 &&
    flatA.includes('risk:low') && flatA.includes('review:approved') && !flatA.includes('review:needs-work') && noWait(flatA) &&
    flatC.includes('risk:low') && flatC.includes('review:needs-work') && !flatC.includes('review:approved') && noWait(flatC),
    'approved add=' + rA.calls.add + ' flatA=' + JSON.stringify(flatA) + ' changes add=' + rC.calls.add + ' flatC=' + JSON.stringify(flatC));
}
// 旧顶层评论评级隔离（head 绑定收口）：head 绑定载体携评级、顶层评论（无 head 绑定）携
// Blocked → 分级面只信 head 绑定载体，risk:critical 不得在场（旧实现顶层 Blocked 抬高
// finalScore=4 → critical+needs-work）。期望值由「评级仅信任 head 绑定载体」契约推导。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' }, body: 'SUGGESTION: ok' },
    ],
    comments: [{
      id: 90,
      body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: Blocked — 旧轮 stale',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
    pullComments: [],
  });
  const flat = (r.labelsAdded || []).flat();
  record('workflow-stale-top-level-comment-not-graded',
    r.err === null && !flat.includes('risk:critical'),
    'err=' + (r.err ? String((r.err && r.err.message) || r.err).split('\n')[0] : 'null') + ' labels=' + JSON.stringify(flat));
}
// （多 band 聚合契约）：CodeRabbit 正文先后携 'ready' 与 'blocked' 两 band——
//   旧"先匹配先赢"让靠前宽松档遮蔽靠后更严档（落 risk:low+approved）。契约期望：严序取用 →
//   risk:critical + review:needs-work，approved 不得在场。旧实现下本用例＝红（期望由 4.6 最严原则推导）。
{
  const r = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: 'Merge Readiness: Ready\n\n中间文本\n\nMerge Readiness: Blocked' },
  ] });
  const flat = r.labelsAdded.flat();
  record('workflow-coderabbit-multi-band-wins-strictest',
    r.err === null && flat.includes('risk:critical') && flat.includes('review:needs-work') && !flat.includes('review:approved'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(flat));
}
// （连接词 band 吞噬契约）：完整短语形 "Merge Readiness band: Blocked"——旧正则间隙类
//   [^a-zA-Z\r\n] 吞不掉连接词 'band'，捕获组落在 'band' 而非 'Blocked'（'band' 非档位词 → crScore=null
//   → coderabbit 失评静默放行）。期望：连接词被跳过、严格档命中 → risk:critical + review:needs-work。
{
  const r = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: '### Merge Readiness band: Blocked\n\n存在高危发现' },
  ] });
  const flat = r.labelsAdded.flat();
  record('workflow-coderabbit-readiness-band-phrase-blocked',
    r.err === null && flat.includes('risk:critical') && flat.includes('review:needs-work'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(flat));
}
// band 正则收紧回归（三例边界）：工作流的 band 间隙量词收紧为 {0,8}（CodeRabbit 实测
//   band 词与标签间填充 ≤4 空格/分隔符，8 为 2 倍裕度）——过长填充不得被当作 band 分隔符吞进
//   捕获（防"散文里远处的档位词"被误绑定为 band 值）。三例：① 正常 2 空格分隔命中；② 9 个
//   连字符（超裕度）不命中；③ 紧邻（零分隔）命中。期望值溯源＝收紧语义本身，非抄录实现。
{
  // ① 正常 2 空格：命中（回归保护——收紧不得误伤合法形态）
  const r1 = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: 'Merge Readiness:  Blocked' },
  ] });
  const f1 = r1.labelsAdded.flat();
  record('workflow-coderabbit-band-two-space-hits',
    r1.err === null && f1.includes('risk:critical') && f1.includes('review:needs-work'),
    r1.err ? 'err=' + String((r1.err && r1.err.message) || r1.err).split('\n')[0] : 'labels=' + JSON.stringify(f1));
  // ② 9 个连字符（超 2 倍裕度）：不得命中 → coderabbit 失评 → needs-work 兜底而非 risk:critical
  const r2 = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: 'Merge Readiness --------- Blocked' },
  ] });
  const f2 = r2.labelsAdded.flat();
  record('workflow-coderabbit-band-nine-hyphens-miss',
    r2.err === null && !f2.includes('risk:critical'),
    r2.err ? 'err=' + String((r2.err && r2.err.message) || r2.err).split('\n')[0] : 'labels=' + JSON.stringify(f2));
  // ③ 紧邻（零分隔）：命中
  const r3 = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: 'Merge Readiness:Blocked' },
  ] });
  const f3 = r3.labelsAdded.flat();
  record('workflow-coderabbit-band-adjacent-hits',
    r3.err === null && f3.includes('risk:critical'),
    r3.err ? 'err=' + String((r3.err && r3.err.message) || r3.err).split('\n')[0] : 'labels=' + JSON.stringify(f3));
  // ④ 恰 8 个连字符（=上界，无空格，间隙总长恰 8）：必须命中（钉死 {0,8} 上界含 8 本身，防上界漂移到更小值误伤合法形态）
  const r4 = await barrierCase({ reviews: [
    { ...COMMENTED, body: 'SUGGESTION: ok' },
    { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
      body: 'Merge Readiness--------Blocked' },
  ] });
  const f4 = r4.labelsAdded.flat();
  record('workflow-coderabbit-band-eight-hyphens-hits',
    r4.err === null && f4.includes('risk:critical'),
    r4.err ? 'err=' + String((r4.err && r4.err.message) || r4.err).split('\n')[0] : 'labels=' + JSON.stringify(f4));
}
// 3. DISMISSED 不满足 barrier；等待分支落 review:unavailable（本次运行无可评级来源），不误落最终 risk/approved。
// Kilo Overview 计数表形态：Kilo 真实输出 `**Status:** 10 Issues Found` +
//     `| Severity | Count |` 计数表（真实载体形态）——现有 4.5 正则
//     （severity: 行 + bare 前缀）全部不命中 → kiloScore=null → 误落 review:needs-work。
//     契约期望：计数表按大于零的最严重档赋予评级（3 WARNING + 7 SUGGESTION → kiloScore=2 → risk:medium）。
{
  const kiloTable = [
    '<!-- kilo-review -->',
    '',
    '## Code Review Summary',
    '',
    '**Status:** 10 Issues Found | **Recommendation:** Address before merge',
    '',
    '### Overview',
    '| Severity | Count |',
    '|----------|-------|',
    '| CRITICAL | 0 |',
    '| WARNING | 3 |',
    '| SUGGESTION | 7 |',
  ].join('\n');
  const r = await barrierCase({ reviews: [{ ...COMMENTED, body: kiloTable }] });
  const flat = r.labelsAdded.flat();
  record('workflow-kilo-overview-count-table-rates',
    r.err === null && flat.includes('risk:medium') && flat.includes('ai-reviewed'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(flat));
}
// K-1b（终局契约）：计数表 MAJOR/HIGH > 0 → kiloScore=3 → risk:high（对齐
//     SYSTEM_LABELS「Kilo [Major/High]」描述）；仅 WARNING > 0 仍 risk:medium。
{
  const kiloMajor = [
    '<!-- kilo-review -->',
    '**Status:** 2 Issues Found',
    '### Overview',
    '| Severity | Count |',
    '|----------|-------|',
    '| MAJOR | 2 |',
    '| SUGGESTION | 5 |',
  ].join('\n');
  const rMajor = await barrierCase({ reviews: [{ ...COMMENTED, body: kiloMajor }] });
  const kiloHigh = kiloMajor.replace('| MAJOR | 2 |', '| HIGH | 1 |').replace('2 Issues Found', '1 Issues Found');
  const rHigh = await barrierCase({ reviews: [{ ...COMMENTED, body: kiloHigh }] });
  record('workflow-kilo-overview-major-high-rate-high',
    rMajor.err === null && rMajor.labelsAdded.flat().includes('risk:high') &&
      rHigh.err === null && rHigh.labelsAdded.flat().includes('risk:high'),
    'major=' + JSON.stringify(rMajor.labelsAdded.flat()) + ' high=' + JSON.stringify(rHigh.labelsAdded.flat()));
}
// K-1c（终局契约）：severity 兜底不再覆盖计数表结果——计数表全零（kiloScore=1）
//     且正文含 severity: critical 行时仍取计数表评级（risk:low），不被兜底拉爆。
{
  const kiloZeroWithStray = [
    '<!-- kilo-review -->',
    '**Status:** No Issues Found',
    '### Overview',
    '| Severity | Count |',
    '|----------|-------|',
    '| CRITICAL | 0 |',
    '| SUGGESTION | 0 |',
    '',
    'severity: critical (historical note)',
  ].join('\n');
  const r = await barrierCase({ reviews: [{ ...COMMENTED, body: kiloZeroWithStray }] });
  record('workflow-kilo-overview-zero-count-not-overridden-by-fallback',
    r.err === null && r.labelsAdded.flat().includes('risk:low') && !r.labelsAdded.flat().includes('risk:critical'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// K-2（同族）：`Status: No Issues Found`（零问题形态）——契约：计数均为零/无问题时赋最低评级
//     risk:low（而非 kiloScore=null 误入无评级分支落 needs-work）。
{
  const kiloClean = [
    '<!-- kilo-review -->',
    '',
    '**Status:** No Issues Found',
  ].join('\n');
  const r = await barrierCase({ reviews: [{ ...COMMENTED, body: kiloClean }] });
  const flat = r.labelsAdded.flat();
  record('workflow-kilo-no-issues-found-rates-low',
    r.err === null && flat.includes('risk:low') && flat.includes('ai-reviewed') && !flat.includes('review:needs-work'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(flat));
}
{
  const r = await barrierCase({ reviews: [{ ...COMMENTED, state: 'DISMISSED' }] });
  record('workflow-dismissed-review-not-complete', r.err === null && r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable') && !r.labelsAdded.flat().includes('review:needs-work'),
    'add=' + r.calls.add + ' createComment=' + r.calls.createComment + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// 4. 非当前 head 的 review 不满足 barrier。
{
  const r = await barrierCase({ reviews: [{ ...COMMENTED, commit_id: 'OLD' }] });
  record('workflow-stale-head-review-not-complete', r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable'), 'add=' + r.calls.add);
}
// 5. login 不匹配（type Bot 但非配置官方账号）不满足 barrier。
{
  const r = await barrierCase({ reviews: [{ ...COMMENTED, user: { type: 'Bot', login: 'evil-bot[bot]' } }] });
  record('workflow-unauthorized-login-review-not-complete', r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable'), 'add=' + r.calls.add);
}
// 6. 作者缺失（无 user）不满足 barrier。
{
  const r = await barrierCase({ reviews: [{ commit_id: 'HEAD', state: 'COMMENTED' }] });
  record('workflow-missing-author-review-not-complete', r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable'), 'add=' + r.calls.add);
}
// 7. 顶层 comment 唤醒本身不构成完成信号：仅评论（无 head review、无 check run）→ 等待并写 unavailable，非 needs-work。
{
  const r = await barrierCase({ eventName: 'issue_comment', payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } }, reviews: [], checkRuns: [] });
  const hasDiag = r.logs.some((l) => l.includes('No bindable carrier this round for:'));
  record('workflow-unbound-comment-not-completion-evidence', r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable') && !r.labelsAdded.flat().includes('review:needs-work') && hasDiag,
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()) + ' diag=' + hasDiag);
}
// 8. 无载体 → 等待 + 显式诊断 + review:unavailable（非 needs-work、非静默死等）。
{
  const r = await barrierCase({ reviews: [], checkRuns: [] });
  const hasDiag = r.logs.some((l) => l.includes('No bindable carrier this round for:'));
  record('workflow-no-carrier-waits-with-diagnostic', r.err === null && r.calls.add === 1 && r.calls.createComment > 0 &&
    r.labelsAdded.flat().includes('review:unavailable') && !r.labelsAdded.flat().includes('review:needs-work') && hasDiag,
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()) + ' diag=' + hasDiag);
}
// 9. actor 门：human actor 的 pull_request_review 触发 → 零标签变更。
{
  const r = await runWorkflow({
    eventName: 'pull_request_review',
    payload: { review: { user: { type: 'User' } }, pull_request: { head: { sha: 'HEAD' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-human-review-actor-no-label-writes',
    r.err === null && r.calls.add === 0 && r.calls.remove === 0 && r.calls.create === 0 && r.calls.pullsGet === 0,
    'add=' + r.calls.add + ' remove=' + r.calls.remove + ' create=' + r.calls.create + ' pullsGet=' + r.calls.pullsGet);
}
// 1256：人类 submitted 评审（裁决面 action）→ 不早退，进入求值（pullsGet>0）。
{
  const r = await runWorkflow({
    eventName: 'pull_request_review',
    payload: { action: 'submitted', review: { user: { type: 'User' } }, pull_request: { head: { sha: 'HEAD' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-human-submitted-review-triggers-resync',
    r.err === null && r.calls.pullsGet > 0,
    'pullsGet=' + r.calls.pullsGet + ' err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null'));
}
// 1256：人类 dismissed 评审（撤回面 action）→ 不早退。
{
  const r = await runWorkflow({
    eventName: 'pull_request_review',
    payload: { action: 'dismissed', review: { user: { type: 'User' } }, pull_request: { head: { sha: 'HEAD' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-human-dismissed-review-triggers-resync',
    r.err === null && r.calls.pullsGet > 0,
    'pullsGet=' + r.calls.pullsGet + ' err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null'));
}
// 1259：resolvePr 全量号集直测（脚本 CLI 有 invokedAsScript 守卫，import 安全）。
{
  const mod = await import(new URL('../.github/scripts/bot-review-labeler.mjs', import.meta.url).href);
  const outputs = {};
  const mkDeps = (payload) => ({
    context: { payload, repo: { owner: 'o', repo: 'r' }, eventName: 'check_run' },
    github: { rest: { repos: { listPullRequestsAssociatedWithCommit: async () => ({ data: [
      { number: 8, state: 'open', head: { sha: 'HEAD' } },
      { number: 9, state: 'open', head: { sha: 'HEAD' } },
      { number: 10, state: 'closed', head: { sha: 'HEAD' } },
    ] }) } } },
    core: { setOutput: (k, v) => { outputs[k] = v; } },
  });
  await mod.resolvePr(mkDeps({ check_run: { head_sha: 'HEAD' } }));
  record('workflow-resolve-pr-fans-out-all-open-prs',
    outputs.numbers === '[8,9]',
    'numbers=' + JSON.stringify(outputs.numbers));
  const outputs2 = {};
  await mod.resolvePr({ context: { payload: { pull_request: { number: 7 } }, repo: { owner: 'o', repo: 'r' } }, github: { rest: { repos: {} } }, core: { setOutput: (k, v) => { outputs2[k] = v; } } });
  record('workflow-resolve-pr-direct-number-singleton',
    outputs2.numbers === '[7]',
    'numbers=' + JSON.stringify(outputs2.numbers));
}
// 10. actor 门：missing actor（review.user 缺失）→ 零标签变更。
{
  const r = await runWorkflow({
    eventName: 'pull_request_review',
    payload: { review: {}, pull_request: { head: { sha: 'HEAD' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-missing-review-actor-no-label-writes',
    r.err === null && r.calls.add === 0 && r.calls.remove === 0 && r.calls.create === 0 && r.calls.pullsGet === 0,
    'add=' + r.calls.add + ' remove=' + r.calls.remove + ' create=' + r.calls.create + ' pullsGet=' + r.calls.pullsGet);
}
// 11. 受信 bot 顶层评论唤醒（type=Bot + 派生登录名命中）→ 不早退，进入求值并写状态评论
//     （C-B 翻转：夹具正文无可解析评级 → verdict=no-rating 零裁决标签，仅状态评论）。
{
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  const metaMatch = (r.comments[0]?.body || '').match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-trusted-bot-comment-wake-proceeds', r.err === null && r.calls.pullsGet > 0 && meta !== null && meta.verdict === 'no-rating',
    'pullsGet=' + r.calls.pullsGet + ' add=' + r.calls.add + ' verdict=' + (meta && meta.verdict));
}
// 12. 非受信顶层评论（任意 bot 登录名未命中派生集合）→ 唤醒闸 fail-closed 早退，零标签变更。
{
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'evil-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-untrusted-bot-comment-wake-denied',
    r.err === null && r.calls.add === 0 && r.calls.pullsGet === 0,
    'add=' + r.calls.add + ' pullsGet=' + r.calls.pullsGet);
}

// 13. 真实形态（EXPECTED_BOTS='coderabbit,kilocode'，coderabbit 本次运行零载体，kilocode COMMENTED）：
//     可用性模型正解——可选 bot coderabbit 缺席不阻塞，必需 bot kilocode 完成即出正向裁决，
//     缺席原因记入状态评论；诊断仍记录 coderabbit 载体缺失。
{
  const r = await barrierCase({
    expectedBots: 'coderabbit,kilocode',
    changedFiles: 107,
    stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: looks good' }],
    issueLabels: ['ai-reviewed', 'review:approved'],
  });
  const diagNames = r.logs.some((l) => l.includes("Bot 'coderabbit' availability=file_limit")) &&
    (r.comments[0]?.body || '').includes('"coderabbit":"file_limit"');
  record('workflow-pr8-coderabbit-absent-yields-verdict',
    r.err === null && r.calls.add > 0 && r.calls.createComment > 0
      && r.labelsAdded.flat().includes('risk:low')
      && !r.labelsAdded.flat().includes('review:needs-work')
      && diagNames,
    'add=' + r.calls.add + ' createComment=' + r.calls.createComment + ' added=' + JSON.stringify(r.labelsAdded.flat()) + ' diag=' + diagNames);
}

// 14. 状态门：head-bound review 满足载体，但匹配的官方 run 仍 in_progress → 该 bot in_progress →
//     本次运行不可出裁决 → 等待分支落 review:pending；不得写正向标签，最终 verdict 推迟到 completed 重评。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, state: 'APPROVED' }],
    checkRuns: [{
      name: 'Kilo Code Review',
      status: 'in_progress',
      conclusion: null,
      app: { slug: 'kilo-code', id: 2193792 },
      output: { title: 'CRITICAL', summary: 'unfinished', text: '' },
    }],
    issueLabels: ['ai-reviewed', 'review:approved'],
  });
  record('workflow-in-progress-check-run-blocks-verdict',
    r.err === null && r.calls.add === 1 && r.calls.remove === 2 &&
      r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:needs-work') &&
      r.logs.some((l) => l.includes('No bindable carrier this round for:')),
    'add=' + r.calls.add + ' remove=' + r.calls.remove + ' labels=' + JSON.stringify(r.labelsAdded.flat()) + ' logs=' + r.logs.join(' | '));
}
// 14b. 在途检查明确只关联其他 PR（pull_requests 非空且无本 PR 号）→ 不进入本 PR 等待面，
//      required bot 的 head review 照常放行裁决；关联空/缺失或含本 PR 号一律继续等待。
{
  const kiloRun = (pullRequests, extra = {}) => ({
    name: 'Kilo Code Review',
    status: 'in_progress',
    conclusion: null,
    app: { slug: 'kilo-code', id: 2193792 },
    output: { title: 'CRITICAL', summary: 'unfinished', text: '' },
    ...(pullRequests === undefined ? {} : { pull_requests: pullRequests }),
    ...extra,
  });
  const foreign = await barrierCase({
    reviews: [{ ...COMMENTED, state: 'APPROVED' }],
    checkRuns: [kiloRun([{ number: 9, head: { sha: 'HEAD' } }])],
    issueLabels: ['ai-reviewed', 'review:approved'],
  });
  record('workflow-in-progress-run-of-other-pr-does-not-block-current-pr',
    foreign.err === null &&
      !foreign.logs.some((l) => l.includes('Barrier not reached.')) &&
      foreign.logs.some((l) => l.includes('All required bots (kilocode) completed for round HEAD!')) &&
      !foreign.labelsAdded.flat().includes('review:needs-work') &&
      foreign.calls.createComment > 0,
    'add=' + foreign.calls.add + ' labels=' + JSON.stringify(foreign.labelsAdded.flat()) +
      ' createComment=' + foreign.calls.createComment + ' barrierCleared=' +
      foreign.logs.some((l) => l.includes('All required bots (kilocode) completed for round HEAD!')));

  for (const [name, run] of [
    ['empty', kiloRun([])],
    ['missing', kiloRun(undefined)],
    ['current', kiloRun([{ number: 8, head: { sha: 'HEAD' } }])],
  ]) {
    const r = await barrierCase({
      reviews: [{ ...COMMENTED, state: 'APPROVED' }],
      checkRuns: [run],
      issueLabels: ['ai-reviewed', 'review:approved'],
    });
    record('workflow-in-progress-run-' + name + '-pull-requests-still-blocks-current-pr',
      r.err === null &&
        r.labelsAdded.flat().includes('review:pending') &&
        !r.labelsAdded.flat().includes('review:approved') &&
        r.logs.some((l) => l.includes('Barrier not reached.')),
      'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
  }
}
// 15. 状态门对照：同一匹配 run 已完成（success）→ 状态门放行 → 进入 verdict 写标签 + 状态评论。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, state: 'APPROVED' }],
    checkRuns: [{
      name: 'Kilo Code Review',
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'kilo-code', id: 2193792 },
      output: { title: 'SUGGESTION: ready', summary: '', text: '' },
      pull_requests: [{ number: 8, head: { sha: 'HEAD' } }],
    }],
  });
  record('workflow-completed-check-run-allows-verdict',
    r.err === null && r.calls.add > 0 && r.calls.createComment > 0,
    'add=' + r.calls.add + ' createComment=' + r.calls.createComment + ' logs=' + r.logs.join(' | '));
}
// 16. 等待分支清理陈旧 approved/risk/ai-reviewed 与陈旧的 needs-work（needs-work 不再被等待分支保留），
//     落 review:unavailable（全 bot 缺席非在途，本次运行无可评级来源）。
{
  const withNeeds = await barrierCase({
    reviews: [], checkRuns: [],
    issueLabels: ['ai-reviewed', 'risk:high', 'review:approved', 'review:needs-work'],
  });
  const withoutNeeds = await barrierCase({
    reviews: [], checkRuns: [],
    issueLabels: ['ai-reviewed', 'risk:high', 'review:approved'],
    repoLabels: ['ai-reviewed', 'risk:low', 'review:approved', 'review:needs-work'],
  });
  record('workflow-waiting-cleans-stale-including-needs-work',
    withNeeds.err === null && withNeeds.calls.add === 1 &&
      withNeeds.labelsAdded.flat().includes('review:unavailable') &&
      withNeeds.labelsRemoved.includes('ai-reviewed') &&
      withNeeds.labelsRemoved.includes('risk:high') &&
      withNeeds.labelsRemoved.includes('review:approved') &&
      withNeeds.labelsRemoved.includes('review:needs-work') &&
      !withNeeds.labelsAdded.flat().includes('review:needs-work'),
    'removed=' + JSON.stringify(withNeeds.labelsRemoved) + ' added=' + JSON.stringify(withNeeds.labelsAdded.flat()));
  record('workflow-waiting-adds-missing-unavailable',
    withoutNeeds.err === null &&
      withoutNeeds.labelsRemoved.includes('ai-reviewed') &&
      withoutNeeds.labelsRemoved.includes('risk:high') &&
      withoutNeeds.labelsRemoved.includes('review:approved') &&
      withoutNeeds.labelsAdded.flat().includes('review:unavailable') &&
      withoutNeeds.provisioned.includes('review:unavailable'),
    'added=' + JSON.stringify(withoutNeeds.labelsAdded.flat()) + ' provisioned=' + JSON.stringify(withoutNeeds.provisioned));
}

// ================================================================
// Availability/status model:
// tests first, direct behavioral coverage for file_limit/manual_required/pending/unavailable,
// own-comment idempotency and authored comment wake-loop rejection.
// ================================================================
{
  const r = await barrierCase({
    changedFiles: 107,
    stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: looks good' }],
  });
  record('workflow-file-limit-does-not-block-required-kilo',
    r.err === null && r.calls.add > 0 && r.labelsAdded.flat().includes('ai-reviewed') &&
      r.calls.createComment === 1 && (r.comments[0]?.body || '').includes('"coderabbit":"file_limit"'),
    'add=' + r.calls.add + ' comments=' + r.calls.createComment + ' reason=' + ((r.comments[0]?.body || '').includes('"coderabbit":"file_limit"')));
}
{
  const r = await barrierCase({
    changedFiles: 1,
    stars: 5,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: looks good' }],
  });
  record('workflow-manual-required-does-not-block-required-kilo',
    r.err === null && r.calls.add > 0 && r.labelsAdded.flat().includes('ai-reviewed') &&
      r.calls.createComment === 1 && (r.comments[0]?.body || '').includes('"coderabbit":"manual_required"'),
    'add=' + r.calls.add + ' comments=' + r.calls.createComment + ' reason=' + ((r.comments[0]?.body || '').includes('"coderabbit":"manual_required"')));
}
{
  const r = await barrierCase({
    changedFiles: 1,
    stars: 100,
    reviews: [],
    checkRuns: [{ name: 'Kilo Code Review', status: 'in_progress', conclusion: null,
      app: { slug: 'kilo-code', id: 2193792 }, output: { title: '', summary: '', text: '' } }],
  });
  record('workflow-required-in-progress-is-pending',
    r.err === null && r.calls.add === 1 && r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('ai-reviewed') && r.calls.createComment === 1,
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
{
  const r = await barrierCase({ changedFiles: 107, stars: 100, reviews: [], checkRuns: [] });
  record('workflow-no-completed-review-source-is-unavailable',
    r.err === null && r.calls.add === 1 && r.labelsAdded.flat().includes('review:unavailable') &&
      !r.labelsAdded.flat().includes('review:pending') && r.calls.createComment === 1 &&
      (r.comments[0]?.body || '').includes('"coderabbit":"file_limit"'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
{
  const selfComment = { id: 71, body: '<!-- bot-review-labeler:status -->\nold', user: { type: 'Bot', login: 'github-actions[bot]' } };
  const r = await barrierCase({
    changedFiles: 1, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [selfComment],
  });
  record('workflow-status-comment-updates-own-marker-comment',
    r.err === null && r.calls.listComments > 0 && r.calls.updateComment === 1 && r.calls.createComment === 0 &&
      r.comments.length === 1 && r.comments[0].body.includes('<!-- bot-review-labeler:status -->') &&
      r.comments[0].body.includes('HEAD'),
    'list=' + r.calls.listComments + ' update=' + r.calls.updateComment + ' create=' + r.calls.createComment);
}
{
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { issue: { pull_request: {} }, comment: { user: { type: 'Bot', login: 'github-actions[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
  });
  record('workflow-action-comment-wake-is-rejected',
    r.err === null && r.calls.pullsGet === 0 && r.calls.add === 0 && r.calls.remove === 0,
    'pullsGet=' + r.calls.pullsGet + ' add=' + r.calls.add + ' remove=' + r.calls.remove);
}

// self-heal: head drift mid-wait-cleanup leaves partial state (guard aborts old-head job),
// then the new head's own event reconciles to a correct verdict — proving the declared
// pull_request_target:synchronize trigger self-heals the non-atomic per-label window.
{
  const partial = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' },
    headSha: 'HEAD', headShaAfter: 'HEAD2', switchAfterCall: 2,
    reviews: [{ ...COMMENTED, state: 'DISMISSED' }],
    issueLabels: ['ai-reviewed', 'review:approved', 'risk:high'],
    repoLabels: ['ai-reviewed', 'risk:low', 'review:approved', 'review:needs-work', 'review:pending', 'review:unavailable'],
  });
  const healed = await runWorkflow({
    eventName: 'pull_request_target',
    payload: { pull_request: { head: { sha: 'HEAD2' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' },
    headSha: 'HEAD2',
    reviews: [{ ...COMMENTED, commit_id: 'HEAD2', body: 'SUGGESTION: ok' }],
    issueLabels: ['review:approved', 'risk:high'],
    repoLabels: ['ai-reviewed', 'risk:low', 'review:approved', 'review:needs-work', 'review:pending', 'review:unavailable'],
    changedFiles: 1, stars: 100,
  });
  record('workflow-head-drift-partial-then-self-heals',
    partial.err === null && partial.labelsRemoved.includes('ai-reviewed') &&
      !partial.labelsRemoved.includes('risk:high') && partial.calls.add === 0 &&
      healed.err === null && healed.labelsAdded.flat().includes('ai-reviewed') &&
      healed.labelsRemoved.includes('risk:high') && healed.calls.createComment > 0,
    'partial removed=' + JSON.stringify(partial.labelsRemoved) + ' add=' + partial.calls.add +
      ' | healed added=' + JSON.stringify(healed.labelsAdded.flat()) + ' removed=' + JSON.stringify(healed.labelsRemoved));
}

// negative: a foreign Bot's comment carrying the marker must NOT be overwritten — the
// Action must create its own comment (author login gate), not update the foreign id.
// 修复后：create 轮会对自己新创建的评论做一次 URL 回填更新（uuid，非 foreign id）——
//   断言改为「恰 1 次 update 且 foreign 原文完好 + 自有评论被回填真实 #issuecomment- 链接」，
//   既守住「绝不覆写他人 marker 评论」原意，又接纳首轮自回填的新语义（update=1 非 foreign）。
{
  const foreign = { id: 77, body: '<!-- bot-review-labeler:status -->\nnot ours', user: { type: 'Bot', login: 'coderabbitai[bot]' } };
  const r = await barrierCase({
    changedFiles: 1, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [foreign],
  });
  record('workflow-foreign-bot-marker-comment-not-updated',
    r.err === null && r.calls.createComment === 1 && r.calls.updateComment === 1 &&
      foreign.body.includes('not ours') &&
      r.comments.some((c) => c.id !== foreign.id && c.user?.login === 'github-actions[bot]' && String(c.body).includes('#issuecomment-')),
    'update=' + r.calls.updateComment + ' create=' + r.calls.createComment + ' foreignIntact=' + foreign.body.includes('not ours'));
}

// boundary: exactly at threshold uses the plan's strict comparisons and must remain absent.
{
  const atMaxFiles = await barrierCase({ changedFiles: 100, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }] });
  const atMinStars = await barrierCase({ changedFiles: 1, stars: 10, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }] });
  record('workflow-threshold-boundaries-remain-absent',
    atMaxFiles.err === null && atMinStars.err === null &&
      !atMaxFiles.comments[0]?.body.includes('file_limit') &&
      !atMinStars.comments[0]?.body.includes('manual_required') &&
      atMaxFiles.comments[0]?.body.includes('**CodeRabbit**') &&
      (atMaxFiles.comments[0]?.body || '').includes('"coderabbit":"absent"') &&
      atMinStars.comments[0]?.body.includes('**CodeRabbit**') &&
      (atMinStars.comments[0]?.body || '').includes('"coderabbit":"absent"'),
    'max=' + JSON.stringify(atMaxFiles.comments[0]?.body) + ' min=' + JSON.stringify(atMinStars.comments[0]?.body));
}

// real newline-separated status comment body (not literal backslash-n) and latest attempt selection.
{
  const r = await barrierCase({ changedFiles: 107, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }] });
  const body = r.comments[0]?.body || '';
  const kiloOldFailed = { name: 'Kilo Code Review', status: 'completed', conclusion: 'failure', run_attempt: 1, app: { slug: 'kilo-code', id: 2193792 }, output: { title: 'CRITICAL: old', summary: '', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] };
  const kiloNewSuccess = { name: 'Kilo Code Review', status: 'completed', conclusion: 'success', run_attempt: 2, app: { slug: 'kilo-code', id: 2193792 }, output: { title: 'SUGGESTION: rerun', summary: '', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] };
  const rerun = await barrierCase({ reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }], checkRuns: [kiloOldFailed, kiloNewSuccess] });
  record('workflow-status-comment-uses-real-newlines-and-latest-attempt',
    r.err === null && body.includes('\n') && !body.includes('\\n') && body.split('\n').length >= 3 &&
      rerun.err === null && rerun.labelsAdded.flat().includes('ai-reviewed') && !rerun.labelsAdded.flat().includes('review:needs-work'),
    'newlines=' + body.split('\n').length + ' rerun=' + JSON.stringify(rerun.labelsAdded.flat()));
}

// 17. failed 终态必须放行 barrier 进入裁决分支，落 review:needs-work，而非永久 review:pending 死等。
//     契约：required bot 的 completed run conclusion='failure' 且本次运行无 active run → allReady=true
//     → 4.1 hasCheckFailure=true → 走 partialRating/hasCheckFailure 分支 → 'review:needs-work'。
//     期望值溯源：行为契约"触发域应放行"与"下游裁决推演 2（必需 bot 正文无评级时）"，
//     非抄录当前实现（当前实现错误地阻塞 barrier）。
{
  const r = await barrierCase({
    reviews: [],
    checkRuns: [{
      name: 'Kilo Code Review',
      status: 'completed',
      conclusion: 'failure',
      run_attempt: 1,
      app: { slug: 'kilo-code', id: 2193792 },
      output: { title: 'Review failed', summary: 'internal error', text: '' },
      pull_requests: [{ number: 8, head: { sha: 'HEAD' } }],
    }],
  });
  record('workflow-failed-required-run-enters-verdict-not-pending',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work') &&
      !r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:unavailable'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}

// 18. 观察项修正契约（approved 门收紧后更新）：可选 bot 的 in_progress 不阻塞 barrier 出裁决，
//     但其「未落定」（既非已评级也非确定性缺席）→ review:pending（诚实等待，非核准，退化语义）。
//     状态评论照旧如实显示 coderabbit: in_progress。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    checkRuns: [{
      name: 'CodeRabbit Review',
      status: 'in_progress',
      conclusion: null,
      app: { slug: 'coderabbitai', id: 347564 },
      output: { title: 'scanning', summary: '', text: '' },
    }],
  });
  record('workflow-optional-bot-inprogress-does-not-block-required-verdict',
    r.err === null && !r.labelsAdded.flat().includes('review:approved') &&
      r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:needs-work') &&
      (r.comments[0]?.body || '').includes('"coderabbit":"in_progress"'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()) +
      ' status=' + String(r.comments[0]?.body).split('\n').find((l) => l.includes('coderabbit')));
}

// 19. 重试窗口：可选 bot「旧 attempt 失败终态 + 新 attempt 在途」——barrier 已放行
//     （可选在途不阻塞），但旧失败证据必须仍在聚合中（回退取最新已 completed attempt），落
//     review:needs-work；状态评论照旧如实显示 coderabbit: in_progress。期望值溯源：PR 审查报告
//     按评审建议方案 (a) + 行为契约收紧语义，非抄录当前实现（当前实现以 latestRun 为唯一输入，在途时整条
//     丢弃旧失败证据，误落 review:approved）。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    checkRuns: [
      { name: 'CodeRabbit Review', status: 'completed', conclusion: 'failure', run_attempt: 1,
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review failed', summary: 'internal error', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
      { name: 'CodeRabbit Review', status: 'in_progress', conclusion: null, run_attempt: 2,
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'scanning', summary: '', text: '' } },
    ],
  });
  record('workflow-optional-bot-retry-window-preserves-failure-evidence',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work') &&
      !r.labelsAdded.flat().includes('review:approved') &&
      !r.labelsAdded.flat().includes('review:pending') &&
      (r.comments[0]?.body || '').includes('"coderabbit":"in_progress"'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()) +
      ' status=' + String(r.comments[0]?.body).split('\n').find((l) => l.includes('coderabbit')));
}

// 19.5 listForRef 未显式传 filter:'all' 时，GitHub 官方默认 filter=latest
//     仅返回每个 name 的最新 attempt——重试窗口（旧 attempt 失败终态 + 新 attempt 在途）的旧失败
//     证据在 API 层就不可见，栅栏聚合（run_attempt 排序 / latestCompletedRun 回退两处）
//     全部以"旧 attempt 可见"为前提，故旧失败被静默丢弃、当轮可误落 review:approved。
//     期望值溯源：listForRef 触发域 + 官方 REST 文档口径（桩按默认 latest 折叠，只回新 in_progress），
//     非抄录当前实现。本用例须真红：未传 filter 时旧失败终态丢失 → 断言 needs-work 在场即红。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    checkRuns: [
      { name: 'CodeRabbit Review', status: 'completed', conclusion: 'failure', run_attempt: 1,
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review failed', summary: 'internal error', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
      { name: 'CodeRabbit Review', status: 'in_progress', conclusion: null, run_attempt: 2,
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'scanning', summary: '', text: '' } },
    ],
  });
  record('workflow-listforref-filter-all-preserves-retry-window',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work') &&
      !r.labelsAdded.flat().includes('review:approved') &&
      (r.comments[0]?.body || '').includes('"coderabbit":"in_progress"'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()) +
      ' status=' + String(r.comments[0]?.body).split('\n').find((l) => l.includes('coderabbit')));
}

// 19.6 同名检查重试真实形态（无 run_attempt、携真实 id/started_at/completed_at，失败在前成功在后）：
//     经 listForRef filter:'all' 两条均可见；实现的 completed_at/started_at 时间兜底排序取最新
//     completed 证据——最终标签走 success 路径（无 needs-work）。既有夹具 19/19.5 全部携 run_attempt，
//     本夹具补实证缺口（期望值溯源：GitHub 重跑场景 completed run 真实形态 + 实现时间兜底，非抄录断言）。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    checkRuns: [
      { name: 'CodeRabbit Review', status: 'completed', conclusion: 'failure',
        id: 9001, started_at: '2026-12-08T10:00:00Z', completed_at: '2026-12-08T10:02:00Z',
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review failed', summary: 'internal error', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
      { name: 'CodeRabbit Review', status: 'completed', conclusion: 'success',
        id: 9002, started_at: '2026-12-08T10:05:00Z', completed_at: '2026-12-08T10:07:00Z',
        app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review complete', summary: 'SUGGESTION: ok', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
    ],
  });
  record('workflow-same-name-retry-without-run-attempt-uses-time-order',
    r.err === null &&
      r.labelsAdded.flat().includes('ai-reviewed') &&
      !r.labelsAdded.flat().includes('review:needs-work'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}

// 19.7 同一对重试记录双向回放（T05）：事实不变而数组顺序交换（失败在前/成功在前），
//   最终标签集必须逐字相等——排序若靠输入序而非时间字段兜底，此处即暴露；应有（ai-reviewed）
//   与不应有（review:needs-work）按 19.6 同口径核对——**不引入 pending/unavailable 缺席断言**：
//   同形态真实运行输出标签含 review:pending（栅栏等待态，生产契约正交形态），集合等式本身
//   已钉死其余成员。
{
  const runsFailureFirst = [
    { name: 'CodeRabbit Review', status: 'completed', conclusion: 'failure',
      id: 9001, started_at: '2026-12-08T10:00:00Z', completed_at: '2026-12-08T10:02:00Z',
      app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review failed', summary: 'internal error', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
    { name: 'CodeRabbit Review', status: 'completed', conclusion: 'success',
      id: 9002, started_at: '2026-12-08T10:05:00Z', completed_at: '2026-12-08T10:07:00Z',
      app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'Review complete', summary: 'SUGGESTION: ok', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] },
  ];
  const a = await barrierCase({ reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }], checkRuns: runsFailureFirst });
  const b = await barrierCase({ reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }], checkRuns: [...runsFailureFirst].reverse() });
  const labelsA = JSON.stringify(a.labelsAdded.flat().slice().sort());
  const labelsB = JSON.stringify(b.labelsAdded.flat().slice().sort());
  record('workflow-same-name-retry-order-invariant-labels',
    a.err === null && b.err === null && labelsA === labelsB
      && labelsA.includes('"ai-reviewed"') && !labelsA.includes('review:needs-work'),
    'A=' + labelsA + ' B=' + labelsB);
}

// 20. 退化组合（C-B 翻转）：EXPECTED_BOTS 仅含可选 bot 且其在途——requiredKeys 为空，
//     夹具无可解析评级 → 落 no-rating 显式态（零裁决标签），不得 pending（无必需 bot 可等），
//     不得 unavailable（in_progress 非 unavailable 语义）。期望值溯源：退化组合行为契约 + C-B。
//     用例名保留 `fallback` 语义锚（旧 `needs-work` 后缀为 C-B 翻转前残留，断言体为准）。
{
  const r = await barrierCase({
    expectedBots: 'coderabbit',
    reviews: [],
    checkRuns: [{
      name: 'CodeRabbit Review', status: 'in_progress', conclusion: null,
      app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'scanning', summary: '', text: '' },
    }],
  });
  record('workflow-optional-only-expected-bots-fallback-no-rating',
    r.err === null && !r.labelsAdded.flat().includes('review:approved') &&
      !r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:unavailable') &&
      !r.labelsAdded.flat().includes('review:needs-work') &&
      (r.comments[0]?.body || '').includes('"coderabbit":"in_progress"') &&
      (r.comments[0]?.body || '').includes('"verdict":"no-rating"'),
    'add=' + r.calls.add + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}

// D8b 跨轮累积（CI 引擎解耦后）：YAML script 块提取器已移除（逻辑迁至本地 .mjs），原「job-level 注释
// 不得截断 jobEnd / 提取找得到 script 块」夹具语义失效。改判为等价的"提取/装配结构完整性"三锚：
//   ① 双 job 边界在场（resolve-pr / sync-labels 各独立 job 键，撤销合并单 job 的结构后果）；
//   ② 两 job 各 checkout 先于 run: node（脚本本体检出先于执行）；
//   ③ 从 .mjs 提取出合法 run() 脚本体（addLabels/removeLabel 在场，错提取即 fail-loud）。
{
  const hasResolveJob = /^\s{0,4}resolve-pr:\s*$/m.test(wfText);
  const hasSyncJob = /^\s{0,4}sync-labels:\s*$/m.test(wfText);
  record('workflow-f3-dual-job-boundaries-preserved', hasResolveJob && hasSyncJob,
    'resolve=' + hasResolveJob + ' sync=' + hasSyncJob);
  const coCount = (wfText.match(/uses: actions\/checkout@/g) || []).length;
  const runCount = (wfText.match(/run:\s*node \.github\/scripts\/bot-review-labeler\.mjs/g) || []).length;
  record('workflow-f3-checkout-precedes-node-run',
    coCount === 2 && runCount === 2 &&
      wfText.indexOf('uses: actions/checkout@') < wfText.indexOf('run: node .github/scripts/bot-review-labeler.mjs'),
    'checkout=' + coCount + ' nodeRun=' + runCount);
  let extractOk = true;
  let extractDetail = '';
  try { extractSyncLabelsScript(text); } catch (e) { extractOk = false; extractDetail = String(e.message).split('\n')[0]; }
  record('workflow-mjs-run-body-extractable', extractOk, extractDetail);
}
// 变异源（new Function）构造期 SyntaxError 必须归并为逐例 err，绝不裸穿终止套件。
// 期望值溯源：状态门契约。断言比对异常类型（instanceof SyntaxError），而非在 err.message 里
//   找 "SyntaxError" 类名（Function Constructor 抛的 message 只含 "Unexpected token"，类名在 err.name）。
{
  const broken = "const x = ;\n github.rest.issues.addLabels(\n github.rest.issues.removeLabel(";
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
    scriptSrc: broken,
  });
  record('workflow-new-function-syntax-error-surfaces-as-case-err',
    r.err !== null && r.err instanceof SyntaxError,
    'err=' + (r.err ? String(r.err.name) + ': ' + String(r.err.message).split('\n')[0] : 'null'));
}

// --- 突变验证：删除 actor 门后 harness 必须捕获（证明夹具对 gate-removal 敏感，非文本断言）---
{
  // 从提取文本中移除 pull_request_review actor 门（actor 门）的裁决面条件（gate-removal 变异）。
  const actorGate = "context.payload.review?.user?.type !== 'Bot'\n  && !REVIEW_ADJUDICATION_ACTIONS.has(context.payload.action)";
  if (!text.includes(actorGate)) { check('workflow-actor-gate-present-for-mutation', false, 'actor gate 未在场'); }
  else {
    // 突变体：actor 门条件恒假（等价于删除门）。human actor 事件将不再早退，深入求值并写标签。
    //   提取失败不再使进程崩溃：捕获为 loud FAIL 证据，突变用例仍产出逐例上报。
    try {
      const src = mutateOrThrow(extractSyncLabelsScript(text),
        "context.payload.review?.user?.type !== 'Bot'\n  && !REVIEW_ADJUDICATION_ACTIONS.has(context.payload.action)",
        "false");
      const r = await runWorkflow({
        eventName: 'pull_request_review',
        payload: { review: { user: { type: 'User' } }, pull_request: { head: { sha: 'HEAD' } } },
        env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
        headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
        scriptSrc: src,
      });
      // 契约（突变验证 + C-B 翻转）：human actor 在 actor 门被移除后，脚本不再早退——
      //   它会把 human 当作合法 actor 继续求值（夹具无可解析评级 → 状态评论 verdict=no-rating 落盘）。
      //   若夹具对 mutation 不敏感（零 API 调用），则 harness 失效（假绿风险）。
      record('workflow-harness-catches-actor-gate-removal',
        r.err === null && r.calls.pullsGet > 0 && r.calls.createComment > 0,
        'pullsGet=' + r.calls.pullsGet + ' createComment=' + r.calls.createComment + ' err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null'));
    } catch (e) {
      record('workflow-harness-catches-actor-gate-removal', false,
        'extract/mutation failed: ' + String(e && e.message).split('\n')[0]);
    }
  }
}

// ================================================================
// D 系列契约（确定形态：表格 + 证据链接 + 进度表 + BOT-METADATA 六键）。
// 期望值溯源：确定契约，非抄录当前实现。
// D1 表格形态 + 机读枚举共存：表格行 **CodeRabbit** 与 metadata bots 并存。
{
  const r = await barrierCase({ changedFiles: 107, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }] });
  record('workflow-status-comment-table-and-machine-enumeration',
    r.err === null && r.calls.createComment === 1 &&
      r.comments[0]?.body.includes('**CodeRabbit**') &&
      r.comments[0]?.body.includes('跳过审查') &&
      (r.comments[0]?.body || '').includes('"bots":{"coderabbit":"file_limit"'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' head=' + String(r.comments[0]?.body).split('\n')[1]);
}
// D2 逐条命令契约（人类裁决形态）：2 条同 review id 受信内联 + 1 条无主 + 1 条人类内联 →
//   逐条两行 `pulls/comments/<id>` 命令（人类/无主不入），按 created_at 升序，标题计数头
//   `[N 条需改 · M 条建议]`，每行尾 `# path:line · severity` 注释；兜底全量命令缺席。
{
  const pullComments = [
    { id: 1, pull_request_review_id: 551, commit_id: 'HEAD', path: 'a.js', line: 10, body: 'Minor: n', created_at: '2026-10-18T10:00:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } },
    { id: 2, pull_request_review_id: 551, commit_id: 'HEAD', path: 'b.js', line: 20, body: 'Major: m', created_at: '2026-10-18T10:01:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } },
    { id: 3, pull_request_review_id: null, commit_id: 'HEAD', path: 'c.js', line: 30, body: 'Minor: q', created_at: '2026-10-18T10:02:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } },
    { id: 4, pull_request_review_id: 551, commit_id: 'HEAD', path: 'd.js', line: 40, body: 'Minor: r', created_at: '2026-10-18T10:03:00Z', user: { type: 'User', login: 'human' } },
  ];
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, id: 551, body: 'SUGGESTION: ok' }],
    pullComments,
  });
  const body = r.comments[0]?.body || '';
  record('workflow-inline-per-comment-commands',
    r.err === null && r.calls.pullsListComments > 0 &&
      body.includes('本次运行内联评论抓取 [1 条需改 · 1 条建议]') &&
      body.includes('gh api repos/o/r/pulls/comments/1 --jq') &&
      body.includes('gh api repos/o/r/pulls/comments/2 --jq') &&
      !body.includes('pulls/comments/3') && !body.includes('pulls/comments/4') &&
      body.indexOf('pulls/comments/1') < body.indexOf('pulls/comments/2') &&
      body.includes('# a.js:10 · Minor') && body.includes('# b.js:20 · Major') &&
      !body.includes('select(.user.login =='),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' cmds=' + (body.match(/pulls\/comments\//g) || []).length);
}
// D2b 无受信 head review 内联 → 命中计数头 [0 条需改 · 0 条建议] + 提示行 + login 白名单兜底全量命令
//   （真·兜底面：兜底命令必含 select(.user.login 白名单，防退化全量无过滤）。
{
  const r = await barrierCase({ reviews: [{ ...COMMENTED, id: 552, body: 'SUGGESTION: ok' }], pullComments: [] });
  const body = r.comments[0]?.body || '';
  const bashBlock = (body.split('```bash')[1] || '').split('```')[0] || '';
  record('workflow-inline-zero-hit-fallback-command-present',
    r.err === null && body.includes('# 本次运行无可归属受信内联评论') &&
      body.includes('[0 条需改 · 0 条建议]') &&
      bashBlock.includes('select(.user.login ==') &&
      !bashBlock.includes('$') && !bashBlock.includes('`'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' fallback=' + bashBlock.includes('select(.user.login =='));
}
// D2c 归属键契约（实测修正）：评论级 commit_id 是异步重锚的不稳面——评论 commit_id 设为非 head
//   值（'OLD'）但 pull_request_review_id 命中 headReviews（id=552，commit_id=HEAD）→ 仍归属成功。
//   旧实现按评论 c.commit_id===currentHeadSha 过滤会丢弃它（红）；证明边界是 review id 非评论 commit_id。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, id: 552, body: 'SUGGESTION: ok' }],
    pullComments: [{ id: 20, pull_request_review_id: 552, commit_id: 'OLD', path: 'z.js', line: 1, body: 'Major: x', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } }],
  });
  const body = r.comments[0]?.body || '';
  record('workflow-inline-attribution-by-review-id-not-comment-commit-id',
    r.err === null && body.includes('pulls/comments/20') &&
      body.includes('z.js:1'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' hasCmd=' + body.includes('pulls/comments/20'));
}
// D2d 跨轮排除契约：评论所属 review id 不在 headReviews（前一处理轮 review id=999，本次运行 headReviews=552）
//   → 不入逐条命令——旧实现按评论级 commit_id 重锚纳入会产生串轮泄漏。期望值由行为契约推导。
{
  const r = await barrierCase({
    reviews: [{ ...COMMENTED, id: 552, body: 'SUGGESTION: ok' }],
    pullComments: [{ id: 30, pull_request_review_id: 999, commit_id: 'HEAD', path: 'z.js', line: 1, body: 'Minor: y', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } }],
  });
  const body = r.comments[0]?.body || '';
  record('workflow-inline-excludes-stale-review-id',
    r.err === null && !body.includes('pulls/comments/30'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' leaked=' + body.includes('pulls/comments/30'));
}
// 真实 markdown body 形态（severity 词非行首）——计数头与逐行注释必须同口径：
//   emoji/加粗前缀 + `severity: Major` 的 body → 计数头 [1 条需改 · 0 条建议]、行注 `· Major`，
//   同屏一致（旧 countOf 行首锚定实现下计数头恒 0 → 必红）。
{
  const pullComments = [
    { id: 60, pull_request_review_id: 551, commit_id: 'HEAD', path: 'e.js', line: 5, body: '🤖 **Possible Issue** — severity: Major', created_at: '2026-10-18T10:00:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } },
  ];
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, id: 551, body: 'SUGGESTION: ok' }],
    pullComments,
  });
  const body = r.comments[0]?.body || '';
  record('workflow-inline-count-head-matches-line-note-on-markdown-body',
    r.err === null && body.includes('[1 条需改 · 0 条建议]') &&
      body.includes('# e.js:5 · Major') &&
      body.indexOf('1 条需改') < body.indexOf('# e.js:5 · Major'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' head=' + body.includes('[1 条需改 · 0 条建议]') + ' note=' + body.includes('# e.js:5 · Major'));
}
// 未信 `c.path` 净化契约——评论 path 含换行与反引号（不可信 API 数据）
//   不得突破 `# ` 行注释或 ```bash 围栏：逐条命令行的 `# path:line · severity` 注释段必须单行、
//   零反引号；命令本体（gh api …）不受影响。未净化实现下 path 注入 `\n\`\`\`\ngh api evil` 形态
//   会闭合围栏并注入伪命令 → 必红。
{
  const hostilePath = 'pkg/a.js\n```\ngh api evil-endpoint';
  const pullComments = [
    { id: 70, pull_request_review_id: 551, commit_id: 'HEAD', path: hostilePath, line: 9, body: 'Major: m', created_at: '2026-10-18T10:00:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } },
  ];
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, id: 551, body: 'SUGGESTION: ok' }],
    pullComments,
  });
  const body = r.comments[0]?.body || '';
  // 安全形态判据（而非字符串缺席）：净化后 hostile 内容作为普通路径文本在场也**不可突破**。
  //   基线说明：状态评论含两处围栏——「本评论链接」节 1 开 1 闭 + 内联 bash 块 1 开 1 闭，
  //   故 fence 恒等于 4；未净化实现 path 内的 ``` 会多贡献 2 段 → fence=6。
  //   附加判据：gh api 命令行恰 1 条（无围栏外伪命令）、指向真实评论 id 端点、
  //   注释段单行（evil 折叠进行内）。未净化实现 fence=6 + 伪命令落围栏外 → 必红。
  const fenceCount = (body.match(/```/g) || []).length;
  const ghLines = body.split('\n').filter((l) => l.trim().startsWith('gh api'));
  record('workflow-inline-path-sanitized-in-comment',
    r.err === null && fenceCount === 4 && ghLines.length === 1 &&
      ghLines[0].includes('pulls/comments/70') && ghLines[0].includes('# pkg/a.jsgh api evil-endpoint:9'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' fence=' + fenceCount + ' gh=' + ghLines.length);
}
// D3 首轮即收敛：create 轮立即用 createComment 返回的 html_url 重渲染并 updateComment 回填
//   （不再依赖第二轮 update 才修正——首轮评论即携带真实 #issuecomment-… 链接）。
{
  const created = await barrierCase({ reviews: [{ ...COMMENTED, id: 553, body: 'SUGGESTION: ok' }], pullComments: [] });
  const body1 = created.comments[0]?.body || '';
  const updated = await barrierCase({
    reviews: [{ ...COMMENTED, id: 553, body: 'SUGGESTION: ok' }],
    comments: created.comments.slice(),
    pullComments: [],
  });
  const body2 = updated.comments[0]?.body || '';
  record('workflow-self-url-converges-on-first-create',
    created.err === null && created.calls.createComment === 1 && created.calls.updateComment === 1 &&
      body1.includes('issuecomment-') &&
      body1.includes('"comment_url":"https://github.com/o/r/pull/8#issuecomment-') &&
      !body1.includes('https://github.com/o/r/pull/8\n') &&
      updated.err === null && updated.calls.updateComment === 1 &&
      body2.includes('"comment_url":"https://github.com/o/r/pull/8#issuecomment-'),
    'create=' + created.calls.createComment + ' update1=' + created.calls.updateComment + ' update2=' + updated.calls.updateComment + ' urlRound1=' + body1.includes('issuecomment-'));
}
// D4 BOT-METADATA 六键：JSON.parse 往返 + schema（head/verdict/risk_score/bots/evidence/links/autofill/comment_url）。
{
  const r = await barrierCase({ changedFiles: 1, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }, { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' }, body: 'Merge Readiness: Ready' }], pullComments: [] });
  const body = r.comments[0]?.body || '';
  const m = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = m ? JSON.parse(m[1]) : null; } catch { meta = null; }
  record('workflow-bot-metadata-json-roundtrip',
    r.err === null && m !== null && meta !== null &&
      typeof meta.head === 'string' && meta.head === 'HEAD' &&
      ['complete', 'risk', 'partial', 'pending', 'unavailable'].includes(meta.verdict) &&
      ('risk_score' in meta) &&
      meta.bots && meta.bots.coderabbit === 'completed' && meta.bots.kilocode === 'completed' &&
      meta.evidence && ('links' in meta) && ('autofill' in meta) &&
      ('comment_url' in meta),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' meta=' + JSON.stringify(meta));
}
// D5 转义对抗：html_url 含 --> 与 < 时注释不早终止、JSON 仍可解析。
{
  const hostile = { id: 71, body: '<!-- bot-review-labeler:status -->\nold', html_url: 'https://x/pull/8#issuecomment-71--><script>', user: { type: 'Bot', login: 'github-actions[bot]' } };
  const r = await barrierCase({ reviews: [{ ...COMMENTED, id: 555, body: 'SUGGESTION: ok' }], comments: [hostile], pullComments: [] });
  const body = r.comments[0]?.body || '';
  const tail = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = tail ? JSON.parse(tail[1]) : null; } catch { meta = null; }
  record('workflow-bot-metadata-escapes-html-comment-terminator',
    r.err === null && tail !== null && meta !== null && meta.comment_url === 'https://x/pull/8#issuecomment-71--><script>',
    'tails=' + (body.match(/<!-- BOT-METADATA/g) || []).length + ' meta=' + JSON.stringify(meta));
}
// D6 采集抛错 fail-safe：listComments 拒绝 → 降级行在场、标签照写、无 err 逃逸。
//   桩须是「被 paginate 调用时才返回 rejected Promise」的 async 函数，而非立即执行的 IIFE：
//   `(async()=>{throw})() || fn` 会在求值实参时把 Promise 对象（非函数）传给 paginate → paginate 内
//   `fn(params)` 抛 TypeError（非 API 拒绝）且被弃的 rejected Promise 触发 unhandled rejection（实测崩全链）。
{
  const broken = mutateOrThrow(extractSyncLabelsScript(text),
    'github.rest.pulls.listComments',
    'async () => { throw new Error("boom"); }');
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
    scriptSrc: broken,
  });
  record('workflow-inline-fetch-failure-degrades-not-blocks',
    r.err === null &&
      (r.comments[0]?.body || '').includes('内联评论采集失败') &&
      r.logs.some((l) => l.includes('boom')),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' add=' + r.calls.add +
      ' degraded=' + (r.comments[0]?.body || '').includes('内联评论采集失败') +
      ' boomCaught=' + r.logs.some((l) => l.includes('boom')));
}
// D6b 定位降级 fail-safe：issues.listComments（writeStatusComment 内）拒绝 → 本次运行跳过状态评论
//   （不 create 不 update、无 err 逃逸），标签照写、主链路不崩；下次事件重试自愈。
//   桩同为「被 paginate 调用才 reject 的 async 函数」；降级语义区别于 D6——D6 是内联采集（展示面
//   降级行仍写入），本用例是 ownComment 定位（直接跳过评论写，不 duplicate marker 评论）。
{
  const broken = mutateOrThrow(extractSyncLabelsScript(text),
    'github.rest.issues.listComments',
    'async () => { throw new Error("lookup-boom"); }');
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', reviews: [COMMENTED], checkRuns: [],
    scriptSrc: broken,
  });
  record('workflow-own-comment-lookup-failure-skips-not-crashes',
    r.err === null && r.calls.createComment === 0 && r.calls.updateComment === 0 &&
      r.logs.some((l) => l.includes('lookup-boom')),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' add=' + r.calls.add +
      ' create=' + r.calls.createComment + ' update=' + r.calls.updateComment +
      ' lookupCaught=' + r.logs.some((l) => l.includes('lookup-boom')));
}
// D7 评分管道零消费：变体验证——把已采集内联评论正文回流评分管道的篡改体必须被捕获。
//   口径：reviews 补 review 556 的受信 head review（'Merge Risk: Low'）使内联条目真实归属采集；
//   干净实现内联只进展示面（逐条命令）、零回流评分 → head 评级 'Merge Risk: Low' 走核准门；
//   篡改体在评分聚合行把实采内联评论正文（含攻击串，来自夹具 pullComments 数据而非 needle 常量拼接）
//   拼入 codeRabbitText → 拉爆评级被捕获。篡改点与实现 needle（:739 行）逐字同步。
{
  const ATTACK = 'Merge Readiness band: Blocked';
  // 夹具侧防求值：\${ 转义写入篡改串，仅在被执行脚本内展开。
  // 事实修正（Fact Supremacy，2026-12-11 Act 期）：分级面收口后评级只信任 head 绑定聚合
  //   （crScoreHeadBound/kiloScoreHeadBound），旧聚合面 codeRabbitText 仅诊断——变异锚同步
  //   迁移到 codeRabbitHeadText 聚合行，D7「内联正文永不进评分」的判别语义才能落在信任面上。
  const tampered = mutateOrThrow(extractSyncLabelsScript(text),
    'codeRabbitHeadText += `\\n${textBlob}`;',
    'codeRabbitHeadText += `\\n${textBlob}` + (await github.paginate(github.rest.pulls.listComments, { owner: context.repo.owner, repo: context.repo.repo, pull_number: prNumber, per_page: 100 })).map((c) => c.body || "").join("\\n");');
  // 4.1 提取循环以 targetRuns 为输入（无 completed run 时循环体不执行、篡改行不运行）——
  //   夹具须携 coderabbit completed check run 使篡改行真实执行（夹具保真：攻击面在最短路径上可观测）。
  const crRun = { name: 'CodeRabbit Review', status: 'completed', conclusion: 'success', run_attempt: 1,
    app: { slug: 'coderabbitai', id: 347564 }, output: { title: '', summary: '', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] };
  const common = {
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' },
    headSha: 'HEAD',
    // 受信 head review 556：'Merge Risk: Low' 入 head 评级；内联评论经 pull_request_review_id=556 归属。
    reviews: [{ ...COMMENTED, commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' }, id: 556, body: 'Merge Risk: Low' }, { ...COMMENTED, body: 'SUGGESTION: ok' }],
    checkRuns: [crRun],
    pullComments: [{ id: 9, pull_request_review_id: 556, path: 'x.js', line: 1, body: ATTACK, user: { type: 'Bot', login: 'coderabbitai[bot]' } }],
  };
  const r = await runWorkflow({ ...common, scriptSrc: tampered });
  const clean = await runWorkflow(common);
  // 干净侧先行断言：状态评论实际采集了该内联条目（D2 同型用法——逐条命令行在场）。
  const cleanCollectedInline = (clean.comments[0]?.body || '').includes('gh api repos/o/r/pulls/comments/9 --jq');
  record('workflow-inline-bodies-never-feed-scoring',
    clean.err === null && cleanCollectedInline &&
      clean.labelsAdded.flat().includes('review:approved') &&
      clean.labelsAdded.flat().includes('review:needs-work') === false &&
      r.labelsAdded.flat().includes('review:approved') === false &&
      r.labelsAdded.flat().includes('review:needs-work') === true,
    'tampered=' + JSON.stringify(r.labelsAdded.flat()) + ' clean=' + JSON.stringify(clean.labelsAdded.flat()) +
      ' collected=' + cleanCollectedInline +
      ' err=' + ((r.err || clean.err) ? String((r.err || clean.err).message).split('\n')[0] : 'null'));
}
// D8 进度表三态：auto-fill sentinel 标记 head 匹配 → 已更新（teal）；不匹配 → 已生成_但head过期（purp）；无标记 → 未生成（blueviolet）。
//   夹具 sha 用 40-hex 形态（实现侧标记正则锚 [0-9a-f]{40}）。
{
  const SHA40 = 'a5bc8f3dd2c5f1c985ef4b0f835a6e04b77218e1';
  const SYNC = '<!-- auto-fill-pr: synced head=';
  const syncedBody = 'PR 标题与描述由 auto-fill 维护。\n' + SYNC + SHA40 + ' -->';
  const staleBody = 'PR 标题与描述由 auto-fill 维护。\n' + SYNC + '0000000000000000000000000000000000000000 -->';
  const rSync = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA40 } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA40, headBranchRef: 'feature-branch',
    reviews: [{ ...COMMENTED, commit_id: SHA40, body: 'SUGGESTION: ok' }], pullComments: [], prBody: syncedBody,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: `https://github.com/o/r/actions/runs/42` }],
    autofillRunRecord: { id: 42, path: '.github/workflows/auto-fill-pr.yml', event: 'pull_request_target', conclusion: 'success', head_branch: 'feature-branch', pull_requests: [{ number: 8, head: { sha: SHA40 } }] },
  });
  const rStale = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA40 } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA40,
    reviews: [{ ...COMMENTED, commit_id: SHA40, body: 'SUGGESTION: ok' }], pullComments: [], prBody: staleBody,
  });
  const rNone = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA40 } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA40,
    reviews: [{ ...COMMENTED, commit_id: SHA40, body: 'SUGGESTION: ok' }], pullComments: [], prBody: '',
  });
  record('workflow-autofill-progress-table-three-states',
    rSync.err === null && rStale.err === null && rNone.err === null &&
      (rSync.comments[0]?.body || '').includes('已更新') &&
      (rStale.comments[0]?.body || '').includes('已生成_但head过期') &&
      (rNone.comments[0]?.body || '').includes('未生成') &&
      (rSync.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"') &&
      (rStale.comments[0]?.body || '').includes('"title":"stale"') &&
      (rNone.comments[0]?.body || '').includes('"title":"absent"'),
    'sync=' + (rSync.comments[0]?.body || '').includes('已更新') + ' stale=' + (rStale.comments[0]?.body || '').includes('已生成_但head过期') + ' none=' + (rNone.comments[0]?.body || '').includes('未生成') +
      ' err=' + (rSync.err ? String(rSync.err.message).split('\n')[0] : 'null'));
}
// sentinel 迁至 bot 自有评论——首行 generated 标记的评论优先于 PR body 参与判态
//   （PR body 无 sentinel 仍判 synced）；未标记评论（如状态评论自身）不得劫持解析（回落 body → absent）。
{
  const SHA40 = 'a5bc8f3dd2c5f1c985ef4b0f835a6e04b77218e1';
  const MARK = '<!-- auto-fill-pr: generated -->';
  const rComment = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA40 } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA40, headBranchRef: 'feature-branch',
    reviews: [{ ...COMMENTED, commit_id: SHA40, body: 'SUGGESTION: ok' }], pullComments: [],
    prBody: '正文无 sentinel。',
    comments: [{ id: 901, body: MARK + '\n\nPR 描述（bot 评论承载）。\n<!-- auto-fill-pr: synced head=' + SHA40 + ' -->' }],
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: 'https://github.com/o/r/actions/runs/44' }],
    autofillRunRecord: { id: 44, path: '.github/workflows/auto-fill-pr.yml', event: 'pull_request_target', conclusion: 'success', pull_requests: [{ number: 8, head: { sha: SHA40 } }] },
  });
  // 对照：未标记评论不劫持 sentinel 解析 → 回落 body（无 sentinel）→ absent。
  const rUnmarked = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA40 } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA40, headBranchRef: 'feature-branch',
    reviews: [{ ...COMMENTED, commit_id: SHA40, body: 'SUGGESTION: ok' }], pullComments: [],
    prBody: '正文无 sentinel。',
    comments: [{ id: 902, body: '状态评论正文，无标记。' }],
  });
  record('workflow-autofill-sentinel-reads-bot-comment',
    rComment.err === null &&
      (rComment.comments || []).some((c) => String(c.body || '').includes('"autofill":{"title":"synced","body":"synced"')) &&
      rUnmarked.err === null &&
      (rUnmarked.comments || []).some((c) => String(c.body || '').includes('"title":"absent"')),
    'commentStates=' + (rComment.comments || []).map((c) => { const m = /"autofill":\{"title":"(\w+)"/.exec(String(c.body || '')); return m ? m[1] : 'n/a'; }).join('|') +
      ' err=' + (rComment.err ? String(rComment.err.message).split('\n')[0] : 'null'));
}
// D8b 跨轮累积：PR body 带两条旧 sentinel（模拟 auto-fill 多轮追加未清理）→
//   labeler 须取末次（最新）标记判态，first-match 取最旧会导致恒 stale 误判。
{
  const SHA_A = 'a5bc8f3dd2c5f1c985ef4b0f835a6e04b77218e1';
  const SHA_B = 'b7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9';
  const SHA_C = 'c8d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0';
  const accumulated = [
    'PR 标题与描述由 auto-fill 维护。',
    '<!-- auto-fill-pr: synced head=' + SHA_A + ' -->',
    '',
    '其他正文',
    '<!-- auto-fill-pr: synced head=' + SHA_B + ' -->',
  ].join('\n');
  const r = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA_B } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA_B, headBranchRef: 'feature-branch',
    reviews: [{ ...COMMENTED, commit_id: SHA_B, body: 'SUGGESTION: ok' }], pullComments: [], prBody: accumulated,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: `https://github.com/o/r/actions/runs/43` }],
    autofillRunRecord: { id: 43, path: '.github/workflows/auto-fill-pr.yml', event: 'pull_request_target', conclusion: 'success', head_branch: 'feature-branch', pull_requests: [{ number: 8, head: { sha: SHA_B } }] },
  });
  record('workflow-autofill-accumulated-sentinels-resolve-latest',
    r.err === null &&
      (r.comments[0]?.body || '').includes('已更新') &&
      (r.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"'),
    'resolved=' + (r.comments[0]?.body || '').includes('已更新') +
      ' err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null'));
  // SHA_C 不等于末次 SHA_B → 判 stale（而非最旧 SHA_A 的比对结果——二者同为 stale，故以 synced 判定为主锚）。
  const rStale = await runWorkflow({
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA_C } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA_C,
    reviews: [{ ...COMMENTED, commit_id: SHA_C, body: 'SUGGESTION: ok' }], pullComments: [], prBody: accumulated,
    autofillRuns: [{ head_sha: SHA_B, conclusion: 'success', name: 'auto-fill-pr' }],
  });
  record('workflow-autofill-accumulated-sentinels-stale-when-mismatch',
    rStale.err === null && (rStale.comments[0]?.body || '').includes('已生成_但head过期'),
    'resolved=' + (rStale.comments[0]?.body || '').includes('已生成_但head过期') +
      ' err=' + (rStale.err ? String(rStale.err.message).split('\n')[0] : 'null'));
}
// D8c synced 可信源（终局契约）：佐证 = auto-fill 落在 currentHeadSha 上的
//   commit status（context=auto-fill-pr, state=success）——SHA 键不可伪造；且按 status.target_url
//   解出运行 ID 回查 getWorkflowRun 权威记录，核验 run 本体身份（path 文件部分=event=conclusion，
//   path 允许带 @ref 后缀）与 head 关联（pull_requests[] 的 number+head.sha 与当前轮一致）。
//   无 status / status 无 run 标识 / run 本体不匹配 / head 关联不中（含 pull_requests 空数组）→ stale。
{
  const SHA = 'd9e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1';
  const prBody = 'PR 标题与描述由 auto-fill 维护。\n<!-- auto-fill-pr: synced head=' + SHA + ' -->';
  const RUN_ID = 424242;
  const RUN_URL = `https://github.com/o/r/actions/runs/${RUN_ID}`;
  const base = {
    eventName: 'pull_request_target', payload: { pull_request: { head: { sha: SHA } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'coderabbit,kilocode' }, headSha: SHA,
    reviews: [{ ...COMMENTED, commit_id: SHA, body: 'SUGGESTION: ok' }], pullComments: [], prBody,
  };
  const okRun = {
    id: RUN_ID, path: '.github/workflows/auto-fill-pr.yml', event: 'pull_request_target',
    conclusion: 'success', head_branch: 'feature-branch',
    pull_requests: [{ number: 8, head: { sha: SHA } }],
  };
  const uncorroborated = await runWorkflow(base);
  const otherRun = { ...okRun, id: RUN_ID + 1, pull_requests: [{ number: 9, head: { sha: SHA } }] };
  // E-1 返工（PR-Review Important）：夹具形态必须模拟生产当前写入格式——写入端
  //   auto-fill-pr.mjs 佐证 description 已升级为 `#N base <ref> head <sha>`（base 段在
  //   head 之前）。他 PR（#9）与当前 PR（#8）同取新形态：#9 为「生产形态但非当前」应被
  //   跳过（不发起 run 查询），#8 命中 exact 桶单次查询——getWorkflowRun===1 锁定该语义。
  const mixed = await runWorkflow({ ...base,
    commitStatuses: [
      { context: 'auto-fill-pr', state: 'success', target_url: RUN_URL.replace(String(RUN_ID), String(otherRun.id)), description: `auto-filled PR #9 base wip head ${SHA}` },
      { context: 'auto-fill-pr', state: 'success', target_url: RUN_URL, description: `auto-filled PR #8 base wip head ${SHA}` },
    ], autofillRunRecord: [otherRun, okRun],
  });
  record('autofill-status-selects-current-pr', mixed.err === null && mixed.calls.getWorkflowRun === 1 &&
    (mixed.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"'), JSON.stringify(mixed.calls));
  // E-1 返工覆盖断言①：生产新格式佐证（exact 桶）→ 单次 run 核验 → synced。
  const productionFormat = await runWorkflow({ ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL, description: `auto-filled PR #8 base wip head ${SHA}` }],
    autofillRunRecord: okRun,
  });
  record('autofill-status-production-new-format-corroborated', productionFormat.err === null &&
    (productionFormat.calls.getWorkflowRun || 0) === 1 &&
    (productionFormat.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"'),
    JSON.stringify(productionFormat.calls));
  // E-1 返工回归护栏：升级前旧格式佐证（无 base 段）不得被丢弃——落 legacy 桶经 run
  //   身份核验仍佐证 synced（升级窗口内展示面不回退 stale；核验经同一 fail-closed 通道）。
  const oldFormat = await runWorkflow({ ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL, description: `auto-filled PR #8 head ${SHA}` }],
    autofillRunRecord: okRun,
  });
  record('autofill-status-legacy-format-still-corroborated', oldFormat.err === null &&
    (oldFormat.calls.getWorkflowRun || 0) === 1 &&
    (oldFormat.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"'),
    JSON.stringify(oldFormat.calls));
  // 全链佐证：currentHeadSha 上有 auto-fill status → target_url 解出 run id → getWorkflowRun
  //   权威记录 run 本体身份 + head 关联均通过 → synced。
  const corroborated = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: okRun,
  });
  // 反证①：同 run 记录但 pull_requests 指向他 PR（number 9）→ head 关联不中 → stale。
  const foreignPr = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, pull_requests: [{ number: 9, head: { sha: SHA } }] },
  });
  // 反证②：run 本体不是 auto-fill 工作流（path 篡改/为他工作流）→ 不佐证（先前轮次运行佐证新 head 错位同形态）。
  const foreignWorkflow = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, path: '.github/workflows/other.yml' },
  });
  // 反证③：run.event 非 pull_request_target（push 形态仿冒）→ 不佐证。
  const wrongEvent = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, event: 'push' },
  });
  // 反证④：run.conclusion 非 success → 不佐证。
  const notSuccess = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, conclusion: 'failure' },
  });
  // 反证⑤：pull_requests 空数组（fork 视角已知 API 缺陷形态）→ 无可核验关联证据，
  //   分支名不是 PR 身份（同一分支可被多个 PR 引用）→ fail-closed 判 stale。
  const forkEmptyPrs = await runWorkflow({
    ...base, headBranchRef: 'feature-branch',
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, pull_requests: [] },
  });
  // 反证⑥：pull_requests 指向他 PR 编号（number 9）且 sha 匹配 → 关联不中 → stale。
  const foreignPrNumber = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, pull_requests: [{ number: 9, head: { sha: SHA } }] },
  });
  // 反证⑦：status 存在但 target_url 无 run 标识（老记录/手写）→ 不可核验 fail-closed → stale。
  const noRunId = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: 'https://example.com/no-run' }],
  });
  // 正证⑧：path 带 @ref 后缀（Actions API 权威记录常见形态）→ 仍按工作流文件部分识别 → synced。
  const refSuffixedPath = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, path: '.github/workflows/auto-fill-pr.yml@main' },
  });
  // 反证⑨：path 带 @ref 但指向他工作流 → 本体身份不匹配 → stale。
  const refSuffixedForeignWorkflow = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, path: '.github/workflows/other.yml@main' },
  });
  // 正证⑩（两段式转换）：同 head 有佐证 run 记录但本体未出结论（in_progress/conclusion=null）→ stale；
  //   同一 run 完成（conclusion=success）→ synced。触发面 check_run:[completed] 不覆盖进行中窗口，
  //   进度表语义要求两态各自可判。两次调用复用同一 base，不新增 push/评论事件。
  const inProgressRun = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: { ...okRun, status: 'in_progress', conclusion: null },
  });
  const completedRun = await runWorkflow({
    ...base,
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: okRun,
  });
  record('workflow-autofill-two-phase-stale-then-synced',
    inProgressRun.err === null && (inProgressRun.comments[0]?.body || '').includes('已生成_但head过期') &&
      completedRun.err === null && (completedRun.comments[0]?.body || '').includes('已更新') &&
      (completedRun.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"'),
    'inProg=' + (inProgressRun.comments[0]?.body || '').includes('已生成_但head过期') +
      ' completed=' + (completedRun.comments[0]?.body || '').includes('已更新') +
      ' err=' + ((inProgressRun.err || completedRun.err) ? String((inProgressRun.err || completedRun.err).message).split('\n')[0] : 'null'));
  // A04 正证：workflow_run completed 唤醒（同 head、佐证 status＋run 记录齐备）→ 单次评测即 synced，
  //   无须新 push 或用户评论。反证①：唤醒但无佐证记录（生产端失败未落 status）→ stale——唤醒事件
  //   不携带裁决权；反证②：旧 head 唤醒 → Round Guard 拒绝，零写入。
  const workflowRunWake = await runWorkflow({
    ...base,
    eventName: 'workflow_run',
    payload: { workflow_run: { head_sha: SHA, conclusion: 'success', event: 'pull_request_target' } },
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: okRun,
  });
  const workflowRunWakeUncorroborated = await runWorkflow({
    ...base,
    eventName: 'workflow_run',
    payload: { workflow_run: { head_sha: SHA, conclusion: 'failure', event: 'pull_request_target' } },
  });
  const workflowRunWakeStaleHead = await runWorkflow({
    ...base,
    eventName: 'workflow_run',
    payload: { workflow_run: { head_sha: '0000000000000000000000000000000000000000', conclusion: 'success', event: 'pull_request_target' } },
    commitStatuses: [{ context: 'auto-fill-pr', state: 'success', target_url: RUN_URL }],
    autofillRunRecord: okRun,
  });
  record('workflow-autofill-workflow-run-wake-synced',
    workflowRunWake.err === null && (workflowRunWake.comments[0]?.body || '').includes('已更新') &&
      workflowRunWakeUncorroborated.err === null && (workflowRunWakeUncorroborated.comments[0]?.body || '').includes('已生成_但head过期') &&
      workflowRunWakeStaleHead.err === null && !(workflowRunWakeStaleHead.comments[0]?.body || '').includes('已更新'),
    'wake=' + (workflowRunWake.comments[0]?.body || '').includes('已更新') +
      ' uncor=' + (workflowRunWakeUncorroborated.comments[0]?.body || '').includes('已生成_但head过期') +
      ' staleHead=' + ((workflowRunWakeStaleHead.comments[0]?.body || '').includes('已更新')) +
      ' err=' + ((workflowRunWake.err || workflowRunWakeUncorroborated.err || workflowRunWakeStaleHead.err) ? String((workflowRunWake.err || workflowRunWakeUncorroborated.err || workflowRunWakeStaleHead.err).message).split('\n')[0] : 'null'));
  record('workflow-autofill-synced-requires-trusted-run',
    uncorroborated.err === null && (uncorroborated.comments[0]?.body || '').includes('已生成_但head过期') &&
      corroborated.err === null && (corroborated.comments[0]?.body || '').includes('已更新') &&
      (corroborated.comments[0]?.body || '').includes('"autofill":{"title":"synced","body":"synced"') &&
      foreignPr.err === null && (foreignPr.comments[0]?.body || '').includes('已生成_但head过期') &&
      foreignWorkflow.err === null && (foreignWorkflow.comments[0]?.body || '').includes('已生成_但head过期') &&
      wrongEvent.err === null && (wrongEvent.comments[0]?.body || '').includes('已生成_但head过期') &&
      notSuccess.err === null && (notSuccess.comments[0]?.body || '').includes('已生成_但head过期') &&
      forkEmptyPrs.err === null && (forkEmptyPrs.comments[0]?.body || '').includes('已生成_但head过期') &&
      foreignPrNumber.err === null && (foreignPrNumber.comments[0]?.body || '').includes('已生成_但head过期') &&
      noRunId.err === null && (noRunId.comments[0]?.body || '').includes('已生成_但head过期') &&
      refSuffixedPath.err === null && (refSuffixedPath.comments[0]?.body || '').includes('已更新') &&
      refSuffixedForeignWorkflow.err === null && (refSuffixedForeignWorkflow.comments[0]?.body || '').includes('已生成_但head过期'),
    'uncor=' + (uncorroborated.comments[0]?.body || '').includes('已生成_但head过期') +
      ' cor=' + (corroborated.comments[0]?.body || '').includes('已更新') +
      ' foreignPr=' + (foreignPr.comments[0]?.body || '').includes('已生成_但head过期') +
      ' foreignWf=' + (foreignWorkflow.comments[0]?.body || '').includes('已生成_但head过期') +
      ' wrongEvent=' + (wrongEvent.comments[0]?.body || '').includes('已生成_但head过期') +
      ' notSuccess=' + (notSuccess.comments[0]?.body || '').includes('已生成_但head过期') +
      ' forkEmpty=' + (forkEmptyPrs.comments[0]?.body || '').includes('已生成_但head过期') +
      ' foreignPrNum=' + (foreignPrNumber.comments[0]?.body || '').includes('已生成_但head过期') +
      ' noRunId=' + (noRunId.comments[0]?.body || '').includes('已生成_但head过期') +
      ' refPath=' + (refSuffixedPath.comments[0]?.body || '').includes('已更新') +
      ' refForeignWf=' + (refSuffixedForeignWorkflow.comments[0]?.body || '').includes('已生成_但head过期') +
      ' err=' + (uncorroborated.err ? String(uncorroborated.err.message).split('\n')[0] : 'null'));
}
// D9 证据链接（修订契约）：证据只取当前 head 已认证 review 的 html_url；
//   无 head review 但 evidence=authenticated_check_run 时回退 checkRunUrl；否则纯图。
//   历史顶层评论（无 commit_id 绑定）不再作为证据来源。
{
  const withReview = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, html_url: 'https://github.com/o/r/pull/8#pullrequestreview-557', body: 'SUGGESTION: ok' }],
    pullComments: [],
  });
  const checkRunOnly = await barrierCase({
    changedFiles: 1, stars: 100, pullComments: [],
    checkRuns: [{ name: 'CodeRabbit Review', status: 'completed', conclusion: 'success', run_attempt: 1,
      html_url: 'https://github.com/o/r/pull/8/actions/runs/42', app: { slug: 'coderabbitai', id: 347564 }, output: { title: '', summary: '', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] }],
  });
  const historyCommentOnly = await barrierCase({
    changedFiles: 1, stars: 100, pullComments: [],
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [{
      id: 80, html_url: 'https://github.com/o/r/pull/8#issuecomment-80',
      body: '<!-- This is an auto-generated comment: summarize\nSummary here',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
  });
  const bare = await barrierCase({ changedFiles: 1, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }], pullComments: [] });
  const statusOf = (list) => list.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.includes('BOT-METADATA'))?.body || '';
  record('workflow-evidence-link-wraps-bot-result-badge',
    withReview.err === null && statusOf(withReview.comments).includes('<a href="https://github.com/o/r/pull/8#pullrequestreview-557">') &&
      checkRunOnly.err === null && statusOf(checkRunOnly.comments).includes('<a href="https://github.com/o/r/pull/8/actions/runs/42">') &&
      historyCommentOnly.err === null && !statusOf(historyCommentOnly.comments).includes('#issuecomment-80') &&
      bare.err === null && !statusOf(bare.comments).includes('<a href="https://github.com/o/r/pull/8#'),
    'review=' + statusOf(withReview.comments).includes('#pullrequestreview-557') +
      ' run=' + statusOf(checkRunOnly.comments).includes('actions/runs/42') +
      ' historyRejected=' + !statusOf(historyCommentOnly.comments).includes('#issuecomment-80') +
      ' bare=' + statusOf(bare.comments).includes('<a href="https://github.com/o/r/pull/8#'));
}
// D10 HEAD 徽章 commit 链接形态：{repoUrl}/pull/{n}/commits/{fullSha}。
{
  const r = await barrierCase({ changedFiles: 1, stars: 100, reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }], pullComments: [] });
  const body = r.comments[0]?.body || '';
  record('workflow-head-badge-links-to-commit',
    r.err === null && body.includes('/pull/8/commits/HEAD'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') + ' found=' + body.includes('/commits/'));
}

// ================================================================
// review:approved 门收紧 + 逐 bot 风险列 +
//   结论区徽章整排移除。期望值由行为契约推导，非抄录当前实现。
// ================================================================

// 场景：Kilo(required) 评完（Status: No Issues Found → score 1），CodeRabbit(optional) 无任何
//   载体（absent，尚可能后出评论）→ allBotsRated 真但 allExpectedResolved 假 → review:pending（非
//   approved，诚实等待）；ai-reviewed + risk:low 照常；Kilo 行风险量化=风险评级-低徽章、CodeRabbit
//   行=N/A；结论区无任何徽章。旧实现（allBotsRated 即 approved + 三徽章）→ 必红。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** No Issues Found' }],
    pullComments: [],
  });
  const body = r.comments[0]?.body || '';
  const kiloRow = body.split('\n').find((l) => l.includes('**Kilo Code**')) || '';
  const crRow = body.split('\n').find((l) => l.includes('**CodeRabbit**')) || '';
  record('workflow-pr21-scenario-pending-until-optional-rated',
    r.err === null && r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:approved') &&
      r.labelsAdded.flat().includes('ai-reviewed') && r.labelsAdded.flat().includes('risk:low') &&
      kiloRow.includes('风险评级-低') && crRow.includes('N/A') &&
      !body.includes('本轮结论-') && !body.includes('风险等级-'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' labels=' + JSON.stringify(r.labelsAdded.flat()) +
      ' kilo=' + kiloRow.slice(0, 80) + ' cr=' + crRow.slice(0, 80));
}
// 升级正例：Kilo + CodeRabbit 双双评级（CR review 'Merge Risk: Low'）→ allExpectedResolved 真 →
//   review:approved；结论区仍无徽章。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: '**Status:** No Issues Found' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' }, body: 'Merge Risk: Low' },
    ],
    pullComments: [],
  });
  record('workflow-all-rated-upgrades-approved',
    r.err === null && r.labelsAdded.flat().includes('review:approved') &&
      !r.labelsAdded.flat().includes('review:pending') &&
      !(r.comments[0]?.body || '').includes('本轮结论-') && !(r.comments[0]?.body || '').includes('风险等级-'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// 确定性缺席正例：CodeRabbit changed_files=101 → file_limit（确定性缺席）→ allExpectedResolved 真 →
//   review:approved；CodeRabbit 行风险量化=N/A（absent 态语义）。
{
  const r = await barrierCase({
    changedFiles: 101, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** No Issues Found' }],
    pullComments: [],
  });
  const crRow = (r.comments[0]?.body || '').split('\n').find((l) => l.includes('**CodeRabbit**')) || '';
  record('workflow-optional-terminal-unavailable-still-approved',
    r.err === null && r.labelsAdded.flat().includes('review:approved') &&
      !r.labelsAdded.flat().includes('review:pending') && crRow.includes('N/A'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' labels=' + JSON.stringify(r.labelsAdded.flat()) + ' cr=' + crRow.slice(0, 80));
}
// needs-work 优先：Kilo CRITICAL（finalScore>=3）+ CodeRabbit 未评 → review:needs-work（不落 pending）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** 2 Issues Found\n| Severity | Count |\n|---|---|\n| CRITICAL | 2 |' }],
    pullComments: [],
  });
  record('workflow-needs-work-priority-over-pending',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work') &&
      !r.labelsAdded.flat().includes('review:pending') && !r.labelsAdded.flat().includes('review:approved'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C2：未落定 CodeRabbit 的旧顶层评论评级不得穿透核准门。
//   4.3b 顶层评论消费无 head 绑定（既有设计）——in_progress/absent 的 CodeRabbit 存在旧
//   `Merge Risk: Low` 顶层评论时 crScore=1 非 null；旧 allExpectedResolved 只查评级非空
//   → approved（旧评论评级冒充本次运行裁决）。in_progress 与 absent 两态均须 pending。
{
  const crTop = { id: 95, body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: Low', user: { type: 'Bot', login: 'coderabbitai[bot]' } };
  const inProg = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** No Issues Found' }],
    comments: [crTop],
    checkRuns: [{ name: 'CodeRabbit Review', status: 'in_progress', conclusion: null,
      app: { slug: 'coderabbitai', id: 347564 }, output: { title: 'scanning', summary: '', text: '' } }],
    pullComments: [],
  });
  const absent = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** No Issues Found' }],
    comments: [crTop],
    pullComments: [],
  });
  record('workflow-unsettled-coderabbit-stale-top-comment-stays-pending',
    inProg.err === null && absent.err === null &&
      inProg.labelsAdded.flat().includes('review:pending') && !inProg.labelsAdded.flat().includes('review:approved') &&
      absent.labelsAdded.flat().includes('review:pending') && !absent.labelsAdded.flat().includes('review:approved'),
    'inprog=' + JSON.stringify(inProg.labelsAdded.flat()) + ' absent=' + JSON.stringify(absent.labelsAdded.flat()));
}
// C2 延伸：当前 head 的 CodeRabbit completed 载体无可解析评级时，
//   不得用旧顶层评论的 Merge Risk 把 coderabbit 记为落定而误写 review:approved。
//   夹具＝Kilo head review 已评级（required→allBotsRated 真）+ CodeRabbit 当前 head 有 completed
//   check run（state=completed 但 output 无 band/风险→crScoreHeadBound=null）+ 一份旧 `Merge Risk: Low`
//   顶层评论（无 head 绑定，仅喂展示分 crScore=1）。期望：coderabbit 未落定→review:pending，绝不 approved。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '**Status:** No Issues Found' }],
    comments: [{
      id: 96,
      body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: Low',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
    checkRuns: [{
      name: 'CodeRabbit Review', status: 'completed', conclusion: 'success', run_attempt: 1,
      app: { slug: 'coderabbitai', id: 347564 },
      output: { title: 'CodeRabbit reviewed', summary: '', text: '' }, pull_requests: [{ number: 8, head: { sha: 'HEAD' } }],
    }],
    pullComments: [],
  });
  record('workflow-completed-coderabbit-empty-carrier-stale-top-comment-not-approved',
    r.err === null &&
      r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:approved'),
    'err=' + (r.err ? String(r.err.message).split('\n')[0] : 'null') +
      ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}

// ================================================================
// C-A/C-B：顶层摘要评论采集面 + verdict 兜底 +
//   空块提示行 + byReview 诊断日志。期望值由行为契约推导，非抄录实现。
// ================================================================

// C-A1（重定向：评级仅信任 head 绑定载体）：head 绑定 CR review 携 `**Merge Risk:** **🟡 Moderate**`
//   → crScoreHeadBound=2 → 与 kilo SUGGESTION(1) 取最严=2 → risk:medium。顶层摘要评论保留为
//   更严诱饵（High）：若实现仍消费顶层定级，finalScore=3 → needs-work，断言即红——诱饵在场可判别。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
        body: '<summary><strong>Merge Risk:</strong> <strong>🟡 Moderate</strong> · up to <code>50ddc</code></summary>' },
    ],
    comments: [{
      id: 81,
      body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<summary><strong>Merge Risk:</strong> <strong>🟠 High</strong></summary>',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
    pullComments: [],
  });
  record('workflow-top-level-comment-coderabbit-merge-risk-moderate',
    r.err === null && r.labelsAdded.flat().includes('risk:medium') && !r.labelsAdded.flat().includes('review:needs-work'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-A1b（重定向：同上）：head 绑定 CR review 携 Merge Risk: High → crScoreHeadBound=3 → risk:high。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
        body: 'Merge Risk: High — 多处高危发现' },
    ],
    pullComments: [],
  });
  record('workflow-top-level-comment-coderabbit-merge-risk-high',
    r.err === null && r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-A1c：已知 marker 但级别词未知（🟣 Unknown）→ 该正则不捕获、不 crash、score 落 null → 兜底分支（C-B）。
//   反例强化（既定契约）：正文追加含 “high” 子串的文本，使测试实际覆盖风险级别正则的误匹配闸门——
//   旧跨行 + 无词边界正则会把后续正文里的 'high' 当级别词误命中，本用例据此暴露该漏面。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [{
      id: 83,
      body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: 🟣 Unknown\n后续说明文本含有 high 这个词，不得被当级别误命中',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
    pullComments: [],
  });
  record('workflow-top-level-comment-unknown-risk-word-fail-closed',
    r.err === null && !r.labelsAdded.flat().includes('risk:critical') && !r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-A1d：无 marker 顶层评论不消费（4.3 fail-closed 立场收窄不破）——同形态正文缺 marker → 双 null → 兜底。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [{
      id: 84,
      body: 'Merge Risk: High（无 marker 的顶层评论）',
      user: { type: 'Bot', login: 'coderabbitai[bot]' },
    }],
    pullComments: [],
  });
  record('workflow-top-level-comment-without-marker-not-consumed',
    r.err === null && !r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-A1e：marker 在但 login 非受信（伪造 Bot）→ 不消费。
//   反例强化（既定契约）：正文补齐 CodeRabbit marker，确保用例能检验不可信登录名闸门
//   （marker 在场却因 login 不符而 fail-closed，不与 C-A1d「无 marker」路径混淆）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    comments: [{
      id: 85,
      body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: High',
      user: { type: 'Bot', login: 'evil-bot[bot]' },
    }],
    pullComments: [],
  });
  record('workflow-top-level-comment-untrusted-login-not-consumed',
    r.err === null && !r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// 顶层摘要多份并存 → 取最新一份（listComments 升序，数组末位＝最近创建），先前轮次 stale 不得被消费。
//   分级面 head 绑定收口后：顶层评论不再参与风险分级（评级仅信任 head 绑定载体——核准门
//   同口径收紧的分级面延伸），取最新语义收敛于载体采集面。本夹具重定向为 head 绑定 review
//   载体分级：head review 携最新轮 Moderate 摘要 → risk:medium；stale 顶层 High 在场不影响分级。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
        body: '<summary><strong>Merge Risk:</strong> <strong>🟡 Moderate</strong></summary>' },
    ],
    comments: [
      {
        id: 91,
        body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nMerge Risk: High — 旧轮 stale 摘要',
        user: { type: 'Bot', login: 'coderabbitai[bot]' },
      },
    ],
    pullComments: [],
  });
  record('workflow-top-level-comment-take-latest-summary',
    r.err === null && r.labelsAdded.flat().includes('risk:medium') && !r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// band 与 Merge Risk 并存 → 同刻度取严 max：ready(1) + High(3) → crScoreHeadBound=3 → risk:high。
//   else-if 链下 ready 先命中落 1、High 被吞 → risk:low（红）。载体＝head 绑定 review（分级面收口后口径）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
        body: 'Merge Readiness band: ready\n\n**Merge Risk:** **🟠 High**' },
    ],
    pullComments: [],
  });
  record('workflow-cr-band-ready-merge-risk-high-takes-severe',
    r.err === null && r.labelsAdded.flat().includes('risk:high'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// 回归守卫反例（收口前后皆应绿）：取严合并只收严不放松——blocked(4) + Low(1) → max=4 → risk:critical。
//   载体＝head 绑定 review（同上口径）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [
      { ...COMMENTED, body: 'SUGGESTION: ok' },
      { commit_id: 'HEAD', state: 'COMMENTED', user: { type: 'Bot', login: 'coderabbitai[bot]' },
        body: 'Merge Readiness band: blocked\n\n**Merge Risk:** **🟢 Low**' },
    ],
    pullComments: [],
  });
  record('workflow-cr-band-blocked-merge-risk-low-still-critical',
    r.err === null && r.labelsAdded.flat().includes('risk:critical'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-A2（重定向：评级仅信任 head 绑定载体）：head 绑定 kilo review 携计数表 → kiloScoreHeadBound=2
// → risk:medium。顶层评论载体保留为诱饵（全零计数表）：若实现仍消费顶层定级，旧载体会拉平
// 分歧但不得抬高——判别面由 head 绑定载体自身的计数表承担。
{
  const kiloTop = [
    '<!-- kilo-review -->',
    '**Status:** 3 Issues Found',
    '### Overview',
    '| Severity | Count |',
    '|----------|-------|',
    '| CRITICAL | 0 |',
    '| WARNING | 1 |',
    '| SUGGESTION | 2 |',
  ].join('\n');
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: kiloTop }],
    comments: [{ id: 86, body: [
      '<!-- kilo-review -->',
      '**Status:** 3 Issues Found',
      '### Overview',
      '| Severity | Count |',
      '|----------|-------|',
      '| CRITICAL | 2 |',
      '| WARNING | 0 |',
      '| SUGGESTION | 0 |',
    ].join('\n'), user: { type: 'Bot', login: 'kilo-code-bot[bot]' } }],
    pullComments: [],
  });
  record('workflow-top-level-comment-kilo-count-table-rates',
    r.err === null && r.labelsAdded.flat().includes('risk:medium') && r.labelsAdded.flat().includes('ai-reviewed'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// C-B：评分双 null（无顶层评论或顶层无 marker）→ verdict 落 `no-rating` 而非 `risk`，
//   风险量化列 `N/A`，不加 review:needs-work（纯无评级不伪造 needs-work）。
//   兼测意图：夹具 reviews body 为中文纯散文（无评级形态正文），同时验证 4.5 severity
//   兜底正则不误命中中文散文（severity/风险/level 前缀均不在场）——正负两面兼得。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '本轮无评级形态（正文既无 band 也无计数表）' }],
    comments: [],
    pullComments: [],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-no-rating-verdict-falls-back-to-no-rating',
    r.err === null && meta !== null && meta.verdict === 'no-rating' &&
      !r.labelsAdded.flat().includes('review:needs-work') &&
      body.includes('N/A'),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0]
      : 'verdict=' + (meta && meta.verdict) + ' labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// 改版=逐条形态：采集成功零内联 → 计数头 [0 条需改 · 0 条建议] + 显式提示行 + 兜底命令
//   （由 workflow-inline-zero-hit-fallback-command-present 锁定，此处不重复）。
// 反例：有受信内联 → 不出提示行、无兜底全量命令（逐条命令在场）。
{
  const pullComments = [{ id: 40, pull_request_review_id: 551, commit_id: 'HEAD', path: 'a.js', line: 1, body: 'Minor: n', created_at: '2026-10-18T10:00:00Z', user: { type: 'Bot', login: 'kilo-code-bot[bot]' } }];
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, id: 551, body: 'SUGGESTION: ok' }],
    pullComments,
  });
  const body = r.comments[0]?.body || '';
  record('workflow-inline-present-no-hint',
    r.err === null && !body.includes('# 本次运行无可归属受信内联评论') &&
      body.includes('pulls/comments/40') && !body.includes('select(.user.login =='),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0] : 'hintAbsent=' + !body.includes('# 本次运行无可归属受信内联评论'));
}
// 改版口径：matchedInline 诊断日志——输出采集总量、命中数与被过滤原因计数。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    pullComments: [],
  });
  const diag = r.logs.join('\n');
  record('workflow-byreview-diagnostic-logged',
    r.err === null && /\[Status Comment\] matchedInline/.test(diag),
    'diag=' + diag.split('\n').filter((l) => l.includes('matchedInline')).join(' | ').slice(0, 200));
}

// 关联小节（🤝 确定契约）：状态评论渲染本 PR 的关联 issue/PR——编号逐行裸写 + 尾随空格
//   （GitHub autolink 驱动形态），无 Markdown 链接、无徽章；
//   timeline 反查（cross-referenced source / connected subject 指向本 PR）按 source.issue 是否带
//   pull_request 字段分 PR/Issue 归类；单向缺省整块不写，全无整节省略，反查失败整节省略（展示面
//   降级，不捏造）；机读尾块 links 增 linked_issues/linked_prs（仅查到时在场）。
// 关联正例：PR #17 + Issue #16/#19 → 小节渲染 PR 块 1 行、Issue 块 2 行，每行尾随空格逐字在场。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    linkedItems: [
      { event: 'cross-referenced', source: { issue: { number: 17, pull_request: { url: 'x' } } } },
      { event: 'connected', subject: { number: 18, pull_request: { url: 'y' } } },
      { event: 'cross-referenced', source: { issue: { number: 16 } } },
      { event: 'connected', subject: { number: 19 } },
    ],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-linked-section-renders-prs-and-issues',
    r.err === null &&
      body.includes('icon-link.svg') && body.includes('关联') &&
      body.includes('icon-git-pull-request.svg') && body.includes('icon-issue-opened.svg') &&
      // 一行多编号确定形态（紧凑形态）：PR 块与 Issue 块各自**单行**承载全部编号、空格分隔、行尾空格；
      //   逐行形态（#17 \n#18 \n）必须缺席——人类已实测两形态渲染差异并确认单行。
      body.includes('#17 #18 \n') && body.includes('#16 #19 \n') &&
      !body.includes('#17 \n') && !body.includes('#16 \n') &&
      meta && meta.links && Array.isArray(meta.links.linked_prs) && meta.links.linked_prs.includes(17) &&
      meta.links.linked_issues.includes(16) && meta.links.linked_issues.includes(19),
    r.err ? 'err=' + String((r.err && r.err.message) || r.err).split('\n')[0]
      : 'pr=' + body.includes('#17 #18 \n') + ' issue=' + body.includes('#16 #19 \n'));
}
// 关联反例一：全无关联 → 整节省略（icon-link.svg 不在场、links 无 linked_* 键）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    linkedItems: [],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-linked-section-omitted-when-none',
    r.err === null && !body.includes('icon-link.svg') && !(meta && meta.links && (meta.links.linked_issues || meta.links.linked_prs)),
    'hasSection=' + body.includes('icon-link.svg'));
}
// 关联反例二：timeline 反查 5xx → 整节省略（展示面降级，不捏造）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    timelineError: 500,
  });
  const body = r.comments[0]?.body || '';
  record('workflow-linked-section-omitted-on-timeline-error',
    r.err === null && !body.includes('icon-link.svg'),
    'hasSection=' + body.includes('icon-link.svg'));
}
// 关联正例二（单向）：只关联 Issue（#16）→ 仅 Issue 块，无 PR 块（PR 块锚＝icon 与 **PR**：同行，
//   区别于评论头部的 `### … PR 审查状态` 对同图标的独立使用）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    linkedItems: [{ event: 'connected', subject: { number: 16 } }],
  });
  const body = r.comments[0]?.body || '';
  const hasIssue = body.includes('icon-issue-opened.svg') && body.includes('#16 \n');
  const hasPrBlock = /\*\*PR\*\*：/.test(body);
  record('workflow-linked-section-single-side-issue-only',
    r.err === null && hasIssue && !hasPrBlock,
    'issue=' + hasIssue + ' prBlock=' + hasPrBlock);
}
// 双保险类型闸正例：events 面的 source 精简形态**不带** pull_request 字段（REST 不保证），
//   但 issues.get 复验带 → 归类为 PR（进 PR 块而非 Issue 块）。纯 events 面判定必落错的形态。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    linkedItems: [{ event: 'cross-referenced', source: { issue: { number: 17 } } }],
    issueTypes: [17],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-linked-type-recheck-promotes-pr',
    r.err === null && meta && meta.links && meta.links.linked_prs && meta.links.linked_prs.includes(17) &&
      !(meta.links.linked_issues || []).includes(17) &&
      /\*\*PR\*\*：/.test(body),
    'meta=' + JSON.stringify(meta && meta.links));
}
// 双保险类型闸反例：issues.get 复验也不带 pull_request 字段 → 留在 Issue 组（不误升级为 PR）。
{
  const r = await barrierCase({
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: 'SUGGESTION: ok' }],
    linkedItems: [{ event: 'cross-referenced', source: { issue: { number: 20 } } }],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-linked-type-recheck-keeps-issue',
    r.err === null && meta && meta.links && meta.links.linked_issues && meta.links.linked_issues.includes(20) &&
      !(meta.links.linked_prs || []).includes(20),
    'meta=' + JSON.stringify(meta && meta.links));
}

// —— A2：每审查者最新评审（同一审查者先 CHANGES_REQUESTED 后复审 Approve 必须能解除锁定）——
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'APPROVED', submitted_at: '2026-12-14T11:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-latest-reviewer-review-unlocks-changes-requested',
    r.err === null && !r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// A2 对照（防过修）：同一审查者最新一条仍是 CHANGES_REQUESTED → needs-work 保持。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'APPROVED', submitted_at: '2026-12-14T10:00:00Z' },
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T11:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-latest-reviewer-changes-requested-still-needs-work',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// A2 契约锁（修前即绿、防过修；判别「是否跳过 DISMISSED」）：同一审查者后续评审为 DISMISSED
//   （撤回态）时，更早仍活跃的 CHANGES_REQUESTED 不得被遮蔽 → needs-work 保持。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'DISMISSED', submitted_at: '2026-12-14T11:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-dismissed-review-does-not-mask-active-changes-requested',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// —— A2 修正轮（PR r1 E-03/E-13 回灌，GitHub 意见态口径）——
// GitHub 权威语义：Request changes 持续生效直至「同一审查者再提 approving 评审」或管理员
//   撤回（docs.github.com reviewing-proposed-changes TIP + dismissing-a-pull-request-review）；
//   COMMENTED 是无决定态，同审查者 CR 后补评论不得解除锁定。修复前实现把 COMMENTED
//   计入最新候选 → CR 被自己后续的评论洗白 → needs-work 误摘。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'COMMENTED', submitted_at: '2026-12-14T11:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-commented-after-changes-requested-does-not-unlock',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// E-13 判别对照①：跨审查者——bob 最新 CHANGES_REQUESTED 不因 alice 更晚 APPROVED 洗白
//   （GitHub：一个批准不解除另一人的 changes-requested）。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'APPROVED', submitted_at: '2026-12-14T10:00:00Z' },
      { ...COMMENTED, user: { type: 'User', login: 'bob' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T11:00:00Z', body: 'SUGGESTION: blocking' },
      { ...COMMENTED, user: { type: 'User', login: 'carol' }, state: 'COMMENTED', submitted_at: '2026-12-14T12:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-cross-reviewer-cr-not-washed-by-other-approval',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// E-13 判别对照②：反向模型「全局最新评审单条定档」在此夹具必判 APPROVED 解除——
//   与逐审查者口径分叉钉死（alice CR 活跃，bob APPROVED 更新但非同人）。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
      { ...COMMENTED, user: { type: 'User', login: 'bob' }, state: 'APPROVED', submitted_at: '2026-12-14T11:00:00Z' },
      { ...COMMENTED, body: 'SUGGESTION: ok' },
    ],
  });
  record('workflow-other-approval-does-not-clear-active-cr',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// —— A8：check run 必须绑定本 PR（多 PR 共享 head 时他 PR 的 completed run 不得满足栅栏/评级）——
{
  const foreignRun = { name: 'Kilo Code Review', status: 'completed', conclusion: 'success', run_attempt: 1,
    app: { slug: 'kilo-code', id: 2193792 }, output: { title: 'SUGGESTION: ok', summary: '', text: '' },
    pull_requests: [{ number: 9, head: { sha: 'HEAD' } }] };
  const r = await barrierCase({ expectedBots: 'kilocode', reviews: [], checkRuns: [foreignRun] });
  record('workflow-foreign-pr-run-does-not-satisfy-barrier',
    r.err === null && !r.labelsAdded.flat().includes('ai-reviewed'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}
// A8 对照（防过修）：绑定本 PR（PR 号 8 与 head 'HEAD' 双符，口径同 barrierCase :959-960）→ 栅栏放行、评级照常采集。
{
  const boundRun = { name: 'Kilo Code Review', status: 'completed', conclusion: 'success', run_attempt: 1,
    app: { slug: 'kilo-code', id: 2193792 }, output: { title: 'SUGGESTION: ok', summary: '', text: '' },
    pull_requests: [{ number: 8, head: { sha: 'HEAD' } }] };
  const r = await barrierCase({ expectedBots: 'kilocode', reviews: [], checkRuns: [boundRun] });
  record('workflow-bound-pr-run-satisfies-barrier',
    r.err === null && r.labelsAdded.flat().includes('ai-reviewed'),
    'labels=' + JSON.stringify(r.labelsAdded.flat()));
}

// —— B2/B7：hasLatestChangesRequested 等待分支同步互斥托管标签 ——
// 进入即剔除 review:needs-work 之外的既有托管标签（逐个 head 复核 + 404 容忍），
// 再确保 review:needs-work 在场并写状态评论；用户自定义标签不动。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
    ],
    issueLabels: ['ai-reviewed', 'risk:high', 'review:approved', 'review:pending', 'review:unavailable', 'user:custom'],
  });
  const removed = r.labelsRemoved;
  record('workflow-changes-requested-syncs-managed-labels',
    r.err === null &&
      ['ai-reviewed', 'risk:high', 'review:approved', 'review:pending', 'review:unavailable'].every((l) => removed.includes(l)) &&
      !removed.includes('user:custom') &&
      r.labelsAdded.flat().includes('review:needs-work') &&
      r.calls.createComment === 1,
    'err=' + (r.err ? String((r.err && r.err.message) || r.err).split('\n')[0] : 'null') +
      ' removed=' + JSON.stringify(removed) + ' added=' + JSON.stringify(r.labelsAdded.flat()));
}
// B7 对照：needs-work 已存在时仍同步剔除冲突托管标签，不重复 add、不删 needs-work、不动用户标签。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
    ],
    issueLabels: ['review:needs-work', 'risk:low', 'review:approved', 'user:keep'],
  });
  record('workflow-changes-requested-keeps-existing-needs-work-and-clears-conflicts',
    r.err === null &&
      r.labelsRemoved.includes('risk:low') && r.labelsRemoved.includes('review:approved') &&
      !r.labelsRemoved.includes('review:needs-work') && !r.labelsRemoved.includes('user:keep') &&
      r.calls.add === 0 && r.calls.createComment === 1,
    'removed=' + JSON.stringify(r.labelsRemoved) + ' add=' + r.calls.add + ' comment=' + r.calls.createComment);
}
// B2/B7 head 校验早退保留：等待分支首次 head 复核失败即整体退出，零标签写/零状态评论。
{
  const r = await runWorkflow({
    eventName: 'issue_comment',
    payload: { comment: { user: { type: 'Bot', login: 'kilo-code-bot[bot]' } } },
    env: { PR_NUMBER: '8', EXPECTED_BOTS: 'kilocode' },
    headSha: 'HEAD', headShaAfter: 'HEAD2', switchAfterCall: 1,
    reviews: [
      { ...COMMENTED, user: { type: 'User', login: 'alice' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-14T10:00:00Z', body: 'SUGGESTION: minor' },
    ],
    issueLabels: ['risk:high', 'review:approved'],
  });
  record('workflow-changes-requested-head-drift-aborts-sync',
    r.err === null && r.calls.remove === 0 && r.calls.add === 0 && r.calls.createComment === 0,
    'removed=' + JSON.stringify(r.labelsRemoved) + ' add=' + r.calls.add + ' comment=' + r.calls.createComment);
}
// —— B6：已认证必需 bot COMMENTED review 但无可解析评级 → toAdd review:pending，verdict 保留 no-rating ——
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    changedFiles: 1, stars: 100,
    reviews: [{ ...COMMENTED, body: '本轮无评级形态（正文既无 band 也无计数表）' }],
    issueLabels: ['ai-reviewed', 'risk:high', 'review:approved'],
    comments: [],
    pullComments: [],
  });
  const body = r.comments[0]?.body || '';
  const metaMatch = body.match(/<!-- BOT-METADATA: (.*?) -->/s);
  let meta;
  try { meta = metaMatch ? JSON.parse(metaMatch[1]) : null; } catch { meta = null; }
  record('workflow-no-rating-required-review-adds-pending',
    r.err === null && meta !== null && meta.verdict === 'no-rating' &&
      r.labelsAdded.flat().includes('review:pending') &&
      !r.labelsAdded.flat().includes('review:needs-work') &&
      r.labelsRemoved.includes('ai-reviewed') && r.labelsRemoved.includes('risk:high') && r.labelsRemoved.includes('review:approved'),
    'verdict=' + (meta && meta.verdict) + ' added=' + JSON.stringify(r.labelsAdded.flat()) + ' removed=' + JSON.stringify(r.labelsRemoved));
}
// B6 对照：needs-work 路径不变（无评级但 CHANGES_REQUESTED → needs-work，不落 pending）。
{
  const r = await barrierCase({
    expectedBots: 'kilocode',
    reviews: [{ ...COMMENTED, state: 'CHANGES_REQUESTED', body: '本轮无评级形态' }],
  });
  record('workflow-no-rating-changes-requested-keeps-needs-work-not-pending',
    r.err === null && r.labelsAdded.flat().includes('review:needs-work') &&
      !r.labelsAdded.flat().includes('review:pending'),
    'added=' + JSON.stringify(r.labelsAdded.flat()));
}

console.log(behaviorFailures === 0 ? 'BOT-LABELER-SELFTEST ALL OK' : 'BOT-LABELER-SELFTEST FAILURES=' + behaviorFailures);
process.exit(behaviorFailures === 0 ? 0 : 1);
