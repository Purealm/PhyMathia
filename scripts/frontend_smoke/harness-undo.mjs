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
import { check, sandbox, bundleChunk, withStubs, drain } from './_runner.mjs';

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
