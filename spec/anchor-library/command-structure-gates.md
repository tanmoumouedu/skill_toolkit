# Command Structure Gates

> Canonical source for the shared command-structure gate text referenced by skill command-boundary sections. This file is for human inspection and machine parity; it is not compiled into generated runtime products.

## command-boundary-structure-gate

- **结构面警示（全模式 deny）**：`pwsh`/`powershell` 的 `-c`/`-Command` 包装内联命令、复合链（`;` / `&` / `&&` / `||` / 命令内换行）、重定向 `<`/`>`、命令替换 `$()`、反引号、`$`/反引号展开构造、`--output` 写逃逸、外部进程派生参数一律禁止；平台专属管道例外由各技能在本节本地保留。
