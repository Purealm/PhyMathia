// @ts-check
// 拆自 settings.js（技能页：列/建/改/删/开关/试一条/导入）
// ====== 技能页（2026-11-16 skill 系统第 2 版：用户自己加技能）======
// 三条规矩：
// ① 内置技能可编辑——保存会写一份同 id 的用户副本（覆盖内置），随时能「恢复默认」；
// ② 正文原样拼进模型请求，所以有长度/条数上限，超限由服务端 400 回中文原因，直接展示；
// ③ 读写在服务端做账号隔离，前端只负责「列 / 建 / 改 / 删 / 开关 / 导入」，不参与判定。
// 第 5 版（2026-11-16 夜）：总开关 + 单条开关 + 导入 + 内置可改，状态见 _skillsPage。
const _skillsPage = {
  loaded: false, loading: false, error: '', message: '',
  items: [], byModule: {}, limits: { name: 40, desc: 256, body: 20000, skills: 40 }, draft: null,
  cardScopes: /** @type {Record<string, string>} */ ({}),
  tagLabels: /** @type {Record<string, string>} */ ({}),
  routerEnabled: true, counts: null,
  // 第 8 版：装进来的主流技能包普遍没写适用节点，这里攒「这次点了哪些节点」再提交
  // （键是 id，值是模块键数组；提交成功后清掉，跟着列表重载）
  scopeDraft: {},
  // 「试一条」的状态：question 存着是为了整页重画后输入框不丢字
  preview: { open: false, question: '', loading: false, data: null, error: '' },
  // 导入区：entries 是服务端解析出来的待确认条目（改名字/节点/id 都在本地先攒着）
  importer: { open: false, loading: false, error: '', text: '', entries: [], picked: {}, result: '' }
};
const SKILL_SCOPE_OPTIONS = [
  ['physics', '物理视角'], ['math', '数学视角'], ['graph', '知识图谱'],
  ['viz', '交互可视化'], ['socratic', '苏格拉底追问'], ['learn', '进阶学习']
];
const SKILL_CARD_EXTRA_OPTIONS = [
  ['analysis', '问题分析'], ['direct', '直接回答'], ['summary', 'AI 总结'],
  ['relation', '知识联系'], ['blank', '空白卡']
];
const SKILL_CARD_OPTIONS = SKILL_SCOPE_OPTIONS.concat(SKILL_CARD_EXTRA_OPTIONS);

function _settingsSkillCardOptions(extraCards) {
  const list = SKILL_CARD_OPTIONS.slice();
  if (typeof getUserRecipes === 'function') {
    (getUserRecipes() || []).forEach(r => {
      const rid = r && (r.id || r.key);
      if (rid) list.push(['custom:' + String(rid), '自定义配方：' + (r.name || rid)]);
    });
  }
  (extraCards || []).forEach(c => {
    const key = String(c || '');
    if (key.indexOf('custom:') === 0 && !list.some(pair => pair[0] === key)) list.push([key, key.slice(7)]);
  });
  return list;
}

function _settingsSkillTagsMap() {
  if (_skillsPage.tagLabels && Object.keys(_skillsPage.tagLabels).length) return _skillsPage.tagLabels;
  if (typeof SKILL_TAGS === 'object' && SKILL_TAGS) return SKILL_TAGS;
  return {};
}

function _settingsSkillTagOptions() {
  const map = _settingsSkillTagsMap();
  return Object.keys(map).map(k => [k, map[k]]);
}

function _settingsSkillCardLabels(cards) {
  const opts = _settingsSkillCardOptions(cards);
  return (cards || []).map(key => {
    const found = opts.filter(pair => pair[0] === key)[0];
    return found ? found[1] : key;
  }).join(' · ');
}

function _settingsSkillTagLabels(tags) {
  const map = _settingsSkillTagsMap();
  return (tags || []).map(key => map[key] || key).join(' · ');
}

function settingsSkillsLoad(force) {
  if (_skillsPage.loading) return;
  if (_skillsPage.loaded && !force) return;
  if (typeof fetch !== 'function') {
    _skillsPage.loaded = true;
    _skillsPage.error = '当前环境不能读取技能列表';
    return;
  }
  _skillsPage.loading = true;
  fetch('/api/skills')
    .then(resp => (resp.ok ? resp.json() : Promise.reject(new Error('HTTP ' + resp.status))))
    .then(data => {
      _skillsPage.items = Array.isArray(data.skills) ? data.skills : [];
      _skillsPage.byModule = (data.byModule && typeof data.byModule === 'object') ? data.byModule : {};
      if (data.limits) _skillsPage.limits = data.limits;
      if (data.cardScopes && typeof data.cardScopes === 'object') _skillsPage.cardScopes = data.cardScopes;
      if (data.tags && typeof data.tags === 'object') _skillsPage.tagLabels = data.tags;
      if (typeof _updateSkillFingerprintsFromItems === 'function') _updateSkillFingerprintsFromItems(_skillsPage.items);
      if (typeof data.enabled === 'boolean') _skillsPage.routerEnabled = data.enabled;
      _skillsPage.counts = (data.counts && typeof data.counts === 'object') ? data.counts : null;
      _skillsPage.loaded = true;
      _skillsPage.error = '';
    })
    .catch(err => {
      _skillsPage.loaded = true;
      _skillsPage.error = '技能列表读取失败（' + ((err && err.message) || '网络错误') + '）';
    })
    .then(() => {
      _skillsPage.loading = false;
      if (_settingsTab === 'skills') renderSettingsPage();
    });
}

function _settingsSkillScopeLabels(scope) {
  const map = {};
  SKILL_SCOPE_OPTIONS.forEach(pair => { map[pair[0]] = pair[1]; });
  return (scope || []).map(key => map[key] || key).join(' · ');
}

