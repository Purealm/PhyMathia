// @ts-check
// 拆自 knowledge.js（存量摘要 AI 重述与 T148 公式含义批量优化）
// ===== 存量摘要优化（P3 方案 B：AI 重述入口） =====

// 摘要比对用的纯文本口径：剥标签 + 折叠空白（与提取侧 summary 的清洗口径一致）
function _normalizePlainSummaryText(text) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// 重述目标判定：summary 仍是「整卡摘要」的条目。
// 口径：summarySource 为空或 'local'，且 summary 等于整卡摘要——即 anchorSummary
//（保存时的 <summary> 原文 / 正文前 120 字，P2 anchor 契约语义）；
// 旧数据无 anchorSummary 时，仅聊天提取链路（source 缺省或 'ai_extract'）的摘要
// 必然是整卡摘要（旧提取两条路径都写整卡摘要）；file/harness 是文档/节点内容摘要不碰；
// 手动收藏（source='manual'，含旧数据无 summarySource 的手动条目）永不触碰。
function isLegacyCardSummaryItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.source === 'manual') return false;
  if ((item.summarySource || 'local') !== 'local') return false;
  const summary = _normalizePlainSummaryText(item.summary);
  if (!summary) return false;
  const anchor = _normalizePlainSummaryText(item.anchorSummary);
  if (anchor) return summary === anchor;
  return !item.source || item.source === 'ai_extract';
}

// 从公式速查库取条目公式的 meaning（同会话优先，跨会话同名公式兜底）
function _knowledgeFormulaMeanings(item) {
  const cache = typeof getFormulaCache === 'function' ? getFormulaCache() : {};
  const out = [];
  for (const latex of (item.formulas || [])) {
    const key = _formulaKey(latex);
    if (!key) continue;
    let hit = null;
    for (const f of Object.values(cache)) {
      if (_formulaKey(f.latex) !== key) continue;
      if (f.sessionId === item.sessionId) { hit = f; break; }
      if (!hit) hit = f;
    }
    out.push({ latex, meaning: _normalizePlainSummaryText(hit && hit.meaning) });
  }
  return out;
}

// 重述提示词：按 (title, formulas, meaning) 组装（计划 §2 P3 口径）
function _buildSummaryRestatePrompt(item, meanings) {
  const lines = [];
  lines.push('请为下面的知识点重写一句摘要，替换掉旧的整卡复述摘要。');
  lines.push('');
  lines.push('知识点标题：' + String(item.title || '').trim());
  lines.push('分类：' + (item.category === 'physics' ? '物理' : item.category === 'math' ? '数学' : '其他'));
  if (meanings && meanings.length) {
    lines.push('关联公式：');
    for (const m of meanings) {
      lines.push('- ' + m.latex + (m.meaning ? '（含义：' + m.meaning + '）' : '（含义待补充）'));
    }
  }
  lines.push('旧摘要（整卡复述，必须替换，不要复用其中的措辞）：' + _normalizePlainSummaryText(item.summary));
  lines.push('');
  lines.push('要求：');
  lines.push('1. 摘要必须描述「该知识点本身」：它是什么、有什么物理/数学意义；');
  lines.push('2. 若有关联公式，需点出公式的物理/数学含义（可参考上面给出的含义说明）；');
  lines.push('3. 不超过 60 字，一句通顺的中文；');
  lines.push('4. 只输出摘要正文，不要任何解释或前缀。');
  return lines.join('\n');
}

