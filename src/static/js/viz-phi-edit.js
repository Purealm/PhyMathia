// @ts-check
// 拆自 viz-phi.js（意图规则、内容单级改图、可编辑视图与局部补丁协议）
// ===== 意图规则层（纯函数，零延迟；冒烟直测） =====
// 先判「改」还是「问」：两边都命中时，以问号/疑问语气优先判答疑，其余判改图。
// 判不出返回 ''，由一次极短的非流式分类调用兜底（用户 2026-12-12 拍板允许）。
function vizPhiIntent(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const FIX_RE = /(改成|换成|换掉|改为|变成|设为|调整|调成|调大|调小|修一下|修下|修复|加个|加上|加一个|增加|添加|补充|删掉|删除|去掉|移除|放大|缩小|挪到|移到|暂停|播放|拖拽|拖动|默认|隐藏|显示|自适应|居中|对齐|高亮|复位|重置|切换|开启|关闭|颜色|位置|错位|不对|坏了|不显示|显示不|报错|空白|没反应|点不动|卡住|重叠|挡住|橙色|红色|蓝色|绿色|紫色|粗一点|细一点|大一点|小一点|宽一点|窄一点)/;
  const QA_RE = /(为什么|为何|是什么|什么是|怎么|如何|解释|公式|含义|意思|区别|哪个|哪里|多少|作用|原理|表示|对应|关系|计算|证明|推导|单位|变量|参数|读法|趋势|告诉我|请问)/;
  const STRONG_QA_RE = /(解释|为什么|为何|含义|意思|告诉我|请问|是什么|什么是|怎么理解|怎么算|推导|证明|区别|原理)/;
  const EXPLICIT_FIX_RE = /(改成|换成|换掉|改为|变成|设为|调成|调大|调小|修一下|修下|修复|帮我修|删掉|删除|去掉|移除|加个|加上|加一个|挪到|移到|粗一点|细一点|大一点|小一点|宽一点|窄一点)/;
  const hasFix = FIX_RE.test(t);
  const hasQa = QA_RE.test(t);
  if (hasFix && !hasQa) return 'fix';
  if (hasQa && !hasFix) return 'qa';
  if (!hasFix && !hasQa) return '';
  // 强问答词优先于「帮我/请/麻烦」祈使标记，避免「帮我解释一下红色曲线的位置」误判改图。
  if (STRONG_QA_RE.test(t) && !EXPLICIT_FIX_RE.test(t)) return 'qa';
  // 两边都有：明确在提问（问号/吗/呢，且不是「帮我/把…」祈使句）→ 答疑
  const asks = /[？?]|吗[？?]?$|呢[？?]?$/.test(t);
  const imperative = /(帮我|请|麻烦|把|给我)/.test(t);
  return (asks && !imperative) ? 'qa' : 'fix';
}

function vizPhiExtractHtmlBlock(text) {
  const source = String(text || '');
  const re = /```html\s*([\s\S]*?)```/gi;
  let match;
  while ((match = re.exec(source)) !== null) {
    const inner = String(match[1] || '').trim();
    const complete = (typeof _looksLikeCompleteHtml === 'function')
      ? _looksLikeCompleteHtml(inner)
      : (inner.length >= 100 && /<html[\s>]|<!doctype|<body[\s>]/i.test(inner) && /<\/html>|<\/body>/i.test(inner));
    if (complete) return inner;
  }
  // 有的模型把完整页面直接放进 <viz>（不套 ```html 围栏）：从首个 doctype/html
  // 截到最后一个 </html> 兜底。只认完整闭合，截断的半页返回空，避免把残页当源码。
  const start = source.search(/<!doctype\s+html|<html[\s>]/i);
  const end = source.toLowerCase().lastIndexOf('</html>');
  if (start >= 0 && end > start) {
    const bare = source.slice(start, end + 7).trim();
    const complete = (typeof _looksLikeCompleteHtml === 'function')
      ? _looksLikeCompleteHtml(bare)
      : (bare.length >= 100 && /<\/html>/i.test(bare));
    if (complete) return bare;
  }
  return '';
}

// 当前卡片的原文：优先从归属消息的 <viz>/<graph> 里取原始 ```html 块（未经
// _sanitizeVizHtml 改写）；取不到再退回 _vizStore 剥桥（同文但可能已净化）。
// viz-preview.html 没有消息/商店，入口通过 (/** @type {any} */ (window)).vizPhiHtmlProvider 提供当前页源码。
function vizPhiHtmlForViz(vizId) {
  if (typeof window !== 'undefined' && typeof (/** @type {any} */ (window)).vizPhiHtmlProvider === 'function') {
    try {
      const provided = (/** @type {any} */ (window)).vizPhiHtmlProvider(vizId);
      if (typeof provided === 'string' && provided) return provided;
    } catch (e) { /* 预览入口取不到就继续走主应用链路 */ }
  }
  let owner = null;
  try { owner = (typeof _vizOwner !== 'undefined' && _vizOwner) ? _vizOwner[vizId] : null; } catch (e) {}
  if (owner && owner.timestamp) {
    let history = null;
    try {
      history = (typeof _getChatHistory === 'function') ? _getChatHistory()
        : ((typeof chatHistory !== 'undefined' && Array.isArray(chatHistory)) ? chatHistory : null);
    } catch (e) { history = null; }
    if (Array.isArray(history)) {
      for (let i = 0; i < history.length; i++) {
        const msg = history[i];
        if (!msg || String(msg.timestamp || '') !== String(owner.timestamp)) continue;
        let area = '';
        try {
          const sections = (typeof parseXmlSections === 'function') ? parseXmlSections(String(msg.content || '')) : {};
          area = String(sections.viz || sections.graph || '');
        } catch (e) { area = ''; }
        const raw = vizPhiExtractHtmlBlock(area) || vizPhiExtractHtmlBlock(String(msg.content || ''));
        if (raw) return raw;
        break;
      }
    }
  }
  let stored = '';
  try { stored = (typeof _vizStore !== 'undefined' && _vizStore) ? String(_vizStore[vizId] || '') : ''; } catch (e) { stored = ''; }
  return vizPhiStripBridges(stored);
}

