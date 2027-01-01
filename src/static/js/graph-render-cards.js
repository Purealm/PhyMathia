// @ts-check
function _renderBlankNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const meta = GRAPH_MODULE_META[node.moduleKey] || { label: node.moduleKey || 'AI 生成空白', color: attr.color };
  const attrClass = ' graph-attr-' + attr.key;
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const busyClass = node.busy ? ' graph-blank-busy' : '';
  const customWidth = node.customWidth ? 'width:' + node.customWidth + 'px !important;min-width:' + node.customWidth + 'px !important;max-width:' + node.customWidth + 'px !important;' : '';
  const customHeight = node.customHeight
    ? 'min-height:' + node.customHeight + 'px !important;height:' + node.customHeight + 'px !important;'
    : '';
  const minimizedClass = node.minimized ? ' minimized' : '';
  const sizeStyle = node.minimized ? '' : customWidth + customHeight;
  const content = _cleanBlankNodeContent(node, node.content || '');
  const hasContent = !!content.trim();
  // T69：折叠卡不建内容子树（renderMarkdown/KaTeX 全免），展开时整卡重建
  let contentHtml = node.minimized
    ? _minimizedBodyHtml()
    : (content
      ? '<div class="graph-blank-content">' + (typeof renderMarkdown === 'function' ? renderMarkdown(content, { parentId: String(node.timestamp || ''), sourceModule: node.moduleKey }) : escapeHtml(content)) + '</div>'
      : '');
  if (!node.minimized && typeof vizHtmlWaveNeeded === 'function' && vizHtmlWaveNeeded(node) && typeof vizHtmlWaveCardHtml === 'function') {
    contentHtml = '<div class="graph-blank-content">' + vizHtmlWaveCardHtml(node) + '</div>';
  }
  const regenBusy = !!node.busy || (typeof _regeneratingNodes !== 'undefined' && _regeneratingNodes.has(node.id));
  // 动作区（2026-10-24 T402）：与其它工作流卡同款——版本导航 ‹n/n› → 循环箭头（带反馈
  // 重生成面板：写字＝保留当前内容只按反馈改，留空＝按卡上要求重跑）→ 三角（从头生成，
  // 强制重跑）→ 全屏。整个住在 .graph-node-actions 里：导出/只读查看器剥整行，自动消失。
  // 循环箭头只在有内容时挂（没生成过的卡没有「重新」语义；与模块卡空/有内容两分支同口径）。
  // 三角 title 随状态切：空卡＝「按卡上的要求生成」、有内容＝「从头生成」——2026-10-24
  // 用户拍板删掉要求框旁的循环箭头直跑钮（与动作区重复）后，首次生成的卡面入口也归三角。
  const actionsHtml = node.minimized ? '' : '<div class="graph-node-actions">'
    + _nodeVersionNavHtml(node, regenBusy)
    + (hasContent
      ? _iconRegenButton('regen-open', node.id, regenBusy ? '生成中...' : '重新生成（可写反馈，留空按卡上要求重跑）', regenBusy)
      : '')
    // 三角走 generateBlankNode 而非 runWorkflowNode：先把要求框同步进节点再强制重跑；
    // forceOverride=true＝「从头生成」不看 hash，有下游时 T303 confirm 照走（不旁路）。
    + _iconPlayButton('blank-gen', node.id, regenBusy ? '生成中...' : (hasContent ? '从头生成（按卡上要求重跑）' : '按卡上的要求生成'), regenBusy)
    + (typeof _nodeFsTogglesHtml === 'function' ? _nodeFsTogglesHtml(node) : '')
    + '</div>';
  const deleteBtn = '<button class="graph-node-delete-toggle" data-act="blank-del" data-node-id="' + escapeHtml(node.id) + '" title="删除空白节点"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg></button>';
  const pendingClass = _graphNodePending(node) ? ' graph-node-pending' : '';
  return '<div class="graph-node graph-node-blank graph-node-module graph-module-' + node.moduleKey + attrClass + selectedClass + busyClass + minimizedClass + pendingClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';' + sizeStyle + '">'
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + '<div class="graph-node-header"><span class="graph-node-attribute" style="color:' + attr.color + ';border-color:' + attr.color + ';">' + escapeHtml(attr.label) + '</span><span class="graph-node-badge">AI 生成</span>' + _customNodeStatusHtml(node) + _graphMinimizeToggleHtml(node) + deleteBtn + '</div>'
    + '<div class="graph-node-label">' + escapeHtml(meta.label) + '</div>'
    + contentHtml
    + (node.minimized ? '' : (content ? '' : '<div class="graph-blank-hint">连上游（可选）→ 写要求（必填）→ 点 ▶ 生成</div>')
    // 要求框只做输入（oninput 400ms 防抖同步 node.requirements），生成入口全在下方动作区；
    // 框旁那颗循环箭头直跑钮 2026-10-24 用户拍板删除（与动作区循环箭头/三角重复），别加回。
    + '<div class="graph-blank-requirement">'
    + '<textarea class="graph-blank-input" rows="2" placeholder="写要求，例如：写一个反例 / 用比喻解释 / 整理时间线" ' + (node.busy ? 'disabled' : '') + ' data-act="blank-req" data-node-id="' + escapeHtml(node.id) + '">' + escapeHtml(node.requirements || '') + '</textarea>'
    + '</div>')
    + actionsHtml
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + _renderOutputPorts(node, [], state || _graphState())
    + '</div>';
}

function _cleanBlankNodeContent(node, rawContent) {
  const text = String(rawContent || '');
  if (typeof parseXmlSections === 'function') {
    const sections = parseXmlSections(text);
    if (sections && sections[node.moduleKey]) return _stripModuleHeading(sections[node.moduleKey], node.moduleKey);
    if ((node.moduleKey === 'socratic' || node.moduleKey === 'learn') && sections && sections.extend) {
      const split = _splitExtendSections(sections.extend);
      if (split[node.moduleKey]) return _stripModuleHeading(split[node.moduleKey], node.moduleKey);
    }
  }
  return text;
}

