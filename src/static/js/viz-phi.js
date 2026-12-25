// @ts-check
// ===== Φ 可视化助手主入口（已拆出 core/edit/ui/capture/longshot 五件） =====
// ===== 运行错误（按文档代次隔离 + 改后新报错验收） =====
function _vizPhiClearErrors(st, bumpGen) {
  if (!st) return;
  if (st._postFixCheck && st._postFixCheck.timer) {
    try { window.clearTimeout(st._postFixCheck.timer); } catch (e) {}
  }
  st._postFixCheck = null;
  st.errors = [];
  st.errorKeys = new Set();
  if (bumpGen !== false) {
    st.docGen = (Number(st.docGen) || 0) + 1;
    st._awaitingReadyGen = st.docGen;
  }
  if (!_vizPhiThreadPending(st) && st.petMode === 'error') {
    _vizPhiSetPetMode(st, 'idle');
  }
  _vizPhiSaveState(st);
}

function _vizPhiArmPostFixCheck(st, preKeys, thread) {
  if (!st) return;
  if (st._postFixCheck && st._postFixCheck.timer) {
    try { window.clearTimeout(st._postFixCheck.timer); } catch (e) {}
  }
  st._postFixCheck = {
    docGen: Number(st.docGen) || 0,
    preKeys: preKeys instanceof Set ? preKeys : new Set(),
    thread: thread || _vizPhiActiveThread(st),
    newErrors: [],
    timer: 0,
    reported: false,
  };
}

function _vizPhiFlushPostFixCheck(st) {
  const chk = st && st._postFixCheck;
  if (!chk || chk.reported) return;
  chk.reported = true;
  if (chk.timer) {
    try { window.clearTimeout(chk.timer); } catch (e) {}
    chk.timer = 0;
  }
  if (!chk.newErrors.length) {
    st._postFixCheck = null;
    return;
  }
  const first = chk.newErrors[0];
  const msg = {
    role: 'assistant',
    kind: 'error',
    text: '改图后新出现 ' + chk.newErrors.length + ' 个运行错误：' + vizPhiClamp(first.message, 160),
    at: Date.now(),
    inlineActions: [
      { act: 'auto-fix-new-error', label: '一键自动修复', primary: true },
      { act: 'undo-last-fix', label: '撤销本次改图' },
    ],
  };
  _vizPhiPushMessage(st, chk.thread || _vizPhiActiveThread(st), msg);
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  st._postFixCheck = null;
}

function _vizPhiAddError(st, raw) {
  if (!st || !raw || !raw.message) return;
  if (st._awaitingReadyGen && st._awaitingReadyGen === st.docGen) return;
  const err = {
    message: vizPhiClamp(raw.message, 500),
    stack: vizPhiClamp(raw.stack, 2000),
    source: vizPhiClamp(raw.source, 200),
    at: Number(raw.at) || Date.now(),
    docGen: Number(st.docGen) || 0,
  };
  const key = _vizPhiErrorKey(err);
  if (st.errorKeys.has(key)) return;
  st.errorKeys.add(key);
  st.errors.push(err);
  while (st.errors.length > VIZ_PHI_MAX_ERRORS) st.errors.shift();
  const chk = st._postFixCheck;
  if (chk && !chk.reported && chk.docGen === (Number(st.docGen) || 0) && !chk.preKeys.has(key)) {
    chk.newErrors.push(err);
  }
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  if (!_vizPhiThreadPending(st)) _vizPhiSetPetMode(st, 'error');
}