// ====== 第 3 步：内容单级改图（模板卡） ======
// 模板卡的回答里没有 ```html 围栏，只有 <viz-spec>；改参数/标注/文案时不应重写整页。
// 生成后的卡片 HTML 里埋了 vzSpecSource / vzFieldMap 两份 JSON（见 viz-spec.js），
// 这里优先从 render.js 登记的 meta 取，刷新后也能从 HTML 恢复。
function vizPhiSpecFromHtml(html) {
  const source = String(html || '');
  const m = source.match(/<script[^>]*\bid=["']vzSpecSource["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const spec = JSON.parse(m[1]);
    if (typeof vizSpecCheck === 'function') {
      const check = vizSpecCheck(spec);
      return check.ok ? check.spec : null;
    }
    return (typeof vizSpecValidate === 'function' && vizSpecValidate(spec).ok) ? spec : null;
  } catch (e) { return null; }
}

function vizPhiFieldMapFromHtml(html) {
  const source = String(html || '');
  const m = source.match(/<script[^>]*\bid=["']vzFieldMap["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

// 返回 { spec, raw, fieldMap } 或 null。raw 是回答里的原 <viz-spec> 块，
// 写回时可精确替换；没有 meta 时（刷新/查看器）raw 为空，按 spec 深比较找块。
function vizPhiSpecForViz(vizId) {
  let meta = null;
  try { meta = (typeof vizSpecCardMetaFor === 'function') ? vizSpecCardMetaFor(vizId) : null; } catch (e) { meta = null; }
  if (meta && meta.spec) {
    let fieldMap = [];
    try { fieldMap = (typeof vizSpecFieldMap === 'function') ? vizSpecFieldMap(meta.spec) : []; } catch (e) { fieldMap = []; }
    return { spec: meta.spec, raw: String(meta.raw || ''), fieldMap: fieldMap };
  }
  const html = vizPhiHtmlForViz(vizId);
  const spec = vizPhiSpecFromHtml(html);
  if (!spec) return null;
  return { spec: spec, raw: '', fieldMap: vizPhiFieldMapFromHtml(html) };
}

function _vizPhiStable(v) {
  if (Array.isArray(v)) return v.map(_vizPhiStable);
  if (v && typeof v === 'object') {
    const out = {};
    Object.keys(v).sort().forEach(function (k) { out[k] = _vizPhiStable(v[k]); });
    return out;
  }
  return v;
}

function _vizPhiSpecsEqual(a, b) {
  if (!a || !b) return false;
  try { return JSON.stringify(_vizPhiStable(a)) === JSON.stringify(_vizPhiStable(b)); } catch (e) { return false; }
}

// 把回答 content 里与 fromSpec 对应的 <viz-spec> 块换成 toSpec；返回新 content 或 ''。
// 优先按登记的原块精确替换；没登记（刷新/跨窗口）时按内容单深比较；
// 回答里只有一张内容单时允许直接替换，多张且都对不上则拒绝——不猜。
function vizPhiReplaceSpecBlock(content, fromSpec, toSpec, rawBlock) {
  const source = String(content || '');
  // toSpec 既可能是 JSON 字符串（纯函数测试/旧调用），也可能是对象（Φ 链路）。
  const next = (typeof toSpec === 'string') ? toSpec.trim() : JSON.stringify(toSpec || {});
  if (!source || !next) return '';
  if (rawBlock) {
    const at = source.indexOf(rawBlock);
    if (at >= 0) return source.slice(0, at) + '<viz-spec>\n' + next + '\n</viz-spec>' + source.slice(at + rawBlock.length);
  }
  const re = /<viz-spec(?:\s[^>]*)?>([\s\S]*?)<\/viz-spec>/gi;
  const blocks = [];
  let match;
  while ((match = re.exec(source)) !== null) {
    const whole = match[0];
    const inner = String(match[1] || '').trim();
    let parsed = null;
    try { parsed = JSON.parse(inner.replace(/^```(?:json|viz-spec)?\s*/i, '').replace(/\s*```$/i, '').trim()); } catch (e) { parsed = null; }
    blocks.push({ whole: whole, parsed: parsed, start: match.index });
  }
  if (!blocks.length) return '';
  let target = null;
  if (fromSpec) target = blocks.find(function (b) { return b.parsed && _vizPhiSpecsEqual(b.parsed, fromSpec); }) || null;
  if (!target && blocks.length === 1) target = blocks[0];
  if (!target) return '';
  return source.slice(0, target.start) + '<viz-spec>\n' + next + '\n</viz-spec>' +
    source.slice(target.start + target.whole.length);
}

// 写回主页面：按归属消息时间戳找到原文 → 换掉对应的 <viz-spec> 块 → 保存 → 重渲染。
async function vizPhiWriteBackSpecToMessage(timestamp, fromSpec, toSpec, rawBlock) {
  const ts = String(timestamp || '');
  if (!ts) return { ok: false, reason: 'no-owner' };
  let history = null;
  try {
    history = (typeof _getChatHistory === 'function') ? _getChatHistory()
      : ((typeof chatHistory !== 'undefined' && Array.isArray(chatHistory)) ? chatHistory : null);
  } catch (e) { history = null; }
  if (!Array.isArray(history)) return { ok: false, reason: 'no-message' };
  const message = history.find((item) => item && String(item.timestamp || '') === ts);
  if (!message) return { ok: false, reason: 'no-message' };
  const nextContent = vizPhiReplaceSpecBlock(message.content || '', fromSpec, toSpec, rawBlock);
  if (!nextContent) return { ok: false, reason: 'no-spec-block' };
  if (typeof window === 'undefined' || typeof (/** @type {any} */ (window)).updateChatHistoryMessage !== 'function') {
    return { ok: false, reason: 'no-message' };
  }
  const updated = (/** @type {any} */ (window)).updateChatHistoryMessage(ts, (item) => Object.assign({}, item, { content: nextContent }));
  if (!updated) return { ok: false, reason: 'no-message' };
  try { if (typeof saveCurrentSession === 'function') await saveCurrentSession(); } catch (e) { /* 内容已在内存 */ }
  try {
    if (typeof renderCurrentChat === 'function') await renderCurrentChat();
    else if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
  } catch (e) { /* 下次刷新也能看到 */ }
  return { ok: true, target: 'session' };
}

// 统一内容单写回入口：预览页有自己的宿主（(/** @type {any} */ (window)).vizPhiWriteBackSpec），主应用写归属消息。
async function vizPhiApplySpec(st, fromMeta, toSpec) {
  if (!st || !toSpec) return { ok: false, reason: 'writeback-failed' };
  if (typeof window !== 'undefined' && typeof (/** @type {any} */ (window)).vizPhiWriteBackSpec === 'function') {
    try {
      const res = await (/** @type {any} */ (window)).vizPhiWriteBackSpec(st.vizId, fromMeta && fromMeta.spec, toSpec);
      if (res && typeof res === 'object') return res;
      return res === false ? { ok: false, reason: 'writeback-failed' } : { ok: true, target: 'preview' };
    } catch (e) {
      return { ok: false, reason: 'writeback-failed' };
    }
  }
  let owner = null;
  try { owner = (typeof _vizOwner !== 'undefined' && _vizOwner) ? _vizOwner[st.vizId] : null; } catch (e) { owner = null; }
  if (!owner || !owner.timestamp) return { ok: false, reason: 'no-owner' };
  return vizPhiWriteBackSpecToMessage(owner.timestamp, fromMeta && fromMeta.spec, toSpec, fromMeta && fromMeta.raw);
}

// 外观级请求（颜色/字体/布局/主题）不归内容单管：模板明确不支持逐图改。
// 带“参数/读数/标注/文案/公式/数据”等词时仍按内容级走，避免把“把曲线颜色改成红”误判。
function vizPhiLooksAppearanceOnly(text) {
  const t = String(text || '');
  if (!t) return false;
  const appearance = /(颜色|配色|字体|字号|字体大小|布局|排版|主题|背景色|边框|圆角|阴影|动画速度|粗细)/;
  const content = /(参数|滑块|读数|标注|标题|文案|公式|符号|术语|数据|曲线|说明|数值|范围|标签|趋势|单位)/;
  return appearance.test(t) && !content.test(t);
}

function vizPhiExtractSpecReply(reply) {
  const text = String(reply || '');
  let spec = null;
  if (typeof vizSpecExtract === 'function') {
    const ex = vizSpecExtract(text);
    if (ex.ok) spec = ex.spec;
  }
  if (!spec) {
    const fence = text.match(/```(?:json|viz-spec)\s*\n([\s\S]*?)```/i);
    if (fence) {
      try { spec = JSON.parse(String(fence[1] || '').trim()); } catch (e) { spec = null; }
    }
  }
  if (!spec) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { spec = JSON.parse(text.slice(start, end + 1)); } catch (e) { spec = null; }
    }
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, spec: null, errors: ['模型没有返回合法的 JSON 内容单'] };
  }
  if (typeof vizSpecCheck === 'function') {
    const check = vizSpecCheck(spec);
    return { ok: check.ok, spec: check.spec, errors: check.errors, changes: check.changes, warnings: check.warnings };
  }
  return { ok: true, spec: spec, errors: [] };
}

function _vizPhiSpecChipsSection(chips) {
  const list = Array.isArray(chips) ? chips : [];
  if (!list.length) return '';
  const lines = ['【用户在图上选中的元素】'];
  list.forEach((c, i) => {
    if (!c) return;
    let line = (i + 1) + '. 选择器: ' + vizPhiClamp(c.selector, 500);
    if (c.htmlSummary) line += '\n   HTML 摘要: ' + vizPhiClamp(c.htmlSummary, 500);
    if (c.text) line += '\n   可见文本: ' + vizPhiClamp(c.text, 200);
    lines.push(line);
  });
  lines.push('字段定位以选择器、可见文本与下面的字段映射为准，不要猜。');
  return lines.join('\n');
}

function _vizPhiFieldMapSection(fieldMap, chips) {
  const list = Array.isArray(fieldMap) ? fieldMap : [];
  if (!list.length) return '';
  const chipsArr = Array.isArray(chips) ? chips : [];
  const picked = [];
  list.forEach((e) => {
    if (!e) return;
    const hit = chipsArr.some((c) => {
      const sel = String(c && c.selector || '');
      if (e.selector && sel && (sel.indexOf(e.selector) >= 0 || e.selector.indexOf(sel) >= 0)) return true;
      const summary = String(c && (c.htmlSummary || '') || '');
      if (e.selector && summary && summary.indexOf(e.selector) >= 0) return true;
      if (e.field && summary && summary.indexOf('data-vz-field="' + e.field + '"') >= 0) return true;
      const blob = String(c && (c.text || '') || '') + ' ' + summary;
      return !!(e.label && blob.indexOf(e.label) >= 0);
    });
    if (hit) picked.push(e);
  });
  const use = picked.length ? picked : list.slice(0, 16);
  return '【内容单字段映射（点选元素 → 字段）】\n' + use.map(function (e) {
    return '- ' + e.selector + ' → ' + e.field + (e.label ? '（' + e.label + '）' : '');
  }).join('\n');
}

// 内容单改图上下文：当前 JSON＋字段映射＋点选元素＋要求。不送整页 HTML。
function vizPhiBuildSpecFixContext(spec, chips, instruction, fieldMap, errors, shots) {
  const parts = [];
  const json = JSON.stringify(spec, null, 2);
  parts.push('【当前可视化内容单（只改这张单，不写页面代码）】');
  parts.push('```json\n' + (json.length > VIZ_PHI_MAX_SPEC ? json.slice(0, VIZ_PHI_MAX_SPEC) : json) + '\n```');
  if (json.length > VIZ_PHI_MAX_SPEC) parts.push('（内容单过长，已截断；请只改用户要求涉及的字段。）');
  parts.push('可改字段：title、figure、formula、symbols、terms、parameters、derived、readouts、data、layout。' +
    'schema_version 与 template 必须原样保留。');
  const mapSection = _vizPhiFieldMapSection(fieldMap, chips);
  if (mapSection) parts.push(mapSection);
  const chipsSection = _vizPhiSpecChipsSection(chips);
  if (chipsSection) parts.push(chipsSection);
  const errList = Array.isArray(errors) ? errors.slice(-8) : [];
  if (errList.length) {
    const lines = ['【页面运行错误（先检查内容单里的表达式/参数是否导致 NaN 或无定义）】'];
    errList.forEach((err, i) => { if (err) lines.push((i + 1) + '. ' + vizPhiClamp(err.message, 500)); });
    parts.push(lines.join('\n'));
  }
  const shotsSection = vizPhiShotsSection(shots);
  if (shotsSection) parts.push(shotsSection);
  parts.push('【修改要求】\n' + String(instruction || '').trim());
  parts.push('返回要求：只输出一个 ```json 代码块，内含从 schema_version 开始的完整内容单；' +
    '不要输出 HTML、CSS、脚本、解释、diff 或省略号。颜色/字体/布局/主题由主题控制，不要改；' +
    '参数单位必须与物理量一致，数值要落在 min/max 内。');
  return parts.join('\n\n');
}

// 模板卡答疑上下文（2026-12-16，纯函数，冒烟直测）：只发内容单 JSON + 字段映射 +
// 点选元素 + 截图 + 问题；不发模板 <style>、运行脚本、页面标记与重复 JSON。
// 实测模板整页 8.8–10 万字符（前 2 万全是 CSS），内容单 + 映射仅 3–4 千。
function vizPhiBuildSpecQaContext(spec, fieldMap, chips, question, shots) {
  const parts = [];
  const json = JSON.stringify(spec || {}, null, 2);
  const clipped = json.length > VIZ_PHI_MAX_SPEC ? json.slice(0, VIZ_PHI_MAX_SPEC) : json;
  parts.push('【当前可视化内容单（由内置模板渲染，不是整页 HTML）】');
  parts.push('```json\n' + clipped + '\n```');
  if (json.length > VIZ_PHI_MAX_SPEC) parts.push('（内容单过长，已截断；请基于可见字段作答。）');
  const mapSection = _vizPhiFieldMapSection(fieldMap, chips);
  if (mapSection) parts.push(mapSection);
  const chipsSection = _vizPhiSpecChipsSection(chips);
  if (chipsSection) parts.push(chipsSection);
  const shotsSection = vizPhiShotsSection(shots);
  if (shotsSection) parts.push(shotsSection);
  parts.push('【用户问题】\n' + String(question || '').trim());
  return parts.join('\n\n');
}

function _vizPhiSpecSystem() {
  return '你是 PhyMathia 的交互可视化内容单编辑助手。用户看着一张由本地模板渲染的图，要求你修改内容。'
    + '你会收到当前内容单 JSON、用户在图上点选的元素标签与「元素 → 字段」映射。'
    + '硬性规则：① 只输出一个 ```json 代码块，内容是完整的 JSON 对象；'
    + '② schema_version 与 template 原样保留，只改与要求相关的字段；'
    + '③ 不写 HTML/CSS/JS，不引入新模板；④ 参数单位与物理量一致，value 必须在 min/max 内；'
    + '⑤ 颜色、字体、布局、主题由应用主题控制，用户要求这些时保持内容单原样；'
    + '⑥ 不要输出解释、diff、省略号或占位符。';
}

// 普通卡源码压缩（2026-12-16，纯函数，冒烟直测）：去 HTML 注释、行内多空白压
// 单空格、去空行、内联 base64 图片占位；不改变标签结构。
function vizPhiCompactHtml(html) {
  let out = String(html || '');
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, function (m) {
    return '[内联图片已省略 ' + m.length + ' 字符]';
  });
  const lines = out.split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/[ \t\f\v]+/g, ' ').trim();
    if (line) kept.push(line);
  }
  return kept.join('\n');
}

