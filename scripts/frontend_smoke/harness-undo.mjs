// Φ 改图链路步骤 1「撤销一致性」（2026-12-11 计划）：
// 撤销要回滚「实际生效的操作」，不是「模型请求的操作」。前端半边的契约：
//   ① add_edge 的输入口被顺延后，edge_key/key/toPort 回写成真实落点——后端
//      build_inverse_ops 与前端 _edgeParts 都是 key 优先，只改 toPort 会按旧口删边
//   ② 重复边标 skipped：不进撤销记录，撤销后原有那条还在（旧实现会把它删掉）
//   ③ 目标不存在的 update/delete/update_edge 标 skipped 且零副作用
//   ④ _applyOps 只把 applied 的 op 写进 harnessLastAppliedOps / checkpoint /
//      批次上报；全批都没生效时不覆盖上一批的撤销点、不落盘
// 纯同步域（无 await）：只调 _applyOneHarnessOpForTest（沙箱内真函数），
// 不换 fetch/localStorage/setTimeout 桩，不与异步用例混排。
import { check, sandbox, vm, bundleChunk, withStubs, drain } from './_runner.mjs';

const runCtx = (code) => vm.runInContext(code, sandbox, { filename: 'harness-undo.mjs' });
const drainMicrotasks = () => new Promise(resolve => setTimeout(resolve, 20));

function _state(extra) {
  return Object.assign({
    customNodes: [],
    connections: [],
    harnessDeleted: {},
    harnessNodeOverrides: {},
    removedEdges: [],
    positions: {},
    sizes: {},
    pinned: {},
    inputPortCounts: {},
  }, extra || {});
}

const applyOp = (op, state) => sandbox.window._applyOneHarnessOpForTest(op, state);