// ===== 收桥回传 =====
function _vizPhiOnMessage(ev) {
  const d = ev && ev.data;
  if (!d || d.type !== VIZ_PHI_MSG_TYPE) return;
  const iframe = _vizPhiIframeForSource(ev.source);
  if (!iframe) return;
  const ctx = _vizPhiContextForIframe(iframe);
  if (!ctx || !ctx.vizId) return;
  const st = _vizPhiState(ctx.vizId);
  let mount = _vizPhiFindMountByIframe(iframe);
  if (!mount) mount = _vizPhiEnsureMount(ctx);
  if (mount) {
    mount.iframe = iframe;
    mount.card = ctx.card || null;
    mount.rectEl = ctx.rectEl || null;
  }
  if (d.reqId && _vizPhiReqWaiters.has(d.reqId)) {
    const w = _vizPhiReqWaiters.get(d.reqId);
    let same = false;
    try { same = w.iframe === iframe || (w.iframe && w.iframe.contentWindow === ev.source); } catch (e) { same = false; }
    if (same) {
      if (d.op === 'shot-error') {
        _vizPhiSettleWaiter(d.reqId, false, new Error(d.message || '截图失败'));
        return;
      }
      if (d.op === 'shot') {
        _vizPhiSettleWaiter(d.reqId, true, { shot: d.shot, op: d.op });
        return;
      }
      if (d.op === 'scroll-result' || d.op === 'scroll-info') {
        _vizPhiSettleWaiter(d.reqId, true, { info: d.info, op: d.op });
        return;
      }
    }
  }
  if (d.reqId && (d.op === 'shot' || d.op === 'shot-error' || d.op === 'scroll-result' || d.op === 'scroll-info')) return;
  if (d.op === 'scroll-result' || d.op === 'scroll-info') return;
  if (d.op === 'ready') {
    st.ready = true;
    if (st._awaitingReadyGen && st._awaitingReadyGen === st.docGen) {
      st._awaitingReadyGen = 0;
    }
    if (st._postFixCheck && !st._postFixCheck.reported && !st._postFixCheck.timer
        && st._postFixCheck.docGen === (Number(st.docGen) || 0)) {
      st._postFixCheck.timer = (typeof window !== 'undefined' && window.setTimeout)
        ? window.setTimeout(() => _vizPhiFlushPostFixCheck(st), 700) : 0;
    }
    if (mount) _vizPhiPostMount(mount, { op: 'get-errors' });
    if (st.selectOn && mount) _vizPhiPostMount(mount, { op: 'select', on: true });
    if (st.chips.length && mount) {
      _vizPhiPostMount(mount, { op: 'restore-highlights', selectors: st.chips.map((c) => c.selector) });
    }
    return;
  }
  if (d.op === 'error') {
    _vizPhiAddError(st, d.error);
    return;
  }
  if (d.op === 'errors') {
    const list = Array.isArray(d.errors) ? d.errors : [];
    list.forEach((err) => _vizPhiAddError(st, err));
    return;
  }
  if (d.op === 'select-state') {
    st.selectOn = !!d.on;
    _vizPhiRenderAll(st);
    return;
  }
  if (d.op === 'picked') {
    if (!_vizPhiAddChip(st, d.element)) return;
    st.selectOn = false;
    if (!mount) mount = _vizPhiEnsureMount(ctx);
    if (mount) {
      _vizPhiActiveMount = mount;
      _vizPhiRenderAll(st);
      if (mount.input) mount.input.focus();
    }
    return;
  }
  if (d.op === 'shot') {
    window.clearTimeout(st.shotTimer);
    st.shotPending = false;
    const shot = _vizPhiShotFromRaw(d.shot);
    if (!shot) {
      _vizPhiRenderAll(st);
      _vizPhiAssistantNotice(st, '截图返回的数据无效。可以直接按 Ctrl+V 把截图粘贴到对话窗。', 'notice');
      return;
    }
    _vizPhiRenderAll(st);
    const target = mount || (_vizPhiActiveMount && _vizPhiActiveMount.vizId === st.vizId ? _vizPhiActiveMount : null)
      || _vizPhiMountsOf(st.vizId)[0];
    if (!target) {
      _vizPhiAssistantNotice(st, '截图已生成，但对话窗已关闭；请重新打开这张卡再试。', 'notice');
      return;
    }
    // 截图回来时正在答疑/改图：不再弹标注窗打断流式输出，先列为附件（点缩略图可再标注）。
    if (_vizPhiThreadPending(st)) {
      _vizPhiAddShot(st, shot, -1);
      _vizPhiAssistantNotice(st, '截图已附加，可点缩略图再标注。', 'notice');
      return;
    }
    _vizPhiShotOpen(target, shot, -1, true);
    return;
  }
  if (d.op === 'shot-error') {
    window.clearTimeout(st.shotTimer);
    st.shotPending = false;
    _vizPhiRenderAll(st);
    _vizPhiAssistantNotice(st, '自动截图失败（' + vizPhiClamp(d.message, 120)
      + '）。可以直接按 Ctrl+V 把截图粘贴到对话窗，再标注发送。', 'notice');
    return;
  }
  if (d.op === 'highlight-result') {
    const sel = String(d.selector || '');
    const chip = st.chips.find((c) => c.selector === sel);
    if (!chip) return;
    const alive = d.alive !== false;
    if (chip.alive !== alive) {
      chip.alive = alive;
      _vizPhiSaveState(st);
      _vizPhiRenderAll(st);
    }
  }
}
window.addEventListener('message', _vizPhiOnMessage);
// 新标签页改图写回（第 3 期）：预览页 postMessage 过来，主页面写回归属消息。
window.addEventListener('message', _vizPhiOnExternalWriteBack);
// 跨窗口同步（2026-12-16）：预览窗 ↔ 主页面同源共享 localStorage；本页当前线程
// 无 pending 时重读 threads/active 并重渲染；有 pending 则跳过（本页保存覆盖，最后
// 写入者胜）。
function _vizPhiOnStorage(ev) {
  if (!ev || !ev.key) return;
  const prefix = (typeof STORAGE_KEY_VIZ_PHI === 'string') ? STORAGE_KEY_VIZ_PHI : 'phymathia_viz_phi_';
  // 事件 key 是物理键：非 default 账号带 u<id8>_ 前缀，比较前剥掉。
  let key = String(ev.key);
  const acct = (typeof ACCOUNT_LS_PREFIX === 'string') ? ACCOUNT_LS_PREFIX : '';
  if (acct && key.indexOf(acct) === 0) key = key.slice(acct.length);
  if (key.indexOf(prefix) !== 0) return;
  _vizPhiStates.forEach((st) => {
    if (!st) return;
    const expected = vizPhiStorageKey(st.convKey || st.vizId);
    if (key !== expected) return;
    if (_vizPhiThreadPending(st)) return;
    let parsed = null;
    try { parsed = _vizPhiNormalizeStored(ev.newValue ? JSON.parse(ev.newValue) : null); } catch (e) { return; }
    // 只同步会话线程与当前会话；本页的 chips/errors/ui/undoStack/attachments 保持内存口径。
    st.threads = parsed.threads;
    st.renamingThreadId = '';
    if (parsed.active && st.threads.some((t) => t && t.id === parsed.active)) {
      st.activeThreadId = parsed.active;
    } else if (!st.threads.some((t) => t && t.id === st.activeThreadId)) {
      let best = st.threads[0] || null;
      st.threads.forEach((t) => {
        if ((Number(t && t.updatedAt) || Number(t && t.at) || 0)
          > (Number(best && best.updatedAt) || Number(best && best.at) || 0)) best = t;
      });
      st.activeThreadId = best ? best.id : '';
    }
    _vizPhiAssignIds(st);
    _vizPhiTrimThreads(st);
    if (st.editing) {
      const thread = _vizPhiActiveThread(st);
      if (!thread || st.editing.threadId !== thread.id
        || !thread.messages.some((m) => m && m.id === st.editing.msgId)) {
        st.editing = null;
      }
    }
    st.sourceHint = '';
    _vizPhiRenderAll(st);
  });
}
window.addEventListener('storage', _vizPhiOnStorage);

// ===== 答疑 / 意图 =====
// 截图附件只留内存：编辑/重新生成时复用完整数据（含长截图分段与模型附件图），
// 刷新后只剩 vizPhiShotMeta 的元信息。数据用浅拷贝保住大字符串不重复。
function _vizPhiShotMemoryCopy(shot) {
  if (!shot) return null;
  const out = {
    dataUrl: String(shot.dataUrl || ''),
    width: Math.max(0, Math.round(Number(shot.width) || 0)),
    height: Math.max(0, Math.round(Number(shot.height) || 0)),
    source: shot.source === 'paste' ? 'paste' : 'auto',
  };
  if (shot.attachDataUrl) out.attachDataUrl = String(shot.attachDataUrl);
  if (shot.long) {
    out.long = true;
    out.segmentCount = Math.max(1, Math.round(Number(shot.segmentCount) || 1));
  }
  if (Array.isArray(shot.segments)) {
    out.segments = shot.segments.map((seg) => ({
      dataUrl: String((seg && seg.dataUrl) || ''),
      width: Math.max(0, Math.round(Number(seg && seg.width) || 0)),
      height: Math.max(0, Math.round(Number(seg && seg.height) || 0)),
    }));
  }
  if (shot.meta && typeof shot.meta === 'object') {
    try { out.meta = JSON.parse(JSON.stringify(shot.meta)); } catch (e) { /* 略 */ }
  }
  return out;
}

// 发送前统一守卫：弹窗说明 + 返回 false；调用方保留附件与输入，别清空。
function _vizPhiShotsGuard(st, shots, thread) {
  const problem = vizPhiShotPayloadProblem(shots);
  if (!problem) return true;
  _vizPhiAssistantNotice(st, problem, 'error', thread);
  if (typeof showToast === 'function') showToast('截图附件超限，请看提示');
  return false;
}

function _vizPhiUserMessage(st, text, kind, shots) {
  const chips = (st.chips || []).map((c) => ({ tagName: c.tagName, text: c.text, selector: c.selector, alive: c.alive }));
  const list = Array.isArray(shots) ? shots : [];
  const msg = {
    role: 'user',
    text: String(text || ''),
    chips,
    shots: vizPhiShotMeta(list),
    kind: kind || 'qa',
    at: Date.now(),
  };
  // 截图 dataURL 只留内存：本次打开期间编辑/重新生成可复用；刷新落盘只留元信息，
  // 编辑时检测到缺失会提示重新截图（2026-12-16）。
  if (list.length) {
    msg._shotsData = list.slice(0, VIZ_PHI_MAX_SHOTS).map(_vizPhiShotMemoryCopy).filter(Boolean);
  }
  return msg;
}

