function _disconnectInputPort(toNodeId, toPort) {
  if (!toNodeId) return;
  _pushGraphUndo();
  const state = _graphState();
  state.connections = state.connections || [];
  state.removedEdges = state.removedEdges || [];
  state.connections = state.connections.filter(c => !(c.to === toNodeId && (c.toPort || 'in-0') === toPort));
  const removed = new Set(state.removedEdges);
  for (const edge of (graphView.defaultEdges || [])) {
    if (edge.to === toNodeId && (edge.toPort || 'in-0') === toPort) removed.add(_edgeKey(edge));
  }
  state.removedEdges = Array.from(removed);
  _saveGraphState(state);
  // 同 _connectPorts：断边让继承口回「待命名」，须全量重渲染才看得到
  renderGraphCanvas();
}

function _removeGraphEdge(edgeKey) {
  const edge = (graphView.edges || []).find(item => _edgeKey(item) === edgeKey);
  if (!edge) return;
  if (graphView.edgeCurveEditKey === edgeKey) graphView.edgeCurveEditKey = null;
  _pushGraphUndo();
  const state = _graphState();
  state.connections = state.connections || [];
  state.removedEdges = state.removedEdges || [];
  state.connections = state.connections.filter(item => _edgeKey(item) !== edgeKey);
  if (!edge.custom) {
    state.removedEdges.push(edgeKey);
    state.removedEdges = Array.from(new Set(state.removedEdges));
  }
  _saveGraphState(state);
  // 同 _connectPorts：删边让继承口回「待命名」，须全量重渲染才看得到
  renderGraphCanvas();
}

function graphAddOutputPort(nodeId) {
  const node = _findGraphNode(nodeId);
  // 端口机制统一（2026-10-10）：权限走统一门（graph.js _nodeCanAddOutputPorts）；
  // 计数统一为绝对口径一条公式 max(存量, 基础口数)+1——官方模块旧的「存量+1」
  // 在基础口因内容重解析变多时会让加口不可见（存量追不上基数），配方侧的
  // 公式才是对的，全类统一到它
  if (!node || !_nodeCanAddOutputPorts(node)) return;
  _pushGraphUndo();
  const state = _graphState();
  state.portCounts = state.portCounts || {};
  // 素材篮（2026-10-24 三）：通用「＋」加的是无绑定附加口＝整篮口（送全部素材）；
  // portCounts 恒等于 items.length＋addonPorts.length（与 graphAddSourceItemPort
  // 同一不变量）。按素材加口走行内「加口」按钮 → graphAddSourceItemPort。
  if (node.kind === 'source' && typeof _sourceIsLegacyNode === 'function' && !_sourceIsLegacyNode(node)) {
    const savedPorts = state.portCounts[nodeId] || 0;
    node.addonPorts = _sourceNormalizeAddons(node, savedPorts).concat([{}]);
    state.portCounts[nodeId] = (node.items || []).length + node.addonPorts.length;
  } else {
    const base = _nodeBaseOutputPorts(node, _getChatHistory()).length;
    state.portCounts[nodeId] = Math.max(state.portCounts[nodeId] || 0, base) + 1;
  }
  _saveGraphState(state);
  renderGraphCanvas();
}

function graphAddInputPort(nodeId) {
  const node = _findGraphNode(nodeId);
  // 端口机制统一：权限走统一门；inputPortCounts 保持附加数口径（基础口之外加几个）
  if (!node || !_nodeCanAddInputPorts(node)) return;
  _pushGraphUndo();
  const state = _graphState();
  state.inputPortCounts = state.inputPortCounts || {};
  state.inputPortCounts[nodeId] = (state.inputPortCounts[nodeId] || 0) + 1;
  _saveGraphState(state);
  renderGraphCanvas();
}

// T266 附加输入口手动命名：双击端口起名，覆盖连线派生名并进喂料分路（与配方具名口
// 同一条 input_port 通道）；留空提交＝撤销手动名、回到派生口径。持久化在
// state.inputPortNames（键=节点id→'in-<下标>'，与 inputPortCounts 同族：消息派生
// 节点的对象本体不入 state，挂 state 级 map 才能跨刷新存活）。权限与可删下限同
// 加/删口——只有附加口可命名，基础口/配方具名口身份固定不开放。
function graphRenameInputPort(nodeId, portIndex) {
  const node = _findGraphNode(nodeId);
  if (!node || !_nodeCanAddInputPorts(node)) return;
  const minPort = node.isRoot ? 0 : _nodeBaseInputPortCount(node);
  if (portIndex < minPort) return;
  const state = _graphState();
  const names = (state.inputPortNames && state.inputPortNames[nodeId]) || {};
  const current = names['in-' + portIndex] || '';
  const next = String(window.prompt('输入端口名称（≤24 字，留空恢复自动命名）：', current) || '').trim();
  if (next === current) return;
  _pushGraphUndo();
  state.inputPortNames = state.inputPortNames || {};
  state.inputPortNames[nodeId] = state.inputPortNames[nodeId] || {};
  if (next) state.inputPortNames[nodeId]['in-' + portIndex] = next.slice(0, 24);
  else delete state.inputPortNames[nodeId]['in-' + portIndex];
  _saveGraphState(state);
  renderGraphCanvas();
}

function graphRemoveInputPort(nodeId, portIndex) {
  const node = _findGraphNode(nodeId);
  // 端口机制统一：权限走统一门；可删下限与渲染同基（isRoot 根 answer 卡基础口为 0）
  if (!node || !_nodeCanAddInputPorts(node)) return;
  // T263：基础口数配方感知（具名声明替换默认匿名口，声明口不可删，只删附加口）
  const minPort = node.isRoot ? 0 : _nodeBaseInputPortCount(node);
  if (portIndex < minPort) return;
  _pushGraphUndo();
  const state = _graphState();
  state.inputPortCounts = state.inputPortCounts || {};
  state.connections = state.connections || [];
  state.inputPortCounts[nodeId] = Math.max(0, (state.inputPortCounts[nodeId] || 0) - 1);
  state.connections = state.connections
    .map(c => {
      if (c.to !== nodeId || !/^in-\d+$/.test(String(c.toPort || ''))) return c;
      const idx = parseInt(String(c.toPort).replace('in-', ''), 10);
      if (idx === portIndex) return null;
      if (idx > portIndex) return { ...c, toPort: 'in-' + (idx - 1) };
      return c;
    })
    .filter(Boolean);
  // T266：手动名随口下标平移（删中间口后，排在后面的名字前移一位）；被删口的名字丢弃
  if (state.inputPortNames && state.inputPortNames[nodeId]) {
    const portNames = state.inputPortNames[nodeId];
    delete portNames['in-' + portIndex];
    Object.keys(portNames)
      .map(key => parseInt(String(key).replace('in-', ''), 10) || 0)
      .filter(idx => idx > portIndex)
      .sort((a, b) => a - b)
      .forEach(idx => {
        portNames['in-' + (idx - 1)] = portNames['in-' + idx];
        delete portNames['in-' + idx];
      });
    if (!Object.keys(portNames).length) delete state.inputPortNames[nodeId];
  }
  _saveGraphState(state);
  renderGraphCanvas();
}

function graphRemoveOutputPort(nodeId, portIndex) {
  const node = _findGraphNode(nodeId);
  // 端口机制统一（2026-10-10）：权限与基数同源——门（graph.js）判能不能删，
  // 基础口数取 _nodeBaseOutputPorts 唯一事实源，替代旧的 _baseOutputPortCount
  // 镜像链与配方快照两条分路（旧链对 hub 的基数 1 是错值，从前被门挡住没爆）。
  // 基础口不可删，删的只能是附加口；动态出口配方在门里整体锁死
  if (!node || !_nodeCanAddOutputPorts(node)) return;
  const baseCount = _nodeBaseOutputPorts(node, _getChatHistory()).length;
  if (portIndex < baseCount) return;
  const state = _graphState();
  state.portCounts = state.portCounts || {};
  const current = state.portCounts[nodeId] || 0;
  if (current <= baseCount) return;

  _pushGraphUndo();
  const portKey = 'out-' + portIndex;
  const removedDrafts = [];
  state.connections = (state.connections || [])
    .map(connection => {
      if (connection.from !== nodeId) return connection;
      const idx = parseInt(String(connection.fromPort || 'out-0').replace('out-', ''), 10);
      if (String(connection.fromPort || 'out-0') === portKey) return null;
      if (idx > portIndex) return { ...connection, fromPort: 'out-' + (idx - 1) };
      return connection;
    })
    .filter(Boolean);

  graphView.edges = (graphView.edges || [])
    .map(edge => {
      if (edge.from !== nodeId) return edge;
      const idx = parseInt(String(edge.fromPort || 'out-0').replace('out-', ''), 10);
      if (String(edge.fromPort || 'out-0') === portKey) {
        if (edge.draft && edge.to) removedDrafts.push(edge.to);
        return null;
      }
      if (idx > portIndex) return { ...edge, fromPort: 'out-' + (idx - 1) };
      return edge;
    })
    .filter(Boolean);

  removedDrafts.forEach(id => removeDraftNode(id));
  state.portCounts[nodeId] = Math.max(baseCount, current - 1);
  // 素材篮（2026-10-24 三）：附加口带绑定（addonPorts），删第 k 个附加口须同步
  // splice 绑定表——绑定按位置对应附加口，漏了会把「按素材口」错位成整篮口
  let sourceAddonsTouched = false;
  if (node.kind === 'source' && typeof _sourceIsLegacyNode === 'function' && !_sourceIsLegacyNode(node)) {
    const addons = _sourceNormalizeAddons(node, state.portCounts[nodeId] || 0);
    const k = portIndex - baseCount;
    if (k >= 0 && k < addons.length) addons.splice(k, 1);
    node.addonPorts = addons;
    state.portCounts[nodeId] = (node.items || []).length + addons.length;
    sourceAddonsTouched = true;
  }
  _saveGraphState(state);
  // 绑定表是节点字段：先落 state（ connections/portCounts），再 _saveCustomNodes
  // 快照活节点（含 addonPorts）覆盖回缓存——顺序反了会把快照冲掉（同
  // graphAddSourceItemPort 的踩坑，2026-10-24 四）
  if (sourceAddonsTouched && typeof _saveCustomNodes === 'function') _saveCustomNodes();
  renderGraphCanvas();
}

