import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Git config 值序列化：外层统一加双引号，值内 \ " 换行/制表按 Git 语法转义，
// 防路径含引号打开行尾引用态或成对引号被剥离、#/; 被当注释。
export function serializeGitConfigValue(value) {
  return '"' + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t') + '"';
}

export function createFixtureGitEnv(parent = process.env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-git-'));
  const file = path.join(dir, 'global.config');
  const ignores = path.join(dir, 'git-ignore');
  const dispose = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    // 空配置不足以隔离——git 仍无条件读取 XDG 默认忽略文件（$XDG_CONFIG_HOME/git/ignore、
    //   ~/.config/git/ignore），宿主用户规则可泄漏进夹具仓库初始化（影响 git add . 集合），
    //   GIT_CONFIG_NOSYSTEM 不覆盖该路径。故写入规范 [core] 段并把 excludesFile 指向夹具
    //   目录内的空忽略文件（覆盖 XDG 默认路径），不改动开发者全局配置；路径以 '/' 分隔，
    //   Windows 下 git 同样可读。
    fs.writeFileSync(ignores, '', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(file, '[core]\n\texcludesFile = ' + serializeGitConfigValue(ignores.split(path.sep).join('/')) + '\n', { flag: 'wx', mode: 0o600 });
    // 宿主 branch-parity 控制键属测试夹具 env 隔离面——默认夹具须剔除，防止宿主导出该键时
    //   击穿 golden-behavior 三态用例的 unset 前提（三态用例显式展开传键的专项形态不受影响）。
    const FILTERED_EXACT_KEYS = new Set(['BRANCH_PARITY_PRODUCTS_ROOT']);
    const env = Object.fromEntries(Object.entries(parent).filter(
      ([key]) => !FILTERED_EXACT_KEYS.has(key) && !key.toUpperCase().startsWith('GIT_')));
    process.once('exit', dispose);
    return { ...env, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
  } catch (error) {
    dispose();
    throw error;
  }
}