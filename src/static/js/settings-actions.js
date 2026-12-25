// @ts-check
// ====== 快捷键（2026-11-15 用户拍板：一页一把锁 ＋ 点框即录）======
// 锁只管「能不能改」，不管「能不能用」：锁着时快捷键照常生效，列表也能看能搜。
// 解锁态只活在内存里，关抽屉／切页自动回锁，防误触改坏。
// 录制＝点键位框聚焦后直接按组合键；window 捕获相把这次按键全拦下，
// 不让 hotkeys.js 的 document 捕获、graph-events.js 的 window 冒泡、抽屉 Esc 收到。
// 数据一律取自 hotkeys.js 的唯一事实源（phyHotkeyList / phyHotkeyApplyCombo），
// 本文件不复制第二份键位表；离线 DOM 桩里没有这些函数时页面自动退成空列表。
let _settingsHotkeyUnlocked = false;
let _settingsHotkeyRecording = '';
let _settingsHotkeyConfirm = false;
let _settingsHotkeyQuery = '';
let _settingsHotkeyToast = null;
let _settingsHotkeyCaptureOn = false;

function _settingsHotkeyRows() {
  try { if (typeof phyHotkeyList === 'function') return phyHotkeyList(); } catch (e) {}
  return [];
}
function _settingsHotkeyCount() {
  try { if (typeof phyHotkeyCustomCount === 'function') return phyHotkeyCustomCount(); } catch (e) {}
  return _settingsHotkeyRows().filter(function (r) { return r.custom; }).length;
}
function _settingsHotkeyReset() {
  _settingsHotkeyUnlocked = false;
  _settingsHotkeyRecording = '';
  _settingsHotkeyConfirm = false;
  _settingsHotkeyToast = null;
  _settingsHotkeyEnsureCapture(false);
}
function _settingsHotkeyEnsureCapture(on) {
  try {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    if (on && !_settingsHotkeyCaptureOn) {
      window.addEventListener('keydown', _settingsHotkeyOnKey, true);
      _settingsHotkeyCaptureOn = true;
    } else if (!on && _settingsHotkeyCaptureOn) {
      window.removeEventListener('keydown', _settingsHotkeyOnKey, true);
      _settingsHotkeyCaptureOn = false;
    }
  } catch (e) { _settingsHotkeyCaptureOn = false; }
}
function _settingsHotkeyDropFocus() {
  try {
    const a = /** @type {HTMLElement | null} */ (document.activeElement);
    if (a && typeof a.blur === 'function') a.blur();
  } catch (e) {}
}
function _settingsHotkeyPaintRecording() {
  try {
    const list = document.getElementById('settingsHotkeyList');
    if (!list || typeof list.querySelectorAll !== 'function') return;
    Array.prototype.forEach.call(list.querySelectorAll('.settings-hk-key'), function (el) {
      const on = el.getAttribute('data-hk-id') === _settingsHotkeyRecording;
      if (el.classList && el.classList.toggle) el.classList.toggle('is-recording', on);
      el.textContent = on ? '请按下组合键…' : (el.getAttribute('data-hk-combo') || '');
    });
  } catch (e) {}
}
function _settingsHotkeyRenderRows() {
  try {
    const list = document.getElementById('settingsHotkeyList');
    if (list) list.innerHTML = _settingsHotkeyRowsHtml();
  } catch (e) {}
  _settingsHotkeyPaintRecording();
}
function _settingsHotkeyRenderToast() {
  try {
    const box = document.getElementById('settingsHotkeyToast');
    if (box) box.innerHTML = _settingsHotkeyToastHtml();
  } catch (e) {}
}
function _settingsHotkeyOnKey(e) {
  if (!_settingsHotkeyRecording) return;
  try {
    if (e.preventDefault) e.preventDefault();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    if (e.stopPropagation) e.stopPropagation();
  } catch (err) {}
  const id = _settingsHotkeyRecording;
  if (e.key === 'Escape') {
    settingsHotkeyBlur();
    _settingsHotkeyDropFocus();
    _settingsHotkeyToast = { msg: '已取消录制，键位没变', bad: false };
    _settingsHotkeyRenderToast();
    return;
  }
  let combo = '';
  try { if (typeof phyHotkeyEventCombo === 'function') combo = phyHotkeyEventCombo(e); } catch (err) {}
  if (!combo) return;
  let prev = null;
  try { if (typeof phyHotkeyOverrides === 'function') prev = phyHotkeyOverrides()[id] || null; } catch (err) {}
  /** @type {{ ok: boolean, reason?: string, combo?: string }} */
  let res = { ok: false, reason: '快捷键功能未加载' };
  try { if (typeof phyHotkeyApplyCombo === 'function') res = phyHotkeyApplyCombo(id, combo); } catch (err) {}
  if (!res || !res.ok) {
    _settingsHotkeyToast = { msg: (res && res.reason) || '这个组合不能用', bad: true };
    _settingsHotkeyPaintRecording();
    _settingsHotkeyRenderToast();
    return;
  }
  _settingsHotkeyToast = {
    msg: '已改为 ' + res.combo + '，速查面板与右键提示会一起变',
    bad: false, undoId: id, undoPrev: prev
  };
  settingsHotkeyBlur();
  _settingsHotkeyDropFocus();
  renderSettingsPage();
}
function settingsHotkeyToggleLock() {
  if (_settingsGuard()) return;
  _settingsHotkeyUnlocked = !_settingsHotkeyUnlocked;
  if (!_settingsHotkeyUnlocked) settingsHotkeyBlur();
  _settingsHotkeyConfirm = false;
  _settingsHotkeyToast = null;
  renderSettingsPage();
}
function settingsHotkeyFocus(el) {
  if (!_settingsHotkeyUnlocked || _settingsGuard()) return;
  const id = (typeof el === 'string') ? el
    : (el && typeof el.getAttribute === 'function' ? el.getAttribute('data-hk-id') : '');
  const row = _settingsHotkeyRows().filter(function (r) { return r.id === id; })[0];
  if (!row || !row.editable || _settingsHotkeyRecording === id) return;
  _settingsHotkeyRecording = id;
  _settingsHotkeyToast = null;
  _settingsHotkeyEnsureCapture(true);
  _settingsHotkeyPaintRecording();
  _settingsHotkeyRenderToast();
}
function settingsHotkeyBlur() {
  if (!_settingsHotkeyRecording) return;
  _settingsHotkeyRecording = '';
  _settingsHotkeyEnsureCapture(false);
  _settingsHotkeyPaintRecording();
}
function settingsHotkeyFilter(v) {
  _settingsHotkeyQuery = String(v || '');
  if (_settingsHotkeyRecording) settingsHotkeyBlur();
  _settingsHotkeyRenderRows();
}
function settingsHotkeyResetOne(el) {
  if (!_settingsHotkeyUnlocked || _settingsGuard()) return;
  const id = (typeof el === 'string') ? el
    : (el && typeof el.getAttribute === 'function' ? el.getAttribute('data-hk-id') : '');
  let def = '';
  try { if (typeof phyHotkeyDefaultCombo === 'function') def = phyHotkeyDefaultCombo(id); } catch (e) {}
  try { if (typeof phyHotkeyClearOverride === 'function') phyHotkeyClearOverride(id); } catch (e) {}
  _settingsHotkeyToast = { msg: '已还原为默认 ' + def, bad: false };
  renderSettingsPage();
}
function settingsHotkeyResetAllAsk() {
  if (!_settingsHotkeyUnlocked || _settingsGuard()) return;
  _settingsHotkeyConfirm = true;
  renderSettingsPage();
}
function settingsHotkeyResetAllCancel() {
  _settingsHotkeyConfirm = false;
  renderSettingsPage();
}
function settingsHotkeyResetAllConfirm() {
  if (!_settingsHotkeyUnlocked || _settingsGuard()) return;
  try { if (typeof phyHotkeyResetAllOverrides === 'function') phyHotkeyResetAllOverrides(); } catch (e) {}
  _settingsHotkeyConfirm = false;
  _settingsHotkeyToast = { msg: '已恢复全部默认键位', bad: false };
  renderSettingsPage();
}
function settingsHotkeyUndo() {
  if (_settingsGuard()) return;
  const t = _settingsHotkeyToast;
  if (!t || !t.undoId) return;
  try { if (typeof phyHotkeyRestoreCombo === 'function') phyHotkeyRestoreCombo(t.undoId, t.undoPrev || null); } catch (e) {}
  _settingsHotkeyToast = { msg: '已撤销刚才的修改', bad: false };
  renderSettingsPage();
}
function _settingsHotkeyToastHtml() {
  const t = _settingsHotkeyToast;
  if (!t) return '';
  return '<div class="settings-hk-toast' + (t.bad ? ' is-bad' : '') + '"><span>' + _settingsEsc(t.msg) + '</span>'
    + (t.undoId ? '<button type="button" onclick="settingsHotkeyUndo()">撤销</button>' : '')
    + '</div>';
}
function _settingsHotkeyConfirmHtml() {
  if (!_settingsHotkeyConfirm) return '';
  return '<div class="settings-hk-confirm"><span>把所有快捷键恢复成出厂设置？你改过的 '
    + _settingsHotkeyCount() + ' 条会全部丢失。</span>'
    + '<button type="button" onclick="settingsHotkeyResetAllConfirm()">确认恢复</button>'
    + '<button type="button" onclick="settingsHotkeyResetAllCancel()">取消</button></div>';
}
function _settingsHotkeyRowsHtml() {
  const rows = _settingsHotkeyRows();
  const q = _settingsHotkeyQuery.trim().toLowerCase();
  let html = '', last = '';
  rows.forEach(function (r) {
    if (q && (r.label + ' ' + r.combo + ' ' + r.scope).toLowerCase().indexOf(q) < 0) return;
    if (r.scope !== last) {
      html += '<div class="settings-hk-group">' + _settingsEsc(r.scope) + '</div>';
      last = r.scope;
    }
    const id = _settingsEsc(r.id), combo = _settingsEsc(r.combo);
    const keyHtml = (r.editable && _settingsHotkeyUnlocked)
      ? '<button type="button" class="settings-hk-key" data-hk-id="' + id + '" data-hk-combo="' + combo + '"'
        + ' onfocus="settingsHotkeyFocus(this)" onclick="settingsHotkeyFocus(this)"'
        + ' onblur="settingsHotkeyBlur()" title="点这里，然后按下新的组合键">' + combo + '</button>'
      : '<span class="settings-hk-key is-locked" data-hk-id="' + id + '" data-hk-combo="' + combo + '">' + combo + '</span>';
    const tag = r.custom ? '<span class="settings-hk-tag">已改</span>' : '';
    const fixed = r.editable ? '' : '<span class="settings-hk-fixed">系统固定</span>';
    const reset = (r.custom && _settingsHotkeyUnlocked)
      ? '<button type="button" class="settings-hk-mini" data-hk-id="' + id + '"'
        + ' onclick="settingsHotkeyResetOne(this)">还原</button>' : '';
    html += '<div class="settings-hk-row"><div class="settings-hk-info">'
      + '<div class="settings-hk-label">' + _settingsEsc(r.label) + tag + '</div>'
      + '<div class="settings-hk-desc">' + _settingsEsc(r.scope) + fixed + '</div></div>'
      + keyHtml + '<div class="settings-hk-ops">' + reset + '</div></div>';
  });
  return html || '<div class="settings-hk-empty">没有匹配的快捷键</div>';
}
function _settingsPageHotkeys() {
  const n = _settingsHotkeyCount();
  return _sHead('快捷键', '查看和自定义全站快捷键。改动立即生效，速查面板与右键菜单提示会一起变。')
    + '<div class="settings-hk-lockbar' + (_settingsHotkeyUnlocked ? ' is-unlocked' : '') + '">'
      + '<span class="settings-hk-lockbar-text">' + (_settingsHotkeyUnlocked
        ? '编辑中 · 点键位框后直接按下新组合键，按 Esc 取消。改完点右侧锁图标重新锁定。'
        : '只读浏览 · 快捷键照常能用，只是不能改。要修改键位，先点右侧锁图标解锁编辑。') + '</span>'
      + '<button type="button" class="settings-hk-lockbtn" onclick="settingsHotkeyToggleLock()"'
      + ' title="' + (_settingsHotkeyUnlocked ? '重新锁定' : '解锁编辑') + '"'
      + ' aria-label="' + (_settingsHotkeyUnlocked ? '重新锁定' : '解锁编辑') + '">'
      + _settingsIcon(_settingsHotkeyUnlocked ? 'lock' : 'unlock') + '</button></div>'
    + '<div class="settings-hk-tools">'
      + '<input class="settings-hk-search" type="text" placeholder="搜索功能或键位" value="'
      + _settingsEsc(_settingsHotkeyQuery) + '" oninput="settingsHotkeyFilter(this.value)" aria-label="搜索快捷键">'
      + '<span class="settings-hk-count">' + (n ? '已修改 ' + n + ' 条' : '全部为默认键位') + '</span></div>'
    + '<div class="settings-hk-list" id="settingsHotkeyList">' + _settingsHotkeyRowsHtml() + '</div>'
    + '<div id="settingsHotkeyConfirm">' + _settingsHotkeyConfirmHtml() + '</div>'
    + '<div id="settingsHotkeyToast">' + _settingsHotkeyToastHtml() + '</div>'
    + '<div class="settings-hk-foot"><button type="button" class="settings-hk-resetall"'
      + ' onclick="settingsHotkeyResetAllAsk()"' + (_settingsHotkeyUnlocked && n ? '' : ' disabled') + '>恢复全部默认</button>'
      + '<span>只保存你改过的那几条；没动过的行随程序升级自动更新。关掉设置页自动重新上锁。</span></div>'
    + '<div class="settings-note">系统固定的键不参与修改：Esc 关浮层、Space 平移、F11 全屏、输入框里的 Enter 发送，以及不带 Ctrl / ⌘ 的单字符键。浏览器保留组合（Ctrl+N/T/W/R/L/P 等）录制时也会被拦下。</div>';
}