function _settingsSkillRowHtml(item) {
  const isUser = item.source === 'user' || (!item.builtin && item.source !== 'builtin');
  // 第 6 版：目录型（skills/<id>/）。
  // needsAdapt＝目录里只有上游原版 SKILL.md，缺 phymathia.md 适配层 → 看得见、用不上。
  const isDir = item.layout === 'dir';
  const needsAdapt = !!item.needsAdapt;
  // 第 8 版：主流技能包里没有「适用节点」这个概念，装进来往往缺 scope。
  // needsScope＝此刻完全没有生效（候选、投递都拿不到），但要人指定节点，不是去改文件。
  const needsScope = !!item.needsScope;
  const adapted = item.adapted !== false;
  const reviewStatus = item.reviewStatus || 'ok';
  const rawCards = Array.isArray(item.cards) && item.cards.length ? item.cards : (item.scope || []);
  const tags = [];
  if (item.overridden) tags.push('改过的内置');
  else if (item.builtin) tags.push('内置');
  else tags.push('自建');
  if (isDir) tags.push('目录型');
  // 原版 SKILL.md 直接可用（没有本地适配层）：正文会带一句宿主能力声明
  if (isDir && !adapted && !needsAdapt) tags.push('原版直用');
  // 开关状态不再做成「已启用/已关闭」徽标或按钮字样：滑块颜色＋整行降透明度已经说明（2026-11-17 用户拍板）
  const badges = tags.map((text, index) => {
    const dim = index === 0 && item.builtin && !item.overridden;
    return '<span style="margin-left:6px;font-size:11px;opacity:' + (dim ? '.7' : '.85') + ';'
      + 'border:1px solid var(--border);border-radius:var(--r-pill);padding:0 6px">' + _settingsEsc(text) + '</span>';
  }).join('');
  // 「待适配 / 超限 / 待指定」必须显眼：它不是状态瑕疵，而是「这条技能此刻完全没有生效」
  const reviewBadge = reviewStatus === 'pending_confirm'
    ? '<span style="margin-left:6px;font-size:11px;color:var(--accent);border:1px solid var(--accent);border-radius:var(--r-pill);padding:0 6px">待确认</span>'
    : (reviewStatus === 'needs_adapt'
      ? '<span style="margin-left:6px;font-size:11px;color:var(--accent);border:1px solid var(--accent);border-radius:var(--r-pill);padding:0 6px">待适配</span>'
      : '');
  const warn = (needsAdapt || (needsScope && reviewStatus === 'ok'))
    ? '<span style="margin-left:6px;font-size:11px;color:var(--accent);'
      + 'border:1px solid var(--accent);border-radius:var(--r-pill);padding:0 6px">'
      + (needsAdapt ? (item.oversize ? '正文超限' : '缺正文') : '待指定节点') + '</span>'
    : '';
  const id = _settingsEsc(item.id);
  // 开关＝模型列表同款滑块（settings-model-switch），2026-11-17 用户拍板：不要「已启用/已关闭」字样按钮
  const toggle = '<label class="settings-model-switch"'
    + ' title="' + (item.enabled ? '不再让任何节点用它' : '重新让它参与判定') + '">'
    + '<input type="checkbox" role="switch" aria-label="启用该技能"' + (item.enabled ? ' checked' : '')
    + ' onchange="settingsSkillToggle(\'' + id + '\', ' + (item.enabled ? 'false' : 'true') + ')">'
    + '<span class="settings-switch-track"><span class="settings-switch-knob"></span></span>'
    + '</label>';
  // 目录型不给「编辑」：改的是目录里的 phymathia.md，设置页存不进去（后端会拒，避免用户白改）
  const edit = (needsAdapt || isDir)
    ? ''
    : '<button type="button" class="settings-hk-reset" onclick="settingsSkillEdit(\'' + id + '\')">编辑</button>';
  // 自建/改过的内置能删；纯内置只能关（它随程序发布）；目录型只能去文件管理器删整个文件夹
  const del = (!isDir && isUser)
    ? '<button type="button" class="settings-hk-reset" onclick="settingsSkillDelete(\'' + id + '\', '
      + (item.overridden ? 'true' : 'false') + ')">' + (item.overridden ? '恢复默认' : '删除') + '</button>'
    : '';
  const tagsText = (item.tags && item.tags.length) ? ' · 用途：' + _settingsSkillTagLabels(item.tags) : '';
  const scopeText = (rawCards && rawCards.length)
    ? _settingsSkillCardLabels(rawCards)
    : (needsScope || reviewStatus !== 'ok' ? '未指定' : '未挂节点');
  const where = isDir && item.dir ? ' · 目录 ' + _settingsEsc(item.dir) + '/' : '';
  let hint = '';
  if (reviewStatus === 'pending_confirm') {
    const sug = item.suggestedScope || {};
    const sugText = (sug.cards && sug.cards.length ? _settingsSkillCardLabels(sug.cards) : '')
      + (sug.tags && sug.tags.length ? ((sug.cards && sug.cards.length) ? ' · ' : '') + _settingsSkillTagLabels(sug.tags) : '');
    hint = '<div style="font-size:11px;margin-top:3px;color:var(--accent);line-height:1.5">'
      + '导入后先进「待确认」，目前不会自动挂载到任何卡片（可在下方「试一条」预览效果）。确认适用范围后正式生效。'
      + (sugText ? '建议范围：' + _settingsEsc(sugText) : '')
      + '</div>';
  } else if (reviewStatus === 'needs_adapt') {
    const sug = item.suggestedScope || {};
    const hasSug = (sug.cards && sug.cards.length) || (sug.tags && sug.tags.length);
    hint = '<div style="font-size:11px;margin-top:3px;color:var(--accent);line-height:1.5">'
      + '原适用范围无法识别'
      + (item.rawScope ? '（原值：' + _settingsEsc(String(item.rawScope)) + '）' : '')
      + '，当前不会自动挂载。请点「编辑」改勾适用卡片/标签后保存；'
      + (hasSug ? '也可直接点「确认生效」采用识别出的可用范围。' : '勾选范围后再确认。')
      + '</div>';
  } else if (needsScope && !item.oversize) {
    // 第 8 版：不让人去改别人的文件——选完写进 skills_state.json，md 一个字节不动
    const draft = _settingsSkillScopeDraft(item.id);
    const chips = SKILL_SCOPE_OPTIONS.map(pair => {
      const on = draft.indexOf(pair[0]) >= 0;
      return '<button type="button" class="settings-hk-reset" style="font-size:11px;'
        + (on ? 'border-color:var(--accent);color:var(--accent);' : '')
        + '" onclick="settingsSkillScopePick(\'' + id + '\',\'' + pair[0] + '\')">'
        + _settingsEsc(pair[1]) + '</button>';
    }).join('');
    hint = '<div style="font-size:11px;margin-top:3px;color:var(--accent);line-height:1.5">'
      + '这条没有声明适用节点，所以现在不会被任何节点用上。选一个或多个节点后点「用这几个」'
      + '——只记在本机，不改动它的文件。</div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;align-items:center">'
      + chips
      + (draft.length
        ? '<button type="button" class="settings-hk-reset" style="font-size:11px;color:var(--accent);'
          + 'border-color:var(--accent)" onclick="settingsSkillScopeSave(\'' + id + '\')">用这几个</button>'
        : '')
      + '</div>';
  } else if (needsAdapt) {
    hint = '<div style="font-size:11px;margin-top:3px;color:var(--accent);line-height:1.5">'
      + (item.oversize
        ? '正文超过上限（' + (_skillsPage.limits.body || 20000) + ' 字），不会注入——请精简后重存。'
        : '这个入口文件里没有可用的正文，所以不会注入。')
      + '</div>';
  } else if (item.shadowed) {
    hint = '<div style="font-size:11px;margin-top:3px;opacity:.7;line-height:1.5">'
      + '账号目录里的 ' + _settingsEsc(item.shadowed.dir || '同名目录') + '/ 只有原版入口，'
      + '缺 phymathia.md，已按上面这份适配版生效。</div>';
  } else if (isDir && isUser) {
    hint = '<div style="font-size:11px;margin-top:3px;opacity:.55">要删就在文件管理器里删掉整个目录，'
      + '设置页不代删（里面可能有你放进去的参考资料）。</div>';
  }
  return '<div style="display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-bottom:1px solid var(--border)'
    + (item.enabled ? '' : ';opacity:.62') + '">'
    + '<div style="flex:1;min-width:0">'
    + '<div style="font-size:13px;color:var(--text-primary)">' + _settingsEsc(item.name) + badges + reviewBadge + warn + '</div>'
    + '<div style="font-size:12px;opacity:.75;margin-top:2px">' + _settingsEsc(item.desc || '（没有描述）') + '</div>'
    + '<div style="font-size:11px;opacity:.55;margin-top:2px">id：' + id
    + ' · 适用：' + _settingsEsc(scopeText) + _settingsEsc(tagsText) + ' · 正文 ' + (item.chars || 0) + ' 字' + where + '</div>'
    + hint
    + '</div><div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end">'
    + (reviewStatus !== 'ok'
      ? '<button type="button" class="settings-hk-resetall" onclick="settingsSkillConfirm(\'' + id + '\')">确认生效</button>'
      : '')
    + toggle + (reviewStatus !== 'ok' && isDir ? '' : edit) + del + '</div></div>';
}

