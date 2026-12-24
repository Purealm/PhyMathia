// @ts-check
// 拆自 viz-phi.js（核心常量、状态存储、会话线程与编辑计划）
// ===== Φ 可视化助手（2026-12-13，第 2.5 期：常驻形态） =====
// 交互式可视化旁边常驻一只 Φ：形象/动画复用 phi-pet.js（与主页面桌宠同一份），
// 默认折叠成只剩形象（2026-12-13 用户拍板：不再默认展开挡住可视化），点 Φ
// 展开/收起对话窗，拖 Φ 移动整个助手，位置按「vizId + 场景」记住。
// 2026-12-14 用户拍板：主页（画布/消息里的卡片）不显示可视化 Φ，主页只留主页面
// 自己的桌宠；这只 Φ 只在「节点全屏 / 可视化全屏 / 新窗口」出现——卡片那一份由
// _vizPhiCardScopeAllowed() 统一挡住，预览页（viz-preview.html）显式放行。
// 采集仍全部在 iframe 内的 _VIZ_PHI_BRIDGE（render.js）完成——iframe 是
// sandbox="allow-scripts" 无 allow-same-origin，父页面读不到里面；本文件只发指令、
// 收 postMessage、把结果变成标签/上下文。
//
// 场景（scope）：card＝画布/消息里的卡片；nodefs＝节点全屏；fullscreen＝可视化全屏。
// 同一 vizId 在多个场景出现时消息/标签/错误共用（state 按 vizId），位置各记各的。
//
// 缓存键：phymathia_viz_phi_<vizId>（config.js STORAGE_KEY_VIZ_PHI）。vizId 是本次
// 页面渲染期 id，刷新后卡片会重新分配——会话按卡片生命周期保存，不跨会话串。
//
// 第 3 期（2026-12-13）：改图写回已接——严格只走 html 槽（未配置直接提示、不回落），
// 改完写回归属消息的 ```html 块 + saveCurrentSession + 重渲染；撤销栈只存在内存
// （整页 HTML 太大，不落 localStorage）。
// 第 4 期（2026-12-13）：截图标注已接——桥内按需加载 SnapDOM 栅格化（沙箱内完成，
// 密码框/高亮框排除），父页面冻结画面、拖框选区后就地画框/箭头/文字，裁剪后变成
// 附图缩略图随消息走现有 images 通道。截图数据只存内存，不落 localStorage。
// 新标签页：写回经 window.vizPhiWriteBack（预览入口实现）→ postMessage 交回主页面。

