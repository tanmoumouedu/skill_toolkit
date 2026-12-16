---
id: agents-md-zcode-orchestrator
expects: auto
slots: []
---
- **派发去重租约（编排器级硬约束，派发前置门，父会话不可豁免）**：派发任何复审子代理前必须调用 `lease_acquire`，由服务端在 `.kilo/plans/.tmp-lock-lease-dispatch-guard.lock` 的短临界区内完成“声明存放面枚举→会话租约 advisory 收集→目标 CAS/回读”；其他目标租约仅作为 `peer_leases` advisory 回显（同主题多会话可并发对比，供编排者知悉兄弟会话），不阻断派发；同目标 `LEASE:` 存在即 `HELD_BY_OTHER`，调用方换新目标文件，写层 sid 归属仍互斥。会话标识含随机熵、严禁复用固定字面量；`HELD_BY_OTHER`、`CORRUPT_LEASE` 按同目标硬闸处理，不再有同目标自动接管。租约为占用登记而非路障：未释放的租约不阻塞任何新租约派发，只表明该文件不得再派给新对话；租约无需人工清理；目标路径不可换时直接另派新子代理携新租约用新文件。占用判定只认 `LEASE:`、忽略 `RELEASED:`；查占用严禁用 `git grep`。

> superseded：本行「同主题产物在场仍暂停派发」为全量暂停旧措辞，已被现行载体取代（现行口径含同链返工豁免与首轮第一段→第二段交接豁免，见 spec/platform/zcode/manifest.json law3_tracks）；本块为不装配死档，仅存档，不参与运行时占用判定。
