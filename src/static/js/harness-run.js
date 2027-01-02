  // ===== 步骤 07A：后台 run_id 持久化登记、断连回取与跨画布写回 =====
  const ACTIVE_HARNESS_RUNS_KEY = 'phymathia_active_harness_runs';

  // #651：刷新/离开再回来后恢复后台 run 的进行中显示（状态行＋实时气泡＋停止按钮）。
  // 轮询按游标拉取服务端 run 的进度事件回放；跑完仍走 _persistBackgroundHarnessResult
  // 落回原 Φ 会话/原画布，默认不自动应用。
  let _harnessBgDisplayRunId = '';
  let _harnessBgDisplayCursor = 0;
  let _harnessBgDisplayText = '';
  let _harnessBgDisplayStatusMsg = '';
  let _harnessBgDisplayStartTs = 0;
  // 本页亲自发起的 run：仍在当前 Φ 会话 epoch 内时由流式路径自己显示，轮询不抢屏；
  // 切过 Φ 会话后 epoch 变了（流式路径已作废不再更新界面），轮询可以接管回显。
  const _liveHarnessRunIds = new Set();

  function _readTrackedHarnessRuns() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACTIVE_HARNESS_RUNS_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) { return {}; }
  }

  function _writeTrackedHarnessRuns(map) {
    try { localStorage.setItem(ACTIVE_HARNESS_RUNS_KEY, JSON.stringify(map || {})); } catch (e) {}
    window.__activeHarnessRuns = map || {};
  }

  function _harnessCurrentAccountId() {
    try {
      if (typeof phyCurrentAccountId === 'function') return phyCurrentAccountId();
    } catch (e) {}
    return (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) ? String(ACCOUNT_ID) : 'default';
  }
  function _harnessRunAccountId(meta) {
    return (meta && meta.accountId) ? String(meta.accountId) : _harnessCurrentAccountId();
  }

  function _trackHarnessRun(meta) {
    if (!meta || !meta.runId) return;
    // A-10.5：后台 run 持久化时必须带发起账号，轮询/回取显式带它
    if (!meta.accountId) meta.accountId = _harnessCurrentAccountId();
    const map = _readTrackedHarnessRuns();
    map[meta.runId] = meta;
    _writeTrackedHarnessRuns(map);
    window.__currentHarnessRunId = meta.runId;
  }

  function _dropTrackedHarnessRun(runId) {
    if (!runId) return;
    _liveHarnessRunIds.delete(runId);
    const map = _readTrackedHarnessRuns();
    if (map[runId]) {
      delete map[runId];
      _writeTrackedHarnessRuns(map);
    }
    if (window.__currentHarnessRunId === runId) window.__currentHarnessRunId = '';
  }
  window._dropTrackedHarnessRun = _dropTrackedHarnessRun;

  // ===== #651：后台 run 进行中回显（状态行/实时气泡/停止入口） =====
  function _harnessBgDisplayActive() { return !!_harnessBgDisplayRunId; }
  window._harnessBgDisplayActive = _harnessBgDisplayActive;

  function _harnessBgBaseStatusText() {
    const raw = String(_harnessBgDisplayText || '');
    let visible = raw;
    if (typeof _stripThinkText === 'function') visible = _stripThinkText(raw);
    else visible = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
    if (visible && (/^\s*(\{|```)/.test(visible) || visible.includes('```json'))) {
      return '后台任务：' + _harnessStreamProgressLabel(raw);
    }
    const msg = String(_harnessBgDisplayStatusMsg || '').trim();
    if (msg) return '后台任务：' + msg;
    return '后台任务生成中…';
  }

  function _harnessBgApplyEvents(events) {
    if (!Array.isArray(events) || !events.length) return false;
    let changed = false;
    for (const evt of events) {
      if (!evt || typeof evt !== 'object') continue;
      if (evt.type === 'status' && evt.message) {
        // 与流式 onStreamEvent 同口径：新一轮重试/换备用模型时丢弃已累积正文
        const shouldReset = (evt.stage === 'model' && (Number(evt.attempt) > 0 || Number(evt.step) > 0))
          || (evt.stage === 'fallback' && (evt.reset === true || String(evt.message || '').indexOf('已跳过') < 0));
        if (shouldReset && _harnessBgDisplayText) {
          _harnessBgDisplayText = '';
          changed = true;
        }
        _harnessBgDisplayStatusMsg = String(evt.message);
        changed = true;
      } else if (evt.type === 'delta' && evt.text) {
        _harnessBgDisplayText += String(evt.text);
        changed = true;
      }
    }
    return changed;
  }

  function _harnessBgStartDisplay(runId, meta, run) {
    _harnessBgDisplayRunId = runId;
    _harnessBgDisplayCursor = 0;
    _harnessBgDisplayText = '';
    _harnessBgDisplayStatusMsg = '';
    const started = Number(meta && meta.startedAt) || 0;
    const createdMs = Number(run && run.created_at) ? Math.round(Number(run.created_at) * 1000) : 0;
    _harnessBgDisplayStartTs = started > 0 ? started : (createdMs > 0 ? createdMs : Date.now());
    window.__currentHarnessRunId = runId;
    if (typeof _setHarnessBusy === 'function') _setHarnessBusy(true);
    if (typeof _harnessStartProgressTick === 'function') _harnessStartProgressTick(_harnessBgDisplayStartTs);
  }

  function _harnessBgClearDisplay(opts) {
    const o = opts || {};
    if (!_harnessBgDisplayRunId) return false;
    const runId = _harnessBgDisplayRunId;
    _harnessBgDisplayRunId = '';
    _harnessBgDisplayCursor = 0;
    _harnessBgDisplayText = '';
    _harnessBgDisplayStatusMsg = '';
    _harnessBgDisplayStartTs = 0;
    if (window.__currentHarnessRunId === runId) window.__currentHarnessRunId = '';
    if (typeof _harnessStopProgressTick === 'function') _harnessStopProgressTick(null);
    if (typeof _harnessRemoveLiveBubble === 'function') _harnessRemoveLiveBubble();
    if (!o.keepBusy && typeof _setHarnessBusy === 'function') _setHarnessBusy(false);
    if (!o.keepStatus && typeof _setHarnessStatus === 'function') {
      _setHarnessStatus(o.statusText || '', o.statusKind || '');
    }
    if (!o.keepQueue && typeof _flushSendQueue === 'function') { try { _flushSendQueue(); } catch (e) {} }
    return true;
  }
  // 切/清/删 Φ 会话时由 resetHarnessSession 调：撤掉回显、清状态行（run 仍在后台）
  window._harnessClearBgDisplay = function () {
    if (!_harnessBgDisplayRunId) return false;
    return _harnessBgClearDisplay({ statusText: '', statusKind: '', keepQueue: true });
  };
  window._harnessResumeBgDisplay = function () {
    if (!_harnessBgDisplayRunId) return false;
    if (typeof _setHarnessBusy === 'function') _setHarnessBusy(true);
    if (typeof _harnessStartProgressTick === 'function') {
      _harnessStartProgressTick(_harnessBgDisplayStartTs || Date.now());
    }
    if (typeof _setHarnessStatus === 'function') _setHarnessStatus(_harnessBgBaseStatusText(), 'running');
    if (typeof _harnessPaintLiveBubble === 'function' && _harnessBgDisplayText) _harnessPaintLiveBubble(_harnessBgDisplayText);
    return true;
  };

  function _harnessBgSyncRunning(runId, meta, run, events, nextCursor) {
    if (_harnessBgDisplayRunId !== runId) {
      if (_harnessBgDisplayRunId) _harnessBgClearDisplay({ keepStatus: true, keepQueue: true });
      _harnessBgStartDisplay(runId, meta, run);
    }
    _harnessBgApplyEvents(events);
    if (typeof nextCursor === 'number' && nextCursor >= 0) _harnessBgDisplayCursor = nextCursor;
    if (typeof _setHarnessStatus === 'function') _setHarnessStatus(_harnessBgBaseStatusText(), 'running');
    if (typeof _harnessPaintLiveBubble === 'function' && _harnessBgDisplayText) _harnessPaintLiveBubble(_harnessBgDisplayText);
  }

  // 结果 → 历史助手条目（前台流式结束与后台 run 轮询回收共用同一形状）。
  // decision:'pending' 必须带上：气泡操作与「应用所选/应用全部」按钮都靠它
  // （2026-12-31 用户验收：后台回收入口漏了该字段，刷新后编辑模式没有应用按钮）。
  function _harnessHistoryEntryFromResult(data, opts) {
    const o = opts || {};
    const src = (data && typeof data === 'object') ? data : {};
    const phase = o.phase || 'normal';
    const pureQuestion = !!o.pureQuestion;
    const degradeNotes = Array.isArray(o.degradeNotes) ? o.degradeNotes : [];
    const focusIds = Array.isArray(o.focusIds) ? o.focusIds : [];
    const canvasSelectedIds = Array.isArray(o.canvasSelectedIds) ? o.canvasSelectedIds : [];
    const degradeNoteBlock = degradeNotes.length
      ? degradeNotes.map(n => '> ⚠️ ' + n).join('\n') + '\n\n'
      : '';
    const critic = (src.self_check && src.self_check.critic) || {};
    return {
      id: o.id || _historyId(),
      role: 'assistant',
      content: degradeNoteBlock + _harnessAssistantContent(src, { pureQuestion }),
      instruction: o.instruction || '',
      summary: src.summary || '',
      // T242：配方操作的差异文本/回查名随操作存盘（应用后旧配方被顶掉就补不回来了）
      operations: _attachRecipeOpPreviews(Array.isArray(src.operations) ? src.operations : []),
      // T122：以下字段供 _harnessOpsCardHtml 渲染气泡内的可勾选清单。
      errors: (Array.isArray(src.errors) ? src.errors : []).map(item => (item && item.reason) || '').filter(Boolean),
      warnings: (Array.isArray(src.warnings) ? src.warnings : []).map(item => (item && item.reason) || '').filter(Boolean),
      noOpsScope: (src.status === 'no_ops' && !pureQuestion && typeof _harnessNoOpsScopePhase === 'function' && _harnessNoOpsScopePhase(phase))
        ? Object.assign((typeof _harnessNoOpsViewInfo === 'function' ? _harnessNoOpsViewInfo(src) : null) || { nodes: 0, focus: 0 }, {
          retryFocusIds: focusIds.length ? [] : canvasSelectedIds.slice(0, 40),
        })
        : null,
      selfCheckOk: critic
        ? (critic.ok === true ? true : (critic.ok === false ? false : null))
        : null,
      selfCheckIssues: (critic.issues || []).concat((critic.missing || []).map(item => '缺少：' + item)),
      clarifyOptions: _harnessClarifyOptionList(src.clarify),
      clarifyQuestions: _harnessClarifyQuestions(src.clarify),
      ...(src.confirm ? {
        confirmText: String(src.confirm.text || ''),
        confirmReason: String(src.confirm.reason || ''),
        confirmed: false,
      } : {}),
      eventId: src.event_id || '',
      model: o.model || '',
      _binding: o.binding || null,
      phase,
      pureChat: pureQuestion,
      decision: 'pending',
      timestamp: o.timestamp || Date.now(),
    };
  }

  function _persistBackgroundHarnessResult(meta, data) {
    if (!meta || !meta.phiSessionId || !data || typeof data !== 'object') return;
    // #651：该 run 正在 Φ 面板回显进行中（可能是流式路径晚到收尾，或轮询回收）——
    // 先撤掉回显（停表/收实时气泡/放忙位），再落最终历史与状态行
    if (meta.runId && _harnessBgDisplayRunId === meta.runId) {
      _harnessBgClearDisplay({ keepStatus: true, keepQueue: true });
    }
    const phiId = meta.phiSessionId;
    const targetDeleted = !!(data.canvas_deleted || (meta.targetCanvasId && typeof _phiCanvasAlive === 'function' && !_phiCanvasAlive(meta.targetCanvasId)));
    const isFailed = data.status === 'error';
    const isCancelled = data.status === 'cancelled';
    const statusTone = isFailed ? 'error' : (isCancelled ? 'idle' : 'ok');
    const summaryBase = String(data.summary || (data.errors && data.errors[0] && data.errors[0].reason) || (isFailed ? '后台任务执行失败' : (isCancelled ? '后台任务已取消' : '后台任务已完成')));
    const summaryText = targetDeleted
      ? summaryBase + '\n\n*（目标画布已删除，未落笔）*'
      : summaryBase;
    const entry = _harnessHistoryEntryFromResult(data, {
      phase: data.phase || meta.phase || 'normal',
      pureQuestion: !!meta.pureQuestion,
      degradeNotes: Array.isArray(meta.degradeNotes) ? meta.degradeNotes : [],
      focusIds: Array.isArray(meta.focusIds) ? meta.focusIds : [],
      canvasSelectedIds: Array.isArray(meta.canvasSelectedIds) ? meta.canvasSelectedIds : [],
      instruction: meta.instruction || '',
      model: meta.model || '',
      binding: meta.binding || null,
      timestamp: Date.now(),
    });
    if (targetDeleted) entry.operations = [];
    if (isFailed || isCancelled) {
      entry.content = summaryText;
      entry.summary = data.summary || summaryBase;
      // 失败/取消批次不可应用，也不该占据「最新待处理」锚点
      entry.operations = [];
    } else if (targetDeleted) {
      entry.content = summaryText;
    }
    entry.runId = meta.runId || '';
    entry.targetCanvasId = meta.targetCanvasId || '';
    entry.targetCanvasTitle = meta.targetCanvasTitle || '';
    entry.canvasDeleted = targetDeleted;
    // 若用户此刻正停留在发起该任务的 Φ 会话里，直接追加并渲染（默认绝不自动应用改图）
    if (typeof _phiId === 'function' && _phiId() === phiId) {
      const already = !!(entry.runId && harnessHistory.some(item => item && item.runId === entry.runId));
      if (!already) _appendHarnessHistory(entry);
      if (!targetDeleted && meta.targetCanvasId && meta.targetCanvasId === _sessionId() && entry.operations.length) {
        const uiData = Object.assign({}, data);
        if (!uiData._binding) uiData._binding = meta.binding || null;
        harnessResult = uiData;
        if (typeof renderHarnessResult === 'function') renderHarnessResult(uiData);
      }
      _setHarnessStatus(
        isFailed
          ? ('后台任务失败：' + summaryBase.slice(0, 80))
          : (isCancelled
            ? '后台任务已取消'
            : (targetDeleted
              ? '目标画布已删除，未落笔（结果已保留在 Φ 气泡）'
              : (meta.targetCanvasTitle ? '针对画布《' + meta.targetCanvasTitle + '》的建议已就绪，可查看或一键应用' : '后台任务已完成'))),
        statusTone
      );
      return;
    }
    // 用户在别的 Φ 会话：直接持久化到原 phiId 的本地与服务端历史，切回去就能看到
    try {
      const localKey = 'phymathia_harness_history_' + phiId;
      const list = JSON.parse(localStorage.getItem(localKey) || '[]');
      const arr = Array.isArray(list) ? list : [];
      if (!arr.some(item => item && item.runId && item.runId === entry.runId)) {
        arr.push(entry);
        localStorage.setItem(localKey, JSON.stringify(arr));
      }
      fetch('/api/kv/' + encodeURIComponent('harness_history:' + phiId), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Phymathia-Account-Id': _harnessRunAccountId(meta),
        },
        body: JSON.stringify({ value: arr }),
      }).catch(() => {});
    } catch (e) {}
    // 当前会话正有任务在跑（含刷新后恢复的回显）时不抢状态行，免得盖掉进行中进度
    if (!harnessBusy && !_harnessBgDisplayRunId) {
      _setHarnessStatus(
        isFailed
          ? ('后台任务失败（结果已保留在原 Φ 会话）：' + summaryBase.slice(0, 60))
          : (isCancelled
            ? '后台任务已取消（已记录在原 Φ 会话）'
            : (targetDeleted
              ? '目标画布已删除，未落笔（结果已保留在原 Φ 会话）'
              : (meta.targetCanvasTitle ? '针对画布《' + meta.targetCanvasTitle + '》的建议已就绪，切回即可查看或应用' : '后台任务已完成'))),
        statusTone
      );
    }
  }

  let _harnessPollTimer = null;
  function _scheduleHarnessPoll() {
    if (_harnessPollTimer) return;
    _harnessPollTimer = setTimeout(() => {
      _harnessPollTimer = null;
      pollPendingHarnessRuns();
    }, 2500);
  }
  function _stopHarnessPoll() {
    if (_harnessPollTimer) {
      clearTimeout(_harnessPollTimer);
      _harnessPollTimer = null;
    }
  }

  // 串行化：启动/切会话/切画布/online/visibilitychange 可能并发触发；并发轮询会
  // 用同一游标重复拉同一批增量事件，把 delta 回放两遍（气泡里字翻倍）。
  let _harnessPollBusy = false;
  let _harnessPollAgain = false;
  async function pollPendingHarnessRuns() {
    if (_harnessPollBusy) { _harnessPollAgain = true; return; }
    _harnessPollBusy = true;
    try {
      await _pollPendingHarnessRunsOnce();
    } finally {
      _harnessPollBusy = false;
      if (_harnessPollAgain) {
        _harnessPollAgain = false;
        _scheduleHarnessPoll();
      }
    }
  }

  async function _pollPendingHarnessRunsOnce() {
    const map = _readTrackedHarnessRuns();
    const runIds = Object.keys(map);
    const phiId = typeof _phiId === 'function' ? _phiId() : '';
    // 已离开原 Φ 会话/记录被清掉：撤掉进行中回显（run 仍在后台，切回后按游标恢复）
    if (_harnessBgDisplayRunId) {
      const shownMeta = map[_harnessBgDisplayRunId];
      if (!shownMeta || (shownMeta.phiSessionId || '') !== phiId) {
        _harnessBgClearDisplay({ statusText: '', statusKind: '', keepQueue: true });
      }
    }
    if (!runIds.length) {
      if (_harnessBgDisplayRunId) _harnessBgClearDisplay({ statusText: '', statusKind: '', keepQueue: true });
      _stopHarnessPoll();
      return;
    }
    let hasStillRunning = false;
    let displayFetchFailed = false;
    const fetched = [];
    for (const runId of runIds) {
      const meta = map[runId];
      if (!meta) continue;
      // 回显中的 run 只拉游标之后的新事件；其它 run 不消费事件（从 0 拉也无妨）
      const after = (_harnessBgDisplayRunId === runId) ? (Number(_harnessBgDisplayCursor) || 0) : 0;
      try {
        const resp = await fetch('/api/harness/runs/' + encodeURIComponent(runId) + '?events_after=' + after, {
          headers: { 'X-Phymathia-Account-Id': _harnessRunAccountId(meta) },
        });
        if (resp.status === 404) {
          if (_harnessBgDisplayRunId === runId) {
            _harnessBgClearDisplay({ statusText: '后台任务已失效（服务可能已重启）', statusKind: 'error' });
          }
          _dropTrackedHarnessRun(runId);
          continue;
        }
        if (!resp.ok) {
          hasStillRunning = true;
          if (_harnessBgDisplayRunId === runId) displayFetchFailed = true;
          continue;
        }
        const payload = await resp.json();
        const run = payload && payload.run;
        if (!run) {
          const startedAt = Number(meta.startedAt || meta.createdAt || 0);
          if (!startedAt || (Date.now() - startedAt) < 30 * 60 * 1000) {
            hasStillRunning = true;
            if (_harnessBgDisplayRunId === runId) displayFetchFailed = true;
          } else {
            if (_harnessBgDisplayRunId === runId) _harnessBgClearDisplay({ keepQueue: true });
            _dropTrackedHarnessRun(runId);
          }
          continue;
        }
        fetched.push({ runId, meta, run });
      } catch (e) {
        hasStillRunning = true;
        if (_harnessBgDisplayRunId === runId) displayFetchFailed = true;
      }
    }
    // 当前 Φ 会话里仍在跑的后台 run：挑最新发起的一条在 Φ 面板回显进行中状态与进度。
    // 本页流式路径仍持有同一 epoch 的 run 不回显（流式路径自己更新状态与气泡）。
    let displayCandidate = null;
    for (const item of fetched) {
      const { runId, meta, run } = item;
      if (run.status !== 'running') continue;
      hasStillRunning = true;
      const samePhi = !!(phiId && (meta.phiSessionId || '') === phiId);
      const liveOwned = _liveHarnessRunIds.has(runId)
        && Number((meta.binding && meta.binding.epoch) || 0) === Number(harnessSessionEpoch);
      if (!samePhi || liveOwned) continue;
      const started = Number(meta.startedAt || meta.createdAt || 0);
      const bestStarted = displayCandidate
        ? Number(displayCandidate.meta.startedAt || displayCandidate.meta.createdAt || 0)
        : -1;
      if (!displayCandidate || started > bestStarted) displayCandidate = item;
    }
    if (displayCandidate) {
      const d = displayCandidate;
      const nextCursor = (typeof d.run.events_cursor === 'number')
        ? d.run.events_cursor
        : (Number(d.run.events_count) || 0);
      _harnessBgSyncRunning(d.runId, d.meta, d.run, Array.isArray(d.run.events) ? d.run.events : [], nextCursor);
    } else if (_harnessBgDisplayRunId && !displayFetchFailed) {
      // 回显的 run 已不在运行/不再属于当前会话：先撤回显，终态由下方循环落盘
      _harnessBgClearDisplay({ keepStatus: true, keepQueue: true });
    }
    let persistedTerminal = false;
    for (const item of fetched) {
      const { runId, meta, run } = item;
      if (run.status === 'running') continue;
      _dropTrackedHarnessRun(runId);
      persistedTerminal = true;
      if (run.status === 'completed' && run.result) {
        if (run.canvas_deleted) run.result.canvas_deleted = true;
        _persistBackgroundHarnessResult(meta, run.result);
      } else if (run.status === 'error') {
        const errRes = (run.result && typeof run.result === 'object') ? run.result : {
          status: 'error',
          summary: '后台审阅执行失败，请稍后重试',
        };
        _persistBackgroundHarnessResult(meta, errRes);
      } else if (run.status === 'cancelled') {
        _persistBackgroundHarnessResult(meta, {
          status: 'cancelled',
          summary: '后台审阅已取消',
        });
      }
    }
    if (persistedTerminal && typeof _flushSendQueue === 'function') {
      try { _flushSendQueue(); } catch (e) {}
    }
    if (hasStillRunning) {
      _scheduleHarnessPoll();
    } else {
      _stopHarnessPoll();
    }
  }
  window.pollPendingHarnessRuns = pollPendingHarnessRuns;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => { pollPendingHarnessRuns(); });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pollPendingHarnessRuns();
    });
  }