const VIZ_PHI_MSG_TYPE = 'phymathia-viz-phi';
const VIZ_PHI_CMD_TYPE = 'phymathia-viz-phi-cmd';
// 2026-12-16：答疑源码上限改为压缩/过滤后的 4.8 万字符（原 2 万连 69% 普通卡都
// 装不下；模板卡另走内容单路径，不吃这个上限）。
const VIZ_PHI_MAX_HTML = 48000;
const VIZ_PHI_MAX_CHIPS = 5;        // 一张卡同时挂的元素标签上限
const VIZ_PHI_MAX_MESSAGES = 40;    // 每个会话的消息上限（只留最近）
const VIZ_PHI_MAX_THREADS = 12;     // 每张图最多保留的会话数（超出删最旧的非当前）
const VIZ_PHI_MAX_THREAD_TITLE = 30;    // 会话改名长度上限（与主页面 Φ 会话一致）
const VIZ_PHI_MAX_HISTORY_MSG = 4000;   // 同会话历史里单条助手消息字符上限
const VIZ_PHI_MAX_HISTORY_CHARS = 20000; // 同会话历史总预算（从新到旧累加）
const VIZ_PHI_MAX_FIX_HISTORY_MSG = 1500;   // 改图历史单条字符上限
const VIZ_PHI_MAX_FIX_HISTORY_CHARS = 8000; // 改图历史总预算（精简防噪音）
const VIZ_PHI_MAX_ERRORS = 20;      // 运行错误去重后上限
const VIZ_PHI_STREAM_PAINT_MS = 90; // 流式文字刷新节流
const VIZ_PHI_PET_SIZE = 86;        // 常驻 Φ 形象边长（px）＝主页面桌宠 108 的 80%，折叠/展开共用
const VIZ_PHI_WIN_W = 340;          // 对话窗默认宽（未测量时的兜底）
const VIZ_PHI_WIN_H = 420;          // 对话窗默认高（未测量时的兜底）
const VIZ_PHI_EDGE_MARGIN = 8;      // Φ 贴边/吸附后与锚点（卡片或视口）的边距
const VIZ_PHI_PANEL_GAP = 8;        // 对话窗与 Φ 之间的间隙
const VIZ_PHI_SNAP_PX = 28;         // 松手吸附阈值：边/角都在这个范围内吸齐
const VIZ_PHI_SCOPES = ['card', 'nodefs', 'fullscreen'];
const VIZ_PHI_MAX_SPEC = 30000;      // 内容单字符上限（与 viz-spec.js 的 VIZ_SPEC_MAX_JSON 对齐）
const VIZ_PHI_MAX_FIX_HTML = 120000; // 改图必须拿完整源码（截断就没法整体返回），超了明说
const VIZ_PHI_MAX_UNDO = 8;         // 撤销栈上限（内存态；每项是一整页 HTML）
const VIZ_PHI_MAX_SHOTS = 3;        // 一张卡同时挂的截图附件上限（缩略图条）
// 2026-12-16：编辑底图走高清 PNG，不再一回来就压到 1600；附件另压一份给模型。
const VIZ_PHI_SHOT_EDIT_MAX_EDGE = 4096;      // 编辑底图长边上限
const VIZ_PHI_SHOT_EDIT_MAX_PIXELS = 16000000; // 编辑底图像素上限（约 16MP）
const VIZ_PHI_SHOT_ATTACH_MAX_EDGE = 2400;    // 普通截图送模型的长边上限
const VIZ_PHI_SHOT_ATTACH_QUALITY = 0.9;      // 送模型 JPEG 质量（自适应降到塞得进 8M）
const VIZ_PHI_SHOT_ATTACH_MAX_WIDTH = 1800;   // 长图附件分段时的宽上限
const VIZ_PHI_SHOT_SEG_MAX_H = 1800;          // 长图单段最大高度
const VIZ_PHI_SHOT_SEG_MIN_H = 640;           // 长图单段最小高度
const VIZ_PHI_SHOT_DATAURL_MAX = 8000000;     // 服务端单图 b64 上限 8M
const VIZ_PHI_SHOT_RAW_MAX = 48000000;        // 内存编辑底图 dataURL 上限（不直接送服务端）
const VIZ_PHI_SHOT_LONG_MAX_PIXELS = 16000000; // 长图拼接像素上限
const VIZ_PHI_SHOT_MAX_IMAGES = 6;            // 服务端一次请求的图片张数上限
const VIZ_PHI_SHOT_LONG_MAX_H = 20000;        // 长图输出最大高度（像素）

const _vizPhiStates = new Map();    // vizId -> state
const _vizPhiMounts = new Map();    // `${scope}:${vizId}` -> mount
let _vizPhiActiveMount = null;      // 最近被点过/聚焦的常驻助手
let _vizPhiSyncTimer = 0;
let _vizPhiPlaceTimer = 0;
let _vizPhiObserver = null;
let _vizPhiInitDone = false;

// 2026-12-16：缓存键按跨刷新稳定的 convKey（= render.js 的 slotKey）编码，
// 旧 phymathia_viz_phi_<vizId> 键不迁移（本来随刷新作废）。
function vizPhiStorageKey(convKey) {
  const prefix = (typeof STORAGE_KEY_VIZ_PHI === 'string') ? STORAGE_KEY_VIZ_PHI : 'phymathia_viz_phi_';
  return prefix + encodeURIComponent(String(convKey || ''));
}

