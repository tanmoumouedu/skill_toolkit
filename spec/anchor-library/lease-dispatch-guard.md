---
id: lease-dispatch-guard
title: 全局派发租约 guard
---
**全局 guard 与目标租约取得受同一 guard 锁保护**：`lease_acquire`/`lease_release` 在 `.kilo/plans/.tmp-lock-lease-dispatch-guard.lock` 的短临界区内线性化目标 CAS；guard 只持到写入/回读/审计完成，回执前释放，不覆盖 Reviewer 生命周期。其他目标租约仅作为 `peer_leases` advisory 回显（同主题多会话可并发对比，供编排者知悉兄弟会话），不阻断派发；同目标只要 `LEASE:` 存在即 `HELD_BY_OTHER`，调用方换新目标文件，写层 sid 归属仍互斥。人工排障严禁用 `git grep` 查占用——`.kilo/` 属被 gitignore 的未追踪面。
