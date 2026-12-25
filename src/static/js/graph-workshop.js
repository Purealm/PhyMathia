// ---- 右栏：试跑台（真材料、真模型、真输出）----
function _rwInputPorts(recipe) {
  const inputs = (recipe.ports && recipe.ports.inputs) || [];
  return Array.isArray(inputs) ? inputs : [];
}

function _rwMaterialsKeys(recipe) {
  const inputs = _rwInputPorts(recipe);
  if (!inputs.length) return ['general'];
  return inputs.map(function (port, index) { return 'in-' + index; });
}

function _rwTrialCandidates() {
  let list = [];
  try {
    list = JSON.parse(localStorage.getItem('phymathia_user_models') || '[]');
  } catch (e) { list = []; }
  return Array.isArray(list) ? list.filter(function (item) { return item && item.model; }) : [];
}

function _rwTrialModel() {
  const state = recipeWorkshop;
  if (state && state.trialModelId) {
    if (typeof getModelById === 'function') {
      const picked = getModelById(state.trialModelId);
      if (picked) return picked;
    }
  }
  try {
    if (typeof getActiveModelForRole === 'function') return getActiveModelForRole('agent') || null;
  } catch (e) { /* 槽位未初始化 */ }
  return null;
}

function rwTrialModelChanged(value) {
  if (!recipeWorkshop) return;
  recipeWorkshop.trialModelId = String(value || '');
  _rwRenderRun();
}

function rwMaterialChanged(key, value) {
  if (!recipeWorkshop) return;
  recipeWorkshop.materials[String(key)] = String(value || '');
  _rwSaveDraftSoon();
}

// 试跑用与画布真生成同一条通道：提示词走 _recipeWorkflowPrompt、材料走
// workflow_context（不是另外拼一份），否则「试跑骗人」比没有更糟（计划 3.5 风险条）。
function _rwBuildWorkflowContext(recipe) {
  const state = recipeWorkshop || {};
  const inputs = _rwInputPorts(recipe);
  const upstream = [];
  if (inputs.length) {
    const typeLabels = (typeof RECIPE_PORT_TYPE_LABELS !== 'undefined') ? RECIPE_PORT_TYPE_LABELS : {};
    inputs.forEach(function (port, index) {
      const text = String((state.materials || {})['in-' + index] || '').trim();
      if (!text) return;
      upstream.push({
        label: String(port.label || ('输入' + (index + 1))),
        content: text,
        input_port: String(port.label || ''),
        input_type: typeLabels[port.type] || '',
      });
    });
  } else {
    const text = String((state.materials || {}).general || '').trim();
    if (text) upstream.push({ label: '材料', content: text });
  }
  return {
    target: { kind: _rwNodeKind(recipe), module: '', label: String(recipe.name || '配方') },
    question: upstream.length ? String(upstream[0].content || '') : '',
    mode: 'module',
    requirements: '',
    upstream: upstream,
  };
}

function _rwPseudoNode(recipe) {
  return {
    id: 'workshop-preview',
    kind: _rwNodeKind(recipe),
    moduleKey: '',
    manual: false,
    // recipeId 必须有值：_nodeRecipeSnapshot 用它判「这是配方节点」，空串会让
    // 动态出口预览静默退回静态出口（2026-10-20 冒烟抓到的坑）。
    recipeId: String(recipe.id || 'workshop-preview'),
    recipe: (typeof recipeEmbedSnapshot === 'function' ? recipeEmbedSnapshot(recipe) : null) || recipe,
    title: String(recipe.name || ''),
    summary: '',
    formulas: [],
    content: '',
    requirements: '',
    analysis: '',
    timestamp: 0,
    messageIndex: -1,
  };
}

function _rwComputeOutputPorts(recipe, content) {
  const staticPorts = (recipe.ports && recipe.ports.static) || [];
  if (typeof _recipeDynamicPorts === 'function') {
    const node = _rwPseudoNode(recipe);
    node.content = String(content || '');
    const dynamic = _recipeDynamicPorts(node, String(content || '')) || [];
    if (dynamic.length) {
      return dynamic.map(function (port) { return { label: String(port.label || ''), type: port.type || '', dynamic: true }; });
    }
  }
  return staticPorts.map(function (port) { return { label: String(port.label || ''), type: port.type || '', dynamic: false }; });
}

