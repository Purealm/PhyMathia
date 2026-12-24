// @ts-check
// 拆自 viz-phi.js（常驻 Photon 形象、场景解析、助手 DOM、定位吸附、面板渲染与元素选择）
// ===== 常驻 Photon 形象（复用 phi-pet.js 的同一份 SVG/动画） =====
function _vizPhiPetHtml() {
  let html = '';
  try {
    if (typeof window !== 'undefined' && (/** @type {any} */ (window)).PhiPet && typeof (/** @type {any} */ (window)).PhiPet.html === 'function') {
      html = (/** @type {any} */ (window)).PhiPet.html();
    }
  } catch (e) { html = ''; }
  if (typeof html !== 'string' || !html) {
    html = '<div class="phi-pet" data-phi-pet data-phi-mode="idle"><div class="phi-character">Φ</div></div>';
  }
  return html;
}

function _vizPhiSetPetMode(st, mode) {
  if (!st) return;
  const next = ['idle', 'working', 'celebrate', 'error'].indexOf(mode) >= 0 ? mode : 'idle';
  st.petMode = next;
  _vizPhiMountsOf(st.vizId).forEach((mount) => {
    if (!mount.petEl) return;
    try {
      if (typeof window !== 'undefined' && (/** @type {any} */ (window)).PhiPet && typeof (/** @type {any} */ (window)).PhiPet.setMode === 'function') {
        (/** @type {any} */ (window)).PhiPet.setMode(mount.petEl, next);
      }
    } catch (e) { /* 形象降级：面板照常工作 */ }
  });
}

function _vizPhiCelebrate(st) {
  if (!st) return;
  window.clearTimeout(st.celebrateTimer);
  _vizPhiSetPetMode(st, 'celebrate');
  st.celebrateTimer = window.setTimeout(() => {
    st.celebrateTimer = 0;
    if (!_vizPhiThreadPending(st)) _vizPhiSetPetMode(st, 'idle');
  }, 1500);
}

// ===== 场景解析：卡片 / 节点全屏 / 可视化全屏 =====
function _vizPhiFindAnchor(vizId, scope) {
  const id = String(vizId || '');
  if (!id || typeof document === 'undefined' || !document.querySelectorAll) return null;
  if (scope === 'fullscreen') {
    const overlay = document.getElementById('vizFullscreenOverlay');
    if (!overlay || !overlay.classList.contains('active')) return null;
    const current = overlay.dataset ? String(overlay.dataset.vizId || '') : '';
    if (current && current !== id) return null;
    const iframe = document.getElementById('vizFullscreenIframe');
    return { vizId: id, scope: 'fullscreen', card: null, iframe, rectEl: iframe || overlay };
  }
  const root = scope === 'nodefs' ? document.querySelector('.graph-node-fs-overlay') : document;
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  const cards = root.querySelectorAll('.viz-card');
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (card.id !== id) continue;
    const inNodeFs = !!(card.closest && card.closest('.graph-node-fs-overlay'));
    const inFullscreen = !!(card.closest && card.closest('#vizFullscreenOverlay'));
    if (scope === 'nodefs' && !inNodeFs) continue;
    if (scope === 'card' && (inNodeFs || inFullscreen)) continue;
    return { vizId: id, scope, card, iframe: card.querySelector('.viz-iframe'), rectEl: card };
  }
  return null;
}

function _vizPhiContextForIframe(iframe) {
  if (!iframe) return null;
  if (iframe.id === 'vizFullscreenIframe') {
    const overlay = document.getElementById('vizFullscreenOverlay');
    const vizId = overlay && overlay.dataset ? String(overlay.dataset.vizId || '') : '';
    if (!vizId) return null;
    return { vizId, scope: 'fullscreen', card: null, iframe, rectEl: iframe };
  }
  const card = iframe.closest ? iframe.closest('.viz-card') : null;
  if (!card) return null;
  const scope = (card.closest && card.closest('.graph-node-fs-overlay')) ? 'nodefs' : 'card';
  return { vizId: card.id, scope, card, iframe, rectEl: card };
}

function _vizPhiIframeForSource(source) {
  if (!source || typeof document === 'undefined') return null;
  const frames = document.querySelectorAll('.viz-iframe, #vizFullscreenIframe');
  for (let i = 0; i < frames.length; i++) {
    const iframe = /** @type {HTMLIFrameElement} */ (frames[i]);
    try { if (iframe.contentWindow === source) return iframe; } catch (e) { /* 跨源比较恒假，忽略 */ }
  }
  return null;
}

function _vizPhiMountsOf(vizId) {
  const out = [];
  _vizPhiMounts.forEach((mount) => {
    if (mount.vizId === String(vizId || '')) out.push(mount);
  });
  return out;
}

function _vizPhiFindMountByIframe(iframe) {
  if (!iframe) return null;
  let found = null;
  _vizPhiMounts.forEach((mount) => {
    if (found) return;
    if (mount.iframe === iframe) { found = mount; return; }
    const resolved = _vizPhiResolveMount(mount);
    if (resolved && resolved.iframe === iframe) found = mount;
  });
  return found;
}

function _vizPhiResolveMount(mount) {
  if (!mount) return null;
  if (mount.scope === 'fullscreen') {
    const overlay = document.getElementById('vizFullscreenOverlay');
    if (!overlay || !overlay.classList.contains('active')) return null;
    const current = overlay.dataset ? String(overlay.dataset.vizId || '') : '';
    if (current && current !== mount.vizId) return null;
    const iframe = document.getElementById('vizFullscreenIframe');
    if (!iframe) return null;
    return { vizId: mount.vizId, scope: 'fullscreen', card: null, iframe, rectEl: iframe };
  }
  let ctx = null;
  if (mount.card && mount.card.isConnected && mount.card.id === mount.vizId) {
    const inNodeFs = !!(mount.card.closest && mount.card.closest('.graph-node-fs-overlay'));
    const inFullscreen = !!(mount.card.closest && mount.card.closest('#vizFullscreenOverlay'));
    if (mount.scope === 'nodefs' ? inNodeFs : (!inNodeFs && !inFullscreen)) {
      const iframe = mount.card.querySelector('.viz-iframe');
      if (iframe) ctx = { vizId: mount.vizId, scope: mount.scope, card: mount.card, iframe, rectEl: mount.card };
    }
  }
  if (!ctx) ctx = _vizPhiFindAnchor(mount.vizId, mount.scope);
  if (ctx) {
    mount.card = ctx.card || null;
    mount.iframe = ctx.iframe || null;
    mount.rectEl = ctx.rectEl || null;
  }
  return ctx;
}

function _vizPhiPostMount(mount, cmd) {
  const ctx = _vizPhiResolveMount(mount);
  if (!ctx || !ctx.iframe) return false;
  try {
    // 视口懒加载的壳：发指令前先强制挂载，避免面板开着却没法选元素
    if (ctx.iframe.hasAttribute('data-viz-id') && typeof _vizMountSrcdoc === 'function') _vizMountSrcdoc(ctx.iframe);
  } catch (e) { /* 静态兜底 */ }
  try {
    ctx.iframe.contentWindow.postMessage(Object.assign({ type: VIZ_PHI_CMD_TYPE }, cmd), '*');
    return true;
  } catch (e) { return false; }
}

// 2026-12-16：带 reqId 的请求/响应等待表（长截图驱动滚动、刷新冻结画面用）。
// 桥回传若带 reqId，在 _vizPhiOnMessage 最前头兑付，不再走普通 shot 流程。
const _vizPhiReqWaiters = new Map();
let _vizPhiReqSeq = 0;
function _vizPhiSettleWaiter(reqId, ok, payload) {
  const w = _vizPhiReqWaiters.get(reqId);
  if (!w) return false;
  window.clearTimeout(w.timer);
  _vizPhiReqWaiters.delete(reqId);
  if (ok) w.resolve(payload);
  else w.reject(payload instanceof Error ? payload : new Error(String(payload || '操作失败')));
  return true;
}
function _vizPhiReqBridgeIframe(iframe, cmd, timeoutMs) {
  return new Promise((resolve, reject) => {
    let win = null;
    try { win = iframe && iframe.contentWindow; } catch (e) { win = null; }
    if (!win) { reject(new Error('可视化还没加载好')); return; }
    const reqId = 'r' + (++_vizPhiReqSeq) + '_' + Date.now().toString(36);
    const timer = window.setTimeout(() => {
      if (_vizPhiReqWaiters.has(reqId)) _vizPhiSettleWaiter(reqId, false, new Error('操作超时'));
    }, timeoutMs > 0 ? timeoutMs : 20000);
    _vizPhiReqWaiters.set(reqId, { iframe, timer, resolve, reject });
    try {
      win.postMessage(Object.assign({ type: VIZ_PHI_CMD_TYPE, reqId }, cmd), '*');
    } catch (e) {
      _vizPhiSettleWaiter(reqId, false, new Error('无法发送指令'));
    }
  });
}
function _vizPhiReqMount(mount, cmd, timeoutMs) {
  const ctx = _vizPhiResolveMount(mount);
  const iframe = (ctx && ctx.iframe) || (mount && mount.iframe) || null;
  if (!iframe) return Promise.reject(new Error('可视化还没加载好'));
  try {
    if (iframe.hasAttribute('data-viz-id') && typeof _vizMountSrcdoc === 'function') _vizMountSrcdoc(iframe);
  } catch (e) { /* 静态兜底 */ }
  return _vizPhiReqBridgeIframe(iframe, cmd, timeoutMs);
}

