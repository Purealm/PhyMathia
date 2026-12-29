#!/usr/bin/env node
// 阶段 2 先行两项专项真发门禁（2026-12-27，硬规则 6）：viz 兜底取消真停 + length 思考耗尽明确提示。
// 全链路真实：隔离应用实例（startIsolatedServer 临时数据目录，绝不碰 5050 与真实 data/）＋
// 本地 mock 上游直连 127.0.0.1:5065（不走 5060/5061 坏端口）＋ Playwright 真浏览器＋真任务面板按钮点击。
//
// 用法（自把 python3 指到 /usr/bin 优先，避开无 uvicorn 的沙箱自带 Python）：
//   node scripts/gates/verify_viz_fallback_cancel.mjs
//
// 注：不调用 srv.stop() 里的 rmSync（临时源码副本含 vendor 数百文件，会撞宿主沙箱批量删除保护），
// 收尾只 SIGKILL 子进程；临时目录留在系统 /tmp 由 OS 定期回收，真实 data/ 全程零写入。
process.env.PATH = '/usr/bin:' + (process.env.PATH || '');

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { startIsolatedServer } from '../lib/test_server.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const APP_PORT = 5094;
const MOCK_PORT = 5065;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const wait = (ms) => new Promise(r => setTimeout(r, ms));

const results = [];
const ok = (n) => { results.push([true, n]); console.log('✓ ' + n); };
const bad = (n, e) => {
  results.push([false, n]);
  console.log('✗ ' + n + ' —— ' + ((e && e.message) || e));
};

async function mockStats() {
  const r = await fetch(MOCK + '/__stats');
  return r.json();
}

// 在 Node 侧轮询 mock 计数（页面跨源 fetch 5065 会被 CORS 拦，不进浏览器里等）。
async function waitMock(cond, timeoutMs = 10000, label = '') {
  const dl = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < dl) {
    last = await mockStats();
    if (cond(last)) return last;
    await wait(100);
  }
  const tag = label ? label + '：' : '';
  throw new Error(tag + '等待 mock 计数超时，末次状态：' + JSON.stringify({
    chat_requests: last && last.chat_requests,
    drip_stats: last && last.drip_stats,
  }));
}

// 通道间静默栅栏（#646）：等全部在途 drip 流收口且 chat_requests 在 quietMs 内无新增，
// 避免前序通道/页面尾流污染下一通道的 chat_requests 增量口径。
async function waitMockQuiet(timeoutMs = 5000, quietMs = 250) {
  const dl = Date.now() + timeoutMs;
  let lastReqs = -1;
  let stableSince = 0;
  let last = null;
  while (Date.now() < dl) {
    last = await mockStats();
    const d = (last && last.drip_stats) || {};
    const activeDrips = Number(d.dripStarted || 0) - Number(d.dripAborted || 0) - Number(d.dripCompleted || 0);
    const reqs = Number((last && last.chat_requests) || 0);
    if (activeDrips <= 0 && reqs === lastReqs) {
      if (Date.now() - stableSince >= quietMs) return last;
    } else {
      lastReqs = reqs;
      stableSince = Date.now();
    }
    await wait(80);
  }
  return last || await mockStats();
}

let mockProc = null;
let srv = null;
let browser = null;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { if (browser) void browser.close(); } catch { /* ignore */ }
  try { if (srv && srv.proc) srv.proc.kill('SIGKILL'); } catch { /* ignore */ }
  try { if (mockProc) mockProc.kill('SIGKILL'); } catch { /* ignore */ }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