// convKey 解析优先级（2026-12-16）：预览页 provider → 换图显式指定 →
// render.js 的 _vizConvKey（首个归属）→ _vizOwner.convKey → 兜底 vizId
// （无归属场景仍可用，只是不跨刷新）。smoke 与真机都按这条链核对。
const _vizPhiConvOverrides = new Map();
function _vizPhiConvKeyFor(vizId) {
  const id = String(vizId || '');
  try {
    if (typeof window !== 'undefined' && typeof (/** @type {any} */ (window)).vizPhiConvKeyProvider === 'function') {
      const provided = (/** @type {any} */ (window)).vizPhiConvKeyProvider(id);
      if (typeof provided === 'string' && provided) return provided;
    }
  } catch (e) { /* provider 失败继续走主应用链路 */ }
  if (_vizPhiConvOverrides.has(id)) return _vizPhiConvOverrides.get(id);
  try {
    if (typeof _vizConvKey !== 'undefined' && _vizConvKey && _vizConvKey[id]) return String(_vizConvKey[id]);
  } catch (e) { /* 预览包没有 render.js 常量 */ }
  try {
    if (typeof _vizOwner !== 'undefined' && _vizOwner && _vizOwner[id] && _vizOwner[id].convKey) {
      return String(_vizOwner[id].convKey);
    }
  } catch (e) { /* 同上 */ }
  return id;
}

function vizPhiClamp(s, n) {
  const text = String(s == null ? '' : s);
  return text.length > n ? text.slice(0, n) + '…' : text;
}

// 会话标题（纯函数，冒烟直测）：取首条用户消息文本，换行/多空白压单空格，
// 去首尾，截 16 字符，超出加 …；无用户消息显示「新会话」。
function vizPhiThreadTitle(text) {
  const clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!clean) return '新会话';
  return clean.length > 16 ? clean.slice(0, 16) + '…' : clean;
}

// 会话改名口径（纯函数，冒烟直测）：压缩空白、去首尾、截 30 字符；空串返回 ''
// （调用方按「取消改名」保留旧标题，不把会话名改成空）。
function vizPhiThreadRenameTitle(text) {
  const clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return clean.slice(0, VIZ_PHI_MAX_THREAD_TITLE);
}

function _vizPhiScopeKey(vizId, scope) {
  return String(scope || 'card') + ':' + String(vizId || '');
}

// 主页卡片上不挂常驻 Φ（2026-12-14 用户拍板）：主页只留主页面自己的桌宠，
// 可视化 Φ 只在节点全屏 / 可视化全屏 / 新窗口三个场景出现。新窗口
// （viz-preview.html）在 head 里显式置 __PHYMATHIA_VIZ_PREVIEW=true 放行——
// 那里的 .viz-card 就是整个窗口，与主页卡片不是一回事。
function _vizPhiCardScopeAllowed() {
  return typeof window !== 'undefined' && (/** @type {any} */ (window)).__PHYMATHIA_VIZ_PREVIEW === true;
}


// ===== 会话编辑计划 / 历史拼装 / 回退（2026-12-16，纯函数与状态辅助） =====
// 编辑计划（纯函数，冒烟直测）：给定会话与要编辑的用户消息 id，算出截断点与
// 需回退的改图指令消息 id 列表。改图快照挂在触发它的用户消息 `_before` 上；
// 被截断区间（含本条）只要存在成功改图（助手 kind:'fix' 且非 error）或本条
// 本身是改图指令，就必须有快照；任一所需快照缺失 → ok:false no-snapshot。
function vizPhiEditPlan(thread, msgId) {
  const messages = Array.isArray(thread) ? thread
    : (thread && Array.isArray(thread.messages) ? thread.messages : []);
  const id = String(msgId || '');
  let idx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i] && messages[i].id === id) { idx = i; break; }
  }
  if (idx < 0) return { ok: false, removeFrom: -1, rollbackFixMsgIds: [], reason: 'not-found' };
  const target = messages[idx];
  if (!target || target.role !== 'user') {
    return { ok: false, removeFrom: -1, rollbackFixMsgIds: [], reason: 'not-user' };
  }
  if (target.streaming) return { ok: false, removeFrom: -1, rollbackFixMsgIds: [], reason: 'busy' };
  const rollbackFixMsgIds = [];
  const seen = {};
  for (let i = idx; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== 'assistant' || m.kind !== 'fix' || m.streaming) continue;
    let trigger = null;
    for (let j = i - 1; j >= idx; j--) {
      if (messages[j] && messages[j].role === 'user') { trigger = messages[j]; break; }
    }
    if (!trigger || !trigger._before) {
      return { ok: false, removeFrom: idx, rollbackFixMsgIds: [], reason: 'no-snapshot' };
    }
    if (!seen[trigger.id]) {
      seen[trigger.id] = true;
      rollbackFixMsgIds.push(trigger.id);
    }
  }
  // 本条是改图指令（如错误卡「帮我修」直接生成 kind:'fix' 的用户消息）也需快照
  if (target.kind === 'fix' && !seen[target.id]) {
    if (!target._before) return { ok: false, removeFrom: idx, rollbackFixMsgIds: [], reason: 'no-snapshot' };
    seen[target.id] = true;
    rollbackFixMsgIds.push(target.id);
  }
  return { ok: true, removeFrom: idx, rollbackFixMsgIds, reason: '' };
}

