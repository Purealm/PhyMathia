// 测试专用隔离实例（T415，2026-10-27；步骤 12 升级为当前源码＋显式临时 --data-dir）。
//
// 为什么必须隔离：应用前端加载时会做「模型配置双向同步」——localStorage 里有模型
// 就整包推上服务端账号真源 data/users/<账号>/models.json。任何「开真浏览器页面的
// 测试」只要打在真机上，本地种过的（或未来哪天误种的）模型就会覆盖日常账号配置
// （2026-10-26 实踩：default 账号 8 台设备的模型名单被 mock 整包顶掉，见
// docs/日志/2026/2026-10-26.md）。所以凡开页面的脚本一律自带第二实例，绝不默认连 5050。
//
// 做法：直接跑当前仓库的 src/main.py（不再整份复制源码），数据目录用临时目录经
// `--data-dir` 显式传入；并带上 PHYMATHIA_TEST_INSTANCE=1 测试旗标——服务端
// `_enforce_test_instance_isolation()` 会拒绝该旗标指向仓库真实 data/，防止误配置
// 清空真数据。数据/日志/上传全部落临时目录，真实 data/ 与 logs/ 零写入。
//
// 用法：
//   import { startIsolatedServer } from '../lib/test_server.mjs';
//   const srv = await startIsolatedServer({ port: 5086, label: 'phymathia-xxx' });
//   process.on('exit', () => srv.stop());   // 兜底（process.exit 也会触发 exit 钩子）
//   ... 用 srv.base 发请求/导航 ...
//   srv.stop();                             // SIGKILL＋删临时目录（幂等）
//
// 端口先探后占：目标口已有服务应答 /health（多半是你自己的真机实例）就直接报错
// 拒跑——测试打到已有实例上等于白隔离。自选端口避开 5050/5051/5060/5061（undici
// 坏端口）与其他脚本已占用的常量口（5073/5077–5079/5081/5082/5084/5085/5098/5099）。
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePython } from '../ops/py.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startIsolatedServer({ port, label = 'phymathia-test', copyDataDirs = [], env = {} }) {
  if (!port) throw new Error('startIsolatedServer：必须显式给 port');
  const base = `http://127.0.0.1:${port}`;
  let occupied = false;
  try {
    const r = await fetch(base + '/health', { signal: AbortSignal.timeout(1000) });
    occupied = r.ok;
  } catch { /* 连不上＝空口，可用 */ }
  if (occupied) {
    throw new Error('端口 ' + port + ' 已有服务在跑（可能是你自己的实例）——给本脚本换个端口，别让测试打到已有实例上');
  }

  const workDir = mkdtempSync(join(tmpdir(), label + '-'));
  const dataDir = join(workDir, 'data');
  // 硬检查：临时数据目录绝不能解析到仓库正式 data/（服务端同口径再兜一层）
  if (resolve(dataDir) === resolve(ROOT, 'data')) {
    throw new Error('startIsolatedServer：临时数据目录解析到了正式 data/，拒绝启动');
  }
  // 需要真实数据文件陪跑的场景（如 css_coverage 的 viewer pmu）按目录挑着拷，
  // 只进临时数据目录、仍然不写真实 data/
  for (const d of copyDataDirs) {
    const from = join(ROOT, 'data', d);
    if (existsSync(from)) cpSync(from, join(dataDir, d), { recursive: true });
  }

  const proc = spawn(
    resolvePython(),
    [join(ROOT, 'src', 'main.py'), '-p', String(port), '--data-dir', dataDir, '--no-file-log'],
    {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      // env：给用例调服务端常量用（如 484 的宽限/清扫间隔 env 覆盖），叠加在真实环境上；
      // 测试旗标与数据目录强制由隔离助手给出（后写覆盖 env 里的同名项）。
      env: {
        ...process.env, ...env,
        PHYMATHIA_TEST_INSTANCE: '1',
        PHYMATHIA_DATA_DIR: dataDir,
      },
    },
  );
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { proc.kill('SIGKILL'); } catch { /* 已退 */ }
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* 下次系统清 */ }
  };

  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    if (proc.exitCode !== null) {
      stop();
      throw new Error('隔离实例启动即退出（code=' + proc.exitCode + '）。服务端输出尾：\n' + log.slice(-1500));
    }
    try { if ((await fetch(base + '/health', { signal: AbortSignal.timeout(900) })).ok) up = true; } catch { /* 等启动 */ }
    if (!up) await wait(500);
  }
  if (!up) {
    stop();
    throw new Error('隔离实例 60s 未就绪。服务端日志尾：\n' + log.slice(-1500));
  }
  return { base, port, workDir, dataDir, proc, stop, logTail: (n = 1500) => log.slice(-n) };
}
