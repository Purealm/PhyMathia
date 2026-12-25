// @ts-check
// ---------- 编辑引擎分派与 v2 壳（Muya P3，2026-12-09） ----------
// 开关读侧在 config.js（nodeEditEngineMode）：缺键/其他值＝v1，显式 'muya' 才走 v2。
// v1 的入场/序列化/键盘/三选条一行不动；v2 只换“正文编辑面”，保存仍交给下面的
// saveNodeFsEdit → _nodeFsBoldWrite 同一条写回链路。
const NODE_FS_MUYA_JS = '/dist/muya.js';
const NODE_FS_MUYA_CSS = '/dist/muya.css';
const NODE_FS_MUYA_SKIN_CSS = '/dist/muya-skin.min.css';
let _nodeFsMuyaLoad = null;

// 皮肤与 vendor CSS 分开懒加载：vendor 是上游原样产物，皮肤是本地覆盖层。
// 两者都不带 ?v=（服务端 no-cache+ETag），插入顺序保证皮肤最后进文档。
function _nodeFsEnsureMuyaSkin() {
  if (typeof document === 'undefined' || !document.createElement) return;
  try {
    if (document.querySelector('link[data-node-fs-muya-skin]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = NODE_FS_MUYA_SKIN_CSS;
    link.setAttribute('data-node-fs-muya-skin', '1');
    // 皮肤失败不挡编辑：至少 vendor 默认样式还能用
    link.onerror = () => {};
    document.head.appendChild(link);
  } catch (e) { /* 沙箱/无 head：没有皮肤也能编辑 */ }
}

// 真机回归/调试入口：设置页写侧统一走 config.js 的 setNodeEditEngineMode。
// 只写存储，不改当前会话；切换后下一次开编辑生效。
function _nodeFsEditEngineSet(mode) {
  if (typeof setNodeEditEngineMode === 'function') return setNodeEditEngineMode(mode);
  try {
    localStorage.setItem(STORAGE_KEY_NODE_EDIT_ENGINE, mode === 'muya' ? 'muya' : 'v1');
    return true;
  } catch (e) { return false; }
}

// 懒加载 Muya ESM bundle + 样式（P1 产物）。dist 没有把内容哈希注进 app.js，这里
// 不带 ?v=：服务端对无指纹静态资源走 no-cache+ETag，每页只在首次开 v2 时协商一次；
// 带错哈希反而会让浏览器把旧 bundle 当 immutable 缓存一年。
function _nodeFsEnsureMuya() {
  if (typeof window !== 'undefined' && /** @type {any} */ (window).Muya) {
    _nodeFsEnsureMuyaSkin();
    return Promise.resolve(/** @type {any} */ (window).Muya);
  }
  if (_nodeFsMuyaLoad) return _nodeFsMuyaLoad;
  _nodeFsMuyaLoad = new Promise((resolve, reject) => {
    let done = false;
    const finish = (ok, err) => {
      if (done) return;
      done = true;
      if (ok && typeof window !== 'undefined' && /** @type {any} */ (window).Muya) { resolve(/** @type {any} */ (window).Muya); return; }
      _nodeFsMuyaLoad = null;
      reject(err || new Error('Muya 编辑器加载失败'));
    };
    try {
      if (!document.querySelector('link[data-node-fs-muya]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = NODE_FS_MUYA_CSS;
        link.setAttribute('data-node-fs-muya', '1');
        // 样式失败不挡编辑；皮肤另有一支 link，顺序上后加载
        link.onerror = () => {};
        document.head.appendChild(link);
      }
      _nodeFsEnsureMuyaSkin();
      const script = document.createElement('script');
      script.type = 'module';
      script.async = true;
      script.src = NODE_FS_MUYA_JS;
      script.onload = () => finish(true);
      script.onerror = () => finish(false, new Error('Muya 脚本加载失败：' + NODE_FS_MUYA_JS));
      document.head.appendChild(script);
    } catch (e) { finish(false, e); }
  });
  return _nodeFsMuyaLoad;
}

// v2 工具条（P5）：复用 v1 的 .nfs-fmt 视觉 kit，动作改走 Muya 公共 API。
// v1 的 node-fs-fmt.js 是对 contenteditable DOM 直接 execCommand／改 DOM 的，
// Muya 的正文是块模型＋snabbdom 重渲，那套 DOM 命令会与模型打架；因此这里只
// 借皮不借行为：format/updateParagraph 都让 Muya 自己改模型，再 focus 回去。
function _nodeFsMuyaSafeUrl(u) {
  const s = String(u == null ? '' : u).replace(/^\s+|\s+$/g, '');
  if (!s) return '';
  if (/^(javascript|data|vbscript)\s*:/i.test(s)) return null;
  let out = s;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && s.charAt(0) !== '#' && s.charAt(0) !== '/') out = 'https://' + s;
  return out.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

// 光标所在段落的类型（供下拉回显）：列表/引用优先于内层 p——Muya 的 affiliation
// 从近到远排，列表项里同时有 p、li、ul 三层，取 p 会把「无序列表」误显成正文。
function _nodeFsMuyaBlockType(sel) {
  const aff = sel && Array.isArray(sel.affiliation) ? sel.affiliation : [];
  const blocks = aff.filter((b) => b && b.type);
  const has = (t) => blocks.some((b) => b.type === t);
  if (has('ul')) {
    const ul = blocks.find((b) => b.type === 'ul');
    return ul.listType === 'task' ? 'ul-task' : 'ul-bullet';
  }
  if (has('ol')) return 'ol-order';
  if (has('blockquote')) return 'blockquote';
  if (has('pre')) return 'pre';
  const heading = blocks.find((b) => /^h[1-6]$/.test(b.type));
  if (heading) return 'heading ' + heading.type.slice(1);
  return 'paragraph';
}

// Muya 的占位文案（空段/代码语言/图片）默认英文：vendor 把回退值写死在 I18nCSS
// 里，并挂到 :root 的 CSS 变量上。构造时传一份最小中文字典；未列出的 key 原样
// 返回，I18nCSS 会用自己的英文默认值兜底（不会把 key 名画到界面上）。
const NODE_FS_MUYA_I18N = {
  'editor.type-at-to-insert': '输入 @ 插入',
  'editor.input-footnote-definition': '输入脚注定义',
  'editor.input-yaml-front-matter': '输入 YAML Front Matter',
  'editor.input-language-identifier': '输入语言标识（如 js）',
  'editor.input-mathematical-formula': '输入数学公式',
  'editor.fence': '围栏',
  'editor.indent': '缩进',
  'editor.click-to-add-image': '点击添加图片',
  'editor.load-image-failed': '图片加载失败',
  'editor.copyContent': '复制',
  'editor.emptyDiagramBlock': '空图表块',
  'editor.emptyHtmlBlock': '空 HTML 块',
  'editor.emptyMathFormula': '空公式块',
  'editor.emptyMermaidBlock': '空 Mermaid 块',
  'editor.invalidMathFormula': '公式无效',
  'editor.loading': '加载中…',
  'edit.undo': '撤销',
  'edit.redo': '重做',
  'edit.cut': '剪切',
  'edit.copy': '复制',
  'edit.paste': '粘贴',
  'edit.selectAll': '全选',
};
function _nodeFsMuyaT(key) {
  return Object.prototype.hasOwnProperty.call(NODE_FS_MUYA_I18N, key) ? NODE_FS_MUYA_I18N[key] : key;
}

function _nodeFsMuyaFmtMount(session) {
  if (!session || !session.muya || typeof document === 'undefined' || !document.createElement) return null;
  const muya = session.muya;
  const host = muya.container && muya.container.parentNode ? muya.container.parentNode : null;
  if (!host) return null;
  const bar = document.createElement('div');
  bar.className = 'nfs-fmt nfs-fmt--muya aurora-glass aurora-glass--compact';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '格式');
  const icons = typeof UI_ICON_SVG !== 'undefined' ? UI_ICON_SVG : {};
  const iconOf = (name) => (typeof icons[name] === 'string' && icons[name] ? icons[name] : '');
  const LINK_SVG = iconOf('link') || '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';
  const btn = (name, title, inner, cls, toggle) => '<button type="button" class="nfs-fmt-b' + (cls ? ' ' + cls : '') + '" data-muya-fmt="' + name
    + '" title="' + title + '" aria-label="' + title + '"' + (toggle ? ' aria-pressed="false"' : '') + '>' + inner + '</button>';
  bar.innerHTML = '<div class="nfs-fmt-row">'
    + btn('strong', '加粗', 'B', 'nfs-fmt-g nfs-fmt-bold', true)
    + btn('em', '斜体', 'I', 'nfs-fmt-g nfs-fmt-italic', true)
    + btn('del', '删除线', 'S', 'nfs-fmt-g nfs-fmt-strike', true)
    + btn('inline_code', '行内代码', '&lt;/&gt;', 'nfs-fmt-mono', true)
    + btn('link', '链接', LINK_SVG, 'nfs-fmt-icon', true)
    + '<span class="nfs-fmt-sep"></span>'
    + '<select class="nfs-fmt-block" title="段落类型" aria-label="段落类型">'
    + '<option value="">段落类型</option><option value="paragraph">正文</option>'
    + '<option value="heading 1">标题 1</option><option value="heading 2">标题 2</option><option value="heading 3">标题 3</option>'
    + '<option value="heading 4">标题 4</option><option value="heading 5">标题 5</option><option value="heading 6">标题 6</option>'
    + '<option value="ul-bullet">无序列表</option><option value="ul-task">待办列表</option><option value="ol-order">有序列表</option>'
    + '<option value="pre">代码块</option><option value="blockquote">引用</option>'
    + '</select>'
    + '<span class="nfs-fmt-sep"></span>'
    + '<button type="button" class="nfs-fmt-b ' + (iconOf('hr') ? 'nfs-fmt-icon' : 'nfs-fmt-txt') + '" data-muya-block="hr"'
    + ' title="插入分隔线" aria-label="插入分隔线">' + (iconOf('hr') || '＋ 分隔线') + '</button>'
    + '</div>'
    + '<div class="nfs-fmt-link" hidden>'
    + '<input type="text" class="nfs-fmt-url" placeholder="链接地址，如 example.com" aria-label="链接地址" spellcheck="false">'
    + '<button type="button" class="nfs-fmt-b ' + (iconOf('check') ? 'nfs-fmt-icon' : 'nfs-fmt-txt') + '" data-muya-link="ok"'
    + ' title="应用链接" aria-label="应用链接">' + (iconOf('check') || '确定') + '</button>'
    + '<button type="button" class="nfs-fmt-b ' + (iconOf('close') ? 'nfs-fmt-icon' : 'nfs-fmt-txt') + '" data-muya-link="no"'
    + ' title="取消" aria-label="取消">' + (iconOf('close') || '取消') + '</button>'
    + '</div>';
  const blockSel = /** @type {HTMLSelectElement | null} */ (bar.querySelector('.nfs-fmt-block'));
  const linkRow = /** @type {HTMLElement | null} */ (bar.querySelector('.nfs-fmt-link'));
  const urlInput = /** @type {HTMLInputElement | null} */ (bar.querySelector('.nfs-fmt-url'));
  const fmtBtns = Array.prototype.slice.call(bar.querySelectorAll('[data-muya-fmt]'));
  let lastFormats = [];
  let lastSel = null;
  let linkRange = null;
  let linkOn = false;

  const toast = (msg) => { try { _nodeFsEditToast(msg); } catch (e) { /* 沙箱兜底 */ } };
  const syncPressed = () => {
    const on = new Set();
    for (let i = 0; i < lastFormats.length; i++) {
      const f = lastFormats[i];
      if (!f) continue;
      on.add(f.type === 'html_tag' ? String(f.tag || '') : String(f.type || ''));
    }
    linkOn = on.has('link');
    for (let i = 0; i < fmtBtns.length; i++) {
      const b = fmtBtns[i];
      const t = String(b.getAttribute('data-muya-fmt') || '');
      b.setAttribute('aria-pressed', on.has(t) ? 'true' : 'false');
    }
  };
  const syncBlock = () => {
    if (!blockSel || !lastSel) return;
    const v = _nodeFsMuyaBlockType(lastSel);
    try { blockSel.value = v; } catch (e) { /* 沙箱兜底 */ }
  };
  const refresh = () => {
    try { lastSel = muya.getSelection(); } catch (e) { return; }
    syncBlock();
    // Muya 只在键盘路径派发 selectionFormats，鼠标划选后按钮会停在旧态；这里直接
    // 读一次 tokenizer 结果（只读不写块）。链接按钮「已链接→再点拆链」也靠这份状态。
    try {
      if (muya.contentState && typeof muya.contentState.selectionFormats === 'function') {
        const r = muya.contentState.selectionFormats();
        lastFormats = r && Array.isArray(r.formats) ? r.formats : [];
      }
    } catch (e) { /* 块外选区：保留上一次 */ }
    syncPressed();
  };
  const focusEditor = () => { try { muya.focus(); } catch (e) { /* 沙箱兜底 */ } };

  const applyBlock = (value) => {
    const v = String(value || '');
    if (!v) return;
    session.dirty = true;
    try {
      if (v === 'hr') {
        // Muya 的 updateParagraph('hr') 只接受空段落（它的菜单语义是「把空行变成线」）。
        // 工具条按钮在正文里也要能用：先在当前段后开一个空段，再把它变成分隔线。
        muya.insertParagraph('after', '');
        muya.updateParagraph('hr');
      } else {
        muya.updateParagraph(v);
      }
    } catch (e) { toast('这个位置暂时改不了'); }
    focusEditor();
    setTimeout(refresh, 0);
  };
  const closeLink = (refocus) => {
    linkRange = null;
    if (linkRow) linkRow.hidden = true;
    if (refocus) focusEditor();
  };
  const openLink = () => {
    if (linkOn) {
      // 已在链接里：再点一次＝拆链接（与 v1 的「清空地址＝去掉链接」同一语义）
      session.dirty = true;
      try { muya.format('link'); } catch (e) { toast('这个位置暂时改不了'); }
      focusEditor();
      setTimeout(refresh, 0);
      return;
    }
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    let range = null;
    try {
      if (!sel || !sel.rangeCount) throw new Error('no range');
      range = sel.getRangeAt(0);
      if (!range || range.collapsed || !muya.container.contains(range.commonAncestorContainer)) throw new Error('bad range');
    } catch (e) { toast('先选中要加链接的文字'); return; }
    if (lastSel && lastSel.start && lastSel.end && lastSel.start.key !== lastSel.end.key) {
      toast('一次只改一段');
      return;
    }
    linkRange = range.cloneRange();
    if (linkRow) linkRow.hidden = false;
    if (urlInput) {
      urlInput.value = '';
      try { urlInput.focus(); } catch (e) { /* 沙箱兜底 */ }
    }
  };
  const applyLink = () => {
    const url = _nodeFsMuyaSafeUrl(urlInput ? urlInput.value : '');
    if (url === null) { toast('这个链接地址不支持'); try { urlInput.focus(); } catch (e) {} return; }
    if (!url) { closeLink(true); return; }
    if (!linkRange) { closeLink(true); toast('先选中要加链接的文字'); return; }
    session.dirty = true;
    try {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(linkRange);
      muya.container.focus();
      muya.format('link');
      // format('link') 把光标放进 `()`：execCommand 触发 input，让 Muya 按块模型收字
      if (document.execCommand) document.execCommand('insertText', false, url);
    } catch (e) { toast('这个位置暂时改不了'); }
    closeLink(false);
    focusEditor();
    setTimeout(refresh, 0);
  };

  const onFormats = (formats) => {
    lastFormats = Array.isArray(formats) ? formats : [];
    syncPressed();
  };
  const onSel = (sel) => {
    lastSel = sel;
    syncBlock();
  };
  try {
    muya.eventCenter.subscribe('selectionFormats', onFormats);
    muya.eventCenter.subscribe('selectionChange', onSel);
  } catch (e) { /* 事件中心缺席：按钮仍能点，只是不回显 */ }
  // 鼠标划选不派发上面两个事件（只在键盘路径），用文档级 selectionchange 补：
  // rAF 合并连续拖动；链接地址行开着时跳过（输地址不该改写正文选区回显）。
  let selRaf = 0;
  const raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
  const onDocSel = () => {
    if (linkRow && !linkRow.hidden) return;
    if (selRaf) return;
    selRaf = raf(() => { selRaf = 0; refresh(); });
  };
  try { if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('selectionchange', onDocSel); } catch (e) { /* 沙箱兜底 */ }

  const hands = [];
  const on = (el, ev, fn) => {
    if (!el || !el.addEventListener) return;
    el.addEventListener(ev, fn);
    hands.push([el, ev, fn]);
  };
  on(bar, 'mousedown', (ev) => {
    const b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (b && ev.preventDefault) ev.preventDefault();
  });
  on(bar, 'click', (ev) => {
    const t = ev.target && ev.target.closest ? ev.target : null;
    const fmtBtn = t && t.closest ? t.closest('[data-muya-fmt]') : null;
    if (fmtBtn) {
      if (ev.preventDefault) ev.preventDefault();
      const type = String(fmtBtn.getAttribute('data-muya-fmt') || '');
      if (type === 'link') { openLink(); return; }
      session.dirty = true;
      try { muya.format(type); } catch (e) { toast('这个位置暂时改不了'); }
      focusEditor();
      setTimeout(refresh, 0);
      return;
    }
    const blockBtn = t && t.closest ? t.closest('[data-muya-block]') : null;
    if (blockBtn) {
      if (ev.preventDefault) ev.preventDefault();
      applyBlock(blockBtn.getAttribute('data-muya-block'));
      return;
    }
    const linkBtn = t && t.closest ? t.closest('[data-muya-link]') : null;
    if (linkBtn) {
      if (ev.preventDefault) ev.preventDefault();
      if (String(linkBtn.getAttribute('data-muya-link')) === 'ok') applyLink();
      else closeLink(true);
    }
  });
  on(blockSel, 'change', () => applyBlock(blockSel.value));
  on(urlInput, 'keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); applyLink(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeLink(true); }
  });
  // 编辑态点链接只放光标，不跳转（Muya 自己也会拦，但没挂 linkTools 时别赌它）
  on(muya.container, 'click', (ev) => {
    const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (a && muya.container.contains(a) && ev.preventDefault) ev.preventDefault();
  });

  const anchor = muya.container;
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(bar, anchor);
  refresh();

  return {
    escape() {
      if (!linkRow || linkRow.hidden) return false;
      closeLink(true);
      return true;
    },
    refresh,
    destroy() {
      for (let i = 0; i < hands.length; i++) {
        try { hands[i][0].removeEventListener(hands[i][1], hands[i][2]); } catch (e) { /* 沙箱兜底 */ }
      }
      try {
        muya.eventCenter.unsubscribe('selectionFormats', onFormats);
        muya.eventCenter.unsubscribe('selectionChange', onSel);
      } catch (e) { /* 沙箱兜底 */ }
      try { if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('selectionchange', onDocSel); } catch (e) { /* 沙箱兜底 */ }
      try { if (selRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(selRaf); } catch (e) { /* 沙箱兜底 */ }
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      hands.length = 0;
      lastFormats = [];
      lastSel = null;
      linkRange = null;
    },
  };
}

// v2 入场：与 v1 同一套资格闸＋头部/提示，只把正文换成 Muya。哨兵化在进编辑器前
// 完成；公式/viz/mermaid/表格全部留在 map 里，Muya 只看散文。
function _nodeFsEditOpenV2(nodeId) {
  if (_nodeFsEditSession) return; // 已在编辑（含 v2 加载中）：不叠会话
  const overlay = /** @type {HTMLElement | null} */ (document.querySelector('.graph-node-fs-overlay'));
  const container = overlay && overlay.querySelector ? overlay.querySelector('.graph-node-fs-content') : null;
  if (!overlay || !container) { _nodeFsEditToast('请先打开节点全屏再编辑'); return; }
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
  if (!node) { _nodeFsEditToast('源节点已不在画布上'); return; }
  if (!_nodeFsEditAvailable(node)) { _nodeFsEditToast('这个节点不支持渲染态编辑'); return; }
  if (typeof nodeFsSentinelize !== 'function' || typeof nodeFsRestore !== 'function') {
    _nodeFsEditToast('编辑器组件还没加载好，刷新页面再试');
    return;
  }
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : '';
  if (!src.trim()) return;
  const sent = nodeFsSentinelize(src);
  if (!sent || !sent.ok) { _nodeFsEditToast('这种内容暂时不支持渲染态编辑'); return; }
  const scroller = overlay.querySelector ? overlay.querySelector('.graph-node-fs-body') : null;
  const body = overlay.querySelector ? overlay.querySelector('.graph-node-fs-body') : null;
  const actions = overlay.querySelector ? overlay.querySelector('.graph-node-fs-head-actions') : null;
  const session = {
    nodeId: node.id, overlay, container, origContainer: container, scroller,
    origSrc: src, dirty: false, handlers: [], headHtml: null, fmt: null,
    engine: 'v2', sentinelMap: sent.map, editorText: sent.text, muya: null, ready: false,
    // 开窗指纹（P4）：编辑期间原文被别处更新（重新生成／预览窗已保存／另一处编辑）时，
    // 整篇写回会静默冲掉新内容；保存前用同一算法对账（非空行序列，见 _nodeFsEditSrcSig）
    srcSig: _nodeFsEditSrcSig(src),
  };
  // 一行 hint（硬规则 9：这是什么＋一句怎么用）；加载完再换成正文档
  if (body && typeof document.createElement === 'function') {
    try {
      const hint = document.createElement('div');
      hint.className = 'graph-node-fs-edit-hint';
      hint.textContent = '正在起编辑器…';
      body.insertBefore(hint, container);
    } catch (e) { /* 沙箱无真 DOM：没有 hint 不挡编辑 */ }
  }
  // 头部换成保存/取消，与 v1 同款（编辑期间不误触其它动作）
  if (actions) {
    session.headHtml = actions.innerHTML;
    actions.innerHTML = _nodeFsEditHeadButtonsHtml();
  }
  try { container.setAttribute('data-editing-loading', '1'); } catch (e) {}
  _nodeFsEditSession = session;
  _nodeFsEditMountV2(session).catch(() => { /* 内部已 toast/退出 */ });
}

// 等 bundle → new Muya → 挂 dirty 监听。加载期间用户关层/取消：会话身份对不上就
// 不往已摘除的容器上挂。Muya 构造会把传入容器 replaceWith 成自己的 div（P1 实测坑），
// 所以这里保留 origContainer，退出时换回来。
async function _nodeFsEditMountV2(session) {
  let Muya = null;
  try {
    Muya = await _nodeFsEnsureMuya();
  } catch (e) {
    if (_nodeFsEditSession === session) {
      _nodeFsEditToast('编辑器加载失败，稍后再试');
      _nodeFsEditExit(false);
    }
    return;
  }
  if (_nodeFsEditSession !== session) return;
  try {
    // hideQuickInsertHint：QuickInsert/FrontMenu 插件本轮没挂（工具栏自己承担入口），
    // 不关掉会在空段落一句按 @ 无效的英文提示；hideLinkPopup 同理（没挂 linkTools）。
    const muya = new Muya(session.origContainer, {
      markdown: session.editorText,
      t: _nodeFsMuyaT,
      hideQuickInsertHint: true,
      hideLinkPopup: true,
    });
    session.muya = muya;
    session.container = muya.container;
    session.ready = true;
    // 皮肤作用域标记：muya-skin.css 的所有正文规则都要求 .graph-node-fs-content.nfs-muya，
    // 懒加载的样式表常驻页面后也不会回染 v1 与阅读态（Muya 构造时原类名已被复制过来）
    try { muya.container.classList.add('nfs-muya'); } catch (e) {}
    try { muya.container.setAttribute('data-editing', '1'); } catch (e) {}
    try { muya.container.removeAttribute('data-editing-loading'); } catch (e) {}
    // v2 工具条：借 v1 的 .nfs-fmt 皮，动作全走 Muya API（见 _nodeFsMuyaFmtMount 头注释）
    try { session.fmt = _nodeFsMuyaFmtMount(session); } catch (e) { /* 工具条起不来不挡编辑 */ }
    // 只认用户输入，不认 Muya 初始 setMarkdown 的 change（那会把刚打开的会话标脏）。
    // 构造里的 dispatchChange 是 setTimeout 0 注册的，这里的解禁 setTimeout 排在它后面。
    const onInput = () => { session.dirty = true; };
    try {
      muya.container.addEventListener('input', onInput);
      session.handlers.push([muya.container, 'input', onInput]);
    } catch (e) { /* 无 DOM 监听：还有 change 订阅兜底 */ }
    session.dirtyMuted = true;
    try {
      if (muya.eventCenter && typeof muya.eventCenter.subscribe === 'function') {
        muya.eventCenter.subscribe('change', () => {
          if (!session.dirtyMuted && _nodeFsEditSession === session) session.dirty = true;
        });
      }
    } catch (e) { /* 订阅失败：input 监听仍能标脏 */ }
    try { setTimeout(() => { session.dirtyMuted = false; }, 0); } catch (e) { session.dirtyMuted = false; }
    try {
      const hint = session.overlay && session.overlay.querySelector ? session.overlay.querySelector('.graph-node-fs-edit-hint') : null;
      if (hint) hint.textContent = '直接改正文；公式、表格、图以占位符留在原处，保存时原样带回';
    } catch (e) {}
    try { muya.container.focus(); } catch (e) {}
  } catch (e) {
    if (_nodeFsEditSession === session) {
      _nodeFsEditToast('编辑器启动失败，已退回阅读');
      _nodeFsEditExit(true);
    }
  }
}

function openNodeFsEdit(nodeId) {
  if (typeof nodeEditEngineMode === 'function' && nodeEditEngineMode() === 'muya') {
    _nodeFsEditOpenV2(nodeId);
    return;
  }
  if (_nodeFsEditSession) return; // 已在编辑：不叠会话
  const overlay = /** @type {HTMLElement | null} */ (document.querySelector('.graph-node-fs-overlay'));
  const container = overlay && overlay.querySelector ? overlay.querySelector('.graph-node-fs-content') : null;
  if (!overlay || !container) { _nodeFsEditToast('请先打开节点全屏再编辑'); return; }
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
  if (!node) { _nodeFsEditToast('源节点已不在画布上'); return; }
  if (!_nodeFsEditAvailable(node)) { _nodeFsEditToast('这个节点不支持渲染态编辑'); return; }
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : '';
  if (!src.trim()) return;
  // 入场往返校验：序列化器对这篇内容必须能原样拼回，才放行进入编辑（591④ 起拼回带
  // 按字面转义修补——手打记号的内容也进得来了）
  const domNow = _nodeFsSerializeVerified(container).md;
  if (_nodeFsEditRoundTripDiff(src, domNow)) {
    _nodeFsEditToast('这种内容暂时不支持渲染态编辑（有不认识的写法）');
    return;
  }
  const scroller = overlay.querySelector ? overlay.querySelector('.graph-node-fs-body') : null;
  const body = overlay.querySelector ? overlay.querySelector('.graph-node-fs-body') : null;
  const actions = overlay.querySelector ? overlay.querySelector('.graph-node-fs-head-actions') : null;
  const session = { nodeId: node.id, overlay, container, scroller, origSrc: src, dirty: false, handlers: [], headHtml: null, fmt: null };
  // 正文开编辑
  container.setAttribute('contenteditable', 'true');
  container.setAttribute('data-editing', '1');
  // 原子块：公式/图/代码/图片进不去（删就整删，与加粗拒绝口径一致）
  const atomSel = '.katex, .katex-display, .mermaid-container, .viz-card, pre, img, input';
  if (container.querySelectorAll) {
    const atoms = container.querySelectorAll(atomSel);
    for (let i = 0; i < atoms.length; i++) {
      try { atoms[i].setAttribute('contenteditable', 'false'); } catch (e) { /* 沙箱兜底 */ }
    }
  }
  // 一行 hint（硬规则 9 口径：这是什么＋一句怎么用）
  if (body && typeof document.createElement === 'function') {
    try {
      const hint = document.createElement('div');
      hint.className = 'graph-node-fs-edit-hint';
      hint.textContent = '直接改正文；双击公式改 TeX，「＋ 公式」可插新公式；改完点右上角对勾写回节点';
      body.insertBefore(hint, container);
    } catch (e) { /* 沙箱无真 DOM：没有 hint 不挡编辑 */ }
  }
  // 格式工具条（591①，2026-11-25）：加粗/斜体/删除线/行内代码/链接＋段落类型＋引用＋插入
  // 分隔线/表格。DOM 与行为全在自包含 kit（node-fs-fmt.js，新窗口预览页嵌同一份源码），
  // 这里只负责挂上去、给它 dirty 回调；退出时 destroy 会连工具条一起摘掉
  if (body && typeof document.createElement === 'function' && typeof _nodeFsFmtKit === 'function') {
    try {
      const fmt = _nodeFsFmtKit(typeof UI_ICON_SVG !== 'undefined' ? UI_ICON_SVG : null);
      const fmtBar = fmt.build();
      fmtBar.classList.add('aurora-glass', 'aurora-glass--compact');
      body.insertBefore(fmtBar, container);
      session.fmt = fmt.mount({ container, bar: fmtBar, onDirty: () => { session.dirty = true; }, toast: _nodeFsEditToast });
    } catch (e) { /* 工具条起不来不挡编辑 */ }
  }
  // 头部换成保存/取消（其余动作收起，编辑期间不误触）
  if (actions) {
    session.headHtml = actions.innerHTML;
    actions.innerHTML = _nodeFsEditHeadButtonsHtml();
  }
  // 会话监听：dirty 标记 / 粘贴先走 kit 的保格式转换（591③），转不动回纯文本 / 编辑态点链接只放光标不跳转
  const onInput = () => { session.dirty = true; };
  const onPaste = (ev) => {
    if (session.fmt && typeof session.fmt.paste === 'function') {
      let handled = false;
      try { handled = !!session.fmt.paste(ev); } catch (e) { handled = false; }
      if (handled) { session.dirty = true; return; }
    }
    let text = '';
    try { text = ev.clipboardData ? String(ev.clipboardData.getData('text/plain') || '') : ''; } catch (e) { text = ''; }
    if (ev && ev.preventDefault) ev.preventDefault();
    if (!text) return;
    try {
      if (document.execCommand) document.execCommand('insertText', false, text);
      else throw new Error('no execCommand');
    } catch (e) {
      try {
        const sel = window.getSelection ? window.getSelection() : null;
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0);
          r.deleteContents();
          r.insertNode(document.createTextNode(text));
          r.collapse(false);
        }
      } catch (e2) { /* 真插不进去就丢这一下，用户重试 */ }
    }
    session.dirty = true;
  };
  const onClick = (ev) => {
    const a = ev && ev.target && ev.target.closest ? ev.target.closest('a') : null;
    if (a && container.contains(a) && ev && ev.preventDefault) ev.preventDefault();
  };
  try { container.addEventListener('input', onInput); session.handlers.push([container, 'input', onInput]); } catch (e) {}
  try { container.addEventListener('paste', onPaste); session.handlers.push([container, 'paste', onPaste]); } catch (e) {}
  try { container.addEventListener('click', onClick); session.handlers.push([container, 'click', onClick]); } catch (e) {}
  _nodeFsEditSession = session;
  try { /** @type {HTMLElement} */ (container).focus(); } catch (e) { /* 聚焦失败不挡编辑 */ }
}

