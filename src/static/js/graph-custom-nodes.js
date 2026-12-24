// @ts-check
// ===== PhyMathia 知识网络画布：自定义/输入/文档节点 =====

function _saveCustomNodes() {
  // 任务列表：有工作流任务/画布世界在跑时，ctx 里的节点先按会话寻址合并进**世界会话**
  // 的 state（T59/T313），随后原路照常保存当前画布——合并不截胡：人不在世界画布上时，
  // 现画布自己的节点改动照落自己的 state（过去整条出口被改写，工作流跑动期间在现画布
  // 上编辑节点会丢盘）。
  if (typeof _taskSaveNodesOverride === 'function') _taskSaveNodesOverride();
  const state = _graphState();
  state.customNodes = graphView.nodes
    .filter(node => node.messageIndex < 0 && GRAPH_CUSTOM_NODE_KINDS.includes(node.kind))
    .map(node => ({ ...node }));
  _saveGraphState(state);
}

function openAddBlankNodeModal(x, y) {
  addBlankNodePoint = { x, y };
  closeAddBlankNodeModal();
  const overlay = document.createElement('div');
  overlay.className = 'graph-add-node-overlay';
  const groups = ['ai', 'modules', 'data', 'human', 'structure'];
  const groupLabels = { ai: 'AI 生成', modules: '视角模块', data: '基础素材', human: '人工内容', structure: '结构' };
  const items = groups.map(group => {
    const opts = MANUAL_NODE_OPTIONS.filter(option => (option.group || 'ai') === group);
    if (!opts.length) return '';
    return '<div class="graph-add-node-group"><div class="graph-add-node-group-title">' + groupLabels[group] + '</div>'
      + '<div class="graph-add-node-grid">'
      + opts.map(option => {
          return '<button class="graph-add-node-item" style="--node-color:' + option.color + '" title="' + escapeHtml(option.desc || option.label) + '" onclick="createManualNode(\'' + option.key + '\')">'
            + '<span class="graph-add-node-dot ' + _nodeFamilyShape(option) + '"></span>'
            + escapeHtml(option.label)
            + '</button>';
        }).join('')
      + '</div></div>';
  }).join('');
  // 「我的配方」组（P1，D-R7）：默认空、绝不预置——空态只有「新建配方」引导入口
  const recipes = typeof getUserRecipes === 'function' ? getUserRecipes() : [];
  const recipeItems = recipes.map(recipe => {
    const shape = (recipe.appearance && recipe.appearance.shape) || 'is-round';
    return '<button class="graph-add-node-item" style="--node-color:' + recipeAppearanceColor(recipe.appearance) + '"'
      + ' title="' + escapeHtml(recipe.desc || recipe.name) + '" onclick="createRecipeNode(\'' + recipe.id + '\')">'
      + '<span class="graph-add-node-dot ' + shape + '"></span>'
      + escapeHtml(recipe.name)
      + '</button>';
  }).join('');
  const recipeGroup = '<div class="graph-add-node-group"><div class="graph-add-node-group-title recipe-group-title">我的配方'
    + '<button type="button" class="graph-recipe-manage-btn" onclick="openRecipeManage()" title="管理配方">管理</button></div>'
    + '<div class="graph-add-node-grid">'
    + recipeItems
    + '<button class="graph-add-node-item graph-recipe-guide" onclick="openRecipeForm(null)" title="创建自己的节点类型：起名、写提示词、配出口">'
    + '<span class="graph-add-node-dot is-round"></span>＋ 新建配方'
    + '</button>'
    // 官方配方包入口（P4 生态，D-R7）：默认不添加任何东西，勾选清单式按需入「我的配方」
    + '<button class="graph-add-node-item graph-recipe-guide" onclick="openRecipePackModal()" title="官方附赠的示范配方：勾选添加，进「我的配方」后可编辑可删除">'
    + '<span class="graph-add-node-dot is-round"></span>＋ 官方配方包'
    + '</button>'
    + '</div></div>';
  overlay.innerHTML = '<div class="graph-add-node-dialog aurora-glass aurora-glass--dialog">'
    + '<div class="graph-add-node-head">'
    + '<div class="graph-add-node-title">添加节点</div>'
    + '<button class="graph-add-node-close" onclick="closeAddBlankNodeModal()" title="关闭">×</button>'
    + '</div>'
    + items
    + recipeGroup
    + '</div>';
  overlay.addEventListener('pointerdown', event => {
    if (event.target === overlay) closeAddBlankNodeModal();
  });
  document.body.appendChild(overlay);
  addBlankNodeOverlay = overlay;
}

function closeAddBlankNodeModal() {
  addBlankNodePendingLink = null;
  if (addBlankNodeOverlay) {
    addBlankNodeOverlay.remove();
    addBlankNodeOverlay = null;
  }
}

// 挂起连线消费：把面板刚建的节点连回拖出端口（待命名口拖空 → 用户在面板选型）。
// 必须在 _saveGraphState 之前调，让连线与建点进同一条 state（同一可撤销步）；
// 边形状与 _createConnectedManualNode 的 connected 路径逐字段一致。
function _consumePendingPortLink(state, nodeId) {
  if (!addBlankNodePendingLink) return;
  const link = addBlankNodePendingLink;
  addBlankNodePendingLink = null;
  state.connections = state.connections || [];
  state.connections.push({
    from: link.sourceNodeId,
    fromPort: link.sourcePortId || 'out-0',
    to: nodeId,
    toPort: 'in-0',
    type: 'custom',
    custom: true,
  });
}

function _replaceModuleSection(content, moduleKey, newText) {
  const tag = String(moduleKey || '').trim();
  if (!tag) return content;
  const text = String(newText || '').trim();
  const regex = new RegExp('(<' + tag + '[^>]*>)([\\s\\S]*?)(</' + tag + '>)', 'i');
  if (regex.test(content || '')) {
    return String(content || '').replace(regex, '$1\n' + text + '\n$3');
  }
  return String(content || '') + '\n<' + tag + '>\n' + text + '\n</' + tag + '>';
}

let humanNoteModalOverlay = null;

let moduleNodeModalOverlay = null;

function editHumanNoteNode(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'human_note') return;
  closeHumanNoteNodeModal();
  const overlay = document.createElement('div');
  overlay.className = 'graph-network-modal-overlay';
  overlay.innerHTML = '<div class="graph-network-modal aurora-glass aurora-glass--dialog">'
    + '<div class="graph-network-modal-head"><span>编辑我的理解</span><button onclick="closeHumanNoteNodeModal()" title="关闭">×</button></div>'
    + '<label>标题</label>'
    + '<input id="humanNoteTitle" value="' + escapeHtml(node.label || '我的理解') + '">'
    + '<label>内容</label>'
    + '<textarea id="humanNoteContent" rows="6">' + escapeHtml(node.content || '') + '</textarea>'
    + '<label>公式</label>'
    + '<textarea id="humanNoteFormula" rows="3">' + escapeHtml(node.formula || '') + '</textarea>'
    + '<div class="graph-network-modal-actions">'
    + '<button class="graph-network-modal-save" data-mact="note-save" data-node-id="' + escapeHtml(node.id) + '">保存</button>'
    + '<button onclick="closeHumanNoteNodeModal()">取消</button>'
    + '</div>'
    + '</div>';
  document.body.appendChild(overlay);
  humanNoteModalOverlay = overlay;
}

function closeHumanNoteNodeModal() {
  if (humanNoteModalOverlay) {
    humanNoteModalOverlay.remove();
    humanNoteModalOverlay = null;
  }
}

function saveHumanNoteNode(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node) return;
  const nextLabel = /** @type {HTMLInputElement|null} */ (document.getElementById('humanNoteTitle'))?.value?.trim() || '我的理解';
  const nextContent = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('humanNoteContent'))?.value || '';
  const nextFormula = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('humanNoteFormula'))?.value?.trim() || '';
  // 内容编辑也要占一个撤销点：此前只有增删结构记历史，改写「我的理解」在历史面板与
  // Ctrl+Z 里都是隐形的（2026-10-16 用户实测「编辑节点内容不进修改历史」）
  if (nextLabel !== (node.label || '我的理解') || nextContent !== (node.content || '') || nextFormula !== (node.formula || '')) {
    _pushGraphUndo(false, { source: 'user', summary: '人工编辑：我的理解' });
  }
  node.label = nextLabel;
  node.content = nextContent;
  node.formula = nextFormula;
  node.status = 'done';
  node.summary = node.content.slice(0, 120);
  _saveCustomNodes();
  closeHumanNoteNodeModal();
  renderGraphCanvas();
}

// ===== 人工编辑模块：代码围栏在编辑态剥掉、保存时按需补回 =====
// viz（```html）与知识图谱（```mermaid）的围栏是渲染层分发到 iframe/SVG 的凭据
// （render.js 认围栏＋完整标记才转），存储态必须留着；但对人是纯噪音——改 HTML 时误删
// 一行反引号，保存后节点就退回代码块显示（白屏）。编辑框只给本体，围栏交给保存侧补。
function _moduleFenceLang(node) {
  if (!node) return '';
  if (node.moduleKey === 'graph') return 'mermaid';
  if (node.recipe && node.recipe.content_kind === 'mermaid') return 'mermaid';
  if (node.moduleKey === 'viz') return 'html';
  if (node.recipe && node.recipe.content_kind === 'html_iframe') return 'html';
  return '';
}

