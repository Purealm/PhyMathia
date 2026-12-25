// @ts-check
// 节点全屏划词快捷工具：选段加粗与原文定位（自 node-fs-toolbar.js 拆出，纯搬家）

// ---------- 选段加粗（2026-11-17 用户拍板：不是只改显示，是改内容） ----------
// 用户要的动作＝「选中一段 → 用 ** 包住 → 存回节点原文」，重开全屏、画布卡片都该是粗体。
// 难点全在**把渲染后的可见文字映射回 Markdown 原文下标**：两层全屏吃的是已渲染 HTML，
// 原文里散布着 `**`、<formula>、链接语法，选中文字与原文并不同形。
// 做法：两侧同管归一（去 * ` ~、标签与 <formula>/\( \) 折成 $、空白压单空格）只用于
// 比对，插入下标永远取自原串的 map。定位不到就如实拒绝，绝不「看着变粗、重开就没了」。
// 取消加粗（T507，2026-11-17 用户报「已有加粗去不掉」）：选段整体落在一个粗体元素里就先试拆
// ——就近找成对的 **/__/<strong> 标签，找到就整段拆掉（选段只盖住粗体的一部分时也拆
// 整段：加粗是成段的，取消也整段取消）；找不到成对标记就如实拒绝，绝不往粗体里再套
// 一层 **。按钮同步拍板：不写中文，一枚粗衬线 B（本页浮条与预览页同款）。

const NODE_FS_BOLD_CTX = 12;       // 消歧上下文：去空白后正/后各取 12 字
const NODE_FS_BOLD_HITS_MAX = 40;  // 同一段文字出现太多次就不必再挑了（取最佳分）

// Markdown 原文 → 可比对串 + 下标映射。map[i] 是可比对串第 i 个字符在原文的下标。
function _nodeFsBoldScan(src) {
  const s = String(src || '');
  const out = [];
  const map = [];
  const push = (ch, idx) => { out.push(ch); map.push(idx); };
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch === '<') {
      const rest = s.slice(i);
      let m = /^<formula\b[^>]*>/i.exec(rest);
      if (m) { push('$', i); i += m[0].length - 1; continue; }     // 行内公式：起点折成 $
      m = /^<\/formula\s*>/i.exec(rest);
      if (m) {                                                     // 收尾封口（不重复 $$）
        if (out.length && out[out.length - 1] !== '$') push('$', i);
        i += m[0].length - 1; continue;
      }
      m = /^<\/?[A-Za-z][A-Za-z0-9_-]*(\s[^>]*)?>/.exec(rest);      // 其余 XML 标签：渲染后看不见
      if (m) { i += m[0].length - 1; continue; }
    }
    if (ch === '\\' && (s.charAt(i + 1) === '(' || s.charAt(i + 1) === ')')) {
      push('$', i); i += 1; continue;                              // \( \) 同折成 $
    }
    if (ch === '*' || ch === '`' || ch === '~') continue;          // 强调/代码符：渲染后不显形
    if (/\s/.test(ch)) {
      if (!out.length || out[out.length - 1] === ' ') continue;     // 空白压成单个空格
      push(' ', i); continue;
    }
    push(ch, i);
  }
  return { text: out.join(''), map };
}

function _nodeFsBoldCommonSuffix(a, b) {
  const max = Math.min(a.length, b.length, NODE_FS_BOLD_CTX);
  let n = 0;
  while (n < max && a.charAt(a.length - 1 - n) === b.charAt(b.length - 1 - n)) n++;
  return n;
}

function _nodeFsBoldCommonPrefix(a, b) {
  const max = Math.min(a.length, b.length, NODE_FS_BOLD_CTX);
  let n = 0;
  while (n < max && a.charAt(n) === b.charAt(n)) n++;
  return n;
}

