// @ts-check
function _findDraftNode(nodeId) {
  return graphView.nodeById[nodeId] || null;
}

function buildGraphPathForAnchor(anchor) {
  const parentId = String(anchor?.parentId || '');
  if (!parentId) return [];
  const sourceModule = anchor?.sourceModule || '';
  let current = null;
  const candidates = [];
  // 复用分支父模块解析（含 extend → socratic/learn 别名），再回退答案节点
  const modId = (typeof _resolveBranchModuleId === 'function')
    ? _resolveBranchModuleId(graphView.nodeById || {}, { parentId, sourceModule, branchType: anchor?.branchType || '' })
    : null;
  if (modId) candidates.push(modId);
  candidates.push(_graphNodeId('a', parentId));
  for (const id of candidates) {
    current = _findGraphNode(id);
    if (current) break;
  }
  if (!current) {
    return [{ kind: 'answer', timestamp: parentId, module: sourceModule || '' }];
  }
  const ordered = [];
  const visited = new Set();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    ordered.push(current);
    const incoming = (graphView.edges || []).find(edge => String(edge.to) === current.id && !edge.draft && !edge.link);
    current = incoming ? _findGraphNode(incoming.from) : null;
  }
  ordered.reverse();
  return ordered.map(node => ({
    kind: node.kind,
    timestamp: node.timestamp || '',
    module: node.moduleKey || '',
    branchType: node.branchType || '',
  }));
}

function _findDraftSourceNodeId(nodeId) {
  const edge = (graphView.edges || []).find(e => String(e.to) === String(nodeId) && e.draft);
  return edge ? edge.from : '';
}

// T152：草稿输入的持久位在节点对象——textarea 的值只活在本帧 DOM，任何一次
// 全量重渲都会整卡重建；输入即写回，重建的卡从对象取值（见 _renderDraftNodeHtml）
function draftInputChanged(nodeId, value) {
  const node = _findDraftNode(nodeId);
  if (node && node.kind === 'draft') node.draftInput = String(value == null ? '' : value);
}