// ===== 常驻助手 DOM =====
function _vizPhiCreateMount(st, anchor) {
  const root = document.createElement('div');
  root.className = 'viz-phi-assist';
  root.dataset.vizId = st.vizId;
  root.dataset.scope = anchor.scope;
  root.innerHTML = ''
    + '<div class="viz-phi-pet" data-viz-phi-pet title="Φ 可视化助手">'
    + _vizPhiPetHtml()
    + '</div>'
    // 磨砂玻璃档：对话窗是密集表单/长文本载体，必须用 --dialog（底更实）；
    // 此前这里没挂 aurora-glass 类，面板整个是透明 div，真机上文字直接压在
    // 可视化上读不清。
    + '<div class="viz-phi-panel aurora-glass aurora-glass--dialog" role="dialog" aria-label="Φ 可视化助手">'
    + '<div class="viz-phi-head" data-viz-phi-drag>'
    + '<div class="viz-phi-head-main"><span class="viz-phi-mark" aria-hidden="true">Φ</span><span class="viz-phi-title">可视化助手</span></div>'
    + '<div class="viz-phi-head-btns">'
    + '<button type="button" class="viz-phi-sessions" title="会话" aria-label="会话">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.history) || '☰') + '</button>'
    + '<button type="button" class="viz-phi-new" title="新会话" aria-label="新会话">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.plus) || '+') + '</button>'
    + '<button type="button" class="viz-phi-fold" title="折叠" aria-label="折叠">–</button>'
    + '</div>'
    + '</div>'
    + '<div class="viz-phi-error" hidden>'
    + '<span class="viz-phi-error-text"></span>'
    + '<button type="button" class="viz-phi-error-fix">帮我修</button>'
    + '<button type="button" class="viz-phi-error-toggle">详情</button>'
    + '</div>'
    + '<div class="viz-phi-error-list" hidden></div>'
    + '<div class="viz-phi-msgs" aria-live="polite"></div>'
    + '<div class="viz-phi-thread-list" hidden></div>'
    + '<div class="viz-phi-chips" hidden></div>'
    + '<div class="viz-phi-shots" hidden></div>'
    + '<div class="viz-phi-edit-bar" hidden><span class="viz-phi-edit-text"></span><button type="button" class="viz-phi-edit-cancel">取消</button></div>'
    + '<div class="viz-phi-source-hint" hidden></div>'
    + '<div class="viz-phi-compose">'
    + '<textarea class="viz-phi-input" rows="1" placeholder="提问或修改"></textarea>'
    + '<div class="viz-phi-actions">'
    + '<button type="button" class="viz-phi-mode-btn" title="切换模式" aria-label="切换模式">自动</button>'
    + '<button type="button" class="viz-phi-pick" title="选择元素" aria-label="选择元素">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.pointer) || '◎') + '</button>'
    + '<button type="button" class="viz-phi-shot" title="截图" aria-label="截图">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.camera) || '▣') + '</button>'
    + '<button type="button" class="viz-phi-undo" hidden title="撤销" aria-label="撤销">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.undo) || '↶') + '</button>'
    + '<button type="button" class="viz-phi-redo" hidden title="重做" aria-label="重做">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.redo) || '↷') + '</button>'
    + '<button type="button" class="viz-phi-compare" hidden title="对比上一版" aria-label="对比上一版">对比</button>'
    + '<button type="button" class="viz-phi-stop" hidden title="停止" aria-label="停止">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.stop) || '■') + '</button>'
    + '<button type="button" class="viz-phi-send" title="发送" aria-label="发送">' + ((typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.send) || '➤') + '</button>'
    + '</div>'
    + '</div>'
    + '</div>';
  document.body.appendChild(root);

  const mount = {
    vizId: st.vizId,
    scope: anchor.scope,
    key: _vizPhiScopeKey(st.vizId, anchor.scope),
    root,
    card: anchor.card || null,
    iframe: anchor.iframe || null,
    rectEl: anchor.rectEl || null,
    petWrap: root.querySelector('.viz-phi-pet'),
    petEl: root.querySelector('[data-phi-pet]'),
    window: root.querySelector('.viz-phi-panel'),
    msgs: root.querySelector('.viz-phi-msgs'),
    threadList: root.querySelector('.viz-phi-thread-list'),
    editBar: root.querySelector('.viz-phi-edit-bar'),
    editText: root.querySelector('.viz-phi-edit-text'),
    editCancel: root.querySelector('.viz-phi-edit-cancel'),
    sourceHint: root.querySelector('.viz-phi-source-hint'),
    view: 'chat',
    chips: root.querySelector('.viz-phi-chips'),
    shots: root.querySelector('.viz-phi-shots'),
    errorBanner: root.querySelector('.viz-phi-error'),
    errorText: root.querySelector('.viz-phi-error-text'),
    errorList: root.querySelector('.viz-phi-error-list'),
    input: root.querySelector('.viz-phi-input'),
    send: root.querySelector('.viz-phi-send'),
    stop: root.querySelector('.viz-phi-stop'),
    modeBtn: root.querySelector('.viz-phi-mode-btn'),
    undo: root.querySelector('.viz-phi-undo'),
    redo: root.querySelector('.viz-phi-redo'),
    compareBtn: root.querySelector('.viz-phi-compare'),
    pick: root.querySelector('.viz-phi-pick'),
    shotBtn: root.querySelector('.viz-phi-shot'),
    errorFix: root.querySelector('.viz-phi-error-fix'),
    fold: root.querySelector('.viz-phi-fold'),
    petDestroy: null,
    pos: null,
    snapTimer: 0,
    panelObserver: null,
    suppressClick: false,
  };

  // 对话窗高度随消息增长：长高时重算贴边位置（只挪窗，不挪 Φ），
  // 否则右下角往上开的窗口会一直按初始高度定位，内容一多就压到 Φ 上。
  if (typeof ResizeObserver === 'function' && mount.window) {
    try {
      mount.panelObserver = new ResizeObserver(() => {
        if (!mount.root || !mount.root.isConnected) return;
        const liveUi = _vizPhiUiSlot(_vizPhiState(mount.vizId), mount.scope);
        if (liveUi.collapsed) return;
        const pet = mount.pos || _vizPhiMountPos(mount);
        if (pet) _vizPhiApplyPanelPos(mount, pet, false);
      });
      mount.panelObserver.observe(mount.window);
    } catch (e) { /* 旧环境：长高不追位 */ }
  }

  if (mount.petEl && typeof window !== 'undefined' && (/** @type {any} */ (window)).PhiPet && typeof (/** @type {any} */ (window)).PhiPet.init === 'function') {
    try { mount.petDestroy = (/** @type {any} */ (window)).PhiPet.init(mount.petEl); } catch (e) { /* 形象降级 */ }
  }
  _vizPhiBindMount(mount);
  const ui = _vizPhiUiSlot(st, anchor.scope);
  if (st.petMode && st.petMode !== 'idle') _vizPhiSetPetMode(st, st.petMode);
  _vizPhiRenderMount(mount, st);
  _vizPhiPlaceMount(mount);
  // 折叠状态在渲染后再落，避免首帧把窗口闪一下
  mount.window.classList.toggle('collapsed', !!ui.collapsed);
  root.classList.toggle('is-collapsed', !!ui.collapsed);
  root.classList.toggle('is-expanded', !ui.collapsed);
  _vizPhiPlaceMount(mount);
  if (st.selectOn) _vizPhiPostMount(mount, { op: 'select', on: true });
  return mount;
}

function _vizPhiDestroyMount(mount) {
  if (!mount) return;
  _vizPhiCancelSnapAnim(mount);
  try { if (mount.panelObserver) mount.panelObserver.disconnect(); } catch (e) { /* 已断开 */ }
  try { if (typeof mount.petDestroy === 'function') mount.petDestroy(); } catch (e) { /* 已销毁 */ }
  try { if (mount.root && mount.root.parentNode) mount.root.parentNode.removeChild(mount.root); } catch (e) { /* 已移除 */ }
  _vizPhiMounts.delete(mount.key);
  if (_vizPhiActiveMount === mount) _vizPhiActiveMount = null;
}

function _vizPhiEnsureMount(anchor) {
  if (!anchor || !anchor.vizId) return null;
  // 兜底：桥回传（ready/error/picked）也会走到这里，主页卡片一律不建 mount。
  if (String(anchor.scope || 'card') === 'card' && !_vizPhiCardScopeAllowed()) return null;
  const key = _vizPhiScopeKey(anchor.vizId, anchor.scope);
  let mount = _vizPhiMounts.get(key);
  const st = _vizPhiState(anchor.vizId);
  if (!mount) {
    mount = _vizPhiCreateMount(st, anchor);
    _vizPhiMounts.set(key, mount);
  } else {
    mount.card = anchor.card || null;
    mount.iframe = anchor.iframe || null;
    mount.rectEl = anchor.rectEl || null;
  }
  // 新挂载的助手要继承当前状态（运行错误/工作中/庆祝），不能从 idle 重新开始。
  if (st.petMode && st.petMode !== 'idle') _vizPhiSetPetMode(st, st.petMode);
  return mount;
}

