---
id: dispatch-lease
expects: auto
slots: []
---
**派发去重租约**：派发任何 Reviewer 前必须调用 `lease_acquire`，由服务端在短 guard 内完成“枚举声明存放面→会话租约 advisory 收集→目标租约 CAS/回读”。同 HEAD + 同报告路径主题的**同目标**已被 `LEASE:` 占用仍返回 `HELD_BY_OTHER`，调用方应换一个新的目标文件；不判断活着/掉线/后台等待或陈旧。其他目标租约仅作为 `peer_leases` advisory 回显（同主题多会话可并发对比，供编排者知悉兄弟会话），不阻断派发。产物落盘并回读核验通过后调 `lease_release`。租约只证明“某时刻有人写下四字段行”，无法区分活着/断线/换客户端/忘释放；人工排障仍可用宿主目录枚举 + 首行 Read/Select-String 复核，严禁用 `git grep`（`.kilo/` 属被 gitignore 的未追踪面，恒空）。损坏行同样降级为 advisory（`state:'corrupt'`）；写层 sid 归属互斥不变。

## 迁移注记（历史非排他解释）

旧规程要求宿主先枚举 `.kilo/plans/`（含 `review/`、`pr-review/`）并以首行 `LEASE:`/`RELEASED:` 查占用，再单独取得目标租约；该两段式解释仅作历史迁移注记，当前态已由工具化 guard 线性化，不再作为执行规程。