function _renderCustomNodeContentHtml(node) {
  // HTML 生成等待态（2026-12-25）：交互可视化 / html_iframe 节点忙时显示 RGB 点阵流体波浪，
  // 不铺半截代码块或半成品 iframe；生成结束 busy 落 false 后由既有渲染链一次性挂上成品。
  if (typeof vizHtmlWaveNeeded === 'function' && vizHtmlWaveNeeded(node) && typeof vizHtmlWaveCardHtml === 'function') {
    return vizHtmlWaveCardHtml(node);
  }
  let text = String(node.kind === 'answer' && !node.manual ? (node.analysis || node.content || '') : (node.content || ''));
  // 问题分析末尾的「建议模块：…」是内部控制行（_parseSuggestedModules 的解析依据），
  // 不渲染给用户；渲染时剥，存量图的 analysis 同覆盖，node.analysis 原字段不动。
  // direct（2026-10-24）同剥：提示词明令不输出，但模型偶发跟学分析口径，这行对
  // 成品答案没有任何用户价值（真机 mock 实测第一发就带出来了）
  if ((node.kind === 'direct' || (node.kind === 'answer' && !node.manual)) && typeof stripSuggestedModulesLine === 'function') {
    text = stripSuggestedModulesLine(text);
  }
  // T361：苏格拉底反馈尾部的建议追问（1. [基础] …）已由 _materializeSocraticFollowup
  // 派生成独立「苏格拉底追问」节点，卡上不重复渲染（与消息链 _graphSocraticDisplayContent
  // 同口径）；<socratic_meta> 交给 renderMarkdown 剥。
  if (node.socraticMeta && typeof _graphStripSuggestedFollowups === 'function') {
    text = _graphStripSuggestedFollowups(text);
  }
  if (node.kind === 'module') text = _cleanBlankNodeContent(node, text);
  else if ((node.kind === 'answer' || node.kind === 'summary' || node.kind === 'note' || node.kind === 'direct') && typeof stripXmlTags === 'function') text = stripXmlTags(text);
  // 配方载体分派（P1 plain / P2 mermaid·html_iframe）：plain 不解析 Markdown、
  // 纯转义渲染（human_note 同口径）；mermaid / html_iframe 不在此分叉——生成侧
  // 已把内容归一成 ```mermaid / ```html 代码块，renderMarkdown 会分派到现成渲染器
  // （viz 卡走 _initVizIframes，mermaid 走 renderMermaidInElement）
  if (node.recipeId && node.recipe && node.recipe.content_kind === 'plain') {
    return '<div class="graph-custom-node-render">' + escapeHtml(text) + '</div>';
  }
  if (typeof renderMarkdown === 'function') {
    // 传 parentId：自定义节点内容里的苏格拉底“我来回答”按钮需要能解析回父节点，
    // 否则回答生成的新节点会成为无连线的孤儿（_findCustomBranchParent 按 timestamp 匹配）。
    return renderMarkdown(text, { parentId: String(node.timestamp || ''), sourceModule: node.moduleKey || '' });
  }
  return escapeHtml(text);
}

function _refreshWorkflowNodeUi(node) {
  if (!node || !graphInner) return;
  const currentEl = graphInner.querySelector('[data-node-id="' + node.id + '"]');
  if (!currentEl) return;
  const nextHtml = _renderNodeHtml(node, _getChatHistory(), _graphState());
  const temp = document.createElement('div');
  temp.innerHTML = nextHtml;
  const nextEl = temp.firstElementChild;
  if (nextEl) {
    currentEl.replaceWith(nextEl);
    if (typeof _initVizIframes === 'function') _initVizIframes(nextEl);
    if (typeof renderMath === 'function') renderMath(nextEl);
    // mermaid 渲染（官方知识图谱模块＋P2 配方 mermaid 载体）：正文代码块要先经
    // renderMarkdown 变成 .mermaid 占位，再异步解析成 SVG
    const isMermaidNode = node && node.kind === 'module'
      && (node.moduleKey === 'graph' || (node.recipeId && node.recipe && node.recipe.content_kind === 'mermaid'));
    if (isMermaidNode && typeof renderMermaidInElement === 'function') {
      setTimeout(() => { renderMermaidInElement(nextEl).catch(() => {}); }, 60);
    }
    _measureNodes();
    _updateNodeTransforms();
    _redrawEdges();
    _observeNodeGeometry(); // 换过 DOM 元素，观察目标要重挂（真身尺寸后到时靠它重锚边）
  }
}

function _customNodeStatusText(node) {
  if (node.kind === 'ai_eval') {
    return node.status === 'applied' ? '已采纳' : '待采纳';
  }
  if (node.kind === 'source') {
    // 素材篮（2026-10-22）：新数据按条目数报状态；旧数据保持「已解析/待解析」
    if (!_sourceIsLegacyNode(node)) {
      return node.items && node.items.length ? node.items.length + ' 条' : '待输入';
    }
    if (node.busy || node.status === 'running') return '解析中';
    return node.items && node.items.length ? '已解析' : '待解析';
  }
  if (node.kind === 'relation') {
    if (node.busy || node.status === 'running') return '生成联系中';
    return (node.content || '').trim() ? '已编辑' : '待编辑';
  }
  if (node.kind === 'hub') {
    const connected = (graphView.edges || []).some(edge => edge.to === node.id && !edge.draft);
    return connected ? '已汇聚' : '等待连接';
  }
  if (node.manual) return (node.content || '').trim() ? '完成' : '待填写';
  if (node.kind === 'answer' && !node.manual && node.messageIndex < 0) {
    if (node.busy || node.status === 'running') return '分析中';
    return '分发';
  }
  if (node.busy || node.status === 'running') return '生成中';
  if (node.status === 'blocked') return '上游缺失';
  if (node.status === 'waiting') return '等待输入';
  if (node.status === 'error') return '失败';
  if (node.status === 'done' || ((node.content || '').trim() && !node.status)) return '完成';
  return '待生成';
}

// 状态徽章。blocked 是任务列表带来的新状态（用户 2026-09-27 拍板 #10）：它上游的节点
// 被停掉或失败了，内容永远凑不齐——徽章只放得下四个字，完整说法挂在 title 上。
function _customNodeStatusHtml(node, force) {
  if (!node) return '';
  if (!force && node.messageIndex >= 0) return '';
  const statusText = _customNodeStatusText(node);
  if (!statusText) return '';
  const stateKey = node.busy ? 'running' : (node.status || 'empty');
  let title = '';
  if (stateKey === 'blocked') {
    title = ' title="上游缺失，无法生成"';
  } else if (statusText === '失败') {
    // 477（2026-11-19）：失败徽章补 title，说清「失败」只指本轮重生成——卡上内容仍是
    // 回退的旧版/保留的草稿，可用，不是废稿（同 blocked 态挂 title 的做法）。
    // 只钉在裸「失败」这一支（其余 kind 的错误态显示的是自己的状态词，别乱加）。
    // 无内容时不谎称「内容可用」——首次生成就失败时空卡没有可回退的东西。
    title = ' title="' + ((node.content || '').trim() ? '本轮失败，内容仍可用' : '本轮生成失败') + '"';
  }
  return '<span class="graph-node-status status-' + stateKey + '"' + title + '>' + escapeHtml(statusText) + '</span>';
}

// ===== skill 计划标签（2026-11-16 第 4 步）=====
// 分析卡正文只是一段概要，用户看不到「这次给后面哪些节点挂了哪条技能」——计划一直只
// 活在 node.skillPlan（{picks, why, at}）里。这里把它显示成一行小标签：点开看模型给的
// 理由；一条都没挂（模型回 <skill_plan>none</skill_plan>）时整块不渲染，数学题不会凭空
// 多出一块界面元素。
//
// 名字从哪来：计划里只有 id（{"viz":"iso-cutaway"}），中文名得问 /api/skills。渲染是
// 同步的，所以先拿 id 顶上，拉到名字后 _refreshSkillChips 就地换字（不整画布重画——
// 那张卡可能正被人读着）。缓存挂 window 上：一次页面一份，失败也不再重试。
const GRAPH_SKILL_MODULE_ORDER = ['physics', 'math', 'graph', 'viz', 'socratic', 'learn'];

