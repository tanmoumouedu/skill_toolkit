# CodeBuddy Agents

CodeBuddy 平台 SuperPower 计划工程三代理：主编排器与双独立复审子代理。

## 职责边界

- 负责：主计划起草与回灌、落盘计划独立复审、未提交 diff 对抗式审查。
- 不负责：命令黑白名单（单源维护于 `mcp/plan-governor.js`）；审查规范本体（内嵌于各代理文件）。

## 核心入口

- 主编排器: `agents/plan-writer-sp.md`
- 计划复审: `agents/plan-reviewer-sp.md`
- 代码复审: `agents/pr-reviewer-sp.md`

## 消费/调用约定

被宿主作为自定义代理加载，工具名以 `agents/` 各代理文件文末「本客户端工具名基线」为准（`write_to_file` / `replace_in_file` / `read_file` / `search_content` / `search_file` 等）。主编排器需手动切换，子代理通过 `task` 派发。

## 生效方式

将本目录的 `AGENTS.md` 和 `agents/` 复制到 `~/.codebuddy/`；将仓库根目录 `skills/` 下四个 `runtime-codebuddy-` 开头的运行包目录完整复制到 `~/.codebuddy/skills/`，保留各包内的 `SKILL.md`。其他技能按需安装。三端路径见[根 README 的「生效方式」](../README.md#生效方式)，MCP 双实例注册见 [MCP 说明](../mcp/README.md)。

注意：本目录的 `AGENTS.md` 与 `agents/` 下文件为编译产物（由 `node checks/build-agents.mjs` 从 `spec/blocks/` 与 `spec/platform/*/manifest.json` 生成，头部带 GENERATED 版本戳）；修改必须改 `spec/` 后重生成，不得直改本仓产物。

## 注意事项与暗坑

- 本客户端无 `plan_exit`，交付方式为口头呈报加路径交付。
- 早期写工具不存在，受控流程内的计划、报告、证据与租约等 `.kilo/plans/` 产物必须走 `write_scoped_file`/`edit_scoped_file`/`append_scoped_file`，以保证 O_EXCL 锁与路径锁生效；宿主原生 `edit`/`write` 不得直写 `.kilo/plans/`。受控流程之外，在已获得执行授权后对业务源码、配置与普通文档使用宿主原生 `edit`/`write` 属正常编辑方式，不构成绕过受控锁；命令行写文件仍然禁止。
- 产物目录分流：Writer 写入 `.kilo/plans/`，独立影子对比计划写入 `.kilo/plans/review/`（以 `-shadow-plan.md` 命名），代码审查报告写入 `.kilo/plans/pr-review/`，测试证据与前置基线证据写入 `.kilo/plans/test-evidence/`。
