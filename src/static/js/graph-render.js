// @ts-check
// ===== T376：屏外卡免布局（content-visibility 按视口分片）=====
// 全量重建一次性铺开 80+ 张内容卡是首屏布局的头号成本（2026-10-23 实测
// LayoutDuration 0.39s / 87 卡）。content-visibility:auto 让浏览器只布局与
// 视口相交的卡，屏外的以 contain-intrinsic-size 占位——占位尺寸取 graph
// state 里持久化过的 sizes（_savePositions 测量后存盘），量出来的 w/h 与
// 真卡一致，边路由/分组包含/自动排版都不吃假值；卡滚进视口时浏览器自行
// 补布局，T69 的 KaTeX 视口分档 flush（每批 3 卡）已经在补铺后重测重画。
// 两个例外：ai_eval 卡的锯齿描边故意外扩 6px（paint 包含常开会被裁）；
// minimized 卡本就不建内容子树，无需再挂。无持久化尺寸的新卡不挂——
// 占位与真身不符反而污染测量，宁可贵一点。
// T393（2026-10-27）：contain-intrinsic-size 填的是**内容盒**，实际占位盒还要加
// padding+border（.graph-node 是 16px 20px+1px，宽 +42/高 +34），所以量到的占位
// 与持久化尺寸并不相等——不能拿 sizes 直接比。挂完样式后当场量一次 offsetWidth/
// offsetHeight（布局盒、不受缩放变换影响）记在元素上，_measureNodes 靠它认出
// 「这卡还没排真身」。这一次强制布局与首帧 rAF 里 _measureNodes 本来要付的是同
// 一笔账（c-v 已把屏外卡跳掉），只是提前到插完 HTML 这一刻。元素必须是刚插入的
// 新节点：此刻浏览器还没判过 c-v 相关性，量到的一定是占位盒；若将来在已渲染的
// DOM 上复用本函数，可见卡会把真身记成占位，别再找第二处调用。
//
// T452（2026-11-25）补盲区：流式补丁（_patchGraphStreaming）新增的卡原先一条都不挂
// c-v，因为那条路径不走全量重建。现在拆成「挑人（_nodeLazyLayoutPairs）＋挂载
// （_mountNodeLazyLayout）」两步，全量重建与流式补丁共用同一份口径（两例外、必须有
// 持久化尺寸），补丁只把**本轮刚插进去**的元素交给挂载原语——已在 DOM 里的元素一个
// 都不碰（红线：二次挂载＝真身记成占位，见上段）。全新流式卡的 sizes 此刻还是空的，
// 自然落空（首帧才测量），等生成结束那次全量重建再挂。
function _nodeLazyLayoutPairs(nodes, elById, sizes) {
  const pairs = [];
  if (!nodes || !elById) return pairs;
  const book = sizes || {};
  for (const node of nodes) {
    // 两个例外不动：ai_eval 的锯齿描边外扩 6px（paint 包含会裁）、minimized 无内容子树
    if (node.kind === 'ai_eval' || node.minimized) continue;
    const s = book[String(node.id)];
    // 无持久化尺寸不挂：占位与真身不符反而污染 _measureNodes
    if (!s || !(s.w > 0) || !(s.h > 0)) continue;
    const el = elById.get(String(node.id));
    if (!el) continue;
    pairs.push({ el: el, size: s });
  }
  return pairs;
}

// 浏览器支持 c-v 才走后面所有分支（查看器/旧内核同一口径，别各写一份判据）
function _nodeLazyLayoutSupported() {
  return typeof CSS !== 'undefined' && !!CSS.supports && CSS.supports('content-visibility', 'auto');
}

// 挂载原语：只认**刚插入、还没进过布局**的元素（见上段红线）。样式挂完当场量一次
// 占位盒记在元素上，_measureNodes 靠它认出「这卡还没排真身」（T393）。
function _mountNodeLazyLayout(pairs) {
  if (!pairs || !pairs.length) return;
  if (!_nodeLazyLayoutSupported()) return;
  for (const pair of pairs) {
    pair.el.style.contentVisibility = 'auto';
    pair.el.style.containIntrinsicSize = 'auto ' + Math.round(pair.size.w) + 'px auto ' + Math.round(pair.size.h) + 'px';
  }
  // 面板隐藏（display:none）时布局宽为 0，量不到占位盒——不记标记，_measureNodes
  // 退回旧口径（此时它量到的也是 0，与本改动无关）。
  if (!graphInner || !graphInner.offsetWidth) return;
  for (const pair of pairs) {
    const w = pair.el.offsetWidth;
    const h = pair.el.offsetHeight;
    if (w > 0 && h > 0) pair.el.__cvPlaceholder = { w: w, h: h };
  }
}

function _applyNodeLazyLayout(state) {
  if (!graphInner || !_nodeLazyLayoutSupported()) return;
  const sizes = ((state && state.sizes) || (_graphState() || {}).sizes) || {};
  const elById = new Map();
  graphInner.querySelectorAll('.graph-node[data-node-id]').forEach(el => {
    elById.set(el.dataset.nodeId, el);
  });
  _mountNodeLazyLayout(_nodeLazyLayoutPairs(graphView.nodes, elById, sizes));
}

// 拖拽热路径缓存（端口锚点快照/列缓存）在节点尺寸、端口 DOM 或边表变化时立即作废：
// 否则拖拽中邻卡流式长高/换端口后，下一帧仍按旧快照画线，端点会短暂悬空或回跳。
function _invalidateDragPerfCache() {
  if (typeof graphView !== 'undefined' && graphView && graphView.dragPerfCache) {
    graphView.dragPerfCache = null;
  }
}

function _measureNodes(onlyIds) {
  if (!graphInner) return;
  const subset = (onlyIds && (onlyIds.length || onlyIds.size))
    ? (onlyIds instanceof Set ? onlyIds : new Set(onlyIds))
    : null;
  // 一次 querySelectorAll 建 id->元素映射：旧实现对每个节点各做一次全子树
  // querySelector（O(n²) 次子树扫描）。传入 onlyIds 时只测子集（流式补丁增量路径），
  // 跳过全表扫描与未变动卡片的 getBoundingClientRect()。
  const elById = subset ? null : new Map();
  if (elById) {
    graphInner.querySelectorAll('.graph-node[data-node-id]').forEach(el => {
      elById.set(el.dataset.nodeId, el);
    });
  }
  const targets = subset
    ? Array.from(subset).map(id => graphView.nodeById && graphView.nodeById[id]).filter(Boolean)
    : graphView.nodes;
  const zigzagNodes = [];
  const composite = _graphCompositeScale();
  // 2026-11-25 占位判据补「整盒在画布视口外」前提：__cvPlaceholder 是插入瞬间量的，
  // 卡在视口内时浏览器当场排了真身，戳里记的其实就是真身盒——此后每次真读数都等于戳、
  // 被当占位扔掉，陈旧 sizes 永不自愈（viz 卡等待壳 234 → 真身 594 实踩，复现见
  // verify_viz_node_stale_size.mjs：整理按 234 排，594 真身盖住下面的卡）。
  // 真占位只发生在屏外卡（c-v 跳过 contents，读数=占位盒）；视口内的卡一律收实测。
  // 卡自身的盒读数不会解开跳过（contents 不排版），可以安全比较；别改读子元素盒——
  // 几何查询会把跳过的内容强迫排版，探出假「已排版」。画布盒每批量一次即可。
  const canvasRect = (typeof graphCanvas !== 'undefined' && graphCanvas && graphCanvas.getBoundingClientRect)
    ? graphCanvas.getBoundingClientRect()
    : null;
  let anySizeChanged = false;
  let anyGeomChanged = false;
  targets.forEach(node => {
    const el = elById ? elById.get(String(node.id)) : _graphNodeEl(node.id);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const w = r.width / composite;
    const h = r.height / composite;
    // T393：content-visibility 跳过的卡报的是占位盒（不是真身，见 _applyNodeLazyLayout），
    // 与占位读数吻合且卡整盒在画布视口外才跳过——保留 _buildGraphData 从持久化 sizes
    // 垫的初值，等卡进视口由 ResizeObserver 补测真身。若不挡，_savePositions 会把占位
    // 再次存进 sizes，形成「存盘值→下次占位→再存回」的自我强化（自动排版间距与分组
    // 边界跟着偏）。视口内的卡读数==戳时戳里记的就是真身（见上），必须收下。
    const ph = el.__cvPlaceholder;
    const isOffscreen = !!(canvasRect && canvasRect.width > 0 && canvasRect.height > 0
      && (r.right <= canvasRect.left || r.left >= canvasRect.right
        || r.bottom <= canvasRect.top || r.top >= canvasRect.bottom));
    if (ph && Math.abs(w - ph.w) <= 1 && Math.abs(h - ph.h) <= 1 && isOffscreen) return;
    // 一旦进过视口量到真身，锁定为 visible：避免快速上下滚轮缩放反复跨视口边缘时
    // 触发 Chromium content-visibility:auto 的 1 帧白板占位闪烁。
    if (!isOffscreen && el.style && el.style.contentVisibility === 'auto') {
      el.style.contentVisibility = 'visible';
    }
    const prevW = Number(node.w) || 0;
    const prevH = Number(node.h) || 0;
    node.w = w;
    node.h = h;
    if (node.kind === 'ai_eval') zigzagNodes.push(node);
    const sizeDelta = Math.abs(w - prevW) > 0.5 || Math.abs(h - prevH) > 0.5;
    if (sizeDelta) {
      anyGeomChanged = true;
      _invalidateDragPerfCache();
    }
    // 实体落座的「先落座」名单（2026-11-24）：量过真身之后尺寸又变了的才是「刚长高/
    // 变宽」——它原地不动，被它压到的邻居让位。首测（0→真身，从没量过的新节点）不算：
    // 新卡给老卡让位，不反过来。
    if (prevW > 0 && prevH > 0 && sizeDelta) {
      anySizeChanged = true;
      if (typeof _noteGraphNodeResized === 'function') _noteGraphNodeResized(node.id);
    }
  });
  for (const node of zigzagNodes) _updateAiEvalZigzag(node);
  // 子集测量时只要几何变过（含 0→有尺寸）也同步组归属；全量路径维持旧行为恒同步
  if (!subset || anyGeomChanged) _syncGroupMembersByContainment();
}