function _vizPhiAssistantNotice(st, text, kind, thread) {
  if (!st) return;
  const target = thread || _vizPhiActiveThread(st);
  if (!target) return;
  _vizPhiPushMessage(st, target, {
    role: 'assistant',
    text: String(text || ''),
    kind: kind || 'notice',
    at: Date.now(),
  });
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

async function _vizPhiClassifyIntent(text, signal) {
  if (signal && signal.aborted) {
    const err = new Error('已停止');
    err.name = 'AbortError';
    throw err;
  }
  let model = null;
  try { model = (typeof getActiveModelForRole === 'function') ? getActiveModelForRole('agent') : null; } catch (e) { model = null; }
  if (!model || typeof proxyChatWithModel !== 'function') return 'qa';
  try {
    const resp = await proxyChatWithModel(model, {
      messages: [
        {
          role: 'system',
          content: '判断用户想对一张交互式可视化页面做什么。只输出 JSON，不要解释：'
            + '{"intent":"qa"} 表示提问/解释/询问图上内容；{"intent":"fix"} 表示要求修改页面的外观或行为。',
        },
        { role: 'user', content: String(text || '').slice(0, 500) },
      ],
      stream: false,
      max_tokens: 24,
      thinking: 'floor',
      session_bucket: 'phymathia-viz-phi',
    }, signal);
    let data = null;
    try { data = await resp.json(); } catch (e) { data = null; }
    const content = String(data && data.choices && data.choices[0]
      && data.choices[0].message && data.choices[0].message.content || '');
    const m = content.match(/\b(qa|fix)\b/i);
    return m ? m[1].toLowerCase() : 'qa';
  } catch (e) {
    if ((e && e.name === 'AbortError') || (signal && signal.aborted)) throw e;
    return 'qa';
  }
}

async function _vizPhiCollectStream(resp, onText, signal) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  while (true) {
    if (signal && signal.aborted) {
      const err = new Error('已停止');
      err.name = 'AbortError';
      throw err;
    }
    const chunk = (typeof _readStreamChunk === 'function')
      ? await _readStreamChunk(reader)
      : await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop();
    for (let i = 0; i < parts.length; i++) {
      const lines = parts[i].split('\n');
      for (let j = 0; j < lines.length; j++) {
        const line = lines[j];
        if (!line.startsWith('data: ')) continue;
        const dataStr = line.slice(6).trim();
        if (dataStr === '[DONE]') continue;
        try {
          const data = JSON.parse(dataStr);
          if (data.error) {
            const errMsg = data.detail || data.error.detail || data.error.message || JSON.stringify(data.error);
            throw new Error('AI 流式返回错误：' + errMsg);
          }
          const delta = data.choices && data.choices[0] && data.choices[0].delta;
          if (delta && delta.content) {
            content += delta.content;
            if (typeof onText === 'function') onText(content);
          }
        } catch (e) {
          if (e && e.message && e.message.indexOf('AI 流式返回错误') === 0) throw e;
        }
      }
    }
  }
  return content;
}

function _vizPhiQaSystem() {
  return '你是 PhyMathia 的交互式可视化答疑助手。用户正看着一张 AI 生成的 HTML 交互页面向你提问。'
    + '你会收到页面源码、用户在图上点选的元素标签（选择器 / HTML 摘要 / 可见文本 / 位置）和问题。'
    + '若收到的是模板内容单 JSON 与字段映射，按内容单理解页面结构与公式（其余要求不变）。'
    + '回答要求：结合这张图与公式解释，简洁准确；数学公式用 $...$ 或 $$...$$；'
    + '不要输出完整 HTML，不要假装修改页面（改图由另一个链路负责）；'
    + '如果源码被截断，明确说明你只看到了可见部分。';
}

function _vizPhiPatchSystem() {
  return '你是 PhyMathia 的交互式可视化改图助手。用户看着一张 AI 生成的 HTML 交互页面，要求你做局部修改。'
    + '你会收到当前完整源码、用户在图上点选的元素标签与修改要求。'
    + '硬性规则：① 先按选择器与 HTML 摘要精确定位目标组件，不要靠位置猜、不要改到别的元素；'
    + '② 只用 SEARCH/REPLACE 块输出改动，不要重写整页 HTML；'
    + '③ 每个 SEARCH 块必须从当前源码原样逐字符复制，并带足够上下文行保证全局唯一；'
    + '④ 源码中的 __PM_INLINE_*__ 是内联资源占位符，除非用户明确要求删除，否则原样保留；'
    + '⑤ 可在第一个 SEARCH 块前写 1 句不超过 60 字的改动概括；不要引入任何外部 CDN 资源。';
}

function _vizPhiFixSystem() {
  return '你是 PhyMathia 的交互式可视化改图助手。用户看着一张 AI 生成的 HTML 交互页面，要求你修改它。'
    + '你会收到当前完整源码、用户在图上点选的元素标签（选择器 / HTML 摘要 / 可见文本 / 位置）和修改要求。'
    + '硬性规则：① 先按选择器与 HTML 摘要精确定位目标组件，不要靠位置猜、不要改到别的元素；'
    + '② 只改与要求相关的部分，其余结构、样式、脚本与 __PM_INLINE_*__ 资源占位符原样保留；'
    + '③ 必须输出完整、可独立运行的 HTML 页面（从 <!DOCTYPE html> 到 </html>），整页包在一个 ```html 代码块里；'
    + '④ 可在代码块前写 1 句不超过 60 字的改动概括，代码块内不要输出 diff、省略号或占位符——不能被截断；'
    + '⑤ 不要引入任何外部 CDN 资源，公式与图表继续用页面现有机制。';
}

async function _vizPhiSubmit(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) {
    if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('在可视化助手里提问');
    return;
  }
  const text = mount.input ? String(mount.input.value || '').trim() : '';
  if (!text) return;
  if (st.editing && st.editing.threadId === thread.id) {
    await _vizPhiSubmitEdit(mount, st, thread, text);
    return;
  }
  const shots = st.attachments.slice(0, VIZ_PHI_MAX_SHOTS);
  if (!_vizPhiShotsGuard(st, shots, thread)) return;
  if (mount.input) {
    mount.input.value = '';
    _vizPhiGrowInput(mount.input);
  }
  st.attachments = [];
  const msg = _vizPhiUserMessage(st, text, 'qa', shots);
  _vizPhiPushMessage(st, thread, msg);
  st.sourceHint = '';
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  await _vizPhiRun(st, text, shots, { thread: thread, triggerMsg: msg, chips: msg.chips });
}

