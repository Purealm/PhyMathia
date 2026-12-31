// 串行边界：#651 刷新/离开再回来后恢复 Φ 后台 run 的进行中显示。
// 服务端 run 记录会持续累积 status/delta 进度事件；前端轮询按 events_after 游标
// 增量拉取并回放到 Φ 面板（状态行「后台任务：…（已解析 N 条操作）· 已用时」＋实时
// 气泡＋停止按钮），跑完仍落回原 Φ 会话历史、默认不自动应用。
// 本域真跑 pollPendingHarnessRuns / stopGraphHarness，独占 fetch 与 getElementById /
// createElement 桩；三个场景串行跑完，各自 try/finally 还原；域尾 await drain() 收口。
import { check, drain, sandbox, storageData, restoreWindowStub, vm } from './_runner.mjs';

const PHI = 'phi_bg_restore_fix';
const PHI_OTHER = 'phi_bg_restore_other';
const CANVAS = 'sess_bg_restore';
const TRACKED_KEY = 'phymathia_active_harness_runs';
const STORAGE_KEYS = [TRACKED_KEY, 'phymathia_harness_history_' + PHI, 'phymathia_phi_sessions', 'phymathia_current_phi_session'];
const WINDOW_STUBS = ['getCurrentSessionId', 'getSessionById'];
const BINDINGS = ['phiSessions', 'currentPhiId', 'harnessSessionEpoch', 'harnessHistoryLoad',
  'harnessHistory', 'harnessBusy', 'harnessResult', 'harnessResultApplied', 'harnessPhiError',
  'harnessPhiCelebrate', 'harnessRunStartTs', 'harnessStatusBaseText',
  '_harnessBgDisplayRunId', '_harnessBgDisplayCursor', '_harnessBgDisplayText',
  '_harnessBgDisplayStatusMsg', '_harnessBgDisplayStartTs'];

const _eval = (expr) => vm.runInContext(expr, sandbox);
const _ticks = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function _snapshotBindings() {
  const pairs = BINDINGS.map(k => JSON.stringify(k) + ':' + k).join(',');
  return JSON.parse(_eval('JSON.stringify({' + pairs + '})'));
}
function _restoreBindings(state) {
  sandbox.__bgRestoreTmp = JSON.stringify(state);
  try {
    _eval(BINDINGS.map(k => k + ' = JSON.parse(__bgRestoreTmp)[' + JSON.stringify(k) + '];').join(''));
  } finally {
    delete sandbox.__bgRestoreTmp;
  }
}

function _meta(runId, extra) {
  return Object.assign({
    runId,
    accountId: 'default',
    targetCanvasId: CANVAS,
    targetCanvasTitle: '测试画布',
    phiSessionId: PHI,
    phase: 'normal',
    binding: { phiId: PHI, sessionId: CANVAS, targetCanvasId: CANVAS, targetCanvasTitle: '测试画布', graphVersion: 'v1', epoch: 1, accountId: 'default' },
    instruction: '把便签一改成新内容',
    model: 'test-model',
    pureQuestion: false,
    degradeNotes: [],
    focusIds: [],
    canvasSelectedIds: [],
    startedAt: Date.now() - 5000,
  }, extra || {});
}

function _makeDom() {
  const statusEl = {
    textContent: '',
    className: 'graph-harness-status',
    classList: { contains(c) { return statusEl.className.split(/\s+/).indexOf(c) >= 0; } },
  };
  const stopBtn = { hidden: true };
  const contentEl = { innerHTML: '' };
  const chatEl = {
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    _hasBubble: false,
    _last: null,
    querySelector(sel) { return sel === '.graph-harness-message-live' && this._hasBubble ? this._last : null; },
    querySelectorAll(sel) { return sel === '.graph-harness-message-live' && this._hasBubble && this._last ? [this._last] : []; },
    appendChild(el) { this._last = el; this._hasBubble = true; return el; },
  };
  const createEl = () => ({
    tagName: 'DIV', className: '', innerHTML: '',
    querySelector(sel) { return sel.indexOf('message-content') >= 0 ? contentEl : null; },
    remove() { chatEl._hasBubble = false; },
  });
  return { statusEl, stopBtn, contentEl, chatEl, createEl };
}