// 答疑源码装配（2026-12-16，纯函数，冒烟直测）→ { text, truncated, omitted }：
// 1) 先压缩；未超 maxChars 原样返回，truncated:false；
// 2) 超限 → 组装「重点版」：标题/说明行 → body 结构（去 script）→ 所有内联
//    <script> 完整块（按原顺序；放不下整块省略并注明）→ CSS 摘要（自定义属性 +
//    :root/[data-theme 块，其余省略并注明字符数）→ 末尾省略清单；
//    body+script 优先，CSS 用剩余预算；任何一块被截都写进 omitted。
function vizPhiQaSourceForModel(html, maxChars) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : VIZ_PHI_MAX_HTML;
  const compact = vizPhiCompactHtml(html);
  if (compact.length <= cap) return { text: compact, truncated: false, omitted: '' };
  const omitted = [];
  const titleMatch = compact.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleText = titleMatch
    ? vizPhiClamp(titleMatch[1].replace(/\s+/g, ' ').trim(), 80) : '';
  const headerLines = [];
  if (titleText) headerLines.push('<title>' + titleText + '</title>');
  headerLines.push('源码过长，已按重点保留：页面结构、脚本、样式变量');
  const header = headerLines.join('\n');

  // c. 所有内联 script 块（按原顺序）
  const scripts = [];
  const scriptRe = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
  let sm;
  while ((sm = scriptRe.exec(compact)) !== null) scripts.push(sm[0]);

  // b. body 结构：<body> 起，去掉 script 块（无 body 时整页去 script/style 兜底）
  let body = '';
  const bodyAt = compact.search(/<body\b[^>]*>/i);
  if (bodyAt >= 0) body = compact.slice(bodyAt);
  else body = compact;
  body = body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  if (bodyAt < 0) body = body.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  // d. CSS 摘要：自定义属性 + :root / [data-theme 块
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  const styleChunks = [];
  let styleTotal = 0;
  let stm;
  while ((stm = styleRe.exec(compact)) !== null) {
    const inner = String(stm[1] || '');
    styleTotal += inner.length;
    styleChunks.push(inner);
  }
  const css = styleChunks.join('\n');
  const themeBlocks = [];
  const themeRe = /((?::root|html\[data-theme[^\]]*\]|\[data-theme[^\]]*\])\s*\{[^{}]*\})/g;
  let tm;
  while ((tm = themeRe.exec(css)) !== null) {
    const block = tm[1].trim();
    if (themeBlocks.indexOf(block) < 0) themeBlocks.push(block);
  }
  const themeBlob = themeBlocks.join('\n');
  const vars = [];
  const varRe = /(--[A-Za-z0-9_-]+\s*:\s*[^;{}]+;?)/g;
  let vm;
  while ((vm = varRe.exec(css)) !== null) {
    const decl = vm[1].trim();
    if (vars.indexOf(decl) < 0 && themeBlob.indexOf(decl) < 0) vars.push(decl);
  }
  const cssLines = [];
  if (themeBlocks.length) cssLines.push(themeBlocks.join('\n'));
  if (vars.length) cssLines.push(vars.join('\n'));
  if (styleTotal) {
    cssLines.push('样式表 ' + styleTotal + ' 字符已省略');
    omitted.push('样式表 ' + styleTotal + ' 字符');
  }

  const footerReserve = 220;
  const avail = Math.max(120, cap - header.length - footerReserve - 8);
  let bodyOut = body;
  if (bodyOut.length > Math.ceil(avail * 0.5)) {
    const keep = Math.ceil(avail * 0.5);
    const dropped = bodyOut.length - keep;
    bodyOut = bodyOut.slice(0, keep) + '…（body 截尾，已省略 ' + dropped + ' 字符）';
    omitted.push('body 截尾 ' + dropped + ' 字符');
  }
  const scriptBlocks = [];
  for (let i = 0; i < scripts.length; i++) {
    scriptBlocks.push(scripts[i]);
  }
  const scriptOut = [];
  let usedScripts = 0;
  let scriptRemaining = scripts.length;
  for (let i = 0; i < scriptBlocks.length; i++) {
    const block = scriptBlocks[i];
    const sep = scriptOut.length ? 1 : 0;
    if (usedScripts + sep + block.length <= avail - bodyOut.length) {
      scriptOut.push(block);
      usedScripts += sep + block.length;
      scriptRemaining--;
    } else {
      break;
    }
  }
  if (scriptRemaining > 0) {
    let omittedChars = 0;
    for (let i = scripts.length - scriptRemaining; i < scripts.length; i++) omittedChars += scripts[i].length;
    omitted.push('脚本 ' + scriptRemaining + ' 块共 ' + omittedChars + ' 字符');
  }
  let scriptsText = scriptOut.join('\n');

  const cssTextFull = cssLines.join('\n');
  let cssOut = '';
  if (cssTextFull) {
    const remain = cap - header.length - bodyOut.length - (scriptsText ? 1 + scriptsText.length : 0) - 120;
    if (remain > 40) {
      if (cssTextFull.length <= remain) cssOut = cssTextFull;
      else {
        cssOut = cssTextFull.slice(0, Math.max(0, remain - 1)) + '…';
        omitted.push('CSS 摘要截断 ' + (cssTextFull.length - cssOut.length) + ' 字符');
      }
    } else {
      omitted.push('CSS 摘要 ' + cssTextFull.length + ' 字符');
    }
  }

  const parts = [header];
  if (bodyOut) parts.push(bodyOut);
  if (scriptsText) parts.push(scriptsText);
  if (cssOut) parts.push(cssOut);
  const omitLine = omitted.length ? '（已省略：' + omitted.join('；') + '）' : '';
  let text = parts.concat(omitLine ? [omitLine] : []).join('\n');
  if (text.length > cap) {
    // 极端小上限兜底：优先保住开头说明与末尾省略清单，压缩/截断中间正文。
    if (omitLine) {
      let footer = omitLine;
      if (footer.length > cap) footer = cap > 1 ? footer.slice(0, cap - 1) + '…' : footer.slice(0, cap);
      const headRoom = Math.max(0, cap - footer.length - 1);
      let head = parts.join('\n');
      if (head.length > headRoom) {
        head = headRoom > 1 ? head.slice(0, headRoom - 1) + '…' : head.slice(0, headRoom);
      }
      text = head ? (head + '\n' + footer) : footer;
    } else {
      text = text.slice(0, Math.max(0, cap - 1)) + '…';
    }
    if (text.length > cap) text = text.slice(0, cap);
  }
  return { text, truncated: true, omitted: omitted.join('；') };
}