// 剥掉「独占一行」的围栏标记（```html / ```mermaid / ```）：按行过滤，围栏内的 HTML 或
// mermaid 源码即使自带反引号也不在行首，不会被误伤；围栏外的说明文字原样留着。
function _stripModuleFence(text) {
  const raw = String(text == null ? '' : text);
  if (raw.indexOf('```') < 0) return raw.trim();
  return raw.split(/\r?\n/)
    .filter(function (line) { return !/^[ \t]*```[a-zA-Z0-9_+-]*[ \t]*$/.test(line); })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 保存态还原：用户自己写了围栏就原样尊重；空内容或不像一页 HTML 的占位文案不加围栏；
// 其余按载体语言补回，让渲染侧照旧认出这是代码块。
function _restoreModuleFence(text, lang) {
  const raw = String(text == null ? '' : text).trim();
  if (!lang || !raw) return raw;
  if (raw.indexOf('```') >= 0) return raw;
  if (lang === 'html' && !/<html[\s>]|<!doctype|<body[\s>]/i.test(raw)) return raw;
  return '```' + lang + '\n' + raw + '\n```';
}

// 编辑前后是否真有变化：围栏态统一剥掉再比（用户手动补回围栏不算改动）
function _moduleTextChanged(before, after, fenceLang) {
  if (!fenceLang) return String(before || '') !== String(after || '');
  return _stripModuleFence(before) !== _stripModuleFence(after);
}

// 模块「点开过」记账（T265）：全屏/新窗口/人工编辑任一入口都算。写进
// state.openedModules 持久化，未读角标（graph-render.js）据此摘除。
function _markModuleOpened(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'module') return;
  const state = _graphState();
  state.openedModules = state.openedModules || {};
  if (state.openedModules[nodeId]) return;
  state.openedModules[nodeId] = 1;
  _saveGraphState(state);
  // 当场重画摘角标；全屏遮罩挂 body 上不受画布重建影响
  if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
}

function editModuleNode(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'module') return;
  _markModuleOpened(nodeId);
  closeModuleNodeModal();
  const messages = _getChatHistory();
  const msg = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const fenceLang = _moduleFenceLang(node);
  const stored = node.messageIndex >= 0 ? _nodeContent(msg, node) : (node.content || '');
  const current = fenceLang ? _stripModuleFence(stored) : stored;
  const label = (GRAPH_MODULE_META[node.moduleKey] || {}).label || node.moduleKey || '模块';
  const editLabel = fenceLang
    ? (fenceLang === 'html' ? 'HTML 页面源码' : '图谱源码')
    : '模块内容';
  const overlay = document.createElement('div');
  overlay.className = 'graph-network-modal-overlay';
  overlay.innerHTML = '<div class="graph-network-modal aurora-glass aurora-glass--dialog">'
    + '<div class="graph-network-modal-head"><span>人工编辑：' + escapeHtml(label) + '</span><button onclick="closeModuleNodeModal()" title="关闭">×</button></div>'
    + '<label>' + escapeHtml(editLabel) + '</label>'
    + '<textarea id="moduleNodeContent" rows="8">' + escapeHtml(current) + '</textarea>'
    + '<div class="graph-network-modal-actions">'
    + '<button class="graph-network-modal-save" data-mact="module-save" data-node-id="' + escapeHtml(node.id) + '">保存</button>'
    + '<button onclick="closeModuleNodeModal()">取消</button>'
    + '</div>'
    + '</div>';
  document.body.appendChild(overlay);
  moduleNodeModalOverlay = overlay;
}

function closeModuleNodeModal() {
  if (moduleNodeModalOverlay) {
    moduleNodeModalOverlay.remove();
    moduleNodeModalOverlay = null;
  }
}

function saveModuleNode(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'module') return;
  const fenceLang = _moduleFenceLang(node);
  const _modVal = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('moduleNodeContent'))?.value || '';
  const content = fenceLang ? _restoreModuleFence(_modVal, fenceLang) : _modVal;
  const moduleLabel = (GRAPH_MODULE_META[node.moduleKey] || {}).label || node.moduleKey || '模块';
  if (node.messageIndex >= 0) {
    const messages = _getChatHistory();
    const msg = messages[node.messageIndex];
    if (!msg) return;
    // 撤销点必须在改写 msg.content 之前记，且必须带 messages：这类模块的内容住在消息里、
    // 图状态一字不动，只比 state 的快照会被判重吞掉（见 _pushGraphUndo 的同异比对）。
    // 编辑前后逐字相同就不记——开编辑器直接按保存不该在历史里留一条空条目。
    if (_moduleTextChanged(_nodeContent(msg, node), content, fenceLang)) {
      _pushGraphUndo(true, { source: 'user', summary: '人工编辑：' + moduleLabel });
    }
    msg.content = _replaceModuleSection(msg.content, node.moduleKey, content);
    const _updMsg = /** @type {any} */ (window).updateChatHistoryMessage;
    if (typeof _updMsg === 'function') {
      _updMsg(String(msg.timestamp || ''), () => msg);
    }
    if (typeof window.saveCurrentSession === 'function') window.saveCurrentSession();
  } else {
    // 自定义/配方模块：内容在 state.customNodes 里，状态变化本身就足以占一个版本
    if (_moduleTextChanged(node.content, content, fenceLang)) {
      _pushGraphUndo(false, { source: 'user', summary: '人工编辑：' + moduleLabel });
    }
    node.content = content;
    node.summary = content.slice(0, 120);
    // 人工定稿（T355）：弹窗保存即用户定稿，工作流整链跑动不再收编重写
    _markNodeHumanFinalized(node);
    _saveCustomNodes();
  }
  closeModuleNodeModal();
  renderGraphCanvas();
}

function createManualNode(nodeKind) {
  const option = MANUAL_NODE_OPTIONS.find(item => item.key === nodeKind);
  if (!option) return;
  _pushGraphUndo();
  const state = _graphState();
  state.customNodes = state.customNodes || [];
  const nodeId = option.key + '-custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  state.customNodes.push({
    id: nodeId,
    kind: option.kind,
    moduleKey: option.kind === 'module' || option.kind === 'hub' || option.kind === 'summary' || option.kind === 'note' ? option.key : '',
    manual: option.key === 'manual' || option.key === 'note' || option.key === 'relation' || option.key === 'source',
    title: '',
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
    x: addBlankNodePoint.x,
    y: addBlankNodePoint.y,
    depth: option.kind === 'user' ? 1 : (option.kind === 'answer' || option.kind === 'direct') ? 2 : (option.key === 'summary' || option.key === 'note' ? 4 : 3),
    targetAngle: 0,
    isRoot: false,
    messageIndex: -1,
    timestamp: Date.now(),
    pinned: false,
    fixedX: null,
    fixedY: null,
    customWidth: null,
    customHeight: null,
    w: 0,
    h: 0,
    vx: 0,
    vy: 0,
  });
  _consumePendingPortLink(state, nodeId);
  _saveGraphState(state);
  closeAddBlankNodeModal();
  renderGraphCanvas();
}

// 配方节点（P1，D-R3 覆盖层）：现有 kind 底座 + recipeId + 内嵌快照。
// 快照随节点落库（customNodes 整条透传：_normalizeGraphState / .pmu 导出导入 /
// Φ 指纹（customNodes 已含 recipeId）都不需要另开字段）——删配方不毁旧节点。
function createRecipeNode(recipeId, draftRecipe) {
  const recipe = draftRecipe || (typeof getUserRecipes === 'function' ? getUserRecipes() : []).find(item => item.id === recipeId);
  if (!recipe) {
    toastMsg('配方不存在或已删除');
    closeAddBlankNodeModal();
    return;
  }
  const embed = typeof recipeEmbedSnapshot === 'function' ? recipeEmbedSnapshot(recipe) : null;
  if (!embed) {
    toastMsg('配方数据不完整，无法创建');
    return;
  }
  const kindMap = { manual: 'answer', question: 'user' };
  const kind = kindMap[embed.base.kind] || embed.base.kind;
  _pushGraphUndo();
  const state = _graphState();
  state.customNodes = state.customNodes || [];
  const nodeId = 'recipe-custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  state.customNodes.push({
    id: nodeId,
    kind,
    moduleKey: '',
    manual: embed.base.kind === 'manual',
    recipeId: recipe.id,
    recipe: embed,
    label: kind === 'human_note' ? embed.name : '',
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
    maxItems: 0,
    items: [],
    edges: [],
    fileId: '',
    fileName: '',
    generatedNodeIds: [],
    category: '',
    formulas: [],
    x: addBlankNodePoint.x,
    y: addBlankNodePoint.y,
    depth: kind === 'user' ? 1 : kind === 'answer' ? 2 : (kind === 'summary' || kind === 'note' ? 4 : 3),
    targetAngle: 0,
    isRoot: false,
    messageIndex: -1,
    timestamp: Date.now(),
    pinned: false,
    fixedX: null,
    fixedY: null,
    customWidth: null,
    customHeight: null,
    w: 0,
    h: 0,
    vx: 0,
    vy: 0,
  });
  _consumePendingPortLink(state, nodeId);
  _saveGraphState(state);
  closeAddBlankNodeModal();
  renderGraphCanvas();
  return nodeId;
}