// ===== 卡的真身尺寸后到，边得跟着重锚（T394，2026-10-24 用户报「连线在卡外悬空」）=====
// 边端点由 _portAnchor 现读端口 getBoundingClientRect 得到，而这些读数在**画线那一刻**
// 可能还是假的：T376 给屏外卡挂 content-visibility:auto，被跳过的卡只按持久化 sizes
// 报占位尺寸（本图实测 sizes 215px 的卡真身 151px，965px 的真身 1062px）；随后用户
// 平移/放大把卡带到眼前，浏览器补排真身，端口跟着上下移动——但 SVG 里那条线没人重画，
// 端头就停在离端口几十上百像素的空中。2026-10-24 实测该图 28/37 条边错位（最大 150.7px，
// x 不动、y 整条平移——端口列 justify-content:center，卡高一变全列一起挪），
// 逐条 re-measure+redraw 后立刻归零；KaTeX 铺开、图片到位、端口增删同理。
// 用 ResizeObserver 兜住「卡真的换了尺寸」这一刻：合并到一帧，只重扫受影响的节点，
// 走 _refreshEdgeGeometry 增量改 d，不重建整层 SVG（重建会连带丢 marker 与拖拽预览）。
// 观察是增量的（WeakSet 记已挂过的元素）：流式补丁每来一帧都会进这里，全量 disconnect
// + observe 会让每帧都触发一轮「首回调→重扫全图」，白白翻倍流式成本。
let _nodeGeomRO = null;
const _nodeGeomSeen = new WeakSet();
let _nodeGeomPending = new Set();
let _nodeGeomRaf = 0;

function _scheduleEdgeResync() {
  if (_nodeGeomRaf) return;
  _nodeGeomRaf = requestAnimationFrame(() => {
    _nodeGeomRaf = 0;
    const ids = Array.from(_nodeGeomPending);
    _nodeGeomPending.clear();
    if (!ids.length || !graphInner) return;
    // 只测 RO 报变的那几张卡：流式内容增长会让 RO 每拍触发，无参全量 _measureNodes
    // 会把增量路径省下的全图 gBCR 又补回来（与原设计目标相抵）。
    _measureNodes(ids);
    // 卡真身尺寸到位（KaTeX/图片等）也可能改变最宽节点：列宽跟着重算。
    const aligned = typeof _realignGraphColumns === 'function'
      ? _realignGraphColumns({ silentUpdate: true, silentEdges: true })
      : null;
    const alignedMoved = (aligned && Array.isArray(aligned.moved)) ? aligned.moved : [];
    // 实体落座（2026-11-24）：刚变尺寸的卡先落座（原地不动），被它压到的邻居让位——
    // 卡长高不再盖住下面的卡。正在拖着的卡拿在手里，不挡路也不被推。
    let pushed = [];
    if (typeof _resolveGraphNodeOverlaps === 'function') {
      const grown = _takeGraphResizedNodeIds();
      pushed = _resolveGraphNodeOverlaps({ prior: grown, grown, skip: _graphNodesInGesture() });
    }
    const dirtyIds = Array.from(new Set(ids.concat(alignedMoved, pushed)));
    const transformed = _updateNodeTransforms(dirtyIds) || [];
    if (typeof _scheduleGraphLayerBands === 'function') _scheduleGraphLayerBands();
    const touched = Array.from(new Set(dirtyIds.concat(transformed)));
    const keys = _edgesTouchingNodeIds(touched);
    if (!keys.length || !_refreshEdgeGeometry(keys)) _redrawEdges();
  });
}

// 卡的 DOM 会被全量重建（renderGraphCanvas）、流式补丁（_patchGraphStreaming）与单卡
// 重渲（_refreshWorkflowNodeUi）换掉，所以这三处跑完 _redrawEdges 都要调一次——新元素
// 没被观察过就挂上，旧元素随 DOM 一起走（WeakSet 不挡回收）。
// 新目标的首个回调＝「此刻的真实尺寸」这一事实本身，正好用来兜首帧画线时的占位尺寸。
function _observeNodeGeometry() {
  if (typeof ResizeObserver === 'undefined' || !graphInner) return;
  if (!_nodeGeomRO) {
    _nodeGeomRO = new ResizeObserver(entries => {
      for (const entry of entries) {
        const id = entry.target && /** @type {HTMLElement} */ (entry.target).dataset ? /** @type {HTMLElement} */ (entry.target).dataset.nodeId : '';
        if (id) _nodeGeomPending.add(id);
      }
      if (_nodeGeomPending.size) _scheduleEdgeResync();
    });
  }
  graphInner.querySelectorAll('.graph-node[data-node-id]').forEach(el => {
    if (_nodeGeomSeen.has(el)) return;
    _nodeGeomSeen.add(el);
    _nodeGeomRO.observe(el);
  });
}

function _aiEvalZigzagPoints(w, h) {
  const step = 7;
  const depth = 6;
  const points = [];
  function edge(x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const ux = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
    const uy = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
    const ox = uy;
    const oy = -ux;
    const length = Math.abs(dx) + Math.abs(dy);
    let t = 0;
    points.push([x1, y1]);
    while (t < length) {
      const t1 = Math.min(t + step / 2, length);
      const t2 = Math.min(t + step, length);
      points.push([Math.round(x1 + ux * t1 + ox * depth), Math.round(y1 + uy * t1 + oy * depth)]);
      if (t2 > t1) points.push([x1 + ux * t2, y1 + uy * t2]);
      t = t2;
    }
  }
  edge(0, 0, w, 0);
  edge(w, 0, w, h);
  edge(w, h, 0, h);
  edge(0, h, 0, 0);
  return points.map(point => point.join(',')).join(' ');
}

function _updateAiEvalZigzag(node) {
  if (!node || !graphInner) return;
  const shape = graphInner.querySelector('[data-node-id="' + node.id + '"] .graph-ai-eval-zigzag-shape');
  if (!shape) return;
  shape.setAttribute('points', _aiEvalZigzagPoints(node.w || 260, node.h || 140));
}

// ===== 拖拽流畅度：元素缓存与快速几何更新 =====
// 缓存按 graphInner 实例失效：全量重建（graphCanvas.innerHTML=''）会换掉
// graphInner，WeakMap 自动换新表；层内局部重建（_redrawEdges）只清 edges 表。
const _graphElCacheByInner = new WeakMap();

function _graphElCache() {
  if (!graphInner) return null;
  let cache = _graphElCacheByInner.get(graphInner);
  if (!cache) {
    cache = { nodes: new Map(), ports: new Map(), edges: new Map() };
    _graphElCacheByInner.set(graphInner, cache);
  }
  return cache;
}

function _graphNodeEl(id) {
  if (!graphInner) return null;
  const cache = _graphElCache();
  let el = cache.nodes.get(id);
  if (el && el.isConnected) return el;
  el = graphInner.querySelector('[data-node-id="' + id + '"]');
  if (el) cache.nodes.set(id, el); else cache.nodes.delete(id);
  return el || null;
}

