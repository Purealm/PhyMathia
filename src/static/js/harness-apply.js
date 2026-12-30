// ===== PhyMathia 图编辑 harness：应用操作与建议（含 window 导出）=====

  // ===== 应用结果三态（步骤 1，2026-12-11）=====
  // applied：真的改了图，op 是「生效后的操作」（输入口顺延/edge_key 已回写）；
  // skipped：目标已存在或不存在，画布一字未动——绝不能进撤销记录，否则撤销会按
  //          「模型请求的操作」回滚，删掉/改掉本来就在的节点与连线；
  // failed：前置条件缺失（缺 id/边 key、配方库不可用），同样没动图。
  // 调用方（_applyOps）只把 applied 的 op 写进 harnessLastAppliedOps / checkpoint /
  // 批次上报——这三处正是「撤销上一条」「撤销本次」「时间线回滚」的数据源。
  // 铁则：skipped/failed 分支必须零副作用（不落墓碑、不动端口计数），否则「全批都
  // 没生效」时画布会带着半截改动返回。
  function _harnessOpApplied(op) { return { status: 'applied', op: op }; }
  function _harnessOpSkipped(op) { return { status: 'skipped', op: op }; }
  function _harnessOpFailed(op) { return { status: 'failed', op: op }; }

  // P0-1：端点存在性判定（已有图节点 nodeById 或本批前面已建进 state.customNodes 的节点）。
  // 供 add_edge / create_eval_node 在任何副作用发生前预校验。
  function _harnessNodeKnown(id, state, nodeById) {
    if (!id) return false;
    if (state && state.harnessDeleted && state.harnessDeleted[id]) return false;
    if (nodeById && typeof nodeById.has === 'function' && nodeById.has(id)) return true;
    return !!(state && Array.isArray(state.customNodes) && state.customNodes.some(node => node && node.id === id));
  }

  function _applyOneHarnessOp(op, state, nodeById) {
    const opName = op.op || op.type || '';
    // ---- 配方库操作（P3 创造模式）：落前端配方库（localStorage＋服务端镜像），不动图 ----
    if (opName === 'create_recipe' || opName === 'update_recipe' || opName === 'delete_recipe') {
      if (typeof getUserRecipes !== 'function' || typeof setUserRecipes !== 'function') return _harnessOpFailed(op);
      const list = getUserRecipes();
      if (opName === 'create_recipe' && op.recipe) {
        const created = { ...op.recipe, createdAt: Date.now(), updatedAt: Date.now() };
        setUserRecipes([...list.filter(item => item.id !== created.id), created]);
      } else if (opName === 'update_recipe' && op.recipe && op.recipe_id) {
        const prev = list.find(item => item.id === op.recipe_id);
        if (!prev) return _harnessOpSkipped(op);
        const updated = { ...op.recipe, id: op.recipe_id,
          createdAt: (prev && prev.createdAt) || Date.now(), updatedAt: Date.now() };
        const savedList = setUserRecipes(list.map(item => item.id === op.recipe_id ? updated : item));
        const appliedRecipe = (Array.isArray(savedList) ? savedList.find(item => item && item.id === op.recipe_id) : null)
          || (typeof normalizeRecipeInput === 'function' ? normalizeRecipeInput(updated) : updated);
        if (typeof _recipeRefreshAddPanel === 'function') _recipeRefreshAddPanel();
        return _harnessOpApplied({
          ...op,
          applied_recipe: appliedRecipe ? JSON.parse(JSON.stringify(appliedRecipe)) : undefined,
          prev_recipe: op.prev_recipe ? op.prev_recipe : JSON.parse(JSON.stringify(prev)),
        });
      } else if (opName === 'delete_recipe' && op.recipe_id) {
        if (!list.some(item => item.id === op.recipe_id)) return _harnessOpSkipped(op);
        setUserRecipes(list.filter(item => item.id !== op.recipe_id));
      } else {
        return _harnessOpSkipped(op);
      }
      if (typeof _recipeRefreshAddPanel === 'function') _recipeRefreshAddPanel();
      return _harnessOpApplied(op);
    }
    const name = op.op || op.type || '';
    if (name === 'restore_node') {
      const node = JSON.parse(JSON.stringify(op.node || {}));
      const id = op.id || node.id;
      const local = node._undoLocal;
      delete node._undoLocal;
      node.id = id;
      if (!id) return _harnessOpFailed(op);
      state.customNodes = (state.customNodes || []).filter(item => item.id !== id);
      if (!local || local.custom) state.customNodes.push(node);
      if (local) {
        for (const key of ['harnessNodeOverrides', 'harnessDeleted', 'positions', 'sizes', 'pinned', 'inputPortCounts']) {
          state[key] = state[key] || {};
          const saved = local.fields[key] || {};
          if (Object.prototype.hasOwnProperty.call(saved, 'value')) state[key][id] = saved.value;
          else delete state[key][id];
        }
      } else {
        delete state.harnessDeleted[id];
      }
      return _harnessOpApplied(op);
    }
    if (name === 'create_eval_node') {
      const id = op.assigned_id || op.id || op.temp_id;
      if (!id) return _harnessOpSkipped(op);
      const parts = _edgeParts(op.edge_key || op.key);
      const from = parts ? parts.from : (op.target_node_id || op.target || op.from);
      // P0-1：from 指定了就必须真实存在，且在 _prepareHarnessNodeReuse / push 之前判定；
      // from 留空仍允许独立创建评价节点（from 可选的既有语义不变）。
      if (from && !_harnessNodeKnown(from, state, nodeById)) return _harnessOpSkipped(op);
      if (!_prepareHarnessNodeReuse(id, state)) return _harnessOpSkipped(op);
      const pos = _previewNodePosition(id) || _nextNodePosition(state.customNodes.length);
      state.customNodes.push(_newAiEvalNode(id, op, pos));
      const to = parts ? parts.to : id;
      if (from && to) {
        const fromPort = (parts ? parts.fromPort : op.fromPort) || 'out-0';
        const toPort = (parts ? parts.toPort : op.toPort) || 'in-0';
        const key = _edgeKey({ from, fromPort, to, toPort });
        if (!state.connections.some(edge => _edgeKey(edge) === key)) {
          state.connections.push({
            from,
            fromPort,
            to,
            toPort,
            type: 'custom',
            custom: true,
            relation: '评价',
            label: '评价',
          });
          state.removedEdges = (state.removedEdges || []).filter(item => item !== key);
        }
      }
      return _harnessOpApplied(op);
    }
    if (name === 'create_node') {
      const id = op.assigned_id || op.id || op.temp_id;
      if (!_prepareHarnessNodeReuse(id, state)) return _harnessOpSkipped(op);
      const pos = _previewNodePosition(id) || _nextNodePosition(state.customNodes.length);
      state.customNodes.push(_newHarnessNode(id, op, pos));
      return _harnessOpApplied(op);
    }
    if (name === 'update_node') {
      const patch = op.patch || {};
      const customNode = state.customNodes.find(item => item.id === op.id);
      if (customNode) {
        const isUndo = !!(op._undo || op.restore_missing || op.reason === '撤销上一步修改');
        if (patch.label != null || patch.title != null) {
          const label = String((patch.label ?? patch.title) || customNode.label || customNode.title || '');
          customNode.label = label;
        }
        if (patch.content != null) {
          customNode.content = String(patch.content || '');
          if (!isUndo || Object.prototype.hasOwnProperty.call(customNode, 'summary')) {
            customNode.summary = customNode.content.slice(0, 120);
          }
        }
        if (patch.formula != null) {
          customNode.formula = String(patch.formula || '');
          if (!isUndo || Object.prototype.hasOwnProperty.call(customNode, 'formulas')) {
            customNode.formulas = customNode.formula ? [customNode.formula] : [];
          }
        }
        if (patch.status != null) customNode.status = String(patch.status || '');
        if (op.restore_missing && typeof op.restore_missing === 'object') {
          Object.keys(op.restore_missing).forEach(k => {
            if (!Object.prototype.hasOwnProperty.call(customNode, k)) {
              customNode[k] = JSON.parse(JSON.stringify(op.restore_missing[k]));
            }
          });
        }
        return _harnessOpApplied(op);
      }
      const allNodes = typeof window.getGraphViewNodes === 'function' ? window.getGraphViewNodes() : [];
      const target = allNodes.find(item => item.id === op.id);
      if (target) {
        state.harnessNodeOverrides = state.harnessNodeOverrides || {};
        const ov = state.harnessNodeOverrides[op.id] || {};
        if (patch.label != null || patch.title != null) {
          ov.label = String((patch.label ?? patch.title) || target.label || target.title || ov.label || '');
        }
        if (patch.content != null) ov.content = String(patch.content || '');
        if (patch.formula != null) ov.formula = String(patch.formula || '');
        if (patch.status != null) ov.status = String(patch.status || '');
        state.harnessNodeOverrides[op.id] = ov;
        return _harnessOpApplied(op);
      }
      // 目标不存在：没有可改的东西（原实现静默空转，却把这条 op 记进撤销记录，
      // 撤销时后端找不到节点前态会报「缺少节点的撤销前态」）。
      return _harnessOpSkipped(op);
    }
    if (name === 'delete_node') {
      const id = op.id;
      if (!id) return _harnessOpFailed(op);
      const known = nodeById.has(id) || (state.customNodes || []).some(node => node.id === id);
      // 不存在的节点不该落删除墓碑：墓碑是「本机删了、远端别再合并回来」的凭据，
      // 给一个从未存在的 id 落墓碑只会让撤销无从恢复。
      if (!known) return _harnessOpSkipped(op);
      state.customNodes = state.customNodes.filter(node => node.id !== id);
      state.connections = state.connections.filter(edge => edge.from !== id && edge.to !== id);
      state.harnessDeleted[id] = true;
      if (state.harnessNodeOverrides) delete state.harnessNodeOverrides[id];
      delete state.positions[id];
      delete state.sizes[id];
      delete state.pinned[id];
      delete state.inputPortCounts[id];
      if (state.inputPortNames) delete state.inputPortNames[id];
      return _harnessOpApplied(op);
    }
    if (name === 'add_edge') {
      const parts = _edgeParts(op.edge_key || op.key);
      const from = parts ? parts.from : op.from;
      const to = parts ? parts.to : op.to;
      if (!from || !to) return _harnessOpSkipped(op);
      // P0-1：两端都必须存在（含本批前面刚建的节点），在模块输入口顺延/端口计数改动之前拦截。
      if (!_harnessNodeKnown(from, state, nodeById) || !_harnessNodeKnown(to, state, nodeById)) {
        const fp0 = (parts ? parts.fromPort : op.fromPort) || 'out-0';
        const tp0 = (parts ? parts.toPort : op.toPort) || 'in-0';
        const key0 = _edgeKey({ from, fromPort: fp0, to, toPort: tp0 });
        return _harnessOpSkipped(Object.assign({}, op, { from, to, edge_key: key0, key: key0 }));
      }
      const fromPort = (parts ? parts.fromPort : op.fromPort) || 'out-0';
      let toPort = (parts ? parts.toPort : op.toPort) || 'in-0';
      const targetNode = nodeById.get(to) || (state.customNodes || []).find(item => item.id === to);
      const targetKind = targetNode ? targetNode.kind : '';
      let free = null;
      if (targetKind === 'module' && typeof window.freeModuleInputPort === 'function') {
        free = window.freeModuleInputPort(state, to, toPort);
        toPort = free.port;
      }
      const key = _edgeKey({ from, fromPort, to, toPort });
      // 生效态：端口可能被顺延，edge_key/key 必须一起回写成真实落点。撤销（后端
      // build_inverse_ops 的 _operation_edge_key、这里的 _edgeParts）都是 key 优先，
      // 只改 toPort/from/to 仍会按旧口删边——10-03「连线不存在」就是这么来的。
      const eff = Object.assign({}, op, { from, to, fromPort, toPort, edge_key: key, key });
      if (state.connections.some(edge => _edgeKey(edge) === key)) return _harnessOpSkipped(eff);
      if (free) {
        state.inputPortCounts = state.inputPortCounts || {};
        // T263：具名输入声明时附加口数以声明数为基（同批新建的节点走 customNodes 兜底查找）
        const baseInputs = (targetNode && typeof _nodeBaseInputPortCount === 'function')
          ? _nodeBaseInputPortCount(targetNode)
          : 1;
        state.inputPortCounts[to] = Math.max(state.inputPortCounts[to] || 0, Math.max(0, free.index - baseInputs + 1));
      }
      state.connections.push({
        from,
        fromPort,
        to,
        toPort,
        type: 'custom',
        custom: true,
        relation: String(op.relation || ''),
        label: String(op.label || ''),
      });
      state.removedEdges = (state.removedEdges || []).filter(item => item !== key);
      return _harnessOpApplied(eff);
    }
    if (name === 'remove_edge') {
      const key = op.edge_key || op.key;
      if (!key) return _harnessOpSkipped(op);
      state.connections = state.connections.filter(edge => _edgeKey(edge) !== key);
      // 墓碑照落：默认边（graphView.defaultEdges）不在 connections 里，删它靠的就是
      // 这条墓碑；逆操作那边「before 快照里没这条边」时自然不生成 add_edge。
      state.removedEdges = Array.from(new Set([...(state.removedEdges || []), key]));
      return _harnessOpApplied(op);
    }
    if (name === 'update_edge') {
      const key = op.edge_key || op.key;
      const edge = state.connections.find(item => _edgeKey(item) === key);
      if (!edge) return _harnessOpSkipped(op);
      const patch = op.patch || {};
      if (patch.relation != null) edge.relation = String(patch.relation || '');
      if (patch.label != null) edge.label = String(patch.label || '');
      return _harnessOpApplied(op);
    }
    return _harnessOpSkipped(op);
  }

  async function _generateHarnessCreatedContent(ops) {
    const ids = (ops || []).filter(op => (op.op || op.type) === 'create_node').map(op => op.assigned_id || op.id || op.temp_id).filter(Boolean);
    const workflowIds = [];
    for (const id of ids) {
      const node = (typeof window.getGraphViewNodes === 'function' ? window.getGraphViewNodes() : []).find(item => item.id === id);
      if (!node) continue;
      if (node.kind === 'relation' && typeof window.generateRelationNode === 'function') {
        // T280：Φ 在工作流跑动期间补建联系节点，必须带 fromPhi 直通忙碌排队
        window.generateRelationNode(id, { fromPhi: true });
      } else if (node.kind === 'module' || node.kind === 'blank' || node.kind === 'summary' || (node.kind === 'answer' && !node.manual)) {
        workflowIds.push(id);
      }
    }
    if (workflowIds.length) {
      if (typeof window.runWorkflowNodes === 'function') {
        await window.runWorkflowNodes(workflowIds);
      } else if (typeof window.runWorkflowNode === 'function') {
        for (const id of workflowIds) await window.runWorkflowNode(id, true);
      }
    }
  }

  function _collectHarnessNodeOps(ops) {
    const map = {};
    for (const op of ops || []) {
      const name = op.op || op.type || '';
      if (name === 'create_node') {
        const id = op.assigned_id || op.id || op.temp_id;
        if (!id) continue;
        map[id] = { kind: op.kind || '', label: op.label || '', content: op.content || op.summary || '', formula: op.formula || '', moduleKey: op.module_key || op.moduleKey || '' };
      } else if (name === 'update_node') {
        const id = op.id;
        if (!id) continue;
        const patch = op.patch || {};
        const cur = map[id] || { kind: '', label: '', content: '', formula: '', moduleKey: '' };
        if (patch.label != null) cur.label = String(patch.label);
        if (patch.title != null && !cur.label) cur.label = String(patch.title);
        if (patch.content != null) cur.content = String(patch.content);
        if (patch.formula != null) cur.formula = String(patch.formula);
        if (patch.module_key != null) cur.moduleKey = String(patch.module_key);
        map[id] = cur;
      }
    }
    return map;
  }

  // Φ 改动过的节点里带的公式同步进公式速查。2026-10-23 知识点节点退役前，这里还会
  // 把 kind=knowledge 的节点写成知识库条目——那条路随节点一起删除。
  function _syncHarnessFormulas(ops) {
    try {
      const sessionId = _sessionId();
      const touched = _collectHarnessNodeOps(ops);
      const ids = Object.keys(touched);
      if (!ids.length) return;
      const nodes = (typeof window.getGraphViewNodes === 'function') ? window.getGraphViewNodes() : [];
      const byId = {};
      nodes.forEach(n => { byId[String(n.id)] = n; });
      const state = _harnessGraphState() || {};
      const overrides = state.harnessNodeOverrides || {};
      const finalData = {};
      ids.forEach(id => {
        const n = byId[id] || {};
        const ov = overrides[id] || {};
        const t = touched[id] || {};
        finalData[id] = {
          kind: n.kind || t.kind || '',
          label: String(n.label || n.title || ov.label || t.label || ''),
          content: String(n.content || n.summary || ov.content || t.content || ''),
          formula: String(n.formula || ov.formula || t.formula || ''),
          moduleKey: String(n.moduleKey || n.module_key || ov.module_key || t.moduleKey || ''),
        };
      });
      const formulas = [];
      Object.keys(finalData).forEach(id => {
        const d = finalData[id];
        if (!d.formula) return;
        formulas.push({ latex: d.formula, concept: d.label || d.kind || '公式', meaning: '', meaningSource: 'local', topic: '', related: [], sessionId: sessionId, messageId: '', moduleKey: d.moduleKey || d.kind || '', createdAt: Date.now() });
      });
      if (formulas.length && typeof saveFormulasToServer === 'function') saveFormulasToServer(formulas).catch(() => {});
      if (formulas.length && typeof refreshKnowledgePanelIfOpen === 'function') refreshKnowledgePanelIfOpen();
    } catch (e) {
      console.warn('Harness formula sync failed:', e);
    }
  }

  // 配方依赖预检（2026-10-09，全路径守卫）：按操作顺序在「实时配方库」上推演——
  // create_recipe 入册、delete_recipe 出册，任何 create_node.recipe_id /
  // update_recipe.recipe_id 不在当前册上就整批拒绝（返回失败文案；空串＝通过）。
  // 覆盖图指纹管不到的两件事：建议生成后配方被外部编辑/删除；同批「先删后建」的引用。
  // 只在 _applyOps 一处调用，所有应用路径（应用全部/应用所选/历史保留/撤销回放）统一生效。
  function _harnessRecipePreflight(ops) {
    const list = (ops || []).filter(op => op
      && ['create_recipe', 'update_recipe', 'delete_recipe', 'create_node'].includes(op.op || op.type || ''));
    if (!list.length) return '';
    if (typeof getUserRecipes !== 'function') return '配方库不可用，无法应用配方相关操作';
    const available = new Set(getUserRecipes().map(recipe => String((recipe && recipe.id) || '')));
    for (const op of list) {
      const name = op.op || op.type || '';
      if (name === 'create_recipe') {
        const createdId = String(op.recipe_id || op.recipeId || (op.recipe && op.recipe.id) || '');
        if (createdId) available.add(createdId);
        continue;
      }
      if (name === 'create_node') {
        const ref = String(op.recipe_id || op.recipeId || '');
        if (!ref) continue; // 普通节点（后端会给空 recipe_id）：与配方无关
        if (!available.has(ref)) return '要放置的配方不存在或已被删除，请重新生成建议后再应用';
        continue;
      }
      const rid = String(op.recipe_id || op.recipeId || (op.recipe && op.recipe.id) || '');
      if (!rid) return '操作缺少配方 ID，无法应用';
      if (name === 'delete_recipe') {
        if (!available.has(rid)) return '要删除的配方已不存在，请重新生成建议后再应用';
        available.delete(rid);
        continue;
      }
      // update_recipe：目标必须在实时库里（本批 create_recipe 创建的也算）
      if (!available.has(rid)) return '要修改的配方不存在或已被删除，请重新生成建议后再应用';
    }
    return '';
  }

  // reportMode（T96 会话事件日志）：'all' 应用全部 / 'selected' 应用所选 /
  // 'keep' 历史建议「保留修改」——要上报成 applied 批次；null＝调用方明确不上报
  // （对话式撤销应用的 inverse 操作，是回滚不是应用）。默认 'all' 兜住所有旧调用点。
  // eventIdOverride：从历史条目应用（keep）时传该条的 eventId——harnessResult 是
  // 「当前」结果，套在旧条目上会把归因错挂到别次请求（T96 归因链不能静默断/错）。
  let _harnessApplyInFlight = false;

  async function _applyOps(ops, cleanupEval, reportMode = 'all', eventIdOverride = '', batchOpts = null) {
    if (!ops.length) return false;
    if (_harnessApplyInFlight) {
      _setHarnessStatus('正在应用修改，请稍候…', 'running');
      return false;
    }
    const sessionId = _sessionId();
    const state = _harnessGraphState();
    if (!state) return false;
    // T88 防重入（校验之后、动图之前）：本批建议已应用过就挡住——同批 ops 再空跑一次
    // 会导致重复应用。要重来先撤销或重新生成建议。
    if (harnessResultApplied) {
      _setHarnessStatus('这条建议已经应用过：需要重来请先点「撤销本次」，或重新生成建议', 'error');
      return false;
    }
    // 配方依赖预检（全路径，2026-10-09）：必须在动图/动配方库之前，对实时配方库按序
    // 判定（含 update/delete 目标缺失＝明确报错而不是静默空转）；失败整批拒绝。
    const recipeBlock = _harnessRecipePreflight(ops);
    if (recipeBlock) {
      _setHarnessStatus(recipeBlock, 'error');
      return false;
    }
    _harnessApplyInFlight = true;
    try {
    const before = JSON.parse(JSON.stringify(state));
    const preIssues = (typeof window.scanGraphConsistency === 'function') ? window.scanGraphConsistency() : [];
    const nodeById = new Map(_graphNodes().map(node => [node.id, node]));
    // 步骤 1（2026-12-11）：先在副本上跑一遍，拿到「实际生效的操作」再决定提交。
    const work = JSON.parse(JSON.stringify(state));
    work.customNodes = Array.isArray(work.customNodes) ? work.customNodes : [];
    work.connections = Array.isArray(work.connections) ? work.connections : [];
    work.harnessDeleted = work.harnessDeleted || {};
    work.harnessNodeOverrides = work.harnessNodeOverrides || {};
    work.removedEdges = Array.isArray(work.removedEdges) ? work.removedEdges : [];
    work.positions = work.positions || {};
    work.sizes = work.sizes || {};
    work.pinned = work.pinned || {};
    work.inputPortCounts = work.inputPortCounts || {};
    const hasRecipeOps = ops.some(op => ['create_recipe', 'update_recipe', 'delete_recipe'].includes(op.op || op.type || ''));
    const recipesBefore = hasRecipeOps && typeof getUserRecipes === 'function' ? getUserRecipes().slice() : null;
    const results = ops.map(op => _applyOneHarnessOp(op, work, nodeById));
    const appliedOps = results.filter(item => item && item.status === 'applied').map(item => item.op);
    // P0-1：与 appliedOps 一一对应的「本次传入数组下标」，分段时经 batchOpts.indices
    // 换算回 entry.operations 的原始下标——被 skipped 的 op 绝不记进 entry.appliedOps。
    const appliedPositions = [];
    results.forEach((item, idx) => {
      if (item && item.status === 'applied') appliedPositions.push(idx);
    });
    const skippedCount = results.length - appliedOps.length;
    if (!appliedOps.length) {
      // 一条都没生效：画布一字未动（skipped/failed 分支保证零副作用），不动撤销点、
      // 不落盘、不上报——上一条真实批次的「撤销上一条/撤销本次」必须照旧可用。
      _setHarnessStatus('这 ' + ops.length + ' 条都没有生效：目标已存在或节点/连线不存在，画布未改动', 'warning');
      return false;
    }
    harnessLastAppliedOps = appliedOps.slice();
    harnessLastAppliedBeforeSnapshot = _harnessUndoSnapshot(state);
    const targetEntry = (batchOpts && batchOpts.entry)
      ? batchOpts.entry
      : (typeof _harnessCurrentOpsEntry === 'function' ? _harnessCurrentOpsEntry() : null);
    const entryId = (targetEntry && targetEntry.id) || eventIdOverride || (harnessResult && (harnessResult.eventId || harnessResult.event_id)) || '';
    const resultSummary = (targetEntry && (targetEntry.summary || targetEntry.content)) || (harnessResult && harnessResult.summary) || '';
    const targetEventId = (targetEntry && targetEntry.eventId) || (harnessResult && (harnessResult.eventId || harnessResult.event_id)) || '';
    const effectivePhase = (targetEntry && targetEntry.phase) || harnessPhase;
    const phiSessionId = (typeof _phiId === 'function' ? _phiId() : '') || '';
    if (typeof window.pushGraphUndo === 'function') {
      window.pushGraphUndo(false, {
        source: reportMode === null ? 'undo' : 'phi',
        summary: resultSummary || 'Φ 修改',
        entryId,
        phiSessionId,
        appliedOps,
        ...(Array.isArray(recipesBefore) ? { recipesSnapshot: recipesBefore } : {}),
        // D-L5-4：同一 Φ 建议卡分段点「应用本段」合并进同一条时间线记录
        mergeByEntryId: !!(batchOpts && batchOpts.segment && entryId),
      });
    }
    Object.assign(state, work);
    state.customNodes = Array.isArray(state.customNodes) ? state.customNodes : [];
    state.connections = Array.isArray(state.connections) ? state.connections : [];
    state.harnessDeleted = state.harnessDeleted || {};
    state.harnessNodeOverrides = state.harnessNodeOverrides || {};
    state.removedEdges = Array.isArray(state.removedEdges) ? state.removedEdges : [];
    state.positions = state.positions || {};
    state.sizes = state.sizes || {};
    state.pinned = state.pinned || {};
    state.inputPortCounts = state.inputPortCounts || {};
    if (effectivePhase === 'apply' && cleanupEval) {
      const evalIds = state.customNodes.filter(node => node.kind === 'ai_eval').map(node => node.id);
      evalIds.forEach(id => {
        state.customNodes = state.customNodes.filter(node => node.id !== id);
        state.connections = state.connections.filter(edge => edge.from !== id && edge.to !== id);
        state.harnessDeleted[id] = true;
        delete state.positions[id];
        delete state.sizes[id];
        delete state.pinned[id];
        delete state.inputPortCounts[id];
        if (state.inputPortNames) delete state.inputPortNames[id];
      });
    }
    // A-5：退役 harnessCheckpoint 作为撤销源（不再写入新 checkpoint，统一走 T365 时间线）。
    // recipesBefore 仍经 _reportHarnessApplied 上报审计日志。
    if (typeof window.saveGraphState === 'function') window.saveGraphState(sessionId, state);
    if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
    // T96：图已落盘且已推服务端，异步上报这条应用批次（before＝上面的应用前深拷贝，
    // 是时间线「撤回到此」的恢复数据源）。fire-and-forget：事件日志是审计副产物，
    // 失败只 console.warn，绝不打扰应用主流程。
    if (reportMode) {
      _reportHarnessApplied({
        reportMode,
        ops: appliedOps,
        before,
        // T101：配方库前态随批次上报（该批动过配方才非 null）——跨批次时间线
        // 回滚据此还原配方库，与单槽 checkpoint 的 recipesBefore 兜底同口径
        recipesBefore,
        summary: resultSummary,
        // review 响应里是 snake_case 的 event_id（harnessResult 直接存原始 result），
        // 驼峰 eventId 留给注入/旧形态，历史条目统一存 eventId；都认，别让归因链静默断掉
        eventId: eventIdOverride || targetEventId,
      });
    }
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    _setHarnessStatus(
      (effectivePhase === 'apply'
        ? '已应用建议并清理 AI 评价节点'
        : '已应用 ' + appliedOps.length + ' 条修改')
        // 跳过的是「本来就在/目标不在」的操作，必须如实告知一句，否则用户以为
        // 这批都改了（跳过条数不进撤销记录，见 _applyOneHarnessOp 的三态注释）。
        + (skippedCount > 0 ? '（跳过 ' + skippedCount + ' 条：目标已存在或不存在）' : ''),
      'ok'
    );
    harnessPhiCelebrate = true;
    _setPhiMode('celebrate');
    window.setTimeout(() => {
      if (!harnessBusy) _setPhiMode(harnessPhiError ? 'error' : 'idle');
    }, 2600);
    // T122：独立结果区已取消。「已应用修改」改由状态行承担（上面 _setHarnessStatus），
    // 操作按钮行的禁用态与防重入标志在下面照旧处理。
    // T88：本批已应用——置位防重入标志并禁用两个应用按钮（「撤销本次」保持可用，
    // 用户撤销后可重新应用同批建议）。只用 getElementById＋属性赋值：回归脚本的
    // element() 桩没有 toggleAttribute/closest。
    // 阶段1-3 段应用（batchOpts.segment）：不置 T88 标志——其余段还要继续应用，
    // 防重入改由 entry.appliedOps 索引承担；并把指纹重新锚到应用后的新版本
    //（这次变更来自我们自己的应用，属「认可的变更」，与试用认领同一精神）。
    if (batchOpts && batchOpts.segment) {
      const entry = batchOpts.entry;
      if (entry) {
        const passedIndices = Array.isArray(batchOpts.indices) ? batchOpts.indices : [];
        const realIndices = appliedPositions.map(p => passedIndices[p]).filter(i => typeof i === 'number' && i >= 0);
        entry.appliedOps = Array.from(new Set(
          (Array.isArray(entry.appliedOps) ? entry.appliedOps : []).concat(realIndices)
        )).sort((a, b) => a - b);
        // 绑定以条目自身为准（步骤 07A：未绑会话也可对当前画布改图）；刷新后
        // harnessResult 为空时分段应用同样要把指纹锚到应用后的新版本，否则第二段被拒。
        const liveBinding = (harnessResult && harnessResult._binding) || entry._binding || null;
        if (liveBinding) {
          const targetSid = liveBinding.targetCanvasId || liveBinding.sessionId || _sessionId() || _harnessBoundSid();
          const freshVersion = _harnessGraphVersion(targetSid);
          liveBinding.graphVersion = freshVersion;
          if (harnessResult && harnessResult._binding) harnessResult._binding.graphVersion = freshVersion;
          entry._binding = liveBinding;
        }
        const remaining = (entry.operations || []).length - entry.appliedOps.length;
        if (remaining <= 0) {
          entry.decision = 'keep';
          entry.appliedAt = Date.now();
          harnessResultApplied = true;
          const applySelectedBtn = document.getElementById('graphHarnessApplySelectedBtn');
          if (applySelectedBtn) applySelectedBtn.disabled = true;
          const applyAllBtn = document.getElementById('graphHarnessApplyAllBtn');
          if (applyAllBtn) applyAllBtn.disabled = true;
        }
        // 段内也可能有被跳过的条目（重复边/目标不存在）：以真生效的条数报数
        _setHarnessStatus('已应用本段 ' + appliedOps.length + ' 条'
          + (remaining > 0 ? '，剩余 ' + remaining + ' 条可继续应用其它段' : '，全部段已应用'), 'ok');
        if (typeof _saveHarnessHistory === 'function') _saveHarnessHistory().then(_renderHarnessChat);
      }
    } else {
      harnessResultApplied = true;
      if (targetEntry && reportMode && (!targetEntry.decision || targetEntry.decision === 'pending')) {
        targetEntry.decision = 'keep';
        targetEntry.appliedAt = Date.now();
        if (typeof _saveHarnessHistory === 'function') _saveHarnessHistory().then(_renderHarnessChat);
      }
      const applySelectedBtn = document.getElementById('graphHarnessApplySelectedBtn');
      if (applySelectedBtn) applySelectedBtn.disabled = true;
      const applyAllBtn = document.getElementById('graphHarnessApplyAllBtn');
      if (applyAllBtn) applyAllBtn.disabled = true;
    }
    setTimeout(() => {
      if (sessionId !== _sessionId()) return;
      // 只给「真建出来」的节点跑内容生成/公式同步：被跳过的 create_node 画布里没有它
      Promise.resolve(_generateHarnessCreatedContent(appliedOps)).catch(() => {}).then(() => {
        if (sessionId === _sessionId()) _syncHarnessFormulas(appliedOps);
      });
    }, 100);
    if (typeof window.scanGraphConsistency === 'function') {
      const postIssues = window.scanGraphConsistency();
      const sig = function (i) { return i.type + '|' + (i.nodeId || '') + '|' + (i.edgeKey || '') + '|' + (i.message || ''); };
      const preSigs = preIssues.map(sig);
      const newIssues = postIssues.filter(function (i) { return preSigs.indexOf(sig(i)) < 0; });
      if (newIssues.length) {
        _setHarnessStatus('⚠ 体检：本次修改后新增 ' + newIssues.length + ' 个问题（孤儿/断链/重复），可点工具栏体检查看', 'warning');
      }
    }
    // 主动体检芯片复检（2026-10-26）：图已变化，重新体检并更新/收起对话流顶部的
    // 芯片（fire-and-forget，与开面板触发同一入口）
    if (typeof runHarnessHealthCheck === 'function') runHarnessHealthCheck();
    return true;
    } finally {
      _harnessApplyInFlight = false;
    }
  }

  // 当前待应用批次的真实来源：刷新/切会话回来后 harnessResult 不落盘，绑定与操作
  // 都在最新待处理历史条目里（步骤 07A 后台回收与刷新后应用都靠这里）。旧注入
  // 测试/兼容路径没有待处理条目时仍回退 harnessResult。
  function _harnessPendingApplyContext() {
    const entry = typeof _harnessCurrentOpsEntry === 'function' ? _harnessCurrentOpsEntry() : null;
    if (entry) {
      return {
        entry,
        binding: entry._binding || (harnessResult && harnessResult._binding) || null,
        operations: Array.isArray(entry.operations) ? entry.operations : [],
      };
    }
    return {
      entry: null,
      binding: harnessResult && harnessResult._binding,
      operations: harnessResult && Array.isArray(harnessResult.operations) ? harnessResult.operations : [],
    };
  }

  function applyGraphHarness() {
    const ctx = _harnessPendingApplyContext();
    if (!_harnessCanApply(ctx.binding)) return;
    let ops = ctx.operations.slice();
    // 阶段1-3：分段批次里已应用过的段不再随「应用全部」重放（appliedOps 索引剔除）
    const currentEntry = ctx.entry || (typeof _harnessCurrentOpsEntry === 'function' ? _harnessCurrentOpsEntry() : null);
    const appliedIdx = currentEntry && Array.isArray(currentEntry.appliedOps) ? currentEntry.appliedOps : [];
    if (appliedIdx.length) ops = ops.filter((_, i) => appliedIdx.indexOf(i) < 0);
    if (!ops.length) {
      _setHarnessStatus('本批建议都已应用过：需要重来请先点「撤销本次」，或重新生成建议', 'ok');
      return;
    }
    _applyOps(ops, true, 'all', '', currentEntry ? { entry: currentEntry } : null);
  }

  function applySelectedGraphHarness() {
    const ctx = _harnessPendingApplyContext();
    if (!_harnessCanApply(ctx.binding)) return;
    const selected = _selectedOps();
    // null＝依赖缺失：_selectedOps 已给出「补勾依赖配方」的具体报错，这里必须原样
    // 返回，绝不能用下方「没有勾选任何操作」把它盖掉（空数组仍保留旧的空选语义）。
    if (selected === null) return;
    if (!selected.length) {
      _setHarnessStatus('没有勾选任何操作：勾选想保留的条目再点「应用所选」，或改用「应用全部」', 'error');
      return;
    }
    _applyOps(selected, false, 'selected', '', ctx.entry ? { entry: ctx.entry } : null);
  }

  // 阶段1-3（2026-10-19）大批拆段：只应用第 segIndex 段。分段边界与预览渲染同源，
  // 统一走 _harnessComputeSegments（不把新建节点与依赖它的操作拆到两段）。
  function applyHarnessSegment(segIndex) {
    if (phyIsReadonly()) { phyReadonlyBlock('应用本段'); return; }
    if (harnessBusy) { _setHarnessStatus('请等当前生成结束再应用。', 'ok'); return; }
    const entry = _harnessCurrentOpsEntry();
    if (!_harnessCanApply((entry && entry._binding) || (harnessResult && harnessResult._binding))) return;
    const ops = entry && Array.isArray(entry.operations) ? entry.operations : [];
    if (!ops.length) return;
    const segments = typeof _harnessComputeSegments === 'function'
      ? _harnessComputeSegments(ops)
      : [ops.map((_, i) => i)];
    const segIndexSafe = Math.max(0, Math.floor(Number(segIndex) || 0));
    const segIdx = segments[segIndexSafe] || [];
    if (!segIdx.length) return;
    const applied = Array.isArray(entry.appliedOps) ? entry.appliedOps : [];
    const fresh = segIdx.filter(i => applied.indexOf(i) < 0);
    if (!fresh.length) {
      _setHarnessStatus('这一段已经应用过了。', 'ok');
      return;
    }
    // 配方依赖并段：available 只以实时配方库（加本段/已应用段即将或已经落库的
    // create_recipe）为基准；本段引用、实时库没有、且 create_recipe 在未应用段的，
    // 把那条 create_recipe 拉进本段并排在 fresh 之前（保证预检按序先见配方）。
    const needRecipeIds = new Set();
    fresh.forEach(i => {
      const op = ops[i] || {};
      const rid = op.recipe_id || op.recipeId;
      if ((op.op || op.type) === 'create_node' && rid) needRecipeIds.add(String(rid));
    });
    const available = new Set(typeof getUserRecipes === 'function'
      ? getUserRecipes().map(r => String((r && r.id) || '')).filter(Boolean) : []);
    const addRecipeId = (op) => {
      const rid = op.recipe_id || (op.recipe && op.recipe.id);
      if (rid) available.add(String(rid));
    };
    fresh.forEach(i => { if ((ops[i] || {}).op === 'create_recipe' || (ops[i] || {}).type === 'create_recipe') addRecipeId(ops[i]); });
    applied.forEach(i => {
      const op = ops[i];
      if (op && (op.op || op.type) === 'create_recipe') addRecipeId(op);
    });
    const extraIdx = [];
    ops.forEach((op, i) => {
      if ((op.op || op.type) !== 'create_recipe' || applied.indexOf(i) >= 0 || fresh.indexOf(i) >= 0) return;
      const rid = op.recipe_id || (op.recipe && op.recipe.id);
      if (rid && needRecipeIds.has(String(rid)) && !available.has(String(rid))) {
        extraIdx.push(i);
        available.add(String(rid));
      }
    });
    const finalIdx = extraIdx.concat(fresh);
    _applyOps(finalIdx.map(i => ops[i]).filter(Boolean), false, 'selected', '',
      { segment: true, entry, indices: finalIdx });
  }

  function undoGraphHarness() {
    const boundSid = typeof _harnessBoundSid === 'function' ? _harnessBoundSid() : '';
    const curSid = typeof _sessionId === 'function' ? _sessionId() : '';
    if (boundSid && curSid && boundSid !== curSid) {
      const msg = '当前画布与 Φ 撤销目标不一致，请先切回目标画布';
      _setHarnessStatus(msg, 'error');
      if (typeof showToast === 'function') showToast(msg);
      return;
    }
    // P0-2：先核对统一时间线栈顶归属——栈顶是用户手改/无归属动作时不静默撤掉，
    // 也不提前清空 harnessLastAppliedOps（撤销失败/被拒时原撤销点必须保住）。
    if (typeof _peekGraphUndoMeta === 'function') {
      const peek = _peekGraphUndoMeta();
      if (!peek) {
        _setHarnessStatus('当前没有可撤销的历史记录', 'error');
        return;
      }
      if (!peek.isPhi) {
        const msg = '画布最新一步不是 Φ 已应用的修改（可能是手动编辑或其它操作），本次未撤销；请到「修改历史」手动回滚';
        _setHarnessStatus(msg, 'warning');
        if (typeof showToast === 'function') showToast('最新一步非 Φ 修改，未撤销');
        return;
      }
      const curPhiId = (typeof _phiId === 'function' ? _phiId() : '') || '';
      if (peek.phiSessionId && curPhiId && peek.phiSessionId !== curPhiId) {
        _setHarnessStatus('最新可撤销记录属于另一个 Φ 会话，本次未撤销', 'error');
        return;
      }
      Promise.resolve(window.undoGraphAction({ phiOnly: true, entryId: peek.entryId || '' })).then((didUndo) => {
        if (didUndo === false) {
          _setHarnessStatus('当前没有可撤销的历史记录（或栈顶已变化）', 'error');
          return;
        }
        harnessLastAppliedOps = [];
        harnessLastAppliedBeforeSnapshot = null;
        _afterPhiTimelineUndo();
      }).catch(() => {
        _setHarnessStatus('撤销失败，请从画布「修改历史」面板手动回滚', 'error');
      });
      return;
    }
    if (typeof window.undoGraphAction === 'function') {
      // A-5：退役 harnessCheckpoint 撤销源，统一走 T365 时间线撤销。
      Promise.resolve(window.undoGraphAction({ phiOnly: true })).then((didUndo) => {
        if (didUndo === false) {
          _setHarnessStatus('当前没有可撤销的历史记录', 'error');
          return;
        }
        harnessLastAppliedOps = [];
        harnessLastAppliedBeforeSnapshot = null;
        _afterPhiTimelineUndo();
      }).catch(() => {
        _setHarnessStatus('撤销失败，请从画布「修改历史」面板手动回滚', 'error');
      });
      return;
    }
    _setHarnessStatus('没有可撤销的统一时间线记录', 'error');
  }

  function _afterPhiTimelineUndo() {
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    _setHarnessStatus('已通过统一时间线撤销上一步修改', 'ok');
    harnessPhiCelebrate = true;
    _setPhiMode('celebrate');
    window.setTimeout(() => {
      if (!harnessBusy) _setPhiMode(harnessPhiError ? 'error' : 'idle');
    }, 2600);
    harnessResultApplied = false;
    const applySelectedBtn = document.getElementById('graphHarnessApplySelectedBtn');
    if (applySelectedBtn) applySelectedBtn.disabled = false;
    const applyAllBtn = document.getElementById('graphHarnessApplyAllBtn');
    if (applyAllBtn) applyAllBtn.disabled = false;
    _harnessEffectiveAppliedBatches().then(batches => {
      const last = batches.length ? batches[batches.length - 1] : null;
      if (last && Number(last.seq) > 0) return _reportHarnessUndo(Number(last.seq));
      return null;
    }).catch(() => {});
  }

  // ===== T96 会话事件日志：应用/撤销上报与撤销时间线（2026-09-30）=====
  // 后端按 Φ 会话把事件逐行追加到 logs/harness_events/<phiId>.jsonl，seq＝行号（稳定）。
  // 前端这里负责三件事：把应用批次（含无损前态）与撤销动作上报；从事件列表折叠出
  // 「当前有效批次」；时间线面板支持撤回到任意批次之前。上报一律 fire-and-forget：
  // 事件日志是审计副产物，失败只 console.warn，绝不打扰画布主流程。
  async function _reportHarnessApplied(opts) {
    const info = opts || {};
    const mode = info.reportMode || '';
    const phiId = (typeof _phiId === 'function' ? _phiId() : '') || '';
    if (!mode || !phiId) return; // 无 Φ 会话（匿名/旧数据）或调用方明确不上报
    try {
      await harnessFetchJson('/api/harness/graph/apply_report', {
        session_id: phiId,
        event_id: info.eventId || '',
        applied_ops: Array.isArray(info.ops) ? info.ops : [],
        before_snapshot: info.before || null,
        // T101：配方三件套批次的前态副本；空/非数组发 null（后端守卫同款，不落字段）
        recipes_before: Array.isArray(info.recipesBefore) && info.recipesBefore.length ? info.recipesBefore : null,
        mode,
        summary: info.summary || '',
      });
      // apply_report 不返回 seq（seq 是落盘后的行号），这里只留「已上报」标记；
      // 撤销折算一律现查 _harnessEffectiveAppliedBatches()，不依赖这个全局。
      harnessLastAppliedReport = { eventId: info.eventId || '' };
    } catch (err) {
      console.warn('[Harness] 应用批次上报失败（不影响画布）：', (err && err.message) || err);
    }
  }

  // undoneFromSeq＝被回滚的第一条 applied 事件的 seq。缺省（对话式「↩ 撤销上一条」
  // 的调用形态）时折算当前最后一条有效 applied——它回滚的就是那批；不折出来就不报，
  // 绝不硬造 seq（时间线宁可多等一次刷新，也不要假 undo 事件）。
  async function _reportHarnessUndo(undoneFromSeq) {
    const phiId = (typeof _phiId === 'function' ? _phiId() : '') || '';
    if (!phiId) return;
    let seq = Number(undoneFromSeq) || 0;
    if (seq <= 0) {
      try {
        const batches = await _harnessEffectiveAppliedBatches();
        seq = batches.length ? Number(batches[batches.length - 1].seq) || 0 : 0;
      } catch (err) {
        seq = 0;
      }
    }
    if (seq <= 0) return;
    try {
      await harnessFetchJson('/api/harness/graph/undo_report', { session_id: phiId, undone_from_seq: seq });
    } catch (err) {
      console.warn('[Harness] 撤销上报失败（不影响画布）：', (err && err.message) || err);
    }
  }

  // GET applied+undo 事件，按 seq 升序折叠出「当前有效批次」：applied 压栈；undo 把
  // seq >= undone_from_seq 的批次全弹出（后端口径：undo 之后新应用的批次 seq 更大，
  // 自然重新入栈）。返回数组按 seq 升序＝时间线从上到下的渲染顺序。
  async function _harnessEffectiveAppliedBatches() {
    const phiId = (typeof _phiId === 'function' ? _phiId() : '') || '';
    if (!phiId) return [];
    const url = '/api/harness/graph/events?session_id=' + encodeURIComponent(phiId)
      + '&types=applied,undo&limit=200';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (!data || data.status === 'error' || !Array.isArray(data.events)) throw new Error('响应缺 events');
    const stack = [];
    data.events.forEach(evt => {
      if (!evt || typeof evt !== 'object') return;
      if (evt.type === 'applied') {
        stack.push(evt);
      } else if (evt.type === 'undo') {
        const from = Number(evt.undone_from_seq) || 0;
        for (let i = stack.length - 1; i >= 0; i--) {
          if ((Number(stack[i].seq) || 0) >= from) stack.splice(i, 1);
        }
      }
    });
    return stack;
  }

  // 事件 ts：服务端落的是 epoch 秒（events.py 的 round(time.time(), 3)）；ISO 串
  // 也照收（防手写/旧数据）。坏值返回空串，行里就不显示时间。
  function _harnessUndoTimeText(ts) {
    let d = null;
    if (typeof ts === 'number' && isFinite(ts)) d = new Date(ts * 1000);
    else if (typeof ts === 'string' && ts) d = new Date(ts);
    if (!d || isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function _harnessUndoTimelineRowHtml(evt) {
    const seq = Number(evt.seq) || 0;
    const count = Number(evt.ops_count) || 0;
    const summary = String(evt.summary || '').trim();
    const time = _harnessUndoTimeText(evt.ts);
    const meta = '#' + seq
      + (time ? ' · ' + time : '')
      + ' · ' + count + ' 条修改 · ' + _escapeHtml(summary ? summary.slice(0, 30) : '（无摘要）');
    return '<div class="graph-harness-undo-row">'
      + '<span class="graph-harness-undo-row-meta">' + meta + '</span>'
      + '<button type="button" class="graph-harness-undo-rollback" onclick="_harnessUndoTimelineRollback(\''
      + _escapeHtml(String(evt.id || '')) + '\', ' + seq
      + ')" title="回滚到这一批次应用之前的画布">撤回到此</button>'
      + '</div>';
  }

  async function _refreshHarnessUndoTimeline() {
    const box = document.getElementById('graphHarnessUndoTimeline');
    if (!box || box.hidden) return;
    box.innerHTML = '<div class="graph-harness-undo-empty">正在加载撤销历史…</div>';
    let batches = [];
    try {
      batches = await _harnessEffectiveAppliedBatches();
    } catch (err) {
      box.innerHTML = '<div class="graph-harness-undo-empty">撤销历史加载失败，请重试</div>';
      return;
    }
    box.innerHTML = batches.length
      ? batches.map(_harnessUndoTimelineRowHtml).join('')
      : '<div class="graph-harness-undo-empty">还没有已应用的批次</div>';
  }

  // 时间线显隐（getElementById＋hidden 属性赋值，T88 口径：回归脚本的 element 桩
  // 没有 toggleAttribute/closest）。每次打开都重新拉一次事件，列表与服务端状态对齐。
  async function toggleHarnessUndoTimeline() {
    if (!((typeof _phiId === 'function' ? _phiId() : '') || '')) {
      _setHarnessStatus('当前没有 Φ 会话', 'error');
      return;
    }
    const box = document.getElementById('graphHarnessUndoTimeline');
    if (!box) return;
    if (!box.hidden) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    await _refreshHarnessUndoTimeline();
  }

  // 「撤回到此」：用该行事件 id 精确取回它自己的 before_snapshot（GET 单条事件隐含
  // 带快照），拿不到就不动画布——没有无损前态的整图回滚等于毁图。
  async function _harnessUndoTimelineRollback(eventId, seq) {
    const phiId = (typeof _phiId === 'function' ? _phiId() : '') || '';
    if (!phiId) {
      _setHarnessStatus('当前没有 Φ 会话', 'error');
      return;
    }
    let before = null;
    let recipesBefore = null;
    try {
      const url = '/api/harness/graph/events?session_id=' + encodeURIComponent(phiId)
        + '&event_id=' + encodeURIComponent(String(eventId || ''));
      const resp = await fetch(url);
      const data = resp.ok ? await resp.json() : null;
      const evt = data && Array.isArray(data.events) ? data.events[0] : null;
      before = evt && evt.before_snapshot ? evt.before_snapshot : null;
      recipesBefore = evt && Array.isArray(evt.recipes_before) ? evt.recipes_before : null;
    } catch (err) {
      before = null;
    }
    if (!before) {
      _setHarnessStatus('找不到该批次的无损前态，无法回滚', 'error');
      return;
    }
    // T101：先把「将被回滚的批次」对应的历史条目 decision 翻成已忽略（必须在
    // 上报 undo 之前取批次列表——undo 事件落盘后这批就不在有效栈里了）
    try { await _harnessFlipHistoryDecisionsFromSeq(Number(seq) || 0); } catch (err) {}
    _restoreHarnessBeforeSnapshot(before, Number(seq) || 0, recipesBefore);
  }

  // 时间线回滚的语义补全（T101）：被回滚批次（seq >= undone_from_seq 的有效批次，
  // 对应关系＝applied 事件的 event_id 就是产生那批 ops 的 review 事件 id）如果
  // 历史条目还挂着 decision='keep'，一律翻成 discard——画布已回到批次之前，历史
  // 里再标「已保留」就是在说谎。fire-and-forget，失败只走 catch 静默。
  async function _harnessFlipHistoryDecisionsFromSeq(seq) {
    if (!(Number(seq) > 0)) return;
    const batches = await _harnessEffectiveAppliedBatches();
    const poppedIds = new Set(batches
      .filter(b => (Number(b.seq) || 0) >= seq && b.event_id)
      .map(b => String(b.event_id)));
    if (!poppedIds.size) return;
    let changed = false;
    (harnessHistory || []).forEach(entry => {
      if (entry && entry.role === 'assistant' && entry.decision === 'keep'
        && poppedIds.has(String(entry.eventId || ''))) {
        entry.decision = 'discard';
        entry.discardedAt = Date.now();
        changed = true;
      }
    });
    if (changed) _saveHarnessHistory().then(_renderHarnessChat);
  }

  // 时间线整图回滚：恢复语义与 undoGraphHarness 同口径（快照整份写回当前画布，
  // 与 undoGraphHarness 一样用 _sessionId()——改图只落在当前打开的画布上）。
  // 回滚后面板回到「未应用」态，并上报 undo 事件（上报完再刷新时间线，别让列表
  // 抢在读请求前拿到旧状态）。recipesBefore（T101）：批次动过配方库时随前态
  // 还原——不带就说明该批次没动配方，别碰当前配方库。
  function _restoreHarnessBeforeSnapshot(before, undoneFromSeq, recipesBefore) {
    if (typeof window.pushGraphUndo === 'function') window.pushGraphUndo(false, { source: 'undo', summary: '撤销时间线回滚' });
    if (typeof window.saveGraphState === 'function') window.saveGraphState(_sessionId(), before);
    if (Array.isArray(recipesBefore) && typeof setUserRecipes === 'function') {
      setUserRecipes(recipesBefore);
      if (typeof _recipeRefreshAddPanel === 'function') _recipeRefreshAddPanel();
    }
    if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
    if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    harnessLastAppliedOps = [];
    harnessLastAppliedBeforeSnapshot = null;
    harnessLastAppliedReport = null;
    harnessResultApplied = false;
    const applySelectedBtn = document.getElementById('graphHarnessApplySelectedBtn');
    if (applySelectedBtn) applySelectedBtn.disabled = false;
    const applyAllBtn = document.getElementById('graphHarnessApplyAllBtn');
    if (applyAllBtn) applyAllBtn.disabled = false;
    // T122：过去这里往独立结果区写一句「已回滚到所选批次之前」。结果区已取消，
    // 这句话由上面的 _setHarnessStatus 承担（状态行不会被对话流冲走）。
    _setHarnessStatus('已回滚到所选批次之前', 'ok');
    _reportHarnessUndo(undoneFromSeq).then(() => { _refreshHarnessUndoTimeline(); });
  }

  // 按 id 精确移除节点（只动传入的 id，不做全局清扫）
  function _removeEvalNodesByIds(evalIds) {
    const state = _harnessGraphState();
    if (!state || !evalIds || !evalIds.length) return;
    if (typeof window.pushGraphUndo === 'function') window.pushGraphUndo(false, { source: 'undo', summary: '移除全部 AI 评价节点' });
    state.customNodes = state.customNodes.filter(node => node.kind !== 'ai_eval');
    state.connections = state.connections.filter(edge => !evalIds.includes(edge.from) && !evalIds.includes(edge.to));
    evalIds.forEach(id => {
      state.harnessDeleted[id] = true;
      delete state.positions[id];
      delete state.sizes[id];
      delete state.pinned[id];
      delete state.inputPortCounts[id];
      if (state.inputPortNames) delete state.inputPortNames[id];
    });
    if (typeof window.saveGraphState === 'function') window.saveGraphState(_sessionId(), state);
    if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
    if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
  }

  async function keepHarnessSuggestion(entryId) {
    const entry = harnessHistory.find(item => item.id === entryId);
    if (!entry || (entry.decision && entry.decision !== 'pending')) return;
    if (!_harnessCanApply(entry._binding)) return;
    const applied = await _applyOps(entry.operations || [], entry.phase === 'apply', 'keep', entry.eventId || '');
    if (!applied) return;
    entry.decision = 'keep';
    entry.appliedAt = Date.now();
    _saveHarnessHistory().then(_renderHarnessChat);
  }

  function discardHarnessSuggestion(entryId) {
    const entry = harnessHistory.find(item => item.id === entryId);
    // 旧条目/后台回收条目可能缺 decision（语义同 pending，见 _harnessCurrentOpsEntry）
    if (!entry || (entry.decision && entry.decision !== 'pending')) return;
    // 拒绝只清理"本条建议自己创建"的评价节点，不动画布上其他内容（此前全局清场会误伤已保留的图）
    const ownEvalIds = (entry.operations || [])
      .filter(op => op && op.op === 'create_eval_node')
      .map(op => op.assigned_id || op.id)
      .filter(Boolean);
    if (entry.phase === 'apply' && ownEvalIds.length) {
      const alive = (_harnessGraphState()?.customNodes || [])
        .filter(node => node.kind === 'ai_eval' && ownEvalIds.includes(node.id))
        .map(node => node.id);
      _removeEvalNodesByIds(alive);
    }
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    entry.decision = 'discard';
    entry.discardedAt = Date.now();
    _saveHarnessHistory().then(_renderHarnessChat);
  }

  // P0-2：待处理操作卡的「放弃本批」——只丢弃建议与画布预览/高亮，绝不碰撤销栈。
  function discardPendingHarnessBatch() {
    const entry = typeof _harnessCurrentOpsEntry === 'function' ? _harnessCurrentOpsEntry() : null;
    if (!entry) {
      if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
      if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
      _setHarnessStatus('没有待处理的建议批次', 'ok');
      return;
    }
    discardHarnessSuggestion(entry.id);
    _setHarnessStatus('已放弃本批建议，画布未改动', 'ok');
  }

  function reapplyHarnessSuggestion(entryId) {
    const entry = harnessHistory.find(item => item.id === entryId);
    if (!entry) return;
    const instructionEl = document.getElementById('graphHarnessInstruction');
    if (instructionEl) instructionEl.value = entry.instruction || entry.content || '';
    runGraphHarness(entry.phase || 'normal');
  }

  function previewHarnessSuggestion(entryId) {
    const entry = harnessHistory.find(item => item.id === entryId);
    if (!entry || typeof window.showGraphHarnessPreview !== 'function') return;
    const preview = _buildHarnessPreview(entry.operations || []);
    window.showGraphHarnessPreview(preview.nodes, preview.edges);
    _setHarnessStatus('已显示 ' + preview.nodes.length + ' 个预览节点、' + preview.edges.length + ' 条预览连线', 'ok');
  }

  // 把某条历史建议创建过的节点从 harnessDeleted 软删除集中解除（恢复出口）
  function _undeleteEntryNodes(entry) {
    const state = _harnessGraphState();
    if (!state || !entry) return;
    const ids = (entry.operations || [])
      .filter(op => op && String(op.op || '').indexOf('create') === 0)
      .map(op => op.assigned_id || op.id || op.temp_id)
      .filter(Boolean);
    let restored = 0;
    ids.forEach(id => {
      if (state.harnessDeleted && state.harnessDeleted[id]) {
        delete state.harnessDeleted[id];
        restored++;
      }
    });
    if (restored) {
      if (typeof window.saveGraphState === 'function') window.saveGraphState(_sessionId(), state);
      if (typeof window.flushGraphStateServerSave === 'function') window.flushGraphStateServerSave();
      if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
    }
    return restored;
  }

  function restoreHarnessSuggestion(entryId) {
    const entry = harnessHistory.find(item => item.id === entryId);
    if (!entry || entry.decision !== 'discard') return;
    _undeleteEntryNodes(entry);
    entry.decision = 'pending';
    delete entry.appliedAt;
    delete entry.discardedAt;
    _saveHarnessHistory().then(_renderHarnessChat);
    _setHarnessStatus('已恢复为待处理', 'ok');
  }

  function deleteHarnessHistoryEntry(entryId) {
    harnessHistory = harnessHistory.filter(item => item.id !== entryId);
    _saveHarnessHistory().then(_renderHarnessChat);
  }

  async function acceptAiEvalNode(nodeId) {
    const state = _harnessGraphState() || {};
    const deleted = new Set(Object.keys(state.harnessDeleted || {}));
    const evalNode = _graphNodes().find(node => node.kind === 'ai_eval' && node.id === nodeId && !deleted.has(node.id));
    if (!evalNode) {
      _setHarnessStatus('没有找到这条 AI 评价节点', 'error');
      return;
    }
    harnessSingleEvalId = nodeId;
    openGraphHarness();
    const instructionEl = document.getElementById('graphHarnessInstruction');
    if (instructionEl) instructionEl.value = '只应用这个 AI 评价节点的建议';
    await runGraphHarness('apply');
  }

  function ignoreAiEvalNode(nodeId) {
    if (typeof window.deleteCustomNode === 'function') window.deleteCustomNode(nodeId);
    if (typeof window.clearGraphDiffHighlights === 'function') window.clearGraphDiffHighlights();
    if (typeof window.clearGraphHarnessPreview === 'function') window.clearGraphHarnessPreview();
  }

  window.openGraphHarness = openGraphHarness;
  window.closeGraphHarness = closeGraphHarness;
  window.toggleGraphHarnessWindow = toggleGraphHarnessWindow;
  window.runGraphHarness = runGraphHarness;
window.runGraphHarnessWithText = runGraphHarnessWithText;
window.undoLastHarnessEdit = undoLastHarnessEdit;
  // T99：中断条目上的「▶ 从中断处继续」内联 onclick 走这里
  window.continueHarnessInterrupted = continueHarnessInterrupted;
  window.runGraphHarnessWithFocus = runGraphHarnessWithFocus;
  // 步骤 2（2026-12-11 计划）：零操作卡的「带选中节点重试」（气泡内 inline onclick）
  window.retryHarnessNoOpsWithSelection = retryHarnessNoOpsWithSelection;
  window.chooseHarnessClarifyNode = chooseHarnessClarifyNode;
  window.confirmHarnessClarifyInput = confirmHarnessClarifyInput;
  window.harnessClarifyInputKey = harnessClarifyInputKey;
  window.acceptAiEvalNode = acceptAiEvalNode;
  window.ignoreAiEvalNode = ignoreAiEvalNode;
  window.keepHarnessSuggestion = keepHarnessSuggestion;
  window.discardHarnessSuggestion = discardHarnessSuggestion;
  window.discardPendingHarnessBatch = discardPendingHarnessBatch;
  window.reapplyHarnessSuggestion = reapplyHarnessSuggestion;
  window.previewHarnessSuggestion = previewHarnessSuggestion;
  window.restoreHarnessSuggestion = restoreHarnessSuggestion;
  window.deleteHarnessHistoryEntry = deleteHarnessHistoryEntry;
  window.retryHarnessLastRequest = retryHarnessLastRequest;
  window.applyGraphHarness = applyGraphHarness;
  window.applySelectedGraphHarness = applySelectedGraphHarness;
  window.undoGraphHarness = undoGraphHarness;
  // 阶段1-1/1-3（2026-10-19）：复述确认两出口＋分段应用（分段卡的 inline onclick 用）
  window.confirmHarnessPlan = confirmHarnessPlan;
  window.rejectHarnessPlan = rejectHarnessPlan;
  window.applyHarnessSegment = applyHarnessSegment;
  // T96：撤销时间线（composer 的「🕘 撤销历史」内联 onclick 走这里；折叠折算与
  // 整图回滚一并导出，冒烟/真机脚本可直接取证）
  window.toggleHarnessUndoTimeline = toggleHarnessUndoTimeline;
  window._harnessEffectiveAppliedBatches = _harnessEffectiveAppliedBatches;
  window._restoreHarnessBeforeSnapshot = _restoreHarnessBeforeSnapshot;
  window._harnessUndoTimelineRollback = _harnessUndoTimelineRollback;
  window.syncHarnessFormulas = _syncHarnessFormulas;
  // smoke 专用出口（P3）：配方三件套 op 的应用路径——配方分支不碰图状态，传空即可
  window._applyHarnessOpsForTest = ops => (ops || []).forEach(op => _applyOneHarnessOp(op, null, new Map()));
  // smoke 专用出口（步骤 1，2026-12-11）：单条 op 的应用三态与生效 op 回写（端口顺延/
  // edge_key）。state 缺省给空图；nodes 缺省取 customNodes 建节点表。
  window._applyOneHarnessOpForTest = (op, state, nodes) => {
    const target = state || {};
    target.customNodes = Array.isArray(target.customNodes) ? target.customNodes : [];
    target.connections = Array.isArray(target.connections) ? target.connections : [];
    target.harnessDeleted = target.harnessDeleted || {};
    target.harnessNodeOverrides = target.harnessNodeOverrides || {};
    target.removedEdges = Array.isArray(target.removedEdges) ? target.removedEdges : [];
    target.positions = target.positions || {};
    target.sizes = target.sizes || {};
    target.pinned = target.pinned || {};
    target.inputPortCounts = target.inputPortCounts || {};
    const byId = new Map((Array.isArray(nodes) ? nodes : target.customNodes).map(node => [node.id, node]));
    return _applyOneHarnessOp(op, target, byId);
  };
  // smoke 专用出口（T74 2026-10-25）：Φ 建点内容回填链——battery 只测后端 op 层，
  // 前端这半的 kind 路由（哪些节点送回工作流）靠冒烟在沙箱里真跑守护
  window._generateHarnessCreatedContentForTest = ops => _generateHarnessCreatedContent(ops);
  window.buildHarnessSnapshot = buildHarnessSnapshot;
  window._harnessContinentShared = _harnessContinentShared; // 大陆 v3：跨画布共享点口径（smoke 断言用）