function deleteBlankNode(nodeId, pushUndo = true) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'blank') return;
  if (pushUndo) _pushGraphUndo();
  graphView.nodes = graphView.nodes.filter(item => item.id !== nodeId);
  delete graphView.nodeById[nodeId];
  graphView.edges = graphView.edges.filter(edge => edge.from !== nodeId && edge.to !== nodeId);
  const state = _graphState();
  state.customNodes = (state.customNodes || []).filter(item => item.id !== nodeId);
  state.connections = (state.connections || []).filter(edge => edge.from !== nodeId && edge.to !== nodeId);
  _saveGraphState(state);
  renderGraphCanvas();
}

function deleteCustomNode(nodeId, pushUndo = true) {
  const node = _findGraphNode(nodeId);
  if (!node || node.messageIndex >= 0) return;
  if (pushUndo) _pushGraphUndo();
  graphView.nodes = graphView.nodes.filter(item => item.id !== nodeId);
  delete graphView.nodeById[nodeId];
  graphView.edges = graphView.edges.filter(edge => edge.from !== nodeId && edge.to !== nodeId);
  const state = _graphState();
  state.customNodes = (state.customNodes || []).filter(item => item.id !== nodeId);
  state.connections = (state.connections || []).filter(edge => edge.from !== nodeId && edge.to !== nodeId);
  // 派生追问节点（sq- 反馈ts，由苏格拉底反馈自动落地）：不记墓碑的话下次构建会按反馈
  // 消息重新生成。复用 harnessDeleted（Φ 助手删除派生节点的既有墓碑，随 graphState 持久化）。
  if (String(nodeId).indexOf('sq-') === 0) {
    state.harnessDeleted = state.harnessDeleted || {};
    state.harnessDeleted[nodeId] = true;
  }
  _saveGraphState(state);
  renderGraphCanvas();
}

// ===== 总结类节点（AI 总结 / 我的总结 / 我的回答）的笔记本编辑模式 =====
// 全屏左右分栏（2026-10-10 ①）：左侧上游参考（画布同款渲染、逐路 <details> 可折叠），
// 右侧书写区（可选标题＋正文）。「汇聚后自己写」的完整动作在一个界面完成：看左写右。
// 上游料现取自 _collectUpstreamPath——与 AI 总结生成时看到的是同一份，进编辑器即最新。
// 此前形态是小弹窗＋纯 textarea（我的总结内联框只在空内容时出现），看不到上游。
function _notebookEditableKind(node) {
  // 问题节点（2026-12-12）：手建/端口预填的 user 卡也进笔记本——卡面只有一块小输入框，
  // 长问题改起来憋屈；笔记本有左上游参考＋大书写区，与总结类同款。消息派生的 user 卡
  // 由 editCustomNodeContent/saveCustomNodeContent 的 messageIndex 闸拒掉（正文在消息里，
  // 走全屏渲染态编辑改 Φ 覆盖）。
  return !!node && (node.kind === 'summary' || node.kind === 'note' || node.kind === 'direct' || (node.kind === 'answer' && node.manual) || node.kind === 'user');
}

// 笔记本编辑的历史摘要：品类名＋用户刚起的标题，历史面板里认得出改的是哪一颗
function _notebookEditLabel(node, nextTitle) {
  const kindLabel = node.kind === 'summary' ? 'AI 总结' : node.kind === 'note' ? '我的总结' : node.kind === 'direct' ? '直接回答' : node.kind === 'user' ? '问题' : '我的回答';
  const title = String(nextTitle || node.title || '').trim();
  return title ? kindLabel + '「' + title + '」' : kindLabel;
}

// 上游条目的显示名：与喂料标签同词表（graph-workflow-prompt.js），有标题用标题
function _notebookSourceLabel(item) {
  if (item.kind === 'user') return '问题';
  if (item.kind === 'note') return item.title || '我的总结';
  if (item.kind === 'summary') return 'AI 总结';
  if (item.kind === 'direct') return item.title || '直接回答';
  if (item.kind === 'relation') return '知识联系';
  if (item.kind === 'source') return '输入';
  if (item.kind === 'answer') return item.manual ? (item.title || '我的回答') : '问题分析';
  if (item.kind === 'hub') return '汇聚';
  if (item.kind === 'human_note') return '我的理解';
  if (item.kind === 'blank') return 'AI 生成空白';
  return ((typeof GRAPH_MODULE_META !== 'undefined' ? GRAPH_MODULE_META[item.module] : null) || {}).label || item.module || '上游节点';
}

function _notebookSourceHtml(item, index) {
  let text = String(item.content || item.summary || '');
  if ((item.kind === 'answer' || item.kind === 'summary' || item.kind === 'note') && typeof stripXmlTags === 'function') text = stripXmlTags(text);
  // parentId 与节点卡同款：上游内容里的苏格拉底「我来回答」按钮要能解析回父节点。
  // 渲染器缺失/抛错时降级纯转义——参考列宁可朴素也不能让整个编辑器开不出来
  let body = '';
  try {
    body = typeof renderMarkdown === 'function'
      ? renderMarkdown(text, { parentId: String(item.timestamp || ''), sourceModule: item.module || '' })
      : escapeHtml(text);
  } catch (e) {
    body = escapeHtml(text);
  }
  return '<details class="graph-notebook-src"' + (index === 0 ? ' open' : '') + '>'
    + '<summary><span class="graph-notebook-src-label">' + escapeHtml(_notebookSourceLabel(item)) + '</span></summary>'
    + '<div class="graph-notebook-src-body">' + body + '</div>'
    + '</details>';
}

// 参考列的富文本收尾：公式／mermaid／viz iframe 与节点卡同一批渲染器，各自守卫缺函数
function _renderNotebookRich(container) {
  if (!container) return;
  if (typeof renderMath === 'function') { try { renderMath(container); } catch (e) { /* 静态兜底 */ } }
  if (typeof renderMermaidInElement === 'function') { try { renderMermaidInElement(container).catch(() => {}); } catch (e) { /* 静态兜底 */ } }
  if (typeof _initVizIframes === 'function') { try { _initVizIframes(container); } catch (e) { /* 静态兜底 */ } }
}

function editCustomNodeContent(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.messageIndex >= 0 || !_notebookEditableKind(node)) return;
  closeModuleNodeModal();
  const title = node.kind === 'summary' ? '编辑：AI 总结' : node.kind === 'note' ? '编辑：我的总结' : node.kind === 'direct' ? '编辑：直接回答' : node.kind === 'user' ? '编辑：问题' : '编辑：我的回答';
  // 问题节点的标题只进全屏阅读标题（卡面正文始终是问题原文），别沿用「显示在节点上」的说明
  const titleHint = node.kind === 'user' ? '标题（可选，用于全屏阅读标题）' : '标题（可选，显示在节点上、喂给下游 AI）';
  // 剔除节点自身：_collectUpstreamPath 的生成语义含自身（重生成要能看到上一版，
  // backlog T5 拍板保留），参考列只看「接进来的」上游
  const upstream = (typeof _collectUpstreamPath === 'function' ? _collectUpstreamPath(node) : [])
    .filter(item => !(item.kind === node.kind && String(item.timestamp || '') === String(node.timestamp || '')));
  const srcHtml = upstream.length
    ? upstream.map((item, i) => _notebookSourceHtml(item, i)).join('')
    : '<div class="graph-notebook-empty">还没有接上游——回画布把要总结的节点连进来（拖线到本节点身上即可自动接入），再回来写</div>';
  const overlay = document.createElement('div');
  overlay.className = 'graph-notebook-overlay';
  overlay.innerHTML = '<div class="graph-notebook aurora-glass aurora-glass--panel">'
    + '<div class="graph-notebook-head"><span>' + escapeHtml(title) + '</span><button onclick="closeModuleNodeModal()" title="关闭（不保存）">×</button></div>'
    + '<div class="graph-notebook-body">'
    + '<div class="graph-notebook-src-col"><div class="graph-notebook-col-title">上游参考</div>' + srcHtml + '</div>'
    + '<div class="graph-notebook-edit-col">'
    + '<label for="customNodeTitleBox">' + titleHint + '</label>'
    + '<input id="customNodeTitleBox" type="text" maxlength="24" placeholder="给这个节点起个名字" value="' + escapeHtml(node.title || '') + '">'
    + '<label for="customNodeContentBox">内容</label>'
    + '<textarea id="customNodeContentBox" rows="16">' + escapeHtml(node.content || '') + '</textarea>'
    + '<div class="graph-notebook-actions">'
    + '<button class="graph-notebook-save" data-mact="custom-save" data-node-id="' + escapeHtml(node.id) + '">保存</button>'
    + '<button onclick="closeModuleNodeModal()">取消</button>'
    + '</div></div></div></div>';
  overlay.addEventListener('pointerdown', ev => { if (ev.target === overlay) closeModuleNodeModal(); });
  document.body.appendChild(overlay);
  moduleNodeModalOverlay = overlay;
  const contentBox = document.getElementById('customNodeContentBox');
  if (contentBox && typeof contentBox.focus === 'function') contentBox.focus();
  _renderNotebookRich(overlay);
}

