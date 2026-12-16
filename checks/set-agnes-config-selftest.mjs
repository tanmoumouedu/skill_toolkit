// checks/set-agnes-config-selftest.mjs — set-agnes-config.ps1 两缺陷的静态结构契约测试。
// 1262：无 -MirrorBranch 参数（硬编码默认分支）→ 须新增显式参数且赋值引用之。
// 1265：gh API 失败折叠为非 fork 且状态未知仍写 Variables → 须在写 Variables 之前 exit。
// .ps1 无 Node 可移植执行面（CI ubuntu 无 pwsh），故以顺序敏感的源码结构断言编码行为契约
// （先例：checks/sync-cleanup-workflow.test.mjs:109「purge must precede the overlay」）。
// 期望值由契约推导，不抄录当前实现行为。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('OK   ' + name + (detail ? ' ' + detail : ''));
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' ' + detail : '')); }
}
const src = fs.readFileSync(path.join(root, '.github', 'scripts', 'set-agnes-config.ps1'), 'utf8');

// 1262：param 块声明 -MirrorBranch；赋值「显式入参优先」引用 $MirrorBranch；
//   第二分句「外部上游时镜像分支非默认分支」→ jq 取 default_branch ＋ 拒绝闸在场。
//   镜像赋值必须落独立变量 $resolvedMirrorBranch：PowerShell 变量名不区分大小写，
//   $mirrorBranch 赋值会覆盖参数 $MirrorBranch，令下游「外部上游且默认分支未知且
//   未显式指定镜像」的 fail-closed 闸读到被覆盖的推断值而失效。
check('set-agnes-mirrorbranch-param-declared', /\[string\]\$MirrorBranch\b/.test(src));
check('set-agnes-mirrorbranch-explicit-wins',
  /\$resolvedMirrorBranch\s*=\s*if\s*\(\s*\$MirrorBranch\s*\)/.test(src));
check('set-agnes-external-upstream-mirror-guard-present',
  /default:\s*\.default_branch/.test(src) && /-eq\s+\$defaultBranch/.test(src));

// 1265：API 未知且无显式上游兜底 → 写 Variables 之前 exit 1（fail-closed 于写之前）。
//   判别特征锚 `-and -not $DryRun`：修前全文无 `-not $DryRun` 组合；裸 `-not $apiKnown`
//   前缀修前已在判定段在场并惰性延展至既有 exit 1——裸前缀断言修前恒绿零判别力，禁用。
const guardIdx = src.search(/-not\s+\$apiKnown\s+-and\s+-not\s+\$DryRun/);
const firstVarSet = src.indexOf('gh variable set UPSTREAM_REPO');
check('set-agnes-apiknown-guard-present', guardIdx !== -1);
check('set-agnes-apiknown-guard-precedes-variable-write',
  guardIdx !== -1 && firstVarSet !== -1 && guardIdx < firstVarSet,
  'guard=' + guardIdx + ' firstVarSet=' + firstVarSet);

// 返工（PR-Review Important）：API 未知（无默认分支事实）＋显式外部上游＋-MirrorBranch 值为空
//   时，镜像推断值（'main'）可能恰为仓库默认分支——拒绝闸的 $defaultBranch 前提为空即静默放行。
//   判别特征 `-not $defaultBranch -and -not $MirrorBranch`（值判定，与 `$resolvedMirrorBranch =
//   if ($MirrorBranch)` 同口径——显式空串等同未传参，写入前失败退出；旧 ContainsKey 形态会被显式
//   空串绕过，作为反向锚锁死不得回潮）。
check('set-agnes-external-upstream-unknown-default-guard-present',
  /-not\s+\$defaultBranch\s+-and\s+-not\s+\$MirrorBranch/.test(src));
check('set-agnes-external-upstream-guard-no-containskey-bypass',
  !/-not\s+\$PSBoundParameters\.ContainsKey\('MirrorBranch'\)/.test(src));

// 显式 -UpstreamRepo 空/空白值拒写闸：`-UpstreamRepo ''` / `-UpstreamRepo ' '` 令
//   ContainsKey=true，写前闸误当「已显式兜底」放行；空白值又绕过 `if (-not $UpstreamRepo)`
//   推断链、原样写入 Variables。契约：显式传参且规范化后为空 → 在任何 Variables 写入之前
//   ::error:: 拒写并 exit 1；写前闸的兜底条件收紧为「非空白显式值才算兜底」；
//   推断入口同步按空白判定（-not $UpstreamRepo 对 ' ' 为 false，不触发推断）。
const upstreamBlankGateIdx = src.search(/\$PSBoundParameters\.ContainsKey\('UpstreamRepo'\)\s+-and\s+\[string\]::IsNullOrWhiteSpace\(\$UpstreamRepo\)/);
const anyVarSetIdx = src.indexOf('gh variable set');
check('set-agnes-upstream-blank-explicit-gate-present', upstreamBlankGateIdx !== -1, 'gateIdx=' + upstreamBlankGateIdx);
check('set-agnes-upstream-blank-gate-precedes-any-variable-write',
  upstreamBlankGateIdx !== -1 && anyVarSetIdx !== -1 && upstreamBlankGateIdx < anyVarSetIdx,
  'gate=' + upstreamBlankGateIdx + ' firstVarSet=' + anyVarSetIdx);
