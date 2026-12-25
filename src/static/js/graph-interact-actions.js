// @ts-check
// ===== PhyMathia 知识网络画布：画布渲染、交互动作、选择与拖拽 =====

// T68：mermaid 节点级可见性门控——恢复画布此前对整图 .mermaid 全量即时解析
// （首屏长任务大头之一）。改 IntersectionObserver：含 mermaid 块的节点进视口
// （含 800px 余量，平移先解析后可见）才逐节点解析，长任务拆小；renderMermaidInElement
// 按 data-processed 跳已解析块、SVG 结果另有缓存，二次进入近免费。观察器在每次
// 全量重建后重挂（graphInner 会换实例）。
let _mermaidIO = null;
function _scheduleGraphMermaidRender() {
  clearTimeout(_graphMermaidTimer);
  _graphMermaidTimer = setTimeout(() => {
    _graphMermaidTimer = null;
    if (typeof renderMermaidInElement !== 'function' || !graphInner) return;
    if (!('IntersectionObserver' in window)) { renderMermaidInElement(graphInner).catch(() => {}); return; }
    const pendingNodes = Array.from(graphInner.querySelectorAll('.graph-node'))
      .filter(n => n.querySelector('.mermaid:not([data-processed="true"])'));
    if (!pendingNodes.length) return;
    if (_mermaidIO) _mermaidIO.disconnect();
    _mermaidIO = new IntersectionObserver(entries => {
      const hits = entries.filter(e => e.isIntersecting).map(e => e.target);
      if (!hits.length) return;
      hits.forEach(el => _mermaidIO.unobserve(el));
      // 节点可能在等待期被重建移除——已不在文档里的跳过
      for (const el of hits) {
        if (el.isConnected) renderMermaidInElement(el).catch(() => {});
      }
    }, { root: null, rootMargin: '800px 0px', threshold: 0 });
    pendingNodes.forEach(n => _mermaidIO.observe(n));
  }, 500);
}