// 意图分发：fix → 严格 html 槽改图；qa → agent 槽答疑。截图附件由 run 下传给两条链。
// opts.forceQa（划词追问）：跳过意图规则与分类调用，固定走答疑链——引文里出现
// 「颜色/位置/调整」等词不该把一次提问变成改图指令。
// opts.thread / triggerMsg / chips 固定本次请求所属会话与触发用户消息（后台线程安全）。
async function _vizPhiRun(st, text, shots, opts) {
  if (!st) return;
  const thread = (opts && opts.thread) || _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  if (!_vizPhiShotsGuard(st, shots, thread)) {
    _vizPhiRestoreShots(st, shots);
    return;
  }
  if (st.comparing) {
    const activeMount = _vizPhiActiveOrFirst(st);
    if (activeMount) _vizPhiExitCompare(activeMount, st);
  }
  thread.pending = true;
  thread.abort = (typeof AbortController === 'function') ? new AbortController() : null;
  const runSignal = thread.abort ? thread.abort.signal : undefined;
  const triggerMsg = (opts && opts.triggerMsg) || null;
  const chips = (opts && opts.chips) || (triggerMsg && triggerMsg.chips) || st.chips || [];
  st.sourceHint = '';
  _vizPhiSetPetMode(st, 'working');
  _vizPhiRenderAll(st);
  try {
    let intent = '';
    if (opts && opts.forceQa) intent = 'qa';
    else if (opts && opts.forceFix) intent = 'fix';
    else if (st.mode === 'qa') intent = 'qa';
    else if (st.mode === 'fix') intent = 'fix';
    else intent = vizPhiIntent(text);
    if (!intent) intent = await _vizPhiClassifyIntent(text, runSignal);
    if (runSignal && runSignal.aborted) {
      _vizPhiRestoreShots(st, shots);
      _vizPhiAssistantNotice(st, '（已停止）', 'notice', thread);
      return;
    }
    if (intent === 'fix') {
      await _vizPhiFix(st, text, shots, { thread: thread, triggerMsg: triggerMsg, chips: chips, signal: runSignal });
      return;
    }
    let model = null;
    try { model = (typeof getActiveModelForRole === 'function') ? getActiveModelForRole('agent') : null; } catch (e) { model = null; }
    if (!model) {
      _vizPhiRestoreShots(st, shots);
      _vizPhiAssistantNotice(st, '未配置主模型，请先在模型设置中配置后再问。', 'notice', thread);
      return;
    }
    await _vizPhiAnswer(st, model, text, shots, { thread: thread, triggerMsg: triggerMsg, chips: chips, signal: runSignal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      _vizPhiRestoreShots(st, shots);
      _vizPhiAssistantNotice(st, '（已停止）', 'notice', thread);
    } else {
      _vizPhiRestoreShots(st, shots);
      _vizPhiAssistantNotice(st, '请求失败：' + vizPhiClamp((err && (err.message || err)) || '未知错误', 300), 'error', thread);
      _vizPhiSetPetMode(st, 'error');
    }
  } finally {
    thread.pending = false;
    thread.abort = null;
    thread.updatedAt = Date.now();
    if (st.petMode === 'working') _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    _vizPhiSaveState(st);
    _vizPhiRenderAll(st);
  }
}

// ===== 划词追问（2026-12-16）=====
// viz iframe 划词浮条「追问」→ 问本处常驻可视化 Φ（可视化全屏/预览页；主页面卡片
// 2026-12-16 用户拍板不再提供划词），不再生成主画布追问分支。返回
// 'ok' | 'busy' | 'readonly' | 'unavailable'：
//   - 'unavailable'：助手未就绪（或旧调用方传入卡片作用域），由宿主提示不可用；
//   - 'busy'：这只 Φ 正在回答上一条，不排队不丢弃，由宿主提示稍候。
// 只走答疑链（forceQa），不改图；消息正文就是宿主拼好的「问句 + 【聚焦选段】」。
function _vizPhiAskSelection(iframe, text) {
  const q = String(text || '').trim();
  if (!q) return 'unavailable';
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) {
    if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('在可视化助手里提问');
    return 'readonly';
  }
  const ctx = _vizPhiContextForIframe(iframe);
  if (!ctx || !ctx.vizId) return 'unavailable';
  if (ctx.scope === 'card' && !_vizPhiCardScopeAllowed()) return 'unavailable';
  const st = _vizPhiState(ctx.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return 'busy';
  const mount = _vizPhiEnsureMount(ctx);
  if (!mount) return 'unavailable';
  mount.iframe = iframe;
  const ui = _vizPhiUiSlot(st, ctx.scope);
  if (ui.collapsed) {
    ui.collapsed = false;
    _vizPhiSaveState(st);
    _vizPhiApplyCollapse(mount, ui);
    _vizPhiPlaceMount(mount);
  }
  _vizPhiActiveMount = mount;
  if (st.editing) _vizPhiClearEditing(st);
  const msg = _vizPhiUserMessage(st, q, 'qa', []);
  _vizPhiPushMessage(st, thread, msg);
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  _vizPhiRun(st, q, [], { forceQa: true, thread: thread, triggerMsg: msg, chips: msg.chips }).catch(() => {});
  return 'ok';
}

// 错误卡「帮我修」直通车：等于发一句“修一下这些报错”。
async function _vizPhiAskFix(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending || !st.errors.length) return;
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) {
    if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('让 Φ 修可视化报错');
    return;
  }
  const shots = st.attachments.slice(0, VIZ_PHI_MAX_SHOTS);
  if (!_vizPhiShotsGuard(st, shots, thread)) return;
  st.attachments = [];
  const msg = _vizPhiUserMessage(st, '帮我修一下这些报错', 'fix', shots);
  _vizPhiPushMessage(st, thread, msg);
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  await _vizPhiRun(st, '修一下页面里的运行错误，让页面恢复正常显示与交互。', shots, {
    forceFix: true,
    thread: thread,
    triggerMsg: msg,
    chips: msg.chips,
  });
}