function _vizPhiBindMount(mount) {
  const root = mount.root;
  root.addEventListener('pointerdown', () => { _vizPhiActiveMount = mount; }, true);
  root.addEventListener('focusin', () => { _vizPhiActiveMount = mount; }, true);

  root.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!target || !target.closest) return;
    if (target.closest('.viz-phi-fold')) { _vizPhiToggleCollapse(mount); return; }
    if (target.closest('.viz-phi-sessions')) { _vizPhiToggleThreadList(mount); return; }
    if (target.closest('.viz-phi-new')) { _vizPhiNewThread(mount); return; }
    if (target.closest('.viz-phi-thread-rename-input')) return;
    if (target.closest('.viz-phi-edit-cancel')) { _vizPhiCancelEdit(mount); return; }
    if (target.closest('.viz-phi-send')) { _vizPhiSubmit(mount); return; }
    if (target.closest('.viz-phi-stop')) { _vizPhiStop(); return; }
    if (target.closest('.viz-phi-pick')) { _vizPhiTogglePick(mount); return; }
    if (target.closest('.viz-phi-shot')) { _vizPhiRequestShot(mount); return; }
    if (target.closest('.viz-phi-mode-btn')) { _vizPhiCycleMode(mount); return; }
    if (target.closest('.viz-phi-undo')) { _vizPhiUndo(mount); return; }
    if (target.closest('.viz-phi-redo')) { _vizPhiRedo(mount); return; }
    if (target.closest('.viz-phi-compare')) { _vizPhiToggleCompare(mount); return; }
    const inlineBtn = target.closest('.viz-phi-inline-btn');
    if (inlineBtn) {
      const act = inlineBtn.dataset ? String(inlineBtn.dataset.inlineAct || '') : '';
      const row = inlineBtn.closest('.viz-phi-msg');
      const msgId = row && row.dataset ? String(row.dataset.msgId || '') : '';
      _vizPhiHandleInlineAct(mount, act, msgId);
      return;
    }
    if (target.closest('.viz-phi-error-fix')) { _vizPhiAskFix(mount); return; }
    if (target.closest('.viz-phi-error-toggle')) { _vizPhiToggleErrorList(mount); return; }
    const threadRename = target.closest('.viz-phi-thread-rename');
    if (threadRename) {
      const tid = threadRename.dataset ? String(threadRename.dataset.threadId || '') : '';
      const row = threadRename.closest('.viz-phi-thread-row');
      _vizPhiStartThreadRename(mount, tid || (row && row.dataset ? String(row.dataset.threadId || '') : ''));
      return;
    }
    const threadRenameOk = target.closest('.viz-phi-thread-rename-ok');
    if (threadRenameOk) {
      const row = threadRenameOk.closest('.viz-phi-thread-row');
      const input = row && row.querySelector ? row.querySelector('.viz-phi-thread-rename-input') : null;
      const tid = threadRenameOk.dataset ? String(threadRenameOk.dataset.threadId || '') : '';
      _vizPhiCommitThreadRename(mount, tid || (row && row.dataset ? String(row.dataset.threadId || '') : ''), input ? input.value : '');
      return;
    }
    if (target.closest('.viz-phi-thread-rename-cancel')) {
      _vizPhiCancelThreadRename(mount);
      return;
    }
    const threadDel = target.closest('.viz-phi-thread-del');
    if (threadDel) {
      const tid = threadDel.dataset ? String(threadDel.dataset.threadId || '') : '';
      const row = threadDel.closest('.viz-phi-thread-row');
      _vizPhiDeleteThread(mount, tid || (row && row.dataset ? String(row.dataset.threadId || '') : ''));
      return;
    }
    const threadRow = target.closest('.viz-phi-thread-row');
    if (threadRow) {
      _vizPhiSwitchThread(mount, threadRow.dataset ? String(threadRow.dataset.threadId || '') : '');
      return;
    }
    const msgAct = target.closest('.viz-phi-msg-act');
    if (msgAct) {
      const act = msgAct.dataset ? String(msgAct.dataset.act || '') : '';
      const row = msgAct.closest('.viz-phi-msg');
      const msgId = row && row.dataset ? String(row.dataset.msgId || '') : '';
      _vizPhiHandleMsgAct(mount, act, msgId);
      return;
    }
    const chipMain = target.closest('.viz-phi-chip-main');
    if (chipMain) { _vizPhiHighlightChip(mount, Number(chipMain.dataset.idx)); return; }
    const chipX = target.closest('.viz-phi-chip-x');
    if (chipX) { _vizPhiRemoveChip(mount, Number(chipX.dataset.idx)); return; }
    const thumb = target.closest('.viz-phi-shot-thumb');
    if (thumb) { _vizPhiEditShot(mount, Number(thumb.dataset.idx)); return; }
    const shotX = target.closest('.viz-phi-shot-x');
    if (shotX) { _vizPhiRemoveShot(mount, Number(shotX.dataset.idx)); return; }
  });
  if (mount.input) {
    mount.input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        const st = _vizPhiState(mount.vizId);
        if (st && st.editing) {
          ev.preventDefault();
          _vizPhiCancelEdit(mount);
        }
        return;
      }
      if (ev.key !== 'Enter' || ev.shiftKey) return;
      if (ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      _vizPhiSubmit(mount);
    });
    mount.input.addEventListener('input', () => _vizPhiGrowInput(mount.input));
  }
  _vizPhiBindPetDrag(mount);
  _vizPhiBindHeadDrag(mount);
  // 自动截图失败/被 CSP 挡时的保底路线：直接把截图 Ctrl+V 贴进对话窗（任意位置
  // 都收，粘贴文字不受影响——只认剪贴板里的 image/*）。
  root.addEventListener('paste', (ev) => { _vizPhiPasteShot(mount, ev); });
}

function _vizPhiBindPetDrag(mount) {
  const pet = mount.petWrap;
  if (!pet) return;
  let moved = false;
  pet.addEventListener('pointerdown', (event) => {
    if (event.button != null && event.button !== 0) return;
    event.preventDefault();
    _vizPhiCancelSnapAnim(mount);
    const startX = event.clientX;
    const startY = event.clientY;
    const pos = _vizPhiMountPos(mount);
    const pointerId = event.pointerId;
    moved = false;
    // 指针捕获：拖动会经过可视化 iframe，不捕获的话 pointermove 会被 iframe
    // 吃掉，Φ 拖到画布上就“卡住”不跟手（真机踩到）。捕获后事件仍回这里。
    const capture = () => {
      try { if (pet.setPointerCapture && pointerId != null) pet.setPointerCapture(pointerId); } catch (e) { /* 合成事件 */ }
    };
    const release = () => {
      try {
        if (pet.releasePointerCapture && pet.hasPointerCapture && pet.hasPointerCapture(pointerId)) {
          pet.releasePointerCapture(pointerId);
        }
      } catch (e) { /* 已释放 */ }
    };
    let finished = false;
    const finish = (toggle) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finishUp);
      window.removeEventListener('pointercancel', finishCancel);
      release();
      if (moved) _vizPhiDropSnap(mount);
      // 点击（没拖动）＝折叠/展开。放在 pointerup 而不是 click：pointerdown 的
      // preventDefault 会抑制随后的兼容 click（真机验证时点 Φ 没反应）。
      else if (toggle) _vizPhiToggleCollapse(mount);
      moved = false;
    };
    const finishUp = () => finish(true);
    const finishCancel = () => finish(false);
    const finishLost = () => finish(false);
    const move = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      if (!moved) return;
      _vizPhiSetMountPos(mount, pos.x + dx, pos.y + dy, false);
    };
    capture();
    pet.addEventListener('lostpointercapture', finishLost, { once: true });
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finishUp, { once: true });
    window.addEventListener('pointercancel', finishCancel);
  });
}

function _vizPhiBindHeadDrag(mount) {
  const head = mount.window && mount.window.querySelector('[data-viz-phi-drag]');
  if (!head) return;
  head.addEventListener('pointerdown', (event) => {
    if (event.target.closest('button')) return;
    event.preventDefault();
    _vizPhiCancelSnapAnim(mount);
    const startX = event.clientX;
    const startY = event.clientY;
    const pos = _vizPhiMountPos(mount);
    const pointerId = event.pointerId;
    let moved = false;
    const capture = () => {
      try { if (head.setPointerCapture && pointerId != null) head.setPointerCapture(pointerId); } catch (e) { /* 合成事件 */ }
    };
    const release = () => {
      try {
        if (head.releasePointerCapture && head.hasPointerCapture && head.hasPointerCapture(pointerId)) {
          head.releasePointerCapture(pointerId);
        }
      } catch (e) { /* 已释放 */ }
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finishUp);
      window.removeEventListener('pointercancel', finishCancel);
      release();
      if (moved) _vizPhiDropSnap(mount);
      moved = false;
    };
    const finishUp = () => finish();
    const finishCancel = () => finish();
    const finishLost = () => finish();
    const move = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      if (!moved) return;
      _vizPhiSetMountPos(mount, pos.x + dx, pos.y + dy, false);
    };
    capture();
    head.addEventListener('lostpointercapture', finishLost, { once: true });
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finishUp, { once: true });
    window.addEventListener('pointercancel', finishCancel);
  });
}

function _vizPhiToggleCollapse(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const ui = _vizPhiUiSlot(st, mount.scope);
  ui.collapsed = !ui.collapsed;
  if (ui.collapsed) _vizPhiClearEditing(st);
  _vizPhiSaveState(st);
  _vizPhiApplyCollapse(mount, ui);
  _vizPhiRenderAll(st);
  _vizPhiPlaceMount(mount);
}

function _vizPhiApplyCollapse(mount, ui) {
  if (!mount || !mount.window) return;
  const collapsed = !!ui.collapsed;
  mount.window.classList.toggle('collapsed', collapsed);
  mount.root.classList.toggle('is-collapsed', collapsed);
  mount.root.classList.toggle('is-expanded', !collapsed);
  if (mount.fold) {
    mount.fold.title = collapsed ? '展开' : '折叠';
    mount.fold.setAttribute('aria-label', collapsed ? '展开' : '折叠');
    mount.fold.textContent = collapsed ? '+' : '–';
  }
}

// ===== 位置：Φ 是锚点（默认贴场景右下角）；对话窗贴着 Φ 朝视口内侧打开 =====
// 坐标统一记 Φ 的左上角（ui.x/ui.y）：展开/收起只改对话窗，不挪 Φ。
// 吸附：松手时在阈值内吸到锚点（画布卡片 / 视口）的四边与四角。
function vizPhiClampPlacement(x, y, w, h, vw, vh, margin) {
  const m = Number.isFinite(Number(margin)) ? Number(margin) : VIZ_PHI_EDGE_MARGIN;
  const width = Math.max(1, Number(w) || 1);
  const height = Math.max(1, Number(h) || 1);
  const viewW = Math.max(m * 2 + width, Number(vw) || width + m * 2);
  const viewH = Math.max(m * 2 + height, Number(vh) || height + m * 2);
  const maxX = Math.max(m, viewW - width - m);
  const maxY = Math.max(m, viewH - height - m);
  return {
    x: Math.round(Math.min(Math.max(Number(x) || 0, m), maxX)),
    y: Math.round(Math.min(Math.max(Number(y) || 0, m), maxY)),
  };
}

function _vizPhiViewport() {
  const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
  const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
  return { vw, vh };
}

function _vizPhiAnchorRect(mount) {
  if (!mount) return null;
  if (mount.scope === 'fullscreen') {
    const overlay = document.getElementById('vizFullscreenOverlay');
    if (!overlay || !overlay.classList.contains('active')) return null;
    return overlay.getBoundingClientRect ? overlay.getBoundingClientRect() : null;
  }
  if (mount.card && mount.card.isConnected && mount.card.getBoundingClientRect) {
    return mount.card.getBoundingClientRect();
  }
  return null;
}