// 恢复默认连线按钮已从工具栏移除；函数保留，后续如需恢复 UI 入口可直接调用。

function resetGraphConnections() {
  if (!confirm('恢复默认连线？新增的输出端口也会一并重置。')) return;
  _pushGraphUndo();
  const state = _graphState();
  delete state.connections;
  delete state.removedEdges;
  delete state.portCounts;
  _saveGraphState(state);
  renderGraphCanvas();
}

// 画布缩放限度：0.10 ~ 4.00（旧值 0.25 ~ 2.50 偏窄，放大不够细、缩小看不全大图）
const GRAPH_MIN_ZOOM = 0.1;
const GRAPH_MAX_ZOOM = 4;

// ===== 画布字号档（2026-11-15 用户提「探索网里改字号」）=====
// 与 zoomGraph 划清界限：zoom 缩的是整张卡（边框、端口、间距一起变），读起来仍是「凑近看」；
// 这里只等比放大/缩小卡内**文字**（标题、正文、编辑框），卡宽不变、换行更少/更多。
// 实现走一条 CSS 变量 --graph-text-scale：节点文本字号在 graph-override.css 里统一写成
// calc(基准 * var(--graph-text-scale))，所以改一个变量全画布即时生效，无需重渲染 DOM。
// 档位是拍过的等比序列（100/110/120/132/145%），不用任意倍率——按钮连点也不会漂成 97.3%。
// 2026-11-15 用户二拍：**最小档就是 100%**（85%/92% 两档「太小的看不清」已删，缩字对阅读
// 没有意义）；顶端加 145% 一档。删掉的档位不进序列，旧存值由 _loadGraphTextScale 归一。
const GRAPH_TEXT_SCALES = [1, 1.1, 1.2, 1.32, 1.45];
let _graphTextScale = 1;

function _graphTextScaleIndex() {
  let best = 0;
  let bestDelta = Infinity;
  for (let i = 0; i < GRAPH_TEXT_SCALES.length; i++) {
    const d = Math.abs(GRAPH_TEXT_SCALES[i] - _graphTextScale);
    if (d < bestDelta) { bestDelta = d; best = i; }
  }
  return best;
}

// 落盘 + 把值铺到 :root（inline 优先级高于 CSS 里的默认 1），并同步按钮 tooltip，
// 让"当前多少"在不点按钮时也看得见
function _applyGraphTextScale() {
  document.documentElement.style.setProperty('--graph-text-scale', String(_graphTextScale));
  const pct = Math.round(_graphTextScale * 100);
  // 工具条挂在 graphCanvas 上（不在 graphInner 里），且顶层应用时它还没建——
  // 这里只是「有就顺手同步 tooltip」，没有就等 renderGraphCanvas 建完再调一次。
  try {
    const host = (typeof graphCanvas !== 'undefined' && graphCanvas) ? graphCanvas : null;
    if (host && host.querySelectorAll) {
      host.querySelectorAll('[data-text-scale-btn]').forEach(btn => {
        const dir = btn.getAttribute('data-text-scale-btn');
        // 走 data-tip（自绘短标签）而不是 title：两者同时存在会先弹系统 tooltip 再弹自定义，
        // 变成两个重叠的提示框。aria-label 仍留固定值，读屏不受影响。
        btn.setAttribute('data-tip', (dir === '1' ? '字号调大' : '字号调小') + ' ' + pct + '%');
      });
    }
  } catch (e) {}
}

function _loadGraphTextScale() {
  try {
    const raw = parseFloat(localStorage.getItem(STORAGE_KEY_GRAPH_TEXT_SCALE));
    if (isFinite(raw) && raw > 0.5 && raw < 2) _graphTextScale = raw;
  } catch (e) {}
  // 归一（2026-11-15 二拍后必备）：旧版本存过 0.85 / 0.925（<100%）或别的非档位值，
  // 不归一会让用户停在一个「点 A− 也回不到 100%、点 A+ 又跳档」的夹缝里。这里落到
  // 最近档并回写，等于把退役档位自愈成 100%。
  const snapped = GRAPH_TEXT_SCALES[_graphTextScaleIndex()];
  if (snapped !== _graphTextScale) {
    _graphTextScale = snapped;
    _saveGraphTextScale();
  }
}

function _saveGraphTextScale() {
  try { localStorage.setItem(STORAGE_KEY_GRAPH_TEXT_SCALE, String(_graphTextScale)); } catch (e) {}
}

// 字号一变，每张卡重新换行 → 卡高变化 → 边端点跟着挪。边由 ResizeObserver 兜
// （_observeNodeGeometry），这里补一次合并到一帧的量测：连点时不会每帧全量重量，
// 且改完立刻拖动/连线拿到的是新尺寸。
function _afterGraphTextScaleChange() {
  if (typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    try {
      if (typeof _measureNodes === 'function') _measureNodes();
      if (typeof _updateNodeTransforms === 'function') _updateNodeTransforms();
      if (typeof _redrawEdges === 'function') _redrawEdges();
    } catch (e) {}
  });
}

function graphTextScaleStep(dir) {
  const idx = _graphTextScaleIndex();
  const next = GRAPH_TEXT_SCALES[Math.min(GRAPH_TEXT_SCALES.length - 1, Math.max(0, idx + (dir > 0 ? 1 : -1)))];
  const pct = Math.round(next * 100);
  if (next === _graphTextScale) {
    if (typeof showToast === 'function') showToast('字号已经是' + (dir > 0 ? '最大' : '最小') + '（' + pct + '%）');
    return;
  }
  _graphTextScale = next;
  _saveGraphTextScale();
  _applyGraphTextScale();
  _afterGraphTextScaleChange();
  if (typeof showToast === 'function') showToast('字号 ' + pct + '%');
}

function graphTextScaleReset() {
  if (_graphTextScale === 1) {
    if (typeof showToast === 'function') showToast('字号已是默认 100%');
    return;
  }
  _graphTextScale = 1;
  _saveGraphTextScale();
  _applyGraphTextScale();
  _afterGraphTextScaleChange();
  if (typeof showToast === 'function') showToast('字号已复位 100%');
}

// 顶层加载即应用：defer 脚本在 DOM 解析后执行，documentElement 一定在；画布节点
// 由后续 renderGraphCanvas 生成，所以首屏渲染就已经是用户上次的档位（无闪变）。
_loadGraphTextScale();
_applyGraphTextScale();

// ===== 工具栏缩放读数与「更多」菜单（2026-11-15 方案 B）=====
// 读数是一个 <button>（点一下回 100%），它由 _applyGraphTransform 每帧同步——
// 滚轮缩放、双击、刘海手势、适应画布全都走那个公共入口，不必逐个调用点去埋。
// var 而非 let：_applyGraphTransform（graph-render.js，构建顺序在本文件之前）可能在
// 本文件的顶层 let 执行之前就被调用，那时 let 处于 TDZ 会直接抛 ReferenceError；
// var 提升到 undefined，函数里一句空值早退即可。
var _zoomReadoutEl = null;

function _syncGraphZoomReadout(zoom) {
  if (!_zoomReadoutEl) return;
  const text = Math.round((zoom || 1) * 100) + '%';
  // 逐帧比较再写：pan 也走本函数，值没变就不碰 DOM（T380 同款口径）
  if (_zoomReadoutEl.textContent !== text) _zoomReadoutEl.textContent = text;
  _zoomReadoutEl.setAttribute('aria-label', '当前缩放 ' + text + '，点击复位到 100%');
}

// 读数点一下回 100%：不引入第二份缩放状态，借 zoomGraph 的「乘 1/当前」——
// 居中缩放与落盘都由它负责，这里只管边界（已 100% 就只说一句）
function graphZoomReset() {
  const cur = _graphState().zoom || 1;
  if (Math.abs(cur - 1) < 0.005) {
    if (typeof showToast === 'function') showToast('缩放已是 100%');
    return;
  }
  zoomGraph(1 / cur);
}

