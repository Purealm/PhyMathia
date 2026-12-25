// @ts-check
// ===== 节点全屏划词快捷工具（2026-10-25 计划落地）=====
// 两层结构：动作层只此一份（本文件，在主应用里执行）；浮条 UI 两份——
// ①本页全屏阅读层（.graph-node-fs-overlay）一份，选区提取＋动作就地执行；
// ②新窗口预览页一份自包含脚本（_buildNodeFsPreviewScript 生成字符串，由
//   graph-custom._buildContentPreviewPage 塞进页面），按钮不直接干活，
//   postMessage 送回主应用执行同一套动作。
// 加载期零副作用：只注册监听，不读画布状态；画布函数全部运行期 typeof 守卫调用。
// 拍板记录：追问＝A 先预填再发；工具条三件＝追问/复制/查找（2026-10-25 真机反馈后
// 收窄，收藏公式与复制为引用已删；浏览器不允许后台页抢焦点——新窗口的追问输入行
// 落回预览页本地展开，拼好整句再过桥直发，不再假装「跳转回主应用」）。

// bold 过桥（2026-11-17）：预览窗是快照页，改原文只能回主应用写；复制/加粗的显示仍在页内完成。
// edit 过桥（2026-11-20）：渲染态编辑整篇写回——预览页只交编辑后的 DOM（innerHTML），
// 序列化/自检/写回全在主应用（node-fs-edit.js _nodeFsEditFromBridge），ack 带回成品 HTML
const NODE_FS_BRIDGE_ACTIONS = ['followup', 'search', 'bold', 'edit', 'tex'];
const NODE_FS_FOLLOWUP_DEFAULT = '请把这段再展开讲讲';
const NODE_FS_EXCERPT_MAX = 2000;   // 追问引文截断（超出标注「已取前 2000 字」）
const NODE_FS_EXCERPT_LINES = 3;    // 引文最多带 3 行
const NODE_FS_BRIDGE_TEXT_MAX = 20000; // 桥上文本上限（超限截断不报错）
const NODE_FS_SEARCH_SNIPPET_MAX = 120; // 在画布中查找：取选段前 120 字（整条公式的 LaTeX 本体常超 40，截半截必搜不中）

let _nfsBar = null;         // 浮条单例（出现即重建，收起即移除，不做显隐切换）
let _nfsState = null;       // { overlay, container, nodeId, nodeTitle, fullText, hasFormula, rect, expanded, quoteDropped }
let _nfsSelTimer = 0;
// 新窗口桥的接收端上下文：{ token, prevToken, nodeId, sessionId, title, win }，最近的在最前。
// 快照进 sessionStorage（不是 localStorage）：只在本标签页有效、刷新后仍在——
// 主应用一刷新就把预览窗全忘掉的话，那扇窗里所有追问都只能超时（2026-11-17 用户报）。
const NODE_FS_PREVIEW_CTX_STORE = 'phymathia_node_fs_preview_ctx';
const NODE_FS_PREVIEW_CTX_MAX = 4;
let _nfsPreviewCtxs = [];

// 追问「回答方式」（2026-11-17 用户报：浮条追问没有「直接回答／拆分分析」可挑）：
// 与画布追问卡同一套口径（graph-interact.submitDraftQuestion → startQuestionWorkflow 的
// followupRoute），三档 auto/analysis/direct；auto 只在总开关开时露面。选择沿用上一次
// （config.STORAGE_KEY_NODE_FS_ROUTE，跟账号走），省得每次划词都要重挑。
const NODE_FS_ROUTE_FALLBACK = 'phymathia_node_fs_followup_route';
let _nfsRoute = '';         // 本页懒加载一次，之后读这里（浮条出现即沿用，不反复读盘）

function _nodeFsRouteAutoEnabled() {
  return (typeof followupAutoRouteEnabled === 'function') ? followupAutoRouteEnabled() : false;
}

function _nodeFsRouteStoreKey() {
  return (typeof STORAGE_KEY_NODE_FS_ROUTE === 'string' && STORAGE_KEY_NODE_FS_ROUTE)
    ? STORAGE_KEY_NODE_FS_ROUTE : NODE_FS_ROUTE_FALLBACK;
}

// 当前该用哪一档（492 修，2026-11-19）：_nfsRoute 缓存的是**原始存值**（含 'auto'），
// 展示降级只发生在返回值上——此前总开关关着读到 saved='auto' 时把降级结果 'analysis'
// 写进了缓存，原始 'auto' 就丢了，之后再开总开关也不恢复（要刷新才回来），与画布
// 追问卡（每次现读原始存值）两处 UI 不一致。
function _nodeFsRouteCurrent() {
  const auto = _nodeFsRouteAutoEnabled();
  if (_nfsRoute !== 'direct' && _nfsRoute !== 'analysis' && _nfsRoute !== 'auto') {
    let saved = '';
    try { saved = String(localStorage.getItem(_nodeFsRouteStoreKey()) || '').toLowerCase(); } catch (e) { saved = ''; }
    _nfsRoute = (saved === 'direct' || saved === 'analysis' || saved === 'auto') ? saved : 'auto';
  }
  if (_nfsRoute === 'auto') return auto ? 'auto' : 'analysis';
  return _nfsRoute;
}

function _nodeFsRouteSet(route) {
  const next = String(route || '').toLowerCase();
  if (next !== 'direct' && next !== 'analysis' && !(next === 'auto' && _nodeFsRouteAutoEnabled())) return _nodeFsRouteCurrent();
  _nfsRoute = next;
  try { localStorage.setItem(_nodeFsRouteStoreKey(), next); } catch (e) { /* 配额满就只记在本页 */ }
  return _nfsRoute;
}