// 默认位置只看 Φ 自己：画布卡片贴卡片右下角；节点全屏/可视化全屏/窄屏贴视口
// 右下角。绝不能按对话窗尺寸算——那样展开时 Φ 会跟着窗口变大被推走。
function vizPhiDefaultPetPlacement(cardRect, vw, vh, margin) {
  const m = Number.isFinite(Number(margin)) ? Number(margin) : VIZ_PHI_EDGE_MARGIN;
  const size = VIZ_PHI_PET_SIZE;
  const viewW = Math.max(m * 2 + size, Number(vw) || size + m * 2);
  const viewH = Math.max(m * 2 + size, Number(vh) || size + m * 2);
  const rect = cardRect && cardRect.width > 0 && cardRect.height > 0 ? cardRect : null;
  const x = rect ? Number(rect.right) - size - m : viewW - size - m;
  const y = rect ? Number(rect.bottom) - size - m : viewH - size - m;
  return vizPhiClampPlacement(x, y, size, size, viewW, viewH, m);
}

// 对话窗贴着 Φ 打开：优先选「朝锚点中心」的一侧（右下角就向左上开，形成
// 气泡感），该侧放不下再换边，两侧都放不下选空间大的。与 Φ 同侧边对齐，
// 上下留 VIZ_PHI_PANEL_GAP。最后只在视口内夹紧，永不反过来推 Φ。
// preferRight/preferDown 不传时退回纯空间判断。
function vizPhiPanelPlacement(petX, petY, panelW, panelH, vw, vh, margin, gap, preferRight, preferDown) {
  const m = Number.isFinite(Number(margin)) ? Number(margin) : VIZ_PHI_EDGE_MARGIN;
  const g = Number.isFinite(Number(gap)) ? Number(gap) : VIZ_PHI_PANEL_GAP;
  const size = VIZ_PHI_PET_SIZE;
  const width = Math.max(1, Number(panelW) || VIZ_PHI_WIN_W);
  const height = Math.max(1, Number(panelH) || VIZ_PHI_WIN_H);
  const viewW = Math.max(m * 2 + size, Number(vw) || width + m * 2);
  const viewH = Math.max(m * 2 + size, Number(vh) || height + m * 2);
  const x0 = Number.isFinite(Number(petX)) ? Number(petX) : 0;
  const y0 = Number.isFinite(Number(petY)) ? Number(petY) : 0;
  const spaceLeft = x0 - g - m;
  const spaceRight = viewW - (x0 + size) - g - m;
  const spaceTop = y0 - g - m;
  const spaceBottom = viewH - (y0 + size) - g - m;
  let openRight;
  if (preferRight === true && spaceRight >= width) openRight = true;
  else if (preferRight === false && spaceLeft >= width) openRight = false;
  else if (spaceRight >= width) openRight = true;
  else if (spaceLeft >= width) openRight = false;
  else openRight = spaceRight >= spaceLeft;
  let openDown;
  if (preferDown === true && spaceBottom >= height) openDown = true;
  else if (preferDown === false && spaceTop >= height) openDown = false;
  else if (spaceBottom >= height) openDown = true;
  else if (spaceTop >= height) openDown = false;
  else openDown = spaceBottom >= spaceTop;
  let x = openRight ? x0 : (x0 + size - width);
  let y = openDown ? (y0 + size + g) : (y0 - g - height);
  const maxX = Math.max(m, viewW - width - m);
  const maxY = Math.max(m, viewH - height - m);
  x = Math.min(Math.max(x, m), maxX);
  y = Math.min(Math.max(y, m), maxY);
  return { x: Math.round(x), y: Math.round(y), right: openRight, down: openDown };
}

// 松手吸附：视口四边永远参与；画布卡片（card 场景）的四边也参与。目标超出
// 视口可放范围就跳过，避免把 Φ 吸到屏幕外。x/y 都是 Φ 的左上角。
function vizPhiSnapPlacement(x, y, w, h, vw, vh, margin, threshold, rect) {
  const m = Number.isFinite(Number(margin)) ? Number(margin) : VIZ_PHI_EDGE_MARGIN;
  const t = Number.isFinite(Number(threshold)) ? Number(threshold) : VIZ_PHI_SNAP_PX;
  const width = Math.max(1, Number(w) || 1);
  const height = Math.max(1, Number(h) || 1);
  const viewW = Math.max(m * 2 + width, Number(vw) || width + m * 2);
  const viewH = Math.max(m * 2 + height, Number(vh) || height + m * 2);
  const maxX = Math.max(m, viewW - width - m);
  const maxY = Math.max(m, viewH - height - m);
  const xs = [m, maxX];
  const ys = [m, maxY];
  if (rect && rect.width > 0 && rect.height > 0) {
    xs.push(Number(rect.left) + m, Number(rect.right) - width - m);
    ys.push(Number(rect.top) + m, Number(rect.bottom) - height - m);
  }
  const pick = (value, list, min, max) => {
    let best = null;
    let bestDist = t;
    for (let i = 0; i < list.length; i++) {
      const target = list[i];
      if (!Number.isFinite(target)) continue;
      if (target < min - 0.5 || target > max + 0.5) continue;
      const dist = Math.abs(value - target);
      if (dist <= bestDist) { best = target; bestDist = dist; }
    }
    return best;
  };
  const rawX = Number.isFinite(Number(x)) ? Number(x) : 0;
  const rawY = Number.isFinite(Number(y)) ? Number(y) : 0;
  const sx = pick(rawX, xs, m, maxX);
  const sy = pick(rawY, ys, m, maxY);
  return {
    x: Math.round(sx == null ? rawX : sx),
    y: Math.round(sy == null ? rawY : sy),
    snappedX: sx != null,
    snappedY: sy != null,
  };
}

function _vizPhiDefaultPos(mount) {
  const { vw, vh } = _vizPhiViewport();
  // 窄屏不要按卡片算：对话窗吸底时卡片底边可能已在视口外，Φ 会被算到屏幕外。
  const narrow = (typeof window !== 'undefined' && window.innerWidth <= 720);
  const rect = (mount && mount.scope === 'card') ? _vizPhiAnchorRect(mount) : null;
  return vizPhiDefaultPetPlacement(narrow ? null : rect, vw, vh, VIZ_PHI_EDGE_MARGIN);
}

function _vizPhiMountPos(mount) {
  if (!mount) return { x: 0, y: 0 };
  const st = _vizPhiState(mount.vizId);
  const ui = _vizPhiUiSlot(st, mount.scope);
  if (ui.x != null && ui.y != null) {
    const { vw, vh } = _vizPhiViewport();
    return vizPhiClampPlacement(ui.x, ui.y, VIZ_PHI_PET_SIZE, VIZ_PHI_PET_SIZE, vw, vh, VIZ_PHI_EDGE_MARGIN);
  }
  return _vizPhiDefaultPos(mount);
}

function _vizPhiSnapMountPos(mount, x, y) {
  const { vw, vh } = _vizPhiViewport();
  const narrow = (typeof window !== 'undefined' && window.innerWidth <= 720);
  const rect = (!narrow && mount && mount.scope === 'card') ? _vizPhiAnchorRect(mount) : null;
  const cardRect = (rect && rect.width > 0 && rect.height > 0) ? rect : null;
  return vizPhiSnapPlacement(
    x, y, VIZ_PHI_PET_SIZE, VIZ_PHI_PET_SIZE, vw, vh,
    VIZ_PHI_EDGE_MARGIN, VIZ_PHI_SNAP_PX, cardRect
  );
}

function _vizPhiApplyPetPos(mount, pos) {
  if (!mount || !mount.petWrap || !pos) return;
  mount.petWrap.style.left = pos.x + 'px';
  mount.petWrap.style.top = pos.y + 'px';
}

// 气泡朝向：往锚点（画布卡片 / 视口）中心那一侧开，右下角的 Φ 就向左上冒泡。
// 该侧放不下时 vizPhiPanelPlacement 会自动换边，这里只是偏好。
function _vizPhiPanelPreference(mount, petPos) {
  const { vw, vh } = _vizPhiViewport();
  const rect = _vizPhiAnchorRect(mount);
  const useRect = !!(rect && rect.width > 0 && rect.height > 0);
  const centerX = useRect ? (rect.left + rect.width / 2) : vw / 2;
  const centerY = useRect ? (rect.top + rect.height / 2) : vh / 2;
  return {
    preferRight: (petPos.x + VIZ_PHI_PET_SIZE / 2) < centerX,
    preferDown: (petPos.y + VIZ_PHI_PET_SIZE / 2) < centerY,
  };
}

function _vizPhiApplyPanelPos(mount, petPos, collapsed) {
  if (!mount || !mount.window) return;
  // 窄屏对话窗走 CSS 底部浮层：不写内联坐标，拖动只挪 Φ。
  const narrow = (typeof window !== 'undefined' && window.innerWidth <= 720);
  if (narrow) {
    mount.window.style.left = '';
    mount.window.style.top = '';
    return;
  }
  if (collapsed) return;
  const { vw, vh } = _vizPhiViewport();
  const w = mount.window.offsetWidth || VIZ_PHI_WIN_W;
  const h = mount.window.offsetHeight || VIZ_PHI_WIN_H;
  const pref = _vizPhiPanelPreference(mount, petPos);
  const pos = vizPhiPanelPlacement(
    petPos.x, petPos.y, w, h, vw, vh,
    VIZ_PHI_EDGE_MARGIN, VIZ_PHI_PANEL_GAP, pref.preferRight, pref.preferDown
  );
  mount.window.style.left = pos.x + 'px';
  mount.window.style.top = pos.y + 'px';
}