function saveCustomNodeContent(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.messageIndex >= 0 || !_notebookEditableKind(node)) return;
  const titleBox = /** @type {HTMLInputElement|null} */ (document.getElementById('customNodeTitleBox'));
  const nextTitle = titleBox && titleBox.value ? String(titleBox.value).trim().slice(0, 24) : '';
  const nextContent = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('customNodeContentBox'))?.value || '';
  // 笔记本模式（AI 总结/我的总结/我的回答）：内容编辑也要占一个撤销点，否则改写
  // 在历史面板与 Ctrl+Z 里都看不见（2026-10-16 用户实测）
  if (nextTitle !== (node.title || '') || nextContent !== (node.content || '')) {
    _pushGraphUndo(false, { source: 'user', summary: '人工编辑：' + _notebookEditLabel(node, nextTitle) });
  }
  node.title = nextTitle;
  node.content = nextContent;
  node.summary = _graphSummary(node.content);
  // 人工定稿（T355）：置 done＋同步 inputHash＋打 humanDone，全部开始不再收编
  _markNodeHumanFinalized(node);
  _saveCustomNodes();
  closeModuleNodeModal();
  renderGraphCanvas();
}

// 人工定稿标记（T355）：四条内容编辑路（模块弹窗/笔记本弹窗/卡内 textarea/粘贴）
// 统一在保存时打 humanDone——「全部开始」与整链跑动都跳过这颗节点（语义同 manual
// 家族），上游重生成导致的 hash 失配也不再触发重写；只有节点自己的显式重生成
// （修订面板/从头生成）才会换掉内容。空内容不算定稿（工作流口径里空节点仍待生成）。
function _markNodeHumanFinalized(node) {
  if (!node || node.messageIndex >= 0) return;
  if (!(node.content || '').trim()) { node.humanDone = false; return; }
  node.status = 'done';
  node.humanDone = true;
  // inputHash 同步到当前上游：上游未变时旧三连判定本来就豁免，上游变了之后由
  // humanDone 接管豁免，两个条件不再互相掣肘
  if (typeof _nodeInputHash === 'function') {
    try { node.inputHash = _nodeInputHash(node); } catch (e) { /* 保持原值 */ }
  }
}

// 「AI 总结 ⇄ 我的总结」互转（backlog #268，2026-10-29 用户拍板双向都做）。
// 这两个是同一套笔记本卡的两个身位：卡面标题、颜色、纸纹材质、编辑钮、是否进工作流
// 全部从 kind/manual 现场推导，所以转换＝一次纯数据改动——内容、标题、连线、位置全不动，
// 渲染层自动换身份。两个方向各自沿用现成机制，不新开旁路：
//   → 我的总结：走 T355 定稿路径（置 done＋同步 inputHash＋打 humanDone），
//     此后「全部开始」与整链跑动都不再改写它，语义与手动编辑保存完全一致；
//   → AI 总结：清掉 humanDone 与 inputHash——下次「全部开始」重写一次（旧文字已在
//     版本账里，‹ › 可切回），生成完 inputHash 自动同步，之后上游不变就不再跑。
// 门控在右键菜单侧判定（仅这两类、非配方节点、不在生成中），这里再兜一次：
// Φ/脚本等绕过菜单的入口同样不能把配方节点转成失联的裸 kind。
function convertSummaryNodeKind(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.messageIndex >= 0) return false;
  if (node.kind !== 'summary' && node.kind !== 'note') return false;
  // 配方节点的类型由配方底座决定（kind 与内嵌快照必须同源），转了就和配方失联
  if (node.recipeId) return false;
  if (node.busy || node.status === 'running') return false;
  const toNote = node.kind === 'summary';
  _pushGraphUndo(false, {
    source: 'user',
    summary: toNote ? '转为我的总结' : '转为 AI 总结',
  });
  node.kind = toNote ? 'note' : 'summary';
  // 这两类的 moduleKey 与 kind 同值（createManualNode 按 option.key 写入），
  // 而 _nodeInputHash 前缀含 moduleKey——两处一起换才不会留下错位身份
  node.moduleKey = node.kind;
  node.manual = toNote;
  if (toNote) {
    _markNodeHumanFinalized(node);
  } else {
    node.humanDone = false;
    node.inputHash = '';
    node.status = (node.content || '').trim() ? 'done' : 'empty';
  }
  _saveCustomNodes();
  renderGraphCanvas();
  if (typeof showToast === 'function') {
    showToast(toNote
      ? '已转为我的总结：工作流不再改写它'
      : '已转为 AI 总结：下次「全部开始」会重写一次，旧内容可在版本里切回');
  }
  return true;
}

function updateCustomNodeContent(nodeId, value) {
  const node = _findGraphNode(nodeId);
  if (!node || node.messageIndex >= 0) return;
  // 手建模块卡上直填内容＝用户自己在写自己看，天然算「点开过」，不挂未读角标
  if (node.kind === 'module') _markModuleOpened(nodeId);
  const next = String(value || '');
  // 卡内 textarea 失焦即存：变了才记撤销点（没变时记了也会被同异比对吞掉）
  if (next !== (node.content || '')) {
    _pushGraphUndo(false, { source: 'user', summary: '编辑节点内容' });
  }
  node.content = next;
  node.summary = _graphSummary(node.content);
  // 粘贴/卡内直改同为人工定稿（T355）：此前这条路不记账，工作流一律收编重写
  _markNodeHumanFinalized(node);
  const state = _graphState();
  state.customNodes = graphView.nodes
    .filter(item => item.messageIndex < 0 && GRAPH_CUSTOM_NODE_KINDS.includes(item.kind))
    .map(item => ({ ...item }));
  _saveGraphState(state);
}

// ===== 节点全屏阅读（2026-10-10 ⑦）：内容节点头部两枚纯图标钮＝本页全屏＋新窗口全屏 =====
// 与交互可视化卡的工具栏同权：本页走全屏遮罩（同笔记本玻璃配方），新窗口走
// sessionStorage + content-preview.html（同 viz-preview.html 的 sandbox 沙箱模型）。
// 按钮不带中文文字（hover title 兜底）；标题词表与笔记本参考列同源。

function _nodeFsTitle(node) {
  if (node.title) return node.title;
  if (node.kind === 'user') return '问题';
  if (node.kind === 'summary') return 'AI 总结';
  if (node.kind === 'note') return '我的总结';
  if (node.kind === 'answer') return node.manual ? '我的回答' : '问题分析';
  if (node.kind === 'human_note') return '我的理解';
  if (node.kind === 'relation') return '知识联系';
  if (node.kind === 'source') return '输入';
  if (node.kind === 'hub') return '汇聚';
  if (node.kind === 'module') {
    return ((typeof GRAPH_MODULE_META !== 'undefined' && GRAPH_MODULE_META[node.moduleKey]) || {}).label || '模块内容';
  }
  return node.label || '节点内容';
}

// 全屏正文取材：AI 回答吃全量原文（「展开全文」同款，不吃卡上摘要预览），模块吃
// 解析后的分节文本，其余吃自有 content。空串＝无内容可看（头部按钮由渲染侧同判据隐藏）
function _nodeFsSourceText(node, message) {
  if (!node) return '';
  if (node.kind === 'answer' && !node.manual && node.messageIndex >= 0) {
    return typeof _graphAnswerExpandRaw === 'function' ? (_graphAnswerExpandRaw(node, message) || '') : '';
  }
  if (node.kind === 'module') {
    return typeof _nodeContent === 'function' ? (_nodeContent(message, node) || '') : (node.content || '');
  }
  // 问题节点（2026-12-12）：消息派生的根/追问节点正文住在消息里（没有 node.content），
  // 手建/端口预填卡个别把文本落在 label 上。旧口径只读 node.content，这类问题节点
  // 因此不挂全屏钮、全屏层也开不出正文。按 _nodeContent（含 Φ 覆盖）取，再回落 label。
  if (node.kind === 'user') {
    const text = typeof _nodeContent === 'function' ? (_nodeContent(message, node) || '') : (node.content || '');
    return text || node.label || '';
  }
  // 空白节点（2026-10-24 T402）：全屏正文与卡面同口径剥 XML 分节，全屏里不该出现标签
  if (node.kind === 'blank') {
    return typeof _cleanBlankNodeContent === 'function'
      ? _cleanBlankNodeContent(node, node.content || '')
      : (node.content || '');
  }
  return node.content || '';
}

// 阅读页明暗（2026-11-14）：用户在新窗口里手动切过就认他的选择（由同源外壳落盘，见
// content-preview.html），没切过跟随主应用。存的是 {theme, app}——app 记「当时主应用是
// 什么明暗」，用户之后换过全站主题就不再套用它，自动回到跟随（否则会变成改不回来的坑）。
// localStorage 读不到（隐私模式/被禁）也回落跟随。
function _nodeFsReaderTheme() {
  const appTheme = _nodeFsAppTheme();
  try {
    const key = typeof STORAGE_KEY_READER_THEME !== 'undefined' ? STORAGE_KEY_READER_THEME : 'phymathia_reader_theme';
    const raw = localStorage.getItem(key);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && (saved.theme === 'light' || saved.theme === 'dark') && saved.app === appTheme) {
        return saved.theme;
      }
    }
  } catch (e) { /* 解析失败或存储不可用：回落跟随主应用 */ }
  return appTheme;
}

