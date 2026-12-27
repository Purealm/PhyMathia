// 公式内容清洗：去掉外层 $/$$、转义 \$、清理 \= 等无效命令，避免生成 $$$..$$$ 导致 KaTeX 错位
// 公式内容里的 HTML 实体不是 LaTeX（模型偶尔把 > < & 写成 &gt; &lt; &amp;），原样进
// KaTeX 会在 & 处 ParseError、整段公式变红——统一解码；&amp; 放最后，避免 &amp;gt; 被二次解码
function _decodeMathEntities(s) {
  return String(s || '')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&quot;/gi, '"')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function _cleanFormulaLatex(latex) {
  let s = _decodeMathEntities(String(latex || '').trim());
  if (typeof _stripFormulaDelimiters === 'function') s = _stripFormulaDelimiters(s);
  else s = s.replace(/^\$+|\$+$/g, '').trim();
  return s
    .replace(/\\\$/g, '$')
    // 只清 PowerShell 转义垃圾 \=；\, \; \: 是合法间距命令，剥了公式里会长出字面 ; ,（T422）
    .replace(/\\=/g, '=')
    .trim();
}

// ====== 公式渲染出错自愈（2026-10-12）：字典命中 / 本地启发式 / AI 修复芯片 ======
// 口径：KaTeX auto-render(throwOnError:false) 失败处留下 .katex-error（红字＋title 报错）。
// _runKaTeX 之后扫描它做三层处置：①修复字典命中 → 原位换修好版；②本地启发式修得过 →
// 静默换＋记入字典；③都不行 → 中性芯片＋「AI 修」按钮（发模型的上下文只有公式本体＋
// 报错行，走描述槽，回退主模型槽）。字典/启发式只动显示不改存盘内容；修好的键值随
// localStorage 持久，下次渲染（重建/重开/跨会话同文）直接命中，_latexRepairEpoch
// 进节点签名令渲染记忆在字典变化后整体失效一轮。

const _LATEX_REPAIR_CMD_FALLBACKS = { oiint: 'oint', oiiint: 'iiint', degree: '^{\\circ}', Bbb: 'mathbb', bm: 'boldsymbol' };
const _LATEX_REPAIR_DICT_MAX = 200;
let _latexRepairEpoch = 0;
let _latexRepairDict = null;

function _loadLatexRepairs() {
  if (_latexRepairDict) return _latexRepairDict;
  _latexRepairDict = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY_LATEX_REPAIRS) || 'null');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) _latexRepairDict = parsed;
  } catch (e) {}
  return _latexRepairDict;
}

function _saveLatexRepair(bad, good) {
  bad = String(bad || '');
  good = String(good || '');
  if (!bad || !good || bad === good) return;
  const dict = _loadLatexRepairs();
  dict[bad] = good;
  while (Object.keys(dict).length > _LATEX_REPAIR_DICT_MAX) delete dict[Object.keys(dict)[0]];
  try { localStorage.setItem(STORAGE_KEY_LATEX_REPAIRS, JSON.stringify(dict)); } catch (e) {}
  _latexRepairEpoch++;
}

// 本地 KaTeX 验证：null=可渲染，否则报错串。KaTeX 未就绪时不判错（此刻 auto-render
// 同样没跑，不存在可见失败，判了反而会在加载窗口误挂芯片）
function _validateLatex(latex, displayMode) {
  if (!window.katex) return null;
  try {
    window.katex.renderToString(String(latex || ''), { throwOnError: true, displayMode: !!displayMode });
    return null;
  } catch (e) { return String((e && e.message) || e); }
}

// 大括号净深（跳过 \{ \} \\ 转义对）：截断公式的典型伤是多开未闭
function _latexBraceDepth(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return depth;
}

