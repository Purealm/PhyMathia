// 本机会话缓存 LRU（T348，2026-10-16）：本机 msgs_/graph_/graph_history_ 只留当前
// 会话＋最近 N 个会话，清理点在启动与切会话（严禁退出时机），服务端镜像一字不动
// （T212）；切回旧画布时消息/画布/撤销历史按需从服务端补回。回归四面：键→会话
// id 归类（history 不误判成 graph）、保留窗口选择、按窗口真删、源码契约
// （T342 删除回收 history 键 / 清理点无退出钩子）。
import { check, drain, sandbox, storageData, fs, vm, readJs } from './_runner.mjs';

export async function run() {
  const realActive = sandbox.window.getCurrentSessionId;
  const restoreActive = () => { sandbox.window.getCurrentSessionId = realActive; };

  check('T348: 保留窗口＝当前会话＋最近 N（history 键按会话 id 归类，不误判）', () => {
    const f = sandbox.window._localCacheEvictKeys;
    if (typeof f !== 'function') throw new Error('_localCacheEvictKeys 未暴露');
    const keys = [
      'phymathia_msgs_lru_a', 'phymathia_graph_lru_a', 'phymathia_graph_history_lru_a',
      'phymathia_msgs_lru_b', 'phymathia_graph_history_lru_b',
      'phymathia_msgs_lru_c', 'phymathia_graph_history_lru_c',
    ];
    sandbox.window.getCurrentSessionId = () => '';
    keys.forEach(k => { storageData[k] = 'x'; });
    try {
      const evict = f({ lru_a: { updatedAt: 1 }, lru_b: { updatedAt: 2 }, lru_c: { updatedAt: 3 } }, 'lru_a', '', 1);
      const set = new Set(evict);
      // lru_b 不在当前（a）也不在最近 1 个（c）里 → 它的键全清
      if (!set.has('phymathia_msgs_lru_b') || !set.has('phymathia_graph_history_lru_b')) return false;
      // a（当前）与 c（最近 1）全留；history_lru_a 必须被当 lru_a 的键留下，
      // 不能解析成会话 'history_lru_a' 而漏留/误删
      for (const k of ['phymathia_msgs_lru_a', 'phymathia_graph_lru_a', 'phymathia_graph_history_lru_a',
        'phymathia_msgs_lru_c', 'phymathia_graph_history_lru_c']) {
        if (set.has(k)) return false;
      }
      return true;
    } finally {
      keys.forEach(k => { delete storageData[k]; });
      restoreActive();
    }
  });

  check('T348: _pruneLocalSessionCachesCore 按窗口真删本地键、保留窗口内原样', () => {
    const f = sandbox.window._pruneLocalSessionCachesCore;
    if (typeof f !== 'function') throw new Error('_pruneLocalSessionCachesCore 未暴露');
    const snapshot = JSON.parse(JSON.stringify(storageData));
    sandbox.window.getCurrentSessionId = () => '';
    storageData['phymathia_msgs_lru_o'] = 'o';
    storageData['phymathia_graph_lru_o'] = '{}';
    storageData['phymathia_graph_history_lru_o'] = '[]';
    storageData['phymathia_msgs_lru_keep'] = 'k';
    storageData['phymathia_graph_history_lru_keep'] = '[]';
    try {
      const removed = f({ lru_o: { updatedAt: 1 }, lru_keep: { updatedAt: 2 } }, 'lru_keep', '', 1);
      const set = new Set(removed);
      if (!set.has('phymathia_msgs_lru_o') || !set.has('phymathia_graph_lru_o') || !set.has('phymathia_graph_history_lru_o')) return false;
      if (set.has('phymathia_msgs_lru_keep') || set.has('phymathia_graph_history_lru_keep')) return false;
      if (storageData['phymathia_msgs_lru_o'] !== undefined) return false;
      if (storageData['phymathia_graph_history_lru_o'] !== undefined) return false;
      if (storageData['phymathia_msgs_lru_keep'] === undefined) return false;
      return true;
    } finally {
      for (const k of Object.keys(storageData)) delete storageData[k];
      Object.assign(storageData, snapshot);
      restoreActive();
    }
  });

  check('T348/T342: 清理点只在启动/切会话/同步（无退出钩子）＋删除回收 history 键', () => {
    const src = readJs('src/static/js/session.js');
    const calls = src.match(/pruneLocalSessionCaches\('([a-z]+)'/g) || [];
    const allowed = new Set(["pruneLocalSessionCaches('startup'", "pruneLocalSessionCaches('switch'", "pruneLocalSessionCaches('sync'"]);
    if (calls.length !== 3) throw new Error('清理点应为启动/切会话/同步三处，实为 ' + calls.join(','));
    for (const c of calls) if (!allowed.has(c)) throw new Error('非法清理点：' + c);
    const bu = src.indexOf("window.addEventListener('beforeunload'");
    if (bu >= 0 && src.slice(bu, bu + 900).includes('pruneLocalSessionCaches')) {
      throw new Error('LRU 不得挂在 beforeunload/退出时机（T348 补充约束②）');
    }
    if (!src.includes("localStorage.removeItem('phymathia_graph_history_' + id)")) {
      throw new Error('_purgeSessionData 未回收 history 键（T342）');
    }
    if (!src.includes("localStorage.removeItem('phymathia_graph_history_' + dsid)")) {
      throw new Error('墓碑清理未回收 history 键（T342 同口径）');
    }
    if (!src.includes('lruKeepSids.has(sid)')) {
      throw new Error('15 秒同步缺保留窗口闸门，LRU 会被灌回');
    }
    if (!src.includes('_serverKnownLocalCacheSids = new Set(serverSessionIds)')) {
      throw new Error('LRU 缺「服务端确认存在」安全闸（本地独有画布是唯一副本，不可删）');
    }
    if (!src.includes('_serverKnownLocalCacheSids, _serverMsgGapSids);')) {
      throw new Error('LRU 未把服务端确认集喂给清理核（T356 起连缺口名单一起喂）');
    }
    return true;
  });

  check('T348: 服务端撤销镜像补回链路未动（跨开关页面撤销靠它）', () => {
    const src = fs.readFileSync('src/static/js/graph-history.js', 'utf8');
    const ensure = src.slice(src.indexOf('function _ensureGraphHistory'), src.indexOf('function _graphHistoryDedupe'));
    if (!ensure.includes('_upgradeGraphHistoryFromServer(sid)')) throw new Error('切会话/加载未接服务端历史补回');
    const slim = src.slice(src.indexOf('function _graphHistoryMirrorSlim'), src.indexOf('function _scheduleGraphHistoryMirror'));
    if (!slim.includes('pruned')) throw new Error('T212 服务端镜像减重口径被动过');
    return true;
  });

  // ===== T356：消息镜像缺口（2026-10-17 答辩后修复轮） =====
  check('T356: LRU 缺口护栏——服务端确认缺消息文件的会话，msgs 本地键不清、graph 照常回收', () => {
    const f = sandbox.window._localCacheEvictKeys;
    if (typeof f !== 'function') throw new Error('_localCacheEvictKeys 未暴露');
    const keys = [
      'phymathia_msgs_gap_s', 'phymathia_graph_gap_s', 'phymathia_graph_history_gap_s',
      'phymathia_msgs_ok_s',
    ];
    sandbox.window.getCurrentSessionId = () => '';
    keys.forEach(k => { storageData[k] = 'x'; });
    const gapSids = new Set(['gap_s']);
    try {
      // 两会话都不在保留窗口（当前空＋keep 0），都在服务端名录里（serverKnownSids 放行）
      const evict = f({ gap_s: { updatedAt: 1 }, ok_s: { updatedAt: 2 } }, '', '', 0,
        new Set(['gap_s', 'ok_s']), gapSids);
      const set = new Set(evict);
      // gap_s 的消息键是最后一份副本：不清；它的画布/撤销键服务端有镜像，照常回收
      if (set.has('phymathia_msgs_gap_s')) throw new Error('缺口会话的 msgs 键被 LRU 清了');
      if (!set.has('phymathia_graph_gap_s') || !set.has('phymathia_graph_history_gap_s')) {
        throw new Error('缺口护栏误伤同会话的 graph/history 键回收');
      }
      // 服务端有消息文件的会话（不在缺口名单）：msgs 照旧回收
      if (!set.has('phymathia_msgs_ok_s')) throw new Error('非缺口会话的 msgs 键没按旧口径回收');
      // 不传缺口名单（旧调用方）：行为与 T348 原口径完全一致
      const evictOld = f({ gap_s: { updatedAt: 1 } }, '', '', 0, new Set(['gap_s']));
      if (!new Set(evictOld).has('phymathia_msgs_gap_s')) throw new Error('旧口径被改动（应照清）');
      return true;
    } finally {
      keys.forEach(k => { delete storageData[k]; });
      restoreActive();
    }
  });

  check('C-1: 停止 T356 消息缺口补传与双写，启用图状态投影派生消息', () => {
    const src = readJs('src/static/js/session.js');
    if (src.includes('const pushGapIds = new Set()')) throw new Error('C-1 应移除 T356 pushGapIds 补传名单');
    if (src.includes('_serverMsgGapSids.has(id)')) throw new Error('C-1 切会话不应再补传 /messages');
    if (!src.includes('projectGraphStateToMessages')) throw new Error('C-1 缺少图投影派生消息调用');
    const proj = sandbox.window.projectGraphStateToMessages;
    if (typeof proj !== 'function') throw new Error('window.projectGraphStateToMessages 未暴露');
    const projected = proj({
      customNodes: [
        // 普通画布流程节点（无 fromMessage）：绝不得误投影为聊天消息
        { id: 'user-custom-1', kind: 'user', content: '奥托循环（画布节点）', timestamp: 900 },
        { id: 'answer-custom-1', kind: 'answer', analysis: '流程分析正文', timestamp: 901 },
        // 真正的聊天消息承载节点（fromMessage=true）
        { id: 'q-1001', kind: 'user', fromMessage: true, content: '问题A', timestamp: 1001, branchId: 'main' },
        { id: 'a-1002', kind: 'answer', fromMessage: true, content: '回答A', timestamp: 1002, branchId: 'main' },
        { id: 'q-1003', kind: 'user', fromMessage: true, content: '已删问题', timestamp: 1003, branchId: 'main' },
        { id: 'q-1004', kind: 'user', fromMessage: true, content: '按墓碑删', timestamp: 1004, branchId: 'main' },
      ],
      harnessDeleted: { 'q-1003': true },
      deletedMessageTimestamps: { '1004': true },
      harnessNodeOverrides: { 'a-1002': { content: '覆盖后的回答A' } },
    });
    if (projected.length !== 2) throw new Error('图投影应忽略普通流程节点并过滤已删节点，期望 2 条，实际 ' + projected.length);
    if (projected[0].role !== 'user' || projected[0].content !== '问题A') throw new Error('首条投影不对');
    if (projected[1].role !== 'assistant' || projected[1].content !== '覆盖后的回答A') throw new Error('覆写未生效');

    // 验证 _graphHistoryDedupe / _graphHistoryHydrate 对 fromMessage 节点相邻去重并无损还原
    const fm = [{ id: 'q-1', kind: 'user', fromMessage: true, content: '大段正文'.repeat(100), timestamp: 1 }];
    const deduped = vm.runInContext(
      '_graphHistoryDedupe([' +
      '  { sessionId: "s", state: { customNodes: ' + JSON.stringify(fm) + ' }, meta: null },' +
      '  { sessionId: "s", state: { customNodes: ' + JSON.stringify(fm.concat([{ id: 'user-custom-x', kind: 'user', content: '新卡' }])) + ' }, meta: null }' +
      '])', sandbox);
    if (!deduped[1].fromMsgRef) throw new Error('相邻未变 fromMessage 节点应标 fromMsgRef 去重');
    if (deduped[1].state.customNodes.some(n => n && n.fromMessage)) throw new Error('去重后的第二条不应重复存 fromMessage 节点');
    const hydrated = vm.runInContext('_graphHistoryHydrate(' + JSON.stringify(deduped) + ')', sandbox);
    if (!hydrated[1].state.customNodes.some(n => n && n.fromMessage && n.id === 'q-1')) {
      throw new Error('_graphHistoryHydrate 未无损还原 fromMessage 节点');
    }

    // P1-2：本地超限截断砍掉引用链实体源时，首个存活条目必须重植 checkpoint/fromMessage
    const sidCut = 'sess_c1_hist_head_cut';
    const histKeyCut = 'phymathia_graph_history_' + sidCut;
    const fmSrc = [{ id: 'q-1', kind: 'user', fromMessage: true, content: '截断后仍可水合的消息', timestamp: 1 }];
    const cpSrc = { nodes: ['cp-node'], edges: [] };
    const makeRow = (idx, pad) => ({
      sessionId: sidCut,
      state: {
        customNodes: JSON.parse(JSON.stringify(fmSrc)).concat([{ id: 'big-' + idx, kind: 'answer', content: pad }]),
        harnessCheckpoint: JSON.parse(JSON.stringify(cpSrc)),
      },
      meta: { summary: 'step' + idx, ts: idx },
    });
    const pad = '大'.repeat(600000);
    try {
      const rows = [makeRow(0, pad), makeRow(1, pad), makeRow(2, pad)];
      vm.runInContext('graphHistorySession = ' + JSON.stringify(sidCut) + ';'
        + 'graphUndoStack = ' + JSON.stringify(rows) + ';'
        + 'graphHistoryCursor = 3; graphHistoryLive = null; graphHistoryDropped = 0; graphHistoryRev = 0;', sandbox);
      vm.runInContext('_persistGraphHistory()', sandbox);
      const env = JSON.parse(storageData[histKeyCut]);
      if (!Array.isArray(env.e) || env.e.length < 1 || env.e.length >= rows.length) {
        throw new Error('本地超限截断未生效，剩余 ' + (env.e && env.e.length));
      }
      const first = env.e[0];
      if (first.checkpointRef || first.fromMsgRef) throw new Error('截断后首个存活条目仍带断链引用标记');
      if (!first.state.harnessCheckpoint) throw new Error('截断后首个存活条目丢了 checkpoint 实体');
      if (!first.state.customNodes.some(n => n && n.fromMessage && n.id === 'q-1')) {
        throw new Error('截断后首个存活条目丢了 fromMessage 实体');
      }
      const hydrated = vm.runInContext('_graphHistoryHydrate(' + JSON.stringify(env.e) + ')', sandbox);
      if (!hydrated[0].state.harnessCheckpoint || hydrated[0].state.harnessCheckpoint.nodes[0] !== 'cp-node') {
        throw new Error('截断后首个存活条目水合不出 checkpoint');
      }
      if (!hydrated[0].state.customNodes.some(n => n && n.fromMessage && n.id === 'q-1')) {
        throw new Error('截断后首个存活条目水合不出 fromMessage 节点');
      }
    } finally {
      delete storageData[histKeyCut];
      vm.runInContext('graphUndoStack = []; graphHistoryCursor = 0; graphHistoryLive = null; _graphHistoryMirrorPending = null; graphHistorySession = null;', sandbox);
    }

    // 验证 updateChatHistoryMessage（重生成/可视化编辑主力入口）同步写进 graph:<sid>
    const prevSid = vm.runInContext('currentSessionId', sandbox);
    const prevHist = vm.runInContext('JSON.stringify(chatHistory)', sandbox);
    const testSid = 'sess_c1_upd_msg';
    try {
      vm.runInContext('currentSessionId = ' + JSON.stringify(testSid) + ';'
        + 'chatHistory = [{ role: "assistant", content: "旧正文", timestamp: 7777 }];', sandbox);
      const okUpd = sandbox.window.updateChatHistoryMessage(7777, (item) => ({ ...item, content: '重生成后的新正文' }));
      if (!okUpd) throw new Error('updateChatHistoryMessage 应返回 true');
      const gAfter = vm.runInContext('getGraphState(' + JSON.stringify(testSid) + ')', sandbox);
      const pAfter = proj(gAfter);
      if (pAfter.length !== 1 || pAfter[0].content !== '重生成后的新正文') {
        throw new Error('updateChatHistoryMessage 未把新正文同步进 graph:<sid>：' + JSON.stringify(pAfter));
      }
    } finally {
      vm.runInContext('currentSessionId = ' + JSON.stringify(prevSid) + '; chatHistory = ' + prevHist + ';', sandbox);
      delete storageData['phymathia_graph_' + testSid];
    }

    // 验证超长历史容量护栏（_enforceGraphMessageCapacity）
    const hugeState = { customNodes: [] };
    for (let i = 0; i < 20; i++) {
      hugeState.customNodes.push({ id: 'a-' + (100 + i), kind: 'answer', role: 'assistant', fromMessage: true, content: '字'.repeat(160000), timestamp: 100 + i });
    }
    sandbox.window._enforceGraphMessageCapacity(hugeState);
    if (hugeState.customNodes[0].content.length > 20000) {
      throw new Error('容量护栏未对最早超长历史消息做温和截断');
    }
    if (hugeState.customNodes[19].content.length !== 160000) {
      throw new Error('容量护栏误伤了最新消息');
    }
    return true;
  });

  check('C-1 P2-3: 容量护栏按整图真实 UTF-8 字节算——少消息＋大画布节点也瘦身，保留最新消息与普通节点', () => {
    const oldContent = '旧'.repeat(100000);
    const newContent = '新'.repeat(100000);
    const bigContent = '画布'.repeat(100000);
    const state = { customNodes: [
      { id: 'a-old', kind: 'answer', role: 'assistant', fromMessage: true, content: oldContent, timestamp: 1, summary_detail: '详'.repeat(50000) },
      { id: 'a-new', kind: 'answer', role: 'assistant', fromMessage: true, content: newContent, timestamp: 2 },
      { id: 'big-node', kind: 'module', content: bigContent, timestamp: 3 },
    ] };
    const before = sandbox.window._graphStateSerializedBytes(state);
    if (before < 1000000) throw new Error('测试夹具序列化字节异常：' + before);
    const budget = before - 350000;
    const changed = sandbox.window._enforceGraphMessageCapacity(state, budget);
    const after = sandbox.window._graphStateSerializedBytes(state);
    if (!changed || after > budget) throw new Error('整图超预算未触发瘦身：' + before + ' → ' + after + '（预算 ' + budget + '）');
    if (state.customNodes.length !== 3) throw new Error('容量护栏不得丢弃消息或普通节点');
    if (state.customNodes[0].summary_detail.length > 200) throw new Error('最早的 summary_detail 未先瘦身');
    if (state.customNodes[0].content.length > 16000 + 40) throw new Error('较早消息正文未降档：' + state.customNodes[0].content.length);
    if (state.customNodes[1].content !== newContent) throw new Error('最新消息被误伤');
    if (state.customNodes[2].content !== bigContent) throw new Error('普通画布节点被误改');
    // 合并新消息内部也走同一护栏：即使消息数很少，也按整图字节降档旧消息且保留新消息
    const mergeState = { customNodes: [
      { id: 'a-old', kind: 'answer', role: 'assistant', fromMessage: true, content: 'B'.repeat(300000), timestamp: 11 },
      { id: 'big-canvas', kind: 'module', content: 'A'.repeat(4500000), timestamp: 12 },
    ] };
    const merged = sandbox.window.mergeMessagesIntoGraphState(mergeState, [
      { role: 'assistant', content: '刚生成的新消息', timestamp: 13 },
    ]);
    const mergedNew = merged.customNodes.find(n => n && n.fromMessage && n.timestamp === 13);
    const mergedOld = merged.customNodes.find(n => n && n.fromMessage && n.timestamp === 11);
    if (!mergedNew || mergedNew.content !== '刚生成的新消息') throw new Error('合并时新消息丢失或被改写');
    if (!mergedOld || mergedOld.content.length > 240) throw new Error('合并时旧消息未按整图预算瘦身：' + (mergedOld && mergedOld.content.length));
    if (!merged.customNodes.some(n => n && n.id === 'big-canvas')) throw new Error('合并时普通画布节点丢失');
    return true;
  });

  check('C-1 P2-3: _degradeGraphStateFor413 压到 3MB 内且保留最新消息节点', () => {
    const oldContent = '旧'.repeat(800000);
    const newContent = '新'.repeat(300000);
    const state = { customNodes: [
      { id: 'a-old', kind: 'answer', role: 'assistant', fromMessage: true, content: oldContent, timestamp: 21 },
      { id: 'a-new', kind: 'answer', role: 'assistant', fromMessage: true, content: newContent, timestamp: 22 },
    ] };
    if (sandbox.window._graphStateSerializedBytes(state) <= 3000000) throw new Error('降级夹具未超过 3MB');
    const changed = sandbox.window._degradeGraphStateFor413(state);
    const after = sandbox.window._graphStateSerializedBytes(state);
    if (!changed || after > 3000000) throw new Error('413 降级后仍超 3MB：' + after);
    if (state.customNodes.length !== 2) throw new Error('413 降级不得丢消息节点');
    if (state.customNodes[1].content !== newContent) throw new Error('413 降级误伤最新消息');
    if (!state.customNodes[0].content.includes('历史消息已按容量上限截断')) throw new Error('旧消息未带截断提示');
    return true;
  });

  // ===== T349：清空画布回收撤销历史（2026-10-17）=====
  check('T349: discardGraphHistoryForSession 三清——内存栈/本地键/在途镜像，服务端镜像发 DELETE', () => {
    if (typeof sandbox.window.discardGraphHistoryForSession !== 'function') {
      throw new Error('graph-history.js 未暴露 discardGraphHistoryForSession（window 导出随件）');
    }
    const sid = 'sess_clear_hist';
    const histKey = 'phymathia_graph_history_' + sid;
    sandbox.window.getCurrentSessionId = () => sid;
    const posts = [];
    const realFetch = sandbox.fetch;
    sandbox.fetch = (url, opts) => { posts.push({ url, opts }); return realFetch(url, opts); };
    storageData[histKey] = '[]';
    try {
      vm.runInContext('graphHistorySession = ' + JSON.stringify(sid) + ';'
        + 'graphUndoStack = [{ sessionId: ' + JSON.stringify(sid) + ', state: { a: 1 }, messages: null, meta: { source: "user", summary: "x", ts: 1 } }];'
        + 'graphHistoryCursor = 1;'
        + 'graphHistoryLive = { sessionId: ' + JSON.stringify(sid) + ', state: { b: 2 }, messages: null, meta: { source: "now", summary: "最新状态", ts: 2 } };'
        + '_scheduleGraphHistoryMirror(' + JSON.stringify(sid) + ', { v: 2, e: [{ sessionId: ' + JSON.stringify(sid) + ', state: {}, meta: null }], c: 1, l: null });', sandbox);
      sandbox.window.discardGraphHistoryForSession(sid);   // 同步副作用当场生效，DELETE 浮空走桩
      if (vm.runInContext('graphUndoStack.length + "/" + graphHistoryCursor + "/" + graphHistoryLive', sandbox) !== '0/0/null') {
        throw new Error('内存撤销栈/游标/最新锚点没清');
      }
      if (storageData[histKey] !== undefined) throw new Error('本地 history 键没删');
      if (vm.runInContext('_graphHistoryMirrorPending', sandbox) !== null) {
        throw new Error('在途镜像没作废（800ms 防抖会把旧栈 POST 回服务端）');
      }
      if (posts.length !== 1 || posts[0].opts.method !== 'DELETE') throw new Error('服务端镜像没发 DELETE');
      if (posts[0].url !== '/api/kv/' + encodeURIComponent('graph_history:' + sid)) {
        throw new Error('DELETE 键不对：' + posts[0].url);
      }
      return true;
    } finally {
      sandbox.fetch = realFetch;
      delete storageData[histKey];
      restoreActive();
    }
  });

  check('T349: clearChat 接撤销历史回收（与 T342 删除画布同口径）', () => {
    const src = readJs('src/static/js/session.js');
    if (!src.includes('await window.discardGraphHistoryForSession(currentSessionId)')) {
      throw new Error('clearChat 未接 discardGraphHistoryForSession');
    }
    return true;
  });

  // 本文件唯一的异步用例，放最后：check 不 await 异步断言，放中间会与后续同步用例
  // 并发跑同一沙箱（AGENTS 混排坑）
  check('T349: 清空后迟到的服务端存档补回被纪元号作废', async () => {
    const sid = 'sess_wipe_epoch';
    sandbox.window.getCurrentSessionId = () => sid;
    let release;
    const gate = new Promise(r => { release = r; });
    const old = [{ sessionId: sid, state: { old: 1 }, meta: null }];
    const realFetch = sandbox.fetch;
    sandbox.fetch = async (url, opts) => {
      if (opts && opts.method === 'DELETE') return realFetch(url, opts);  // 清空的 DELETE 放行
      await gate;                                                          // 存档 GET 停在闸门
      return { ok: true, status: 200, json: async () => ({ value: old }) };
    };
    try {
      vm.runInContext('graphHistorySession = ' + JSON.stringify(sid) + '; graphUndoStack = []; graphHistoryCursor = 0; graphHistoryLive = null;', sandbox);
      sandbox._upgradeGraphHistoryFromServer(sid);
      await new Promise(r => setTimeout(r, 5));          // 补回起飞、停在闸门
      sandbox.window.discardGraphHistoryForSession(sid); // 清空：纪元号 +1（不 await）
      release();
      await new Promise(r => setTimeout(r, 10));
      if (vm.runInContext('graphUndoStack.length', sandbox) !== 0) {
        throw new Error('迟到存档把清空后的栈接回来了（纪元号闸失效）');
      }
      return true;
    } finally {
      sandbox.fetch = realFetch;
      release();
      restoreActive();
    }
  });

  await drain();

  check('C-1 P2-3: _postGraphState 遇 413 自动降级重发一次，新消息保留且提示已精简', async () => {
    const sid = 'sess_c1_413_retry';
    const key = 'phymathia_graph_' + sid;
    const prevKeyRaw = storageData[key];
    const prevFetch = sandbox.fetch;
    const prevToast = sandbox.showToast;
    const prevSignal = sandbox.AbortSignal;
    const toasts = [];
    const bodies = [];
    let calls = 0;
    sandbox.AbortSignal = { timeout: () => ({ __timeout: true }) };
    sandbox.showToast = (msg) => { toasts.push(String(msg)); };
    sandbox.fetch = async (url, init) => {
      calls++;
      let body = null;
      try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
      bodies.push({ url: String(url), body });
      if (calls === 1) return { ok: false, status: 413, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    try {
      const oldContent = '旧'.repeat(800000);
      const newContent = '新'.repeat(300000);
      const state = { updatedAt: 123, customNodes: [
        { id: 'a-old', kind: 'answer', role: 'assistant', fromMessage: true, content: oldContent, timestamp: 31 },
        { id: 'a-new', kind: 'answer', role: 'assistant', fromMessage: true, content: newContent, timestamp: 32 },
      ] };
      const ok = await sandbox.window.postGraphStateMerged(sid, state);
      if (!ok) throw new Error('413 降级重试后应保存成功');
      if (calls !== 2) throw new Error('413 应只重试一次，实际请求 ' + calls + ' 次');
      if (bodies[0].url !== '/api/kv/' + encodeURIComponent('graph:' + sid)) throw new Error('请求地址不对：' + bodies[0].url);
      if (bodies[1].body.protocol !== 2 || !bodies[1].body.graph_merge) throw new Error('重试未保持 protocol:2 合并信封');
      const nodes = (bodies[1].body.value && bodies[1].body.value.customNodes) || [];
      if (nodes.length !== 2) throw new Error('降级后消息节点数变了：' + nodes.length);
      const newest = nodes.find(n => n && n.id === 'a-new');
      if (!newest || newest.content !== newContent) throw new Error('413 降级把新消息丢了或改了正文');
      const oldest = nodes.find(n => n && n.id === 'a-old');
      if (!oldest || oldest.content.length > 20000) throw new Error('413 降级未精简旧消息');
      if (!toasts.some(t => t.includes('已精简较早消息后保存'))) throw new Error('降级保存成功缺 toast：' + JSON.stringify(toasts));
      const stored = JSON.parse(storageData[key] || 'null');
      if (!stored || !Array.isArray(stored.customNodes) || !stored.customNodes.some(n => n && n.id === 'a-new')) {
        throw new Error('降级保存成功后未回写本机图缓存');
      }
      return true;
    } finally {
      sandbox.fetch = prevFetch;
      sandbox.showToast = prevToast;
      if (prevSignal === undefined) delete sandbox.AbortSignal; else sandbox.AbortSignal = prevSignal;
      if (prevKeyRaw === undefined) delete storageData[key]; else storageData[key] = prevKeyRaw;
    }
  });

  await drain();
}