function _graphPortEl(nodeId, portId) {
  if (!graphInner) return null;
  const cache = _graphElCache();
  const key = nodeId + ':' + portId;
  let el = cache.ports.get(key);
  if (el && el.isConnected) return el;
  el = graphInner.querySelector('[data-node-id="' + nodeId + '"][data-port-id="' + portId + '"]');
  if (el) cache.ports.set(key, el); else cache.ports.delete(key);
  return el || null;
}

function _updateNodeTransforms(onlyIds) {
  if (!graphInner) return [];
  // onlyIds：拖拽时只写被拖节点的 transform（省掉全量 querySelector+写）；
  // 不传保持旧行为全量刷新（renderGraphCanvas、撤销等路径用）。
  const ids = (onlyIds && onlyIds.length) ? onlyIds : null;
  const list = ids || graphView.nodes.map(node => node.id);
  // 返回「transform 真的变了」的节点 id（2026-10-16）：流式同步只拿它去刷新相连的边，
  // 不再整层重建 SVG。写同一个字符串不算变（浏览器序列化一致）——绝大多数节点每拍都白写一次。
  const moved = [];
  for (const id of list) {
    const node = graphView.nodeById[id];
    const el = _graphNodeEl(id);
    if (!node || !el) continue;
    const next = 'translate(' + (node.x - (node.w || 0) / 2) + 'px, ' + (node.y - (node.h || 0) / 2) + 'px)';
    if (el.style.transform === next) continue;
    el.style.transform = next;
    moved.push(id);
  }
  return moved;
}

// 复合缩放：graphInner 自身 scale(zoom) 之外还有祖先变换——大陆下钻转场把
// scale(.5→1) 挂在 .graph-canvas 上（is-continent-retreat），切会话排进的 rAF
// 恰好落进转场窗口，按 zoom 单独反解不感知祖先缩放，会把节点尺寸与边线端点
// 按半距算死进本地坐标（T298：下钻后边线整体悬空，拖节点触发重测重画才愈）。
// offsetWidth 是布局宽（不受任何变换影响），与 getBoundingClientRect().width
// 之比即真实屏幕复合缩放，对一切祖先变换免疫；取不到（display:none 等）退回 zoom。
// T380：帧级缓存——同帧多次调用共享一次 offsetWidth+gBCR 布局读（_portAnchor 在
// _refreshEdgeGeometry 里每条边调两次，82 节点会话一拍就是上百次重复读）。以 zoom 作键：
// _applyGraphTransform 写完 transform 才落 graphView.zoom，同帧内 zoom 变了立刻重测；
// rAF 到点整帧失效——大陆下钻/回退转场是 .graph-canvas 上的 CSS transition 逐帧插值，
// 跨帧重测正是 T298 修复要的「感知祖先缩放」，同帧内祖先变换恒定可安全复用。
const _graphCompositeScaleCache = { valid: false, zoom: 0, value: 1 };
let _graphCompositeScaleRafPending = false;
function _graphCompositeScale(innerRect) {
  const zoom = graphView.zoom || 1;
  if (!graphInner) return zoom;
  const cache = _graphCompositeScaleCache;
  if (!cache.valid || cache.zoom !== zoom) {
    const layoutW = graphInner.offsetWidth;
    if (!layoutW) return zoom; // display:none 等取不到布局宽：不落缓存，退回 zoom
    const rectW = (innerRect || graphInner.getBoundingClientRect()).width;
    const ratio = rectW / layoutW;
    cache.zoom = zoom;
    cache.value = Number.isFinite(ratio) && ratio > 0 ? ratio : zoom;
    cache.valid = true;
    if (!_graphCompositeScaleRafPending) {
      _graphCompositeScaleRafPending = true;
      requestAnimationFrame(() => { _graphCompositeScaleRafPending = false; cache.valid = false; });
    }
  }
  return cache.value;
}

function _clientToGraphLocal(clientX, clientY) {
  if (!graphInner) return { x: 0, y: 0 };
  const rect = graphInner.getBoundingClientRect();
  const zoom = _graphCompositeScale(rect);
  return {
    x: (clientX - rect.left) / zoom,
    y: (clientY - rect.top) / zoom,
  };
}

function _portAnchor(node, portEl, isOutput, innerRect) {
  if (portEl && graphInner) {
    const rect = portEl.getBoundingClientRect();
    // innerRect 由调用方一次读取传入（一帧一次布局读），不再每条边重复读
    const box = innerRect || graphInner.getBoundingClientRect();
    if ((rect.width > 0 || rect.height > 0) && (box.width > 0 || box.height > 0)) {
      const zoom = _graphCompositeScale(box);
      return {
        x: (rect.left + rect.width / 2 - box.left) / zoom,
        y: (rect.top + rect.height / 2 - box.top) / zoom,
      };
    }
  }
  const halfW = (node.w || 120) / 2;
  return {
    x: node.x + (isOutput ? halfW : -halfW),
    y: node.y,
  };
}

// 边路径 d 属性的唯一拼装（全量重建与拖拽快速路径共用，保证形状一致）
function _edgePathD(p1, p2, cp) {
  return 'M' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1)
    + ' C' + cp.c1x.toFixed(1) + ' ' + cp.c1y.toFixed(1)
    + ', ' + cp.c2x.toFixed(1) + ' ' + cp.c2y.toFixed(1)
    + ', ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
}

function _linkDragPathHtml(innerRect) {
  const drag = graphView.linkDrag;
  if (!drag || drag.currentX == null) return '';
  const sourceNode = graphView.nodeById[drag.nodeId];
  if (!sourceNode) return '';
  const sourceEl = _graphPortEl(drag.nodeId, drag.portId);
  const p1 = _portAnchor(sourceNode, sourceEl, drag.mode !== 'input', innerRect);
  const p2 = { x: drag.currentX, y: drag.currentY };
  const offset = Math.max(50, Math.min(180, Math.abs(p2.x - p1.x) * 0.45));
  const d = 'M' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1)
    + ' C' + (p1.x + offset).toFixed(1) + ' ' + p1.y.toFixed(1)
    + ', ' + (p2.x - offset).toFixed(1) + ' ' + p2.y.toFixed(1)
    + ', ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
  return '<path d="' + d + '" class="graph-edge graph-link-drag"></path>';
}

// 联系线控制点求解：优先用户自定义 curve（相对端点的偏移），否则默认横向贝塞尔
function _linkEdgeControlPoints(p1, p2, edge) {
  const curve = edge && edge.curve;
  if (curve && curve.shape === 'straight') {
    return {
      c1x: p1.x + (p2.x - p1.x) / 3,
      c1y: p1.y + (p2.y - p1.y) / 3,
      c2x: p1.x + (p2.x - p1.x) * 2 / 3,
      c2y: p1.y + (p2.y - p1.y) * 2 / 3,
    };
  }
  if (curve && Number.isFinite(curve.dx1) && Number.isFinite(curve.dy1)
    && Number.isFinite(curve.dx2) && Number.isFinite(curve.dy2)) {
    return {
      c1x: p1.x + curve.dx1,
      c1y: p1.y + curve.dy1,
      c2x: p2.x + curve.dx2,
      c2y: p2.y + curve.dy2,
    };
  }
  const o = Math.max(50, Math.min(180, Math.abs(p2.x - p1.x) * 0.45));
  return { c1x: p1.x + o, c1y: p1.y, c2x: p2.x - o, c2y: p2.y };
}

function _linkDefaultCurveOffsets(p1, p2) {
  const o = Math.max(50, Math.min(180, Math.abs(p2.x - p1.x) * 0.45));
  return { dx1: o, dy1: 0, dx2: -o, dy2: 0 };
}

