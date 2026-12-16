import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadGovernanceSchema } from './governance-schema.mjs';

let fail = 0;
const check = (name, fn) => {
  try { fn(); console.log('OK   ' + name); }
  catch (error) { fail++; console.log('FAIL ' + name + ' :: ' + (error && error.message ? error.message : String(error))); }
};

const mod = await import('./schema-rule-executor.mjs').catch(() => null);

  check('schema-rule-executor-contract-present', () => {
    assert.ok(mod, 'checks/schema-rule-executor.mjs must exist and be importable');
    assert.equal(typeof mod.evaluateSchemaRules, 'function', 'evaluateSchemaRules must be exported');
  });

  check('schema-rule-use-skill-not-implicit-exemption', () => {
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text: '---\ntools:\n  - use_skill\n---\n' }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'use_skill alone must not satisfy required_text');
  });

  check('schema-rule-use-skill-explicit-authorization-green', () => {
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text: '---\ntools:\n  - use_skill\n---\n' }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.deepEqual(violations.filter((v) => v.id === 'schema-rule-fixed'), [], 'explicit allowUseSkill must satisfy required_text');
  });

  check('schema-rule-yaml-block-scalar-fake-tools-not-exemption', () => {
    const text = '---\ndescription: |\n  tools:\n  - use_skill\n---\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'block scalar content must not be parsed as tool declarations');
  });

  check('schema-rule-block-scalar-trailing-note-and-root-tools-pair', () => {
    // 带尾注的块标量（`| # note`）与真实根级工具声明——组合对照双夹具。
    //   ① 根级真声明（零缩进 tools:）在场、尾注块标量居旁 → 显式授权豁免成立；
    //   ② 同文本但 tools 仅作为尾注块标量的缩进内容出现 → 不得豁免。
    const schema = { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } };
    const rootDeclared = mod.evaluateSchemaRules([{ path: 'a.md', text: '---\ndescription: | # note\n  some text\ntools:\n  - use_skill\n---\n' }], { schema });
    assert.deepEqual(rootDeclared.filter((v) => v.id === 'schema-rule-fixed'), [], 'real root tools list with trailing-note block scalar elsewhere must still exempt');
    const nestedFake = mod.evaluateSchemaRules([{ path: 'a.md', text: '---\ndescription: | # note\n  tools:\n  - use_skill\n---\n' }], { schema });
    assert.ok(nestedFake.some((v) => v.id === 'schema-rule-fixed'), 'trailing-note block scalar content must not be parsed as root tool declarations');
  });

  check('schema-rule-nested-metadata-tools-not-exemption', () => {
    const text = '---\nmetadata:\n  tools:\n    - use_skill\n---\nbody text\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'nested metadata.tools must not satisfy use_skill exemption');
  });

  check('schema-rule-tools-zero-indent-direct-member-recognized', () => {
    // YAML 合法形态：根级零缩进直接列表成员——必须识别为真实根级工具声明（allowUseSkill 豁免成立）。
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text: '---\ntools:\n- use_skill\n---\n' }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.deepEqual(violations.filter((v) => v.id === 'schema-rule-fixed'), [], 'zero-indent direct member must be recognized');
  });

  check('schema-rule-tools-nested-sequence-member-excluded', () => {
    // 更深缩进的嵌套序列成员不是 tools 直接成员——use_skill 藏在嵌套层不得触发豁免。
    const text = '---\ntools:\n  - other\n  - nested:\n    - use_skill\n---\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'nested sequence member must not count as direct tool declaration');
  });

  check('schema-rule-tools-zero-indent-nested-member-excluded', () => {
    const text = '---\ntools:\n- a\n- k:\n  - use_skill\n---\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'zero-indent list with deeper nested use_skill must not exempt');
  });

  check('schema-rule-tools-empty-marker-does-not-establish-baseline', () => {
    // regression: bare `-` marker line must not set toolsIndent; deeper use_skill underneath must not trigger exemption
    const text = '---\ntools:\n  -\n    - use_skill\n---\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'use_skill under bare marker must not trigger exemption (bare `-` should not establish baseline)');
  });

  check('schema-rule-tools-shallower-list-line-terminates-list', () => {
    // 基准确立后缩进更浅的列表行（含零缩进裸 `-`）＝YAML 列表已终结：
    //   其后更深缩进的 use_skill 不得再被收编为 tools 直接成员（豁免不得误触）。
    const text = '---\ntools:\n  - webfetch\n-\n  - use_skill\n---\n';
    const violations = mod.evaluateSchemaRules([{ path: 'a.md', text }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-fixed'), 'use_skill after list-terminating shallower bare `-` must not trigger exemption');
    // 对照：非裸的更浅缩进列表项同样终结列表，其后的更深成员不得收编。
    const text2 = '---\ntools:\n  - webfetch\n- other\n  - use_skill\n---\n';
    const violations2 = mod.evaluateSchemaRules([{ path: 'a.md', text: text2 }], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'FIXED_MARKER', allowUseSkill: true, msg: 'marker missing' }] } }
    });
    assert.ok(violations2.some((v) => v.id === 'schema-rule-fixed'), 'use_skill after shallower list item must not trigger exemption');
  });

  check('schema-rule-empty-rules-fails-closed', () => {
    assert.throws(() => mod.evaluateSchemaRules([], {
      schema: { ruleExecutor: { rules: [] } },
      requiredRuleIds: ['fixed'],
      requiredRuntimeMarkers: ['MARKER']
    }), /empty rules|装载失败/);
  });

  check('schema-rule-missing-runtime-marker-fails-closed', () => {
    // requiredRuleIds 引用已定义规则（缺规则会先抛、遮蔽标记检查路径）；标记为规则中
    //   不存在的标记，断言只匹配 missing runtime marker——测试名与实跑路径一致。
    assert.throws(() => mod.evaluateSchemaRules([], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'MARKER', msg: 'x' }] } },
      requiredRuleIds: ['fixed'],
      requiredRuntimeMarkers: ['ABSENT-RUNTIME-MARKER']
    }), /missing runtime marker/);
  });
  check('schema-rule-present-runtime-marker-passes', () => {
    assert.doesNotThrow(() => mod.evaluateSchemaRules([], {
      schema: { ruleExecutor: { rules: [{ id: 'fixed', kind: 'required_text', scope: '.*', value: 'MARKER', msg: 'x' }] } },
      requiredRuleIds: ['fixed'],
      requiredRuntimeMarkers: ['MARKER']
    }));
  });