// 按节点分组（2026-11-16 第 4 步）：接口一直在回 byModule，前端原先平铺没用上。
// 一条技能勾了几个节点，就在几个组里各出现一次——这正是它真实的生效范围（每个节点
// 生成时各挂一次），合并成一行反而看不出「这个节点上有哪些候选」。
// 2026-11-17 用户拍板：开关不挪位置——关掉的条目留在原节点组里（整行降透明度＋滑块
// 变灰已经说明它不在候选里），不再单独归「已关闭」组挪到页底（第 5 版的做法，当天即废）。
// 后端 byModule 只回开着的（skill_registry.list_for_ui 分组只算开着的），前端把
// 关掉条目按 scope 补回原组；组内顺序一律跟 items 全表走（服务端顺序开/关不重排），
// 不然关一条会把它挤到组尾，等于换了个位置。
// 纯函数：传 items/byModule 就能算，不依赖页面状态（冒烟直接用样本喂它）。
function _settingsSkillGroups(items, byModule) {
  const list = Array.isArray(items) ? items : [];
  // 旧接口/异常时按 scope 现算一份，别让整页退化成「没有分组」；后端有就拷一份再补
  const map = {};
  if (byModule && typeof byModule === 'object' && Object.keys(byModule).length) {
    for (const key in byModule) map[key] = byModule[key].slice();
  } else {
    list.forEach(item => {
      (item.scope || []).forEach(key => { (map[key] = map[key] || []).push(item.id); });
    });
  }
  list.forEach(item => {
    if (item.enabled !== false) return;
    (item.scope || []).forEach(key => {
      if ((map[key] || []).indexOf(item.id) < 0) (map[key] = map[key] || []).push(item.id);
    });
  });
  const groups = SKILL_SCOPE_OPTIONS.map(pair => ({
    key: pair[0],
    label: pair[1],
    items: list.filter(item => (map[pair[0]] || []).indexOf(item.id) >= 0)
  })).filter(group => group.items.length);
  const emptyLabels = SKILL_SCOPE_OPTIONS
    .filter(pair => !(map[pair[0]] || []).length)
    .map(pair => pair[1]);
  const disabled = list.filter(item => item.enabled === false);
  return {
    groups: groups,
    emptyLabels: emptyLabels,
    known: list.length,
    disabled: disabled,
    active: list.length - disabled.length,
    total: list.length
  };
}

function _settingsSkillRowsHtml() {
  if (_skillsPage.error) return '<div class="settings-note">' + _settingsEsc(_skillsPage.error) + '</div>';
  if (!_skillsPage.items.length) {
    return '<div class="settings-note">还没有技能：新建一条，或导入现成的 .md。</div>';
  }
  const split = _settingsSkillGroups(_skillsPage.items, _skillsPage.byModule);
  let html = '<div class="settings-note" style="font-size:11px">一条技能挂了几个节点，就在几个组里各出现一次。</div>'
    // 用户是外行，这里把「怎么装一个现成技能包」直接写出来（第 6 版目录型）
    + '<div class="settings-note" style="font-size:11px;margin-top:6px">'
    + '装现成的技能包：把整个文件夹放进 <code>data/users/&lt;账号&gt;/skills/</code>，'
    + '再往里放一份 <code>phymathia.md</code>（本项目格式，见内置 anatomy 那份的样子）；'
    + '存盘即生效，不用重启。只有原版 <code>SKILL.md</code> 的会标「待适配」，不会注入。'
    + '</div>';
  if (split.groups.length) {
    html += split.groups.map(group => '<div style="margin-top:14px">'
      + '<div style="display:flex;align-items:baseline;gap:8px;margin-bottom:2px">'
      + '<span style="font-size:13px;font-weight:700;color:var(--text-primary)">' + _settingsEsc(group.label) + '</span>'
      + '<span style="font-size:11px;opacity:.55">' + group.items.length + ' 条</span></div>'
      + group.items.map(_settingsSkillRowHtml).join('')
      + '</div>').join('');
  } else {
    // 组空只可能是「条目的 scope 不含已知节点」（关掉的也留在组里，见 _settingsSkillGroups）
    html += '<div class="settings-note">这些技能没有挂到任何已知节点。</div>';
  }
  html += split.emptyLabels.length
    ? '<div class="settings-note" style="font-size:11px;margin-top:12px">还没有技能可挂的节点：'
      + _settingsEsc(split.emptyLabels.join(' · ')) + '</div>'
    : '';
  return html;
}