function renderGraphCanvas(streaming) {
  graphCanvas = document.getElementById('graphCanvas');
  if (!graphCanvas) return;
  if (streaming) {
    clearTimeout(_graphMermaidTimer);
    _graphMermaidTimer = null;
  }
  const state = _graphState();
  const messages = _getChatHistory();
  graphView.selectedNodeIds = new Set();
  graphView.boxSelect = null;
  if (streaming && graphInner && graphView.nodes.length && messages.length) {
    _patchGraphStreaming(messages, state);
    return;
  }
  const appContainer = document.querySelector('.app-container');

  // T152：草稿卡是纯内存节点（不入 state），这里的全量清空会连卡带字一起冲掉
  // （发送开始/流结束/Φ 改图都走全量重建）——清空前先收集现存草稿，重建后带回
  const draftCarry = _collectDraftCarry();
  _removeSelectionBox();
  graphCanvas.innerHTML = '';
  graphView.nodes = [];
  graphView.edges = [];
  graphView.nodeById = {};
  if (!messages.length) {
    if (!(state.customNodes || []).length) {
      appContainer?.classList.add('graph-empty-active');
      graphView.selectMode = false;
      graphCanvas.innerHTML = `
        <div class="graph-new-session-wrap">
          <div class="graph-node graph-node-root graph-new-session-node">
            <div class="graph-node-header"><span class="graph-node-badge">新问题</span></div>
            <div class="graph-node-label">PhyMathia 探索网</div>
            <textarea class="graph-new-session-input" placeholder="问一个物理或数学问题..." onkeydown="if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();window.sendGraphNewSession(this)}"></textarea>
            <div class="graph-new-session-actions">
              <button class="graph-new-session-btn" onclick="sendGraphNewSession(this)">提问</button>
            </div>
          </div>
        </div>`;
      _applyGraphTextSelectionMode();
      return;
    }
    appContainer?.classList.remove('graph-empty-active');
  }
  appContainer?.classList.remove('graph-empty-active');

  // 裸图标浮层（2026-09-24 拍板：玻璃胶囊与右上角同质化）——容器只留布局不带磨砂，
  // 按钮静息透明、hover/激活才出小片；别给逐个按钮套 backdrop-filter，十来个 blur 层白烧性能。
  // 同日二拍：12 键一长条拆两簇——右下「看图 + 助手 + 产出」，左下「改图与审查」
  // （--left 变体，graph-override.css 第 4 段）；两个审查面板都锚在左下 fixed，
  // 2026-11-15 二拍把「修改历史」触发钮也放回左簇与面板同侧（图体检仍收在右下 ⋯）。
  const toolbar = document.createElement('div');
  toolbar.className = 'graph-canvas-toolbar';
  // 2026-11-15 方案 B（用户拍板）：同类动作合并进凹槽、低频项收进「⋯」。
  // 动机是「看不清」——三个叠加的原因：①细线图标静息无底板、浮在壁纸纹理上发虚；
  // ②9 枚按钮等距平铺，「+ −」（改视野）与「A− A+」（改字号）语义不同却同权重挨着；
  // ③SVG 线性图标与 ⌂ ⌗ 这类 Unicode 字形混排，小字号下后者笔画糊成一团。
  // 对策：视野（− 比例 + 适应）与字号各成一槽，槽自带浅底＝给图标承托；⌂/⌗ 换成
  // 同族线性图标（四角展开＝适应画布、方格＝整理）；散钮仍裸图标（2026-09-24 拍板不可回退）。
  // 缩放比例显示在槽中间——「现在多大」不用点按钮也看得见，也顺带把 −/+ 的语义钉死。
  const svgHead = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
  toolbar.innerHTML = '<button class="graph-tool-btn graph-search-btn" onclick="toggleGraphSearchPanel()" data-tip="搜索节点" aria-label="搜索节点" aria-pressed="false">'
    + svgHead + '<circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line>'
    + '</svg></button>'
    + '<div class="graph-tool-group" role="group" aria-label="视野">'
    + '<button class="graph-tool-btn graph-zoom-step" onclick="zoomGraph(0.85)" data-tip="缩小" aria-label="缩小">'
    + svgHead + '<path d="M6 12h12"></path></svg></button>'
    + '<button class="graph-tool-btn graph-zoom-readout" onclick="graphZoomReset()" data-tip="回到 100%" aria-label="当前缩放 100%，点击复位">100%</button>'
    + '<button class="graph-tool-btn graph-zoom-step" onclick="zoomGraph(1.2)" data-tip="放大" aria-label="放大">'
    + svgHead + '<path d="M12 6v12"></path><path d="M6 12h12"></path></svg></button>'
    + '<span class="graph-tool-sep" aria-hidden="true"></span>'
    + '<button class="graph-tool-btn" onclick="fitGraph()" data-tip="适应画布" aria-label="适应画布">'
    + svgHead + '<path d="M9 4H5a1 1 0 0 0-1 1v4"></path><path d="M15 4h4a1 1 0 0 1 1 1v4"></path>'
    + '<path d="M9 20H5a1 1 0 0 1-1-1v-4"></path><path d="M15 20h4a1 1 0 0 0 1-1v-4"></path></svg></button>'
    + '</div>'
    + '<div class="graph-tool-group" role="group" aria-label="字号">'
    + '<button class="graph-tool-btn graph-text-btn" onclick="graphTextScaleStep(-1)" data-text-scale-btn="-1" data-tip="字号调小" aria-label="字号调小">A−</button>'
    + '<button class="graph-tool-btn graph-text-btn" onclick="graphTextScaleStep(1)" data-text-scale-btn="1" data-tip="字号调大" aria-label="字号调大">A+</button>'
    + '</div>'
    // 自动整理是高频动作（2026-11-15 用户回拍）：方案 B 初版把它收进 ⋯，用一次就得多点一下，
    // 拿回主栏做散钮，位置沿用改版前的相对次序（字号槽之后、Φ 之前）。只有 ≤560px 窄屏
    // 空间实在放不下才降级进 ⋯（见 CSS .graph-more-item--compact），宽屏永远直接可见。
    + '<button class="graph-tool-btn graph-tool-arrange" onclick="autoArrangeGraph()" data-tip="自动整理" aria-label="自动整理">'
    + svgHead + '<rect x="4" y="4" width="6" height="6" rx="1.5"></rect><rect x="14" y="4" width="6" height="6" rx="1.5"></rect>'
    + '<rect x="4" y="14" width="6" height="6" rx="1.5"></rect><rect x="14" y="14" width="6" height="6" rx="1.5"></rect>'
    + '</svg></button>'
    + '<button class="graph-tool-btn graph-tool-more" onclick="toggleGraphToolbarMore(event)" data-tip="更多" aria-label="更多工具" aria-haspopup="true" aria-expanded="false">'
    + svgHead + '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"></circle>'
    + '<circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"></circle></svg></button>'
    + '<button class="graph-tool-btn graph-harness-btn" onclick="toggleGraphPet()" data-tip="Φ 网络助手" aria-label="Φ 网络助手" aria-pressed="true">'
    + '<span class="graph-harness-btn-phi">Φ</span></button>'
    + '<button class="graph-tool-btn graph-export-btn" onclick="toggleGraphExportMenu()" data-tip="导出" aria-label="导出">'
    + '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path>'
    + '</svg></button>'
    // ⋯ 菜单＝低频画布工具的「收纳位」（2026-11-15 用户二拍：这个位置要留着）。
    // 修改历史原先也窝在这里，但它的面板是 fixed 左下（left:16 / bottom:72），
    // 点一下要横跨整屏才看得见结果——已挪回左簇做直钮，与面板上下相邻。
    // 这里留审查（图体检）＋折叠/展开全部节点与快捷键速查；自动整理是窄屏专属副本。
    + '<div class="graph-tool-more-menu" role="menu" hidden>'
    + '<button class="graph-more-item graph-more-item--compact" role="menuitem" onclick="autoArrangeGraph();closeGraphToolbarMore()">'
    + svgHead + '<rect x="4" y="4" width="6" height="6" rx="1.5"></rect><rect x="14" y="4" width="6" height="6" rx="1.5"></rect>'
    + '<rect x="4" y="14" width="6" height="6" rx="1.5"></rect><rect x="14" y="14" width="6" height="6" rx="1.5"></rect></svg>'
    + '<span>自动整理</span></button>'
    + '<button class="graph-more-item" role="menuitem" onclick="toggleGraphConsistencyPanel();closeGraphToolbarMore()">'
    + svgHead + '<path d="M12 2l8 3v6c0 5-3.5 8.5-8 11-4.5-2.5-8-6-8-11V5z"></path><polyline points="9 12 11 14 15 10"></polyline></svg>'
    + '<span>图体检</span></button>'
    + '<button class="graph-more-item" role="menuitem" onclick="graphToggleAllNodesMinimize();closeGraphToolbarMore()">'
    + svgHead + '<polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline>'
    + '<line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'
    + '<span id="graphMoreMinimizeLabel">折叠全部节点</span></button>'
    // 快捷键速查（2026-11-15，backlog #469）：内容由 hotkeys.js 注册表自动渲染，
    // 只列真实支持的键。也可直接按 ? 打开。
    + '<button class="graph-more-item" role="menuitem" onclick="phyOpenHotkeyHelp();closeGraphToolbarMore()">'
    + svgHead + '<circle cx="12" cy="12" r="9"></circle>'
    + '<path d="M9.6 9.2a2.5 2.5 0 1 1 3.9 2.1c-1 .7-1.5 1.2-1.5 2.3"></path>'
    + '<line x1="12" y1="17" x2="12" y2="17"></line></svg>'
    + '<span>快捷键速查（?）</span></button>'
    + '</div>';
  graphCanvas.appendChild(toolbar);
  _zoomReadoutEl = toolbar.querySelector('.graph-zoom-readout');
  const toolbarEdit = document.createElement('div');
  toolbarEdit.className = 'graph-canvas-toolbar graph-canvas-toolbar--left';
  // 左簇＝改图三件（选择文字 / 联系 / 分组）＋修改历史（2026-11-15 用户回拍）。
  // 历史面板固定在左下（left:16 / bottom:72），按钮挪回左簇后与面板同侧、上下相邻，
  // 还省掉一次菜单点击；图体检仍属低频审查，留在右下 ⋯ 里。联系模式的图标同时从
  // 「两弧夹一线」换成标准链环（lucide link）：原图在 19px 下两条弧与中线糊成一坨。
  toolbarEdit.innerHTML = '<button class="graph-tool-btn graph-select-btn" onclick="graphToggleTextSelection()" data-tip="选择文字" aria-label="选择文字" aria-pressed="false">'
    + svgHead + '<path d="M8 4v16"></path><path d="M16 4v16"></path><path d="M12 2v20"></path>'
    + '</svg></button>'
    + '<button class="graph-tool-btn graph-link-btn" onclick="toggleGraphLinkMode()" data-tip="联系两点" aria-label="联系模式" aria-pressed="false">'
    + svgHead + '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"></path>'
    + '<path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"></path></svg></button>'
    + '<button class="graph-tool-btn" onclick="graphCreateGroup()" data-tip="建成分组" aria-label="将选中节点创建为分组">'
    + svgHead + '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>'
    + '<line x1="12" y1="11" x2="12" y2="17"></line><line x1="9" y1="14" x2="15" y2="14"></line>'
    + '</svg></button>'
    + '<span class="graph-tool-sep" aria-hidden="true"></span>'
    + '<button class="graph-tool-btn graph-history-btn" onclick="toggleGraphHistoryPanel()" data-tip="修改历史" aria-label="修改历史">'
    + svgHead + '<circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15.5 14"></polyline>'
    + '</svg></button>';
  graphCanvas.appendChild(toolbarEdit);
  // 工具条新建完同步一次字号按钮的 tooltip（顶层应用时它还不存在）
  _applyGraphTextScale();
  // 缩放读数同理：首帧的 _applyGraphTransform 在 rAF 里，这次先把上次的 zoom 填上，免得闪一个 100%
  _syncGraphZoomReadout(_graphState().zoom);
  _applyGraphTextSelectionMode();
  _applyGraphLinkMode();
  if (typeof /** @type {any} */ (window).syncGraphPetToggleButton === 'function') /** @type {any} */ (window).syncGraphPetToggleButton();
  _syncGraphSearchButtonState();
  if (graphSearchOpen) requestAnimationFrame(_performGraphSearch);

  graphInner = document.createElement('div');
  graphInner.className = 'graph-canvas-inner';
  graphCanvas.appendChild(graphInner);
  _bindGraphActionBus(graphInner); // 516：data-act 动作总线（见 graph-render.js 尾部），幂等挂新容器

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'graph-edge-layer');
  svg.setAttribute('width', '1');
  svg.setAttribute('height', '1');
  graphEdgeLayer = svg;
  graphInner.appendChild(svg);

  const savedPositions = state.layoutVersion === LAYOUT_VERSION ? (state.positions || {}) : {};
  const needsFit = state.layoutVersion !== LAYOUT_VERSION || Object.keys(savedPositions).length === 0;

  const data = _buildGraphData(messages, state);
  graphView.defaultEdges = data.edges;
  graphView.nodes = data.nodes;
  graphView.nodeById = data.nodeById;
  graphView.edges = _resolveGraphEdges(state, data.edges, data.nodeById);
  graphView.groups = Array.isArray(state.groups) ? state.groups.map(group => ({ ...group })) : [];
  _syncGroupMembers();
  _reapplyDraftCarry(draftCarry); // T152：带回要赶在节点 html 拼接之前，草稿卡才会随重建重新渲染出来

  _katexPendingCaptures = []; // 只收本轮全量重建的节点（流式补丁期间的残留作废，重建会重新登记）
  const html = graphView.groups.map(group => _renderGroupHtml(group)).join('')
    + graphView.nodes.map(n => _renderNodeHtml(n, messages, state)).join('');
  graphInner.insertAdjacentHTML('beforeend', html);

  // T376：屏外卡挂 content-visibility（占位尺寸来自持久化 sizes），得赶在首帧
  // 布局之前——插完就挂，浏览器第一次排版即可跳过视口外的卡
  if (typeof _applyNodeLazyLayout === 'function') _applyNodeLazyLayout(state);

  _applyGraphTransform();

  requestAnimationFrame(() => {
    // T69：KaTeX 可视性分档——只铺视口内节点，屏外的进视口再分批补铺；
    // 渲染记忆回填也只收实际铺过的节点（helper 内部处理）
    if (typeof _graphKatexVisiblePass === 'function') _graphKatexVisiblePass();
    else if (typeof renderMath === 'function') renderMath(graphInner);
    if (typeof _initVizIframes === 'function') _initVizIframes(graphInner);
    _measureNodes();
    if (needsFit) _runLayout(true);
    // 旧档的 x 是按老口径存的；列几何改了之后每次重建都先落回列心，
    // 否则层带在 0..N、节点还散在旧坐标，看起来像分列彻底失灵。
    if (typeof _realignGraphColumns === 'function') {
      const aligned = _realignGraphColumns({ force: true, silentUpdate: true, silentEdges: true });
      if (aligned && aligned.moved.length) {
        if (needsFit && typeof fitGraph === 'function') fitGraph();
        if (typeof _savePositions === 'function') _savePositions();
        // needsFit 路径的 transform 已随 _runLayout 写到力学模拟位：静默落列心后必须
        // 补一次全量刷新，否则首帧 DOM 与模型/存档脱节上千像素（下次重建整排跳位）。
        if (needsFit) _updateNodeTransforms();
      }
    }
    // 实体落座（2026-11-24）：旧档/导入/恢复里压着的卡在这里清掉——有存档坐标的先落座
    // （先建的先落），还没存过位的新节点最后落座＝给所有人让位。挪了人就落盘，否则
    // 下次重建又读回压着的旧坐标、再排一遍。
    if (typeof _resolveGraphNodeOverlaps === 'function') {
      const pushed = _resolveGraphNodeOverlaps({ prior: Object.keys(savedPositions) });
      if (pushed.length) {
        if (typeof _savePositions === 'function') _savePositions();
        _updateNodeTransforms();
      }
    }
    if (!needsFit) {
      _updateNodeTransforms();
      if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    }
    _redrawEdges();
    // 首帧的边是拿「此刻」的端口矩形画的：屏外卡（T376 content-visibility）此刻只有
    // 占位尺寸，真身要等它进视口才排——把卡几何交给 ResizeObserver 盯着，尺寸一变就
    // 重锚受影响的边，免得用户把卡放大到眼前时线端悬在卡外（详见 _observeNodeGeometry）
    if (typeof _observeNodeGeometry === 'function') _observeNodeGeometry();
    // 预览渲染归族至 harness-preview.js（T261 拆分）：viewer 子集无该文件，守卫调用
    if (typeof _renderGraphHarnessPreview === 'function') _renderGraphHarnessPreview();
    _scheduleGraphMermaidRender();
  });

  if (state.layoutVersion !== LAYOUT_VERSION) {
    state.layoutVersion = LAYOUT_VERSION;
    _saveGraphState(state);
  }
}

