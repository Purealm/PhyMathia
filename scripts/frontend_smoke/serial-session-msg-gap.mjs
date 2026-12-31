// T356 补传竞态回归（2026-11-20）：打开一张「服务端缺消息文件」的缺口画布 A，
// 图状态还在加载（真实网络请求）时切到画布 B。旧实现在 await 回来后直接读模块级
// chatHistory（此时已被 B 的 switchToSession 改写成 B 的消息）并补传到 A——A 的
// 服务端存档被写入 B 的对话，再随 15 秒并集同步扩散到其他设备。
// 本用例真跑 switchToSession：graph:<A> 请求停在闸门 → 切 B（完整走完）→ 放行 A，
// 断言没有任何发往 A 的消息 POST 带 B 的内容（切走即放弃，交给 15 秒同步兜底）；
// 随后单独打开 A，仍应把 A 自己的历史补传上去（守卫不许误伤正常功能）。
import { check, drain, sandbox, storageData, restoreWindowStub, vm } from './_runner.mjs';

const A = 'sess_gap_race_a';
const B = 'sess_gap_race_b';
const C = 'sess_gap_race_c';
const A_MSGS = [{ role: 'user', content: 'A 的旧问题', timestamp: 1001 }];
const B_MSGS = [{ role: 'user', content: 'B 的新问题', timestamp: 2001 }];
const SESSIONS = {
  [A]: { id: A, title: '画布 A', sessionId: 'p_' + A, createdAt: 1, updatedAt: 1 },
  [B]: { id: B, title: '画布 B', sessionId: 'p_' + B, createdAt: 2, updatedAt: 2 },
  [C]: { id: C, title: '画布 C', sessionId: 'p_' + C, createdAt: 3, updatedAt: 3 },
};