function _vizPhiFindMsgById(st, msgId) {
  const id = String(msgId || '');
  if (!st || !id) return null;
  const threads = Array.isArray(st.threads) ? st.threads : [];
  for (let t = 0; t < threads.length; t++) {
    const msgs = threads[t] && Array.isArray(threads[t].messages) ? threads[t].messages : [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i] && msgs[i].id === id) return msgs[i];
    }
  }
  return null;
}

function _vizPhiClearBeforeById(st, msgId) {
  const msg = _vizPhiFindMsgById(st, msgId);
  if (msg) delete msg._before;
}

// 改图快照与 undoStack 同生命周期：超过上限被挤出的旧条目也清掉对应 _before，
// 避免编辑旧消息时误以为还能回退。
function _vizPhiPushUndo(st, entry) {
  if (!st || !entry) return;
  if (!Array.isArray(st.undoStack)) st.undoStack = [];
  while (st.undoStack.length >= VIZ_PHI_MAX_UNDO) {
    const old = st.undoStack.shift();
    if (old && old.msgId) _vizPhiClearBeforeById(st, old.msgId);
  }
  st.undoStack.push(entry);
}

// 编辑含改图消息时的自动回退（从最晚的改图往前逐个写回改前快照）：
// 快照挂在触发改图的用户消息 `_before` 上（{kind:'html', html} 或 {kind:'spec', spec, raw}）。
async function vizPhiRollbackToBefore(st, fixMsgIds) {
  if (!st) return { ok: false, reason: 'writeback-failed' };
  const ids = Array.isArray(fixMsgIds) ? fixMsgIds : [];
  const entries = [];
  for (let i = 0; i < ids.length; i++) {
    const msg = _vizPhiFindMsgById(st, ids[i]);
    if (!msg || !msg._before) return { ok: false, reason: 'no-snapshot' };
    entries.push({ msg, snap: msg._before });
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const msg = entries[i].msg;
    const snap = entries[i].snap;
    let result = null;
    if (snap.kind === 'spec') {
      const current = vizPhiSpecForViz(st.vizId);
      if (!current) return { ok: false, reason: 'no-spec' };
      result = await vizPhiApplySpec(st, current, snap.spec);
    } else {
      const currentHtml = vizPhiHtmlForViz(st.vizId);
      result = await vizPhiApplyHtml(st, snap.html, currentHtml);
    }
    if (!result || !result.ok) {
      return { ok: false, reason: (result && result.reason) || 'writeback-failed' };
    }
    delete msg._before;
    st.undoStack = (Array.isArray(st.undoStack) ? st.undoStack : []).filter((e) => !(e && e.msgId === msg.id));
  }
  if (entries.length) {
    st.redoStack = [];
    st.comparing = false;
    _vizPhiClearErrors(st, true);
  }
  return { ok: true };
}

// 同会话多轮历史（2026-12-16，宽松版，纯函数，冒烟直测）：
// - 只取 role:user 与助手 kind:'qa'|'fix'（跳过 notice/error 与未完成 streaming）；
// - 助手单条截 4000 字（加 …），用户不截；总预算 20000 从新到旧累加，装不下停；
// - 当前提问（末尾 user 或 opts.beforeMessageId 指定）不混入历史；
// - 保持原顺序；开头若是孤立 assistant 丢弃。
function _vizPhiHistorySource(thread, opts) {
  const all = Array.isArray(thread) ? thread
    : (thread && Array.isArray(thread.messages) ? thread.messages : []);
  if (!all.length) return [];
  let list = all.slice();
  if (opts && opts.beforeMessageId) {
    const at = list.findIndex((m) => m && m.id === opts.beforeMessageId);
    if (at >= 0) list = list.slice(0, at);
  } else if (list.length && list[list.length - 1] && list[list.length - 1].role === 'user') {
    list.pop();
  }
  return list;
}

