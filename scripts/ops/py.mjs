#!/usr/bin/env node
// 项目虚拟环境 Python 解析器：统一入口，避开 WorkBuddy 沙箱 PATH 里的托管 Python 3.13（裸环境）。
//
// 背景：WorkBuddy 客户端（5.13.4 起）把自带的 Python 3.13 注入到沙箱 PATH 最前
// （~/.workbuddy-ai/binaries/python/versions/<ver>/），`python3` 会解析到它——只有 pip，
// 没有 pytest / fastapi / uvicorn 等项目依赖；项目依赖装在 `.venv-windows`（Windows）
// 或 `.venv-linux`（POSIX）。所以凡是要跑项目 Python 的命令都走本脚本，别写裸 `python3`。
//
// 用法：
//   node scripts/ops/py.mjs -m pytest tests/ -q
//   node scripts/ops/py.mjs src/main.py -p 5050
// 可用环境变量 PHYMATHIA_PYTHON 覆盖解释器路径（如临时指定系统 Python）。
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const CANDIDATES = process.platform === 'win32'
  ? ['.venv-windows/Scripts/python.exe', '.venv/Scripts/python.exe']
  : ['.venv-linux/bin/python', '.venv/bin/python', '.venv-linux/bin/python3', '.venv/bin/python3'];

export function resolvePython({ warn = true } = {}) {
  if (process.env.PHYMATHIA_PYTHON) return process.env.PHYMATHIA_PYTHON;
  for (const rel of CANDIDATES) {
    const p = join(ROOT, rel);
    if (existsSync(p)) return p;
  }
  if (warn) {
    console.error(`[py] 未找到项目虚拟环境（${CANDIDATES.join(' / ')}），回退到 PATH 的 python3。`
      + '若报缺包，请先用 start.bat（Windows）或 ./start.sh（POSIX）建好虚拟环境，或设 PHYMATHIA_PYTHON 指定解释器。');
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const entry = realpathSync(resolve(process.argv[1]));
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch { return false; }
}

if (isMain()) {
  const py = resolvePython();
  const r = spawnSync(py, process.argv.slice(2), { stdio: 'inherit' });
  if (r.error) {
    console.error(`[py] 无法启动 ${py}：${r.error.message}`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}
