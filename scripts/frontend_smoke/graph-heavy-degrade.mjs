// 画布节点数自动降级（509，2026-11-19）：节点多的大画布平移时，卡片磨砂 backdrop-filter＋
// box-shadow 在平移每帧重算，合成代价随节点数线性涨（真机量测帧间隔中位数 10 节点 16.6ms→
// 80 节点 30.6ms＝肉眼高频抖动；全关特效回 19.9ms）。节点数达到 GRAPH_HEAVY_NODES_THRESHOLD
// (60) 挂 .graph-heavy-nodes，CSS 关磨砂＋投影＋过渡（观感口径同 node-blur-lite 慢机降级，
// styles.css）。回归两面：_syncGraphHeavyClasses 行为（阈值两界＋zoom 类互不干扰＋删节点
// 回落＋canvas 缺席守卫）＋接线（pan/zoom 每帧与渲染尾部两处）与降级块/查看器载入静态契约。
// 2026-11-21 缩放闪烁修复追加：heavy-zoom 改三段语义（滚轮手势窗内强制挂起——快速来回
// 缩放不再每跨一次 2.2 就把边层滤镜＋全卡投影拆装一遍，探针 debug_zoom_flicker.mjs 修前
// 实测 3.8s 拆 10 次；窗外挂/摘走滞回带 >2.2 挂 / <2.0 摘；手势结束定时器回灌复原）。
// 行为两面：滞回带两界＋手势窗强制挂（tick 门槛/过期回落）；静态契约：三常量＋events 侧
// deadline 刷新与复原定时器接线。
import { readCss, check, drain, sandbox, vm, fs, readJs } from './_runner.mjs';

