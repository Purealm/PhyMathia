// @ts-check
// 上下文预览弹窗（A-3 / T291 / Q5-P）：POST /api/context/preview 调后端同一 build_package，
// 全部 DOM 用 textContent 赋值，不走 innerHTML；纯预览不触发写盘、不烧模型、不刷 lastUsedAt。
let _ctxPreviewOverlay = null;

function closeContextPreviewModal() {
  if (_ctxPreviewOverlay && _ctxPreviewOverlay.parentNode) {
    _ctxPreviewOverlay.parentNode.removeChild(_ctxPreviewOverlay);
  }
  _ctxPreviewOverlay = null;
}

function _ctxPreviewCandidateNodes() {
  const sid = (typeof getCurrentSessionId === 'function' ? getCurrentSessionId() : '') || '';
  if (!sid || typeof getGraphState !== 'function') return { sid, nodes: [] };
  let state = null;
  try { state = getGraphState(sid); } catch (e) { state = null; }
  const list = (state && Array.isArray(state.customNodes)) ? state.customNodes : [];
  const kinds = ['module', 'direct', 'blank', 'summary', 'relation'];
  const nodes = list.filter(n => n && n.id && kinds.indexOf(n.kind) >= 0);
  return { sid, nodes };
}

async function runContextPreviewInModal() {
  if (!_ctxPreviewOverlay) return;
  const sel = _ctxPreviewOverlay.querySelector('#contextPreviewNodeSelect');
  const statusEl = _ctxPreviewOverlay.querySelector('#contextPreviewStatus');
  const bodyEl = _ctxPreviewOverlay.querySelector('#contextPreviewBody');
  const canvasId = _ctxPreviewOverlay.getAttribute('data-canvas-id') || '';
  const nodeId = sel && sel.value ? String(sel.value) : '';
  if (!canvasId || !nodeId) {
    if (statusEl) statusEl.textContent = '当前画布暂无模块/直接回答等生成卡，先建一张再预览';
    if (bodyEl) bodyEl.textContent = '';
    return;
  }
  if (statusEl) statusEl.textContent = '正在调用后端统一打包台…';
  try {
    const resp = await fetch('/api/context/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contract_version: 2,
        task_kind: 'card_generate',
        canvas_id: canvasId,
        node_id: nodeId,
        level: typeof getCurrentLevelValue === 'function' ? getCurrentLevelValue() : 'university',
        style: typeof getCurrentStyleValue === 'function' ? getCurrentStyleValue() : 'default',
        custom_style: typeof getCurrentCustomStyleValue === 'function' ? getCurrentCustomStyleValue() : '',
        use_prior_knowledge: !(typeof independentAnswerEnabled === 'function' && independentAnswerEnabled()),
        use_profile: true,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      if (statusEl) statusEl.textContent = '预览失败（HTTP ' + resp.status + '）';
      if (bodyEl) bodyEl.textContent = typeof data.detail === 'string' ? data.detail : JSON.stringify(data, null, 2);
      return;
    }
    if (statusEl) {
      statusEl.textContent = '消息 ' + data.count + ' 条 · 约 ' + data.est_tokens + '/' + data.budget_tokens
        + ' tokens' + (data.over_budget ? '（超预算，已按规则整段裁剪）' : '') + ' · 零模型/零写盘';
    }
    const lines = [];
    (data.messages || []).forEach((m, i) => {
      lines.push('===== [' + (i + 1) + '] ' + String(m.role || '').toUpperCase() + ' =====');
      const c = m.content;
      lines.push(typeof c === 'string' ? c : JSON.stringify(c, null, 2));
      lines.push('');
    });
    lines.push('===== MANIFEST =====');
    lines.push(JSON.stringify(data.manifest || {}, null, 2));
    if (bodyEl) bodyEl.textContent = lines.join('\n');
  } catch (err) {
    if (statusEl) statusEl.textContent = '预览请求异常';
    if (bodyEl) bodyEl.textContent = String((err && err.message) || err || '');
  }
}

function openContextPreviewModal() {
  closeContextPreviewModal();
  const { sid, nodes } = _ctxPreviewCandidateNodes();
  const overlay = document.createElement('div');
  overlay.className = 'graph-network-modal-overlay';
  overlay.setAttribute('data-canvas-id', sid || '');
  const dialog = document.createElement('div');
  dialog.className = 'graph-network-modal aurora-glass aurora-glass--dialog';

  const head = document.createElement('div');
  head.className = 'graph-network-modal-head';
  const title = document.createElement('span');
  title.textContent = '上下文预览（与实发同一打包台）';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.title = '关闭';
  closeBtn.textContent = '×';
  closeBtn.onclick = closeContextPreviewModal;
  head.appendChild(title);
  head.appendChild(closeBtn);

  const info = document.createElement('div');
  info.className = 'graph-link-edge-info';
  let accText = 'default';
  try {
    const acc = typeof phyCurrentAccountId === 'function' ? phyCurrentAccountId() : '';
    if (acc) accText = String(acc);
  } catch (e) {}
  info.textContent = '当前账号：' + accText + '（预览不记画像使用时间、不发模型）';

  const label = document.createElement('label');
  label.textContent = '选择目标卡片';
  const select = document.createElement('select');
  select.id = 'contextPreviewNodeSelect';
  nodes.forEach(n => {
    const opt = document.createElement('option');
    opt.value = String(n.id);
    const lbl = String(n.label || n.title || n.moduleKey || n.kind || n.id);
    opt.textContent = lbl.slice(0, 40);
    select.appendChild(opt);
  });

  const actions = document.createElement('div');
  actions.className = 'graph-network-modal-actions';
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'graph-network-modal-save';
  runBtn.textContent = '刷新预览';
  runBtn.onclick = runContextPreviewInModal;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = '关闭';
  cancelBtn.onclick = closeContextPreviewModal;
  actions.appendChild(runBtn);
  actions.appendChild(cancelBtn);

  const status = document.createElement('div');
  status.id = 'contextPreviewStatus';
  status.className = 'graph-link-curve-hint';
  const body = document.createElement('pre');
  body.id = 'contextPreviewBody';
  body.style.maxHeight = '50vh';
  body.style.overflow = 'auto';
  body.style.whiteSpace = 'pre-wrap';
  body.style.userSelect = 'text';

  dialog.appendChild(head);
  dialog.appendChild(info);
  dialog.appendChild(label);
  dialog.appendChild(select);
  dialog.appendChild(status);
  dialog.appendChild(body);
  dialog.appendChild(actions);
  overlay.appendChild(dialog);
  overlay.addEventListener('pointerdown', event => {
    if (event.target === overlay) closeContextPreviewModal();
  });
  document.body.appendChild(overlay);
  _ctxPreviewOverlay = overlay;
  runContextPreviewInModal();
}

if (typeof window !== 'undefined') {
  window.openContextPreviewModal = openContextPreviewModal;
  window.closeContextPreviewModal = closeContextPreviewModal;
  window.runContextPreviewInModal = runContextPreviewInModal;
}
