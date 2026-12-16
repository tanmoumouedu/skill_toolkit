# skills

通用技能规范与安装路径映射：覆盖计划工作流、Windows 终端互操作、提交信息生成与文档规范。

## 职责边界

- 负责：技能规范本体与各平台安装路径映射。
- 不负责：平台专属调度细节（见各平台 AGENTS.md）；受控命令执行执法（单源维护于 `mcp/plan-governor.js`）。

## 核心入口

| 技能                      | 作用                                               | 入口文件                                    |
| ------------------------- | -------------------------------------------------- | ------------------------------------------- |
| plan-file-first           | 计划先行与三闸门分离                               | `skills/plan-file-first/SKILL.md`           |
| zcode-plan-first          | ZCode 识别即分派与落盘校验闭环                     | `skills/zcode-plan-first/SKILL.md`          |
| pwsh-gnu-bridge           | PowerShell 7 与 PortableGit 工具互操作             | `skills/pwsh-gnu-bridge/SKILL.md`           |
| git-commit-msg            | 规范提交信息生成                                   | `skills/git-commit-msg/SKILL.md`            |
| lean-readme               | 极简分级路标型 README 规范                         | `skills/lean-readme/SKILL.md`               |
| review-triage-archaeology | 批量外部审查意见去重、五态分流与提交归因，只读诊断 | `skills/review-triage-archaeology/SKILL.md` |
| branch-surgery            | 变基 --onto / fixup 折叠 / 分支整体重建协议        | `skills/branch-surgery/SKILL.md`            |
| rework-human-clean        | REWORK=HUMAN_CLEAN 现场清理 runbook                | `skills/rework-human-clean/SKILL.md`        |
| baseline-redlist          | 基线红名单与新增红判定                             | `skills/baseline-redlist/SKILL.md`          |
| command-delivery          | 命令交付终端一致性纪律                             | `skills/command-delivery/SKILL.md`          |

## 消费/调用约定

由平台宿主按匹配规则自动加载。安装路径：Kilo 复制到 `~/.config/kilo/skills/<name>/`，ZCode 复制到 `~/.zcode/skills/<name>/`，CodeBuddy 复制到 `~/.codebuddy/skills/<name>/`；`references/` 目录随技能整体复制。

## 生成型 runtime packs

`skills/runtime-*/SKILL.md` 由 `checks/build-agents.mjs` 从 blocks/manifests/`spec/governance-schema.json` 编译，禁止手改。ROUTINE 任务只凭入口 always-on 执行、不加载 pack；GOVERNED 任务必须先加载唯一 canonical pack，路径、frontmatter.name 与 GENERATED hash 任一不符即 `ESCALATE_TO_HUMAN`。重新生成：`node checks/build-agents.mjs`。

## 注意事项与暗坑

- `zcode-plan-first` 自足内含三闸门分离语义，仅供 ZCode 主会话/任务模式使用。
- `git-commit-msg` 默认只生成 commit 正文与提交命令原文；在 EXECUTING 阶段经用户明确点名完整命令 + Agent 打印真实原文 + 打印后第二次明确确认 + 执行授权四条件齐全后，可由主执行 Agent 经宿主终端代为执行对应 Git 写命令（宿主权限裁决，受控通道恒拒）。
- 《命令边界总表》的键集单源权威为 `mcp/plan-governor.js`（`ALLOW_KEYS`/`DENY_KEYS`/`FORBIDDEN_KEYS`）；`pwsh-gnu-bridge` 与 `plan-file-first` 已将键集枚举压缩为指向该单源的一句话契约，不再维护参考性键集副本。`node checks/command-boundary-parity.mjs` 对账受控执法源、宿主权限配置、手写技能文档、运行时治理 pack 与平台生成入口：冲突和文档回退完整键表阻断，host-only 差异只告警。`spec/governance-schema.json` 的 `command-boundary-full-table-forbidden` 规则同步覆盖 runtime pack 与平台生成入口，防止旧表在生成物中回流。该单源化不豁免运行时被消费的展示元数据——例如 `mcp/webui.js` 的 `STRUCTURE_GATES` 显示闸清单由 WebUI 实际渲染供操作者安全自审，必须与 `plan-governor.js` 执法闸逐一同步，并由不变量断言钉死防漂移。