// 拖动/松手吸附共用的落点更新：只动 Φ 的坐标，窗口由 _vizPhiApplyPanelPos 跟随。
function _vizPhiSetMountPos(mount, x, y, persist) {
  if (!mount) return { x: 0, y: 0 };
  const st = _vizPhiState(mount.vizId);
  const ui = _vizPhiUiSlot(st, mount.scope);
  const { vw, vh } = _vizPhiViewport();
  const pos = vizPhiClampPlacement(x, y, VIZ_PHI_PET_SIZE, VIZ_PHI_PET_SIZE, vw, vh, VIZ_PHI_EDGE_MARGIN);
  ui.x = pos.x;
  ui.y = pos.y;
  mount.pos = pos;
  _vizPhiApplyPetPos(mount, pos);
  if (!ui.collapsed) _vizPhiApplyPanelPos(mount, pos, false);
  if (persist) _vizPhiSaveState(st);
  return pos;
}

function _vizPhiCancelSnapAnim(mount) {
  if (!mount || !mount.root) return;
  if (mount.snapTimer) {
    try { clearTimeout(mount.snapTimer); } catch (e) { /* 已结束 */ }
    mount.snapTimer = 0;
  }
  try { mount.root.classList.remove('is-snapping'); } catch (e) { /* 已卸载 */ }
}

function _vizPhiAnimateSnap(mount, pos) {
  if (!mount || !mount.root) return;
  _vizPhiCancelSnapAnim(mount);
  try { mount.root.classList.add('is-snapping'); } catch (e) { /* 已卸载 */ }
  try { void mount.root.offsetWidth; } catch (e) { /* 强制样式刷新，让过渡从当前坐标开始 */ }
  _vizPhiSetMountPos(mount, pos.x, pos.y, false);
  const done = () => {
    if (!mount || !mount.root) return;
    mount.snapTimer = 0;
    try { mount.root.classList.remove('is-snapping'); } catch (e) { /* 已卸载 */ }
  };
  if (typeof setTimeout === 'function') mount.snapTimer = setTimeout(done, 200); else done();
}

// 松手时吸到最近的边/角；拖过但没吸到就按普通落点保存。
function _vizPhiDropSnap(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const cur = _vizPhiMountPos(mount);
  const snapped = _vizPhiSnapMountPos(mount, cur.x, cur.y);
  if (snapped.x === cur.x && snapped.y === cur.y) {
    _vizPhiSaveState(st);
    return;
  }
  _vizPhiAnimateSnap(mount, snapped);
  _vizPhiSaveState(st);
}

function _vizPhiPlaceMount(mount) {
  if (!mount || !mount.root) return;
  const st = _vizPhiState(mount.vizId);
  const ui = _vizPhiUiSlot(st, mount.scope);
  const collapsed = !!ui.collapsed;
  _vizPhiApplyCollapse(mount, ui);
  // 全屏层叠时的可见性（第 3 期真机踩到）：Φ 根节点是 body 直属的 fixed 层，
  // 它不会跟着被盖住的锚点一起藏。节点全屏开着时，画布上的卡片 Φ 必须隐——
  // 否则它会浮在节点全屏顶栏上，把「新标签页打开」挡到点不动；可视化全屏同理，
  // 只留 fullscreen 那一只。
  const visFs = document.getElementById('vizFullscreenOverlay');
  const vizFsOpen = !!(visFs && visFs.classList && visFs.classList.contains('active'));
  const nodeFsOpen = !!document.querySelector('.graph-node-fs-overlay');
  if ((vizFsOpen && mount.scope !== 'fullscreen') || (!vizFsOpen && nodeFsOpen && mount.scope === 'card')) {
    mount.root.style.visibility = 'hidden';
    return;
  }
  const narrow = (typeof window !== 'undefined' && window.innerWidth <= 720);
  mount.root.classList.toggle('is-narrow', narrow);
  const { vw, vh } = _vizPhiViewport();
  const rect = _vizPhiAnchorRect(mount);
  // display:none / 尚未布局的卡片 rect 全 0：这时候不能退到视口右下角，否则隐藏
  // 容器里的旧卡片会在当前页面飘出一只 Φ。等下一次 scroll/resize/sync 再放出来。
  if (rect && (rect.width <= 0 || rect.height <= 0)) {
    mount.root.style.visibility = 'hidden';
    return;
  }
  const custom = ui.x != null && ui.y != null;
  if (!custom && rect) {
    const off = rect.bottom < -40 || rect.top > vh + 40;
    mount.root.style.visibility = off ? 'hidden' : '';
  } else {
    mount.root.style.visibility = '';
  }
  let petPos = _vizPhiMountPos(mount);
  mount.pos = petPos;
  if (narrow) {
    // 窄屏：对话窗吸底；没拖过的 Φ 展开时浮在窗口上方，折叠时回视口右下角。
    if (mount.window) {
      mount.window.style.left = '';
      mount.window.style.top = '';
    }
    if (!custom && !collapsed && mount.window && mount.window.getBoundingClientRect) {
      const wr = mount.window.getBoundingClientRect();
      if (wr.height > 0) {
        const px = Math.max(
          VIZ_PHI_EDGE_MARGIN,
          Math.min(vw - VIZ_PHI_PET_SIZE - VIZ_PHI_EDGE_MARGIN, wr.right - VIZ_PHI_PET_SIZE - VIZ_PHI_EDGE_MARGIN)
        );
        const py = Math.max(
          VIZ_PHI_EDGE_MARGIN,
          Math.min(vh - VIZ_PHI_PET_SIZE - VIZ_PHI_EDGE_MARGIN, wr.top - VIZ_PHI_PET_SIZE - VIZ_PHI_EDGE_MARGIN)
        );
        petPos = vizPhiClampPlacement(px, py, VIZ_PHI_PET_SIZE, VIZ_PHI_PET_SIZE, vw, vh, VIZ_PHI_EDGE_MARGIN);
        mount.pos = petPos;
      }
    }
    _vizPhiApplyPetPos(mount, petPos);
    return;
  }
  _vizPhiApplyPetPos(mount, petPos);
  _vizPhiApplyPanelPos(mount, petPos, collapsed);
}

function _vizPhiSchedulePlace() {
  if (_vizPhiPlaceTimer) return;
  _vizPhiPlaceTimer = setTimeout(() => {
    _vizPhiPlaceTimer = 0;
    _vizPhiMounts.forEach(_vizPhiPlaceMount);
  }, 80);
}

// ===== 扫描 / 挂载 / 卸载 =====
function _vizPhiCollectAnchors() {
  const anchors = [];
  if (typeof document === 'undefined' || !document.querySelectorAll) return anchors;
  const cards = document.querySelectorAll('.viz-card');
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (!card.id) continue;
    if (card.closest && card.closest('.graph-node-fs-offscreen')) continue;
    const scope = (card.closest && card.closest('.graph-node-fs-overlay')) ? 'nodefs' : 'card';
    if (scope === 'card' && !_vizPhiCardScopeAllowed()) continue;
    anchors.push({ vizId: card.id, scope, card, iframe: card.querySelector('.viz-iframe'), rectEl: card });
  }
  const overlay = document.getElementById('vizFullscreenOverlay');
  if (overlay && overlay.classList.contains('active')) {
    const vizId = overlay.dataset ? String(overlay.dataset.vizId || '') : '';
    if (vizId) {
      const iframe = document.getElementById('vizFullscreenIframe');
      anchors.push({ vizId, scope: 'fullscreen', card: null, iframe, rectEl: iframe || overlay });
    }
  }
  return anchors;
}

function vizPhiSyncMounts() {
  if (typeof document === 'undefined' || !document.body) return;
  const anchors = _vizPhiCollectAnchors();
  const alive = new Set();
  anchors.forEach((anchor) => {
    const mount = _vizPhiEnsureMount(anchor);
    if (mount) alive.add(mount.key);
  });
  _vizPhiMounts.forEach((mount) => {
    if (alive.has(mount.key)) return;
    _vizPhiDestroyMount(mount);
  });
  _vizPhiMounts.forEach((mount) => _vizPhiPlaceMount(mount));
}

function _vizPhiScheduleSync() {
  if (_vizPhiSyncTimer) return;
  _vizPhiSyncTimer = setTimeout(() => {
    _vizPhiSyncTimer = 0;
    vizPhiSyncMounts();
  }, 0);
}

// render.js 的 _initVizIframes 在每次插入卡片后调用：立即挂载这批卡片里的 Φ，
// 不用等 MutationObserver 的下一帧。
function vizPhiMountWithin(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const cards = container.querySelectorAll('.viz-card');
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (!card.id) continue;
    if (card.closest && card.closest('.graph-node-fs-offscreen')) continue;
    const scope = (card.closest && card.closest('.graph-node-fs-overlay')) ? 'nodefs' : 'card';
    if (scope === 'card' && !_vizPhiCardScopeAllowed()) continue;
    _vizPhiEnsureMount({ vizId: card.id, scope, card, iframe: card.querySelector('.viz-iframe'), rectEl: card });
  }
  _vizPhiScheduleSync();
}

function _vizPhiObserve() {
  if (_vizPhiObserver || typeof MutationObserver !== 'function') return;
  if (typeof document === 'undefined' || !document.body) return;
  try {
    _vizPhiObserver = new MutationObserver(() => _vizPhiScheduleSync());
    _vizPhiObserver.observe(document.body, { childList: true, subtree: true });
  } catch (e) { _vizPhiObserver = null; }
}

// ===== 会话管理 / 消息操作（2026-12-16）=====
function _vizPhiRelTime(ts) {
  const t = Number(ts) || 0;
  if (!t) return '刚刚';
  const diff = Math.max(0, Date.now() - t);
  if (diff < 60000) return '刚刚';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return mins + ' 分钟前';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + ' 小时前';
  const days = Math.floor(hours / 24);
  if (days < 30) return days + ' 天前';
  try {
    const d = new Date(t);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + mm + '-' + dd;
  } catch (e) { return '较早'; }
}

function _vizPhiClearEditing(st) {
  if (st) {
    st.editing = null;
    st.renamingThreadId = '';
  }
  if (!st) return;
  _vizPhiMountsOf(st.vizId).forEach((m) => {
    if (!m || !m.input) return;
    m.input.value = '';
    m.input.placeholder = '提问或修改';
    _vizPhiGrowInput(m.input);
  });
}

function _vizPhiToggleThreadList(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  mount.view = (mount.view === 'list') ? 'chat' : 'list';
  _vizPhiClearEditing(st);
  _vizPhiRenderAll(st);
}