// 草稿框回车发送（2026-11-13）：草稿是 textarea（要能打多行），过去只有「发送提问」
// 按钮能发，回车只换行——从端口拖出来的追问框看着像聊天输入框，用户按回车以为发了、
// 其实字还在框里。口径与画布「新会话」输入框一致：Enter 直接发、Shift+Enter 换行。
// 中文输入法组字期的回车是「选候选词」不是「发送」：Chromium 给 isComposing=true、
// 老 Safari 给 keyCode 229，两者都要放行，否则打拼音选词就把半句话发出去。
/** @returns {boolean | void} */
function draftInputKeydown(event, nodeId) {
  if (!event || event.key !== 'Enter' || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submitDraftQuestion(nodeId);
}

// 追问自动选路（2026-11-03）：回答方式胶囊回写。auto＝发送时让模型判断；
// direct/analysis＝用户手动定死，跳过判断。总开关（2026-11-13）关时连 auto
// 都不许写进节点：非法/旧值一律归一到 analysis，避免旧草稿绕过设置去调模型。
function draftRouteChanged(nodeId, value, btn) {
  const node = _findDraftNode(nodeId);
  if (!node || node.kind !== 'draft') return;
  const next = String(value || '').toLowerCase();
  const autoEnabled = (typeof followupAutoRouteEnabled === 'function') ? followupAutoRouteEnabled() : false;
  if (next === 'direct' || next === 'analysis') node.routeMode = next;
  else node.routeMode = autoEnabled ? 'auto' : 'analysis';
  const group = btn && typeof btn.closest === 'function' ? btn.closest('.graph-draft-route') : null;
  if (!group || typeof group.querySelectorAll !== 'function') return;
  group.querySelectorAll('.graph-draft-route-btn').forEach(item => {
    const current = item.getAttribute('data-route') === node.routeMode;
    item.classList.toggle('is-current', current);
    item.setAttribute('aria-pressed', current ? 'true' : 'false');
  });
}

// T152：全量重建前收集现存草稿（只收本会话的，切会话不跟人）；
// 草稿边一并收集，草稿卡才会带着来源连线一起回来
function _collectDraftCarry() {
  const sid = String(_currentSessionId() || '');
  return {
    nodes: (graphView.nodes || []).filter(n => n && n.kind === 'draft' && String(n.sessionId || '') === sid),
    edges: (graphView.edges || []).filter(e => e && e.draft),
  };
}

// T152：重建后把收集到的草稿带回 graphView（同 id 已被重建出来的跳过；
// 边两端都还在才带）——须在 _renderNodeHtml 拼接前调用，卡才会重新渲染出来
function _reapplyDraftCarry(carry) {
  if (!carry || !carry.nodes.length) return;
  const existIds = new Set(graphView.nodes.map(n => String(n.id)));
  const readd = carry.nodes.filter(n => !existIds.has(String(n.id)));
  if (!readd.length) return;
  graphView.nodes.push(...readd);
  readd.forEach(n => { graphView.nodeById[String(n.id)] = n; });
  graphView.edges.push(...carry.edges.filter(e => graphView.nodeById[String(e.from)] && graphView.nodeById[String(e.to)]));
}

function submitDraftQuestion(nodeId) {
  const node = _findDraftNode(nodeId);
  if (!node) return;
  const input = graphInner?.querySelector('[data-node-id="' + nodeId + '"] .graph-draft-input');
  // 框里空着＝采用灰色建议问题（placeholder 只是提示，不算已输入）；两者皆空才不动作
  const text = (input?.value || '').trim()
    || (typeof _draftSuggestionText === 'function' ? _draftSuggestionText(node).trim() : '');
  if (!text) return;
  const meta = node.portMeta || {};
  const sourceNodeId = _findDraftSourceNodeId(nodeId);
  if (typeof window.startQuestionWorkflow === 'function') {
    const opts = { sourceNodeId: sourceNodeId || '', sourcePort: meta.fromPort || '', draftNodeId: nodeId };
    // 只有「追问」口拖出的卡才带回答方式；其他草稿口不传，不进入自动选路。
    // 总开关（2026-11-13）关时把 auto／脏值／旧草稿统一压成 analysis，双保险之一。
    if (meta.branchType === 'followup') {
      const rm = String(node.routeMode || '').toLowerCase();
      const autoEnabled = (typeof followupAutoRouteEnabled === 'function') ? followupAutoRouteEnabled() : false;
      opts.followupRoute = (rm === 'direct' || rm === 'analysis') ? rm : (autoEnabled ? 'auto' : 'analysis');
    }
    window.startQuestionWorkflow(text, opts);
  }
}

function draftSocraticAnswer(nodeId) {
  if (phyIsReadonly()) { phyReadonlyBlock('作答追问'); return; }
  const node = _findDraftNode(nodeId);
  if (!node) return;
  const meta = node.portMeta || {};
  if (typeof window.startSocraticAnswer === 'function') {
    // 第 7 参传来源端口：回答完成后新节点连回被拖出的那个问题端口；
    // 第 8 参（T361）：草稿知道自己从哪颗节点拖出来，直接带给工作流落点，
    // 不靠 timestamp 反查（草稿端口是「问题1/2/3」，反查要落到 socratic 模块节点上）
    window.startSocraticAnswer(meta.question || '', meta.level || 'basic', meta.parentId || '', meta.sourceModule || 'extend', node.x, node.y, meta.fromPort || '',
      { sourceNodeId: _findDraftSourceNodeId(nodeId) || '', sourcePort: meta.fromPort || '' });
  }
}

function draftAskAi(nodeId) {
  const node = _findDraftNode(nodeId);
  if (!node) return;
  const meta = node.portMeta || {};
  const question = meta.question || '';
  // 空问题不再静默退出（T56②）：兜底端口没解析出问题文本时给出去向，而不是点了
  // 没反应；配方侧的根治是 fallback.mode: label_questions_from_text（P2 落地）
  if (!question) {
    toastMsg('这个出口没有解析出可用的问题文本，请直接在草稿里输入后发送');
    return;
  }
  const sourceNodeId = _findDraftSourceNodeId(nodeId);
  if (typeof window.startQuestionWorkflow === 'function') {
    window.startQuestionWorkflow(question, { sourceNodeId: sourceNodeId || '', sourcePort: meta.fromPort || '', draftNodeId: nodeId });
  }
}

function removeDraftNode(nodeId) {
  const node = graphView.nodeById[nodeId];
  if (!node || node.kind !== 'draft') return;
  graphView.nodes = graphView.nodes.filter(item => item.id !== nodeId);
  delete graphView.nodeById[nodeId];
  graphView.edges = graphView.edges.filter(edge => edge.to !== nodeId && edge.from !== nodeId);
  graphInner?.querySelector('[data-node-id="' + nodeId + '"]')?.remove();
  _measureNodes();
  _redrawEdges();
  _updateNodeTransforms();
}

function _extractRawModuleSection(content, moduleKey) {
  const text = String(content || '');
  if (moduleKey === 'socratic' || moduleKey === 'learn') {
    const extendMatch = text.match(/<extend>([\s\S]*?)<\/extend>/i);
    return extendMatch ? _stripModuleHeading(extendMatch[1], moduleKey) : '';
  }
  const re = new RegExp('<' + moduleKey + '>([\\s\\S]*?)</' + moduleKey + '>', 'i');
  const match = text.match(re);
  return match ? match[1].trim() : '';
}

function _replaceExtendSubsection(extendContent, moduleKey, newSection) {
  const header = moduleKey === 'socratic' ? '苏格拉底追问' : '进阶学习方向';
  const re = new RegExp('(^|\\n)(#{1,6}\\s*[^\\n]*' + header + '[^\\n]*\\n?)([\\s\\S]*?)(?=\\n#{1,6}\\s*[^\\n]*(?:苏格拉底追问|进阶学习方向)[^\\n]*|$)', 'i');
  if (re.test(String(extendContent || ''))) {
    return String(extendContent || '').replace(re, (match, pre, heading, oldContent) => {
      return pre + heading + String(newSection || '').trim();
    });
  }
  return String(extendContent || '') + '\n\n## ' + header + '\n' + String(newSection || '').trim();
}

function _replaceModuleContent(content, moduleKey, reply) {
  const text = String(content || '');
  let newSection = String(reply || '').trim();
  const tagRe = new RegExp('<' + moduleKey + '>([\\s\\S]*?)</' + moduleKey + '>', 'i');
  const tagMatch = newSection.match(tagRe);
  if (tagMatch) newSection = tagMatch[1].trim();

  if (moduleKey === 'socratic' || moduleKey === 'learn') {
    const innerExtend = newSection.match(/<extend>([\s\S]*?)<\/extend>/i);
    if (innerExtend) newSection = _stripModuleHeading(innerExtend[1], moduleKey);
    else newSection = _stripModuleHeading(newSection, moduleKey);
    const extendMatch = text.match(/<extend>([\s\S]*?)<\/extend>/i);
    if (extendMatch) {
      const updated = _replaceExtendSubsection(extendMatch[1], moduleKey, newSection);
      return text.replace(/<extend>[\s\S]*?<\/extend>/i, '<extend>\n' + updated.trim() + '\n</extend>');
    }
  }

  const escaped = String(moduleKey).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('<' + escaped + '>[\\s\\S]*?</' + escaped + '>', 'i');
  if (re.test(text)) {
    return text.replace(re, () => '<' + moduleKey + '>\n' + newSection.trim() + '\n</' + moduleKey + '>');
  }
  return text + '\n<' + moduleKey + '>\n' + newSection.trim() + '\n</' + moduleKey + '>';
}

function _regenLengthError() {
  const err = /** @type {any} */ (new Error('思考耗尽输出预算，建议换模型'));
  err.code = 'finish_length_empty';
  err.finishReason = 'length';
  return err;
}

function _regenAbortError() {
  const err = new Error('已停止');
  err.name = 'AbortError';
  return err;
}

async function _regenerateModuleContent(message, moduleKey, confusion, signal) {
  if (moduleKey === 'viz') {
    // 可视化模块必须返回完整 HTML 页面，优先使用专门的 HTML 模型，失败时回退主模型。
    if (typeof _requestVisualizationHtml !== 'function') throw new Error('可视化生成模块未加载，请刷新页面后重试');
    const html = await _requestVisualizationHtml(
      message?.content || '',
      signal || undefined,
      '用户对当前版本有反馈/新要求：' + (confusion || '整体重新生成一版，换一种讲法')
    );
    return _replaceModuleContent(message?.content || '', moduleKey, '## 交互探索\n\n```html\n' + html + '\n```');
  }

  const moduleLabel = (GRAPH_MODULE_META[moduleKey] || {}).label || moduleKey;
  const original = _extractRawModuleSection(message?.content || '', moduleKey) || '（没有原内容）';
  // 2026-10-13 泛化：从旧「没看懂→一律简讲」（该分支 2026-10-17 T335 已退役）扩成
  // 「按用户反馈/要求定向修订」——写了具体问题只改该问题，提出新要求按要求调，
  // 留空（可留空直发）才整体换讲法。
  const prompt = '用户对下面「' + moduleLabel + '」模块的当前版本不满意，或对它有新的要求。'
    + '请只重新生成这个模块，不改变其他模块。'
    + '规则：用户指出了具体问题时，只针对该问题修改，没提到的部分尽量原样保留；'
    + '用户提出了新要求时，按要求调整；用户没有说明具体问题时，换一种更清楚、更生活化的讲法整体重讲。'
    + '保留公式和 Markdown；如果是苏格拉底追问或进阶学习，只输出该小节内容，格式不变。\n\n'
    + '当前版本：\n' + original + '\n\n用户的反馈或要求：\n'
    + (confusion || '（用户没有具体说明，请换一种讲法重讲）');
  let reply = '';

  if (typeof getActiveModelForRole === 'function') {
    let agentModel = getActiveModelForRole('agent');
    if ((moduleKey === 'socratic' || moduleKey === 'learn') && typeof getActiveModelForRole === 'function') {
      const branchModel = getActiveModelForRole('branch');
      if (branchModel) agentModel = branchModel;
    }
    if (agentModel && typeof proxyChatWithModel === 'function' && typeof collectStreamText === 'function') {
      // 讲解方式后缀（T613）：门槛＋风格＋自定义偏好一律挂末条 user 尾部，不占 system。
      // 与主聊天 models_routes 同一位置——system 保持常驻可缓存，切风格不伤前缀。
      const resp = await proxyChatWithModel(agentModel, {
        messages: [
          { role: 'user', content: prompt + getPedagogySuffix() }
        ],
        stream: true,
        session_bucket: 'phymathia-module',
        // 槽位思考（2026-10-11）：苏格拉底/进阶学习重生成走 branch 槽，其余跟主模型槽
        thinking: getSlotThinkingForRole(moduleKey === 'socratic' || moduleKey === 'learn' ? 'branch' : 'agent'),
      }, signal || undefined);
      const streamInfo = {};
      reply = await collectStreamText(resp, null, { signal, info: streamInfo });
      if (signal && signal.aborted) throw _regenAbortError();
      if (reply.trim()) return _replaceModuleContent(message?.content || '', moduleKey, reply);
      // 模型明明配了却空回复：不再误报「未配置 AI 模型」；思考耗尽预算单独点名原因。
      if (streamInfo.finishReason === 'length') throw _regenLengthError();
      throw new Error('模型返回了空内容');
    }
  }

  if (typeof showToast === 'function') showToast('未配置 AI 模型，请在模型设置中配置');
  throw new Error('未配置 AI 模型，请在模型设置中配置');
}

const _generatingVizNodes = new Set();

// 这颗 viz 是否已经有完整成品：消息链读回答的 <viz> 分节，工作流节点读 content＋
// 输入哈希（人工定稿也算成品）。任务「重试」与后台发射前的幂等闸共用——活儿已经
// 在时不再烧一次模型（E2E 2026-11-22 case 3）。
function _vizNodeAlreadyGenerated(nodeId) {
  const node = typeof _findGraphNode === 'function' ? _findGraphNode(String(nodeId)) : null;
  if (!node) return false;
  if (node.messageIndex >= 0) {
    const message = (typeof _getChatHistory === 'function' ? _getChatHistory() : [])[node.messageIndex];
    if (!message) return false;
    const sections = typeof parseXmlSections === 'function' ? parseXmlSections(message.content || '') : {};
    // 合法内容单与完整 HTML 都算成品（2026-12-13 模板化第 1 步）。
    if (typeof _hasVisualizationHtml !== 'function') return false;
    if (_hasVisualizationHtml(sections.viz || '')) return true;
    // parseXmlSections 给的是 inner，校验器认带标签的整段：补回标签再判。
    const specInner = String(sections['viz-spec'] || '').trim();
    return !!specInner && typeof vizSpecHas === 'function'
      && vizSpecHas('<viz-spec>\n' + specInner + '\n</viz-spec>');
  }
  if (!String(node.content || '').trim()) return false;
  if (node.humanDone) return true;
  try { return node.inputHash === _nodeInputHash(node); } catch (e) { return false; }
}
/** @type {any} */ (window).vizNodeAlreadyGenerated = _vizNodeAlreadyGenerated;

// 生成交互可视化。忙时排队（2026-10-11）：过去这里直接挡回去（「正在生成回答，稍候再
// 生成可视化」）——用户点了只得到一句拒绝。现在收进队列，轮到它时队列把视图切回这张画布。
// 它自己那颗 AbortController 也接上了任务账：面板上的「停」掐得掉这条流（过去是一颗
// 谁都不认领的 controller）。
async function generateVizNode(nodeId, fromQueue = false, handoffTaskId = null) {
  // 静默早退是「点了没反应」的元凶（2026-11-27 用户报生成不了viz、日志里连请求都没有）：
  // 三条早退各留一句结论，至少让用户知道卡在哪，而不是对着按钮反复点。
  if (_generatingVizNodes.has(nodeId)) {
    if (typeof showToast === 'function') showToast('这条可视化正在生成中');
    return;
  }
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'module' || node.moduleKey !== 'viz') {
    console.warn('[viz] 非交互可视化节点，忽略生成请求:', nodeId);
    return;
  }
  const messages = _getChatHistory();
  const message = messages[node.messageIndex];
  if (!message) {
    if (typeof showToast === 'function') showToast('找不到这条回答的原文，无法生成可视化');
    return;
  }
  // 幂等闸（E2E 2026-11-22 case 3）：成品已经在时（刷新续跑先完成、任务重试晚到）
  // 不再发请求，只把账面收干净。
  if (typeof _vizNodeAlreadyGenerated === 'function' && _vizNodeAlreadyGenerated(nodeId)) {
    if (handoffTaskId && typeof _taskFinish === 'function') _taskFinish(handoffTaskId, 'done', '可视化已生成');
    if (typeof showToast === 'function') showToast('可视化已生成，无需重跑');
    return;
  }

  // viz 后台通道（2026-11-22）：点「生成可视化」后前台立刻放行——不进队列、不挡
  // 接着提的问题。开关关/超限（≤2 条）时 vizBgLaunchMessage 返回 false，走下方旧路径
  // （排队 + 同步），行为逐字节等于上线前。
  // background=true 时进度胶囊/终态文案一律不写（E2E case 1），模型用后台快照。
  const _run = async (signal, background, snapshot) => {
    const vizOpts = { quiet: !!background };
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'htmlModel')) vizOpts.htmlModel = snapshot.htmlModel;
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'agentModel')) vizOpts.agentModel = snapshot.agentModel;
    if (snapshot && snapshot.htmlThinking !== undefined) vizOpts.htmlThinking = snapshot.htmlThinking;
    if (snapshot && snapshot.agentThinking !== undefined) vizOpts.agentThinking = snapshot.agentThinking;
    const nextContent = await ensureVisualization(message.content || '', signal, vizOpts);
    if (signal && signal.aborted) throw (typeof _regenAbortError === 'function' ? _regenAbortError() : new Error('已停止'));
    if (nextContent === message.content) {
      throw new Error('模型未返回完整 HTML 页面，请检查模型配置后重试');
    }
    const _updVizMsg = /** @type {any} */ (window).updateChatHistoryMessage;
    const updated = typeof _updVizMsg === 'function'
      ? _updVizMsg(message.timestamp, item => ({ ...item, content: nextContent }))
      : false;
    if (!updated) throw new Error('未找到对应的回答消息');
    if (typeof saveCurrentSession === 'function') await saveCurrentSession();
    if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
    if (typeof renderCurrentChat === 'function') await renderCurrentChat();
    else if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
    if (!background && typeof window.setProgressTerminal === 'function') window.setProgressTerminal('可视化已生成');
    if (typeof showToast === 'function') showToast('交互可视化已生成');
  };
  if (!fromQueue && typeof vizBgLaunchMessage === 'function'
      && vizBgLaunchMessage(nodeId, _run, () => {
        _generatingVizNodes.delete(nodeId);
        const afterBgNode = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
        if (afterBgNode && typeof _refreshWorkflowNodeUi === 'function') _refreshWorkflowNodeUi(afterBgNode);
      })) {
    if (handoffTaskId && typeof _taskFinish === 'function') _taskFinish(handoffTaskId, 'done', '已转后台');
    _generatingVizNodes.add(nodeId);
    // 立刻刷新卡面：消息派生 viz 节点不靠 node.busy 置忙，不刷则要等成品落盘才第一次重绘
    if (typeof _refreshWorkflowNodeUi === 'function') _refreshWorkflowNodeUi(node);
    return;
  }
  if (!fromQueue && typeof _isSendBusy === 'function' && _isSendBusy()) {
    _enqueueNodeJob('生成可视化', function(taskId) {
      if (typeof _queuedJobNodeGuard === 'function' && !_queuedJobNodeGuard(taskId, nodeId)) return;
      return generateVizNode(nodeId, true, taskId);
    }, {
      kind: 'node',
      replay: { nodeJob: { id: nodeId, kind: 'viz' } },
    });
    return;
  }

  const jobAbort = new AbortController();
  const taskId = (typeof _taskBeginNodeJob === 'function')
    ? _taskBeginNodeJob({ title: '生成可视化', nodeId: nodeId, nodeKind: 'viz' })
    : null;
  if (handoffTaskId && typeof _taskFinish === 'function') _taskFinish(handoffTaskId, 'done', '已交给生成');
  if (taskId && typeof _taskBindCancel === 'function') _taskBindCancel(taskId, () => jobAbort.abort());

  _generatingVizNodes.add(nodeId);
  if (typeof _refreshWorkflowNodeUi === 'function') _refreshWorkflowNodeUi(node);
  try {
    await _run(jobAbort.signal);
    if (typeof hideProgress === 'function') hideProgress();
    if (taskId && typeof _taskFinish === 'function') _taskFinish(taskId, 'done');
  } catch (err) {
    const aborted = jobAbort.signal.aborted || (err && err.name === 'AbortError');
    console.warn('Generate visualization node failed:', err);
    if (typeof hideProgress === 'function') hideProgress();
    if (!aborted && typeof showToast === 'function') showToast('生成可视化失败：' + (err.message || err));
    if (taskId && typeof _taskFinish === 'function') {
      _taskFinish(taskId, aborted ? 'stopped' : 'error', aborted ? '已停止' : ((err && err.message) || '生成失败'));
    }
  } finally {
    _generatingVizNodes.delete(nodeId);
    // 成功路径 renderCurrentChat 已重绘；失败/中止路径靠这里把等待波浪清回原有内容/空态。
    const afterVizNode = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
    if (afterVizNode && typeof _refreshWorkflowNodeUi === 'function') _refreshWorkflowNodeUi(afterVizNode);
  }
}