function _redrawEdges() {
  if (!graphEdgeLayer) return;
  // 布局读一次（graphInner 的 rect），整批边共用——不再每条边读两次
  const innerRect = graphInner ? graphInner.getBoundingClientRect() : null;
  const defs = '<defs><marker id="graph-link-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="graph-edge-link-arrow"></path></marker></defs>';
  const html = graphView.edges.map(edge => {
    const a = graphView.nodeById[edge.from];
    const b = graphView.nodeById[edge.to];
    if (!a || !b) return '';
    const sourceEl = _graphPortEl(edge.from, edge.fromPort);
    const targetEl = _graphPortEl(edge.to, edge.toPort);
    const p1 = _portAnchor(a, sourceEl, true, innerRect);
    const p2 = _portAnchor(b, targetEl, false, innerRect);
    const cp = _linkEdgeControlPoints(p1, p2, edge);
    const d = _edgePathD(p1, p2, cp);
    const isLink = !!edge.link;
    const cls = 'graph-edge' + (edge.custom ? ' graph-edge-custom' : '') + (isLink ? ' graph-edge-link' : '')
      + (isLink && graphView.edgeCurveEditKey === _edgeKey(edge) ? ' graph-edge-editing' : '');
    const arrow = isLink ? String(edge.arrow || 'right') : '';
    let markerStart = '';
    let markerEnd = '';
    if (isLink) {
      if (arrow === 'left' || arrow === 'both') markerStart = ' marker-start="url(#graph-link-arrow)"';
      if (arrow === 'right' || arrow === 'both') markerEnd = ' marker-end="url(#graph-link-arrow)"';
    }
    // 联系线的宽透明命中路径：细线难点，加一条便于点选/双击
    const hitHtml = isLink
      ? '<path class="graph-edge-hit" pointer-events="stroke" d="' + d + '"></path>'
      : '';
    let handlesHtml = '';
    if (isLink && graphView.edgeCurveEditKey === _edgeKey(edge)) {
      handlesHtml = '<line class="graph-edge-guide" x1="' + p1.x.toFixed(1) + '" y1="' + p1.y.toFixed(1) + '" x2="' + cp.c1x.toFixed(1) + '" y2="' + cp.c1y.toFixed(1) + '"></line>'
        + '<line class="graph-edge-guide" x1="' + p2.x.toFixed(1) + '" y1="' + p2.y.toFixed(1) + '" x2="' + cp.c2x.toFixed(1) + '" y2="' + cp.c2y.toFixed(1) + '"></line>'
        // 每个手柄配一个更大的隐形命中圆，缩放后也容易抓到
        + '<circle class="graph-curve-knob-hit" data-edge-key="' + _edgeKey(edge) + '" data-handle="c1" cx="' + cp.c1x.toFixed(1) + '" cy="' + cp.c1y.toFixed(1) + '" r="16" pointer-events="all"></circle>'
        + '<circle class="graph-curve-knob-hit" data-edge-key="' + _edgeKey(edge) + '" data-handle="c2" cx="' + cp.c2x.toFixed(1) + '" cy="' + cp.c2y.toFixed(1) + '" r="16" pointer-events="all"></circle>'
        + '<circle class="graph-edge-handle" data-edge-key="' + _edgeKey(edge) + '" data-handle="c1" cx="' + cp.c1x.toFixed(1) + '" cy="' + cp.c1y.toFixed(1) + '" r="9"></circle>'
        + '<circle class="graph-edge-handle" data-edge-key="' + _edgeKey(edge) + '" data-handle="c2" cx="' + cp.c2x.toFixed(1) + '" cy="' + cp.c2y.toFixed(1) + '" r="9"></circle>';
    }
    const label = (edge.relation || edge.label || '').toString().trim();
    let labelHtml = '';
    if (isLink && label) {
      const c1 = { x: cp.c1x, y: cp.c1y };
      const c2 = { x: cp.c2x, y: cp.c2y };
      const mx = (p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8;
      const my = (p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8;
      const textW = Array.from(label).length * 12 + 16;
      labelHtml = '<g class="graph-edge-link-label-group" data-edge-key="' + _edgeKey(edge) + '">'
        + '<rect class="graph-edge-link-bg" x="' + (mx - textW / 2).toFixed(1) + '" y="' + (my - 15.5).toFixed(1) + '" width="' + textW.toFixed(1) + '" height="17" rx="8.5"></rect>'
        + '<text class="graph-edge-label graph-edge-link-label" x="' + mx.toFixed(1) + '" y="' + (my - 2.5).toFixed(1) + '" text-anchor="middle" data-edge-key="' + escapeHtml(_edgeKey(edge)) + '">' + escapeHtml(label) + '</text>'
        + '</g>';
    }
    const hintHtml = label && !isLink
      ? '<title>' + escapeHtml(label) + '</title>'
      : '';
    return '<g class="' + cls + '" data-edge-key="' + escapeHtml(_edgeKey(edge)) + '" title="双击删除连线">'
      + hitHtml
      + '<path d="' + d + '"' + markerStart + markerEnd + '></path>'
      + labelHtml
      + handlesHtml
      + hintHtml
      + '</g>';
  }).join('');
  graphEdgeLayer.innerHTML = defs + html + _linkDragPathHtml(innerRect);
  // 全量重建后旧边元素全部失效：清边缓存与联系线拖拽路径缓存
  const cache = _graphElCache();
  if (cache) cache.edges.clear();
  _linkDragPathEl = null;
  // 这层是按「此刻的边表」铺的：签名留在层元素上，增量刷新前先对一次（见 _edgeLayerSigOk）
  try { graphEdgeLayer.setAttribute('data-edge-sig', _edgeTableSig()); } catch (e) {}
}

// ===== 边的增量刷新与整层重建之间的仲裁（2026-10-16）=====
// `_refreshEdgeGeometry` 只改已有 <path> 的 d，不校结构：边表变了（新边/删边/换层/换画布）
// 它照样「改完就返回 true」，缺的边不会自己长出来。所以给它配一道签名闸：
// 整层重建时把当时的边表签名写在层元素上，增量前比对，对不上就退回 `_redrawEdges()`。
// 用元素属性而不是模块变量：全量重建会换掉整个 <svg>，新元素天然没有签名＝自动失效。
function _edgeTableSig() {
  return (graphView.edges || []).map(_edgeKey).join('|');
}

function _edgeLayerSigOk() {
  if (!graphEdgeLayer) return false;
  try { return graphEdgeLayer.getAttribute('data-edge-sig') === _edgeTableSig(); } catch (e) { return false; }
}

// ===== 拖拽快速路径：只改被涉及边的 d/标签位置，不重建 SVG 子树 =====
// 返回 false 表示结构不在缓存里（新边/未渲染/曲线编辑中），调用方退回 _redrawEdges 全量。

let _linkDragPathEl = null;

function _refreshLinkDragPath() {
  const drag = graphView.linkDrag;
  if (!drag || drag.currentX == null || !graphEdgeLayer) return false;
  if (!_linkDragPathEl || !_linkDragPathEl.isConnected) {
    _linkDragPathEl = graphEdgeLayer.querySelector('.graph-link-drag');
    if (!_linkDragPathEl) return false;
  }
  const sourceNode = graphView.nodeById[drag.nodeId];
  if (!sourceNode) return false;
  const innerRect = graphInner ? graphInner.getBoundingClientRect() : null;
  const p1 = _portAnchor(sourceNode, _graphPortEl(drag.nodeId, drag.portId), drag.mode !== 'input', innerRect);
  const p2 = { x: drag.currentX, y: drag.currentY };
  const offset = Math.max(50, Math.min(180, Math.abs(p2.x - p1.x) * 0.45));
  _linkDragPathEl.setAttribute('d', 'M' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1)
    + ' C' + (p1.x + offset).toFixed(1) + ' ' + p1.y.toFixed(1)
    + ', ' + (p2.x - offset).toFixed(1) + ' ' + p2.y.toFixed(1)
    + ', ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1));
  return true;
}

function _edgesTouchingNodeIds(ids) {
  const set = ids instanceof Set ? ids : new Set(ids);
  return graphView.edges
    .filter(edge => set.has(edge.from) || set.has(edge.to))
    .map(edge => _edgeKey(edge));
}

// 起拖快照：一次性量好受影响边两端端口的本地偏移（被拖卡）或固定图坐标（静止邻居），
// 拖拽每帧直接复用，彻底跳过写 transform 后的 getBoundingClientRect() 同步回流。
// 屏外量不到端口（content-visibility 跳过等）记为 fallback，不缓存假值；松手后整体作废。
function _captureDragAnchorCache(moveIds) {
  const idSet = moveIds instanceof Set ? moveIds : new Set(moveIds || []);
  const edgeKeys = _edgesTouchingNodeIds(idSet);
  const edgeKeySet = new Set(edgeKeys);
  const portCache = new Map();
  const edgesSig = _edgeTableSig();
  if (!graphInner || !edgeKeys.length) {
    return { moveIds: idSet, edgeKeys: edgeKeys, edgesSig: edgesSig, portCache: portCache };
  }
  const innerRect = typeof graphInner.getBoundingClientRect === 'function'
    ? graphInner.getBoundingClientRect()
    : null;
  const innerOk = !!(innerRect && (innerRect.width > 0 || innerRect.height > 0));
  const zoom = innerOk ? _graphCompositeScale(innerRect) : (graphView.zoom || 1);

  const recordPort = (node, nodeId, portId, isOutput) => {
    const pKey = nodeId + '::' + (portId || '') + '::' + (isOutput ? '1' : '0');
    if (portCache.has(pKey)) return;
    const portEl = _graphPortEl(nodeId, portId);
    if (portEl && innerOk && typeof portEl.getBoundingClientRect === 'function') {
      const rect = portEl.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        const ax = (rect.left + rect.width / 2 - innerRect.left) / zoom;
        const ay = (rect.top + rect.height / 2 - innerRect.top) / zoom;
        if (idSet.has(nodeId)) {
          portCache.set(pKey, { moved: true, dx: ax - node.x, dy: ay - node.y, el: portEl });
        } else {
          portCache.set(pKey, { moved: false, x: ax, y: ay, el: portEl });
        }
        return;
      }
    }
    portCache.set(pKey, { fallback: true });
  };

  for (const edge of graphView.edges) {
    if (!edgeKeySet.has(_edgeKey(edge))) continue;
    const a = graphView.nodeById[edge.from];
    const b = graphView.nodeById[edge.to];
    if (!a || !b) continue;
    recordPort(a, edge.from, edge.fromPort, true);
    recordPort(b, edge.to, edge.toPort, false);
  }
  return { moveIds: idSet, edgeKeys: edgeKeys, edgesSig: edgesSig, portCache: portCache };
}

function _refreshEdgeGeometry(edgeKeys, dragAnchorCache) {
  if (!graphEdgeLayer || !graphInner) return false;
  const cache = _graphElCache();
  if (!cache) return false;
  const keySet = new Set(edgeKeys);
  if (!keySet.size) return true;
  // 曲线编辑手柄也依赖端点坐标，走全量保证 guides/knobs 一起更新
  if (graphView.edgeCurveEditKey && keySet.has(graphView.edgeCurveEditKey)) return false;
  // 边表在起拖快照之后变过（增/删边）：缓存里的 edgeKeys 也过期了，作废缓存并退回整层重建，
  // 下一帧起走实时增量路径（新边也能跟着拖）
  if (dragAnchorCache && dragAnchorCache.edgesSig && dragAnchorCache.edgesSig !== _edgeTableSig()) {
    _invalidateDragPerfCache();
    return false;
  }
  const portCache = dragAnchorCache && dragAnchorCache.portCache ? dragAnchorCache.portCache : null;
  // 拖拽期若所有端口命中起拖缓存，完全跳过 graphInner.getBoundingClientRect()，避免写 transform 后强制回流
  let innerRect = portCache ? null : graphInner.getBoundingClientRect();
  const resolveAnchor = (node, nodeId, portId, isOutput) => {
    if (portCache) {
      const pKey = nodeId + '::' + (portId || '') + '::' + (isOutput ? '1' : '0');
      const hit = portCache.get(pKey);
      if (hit) {
        if (hit.fallback) {
          const halfW = (node.w || 120) / 2;
          return { x: node.x + (isOutput ? halfW : -halfW), y: node.y };
        }
        if (hit.el && hit.el.isConnected === false) {
          portCache.delete(pKey);
        } else {
          return hit.moved
            ? { x: node.x + hit.dx, y: node.y + hit.dy }
            : { x: hit.x, y: hit.y };
        }
      }
    }
    if (!innerRect) innerRect = graphInner.getBoundingClientRect();
    return _portAnchor(node, _graphPortEl(nodeId, portId), isOutput, innerRect);
  };
  // 读写分离：先集中读取端口几何，再统一写入 SVG 属性，避免拖拽期读写交错触发强制重排
  const updates = [];
  for (const edge of graphView.edges) {
    const key = _edgeKey(edge);
    if (!keySet.has(key)) continue;
    const a = graphView.nodeById[edge.from];
    const b = graphView.nodeById[edge.to];
    if (!a || !b) continue;
    let entry = cache.edges.get(key);
    if (!entry || !entry.g || !entry.g.isConnected) {
      const g = graphEdgeLayer.querySelector('[data-edge-key="' + CSS.escape(key) + '"]');
      if (!g) return false;
      entry = {
        g,
        path: g.querySelector('path:not(.graph-edge-hit)'),
        hit: g.querySelector('.graph-edge-hit'),
        labelBg: g.querySelector('.graph-edge-link-label-group > .graph-edge-link-bg'),
        labelText: g.querySelector('.graph-edge-link-label-group > text'),
      };
      cache.edges.set(key, entry);
    }
    const p1 = resolveAnchor(a, edge.from, edge.fromPort, true);
    const p2 = resolveAnchor(b, edge.to, edge.toPort, false);
    const cp = _linkEdgeControlPoints(p1, p2, edge);
    const d = _edgePathD(p1, p2, cp);
    let labelGeom = null;
    if (entry.labelBg && entry.labelText) {
      const label = (edge.relation || edge.label || '').toString().trim();
      const mx = (p1.x + 3 * cp.c1x + 3 * cp.c2x + p2.x) / 8;
      const my = (p1.y + 3 * cp.c1y + 3 * cp.c2y + p2.y) / 8;
      const textW = Array.from(label).length * 12 + 16;
      labelGeom = { bgX: (mx - textW / 2).toFixed(1), bgY: (my - 15.5).toFixed(1), tx: mx.toFixed(1), ty: (my - 2.5).toFixed(1) };
    }
    updates.push({ entry, d, labelGeom });
  }
  for (const u of updates) {
    if (u.entry.path) u.entry.path.setAttribute('d', u.d);
    if (u.entry.hit) u.entry.hit.setAttribute('d', u.d);
    if (u.labelGeom) {
      u.entry.labelBg.setAttribute('x', u.labelGeom.bgX);
      u.entry.labelBg.setAttribute('y', u.labelGeom.bgY);
      u.entry.labelText.setAttribute('x', u.labelGeom.tx);
      u.entry.labelText.setAttribute('y', u.labelGeom.ty);
    }
  }
  return true;
}

// 高倍缩放降级阈值：超过后图层纹理面积随 zoom 平方膨胀，重型特效（边光晕/节点投影/过渡）
// 极易耗尽显存，产生灰白瓦片伪影与卡顿。此时画布挂 .graph-heavy-zoom，由 CSS 关闭重型特效。
const GRAPH_HEAVY_ZOOM_THRESHOLD = 2.2;
// 释放线低于触发线构成滞回带（缩放闪烁修复，2026-11-21）：挂上后缩回到 2.2 以下不立刻摘，
// 要退到 2.0 以下才摘——快速来回缩放在 2.2 附近抖动时不再每跨一次就把特效整组拆装一遍
// （探针 debug_zoom_flicker.mjs 修前实测：3.8s 手势翻转 10 次＝每 0.4s 一次全场景重光栅）。
const GRAPH_HEAVY_ZOOM_RELEASE = 2.0;
// 滚轮缩放「手势静默窗」：每个 wheel 事件刷新 deadline（graph-events.js），窗内
// _syncGraphHeavyClasses 强制挂 heavy-zoom（特效整组挂起＝缩放帧只做 transform 合成，
// 不再付整层滤镜重光栅）；静默超窗后由 events 侧定时器按当前 zoom 复原一次。滞回带
// 保证「手势结束时恰好停在 2.2 附近」也不会来回抖：挂上要退到 2.0 才摘。
// 强制挂起另设 GRAPH_ZOOM_GESTURE_MIN_TICKS 起量门槛：孤立的一两格滚轮（高频操作）
// 不付「投影闪一下」的代价，持续手势到第 3 格起才整组挂起——闪烁风暴本就只属于
// 持续快速手势，起点晚两格没有观感损失。
const GRAPH_ZOOM_GESTURE_IDLE_MS = 180;
const GRAPH_ZOOM_GESTURE_MIN_TICKS = 3;

// 节点数降级阈值（509，2026-11-19）：卡片磨砂 backdrop-filter＋box-shadow 在平移每帧重算，
// 合成代价随节点数线性涨——真机量测（隔离实例＋逐帧改 pan）帧间隔中位数 10 节点 16.6ms、
// 80 节点 30.6ms（7/43 帧超 33ms＝肉眼高频抖动），全关特效回 19.9ms。达到阈值挂
// .graph-heavy-nodes，由 CSS 关磨砂＋投影（观感口径同 node-blur-lite 慢机降级，styles.css）。
// 60＝按实测斜率（约 0.2ms/节点）插值中位数约 27ms，比实测已翻车的 80 留一档余量，
// 常规中小画布（≤30 节点，插值 ≤22ms）够不着、不误伤。
const GRAPH_HEAVY_NODES_THRESHOLD = 60;

// heavy-zoom / heavy-nodes 两个降级类的统一落点：pan/zoom 每帧（_applyGraphTransform）与
// 渲染尾部（_patchGraphStreaming）都调——zoom 只在 pan/zoom 时变，节点数只在渲染时变，
// 两处都调才不会出现「加了节点不降级 / 删了节点不恢复」的滞后。classList.toggle 带 force
// 在状态不变时不动 DOM，每帧调用无副作用。
// heavy-zoom 三段语义（2026-11-21 缩放闪烁修复）：①手势窗内（graphView.zoomGestureUntil
// 未过期且窗内累计 tick 数达门槛）强制挂上——手势期只做合成不做特效重光栅；②窗外的
// 挂/摘走滞回带：没挂时 >2.2 才挂，挂着时退到 <2.0 才摘；③手势窗结束由 events 侧
// 定时器回灌本函数完成复原。
function _syncGraphHeavyClasses(zoom) {
  if (typeof graphCanvas === 'undefined' || !graphCanvas) return;
  const heavyNodes = (graphView.nodes || []).length >= GRAPH_HEAVY_NODES_THRESHOLD;
  const gestureLive = typeof graphView.zoomGestureUntil === 'number'
    && performance.now() < graphView.zoomGestureUntil
    && (graphView.zoomGestureTicks || 0) >= GRAPH_ZOOM_GESTURE_MIN_TICKS;
  const z = zoom || 1;
  const cur = graphCanvas.classList.contains('graph-heavy-zoom');
  const heavyZoom = gestureLive
    || (cur ? z > GRAPH_HEAVY_ZOOM_RELEASE : z > GRAPH_HEAVY_ZOOM_THRESHOLD);
  graphCanvas.classList.toggle('graph-heavy-zoom', heavyZoom);
  graphCanvas.classList.toggle('graph-heavy-nodes', heavyNodes);
}

function _applyGraphTransform() {
  if (!graphInner) return;
  const state = _graphState();
  // T259：容器残留 scrollTop/scrollLeft（浏览器把焦点元素自动滚进视口的副作用）会把
  // 世界坐标→屏幕映射整体带偏。T39 原先只在 fitGraph 一条路归零，工作流收尾焦点、
  // Φ 预览等其余写 pan/zoom 的路径同样踩——归零收进本公共入口，所有路径统一免疫。
  // T380：改非零才写——本函数每次 pan/zoom 落帧都进，无条件赋值会把「写 scroll 属性」
  // 也变成每帧动作参与布局脏化；读一次已为零则跳过写。
  if (typeof graphCanvas !== 'undefined' && graphCanvas) {
    if (graphCanvas.scrollTop) graphCanvas.scrollTop = 0;
    if (graphCanvas.scrollLeft) graphCanvas.scrollLeft = 0;
  }
  graphInner.style.transform = 'translate(' + state.pan.x + 'px, ' + state.pan.y + 'px) scale(' + state.zoom + ')';
  graphView.zoom = state.zoom;
  // 工具栏的缩放读数（2026-11-15 方案 B）：所有写 pan/zoom 的路径都必经本函数，
  // 挂在这里＝滚轮/双击/刘海/适应画布自动都有，不用逐个调用点埋同步。
  // 本文件在构建顺序里早于 graph-interact.js，用 typeof 守卫免悬空引用（同 _renderGraphHarnessPreview 惯例）
  if (typeof _syncGraphZoomReadout === 'function') _syncGraphZoomReadout(state.zoom);
  _syncGraphHeavyClasses(state.zoom);
  // 预览渲染已归族至 harness-preview.js（T261 拆分）：主包必有该函数；viewer 子集
  // 不带 Φ、预览数组恒空，typeof 守卫免悬空引用（同 graph.js 对可选跨文件函数的惯例）
  if (graphView.previewNodes.length || graphView.previewEdges.length) {
    if (typeof _renderGraphHarnessPreview === 'function') _renderGraphHarnessPreview();
  }
}

// ===== 流式补丁的节点签名：内容没变的节点整体跳过 =====
// 旧行为每个补丁帧对每个节点都跑一次 _renderNodeHtml（内含完整 renderMarkdown）再逐段
// 字符串比对；流式期间通常只有一个节点在变，其余全是白算。签名覆盖渲染 HTML 会用到的
// 全部输入（节点字段 + 该节点引用的消息正文/分支标签 + 该节点的端口计数）。
// x/y/w/h 故意不进签名：位置由 _updateNodeTransforms 负责、尺寸由 _measureNodes 负责，
// 与旧补丁路径「保留旧几何」的语义一致。签名存在节点对象上，全量重建换新对象自动失效。
function _graphNodeHtmlSig(node, messages, state) {
  const message = node.messageIndex >= 0 ? (messages || [])[node.messageIndex] : null;
  const parts = [
    node.id, node.kind, node.moduleKey, node.messageIndex, node.isRoot, node.isBranch,
    node.minimized, node.hidden, node.manual, node.busy, node.status,
    // HTML 生成等待波浪（_generatingVizNodes 不落在 node.busy 上）：忙态翻转须使补丁签名失效
    (typeof vizHtmlWaveNeeded === 'function' && vizHtmlWaveNeeded(node)) ? 1 : 0,
    node.customWidth, node.customHeight, node.content, node.analysis, node.label, node.items,
    message ? message.content : null,
    message ? message.branchLabel : null,
    state.portCounts ? state.portCounts[node.id] : null,
    state.inputPortCounts ? state.inputPortCounts[node.id] : null,
    state.expandedAnswers ? state.expandedAnswers[node.id] : null,
    // 公式自愈修复字典的版本号（render.js）：字典一变，所有节点 body 缓存整体失效
    // 一轮——芯片被换成交好的公式后，重建不再回放旧芯片（2026-10-12）
    typeof _latexRepairEpoch === 'number' ? _latexRepairEpoch : 0,
  ];
  let sigSrc = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    sigSrc += '\u0001' + (p == null ? '' : (typeof p === 'object' ? JSON.stringify(p) : String(p)));
  }
  return _vizHash(sigSrc);
}