// 字数／预计时长（2026-11-15）：与新窗口阅读页同口径——按 380 字/分钟，≤240 字不挂
function _nodeFsReadingMeta(text) {
  const n = String(text || '').replace(/\s+/g, '').length;
  if (n < 240) return '';
  return n + ' 字 · 约 ' + Math.max(1, Math.round(n / 380)) + ' 分钟';
}

// 主应用当前明暗（桩环境没有真 DOM 时按深色，绝不抛错——冒烟与 viewer 老调用都走这条）
function _nodeFsAppTheme() {
  try {
    if (typeof document !== 'undefined' && document.documentElement
      && document.documentElement.getAttribute('data-theme') === 'light') return 'light';
  } catch (e) { /* 无 DOM：深色 */ }
  return 'dark';
}

// 头部全屏钮（渲染侧注入点：_customNodeHeaderHtml 与 _renderNodeHtml 内联头部）。
// viz 模块不注入——它的卡片工具栏本就自带全屏/新窗口，重复挂两份反而混乱
function _nodeFsTogglesHtml(node, message) {
  const text = String(_nodeFsSourceText(node, message) || '');
  if (!text.trim()) return '';
  if (node.kind === 'module' && node.moduleKey === 'viz') return '';
  const expandIcon = (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.expand) || '⛶';
  const externalIcon = (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.external) || '↗';
  return '<button class="graph-node-fs-toggle" data-act="fs-open" data-node-id="' + escapeHtml(node.id) + '" title="本页全屏">' + expandIcon + '</button>'
    + '<button class="graph-node-fs-toggle" data-act="fs-newwin" data-node-id="' + escapeHtml(node.id) + '" title="新窗口全屏">' + externalIcon + '</button>';
}

let nodeFsOverlay = null;

function closeNodeFullscreen() {
  // 渲染态编辑守卫（2026-11-18）：编辑中有未保存改动先拦下（Esc/×/点遮罩都从这过），
  // 干净则顺手收会话放行——不许一层关掉了、页面背后还挂着个编辑会话
  if (typeof _nodeFsEditCloseGuard === 'function' && _nodeFsEditCloseGuard()) return;
  // 划词浮条挂在 overlay 上，随层一起移除；状态在这单点收（Esc capture 先收浮条
  // 的路径也是走 _nodeFsHideBar，见 node-fs-toolbar.js）
  if (typeof _nodeFsHideBar === 'function') _nodeFsHideBar();
  if (nodeFsOverlay) {
    nodeFsOverlay.remove();
    nodeFsOverlay = null;
  }
}

// 渲染器缺失/抛错时降级纯转义——全屏层可以朴素，不能开不出来（同笔记本参考列口径）
function _nodeFsRenderedHtml(text, ctx) {
  try {
    return typeof renderMarkdown === 'function' ? renderMarkdown(text, ctx) : escapeHtml(text);
  } catch (e) {
    return escapeHtml(text);
  }
}

function openNodeFullscreen(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node) return;
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const text = _nodeFsSourceText(node, message);
  if (!String(text || '').trim()) return;
  _markModuleOpened(nodeId);
  closeModuleNodeModal();
  closeNodeFullscreen();
  const externalIcon = (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.external) || '↗';
  const editIcon = (typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG.pencil) || '✎';
  const overlay = document.createElement('div');
  overlay.className = 'graph-node-fs-overlay';
  overlay.innerHTML = '<div class="graph-node-fs aurora-glass aurora-glass--panel">'
    + '<div class="graph-node-fs-head"><span class="graph-node-fs-title">' + escapeHtml(_nodeFsTitle(node)) + '</span>'
    + '<span class="graph-node-fs-meta">' + escapeHtml(_nodeFsReadingMeta(text)) + '</span>'
    + '<span class="graph-node-fs-head-actions">'
    // 渲染态编辑（2026-11-18）：资格闸在 node-fs-edit.js（与划词加粗同闸＋blank 排除）
    + (typeof _nodeFsEditAvailable === 'function' && _nodeFsEditAvailable(node)
      ? '<button type="button" data-mact="fs-edit" data-node-id="' + escapeHtml(node.id) + '" title="编辑正文">' + editIcon + '</button>'
      : '')
    + '<button type="button" data-mact="fs-newwin" data-node-id="' + escapeHtml(node.id) + '" title="新窗口全屏">' + externalIcon + '</button>'
    + '<button type="button" onclick="closeNodeFullscreen()" title="关闭（Esc）">×</button>'
    + '</span>'
    + '<span class="graph-node-fs-progress" aria-hidden="true"><span></span></span></div>'
    + '<div class="graph-node-fs-body"><div class="graph-node-fs-content">'
    + _nodeFsRenderedHtml(text, { parentId: String((message && message.timestamp) || node.timestamp || ''), sourceModule: node.moduleKey || '' })
    + '</div></div></div>';
  overlay.addEventListener('pointerdown', ev => { if (ev.target === overlay) closeNodeFullscreen(); });
  // 阅读进度（2026-11-15）：本层正文列自己滚，细条跟着它走。桩环境（冒烟）没有
  // querySelector/style，逐级守一下——真实浏览器成立即生效
  const fsScroller = typeof overlay.querySelector === 'function' ? overlay.querySelector('.graph-node-fs-body') : null;
  const fsBar = /** @type {HTMLElement|null} */ (typeof overlay.querySelector === 'function' ? overlay.querySelector('.graph-node-fs-progress > span') : null);
  if (fsScroller && fsBar && fsBar.style && typeof fsScroller.addEventListener === 'function') {
    fsScroller.addEventListener('scroll', () => {
      const max = fsScroller.scrollHeight - fsScroller.clientHeight;
      const p = max > 4 ? Math.min(1, Math.max(0, fsScroller.scrollTop / max)) : 0;
      fsBar.style.transform = 'scaleX(' + p.toFixed(4) + ')';
    }, { passive: true });
  }
  // 划词快捷工具（node-fs-toolbar.js）：浮条挂本层，动作落回这个节点。
  // dataset 沙箱桩可能没有（recipes 的全屏用例），守一下
  if (overlay.dataset) {
    overlay.dataset.nodeFsId = String(node.id || '');
    overlay.dataset.nodeFsTitle = _nodeFsTitle(node);
  }
  document.body.appendChild(overlay);
  nodeFsOverlay = overlay;
  _renderNotebookRich(overlay);
  if (typeof attachNodeFsSelectionBar === 'function') attachNodeFsSelectionBar(overlay);
}