function sendGraphNewSession(el) {
  const node = el && el.closest ? el.closest('.graph-new-session-node') : null;
  const input = node && node.querySelector('.graph-new-session-input');
  const text = input ? input.value.trim() : '';
  if (text && typeof window.startQuestionWorkflow === 'function') window.startQuestionWorkflow(text);
}

function graphModuleAction(action, nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node) return;
  // 最小化对消息派生节点与自定义节点统一处理（自定义节点没有 messageIndex）
  if (action === 'minimize') {
    _toggleGraphNodeMinimize(node);
    return;
  }
  const messages = _getChatHistory();
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const parentId = String((message && message.timestamp) || node.timestamp || '');
  // T361：追问一律落工作流链路（宿主节点现场解析），消息簇链路退役——
  // 自定义节点（messageIndex<0）过去在这里直接 return，两条链路语义不一致（T363）。
  // confused（没看懂）分支已随 T335 整体退役（2026-10-17），不再有这条 action。
  if (action === 'followup') {
    if (typeof followUpModule === 'function') followUpModule(node.moduleKey || 'extend', parentId, undefined, node.id);
  } else if (action === 'delete') {
    _deleteSingleGraphNode(node);
  }
}

// ===== T361：分支入口的宿主节点解析（消息派生节点与自定义节点同口径）=====
// 画布上的「追问/方向钮/苏格拉底作答」过去各自按消息锚点走消息链；退役后一律
// 先解析出宿主节点 id（自定义节点按 timestamp+moduleKey 匹配，消息派生节点按
// m-<ts>-<module> 复原，都落空再退回同 timestamp 的模块/回答节点），再交工作流建点。
function _resolveBranchHostNode(parentTs, sourceModule) {
  const ts = String(parentTs || '');
  if (!ts) return null;
  const state = (typeof _graphState === 'function') ? _graphState() : {};
  const custom = (typeof _findCustomBranchParent === 'function')
    ? _findCustomBranchParent(state.customNodes || [], ts, sourceModule || '')
    : null;
  if (custom) {
    const live = _findGraphNode(custom.id);
    if (live) return live;
  }
  const candidates = [];
  if (sourceModule) candidates.push(_graphNodeId('m', ts, sourceModule));
  if (sourceModule === 'extend') {
    candidates.push(_graphNodeId('m', ts, 'socratic'));
    candidates.push(_graphNodeId('m', ts, 'learn'));
  }
  candidates.push(_graphNodeId('a', ts));
  for (const id of candidates) {
    const node = _findGraphNode(id);
    if (node) return node;
  }
  // 兜底：同 timestamp 的模块/回答节点（自定义节点 timestamp 可能与消息不同）
  const byTs = (graphView.nodes || []).find(n => String(n.timestamp || '') === ts
    && (n.kind === 'module' || n.kind === 'answer')
    && (!sourceModule || !n.moduleKey || n.moduleKey === sourceModule));
  return byTs || null;
}

