// 本机历史备份（#510①，2026-12-28）：数据管理页「本机历史备份」入口原先零冒烟覆盖。
// 行为用例真跑 updateHistoryBackupStats / backupLocalHistories（换 fetch/document/
// showToast/AbortSignal 桩，用毕还原），覆盖空态、统计文案、逐会话 POST（URL 编码/
// JSON/超时信号/按钮禁用与复原）、部分失败继续与跳过空键。本域自带收口线，接在
// backup-quota 之后、全量收尾哨兵之前。
import { check, drain, sandbox, vm, storageData, loose } from './_runner.mjs';

const CREATED_MSGS_KEYS = () => Object.keys(storageData).filter(k => k.startsWith('phymathia_msgs_'));

// 装桩：返回 { out 观测值, capture 取数（还原前调）, restore }。
// msgs 的 key 可写裸 sid（自动补 phymathia_msgs_ 前缀）或完整键；值可为对象/数组或原样字符串。
function enter({ msgs = {}, fetchImpl = null } = {}) {
  const storageSnap = { ...storageData };
  const hadSignal = Object.prototype.hasOwnProperty.call(sandbox, 'AbortSignal');
  const prevSignal = sandbox.AbortSignal;
  const prev = { fetch: sandbox.fetch, doc: sandbox.document, toast: sandbox.showToast };
  const els = {
    historyBackupStats: { textContent: '' },
    historyBackupBtn: { disabled: false, textContent: '备份到项目文件夹' },
  };
  const out = { calls: [], toasts: [], timeouts: [], btnAtFetch: [], stats: '', btn: null };

  CREATED_MSGS_KEYS().forEach(k => { delete storageData[k]; });
  Object.keys(msgs).forEach(k => {
    const key = k.startsWith('phymathia_msgs_') ? k : 'phymathia_msgs_' + k;
    const v = msgs[k];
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
    if (r.calls.length !== 2) throw new Error('应对 2 个会话各 POST 一次，实发 ' + r.calls.length);
    const expectOrder = [sid1, sid2]; // 按消息条数降序（3 条在前）
    expectOrder.forEach((sid, i) => {
      const call = r.calls[i];
      const expectUrl = '/api/sessions/' + encodeURIComponent(sid) + '/messages';
      if (call.url !== expectUrl) throw new Error('第 ' + (i + 1) + ' 次 URL 不对：' + call.url + '，期望 ' + expectUrl);
      if (call.init.method !== 'POST') throw new Error('应走 POST：' + call.init.method);
      if (!call.init.headers || call.init.headers['Content-Type'] !== 'application/json') {
        throw new Error('缺 JSON Content-Type：' + JSON.stringify(call.init.headers));
      }
      const body = JSON.parse(call.init.body);
      const expectMsgs = i === 0 ? many : one;
      if (JSON.stringify(body.messages) !== JSON.stringify(expectMsgs)) {
        throw new Error('第 ' + (i + 1) + ' 次请求体消息不对：' + JSON.stringify(body));
      }
      if (!call.init.signal || call.init.signal.__timeout !== true) {
        throw new Error('第 ' + (i + 1) + ' 次缺 AbortSignal.timeout 信号');
      }
    });
    if (JSON.stringify(r.timeouts) !== '[10000,10000]') {
      throw new Error('超时口径应为 10000ms/次：' + JSON.stringify(r.timeouts));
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
      fetchImpl: (url) => {
        if (url.includes('/s1/')) return { ok: true, status: 200 };
        if (url.includes('/s2/')) return { ok: false, status: 500 };
        throw new Error('network down');
      },
    });
    if (r.calls.length !== 3) throw new Error('失败后应继续处理后续会话，实际只发了 ' + r.calls.length + ' 次');
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 1 个会话，2 个失败'])) {
      throw new Error('部分失败 toast 不对：' + JSON.stringify(r.toasts));
    }
    if (r.btn.disabled !== false || r.btn.text !== '备份到项目文件夹') {
      throw new Error('部分失败后按钮没复原：' + JSON.stringify(r.btn));
    }
    if (r.stats !== '本机缓存 3 个会话 · 6 条消息') {
      throw new Error('部分失败后统计不刷新或口径不对：' + r.stats);
    }
    if (JSON.stringify(r.timeouts) !== '[10000,10000,10000]') {
      throw new Error('三次请求都应带 10 秒超时信号：' + JSON.stringify(r.timeouts));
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
    if (r.calls.length !== 1) throw new Error('被清空的会话不该再 POST，实发：' + r.calls.map(c => c.url).join(', '));
    if (JSON.stringify(r.toasts) !== JSON.stringify(['已备份 1 个会话到项目文件夹'])) {
      throw new Error('跳过空键后的 toast 口径不对：' + JSON.stringify(r.toasts));
    }
    if (r.stats !== '本机缓存 1 个会话 · 1 条消息') {
      throw new Error('跳过空键后的统计应反映当前本机内容：' + r.stats);
    }
    return true;
  });
  await drain();
}