// 新窗口全屏：主应用内先把内容渲染成静态 HTML（公式同步、mermaid 等 promise、viz iframe
// srcdoc 全部落定）再序列化，预览页零渲染逻辑、只负责沙箱展示
async function openNodeNewWindow(nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node) return;
  const messages = typeof _getChatHistory === 'function' ? _getChatHistory() : [];
  const message = node.messageIndex >= 0 ? messages[node.messageIndex] : null;
  const text = _nodeFsSourceText(node, message);
  if (!String(text || '').trim()) return;
  _markModuleOpened(nodeId);
  const title = _nodeFsTitle(node);
  const holder = document.createElement('div');
  holder.className = 'graph-node-fs-offscreen';
  holder.innerHTML = _nodeFsRenderedHtml(text, { parentId: String((message && message.timestamp) || node.timestamp || ''), sourceModule: node.moduleKey || '' });
  document.body.appendChild(holder);
  if (typeof renderMath === 'function') { try { renderMath(holder); } catch (e) { /* 静态兜底 */ } }
  if (typeof renderMermaidInElement === 'function') { try { await renderMermaidInElement(holder); } catch (e) { /* 静态兜底 */ } }
  // force：离屏 holder 永不进视口，序列化读的是 innerHTML——srcdoc 必须无视
  // T375 视口门控同步落定，否则预览页里 viz 全是空壳
  if (typeof _initVizIframes === 'function') { try { _initVizIframes(holder, { force: true }); } catch (e) { /* 静态兜底 */ } }
  const contentHtml = holder.innerHTML;
  // 划词工具桥（2026-10-25）：同源预览页带一次性 token，追问/收藏公式/查找过桥回
  // 主应用执行；file:// 单文件（blob 直开，无同源 shell 中转）只留复制与复制为引用。
  // 没编进 node-fs-toolbar.js 的环境（viewer 家族）ctx 不造，页面与旧行为完全一致
  const isFile = typeof location !== 'undefined' && location.protocol === 'file:';
  // 渲染态编辑（2026-11-20）：桥在、资格闸过、且序列化器对这篇内容能原样拼回，才给铅笔。
  // 入场往返校验就在这份离屏 holder 上跑——它和预览页 .cp-body 是同一份 innerHTML，签名
  // 等价；srcSig 是开窗时原文指纹，保存时过桥对账，开窗后原文变过就拒整篇覆盖。
  // typeof 守卫：没编进编辑模块的环境（viewer 家族/老调用）铅笔自然缺席
  let editable = false;
  let srcSig = '';
  if (!isFile
    && typeof _nodeFsEditAvailable === 'function' && _nodeFsEditAvailable(node)
    && typeof _nodeFsSerializeContent === 'function'
    && typeof _nodeFsEditRoundTripDiff === 'function'
    && !_nodeFsEditRoundTripDiff(text, _nodeFsSerializeContent(holder))
    && typeof _nodeFsEditSrcSig === 'function') {
    editable = true;
    srcSig = _nodeFsEditSrcSig(text);
  }
  holder.remove();
  // readonly 随快照带进预览页：查阅模式下预览浮条不亮「追问」（startQuestionWorkflow
  // 在主应用侧还会再拦一道，双保险）
  const ro = typeof phyIsReadonly === 'function' && phyIsReadonly();
  // 阅读页跟随主应用明暗（2026-11-14 推翻 10-14 的「深色定版」）：手动切过按用户的
  // 选择，没切过读 html[data-theme]；viewer 家族不经过这里，行为不变
  const theme = _nodeFsReaderTheme();
  let ctx = null;
  if (typeof _buildNodeFsPreviewScript === 'function') {
    ctx = isFile
      ? { nodeId: String(node.id || ''), title: String(title || ''), bridge: false, readonly: ro, theme: theme }
      : { nodeId: String(node.id || ''), title: String(title || ''), bridge: true, token: _nodeFsMintPreviewToken(), readonly: ro, theme: theme, editable: editable, srcSig: srcSig };
  } else {
    // 没编进桥模块的环境（老调用）：仍要把主题带过去，页面着色才对
    ctx = { theme: theme };
  }
  const page = _buildContentPreviewPage(title, contentHtml, ctx);
  // file:// 单文件场景：没有同源预览页可跳，Blob URL 直开（同 openVizNewTab 先例；
  // 外链 katex css 会静默失载，数学退化为行内文本，可接受）
  if (isFile) {
    try {
      const url = URL.createObjectURL(new Blob([page], { type: 'text/html' }));
      const win = window.open(url, '_blank');
      if (!win && typeof showToast === 'function') showToast('浏览器拦截了弹出窗口，请允许弹窗后重试');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      if (typeof showToast === 'function') showToast('新窗口打开失败');
    }
    return;
  }
  // 交接键按 token 分键（486 串窗）：渲染管线有 await 点，快速连开两扇时后开的
  // setItem 会覆盖先开的还没被读走的静态单键——跨标签 sessionStorage 复制时机各
  // 浏览器又不一致（utopia.js 同款实测），先开的标签页可能拿到后一份内容，页里
  // 烤着的 token/nodeId 跟着错，加粗/追问全落到别的节点。每窗一枚键 + token 写在
  // URL 上（window.open 那一刻唯一可靠的逐窗通道），两扇窗各读各的，物理上串不了。
  // 没桥的环境（viewer 家族）也照样分键：本地现造一枚即可，只求唯一不求可回查。
  const handoffToken = (ctx && typeof ctx.token === 'string' && ctx.token)
    ? ctx.token
    : 'cp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  const handoffKey = 'phymathia_content_preview_' + handoffToken;
  const handoffThemeKey = 'phymathia_content_preview_theme_' + handoffToken;
  try {
    sessionStorage.setItem(handoffKey, page);
    // 外壳 content-preview.html 先于 srcdoc 绘制，靠这枚键决定首帧底色（避免浅色主题闪一下深底）
    sessionStorage.setItem(handoffThemeKey, theme);
  } catch (e) {
    // 内容/主题两枚键都可能落了一半：进分支就一起收掉，别给同标签页留孤儿键吃配额
    try { sessionStorage.removeItem(handoffKey); sessionStorage.removeItem(handoffThemeKey); } catch (e2) {}
    if (typeof showToast === 'function') showToast('内容过大，无法在新窗口打开');
    return;
  }
  // 先登记桥上下文再开窗（开窗成功后补 win 引用；页面脚本起跑晚于这段同步代码）
  if (ctx && typeof _setNodeFsPreviewCtx === 'function') {
    _setNodeFsPreviewCtx({
      token: ctx.token,
      nodeId: ctx.nodeId,
      sessionId: (typeof currentSessionId !== 'undefined' && currentSessionId) || '',
      title: ctx.title,
      win: null,
    });
  }
  const win = window.open('/content-preview.html?t=' + encodeURIComponent(handoffToken), '_blank');
  if (!win) {
    if (typeof _setNodeFsPreviewCtx === 'function') _setNodeFsPreviewCtx(null);
    try { sessionStorage.removeItem(handoffKey); sessionStorage.removeItem(handoffThemeKey); } catch (e2) {}
    if (typeof showToast === 'function') showToast('浏览器拦截了弹出窗口，请允许弹窗后重试');
  } else if (typeof _attachNodeFsPreviewWin === 'function') {
    // 补绑带上 token：连开两扇时「第一个没绑窗的槽」可能是别人的（后登记的先开窗），
    // 按 token 认自己的槽，窗绑错槽后动作照样串（2026-11-19）
    _attachNodeFsPreviewWin(win, ctx && ctx.token);
  }
}

// ===== 新窗口阅读页（2026-11-14 观感重构：推翻「深色定版」，改为跟随主应用明暗）=====
// 两套色板共用同一副排版骨架：深色走极光深底＋冷白字，浅色走暖纸底＋墨字（与主应用
// --bg-panel/--accent 同调）。所有颜色收在 --cp-* 令牌里，DOM 与脚本不写死色值。
// 内容是主应用渲染管线已 sanitize 的静态 HTML，页面内不做任何内容渲染，只挂阅读辅助
// （滚动进度、字数/时长、回到顶部）。