function _patchGraphStreaming(messages, state) {
  if (!graphInner) return;
  const data = _buildGraphData(messages, state);
  const nextIds = new Set(data.nodes.map(n => n.id));
  const oldById = graphView.nodeById || {};

  let removedCount = 0;
  graphInner.querySelectorAll('.graph-node').forEach(el => {
    if (!nextIds.has(el.dataset.nodeId)) {
      el.remove();
      removedCount++;
    }
  });

  const nextNodes = [];
  const nextById = {};
  // T452：本轮补丁**新建**的节点与它们的元素（只给这些挂 c-v，已在 DOM 里的一个都不碰）
  const freshNodes = [];
  const freshElById = new Map();
  const changedIds = [];
  for (const next of data.nodes) {
    const old = oldById[next.id];
    const existingEl = graphInner.querySelector('[data-node-id="' + next.id + '"]');
    if (old && existingEl) {
      const nextSig = _graphNodeHtmlSig(next, messages, state);
      if (old._patchSig === nextSig) {
        nextNodes.push(old);
        continue;
      }
      const oldX = old.x;
      const oldY = old.y;
      const oldW = old.w;
      const oldH = old.h;
      const oldFixedX = old.fixedX;
      const oldFixedY = old.fixedY;
      const oldPinned = old.pinned;
      const oldCustomWidth = old.customWidth;
      const oldCustomHeight = old.customHeight;
      Object.assign(old, next, {
        x: oldX,
        y: oldY,
        w: oldW,
        h: oldH,
        fixedX: oldFixedX,
        fixedY: oldFixedY,
        pinned: oldPinned,
        customWidth: oldCustomWidth,
        customHeight: oldCustomHeight,
      });

      const nextHtml = _renderNodeHtml(old, messages, state);
      const tmp = document.createElement('div');
      tmp.innerHTML = nextHtml;
      const nextEl = tmp.firstElementChild;
      const bodyChanged = (nextEl.querySelector('.graph-node-full-content')?.innerHTML || '')
        !== (existingEl.querySelector('.graph-node-full-content')?.innerHTML || '');
      const labelChanged = (nextEl.querySelector('.graph-node-label')?.innerHTML || '')
        !== (existingEl.querySelector('.graph-node-label')?.innerHTML || '');
      const subChanged = (nextEl.querySelector('.graph-node-sub')?.innerHTML || '')
        !== (existingEl.querySelector('.graph-node-sub')?.innerHTML || '');
      const nextInputHtml = nextEl.querySelector('.graph-input-col')?.outerHTML || '';
      const oldInputHtml = existingEl.querySelector('.graph-input-col')?.outerHTML || '';
      const nextOutputHtml = nextEl.querySelector('.graph-output-col')?.outerHTML || '';
      const oldOutputHtml = existingEl.querySelector('.graph-output-col')?.outerHTML || '';
      const portsChanged = nextInputHtml !== oldInputHtml || nextOutputHtml !== oldOutputHtml;
      if (nextInputHtml !== oldInputHtml) {
        existingEl.querySelector('.graph-input-col')?.remove();
        if (nextInputHtml) existingEl.insertAdjacentHTML('afterbegin', nextInputHtml);
      }
      if (nextOutputHtml !== oldOutputHtml) {
        existingEl.querySelector('.graph-output-col')?.remove();
        if (nextOutputHtml) existingEl.insertAdjacentHTML('beforeend', nextOutputHtml);
      }
      if (portsChanged) {
        const elCache = _graphElCache();
        if (elCache && elCache.ports) {
          // _graphPortEl 的缓存键是 "nodeId:portId"（单冒号），前缀必须同口径
          const prefix = String(old.id) + ':';
          for (const k of Array.from(elCache.ports.keys())) {
            if (k.startsWith(prefix)) elCache.ports.delete(k);
          }
        }
      }
      if (labelChanged) {
        const labelEl = existingEl.querySelector('.graph-node-label');
        const nextLabelEl = nextEl.querySelector('.graph-node-label');
        if (labelEl && nextLabelEl) labelEl.innerHTML = nextLabelEl.innerHTML;
      }
      if (subChanged) {
        const subEl = existingEl.querySelector('.graph-node-sub');
        const nextSubEl = nextEl.querySelector('.graph-node-sub');
        if (subEl && nextSubEl) subEl.innerHTML = nextSubEl.innerHTML;
      }
      if (bodyChanged) {
        const bodyEl = existingEl.querySelector('.graph-node-full-content');
        const nextBodyEl = nextEl.querySelector('.graph-node-full-content');
        if (nextBodyEl) {
          if (bodyEl) bodyEl.innerHTML = nextBodyEl.innerHTML;
          else existingEl.insertAdjacentHTML('beforeend', nextBodyEl.outerHTML);
        } else if (bodyEl) {
          bodyEl.remove();
        }
      }
      const nextBlankContent = nextEl.querySelector('.graph-blank-content');
      const oldBlankContent = existingEl.querySelector('.graph-blank-content');
      if (nextBlankContent && oldBlankContent && nextBlankContent.innerHTML !== oldBlankContent.innerHTML) {
        oldBlankContent.innerHTML = nextBlankContent.innerHTML;
      } else if (nextBlankContent && !oldBlankContent) {
        existingEl.querySelector('.graph-blank-requirement')?.insertAdjacentHTML('beforebegin', nextBlankContent.outerHTML);
      } else if (!nextBlankContent && oldBlankContent) {
        oldBlankContent.remove();
      }
      const nextBlankInput = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (nextEl.querySelector('.graph-blank-input'));
      const oldBlankInput = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (existingEl.querySelector('.graph-blank-input'));
      if (nextBlankInput && oldBlankInput && nextBlankInput.value !== oldBlankInput.value) {
        oldBlankInput.value = nextBlankInput.value;
      }
      if (existingEl.className !== nextEl.className) {
        existingEl.className = nextEl.className;
      }
      old._patchSig = nextSig;
      changedIds.push(old.id);
      nextNodes.push(old);
    } else {
      graphInner.insertAdjacentHTML('beforeend', _renderNodeHtml(next, messages, state));
      // insertAdjacentHTML 追加到容器末尾：刚插进去的那张卡就是最后一个元素（SVG 边层与
      // 列提示浮层都在它前面）。记下来交给尾部统一挂 c-v——此刻它还没进过布局。
      // 认领前核对 id：万一日后模板套了层壳，宁可不挂（少挂无害）也别把 A 的尺寸记到 B 头上。
      const freshEl = graphInner.lastElementChild;
      if (freshEl && freshEl.dataset && freshEl.dataset.nodeId === String(next.id)) {
        freshElById.set(String(next.id), freshEl);
      }
      freshNodes.push(next);
      next._patchSig = _graphNodeHtmlSig(next, messages, state);
      nextNodes.push(next);
    }
  }

  nextNodes.forEach(n => { nextById[n.id] = n; });
  graphView.nodes = nextNodes;
  graphView.nodeById = nextById;
  graphView.defaultEdges = data.edges;
  graphView.edges = _resolveGraphEdges(state, data.edges, nextById);
  const edgeSigOk = _edgeLayerSigOk();
  const structuralChange = freshNodes.length > 0 || removedCount > 0 || !edgeSigOk;
  // 流式内容/端口/边表任何变化都可能改端口位置或拖拽受影响边：拖拽缓存立即作废，
  // 下一帧拖动走实时测量，不会把线画回旧端点（空 tick 不动缓存）
  if (structuralChange || changedIds.length) _invalidateDragPerfCache();
  if (structuralChange) {
    // T452：只给本轮新建的卡挂 c-v，且必须赶在下面 _measureNodes 之前（首帧布局一过，
    // 占位盒就量不到了）。有持久化尺寸的才挂；全新流式卡此刻 sizes 还空着，自然落空。
    if (freshNodes.length) {
      const sizes = (state && state.sizes) || (_graphState() || {}).sizes;
      _mountNodeLazyLayout(_nodeLazyLayoutPairs(freshNodes, freshElById, sizes));
    }
    _measureNodes();
    _updateNodeTransforms();
    _redrawEdges();
    _observeNodeGeometry(); // 流式补丁会新增/替换卡元素，观察目标重挂（见 _observeNodeGeometry 注释）
  } else if (changedIds.length) {
    // 流式增量路径：仅部分既有卡片内容增长且边表未变——只测变卡、只刷变卡 transform 与相连边，
    // 不再每 250ms 对全图 80+ 卡做全量 gBCR 与 SVG 整层重建。
    _measureNodes(changedIds);
    const movedIds = _updateNodeTransforms(changedIds) || [];
    const dirtyIds = movedIds.length ? Array.from(new Set(changedIds.concat(movedIds))) : changedIds;
    if (!_refreshEdgeGeometry(_edgesTouchingNodeIds(dirtyIds))) _redrawEdges();
  }
  _syncGraphHeavyClasses(state && state.zoom); // 509：节点数只在渲染时变（增删/导入/恢复），降级类同步刷新
}