// 内容单级改图：只让模型返回一张新的 <viz-spec> JSON，不重写整页 HTML。
// 严格仍用 html 槽（用户 2026-12-12 拍板，不回落 agent/主模型）。
async function _vizPhiFixSpec(st, specMeta, instruction, shots, opts) {
  const thread = (opts && opts.thread) || _vizPhiActiveThread(st);
  const trigger = (opts && opts.triggerMsg) || _vizPhiLastUserMessage(thread);
  const chips = (opts && opts.chips) || (trigger && trigger.chips) || st.chips || [];
  const beforeSpec = JSON.parse(JSON.stringify(specMeta.spec || {}));
  const beforeRaw = String(specMeta.raw || '');
  let htmlModel = null;
  try { htmlModel = (typeof getActiveModelForRole === 'function') ? getActiveModelForRole('html') : null; } catch (e) { htmlModel = null; }
  if (!htmlModel) {
    _vizPhiRestoreShots(st, shots);
    _vizPhiAssistantNotice(st, '改图严格只用 html 槽模型，但你还没配置它；请到模型设置里给 html 槽选一个模型（不会回落到主模型）。', 'notice', thread);
    _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    return;
  }
  const specJson = JSON.stringify(specMeta.spec || {});
  if (specJson.length > VIZ_PHI_MAX_SPEC) {
    _vizPhiRestoreShots(st, shots);
    _vizPhiAssistantNotice(st, '这张图的内容单太长（' + specJson.length + ' 字符，上限 ' + VIZ_PHI_MAX_SPEC
      + '），没法整体返回；请在卡片里直接改代码，或让我只答疑。', 'notice', thread);
    _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    return;
  }
  const msg = { role: 'assistant', text: '正在改内容单…', kind: 'fix', at: Date.now(), streaming: true };
  _vizPhiPushMessage(st, thread, msg);
  _vizPhiRenderAll(st);
  if (!thread.abort && typeof AbortController === 'function') thread.abort = new AbortController();
  const signal = (opts && opts.signal) || (thread.abort ? thread.abort.signal : undefined);
  const historyOpts = (trigger && trigger.id) ? { beforeMessageId: trigger.id } : {};
  const fixHist = _vizPhiFixHistoryBuild(thread, historyOpts);
  let lastPaint = 0;
  try {
    let parsed = null;
    let lastErrors = [];
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      const retryHint = attempt
        ? '\n\n上一次返回的内容单没有通过校验：' + (lastErrors.length ? lastErrors.join('；') : '不是完整 JSON')
          + '。这次只返回一个 ```json 代码块，内容是完整 JSON 对象，不要输出解释。'
        : '';
      let context = vizPhiBuildSpecFixContext(specMeta.spec, chips, String(instruction || '') + retryHint, specMeta.fieldMap, st.errors, shots);
      if (fixHist.hasFix) {
        context = '（历史对话可能针对改图前的页面；如有不一致，以当前内容单为准。）\n\n' + context;
      }
      const images = vizPhiShotDataUrls(shots);
      const reqMessages = [{ role: 'system', content: _vizPhiSpecSystem() }]
        .concat(fixHist.messages, [{ role: 'user', content: context }]);
      const payload = {
        messages: reqMessages,
        stream: true,
        session_bucket: 'phymathia-viz-phi',
        thinking: (typeof getSlotThinkingForRole === 'function') ? getSlotThinkingForRole('html') : undefined,
      };
      if (images.length) payload.images = images;
      const resp = await proxyChatWithModel(htmlModel, payload, signal);
      const reply = await _vizPhiCollectStream(resp, (partial) => {
        msg.text = '正在改内容单…（已接收 ' + String(partial || '').length + ' 字符）';
        const now = Date.now();
        if (now - lastPaint >= VIZ_PHI_STREAM_PAINT_MS) {
          lastPaint = now;
          _vizPhiUpdateStreaming(st, msg, thread && thread.id);
        }
      }, signal);
      const got = vizPhiExtractSpecReply(reply);
      if (got.ok) parsed = got;
      else lastErrors = got.errors || [];
    }
    if (!parsed) throw new Error('模型没有返回合法内容单');
    const result = await vizPhiApplySpec(st, specMeta, parsed.spec);
    msg.streaming = false;
    if (!result || !result.ok) {
      msg.kind = 'error';
      msg.text = vizPhiWriteBackErrorText(result && result.reason);
      _vizPhiSetPetMode(st, 'error');
      return;
    }
    const preKeys = new Set(st.errorKeys || []);
    const snap = { kind: 'spec', spec: beforeSpec, raw: beforeRaw };
    if (trigger) trigger._before = snap;
    st.redoStack = [];
    _vizPhiPushUndo(st, { kind: 'spec', spec: beforeSpec, raw: beforeRaw, at: Date.now(), msgId: trigger ? trigger.id : '' });
    _vizPhiClearErrors(st, true);
    _vizPhiArmPostFixCheck(st, preKeys, thread);
    const diff = vizPhiDiffStats(JSON.stringify(beforeSpec, null, 2), JSON.stringify(parsed.spec, null, 2));
    msg.kind = 'fix';
    const fixNote = parsed.changes && parsed.changes.length
      ? '（自动校正 ' + parsed.changes.length + ' 处）' : '';
    msg.text = (result.note ? String(result.note) + '\n\n' : '')
      + '已改好内容单' + fixNote + '，参数/标注/文案已更新。' + diff.text
      + ' 颜色、字体、布局请在主题里切换，内容单不管这些。';
    _vizPhiCelebrate(st);
  } catch (err) {
    msg.streaming = false;
    if (err && err.name === 'AbortError') {
      msg.kind = 'notice';
      msg.text = '（已停止）内容单没有写回。';
    } else {
      msg.kind = 'error';
      msg.text = '改内容单失败：' + vizPhiClamp((err && (err.message || err)) || '未知错误', 300);
      _vizPhiSetPetMode(st, 'error');
      _vizPhiRestoreShots(st, shots);
    }
  }
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