// 退出会话：收监听/摘标记/还原头部/去 hint，并按当前原文重渲正文（保存与取消两路
// 都从这里走——保存时原文已被写回，取消时原文没动过，取材口径天然一致）。
// 滚动位置留住：重渲前后都是同一篇内容，阅读位置不该被甩回顶部
function _nodeFsEditExit(reRender) {
  const session = _nodeFsEditSession;
  if (!session) return;
  _nodeFsEditConfirmHide(); // 三选条开着的话一起收（保存/取消各路都会走到这）
  _nodeFsEditSession = null;
  const hs = session.handlers || [];
  for (let i = 0; i < hs.length; i++) {
    try { hs[i][0].removeEventListener(hs[i][1], hs[i][2]); } catch (e) { /* 沙箱兜底 */ }
  }
  if (session.fmt) { try { session.fmt.destroy(); } catch (e) { /* 沙箱兜底 */ } session.fmt = null; }
  // v2：先销毁 Muya（摘 MutationObserver/事件/浮层），再把构造时被 replaceWith 掉的
  // 原容器换回来——后续重渲仍写回 v1 的 .graph-node-fs-content 节点，选择器口径不变
  if (session.engine === 'v2') {
    try { if (session.muya && typeof session.muya.destroy === 'function') session.muya.destroy(); } catch (e) { /* 沙箱兜底 */ }
    try {
      const live = session.container;
      const orig = session.origContainer;
      if (orig && live && live !== orig && live.parentNode) live.parentNode.replaceChild(orig, live);
      if (orig) session.container = orig;
    } catch (e) { /* 换不回来就继续用 Muya 容器，至少正文能重渲 */ }
  }
  const container = session.container;
  try {
    container.removeAttribute('contenteditable');
    container.removeAttribute('data-editing');
    container.removeAttribute('data-editing-loading');
  } catch (e) {}
  try {
    const hint = session.overlay && session.overlay.querySelector ? session.overlay.querySelector('.graph-node-fs-edit-hint') : null;
    if (hint) hint.remove();
  } catch (e) {}
  try {
    const actions = session.overlay && session.overlay.querySelector ? session.overlay.querySelector('.graph-node-fs-head-actions') : null;
    if (actions && session.headHtml != null) actions.innerHTML = session.headHtml;
  } catch (e) {}
  if (!reRender || typeof _findGraphNode !== 'function') return;
  const node = _findGraphNode(session.nodeId);
  if (!node) return;
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : session.origSrc;
  const keep = session.scroller ? session.scroller.scrollTop : 0;
  try {
    container.innerHTML = typeof _nodeFsRenderedHtml === 'function'
      ? _nodeFsRenderedHtml(src, { parentId: String((message && message.timestamp) || node.timestamp || ''), sourceModule: node.moduleKey || '' })
      : '';
  } catch (e) { /* 渲染器缺席：正文保持编辑后的 DOM */ }
  // 字数/时长跟着正文走（头部那枚 meta 是开屏时按当时的原文算的）
  try {
    const meta = session.overlay.querySelector('.graph-node-fs-meta');
    if (meta && typeof _nodeFsReadingMeta === 'function') meta.textContent = _nodeFsReadingMeta(src);
  } catch (e) { /* 沙箱兜底 */ }
  if (session.scroller) { try { session.scroller.scrollTop = keep; } catch (e) {} }
  if (typeof _renderNotebookRich === 'function') { try { _renderNotebookRich(container); } catch (e) {} }
}