// 分支从宿主节点的哪个输出口长出去：按端口标签（追问/进阶学习/回答练习）在已渲染的
// 输出口里找，找不到退回 out-0（各模块基础出口表的第一口正好就是它）。
function _branchSourcePort(node, branchType) {
  if (!node) return 'out-0';
  const want = branchType === 'learn' ? ['进阶学习', '进阶方向']
    : branchType === 'socratic' ? ['回答练习', '问题1']
      : ['追问'];
  try {
    const el = (typeof graphInner !== 'undefined' && graphInner && graphInner.querySelector)
      ? graphInner.querySelector('[data-node-id="' + node.id + '"]') : null;
    if (el) {
      const raw = el.querySelectorAll ? el.querySelectorAll('.graph-output-port') : null;
      const ports = (raw && typeof raw.length === 'number') ? Array.prototype.slice.call(raw) : [];
      const decode = (v) => { try { return v ? decodeURIComponent(v) : ''; } catch (e) { return v || ''; } };
      for (const port of ports) {
        const label = decode(port.dataset && port.dataset.portLabel);
        if (want.includes(label)) return (port.dataset && port.dataset.portId) || 'out-0';
      }
      if (ports.length) return (ports[0].dataset && ports[0].dataset.portId) || 'out-0';
    }
  } catch (e) { /* 沙箱/半渲染态取不到 DOM 时按基础第一口 */ }
  return 'out-0';
}

// 批量折叠（⋯ 菜单）时抑制逐卡重画：下面每收一张卡都会量测＋重画边，N 张卡就是
// N 次全量重画。批量入口把这个标志置起，收尾统一跑一次（var 避免跨文件顶层 TDZ）。
var _graphBatchMinimize = false;