if (mod && typeof mod.evaluateSchemaRules === 'function') {
  check('schema-rule-executor-loader-mismatch-red', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'codebuddy/AGENTS.md', text: '调用 skill 加载 RUNTIME_PACK frontmatter.name' },
      { path: 'codebuddy/agents/plan-writer-sp.md', text: '调用 skill 加载 RUNTIME_PACK frontmatter.name' },
      { path: 'skills/runtime-codebuddy-plan-writer-governance/SKILL.md', text: '---\nname: runtime-codebuddy-plan-writer-governance\n---\n' }
    ], {
      schema: {
        platformLoaders: { codebuddy: '调用 use_skill 加载 RUNTIME_PACK frontmatter.name' },
        ruleExecutor: {
          rules: [
            { id: 'codebuddy-loader-text', kind: 'required_text', scope: '^codebuddy/agents/.*\\.md$', value: '调用 use_skill 加载 RUNTIME_PACK frontmatter.name', allowUseSkill: false, msg: 'CodeBuddy generated agent must use schema loader text' }
          ]
        }
      }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-codebuddy-loader-text'), 'expected CodeBuddy loader mismatch violation');
  });

  check('schema-rule-executor-nonzero-go-red', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'pr-review.md', text: 'LEDGER_SCAN=2\nVERDICT: GO\n' }
    ], {
      schema: {
        ruleExecutor: {
          rules: [
            { id: 'ledger-nonzero-go-forbidden', kind: 'forbidden_cooccurrence', scope: '.*', first: '^LEDGER_SCAN=[1-9][0-9]*$', second: '^VERDICT: GO$', msg: 'nonzero LEDGER_SCAN and GO are mutually exclusive' }
          ]
        }
      }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-ledger-nonzero-go-forbidden'), 'expected nonzero GO violation');
  });

  check('schema-rule-executor-zero-go-green', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'pr-review.md', text: 'LEDGER_SCAN=0\nVERDICT: GO\n' }
    ], {
      schema: {
        ruleExecutor: {
          rules: [
            { id: 'ledger-nonzero-go-forbidden', kind: 'forbidden_cooccurrence', scope: '.*', first: '^LEDGER_SCAN=[1-9][0-9]*$', second: '^VERDICT: GO$', msg: 'nonzero LEDGER_SCAN and GO are mutually exclusive' }
          ]
        }
      }
    });
    assert.deepEqual(violations, []);
  });

  check('schema-rule-executor-unknown-kind-fails-closed', () => {
    assert.throws(() => mod.evaluateSchemaRules([], {
      schema: { ruleExecutor: { rules: [{ id: 'x', kind: 'unknown_kind', scope: '.*', msg: 'x' }] } }
    }), /unknown rule kind/);
  });

  check('schema-rule-executor-required-text-invalid-value-fails-closed', () => {
    for (const badValue of ['', undefined, null, 123, ['a']]) {
      assert.throws(() => mod.evaluateSchemaRules(
        [{ path: 'skills/x/SKILL.md', text: 'hello' }],
        { schema: { ruleExecutor: { rules: [{ id: 'rt-bad', kind: 'required_text', scope: '.*', value: badValue, msg: 'm' }] } } }
      ), /invalid required_text value/);
    }
    const validRule = { id: 'rt-ok', kind: 'required_text', scope: '^skills/', value: 'MUST_TOKEN', allowUseSkill: true, msg: 'missing token' };
    const missViol = mod.evaluateSchemaRules([{ path: 'skills/x/SKILL.md', text: 'plain' }], { schema: { ruleExecutor: { rules: [validRule] } } });
    assert.ok(missViol.some((v) => v.id === 'schema-rule-rt-ok'), JSON.stringify(missViol));
    const hitViol = mod.evaluateSchemaRules([{ path: 'skills/x/SKILL.md', text: 'MUST_TOKEN' }], { schema: { ruleExecutor: { rules: [validRule] } } });
    assert.deepEqual(hitViol, []);
    const exemptViol = mod.evaluateSchemaRules([{ path: 'skills/x/SKILL.md', text: '---\ntools:\n  - use_skill\n---\nplain\n' }], { schema: { ruleExecutor: { rules: [validRule] } } });
    assert.deepEqual(exemptViol, []);
  });

  check('schema-rule-executor-forbidden-cooccurrence-invalid-patterns-fails-closed', () => {
    const badPairs = [
      { first: '', second: '^VERDICT: GO$' },
      { first: '^LEDGER_SCAN=[1-9][0-9]*$', second: '' },
      { second: '^VERDICT: GO$' },
      { first: '^LEDGER_SCAN=[1-9][0-9]*$' },
      { first: null, second: '^VERDICT: GO$' },
      { first: '^LEDGER_SCAN=[1-9][0-9]*$', second: 42 },
    ];
    for (const pair of badPairs) {
      assert.throws(() => mod.evaluateSchemaRules(
        [{ path: 'pr-review.md', text: 'undefined' }],
        { schema: { ruleExecutor: { rules: [{ id: 'fc-bad', kind: 'forbidden_cooccurrence', scope: '.*', ...pair, msg: 'm' }] } } }
      ), /invalid forbidden_cooccurrence first\/second/);
    }
    const validRule = { id: 'fc-ok', kind: 'forbidden_cooccurrence', scope: '.*', first: '^LEDGER_SCAN=[1-9][0-9]*$', second: '^VERDICT: GO$', msg: 'mutually exclusive' };
    const goViol = mod.evaluateSchemaRules([{ path: 'pr-review.md', text: 'LEDGER_SCAN=2\nVERDICT: GO\n' }], { schema: { ruleExecutor: { rules: [validRule] } } });
    assert.ok(goViol.some((v) => v.id === 'schema-rule-fc-ok'), JSON.stringify(goViol));
    const nogoViol = mod.evaluateSchemaRules([{ path: 'pr-review.md', text: 'LEDGER_SCAN=2\nVERDICT: NO-GO\n' }], { schema: { ruleExecutor: { rules: [validRule] } } });
    assert.deepEqual(nogoViol, []);
  });

  check('schema-rule-executor-required-all-tokens-red', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'skills/plan-file-first/SKILL.md', text: '命令边界总表\nALLOW_KEYS\n' }
    ], {
      schema: { ruleExecutor: { rules: [{ id: 'cmd-required', kind: 'required_all_tokens', scope: '^skills/plan-file-first/SKILL.md$', values: ['命令边界总表', 'ALLOW_KEYS', 'DENY_KEYS', 'FORBIDDEN_KEYS'], msg: 'missing tokens' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-cmd-required' && v.msg.includes('missing tokens')), JSON.stringify(violations));
  });

  check('schema-rule-executor-forbidden-pattern-red', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'skills/plan-file-first/SKILL.md', text: '- **允许**：`git status*`、`npm test*`\n' }
    ], {
      schema: { ruleExecutor: { rules: [{ id: 'cmd-full-table', kind: 'forbidden_pattern', scope: '^skills/plan-file-first/SKILL.md$', value: '^[ \\t]*-[ \\t]*(?:\\*\\*)?(?:允许|拒绝|禁入|allow|deny)(?:\\*\\*)?[ \\t]*[：:]', msg: 'full table forbidden' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-cmd-full-table'), JSON.stringify(violations));
  });

  check('schema-rule-executor-forbidden-pattern-english-nonbold-red', () => {
    const violations = mod.evaluateSchemaRules([
      { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: '- allow: `git status*`、`npm test*`\n' }
    ], {
      schema: { ruleExecutor: { rules: [{ id: 'cmd-full-table', kind: 'forbidden_pattern', scope: '^skills/pwsh-gnu-bridge/SKILL.md$', value: '^[ \\t]*-[ \\t]*(?:\\*\\*)?(?:允许|拒绝|禁入|allow|deny)(?:\\*\\*)?[ \\t]*[：:]', msg: 'full table forbidden' }] } }
    });
    assert.ok(violations.some((v) => v.id === 'schema-rule-cmd-full-table'), JSON.stringify(violations));
  });

  check('schema-rule-executor-command-boundary-generated-full-table-red', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const schema = loadGovernanceSchema(root);
    const violations = mod.evaluateSchemaRules([
      { path: 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md', text: '- allow: `git status*`, `npm test*`\n- deny: `git add*`, `rm*`\n' }
    ], { root, schema });
    assert.ok(violations.some((v) => v.id === 'schema-rule-command-boundary-full-table-forbidden' && v.path === 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md'), JSON.stringify(violations));
  });

  check('schema-rules-command-boundary-real', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const schema = loadGovernanceSchema(root);
    const ids = schema.ruleExecutor.rules.map((r) => r.id);
    for (const id of ['command-boundary-single-source', 'command-boundary-structure-anchor', 'command-boundary-full-table-forbidden', 'command-boundary-generated-routine-fast']) {
      assert.ok(ids.includes(id), 'schema is missing command-boundary rule: ' + id);
    }
    const generatedEntries = [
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
      const runtimePackPaths = [];
      for (const platform of ['kilocode', 'codebuddy', 'zcode']) {
        for (const role of ['plan-writer', 'plan-reviewer', 'pr-reviewer', 'execution']) {
          runtimePackPaths.push(`skills/runtime-${platform}-${role}-governance/SKILL.md`);
        }
      }
      const files = [
        { path: 'skills/plan-file-first/SKILL.md', text: readFileSync(path.join(root, 'skills', 'plan-file-first', 'SKILL.md'), 'utf8') },
        { path: 'skills/pwsh-gnu-bridge/SKILL.md', text: readFileSync(path.join(root, 'skills', 'pwsh-gnu-bridge', 'SKILL.md'), 'utf8') },
      ]
        .concat(generatedEntries.map((rel) => ({ path: rel, text: readFileSync(path.join(root, ...rel.split('/')), 'utf8') })))
        .concat(runtimePackPaths.map((rel) => ({ path: rel, text: readFileSync(path.join(root, ...rel.split('/')), 'utf8') })));
      assert.ok(files.some((f) => f.path === 'skills/runtime-kilocode-pr-reviewer-governance/SKILL.md'), 'runtime pack real-doc fixture must scan packs');
      const violations = mod.evaluateSchemaRules(files, { root, schema });
    assert.deepEqual(violations, [], JSON.stringify(violations));
  });

  check('checks-run-wires-schema-rule-executor', () => {
    const runText = readFileSync(new URL('./run.mjs', import.meta.url), 'utf8');
    assert.match(runText, /evaluateSchemaRules\(/);
    assert.match(runText, /schema-rule-executor\.mjs/);
    const registryText = readFileSync(new URL('./registry.mjs', import.meta.url), 'utf8');
    assert.match(registryText, /schema-rule-codebuddy-loader-text/);
    assert.match(registryText, /schema-rule-ledger-nonzero-go-forbidden/);
    const invariantsText = readFileSync(new URL('./invariants.mjs', import.meta.url), 'utf8');
    assert.match(invariantsText, /RUNTIME_GATE_IDS/);
  });
}

  check('schema-rule-required-zero-scope-hits-is-violation', () => {
    const violations = mod.evaluateSchemaRules(
      [{ path: 'kilocode/AGENTS.md', text: 'x' }],
      {
        schema: { ruleExecutor: { rules: [{ id: 'never-matches', kind: 'required_text', scope: '^nowhere/.*$', value: 'V', msg: 'never' }] } },
        requiredRuleIds: ['never-matches'],
      }
    );
    assert.ok(violations.some((v) => v.id === 'schema-rule-never-matches' && v.path === '^nowhere/.*$'), 'required rule with zero scope hits must be a violation');
  });

  check('schema-rule-required-scope-hits-not-flagged', () => {
    const violations = mod.evaluateSchemaRules(
      [{ path: 'skills/x/SKILL.md', text: 'V' }],
      {
        schema: { ruleExecutor: { rules: [{ id: 'hits', kind: 'required_text', scope: '^skills/.*$', value: 'V', msg: 'hit-ok' }] } },
        requiredRuleIds: ['hits'],
      }
    );
    assert.deepEqual(violations, [], 'required rule with scope hits must pass');
  });

if (fail > 0) process.exit(1);
console.log('SCHEMA-RULE-EXECUTOR-SELFTEST ALL OK');