function saveNodeFsEdit(stay) {
  const session = _nodeFsEditSession;
  if (!session) return;
  // 忙态在同步保存前后各落一次：按钮禁用＋转圈（保存链本身仍是同步的）
  _nodeFsEditHeadBusy(true);
  try {
    _nodeFsEditSaveSession(session, stay);
  } finally {
    _nodeFsEditHeadBusy(false);
  }
}

function _nodeFsEditSaveSession(session, stay) {
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(session.nodeId) : null;
  if (!node) { _nodeFsEditToast('源节点已不在画布上'); _nodeFsEditExit(false); return; }
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  let next = '';
  let bad = null;
  if (session.engine === 'v2') {
    if (!session.ready || !session.muya) { _nodeFsEditToast('编辑器还在加载，稍等再保存'); return; }
    // 没动过就不写：Muya 的 getMarkdown 会补空行/归一列表缩进，空保存会把原文重排一遍
    if (!session.dirty) {
      if (stay) { _nodeFsEditToast('没有改动'); return; }
      _nodeFsEditExit(true);
      return;
    }
    let md = '';
    try { md = String(session.muya.getMarkdown() || ''); }
    catch (e) { _nodeFsEditToast('编辑器还没准备好，稍后再试'); return; }
    // 开窗指纹对账（P4）：哨兵 map 也锁在开窗那一刻，原文若被别处更新过，继续写回
    // 会把新内容连同新私有块一起冲掉。宁可拒存让用户重开，也不写半对新半对旧。
    // 双端冲突的另外两个方向：本页全屏在编辑时，预览窗保存由 _nodeFsEditFromBridge 的
    // _nodeFsEditSession 闸拒绝；这边写回后，预览窗的旧快照指纹同样失效、保存必被拒。
    const srcNow = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : '';
    if (!session.srcSig || _nodeFsEditSrcSig(srcNow) !== session.srcSig) {
      _nodeFsEditToast('节点内容在编辑期间有更新，按 Esc 退出重开再改');
      return;
    }
    if (!md.trim()) { _nodeFsEditToast('正文全空就不保存了——要删节点请在画布上操作'); return; }
    const restored = nodeFsRestore(md, session.sentinelMap);
    if (!restored || !restored.ok) {
      _nodeFsEditToast('这次改动保存不了：公式/表格/图占位对不上，按 Esc 退出后重开再试');
      return;
    }
    next = restored.src;
  } else {
    // 序列化＋按字面修补一条龙：手打 `#`/`-` 等记号自动转义成普通文字（591④ 拍板）；
    // 三档转义都对不上才拒存，且指明是哪一段
    const ser = _nodeFsSerializeVerified(session.container);
    next = ser.md;
    bad = ser.bad;
  }
  if (!String(next || '').trim()) { _nodeFsEditToast('正文全空就不保存了——要删节点请在画布上操作'); return; }
  if (bad) {
    _nodeFsEditToast(_nodeFsEditBadMessage(bad));
    _nodeFsEditFlashBad(session.container, bad);
    return;
  }
  const result = (typeof _nodeFsBoldWrite === 'function')
    ? _nodeFsBoldWrite(node, message, next, { summary: '渲染态编辑', okMessage: '已保存，并写回节点', verb: '编辑' })
    : { ok: false, message: '写回链路不可用' };
  if (!result || !result.ok) { _nodeFsEditToast((result && result.message) || '保存失败'); return; }
  // 人工定稿（T355 口径）：亲手改过正文＝全部开始不再收编这颗节点；只对自有节点生效
  //（函数内部自带 messageIndex 守卫），覆盖轨道的重生成行为与划词加粗一致
  if (typeof _markNodeHumanFinalized === 'function') {
    try { _markNodeHumanFinalized(node); } catch (e) { /* 标记失败不挡保存 */ }
  }
  if (typeof _saveCustomNodes === 'function') { try { _saveCustomNodes(); } catch (e) { /* 落盘失败不挡保存 */ } }
  if (stay) _nodeFsEditStay(session, node, message, next);
  else _nodeFsEditExit(true);
  _nodeFsEditToast(stay ? '已保存，仍在编辑（Ctrl+S 快存）' : (result.message || '已保存，并写回节点'));
}

