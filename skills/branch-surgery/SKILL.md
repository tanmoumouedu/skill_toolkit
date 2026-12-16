---
name: branch-surgery
description: 分支手术协议（变基 --onto/fixup 折叠/分支重建）。当计划或工作涉及 rebase --onto 换基、autosquash/--fixup 折叠、分支整体重建、多分支并行解耦与独立可合并 PR 交付时使用。承载层≠分支判定、onto 目标协议、merge-tree 预演、哈希每轮重取、逐文件归属探测、断言与实现同提交成对、重建三选口诀与七问自检。
---

# 分支手术（branch-surgery）

适用：多分支并行解耦、多 PR 独立交付上游、`--fixup`/autosquash 折叠、分支整体重建。**写操作（commit/rebase/reset/branch -f）的执行主体恒为人；Agent 只负责举证与打印。**

## 层与分支（核心概念）

- **层（layer）与分支（branch）是两个概念，一切 onto/fixup 目标只认层，不认分支名。**
- 层的身份由「该提交实现了什么」定义，由 `git show --name-only <rev>` 核定，**禁止按 commit message 措辞推断**。
- 任何 stacked/并行分支的合法基线＝它所继承的**那一层的修复版**，不是上游分支 tip；误用上游 tip＝提交数膨胀＋diff 越界携带他人改动。

## onto 目标判定协议

1. 只读探针仅作层归属的候选信号：`git ls-tree <branch-tip> --name-only <上层专有文件>` 零命中只说明该文件不在 tip 上（可能尚未加入、可能已被移动/重命名），**禁止仅凭单探针判定「不属于」**；层归属必须经 `git log --name-only <候选old-base>..<tip>`（或 `git show --name-only <rev>`，与「层与分支」节同一核定口径）逐文件核查历史与实际修改，确认每个提交实现了哪一层，再确定 `<old-base>` 与重放边界。
2. `<old-base>`＝**要丢掉的那一层的提交**（被重放提交的 parent）；`<new-base>`＝修好的同层提交。命令形：`git rebase --onto <保存的 new-base OID> <保存的 old-base OID> <保存的 tip OID>`——三处一律使用步骤 3 预演开始的时点冻结的同一组保存 OID（由前序步骤传递，不得现场改指宿主其他检出分支，也不得按分支名字面量重新解析：分支名可变、OID 为准）。**默认变基会把待重放历史中的 merge commit 拍平为其第一父线性链、丢弃 merge 引入的独有修改；第 3 步整树 `merge-tree` 预演发现不了此丢失**——变基前须先 `git log --merges <保存的 old-base OID>..<保存的 tip OID>` 探测重放区间内 merge commit，命中则改 `--rebase-merges` 保留拓扑，并对每个 merge 执行 `git show -m <merge>`，逐父提交登记 merge 独有手工修改；变基后用 `git diff <旧merge> <新merge>` 逐项核对这些修改仍在，任一缺失立即停手交人类。无保留价值时同样停手交人类，严禁默认拍平后静默丢改。
3. 落地前预演冲突（需 Git >=2.40；低于该版本不支持此 `--write-tree --merge-base=` 组合形态，停手交人升级 Git）：**预演开始时**即 `git rev-parse` 依次保存 `<old-base>`、`<new-base>` 与目标分支 `<tip>` 的 OID 为保存值（三保存值一经冻结，后续集合核对与实际变基一律复用同一组 OID，不再按分支名字面量重新解析）；`git merge-tree --write-tree --merge-base=<保存的 old-base OID> <保存的 new-base OID> <保存的 tip OID>`——只出一个 tree OID、无 `CONFLICT` 段才继续。
4. 执行前核对提交集合：用 `git rev-list <保存的 old-base OID>..<保存的 tip OID>` 列出拟重放的提交，与步骤 1 逐文件历史核查、步骤 2 确认的预期提交逐项比对；多一项、少一项或归属不符均回到步骤 1 重做逐文件历史核查，不开始变基。有合并时保留逐父核对。`Rebasing (1/M)` 是进度显示，尤其在 `--rebase-merges` 下不能用 M 代替提交集合。仅在两组提交核对一致后记录 `replayCommitSetVerified=true`。变基执行前最后复核改为：`git rev-parse <tip>` 实测当前 tip OID 与步骤 3 保存值比对，不一致即中止并呈报人类，不开始变基。
5. 文件从未被本分支触及（最近提交属上游）时，**禁止 `--fixup <上游提交>`**——那会重写上游历史；折进本分支内语义归属它的提交，并核对目标提交内容（`git show <rev>:<file>` 比对），不一致先停手交人。

## fixup 折叠协议