function _vizPhiHistoryBuild(thread, opts) {
  const list = _vizPhiHistorySource(thread, opts);
  const budget = (opts && Number.isFinite(Number(opts.maxChars)))
    ? Number(opts.maxChars) : VIZ_PHI_MAX_HISTORY_CHARS;
  const perMsg = (opts && Number.isFinite(Number(opts.maxMsgChars)))
    ? Number(opts.maxMsgChars) : VIZ_PHI_MAX_HISTORY_MSG;
  const entries = [];
  list.forEach((msg) => {
    if (!msg) return;
    if (msg.role === 'user') {
      entries.push({ role: 'user', content: String(msg.text || '') });
      return;
    }
    if (msg.role !== 'assistant' || (msg.kind !== 'qa' && msg.kind !== 'fix')) return;
    if (msg.streaming) return;
    let text = String(msg.text || '');
    if (text.length > perMsg) text = text.slice(0, perMsg) + '…';
    entries.push({ role: 'assistant', content: text, _fix: msg.kind === 'fix' });
  });
  let used = 0;
  let start = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const len = entries[i].content.length;
    if (used + len > budget) break;
    used += len;
    start = i;
  }
  const picked = entries.slice(start);
  while (picked.length && picked[0].role === 'assistant') picked.shift();
  const hasFix = picked.some((e) => !!e._fix);
  const messages = picked.map((e) => ({ role: e.role, content: e.content }));
  return { messages, hasFix };
}

function vizPhiHistoryMessages(thread, opts) {
  return _vizPhiHistoryBuild(thread, opts).messages;
}

function _vizPhiHistoryHasFix(thread, opts) {
  return _vizPhiHistoryBuild(thread, opts).hasFix;
}

// 改图历史（2026-12-18，纯函数，冒烟直测）：
// 预算更紧（默认 8000 / 单条 1500），跳过助手的改图套话（「已按你的要求改好…」等），
// 只留用户指令与答疑结论，避免给改图模型塞满噪音。
function _vizPhiFixHistoryBuild(thread, opts) {
  const list = _vizPhiHistorySource(thread, opts);
  const budget = (opts && Number.isFinite(Number(opts.maxChars)))
    ? Number(opts.maxChars) : VIZ_PHI_MAX_FIX_HISTORY_CHARS;
  const perMsg = (opts && Number.isFinite(Number(opts.maxMsgChars)))
    ? Number(opts.maxMsgChars) : VIZ_PHI_MAX_FIX_HISTORY_MSG;
  const boilerplateRe = /^(已按你的要求改好|已改好内容单|已改好，并交回主页面|已在本页改好)/;
  const entries = [];
  let hasFix = false;
  list.forEach((msg) => {
    if (!msg) return;
    if (msg.role === 'user') {
      entries.push({ role: 'user', content: String(msg.text || '') });
      return;
    }
    if (msg.role !== 'assistant' || msg.streaming) return;
    if (msg.kind === 'fix') {
      hasFix = true;
      const summary = String(msg.summary || '').trim();
      const raw = String(msg.text || '').trim();
      if (summary) {
        entries.push({ role: 'assistant', content: '（此前已执行修改：' + vizPhiClamp(summary, 200) + '）', _fix: true });
      } else if (raw && !boilerplateRe.test(raw)) {
        entries.push({ role: 'assistant', content: vizPhiClamp(raw, Math.min(perMsg, 300)), _fix: true });
      }
      return;
    }
    if (msg.kind !== 'qa') return;
    let text = String(msg.text || '');
    if (text.length > perMsg) text = text.slice(0, perMsg) + '…';
    entries.push({ role: 'assistant', content: text, _fix: false });
  });
  let used = 0;
  let start = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const len = entries[i].content.length;
    if (used + len > budget) break;
    used += len;
    start = i;
  }
  const picked = entries.slice(start);
  while (picked.length && picked[0].role === 'assistant') picked.shift();
  const messages = picked.map((e) => ({ role: e.role, content: e.content }));
  return { messages, hasFix: hasFix || picked.some((e) => !!e._fix) };
}

function vizPhiFixHistoryMessages(thread, opts) {
  return _vizPhiFixHistoryBuild(thread, opts).messages;
}