const _SETTINGS_PAGES = {
  appearance: _settingsPageAppearance, display: _settingsPageDisplay, level: _settingsPageLevel, model: _settingsPageModel,
  memory: _settingsPageMemory, phi: _settingsPagePhi, quiz: _settingsPageQuiz, viz: _settingsPageViz,
  canvas: _settingsPageCanvas, edit: _settingsPageEdit, selection: _settingsPageSelection, hotkeys: _settingsPageHotkeys, skills: _settingsPageSkills,
  data: _settingsPageData, account: _settingsPageAccount, trash: _settingsPageTrash,
  about: _settingsPageAbout, help: _settingsPageHelp
};

function renderSettingsPage() {
  if (!_settingsOpen) return;
  const overlay = document.getElementById('settingsOverlay');
  const nav = document.getElementById('settingsNav');
  const content = document.getElementById('settingsContent');
  if (!overlay || !nav || !content) return;
  // 内容区整块重画前必须先归位：innerHTML 赋值会连挂进来的原面板节点一起销毁。
  const prevEmbeddedTab = _settingsEmbeddedTab;
  _settingsRestoreEmbedded();
  let navHtml = '';
  for (const g of SETTINGS_GROUPS) {
    if (g.label) navHtml += '<div class="settings-group-label">' + _settingsEsc(g.label) + '</div>';
    else navHtml += '<div class="settings-nav-sep"></div>';
    for (const item of g.items) {
      navHtml += '<button type="button" class="settings-nav-item' + (item.id === _settingsTab ? ' active' : '') +
        '" onclick="settingsSelectTab(\'' + item.id + '\', event)">' +
        '<span class="settings-nav-icon">' + _settingsIcon(item.icon) + '</span>' +
        '<span>' + _settingsEsc(item.label) + '</span></button>';
    }
  }
  nav.innerHTML = navHtml;
  const page = _SETTINGS_PAGES[_settingsTab] || _settingsPageAppearance;
  const readonlyTip = _settingsReadonly()
    ? '<div class="settings-readonly-tip">查阅模式：可以浏览设置，不能修改</div>' : '';
  content.innerHTML = readonlyTip + page();
  content.classList.toggle('is-model-page', _settingsTab === 'model');
  overlay.classList.toggle('is-readonly', _settingsReadonly());
  // 挂在 innerHTML 之后：slot 此刻才存在。同页重画不重复拉数据／重画表单。
  _settingsMountEmbedded(_settingsTab, prevEmbeddedTab === _settingsTab);
  // 画像开关状态由挂载后的 memoryRenderPanel() 自己写回原控件，不再另查一遍。
}