function cancelNodeFsEdit() {
  if (!_nodeFsEditSession) return;
  _nodeFsEditConfirmHide();
  _nodeFsEditExit(true);
  _nodeFsEditToast('已取消编辑，改动已还原');
}

// ---------- 存完留编辑态（591④，Ctrl+S）＋关闭三选（591④）＋拒存指段闪烁 ----------

// 对不上的那块闪一下红框（拒存指路的视觉落点；预览窗跨 iframe 闪不了，只全屏层用）
let _nodeFsEditFlashTimer = null;
function _nodeFsEditFlashBad(container, bad) {
  if (!container || !bad || bad.domIndex < 0 || typeof document.createElement !== 'function') return;
  try {
    const el = container.children[bad.domIndex];
    if (!el || !el.classList) return;
    container.querySelectorAll('.nfs-edit-badblock').forEach((x) => { try { x.classList.remove('nfs-edit-badblock'); } catch (e) {} });
    el.classList.add('nfs-edit-badblock');
    if (_nodeFsEditFlashTimer) clearTimeout(_nodeFsEditFlashTimer);
    _nodeFsEditFlashTimer = setTimeout(() => {
      try { el.classList.remove('nfs-edit-badblock'); } catch (e) {}
      _nodeFsEditFlashTimer = null;
    }, 2600);
  } catch (e) { /* 假 DOM 闪不了不挡保存 */ }
}