// 同一段文字可能出现多次：用选区前后的可见文字挑最像的那一处（拿不到上下文就取第一处）。
// 上下文在手还打平＝分不出是哪一处——如实拒绝（{ambiguous:true}），猜第一处会加粗
// 错字（485）：公式旁的选区曾被 KaTeX 双份文本污染上下文，两处打平后落在了前一处。
function _nodeFsBoldLocate(src, selText, ctx) {
  const index = _nodeFsBoldScan(src);
  const q = _nodeFsBoldScan(selText).text.replace(/^ | $/g, '');
  if (!q) return null;
  const hits = [];
  let from = 0;
  while (hits.length < NODE_FS_BOLD_HITS_MAX) {
    const at = index.text.indexOf(q, from);
    if (at < 0) break;
    hits.push(at);
    from = at + 1;
  }
  if (!hits.length) return null;
  const before = String((ctx && ctx.before) || '').replace(/\s+/g, '');
  const after = String((ctx && ctx.after) || '').replace(/\s+/g, '');
  let best = hits[0];
  let bestScore = -1;
  let tied = false;
  hits.forEach(at => {
    const score = _nodeFsBoldCommonSuffix(before, index.text.slice(0, at).replace(/ /g, ''))
      + _nodeFsBoldCommonPrefix(after, index.text.slice(at + q.length).replace(/ /g, ''));
    if (score > bestScore) { bestScore = score; best = at; tied = false; }
    else if (score === bestScore) tied = true;
  });
  if (tied && (before || after)) return { ambiguous: true };
  const start = index.map[best];
  const end = index.map[best + q.length - 1] + 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

// 能插不能插：挨着已有格式、跨空行、落在代码里都不碰——宁可拒绝，不制造半对 **
function _nodeFsBoldBlockedReason(src, span) {
  const s = String(src || '');
  const start = span.start;
  const end = span.end;
  const near = s.slice(Math.max(0, start - 1), Math.min(s.length, end + 1));
  if (/[*`~]/.test(near)) return '选段挨着已有格式（加粗/斜体/代码），换个范围再试';
  if (/\n[ \t]*\n/.test(s.slice(start, end))) return '一次只加粗一段，请单独选一段';
  if (((s.slice(0, start).match(/^\s*```/gm) || []).length) % 2 === 1) return '代码块里不加粗';
  const lineStart = s.lastIndexOf('\n', start - 1) + 1;
  if (((s.slice(lineStart, start).match(/`/g) || []).length) % 2 === 1) return '行内代码里不加粗';
  return '';
}

// 选段是否整体落在一个粗体元素（<strong>/<b>）里：是则这次点击是「取消加粗」。
// 两端必须在同一个元素里——跨出粗体边界的选区不算（那归「挨着已有格式」的拒绝口径管）
function _nodeFsBoldDomStrong(range) {
  try {
    const sc = range.startContainer;
    const startEl = sc && sc.nodeType === 1 ? sc : (sc && sc.parentElement);
    const strong = startEl && startEl.closest ? startEl.closest('strong, b') : null;
    if (!strong) return null;
    const ec = range.endContainer;
    const endEl = ec && ec.nodeType === 1 ? ec : (ec && ec.parentElement);
    if (!endEl || !strong.contains(endEl)) return null;
    return strong;
  } catch (e) { return null; }
}

// 选段外层若包着成对的粗体标记就去掉，返回去掉后的新原文；拆不到（没有/配不上对）
// 返回 null。三种原文形态都认：**…**（***…*** 只剥粗那一层、斜体保留）、__…__（只认
// 整段紧贴）、<strong>/<b> 直写标签（AI 偶尔不给 ** 直接给标签）。
// ** 不裸配：就近取选段前最近的开 ** 与后最近的闭 **，但开口必须顶着行首/空白/另一个
// *（否则多半是隔壁一句的闭符，如「**甲** *乙*」里选乙），再拿粗体元素的可见文字跟
// 标记内原文对形——「**甲** x __重点__ y **乙**」这种隔山错配在这里拦下。宁可拒绝不拆错。
function _nodeFsBoldUnmark(src, span, boldText) {
  const s = String(src || '');
  const want = String(boldText || '').replace(/\s+/g, '');
  const cut = (a, b, c, d) => s.slice(0, a) + s.slice(b, c) + s.slice(d); // 掐头去尾留内容
  // __…__：下划线族只认紧贴两侧的整段（半截选中的就近配对误伤面大，不认）
  if (span.start >= 2 && s.slice(span.start - 2, span.start) === '__'
    && s.slice(span.end, span.end + 2) === '__') {
    return cut(span.start - 2, span.start, span.end, span.end + 2);
  }
  const po = s.lastIndexOf('**', span.start);
  if (po >= 0 && /\S/.test(s.charAt(po + 2))
    && (po === 0 || /\s/.test(s.charAt(po - 1)) || s.charAt(po - 1) === '*')) {
    const pc = s.indexOf('**', span.end);
    if (pc >= po + 3 && /\S/.test(s.charAt(pc - 1))
      && (!want || _nodeFsBoldScan(s.slice(po + 2, pc)).text.replace(/\s+/g, '') === want)) {
      return cut(po, po + 2, pc, pc + 2);
    }
  }
  const openM = /<(strong|b)>$/i.exec(s.slice(Math.max(0, span.start - 8), span.start));
  const closeM = /^<\/(strong|b)\s*>/i.exec(s.slice(span.end, span.end + 10));
  if (openM && closeM && openM[1].toLowerCase() === closeM[1].toLowerCase()) {
    return cut(span.start - openM[0].length, span.start, span.end, span.end + closeM[0].length);
  }
  return null;
}

// 拆 <strong>/<b>：子节点放回原位再合并相邻文本节点——显示层就地跟上原文，不用重渲染
function _nodeFsBoldUnwrapEl(el) {
  try {
    const parent = el.parentNode;
    if (!parent) return false;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    if (parent.normalize) parent.normalize();
    return true;
  } catch (e) { return false; }
}

// 忙态闸（2026-11-18）：节点正在生成时正文还在长——此刻写覆盖/自定义内容会把
// 流式尾巴永久遮蔽（读回自检读的是刚写的覆盖、恒过），还会落盘。渲染态编辑
// 共用这条写回链，同闸。口径同画布置灰（graph-render.js regenBusy）：自身 busy＋重生成名单
function _nodeFsNodeBusy(node) {
  if (!node) return false;
  const state = typeof _graphState === 'function' ? _graphState() : null;
  const live = state ? (state.nodes || []).find(n => n && n.id === node.id) : null;
  if ((live || node).busy) return true;
  if (typeof _regeneratingNodes !== 'undefined' && _regeneratingNodes && _regeneratingNodes.has(node.id)) return true;
  return false;
}

// 内容住哪儿：自己写的（customNodes）改 content；AI 回答/模块改节点覆盖表（harnessNodeOverrides，
// _nodeContent 与 _graphAnswerExpandRaw 都优先读它，不动 msg.content 原文）

// 未剥原文取材（493，2026-11-19）：answer 节点的展示文本剥过 <extend>／建议追问
// （_graphAnswerDisplayContent 只剥展示），拿展示文本当覆盖落盘＝把剥后版存成节点
// 正文，Φ 快照/apply（_syncHarnessFormulas 读 ov.content）从此只见剥后版。加粗的
// 插入位置必须按真原文算：展示与原文各定位一次，标记永远插进未剥原文。
// 其余 kind（custom/blank/module）原文＝展示，直接复用 _nodeFsSourceText。
function _nodeFsSourceTextRaw(node, message) {
  if (!node) return '';
  if (node.kind === 'answer' && !node.manual && node.messageIndex >= 0) {
    const state = typeof _graphState === 'function' ? _graphState() : {};
    const ov = ((state && state.harnessNodeOverrides) || {})[node.id];
    if (ov && ov.content != null) return String(ov.content);
    return message ? String(message.content || '') : '';
  }
  return _nodeFsSourceText(node, message);
}
function _nodeFsBoldTarget(node) {
  if (!node) return '';
  const state = typeof _graphState === 'function' ? _graphState() : null;
  if (!state) return '';
  if ((state.customNodes || []).some(item => item && item.id === node.id)) return 'custom';
  if (node.messageIndex >= 0) return 'override';
  return '';
}

function _nodeFsBoldAvailable(node) {
  if (!node) return false;
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return false; // 查阅模式不改内容
  if (_nodeFsNodeBusy(node)) return false; // 生成中正文还在长，见 _nodeFsNodeBusy
  if (!_nodeFsBoldTarget(node)) return false;
  // 围栏模块（HTML/图谱源码）里插 ** 只会把代码弄脏
  if (node.kind === 'module' && typeof _moduleFenceLang === 'function' && _moduleFenceLang(node)) return false;
  return true;
}

// 写回 + 自检：写完立刻按全屏同一条取文口径再读一次，读回不是新文本就回滚——
// 这类节点（blank 之类正文由别处生成）宁可报「改不了」，也不能让页面上留着假的粗体。
// opts（2026-11-18）：渲染态编辑共用这条链路，只换文案（summary 进撤销点、okMessage
// 是成功 toast、verb 进拒绝文案）；缺省值＝划词加粗，老调用零变化。
// opts.undo（T507）：这次是取消加粗——撤销摘要分开记「选段取消加粗」，undo 标记随
// 返回值走（桥上 ack 也带回预览页，那边好知道要拆 <strong> 而不是再包一层）
function _nodeFsBoldWrite(node, message, next, opts) {
  const undo = !!(opts && opts.undo);
  const verb = (opts && opts.verb) || '加粗';
  const state = typeof _graphState === 'function' ? _graphState() : null;
  const route = _nodeFsBoldTarget(node);
  if (!state || !route) return { ok: false, message: '这个节点不支持' + verb };
  // 写时再查一次忙态：可用性判定之后生成才启动的话，这里拦住（渲染态编辑保存同走此路）
  if (_nodeFsNodeBusy(node)) return { ok: false, message: '正在生成，等它写完再改' };
  if (typeof _pushGraphUndo === 'function') {
    _pushGraphUndo(false, { source: 'user', summary: (opts && opts.summary) || (undo ? '选段取消加粗' : '选段加粗') });
  }
  let rollback = null;
  if (route === 'custom') {
    const entry = (state.customNodes || []).find(item => item && item.id === node.id);
    const prevContent = entry ? entry.content : node.content;
    if (entry) { entry.content = next; entry.summary = typeof _graphSummary === 'function' ? _graphSummary(next) : ''; }
    node.content = next;
    rollback = () => {
      if (entry) { entry.content = prevContent; entry.summary = typeof _graphSummary === 'function' ? _graphSummary(prevContent) : ''; }
      node.content = prevContent;
    };
  } else {
    state.harnessNodeOverrides = state.harnessNodeOverrides || {};
    const had = Object.prototype.hasOwnProperty.call(state.harnessNodeOverrides, node.id);
    const prevOv = state.harnessNodeOverrides[node.id];
    state.harnessNodeOverrides[node.id] = Object.assign({}, prevOv || {}, { content: next });
    rollback = () => {
      if (had) state.harnessNodeOverrides[node.id] = prevOv;
      else delete state.harnessNodeOverrides[node.id];
    };
  }
  let after = '';
  try { after = _nodeFsSourceText(node, message); } catch (e) { after = ''; }
  // 读回走的是展示管道（answer 节点剥 <extend>／建议追问），预期值须按同一管道算
  // （493）——next 已是真原文（带标记），剥口后逐字比对才对得上；其余 kind 管道恒等
  let expected = next;
  if (route === 'override' && node.kind === 'answer' && !node.manual
    && typeof _graphAnswerDisplayContent === 'function') {
    try { expected = _graphAnswerDisplayContent(next, message, node); } catch (e) { expected = next; }
  }
  if (after !== expected) {
    rollback();
    return { ok: false, message: '这个节点改不了：正文由别处生成' };
  }
  if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
  _saveGraphState(state);
  return { ok: true, message: (opts && opts.okMessage) || (undo ? '已取消加粗' : '已加粗'), undo };
}

// 选区所在块（一次只许一段）——块内换行可以，跨块拒绝
function _nodeFsBoldBlockOf(el) {
  const BLOCK = /^(P|LI|H1|H2|H3|H4|H5|H6|TD|TH|DD|DT|BLOCKQUOTE|PRE|DIV)$/;
  let cur = el && el.nodeType === 1 ? el : (el && el.parentElement);
  while (cur && cur.nodeType === 1) {
    if (BLOCK.test(String(cur.tagName || '').toUpperCase())) return cur;
    cur = cur.parentElement;
  }
  return null;
}

// 选区能不能加粗：碰公式/代码、跨段一律拒绝（跨段的 ** 在 Markdown 里不成对）
function _nodeFsBoldRangeGuard(range) {
  let frag = null;
  try { frag = range.cloneContents ? range.cloneContents() : null; } catch (e) { frag = null; }
  if ((frag && frag.querySelector && frag.querySelector('.katex'))
    || _nodeFsClosestKatex(range.startContainer) || _nodeFsClosestKatex(range.endContainer)) return '公式里不加粗';
  const a = _nodeFsBoldBlockOf(range.startContainer);
  const b = _nodeFsBoldBlockOf(range.endContainer);
  if (!a || !b || a !== b) return '一次只加粗一段，请只选一段再试';
  if (/^PRE$/.test(String(a.tagName || '').toUpperCase())) return '代码里不加粗';
  if (a.closest && a.closest('pre, code')) return '代码里不加粗';
  return '';
}

// 上下文取文也过公式这关（485）：.katex 里 MathML/HTML 各带一份正文，Range.toString()
// 会把公式文字翻倍——紧邻公式的选区上下文被污染，与原文索引（公式折 $tex$）对不上，
// 12 字窗口被废字吃光，同分时又取第一处就可能加粗错字。按选区提取同款口径折 $tex$/$$tex$$。
function _nodeFsBoldFold(r) {
  let frag = null;
  try { frag = r.cloneContents(); } catch (e) { frag = null; }
  if (frag && typeof _nodeFsKatexFragmentText === 'function') {
    try { return String(_nodeFsKatexFragmentText(frag, true) || ''); } catch (e) { /* 掉到底下 */ }
  }
  return String(r.toString() || '');
}

// 选区前后的可见文字（夹在容器内），给多命中挑位置用
function _nodeFsBoldContext(container, range) {
  const out = { before: '', after: '' };
  try {
    const pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    out.before = _nodeFsBoldFold(pre).replace(/\s+/g, '').slice(-NODE_FS_BOLD_CTX);
    const post = document.createRange();
    post.selectNodeContents(container);
    post.setStart(range.endContainer, range.endOffset);
    out.after = _nodeFsBoldFold(post).replace(/\s+/g, '').slice(0, NODE_FS_BOLD_CTX);
  } catch (e) { /* 拿不到就按首个命中 */ }
  return out;
}

// 就地套 <strong>：写完原文后立刻看得见，不用重渲染（选区与滚动位置都留住）
function _nodeFsBoldWrapRange(range) {
  try {
    const strong = document.createElement('strong');
    strong.appendChild(range.extractContents());
    range.insertNode(strong);
    const after = document.createRange();
    after.selectNodeContents(strong);
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && sel.removeAllRanges) { sel.removeAllRanges(); sel.addRange(after); }
    return true;
  } catch (e) { return false; }
}

// 本页浮条专用：定位 → 写回 → 就地变粗
function _nodeFsBoldInPage(picked) {
  const st = _nfsState;
  if (!st) return;
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(st.nodeId) : null;
  if (!node) { if (typeof showToast === 'function') showToast('源节点已不在画布上'); _nodeFsHideBar(); return; }
  if (!_nodeFsBoldAvailable(node)) { if (typeof showToast === 'function') showToast('这个节点不支持加粗'); return; }
  // 点按钮可能把系统选区清掉：优先现取，退浮条出现时记住的那个 range
  const sel = window.getSelection ? window.getSelection() : null;
  let range = (sel && sel.rangeCount && !sel.isCollapsed) ? sel.getRangeAt(0) : null;
  if (!range || !st.container || !st.container.contains(range.commonAncestorContainer)) range = picked && picked.range ? picked.range : null;
  if (!range) { _nodeFsHideBar(); return; }
  try {
    if (!document.contains(range.commonAncestorContainer) || !st.container.contains(range.commonAncestorContainer)) {
      if (typeof showToast === 'function') showToast('选区已失效，请重新划选');
      return;
    }
  } catch (e) { return; }
  const bad = _nodeFsBoldRangeGuard(range);
  if (bad) { if (typeof showToast === 'function') showToast(bad); return; }
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = _nodeFsSourceText(node, message);
  const span = _nodeFsBoldLocate(src, String(range.toString() || ''), _nodeFsBoldContext(st.container, range));
  if (span && span.ambiguous) { if (typeof showToast === 'function') showToast('这段出现多处，分不清是哪一处——多选几个字再试'); return; }
  if (!span) { if (typeof showToast === 'function') showToast('没能在原文里找到这段，换个范围再试'); return; }
  // 插入位置按真原文算（493）：answer 展示文本剥过 <extend>/建议追问，拿展示偏移
  // 写回会把剥后版存成节点正文。原文里找不中（同一套上下文定位）宁可拒绝。
  const raw = _nodeFsSourceTextRaw(node, message);
  const spanR = (raw === src) ? span
    : _nodeFsBoldLocate(raw, String(range.toString() || ''), _nodeFsBoldContext(st.container, range));
  if (!spanR) { if (typeof showToast === 'function') showToast('没能在原文里找到这段，换个范围再试'); return; }
  // 先试「取消加粗」（T507，2026-11-17 用户报：已有加粗去不掉——blocked 的「挨着已有
  // 格式」会拒绝一切贴着 ** 的操作）：选段整体落在粗体元素里就拆真原文里成对的标记；
  // 拆不动就如实拒绝——绝不往粗体里再套一层 **（套了看不见，还谎报成功）
  const strongEl = _nodeFsBoldDomStrong(range);
  if (strongEl) {
    const plain = _nodeFsBoldUnmark(raw, spanR, strongEl.textContent);
    if (plain === null) { if (typeof showToast === 'function') showToast('这段的粗体在原文里找不到成对标记，取消不了'); return; }
    const result = _nodeFsBoldWrite(node, message, plain, { undo: true });
    if (!result.ok) { if (typeof showToast === 'function') showToast(result.message); return; }
    _nodeFsHideBar();
    if (_nodeFsBoldUnwrapEl(strongEl)) {
      if (typeof showToast === 'function') showToast('已取消加粗，并写回节点');
    } else if (typeof showToast === 'function') {
      showToast('已写回原文，重开全屏即可看到'); // 显示层没拆开：不假装已经变回来
    }
    return;
  }
  const blocked = _nodeFsBoldBlockedReason(raw, spanR);
  if (blocked) { if (typeof showToast === 'function') showToast(blocked); return; }
  const next = raw.slice(0, spanR.start) + '**' + raw.slice(spanR.start, spanR.end) + '**' + raw.slice(spanR.end);
  const result = _nodeFsBoldWrite(node, message, next);
  if (!result.ok) { if (typeof showToast === 'function') showToast(result.message); return; }
  _nodeFsBoldWrapRange(range);
  _nodeFsHideBar();
  if (typeof showToast === 'function') showToast('已加粗，并写回节点');
}

// 预览窗过桥：那边只有选段文字与上下文，按同一套定位改写主应用里的节点原文。
// inBold/boldText＝预览页自己的 DOM 判断（选段整体在一个粗体元素里＋该元素可见文字）：
// 主应用这边没有那扇窗的 DOM，撤不撤只能信这个 flag，成对标记的核对仍在本侧真原文里做
// （493 口径：raw）
function _nodeFsBoldFromBridge(node, text, before, after, inBold, boldText) {
  if (!_nodeFsBoldAvailable(node)) return { ok: false, message: '这个节点不支持加粗' };
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = _nodeFsSourceText(node, message);
  const span = _nodeFsBoldLocate(src, text, { before, after });
  if (span && span.ambiguous) return { ok: false, message: '这段出现多处，分不清是哪一处——多选几个字再试' };
  if (!span) return { ok: false, message: '没能在原文里找到这段，换个范围再试' };
  // 插入位置按真原文算（493，同 _nodeFsBoldInPage）
  const raw = _nodeFsSourceTextRaw(node, message);
  const spanR = (raw === src) ? span : _nodeFsBoldLocate(raw, text, { before, after });
  if (!spanR) return { ok: false, message: '没能在原文里找到这段，换个范围再试' };
  if (inBold) {
    const plain = _nodeFsBoldUnmark(raw, spanR, boldText);
    if (plain === null) return { ok: false, message: '这段的粗体在原文里找不到成对标记，取消不了' };
    return _nodeFsBoldWrite(node, message, plain, { undo: true });
  }
  const blocked = _nodeFsBoldBlockedReason(raw, spanR);
  if (blocked) return { ok: false, message: blocked };
  const next = raw.slice(0, spanR.start) + '**' + raw.slice(spanR.start, spanR.end) + '**' + raw.slice(spanR.end);
  return _nodeFsBoldWrite(node, message, next);
}