// 模型回复清洗：剥思考块 → 丢解释行/前缀/引号 → 单行限长
function _cleanRestatedSummaryText(raw) {
  const text = (typeof _stripThinkText === 'function' ? _stripThinkText(String(raw || '')) : String(raw || ''))
    .replace(/<[^>]+>/g, ' ');
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean)
    .filter(s => !/[：:]$/.test(s)); // 丢「以下是摘要：」类引导行
  let out = lines[0] || '';
  out = out
    .replace(/^(摘要|总结|一句话摘要|知识点摘要)\s*[：:]\s*/, '')
    .replace(/^[\*\\"'“”‘’「『【（(]+/, '').replace(/[\*\\"'“”‘’」』】》）)]+$/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out.slice(0, 120);
}

// 重述单条调用：优先公式描述模型（descriptor 槽位），未配置回退主模型；
// 走既有 /api/models/chat 代理逐条调用（messages 直传旧格式，stream:false），不新增后端端点。
async function _requestRestatedSummary(item, model, signal) {
  const messages = [
    { role: 'system', content: '你是物理数学知识库的摘要助手。只输出一句知识点摘要正文，不要解释、前缀、引号或列表。' },
    { role: 'user', content: _buildSummaryRestatePrompt(item, _knowledgeFormulaMeanings(item)) },
  ];
  const resp = await proxyChatWithModel(model, { messages, stream: false, session_bucket: 'phymathia-knowledge' }, signal);
  const data = await resp.json();
  const raw = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
  return _cleanRestatedSummaryText(raw);
}

// 写回：旧摘要先落为定位锚点（P2 契约：无锚点时替换前先保锚），再更新摘要与来源标记
function _applyRestatedSummary(item, text) {
  if (!String(item.anchorSummary || '').trim() && item.summary) item.anchorSummary = item.summary;
  item.summary = text;
  item.summarySource = 'model';
}

// === 批量任务可停止注册表 ===
// 吸取交接文档 A2「AbortController 无人持有无法中止」教训：控制器挂模块级注册表
// `_kpSummaryOptimizeAbort`，Esc 监听随任务注册/注销——再次点击、Esc 两路径都经
// abortKnowledgeSummaryOptimize() 中止；关面板不中止（2026-10-01 设计变更，任务后台
// 继续、重开面板恢复按钮运行态）；中止后批量循环不再发后续请求
//（循环每轮先查 signal + 在途 fetch 被拒后 break，双保险）。
let _kpSummaryOptimizeAbort = null;
let _kpSummaryOptimizeEscCloser = null;

// 单条「重述摘要」的真控制器（同款注册表接线）：挂模块级变量 + 独立 Esc capture
// 监听，结束/中止后注销。批量与单条不会同时跑（两侧入口互斥防踩），故各持一份。
// （原实现传一次性即弃的匿名控制器，signal 永不置位，等于没有中止通道。）
let _kpRestateAbort = null;
let _kpRestateEscCloser = null;

// 单条重述运行中（供入口互斥判断；与批量互不相踩）
function _knowledgeRestateRunning() {
  return !!_kpRestateAbort;
}

// 批量运行中（按钮运行态 / 进度条显示只认批量）
function _knowledgeBatchRunning() {
  return !!_kpSummaryOptimizeAbort;
}

// 任一摘要/公式含义任务（批量或单条）在跑：ui.js 的全局 Esc 处理器据此把 Esc
// 让给 knowledge.js 各自的 capture 中止监听，不做关面板动作
function _knowledgeSummaryTaskRunning() {
  return _knowledgeBatchRunning() || _knowledgeRestateRunning() || _formulaBatchRunning();
}

// 运行态判断（供 ui.js 的全局 Esc 处理器分流：摘要任务运行中 Esc 让给中止监听，不关面板）
function isKnowledgeSummaryOptimizeRunning() {
  return _knowledgeSummaryTaskRunning();
}

function abortKnowledgeSummaryOptimize() {
  const controller = _kpSummaryOptimizeAbort;
  _kpSummaryOptimizeAbort = null;
  if (controller) {
    try { controller.abort(); } catch (e) {}
  }
  if (_kpSummaryOptimizeEscCloser) {
    document.removeEventListener('keydown', _kpSummaryOptimizeEscCloser, true);
    _kpSummaryOptimizeEscCloser = null;
  }
  _syncKpOptimizeWidgets();
}

// 单条重述的中止清理：清注册表 + 注销 Esc capture 监听（中止与正常收尾都走这里）
function abortKnowledgeRestatement() {
  const controller = _kpRestateAbort;
  _kpRestateAbort = null;
  if (controller) {
    try { controller.abort(); } catch (e) {}
  }
  if (_kpRestateEscCloser) {
    document.removeEventListener('keydown', _kpRestateEscCloser, true);
    _kpRestateEscCloser = null;
  }
}

// === 批量优化进度（面板 header 内联 n/N + 2px 细进度条） ===
// 进度状态存模块级变量：关面板不中止批量（2026-10-01 设计变更），重开面板时
// _syncKpOptimizeWidgets 据此重填显示；批量结束（完成/中止/出错）置 null 并隐藏。
let _kpOptimizeProgressState = null; // { done, total } | null

function _syncKpOptimizeProgress() {
  const wrap = document.getElementById('kpOptimizeProgress');
  if (!wrap) return;
  const running = (_knowledgeBatchRunning() || _formulaBatchRunning()) && _kpOptimizeProgressState;
  wrap.hidden = !running;
  if (!running) return;
  const { done, total } = _kpOptimizeProgressState;
  const textEl = document.getElementById('kpOptimizeProgressText');
  const fillEl = document.getElementById('kpOptimizeProgressFill');
  if (textEl) textEl.textContent = done + '/' + total;
  if (fillEl) fillEl.style.width = (total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0) + '%';
}

// 当前激活的 tab（'knowledge' | 'formulas'）——优化按钮的语义随 tab 切换
function _kpActiveTab() {
  const tab = document.querySelector('.kp-tab.active');
  return tab && /** @type {HTMLElement} */ (tab).dataset.tab === 'formulas' ? 'formulas' : 'knowledge';
}

// 优化摘要/含义按钮运行态 + 进度条统一同步：
// 按钮运行态认两个批量之一；进度条在任一批量运行时显示（T148 起公式页也有批量）
function _syncKpOptimizeWidgets() {
  const running = _knowledgeBatchRunning() || _formulaBatchRunning();
  _setKpOptimizeButtonRunning(running);
  if (running) _syncKpOptimizeProgress();
  else {
    const wrap = document.getElementById('kpOptimizeProgress');
    if (wrap) wrap.hidden = true;
  }
}

function _setKpOptimizeButtonRunning(running) {
  const btn = document.getElementById('kpOptimizeBtn');
  if (!btn) return;
  btn.classList.toggle('running', running);
  btn.textContent = running ? '■ 停止优化' : (_kpActiveTab() === 'formulas' ? '✦ 优化含义' : '✦ 优化摘要');
}

// 优化按钮统一入口（T148）：知识点页批量优化摘要、公式页批量优化含义；
// 运行中点击交给各自的中止通道
function kpOptimizeBtnClicked() {
  if (_formulaBatchRunning()) {
    abortFormulaMeaningOptimize();
    return;
  }
  if (_knowledgeBatchRunning()) {
    abortKnowledgeSummaryOptimize();
    return;
  }
  if (_kpActiveTab() === 'formulas') optimizeFormulaMeanings();
  else optimizeKnowledgeSummaries();
}

function _activeModelForSummaryRestate() {
  if (typeof getActiveModelForRole !== 'function') return null;
  return getActiveModelForRole('descriptor') || getActiveModelForRole('agent');
}

// 批量入口（面板工具按钮）：再次点击即中断；目标逐条现判现发，manual/model 条目绝不触碰
async function optimizeKnowledgeSummaries() {
  if (_knowledgeSummaryTaskRunning()) {
    // 互斥防踩：批量在跑→按既有语义再次点击即停止；单条重述在跑→不接受批量
    if (_knowledgeBatchRunning()) {
      abortKnowledgeSummaryOptimize();
      showToast('已停止优化摘要，已完成条目保留');
    } else {
      showToast('单条重述摘要进行中，请等它完成');
    }
    return;
  }
  const targetIds = Object.values(getKnowledgeItems())
    .filter(isLegacyCardSummaryItem)
    .map(it => it.id);
  if (!targetIds.length) {
    showToast('没有需要优化的旧摘要');
    return;
  }
  const model = _activeModelForSummaryRestate();
  if (!model) {
    showToast('未配置 AI 模型，请先在模型设置中配置');
    return;
  }
  const controller = new AbortController();
  _kpSummaryOptimizeAbort = controller;
  _kpSummaryOptimizeEscCloser = (event) => {
    if (event.key === 'Escape') abortKnowledgeSummaryOptimize();
  };
  document.addEventListener('keydown', _kpSummaryOptimizeEscCloser, true);
  _syncKpOptimizeWidgets();

  const total = targetIds.length;
  let done = 0, skipped = 0, ok = 0, failed = 0;
  let aborted = false;
  // 进度口径：n = 已消费的目标条数（含跳过），N = 目标总数。逐条更新 header 内联
  // 进度（替代原「优化摘要 n/total：标题…」逐条刷屏 toast——进度常驻可看、不抢视线）
  const _bumpProgress = () => {
    _kpOptimizeProgressState = { done: done + skipped, total };
    _syncKpOptimizeProgress();
  };
  try {
    for (const id of targetIds) {
      if (controller.signal.aborted) { aborted = true; break; } // 中止后不再发出后续请求
      const currentMap = getKnowledgeItems();
      const current = currentMap[id] || null;
      // 任务期间数据可能变化（15 秒同步/手动编辑）：发送前现判，非目标条目直接跳过
      if (!current || !isLegacyCardSummaryItem(current)) { skipped++; _bumpProgress(); continue; }
      done++;
      try {
        const text = await _requestRestatedSummary(current, model, controller.signal);
        if (!text) { failed++; continue; }
        _applyRestatedSummary(current, text);
        await saveKnowledgeItems(currentMap);
        ok++;
      } catch (err) {
        if (controller.signal.aborted) { aborted = true; break; } // 用户中断不计为失败
        failed++;
        console.warn('Optimize knowledge summary failed:', (current && current.title) || id, err);
      }
      _bumpProgress();
    }
  } finally {
    const wasAborted = aborted || controller.signal.aborted;
    abortKnowledgeSummaryOptimize(); // 清注册表 + 注销 Esc 监听 + 复位按钮 + 隐藏进度
    _kpOptimizeProgressState = null;
    _syncKpOptimizeProgress();
    invalidateKnowledgeCache();
    const panel = document.getElementById('knowledgePanel');
    if (panel && panel.classList && panel.classList.contains('active')) renderKnowledgePanel();
    const skipText = skipped ? '，跳过 ' + skipped + ' 条（期间已变更）' : '';
    if (wasAborted) showToast('已停止：优化 ' + ok + ' 条，失败 ' + failed + ' 条' + skipText, TOAST_MS_LONG);
    else if (failed) showToast('优化完成：' + ok + '/' + total + ' 成功，失败 ' + failed + ' 条' + skipText, TOAST_MS_LONG);
    else showToast('优化完成：已重述 ' + ok + ' 条旧摘要' + skipText, TOAST_MS_LONG);
  }
}

// 单条入口（知识卡片按钮）：重验判定规则，manual/model 条目拒绝重述。
// 真 AbortController 接线（原实现传一次性即弃的匿名控制器，signal 永不置位、永不生效）：
// 控制器挂 _kpRestateAbort 注册表 + 独立 Esc capture 监听（与批量同款接线，各自独立），
// Esc / 收尾统一走 abortKnowledgeRestatement() 注销；批量在跑时入口直接拒绝（互斥防踩）
// ===== T148 公式含义批量优化（复用「优化摘要」批量通道的整套形态） =====
// 实测 316/325 条公式含义是本地模板兜底（「X相关公式：用于描述X的定量关系」），
// 向量通道把它当空串——质量差且无语义。目标=meaningSource 非 model 且文案为
// 模板形态（或为空）；逐条现判现发，model 结果绝不触碰。

let _kpFormulaOptimizeAbort = null;
let _kpFormulaOptimizeEscCloser = null;

function _formulaBatchRunning() {
  return !!_kpFormulaOptimizeAbort;
}

function abortFormulaMeaningOptimize() {
  const controller = _kpFormulaOptimizeAbort;
  _kpFormulaOptimizeAbort = null;
  if (controller) {
    try { controller.abort(); } catch (e) {}
  }
  if (_kpFormulaOptimizeEscCloser) {
    document.removeEventListener('keydown', _kpFormulaOptimizeEscCloser, true);
    _kpFormulaOptimizeEscCloser = null;
  }
  _syncKpOptimizeWidgets();
}

// 模板兜底判定：与后端 _local_formula_meaning 的两条兜底文案逐字对齐
// （「{concept}相关公式：用于描述{concept}的定量关系」与默认句），空含义也算
function isLegacyFormulaMeaningItem(it) {
  if (!it || typeof it !== 'object') return false;
  if ((it.meaningSource || 'local') === 'model') return false;
  const meaning = String(it.meaning || '').trim();
  if (!meaning) return true;
  if (meaning === '该公式用于描述物理量之间的定量关系') return true;
  if (/相关公式：用于描述.+的定量关系$/.test(meaning)) return true;
  return false;
}

function _buildFormulaMeaningPrompt(it) {
  const lines = [];
  lines.push('请为下面的公式写一句含义说明，替换掉旧的模板文案。');
  lines.push('');
  lines.push('公式（LaTeX）：' + String(it.latex || '').trim());
  if (it.concept) lines.push('来源知识点：' + String(it.concept).trim());
  if (it.topic) lines.push('主题：' + String(it.topic).trim());
  if (Array.isArray(it.related) && it.related.length) {
    lines.push('相关标签：' + it.related.join('、'));
  }
  lines.push('旧说明（模板文案，必须替换，不要复用其中的措辞）：' + String(it.meaning || '').trim());
  lines.push('');
  lines.push('要求：');
  lines.push('1. 说明这条公式「说的是什么」：各符号/各项的物理或数学含义、它刻画什么关系；');
  lines.push('2. 不超过 80 字，一句通顺的中文；');
  lines.push('3. 只输出说明正文，不要任何解释或前缀。');
  return lines.join('\n');
}

function _cleanFormulaMeaningText(raw) {
  let out = _cleanRestatedSummaryText(raw);
  out = out.replace(/^(含义|公式含义|说明)\s*[：:]\s*/, '').trim();
  return out.slice(0, 120);
}

async function _requestFormulaMeaning(it, model, signal) {
  const messages = [
    { role: 'system', content: '你是物理数学知识库的公式含义助手。只输出一句公式含义说明正文，不要解释、前缀、引号或列表。' },
    { role: 'user', content: _buildFormulaMeaningPrompt(it) },
  ];
  const resp = await proxyChatWithModel(model, { messages, stream: false, session_bucket: 'phymathia-knowledge' }, signal);
  const data = await resp.json();
  const raw = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
  return _cleanFormulaMeaningText(raw);
}

async function optimizeFormulaMeanings() {
  if (_knowledgeSummaryTaskRunning()) {
    if (_formulaBatchRunning()) {
      abortFormulaMeaningOptimize();
      showToast('已停止优化公式含义，已完成条目保留');
    } else {
      showToast('另一项优化进行中，请等它完成');
    }
    return;
  }
  const targetIds = Object.values(getFormulaCache())
    .filter(isLegacyFormulaMeaningItem)
    .map(it => it.id);
  if (!targetIds.length) {
    showToast('没有需要优化的公式含义（均已由模型描述）');
    return;
  }
  const model = _activeModelForSummaryRestate();
  if (!model) {
    showToast('未配置 AI 模型，请先在模型设置中配置');
    return;
  }
  const controller = new AbortController();
  _kpFormulaOptimizeAbort = controller;
  _kpFormulaOptimizeEscCloser = (event) => {
    if (event.key === 'Escape') abortFormulaMeaningOptimize();
  };
  document.addEventListener('keydown', _kpFormulaOptimizeEscCloser, true);
  _syncKpOptimizeWidgets();

  const total = targetIds.length;
  let done = 0, skipped = 0, ok = 0, failed = 0;
  let aborted = false;
  const _bumpProgress = () => {
    _kpOptimizeProgressState = { done: done + skipped, total };
    _syncKpOptimizeProgress();
  };
  try {
    for (const id of targetIds) {
      if (controller.signal.aborted) { aborted = true; break; }
      const cache = getFormulaCache();
      const current = cache[id] || null;
      // 任务期间数据可能变化（同步/删除）：发送前现判，非目标条目直接跳过
      if (!current || !isLegacyFormulaMeaningItem(current)) { skipped++; _bumpProgress(); continue; }
      done++;
      try {
        const text = await _requestFormulaMeaning(current, model, controller.signal);
        if (!text) { failed++; continue; }
        const updated = { ...current, meaning: text, meaningSource: 'model' };
        await saveFormulasToServer([updated]);
        cache[id] = updated;
        setFormulaCache(cache);
        ok++;
      } catch (err) {
        if (controller.signal.aborted) { aborted = true; break; } // 用户中断不计为失败
        failed++;
        console.warn('Optimize formula meaning failed:', id, err);
      }
      _bumpProgress();
    }
  } finally {
    const wasAborted = aborted || controller.signal.aborted;
    abortFormulaMeaningOptimize();
    _kpOptimizeProgressState = null;
    _syncKpOptimizeProgress();
    invalidateKnowledgeCache();
    const panel = document.getElementById('knowledgePanel');
    if (panel && panel.classList && panel.classList.contains('active')) renderKnowledgePanel();
    const skipText = skipped ? '，跳过 ' + skipped + ' 条（期间已变更）' : '';
    if (wasAborted) showToast('已停止：优化公式含义 ' + ok + ' 条，失败 ' + failed + ' 条' + skipText, TOAST_MS_LONG);
    else if (failed) showToast('公式含义优化完成：' + ok + '/' + total + ' 成功，失败 ' + failed + ' 条' + skipText, TOAST_MS_LONG);
    else showToast('公式含义优化完成：已重写 ' + ok + ' 条模板含义' + skipText, TOAST_MS_LONG);
  }
}
window.optimizeFormulaMeanings = optimizeFormulaMeanings;
window.kpOptimizeBtnClicked = kpOptimizeBtnClicked;
window.isLegacyFormulaMeaningItem = isLegacyFormulaMeaningItem;

async function restatKnowledgeItemSummary(itemId) {
  if (_knowledgeBatchRunning()) {
    showToast('批量优化进行中，请先点击「优化摘要」停止');
    return;
  }
  if (_knowledgeRestateRunning()) {
    showToast('该条目正在重述，请稍候');
    return;
  }
  const items = getKnowledgeItems();
  const item = items[itemId];
  if (!item) { showToast('找不到对应的知识点'); return; }
  if (!isLegacyCardSummaryItem(item)) {
    showToast('该条目为手动/模型摘要，不自动重述');
    return;
  }
  const model = _activeModelForSummaryRestate();
  if (!model) {
    showToast('未配置 AI 模型，请先在模型设置中配置');
    return;
  }
  showToast('正在重述摘要：' + String(item.title || '').slice(0, 16) + '...', TOAST_MS_LONG);
  const controller = new AbortController();
  _kpRestateAbort = controller;
  _kpRestateEscCloser = (event) => {
    if (event.key === 'Escape') abortKnowledgeRestatement();
  };
  document.addEventListener('keydown', _kpRestateEscCloser, true);
  try {
    const text = await _requestRestatedSummary(item, model, controller.signal);
    if (controller.signal.aborted) return; // 中止路径已另行提示，不再走失败/成功提示
    if (!text) { showToast('模型未返回有效摘要，请稍后重试'); return; }
    _applyRestatedSummary(item, text);
    await saveKnowledgeItems(items);
    invalidateKnowledgeCache();
    renderKnowledgePanel();
    showToast('摘要已重述');
  } catch (err) {
    if (controller.signal.aborted) { // 用户中断不计为失败（文案沿用批量中止措辞风格）
      showToast('已停止重述摘要');
      return;
    }
    console.warn('Restate knowledge summary failed:', itemId, err);
    showToast('重述失败：' + ((err && err.message) || err));
  } finally {
    abortKnowledgeRestatement(); // 清注册表 + 注销 Esc 监听（正常完成与中止都要注销）
  }
}