function _vizPhiNewThread(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const active = _vizPhiActiveThread(st);
  if (active && Array.isArray(active.messages) && active.messages.length) {
    const thread = _vizPhiCreateThread('新会话');
    st.threads.push(thread);
    st.activeThreadId = thread.id;
    _vizPhiTrimThreads(st);
  } else {
    return; // 当前会话无消息：什么都不做
  }
  st.sourceHint = '';
  _vizPhiClearEditing(st);
  _vizPhiMountsOf(st.vizId).forEach((m) => { if (m) m.view = 'chat'; });
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiStartThreadRename(mount, threadId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const id = String(threadId || '');
  if (!id || !st.threads.some((t) => t && t.id === id)) return;
  st.renamingThreadId = id;
  _vizPhiRenderAll(st);
  const input = mount.threadList && mount.threadList.querySelector
    ? mount.threadList.querySelector('.viz-phi-thread-rename-input') : null;
  if (input && typeof input.focus === 'function') {
    try {
      input.focus();
      if (typeof input.select === 'function') input.select();
    } catch (e) { /* 合成环境 */ }
  }
}

function _vizPhiCommitThreadRename(mount, threadId, value) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const id = String(threadId || '');
  const thread = st.threads.find((t) => t && t.id === id);
  if (st.renamingThreadId === id) st.renamingThreadId = '';
  if (!thread) { _vizPhiRenderAll(st); return; }
  const prev = String(thread.title || '').trim() || _vizPhiTitleFromMessages(thread.messages);
  const next = vizPhiThreadRenameTitle(value);
  if (next && next !== prev) {
    thread.title = next;
    thread.titleCustom = true;
    _vizPhiSaveState(st);
  }
  _vizPhiRenderAll(st);
}

function _vizPhiCancelThreadRename(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  st.renamingThreadId = '';
  _vizPhiRenderAll(st);
}

function _vizPhiSwitchThread(mount, threadId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const id = String(threadId || '');
  if (!id || !st.threads.some((t) => t && t.id === id)) return;
  st.activeThreadId = id;
  st.sourceHint = '';
  _vizPhiClearEditing(st);
  _vizPhiMountsOf(st.vizId).forEach((m) => { if (m) m.view = 'chat'; });
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiDeleteThread(mount, threadId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const id = String(threadId || '');
  const target = st.threads.find((t) => t && t.id === id);
  if (!target) return;
  try { if (target.abort) target.abort.abort(); } catch (e) { /* 已结束 */ }
  target.pending = false;
  const wasActive = st.activeThreadId === id;
  st.threads = st.threads.filter((t) => t !== target);
  if (!st.threads.length) {
    const thread = _vizPhiCreateThread('新会话');
    st.threads.push(thread);
    st.activeThreadId = thread.id;
  } else if (wasActive || !st.threads.some((t) => t && t.id === st.activeThreadId)) {
    let best = st.threads[0];
    st.threads.forEach((t) => {
      if ((Number(t.updatedAt) || Number(t.at) || 0) > (Number(best.updatedAt) || Number(best.at) || 0)) best = t;
    });
    st.activeThreadId = best.id;
  }
  if (st.renamingThreadId === id) st.renamingThreadId = '';
  if (wasActive || (st.editing && st.editing.threadId === id)) {
    _vizPhiClearEditing(st);
    st.sourceHint = '';
  }
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiCopyFallback(text, done) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    if (typeof ta.select === 'function') ta.select();
    let ok = false;
    try { ok = document.execCommand && document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    if (ok !== false) done();
  } catch (e) { /* 复制失败静默 */ }
}

function _vizPhiCopyText(text) {
  const s = String(text || '');
  if (!s) return;
  const done = () => { if (typeof showToast === 'function') showToast('已复制'); };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(s).then(done, () => _vizPhiCopyFallback(s, done));
      return;
    }
  } catch (e) { /* 继续兜底 */ }
  _vizPhiCopyFallback(s, done);
}

function _vizPhiStartEdit(mount, msgId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  const id = String(msgId || '');
  const msg = (thread.messages || []).find((m) => m && m.id === id);
  if (!msg || msg.role !== 'user') return;
  st.editing = { threadId: thread.id, msgId: msg.id };
  st.renamingThreadId = '';
  _vizPhiActiveMount = mount;
  _vizPhiMountsOf(st.vizId).forEach((m) => {
    if (!m) return;
    if (m.view === 'list') m.view = 'chat';
    if (m.input) {
      m.input.value = String(msg.text || '');
      _vizPhiGrowInput(m.input);
    }
  });
  _vizPhiRenderAll(st);
  if (mount.input && typeof mount.input.focus === 'function') {
    try { mount.input.focus(); } catch (e) { /* 合成环境 */ }
  }
}

function _vizPhiCancelEdit(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  _vizPhiClearEditing(st);
  _vizPhiRenderAll(st);
}

function _vizPhiHandleMsgAct(mount, act, msgId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread) return;
  const id = String(msgId || '');
  if (act === 'edit') {
    _vizPhiStartEdit(mount, id);
    return;
  }
  const msg = (thread.messages || []).find((m) => m && m.id === id) || _vizPhiFindMsgById(st, id);
  if (!msg) return;
  if (act === 'copy') {
    _vizPhiCopyText(msg.text || '');
    return;
  }
  if (act === 'repeat') {
    _vizPhiRegenerate(mount, id);
  }
}

function _vizPhiRegenerate(mount, msgId) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const thread = _vizPhiActiveThread(st);
  if (!thread || thread.pending) return;
  const msgs = Array.isArray(thread.messages) ? thread.messages : [];
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  if (!last || last.id !== String(msgId || '') || last.role !== 'assistant'
    || last.kind !== 'qa' || last.streaming) return;
  let userIdx = -1;
  for (let i = msgs.length - 2; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') { userIdx = i; break; }
  }
  if (userIdx < 0) return;
  const userMsg = msgs[userIdx];
  let shots = [];
  if (Array.isArray(userMsg.shots) && userMsg.shots.length) {
    if (!Array.isArray(userMsg._shotsData) || !userMsg._shotsData.length) {
      if (typeof showToast === 'function') showToast('原截图已失效，请重新截图');
      return;
    }
    shots = userMsg._shotsData.slice(0, VIZ_PHI_MAX_SHOTS);
  }
  if (!_vizPhiShotsGuard(st, shots, thread)) return;
  msgs.pop();
  st.sourceHint = '';
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  _vizPhiRun(st, userMsg.text, shots, {
    thread: thread,
    triggerMsg: userMsg,
    chips: userMsg.chips || [],
  }).catch(() => {});
}

// 编辑态提交：先算编辑计划（是否需回退改图），快照/截图校验通过才回退并截断，
// 然后把编辑后的文本按原意图规则重跑（2026-12-16）。
async function _vizPhiSubmitEdit(mount, st, thread, text) {
  const editing = st.editing;
  if (!editing || editing.threadId !== thread.id) {
    _vizPhiClearEditing(st);
    _vizPhiRenderAll(st);
    return;
  }
  if (thread.pending) return;
  const plan = vizPhiEditPlan(thread, editing.msgId);
  if (!plan.ok) {
    if (plan.reason === 'no-snapshot') {
      if (typeof showToast === 'function') showToast('之后改过图且已无法回退，请新开会话或直接说新的改法');
    } else if (plan.reason === 'busy') {
      // 当前线程仍在回答，忽略
    } else {
      _vizPhiClearEditing(st);
      _vizPhiRenderAll(st);
    }
    return;
  }
  const target = thread.messages[plan.removeFrom];
  if (!target) {
    _vizPhiClearEditing(st);
    _vizPhiRenderAll(st);
    return;
  }
  let shots = [];
  if (Array.isArray(target.shots) && target.shots.length) {
    if (!Array.isArray(target._shotsData) || !target._shotsData.length) {
      if (typeof showToast === 'function') showToast('原截图已失效，请重新截图');
      return;
    }
    shots = target._shotsData.slice(0, VIZ_PHI_MAX_SHOTS);
  }
  if (!_vizPhiShotsGuard(st, shots, thread)) return;
  if (plan.rollbackFixMsgIds.length) {
    const rb = await vizPhiRollbackToBefore(st, plan.rollbackFixMsgIds);
    if (!rb || !rb.ok) {
      _vizPhiAssistantNotice(st, '回退没写回去：' + vizPhiWriteBackErrorText(rb && rb.reason), 'error', thread);
      return;
    }
  }
  const wasFirstUser = (function () {
    for (let i = 0; i < plan.removeFrom; i++) {
      if (thread.messages[i] && thread.messages[i].role === 'user') return false;
    }
    return true;
  })();
  target.text = String(text || '');
  target.at = Date.now();
  target.kind = 'qa';
  target.id = target.id || _vizPhiNewMsgId(st);
  delete target._before;
  thread.messages = thread.messages.slice(0, plan.removeFrom).concat(target);
  if (wasFirstUser && !thread.titleCustom) thread.title = vizPhiThreadTitle(target.text);
  thread.updatedAt = Date.now();
  st.editing = null;
  _vizPhiMountsOf(st.vizId).forEach((m) => {
    if (m && m.input) {
      m.input.value = '';
      _vizPhiGrowInput(m.input);
    }
  });
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
  await _vizPhiRun(st, target.text, shots, {
    thread: thread,
    triggerMsg: target,
    chips: target.chips || [],
  });
}

// ===== 面板渲染（同一 state 的每个场景各渲染一份；消息/标签/错误共用） =====
function _vizPhiRenderAll(st) {
  if (!st) return;
  _vizPhiMountsOf(st.vizId).forEach((mount) => _vizPhiRenderMount(mount, st));
}

function _vizPhiRenderMount(mount, st) {
  if (!mount || !st) return;
  _vizPhiRenderThreadList(mount, st);
  _vizPhiRenderMessages(mount, st);
  _vizPhiRenderEditBar(mount, st);
  _vizPhiRenderSourceHint(mount, st);
  _vizPhiRenderChips(mount, st);
  _vizPhiRenderShots(mount, st);
  _vizPhiRenderErrors(mount, st);
  _vizPhiRenderComposer(mount, st);
  _vizPhiSetPetMode(st, st.petMode || 'idle');
  // 空态收起后窗口会随消息长高：重排后重新夹紧位置，别让底边跑出视口。
  _vizPhiSchedulePlace();
}