function _settingsSkillEditorHtml() {
  const draft = _skillsPage.draft || {};
  const editing = !!draft.id;
  const draftCards = Array.isArray(draft.cards) ? draft.cards : (draft.scope || []);
  const draftTags = Array.isArray(draft.tags) ? draft.tags : [];
  const checks = _settingsSkillCardOptions(draftCards).map(pair => {
    const on = draftCards.indexOf(pair[0]) >= 0;
    return '<label style="display:inline-flex;align-items:center;gap:4px;margin:0 12px 6px 0;font-size:12px">'
      + '<input type="checkbox" class="skillScope skillCards" value="' + _settingsEsc(pair[0]) + '"' + (on ? ' checked' : '') + '>'
      + _settingsEsc(pair[1]) + '</label>';
  }).join('');
  const tagChecks = _settingsSkillTagOptions().map(pair => {
    const on = draftTags.indexOf(pair[0]) >= 0;
    return '<label style="display:inline-flex;align-items:center;gap:4px;margin:0 12px 6px 0;font-size:12px">'
      + '<input type="checkbox" class="skillTag" value="' + _settingsEsc(pair[0]) + '"' + (on ? ' checked' : '') + '>'
      + _settingsEsc(pair[1]) + '</label>';
  }).join('');
  return '<div style="border:1px solid var(--border);border-radius:10px;padding:12px;margin:10px 0 16px">'
    + '<div style="font-size:13px;margin-bottom:8px">' + (editing ? '编辑技能' : '新建技能') + '</div>'
    + (editing
      ? '<div class="settings-note" style="font-size:11px;margin-bottom:8px">'
        + (draft.source === 'builtin'
          ? '内置技能：保存会生成你的副本，原版不动，可随时「恢复默认」。'
          : (draft.overridden
            ? '这是覆盖内置的副本，可「恢复默认」退回原版。'
            : '保存后下一次提问生效。'))
        + '</div>'
      : '')
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    + '<input id="skillDraftName" class="settings-hk-search" style="flex:1;min-width:160px" placeholder="技能名，例如 受力分析七步" value="' + _settingsEsc(draft.name || '') + '">'
    + '<input id="skillDraftId" class="settings-hk-search" style="flex:1;min-width:160px" placeholder="id：小写字母/数字/连字符，建好不可改" value="' + _settingsEsc(draft.id || '') + '"' + (editing ? ' readonly' : '') + '>'
    + '</div>'
    + '<input id="skillDraftDesc" class="settings-hk-search" style="width:100%;margin-top:8px" placeholder="一句话：什么题用它" value="' + _settingsEsc(draft.desc || '') + '">'
    + '<div style="margin-top:10px;font-size:12px;opacity:.75">给哪些卡片用（第一层：卡片类型/自定义配方；与用途标签至少选一项）：</div>'
    + '<div style="margin-top:4px">' + checks + '</div>'
    + '<div style="margin-top:8px;font-size:12px;opacity:.75">或按用途标签匹配（第二层：13 个用途标签）：</div>'
    + '<div style="margin-top:4px">' + tagChecks + '</div>'
    + '<div style="margin-top:6px;font-size:12px;opacity:.75">正文（会原样交给模型）：</div>'
    + '<textarea id="skillDraftBody" style="width:100%;min-height:180px;margin-top:4px;background:transparent;color:var(--text-primary);border:1px solid var(--border);border-radius:8px;padding:8px;font-size:12px;line-height:1.6" placeholder="写清三件事：什么情况适用、按什么步骤做、哪些做法算不合格">' + _settingsEsc(draft.body || '') + '</textarea>'
    + '<div style="display:flex;gap:8px;margin-top:8px;align-items:center">'
    + '<button type="button" class="settings-hk-resetall" onclick="settingsSkillSave()">保存</button>'
    + '<button type="button" class="settings-hk-reset" onclick="settingsSkillCancel()">取消</button>'
    + '<span style="font-size:11px;opacity:.6">正文最多 ' + _skillsPage.limits.body + ' 字</span>'
    + '</div>'
    + _settingsSkillPreviewHtml()
    + '</div>';
}

// ====== 试一条（2026-11-16 第 3 版）======
// 只回答「会不会进候选卡 / 注入多少字 / 注入什么」，不跑模型、不花额度。
// 判定口径以**已保存**的技能为准（服务端读的是磁盘），所以提示里要说清「先保存再试」。
function _settingsSkillPreviewHtml() {
  const st = /** @type {any} */ (_skillsPage.preview || {});
  let body = '<div class="settings-note" style="font-size:12px">只算会不会进候选，不花额度；以已保存的版本为准，先保存再试。</div>'
    + '<div style="display:flex;gap:8px;margin-top:8px">'
    + '<input id="skillPreviewQuestion" class="settings-hk-search" style="flex:1;min-width:160px" placeholder="例如：四冲程发动机怎么工作" value="' + _settingsEsc(st.question || '') + '" oninput="settingsSkillPreviewInput(this.value)">'
    + '<button type="button" class="settings-hk-resetall" onclick="settingsSkillPreview()">试一条</button>'
    + '</div>';
  if (st.loading) body += '<div class="settings-note" style="font-size:12px;margin-top:8px">正在试…</div>';
  else if (st.error) body += '<div class="settings-note" style="font-size:12px;margin-top:8px;color:var(--accent)">' + _settingsEsc(st.error) + '</div>';
  else if (st.data) body += _settingsSkillPreviewResultHtml(st.data);
  return '<details class="skill-preview" style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px"'
    + (st.open ? ' open' : '') + ' ontoggle="settingsSkillPreviewToggle(this.open)">'
    + '<summary style="cursor:pointer;font-size:12px;opacity:.8">试一条：会不会被挂上、注入多少字</summary>'
    + '<div style="padding-top:8px">' + body + '</div></details>';
}

