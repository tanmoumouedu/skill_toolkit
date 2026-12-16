// build-status-badges.mjs — 状态评论徽章/图标资产生成器（一次性入库，产物冻结）
// 运行：node checks/build-status-badges.mjs   产物：.github/assets/badges/*.svg
// 规则：统一两段式 flat（左 label #555 + 右 value 原色，rx=3，顶部 #bbb 高光）；文本 HTML 实体转义防注入；
//       图标为 octicon 官方 path 着色 #57606a；新增枚举必须连资产一起补（缺文件名映射即抛错）。
import { mkdirSync, lstatSync, openSync, closeSync, writeSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'assets', 'badges');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// 画布宽度按逐字符实际渲染宽度计算（防首尾缺字）：全角字符（CJK）宽≈字号 11px，
// 半角（ASCII）宽≈0.66×字号；再留左右 padding 12px。禁止按固定系数估——中文标签
// 曾因按 ASCII 系数估宽被视口裁剪首尾（实测缺陷）。
const textWidth = (s, fontSize) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e7f ? fontSize : fontSize * 0.66), 0);
// 两段式（对齐 shields.io ?style=flat）：左 label 固定 #555，右 value 用原色，圆角 rx=3，
// 顶部 #bbb 10% 高光渐变；文件名不变，仅改 SVG 内容（与 labeler BADGE_FILES 逐字契约不动）。
const twoTone = (label, value, color) => {
  const fontSize = 11;
  const lw = Math.ceil(textWidth(label, fontSize)) + 12;
  const vw = Math.ceil(textWidth(value, fontSize)) + 12;
  const w = lw + vw;
  const h = 20;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" role="img" aria-label="${esc(label)}: ${esc(value)}"><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${w}" height="${h}" rx="3"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="${h}" fill="#555"/><rect x="${lw}" width="${vw}" height="${h}" fill="#${color}"/><rect width="${w}" height="${h}" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${fontSize}"><text x="${lw / 2}" y="14">${esc(label)}</text><text x="${lw + vw / 2}" y="14">${esc(value)}</text></g></svg>`;
};
const ICONS = {
  'icon-git-pull-request': "M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z",
  'icon-tasklist': "M2 2h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm4.655 8.595a.75.75 0 0 1 0 1.06L4.03 14.28a.75.75 0 0 1-1.06 0l-1.5-1.5a.749.749 0 0 1 .326-1.275.749.749 0 0 1 .734.215l.97.97 2.095-2.095a.75.75 0 0 1 1.06 0ZM9.75 2.5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm0 5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm0 5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm-7.25-9v3h3v-3Z",
  'icon-pencil': "M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61Zm.176 4.823L9.75 4.81l-6.286 6.287a.253.253 0 0 0-.064.108l-.558 1.953 1.953-.558a.253.253 0 0 0 .108-.064Zm1.238-3.763a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354Z",
  'icon-file': "M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z",
  'icon-link-external': "M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.854-1h4.146a.25.25 0 0 1 .25.25v4.146a.25.25 0 0 1-.427.177L13.03 4.03 9.28 7.78a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042l3.75-3.75-1.543-1.543A.25.25 0 0 1 10.604 1Z",
  'icon-code': "m11.28 3.22 4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734L13.94 8l-3.72-3.72a.749.749 0 0 1 .326-1.275.749.749 0 0 1 .734.215Zm-6.56 0a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L2.06 8l3.72 3.72a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L.47 8.53a.75.75 0 0 1 0-1.06Z",
  'icon-issue-opened': "M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z M8 0a8 8 0 1 1 0 16A8 8 0 1 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 1 0-13 0Z",
  'icon-link': "M7.775 3.275a.75.75 0 0 0 1.06 1.06l1.25-1.25a2 2 0 1 1 2.83 2.83l-2.5 2.5a2 2 0 0 1-2.83 0 .75.75 0 0 0-1.06 1.06 3.5 3.5 0 0 0 4.95 0l2.5-2.5a3.5 3.5 0 0 0-4.95-4.95l-1.25 1.25Zm-4.69 9.64a2 2 0 0 1 0-2.83l2.5-2.5a2 2 0 0 1 2.83 0 .75.75 0 0 0 1.06-1.06 3.5 3.5 0 0 0-4.95 0l-2.5 2.5a3.5 3.5 0 0 0 4.95 4.95l1.25-1.25a.75.75 0 0 0-1.06-1.06l-1.25 1.25a2 2 0 0 1-2.83 0Z",
};
// 与 labeler BOT_STATE_META / BOT_RISK_LABELS / AUTOFILL_META 逐字同步（单一事实源在 labeler，此处为冻结镜像；改任一侧必须同步另一侧；结论徽章常量已随整排移除删除）
const BADGES = [
  // [file, label, value, color] — label 左 #555、value 右原色（统一 flat 两段式，含原 plastic 组）
  ['状态-缺席-8c959f', '状态', '缺席', '8c959f'],
  ['状态-跳过审查-8c959f', '状态', '跳过审查', '8c959f'],
  ['状态-审查中-d97706', '状态', '审查中', 'd97706'],
  ['状态-审查完成-2da44e', '状态', '审查完成', '2da44e'],
  ['状态-审查失败-crimson', '状态', '审查失败', 'dc3545'],
  ['状态-需人工触发-d97706', '状态', '需人工触发', 'd97706'],
  ['风险评级-高-d93f0b', '风险评级', '高', 'd93f0b'],
  ['风险评级-中-d97706', '风险评级', '中', 'd97706'],
  ['风险评级-低-2da44e', '风险评级', '低', '2da44e'],
  // 结论徽章整排移除：结论徽章 6 枚 + 风险等级徽章 4 枚删除；
  //   跨 bot 汇总唯一事实源＝PR 标签，逐 bot 明细唯一事实源＝表格风险评级列。
  ['已更新-teal', '自动填充', '已更新', '00b8a9'],
  ['已生成_但head过期-purp', '自动填充', '已生成 但head过期', '9d7cd8'],
  ['未生成-blueviolet', '自动填充', '未生成', '8a2be2'],
  ['失败-crimson', '自动填充', '失败', 'dc3545'],
];
let assetTmpSeq = 0;
// 逐祖先段 lstat 谓词——任一段为符号链接即抛 asset-path-symlink。
//   ENOENT 段不得中断核验：目录不存在恰是"尚未 mkdir 的首建场景"，其祖先链仍可能穿
//   经链接段（outDir 缺失于 junction 之下时，旧 break 语义会漏检上层链接、随后
//   mkdirSync 经链接建目录）——缺失段沿父链上行续查至根/至第一个已存在祖先的正常链。
//   合法首建（祖先全为真实目录或全不存在）零波及：正对照
//   `badges-generate-missing-outdir-first-create-ok`（两级嵌套不存在 outDir 首建成功）即该形态的回归钉。
function symlinkFreeAncestors(absPath) {
  let dir = dirname(resolve(absPath));
  for (;;) {
    let st;
    try { st = lstatSync(dir); }
    catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
      const up = dirname(dir);
      if (up === dir) return; // 已到盘根仍不存在：合法首建
      dir = up;              // 缺失段上行续查（不得 break）
      continue;
    }
    if (st.isSymbolicLink()) throw new Error('asset-path-symlink: ' + dir);
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
// 受限资产写入口（徽章与图标两循环共用）：写入前逐祖先段核验（共用谓词，含缺失段上行
//   续查）；同目录 O_EXCL 独占临时件写入后原子 rename 替换（rename 换目录项本身，不穿透
//   写既有符号链接目标）；失败清临时件、旧目标逐字不变。
export function constrainedWriteAsset(absPath, data) {
  symlinkFreeAncestors(absPath);
  const tmp = absPath + '.tmp-' + process.pid + '-' + (assetTmpSeq += 1);
  const fd = openSync(tmp, 'wx');
  try {
    writeSync(fd, data);
    closeSync(fd);
  } catch (e) {
    try { closeSync(fd); } catch { /* fd 可能已关闭 */ }
    try { unlinkSync(tmp); } catch { /* 清理失败不改判定 */ }
    throw e;
  }
  try { renameSync(tmp, absPath); } catch (e) { try { unlinkSync(tmp); } catch { /* 清理失败不改判定 */ } throw e; }
}

// 生成全部徽章/图标资产至给定目录（默认冻结产物目录）；返回自检失败计数。
export function generateBadges(outDir = OUT) {
  // 建目录前祖先核验——自 outDir 起逐段 lstat，缺失段沿父链上行续查
  //   至真实祖先（首建路径合法＝全链无链接段才放行），命中链接段即抛，此时 mkdirSync
  //   未执行、零目录副作用。
  symlinkFreeAncestors(join(outDir, 'generate-precheck.svg'));
  mkdirSync(outDir, { recursive: true });
  let failures = 0;
  for (const [file, label, value, color] of BADGES) {
    const svg = twoTone(label, value, color);
    // 自检：画布宽必须 ≥ 左 label 实测宽 + 右 value 实测宽 + 24 总 padding（防首尾缺字回归）。
    const m = svg.match(/width="(\d+)"/);
    const w = Number(m?.[1] || 0);
    const need = Math.ceil(textWidth(label, 11)) + Math.ceil(textWidth(value, 11)) + 24;
    if (w < need) { console.error(`FAIL ${file}: canvas=${w} < text=${need}`); failures += 1; }
    // 输出文件名统一 -flat 后缀，与 labeler BADGE_FILES 登记表及工作流 BADGE() 引用逐字一致。
    constrainedWriteAsset(join(outDir, `${file}-flat.svg`), svg);
  }
  for (const [name, d] of Object.entries(ICONS)) {
    constrainedWriteAsset(join(outDir, `${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="${d}" fill="#57606a"/></svg>`);
  }
  console.log(`WROTE ${BADGES.length} badges + ${Object.keys(ICONS).length} icons -> ${outDir}`);
  return failures;
}

// HEAD 徽章模板（运行时按 sha 动态绘制写入的形态锚，本脚本不产出）
const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (invokedDirectly) {
  const failures = generateBadges();
  if (failures > 0) { console.error(`FAILURES=${failures}`); process.exitCode = 1; }
}