// ===== 状态（按 vizId 的内存态 + localStorage 会话） =====
function _vizPhiDefaultUi() {
  const ui = {};
  VIZ_PHI_SCOPES.forEach((scope) => {
    // 默认折叠：只露 Φ 形象，用户点一下才展开对话窗（不挡可视化内容）。
    ui[scope] = { x: null, y: null, collapsed: true };
  });
  return ui;
}

function _vizPhiNormalizeUi(raw) {
  const ui = _vizPhiDefaultUi();
  if (!raw || typeof raw !== 'object') return ui;
  VIZ_PHI_SCOPES.forEach((scope) => {
    const slot = raw[scope];
    if (!slot || typeof slot !== 'object') return;
    ui[scope].x = Number.isFinite(Number(slot.x)) ? Number(slot.x) : null;
    ui[scope].y = Number.isFinite(Number(slot.y)) ? Number(slot.y) : null;
    ui[scope].collapsed = !!slot.collapsed;
  });
  return ui;
}

function _vizPhiUiSlot(st, scope) {
  if (!st.ui) st.ui = _vizPhiDefaultUi();
  const key = VIZ_PHI_SCOPES.indexOf(scope) >= 0 ? scope : 'card';
  if (!st.ui[key]) st.ui[key] = { x: null, y: null, collapsed: true };
  return st.ui[key];
}

// ===== 会话线程（state v2，2026-12-16）=====
// 每张可视化可有多条会话（threads），各自 messages/pending/abort；cross-session
// 绝对隔离。新建超出上限自动删最旧的非当前会话（按 updatedAt）。
function _vizPhiNewThreadId() {
  return 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function _vizPhiNewMsgId(st) {
  if (!st) return 'm_' + Date.now().toString(36);
  st._msgSeq = (Number(st._msgSeq) || 0) + 1;
  return 'm_' + st._msgSeq;
}

function _vizPhiTitleFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].role === 'user') return vizPhiThreadTitle(list[i].text);
  }
  return '新会话';
}

function _vizPhiCreateThread(title) {
  const now = Date.now();
  return {
    id: _vizPhiNewThreadId(),
    title: title || '新会话',
    titleCustom: false,
    at: now,
    updatedAt: now,
    messages: [],
    pending: false,
    abort: null,
  };
}

function _vizPhiActiveThread(st) {
  if (!st) return null;
  if (!Array.isArray(st.threads)) st.threads = [];
  let thread = st.threads.find((t) => t && t.id === st.activeThreadId);
  if (!thread) {
    thread = st.threads.length ? st.threads[0] : null;
    if (!thread) {
      thread = _vizPhiCreateThread('新会话');
      st.threads.push(thread);
    }
    st.activeThreadId = thread.id;
  }
  return thread;
}

function _vizPhiThreadPending(st) {
  const thread = _vizPhiActiveThread(st);
  return !!(thread && thread.pending);
}

function _vizPhiTrimThreads(st) {
  if (!st || !Array.isArray(st.threads)) return;
  while (st.threads.length > VIZ_PHI_MAX_THREADS) {
    let victim = null;
    st.threads.forEach((t) => {
      if (!t || t.id === st.activeThreadId) return;
      const older = !victim || (Number(t.updatedAt) || Number(t.at) || 0) < (Number(victim.updatedAt) || Number(victim.at) || 0);
      if (older) victim = t;
    });
    if (!victim) break;
    st.threads = st.threads.filter((t) => t !== victim);
  }
}

function _vizPhiLastUserMessage(thread) {
  const list = thread && Array.isArray(thread.messages) ? thread.messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'user') return list[i];
  }
  return null;
}

function _vizPhiPushMessage(st, thread, msg) {
  if (!st || !msg) return msg;
  if (!thread) thread = _vizPhiActiveThread(st);
  if (!thread) return msg;
  if (!msg.id) msg.id = _vizPhiNewMsgId(st);
  if (!Array.isArray(thread.messages)) thread.messages = [];
  thread.messages.push(msg);
  while (thread.messages.length > VIZ_PHI_MAX_MESSAGES) thread.messages.shift();
  thread.updatedAt = Date.now();
  if (!thread.at) thread.at = thread.updatedAt;
  if (msg.role === 'user' && !thread.titleCustom && (!thread.title || thread.title === '新会话')) {
    thread.title = vizPhiThreadTitle(msg.text);
  }
  return msg;
}

