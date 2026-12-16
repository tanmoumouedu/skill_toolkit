'use strict';
const fs = require('fs');
const origOpenSync = fs.openSync;
const origCloseSync = fs.closeSync;
const origWriteFileSync = fs.writeFileSync;
const origWriteSync = fs.writeSync;
const fdPaths = new Map();
let fired = false;
const faultPath = (target) => typeof target === 'number' ? (fdPaths.get(target) || '') : String(target);
const injected = () => {
  const err = new Error('INJECTED ' + String(process.env.MCP_FS_FAULT_CODE || 'ENOSPC'));
  err.code = String(process.env.MCP_FS_FAULT_CODE || 'ENOSPC');
  return err;
};
const isLockPath = (p) => p.includes('.tmp-lock-');
const shouldFault = (target) => {
  const needle = String(process.env.MCP_FS_FAULT_MATCH || '');
  const p = faultPath(target);
  // 原子写故障注入只作用于目标/临时件写盘，绝不命中锁获取（锁文件名含目标基名，须排除）。
  return !fired && !!needle && !isLockPath(p) && p.includes(needle);
};
fs.openSync = function (p, flags, mode) {
  const fd = origOpenSync.call(fs, p, flags, mode);
  fdPaths.set(fd, String(p));
  return fd;
};
fs.closeSync = function (fd) {
  fdPaths.delete(fd);
  return origCloseSync.call(fs, fd);
};
fs.writeFileSync = function (target, data, options) {
  if (shouldFault(target)) {
    fired = true;
    origWriteFileSync.call(fs, target, 'PARTIAL', options);
    throw injected();
  }
  return origWriteFileSync.call(fs, target, data, options);
};
fs.writeSync = function (fd, buffer, offset, length, position) {
  if (shouldFault(fd)) {
    fired = true;
    const partial = Buffer.from('PARTIAL');
    origWriteSync.call(fs, fd, partial, 0, partial.length, position);
    throw injected();
  }
  return origWriteSync.call(fs, fd, buffer, offset, length, position);
};