// ---------- 划词助手设置门控（2026-11-24 设置页，键与读函数在 config.js）----------
// 键名走 config.js 常量、缺失时用字面量兜底（与 _nodeFsRouteStoreKey 同款姿势）；
// 读函数缺席（极端沙箱）按开算＝默认行为不变。
function _nodeFsSelectionMasterOn() {
  const key = (typeof STORAGE_KEY_SELECTION_ASSISTANT === 'string' && STORAGE_KEY_SELECTION_ASSISTANT)
    ? STORAGE_KEY_SELECTION_ASSISTANT : 'phymathia_selection_assistant';
  return (typeof selectionPrefOn === 'function') ? selectionPrefOn(key) : true;
}
function _nodeFsScopeFullscreenOn() {
  const key = (typeof STORAGE_KEY_SELECTION_SCOPE_FULLSCREEN === 'string' && STORAGE_KEY_SELECTION_SCOPE_FULLSCREEN)
    ? STORAGE_KEY_SELECTION_SCOPE_FULLSCREEN : 'phymathia_selection_scope_fullscreen';
  return (typeof selectionPrefOn === 'function') ? selectionPrefOn(key) : true;
}
function _nodeFsScopePreviewOn() {
  const key = (typeof STORAGE_KEY_SELECTION_SCOPE_PREVIEW === 'string' && STORAGE_KEY_SELECTION_SCOPE_PREVIEW)
    ? STORAGE_KEY_SELECTION_SCOPE_PREVIEW : 'phymathia_selection_scope_preview';
  return (typeof selectionPrefOn === 'function') ? selectionPrefOn(key) : true;
}
// 预览窗浮条的总闸＝总开关 ∧ 「新窗口预览」位置（生成内嵌脚本时算好带过去）
function _nodeFsSelectionAllowedPreview() {
  return _nodeFsSelectionMasterOn() && _nodeFsScopePreviewOn();
}
// 四按钮各自开关；设置只做「要不要出现」，不绕过只读与节点资格闸
function _nodeFsActionOn(name) {
  return (typeof selectionActionOn === 'function') ? selectionActionOn(name) : true;
}
// 默认问句：设置页留空＝内置默认
function _nodeFsDefaultQuestion() {
  const custom = (typeof selectionQuestionText === 'function') ? selectionQuestionText() : '';
  return custom || NODE_FS_FOLLOWUP_DEFAULT;
}
// 引文行数：1/3/5（config 侧已归一），读不到回落本文件缺省 3
function _nodeFsExcerptLines() {
  return (typeof selectionQuoteLines === 'function') ? selectionQuoteLines() : NODE_FS_EXCERPT_LINES;
}

// 三枚胶囊的 HTML（本页浮条与预览页内嵌脚本同款文案／同款 title；类名各自前缀）
function _nodeFsRouteButtonsHtml(cls) {
  const cur = _nodeFsRouteCurrent();
  const btn = (route, label, hint) => '<button type="button" class="' + cls + '-btn' + (cur === route ? ' is-current' : '')
    + '" data-route="' + route + '" aria-pressed="' + (cur === route ? 'true' : 'false')
    + '" title="' + _nodeFsEscAttr(hint) + '">' + label + '</button>';
  return '<div class="' + cls + '" role="group" aria-label="回答方式">'
    + '<span class="' + cls + '-label">回答方式</span>'
    + (_nodeFsRouteAutoEnabled() ? btn('auto', '自动判断', '由 AI 判断：一句话能答清就直接回答') : '')
    + btn('analysis', '拆分分析', '先拆成子问题铺开分析')
    + btn('direct', '直接回答', '一次成文，不铺模块')
    + '</div>';
}

// ---------- 选区提取（KaTeX 还原 LaTeX） ----------

function _nodeFsClosestKatex(node) {
  let el = node && node.nodeType === 1 ? node : (node && node.parentElement);
  while (el) {
    if (el.classList && el.classList.contains('katex')) return el;
    el = el.parentElement;
  }
  return null;
}

function _nodeFsKatexTex(k) {
  const ann = k && k.querySelector ? k.querySelector('annotation[encoding="application/x-tex"]') : null;
  return ann ? String(ann.textContent || '') : '';
}

// 选区端点落在公式中间（半截 DOM）时扩成整条公式——宁可多带一个符号，不复制出
// 「a2+b2」这种残废（2026-10-25 拍板）。复制/追问引文与查找共用这一个扩公式口径。
function _nodeFsExpandRangeToFormulas(range) {
  let r = range;
  try {
    const sk = _nodeFsClosestKatex(range.startContainer);
    const ek = _nodeFsClosestKatex(range.endContainer);
    if (sk || ek) {
      r = range.cloneRange();
      if (sk) r.setStartBefore(sk);
      if (ek) r.setEndAfter(ek);
    }
  } catch (e) { /* 拿不到就按原样提取 */ }
  return r;
}

