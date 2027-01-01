#!/usr/bin/env node
// 收尾一键自检：上下文预算 + 日志/摘要自检（有 docs 才查）+ 暂存区/工作区与本轮声明文件比对。
// 用法：node scripts/gates/finish_check.mjs [--date YYYY-MM-DD] [--files a,b,c] [--strict] [--no-git] [--root DIR]
//   --files        显式声明本轮文件清单（逗号分隔，可重复传）；不传则读当日日志最后一段「本轮文件清单」
//   --strict       连工作区未暂存的未声明改动也判失败（默认只提醒，避免并行会话互相误红）
//   默认判红规则：上下文预算超、日志摘要/当日日志缺（仅当 docs 存在）、暂存区混入未声明文件。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const root = path.resolve(opt('root', path.join(scriptDir, '..', '..')));
const pad = n => String(n).padStart(2, '0');
const now = new Date();
const date = opt('date', `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
const strict = argv.includes('--strict');

let failed = false;

// 1. 上下文预算（脚本自身已对不存在的文件做跳过）
console.log('— 1/3 上下文预算 —');
const ctx = spawnSync(process.execPath, [path.join(scriptDir, 'check_context_budget.mjs'), '--root', root], { stdio: 'inherit' });
if (ctx.status !== 0) failed = true;

// 2. 日志与摘要（无 docs 或摘要文件不存在时跳过；check_daily_summary 内部缺文件会 fail，故先判存在）
console.log('— 2/3 日志与摘要收尾自检 —');
const year = date.slice(0, 4);
const summaryFile = path.join(root, 'docs', '日志', year, '日志摘要.md');
if (fs.existsSync(summaryFile)) {
  const r = spawnSync(process.execPath, [path.join(scriptDir, 'check_daily_summary.mjs'), date, root], { stdio: 'inherit' });
  if (r.status !== 0) failed = true;
} else {
  console.log(`  ⚠️  未找到 ${path.relative(root, summaryFile)}，跳过日志/摘要检查（无 docs 环境）`);
}

// 3. Git 文件范围核对（同时覆盖根仓与独立 docs 子仓，统一以仓库根相对路径表示）
console.log('— 3/3 本轮文件范围核对 —');
if (argv.includes('--no-git')) {
  console.log('  （--no-git 跳过）');
} else {
  const gitOut = (cwd, args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout : null;
  };

  const collectStatus = (dir, prefix = '') => {
    const out = gitOut(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (out === null) return null;
    const tokens = out.split('\0').filter(Boolean);
    const staged = [];
    const unstaged = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const x = t[0];
      const y = t[1];
      const rel = prefix + t.slice(3);
      if (x === 'R' || x === 'C') i++; // 跳过重命名原路径 token
      if (x !== ' ' && x !== '?') staged.push(rel);
      if ((y !== ' ' && y !== '?') || x === '?') unstaged.push(rel);
    }
    return { staged, unstaged };
  };

  const repos = [[root, '']];
  if (fs.existsSync(path.join(root, 'docs', '.git'))) repos.push([path.join(root, 'docs'), 'docs/']);

  let allStaged = [];
  let allUnstaged = [];
  let gitOk = true;
  for (const [dir, prefix] of repos) {
    const res = collectStatus(dir, prefix);
    if (!res) { gitOk = false; continue; }
    allStaged = allStaged.concat(res.staged);
    allUnstaged = allUnstaged.concat(res.unstaged);
  }

  if (!gitOk) {
    console.log('  ⚠️  git status 读取失败（可能非 git 仓库），跳过文件范围核对');
  } else {
    // 声明清单：优先 --files（可重复/逗号分隔），否则解析当日日志最后一段「本轮文件清单」里的反引号路径
    let declared = argv.reduce((acc, cur, i) => {
      if (cur === '--files' && argv[i + 1]) return acc.concat(argv[i + 1].split(','));
      return acc;
    }, []).map(s => s.trim()).filter(Boolean);

    if (!declared.length) {
      const logFile = path.join(root, 'docs', '日志', year, `${date}.md`);
      if (fs.existsSync(logFile)) {
        const lines = fs.readFileSync(logFile, 'utf8').split('\n');
        let start = -1;
        for (let i = 0; i < lines.length; i++) {
          if (/^#{2,4}\s+.*本轮文件清单/.test(lines[i])) start = i;
        }
        if (start >= 0) {
          for (let i = start + 1; i < lines.length && !/^#{1,4}\s/.test(lines[i]); i++) {
            for (const m of lines[i].matchAll(/`([^`\n]+)`/g)) {
              const tok = m[1].trim();
              // 只收像文件路径的反引号项（支持中文目录；排除 `npm run ...` 等带空格命令）
              if (/^[^\s`*（）()、，；：]+\.[A-Za-z0-9]+$/.test(tok)) declared.push(tok);
            }
          }
        }
      }
    }
    const allow = new Set(declared);
    const uniq = arr => [...new Set(arr)];
    const undeclaredStaged = uniq(allStaged.filter(f => !allow.has(f)));
    const undeclaredUnstaged = uniq(allUnstaged.filter(f => !allow.has(f)));
    const declaredHit = uniq([...allStaged, ...allUnstaged].filter(f => allow.has(f)));

    if (!allow.size) {
      console.log(`  ⚠️  未找到 ${date} 当日日志的「本轮文件清单」（也未传 --files），跳过比对`);
    } else {
      console.log(`  声明文件 ${allow.size} 个；其中当前有改动 ${declaredHit.length} 个`);
      if (undeclaredStaged.length) {
        failed = true;
        console.log(`  ❌ 暂存区有 ${undeclaredStaged.length} 个未声明文件（疑似捎带他人改动，请先 git restore --staged）：`);
        for (const f of undeclaredStaged.slice(0, 30)) console.log(`     - ${f}`);
      } else {
        console.log('  ✓ 暂存区无未声明文件');
      }
      if (undeclaredUnstaged.length) {
        console.log(`  ⚠️  工作区（未暂存/未跟踪）另有 ${undeclaredUnstaged.length} 个未声明改动${strict ? '（--strict 判红）' : '（多为并行会话改动或临时产物，提交时只 add 自己的文件）'}：`);
        for (const f of undeclaredUnstaged.slice(0, 30)) console.log(`     - ${f}`);
        if (undeclaredUnstaged.length > 30) console.log(`     … 其余 ${undeclaredUnstaged.length - 30} 个省略`);
        if (strict) failed = true;
      }
    }
  }
}

if (failed) {
  console.log('❌ finish:check 未通过');
  process.exit(1);
}
console.log('✓ finish:check 通过');