// 三选条（改动未保存时关编辑面给出路：保存并退出／放弃修改／继续编辑）。
// 全屏层挂在全屏 body 上；预览页同款在内嵌脚本里各写一份（DOM 与行为不跨框）
let _nodeFsEditConfirmEl = null;
function _nodeFsEditConfirmHide() {
  if (_nodeFsEditConfirmEl) {
    try { _nodeFsEditConfirmEl.remove(); } catch (e) {}
    _nodeFsEditConfirmEl = null;
  }
}
function _nodeFsEditConfirmShow() {
  const session = _nodeFsEditSession;
  if (!session || _nodeFsEditConfirmEl || typeof document.createElement !== 'function') return;
  const host = (session.overlay && session.overlay.querySelector) ? session.overlay.querySelector('.graph-node-fs-body') : null;
  if (!host || !host.appendChild) return;
  const bar = document.createElement('div');
  bar.className = 'graph-node-fs-edit-confirm aurora-glass aurora-glass--compact';
  bar.innerHTML = '<span class="graph-node-fs-edit-confirm-msg">改动还没保存</span>'
    + '<button type="button" data-c="save" title="保存并退出编辑">保存并退出</button>'
    + '<button type="button" data-c="discard" title="不保存，退出编辑">放弃修改</button>'
    + '<button type="button" data-c="stay" title="回到编辑">继续编辑</button>';
  bar.addEventListener('click', (ev) => {
    const b = ev && ev.target && /** @type {any} */ (ev.target).closest ? /** @type {any} */ (ev.target).closest('[data-c]') : null;
    if (!b) return;
    if (ev.preventDefault) ev.preventDefault();
    const c = String(b.getAttribute('data-c') || '');
    _nodeFsEditConfirmHide();
    if (c === 'save') saveNodeFsEdit(false);
    else if (c === 'discard') cancelNodeFsEdit();
    // stay：只收条子，编辑态不动
  });
  host.appendChild(bar);
  _nodeFsEditConfirmEl = bar;
}