// ===== ⋯ 菜单里的批量画布动作（2026-11-15）=====
// 折叠 / 展开全部：口径与右键多选菜单一致（任一未折叠 → 全折，否则全展），只动
// _canMinimizeGraphNode 允许的节点；持久化与 DOM 更新仍走 _toggleGraphNodeMinimize，
// 逐卡重画由 _graphBatchMinimize 抑制，收尾统一跑一次（大图一键收几十张卡不卡）。
function graphToggleAllNodesMinimize() {
  const nodes = (typeof graphView !== 'undefined' && graphView && Array.isArray(graphView.nodes))
    ? graphView.nodes : [];
  const canMin = (typeof _canMinimizeGraphNode === 'function') ? _canMinimizeGraphNode : function () { return true; };
  const toggleable = nodes.filter(n => canMin(n));
  if (!toggleable.length) {
    if (typeof showToast === 'function') showToast('这张图没有可折叠的节点');
    return;
  }
  const anyExpanded = toggleable.some(n => !n.minimized);
  let changed = 0;
  _graphBatchMinimize = true;
  try {
    toggleable.forEach(n => {
      if (!!n.minimized !== anyExpanded) { _toggleGraphNodeMinimize(n); changed++; }
    });
  } finally {
    _graphBatchMinimize = false;
    try {
      if (typeof _measureNodes === 'function') _measureNodes();
      if (typeof _updateNodeTransforms === 'function') _updateNodeTransforms();
      if (typeof _redrawEdges === 'function') _redrawEdges();
    } catch (e) { /* 半渲染态不致命，下一帧常规重绘会补上 */ }
  }
  if (typeof showToast === 'function') showToast((anyExpanded ? '已折叠 ' : '已展开 ') + changed + ' 个节点');
  _syncGraphToolbarMoreLabels();
}

// 2026-11-15 三拍：「视图复位」已退役（用户拍板删除）。自动整理收尾本就调
// fitGraph()（graph-render-layout.js:423）重新适配并居中，视图层面不需要第二个入口；
// 而把 zoom 硬拉 100% 反而会覆盖 fit 按图幅算出的倍率、并因中心锚缩放挪动 pan。
// 字号回默认仍有独立入口：右键「字号 N%」（graph-contextmenu.js）与 A− / A+。
// 别再把这一项加回 ⋯——来龙去脉见 docs/dev/canvas-modules.md（三）节。

// 打开菜单时按当前状态改「折叠 / 展开全部节点」的文案，避免点开才发现方向反了。
function _syncGraphToolbarMoreLabels() {
  const label = document.getElementById('graphMoreMinimizeLabel');
  if (!label || typeof graphView === 'undefined' || !graphView || !Array.isArray(graphView.nodes)) return;
  const canMin = (typeof _canMinimizeGraphNode === 'function') ? _canMinimizeGraphNode : function () { return true; };
  const toggleable = graphView.nodes.filter(n => canMin(n));
  label.textContent = toggleable.some(n => !n.minimized) ? '折叠全部节点' : '展开全部节点';
}

function toggleGraphToolbarMore(ev) {
  if (ev && ev.stopPropagation) ev.stopPropagation();
  const menu = document.querySelector('.graph-tool-more-menu');
  const btn = document.querySelector('.graph-tool-more');
  if (!menu || !btn) return;
  const open = menu.hidden;
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.classList.toggle('active', open);
  if (open) {
    _bindGraphToolbarMoreOutside();
    _syncGraphToolbarMoreLabels();
  }
}

function closeGraphToolbarMore() {
  const menu = document.querySelector('.graph-tool-more-menu');
  const btn = document.querySelector('.graph-tool-more');
  if (menu) menu.hidden = true;
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('active');
  }
}

// 外部点击 / Esc 关闭。只在第一次打开时挂一次（capture 阶段）：菜单项自己的 click
// 必须活着——若在 capture 就把菜单隐藏，click 的目标已经不在树上，那一项就点不动了，
// 所以菜单与 ⋯ 钮自身要从关闭条件里排除。
let _moreOutsideBound = false;
function _bindGraphToolbarMoreOutside() {
  if (_moreOutsideBound) return;
  _moreOutsideBound = true;
  document.addEventListener('pointerdown', function (e) {
    const menu = document.querySelector('.graph-tool-more-menu');
    if (!menu || menu.hidden) return;
    const t = e.target;
    if (t && t.closest && (t.closest('.graph-tool-more-menu') || t.closest('.graph-tool-more'))) return;
    closeGraphToolbarMore();
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeGraphToolbarMore();
  });
}

function zoomGraph(factor, centerX, centerY) {
  const state = _graphState();
  const oldZoom = state.zoom || 0.9;
  const newZoom = Math.min(GRAPH_MAX_ZOOM, Math.max(GRAPH_MIN_ZOOM, oldZoom * factor));
  if (!graphCanvas) return;
  const rect = graphCanvas.getBoundingClientRect();
  const cx = (centerX != null ? centerX : rect.left + rect.width / 2) - rect.left;
  const cy = (centerY != null ? centerY : rect.top + rect.height / 2) - rect.top;
  const wx = (cx - state.pan.x) / oldZoom;
  const wy = (cy - state.pan.y) / oldZoom;
  state.pan.x = cx - wx * newZoom;
  state.pan.y = cy - wy * newZoom;
  state.zoom = newZoom;
  // 滚轮一格一次 save：本地落盘走防抖（缓存即时更新，localStorage 150ms 后合并落盘），
  // 其余 save 调用方保持同步写不变。layout:true＝视口写不置修改历史脏标（T219）
  _saveGraphState(state, { deferLocalWrite: true, layout: true });
  _applyGraphTransform();
}

function fitGraph() {
  if (!graphView.nodes.length || !graphCanvas) return;
  // T39→T259：容器残留 scrollTop/scrollLeft 会把 fit 的世界坐标整体带偏、节点顶出
  // 屏外（实测 scrollTop=409 时 6 节点 2 个在屏外）。归零已收进 _applyGraphTransform
  // 公共入口（所有写 pan/zoom 的路径统一免疫），fit 收尾必经该入口，此处不再单独清。
  const state = _graphState();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of graphView.nodes) {
    minX = Math.min(minX, n.x - (n.w || 120) / 2);
    minY = Math.min(minY, n.y - (n.h || 60) / 2);
    maxX = Math.max(maxX, n.x + (n.w || 120) / 2);
    maxY = Math.max(maxY, n.y + (n.h || 60) / 2);
  }
  const width = maxX - minX + 200;
  const height = maxY - minY + 200;
  const rect = graphCanvas.getBoundingClientRect();
  const zoom = Math.min((rect.width - 120) / width, (rect.height - 160) / height, 1.1);
  state.zoom = Math.max(GRAPH_MIN_ZOOM, zoom);
  state.pan.x = (rect.width - width * state.zoom) / 2 - minX * state.zoom;
  state.pan.y = (rect.height - height * state.zoom) / 2 - minY * state.zoom;
  _saveGraphState(state, { layout: true }); // T219：适应视口只写 pan/zoom
  _applyGraphTransform();
}

function _isGraphModifier(event) {
  return !!(event && (event.ctrlKey || event.metaKey));
}

function _syncGraphSelectionClasses() {
  if (!graphInner) return;
  graphInner.querySelectorAll('.graph-node.selected').forEach(el => el.classList.remove('selected'));
  graphInner.querySelectorAll('.graph-group.selected').forEach(el => el.classList.remove('selected'));
  graphView.selectedNodeIds.forEach(id => {
    const el = graphInner.querySelector('[data-node-id="' + id + '"]');
    if (el) el.classList.add('selected');
  });
  graphView.selectedGroupIds.forEach(id => {
    const el = graphInner.querySelector('[data-group-id="' + id + '"]');
    if (el) el.classList.add('selected');
  });
  // 步骤 4（2026-12-12）：选中＝Φ 的改动范围，面板提示条随选中实时刷新。
  // 函数由 harness.js 暴露；加载顺序/沙箱桩位下不存在时静默跳过。
  if (typeof window.refreshHarnessScopeHint === 'function') window.refreshHarnessScopeHint();
}

function _clearGraphSelection() {
  graphView.selectedNodeIds = new Set();
  graphView.selectedGroupIds = new Set();
  _syncGraphSelectionClasses();
}

function _setGraphSelection(ids, additive) {
  const next = additive ? new Set(graphView.selectedNodeIds) : new Set();
  ids.forEach(id => next.add(id));
  graphView.selectedNodeIds = next;
  if (!additive) graphView.selectedGroupIds = new Set();
  _syncGraphSelectionClasses();
}

