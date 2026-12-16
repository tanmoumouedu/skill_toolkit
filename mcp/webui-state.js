'use strict';
(() => {
  function createRevisions(readIdentity) {
    let generation = 0;
    const capture = () => `${generation}:${readIdentity()}`;
    return {
      capture,
      committed() { generation += 1; },
      inspect(grant, now, lockUntil) {
        if (now < lockUntil) return 'locked';
        if (!grant || !Number.isFinite(grant.expiresAt) || now >= grant.expiresAt) return 'expired';
        return grant.revision === capture() ? 'ok' : 'stale';
      },
    };
  }

  async function followJob(read, wait, isCurrent) {
    let failures = 0;
    while (isCurrent()) {
      await wait();
      if (!isCurrent()) return { stale: true };
      try {
        const response = await read();
        if (!isCurrent()) return { stale: true };
        if (response.status === 404 || response.status === 410) return { notFound: true, message: '作业已失效，请重新运行' };
        if (!response.ok && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) return { message: '作业状态请求被拒绝' };
        if (response.ok) {
          const job = await response.json();
          if (!isCurrent()) return { stale: true };
          if (job?.status === 'done' || job?.status === 'error') {
            return Number.isInteger(job.exitCode) ? { job } : { message: '作业结束，未取得进程退出码' };
          }
          // 'stopping'＝期限兜底已发起树终止、等待进程收队的非终态中间态，可持续多个轮询
          // 周期：与 'running' 同视同进行中（重置连续失败计数），不得在其间误报读取失败弃追。
          if (job?.status === 'running' || job?.status === 'stopping') { failures = 0; continue; }
        }
      } catch { /* 单次读取失败计入连续次数 */ }
      if (!isCurrent()) return { stale: true };
      if (++failures >= 3) return { message: '无法读取作业状态，请重新运行' };
    }
    return { stale: true };
  }
  // 原子持久化单源——每次提交独占唯一临时文件名（调用方供给随机 nonce），
  //   旧目标字节在新字节完整落位前全程在场；失败清理临时件并上抛。固定共享 .tmp
  //   路径会令并发保存互踩（后写截断先写、rename ENOENT 崩溃或半写字节入正名）。
  //   fsImpl/nonce 参数化：零模块级依赖，浏览器环境可加载（persistAtomic 仅 node 侧消费）。
  function persistAtomic(fsImpl, targetPath, bytes, nonce) {
    const tmpPath = targetPath + '.tmp-' + String(nonce);
    let created = false;
    try {
      fsImpl.writeFileSync(tmpPath, bytes, { flag: 'wx' });
      created = true;
      fsImpl.renameSync(tmpPath, targetPath);
    } catch (error) {
      if (created || (error && error.code !== 'EEXIST')) {
        try { fsImpl.unlinkSync(tmpPath); } catch { /* 清理失败不改判定 */ }
      }
      throw error;
    }
  }
  // 跨进程临界区锁单源——'wx' 独占创建；EEXIST 有界自旋，mtime 龄超 staleMs 回收重试；
  //   超时抛 EAGAIN（调用方映射 429）；fn 抛错/异常必在 finally 释放（不留死锁）。
  //   获锁后写入本实例唯一持有人标识，释放前逐字比对——锁被替换为他者活锁时不删。
  //   所有重试路径（stat 失败、stale 回收失败）均受 deadline 约束或上抛，不存在绕过 deadline 的自旋。
  //   fsImpl 参数化与 persistAtomic 同款（零模块级 fs 依赖，浏览器环境可加载）。
  let lockSeq = 0;
  function withPolicyLock(fsImpl, lockPath, fn, opts) {
    const options = opts || {};
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 30000;
    const spinMs = 25;
    const deadline = Date.now() + timeoutMs;
    lockSeq += 1;
    // 跨进程守卫件——获取与回收统一先进入 lockPath+'.mutex' 的 'wx' 独占守卫段
    //   （携 pid 载荷），以守卫串行化「检视→unlink」的检后动作原子性；不再用 rename 把公共锁
    //   移走（旧 quarantine 方案在移走与还原之间存在公共锁空窗）。
    const guardPath = lockPath + '.mutex';
    const mkPayload = (prefix) => JSON.stringify({
      pid: process.pid,
      token: prefix + '-' + Date.now() + '-' + lockSeq + '-' + Math.random().toString(36).slice(2)
    });
    // holderToken 含持有者 process.pid 的可解析载荷（JSON.stringify({pid, token})）——
    //   过期回收路径先以 process.kill(pid, 0) 探活持有者：存活 → 返回忙（EAGAIN→429），不接管。
    //   杜绝持有者事件循环停顿超 staleMs 时锁被接管、而其 fn() 仍在执行并提交。
    const holderToken = mkPayload('holder');
    const guardToken = mkPayload('guard');
    // 收尾＋回收侧（交接文档）：重试路径统一经 deadline 闸＋有界自旋——
    //   含 stale 回收路径（原回收 continue 绕过 deadline＝无界自旋面）。
    const expireOrSpin = () => {
      if (Date.now() >= deadline) { const e = new Error('policy-lock-timeout'); e.code = 'EAGAIN'; throw e; }
      const waitUntil = Math.min(deadline, Date.now() + spinMs);
      while (Date.now() < waitUntil) { /* 有界同步自旋（本地单用户工具，等待毫秒级） */ }
    };
    // 载荷 pid 解析：无 pid 载荷/不可解析一律返 null（调用方 fail-closed，绝不按龄盲收）。
    const parseHolderPid = (content) => {
      if (typeof content !== 'string' || !content) return null;
      try {
        const meta = JSON.parse(content);
        if (meta && Number.isInteger(meta.pid) && meta.pid > 0) return meta.pid;
      } catch { /* 载荷不可解析 → null */ }
      return null;
    };
    // 持有者已死判定：本进程 pid＝历史残留死件（本进程正同步自旋/执行，fn 不可能并发运行）；
    //   他进程：kill(pid,0) 成功或 EPERM（进程在场仅无权限）＝存活；ESRCH＝已死。
    const isDeadHolder = (pid) => {
      if (pid === process.pid) return true;
      try { process.kill(pid, 0); return false; }
      catch (probeError) { return !!(probeError && probeError.code === 'ESRCH'); }
    };
    // 同一实例核验：mtimeMs 逐字相等，dev/ino 可得时亦须相等。
    const sameInstance = (a, b) => !!a && !!b && a.mtimeMs === b.mtimeMs
      && (!Number.isFinite(a.dev) || b.dev === a.dev)
      && (!Number.isFinite(a.ino) || b.ino === a.ino);
    const releaseGuard = () => {
      try { fsImpl.unlinkSync(guardPath); } catch { /* 守卫件已消失/清理失败：主路径无残件语义 */ }
    };
    // 守卫取得：'wx' 独占创建＋pid 载荷；EEXIST 时有界自旋——陈旧守卫（崩溃残留）
    //   须复核同实例且 pid 已死方可直接 unlink 回收；零字节守卫件（从未发布，崩溃残件）在龄闸已过＋同实例核验下可回收；非空缺 pid 载荷/不可解析/持有者存活一律
    //   fail-closed（不自旋成死锁，收敛于 deadline 的 EAGAIN→429）。
    const acquireGuard = () => {
      for (;;) {
        let gfd;
        try {
          gfd = fsImpl.openSync(guardPath, 'wx');
        } catch (error) {
          if (!error || error.code !== 'EEXIST') throw error;
          let gst = null;
          try { gst = fsImpl.statSync(guardPath); }
          catch (statError) { if (!statError || statError.code !== 'ENOENT') throw statError; }
          if (gst && Date.now() - (gst.mtimeMs || 0) > staleMs) {
            let observed = null;
            try { observed = fsImpl.readFileSync(guardPath, 'utf8'); }
            catch (readError) { if (!readError || readError.code !== 'ENOENT') throw readError; }
            const guardPid = parseHolderPid(observed);
            if (guardPid === null && observed === '') {
              // 零字节守卫件＝openSync 与 guardToken 写入之间的崩溃残件（从未发布）；
              //   龄闸已过＋同实例核验（token 若已写入，mtime 必漂移而失配）→ 回收。
              let gst2 = null;
              try { gst2 = fsImpl.statSync(guardPath); }
              catch (statError) { if (statError && statError.code !== 'ENOENT') throw statError; }
              if (sameInstance(gst, gst2)) {
                try { fsImpl.unlinkSync(guardPath); }
                catch (unlinkError) { if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError; }
              }
            }
            if (guardPid !== null && isDeadHolder(guardPid)) {
              let gst2 = null;
              try { gst2 = fsImpl.statSync(guardPath); }
              catch (statError) { if (statError && statError.code !== 'ENOENT') throw statError; }
              if (sameInstance(gst, gst2)) {
                try { fsImpl.unlinkSync(guardPath); }
                catch (unlinkError) { if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError; }
              }
            }
          }
          expireOrSpin();
          continue;
        }
        // 守卫件已创建：写入本实例 pid 载荷；写失败＝清掉自建守卫并上抛（不留空守卫阻塞他者）。
        try {
          fsImpl.writeFileSync(gfd, guardToken);
        } catch (writeError) {
          try { fsImpl.closeSync(gfd); } catch { /* close 失败不改判定 */ }
          try { fsImpl.unlinkSync(guardPath); } catch { /* 清理失败不改判定 */ }
          throw writeError;
        }
        try { fsImpl.closeSync(gfd); } catch { /* close 失败不改判定 */ }
        return;
      }
    };
    for (;;) {
      acquireGuard();
      try {
        let fd;
        try {
          fd = fsImpl.openSync(lockPath, 'wx');
        } catch (error) {
          if (!error || error.code !== 'EEXIST') throw error;
          let st = null;
          try { st = fsImpl.statSync(lockPath); }
          catch (statError) {
            // 锁文件刚消失（ENOENT）＝可恢复态，落回 deadline 闸继续；
            //   其余错误（EPERM/EBUSY 等）不可恢复，上抛交调用方，不得静默自旋绕过 deadline。
            if (!statError || statError.code !== 'ENOENT') throw statError;
          }
          if (st && Date.now() - (st.mtimeMs || 0) > staleMs) {
            // 回收侧（守卫内）：重读复核锁仍是原观测实例（同实例＋同内容）且持有者已死
            //   （ESRCH/本进程历史死件）后直接 unlinkSync(lockPath)——取消旧 rename 隔离移走
            //   公共锁的方案，无锁空窗由守卫段互斥关闭；缺 pid 载荷/不可解析/持有者存活/内容漂移
            //   一律 fail-closed EAGAIN（绝不按龄盲收非空锁，绝不删他者活锁）；零字节锁件＝崩溃未发布残件，龄闸已过＋同实例＋内容双读核验下可回收。
            let observed = null;
            try { observed = fsImpl.readFileSync(lockPath, 'utf8'); }
            catch (readError) { if (!readError || readError.code !== 'ENOENT') throw readError; }
            let st2 = null;
            try { st2 = fsImpl.statSync(lockPath); }
            catch (statError) { if (statError && statError.code !== 'ENOENT') throw statError; }
            if (observed !== null && sameInstance(st, st2)) {
              let reread = null;
              try { reread = fsImpl.readFileSync(lockPath, 'utf8'); }
              catch (readError) { if (!readError || readError.code !== 'ENOENT') throw readError; }
              if (observed !== reread) {
                const e = new Error('policy-lock-reclaim-drift（锁在观测与复核之间被替换，不回收）');
                e.code = 'EAGAIN';
                throw e;
              }
              if (observed === '') {
                // 零字节锁件＝openSync 与 holderToken 写入之间的崩溃残件（从未发布——已发布
                //   持有者必携完整 JSON token；龄闸已过＋同实例核验＋内容双读核验均通过），
                //   回收后落回获取流程（与本分支尾部的重试形态一致）。
                try { fsImpl.unlinkSync(lockPath); }
                catch (unlinkError) { if (unlinkError && unlinkError.code !== 'ENOENT') throw unlinkError; }
                expireOrSpin();
                continue;
              }
              const holderPid = parseHolderPid(observed);
              if (holderPid === null) {
                const e = new Error('policy-lock-stale-without-pid（缺 pid 载荷，fail-closed 不按龄盲收）');
                e.code = 'EAGAIN';
                throw e;
              }
              if (!isDeadHolder(holderPid)) {
                const e = new Error('policy-lock-holder-alive（持有者存活，不回收: pid=' + holderPid + '）');
                e.code = 'EAGAIN';
                throw e;
              }
              try { fsImpl.unlinkSync(lockPath); }
              catch (unlinkError) { if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError; }
            }
          }
          expireOrSpin();
          continue;
        }
        // 获锁（守卫内）：holderToken 完整写入成功后才进入 fn()；写失败＝关闭 fd＋
        //   unlink 本进程自建锁件后原错误上抛（调用方重试），杜绝「空锁在场」被误判。
        try {
          fsImpl.writeFileSync(fd, holderToken);
        } catch (writeError) {
          try { fsImpl.closeSync(fd); } catch { /* close 失败不改判定 */ }
          try { fsImpl.unlinkSync(lockPath); } catch { /* 清理失败不改判定 */ }
          throw writeError;
        }
        try {
          return fn();
        } finally {
          try { fsImpl.closeSync(fd); } catch { /* close 失败不改判定 */ }
          try {
            let cur = null;
            try { cur = fsImpl.readFileSync(lockPath, 'utf8'); } catch { cur = null; }
            if (cur === holderToken) fsImpl.unlinkSync(lockPath);
          } catch { /* 锁件删除失败：stale+死持有者 pid 回收兜底 */ }
        }
      } finally {
        releaseGuard();
      }
    }
  }

  const api = Object.freeze({ createRevisions, followJob, persistAtomic, withPolicyLock });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.WebuiState = api;
})();