function _vizPhiNormalizeMessageList(list) {
  const arr = Array.isArray(list) ? list : [];
  const out = [];
  arr.slice(-VIZ_PHI_MAX_MESSAGES).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const role = raw.role === 'user' ? 'user' : 'assistant';
    const msg = {
      role,
      id: (typeof raw.id === 'string' && raw.id) ? raw.id : '',
      text: String(raw.text == null ? '' : raw.text),
      at: Number(raw.at) || 0,
    };
    if (role === 'user') {
      msg.kind = raw.kind === 'fix' ? 'fix' : 'qa';
      msg.chips = Array.isArray(raw.chips) ? raw.chips.filter(Boolean).map((c) => ({
        tagName: String((c && c.tagName) || ''),
        text: String((c && c.text) || ''),
        selector: String((c && c.selector) || ''),
        alive: !(c && c.alive === false),
      })) : [];
      msg.shots = vizPhiShotMeta(raw.shots || []);
    } else {
      msg.kind = (raw.kind === 'fix' || raw.kind === 'notice' || raw.kind === 'error') ? raw.kind : 'qa';
    }
    out.push(msg);
  });
  return out;
}

function _vizPhiNormalizeStored(data) {
  const out = { threads: [], active: '', chips: [], errors: [], ui: _vizPhiDefaultUi() };
  if (!data || typeof data !== 'object') return out;
  if (Array.isArray(data.threads)) {
    data.threads.forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const messages = _vizPhiNormalizeMessageList(raw.messages);
      out.threads.push({
        id: String(raw.id || '') || _vizPhiNewThreadId(),
        title: String(raw.title || '').trim() || _vizPhiTitleFromMessages(messages),
        titleCustom: !!raw.titleCustom,
        at: Number(raw.at) || 0,
        updatedAt: Number(raw.updatedAt) || Number(raw.at) || 0,
        messages,
        pending: false,
        abort: null,
      });
    });
    out.active = String(data.active || '');
  } else if (Array.isArray(data.messages)) {
    // 旧格式 {messages, chips, errors, ui} → 包成一条 t_default 会话
    const messages = _vizPhiNormalizeMessageList(data.messages);
    out.threads.push({
      id: 't_default',
      title: _vizPhiTitleFromMessages(messages),
      titleCustom: false,
      at: 0,
      updatedAt: 0,
      messages,
      pending: false,
      abort: null,
    });
    out.active = 't_default';
  }
  if (Array.isArray(data.chips)) out.chips = data.chips.slice(-VIZ_PHI_MAX_CHIPS);
  if (Array.isArray(data.errors)) out.errors = data.errors.slice(-VIZ_PHI_MAX_ERRORS);
  out.mode = (data.mode === 'qa' || data.mode === 'fix') ? data.mode : 'auto';
  out.ui = _vizPhiNormalizeUi(data.ui);
  return out;
}

function _vizPhiAssignIds(st) {
  if (!st) return;
  let seq = 0;
  (st.threads || []).forEach((t) => {
    (t.messages || []).forEach((m) => {
      const match = /^m_(\d+)$/.exec(String((m && m.id) || ''));
      if (match) seq = Math.max(seq, Number(match[1]));
    });
  });
  st._msgSeq = seq;
  (st.threads || []).forEach((t) => {
    (t.messages || []).forEach((m) => {
      if (m && !m.id) m.id = _vizPhiNewMsgId(st);
    });
  });
}

function _vizPhiAdoptParsed(st, parsed) {
  if (!st || !parsed) return;
  st.threads = Array.isArray(parsed.threads) ? parsed.threads : [];
  if (!st.threads.length) {
    const thread = _vizPhiCreateThread('新会话');
    st.threads.push(thread);
    st.activeThreadId = thread.id;
  } else if (parsed.active && st.threads.some((t) => t && t.id === parsed.active)) {
    st.activeThreadId = parsed.active;
  } else {
    let best = st.threads[0];
    st.threads.forEach((t) => {
      if ((Number(t && t.updatedAt) || 0) > (Number(best && best.updatedAt) || 0)) best = t;
    });
    st.activeThreadId = best ? best.id : '';
  }
  st.chips = Array.isArray(parsed.chips) ? parsed.chips : [];
  st.errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  st.errorKeys = new Set();
  st.errors.forEach((e) => st.errorKeys.add(_vizPhiErrorKey(e)));
  st.mode = (parsed.mode === 'qa' || parsed.mode === 'fix') ? parsed.mode : 'auto';
  st.ui = parsed.ui || _vizPhiDefaultUi();
}

