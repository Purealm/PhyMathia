// 端到端回归测试（#637）：知识条目与公式「删除 → 点击撤销 → 15 秒同步 / 快速刷新」后不再再次消失。
// 启动真实 FastAPI 后端（独立临时目录，不碰仓库 data/），在 Node VM 中加载真实打包产物
// src/static/dist/app.js 并将 fetch 直连该本地服务，验证完整前后端闭环。
// 用法：node scripts/gates/verify_knowledge_undo_e2e.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const APP_PORT = 5097;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const wait = ms => new Promise(r => setTimeout(r, ms));

// 独立临时工作目录，避免污染仓库 data/
const workDir = mkdtempSync(join(tmpdir(), 'phymathia-undo-e2e-'));
cpSync(join(ROOT, 'src'), join(workDir, 'src'), { recursive: true });
cpSync(join(ROOT, 'harness'), join(workDir, 'harness'), { recursive: true });

const server = spawn('python3', ['src/main.py', '-p', String(APP_PORT)], {
  cwd: workDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return;
    } catch (_) { /* 启动中 */ }
    await wait(250);
  }
  throw new Error('Server did not become healthy:\n' + serverLog);
}

function createFrontendSandbox() {
  const storageData = Object.create(null);
  const localStorage = {
    getItem: k => (Object.prototype.hasOwnProperty.call(storageData, k) ? storageData[k] : null),
    setItem: (k, v) => { storageData[k] = String(v); },
    removeItem: k => { delete storageData[k]; },
    clear: () => { for (const k of Object.keys(storageData)) delete storageData[k]; },
    key: i => Object.keys(storageData)[i] ?? null,
    get length() { return Object.keys(storageData).length; },
  };

  const elementsById = new Map();
  const makeEl = (tag = 'div') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } },
      dataset: {},
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = String(v); },
      value: '',
      children: [],
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, f) { if (f === undefined ? !this._set.has(c) : f) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      appendChild(child) {
        this.children.push(child);
        if (child && child.id) elementsById.set(child.id, child);
        return child;
      },
      remove() {
        if (this.id) elementsById.delete(this.id);
      },
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
      getAttribute() { return null; },
      removeAttribute() {},
      getContext() { return { clearRect() {}, beginPath() {}, arc() {}, fill() {} }; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
      focus() {},
      closest() { return null; },
    };
    return el;
  };

  const body = makeEl('body');
  const document = {
    body,
    documentElement: makeEl('html'),
    head: makeEl('head'),
    readyState: 'loading',
    hidden: false,
    activeElement: null,
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    getElementById: id => elementsById.get(id) || (id === 'particleCanvas' ? makeEl('canvas') : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const realFetch = (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? BASE + input : input;
    return globalThis.fetch(url, init);
  };

  const timers = new Set();
  const safeSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => { timers.delete(id); fn(...args); }, ms);
    timers.add(id);
    return id;
  };
  const safeClearTimeout = id => { timers.delete(id); clearTimeout(id); };
  const intervals = [];
  const safeSetInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };

  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Error,
    TypeError,
    RegExp,
    Number,
    String,
    Boolean,
    Symbol,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    crypto: webcrypto,
    fetch: realFetch,
    localStorage,
    sessionStorage: localStorage,
    document,
    location: { protocol: 'http:', host: `127.0.0.1:${APP_PORT}`, hostname: '127.0.0.1', pathname: '/', search: '', hash: '', href: BASE + '/' },
    navigator: { userAgent: 'node-e2e', clipboard: { writeText: async () => {} }, languages: ['zh-CN'], language: 'zh-CN' },
    history: { replaceState() {}, pushState() {} },
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    setTimeout: safeSetTimeout,
    clearTimeout: safeClearTimeout,
    setInterval: safeSetInterval,
    clearInterval: () => {},
    requestAnimationFrame: fn => safeSetTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: safeClearTimeout,
    confirm: () => true,
    alert: () => {},
    prompt: () => null,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    CustomEvent: class { constructor(t, d) { this.type = t; this.detail = d && d.detail; } },
    Event: class { constructor(t) { this.type = t; } },
    addEventListener() {},
    removeEventListener() {},
    katex: { renderToString: s => String(s) },
    Image: class {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  const appJs = readFileSync(join(ROOT, 'src', 'static', 'dist', 'app.js'), 'utf8');
  vm.runInContext(appJs, ctx, { filename: 'app.js' });

  // 面板未打开，重渲函数替换为空操作以免触发无关 DOM 查询
  sandbox.renderKnowledgePanel = () => {};
  sandbox.renderFormulaList = () => {};
  sandbox.showToast = () => {};

  const cleanup = () => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };
  const triggerPeriodicSync = async () => {
    assert.equal(typeof sandbox._periodicSyncTick, 'function', '_periodicSyncTick 应可用');
    await sandbox._periodicSyncTick();
  };
  return { sandbox, localStorage, storageData, triggerPeriodicSync, cleanup };
}