function _settingsSkillPreviewResultHtml(data) {
  const modules = (data.modules || []).map(key => {
    const pair = SKILL_SCOPE_OPTIONS.filter(item => item[0] === key)[0];
    return pair ? pair[1] : key;
  });
  const candidates = data.candidates || [];
  let html = '<div style="margin-top:10px;font-size:12.5px">'
    + '<b>候选 ' + candidates.length + ' 条</b>'
    + (candidates.length ? ' · 挂上共注入 <b>' + (data.totalChars || 0) + '</b> 字' : '')
    + '</div>'
    + '<div style="font-size:11px;opacity:.6;margin-top:2px">认出节点：' + _settingsEsc(modules.join(' · ') || '无') + '</div>';
  // 正在编辑的这条到底进没进候选——这是「试一条」最直接的答案
  const editingId = (_skillsPage.draft && _skillsPage.draft.id) || '';
  if (editingId) {
    const hit = candidates.some(item => item.id === editingId);
    html += '<div style="font-size:12px;margin-top:6px;color:' + (hit ? 'var(--accent)' : 'inherit') + '">'
      + (hit ? '这条（' + _settingsEsc(editingId) + '）会在候选里。'
             : '这条（' + _settingsEsc(editingId) + '）不在候选里：节点对不上，或被别的技能挤掉。')
      + '</div>';
  }
  html += candidates.map(item => {
    return '<div style="border-top:1px solid var(--border);padding:8px 0">'
      + '<div style="font-size:12px;color:var(--text-primary)">' + _settingsEsc(item.name)
      + '<span style="margin-left:6px;font-size:11px;opacity:.55">id：' + _settingsEsc(item.id) + '</span></div>'
      + '<div style="font-size:11px;opacity:.65;margin-top:2px">挂到：' + _settingsEsc((item.usableLabels || []).join(' · '))
      + ' · 注入 ' + (item.chars || 0) + ' 字</div>'
      + '<details style="margin-top:4px"><summary style="cursor:pointer;font-size:11px;opacity:.7">看实际注入的正文</summary>'
      + '<pre style="white-space:pre-wrap;word-break:break-word;font-size:11px;line-height:1.6;opacity:.85;'
      + 'border:1px solid var(--border);border-radius:8px;padding:8px;margin-top:4px;max-height:260px;overflow:auto">'
      + _settingsEsc(item.text || '') + '</pre></details></div>';
  }).join('');
  const notes = (data.notes || []).map(line => '<div style="font-size:11px;opacity:.6;margin-top:4px">' + _settingsEsc(line) + '</div>').join('');
  return html + notes;
}

function settingsSkillPreviewInput(value) {
  if (!_skillsPage.preview) _skillsPage.preview = { open: true, question: '', loading: false, data: null, error: '' };
  _skillsPage.preview.question = String(value || '');
}

function settingsSkillPreviewToggle(open) {
  if (!_skillsPage.preview) return;
  _skillsPage.preview.open = !!open;
}

function settingsSkillPreview() {
  if (!_skillsPage.preview) _skillsPage.preview = { open: true, question: '', loading: false, data: null, error: '' };
  const st = _skillsPage.preview;
  const box = document.getElementById('skillPreviewQuestion');
  const question = String((box && /** @type {HTMLInputElement} */ (box).value) || st.question || '').trim();
  if (!question) {
    st.error = '先写一个问题，例如「四冲程发动机怎么工作」';
    st.data = null;
    st.open = true;
    renderSettingsPage();
    return;
  }
  st.question = question;
  st.loading = true;
  st.error = '';
  st.data = null;
  st.open = true;
  renderSettingsPage();
  fetch('/api/skills/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: question })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '预览失败');
      st.data = result.data;
    })
    .catch(err => {
      st.error = '试不了：' + ((err && err.message) || '网络错误');
      st.data = null;
    })
    .then(() => {
      st.loading = false;
      if (_settingsTab === 'skills') renderSettingsPage();
    });
}

function _settingsPageSkills() {
  if (!_skillsPage.loaded) {
    settingsSkillsLoad();
    return '<div class="settings-page-title">技能</div><div class="settings-note">正在读取技能列表…</div>';
  }
  const msg = _skillsPage.message
    ? '<div class="settings-note" style="color:var(--accent)">' + _settingsEsc(_skillsPage.message) + '</div>' : '';
  const counts = _skillsPage.counts || {};
  const userCount = typeof counts.user === 'number' ? counts.user : _skillsPage.items.filter(i => i.source === 'user').length;
  const offCount = typeof counts.disabled === 'number' ? counts.disabled : _skillsPage.items.filter(i => i.enabled === false).length;
  const routerOn = _skillsPage.routerEnabled !== false;
  return '<div class="settings-page-title">技能</div>'
    + '<div class="settings-note">技能是「做法」：提问时自动挂到合适的节点，生成时才把正文交给它。</div>'
    + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 0;padding:10px 12px;'
    + 'border:1px solid var(--border);border-radius:10px">'
    + '<label class="settings-model-switch" title="技能总开关">'
    + '<input type="checkbox" role="switch" aria-label="技能总开关"' + (routerOn ? ' checked' : '')
    + ' onchange="settingsSkillToggleRouter()">'
    + '<span class="settings-switch-track"><span class="settings-switch-knob"></span></span>'
    + '</label>'
    + '<span style="font-size:13px;color:var(--text-primary)">总开关</span>'
    + '<span style="font-size:12px;opacity:.7;flex:1;min-width:180px">'
    + (routerOn ? '关掉后所有技能都不参与判定。' : '现在没有任何技能会被挂上。')
    + '</span></div>'
    + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0">'
    + '<button type="button" class="settings-hk-resetall" onclick="settingsSkillNew()">新建技能</button>'
    + '<button type="button" class="settings-hk-reset" onclick="settingsSkillImportOpen()">导入技能</button>'
    + '<button type="button" class="settings-hk-reset" onclick="settingsSkillExport()">导出技能</button>'
    + '<span style="font-size:12px;opacity:.6">自建 ' + userCount + ' / ' + _skillsPage.limits.skills + ' 条'
    + (offCount ? ' · 已关闭 ' + offCount + ' 条' : '') + '</span></div>'
    + msg
    + (_skillsPage.draft ? _settingsSkillEditorHtml() : '')
    + (_skillsPage.importer.open ? _settingsSkillImportHtml() : '')
    + _settingsSkillRowsHtml();
}

// ====== 总开关 / 单条开关（2026-11-16 第 5 版）======
function settingsSkillToggleRouter() {
  if (_settingsGuard && _settingsGuard()) return;
  const next = _skillsPage.routerEnabled === false; // 取反
  _skillsPage.routerEnabled = next;
  _skillsPage.message = next ? '正在打开技能路由…' : '正在关闭技能路由…';
  renderSettingsPage();
  fetch('/api/skills/router', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: next })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '保存失败');
      _skillsPage.routerEnabled = result.data.enabled !== false;
      _skillsPage.message = _skillsPage.routerEnabled ? '技能路由已打开' : '技能路由已关闭';
      if (result.data && result.data.notes) _skillsPage.message += ' ' + result.data.notes;
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.routerEnabled = !next;
      _skillsPage.message = '总开关保存失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

// ====== 指定适用节点（第 8 版，2026-11-17）======
// 主流技能包没有「适用节点」字段，装进来普遍缺 scope。旧规则会把它们整条丢掉（悄悄不生效），
// 现在列表里给一条「待指定节点」，人点几个节点再提交，结果写 skills_state.json——
// 不改动别人的 md（那份文件升级时还要用），卸载不会把人家的内容改脏。