export async function run() {
  check('T356 竞态：打开缺口画布 A 时切到 B，A 的补传不得写入 B 的对话', async () => {
    const keys = ['phymathia_sessions', 'phymathia_current_session',
      'phymathia_msgs_' + A, 'phymathia_msgs_' + B, 'phymathia_msgs_' + C];
    const prevStorage = {};
    for (const k of keys) prevStorage[k] = storageData[k];

    const prevFetch = sandbox.fetch;
    const prevAbortSignal = sandbox.AbortSignal;
    const prevStubs = {
      notifyHarnessCanvasChanged: sandbox.window.notifyHarnessCanvasChanged,
      resetSocraticBranch: sandbox.window.resetSocraticBranch,
      clearBranchAnchor: sandbox.window.clearBranchAnchor,
      renderGraphCanvas: sandbox.window.renderGraphCanvas,
    };
    const prevState = JSON.parse(vm.runInContext(
      'JSON.stringify({ sessions: sessions, currentSessionId: currentSessionId,'
      + ' chatHistory: chatHistory, SESSION_ID: SESSION_ID,'
      + ' serverAvailable: _serverAvailable, serverCheckedAt: _serverAvailableCheckedAt,'
      + ' serverKnown: _serverKnownLocalCacheSids ? Array.from(_serverKnownLocalCacheSids) : null,'
      + ' gapSids: Array.from(_serverMsgGapSids), tombstones: Array.from(_tombstonedSids),'
      + ' pushed: Array.from(_lastPushedMsgsSig) })', sandbox));

    let releaseGraphA = null;
    const graphAGate = new Promise(resolve => { releaseGraphA = resolve; });
    let markGraphAStarted = null;
    const graphAStarted = new Promise(resolve => { markGraphAStarted = resolve; });
    let holdGraphA = true;
    const posts = [];

    // vm 沙箱没有 Web 全局 AbortSignal（session.js 的 fetch 选项要用）
    sandbox.AbortSignal = AbortSignal;
    sandbox.window.notifyHarnessCanvasChanged = () => {};
    sandbox.window.resetSocraticBranch = () => {};
    sandbox.window.clearBranchAnchor = () => {};
    sandbox.window.renderGraphCanvas = () => {};
    sandbox.fetch = async (url, opts) => {
      const u = String(url || '');
      const method = (opts && opts.method) || 'GET';
      const okJson = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
      const msgMatch = u.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (msgMatch && method === 'POST') {
        let body = {};
        try { body = JSON.parse(opts.body || '{}'); } catch (e) {}
        posts.push({ sid: decodeURIComponent(msgMatch[1]), msgs: Array.isArray(body.messages) ? body.messages : [] });
        return { ok: true, status: 200, headers: { get: () => '1' }, json: async () => ({}), text: async () => '{}' };
      }
      if (u === '/api/sessions' && method === 'GET') return okJson(SESSIONS);
      if (u.indexOf('/api/kv/') === 0 && method === 'GET') {
        const key = decodeURIComponent(u.slice('/api/kv/'.length));
        if (holdGraphA && key === 'graph:' + A) {
          if (markGraphAStarted) { const fn = markGraphAStarted; markGraphAStarted = null; fn(); }
          await graphAGate;
        }
        return okJson({ value: null });
      }
      return okJson({});
    };

    try {
      storageData['phymathia_sessions'] = JSON.stringify(SESSIONS);
      storageData['phymathia_current_session'] = C;
      storageData['phymathia_msgs_' + A] = JSON.stringify(A_MSGS);
      storageData['phymathia_msgs_' + B] = JSON.stringify(B_MSGS);
      storageData['phymathia_msgs_' + C] = '[]';
      vm.runInContext('sessions = ' + JSON.stringify(SESSIONS) + ';'
        + ' currentSessionId = ' + JSON.stringify(C) + '; chatHistory = [];'
        + ' SESSION_ID = ' + JSON.stringify(SESSIONS[C].sessionId) + ';'
        + ' _serverAvailable = true; _serverAvailableCheckedAt = Date.now();'
        + ' _serverKnownLocalCacheSids = new Set(' + JSON.stringify([A, B, C]) + ');'
        + ' _serverMsgGapSids.clear(); _serverMsgGapSids.add(' + JSON.stringify(A) + ');'
        + ' _tombstonedSids.clear();', sandbox);

      // A 打开：图状态请求卡在闸门（模拟慢网络），用户随即切到 B
      const switchA = sandbox.window.switchToSession(A);
      await Promise.race([
        graphAStarted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('A 的图状态请求没有发出，前置链路已断')), 1000)),
      ]);
      await sandbox.window.switchToSession(B);

      // 放行 A 的图状态请求：旧实现在这里读回已被改写成 B 的 chatHistory 并补传
      releaseGraphA();
      await switchA;

      const leaked = posts.filter(p => p.sid === A
        && p.msgs.some(m => m && m.content === 'B 的新问题'));
      if (leaked.length) {
        throw new Error('切到 B 后 A 的补传写入了 B 的对话：' + JSON.stringify(leaked));
      }

      // C-1：单独打开 A 时不再向 /api/sessions/{A}/messages 补传双写，保持零 POST
      holdGraphA = false;
      posts.length = 0;
      vm.runInContext(' currentSessionId = ' + JSON.stringify(C) + '; chatHistory = [];'
        + ' SESSION_ID = ' + JSON.stringify(SESSIONS[C].sessionId) + ';', sandbox);
      await sandbox.window.switchToSession(A);
      if (posts.length !== 0) {
        throw new Error('C-1 已停消息双写，打开画布 A 不应 POST /messages，实际 ' + posts.length);
      }
      return true;
    } finally {
      releaseGraphA();
      sandbox.fetch = prevFetch;
      sandbox.AbortSignal = prevAbortSignal;
      restoreWindowStub('notifyHarnessCanvasChanged', prevStubs.notifyHarnessCanvasChanged);
      restoreWindowStub('resetSocraticBranch', prevStubs.resetSocraticBranch);
      restoreWindowStub('clearBranchAnchor', prevStubs.clearBranchAnchor);
      restoreWindowStub('renderGraphCanvas', prevStubs.renderGraphCanvas);
      for (const k of keys) {
        if (prevStorage[k] === undefined) delete storageData[k];
        else storageData[k] = prevStorage[k];
      }
      vm.runInContext(' sessions = ' + JSON.stringify(prevState.sessions) + ';'
        + ' currentSessionId = ' + JSON.stringify(prevState.currentSessionId) + ';'
        + ' chatHistory = ' + JSON.stringify(prevState.chatHistory) + ';'
        + ' SESSION_ID = ' + JSON.stringify(prevState.SESSION_ID) + ';'
        + ' _serverAvailable = ' + JSON.stringify(prevState.serverAvailable) + ';'
        + ' _serverAvailableCheckedAt = ' + Number(prevState.serverCheckedAt || 0) + ';'
        + ' _serverKnownLocalCacheSids = '
        + (prevState.serverKnown ? 'new Set(' + JSON.stringify(prevState.serverKnown) + ')' : 'null') + ';'
        + ' _serverMsgGapSids.clear();'
        + prevState.gapSids.map(s => '_serverMsgGapSids.add(' + JSON.stringify(s) + ');').join('')
        + ' _tombstonedSids.clear();'
        + prevState.tombstones.map(s => '_tombstonedSids.add(' + JSON.stringify(s) + ');').join('')
        + ' _lastPushedMsgsSig.clear();'
        + prevState.pushed.map(([s, v]) => '_lastPushedMsgsSig.set(' + JSON.stringify(s) + ',' + JSON.stringify(v) + ');').join(''),
        sandbox);
    }
  });
  await drain();

  check('C-1 P2-5: 启动首屏本地缓存为空时并行拉服务端图与消息批次，过滤/投影后写回本机缓存', async () => {
    const sidBatch = 'sess_init_batch_p25';
    const sidGraph = 'sess_init_graph_p25';
    const sessionsMap = {
      [sidBatch]: { id: sidBatch, title: '首屏批次', sessionId: 'p_' + sidBatch, createdAt: 1, updatedAt: 2 },
      [sidGraph]: { id: sidGraph, title: '首屏图投影', sessionId: 'p_' + sidGraph, createdAt: 2, updatedAt: 1 },
    };
    const keys = ['phymathia_sessions', 'phymathia_current_session',
      'phymathia_msgs_' + sidBatch, 'phymathia_msgs_' + sidGraph,
      'phymathia_graph_' + sidBatch, 'phymathia_graph_' + sidGraph];
    const prevStorage = {};
    for (const k of keys) prevStorage[k] = storageData[k];
    const prevState = JSON.parse(vm.runInContext(
      'JSON.stringify({ sessions: sessions, currentSessionId: currentSessionId,'
      + ' chatHistory: chatHistory, SESSION_ID: SESSION_ID })', sandbox));
    const prevFetch = sandbox.fetch;
    const prevSignal = sandbox.AbortSignal;
    const prevShowToast = sandbox.showToast;
    const fnNames = ['renderCurrentChat', 'renderSessionList', 'updateDataStats',
      'pruneLocalSessionCaches', '_saveCurrentSessionToServer', '_maybeReattachPendingGenerations'];
    const prevFns = {};
    for (const name of fnNames) prevFns[name] = sandbox[name];
    const prevSettle = {
      settleGraphHistoryOnOpen: sandbox.window.settleGraphHistoryOnOpen,
      settleGraphHistoryBatchOnOpen: sandbox.window.settleGraphHistoryBatchOnOpen,
    };

    const calls = [];
    let scenario = null;
    const okJson = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    sandbox.AbortSignal = AbortSignal;
    sandbox.showToast = () => {};
    sandbox.renderCurrentChat = () => {};
    sandbox.renderSessionList = () => {};
    sandbox.updateDataStats = () => {};
    sandbox.pruneLocalSessionCaches = () => {};
    sandbox._saveCurrentSessionToServer = async () => {};
    sandbox._maybeReattachPendingGenerations = () => {};
    sandbox.window.settleGraphHistoryOnOpen = () => Promise.resolve();
    sandbox.window.settleGraphHistoryBatchOnOpen = () => Promise.resolve();
    sandbox.fetch = async (url, opts) => {
      const u = String(url || '');
      const method = (opts && opts.method) || 'GET';
      calls.push({ url: u, method });
      if (u === '/api/sessions/messages-batch' && method === 'POST') {
        let ids = [];
        try { ids = JSON.parse(opts.body || '{}').session_ids || []; } catch (e) {}
        const map = {};
        for (const id of ids) {
          map[id] = (scenario && scenario.batch && Object.prototype.hasOwnProperty.call(scenario.batch, id))
            ? scenario.batch[id] : [];
        }
        return okJson({ messages: map });
      }
      if (u.indexOf('/api/kv/') === 0 && method === 'GET') {
        return okJson({ value: scenario && scenario.graph ? scenario.graph : null });
      }
      return okJson({});
    };

    const resetStorage = (sid) => {
      for (const k of keys) delete storageData[k];
      storageData['phymathia_sessions'] = JSON.stringify({ [sid]: sessionsMap[sid] });
      storageData['phymathia_current_session'] = sid;
      delete storageData['phymathia_msgs_' + sid];
      delete storageData['phymathia_graph_' + sid];
      vm.runInContext('_invalidateGraphStateCache(' + JSON.stringify(sid) + ');', sandbox);
    };

    try {
      // 场景 1：本地缓存为空，批次返回 3 条（含已墓碑 1003），图返回墓碑 → 首屏过滤后剩 2 条并写回缓存
      const graph1 = {
        customNodes: [
          { id: 'q-1001', kind: 'user', fromMessage: true, content: '首屏问题', timestamp: 1001 },
          { id: 'a-1002', kind: 'answer', fromMessage: true, content: '首屏回答', timestamp: 1002 },
          { id: 'q-1003', kind: 'user', fromMessage: true, content: '已删消息', timestamp: 1003 },
        ],
        deletedMessageTimestamps: { '1003': true },
      };
      scenario = { graph: graph1, batch: {
        [sidBatch]: [
          { role: 'user', content: '首屏问题', timestamp: 1001 },
          { role: 'assistant', content: '首屏回答', timestamp: 1002 },
          { role: 'user', content: '已删消息', timestamp: 1003 },
        ],
      } };
      resetStorage(sidBatch);
      calls.length = 0;
      vm.runInContext('sessions = ' + JSON.stringify({ [sidBatch]: sessionsMap[sidBatch] }) + ';'
        + ' currentSessionId = null; chatHistory = []; SESSION_ID = "";', sandbox);
      await vm.runInContext('initSessionState()', sandbox);
      if (calls.length < 2 || calls[0].url !== '/api/sessions/messages-batch' || calls[0].method !== 'POST') {
        throw new Error('首屏应先发起消息批次请求（与图拉取并行），实际顺序：' + JSON.stringify(calls));
      }
      if (!calls.some(c => c.method === 'GET' && c.url === '/api/kv/' + encodeURIComponent('graph:' + sidBatch))) {
        throw new Error('首屏未拉取服务端图状态：' + JSON.stringify(calls));
      }
      const hist1 = JSON.parse(vm.runInContext('JSON.stringify(chatHistory)', sandbox));
      if (hist1.length !== 2 || hist1[0].content !== '首屏问题' || hist1[1].content !== '首屏回答') {
        throw new Error('首屏批次回填/墓碑过滤不对：' + JSON.stringify(hist1));
      }
      const cached1 = JSON.parse(storageData['phymathia_msgs_' + sidBatch] || 'null');
      if (!Array.isArray(cached1) || cached1.length !== 2) {
        throw new Error('首屏过滤后的消息未写回本机缓存：' + JSON.stringify(cached1));
      }
      if (!storageData['phymathia_graph_' + sidBatch]) throw new Error('首屏未把服务端图落本地缓存');

      // 场景 2：批次为空，靠服务端图投影补齐首屏消息并写回缓存
      const graph2 = { customNodes: [
        { id: 'q-2001', kind: 'user', fromMessage: true, content: '图里的首屏问题', timestamp: 2001 },
        { id: 'a-2002', kind: 'answer', fromMessage: true, content: '图里的首屏回答', timestamp: 2002 },
      ] };
      scenario = { graph: graph2, batch: { [sidGraph]: [] } };
      resetStorage(sidGraph);
      calls.length = 0;
      vm.runInContext('sessions = ' + JSON.stringify({ [sidGraph]: sessionsMap[sidGraph] }) + ';'
        + ' currentSessionId = null; chatHistory = []; SESSION_ID = "";', sandbox);
      await vm.runInContext('initSessionState()', sandbox);
      const hist2 = JSON.parse(vm.runInContext('JSON.stringify(chatHistory)', sandbox));
      if (hist2.length !== 2 || hist2[0].content !== '图里的首屏问题' || hist2[1].content !== '图里的首屏回答') {
        throw new Error('批次为空时首屏未由图投影补齐：' + JSON.stringify(hist2));
      }
      const cached2 = JSON.parse(storageData['phymathia_msgs_' + sidGraph] || 'null');
      if (!Array.isArray(cached2) || cached2.length !== 2 || cached2[0].content !== '图里的首屏问题') {
        throw new Error('图投影结果未写回首屏缓存：' + JSON.stringify(cached2));
      }
      return true;
    } finally {
      sandbox.fetch = prevFetch;
      if (prevSignal === undefined) delete sandbox.AbortSignal; else sandbox.AbortSignal = prevSignal;
      if (prevShowToast === undefined) delete sandbox.showToast; else sandbox.showToast = prevShowToast;
      for (const name of fnNames) {
        if (prevFns[name] === undefined) delete sandbox[name];
        else sandbox[name] = prevFns[name];
      }
      restoreWindowStub('settleGraphHistoryOnOpen', prevSettle.settleGraphHistoryOnOpen);
      restoreWindowStub('settleGraphHistoryBatchOnOpen', prevSettle.settleGraphHistoryBatchOnOpen);
      for (const k of keys) {
        if (prevStorage[k] === undefined) delete storageData[k];
        else storageData[k] = prevStorage[k];
      }
      vm.runInContext('_invalidateGraphStateCache(' + JSON.stringify(sidBatch) + ');'
        + '_invalidateGraphStateCache(' + JSON.stringify(sidGraph) + ');', sandbox);
      vm.runInContext(' sessions = ' + JSON.stringify(prevState.sessions) + ';'
        + ' currentSessionId = ' + JSON.stringify(prevState.currentSessionId) + ';'
        + ' chatHistory = ' + JSON.stringify(prevState.chatHistory) + ';'
        + ' SESSION_ID = ' + JSON.stringify(prevState.SESSION_ID) + ';', sandbox);
    }
  });
  await drain();
}