// 带要求重生成的内核出口（前身「没看懂」重讲，2026-10-17 T335 退役了没看懂分支本体，
// 面板修订路保留）：任务列表的「重试」要按当初那句要求原样重跑（tasks.js 的
// replay.nodeJob.kind==='regen'），而那时候面板早就没了——所以留一个不经 UI 的入口。
// 2026-10-13 起按节点分流量：消息模块节点走 _applyNodeRegenerate（写回 message），
// 工作流节点走 _applyWorkflowNodeRegenerate（写回 node.content）。
// @ts-ignore
window.regenNodeWith = function(nodeId, confusion) {
  const node = _findGraphNode(nodeId);
  if (node && !(node.messageIndex >= 0)) return _applyWorkflowNodeRegenerate(nodeId, confusion || '');
  return _applyNodeRegenerate(nodeId, confusion || '');
};

// ===== 重新生成预警（T303，方案 A：只提示不拦链）=====
// 数下游：沿已保存连线 BFS（穿过中转/汇聚的直通都算），返回不含自己的可达节点数。
function _countDownstreamNodes(nodeId) {
  const state = _graphState();
  const connections = (state && state.connections) || [];
  const start = String(nodeId);
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    connections.forEach(c => {
      if (!c) return;
      const to = String(c.to || '');
      if (String(c.from) === cur && to && !seen.has(to)) { seen.add(to); queue.push(to); }
    });
  }
  return seen.size - 1;
}

