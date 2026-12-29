#!/usr/bin/env node
/**
 * D-L6-9 / L6-15 主手册「现行口径速查卡」轻量检查（backlog #648）。
 *
 * 检查对象：docs/dev/{canvas-modules,harness,models-api}.md
 * 规则（总账 13.1-7 与 D-L6-9：每份主手册顶部唯一速查卡 ≤50 行 / ≤3000 字，历史节不删）：
 *   1. 存在 `## 现行口径速查卡` 二级标题且全文唯一，并且是该文件第一个 `## ` 二级标题（位于顶部）；
 *   2. 卡片区块＝从该标题行起到下一个任意级别 Markdown 标题（`## `～`###### `）前（去末尾空行）：
 *      行数 ≤ 50、字符数（JS length 字符口径，非字节，与 check_context_budget 一致）≤ 3000；
 *   3. 关键结构锚点（不钉死易变业务数值，防脆弱）：
 *      - 卡内至少 3 条 `- ` 列表项（非空壳）；
 *      - 冲突优先级声明锚「以本卡」；
 *      - 封版裁决追溯锚「review-verdicts」；
 *      - 历史节不删：卡片之后仍存在至少一个 `## ` 历史二级章节。
 *
 * 无 docs 环境回退（对齐 check_context_budget.mjs / AGENTS 硬规则 4）：
 *   当 `docs/dev/` 目录不存在（主仓独立 checkout / CI 无 docs 仓）时打印 ⚠️ 并 exit 0；
 *   一旦 `docs/dev/` 存在，则三份手册必须齐全且全部达标。
 *
 * 用法：
 *   node scripts/gates/check_quick_cards.mjs            校验（并入 npm run verify）
 *   node scripts/gates/check_quick_cards.mjs --self-test 内置规则自测
 *   node scripts/gates/check_quick_cards.mjs --root DIR  指定仓库根目录
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const ROOT = path.resolve(opt('root', path.resolve(SCRIPT_DIR, '..', '..')));
const MANUALS = ['canvas-modules.md', 'harness.md', 'models-api.md'];
const CARD_TITLE = '## 现行口径速查卡';
export const MAX_LINES = 50;
export const MAX_CHARS = 3000;

// 纯函数：检查单份手册文本，返回 { ok, errors, stats }
export function inspectManual(text) {
  const errors = [];
  const lines = text.split(/\r?\n/);
  const cardIdxs = [];
  const h2Idxs = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t === CARD_TITLE) cardIdxs.push(i);
    if (l.startsWith('## ')) h2Idxs.push(i);
  });

  const stats = { lines: 0, chars: 0, bullets: 0, cardCount: cardIdxs.length };

  if (cardIdxs.length !== 1) {
    errors.push(`应有且仅有 1 个「${CARD_TITLE}」二级标题（实测 ${cardIdxs.length} 个）`);
    return { ok: false, errors, stats };
  }
  const cardIdx = cardIdxs[0];
  if (h2Idxs[0] !== cardIdx) {
    errors.push(`速查卡不在手册顶部（首个 ## 二级标题在第 ${h2Idxs[0] + 1} 行，速查卡在第 ${cardIdx + 1} 行）`);
  }

  let end = lines.length;
  for (let i = cardIdx + 1; i < lines.length; i++) {
    if (/^#{2,6}\s+\S/.test(lines[i])) { end = i; break; }
  }
  while (end > cardIdx + 1 && lines[end - 1].trim() === '') end--;

  const block = lines.slice(cardIdx, end).join('\n');
  stats.lines = end - cardIdx;
  stats.chars = block.length;
  stats.bullets = lines.slice(cardIdx + 1, end).filter((l) => /^\s*-\s+\S/.test(l)).length;

  if (stats.lines > MAX_LINES) errors.push(`速查卡行数超限：${stats.lines} 行 > ${MAX_LINES} 行`);
  if (stats.chars > MAX_CHARS) errors.push(`速查卡字数超限：${stats.chars} 字符 > ${MAX_CHARS} 字符（字符口径同 check:ctx）`);
  if (stats.bullets < 3) errors.push(`速查卡条目过少：${stats.bullets} 条 < 3 条`);
  if (!block.includes('以本卡')) errors.push('缺冲突优先级锚「以本卡」（须声明与本卡冲突处以本卡为准）');
  if (!block.includes('review-verdicts')) errors.push('缺封版裁决追溯锚「review-verdicts」');

  const laterH2 = h2Idxs.filter((i) => i > cardIdx);
  if (!laterH2.length) {
    errors.push('速查卡之后没有任何 `## ` 二级历史章节（D-L6-9 要求历史节不删只加指针）');
  }

  return { ok: errors.length === 0, errors, stats };
}

function runSelfTest() {
  const goodCard = [
    '# 手册标题', '',
    '> 触发说明', '',
    CARD_TITLE, '',
    '> 本卡（D-L6-9）冲突以本卡为准，见 `docs/dev/review-verdicts.md`。历史日期节保留不删。',
    '- 条目一：现行口径 A',
    '- 条目二：现行口径 B',
    '- 条目三：现行口径 C', '',
    '### 子节', '- 子节内容', '',
    '## 2026-09-21 历史章节', '- 历史内容保留',
  ].join('\n');

  const cases = [
    { name: '合格速查卡通过', text: goodCard, expectOk: true },
    { name: '缺速查卡报红', text: goodCard.replace(CARD_TITLE, '## 别的卡'), expectOk: false },
    { name: '重复速查卡报红', text: goodCard + '\n\n' + goodCard, expectOk: false },
    { name: '速查卡不在第一个二级标题报红', text: goodCard.replace('## 2026-09-21 历史章节', '## 前置历史').replace('# 手册标题', '# 手册标题\n\n## 更早章节'), expectOk: false },
    { name: '超过 50 行报红', text: goodCard.replace('- 条目三：现行口径 C', Array.from({ length: 50 }, (_, i) => `- 额外条目 ${i}`).join('\n')), expectOk: false },
    { name: '超过 3000 字报红', text: goodCard.replace('- 条目三：现行口径 C', '- 条目三：' + '长'.repeat(2950)), expectOk: false },
    { name: '删掉历史章节报红', text: goodCard.slice(0, goodCard.indexOf('## 2026-09-21 历史章节')), expectOk: false },
    { name: '缺裁决追溯锚报红', text: goodCard.replace('review-verdicts.md', 'README.md'), expectOk: false },
  ];
  let bad = 0;
  for (const c of cases) {
    const r = inspectManual(c.text);
    const pass = r.ok === c.expectOk;
    if (!pass) bad++;
    console.log(`  ${pass ? '✓' : '❌'} ${c.name}（ok=${r.ok}）`);
    if (!pass) console.log('     错误明细：', r.errors);
  }
  if (bad) { console.error(`[quick-cards] 自测失败 ${bad} 项`); process.exit(1); }
  console.log(`[quick-cards] 自测全部通过（${cases.length}/${cases.length}）`);
}

function main() {
  if (argv.includes('--self-test')) runSelfTest();

  const docsDir = path.join(ROOT, 'docs', 'dev');
  if (!fs.existsSync(docsDir)) {
    console.log('  ⚠️  docs/dev 目录不存在（无 docs 仓环境），跳过速查卡检查');
    return;
  }

  let failed = false;
  for (const name of MANUALS) {
    const rel = `docs/dev/${name}`;
    const abs = path.join(docsDir, name);
    if (!fs.existsSync(abs)) {
      console.error(`  ❌ ${rel} 不存在（docs/dev 已存在时三份主手册必须齐全）`);
      failed = true;
      continue;
    }
    const r = inspectManual(fs.readFileSync(abs, 'utf8'));
    const { lines, chars } = r.stats;
    if (r.ok) {
      console.log(`  ✓ ${rel} 速查卡 ${lines}/50 行，${chars}/3000 字符`);
    } else {
      failed = true;
      for (const e of r.errors) console.error(`  ❌ ${rel}: ${e}`);
    }
  }

  if (failed) {
    console.error('[quick-cards] ✗ 主手册速查卡检查未通过（D-L6-9）');
    process.exit(1);
  }
  console.log('✓ [quick-cards] 三本主手册速查卡检查通过（唯一顶部卡、≤50 行/≤3000 字、锚点齐、历史节保留）');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