// 普通卡答疑上下文内部结果（纯函数派发）：返回 { context, truncated }，供
// _vizPhiAnswer 更新面板提示行；vizPhiBuildContext 只返回 context 字符串（旧口径）。
function _vizPhiBuildQaContext(html, chips, question, shots) {
  const parts = [];
  const source = vizPhiStripBridges(html);
  const packaged = vizPhiQaSourceForModel(source, VIZ_PHI_MAX_HTML);
  parts.push(packaged.truncated
    ? '【当前交互可视化源码（已按重点省略部分，见文末说明）】'
    : '【当前交互可视化源码】');
  parts.push('```html\n' + packaged.text + '\n```');
  const list = Array.isArray(chips) ? chips : [];
  if (list.length) {
    const lines = ['【用户在图上选中的元素】'];
    list.forEach((c, i) => {
      if (!c) return;
      let line = (i + 1) + '. 选择器: ' + vizPhiClamp(c.selector, 500);
      if (c.htmlSummary) line += '\n   HTML 摘要: ' + vizPhiClamp(c.htmlSummary, 700);
      if (c.text) line += '\n   可见文本: ' + vizPhiClamp(c.text, 200);
      if (c.rect) line += '\n   位置（iframe 视口）: x=' + Math.round(Number(c.rect.x) || 0)
        + ', y=' + Math.round(Number(c.rect.y) || 0)
        + ', w=' + Math.round(Number(c.rect.w) || 0)
        + ', h=' + Math.round(Number(c.rect.h) || 0);
      if (c.alive === false) line += '\n   注意: 该元素已不在当前页面上';
      lines.push(line);
    });
    lines.push('定位以选择器与 HTML 摘要为准；位置只作参考，不要猜位置。');
    parts.push(lines.join('\n'));
  }
  const shotsSection = vizPhiShotsSection(shots);
  if (shotsSection) parts.push(shotsSection);
  parts.push('【用户问题】\n' + String(question || '').trim());
  return { context: parts.join('\n\n'), truncated: !!packaged.truncated };
}