- **哈希每轮重取，禁复用上轮结论**：任何一次 autosquash 都重写其后全部提交；旧哈希仍可解析（游离对象），`git commit --fixup <过期哈希>` 会**假成功**。每轮先 `git log --oneline <merge-base>..HEAD` 取现行链。
- **归属逐文件探**：`git log -1 --format=%h -- A B C` 只反映任一文件的最近提交，会抹平多文件归属；必须逐文件单独探。
- **断言与实现同提交成对**：把新增断言折进更早提交会让该提交检出必红；一个 fixup 同时携带实现＋约束它的测试/闸文，目标取二者共同可达的最晚必要提交（凭据：新符号在目标提交内实现与断言成对出现、更早提交双侧均为 0）。
- 同一修复链不得拆成互相矛盾的 fixup；同文件跨批折回禁用多 fixup 叠加。
- 下游分支取新链：分支被其他 worktree 占用时 `git branch -f` 被拒，先只读 `git worktree list --porcelain` 定位该 worktree 根字面路径，再进该 worktree `git reset --hard <new-tip>`（先 status 零输出；另以 `git -C <worktree根> -c core.quotePath=false ls-tree -rz --name-only <new-tip>` 与 `git -C <worktree根> -c core.quotePath=false ls-files -z --others --ignored --exclude-standard` 取得 NUL 分隔原始路径后求碰撞集——不止取等值交集，还须按路径段（`/` 分隔）判目录/文件祖先冲突；Windows NTFS 默认大小写不敏感，路径段须先逐段 `lower()` 归一化再比较（`build` 与 `Build/secret.txt` 视为祖先碰撞）：一方路径段序列为另一方段序列的严格前缀（或反之）即碰撞（如树 `build` 段序列 [`build`] ↔ 未跟踪 `build/secret.txt` 段序列 [`build`, `secret.txt`]，前者为后者严格前缀；兄弟 `src/a.ts` 与 `src/b.ts` 段序列互不为前缀，不误触发），严禁裸字符串前缀匹配（防 `build` ↔ `build2` 型误伤）；凡等值命中或段序列严格前缀祖先命中，对应未跟踪/忽略文件先备份到工作区外再重置——reset --hard 不像 checkout 会拒绝碰撞路径，会静默覆盖）；重置后 `git diff --stat <old-tip> <new-tip>` 验差异面恰等于工单文件集。
- 重置后与 `origin/<branch>` 分叉：**重写开始前**即 `git rev-parse origin/<branch>` 读取并保存远端预期 SHA，并随即完成包含性核验——确认该提交已包含在待重写的本地历史中（如 `git merge-base --is-ancestor <远端保存 SHA> <本地重写前 HEAD>`，或等价 `rev-list` 包含性检查）；未包含（远端含他人提交）即停手呈报人类，不重写不推送。推送时使用同一已核验的保存 SHA 构成 `--force-with-lease=<ref>:<oid>` 显式绑定（人的特权；Agent 只提示后果不执行）；远端在核验后发生变化（OID 不符）即停，不得强推。

## 分支重建纪律

三选口诀：**B 独有提交要留 → 变基；不留 → 重建；两边都留 → 合并。**

- 重建前举证（全只读）：B 自有提交清单、status 未提交内容、`git diff --stat A B` 量化差异面、`git merge-base A B` 辨历史关系、`git log B..origin/B` 非空即有他人提交禁重建。
- 不可逆护栏：先钉 tag（`git tag <branch>-pre-rebuild-<yyyymmdd> B`）；`reset --hard` 前必须 status 零输出，且与「下游分支取新链」条同款先只读 `git worktree list --porcelain` 定位该 worktree 根，再以 `git -C <worktree根> -c core.quotePath=false` + `-z` 取得原始路径、在 NTFS 上先做大小写归一化，再做目标树路径与未跟踪/忽略文件的等值及路径段严格前缀交集探测，并先备份命中文件；重建由人在宿主终端执行，Agent 只打印带哈希命令原文；重建后与远端必然分叉须事先告知。
- 重建后四项校验：同对象（rev-parse 相等或 diff 空）／结构（提交数与层序）／工作区（status 零输出）／**行为实测**（内容一致 ≠ 行为一致，必须实跑测试）。
- 终局一致性：A 本身带病则重建复制疾病；重建后所有以旧 B 为基线的下游分支逐个重新对齐。

## 打印人类执行序前的七问自检

1. 现行链哈希是否本回合新取？2. onto/fixup 目标是否逐文件核定？3. 断言与实现是否同提交、有无更早提交被要求尚未存在的实现？4. 冲突面是否 merge-tree 预演，且预演、集合核对、实际变基是否全程使用同一组保存 OID？5. 每个 reset --hard 的 worktree 是否已确认干净？6. 预期重放提交集合与实列集合是否逐项一致（不以进度 M 或条数替代）？7. 是否声明不推送并说明分叉与 `--force-with-lease` 归属？

## 多提交逐提交验证原语

跨提交区间（`<BASE_REF>..HEAD`）的逐提交闭环与基线红归因一律走受控 MCP 工具 `verify_commit_closure`（`revs` 或 `range` 二选一、≤15，固定 argv 内部 clone，`testCommand` 仅测试运行器入口且先过 `auditCommand`）；单提交/未提交现场（含 staged/untracked）禁用本原语，改用 `exec_guarded_command` 只读探测。哈希每轮重取与层身份核定义务不因走该原语而豁免。
