// Φ 阶段1「先对齐、再动手」（2026-10-19 计划，T253/范围硬闸/复述确认/拆批）：
// 前端半边的渲染与行为契约。后端（scope_node_ids 穿归一化、split_ops_by_scope、
// CONFIRM_MIN_OPS 触发）由 tests/test_harness_stage1_align.py 覆盖，本域只钉前端：
//   ① 复述确认卡：confirmText 未确认 → 只出复述与「就这么改/不对，重说」两钮，
//     不露清单与勾选；confirmed 后恢复常规清单＋三钮
//   ② confirmHarnessPlan/rejectHarnessPlan 行为：确认置位（此刻才画预览）；
//     拒绝置 decision='rejected'（本批从此不可应用）
//   ③ 分段清单：>8 条拆段渲染（段头序号＋应用本段），≤8 条保持类型分组旧路径
//   ④ 已应用段：行标「已应用」无勾选框、段头标已应用、本段按钮消失；
//     _selectedOps/应用全部把 appliedOps 索引剔掉（防二次应用）
// 纯同步域（无 await），不与异步用例混排（2026-10-17 实踩教训）。
import fs from 'node:fs';
import { readCss, check, code, sandbox, vm, withStubs, readJs } from './_runner.mjs';

const runCtx = code => vm.runInContext(code, sandbox, { filename: 'graph-scope-confirm.mjs' });

function _opsEntry(ops, extra) {
  return Object.assign({
    id: 'h_stage1', role: 'assistant', decision: 'pending',
    operations: ops.map((label, i) => ({ op: 'create_node', label: label, content: '正文' + i, reason: 'r' + i })),
  }, extra || {});
}

function _confirmEntry() {
  return {
    id: 'h_confirm', role: 'assistant', decision: 'pending',
    operations: [{ op: 'create_node', label: '新节点', content: 'x', reason: 'r' }],
    confirmText: '我打算把「电磁感应」的公式改成 F=BLv，并新增节点「动生电动势」连到它。',
    confirmReason: 'ops',
    confirmed: false,
  };
}

function _withHistory(entry) {
  runCtx('harnessHistory = [];');
  runCtx('harnessHistory = ' + JSON.stringify([entry]) + ';');
}