// ---------- 动作总线（backlog 516，2026-11-21）：渲染模板一律 data-act + data-*，事件走容器级委托 ----------
// 背景（红队 P1）：.pmu/备份导入的 id 此前直插 onclick/oninput JS 串上下文，恶意 id（如
// `x');alert(1);//`）点击/输入即执行任意 JS；escapeHtml 救不了 JS 串上下文，所以渲染侧
// 统一改 data-*：id 只进 HTML 属性（经 escapeHtml 防属性 breakout），JS 串里不再出现任何
// 外部数据。导入侧另有字符白名单（utopia.js parseUtopiaSnapshot / ui-backup.js）作纵深，
// 但渲染层是最后防线——旧脏数据、多设备同步水合来的 id 同样打不进来。
// 表按事件类型分：同一 data-act 可登记多事件（draft-box 同时认 input+keydown）；
// _GRAPH_ACT_STOPPROP 复刻原 inline event.stopPropagation() 的那批入口（端口增删/附加口
// 双击改名/素材行按钮/hub 接线）——bus 挂 graphInner（节点容器）先于 canvas 既有委托收到
// 事件，stopPropagation 后 canvas 层（节点选择/edge 双删/空白双击面板）行为与 inline 时代
// 完全一致；未登记的动作一律放行，不影响既有委托逻辑。
var _GRAPH_ACT_TABLE = {
  click: {
    'ver-step': function (el) { graphNodeVersionStep(el.dataset.nodeId, Number(el.dataset.step || 0)); },
    'ver-del': function (el) { graphNodeVersionDelete(el.dataset.nodeId); },
    'wf-run': function (el) { runWorkflowNode(el.dataset.nodeId, el.dataset.force === '1'); },
    'regen-open': function (el) { graphOpenRegenerate(el.dataset.nodeId); },
    'viz-gen': function (el) { generateVizNode(el.dataset.nodeId); },
    'blank-gen': function (el) { generateBlankNode(el.dataset.nodeId, false, null, true); },
    'rel-gen': function (el) { generateRelationNode(el.dataset.nodeId); },
    'blank-del': function (el) { deleteBlankNode(el.dataset.nodeId); },
    'draft-answer': function (el) { draftSocraticAnswer(el.dataset.nodeId); },
    'draft-ai': function (el) { draftAskAi(el.dataset.nodeId); },
    'draft-route': function (el) { draftRouteChanged(el.dataset.nodeId, el.dataset.route, el); },
    'draft-send': function (el) { submitDraftQuestion(el.dataset.nodeId); },
    'draft-close': function (el) { removeDraftNode(el.dataset.nodeId); },
    'port-in-del': function (el) { graphRemoveInputPort(el.dataset.nodeId, Number(el.dataset.portIndex)); },
    'port-in-add': function (el) { graphAddInputPort(el.dataset.nodeId); },
    'port-out-del': function (el) { graphRemoveOutputPort(el.dataset.nodeId, Number(el.dataset.portIndex)); },
    'port-out-add': function (el) { graphAddOutputPort(el.dataset.nodeId); },
    'source-organize': function (el) { openHarnessOrganizeRelations(el.dataset.nodeId); },
    'source-add': function (el) { addSourceTextFromCard(el.dataset.nodeId); },
    'source-item-view': function (el) { openSourceItemModal(el.dataset.nodeId, el.dataset.itemId); },
    'source-item-rename': function (el) { renameSourceItem(el.dataset.nodeId, el.dataset.itemId); },
    'source-item-port': function (el) { graphAddSourceItemPort(el.dataset.nodeId, el.dataset.itemId); },
    'source-item-del': function (el) { deleteSourceItem(el.dataset.nodeId, el.dataset.itemId); },
    'node-minimize': function (el) { graphModuleAction('minimize', el.dataset.nodeId); },
    'node-delete': function (el) { graphModuleAction('delete', el.dataset.nodeId); },
    'custom-del': function (el) { deleteCustomNode(el.dataset.nodeId); },
    'note-edit': function (el) { editHumanNoteNode(el.dataset.nodeId); },
    'mod-edit': function (el) { editModuleNode(el.dataset.nodeId); },
    'custom-edit': function (el) { editCustomNodeContent(el.dataset.nodeId); },
    'eval-accept': function (el) { acceptAiEvalNode(el.dataset.nodeId); },
    'eval-ignore': function (el) { ignoreAiEvalNode(el.dataset.nodeId); },
    'hub-connect': function (el) { quickConnectToHub(el.dataset.nodeId); },
    'act-expand': function (el) { toggleGraphNodeExpand(el.dataset.nodeId); },
    'fs-open': function (el) { openNodeFullscreen(el.dataset.nodeId); },
    'fs-newwin': function (el) { openNodeNewWindow(el.dataset.nodeId); },
    'grp-add': function (el) { const g = el.closest('.graph-group'); if (g) graphAddSelectedToGroup(g.dataset.groupId); },
    'grp-del': function (el) { const g = el.closest('.graph-group'); if (g) graphDeleteGroup(g.dataset.groupId); },
  },
  dblclick: {
    'port-rename': function (el) { graphRenameInputPort(el.dataset.nodeId, Number(el.dataset.portIndex)); },
  },
  input: {
    'blank-req': function (el) { updateBlankNodeRequirements(el.dataset.nodeId, el.value); },
    'draft-box': function (el) { draftInputChanged(el.dataset.nodeId, el.value); },
  },
  change: {
    // 分组名/颜色经容器 data-group-id 寻址（转义过的属性，dataset 读回原值）
    'grp-rename': function (el) { const g = el.closest('.graph-group'); if (g) graphRenameGroup(g.dataset.groupId, el.value); },
    'grp-color': function (el) { const g = el.closest('.graph-group'); if (g) graphSetGroupColor(g.dataset.groupId, el.value); },
    'source-ocr': function (el) { toggleSourceOcr(el.dataset.nodeId, el.checked); },
    'source-file': function (el) { handleSourceNodeFile(el, el.dataset.nodeId); },
    'content-edit': function (el) { updateCustomNodeContent(el.dataset.nodeId, el.value); },
  },
  keydown: {
    // 原 inline `return draftInputKeydown(event, id)`：返回 false 阻止默认（Enter 不换行等）
    'draft-box': function (el, e) { if (draftInputKeydown(e, el.dataset.nodeId) === false) e.preventDefault(); },
  },
  paste: {
    'source-paste': function (el, e) { handleSourcePaste(e, el.dataset.nodeId); },
  },
  drop: {
    'source-drop': function (el, e) { handleSourceNodeDrop(e, el.dataset.nodeId); },
  },
};
var _GRAPH_ACT_STOPPROP = {
  'port-in-del': 1, 'port-in-add': 1, 'port-out-del': 1, 'port-out-add': 1,
  'port-rename': 1, 'hub-connect': 1,
  'source-item-view': 1, 'source-item-rename': 1, 'source-item-port': 1, 'source-item-del': 1,
};