// ====== setter：一律走现有函数／现有键，不造第二份状态 ======
// 界面语言（2026-12-17 i18n）：写 STORAGE_KEY_LANG，再调 i18n.js 的 setAppLanguage
// 立即重译当前 DOM；语言包异步加载完成后重画设置页以更新选中态。
function settingsSetLang(code) {
  if (_settingsGuard()) return;
  const val = String(code == null ? '' : code).trim();
  if (!val) return;
  const key = (typeof STORAGE_KEY_LANG !== 'undefined') ? STORAGE_KEY_LANG : 'phymathia_lang';
  _settingsLsSet(key, val);
  let ret = null;
  try { if (typeof setAppLanguage === 'function') ret = setAppLanguage(val); } catch (e) {}
  const done = () => { try { renderSettingsPage(); } catch (e) {} };
  if (ret && typeof ret.then === 'function') ret.then(done, done);
  else done();
  return ret;
}
function settingsSetTheme(target) {
  if (_settingsGuard()) return;
  if (target !== 'dark' && target !== 'light') return;
  if (_settingsCurrentTheme() === target) return;
  try {
    if (typeof applyTheme === 'function') applyTheme(target);
    else if (typeof toggleTheme === 'function') toggleTheme();
  } catch (e) {}
  renderSettingsPage();
}
function settingsPickTheme(id) {
  if (_settingsGuard()) return;
  try { if (typeof pickTheme === 'function') pickTheme(id); } catch (e) {}
  renderSettingsPage();
}
function settingsPickStyle(key) {
  if (_settingsGuard()) return;
  try { if (typeof pickStyleFamily === 'function') pickStyleFamily(key); } catch (e) {}
  renderSettingsPage();
}
function settingsSetThemeSplit(on) {
  if (_settingsGuard()) return;
  try { if (typeof setThemeSplit === 'function') setThemeSplit(!!on); } catch (e) {}
  renderSettingsPage();
}
// 显示读数开关（2026-11-24）：只写 localStorage，再让 chat.js 的读侧缓存立即刷新。
function settingsSetReadout(key, enabled) {
  if (_settingsGuard()) return;
  if (!_SETTINGS_READOUT_KEYS[key]) return;
  _settingsLsSet(_SETTINGS_READOUT_KEYS[key], enabled ? '1' : '0');
  try {
    if (typeof applyProgressReadoutPrefs === 'function') applyProgressReadoutPrefs();
  } catch (e) {}
}
// ====== 划词助手 setter（2026-11-24）：只写 localStorage；浮条侧读 config.js 的
// selection* 函数即时生效（本页全屏当场、预览窗下次打开）。查阅模式走 _settingsGuard。
function settingsSetSelectionEnabled(on) {
  if (_settingsGuard()) return;
  _settingsLsSet(_SETTINGS_SELECTION_KEYS.master, on ? '1' : '0');
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
  _settingsToast('划词助手：' + (on ? '开' : '关'));
  renderSettingsPage();
}
function settingsSetSelectionScope(which, on) {
  if (_settingsGuard()) return;
  const key = which === 'fullscreen' ? _SETTINGS_SELECTION_KEYS.fullscreen
    : (which === 'preview' ? _SETTINGS_SELECTION_KEYS.preview : '');
  if (!key) return;
  _settingsLsSet(key, on ? '1' : '0');
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
  renderSettingsPage();
}
function settingsSetSelectionAction(name, on) {
  if (_settingsGuard()) return;
  if (_SETTINGS_SELECTION_ACTIONS.indexOf(name) === -1) return;
  // 浮条至少保留一个按钮：关最后一枚不落盘，提示后重画回原态
  if (!on) {
    const rest = _SETTINGS_SELECTION_ACTIONS.filter(k => k !== name && _settingsSelectionActionOn(k));
    if (!rest.length) { _settingsToast('至少保留一个按钮'); renderSettingsPage(); return; }
  }
  // 现值展开 → 改这一枚 → 按固定顺序落盘（全开也写显式名单，读侧空值回全开，不冲突）
  const flags = {};
  for (const k of _SETTINGS_SELECTION_ACTIONS) {
    flags[k] = (k === name) ? !!on : _settingsSelectionActionOn(k);
  }
  _settingsLsSet(_SETTINGS_SELECTION_KEYS.actions, _SETTINGS_SELECTION_ACTIONS.filter(k => flags[k]).join(','));
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
  renderSettingsPage();
}
function settingsSetSelectionQuestion(value) {
  if (_settingsGuard()) return;
  const v = String(value == null ? '' : value).trim().slice(0, 200);
  _settingsLsSet(_SETTINGS_SELECTION_KEYS.question, v);
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
}
function settingsSetSelectionQuoteLines(n) {
  if (_settingsGuard()) return;
  const v = parseInt(n, 10);
  if (v !== 1 && v !== 3 && v !== 5) return;
  _settingsLsSet(_SETTINGS_SELECTION_KEYS.lines, String(v));
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
  renderSettingsPage();
}
function settingsSelectionReset() {
  if (_settingsGuard()) return;
  // 恢复默认＝删六键（缺键＝默认行为），比逐键写默认值更稳——默认值日后调整也自动跟上
  try {
    Object.values(_SETTINGS_SELECTION_KEYS).forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
  } catch (e) {}
  if (typeof vizSelectionSettingsChanged === 'function') vizSelectionSettingsChanged();
  _settingsToast('划词助手已恢复默认');
  renderSettingsPage();
}
function settingsSetLevel(key) {
  if (_settingsGuard()) return;
  if (['middle', 'university', 'research'].indexOf(key) === -1) return;
  try {
    if (typeof setLevel === 'function') setLevel(key);
    // setLevel 尾部会 toggle 原难度小面板；这里立刻收掉，避免设置抽屉背后弹出一层。
    const p = document.getElementById('levelPanel');
    if (p) p.classList.remove('show');
    if (typeof _setPanelTriggerState === 'function') _setPanelTriggerState('levelPanel', false);
  } catch (e) {}
  renderSettingsPage();
}
function settingsSetStyle(key) {
  if (_settingsGuard()) return;
  if (['default', 'intuitive', 'concise', 'rigorous'].indexOf(key) === -1) return;
  try {
    if (typeof setStyle === 'function') setStyle(key);
  } catch (e) {}
  _settingsToast('回应风格已设为「' + (STYLE_LABELS[key] || key) + '」');
  renderSettingsPage();
}
function settingsSetCustomStyle(text) {
  if (_settingsGuard()) return;
  try {
    if (typeof setCustomStyle === 'function') setCustomStyle(text);
  } catch (e) {}
  renderSettingsPage();
}
function settingsSetThinking(value) {
  if (_settingsGuard()) return;
  if (['', 'low', 'medium', 'high', 'max'].indexOf(value) === -1) return;
  _settingsLsSet(STORAGE_KEY_HARNESS_THINKING, value);
  _settingsToast('深度思考已设为「' + ({ '': '跟随', low: '低', medium: '中', high: '高', max: '最高' }[value]) + '」');
  renderSettingsPage();
}
function settingsSetFallback(on) {
  if (_settingsGuard()) return;
  _settingsLsSet(STORAGE_KEY_HARNESS_FALLBACK, on ? '1' : '0');
  _settingsToast('失败自动换备用模型：' + (on ? '开' : '关'));
}
function settingsSetQuizSource(value) {
  if (_settingsGuard()) return;
  if (['ai', 'local', 'mixed'].indexOf(value) === -1) return;
  try {
    if (typeof changeQuizSourcePreference === 'function') changeQuizSourcePreference(value);
    else _settingsLsSet(STORAGE_KEY_QUIZ_SOURCE, value);
  } catch (e) { _settingsLsSet(STORAGE_KEY_QUIZ_SOURCE, value); }
  renderSettingsPage();
}
// 兼容保留：记忆页改用原面板自带的 #memoryEnabledToggle（onchange→memoryToggleChanged），
// 抽屉里不再放第二份开关；这两个函数仅供旧代码／回归脚本调用。
function settingsSetMemoryEnabled(on) {
  if (_settingsGuard()) return;
  try {
    if (typeof memorySetEnabled === 'function') {
      Promise.resolve(memorySetEnabled(!!on)).catch(() => _settingsToast('记忆开关保存失败，请重试'));
      _settingsToast(on ? '已开启画像' : '已关闭画像');
    }
  } catch (e) {}
}
function _settingsLoadMemoryEnabled() {
  const el = /** @type {HTMLInputElement | null} */ (document.getElementById('settingsMemoryToggle'));
  if (!el) return;
  if (typeof memoryGetProfile !== 'function') { el.disabled = true; return; }
  try {
    Promise.resolve(memoryGetProfile()).then(p => {
      const cur = /** @type {HTMLInputElement | null} */ (document.getElementById('settingsMemoryToggle'));
      if (cur) cur.checked = !!(p && p.enabled);
    }).catch(() => {});
  } catch (e) {}
}
// 兼容保留：回收站页的保留天数控件 T451 起是自绘下拉（#trashRetentionPicker），
// 唯一写入口是 trash.js 的 setTrashRetentionDays（同步控件外观 → saveTrashRetention）。
// 本函数不再被页面调用，保留给旧代码／回归脚本。
function settingsSaveTrashRetention(value) {
  if (_settingsGuard()) return;
  if (typeof setTrashRetentionDays === 'function') { setTrashRetentionDays(value); return; }
  // 控件/模块缺席时退回原链路（回归脚本按需桩掉上面那个）
  try { if (typeof saveTrashRetention === 'function') saveTrashRetention(value); } catch (e) {}
}
function settingsRestartOnboarding() {
  closeSettingsDrawer();
  try { if (typeof startOnboarding === 'function') startOnboarding(true); } catch (e) {}
}
// 五轮「常用入口」：先收抽屉再调现有函数——检测/知识面板的层级低于抽屉（9000），
// 不收抽屉会被盖住；各自内部的只读拦截（phyIsReadonly）原样生效。
function settingsOpenQuiz() {
  closeSettingsDrawer();
  try { if (typeof openQuiz === 'function') openQuiz(); } catch (e) {}
}
function settingsOpenQuizDashboard() {
  closeSettingsDrawer();
  try { if (typeof openQuizGlobalDashboard === 'function') openQuizGlobalDashboard(); } catch (e) {}
}
function settingsOpenKnowledge() {
  closeSettingsDrawer();
  try {
    // 知识面板是 toggle 语义：它在抽屉背后开着时再 toggle 会把它关掉，先判 active
    const panel = document.getElementById('knowledgePanel');
    if (panel && panel.classList && typeof panel.classList.contains === 'function' && panel.classList.contains('active')) return;
    if (typeof toggleKnowledgePanel === 'function') toggleKnowledgePanel();
  } catch (e) {}
}
// 外链白名单：只放行本仓库 GitHub 域名下的地址，入口写死，不当任意跳板
function settingsOpenExternal(url) {
  const u = String(url || '');
  if (u.indexOf('https://github.com/Purealm/') !== 0) return;
  try { if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(u, '_blank', 'noopener'); } catch (e) {}
}