// fragment 里的 .katex 全换成 LaTeX 文本：withDollar=true → $...$ / $$...$$（复制与
// 追问引文，与胶囊「复制」同口径）；false → tex 本体不带定界符（查找用——索引侧
// _graphSearchPlainText 建索引时把 $ 剥成空格，只是「选区碰公式」时这里喂的两种口径
// 唯一的区别）。display 判定要看克隆节点自己：半截公式扩到 .katex 起止时片段里没有
// 祖先 .katex-display，只能靠 KaTeX MathML 的 <math display="block"> 认（否则 display
// 公式会被降级成 $...$）。
function _nodeFsKatexFragmentText(frag, withDollar) {
  if (frag && frag.querySelectorAll) {
    const ks = frag.querySelectorAll('.katex');
    for (let i = ks.length - 1; i >= 0; i--) {
      const k = ks[i];
      const tex = _nodeFsKatexTex(k);
      let repl = k.textContent || '';
      if (tex) {
        if (!withDollar) repl = tex;
        else {
          const display = (k.classList && k.classList.contains('katex-display'))
            || !!(k.closest && k.closest('.katex-display'))
            || !!(k.querySelector && k.querySelector('math[display="block"]'));
          repl = (display ? '$$' : '$') + tex + (display ? '$$' : '$');
        }
      }
      const tn = document.createTextNode(repl);
      if (k.replaceWith) k.replaceWith(tn);
      else if (k.parentNode) k.parentNode.replaceChild(tn, k);
    }
  }
  return String(frag ? frag.textContent || '' : '');
}

// 查找查询：选区碰到公式就喂 LaTeX 本体（整条公式；不带 $，与索引同形）。渲染字形
// （如「Ω→R2」＝\Omega\to\mathbb R^2 压平）与索引里的 LaTeX 子串匹配必然失配——
// 2026-10-31 T420 用户追问答疑时发现的洞。没碰公式的选段原样返回所选可见字符。
function _nodeFsPickSearchText(range) {
  let frag;
  try { frag = _nodeFsExpandRangeToFormulas(range).cloneContents(); } catch (e) { return ''; }
  if (!frag) return '';
  return _nodeFsKatexFragmentText(frag, false);
}

// 选区克隆成纯文本；.katex 用 annotation 里的 x-tex 还原成 $...$ / $$...$$。
// 返回 { text, searchText, rect }，rect 取最后一行（多行锚点）。
function _nodeFsPickSelection(container) {
  if (!container || !container.contains) return null;
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const r = _nodeFsExpandRangeToFormulas(range);
  let frag;
  try { frag = r.cloneContents(); } catch (e) { return null; }
  const text = _nodeFsKatexFragmentText(frag, true).replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 2) return null; // 至少 2 个字
  // 查找查询另提一份（碰公式扩整条取 tex 本体，见 _nodeFsPickSearchText），取不到再退复制文本
  const searchText = _nodeFsPickSearchText(range).replace(/\s+/g, ' ').trim() || text;
  let rect = null;
  try {
    const rects = r.getClientRects ? r.getClientRects() : [];
    rect = (rects && rects.length) ? rects[rects.length - 1] : r.getBoundingClientRect();
  } catch (e) { rect = null; }
  // range＝未扩公式的原选区（加粗要贴着用户真实选中那一段，不能带上整条公式）
  return { text, searchText, rect, range };
}

// 系统复制（Ctrl+C / 右键复制）：此前全站没有 copy 拦截，浏览器把 KaTeX 压扁成渲染
// 文本（`Ω→R2`），贴进画布搜索（索引存 LaTeX 本体）必然失配——2026-10-31 T420。
// 选区碰到 `.katex` 就按胶囊「复制」同款口径重写剪贴板纯文本（完整 $tex$/$$tex$$、
// 半截扩整条）；没碰公式返回空串＝不拦截，默认复制零变化。
function _nodeFsCopySelectionText() {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || !sel.rangeCount || sel.isCollapsed) return '';
  const range = sel.getRangeAt(0);
  try {
    if (!range.commonAncestorContainer || !document.contains(range.commonAncestorContainer)) return '';
  } catch (e) { return ''; }
  let frag = null;
  try { frag = range.cloneContents(); } catch (e) { return ''; }
  const hasFormula = !!(_nodeFsClosestKatex(range.startContainer)
    || _nodeFsClosestKatex(range.endContainer)
    || (frag && frag.querySelector && frag.querySelector('.katex')));
  if (!hasFormula) return '';
  let out = '';
  try { out = _nodeFsKatexFragmentText(_nodeFsExpandRangeToFormulas(range).cloneContents(), true); } catch (e) { return ''; }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

// 追问引文：掐头去尾空行 → 最多 N 行（设置页引文行数）→ 最多 2000 字，
// 返回 { excerpt, truncated, truncBy }。truncBy＝最后一刀切在哪（2026-11-24 设置页
// 口径）：'lines' 按行截断 / 'chars' 按字数截断——浮条的截断提示据此分
// 「已取前 N 行 / 已取前 2000 字」两种文案（行数超了字数也超时按字数说）。
function _nodeFsBuildExcerpt(text) {
  const lines = String(text || '').split('\n');
  while (lines.length && !lines[0].replace(/\s/g, '')) lines.shift();
  while (lines.length && !lines[lines.length - 1].replace(/\s/g, '')) lines.pop();
  const maxLines = _nodeFsExcerptLines();
  let truncated = false;
  let truncBy = '';
  if (lines.length > maxLines) { truncated = true; truncBy = 'lines'; }
  let excerpt = lines.slice(0, maxLines).join('\n');
  if (excerpt.length > NODE_FS_EXCERPT_MAX) {
    excerpt = excerpt.slice(0, NODE_FS_EXCERPT_MAX);
    truncated = true;
    truncBy = 'chars';
  }
  return { excerpt, truncated, truncBy };
}

// ---------- 浮条（本页全屏层用；预览页有自己的一份内嵌实现） ----------

function _nodeFsHideBar() {
  if (_nfsSelTimer) { clearTimeout(_nfsSelTimer); _nfsSelTimer = 0; }
  if (_nfsBar) { _nfsBar.remove(); _nfsBar = null; }
  _nfsState = null;
}