// 下游里人工定稿（T355 humanDone）的颗数：重生成上游不会覆盖这些节点的内容，
// 预警里单独点名，用户才知道哪些下游受保护、哪些才是真的可能失效
function _countDownstreamHumanDone(nodeId) {
  const state = _graphState();
  const connections = (state && state.connections) || [];
  const start = String(nodeId);
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    connections.forEach(c => {
      if (!c) return;
      const to = String(c.to || '');
      if (String(c.from) === cur && to && !seen.has(to)) { seen.add(to); queue.push(to); }
    });
  }
  let count = 0;
  seen.forEach(id => {
    if (id === start) return;
    const node = typeof _findGraphNode === 'function' ? _findGraphNode(id) : null;
    if (node && node.humanDone) count += 1;
  });
  return count;
}

// 用户拍板口径：说「可能失效」不说「会失效」——下游是按旧内容生成的，对不对得
// 上要看新旧内容差多少，系统不替用户断言。面板路（带要求重生成）提示写在面板
// 里、点发送即确认；直接按钮路（工作流/空白）走 confirm。无下游一律不打扰。
// 返回 false＝用户取消，调用方就此打住。
function _warnDownstreamBeforeRegenerate(node) {
  if (!node) return true;
  const n = _countDownstreamNodes(node.id);
  if (!n) return true;
  const humanCount = _countDownstreamHumanDone(node.id);
  const humanNote = humanCount ? '\n其中 ' + humanCount + ' 颗是你人工定稿的内容，重新生成不会覆盖它们。' : '';
  return confirm('该节点重新生成后，下游 ' + n + ' 颗节点可能失效。' + humanNote + '\n仍要重新生成吗？');
}

