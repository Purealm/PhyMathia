#!/usr/bin/env node
/**
 * 前端跨文件顶层 function 重名守卫（L6-11~13）。
 *
 * app.js 由多个经典脚本按顺序拼接而成，跨文件顶层 `function foo()` 重名会静默
 * 互相覆盖（无 SyntaxError，极难排查）。本脚本用 TypeScript AST 扫描 src/static/js/
 * 顶层函数声明，按主包与 viewer 包口径分别检查跨文件重名。
 *
 * 用法：
 *   node scripts/gates/check_dup_functions.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const JS_DIR = path.join(ROOT, 'src', 'static', 'js');

const files = fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js')).sort();
// 排除 viewer 专用文件，主包内跨文件顶层 function 不得重名
function scanGroup(groupName, groupFiles) {
  const seen = new Map(); // name -> [{ file, line }]
  for (const file of groupFiles) {
    const src = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.name.text) {
        const name = stmt.name.text;
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart()).line + 1;
        if (!seen.has(name)) seen.set(name, []);
        seen.get(name).push({ file, line });
      }
    }
  }
  const dups = [];
  for (const [name, locs] of seen.entries()) {
    const uniqueFiles = new Set(locs.map((l) => l.file));
    if (uniqueFiles.size > 1) dups.push({ group: groupName, name, locs });
  }
  return { count: seen.size, dups };
}

const appFiles = files.filter((f) => !f.startsWith('viewer-'));
const viewerFiles = files.filter((f) => f.startsWith('viewer-'));
const appRes = scanGroup('app', appFiles);
const viewerRes = scanGroup('viewer', viewerFiles);
const allDups = [...appRes.dups, ...viewerRes.dups];

if (allDups.length) {
  console.error(`[check_dup_functions] 发现 ${allDups.length} 个跨文件顶层 function 重名：`);
  for (const d of allDups) {
    console.error(`  [${d.group}] ${d.name}: ${d.locs.map((l) => `${l.file}:${l.line}`).join(', ')}`);
  }
  process.exit(1);
}

console.log(`✓ [check_dup_functions] app ${appFiles.length} 文件(${appRes.count} 函数) + viewer ${viewerFiles.length} 文件(${viewerRes.count} 函数)，0 个跨文件重名`);