function _nodeFsButtonHtml(act, label, iconName, primary, title) {
  const t = title || label;
  const svg = (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG && UI_ICON_SVG[iconName]) || '';
  const extra = svg ? ' node-fs-btn--icon' : '';
  return '<button type="button" class="node-fs-btn' + (primary ? ' node-fs-btn--primary' : '') + extra
    + '" data-act="' + act + '" aria-label="' + t + '" title="' + t + '">'
    + (svg || '<span class="node-fs-btn-label">' + label + '</span>') + '</button>';
}

function _nodeFsShowBar(overlay, container, picked) {
  _nodeFsHideBar();
  const overlayNode = overlay || document.querySelector('.graph-node-fs-overlay');
  if (!overlayNode) return;
  const nodeId = (overlayNode.dataset && overlayNode.dataset.nodeFsId) || '';
  const nodeTitle = (overlayNode.dataset && overlayNode.dataset.nodeFsTitle) || '';
  _nfsState = {
    overlay: overlayNode,
    container,
    nodeId,
    nodeTitle,
    fullText: picked.text,
    searchText: picked.searchText || picked.text,
    rect: picked.rect,
    range: picked.range || null, // 加粗用：点按钮时系统选区可能已被清掉
    expanded: false,
    quoteDropped: false,
  };
  const readonly = typeof phyIsReadonly === 'function' && phyIsReadonly();
  const bar = document.createElement('div');
  bar.className = 'node-fs-bar aurora-glass aurora-glass--compact';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '划词快捷工具');
  // 三件平铺（2026-10-25 拍板收窄）：追问（主色，只读隐藏）/ 复制 / 查找（只读保留，
  // 搜索面板是读操作）。加粗（2026-11-17）＝会改内容的动作，只读与围栏模块都不给。
  // 按钮开关（2026-11-24 设置页）：设置只做「要不要出现」，不绕过只读与节点资格闸；
  // 四枚全被关时不出空浮条（设置侧已拦最后一枚，这里是历史脏数据兜底）。
  let html = '';
  if (!readonly && _nodeFsActionOn('followup')) html += _nodeFsButtonHtml('followup', '追问', 'question', true);
  if (_nodeFsActionOn('copy')) html += _nodeFsButtonHtml('copy', '复制', 'copy', false);
  if (!readonly && _nodeFsActionOn('bold') && _nodeFsBoldAvailable(typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null)) {
    // 加粗钮不写中文（2026-11-17 用户拍板，T507 并回）：一枚粗衬线 B，所见即「加粗」本身；
    // 语义留给 aria-label/title。按钮里只放这枚 B，不再叠图标或文字标签
    html += '<button type="button" class="node-fs-btn" data-act="bold" aria-label="加粗" '
      + 'title="选段加粗（粗体文字上再点一次取消）">'
      + '<span class="node-fs-btn-b" aria-hidden="true">B</span></button>';
  }
  if (_nodeFsActionOn('search')) html += _nodeFsButtonHtml('search', '查找', 'search', false, '在画布中查找');
  if (!html) { _nfsState = null; return; }
  bar.innerHTML = html;
  bar.style.visibility = 'hidden';
  overlayNode.appendChild(bar);
  _nfsBar = bar;
  _nodeFsPlaceBar(picked.rect);
  bar.style.visibility = '';
}

function _nodeFsPlaceBar(rect) {
  const bar = _nfsBar;
  if (!bar) return;
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  const bw = bar.offsetWidth || 160;
  const bh = bar.offsetHeight || 36;
  const anchorLeft = rect && Number.isFinite(rect.left) ? rect.left : 12;
  const anchorTop = rect && Number.isFinite(rect.top) ? rect.top : 24;
  const anchorBottom = rect && Number.isFinite(rect.bottom) ? rect.bottom : anchorTop + 24;
  let touch = false;
  try { touch = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches; } catch (e) { /* 桌面口径 */ }
  // 触摸端放选区上方，避开系统选择手柄；桌面优先下方 8px，空间不足翻上方；左右夹视口 8px
  let left = Math.min(Math.max(8, anchorLeft), Math.max(8, vw - bw - 8));
  let top = touch ? Math.max(8, anchorTop - bh - 8) : anchorBottom + 8;
  if (!touch && top + bh > vh - 8) top = Math.max(8, anchorTop - bh - 8);
  bar.style.left = left + 'px';
  bar.style.top = top + 'px';
}

function _nodeFsRunAction(act) {
  const st = _nfsState;
  const bar = _nfsBar;
  if (!st || !bar) return;
  // 首版漏写这枚分支：点「追问」整条落空、毫无反应（2026-10-25 真机事故）——
  // 冒烟已加回归断言（本文件与预览页脚本双端都必须把 followup 接到展开输入行）
  if (act === 'followup') { _nodeFsExpandInput(); return; }
  if (act === 'delquote') {
    st.quoteDropped = true;
    const row = bar.querySelector('.node-fs-quote-row');
    if (row) row.remove();
    return;
  }
  if (act === 'send') { _nodeFsSendFollowup(); return; }
  if (act === 'bold') { _nodeFsBoldInPage({ range: st.range }); return; }
  if (act === 'copy') { _nodeFsCopyText(st.fullText); _nodeFsHideBar(); return; }
  if (act === 'search') {
    _nodeFsSearchCanvas(st.searchText || st.fullText); // 查找用未扩公式选段（见 _nodeFsPickSearchText）
    _nodeFsHideBar();
    return;
  }
}