function _vizPhiState(vizId) {
  const id = String(vizId || '');
  let st = _vizPhiStates.get(id);
  if (st) return st;
  const convKey = _vizPhiConvKeyFor(id);
  st = {
    vizId: id,
    convKey,
    threads: [],
    activeThreadId: '',
    chips: [],
    undoStack: [],
    redoStack: [],
    mode: 'auto',
    comparing: false,
    docGen: 0,
    _awaitingReadyGen: 0,
    _postFixCheck: null,
    errors: [],
    errorKeys: new Set(),
    // 截图附件（第 4 期）：只存内存，不落盘——一张 1600px JPEG 的 dataURL 就有几百 KB，
    // 写 localStorage 会撞配额（与 undoStack 同一口径）。
    attachments: [],
    shotPending: false,
    shotTimer: 0,
    ui: _vizPhiDefaultUi(),
    ready: false,
    selectOn: false,
    petMode: 'idle',
    celebrateTimer: 0,
    editing: null,        // 仅内存：{ threadId, msgId }
    renamingThreadId: '', // 仅内存：会话列表里正在改名的会话 id
    sourceHint: '',       // 仅内存：上次答疑源码被省略时的提示文案
    _msgSeq: 0,
  };
  let data = null;
  try {
    const raw = localStorage.getItem(vizPhiStorageKey(convKey));
    if (raw) data = JSON.parse(raw);
  } catch (e) { data = null; }
  const parsed = _vizPhiNormalizeStored(data);
  _vizPhiAdoptParsed(st, parsed);
  _vizPhiAssignIds(st);
  _vizPhiTrimThreads(st);
  _vizPhiStates.set(id, st);
  return st;
}

function _vizPhiErrorKey(e) {
  return String((e && e.message) || '') + '|' + String((e && e.stack) || '').slice(0, 200);
}

function _vizPhiMessageForStorage(msg) {
  const role = (msg && msg.role === 'user') ? 'user' : 'assistant';
  const out = {
    role,
    id: String((msg && msg.id) || ''),
    text: String((msg && msg.text == null) ? '' : msg.text),
    at: Number(msg && msg.at) || 0,
  };
  if (role === 'user') {
    out.kind = (msg && msg.kind === 'fix') ? 'fix' : 'qa';
    out.chips = Array.isArray(msg.chips) ? msg.chips.map((c) => ({
      tagName: String((c && c.tagName) || ''),
      text: String((c && c.text) || ''),
      selector: String((c && c.selector) || ''),
      alive: !(c && c.alive === false),
    })) : [];
    out.shots = vizPhiShotMeta(msg.shots || []);
  } else {
    out.kind = (msg && msg.kind) || 'qa';
  }
  return out;
}

function _vizPhiSaveState(st) {
  if (!st) return;
  try {
    const key = vizPhiStorageKey(st.convKey || st.vizId);
    const threads = (Array.isArray(st.threads) ? st.threads : []).slice(0, VIZ_PHI_MAX_THREADS).map((t) => ({
      id: String((t && t.id) || ''),
      title: String((t && t.title) || '').trim() || _vizPhiTitleFromMessages(t && t.messages),
      titleCustom: !!(t && t.titleCustom),
      at: Number(t && t.at) || 0,
      updatedAt: Number(t && t.updatedAt) || Number(t && t.at) || 0,
      messages: (Array.isArray(t && t.messages) ? t.messages : [])
        .slice(-VIZ_PHI_MAX_MESSAGES).map(_vizPhiMessageForStorage),
    }));
    localStorage.setItem(key, JSON.stringify({
      v: 2,
      active: String(st.activeThreadId || ''),
      threads,
      chips: (st.chips || []).slice(-VIZ_PHI_MAX_CHIPS),
      errors: (st.errors || []).slice(-VIZ_PHI_MAX_ERRORS),
      mode: (st.mode === 'qa' || st.mode === 'fix') ? st.mode : 'auto',
      ui: st.ui,
    }));
  } catch (e) { /* 配额满/只读：面板照常工作，不落盘 */ }
}

