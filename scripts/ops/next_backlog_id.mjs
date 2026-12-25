#!/usr/bin/env node
// backlog 取号工具（替代手敲 grep|sort 管道，同时查正文与归档防止归档反超）。
// 用法：node scripts/ops/next_backlog_id.mjs [--max] [--root DIR]
//   默认输出「下一个可用数字编号」（max+1，裸数字便于 $(...) 取用）；
//   加 --max 只输出当前最大编号。兼容 `- **634**`、`- **T156**` 等带前缀写法（只取数字部分）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const root = path.resolve(opt('root', path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')));

const files = ['docs/backlog.md', 'docs/backlog-archive.md'];
let max = 0;
let found = 0;
for (const rel of files) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) continue;
  found++;
  const text = fs.readFileSync(abs, 'utf8');
  for (const m of text.matchAll(/^- \*\*[A-Z]*(\d+)/gm)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
}

if (found === 0) {
  console.error(`❌ 找不到 ${files.join(' 或 ')}（root=${root}）`);
  process.exit(1);
}
console.log(String(argv.includes('--max') ? max : max + 1));