export async function run() {
check('509: _syncGraphHeavyClasses——60 挂 heavy-nodes、59 不挂、与 heavy-zoom 互不干扰、删节点回落', () => {
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevNodes = vm.runInContext('graphView.nodes', sandbox);
  try {
    vm.runInContext([
      'var __hcv = { canvas: { classList: (function(){ var s = new Set(); return { toggle: function(n, f){ if (f === undefined) f = !s.has(n); if (f) s.add(n); else s.delete(n); return f; }, contains: function(n){ return s.has(n); } }; })() } };',
      'graphCanvas = __hcv.canvas;',
    ].join('\n'), sandbox);
    const setNodes = (n) => vm.runInContext(
      'graphView.nodes = Array.from({ length: ' + n + ' }, function(_, i){ return { id: "n" + i }; });', sandbox);
    const probe = () => JSON.parse(vm.runInContext(
      'JSON.stringify({ hz: __hcv.canvas.classList.contains("graph-heavy-zoom"), hn: __hcv.canvas.classList.contains("graph-heavy-nodes") })', sandbox));

    setNodes(60);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    let r = probe();
    if (!r.hn || r.hz) throw new Error('60 节点（达阈值）应只挂 heavy-nodes：' + JSON.stringify(r));

    setNodes(59);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    r = probe();
    if (r.hn || r.hz) throw new Error('59 节点应两类都不挂：' + JSON.stringify(r));

    setNodes(10);
    vm.runInContext('_syncGraphHeavyClasses(2.3);', sandbox);
    r = probe();
    if (!r.hz || r.hn) throw new Error('zoom 2.3 + 10 节点应只挂 heavy-zoom：' + JSON.stringify(r));

    setNodes(60);
    vm.runInContext('_syncGraphHeavyClasses(2.3);', sandbox);
    r = probe();
    if (!r.hz || !r.hn) throw new Error('zoom 2.3 + 60 节点应两类都挂：' + JSON.stringify(r));

    setNodes(30);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    r = probe();
    if (r.hn || r.hz) throw new Error('缩回 30 节点 + zoom 1 应两类都摘（删节点回落）：' + JSON.stringify(r));

    // graphCanvas 缺席（画布未初始化的调用时机）不得抛
    vm.runInContext('graphCanvas = null; _syncGraphHeavyClasses(2.5);', sandbox);
    return true;
  } finally {
    vm.runInContext('graphCanvas = __hvPrevCanvas; graphView.nodes = __hvPrevNodes;', Object.assign(sandbox, {
      __hvPrevCanvas: prevCanvas,
      __hvPrevNodes: prevNodes,
    }));
  }
});

check('闪烁修复: heavy-zoom 滞回带——挂着时 2.1 不摘、退到 1.9 才摘；未挂时 2.05 不挂、2.3 才挂', () => {
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevNodes = vm.runInContext('graphView.nodes', sandbox);
  const prevUntil = vm.runInContext('graphView.zoomGestureUntil', sandbox);
  const prevTicks = vm.runInContext('graphView.zoomGestureTicks', sandbox);
  try {
    vm.runInContext([
      'var __hcv3 = { canvas: { classList: (function(){ var s = new Set(); return { toggle: function(n, f){ if (f === undefined) f = !s.has(n); if (f) s.add(n); else s.delete(n); return f; }, contains: function(n){ return s.has(n); } }; })() } };',
      'graphCanvas = __hcv3.canvas;',
      'graphView.nodes = [{ id: "n0" }];',
      'graphView.zoomGestureUntil = 0; graphView.zoomGestureTicks = 0;',
    ].join('\n'), sandbox);
    const hz = () => vm.runInContext('__hcv3.canvas.classList.contains("graph-heavy-zoom")', sandbox);

    vm.runInContext('_syncGraphHeavyClasses(2.3);', sandbox);
    if (!hz()) throw new Error('未挂态 zoom 2.3（>2.2 触发线）应挂 heavy-zoom');
    vm.runInContext('_syncGraphHeavyClasses(2.1);', sandbox);
    if (!hz()) throw new Error('挂着态 zoom 2.1（滞回带内）必须保持挂起——修前口径这里就摘了＝抖动源');
    vm.runInContext('_syncGraphHeavyClasses(1.9);', sandbox);
    if (hz()) throw new Error('挂着态 zoom 1.9（<2.0 释放线）应摘下');
    vm.runInContext('_syncGraphHeavyClasses(2.05);', sandbox);
    if (hz()) throw new Error('未挂态 zoom 2.05（滞回带内、未过触发线）不得挂起');
    vm.runInContext('_syncGraphHeavyClasses(2.21);', sandbox);
    if (!hz()) throw new Error('未挂态 zoom 2.21（恰好过触发线）应挂上');
    return true;
  } finally {
    vm.runInContext('graphCanvas = __hvPrevCanvas3; graphView.nodes = __hvPrevNodes3; graphView.zoomGestureUntil = __hvPrevUntil3; graphView.zoomGestureTicks = __hvPrevTicks3;', Object.assign(sandbox, {
      __hvPrevCanvas3: prevCanvas,
      __hvPrevNodes3: prevNodes,
      __hvPrevUntil3: prevUntil,
      __hvPrevTicks3: prevTicks,
    }));
  }
});

check('闪烁修复: 手势窗——窗内 tick≥3 强制挂（zoom 1 也挂）、<3 不挂、过期后按滞回落界', () => {
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevNodes = vm.runInContext('graphView.nodes', sandbox);
  const prevUntil = vm.runInContext('graphView.zoomGestureUntil', sandbox);
  const prevTicks = vm.runInContext('graphView.zoomGestureTicks', sandbox);
  try {
    vm.runInContext([
      'var __hcv4 = { canvas: { classList: (function(){ var s = new Set(); return { toggle: function(n, f){ if (f === undefined) f = !s.has(n); if (f) s.add(n); else s.delete(n); return f; }, contains: function(n){ return s.has(n); } }; })() } };',
      'graphCanvas = __hcv4.canvas;',
      'graphView.nodes = [{ id: "n0" }];',
      'graphView.zoomGestureUntil = 0; graphView.zoomGestureTicks = 0;',
    ].join('\n'), sandbox);
    const hz = () => vm.runInContext('__hcv4.canvas.classList.contains("graph-heavy-zoom")', sandbox);
    const arm = (ticks) => vm.runInContext(
      'graphView.zoomGestureUntil = performance.now() + 180; graphView.zoomGestureTicks = ' + ticks + ';', sandbox);

    arm(3);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    if (!hz()) throw new Error('手势窗内 tick≥3 应强制挂 heavy-zoom（zoom 1 也挂）');
    arm(2);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    if (hz()) throw new Error('窗内 tick<3（孤立滚轮）不得强制挂起');
    vm.runInContext('graphView.zoomGestureUntil = performance.now() - 1; graphView.zoomGestureTicks = 5;', sandbox);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    if (hz()) throw new Error('手势窗过期后须按滞回落界摘除');
    arm(3);
    vm.runInContext('_syncGraphHeavyClasses(1);', sandbox);
    if (!hz()) throw new Error('重新武装窗内应再次强制挂上');
    vm.runInContext('graphView.zoomGestureUntil = performance.now() - 1;', sandbox);
    vm.runInContext('_syncGraphHeavyClasses(2.1);', sandbox);
    if (!hz()) throw new Error('过期后挂着态 zoom 2.1 应滞回保持（退到 2.0 才摘）');
    return true;
  } finally {
    vm.runInContext('graphCanvas = __hvPrevCanvas4; graphView.nodes = __hvPrevNodes4; graphView.zoomGestureUntil = __hvPrevUntil4; graphView.zoomGestureTicks = __hvPrevTicks4;', Object.assign(sandbox, {
      __hvPrevCanvas4: prevCanvas,
      __hvPrevNodes4: prevNodes,
      __hvPrevUntil4: prevUntil,
      __hvPrevTicks4: prevTicks,
    }));
  }
});

check('509: _applyGraphTransform 接线——state.zoom 与节点数共同驱动两类（pan/zoom 每帧路径）', () => {
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevInner = vm.runInContext('graphInner', sandbox);
  const prevState = vm.runInContext('_graphState', sandbox);
  const prevNodes = vm.runInContext('graphView.nodes', sandbox);
  try {
    vm.runInContext([
      'var __hcv2 = { canvas: { classList: (function(){ var s = new Set(); return { toggle: function(n, f){ if (f === undefined) f = !s.has(n); if (f) s.add(n); else s.delete(n); return f; }, contains: function(n){ return s.has(n); } }; })(), scrollTop: 0, scrollLeft: 0 } };',
      'graphCanvas = __hcv2.canvas;',
      'graphInner = { style: {} };',
      '_graphState = function(){ return { pan: { x: 0, y: 0 }, zoom: 1.5 }; };',
      'graphView.nodes = Array.from({ length: 60 }, function(_, i){ return { id: "n" + i }; });',
      '_applyGraphTransform();',
    ].join('\n'), sandbox);
    const r1 = JSON.parse(vm.runInContext('JSON.stringify({ hz: __hcv2.canvas.classList.contains("graph-heavy-zoom"), hn: __hcv2.canvas.classList.contains("graph-heavy-nodes") })', sandbox));
    if (!r1.hn || r1.hz) throw new Error('zoom 1.5 + 60 节点应只挂 heavy-nodes：' + JSON.stringify(r1));
    vm.runInContext('_graphState = function(){ return { pan: { x: 0, y: 0 }, zoom: 2.5 }; }; _applyGraphTransform();', sandbox);
    const r2 = JSON.parse(vm.runInContext('JSON.stringify({ hz: __hcv2.canvas.classList.contains("graph-heavy-zoom"), hn: __hcv2.canvas.classList.contains("graph-heavy-nodes") })', sandbox));
    if (!r2.hz || !r2.hn) throw new Error('zoom 2.5 + 60 节点应两类都挂：' + JSON.stringify(r2));
    return true;
  } finally {
    vm.runInContext([
      'graphCanvas = __hvPrevCanvas2; graphInner = __hvPrevInner2; _graphState = __hvPrevState2; graphView.nodes = __hvPrevNodes2;',
    ].join('\n'), Object.assign(sandbox, {
      __hvPrevCanvas2: prevCanvas,
      __hvPrevInner2: prevInner,
      __hvPrevState2: prevState,
      __hvPrevNodes2: prevNodes,
    }));
  }
});

check('509: 静态契约——阈值常量/两处接线/降级块三条特效/candy 悬停阴影源序/查看器载入在位', () => {
  const src = readJs('src/static/js/graph-render.js');
  if (!/const GRAPH_HEAVY_NODES_THRESHOLD = 60;/.test(src)) throw new Error('阈值常量缺失或被改值');
  if (!/const GRAPH_HEAVY_ZOOM_RELEASE = 2\.0;/.test(src)) throw new Error('滞回释放线常量缺失或被改值');
  if (!/const GRAPH_ZOOM_GESTURE_IDLE_MS = 180;/.test(src)) throw new Error('手势静默窗常量缺失或被改值');
  if (!/const GRAPH_ZOOM_GESTURE_MIN_TICKS = 3;/.test(src)) throw new Error('手势 tick 门槛常量缺失或被改值');
  if (!src.includes('_syncGraphHeavyClasses(state.zoom);')) throw new Error('_applyGraphTransform 接线缺失');
  if (!src.includes('_syncGraphHeavyClasses(state && state.zoom);')) throw new Error('_patchGraphStreaming 渲染尾部接线缺失');
  const events = fs.readFileSync('src/static/js/graph-events.js', 'utf8');
  if (!events.includes('graphView.zoomGestureUntil = performance.now() + GRAPH_ZOOM_GESTURE_IDLE_MS')) {
    throw new Error('wheel 侧 deadline 刷新缺失（手势窗失效＝闪烁回归）');
  }
  if (!events.includes('graphView.zoomGestureTicks = (graphView.zoomGestureTicks || 0) + 1;')) {
    throw new Error('wheel 侧 tick 计数缺失（tick 门槛失效）');
  }
  if (!events.includes('graphView.zoomGestureUntil = 0;') || !events.includes('graphView.zoomGestureTicks = 0;')) {
    throw new Error('复原定时器不清 deadline/计数＝手势窗永不关闭＝特效永久降级');
  }
  if (!events.includes('_syncGraphHeavyClasses(_graphState().zoom);')) {
    throw new Error('复原定时器未回灌 _syncGraphHeavyClasses（手势结束特效不复原）');
  }
  const css = readCss('src/static/css/graph-override.css');
  const i = css.indexOf('.graph-canvas.graph-heavy-nodes .graph-node {');
  if (i < 0) throw new Error('降级块缺失');
  const block = css.slice(i, css.indexOf('}', i));
  for (const need of ['backdrop-filter: none !important', 'box-shadow: none !important', 'transition: none !important']) {
    if (!block.includes(need)) throw new Error('降级块缺 ' + need);
  }
  // candy 悬停/选中阴影与降级块同特异性 (0,3,0)，靠源序胜出保留悬停反馈——必须排在降级块后面
  const hover = css.indexOf('[data-node-skin="candy"] .graph-node:hover');
  const selected = css.indexOf('[data-node-skin="candy"] .graph-node.selected');
  if (hover < 0 || hover < i) throw new Error('candy hover 规则必须在降级块之后（源序胜出保留悬停反馈）');
  if (selected < 0 || selected < i) throw new Error('candy selected 规则必须在降级块之后（同上）');
  const viewer = fs.readFileSync('scripts/build/build_viewer.mjs', 'utf8');
  if (!viewer.includes("'graph-render.js'")) throw new Error('查看器构建未载 graph-render.js（降级不会进 viewer）');
  return true;
});

check('交互期降级: _begin/_endGraphInteractDegrade 挂/延摘 graph-dragging，连续拖拽取消旧定时器，CSS 规则排在皮肤后且高特异性', () => {
  const prevHadCanvas = vm.runInContext('typeof graphCanvas !== "undefined"', sandbox);
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevActive = vm.runInContext('graphView.interactDegradeActive', sandbox);
  const prevTimer = vm.runInContext('graphView.interactDegradeTimer', sandbox);
  const prevSetTimeout = vm.runInContext('setTimeout', sandbox);
  const prevClearTimeout = vm.runInContext('clearTimeout', sandbox);
  try {
    vm.runInContext([
      'var __idgTimers = new Map(); var __idgSeq = 0;',
      'setTimeout = function(fn, ms){ var id = ++__idgSeq; __idgTimers.set(id, { fn: fn, ms: ms }); return id; };',
      'clearTimeout = function(id){ __idgTimers.delete(id); };',
      'var __idgSet = new Set();',
      'graphCanvas = { classList: { add: function(n){ __idgSet.add(n); }, remove: function(n){ __idgSet.delete(n); }, contains: function(n){ return __idgSet.has(n); } } };',
      'graphView.interactDegradeActive = false; graphView.interactDegradeTimer = 0;',
      '_beginGraphInteractDegrade();',
    ].join('\n'), sandbox);
    if (!vm.runInContext('__idgSet.has("graph-dragging")', sandbox)) {
      throw new Error('_beginGraphInteractDegrade 未挂 graph-dragging');
    }
    vm.runInContext('_endGraphInteractDegrade();', sandbox);
    if (!vm.runInContext('__idgSet.has("graph-dragging")', sandbox)) {
      throw new Error('松手瞬间不应立刻摘除（应走静默窗）');
    }
    if (vm.runInContext('__idgTimers.size', sandbox) !== 1) {
      throw new Error('应挂起 1 个释放定时器');
    }
    // 静默窗内重新开拖：旧定时器应被取消
    vm.runInContext('_beginGraphInteractDegrade();', sandbox);
    if (vm.runInContext('__idgTimers.size', sandbox) !== 0) {
      throw new Error('连续起拖应取消旧释放定时器');
    }
    // 再次松手并触发定时器回调：摘除 graph-dragging
    vm.runInContext('_endGraphInteractDegrade(); Array.from(__idgTimers.values()).forEach(function(t){ t.fn(); });', sandbox);
    if (vm.runInContext('__idgSet.has("graph-dragging")', sandbox)) {
      throw new Error('静默窗到点后未摘除 graph-dragging');
    }
    const css = readCss('src/static/css/graph-override.css');
    const edgeLayerDrag = '.graph-canvas.graph-dragging .graph-edge-layer {';
    const edgeAt = css.indexOf(edgeLayerDrag);
    if (edgeAt < 0 || !/filter:\s*none/.test(css.slice(edgeAt, css.indexOf('}', edgeAt)))) {
      throw new Error('CSS 缺 .graph-canvas.graph-dragging .graph-edge-layer 滤镜关闭规则');
    }
    // 拖拽降级必须排在皮肤规则之后且特异性高于浅色 candy 糖霜 (0,6,0)，
    // 否则后加载的皮肤 box-shadow 会压回去（浅色 candy / module / note 阴影不消失）
    const dragNodeSel = '.graph-canvas.graph-dragging .graph-node.graph-node.graph-node.graph-node.graph-node';
    const dragAt = css.lastIndexOf(dragNodeSel);
    const candyAt = css.lastIndexOf('[data-theme="light"][data-node-skin="candy"] .graph-node:not');
    if (dragAt < 0 || !css.includes(dragNodeSel + '.dragging') || !css.includes(dragNodeSel + '.graph-node-module')) {
      throw new Error('CSS 缺高特异性交互期节点降级规则（需覆盖 dragging/module 变体）');
    }
    if (candyAt >= 0 && dragAt < candyAt) {
      throw new Error('交互期降级规则排在皮肤规则之前，会被皮肤 box-shadow 覆盖');
    }
    // 节点过渡（含 .graph-edge/.graph-edge path）也须一并关闭，且不再推高 !important 额度
    const transAt = css.indexOf(dragNodeSel + '.graph-attr-manual,\n.graph-canvas.graph-dragging .graph-edge');
    if (transAt < 0) throw new Error('CSS 缺交互期节点/边过渡关闭块');
    if (!/transition:\s*none/.test(css.slice(transAt, css.indexOf('}', transAt)))) {
      throw new Error('交互期过渡关闭块不含 transition: none');
    }
    return true;
  } finally {
    vm.runInContext(
      'if (__idgPrevHadCanvas) graphCanvas = __idgPrevCanvas; else { try { delete globalThis.graphCanvas; } catch (e) { graphCanvas = null; } }'
      + ' graphView.interactDegradeActive = __idgPrevActive; graphView.interactDegradeTimer = __idgPrevTimer;'
      + ' setTimeout = __idgPrevST; clearTimeout = __idgPrevCT;'
      + ' try { delete globalThis.__idgTimers; delete globalThis.__idgSeq; delete globalThis.__idgSet; } catch (e) {}',
      Object.assign(sandbox, {
        __idgPrevHadCanvas: prevHadCanvas,
        __idgPrevCanvas: prevCanvas,
        __idgPrevActive: prevActive,
        __idgPrevTimer: prevTimer,
        __idgPrevST: prevSetTimeout,
        __idgPrevCT: prevClearTimeout,
      }));
  }
});

check('交互期降级: pointercancel 走统一取消收尾——清手势状态/缓存/降级类，不做落点动作', () => {
  const prevHadCanvas = vm.runInContext('typeof graphCanvas !== "undefined"', sandbox);
  const prevCanvas = vm.runInContext('typeof graphCanvas !== "undefined" ? graphCanvas : null', sandbox);
  const prevHadInner = vm.runInContext('typeof graphInner !== "undefined"', sandbox);
  const prevInner = vm.runInContext('typeof graphInner !== "undefined" ? graphInner : null', sandbox);
  const prevSetTimeout = vm.runInContext('setTimeout', sandbox);
  const prevClearTimeout = vm.runInContext('clearTimeout', sandbox);
  const prevState = vm.runInContext('JSON.stringify({ pointerId: graphView.pointerId, dragNodeId: graphView.dragNodeId, dragGroupId: graphView.dragGroupId, moved: graphView.moved, panning: graphView.panning, active: graphView.interactDegradeActive, timer: graphView.interactDegradeTimer, paused: graphView.symbolsPausedForDrag, cache: !!graphView.dragPerfCache, link: !!graphView.linkDrag })', sandbox);
  try {
    vm.runInContext([
      'var __cpTimers = new Map(); var __cpSeq = 0;',
      'setTimeout = function(fn, ms){ var id = ++__cpSeq; __cpTimers.set(id, { fn: fn, ms: ms }); return id; };',
      'clearTimeout = function(id){ __cpTimers.delete(id); };',
      'var __cpSet = new Set();',
      'graphCanvas = { classList: { add: function(n){ __cpSet.add(n); }, remove: function(n){ __cpSet.delete(n); }, contains: function(n){ return __cpSet.has(n); } } };',
      'graphInner = null;',
      'graphView.pointerId = 11; graphView.dragNodeId = "n-cancel"; graphView.dragGroupId = null;',
      'graphView.dragStartPositions = {}; graphView.moved = false; graphView.panning = false;',
      'graphView.linkDrag = null; graphView.boxSelect = null; graphView.resizeNodeId = null; graphView.resizeGroupId = null;',
      'graphView.dragPerfCache = { anchorCache: {}, colCache: null };',
      'graphView.symbolsPausedForDrag = true; graphView.interactDegradeActive = false; graphView.interactDegradeTimer = 0;',
      '_beginGraphInteractDegrade();',
      '_cancelPointerDrag({ pointerId: 11 });',
    ].join('\n'), sandbox);
    const snap = JSON.parse(vm.runInContext('JSON.stringify({ pointerId: graphView.pointerId, dragNodeId: graphView.dragNodeId, cache: !!graphView.dragPerfCache, active: graphView.interactDegradeActive, paused: graphView.symbolsPausedForDrag, hasClass: __cpSet.has("graph-dragging"), hasIdleTimer: Array.from(__cpTimers.values()).some(function(t){ return t.ms === 150; }) })', sandbox));
    if (snap.pointerId !== null || snap.dragNodeId !== null || snap.cache !== false || snap.active !== false || snap.paused !== false) {
      throw new Error('pointercancel 后手势状态/降级缓存未清干净：' + JSON.stringify(snap));
    }
    if (!snap.hasClass || !snap.hasIdleTimer) {
      throw new Error('取消后应保留 150ms 静默窗再摘类：' + JSON.stringify(snap));
    }
    vm.runInContext('Array.from(__cpTimers.values()).forEach(function(t){ t.fn(); });', sandbox);
    if (vm.runInContext('__cpSet.has("graph-dragging")', sandbox)) {
      throw new Error('取消静默窗到点后未摘除 graph-dragging');
    }
    return true;
  } finally {
    vm.runInContext(
      'if (__cpHadCanvas) graphCanvas = __cpPrevCanvas; else { try { delete globalThis.graphCanvas; } catch (e) { graphCanvas = null; } }'
      + ' if (__cpHadInner) graphInner = __cpPrevInner; else { try { delete globalThis.graphInner; } catch (e) { graphInner = null; } }'
      + ' setTimeout = __cpPrevST; clearTimeout = __cpPrevCT;'
      + ' var __cpPrevState = JSON.parse(__cpPrevStateJson);'
      + ' graphView.pointerId = __cpPrevState.pointerId; graphView.dragNodeId = __cpPrevState.dragNodeId; graphView.dragGroupId = __cpPrevState.dragGroupId;'
      + ' graphView.moved = __cpPrevState.moved; graphView.panning = __cpPrevState.panning; graphView.interactDegradeActive = __cpPrevState.active;'
      + ' graphView.interactDegradeTimer = __cpPrevState.timer; graphView.symbolsPausedForDrag = __cpPrevState.paused; graphView.linkDrag = __cpPrevState.link ? graphView.linkDrag : null;'
      + ' graphView.dragPerfCache = __cpPrevState.cache ? graphView.dragPerfCache : null;'
      + ' try { delete globalThis.__cpTimers; delete globalThis.__cpSeq; delete globalThis.__cpSet; } catch (e) {}',
      Object.assign(sandbox, {
        __cpHadCanvas: prevHadCanvas,
        __cpPrevCanvas: prevCanvas,
        __cpHadInner: prevHadInner,
        __cpPrevInner: prevInner,
        __cpPrevST: prevSetTimeout,
        __cpPrevCT: prevClearTimeout,
        __cpPrevStateJson: prevState,
      }));
  }
});

await drain();
}