// ====== 模型设置页交互：只切选中项 / 转发给现有函数，不复制任何写入逻辑 ======
function settingsModelSelect(provider, e) {
  try { if (e && e.stopPropagation) e.stopPropagation(); } catch (err) {}
  _settingsModelProvider = String(provider || '');
  _settingsModelAddOpen = false; // 换供应商＝换组，行内输入行不跨组带着走
  renderSettingsPage();
}
function settingsModelAction(kind, arg, val) {
  if (_settingsGuard()) return;
  const a = String(arg == null ? '' : arg);
  try {
    if (kind === 'add' && typeof showAddModelDialog === 'function') showAddModelDialog();
    else if (kind === 'edit' && typeof openModelConfig === 'function') openModelConfig(a);
    else if (kind === 'del' && typeof confirmDeleteModel === 'function') confirmDeleteModel(a);
    else if (kind === 'refresh' && typeof openModelListUpdate === 'function') openModelListUpdate(a);
    else if (kind === 'delGroup' && typeof confirmDeleteModelGroup === 'function') confirmDeleteModelGroup(a);
    // 行右侧开关：写入逻辑全在 models.js 的 setModelEnabled，抽屉只转发当前状态
    else if (kind === 'toggle' && typeof setModelEnabled === 'function') setModelEnabled(a, val !== false);
    // 供应商总开关（卡片右上）：写入逻辑在 models.js 的 setProviderEnabled
    else if (kind === 'toggleProvider' && typeof setProviderEnabled === 'function') setProviderEnabled(a, val !== false);
  } catch (e) {}
  // 保存/删除后 models.js 会 renderModelList() 派发 phymathia:models-changed 让本页重画；
  // 打开弹窗类动作无需重画，抽屉由捕获相监听保持打开。
}
// 「手动添加模型」行内展开/收起：只切本页状态，不转发到添加供应商大弹窗
function settingsModelToggleAdd() {
  if (_settingsGuard()) return;
  _settingsModelAddOpen = !_settingsModelAddOpen;
  renderSettingsPage();
  if (_settingsModelAddOpen) {
    const input = document.getElementById('settingsAddModelInput');
    if (input && typeof input.focus === 'function') input.focus();
  }
}
// 行内提交：解析与写入全在 models.js 的 addModelToGroup（重复跳过、密钥继承组）；
// renderModelList 派发 phymathia:models-changed 让本页重画（展开态已先收掉）。
// 空输入／ID 框带「|」／显示名数量对不上就地提示、不关行。
function settingsModelAddSubmit() {
  if (_settingsGuard()) return;
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById('settingsAddModelInput'));
  const nameInput = /** @type {HTMLInputElement | null} */ (document.getElementById('settingsAddModelLabelInput'));
  const hint = document.getElementById('settingsModelAddHint');
  const raw = input ? String(input.value || '') : '';
  const rawNames = nameInput ? String(nameInput.value || '') : '';
  const say = (text, el) => { if (hint) hint.textContent = text; if (el && typeof el.focus === 'function') el.focus(); };
  if (!raw.trim()) { say('先填个模型 ID', input); return; }
  if (raw.includes('|')) { say('显示名请填右边的框——ID 框不用「|」', input); return; }
  const idCount = raw.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean).length;
  const nameCount = rawNames.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean).length;
  if (nameCount && nameCount !== idCount) { say('显示名要和 ID 一一对应（' + idCount + ' 个），或整个留空', nameInput); return; }
  _settingsModelAddOpen = false;
  try {
    if (typeof addModelToGroup === 'function') { addModelToGroup(_settingsModelProvider, raw, rawNames); return; }
  } catch (e) {}
  renderSettingsPage();
}
function settingsModelRefresh() {
  if (_settingsOpen && _settingsTab === 'model') renderSettingsPage();
}