function _toggleGraphNodeMinimize(node) {
  const nextMinimized = !node.minimized;
  node.minimized = nextMinimized;
  const state = _graphState();
  if (node.messageIndex >= 0 && (node.kind === 'module' || node.kind === 'answer')) {
    // 消息派生模块/回答簇：沿用 collapsed 映射持久化
    const messages = _getChatHistory();
    const message = messages[node.messageIndex];
    const parentId = message ? String(message.timestamp || '') : '';
    const moduleKey = node.kind === 'module' ? node.moduleKey : 'answer';
    if (typeof window.setModuleVisibility === 'function') {
      window.setModuleVisibility(parentId, moduleKey, 'collapsed', nextMinimized);
    }
  } else if (state && Array.isArray(state.customNodes)) {
    // 自定义节点：minimized 状态直接写入 customNodes 并保存
    const idx = state.customNodes.findIndex(function (cn) { return String(cn.id) === String(node.id); });
    if (idx >= 0) {
      state.customNodes[idx].minimized = nextMinimized;
      _saveGraphState(state);
    }
  }
  const el = graphInner && graphInner.querySelector ? graphInner.querySelector('[data-node-id="' + node.id + '"]') : null;
  // T69：折叠卡当初没建内容子树（占位符），首次展开走整卡重建
  // （_refreshWorkflowNodeUi 自带 KaTeX/mermaid/测量/重画），不只是切类
  // 素材篮（2026-10-22 修复）：输入节点的出口长在卡片体内（每行一枚），折叠态
  // 改由输出列出口（见 _renderOutputPorts 折叠例外）。快路径只切 .minimized 类
  // 不重建 DOM，会留下两处隐患——隐藏的旧行口被 _graphPortEl 先查到（display:none
  // 的 rect 全 0，边锚点当场跑到画布左上角），且折叠态该有的输出列根本没生成。
  // 两个方向都走整卡重建，渲染函数成为唯一事实源。旧版输入节点（只读）出口本在
  // 输出列，不受影响，仍走快路径。
  const isSourceBasket = node.kind === 'source'
    && typeof _sourceIsLegacyNode === 'function' && !_sourceIsLegacyNode(node);
  if (el && (isSourceBasket || (!nextMinimized && el.querySelector('[data-body-ph]')))) {
    if (typeof _refreshWorkflowNodeUi === 'function') {
      _refreshWorkflowNodeUi(node);
      return;
    }
  }
  if (el) {
    el.classList.toggle('minimized', nextMinimized);
    if (nextMinimized) {
      el.style.removeProperty('width');
      el.style.removeProperty('min-width');
      el.style.removeProperty('max-width');
      el.style.removeProperty('height');
      el.style.removeProperty('min-height');
    } else {
      if (node.customWidth) {
        el.style.setProperty('width', node.customWidth + 'px', 'important');
        el.style.setProperty('min-width', node.customWidth + 'px', 'important');
        el.style.setProperty('max-width', node.customWidth + 'px', 'important');
      }
      if (node.customHeight) {
        el.style.setProperty('height', node.customHeight + 'px', 'important');
        el.style.setProperty('min-height', node.customHeight + 'px', 'important');
      }
    }
    const toggle = el.querySelector('.graph-node-minimize-toggle');
    if (toggle) {
      toggle.textContent = nextMinimized ? '+' : '−';
      toggle.title = nextMinimized ? '展开' : '最小化';
    }
    // 批量折叠时逐卡重画让给收尾那一次（大图上一键收几十张卡不至于卡住）
    if (!_graphBatchMinimize) {
      _measureNodes();
      _updateNodeTransforms();
      _redrawEdges();
    }
  }
}

function _startLinkDrag(event, portEl) {
  event.preventDefault();
  event.stopPropagation();
  const nodeEl = portEl.closest('.graph-node');
  const node = nodeEl ? _findGraphNode(nodeEl.dataset.nodeId) : null;
  if (!node) return;
  const isInput = portEl.classList.contains('graph-input-port');
  const decodeAttr = (value) => {
    try { return value ? decodeURIComponent(value) : ''; } catch (e) { return value || ''; }
  };
  let itemMeta = null;
  if (portEl.dataset.portItem) {
    try { itemMeta = JSON.parse(decodeAttr(portEl.dataset.portItem)); } catch (e) { itemMeta = null; }
  }
  graphView.linkDrag = {
    mode: isInput ? 'input' : 'output',
    nodeId: node.id,
    portId: portEl.dataset.portId,
    portMeta: {
      type: portEl.dataset.portType || (isInput ? 'input' : 'branch'),
      branchType: portEl.dataset.portBranch || (isInput ? '' : 'followup'),
      attribute: portEl.dataset.attribute || '',
      question: decodeAttr(portEl.dataset.portQuestion),
      level: portEl.dataset.portLevel || '',
      label: decodeAttr(portEl.dataset.portLabel),
      item: itemMeta,
      dragCreates: portEl.dataset.portDrag ? decodeAttr(portEl.dataset.portDrag) : '',
      // T264 内容类型管线：输出口 DOM 的 data-port-content-type（配方口有值）透传给
      // 拖拽对象，将来「输入口按内容类型点亮」等按类型的功能从这里取源数据
      contentType: portEl.dataset.portContentType || '',
    },
    pointerId: event.pointerId,
    currentX: null,
    currentY: null,
  };
  // ComfyUI 式搬移（2026-11-21）：从已连线输入口起拖＝搬移那条边（松手改指向），
  // 不再新增第二条。口上恰有一条入边才锁搬移；junction/hub 扇入口多线不锁
  // （搬哪条有歧义，保持原「新建」行为）。落空白仍是断开（松手分支原语义）。
  if (isInput) {
    const dragToPort = portEl.dataset.portId || 'in-0';
    const incoming = (graphView.edges || []).filter(edge =>
      edge.to === node.id && (edge.toPort || 'in-0') === dragToPort && edge.from !== node.id);
    if (incoming.length === 1) {
      graphView.linkDrag.movedEdge = {
        from: incoming[0].from,
        fromPort: incoming[0].fromPort || 'out-0',
        to: incoming[0].to,
        toPort: incoming[0].toPort || 'in-0',
        custom: !!incoming[0].custom,
      };
    }
  }
  graphView.pointerId = event.pointerId;
  graphView.moved = false;
  graphCanvas?.classList.add('linking');
  _applyLinkDragTypeHighlight();
  _redrawEdges();
}

// 拖线松手/悬停共用的「落点在哪个节点身上」：只认 .graph-node 祖先，落在端口上时
// 上层分支已先行处理，这里兜底返回同一节点（端口也在节点内）。
function _linkDragNodeEl(event) {
  if (!event.target || typeof event.target.closest !== 'function') return null;
  return event.target.closest('.graph-node');
}

// 拖线悬停高亮（2026-10-10 统一吸附）：指针下方是「松手即可吸附」的节点时打高亮，
// 让用户松手前就知道会连上。输出口拖拽认「能加输入口」的目标；输入口拖拽认「至少有
// 一个输出口」的目标；自己永远不高亮（自连禁）。指针捕获会让 event.target 恒为起点
// 端口，所以用 elementFromPoint 做真实命中测试。
function _updateLinkDragHover(clientX, clientY) {
  _clearLinkDragHover();
  const drag = graphView.linkDrag;
  if (!drag) return;
  const hit = (typeof document !== 'undefined' && document.elementFromPoint)
    ? document.elementFromPoint(clientX, clientY)
    : null;
  const nodeEl = hit && typeof hit.closest === 'function' ? hit.closest('.graph-node') : null;
  if (!nodeEl || !graphInner || !graphInner.contains(nodeEl)) return;
  const _nodeEl = /** @type {HTMLElement} */ (nodeEl);
  if (_nodeEl.dataset.nodeId === drag.nodeId) return;
  if (drag.mode === 'output') {
    const target = _findGraphNode(_nodeEl.dataset.nodeId);
    // junction（2026-10-11）固定单进口（不加口门里关着），但它就是合法的汇入
    // 落点——悬停高亮放行，松手走 _connectPorts 的 in-0 扇入
    const targetOk = target && (target.kind === 'junction'
      || (typeof _nodeCanAddInputPorts === 'function' && _nodeCanAddInputPorts(target)));
    if (targetOk) {
      nodeEl.classList.add('graph-link-drop-target');
    }
  } else if (nodeEl.querySelector('.graph-output-port')) {
    nodeEl.classList.add('graph-link-drop-target');
  }
}