// 本地启发式修复：逐条试，每一步都必须过 KaTeX 验证才算数，全不中返回 null（交给芯片）。
// 规则按报错信息驱动，不盲改——修不出来宁可保持原样，绝不越修越坏。
function _heuristicRepairLatex(latex, error, displayMode) {
  const s = String(latex || '');
  if (!s) return null;
  const err = String(error || '');
  const attempt = (candidate) => {
    const t = String(candidate || '').trim();
    if (!t || t === s) return null;
    return _validateLatex(t, displayMode) === null ? t : null;
  };
  // 1) 大括号配平
  const depth = _latexBraceDepth(s);
  if (depth > 0 && attempt(s + '}'.repeat(depth))) return s + '}'.repeat(depth);
  if (depth < 0 && attempt(s.replace(/\}+$/, (m) => m.slice(0, Math.max(0, m.length + depth))))) {
    return s.replace(/\}+$/, (m) => m.slice(0, Math.max(0, m.length + depth)));
  }
  // 2) \left 无 \right 收口
  const nL = (s.match(/\\left(?=[({[\|.]|$)/g) || []).length;
  const nR = (s.match(/\\right(?=[)}[\|.]|$)/g) || []).length;
  if (nL > nR) {
    const opens = s.match(/\\left([({[\|.])/g);
    const openCh = opens ? opens[opens.length - 1].slice(5) : '(';
    const closer = { '(': ')', '{': '}', '[': ']', '|': '|', '.': '.' }[openCh] || ')';
    const t = s + '\\right' + closer;
    if (attempt(t)) return t;
  }
  // 3) 矩阵环境被截断（报错点名 Expected & or … \end）→ 补 \end{环境}
  if (err.indexOf('Expected & or') >= 0 || err.indexOf('\\end at end of input') >= 0) {
    const opens = s.match(/\\begin\{([a-zA-Z*]+)\}/g) || [];
    const ends = s.match(/\\end\{([a-zA-Z*]+)\}/g) || [];
    if (opens.length > ends.length) {
      const env = (opens[opens.length - 1].match(/\{([a-zA-Z*]+)\}/) || [])[1];
      if (env && attempt(s + '\\end{' + env + '}')) return s + '\\end{' + env + '}';
    }
  }
  // 4) 尾部孤立的 \（截断残尾）
  if (/\\$/.test(s) && attempt(s.replace(/\\+$/, ''))) return s.replace(/\\+$/, '');
  // 5) 报错点名 & 且无矩阵环境 → 转义成 \&
  if (err.indexOf("got '&'") >= 0 && !/\\begin\{/.test(s)) {
    const t = s.replace(/&/g, '\\&');
    if (attempt(t)) return t;
  }
  // 6) KaTeX 不认识的命令 → 查降级表
  const undef = err.match(/Undefined control sequence: \\([A-Za-z]+)/);
  if (undef && Object.prototype.hasOwnProperty.call(_LATEX_REPAIR_CMD_FALLBACKS, undef[1])) {
    const t = s.replace(new RegExp('\\\\' + undef[1] + '(?![A-Za-z])'), _LATEX_REPAIR_CMD_FALLBACKS[undef[1]]);
    if (attempt(t)) return t;
  }
  // 7) ^/_ 后面缺组 → 补空组
  if (err.indexOf("Expected group after '^'") >= 0 || err.indexOf("Expected group after '_'") >= 0) {
    const t = s.replace(/([\^_])(?=$|[\s,;)\]}])/g, '$1{}');
    if (attempt(t)) return t;
  }
  // 8) 公式里混进裸 $（嵌套定界）→ 剥掉
  if (err.indexOf("'$'") >= 0 && /\$/.test(s)) {
    const t = s.replace(/\$/g, '');
    if (attempt(t)) return t;
  }
  return null;
}

function _latexRepairHash(s) {
  let h = 5381;
  const t = String(s || '');
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(36) + t.length.toString(36);
}

// 剥掉块首尾定界符得裸 LaTeX（display/inline 判定与提取期同口径）
function _stripMathBlockDelimiters(text) {
  const t = String(text || '').trim();
  if (t.startsWith('$$') && t.endsWith('$$') && t.length > 4) return t.slice(2, -2).trim();
  if (t.startsWith('$') && t.endsWith('$') && t.length > 2) return t.slice(1, -1).trim();
  if (t.startsWith('\\(') && t.endsWith('\\)') && t.length > 4) return t.slice(2, -2).trim();
  if (t.startsWith('\\[') && t.endsWith('\\]') && t.length > 4) return t.slice(2, -2).trim();
  return t;
}

// 自愈统一处置口：拿裸 LaTeX＋报错＋模式，走「字典 → 启发式 → 芯片」三档。
// 返回 'fixed'（原位换好）/ 'chip'（落芯片）/ 'skip'（无父节点等边界）。
function _formulaSelfHeal(latex, error, displayMode, errEl, buildChipAt) {
  const dict = _loadLatexRepairs();
  let fixed = Object.prototype.hasOwnProperty.call(dict, latex) ? String(dict[latex]) : null;
  if (!fixed) {
    const repaired = _heuristicRepairLatex(latex, error, displayMode);
    if (repaired) { _saveLatexRepair(latex, repaired); fixed = repaired; }
  }
  if (fixed) {
    try {
      const holder = document.createElement('span');
      holder.innerHTML = window.katex.renderToString(fixed, { throwOnError: false, displayMode });
      while (holder.firstChild) buildChipAt.insertBefore(holder.firstChild, errEl);
      buildChipAt.removeChild(errEl);
      return 'fixed';
    } catch (e) { /* 换不动就落芯片 */ }
  }
  const fid = 'f' + _latexRepairHash(latex);
  const chip = document.createElement('span');
  chip.className = 'formula-broken';
  chip.setAttribute('data-fid', fid);
  chip.setAttribute('data-latex', latex);
  chip.setAttribute('data-err', error);
  chip.setAttribute('data-mode', displayMode ? 'display' : 'inline');
  chip.setAttribute('title', '公式渲染失败：' + (error || 'KaTeX 无法解析'));
  const codeEl = document.createElement('code');
  codeEl.textContent = latex.length > 60 ? latex.slice(0, 58) + '…' : latex;
  chip.appendChild(codeEl);
  if (!window.PHYMATHIA_READONLY) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'formula-broken-fix';
    btn.textContent = 'AI 修';
    btn.setAttribute('onclick', "repairBrokenFormula('" + fid + "')");
    chip.appendChild(btn);
  }
  buildChipAt.replaceChild(chip, errEl);
  return 'chip';
}

// 自愈扫描（_runKaTeX 末尾调用）。两条失败通道都要扫：
// ① .katex-error——KaTeX 直接渲染的报错标记（textContent 即原始公式）；
// ② .math-raw 里残留定界符的——auto-render 的定界扫描带花括号计数，括号不配对的
//    公式它认不出结尾、整段放弃并回填原文（截断损伤最常见的形态），不产生任何
//    错误标记，只能靠「渲染后仍残留 $$..$」发现。报错信息现场用验证器补拿。
function _chipifyKatexErrors(rootEl) {
  if (!rootEl || !rootEl.querySelectorAll || !window.katex || !window.renderMathInElement) return;
  for (const wrap of Array.from(rootEl.querySelectorAll('.math-raw'))) {
    const text = String(wrap.textContent || '').trim();
    if (!/^(\$\$|\$|\\\(|\\\[)/.test(text)) continue; // 已被 auto-render 成功替换的不含定界符
    const displayMode = wrap.getAttribute('data-mmode') === 'display';
    const latex = _stripMathBlockDelimiters(text);
    if (!latex) continue;
    _formulaSelfHeal(latex, _validateLatex(latex, displayMode) || 'KaTeX 无法解析', displayMode, wrap, wrap.parentNode);
  }
  for (const errEl of Array.from(rootEl.querySelectorAll('.katex-error'))) {
    if (errEl.closest('.formula-broken')) continue;
    const latex = String(errEl.textContent || '').trim();
    if (!latex) continue;
    const rawWrap = errEl.closest('.math-raw');
    const displayMode = !!(rawWrap && rawWrap.getAttribute('data-mmode') === 'display');
    const error = String(errEl.getAttribute('title') || '');
    _formulaSelfHeal(latex, error, displayMode, errEl, errEl.parentNode);
  }
}

// AI 修复：上下文只有公式本体＋KaTeX 报错行（纯语法问题不需要更多上下文），描述槽
// 优先、主模型槽兜底。返回值必须先过本地验证，修不好就明说，绝不把坏结果写进字典。
window.repairBrokenFormula = async function (fid) {
  const chips = document.querySelectorAll('.formula-broken[data-fid="' + fid + '"]');
  if (!chips.length) return;
  const first = chips[0];
  const latex = String(first.getAttribute('data-latex') || '');
  const error = String(first.getAttribute('data-err') || '');
  const displayMode = first.getAttribute('data-mode') === 'display';
  const btns = document.querySelectorAll('.formula-broken[data-fid="' + fid + '"] .formula-broken-fix');
  const setBtn = (text, disabled) => { for (const b of btns) { b.textContent = text; b.disabled = !!disabled; } };
  const fail = (msg) => { if (typeof showToast === 'function') showToast(msg); setBtn('AI 修', false); };
  setBtn('修复中…', true);
  try {
    let slot = null;
    let slotRole = '';
    if (typeof getActiveModelForRole === 'function') {
      slot = getActiveModelForRole('descriptor') || null;
      slotRole = 'descriptor';
      if (!slot || !slot.model) { slot = getActiveModelForRole('agent') || null; slotRole = 'agent'; }
    }
    if (!slot || !slot.model) return fail('先在模型设置里配一个模型（描述槽或主模型），才能用 AI 修公式');
    const payload = { latex, error, provider: slot.provider || '', model_config_id: slot.id || '', api_key: '', model: slot.model || '', base_url: slot.baseUrl || '' };
    // 思考档跟实际被用的槽走（同主聊天口径）；修公式是小任务，档位过高只会更慢
    if (typeof getSlotThinkingForRole === 'function') payload.thinking = getSlotThinkingForRole(slotRole);
    const resp = await fetch('/api/models/fix-formula', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!resp.ok) {
      let detail = 'HTTP ' + resp.status;
      try { detail = String((await resp.json()).detail || detail).slice(0, 80); } catch (e) {}
      return fail('修复请求失败：' + detail);
    }
    const data = await resp.json();
    const fixed = String(data && data.latex || '').trim();
    if (!fixed || _validateLatex(fixed, displayMode) !== null) {
      return fail('AI 没能修好这条公式，试试重新生成这段内容');
    }
    _saveLatexRepair(latex, fixed);
    for (const chip of Array.from(chips)) {
      try {
        const holder = document.createElement('span');
        holder.innerHTML = window.katex.renderToString(fixed, { throwOnError: false, displayMode });
        const parent = chip.parentNode;
        if (!parent) continue;
        while (holder.firstChild) parent.insertBefore(holder.firstChild, chip);
        parent.removeChild(chip);
      } catch (e) {}
    }
    if (typeof showToast === 'function') showToast('公式已修复');
  } catch (e) {
    fail('修复请求失败：' + String((e && e.message) || e).slice(0, 80));
  }
};

// ====== Markdown + KaTeX + Mermaid 渲染 ======
function renderMarkdown(text, renderCtx = {}) {
  if (!text) return '';
  // 推理模型思考块全站兜底剥离（T85，口径对齐后端 harness/json_utils.py strip_reasoning）：
  // 成对块整段删；未闭合（max_tokens 截断）从开标签丢弃到结尾。各上游通道自剥之外的
  // 最后一道防线——旧缓存响应/漏接的上游仍可能把 <think> 带进渲染。
  text = text.replace(/<(think|thinking|reasoning|thought)>[\s\S]*?<\/\s*\1\s*>/gi, '');
  const _thinkOpen = text.match(/<(think|thinking|reasoning|thought)>/i);
  if (_thinkOpen) text = text.slice(0, _thinkOpen.index);
  // 苏格拉底状态标签只用于后端/知识过滤，不显示给用户
  text = text
    .replace(/<socratic_meta\b[^>]*>[\s\S]*?<\/socratic_meta>/gi, '')
    .replace(/<socratic_meta\b[^>]*\/?>/gi, '');
  // 兼容 AI 将 <formula> 包在 $$..$$ 或 $..$ 内的输出，避免双层定界符
  text = text.replace(/\${1,2}\s*<formula>([\s\S]*?)<\/formula>\s*\${1,2}/gi, (match, latex) => {
    return '$$' + _cleanFormulaLatex(latex) + '$$';
  });
  // AI 按规范标注的 <formula> 标签 → 转换为 $..$（KaTeX 正常渲染，标签本身不显示）
  text = text.replace(/<formula>([\s\S]*?)<\/formula>/gi, (match, latex) => {
    return '$$' + _cleanFormulaLatex(latex) + '$$';
  });
  // 未闭合 <formula>（流式截断/生成中断）：从标签起整段截掉，与 _graphFormulaDelimit
  // 预览路径同口径——半截公式转定界只会吃 KaTeX ParseError 变红，留着又是一行裸 LaTeX。
  // ``` 栅栏内不动（奇偶判定）：viz 页面里的标签由 iframe 桥 cvtFormulaTags 自行处理
  const _unclosedFormula = /<formula>(?![\s\S]*<\/formula>)/i.exec(text);
  if (_unclosedFormula && (text.slice(0, _unclosedFormula.index).match(/```/g) || []).length % 2 === 0) {
    text = text.slice(0, _unclosedFormula.index);
  }
  // <summary> 摘要标签仅用于知识库/公式描述，不渲染给用户
  text = text.replace(/<summary>[\s\S]*?<\/summary>/gi, '');
  // <viz-spec> 内容单（2026-12-13，模板化第 1 步）：必须在公式/围栏解析前整段拿走——
  // JSON 里的 LaTeX 反斜杠和 $ 不能被 Markdown/公式占位器改写；渲染交给 buildVizCard。
  const vizSpecBlocks = [];
  text = text.replace(/<viz-spec(?:\s[^>]*)?>[\s\S]*?<\/viz-spec>/gi, (block) => {
    const idx = vizSpecBlocks.length;
    vizSpecBlocks.push(block);
    return `<!--VIZ_SPEC_PLACEHOLDER_${idx}-->`;
  });
  // 流式期间内容单还没闭合：先整段藏起来，别让半截 JSON 当正文流过去。
  // 已闭合的块上面已经换成占位符，这里命中的只可能是最后一个未闭合的开标签。
  const _openVizSpec = text.search(/<viz-spec(?:\s[^>]*)?>/i);
  if (_openVizSpec >= 0) text = text.slice(0, _openVizSpec);
  // 内容单从 <viz> 里替换掉后，只剩空壳的 <viz></viz> 不留在正文里。
  text = text.replace(/<viz>\s*<\/viz>/gi, '');
  const mermaidBlocks = [];
  let processed = text.replace(/```mermaid\s*\n([\s\S]*?)```/g, (match, code) => {
    const idx = mermaidBlocks.length;
    mermaidBlocks.push(code.trim());
    return `<!--MERMAID_PLACEHOLDER_${idx}-->`;
  });
  // 公式占位符保护：marked 遵循 CommonMark 会把 \( 的反斜杠当转义符剥掉，
  // 导致 KaTeX 找不到公式边界。先提取公式为占位符，marked 解析后还原。
  const mathBlocks = [];
  const extractMath = (match) => {
    const idx = mathBlocks.length;
    mathBlocks.push(match);
    return `<!--MATH_PLACEHOLDER_${idx}-->`;
  };
  processed = processed
    .replace(/\$\$[\s\S]+?\$\$/g, extractMath)        // display: $$..$$
    .replace(/\\\[[\s\S]+?\\\]/g, extractMath)        // display: \[..\]
    .replace(/\$[^$\n]+?\$/g, extractMath)            // inline: $..$（不跨行，避免贪婪误匹配）
    .replace(/\\\([\s\S]+?\\\)/g, extractMath);       // inline: \(..\)
  let html = _sanitizeMarkdownHtml(marked.parse(processed));
  // 还原公式占位符（HTML 转义防 < > & 被当作标签；KaTeX auto-render 在文本节点中识别）
  // 同时匹配 marked 转义后的形式（&lt;!--...--&gt;），覆盖代码块内的占位符。
  // 正常位置的公式包一层 .math-raw 并标定界模式（display/inline）——_chipifyKatexErrors
  // 靠它知道原位重渲该用哪种模式；代码栅栏内保持纯文本（auto-render 不进 pre/code，
  // 也不会失败，无需参与自愈），包了 span 反而会污染 viz 源码
  html = html.replace(/&lt;!--MATH_PLACEHOLDER_(\d+)--&gt;|<!--MATH_PLACEHOLDER_(\d+)-->/g, (match, escapedIdx, rawIdx) => {
    const block = _decodeMathEntities(mathBlocks[parseInt(escapedIdx != null ? escapedIdx : rawIdx)]);
    if (escapedIdx != null) return escapeHtml(block);
    const mode = (block.startsWith('$$') || block.startsWith('\\[')) ? 'display' : 'inline';
    return '<span class="math-raw" data-mmode="' + mode + '">' + escapeHtml(block) + '</span>';
  });
  html = html.replace(/<!--MERMAID_PLACEHOLDER_(\d+)-->/g, (match, idx) => {
    const id = 'mermaid_' + Math.random().toString(36).substr(2, 9);
    return `<div class="mermaid-container"><pre class="mermaid-source" data-mermaid-src="${encodeURIComponent(mermaidBlocks[parseInt(idx)])}" style="display:none"></pre><div class="mermaid" id="${id}"></div><div class="mermaid-scroll-hint">← 左右滑动查看完整图谱 →</div></div>`;
  });
  // 内容单占位 → 本地模板生成的完整 HTML → 同一套 iframe 卡片。失败也出卡：
  // 错误卡带错误原因和原文，比正文里露一坨 JSON 好排查。
  if (vizSpecBlocks.length) {
    html = html.replace(/<!--VIZ_SPEC_PLACEHOLDER_(\d+)-->/g, (match, idx) => {
      const block = vizSpecBlocks[parseInt(idx, 10)] || '';
      const card = typeof vizSpecCardHtml === 'function'
        ? vizSpecCardHtml(block)
        : { ok: false, html: '<pre>' + escapeHtml(block) + '</pre>' };
      const slotKey = (renderCtx.parentId || 'anon') + ':' + (renderCtx.slotPrefix || '') + 'spec:' + idx;
      return _vizCardForContent(card.html, renderCtx, slotKey,
        card.ok && card.spec ? { spec: card.spec, raw: block } : null);
    });
  }
  // 识别 HTML 代码块，替换为 iframe 可视化卡片
  let vizSlot = 0;
  html = html.replace(/<pre><code class="language-html">([\s\S]*?)<\/code><\/pre>/gi, function(match, codeContent) {
    const decodedHtml = _decodeHTMLEntities(codeContent);
    // 过滤太短的片段（不是完整的可视化页面）
    if (decodedHtml.trim().length < 100 || !/<html[\s>]|<!doctype|<body[\s>]/i.test(decodedHtml)) {
      return match;  // 非完整 HTML 页面，保留代码块
    }
    // DOMPurify vendor 加载失败时拒绝转可执行 iframe，降级保留纯代码文本
    // （叠加 URL ?question= 自动发送的暴露面，降级模式下不再执行 AI 生成的脚本）
    if (!window.DOMPurify) return match;
    // 流式期间同一消息每帧重渲染都会走到这里：按「渲染上下文+代码块序号」复用
    // 同一 vizId 覆盖式更新，避免每次都新建条目把几十~几百 KB 的完整 HTML
    // （含桥接脚本）反复塞进 _vizStore 只增不减；内容 hash 再做一层跨消息去重
    // slotPrefix：流式增量渲染按块拆开调 renderMarkdown，每块的序号都从 0 起，
    // 不加前缀会互相覆盖同一槽位（冻结块与尾块各有一张 viz 时必撞）
    const slotKey = (renderCtx.parentId || 'anon') + ':' + (renderCtx.slotPrefix || '') + vizSlot++;
    return _vizCardForContent(decodedHtml, renderCtx, slotKey);
  });
  pruneVizStore();
  // 为 .html 链接添加 target="_blank" 和 download 属性
  // 先处理已存在 target 的链接（替换 target 值）
  html = html.replace(/<a\b([^>]*?)href="([^"]*\.html[^"]*)"([^>]*?)>/gi, function(match, before, url, after) {
    // 如果已经有 target，替换它；否则添加
    let attrs = before + 'href="' + url + '"' + after;
    if (/\btarget=/.test(attrs)) {
      attrs = attrs.replace(/\btarget="[^"]*"/, 'target="_blank"');
    } else {
      attrs += ' target="_blank"';
    }
    if (!/\bdownload\b/.test(attrs)) attrs += ' download';
    if (!/\brel=/.test(attrs)) attrs += ' rel="noopener noreferrer"';
    return '<a' + attrs + '>';
  });
  // 处理单引号的情况
  html = html.replace(/<a\b([^>]*?)href='([^']*\.html[^']*)'([^>]*?)>/gi, function(match, before, url, after) {
    let attrs = before + "href='" + url + "'" + after;
    if (/\btarget=/.test(attrs)) {
      attrs = attrs.replace(/\btarget='[^']*'/, "target='_blank'");
    } else {
      attrs += " target='_blank'";
    }
    if (!/\bdownload\b/.test(attrs)) attrs += ' download';
    if (!/\brel=/.test(attrs)) attrs += ' rel="noopener noreferrer"';
    return '<a' + attrs + '>';
  });
  html = convertLearnDirections(html, renderCtx);
  html = convertSocraticQuestions(html, renderCtx);
  return html;
}

// ====== XML 标签处理（流式&最终渲染） ======
function stripXmlTags(text) {
  return text.replace(/<\/?(physics|math|graph|viz|extend)>/gi, '');
}

function parseXmlSections(content) {
  var tags = ['physics', 'math', 'graph', 'viz', 'extend'];
  var sections = {};
  for (var i = 0; i < tags.length; i++) {
    var tag = tags[i];
    var re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'i');
    var m = content.match(re);
    if (m) sections[tag] = m[1].trim();
  }
  // 内容单（2026-12-13）：顶层标签，允许带属性；其它分节容错口径不变。
  var spec = content.match(/<viz-spec(?:\s[^>]*)?>([\s\S]*?)<\/viz-spec>/i);
  if (spec) sections['viz-spec'] = spec[1].trim();
  return sections;
}

const MODULE_BUBBLE_META = {
  physics: { label: '物理视角', colorClass: 'physics-bubble', icon: (ICON_OPTIONS.find(o => o.id === 'mechanics') || {}).svg },
  math: { label: '数学视角', colorClass: 'math-bubble', icon: (ICON_OPTIONS.find(o => o.id === 'function') || {}).svg },
  graph: { label: '知识图谱', colorClass: 'graph-bubble', icon: (ICON_OPTIONS.find(o => o.id === 'graph') || {}).svg },
  viz: { label: '交互可视化', colorClass: 'viz-bubble', icon: UI_ICON_SVG.monitor },
  extend: { label: '延伸思考', colorClass: 'extend-bubble', icon: UI_ICON_SVG.lightbulb },
  socratic: { label: '苏格拉底追问', colorClass: 'socratic-bubble', icon: UI_ICON_SVG.question },
  learn: { label: '进阶学习', colorClass: 'learn-bubble', icon: UI_ICON_SVG.cap },
};

function _splitVizFromGraph(graphRaw) {
  let graphContent = String(graphRaw || '');
  let vizContent = '';
  const htmlMatch = graphContent.match(/```html[\s\S]*?```/gi);
  if (htmlMatch) {
    vizContent = htmlMatch.join('\n\n');
    graphContent = graphContent.replace(/```html[\s\S]*?```/gi, '').trim();
  }
  return { graphContent, vizContent };
}

function _extractBranchTopic(msg, content) {
  const text = String(content || '').trim();
  if (!text) return '';

  if (msg.branchType === 'socratic') {
    const socraticMatch = text.match(/追问问题[：:]\s*([^\n]+)/);
    if (socraticMatch && socraticMatch[1].trim()) return socraticMatch[1].trim();
    return text.replace(/^\[苏格拉底回答\]\s*/i, '').split('\n')[0].trim() || text;
  }

  // 「我没看懂…」三族正则是存量兼容（2026-10-17 没看懂分支退役）：只读旧会话里
  // 已落盘的 confused 分支消息来提取话题，不再有任何入口会产生这类消息。
  const promptPatterns = [
    /^请从(?:物理|数学)视角(?:继续深入|进一步深入)?讲解[：:]\s*/,
    /^请围绕延伸思考继续展开讲解[：:]\s*/,
    /^请围绕苏格拉底追问继续展开讲解[：:]\s*/,
    /^苏格拉底追问里的问题我没看懂[^：:]*[：:]\s*/,
    /^请围绕进阶学习方向继续展开讲解[：:]\s*/,
    /^进阶学习方向里的内容我没看懂[^：:]*[：:]\s*/,
    /^请进一步解释(?:知识图谱中的概念关系和箭头含义|交互式可视化中的元素如何对应物理现象和公式)[：:]\s*/,
    /^你刚才从「[^」]+」讲解的部分我没看懂[^：:]*[：:]\s*/,
    /^你生成的「[^」]+」我没看懂[^：:]*[：:]\s*/,
    /^延伸思考里的内容我没看懂[^：:]*[：:]\s*/,
    /^请详细讲解[：:]\s*/,
  ];
  for (const pattern of promptPatterns) {
    if (pattern.test(text)) {
      const topic = text.replace(pattern, '').trim();
      return topic || text;
    }
  }
  return text;
}

function _findOriginalQuestion(messageId) {
  let searchFrom = chatHistory.length - 1;
  const targetId = String(messageId || '');
  if (targetId) {
    const targetIndex = chatHistory.findIndex(msg => String(msg.timestamp || '') === targetId);
    if (targetIndex >= 0) searchFrom = targetIndex;
  }
  for (let i = searchFrom; i >= 0; i--) {
    const msg = chatHistory[i];
    if (msg.role !== 'user') continue;
    const content = String(msg.content || '').trim();
    if (!content) continue;
    if (msg.branchType && msg.branchType !== 'main') return _extractBranchTopic(msg, content);
    return content;
  }
  return '';
}

function _modulePrompt(moduleKey, type, originalQuestion) {
  const question = originalQuestion || '当前问题';
  // 困惑语槽已随「没看懂」分支退役（2026-10-17），只余 followup。
  const prompts = {
    physics: {
      followup: '请从物理视角继续深入讲解：' + question,
    },
    math: {
      followup: '请从数学视角进一步深入讲解：' + question,
    },
    graph: {
      followup: '请进一步解释知识图谱中的概念关系和箭头含义：' + question,
    },
    viz: {
      followup: '请进一步解释交互式可视化中的元素如何对应物理现象和公式：' + question,
    },
    extend: {
      followup: '请围绕延伸思考继续展开讲解：' + question,
    },
    socratic: {
      followup: '请围绕苏格拉底追问继续展开讲解：' + question,
    },
    learn: {
      followup: '请围绕进阶学习方向继续展开讲解：' + question,
    },
  };
  // 画像化：学习画像开启时，延伸思考/进阶学习结合目标与薄弱点（静默生效，文本自然带依据）
  try {
    const _profileCtx = (typeof memoryCachedContext === 'function') ? memoryCachedContext() : '';
    if (_profileCtx) {
      if (moduleKey === 'learn' && type === 'followup') {
        return '请结合我的学习画像（' + _profileCtx + '），围绕进阶学习方向推荐并讲解接下来最值得学习的内容：' + question;
      }
      if (moduleKey === 'extend' && type === 'followup') {
        return '请结合我的学习画像（' + _profileCtx + '），围绕延伸思考继续展开讲解：' + question;
      }
    }
  } catch (e) { /* 画像不可用时静默降级 */ }
  const modulePrompts = prompts[moduleKey] || prompts.extend;
  return modulePrompts[type] || modulePrompts.followup;
}

// T361：分支主题取材——消息派生节点按锚点回溯原始问题；自定义节点没有消息表，
// 退回节点自身的标题/正文首段（工作流的真实上下文由上游连线带，这里只做弹窗预填）。
function _branchTopicForNode(node) {
  if (!node) return '';
  if (node.messageIndex >= 0) {
    const msg = (typeof _getChatHistory === 'function' ? _getChatHistory() : [])[node.messageIndex];
    return _findOriginalQuestion(String((msg && msg.timestamp) || node.timestamp || ''));
  }
  const content = (typeof _nodeStoredContent === 'function') ? _nodeStoredContent(node) : (node.content || '');
  const text = String(node.title || node.label || content || '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 80);
}

// 分支锚点统一构造（T361）：带宿主节点 id/端口时，弹窗提交走工作流链路；
// 解析不到宿主（存量消息已被删/画布已切）才回落旧锚点发送。
function _branchAnchorFor(node, messageId, moduleKey, branchType, label) {
  const host = node || ((typeof _resolveBranchHostNode === 'function')
    ? _resolveBranchHostNode(messageId, moduleKey) : null);
  return {
    parentId: messageId || '',
    sourceModule: moduleKey,
    branchType: branchType,
    branchId: _genBranchId(),
    branchLabel: label,
    ...(host ? {
      nodeId: host.id,
      sourcePort: (typeof _branchSourcePort === 'function') ? _branchSourcePort(host, branchType) : 'out-0',
    } : {}),
  };
}

function followUpModule(moduleKey, messageId, event, nodeId) {
  event?.stopPropagation();
  const meta = MODULE_BUBBLE_META[moduleKey] || MODULE_BUBBLE_META.extend;
  const node = (nodeId && typeof _findGraphNode === 'function') ? _findGraphNode(nodeId) : null;
  const originalQuestion = _branchTopicForNode(node) || _findOriginalQuestion(messageId);
  const anchor = _branchAnchorFor(node, messageId, moduleKey, 'followup', '追问：' + meta.label);
  const question = _modulePrompt(moduleKey, 'followup', originalQuestion);
  // 旧「无弹窗时退回输入框」回退已随输入框一起退役（2026-09-25 化石清扫）：
  // openBranchModal 是唯一通道，锚点在弹窗确认时才挂上
  window.openBranchModal('追问：' + meta.label, question, anchor);
}

window.followUpModule = followUpModule;
// 「没看懂」分支的两个入口函数与 viz 工具栏「?」钮已于 2026-10-17 随 T335 整体退役：
// confused 是唯一没有真实产品入口兜底的老分支，且「换更简单讲法」的诉求已被
// 「重新生成」面板的带字修订覆盖。检测页「这题没看懂」与画像账本是 T174 独立功能，
// 与此处无关，勿连带。

function convertLearnDirections(html, renderCtx = {}) {
  const parentId = _escapeAttr(renderCtx.parentId || '');
  const sourceModule = _escapeAttr(renderCtx.sourceModule || 'extend');
  const buildButtons = (listContent) => {
    const items = [];
    const liRegex = /<li>([\s\S]*?)<\/li>/g;
    let liMatch;
    while ((liMatch = liRegex.exec(listContent)) !== null) {
      const text = liMatch[1].replace(/<[^>]+>/g, '').trim();
      if (text) items.push(text);
    }
    if (items.length === 0) return '';
    return items.map(item => {
      const question = '请详细讲解：' + item;
      const encoded = encodeURIComponent(question);
      return `<button class="learn-dir-btn" type="button" data-send="${encoded}" data-parent-msg="${parentId}" data-source-module="${sourceModule}" data-branch-type="learn" data-branch-label="${_escapeAttr('进阶学习：' + item)}">${escapeHtml(item)}</button>`;
    }).join('');
  };

  if (renderCtx.sourceModule === 'learn') {
    return html.replace(/(<ul>|<ol>)([\s\S]*?)(<\/ul>|<\/ol>)/gi, (match, openTag, listContent, closeTag) => {
      const buttons = buildButtons(listContent);
      return buttons ? `<div class="learn-dir-section">${buttons}</div>` : match;
    });
  }

  return html.replace(
    /(<h[1-6][^>]*>.*?进阶学习方向.*?<\/h[1-6]>)(\s*(?:<ul>|<ol>))([\s\S]*?)(<\/ul>|<\/ol>)/gi,
    (match, header, openTag, listContent, closeTag) => {
      const buttons = buildButtons(listContent);
      return buttons ? `${header}<div class="learn-dir-section">${buttons}</div>` : match;
    }
  );
}

function convertSocraticQuestions(html, renderCtx = {}) {
  const parentId = _escapeAttr(renderCtx.parentId || '');
  const allowFallback = renderCtx.socraticFallback === true;
  const sourceModule = _escapeAttr(renderCtx.sourceModule || 'extend');
  return html.replace(/<li>([\s\S]*?)<\/li>/g, (match, inner) => {
    const rawText = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    let levelName = '';
    let question = '';
    const levelMatch = rawText.match(/^\s*\[?(基础|进阶|拓展)(?:题|层)?\]?\s*[:：]?\s*(.*)$/);
    if (levelMatch) {
      levelName = levelMatch[1];
      question = (levelMatch[2] || rawText).replace(/^❓\s*/, '').trim();
    } else if (allowFallback && /[？?]\s*$/.test(rawText) && rawText.length <= 60) {
      // 兜底：AI 未按 [基础]/[进阶]/[拓展] 前缀输出时，把短问句也转成「我来回答」入口
      levelName = '基础';
      question = rawText;
    }
    if (!question) return match;
    const level = levelName === '基础' ? 'basic' : levelName === '进阶' ? 'advanced' : 'expand';
    const encoded = encodeURIComponent(question);
    return `<li class="socratic-item" data-socratic-level="${level}">
      <div class="socratic-question">${escapeHtml(question)}</div>
      <div class="socratic-actions">
        <button class="socratic-btn socratic-answer level-${level}" type="button" data-socratic-answer="${encoded}" data-socratic-level="${level}" data-parent-msg="${parentId}" data-socratic-source="${sourceModule}">我来回答</button>
        <button class="socratic-btn socratic-hint level-${level}" type="button" data-socratic-hint="${encoded}" data-socratic-level="${level}" data-parent-msg="${parentId}" data-socratic-source="${sourceModule}">给点提示</button>
        <button class="socratic-btn socratic-explain level-${level}" type="button" data-socratic-explain="${encoded}" data-socratic-level="${level}" data-parent-msg="${parentId}" data-socratic-source="${sourceModule}">看讲解</button>
      </div>
    </li>`;
  });
}

// T361：按钮 → 宿主节点解析（内容按钮只带 timestamp+模块名，宿主节点现场反查）
function _branchEntryHost(btn) {
  const parentMsg = btn.getAttribute('data-parent-msg') || '';
  const sourceModule = btn.getAttribute('data-socratic-source')
    || btn.getAttribute('data-source-module') || 'extend';
  const host = (typeof _resolveBranchHostNode === 'function')
    ? _resolveBranchHostNode(parentMsg, sourceModule) : null;
  return { parentMsg: parentMsg, sourceModule: sourceModule, host: host };
}

function _branchEntryOpts(info, branchType) {
  const host = info && info.host;
  return {
    sourceNodeId: (host && host.id) || '',
    sourcePort: (host && typeof _branchSourcePort === 'function') ? _branchSourcePort(host, branchType) : '',
  };
}

document.addEventListener('click', function(e) {
  const answerBtn = e.target.closest('[data-socratic-answer]');
  if (answerBtn) {
    e.preventDefault();
    const question = decodeURIComponent(answerBtn.getAttribute('data-socratic-answer'));
    const level = answerBtn.getAttribute('data-socratic-level') || 'basic';
    // 旧「无闭环函数时退回输入框」回退已退役（2026-09-25 化石清扫）：
    // startSocraticAnswer 是唯一通道（聊天分支闭环的状态机入口）
    const info = _branchEntryHost(answerBtn);
    window.startSocraticAnswer(question, level, info.parentMsg, info.sourceModule,
      undefined, undefined, undefined, _branchEntryOpts(info, 'socratic'));
    return;
  }
  const hintBtn = e.target.closest('[data-socratic-hint]');
  if (hintBtn) {
    e.preventDefault();
    const question = decodeURIComponent(hintBtn.getAttribute('data-socratic-hint'));
    const level = hintBtn.getAttribute('data-socratic-level') || 'basic';
    if (typeof window.startSocraticHint === 'function') {
      const info = _branchEntryHost(hintBtn);
      window.startSocraticHint(question, level, info.parentMsg, info.sourceModule, _branchEntryOpts(info, 'socratic'));
    }
    return;
  }
  const explainBtn = e.target.closest('[data-socratic-explain]');
  if (explainBtn) {
    e.preventDefault();
    const question = decodeURIComponent(explainBtn.getAttribute('data-socratic-explain'));
    const level = explainBtn.getAttribute('data-socratic-level') || 'basic';
    if (typeof window.startSocraticExplain === 'function') {
      const info = _branchEntryHost(explainBtn);
      window.startSocraticExplain(question, level, info.parentMsg, info.sourceModule, _branchEntryOpts(info, 'socratic'));
    }
    return;
  }
  const quickBtn = e.target.closest('[data-send]');
  if (quickBtn) {
    e.preventDefault();
    _submitBranchQuickButton(quickBtn);
  }
});

// T361：方向钮/快捷提问钮的落点（抽成具名函数，行为可测）。宿主节点解析得到就走
// 工作流链路（问题＋分析＋模块逐节点生成）；解析不到才回落旧锚点发送。
function _submitBranchQuickButton(btn) {
  const question = decodeURIComponent(btn.getAttribute('data-send'));
  const branchType = btn.getAttribute('data-branch-type');
  const info = _branchEntryHost(btn);
  if (info.host && branchType && typeof window.startQuestionWorkflow === 'function') {
    window.startQuestionWorkflow(question, {
      sourceNodeId: info.host.id,
      sourcePort: _branchEntryOpts(info, branchType).sourcePort || 'out-0',
      queueLabel: branchType === 'learn' ? '进阶学习' : '追问',
    });
    return true;
  }
  const anchor = branchType ? {
    parentId: info.parentMsg,
    sourceModule: info.sourceModule,
    branchType,
    branchId: _genBranchId(),
    branchLabel: btn.getAttribute('data-branch-label') || question,
  } : null;
  if (anchor && typeof window.sendBranchQuick === 'function') {
    window.sendBranchQuick(question, anchor);
    return true;
  }
  if (typeof showToast === 'function') {
    // 2026-09-25 线性主聊天退役：无锚快捷发送已删（在站按钮全部带 branch-type）
    showToast('快捷提问丢失锚点，请在画布节点上重试');
  }
  return false;
}

function sanitizeMermaidCode(code) {
  // 1. 确保 flowchart 声明存在
  let lines = code.split('\n');
  const firstLine = lines[0].trim().toLowerCase();
  const isFlowchart = firstLine.startsWith('graph') || firstLine.startsWith('flowchart');
  if (!isFlowchart) {
    // 尝试添加 flowchart 声明（--> 与 -> 两种边写法；原代码同一条件写了两遍，单箭头漏配）
    if (firstLine.match(/^[A-Za-z]\s*-->/) || firstLine.match(/^[A-Za-z]\s*->/)) {
      lines.unshift('graph TD');
    }
  }
  // 2. 修复节点文字中的特殊字符
  // Mermaid 节点中括号()会导致解析错误，用下划线替换
  lines = lines.map(line => {
    // 只处理包含节点定义的行(有 --> 或 --- 等连接符)
    if (line.includes('-->') || line.includes('---') || line.includes('->') || line.includes('-.->')) {
      // 修复方括号内的括号问题: [位移x(t)] → [位移x_t_]
      line = line.replace(/\[([^\]]*?)\]/g, (match, inner) => {
        // 替换圆括号为下划线标记
        const fixed = inner.replace(/\(/g, '_').replace(/\)/g, '_');
        return '[' + fixed + ']';
      });
      // 修复圆括号节点: (text) 中的嵌套括号
      line = line.replace(/\(([^)]*?)\)/g, (match, inner) => {
        if (inner.includes('(') || inner.includes(')')) {
          const fixed = inner.replace(/\(/g, '_').replace(/\)/g, '_');
          return '(' + fixed + ')';
        }
        return match;
      });
    }
    return line;
  });
  // 3. 移除空行（Mermaid 对空行敏感）
  lines = lines.filter((line, idx) => idx === 0 || line.trim() !== '');
  let out = lines.join('\n');
  // 4. 节点标签里的数学式：mermaid 渲染前会把标签内容 HTML 转义，数学比较符
  // `>` `<` 变成 &gt; &lt;，其内置 KaTeX 解析就被 & 呛死（实测 \kappa>0 →
  // ParseError「Expected 'EOF', got '&'」，2026-10-01 真机定位）。数学段（$…$ /
  // $$…$$）内把比较符换成 KaTeX 等价命令 \gt / \lt——箭头 --> 在数学段外不受影响。
  out = out.replace(/\$\$?[^$]*\$\$?/g, seg => seg
    .replace(/>(?!=)/g, '\\gt ')
    .replace(/<(?![!=])/g, '\\lt '));
  return out;
}

// ===== Mermaid SVG 缓存 =====
// 同一段 mermaid 源码会被反复解析（画布全量重建、切会话、消息重渲染都会生成新的
// .mermaid 空节点），render() 解析一次几十毫秒起。按「主题+源码 hash」缓存 SVG 字符串，
// 命中时把旧渲染 id 整体替换为新 id——SVG 内部的 marker/clipPath 引用都以后缀形式
// 派生自渲染 id，整串替换后引用关系保持成立。
const _mermaidSvgCache = new Map(); // cacheKey -> { svg, baseId }
const MERMAID_SVG_CACHE_MAX = 40;

function _mermaidSvgReid(svg, oldId, newId) {
  if (oldId === newId || svg.indexOf(oldId) === -1) return svg;
  return svg.split(oldId).join(newId);
}

function _mermaidSvgCacheGet(key) {
  const hit = _mermaidSvgCache.get(key);
  if (hit) { // Map 按插入序淘汰：命中后重插保持 LRU 语义
    _mermaidSvgCache.delete(key);
    _mermaidSvgCache.set(key, hit);
  }
  return hit;
}

function _mermaidSvgCachePut(key, svg, baseId) {
  if (_mermaidSvgCache.size >= MERMAID_SVG_CACHE_MAX) {
    const oldest = _mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) _mermaidSvgCache.delete(oldest);
  }
  _mermaidSvgCache.set(key, { svg, baseId });
}

async function renderMermaidInElement(element) {
  const mermaidDivs = element.querySelectorAll('.mermaid:not([data-processed="true"])');
  for (const div of mermaidDivs) {
    try {
      const sourceEl = div.previousElementSibling;
      let code = '';
      if (sourceEl && sourceEl.dataset.mermaidSrc) {
        code = decodeURIComponent(sourceEl.dataset.mermaidSrc);
        // data-mermaid-src 是 escapeHtml 后再 encode 的：数学比较符（> < &）以实体
        // 形态进来，mermaid 内置 KaTeX 解析会被 & 呛死（实测 \kappa&gt;0 → ParseError，
        // 2026-10-01 真机定位）。textarea roundtrip 做一次标准实体还原——代码里本来就
        // 写着 &gt; 字面量的经过同样转义链也能正确还原，不会双重反转。
        code = _unescapeHtmlEntities(code);
      } else {
        code = div.textContent.trim();
      }
      if (!code) continue;
      // 预处理 mermaid 代码，修正常见语法问题
      code = sanitizeMermaidCode(code);
      const id = div.id || ('m_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 5));
      const renderId = id + '_svg';
      const mermaidInstance = (typeof ensureMermaid === 'function')
        ? await ensureMermaid()
        : (window.mermaid || null);
      if (!mermaidInstance) throw new Error('Mermaid 未加载');
      // 主题进 key：SVG 若是 CSS 变量驱动，两主题产物相同（缓存照常命中）；
      // 若不是，则各主题各留一份，切主题后新图不会用错配色
      const cacheKey = (document.documentElement.getAttribute('data-theme') || 'dark') + '|' + _vizHash(code);
      const cached = _mermaidSvgCacheGet(cacheKey);
      let svg;
      if (cached) {
        svg = _mermaidSvgReid(cached.svg, cached.baseId, renderId);
      } else {
        svg = (await mermaidInstance.render(renderId, code)).svg;
        _mermaidSvgCachePut(cacheKey, svg, renderId);
      }
      div.innerHTML = svg;
      div.setAttribute('data-processed', 'true');
      // 移动端：给知识图谱容器添加捏合缩放
      const container = div.closest('.mermaid-container');
      if (container && 'ontouchstart' in window) {
        let scale = 1;
        let lastDist = 0;
        container.addEventListener('touchstart', (e) => {
          if (e.touches.length === 2) {
            lastDist = Math.hypot(
              e.touches[0].clientX - e.touches[1].clientX,
              e.touches[0].clientY - e.touches[1].clientY
            );
          }
        }, { passive: true });
        container.addEventListener('touchmove', (e) => {
          if (e.touches.length === 2) {
            const dist = Math.hypot(
              e.touches[0].clientX - e.touches[1].clientX,
              e.touches[0].clientY - e.touches[1].clientY
            );
            if (lastDist > 0) {
              scale = Math.min(Math.max(scale * (dist / lastDist), 0.5), 3);
              div.style.transform = `scale(${scale})`;
              div.style.transformOrigin = 'center center';
            }
            lastDist = dist;
          }
        }, { passive: true });
      }
    } catch(e) {
      console.warn('Mermaid render failed:', e);
      const sourceEl = div.previousElementSibling;
      let rawCode = '';
      try {
        rawCode = sourceEl && sourceEl.dataset && sourceEl.dataset.mermaidSrc ? decodeURIComponent(sourceEl.dataset.mermaidSrc) : div.textContent;
      } catch (de) {
        rawCode = div.textContent;
      }
      div.innerHTML = '<div style="color:var(--danger-fg);font-size:12px;margin-bottom:6px">图表渲染失败 <button onclick="retryMermaid(this)" style="margin-left:8px;padding:2px 8px;font-size:11px;background:var(--btn-active-bg);border:1px solid var(--btn-active-border);color:var(--accent);border-radius:4px;cursor:pointer">重试</button></div><pre style="font-size:11px;margin-top:4px;white-space:pre-wrap">' + escapeHtml(rawCode) + '</pre>';
      div.setAttribute('data-processed', 'error');
    }
  }
}

// HTML 实体还原（&gt; &lt; &amp; &quot; &#39; 等）：唯一可靠的反转是用浏览器自己的
// 解析器走一遭，手写映射表追不全转义链
function _unescapeHtmlEntities(s) {
  const t = document.createElement('textarea');
  t.innerHTML = String(s || '');
  return t.value;
}

async function retryMermaid(btn) {
  const div = btn.closest('.mermaid') || btn.parentElement.parentElement;
  if (!div) return;
  div.removeAttribute('data-processed');
  const container = div.parentElement;
  if (container) await renderMermaidInElement(container);
}

const _KATEX_OPTIONS = {
  delimiters: [
    { left: '$$', right: '$$', display: true },
    { left: '$', right: '$', display: false },
    { left: '\\[', right: '\\]', display: true },
    { left: '\\(', right: '\\)', display: false }
  ],
  throwOnError: false
};
let _katexFallbackState = 0; // 0=未加载 1=加载中 2=成功 3=失败
let _katexFallbackQueue = [];

function _runKaTeX(element) {
  if (!element || !window.renderMathInElement) return;
  try {
    renderMathInElement(element, _KATEX_OPTIONS);
  } catch (e) {
    console.warn('KaTeX 渲染失败：', e);
  }
  // 自愈层：KaTeX 自己判过的失败处（.katex-error）做字典/启发式/芯片三处置
  try { _chipifyKatexErrors(element); } catch (e) {}
}

function _ensureKaTeX(callback) {
  if (window.renderMathInElement) { callback && callback(); return; }
  if (_katexFallbackState === 2) { callback && callback(); return; }
  if (_katexFallbackState === 3) {
    console.warn('KaTeX 备用 CDN 加载失败，公式将保持原文');
    return;
  }
  if (_katexFallbackState === 1) { if (callback) _katexFallbackQueue.push(callback); return; }
  _katexFallbackState = 1;
  // T17③：首次触发加载的这次调用同样入队——onload 只 flush 队列，漏队的回调会被静默丢掉
  if (callback) _katexFallbackQueue.push(callback);
  if (!document.querySelector('link[href*="katex.min.css"]')) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/katex/katex.min.css';
    document.head.appendChild(css);
  }
  const js = document.createElement('script');
  js.src = '/vendor/katex/katex.min.js';
  const auto = document.createElement('script');
  auto.src = '/vendor/katex/contrib/auto-render.min.js';
  auto.onload = function () {
    _katexFallbackState = 2;
    const queue = _katexFallbackQueue.slice();
    _katexFallbackQueue = [];
    queue.forEach(function (fn) { fn && fn(); });
    // 补渲：加载完成前已渲染的内容重新走一遍公式渲染
    if (typeof graphInner !== 'undefined' && graphInner) { try { _runKaTeX(graphInner); } catch (e) {} }
    // T122：Φ 面板只剩对话区一个容器（结果区已并入对话流），公式补渲只跑它
    ['graphHarnessChat'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) { try { _runKaTeX(el); } catch (e) {} }
    });
  };
  auto.onerror = function () { _katexFallbackState = 3; };
  document.head.appendChild(js);
  document.head.appendChild(auto);
}

function renderMath(element) {
  if (!element) return;
  _ensureKaTeX(function () { _runKaTeX(element); });
}

// ====== 智能滚动（已于 2026-09-25/26 随线性主聊天退役删除）======
// 原 initSmartScroll / scrollToBottom / userScrolledUp 三件套只服务聊天消息列表的
// 「用户上滑后不打断」逻辑；#chatMessages 容器随聊天 UI 下线（v1.2.3 69676c9）后
// 三函数恒早退（调用点也已一并删除），故整体移除。滚动到画布内容用节点聚焦
// focusGraphNode / focusGraphNodeById 里的 _centerGraphOnNode。