function _skillNameMap() {
  const map = typeof window !== 'undefined' ? /** @type {any} */ (window).__phymathiaSkillNames : null;
  return (map && typeof map === 'object') ? map : null;
}

function graphSkillNamesEnsure() {
  if (_skillNameMap()) return;
  const _w = /** @type {any} */ (typeof window !== 'undefined' ? window : null);
  if (!_w || _w.__phymathiaSkillNamesState) return;
  if (typeof fetch !== 'function') return;
  _w.__phymathiaSkillNamesState = 'loading';
  Promise.resolve()
    .then(() => fetch('/api/skills'))
    .then(resp => (resp && resp.ok ? resp.json() : null))
    .then(data => {
      const map = {};
      ((data && data.skills) || []).forEach(item => {
        if (item && item.id) map[String(item.id)] = String(item.name || item.id);
      });
      _w.__phymathiaSkillNames = map;
      _w.__phymathiaSkillNamesState = 'done';
      _refreshSkillChips();
    })
    .catch(() => { _w.__phymathiaSkillNamesState = 'failed'; });
}

function _skillDisplayName(id) {
  const map = _skillNameMap();
  const key = String(id || '');
  return (map && map[key]) || key;
}

function _skillModuleLabel(key) {
  const k = String(key || '');
  const meta = (typeof GRAPH_MODULE_META === 'object' && GRAPH_MODULE_META) ? GRAPH_MODULE_META[k] : null;
  if (meta && meta.label) return meta.label;
  if (typeof CARD_SCOPE_LABELS === 'object' && CARD_SCOPE_LABELS && CARD_SCOPE_LABELS[k]) return CARD_SCOPE_LABELS[k];
  if (typeof SKILL_TAGS === 'object' && SKILL_TAGS && SKILL_TAGS[k]) return SKILL_TAGS[k];
  if (k.indexOf('custom:') === 0) {
    const rid = k.slice(7);
    if (typeof getUserRecipes === 'function') {
      const rec = (getUserRecipes() || []).find(r => r && (r.id === rid || r.key === rid));
      if (rec && rec.name) return rec.name;
    }
    return rid || k;
  }
  return k;
}

function _graphSkillPlanChipHtml(node) {
  // 只有问题分析卡有计划：手工回答、苏格拉底反馈卡上即便残留旧字段也不显示
  if (!node || node.kind !== 'answer' || node.manual || node.socraticMeta) return '';
  if (node.messageIndex >= 0) return '';
  const plan = node.skillPlan;
  const picks = plan && typeof plan === 'object' ? plan.picks : null;
  if (!picks || typeof picks !== 'object') return '';
  const rows = [];
  const orderedKeys = GRAPH_SKILL_MODULE_ORDER.slice();
  Object.keys(picks).forEach(key => { if (orderedKeys.indexOf(key) < 0) orderedKeys.push(key); });
  orderedKeys.forEach(key => {
    const id = picks[key];
    if (!id) return;
    rows.push({
      module: key,
      id: String(id),
      label: _skillModuleLabel(key) + ' · ' + _skillDisplayName(id)
    });
  });
  if (!rows.length) return '';
  if (!_skillNameMap()) graphSkillNamesEnsure();
  const why = String((plan && plan.why) || '').trim();
  const labels = rows.map(row =>
    '<span class="graph-skill-chip-label" data-skill-id="' + escapeHtml(row.id) + '"'
    + ' data-skill-module="' + escapeHtml(row.module) + '">' + escapeHtml(row.label) + '</span>'
  ).join('<span class="graph-skill-chip-sep">、</span>');
  const targets = rows.map(row =>
    '「' + escapeHtml(_skillModuleLabel(row.module)) + '」（id：' + escapeHtml(row.id) + '）'
  ).join('、');
  const whyHtml = why
    ? '<div class="graph-skill-chip-why">' + escapeHtml(why) + '</div>'
    : '<div class="graph-skill-chip-why is-empty">模型这次没写理由，只报了挂哪一条。</div>';
  return '<details class="graph-skill-chip">'
    + '<summary class="graph-skill-chip-summary" title="这次生成给哪些节点挂了哪条技能，点开看模型给的理由"'
    + ' onclick="event.stopPropagation()">'
    + '<span class="graph-skill-chip-prefix">技能：</span>' + labels
    + '<span class="graph-skill-chip-caret">▾</span></summary>'
    + '<div class="graph-skill-chip-body">' + whyHtml
    + '<div class="graph-skill-chip-note">挂给' + targets + ' · 计划随分析卡保存，刷新后仍在</div>'
    + '</div></details>';
}

// 名字晚到：只换标签文字，不重建 DOM（重建会打断正展开的 details 与选区）
function _refreshSkillChips() {
  const map = _skillNameMap();
  if (!map) return;
  if (typeof document === 'undefined' || !document || typeof document.querySelectorAll !== 'function') return;
  let list = [];
  try {
    list = Array.prototype.slice.call(document.querySelectorAll('.graph-skill-chip-label'));
  } catch (e) {
    return;
  }
  list.forEach(el => {
    const id = el.getAttribute ? String(el.getAttribute('data-skill-id') || '') : '';
    if (!id || !map[id]) return;
    const key = el.getAttribute ? String(el.getAttribute('data-skill-module') || '') : '';
    el.textContent = _skillModuleLabel(key) + ' · ' + map[id];
  });
}

function _canMinimizeGraphNode(node) {
  if (!node) return false;
  if (node.kind === 'draft' || node.kind === 'ai_eval' || node.kind === 'relation' || node.kind === 'junction') return false;
  if (node.kind === 'blank' || node.kind === 'source' || node.kind === 'human_note') return true;
  return node.kind === 'module' || node.kind === 'answer' || node.kind === 'direct' || node.kind === 'summary' || node.kind === 'note' || node.kind === 'hub';
}

function _graphMinimizeToggleHtml(node) {
  if (!_canMinimizeGraphNode(node)) return '';
  return '<button class="graph-node-minimize-toggle" data-act="node-minimize" data-node-id="' + escapeHtml(node.id) + '" title="' + (node.minimized ? '展开' : '最小化') + '">' + (node.minimized ? '+' : '−') + '</button>';
}

// 还没出内容的大卡（空白/模块/总结/汇聚）先按内容收缩，出内容后再撑回原尺寸。
// 与 graph-override.css「第 7 轮 7.2」配套；用户手动拖过尺寸的节点走内联样式，不受影响。
function _graphNodePending(node) {
  if (!node || node.messageIndex >= 0) return false;
  if (node.busy || node.status === 'running') return false;
  if (!['blank', 'module', 'summary', 'note', 'hub', 'direct'].includes(node.kind)) return false;
  return !(String(node.content || '').trim() || String(node.analysis || '').trim() || String(node.summary || '').trim());
}

