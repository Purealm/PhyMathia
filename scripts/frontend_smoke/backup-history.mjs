// 本机历史备份（#510①，2026-12-28）：数据管理页「本机历史备份」入口原先零冒烟覆盖。
// 行为用例真跑 updateHistoryBackupStats / backupLocalHistories（换 fetch/document/
// showToast/AbortSignal 桩，用毕还原），覆盖空态、统计文案、逐会话 POST（URL 编码/
// JSON/超时信号/按钮禁用与复原）、部分失败继续与跳过空键。本域自带收口线，接在
// backup-quota 之后、全量收尾哨兵之前。
import { check, drain, sandbox, vm, storageData, loose } from './_runner.mjs';

const CREATED_MSGS_KEYS = () => Object.keys(storageData).filter(k => k.startsWith('phymathia_msgs_'));

// 装桩：返回 { out 观测值, capture 取数（还原前调）, restore }。
// msgs 的 key 可写裸 sid（自动补 phymathia_msgs_ 前缀）或完整键；值可为对象/数组或原样字符串。
// graphs 的 key 同理补 phymathia_graph_ 前缀（可传 history_/text_scale 等完整键验证排除口径）。
function enter({ msgs = {}, graphs = {}, fetchImpl = null } = {}) {
  const storageSnap = { ...storageData };
  const hadSignal = Object.prototype.hasOwnProperty.call(sandbox, 'AbortSignal');
  const prevSignal = sandbox.AbortSignal;
  const prev = { fetch: sandbox.fetch, doc: sandbox.document, toast: sandbox.showToast };
  const els = {
    historyBackupStats: { textContent: '' },
    historyBackupBtn: { disabled: false, textContent: '备份到项目文件夹' },
  };
  const out = { calls: [], toasts: [], timeouts: [], btnAtFetch: [], stats: '', btn: null };

  Object.keys(storageData).forEach(k => {
    if (k.startsWith('phymathia_msgs_') || k.startsWith('phymathia_graph_')) delete storageData[k];
  });
  Object.keys(msgs).forEach(k => {
    const key = k.startsWith('phymathia_msgs_') ? k : 'phymathia_msgs_' + k;
    const v = msgs[k];
    storageData[key] = typeof v === 'string' ? v : JSON.stringify(v);
  });
  Object.keys(graphs).forEach(k => {
    const key = k.startsWith('phymathia_graph_') ? k : 'phymathia_graph_' + k;
    const v = graphs[k];
    storageData[key] = typeof v === 'string' ? v : JSON.stringify(v);
  });

  sandbox.fetch = async (url, init) => {
    out.calls.push({ url: String(url), init: init || {} });
    out.btnAtFetch.push({
      disabled: els.historyBackupBtn.disabled,
      text: els.historyBackupBtn.textContent,
    });
    if (fetchImpl) return fetchImpl(String(url), init || {}, out);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  // 沙箱没有平台全局 AbortSignal：backupLocalHistories 每次请求都调 timeout(10000)，
  // 这里记下实参并把返回的对象塞进 fetch 选项供断言。
  sandbox.AbortSignal = {
    timeout: (ms) => { out.timeouts.push(ms); return { __timeout: true, ms }; },
  };
  // getElementById 走外层代理、未登记 id 给中性 loose 元素——替身绝不回摸 prev.doc。
  sandbox.document = new Proxy(prev.doc, {
    get(t, p) {
      if (p === 'getElementById') return (id) => els[id] || loose('element#' + String(id));
      return t[p];
    },
  });
  sandbox.showToast = (msg) => { out.toasts.push(String(msg)); };

  const capture = () => {
    out.stats = els.historyBackupStats.textContent;
    out.btn = { disabled: els.historyBackupBtn.disabled, text: els.historyBackupBtn.textContent };
  };
  const restore = () => {
    sandbox.fetch = prev.fetch;
    sandbox.document = prev.doc;
    sandbox.showToast = prev.toast;
    if (hadSignal) sandbox.AbortSignal = prevSignal;
    else delete sandbox.AbortSignal;
    Object.keys(storageData).forEach(k => { delete storageData[k]; });
    Object.assign(storageData, storageSnap);
  };
  return { out, capture, restore };
}

async function runBackup(opts) {
  const env = enter(opts);
  try {
    await vm.runInContext('backupLocalHistories()', sandbox);
    env.capture();
  } finally {
    env.restore();
  }
  return env.out;
}

export async function run() {
  // 本域整体换全局桩：先等前面各域在途的异步用例落地，再串行跑自己的
  await drain();

  check('backup-history: 统计文案——空态/多会话计数，空数组与损坏 JSON 不计入', () => {
    const env = enter({
      msgs: {
        s1: [{ role: 'user', content: 'a', timestamp: 1 }],
        s2: [
          { role: 'user', content: 'b', timestamp: 2 },
          { role: 'assistant', content: 'c', timestamp: 3 },
        ],
        empty: [],
        bad: '{not json',
        obj: '{"a":1}',
        'phymathia_msgs_': [{ role: 'user', content: '无 sid', timestamp: 4 }],
      },
    });
    try {
      vm.runInContext('updateHistoryBackupStats()', sandbox);
      env.capture();
      if (env.out.stats !== '本机缓存 2 个会话 · 3 条消息') {
        throw new Error('多会话统计文案不对：' + env.out.stats);
      }
      CREATED_MSGS_KEYS().forEach(k => { delete storageData[k]; });
      vm.runInContext('updateHistoryBackupStats()', sandbox);
      env.capture();
      if (env.out.stats !== '本机缓存没有消息（服务端是唯一副本）') {
        throw new Error('空态文案不对：' + env.out.stats);
      }
      return true;
    } finally {
      env.restore();
    }
  });
  await drain();

  check('backup-history: 本机没有有效消息时只提示不请求、不按钮', async () => {
    const r = await runBackup({
      msgs: { empty: [], bad: '{broken', obj: '{"a":1}' },
    });
    if (r.calls.length !== 0) throw new Error('空态不该发任何请求，实发：' + r.calls.map(c => c.url).join(', '));
    if (r.timeouts.length !== 0) throw new Error('空态不该创建超时信号');
    if (JSON.stringify(r.toasts) !== JSON.stringify(['本机没有可备份的消息'])) {
      throw new Error('空态 toast 不对：' + JSON.stringify(r.toasts));
    }
    if (r.btn.disabled !== false || r.btn.text !== '备份到项目文件夹') {
      throw new Error('空态不该改按钮：' + JSON.stringify(r.btn));
    }
    return true;
  });
  await drain();

  check('backup-history: 逐会话 POST（URL 编码/JSON/10 秒超时）＋备份中禁用按钮并复原＋刷新统计与成功 toast', async () => {
    const sid1 = 'a b/甲';
    const sid2 = 's2';
    const many = [
      { role: 'user', content: '问题', timestamp: 10 },
      { role: 'assistant', content: '回答', timestamp: 11 },
      { role: 'user', content: '追问', timestamp: 12 },
    ];
    const one = [{ role: 'user', content: '单条', timestamp: 20 }];
    const r = await runBackup({ msgs: { [sid1]: many, [sid2]: one } });
    const posts = r.calls.filter(c => c.init.method === 'POST');
    if (posts.length !== 2) throw new Error('应对 2 个会话各 POST 一次 /api/kv/graph:<sid>，实发 ' + posts.length);
    if (r.calls.some(c => c.url.includes('/messages'))) throw new Error('C-1 本机历史备份不应再打废弃的 /messages');
    const expectOrder = [sid1, sid2]; // 按消息条数降序（3 条在前）
    expectOrder.forEach((sid, i) => {
      const call = posts[i];
      const expectUrl = '/api/kv/' + encodeURIComponent('graph:' + sid);
      if (call.url !== expectUrl) throw new Error('第 ' + (i + 1) + ' 次 URL 不对：' + call.url + '，期望 ' + expectUrl);
      if (!call.init.headers || call.init.headers['Content-Type'] !== 'application/json') {
        throw new Error('缺 JSON Content-Type：' + JSON.stringify(call.init.headers));
      }
      const body = JSON.parse(call.init.body);
      const expectMsgs = i === 0 ? many : one;
      const fmNodes = (body.value && Array.isArray(body.value.customNodes))
        ? body.value.customNodes.filter(n => n && n.fromMessage) : [];
      if (fmNodes.length !== expectMsgs.length) {
        throw new Error('第 ' + (i + 1) + ' 次合并进图的消息条数不对：' + fmNodes.length);
      }
      if (!call.init.signal || call.init.signal.__timeout !== true) {
        throw new Error('第 ' + (i + 1) + ' 次缺 AbortSignal.timeout 信号');
      }
    });
    if (r.timeouts.some(ms => ms !== 10000) || r.timeouts.length < 2) {
      throw new Error('超时口径应均为 10000ms：' + JSON.stringify(r.timeouts));
    }
    if (r.btnAtFetch.some(b => b.disabled !== true || b.text !== '备份中…')) {
      throw new Error('请求在途时按钮应禁用并显示「备份中…」：' + JSON.stringify(r.btnAtFetch));
    }
    if (r.btn.disabled !== false || r.btn.text !== '备份到项目文件夹') {
      throw new Error('备份结束后按钮没复原：' + JSON.stringify(r.btn));
    }
    if (r.stats !== '本机缓存 2 个会话 · 4 条消息') {
      throw new Error('备份结束应刷新本机统计：' + r.stats);
    }
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 2 个会话到项目文件夹'])) {
      throw new Error('成功 toast 不对：' + JSON.stringify(r.toasts));
    }
    return true;
  });
  await drain();

  check('backup-history: 部分失败（500 与网络异常）继续处理其余会话，toast 记成功/失败数且按钮复原', async () => {
    const r = await runBackup({
      msgs: {
        s1: [{ role: 'user', timestamp: 1 }, { role: 'assistant', timestamp: 2 }, { role: 'user', timestamp: 3 }],
        s2: [{ role: 'user', timestamp: 4 }, { role: 'assistant', timestamp: 5 }],
        s3: [{ role: 'user', timestamp: 6 }],
      },
      fetchImpl: (url, init) => {
        if (init && init.method === 'POST') {
          if (url.includes('graph%3As1')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
          if (url.includes('graph%3As2')) return { ok: false, status: 500, json: async () => ({}) };
          throw new Error('network down');
        }
        return { ok: true, status: 200, json: async () => ({ value: {} }) };
      },
    });
    const postCalls = r.calls.filter(c => c.init.method === 'POST');
    if (postCalls.length !== 3) throw new Error('失败后应继续处理后续会话，实际只发了 ' + postCalls.length + ' 次 POST');
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 1 个会话，2 个失败'])) {
      throw new Error('部分失败 toast 不对：' + JSON.stringify(r.toasts));
    }
    if (r.btn.disabled !== false || r.btn.text !== '备份到项目文件夹') {
      throw new Error('部分失败后按钮没复原：' + JSON.stringify(r.btn));
    }
    if (r.stats !== '本机缓存 3 个会话 · 6 条消息') {
      throw new Error('部分失败后统计不刷新或口径不对：' + r.stats);
    }
    if (r.timeouts.some(ms => ms !== 10000) || r.timeouts.length < 3) {
      throw new Error('每次请求都应带 10 秒超时信号：' + JSON.stringify(r.timeouts));
    }
    return true;
  });
  await drain();

  check('backup-history: 循环中本机消息键被清空时跳过该会话，不把空消息推给服务端', async () => {
    const r = await runBackup({
      msgs: {
        s1: [{ role: 'user', timestamp: 1 }],
        s2: [{ role: 'user', timestamp: 2 }],
      },
      fetchImpl: () => {
        // 第一拍在途时另一处清掉了 s2 的缓存：第二圈重读 localStorage 应跳过而不是发空消息
        storageData['phymathia_msgs_s2'] = '[]';
        return { ok: true, status: 200 };
      },
    });
    const postCalls2 = r.calls.filter(c => c.init.method === 'POST');
    if (postCalls2.length !== 1) throw new Error('被清空的会话不该再 POST，实发：' + postCalls2.map(c => c.url).join(', '));
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 1 个会话到项目文件夹'])) {
      throw new Error('跳过空键后的 toast 口径不对：' + JSON.stringify(r.toasts));
    }
    if (r.stats !== '本机缓存 1 个会话 · 1 条消息') {
      throw new Error('跳过空键后的统计应反映当前本机内容：' + r.stats);
    }
    return true;
  });
  await drain();

  check('backup-history: 纯图会话（无 phymathia_msgs_*）计入统计并经 protocol:2 合并提交', async () => {
    const sid = 'pure_graph';
    const serverState = {
      customNodes: [
        { id: 'q-1', kind: 'user', fromMessage: true, content: '本机问题', timestamp: 1 },
        { id: 'a-2', kind: 'answer', fromMessage: true, content: '本机回答', timestamp: 2 },
        { id: 'srv-keep', kind: 'module', content: '服务端独有节点', timestamp: 3 },
      ],
      nodeSigs: { 'srv-keep': 'sig-srv' },
    };
    const localGraph = {
      customNodes: [
        { id: 'q-1', kind: 'user', fromMessage: true, content: '本机问题', timestamp: 1 },
        { id: 'a-2', kind: 'answer', fromMessage: true, content: '本机回答', timestamp: 2 },
        { id: 'local-custom', kind: 'module', content: '本机普通节点', timestamp: 4 },
      ],
      nodeSigs: { 'local-custom': 'sig-local' },
    };
    const r = await runBackup({
      graphs: {
        [sid]: localGraph,
        ['phymathia_graph_history_' + sid]: [{ state: {} }],
        'phymathia_graph_text_scale': '1.1',
      },
      fetchImpl: (url, init) => {
        if ((init.method || 'GET') === 'GET') {
          if (url === '/api/kv/' + encodeURIComponent('graph:' + sid)) {
            return { ok: true, status: 200, json: async () => ({ value: serverState }) };
          }
          return { ok: true, status: 200, json: async () => ({ value: null }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const gets = r.calls.filter(c => (c.init.method || 'GET') === 'GET');
    if (gets.length !== 1) throw new Error('应先 GET 服务端图现值一次，实发 ' + gets.length);
    if (gets[0].url !== '/api/kv/' + encodeURIComponent('graph:' + sid)) {
      throw new Error('GET 地址不对：' + gets[0].url);
    }
    if (gets[0].init.cache !== 'no-cache') throw new Error('GET 应带 cache:no-cache，实为 ' + gets[0].init.cache);
    const posts = r.calls.filter(c => c.init.method === 'POST');
    if (posts.length !== 1) throw new Error('纯图会话应 POST 一次 graph 状态，实发 ' + posts.length);
    const body = JSON.parse(posts[0].init.body);
    if (body.protocol !== 2 || !body.graph_merge || body.graph_merge.protocol !== 2) {
      throw new Error('未走 protocol:2＋graph_merge：' + JSON.stringify(body).slice(0, 200));
    }
    if (!body.graph_merge.base_node_sigs || typeof body.graph_merge.base_node_sigs !== 'object'
      || body.graph_merge.base_node_sigs['srv-keep'] !== 'sig-srv') {
      throw new Error('base_node_sigs 应取服务端现值签名：' + JSON.stringify(body.graph_merge));
    }
    const nodes = (body.value && body.value.customNodes) || [];
    const ids = nodes.map(n => n && n.id);
    for (const id of ['q-1', 'a-2', 'srv-keep', 'local-custom']) {
      if (!ids.includes(id)) throw new Error('合并结果缺节点 ' + id + '：' + ids.join(','));
    }
    if (!nodes.some(n => n && n.id === 'srv-keep' && n.content === '服务端独有节点')) {
      throw new Error('服务端独有节点被本机图覆盖丢了');
    }
    if (r.stats !== '本机缓存 1 个会话 · 2 条消息') {
      throw new Error('纯图会话统计应排除 history/text_scale 并计 fromMessage 数为 2，实为：' + r.stats);
    }
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 1 个会话到项目文件夹'])) {
      throw new Error('纯图会话备份 toast 不对：' + JSON.stringify(r.toasts));
    }
    return true;
  });
  await drain();

  check('backup-history: 读取服务端图失败时跳过会话不覆盖，toast 明示读取失败数', async () => {
    const r = await runBackup({
      graphs: {
        g500: { customNodes: [{ id: 'q-1', kind: 'user', fromMessage: true, content: '甲', timestamp: 1 }] },
        gthrow: { customNodes: [{ id: 'q-2', kind: 'user', fromMessage: true, content: '乙', timestamp: 2 }] },
      },
      fetchImpl: (url, init) => {
        if ((init.method || 'GET') === 'GET') {
          if (url.includes('g500')) return { ok: false, status: 500, json: async () => ({}) };
          if (url.includes('gthrow')) throw new Error('network down');
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    if (r.calls.some(c => c.init.method === 'POST')) {
      throw new Error('GET 失败时不得 POST 覆盖服务端，实发：' + r.calls.filter(c => c.init.method === 'POST').map(c => c.url).join(','));
    }
    if (r.timeouts.length < 2 || r.timeouts.some(ms => ms !== 10000)) {
      throw new Error('GET 也应带 10 秒超时信号：' + JSON.stringify(r.timeouts));
    }
    const want = '已备份 0 个会话，2 个失败（读取服务端失败 2 个已跳过，未覆盖）';
    if (JSON.stringify(r.toasts) !== JSON.stringify([want])) {
      throw new Error('GET 失败提示不对：' + JSON.stringify(r.toasts));
    }
    if (r.btn.disabled !== false || r.btn.text !== '备份到项目文件夹') {
      throw new Error('GET 失败后按钮没复原：' + JSON.stringify(r.btn));
    }
    return true;
  });
  await drain();

  check('backup-history: 恢复备份对纯图与 kv:graph 会话统一走 protocol:2＋graph_merge', async () => {
    const prevFetch = sandbox.fetch;
    const prevToast = sandbox.showToast;
    const snap = { ...storageData };
    const calls = [];
    sandbox.fetch = async (url, init) => {
      calls.push({ url: String(url), init: init || {} });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const data = {
      sessions: { s1: { id: 's1', title: '混合', updatedAt: 10 } },
      messages: {
        s1: [
          { role: 'user', content: '备份问题', timestamp: 100 },
          { role: 'assistant', content: '备份回答', timestamp: 101 },
        ],
      },
      knowledge: {}, formulas: {},
      graphs: {
        pure: { customNodes: [{ id: 'q-9', kind: 'user', fromMessage: true, content: '纯图消息', timestamp: 9 }] },
        history_old: [{ sessionId: 'history_old', state: {}, meta: null }],
      },
      kv: {
        'graph:kvSid': { customNodes: [{ id: 'a-8', kind: 'answer', fromMessage: true, content: 'KV图消息', timestamp: 8 }] },
      },
      graphHistories: {},
    };
    try {
      sandbox.__c1BackupData = data;
      await vm.runInContext('_pushBackupToExistingApis(__c1BackupData)', sandbox);
    } finally {
      delete sandbox.__c1BackupData;
      sandbox.fetch = prevFetch;
      sandbox.showToast = prevToast;
      Object.keys(storageData).forEach(k => { delete storageData[k]; });
      Object.assign(storageData, snap);
    }
    const graphPosts = calls.filter(c => c.init.method === 'POST' && String(c.url).startsWith('/api/kv/graph%3A'));
    const bySid = new Map();
    graphPosts.forEach(c => {
      const decoded = decodeURIComponent(String(c.url).slice('/api/kv/'.length));
      bySid.set(decoded.slice('graph:'.length), JSON.parse(c.init.body));
    });
    for (const sid of ['s1', 'pure', 'kvSid']) {
      if (!bySid.has(sid)) throw new Error('恢复备份未提交 graph:' + sid + '，实发：' + [...bySid.keys()].join(','));
      const body = bySid.get(sid);
      if (body.protocol !== 2 || !body.graph_merge || body.graph_merge.protocol !== 2) {
        throw new Error('graph:' + sid + ' 未走 protocol:2＋graph_merge：' + JSON.stringify(body).slice(0, 200));
      }
      if (!body.graph_merge.base_node_sigs || typeof body.graph_merge.base_node_sigs !== 'object') {
        throw new Error('graph:' + sid + ' 缺 base_node_sigs');
      }
    }
    if (bySid.has('history_old')) throw new Error('history_old 是旧历史键，不得当普通图提交');
    const s1Nodes = (bySid.get('s1').value.customNodes || []).filter(n => n && n.fromMessage);
    if (s1Nodes.length !== 2 || s1Nodes[0].content !== '备份问题' || s1Nodes[1].content !== '备份回答') {
      throw new Error('s1 的备份消息未合并进 fromMessage 节点：' + JSON.stringify(s1Nodes));
    }
    if (!(bySid.get('pure').value.customNodes || []).some(n => n && n.id === 'q-9')) {
      throw new Error('纯图会话节点丢失');
    }
    if (!(bySid.get('kvSid').value.customNodes || []).some(n => n && n.id === 'a-8')) {
      throw new Error('kv:graph 会话节点丢失');
    }
    return true;
  });
  await drain();
}
