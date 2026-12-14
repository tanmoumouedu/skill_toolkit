# plan-governor MCP

双实例能力绑定与恒定最严档执法的受控终端与写面工具（退役写工具不存在，受控 scoped 写为唯一写面），专为 Windows 工作站打造。

## 快速起步

```bash
node mcp/webui.js
```

> 回归测试 `npm test --prefix mcp` 在 dev 支运行（产物支不含 `mcp/tests/`）。

## 架构导航

- plan-governor.js: 核心 MCP 服务，包含命令边界总表、双实例绑定与受控写/租约/台账工具
- ledger-scan-core.cjs: 台账扫描与回执单一事实源；plan-governor.js 运行时硬加载，安装时须与 plan-governor.js 同目录一并部署
- webui.js / webui-client.html: 零构建单页 WebUI 管理工作台（默认 127.0.0.1:3300）
- tests/: 回归测试（plan-governor-regress.mjs）与沙箱探针

## 核心入口

- 服务入口: `mcp/plan-governor.js`
- WebUI 入口: `mcp/webui.js`
- 回归测试: `mcp/tests/plan-governor-regress.mjs`

**三工具路由表（受控执行面）**：

| 工具 | 触发域 | 不该触发域 |
|---|---|---|
| `exec_guarded_command` | 单行只读/测试命令；单提交未提交现场取证 | 多提交区间逐提交闭环（用 `verify_commit_closure`）；复合/展开构造（结构闸拒） |
| `verify_commit_closure` | `MODE=cumulative`、`<BASE_REF>..HEAD` 多提交逐提交闭环、基线红归因（`revs` 或 `range` 二选一，≤15） | 单提交/未提交现场（含 staged/untracked，转 `exec_guarded_command`）；`rm`/`node -e`/任意 shell；`isolated_install`/`env_overrides`（显式拒绝） |
| `copy_into_sandbox` + `exec_sandboxed_command` | 高危实验（需跨盘复制后在虚拟 T: 盘内执行） | subagent 实例（已退役，落 `-32601`）；`subst`/`diskpart`/`format`/盘根递归删除（销毁护栏拒） |

## 生效方式

在宿主配置中注册双实例，以 `MCP_ROLE` 区分主/子身份；受控写工具 `write_scoped_file`/`edit_scoped_file` 的身份判据另由 `MCP_WRITE_MODE` 决定（`sub` 缺省＝调用方须经 `params._meta.runtime_scope` 自声明；`all`＝实例即身份锚，且服务端按 `MCP_ROLE` 强制写面：主实例＝计划主笔面（`.kilo/plans/` 全目录），子实例＝复审报告面（仅 `review/` 与 `pr-review/` 子目录，写根目录主计划被拒）），该键仅喂这两个写/编辑工具，不参与其他 MCP 工具、不影响 Kilo Code 走原生 `edit`+`kilo.jsonc` map 的落盘面。

**通用配置**（Claude Desktop / Cline / ZCode——须显式注入 `runtime_scope` 自声明，用 `sub` 档）：
```json
{
  "plan-governor-main": { "command": "node", "args": ["<repo>/mcp/plan-governor.js"], "env": { "MCP_ROLE": "main", "MCP_WRITE_MODE": "sub" } },
  "plan-governor-subagent": { "command": "node", "args": ["<repo>/mcp/plan-governor.js"], "env": { "MCP_ROLE": "subagent", "MCP_WRITE_MODE": "sub" } }
}
```

**CodeBuddy 配置**（宿主工具表把主/子物理路由到不同实例、请求级不带任何身份自称，用 `all` 档——仅改 `MCP_WRITE_MODE` 值，其余同上；未设或非逐字 `all` 一律回落 `sub`，两档共用同一 `.kilo/plans/` 路径锁）：
```json
{
  "plan-governor-main": { "command": "node", "args": ["<repo>/mcp/plan-governor.js"], "env": { "MCP_ROLE": "main", "MCP_WRITE_MODE": "all" } },
  "plan-governor-subagent": { "command": "node", "args": ["<repo>/mcp/plan-governor.js"], "env": { "MCP_ROLE": "subagent", "MCP_WRITE_MODE": "all" } }
}
```

**Kilo Code 专用配置**（写入 `kilo.jsonc`，注意语法差异：顶级键为 `mcp`、须声明 `type: "local"`、命令与参数合并为单个数组、环境变量键名为 `environment`；Kilo 三代理走原生 `edit`+map、不经受控写工具，此处钉 `sub` 仅为显式声明缺省语义，行为零变）：
```json
{
  "mcp": {
    "plan-governor-main": { "type": "local", "command": ["node", "<repo>/mcp/plan-governor.js"], "environment": { "MCP_ROLE": "main", "MCP_WRITE_MODE": "sub" } },
    "plan-governor-subagent": { "type": "local", "command": ["node", "<repo>/mcp/plan-governor.js"], "environment": { "MCP_ROLE": "subagent", "MCP_WRITE_MODE": "sub" } }
  }
}
```

## 注意事项与暗坑

