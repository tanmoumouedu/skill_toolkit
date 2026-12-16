import assert from 'node:assert/strict';
import { isCodePath, parseFilesTables, hasCodeChanges } from './plan-files.mjs';

let failures = 0;
function check(name, fn) { try { fn(); console.log('OK   ' + name); } catch (e) { failures += 1; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); } }

const PLAN = [
  '## Goal',
  '正文',
  '## Files（Create / Modify / Test）',
  '**Create**',
  '| 文件 | 用途 | 类型 |',
  '|---|---|---|',
  '| `checks/a.mjs` | 工具 | 代码 |',
  '| `spec/anchor-library/x.md` | 锚 | 文档 |',
  '**Modify**',
  '| 文件 | 改动 | 影响产物 |',
  '|---|---|---|',
  '| `checks/b.mjs` | 改 | 产物 |',
  '| `spec/blocks/c.md` | 改 | 产物 |',
  '**Test**：`checks/a-selftest.mjs`',
  '## 明确不纳入的事项',
  '| `checks/not-in-files.mjs` | 不在 Files 节 |',
].join('\n');

check('isCodePath-by-extension', () => {
  assert.equal(isCodePath('checks/a.mjs'), true);
  assert.equal(isCodePath('checks/a.json'), true);
  assert.equal(isCodePath('spec/x.md'), false);
  assert.equal(isCodePath('README'), false);
  assert.equal(isCodePath('src/lib.rs'), true);
  assert.equal(isCodePath('mcp/webui-client.html'), true);
  assert.equal(isCodePath('SPEC/X.MD'), false);
});

check('parse-files-collects-code-create-modify-test', () => {
  const r = parseFilesTables(PLAN);
  assert.deepEqual(r.codeFiles.sort(), ['checks/a-selftest.mjs', 'checks/a.mjs', 'checks/b.mjs']);
  assert.equal(r.hasCode, true);
});

check('parse-files-excludes-doc-and-outside-section', () => {
  const r = parseFilesTables(PLAN);
  assert.ok(!r.codeFiles.includes('spec/anchor-library/x.md'));
  assert.ok(!r.codeFiles.includes('checks/not-in-files.mjs')); // 在 Files 节之外
});

check('no-files-section-means-no-code', () => {
  const r = parseFilesTables('## Goal\nno files here');
  assert.deepEqual(r.codeFiles, []);
  assert.equal(r.hasCode, false);
  assert.equal(hasCodeChanges('## Goal\nnothing'), false);
});

check('multi-path-row-both-collected', () => {
  // 同行多文件声明能力保留：多个路径 token 置于同一文件列单元格（表头登记后仅扫文件列）。
  const multi = ['## Files', '**Modify**', '| 文件 | 改动 | 影响产物 |', '|---|---|---|',
    '| `src/lib.rs`＋`mcp/c.js` | 改 | 代码 |',
    '| `路径:行号` 噪声 | 改 | |'].join('\n');
  const r = parseFilesTables(multi);
  assert.ok(r.codeFiles.includes('src/lib.rs'), 'first backtick path collected');
  assert.ok(r.codeFiles.includes('mcp/c.js'), 'second backtick path collected');
  assert.ok(!r.codeFiles.some((p) => p.includes('路径')), 'whitespace noise token excluded');
});

// 说明列排除契约：表头登记文件列后，数据行只从文件列提取声明文件——
//   说明/改动列中被反引号包裹的带扩展名代码标识符（如「复用 X 逻辑」引用）
//   不得进入待冻结 codeFiles（否则 replacement-contract 误判 code-file-not-frozen）。
check('description-column-backtick-identifier-not-frozen', () => {
  const p = ['## Files', '**Modify**', '| 文件 | 改动 |', '|---|---|---|',
    '| `checks/b.mjs` | 复用 `checks/helper.mjs` 的逻辑 |',
    '| `src/real.rs` | 改 |'].join('\n');
  const r = parseFilesTables(p);
  assert.ok(r.codeFiles.includes('checks/b.mjs'), 'file-column path collected');
  assert.ok(r.codeFiles.includes('src/real.rs'), 'file-column path collected (row 2)');
  assert.ok(!r.codeFiles.includes('checks/helper.mjs'), 'description-column identifier must not enter frozen set');
});

check('fenced-files-section-ignored', () => {
  // 正文在任何标题之前先含围栏内的 `## Files` 示例节（示例列出文档项）；其后才是真实 Files 节
  // （含代码文件）。围栏感知下示例节整体不计——真实节的代码文件必须被采集（旧实现取示例节判 false）。
  const plan = [
    '示例：',
    '```',
    '## Files',
    '**Create**',
    '| `docs/x.md` | 文档 | 文档 |',
    '```',
    '## Files（真实）',
    '**Create**',
    '| 文件 | 用途 | 类型 |',
    '|---|---|---|',
    '| `src/real.rs` | 代码 | 代码 |',
  ].join('\n');
  const r = parseFilesTables(plan);
  assert.equal(r.hasCode, true, 'real section after fenced example must win');
  assert.ok(r.codeFiles.includes('src/real.rs'), 'real code file collected');
  assert.ok(!r.codeFiles.includes('docs/x.md'), 'fenced example section must not be collected');
});