function _vizPhiIconSvg(name, fallback) {
  try {
    if (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG[name]) return UI_ICON_SVG[name];
  } catch (e) { /* 图标降级 */ }
  return fallback || '';
}

function _vizPhiSetBtnIcon(btn, name, fallback) {
  const svg = _vizPhiIconSvg(name, '');
  if (typeof svg === 'string' && svg.indexOf('<') === 0) btn.innerHTML = svg;
  else btn.textContent = String(fallback || '');
}

function _vizPhiRenderThreadList(mount, st) {
  const wrap = mount && mount.threadList;
  if (!wrap) return;
  const isList = mount.view === 'list';
  wrap.hidden = !isList;
  wrap.innerHTML = '';
  if (!isList) return;
  const threads = (Array.isArray(st.threads) ? st.threads : []).slice().sort((a, b) => {
    const ta = Number(a && a.updatedAt) || Number(a && a.at) || 0;
    const tb = Number(b && b.updatedAt) || Number(b && b.at) || 0;
    return tb - ta;
  });
  if (st.renamingThreadId && !threads.some((t) => t && t.id === st.renamingThreadId)) {
    st.renamingThreadId = '';
  }
  threads.forEach((t) => {
    if (!t) return;
    const tid = String(t.id || '');
    const titleText = String(t.title || '').trim() || _vizPhiTitleFromMessages(t.messages);
    const isRenaming = !!st.renamingThreadId && st.renamingThreadId === tid;
    const row = document.createElement('div');
    row.className = 'viz-phi-thread-row' + (tid === st.activeThreadId ? ' active' : '')
      + (isRenaming ? ' renaming' : '');
    row.dataset.threadId = tid;
    if (isRenaming) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'viz-phi-thread-rename-input';
      input.maxLength = VIZ_PHI_MAX_THREAD_TITLE;
      input.value = titleText;
      input.placeholder = '会话名';
      input.setAttribute('aria-label', '会话名');
      const finish = (ok) => {
        if (st.renamingThreadId !== tid) return;
        if (ok) _vizPhiCommitThreadRename(mount, tid, input.value);
        else _vizPhiCancelThreadRename(mount);
      };
      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'viz-phi-thread-rename-ok';
      ok.dataset.threadId = tid;
      ok.title = '保存';
      ok.setAttribute('aria-label', '保存');
      _vizPhiSetBtnIcon(ok, 'check', '✓');
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'viz-phi-thread-rename-cancel';
      cancel.dataset.threadId = tid;
      cancel.title = '取消';
      cancel.setAttribute('aria-label', '取消');
      _vizPhiSetBtnIcon(cancel, 'close', '×');
      // 按下按钮时别让输入框先失焦触发 blur 保存/重渲染，否则「取消」会被吃成保存。
      [ok, cancel].forEach((btn) => btn.addEventListener('mousedown', (ev) => ev.preventDefault()));
      row.appendChild(input);
      row.appendChild(ok);
      row.appendChild(cancel);
      wrap.appendChild(row);
      return;
    }
    const main = document.createElement('div');
    main.className = 'viz-phi-thread-main';
    const title = document.createElement('div');
    title.className = 'viz-phi-thread-title';
    title.textContent = titleText;
    const meta = document.createElement('div');
    meta.className = 'viz-phi-thread-meta';
    const count = Array.isArray(t.messages) ? t.messages.length : 0;
    meta.textContent = _vizPhiRelTime(Number(t.updatedAt) || Number(t.at) || Date.now()) + ' · ' + count + ' 条';
    main.appendChild(title);
    main.appendChild(meta);
    const acts = document.createElement('div');
    acts.className = 'viz-phi-thread-acts';
    const ren = document.createElement('button');
    ren.type = 'button';
    ren.className = 'viz-phi-thread-rename';
    ren.dataset.threadId = tid;
    ren.title = '重命名会话';
    ren.setAttribute('aria-label', '重命名会话');
    _vizPhiSetBtnIcon(ren, 'pencil', '✎');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'viz-phi-thread-del';
    del.dataset.threadId = tid;
    del.title = '删除会话';
    del.setAttribute('aria-label', '删除会话');
    del.textContent = '×';
    acts.appendChild(ren);
    acts.appendChild(del);
    row.appendChild(main);
    row.appendChild(acts);
    wrap.appendChild(row);
  });
}

function _vizPhiRenderEditBar(mount, st) {
  const bar = mount && mount.editBar;
  if (!bar) return;
  const thread = _vizPhiActiveThread(st);
  const editing = (st.editing && thread && st.editing.threadId === thread.id
    && mount.view !== 'list') ? st.editing : null;
  bar.hidden = !editing;
  if (!editing || !mount.editText) return;
  const msgs = Array.isArray(thread.messages) ? thread.messages : [];
  const idx = msgs.findIndex((m) => m && m.id === editing.msgId);
  const after = idx >= 0 ? msgs.length - idx - 1 : 0;
  mount.editText.textContent = '正在编辑' + (after > 0 ? ' · 丢弃后续 ' + after + ' 条' : '');
}

function _vizPhiRenderSourceHint(mount, st) {
  const el = mount && mount.sourceHint;
  if (!el) return;
  const thread = _vizPhiActiveThread(st);
  const hasMsgs = !!(thread && Array.isArray(thread.messages) && thread.messages.length);
  const show = mount.view !== 'list' && hasMsgs && !!st.sourceHint;
  el.hidden = !show;
  el.textContent = show ? String(st.sourceHint) : '';
}

function _vizPhiRenderMessages(mount, st) {
  const list = mount.msgs;
  if (!list) return;
  const thread = _vizPhiActiveThread(st);
  const messages = (thread && Array.isArray(thread.messages)) ? thread.messages : [];
  list.innerHTML = '';
  if (mount.view === 'list') {
    list.hidden = true;
    return;
  }
  list.hidden = false;
  if (!messages.length) {
    // 空态不写说明段（AGENTS.md UI 文案口径）：没消息就把消息区收起来，
    // 只靠 placeholder 承担引导，窗口保持紧凑。
    list.hidden = true;
    return;
  }
  const pending = _vizPhiThreadPending(st);
  const lastIdx = messages.length - 1;
  messages.forEach((msg, idx) => {
    if (!msg) return;
    const row = document.createElement('div');
    row.className = 'viz-phi-msg ' + (msg.role === 'user' ? 'user' : 'assistant') + (msg.kind === 'error' ? ' error' : '') + (msg.kind === 'notice' ? ' notice' : '');
    if (msg.id) row.dataset.msgId = String(msg.id);
    // 气泡与悬停操作拆成兄弟节点：操作钮在气泡外侧（不压在气泡/正文上）。
    const bubble = document.createElement('div');
    bubble.className = 'viz-phi-msg-bubble';
    const text = document.createElement('div');
    text.className = 'viz-phi-msg-text';
    if (msg.role === 'assistant' && msg.kind !== 'notice' && msg.kind !== 'error' && !msg.streaming) {
      try {
        text.innerHTML = (typeof renderMarkdown === 'function') ? renderMarkdown(String(msg.text || '')) : '';
        if (typeof renderMath === 'function') renderMath(text);
      } catch (e) {
        text.textContent = String(msg.text || '');
      }
    } else {
      text.textContent = String(msg.text || '');
    }
    bubble.appendChild(text);
    if (msg.role === 'user' && Array.isArray(msg.chips) && msg.chips.length) {
      const tags = document.createElement('div');
      tags.className = 'viz-phi-msg-chips';
      msg.chips.forEach((c) => {
        const tag = document.createElement('span');
        tag.className = 'viz-phi-msg-chip';
        tag.textContent = (c.tagName || 'ELEMENT') + (c.text ? ' · ' + c.text : '');
        tags.appendChild(tag);
      });
      bubble.appendChild(tags);
    }
    if (msg.role === 'user' && Array.isArray(msg.shots) && msg.shots.length) {
      const tags = document.createElement('div');
      tags.className = 'viz-phi-msg-chips';
      const tag = document.createElement('span');
      tag.className = 'viz-phi-msg-chip viz-phi-msg-shot';
      let longCount = 0;
      let longSegs = 0;
      let normalCount = 0;
      msg.shots.forEach((sh) => {
        if (sh && sh.long) {
          longCount++;
          longSegs += Math.max(1, Math.round(Number(sh.segmentCount) || 1));
        } else {
          normalCount++;
        }
      });
      tag.textContent = longCount
        ? ('长图 ' + longCount + ' 张（' + longSegs + ' 段）' + (normalCount ? ' ＋ 截图 ×' + normalCount : ''))
        : ('截图 ×' + normalCount);
      tags.appendChild(tag);
      bubble.appendChild(tags);
    }
    if (msg.role === 'assistant' && Array.isArray(msg.inlineActions) && msg.inlineActions.length) {
      const bar = document.createElement('div');
      bar.className = 'viz-phi-inline-acts';
      msg.inlineActions.forEach((item) => {
        if (!item || !item.act || !item.label) return;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'viz-phi-inline-btn' + (item.primary ? ' primary' : '');
        b.dataset.inlineAct = String(item.act);
        b.textContent = String(item.label);
        if (pending) b.disabled = true;
        bar.appendChild(b);
      });
      if (bar.childNodes.length) bubble.appendChild(bar);
    }
    row.appendChild(bubble);
    const acts = document.createElement('div');
    acts.className = 'viz-phi-msg-acts';
    let actCount = 0;
    const addAct = (act, iconName, fallback, title) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'viz-phi-msg-act';
      btn.dataset.act = act;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      _vizPhiSetBtnIcon(btn, iconName, fallback);
      acts.appendChild(btn);
      actCount++;
    };
    if (msg.role === 'user') {
      if (!pending) addAct('edit', 'pencil', '✎', '编辑');
    } else {
      addAct('copy', 'copy', '⧉', '复制');
      if (msg.kind === 'qa' && idx === lastIdx && !msg.streaming && !pending) {
        addAct('repeat', 'repeat', '↻', '重新生成');
      }
    }
    if (actCount) row.appendChild(acts);
    list.appendChild(row);
  });
  list.scrollTop = list.scrollHeight;
}

