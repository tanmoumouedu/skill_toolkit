---
id: lease-exclusive-readback
expects: auto
slots: []
---
租约取得调用 `lease_acquire`，服务端在短 guard 内完成目标租约 CAS、写后立即回读核验首行四字段 `LEASE: <目标>|<角色>|<ISO时间>|<会话标识>` 与 sid 对账；该工具化取得具备 guard + O_EXCL 排他语义，允许派发。其他目标租约经 `inspectOtherLeases` 仅作为 `peer_leases` advisory 回显（同主题多会话可并发对比，供编排者知悉兄弟会话），不阻断派发；同目标只要 `LEASE:` 存在即 `HELD_BY_OTHER`，调用方换新目标文件，损坏行 `CORRUPT_LEASE` fail-closed。租约为占用登记而非路障：未释放的租约不阻塞任何新租约派发，只表明该文件不得再派给新对话；租约无需判活、无需人工清理（持锁会话存活与否均无清理价值）；目标路径不可换时，直接另派新子代理携新租约用新文件（该出路仅适用于路径未被外部契约固定的目标；pr-reviewer-r2 等契约固定报告路径遇陈旧租约时，按其锚「固定路径陈旧租约人工处置」条款呈报人类，严禁改换文件或冒认他会话）。受控写/编辑/追加在锁内以 `enforceActiveLeaseHolder` 校验目标 `LEASE:` 持有人 sid（缺失 host 信号、sid 不一致、租约损坏均 fail-closed），旧 sid 不得写同目标。同 sid 可续持（`lease_acquire` 返回 `REHELD_SELF`）。释放调用 `lease_release`，在同一 guard 内完成 sid 归属 CAS 与 `RELEASED:` 回读，回执前释放两层锁；已释放租约同样无后续使用价值。

## 归档解释（历史非排他说明）

宿主写工具无独占创建原语时，写后回读比对不是排他性证明：它只能检出“回读之前”的他方覆盖，无法发现“回读之后”的覆盖。该历史解释保留为迁移注记；当前工具化取得已消除检查与落盘之间的窄窗，不再依赖该解释派发。