// 追问（A 拍板：先预填再发）——浮条原地展开输入行，不重建浮条（避免失焦）。
// 输入行是浮条的一部分：Esc/点外仍按「先收浮条再关全屏」整体收。
function _nodeFsExpandInput() {
  const st = _nfsState;
  const bar = _nfsBar;
  if (!st || !bar || st.expanded) return;
  st.expanded = true;
  bar.classList.add('node-fs-bar--expanded');
  const q = _nodeFsBuildExcerpt(st.fullText);
  // 截断提示分两种（2026-11-24 设置页口径）：行数超＝「已取前 N 行」、字数超＝「已取前 2000 字」
  const truncLabel = q.truncated
    ? (q.truncBy === 'chars' ? '已取前 ' + NODE_FS_EXCERPT_MAX + ' 字' : '已取前 ' + _nodeFsExcerptLines() + ' 行')
    : '';
  const chip = q.excerpt
    ? '<div class="node-fs-quote-row"><span class="node-fs-quote-chip" title="'
      + _nodeFsEscAttr(q.excerpt) + '">【聚焦选段】' + _nodeFsEscHtml(String(q.excerpt).replace(/\s+/g, ' ').slice(0, 60)) + '</span>'
      + '<button type="button" class="node-fs-quote-del" data-act="delquote" aria-label="移除引文" title="发送时不带这段引文">×</button></div>'
    : '';
  bar.innerHTML = chip
    + '<div class="node-fs-input-row">'
    + '<input type="text" class="node-fs-input" aria-label="追问内容" placeholder="想追问什么？（留空用默认问句）">'
    + (truncLabel ? '<span class="node-fs-trunc">' + truncLabel + '</span>' : '')
    + _nodeFsButtonHtml('send', '发送', 'send', true)
    + '</div>'
    + _nodeFsRouteButtonsHtml('node-fs-route');
  // 回答方式就地切换（不重建浮条：重画会把输入框里已打的字和焦点一起弄丢）
  const routeGroup = bar.querySelector('.node-fs-route');
  if (routeGroup) {
    routeGroup.addEventListener('click', ev => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-route]') : null;
      if (!btn || !routeGroup.contains(btn)) return;
      ev.preventDefault();
      const next = _nodeFsRouteSet(btn.getAttribute('data-route'));
      routeGroup.querySelectorAll('[data-route]').forEach(item => {
        const on = item.getAttribute('data-route') === next;
        item.classList.toggle('is-current', on);
        item.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      // 点胶囊不该把光标从输入框里赶走（按钮默认会拿到焦点）
      const back = bar.querySelector('.node-fs-input');
      if (back) back.focus();
    });
  }
  const input = bar.querySelector('.node-fs-input');
  if (input) {
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); _nodeFsSendFollowup(); }
    });
    input.focus();
  }
  _nodeFsPlaceBar(st.rect);
}

function _nodeFsComposeFollowup(question, quote) {
  if (!quote) return question;
  return question + '\n\n【聚焦选段】\n' + String(quote).split('\n').map(l => '> ' + l).join('\n');
}

function _nodeFsSendFollowup() {
  const st = _nfsState;
  const bar = _nfsBar;
  if (!st) return;
  const input = bar ? bar.querySelector('.node-fs-input') : null;
  const question = (((input && input.value) || '').trim()) || _nodeFsDefaultQuestion();
  const quote = st.quoteDropped ? '' : _nodeFsBuildExcerpt(st.fullText).excerpt;
  const composed = _nodeFsComposeFollowup(question, quote);
  const nodeId = st.nodeId;
  _nodeFsHideBar();
  if (typeof closeNodeFullscreen === 'function') closeNodeFullscreen(); // 镜头要回到画布
  const node = (nodeId && typeof _findGraphNode === 'function') ? _findGraphNode(nodeId) : null;
  if (!node) {
    if (typeof showToast === 'function') showToast('源节点已不在画布上，追问没有落点');
    return;
  }
  // 端口优先取「追问」族输出口（_branchSourcePort 同分支拓展口径），没有退 out-0
  const port = (typeof _branchSourcePort === 'function') ? _branchSourcePort(node, 'followup') : 'out-0';
  // 回答方式：与画布追问卡同一条 opts 通道（startQuestionWorkflow 侧还有一道
  // 总开关闸，auto 关时降级 analysis）——浮条这条追问过去不带 routeMode，
  // 一律按 analysis 走，用户没法在这里要「直接回答」（2026-11-17 补）
  const route = _nodeFsRouteCurrent();
  if (typeof window.startQuestionWorkflow === 'function') {
    window.startQuestionWorkflow(composed, { sourceNodeId: node.id, sourcePort: port, queueLabel: '追问', followupRoute: route });
  } else if (typeof showToast === 'function') {
    showToast('发送链暂不可用');
  }
}

// ---------- 动作层共用件（本页与桥接收端两路共用） ----------

function _nodeFsCopyText(text) {
  const value = String(text || '');
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  };
  const done = ok => { if (typeof showToast === 'function') showToast(ok ? '已复制' : '复制失败，请手动选择复制'); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(() => done(true), () => done(fallback()));
  } else {
    done(fallback());
  }
}

function _nodeFsSearchCanvas(text) {
  const q = String(text || '').replace(/\s+/g, ' ').trim().slice(0, NODE_FS_SEARCH_SNIPPET_MAX);
  if (typeof closeNodeFullscreen === 'function') closeNodeFullscreen(); // 搜索面板在画布层，别被全屏盖住
  if (typeof openGraphSearchPanel !== 'function') {
    if (typeof showToast === 'function') showToast('搜索面板未就绪');
    return;
  }
  openGraphSearchPanel();
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById('graphSearchInput'));
  if (input) input.value = q;
  if (typeof graphSearchInputChanged === 'function') graphSearchInputChanged(q); // 140ms 防抖后当场搜
}