function _customNodeHeaderHtml(node, attr, extraButtons) {
  const sub = _nodeSub(node);
  const statusHtml = _customNodeStatusHtml(node);
  return '<div class="graph-node-header"><span class="graph-node-attribute" style="color:' + attr.color + ';border-color:' + attr.color + ';">' + escapeHtml(attr.label) + '</span>'
    + (sub ? '<span class="graph-node-sub">' + escapeHtml(sub) + '</span>' : '')
    + statusHtml
    + _graphMinimizeToggleHtml(node)
    + (typeof _nodeFsTogglesHtml === 'function' ? _nodeFsTogglesHtml(node) : '')
    + (extraButtons || '')
    + '<button class="graph-node-delete-toggle" data-act="custom-del" data-node-id="' + escapeHtml(node.id) + '" title="删除节点"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg></button>'
    + '</div>';
}

// 输入节点（素材篮，2026-10-22 重做）：新数据＝条目行列表（每行行内一枚条目口，
// out-i ↔ items[i]）＋底部入口区＋图片自动转文字开关；旧数据（items 是知识点
// 形状）走只读分支——文件名 + N 个知识点 + 保留「AI 整理关系」，不渲染条目行、
// 不提供任何写入口。条目口的 DOM 属性与独立输出列同构（data-node-id/data-port-id
// 等），边锚点与拖拽命中全靠这两个属性，位置随意（计划风险 1）。
function _renderSourceNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const minimizedClass = node.minimized ? ' minimized' : '';
  const sizeStyle = node.minimized ? '' : (node.customWidth ? 'width:' + node.customWidth + 'px !important;min-width:' + node.customWidth + 'px !important;max-width:' + node.customWidth + 'px !important;' : '');
  const legacy = _sourceIsLegacyNode(node);
  let body;
  if (node.minimized) {
    body = _minimizedBodyHtml();
  } else if (legacy) {
    const fileName = node.fileName ? '<div class="graph-source-filename">' + escapeHtml(node.fileName) + '</div>' : '';
    const itemCount = node.items && node.items.length ? '<div class="graph-source-count">' + node.items.length + ' 个知识点</div>' : '';
    body = '<div class="graph-source-body graph-source-legacy">'
      + fileName + itemCount
      + (node.items && node.items.length ? '<button type="button" class="graph-source-organize-btn" data-act="source-organize" data-node-id="' + escapeHtml(node.id) + '">🤖 AI 整理关系</button>' : '')
      + '<div class="graph-source-legacy-hint">旧版输入节点（已停止解析，只读保留）</div>'
      + '</div>';
  } else {
    const items = Array.isArray(node.items) ? node.items : [];
    const ocrOn = node.ocrOn === true;
    const rows = items.map((item, index) => _renderSourceItemRow(node, attr, item, index)).join('');
    body = '<div class="graph-source-body" data-act="source-drop" data-node-id="' + escapeHtml(node.id) + '" ondragover="event.preventDefault();this.classList.add(\'graph-source-drag\')" ondragleave="this.classList.remove(\'graph-source-drag\')">'
      + '<label class="graph-source-ocr-toggle"><input type="checkbox"' + (ocrOn ? ' checked' : '') + ' data-act="source-ocr" data-node-id="' + escapeHtml(node.id) + '"><span>图片自动转文字</span></label>'
      + (items.length ? '<div class="graph-source-list">' + rows + '</div>' : '<div class="graph-source-empty">还没有素材：粘贴文字 / 拖入图片或文件<br>每加一条素材，右侧就长出一个出口</div>')
      + '<div class="graph-source-add">'
      + '<textarea class="graph-source-text-input" rows="2" placeholder="粘贴文字，或 Ctrl+V 直接粘贴截图" data-act="source-paste" data-node-id="' + escapeHtml(node.id) + '"></textarea>'
      + '<div class="graph-source-add-actions">'
      + '<button type="button" class="graph-source-add-btn" data-act="source-add" data-node-id="' + escapeHtml(node.id) + '">加入</button>'
      + '<label class="graph-source-file-btn">选择文件<input type="file" multiple class="graph-source-file-input" data-act="source-file" data-node-id="' + escapeHtml(node.id) + '"></label>'
      + '<label class="graph-source-file-btn">选择图片<input type="file" multiple accept="image/*" class="graph-source-file-input" data-act="source-file" data-node-id="' + escapeHtml(node.id) + '"></label>'
      + '</div></div>'
      + '<div class="graph-source-drop-hint">拖文件到此处 · Ctrl+V 可粘贴截图 · 每条素材一个出口</div>'
      + '</div>';
  }
  return '<div class="graph-node graph-node-source graph-attr-source' + selectedClass + minimizedClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';' + sizeStyle + '">'
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + _customNodeHeaderHtml(node, attr, '')
    + '<div class="graph-node-label">输入</div>'
    + (body ? '<div class="graph-node-full-content">' + body + '</div>' : '')
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + _renderOutputPorts(node, [], state || _graphState())
    + '</div>';
}

function _fmtSourceSize(size) {
  const n = Number(size) || 0;
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + 'KB';
  return n + 'B';
}

