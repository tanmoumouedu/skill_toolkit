// 计划 Files 表解析单一事实源：从计划正文派生「代码 Create/Modify 文件集」。
// 供 replacement-contract 与 final-review-contract 共用，
// 杜绝两处各写一套判定而漂移。
import path from 'node:path';
import { scanFences } from './invariants.mjs';
import { FILES_HEADING_RE, splitUnescapedTableRow } from './governance-schema.mjs';

// 与 governance-schema.mjs 的倒置口径同源：扩展名非空且不在文档白名单即计代码；
//   无扩展名恒 false（README 等不入代码集）；白名单比对大小写不敏感。
const DOC_EXT = new Set(['.md', '.txt', '.rst', '.adoc']);

export function isCodePath(p) {
  const ext = path.extname(String(p)).toLowerCase();
  if (ext === '') return false;
  return !DOC_EXT.has(ext);
}

function normSlash(p) { return String(p).replace(/\\/g, '/').replace(/^\.\//, ''); }

// Files 节标题判定单源＝governance-schema FILES_HEADING_RE（计划 2.2a/2.3a，消除多卷分叉）：
//   支持 `## Files`、编号 `## 2 Files`、多级编号 `## 4.1 Files`、`## Files清单/声明` 变体；
//   标题后须非单词/汉字/连字符续接。

// 抓全部 Files 节（多节合并，与 attack-ledger filesSectionsOf 同口径）：每个 `## Files` 标题开启一节，
//   至下一个非 Files 的 `## ` 标题（不含）结束；围栏内示例不计正式清单——复用 invariants.mjs 的
//   CommonMark 围栏状态机（与 final-review-contract/governance-schema 同源），未闭合围栏其后一律
//   视为围栏内（fail-closed）。返回节数组（每节 { lines, fenced }）。
function filesSections(text) {
  const source = String(text || '');
  const lines = source.split(/\r?\n/);
  const { pairs, unclosed } = scanFences(source);
  const fenced = new Array(lines.length).fill(false);
  for (const pair of pairs) {
    const start = Math.max(0, pair.openLine - 1);
    const end = Math.min(lines.length - 1, pair.closeLine - 1);
    for (let i = start; i <= end; i += 1) fenced[i] = true;
  }
  for (const openLine of unclosed) {
    for (let i = Math.max(0, openLine - 1); i < lines.length; i += 1) fenced[i] = true;
  }
  const sections = [];
  let s = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const trimmed = lines[i].trim();
    if (s === -1) { if (FILES_HEADING_RE.test(trimmed)) s = i; continue; }
    if (/^## (?!#)/.test(trimmed)) {
      sections.push({ lines: lines.slice(s + 1, i), fenced: fenced.slice(s + 1, i) });
      s = FILES_HEADING_RE.test(trimmed) ? i : -1;
    }
  }
  if (s !== -1) sections.push({ lines: lines.slice(s + 1), fenced: fenced.slice(s + 1) });
  return sections;
}

// 解析全部 Files 节内表格行与 `**Test**：` 行（按 Create/Modify 小节标注 kind），
// 返回 { entries, codeFiles, hasCode }。数据行首尾管道可省——无首管道行照常采集反引号路径 token；
//   纯散文节（无数据行）自然产出空集。
export function parseFilesTables(text) {
  const sections = filesSections(text);
  if (sections.length === 0) return { entries: [], codeFiles: [], hasCode: false };
  const entries = [];
  let kind = 'other';
  for (const section of sections) {
    let fileCol = null;                                 // 表头登记的文件列索引（与 governance-schema 表头判定同源）
    for (let si = 0; si < section.lines.length; si += 1) {
      if (section.fenced[si]) continue;               // 围栏内示例行不入正式清单（与终结口径同源）
      const raw = section.lines[si];
      const line = raw.trim();
      if (/^\*\*Create\b/.test(line)) { kind = 'create'; fileCol = null; continue; }
      if (/^\*\*Modify\b/.test(line)) { kind = 'modify'; fileCol = null; continue; }
      if (/^\*\*Test\b/.test(line)) { fileCol = null; continue; } // **Test** 行由下方专路采集，避免双计
      if (!line.includes('|')) continue;              // 数据行须含表格分隔（首尾管道可省，与 governance-schema 同规）
      const body = splitUnescapedTableRow(line);
      if (body.length === 0 || body.every((c) => /^:?-+:?$/.test(c))) continue;   // 分隔行 |---|---|
      // 表头登记：整行无反引号且存在文件列表头 → 记录文件列；登记后数据行仅从该列提取，
      //   说明/改动列中被反引号包裹的代码标识符不再冒充声明文件（防 code-file-not-frozen 误判）。
      const headerFileIdx = body.findIndex((c) => /^(?:文件|文件路径|路径|File|Path)$/i.test(c));
      if (headerFileIdx >= 0 && !body.some((c) => c.includes('`'))) { fileCol = headerFileIdx; continue; }
      if (/^(?:文件|文件路径|路径|File|Path)$/i.test(body[0] || '')) continue;    // 含反引号的异常表头行仍跳过
      const typedCode = body.some((c) => c === '代码');
      // 已确认列布局只取文件列；未登记表头回落整行扫描（无首管道多文件行保留）。
      const scan = fileCol !== null && fileCol < body.length ? body[fileCol] : body.join(' ');
      for (const m of scan.matchAll(/`([^`]+)`/g)) {
        const p = normSlash(m[1]);
        if (!p || /\s/.test(p)) continue;             // 只取无空白路径 token
        entries.push({ path: p, kind, code: isCodePath(p) || typedCode });
      }
    }
    for (let si = 0; si < section.lines.length; si += 1) {
      if (section.fenced[si]) continue;
      const raw = section.lines[si];
      if (!/^\*\*Test\b/.test(raw.trim())) continue;
      for (const m of raw.matchAll(/`([^`]+)`/g)) {
        const p = normSlash(m[1]);
        if (p && !/\s/.test(p) && isCodePath(p)) entries.push({ path: p, kind: 'test', code: true });
      }
    }
  }
  const codeFiles = [];
  const seen = new Set();
  for (const e of entries) {
    if (e.code && !seen.has(e.path)) { seen.add(e.path); codeFiles.push(e.path); }
  }
  return { entries, codeFiles, hasCode: codeFiles.length > 0 };
}

export function hasCodeChanges(text) {
  return parseFilesTables(text).hasCode;
}