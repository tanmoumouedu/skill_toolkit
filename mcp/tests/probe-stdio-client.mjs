// mcp/tests/probe-stdio-client.mjs —— 探针 stdio JSON-RPC 客户端单源（live-probe 消费）。
// 有界性：请求级截止时间、子进程 exit/error 全量 reject、重复 id 仅拒本次（不写 stdin、
//   不动原 pending）、close 幂等；stdout 流层 setEncoding('utf8') 保证跨 chunk 多字节完整。
export function createStdioProbeClient(child, opts) {
  const options = opts || {};
  const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) ? options.requestTimeoutMs : 15000;
  const pending = new Map();
  let buf = '';
  let closed = false;
  const rejectAll = (reason) => {
    for (const [, p] of pending) {
      try { clearTimeout(p.timer); } catch { /* noop */ }
      p.reject(reason);
    }
    pending.clear();
  };
  // UTF-8 分帧解码：流层 setEncoding 经 StringDecoder 持有跨 chunk 的半字符字节，
  //   逐 chunk 隐式 toString 会在多字节字符中间断裂产生 U+FFFD（中文关键词匹配假红）。
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    const L = buf.split('\n'); buf = L.pop();
    for (const l of L) {
      if (!l.trim()) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (pending.has(m.id)) {
        const p = pending.get(m.id);
        try { clearTimeout(p.timer); } catch { /* noop */ }
        pending.delete(m.id);
        p.resolve(m);
      }
    }
  });
  child.on('exit', () => rejectAll(new Error('probe-child-exit')));
  child.on('error', (e) => rejectAll(e || new Error('probe-child-error')));
  if (child.stdin) child.stdin.on('error', () => { /* pending 截止时间/exit reject 兜底 */ });
  const send = (o) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('probe-client-closed')); return; }
    // 重复 id：拒绝并立即返回本次调用——不写 stdin、不触碰原 pending 条目
    //   （原请求仍接收自己的响应）；id 不复用亦天然杜绝超时后的迟到响应被误关联到新请求。
    if (pending.has(o.id)) { reject(new Error('probe-duplicate-id')); return; }
    const timer = setTimeout(() => {
      if (pending.has(o.id)) { pending.delete(o.id); reject(new Error('probe-request-timeout')); }
    }, requestTimeoutMs);
    pending.set(o.id, { resolve, reject, timer });
    try { child.stdin.write(JSON.stringify(o) + '\n'); }
    catch (e) { if (pending.has(o.id)) { clearTimeout(timer); pending.delete(o.id); reject(e); } }
  });
  const close = () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('probe-client-closed'));
    try { child.kill(); } catch { /* 已退出则忽略 */ }
  };
  return { send, close };
}