// 保存后不退出：按新原文重渲正文、锁原子块、session 基线跟着新原文走（origSrc 不更新的话
// 下次保存的对账就会拿旧文比新文），撤销栈重开一页（旧栈的快照对着已被换掉的 DOM）。
// 与 _nodeFsEditExit 的重渲段同一套取材口径，只是不收会话
function _nodeFsEditStay(session, node, message, src) {
  _nodeFsEditConfirmHide();
  // v2：Muya 自己就是编辑面，保存后不重渲（重渲会把编辑器连同光标一起换掉）。
  // 哨兵 map 的块原文与刚写回的 src 一致，下一次保存继续可用。
  if (session.engine === 'v2') {
    session.origSrc = src;
    // 指纹跟着「写回后读回来的原文」续签，而不是写回值本身：answer 节点的展示管道
    // （剥 extend／建议追问）可能让 _nodeFsSourceText 与 next 有差，拿 next 续签会让
    // 下一次 Ctrl+S 误判成「原文被别处改过」。读回口径与保存前的对账口径保持同一把尺。
    const readBack = typeof _nodeFsSourceText === 'function'
      ? String(_nodeFsSourceText(node, message) || '')
      : src;
    session.srcSig = _nodeFsEditSrcSig(readBack);
    session.dirty = false;
    try {
      const meta = session.overlay && session.overlay.querySelector ? session.overlay.querySelector('.graph-node-fs-meta') : null;
      if (meta && typeof _nodeFsReadingMeta === 'function') meta.textContent = _nodeFsReadingMeta(src);
    } catch (e) {}
    return;
  }
  const container = session.container;
  const keep = session.scroller ? session.scroller.scrollTop : 0;
  try {
    container.innerHTML = (typeof _nodeFsRenderedHtml === 'function')
      ? _nodeFsRenderedHtml(src, { parentId: String((message && message.timestamp) || node.timestamp || ''), sourceModule: node.moduleKey || '' })
      : '';
  } catch (e) { /* 渲染器缺席：正文保持编辑后的 DOM */ }
  try {
    const atoms = container.querySelectorAll('.katex, .katex-display, .mermaid-container, .viz-card, pre, img, input');
    for (let i = 0; i < atoms.length; i++) { try { atoms[i].setAttribute('contenteditable', 'false'); } catch (e) {} }
  } catch (e) {}
  session.origSrc = src;
  session.dirty = false;
  if (session.fmt && typeof session.fmt.reset === 'function') { try { session.fmt.reset(); } catch (e) {} }
  try {
    const meta = session.overlay && session.overlay.querySelector ? session.overlay.querySelector('.graph-node-fs-meta') : null;
    if (meta && typeof _nodeFsReadingMeta === 'function') meta.textContent = _nodeFsReadingMeta(src);
  } catch (e) {}
  if (session.scroller) { try { session.scroller.scrollTop = keep; } catch (e) {} }
  if (typeof _renderNotebookRich === 'function') { try { _renderNotebookRich(container); } catch (e) {} }
}