// ---------- 主应用侧：新窗口桥接收端 ----------

function _nodeFsMintPreviewToken() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'nfs_' + crypto.randomUUID().replace(/-/g, '');
  } catch (e) { /* 非安全上下文走兜底 */ }
  return 'nfs_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

// 桥上下文表：按 token 认窗，不再只留一条。
// 2026-11-17 用户报「预览窗里追问，回我『主应用未响应，当前只能复制』」——两处病根：
// ①上下文只活在内存里，主应用一刷新（F5）就全丢，预览窗此后所有动作只能超时；
// ②单槽：开第二个预览窗会把第一个顶掉，先开的那个窗静默失效。
// 现在：最近 4 条并存、按 token 找回；快照写 sessionStorage（同标签页，刷新仍在），
// 刷新后第一条消息把窗口认回来（win=null 时不比对 source，只认 token）。
function _nodeFsPersistPreviewCtx() {
  try {
    if (typeof sessionStorage === 'undefined') return;
    // prevToken 必须一起落盘：超时后预览窗继续用旧 token，刷新恢复若不认旧 token，
    // e9534f8 加的兜底恰好在它要救的刷新场景里失效（2026-11-18）
    const slim = _nfsPreviewCtxs.map(c => ({ token: c.token, prevToken: c.prevToken || '', nodeId: c.nodeId, sessionId: c.sessionId, title: c.title }));
    sessionStorage.setItem(NODE_FS_PREVIEW_CTX_STORE, JSON.stringify(slim));
  } catch (e) { /* 存储被禁：退回纯内存，行为同旧版 */ }
}

function _nodeFsRestorePreviewCtx() {
  if (_nfsPreviewCtxs.length) return;
  try {
    if (typeof sessionStorage === 'undefined') return;
    const raw = sessionStorage.getItem(NODE_FS_PREVIEW_CTX_STORE);
    if (!raw) return;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    _nfsPreviewCtxs = arr.filter(c => c && typeof c.token === 'string' && c.token)
      .slice(0, NODE_FS_PREVIEW_CTX_MAX)
      .map(c => ({
        token: c.token, prevToken: String(c.prevToken || ''),
        nodeId: String(c.nodeId || ''), sessionId: String(c.sessionId || ''),
        title: String(c.title || ''), win: null,
      }));
  } catch (e) { /* 坏快照当没有 */ }
}

// openNodeNewWindow（graph-custom.js）在开窗前登记上下文，开窗成功后补 win 引用
function _setNodeFsPreviewCtx(ctx) {
  // 刷新后先开新窗的场景：登记前先把旧窗快照合并进来，否则表非空，
  // 消息处理器里的 restore 被「非空即回」挡住，旧窗永久失联（2026-11-18）
  _nodeFsRestorePreviewCtx();
  if (!ctx || typeof ctx.token !== 'string' || !ctx.token) {
    // 只丢弃刚登记的那一条（graph-custom 在弹窗被拦时紧跟着调用）：多窗并存时
    // 清空整表会把还开着的别的预览窗一起废掉
    _nfsPreviewCtxs = _nfsPreviewCtxs.slice(1);
    _nodeFsPersistPreviewCtx();
    return;
  }
  const token = ctx.token;
  const rest = _nfsPreviewCtxs.filter(c => c.token !== token);
  _nfsPreviewCtxs = [{
    token,
    prevToken: '',
    nodeId: String(ctx.nodeId || ''),
    sessionId: String(ctx.sessionId || ''),
    title: String(ctx.title || ''),
    win: ctx.win || null,
  }].concat(rest).slice(0, NODE_FS_PREVIEW_CTX_MAX);
  _nodeFsPersistPreviewCtx();
}

function _attachNodeFsPreviewWin(win, token) {
  // 486 连开两扇：登记与开窗各是一段异步，「第一个没绑窗的槽」不一定是这扇窗的——
  // 后登记的先开窗时，窗会绑到别人的槽上，加粗/追问跟着落到别的节点。带 token 时
  // 只认自己那条（prevToken 也认，与 _nodeFsPreviewCtxFor 同口径）；实在认不出
  // （快照被刷新重建等极端情形）才退回旧口径，别让窗从此失联。
  let target = null;
  if (typeof token === 'string' && token) {
    target = _nfsPreviewCtxs.find(c => c.token === token || c.prevToken === token) || null;
  }
  if (!target) target = _nfsPreviewCtxs.find(c => !c.win) || _nfsPreviewCtxs[0] || null;
  if (target) target.win = win || null;
}

// 按 token 找上下文：已绑过窗口的只认那一个窗口；刷新后重建的（win=null）用第一条消息认窗。
// prevToken 也认——预览页没收到 ack 里的 nextToken 时会继续用上一枚，不放行就等于永久失效。
function _nodeFsPreviewCtxFor(msgToken, source) {
  const t = typeof msgToken === 'string' ? msgToken : '';
  if (!t) return null;
  for (let i = 0; i < _nfsPreviewCtxs.length; i++) {
    const c = _nfsPreviewCtxs[i];
    if (c.token !== t && c.prevToken !== t) continue;
    if (c.win && c.win !== source) continue;
    if (!c.win) c.win = source || null;
    return c;
  }
  return null;
}

// 预览窗关掉后上下文失效（仅在存在活动预览窗时兜底清理）
setInterval(() => {
  if (!_nfsPreviewCtxs.length) return;
  const alive = _nfsPreviewCtxs.filter(c => !(c.win && c.win.closed));
  if (alive.length !== _nfsPreviewCtxs.length) {
    _nfsPreviewCtxs = alive;
    _nodeFsPersistPreviewCtx();
  }
}, 3000);

