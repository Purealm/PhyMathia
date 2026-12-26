// 生成中断后的草稿回收（T359，2026-10-17 用户报「屏幕已见全文、换设备/刷新后回空」）。
// 四连环里落在前端的三条：
//   ① module 流式路原先只在 for-await 收尾落盘一次（blank 路有 400ms scheduleSave）；
//   ② 流式读帧无静默看门狗，上游字出完却不断连时收尾永不执行；
//   ④ 水合时 _sanitizeStaleBusyCustomNodes 只剥 busy/running，草稿/账本旧文没人结算。
// 本域回归：中断结算口径（草稿入账/旧版兜回/无账本原样）、module 路周期落盘行为、
// 看门狗行为（超时取消读流并抛 TimeoutError）、以及看门狗确实接在流式读帧上（静态契约）。
import { check, drain, addFailed, sandbox, fs, restoreWindowStub } from './_runner.mjs';

// 本域两条异步用例都要临时替换共享的 setTimeout/clearTimeout 桩，不能并发注册：
// 后一条会把前一条的桩换掉，流式用例的定时器就被看门狗用例的桩吞了（本轮实踩）。
// 用一条串行队列逐条 await，结果按 runner 同款格式打印。
let _serialTail = Promise.resolve();
function serialCheck(name, fn) {
  _serialTail = _serialTail.then(async () => {
    try {
      const r = await fn();
      if (r === false) throw new Error('断言未通过');
      console.log('✓', name);
    } catch (e) {
      addFailed();
      console.error('❌', name, '->', (e && e.message) || e);
    }
  });
  return _serialTail;
}