function graphOpenRegenerate(nodeId) {
  const node = _findGraphNode(nodeId);
  const el = graphInner?.querySelector('[data-node-id="' + nodeId + '"]');
  if (!node || !el) return;
  const existing = el.querySelector('.graph-regenerate-panel');
  if (existing) {
    existing.remove();
    el.classList.remove('graph-regen-open');
    _measureNodes();
    _updateNodeTransforms();
    return;
  }
  const main = el.querySelector('.graph-node-main');
  if (!main) return;
  const downstreamCount = _countDownstreamNodes(nodeId);
  const humanCount = typeof _countDownstreamHumanDone === 'function' ? _countDownstreamHumanDone(nodeId) : 0;
  const warnHtml = downstreamCount
    ? '<div class="graph-regenerate-warn">该节点重新生成后，下游 ' + downstreamCount + ' 颗节点可能失效'
      + (humanCount ? '；其中 ' + humanCount + ' 颗人工定稿内容不会被覆盖' : '') + '</div>'
    : '';
  // 面板开着的宿主节点抬到兄弟节点之上：画布按 DOM 顺序叠放，下游节点常压住面板
  // 按钮排（真机实证：物理视角的面板被正下方的数学视角整卡盖住，按钮点不到——
  // T336 遮挡同族）。面板收起/节点重绘时随重建自然回落
  el.classList.add('graph-regen-open');
  // 空白节点（2026-10-24 T402）：面板语义多一条「留空＝按卡上要求重跑」——卡上要求框
  // 是输入，反馈框只改「不满意度」，两者分工要在占位文案里说清（用户拍板口径）。
  const placeholder = node.kind === 'blank'
    ? '哪里不满意？写字＝保留当前内容只按反馈改；留空＝按卡上要求重新生成'
    : '哪里不满意，或想加点什么？可留空。例如：第三步跳步了 / 太啰嗦 / 换个比喻';
  main.insertAdjacentHTML('beforeend',
    '<div class="graph-regenerate-panel">'
    + '<textarea class="graph-regenerate-input" rows="3" placeholder="' + placeholder + '" onkeydown="return regenerateInputKeydown(event, \'' + nodeId + '\')"></textarea>'
    + warnHtml
    + '<div class="graph-regenerate-actions">'
    + '<button class="graph-draft-btn" onclick="closeRegeneratePanel(\'' + nodeId + '\')">取消</button>'
    + '<button class="graph-draft-btn graph-draft-send graph-icon-btn" onclick="submitRegenerateNode(\'' + nodeId + '\')" title="重新生成此节点">' + _sendPlaneIconHtml() + '</button>'
    + '</div></div>'
  );
  _measureNodes();
  _redrawEdges();
  _updateNodeTransforms();
}

function closeRegeneratePanel(nodeId) {
  const el = graphInner?.querySelector('[data-node-id="' + nodeId + '"]');
  el?.querySelector('.graph-regenerate-panel')?.remove();
  el?.classList.remove('graph-regen-open');
  _measureNodes();
  _redrawEdges();
  _updateNodeTransforms();
}

// 带要求重生成的内核（旧称「没看懂」面板，分支本体已退役、面板路保留）：只干这一件事，
// 失败**抛出去**（调用方各自决定怎么提示、怎么记账）。从面板点的那条路在上面包一层
// 错误显示；排队那条路由队列接住异常，面板上那条任务会自动标「失败」。
// _regeneratingNodes 是这颗节点自己的忙态（T58「防并发重入」的正确口径）：
// 过去画布把 `isStreaming`（别处的回答在生成）当成它的忙态、直接置灰按钮，等于把
// 排队入口自己封了（2026-10-11 改：别处忙 → 排队；这颗自己忙 → 才置灰）。
const _regeneratingNodes = new Set();

async function _applyNodeRegenerate(nodeId, confusion) {
  if (_regeneratingNodes.has(nodeId)) return;
  const preRegenNode = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
  const preModuleLabel = (preRegenNode && GRAPH_MODULE_META[preRegenNode.moduleKey]
    && GRAPH_MODULE_META[preRegenNode.moduleKey].label) || '节点';
  // #506（2026-12-27）：消息模块重生成过去既无 controller 也无任务行（viz 分支还另建孤儿
  // AbortController），用户在 UI 上没有任何办法停它。补齐与 _applyWorkflowNodeRegenerate
  // 同款的 jobAbort＋任务列表可取消行；replay 记成 kind:'regen'，历史行「重试」走 regenNodeWith。
  const jobAbort = new AbortController();
  const taskId = (typeof _taskBeginNodeJob === 'function')
    ? _taskBeginNodeJob({ title: '重新生成' + preModuleLabel, nodeId: nodeId, nodeKind: 'regen' })
    : null;
  if (taskId && typeof _taskPatch === 'function') {
    _taskPatch(taskId, { replay: { nodeJob: { id: nodeId, kind: 'regen', text: confusion || '' } } });
  }
  if (taskId && typeof _taskBindCancel === 'function') _taskBindCancel(taskId, () => jobAbort.abort());
  _regeneratingNodes.add(nodeId);
  if (preRegenNode && typeof vizHtmlWaveNeeded === 'function' && vizHtmlWaveNeeded(preRegenNode)
      && typeof _refreshWorkflowNodeUi === 'function') {
    _refreshWorkflowNodeUi(preRegenNode);
  }
  try {
    const node = _findGraphNode(nodeId);
    if (!node || !(node.messageIndex >= 0)) throw new Error('节点已不在画布上');
    const messages = _getChatHistory();
    const message = messages[node.messageIndex];
    if (!message) throw new Error('节点已不在画布上');
    const newContent = await _regenerateModuleContent(message, node.moduleKey, confusion, jobAbort.signal);
    if (jobAbort.signal.aborted) throw _regenAbortError();
    const _updRegenMsg = /** @type {any} */ (window).updateChatHistoryMessage;
    const updated = typeof _updRegenMsg === 'function'
      ? _updRegenMsg(message.timestamp, item => ({ ...item, content: newContent }))
      : false;
    if (!updated) throw new Error('未找到对应的回答消息');
    if (typeof saveCurrentSession === 'function') await saveCurrentSession();
    else if (typeof saveSessionMessages === 'function') {
      await saveSessionMessages(currentSessionId, typeof chatHistory !== 'undefined' ? chatHistory : _getChatHistory());
    }
    if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
    if (typeof renderCurrentChat === 'function') await renderCurrentChat();
    if (taskId && typeof _taskFinish === 'function') _taskFinish(taskId, 'done');
  } catch (err) {
    const aborted = jobAbort.signal.aborted || (err && err.name === 'AbortError');
    if (taskId && typeof _taskFinish === 'function') {
      _taskFinish(taskId, aborted ? 'stopped' : 'error', aborted ? '已停止' : ((err && err.message) || '重新生成失败'));
    }
    throw err;
  } finally {
    _regeneratingNodes.delete(nodeId);
    const postRegenNode = typeof _findGraphNode === 'function' ? _findGraphNode(nodeId) : null;
    if (postRegenNode && typeof vizHtmlWaveIsTarget === 'function' && vizHtmlWaveIsTarget(postRegenNode)
        && typeof _refreshWorkflowNodeUi === 'function') {
      _refreshWorkflowNodeUi(postRegenNode);
    }
  }
}