// 拼给模型的上下文（纯函数，冒烟直测）：源码 + 元素标签（选择器/摘要/文本/位置）+ 截图 + 问题。
function vizPhiBuildContext(html, chips, question, shots) {
  return _vizPhiBuildQaContext(html, chips, question, shots).context;
}

// ===== 改图可编辑视图、占位符抽离还原、局部补丁协议与防退化校验（2026-12-18） =====
function _vizPhiNormLf(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
}

// 改图专用「可编辑视图」（纯函数，冒烟直测）：
// 只去桥 + 归一 CRLF + 用稳定 token 抽离大块内联 data: URI；
// 绝不压空白、不删注释，保证 <script>/<pre>/<textarea> 字节级原样，
// 且与局部补丁（SEARCH/REPLACE）匹配视图 100% 一致。
function vizPhiPrepareEditableHtml(html) {
  const raw = _vizPhiNormLf(vizPhiStripBridges(html));
  let prefix = '__PM_INLINE_';
  let guard = 0;
  while (raw.indexOf(prefix) >= 0 && guard < 16) {
    guard++;
    prefix = '__PM_INLINE_R' + guard + '_';
  }
  const tokens = [];
  const dataRe = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=]{64,}/g;
  const view = raw.replace(dataRe, function (match) {
    const token = prefix + tokens.length + '__';
    tokens.push({ token, value: match });
    return token;
  });
  return { view, tokens, prefix };
}

function vizPhiInstructionAllowsRemoveMedia(instruction) {
  const t = String(instruction || '');
  return /(删掉|删除|去掉|移除|清空|不要).{0,10}(图|图片|背景图|logo|图标|音频|字体|贴图|纹理|照片)/i.test(t);
}

// 还原内联资源 token（纯函数，冒烟直测）：
// 校验缺失 token 与残留未知占位符；用户明确要求删图时允许缺失但仍拦截残留占位符。
function vizPhiRestoreInlineTokens(html, tokens, opts) {
  let out = _vizPhiNormLf(html);
  const list = Array.isArray(tokens) ? tokens : [];
  const prefix = (opts && opts.prefix) ? String(opts.prefix) : '__PM_INLINE_';
  const allowMissing = !!(opts && opts.allowMissing);
  const missing = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || !item.token) continue;
    if (out.indexOf(item.token) < 0) {
      missing.push(item.token);
    } else {
      out = out.split(item.token).join(item.value);
    }
  }
  const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strayRe = new RegExp(esc + '[A-Za-z0-9_]+__', 'g');
  const stray = [];
  let m;
  while ((m = strayRe.exec(out)) !== null) {
    if (stray.indexOf(m[0]) < 0) stray.push(m[0]);
  }
  const ok = stray.length === 0 && (allowMissing || missing.length === 0);
  return { ok, html: out, missing, stray };
}

// 判定是否应跳过补丁直接走整页重写（纯函数，冒烟直测）：
// 结构重构词 / 严重多报错 / 极短页面直接整页重写；其余默认先走局部补丁。
function vizPhiShouldUseFullRewrite(instruction, errors, editableView) {
  const t = String(instruction || '');
  if (/(重写|重构|重做|重新生成|换一种实现|彻底改|从头写|推倒重来)/.test(t)) return true;
  if (Array.isArray(errors) && errors.length >= 3) return true;
  if (String(editableView || '').length < 1200) return true;
  return false;
}

// 解析多块 SEARCH/REPLACE 补丁（纯函数，冒烟直测）。
// 允许在首个补丁块前附 1–2 行极简改动摘要（限 160 字）。
function vizPhiParseSearchReplaceBlocks(reply) {
  const text = _vizPhiNormLf(reply);
  const re = /<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g;
  const blocks = [];
  let firstIdx = -1;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (firstIdx < 0) firstIdx = m.index;
    blocks.push({ search: m[1], replace: m[2] });
  }
  if (!blocks.length) {
    return { ok: false, blocks: [], summary: '', error: '未解析到 SEARCH/REPLACE 补丁块' };
  }
  let summary = '';
  if (firstIdx > 0) {
    summary = text.slice(0, firstIdx)
      .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
      .replace(/\n+/g, ' ')
      .trim()
      .slice(0, 160);
  }
  return { ok: true, blocks, summary, error: '' };
}

// 在同一可编辑视图上按顺序精确唯一匹配应用补丁（纯函数，冒烟直测）。
// 只做 CRLF 归一，不做模糊空白匹配（避免破坏 JS 模板字符串）。
function vizPhiApplySearchReplace(viewHtml, blocks) {
  let out = _vizPhiNormLf(viewHtml);
  const list = Array.isArray(blocks) ? blocks : [];
  if (!list.length) return { ok: false, html: '', reason: 'empty-blocks', index: 0, count: 0 };
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const search = _vizPhiNormLf(b && b.search);
    const replace = _vizPhiNormLf(b && b.replace);
    if (!search) return { ok: false, html: '', reason: 'empty-search', index: i, count: 0 };
    const first = out.indexOf(search);
    if (first < 0) return { ok: false, html: '', reason: 'not-found', index: i, count: 0 };
    const second = out.indexOf(search, first + search.length);
    if (second >= 0) {
      let count = 2;
      let pos = second + search.length;
      while ((pos = out.indexOf(search, pos)) >= 0) { count++; pos += search.length; }
      return { ok: false, html: '', reason: 'ambiguous', index: i, count };
    }
    out = out.slice(0, first) + replace + out.slice(first + search.length);
  }
  return { ok: true, html: out, appliedCount: list.length, reason: '', index: -1, count: 1 };
}