function _vizPhiUpdateStreaming(st, msg, threadId) {
  const active = _vizPhiActiveThread(st);
  const activeId = active ? active.id : '';
  const tid = threadId || activeId;
  if (tid !== activeId) return;
  const msgId = msg && msg.id ? String(msg.id) : '';
  _vizPhiMountsOf(st.vizId).forEach((mount) => {
    if (!mount.msgs || mount.view === 'list') return;
    let row = null;
    const rows = mount.msgs.querySelectorAll('.viz-phi-msg.assistant');
    if (msgId) {
      for (let i = 0; i < rows.length; i++) {
        const rid = rows[i].dataset ? String(rows[i].dataset.msgId || '') : '';
        if (rid === msgId) { row = rows[i]; break; }
      }
    } else if (rows.length) {
      row = rows[rows.length - 1];
    }
    if (!row) { _vizPhiRenderMessages(mount, st); return; }
    const text = row.querySelector('.viz-phi-msg-text');
    if (text) text.textContent = String(msg.text || '');
    mount.msgs.scrollTop = mount.msgs.scrollHeight;
  });
}

function _vizPhiRenderChips(mount, st) {
  const wrap = mount.chips;
  if (!wrap) return;
  wrap.innerHTML = '';
  wrap.hidden = !st.chips.length;
  st.chips.forEach((chip, idx) => {
    const box = document.createElement('div');
    box.className = 'viz-phi-chip' + (chip.alive === false ? ' dead' : '');
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'viz-phi-chip-main';
    main.dataset.idx = String(idx);
    main.title = chip.selector + (chip.alive === false ? '（已不存在）' : '');
    const tag = document.createElement('span');
    tag.className = 'viz-phi-chip-tag';
    tag.textContent = chip.tagName || 'ELEMENT';
    const label = document.createElement('span');
    label.className = 'viz-phi-chip-text';
    label.textContent = chip.text || chip.selector;
    main.appendChild(tag);
    main.appendChild(label);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'viz-phi-chip-x';
    x.dataset.idx = String(idx);
    x.title = '移除标签';
    x.setAttribute('aria-label', '移除标签');
    x.textContent = '×';
    box.appendChild(main);
    box.appendChild(x);
    wrap.appendChild(box);
  });
}

function _vizPhiRenderShots(mount, st) {
  const wrap = mount && mount.shots;
  if (!wrap) return;
  const list = Array.isArray(st.attachments) ? st.attachments : [];
  wrap.innerHTML = '';
  wrap.hidden = !list.length;
  list.forEach((shot, idx) => {
    const item = document.createElement('div');
    item.className = 'viz-phi-shot-item';
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'viz-phi-shot-thumb';
    thumb.dataset.idx = String(idx);
    thumb.title = shot.long ? '重新编辑长截图' : '重新标注';
    const img = document.createElement('img');
    img.src = shot.dataUrl;
    img.alt = shot.long ? '长截图附件' : '截图附件';
    img.loading = 'lazy';
    thumb.appendChild(img);
    if (shot.long) {
      const badge = document.createElement('span');
      badge.className = 'viz-phi-shot-badge';
      const n = Array.isArray(shot.segments) && shot.segments.length
        ? shot.segments.length
        : Math.max(1, Math.round(Number(shot.segmentCount) || 1));
      badge.textContent = '长图·' + n + '段';
      thumb.appendChild(badge);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'viz-phi-shot-x';
    x.dataset.idx = String(idx);
    x.title = '移除截图';
    x.setAttribute('aria-label', '移除截图');
    x.textContent = '×';
    item.appendChild(thumb);
    item.appendChild(x);
    wrap.appendChild(item);
  });
  if (list.length) {
    const problem = vizPhiShotPayloadProblem(list);
    if (problem) {
      const warn = document.createElement('div');
      warn.className = 'viz-phi-shots-warn';
      warn.setAttribute('role', 'alert');
      warn.textContent = problem;
      warn.title = problem;
      wrap.appendChild(warn);
    }
  }
}

function _vizPhiRenderErrors(mount, st) {
  const banner = mount.errorBanner;
  const bannerText = mount.errorText;
  const list = mount.errorList;
  const n = st.errors.length;
  if (banner) banner.hidden = !n;
  if (bannerText) bannerText.textContent = n ? ('检测到 ' + n + ' 个运行错误') : '';
  if (!list) return;
  if (!n) {
    list.hidden = true;
    list.innerHTML = '';
    return;
  }
  list.innerHTML = '';
  st.errors.forEach((err) => {
    const item = document.createElement('div');
    item.className = 'viz-phi-error-item';
    const title = document.createElement('div');
    title.className = 'viz-phi-error-msg';
    title.textContent = String(err.message || '未知错误');
    item.appendChild(title);
    if (err.stack) {
      const stack = document.createElement('pre');
      stack.className = 'viz-phi-error-stack';
      stack.textContent = String(err.stack);
      item.appendChild(stack);
    }
    list.appendChild(item);
  });
}

function _vizPhiGrowInput(input) {
  if (!input) return;
  input.style.height = 'auto';
  const max = 96;
  input.style.height = Math.min(input.scrollHeight, max) + 'px';
  input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
}

const VIZ_PHI_MODES = [
  { id: 'auto', label: '自动', placeholder: '提问或修改', title: '自动识别模式' },
  { id: 'qa', label: '问答', placeholder: '仅答疑，不会改图', title: '仅问答模式' },
  { id: 'fix', label: '改图', placeholder: '直接改图，跳过意图判断', title: '直接改图模式' },
];

function _vizPhiModeInfo(mode) {
  return VIZ_PHI_MODES.find((m) => m.id === mode) || VIZ_PHI_MODES[0];
}

function _vizPhiCycleMode(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const idx = VIZ_PHI_MODES.findIndex((m) => m.id === (st.mode || 'auto'));
  const next = VIZ_PHI_MODES[(idx + 1) % VIZ_PHI_MODES.length];
  st.mode = next.id;
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiRenderComposer(mount, st) {
  if (!mount) return;
  const pending = _vizPhiThreadPending(st);
  const modeInfo = _vizPhiModeInfo(st.mode);
  if (mount.modeBtn) {
    mount.modeBtn.textContent = modeInfo.label;
    mount.modeBtn.title = modeInfo.title;
    mount.modeBtn.dataset.mode = modeInfo.id;
    mount.modeBtn.disabled = pending;
  }
  if (mount.send) mount.send.disabled = pending;
  if (mount.stop) mount.stop.hidden = !pending;
  if (mount.undo) mount.undo.hidden = pending || !st.undoStack.length;
  if (mount.redo) mount.redo.hidden = pending || !(Array.isArray(st.redoStack) && st.redoStack.length);
  if (mount.compareBtn) {
    mount.compareBtn.hidden = pending || !st.undoStack.length;
    mount.compareBtn.classList.toggle('active', !!st.comparing);
    mount.compareBtn.textContent = st.comparing ? '回改后' : '对比';
    mount.compareBtn.title = st.comparing ? '退出对比' : '对比上一版';
  }
  if (mount.input) {
    mount.input.disabled = pending;
    if (!st.editing) mount.input.placeholder = modeInfo.placeholder;
  }
  if (mount.pick) mount.pick.classList.toggle('active', !!st.selectOn);
  if (mount.shotBtn) {
    mount.shotBtn.disabled = pending || st.shotPending;
    mount.shotBtn.classList.toggle('busy', !!st.shotPending);
    mount.shotBtn.title = st.shotPending ? '正在截图…' : '截图';
    mount.shotBtn.setAttribute('aria-label', mount.shotBtn.title);
  }
}

function _vizPhiToggleErrorList(mount) {
  if (!mount || !mount.errorList) return;
  mount.errorList.hidden = !mount.errorList.hidden;
}

// ===== 元素选择 =====
function _vizPhiActiveOrFirst(st) {
  if (_vizPhiActiveMount && _vizPhiActiveMount.vizId === st.vizId) return _vizPhiActiveMount;
  const list = _vizPhiMountsOf(st.vizId);
  return list.length ? list[0] : null;
}

function _vizPhiStartPick(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const ctx = _vizPhiResolveMount(mount);
  if (!ctx || !ctx.iframe) {
    if (typeof showToast === 'function') showToast('可视化还没加载好，稍后再试');
    return;
  }
  _vizPhiActiveMount = mount;
  st.selectOn = true;
  _vizPhiPostMount(mount, { op: 'select', on: true });
  _vizPhiRenderAll(st);
}

function _vizPhiStopPick(st, notifyBridge) {
  if (!st) return;
  const was = st.selectOn;
  st.selectOn = false;
  if (notifyBridge !== false && was) {
    _vizPhiMountsOf(st.vizId).forEach((mount) => _vizPhiPostMount(mount, { op: 'select', on: false }));
  }
  _vizPhiRenderAll(st);
}

function _vizPhiTogglePick(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  if (st.selectOn) _vizPhiStopPick(st, true);
  else _vizPhiStartPick(mount);
}

function _vizPhiHighlightChip(mount, idx) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const chip = st.chips[idx];
  if (!chip) return;
  _vizPhiPostMount(mount, { op: 'highlight', selector: chip.selector, scroll: true });
}

function _vizPhiRemoveChip(mount, idx) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  if (!Number.isFinite(idx)) return;
  st.chips.splice(idx, 1);
  _vizPhiSaveState(st);
  _vizPhiRenderAll(st);
}

function _vizPhiAddChip(st, raw) {
  const chip = _vizPhiChipFromRaw(raw, st.vizId);
  if (!chip) return null;
  const existing = st.chips.findIndex((c) => c.selector === chip.selector);
  if (existing >= 0) st.chips[existing] = chip;
  else st.chips.push(chip);
  while (st.chips.length > VIZ_PHI_MAX_CHIPS) st.chips.shift();
  _vizPhiSaveState(st);
  return chip;
}