// 改图：严格只用 html 槽（用户 2026-12-12 拍板，不回落 agent/主模型）。
async function _vizPhiFix(st, instruction, shots, opts) {
  const thread = (opts && opts.thread) || _vizPhiActiveThread(st);
  const trigger = (opts && opts.triggerMsg) || _vizPhiLastUserMessage(thread);
  const chips = (opts && opts.chips) || (trigger && trigger.chips) || st.chips || [];
  // 第 3 步：模板卡先走内容单级改图。外观级请求不归内容单，直接引导主题切换。
  const specMeta = vizPhiSpecForViz(st.vizId);
  if (specMeta) {
    if (vizPhiLooksAppearanceOnly(instruction)) {
      _vizPhiRestoreShots(st, shots);
      _vizPhiAssistantNotice(st, '颜色、字体、布局由主题统一控制，模板不支持逐图改；请到设置里切换主题。我可以改参数、读数、标注和文案。', 'notice', thread);
      _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
      return;
    }
    await _vizPhiFixSpec(st, specMeta, instruction, shots, { thread: thread, triggerMsg: trigger, chips: chips });
    return;
  }
  let htmlModel = null;
  try { htmlModel = (typeof getActiveModelForRole === 'function') ? getActiveModelForRole('html') : null; } catch (e) { htmlModel = null; }
  if (!htmlModel) {
    _vizPhiRestoreShots(st, shots);
    _vizPhiAssistantNotice(st, '改图严格只用 html 槽模型，但你还没配置它；请到模型设置里给 html 槽选一个模型（不会回落到主模型）。', 'notice', thread);
    _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    return;
  }
  const html = vizPhiHtmlForViz(st.vizId);
  if (!html) {
    _vizPhiRestoreShots(st, shots);
    _vizPhiAssistantNotice(st, '取不到这张可视化的源码（可能来自节点手动改动），这次没法改。', 'notice', thread);
    _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    return;
  }
  const editable = vizPhiPrepareEditableHtml(html);
  if (editable.view.length > VIZ_PHI_MAX_FIX_HTML) {
    _vizPhiRestoreShots(st, shots);
    _vizPhiAssistantNotice(st, '这张图源码太长（' + editable.view.length + ' 字符，上限 ' + VIZ_PHI_MAX_FIX_HTML
      + '），超出改图上限；请在卡片里直接改代码，或让我只答疑。', 'notice', thread);
    _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    return;
  }
  const msg = { role: 'assistant', text: '正在改图…', kind: 'fix', at: Date.now(), streaming: true };
  _vizPhiPushMessage(st, thread, msg);
  _vizPhiRenderAll(st);
  if (!thread.abort && typeof AbortController === 'function') thread.abort = new AbortController();
  const signal = (opts && opts.signal) || (thread.abort ? thread.abort.signal : undefined);
  const historyOpts = (trigger && trigger.id) ? { beforeMessageId: trigger.id } : {};
  const fixHist = _vizPhiFixHistoryBuild(thread, historyOpts);
  const allowRemoveMedia = vizPhiInstructionAllowsRemoveMedia(instruction);
  const images = vizPhiShotDataUrls(shots);
  const htmlThinking = (typeof getSlotThinkingForRole === 'function') ? getSlotThinkingForRole('html') : undefined;
  let lastPaint = 0;

  const callHtmlModel = async (sysPrompt, userCtx, stageLabel) => {
    const finalUser = fixHist.hasFix
      ? ('（历史对话可能针对改图前的页面；如有不一致，以当前页面源码为准。）\n\n' + userCtx)
      : userCtx;
    const payload = {
      messages: [{ role: 'system', content: sysPrompt }].concat(fixHist.messages, [{ role: 'user', content: finalUser }]),
      stream: true,
      session_bucket: 'phymathia-viz-phi',
      thinking: htmlThinking,
    };
    if (images.length) payload.images = images;
    const resp = await proxyChatWithModel(htmlModel, payload, signal);
    return _vizPhiCollectStream(resp, (partial) => {
      msg.text = stageLabel + '（已接收 ' + String(partial || '').length + ' 字符）';
      const now = Date.now();
      if (now - lastPaint >= VIZ_PHI_STREAM_PAINT_MS) {
        lastPaint = now;
        _vizPhiUpdateStreaming(st, msg, thread && thread.id);
      }
    }, signal);
  };

  try {
    let finalHtml = '';
    let modelSummary = '';
    let usedPatch = false;
    let warnNotes = [];
    const preferFull = vizPhiShouldUseFullRewrite(instruction, st.errors, editable.view);

    // 阶段 A：优先局部补丁（SEARCH/REPLACE），失败带提示重试 1 次，仍失败回落整页重写
    if (!preferFull) {
      let patchErr = '';
      for (let attempt = 0; attempt < 2 && !finalHtml; attempt++) {
        const retryHint = attempt
          ? ('\n\n上一次补丁未应用成功：' + patchErr + '。请严格按源码逐行复制 SEARCH 块并补足唯一上下文行。')
          : '';
        const patchCtx = vizPhiBuildPatchContext(editable.view, chips, String(instruction || '') + retryHint, st.errors, shots, editable.tokens.length > 0);
        const reply = await callHtmlModel(_vizPhiPatchSystem(), patchCtx, attempt ? '补丁重试中…' : '正在局部改图…');
        const parsed = vizPhiParseSearchReplaceBlocks(reply);
        if (!parsed.ok) {
          patchErr = parsed.error || '未输出有效补丁块';
          continue;
        }
        const applied = vizPhiApplySearchReplace(editable.view, parsed.blocks);
        if (!applied.ok) {
          patchErr = applied.reason === 'ambiguous'
            ? ('第 ' + (applied.index + 1) + ' 块匹配到 ' + applied.count + ' 处，不唯一')
            : ('第 ' + (applied.index + 1) + ' 块在源码中未找到精确匹配');
          continue;
        }
        const restored = vizPhiRestoreInlineTokens(applied.html, editable.tokens, { prefix: editable.prefix, allowMissing: allowRemoveMedia });
        if (!restored.ok) {
          patchErr = restored.stray.length ? ('存在未还原占位符 ' + restored.stray.join(', ')) : ('遗漏内联资源占位符 ' + restored.missing.join(', '));
          continue;
        }
        const check = vizPhiValidateFixedHtml(html, restored.html, { instruction });
        if (!check.ok) {
          patchErr = check.errors.join('；');
          continue;
        }
        finalHtml = restored.html;
        modelSummary = parsed.summary || '';
        usedPatch = true;
        warnNotes = check.warnings || [];
      }
    }

    // 阶段 B：整页重写（直接进入或补丁回落），最多 2 次
    if (!finalHtml) {
      let lastProblem = '';
      for (let attempt = 0; attempt < 2 && !finalHtml; attempt++) {
        const retryHint = attempt
          ? ('\n\n上一次输出未通过校验：' + (lastProblem || '未返回完整 HTML 页面')
            + '。这次必须从 <!DOCTYPE html> 到 </html> 完整输出在一个 ```html 代码块里，保留原有结构和所有 __PM_INLINE_*__ 占位符。')
          : '';
        const context = vizPhiBuildFixContext(html, chips, String(instruction || '') + retryHint, st.errors, shots, editable);
        const reply = await callHtmlModel(_vizPhiFixSystem(), context, preferFull ? '正在改图…' : '局部补丁未命中，已切整页改图…');
        const candidate = vizPhiExtractFixedHtml(reply);
        if (!candidate) {
          lastProblem = '模型没有返回完整 HTML 页面';
          continue;
        }
        const restored = vizPhiRestoreInlineTokens(candidate, editable.tokens, { prefix: editable.prefix, allowMissing: allowRemoveMedia });
        if (!restored.ok) {
          lastProblem = restored.stray.length ? ('残留占位符 ' + restored.stray.join(', ')) : ('遗漏内联资源占位符 ' + restored.missing.join(', '));
          continue;
        }
        const check = vizPhiValidateFixedHtml(html, restored.html, { instruction });
        if (!check.ok) {
          lastProblem = check.errors.join('；');
          continue;
        }
        // 软警告（长度骤降 >40%）：第 1 次先带提示重试，第 2 次仍通过则放行并附提示
        if (check.warnings.length && attempt === 0) {
          lastProblem = check.warnings.join('；');
          continue;
        }
        finalHtml = restored.html;
        modelSummary = vizPhiExtractFixSummary(reply);
        warnNotes = check.warnings || [];
      }
    }
    if (!finalHtml) throw new Error('模型没有返回通过校验的完整 HTML 页面');
    const result = await vizPhiApplyHtml(st, finalHtml, html);
    msg.streaming = false;
    if (!result || !result.ok) {
      msg.kind = 'error';
      msg.text = vizPhiWriteBackErrorText(result && result.reason);
      if (result && result.pendingLocalHtml) {
        msg._pendingLocalHtml = result.pendingLocalHtml;
        msg.inlineActions = [{ act: 'preview-local-only', label: '仅在本页临时预览' }];
      }
      _vizPhiSetPetMode(st, 'error');
      return;
    }
    const preKeys = new Set(st.errorKeys || []);
    const snap = { kind: 'html', html: html };
    if (trigger) trigger._before = snap;
    st.redoStack = [];
    _vizPhiPushUndo(st, { kind: 'html', html: html, at: Date.now(), msgId: trigger ? trigger.id : '' });
    _vizPhiClearErrors(st, true);
    _vizPhiArmPostFixCheck(st, preKeys, thread);
    const diff = vizPhiDiffStats(html, finalHtml);
    msg.kind = 'fix';
    if (modelSummary) msg.summary = modelSummary;
    const lines = [];
    if (result.note) lines.push(String(result.note));
    const head = (result.target === 'session'
      ? (usedPatch ? '已局部改好，预览已刷新。不满意可以点「撤销」或「对比」。' : '已按你的要求改好，预览已刷新。不满意可以点「撤销」或「对比」。')
      : (usedPatch ? '已局部改好。' : '已按你的要求改好。'));
    lines.push(head + ' ' + diff.text);
    if (modelSummary) lines.push('改动要点：' + modelSummary);
    if (warnNotes.length) lines.push('提示：' + warnNotes.join('；'));
    msg.text = lines.join('\n');
    _vizPhiCelebrate(st);
  } catch (err) {
    msg.streaming = false;
    if (err && err.name === 'AbortError') {
      msg.kind = 'notice';
      msg.text = '（已停止）改图没有写回。';
    } else {
      msg.kind = 'error';
      msg.text = '改图失败：' + vizPhiClamp((err && (err.message || err)) || '未知错误', 300);
      _vizPhiSetPetMode(st, 'error');
      _vizPhiRestoreShots(st, shots);
    }
  }
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

// 撤销上一次修改：从内存栈弹回上一版并写回。
function _vizPhiPushRedo(st, entry) {
  if (!st || !entry) return;
  if (!Array.isArray(st.redoStack)) st.redoStack = [];
  while (st.redoStack.length >= VIZ_PHI_MAX_UNDO) st.redoStack.shift();
  st.redoStack.push(entry);
}

function _vizPhiRenderCompareFrame(mount, rawHtml) {
  const ctx = _vizPhiResolveMount(mount);
  const iframe = (ctx && ctx.iframe) || (mount && mount.iframe) || null;
  if (!iframe) return false;
  try {
    if (typeof window !== 'undefined' && typeof window.vizPhiPreviewTempHtml === 'function') {
      window.vizPhiPreviewTempHtml(rawHtml);
      return true;
    }
    const bridges = vizPhiBridgeScriptsFrom(vizPhiHtmlForViz(mount.vizId));
    const withBridges = bridges ? vizPhiAttachBridges(rawHtml, bridges) : rawHtml;
    iframe.srcdoc = withBridges;
    return true;
  } catch (e) {
    return false;
  }
}

function _vizPhiExitCompare(mount, st) {
  if (!st || !st.comparing) return;
  st.comparing = false;
  const curHtml = vizPhiHtmlForViz(st.vizId);
  if (curHtml && mount) _vizPhiRenderCompareFrame(mount, curHtml);
  _vizPhiRenderAll(st);
}

function _vizPhiToggleCompare(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  if (_vizPhiThreadPending(st)) return;
  if (st.comparing) {
    _vizPhiExitCompare(mount, st);
    return;
  }
  const entry = st.undoStack[st.undoStack.length - 1];
  if (!entry) return;
  let prevHtml = '';
  if (entry.kind === 'spec') {
    try { prevHtml = (typeof vizSpecRenderHtml === 'function') ? vizSpecRenderHtml(entry.spec) : ''; } catch (e) { prevHtml = ''; }
  } else {
    prevHtml = String(entry.html || '');
  }
  if (!prevHtml) return;
  if (_vizPhiRenderCompareFrame(mount, prevHtml)) {
    st.comparing = true;
    _vizPhiRenderAll(st);
  }
}

function _vizPhiHandleInlineAct(mount, act, msgId) {
  if (!mount || !act) return;
  const st = _vizPhiState(mount.vizId);
  if (_vizPhiThreadPending(st)) return;
  if (act === 'undo-last-fix') {
    _vizPhiUndo(mount);
    return;
  }
  if (act === 'auto-fix-new-error') {
    if (st.errors.length) _vizPhiAskFix(mount);
    return;
  }
  if (act === 'preview-local-only') {
    const msg = _vizPhiFindMsgById(st, msgId);
    const html = msg && msg._pendingLocalHtml ? String(msg._pendingLocalHtml) : '';
    if (!html) return;
    if (_vizPhiRenderCompareFrame(mount, html)) {
      if (typeof showToast === 'function') showToast('已仅在本页临时预览（未写回主会话）');
    }
  }
}

async function _vizPhiUndo(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  const entry = st.undoStack[st.undoStack.length - 1];
  if (!entry) return;
  if (st.comparing) st.comparing = false;
  thread.pending = true;
  thread.abort = null;
  _vizPhiSetPetMode(st, 'working');
  _vizPhiRenderAll(st);
  try {
    let result = null;
    let redoEntry = null;
    let undoText = '已撤销上一次修改，页面回到上一版。';
    if (entry.kind === 'spec') {
      const current = vizPhiSpecForViz(st.vizId);
      if (!current) {
        _vizPhiAssistantNotice(st, '撤销没写回去：当前页面找不到对应的内容单。', 'error', thread);
        _vizPhiSetPetMode(st, 'error');
        return;
      }
      redoEntry = { kind: 'spec', spec: JSON.parse(JSON.stringify(current.spec || {})), raw: String(current.raw || ''), at: Date.now() };
      result = await vizPhiApplySpec(st, current, entry.spec);
      undoText = '已撤销上一次内容单修改，参数/标注/文案回到上一版。';
    } else {
      const currentHtml = vizPhiHtmlForViz(st.vizId);
      redoEntry = { kind: 'html', html: currentHtml, at: Date.now() };
      result = await vizPhiApplyHtml(st, entry.html, currentHtml);
    }
    if (result && result.ok) {
      st.undoStack.pop();
      if (redoEntry) _vizPhiPushRedo(st, redoEntry);
      if (entry.msgId) _vizPhiClearBeforeById(st, entry.msgId);
      _vizPhiClearErrors(st, true);
      _vizPhiAssistantNotice(st, undoText, 'notice', thread);
      _vizPhiCelebrate(st);
    } else {
      _vizPhiAssistantNotice(st, '撤销没写回去：' + vizPhiWriteBackErrorText(result && result.reason), 'error', thread);
      _vizPhiSetPetMode(st, 'error');
    }
  } finally {
    thread.pending = false;
    thread.abort = null;
    if (st.petMode === 'working') _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    _vizPhiSaveState(st);
    _vizPhiRenderAll(st);
  }
}

async function _vizPhiRedo(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  if (!Array.isArray(st.redoStack) || !st.redoStack.length) return;
  const entry = st.redoStack[st.redoStack.length - 1];
  if (!entry) return;
  if (st.comparing) st.comparing = false;
  thread.pending = true;
  thread.abort = null;
  _vizPhiSetPetMode(st, 'working');
  _vizPhiRenderAll(st);
  try {
    let result = null;
    let undoEntry = null;
    let redoText = '已重做修改，页面恢复到改后版本。';
    if (entry.kind === 'spec') {
      const current = vizPhiSpecForViz(st.vizId);
      if (!current) {
        _vizPhiAssistantNotice(st, '重做没写回去：当前页面找不到对应的内容单。', 'error', thread);
        _vizPhiSetPetMode(st, 'error');
        return;
      }
      undoEntry = { kind: 'spec', spec: JSON.parse(JSON.stringify(current.spec || {})), raw: String(current.raw || ''), at: Date.now() };
      result = await vizPhiApplySpec(st, current, entry.spec);
      redoText = '已重做内容单修改。';
    } else {
      const currentHtml = vizPhiHtmlForViz(st.vizId);
      undoEntry = { kind: 'html', html: currentHtml, at: Date.now() };
      result = await vizPhiApplyHtml(st, entry.html, currentHtml);
    }
    if (result && result.ok) {
      st.redoStack.pop();
      if (undoEntry) _vizPhiPushUndo(st, undoEntry);
      _vizPhiClearErrors(st, true);
      _vizPhiAssistantNotice(st, redoText, 'notice', thread);
      _vizPhiCelebrate(st);
    } else {
      _vizPhiAssistantNotice(st, '重做没写回去：' + vizPhiWriteBackErrorText(result && result.reason), 'error', thread);
      _vizPhiSetPetMode(st, 'error');
    }
  } finally {
    thread.pending = false;
    thread.abort = null;
    if (st.petMode === 'working') _vizPhiSetPetMode(st, st.errors.length ? 'error' : 'idle');
    _vizPhiSaveState(st);
    _vizPhiRenderAll(st);
  }
}

async function _vizPhiAnswer(st, model, question, shots, opts) {
  const thread = (opts && opts.thread) || _vizPhiActiveThread(st);
  const trigger = (opts && opts.triggerMsg) || _vizPhiLastUserMessage(thread);
  const chips = (opts && opts.chips) || (trigger && trigger.chips) || st.chips || [];
  const html = vizPhiHtmlForViz(st.vizId);
  const specMeta = vizPhiSpecForViz(st.vizId);
  let context = '';
  let truncated = false;
  if (specMeta) {
    // 模板卡：只发内容单 JSON + 字段映射，不发模板样式表/运行脚本（2026-12-16）。
    context = vizPhiBuildSpecQaContext(specMeta.spec, specMeta.fieldMap, chips, question, shots);
  } else {
    const built = _vizPhiBuildQaContext(html, chips, question, shots);
    context = built.context;
    truncated = built.truncated;
  }
  st.sourceHint = truncated ? '源码过长已省略部分，建议点选元素或截图' : '';
  const historyOpts = (trigger && trigger.id) ? { beforeMessageId: trigger.id } : {};
  const history = _vizPhiHistoryBuild(thread, historyOpts);
  if (history.hasFix) {
    context = '（历史问答可能针对改图前的页面；如有不一致，以当前页面源码/内容单为准。）\n\n' + context;
  }
  if (!thread.abort && typeof AbortController === 'function') thread.abort = new AbortController();
  const signal = (opts && opts.signal) || (thread.abort ? thread.abort.signal : undefined);
  const msg = { role: 'assistant', text: '', kind: 'qa', at: Date.now(), streaming: true };
  _vizPhiPushMessage(st, thread, msg);
  _vizPhiRenderAll(st);
  let lastPaint = 0;
  try {
    const reqMessages = [{ role: 'system', content: _vizPhiQaSystem() }]
      .concat(history.messages, [{ role: 'user', content: context }]);
    const resp = await proxyChatWithModel(model, (() => {
      const payload = {
        messages: reqMessages,
        stream: true,
        session_bucket: 'phymathia-viz-phi',
        thinking: (typeof getSlotThinkingForRole === 'function') ? getSlotThinkingForRole('agent') : undefined,
      };
      const images = vizPhiShotDataUrls(shots);
      if (images.length) payload.images = images;
      return payload;
    })(), signal);
    const reply = await _vizPhiCollectStream(resp, (partial) => {
      msg.text = partial;
      const now = Date.now();
      if (now - lastPaint >= VIZ_PHI_STREAM_PAINT_MS) {
        lastPaint = now;
        _vizPhiUpdateStreaming(st, msg, thread && thread.id);
      }
    }, signal);
    msg.text = String(reply || '').trim() || '（模型没有返回内容）';
    msg.streaming = false;
    _vizPhiCelebrate(st);
  } catch (err) {
    msg.streaming = false;
    if (err && err.name === 'AbortError') {
      msg.text = (msg.text || '') + '\n\n（已停止）';
    } else {
      msg.kind = 'error';
      msg.text = '回答失败：' + vizPhiClamp((err && (err.message || err)) || '未知错误', 300);
      _vizPhiSetPetMode(st, 'error');
      _vizPhiRestoreShots(st, shots);
    }
  }
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiStop() {
  if (!_vizPhiActiveMount) return;
  const st = _vizPhiState(_vizPhiActiveMount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (thread && thread.abort) {
    try { thread.abort.abort(); } catch (e) { /* 已结束 */ }
  }
}

// ===== 全屏进出钩子（render.js 调用） =====
function vizPhiFullscreenOpened() {
  _vizPhiScheduleSync();
}

// 兼容旧调用点（render.js 关闭全屏时）：停掉点选，随后由同步扫描卸载全屏挂载。
function vizPhiClosePanel() {
  _vizPhiMounts.forEach((mount) => {
    if (mount.scope !== 'fullscreen') return;
    const st = _vizPhiState(mount.vizId);
    if (st.selectOn) _vizPhiStopPick(st, true);
  });
}

// ===== 初始化 =====
function _vizPhiInit() {
  if (_vizPhiInitDone) return;
  _vizPhiInitDone = true;
  _vizPhiObserve();
  vizPhiSyncMounts();
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', _vizPhiSchedulePlace);
    window.addEventListener('scroll', _vizPhiSchedulePlace, true);
    window.addEventListener('focus', _vizPhiSchedulePlace);
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    // 面板/会话切换只改 class/style、不触发 childList：点一下或切回标签页时重排，
    // 让之前因 rect=0 被 visibility:hidden 的常驻 Φ 有机会重新出现。
    document.addEventListener('click', _vizPhiSchedulePlace, true);
    document.addEventListener('visibilitychange', _vizPhiSchedulePlace);
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      let stopped = false;
      _vizPhiMounts.forEach((mount) => {
        const st = _vizPhiState(mount.vizId);
        if (!st.selectOn) return;
        _vizPhiStopPick(st, true);
        stopped = true;
      });
      if (stopped) ev.preventDefault();
    }, true);
  }
  _vizPhiSchedulePlace();
}