export function run() {
  // ① 复述确认卡：未确认只出复述卡
  check('阶段1-1 复述确认卡：未确认时不露清单，只出复述＋「就这么改/不对，重说」', () => {
    const html = sandbox._harnessOpsCardHtml(_confirmEntry(), true);
    if (!html.includes('graph-harness-confirm-card')) throw new Error('缺确认卡容器类');
    if (!html.includes('就这么改') || !html.includes('不对，重说')) throw new Error('缺两钮');
    if (html.includes('type="checkbox"')) throw new Error('未确认就露出勾选框');
    if (html.includes('graphHarnessApplyActions')) throw new Error('未确认就露出应用按钮');
    if (!html.includes('我打算把「电磁感应」')) throw new Error('复述正文未渲染');
    const stale = sandbox._harnessOpsCardHtml(_confirmEntry(), false);
    if (stale.includes('confirmHarnessPlan()')) throw new Error('非当前批次不该挂确认按钮');
    if (!stale.includes('本批等待确认')) throw new Error('非当前批次缺等待确认标注');
    return true;
  });

  check('阶段1-1 确认后恢复常规清单（confirmed 置位即出勾选与三钮）', () => {
    const entry = _confirmEntry();
    entry.confirmed = true;
    const html = sandbox._harnessOpsCardHtml(entry, true);
    if (html.includes('graph-harness-confirm-card')) throw new Error('确认后不该再出确认卡');
    if (!html.includes('type="checkbox"')) throw new Error('确认后缺勾选框');
    if (!html.includes('graphHarnessApplyActions')) throw new Error('确认后缺应用按钮');
    return true;
  });

  // ② 确认/拒绝行为（需 harnessHistory 里挂最新待处理条目）
  check('阶段1-1 confirmHarnessPlan：置 confirmed 并在此时才画预览/高亮', () => {
    const entry = _confirmEntry();
    _withHistory(entry);
    let previewCalls = 0, highlightCalls = 0;
    sandbox.window.showGraphHarnessPreview = () => { previewCalls++; };
    sandbox.window.applyGraphDiffHighlights = () => { highlightCalls++; };
    const prevSid = sandbox.window.getCurrentSessionId;
    sandbox.window.getCurrentSessionId = () => 'sess_stage1';
    runCtx('harnessResult = ' + JSON.stringify({ operations: entry.operations, _binding: { sessionId: 'sess_stage1' } }) + ';');
    try {
      runCtx('confirmHarnessPlan();');
      // harnessHistory 经 JSON 往返，条目是沙箱内新对象——从沙箱读回断言
      if (runCtx('harnessHistory[0].confirmed') !== true) throw new Error('confirmed 未置位');
      if (previewCalls !== 1) throw new Error('预览未在确认时刻绘制：' + previewCalls);
      if (highlightCalls !== 1) throw new Error('高亮未在确认时刻绘制：' + highlightCalls);
    } finally {
      delete sandbox.window.showGraphHarnessPreview;
      delete sandbox.window.applyGraphDiffHighlights;
      sandbox.window.getCurrentSessionId = prevSid;
      runCtx('harnessResult = null;');
    }
    return true;
  });

  check('阶段1-1 rejectHarnessPlan：置 decision=rejected，本批从此不可应用', () => {
    const entry = _confirmEntry();
    _withHistory(entry);
    runCtx('harnessLastInstruction = "把这张图整理一下";');
    try {
      runCtx('rejectHarnessPlan();');
      if (runCtx('harnessHistory[0].decision') !== 'rejected') throw new Error('decision 未置 rejected');
      // _harnessCurrentOpsEntry 只认 pending——被拒批次不再被勾选/应用锚定
      const anchored = sandbox._harnessCurrentOpsEntry();
      if (anchored && anchored.id === entry.id) throw new Error('被拒批次仍被应用路径锚定');
    } finally {
      runCtx('harnessLastInstruction = "";');
    }
    return true;
  });

  // ③ 分段渲染
  check('阶段1-3 分段清单：>8 条按 8 条一段拆段渲染，每段带「应用本段」', () => {
    const labels = Array.from({ length: 10 }, (_, i) => '节点' + (i + 1));
    const html = sandbox._harnessOpsCardHtml(_opsEntry(labels), true);
    if (!html.includes('第 1/2 段') || !html.includes('第 2/2 段')) throw new Error('段头序号缺失');
    if (!html.includes('applyHarnessSegment(0)') || !html.includes('applyHarnessSegment(1)')) {
      throw new Error('缺段应用按钮');
    }
    if ((html.match(/type="checkbox"/g) || []).length !== 10) throw new Error('段内勾选框数量不对');
    return true;
  });

  check('阶段1-3 ≤8 条保持类型分组旧路径（不拆段，冻结契约）', () => {
    const labels = Array.from({ length: 8 }, (_, i) => '节点' + (i + 1));
    const html = sandbox._harnessOpsCardHtml(_opsEntry(labels), true);
    if (html.includes('graph-harness-segment')) throw new Error('8 条不该拆段');
    if (!html.includes('graph-harness-op-group')) throw new Error('旧类型分组路径丢失');
    if (html.includes('应用本段')) throw new Error('不该出段按钮');
    return true;
  });

  // ④ 已应用段
  check('阶段1-3 已应用段：行标已应用无勾选、段头标注、本段按钮消失；未应用段照旧', () => {
    const labels = Array.from({ length: 10 }, (_, i) => '节点' + (i + 1));
    const html = sandbox._harnessOpsCardHtml(_opsEntry(labels, { appliedOps: [0, 1, 2, 3, 4, 5, 6, 7] }), true);
    const seg1 = html.slice(html.indexOf('第 1/2 段'), html.indexOf('第 2/2 段'));
    const seg2 = html.slice(html.indexOf('第 2/2 段'));
    if (!seg1.includes('，已应用') || !seg1.includes('已应用</em>') || seg1.includes('type="checkbox"')) {
      throw new Error('第一段未按已应用渲染');
    }
    if (seg1.includes('applyHarnessSegment(0)')) throw new Error('已应用段不该再出应用按钮');
    if (!seg2.includes('type="checkbox"') || !seg2.includes('applyHarnessSegment(1)')) {
      throw new Error('未应用段控件丢失');
    }
    return true;
  });

  check('阶段1-3 _selectedOps 与应用全部剔除 appliedOps 索引（防二次应用）', () => {
    const labels = Array.from({ length: 10 }, (_, i) => '节点' + (i + 1));
    const entry = _opsEntry(labels, { appliedOps: [0, 1, 2, 3, 4, 5, 6, 7] });
    _withHistory(entry);
    const prevSid = sandbox.window.getCurrentSessionId;
    sandbox.window.getCurrentSessionId = () => 'sess_stage1';
    runCtx('harnessResult = ' + JSON.stringify({ operations: entry.operations, _binding: { sessionId: 'sess_stage1' } }) + ';');
    try {
      const selected = sandbox._selectedOps();
      if (!Array.isArray(selected) || selected.length !== 2) throw new Error('已应用 8 条未剔除：' + (selected && selected.length));
      runCtx('_applyOpsCount = 0;');
      // applyGraphHarness 走 _applyOps——桩掉 _applyOps 只验它收到的剩余条数
      runCtx('const __origApplyOps = _applyOps;'
        + '_applyOps = function (ops) { _applyOpsCount = ops.length; };');
      try {
        runCtx('applyGraphHarness();');
        if (sandbox._applyOpsCount !== 2) throw new Error('应用全部未剔除已应用段：' + sandbox._applyOpsCount);
      } finally {
        runCtx('_applyOps = __origApplyOps;');
      }
    } finally {
      sandbox.window.getCurrentSessionId = prevSid;
      runCtx('harnessResult = null;');
    }
    return true;
  });

  // ===== P0-2：待处理批次只出「放弃本批」，真应用过才出「撤销本次」 =====
  check('P0-2 待处理未应用卡不含撤销入口、显示「放弃本批」；应用后才显示「撤销本次」', () => {
    const entry = _opsEntry(['甲', '乙']);
    try {
      runCtx('harnessResultApplied = false;');
      const pendingHtml = sandbox._harnessOpsCardHtml(entry, true);
      if (!pendingHtml.includes('放弃本批') || !pendingHtml.includes('discardPendingHarnessBatch()')) {
        throw new Error('未应用待处理卡缺「放弃本批」按钮');
      }
      if (pendingHtml.includes('undoGraphHarness()') || pendingHtml.includes('id="graphHarnessUndoBtn"')) {
        throw new Error('未应用待处理卡仍渲染撤销本次入口');
      }
      runCtx('harnessResultApplied = true;');
      const appliedHtml = sandbox._harnessOpsCardHtml(entry, true);
      if (!appliedHtml.includes('撤销本次') || !appliedHtml.includes('undoGraphHarness()')) {
        throw new Error('已应用批次缺撤销入口');
      }
      return true;
    } finally {
      runCtx('harnessResultApplied = false;');
    }
  });

  check('P0-2 放弃本批：置 decision=discard、清预览与 diff 高亮，绝不调用画布撤销', () => {
    const entry = _opsEntry(['甲']);
    _withHistory(entry);
    let hlClears = 0, pvClears = 0, undoCalls = 0;
    sandbox.window.clearGraphDiffHighlights = () => { hlClears++; };
    sandbox.window.clearGraphHarnessPreview = () => { pvClears++; };
    sandbox.window.undoGraphAction = () => { undoCalls++; return Promise.resolve(true); };
    try {
      sandbox.discardPendingHarnessBatch();
      const e = JSON.parse(runCtx('JSON.stringify(harnessHistory[0])'));
      if (e.decision !== 'discard' || !(e.discardedAt > 0)) throw new Error('decision 未置 discard');
      if (hlClears < 1 || pvClears < 1) throw new Error('放弃本批未清 diff 高亮/预览');
      if (undoCalls !== 0) throw new Error('放弃本批误触发了画布撤销');
      return true;
    } finally {
      delete sandbox.window.clearGraphDiffHighlights;
      delete sandbox.window.clearGraphHarnessPreview;
      delete sandbox.window.undoGraphAction;
      runCtx('harnessHistory = [];');
    }
  });

  // ===== P0-1：共享分段 helper 与依赖簇不拆 =====
  check('P0-1 分段聚簇：跨 8 边界的新建节点与其依赖操作同段，且与渲染同源', () => {
    const ops = [];
    for (let i = 0; i < 7; i++) ops.push({ op: 'create_node', id: 'n' + i, label: 'N' + i });
    ops.push({ op: 'create_node', id: 'n_bound', label: '边界节点' }); // idx 7
    ops.push({ op: 'add_edge', from: 'n_bound', to: 'n0' }); // idx 8 依赖 idx 7 新建节点
    ops.push({ op: 'create_node', id: 'n9', label: 'N9' }); // idx 9
    const segs = sandbox._harnessComputeSegments(ops);
    const segOf = (idx) => segs.findIndex(arr => arr.indexOf(idx) >= 0);
    if (segOf(7) < 0 || segOf(7) !== segOf(8)) throw new Error('新建节点与依赖连线被拆到不同段：' + JSON.stringify(segs));
    const flat = segs.flat().slice().sort((a, b) => a - b);
    if (JSON.stringify(flat) !== JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])) {
      throw new Error('分段未覆盖全部原始下标：' + JSON.stringify(segs));
    }
    // 渲染 HTML 的下标顺序与分段函数逐段一致
    const html = sandbox._harnessOpsCardHtml(_opsEntry(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], {
      operations: ops,
    }), true);
    const domOrder = (html.match(/data-op-index="(\d+)"/g) || []).map(s => Number(s.match(/\d+/)[0]));
    if (JSON.stringify(domOrder) !== JSON.stringify(segs.flat())) {
      throw new Error('渲染顺序与执行分段函数不一致：' + JSON.stringify({ domOrder, segs }));
    }
    return true;
  });

  // ===== P1-3：依赖感知勾选 + 预览/diff 联动 + _selectedOps 无序配方 =====
  check('P1-3 取消关键 op 级联取消依赖项；勾选节点自动补勾前置配方；同步刷新预览与高亮', () => {
    const ops = [
      { op: 'create_recipe', recipe_id: 'r_dep', recipe: { id: 'r_dep', name: 'R' } },
      { op: 'create_node', id: 'c1', label: '实例', recipe_id: 'r_dep' },
      { op: 'add_edge', from: 'c1', to: 'ext' },
      { op: 'create_node', id: 'c2', label: '独立节点' },
    ];
    _withHistory(_opsEntry(['a', 'b', 'c', 'd'], { operations: ops }));
    const prevRecipes = sandbox.getUserRecipes ? sandbox.getUserRecipes() : [];
    sandbox.setUserRecipes([]);
    let hlCalls = 0, pvCalls = 0;
    sandbox.window.applyGraphDiffHighlights = () => { hlCalls++; };
    sandbox.window.showGraphHarnessPreview = () => { pvCalls++; };
    runCtx('window.__skipRender = 1; globalThis.__origRenderChat = _renderHarnessChat; _renderHarnessChat = function () {};');
    try {
      sandbox.toggleHarnessOpSelected({ checked: false, dataset: { opIndex: '0' } });
      let sel = runCtx('JSON.stringify(harnessHistory[0].selectedOps)');
      if (sel !== '[3]') throw new Error('取消 create_recipe 未级联取消依赖节点/边：' + sel);

      sandbox.toggleHarnessOpSelected({ checked: true, dataset: { opIndex: '1' } });
      sel = runCtx('JSON.stringify(harnessHistory[0].selectedOps)');
      if (sel !== '[0,1,3]') throw new Error('勾选 create_node 未自动补勾其新建配方（保留已勾 3）：' + sel);
      if (hlCalls < 2 || pvCalls < 2) throw new Error('勾选后未同步刷新 diff 高亮与画布预览');

      sandbox.toggleHarnessOpSelected({ checked: false, dataset: { opIndex: '2' } });
      return true;
    } finally {
      runCtx('_renderHarnessChat = globalThis.__origRenderChat; delete globalThis.__origRenderChat; delete globalThis.__skipRender;');
      delete sandbox.window.applyGraphDiffHighlights;
      delete sandbox.window.showGraphHarnessPreview;
      sandbox.setUserRecipes(prevRecipes || []);
      runCtx('harnessHistory = [];');
    }
  });

  check('P1-3 _selectedOps 预收集全部选中配方（create_node 在 create_recipe 前也不误报）', () => {
    const prevRecipes = sandbox.getUserRecipes ? sandbox.getUserRecipes() : [];
    sandbox.setUserRecipes([]);
    const ops = [
      { op: 'create_node', label: '先放实例', recipe_id: 'r_order' },
      { op: 'create_recipe', recipe_id: 'r_order', recipe: { id: 'r_order', name: '顺序配方' } },
    ];
    _withHistory(_opsEntry(['a', 'b'], { operations: ops, selectedOps: [0, 1] }));
    try {
      const sel = sandbox._selectedOps();
      if (!Array.isArray(sel) || sel.length !== 2) throw new Error('乱序配方依赖被误拒：' + JSON.stringify(sel));
      return true;
    } finally {
      sandbox.setUserRecipes(prevRecipes || []);
      runCtx('harnessHistory = [];');
    }
  });

  check('P1-3 完整 diff：保留截断对照类，同时提供「展开全文」完整原文与建议文', () => {
    const longOld = '旧正文开头' + '甲'.repeat(80) + '旧文结尾标记XYZ';
    const longNew = '新正文开头' + '乙'.repeat(90) + '新文结尾标记ABC';
    return withStubs(sandbox.window, {
      getGraphViewNodes: () => [{ id: 'n_diff', label: '原题', content: longOld }],
    }, () => {
      const html = sandbox._harnessOpDiffHtml({ op: 'update_node', id: 'n_diff', patch: { content: longNew } });
      if (!html.includes('graph-harness-op-diff-old') || !html.includes('graph-harness-op-diff-new')) {
        throw new Error('截断对照类丢失');
      }
      if (!html.includes('展开全文') || !html.includes('graph-harness-op-full-new')) throw new Error('缺展开全文结构');
      if (!html.includes('旧文结尾标记XYZ') || !html.includes('新文结尾标记ABC')) throw new Error('完整原文/建议文未渲染');
      if (html.includes('旧文结尾标记XYZ') && html.indexOf('旧文结尾标记XYZ') < html.indexOf('展开全文')) {
        throw new Error('展开前截断预览不应已含全文尾部');
      }
      return true;
    });
  });

  check('P2-6 流式结构化输出动态状态：按已到达完整 op 计数且不泄漏 JSON 原文', () => {
    const label = sandbox._harnessStreamProgressLabel;
    if (typeof label !== 'function') throw new Error('缺 _harnessStreamProgressLabel');
    const partial = '<think>思考中</think>{"summary":"整理","operations":[{"op":"create_node","label":"A"},{"op":"update_node","id":"n1","patch":{"content":"含 { 花括号"}}],';
    const txt = label(partial);
    if (!txt.includes('已解析 2 条操作')) throw new Error('未按完整闭合对象计数：' + txt);
    if (txt.includes('花括号') || txt.includes('"op"')) throw new Error('流式占位泄漏了 JSON 原文：' + txt);
    const zero = label('```json\n{"summary":"x","operations":[{"op":"create_no');
    if (zero !== '正在生成结构化操作方案…') throw new Error('0 条完整对象应回退原占位文案：' + zero);
    return true;
  });

  // 源码契约：预览门控＋窗口导出（inline onclick 依赖全局名）
  check('阶段1 源码契约：确认前预览门控＋三出口全局导出＋CSS 类落源', () => {
    const runSrc = readJs('src/static/js/harness-run.js');
    if (!runSrc.includes('if (!data.confirm)')) throw new Error('生成路径缺确认前预览门控');
    for (const name of ['confirmHarnessPlan', 'rejectHarnessPlan', 'applyHarnessSegment']) {
      if (!code.includes('window.' + name)) throw new Error('缺全局导出：' + name);
      if (typeof sandbox[name] !== 'function') throw new Error('沙箱内不可调：' + name);
    }
    const css = readCss('src/static/css/graph-override.css');
    for (const cls of ['.graph-harness-confirm-card', '.graph-harness-confirm-text', '.graph-harness-segment', '.graph-harness-op-applied-tag']) {
      if (!css.includes(cls)) throw new Error('CSS 缺类：' + cls);
    }
    return true;
  });
}