window.addEventListener('message', ev => {
  if (!ev.origin || ev.origin !== location.origin) return;
  const d = ev.data;
  if (!d || d.__phymathia !== 1 || d.kind !== 'node-fs-action') return;
  if (NODE_FS_BRIDGE_ACTIONS.indexOf(d.action) < 0) return; // 动作白名单
  _nodeFsRestorePreviewCtx(); // 刷新后的第一发：从 sessionStorage 把窗认回来
  const ctx = _nodeFsPreviewCtxFor(d.token, ev.source);
  if (!ctx) return; // 认不出这扇窗：不执行、不应答（预览侧会提示重开窗口）
  _nodeFsPreviewAction(d, ev.source, ctx);
});

// 桥动作执行＋应答收口（2026-11-20 从监听器拆出）：渲染态编辑（edit）要在主应用重渲
// 公式/mermaid/viz 再把成品 HTML 带回预览页，是异步的；其余动作零 await 立即落账。
// token 轮换与 ack 都收在这一处——异步分支 await 完照常走，预览窗中途关掉时
// postMessage 会抛、catch 吞掉即可。
async function _nodeFsPreviewAction(d, source, ctx) {
  const text = String(d.text || '').slice(0, NODE_FS_BRIDGE_TEXT_MAX);
  // 预览页选的回答方式：白名单外的值一律当没选（老预览窗的脚本根本不带这字段，
  // 那种情况回落到主应用这边记住的那一档）
  const route = (d.route === 'direct' || d.route === 'analysis'
    || (d.route === 'auto' && _nodeFsRouteAutoEnabled())) ? d.route : '';
  const node = (ctx.nodeId && typeof _findGraphNode === 'function') ? _findGraphNode(ctx.nodeId) : null;
  let ok = true;
  let message = '';
  let undo = false; // 取消加粗时带回预览页：那边要拆 <strong> 而不是再包一层（T507）
  let html = null;  // 渲染态编辑专用：写回后按成品重渲的正文（预览页零渲染逻辑，直接换）
  let sig = null;   // 渲染态编辑专用：保存后新原文指纹（591④，Ctrl+S 快存留编辑态用）
  if (d.action === 'tex') {
    // 公式渲染查询（591②，2026-11-25）：纯只读不写回，节点/会话都不强求——预览窗
    // 「确定」时的一次性渲染，成品 HTML 走 ack 的 html 字段带回（与 edit 同字段）
    const r = (typeof _nodeFsTexRenderBridge === 'function')
      ? _nodeFsTexRenderBridge(String(d.tex || ''), d.display === true)
      : null;
    ok = !!(r && r.ok);
    message = (r && r.message) || (!r ? '主应用执行失败' : '');
    if (ok) html = r.html;
  } else {
    if (!node) { ok = false; message = '源节点已不在画布上'; }
    else if (String(ctx.sessionId || '') !== String((typeof currentSessionId !== 'undefined' && currentSessionId) || '')) {
      ok = false; message = '请先切回原画布再继续'; // 不跨会话建点
    }
  }
  if (ok && d.action !== 'tex') {
    // 不抢焦点：后台标签页的 window.focus() 被浏览器一律忽略（2026-10-25 真机实测），
    // 动作就地执行、用户自己切回主应用看结果；ack 文案照实说，不写「已转到主应用」
    try {
      if (d.action === 'followup') { _nodeFsBridgedFollowup(node, text, route); message = '追问已发到主画布'; }
      else if (d.action === 'search') { _nodeFsBridgedSearch(text); message = '已在主应用打开画布搜索'; }
      else if (d.action === 'bold') {
        // 加粗要消歧：预览窗把选段前后的可见文字一起带过来（before/after），够挑准那一处；
        // inBold/bt＝预览页 DOM 里「选段整体在粗体元素里＋元素可见文字」，取消加粗靠它定向
        const res = _nodeFsBoldFromBridge(node, text,
          String(d.before || '').slice(0, 64), String(d.after || '').slice(0, 64),
          d.inBold === true, String(d.bt || '').slice(0, 400));
        ok = !!res.ok;
        message = res.message || '';
        undo = !!res.undo;
      }
      else if (d.action === 'edit') {
        // 整篇写回：校验＋写回全在主应用（同步段，node-fs-edit.js），ok 后成品重渲随 ack 回；
        // sig＝保存后新原文指纹（591④），预览窗 Ctrl+S 快存留编辑态时过下一轮对账用
        if (typeof _nodeFsEditFromBridge === 'function') {
          const res = _nodeFsEditFromBridge(node, d.html, d.srcSig);
          ok = !!res.ok;
          message = res.message || '';
          sig = res.sig || null;
          if (res.ok && typeof _nodeFsEditRenderFresh === 'function') {
            html = await _nodeFsEditRenderFresh(node, res.src);
          }
        } else { ok = false; message = '主应用执行失败'; }
      }
    } catch (e) { ok = false; message = '主应用执行失败'; }
  }
  // token 轮换：本轮消费掉，随 ack 发新的一枚；上一枚留作 prevToken 兜底
  // （预览页若没收到 ack，下一发仍用旧 token，不放行就等于自己把自己锁死）
  const nextToken = _nodeFsMintPreviewToken();
  ctx.prevToken = ctx.token;
  ctx.token = nextToken;
  _nodeFsPersistPreviewCtx();
  try {
    source.postMessage(
      // seq 原样回显：预览侧按序号认领自己的 ack，并发动作不再串台（2026-11-18）；
      // undo＝这次是取消加粗（T507），预览页好就地拆 <strong> 而不是再包一层；
      // html＝edit 的成品正文（其余动作恒 null）；sig＝edit 的新原文指纹（591④，恒 null）
      { kind: 'node-fs-ack', __phymathia: 1, token: d.token, seq: d.seq, ok, message, undo, nextToken, html, sig },
      location.origin,
    );
  } catch (e2) { /* 预览窗已关，无从应答 */ }
}