function _settingsSkillScopeDraft(id) {
  if (!_skillsPage.scopeDraft || typeof _skillsPage.scopeDraft !== 'object') _skillsPage.scopeDraft = {};
  if (!Array.isArray(_skillsPage.scopeDraft[id])) _skillsPage.scopeDraft[id] = [];
  return _skillsPage.scopeDraft[id];
}

function settingsSkillScopePick(id, key) {
  if (_settingsGuard && _settingsGuard()) return;
  const draft = _settingsSkillScopeDraft(id);
  const at = draft.indexOf(key);
  if (at >= 0) draft.splice(at, 1);
  else draft.push(key);
  _skillsPage.scopeDraft[id] = draft;
  renderSettingsPage();
}

function settingsSkillScopeSave(id) {
  if (_settingsGuard && _settingsGuard()) return;
  const draft = _settingsSkillScopeDraft(id).slice();
  if (!draft.length) return;
  const item = (_skillsPage.items || []).find(row => row.id === id);
  _skillsPage.message = '正在保存适用节点…';
  renderSettingsPage();
  fetch('/api/skills/scope', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id, scope: draft })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '保存失败');
      const labels = _settingsSkillScopeLabels((result.data && result.data.scope) || draft);
      _skillsPage.message = '已指定：' + ((item && item.name) || id) + ' → ' + labels;
      if (_skillsPage.scopeDraft) delete _skillsPage.scopeDraft[id];
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.message = '保存适用节点失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

