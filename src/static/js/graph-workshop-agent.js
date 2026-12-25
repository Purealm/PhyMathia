// @ts-check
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
  /** @type {number | null} */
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
    // @ts-ignore — 可选兼容兜底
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
/** @type {any} */ (window)._rwChangedHuman = chopsHuman;