// 条目行：类型图标 + 名字 + 元信息（字数/大小/OCR 状态）+ 操作 + 行内条目口。
// 端口属性与独立输出列同构（_startLinkDrag 全靠 dataset），type 留空
function _renderSourceItemRow(node, attr, item, index) {
  if (!item || !item.kind) return '';
  const icon = item.kind === 'image' ? '🖼' : (item.kind === 'text' ? '📝' : '📄');
  const metaBits = [];
  if (item.kind === 'image') {
    metaBits.push(_sourceOcrStatusText(item) || '未转写');
    if (item.ocr && item.ocr.engine && item.ocr.status === 'done') metaBits.push(item.ocr.engine);
  } else if (typeof _sourceItemIsScannedPdf === 'function' && _sourceItemIsScannedPdf(item)) {
    // 扫描版 PDF（T382）：抽不出字不是坏文件——发送时前几页转图走图片通道
    metaBits.push('扫描版');
    const pages = parseInt(item.pages, 10) || 0;
    if (pages) metaBits.push('共 ' + pages + ' 页');
    metaBits.push('发送时转图');
  } else {
    metaBits.push((item.chars || String(item.text || '').length || 0) + ' 字' + (item.truncated ? '（已截断）' : ''));
  }
  if (item.size) metaBits.push(_fmtSourceSize(item.size));
  const name = item.name || ('素材 ' + (index + 1));
  const ocrFailed = item.kind === 'image' && item.ocr && item.ocr.status === 'failed';
  const portTitle = '素材口「' + name + '」：拖到输入端口连线（下游只取这条素材），拖到空处打开节点菜单';
  // 按素材附加口（2026-10-24 四）：绑这条素材的附加口直接渲染在本行内（主口右侧
  // 依次排开，行 padding 让位）——底部输出列只留整篮口，口与素材的归属一眼可见
  const addonList = (typeof _sourceAddonPorts === 'function') ? _sourceAddonPorts(node) : [];
  const itemsLen = Array.isArray(node.items) ? node.items.length : 0;
  const boundPorts = [];
  addonList.forEach((entry, k) => {
    if (entry && entry.item === item.id) boundPorts.push(itemsLen + k);
  });
  const rowStyle = boundPorts.length ? ' style="padding-right:' + (24 + 22 * boundPorts.length) + 'px;"' : '';
  const boundPortHtml = boundPorts.map((absIdx, n) =>
    '<span class="graph-port graph-output-port graph-source-row-port" data-node-id="' + escapeHtml(node.id) + '" data-port-id="out-' + absIdx + '"'
    + ' data-port-type=""'
    + ' data-port-branch="followup"'
    + ' data-attribute="source"'
    + ' data-port-question=""'
    + ' data-port-label="' + encodeURIComponent(name) + '"'
    + ' data-port-item="' + encodeURIComponent(JSON.stringify(item)) + '"'
    + ' style="--port-color:' + attr.color + ';right:' + (25 + 22 * n) + 'px !important;"'
    + ' title="' + escapeHtml('素材口「' + name + '」（加口 ' + (n + 1) + '）：只输出这条素材，拖到输入端口连线或拖到空处打开节点菜单') + '">'
    + '<span class="graph-port-dot"></span><span class="graph-port-label">' + escapeHtml(name) + '</span>'
    + '</span>').join('');
  return '<div class="graph-source-row' + (ocrFailed ? ' graph-source-row-ocr-failed' : '') + '"' + rowStyle + '>'
    + '<span class="graph-source-row-icon">' + icon + '</span>'
    + '<span class="graph-source-row-name" title="' + escapeHtml(name) + '">' + escapeHtml(name) + '</span>'
    + '<span class="graph-source-row-meta">' + escapeHtml(metaBits.join(' · ')) + '</span>'
    + '<span class="graph-source-row-actions">'
    + '<button type="button" title="查看/编辑文本" data-act="source-item-view" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">查看</button>'
    + '<button type="button" title="改名" data-act="source-item-rename" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">改名</button>'
    + '<button type="button" title="给这条素材再开一个输出口（可连到另一个节点，只送这条素材）" data-act="source-item-port" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">加口</button>'
    + '<button type="button" title="删除素材（连线随之重排）" data-act="source-item-del" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">删除</button>'
    + '</span>'
    + '<span class="graph-port graph-output-port graph-source-row-port" data-node-id="' + escapeHtml(node.id) + '" data-port-id="out-' + index + '"'
    + ' data-port-type=""'
    + ' data-port-branch="followup"'
    + ' data-attribute="source"'
    + ' data-port-question=""'
    + ' data-port-label="' + encodeURIComponent(name) + '"'
    + ' data-port-item="' + encodeURIComponent(JSON.stringify(item)) + '"'
    + ' style="--port-color:' + attr.color + ';"'
    + ' title="' + escapeHtml(portTitle) + '">'
    + '<span class="graph-port-dot"></span><span class="graph-port-label">' + escapeHtml(name) + '</span>'
    + '</span>'
    + boundPortHtml
    + '</div>';
}

function _renderRelationNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const sizeStyle = node.customWidth ? 'width:' + node.customWidth + 'px !important;min-width:' + node.customWidth + 'px !important;max-width:' + node.customWidth + 'px !important;' : '';
  const statusHtml = _customNodeStatusHtml(node, true);
  const body = '<div class="graph-relation-body">'
    + '<textarea class="graph-custom-node-content" rows="2" data-act="content-edit" data-node-id="' + escapeHtml(node.id) + '" placeholder="联系说明">' + escapeHtml(node.content || '') + '</textarea>'
    + '<div class="graph-relation-actions">'
    + statusHtml
    + _iconRegenButton('rel-gen', node.id, node.busy ? '生成中' : '生成联系', node.busy)
    + '</div></div>';
  return '<div class="graph-node graph-node-relation graph-attr-relation graph-node-compact' + selectedClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';' + sizeStyle + '">'
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + '<div class="graph-node-full-content">' + body + '</div>'
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + _renderOutputPorts(node, [], state || _graphState())
    + '</div>';
}

// 中转节点（junction，2026-10-11）小卡渲染：迷你圆角方块＋中心圆点，无状态行、
// 无 resize 手柄、无内容区。固定一进一出两个端口（统一门在 graph.js 关掉加口），
// 多路汇入/扇出走单口多线。卡面极小是为了让线能穿过它而不喧宾夺主——它是走线
// 锚点不是内容节点。viewer 只读页同样渲染（纯静态 HTML，无编辑钩子）。
function _renderJunctionNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const body = '<div class="graph-junction-dot" title="中转节点：多路汇入扇出，内容直通下游"></div>';
  return '<div class="graph-node graph-node-junction graph-attr-junction graph-node-compact' + selectedClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';">'
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + '<div class="graph-junction-body">' + body + '</div>'
    + '</div>'
    + _renderOutputPorts(node, [], state || _graphState())
    + '</div>';
}

function _renderHumanNoteNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const statusText = (node.content || '').trim() ? '已填写' : '待填写';
  // T69：折叠卡不建内容子树，展开时整卡重建
  const body = node.minimized ? _minimizedBodyHtml() : ((node.content || node.formula)
    ? '<div class="graph-custom-node-render">' + escapeHtml(node.content || '')
      + (node.formula ? '<div class="graph-human-note-formula">' + escapeHtml(node.formula) + '</div>' : '')
      + '</div>'
    : '<div class="graph-custom-node-empty">双击编辑</div>');
  const customWidth = node.customWidth ? 'width:' + node.customWidth + 'px !important;min-width:' + node.customWidth + 'px !important;max-width:' + node.customWidth + 'px !important;' : '';
  const customHeight = node.customHeight
    ? 'min-height:' + node.customHeight + 'px !important;height:' + node.customHeight + 'px !important;'
    : '';
  const minimizedClass = node.minimized ? ' minimized' : '';
  const sizeStyle = node.minimized ? '' : customWidth + customHeight;
  return '<div class="graph-node graph-node-human-note graph-attr-human_note' + selectedClass + minimizedClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';' + sizeStyle + '">'
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + '<div class="graph-node-header">'
    + '<span class="graph-node-attribute" style="color:' + attr.color + ';border-color:' + attr.color + ';">我的理解</span>'
    + '<span class="graph-node-badge">人工</span>'
    // 三个按钮包一层：窄卡（260–340）里头部必然折行，整组一起折才不至于剩一个删除键孤零零挂在第二行
    + '<span class="graph-node-head-actions">'
    + _graphMinimizeToggleHtml(node)
    + '<button class="graph-node-edit-toggle" data-act="note-edit" data-node-id="' + escapeHtml(node.id) + '" title="编辑我的理解"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>'
    + '<button class="graph-node-delete-toggle" data-act="custom-del" data-node-id="' + escapeHtml(node.id) + '" title="删除节点"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg></button>'
    + '</span>'
    + '</div>'
    + '<div class="graph-node-label">' + escapeHtml(node.label || '我的理解') + '</div>'
    + '<div class="graph-node-sub">' + escapeHtml(statusText) + '</div>'
    + (body ? '<div class="graph-node-full-content">' + body + '</div>' : '')
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + _renderOutputPorts(node, [], state)
    + '</div>';
}