const _okJson = (body) => ({
  ok: true, status: 200,
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

// 一次完整的恢复场景：起手把当前 Φ 会话/追踪表/面板 DOM 全部换成可控桩，跑完还原。
async function _withScenario(seed, fetchImpl, fn) {
  const prevStorage = {};
  for (const k of STORAGE_KEYS) prevStorage[k] = storageData[k];
  const prevStubs = {};
  for (const k of WINDOW_STUBS) prevStubs[k] = sandbox.window[k];
  const prevFetch = sandbox.fetch;
  const savedGEBI = sandbox.document.getElementById;
  const savedCreate = sandbox.document.createElement;
  const prevRenderMarkdown = sandbox.renderMarkdown;
  const prevState = _snapshotBindings();
  const dom = _makeDom();
  try {
    // 沙箱未装 marked：Markdown 渲染桩成纯文本，只验证实时气泡拿到的是进度/正文
    sandbox.renderMarkdown = (text) => String(text || '');
    for (const k of STORAGE_KEYS) delete storageData[k];
    storageData['phymathia_phi_sessions'] = JSON.stringify({
      [PHI]: { id: PHI, title: 'Φ 恢复', boundSid: CANVAS, createdAt: 0, updatedAt: 0 },
      [PHI_OTHER]: { id: PHI_OTHER, title: 'Φ 别的会话', boundSid: null, createdAt: 0, updatedAt: 0 },
    });
    storageData['phymathia_current_phi_session'] = PHI;
    storageData[TRACKED_KEY] = JSON.stringify(seed.tracked || {});
    _eval('phiSessions = JSON.parse(' + JSON.stringify(storageData['phymathia_phi_sessions']) + ');'
      + ' currentPhiId = ' + JSON.stringify(PHI) + ';'
      + ' harnessSessionEpoch = 3; harnessHistoryLoad = 0; harnessHistory = []; harnessBusy = false;'
      + ' harnessResult = null; harnessResultApplied = false; harnessPhiError = false; harnessPhiCelebrate = false;'
      + ' harnessRunStartTs = 0; harnessStatusTickId = null; harnessStatusBaseText = ""; harnessAbortController = null;'
      + ' harnessPanel = null; harnessPet = null; _harnessPollBusy = false; _harnessPollAgain = false;'
      + ' _harnessBgDisplayRunId = ""; _harnessBgDisplayCursor = 0; _harnessBgDisplayText = "";'
      + ' _harnessBgDisplayStatusMsg = ""; _harnessBgDisplayStartTs = 0; _liveHarnessRunIds.clear();'
      + ' window.__currentHarnessRunId = "";');
    sandbox.window.getCurrentSessionId = () => CANVAS;
    sandbox.window.getSessionById = (id) => (id === CANVAS ? { id: CANVAS, title: '测试画布' } : null);
    sandbox.document.getElementById = (id) => {
      if (id === 'graphHarnessStatus') return dom.statusEl;
      if (id === 'graphHarnessStopBtn') return dom.stopBtn;
      if (id === 'graphHarnessChat') return dom.chatEl;
      return null;
    };
    sandbox.document.createElement = () => dom.createEl();
    sandbox.fetch = fetchImpl;
    const result = await fn(dom);
    await _ticks(30); // 等 _saveHarnessHistory().then(_renderHarnessChat) 等微任务落定再还原
    return result;
  } finally {
    sandbox.fetch = prevFetch;
    sandbox.document.getElementById = savedGEBI;
    sandbox.document.createElement = savedCreate;
    sandbox.renderMarkdown = prevRenderMarkdown;
    for (const k of WINDOW_STUBS) restoreWindowStub(k, prevStubs[k]);
    for (const k of STORAGE_KEYS) {
      if (prevStorage[k] === undefined) delete storageData[k];
      else storageData[k] = prevStorage[k];
    }
    _eval('harnessStatusTickId = null; harnessAbortController = null; _harnessPollBusy = false; _harnessPollAgain = false;'
      + ' _liveHarnessRunIds.clear(); _harnessPollTimer = null; window.__currentHarnessRunId = "";');
    _restoreBindings(prevState);
  }
}

export async function run() {
  check('#651 后台 run 刷新恢复：按游标回显进度/状态/停止按钮，跑完落回原会话历史并撤掉回显', async () => {
    const runId = 'run_bg_restore_1';
    const failures = [];
    const expect = (ok, msg) => { if (!ok) failures.push(msg); };
    const urls = [];
    let call = 0;
    const fetchImpl = async (url, opts) => {
      const u = String(url || '');
      urls.push(u);
      if (u.indexOf('/api/harness/runs/' + runId) === 0 && (!opts || !opts.method || opts.method === 'GET')) {
        call++;
        if (call === 1) {
          return _okJson({ status: 'ok', run: {
            run_id: runId, status: 'running', events_count: 2, events_cursor: 2,
            events: [
              { type: 'status', stage: 'model', attempt: 0, step: 0, message: '正在思考方案…' },
              { type: 'delta', text: '{"summary":"s","operations":[{"op":"update_node","id":"n1"},' },
            ],
          } });
        }
        if (call === 2) {
          return _okJson({ status: 'ok', run: {
            run_id: runId, status: 'running', events_count: 3, events_cursor: 3,
            events: [{ type: 'delta', text: '{"op":"update_node","id":"n2"}]}' }],
          } });
        }
        return _okJson({ status: 'ok', run: {
          run_id: runId, status: 'completed', events_count: 3, events_cursor: 3, events: [],
          result: {
            status: 'ok', summary: '已生成 1 条修改', event_id: 'evt_bg_restore',
            operations: [{ op: 'update_node', id: 'n1', patch: { content: '新内容' } }],
            self_check: { critic: { ok: true, issues: [] } },
          },
        } });
      }
      return _okJson({ value: [] });
    };

    const out = await _withScenario({ tracked: { [runId]: _meta(runId) } }, fetchImpl, async (dom) => {
      // 第一次轮询：刷新后恢复进行中回显
      await _eval('pollPendingHarnessRuns()');
      const first = {
        busy: _eval('harnessBusy'),
        stopHidden: dom.stopBtn.hidden,
        status: String(dom.statusEl.textContent || ''),
        statusClass: String(dom.statusEl.className || ''),
        bubble: String(dom.contentEl.innerHTML || ''),
        runId: String(sandbox.window.__currentHarnessRunId || ''),
        cursor: _eval('_harnessBgDisplayCursor'),
        url0: urls[0] || '',
      };
      // 第二次轮询：按游标增量取新事件（已解析条数 1 → 2）
      await _eval('pollPendingHarnessRuns()');
      const second = {
        status: String(dom.statusEl.textContent || ''),
        bubble: String(dom.contentEl.innerHTML || ''),
        cursor: _eval('_harnessBgDisplayCursor'),
        url1: urls[1] || '',
      };
      // 第三次轮询：服务端跑完 → 撤回显、落回原 Φ 会话历史（默认不自动应用）
      await _eval('pollPendingHarnessRuns()');
      await _ticks(20);
      const third = {
        busy: _eval('harnessBusy'),
        stopHidden: dom.stopBtn.hidden,
        status: String(dom.statusEl.textContent || ''),
        statusClass: String(dom.statusEl.className || ''),
        bubbleAlive: dom.chatEl._hasBubble,
        tracked: JSON.parse(storageData[TRACKED_KEY] || '{}'),
        history: JSON.parse(_eval('JSON.stringify(harnessHistory)')),
        runId: String(sandbox.window.__currentHarnessRunId || ''),
      };
      return { first, second, third };
    });

    expect(out.first.busy === true, '恢复后应置忙（停止按钮/发送排队依赖它）');
    expect(out.first.stopHidden === false, '恢复后应显示停止按钮');
    expect(out.first.runId === runId, '恢复后应把当前 run 指针指向被恢复的 run（停止键靠它取消）');
    expect(out.first.url0.indexOf('events_after=0') >= 0, '首次轮询应从游标 0 拉全量进度事件：' + out.first.url0);
    expect(out.first.status.indexOf('后台任务') >= 0 && out.first.status.indexOf('已解析 1 条操作') >= 0,
      '状态行应显示后台任务与已解析条数：' + out.first.status);
    expect(out.first.statusClass.indexOf('graph-harness-status-running') >= 0, '状态行应为 running 样式：' + out.first.statusClass);
    expect(out.first.bubble.indexOf('已解析 1 条操作') >= 0, '实时气泡应显示已解析 1 条操作：' + out.first.bubble);
    expect(out.first.cursor === 2, '首轮后游标应推进到 events_cursor=2，实际 ' + out.first.cursor);

    expect(out.second.url1.indexOf('events_after=2') >= 0, '第二次轮询应按游标 2 增量拉取：' + out.second.url1);
    expect(out.second.status.indexOf('已解析 2 条操作') >= 0, '第二轮状态行应更新为已解析 2 条操作：' + out.second.status);
    expect(out.second.bubble.indexOf('已解析 2 条操作') >= 0, '第二轮实时气泡应更新为已解析 2 条操作：' + out.second.bubble);
    expect(out.second.cursor === 3, '第二轮后游标应推进到 3，实际 ' + out.second.cursor);

    expect(out.third.busy === false, '跑完后忙位应归零');
    expect(out.third.stopHidden === true, '跑完后停止按钮应隐藏');
    expect(out.third.bubbleAlive === false, '跑完后实时气泡应撤掉');
    expect(out.third.statusClass.indexOf('graph-harness-status-running') < 0, '跑完后状态行不应仍为 running：' + out.third.statusClass);
    expect(out.third.status.indexOf('建议已就绪') >= 0, '跑完后状态行应给出就绪提示：' + out.third.status);
    expect(out.third.runId === '', '跑完后当前 run 指针应清空');
    expect(Object.keys(out.third.tracked).length === 0, '跑完后追踪表应移除该 run');
    const entry = (out.third.history || []).filter(e => e && e.runId === runId)[0];
    expect(!!entry, '跑完后应把结果条目落回原 Φ 会话历史');
    expect(!!entry && entry.decision === 'pending', '后台回收条目应为待处理（可应用但不自动应用）');
    expect(!!entry && Array.isArray(entry.operations) && entry.operations.length === 1, '后台回收条目应带 1 条操作');
    expect(_eval('harnessResultApplied') === false, '默认不得自动应用');

    if (failures.length) throw new Error(failures.join('；'));
    return true;
  });
  await drain();

  check('#651 后台 run 刷新恢复：切走 Φ 会话撤回显、切回按全量事件恢复；停止走 cancel 并回收「已取消」条目', async () => {
    const runId = 'run_bg_restore_stop';
    const failures = [];
    const expect = (ok, msg) => { if (!ok) failures.push(msg); };
    let cancelled = false;
    let phase = 'running';
    const fetchImpl = async (url, opts) => {
      const u = String(url || '');
      if (u.indexOf('/api/harness/runs/' + runId + '/cancel') === 0 && opts && opts.method === 'POST') {
        cancelled = true;
        phase = 'cancelled';
        return _okJson({ status: 'ok', cancelled: true, run: { run_id: runId, status: 'cancelled', events_count: 1, events_cursor: 1, events: [] } });
      }
      if (u.indexOf('/api/harness/runs/' + runId) === 0) {
        if (phase === 'cancelled') {
          return _okJson({ status: 'ok', run: { run_id: runId, status: 'cancelled', events_count: 1, events_cursor: 1, events: [] } });
        }
        return _okJson({ status: 'ok', run: {
          run_id: runId, status: 'running', events_count: 1, events_cursor: 1,
          events: [{ type: 'status', stage: 'model', attempt: 0, step: 0, message: '正在思考方案…' }],
        } });
      }
      return _okJson({ value: [] });
    };

    const out = await _withScenario({ tracked: { [runId]: _meta(runId) } }, fetchImpl, async (dom) => {
      await _eval('pollPendingHarnessRuns()');
      const displayed = {
        busy: _eval('harnessBusy'),
        status: String(dom.statusEl.textContent || ''),
        runId: String(sandbox.window.__currentHarnessRunId || ''),
      };
      // 切到别的 Φ 会话：回显撤掉，但后台 run 仍在追踪表里
      _eval('currentPhiId = ' + JSON.stringify(PHI_OTHER) + ';');
      await _eval('pollPendingHarnessRuns()');
      const away = {
        busy: _eval('harnessBusy'),
        displayId: _eval('_harnessBgDisplayRunId'),
        status: String(dom.statusEl.textContent || ''),
        tracked: JSON.parse(storageData[TRACKED_KEY] || '{}'),
      };
      // 切回原会话：重新按全量事件恢复进行中显示
      _eval('currentPhiId = ' + JSON.stringify(PHI) + ';');
      await _eval('pollPendingHarnessRuns()');
      const back = {
        busy: _eval('harnessBusy'),
        displayId: _eval('_harnessBgDisplayRunId'),
        status: String(dom.statusEl.textContent || ''),
        stopHidden: dom.stopBtn.hidden,
      };
      // 点停止：立即撤回显并取消服务端 run，随后轮询回收「已取消」条目
      _eval('stopGraphHarness()');
      await _ticks(60);
      const stopped = {
        cancelled,
        busy: _eval('harnessBusy'),
        stopHidden: dom.stopBtn.hidden,
        status: String(dom.statusEl.textContent || ''),
        tracked: JSON.parse(storageData[TRACKED_KEY] || '{}'),
        history: JSON.parse(_eval('JSON.stringify(harnessHistory)')),
        displayId: _eval('_harnessBgDisplayRunId'),
      };
      return { displayed, away, back, stopped };
    });

    expect(out.displayed.busy === true && out.displayed.runId === runId, '前置不成立：应已恢复回显');
    expect(out.away.busy === false, '切走 Φ 会话后忙位应归零');
    expect(out.away.displayId === '', '切走 Φ 会话后回显应撤掉');
    expect(out.away.status === '', '切走 Φ 会话后状态行应清空：' + out.away.status);
    expect(!!out.away.tracked[runId], '切走 Φ 会话不应丢掉后台 run 追踪');
    expect(out.back.busy === true && out.back.displayId === runId, '切回原 Φ 会话应重新恢复回显');
    expect(out.back.status.indexOf('后台任务') >= 0, '切回后状态行应恢复进行中文案：' + out.back.status);
    expect(out.back.stopHidden === false, '切回后停止按钮应重新可见');

    expect(out.stopped.cancelled === true, '停止应调用 /api/harness/runs/{id}/cancel');
    expect(out.stopped.busy === false && out.stopped.stopHidden === true, '停止后忙位归零、停止按钮隐藏');
    expect(out.stopped.displayId === '', '停止后回显应撤掉');
    expect(out.stopped.status.indexOf('后台任务已取消') >= 0, '停止后状态行应落「后台任务已取消」：' + out.stopped.status);
    expect(Object.keys(out.stopped.tracked).length === 0, '停止回收后追踪表应清空');
    const entry = (out.stopped.history || []).filter(e => e && e.runId === runId)[0];
    expect(!!entry, '停止后应在原 Φ 会话历史留一条已取消记录');
    expect(!!entry && Array.isArray(entry.operations) && entry.operations.length === 0, '已取消记录不可应用（operations 应为空）');

    if (failures.length) throw new Error(failures.join('；'));
    return true;
  });
  await drain();
}