// ===== 工作流节点的「带要求重生成」（2026-10-13）=====
// 主流程画布上只有工作流节点，「重新生成」过去点了直跑、没处写字。现在按钮也弹
// graphOpenRegenerate 面板：留空直发＝回 runWorkflowNode 原管线整体重跑（现状行为）；
// 写了字＝修订式——旧内容+用户反馈一起喂模型，只改用户指出的点，其余尽量保留。
function _regenNodeActionLabel(node) {
  if (!node) return '重新生成';
  const metaLabel = (GRAPH_MODULE_META[node.moduleKey] || {}).label
    || (typeof _workflowProgressLabel === 'function' ? _workflowProgressLabel(node) : '');
  return '重新生成' + (metaLabel || node.title || '节点');
}

async function _regenWorkflowNodeContent(node, text, signal, oldContent) {
  // 修订底稿由调用方显式传入（T339：开跑前 content 已被版本账清空，不能再从节点上读）
  const old = String(oldContent != null ? oldContent : node.content || '').trim();
  if (!old) throw new Error('节点还没有内容，直接用「生成」即可');
  // Q5-P / T5-B：带字修订改走 card_regenerate 任务单——底座、Skill、难度/风格与旧文由后端打包台统一组装
  let model = null;
  let role = 'agent';
  // 模型槽跟这颗节点生成时同槽（配方/苏格拉底·进阶/可视化的专用槽照旧生效），回退主模型
  if (typeof _slotCallForWorkflowNode === 'function') {
    const slot = _slotCallForWorkflowNode(node);
    if (slot) { model = slot.model; role = slot.role || 'agent'; }
  }
  if (!model && typeof getActiveModelForRole === 'function') model = getActiveModelForRole('agent');
  if (!model || typeof proxyChatWithModel !== 'function' || typeof collectStreamText !== 'function') {
    if (typeof showToast === 'function') showToast('未配置 AI 模型，请在模型设置中配置');
    throw new Error('未配置 AI 模型，请在模型设置中配置');
  }
  // 取材附图（T381）：重试/带字重生成也是发送链——上游素材篮的图随修订请求走，
  // 否则「按这张图重写」时模型看不到图。messages 直传格式的附图由服务端
  // _attach_images_to_last_user 挂到最后一条 user 消息（无图→纯字符串，回归锚）
  // 苏格拉底闭环作答（socraticMeta）连「带字重生成」也不带图：闭环状态机与
  // 作答口径维持 2026-10-23 拍板（[苏格拉底回答] 提示词＋文字作答）
  const images = (node && node.socraticMeta)
    ? null
    : (typeof _workflowImageDataUrls === 'function' ? await _workflowImageDataUrls(node) : null);
  const _cid = (typeof getCurrentSessionId === 'function' ? getCurrentSessionId() : '') || (typeof _workflowSessionId === 'function' ? _workflowSessionId() : '');
  // L5-02 生成前先落图屏障：失败直接抛错中止，外层兜回旧版、不发模型请求
  let _regenRevision = 0;
  if (typeof window !== 'undefined' && typeof window.flushGraphStateForGeneration === 'function') {
    const _fr = await window.flushGraphStateForGeneration(_cid);
    if (!_fr || !_fr.ok) throw new Error('画布同步失败，已中止修订（未调用模型）');
    _regenRevision = (_fr.receipt && _fr.receipt.revision) || 0;
  }
  const buildBody = imgs => ({
    contract_version: 2,
    task_kind: 'card_regenerate',
    intent: 'revise',
    revision_text: String(text || ''),
    level: typeof currentLevel !== 'undefined' ? currentLevel : 'university',
    style: typeof getCurrentStyleValue === 'function' ? getCurrentStyleValue() : '',
    custom_style: typeof getCurrentCustomStyleValue === 'function' ? getCurrentCustomStyleValue() : '',
    use_prior_knowledge: !(typeof window !== 'undefined' && typeof window.independentAnswerEnabled === 'function' && window.independentAnswerEnabled()),
    use_profile: true,
    stream: true,
    session_id: (typeof _workflowSessionId === 'function' ? _workflowSessionId() : '') || _cid,
    session_bucket: 'phymathia-module',
    thinking: getSlotThinkingForRole(role),
    canvas_id: _cid,
    node_id: String(node.id || ''),
    ...(_regenRevision ? { revision: _regenRevision } : {}),
    ...(node && node.genTaskId ? { gen_task_id: node.genTaskId, gen_task_kind: 'content' } : {}),
    ...(node && node._retryOfGenTaskId ? { retry_of: node._retryOfGenTaskId } : {}),
    ...(imgs ? { images: imgs } : {}),
  });
  const resp = typeof _sendWithImagesFallback === 'function'
    ? await _sendWithImagesFallback(images, imgs => proxyChatWithModel(model, buildBody(imgs), signal))
    : await proxyChatWithModel(model, buildBody(null), signal);
  const streamInfo = {};
  const reply = await collectStreamText(resp, null, { signal, info: streamInfo });
  if (signal && signal.aborted) throw _regenAbortError();
  if (!(reply || '').trim()) {
    if (streamInfo.finishReason === 'length') throw _regenLengthError();
    throw new Error('模型返回了空内容');
  }
  return reply;
}