// 桥上追问：预览页里已把「问题＋【聚焦选段】引文」拼成整句送来——浏览器不允许后台
// 页抢焦点（「跳转回主应用」真机实测做不到，2026-10-25），追问输入行因此落回预览页
// 本地展开；这里收到整句后直接从源节点长链，不开全屏层、不抢屏
function _nodeFsBridgedFollowup(node, text, route) {
  const port = (typeof _branchSourcePort === 'function') ? _branchSourcePort(node, 'followup') : 'out-0';
  if (typeof window.startQuestionWorkflow === 'function') {
    window.startQuestionWorkflow(String(text || ''), {
      sourceNodeId: node.id,
      sourcePort: port,
      queueLabel: '追问',
      followupRoute: route || _nodeFsRouteCurrent(),
    });
  }
}

function _nodeFsBridgedSearch(text) {
  _nodeFsSearchCanvas(text);
}

// ---------- 本页全屏层接线（graph-custom.openNodeFullscreen 调用） ----------

function attachNodeFsSelectionBar(overlay) {
  // 监听是全局常驻的，这里只清上一轮残留（浮条随旧 overlay 移除，状态跟着清）
  _nodeFsHideBar();
}

function _nodeFsOnSelectionSettled() {
  const overlay = document.querySelector('.graph-node-fs-overlay');
  if (!overlay) { _nodeFsHideBar(); return; }
  // 设置门控（2026-11-24）：总开关或「本页全屏」位置关掉就不弹——改动即时生效，
  // 已开的浮条一并收掉；「新窗口预览」位置在生成内嵌脚本时判（下次开窗生效）
  if (!_nodeFsSelectionMasterOn() || !_nodeFsScopeFullscreenOn()) { _nodeFsHideBar(); return; }
  if (_nfsState && _nfsState.expanded) return; // 输入行展开时不重判（用户在打字）
  // 渲染态编辑中不弹浮条（2026-11-18）：划词是在改正文，追问/加粗那套动作会打架；
  // 退出编辑后浮条自动恢复
  if (typeof _nodeFsEditActive === 'function' && _nodeFsEditActive()) return;
  const content = overlay.querySelector('.graph-node-fs-content');
  if (!content) return;
  const picked = _nodeFsPickSelection(content);
  if (!picked) { _nodeFsHideBar(); return; }
  _nodeFsShowBar(overlay, content, picked);
}

// 系统复制拦截：只在选区碰公式时改写纯文本，其余复制不碰（event 不 preventDefault）
document.addEventListener('copy', ev => {
  if (!ev.clipboardData) return;
  const text = _nodeFsCopySelectionText();
  if (!text) return;
  try {
    ev.clipboardData.setData('text/plain', text);
    ev.preventDefault();
  } catch (e) { /* 不支持改写就让默认复制照旧 */ }
});

document.addEventListener('selectionchange', () => {
  if (_nfsSelTimer) clearTimeout(_nfsSelTimer);
  _nfsSelTimer = setTimeout(_nodeFsOnSelectionSettled, 180); // 停止变化 180ms 再查，拖选多行不闪
});

document.addEventListener('pointerdown', ev => {
  if (_nfsBar && !_nfsBar.contains(ev.target)) _nodeFsHideBar();
}, true);

document.addEventListener('click', ev => {
  if (!_nfsBar) return;
  const t = /** @type {HTMLElement | null} */ (ev.target);
  const btn = t && t.closest ? t.closest('[data-act]') : null;
  if (btn && _nfsBar.contains(btn)) {
    ev.preventDefault();
    _nodeFsRunAction(btn.getAttribute('data-act'));
  }
});

// Esc capture：先收浮条并断掉传播，ui.js 的「Esc 关全屏」这一轮就不触发——
// 第二次按 Esc 浮条已不在，才轮到关全屏
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Escape' || !_nfsBar) return;
  ev.preventDefault();
  ev.stopPropagation();
  _nodeFsHideBar();
}, true);

// scroll 不冒泡但 capture 能收到：正文滚动即收，浮条不遮刚读的那一行。
// 但浮条自己也会滚：追问输入框的字符一旦超过框宽，光标跟随会把 input 自身横向滚一下，
// 这枚 capture 监听照样收到（target 是 input），浮条当场自己关掉、打了一半的字全丢
// （2026-11-17 用户报「输入超过框长就自动关」）——来自浮条内部的滚动一律不算正文滚动。
document.addEventListener('scroll', ev => {
  if (!_nfsBar) return;
  const t = /** @type {Node | null} */ (ev.target);
  if (t && t.nodeType === 1 && _nfsBar.contains(t)) return;
  _nodeFsHideBar();
}, true);
// 同理，软键盘／窗口尺寸变化也收浮条；但**输入行展开时不收**（2026-11-17 同批排查）：
// 手机上点开追问输入框，键盘一弹就是一次 resize，一收浮条字都打不进去——改成跟一次摆位。
window.addEventListener('resize', () => {
  if (!_nfsBar) return;
  if (_nfsState && _nfsState.expanded) { _nodeFsPlaceBar(_nfsState.rect); return; }
  _nodeFsHideBar();
});
document.addEventListener('visibilitychange', () => { if (document.hidden && _nfsBar) _nodeFsHideBar(); });