- 生效键逐字敏感（fail-closed 有意设计）：`MCP_WRITE_MODE` 仅逐字小写 `all` 进入实例身份档，`All`/`ALL`/`true`/`1`/`on` 等一律回落 `sub`；`MCP_IDENTITY_PROBE` 仅逐字 `1` 启用临时身份探针，其余值（含 `true`/`on`/`01`）一律关闭。二者按部署期人手配置于 MCP 注册、代理进程不可伪造；宽松真值判定会开出新的放行/启用面（反向缺陷），故有意采用严格逐字比较，非疏漏。子实例 all 档复审面闸对目标路径**目录组件逐一 `lstat` 拒符号链接/Windows junction**（防 `review`→`.kilo/plans` 自环链接把字节写进主实例根主笔面）。
- 恒定最严档执法：服务不解析宿主模式信号，恒按最严档执行；仅白名单只读与测试命令静默放行，灰区与写命令一律拒绝。Git 另受出厂只读闭集合硬闸保护：`customAllow` 只能扩张非 Git 灰区，未登记 Git 段一律返回 `[Git只读闸拦截]`；新增 Git 读形态必须同步 `ALLOW_KEYS` 与审计夹具。
- 台账真相源：`ledger_scan` 返回 counts、状态指纹与 `LEDGER_RECEIPT`；PR 报告的 `LEDGER_SCAN` 只是声明，`checks/attack-ledger.mjs` 使用同一只读核心对当前 HEAD、staged、unstaged、未跟踪内容与 BASE_REF 独立重扫，参数、计数或状态失配均 fail-closed。自引用排除不再由 MCP 安装目录与工作区是否同路径隐式决定：canonical 参数 `selfReferenceMode=external|tool-suite` 随 receipt 传播，缺省 `external`；receipt 另绑定当前 `ledger-scan-core.cjs` 字节 SHA-256。模式、scanner、参数或状态任一失配均 fail-closed；自托管升级导致 scanner 不一致时先由人类更新 MCP 部署再复跑，禁止沿用旧 receipt。
- 受控写面：写计划/报告走 `write_scoped_file`（新建文件）；已存在 .md 的精确串替换走同域同锁的 `edit_scoped_file`（old_string 逐字命中 expected_count 次才放行，计数不符即拒）；增量续写走 `append_scoped_file`（先取同名 O_EXCL 锁再读正文＝锁后读，杜绝并发丢更新）；`.lease.md` 为租约专用面，三者对 canonical rel 以 `.lease.md` 结尾者一律返回 `LEASE_TOOL_REQUIRED`，仅允许 `lease_acquire`/`lease_release` 维护。`lease_acquire`/`lease_release` 对所有 target 共享 `.kilo/plans/.tmp-lock-lease-dispatch-guard.lock` 短 guard，固定 guard→target 取得、target→guard 释放；guard 只覆盖“目标租约 CAS/回读/审计”并把其他目标租约收集为 `peer_leases` advisory，回执前释放，不覆盖 Reviewer 生命周期。其他目标租约只作 `peer_leases` advisory 回显、不阻断派发；同目标只要首行为 `LEASE:` 即视为已占用并返回 `HELD_BY_OTHER`，调用方应换新目标文件；`RELEASED:` 可 `RECOVERED_RELEASED`，损坏行 `CORRUPT_LEASE` fail-closed；不做租约判活、不设 TTL 接管。活 guard 2 秒有界超时，陈旧 guard 由既有 10 秒 stale 回收。`createOnly` 撞含末行独立整行 LANDER 哨兵的半成品回执 `[RESUMABLE] RESUME_PATH=<canonical rel>`（canonical rel 取目标解析已归一化结果，调用方须对该路径调 `append_scoped_file` 续写，不覆盖、不换路径、不当普通失败重派）；createOnly 与 append 消费同一非空标识末行哨兵正则，空标识/行内/非末行不构成半成品。三者仅放行 runtime_scope=subagent 且实例角色为 main 的调用（all 档按实例身份放行）。已退役的 `write_plan`/`write_review_report`/`write_pr_review_report` 现不存在，误用即 tool-not-found，正确通道为上述受控写工具。subagent 实例的 `exec_sandboxed_command`/`copy_into_sandbox` 已移出工具表且直调落 `-32601 Tool not found`，main 实例两工具及 caller/路径/销毁三护栏不变。`overwrite/edit/append` 均先写同目录唯一临时件（`.<基名>.<tag>-<uuid>.tmp`）完整落盘再 `renameSync` 原子替换，ENOSPC/部分写/rename 失败时旧目标逐字不变、临时件与锁释放；`createOnly` 走目标 `openSync('wx')` 独占创建，失败仅清理本次自建目标。`edit_scoped_file` 的读-改-写全程持同目录 O_EXCL 锁文件互斥（按目标基名一文件一锁，取得超时以 isError 拒绝并审计），避免不同会话 main 实例同文件并发编辑的静默丢失更新；该互斥仅对共享同一文件系统的同机进程生效。新建文件按默认权限落盘，编辑既有文件用不跟随链接的方式尽力继承其权限位（读取失败回退默认写行为）。
- 终端分流与加固：自动探测 PortableGit 并强制排除 WSL 下的 bash.exe；引号包裹命令名词（如 `'git' diff`）会被加固闸拦截。
- 真实审计与隐私：需注入 `"MCP_AUDIT_LOG": "1"` 并重启宿主客户端；流水落 `~/.config/kilo/governor-audit.jsonl`，记录 stdout 前 400 字符。
- WebUI 安全边界：仅绑定 127.0.0.1 并强制校验 Host；受控终端【模拟执行】为纯前端模拟，不产生实际审计流水。
- T 盘沙箱：通过 `subst T:` 提供临时实验环境，仅为防工作区误伤的工作目录，非对抗性内核隔离；命令含展开构造或销毁指令时整体拦截。