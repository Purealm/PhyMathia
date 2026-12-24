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

// ---- Φ 自助调优循环（C1/C2，2026-10-25）----
// 让 Φ 自己走「查能力 → 看当前配方 → 试跑 → 读体检 → 只改有问题处 → 复跑 → 下结论」，
// C2 起体检通过后还能替用户走「入册 → 挑上游 → 放到画布」——副作用动作每个执行前
// confirm 问用户一次，被拒不重试、把 refused 回灌给模型收尾说明。
// 架构基线：配方库在 localStorage、画布在内存，**工具在本页执行**；服务端只代理带
// 工具表的模型调用（/workshop/step）。复用既有单链，绝不另写第二套：
//   试跑 _rwRunTrialOnce(true) / 体检 _rwJudgeOutput 的结果（state.judge）/ 补丁
//   _rwRequestDraft(mode:'patch') / 入册 rwSaveRecipe / 落图 rwPlaceOnCanvas({keepOpen:true})
//   / 上游候选 _rwUpstreamCandidates。硬上限 10 步模型调用＋2 次试跑；
//   无进展闸：连续两轮空补丁或两轮体检旗一模一样就停，不白烧调用。
function _rwAgentLogLine(text, kind) {
  if (!recipeWorkshop) return;
  recipeWorkshop.agentLog.push({ text: String(text || ''), kind: String(kind || ''), at: Date.now() });
  if (recipeWorkshop.agentLog.length > 40) recipeWorkshop.agentLog = recipeWorkshop.agentLog.slice(-40);
  // 同步落一份到左栏对话：切手动档能翻到这轮过程，草稿落盘也带着
  _rwPushChat('phi', text, { silent: true, kind: kind || '' });
  _rwRenderSmart();
}

function _rwAgentBoxHtml() {
  const state = recipeWorkshop;
  if (!state) return '';
  const lines = state.agentLog || [];
  if (!state.agentBusy && !lines.length && !state.agentSummary && !state.agentError) return '';
  const rows = lines.slice(-14).map(function (item) {
    return '<div class="rw-agent-line' + (item.kind === 'warn' ? ' is-warn' : '') + '">' + _rwEsc(item.text) + '</div>';
  }).join('');
  const head = state.agentBusy
    ? '<div class="rw-agent-head"><span>Φ 正在自己调（最多 ' + RECIPE_WORKSHOP_AGENT_MAX_STEPS + ' 步、' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次试跑＋1 次内容初筛）</span>'
      + '<button type="button" class="rw-btn rw-btn-ghost rw-btn-mini" onclick="rwSmartAgentCancel()">取消</button></div>'
    : '<div class="rw-agent-head"><span>Φ 自己调的一轮记录</span></div>';
  const summary = state.agentSummary ? '<div class="rw-agent-summary">' + _rwEsc(state.agentSummary) + '</div>' : '';
  const error = (state.agentError && !state.agentBusy) ? '<div class="rw-agent-error">' + _rwEsc(state.agentError) + '</div>' : '';
  return '<div class="rw-agent">' + head + '<div class="rw-agent-lines">' + rows + '</div>' + summary + error + '</div>';
}

// 一步模型调用：POST /workshop/step，服务端剔 system、带固定工具表非流式调一次
async function _rwAgentStepFetch(model, messages, seq) {
  const state = recipeWorkshop;
  if (!state) return null;
  let signal = null;
  if (typeof AbortController === 'function') {
    const ctl = new AbortController();
    state.agentAbort = ctl;
    signal = ctl.signal;
  }
  try {
    const resp = await fetch(RECIPE_WORKSHOP_STEP_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: _rwModelPayload(model),
        messages: messages,
        level: _rwLevel(),
        thinking: '',
        session_id: _rwSessionId(),
      }),
      signal: signal,
    });
    const data = (resp && typeof resp.json === 'function')
      ? await resp.json().catch(function () { return null; }) : null;
    if (!resp || !resp.ok || !data || data.status !== 'ok') {
      const reason = (data && ((data.errors && data.errors[0] && data.errors[0].reason) || data.say)) || ('HTTP ' + (resp && resp.status));
      state.agentError = '这一步没接上模型：' + String(reason).slice(0, 160);
      return null;
    }
    return data;
  } catch (err) {
    // 取消引发的 AbortError 不算故障——seq 校验会在循环里认领
    if (state.agentSeq !== seq) return null;
    state.agentError = '这一步没接上模型：' + String((err && err.message) || err).slice(0, 160);
    return null;
  } finally {
    if (state) state.agentAbort = null;
  }
}

// C3 内容初筛：POST /workshop/critic（不带工具表，服务端 json_mode 出评分 JSON、
// 坏回包已降级成 warn＋score:-1）。这里只兜传输/形状层：不 ok 或 verdict 不认识
// 返回 null，调用方降级成「没评上」——主流程不因 critic 断。
async function _rwAgentCriticFetch(model, payload, seq) {
  const state = recipeWorkshop;
  if (!state) return null;
  let signal = null;
  if (typeof AbortController === 'function') {
    const ctl = new AbortController();
    state.agentAbort = ctl;
    signal = ctl.signal;
  }
  try {
    const resp = await fetch(RECIPE_WORKSHOP_CRITIC_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({
        model: _rwModelPayload(model),
        session_id: _rwSessionId(),
      }, payload)),
      signal: signal,
    });
    const data = (resp && typeof resp.json === 'function')
      ? await resp.json().catch(function () { return null; }) : null;
    if (!resp || !resp.ok || !data || data.status !== 'ok'
      || ['pass', 'warn', 'fail'].indexOf(String(data.verdict || '')) < 0) {
      return null;
    }
    return data;
  } catch (err) {
    // 取消引发的 AbortError 也算「没评上」（seq 校验由调用方做），不当故障弹
    return null;
  } finally {
    if (state) state.agentAbort = null;
  }
}

