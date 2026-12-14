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
        if (response.status === 404 || response.status === 410) return { message: '作业已失效，请重新运行' };
        if (!response.ok && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) return { message: '作业状态请求被拒绝' };
        if (response.ok) {
          const job = await response.json();
          if (!isCurrent()) return { stale: true };
          if (job?.status === 'done' || job?.status === 'error') {
            return Number.isInteger(job.exitCode) ? { job } : { message: '作业结束，未取得进程退出码' };
          }
          if (job?.status === 'running') { failures = 0; continue; }
        }
      } catch { /* 单次读取失败计入连续次数 */ }
      if (!isCurrent()) return { stale: true };
      if (++failures >= 3) return { message: '无法读取作业状态，请重新运行' };
    }
    return { stale: true };
  }
  // 1391：原子持久化单源——每次提交独占唯一临时文件名（调用方供给随机 nonce），
  //   旧目标字节在新字节完整落位前全程在场；失败清理临时件并上抛。固定共享 .tmp
  //   路径会令并发保存互踩（后写截断先写、rename ENOENT 崩溃或半写字节入正名）。
  //   fsImpl/nonce 参数化：零模块级依赖，浏览器环境可加载（persistAtomic 仅 node 侧消费）。
  function persistAtomic(fsImpl, targetPath, bytes, nonce) {
    const tmpPath = targetPath + '.tmp-' + String(nonce);
    try {
      fsImpl.writeFileSync(tmpPath, bytes);
      fsImpl.renameSync(tmpPath, targetPath);
    } catch (error) {
      try { fsImpl.unlinkSync(tmpPath); } catch { /* 清理失败不改判定 */ }
      throw error;
    }
  }
  // 1394：跨进程临界区锁单源——'wx' 独占创建；EEXIST 有界自旋，mtime 龄超 staleMs 回收重试；
  //   超时抛 EAGAIN（调用方映射 429）；fn 抛错/异常必在 finally 释放（不留死锁）。
  //   fsImpl 参数化与 persistAtomic 同款（零模块级 fs 依赖，浏览器环境可加载）。
  function withPolicyLock(fsImpl, lockPath, fn, opts) {
    const options = opts || {};
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 30000;
    const spinMs = 25;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let fd; // catch 各路径恒 throw/continue——到达 finally 时 fd 必已赋值
      try {
        fd = fsImpl.openSync(lockPath, 'wx');
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        let st;
        try { st = fsImpl.statSync(lockPath); } catch { continue; } // 锁文件刚消失 → 立即重试
        if (Date.now() - (st.mtimeMs || 0) > staleMs) {
          try { fsImpl.unlinkSync(lockPath); } catch { /* 回收失败：继续自旋重试 */ }
          continue;
        }
        if (Date.now() >= deadline) { const e = new Error('policy-lock-timeout'); e.code = 'EAGAIN'; throw e; }
        const waitUntil = Math.min(deadline, Date.now() + spinMs);
        while (Date.now() < waitUntil) { /* 有界同步自旋（本地单用户工具，等待毫秒级） */ }
        continue;
      }
      try {
        return fn();
      } finally {
        try { fsImpl.closeSync(fd); } catch { /* close 失败不改判定 */ }
        try { fsImpl.unlinkSync(lockPath); } catch { /* 锁件删除失败：stale 龄回收兜底 */ }
      }
    }
  }

  const api = Object.freeze({ createRevisions, followJob, persistAtomic, withPolicyLock });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.WebuiState = api;
})();