const CONTENT_PREVIEW_STYLE = `
*,*::before,*::after{box-sizing:border-box;}
:root{
  --cp-measure:748px;
  --cp-bg:#080d20;
  --cp-head-bg:rgba(8,13,32,.62);
  --cp-grid:rgba(139,147,184,.055);
  --cp-aur1:rgba(74,158,255,.20);
  --cp-aur2:rgba(109,40,217,.16);
  --cp-aur3:rgba(15,118,110,.18);
  --cp-ink:#e8eeff;
  --cp-ink-2:#c6cfe8;
  --cp-ink-strong:#f4f8ff;
  --cp-mute:#8b93b8;
  --cp-line:rgba(139,147,184,.22);
  --cp-line-soft:rgba(139,147,184,.11);
  --cp-surface:rgba(15,21,48,.55);
  --cp-chip-bg:rgba(139,147,184,.14);
  --cp-bar-bg:rgba(15,21,48,.92);
  --cp-input-bg:rgba(9,13,32,.6);
  --cp-code-bg:rgba(139,147,184,.15);
  --cp-pre-bg:rgba(9,14,32,.62);
  --cp-accent:#6fb2ff;
  --cp-accent-2:#5eead4;
  --cp-primary:#0e74e9;
  --cp-primary-hover:#2b86f2;
  --cp-focus:rgba(94,234,212,.55);
  --cp-shadow:rgba(2,6,23,.5);
  --cp-glow:0 18px 48px rgba(2,6,23,.45);
  --cp-sel:rgba(94,234,212,.28);
  color-scheme:dark;
}
html[data-theme="light"]{
  --cp-bg:#f8f3ea;
  --cp-head-bg:rgba(250,246,238,.74);
  --cp-grid:rgba(160,145,120,.10);
  --cp-aur1:rgba(251,191,36,.28);
  --cp-aur2:rgba(232,168,124,.20);
  --cp-aur3:rgba(147,166,232,.16);
  --cp-ink:#2a2418;
  --cp-ink-2:#4a4133;
  --cp-ink-strong:#1f1a11;
  --cp-mute:#7d6f59;
  --cp-line:rgba(160,145,120,.34);
  --cp-line-soft:rgba(160,145,120,.18);
  --cp-surface:rgba(255,252,246,.72);
  --cp-chip-bg:rgba(160,145,120,.14);
  --cp-bar-bg:rgba(255,252,246,.94);
  --cp-input-bg:rgba(255,255,255,.9);
  --cp-code-bg:rgba(139,120,90,.14);
  --cp-pre-bg:rgba(255,253,248,.88);
  --cp-accent:#8b6914;
  --cp-accent-2:#a07828;
  --cp-primary:#8b6914;
  --cp-primary-hover:#a07828;
  --cp-focus:rgba(139,105,20,.5);
  --cp-shadow:rgba(120,100,70,.16);
  --cp-glow:0 18px 40px rgba(120,100,70,.14);
  --cp-sel:rgba(214,168,70,.30);
  color-scheme:light;
}
html,body{margin:0;padding:0;min-height:100%;}
html{scrollbar-color:var(--cp-line) transparent;scrollbar-width:thin;}
body{
  background-color:var(--cp-bg);
  background-image:
    radial-gradient(64% 42% at 12% -8%,var(--cp-aur1),transparent 62%),
    radial-gradient(52% 36% at 92% -4%,var(--cp-aur2),transparent 58%),
    radial-gradient(78% 52% at 76% 104%,var(--cp-aur3),transparent 62%);
  background-attachment:fixed;
  background-repeat:no-repeat;
  color:var(--cp-ink-2);
  font-family:"Segoe UI","Microsoft YaHei",system-ui,-apple-system,sans-serif;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
}
/* 细网格只在上半场显影：给整片渐变一个「纸面/图纸」的触感，不抢正文 */
body::before{
  content:'';position:fixed;inset:0;z-index:0;pointer-events:none;
  background-image:
    linear-gradient(to right,var(--cp-grid) 1px,transparent 1px),
    linear-gradient(to bottom,var(--cp-grid) 1px,transparent 1px);
  background-size:64px 64px;
  -webkit-mask-image:radial-gradient(120% 82% at 50% -6%,#000 0%,rgba(0,0,0,.42) 46%,transparent 80%);
  mask-image:radial-gradient(120% 82% at 50% -6%,#000 0%,rgba(0,0,0,.42) 46%,transparent 80%);
}
/* ---------- 吸顶头条 ---------- */
.cp-head{
  position:sticky;top:0;z-index:20;
  display:flex;align-items:center;gap:10px;
  height:54px;padding:0 24px;
  font-size:13px;color:var(--cp-mute);
  background:var(--cp-head-bg);
  border-bottom:1px solid var(--cp-line-soft);
  -webkit-backdrop-filter:blur(16px) saturate(150%);
  backdrop-filter:blur(16px) saturate(150%);
  transition:box-shadow .22s ease,border-color .22s ease;
}
.cp-head.is-scrolled{box-shadow:0 14px 34px -24px var(--cp-shadow);border-bottom-color:var(--cp-line);}
.cp-dot{
  width:9px;height:9px;border-radius:50%;flex:none;
  background:radial-gradient(circle at 30% 30%,var(--cp-accent-2),var(--cp-primary));
  box-shadow:0 0 0 3px color-mix(in srgb,var(--cp-accent-2) 14%,transparent),
             0 0 10px color-mix(in srgb,var(--cp-accent-2) 40%,transparent);
}
.cp-brand{color:var(--cp-ink);font-weight:600;font-size:12.5px;letter-spacing:.06em;flex:none;}
.cp-sep{width:1px;height:12px;background:var(--cp-line);flex:none;}
.cp-title{
  flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--cp-ink);font-weight:600;font-size:13.5px;letter-spacing:.005em;
}
.cp-meta{
  flex:none;padding:3px 10px;border-radius:999px;
  border:1px solid var(--cp-line-soft);background:var(--cp-chip-bg);
  color:var(--cp-mute);font-size:11.5px;letter-spacing:.03em;white-space:nowrap;
  font-variant-numeric:tabular-nums;
}
.cp-meta:empty{display:none;}
/* 页内明暗开关：切换写进 --cp-* 令牌，与主应用主题互不影响 */
.cp-theme{
  flex:none;width:28px;height:28px;display:grid;place-items:center;padding:0;
  border:1px solid transparent;border-radius:9px;background:transparent;
  color:var(--cp-mute);cursor:pointer;
  transition:color .15s ease,background .15s ease,border-color .15s ease;
}
.cp-theme:hover{color:var(--cp-accent);background:var(--cp-chip-bg);border-color:var(--cp-line);}
.cp-theme svg{width:15px;height:15px;display:block;}
.cp-theme .cp-i-sun{display:none;}
html[data-theme="dark"] .cp-theme .cp-i-sun{display:block;}
html[data-theme="dark"] .cp-theme .cp-i-moon{display:none;}
.cp-progress{position:absolute;left:0;right:0;bottom:-1px;height:2px;overflow:hidden;}
.cp-progress>span{
  display:block;height:100%;width:100%;transform:scaleX(0);transform-origin:0 50%;
  background:linear-gradient(90deg,var(--cp-accent),var(--cp-accent-2));
  transition:transform .12s linear;border-radius:0 2px 2px 0;
}
/* ---------- 正文骨架 ---------- */
.cp-body{
  position:relative;z-index:1;
  max-width:var(--cp-measure);margin:0 auto;
  padding:44px 30px 46px;
  font-size:16.5px;line-height:1.86;letter-spacing:.008em;color:var(--cp-ink-2);
  animation:cp-rise .5s cubic-bezier(.22,.8,.36,1) both;
}
@keyframes cp-rise{from{opacity:0;transform:translateY(10px);}}
.cp-body h1,.cp-body h2,.cp-body h3,.cp-body h4,.cp-body h5,.cp-body h6{
  color:var(--cp-ink);font-weight:650;line-height:1.36;letter-spacing:-.008em;
  margin:1.9em 0 .62em;
}
.cp-body h1{font-size:1.72em;margin-top:1.5em;}
.cp-body h2{font-size:1.32em;position:relative;padding-left:.62em;}
.cp-body h3{font-size:1.12em;}
.cp-body h4{font-size:1em;}
.cp-body h5,.cp-body h6{font-size:.95em;color:var(--cp-mute);}
.cp-body h1:first-child,.cp-body h2:first-child{margin-top:0;}
/* h2 左侧 accent 短棒：给密集小标题一个节奏锚点（同全屏层标题短棒配方） */
.cp-body h2::before{
  content:'';position:absolute;left:0;top:.18em;bottom:.18em;width:3px;border-radius:999px;
  background:linear-gradient(180deg,var(--cp-accent),color-mix(in srgb,var(--cp-accent) 18%,transparent));
}
.cp-body p{margin:.85em 0;}
/* 首段导语：略大一号＋提亮，读长文时先给一个落脚点 */
.cp-body>p:first-of-type{font-size:1.06em;line-height:1.8;color:var(--cp-ink);}
.cp-body strong,.cp-body b{color:var(--cp-ink-strong);font-weight:650;}
.cp-body a{
  color:var(--cp-accent);text-decoration:underline;text-decoration-thickness:1px;
  text-underline-offset:3px;text-decoration-color:color-mix(in srgb,var(--cp-accent) 45%,transparent);
  transition:text-decoration-thickness .15s ease,text-decoration-color .15s ease;
}
.cp-body a:hover{text-decoration-thickness:2px;text-decoration-color:currentColor;}
.cp-body ul,.cp-body ol{margin:.75em 0;padding-left:1.35em;}
.cp-body li{margin:.34em 0;}
.cp-body li::marker{color:var(--cp-accent);}
.cp-body ul ul,.cp-body ol ol,.cp-body ul ol,.cp-body ol ul{margin:.2em 0;}
.cp-body dt{color:var(--cp-ink);font-weight:600;}
.cp-body dd{margin:.2em 0 .6em 1.2em;}
.cp-body blockquote{
  margin:1.1em 0;padding:12px 18px;
  border-left:2px solid color-mix(in srgb,var(--cp-accent) 60%,transparent);
  border-radius:0 12px 12px 0;background:var(--cp-surface);color:var(--cp-ink-2);
}
.cp-body blockquote p{margin:.35em 0;}
.cp-body code{
  font-family:ui-monospace,"Cascadia Mono",Consolas,"Courier New",monospace;
  font-size:.88em;background:var(--cp-code-bg);border-radius:5px;padding:.12em .38em;
}
.cp-body pre{
  margin:1.05em 0;padding:14px 16px;overflow:auto;
  background:var(--cp-pre-bg);border:1px solid var(--cp-line-soft);border-radius:12px;
  font-size:13.5px;line-height:1.72;
  box-shadow:inset 0 1px 0 color-mix(in srgb,#fff 4%,transparent);
}
.cp-body pre code{background:transparent;padding:0;font-size:inherit;}
.cp-body table{
  display:block;width:100%;margin:1.15em 0;overflow-x:auto;
  border:1px solid var(--cp-line-soft);border-radius:12px;
  border-collapse:separate;border-spacing:0;font-size:.94em;
}
.cp-body thead th{background:var(--cp-chip-bg);color:var(--cp-ink);font-weight:600;}
.cp-body th,.cp-body td{
  padding:9px 14px;text-align:left;vertical-align:top;
  border-bottom:1px solid var(--cp-line-soft);
}
.cp-body tbody tr:last-child td{border-bottom:0;}
.cp-body img{max-width:100%;height:auto;border-radius:10px;box-shadow:var(--cp-glow);vertical-align:middle;}
.cp-body hr{margin:2.1em 0;border:0;height:1px;background:linear-gradient(90deg,transparent,var(--cp-line),transparent);}
.cp-body figure{margin:1.2em 0;}
.cp-body figcaption{margin-top:.4em;font-size:.86em;color:var(--cp-mute);text-align:center;}
.cp-body svg{max-width:100%;height:auto;}
/* KaTeX 根号/分式线走 <svg>（height:inherit），通用 svg 兜底会让它塌陷成 3（2026-11-18） */
.cp-body .katex svg{max-width:none;height:inherit;}
.cp-body .katex{color:inherit;}
/* 长公式横向滚动而不是把整页撑宽（display 公式在窄屏几乎必然溢出） */
.cp-body .katex-display{margin:1.15em 0;padding:2px 0;overflow-x:auto;overflow-y:hidden;}
.cp-body .katex-display>.katex{display:block;}
/* ---------- 页脚与回顶 ---------- */
.cp-foot{
  position:relative;z-index:1;
  display:flex;align-items:center;gap:14px;
  max-width:var(--cp-measure);margin:0 auto;padding:6px 30px 64px;
  color:var(--cp-mute);font-size:11.5px;letter-spacing:.1em;
}
.cp-foot>span:first-child,.cp-foot>span:last-child{
  flex:1 1 auto;height:1px;
  background:linear-gradient(90deg,transparent,var(--cp-line-soft),transparent);
}
.cp-foot-label{flex:none;}
.cp-top{
  position:fixed;right:26px;bottom:26px;z-index:30;
  width:40px;height:40px;display:grid;place-items:center;
  border-radius:50%;border:1px solid var(--cp-line);background:var(--cp-bar-bg);
  color:var(--cp-mute);cursor:pointer;
  -webkit-backdrop-filter:blur(14px) saturate(140%);
  backdrop-filter:blur(14px) saturate(140%);
  box-shadow:0 12px 26px -14px var(--cp-shadow);
  opacity:0;visibility:hidden;transform:translateY(8px);
  transition:opacity .2s ease,transform .2s ease,visibility .2s,color .15s ease,border-color .15s ease;
}
.cp-top.is-on{opacity:1;visibility:visible;transform:none;}
.cp-top:hover{color:var(--cp-accent);border-color:color-mix(in srgb,var(--cp-accent) 45%,transparent);}
.cp-top svg{width:18px;height:18px;display:block;}
::selection{background:var(--cp-sel);color:inherit;}
::-webkit-scrollbar{width:11px;height:11px;}
::-webkit-scrollbar-track{background:transparent;}
::-webkit-scrollbar-thumb{
  background:var(--cp-line);border-radius:999px;
  border:3px solid transparent;background-clip:padding-box;
}
::-webkit-scrollbar-thumb:hover{
  background:color-mix(in srgb,var(--cp-accent) 55%,transparent);
  border:3px solid transparent;background-clip:padding-box;
}
@media (max-width:720px){
  .cp-head{gap:8px;height:50px;padding:0 16px;}
  .cp-brand,.cp-sep,.cp-meta{display:none;}
  .cp-body{padding:30px 20px 34px;font-size:16px;}
  .cp-foot{padding:6px 20px 52px;}
  .cp-top{right:16px;bottom:16px;width:36px;height:36px;}
  .cp-body>p:first-of-type{font-size:1.03em;}
}
@media (max-width:420px){
  .cp-body{padding:24px 16px 30px;}
  .cp-body h1{font-size:1.5em;}
}
@media (prefers-reduced-motion:reduce){
  .cp-body{animation:none;}
  .cp-top,.cp-progress>span{transition:none;}
}
@media print{
  html,body{background:#fff!important;color:#111;scrollbar-color:#ccc transparent;}
  html[data-theme="light"]{--cp-ink:#000;--cp-ink-2:#111;--cp-ink-strong:#000;--cp-line:#ddd;--cp-line-soft:#e5e5e5;--cp-code-bg:#f3f3f3;--cp-pre-bg:#fafafa;--cp-surface:#f7f7f7;}
  body{background-image:none;}
  body::before{display:none;}
  .cp-head,.cp-top,.cp-foot{display:none;}
  .cp-body{max-width:none;padding:0;font-size:12pt;color:#111;animation:none;}
  .cp-body h1,.cp-body h2,.cp-body h3,.cp-body h4{color:#000;}
  .cp-body a{color:#000;}
}
`;