// 提取模型在 ```html 块前附带的极简说明（限 160 字）。
function vizPhiExtractFixSummary(reply) {
  const text = _vizPhiNormLf(reply);
  const fenceAt = text.search(/```html\b/i);
  if (fenceAt <= 0) return '';
  return text.slice(0, fenceAt).replace(/\n+/g, ' ').trim().slice(0, 160);
}

// 防退化校验（纯函数，冒烟直测）：
// 硬伤：不完整 HTML / 残留占位 token / 缺失 token（非删图）/ 懒惰省略标记 / 经典 script 语法错误；
// 软警告：非简化意图下的长度骤降 >40%（触发重试或提示，不粗暴吞掉合法简化）。
function vizPhiValidateFixedHtml(oldHtml, newHtml, opts) {
  const errors = [];
  const warnings = [];
  const next = String(newHtml || '').trim();
  const prev = String(oldHtml || '').trim();
  const instruction = String((opts && opts.instruction) || '');
  const complete = (typeof _looksLikeCompleteHtml === 'function')
    ? _looksLikeCompleteHtml(next)
    : (next.length >= 100 && /<html[\s>]|<!doctype|<body[\s>]/i.test(next) && /<\/html>|<\/body>/i.test(next));
  if (!complete) errors.push('返回的 HTML 不完整（缺少结束标签）');
  if (/(\/\/\s*\.\.\.|\/\*\s*\.\.\.|<!--\s*\.\.\.)\s*(其余|剩余|其他|原样|省略|unchanged|omitted)/i.test(next)) {
    errors.push('源码中出现省略占位注释，可能丢掉了原有代码');
  }
  // 经典 <script> 语法检查：跳过带 src、非 JS type、module 及含顶层 import/export/await 的脚本
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let sm;
  let scriptIdx = 0;
  while ((sm = scriptRe.exec(next)) !== null) {
    scriptIdx++;
    const attrs = String(sm[1] || '');
    const code = String(sm[2] || '').trim();
    if (!code) continue;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    if (typeMatch) {
      const tp = typeMatch[1].toLowerCase();
      if (tp === 'module' || tp === 'importmap' || tp === 'application/json' || tp === 'application/ld+json'
          || (tp !== 'text/javascript' && tp !== 'application/javascript')) {
        continue;
      }
    }
    if (/^\s*(import|export)\b/m.test(code) || /\bawait\b/.test(code)) continue;
    try {
      // eslint-disable-next-line no-new-func
      new Function(code);
    } catch (e) {
      errors.push('第 ' + scriptIdx + ' 段脚本存在语法错误：' + vizPhiClamp(e && e.message || 'SyntaxError', 120));
      break;
    }
  }
  const allowShrink = /(简化|精简|删掉|删除|去掉|只保留|移除|缩减|清空)/.test(instruction);
  if (prev.length >= 2000 && next.length > 0 && next.length < prev.length * 0.6 && !allowShrink) {
    const pct = Math.round((1 - next.length / prev.length) * 100);
    warnings.push('新页面长度比原版骤降 ' + pct + '%，可能遗漏了原有组件或脚本');
  }
  return { ok: errors.length === 0, errors, warnings };
}

// 轻量行级/字符级 diff 统计（纯函数，冒烟直测）：零依赖、确定性摘要。
function vizPhiDiffStats(oldText, newText) {
  const a = _vizPhiNormLf(oldText);
  const b = _vizPhiNormLf(newText);
  const aLines = a ? a.split('\n') : [];
  const bLines = b ? b.split('\n') : [];
  const freq = new Map();
  for (let i = 0; i < aLines.length; i++) {
    const line = aLines[i];
    freq.set(line, (freq.get(line) || 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < bLines.length; i++) {
    const line = bLines[i];
    const c = freq.get(line) || 0;
    if (c > 0) {
      common++;
      freq.set(line, c - 1);
    }
  }
  const removed = Math.max(0, aLines.length - common);
  const added = Math.max(0, bLines.length - common);
  const charDelta = b.length - a.length;
  const deltaStr = (charDelta >= 0 ? '+' : '') + charDelta;
  const text = '（改动统计：+' + added + ' / -' + removed + ' 行，' + deltaStr + ' 字符）';
  return { added, removed, charDelta, text };
}

// 局部补丁上下文（纯函数，冒烟直测）：基于与匹配一致的可编辑视图。
function vizPhiBuildPatchContext(editableView, chips, instruction, errors, shots, hasTokens) {
  const parts = [];
  const source = _vizPhiNormLf(editableView);
  parts.push('【当前交互可视化源码（请使用 SEARCH/REPLACE 块做局部修改，不要整页重写）】');
  parts.push('```html\n' + source + '\n```');
  if (hasTokens) {
    parts.push('注意：源码中的 __PM_INLINE_*__ 是内联资源占位符，除非用户明确要求删除对应图片/资源，否则必须原样保留、禁止修改编号或内容。');
  }
  const list = Array.isArray(chips) ? chips : [];
  if (list.length) {
    const lines = ['【用户在图上选中的元素】'];
    list.forEach((c, i) => {
      if (!c) return;
      let line = (i + 1) + '. 选择器: ' + vizPhiClamp(c.selector, 500);
      if (c.htmlSummary) line += '\n   HTML 摘要: ' + vizPhiClamp(c.htmlSummary, 700);
      if (c.text) line += '\n   可见文本: ' + vizPhiClamp(c.text, 200);
      if (c.rect) line += '\n   位置（iframe 视口）: x=' + Math.round(Number(c.rect.x) || 0)
        + ', y=' + Math.round(Number(c.rect.y) || 0)
        + ', w=' + Math.round(Number(c.rect.w) || 0)
        + ', h=' + Math.round(Number(c.rect.h) || 0);
      if (c.alive === false) line += '\n   注意: 该元素已不在当前页面上';
      lines.push(line);
    });
    lines.push('定位以选择器与 HTML 摘要为准；位置只作参考，不要猜位置。');
    parts.push(lines.join('\n'));
  }
  const errList = Array.isArray(errors) ? errors.slice(-8) : [];
  if (errList.length) {
    const lines = ['【页面运行错误】'];
    errList.forEach((err, i) => {
      if (!err) return;
      let line = (i + 1) + '. ' + vizPhiClamp(err.message, 500);
      if (err.stack) line += '\n   堆栈: ' + vizPhiClamp(err.stack, 800);
      lines.push(line);
    });
    lines.push('先修掉这些错误，再落实下面的修改要求；不要只把报错吞掉。');
    parts.push(lines.join('\n'));
  }
  const shotsSection = vizPhiShotsSection(shots);
  if (shotsSection) parts.push(shotsSection);
  parts.push('【修改要求】\n' + String(instruction || '').trim());
  parts.push('返回要求：先用 1 句话（不超过 60 字）概括改了什么，再输出一个或多个精确补丁块，格式严格如下：\n'
    + '<<<<<<< SEARCH\n（从上面源码里原样复制的唯一片段，包含足够上下文行以保证全局唯一）\n=======\n（替换后的新代码）\n>>>>>>> REPLACE\n'
    + '不要输出整页 HTML，不要用省略号，不要改写未涉及的缩进与空白。');
  return parts.join('\n\n');
}

// 改图上下文（纯函数，冒烟直测）：完整源码（可编辑视图）+ 元素标签 + 运行错误 + 截图 + 修改要求。
// 2026-12-18：不再复用答疑压缩，改用 vizPhiPrepareEditableHtml 抽离内联大资源并保留 script/pre 原始空白。
function vizPhiBuildFixContext(html, chips, instruction, errors, shots, editableObj) {
  const parts = [];
  const prep = (editableObj && typeof editableObj.view === 'string')
    ? editableObj
    : vizPhiPrepareEditableHtml(html);
  let source = prep.view;
  let truncated = false;
  if (source.length > VIZ_PHI_MAX_FIX_HTML) {
    source = source.slice(0, VIZ_PHI_MAX_FIX_HTML);
    truncated = true;
  }
  parts.push('【当前交互可视化源码（必须整体返回修改后的完整页面）】');
  parts.push('```html\n' + source + '\n```');
  if (prep.tokens && prep.tokens.length) {
    parts.push('注意：源码中的 ' + prep.prefix + '*__ 是内联资源占位符，除非用户明确要求删除对应图片/资源，否则必须原样保留、不得改写。');
  }
  if (truncated) parts.push('（源码过长，已截断到 ' + VIZ_PHI_MAX_FIX_HTML + ' 字符；请在返回时保留未展示部分，不要删改看不到的代码。）');
  const list = Array.isArray(chips) ? chips : [];
  if (list.length) {
    const lines = ['【用户在图上选中的元素】'];
    list.forEach((c, i) => {
      if (!c) return;
      let line = (i + 1) + '. 选择器: ' + vizPhiClamp(c.selector, 500);
      if (c.htmlSummary) line += '\n   HTML 摘要: ' + vizPhiClamp(c.htmlSummary, 700);
      if (c.text) line += '\n   可见文本: ' + vizPhiClamp(c.text, 200);
      if (c.rect) line += '\n   位置（iframe 视口）: x=' + Math.round(Number(c.rect.x) || 0)
        + ', y=' + Math.round(Number(c.rect.y) || 0)
        + ', w=' + Math.round(Number(c.rect.w) || 0)
        + ', h=' + Math.round(Number(c.rect.h) || 0);
      if (c.alive === false) line += '\n   注意: 该元素已不在当前页面上';
      lines.push(line);
    });
    lines.push('定位以选择器与 HTML 摘要为准；位置只作参考，不要猜位置。');
    parts.push(lines.join('\n'));
  }
  const errList = Array.isArray(errors) ? errors.slice(-8) : [];
  if (errList.length) {
    const lines = ['【页面运行错误】'];
    errList.forEach((err, i) => {
      if (!err) return;
      let line = (i + 1) + '. ' + vizPhiClamp(err.message, 500);
      if (err.stack) line += '\n   堆栈: ' + vizPhiClamp(err.stack, 800);
      lines.push(line);
    });
    lines.push('先修掉这些错误，再落实下面的修改要求；不要只把报错吞掉。');
    parts.push(lines.join('\n'));
  }
  const shotsSection = vizPhiShotsSection(shots);
  if (shotsSection) parts.push(shotsSection);
  parts.push('【修改要求】\n' + String(instruction || '').trim());
  parts.push('返回要求：只输出一个 ```html 代码块，内含从 <!DOCTYPE html> 到 </html> 的完整页面；'
    + '只改与要求相关的部分，其余结构与脚本原样保留；不要输出解释、diff 或省略号。');
  return parts.join('\n\n');
}