check('set-agnes-apiknown-fallback-requires-nonblank-explicit',
  /\$upstreamExplicit\s*=\s*\$PSBoundParameters\.ContainsKey\('UpstreamRepo'\)\s+-and\s+-not\s+\[string\]::IsNullOrWhiteSpace/.test(src)
  && /-not\s+\$apiKnown\s+-and\s+-not\s+\$DryRun\s+-and\s+-not\s+\$upstreamExplicit/.test(src));
check('set-agnes-upstream-inference-treats-whitespace-as-unset',
  /if\s*\(\[string\]::IsNullOrWhiteSpace\(\$UpstreamRepo\)\)\s*\{/.test(src)
  && !/if\s*\(-not\s+\$UpstreamRepo\)\s*\{/.test(src));

// jq 对象构造中 `// empty` 令整对象无输出（非 fork 仓丢 default_branch 事实）；`// null` 保全对象完整性。
check('set-agnes-jq-parent-null-not-empty',
  !/\.parent\.full_name\s*\/\/\s*empty/.test(src) && /\.parent\.full_name\s*\/\/\s*null/.test(src));

// 解析失败/空响应标「事实未知」并中止写盘（$apiParseFailed 标记 + 消费闸在场）。
check('set-agnes-parse-failure-aborts-write',
  /\$apiParseFailed\s*=\s*\$false/.test(src) && /\$apiParseFailed\s+-and\s+-not\s+\$DryRun/.test(src));

// 镜像分支先行——MIRROR_BRANCH 写入位置先于 UPSTREAM_REPO 写入。
const mirrorSetIdx = src.indexOf('gh variable set MIRROR_BRANCH');
const upstreamSetIdx = src.indexOf('gh variable set UPSTREAM_REPO');
check('set-agnes-mirror-write-precedes-upstream',
  mirrorSetIdx !== -1 && upstreamSetIdx !== -1 && mirrorSetIdx < upstreamSetIdx,
  'mirrorSet=' + mirrorSetIdx + ' upstreamSet=' + upstreamSetIdx);

// PUSH_TOKEN 输出命令必须落 environment secret（--env）——仓库级 secret 对任意 ref 的
//   workflow_dispatch 全量可见；hub environment 以分支策略把 PAT 授权范围钉死在受保护分支。
check('set-agnes-pushtoken-env-scoped-command', /gh secret set PUSH_TOKEN --env \S+ --body/.test(src));

// 镜像解析变量消费面契约：镜像推断值只以 $resolvedMirrorBranch 流转（保留名闸/mirror==default 闸/
//   DryRun 回显/gh variable set MIRROR_BRANCH），且小写 $mirrorBranch 全文件绝迹——
//   PowerShell 变量名大小写不敏感，任何小写形态赋值都会静默覆盖参数 $MirrorBranch，
//   令「默认分支未知且未显式指定镜像」的 fail-closed 闸读到被覆盖的推断值。
check('set-agnes-no-case-insensitive-param-shadow', !/\$mirrorBranch\b/.test(src));
check('set-agnes-mirror-write-consumes-resolved',
  /gh variable set MIRROR_BRANCH --body \$resolvedMirrorBranch/.test(src));
check('set-agnes-mirror-default-guard-consumes-resolved',
  /\$defaultBranch\s+-and\s+\$resolvedMirrorBranch\s+-eq\s+\$defaultBranch/.test(src));

// 镜像分支保留名拒绝闸——'wip'（沙盒分支）与实际 CONTROL_REF（显式参数 > 仓库 Variable > 'hub' 兜底）
//   不得设为镜像分支；闸必须先于 MIRROR_BRANCH 写入（配置时点暴露误配置，DryRun 同拒）。
//   期望值由契约推导：保留名集合 = {'wip', 生效 CONTROL_REF}；推断值（dev/main）永不命中。
const reservedGateIdx = src.search(/\$reservedMirror\s+-contains\s+\$resolvedMirrorBranch/);
check('set-agnes-mirror-reserved-wip-rejected', /@\(?'wip',\s*\$effectiveControlRef\)/.test(src));
check('set-agnes-mirror-controlref-derived', /actions\/variables\/CONTROL_REF/.test(src) && /'hub'/.test(src));
check('set-agnes-mirror-reserved-gate-precedes-write',
  reservedGateIdx !== -1 && mirrorSetIdx !== -1 && reservedGateIdx < mirrorSetIdx,
  'reservedGate=' + reservedGateIdx + ' mirrorSet=' + mirrorSetIdx);

console.log('summary: invariants=set-agnes-config failures=' + failures);
process.exit(failures === 0 ? 0 : 1);