check('doc-only-files-has-no-code', () => {
  const docOnly = ['## Files', '**Create**', '| 文件 | 用途 | 类型 |', '|---|---|---|', '| `spec/x.md` | 文档 | 文档 |'].join('\n');
  assert.equal(hasCodeChanges(docOnly), false);
});

check('fenced-example-inside-real-list-not-truncating', () => {
  const plan = [
    '## Files',
    '**Create**',
    '| 文件 | 用途 | 类型 |',
    '|---|---|---|',
    '| `src/keep-a.rs` | 代码 | 代码 |',
    '',
    '示例（围栏内不计）：',
    '```',
    '## Files',
    '| `docs/example.md` | 文档 | 文档 |',
    '```',
    '',
    '| `src/keep-b.rs` | 代码 | 代码 |',
    '',
    '## 其他',
    'x',
  ].join('\n');
  const r = parseFilesTables(plan);
  assert.ok(r.codeFiles.includes('src/keep-a.rs'), 'entry before fenced example collected');
  assert.ok(r.codeFiles.includes('src/keep-b.rs'), 'entry after fenced example must NOT be truncated');
  assert.ok(!r.entries.some((entry) => entry.path === 'docs/example.md'), 'fenced document must not be a formal entry');
  // The separate Test-row collector must use the same fence boundaries.
  const plan2 = [
    '## Files',
    '**Create**',
    '| 文件 | 用途 | 类型 |',
    '|---|---|---|',
    '| `src/first.rs` | 代码 | 代码 |',
    '```',
    '## Files 示例',
    '**Test**：`checks/fake-selftest.mjs`',
    '```',
    '**Test**：`checks/real-selftest.mjs`',
  ].join('\n');
  const r2 = parseFilesTables(plan2);
  assert.ok(r2.codeFiles.includes('checks/real-selftest.mjs'), 'real Test line collected');
  assert.ok(!r2.entries.some((entry) => entry.path === 'checks/fake-selftest.mjs'), 'fenced example Test line must not be collected');
});
// Files 节解析单源三形态——编号标题（含多级编号）识别、多 Files 节合并采集、
//   无首管道数据行采集（首尾管道可省，与 governance-schema 同规）。
//   修正：旧用例把「首节胜出、无首管道行丢弃」的未修缺陷固化为期望绿测——按契约反转。
check('parse-files-numbered-heading-and-multi-sections-merge', () => {
  const p = [
    '# p', '## 2 Files', '**Create**', '| 文件 | 改动 |', '|---|---|', '| `checks/one.mjs` | 新 |',
    '## 3 Files', '| 文件 |', '| `checks/two.mjs` |',
    '## 4.1 Files', '| 文件 |', '| `checks/three.mjs` |',
  ].join('\n');
  const r = parseFilesTables(p);
  assert.ok(r.codeFiles.includes('checks/one.mjs'), 'numbered heading must open Files section');
  assert.ok(r.codeFiles.includes('checks/two.mjs'), 'second Files section must merge into code set (BC-2b)');
  assert.ok(r.codeFiles.includes('checks/three.mjs'), 'multi-level numbered heading must open Files section');
});
check('parse-files-no-leading-pipe-row-collected', () => {
  const p = ['# p', '## Files', '**Create**', 'Create | `checks/np.mjs` | 新', '## Next', '| `checks/outside.mjs` |'].join('\n');
  const r = parseFilesTables(p);
  assert.ok(r.codeFiles.includes('checks/np.mjs'), 'data row without leading pipe must be collected (BC-2c)');
  assert.ok(!r.codeFiles.includes('checks/outside.mjs'), 'outside Files section ignored');
});
check('parse-files-prose-only-section-yields-empty', () => {
  const p = ['# p', '## Files', '**Create**', '无表格，仅说明文字', '## Next', '| `checks/x.mjs` |'].join('\n');
  const r = parseFilesTables(p);
  assert.deepEqual(r.codeFiles, [], 'prose-only Files section carries no data row → empty; outside section ignored');
});

// 孤儿行分组键目录限定——含 `/` 的孤儿 `path:<norm>` 独立成组；
//   纯基名维持 derivePlanId 旧语义（此处以 plan-files 入口不崩 + 既有语义零变化代偿）。
// 执法信号路径归一——反斜杠声明与 posix 声明判定全等（normalize 单源在 attack-ledger 面单测覆盖）。

console.log(failures === 0 ? 'PLAN-FILES SELFTEST ALL OK' : 'PLAN-FILES SELFTEST FAILURES=' + failures);
process.exit(failures === 0 ? 0 : 1);