function _rwOutputHtml() {
  const state = recipeWorkshop;
  if (!state) return '';
  if (state.runError) {
    return '<div class="rw-out-error">' + _rwEsc(state.runError) + '</div>';
  }
  if (state.running) {
    return '<div class="rw-out-live"><div class="rw-out-live-head">生成中…</div>'
      + '<div class="rw-out-raw">' + _rwEsc(state.output || '（等着第一段字）') + '</div></div>';
  }
  if (!state.output) {
    // 跑完但一个字没吐（T409）：占位还占着，可体检已经判了「太短」——
    // 体检条要照挂，别让判决和画面各说各话
    return '<div class="rw-out-empty">跑出来的正文会显示在这里——那就是这个节点将来在画布上的样子。</div>'
      + (state.judge ? _rwJudgeHtml() : '');
  }
  const ports = (state.outputPorts || []).map(function (port) {
    return '<span class="rw-chip rw-chip-out">出口：' + _rwEsc(port.label) + (port.dynamic ? '<em>自动</em>' : '') + '</span>';
  }).join('');
  const body = (typeof renderMarkdown === 'function')
    ? renderMarkdown(String(state.output || ''), {})
    : '<pre>' + _rwEsc(state.output) + '</pre>';
  return '<div class="rw-out-body">' + body + '</div>'
    + (ports ? '<div class="rw-out-ports">' + ports + '</div>' : '')
    + _rwJudgeHtml()
    + '<div class="rw-quickfix"><span class="rw-quickfix-title">哪里不对？</span>'
    + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwQuickFix(\'vague\')">太空泛</button>'
    + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwQuickFix(\'steps\')">没分步骤</button>'
    + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwQuickFix(\'formula\')">公式没渲染</button>'
    + '</div>';
}

function _rwRenderMaterials() {
  const box = document.getElementById('rwMaterials');
  if (!box) return;
  const recipe = _rwCurrentRecipe();
  const inputs = _rwInputPorts(recipe);
  const state = recipeWorkshop || {};
  const materials = state.materials || {};
  const keys = _rwMaterialsKeys(recipe);
  box.innerHTML = keys.map(function (key, index) {
    const label = inputs.length ? String(inputs[index].label || ('输入' + (index + 1))) : '材料';
    const value = String(materials[key] || '');
    const typeLabel = inputs.length && inputs[index] && inputs[index].type && (typeof RECIPE_PORT_TYPE_LABELS !== 'undefined')
      ? (RECIPE_PORT_TYPE_LABELS[inputs[index].type] || '') : '';
    return '<div class="rw-material">'
      + '<div class="rw-material-head"><span>' + _rwEsc(label) + '</span>'
      + (typeLabel ? '<em>' + _rwEsc(typeLabel) + '</em>' : '')
      + '</div>'
      + '<textarea rows="4" class="rw-textarea" oninput="rwMaterialChanged(\'' + key + '\',this.value)"'
      + ' placeholder="' + (inputs.length ? ('贴一段' + _rwEsc(label) + '进来') : '贴一道题进来') + '">' + _rwEsc(value) + '</textarea>'
      + '</div>';
  }).join('');
}

// 把输出区画进 DOM：renderMarkdown 吐出的是 <span class="math-raw">，必须再调
// renderMath 才会变成 KaTeX（2026-10-20 真机：不调就是一行带反斜杠的裸 TeX）。
function _rwPaintOutput() {
  const box = document.getElementById('rwOutput');
  if (!box || !recipeWorkshop) return;
  box.innerHTML = _rwOutputHtml();
  if (recipeWorkshop.running) return;   // 流式中是纯文本，没必要每帧排版
  if (typeof renderMath === 'function') { try { renderMath(box); } catch (e) { /* 渲染失败不挡跑 */ } }
  if (typeof renderMermaidInElement === 'function') { try { renderMermaidInElement(box); } catch (e) {} }
}

function _rwRenderRun() {
  if (!recipeWorkshop) return;
  _rwRenderMaterials();
  const actions = document.getElementById('rwRunActions');
  const hint = document.getElementById('rwRunHint');
  const model = _rwTrialModel();
  const candidates = _rwTrialCandidates();
  if (hint) hint.textContent = model ? ('模型：' + String(model.model || '')) : '还没配模型';
  if (actions) {
    const options = '<option value="">跟主模型一样</option>' + candidates.map(function (item) {
      const id = String(item.id || '');
      const label = String(item.name || item.model || id);
      return '<option value="' + _rwEsc(id) + '"' + (id === String(recipeWorkshop.trialModelId || '') ? ' selected' : '') + '>' + _rwEsc(label) + '</option>';
    }).join('');
    actions.innerHTML = '<div class="rw-run-row">'
      + '<button type="button" class="rw-btn rw-btn-primary" id="rwRunBtn" onclick="rwRunTrial()"'
      + (recipeWorkshop.running || recipeWorkshop.autotuning || recipeWorkshop.agentBusy || !model ? ' disabled' : '') + '>'
      + (recipeWorkshop.running ? '生成中…' : ((recipeWorkshop.runs || []).length ? '再跑一次' : '跑一次')) + '</button>'
      + '<select class="rw-select" onchange="rwTrialModelChanged(this.value)" title="试跑用哪个模型">' + options + '</select>'
      + '</div>'
      + '<div class="rw-run-row rw-run-tune">'
      + '<button type="button" class="rw-btn" onclick="rwAutoTune()" title="跑一次看体检结果，只改有问题的地方，再跑一次验证"'
      + (recipeWorkshop.running || recipeWorkshop.autotuning || recipeWorkshop.agentBusy || !model ? ' disabled' : '') + '>'
      + (recipeWorkshop.autotuning ? '正在调…' : '帮我调好') + '</button>'
      + '<span class="rw-run-note">跑一次 → 看体检 → 只改有问题的地方 → 再跑验证</span>'
      + '</div>'
      + (model ? '' : '<div class="rw-out-error">先到「模型配置」里选一个主模型，这里才能真正跑。</div>');
  }
  _rwPaintOutput();
  _rwRenderSaveBar();
}

let recipeWorkshopOutputTimer = null;
function _rwScheduleOutputRender() {
  if (recipeWorkshopOutputTimer) return;
  recipeWorkshopOutputTimer = setTimeout(function () {
    recipeWorkshopOutputTimer = null;
    _rwPaintOutput();
  }, 120);
}

// 单次试跑：流式收进草稿状态，返回 { ok, output, error } 给调用方判断。
// 手动按钮与「帮我调好」共用这一支——两条路跑出来的东西必须一模一样。
async function _rwRunTrialOnce(internal) {
  const state = recipeWorkshop;
  if (!state) return { ok: false, error: '工坊没开' };
  if (state.running) return { ok: false, error: '正在跑，先等这一次结束' };
  // 自动调优等补丁的空窗里 running=false，手动「跑一次」此时插队会跟验证跑互相踩
  // 同一份输出状态（T409）——调优链自己传 internal=true 放行，单链不变。
  // C1 起 Φ 自助调优（agentBusy）与「帮我调好」共守这道闸，同一份输出状态不并发。
  if ((state.autotuning || state.agentBusy) && !internal) return { ok: false, error: '正在帮我调，先等这一轮结束' };
  const recipe = _rwNormalized() || _rwCurrentRecipe();
  const model = _rwTrialModel();
  if (!model) {
    state.runError = '先到「模型配置」里选一个主模型';
    _rwRenderRun();
    return { ok: false, error: state.runError };
  }
  const wf = _rwBuildWorkflowContext(recipe);
  if (!wf.upstream.length) {
    state.runError = '先贴一点材料——什么都不给，试跑看不出这个节点的真实水平。';
    _rwRenderRun();
    return { ok: false, error: state.runError };
  }
  _rwEnsurePrompt();     // 试跑与入册用同一份提示词，别让「能跑」和「能存」两套
  if (typeof proxyChatWithModel !== 'function') {
    state.runError = '生成通道不可用（页面还没准备好），刷新一次再试。';
    _rwRenderRun();
    return { ok: false, error: state.runError };
  }
  const seq = ++recipeWorkshopRunSeq;
  state.running = true;
  state.runError = '';
  state.output = '';
  state.outputPorts = [];
  state.judge = null;
  state.lastPrompt = (typeof _recipeWorkflowPrompt === 'function')
    ? _recipeWorkflowPrompt(_rwPseudoNode(recipe), recipe, wf, String(recipe.name || '配方'))
    : String((recipe.generate || {}).prompt || '');
  const startedAt = Date.now();
  _rwRenderRun();
  try {
    const resp = await proxyChatWithModel(model, {
      prompt: state.lastPrompt,
      level: _rwLevel(),
      // 讲解方式两轴（T613）：配方工坊试跑也走 prompt 格式，只带 level 会让
      // 试跑回答忽略用户选定的风格与自定义偏好。
      style: (typeof getCurrentStyleValue === 'function' ? getCurrentStyleValue() : ''),
      custom_style: (typeof getCurrentCustomStyleValue === 'function' ? getCurrentCustomStyleValue() : ''),
      session_id: _rwSessionId(),
      stream: true,
      session_bucket: 'phymathia-workshop',
      parent_id: '',
      source_module: '',
      branch_type: 'blank',
      branch_id: '',
      branch_label: String(recipe.name || '配方'),
      graph_path: [],
      workflow_context: wf,
    });
    if (!resp || !resp.ok) {
      const detail = resp && typeof resp.text === 'function' ? String(await resp.text()).slice(0, 160) : '';
      throw new Error('HTTP ' + (resp && resp.status) + (detail ? '：' + detail : ''));
    }
    if (!resp.body || typeof _sseContentFrames !== 'function') {
      throw new Error('这条响应不是流式的，拿不到输出');
    }
    let acc = '';
    for await (const piece of _sseContentFrames(resp)) {
      if (!recipeWorkshop || recipeWorkshopRunSeq !== seq) return { ok: false, error: '已取消' };
      acc += piece;
      state.output = acc;
      _rwScheduleOutputRender();
    }
    if (!recipeWorkshop || recipeWorkshopRunSeq !== seq) return { ok: false, error: '已取消' };
    state.output = acc;
    state.outputPorts = _rwComputeOutputPorts(recipe, acc);
    const run = {
      at: Date.now(),
      recipeId: String(recipe.id || ''),   // 一句话档软闸据此认「这份配方试跑过」
      model: String(model.model || ''),
      ms: Date.now() - startedAt,
      chars: acc.length,
      materials: JSON.parse(JSON.stringify(state.materials || {})),
    };
    state.runs.push(run);
    if (state.runs.length > 8) state.runs = state.runs.slice(-8);
    state.lastRun = run;
    // 体检不花模型调用：试跑一结束就知道「哪里不对」，自动调优据此决定改什么
    state.judge = _rwJudgeOutput(acc, recipe);
    _rwSaveDraftNow();
    return { ok: true, output: acc };
  } catch (err) {
    if (!recipeWorkshop || recipeWorkshopRunSeq !== seq) return { ok: false, error: '已取消' };
    state.runError = '试跑失败：' + String((err && err.message) || err).slice(0, 200);
    return { ok: false, error: state.runError };
  } finally {
    if (recipeWorkshop && recipeWorkshopRunSeq === seq) {
      state.running = false;
      _rwRenderRun();
      _rwRenderSteps();
    }
  }
}

async function rwRunTrial() {
  await _rwRunTrialOnce();
}

const RECIPE_WORKSHOP_QUICK_FIXES = {
  vague: '输出太空泛：每一步都要给出依据（定理或公式）与具体代入，不要只给结论。',
  steps: '没分步骤：正文拆成「第一步 / 第二步…」，每步单独成段，段首标出这一步在干什么。',
  formula: '公式没渲染：所有数学式一律用 $...$（行内）或 $$...$$（独立）包起来，不要用纯文本写公式。',
};

function rwQuickFix(key) {
  if (!recipeWorkshop) return;
  const line = RECIPE_WORKSHOP_QUICK_FIXES[String(key || '')];
  if (!line) return;
  const g = recipeWorkshop.recipe.generate = recipeWorkshop.recipe.generate || {};
  const current = String(g.prompt || '').trim();
  if (current.indexOf(line) >= 0) {
    if (typeof toastMsg === 'function') toastMsg('这条要求已经在生成要求里了');
    return;
  }
  g.prompt = (current ? current + '\n' : '') + line;
  _rwTouch({ structural: true });
  _rwPushChat('phi', '生成要求里补了一条：' + line + ' 点「再跑一次」看效果。');
  _rwRenderChat();
}

// 体检（2026-10-25）：不花模型调用，纯结构判定——试跑一结束就知道哪里不对。
// 只认能从正文里数出来的东西：步骤、公式是否被 $ 包住、长度、是否复述输入、动态出口。
// 宁可漏判也不误判：三处以上裸 LaTeX 才算「没包」。
// 同日修 T404/T405：步骤正则容行首 markdown 装饰；动态出口判定问解析器、不数兜底出口。
const RECIPE_WORKSHOP_JUDGE_MIN_CHARS = 120;

function _rwJudgeOutput(text, recipe) {
  const state = recipeWorkshop || {};
  const raw = String(text || '');
  const contentKind = String((recipe && recipe.content_kind) || 'markdown');
  const isCodeVisual = contentKind === 'mermaid' || contentKind === 'html_iframe';
  const body = raw.replace(/```[\s\S]*?```/g, '');   // 代码块里的编号不算正文步骤
  const flat = raw.replace(/\s+/g, '');
  const chars = flat.length;
  // 行首可叠 markdown 装饰（#标题/列表符/加粗），编号含全角括号与「步骤X」——这批写法冒烟钉死
  const steps = (body.match(/(^|\n)[ \t]*(?:#{1,6}[ \t]*|[-*+•>]+[ \t]*)*(?:第[ \t]*[一二三四五六七八九十百\d]+[ \t]*步|步骤[ \t]*[一二三四五六七八九十百\d]+|[（(]?\d+[）).、．])/g) || []).length;
  const tex = (body.match(/\$\$[\s\S]+?\$\$|\$[^$\n]{1,160}\$/g) || []).length;
  // 先剥掉已正确包裹的公式段再数裸 LaTeX，避免「正文里夹了 1 个正常公式就漏掉其余 10 处裸公式」
  const outsideMath = body
    .replace(/\$\$[\s\S]+?\$\$/g, ' ')
    .replace(/\$[^$\n]{1,160}\$/g, ' ')
    .replace(/\\\[[\s\S]+?\\\]/g, ' ')
    .replace(/\\\([\s\S]+?\\\)/g, ' ');
  const bareTex = (outsideMath.match(/\\[a-zA-Z]{2,}/g) || []).length;
  const staticPorts = (recipe && recipe.ports && recipe.ports.static) || [];
  const ports = (state.outputPorts || []).length;
  // 动态出口的真实开关是 parser 键（rwToggleDynamic 只产 parser/fallback/each，没有 enabled）；
  // 解析成败要直接问解析器——兜底会塞占位出口，数 outputPorts 永远看不出「没解析出来」。
  const dyn = recipe && recipe.ports && recipe.ports.dynamic;
  const dynamicOn = !!(dyn && dyn.parser);
  const dynamicParsed = (dynamicOn && typeof _recipeParseNumberedList === 'function')
    ? _recipeParseNumberedList(raw, dyn.parser).length : -1;
  const materials = Object.keys(state.materials || {})
    .map(function (key) { return String((state.materials || {})[key] || '').replace(/\s+/g, ''); })
    .filter(Boolean);
  const echoLen = materials.length ? Math.min(30, materials[0].length) : 0;
  const echo = echoLen >= 20 && flat.slice(0, echoLen) === materials[0].slice(0, echoLen);
  const flags = [];
  const minChars = isCodeVisual ? 60 : RECIPE_WORKSHOP_JUDGE_MIN_CHARS;
  if (chars < minChars) {
    flags.push({ key: 'short', label: '太短', detail: '正文只有 ' + chars + ' 字，多半没展开' });
  }
  if (contentKind === 'mermaid' && !/```mermaid\s+[\s\S]+?```/i.test(raw)) {
    flags.push({ key: 'mermaid', label: '缺少图表代码', detail: '内容载体是 Mermaid 图解，但正文里没有找到 ```mermaid 代码块' });
  }
  if (contentKind === 'html_iframe' && !/```html\s+[\s\S]+?```/i.test(raw) && !/<(?:!doctype|html|div|svg|canvas|script|style)\b/i.test(raw)) {
    flags.push({ key: 'html', label: '缺少网页代码', detail: '内容载体是交互网页，但正文里没有找到 HTML 代码' });
  }
  if (!isCodeVisual && staticPorts.length >= 2 && steps === 0) {
    flags.push({ key: 'steps', label: '没分步骤', detail: '设置了 ' + staticPorts.length + ' 个出口，正文却没有步骤结构' });
  }
  if (!isCodeVisual && bareTex >= 3) {
    flags.push({ key: 'formula', label: '公式没包', detail: '有 ' + bareTex + ' 处裸 LaTeX，没用 $…$ 包起来' });
  }
  if (echo) {
    flags.push({ key: 'echo', label: '复述输入', detail: '正文开头和材料几乎一样' });
  }
  if (dynamicOn && dynamicParsed === 0) {
    flags.push({ key: 'ports', label: '出口没解析出来', detail: '声明了动态出口，正文里没有它能认的编号行（现在显示的是兜底出口）' });
  }
  return {
    flags: flags,
    metrics: { chars: chars, steps: steps, tex: tex, ports: ports, dynamicPorts: dynamicParsed },
    pass: flags.length === 0,
    at: Date.now(),
  };
}

function _rwJudgeSummary(judge) {
  const m = (judge && judge.metrics) || {};
  return '正文 ' + (m.chars || 0) + ' 字、' + (m.steps || 0) + ' 个步骤、' + (m.tex || 0) + ' 处公式、' + (m.ports || 0) + ' 个出口';
}

function _rwJudgeHtml() {
  const judge = recipeWorkshop && recipeWorkshop.judge;
  if (!judge) return '';
  const m = judge.metrics || {};
  const chips = judge.pass
    ? '<span class="rw-judge-chip is-ok">结构正常</span>'
    : (judge.flags || []).map(function (flag) {
        return '<span class="rw-judge-chip is-warn" title="' + _rwEsc(flag.detail) + '">' + _rwEsc(flag.label) + '</span>';
      }).join('');
  return '<div class="rw-judge">'
    + '<div class="rw-judge-head"><span class="rw-judge-title">体检</span>'
    + '<span class="rw-judge-metric">' + (m.chars || 0) + ' 字</span>'
    + '<span class="rw-judge-metric">' + (m.steps || 0) + ' 步</span>'
    + '<span class="rw-judge-metric">' + (m.tex || 0) + ' 公式</span>'
    + '<span class="rw-judge-metric">' + (m.ports || 0) + ' 出口</span></div>'
    + '<div class="rw-judge-chips">' + chips + '</div>'
    + '</div>';
}

// 把体检结果翻成一句模型能执行的修改要求：只说哪不对、只让它改必要的字段。
function _rwTuneInstruction(judge, output) {
  const lines = ['刚才试跑的输出体检没通过：'];
  ((judge && judge.flags) || []).forEach(function (flag) {
    lines.push('- ' + flag.label + '：' + flag.detail);
  });
  lines.push('输出节选：');
  lines.push(String(output || '').replace(/\s+/g, ' ').slice(0, 600));
  lines.push('请只改有问题的字段（优先「生成要求」），不要重写整份配方，也别动已经正确的部分。');
  return lines.join('\n');
}

// 「帮我调好」（2026-10-25）：跑一次 → 体检 → 只改有问题的 → 再跑验证。
// 模仿 DSH 创造模式的「先交付、看结果字段、在同一件东西上修」——不是让模型重写，
// 而是拿真输出当证据改一处。最多两次试跑＋一次补丁，约 2–3 次模型调用。
async function rwAutoTune() {
  const state = recipeWorkshop;
  if (!state || state.running || state.autotuning || state.agentBusy || recipeWorkshopBusy) return;
  if (!String((state.recipe && state.recipe.name) || '').trim()) {
    state.runError = '先给它起个名字，再让我调。';
    _rwRenderRun();
    return;
  }
  const model = _rwTrialModel();
  if (!model) {
    state.runError = '先到「模型配置」里选一个主模型';
    _rwRenderRun();
    return;
  }
  const wf = _rwBuildWorkflowContext(_rwNormalized() || _rwCurrentRecipe());
  if (!wf.upstream.length) {
    state.runError = '先贴一点材料——不喂材料，体检也看不出问题。';
    _rwRenderRun();
    return;
  }
  if (typeof confirm === 'function'
    && !confirm('会跑两次、改一次：先跑一次看体检结果，只改有问题的地方，再跑一次验证。大约 2–3 次模型调用，继续？')) return;
  state.autotuning = true;
  state.runError = '';
  _rwPushChat('phi', '我先跑一次，按体检结果决定改哪里。');
  _rwRenderChat();
  _rwRenderRun();
  try {
    let run = await _rwRunTrialOnce(true);
    if (!run.ok) {
      _rwPushChat('phi', '第一次就没跑通：' + String(run.error || '未知原因'), { kind: 'warn' });
      return;
    }
    let judge = state.judge;
    if (judge && judge.pass) {
      _rwPushChat('phi', '体检过了（' + _rwJudgeSummary(judge) + '），不用改。');
      return;
    }
    const labels = judge ? judge.flags.map(function (flag) { return flag.label; }).join('、') : '输出可能不合格';
    _rwPushChat('phi', '体检发现：' + labels + '。我只改这几处。');
    _rwRenderChat();
    const data = await _rwRequestDraft(_rwTuneInstruction(judge, state.output), { mode: 'patch' });
    if (!data) {
      _rwPushChat('phi', '这次没改成功，可以先手动改一下再跑。', { kind: 'warn' });
      return;
    }
    // 补丁一个字段都没动（T409）：配方原样，再跑一次结果也不会变——白烧一次模型
    if (!Array.isArray(data.changed) || !data.changed.length) {
      _rwPushChat('phi', '这轮一个字段都没改成，再跑也是原样——先手动改一下「生成要求」，或换个模型再点「帮我调好」。', { kind: 'warn' });
      return;
    }
    _rwPushChat('phi', '改完了，再跑一次验证。');
    _rwRenderChat();
    run = await _rwRunTrialOnce(true);
    if (!run.ok) {
      _rwPushChat('phi', '复跑没通过：' + String(run.error || '未知原因'), { kind: 'warn' });
      return;
    }
    judge = state.judge;
    if (judge && judge.pass) {
      _rwPushChat('phi', '这一版体检通过（' + _rwJudgeSummary(judge) + '）。');
    } else {
      const rest = judge ? judge.flags.map(function (flag) { return flag.label; }).join('、') : '仍不合格';
      _rwPushChat('phi', '还剩：' + rest + '。可以再点一次「帮我调好」，或者直接改对应字段。', { kind: 'warn' });
    }
  } finally {
    if (recipeWorkshop) {
      recipeWorkshop.autotuning = false;
      _rwRenderRun();
    }
  }
}


// AI 底座必须有主提示词（校验器硬规则）。工坊的承诺是「不写一行提示词」——所以
// 空着的时候按卡上已有的信息起一版：名字、它做什么、喂什么、吐什么。用户随时可以
// 在「高级」里改。这不是偷偷兜底：起完会在左栏说一声（计划 3.1「AI 做副驾」）。
function _rwSuggestPrompt(recipe) {
  const name = String(recipe.name || '这个节点').trim();
  const desc = String(recipe.desc || '').trim();
  const inputs = ((recipe.ports && recipe.ports.inputs) || []).map(function (port) { return String(port.label || ''); }).filter(Boolean);
  const outputs = ((recipe.ports && recipe.ports.static) || []).map(function (port) { return String(port.label || ''); }).filter(Boolean);
  const lines = [];
  lines.push('你在生成「' + name + '」的正文。' + (desc ? desc + '。' : ''));
  if (inputs.length) lines.push('材料：' + inputs.join('、') + '，来自上游连线。');
  lines.push('只输出这个节点的正文：不要开场白，不要复述输入，也不要解释你在做什么。');
  if (outputs.length) {
    lines.push('正文按「' + outputs.join(' / ') + '」的顺序分段，每段先给一句小标题，再写内容。');
  } else {
    lines.push('正文分 2~3 段，先给结论再给依据。');
  }
  lines.push('如出现公式，一律用 $...$（行内）或 $...$（独立）包起来。');
  return lines.join('\n');
}

function _rwEnsurePrompt() {
  if (!recipeWorkshop) return false;
  const recipe = recipeWorkshop.recipe;
  const baseKind = (recipe.base && recipe.base.kind) || 'module';
  if (_rwAiBaseKinds().indexOf(baseKind) < 0) return false;
  recipe.generate = recipe.generate || {};
  if (String(recipe.generate.prompt || '').trim()) return false;
  recipe.generate.prompt = _rwSuggestPrompt(recipe);
  recipeWorkshop.autoPrompt = true;
  _rwTouch({ structural: true });
  _rwPushChat('phi', '生成要求还空着，我先按卡上的信息起了一版（高级里能改），不满意直接说「再具体点」。');
  _rwRenderChat();
  return true;
}

// ---- 一句话创造（2026-10-22）----
// 两档共用同一份草稿、同一条 /api/harness/recipe/draft：第一次是「从零起草」，
// 之后是补丁（再说一句＝改，不会把已经配好的东西冲掉）。手动档是这台工作台的
// 逐项版；智能档只留「说一句 → 看结果 → 放到画布」。
function rwSetMode(mode) {
  if (!recipeWorkshop) return;
  const next = String(mode || '') === 'manual' ? 'manual' : 'smart';
  if (recipeWorkshop.mode === next) return;
  recipeWorkshop.mode = next;
  _rwSaveDraftSoon();
  _rwRenderAll();
  const target = next === 'manual'
    ? (String(_rwCurrentRecipe().name || '').trim() ? 'rwName' : 'rwChatInput')
    : 'rwSmartInput';
  const el = document.getElementById(target);
  if (el && typeof el.focus === 'function' && el.focus) el.focus();
}

// 预览卡收起：手动档字段很多，卡片收起后只留一行名字，字段区多出两百来像素
function rwToggleCard() {
  if (!recipeWorkshop) return;
  recipeWorkshop.cardCollapsed = !recipeWorkshop.cardCollapsed;
  _rwSaveDraftSoon();
  _rwRenderCard();
}

function rwSmartInputChanged(value) {
  if (!recipeWorkshop) return;
  recipeWorkshop.smartInstruction = String(value == null ? '' : value);
}

function rwSmartKey(event) {
  if (!event || event.key !== 'Enter' || event.shiftKey) return;
  event.preventDefault();
  rwSmartGenerate();
}

function rwSmartUseExample(key) {
  const item = RECIPE_WORKSHOP_EXAMPLES.filter(function (entry) { return entry.key === String(key); })[0];
  if (!item || !recipeWorkshop) return;
  if (item.sample_materials) {
    recipeWorkshop.lastSampleMaterials = item.sample_materials;
  }
  const input = document.getElementById('rwSmartInput');
  if (input) input.value = item.brief;
  recipeWorkshop.smartInstruction = item.brief;
  rwSmartGenerate();
}

function _rwSmartModelLabel() {
  const model = _rwModel();
  return model ? ('用 ' + String(model.model || '当前主模型') + ' 来配') : '还没配主模型——先去「模型设置」选一个';
}

// 只更新状态区，不重刷整块智能面板：输入框里正在打的字不能被重渲染吃掉
function _rwRenderSmart() {
  const state = recipeWorkshop;
  const mode = state ? (state.mode || 'smart') : 'smart';
  const shell = document.querySelector('.rw-shell');
  if (shell) shell.setAttribute('data-mode', mode);
  const buttons = document.querySelectorAll('.rw-mode-btn');
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i];
    const on = String(btn.getAttribute('data-rw-mode')) === mode;
    if (btn.classList) btn.classList.toggle('current', on);
    if (btn.setAttribute) btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  const hint = document.getElementById('rwSmartHint');
  if (hint) hint.textContent = _rwSmartModelLabel();
  const go = document.getElementById('rwSmartGo');
  if (go) {
    const busy = !!(state && (state.smartBusy || state.agentBusy || (recipeWorkshopBusy && mode === 'smart')));
    if ('disabled' in go) go.disabled = busy;
    go.textContent = busy ? '正在配…' : (state && state.smartDone ? '再改一句' : '生成节点');
  }
  const examples = document.getElementById('rwSmartExamples');
  if (examples && !(examples.getAttribute && examples.getAttribute('data-ready'))) {
    if (examples.setAttribute) examples.setAttribute('data-ready', '1');
    examples.innerHTML = RECIPE_WORKSHOP_EXAMPLES.map(function (item) {
      return '<button type="button" class="rw-example" onclick="rwSmartUseExample(\'' + item.key + '\')">' + _rwEsc(item.label) + '</button>';
    }).join('');
  }
  const errBox = document.getElementById('rwSmartError');
  if (errBox) {
    const text = String((state && state.smartError) || '');
    errBox.textContent = text;
    if (text) errBox.removeAttribute('hidden');
    else errBox.setAttribute('hidden', '');
  }
  const result = document.getElementById('rwSmartResult');
  if (result) result.innerHTML = _rwSmartResultHtml();
}

function _rwSmartResultHtml() {
  const state = recipeWorkshop;
  if (!state) return '';
  if (!state.smartDone) {
    return '<div class="rw-smart-empty">配好之后这里会先给你看一张节点卡——先「试跑一下」看它跑出来什么样，不满意就再说一句改，满意再放到画布。'
      + '也可以直接点上面的例子试试。</div>';
  }
  const say = String(state.smartSay || '').trim();
  const question = state.smartQuestion && state.smartQuestion.text
    ? '<div class="rw-smart-question">Φ 还想确认一句：' + _rwEsc(String(state.smartQuestion.text)) + '</div>'
    : '';
  // C1：Φ 自助调优的入口与进度区。材料空/没模型时按钮禁用（空材料跑了也是白跑，
  // 体检只能判「太短」）；进行中整排动作锁死，只留「取消」。
  const busyLock = !!(state.agentBusy || state.smartBusy || state.running || state.autotuning || recipeWorkshopBusy);
  const materialsReady = _rwBuildWorkflowContext(_rwNormalized() || _rwCurrentRecipe()).upstream.length > 0;
  const hasModel = !!_rwModel();
  const agentTitle = !hasModel
    ? '还没配主模型——先到「模型设置」里选一个'
    : (!materialsReady ? '先贴一道题当材料，Φ 才能自己试跑和调' : '让 Φ 自己走：查能力 → 看配方 → 试跑 → 读体检 → 只改有问题处 → 复跑；体检过了可入册、放画布（会再问你一次）（最多 ' + RECIPE_WORKSHOP_AGENT_MAX_STEPS + ' 步、' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次试跑＋1 次内容初筛，可取消）');
  const agentBtn = '<button type="button" class="rw-btn" id="rwAgentBtn" onclick="rwSmartAgentRun()" title="' + _rwEsc(agentTitle) + '"'
    + ((busyLock || !hasModel || !materialsReady) ? ' disabled' : '') + '>让 Φ 自己配好</button>';
  const lockAttr = busyLock ? ' disabled' : '';
  return '<div class="rw-smart-preview">' + _rwCardHtml({ fold: false }) + '</div>'
    + (say ? '<div class="rw-smart-say">Φ 说：' + _rwEsc(say) + '</div>' : '')
    + question
    + _rwAgentBoxHtml()
    + '<div class="rw-smart-actions">'
    + '<button type="button" class="rw-btn" onclick="rwSmartTrial()" title="贴一道题跑跑看——配得对不对，要看输出才知道"' + lockAttr + '>试跑一下</button>'
    + agentBtn
    + '<button type="button" class="rw-btn rw-btn-primary" onclick="rwSmartPlace()"' + lockAttr + '>放到画布</button>'
    + '<button type="button" class="rw-btn" onclick="rwSmartRefine()"' + lockAttr + '>进工坊微调</button>'
    + '<button type="button" class="rw-btn rw-btn-ghost" onclick="rwSmartReset()"' + lockAttr + '>换一个想法</button>'
    + '</div>'
    + (!materialsReady && !state.agentBusy
      ? '<div class="rw-smart-note">要让 Φ 自己调，得先喂一道题当材料——'
        + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwSmartFillSample()">填入样例题</button>'
        + (_rwCanvasMaterialNodes().length ? '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwSmartPickCanvasMaterial()">从画布抓一道题</button>' : '')
        + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwSmartTrial()">自己贴材料</button></div>'
      : '')
    + '<div class="rw-smart-note">建议先「试跑一下」看真实输出再放；「放到画布」会先入册再放节点，之后还能在配方管理里改。</div>';
}

async function rwSmartGenerate() {
  if (!recipeWorkshop || recipeWorkshop.smartBusy || recipeWorkshopBusy || recipeWorkshop.agentBusy) return;
  const input = document.getElementById('rwSmartInput');
  const typed = (input && typeof input.value === 'string') ? input.value : '';
  const text = String(typed || recipeWorkshop.smartInstruction || '').trim();
  if (!text) {
    if (typeof toastMsg === 'function') toastMsg('先用一句话说清你想要什么节点');
    if (input && typeof input.focus === 'function') input.focus();
    return;
  }
  if (!_rwModel()) {
    recipeWorkshop.smartError = '这台机器还没配主模型：关掉工坊，到右上角「模型设置」里选一个，再回来试。';
    _rwRenderSmart();
    return;
  }
  recipeWorkshop.smartInstruction = text;
  recipeWorkshop.smartError = '';
  recipeWorkshop.smartBusy = true;
  _rwRenderSmart();
  let data = null;
  try {
    data = await _rwRequestDraft(text);
  } catch (err) {
    if (recipeWorkshop) recipeWorkshop.smartError = '这次没接上模型：' + String((err && err.message) || err).slice(0, 160);
  } finally {
    if (recipeWorkshop) recipeWorkshop.smartBusy = false;
  }
  if (!recipeWorkshop) return;
  if (data && data.status === 'ok') {
    recipeWorkshop.smartDone = true;
    recipeWorkshop.smartSay = String(data.say || '').trim();
    recipeWorkshop.smartQuestion = data.question || null;
    recipeWorkshop.smartError = '';
    recipeWorkshop.smartInstruction = '';
    if (input) input.value = '';
    _rwSaveDraftNow();
  } else if (!recipeWorkshop.smartError) {
    const warn = (recipeWorkshop.conversation || []).slice().reverse().filter(function (item) {
      return item && item.kind === 'warn';
    })[0];
    recipeWorkshop.smartError = warn ? String(warn.text || '') : '这次没生成出可用的草稿，再试一次。';
  }
  _rwRenderSmart();
}

// 一句话档的试跑入口（2026-10-25）：草稿卡只能看出「配了什么」，看不出「跑出来什么样」。
// 不另写试跑链——先切到手动档（材料与输出都住在那侧），材料齐了走同一条 _rwRunTrialOnce，
// 手动跑与这里跑出来的东西必须一模一样。
async function rwSmartTrial() {
  const state = recipeWorkshop;
  if (!state || state.running || state.autotuning || state.agentBusy || recipeWorkshopBusy) return;
  if (state.mode !== 'manual') {
    state.mode = 'manual';
    _rwSaveDraftNow();
    _rwRenderAll();
  }
  const wf = _rwBuildWorkflowContext(_rwNormalized() || _rwCurrentRecipe());
  if (!wf.upstream.length) {
    // 材料还空着：不空跑，把人领到材料框前说一句人话——第一次「喂料」就发生在这里
    const box = document.querySelector('#rwMaterials textarea');
    if (box && typeof box.focus === 'function') box.focus();
    if (typeof toastMsg === 'function') toastMsg('先在这里贴一道题当材料，再点「跑一次」');
    return;
  }
  await _rwRunTrialOnce();
}

// 软闸（2026-10-25）：只看过配置、没看过输出，没试跑过就上画布＝闭着眼睛收货。
// 只问一次、可以坚持放；这份配方跑过一次（run 盖过 recipeId 章）就不再拦，别把熟手挡在门口。
// T410 起两档的「放到画布」都走这里——手动档直通 rwPlaceOnCanvas 的旧路已收掉。
function _rwPlaceGatePassed() {
  if (!recipeWorkshop) return true;
  const current = _rwNormalized() || _rwCurrentRecipe();
  const trialed = (recipeWorkshop.runs || []).some(function (run) {
    return run && run.recipeId && run.recipeId === String(current.id || '');
  });
  if (trialed) return true;
  return typeof confirm !== 'function'
    || confirm('这个节点还没试跑过，先看看它跑出来什么样？\n（确定＝不试了，直接放到画布；取消＝回去先试跑一次）');
}

// 手动档保存栏的「放到画布」：先过软闸（没试跑过问一次），再走原入口
function rwPlaceOnCanvasGated() {
  if (!recipeWorkshop || recipeWorkshop.agentBusy) return;
  if (!_rwPlaceGatePassed()) return;
  rwPlaceOnCanvas();
}

function rwSmartPlace() {
  if (!recipeWorkshop || recipeWorkshop.agentBusy) return;
  // 软闸共用一支（见 _rwPlaceGatePassed）；一句话档只看过配置、没看过输出
  if (!_rwPlaceGatePassed()) return;
  if (!rwSaveRecipe()) {
    const errors = (recipeWorkshop.fieldErrors || [])
      .map(function (item) { return String((item && item.message) || ''); })
      .filter(Boolean);
    recipeWorkshop.smartError = errors.length
      ? ('还差一点：' + errors.slice(0, 3).join('；'))
      : '还差一点才能放到画布，先「进工坊微调」补一下。';
    _rwRenderSmart();
    return;
  }
  rwPlaceOnCanvas();
}

function rwSmartRefine() {
  if (!recipeWorkshop) return;
  recipeWorkshop.mode = 'manual';
  _rwSaveDraftNow();
  _rwRenderAll();
  if (typeof toastMsg === 'function') toastMsg('切到手动档了：每个字段都能直接点开改');
}

function rwSmartReset() {
  if (!recipeWorkshop) return;
  const hasWork = !!String(_rwCurrentRecipe().name || '').trim();
  if (hasWork && typeof confirm === 'function' && !confirm('把刚配好的这个节点清掉，重新说一句？已经放到画布的节点不受影响。')) return;
  recipeWorkshop.recipe = _rwEmptyRecipe();
  _rwSyncRowsFromRecipe();
  recipeWorkshop.smartDone = false;
  recipeWorkshop.smartSay = '';
  recipeWorkshop.smartQuestion = null;
  recipeWorkshop.smartError = '';
  recipeWorkshop.smartInstruction = '';
  recipeWorkshop.wishDraft = true;      // 下一轮回到「从零起草」
  recipeWorkshop.savedName = '';
  recipeWorkshop.changedFields = [];
  recipeWorkshop.fieldErrors = [];
  recipeWorkshop.undoStack = [];
  const input = document.getElementById('rwSmartInput');
  if (input) input.value = '';
  _rwSaveDraftNow();
  _rwRenderAll();
}