if (typeof document !== 'undefined' && document.addEventListener) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _vizPhiInit);
  else setTimeout(_vizPhiInit, 0);
}

// 显式挂 window：render.js 的能力探测与 preview 入口都按 window.* 取。
window.vizPhiSyncMounts = vizPhiSyncMounts;
window.vizPhiMountWithin = vizPhiMountWithin;
window.vizPhiFullscreenOpened = vizPhiFullscreenOpened;
window.vizPhiClosePanel = vizPhiClosePanel;
window.vizPhiAskSelection = _vizPhiAskSelection;

// 2026-12-14：新窗口单实例复用会在这个窗口里换一张可视化。Φ 的会话/元素标签按
// vizId 存（预览页恒为 viz_preview），换图后旧选择器不再属于新页面——清状态、
// 停掉在途请求、重建常驻形象，别让旧对话/标签挂到新图上。
// 2026-12-16：保留旧语义（无选项时清存储）；换图默认改走 vizPhiSwitchViz（不清存储）。
window.vizPhiResetViz = function (vizId) {
  const id = String(vizId || '');
  if (!id) return;
  const st = _vizPhiStates.get(id);
  if (st) {
    (st.threads || []).forEach((t) => {
      try { if (t && t.abort) t.abort.abort(); } catch (e) { /* 已结束 */ }
    });
  }
  const convKey = (st && st.convKey) || _vizPhiConvKeyFor(id);
  _vizPhiStates.delete(id);
  _vizPhiConvOverrides.delete(id);
  try { localStorage.removeItem(vizPhiStorageKey(convKey)); } catch (e) { /* 只读/配额 */ }
  _vizPhiMountsOf(id).forEach((mount) => _vizPhiDestroyMount(mount));
  vizPhiSyncMounts();
};

// 2026-12-16：预览页/新标签页换图：中止在途请求 → 销毁旧挂载 → 删内存 state
// （不删 localStorage）→ 按新 convKey 重新读会话并重建挂载；旧图会话留在
// phymathia_viz_phi_<旧 convKey>，切回原图自动读回。
window.vizPhiSwitchViz = function (vizId, opts) {
  const id = String(vizId || '');
  if (!id) return;
  const prev = _vizPhiStates.get(id);
  if (prev) {
    (prev.threads || []).forEach((t) => {
      try { if (t && t.abort) t.abort.abort(); } catch (e) { /* 已结束 */ }
    });
  }
  const nextConvKey = (opts && typeof opts.convKey === 'string') ? opts.convKey : '';
  if (nextConvKey) _vizPhiConvOverrides.set(id, nextConvKey);
  else _vizPhiConvOverrides.delete(id);
  _vizPhiStates.delete(id);
  _vizPhiMountsOf(id).forEach((mount) => _vizPhiDestroyMount(mount));
  vizPhiSyncMounts();
};