export async function run() {
  check('T359: 水合结算——账本有版而盘上没内容 → 兜回旧版并标失败', () => {
    const list = [{
      id: 'r1', kind: 'module', moduleKey: 'physics', busy: true, status: 'running',
      content: '', summary: '', humanDone: true,
      versions: [{ content: '旧文一版<summary>旧文摘要</summary>', at: 1, humanDone: true }], activeVersion: 0,
    }];
    const out = sandbox._sanitizeStaleBusyCustomNodes(list);
    if (out === list) throw new Error('脏节点必须返回新列表');
    const node = out[0];
    if (node.content !== '旧文一版<summary>旧文摘要</summary>') return false;
    if (node.summary !== '旧文摘要') return false;
    if (node.status !== 'error') return false;
    if (node.busy !== false) return false;
    if (node.humanDone !== true) return false;   // 标记随内容版本（T355 不变量）
    // 入参一字不动（历史快照是共享对象）
    if (list[0].content !== '' || list[0].busy !== true || list[0].status !== 'running') return false;
    return true;
  });

  check('T359: 水合结算——盘上有草稿 → 草稿入账当最新一版（不回退成旧文）', () => {
    const list = [{
      id: 'd1', kind: 'module', moduleKey: 'math', busy: true, status: 'running',
      content: '屏幕上见过的半截草稿', humanDone: false,
      versions: [{ content: '旧文一版', at: 1, humanDone: false }], activeVersion: 0,
    }];
    const node = sandbox._sanitizeStaleBusyCustomNodes(list)[0];
    if (node.content !== '屏幕上见过的半截草稿') return false;
    if (node.versions.length !== 2) return false;
    if (node.versions[1].content !== '屏幕上见过的半截草稿') return false;
    if (node.activeVersion !== 1) return false;
    if (node.status !== 'error') return false;
    if (list[0].versions.length !== 1) return false;   // 入参账本未被改
    return true;
  });

  check('T359: 水合结算——草稿恰是当前版（内容一致）不重复入账', () => {
    const list = [{
      id: 's1', kind: 'module', moduleKey: 'math', busy: true, status: 'running',
      content: '旧文一版',
      versions: [{ content: '旧文一版', at: 1 }], activeVersion: 0,
    }];
    const node = sandbox._sanitizeStaleBusyCustomNodes(list)[0];
    if (node.versions.length !== 1) return false;
    if (node.activeVersion !== 0) return false;
    if (node.content !== '旧文一版') return false;
    if (node.status !== 'error') return false;
    return true;
  });

  check('T359: 水合结算——无账本（首次生成被打断）草稿留着、状态仍按 T275 归空', () => {    const list = [
      { id: 'f1', kind: 'module', moduleKey: 'math', busy: true, status: 'running', content: '半截' },
      { id: 'f2', kind: 'module', moduleKey: 'math', busy: true, status: 'running', content: '' },
    ];
    const out = sandbox._sanitizeStaleBusyCustomNodes(list);
    if (out[0].content !== '半截') return false;      // 屏幕上见过的字不删
    if (out[0].status !== '') return false;           // 不硬造账本、不硬标失败
    if (out[0].versions !== undefined) return false;
    if (out[1].status !== '' || out[1].content !== '') return false;
    return true;
  });

  // 2026-11-19 用户报「交互可视化节点自动变完成、卡面一片空白、任务列表还在生成」：
  // 流尾曾无条件写 done（推理型上游正文为空也照样收尾），盘上留下 done+空的组合，
  // 水合见 status 非 running 原样放行 → 空卡永久显示完成且不许重点。本域守住纠偏：
  // 走过生成链（有 genTaskId）的空 done 卡归「失败」，人工空卡与有账本可回退的不动。
  check('2026-11-19: 水合结算——空卡不顶着「已完成」（带 genTaskId 的空 done 归失败）', () => {
    const list = [
      { id: 'e1', kind: 'module', moduleKey: 'viz', busy: false, status: 'done', content: '', genTaskId: 'gt-1' },
      { id: 'e2', kind: 'module', moduleKey: 'viz', busy: false, status: 'done', content: ' ', genTaskId: 'gt-2',
        versions: [{ content: '旧版全文', at: 1 }], activeVersion: 0 },
      { id: 'e3', kind: 'human_note', busy: false, status: 'done', content: '' },
    ];
    const out = sandbox._sanitizeStaleBusyCustomNodes(list);
    if (out === list) throw new Error('空卡纠偏必须返回新列表');
    if (out[0].status !== 'error') return false;
    if (out[1].status !== 'done') return false;    // 账本有版：不算空卡
    if (out[2].status !== 'done') return false;    // 人工空卡不带 genTaskId，不碰
    if (list[0].status !== 'done') return false;   // 入参一字不动
    return true;
  });

  serialCheck('T359: module 流式路补 400ms 周期落盘（每片一次＋收尾一次）', async () => {
    const realSetTimeout = sandbox.setTimeout;
    const realSave = sandbox.window.saveGraphState;
    const realGetState = sandbox.window.getGraphState;
    let saves = 0;
    // 沙箱的 setTimeout 是空实现（定时器不跑）——这里临时换成「立即执行」，用来观察
    // 流式过程中有没有落盘动作；测完原样还原。
    // 短延时（250ms 渲染／400ms 落盘）立即执行；看门狗级长定时器（>=120s）只登记不触发
    // （否则读第一帧前就被自己的看门狗掐断——真实浏览器里它显然不会立刻到点）
    sandbox.setTimeout = (fn, ms) => {
      if (!(ms >= 120000)) { try { fn(); } catch (e) { /* 渲染桩无 DOM：忽略 */ } }
      return 0;
    };
    sandbox.window.saveGraphState = () => { saves++; };
    sandbox.window.getGraphState = () => ({ customNodes: [], connections: [], updatedAt: 1 });
    try {
      const encoder = new TextEncoder();
      const chunks = [
        'data: {"choices":[{"delta":{"content":"第一片"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"第二片"}}]}\n\n',
      ];
      let i = 0;
      const reader = {
        read: async () => (i < chunks.length ? { done: false, value: encoder.encode(chunks[i++]) } : { done: true }),
        cancel: async () => {},
      };
      const node = { id: 'stream-1', kind: 'module', moduleKey: 'physics', busy: true, status: 'running', content: '' };
      await sandbox._streamCustomNodeResponse({ body: { getReader: () => reader } }, node);
      // 两片各一拍 + 收尾一次：旧实现只有收尾那一次
      if (saves !== chunks.length + 1) throw new Error('落盘次数＝' + saves + '，期望 ' + (chunks.length + 1));
    } finally {
      sandbox.setTimeout = realSetTimeout;
      restoreWindowStub('saveGraphState', realSave);
      restoreWindowStub('getGraphState', realGetState);
    }
    return true;
  });

  serialCheck('T359: 看门狗——静默超时取消读流并抛 TimeoutError', async () => {
    const realSetTimeout = sandbox.setTimeout;
    const realClearTimeout = sandbox.clearTimeout;
    let armed = null;
    let cleared = 0;
    let cancelled = 0;
    sandbox.setTimeout = (fn, ms) => { armed = { fn, ms }; return 7; };
    sandbox.clearTimeout = () => { cleared++; };
    try {
      const reader = { read: () => new Promise(() => {}), cancel: () => { cancelled++; } };
      const pending = sandbox._readStreamChunk(reader);
      if (!armed || armed.ms !== 190000) throw new Error('未按 190 秒注册静默看门狗（应略大于服务端 180s 读超时）');
      armed.fn();
      let err = null;
      try { await pending; } catch (e) { err = e; }
      if (!err) throw new Error('超时应当抛错');
      if (err.name !== 'TimeoutError') return false;   // 不能是 AbortError（中止＝用户动作）
      if (cancelled !== 1) return false;
      if (cleared !== 0) return false;                 // 超时路径不再清定时器
      // 正常路径：读到帧即清定时器、不抛错
      armed = null;
      const okReader = { read: async () => ({ done: true }), cancel: () => {} };
      const result = await sandbox._readStreamChunk(okReader);
      if (!result || result.done !== true) return false;
      if (cleared !== 1) return false;
    } finally {
      sandbox.setTimeout = realSetTimeout;
      sandbox.clearTimeout = realClearTimeout;
    }
    return true;
  });

  check('T359: 静态契约——流式读帧必须走看门狗、module 路必须有周期落盘', () => {
    const src = fs.readFileSync('src/static/js/graph-workflow-stream.js', 'utf8');
    const framesStart = src.indexOf('async function* _sseContentFrames');
    const framesEnd = src.indexOf('async function _streamCustomNodeResponse');
    if (framesStart === -1 || framesEnd === -1 || framesEnd <= framesStart) throw new Error('找不到流式读帧段');
    if (!src.slice(framesStart, framesEnd).includes('_readStreamChunk(reader)')) {
      throw new Error('读帧没接看门狗（reader.read() 裸调＝挂死时收尾永不执行）');
    }
    const modStart = src.indexOf('async function _streamCustomNodeResponse');
    const modEnd = src.indexOf('async function _streamAnalysisResponse');
    const seg = src.slice(modStart, modEnd);
    if (!seg.includes('function scheduleSave') || !seg.includes('scheduleSave();')) {
      throw new Error('module 流式路没接周期落盘');
    }
    return true;
  });

  serialCheck('2026-12-26 拍板：连续 7 分钟纯思考不被无正文看门狗掐，正文后照常出', async () => {
    const realSetTimeout = sandbox.setTimeout;
    const realClearTimeout = sandbox.clearTimeout;
    let nowMs = 0;
    let nextId = 1;
    const timers = new Map();
    const seenMs = new Set();
    let cancelled = 0;
    const fireDue = () => {
      for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due)) {
        if (t.due <= nowMs) { timers.delete(id); try { t.fn(); } catch (e) {} }
      }
    };
    sandbox.setTimeout = (fn, ms) => {
      if (typeof ms === 'number' && ms >= 60000) {
        const id = nextId++;
        seenMs.add(ms);
        timers.set(id, { fn, due: nowMs + ms });
        return id;
      }
      try { fn(); } catch (e) { /* 渲染桩忽略 */ }
      return 0;
    };
    sandbox.clearTimeout = (id) => { timers.delete(id); };
    try {
      const encoder = new TextEncoder();
      // 6 段纯 reasoning（每段间隔 70 秒虚拟时间＝420 秒纯思考、正文 0），随后正文 1 段＋[DONE]
      const rLines = Array.from({ length: 6 }, () =>
        'data: {"choices":[{"delta":{"reasoning_content":"一段思考"}}]}\n\n');
      const chunks = [...rLines, 'data: {"choices":[{"delta":{"content":"<html>ok</html>"}}]}\n\n', 'data: [DONE]\n\n'];
      let i = 0;
      const reader = {
        read: async () => {
          nowMs += 70 * 1000;   // 每次 read 推进 70 秒并触发到点定时器
          fireDue();
          return i < chunks.length ? { done: false, value: encoder.encode(chunks[i++]) } : { done: true };
        },
        cancel: () => { cancelled++; },
      };
      let text = '';
      for await (const piece of sandbox._sseContentFrames({ body: { getReader: () => reader } })) {
        text += piece;
      }
      if (text !== '<html>ok</html>') throw new Error('长思考后的正文没完整收到：' + text);
      if (cancelled !== 0) throw new Error('纯思考期间读流被取消（无正文硬超时仍在）');
      if (seenMs.size !== 1 || !seenMs.has(190000)) throw new Error('读流只应挂 190s 字节静默看门狗，实际：' + [...seenMs].join(','));
      return true;
    } finally {
      timers.clear();
      sandbox.setTimeout = realSetTimeout;
      sandbox.clearTimeout = realClearTimeout;
    }
  });

  serialCheck('2026-12-26 连接保护仍在：完全无字节达 190s 仍抛 TimeoutError', async () => {
    const realSetTimeout = sandbox.setTimeout;
    const realClearTimeout = sandbox.clearTimeout;
    let savedFn = null;
    let cancelled = 0;
    sandbox.setTimeout = (fn) => { savedFn = fn; return 1; };
    sandbox.clearTimeout = () => {};
    try {
      const reader = { read: () => new Promise(() => {}), cancel: () => { cancelled++; } };
      const pending = sandbox._sseContentFrames({ body: { getReader: () => reader } }).next();
      // 让 generator 先推进到 await _readStreamChunk
      await Promise.resolve();
      await Promise.resolve();
      if (typeof savedFn !== 'function') throw new Error('静默看门狗未挂上');
      savedFn();
      let err = null;
      try { await pending; } catch (e) { err = e; }
      if (!err || err.name !== 'TimeoutError') throw new Error('预期 TimeoutError，实得 ' + (err && err.name));
      if (!/190\s*秒/.test(String(err.message || ''))) throw new Error('超时报错文案未对齐 190 秒：' + err.message);
      if (cancelled !== 1) throw new Error('超时未取消读流');
      return true;
    } finally {
      sandbox.setTimeout = realSetTimeout;
      sandbox.clearTimeout = realClearTimeout;
    }
  });

  await _serialTail;
  await drain();
}