// ====== 全局事件（加载期只挂监听，零副作用）======
try {
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    // 必须挂捕获相：外观/难度等选择钮的 onclick 会同步 renderSettingsPage() 重画内容区，
    // 被点的按钮当场被替换成游离节点；若等冒泡到 document 再判 overlay.contains(e.target)
    // 拿到的是 false，抽屉内的点击会被误判成「点在抽屉外」而自动关抽屉（2026-11-11 实踩）。
    // 捕获相在任何 onclick／重画发生前判定，contains 结果天然可靠。关闭路径不变：
    // 点遮罩本体、点抽屉外、Esc、顶栏开关、settingsOpenLegacy（显式收抽屉）。
    document.addEventListener('click', function (e) {
      if (!_settingsOpen) return;
      const overlay = document.getElementById('settingsOverlay');
      const btn = document.getElementById('settingsBtn');
      if (!overlay || !e) return;
      if (e.target === overlay) { closeSettingsDrawer(); return; }
      // 模型编辑弹窗是页面级浮层（不在抽屉 DOM 内），点它不算「点在抽屉外」。
      if (e.target && _settingsInModelDialog(e.target)) return;
      if (e.target && overlay.contains(/** @type {Node} */ (e.target))) return;
      if (e.target && btn && btn.contains(/** @type {Node} */ (e.target))) return;
      closeSettingsDrawer();
    }, true);
    document.addEventListener('keydown', function (e) {
      if (_settingsOpen && e && e.key === 'Escape') closeSettingsDrawer();
    });
  }
} catch (e) {}