function _clearLinkDragHover() {
  graphInner?.querySelectorAll('.graph-node.graph-link-drop-target').forEach(el => el.classList.remove('graph-link-drop-target'));
}

// T321 拖线类型对口点亮：拖拽端口带内容类型时（配方输出口 data-port-content-type /
// 配方具名输入口 data-port-type），把画布上对口端口点亮——输出口拖拽点亮同类型
// 输入口，输入口拖拽点亮同类型输出口。纯视觉指引：类型绝不拦线（2026-10-10 连线
// 自由化拍板），非对口端口照常可落。拖拽开始时一次性点亮（拖动中流式重渲染会掉类，
// 属可接受的瞬态缺口），结束统一清。注意与 _clearLinkDragHover 分开：后者每次
// pointermove 都跑，会把拖拽开始时点亮的类立刻抹掉。
function _applyLinkDragTypeHighlight() {
  _clearLinkDragTypeHighlight();
  const drag = graphView.linkDrag;
  if (!drag || !drag.portMeta || !graphInner || typeof graphInner.querySelectorAll !== 'function') return;
  let selector = '';
  if (drag.mode === 'output' && drag.portMeta.contentType) {
    selector = '.graph-input-port[data-port-type="' + drag.portMeta.contentType + '"]';
  } else if (drag.mode === 'input' && drag.portMeta.type
    && typeof RECIPE_PORT_TYPE_LABELS !== 'undefined' && RECIPE_PORT_TYPE_LABELS[drag.portMeta.type]) {
    // 输入口的 data-port-type 就是内容类型轴（T263），输出口的在 data-port-content-type（T264）
    selector = '.graph-output-port[data-port-content-type="' + drag.portMeta.type + '"]';
  }
  if (!selector) return;
  graphInner.querySelectorAll(selector).forEach(el => el.classList.add('graph-port-type-match'));
}

function _clearLinkDragTypeHighlight() {
  graphInner?.querySelectorAll('.graph-port.graph-port-type-match')
    .forEach(el => el.classList.remove('graph-port-type-match'));
}

function _connectPorts(fromNodeId, fromPort, toNodeId, toPort) {
  if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return;
  const fromNode = _findGraphNode(fromNodeId);
  const toNode = _findGraphNode(toNodeId);
  if (!_canConnect(fromNode, fromPort, toNode)) {
    _flashInvalidConnection();
    return;
  }
  _pushGraphUndo();
  const state = _graphState();
  state.connections = state.connections || [];
  state.removedEdges = state.removedEdges || [];
  state.connections = state.connections.filter(c => {
    const sameSource = c.from === fromNodeId && (c.fromPort || 'out-0') === fromPort;
    const sameInput = c.to === toNodeId && (c.toPort || 'in-0') === toPort;
    // junction（2026-10-11）扇出口子：源是中转节点时同源边不顶掉——out-0 一源
    // 可带多目标（1→多/多→多都靠这条）。hub 的同口互顶（汇聚口按"替换来源"语义）
    // 与 junction 的单口多线 fan-in 不互斥，各自原样。
    if (sameSource && fromNode.kind === 'junction') return true;
    return !sameSource && (toNode.kind !== 'hub' || !sameInput);
  });
  let resolvedToPort = toPort || 'in-0';
  // 统一吸附/自动长口（2026-10-10）：凡是过加口门的节点，连线一律「瞄准的口空着就用
  // 它、占用就顺延到下一个空口、口不够就长一个」——此前只有配方模块享有（T263），
  // hub 退役后多路汇拢全靠这条路径。isRoot 根卡基础口数与渲染口径一致取 0。
  if (typeof _nodeCanAddInputPorts === 'function' && _nodeCanAddInputPorts(toNode)) {
    const free = _freeModuleInputPort(state, toNodeId, resolvedToPort);
    resolvedToPort = free.port;
    const baseCount = toNode.isRoot ? 0 : _nodeBaseInputPortCount(toNode);
    state.inputPortCounts = state.inputPortCounts || {};
    state.inputPortCounts[toNodeId] = Math.max(
      state.inputPortCounts[toNodeId] || 0,
      Math.max(0, free.index - baseCount + 1)
    );
  }
  const edge = {
    from: fromNodeId,
    fromPort: fromPort || 'out-0',
    to: toNodeId,
    toPort: resolvedToPort,
    type: 'custom',
    custom: true,
  };
  state.removedEdges = state.removedEdges.filter(key => key !== _edgeKey(edge));
  state.connections.push(edge);
  _saveGraphState(state);
  // 建边会改输出口「待命名」继承身份（T266 是渲染时从 graphView.edges 现算的）——
  // 必须全量重渲染（内部自会重解析边），只重画线层不更新端口文字
  renderGraphCanvas();
}

