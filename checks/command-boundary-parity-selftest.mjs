import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let fail = 0;
const check = (name, fn) => {
  try { fn(); console.log('OK   ' + name); }
  catch (error) { fail++; console.log('FAIL ' + name + ' :: ' + (error && error.message ? error.message : String(error))); }
};

const mod = await import('./command-boundary-parity.mjs').catch(() => null);

check('command-boundary-parity-contract-present', () => {
  assert.ok(mod, 'checks/command-boundary-parity.mjs must exist and be importable');
  for (const name of ['extractKeyArray', 'parseHostBashMap', 'parseBoundaryDoc', 'checkCommandBoundaryParity']) {
    assert.equal(typeof mod[name], 'function', name + ' must be exported');
  }
});

if (mod && typeof mod.checkCommandBoundaryParity === 'function') {
  const governor = [
    "const ALLOW_KEYS = ['git status*', 'npm test*', 'get-childitem*'];",
    "const DENY_KEYS = ['git add*', 'rm*'];",
    "const FORBIDDEN_KEYS = ['find*'];",
    "const PWSH_CMDLET_PREFIXES = ['get-childitem'];",
  ].join('\n');

  check('command-boundary-parity-extracts-explicit-arrays', () => {
    assert.deepEqual(mod.extractKeyArray(governor, 'ALLOW_KEYS'), ['git status*', 'npm test*', 'get-childitem*']);
    assert.deepEqual(mod.extractKeyArray(governor, 'DENY_KEYS'), ['git add*', 'rm*']);
    assert.deepEqual(mod.extractKeyArray(governor, 'FORBIDDEN_KEYS'), ['find*']);
    assert.deepEqual(mod.extractKeyArray(governor, 'PWSH_CMDLET_PREFIXES'), ['get-childitem']);
  });

  check('command-boundary-parity-ignores-commented-array-strings', () => {
    const source = [
      "const ALLOW_KEYS = [",
      "  // removed: 'node --test*' and \"node --run*\"",
      "  'git status*', /* 'node -e*' */ 'npm test*',",
      "];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*', 'npm test*']);
  });
  // 1307：正则字面量位于数组声明之前——`[/*]` 形态的 `/`+`*` 不得被误判块注释吞掉数组。
  check('command-boundary-parity-regex-literal-before-array', () => {
    const source = [
      "const slashy = /[/*]+/u;",
      "const ALLOW_KEYS = ['git status*', 'npm test*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*', 'npm test*']);
  });
  // 1307 对照：赋值/括号后的 `//` 行注释仍须掩蔽（注释内字符串不得进提取）。
  check('command-boundary-parity-comment-after-assign-still-masked', () => {
    const source = [
      "const ALLOW_KEYS = [ // trailing 'node -e*'",
      "  'git status*',",
      "];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*']);
  });
  // 控制语句头闭合 `)` 后的 `/[/*]/` 是正则字面量，不是块注释——
  //   误判会让 `/*` 吞到 EOF，掩空后续 ALLOW_KEYS 声明（表现为 missing key array）。
  check('command-boundary-parity-regex-literal-after-control-header', () => {
    const cases = [
      ['if', 'if (x) /[/*]/.test(y);'],
      ['while', 'while (c) /[/*]/u.test(s);'],
      ['for', 'for (;;) /[/*]/.test(s);'],
    ];
    for (const [label, prefix] of cases) {
      const source = [
        prefix,
        "const ALLOW_KEYS = ['git status*', 'npm test*'];",
      ].join('\n');
      assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*', 'npm test*'], label + ' 头后正则不得被误判块注释');
    }
  });
  // 误报对照：普通分组括号后的 `/` 是除法，不得借控制头规则把后续 `/*` 当正则吞掉；
  //   `(a)/(b)/c` 中的 `/*` 形态仍需保持真实块注释语义（键数组被掩掉时应 fail closed）。
  check('command-boundary-parity-grouping-paren-division-not-regex', () => {
    const source = [
      'const ratio = (a)/(b); /* stale',
      "const ALLOW_KEYS = ['old*']; */",
      "const ALLOW_KEYS = ['git status*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*']);
  });

  check('command-boundary-parity-missing-array-fails-closed', () => {
    assert.throws(() => mod.extractKeyArray('const X = [];', 'ALLOW_KEYS'), /missing key array: ALLOW_KEYS/);
  });

  check('command-boundary-parity-host-map-classifies-jsonc', () => {
    const text = '{ "permission": { "bash": { "*": "ask", "git status*": "allow", "rm*": "deny" } } }';
    assert.deepEqual(mod.parseHostBashMap(text), { baseline: 'ask', allow: ['git status*'], deny: ['rm*'], rules: [{ key: '*', value: 'ask' }, { key: 'git status*', value: 'allow' }, { key: 'rm*', value: 'deny' }], undeclared: false });
  });

  check('command-boundary-parity-host-allow-unknown-is-warning', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['npx jest*'], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
    assert.ok(result.warnings.some((w) => w.id === 'command-boundary-host-allow-unknown' && w.key === 'npx jest*'), JSON.stringify(result.warnings));
  });

  check('command-boundary-parity-doc-full-table-is-high', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n- allow: `git status*`, `npm test*`\n- deny: `git add*`, `rm*`\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-doc-key-table'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-generated-doc-key-table-blocks', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
      antiRegressionDocs: [
        { path: 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md', text: '## 受控终端命令\n- allow: `git status*`, `npm test*`\n- deny: `git add*`, `rm*`\n' }
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-doc-key-table' && v.path === 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-conflicting-host-key-is-blocking', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['rm*'], deny: ['git status*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-allow-conflicts-deny' && v.key === 'rm*'), JSON.stringify(result.violations));
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-deny-conflicts-allow' && v.key === 'git status*'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-clean-zero-violations', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['git status*', 'npm test*'], deny: ['git add*', 'rm*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, []);
  });

  check('command-boundary-parity-host-keys-are-case-insensitive', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['Get-ChildItem*', 'GIT STATUS*', 'npm test*'], deny: ['GIT ADD*', 'rm*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
    assert.deepEqual(result.warnings.filter((w) => w.key === 'Get-ChildItem*' || w.key === 'GIT STATUS*' || w.key === 'GIT ADD*'), [], JSON.stringify(result.warnings));
  });

  check('command-boundary-parity-host-wildcard-matches-governor-exact', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['git status --porcelain'], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
    assert.deepEqual(result.warnings.filter((w) => w.key === 'git status --porcelain'), [], JSON.stringify(result.warnings));
  });

  check('command-boundary-parity-host-overlapping-deny-match-blocks', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['git add --all'], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-allow-conflicts-deny' && v.key === 'git add --all'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-pwsh-prefixes-must-align-with-allow-cmdlets', () => {
    const mismatched = [
      "const ALLOW_KEYS = ['git status*', 'get-childitem*', 'get-content*'];",
      "const DENY_KEYS = [];",
      "const FORBIDDEN_KEYS = ['find*'];",
      "const PWSH_CMDLET_PREFIXES = ['get-childitem'];",
    ].join('\n');
    const result = mod.checkCommandBoundaryParity({
      governor: mismatched,
      host: { baseline: 'ask', allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-pwsh-prefixes-misaligned' && v.key === 'get-content*'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-structure-anchor-incomplete-blocks', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: [] },
      structureAnchor: '- **结构面警示（全模式 deny）**：包装前缀一律禁止；',
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸引用 anchor。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸引用 anchor。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-structure-anchor-incomplete'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-doc-structure-anchor-missing-blocks', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: [] },
      structureAnchor: '- **结构面警示（全模式 deny）**：包装前缀、复合链、命令内换行、重定向、命令替换、反引号、`$`/反引号展开、`--output`、外部进程派生参数一律禁止；',
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构面警示仍在。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构面警示仍在。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-doc-structure-anchor-missing' && v.path === 'skills/plan-file-first/SKILL.md'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-doc-structure-duplication-blocks', () => {
    const duplicated = '- **结构面警示（全模式 deny）**：`pwsh`/`powershell` 的 `-c`/`-Command` 包装内联命令、复合链（`;` / `&` / `&&` / `||` / 命令内换行）、重定向 `<`/`>`、命令替换 `$()`、反引号、`$`/反引号展开构造、`--output` 写逃逸、外部进程派生参数一律禁止；';
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: [] },
      structureAnchor: duplicated,
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；`spec/anchor-library/command-structure-gates.md`/`command-boundary-structure-gate` 引用。\n' + duplicated + '\n纯白名单管道例外。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；`spec/anchor-library/command-structure-gates.md`/`command-boundary-structure-gate` 引用；结构面警示仍在。\n纯白名单管道例外。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-doc-structure-duplicated' && v.path === 'skills/plan-file-first/SKILL.md'), JSON.stringify(result.violations));
  });

  check('command-boundary-parity-run-wiring-present', () => {
    const runText = readFileSync(new URL('./run.mjs', import.meta.url), 'utf8');
    const invText = readFileSync(new URL('./invariants.mjs', import.meta.url), 'utf8');
    const runnerText = readFileSync(new URL('./run-suite.mjs', import.meta.url), 'utf8');
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    assert.match(runText, /loadCommandBoundaryParity\(/);
    assert.match(runText, /checkCommandBoundaryParity\(/);
    assert.match(invText, /COMMAND_BOUNDARY_PARITY_GATE_IDS/);
    assert.strictEqual(String(pkg.scripts.test || '').trim(), 'node run-suite.mjs');
    assert.match(runnerText, /'test:static'/);
    assert.match(String(pkg.scripts['test:static'] || ''), /node command-boundary-parity-selftest\.mjs/);
    assert.match(String(pkg.scripts['test:static'] || ''), /node run-suite-selftest\.mjs/);
  });

  check('command-boundary-parity-load-command-boundary-with-explicit-config', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-boundary-'));
    const configPath = path.join(tmp, 'kilo.jsonc');
    fs.writeFileSync(configPath, '{ "permission": { "bash": { "*": "ask", "git status*": "allow" } } }', 'utf8');
    try {
      const loaded = mod.loadCommandBoundaryParity(root, { configPath });
      assert.equal(loaded.configPath, configPath, 'explicit configPath must be honored');
      assert.deepEqual(loaded.host.allow, ['git status*']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check('command-boundary-parity-commented-declaration-does-not-override', () => {
    const source = [
      "// const ALLOW_KEYS = ['old*'];",
      "const ALLOW_KEYS = ['git status*'];",
      "const DENY_KEYS = ['rm*'];",
      "const FORBIDDEN_KEYS = ['find*'];",
      "const PWSH_CMDLET_PREFIXES = [];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*'], 'commented declaration must not win');
  });

  check('command-boundary-parity-bidirectional-wildcard-intersection', () => {
    const result = mod.checkCommandBoundaryParity({
      governor: [
        "const ALLOW_KEYS = ['git*'];",
        "const DENY_KEYS = ['rm*'];",
        "const FORBIDDEN_KEYS = ['find*'];",
        "const PWSH_CMDLET_PREFIXES = [];",
      ].join('\n'),
      host: { baseline: 'ask', allow: [], deny: ['git status*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`；其余 Ask；结构闸。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`；其余 Ask；结构闸。\n' },
        { path: 'skills/README.md', text: '单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-deny-conflicts-allow' && v.key === 'git status*'), 'governor wildcard must intersect host exact key');
  });

  check('command-boundary-parity-missing-wildcard-is-warning-not-violation', () => {
    const result = mod.checkCommandBoundaryParity({
      governor: [
        "const ALLOW_KEYS = ['git status*'];",
        "const DENY_KEYS = ['rm*'];",
        "const FORBIDDEN_KEYS = ['find*'];",
        "const PWSH_CMDLET_PREFIXES = ['git'];",
      ].join('\n'),
      host: { baseline: null, allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`；其余 Ask；结构闸。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`；其余 Ask；结构闸。\n' },
        { path: 'skills/README.md', text: '单源 `mcp/plan-governor.js` `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.length === 0, 'missing permission.bash["*"] must not be a violation');
  });

  check('command-boundary-parity-real-docs-have-no-key-table', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-boundary-real-'));
    const configPath = path.join(tmp, 'kilo.jsonc');
    fs.writeFileSync(configPath, '{ "permission": { "bash": { "*": "ask" } } }', 'utf8');
    try {
      const loaded = mod.loadCommandBoundaryParity(root, { configPath });
      assert.equal(loaded.configPath, configPath, 'real-doc check must use controlled configPath');
      const result = mod.checkCommandBoundaryParity(loaded);
      assert.ok((result.antiRegressionDocsParsed || []).length > 0, 'loader must include generated runtime anti-regression docs');
      assert.ok(result.antiRegressionDocsParsed.some((d) => d.path === 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md'), 'runtime packs must be scanned');
      assert.ok(result.antiRegressionDocsParsed.some((d) => d.path === 'kilocode/AGENTS.md'), 'generated entries must be scanned');
      assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
      for (const doc of result.docsParsed || []) assert.equal(doc.keyTable, false, doc.path + ' still contains a full key table');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check('command-boundary-parity-host-wider-wildcard-is-asymmetric-warning', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['git*'], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留；平台差异见下。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    // 宿主宽通配键覆盖 governor deny 子形态＝权限不对称（可能是用户有意区分），降 warning 不阻断。
    assert.ok(result.warnings.some((w) => w.id === 'command-boundary-host-allow-asymmetric-broader' && w.key === 'git*'), 'host wildcard git* broader than governor deny git add* must warn');
    assert.equal(result.violations.filter((v) => v.id === 'command-boundary-host-allow-conflicts-deny').length, 0, JSON.stringify(result.violations));
  });

  check('command-boundary-parity-host-baseline-allow-is-violation', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'allow', allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-baseline-not-ask'), 'baseline allow must be a violation');
  });

  check('command-boundary-parity-host-baseline-null-is-warning', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: null, allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
    assert.ok(result.warnings.some((w) => w.id === 'command-boundary-host-baseline-unknown'), 'null baseline must warn');
  });

  check('command-boundary-parity-host-baseline-case-folded-violation', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ALLOW', allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-baseline-not-ask'), 'uppercase allow baseline must fold into violation');
  });

  check('command-boundary-parity-host-baseline-malformed-is-violation', () => {
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: true, allow: [], deny: [] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-baseline-invalid'), 'non-string non-null baseline must be malformed violation');
    assert.equal(result.violations.filter((v) => v.id === 'command-boundary-host-baseline-not-ask').length, 0, JSON.stringify(result.violations));
  });

  // —— 新夹具（期望值由行为契约推导，不抄录实现） ——

  check('command-boundary-parity-jsonc-string-content-preserves-keys', () => {
    // 红：引号内 // 与 /* */ 不得当注释——旧正则剥离会破坏整行 JSON 致解析失败或键丢失
    const text = '{ "permission": { "bash": { "git log --pretty=%s // meta*": "allow", "echo /* not-comment */*": "deny", "*": "ask" } } }';
    const parsed = mod.parseHostBashMap(text);
    assert.deepEqual(parsed.allow, ['git log --pretty=%s // meta*'], JSON.stringify(parsed));
    assert.deepEqual(parsed.deny, ['echo /* not-comment */*'], JSON.stringify(parsed));
    assert.equal(parsed.baseline, 'ask');
  });

  check('command-boundary-parity-jsonc-comment-and-trailing-comma-equivalence', () => {
    // 等价守卫（出生绿）：带注释＋尾逗号版与洁净版 parse 结果一致
    const commented = [
      '{',
      '  // 前置注释',
      '  "permission": { "bash": {',
      '    "git status*": "allow", /* 内联注释 */',
      '    "rm*": "deny",',
      '    "*": "ask",',
      '  } }',
      '}',
    ].join('\n');
    const clean = '{ "permission": { "bash": { "git status*": "allow", "rm*": "deny", "*": "ask" } } }';
    assert.deepEqual(mod.parseHostBashMap(commented), mod.parseHostBashMap(clean));
  });

  check('command-boundary-parity-bash-string-whitelist-wrapped', () => {
    // 红：字符串整表形态需求源字面（issues.md:719-720）包装为 {"*": 原值}——'allow' 落 not-ask 违规面（旧行为＝加载错误抛）
    const parsed = mod.parseHostBashMap('{ "permission": { "bash": "allow" } }');
    assert.equal(parsed.baseline, 'allow');
    assert.deepEqual(parsed.allow, []);
    const folded = mod.parseHostBashMap('{ "permission": { "bash": " ALLOW " } }');
    assert.equal(folded.baseline, ' ALLOW ');
    // 非白名单字符串维持现有校验面（issues.md:720「保留对其他无效配置的现有校验」）；
    // 缺键（undefined）＝未声明状态返回不抛错（见 undeclared-does-not-throw 夹具）
    assert.throws(() => mod.parseHostBashMap('{ "permission": { "bash": "foo" } }'), /missing permission\.bash map/);
  });

  check('command-boundary-parity-block-comment-stale-declaration-ignored', () => {
    // 红：块注释内行首旧声明不得被选中，其后生效声明被取
    const source = [
      '/*',
      "const ALLOW_KEYS = ['stale-key*'];",
      '*/',
      "const ALLOW_KEYS = ['git status*', 'npm test*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*', 'npm test*']);
  });

  check('command-boundary-parity-string-embedded-declaration-ignored', () => {
    // 红：模板字符串内的行首声明文本不得被选为声明
    const source = [
      'const DOC = `',
      "const ALLOW_KEYS = ['fake-key*'];",
      '`;',
      "const ALLOW_KEYS = ['git status*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*']);
  });

  check('command-boundary-parity-host-deny-broader-than-allow-is-warning', () => {
    // 红：host deny 宽于 governor allow → 对称降级 warning（非违规、非静默）
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: ['git diff*'], deny: ['git*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.warnings.some((w) => w.id === 'command-boundary-host-deny-asymmetric-broader' && w.key === 'git*'), JSON.stringify(result.warnings));
    assert.equal(result.violations.filter((v) => v.id === 'command-boundary-host-deny-conflicts-allow').length, 0, JSON.stringify(result.violations));
  });

  check('command-boundary-parity-real-governor-extraction-stable', () => {
    // 回归守卫（出生绿）：真实治理表源提取稳定——掩码器若在真实源上漂移（正则字面量引号面），
    // 本夹具与步骤 3 真实仓 CLI 复跑立即显形
    const src = readFileSync(new URL('../mcp/plan-governor.js', import.meta.url), 'utf8');
    const allow = mod.extractKeyArray(src, 'ALLOW_KEYS');
    assert.ok(allow.includes('whoami*') && allow.includes('git branch -a'), JSON.stringify(allow.slice(0, 8)));
  });

  check('command-boundary-parity-host-deny-unknown-directional-kept', () => {
    // 不该触发域守卫：host deny 键与治理 allow/deny 互不包含时仍走既有方向性 unknown（原意见明令保留方向性）
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: { baseline: 'ask', allow: [], deny: ['npm install*'] },
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.warnings.some((w) => w.id === 'command-boundary-host-deny-unknown' && w.key === 'npm install*'), JSON.stringify(result.warnings));
    assert.equal(result.warnings.filter((w) => w.id === 'command-boundary-host-deny-asymmetric-broader').length, 0, JSON.stringify(result.warnings));
  });

  // —— 掩码器关键字上下文——return/typeof 等关键字后的 `/[/*]` 形态是正则字面量而非块注释 ——
  check('command-boundary-parity-regex-literal-after-return-keyword', () => {
    const source = [
      'const pickSlashy = () => {',
      '  return /[/*]+/u;',
      '};',
      "const ALLOW_KEYS = ['git status*', 'npm test*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(source, 'ALLOW_KEYS'), ['git status*', 'npm test*'], 'return 后 /[/*]/ 不得被误判块注释吞掉数组');
    // 赋值+return 双对照：同一正则字面量在两种位置后都能读出键数组
    const both = [
      "const slashy = /[/*]+/u;",
      'function pick() { return /[/*]+/u; }',
      "const ALLOW_KEYS = ['git status*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(both, 'ALLOW_KEYS'), ['git status*']);
    // typeof 关键字对照
    const typed = [
      'const srcOf = typeof /[/*]+/u;',
      "const ALLOW_KEYS = ['npm test*'];",
    ].join('\n');
    assert.deepEqual(mod.extractKeyArray(typed, 'ALLOW_KEYS'), ['npm test*']);
  });

  // —— 规则原始键序保留 + 后匹配规则优先的终局决策对账 ——
  check('command-boundary-parity-host-rules-keep-original-order', () => {
    // selected 不得 .sort()：allow/deny 与 rules 均保留声明原始顺序；`*` 作为一条规则按其
    //   声明位置纳入 rules（终局决策后匹配优先），但不得进入 allow/deny 的方向性比对面。
    const text = '{ "permission": { "bash": { "zeta*": "allow", "alpha*": "allow", "npm*": "deny", "git add*": "deny", "*": "ask" } } }';
    const parsed = mod.parseHostBashMap(text);
    assert.deepEqual(parsed.allow, ['zeta*', 'alpha*'], 'allow 键序须为声明原始顺序');
    assert.deepEqual(parsed.deny, ['npm*', 'git add*'], 'deny 键序须为声明原始顺序');
    assert.deepEqual(parsed.rules.map((r) => r.key), ['zeta*', 'alpha*', 'npm*', 'git add*', '*'], 'rules 须保留含 `*` 的声明原始顺序');
    assert.equal(parsed.baseline, 'ask', 'baseline 独立保留供三态检查');
  });

  check('command-boundary-parity-host-last-match-resolved-conflict-blocks', () => {
    // 红夹具：宿主先声明 "npm test*": "allow" 再声明 "npm*": "deny" 再声明 "*": "ask"——
    //   按声明序 last-match-wins，代表命令 npm test 的终局决策为 ask（末尾 `*` 覆盖），
    //   与 governor allow 面无极性冲突；既有精确比对不覆盖此形态，故本用例只断言终局解释
    //   不再误报 deny-conflicts-allow。
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: mod.parseHostBashMap('{ "permission": { "bash": { "npm test*": "allow", "npm*": "deny", "*": "ask" } } }'),
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations.filter((v) => v.key === 'npm test*'), [], JSON.stringify(result.violations));
  });

  check('command-boundary-parity-host-last-match-wins-without-wildcard-baseline', () => {
    // 无 `*` 基线的裸冲突形态：声明序 allow 在前、deny 在后——代表命令 npm test 按
    //   last-match-wins 终局为 deny，与 governor allow 面（npm test* 在册）极性冲突，
    //   必须判红（command-boundary-host-deny-conflicts-allow）。缺 `*` 基线时终局起点
    //   仍为默认 ask，不得因基线缺失而绕过终局冲突检测。
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: mod.parseHostBashMap('{ "permission": { "bash": { "npm test*": "allow", "npm*": "deny" } } }'),
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(
      result.violations.some((v) => v.id === 'command-boundary-host-deny-conflicts-allow' && v.key === 'npm test*'),
      '无 `*` 基线下声明序后匹配 deny 覆盖前匹配 allow，终局冲突必须判红: ' + JSON.stringify(result.violations));
  });

  check('command-boundary-parity-host-trailing-wildcard-wins-final-decision', () => {
    // 新增：`*` 居末且其后无更具体匹配时，终局取 `*` 的值——`*` 必须参与声明序规则表。
    //   宿主 "git add*": "deny", "*": "allow"：代表命令 git add --all 的终局按
    //   last-match-wins 为 allow（末尾 `*` 覆盖 deny），与 governor deny 面冲突必须判红；
    //   旧实现剔除 `*` 后终局仍是 deny（同 governor，不报），故本用例可判真伪。
    //   baseline=allow 三态独立检查原样保留（另行断言），不作为终局判断依据。
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: mod.parseHostBashMap('{ "permission": { "bash": { "git add*": "deny", "*": "allow" } } }'),
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-allow-conflicts-deny' && v.key === 'git add*'), JSON.stringify(result.violations));
    assert.ok(result.violations.some((v) => v.id === 'command-boundary-host-baseline-not-ask'), 'baseline allow 三态须独立保留');
  });

  check('command-boundary-parity-last-match-resolution-no-false-positive', () => {
    // 出生绿守卫：先 deny 后更窄 allow 的正常收窄声明不得触发终局决策冲突（误报哨兵）
    const result = mod.checkCommandBoundaryParity({
      governor,
      host: mod.parseHostBashMap('{ "permission": { "bash": { "git*": "deny", "git status*": "allow", "*": "ask" } } }'),
      docs: [
        { path: 'skills/plan-file-first/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '## 命令边界总表\n键集单源以 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS` 为准；其余 Ask；结构闸保留。\n' },
        { path: 'skills/README.md', text: '命令边界总表单源为 `mcp/plan-governor.js` 的 `ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`。\n' },
      ],
    });
    assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
  });

  // —— permission.bash 缺键＝未声明状态，不抛错；显式格式错误仍抛 ——
  check('command-boundary-parity-undeclared-bash-map-does-not-throw', () => {
    const u = mod.parseHostBashMap('{ "permission": {} }');
    assert.equal(u.baseline, null);
    assert.deepEqual(u.allow, []);
    assert.deepEqual(u.deny, []);
    const u2 = mod.parseHostBashMap('{ }');
    assert.equal(u2.baseline, null, '无 permission 节同为未声明状态');
    // 显式格式错误仍抛（与 baseline===null warning 设计对齐：未声明≠声明错）
    assert.throws(() => mod.parseHostBashMap('{ "permission": { "bash": null } }'), /missing permission\.bash map/);
    assert.throws(() => mod.parseHostBashMap('{ "permission": { "bash": 42 } }'), /missing permission\.bash map/);
    assert.throws(() => mod.parseHostBashMap('{ "permission": { "bash": [] } }'), /missing permission\.bash map/);
    assert.throws(() => mod.parseHostBashMap('{ "permission": { "bash": "" } }'), /missing permission\.bash map/);
  });

  // —— 默认装载 kilo.json → kilo.jsonc 顺序浅合并 permission.bash（jsonc 覆盖同名键）——
  check('command-boundary-parity-default-load-merges-kilo-json-then-jsonc', () => {
    assert.equal(typeof mod.parseHostBashMapMerged, 'function', 'parseHostBashMapMerged 必须导出');
    const json = '{ "permission": { "bash": { "git status*": "allow", "rm*": "deny", "*": "ask" } } }';
    const jsonc = '{ "permission": { "bash": { "git status*": "deny" } } }';
    const merged = mod.parseHostBashMapMerged([json, jsonc]);
    assert.equal(merged.baseline, 'ask');
    assert.deepEqual(merged.allow, [], 'jsonc 同名键须覆盖 json 值');
    assert.deepEqual(merged.deny, ['git status*', 'rm*'], '未覆盖键须来自 json 且保持原始键序');
    // 单文件等价 + 全部缺键＝未声明
    assert.deepEqual(mod.parseHostBashMapMerged([json]), mod.parseHostBashMap(json));
    assert.equal(mod.parseHostBashMapMerged(['{ }']).baseline, null);
    // 显式格式错误经合并通道仍抛
    assert.throws(() => mod.parseHostBashMapMerged(['{ "permission": { "bash": "foo" } }']), /missing permission\.bash map/);
  });
}

if (fail > 0) process.exit(1);
console.log('COMMAND-BOUNDARY-PARITY-SELFTEST ALL OK');