// 把模型回复变成一份完整页面（先走项目已有的完整 HTML 抽取器，再退回本文件兜底）。
function vizPhiExtractFixedHtml(reply) {
  const text = String(reply || '');
  let html = '';
  try {
    if (typeof extractHtmlFromModelReply === 'function') html = extractHtmlFromModelReply(text);
  } catch (e) { html = ''; }
  if (!html) html = vizPhiExtractHtmlBlock(text);
  return String(html || '').trim();
}

// 把消息 content 里与 fromHtml 对应的「完整 ```html 围栏」替换成新页面；找不到返回 ''。
// 2026-12-18：支持第 3 参 fromHtml 精确匹配；未传 fromHtml 保持旧 2 参兼容；
// 传了 fromHtml 但精确匹配失败时：仅 1 个完整块仍允许替换，多个块则拒绝（返回 ''）避免写错位置。
function vizPhiReplaceHtmlBlock(content, html, fromHtml) {
  const source = String(content || '');
  const next = String(html || '').trim().replace(/```/g, '`\u200b``');
  if (!source || !next) return '';
  const re = /```html\s*([\s\S]*?)```/gi;
  const blocks = [];
  let match;
  while ((match = re.exec(source)) !== null) {
    const inner = String(match[1] || '').trim();
    const complete = (typeof _looksLikeCompleteHtml === 'function')
      ? _looksLikeCompleteHtml(inner)
      : (inner.length >= 100 && /<\/html>|<\/body>/i.test(inner));
    if (!complete) continue;
    blocks.push({ start: match.index, end: match.index + match[0].length, inner });
  }
  if (!blocks.length) return '';
  let picked = null;
  if (typeof fromHtml === 'string' && fromHtml.trim()) {
    const want = _vizPhiNormLf(vizPhiStripBridges(fromHtml)).trim();
    for (let i = 0; i < blocks.length; i++) {
      const cand = _vizPhiNormLf(vizPhiStripBridges(blocks[i].inner)).trim();
      if (cand === want) { picked = blocks[i]; break; }
    }
    if (!picked) {
      if (blocks.length === 1) picked = blocks[0];
      else return '';
    }
  } else {
    picked = blocks[0];
  }
  return source.slice(0, picked.start) + '```html\n' + next + '\n```' + source.slice(picked.end);
}

// 从成品 HTML（含桥）里取出四座桥脚本；预览页重渲染时要重新注入，否则新页面
// 失去握手/点选/公式桥。主包有常量就直接拼常量，轻量预览包按启动标记整段抽。
function vizPhiBridgeScriptsFrom(html) {
  try {
    if (typeof _VIZ_MATH_BRIDGE === 'string' && typeof _VIZ_PHI_BRIDGE === 'string') {
      return (_VIZ_MATH_BRIDGE || '') + (_VIZ_THEME_BRIDGE || '') + (_VIZ_CHECK_BRIDGE || '') + _VIZ_PHI_BRIDGE
        + ((typeof _VIZ_SELECTION_BRIDGE === 'string') ? _VIZ_SELECTION_BRIDGE : '');
    }
  } catch (e) { /* 常量缺席走标记抽取 */ }
  const re = /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?(?:__pmViz(?:Math|Check|Phi)Booted|__pmVizSelectionBooted|phymathia-theme-native)(?:(?!<\/script>)[\s\S])*?<\/script>/gi;
  const source = String(html || '');
  const out = [];
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[0]);
  return out.join('\n');
}

function vizPhiAttachBridges(html, bridges) {
  const source = String(html || '');
  const add = String(bridges || '');
  if (!source || !add) return source;
  if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, () => add + '</head>');
  if (/<\/body>/i.test(source)) return source.replace(/<\/body>/i, () => add + '</body>');
  return source + add;
}

// 写回失败的人话（纯函数，冒烟直测）。
function vizPhiWriteBackErrorText(reason) {
  const map = {
    'no-owner': '找不到这张卡对应的回答消息，无法写回。',
    'no-message': '主页面里找不到这条回答（可能已切换或清空画布），改动没有保存。',
    'no-block': '这条回答里没有可替换的完整 HTML 代码块（可能来自节点手动改动），改动没有保存。',
    'no-spec-block': '这条回答里找不到对应的 <viz-spec> 内容单（可能来自节点手动改动），改动没有保存。',
    'spec-invalid': '模型返回的内容单不合法，这次没有写回；可以再试一次或改回整页改图。',
    'no-opener': '主页面已关闭，改动只在当前预览页；请回主页面再改。',
    'writeback-timeout': '主页面写回超时（可能已切换或无响应），改动没有保存。',
    'multi-block': '这条回答里有多个 HTML 代码块且无法精确定位当前图，为避免写错位置已中止。',
    'writeback-failed': '写回失败，页面没有变化。',
  };
  return map[String(reason || '')] || '写回失败，页面没有变化。';
}