function _toggleGraphSelection(id) {
  const next = new Set(graphView.selectedNodeIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  graphView.selectedNodeIds = next;
  _syncGraphSelectionClasses();
}

function _setGraphGroupSelection(ids, additive) {
  const next = additive ? new Set(graphView.selectedGroupIds) : new Set();
  ids.forEach(id => next.add(id));
  graphView.selectedGroupIds = next;
  if (!additive) graphView.selectedNodeIds = new Set();
  _syncGraphSelectionClasses();
}

function _toggleGraphGroupSelection(id) {
  const next = new Set(graphView.selectedGroupIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  graphView.selectedGroupIds = next;
  _syncGraphSelectionClasses();
}

function _getSelectionRect() {
  const box = graphView.boxSelect;
  if (!box) return null;
  return {
    left: Math.min(box.startX, box.currentX),
    top: Math.min(box.startY, box.currentY),
    right: Math.max(box.startX, box.currentX),
    bottom: Math.max(box.startY, box.currentY),
    width: Math.abs(box.currentX - box.startX),
    height: Math.abs(box.currentY - box.startY),
  };
}

function _renderSelectionBox() {
  if (!graphInner) return;
  let box = graphInner.querySelector('.graph-selection-box');
  if (!box) {
    box = document.createElement('div');
    box.className = 'graph-selection-box';
    graphInner.appendChild(box);
  }
  const rect = _getSelectionRect();
  if (!rect) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'block';
  box.style.left = rect.left + 'px';
  box.style.top = rect.top + 'px';
  box.style.width = rect.width + 'px';
  box.style.height = rect.height + 'px';
}

function _removeSelectionBox() {
  graphInner?.querySelector('.graph-selection-box')?.remove();
}

function _nodesInSelectionRect(rect) {
  const result = [];
  for (const node of graphView.nodes) {
    const w = node.w || 120;
    const h = node.h || 60;
    const left = node.x - w / 2;
    const top = node.y - h / 2;
    const right = left + w;
    const bottom = top + h;
    if (right >= rect.left && left <= rect.right && bottom >= rect.top && top <= rect.bottom) {
      result.push(node.id);
    }
  }
  return result;
}

function _startNodeResize(event, nodeEl) {
  const node = _findGraphNode(nodeEl.dataset.nodeId);
  if (!node) return;
  event.preventDefault();
  event.stopPropagation();
  graphView.resizeNodeId = node.id;
  graphView.pointerId = event.pointerId;
  graphView.resizeStartX = event.clientX;
  graphView.resizeStartY = event.clientY;
  graphView.resizeStartW = node.customWidth || node.w || 320;
  graphView.resizeStartH = node.customHeight || node.h || 120;
  // 中心也记一份：拖手柄是「左下角不动、往右下长」——宽度每变 dx，中心只该走 dx/2。
  // 不记这个就会让 node.x 停在旧中心，和真实卡片中心差半个增量（层带/吸附都按中心算）。
  graphView.resizeStartNodeX = node.x;
  graphView.resizeStartNodeY = node.y;
  graphView.moved = false;
}

// 整组/多选落点收尾：只把「成员全在拖动集合里」的组框贴合成员，再按包含关系减成员。
// 多选只拖了组里一部分时贴框会把留在原地的成员也圈进来，组框被撑大还可能吞进旁边节点。
function _fitDraggedGroups(ids) {
  const set = new Set(ids || []);
  if (!set.size) return;
  (graphView.groups || []).forEach(group => {
    const members = group.nodeIds || [];
    if (!members.length || !members.every(id => set.has(id))) return;
    if (typeof _fitGroupToMembers === 'function') _fitGroupToMembers(group);
  });
}

function _startNodeDrag(event, nodeEl) {
  const node = _findGraphNode(nodeEl.dataset.nodeId);
  if (!node) return;
  event.preventDefault();
  event.stopPropagation();
  const isSelected = graphView.selectedNodeIds.has(node.id);
  const modifier = _isGraphModifier(event);
  const moveIds = new Set();
  if (isSelected) {
    graphView.selectedNodeIds.forEach(id => moveIds.add(id));
  } else if (modifier) {
    graphView.selectedNodeIds.forEach(id => moveIds.add(id));
    moveIds.add(node.id);
  } else {
    moveIds.add(node.id);
  }
  graphView.dragNodeId = node.id;
  graphView.dragWasSelected = isSelected;
  graphView.dragModifier = modifier;
  graphView.altFree = !!event.altKey;
  graphView.dragTargetLayer = null;
  graphView.dragColumnTarget = null;
  // 列框/列缝判定每帧按当前落点算；不再缓存中线锚点——拖动中不再实时吸中线，
  // 指针要能停在缝里看到插列提示。
  graphView.dragStartPositions = {};
  moveIds.forEach(id => {
    const n = _findGraphNode(id);
    if (n) graphView.dragStartPositions[id] = { x: n.x, y: n.y };
    const el = graphInner?.querySelector('[data-node-id="' + id + '"]');
    el?.classList.add('dragging');
  });
  // 端口锚点快照延迟到首次超过 3px 拖动阈值再抓（_applyPointerDrag）：点选卡片不付全量 gBCR；
  // 列缓存仍在此刻抓（纯模型计算，不读布局）。拖拽中尺寸/端口/边表变化会让 dragPerfCache 作废。
  let colCache = null;
  if (moveIds.size === 1 && typeof _graphColumns === 'function') {
    colCache = {
      colsAll: _graphColumns(),
      colsOther: _graphColumns({ excludeIds: moveIds }),
    };
  }
  graphView.dragPerfCache = { anchorCache: null, captureTried: false, colCache: colCache };
  graphView.pointerId = event.pointerId;
  graphView.startX = event.clientX;
  graphView.startY = event.clientY;
  graphView.moved = false;
}

function _startGroupDrag(event, groupEl) {
  const group = _graphGroupById(groupEl.dataset.groupId);
  if (!group) return;
  event.preventDefault();
  event.stopPropagation();
  graphView.dragGroupId = group.id;
  graphView.dragGroupStartX = group.x;
  graphView.dragGroupStartY = group.y;
  graphView.dragGroupNodeStartPositions = {};
  (group.nodeIds || []).forEach(id => {
    const node = _findGraphNode(id);
    if (node) graphView.dragGroupNodeStartPositions[id] = { x: node.x, y: node.y };
  });
  graphView.altFree = !!event.altKey;
  graphView.pointerId = event.pointerId;
  graphView.startX = event.clientX;
  graphView.startY = event.clientY;
  graphView.moved = false;
  graphView.dragPerfCache = { anchorCache: null, captureTried: false, colCache: null };
  graphInner?.querySelectorAll('.graph-group').forEach(el => el.classList.remove('dragging'));
  groupEl.classList.add('dragging');
}

function _startGroupResize(event, groupEl) {
  const group = _graphGroupById(groupEl.dataset.groupId);
  if (!group) return;
  event.preventDefault();
  event.stopPropagation();
  graphView.resizeGroupId = group.id;
  graphView.resizeGroupStartX = group.x;
  graphView.resizeGroupStartY = group.y;
  graphView.resizeGroupStartW = group.width || 320;
  graphView.resizeGroupStartH = group.height || 180;
  graphView.resizeGroupStartClientX = event.clientX;
  graphView.resizeGroupStartClientY = event.clientY;
  graphView.pointerId = event.pointerId;
  graphView.moved = false;
}

function _startCanvasPan(event) {
  event.preventDefault();
  _clearGraphTextSelection();
  if (_isGraphModifier(event)) {
    const point = _clientToGraphLocal(event.clientX, event.clientY);
    graphView.boxSelect = {
      startX: point.x,
      startY: point.y,
      currentX: point.x,
      currentY: point.y,
      additive: true,
    };
    graphView.pointerId = event.pointerId;
    graphView.moved = false;
    graphCanvas?.classList.add('box-selecting');
    _renderSelectionBox();
    return;
  }
  const state = _graphState();
  graphView.panning = true;
  graphView.pointerId = event.pointerId;
  graphView.startX = event.clientX;
  graphView.startY = event.clientY;
  graphView.panStartX = state.pan.x;
  graphView.panStartY = state.pan.y;
  graphView.moved = false;
  graphCanvas?.classList.add('panning');
}

function _clearGraphTextSelection() {
  const selection = document.getSelection();
  if (selection && typeof selection.removeAllRanges === 'function') {
    selection.removeAllRanges();
  }
}

// 拖拽/平移交互期降级静默窗：松手后延迟摘除 .graph-dragging，
// 避免连续拖拽/平移在起止瞬间反复拆装全图阴影与边层 drop-shadow 导致松手顿一下。
const GRAPH_INTERACT_DEGRADE_IDLE_MS = 150;

function _beginGraphInteractDegrade() {
  if (graphView.interactDegradeTimer) {
    clearTimeout(graphView.interactDegradeTimer);
    graphView.interactDegradeTimer = 0;
  }
  graphView.interactDegradeActive = true;
  if (typeof graphCanvas !== 'undefined' && graphCanvas && graphCanvas.classList) {
    graphCanvas.classList.add('graph-dragging');
  }
}

function _endGraphInteractDegrade() {
  const wasActive = !!graphView.interactDegradeActive;
  graphView.interactDegradeActive = false;
  if (graphView.interactDegradeTimer) {
    clearTimeout(graphView.interactDegradeTimer);
    graphView.interactDegradeTimer = 0;
  }
  const hasClass = typeof graphCanvas !== 'undefined' && graphCanvas && graphCanvas.classList
    && typeof graphCanvas.classList.contains === 'function'
    && graphCanvas.classList.contains('graph-dragging');
  // 即使 Active 标志已被别的收尾清掉，只要类还挂着也安排摘除，避免残留降级态。
  if (!wasActive && !hasClass) return;
  graphView.interactDegradeTimer = setTimeout(() => {
    graphView.interactDegradeTimer = 0;
    if (graphView.interactDegradeActive) return;
    if (typeof graphCanvas !== 'undefined' && graphCanvas && graphCanvas.classList) {
      graphCanvas.classList.remove('graph-dragging');
    }
  }, GRAPH_INTERACT_DEGRADE_IDLE_MS);
}

function _handlePointerMove(event) {
  if (graphView.pointerId !== event.pointerId) return;
  // Alt＝临时脱离吸附（Figma 手感）：每帧记一次，rAF 里读；松手保留自由坐标
  graphView.altFree = !!event.altKey;
  // 高回报率鼠标一次显示帧内会触发多次 pointermove——这里只记录最新坐标，
  // 用 requestAnimationFrame 合成每帧最多一次绘制（否则一次 move 就是
  // 「全节点 transform 写 + 每边多次强制回流 + SVG 整层重建」×N 次）。
  graphView.lastPointerX = event.clientX;
  graphView.lastPointerY = event.clientY;
  if (graphView.paintPending) return;
  graphView.paintPending = true;
  graphView.paintRaf = requestAnimationFrame(() => {
    graphView.paintPending = false;
    graphView.paintRaf = 0;
    if (graphView.pointerId == null) return;
    _applyPointerDrag(graphView.lastPointerX, graphView.lastPointerY);
  });
}

function _applyPointerDrag(clientX, clientY) {
  // 拖拽期间暂停装饰粒子（纯装饰却在每帧写 33 次 transform/opacity，
  // 压缩交互帧的 16ms 预算）；_endPointerDrag 统一恢复
  if (!graphView.symbolsPausedForDrag) {
    graphView.symbolsPausedForDrag = true;
    if (typeof window.setFloatingSymbolsPaused === 'function') window.setFloatingSymbolsPaused(true);
  }
  const dx = clientX - graphView.startX;
  const dy = clientY - graphView.startY;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    graphView.moved = true;
    _clearGraphTextSelection();
    // 首次确认是拖动而非点选：此刻节点还没被本帧改坐标，正好按起点抓端口锚点快照
    const perf = graphView.dragPerfCache;
    if (perf && !perf.anchorCache && !perf.captureTried && (graphView.dragNodeId || graphView.dragGroupId)) {
      perf.captureTried = true;
      const moveIds = new Set(graphView.dragNodeId
        ? Object.keys(graphView.dragStartPositions || {})
        : Object.keys(graphView.dragGroupNodeStartPositions || {}));
      if (typeof _captureDragAnchorCache === 'function') perf.anchorCache = _captureDragAnchorCache(moveIds);
    }
    if (!graphView.interactDegradeActive && (graphView.dragNodeId || graphView.dragGroupId
      || graphView.resizeNodeId || graphView.resizeGroupId || graphView.panning)) {
      _beginGraphInteractDegrade();
    }
  }
  const state = _graphState();
  if (graphView.linkDrag) {
    const point = _clientToGraphLocal(clientX, clientY);
    graphView.linkDrag.currentX = point.x;
    graphView.linkDrag.currentY = point.y;
    // 只更新拖拽线本身的 d；结构不在（缓存被清）时退回全量重建
    if (!_refreshLinkDragPath()) _redrawEdges();
    if (graphView.moved) _updateLinkDragHover(clientX, clientY);
    return;
  }
  if (graphView.boxSelect) {
    const point = _clientToGraphLocal(clientX, clientY);
    graphView.boxSelect.currentX = point.x;
    graphView.boxSelect.currentY = point.y;
    _renderSelectionBox();
    return;
  }
  if (graphView.resizeNodeId) {
    const node = _findGraphNode(graphView.resizeNodeId);
    const el = graphInner?.querySelector('[data-node-id="' + graphView.resizeNodeId + '"]');
    if (node && el) {
      const resizeDx = (clientX - graphView.resizeStartX) / (graphView.zoom || 1);
      const resizeDy = (clientY - graphView.resizeStartY) / (graphView.zoom || 1);
      const nextW = Math.max(260, graphView.resizeStartW + resizeDx);
      const nextH = Math.max(90, graphView.resizeStartH + resizeDy);
      node.customWidth = Math.round(nextW);
      node.customHeight = Math.round(nextH);
      node.userResized = true;
      el.style.setProperty('width', node.customWidth + 'px', 'important');
      el.style.setProperty('min-width', node.customWidth + 'px', 'important');
      el.style.setProperty('max-width', node.customWidth + 'px', 'important');
      el.style.setProperty('min-height', node.customHeight + 'px', 'important');
      el.style.setProperty('height', node.customHeight + 'px', 'important');
      el.classList.add('resized');
      node.w = node.customWidth;
      node.h = el.getBoundingClientRect().height / (graphView.zoom || 1);
      // 视觉上仍是「左上角钉住、往右下长」，但中心必须同步走一半：node.x/y 是卡片中心，
      // 层带、列锚点、落盘全按它算；只改宽高不改中心会让书里的中心和真实卡片差半个增量。
      const startCx = Number.isFinite(graphView.resizeStartNodeX) ? graphView.resizeStartNodeX : node.x;
      const startCy = Number.isFinite(graphView.resizeStartNodeY) ? graphView.resizeStartNodeY : node.y;
      node.x = startCx + (node.customWidth - graphView.resizeStartW) / 2;
      node.y = startCy + (node.customHeight - graphView.resizeStartH) / 2;
      // 宽度每帧都在变：列宽实时重算，右侧整排跟着右移；缩回比别人窄时再回移。
      let movedIds = [node.id];
      if (typeof _realignGraphColumns === 'function') {
        const aligned = _realignGraphColumns({ force: true, silentUpdate: true, silentEdges: true });
        if (aligned && aligned.moved.length) movedIds = movedIds.concat(aligned.moved);
      }
      // 实体落座（2026-11-24）：被拉大的卡原地不动，压到的邻居实时让位并记下原位；
      // 松手时路让开了就弹回（见 _endPointerDrag 改尺寸分支）。
      if (typeof _resolveGraphNodeOverlaps === 'function') {
        movedIds = movedIds.concat(_resolveGraphNodeOverlaps({ prior: [node.id], grown: [node.id], rememberHome: true }));
      }
      movedIds = Array.from(new Set(movedIds));
      _updateNodeTransforms(movedIds);
      if (node.kind === 'ai_eval') _updateAiEvalZigzag(node);
      // resize 帧走边的增量快速路径（只改涉及边的 d/标签），整层重建退居后备
      if (!_refreshEdgeGeometry(_edgesTouchingNodeIds(movedIds))) _redrawEdges();
      if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    }
    return;
  }
  if (graphView.resizeGroupId) {
    const group = _graphGroupById(graphView.resizeGroupId);
    if (group) {
      const resizeDx = (clientX - graphView.resizeGroupStartClientX) / (graphView.zoom || 1);
      const resizeDy = (clientY - graphView.resizeGroupStartClientY) / (graphView.zoom || 1);
      group.width = Math.max(220, graphView.resizeGroupStartW + resizeDx);
      group.height = Math.max(140, graphView.resizeGroupStartH + resizeDy);
      _updateGroupElement(group);
      graphView.moved = true;
    }
    return;
  }
  if (graphView.dragGroupId) {
    const group = _graphGroupById(graphView.dragGroupId);
    if (group) {
      const offsetX = dx / (graphView.zoom || 1);
      const offsetY = dy / (graphView.zoom || 1);
      group.x = graphView.dragGroupStartX + offsetX;
      group.y = graphView.dragGroupStartY + offsetY;
      _updateGroupElement(group);
      const ids = Object.keys(graphView.dragGroupNodeStartPositions || {});
      for (const id of ids) {
        const node = _findGraphNode(id);
        const start = graphView.dragGroupNodeStartPositions[id];
        if (node && start) {
          node.x = start.x + offsetX;
          node.y = start.y + offsetY;
        }
      }
      _updateNodeTransforms(ids);
      const perf = graphView.dragPerfCache;
      const gEdgeKeys = perf && perf.anchorCache ? perf.anchorCache.edgeKeys : _edgesTouchingNodeIds(ids);
      if (!_refreshEdgeGeometry(gEdgeKeys, perf && perf.anchorCache)) _redrawEdges();
    }
    return;
  }
  if (graphView.dragNodeId) {
    const ids = Object.keys(graphView.dragStartPositions || {});
    const offsetX = dx / (graphView.zoom || 1);
    const offsetY = dy / (graphView.zoom || 1);
    // 拖动中不再实时吸中线：卡片要能停在列缝里，才能看到「在这里插列」的提示。
    // 横向完全跟手，落点判定留给松手；多选仍保持相对位置不参与判定。
    for (const id of ids) {
      const n = _findGraphNode(id);
      const start = graphView.dragStartPositions[id];
      if (n && start) {
        n.x = start.x + offsetX;
        n.y = start.y + offsetY;
      }
    }
    const perf = graphView.dragPerfCache;
    const colCache = perf ? perf.colCache : null;
    let target = null;
    if (ids.length === 1 && !graphView.altFree) {
      const dragged = _findGraphNode(ids[0]);
      if (dragged && typeof _graphColumnTargetForNode === 'function') {
        target = _graphColumnTargetForNode(dragged, colCache || undefined);
      }
    }
    graphView.dragColumnTarget = target;
    graphView.dragTargetLayer = target && !target.newCol ? target.layer : null;
    if (typeof _highlightGraphColumnTarget === 'function') _highlightGraphColumnTarget(target);
    else if (typeof _highlightGraphLayer === 'function') _highlightGraphLayer(graphView.dragTargetLayer);
    _updateNodeTransforms(ids);
    const nEdgeKeys = perf && perf.anchorCache ? perf.anchorCache.edgeKeys : _edgesTouchingNodeIds(ids);
    if (!_refreshEdgeGeometry(nEdgeKeys, perf && perf.anchorCache)) _redrawEdges();
  } else if (graphView.panning) {
    // 平移不再每帧把整个图状态序列化写 localStorage——pointerup 统一保存
    state.pan.x = graphView.panStartX + dx;
    state.pan.y = graphView.panStartY + dy;
    _applyGraphTransform();
  }
}

function _endPointerDrag(event) {
  if (graphView.pointerId !== event.pointerId) return;
  const cancelled = !!event.cancelled;
  // 冲刷还没画出去的那一帧：松手前最后一次 move 必须先落到节点坐标上，
  // 否则落点判定（拖入分组/连线放置）用的是滞后一帧的位置；取消手势则丢弃未落帧
  if (graphView.paintRaf) {
    cancelAnimationFrame(graphView.paintRaf);
    graphView.paintRaf = 0;
  }
  if (cancelled) {
    graphView.paintPending = false;
  } else if (graphView.paintPending) {
    graphView.paintPending = false;
    _applyPointerDrag(graphView.lastPointerX, graphView.lastPointerY);
  }
  if (graphView.symbolsPausedForDrag) {
    graphView.symbolsPausedForDrag = false;
    if (typeof window.setFloatingSymbolsPaused === 'function') window.setFloatingSymbolsPaused(false);
  }
  _endGraphInteractDegrade();
  graphView.dragPerfCache = null;
  if (graphView.moved) graphView.suppressClick = true;
  setTimeout(() => { graphView.suppressClick = false; }, 0);
  if (graphView.linkDrag) {
    const drag = graphView.linkDrag;
    const dropPort = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('.graph-port')
      : null;
    if (!cancelled) {
      if (drag.mode === 'output' && dropPort && dropPort.classList.contains('graph-input-port')) {
        const targetNodeId = dropPort.closest('.graph-node')?.dataset.nodeId;
        _connectPorts(drag.nodeId, drag.portId, targetNodeId, dropPort.dataset.portId);
      } else if (drag.mode === 'input' && dropPort && dropPort.classList.contains('graph-output-port')) {
        const sourceNodeId = dropPort.closest('.graph-node')?.dataset.nodeId;
        _finishInputLinkDrag(sourceNodeId, dropPort.dataset.portId, drag);
      } else if (drag.mode === 'input' && graphView.moved) {
        // 拖输入口的线落到节点身上（非具体输出口）：吸附该节点第一个输出口；没有输出口
        // 或落回自己，维持原「拖走即断开」语义。不自动长输出口——出口有身份语义
        // （追问/配方出口各自拖出不同的东西），匿名长出来没有明确指向。
        const hoverEl = _linkDragNodeEl(event);
        const outPort = hoverEl && hoverEl.dataset.nodeId !== drag.nodeId
          ? hoverEl.querySelector('.graph-output-port')
          : null;
        if (outPort) {
          _finishInputLinkDrag(hoverEl.dataset.nodeId, outPort.dataset.portId, drag);
        } else {
          _disconnectInputPort(drag.nodeId, drag.portId);
        }
      } else if (drag.mode === 'output' && graphView.moved) {
        // 拖输出口的线落到节点身上（非具体输入口）：目标能加输入口就吸附到下一个空口
        // （口满了自动长一个，与瞄准具体口同一条路径）；落在不能加口的节点（草稿卡）上
        // 是无操作。只有落到纯空白处才走「拖空建点/开面板」分支。
        const hoverEl = _linkDragNodeEl(event);
        if (hoverEl) {
          const targetId = hoverEl.dataset.nodeId;
          const target = targetId && targetId !== drag.nodeId ? _findGraphNode(targetId) : null;
          if (target && typeof _nodeCanAddInputPorts === 'function' && _nodeCanAddInputPorts(target)) {
            _connectPorts(drag.nodeId, drag.portId, targetId, '');
          }
        } else {
          const point = _clientToGraphLocal(event.clientX, event.clientY);
          _createBranchNodeFromOutput(drag.nodeId, drag.portId, drag.portMeta, point.x, point.y);
        }
      }
    }
    _clearLinkDragHover();
    _clearLinkDragTypeHighlight();
    graphView.linkDrag = null;
    graphView.pointerId = null;
    graphView.panning = false;
    graphView.moved = false;
    graphCanvas?.classList.remove('linking');
    _redrawEdges();
    if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
    return;
  }
  if (graphView.resizeNodeId) {
    const node = _findGraphNode(graphView.resizeNodeId);
    if (node && graphView.moved) {
      _pushGraphUndo(false, { layout: true });
      // 卡片变宽可能撑出组框：先把所属组框贴合成员，否则下面 _sync 会把这张卡踢出组
      const group = (graphView.groups || []).find(g => (g.nodeIds || []).includes(node.id));
      if (group) _fitGroupToMembers(group);
      // 钉住的节点存盘读 fixedX/fixedY（不是 x/y）：改尺寸挪了中心就顺手同步，否则下次重载失忆
      if (node.pinned) { node.fixedX = node.x; node.fixedY = node.y; }
      // 实体落座（2026-11-24）：改尺寸推开过的卡弹性回位——路让开了（卡缩回去了）就弹回
      // 原位（与列宽「变窄回移」同一口径），还压着的就近让位。原位表跨手势有效：先拉大
      // 松手、过会儿再拉小，邻居照样回得来。得赶在包含同步前面：被推到组框外的成员
      // 先回到框里，才不会被当成「拖出组框」踢掉。
      if (typeof _resolveGraphNodeOverlaps === 'function') {
        const pushedIds = _resolveGraphNodeOverlaps({ prior: [node.id], grown: [node.id], restore: _graphPushedHome });
        if (pushedIds.length) {
          if (typeof _updateNodeTransforms === 'function') _updateNodeTransforms(pushedIds);
          if (typeof _redrawEdges === 'function') _redrawEdges();
        }
      }
      _syncGroupMembersByContainment();
      // 收尾再落一次整排：变宽右移、变窄回移、最宽节点换人也回收列宽。
      if (typeof _realignGraphColumns === 'function') _realignGraphColumns({ force: true });
      _savePositions();
      if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    }
    graphView.resizeNodeId = null;
    graphView.pointerId = null;
    graphView.panning = false;
    graphView.moved = false;
    graphCanvas?.classList.remove('panning');
    return;
  }
  if (graphView.resizeGroupId) {
    const group = _graphGroupById(graphView.resizeGroupId);
    if (group && graphView.moved) {
      _pushGraphUndo(false, { layout: true });
      _syncGroupMembersByContainment();
      const state = _graphState();
      state.groups = graphView.groups.map(item => ({ ...item }));
      _saveGraphState(state, { layout: true }); // T219：组框拉伸收尾＝布局写
    }
    graphView.resizeGroupId = null;
    graphView.resizeGroupStartX = 0;
    graphView.resizeGroupStartY = 0;
    graphView.resizeGroupStartW = 0;
    graphView.resizeGroupStartH = 0;
    graphView.resizeGroupStartClientX = 0;
    graphView.resizeGroupStartClientY = 0;
    graphView.pointerId = null;
    graphView.panning = false;
    graphView.moved = false;
    graphCanvas?.classList.remove('panning');
    return;
  }
  if (graphView.dragGroupId) {
    const group = _graphGroupById(graphView.dragGroupId);
    if (group && graphView.moved) {
      _pushGraphUndo(false, { layout: true });
      const movedIds = Object.keys(graphView.dragGroupNodeStartPositions || {});
      // 亲手拖过的卡，落点就是它的新位置：改尺寸推开时记的「原位」作废
      if (typeof _forgetGraphNodeHome === 'function') _forgetGraphNodeHome(movedIds);
      // 归属提交：整组按各自落点中心落进既有列框，框外/缝里＝自由；Alt＝全部自由。
      let groupCommitted = null;
      if (typeof _commitGraphNodeOwnership === 'function') {
        groupCommitted = _commitGraphNodeOwnership(movedIds.map(_findGraphNode).filter(Boolean),
          { mode: 'multi', forceFree: !!graphView.altFree });
      }
      // 成员回列心（自由节点原地不动），组框随后贴合成员再按包含关系减成员，
      // 否则整列重算挪动成员后旧框不再包含它们，会整批掉组。
      if (typeof _realignGraphColumns === 'function') _realignGraphColumns({ force: true });
      // 整组落进列框后同样要纵向落座（2026-11-21 补，与多选同口径）。
      const groupTouched = groupCommitted && typeof _settleAssignedNodesIntoColumns === 'function'
        ? _settleAssignedNodesIntoColumns(groupCommitted) : [];
      // 实体落座（2026-11-24）：落进列框的组员先落座、压到的卡让位；落在框外成了自由卡
      // ＝最后落座、自己滑到最近空位（与多选同口径）。
      const groupPushed = groupCommitted && typeof _resolveGraphNodeOverlaps === 'function'
        ? _resolveGraphNodeOverlaps({
          prior: groupCommitted.assigned.map(item => item.id).concat(groupTouched),
          last: groupCommitted.freed,
          noRefitFor: movedIds,
        }) : [];
      const groupDirty = groupTouched.concat(groupPushed.filter(id => groupTouched.indexOf(id) < 0));
      if (groupTouched.length && typeof _fitAllGroupsToMembers === 'function') _fitAllGroupsToMembers();
      if (groupDirty.length) {
        if (typeof _updateNodeTransforms === 'function') _updateNodeTransforms(groupDirty);
        if (typeof _redrawEdges === 'function') _redrawEdges();
      }
      _fitDraggedGroups(movedIds);
      _syncGroupMembersByContainment();
      const state = _graphState();
      state.groups = graphView.groups.map(item => ({ ...item }));
      state.positions = state.positions || {};
      state.pinned = state.pinned || {};
      for (const id of movedIds) {
        const node = _findGraphNode(id);
        if (!node) continue;
        node.pinned = true;
        node.fixedX = node.x;
        node.fixedY = node.y;
        state.positions[id] = { x: node.x, y: node.y };
        state.pinned[id] = true;
      }
      _saveGraphState(state, { layout: true }); // T219：整组/多选拖拽收尾钉位＝布局写（成员归属变化由 _sync 的内层存盘诚实置脏）
      _syncGroupMembersByContainment();
      _savePositions();
      if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    }
    graphInner?.querySelectorAll('.graph-group.dragging').forEach(el => el.classList.remove('dragging'));
    graphView.dragGroupId = null;
    graphView.dragGroupStartX = 0;
    graphView.dragGroupStartY = 0;
    graphView.dragGroupNodeStartPositions = {};
    graphView.altFree = false;
    graphView.pointerId = null;
    graphView.panning = false;
    graphView.moved = false;
    graphCanvas?.classList.remove('panning');
    return;
  }
  if (graphView.boxSelect) {
    const rect = _getSelectionRect();
    if (cancelled) {
      // 手势被系统取消：不提交框选结果
    } else if (rect && graphView.moved) {
      _setGraphSelection(_nodesInSelectionRect(rect), !!graphView.boxSelect.additive);
    } else if (!graphView.moved) {
      _clearGraphSelection();
    }
    graphView.boxSelect = null;
    _removeSelectionBox();
    graphView.pointerId = null;
    graphView.panning = false;
    graphView.moved = false;
    graphCanvas?.classList.remove('box-selecting', 'panning');
    return;
  }
  if (graphView.dragNodeId) {
    const node = _findGraphNode(graphView.dragNodeId);
    if (node && graphView.moved) {
      if (!graphView.dragWasSelected) {
        if (graphView.dragModifier) {
          graphView.selectedNodeIds.add(node.id);
        } else {
          graphView.selectedNodeIds = new Set([node.id]);
        }
        _syncGraphSelectionClasses();
      }
      _pushGraphUndo(false, { layout: true });
      const state = _graphState();
      const draggedIds = Object.keys(graphView.dragStartPositions || {});
      // 亲手拖过的卡，落点就是它的新位置：改尺寸推开时记的「原位」作废
      if (typeof _forgetGraphNodeHome === 'function') _forgetGraphNodeHome(draggedIds);
      // 归属提交（2026-11-20 用户拍板）：Alt 松手＝全部自由、保留坐标；单卡走
      // 框内/缝里/两端判定（可插列/建列）；多选只认既有列框，框外一律自由。
      if (typeof _commitGraphNodeOwnership === 'function') {
        const committed = _commitGraphNodeOwnership(
          draggedIds.map(_findGraphNode).filter(Boolean),
          { mode: draggedIds.length === 1 ? 'single' : 'multi', forceFree: !!graphView.altFree });
        if (committed.assigned.length) {
          if (draggedIds.length === 1) {
            // 单卡落座：先把全排列到新几何（同列邻居落座时才在真正的列心上；
            // 最宽节点换人后列宽/列距由这里一并回收）。
            const assigned = committed.assigned[0];
            const targetMap = _graphLayerIndexMap(
              graphView.nodes.filter(n => n.kind !== 'draft'), graphView.edges || [], _graphLayerOverrides());
            const col = _graphColumns({ layerMap: targetMap }).find(c => c.layer === assigned.layer);
            if (col) node.x = col.cx;
            node.y = Math.round(node.y / GRAPH_LAYER_ROW_STEP) * GRAPH_LAYER_ROW_STEP;
            _realignGraphColumns({ layerMap: targetMap, force: true });
            // 落座与否都得把松手坐标刷进 DOM：列心吸附/行槽取整只发生在模型上，
            // settle 返回 false（落点行没邻居，最常见情形）时曾整段跳过刷新——
            // 卡片和连线停在拖放原点，存档却已是列心坐标，下次重渲卡片「自己跳位」。
            // 满列插入会让位下移同列邻居（settle 返回其 id 表），一并刷 transform。
            const settledIds = _settleNodeIntoLayer(node, assigned.layer, targetMap);
            // 实体落座（2026-11-24）：刚落进列的卡与被它挤下去的同列卡先落座（原地不动），
            // 压到的自由卡让位。被拖的卡不在让位名单里——它亲手落的位置就是结果。
            const pushedIds = typeof _resolveGraphNodeOverlaps === 'function'
              ? _resolveGraphNodeOverlaps({ prior: settledIds ? [node.id].concat(settledIds) : [node.id] }) : [];
            if (pushedIds.length) _updateNodeTransforms([node.id].concat(settledIds || [], pushedIds));
            else _updateNodeTransforms(settledIds ? [node.id].concat(settledIds) : [node.id]);
            _redrawEdges();
            if (settledIds && typeof _fitAllGroupsToMembers === 'function') _fitAllGroupsToMembers();
          } else {
            // 多选/整组：成员各自落回所在列心；自由节点留在落点。随后逐颗纵向落座
            // （2026-11-21 补）：x 吸列心后 y 还是松手原值，会与同列已有卡完全重叠
            // （实测三卡叠成一摞、下面的整张看不见）。
            _realignGraphColumns({ force: true });
            const touched = typeof _settleAssignedNodesIntoColumns === 'function'
              ? _settleAssignedNodesIntoColumns(committed) : [];
            // 实体落座（2026-11-24）：落进列的卡与让位的同列卡先落座；这次落成自由卡的
            // 那部分最后落座、自己滑到最近空位（noRefitFor：亲手拖出组的卡照旧掉组）。
            const pushedIds = typeof _resolveGraphNodeOverlaps === 'function'
              ? _resolveGraphNodeOverlaps({
                prior: committed.assigned.map(item => item.id).concat(touched),
                last: committed.freed,
                noRefitFor: draggedIds,
              }) : [];
            const dirty = touched.concat(pushedIds.filter(id => touched.indexOf(id) < 0));
            if (touched.length && typeof _fitAllGroupsToMembers === 'function') _fitAllGroupsToMembers();
            if (dirty.length) {
              if (typeof _updateNodeTransforms === 'function') _updateNodeTransforms(dirty);
              if (typeof _redrawEdges === 'function') _redrawEdges();
            }
          }
        } else if (committed.freed.length) {
          // 全部自由：其他列成员可能因列宽回收而回移，自由节点原地不动。
          _realignGraphColumns({ force: true });
          // 实体落座（2026-11-24）：落成自由的卡最后落座——压到谁就自己滑到最近空位，
          // 原地已有的卡一格不动（实体不能互相穿进去）。
          const pushedIds = typeof _resolveGraphNodeOverlaps === 'function'
            ? _resolveGraphNodeOverlaps({ last: draggedIds, noRefitFor: draggedIds }) : [];
          if (pushedIds.length) {
            _updateNodeTransforms(pushedIds);
            _redrawEdges();
          }
        }
      }
      // 只贴「成员全在拖动集合里」的组框，再按包含关系减成员，避免整列重算后成员掉组。
      _fitDraggedGroups(draggedIds);
      state.positions = state.positions || {};
      state.pinned = state.pinned || {};
      for (const id of draggedIds) {
        const n = _findGraphNode(id);
        if (!n) continue;
        n.pinned = true;
        n.fixedX = n.x;
        n.fixedY = n.y;
        state.positions[id] = { x: n.x, y: n.y };
        state.pinned[id] = true;
      }
      _saveGraphState(state, { layout: true }); // T219：整组/多选拖拽收尾钉位＝布局写（成员归属变化由 _sync 的内层存盘诚实置脏）
      _syncGroupMembersByContainment();
      _savePositions();
      if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    }
    let droppedIntoGroup = false;
    if (!cancelled) {
      const dropGroupEl = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('.graph-group')
        : null;
      if (dropGroupEl && !event.target.closest('.graph-group input, .graph-group button')) {
        droppedIntoGroup = _addNodeIdsToGroup(dropGroupEl.dataset.groupId, Object.keys(graphView.dragStartPositions || {}));
      }
      if (!droppedIntoGroup) {
        // 组框画在节点 DOM 之下，落在组框内的节点身上时 event.target 是那颗节点而不是组框，
        // 上面那条 closest('.graph-group') 抓不到。按落点节点是否完整落进组框矩形补一次
        // 显式加入——只认拖拽松手这一下，不按包含关系自动改成员（见 _syncGroupMembersByContainment）。
        const draggedIds = Object.keys(graphView.dragStartPositions || {});
        const hitGroup = (graphView.groups || []).find(group => draggedIds.some(id => {
          const node = _findGraphNode(id);
          return !!node && _isNodeFullyInsideGroup(node, group);
        }));
        if (hitGroup) droppedIntoGroup = _addNodeIdsToGroup(hitGroup.id, draggedIds);
      }
    }
    graphInner?.querySelectorAll('.graph-node.dragging').forEach(el => el.classList.remove('dragging'));
    if (typeof _highlightGraphColumnTarget === 'function') _highlightGraphColumnTarget(null);
    else _highlightGraphLayer(null);
    graphView.dragTargetLayer = null;
    graphView.dragColumnTarget = null;
    graphView.altFree = false;
    graphView.dragNodeId = null;
    graphView.dragStartPositions = {};
    graphView.dragWasSelected = false;
    graphView.dragModifier = false;
    graphView.panning = false;
    graphView.pointerId = null;
    graphView.moved = false;
    graphCanvas?.classList.remove('panning');
    if (droppedIntoGroup) renderGraphCanvas();
    return;
  }
  // 纯平移的收尾（其余拖拽分支各自保存）：move 期间不再逐帧写存储，
  // 在这里补一次统一保存
  if (graphView.panning && graphView.moved) {
    _saveGraphState(_graphState(), { layout: true }); // T219：平移只写 pan
  }
  graphView.panning = false;
  graphView.pointerId = null;
  graphView.moved = false;
  graphCanvas?.classList.remove('panning');
}

// pointercancel＝系统手势/浏览器接管手势，pointerup 不会再来：走统一收尾但不做落点动作
// （不连/断线、不落组、不建分支卡），并把降级态与拖拽缓存一并清干净。
function _cancelPointerDrag(event) {
  if (graphView.pointerId != null) {
    if (event && event.pointerId != null && graphView.pointerId !== event.pointerId) return;
    _endPointerDrag({
      pointerId: graphView.pointerId,
      target: null,
      clientX: graphView.lastPointerX,
      clientY: graphView.lastPointerY,
      cancelled: true,
    });
    return;
  }
  // pointerId 已被其他处理器（如 viewer 触控捕获）清掉：至少摘掉可能残留的降级态与缓存
  _endGraphInteractDegrade();
  graphView.dragPerfCache = null;
  if (graphView.symbolsPausedForDrag) {
    graphView.symbolsPausedForDrag = false;
    if (typeof window.setFloatingSymbolsPaused === 'function') window.setFloatingSymbolsPaused(false);
  }
}

// ===== T362：删除范围真值（确认文案与计数按「真正会消失的节点」报）=====
// 消息派生节点是整条回答消息的切片：删一颗＝删整条消息＝同簇并列模块连坐，再沿
// parentId 级联删光该卡下的下游拓展。这里把「将删的消息集合」与「将消失的画布节点」
// 算成真值，确认文案如实报全，不再拿去重消息数冒充节点数、也不再让未选中者静默陪葬。
function _deletionScopeForTimestamps(timestamps) {
  const messages = _getChatHistory();
  const removed = new Set(Array.from(timestamps || []).map(String).filter(Boolean));
  // 与 _performDeleteMessages 同口径之一：user 消息连带其后连续 assistant 消息
  for (const target of Array.from(removed)) {
    const idx = messages.findIndex(m => String(m.timestamp || '') === target);
    if (idx >= 0 && messages[idx].role === 'user') {
      for (let i = idx + 1; i < messages.length; i++) {
        if (messages[i].role === 'assistant') removed.add(String(messages[i].timestamp || ''));
        else break;
      }
    }
  }
  // 与 _performDeleteMessages 同口径之二：沿 parentId 传递级联（循环到不动点）
  let changed = true;
  while (changed) {
    changed = false;
    for (const msg of messages) {
      const ts = String(msg.timestamp || '');
      if (removed.has(ts)) continue;
      if (removed.has(String(msg.parentId || ''))) {
        removed.add(ts);
        changed = true;
      }
    }
  }
  const nodes = (graphView.nodes || []).filter(n => n.messageIndex >= 0
    && messages[n.messageIndex]
    && removed.has(String(messages[n.messageIndex].timestamp || '')));
  return { messages: removed, nodes: nodes };
}

// 单颗节点删除（节点头上的删除钮 / 右键菜单）：自定义节点逐颗删；消息派生节点按
// 整条消息删，但把同簇与级联的真实颗数写进确认文案（T362）。
function _deleteSingleGraphNode(node) {
  if (!node) return;
  if (node.messageIndex < 0) {
    if (node.kind === 'blank') { deleteBlankNode(node.id, true); return; }
    if (node.kind === 'draft') { removeDraftNode(node.id); return; }
    if (GRAPH_CUSTOM_NODE_KINDS.includes(node.kind)) { deleteCustomNode(node.id, true); return; }
    return;
  }
  const message = _getChatHistory()[node.messageIndex];
  if (!message) return;
  const scope = _deletionScopeForTimestamps([String(message.timestamp || '')]);
  const others = scope.nodes.filter(n => String(n.id) !== String(node.id)).length;
  const text = others > 0
    ? '确定删除这个节点吗？它属于同一轮回答的 ' + scope.nodes.length + ' 颗并列节点，'
      + '删除会连同未点名的另外 ' + others + ' 颗一起移除（消息簇按整条回答删除，不能只删其中一颗）。'
    : '确定删除这个节点及其子分支吗？';
  if (!confirm(text)) return;
  _pushGraphUndo(true);
  if (typeof window.deleteGraphMessageByTimestamp === 'function') {
    window.deleteGraphMessageByTimestamp(message.timestamp);
  }
}

async function _deleteSelectedGraphNodes(ids) {
  const selected = Array.from(ids || []);
  const drafts = [];
  const blanks = [];
  const customs = [];
  const messageNodes = [];
  for (const id of selected) {
    const node = _findGraphNode(id);
    if (!node) continue;
    if (node.kind === 'blank') {
      blanks.push(id);
      continue;
    }
    if (node.kind === 'draft') {
      drafts.push(id);
      continue;
    }
    if (node.messageIndex < 0 && GRAPH_CUSTOM_NODE_KINDS.includes(node.kind)) {
      customs.push(id);
      continue;
    }
    messageNodes.push(node);
  }
  const selectedTs = new Set();
  for (const node of messageNodes) {
    const message = _getChatHistory()[node.messageIndex];
    if (message) selectedTs.add(String(message.timestamp || ''));
  }
  if (!selectedTs.size) {
    // 纯自定义/草稿/空白：逐颗删除（工作流链路的终态语义），不弹确认
    _pushGraphUndo();
    drafts.forEach(id => removeDraftNode(id));
    blanks.forEach(id => deleteBlankNode(id, false));
    customs.forEach(id => deleteCustomNode(id, false));
    graphView.selectedNodeIds = new Set();
    _syncGraphSelectionClasses();
    return;
  }
  const scope = _deletionScopeForTimestamps(selectedTs);
  const selectedIds = new Set(selected.map(String));
  const unselectedCluster = scope.nodes.filter(n => !selectedIds.has(String(n.id))).length;
  const totalNodes = scope.nodes.length + drafts.length + blanks.length + customs.length;
  // T362：计数按真实将删节点数报（旧文案按去重消息数报：同簇选 3 颗报「1 个节点」），
  // 同簇未点名的并列模块与级联下游如实写出来，不再静默陪葬
  let confirmText;
  if (unselectedCluster > 0) {
    confirmText = '确定删除吗？选中的 ' + messageNodes.length + ' 颗节点属于 ' + selectedTs.size
      + ' 轮回答，删除会连同该消息簇里未点名的 ' + unselectedCluster
      + ' 颗并列/下游节点一起移除（共 ' + totalNodes + ' 个节点）。';
  } else {
    confirmText = '确定删除选中的 ' + totalNodes + ' 个节点及其子分支吗？';
  }
  if (!confirm(confirmText)) return;
  _pushGraphUndo(true);
  drafts.forEach(id => removeDraftNode(id));
  blanks.forEach(id => deleteBlankNode(id, false));
  customs.forEach(id => deleteCustomNode(id, false));
  if (typeof window.deleteGraphMessagesByTimestamps === 'function') {
    await window.deleteGraphMessagesByTimestamps(Array.from(selectedTs));
  } else if (typeof window.deleteGraphMessageByTimestamp === 'function') {
    for (const ts of selectedTs) await window.deleteGraphMessageByTimestamp(ts);
  }
}

function quickConnectToHub(hubId) {
  const hub = _findGraphNode(hubId);
  if (!hub || hub.kind !== 'hub') return;
  const selectedIds = Array.from(graphView.selectedNodeIds || []);
  if (!selectedIds.length) {
    if (typeof showToast === 'function') showToast('请先选中要接入的节点');
    return;
  }

  const messages = _getChatHistory();
  const state = _graphState();
  const existingExtraPorts = (state.inputPortCounts && state.inputPortCounts[hubId]) || 0;
  const usedHubPorts = new Set(
    (state.connections || [])
      .filter(c => c.to === hubId)
      .map(c => String(c.toPort || 'in-0'))
  );
  let totalHubPorts = 1 + existingExtraPorts;
  const newConnections = [];

  for (const id of selectedIds) {
    const source = _findGraphNode(id);
    if (!source || source.kind === 'hub' || source.kind === 'draft') continue;
    const outputCount = _nodeOutputCount(source, messages, state);
    for (let i = 0; i < outputCount; i++) {
      const fromPort = 'out-' + i;
      const alreadyConnected = (state.connections || []).some(c =>
        c.from === id
        && (c.fromPort || 'out-0') === fromPort
        && c.to === hubId
      );
      if (alreadyConnected) continue;
      newConnections.push({
        from: id,
        fromPort,
        to: hubId,
        toPort: '',
        type: 'custom',
        custom: true,
      });
    }
  }

  if (!newConnections.length) {
    const hasOutput = selectedIds.some(id => {
      const source = _findGraphNode(id);
      return source && _nodeOutputCount(source, messages, state) > 0;
    });
    if (typeof showToast === 'function') {
      showToast(hasOutput ? '选中的输出已全部接入' : '选中的节点没有可连接的输出端口');
    }
    return;
  }

  for (const connection of newConnections) {
    let portIndex = 0;
    while (usedHubPorts.has('in-' + portIndex)) portIndex++;
    if (portIndex >= totalHubPorts) totalHubPorts = portIndex + 1;
    connection.toPort = 'in-' + portIndex;
    usedHubPorts.add('in-' + portIndex);
  }

  _pushGraphUndo();
  state.connections = state.connections || [];
  state.connections.push(...newConnections);
  state.inputPortCounts = state.inputPortCounts || {};
  state.inputPortCounts[hubId] = Math.max(existingExtraPorts, totalHubPorts - 1);
  _saveGraphState(state);
  renderGraphCanvas();
  if (typeof showToast === 'function') showToast('已接入 ' + newConnections.length + ' 个输出，并按需补齐输入端口');
}

