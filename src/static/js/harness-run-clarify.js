// @ts-check
  function _startHarnessClarify(focusIds, instruction, phase) {
    const list = (focusIds || []).map(item => {
      if (typeof item === 'string') {
        const node = _graphNodes().find(n => n.id === item);
        return { id: item, label: node ? (_nodeLabel(node) || item) : item, hint: '' };
      }
      return { id: item.id, label: item.label || item.id, hint: item.hint || '' };
    });
    harnessPendingClarify = { candidates: list, instruction, phase };
    const chat = /** @type {any} */ (document.getElementById('graphHarnessChat'));
    if (!chat) return;
    // T86：过去这里是 chat.innerHTML = …，整块覆盖聊天区，历史凭空消失。改为在对话流
    // 末尾追加一条助手气泡——历史永不丢失，澄清卡片只是多出来的一屏。重复触发/重跑前
    // 先清掉此前遗留的澄清气泡（逐个 remove，容错），避免叠两张卡。
    chat.querySelectorAll('.graph-harness-message-clarify').forEach(el => el.remove());
    const bubble = document.createElement('div');
    bubble.className = 'graph-harness-message graph-harness-message-assistant graph-harness-message-clarify';
    // 头像/主体结构与 _historyMessageHtml（harness.js）一致，只是不写 harnessHistory、
    // 不带时间与操作行——这条气泡是临时 UI，下一次重渲染自然消失。
    bubble.innerHTML = '<span class="graph-harness-avatar" aria-hidden="true">Φ</span>'
      + '<div class="graph-harness-message-main">'
      + '<div class="graph-harness-message-content">发现多个匹配节点，请选择目标：</div>'
      + '<div class="graph-harness-clarify">'
      + list.map(candidate => '<div class="graph-harness-clarify-item"><button type="button" onclick="chooseHarnessClarifyNode(\'' + candidate.id + '\')">'
        + _escapeHtml(candidate.label) + '</button>'
        + (candidate.hint ? '<span class="graph-harness-clarify-hint">' + _escapeHtml(candidate.hint) + '</span>' : '')
        + '</div>').join('')
      + '<div class="graph-harness-clarify-input"><input id="graphHarnessClarifyInput" placeholder="输入节点名称或ID" onkeydown="harnessClarifyInputKey(event)">'
      + '<button type="button" onclick="confirmHarnessClarifyInput()">确认</button></div>'
      + '<div class="graph-harness-clarify-cancel-row"><button type="button" class="graph-harness-clarify-cancel" onclick="cancelHarnessClarify()">取消</button></div>'
      + '</div>'
      + '</div>';
    chat.appendChild(bubble);
    chat.scrollTop = chat.scrollHeight;
    _setHarnessStatus('请选择目标节点', 'running');
  }

  // 取消澄清：不发任何请求，只把待决状态与气泡撤掉，对话可以继续。
  function cancelHarnessClarify() {
    harnessPendingClarify = null;
    const chat = /** @type {any} */ (document.getElementById('graphHarnessChat'));
    if (chat) chat.querySelectorAll('.graph-harness-message-clarify').forEach(el => el.remove());
    _setHarnessStatus('已取消选择，可继续对话', 'ok');
  }

  function chooseHarnessClarifyNode(nodeId) {
    const pending = harnessPendingClarify;
    if (!pending) return;
    harnessPendingClarify = null;
    runGraphHarnessWithFocus(pending.phase, [nodeId], pending.instruction);
  }

  // 澄清目标节点输入框回车＝确认（2026-11-18）：与旁边「确认」按钮同动作。
  // 输入法组字期回车放行（isComposing／keyCode 229），别把选候选词当成确认。
  function harnessClarifyInputKey(event) {
    if (!event || event.key !== 'Enter') return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    confirmHarnessClarifyInput();
  }

  function confirmHarnessClarifyInput() {
    const input = /** @type {HTMLInputElement | null} */ (document.getElementById('graphHarnessClarifyInput'));
    const pending = harnessPendingClarify;
    if (!pending || !input) return;
    const text = input.value.trim();
    if (!text) return;
    const nodes = _graphNodes();
    const node = nodes.find(item => item.id === text || _nodeLabel(item) === text);
    // T117（2026-10-03 销账）：失配不再提前清掉 harnessPendingClarify——此前先置空
    // 再匹配，输错一次名称候选按钮就全部失效、澄清卡滞留成死卡。改为只在命中时
    // 置空：失配时保留待决状态与卡片，提示后聚焦输入框让用户改了再试（「取消」出口照旧）。
    if (node) {
      harnessPendingClarify = null;
      runGraphHarnessWithFocus(pending.phase, [node.id], pending.instruction);
    } else {
      _setHarnessStatus('未找到该节点：' + text + '（可从上方列表点选，或检查名称后重试）', 'error');
      input.focus();
      input.select();
    }
  }

  // 澄清重跑：把指令回填后委托主路径 runGraphHarness（焦点已解析）。
  // 旧实现是主路径的手抄删减版，长期缺功能漂移：引用了未定义的 pureQuestion（点选即
  // ReferenceError）、模型槽位只认主模型、无 token 预检、无停止按钮、无流式预览——统一走
  // 主路径后这些自动对齐，澄清链路与主链路行为一致。
  function runGraphHarnessWithFocus(phase, focusIds, instruction) {
    if (typeof instruction === 'string' && instruction) {
      const instructionEl = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('graphHarnessInstruction'));
      if (instructionEl) instructionEl.value = instruction;
    }
    runGraphHarness(phase || 'normal', { focusIds: Array.isArray(focusIds) ? focusIds : [] });
  }

  // 步骤 2：零操作卡上的「带选中节点重试」。只用条目里存的发送时选中集与原指令，
  // 点一次就清空按钮（手动入口，绝不自动循环烧模型）。相位固定 normal——这条
  // 按钮的语义就是「把选中的节点作为焦点，再试一次改图」。
  function retryHarnessNoOpsWithSelection(entryId) {
    const entry = (Array.isArray(harnessHistory) ? harnessHistory : [])
      .find(item => item && item.id === entryId);
    const scope = entry && entry.noOpsScope;
    const ids = (scope && Array.isArray(scope.retryFocusIds) ? scope.retryFocusIds : [])
      .map(String).filter(Boolean);
    if (!entry || !ids.length) return;
    scope.retryFocusIds = [];
    const saved = typeof _saveHarnessHistory === 'function' ? _saveHarnessHistory() : null;
    if (saved && typeof saved.then === 'function') saved.then(_renderHarnessChat);
    else if (typeof _renderHarnessChat === 'function') _renderHarnessChat();
    runGraphHarnessWithFocus('normal', ids, String(entry.instruction || ''));
  }

  function _nodeLabelById(id, allOps) {
    const raw = String(id || '');
    if (!raw) return '';
    const opsList = Array.isArray(allOps) ? allOps : [];
    const byId = {};
    opsList.forEach(op => {
      if ((op.op || op.type) === 'create_node') {
        const label = op.label || op.title || '';
        const aid = op.assigned_id || op.id || op.temp_id;
        const tid = op.temp_id;
        if (aid) byId[String(aid)] = label;
        if (tid) byId[String(tid)] = label;
      }
    });
    if (byId[raw]) return byId[raw];
    if (typeof /** @type {any} */ (window).getGraphViewNodes === 'function') {
      const node = /** @type {any} */ (window).getGraphViewNodes().find(item => String(item.id) === raw);
      if (node) return node.label || node.title || _moduleLabel(node.moduleKey || node.module_key) || '';
    }
    if (typeof harnessSnapshot !== 'undefined' && harnessSnapshot && Array.isArray(harnessSnapshot.nodes)) {
      const sn = harnessSnapshot.nodes.find(item => String(item.id) === raw);
      if (sn) return sn.label || sn.title || '';
    }
    return raw;
  }

  function _edgeEndpointsOf(key) {
    const parts = typeof _edgeParts === 'function' ? _edgeParts(key) : null;
    if (parts) return parts;
    const m = String(key || '').match(/^([^:]+):[^>]*->([^:]+):/);
    return m ? { from: m[1], to: m[2] } : null;
  }

  // 配方前后字段差异（T242）：update_recipe 是整份覆盖——模型漏带的字段会被
  // normalize 静默重置成默认（实测 level_tags 归零成 []），应用前必须让人看见。
  // 旧配方取本地配方库（快照 user_recipes 只有身份摘要，没有完整 payload）。
  // 最多报 4 项，超了截断——预览行是细横条，不是差异面板。
  function _recipeFieldDiff(oldRecipe, newRecipe) {
    if (!oldRecipe || !newRecipe) return '';
    const changed = [];
    const dropped = [];
    const add = (list, text) => { if (list.length < 4) list.push(text); };
    const oldName = String(oldRecipe.name || '');
    const newName = String(newRecipe.name || '');
    if (oldName && newName && oldName !== newName) {
      add(changed, '名字「' + oldName + '」→「' + newName + '」');
    }
    // 静态出口：少了哪几个要说出来（模型常顺势裁出口）
    const oldPorts = (oldRecipe.ports && oldRecipe.ports.static) || [];
    const newPorts = (newRecipe.ports && newRecipe.ports.static) || [];
    if (oldPorts.length !== newPorts.length) {
      const gone = oldPorts.map(p => p.label).filter(l => !newPorts.some(p => p.label === l));
      add(changed, '出口 ' + oldPorts.length + ' → ' + newPorts.length + ' 个'
        + (gone.length ? '（少了「' + gone.join('、') + '」）' : ''));
    } else if (JSON.stringify(oldPorts) !== JSON.stringify(newPorts)) {
      add(changed, '出口名称、顺序或拖出行为已改变：「' + oldPorts.map(p => p.label).join('、')
        + '」→「' + newPorts.map(p => p.label).join('、') + '」');
    }
    // 具名输入端口（T263）：增删与改名同出口待遇（模型常顺势裁口）
    const oldInputs = (oldRecipe.ports && oldRecipe.ports.inputs) || [];
    const newInputs = (newRecipe.ports && newRecipe.ports.inputs) || [];
    if (oldInputs.length !== newInputs.length) {
      const gone = oldInputs.map(p => p.label).filter(l => !newInputs.some(p => p.label === l));
      add(changed, '输入口 ' + oldInputs.length + ' → ' + newInputs.length + ' 个'
        + (gone.length ? '（少了「' + gone.join('、') + '」）' : ''));
    } else if (oldInputs.length && JSON.stringify(oldInputs) !== JSON.stringify(newInputs)) {
      add(changed, '输入口名称或类型已改变：「' + oldInputs.map(p => p.label).join('、')
        + '」→「' + newInputs.map(p => p.label).join('、') + '」');
    }
    // 动态出口＋档位标签：最高频的翻车点（三档追问被抹成一问一答）
    const oldDyn = oldRecipe.ports && oldRecipe.ports.dynamic;
    const newDyn = newRecipe.ports && newRecipe.ports.dynamic;
    if (oldDyn && !newDyn) {
      add(dropped, '动态解析出口');
    } else if (!oldDyn && newDyn) {
      add(changed, '新增动态解析出口');
    } else if (oldDyn && newDyn) {
      const tagList = r => ((r.ports.dynamic.parser || {}).level_tags || []).join('/');
      const oldTags = tagList(oldRecipe);
      const newTags = tagList(newRecipe);
      if (oldTags !== newTags) {
        (newTags ? changed : dropped).push('档位标签「' + (oldTags || '无') + '」→「' + (newTags || '无') + '」');
      }
      const oldParser = oldDyn.parser || {}, newParser = newDyn.parser || {};
      if (oldParser.label_from !== newParser.label_from) add(changed, '动态出口标题的取法已改变');
      if (oldParser.max !== newParser.max) add(changed, '最多生成出口 ' + oldParser.max + ' → ' + newParser.max + ' 个');
      if (JSON.stringify(oldDyn.each || {}) !== JSON.stringify(newDyn.each || {})) add(changed, '动态出口的追问类型或拖出行为已改变');
      const oldFallback = oldDyn.fallback || {}, newFallback = newDyn.fallback || {};
      if (JSON.stringify(oldFallback) !== JSON.stringify(newFallback)) {
        const modes = { none: '不显示备用出口', static: '显示固定备用出口', label_questions_from_text: '从正文提取备用问题' };
        add(changed, '识别不到出口时：' + (modes[newFallback.mode] || '使用默认备用规则')
          + (Array.isArray(newFallback.labels) ? '（' + newFallback.labels.join('、') + '）' : ''));
      }
    }
    // 提示词槽：旧有内容、新 payload 为空 ＝ 被抹掉
    const oldG = oldRecipe.generate || {};
    const newG = newRecipe.generate || {};
    // 困惑语（confused_prompt）槽已随「没看懂」退役（2026-10-17 T335），不再入差异账。
    const slots = [['prompt', '主提示词'], ['followup_prompt', '追问语'],
      ['retry_prompt', '重试语'], ['strict_output', '严格输出']];
    for (const [key, label] of slots) {
      const before = String(oldG[key] || '').trim();
      const after = String(newG[key] || '').trim();
      if (before && !after) add(dropped, label);
      else if (before !== after) add(changed, label + '已改写');
    }
    const oldAp = oldRecipe.appearance || {};
    const newAp = newRecipe.appearance || {};
    if ((oldAp.color || oldAp.palette) !== (newAp.color || newAp.palette) || oldAp.shape !== newAp.shape) {
      add(changed, '长相（颜色/形状）');
    }
    if (String(oldRecipe.content_kind || '') !== String(newRecipe.content_kind || '')) {
      add(changed, '内容载体「' + (oldRecipe.content_kind || '默认') + '」→「' + (newRecipe.content_kind || '默认') + '」');
    }
    const parts = [];
    if (changed.length) parts.push(changed.join('；'));
    if (dropped.length) parts.push('⚠️ 未包含在本次修改中、将被重置：' + dropped.join('、'));
    return parts.join('；');
  }

  // T242：结果到达时一次性算好配方操作行的人话差异并随操作存进历史条目——
  // 应用后旧配方已被新配方顶掉，事后重渲染（切会话/翻历史）就算不出来了。
  // 顺带给 delete 兜底回查配方名（旧数据/后端漏带时预览行不显示内部 id）。
  function _attachRecipeOpPreviews(ops) {
    if (!Array.isArray(ops) || typeof getUserRecipes !== 'function') return ops;
    const lib = getUserRecipes();
    return ops.map(op => {
      const name = op.op || op.type || '';
      if (name === 'update_recipe') {
        const old = lib.find(item => item.id === String(op.recipe_id || ''));
        const diff = old ? _recipeFieldDiff(old, op.recipe) : '';
        return diff ? Object.assign({}, op, { preview_diff: diff }) : op;
      }
      if (name === 'delete_recipe' && !op.recipe_name) {
        const old = lib.find(item => item.id === String(op.recipe_id || ''));
        return old && old.name ? Object.assign({}, op, { recipe_name: old.name }) : op;
      }
      return op;
    });
  }

  // 配方字段级人话摘要（P3 创造模式预览行）：给不懂编程的用户读
  function _recipeDigest(recipe) {
    const parts = [];
    const baseKind = (recipe.base && recipe.base.kind) || '';
    const kindLabels = { module: 'AI 模块', summary: 'AI 总结', relation: '联系', note: '手填总结', human_note: '手填笔记', manual: '手填回答', question: '问题' };
    if (baseKind) parts.push(kindLabels[baseKind] || baseKind);
    const ck = String(recipe.content_kind || '');
    if (ck === 'html_iframe') parts.push('交互页面');
    else if (ck === 'mermaid') parts.push('知识图谱');
    else if (ck === 'plain') parts.push('纯文本');
    const g = recipe.generate || {};
    if (g.model_role && g.model_role !== 'agent') parts.push(g.model_role.toUpperCase() + ' 槽');
    const staticCount = (recipe.ports && Array.isArray(recipe.ports.static)) ? recipe.ports.static.length : 0;
    const inputCount = (recipe.ports && Array.isArray(recipe.ports.inputs)) ? recipe.ports.inputs.length : 0;
    const hasDynamic = !!(recipe.ports && recipe.ports.dynamic);
    const portBits = [];
    if (inputCount) portBits.push('入 ' + inputCount);
    if (staticCount) portBits.push('出 ' + staticCount);
    if (hasDynamic) portBits.push('动态解析出口');
    if (portBits.length) parts.push(portBits.join('＋'));
    return parts.length ? '（' + parts.join(' · ') + '）' : '';
  }

  function _opDescription(op, allOps) {
    const name = op.op || op.type || '';
    if (name === 'create_node') {
      const moduleKey = op.module_key || op.moduleKey || '';
      const nodeName = op.label || op.title || (moduleKey ? _moduleLabel(moduleKey) : '') || op.temp_id || '';
      const recipeId = op.recipe_id || op.recipeId || '';
      if (recipeId) {
        return '在画布上放一个配方节点「' + (nodeName || recipeId) + '」';
      }
      return '新增' + (moduleKey ? _moduleLabel(moduleKey) : _kindLabel(op.kind)) + '「' + nodeName + '」';
    }
    if (name === 'create_recipe') {
      const recipe = op.recipe || {};
      return '新建配方「' + (recipe.name || op.recipe_id || '') + '」'
        + _recipeDigest(recipe);
    }
    if (name === 'update_recipe') {
      const recipe = op.recipe || {};
      // T242：整份覆盖的字段级差异。recipe_name 是后端补的旧名（payload 里可能是新名）
      return '修改配方「' + (op.recipe_name || recipe.name || op.recipe_id || '') + '」'
        + (op.preview_diff ? '：' + op.preview_diff : '');
    }
    if (name === 'delete_recipe') {
      return '删除配方「' + (op.recipe_name || op.recipe_id || '') + '」';
    }
    if (name === 'create_eval_node') {
      const target = op.target_label || op.target_node_id || op.target || '目标节点';
      return '为「' + target + '」生成 AI 评价节点';
    }
    if (name === 'update_node') {
      return '修改节点「' + _nodeLabelById(op.label || op.id, allOps) + '」';
    }
    if (name === 'delete_node') {
      return '删除节点「' + _nodeLabelById(op.label || op.id, allOps) + '」';
    }
    if (name === 'add_edge') {
      const from = op.from_label || _nodeLabelById(op.from, allOps);
      const to = op.to_label || _nodeLabelById(op.to, allOps);
      return '新增连线：「' + (from || '上游') + '」→「' + (to || '下游') + '」' + (op.relation ? '（' + op.relation + '）' : '');
    }
    if (name === 'remove_edge') {
      const ends = _edgeEndpointsOf(op.edge_key || op.key || '');
      const from = op.from_label || (ends ? _nodeLabelById(ends.from, allOps) : '');
      const to = op.to_label || (ends ? _nodeLabelById(ends.to, allOps) : '');
      return '删除连线：「' + (from || '上游') + '」→「' + (to || '下游') + '」';
    }
    if (name === 'update_edge') {
      const ends = _edgeEndpointsOf(op.edge_key || op.key || '');
      const from = op.from_label || (ends ? _nodeLabelById(ends.from, allOps) : '');
      const to = op.to_label || (ends ? _nodeLabelById(ends.to, allOps) : '');
      return '调整连线：「' + (from || '上游') + '」→「' + (to || '下游') + '」';
    }
    return name || '未知操作';
  }

  // T100：操作分组的唯一真源——聊天报告（_buildHumanReadableReport）与结果区
  // 可操作清单（harness-preview.js 的 _harnessOpRowHtml）共用这张表，两边分组
  // 口径永不漂移（此前结果区是裸平铺，同一份 ops 两种呈现）。
  function _harnessOpGroupDefs() {
    return [
      { key: 'create_node', title: '新增' },
      { key: 'add_edge', title: '新增连线' },
      { key: 'update_node', title: '修改节点' },
      { key: 'update_edge', title: '调整连线' },
      { key: 'delete_node', title: '删除节点' },
      { key: 'remove_edge', title: '删除连线' },
      { key: 'create_eval_node', title: 'AI 评价' },
      { key: 'create_recipe', title: '新建配方' },
      { key: 'update_recipe', title: '修改配方' },
      { key: 'delete_recipe', title: '删除配方' },
    ];
  }

  // 按分组表把 ops 切成 [{key,title,items:[{op,index}]}]（index＝在原 ops 数组里
  // 的下标，结果区勾选框的 data-op-index 依赖它，绝不许重排后错位）
  function _harnessGroupedOps(ops) {
    const list = Array.isArray(ops) ? ops : [];
    const out = [];
    for (const def of _harnessOpGroupDefs()) {
      const items = [];
      list.forEach((op, index) => {
        if ((op.op || op.type) === def.key) items.push({ op, index });
      });
      if (items.length) out.push({ key: def.key, title: def.title, items });
    }
    return out;
  }

  // 「共 N 处调整：新增 6 个节点、6 条连线」——计数概览一行。
  // T122：逐条清单从正文里拿掉了，改为渲染在正文下方那张可勾选卡里（带勾选框、
  // 理由与「原文 → 建议文」对比）。两处都写的话，12 条改动会把正文撑成一屏墙，
  // 卡片被顶到折线以下——正是 2026-09-30 真机「只看到一段文字、一张卡都没有」的成因。
  function _buildHumanReadableReportHead(ops) {
    const list = Array.isArray(ops) ? ops : [];
    if (!list.length) return '';
    const counts = {};
    list.forEach(op => { const k = op.op || op.type || ''; counts[k] = (counts[k] || 0) + 1; });
    const countParts = [];
    if (counts.create_node) countParts.push('新增 ' + counts.create_node + ' 个节点');
    if (counts.add_edge) countParts.push(counts.add_edge + ' 条连线');
    if (counts.update_node) countParts.push('修改 ' + counts.update_node + ' 处');
    if (counts.update_edge) countParts.push('调整 ' + counts.update_edge + ' 条连线');
    if (counts.delete_node) countParts.push('删除 ' + counts.delete_node + ' 个节点');
    if (counts.remove_edge) countParts.push('移除 ' + counts.remove_edge + ' 条连线');
    if (counts.create_eval_node) countParts.push(counts.create_eval_node + ' 条评价建议');
    if (counts.create_recipe) countParts.push('新建 ' + counts.create_recipe + ' 个配方');
    if (counts.update_recipe) countParts.push('修改 ' + counts.update_recipe + ' 个配方');
    if (counts.delete_recipe) countParts.push('删除 ' + counts.delete_recipe + ' 个配方');
    return countParts.length ? '**共 ' + list.length + ' 处调整**：' + countParts.join('、') + '。' : '';
  }

  // T263 访谈协议：clarify 载荷归一化（新多问 questions[] ＋ 旧单问 question 兼容）。
  // 此前 question 全程无人读取——前端只存 options、正文只取 summary，UI 只显示
  // 「需要向你确认一下」＋裸选项按钮，用户根本不知道被问了什么。
  function _harnessClarifyQuestions(clarify) {
    if (!clarify || typeof clarify !== 'object') return [];
    const clean = item => ({
      question: String((item && item.question) || '').trim(),
      options: Array.isArray(item && item.options) ? item.options.map(opt => String(opt || '').trim()).filter(Boolean) : [],
    });
    if (Array.isArray(clarify.questions) && clarify.questions.length) {
      return clarify.questions.map(clean).filter(item => item.question).slice(0, 3);
    }
    const legacy = clean(clarify);
    return legacy.question ? [legacy] : [];
  }

  function _harnessClarifyOptionList(clarify) {
    const questions = _harnessClarifyQuestions(clarify);
    if (questions.length) {
      return questions.reduce((acc, item) => acc.concat(item.options), []);
    }
    return (clarify && Array.isArray(clarify.options)) ? clarify.options.map(opt => String(opt || '').trim()).filter(Boolean) : [];
  }

  // 步骤 2（2026-12-11 计划）：零操作透明化。
  // 只有「改图类相位」需要查看范围与重试入口；答疑/创造/技能工坊的零操作是正常
  // 形态（纯回答/配方产物/技能产物），套「已检查全图 N 个节点」只会误导。
  function _harnessNoOpsScopePhase(phase) {
    return !['chat', 'preset', 'forge'].includes(String(phase || ''));
  }

  // 后端 review.py 给的 view_scope＝模型实际看到的范围；旧后端/早期出口没有时
  // 回落到 api 层挂的 snapshot_node_count / focus_node_count。两者都没有就不显示
  // 范围行（宁可少一行，不报假数）。
  function _harnessNoOpsViewInfo(data) {
    const view = data && data.view_scope && typeof data.view_scope === 'object' ? data.view_scope : {};
    const nodes = Number(view.nodes != null ? view.nodes : (data ? data.snapshot_node_count : NaN));
    const focus = Number(view.focus_count != null ? view.focus_count : (data ? data.focus_node_count : NaN));
    if (!Number.isFinite(nodes) || !Number.isFinite(focus)) return null;
    return { nodes: Math.max(0, Math.round(nodes)), focus: Math.max(0, Math.round(focus)) };
  }

  function _harnessAssistantContent(data, options) {
    const pureQuestion = !!(options && options.pureQuestion);
    const ops = Array.isArray(data.operations) ? data.operations : [];
    // 前端兜底：剥离推理模型可能残留的 <think> 思考块
    const rawSummary = typeof _stripThinkText === 'function' ? _stripThinkText(String(data.summary || '')) : String(data.summary || '').trim();
    const summary = rawSummary
      || (ops.length ? '已生成 ' + ops.length + ' 条图修改建议' : '模型没有提出可执行修改');
    const parts = [summary];
    // 步骤 2：零操作时紧接着原因给一行「本次查看」。数字来自后端 view_scope
    // （模型实际看到的节点/焦点），不是前端请求体积；不自动重试，只让人看懂范围。
    const noOpsView = (data.status === 'no_ops' && !pureQuestion && _harnessNoOpsScopePhase(data.phase))
      ? _harnessNoOpsViewInfo(data)
      : null;
    if (noOpsView) {
      parts.push('本次查看：' + noOpsView.nodes + ' 个节点 / ' + noOpsView.focus + ' 个焦点');
    }
    // T263：追问问题文本进气泡正文（编号列出，选项按钮仍渲染在其下方）
    const questions = _harnessClarifyQuestions(data.clarify);
    if (questions.length) {
      parts.push(questions.map((item, index) => '**问 ' + (index + 1) + '：' + item.question + '**'
        + (item.options.length ? '（可点下方选项快捷回答）' : '')).join('\n\n'));
    }
    // T122：正文只留计数概览一行，逐条清单由气泡内的可勾选卡承担
    const head = _buildHumanReadableReportHead(ops);
    if (head) parts.push(head);
    if ((data.warnings || []).length) parts.push('⚠️ ' + data.warnings.map(w => w.reason || '').join('；'));
    if (data.status === 'undo' && ops.length) {
      parts.push('已自动应用 ' + ops.length + ' 条撤销操作，可继续对助手说话。');
    } else if (data.confirm) {
      // 阶段1-1：复述确认分支——下方是确认卡不是清单，引导语同步换
      parts.push('这批改动较大：请先看下方复述，点「就这么改」再逐条勾选应用；说错了就点「不对，重说」。');
    } else if (ops.length) {
      parts.push('下方清单可逐条勾选后「应用所选」，或直接「应用全部」；不满意可「不保留修改」或撤销重跑。');
    }
    return parts.join('\n\n');
  }

  // ===== 主动体检芯片（2026-10-26，DSH 对照·方向 4 第 1 档）=====
  // 打开 Φ 面板时对绑定的画布跑一次本地零模型体检（POST /api/harness/graph/health →
  // harness/selfcheck.check_snapshot_consistency），发现孤立节点/断链时在对话流顶部
  // 挂一张建议芯片卡。点芯片＝把整理指令预填进输入框（不自动发送——模型调用只发生
  // 在用户自己点发送之后）；✕ 收起。同一画布同一组问题只主动提示一次（签名记进
  // localStorage；修好后记录清空，同款再犯会重新提示）。体检失败/结果为空零打扰。

  let harnessHealthHint = null;       // { sid, issues, sig, instruction }｜null＝当前无芯片
  let harnessHealthInflight = false;  // 开面板与应用后复检同拍到达时的并发闸

  function _harnessHealthStore() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY_HARNESS_HEALTH) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) { return {}; }
  }

  function _harnessHealthSaveStore(store) {
    // 只留最近 40 张画布的记录（按 ts 淘汰）：这个键是用户级全局的，不随画布清理走
    let out = store || {};
    const entries = Object.entries(out).filter(entry => entry[1] && typeof entry[1] === 'object');
    if (entries.length > 40) {
      entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
      out = {};
      entries.slice(0, 40).forEach(entry => { out[entry[0]] = entry[1]; });
    }
    try { localStorage.setItem(STORAGE_KEY_HARNESS_HEALTH, JSON.stringify(out)); } catch (e) {}
  }

  // 体检快照：整图原样（不做焦点裁剪——孤儿判定必须看全图）。剥掉撤销/拒绝标记已
  // 删除的节点与待生成的 blank 占位（它们没连线属预期，报出来全是噪声），连带剥掉
  // 只触及这两类节点的连线（会把它们误报成断链）；指向真正不存在节点的断链保留。
  function _harnessHealthSnapshot() {
    const state = _harnessGraphState() || {};
    const skip = new Set(Object.keys(state.harnessDeleted || {}));
    const viewNodes = _graphNodes();
    viewNodes.forEach(n => { if (n.kind === 'blank') skip.add(String(n.id || '')); });
    const nodes = viewNodes
      .filter(n => !skip.has(String(n.id || '')))
      .map(n => ({
        id: String(n.id || ''),
        kind: String(n.kind || ''),
        label: _nodeLabel(n) || '',
        moduleKey: String(n.moduleKey || n.module_key || ''),
      }));
    const edges = _graphEdges()
      .filter(e => !skip.has(String(e.from || '')) && !skip.has(String(e.to || '')))
      .map(e => ({ key: String(e.key || ''), from: String(e.from || ''), to: String(e.to || '') }));
    return { nodes, edges };
  }

  // 问题签名只看「问题集合本身」（类型＋位置）：节点正文/顺序无关。修好→记录清空→
  // 同款再犯时签名相同也会重新提示（判定依据是记录在不在，不是签名新鲜度）。
  function _harnessHealthSig(issues) {
    return issues
      .map(i => i.type + '|' + String(i.node_id || '') + '|' + String(i.edge_key || ''))
      .sort()
      .join(';');
  }

  function _harnessHealthTitle(issues) {
    const orphans = issues.filter(i => i.type === 'orphan').length;
    const broken = issues.filter(i => i.type === 'broken_edge').length;
    const parts = [];
    if (orphans) parts.push(orphans + ' 个孤立节点');
    if (broken) parts.push(broken + ' 条断链');
    return parts.join('、');
  }

  // 预填指令：点名节点（模型认得出目标）、给判断标准、说清「连不上就删」的出口
  function _harnessHealthInstruction(issues) {
    const orphans = issues.filter(i => i.type === 'orphan');
    const broken = issues.filter(i => i.type === 'broken_edge');
    const parts = [];
    if (orphans.length) {
      const names = orphans.slice(0, 5).map(i => '「' + (i.label || i.node_id) + '」').join('');
      parts.push('图里有 ' + orphans.length + ' 个没有任何连线的孤立节点（' + names
        + (orphans.length > 5 ? ' 等' : '') + '）。请整理：判断每个孤立节点与图里哪个节点关系最近，'
        + '补一条连线并写明关系；确实与整张图无关的，删除该节点');
    }
    if (broken.length) {
      parts.push('图里有 ' + broken.length + ' 条断链（连线指向已不存在的节点），请删除这些无效连线');
    }
    return parts.join('；') + '。';
  }

  function _harnessHealthChipHtml() {
    const hint = harnessHealthHint;
    if (!hint) return '';
    // 只在「芯片所属画布＝当前绑定画布」时渲染：面板内切到绑别的画布的 Φ 会话，
    // 芯片指令发不出去，挂出来就是死路
    const bound = (typeof _harnessBoundSid === 'function') ? _harnessBoundSid() : '';
    if (!bound || bound !== hint.sid) return '';
    return '<div class="graph-harness-health-chip" role="note">'
      + '<span class="graph-harness-health-chip-icon" aria-hidden="true">🩺</span>'
      + '<span class="graph-harness-health-chip-text">'
      + '<strong>图体检：图里有 ' + _escapeHtml(_harnessHealthTitle(hint.issues)) + '</strong>'
      + '<em>要不要整理？点「拟整理指令」帮你写好（发送前可改，发送才调模型）</em>'
      + '</span>'
      + '<button type="button" class="graph-harness-health-chip-act" onclick="applyHarnessHealthChip()">拟整理指令</button>'
      + '<button type="button" class="graph-harness-health-chip-close" onclick="dismissHarnessHealthChip()"'
      + ' aria-label="收起图体检提示" title="收起（同款问题不再提醒）">×</button>'
      + '</div>';
  }

  // 芯片状态变了要重渲染对话流，但两种场合必须让路：生成中（重渲染会撤掉实时气泡）、
  // 用户正看使用引导（_renderHarnessChat 会把引导视图打回聊天）。这两种场合芯片
  // 状态已就位，下一次自然触发的渲染会把它带出来。
  function _harnessHealthRefreshChat() {
    const chat = /** @type {any} */ (document.getElementById('graphHarnessChat'));
    if (!chat || chat._guideOpen) return;
    if (typeof harnessBusy !== 'undefined' && harnessBusy) return;
    if (typeof _renderHarnessChat === 'function') _renderHarnessChat();
  }

  async function runHarnessHealthCheck() {
    // 只体检「绑定且正打开」的画布：芯片预填的是改图指令，绑的不是当前画布时
    // 指令发不出去，提示就成了死路（与 runGraphHarness 的 canvasReady 同一门槛）
    const sid = (typeof _harnessBoundSid === 'function') ? _harnessBoundSid() : '';
    if (!sid || sid !== _sessionId()) return;
    if (harnessHealthInflight) return;
    harnessHealthInflight = true;
    const prevHint = harnessHealthHint;
    try {
      const snapshot = _harnessHealthSnapshot();
      if (!snapshot.nodes.length) {
        // 空画布：无结构问题可言，顺手清掉该画布的提示记录
        const store = _harnessHealthStore();
        if (store[sid]) { delete store[sid]; _harnessHealthSaveStore(store); }
        harnessHealthHint = null;
        if (prevHint && prevHint.sid === sid) _harnessHealthRefreshChat();
        return;
      }
      const resp = await fetch('/api/harness/graph/health', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot }),
      });
      if (!resp.ok) return; // 本地体检失败零打扰：面板保持原样
      const data = await resp.json();
      if (!data || data.status === 'error') return;
      // 只看结构问题：断链（error）＋孤立节点（warning）。duplicate_module 是 info 级
      // ——不同回答各带一个物理/数学视角模块在这张画布属正常形态，进芯片全是噪声
      // （左侧工具栏「图体检」面板仍看全量，含 info）。
      const issues = (Array.isArray(data.issues) ? data.issues : [])
        .filter(i => i && (i.severity === 'error' || i.severity === 'warning'));
      const store = _harnessHealthStore();
      if (!issues.length) {
        // 问题修好：清记录（同款再犯要能重新提示）、撤芯片
        if (store[sid]) { delete store[sid]; _harnessHealthSaveStore(store); }
        harnessHealthHint = null;
        if (prevHint && prevHint.sid === sid) _harnessHealthRefreshChat();
        return;
      }
      const sig = _harnessHealthSig(issues);
      const record = store[sid];
      if (record && record.sig === sig && record.dismissed) {
        // 收起过的同款问题：不再自动出现（图再变、问题没变就保持安静）
        harnessHealthHint = null;
        if (prevHint && prevHint.sid === sid) _harnessHealthRefreshChat();
        return;
      }
      const isNewPrompt = !(record && record.sig === sig);
      if (isNewPrompt) {
        store[sid] = { sig, dismissed: false, ts: Date.now() };
        _harnessHealthSaveStore(store);
      }
      harnessHealthHint = { sid, issues, sig, instruction: _harnessHealthInstruction(issues) };
      if (isNewPrompt) {
        _setHarnessStatus('图体检：图里有 ' + _harnessHealthTitle(issues) + '——可点对话顶部的芯片一键整理', 'ok');
        _harnessHealthRefreshChat();
      } else if (!prevHint || prevHint.sig !== sig) {
        // 提示过但当前没挂着（如刷新页面后）：恢复芯片即可，不再刷状态行
        _harnessHealthRefreshChat();
      }
    } catch (e) {
      // 零打扰红线：体检自身失败绝不打扰用户（面板保持原样）
    } finally {
      harnessHealthInflight = false;
    }
  }

  function applyHarnessHealthChip() {
    const hint = harnessHealthHint;
    if (!hint) return;
    // 芯片指令是改图语义：答疑/创造模式下预填的指令会被当纯问答/配方话术处理，
    // 先切回编辑模式（已是编辑则 no-op）。只预填不发送——点头（点发送）在前，
    // 模型调用在后。
    if (typeof chooseHarnessMode === 'function' && typeof /** @type {any} */ (window)._harnessMode === 'function'
      && /** @type {any} */ (window)._harnessMode() !== 'edit') {
      chooseHarnessMode('edit');
    }
    const inputEl = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('graphHarnessInstruction'));
    if (inputEl) { inputEl.value = hint.instruction; inputEl.focus(); }
    _setHarnessStatus('已拟好整理指令（发送前可修改），点发送执行', 'ok');
  }

  function dismissHarnessHealthChip() {
    const hint = harnessHealthHint;
    harnessHealthHint = null;
    if (hint) {
      const store = _harnessHealthStore();
      if (store[hint.sid]) {
        store[hint.sid].dismissed = true;
        store[hint.sid].ts = Date.now();
        _harnessHealthSaveStore(store);
      }
    }
    const chat = /** @type {any} */ (document.getElementById('graphHarnessChat'));
    if (chat && typeof chat.querySelectorAll === 'function') {
      chat.querySelectorAll('.graph-harness-health-chip').forEach(el => el.remove());
    }
    _setHarnessStatus('已收起图体检提示（同款问题不再提醒）', 'ok');
  }