// 写回主页面：按归属消息时间戳找到原文 → 换掉完整 html 围栏 → 保存会话 → 重渲染。
// 重渲染后同一槽位复用同一 vizId（render.js 的 _vizSlotKeys），面板消息/标签/撤销栈不断。
async function vizPhiWriteBackToMessage(timestamp, newHtml, fromHtml) {
  const ts = String(timestamp || '');
  if (!ts) return { ok: false, reason: 'no-owner' };
  let history = null;
  try {
    history = (typeof _getChatHistory === 'function') ? _getChatHistory()
      : ((typeof chatHistory !== 'undefined' && Array.isArray(chatHistory)) ? chatHistory : null);
  } catch (e) { history = null; }
  if (!Array.isArray(history)) return { ok: false, reason: 'no-message' };
  const message = history.find((item) => item && String(item.timestamp || '') === ts);
  if (!message) return { ok: false, reason: 'no-message' };
  const nextContent = vizPhiReplaceHtmlBlock(message.content || '', newHtml, fromHtml);
  if (!nextContent) {
    const hasAny = !!vizPhiReplaceHtmlBlock(message.content || '', newHtml);
    return { ok: false, reason: hasAny ? 'multi-block' : 'no-block' };
  }
  if (typeof window === 'undefined' || typeof (/** @type {any} */ (window)).updateChatHistoryMessage !== 'function') {
    return { ok: false, reason: 'no-message' };
  }
  const updated = (/** @type {any} */ (window)).updateChatHistoryMessage(ts, (item) => Object.assign({}, item, { content: nextContent }));
  if (!updated) return { ok: false, reason: 'no-message' };
  // 落盘失败不挡预览：内容已在内存 chatHistory 里，下次保存还会再写。
  try { if (typeof saveCurrentSession === 'function') await saveCurrentSession(); } catch (e) { /* 见上 */ }
  try {
    if (typeof renderCurrentChat === 'function') await renderCurrentChat();
    else if (typeof window.renderGraphCanvas === 'function') window.renderGraphCanvas();
  } catch (e) { /* 渲染失败下次刷新也能看到写回 */ }
  return { ok: true, target: 'session' };
}

// 统一写回入口：预览页有自己的宿主（(/** @type {any} */ (window)).vizPhiWriteBack），主应用写归属消息。
async function vizPhiApplyHtml(st, newHtml, fromHtml) {
  if (!st || !newHtml) return { ok: false, reason: 'writeback-failed' };
  if (typeof window !== 'undefined' && typeof (/** @type {any} */ (window)).vizPhiWriteBack === 'function') {
    try {
      const res = await (/** @type {any} */ (window)).vizPhiWriteBack(st.vizId, String(newHtml), typeof fromHtml === 'string' ? fromHtml : '');
      if (res && typeof res === 'object') return res;
      return res === false ? { ok: false, reason: 'writeback-failed' } : { ok: true, target: 'preview' };
    } catch (e) {
      return { ok: false, reason: 'writeback-failed' };
    }
  }
  let owner = null;
  try { owner = (typeof _vizOwner !== 'undefined' && _vizOwner) ? _vizOwner[st.vizId] : null; } catch (e) { owner = null; }
  if (!owner || !owner.timestamp) return { ok: false, reason: 'no-owner' };
  return vizPhiWriteBackToMessage(owner.timestamp, String(newHtml), fromHtml);
}

// 新标签页把改好的 HTML postMessage 回主页面（第 3 期跨窗口写回）。
// 预览页自己也载 viz-phi.js，但它定义了 (/** @type {any} */ (window)).vizPhiWriteBack，不当接收端。
async function _vizPhiOnExternalWriteBack(ev) {
  const d = ev && ev.data;
  if (!d) return;
  const isSpec = d.type === 'phymathia-viz-phi-writeback-spec';
  if (!isSpec && d.type !== 'phymathia-viz-phi-writeback') return;
  if (typeof window !== 'undefined' &&
      (typeof (/** @type {any} */ (window)).vizPhiWriteBack === 'function' || typeof (/** @type {any} */ (window)).vizPhiWriteBackSpec === 'function')) return;
  try {
    // 严格同源 + 已知预览窗口校验：拒绝沙箱 iframe（origin === 'null'）与非本页打开的预览窗
    if (!ev.origin || ev.origin === 'null' || ev.origin !== location.origin) return;
    if (!ev.source || ev.source === window) return;
    if (typeof _vizPreviewWin === 'undefined' || !_vizPreviewWin || _vizPreviewWin.closed || ev.source !== _vizPreviewWin) return;
  } catch (e) { return; }
  let res = null;
  if (isSpec) {
    if (!d.toSpec || typeof d.toSpec !== 'object' || JSON.stringify(d.toSpec).length > VIZ_PHI_MAX_SPEC) return;
    res = await vizPhiWriteBackSpecToMessage(d.timestamp, d.fromSpec, d.toSpec, '');
  } else {
    const html = String(d.html || '');
    if (!html || html.length > 400000) return;
    res = await vizPhiWriteBackToMessage(d.timestamp, html, typeof d.fromHtml === 'string' ? d.fromHtml : '');
  }
  try {
    if (ev.source && typeof ev.source.postMessage === 'function') {
      ev.source.postMessage({
        type: isSpec ? 'phymathia-viz-phi-writeback-spec-ack' : 'phymathia-viz-phi-writeback-ack',
        ok: !!(res && res.ok),
        reason: (res && res.reason) ? String(res.reason) : '',
        reqId: d.reqId ? String(d.reqId) : '',
        timestamp: d.timestamp
      }, location.origin);
    }
  } catch (e) { /* 预览页已关：写回成功就够 */ }
  if (res && res.ok && typeof showToast === 'function') {
    showToast(isSpec ? '已在主页面写回内容单修改' : '已在主页面写回可视化修改');
  }
}

function _vizPhiChipFromRaw(raw, vizId) {
  if (!raw || !raw.selector) return null;
  const rect = raw.rect || {};
  return {
    id: 'el_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    vizId: String(vizId || ''),
    selector: vizPhiClamp(raw.selector, 1000),
    htmlSummary: vizPhiClamp(raw.htmlSummary, 700),
    text: vizPhiClamp(raw.text, 200),
    tagName: vizPhiClamp(raw.tagName, 40),
    attrs: {
      id: vizPhiClamp((raw.attrs && raw.attrs.id) || '', 200),
      class: vizPhiClamp((raw.attrs && raw.attrs.class) || '', 400),
    },
    rect: {
      x: Math.round(Number(rect.x) || 0),
      y: Math.round(Number(rect.y) || 0),
      w: Math.round(Number(rect.w) || 0),
      h: Math.round(Number(rect.h) || 0),
    },
    path: vizPhiClamp(raw.path, 1000),
    pageTitle: vizPhiClamp(raw.pageTitle, 200),
    pageUrl: (typeof location !== 'undefined' ? String(location.href || '') : ''),
    pickedAt: Number(raw.pickedAt) || Date.now(),
    alive: true,
  };
}