// 模型配置变更信号（models.js 的 renderModelList 派发）：抽屉停在模型页时重画，
// 数据源与顶栏 #modelPanel 是同一份 userModelConfigs，天然不会两处不同步。
try {
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('phymathia:models-changed', settingsModelRefresh);
  }
} catch (e) {}

// 显式挂 window：内联 onclick 与冒烟沙箱都按项目惯例从这里取函数。
try {
  if (typeof window !== 'undefined') {
    window.openSettingsDrawer = openSettingsDrawer;
    window.closeSettingsDrawer = closeSettingsDrawer;
    window.toggleSettingsDrawer = toggleSettingsDrawer;
    window.settingsSelectTab = settingsSelectTab;
    window.renderSettingsPage = renderSettingsPage;
    window.settingsOpenLegacy = settingsOpenLegacy;
    window.settingsSetLang = settingsSetLang;
    window.settingsSetTheme = settingsSetTheme;
    window.settingsPickTheme = settingsPickTheme;
    window.settingsPickStyle = settingsPickStyle;
    window.settingsSetThemeSplit = settingsSetThemeSplit;
    window.settingsSetLevel = settingsSetLevel;
    window.settingsSetStyle = settingsSetStyle;
    window.settingsSetCustomStyle = settingsSetCustomStyle;
    window.settingsSetThinking = settingsSetThinking;
    window.settingsSetFallback = settingsSetFallback;
    window.settingsSetQuizSource = settingsSetQuizSource;
    window.settingsSetMemoryEnabled = settingsSetMemoryEnabled;
    window.settingsSaveTrashRetention = settingsSaveTrashRetention;
    window.settingsRestartOnboarding = settingsRestartOnboarding;
    window.settingsOpenQuiz = settingsOpenQuiz;
    window.settingsOpenQuizDashboard = settingsOpenQuizDashboard;
    window.settingsOpenKnowledge = settingsOpenKnowledge;
    window.settingsOpenExternal = settingsOpenExternal;
    window.settingsModelSelect = settingsModelSelect;
    window.settingsModelAction = settingsModelAction;
    window.settingsModelToggleAdd = settingsModelToggleAdd;
    window.settingsModelAddSubmit = settingsModelAddSubmit;
    window.settingsModelRefresh = settingsModelRefresh;
    window.settingsHotkeyToggleLock = settingsHotkeyToggleLock;
    window.settingsHotkeyFocus = settingsHotkeyFocus;
    window.settingsHotkeyBlur = settingsHotkeyBlur;
    window.settingsHotkeyFilter = settingsHotkeyFilter;
    window.settingsHotkeyResetOne = settingsHotkeyResetOne;
    window.settingsHotkeyResetAllAsk = settingsHotkeyResetAllAsk;
    window.settingsHotkeyResetAllCancel = settingsHotkeyResetAllCancel;
    window.settingsHotkeyResetAllConfirm = settingsHotkeyResetAllConfirm;
    window.settingsHotkeyUndo = settingsHotkeyUndo;
  }
} catch (e) {}