async function _applyWorkflowNodeRegenerate(nodeId, text) {
  if (_regeneratingNodes.has(nodeId)) return;
  const node = _findGraphNode(nodeId);
  if (!node) throw new Error('节点已不在画布上');
  if (!(text || '').trim()) {
    // 留空直发＝现状重跑。confirmed=true：下游提醒已写在面板里，发送即确认，不再二弹。
    return runWorkflowNode(nodeId, true, false, null, true);
  }
  // T341：节点自己正在生成（工作流/独立联系节点都算）——带字修订不能当场起跑：
  // 两条流会交替写同一颗 content，版本账还把中间态收成草稿版。收进队列并挂
  // waitNodeId，_flushSendQueue 会让它保持「等待中」，等这颗节点整条生成链收尾
  // （_nodeGenEnd）后自动接管。放行瞬间若又忙起来，这里会再排一次，不会并发。
  if (node.busy && typeof _enqueueNodeJob === 'function') {
    _enqueueNodeJob(_regenNodeActionLabel(node), function() {
      return _applyWorkflowNodeRegenerate(nodeId, text);
    }, {
      kind: 'node',
      replay: { nodeJob: { id: nodeId, kind: 'regen', text: text } },
      waitNodeId: nodeId,
    });
    return;
  }
  // T330：问题分析卡没有 node.content 可修订（正文在 analysis，由 _generateAnalysis
  // 产出）——带字＝写进 requirements 重跑分析（hash 随 requirements 变、force 保证真
  // 重跑），不走 _regenWorkflowNodeContent 修订内核（它吃 node.content，对分析卡会
  // 误报「节点还没有内容」）。
  if (node.kind === 'answer' && !node.manual && !node.socraticMeta && node.messageIndex < 0) {
    node.requirements = text.trim();
    // L5-09：带字修订前清旧 genTaskId 并保留 retry_of，防刷新命中 1h TTL 内旧缓冲
    if (typeof node.genTaskId === 'string' && node.genTaskId) node._retryOfGenTaskId = node.genTaskId;
    delete node.genTaskId;
    if (typeof _saveCustomNodes === 'function') _saveCustomNodes();
    return runWorkflowNode(nodeId, true, false, null, true);
  }
  _regeneratingNodes.add(nodeId);
  // 修订式也要进工作流忙态（2026-10-15 用户实证：徽标全程钉在「完成」，看不出在跑）：
  // 置 busy 后重绘，徽标「完成→生成中」、按钮区「生成中...」，与留空直发同观感。
  // 顺序照 _generateCustomNode 的老套路：先改账→快照→重绘（重绘从快照重建节点对象，
  // 之后的账一律 _findGraphNode 重取）。重绘会把面板收走，用户写的要求已随 text 带走。
  // 版本账（T339）：旧内容先抓出来当修订底稿（清空后 _regenWorkflowNodeContent 读不到
  // node.content 了），再收进账本、清空——修订期间节点从空白等待新版落地
  const revisionBase = String(node.content || '');
  // L5-09：带字修订必须清旧 genTaskId 并换新 id，避免刷新重放旧 done 缓冲覆盖新内容
  const prevGenTaskId = (typeof node.genTaskId === 'string' && node.genTaskId) ? node.genTaskId : '';
  delete node.genTaskId;
  if (typeof _beginWorkflowNodeVersionCycle === 'function') _beginWorkflowNodeVersionCycle(node);
  node.genTaskId = (typeof _newGenTaskId === 'function') ? _newGenTaskId() : '';
  node.genTaskKind = 'content';
  node._retryOfGenTaskId = prevGenTaskId || '';
  node.busy = true;
  node.status = 'running';
  if (typeof _saveCustomNodes === 'function') _saveCustomNodes();
  if (typeof _refreshWorkflowNodeStatusUi === 'function') _refreshWorkflowNodeStatusUi(node);
  else if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
  if (typeof _nodeGenBegin === 'function') _nodeGenBegin(nodeId);
  const jobAbort = new AbortController();
  const taskId = (typeof _taskBeginNodeJob === 'function')
    ? _taskBeginNodeJob({ title: _regenNodeActionLabel(node), nodeId: nodeId, nodeKind: node.kind })
    : null;
  if (taskId && typeof _taskBindCancel === 'function') {
    const activeGenId = node.genTaskId || '';
    _taskBindCancel(taskId, () => {
      if (activeGenId && typeof _cancelServerGeneration === 'function') _cancelServerGeneration(activeGenId);
      jobAbort.abort();
    });
  }
  let done = false;
  try {
    const reply = await _regenWorkflowNodeContent(node, text, jobAbort.signal, revisionBase);
    // 生成链里画布可能整体重建、节点对象被换成新对象：账必须读画布上活着的那个；
    // 人切走画布时兜底到节点所属会话的 state（T419），只有真被删了才 throw
    const live = _findGraphNodeTail(nodeId);
    if (!live) throw new Error('节点已不在画布上');
    live.content = reply;
    live.summary = typeof _graphSummary === 'function' ? _graphSummary(reply) : reply.slice(0, 120);
    live.busy = false;
    live.generated = true;
    live.status = 'done';
    // 版本账（T339）：修订成品收作新版本
    if (typeof _commitWorkflowNodeVersion === 'function') _commitWorkflowNodeVersion(live);
    if (typeof _saveGraphNodeTail === 'function') _saveGraphNodeTail(live);
    if (taskId && typeof _taskFinish === 'function') _taskFinish(taskId, 'done');
    done = true;
  } catch (err) {
    const aborted = jobAbort.signal.aborted || (err && err.name === 'AbortError');
    // 忙账就地结清（与 _generateCustomNode 的 catch 同口径）：失败→「失败」徽标可重试；
    // 中止→旧内容一字未动，回「完成」。重绘从快照重建，账必须读画布上活着的那个
    const liveErr = _findGraphNodeTail(nodeId);
    const partialRegen = String((err && err.streamPartial) || '');
    if (liveErr && partialRegen.trim()) {
      // 05B / L5-28：带字修订已吐半截后断流，保留半截入版本账（旧版仍在 ‹› 前一格可回），
      // 不静默洗掉用户眼前内容；无 partial 的失败/中止仍兜回上一版。
      liveErr.content = partialRegen;
      liveErr.summary = typeof _graphSummary === 'function' ? _graphSummary(liveErr.content) : partialRegen.slice(0, 120);
      liveErr.busy = false;
      liveErr.status = 'error';
      if (typeof _commitWorkflowNodeVersion === 'function') _commitWorkflowNodeVersion(liveErr);
    } else if (liveErr) {
      liveErr.busy = false;
      liveErr.status = aborted ? 'done' : 'error';
      // 版本账（T339）：生成前旧内容已收账、content 已清空，中止/失败兜回上一版
      // ——「中止→旧内容一字未动」的口径由版本账续上
      if (typeof _restoreWorkflowNodeVersion === 'function') _restoreWorkflowNodeVersion(liveErr);
    }
    if (typeof _saveGraphNodeTail === 'function') _saveGraphNodeTail(liveErr);
    if (typeof _refreshWorkflowNodeStatusUi === 'function') _refreshWorkflowNodeStatusUi(liveErr);
    if (taskId && typeof _taskFinish === 'function') {
      _taskFinish(taskId, aborted ? 'stopped' : 'error', aborted ? '已停止' : ((err && err.message) || '重新生成失败'));
    }
    throw err;
  } finally {
    delete node._retryOfGenTaskId;
    _regeneratingNodes.delete(nodeId);
    // T341：修订自己也是一条生成链——排在同颗节点后面的修订/生成要等它整条收尾。
    if (typeof _nodeGenEnd === 'function') _nodeGenEnd(nodeId);
  }
  // 渲染必须放在摘掉忙账之后：按钮的置灰态读 _regeneratingNodes，先渲染会把
  // 「重新生成」钉死在「生成中...」（真机实证：mock 验证 B 通道当场抓到）
  if (done) {
    if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
    if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
  }
}