function settingsSkillToggle(id, on) {
  if (_settingsGuard && _settingsGuard()) return;
  const item = (_skillsPage.items || []).find(row => row.id === id);
  _skillsPage.message = on ? ('正在启用 ' + id + '…') : ('正在关闭 ' + id + '…');
  renderSettingsPage();
  fetch('/api/skills/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id, enabled: !!on })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '保存失败');
      _skillsPage.message = (on ? '已启用：' : '已关闭：') + ((item && item.name) || id);
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.message = '开关保存失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

// ====== 导入（2026-11-16 第 5 版）======
// 两步：① 选文件/粘贴 → 服务端解析成条目（`dryRun`，不落盘）；② 在这里改名字/id/节点、
// 勾掉不要的，再点「导入」才真正写盘。解析规则只在 Python 一份（skill_registry.parse_import），
// 前端不抄第二套，否则「导入看到的」和「保存后的」会分叉。
function _settingsSkillImportHtml() {
  const st = _skillsPage.importer;
  let body = '<div class="settings-note" style="font-size:12px">'
    + '支持 .md / .txt，一次最多 ' + 20 + ' 条；无 front-matter 会自动猜（导入前可改）；同 id 覆盖已有条目（含内置）。</div>'
    + '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">'
    + '<input type="file" id="skillImportFiles" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple'
    + ' onchange="settingsSkillImportFiles(this)" style="font-size:12px;max-width:100%">'
    + '<span style="font-size:11px;opacity:.6">选完自动解析</span></div>'
    + '<div style="margin-top:10px;font-size:12px;opacity:.75">或者直接粘贴一段 md：</div>'
    + '<textarea id="skillImportText" style="width:100%;min-height:110px;margin-top:4px;background:transparent;'
    + 'color:var(--text-primary);border:1px solid var(--border);border-radius:8px;padding:8px;font-size:12px;'
    + 'line-height:1.6" placeholder="---&#10;id: my-skill&#10;name: 我的技能&#10;desc: 什么题用它&#10;scope: physics&#10;---&#10;&#10;正文…"'
    + ' oninput="settingsSkillImportTextInput(this.value)">' + _settingsEsc(st.text || '') + '</textarea>'
    + '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">'
    + '<button type="button" class="settings-hk-resetall" onclick="settingsSkillImportParse()">' + (st.loading ? '正在解析…' : '解析粘贴内容') + '</button>'
    + '<button type="button" class="settings-hk-reset" onclick="settingsSkillImportClose()">收起</button>'
    + (st.entries.length ? '<button type="button" class="settings-hk-reset" onclick="settingsSkillImportReset()">清空结果</button>' : '')
    + '</div>';
  if (st.error) body += '<div class="settings-note" style="font-size:12px;margin-top:8px;color:var(--accent)">' + _settingsEsc(st.error) + '</div>';
  if (st.result) body += '<div class="settings-note" style="font-size:12px;margin-top:8px;color:var(--accent)">' + _settingsEsc(st.result) + '</div>';
  if (st.entries.length) {
    const picked = _settingsSkillImportPicked().length;
    body += '<div style="margin-top:12px;border-top:1px solid var(--border);padding-top:8px">'
      + '<div style="font-size:12px;opacity:.75">解析出 ' + st.entries.length + ' 条，勾选要导入的：</div>'
      + st.entries.map(_settingsSkillImportEntryHtml).join('')
      + '<div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">'
      + '<button type="button" class="settings-hk-resetall" id="skillImportConfirmBtn" onclick="settingsSkillImportConfirm()">导入选中的 ' + picked + ' 条</button>'
      + '<span style="font-size:11px;opacity:.6">导入后先进「待确认」，确认后正式生效</span></div></div>';
  }
  return '<div style="border:1px solid var(--border);border-radius:10px;padding:12px;margin:10px 0 16px">'
    + '<div style="font-size:13px;margin-bottom:6px">导入技能</div>' + body + '</div>';
}

function _settingsSkillImportEntryHtml(entry, index) {
  const st = _skillsPage.importer;
  const picked = !!st.picked[index];
  const head = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    + '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-primary)">'
    + '<input type="checkbox"' + (picked ? ' checked' : '') + (entry.ok ? '' : ' disabled')
    + ' onchange="settingsSkillImportPick(' + index + ', this.checked)">'
    + _settingsEsc(entry.filename || entry.name || ('条目 ' + (index + 1))) + '</label>'
    + '<span style="font-size:11px;opacity:.55">正文 ' + (entry.chars || 0) + ' 字</span>'
    + (entry.conflict
      ? '<span style="font-size:11px;color:var(--accent)">会覆盖现有「'
        + _settingsEsc(entry.conflictName || entry.id) + '」（' + (entry.conflict === 'builtin' ? '内置' : '自建') + '）</span>'
      : '');
  if (!entry.ok) {
    return '<div style="border-top:1px solid var(--border);padding:10px 0">' + head
      + '<div style="font-size:11px;color:var(--accent);margin-top:4px">'
      + _settingsEsc((entry.problems || ['解析失败']).join('；')) + '</div></div>';
  }
  const entryCards = Array.isArray(entry.cards) ? entry.cards : (entry.scope || []);
  const scopes = _settingsSkillCardOptions(entryCards).map(pair => {
    const on = entryCards.indexOf(pair[0]) >= 0;
    return '<label style="display:inline-flex;align-items:center;gap:4px;margin:0 10px 4px 0;font-size:12px">'
      + '<input type="checkbox"' + (on ? ' checked' : '')
      + ' onchange="settingsSkillImportScope(' + index + ', \'' + pair[0] + '\', this.checked)">'
      + _settingsEsc(pair[1]) + '</label>';
  }).join('');
  const field = (key, value, placeholder, width) =>
    '<input value="' + _settingsEsc(value || '') + '" placeholder="' + _settingsEsc(placeholder) + '"'
    + ' class="settings-hk-search" style="' + width + '"'
    + ' oninput="settingsSkillImportField(' + index + ', \'' + key + '\', this.value)">';
  return '<div style="border-top:1px solid var(--border);padding:10px 0">' + head
    + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
    + field('name', entry.name, '技能名', 'flex:1;min-width:150px')
    + field('id', entry.id, 'id（小写字母/数字/连字符）', 'flex:1;min-width:170px')
    + '</div>'
    + field('desc', entry.desc, '一句话：什么题用它', 'width:100%;margin-top:6px')
    + '<div style="margin-top:8px;font-size:12px;opacity:.7">给哪些卡片用（导入后先待确认，确认后生效）：</div>'
    + '<div style="margin-top:2px">' + scopes + '</div>'
    + ((entry.tags || []).length
      ? '<div style="font-size:11px;opacity:.65;margin-top:2px">用途标签：' + _settingsEsc(_settingsSkillTagLabels(entry.tags)) + '</div>' : '')
    + ((entry.warnings || []).length
      ? '<div style="font-size:11px;opacity:.6;margin-top:2px">' + _settingsEsc(entry.warnings.join('；')) + '</div>' : '')
    + '</div>';
}

function settingsSkillImportOpen() {
  if (_settingsGuard && _settingsGuard()) return;
  _skillsPage.importer.open = true;
  _skillsPage.importer.error = '';
  _skillsPage.message = '';
  renderSettingsPage();
}

function settingsSkillImportClose() {
  const st = _skillsPage.importer;
  st.open = false;
  st.error = '';
  st.entries = [];
  st.picked = {};
  st.text = '';
  st.result = '';
  renderSettingsPage();
}

function settingsSkillImportTextInput(value) {
  _skillsPage.importer.text = String(value || '');
}

function settingsSkillImportReset() {
  const st = _skillsPage.importer;
  st.entries = [];
  st.picked = {};
  st.error = '';
  st.result = '';
  st.text = '';
  renderSettingsPage();
}

function settingsSkillImportFiles(input) {
  if (_settingsGuard && _settingsGuard()) return;
  const st = _skillsPage.importer;
  const files = Array.prototype.slice.call((input && input.files) || []);
  if (!files.length) return;
  if (files.length > 20) {
    st.error = '一次最多导入 20 条，这次选了 ' + files.length + ' 个文件';
    renderSettingsPage();
    return;
  }
  st.loading = true;
  st.error = '';
  st.result = '';
  st.entries = [];
  st.picked = {};
  renderSettingsPage();
  if (typeof FileReader !== 'function') {
    st.loading = false;
    st.error = '当前环境不能读本地文件，请把内容粘贴到下面的文本框';
    renderSettingsPage();
    return;
  }
  const reads = files.map(file => new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, text: String(reader.result || '') });
    reader.onerror = () => resolve({ name: file.name, text: '', readError: true });
    reader.readAsText(file, 'utf-8');
  }));
  Promise.all(reads)
    .then(rows => {
      const bad = rows.filter(row => row.readError).map(row => row.name);
      if (bad.length) st.error = '读不出来：' + bad.join('、');
      return _settingsSkillImportPreview(rows);
    })
    .catch(err => {
      st.loading = false;
      st.error = '读文件失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

function _settingsSkillImportPreview(texts) {
  const st = _skillsPage.importer;
  st.loading = true;
  renderSettingsPage();
  return fetch('/api/skills/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: true, texts: texts })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '解析失败');
      st.entries = Array.isArray(result.data.entries) ? result.data.entries : [];
      st.picked = {};
      st.entries.forEach((entry, index) => { if (entry.ok) st.picked[index] = true; });
    })
    .catch(err => {
      st.error = '解析失败：' + ((err && err.message) || '网络错误');
      st.entries = [];
    })
    .then(() => {
      st.loading = false;
      renderSettingsPage();
    });
}

function settingsSkillImportParse() {
  if (_settingsGuard && _settingsGuard()) return;
  const st = _skillsPage.importer;
  const box = document.getElementById('skillImportText');
  const text = String((box && /** @type {HTMLTextAreaElement} */ (box).value) || st.text || '');
  if (!text.trim()) {
    st.error = '先选一个 .md 文件，或把内容粘进上面的框';
    renderSettingsPage();
    return;
  }
  st.text = text;
  st.error = '';
  st.result = '';
  _settingsSkillImportPreview([{ name: '', text: text }]);
}

function settingsSkillImportField(index, key, value) {
  const entry = _skillsPage.importer.entries[index];
  if (!entry) return;
  entry[key] = String(value == null ? '' : value);
  if (key === 'id') entry.id = entry.id.trim().toLowerCase();
}

function settingsSkillImportScope(index, key, on) {
  const entry = _skillsPage.importer.entries[index];
  if (!entry) return;
  const cards = (Array.isArray(entry.cards) ? entry.cards : (entry.scope || [])).filter(item => item !== key);
  if (on) cards.push(key);
  entry.cards = cards;
  entry.scope = cards.filter(item => SKILL_SCOPE_OPTIONS.some(pair => pair[0] === item));
}

function settingsSkillImportPick(index, picked) {
  _skillsPage.importer.picked[index] = !!picked;
  const btn = document.getElementById('skillImportConfirmBtn');
  if (btn) btn.textContent = '导入选中的 ' + _settingsSkillImportPicked().length + ' 条';
}

function _settingsSkillImportPicked() {
  const st = _skillsPage.importer;
  return (st.entries || []).filter((entry, index) => entry.ok && st.picked[index]);
}

function settingsSkillImportConfirm() {
  if (_settingsGuard && _settingsGuard()) return;
  const st = _skillsPage.importer;
  const rows = _settingsSkillImportPicked().map(entry => {
    const cards = Array.isArray(entry.cards) ? entry.cards : (entry.scope || []);
    return {
      id: entry.id, name: entry.name, desc: entry.desc,
      cards: cards, scope: cards, tags: entry.tags || [], rawScope: entry.rawScope, body: entry.body
    };
  });
  if (!rows.length) {
    st.error = '先勾选至少一条能导入的（红字那几条要先把问题补上）';
    renderSettingsPage();
    return;
  }
  st.loading = true;
  st.error = '';
  st.result = '';
  renderSettingsPage();
  fetch('/api/skills/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skills: rows })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '导入失败');
      const imported = result.data.imported || [];
      const failed = result.data.failed || [];
      const names = imported.map(row => row.name || row.id).join('、');
      _skillsPage.message = imported.length
        ? '已导入 ' + imported.length + ' 条：' + names + '（已进「待确认」，在下方列表确认适用范围后参与判定）'
        : '';
      if (failed.length) {
        st.result = '有 ' + failed.length + ' 条没导进去：'
          + failed.map(row => (row.id || '（无 id）') + ' → ' + row.reason).join('；');
      }
      st.entries = [];
      st.picked = {};
      st.text = '';
      st.loading = false;
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      st.loading = false;
      st.error = '导入失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

function settingsSkillNew() {
  if (_settingsGuard && _settingsGuard()) return;
  _skillsPage.draft = { id: '', name: '', desc: '', scope: [], cards: [], tags: [], body: '' };
  _skillsPage.message = '';
  renderSettingsPage();
}

function settingsSkillEdit(id) {
  if (_settingsGuard && _settingsGuard()) return;
  const item = (_skillsPage.items || []).find(row => row.id === id);
  if (!item) return;
  const baseCards = Array.isArray(item.cards) && item.cards.length ? item.cards : (item.scope || []);
  _skillsPage.draft = {
    id: item.id, name: item.name, desc: item.desc,
    scope: (item.scope || []).slice(), cards: baseCards.slice(),
    tags: (item.tags || []).slice(), body: item.body || '',
    // 只用于编辑器里的说明条：改内置会写一份副本，别让用户以为原版被改坏了
    source: item.source || (item.builtin ? 'builtin' : 'user'),
    overridden: !!item.overridden
  };
  _skillsPage.message = '';
  _skillsPage.importer.open = false;
  renderSettingsPage();
}

function settingsSkillCancel() {
  _skillsPage.draft = null;
  _skillsPage.message = '';
  renderSettingsPage();
}

function settingsSkillSave() {
  if (_settingsGuard && _settingsGuard()) return;
  const val = sel => { const el = /** @type {HTMLInputElement|null} */ (document.getElementById(sel)); return el ? el.value : ''; };
  const cards = Array.prototype.slice.call(document.querySelectorAll('.skillCards'))
    .filter(box => box.checked).map(box => box.value);
  const tagList = Array.prototype.slice.call(document.querySelectorAll('.skillTag'))
    .filter(box => box.checked).map(box => box.value);
  const payload = {
    id: String(val('skillDraftId') || '').trim().toLowerCase(),
    name: val('skillDraftName'),
    desc: val('skillDraftDesc'),
    cards: cards,
    scope: cards.filter(key => SKILL_SCOPE_OPTIONS.some(pair => pair[0] === key)),
    tags: tagList,
    body: val('skillDraftBody')
  };
  _skillsPage.message = '正在保存…';
  renderSettingsPage();
  fetch('/api/skills/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '保存失败');
      const saved = result.data.skill || {};
      _skillsPage.draft = null;
      _skillsPage.message = '已保存：' + (saved.name || payload.name) + '（下一次提问就会参与判定）'
        + (saved.overridden ? '——这条现在是你的副本，覆盖着同名内置技能，随时可「恢复默认」。' : '');
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.message = '保存失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

function settingsSkillDelete(id, isOverride) {
  if (_settingsGuard && _settingsGuard()) return;
  const ask = isOverride
    ? '恢复「' + id + '」的出厂版本？你自己的改动会被删掉，内置那份重新生效（别的技能不受影响）。'
    : '删除技能「' + id + '」？删掉后不会再被挂上，已生成的内容不受影响。';
  if (typeof confirm === 'function' && !confirm(ask)) return;
  _skillsPage.message = isOverride ? '正在恢复默认…' : '正在删除…';
  renderSettingsPage();
  fetch('/api/skills/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id })
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '删除失败');
      _skillsPage.message = isOverride ? ('已恢复默认：' + id) : ('已删除：' + id);
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.message = '删除失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}

// ====== 三态确认与导出（步骤 10B / L6-05 / L6-06）======
function settingsSkillConfirm(id) {
  if (_settingsGuard && _settingsGuard()) return;
  const item = (_skillsPage.items || []).find(row => row.id === id);
  const draft = _settingsSkillScopeDraft(id);
  const body = draft.length ? { id: id, cards: draft } : { id: id };
  _skillsPage.message = '正在确认 ' + ((item && item.name) || id) + '…';
  renderSettingsPage();
  fetch('/api/skills/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '确认失败');
      _skillsPage.message = '已确认生效：' + ((item && item.name) || id) + '，下一次匹配命中时参与挂载。';
      if (_skillsPage.scopeDraft) delete _skillsPage.scopeDraft[id];
      _skillsPage.loaded = false;
      settingsSkillsLoad(true);
    })
    .catch(err => {
      _skillsPage.message = '确认失败：' + ((err && err.message) || '网络错误') + '（可先点「编辑」勾选适用卡片或标签）';
      renderSettingsPage();
    });
}

function settingsSkillExport() {
  if (_skillsPage.importer.loading) return;
  fetch('/api/skills/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
    .then(resp => resp.json().then(data => ({ ok: resp.ok, data: data })))
    .then(result => {
      if (!result.ok) throw new Error((result.data && result.data.detail) || '导出失败');
      const files = Array.isArray(result.data.files) ? result.data.files : [];
      if (!files.length) {
        _skillsPage.message = '没有可导出的技能';
        renderSettingsPage();
        return;
      }
      files.forEach((f, i) => {
        setTimeout(() => {
          const blob = new Blob([f.text || ''], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = f.filename || (f.id + '.md');
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }, i * 120);
      });
      _skillsPage.message = '已导出 ' + files.length + ' 个 .md 文件（含 cards/tags 适用范围，可重新导入）';
      renderSettingsPage();
    })
    .catch(err => {
      _skillsPage.message = '导出失败：' + ((err && err.message) || '网络错误');
      renderSettingsPage();
    });
}
