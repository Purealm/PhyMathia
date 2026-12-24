// 展开顶层 @import "./..." 的共享工具：供 build_frontend.mjs、style_debt.mjs、
// css_coverage.mjs 与前端冒烟统一读取拆分后的 CSS 入口文件，保证开发/构建/体检同源。
import fs from 'node:fs';
import path from 'node:path';

const IMPORT_RE = /^[ \t]*@import\s+(?:url\(\s*)?['"](\.[^'"]+)['"]\s*\)?\s*;\s*$/gm;

/**
 * 同步读取 CSS 入口文件并递归展开相对路径 @import。
 * @param {string} absPath CSS 文件绝对路径
 * @param {Set<string>} [seen] 防循环引用
 * @returns {string}
 */
export function readCssEntrySync(absPath, seen = new Set()) {
  const resolved = path.resolve(absPath);
  if (seen.has(resolved)) {
    throw new Error(`[css_entry] 检测到循环 @import: ${resolved}`);
  }
  seen.add(resolved);
  const src = fs.readFileSync(resolved, 'utf8');
  const dir = path.dirname(resolved);
  const expanded = src.replace(IMPORT_RE, (_match, rel) => {
    const child = path.resolve(dir, rel);
    return readCssEntrySync(child, new Set(seen));
  });
  return expanded;
}

/**
 * 按层叠顺序列出入口实际承载规则的叶子 CSS 文件。
 * 入口壳只剩 @import 与注释时不返回壳；含本地规则时一并返回。
 * 供 css_coverage 这类需要「规则偏移量归属真实源文件」的工具使用。
 * @param {string} absPath
 * @param {Set<string>} [seen]
 * @returns {string[]}
 */
export function listCssEntryFilesSync(absPath, seen = new Set()) {
  const resolved = path.resolve(absPath);
  if (seen.has(resolved)) {
    throw new Error(`[css_entry] 检测到循环 @import: ${resolved}`);
  }
  seen.add(resolved);
  const src = fs.readFileSync(resolved, 'utf8');
  const dir = path.dirname(resolved);
  const imports = [...src.matchAll(IMPORT_RE)];
  if (!imports.length) return [resolved];
  const files = [];
  for (const m of imports) {
    files.push(...listCssEntryFilesSync(path.resolve(dir, m[1]), new Set(seen)));
  }
  const localOnly = src.replace(IMPORT_RE, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (localOnly) files.push(resolved);
  return files;
}