function _graphActBusHandler(e) {
  const t = e.target;
  if (!t || typeof t.closest !== 'function') return;
  const table = _GRAPH_ACT_TABLE[e.type];
  if (!table) return;
  // 沿 data-act 祖先链向上找第一个在当前事件类型登记了的动作。
  // 素材节点 source-drop 容器内部嵌着一批带 data-act 的子控件（source-paste 文本框、
  // source-add 按钮、source-file 选择框、素材行 source-item-* 按钮等）。516 委托改造前
  // ondrop 直接绑在容器 div 上、与落点是谁无关；改成容器委托后若只认最近的 data-act，
  // 拖图片到「粘贴截图」输入框上就命中 source-paste（drop 表没登记）被 return 吞掉，
  // 素材静默不入篮——aka「有时拖进去没反应」。向上遍历让落到任意子控件上都能命中外层
  // source-drop；整条链都没登记才放行给既有委托（如点 checkbox 的 click 不误触发 drop）。
  let el = t.closest('[data-act]');
  let fn = el ? table[el.dataset.act] : null;
  while (el && !fn) {
    const parent = el.parentElement;
    el = parent && typeof parent.closest === 'function' ? parent.closest('[data-act]') : null;
    fn = el ? table[el.dataset.act] : null;
  }
  if (!fn) return; // 该事件类型没有任何祖先登记动作 → 放行给既有委托
  fn(el, e);
  if (_GRAPH_ACT_STOPPROP[el.dataset.act]) e.stopPropagation();
}