// 工具执行器（只在浏览器跑）。ctx：{state, seq, trials, order}；返回 {result, meta}：
// meta.patchChanged＝这轮补丁改了哪些字段（null＝补丁没成功）、meta.flagKey＝这轮体检旗
async function _rwAgentExecTool(ctx, name, args) {
  const state = ctx.state;
  args = args || {};
  ctx.order.push(String(name || ''));
  try {
    switch (String(name || '')) {
      case 'workshop_capabilities': {
        const resp = await fetch(RECIPE_WORKSHOP_CAPABILITIES_API, { method: 'GET' });
        const data = (resp && typeof resp.json === 'function')
          ? await resp.json().catch(function () { return null; }) : null;
        if (!resp || !resp.ok || !data) {
          return { result: { error: '能力清单拉取失败（HTTP ' + (resp && resp.status) + '）' }, meta: {} };
        }
        const caps = data.capabilities || {};
        const baseCount = ((caps.base_kinds && caps.base_kinds.all) || []).length;
        _rwAgentLogLine('查了能力清单：底座 ' + baseCount + ' 种、内置模板 '
          + (Array.isArray(data.templates) ? data.templates.length : 0) + ' 个');
        return { result: { capabilities: caps, templates: data.templates || [] }, meta: {} };
      }
      case 'workshop_get_recipe': {
        const recipe = _rwNormalized() || _rwCurrentRecipe();
        _rwAgentLogLine('看了当前配方「' + String(recipe.name || '还没起名') + '」');
        return { result: { recipe: recipe }, meta: {} };
      }
      case 'workshop_run_trial': {
        if (ctx.trials >= RECIPE_WORKSHOP_AGENT_MAX_TRIALS) {
          return { result: { error: '试跑已达上限（' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次）——基于已有体检结果收尾，别再跑' }, meta: {} };
        }
        // internal=true：与手动「跑一次」同一条链、放行并发闸（跑出来的东西必须一模一样）
        const run = await _rwRunTrialOnce(true);
        if (!run || !run.ok) {
          return { result: { ok: false, error: String((run && run.error) || '试跑失败') }, meta: {} };
        }
        ctx.trials += 1;
        const judge = state.judge || { flags: [], metrics: {}, pass: false };
        const m = judge.metrics || {};
        const labels = (judge.flags || []).map(function (flag) { return flag.label; }).join('、');
        _rwAgentLogLine('第 ' + ctx.trials + ' 次试跑：' + (m.chars || 0) + ' 字、' + (m.steps || 0) + ' 步、'
          + (m.tex || 0) + ' 处公式、' + (m.ports || 0) + ' 个出口' + (judge.pass ? '——体检通过' : '——体检没过：' + (labels || '无旗')),
          judge.pass ? '' : 'warn');
        return {
          result: {
            ok: true,
            passed: !!judge.pass,
            metrics: m,
            flags: judge.flags || [],
            excerpt: String(state.output || '').replace(/\s+/g, ' ').slice(0, 600),
          },
          meta: { flagKey: judge.pass ? '' : (judge.flags || []).map(function (flag) { return flag.key; }).sort().join(',') },
        };
      }
      case 'workshop_read_judge': {
        if (!state.judge) {
          return { result: { error: '还没试跑过——先 workshop_run_trial 拿真体检，不许凭空编' }, meta: {} };
        }
        _rwAgentLogLine('读了体检结果');
        return { result: { judge: state.judge }, meta: {} };
      }
      case 'workshop_patch_recipe': {
        // 入册/落图即本轮定稿交付：此后草稿已随入册静音（persistMuted）或已落画布，
        // 再放行补丁会改在内存里却进不了配方库/画布（或直接丢掉）——挡回并让模型收尾。
        if (ctx.placed || (state.savedName && state.persistMuted)) {
          return { result: { ok: false, changed: [], error: '本轮已入册/放到画布（交付的就是初筛后的最终版），不再改草稿，请直接收尾说明' }, meta: {} };
        }
        const judge = state.judge;
        let instruction = String(args.instruction || '').trim() || '按体检结果只改有问题的字段';
        // 复用 rwAutoTune 的同一个翻译器：体检旗＋输出节选拼进补丁指令，两链口径一致
        if (judge && !judge.pass) instruction += '\n' + _rwTuneInstruction(judge, state.output);
        _rwAgentLogLine('改配方：' + instruction.split('\n')[0].slice(0, 80));
        const data = await _rwRequestDraft(instruction, { mode: 'patch' });
        if (!data) {
          return { result: { ok: false, error: '补丁没成功（模型没接上或格式不对）' }, meta: { patchChanged: null } };
        }
        const changed = Array.isArray(data.changed) ? data.changed : [];
        if (changed.length) _rwAgentLogLine('改了 ' + changed.length + ' 处：' + chopsHuman(changed.slice(0, 6)));
        else _rwAgentLogLine('这轮一个字段都没动', 'warn');
        return {
          result: { ok: data.status === 'ok', changed: changed, field_errors: data.field_errors || [], warnings: data.warnings || [] },
          meta: { patchChanged: changed },
        };
      }
      case 'workshop_check_name': {
        const name = String(args.name || '').trim();
        const taken = (typeof getUserRecipes === 'function' ? getUserRecipes() : []).some(function (item) {
          return item && String(item.name || '') === name && name;
        });
        _rwAgentLogLine('查了名字「' + name.slice(0, 24) + '」' + (taken ? '——和已有配方重名' : '——没撞名'));
        return { result: { name: name, taken: !!taken }, meta: {} };
      }
      // ---- C2 副作用三件：入册 / 查上游（只读）/ 落图＋连线 ----
      // 每个副作用执行前 confirm 问一次；被拒不重试（结果 refused 回灌，提示词也钉了）。
      case 'workshop_save_recipe': {
        // 入册前先跑一次 C3 内容初筛（若尚未评过且结构体检已过），确保入册的是初筛修补后的版本
        if (ctx.model && !ctx.criticDone && state.judge && state.judge.pass && String(state.output || '').trim()) {
          await _rwAgentRunCriticOnce(ctx);
          if (state.agentSeq !== ctx.seq) return { result: { ok: false, cancelled: true }, meta: {} };
        }
        // 仅「初筛补丁复跑后」体检反而亮旗时拦下不交付半成品（未跑初筛的原路 confirm 语义不变）
        if (ctx.criticAction === 'patched' && state.judge && !state.judge.pass) {
          const restLabels = (state.judge.flags || []).map(function (flag) { return flag.label; }).join('、');
          return { result: { ok: false, error: '当前配方结构体检未通过（' + (restLabels || '有未消旗标') + '），先调优至体检通过再入册' }, meta: {} };
        }
        const name = String((_rwNormalized() || _rwCurrentRecipe()).name || '').trim() || '（还没起名）';
        if (typeof confirm === 'function'
          && !confirm('把这份节点配方入册（存进你的配方库，以后随时能用）？\n名字：「' + name + '」')) {
          _rwAgentLogLine('用户没同意入册，这轮就不存了', 'warn');
          return { result: { ok: false, refused: true }, meta: {} };
        }
        // 复用手动档「入册」同一条链（含校验与字段错误渲染）
        if (!rwSaveRecipe()) {
          const errs = (state.fieldErrors || []).map(function (item) { return String((item && item.message) || ''); })
            .filter(Boolean).slice(0, 3);
          return { result: { ok: false, error: '入册没成功：' + (errs.join('；') || '原因见工坊字段提示') }, meta: {} };
        }
        _rwAgentLogLine('已入册「' + name + '」——配方库里能找到了');
        return { result: { ok: true, saved: true, name: name }, meta: {} };
      }
      case 'workshop_list_upstream': {
        const candidates = _rwUpstreamCandidates();
        _rwAgentLogLine(candidates.length
          ? '画布上可接的上游有 ' + candidates.length + ' 个：' + candidates.map(function (item) { return '「' + item.title + '」'; }).join('、')
          : '画布上现在没有能接的上游节点', candidates.length ? '' : 'warn');
        return { result: { candidates: candidates }, meta: {} };
      }
      case 'workshop_place_on_canvas': {
        if (ctx.placed) {
          return { result: { error: '这轮已经放到画布了——放完就收尾，别重复放' }, meta: {} };
        }
        // 软闸同款判定：只认 run 的 recipeId 章（这份配方跑过才许放），别绕试跑
        let recipe = _rwNormalized() || _rwCurrentRecipe();
        const trialed = (state.runs || []).some(function (run) {
          return run && run.recipeId && run.recipeId === String(recipe.id || '');
        });
        if (!trialed) {
          return { result: { ok: false, error: '这份配方还没试跑过——先 workshop_run_trial 拿到真实输出再放，别绕过试跑' }, meta: {} };
        }
        // 落图前先跑一次 C3 内容初筛（若尚未评过且结构体检已过），避免「先放旧快照、后打补丁再关窗丢草稿」
        if (ctx.model && !ctx.criticDone && state.judge && state.judge.pass && String(state.output || '').trim()) {
          await _rwAgentRunCriticOnce(ctx);
          if (state.agentSeq !== ctx.seq) return { result: { ok: false, cancelled: true }, meta: {} };
          recipe = _rwNormalized() || _rwCurrentRecipe();
        }
if (ctx.criticAction === 'patched' && state.judge && !state.judge.pass) {
          const restLabels = (state.judge.flags || []).map(function (flag) { return flag.label; }).join('、');
          return { result: { ok: false, error: '当前配方结构体检未通过（' + (restLabels || '有未消旗标') + '），先调优至体检通过再放到画布' }, meta: {} };
        }
        // 连线只认候选名单里的 id（名单外的一律丢弃并在结果里说清）
        const candidates = _rwUpstreamCandidates();
        const wanted = (Array.isArray(args.upstream_ids) ? args.upstream_ids : []).map(String);
        const valid = wanted.filter(function (id) {
          return candidates.some(function (item) { return item.id === id; });
        });
        const dropped = wanted.length - valid.length;
        const confirmText = '把「' + String(recipe.name || '这个节点') + '」放到画布，'
          + (valid.length ? '并接上 ' + valid.length + ' 个上游节点？' : '（不接上游）？');
        if (typeof confirm === 'function' && !confirm(confirmText)) {
          _rwAgentLogLine('用户没同意放到画布——配方还在，下次想放随时可以', 'warn');
          return { result: { ok: false, refused: true }, meta: {} };
        }
        // 上游选择写进 wires，落图走本体（keepOpen：循环还要说总结，说完再关工坊）
        const wires = {};
        valid.forEach(function (id) { wires[id] = true; });
        state.wires = wires;
        if (!rwPlaceOnCanvas({ keepOpen: true })) {
          return { result: { ok: false, error: '放到画布失败（入册或建点没成功），原因看工坊里的提示' }, meta: {} };
        }
        ctx.placed = true;
        _rwAgentLogLine('已放到画布：「' + String(recipe.name || '节点') + '」' + (valid.length ? '，接了 ' + valid.length + ' 个上游' : ''));
        return {
          result: { ok: true, placed: true, wired: valid.length, dropped_unknown_ids: dropped },
          meta: {},
        };
      }
      default:
        return { result: { error: '不认识的工具：' + name + '（只有查能力/看配方/试跑/读体检/改配方/查名/入册/查上游/落图九个）' }, meta: {} };
    }
  } catch (err) {
    return { result: { error: '工具执行出错：' + String((err && err.message) || err).slice(0, 160) }, meta: {} };
  }
}

// 取消：递增 agentSeq 让在途步骤作废＋中止在途 fetch；试跑的流式回调按全局序号丢弃
function rwSmartAgentCancel() {
  const state = recipeWorkshop;
  if (!state || !state.agentBusy) return;
  state.agentSeq += 1;
  recipeWorkshopRunSeq += 1;
  if (state.agentAbort) { try { state.agentAbort.abort(); } catch (e) { /* 没有 AbortController 的环境靠 seq */ } }
  if (typeof toastMsg === 'function') toastMsg('好，停下这一轮');
}

// C3 内容初筛单次执行器：落图/入册前或循环收尾时调用，整轮最多跑一次（ctx.criticDone 兜底）
async function _rwAgentRunCriticOnce(ctx) {
  if (!ctx || ctx.criticDone) return;
  const state = ctx.state;
  const seq = ctx.seq;
  const model = ctx.model;
  if (!state || !model || state.agentSeq !== seq) return;
  const judgeNow = state.judge;
  if (!judgeNow || !judgeNow.pass || !String(state.output || '').trim()) return;
  ctx.criticDone = true;
  let critic = await _rwAgentCriticFetch(model, {
    output: String(state.output || ''),
    recipe_name: String((_rwNormalized() || _rwCurrentRecipe()).name || ''),
    materials_summary: String(ctx.materialsBrief || ''),
  }, seq);
  if (state.agentSeq !== seq) {
    ctx.critic = null;
    ctx.stopReason = 'cancel';
    return;
  }
  if (!critic) {
    ctx.critic = { verdict: 'warn', score: -1, issues: [], say: '这次评分没拿到' };
    _rwAgentLogLine('内容初筛：这次没评上（评分没拿到），跳过', 'warn');
    return;
  }
  ctx.critic = critic;
  if (critic.verdict === 'pass') {
    _rwAgentLogLine('内容初筛：未发现问题'
      + (typeof critic.score === 'number' && critic.score >= 0 ? '（' + critic.score + '/10 分）' : ''));
    return;
  }
  if ((critic.issues || []).length) {
    const issues = critic.issues || [];
    const issueLines = issues.map(function (it) {
      return String((it && it.kind) || '问题') + '：' + String((it && it.detail) || '');
    });
    _rwAgentLogLine('内容初筛：发现 ' + issues.length + ' 处——' + issueLines.join('；'), 'warn');
    const instruction = ['内容初筛发现 ' + issues.length + ' 处内容问题（结构体检已通过，别动结构相关字段，只改对应处）：']
      .concat(issueLines.map(function (line) { return '- ' + line; }))
      .concat(['请只改上述问题对应的字段（优先「生成要求」），不要重写整份配方，也别动已经正确的部分。'])
      .join('\n');
    const data = await _rwRequestDraft(instruction, { mode: 'patch' });
    if (state.agentSeq !== seq) {
      ctx.critic = null;
      ctx.stopReason = 'cancel';
      return;
    }
    if (data && Array.isArray(data.changed) && data.changed.length) {
      ctx.criticAction = 'patched';
      _rwAgentLogLine('按初筛意见改了 ' + data.changed.length + ' 处：' + chopsHuman(data.changed.slice(0, 6)));
      if (ctx.trials < RECIPE_WORKSHOP_AGENT_MAX_TRIALS) {
        const run = await _rwRunTrialOnce(true);
        if (state.agentSeq !== seq) {
          ctx.critic = null;
          ctx.stopReason = 'cancel';
          return;
        }
        if (run && run.ok) {
          ctx.trials += 1;
          const judge2 = state.judge || {};
          const labels2 = (judge2.flags || []).map(function (flag) { return flag.label; }).join('、');
          _rwAgentLogLine('复跑验证：' + (judge2.pass ? '体检仍通过' : '体检亮旗：' + (labels2 || '无')),
            judge2.pass ? '' : 'warn');
        } else {
          _rwAgentLogLine('复跑没跑通：' + String((run && run.error) || '未知原因'), 'warn');
        }
      } else {
        _rwAgentLogLine('试跑已达上限（' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次），改完这轮不再复跑', 'warn');
      }
    } else {
      ctx.criticAction = 'blocked';
      _rwAgentLogLine('初筛补丁一个字段都没动——配方原样保留', 'warn');
    }
  } else {
    _rwAgentLogLine('内容初筛：' + (String(critic.say || '') || '有点拿不太准'), 'warn');
  }
}

async function rwSmartAgentRun() {
  const state = recipeWorkshop;
  if (!state || state.agentBusy || state.smartBusy || state.running || state.autotuning || recipeWorkshopBusy) return;
  const model = _rwModel();
  if (!model) {
    state.smartError = '这台机器还没配主模型：关掉工坊，到右上角「模型设置」里选一个，再回来试。';
    _rwRenderSmart();
    return;
  }
  const recipeNow = _rwNormalized() || _rwCurrentRecipe();
  const wf = _rwBuildWorkflowContext(recipeNow);
  if (!wf.upstream.length) {
    // 按钮本身已禁用，这是双保险：把人领到材料框前，别让「自己调」空转
    await rwSmartTrial();
    return;
  }
  if (typeof fetch !== 'function') return;
  if (typeof confirm === 'function'
    && !confirm('让 Φ 自己走一遍：查能力 → 看当前配方 → 试跑 → 读体检 → 只改有问题的地方 → 复跑验证。\n最多 '
      + RECIPE_WORKSHOP_AGENT_MAX_STEPS + ' 步模型调用＋' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次试跑＋1 次内容初筛，中途可取消。继续？')) return;
  const seq = ++state.agentSeq;
  state.agentBusy = true;
  state.agentError = '';
  state.agentSummary = '';
  state.agentLog = [];
  _rwRenderSmart();
  _rwRenderRun();
  const materialsBrief = wf.upstream.map(function (item) {
    return '【' + item.label + '】' + String(item.content || '').replace(/\s+/g, ' ').slice(0, 400);
  }).join('\n');
  const ctx = {
    state: state, seq: seq, trials: 0, order: [], placed: false,
    model: model, materialsBrief: materialsBrief,
    criticDone: false, critic: null, criticAction: '', stopReason: '',
  };
  const wish = String(state.smartInstruction || recipeNow.desc || recipeNow.name || '').trim();
  const messages = [{
    role: 'user',
    content: [
      '任务：把下面这份节点配方调到「体检通过」。用户当初的需求是：「' + (wish || '（没留原话）') + '」',
      '当前配方快照：\n' + JSON.stringify(recipeNow),
      '试跑材料（用户已贴，原样喂给试跑）：\n' + (materialsBrief || '（空）'),
      '当前配方快照已附在上面，请直接调用 workshop_run_trial 试跑拿真输出（不必先查能力清单或重复读配方），按返回的体检结果只改有问题处，复跑验证。'
        + '体检通过后可以替用户落地：要接上游先 workshop_list_upstream 看候选，然后 workshop_place_on_canvas'
        + '（也可先 workshop_save_recipe 入册）——落图前系统会自动做一次内容初筛，副作用动作执行前会问用户一次，被拒不重试、直接收尾说明。最多 '
        + RECIPE_WORKSHOP_AGENT_MAX_STEPS + ' 步、' + RECIPE_WORKSHOP_AGENT_MAX_TRIALS + ' 次试跑。',
    ].join('\n\n'),
  }];
  _rwAgentLogLine('开工：直接试跑拿真输出，按体检结果精准调优。');
  let stopReason = '';       // ''＝自然收尾｜cancel｜net｜steps｜noprog-empty｜noprog-flags
  let finalText = '';
  let stepsUsed = 0;
  let emptyPatches = 0;      // 连续「补丁一个字段没动」的轮数
  let lastFlagKey = null;    // 上一轮试跑的体检旗（没过时）
  let critic = null;         // C3 内容初筛结果（null＝这轮没评：体检没过/取消/没输出）
  let criticAction = '';     // ''＝没改｜patched＝按初筛改了一轮｜blocked＝想改但没改成（空补丁/没跑成）
  try {
    outer:
    for (let step = 1; step <= RECIPE_WORKSHOP_AGENT_MAX_STEPS; step += 1) {
      stepsUsed = step;
      if (state.agentSeq !== seq) { stopReason = 'cancel'; break; }
      const reply = await _rwAgentStepFetch(model, messages, seq);
      if (state.agentSeq !== seq) { stopReason = 'cancel'; break; }
      if (!reply) { stopReason = 'net'; break; }
      const toolCalls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
      if (!toolCalls.length) { finalText = String(reply.content || '').trim(); break; }
      messages.push({ role: 'assistant', content: String(reply.content || ''), tool_calls: toolCalls });
      for (let i = 0; i < toolCalls.length; i += 1) {
        if (state.agentSeq !== seq) { stopReason = 'cancel'; break outer; }
        const call = toolCalls[i] || {};
        const callId = String(call.id || ('step-' + step + '-' + i));
        const fnName = String((call.function && call.function.name) || '');
        let args = {};
        try { args = JSON.parse((call.function && call.function.arguments) || '{}') || {}; } catch (e) { args = {}; }
        const outcome = await _rwAgentExecTool(ctx, fnName, args);
        if (state.agentSeq !== seq) { stopReason = 'cancel'; break outer; }
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          name: fnName,
          content: JSON.stringify(outcome.result),
        });
        // 无进展闸一：连续两轮空补丁——配方没变，再跑也是原样
        if (outcome.meta.patchChanged) {
          emptyPatches = (Array.isArray(outcome.meta.patchChanged) && !outcome.meta.patchChanged.length)
            ? emptyPatches + 1 : 0;
          if (emptyPatches >= 2) { stopReason = 'noprog-empty'; break outer; }
        }
        // 无进展闸二：两轮试跑体检旗一模一样——这条改法没起作用
        if (typeof outcome.meta.flagKey === 'string') {
          const key = outcome.meta.flagKey;
          if (key && key === lastFlagKey) { stopReason = 'noprog-flags'; break outer; }
          lastFlagKey = key;
        }
      }
    }
    if (!stopReason && !finalText) stopReason = 'steps';   // 12 步走满还没收尾
    // ---- C3 内容初筛：若未在入册/落图前跑过，收尾时补跑一次（整轮至多一次）----
    if (state.agentSeq === seq && stopReason !== 'cancel' && stopReason !== 'net' && !ctx.criticDone) {
      await _rwAgentRunCriticOnce(ctx);
    }
    if (ctx.stopReason) stopReason = ctx.stopReason;
    critic = ctx.critic;
    criticAction = ctx.criticAction;
  } finally {
    state.agentBusy = false;
    state.agentAbort = null;
  }
  if (!recipeWorkshop) return;   // 中途草稿被丢弃（工坊关了）：不再渲染
  if (finalText) _rwAgentLogLine('Φ 说：' + finalText.replace(/\s+/g, ' ').slice(0, 280));
  const judge = state.judge;
  const restLabels = (judge && !judge.pass)
    ? (judge.flags || []).map(function (flag) { return flag.label; }).join('、') : '';
  let summary = '';
  if (stopReason === 'cancel') {
    summary = '已取消，停在 ' + stepsUsed + ' 步' + (restLabels ? '；还剩：' + restLabels : '') + '。';
  } else if (stopReason === 'net') {
    summary = '中途没接上模型，先停：' + String(state.agentError || '').slice(0, 120);
  } else if (stopReason === 'noprog-empty') {
    summary = '连续两轮补丁都没改动配方——再跑也是原样，先停。'
      + (restLabels ? '还剩：' + restLabels + '。' : '') + '可以手动改「生成要求」后再点一次。';
  } else if (stopReason === 'noprog-flags') {
    summary = '两轮试跑的体检问题一模一样（' + (restLabels || '同样的旗') + '）——这条改法没起作用，先停。换个说法再点一次，或手动改对应字段。';
  } else if (stopReason === 'steps') {
    summary = '走满 ' + RECIPE_WORKSHOP_AGENT_MAX_STEPS + ' 步先停。'
      + (judge && judge.pass ? '最后一次体检已通过。' : (restLabels ? '还剩：' + restLabels + '。' : ''))
      + '可以再点一次接着调。';
  } else if (judge && judge.pass) {
    summary = '体检通过（' + _rwJudgeSummary(judge) + '），共 ' + stepsUsed + ' 步、' + ctx.trials + ' 次试跑。';
  } else {
    summary = '没调到通过，还剩：' + (restLabels || '没拿到可判的输出') + '。可以再点一次，或手动改对应字段。';
  }
  // 收尾话术（C3 升级）：评过的报初筛结果、无论什么判决都留「初筛≠终审」；没评的
  // （体检没过/取消）维持 C1 的结构提醒——体检只看形式（A/B 检验的已知盲区），
  // 谁也不许说「内容一定对」。
  if (critic && critic.score === -1) {
    summary += '这次内容初筛没评上（评分没拿到）。初筛≠终审——内容对不对请你自己读一遍输出。';
  } else if (critic && critic.verdict === 'pass') {
    summary += '内容初筛：未发现问题'
      + (typeof critic.score === 'number' ? '（' + critic.score + '/10 分）' : '')
      + '。初筛≠终审——内容对不对建议你自己读一遍输出。';
  } else if (critic) {
    const found = (critic.issues || []).length;
    const brief = (critic.issues || []).map(function (it) { return String((it && it.kind) || '问题'); }).join('、');
    summary += '内容初筛：' + (found ? '发现 ' + found + ' 处（' + brief + '）' : String(critic.say || '有点拿不太准'))
      + (criticAction === 'patched' ? '，已按初筛意见改了一轮' : '')
      + '。初筛≠终审——内容对不对建议你自己读一遍输出。';
  } else {
    summary += '结构通过≠内容正确——体检只看形式（分步/公式/出口/长度），内容对不对请你自己读一遍输出。';
  }
  if (ctx.placed) {
    const wired = Object.keys(state.wires || {}).filter(function (key) { return (state.wires || {})[key]; }).length;
    summary = '节点已放到画布' + (wired ? '（接了 ' + wired + ' 个上游）。' : '。') + summary;
  }
  state.agentSummary = summary;
  _rwPushChat('phi', summary);
  _rwRenderSmart();
  _rwRenderRun();
  // Φ 落图走的是 keepOpen（放完不自动关），总结说完这里补上关工坊——与手动档
  // 「放到画布即关」同一语义，只是把「说总结」排在关之前。
  if (ctx.placed) closeRecipeWorkshop({ discard: true });
}


// ---- 入册与落地（P4）----
function _rwUpstreamCandidates() {
  const recipe = _rwCurrentRecipe();
  const inputs = _rwInputPorts(recipe);
  const labels = inputs.map(function (port) { return String(port.label || ''); }).filter(Boolean);
  return _rwTopNodes().filter(function (node) {
    return node && !node.recipeId && String(node.label || node.title || '').trim();
  }).slice(0, 8).map(function (node) {
    const title = String(node.label || node.title || node.id);
    const looksRelevant = labels.some(function (label) { return title.indexOf(label) >= 0 || label.indexOf(title) >= 0; });
    return { id: String(node.id), title: title, relevant: looksRelevant };
  }).sort(function (a, b) { return Number(b.relevant) - Number(a.relevant); });
}

function rwToggleWire(nodeId, checked) {
  if (!recipeWorkshop) return;
  const wires = recipeWorkshop.wires = recipeWorkshop.wires || {};
  const key = String(nodeId);
  if (checked) wires[key] = true;
  else delete wires[key];
  _rwRenderSaveBar();
}

function _rwRenderSaveBar() {
  const box = document.getElementById('rwSaveBar');
  if (!box) return;
  const state = recipeWorkshop;
  if (!state) { box.innerHTML = ''; return; }
  const candidates = _rwUpstreamCandidates();
  const wires = state.wires || {};
  const wireList = candidates.length
    ? '<div class="rw-wire-list">' + candidates.map(function (item) {
        return '<label class="rw-wire"><input type="checkbox"' + (wires[item.id] ? ' checked' : '')
          + ' onchange="rwToggleWire(\'' + _rwEsc(item.id) + '\',this.checked)"> '
          + _rwEsc(item.title) + (item.relevant ? '<em>看起来对得上</em>' : '') + '</label>';
      }).join('') + '</div>'
    : '<div class="rw-note">画布上还没有能接的上游节点。</div>';
  box.innerHTML = '<div class="rw-savebar-inner">'
    + '<button type="button" class="rw-btn rw-btn-primary" onclick="rwSaveRecipe()">'
    + (state.savedName ? '再存一次' : '入册') + '</button>'
    + '<button type="button" class="rw-btn" onclick="rwPlaceOnCanvasGated()">放到画布</button>'
    + '<span class="rw-save-status">' + (state.savedName ? ('已入册：' + _rwEsc(state.savedName)) : '还没入册') + '</span>'
    + '<details class="rw-wire-box"><summary>放到画布时接上谁</summary>' + wireList + '</details>'
    + '<button type="button" class="rw-btn rw-btn-ghost rw-discard" onclick="rwDiscardDraft()">丢弃草稿</button>'
    + '</div>';
}

function rwSaveRecipe() {
  if (!recipeWorkshop) return false;
  _rwSyncPortsIntoRecipe();
  _rwEnsurePrompt();   // AI 底座没有主提示词时，按卡片信息起一版（校验器硬规则）
  const raw = JSON.parse(JSON.stringify(recipeWorkshop.recipe || {}));
  if (!String(raw.name || '').trim()) {
    recipeWorkshop.fieldErrors = [{ field: 'name', message: '先给它起个名字' }];
    _rwRenderFields();
    if (typeof toastMsg === 'function') toastMsg('先给它起个名字');
    rwGotoField('name');
    return false;
  }
  const list = (typeof getUserRecipes === 'function') ? getUserRecipes() : [];
  const others = list.filter(function (item) { return item.id !== raw.id; });
  const verdict = (typeof validateRecipe === 'function') ? validateRecipe(raw, others) : { ok: true, errors: [] };
  if (!verdict.ok) {
    recipeWorkshop.fieldErrors = (verdict.errors || []).map(function (message) {
      return { field: _rwLocalErrorField(message, raw), message: String(message) };
    });
    _rwRenderFields();
    _rwPushChat('phi', '还差几处才能入册：' + (verdict.errors || []).slice(0, 3).join('；'), { kind: 'warn' });
    _rwRenderChat();
    return false;
  }
  const normalized = (typeof normalizeRecipeInput === 'function' ? normalizeRecipeInput(raw) : raw) || raw;
  const existing = list.filter(function (item) { return item.id === normalized.id; })[0];
  if (existing) normalized.createdAt = existing.createdAt || normalized.createdAt;
  normalized.updatedAt = Date.now();
  const next = list.filter(function (item) { return item.id !== normalized.id; }).concat([normalized]);
  if (typeof setUserRecipes === 'function') setUserRecipes(next);
  recipeWorkshop.recipe = normalized;
  recipeWorkshop.savedName = normalized.name;
  recipeWorkshop.savedAt = Date.now();
  if (recipeWorkshop.origin === 'new') recipeWorkshop.origin = normalized.id;
  recipeWorkshop.fieldErrors = [];
  recipeWorkshop.persistMuted = true;    // 先静音再清：清完不能又被写回来
  _rwClearDraftStorage();
  _rwRenderAll();
  _rwPushChat('phi', '已经入册「' + normalized.name + '」，现在可以在添加面板里找到它，也可以直接「放到画布」。');
  _rwRenderChat();
  if (typeof toastMsg === 'function') toastMsg('配方「' + normalized.name + '」已入册');
  if (typeof _recipeRefreshAddPanel === 'function') _recipeRefreshAddPanel();
  return true;
}

function _rwFreePoint() {
  const nodes = _rwTopNodes();
  let maxX = null;
  let sumY = 0;
  let count = 0;
  nodes.forEach(function (node) {
    const x = Number(node && node.x);
    const y = Number(node && node.y);
    if (isFinite(x)) maxX = (maxX === null) ? x : Math.max(maxX, x);
    if (isFinite(y)) { sumY += y; count += 1; }
  });
  if (maxX === null) return { x: 0, y: 0 };
  return { x: Math.round(maxX + 280), y: Math.round(count ? sumY / count : 0) };
}

// 放到画布：没入册先自动入册，再建点＋按 wires 接上游连线。
// opts.keepOpen（C2，Φ 工具路径专用）：放完不关工坊——循环还要说总结，说完由
// 调用方自己 closeRecipeWorkshop({discard:true})。默认不传＝放完即关（手动档
// 行为零变化，冒烟钉死）。成功返回 true、失败返回 false（Φ 据此回灌工具结果）。
function rwPlaceOnCanvas(opts) {
  if (!recipeWorkshop) return false;
  if (!recipeWorkshop.savedName && !rwSaveRecipe()) return false;
  const recipe = _rwNormalized() || recipeWorkshop.recipe;
  if (typeof createRecipeNode !== 'function') {
    if (typeof toastMsg === 'function') toastMsg('画布还没准备好，先刷新一次');
    return false;
  }
  const point = _rwFreePoint();
  try {
    if (typeof addBlankNodePoint !== 'undefined' && addBlankNodePoint) {
      addBlankNodePoint.x = point.x;
      addBlankNodePoint.y = point.y;
    }
  } catch (e) { /* addBlankNodePoint 是全局 let，极端情况下取不到就按原点放 */ }
  const nodeId = createRecipeNode(recipe.id, recipe);
  if (!nodeId) {
    if (typeof toastMsg === 'function') toastMsg('放到画布失败');
    return false;
  }
  const wires = recipeWorkshop.wires || {};
  const sources = Object.keys(wires).filter(function (key) { return wires[key]; });
  let wired = 0;
  if (sources.length) {
    try {
      const gs = (typeof _graphState === 'function') ? _graphState() : null;
      if (gs) {
        gs.connections = Array.isArray(gs.connections) ? gs.connections : [];
        sources.forEach(function (sourceId, index) {
          gs.connections.push({
            from: String(sourceId),
            to: nodeId,
            fromPort: 'out-0',
            toPort: 'in-' + index,
            type: 'primary',
          });
          wired += 1;
        });
        if (typeof _saveGraphState === 'function') _saveGraphState(gs);
        if (typeof renderGraphCanvas === 'function') renderGraphCanvas();
      }
    } catch (e) {
      if (typeof console !== 'undefined') console.warn('workshop wire failed', e);
    }
  }
  if (!(opts && opts.keepOpen)) closeRecipeWorkshop({ discard: true });
  if (typeof toastMsg === 'function') {
    toastMsg('「' + String(recipe.name || '节点') + '」已放到画布' + (wired ? '，并接上了 ' + wired + ' 个上游' : ''));
  }
  return true;
}

function rwDiscardDraft() {
  if (!recipeWorkshop) return;
  const hasWork = !!(recipeWorkshop.savedName || String(_rwCurrentRecipe().name || '').trim());
  if (hasWork && typeof confirm === 'function' && !confirm('丢掉这份草稿？已经入册的配方不受影响。')) return;
  _rwClearDraftStorage();
  recipeWorkshop = null;
  if (recipeWorkshopOverlay) {
    recipeWorkshopOverlay.setAttribute('hidden', '');
    recipeWorkshopOverlay.removeAttribute('data-open');
  }
  if (typeof toastMsg === 'function') toastMsg('草稿已丢弃');
}

// ---- 入口：从配方库/画布节点进入工坊（P4）----
function openRecipeWorkshopForRecipe(recipeId) {
  const recipes = (typeof getUserRecipes === 'function') ? getUserRecipes() : [];
  const recipe = recipes.filter(function (item) { return item.id === recipeId; })[0];
  if (!recipe) {
    if (typeof toastMsg === 'function') toastMsg('配方不存在或已删除');
    return null;
  }
  return openRecipeWorkshop({ recipe: recipe, origin: recipe.id });
}

// 画布节点 → 工坊：**另存一份草稿**（计划 3.6「从画布另存草稿」）。原节点带着创建
// 时刻的快照、原配方也留在库里——工坊里改的是副本，撞了也不毁别人正在用的配方。
// 「改已有配方」走进配方管理列表的「工坊里改」（openRecipeWorkshopForRecipe）。
function openRecipeWorkshopForNode(nodeId) {
  const node = _rwTopNodes().filter(function (item) { return String(item.id) === String(nodeId); })[0];
  if (!node) return null;
  const recipe = node.recipe
    || (typeof getRecipeById === 'function' ? getRecipeById(node.recipeId) : null)
    || (typeof getUserRecipes === 'function' ? getUserRecipes().filter(function (item) { return item.id === node.recipeId; })[0] : null);
  if (!recipe) {
    if (typeof toastMsg === 'function') toastMsg('这个节点没带配方快照，拉不进来');
    return null;
  }
  const copy = JSON.parse(JSON.stringify(recipe));
  copy.id = 'recipe-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  copy.createdAt = Date.now();
  const opened = openRecipeWorkshop({ recipe: copy, origin: 'new' });
  _rwPushChat('phi', '把画布上「' + String(recipe.name || '这个节点') + '」的设置复制成了新草稿——原节点和原配方都不会变。');
  _rwRenderChat();
  return opened;
}

// ---- 导出（行内 onclick 与冒烟用）----
window.openRecipeWorkshop = openRecipeWorkshop;
window.closeRecipeWorkshop = closeRecipeWorkshop;
window.openRecipeWorkshopForRecipe = openRecipeWorkshopForRecipe;
window.openRecipeWorkshopForNode = openRecipeWorkshopForNode;
window.rwOpenFromModeChip = rwOpenFromModeChip;
window.rwOpenLegacyPreset = rwOpenLegacyPreset;
window.rwAsk = rwAsk;
window.rwUseExample = rwUseExample;
window.rwUndoAi = rwUndoAi;
window.rwJump = rwJump;
window.rwGotoField = rwGotoField;
window.rwEditName = rwEditName;
window.rwEditDesc = rwEditDesc;
window.rwEditBase = rwEditBase;
window.rwPickPalette = rwPickPalette;
window.rwEditColor = rwEditColor;
window.rwAddPort = rwAddPort;
window.rwRemovePort = rwRemovePort;
window.rwPortLabel = rwPortLabel;
window.rwPortType = rwPortType;
window.rwPortForm = rwPortForm;
window.rwToggleDynamic = rwToggleDynamic;
window.rwDynamicField = rwDynamicField;
window.rwEditPrompt = rwEditPrompt;
window.rwEditContentKind = rwEditContentKind;
window.rwEditChannel = rwEditChannel;
window.rwEditModelRole = rwEditModelRole;
window.rwEditAggregation = rwEditAggregation;
window.rwToggleAnalysis = rwToggleAnalysis;
window.rwClearOnGenerated = rwClearOnGenerated;
window.rwMaterialChanged = rwMaterialChanged;
window.rwTrialModelChanged = rwTrialModelChanged;
window.rwRunTrial = rwRunTrial;
window.rwQuickFix = rwQuickFix;
window.rwSaveRecipe = rwSaveRecipe;
window.rwPlaceOnCanvas = rwPlaceOnCanvas;
window.rwPlaceOnCanvasGated = rwPlaceOnCanvasGated;
window.rwDiscardDraft = rwDiscardDraft;
window.rwToggleWire = rwToggleWire;
window.rwStartFromCanvasNode = rwStartFromCanvasNode;
window.rwPullNode = rwPullNode;
// 一句话档（2026-10-22）与预览卡收起
window.rwSetMode = rwSetMode;
window.rwToggleCard = rwToggleCard;
window.rwSmartInputChanged = rwSmartInputChanged;
window.rwSmartKey = rwSmartKey;
window.rwSmartUseExample = rwSmartUseExample;
window.rwSmartFillSample = rwSmartFillSample;
window.rwSmartPickCanvasMaterial = rwSmartPickCanvasMaterial;
window.rwSmartGenerate = rwSmartGenerate;
window.rwSmartPlace = rwSmartPlace;
window.rwSmartTrial = rwSmartTrial;
window.rwSmartRefine = rwSmartRefine;
window.rwSmartReset = rwSmartReset;
// C1：Φ 自助调优循环
window.rwSmartAgentRun = rwSmartAgentRun;
window.rwSmartAgentCancel = rwSmartAgentCancel;
// 冒烟与后续会话用的内部探针（只读）
function _recipeWorkshopState() { return recipeWorkshop; }
window._recipeWorkshopState = _recipeWorkshopState;
// 冒烟用：清空状态与壳（顶层 let 的绑定不在 window 上，外部只能经函数清）
function _rwResetForSmoke() {
  recipeWorkshop = null;
  recipeWorkshopOverlay = null;
  recipeWorkshopBusy = false;
  recipeWorkshopRunSeq = 0;
  recipeWorkshopSaveTimer = null;
}
window._rwResetForSmoke = _rwResetForSmoke;
window._rwSteps = _rwSteps;
window._rwBuildWorkflowContext = _rwBuildWorkflowContext;
window._rwComputeOutputPorts = _rwComputeOutputPorts;
window._rwHumanizePath = _rwHumanizePath;
window._rwEmptyRecipe = _rwEmptyRecipe;
window._rwSyncRowsFromRecipe = _rwSyncRowsFromRecipe;
window._rwSaveDraftNow = _rwSaveDraftNow;
window._rwReadDraft = _rwReadDraft;
window._rwRequestDraft = _rwRequestDraft;
window.rwAutoTune = rwAutoTune;
window._rwJudgeOutput = _rwJudgeOutput;
window._rwJudgeHtml = _rwJudgeHtml;
window._rwRenderSmart = _rwRenderSmart;
window._rwSmartResultHtml = _rwSmartResultHtml;
window._rwChangedHuman = chopsHuman;