// 关闭全屏的守卫（graph-custom.closeNodeFullscreen 开头调用）：编辑中且有未保存改动
// → 弹三选条拦下（591④）；干净 → 顺手收会话放行
function _nodeFsEditCloseGuard() {
  const session = _nodeFsEditSession;
  if (!session) return false;
  if (!session.dirty) { _nodeFsEditExit(true); return false; }
  _nodeFsEditConfirmShow();
  return true;
}

// Esc capture（与浮条同口径：先收编辑、ui.js 的「Esc 关全屏」这轮不触发）：
// 有改动先弹三选条，干净则退出编辑、全屏留着（第二次 Esc 才是关全屏）
document.addEventListener('keydown', (ev) => {
  if (!ev || ev.key !== 'Escape' || !_nodeFsEditSession) return;
  if (ev.preventDefault) ev.preventDefault();
  if (ev.stopPropagation) ev.stopPropagation();
  // 三选条开着：这一下 Esc 只收条子，编辑态不动
  if (_nodeFsEditConfirmEl) { _nodeFsEditConfirmHide(); return; }
  // 工具条的链接输入行开着：这一下 Esc 只收输入行，编辑态不动
  if (_nodeFsEditSession.fmt && _nodeFsEditSession.fmt.escape()) return;
  if (_nodeFsEditSession.dirty) { _nodeFsEditConfirmShow(); return; }
  _nodeFsEditExit(true);
  _nodeFsEditToast('已退出编辑');
}, true);

// Ctrl+S＝快存不退出（591④）：存完留在编辑态继续改；✓ 保存按钮照旧存完退出。
// 输入行（链接/公式）开着时这一下只收行——带未定稿输入去保存会拿旧 DOM 存
document.addEventListener('keydown', (ev) => {
  if (!ev || ev.key !== 's' && ev.key !== 'S' || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  if (!_nodeFsEditSession) return;
  if (ev.preventDefault) ev.preventDefault();
  if (ev.stopPropagation) ev.stopPropagation();
  if (_nodeFsEditSession.fmt && _nodeFsEditSession.fmt.escape()) return;
  saveNodeFsEdit(true);
}, true);

// ---------- 新窗口渲染态编辑（2026-11-20，2026-11-18 三拍的第三块）----------
// 预览页只有快照 DOM（无渲染器、无主应用函数），分工与全屏层不同：预览窗＝哑编辑面
// （contenteditable＋原子块＋纯文本粘贴＋Esc 守卫，全在 node-fs-toolbar.js 的内嵌脚本里），
// 这里＝全部脑子。交接面：预览页把编辑后的容器 innerHTML 过桥（action:'edit'），本端
// 解析成离散 DOM 后走全屏保存同款四步（空检查→可见文本自检→_nodeFsBoldWrite→人工
// 定稿＋落盘）；成功后 ack 带回成品 HTML（_nodeFsEditRenderFresh 离屏重渲），预览页
// 直接换上＝所见即所存，预览页零渲染逻辑的红线不破。
// 校验段刻意做成同步函数（冒烟只写同步用例的域约束）：异步的只有成品重渲，由接收端
// （node-fs-toolbar.js _nodeFsPreviewAction）在 ok 时另调。

// 开窗时对原文打的指纹（djb2＋非空行数）：整篇写回没有加粗那套「在现原文里定位」的
// 自校准，开窗后原文若被更新过（重新生成／另一处已保存），旧窗整篇覆盖会静默冲掉
// 新内容——签名对不上就拒绝，让用户关窗重开。
// 口径（P0 实测，2026-12-08）：Muya 的 getMarkdown 会补空行、归一列表缩进与文末换行，
// 所以指纹只认「非空行序列」（行尾空白去掉、空行跳过），不能按全文字节——否则只改
// 排版的保存写回后再开一次就会误判成「原文被别处改过」。
function _nodeFsEditSrcSig(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  let h = 5381;
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/[ \t]+$/, '');
    if (!line) continue;
    n++;
    for (let j = 0; j < line.length; j++) h = ((((h << 5) + h) + line.charCodeAt(j)) >>> 0);
    // 行分隔符也入账：避免 ['ab','c'] 与 ['a','bc'] 拼出同一串
    h = ((((h << 5) + h) + 10) >>> 0);
  }
  return h.toString(36) + '_' + n.toString(36);
}

// 桥来的 HTML 只在主应用解析一次、只读不回注（序列化器与自检全部只读遍历）。
// 收口成独立函数：真浏览器真解析，冒烟换桩给假根（域文件只写同步用例、无 HTML 解析器）
function _nodeFsEditParseProbe(html) {
  const probe = document.createElement('div');
  probe.innerHTML = String(html || '');
  return probe;
}

// 预览页整篇写回上限：innerHTML 带 KaTeX 渲染产物，比 markdown 肥一个量级——
// 截断＝静默损坏，这里不截、超限直接拒（正常节点远够不着；file:// 场景无桥本就不给编辑）
const NODE_FS_EDIT_HTML_MAX = 2000000;