// ComfyUI 式搬移收口（2026-11-21）：拖已连线输入口松手＝改写旧边指向，不新增第二条
// 线（_startLinkDrag 已在口上恰有一条入边时记 movedEdge）。与 _connectPorts 的差别：
// 不走统一吸附/自动长口——输入口序位原地不动（in-0 还是 in-0），这正是「改线」与
// 「加线」的分界。旧边是结构边（模块默认出口）时登记 removedEdges 顶替，防日后断开
// 该口时默认边复活；新输出口已有自定义线时按 sameSource 一口一线语义顶掉（与直接
// 连线的归宿一致；junction 扇出口不顶，模块默认边也不顶——socratic/learn 一对多是
// 特性，非多出口默认边被 custom 占用后由 _resolveGraphEdges 的 occupiedOutputs 自动
// 遮蔽）。落回原源口是无操作；落到目标节点自己的出口（自连）走 _canConnect 红闪、
// 边保持原样。无 movedEdge 时原样回落 _connectPorts（从空输入口起拖行为不变）。
function _finishInputLinkDrag(sourceNodeId, sourcePortId, drag) {
  const moved = drag && drag.movedEdge;
  if (!moved) {
    _connectPorts(sourceNodeId, sourcePortId, drag.nodeId, drag.portId);
    return;
  }
  const newFromPort = sourcePortId || 'out-0';
  if (sourceNodeId === moved.from && newFromPort === moved.fromPort) return;
  const fromNode = _findGraphNode(sourceNodeId);
  const toNode = _findGraphNode(moved.to);
  if (!_canConnect(fromNode, newFromPort, toNode)) {
    _flashInvalidConnection();
    return;
  }
  _pushGraphUndo();
  const state = _graphState();
  state.connections = state.connections || [];
  state.removedEdges = state.removedEdges || [];
  if (!(fromNode && fromNode.kind === 'junction')) {
    const stealKeys = new Set();
    for (const edge of (graphView.edges || [])) {
      if (edge.custom && edge.from === sourceNodeId && (edge.fromPort || 'out-0') === newFromPort
        && !(edge.to === moved.to && (edge.toPort || 'in-0') === moved.toPort)) {
        stealKeys.add(_edgeKey(edge));
      }
    }
    if (stealKeys.size) {
      state.connections = state.connections.filter(item => !stealKeys.has(_edgeKey(item)));
    }
  }
  const staleKey = _edgeKey(moved);
  const newEdge = { from: sourceNodeId, fromPort: newFromPort, to: moved.to, toPort: moved.toPort };
  if (moved.custom) {
    // 自定义边原地改写：一步撤销、输入口序位不动；拖拽期间底账被改（并行会话/
    // 撤销）找不到旧边时兜底摘旧＋建新
    const target = state.connections.find(item =>
      item.from === moved.from && (item.fromPort || 'out-0') === moved.fromPort
      && item.to === moved.to && (item.toPort || 'in-0') === moved.toPort);
    if (target) {
      target.from = newEdge.from;
      target.fromPort = newEdge.fromPort;
    } else {
      state.connections = state.connections.filter(item => _edgeKey(item) !== staleKey);
      state.connections.push({ ...newEdge, type: 'custom', custom: true });
    }
  } else {
    // 结构边（模块默认出口）：登记 removedEdges 顶替＋落自定义边，端口序位不变
    state.removedEdges = Array.from(new Set([...state.removedEdges, staleKey]));
    state.connections.push({ ...newEdge, type: 'custom', custom: true });
  }
  state.removedEdges = state.removedEdges.filter(key => key !== _edgeKey(newEdge));
  _saveGraphState(state);
  // 改边会改两侧输出口「待命名」继承身份（T266 渲染时现算）——必须全量重渲染
  renderGraphCanvas();
}

function _createQuestionNodeFromPort(sourceNode, sourcePortId, portMeta, x, y) {
  const state = _graphState();
  _pushGraphUndo();
  const nodeId = 'question-custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  const sourceText = sourceNode.title || sourceNode.summary || _nodeStoredContent(sourceNode) || '该内容';
  state.customNodes = state.customNodes || [];
  state.customNodes.push({
    id: nodeId,
    kind: 'user',
    moduleKey: '',
    manual: true,
    content: '请讲解：' + sourceText,
    status: 'done',
    summary: '',
    analysis: '',
    analysisHash: '',
    inputHash: '',
    generatedAt: 0,
    requirements: '',
    busy: false,
    generated: false,
    maxItems: 0,
    items: [],
    edges: [],
    fileId: sourceNode.fileId || '',
    fileName: sourceNode.fileName || '',
    generatedNodeIds: [],
    category: sourceNode.category || 'other',
    formulas: sourceNode.formulas || [],
    sourceNodeId: sourceNode.id,
    x,
    y,
    depth: 2,
    targetAngle: 0,
    isRoot: false,
    timestamp: Date.now(),
    pinned: false,
    fixedX: null,
    fixedY: null,
    customWidth: 300,
    customHeight: null,
    w: 0,
    h: 0,
    vx: 0,
    vy: 0,
  });
  state.connections = state.connections || [];
  state.connections.push({
    from: sourceNode.id,
    fromPort: sourcePortId || 'out-0',
    to: nodeId,
    toPort: 'in-0',
    type: 'custom',
    custom: true,
  });
  _saveGraphState(state);
  renderGraphCanvas();
}