async function run() {
  // 1) mock 上游直连 5065
  mockProc = spawn(process.execPath, ['scripts/bench/mock_upstream.mjs'], {
    cwd: ROOT, env: { ...process.env, PORT: String(MOCK_PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let mockUp = false;
  for (let i = 0; i < 40 && !mockUp; i++) {
    try { if ((await fetch(MOCK + '/health')).ok) mockUp = true; } catch { /* wait */ }
    if (!mockUp) await wait(250);
  }
  if (!mockUp) throw new Error('mock 上游 5065 未就绪');

  // 2) 隔离应用实例（临时数据目录）；NO_PROXY 防沙箱 HTTP_PROXY 把本机回环请求劫去代理。
  const noProxy = [process.env.NO_PROXY, process.env.no_proxy, '127.0.0.1,localhost'].filter(Boolean).join(',');
  srv = await startIsolatedServer({
    port: APP_PORT, label: 'phymathia-vizguard',
    env: { NO_PROXY: noProxy, no_proxy: noProxy },
  });

  // 3) 真浏览器，两台模型 m-html（html 槽）与 m-agent（agent 槽）都指 5065 mock，
  //    id 不同使 _requestVisualizationHtml 的 html→agent 回退可见可数。
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String((e && e.message) || e)));
  await page.addInitScript(({ mockBase }) => {
    try {
      const models = [
        { id: 'm-html', name: 'mock-html', provider: 'opencode-go', model: 'mock-1', apiKey: 'mock', baseUrl: mockBase + '/v1', thinking: 'off' },
        { id: 'm-agent', name: 'mock-agent', provider: 'opencode-go', model: 'mock-1', apiKey: 'mock', baseUrl: mockBase + '/v1', thinking: 'off' },
      ];
      localStorage.setItem('phymathia_user_models', JSON.stringify(models));
      localStorage.setItem('phymathia_active_models', JSON.stringify({
        agent_model: 'm-agent', html_model: 'm-html', descriptor_model: 'm-agent',
        quiz_model: 'm-agent', graph_model: 'm-agent', branch_model: 'm-agent',
      }));
      localStorage.setItem('phymathia_onboarding_done', '1');
      localStorage.setItem('phymathia_guide_seen', '1');
      localStorage.setItem('phymathia_viz_spec_enabled', '0');
    } catch (e) { /* 沙盒 iframe 无 localStorage */ }
  }, { mockBase: MOCK });

  await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window._generateCustomNode === 'function' && typeof window.collectStreamText === 'function', null, { timeout: 20000 });
  await page.waitForTimeout(1200);

  // 全局安装只增不删的观测挂钩：toast 记录器、任务面板点击辅助、消息写入计数器。
  await page.evaluate(() => {
    window.__vgToasts = [];
    const prevToast = window.showToast;
    window.showToast = function (msg, ...rest) {
      try { window.__vgToasts.push(String(msg)); } catch (e) {}
      return typeof prevToast === 'function' ? prevToast.call(this, msg, ...rest) : undefined;
    };
  });

  // 在真实「任务列表」面板里等某任务行的「取消」按钮出现并点它（走产品 data-task-action 点击链）。
  const clickTaskCancelInPanel = async (taskId, titleHint) => {
    await page.evaluate(() => {
      const p = document.getElementById('taskPanel');
      if (p && !p.classList.contains('show') && typeof window.toggleTaskPanel === 'function') {
        window.toggleTaskPanel({ stopPropagation() {}, currentTarget: document.getElementById('taskPanelBtn') });
      }
    });
    const sel = `[data-task-id="${taskId}"] [data-task-action="cancel"]`;
    await page.waitForSelector(sel, { timeout: 10000 });
    await page.evaluate((s) => { document.querySelector(s).click(); }, sel);
    return true;
  };

  // —— 通道 A：非 viz 工作流模块主路 length 空正文 → 明确提示而非「模型返回了空内容」——
  try {
    const r = await page.evaluate(async () => {
      window.__vgToasts.length = 0;
      const id = 'vg_len_text_' + Date.now();
      const node = {
        id, kind: 'module', moduleKey: 'physics', label: '演练思考耗尽预算·物理视角',
        requirement: '演练思考耗尽预算', requirements: '演练思考耗尽预算',
        content: '', status: 'waiting', busy: false, messageIndex: -1,
      };
      graphView.nodes.push(node);
      graphView.nodeById[id] = node;
      if (typeof _saveCustomNodes === 'function') _saveCustomNodes();
      const ac = new AbortController();
      await _generateCustomNode(node, ac.signal);
      const live = graphView.nodeById[id];
      return { status: live && live.status, busy: live && live.busy, toasts: [...window.__vgToasts] };
    });
    if (r.status !== 'error' || r.busy) throw new Error('节点未落 error 或仍 busy：' + JSON.stringify(r));
    if (!r.toasts.some(t => t.includes('思考耗尽输出预算，建议换模型')) || r.toasts.some(t => t.includes('模型返回了空内容'))) {
      throw new Error('toast 未给思考耗尽明确提示：' + JSON.stringify(r.toasts));
    }
    ok('通道 A 非 viz 主路 length 空正文：已发通，明确提示思考耗尽（非「模型返回了空内容」）');
  } catch (e) { bad('通道 A 非 viz 主路 length 提示', e); }

  // —— 通道 B：_requestVisualizationHtml 直连真发 length 耗尽 → html→agent 两模型各试一次后抛专用错误 ——
  try {
    const s0 = await mockStats();
    const r = await page.evaluate(async () => {
      let err = null;
      try {
        await _requestVisualizationHtml('演练思考耗尽预算：阻尼振子', undefined, undefined, { quiet: true, htmlThinking: 'off', agentThinking: 'off' });
      } catch (e) { err = { code: e.code, message: e.message, name: e.name }; }
      return err;
    });
    const s1 = await mockStats();
    if (!r || r.code !== 'finish_length_empty' || r.message !== '思考耗尽输出预算，建议换模型') {
      throw new Error('返回错误不对：' + JSON.stringify(r));
    }
    const used = Number(s1.chat_requests) - Number(s0.chat_requests);
    if (used !== 2) throw new Error('html→agent 回退应恰好发 2 次请求，实发 ' + used);
    ok('通道 B _requestVisualizationHtml length 耗尽：已发通，html→agent 2 次尝试后报「思考耗尽输出预算，建议换模型」');
  } catch (e) { bad('通道 B _requestVisualizationHtml length 错误', e); }

  // —— 通道 C：消息模块文本带字重生成（UI 真实链路）在任务列表点「取消」→ 上游立即断、消息不改、无失败误报 ——
  try {
    const s0 = await waitMockQuiet();
    const setup = await page.evaluate(() => {
      const ts = Date.now();
      const msg = { role: 'assistant', content: '<physics>原始物理内容（不可被中止污染）</physics>', timestamp: ts };
      const id = 'vg_msg_mod_' + ts;
      const node = { id, kind: 'module', moduleKey: 'physics', messageIndex: 0, content: '', busy: false, status: 'done' };
      graphView.nodes.push(node);
      graphView.nodeById[id] = node;
      window.__vgMsg = msg;
      window.__vgRegenWrites = 0;
      window.getChatHistory = () => [window.__vgMsg];
      window.updateChatHistoryMessage = (t, updater) => {
        window.__vgRegenWrites += 1;
        const next = updater(window.__vgMsg);
        if (next !== undefined) window.__vgMsg = next;
        return true;
      };
      return { id };
    });
    // 从 _applyNodeRegenerate 起跑（带 signal 绑定与任务行创建）
    await page.evaluate((nid) => { window.__vgRegenP = _applyNodeRegenerate(nid, '演练慢思考可停止').catch(e => e); }, setup.id);
    // Node 侧等 mock 开始滴思考
    await waitMock(s => s.drip_stats && s.drip_stats.dripStarted > 0);
    // 找到本次运行任务行 id（running 的重生成行）
    const taskInfo = await page.evaluate(() => {
      const t = _taskActive.find(x => x.title.indexOf('重新生成') === 0 && x.state === 'running');
      return t ? { id: t.id, title: t.title } : null;
    });
    if (!taskInfo) throw new Error('任务列表里找不到进行中的「重新生成物理视角」行');
    const tAbort0 = Date.now();
    await clickTaskCancelInPanel(taskInfo.id);
    await page.waitForFunction((tid) => {
      return typeof _taskFinish === 'function' && _taskActive.every(t => t.id !== tid);
    }, taskInfo.id, { timeout: 8000, polling: 100 });
    const r = await page.evaluate(async () => {
      await window.__vgRegenP;
      const t = _taskHistory.find(x => x.title.indexOf('重新生成') === 0 && x.endedAt);
      return { content: window.__vgMsg.content, writes: window.__vgRegenWrites, task: t && { state: t.state, note: t.note }, toasts: [...window.__vgToasts], panelErr: (document.querySelector('.graph-regenerate-error') || {}).textContent || '' };
    });
    const d0 = s0.drip_stats;
    const s1 = await waitMock(
      st => st.drip_stats && Number(st.drip_stats.dripAborted) >= Number(d0.dripAborted) + 1,
      5000,
      '通道 C 上游慢思考断流'
    );
    const d = s1.drip_stats;
    if (Date.now() - d.lastDripAbortAt > 10000 || (d.lastDripAbortAt - tAbort0) > 3000) {
      throw new Error('上游断开耗时异常（停止→断流超过 3s）：' + (d.lastDripAbortAt - tAbort0) + 'ms');
    }
    if (r.writes !== 0 || !r.content.includes('原始物理内容')) throw new Error('停止后消息被改写：' + JSON.stringify(r));
    if (!r.task || r.task.state !== 'stopped') throw new Error('任务行未落 stopped：' + JSON.stringify(r.task));
    if (r.panelErr.includes('重新生成失败')) throw new Error('面板误报重新生成失败：' + r.panelErr);
    if (r.toasts.some(t => t.includes('重新生成失败'))) throw new Error('toast 误报失败：' + JSON.stringify(r.toasts.slice(-5)));
    ok(`通道 C 消息模块文本重生成任务行点「取消」：已发通，${Math.max(0, d.lastDripAbortAt - tAbort0)}ms 断上游、任务 stopped、消息零改写零误报`);
  } catch (e) { bad('通道 C 消息模块文本重生成停止', e); }

  // —— 通道 D：消息模块 viz 带字重生成（原孤儿 graph-interact-regen.js 处）停止 → 断上游且绝不续打第二模型 ——
  try {
    const s0 = await waitMockQuiet();
    const setup = await page.evaluate(() => {
      const ts = Date.now() + 1;
      const msg = { role: 'assistant', content: '<viz><p>旧图占位</p></viz>', timestamp: ts };
      const id = 'vg_msg_viz_' + ts;
      const node = { id, kind: 'module', moduleKey: 'viz', messageIndex: 0, content: '', busy: false, status: 'done' };
      graphView.nodes.push(node);
      graphView.nodeById[id] = node;
      window.__vgVizMsg = msg;
      window.getChatHistory = () => [window.__vgVizMsg];
      window.updateChatHistoryMessage = () => { window.__vgVizWrites = (window.__vgVizWrites || 0) + 1; return true; };
      window.__vgVizWrites = 0;
      return { id };
    });
    await page.evaluate((nid) => { window.__vgVizP = _applyNodeRegenerate(nid, '演练慢思考可停止').catch(e => e); }, setup.id);
    await waitMock(s => s.drip_stats && s.drip_stats.dripStarted > Number(s0.drip_stats.dripStarted));
    const taskInfo = await page.evaluate(() => {
      const t = _taskActive.find(x => x.title.indexOf('重新生成') === 0 && x.state === 'running');
      return t ? { id: t.id } : null;
    });
    if (!taskInfo) throw new Error('找不到 viz 重生成的进行中任务行');
    await clickTaskCancelInPanel(taskInfo.id);
    await page.evaluate(async () => { await window.__vgVizP; });
    await waitMock(
      st => st.drip_stats && Number(st.drip_stats.dripAborted) >= Number(s0.drip_stats.dripAborted) + 1,
      5000,
      '通道 D 取消后上游慢思考断流'
    );
    await wait(900); // 若停止后仍续打 agentModel，这 900ms 内 mock 必收到第二笔请求
    const s1 = await mockStats();
    const newReqs = Number(s1.chat_requests) - Number(s0.chat_requests);
    const newDrips = Number(s1.drip_stats.dripStarted) - Number(s0.drip_stats.dripStarted);
    const state = await page.evaluate((tid) => ({
      writes: window.__vgVizWrites || 0, content: window.__vgVizMsg.content,
      stoppedRow: _taskHistory.some(x => x.id === tid && x.state === 'stopped' && x.note === '已停止'),
    }), taskInfo.id);
    if (newReqs !== 1 || newDrips !== 1) {
      throw new Error('停止后仍追加了模型请求（应恰好 1 笔在飞请求）：总新增 ' + newReqs + ' 笔（dripStarted 新增 ' + newDrips + ' 笔）');
    }
    if (Number(s1.drip_stats.dripAborted) <= Number(s0.drip_stats.dripAborted)) throw new Error('取消后上游慢思考连接未断');
    if (state.writes !== 0 || !state.content.includes('旧图占位')) throw new Error('viz 停止后写回了内容');
    if (!state.stoppedRow) throw new Error('viz 重生成任务行未落「已停止」');
    ok('通道 D 消息模块 viz 带字重生成停止：已发通，立即断上游且 0 笔追加模型请求（原孤儿控制器已消）');
  } catch (e) { bad('通道 D 消息模块 viz 重生成停止', e); }

  // —— 通道 E：后台补可视化 scheduleVisualizationInBackground（原孤儿 chat-features.js 处）任务行可见、全部停止可停 ——
  try {
    const s0 = await waitMockQuiet();
    await page.evaluate(() => {
      window.__vgBgReady = 0;
      window.__vgBgP = scheduleVisualizationInBackground(
        '<physics>阻尼振动回复力</physics>\n<summary>演练慢思考可停止</summary>',
        async () => { window.__vgBgReady += 1; },
      );
    });
    await waitMock(s => s.drip_stats && s.drip_stats.dripStarted > Number(s0.drip_stats.dripStarted));
    const taskInfo = await page.evaluate(() => {
      const t = _taskActive.find(x => x.title === '补生成可视化' && x.state === 'running');
      return t ? { id: t.id } : null;
    });
    if (!taskInfo) throw new Error('后台补可视化没有挂上可见的任务行');
    // 点击面板顶部「全部停止」验证 _tasksStopAll → 行 canceller 也能掐断它
    await page.evaluate(() => { if (typeof window.stopAllTasks === 'function') window.stopAllTasks(); });
    await page.evaluate(async () => { await window.__vgBgP; });
    const s1 = await waitMock(
      st => st.drip_stats && Number(st.drip_stats.dripAborted) >= Number(s0.drip_stats.dripAborted) + 1,
      5000,
      '通道 E 后台补可视化断流'
    );
    const after = await page.evaluate(() => ({
      ready: window.__vgBgReady,
      stopped: _taskHistory.some(x => x.id && x.title === '补生成可视化' && x.state === 'stopped'),
    }));
    if (Number(s1.drip_stats.dripAborted) <= Number(s0.drip_stats.dripAborted)) throw new Error('全部停止未断开后台补可视化的上游连接');
    if (after.ready !== 0 || !after.stopped) throw new Error('后台补可视化停止后仍回调落图或未落 stopped：' + JSON.stringify(after));
    ok('通道 E 后台补可视化挂任务行＋「全部停止」真停：已发通，上游断流、未回填半成品');
  } catch (e) { bad('通道 E 后台补可视化取消', e); }

  // —— 通道 F：_finishCustomNodeGeneration 兜底重试途中用户停止 → 剩余重试与第二模型尝试全部不再发、节点回等待态 ——
  try {
    const s0 = await waitMockQuiet();
    await page.evaluate(() => {
      window.__vgFinP = (async () => {
        window.__vgToasts.length = 0;
        const id = 'vg_fin_viz_' + Date.now();
        const oldHtml = '```html\n<!DOCTYPE html><html><body><input type="range">旧版</body></html>\n```';
        const node = {
          id, kind: 'module', moduleKey: 'viz', label: '可视化兜底演练', content: oldHtml,
          busy: true, status: 'running', messageIndex: -1,
          _versions: [], // 版本账函数自建
        };
        graphView.nodes.push(node);
        graphView.nodeById[id] = node;
        // 清成空草稿模拟主路刚失败进收尾（版本账先把旧版收进去再清）
        if (typeof _beginWorkflowNodeVersionCycle === 'function') {
          _beginWorkflowNodeVersionCycle(node);
          node.content = '';
        }
        const ctrl = new AbortController();
        window.__vgFinCtrl = ctrl;
        await _finishCustomNodeGeneration(node, {
          streamError: new Error('主路模拟失败'), workflowContext: { question: '演练慢思考可停止' },
          recipe: null, prompt: 'p', signal: ctrl.signal, nodeSignal: ctrl.signal, background: false,
        });
        const live = graphView.nodeById[id];
        return { status: live.status, busy: live.busy, content: live.content, toasts: [...window.__vgToasts] };
      })();
    });
    await waitMock(s => s.drip_stats && s.drip_stats.dripStarted > Number(s0.drip_stats.dripStarted));
    // 用户在兜底流式途中按下停止（节点 signal abort）
    await page.evaluate(() => { window.__vgFinCtrl.abort(); });
    const fin = await page.evaluate(async () => window.__vgFinP);
    await waitMock(
      st => st.drip_stats && Number(st.drip_stats.dripAborted) >= Number(s0.drip_stats.dripAborted) + 1,
      5000,
      '通道 F 兜底流上游连接断开'
    );
    await wait(400); // 确认等待断流期间未追加任何新请求
    const s1 = await mockStats();
    const newReqs = Number(s1.chat_requests) - Number(s0.chat_requests);
    if (newReqs !== 1) throw new Error('兜底中止后仍发了多余请求（应仅 1 笔在飞请求）：' + newReqs);
    if (fin.status !== 'waiting' || fin.busy) throw new Error('中止后未回 waiting 等待态：' + JSON.stringify(fin));
    if (fin.toasts.some(t => t.includes('生成失败'))) throw new Error('中止后弹了失败 toast：' + JSON.stringify(fin.toasts));
    if (Number(s1.drip_stats.dripAborted) <= Number(s0.drip_stats.dripAborted)) throw new Error('兜底流上游连接未断开');
    ok('通道 F 工作流 viz 兜底重试途中点停止：已发通，上游断流、0 追加尝试、节点回 waiting 不弹失败 toast');
  } catch (e) { bad('通道 F viz 兜底重试中止', e); }

  // —— 通道 G：正常流式主路不受改动影响（无触发词正常产正文落卡）——
  try {
    const r = await page.evaluate(async () => {
      window.__vgToasts.length = 0;
      const id = 'vg_normal_text_' + Date.now();
      const node = {
        id, kind: 'module', moduleKey: 'physics', label: '简谐运动回复力正常生成',
        requirement: '简谐运动回复力', requirements: '简谐运动回复力',
        content: '', status: 'waiting', busy: false, messageIndex: -1,
      };
      graphView.nodes.push(node);
      graphView.nodeById[id] = node;
      await _generateCustomNode(node, new AbortController().signal);
      const live = graphView.nodeById[id];
      return { status: live.status, busy: live.busy, len: String(live.content || '').length };
    });
    if (r.status !== 'done' || r.busy || r.len < 10) throw new Error('正常生成未落 done：' + JSON.stringify(r));
    ok('通道 G 正常主路流式回归：已发通，节点正常落 done（' + r.len + ' 字）');
  } catch (e) { bad('通道 G 正常主路回归', e); }

  const fatalPageErrors = pageErrors.filter(m => !m.includes('favicon') && !m.includes('AbortError'));
  if (fatalPageErrors.length) {
    console.log('⚠️ 页面未捕获异常（参考，不掩盖上方断言）：' + fatalPageErrors.slice(0, 5).join(' | '));
  }
}

run().then(() => {
  cleanup();
  const failed = results.filter(r => !r[0]);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
  process.exit(0);
}).catch((err) => {
  cleanup();
  console.error('脚本异常中止：', err && (err.stack || err.message || err));
  process.exit(1);
});