// 桥上保存（同步段）：资格闸重查（开窗后可能进了查阅/生成）→ 开窗后原文指纹对账 →
// 全屏层同节点编辑冲突拒 → 序列化 → 空检查 → 可见文本自检 → _nodeFsBoldWrite →
// 人工定稿＋自有节点落盘 → 全屏层开着同一节点就重渲。与 saveNodeFsEdit 同一把尺，
// 仅差「DOM 来自桥上解析」与指纹对账两处。
function _nodeFsEditFromBridge(node, html, srcSig, probeRoot) {
  if (typeof _nodeFsBoldWrite !== 'function' || typeof _nodeFsSerializeContent !== 'function') {
    return { ok: false, message: '写回链路不可用' };
  }
  if (!_nodeFsEditAvailable(node)) return { ok: false, message: '这个节点不支持渲染态编辑' };
  if (String(html || '').length > NODE_FS_EDIT_HTML_MAX) return { ok: false, message: '内容过大，保存不了' };
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  // 开窗后原文被更新过（重新生成／另一处已保存）：旧窗整篇覆盖＝冲掉新内容，拒绝
  const srcNow = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : '';
  if (!srcSig || String(srcSig) !== _nodeFsEditSrcSig(srcNow)) {
    return { ok: false, message: '节点内容在开窗后有更新，请关掉这个窗口重新打开再编辑' };
  }
  // 本页全屏层正在编辑同一节点：桥上写回会让那边基于旧 DOM 的保存把这次改动整篇冲掉
  if (_nodeFsEditSession && String(_nodeFsEditSession.nodeId || '') === String(node.id)) {
    return { ok: false, message: '本页全屏层正在编辑这个节点：先在那边保存或取消' };
  }
  const probe = probeRoot || _nodeFsEditParseProbe(html);
  // 序列化＋按字面修补一条龙（与全屏保存同一把尺，591④）：手打记号自动转义；
  // 三档都对不上才拒，文案指明哪一段（预览窗闪不了框，文字里带开头几个字帮定位）
  const ser = _nodeFsSerializeVerified(probe);
  const next = ser.md;
  if (!String(next || '').trim()) return { ok: false, message: '正文全空就不保存了——要删节点请在画布上操作' };
  if (ser.bad) return { ok: false, message: _nodeFsEditBadMessage(ser.bad) };
  const result = _nodeFsBoldWrite(node, message, next, { summary: '渲染态编辑（新窗口）', okMessage: '已保存，并写回节点', verb: '编辑' });
  if (!result || !result.ok) return { ok: false, message: (result && result.message) || '保存失败' };
  // 人工定稿（T355 口径）＋自有节点落盘——与全屏保存同款双守卫
  if (typeof _markNodeHumanFinalized === 'function') { try { _markNodeHumanFinalized(node); } catch (e) { /* 标记失败不挡保存 */ } }
  if (typeof _saveCustomNodes === 'function') { try { _saveCustomNodes(); } catch (e) { /* 落盘失败不挡保存 */ } }
  _nodeFsEditRefreshOverlayBody(node.id);
  // sig＝保存后的新原文指纹：预览窗 Ctrl+S 快存（存完留编辑态）要用它过下一轮对账
  return { ok: true, message: result.message || '已保存，并写回节点', src: next, sig: _nodeFsEditSrcSig(next) };
}

// 预览窗公式渲染查询（591②，2026-11-25）：预览页零渲染逻辑，渲染全在主应用——预览窗
// 「确定」时把 TeX 过桥，这里渲好把成品 HTML 随 ack 的 html 字段带回（纯只读，不写回，
// 节点/会话都不强求）。先按严格模式验一遍（有错如实回话，预览窗留在编辑态），过了再出成品
function _nodeFsTexRenderBridge(tex, display) {
  if (typeof /** @type {any} */ (window).katex === 'undefined' || !/** @type {any} */ (window).katex.renderToString) return { ok: false, message: '主应用的公式渲染器不可用' };
  const t = String(tex || '').replace(/^\s+|\s+$/g, '');
  if (!t) return { ok: false, message: '公式是空的' };
  if (t.length > 8000) return { ok: false, message: '这条公式太长了' };
  try { /** @type {any} */ (window).katex.renderToString(t, { throwOnError: true, displayMode: !!display }); }
  catch (e) { return { ok: false, message: 'TeX 写错了，改一改再确定' }; }
  try { return { ok: true, html: /** @type {any} */ (window).katex.renderToString(t, { throwOnError: false, displayMode: !!display }) }; }
  catch (e) { return { ok: false, message: '主应用的公式渲染器不可用' }; }
}

// 成品重渲（ok 后给 ack 用）：离屏 holder 走 openNodeNewWindow 同一条管线
// （renderMath／mermaid promise／viz force 全部落定）。渲染器缺席返回 null——
// 预览页保持编辑后的 DOM（降级可接受：正文语义已落盘，重开窗口即成品）
async function _nodeFsEditRenderFresh(node, src) {
  if (typeof _nodeFsRenderedHtml !== 'function') return null;
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node && node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const holder = document.createElement('div');
  holder.className = 'graph-node-fs-offscreen';
  holder.innerHTML = _nodeFsRenderedHtml(src, { parentId: String((message && message.timestamp) || (node && node.timestamp) || ''), sourceModule: node.moduleKey || '' });
  document.body.appendChild(holder);
  let out = '';
  try {
    if (typeof renderMath === 'function') { try { renderMath(holder); } catch (e) { /* 静态兜底 */ } }
    if (typeof renderMermaidInElement === 'function') { try { await renderMermaidInElement(holder); } catch (e) { /* 静态兜底 */ } }
    if (typeof _initVizIframes === 'function') { try { _initVizIframes(holder, { force: true }); } catch (e) { /* 静态兜底 */ } }
    out = String(holder.innerHTML || '');
  } catch (e) { out = ''; }
  try { holder.remove(); } catch (e2) { /* 沙箱兜底 */ }
  return out || null;
}

// 全屏层正开着同一节点时的就地重渲（桥上保存后那边还是开屏快照）：与 _nodeFsEditExit
// 的重渲段同款——滚动位置留住，meta 跟着新原文走。编辑中不动（入口已拒，这里双保险）
function _nodeFsEditRefreshOverlayBody(nodeId) {
  const overlay = /** @type {HTMLElement | null} */ (document.querySelector('.graph-node-fs-overlay'));
  if (!overlay || !overlay.querySelector) return;
  if (String((overlay.dataset && overlay.dataset.nodeFsId) || '') !== String(nodeId)) return;
  if (_nodeFsEditSession) return;
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
  if (!node || typeof _nodeFsRenderedHtml !== 'function') return;
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const src = typeof _nodeFsSourceText === 'function' ? String(_nodeFsSourceText(node, message) || '') : '';
  const container = overlay.querySelector('.graph-node-fs-content');
  if (!container) return;
  const scroller = overlay.querySelector('.graph-node-fs-body');
  const keep = scroller ? scroller.scrollTop : 0;
  try {
    container.innerHTML = _nodeFsRenderedHtml(src, { parentId: String((message && message.timestamp) || node.timestamp || ''), sourceModule: node.moduleKey || '' });
  } catch (e) { return; }
  try {
    const meta = overlay.querySelector('.graph-node-fs-meta');
    if (meta && typeof _nodeFsReadingMeta === 'function') meta.textContent = _nodeFsReadingMeta(src);
  } catch (e) { /* 沙箱兜底 */ }
  if (scroller) { try { scroller.scrollTop = keep; } catch (e) {} }
  if (typeof _renderNotebookRich === 'function') { try { _renderNotebookRich(container); } catch (e) {} }
}