// ===== PhyMathia 图编辑 harness：评审运行与澄清 =====

// 本轮运行序号（2026-11-20）：只用于收尾时判断「忙态还归不归我清」。停止后立刻
// 重发时，旧请求的 finally 可能晚于新请求起跑；没有这道守卫，旧收尾会把新请求的
// harnessBusy/harnessAbortController 一并清掉（队列提前放行、停止键失灵）。
var _harnessRunSeq = 0;

  function _capOpPatch(patch) {
    if (patch === undefined || patch === null) return undefined;
    if (typeof patch === 'object') {
      const out = {};
      for (const k of Object.keys(patch)) out[k] = String(patch[k] ?? '').slice(0, 200);
      return out;
    }
    return String(patch).slice(0, 200);
  }

  function _buildStructuredHarnessHistory() {
    // T94：条数从 20 放宽到 60（后端做统一预算与摘要压缩，前端多发条数）；单条截断不动。
    return (Array.isArray(harnessHistory) ? harnessHistory : []).slice(-60).map(entry => {
      if (entry.role === 'user') {
        return { role: 'user', instruction: String(entry.instruction || entry.content || '').slice(0, 400) };
      }
      // T263 访谈协议：追问轮把问题文本带进历史——下一轮模型必须看得见自己问过什么，
      // 否则多轮访谈必失忆（用户孤零零一句「3 个」没有上下文）
      const questions = Array.isArray(entry.clarifyQuestions) ? entry.clarifyQuestions : [];
      return {
        role: 'assistant',
        // P2-6：纯问答轮显式带 phase，模型在后端 _history_block 与上下文里能分辨
        // 上一轮是在「答疑/讲解」而非改图，短追问（「为什么？」）接得上语境。
        ...(entry.pureChat || entry.phase === 'chat' ? { phase: entry.phase || 'chat' } : {}),
        summary: String(questions.length
          ? '向用户追问：' + questions.map(q => q.question).join(' / ')
          : (entry.summary || entry.content || '')).slice(0, 400),
        operations: Array.isArray(entry.operations) ? entry.operations.slice(0, 20).map(op => ({
          op: op.op || op.type || '',
          id: op.id || '',
          temp_id: op.temp_id || '',
          assigned_id: op.assigned_id || '',
          from: op.from || '',
          to: op.to || '',
          edge_key: op.edge_key || op.key || '',
          label: op.label || '',
          kind: op.kind || '',
          patch: _capOpPatch(op.patch),
        })) : [],
      };
    });
  }

  // 纯问答：用户只是在提问（物理/数学/讲解），没有改图意图。
  // 这类请求不依赖画布节点，空画布也能直接回答，且不走图的焦点解析/快照压缩。
  // （答疑模式 phase=chat 是同一语义的显式版，见 runGraphHarness 内的 pureQuestion 合成）
  function _isHarnessPureQuestion(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    const editIntent = /新增|创建|删除|删掉|去掉|连线|连接|加上|加一|补一|整理|梳理|扩展|评价|审阅|修改|改成|重写|更新|合并|拆分|视角|模块|建议|改进|完善|链接|撤销|回退/.test(t);
    if (editIntent) return false;
    return /什么是|是什么|为什么|怎么|如何|解释|讲讲|讲一下|介绍一下|说明|公式|区别|证明|推导|求解|请问|求导|积分|作业|题目|会不会|对吗|对不对|讲讲/.test(t);
  }

  // P1-5：空画布也可执行的「纯创建」指令（新建/创建/画/做一个…的非疑问句）。
  // 与后端 harness/api.py _is_pure_creation_instruction 保持同一口径。
  function _isHarnessCreationInstruction(text) {
    const t = String(text || '').trim();
    if (!t || /[?？]/.test(t)) return false;
    if (/^(怎么|如何|为什么|什么是|请问)/.test(t)) return false;
    if (/不要新建|别新建|不要创建|别创建|无需新建|不用创建/.test(t)) return false;
    return /新建|创建|生成|添加|新增|从零|画一|画个|画张|画点|帮我画|搭一|搭个|做一|做个|做张|帮我做|来一|来个|设计一|设计个/.test(t);
  }

  // P2-6：短追问/指代句（「为什么？」「举个例子」「那它呢」）——本身不含明确问答
  // 关键词也不算改图指令；只有上一轮是纯问答时才继承 pureQuestion。
  function _isHarnessShortFollowup(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 24 || _isHarnessPureQuestion(t) || _isHarnessCreationInstruction(t)) return false;
    if (/新增|创建|删除|删掉|去掉|连线|连接|加上|修改|改成|重写|更新|撤销|回退|评价|审阅|建议|改进/.test(t)) return false;
    return /^(那|那它|它|这个|这|为什么|为啥|然后呢|然后|还有呢|还有|举个例子|举例|再讲讲|详细点|具体点|说人话|什么意思|啥意思|后来呢|真的吗|能再|换个角度)/.test(t)
      || /呢[？?]?$/.test(t) && t.length <= 10;
  }

  function _lastHarnessTurnWasPureChat() {
    const list = Array.isArray(harnessHistory) ? harnessHistory : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e || e.role !== 'assistant') continue;
      return !!(e.pureChat === true || e.phase === 'chat');
    }
    return false;
  }

  // P2-6：流式 JSON 预览的动态进度文案——扫描已到达的 operations 数组里完整闭合的
  // 对象数（字符串内的括号不计），只输出中文计数文案，绝不把半截 JSON 原文上屏。
  function _harnessStreamProgressLabel(rawText) {
    let text = String(rawText || '');
    if (typeof _stripThinkText === 'function') text = _stripThinkText(text);
    else text = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
    const braceAt = text.indexOf('{');
    if (braceAt < 0) return '正在生成结构化操作方案…';
    const body = text.slice(braceAt);
    const keyMatch = body.match(/"operations"\s*:\s*\[/);
    if (!keyMatch) return '正在生成结构化操作方案…';
    const arrStart = keyMatch.index + keyMatch[0].length;
    let depth = 0, inStr = false, esc = false, count = 0;
    for (let i = arrStart; i < body.length; i++) {
      const ch = body[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) count++;
        else if (depth < 0) break;
      } else if (ch === ']' && depth === 0) break;
    }
    if (!count) return '正在生成结构化操作方案…';
    return '正在生成…（已解析 ' + count + ' 条操作）';
  }

  // hy3 系模型统一修正到 OpenCode Go 端点（zen/go）。端点纠正后：条目自带密钥（分组密钥
  // 同步/手填）原样携带；留空才交给服务端 OPENCODE_GO_API_KEY 兜底。兼容旧的本地缓存误配
  // （provider=opencode / base_url=zen/v1 会把 hy3 发到免费端点，上游报 "Model hy3 is not
  //  supported"），这里在发请求前强制纠正，保证 Φ 能用。
  function _harnessModelForRequest(model) {
    if (!model) return null;
    const out = {
      provider: model.provider,
      model_config_id: model.id || '',
      api_key: '',
      model: model.model,
      base_url: model.baseUrl,
    };
    if (/^(hy3|hy3-preview|hy4-preview)$/i.test(String(out.model || '').trim())) {
      out.provider = 'opencode-go';
      out.base_url = 'https://opencode.ai/zen/go/v1';
      if (!out.api_key) out.api_key = '';
    }
    return out;
  }

  // T95 前端半边：失败自动换备用模型（用户开关，默认关）。从已配置模型列表里取
  // 当前模型之外的前 2 个有模型名的条目；归一化直接复用 _harnessModelForRequest
  // （hy3 端点纠正等口径与主模型完全一致），只挑出后端认的四个字段。
  function _harnessFallbackModels(currentModel) {
    let list = [];
    try { list = JSON.parse(localStorage.getItem('phymathia_user_models') || '[]'); } catch (e) { list = []; }
    if (!Array.isArray(list)) return [];
    const currentId = currentModel && currentModel.id ? String(currentModel.id) : '';
    const currentName = String((currentModel && currentModel.model) || '');
    const out = [];
    for (const item of list) {
      if (!item || !item.model) continue;
      // 排除当前模型：优先按 id（模型槽位取的就是条目 id）；无 id 的旧条目按模型名兜
      if (currentId && String(item.id || '') === currentId) continue;
      if (!currentId && currentName && String(item.model) === currentName) continue;
      const normalized = _harnessModelForRequest(item);
      if (!normalized || !normalized.model) continue;
      out.push({
        provider: normalized.provider || '',
        model_config_id: normalized.model_config_id || '',
        api_key: normalized.api_key || '',
        model: normalized.model || '',
        base_url: normalized.base_url || '',
      });
      if (out.length >= 2) break;
    }
    return out;
  }

  // T82 收敛（前端半边）：相位识别权归后端 _detect_phase。payload.phase 只直通
  // 「模式锁」（chat/preset，三模式切换器显式选定）与「显式入口」（apply/expand，
  // 应用评价节点与进阶支线按钮）——前端本地猜出的 normal/evaluate 一律降级为
  // normal（即后端 auto 口径），由后端按指令与快照重判，避免两份关键词表互相漂。
  function _harnessPayloadPhase(harnessPhase) {
    const phase = String(harnessPhase || '');
    // 2026-11-17：forge（技能工坊）同样直通——它的相位语义是「只造技能」，
    // 交后端重判会被归一成 normal（模型就会去改图）。
    return ['chat', 'preset', 'forge', 'apply', 'expand'].includes(phase) ? phase : 'normal';
  }

  // 把上游/后端报错翻译成用户可读的提示（步骤 5：每类都说清「下一步做什么」）
  // 05B：优先按后端结构化 code / error_kind 分流（不靠正则抠中文），字符串入参或未知 code
  // 仍走下方正则兜底，兼容旧协议。
  function _harnessErrorToHuman(text, info) {
    const errObj = (text && typeof text === 'object') ? text : null;
    const raw = String(errObj ? (errObj.message || '') : (text || '')).trim();
    const meta = info || errObj || {};
    const code = String(meta.code || '');
    const kind = String(meta.error_kind || meta.errorKind || '');
    if (code === 'upstream_rate_limit' || kind === 'rate_limit') {
      return '模型被限流或额度用尽（429）。请稍后重试，或到「模型设置」换一个模型';
    }
    if (code === 'upstream_auth' || kind === 'auth') {
      return '模型密钥无效或已失效（401/403）。请到「模型配置」检查或更换该模型的 API Key；hy3 系模型的密钥由服务端 .env 提供';
    }
    if (code === 'upstream_timeout' || kind === 'timeout') {
      return '本次修改已停止：模型响应超时（上限 180 秒）。可重试；若反复超时，请换更快的模型或降低思考档';
    }
    if (code === 'upstream_bad_request' || code === 'invalid_params' || kind === 'bad_request') {
      return '模型拒绝了这次请求（400），通常是模型名或参数不匹配。请到「模型设置」核对后重试';
    }
    if (code === 'upstream_server_error' || kind === 'model_unavailable') {
      return '模型服务暂时不可用（5xx）。请稍后重试，或到「模型设置」换一个模型';
    }
    if (code === 'upstream_connect' || code === 'upstream_disconnect' || kind === 'network') {
      return '连不上模型服务。请检查网络和「模型设置」里的 API 地址后重试';
    }
    if (code === 'generation_interrupted') {
      return '本次修改已停止（连接中断）。可重试';
    }
    if (!raw) return '模型没有返回结果，请重试或换一个模型';
    if (/FreeUsageLimit|Rate limit|429|too many requests|quota|限流|额度/i.test(raw)) {
      return '模型被限流或额度用尽（429）。请稍后重试，或到「模型设置」换一个模型';
    }
    if (/Model hy3 is not supported/i.test(raw)) {
      return 'hy3 被发往了错误的端点（现已自动改用 OpenCode Go 端点），请重试；若仍失败，请在「模型设置」里选用 OpenCode Go · hy3';
    }
    if (/Invalid API key|AuthError|Unauthorized|Invalid credential|credential|token expired|invalid token|access token|bearer|\b40[13]\b|令牌|身份验证|鉴权|认证|密钥|无权限/i.test(raw)) {
      return '模型密钥无效或已失效（401/403）。请到「模型配置」检查或更换该模型的 API Key；hy3 系模型的密钥由服务端 .env 提供';
    }
    if (/timeout|Timed out|timed out|timedout|超时|已停止/i.test(raw)) {
      return '本次修改已停止：模型响应超时（上限 180 秒）。可重试；若反复超时，请换更快的模型或降低思考档';
    }
    if (/Unknown provider|base_url|not configured|请先配置|未配置|模型配置|Invalid model/i.test(raw)) {
      return '模型配置不完整或不可用。请到「模型设置」检查 provider、模型名和 API 地址';
    }
    if (/\b400\b|Bad Request|invalid_request|请求参数|request invalid/i.test(raw)) {
      return '模型拒绝了这次请求（400），通常是模型名或参数不匹配。请到「模型设置」核对后重试';
    }
    if (/\b50[0-4]\b|server_error|service unavailable|Upstream request failed|overloaded|上游模型不可用|模型不可用/i.test(raw)) {
      return '模型服务暂时不可用（5xx）。请稍后重试，或到「模型设置」换一个模型';
    }
    if (/connection|network|Transport|connect|ECONN|fetch failed|网络|连接/i.test(raw)) {
      return '连不上模型服务。请检查网络和「模型设置」里的 API 地址后重试';
    }
    if (/解析|parse|JSON|缺少有效内容|截断/i.test(raw)) {
      return '模型输出无法解析，本次修改未生效。可直接重试，或换一个模型';
    }
    if (/快照过大|图太大|token|预算|上下文/i.test(raw)) {
      return '画布内容太多，超出本次处理上限。请先选中局部节点或缩小范围后重试';
    }
    if (/内部错误|internal error|harness 内部/i.test(raw)) {
      return 'Φ 内部出错，本次修改未生效。可重试；若反复出现，请点「复制错误详情」反馈';
    }
    return raw;
  }

  // T95 前端半边：401 一类「配置问题」重试救不回来——除对话流的重试气泡外，
  // 再留一张醒目卡片（.graph-harness-error 已有样式），操作路径不随流滚动丢失。
  // T122：过去写独立结果区（#graphHarnessResult），该容器已随本轮重构取消，改成
  // 对话流里的一条系统气泡——与 _showHarnessRetry 同一生命周期。
  function _showHarnessErrorCard(text) {
    const chat = document.getElementById('graphHarnessChat');
    if (!chat) return;
    const bubble = document.createElement('div');
    bubble.className = 'graph-harness-message graph-harness-message-system';
    bubble.innerHTML = '<div class="graph-harness-error">⛔ ' + _escapeHtml(text) + '</div>';
    chat.appendChild(bubble);
    chat.scrollTop = chat.scrollHeight;
  }

  function _harnessMakeError(message, source) {
    const err = new Error(message || 'harness 请求失败');
    const src = source && typeof source === 'object' ? source : {};
    if (src.code) err.code = String(src.code);
    if (typeof src.retryable === 'boolean') err.retryable = src.retryable;
    if (src.error_kind) err.error_kind = String(src.error_kind);
    return err;
  }

  // 流式响应读取：SSE（data: {...}\n\n）逐事件回调 onEvent，最终返回 result 事件的 data。
  // 非流式响应（旧协议/空快照防御等直接回 JSON 的情况）原样 json() 返回，调用方无感。
  async function _readHarnessStreamResponse(resp, onEvent) {
    const ctype = String(resp.headers.get('content-type') || '');
    if (ctype.indexOf('text/event-stream') < 0) return resp.json();
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let result = null;
    const handleLine = (raw) => {
      const line = raw.split('\n').find(item => item.startsWith('data:'));
      if (!line) return;
      let evt;
      try { evt = JSON.parse(line.slice(5).trim()); } catch (e) { return; }
      if (!evt || typeof evt !== 'object') return;
      if (evt.type === 'result') result = evt.data;
      else if (typeof onEvent === 'function') onEvent(evt);
    };
    for (;;) {
      const { done, value } = typeof _readStreamChunk === 'function'
        ? await _readStreamChunk(reader)
        : await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        handleLine(raw);
      }
    }
    if (buf.trim()) handleLine(buf);
    if (result === null) {
      throw _harnessMakeError('流式连接中断，未收到最终结果', { code: 'upstream_disconnect', retryable: true });
    }
    return result;
  }

  function runGraphHarnessWithText(text) {
    if (phyIsReadonly()) { phyReadonlyBlock('发送 Φ 消息'); return; }
    const inputEl = document.getElementById('graphHarnessInstruction');
    if (inputEl) inputEl.value = String(text || '');
    runGraphHarness();
  }

  const _LOCAL_UNDO_NEGATION_OR_QUESTION = [
    '别撤销', '不要撤销', '先别撤销', '不用撤销', '不必撤销', '无需撤销', '取消撤销',
    '别撤回', '不要撤回', '别回退', '不要回退', '别恢复', '不要恢复', '别还原',
    '别退回', '别改回', '别撤', '不要撤', '不用撤',
    '吗', '呢', '嘛', '?', '？', '怎么', '如何', '什么', '为何', '为什么',
    '能否', '可以不', '是不是', '是否', '要不要', '该不该',
  ];
  const _LOCAL_UNDO_HINTS = [
    '撤销', '回退', '恢复', '还原', '撤回', '不要刚才', '不要了', '重来',
    '改回去', '改回', '退回', '退回去', '撤掉', '撤了', 'undo', 'rollback',
  ];
  const _LOCAL_UNDO_PREV_MARKERS = ['刚才', '刚刚', '刚加', '上一步', '上一次'];
  const _LOCAL_UNDO_STRICT_EXACT = new Set([
    '撤销', '撤销吧', '撤回', '回退', '回退一下', '恢复', '恢复原样', '还原',
    '撤掉', '撤了', '不要了', '改回去', '改回', '退回', '退回去', '重来',
    '撤销上一步', '撤销上一条', '撤销本次', '撤销修改', '撤销全部',
    '回退上一步', '撤回上一步', '撤销刚才的修改', '撤销刚才的修改，恢复原样',
    '把刚才所有修改全部撤销', 'undo', 'rollback',
  ]);

  const _LOCAL_UNDO_COMPOUND_ACTIONS = [
    '删', '去掉', '移除', '改成', '改为', '修改成', '替换',
    '新建', '新增', '添加', '加上', '连线', '断开', '重画', '重生成',
    '顺便', '同时', '并且', '然后', '再把', '再改', '再删', '再加',
    'delete', 'remove', 'create', 'add ', 'change ',
  ];

  function _isLocalUnambiguousUndo(text) {
    const s = String(text || '').trim();
    if (!s) return false;
    const lower = s.toLowerCase();
    if (_LOCAL_UNDO_NEGATION_OR_QUESTION.some(m => lower.includes(m))) return false;
    const cleaned = lower.replace(/[。！!，,.;；\s]+$/g, '');
    if (_LOCAL_UNDO_STRICT_EXACT.has(cleaned)) return true;
    if (_LOCAL_UNDO_COMPOUND_ACTIONS.some(m => lower.includes(m))) return false;
    const hasUndoHint = _LOCAL_UNDO_HINTS.some(h => lower.includes(h));
    const hasPrev = _LOCAL_UNDO_PREV_MARKERS.some(m => s.includes(m));
    return hasUndoHint && hasPrev && s.length <= 24;
  }

  function _entryAppliedOps(snap) {
    if (!snap) return [];
    if (Array.isArray(snap.appliedOps) && snap.appliedOps.length) return snap.appliedOps;
    if (snap.meta && Array.isArray(snap.meta.appliedOps) && snap.meta.appliedOps.length) return snap.meta.appliedOps;
    return [];
  }

  function _findLatestPhiUndoEntry() {
    if (typeof graphUndoStack === 'undefined' || !Array.isArray(graphUndoStack) || !graphUndoStack.length) {
      return null;
    }
    const limit = (typeof graphHistoryCursor === 'number' && graphHistoryCursor > 0)
      ? Math.min(graphHistoryCursor, graphUndoStack.length)
      : graphUndoStack.length;
    let fallback = null;
    for (let i = limit - 1; i >= 0; i--) {
      const snap = graphUndoStack[i];
      const meta = snap && snap.meta ? snap.meta : null;
      const src = meta && meta.source ? String(meta.source) : '';
      const appliedOps = _entryAppliedOps(snap);
      // 优先选带 appliedOps 的 Φ 批次（可做字段级选择性回退）；无 ops 的 phi 标签条目
      //（如 Φ 应用后又被手工编辑推出来的那一条）只作兜底，不能顶替真正的 Φ 批次。
      if (appliedOps.length) {
        return { index: i, snap, meta, appliedOps };
      }
      if (!fallback && (src === 'phi' || src === 'harness' || src === 'ai' || (snap && snap.phiSessionId))) {
        fallback = { index: i, snap, meta, appliedOps };
      }
    }
    return fallback;
  }

  // 最新一步的动作来源：优先读当前实时状态挂的 pending meta（pushGraphUndo 写入，
  // 记录刚刚结束的这次编辑），回退历史栈顶条目的 meta.source。手工编辑紧跟 Φ 改图时，
  // 栈顶快照的 source 是上一步的 phi，真正刚发生的手改只体现在 pending meta 的 user。
  function _latestHarnessActionSource() {
    try {
      const sid = (typeof _sessionId === 'function' ? _sessionId() : '')
        || (typeof window.getCurrentSessionId === 'function' ? String(window.getCurrentSessionId() || '') : '');
      if (sid && typeof _graphPendingLiveMetaOf === 'function') {
        const pending = _graphPendingLiveMetaOf(sid);
        if (pending && pending.source) return String(pending.source);
      }
    } catch (e) { /* 回退读栈顶 */ }
    const top = (typeof graphUndoStack !== 'undefined' && Array.isArray(graphUndoStack))
      ? graphUndoStack[graphUndoStack.length - 1] : null;
    return top && top.meta && top.meta.source ? String(top.meta.source) : '';
  }

  function _selectiveValEq(a, b) {
    if (a === b) return true;
    try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); } catch (e) { return false; }
  }

  function _canonicalRecipeForConflict(recipe, fallbackId) {
    if (!recipe || typeof recipe !== 'object') return null;
    const withId = fallbackId && !recipe.id ? Object.assign({}, recipe, { id: fallbackId }) : recipe;
    let norm = null;
    if (typeof normalizeRecipeInput === 'function') {
      try { norm = normalizeRecipeInput(withId); } catch (e) { norm = null; }
    }
    const base = norm ? JSON.parse(JSON.stringify(norm)) : JSON.parse(JSON.stringify(withId));
    if (fallbackId) base.id = String(fallbackId);
    delete base.createdAt;
    delete base.updatedAt;
    return base;
  }

  function _applySelectivePhiRollback(phiEntry, opts) {
    const appliedOps = phiEntry ? (Array.isArray(phiEntry.appliedOps) ? phiEntry.appliedOps : _entryAppliedOps(phiEntry.snap)) : [];
    if (!phiEntry || !appliedOps.length) {
      if (typeof window.undoGraphAction === 'function') {
        Promise.resolve(window.undoGraphAction()).then((didUndo) => {
          if (didUndo === false) _setHarnessStatus('当前没有可撤销的历史记录', 'error');
          else _setHarnessStatus('已通过统一撤销栈回退', 'ok');
        }).catch(() => _setHarnessStatus('撤销失败', 'error'));
      }
      return;
    }
    const state = _harnessGraphState();
    if (!state) return;
    const hasRecipeOps = appliedOps.some(op => op && ['create_recipe', 'update_recipe', 'delete_recipe'].includes(String(op.op || op.type || '')));
    const curRecipesBefore = hasRecipeOps && typeof getUserRecipes === 'function' ? getUserRecipes().slice() : null;
    if (typeof window.pushGraphUndo === 'function') {
      window.pushGraphUndo(false, {
        source: 'phi',
        summary: '局部回退 Φ 改图（保留手工编辑）',
        ...(Array.isArray(curRecipesBefore) ? { recipesSnapshot: curRecipesBefore } : {}),
      });
    }
    state.customNodes = Array.isArray(state.customNodes) ? state.customNodes : [];
    state.connections = Array.isArray(state.connections) ? state.connections : [];
    state.harnessDeleted = state.harnessDeleted || {};
    const prevState = (phiEntry.snap && phiEntry.snap.state && typeof phiEntry.snap.state === 'object') ? phiEntry.snap.state : {};
    const prevNodeMap = new Map();
    if (Array.isArray(prevState.customNodes)) {
      prevState.customNodes.forEach(n => { if (n && n.id) prevNodeMap.set(String(n.id), n); });
    }
    const prevEdges = Array.isArray(prevState.connections) ? prevState.connections : [];
    const edgeKeyOf = e => (typeof _edgeKey === 'function'
      ? _edgeKey(e)
      : `${e.from}:${e.fromPort || 'out-0'}->${e.to}:${e.toPort || 'in-0'}`);
    const ops = appliedOps.slice().reverse();
    let changed = 0;
    let skippedConflicts = 0;
    let recipesMutated = false;
    let recipesWork = hasRecipeOps && typeof getUserRecipes === 'function' ? JSON.parse(JSON.stringify(getUserRecipes())) : null;
    const prevRecipesList = (phiEntry.snap && Array.isArray(phiEntry.snap.recipesSnapshot)) ? phiEntry.snap.recipesSnapshot : [];
    const prevRecipeById = new Map(prevRecipesList.filter(r => r && r.id).map(r => [String(r.id), r]));

    // P1-2 / #642 / #644：按批次结束后的预期最终值扫描同字段/同配方冲突，
    // 避免：① 配方规范化与时间戳差异误报假冲突；② 同批多条 update_node 改同字段误报假冲突。
    const nodeFinalExpected = new Map();
    const recipeFinalExpected = new Map();
    for (const op of appliedOps) {
      if (!op || typeof op !== 'object') continue;
      const kind = String(op.op || op.type || '');
      const id = String(op.assigned_id || op.id || op.temp_id || '');
      if (kind === 'update_node' && id) {
        const patch = op.patch && typeof op.patch === 'object' ? op.patch : {};
        Object.keys(patch).forEach(rawField => {
          if (patch[rawField] == null) return;
          const field = rawField === 'title' ? 'label' : (rawField === 'summary' ? 'content' : rawField);
          nodeFinalExpected.set(`${id}:${field}`, { id, field, expectedVal: patch[rawField] });
        });
      } else if (kind === 'update_recipe' && recipesWork) {
        const rid = String(op.recipe_id || (op.recipe && op.recipe.id) || '');
        if (!rid) continue;
        const prevEntry = recipeFinalExpected.get(rid);
        const prevR = (prevEntry && prevEntry.prevRecipe) || prevRecipeById.get(rid) || op.prev_recipe || null;
        const expectedR = op.applied_recipe || op.recipe || null;
        if (expectedR) {
          recipeFinalExpected.set(rid, { rid, expectedRecipe: expectedR, prevRecipe: prevR });
        }
      }
    }
    const conflicts = [];
    for (const item of nodeFinalExpected.values()) {
      const { id, field, expectedVal } = item;
      const cur = state.customNodes.find(n => String(n.id) === id);
      const prev = prevNodeMap.get(id);
      if (!cur || !prev) continue;
      if (!Object.prototype.hasOwnProperty.call(prev, field)) continue;
      const expectedStr = (field === 'label' || field === 'content' || field === 'formula' || field === 'status')
        ? String(expectedVal || '')
        : expectedVal;
      if (!_selectiveValEq(cur[field], expectedVal) && !_selectiveValEq(cur[field], expectedStr) && !_selectiveValEq(cur[field], prev[field])) {
        conflicts.push({ kind: 'node', id, field, label: String(cur.label || cur.title || id) });
      }
    }
    if (recipesWork) {
      for (const item of recipeFinalExpected.values()) {
        const { rid, expectedRecipe, prevRecipe } = item;
        const curR = recipesWork.find(r => String(r.id) === rid);
        if (!prevRecipe || !curR || !expectedRecipe) continue;
        const curNorm = _canonicalRecipeForConflict(curR, rid);
        const phiNorm = _canonicalRecipeForConflict(expectedRecipe, rid);
        const prevNorm = _canonicalRecipeForConflict(prevRecipe, rid);
        if (!_selectiveValEq(curNorm, phiNorm) && !_selectiveValEq(curNorm, prevNorm)) {
          conflicts.push({ kind: 'recipe', id: rid, field: 'recipe', label: String(curR.name || rid) });
        }
      }
    }
    let overwriteConflicts = false;
    if (conflicts.length) {
      const policy = opts && typeof opts === 'object' ? String(opts.conflictPolicy || '') : '';
      if (policy === 'overwrite') {
        overwriteConflicts = true;
      } else if (policy === 'keep_user') {
        overwriteConflicts = false;
      } else if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        const desc = conflicts.slice(0, 4).map(c => `${c.label}(${c.field})`).join('、')
          + (conflicts.length > 4 ? ` 等 ${conflicts.length} 处` : '');
        overwriteConflicts = window.confirm(
          `以下内容在 Φ 修改后又被你手动编辑过：${desc}。\n点击「确定」用 Φ 修改前的内容覆盖；点击「取消」保留你的手改并仅回退其余未冲突字段。`
        );
      }
    }
    const conflictKeySet = new Set(conflicts.map(c => `${c.kind}:${c.id}:${c.field}`));
    const handledNodeFields = new Set();
    const handledRecipeUpdates = new Set();

    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      const kind = String(op.op || op.type || '');
      const id = String(op.assigned_id || op.id || op.temp_id || '');
      if ((kind === 'create_node' || kind === 'create_eval_node') && id) {
        const beforeLen = state.customNodes.length;
        state.customNodes = state.customNodes.filter(n => String(n.id) !== id);
        state.connections = state.connections.filter(e => String(e.from) !== id && String(e.to) !== id);
        if (state.customNodes.length !== beforeLen) {
          state.harnessDeleted[id] = true;
          changed += 1;
        }
      } else if (kind === 'update_node' && id) {
        const cur = state.customNodes.find(n => String(n.id) === id);
        const prev = prevNodeMap.get(id);
        if (!cur || !prev) continue; // 幂等：节点已被删或无前态
        const patch = op.patch && typeof op.patch === 'object' ? op.patch : {};
        Object.keys(patch).forEach(rawField => {
          if (patch[rawField] == null) return;
          const field = rawField === 'title' ? 'label' : (rawField === 'summary' ? 'content' : rawField);
          const fk = `${id}:${field}`;
          if (handledNodeFields.has(fk)) return;
          handledNodeFields.add(fk);
          if (Object.prototype.hasOwnProperty.call(prev, field)) {
            if (!overwriteConflicts && conflictKeySet.has(`node:${id}:${field}`)) {
              skippedConflicts += 1;
              return;
            }
            cur[field] = prev[field];
            // #644：与 harness-apply.js:106-117 对称，同步恢复/重算派生字段 summary / formulas
            if (field === 'content') {
              if (Object.prototype.hasOwnProperty.call(prev, 'summary')) {
                cur.summary = prev.summary;
              } else if (Object.prototype.hasOwnProperty.call(cur, 'summary')) {
                cur.summary = String(cur.content || '').slice(0, 120);
              }
            } else if (field === 'formula') {
              if (Object.prototype.hasOwnProperty.call(prev, 'formulas')) {
                cur.formulas = Array.isArray(prev.formulas) ? prev.formulas.slice() : prev.formulas;
              } else if (Object.prototype.hasOwnProperty.call(cur, 'formulas')) {
                cur.formulas = cur.formula ? [String(cur.formula)] : [];
              }
            }
            changed += 1;
          }
        });
      } else if (kind === 'delete_node' && id) {
        const prev = prevNodeMap.get(id);
        if (!prev || state.customNodes.some(n => String(n.id) === id)) continue;
        state.customNodes.push(JSON.parse(JSON.stringify(prev)));
        delete state.harnessDeleted[id];
        for (const pe of prevEdges) {
          if (String(pe.from) === id || String(pe.to) === id) {
            const pk = edgeKeyOf(pe);
            if (!state.connections.some(e => edgeKeyOf(e) === pk)) {
              state.connections.push(JSON.parse(JSON.stringify(pe)));
            }
          }
        }
        changed += 1;
      } else if (kind === 'add_edge') {
        const ek = String(op.edge_key || op.key || (op.from && op.to ? edgeKeyOf(op) : ''));
        if (!ek) continue;
        const beforeLen = state.connections.length;
        state.connections = state.connections.filter(e => edgeKeyOf(e) !== ek);
        if (state.connections.length !== beforeLen) changed += 1;
      } else if (kind === 'remove_edge') {
        const ek = String(op.edge_key || op.key || (op.from && op.to ? edgeKeyOf(op) : ''));
        const pe = prevEdges.find(e => edgeKeyOf(e) === ek);
        if (pe && !state.connections.some(e => edgeKeyOf(e) === ek)) {
          state.connections.push(JSON.parse(JSON.stringify(pe)));
          changed += 1;
        }
      } else if (kind === 'update_edge') {
        const ek = String(op.edge_key || op.key || (op.from && op.to ? edgeKeyOf(op) : ''));
        const pe = prevEdges.find(e => edgeKeyOf(e) === ek);
        const ce = state.connections.find(e => edgeKeyOf(e) === ek);
        if (pe && ce) {
          ce.relation = pe.relation || '';
          ce.label = pe.label || '';
          changed += 1;
        }
      } else if (kind === 'create_recipe' && recipesWork) {
        const rid = String(op.recipe_id || (op.recipe && op.recipe.id) || '');
        if (rid) {
          const beforeLen = recipesWork.length;
          recipesWork = recipesWork.filter(r => String(r.id) !== rid);
          if (recipesWork.length !== beforeLen) { recipesMutated = true; changed += 1; }
        }
      } else if (kind === 'update_recipe' && recipesWork) {
        const rid = String(op.recipe_id || (op.recipe && op.recipe.id) || '');
        if (!rid || handledRecipeUpdates.has(rid)) continue;
        handledRecipeUpdates.add(rid);
        const recEntry = recipeFinalExpected.get(rid);
        const prevR = (recEntry && recEntry.prevRecipe) || prevRecipeById.get(rid) || op.prev_recipe;
        if (prevR) {
          if (!overwriteConflicts && conflictKeySet.has(`recipe:${rid}:recipe`)) {
            skippedConflicts += 1;
          } else {
            const idx = recipesWork.findIndex(r => String(r.id) === rid);
            if (idx >= 0) { recipesWork[idx] = JSON.parse(JSON.stringify(prevR)); recipesMutated = true; changed += 1; }
          }
        }
      } else if (kind === 'delete_recipe' && recipesWork) {
        const rid = String(op.recipe_id || (op.prev_recipe && op.prev_recipe.id) || '');
        const prevR = op.prev_recipe || prevRecipeById.get(rid);
        if (prevR && !recipesWork.some(r => String(r.id) === String(prevR.id))) {
          recipesWork.push(JSON.parse(JSON.stringify(prevR)));
          recipesMutated = true;
          changed += 1;
        }
      }
    }
    if (recipesMutated && typeof setUserRecipes === 'function') {
      try { setUserRecipes(recipesWork); } catch (e) {}
    }
    const sid = typeof getCurrentSessionId === 'function' ? getCurrentSessionId() : '';
    if (typeof window.saveGraphState === 'function') window.saveGraphState(sid, state);
    if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
    if (typeof saveSessions === 'function') saveSessions();
    if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
    else if (typeof renderGraph === 'function') renderGraph();
    if (changed && skippedConflicts) {
      _setHarnessStatus(`已回退 ${changed} 处未冲突的 Φ 改图，并保留 ${skippedConflicts} 处你手动改过的同字段`, 'ok');
    } else if (skippedConflicts && !changed) {
      _setHarnessStatus(`已保留 ${skippedConflicts} 处你手动改过的同字段，未覆盖你的手改`, 'ok');
    } else {
      _setHarnessStatus(changed ? '已局部回退 Φ 的改图字段，并保留你的手工修改' : '目标已变更或已删除，无需回退', 'ok');
    }
    return { changed, skippedConflicts, overwriteConflicts };
  }
  window._applySelectivePhiRollbackForTest = (phiEntry, opts) => _applySelectivePhiRollback(phiEntry, opts);

  function _appendLocalUndoActionCard(text, buttons) {
    const chat = document.getElementById('graphHarnessChat');
    if (!chat) return;
    const wrap = document.createElement('div');
    wrap.className = 'graph-harness-message graph-harness-message-assistant graph-harness-local-undo';
    const avatar = document.createElement('span');
    avatar.className = 'graph-harness-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = 'Φ';
    const main = document.createElement('div');
    main.className = 'graph-harness-message-main';
    const body = document.createElement('div');
    body.className = 'graph-harness-message-content';
    body.textContent = text;
    main.appendChild(body);
    if (Array.isArray(buttons) && buttons.length) {
      const actions = document.createElement('div');
      actions.className = 'graph-harness-apply-actions';
      buttons.forEach(cfg => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = cfg.label;
        btn.addEventListener('click', () => {
          if (typeof cfg.onClick === 'function') cfg.onClick();
          actions.querySelectorAll('button').forEach(b => { b.disabled = true; });
        });
        actions.appendChild(btn);
      });
      main.appendChild(actions);
    }
    wrap.appendChild(avatar);
    wrap.appendChild(main);
    chat.appendChild(wrap);
    chat.scrollTop = chat.scrollHeight;
  }

  // T101（第五步）+ A-5/R-L5-2：本地确定性零模型撤销。
  // 优先走统一撤销时间线（T365），不再发消息给后端模型。
  function undoLastHarnessEdit() {
    if (typeof graphUndoStack !== 'undefined' && Array.isArray(graphUndoStack) && graphUndoStack.length) {
      const topSrc = _latestHarnessActionSource();
      const phiEntry = _findLatestPhiUndoEntry();
      if (topSrc === 'user' && phiEntry && Array.isArray(phiEntry.appliedOps) && phiEntry.appliedOps.length) {
        _appendLocalUndoActionCard(
          '最新一步是你的手工修改。请选择要连手改一起撤，还是只回退 Φ 的改图字段：',
          [
            {
              label: '连手改一起撤',
              onClick: () => {
                if (typeof window.undoGraphAction === 'function') {
                  Promise.resolve(window.undoGraphAction()).then((didUndo) => {
                    if (didUndo === false) _setHarnessStatus('当前没有可撤销的历史记录', 'error');
                    else _setHarnessStatus('已从统一撤销栈回退最新一步', 'ok');
                  }).catch(() => _setHarnessStatus('撤销失败', 'error'));
                }
              },
            },
            {
              label: '只回退 Φ 改图',
              onClick: () => _applySelectivePhiRollback(phiEntry),
            },
          ]
        );
        return;
      }
      if (typeof window.undoGraphAction === 'function') {
        Promise.resolve(window.undoGraphAction()).then((didUndo) => {
          if (didUndo === false) _setHarnessStatus('当前没有可撤销的历史记录', 'error');
          else _setHarnessStatus('已从统一撤销栈撤销上一步', 'ok');
        }).catch(() => _setHarnessStatus('撤销失败', 'error'));
        return;
      }
    }
    if (Array.isArray(harnessLastAppliedOps) && harnessLastAppliedOps.length) {
      if (harnessLastAppliedOps.some(op => ['update_recipe', 'delete_recipe'].includes(op.op || op.type))) {
        _setHarnessStatus('这次涉及配方修改或删除，请用操作卡中的「撤销本次」恢复；它会还原整批修改前的画布和配方库，也会覆盖之后的手工修改。', 'ok');
        return;
      }
      runGraphHarnessWithText('撤销刚才的修改，恢复原样');
      return;
    }
    if (typeof _harnessEffectiveAppliedBatches === 'function') {
      _harnessEffectiveAppliedBatches().then(batches => {
        if (batches && batches.length) {
          _setHarnessStatus('本页没有刚应用的修改可智能撤销；更早的 ' + batches.length + ' 个批次请用「🕘 撤销历史」逐批回滚', 'ok');
        } else {
          _setHarnessStatus('没有可撤销的已应用修改', 'error');
        }
      }).catch(() => _setHarnessStatus('没有可撤销的已应用修改', 'error'));
      return;
    }
    _setHarnessStatus('没有可撤销的已应用修改', 'error');
  }

  // T99：停止后续接。中断时的半截回答已存成带「已中断」标记的助手条目（见
  // runGraphHarness 的 AbortError 分支），这里发一句续接指令——历史里有半截
  // 内容，模型接得上。不重发原指令：那会跟半截回答在历史里重复一遍。
  function continueHarnessInterrupted() {
    if (harnessBusy) { _setHarnessStatus('当前正在生成，请稍候', 'error'); return; }
    runGraphHarnessWithText('继续刚才中断的回答，从中断处接着说');
  }

  // T102：生成期间聊天区不再静止。流式正文同步进一条「实时气泡」——直插 DOM、
  // 不入 harnessHistory；结束时真实助手条目入历史触发整块重渲染，它随之消失，
  // finally 与失败路径再兜底删一次防残留。
  function _harnessLiveBubble() {
    const chat = document.getElementById('graphHarnessChat');
    if (!chat) return null;
    let bubble = chat.querySelector('.graph-harness-message-live');
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.className = 'graph-harness-message graph-harness-message-assistant graph-harness-message-live';
      bubble.innerHTML = '<span class="graph-harness-avatar" aria-hidden="true">Φ</span>'
        + '<div class="graph-harness-message-main"><div class="graph-harness-message-content"></div></div>';
      chat.appendChild(bubble);
    }
    return bubble;
  }

  function _harnessRemoveLiveBubble() {
    const chat = document.getElementById('graphHarnessChat');
    if (chat && typeof chat.querySelectorAll === 'function') {
      chat.querySelectorAll('.graph-harness-message-live').forEach(el => el.remove());
    }
  }

  // 把一段流式正文画进实时气泡（流式路径与 #651 刷新后恢复后台 run 共用）。
  // JSON 开头/带 ```json 围栏时只显示进度占位（已解析 N 条操作），不把半截 JSON 上屏。
  function _harnessPaintLiveBubble(rawText) {
    const raw = String(rawText || '');
    if (!raw) return;
    let text = typeof _stripThinkText === 'function' ? _stripThinkText(raw) : raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
    // JSON 开头直接占位；正文里任何位置出现 ```json 围栏也占位（思考在前、
    // 结构化输出在后的模型，否则会先把思考散文打出来再出现 JSON）。
    // 只认带 json 语言标记的围栏，避免误伤正文里合法的代码块。
    if (/^\s*(\{|```)/.test(text) || text.includes('```json')) text = _harnessStreamProgressLabel(raw);
    if (!text) return;
    // T102：流式期间也走 Markdown 渲染，与结束后的气泡同口径（公式/加粗边生成
    // 边成形，不再结束时「突然变好看」）；renderMarkdown 缺席的异常环境退回纯转义。
    // T122：正文只写进聊天区的实时气泡一处——过去同一段文字还在结果区再打一次
    // 印（真机读成「出现了两个面板，两块里是同一段输出」）。
    const html = (typeof renderMarkdown === 'function' ? renderMarkdown(text) : _escapeHtml(text))
      + '<span class="graph-harness-stream-cursor" aria-hidden="true">▍</span>';
    const bubble = _harnessLiveBubble();
    if (!bubble) return;
    const content = bubble.querySelector('.graph-harness-message-content');
    if (content) content.innerHTML = html;
    const chatBox = document.getElementById('graphHarnessChat');
    if (chatBox && chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 80) {
      chatBox.scrollTop = chatBox.scrollHeight;
    }
  }

  // T90 排队中的消息先以一条临时气泡出现在对话流里：它不入 harnessHistory，本轮结束
  // 重渲染时自然消失，随后真实发送会再出现一次——可接受的时序，不做特殊处理。
  function _appendQueuedHarnessMessage(text) {
    const chat = document.getElementById('graphHarnessChat');
    if (!chat) return;
    const bubble = document.createElement('div');
    bubble.className = 'graph-harness-message graph-harness-message-user graph-harness-message-queued';
    bubble.innerHTML = '<span class="graph-harness-avatar graph-harness-avatar-user" aria-hidden="true">我</span>'
      + '<div class="graph-harness-message-main">'
      + '<div class="graph-harness-message-content">' + _escapeHtml(text) + '</div>'
      + '<span class="graph-harness-queued-tag">排队中</span>'
      + '</div>';
    chat.appendChild(bubble);
    chat.scrollTop = chat.scrollHeight;
  }

  async function runGraphHarness(phase = 'normal', opts) {
    // 只读查阅（P3）：含排队重放（force）在内的所有 Φ 发送一律拦下
    if (phyIsReadonly()) { phyReadonlyBlock('发送 Φ 消息'); return; }
    // T90 生成中发消息排队：过去这里是裸 `if (harnessBusy) return;`——字留在输入框里、
    // 点了毫无反应（免费模型一轮能跑 2-8 分钟，撞上的概率很高，用户以为按钮坏了）。
    // 现在把指令收下：先清空输入框（消息已被接走），再交给主聊天的发送队列，
    // 本轮结束（下方 finally 放行）后自动原样再发一次。
    // 忙判定对齐 _isSendBusy（含 _sendQueueFlushing 空窗与主聊天的 isStreaming）：
    // 队列放行窗口内手动再发会与排队条目并发，主聊天生成期间发 Φ 也一样排队——
    // 双向互斥，语义与 send-queue 认识 harnessBusy 那侧对称。force 是队列回放的豁免。
    if ((harnessBusy || (typeof _isSendBusy === 'function' && _isSendBusy())) && !(opts && opts.force)) {
      const queuedInput = document.getElementById('graphHarnessInstruction');
      const queuedText = String((queuedInput && queuedInput.value) || '').trim();
      if (!queuedText) return; // 空文本维持原静默 return：没东西可排
      if (queuedInput) queuedInput.value = '';
      _appendQueuedHarnessMessage(queuedText);
      if (typeof _enqueueSend === 'function') {
        // 入队即锁定这一次请求的模式与配方目标：排队等待期间用户切模式/换目标，
        // 回放仍按入队时刻的语义发（否则会出现「排队的是创造模式改配方、出队却
        // 变成编辑模式改图」的错位）。只经 opts 传入，不改用户当前的 UI 选择。
        const queuedMode = typeof window._harnessMode === 'function' ? window._harnessMode() : 'edit';
        const queuedRecipeTargetId = _harnessResolveRecipeTargetId(null);
        _enqueueSend('Φ 消息', function () {
          // 轮到时回填输入框再走主路径（与 runGraphHarnessWithFocus 同一惯例：文本经
          // 输入框回填而非旁路传参）。force 只用于越过忙守卫——队列放行前已确认空闲。
          const back = document.getElementById('graphHarnessInstruction');
          if (back) back.value = queuedText;
          return runGraphHarness(phase, Object.assign({}, opts, {
            force: true,
            mode: queuedMode,
            recipeTargetId: queuedRecipeTargetId,
          }));
        }, { text: queuedText });
        _setHarnessStatus('已加入排队，本轮结束后自动发送', 'running');
      } else {
        // 队列模块缺失（理论到不了：send-queue.js 先于本文件打包）——退回旧行为，
        // 至少把字还给用户，别静默吞掉。
        if (queuedInput) queuedInput.value = queuedText;
        _setHarnessStatus('正在生成中，请稍候再发', 'running');
      }
      return;
    }
    // 发送起点锁定本次请求的模式与配方目标（排队回放经 opts 带入队时刻的值）：
    // 之后任何 await 或用户操作都不改变这一请求的语义。target 显式传空串＝
    // 明确不指定目标，与「没传这个字段」区分开。
    const requestMode = _harnessResolveRequestMode(opts);
    const requestRecipeTargetId = _harnessResolveRecipeTargetId(opts);
    const targetCanvasId = _sessionId() || '';
    const targetCanvasTitle = (typeof _phiCanvasTitle === 'function' && targetCanvasId)
      ? (_phiCanvasTitle(targetCanvasId) || '')
      : '';
    const requestBinding = _harnessBinding(requestMode, targetCanvasId);
    // 并发守卫（解耦后 2026-09-30）：phiId/epoch 只在 Φ 会话切换/清空时变，切画布
    // 不再打断纯问答；改图类请求仍要求「生成时绑定的画布」始终是当前打开的画布
    // （预览与应用都落在实时视图与撤销栈上，跨画布落笔是事故）。
    let requestIsPureChat = false;
    let backgroundHandled = false;
    let activeRunMeta = null;
    const stillCurrent = () => requestBinding.phiId === _phiId()
      && requestBinding.epoch === harnessSessionEpoch
      && (!requestBinding.sessionId || requestIsPureChat || requestBinding.sessionId === _sessionId());
    const instruction = String(document.getElementById('graphHarnessInstruction')?.value || '').trim();
    const inputEl = document.getElementById('graphHarnessInstruction');
    if (inputEl) inputEl.value = '';
    // 失败路径统一回填输入框：指令没执行成不该让用户重新打一遍
    const restoreInstruction = () => {
      if (inputEl && instruction) inputEl.value = instruction;
    };
    // 澄清重跑路径（runGraphHarnessWithFocus 委托进来）：目标节点已由用户点选解析好，不再走焦点解析
    const presetFocusIds = opts && Array.isArray(opts.focusIds) ? opts.focusIds : null;
    // 三模式切换器（2026-09-30）：显式锁定 chat/preset 时，重试按钮（harnessLastPhase）、
    // 重新执行历史建议（entry.phase）、聚焦澄清重跑（pending.phase）携带的旧相位一律让位；
    // 唯一例外是内部 apply 流程（应用 AI 评价节点建议）。编辑模式 = 不锁定，走原有自动路由。
    // 撤销不需要例外：后端确定性撤销（_detect_undo_intent）在相位分派之前、不看相位。
    // 模式取值在发送起点已锁进 requestMode（见上，队列回放带入队时刻的值）。
    if (requestMode !== 'edit' && phase !== 'apply') phase = requestMode;
    // A-5 / R-L5-2：本地确定性零模型撤销拦截。
    // 严格整句匹配无歧义撤销词（拒绝「别撤销」「撤销吗」等否定/疑问）。
    // chat 只读模式下绝不改图，仅给出提示与切换编辑模式按钮；
    // edit 模式下直接走统一撤销时间线，若最新一步为用户手改则提供「连手改一起撤 / 只回退 Φ 改图」二选一。
    if (phase !== 'apply' && _isLocalUnambiguousUndo(instruction)) {
      if (requestMode === 'chat') {
        const appendDone = _appendHarnessHistory({
          id: _historyId(),
          role: 'user',
          content: instruction,
          phase: 'chat',
          timestamp: Date.now(),
        });
        // 等写入历史后的重渲染完成再挂卡片：否则随后的 _renderHarnessChat 用历史
        // 条目重建对话区，会把刚挂上的本地撤销卡当场冲掉（用户看不到/点不到）。
        if (appendDone && typeof appendDone.then === 'function') {
          try { await appendDone; } catch (e) {}
        }
        _appendLocalUndoActionCard(
          '当前是只读答疑模式，不会直接修改或撤销画布内容。如需撤销，请切换到编辑模式后再操作。',
          [{
            label: '切换到编辑模式',
            onClick: () => {
              if (typeof window.chooseHarnessMode === 'function'
                && (typeof window._harnessMode !== 'function' || window._harnessMode() !== 'edit')) {
                window.chooseHarnessMode('edit');
              }
              const nowMode = typeof window._harnessMode === 'function' ? window._harnessMode() : '';
              if (nowMode === 'edit') {
                _setHarnessStatus('已切换到编辑模式，可继续执行撤销', 'ok');
              } else {
                _setHarnessStatus('切换编辑模式失败，请在模式菜单中选择「编辑」', 'error');
              }
            },
          }]
        );
        _setHarnessStatus('答疑模式只读，未修改画布', 'ok');
        return;
      }
      if (requestMode === 'edit') {
        undoLastHarnessEdit();
        return;
      }
    }
    // T103：换模型重试＝一次性覆盖（重试按钮设置 harnessModelOverride，取用即清，
    // 不改用户的模型槽位；缺省回落原有 graph→agent 槽位链）
    const model = harnessModelOverride
      || (typeof window.getActiveModelForRole === 'function'
        ? (window.getActiveModelForRole('graph') || window.getActiveModelForRole('agent'))
        : null);
    harnessModelOverride = null;
    if (!model) {
      _setHarnessStatus('请先配置主模型', 'error');
      restoreInstruction();
      return;
    }
    // 步骤 07A（C-2 / L5-18）：废除 boundSid 强制绑定门槛，默认作用于当前打开画布。
    const canvasReady = !!targetCanvasId;
    // 步骤 2（2026-12-11 计划）：发送时的画布选中集只算一次。零操作且本次没解析
    // 出焦点时，它决定「带选中节点重试」按钮是否出现——不自动重试，点一次发一次。
    const canvasSelectedIds = canvasReady && typeof window.getSelectedGraphNodeIds === 'function'
      ? Array.from(window.getSelectedGraphNodeIds()).map(String).filter(Boolean)
      : [];
    const state = canvasReady ? (_harnessGraphState() || {}) : {};
    const deleted = new Set(Object.keys(state.harnessDeleted || {}));
    const evalNodes = canvasReady
      ? _graphNodes().filter(node => node.kind === 'ai_eval' && !deleted.has(node.id))
      : [];
    const requestedPhase = phase || 'normal';
    harnessPhase = requestedPhase === 'normal'
      ? _detectHarnessPhase(instruction, evalNodes)
      : requestedPhase;
    harnessLastInstruction = instruction;
    harnessLastPhase = harnessPhase;
    // 步骤 07A：不再因未绑定/绑定他画布退回输入框；无打开画布时仅按纯问答放行。
    // 澄清重跑：首轮已记过这条 user 消息（随后被澄清面板打断、没有 assistant 回复跟随），
    // 再记一条会出现连续两条一模一样的用户气泡
    // P1-5：同步前置检查全部放在 user 气泡落盘之前——检查不过早退只留状态行
    // 与指令回填，不在对话里留下一条永远没有回复的孤立用户气泡。
    if (harnessPhase === 'evaluate' && evalNodes.length) {
      _setHarnessStatus('请先应用或删除现有 AI 评价节点', 'error');
      restoreInstruction();
      return;
    }
    if (harnessPhase === 'apply' && !evalNodes.length) {
      _setHarnessStatus('当前没有 AI 评价节点', 'error');
      restoreInstruction();
      return;
    }
    const creationInstruction = _isHarnessCreationInstruction(instruction);
    const syncPureQuestion = harnessPhase === 'chat' || !canvasReady || _isHarnessPureQuestion(instruction);
    if (canvasReady && !syncPureQuestion && !creationInstruction && harnessPhase !== 'preset' && harnessPhase !== 'evaluate') {
      const syncNodes = (typeof _graphNodes === 'function' ? _graphNodes() : [])
        .filter(node => node && !deleted.has(node.id) && node.kind !== 'ai_eval');
      if (!syncNodes.length) {
        _setHarnessStatus('当前画布上没有节点：可直接向我提问，或先在画布上生成内容后再让我整理', 'error');
        restoreInstruction();
        return;
      }
    }
    const prevTurnPureChat = _lastHarnessTurnWasPureChat();
    const lastEntry = harnessHistory.length ? harnessHistory[harnessHistory.length - 1] : null;
    const duplicateUserTurn = !!(lastEntry && lastEntry.role === 'user' && String(lastEntry.content || '') === instruction);
    let appendedUserEntry = null;
    if (!duplicateUserTurn) {
      appendedUserEntry = {
        id: _historyId(),
        role: 'user',
        content: instruction,
        phase: harnessPhase,
        targetCanvasId: targetCanvasId,
        targetCanvasTitle: targetCanvasTitle,
        timestamp: Date.now(),
      };
      _appendHarnessHistory(appendedUserEntry);
    }
    // 异步前置兜底若仍早退（如 snapshot 全被过滤/超预算拒绝），撤回刚插入的用户气泡。
    const rollbackAppendedUser = () => {
      if (!appendedUserEntry) return;
      const idx = harnessHistory.indexOf(appendedUserEntry);
      if (idx >= 0) harnessHistory.splice(idx, 1);
      appendedUserEntry = null;
      if (typeof _saveHarnessHistory === 'function') _saveHarnessHistory().then(_renderHarnessChat);
      else if (typeof _renderHarnessChat === 'function') _renderHarnessChat();
    };
    let focusIds = [];
    // T103：降级/换模型说明入历史——以前只写状态行，下一条 status 就把它盖掉，
    // 事后回看不知当时发生过什么。攒在这里，成功后以引用块并进助手条目正文。
    const degradeNotes = [];
    // 答疑模式是纯问答的显式版：跳过焦点解析、空画布放行、pure_chat 置位全部随 pureQuestion 走。
    // 解耦后：未绑定/绑了别的画布的会话一律按纯问答走（空快照），不碰当前画布。
    const pureQuestionBase = harnessPhase === 'chat' || !canvasReady || _isHarnessPureQuestion(instruction);
    // 保留冻结子串 `harnessPhase === 'chat' || !canvasReady || _isHarnessPureQuestion(instruction)`：
    // 上方 pureQuestionBase 与下方拼装逐字包含该表达式（recipes.mjs 静态契约）。
    let pureQuestion = harnessPhase === 'chat' || !canvasReady || _isHarnessPureQuestion(instruction);
    if (!pureQuestionBase && prevTurnPureChat && _isHarnessShortFollowup(instruction)
        && (harnessPhase === 'normal' || harnessPhase === 'expand' || harnessPhase === 'coach')) {
      pureQuestion = true;
    }
    requestIsPureChat = pureQuestion;
    // 运行序号与忙态清理（2026-11-20）：从这一刻起本请求才可能置忙（下面 414/454/520
    // 三处），所以序号也在这里认领——更早的同步校验早退没有忙态可清，不会误伤在跑的
    // 上一轮。清理只归最新一轮所有，避免停止后立刻重发时旧 finally 清新请求的状态。
    const requestRunId = ++_harnessRunSeq;
    const clearHarnessBusy = () => {
      if (requestRunId !== _harnessRunSeq) return false;
      _setHarnessBusy(false);
      harnessSingleEvalId = null;
      harnessAbortController = null;
      return true;
    };
    // 2026-11-24（backlog 567 余项）：本轮被 stillCurrent 拦下作废后的收尾，三处早退
    // （焦点解析后、大陆共享点拉取后、finally）共用。回答不落笔——改图结果不能跨画布，
    // 这是上方 stillCurrent 守卫的既定语义；但收尾不能只是 return，旧实现连带跳过了：
    //   ① 队列放行：Φ 生成期间在别的画布上发的消息都排在队里，忙位归零后没人叫，要等
    //      下一个任务跑完才被动放行（「等待中」不会自己开始）。队列项自带来处（2026-10-11
    //      起），_sendQueueReady 会先把视图带回它所属的画布，与主聊天/工作流收尾同一口径。
    //      T90「新会话的视图不该被旧指令继续刷」说的是旧指令的结果渲染，不是队列。
    //   ② 状态行终态：否则文案停在「审阅中…」且仍是 running 样式，而停止按钮已隐藏。
    //   ③ 指令回填：指令被收走却没换来回答。只在输入框空着时还（用户可能正在打字）。
    // ②③ 只归最新一轮（被新请求取代的旧一轮不碰它的状态行与输入框）；放行不分轮次，
    // 它自带「忙／放行中」两道闸，新请求占着时是空转。必须排在忙位复位之后调用。
    const settleAbandonedRun = (statusText) => {
      if (requestRunId === _harnessRunSeq) {
        _setHarnessStatus(statusText, 'ok');
        if (inputEl && !String(inputEl.value || '').trim()) restoreInstruction();
      }
      if (typeof _flushSendQueue === 'function') { try { _flushSendQueue(); } catch (e) {} }
    };
    if (presetFocusIds) {
      focusIds = presetFocusIds;
    } else if (harnessPhase !== 'preset' && !harnessSingleEvalId && !pureQuestion) {
      const candidateFocusIds = _detectFocusNodeIds(instruction, _graphNodes().filter(node => !deleted.has(node.id)));
      // 步骤 4（2026-12-12 计划，D1=A）：标题 0 命中时把画布选中集作为候选一起
      // 送 resolve——选中是「用户正在看哪里」的线索，比模糊子串硬猜可靠；快照此时
      // 已是全图，resolve 也能看到指令里的另一端。
      const resolveSeeds = candidateFocusIds.length ? candidateFocusIds : canvasSelectedIds.slice(0, 40);
      if (candidateFocusIds.length === 1) {
        focusIds = candidateFocusIds;
      } else if (harnessPhase === 'evaluate' && candidateFocusIds.length === 0) {
        // 整体评价：没有引用具体节点，无需解析目标，直接整图评价
        focusIds = [];
      } else {
        _setHarnessBusy(true);
        _setHarnessStatus('正在理解目标...', 'running');
        let resolved = null;
        try {
          resolved = await _resolveHarnessFocus(resolveSeeds, instruction);
          // 切画布/切 Φ 会话后这里会早退：忙态必须先归位。早退只该跳过后续请求，
          // 不能把复位一起跳过——否则 harnessBusy 永久为 true，发送队列全员卡死。
          // 请求还没发出就作废：指令还回去、队列放行（2026-11-24，settleAbandonedRun）。
          if (!stillCurrent()) { clearHarnessBusy(); settleAbandonedRun('已切走画布，本轮未发出'); return; }
        } catch (err) {
          resolved = null;
          focusIds = [];
          degradeNotes.push('目标解析失败，已按当前图继续：' + err.message);
          _setHarnessStatus('目标解析失败，已按当前图继续：' + err.message, 'running');
        }
        if (resolved && resolved.status === 'error') {
          focusIds = [];
          const reason = resolved.errors?.[0]?.reason || resolved.question || '目标解析失败';
          degradeNotes.push('目标解析失败，已按当前图继续：' + reason);
          _setHarnessStatus('目标解析失败，已按当前图继续：' + reason, 'running');
        } else if (resolved && resolved.question && !(resolved.candidates || []).length) {
          focusIds = [];
          degradeNotes.push('模型未能确定目标，已按当前图继续：' + resolved.question);
          _setHarnessStatus('模型未能确定目标，已按当前图继续：' + resolved.question, 'running');
        } else if (resolved && resolved.ambiguous && (resolved.candidates || []).length) {
          _setHarnessBusy(false);
          _startHarnessClarify(resolved.candidates, instruction, harnessPhase);
          return;
        } else if (resolved) {
          focusIds = resolved.focus_node_ids || [];
        }
      }
    }
    if (harnessPhase === 'expand' && !focusIds.length) {
      focusIds = typeof window.getSelectedGraphNodeIds === 'function'
        ? Array.from(window.getSelectedGraphNodeIds())
        : [];
    }
    // 步骤 4（D1=A）：选中并入后端 focus_node_ids。选中在快照里本来就算焦点，但
    // 此前后端只收到指令解析结果——选中节点在大图压缩时不算焦点、提示词也不标
    // 「重点节点」；并进来后「重点提示 / 快照压缩 / 零操作原因」三处口径一致。
    // 选中仍是改动范围（scope_node_ids 不动，后端闸门另有一端在线的连线例外）；
    // preset/forge 不参与图焦点语义，显式单条评价（singleEvalId）也不掺选中，保持原样。
    if (!harnessSingleEvalId && canvasSelectedIds.length && harnessPhase !== 'preset' && harnessPhase !== 'forge') {
      focusIds = Array.from(new Set((focusIds || []).concat(canvasSelectedIds))).slice(0, 40);
    }
    // 快照一律用真实画布内容：有图发真图，空画布自然为空。
    // 此前纯问答故意发空快照，一旦意图误判就会让模型看到"空图"而答非所问
    // （真实事故：用户拒绝建议后所有请求 nodes=0，模型回答"没有任何节点"）。
    // 大陆 v3（Φ 摆渡）：审阅快照顺带当前画布的跨画布共享点（60s 缓存、失败
    // 静默——大陆查空是正常路径）；evaluate/apply 提示词不消费它，不注入。
    _setHarnessBusy(true);
    // 大陆共享点只对「绑定且打开中」的画布有意义；纯问答不拉（60s 缓存、失败静默）
    const continentData = canvasReady ? await _harnessFetchContinent() : null;
    // 同 419：忙态先复位再判断 stillCurrent，切画布早退不再把发送队列锁死。
    // 这里不能清 harnessSingleEvalId——正常路径还要给下面的快照用；只有真早退时才清。
    if (requestRunId === _harnessRunSeq) _setHarnessBusy(false);
    if (!stillCurrent()) {
      if (requestRunId === _harnessRunSeq) harnessSingleEvalId = null;
      // 同焦点解析那处：请求还没发出就作废，指令还回去、队列放行（2026-11-24）
      settleAbandonedRun('已切走画布，本轮未发出');
      return;
    }
    let snapshot = canvasReady
      ? buildHarnessSnapshot(harnessPhase === 'evaluate', focusIds, harnessSingleEvalId,
          harnessPhase === 'normal' ? continentData : null,
          { mode: requestMode, recipeTargetId: requestRecipeTargetId })
      : _emptyHarnessSnapshot({ mode: requestMode, recipeTargetId: requestRecipeTargetId });
    harnessSnapshot = snapshot;
    const _snapshotMeta = snapshot.snapshot_meta || {};
    if (_snapshotMeta.est_tokens > 30000) {
      // T94 前端半边（2026-09-30）：超预算不再硬拦，先把同一份图按 opts.degrade 重算
      // （邻域半径收到 1 跳）。① 有焦点可缩且降级后回到预算内 → 采用降级快照并继续；
      // ② 降级后仍超预算 → 原报错文案＋「聚焦后仍过大」；③ 无焦点可缩 → 原报错文案不动。
      const hasFocus = canvasReady && (focusIds.length > 0 || canvasSelectedIds.length > 0);
      const degraded = hasFocus
        ? buildHarnessSnapshot(harnessPhase === 'evaluate', focusIds, harnessSingleEvalId,
            harnessPhase === 'normal' ? continentData : null,
            { degrade: true, mode: requestMode, recipeTargetId: requestRecipeTargetId })
        : null;
      const degradedMeta = degraded ? (degraded.snapshot_meta || {}) : null;
      if (degraded && degradedMeta.est_tokens <= 30000) {
        snapshot = degraded;
        harnessSnapshot = degraded;
        degradeNotes.push('图较大，已自动聚焦到目标附近区域');
        _setHarnessStatus('图较大，已自动聚焦到目标附近区域（可在画布选中节点缩小范围）', 'running');
      } else {
        const shownMeta = degradedMeta || _snapshotMeta;
        const tail = degradedMeta ? '（聚焦后仍过大）' : '';
        _setHarnessStatus('图太大（约 ' + Math.round(shownMeta.est_tokens / 1000) + 'k tokens），请先选中局部节点或缩小范围后再让 AI 修改' + tail, 'error');
        rollbackAppendedUser();
        restoreInstruction();
        return;
      }
    }
    if (!snapshot.nodes.length && !pureQuestion && harnessPhase !== 'preset' && !creationInstruction) {
      const canvasCount = typeof _graphNodes === 'function' ? _graphNodes().length : 0;
      const wiped = (_snapshotMeta && _snapshotMeta.deleted_filtered) || 0;
      if (canvasCount > 0 && wiped > 0) {
        _setHarnessStatus('画布上有 ' + canvasCount + ' 个节点，但其中 ' + wiped + ' 个被此前的撤销/拒绝标记为已删除。在控制台执行 restoreHarnessDeletedNodes() 可一键恢复', 'error');
      } else {
        _setHarnessStatus('当前画布上没有节点：可直接向我提问，或先在画布上生成内容后再让我整理', 'error');
      }
      rollbackAppendedUser();
      restoreInstruction();
      return;
    }
    harnessResult = null;
    _setHarnessStatus(
      harnessPhase === 'evaluate' ? '生成评价节点中...'
        : harnessPhase === 'apply' ? '应用建议中...'
        : harnessPhase === 'preset' ? '创造模式创作中...'
        : harnessPhase === 'chat' ? '答疑中...'
        : '审阅中...',
      'running'
    );
    // T122：过去这里清空独立结果区、隐藏固定的应用按钮行。两者都已并入对话流
    // （_harnessOpsCardHtml 随最新一批待处理条目渲染），本轮开跑不需要再动 DOM。
    // T88：上一轮的结果不再代表当前视图，「结果已应用」标志同步归位
    // （顶层变量由 harness.js 声明，与 harnessBusy/harnessSnapshot 同一种跨文件引用）。
    harnessResultApplied = false;
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    _setHarnessBusy(true);
    // T106：进度感——本轮起跑记时，状态行每秒叠「· Ns」，结束追加耗时/调用数/token
    if (typeof _harnessStartProgressTick === 'function') _harnessStartProgressTick();

    harnessAbortController = new AbortController();
    // 流式预览：收到的正文增量先在结果区打字机式显示（<think> 思考块实时剥除；
    // JSON 结构化输出不直接展示原文，换成占位文案）。最终结果到达后整块替换。
    let streamText = '';
    let streamTimer = null;
    const renderStreamPreview = () => {
      streamTimer = null;
      if (!stillCurrent()) return;
      _harnessPaintLiveBubble(streamText);
    };
    const onStreamEvent = (evt) => {
      if (!stillCurrent()) return;
      if (evt.type === 'status' && evt.message) {
        // 重试轮次（T87）＋多步循环每步（T93）：后端每轮/每步都重新挂 on_delta，而
        // streamText 只追加从不重置，残文会接在前一轮/前一步后面。attempt>0 或 step>0
        // 都表示新的一段开始，当场丢弃已收到的正文与已渲染的预览——与「从头再来」的
        // 视觉一致（step 由多步循环的每步查询携带重发 stage='model'）。
        const _shouldResetPreview = (evt.stage === 'model' && (Number(evt.attempt) > 0 || Number(evt.step) > 0))
          || (evt.stage === 'fallback' && (evt.reset === true || String(evt.message || '').indexOf('已跳过') < 0));
        if (_shouldResetPreview) {
          streamText = '';
          if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
          // T122：清空实时气泡的正文即可（正文现在只显示在这一处）。清空后 streamText
          // 为空串，renderStreamPreview 的 `if (!text) return;` 守卫兜得住。
          // 05B：备用模型 attempt:0 切换同样清预览，防新模型字拼在旧模型半截后面（L5-27）。
          const bubble = _harnessLiveBubble();
          const content = bubble ? bubble.querySelector('.graph-harness-message-content') : null;
          if (content) content.innerHTML = '';
        }
        // T103：换模型兜底的切换说明进历史（以前只是状态行一闪而过的 ⚠ 文案）
        if (evt.stage === 'fallback') {
          degradeNotes.push(String(evt.message).replace(/^[⚠⚠️\s]+/, ''));
        }
        _setHarnessStatus(String(evt.message), 'running');
        return;
      }
      if (evt.type === 'delta' && evt.text) {
        streamText += String(evt.text);
        if (!streamTimer) streamTimer = setTimeout(renderStreamPreview, 120);
      }
    };
    // T95 前端半边：失败自动换备用模型（用户开关，默认关）。开关关、或列表里没有
    // 别的模型时整个字段不上送（后端走无兜底行为）。
    const fallbackModels = _harnessFallbackEnabled() ? _harnessFallbackModels(model) : [];
    // T109：本轮实际请求的模型载荷（体与历史条目同源一份，条目落模型名供反馈归因）
    const modelPayload = _harnessModelForRequest(model);
    let resultData = null;
    try {
      // #640：改 base_url 后首次上传失败时，先补传配置再发，避免本条按服务端旧地址发出
      if (typeof syncModelsConfigBeforeSend === 'function') await syncModelsConfigBeforeSend();
      const resp = await fetch(HARNESS_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          snapshot,
          pure_chat: !!pureQuestion,
          empty_create: !!creationInstruction,
          instruction,
          model: modelPayload,
          max_tokens: 6000,
          // T82 收敛（前端半边）：payload 只直通模式锁（chat/preset）与显式入口
          // （apply/expand）；normal/evaluate 的本地猜测交后端 _detect_phase 重判。
          phase: _harnessPayloadPhase(harnessPhase),
          // 深度思考档位（''/low/medium/high/max）；参数映射归后端按供应商族做。
          // 面板按钮显式档位优先；'' 不额外指定＝回落 Φ 槽位档位（槽空再跟随主槽）。
          // 2026-11-13 起六功能统一，后端不再按相位塞默认档（T97 相位默认退役）。
          thinking: _harnessThinkingLevel() || getSlotThinkingForRole('graph'),
          // T95：备用模型兜底列表（开关开且非空才带，字段形状 {provider,api_key,model,base_url}）
          ...(fallbackModels.length ? { fallback_models: fallbackModels } : {}),
          // T96 会话事件日志：带上 Φ 会话 id，后端把整次往返（含最终 result）写进
          // logs/harness_events/<phiId>.jsonl，并在响应里回一个 event_id；前端把
          // 它存进历史条目，反馈与应用批次据此归因（缺 id 时后端静默跳过不落盘）。
          session_id: (typeof _phiId === 'function' ? _phiId() : '') || '',
          phi_session_id: requestBinding.phiId || '',
          target_canvas_id: targetCanvasId,
          canvas_rev: (function () { try { const st = typeof _harnessGraphState === 'function' ? _harnessGraphState(targetCanvasId) : null; return (st && st.updatedAt) ? String(st.updatedAt) : (requestBinding.graphVersion || ''); } catch (e) { return requestBinding.graphVersion || ''; } })(),
          account_id: requestBinding.accountId || 'default',
          mode: 'auto',
          user_mode: requestMode || 'auto',
          ...((typeof getActiveModelForRole === 'function' && getActiveModelForRole('descriptor'))
            ? { descriptor_model: _harnessModelForRequest(getActiveModelForRole('descriptor')) }
            : {}),
          // 讲解方式两轴（T613）：与主聊天同源，切风格/门槛立即作用于 Φ 评审口径
          level: getCurrentLevelValue(),
          style: getCurrentStyleValue(),
          custom_style: getCurrentCustomStyleValue(),
          focus_node_ids: focusIds,
          // 记忆第二步「用起来」：带设备标识，服务端据此注入画像一行摘要
          // （user_profile，服务端算，前端不缓存不重算）；缺失时后端静默跳过。
          device_id: (typeof getDeviceId === 'function' ? getDeviceId() : ''),
          harness_history: _buildStructuredHarnessHistory(),
          previous_ops: Array.isArray(harnessLastAppliedOps) ? harnessLastAppliedOps : [],
          previous_snapshot: harnessLastAppliedBeforeSnapshot || null,
          retries: 2,
          stream: true,
        }),
          signal: harnessAbortController.signal,
      });
      const serverRunId = (resp.headers && typeof resp.headers.get === 'function')
        ? (resp.headers.get('X-Harness-Run-Id') || '')
        : '';
      const runMeta = serverRunId ? {
        runId: serverRunId,
        accountId: requestBinding.accountId || 'default',
        targetCanvasId: targetCanvasId,
        targetCanvasTitle: targetCanvasTitle,
        phiSessionId: requestBinding.phiId || '',
        phase: harnessPhase,
        binding: requestBinding,
        instruction,
        model: (modelPayload && modelPayload.model) || '',
        pureQuestion: !!pureQuestion,
        degradeNotes: degradeNotes.slice(),
        focusIds: focusIds.slice(),
        canvasSelectedIds: canvasSelectedIds.slice(),
        startedAt: Date.now(),
      } : null;
      activeRunMeta = runMeta;
      if (runMeta) {
        _trackHarnessRun(runMeta);
        // 标记本页流式路径持有：轮询在同一个 Φ 会话 epoch 内不抢屏（切走会话后 epoch 变化才接管回显）
        if (serverRunId) _liveHarnessRunIds.add(serverRunId);
      }
      const data = await _readHarnessStreamResponse(resp, onStreamEvent);
      if (serverRunId) _dropTrackedHarnessRun(serverRunId);
      if (!stillCurrent()) {
        // 步骤 07A（#589 / L5-19 / D5-8①）：切走画布或切走 Φ 会话绝不丢弃结果，
        // 写回发起 Φ 会话历史并提示就绪，默认不趁用户不在自动应用改图。
        backgroundHandled = true;
        _persistBackgroundHarnessResult(runMeta || {
          runId: serverRunId || _historyId(),
          targetCanvasId,
          targetCanvasTitle,
          phiSessionId: requestBinding.phiId || '',
          phase: harnessPhase,
          binding: requestBinding,
          instruction,
          model: (modelPayload && modelPayload.model) || '',
          pureQuestion: !!pureQuestion,
          degradeNotes: degradeNotes.slice(),
          focusIds: focusIds.slice(),
          canvasSelectedIds: canvasSelectedIds.slice(),
        }, data);
        return;
      }
      resultData = data;
      data._binding = requestBinding;
      if (!resp.ok) {
        throw _harnessMakeError(
          (data && data.errors && data.errors[0] && data.errors[0].reason) || (data && data.detail) || 'harness 请求失败',
          data
        );
      }
      // 后端把模型失败也返回 HTTP 200 + status:"error"（如 401/429），这里必须显式抛错，
      // 否则会静默走“无操作”分支、状态永远卡在“审阅中...”。
      if (data.status === 'error' || (data.errors && data.errors.length)) {
        throw _harnessMakeError(
          (data.errors || []).map(item => (item && (item.reason || item.message)) || '未知错误').filter(Boolean).join('；') || '未知错误',
          data
        );
      }
      harnessResult = data;
      // T122：这里原本还跟一段「结果区长高把对话区挤矮 → 下一帧补贴底」的 rAF 补偿，
      // 随独立结果区一起取消——对话区现在是面板里唯一的滚动区，长的是自己的内容，
      // 贴底由 _renderHarnessChat 的「用户本来在底部」守卫负责。
      renderHarnessResult(data);
      if (data.status === 'undo' && (data.operations || []).length) {
        if (typeof _applyOps === 'function' && _harnessCanApply(requestBinding)) {
          // 第三参 null：这里应用的是对话式撤销的 inverse 操作，是回滚动作，
          // 不得上报成新的 applied 批次（否则时间线会多出一条「假应用」）
          _applyOps(data.operations, false, null);
          harnessLastAppliedOps = [];
          harnessLastAppliedBeforeSnapshot = null;
          _setHarnessStatus('已撤销上一条修改', 'ok');
          // T96：撤销上报接线（无 seq 时函数内部自行跳过——被回滚的是哪个服务端
          // 批次由 GET events 折算，见 harness-apply.js 的 _reportHarnessUndo）
          if (typeof _reportHarnessUndo === 'function') _reportHarnessUndo();
        }
      }
      // T103：本轮攒下的降级/换模型说明以引用块并进助手条目正文——状态行会被
      // 下一条消息盖掉，历史才是「事后回看」的唯一载体。条目构造与后台 run
      // 回收共用 _harnessHistoryEntryFromResult（步骤 07A 两路径同形，2026-12-31）。
      _appendHarnessHistory(_harnessHistoryEntryFromResult(data, {
        phase: harnessPhase,
        pureQuestion,
        degradeNotes,
        focusIds,
        canvasSelectedIds,
        instruction,
        model: (modelPayload && modelPayload.model) || '',
        binding: requestBinding,
        timestamp: Date.now(),
      }));
      // 阶段1-1：复述确认前不出预览与高亮——确认卡是第一眼，点头后再看预览
      if (!data.confirm) {
        if (typeof window.applyGraphDiffHighlights === 'function') {
          setTimeout(() => window.applyGraphDiffHighlights(data.operations || []), 0);
        }
        if (typeof window.showGraphHarnessPreview === 'function') {
          const preview = _buildHarnessPreview(data.operations || []);
          window.__lastHarnessPreview = preview;
          window.showGraphHarnessPreview(preview.nodes, preview.edges);
          if (preview.nodes.length || preview.edges.length) {
            _setHarnessStatus('已生成 ' + preview.nodes.length + ' 个预览节点、' + preview.edges.length + ' 条预览连线', 'ok');
          }
        }
      }
    } catch (err) {
      if (!stillCurrent()) {
        // P0-2：非当前画布发生异常也不静默丢弃；若服务端仍有后台 run，启动轮询，否则写回失败留痕
        if (activeRunMeta && activeRunMeta.runId) {
          backgroundHandled = true;
          _scheduleHarnessPoll();
        } else if (!(err && err.name === 'AbortError')) {
          backgroundHandled = true;
          const humanBg = _harnessErrorToHuman(err && err.message ? err : String(err));
          _persistBackgroundHarnessResult({
            runId: _historyId(),
            targetCanvasId,
            targetCanvasTitle,
            phiSessionId: requestBinding.phiId || '',
            phase: harnessPhase,
            binding: requestBinding,
            instruction,
            model: (modelPayload && modelPayload.model) || '',
            pureQuestion: !!pureQuestion,
            degradeNotes: degradeNotes.slice(),
            focusIds: focusIds.slice(),
            canvasSelectedIds: canvasSelectedIds.slice(),
          }, { status: 'error', summary: '后台审阅失败：' + humanBg });
        }
        return;
      }
      if (err && err.name === 'AbortError') {
        // T99：用户主动停止——半截回答不白生成。有可读正文（非 JSON 方案占位）就
        // 存成一条带「已中断」标记的助手条目（渲染时带「▶ 从中断处继续」出口），
        // 指令不回填输入框（续接走按钮；正文与指令都在历史里）；没收到正文的
        // 停止维持旧行为：指令回填，状态「已停止」。
        const partial = typeof _stripThinkText === 'function' ? _stripThinkText(streamText) : streamText;
        const readable = partial && !/^\s*(\{|```)/.test(partial) && !partial.includes('```json')
          ? partial.trim() : '';
        if (readable) {
          const abortNoteBlock = degradeNotes.length
            ? degradeNotes.map(n => '> ⚠️ ' + n).join('\n') + '\n\n'
            : '';
          _appendHarnessHistory({
            id: _historyId(),
            role: 'assistant',
            content: abortNoteBlock + readable + '\n\n*（生成被手动停止——可点「▶ 从中断处继续」接续）*',
            instruction,
            summary: '',
            operations: [],
            eventId: '',
            _binding: requestBinding,
            phase: harnessPhase,
            decision: 'pending',
            interrupted: true,
            timestamp: Date.now(),
          });
          _setHarnessStatus('已停止：半截回答已保留在对话里', 'ok');
        } else {
          restoreInstruction();
          _setHarnessStatus('已停止', 'ok');
        }
        // T122：打字机预览已并入实时气泡、且随本条中断条目落进历史，撤气泡即可
        _harnessRemoveLiveBubble();
      } else {
        restoreInstruction();
        // T103：错误详情存档（「复制错误详情」按钮的原料）
        const human = _harnessErrorToHuman(err && err.message ? err : String(err));
        harnessLastError = {
          ts: Date.now(),
          model: (model && model.model) || '',
          phase: harnessPhase,
          instruction,
          raw: (err && err.message) || String(err),
          message: human,
        };
        _setHarnessStatus('审阅失败：' + human, 'error');
        _showHarnessRetry('审阅失败：' + human);
        // T95 前端半边：401/密钥这类配置问题在结果区额外留一张醒目卡片——重试气泡
        // 会随对话流滚走，而「去模型配置检查 Key」的路径不该丢失。
        if ((err && (err.code === 'upstream_auth' || err.error_kind === 'auth'))
            || /401|403|密钥|鉴权|认证|Invalid API key|credential|模型配置|Unknown provider/i.test(human)) _showHarnessErrorCard(human);
        if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
        if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
        _harnessRemoveLiveBubble();
      }
    } finally {
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
      // 本页流式连接已结束（成功/中止/出错）：此后该 run 若仍在后台跑，轮询可以接管回显
      if (activeRunMeta && activeRunMeta.runId) _liveHarnessRunIds.delete(activeRunMeta.runId);
      // 旧请求被新请求取代（停止后立刻重发）时，实时气泡与进度表归新请求所有，
      // 这里只清本请求自己的定时器；其余全局 UI 清理交给仍持有最新序号的那一轮。
      const ownsRun = requestRunId === _harnessRunSeq;
      if (ownsRun) {
        _harnessRemoveLiveBubble();
        // T106：先停表再复位 busy（间隔回调自查 harnessBusy，顺序反了会在同一秒
        // 边界上先跑一次「无数据停表」，丢掉调用数/token 摘要）
        if (typeof _harnessStopProgressTick === 'function') _harnessStopProgressTick(resultData);
      }
      // 2026-11-20：忙态/控制器/单节点目标必须在 stillCurrent 早退之前复位。切画布会
      // 让 stillCurrent 变 false，旧实现把复位放在早退之后，harnessBusy 永久停在 true，
      // 主聊天/分支/Φ 全被 send-queue 当成「AI 仍在生成」，只能点停止按钮才恢复。
      // 早退只该跳过结果落笔，不该跳过清理。
      clearHarnessBusy();
      // 2026-11-24（backlog 567 余项）：本轮结束时人已切到别的画布——回答不落笔，但
      // 队列要放行、状态行要落终态、指令要还回去（见 settleAbandonedRun）。旧实现这里
      // 是裸 return：忙位归零了，等它的排队消息却没人叫，状态行停在「审阅中…」。
      if (!stillCurrent()) {
        if (backgroundHandled) {
          if (typeof _flushSendQueue === 'function') { try { _flushSendQueue(); } catch (e) {} }
          return;
        }
        settleAbandonedRun('生成时已切走画布，本轮回答未显示');
        return;
      }
      if (!ownsRun) return;
      // T90：本轮结束放行排队消息（排队时收下的 Φ 指令）。放在 busy 归位与状态清理
      // 之后——不 await，与主聊天外层 finally 的用法一致；排队那条在本调用栈返回后的
      // 微任务里才真正开跑，不会撞上上面的清理。
      if (typeof _flushSendQueue === 'function') { try { _flushSendQueue(); } catch (e) {} }
      // 兜底：任何“进行中”状态都必须落定，避免一直显示“审阅中...”
      const _statusEl = document.getElementById('graphHarnessStatus');
      if (_statusEl && _statusEl.classList && _statusEl.classList.contains('graph-harness-status-running')) {
        _setHarnessStatus('已完成', 'ok');
      }
    }
  }