// 阅读辅助脚本：只做「滚动进度 / 顶栏到位态 / 字数时长 / 回到顶部」，不碰内容。
// 沙箱 iframe（allow-scripts，无 same-origin）与 file:// 单文件两种场景都能跑。
const CONTENT_PREVIEW_BOOT = `
(function(){
  var head=document.querySelector('.cp-head');
  var bar=document.querySelector('.cp-progress > span');
  var topBtn=document.getElementById('cpTop');
  var meta=document.getElementById('cpMeta');
  var body=document.querySelector('.cp-body');
  var queued=false;
  function paint(){
    queued=false;
    var doc=document.documentElement;
    var max=(doc.scrollHeight||0)-(window.innerHeight||0);
    var y=window.pageYOffset||doc.scrollTop||0;
    var p=max>4?Math.min(1,Math.max(0,y/max)):0;
    if(bar) bar.style.transform='scaleX('+p.toFixed(4)+')';
    if(head) head.classList.toggle('is-scrolled', y>4);
    if(topBtn) topBtn.classList.toggle('is-on', y>360);
  }
  function requestPaint(){
    if(queued) return;
    queued=true;
    if(window.requestAnimationFrame) window.requestAnimationFrame(paint);
    else setTimeout(paint,16);
  }
  window.addEventListener('scroll',requestPaint,{passive:true});
  window.addEventListener('resize',requestPaint);
  window.addEventListener('load',requestPaint);
  if(meta&&body){
    var n=String(body.textContent||'').replace(/\\s+/g,'').length;
    if(n>=240) meta.textContent=n+' 字 · 约 '+Math.max(1,Math.round(n/380))+' 分钟';
  }
  /* 渲染态编辑保存后重算字数（2026-11-20，node-fs-toolbar 内嵌脚本调用）：
     编辑正文会变，头部那枚字数/时长胶囊要跟着走；<240 字时清空＝CSS :empty 隐藏 */
  function recalcMeta(){
    if(!meta||!body) return;
    var n2=String(body.textContent||'').replace(/\\s+/g,'').length;
    meta.textContent=n2>=240?(n2+' 字 · 约 '+Math.max(1,Math.round(n2/380))+' 分钟'):'';
  }
  window.recalcMeta=recalcMeta;
  if(topBtn){
    topBtn.addEventListener('click',function(){
      try{ window.scrollTo({top:0,behavior:'smooth'}); }catch(e){ window.scrollTo(0,0); }
    });
  }
  /* 页内明暗开关（2026-11-14）：只改本页 data-theme，不碰主应用主题。
     沙箱 iframe 是 opaque origin、拿不到存储，把选择交给同源外壳落盘——
     下次开新窗口由主应用读同一键决定初始明暗 */
  var themeBtn=document.getElementById('cpTheme');
  function syncThemeTitle(){
    if(!themeBtn) return;
    var light=document.documentElement.getAttribute('data-theme')==='light';
    themeBtn.title=light?'切换为深色':'切换为浅色';
    themeBtn.setAttribute('aria-label',themeBtn.title);
  }
  syncThemeTitle();
  if(themeBtn){
    themeBtn.addEventListener('click',function(){
      var root=document.documentElement;
      var next=root.getAttribute('data-theme')==='light'?'dark':'light';
      root.setAttribute('data-theme',next);
      syncThemeTitle();
      try{
        if(window.parent&&window.parent!==window){
          window.parent.postMessage({__phymathia:1,kind:'cp-theme',theme:next,
            app:root.getAttribute('data-app-theme')||''},'*');
        }
      }catch(e){}
    });
  }
  paint();
})();
`;

function _buildContentPreviewPage(title, contentHtml, ctx) {
  const theme = (ctx && ctx.theme) === 'light' ? 'light' : 'dark';
  // 副属性 data-app-theme 记「开窗时主应用是什么明暗」：页内手动切过的偏好只在同一个
  // 主应用主题下生效，用户在设置里换了全站主题，阅读页自动回到跟随（见 node-fs-toolbar
  // 那枚开关与 content-preview.html 的落盘逻辑）
  const appTheme = _nodeFsAppTheme();
  const bodyAttr = (ctx && ctx.nodeId) ? ' data-node-id="' + escapeHtml(ctx.nodeId) + '"' : '';
  const scriptHtml = (ctx && typeof _buildNodeFsPreviewScript === 'function')
    ? '<script>' + _buildNodeFsPreviewScript(ctx) + '</script>'
    : '';
  return '<!DOCTYPE html><html lang="zh-CN" data-theme="' + theme + '" data-app-theme="' + appTheme + '"><head><meta charset="UTF-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1.0">'
    + '<meta name="color-scheme" content="' + (theme === 'light' ? 'light' : 'dark') + '">'
    + '<title>' + escapeHtml(title) + ' · PhyMathia</title>'
    + '<link rel="stylesheet" href="/vendor/katex/katex.min.css">'
    + '<style>' + CONTENT_PREVIEW_STYLE + '</style></head><body>'
    + '<header class="cp-head"><span class="cp-dot"></span><span class="cp-brand">PhyMathia</span>'
    + '<span class="cp-sep"></span><span class="cp-title">' + escapeHtml(title) + '</span>'
    + '<span class="cp-meta" id="cpMeta"></span>'
    + '<button class="cp-theme" id="cpTheme" type="button" title="' + (theme === 'light' ? '切换为深色' : '切换为浅色') + '" aria-label="切换明暗">'
    + '<svg class="cp-i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="4.1"/><path d="M12 3.2v2M12 18.8v2M3.2 12h2M18.8 12h2M5.9 5.9l1.4 1.4M16.7 16.7l1.4 1.4M18.1 5.9l-1.4 1.4M7.3 16.7l-1.4 1.4"/></svg>'
    + '<svg class="cp-i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M20.2 14.6A8.6 8.6 0 0 1 9.4 3.8a8.6 8.6 0 1 0 10.8 10.8z"/></svg>'
    + '</button>'
    + '<span class="cp-progress" aria-hidden="true"><span></span></span></header>'
    + '<main class="cp-body"' + bodyAttr + '>' + contentHtml + '</main>'
    + '<footer class="cp-foot"><span></span><span class="cp-foot-label">PhyMathia · 阅读模式</span><span></span></footer>'
    + '<button class="cp-top" id="cpTop" type="button" title="回到顶部" aria-label="回到顶部">'
    + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5l7 7-1.4 1.4L13 8.8V19h-2V8.8L6.4 13.4 5 12z" fill="currentColor"/></svg></button>'
    + '<script>' + CONTENT_PREVIEW_BOOT + '</script>'
    + scriptHtml + '</body></html>';
}