export async function run() {
  check('步骤1 撤销一致性：输入口顺延后 edge_key 回写成真实落点（in-0→in-1）', () => {
    const state = _state({
      customNodes: [
        { id: 'mod', kind: 'module', label: '物理视角' },
        { id: 'a', kind: 'human_note', label: '导数' },
      ],
      connections: [{ from: 'a', fromPort: 'out-0', to: 'mod', toPort: 'in-0', type: 'custom' }],
    });
    const op = { op: 'add_edge', edge_key: 'a:out-0->mod:in-0', relation: '物理意义', reason: 'r' };
    const res = applyOp(op, state);
    if (res.status !== 'applied') throw new Error('应为 applied，实际 ' + res.status);
    if (res.op.toPort !== 'in-1') throw new Error('生效 op 未回写顺延端口：' + res.op.toPort);
    if (res.op.edge_key !== 'a:out-0->mod:in-1') throw new Error('edge_key 未回写：' + res.op.edge_key);
    if (res.op.key !== 'a:out-0->mod:in-1') throw new Error('key 未与 edge_key 同步：' + res.op.key);
    if (!state.connections.some(e => e.to === 'mod' && e.toPort === 'in-1')) {
      throw new Error('画布上没有落到 in-1 的连线：' + JSON.stringify(state.connections));
    }
    // 入参是 harnessResult.operations 里的对象，绝不能被就地改写（同一批要能反复渲染/重试）
    if (op.edge_key !== 'a:out-0->mod:in-0' || op.toPort !== undefined) {
      throw new Error('原始请求操作被就地改写：' + JSON.stringify(op));
    }
    return true;
  });

  check('步骤1 撤销一致性：重复边标 skipped，不进撤销记录且不动画布', () => {
    const state = _state({
      customNodes: [{ id: 'a', kind: 'human_note', label: 'A' }, { id: 'b', kind: 'human_note', label: 'B' }],
      connections: [{ from: 'a', fromPort: 'out-0', to: 'b', toPort: 'in-0', type: 'custom' }],
    });
    const res = applyOp({ op: 'add_edge', from: 'a', fromPort: 'out-0', to: 'b', toPort: 'in-0' }, state);
    if (res.status !== 'skipped') throw new Error('重复边应为 skipped，实际 ' + res.status);
    if (state.connections.length !== 1) throw new Error('重复边改动了连线数：' + state.connections.length);
    if (res.op.edge_key !== 'a:out-0->b:in-0') throw new Error('skipped 也应带回真实 key：' + res.op.edge_key);
    return true;
  });

  check('步骤1 撤销一致性：add_edge 缺端点标 skipped，不落半条连线', () => {
    const state = _state({ customNodes: [{ id: 'a', kind: 'human_note', label: 'A' }] });
    const res = applyOp({ op: 'add_edge', from: 'a', fromPort: 'out-0' }, state);
    if (res.status !== 'skipped') throw new Error('缺端点应为 skipped，实际 ' + res.status);
    if (state.connections.length !== 0) throw new Error('缺端点却落下了连线');
    return true;
  });

  check('步骤1 撤销一致性：目标不存在的 update_node 标 skipped，不憋空 override 条目', () => {
    const state = _state();
    const res = applyOp({ op: 'update_node', id: 'ghost', patch: { content: 'x' } }, state);
    if (res.status !== 'skipped') throw new Error('应为 skipped，实际 ' + res.status);
    if (Object.keys(state.harnessNodeOverrides).length) {
      throw new Error('目标不存在却写了覆盖条目：' + JSON.stringify(state.harnessNodeOverrides));
    }
    return true;
  });

  check('步骤1 撤销一致性：目标不存在的 delete_node 标 skipped，不落删除墓碑', () => {
    const state = _state();
    const res = applyOp({ op: 'delete_node', id: 'ghost' }, state);
    if (res.status !== 'skipped') throw new Error('应为 skipped，实际 ' + res.status);
    if (state.harnessDeleted.ghost) throw new Error('不存在的节点却落了删除墓碑（撤销无从恢复）');
    // 存在的节点照常 applied（回归：别把正常删除也挡了）
    const state2 = _state({ customNodes: [{ id: 'n1', kind: 'human_note', label: 'N1' }] });
    const ok = applyOp({ op: 'delete_node', id: 'n1' }, state2);
    if (ok.status !== 'applied' || !state2.harnessDeleted.n1) throw new Error('存在的节点删除被判成 ' + ok.status);
    return true;
  });

  check('步骤1 撤销一致性：目标不存在的 update_edge 标 skipped，不改任何边', () => {
    const state = _state({ connections: [{ from: 'a', fromPort: 'out-0', to: 'b', toPort: 'in-0', relation: '原' }] });
    const res = applyOp({ op: 'update_edge', edge_key: 'x:out-0->y:in-0', patch: { relation: '新' } }, state);
    if (res.status !== 'skipped') throw new Error('应为 skipped，实际 ' + res.status);
    if (state.connections[0].relation !== '原') throw new Error('没命中的边被改了');
    return true;
  });

  check('步骤1 撤销一致性：_applyOps 只上报/记录生效 op，全批未生效时不动撤销点', () => {
    const src = bundleChunk('harness-apply.js');
    if (!/const appliedOps = results\.filter\(/.test(src)) throw new Error('_applyOps 未从三态结果里筛 applied');
    if (!/harnessLastAppliedOps = appliedOps\.slice\(\)/.test(src) || !/\bappliedOps\s*,/.test(src)) throw new Error('统一撤销点未记录生效 op');
    if (!/ops: appliedOps/.test(src)) throw new Error('批次上报仍发请求操作（时间线回滚会按旧端口找边）');
    if (!/_generateHarnessCreatedContent\(appliedOps\)/.test(src)) throw new Error('内容回填未用生效 op');
    if (!/_syncHarnessFormulas\(appliedOps\)/.test(src)) throw new Error('公式同步未用生效 op');
    const early = src.indexOf('if (!appliedOps.length)');
    const push = src.indexOf('window.pushGraphUndo(false, {');
    if (early < 0) throw new Error('缺「全批未生效」早退分支');
    if (push < 0 || early > push) throw new Error('早退必须在 pushGraphUndo 之前（否则会推一条空历史并覆盖撤销点）');
    return true;
  });

  check('P1-2 / #642 / #644 选择性 Φ 回退（沙箱真跑）：配方无手改不误报冲突＋手改冲突 keep_user/overwrite 分流', () => {
    const rollback = sandbox.window._applySelectivePhiRollbackForTest;
    if (typeof rollback !== 'function') throw new Error('缺少 _applySelectivePhiRollbackForTest 导出');
    const recKey = 'phymathia_node_recipes';
    const prevStorage = sandbox.localStorage.getItem(recKey);
    const prevRec = {
      id: 'rec_sel_1',
      name: '物理例题卡',
      desc: '原始描述',
      base: { kind: 'module' },
      appearance: { palette: 'amber' },
      generate: { prompt: '原始提示词' },
      ports: { static: [{ label: '推导', drag_form: 'draft' }] },
      content_kind: 'markdown',
    };
    const phiUpdatedRaw = {
      name: '物理例题卡',
      desc: 'Φ 修改后的描述',
      base: { kind: 'module' },
      appearance: { palette: 'teal' },
      generate: { prompt: 'Φ 修改后的提示词' },
      ports: { static: [{ label: '推导', drag_form: 'draft' }] },
      content_kind: 'markdown',
    };
    try {
      // 场景 1：Φ 改配方 → 用户未手改 → 选择性回退不应弹 confirm，直接恢复旧配方
      const initialList = sandbox.setUserRecipes([prevRec]);
      const recipesBefore = JSON.parse(JSON.stringify(initialList));
      const state1 = _state();
      const applyRes = applyOp({ op: 'update_recipe', recipe_id: 'rec_sel_1', recipe: phiUpdatedRaw }, state1);
      if (applyRes.status !== 'applied') throw new Error('update_recipe 应 applied，实际 ' + applyRes.status);
      if (!applyRes.op.applied_recipe) throw new Error('update_recipe 未保存规范化应用后快照 applied_recipe');

      let confirmCount = 0;
      const res1 = withStubs(sandbox.window, {
        getGraphState: () => state1,
        saveGraphState: () => {},
        flushGraphStateServerSave: () => {},
        pushGraphUndo: () => {},
        confirm: () => { confirmCount += 1; return false; },
      }, () => rollback({
        appliedOps: [applyRes.op],
        snap: { state: _state(), recipesSnapshot: recipesBefore },
      }));
      if (confirmCount !== 0) throw new Error('未手改配方不应弹 confirm，实际弹了 ' + confirmCount + ' 次');
      if (!res1 || res1.changed <= 0 || res1.skippedConflicts !== 0) {
        throw new Error('未手改回退统计异常：' + JSON.stringify(res1));
      }
      const after1 = sandbox.getUserRecipes().find(r => r.id === 'rec_sel_1');
      if (!after1 || after1.desc !== '原始描述' || after1.generate.prompt !== '原始提示词') {
        throw new Error('未手改回退未恢复旧配方：' + JSON.stringify(after1));
      }

      // 场景 2：Φ 改配方 → 用户实质手改 → keep_user 保留手改，overwrite 恢复旧配方
      const applyRes2 = applyOp({ op: 'update_recipe', recipe_id: 'rec_sel_1', recipe: phiUpdatedRaw }, state1);
      const userEdited = sandbox.getUserRecipes().map(r => r.id === 'rec_sel_1'
        ? { ...r, desc: '用户手动改写的描述', updatedAt: Date.now() + 5000 }
        : r);
      sandbox.setUserRecipes(userEdited);

      const resKeep = withStubs(sandbox.window, {
        getGraphState: () => state1,
        saveGraphState: () => {},
        flushGraphStateServerSave: () => {},
        pushGraphUndo: () => {},
      }, () => rollback({
        appliedOps: [applyRes2.op],
        snap: { state: _state(), recipesSnapshot: recipesBefore },
      }, { conflictPolicy: 'keep_user' }));
      if (!resKeep || resKeep.changed !== 0 || resKeep.skippedConflicts !== 1) {
        throw new Error('keep_user 应保留手改且 skippedConflicts=1：' + JSON.stringify(resKeep));
      }
      const afterKeep = sandbox.getUserRecipes().find(r => r.id === 'rec_sel_1');
      if (!afterKeep || afterKeep.desc !== '用户手动改写的描述') {
        throw new Error('keep_user 误覆盖了用户手改：' + JSON.stringify(afterKeep));
      }

      // 弹窗点「取消」等价 keep_user，弹窗点「确定」/ overwrite 恢复旧配方
      let confirmCalledOnConflict = 0;
      const resCancel = withStubs(sandbox.window, {
        getGraphState: () => state1,
        saveGraphState: () => {},
        flushGraphStateServerSave: () => {},
        pushGraphUndo: () => {},
        confirm: () => { confirmCalledOnConflict += 1; return false; },
      }, () => rollback({
        appliedOps: [applyRes2.op],
        snap: { state: _state(), recipesSnapshot: recipesBefore },
      }));
      if (confirmCalledOnConflict !== 1 || resCancel.skippedConflicts !== 1) {
        throw new Error('真实手改冲突应弹 confirm 并保留手改：' + JSON.stringify({ confirmCalledOnConflict, resCancel }));
      }

      const resOver = withStubs(sandbox.window, {
        getGraphState: () => state1,
        saveGraphState: () => {},
        flushGraphStateServerSave: () => {},
        pushGraphUndo: () => {},
      }, () => rollback({
        appliedOps: [applyRes2.op],
        snap: { state: _state(), recipesSnapshot: recipesBefore },
      }, { conflictPolicy: 'overwrite' }));
      if (!resOver || resOver.changed !== 1 || resOver.skippedConflicts !== 0 || !resOver.overwriteConflicts) {
        throw new Error('overwrite 应恢复旧配方：' + JSON.stringify(resOver));
      }
      const afterOver = sandbox.getUserRecipes().find(r => r.id === 'rec_sel_1');
      if (!afterOver || afterOver.desc !== '原始描述' || afterOver.generate.prompt !== '原始提示词') {
        throw new Error('overwrite 未恢复旧配方：' + JSON.stringify(afterOver));
      }
      return true;
    } finally {
      if (prevStorage === null) sandbox.localStorage.removeItem(recKey);
      else sandbox.localStorage.setItem(recKey, prevStorage);
    }
  });

  check('#644 选择性 Φ 回退（沙箱真跑）：同批两条 update_node 改同字段无假冲突＋回退同步 summary/formulas', () => {
    const rollback = sandbox.window._applySelectivePhiRollbackForTest;
    const prevNode1 = {
      id: 'n_multi_1',
      kind: 'human_note',
      label: '动量守恒',
      content: '原始内容 v0',
      summary: '原始摘要 v0',
      formula: 'p = mv',
      formulas: ['p = mv'],
    };
    const prevNode2 = {
      id: 'n_derived_2',
      kind: 'human_note',
      label: '能量守恒',
      content: '旧正文（原本无 summary 字段）',
      formula: 'E = mc^2',
    };
    const prevSnapState = _state({
      customNodes: [
        JSON.parse(JSON.stringify(prevNode1)),
        JSON.parse(JSON.stringify(prevNode2)),
      ],
    });
    const curState = _state({
      customNodes: [
        JSON.parse(JSON.stringify(prevNode1)),
        JSON.parse(JSON.stringify(prevNode2)),
      ],
    });
    const op1 = applyOp({ op: 'update_node', id: 'n_multi_1', patch: { content: 'Φ 第一稿 v1', formula: 'F = ma' } }, curState);
    const op2 = applyOp({ op: 'update_node', id: 'n_multi_1', patch: { content: 'Φ 第二稿 v2', formula: 'F = dp/dt' } }, curState);
    const op3 = applyOp({ op: 'update_node', id: 'n_derived_2', patch: { content: 'Φ 改写正文', formula: 'W = Fs' } }, curState);
    if (op1.status !== 'applied' || op2.status !== 'applied' || op3.status !== 'applied') {
      throw new Error('update_node 应全部 applied');
    }
    const n1Mid = curState.customNodes.find(n => n.id === 'n_multi_1');
    const n2Mid = curState.customNodes.find(n => n.id === 'n_derived_2');
    if (n1Mid.summary !== 'Φ 第二稿 v2' || JSON.stringify(n1Mid.formulas) !== JSON.stringify(['F = dp/dt'])) {
      throw new Error('应用后派生字段未同步：' + JSON.stringify(n1Mid));
    }
    if (n2Mid.summary !== 'Φ 改写正文' || JSON.stringify(n2Mid.formulas) !== JSON.stringify(['W = Fs'])) {
      throw new Error('无前态派生字段的应用未写入派生字段：' + JSON.stringify(n2Mid));
    }

    let confirmCount = 0;
    const res = withStubs(sandbox, {
      renderGraphCanvas: () => {},
      renderGraph: () => {},
    }, () => withStubs(sandbox.window, {
      getGraphState: () => curState,
      saveGraphState: () => {},
      flushGraphStateServerSave: () => {},
      pushGraphUndo: () => {},
      confirm: () => { confirmCount += 1; return false; },
    }, () => rollback({
      appliedOps: [op1.op, op2.op, op3.op],
      snap: { state: prevSnapState },
    })));
    if (confirmCount !== 0) throw new Error('同批多条 update_node 改同字段误报冲突（弹 confirm ' + confirmCount + ' 次）');
    if (!res || res.skippedConflicts !== 0 || res.changed !== 4) {
      throw new Error('回退统计异常（应按最终字段各恢复 1 次，共 4 处）：' + JSON.stringify(res));
    }
    const n1After = curState.customNodes.find(n => n.id === 'n_multi_1');
    const n2After = curState.customNodes.find(n => n.id === 'n_derived_2');
    if (n1After.content !== '原始内容 v0' || n1After.summary !== '原始摘要 v0') {
      throw new Error('n1 content/summary 未恢复一致：' + JSON.stringify(n1After));
    }
    if (n1After.formula !== 'p = mv' || JSON.stringify(n1After.formulas) !== JSON.stringify(['p = mv'])) {
      throw new Error('n1 formula/formulas 未恢复一致：' + JSON.stringify(n1After));
    }
    if (n2After.content !== '旧正文（原本无 summary 字段）' || n2After.summary !== '旧正文（原本无 summary 字段）') {
      throw new Error('n2 content/summary 未重算一致：' + JSON.stringify(n2After));
    }
    if (n2After.formula !== 'E = mc^2' || JSON.stringify(n2After.formulas) !== JSON.stringify(['E = mc^2'])) {
      throw new Error('n2 formula/formulas 未重算一致：' + JSON.stringify(n2After));
    }
    return true;
  });

  check('P0-1 add_edge 端点悬空预校验零副作用；本批先建节点再连线可生效', () => {
    const state = _state({ customNodes: [{ id: 'a', kind: 'human_note', label: 'A' }] });
    const badTo = applyOp({ op: 'add_edge', from: 'a', to: 'ghost' }, state);
    const badFrom = applyOp({ op: 'add_edge', from: 'ghost', to: 'a' }, state);
    if (badTo.status !== 'skipped' || badFrom.status !== 'skipped') throw new Error('悬空端点未标 skipped');
    if (state.connections.length !== 0 || Object.keys(state.inputPortCounts).length !== 0) {
      throw new Error('悬空 add_edge 产生了副作用');
    }
    const c = applyOp({ op: 'create_node', id: 'new_b', label: '新建 B' }, state);
    const edge = applyOp({ op: 'add_edge', from: 'a', to: 'new_b' }, state);
    if (c.status !== 'applied' || edge.status !== 'applied' || state.connections.length !== 1) {
      throw new Error('本批新建节点后连线未生效：' + JSON.stringify({ c, edge }));
    }
    return true;
  });

  check('P0-1 create_eval_node 幽灵 from 在落节点前拦截；缺 from 仍允许独立建评价节点', () => {
    const s1 = _state();
    const bad = applyOp({ op: 'create_eval_node', id: 'ev1', target_node_id: 'ghost', suggestion: '改' }, s1);
    if (bad.status !== 'skipped' || s1.customNodes.length !== 0 || s1.connections.length !== 0) {
      throw new Error('幽灵 from 的 create_eval_node 有副作用：' + JSON.stringify({ bad, s1 }));
    }
    const s2 = _state();
    const standalone = applyOp({ op: 'create_eval_node', id: 'ev2', suggestion: '独立建议' }, s2);
    if (standalone.status !== 'applied' || s2.customNodes.length !== 1 || s2.connections.length !== 0) {
      throw new Error('无 from 的独立评价节点未按既有语义创建：' + JSON.stringify({ standalone, s2 }));
    }
    return true;
  });

  // 异步行为检查：每个 check 后紧跟 await drain()，保证逐个串行执行不互踩全局桩
  check('P0-1 分段应用：skipped 下标不进 entry.appliedOps；跨段 create_recipe 拉入本段且排在实例前', async () => {
    const validRec = {
      id: 'r_seg_ext', name: '跨段配方', desc: 'd', base: { kind: 'module' },
      appearance: { palette: 'amber' }, generate: { prompt: 'p' },
      ports: { static: [{ label: '推导', drag_form: 'draft' }] }, content_kind: 'markdown',
    };
    const ops = [
      { op: 'create_node', id: 'n0', label: '用配方实例', recipe_id: 'r_seg_ext' }, // 0 在 seg0，配方在 idx 9
      { op: 'add_edge', from: 'n0', to: 'ghost_node' }, // 1 依赖 n0（与 0 同簇）且目标悬空必 skipped
      ...Array.from({ length: 7 }, (_, i) => ({ op: 'create_node', id: 'extra_' + i, label: '普通' + i })), // 2..8
      { op: 'create_recipe', recipe_id: 'r_seg_ext', recipe: validRec }, // 9 create_recipe 在未应用的后段
    ];
    const liveState = _state({ customNodes: [{ id: 'ext', kind: 'human_note', label: '既有节点' }] });
    const prevRecipes = sandbox.getUserRecipes ? sandbox.getUserRecipes().slice() : [];
    sandbox.setUserRecipes([]);
    let undoPushes = [];
    const winStubs = {
      getGraphState: () => liveState,
      saveGraphState: () => {},
      flushGraphStateServerSave: () => {},
      pushGraphUndo: (_withMsgs, meta) => { undoPushes.push(meta || {}); },
      renderGraphCanvas: () => {},
      clearGraphHarnessPreview: () => {},
      clearGraphDiffHighlights: () => {},
      scanGraphConsistency: () => [],
      setTimeout: () => 0,
      getGraphViewNodes: () => liveState.customNodes,
      getGraphViewEdges: () => [],
    };
    sandbox.__segLiveState = liveState;
    sandbox.__segOps = ops;
    runCtx(`
      globalThis.__segOrig = {
        state: _harnessGraphState, nodes: _graphNodes, status: _setHarnessStatus,
        canApply: _harnessCanApply, health: runHarnessHealthCheck,
      };
      _harnessGraphState = function () { return globalThis.__segLiveState; };
      _graphNodes = function () { return globalThis.__segLiveState.customNodes.slice(); };
      _setHarnessStatus = function () {};
      _harnessCanApply = function () { return true; };
      if (typeof runHarnessHealthCheck === 'function') runHarnessHealthCheck = function () {};
      harnessHistory = [{ id: 'h_seg_p0', role: 'assistant', decision: 'pending', operations: globalThis.__segOps }];
      harnessResult = { summary: 'seg', operations: globalThis.__segOps };
      harnessResultApplied = false;
      harnessBusy = false;
    `);
    try {
      await withStubs(sandbox.window, winStubs, async () => {
        sandbox.applyHarnessSegment(0);
        await drainMicrotasks();
        const appliedIdx = runCtx('JSON.stringify(harnessHistory[0].appliedOps || [])');
        const list = JSON.parse(appliedIdx);
        if (!list.includes(0) || !list.includes(9)) {
          throw new Error('本段 create_node 或拉入的 create_recipe 未记入 appliedOps：' + appliedIdx);
        }
        if (list.includes(1)) throw new Error('被 skipped 的 add_edge(1) 被误记进 entry.appliedOps：' + appliedIdx);
        if (!list.includes(2) || list.includes(10)) throw new Error('段边界不符预期：' + appliedIdx);
        if (runCtx('harnessHistory[0].decision') !== 'pending') throw new Error('剩余未应用时批次不应提前置 keep');
        const recipeNow = sandbox.getUserRecipes().find(r => r.id === 'r_seg_ext');
        if (!recipeNow) throw new Error('跨段拉入的 create_recipe 未落库');
        if (undoPushes.length !== 1 || !Array.isArray(undoPushes[0].recipesSnapshot)) {
          throw new Error('分段应用未写统一撤销点或缺配方前态快照');
        }
        // 重复点已应用的部分不重复入账
        const beforeCount = runCtx('harnessHistory[0].appliedOps.length');
        sandbox.applyHarnessSegment(0);
        await drainMicrotasks();
        if (runCtx('harnessHistory[0].appliedOps.length') !== beforeCount) throw new Error('重复应用改变了已应用下标');
      });
      return true;
    } finally {
      runCtx(`
        _harnessGraphState = globalThis.__segOrig.state;
        _graphNodes = globalThis.__segOrig.nodes;
        _setHarnessStatus = globalThis.__segOrig.status;
        _harnessCanApply = globalThis.__segOrig.canApply;
        if (globalThis.__segOrig.health) runHarnessHealthCheck = globalThis.__segOrig.health;
        delete globalThis.__segOrig; delete globalThis.__segLiveState; delete globalThis.__segOps;
        harnessHistory = []; harnessResult = null; harnessResultApplied = false;
      `);
      sandbox.setUserRecipes(prevRecipes);
    }
  });
  await drain();

  check('P0-2 undoGraphHarness：栈顶非 Φ 归属拒绝撤销且不清撤销点；失败保留撤销点、成功才清', async () => {
    runCtx('globalThis.__origPeek = _peekGraphUndoMeta; globalThis.__origBoundSid = _harnessBoundSid; _harnessBoundSid = function () { return ""; };');
    let undoCalls = [];
    try {
      // 场景 1：栈顶是用户手改（isPhi=false）
      sandbox.__peekFake = { isPhi: false, entryId: '', phiSessionId: '' };
      runCtx('_peekGraphUndoMeta = function () { return globalThis.__peekFake; };');
      runCtx('harnessLastAppliedOps = [{ op: "create_node", id: "x" }];');
      let a1 = 0;
      await withStubs(sandbox.window, {
        undoGraphAction: () => { a1++; return Promise.resolve(true); },
      }, async () => {
        runCtx('undoGraphHarness();');
        await drainMicrotasks();
      });
      if (a1 !== 0) throw new Error('栈顶为用户手改时仍调用了 undoGraphAction');
      if (runCtx('harnessLastAppliedOps.length') !== 1) throw new Error('拒绝撤销时丢了 harnessLastAppliedOps');

      // 场景 2：栈顶是本批 Φ，但时间线 undo 返回 false —— 撤销点仍要保留
      sandbox.__peekFake = { isPhi: true, entryId: 'e_top', phiSessionId: '' };
      let received = null;
      await withStubs(sandbox.window, {
        undoGraphAction: (arg) => { received = arg; undoCalls.push(arg); return Promise.resolve(false); },
      }, async () => {
        runCtx('undoGraphHarness();');
        await drainMicrotasks();
      });
      if (!received || received.phiOnly !== true || received.entryId !== 'e_top') {
        throw new Error('undoGraphAction 未带归属约束参数：' + JSON.stringify(received));
      }
      if (runCtx('harnessLastAppliedOps.length') !== 1) throw new Error('撤销失败（didUndo=false）却清了撤销点');

      // 场景 3：成功才清撤销点
      await withStubs(sandbox.window, {
        undoGraphAction: () => Promise.resolve(true),
      }, async () => {
        runCtx('undoGraphHarness();');
        await drainMicrotasks();
      });
      if (runCtx('harnessLastAppliedOps.length') !== 0) throw new Error('撤销成功后未清撤销点');

      // 场景 4：_undoGraphAction 自身的 entryId 复核（防 TOCTOU 换栈顶）
      const tl = await runCtx(`(async () => {
        const savedStack = graphUndoStack, savedCur = graphHistoryCursor, savedSess = graphHistorySession;
        const savedRestore = _restoreGraphVersion, savedPersist = _persistGraphHistory, savedRefresh = _refreshGraphHistoryPanel;
        try {
          graphHistorySession = _currentSessionId();
          graphUndoStack = [{ sessionId: graphHistorySession, entryId: 'REAL', meta: { source: 'phi' } }];
          graphHistoryCursor = 1;
          _restoreGraphVersion = async () => {};
          _persistGraphHistory = () => {};
          _refreshGraphHistoryPanel = () => {};
          const bad = await _undoGraphAction({ phiOnly: true, entryId: 'OTHER' });
          const curAfterBad = graphHistoryCursor;
          const ok = await _undoGraphAction({ phiOnly: true, entryId: 'REAL' });
          return { bad, curAfterBad, ok, curAfterOk: graphHistoryCursor };
        } finally {
          graphUndoStack = savedStack; graphHistoryCursor = savedCur; graphHistorySession = savedSess;
          _restoreGraphVersion = savedRestore; _persistGraphHistory = savedPersist; _refreshGraphHistoryPanel = savedRefresh;
        }
      })()`);
      if (tl.bad !== false || tl.curAfterBad !== 1 || tl.ok !== true || tl.curAfterOk !== 0) {
        throw new Error('_undoGraphAction 归属复核异常：' + JSON.stringify(tl));
      }
      return true;
    } finally {
      runCtx('_peekGraphUndoMeta = globalThis.__origPeek; _harnessBoundSid = globalThis.__origBoundSid; delete globalThis.__origPeek; delete globalThis.__origBoundSid; harnessLastAppliedOps = [];');
    }
  });
  await drain();

  check('P1-5/P2-6 runGraphHarness：前置拦截不留孤立用户气泡、空画布纯创建真发出、短追问继承纯问答', async () => {
    const liveState = _state({ customNodes: [] });
    sandbox.__p15State = liveState;
    const sentBodies = [];
    const inputEl = { value: '' };
    const statusEl = {
      textContent: '', className: 'graph-harness-status',
      classList: { contains: (c) => statusEl.className.indexOf(c) >= 0 },
    };
    const savedGEBI = sandbox.document.getElementById;
    const savedFetch = sandbox.fetch;
    sandbox.document.getElementById = (id) => {
      if (id === 'graphHarnessInstruction') return inputEl;
      if (id === 'graphHarnessStatus') return statusEl;
      if (id === 'graphHarnessChat') return null;
      return null;
    };
    sandbox.fetch = async (url, opts) => {
      if (String(url).indexOf('/api/harness/graph/review') >= 0) {
        sentBodies.push(JSON.parse(String(opts && opts.body || '{}')));
      }
      return {
        ok: true, status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ status: 'ok', summary: '好的', operations: [], model_calls: 1 }),
        text: async () => '{"status":"ok","summary":"好的","operations":[]}',
      };
    };
    runCtx(`
      globalThis.__p15Orig = {
        state: _harnessGraphState, nodes: _graphNodes, snap: buildHarnessSnapshot,
        focus: _resolveHarnessFocus, continent: _harnessFetchContinent,
      };
      _harnessGraphState = function () { return globalThis.__p15State; };
      _graphNodes = function () { return globalThis.__p15State.customNodes.slice(); };
      buildHarnessSnapshot = function () {
        return { version: 1, nodes: globalThis.__p15State.customNodes.map(function (n) { return { id: n.id, kind: n.kind, label: n.label, content: n.content || '' }; }), edges: [], snapshot_meta: {} };
      };
      _resolveHarnessFocus = async function () { return { focus_node_ids: [] }; };
      _harnessFetchContinent = async function () { return null; };
      harnessMode = 'edit';
    `);
    const prevHistory = runCtx('JSON.stringify(harnessHistory)');
    const prevBinding = runCtx('JSON.stringify(_currentPhiSession() && _currentPhiSession().boundSid || "")');
    void prevBinding;
    const winStubs = {
      getCurrentSessionId: () => 'sess_p15_test',
      getGraphState: () => liveState,
      getGraphViewNodes: () => liveState.customNodes,
      getGraphViewEdges: () => [],
      getActiveModelForRole: () => ({ provider: 'opencode', model: 'm-test', base_url: 'https://x', id: 'mt1' }),
      getSelectedGraphNodeIds: () => [],
      clearGraphDiffHighlights: () => {},
      clearGraphHarnessPreview: () => {},
      showGraphHarnessPreview: () => {},
      applyGraphDiffHighlights: () => {},
      getChatHistory: () => [],
    };
    try {
      await withStubs(sandbox.window, winStubs, async () => {
        // 1. 空画布非创建指令：同步拦截，不发请求、不留孤立 user 气泡
        runCtx('harnessHistory = []; harnessSingleEvalId = null;');
        inputEl.value = '看看这张图';
        await sandbox.runGraphHarness('normal');
        if (sentBodies.length !== 0) throw new Error('空画布非创建指令不应发出 review 请求');
        if (runCtx('harnessHistory.length') !== 0) throw new Error('前置拦截留下了孤立用户气泡');
        if (inputEl.value !== '看看这张图') throw new Error('拦截后指令未回填输入框');

        // 2. 空画布纯创建指令：放行并携带 empty_create=true、pure_chat=false
        inputEl.value = '帮我在画布上新建两个导数节点';
        await sandbox.runGraphHarness('normal');
        if (sentBodies.length !== 1) throw new Error('空画布纯创建指令未发出请求');
        if (sentBodies[0].empty_create !== true || sentBodies[0].pure_chat !== false) {
          throw new Error('纯创建载荷标志不对：' + JSON.stringify({ empty_create: sentBodies[0].empty_create, pure_chat: sentBodies[0].pure_chat }));
        }
        const userBubbles = runCtx('JSON.stringify(harnessHistory.filter(function (e) { return e.role === "user"; }).map(function (e) { return e.content; }))');
        if (JSON.parse(userBubbles).length !== 1) throw new Error('正常发出的纯创建应记录 1 条用户气泡：' + userBubbles);

        // 3. 短追问继承上一轮 pureChat：'举个例子' 单独不命中问答词，结合上文判纯问答
        liveState.customNodes = [{ id: 'k1', kind: 'human_note', label: '导数', content: 'x' }];
        runCtx('harnessHistory = [{ role: "user", content: "什么是导数" }, { role: "assistant", summary: "导数是瞬时变化率", phase: "normal", pureChat: true, decision: "keep" }];');
        inputEl.value = '举个例子';
        await sandbox.runGraphHarness('normal');
        const bFollow = sentBodies[sentBodies.length - 1];
        if (bFollow.pure_chat !== true) throw new Error('纯问答后的短追问未继承 pure_chat=true');

        // 对照：上一轮是改图（pureChat=false）时，同一短追问不强行转纯问答
        runCtx('harnessHistory[harnessHistory.length - 1].pureChat = false; harnessHistory[harnessHistory.length - 1].phase = "normal";');
        inputEl.value = '举个例子';
        await sandbox.runGraphHarness('normal');
        const bAfterEdit = sentBodies[sentBodies.length - 1];
        if (bAfterEdit.pure_chat !== false) throw new Error('改图轮之后的短追问不应误判 pure_chat=true');
      });
      return true;
    } finally {
      sandbox.document.getElementById = savedGEBI;
      sandbox.fetch = savedFetch;
      delete sandbox.__p15State;
      runCtx(`
        _harnessGraphState = globalThis.__p15Orig.state;
        _graphNodes = globalThis.__p15Orig.nodes;
        buildHarnessSnapshot = globalThis.__p15Orig.snap;
        _resolveHarnessFocus = globalThis.__p15Orig.focus;
        _harnessFetchContinent = globalThis.__p15Orig.continent;
        delete globalThis.__p15Orig;
      `);
      runCtx('harnessHistory = ' + (prevHistory || '[]') + '; harnessSingleEvalId = null; harnessBusy = false;');
    }
  });
  await drain();

  check('P2-4 统一时间线撤销：无可撤记录返回 false，调用方不误报成功', () => {
    const diffSrc = bundleChunk('graph-history-diff.js');
    const applySrc = bundleChunk('harness-apply.js');
    const runSrc = bundleChunk('harness-run.js');
    if (!/if\s*\(\s*graphHistoryCursor\s*<=\s*0\s*\)\s*return\s+false/.test(diffSrc)) {
      throw new Error('_undoGraphAction 在 graphHistoryCursor<=0 时未返回 false');
    }
    if (!/didUndo\s*===\s*false/.test(applySrc) || !/didUndo\s*===\s*false/.test(runSrc)) {
      throw new Error('harness 撤销入口未检查 didUndo === false');
    }
    return true;
  });
  await drain();
}