function _renderAiEvalNodeHtml(node, state) {
  const attr = _nodeAttribute(node);
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const targetLabel = node.target_label || node.label || '目标节点';
  const priorityMap = { high: '高优先级', medium: '中优先级', low: '低优先级' };
  const priorityLabel = priorityMap[node.priority] || '';
  const priorityHtml = priorityLabel
    ? '<span class="graph-ai-eval-priority priority-' + escapeHtml(node.priority || 'medium') + '">' + escapeHtml(priorityLabel) + '</span>'
    : '';
  const body = '<div class="graph-ai-eval-suggestion">' + escapeHtml(node.suggestion || node.content || '') + '</div>' + priorityHtml;
  const evalActions = '<button class="graph-ai-eval-accept" data-act="eval-accept" data-node-id="' + escapeHtml(node.id) + '" title="采纳这条建议">采纳</button>'
    + '<button class="graph-ai-eval-ignore" data-act="eval-ignore" data-node-id="' + escapeHtml(node.id) + '" title="忽略这条建议">忽略</button>';
  const customWidth = node.customWidth ? 'width:' + node.customWidth + 'px !important;min-width:' + node.customWidth + 'px !important;max-width:' + node.customWidth + 'px !important;' : '';
  const customHeight = node.customHeight
    ? 'min-height:' + node.customHeight + 'px !important;height:' + node.customHeight + 'px !important;'
    : '';
  const zigzag = '<svg class="graph-ai-eval-zigzag" width="100%" height="100%" aria-hidden="true">'
    + '<polygon class="graph-ai-eval-zigzag-shape" points="0 0"></polygon>'
    + '</svg>';
  return '<div class="graph-node graph-node-ai-eval graph-attr-ai_eval' + selectedClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + node.x + 'px,' + node.y + 'px);--node-attr:' + attr.color + ';' + customWidth + customHeight + '">'
    + zigzag
    + _renderInputPorts(node, state)
    + '<div class="graph-node-main">'
    + _customNodeHeaderHtml(node, attr, evalActions)
    + '<div class="graph-node-label">对「' + escapeHtml(targetLabel) + '」的建议</div>'
    + '<div class="graph-node-full-content">' + body + '</div>'
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + _renderOutputPorts(node, [], state || _graphState())
    + '</div>';
}

    // ====== 节点公式渲染记忆 ======
    // 全量重建（切会话/切回旧画布/撤销）会把每个节点 HTML 原样重建，然后 rAF 里对整图
    // 无条件跑 renderMath——切回看过的画布时，所有没变的节点都要重新铺一遍公式。
    // 按「节点 HTML 签名」缓存 KaTeX 铺完的 body 片段（_graphNodeHtmlSig 覆盖全部
    // HTML 相关输入：内容/标签/端口/尺寸/消息正文……内容一变键就变，天然失效，无需主动清）：
    // 命中直接铺定形 HTML（里面已无 $..$ 文本，后续整图 renderMath 对它是空扫描）；
    // 未命中走原路径并登记待回填，rAF 铺完公式后按签名回填缓存。
    // 三条硬边界：① body 含 <textarea / data-viz-id / <iframe 不缓存——用户可编辑态与
    // viz 槽位是有状态 DOM（viz 内容还在 _vizStore 里，会被 prune）；② KaTeX 未就绪
    // （window.renderMathInElement 缺失，app.js 先于 defer 厂商库执行的首帧）不缓存——
    // 防把未渲染中间态钉进缓存；③ 单条 >256KB 不缓存，LRU 上限 200 条防内存失控。
    const _NODE_BODY_CACHE_MAX = 200;
    const _nodeBodyKatexCache = new Map();
    let _katexPendingCaptures = []; // [{id, sig}] 本轮全量重建中「待回填」的节点
    function _nodeBodyKatexGet(sig) {
      if (!_nodeBodyKatexCache.has(sig)) return null;
      const v = _nodeBodyKatexCache.get(sig);
      _nodeBodyKatexCache.delete(sig);
      _nodeBodyKatexCache.set(sig, v); // Map 插入序即 LRU 序：命中挪到最新端
      return v;
    }
    function _nodeBodyKatexPut(sig, html) {
      if (!/** @type {any} */ (window).renderMathInElement || !html || html.length > 262144) return;
      if (/<textarea|data-viz-id|<iframe/i.test(html)) return;
      if (_nodeBodyKatexCache.has(sig)) _nodeBodyKatexCache.delete(sig);
      _nodeBodyKatexCache.set(sig, html);
      while (_nodeBodyKatexCache.size > _NODE_BODY_CACHE_MAX) {
        _nodeBodyKatexCache.delete(_nodeBodyKatexCache.keys().next().value);
      }
    }

    // ===== T69：KaTeX 可视性分档 + 折叠跳内容子树 =====
    // 实测（2026-10-01，32 节点简谐运动画布）：画布 36857 个 DOM 元素里 KaTeX
    // 公式标记占 33746（92%），恢复视口内外节点各 16 个；整图一次性铺公式是
    // 启动 1139ms 长任务的大头。两个动作：
    // ① 折叠节点 body 换占位符（CSS 本就 display:none，展开时整卡重建补水）；
    // ② 全量重建后只对视口内（±1200px 余量）节点铺公式，屏外节点留素文本，
    //    进视口再分批补铺——长任务从整图 1.1s 拆成每批几十 ms。
    function _minimizedBodyHtml() {
      return '<div class="graph-node-body-ph" data-body-ph="1"></div>';
    }

    // 对一批节点元素各自铺公式（renderMath 忽略 textarea/pre/code，卡内编辑态安全）。
    // 返回实际铺过的节点 id，供渲染记忆按签名回填缓存。
    function _graphKatexRenderNodes(nodeEls) {
      const rendered = [];
      for (const el of nodeEls) {
        if (typeof renderMath === 'function') renderMath(el);
        const id = el.dataset ? el.dataset.nodeId : el.getAttribute('data-node-id');
        if (id) rendered.push(id);
      }
      return rendered;
    }

    // 渲染记忆回填：只收本轮真正铺过公式的节点（屏外节点还是素文本，绝不能收——
    // 会把未渲染中间态钉进缓存）。签名与构建时不一致（内容已变）的照旧作废。
    function _graphKatexCaptureByIds(ids) {
      if (!_katexPendingCaptures.length || !ids || !ids.length) return;
      const want = new Set(ids);
      const caps = _katexPendingCaptures.filter(c => want.has(c.id));
      if (!caps.length) return;
      for (const c of caps) _katexPendingCaptures.splice(_katexPendingCaptures.indexOf(c), 1);
      const byIdLast = new Map();
      for (const c of caps) byIdLast.set(c.id, c);
      const messages = _getChatHistory();
      const state = _graphState();
      for (const c of byIdLast.values()) {
        const el = graphInner.querySelector('[data-node-id="' + c.id + '"] .graph-node-full-content');
        const n = graphView.nodeById[c.id];
        if (!el || !n) continue;
        if (_graphNodeHtmlSig(n, messages, state) !== c.sig) continue;
        _nodeBodyKatexPut(c.sig, el.innerHTML);
      }
    }

    let _katexIO = null;
    const KATEX_GATE_MARGIN = 1200; // px：平移/缩放「先铺后见」的余量

    function _graphKatexVisiblePass() {
      if (!graphInner) return;
      if (typeof renderMath !== 'function') return;
      const vh = window.innerHeight || 800;
      const vw = window.innerWidth || 1200;
      const nodeEls = Array.from(graphInner.querySelectorAll('.graph-node'));
      const deferred = [];
      const renderedNow = [];
      for (const el of nodeEls) {
        const r = el.getBoundingClientRect();
        const vis = r.bottom > -KATEX_GATE_MARGIN && r.top < vh + KATEX_GATE_MARGIN
          && r.right > -KATEX_GATE_MARGIN && r.left < vw + KATEX_GATE_MARGIN;
        if (vis) renderedNow.push(el);
        else deferred.push(el);
      }
      _graphKatexCaptureByIds(_graphKatexRenderNodes(renderedNow));
      if (!deferred.length) return;
      if (!('IntersectionObserver' in window)) {
        _graphKatexCaptureByIds(_graphKatexRenderNodes(deferred));
        return;
      }
      if (_katexIO) _katexIO.disconnect();
      let queue = [];
      let flushTimer = 0;
      // 一帧最多铺 3 个节点：IO 一次回调会把所有新入视口节点全塞进来，
      // 不限流的话一次缩放又把长任务堆回几百 ms（实测 963ms）
      const flush = () => {
        flushTimer = 0;
        if (!queue.length) return;
        const batch = queue.splice(0, 3);
        _graphKatexCaptureByIds(_graphKatexRenderNodes(batch));
        _measureNodes();
        _updateNodeTransforms();
        _redrawEdges();
        if (queue.length) flushTimer = requestAnimationFrame(flush);
      };
      _katexIO = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          _katexIO.unobserve(e.target);
          if (e.target.isConnected) queue.push(e.target);
        }
        if (queue.length && !flushTimer) flushTimer = requestAnimationFrame(flush);
      }, { root: null, rootMargin: KATEX_GATE_MARGIN + 'px 0px', threshold: 0 });
      deferred.forEach(el => _katexIO.observe(el));
    }

    // 派生追问节点的专用渲染器已退役（2026-10-03 用户拍板）：sq 节点改走 customNodes +
    // module 渲染路径，与手建的「苏格拉底追问」节点完全同款同链路。