try {
  await waitForHealth();
  const { sandbox, storageData, triggerPeriodicSync, cleanup } = createFrontendSandbox();
  try {
    const sid = 'sess_undo_e2e';
    const createdAt = Date.now() - 60_000; // 严格早于删除时刻，确保旧副本会被墓碑闸门拦截

    // 先在服务端建好所属会话（否则 POST /api/knowledge 孤儿闸门会拒收带 sessionId 的条目）
    const sessResp = await fetch(BASE + '/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        [sid]: { id: sid, title: '撤销回归测试会话', createdAt, updatedAt: createdAt },
      }),
    });
    assert.equal(sessResp.status, 200);

    // ===== 场景 1：知识条目 删除 → 撤销 → 立即快速刷新 & 15s 定时同步 =====
    const kId = 'ki_undo_e2e_1';
    const kItem = {
      id: kId,
      title: '牛顿第二定律',
      category: 'physics',
      source: 'manual',
      summary: '合外力等于质量与加速度的乘积',
      formulas: ['F = ma'],
      sessionId: sid,
      createdAt,
    };
    await sandbox.saveKnowledgeItems({ [kId]: kItem });
    await sandbox.waitForKnowledgeSave();

    // 确认已落盘到服务端
    let srvKnow = await (await fetch(BASE + '/api/knowledge')).json();
    assert.ok(srvKnow[kId], '前置：知识条目应已写入服务端');

    // 执行删除（用户点确认）
    await sandbox.confirmDeleteKnowledge(kId);

    // 删除后：本地与服务端都已移除，且服务端墓碑已登记
    assert.equal(sandbox.getKnowledgeItems()[kId], undefined, '删除后本地缓存不应保留该知识条目');
    srvKnow = await (await fetch(BASE + '/api/knowledge')).json();
    assert.equal(srvKnow[kId], undefined, '删除后服务端不应保留该知识条目');
    let srvKDel = await (await fetch(BASE + '/api/knowledge/deleted-ids')).json();
    assert.ok(srvKDel.deleted && srvKDel.deleted[kId], '删除后服务端 deleted-ids 应登记墓碑');

    // 点击撤销，随后立刻并发触发快速刷新与 15 秒定时同步（复现竞态与 15s 消失路径）
    sandbox._undoKpDelete();
    await Promise.all([
      sandbox._quickRefreshKnowledge(),
      triggerPeriodicSync(),
    ]);

    // 断言：客户端与服务端都存活，两侧墓碑均已清除
    assert.ok(sandbox.getKnowledgeItems()[kId], '撤销+首次同步后本地内存应保留知识条目');
    assert.ok(JSON.parse(storageData['phymathia_knowledge'] || '{}')[kId], '撤销+首次同步后 localStorage 应保留知识条目');
    assert.equal(JSON.parse(storageData['phymathia_knowledge_deleted'] || '{}')[kId], undefined, '撤销后本地已删清单不应含该知识 id');
    srvKnow = await (await fetch(BASE + '/api/knowledge')).json();
    assert.ok(srvKnow[kId], '撤销后服务端应恢复保存该知识条目');
    srvKDel = await (await fetch(BASE + '/api/knowledge/deleted-ids')).json();
    assert.equal(srvKDel.deleted && srvKDel.deleted[kId], undefined, '撤销后服务端 deleted-ids 不应残留该知识墓碑');

    // 第二轮 15s 同步 + 快速刷新：验证不会再次消失
    await triggerPeriodicSync();
    await sandbox._quickRefreshKnowledge();
    assert.ok(sandbox.getKnowledgeItems()[kId], '第二轮同步后知识条目仍应存活');
    srvKnow = await (await fetch(BASE + '/api/knowledge')).json();
    assert.ok(srvKnow[kId], '第二轮同步后服务端知识条目仍应存活');
    console.log('✓ E2E 知识条目：删除 → 撤销 → 快速刷新 + 两轮 15s 同步后持续存活，服务端与本地墓碑均已清除');

    // ===== 场景 2：公式条目 删除 → 撤销 → 立即快速刷新 + loadFormulas + 15s 定时同步 =====
    const fId = 'f_undo_e2e_1';
    const fItem = {
      id: fId,
      latex: '$F = ma$',
      concept: '牛顿第二定律',
      meaning: '物体加速度与合外力成正比、与质量成反比',
      meaningSource: 'model',
      topic: '经典力学',
      related: [],
      sessionId: sid,
      createdAt,
    };
    await sandbox.saveFormulasToServer([fItem]);
    await sandbox.waitForFormulaSave();

    // 确认已落盘到服务端
    let srvFormulas = await (await fetch(BASE + '/api/formulas')).json();
    assert.ok((srvFormulas.items || []).some(it => it.id === fId), '前置：公式应已写入服务端');

    // 执行删除（用户点确认）
    await sandbox.confirmDeleteFormula(fId);

    // 删除后：本地与服务端都已移除，且服务端公式墓碑已登记
    assert.equal(sandbox.getFormulaCache()[fId], undefined, '删除后本地公式缓存不应保留该公式');
    srvFormulas = await (await fetch(BASE + '/api/formulas')).json();
    assert.ok(!(srvFormulas.items || []).some(it => it.id === fId), '删除后服务端不应保留该公式');
    let srvFDel = await (await fetch(BASE + '/api/formulas/deleted-ids')).json();
    assert.ok(srvFDel.deleted && srvFDel.deleted[fId], '删除后服务端公式 deleted-ids 应登记墓碑');

    // 点击撤销，随后立刻并发触发快速刷新、loadFormulas 与 15 秒定时同步
    sandbox._undoKpDelete();
    await Promise.all([
      sandbox._quickRefreshKnowledge(),
      sandbox.loadFormulas(),
      triggerPeriodicSync(),
    ]);

    // 断言：客户端与服务端都存活，两侧公式墓碑均已清除
    assert.ok(sandbox.getFormulaCache()[fId], '撤销+首次同步后本地公式缓存应保留该公式');
    assert.ok(JSON.parse(storageData['phymathia_formulas'] || '{}')[fId], '撤销+首次同步后 localStorage 应保留该公式');
    assert.equal(JSON.parse(storageData['phymathia_formulas_deleted'] || '{}')[fId], undefined, '撤销后本地公式已删清单不应含该 id');
    srvFormulas = await (await fetch(BASE + '/api/formulas')).json();
    assert.ok((srvFormulas.items || []).some(it => it.id === fId), '撤销后服务端应恢复保存该公式');
    srvFDel = await (await fetch(BASE + '/api/formulas/deleted-ids')).json();
    assert.equal(srvFDel.deleted && srvFDel.deleted[fId], undefined, '撤销后服务端公式 deleted-ids 不应残留该墓碑');

    // 第二轮 15s 同步 + loadFormulas：验证不会再次消失
    await triggerPeriodicSync();
    await sandbox.loadFormulas();
    assert.ok(sandbox.getFormulaCache()[fId], '第二轮同步后公式仍应存活');
    srvFormulas = await (await fetch(BASE + '/api/formulas')).json();
    assert.ok((srvFormulas.items || []).some(it => it.id === fId), '第二轮同步后服务端公式仍应存活');
    console.log('✓ E2E 公式条目：删除 → 撤销 → 快速刷新 + loadFormulas + 两轮 15s 同步后持续存活，服务端与本地墓碑均已清除');
  } finally {
    cleanup();
  }
} finally {
  server.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