// 重生成面板输入框回车发送（2026-11-18）：口径同草稿追问框——Enter 直接重生成、
// Shift+Enter 换行；中文输入法组字期的回车（isComposing／keyCode 229）是选候选词，放行。
function regenerateInputKeydown(event, nodeId) {
  if (!event || event.key !== 'Enter' || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submitRegenerateNode(nodeId);
}

async function submitRegenerateNode(nodeId) {
  const node = _findGraphNode(nodeId);
  const el = graphInner?.querySelector('[data-node-id="' + nodeId + '"]');
  const panel = el?.querySelector('.graph-regenerate-panel');
  const input = panel?.querySelector('.graph-regenerate-input');
  if (!node || !el || !panel || !input) return;
  const text = input.value.trim();
  // 消息模块节点走 _applyNodeRegenerate（写回 message），工作流节点走
  // _applyWorkflowNodeRegenerate（写回 node.content；留空＝原管线整体重跑）。
  const isMessageModule = node.messageIndex >= 0;
  // 忙时排队（2026-10-11）：过去这条只在 isStreaming 时被按钮置灰挡住（工作流跑着反而
  // 能并发写同一颗节点）。现在统一收进队列，轮到它时切回这张画布再跑。面板先收起来——
  // 等待期间画布会重建好几次，那个 textarea 留不住；用户写的要求随队列带走。
  if (typeof _isSendBusy === 'function' && _isSendBusy()) {
    closeRegeneratePanel(nodeId);
    const label = isMessageModule
      ? '重新生成' + ((GRAPH_MODULE_META[node.moduleKey] || {}).label || '节点')
      : _regenNodeActionLabel(node);
    _enqueueNodeJob(label, function() {
      return isMessageModule ? _applyNodeRegenerate(nodeId, text) : _applyWorkflowNodeRegenerate(nodeId, text);
    }, {
      kind: 'node',
      replay: { nodeJob: { id: nodeId, kind: 'regen', text: text } },
    });
    return;
  }
  // T341：节点自己在生成、但全局不忙（如联系节点独立生成）——也先收面板再走
  // _applyWorkflowNodeRegenerate 的 node.busy 守卫。不在这里包闭包：否则排队条目
  // 挂不上 waitNodeId，放行时会直接撞上仍在写的节点。
  if (!isMessageModule && node.busy) {
    closeRegeneratePanel(nodeId);
    return _applyWorkflowNodeRegenerate(nodeId, text);
  }
  if (isMessageModule) {
    const messages = _getChatHistory();
    if (!messages[node.messageIndex]) return;
  }

  const buttons = panel.querySelectorAll('button');
  buttons.forEach(btn => { btn.disabled = true; });
  input.disabled = true;
  panel.classList.add('busy');
  try {
    if (isMessageModule) await _applyNodeRegenerate(nodeId, text);
    else {
      await _applyWorkflowNodeRegenerate(nodeId, text);
      // 成功路径画布会整体重建、面板随节点重绘消失；若面板还挂着（如直跑被静默拒绝），
      // 恢复按钮让用户能再试，别留一颗永久置灰的发送键
      const livePanel = graphInner?.querySelector('[data-node-id="' + nodeId + '"] .graph-regenerate-panel');
      const liveNode = _findGraphNode(nodeId);
      if (livePanel && liveNode && !liveNode.busy) {
        livePanel.querySelectorAll('button').forEach(btn => { btn.disabled = false; });
        const liveInput = livePanel.querySelector('.graph-regenerate-input');
        if (liveInput) liveInput.disabled = false;
        livePanel.classList.remove('busy');
      }
    }
  } catch (err) {
    console.warn('Regenerate module failed:', err);
    // 用户主动停不是失败：不写「重新生成失败：已停止」进面板、不弹错误 toast，只给停止结论。
    const aborted = !!(err && err.name === 'AbortError');
    if (panel.isConnected) {
      if (aborted) {
        const errEl = panel.querySelector('.graph-regenerate-error');
        if (errEl) errEl.remove();
      } else {
        const errorEl = panel.querySelector('.graph-regenerate-error');
        if (errorEl) errorEl.textContent = '重新生成失败：' + (err.message || err);
        else panel.insertAdjacentHTML('beforeend', '<div class="graph-regenerate-error">重新生成失败：' + escapeHtml(err.message || String(err)) + '</div>');
      }
      buttons.forEach(btn => { btn.disabled = false; });
      input.disabled = false;
      panel.classList.remove('busy');
    }
    if (typeof showToast === 'function') {
      if (aborted) showToast('已停止重新生成');
      else if (!panel.isConnected) showToast('重新生成失败：' + (err.message || String(err)));
    }
  }
}