function _createBranchNodeFromOutput(sourceNodeId, sourcePortId, portMeta, x, y) {
  if (phyIsReadonly()) { phyReadonlyBlock('创建分支'); return; }
  const sourceNode = graphView.nodeById[sourceNodeId];
  if (!sourceNode || !portMeta) return;

  const label = String(portMeta.label || '');
  const type = String(portMeta.type || '');
  const branchType = String(portMeta.branchType || '');
  // 节点配方（P1）：出口声明的拖出目标（drag_creates）优先于内置启发式。
  // draft 不拦（落回下面的默认草稿路径）；user 建预填问题节点；connected:<key>
  // 建已连线的官方入口节点。未声明或非配方端口走原逻辑，内置节点行为零变化。
  const dragForm = String(portMeta.dragCreates || '');
  if (dragForm === 'user') {
    _createQuestionNodeFromPort(sourceNode, sourcePortId, portMeta, x, y);
    return;
  }
  if (/^connected:[a-z_]+$/.test(dragForm)) {
    _createConnectedManualNode(dragForm.slice('connected:'.length), x, y, sourceNodeId, sourcePortId);
    return;
  }
  const option = _findManualOptionByPort(portMeta);
  // 待命名附加输出口（＋手动加出、未连线继承名字）：身份未定，拖到空处不再预设
  // 「提问」——打开添加节点面板（与双击空白
  // 同款）由用户自己选；选中后经挂起连线（addBlankNodePendingLink →
  // _consumePendingPortLink）建点即自动连回本口，关闭面板则什么都不建。
  // 具名口不进此分支（身份已定，沿用各自拖出目标：问题/追问口→提问卡、
  // 配方口→drag_creates 声明）。
  // 269：显示名可能是「连线采纳来的」（匿名附加口连上输入口后继承下游身份——名字
  // 是下游类型不是提问语义），不能只认「待命名」三个字。身份现场按基础出口表重算
  // （与渲染 adopted 判定同一事实源）：序数落在表外＝附加口，已采纳名也走面板分支；
  // 不信拖拽 dataset 的显示名（采纳名渲染时已写进 dataset，手里那份 portMeta 已被污染）。
  const portIndex = parseInt(String(sourcePortId || 'out-0').replace('out-', ''), 10) || 0;
  const basePorts = typeof _nodeBaseOutputPorts === 'function' && typeof _getChatHistory === 'function'
    ? _nodeBaseOutputPorts(sourceNode, _getChatHistory())
    : null;
  const isAdditionalPort = Array.isArray(basePorts) && portIndex >= basePorts.length;
  // T272：junction 的单出口是基础口（恒在出口表内，附加口判定够不着），但它没有
  // 自己的拖出目标——拖空同样开添加节点面板（挂起连线同款），选中后自动接回本口；
  // 过去落到默认草稿路径建 draft 提问卡，从中继往外再接一个中转凭空多两步。
  // 素材篮条目口（2026-10-22 重做）：type 留空、身份=素材本身，拖空与待命名口
  // 同款打开添加节点面板自选（选中后经挂起连线自动接回本口）
  if (sourceNode.kind === 'source' && portMeta.item && portMeta.item.kind) {
    openAddBlankNodeModal(x, y);
    addBlankNodePendingLink = { sourceNodeId, sourcePortId: sourcePortId || 'out-0' };
    return;
  }
  if (label === '待命名' || isAdditionalPort || sourceNode.kind === 'junction') {
    openAddBlankNodeModal(x, y);
    addBlankNodePendingLink = { sourceNodeId, sourcePortId: sourcePortId || 'out-0' };
    return;
  }
  // 「没看懂」标签与 confused 分支已随 T335 退役（2026-10-17）——端口名单里没有它，
  // 拖线侧不会再产生 confused。
  const questionLike = label === '追问' || label === '直接问AI' || label === '回答练习'
    || /^追问/.test(label)
    || type === 'socratic'
    || type === 'learn'
    || branchType === 'continue'
    || branchType === 'learn';

  if (option && !questionLike) {
    _createConnectedManualNode(option.key, x, y, sourceNodeId, sourcePortId);
    return;
  }

  const messages = _getChatHistory();
  const sourceMessage = sourceNode.messageIndex >= 0 ? messages[sourceNode.messageIndex] : null;
  const sourceModule = sourceNode.moduleKey || '';
  const meta = {
    ...portMeta,
    sourceModule,
    parentId: String(sourceMessage?.timestamp || sourceNode.timestamp || ''),
    fromPort: sourcePortId || '',
  };
  const nodeId = 'draft-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  const draftNode = {
    id: nodeId,
    kind: 'draft',
    x,
    y,
    w: 340,
    h: 180,
    vx: 0,
    vy: 0,
    isRoot: false,
    isBranch: true,
    messageIndex: -1,
    timestamp: Date.now(),
    moduleKey: sourceModule,
    // T152：标记所属会话——全量重渲带回草稿时只带本会话的，防切会话串场
    sessionId: _currentSessionId(),
    branchType: meta.branchType || 'followup',
    portMeta: meta,
    pinned: false,
    fixedX: null,
    fixedY: null,
    customWidth: 340,
    customHeight: null,
    minimized: false,
  };
  graphView.nodes.push(draftNode);
  graphView.nodeById[nodeId] = draftNode;
  graphView.edges.push({
    from: sourceNodeId,
    fromPort: sourcePortId || 'out-0',
    to: nodeId,
    toPort: 'in-0',
    type: 'draft',
    custom: true,
    draft: true,
  });
  graphInner.insertAdjacentHTML('beforeend', _renderDraftNodeHtml(draftNode));
  _measureNodes();
  _redrawEdges();
  _updateNodeTransforms();
}

function _findManualOptionByPort(portMeta) {
  const candidates = [portMeta?.label, portMeta?.attribute, portMeta?.type].filter(Boolean);
  return MANUAL_NODE_OPTIONS.find(option =>
    candidates.some(candidate => candidate === option.key || candidate === option.label)
  ) || null;
}

function _createConnectedManualNode(optionKey, x, y, sourceNodeId, sourcePortId) {
  const option = MANUAL_NODE_OPTIONS.find(item => item.key === optionKey);
  if (!option) return;
  _pushGraphUndo();
  const state = _graphState();
  state.customNodes = state.customNodes || [];
  const nodeId = option.key + '-custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  state.customNodes.push({
    id: nodeId,
    kind: option.kind,
    moduleKey: option.kind === 'module' || option.kind === 'hub' || option.kind === 'summary' || option.kind === 'note' ? option.key : '',
    manual: option.key === 'manual' || option.key === 'human_note' || option.key === 'note' || option.key === 'relation' || option.key === 'source',
    nodeType: option.key === 'human_note' ? 'understanding' : '',
    label: option.key === 'human_note' ? option.label : '',
    formula: '',
    source: option.key === 'manual' || option.key === 'human_note' || option.key === 'note' ? 'human' : 'ai',
    content: '',
    status: 'empty',
    summary: '',
    analysis: '',
    analysisHash: '',
    inputHash: '',
    generatedAt: 0,
    requirements: '',
    busy: false,
    generated: false,
    maxItems: option.key === 'source' ? 5 : 0,
    items: [],
    edges: [],
    fileId: '',
    fileName: '',
    generatedNodeIds: [],
    category: '',
    formulas: [],
    x,
    y,
    depth: option.kind === 'user' ? 1 : (option.kind === 'answer' || option.kind === 'direct') ? 2 : (option.key === 'summary' || option.key === 'note' ? 4 : 3),
    targetAngle: 0,
    isRoot: false,
    timestamp: Date.now(),
    pinned: false,
    fixedX: null,
    fixedY: null,
    customWidth: option.key === 'human_note' ? 280 : null,
    customHeight: null,
    w: 0,
    h: 0,
    vx: 0,
    vy: 0,
  });
  state.connections = state.connections || [];
  state.connections.push({
    from: sourceNodeId,
    fromPort: sourcePortId || 'out-0',
    to: nodeId,
    toPort: 'in-0',
    type: 'custom',
    custom: true,
  });
  _saveGraphState(state);
  renderGraphCanvas();
}