function _renderNodeHtml(node, messages, state) {
  if (node.kind === 'blank') return _renderBlankNodeHtml(node, state);
  if (node.kind === 'draft') return _renderDraftNodeHtml(node);
  if (node.kind === 'source') return _renderSourceNodeHtml(node, state);
  if (node.kind === 'relation') return _renderRelationNodeHtml(node, state);
  if (node.kind === 'junction') return _renderJunctionNodeHtml(node, state);
  if (node.kind === 'human_note') return _renderHumanNoteNodeHtml(node, state);
  if (node.kind === 'ai_eval') return _renderAiEvalNodeHtml(node, state);
  const message = messages[node.messageIndex];
  const _safeToken = v => String(v || '').replace(/[^A-Za-z0-9_-]/g, '');
  const _safeNum = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const baseClass = 'graph-node graph-node-' + _safeToken(node.kind);
  const attr = _nodeAttribute(node);
  const attrClass = ' graph-attr-' + _safeToken(attr.key);
  const modClass = node.moduleKey ? ' graph-node-module graph-module-' + _safeToken(node.moduleKey) : '';
  const rootClass = node.isRoot ? ' graph-node-root' : '';
  const branchClass = node.isBranch ? ' graph-node-branch' : '';
  const selectedClass = graphView.selectedNodeIds.has(node.id) ? ' selected' : '';
  const dimmedClass = node.hidden ? ' dimmed' : '';
  const minimizedClass = node.minimized ? ' minimized' : '';
  const resizedClass = node.customHeight ? ' resized' : '';
  const cw = _safeNum(node.customWidth);
  const ch = _safeNum(node.customHeight);
  const customWidth = cw > 0 ? 'width:' + cw + 'px !important;min-width:' + cw + 'px !important;max-width:' + cw + 'px !important;' : '';
  const customHeight = ch > 0
    ? 'min-height:' + ch + 'px !important;height:' + ch + 'px !important;'
    : '';
  const badge = node.isRoot ? '核心问题' : (node.isBranch ? '延伸追问' : (node.kind === 'answer' ? (node.manual ? '我的回答' : (node.socraticMeta ? '苏格拉底反馈' : '问题分析')) : ''));
  const badgeHtml = badge ? '<span class="graph-node-badge">' + escapeHtml(badge) + '</span>' : '';
  // 未读角标（T265）：模块正文已生成但从未被点开过（全屏/新窗口/人工编辑都没走过，
  // 见 _markModuleOpened）。生成中（busy）不挂；手建模块的内容是用户自己写的，不挂。
  const openedModulesMap = ((state || _graphState()).openedModules) || {};
  const unreadHtml = (node.kind === 'module' && !node.manual && !node.busy
      && (node.content || '').trim() && !openedModulesMap[node.id])
    ? '<span class="graph-node-badge graph-node-unread" title="这个深入模块还没打开过，点右上角全屏按钮可细读">未读</span>'
    : '';
  const label = node.recipeId && node.recipe && node.recipe.name
    ? node.recipe.name
    : node.kind === 'module'
    ? ((GRAPH_MODULE_META[node.moduleKey] || {}).label || node.moduleKey)
    : node.kind === 'hub'
      ? '汇聚'
      : node.kind === 'summary'
        ? 'AI 总结'
        : node.kind === 'note'
          ? '我的总结'
          : node.kind === 'direct'
            ? '直接回答'
            : (node.kind === 'answer' && node.messageIndex < 0
            ? (node.manual ? '我的回答' : (node.socraticMeta ? '苏格拉底反馈' : '问题分析'))
            : (node.label || _nodeContent(message, node)));
  const hasCustomContent = !!((node.content || '').trim() || (node.kind === 'answer' && !node.manual && (node.analysis || '').trim()));
  // T69：折叠卡不建内容子树（CSS 本就 display:none），展开时整卡重建补水
  const skipBody = !!node.minimized;
  const customFill = !skipBody && node.messageIndex < 0 && node.manual && !hasCustomContent
    ? '<textarea class="graph-custom-node-content" rows="5" data-act="content-edit" data-node-id="' + escapeHtml(node.id) + '">' + escapeHtml(_nodeContent(message, node)) + '</textarea>'
    : '';
  const customBody = skipBody ? '' : (node.messageIndex < 0
    ? (customFill
        || ((node.kind === 'module' || node.kind === 'summary' || node.kind === 'direct')
          ? (hasCustomContent
              ? '<div class="graph-custom-node-render">' + _renderCustomNodeContentHtml(node) + '</div>'
              : (node.busy || node.status === 'running'
                  ? '<div class="graph-custom-node-render"></div>'
                  : '<div class="graph-custom-node-empty">等待生成</div>'))
          : (node.kind === 'answer' && !node.manual
              ? (hasCustomContent
                  ? '<div class="graph-custom-node-render">' + _renderCustomNodeContentHtml(node) + '</div>'
                  : (node.busy || node.status === 'running'
                      ? '<div class="graph-custom-node-render"></div>'
                      : '<div class="graph-custom-node-empty">等待分析</div>'))
              : ((node.kind === 'answer' || node.kind === 'note') && node.manual
              ? (hasCustomContent
                  ? '<div class="graph-custom-node-render">' + _renderCustomNodeContentHtml(node) + '</div>'
                  : '')
              : ''))))
    : '');
  let body = skipBody ? '' : (node.kind === 'module'
    ? (customBody || (typeof renderMarkdown === 'function' ? renderMarkdown(_nodeContent(message, node), { parentId: String(message.timestamp || ''), sourceModule: node.moduleKey }) : escapeHtml(_nodeContent(message, node))))
    : ((node.kind === 'answer' || node.kind === 'summary' || node.kind === 'note' || node.kind === 'direct') ? customBody : ''));
  // answer 展开：正文区换完整渲染管线（renderMarkdown 剥 socratic_meta、转公式定界）
  const expandable = _graphAnswerExpandable(node, message);
  const expanded = expandable && !!(((state || _graphState()).expandedAnswers || {})[node.id]);
  if (expanded && !skipBody) {
    const raw = _graphAnswerExpandRaw(node, message);
    body = (typeof renderMarkdown === 'function')
      ? renderMarkdown(raw, { parentId: String((message && message.timestamp) || ''), sourceModule: node.moduleKey })
      : escapeHtml(raw);
  }
  // HTML 生成等待态（2026-12-25）：统一覆盖消息派生卡与工作流自定义卡正文。
  if (!skipBody && typeof vizHtmlWaveNeeded === 'function' && vizHtmlWaveNeeded(node) && typeof vizHtmlWaveCardHtml === 'function') {
    body = '<div class="graph-custom-node-render">' + vizHtmlWaveCardHtml(node) + '</div>';
  }
  // 渲染记忆：命中直接铺上次定形的 body；未命中登记待回填（textarea/viz 有状态不登记）
  if (body) {
    const _bodySig = _graphNodeHtmlSig(node, messages, state);
    const _cachedBody = _nodeBodyKatexGet(_bodySig);
    if (_cachedBody != null) body = _cachedBody;
    else if (!/<textarea|data-viz-id|<iframe/i.test(body)) _katexPendingCaptures.push({ id: node.id, sig: _bodySig });
  }
  const sub = _nodeSub(node);
  const subHtml = sub ? '<span class="graph-node-sub">' + escapeHtml(sub) + '</span>' : '';
  // 技能计划标签（2026-11-16）：分析卡专用，没计划返回空串——不占位、不留白
  const skillChipHtml = skipBody ? '' : _graphSkillPlanChipHtml(node);
  const statusHtml = _customNodeStatusHtml(node);
  const minimizeToggle = _graphMinimizeToggleHtml(node);
  const fsBtnsHtml = typeof _nodeFsTogglesHtml === 'function' ? _nodeFsTogglesHtml(node, message) : '';
  // 笔记本编辑（custom-edit）：总结三兄弟＋我的回答＋问题节点（2026-12-12）。
  // user 只在手建卡（messageIndex < 0）挂：消息派生根/追问卡的正文在消息里，
  // 改起来走全屏渲染态编辑（写 Φ 覆盖），不该进「写 node.content」的笔记本弹层。
  const notebookEditable = !!((node.kind === 'summary' || node.kind === 'note' || node.kind === 'direct'
    || (node.kind === 'answer' && node.manual) || node.kind === 'user') && !(node.messageIndex >= 0));
  const editBtn = node.kind === 'module'
    ? '<button class="graph-node-edit-toggle" data-act="mod-edit" data-node-id="' + escapeHtml(node.id) + '" title="人工编辑模块"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>'
    : (notebookEditable
      ? '<button class="graph-node-edit-toggle" data-act="custom-edit" data-node-id="' + escapeHtml(node.id) + '" title="' + (node.kind === 'user' ? '编辑问题' : '编辑内容（笔记本模式：左侧看上游原文）') + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>'
      : '');
  // 516：删除入口按节点来源二分——手工卡走 deleteCustomNode，消息派生卡走 graphModuleAction('delete')
  const deleteAct = node.messageIndex < 0 ? 'custom-del' : 'node-delete';
  const deleteBtn = node.isRoot ? '' : '<button class="graph-node-delete-toggle" data-act="' + deleteAct + '" data-node-id="' + escapeHtml(node.id) + '" title="删除节点"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg></button>';
  const quickConnectBtn = node.kind === 'hub'
    ? '<button class="graph-hub-connect-btn" data-act="hub-connect" data-node-id="' + escapeHtml(node.id) + '" title="一键接入选中节点输出"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"></path><path d="M9 8V2"></path><path d="M15 8V2"></path><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"></path></svg></button>'
    : '';
  const sizeStyle = node.minimized ? '' : customWidth + customHeight;
  const pendingClass = _graphNodePending(node) ? ' graph-node-pending' : '';
  const graphState = state || _graphState();
  const inputHtml = _renderInputPorts(node, graphState);
  const outputHtml = _renderOutputPorts(node, messages, graphState);
  const labelHtml = (node.kind === 'user' && node.messageIndex < 0)
    ? '<textarea class="graph-custom-question-input" rows="2" placeholder="输入问题..." data-act="content-edit" data-node-id="' + escapeHtml(node.id) + '">' + escapeHtml(label) + '</textarea>'
    : (expanded ? '' : '<div class="graph-node-label">' + escapeHtml(node.kind === 'answer' && typeof _graphFormulaDelimit === 'function' ? _graphFormulaDelimit(label) : label) + '</div>');
  const safeColor = escapeHtml(attr.color);
  return '<div class="' + baseClass + modClass + attrClass + rootClass + branchClass + selectedClass + dimmedClass + minimizedClass + resizedClass + pendingClass + '" data-node-id="' + escapeHtml(node.id) + '" style="transform:translate(' + _safeNum(node.x) + 'px,' + _safeNum(node.y) + 'px);--node-attr:' + safeColor + ';' + sizeStyle + '">'
    + inputHtml
    + '<div class="graph-node-main">'
    + '<div class="graph-node-header"><span class="graph-node-attribute" style="color:' + safeColor + ';border-color:' + safeColor + ';">' + escapeHtml(attr.label) + '</span>' + badgeHtml + unreadHtml + subHtml + statusHtml + minimizeToggle + editBtn + fsBtnsHtml + quickConnectBtn + deleteBtn + '</div>'
    + labelHtml
    + (skipBody ? _minimizedBodyHtml() : (body ? '<div class="graph-node-full-content">' + body + '</div>' : ''))
    + skillChipHtml
    + (expandable && !skipBody ? '<div class="graph-node-actions"><button class="graph-answer-expand-btn" data-act="act-expand" data-node-id="' + escapeHtml(node.id) + '" title="' + (expanded ? '收起，回到预览' : '查看完整内容') + '">' + (expanded ? '收起 ▴' : '展开全文 ▾') + '</button></div>' : '')
    + _nodeActions(node)
    + '<span class="graph-resize-handle" title="调整尺寸"></span>'
    + '</div>'
    + outputHtml
    + '</div>';
}