// 挂载点在 graph-interact.js renderGraphCanvas 的 graphInner 创建后（每次全量重建换新
// 元素，幂等 guard 挂在元素自身上）；viewer 复用同一 renderGraphCanvas，自动生效。
// ---------- 弹层动作总线（516 同批，2026-11-21）：human-note/模块/笔记本弹层、全屏层、
// 素材文本弹层都动态挂在 body 上，graphInner 总线够不着——走 document 级 data-mact 委托，
// 与画布 data-act 分属两个命名空间，绝不双跑（画布按钮无 data-mact，弹层按钮无 data-act）。
var _GRAPH_MODAL_ACT_TABLE = {
  click: {
    'note-save': function (el) { saveHumanNoteNode(el.dataset.nodeId); },
    'module-save': function (el) { saveModuleNode(el.dataset.nodeId); },
    'custom-save': function (el) { saveCustomNodeContent(el.dataset.nodeId); },
    'fs-edit': function (el) { openNodeFsEdit(el.dataset.nodeId); },
    'fs-newwin': function (el) { openNodeNewWindow(el.dataset.nodeId); },
    'source-ocr-retry': function (el) { retrySourceItemOcr(el.dataset.nodeId, el.dataset.itemId); },
    'source-item-save': function (el) { saveSourceItemText(el.dataset.nodeId, el.dataset.itemId); },
    'source-fulltext': function (el) { toggleSourceItemFulltext(el); },
    'source-fulltext-copy': function () { copySourceItemFulltext(); },
  },
};

function _graphModalActHandler(e) {
  const t = e.target;
  if (!t || typeof t.closest !== 'function') return;
  const el = t.closest('[data-mact]');
  if (!el) return;
  const table = _GRAPH_MODAL_ACT_TABLE[e.type];
  const fn = table ? table[el.dataset.mact] : null;
  if (!fn) return;
  fn(el, e);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', _graphModalActHandler);
}

function _bindGraphActionBus(container) {
  if (!container || container.__graphActBusBound) return;
  // 沙箱 loose 代理没有 addEventListener（README createElement 例外同款）：真实浏览器
  // 里 graphInner 恒有该方法，这里只挡测试沙箱，不掩盖真实缺陷
  if (typeof container.addEventListener !== 'function') return;
  container.__graphActBusBound = true;
  ['click', 'dblclick', 'input', 'change', 'keydown', 'paste', 'drop'].forEach(function (t) {
    container.addEventListener(t, _graphActBusHandler);
  });
}
