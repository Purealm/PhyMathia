// @ts-check
// 拆自 models.js（添加模型弹窗、T60 探活、组级更新列表与首启模型配置向导）
// ====== 添加模型：预设供应商 / 手动添加 双模式 =====
// 设计对齐主流 Agent 客户端：预设页只需选供应商 + 填密钥 + 勾模型（地址已预填、
// 清单可在线刷新）；手动页填供应商名/地址/密钥 + 每行一个模型。
// 列表里只出现这里加过的条目——预设本身不落库。

let _addModelTab = 'preset'; // 'preset' | 'manual'

function switchAddModelTab(tab) {
  _addModelTab = tab === 'manual' ? 'manual' : 'preset';
  const presetBtn = document.getElementById('amTabPreset');
  const manualBtn = document.getElementById('amTabManual');
  const presetPane = document.getElementById('amPresetPane');
  const manualPane = document.getElementById('amManualPane');
  if (!presetBtn || !manualBtn || !presetPane || !manualPane) return;
  presetBtn.classList.toggle('active', _addModelTab === 'preset');
  manualBtn.classList.toggle('active', _addModelTab === 'manual');
  presetPane.hidden = _addModelTab !== 'preset';
  manualPane.hidden = _addModelTab !== 'manual';
}

function showAddModelDialog() {
  // 供应商下拉选项从 MODEL_PRESETS 现算——注册表是唯一事实源，HTML 不再手写第二份
  const select = /** @type {HTMLSelectElement|null} */ (document.getElementById('newProvider'));
  if (select) {
    select.innerHTML = Object.entries(MODEL_PRESETS)
      .map(([id, p]) => `<option value="${escapeHtml(id)}">${escapeHtml(p.name)}</option>`).join('');
    select.value = Object.keys(MODEL_PRESETS)[0];
  }
  /** @type {HTMLInputElement} */ (document.getElementById('newCustomProvider')).value = '';
  /** @type {HTMLInputElement} */ (document.getElementById('newApiKey')).value = '';
  /** @type {HTMLTextAreaElement} */ (document.getElementById('newExtraModels')).value = '';
  /** @type {HTMLTextAreaElement} */ (document.getElementById('newManualModels')).value = '';
  document.getElementById('manualFetchStatus').textContent = '';
  updateNewModelPreset();
  switchAddModelTab('preset');
  document.getElementById('addModelDialog').classList.add('show');
}

function closeAddModelDialog() {
  document.getElementById('addModelDialog').classList.remove('show');
}

// opts.free: true=免费（上游标价 0）/ false=付费 / undefined=上游没标价不标注；
// opts.probe: 'preset'（添加弹窗）| 'update'（更新弹窗）时渲染行内测活按钮。
// 测活按钮在 label 里，点击会连带勾选框——onclick 里 preventDefault 掉。
function _presetModelRowHtml(id, label, checked, opts) {
  const badge = (opts && opts.free === true)
    ? '<span class="am-model-free" title="上游标价为 0（免费档可用）">免费</span>'
    : (opts && opts.free === false)
      ? '<span class="am-model-free is-paid" title="上游标价非 0（付费档）">付费</span>'
      : '';
  const probe = (opts && opts.probe)
    ? `<span class="am-probe-wrap"><button type="button" class="am-probe-btn" onclick="event.preventDefault();event.stopPropagation();_probePresetRow(this,'${opts.probe}')">测活</button><span class="am-probe-state"></span></span>`
    : '';
  // id 进 value 属性做 HTML 转义；label 是注册表文案（同样转义防未来被自由输入污染）
  return `<label class="am-model-check">
    <input type="checkbox" value="${escapeHtml(id)}"${checked ? ' checked' : ''}>
    <span class="am-model-check-name">${escapeHtml(label || id)}</span>
    <span class="am-model-check-id">${escapeHtml(id)}</span>${badge}${probe}
  </label>`;
}

function updateNewModelPreset() {
  const provider = /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value;
  const preset = MODEL_PRESETS[provider];
  if (!preset) return;
  /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value = preset.baseUrl;
  /** @type {HTMLInputElement} */ (document.getElementById('newApiKey')).placeholder = preset.keyOptional
    ? (preset.apiKeyHint || '可选，本地/免费服务可留空')
    : (preset.apiKeyHint || 'sk-...');
  const metaEl = document.getElementById('newProviderMeta');
  if (metaEl) {
    const link = preset.docs ? ` · <a href="${escapeHtml(preset.docs)}" target="_blank" rel="noopener">获取密钥</a>` : '';
    metaEl.innerHTML = escapeHtml(preset.tagline || '') + link;
  }
  const listEl = document.getElementById('presetModelList');
  if (listEl) {
    const rows = preset.models.map(m => _presetModelRowHtml(m.id, m.label, !!m.hot));
    listEl.innerHTML = rows.length
      ? rows.join('')
      : '<div class="am-model-empty">未内置清单——点右侧「获取模型列表」在线拉取，或在下方手动填写</div>';
  }
  const statusEl = document.getElementById('presetFetchStatus');
  if (statusEl) { statusEl.textContent = ''; statusEl.classList.remove('am-fetch-error'); }
}

function toggleAllPresetModels() {
  const boxes = /** @type {HTMLInputElement[]} */ (Array.from(document.querySelectorAll('#presetModelList input[type="checkbox"]')));
  if (!boxes.length) return;
  const checkAll = boxes.some(b => !b.checked);
  boxes.forEach(b => { b.checked = checkAll; });
}

// 「其他模型」输入解析：中英文逗号 / 换行分隔，支持「id | 显示名」
function _parseExtraModelInput(text) {
  return String(text || '').split(/[,，\n]+/).map(s => s.trim()).filter(Boolean).map(seg => {
    const sepIdx = seg.indexOf('|');
    if (sepIdx === -1) return { model: seg, label: '' };
    return { model: seg.slice(0, sepIdx).trim(), label: seg.slice(sepIdx + 1).trim() };
  }).filter(e => e.model);
}

function _setFetchStatus(elId, text, isError) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('am-fetch-error', !!isError);
}

// 添加弹窗密钥取值：优先弹窗输入；留空时回落到该供应商已保存的分组密钥——
// 组里已有密钥时不填也能在线拉清单（与「添加」时空密钥继承组密钥同口径）。
// 返回 fromSaved 让状态行说明密钥来源，用户不至于疑惑密钥从哪来的。
function _urlOriginSafe(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try { return new URL(s).origin.toLowerCase(); } catch { return ''; }
}

function _effectiveModelBaseUrl(cfg) {
  if (!cfg) return '';
  const b = String(cfg.baseUrl || '').trim();
  if (b) return b;
  const preset = (typeof MODEL_PRESETS !== 'undefined' && MODEL_PRESETS[cfg.provider]) || null;
  return (preset && preset.baseUrl) || '';
}

function _pickAuthConfigIdForProvider(provider, targetBaseUrl, modelName = '') {
  const sameProv = userModelConfigs.filter(m => m && m.provider === provider);
  if (!sameProv.length) return '';
  const presetBase = (typeof MODEL_PRESETS !== 'undefined' && MODEL_PRESETS[provider] && MODEL_PRESETS[provider].baseUrl) || '';
  const targetOrigin = _urlOriginSafe(targetBaseUrl || presetBase);
  const isSameOrigin = (m) => {
    if (!targetOrigin) return true;
    const mo = _urlOriginSafe(_effectiveModelBaseUrl(m));
    return !!mo && mo === targetOrigin;
  };
  const hasKey = (m) => (typeof modelHasKey === 'function' ? modelHasKey(m) : !!m.hasKey);
  const sameOriginModels = sameProv.filter(isSameOrigin);
  if (modelName) {
    const exactKeyed = sameOriginModels.find(m => m.model === modelName && hasKey(m));
    if (exactKeyed) return exactKeyed.id || '';
  }
  const ownKeyed = sameOriginModels.find(m => m.keySource === 'model' && hasKey(m));
  if (ownKeyed) return ownKeyed.id || '';
  const anyKeyed = sameOriginModels.find(hasKey);
  if (anyKeyed) return anyKeyed.id || '';
  if (typeof hasGroupKey === 'function' && hasGroupKey(provider)) return '';
  if (sameOriginModels.length) return sameOriginModels[0].id || '';
  return '';
}

function _dialogApiKeyWithFallback(provider, targetBaseUrl = '') {
  const typed = /** @type {HTMLInputElement} */ (document.getElementById('newApiKey')).value.trim();
  const groupSaved = typeof hasGroupKey === 'function' && hasGroupKey(provider);
  const pickedId = _pickAuthConfigIdForProvider(provider, targetBaseUrl);
  const picked = pickedId ? userModelConfigs.find(m => m && m.id === pickedId) : null;
  const entrySaved = !!(picked && (typeof modelHasKey === 'function' ? modelHasKey(picked) : !!picked.hasKey));
  const hasSaved = groupSaved || entrySaved;
  if (typed) return { key: typed, hasSaved, fromSaved: false };
  return { key: '', hasSaved, fromSaved: hasSaved };
}

// 在线补充行去重（纯逻辑，冒烟直测）：已列出的 id 不再追加，保持上游顺序。
// 上游清单本身由后端去重排序，这里只管「清单 vs 弹窗已列出」的差集。
function _freshIdsNotListed(listedIds, freshIds) {
  const seen = new Set(Array.isArray(listedIds) ? listedIds : []);
  return (Array.isArray(freshIds) ? freshIds : []).filter(id => !seen.has(id));
}

// ====== T60 模型探活：列表里有 ≠ 能用，真发一条最小消息验证 ======
// 免费网关常把付费档模型也列进清单（82 个混着），现场换模型的踩坑重灾区。
// 结果按 provider|baseUrl|model 缓存 5 分钟，避免反复点重复烧调用。
const _modelProbeCache = new Map();   // key -> { ok, detail, at }
const MODEL_PROBE_TTL_MS = 5 * 60 * 1000;

function _modelProbeKey(provider, baseUrl, model) {
  return [provider || '', baseUrl || '', model || ''].join('|');
}

async function _probeModelLive(provider, baseUrl, model, apiKey, modelConfigId = '') {
  const key = _modelProbeKey(provider, baseUrl, model);
  const hit = _modelProbeCache.get(key);
  if (hit && Date.now() - hit.at < MODEL_PROBE_TTL_MS) return hit;
  const body = { provider, api_key: apiKey || '', base_url: baseUrl || '', model };
  if (modelConfigId) body.model_config_id = modelConfigId;
  const resp = await fetch('/api/models/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data = await resp.json().catch(() => ({}));
  const result = { ok: !!data.ok, detail: String(data.detail || (data.ok ? '可用' : '探活失败')), at: Date.now() };
  _modelProbeCache.set(key, result);
  return result;
}

function _paintProbeState(row, result) {
  const state = row && row.querySelector('.am-probe-state');
  if (!state) return;
  state.textContent = result.ok ? '✓ 可用' : '✗ 不可用';
  state.title = result.detail || '';
  state.classList.toggle('am-probe-ok', !!result.ok);
  state.classList.toggle('am-probe-bad', !result.ok);
}

// 行内「测活」按钮（添加/更新两个弹窗共用）：凭据与地址取各自弹窗的当前值
async function _probePresetRow(btn, ctxType) {
  const row = btn.closest('.am-model-check');
  const input = row && row.querySelector('input[type="checkbox"]');
  const model = input ? input.value : '';
  if (!model) return;
  let provider = '', baseUrl = '', apiKey = '', modelConfigId = '';
  if (ctxType === 'update') {
    const ctx = _modelUpdateCtx;
    if (!ctx) return;
    provider = ctx.provider;
    baseUrl = ctx.baseUrl;
    const keyEl = /** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey'));
    apiKey = String((keyEl && keyEl.value) || '').trim();
    if (!apiKey) {
      modelConfigId = _pickAuthConfigIdForProvider(provider, baseUrl, model);
    }
  } else {
    provider = /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value;
    baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim();
    apiKey = _dialogApiKeyWithFallback(provider, baseUrl).key;
    if (!apiKey) {
      modelConfigId = _pickAuthConfigIdForProvider(provider, baseUrl, model);
    }
  }
  btn.disabled = true;
  const state = row.querySelector('.am-probe-state');
  if (state) { state.textContent = '探活中…'; state.classList.remove('am-probe-ok', 'am-probe-bad'); }
  let result;
  try {
    result = await _probeModelLive(provider, baseUrl, model, apiKey, modelConfigId);
  } catch (e) {
    result = { ok: false, detail: String((e && e.message) || e), at: 0 };
  }
  btn.disabled = false;
  _paintProbeState(row, result);
}

// 批量测活（添加弹窗）：只探勾选的，4 路并发，状态行报进度
async function probeCheckedPresetModels() {
  const boxes = /** @type {HTMLInputElement[]} */ (Array.from(document.querySelectorAll('#presetModelList input[type="checkbox"]:checked')));
  if (!boxes.length) { _setFetchStatus('presetFetchStatus', '先勾选要探活的模型', true); return; }
  const provider = /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value;
  const baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim();
  const apiKey = _dialogApiKeyWithFallback(provider, baseUrl).key;
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('presetProbeBtn'));
  if (btn) btn.disabled = true;
  const total = boxes.length;
  let done = 0, okCount = 0;
  const queue = boxes.map(b => b.value);
  const worker = async () => {
    while (queue.length) {
      const model = queue.shift();
      const _mcId = apiKey ? '' : _pickAuthConfigIdForProvider(provider, baseUrl, model);
      const r = await _probeModelLive(provider, baseUrl, model, apiKey, _mcId)
        .catch(e => ({ ok: false, detail: String((e && e.message) || e), at: 0 }));
      done++;
      if (r.ok) okCount++;
      const safe = (window.CSS && CSS.escape) ? CSS.escape(model) : model.replace(/"/g, '\\"');
      const input = document.querySelector(`#presetModelList input[value="${safe}"]`);
      _paintProbeState(input && input.closest('.am-model-check'), r);
      _setFetchStatus('presetFetchStatus', `探活中… ${done}/${total}（可用 ${okCount}）`, false);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (btn) btn.disabled = false;
  _setFetchStatus('presetFetchStatus', `探活完成：${total} 个里可用 ${okCount} 个${okCount < total ? '（✗ 的别选，选了也会被上游拒）' : ''}`, false);
}

async function fetchProviderModelList() {
  const provider = /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value;
  const baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim();
  const { key: apiKey, fromSaved } = _dialogApiKeyWithFallback(provider, baseUrl);
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('presetFetchBtn'));
  _setFetchStatus('presetFetchStatus', fromSaved ? '正在获取…（密钥留空，使用已保存的密钥）' : '正在获取…', false);
  if (btn) btn.disabled = true;
  try {
    const pickedId = apiKey ? '' : _pickAuthConfigIdForProvider(provider, baseUrl);
    const resp = await fetch('/api/models/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        api_key: apiKey,
        base_url: baseUrl,
        ...(pickedId ? { model_config_id: pickedId } : {}),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.detail || `API ${resp.status}`);
    if (provider !== /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value) return; // 异步期间换了供应商，弃用
    const listEl = document.getElementById('presetModelList');
    // 已列出的全部行（内置预设 + 之前的在线补充）都是去重口径——重复点获取只刷新统计，
    // 不再堆出多个「在线获取的补充模型」段（2026-09-25 用户反馈）
    const listed = listEl ? Array.from(listEl.querySelectorAll('.am-model-check input')).map(cb => /** @type {HTMLInputElement} */ (cb).value) : [];
    const fresh = _freshIdsNotListed(listed, data.models || []);
    // T60：上游带定价字段时标免费/付费并把免费的排前面；opencode 这类不带
    // 定价的网关没有标注，真活假活交给「测活」（/api/models/probe）
    const meta = (data.meta && typeof data.meta === 'object') ? data.meta : {};
    if (listEl && fresh.length) {
      const empty = listEl.querySelector('.am-model-empty');
      if (empty) empty.remove();
      const ordered = fresh.slice().sort((a, b) => ((meta[b] && meta[b].free) ? 1 : 0) - ((meta[a] && meta[a].free) ? 1 : 0));
      // 追加段独立标记：全选/统计能区分「内置」与「在线补充」；标签只保留一份
      if (!listEl.querySelector('.am-model-group-label')) {
        listEl.insertAdjacentHTML('beforeend', '<div class="am-model-group-label">在线获取的补充模型</div>');
      }
      listEl.insertAdjacentHTML('beforeend', ordered.map(id => _presetModelRowHtml(id, id, false, { free: meta[id] ? meta[id].free : undefined, probe: 'preset' })).join(''));
    }
    const freeCount = fresh.filter(id => meta[id] && meta[id].free === true).length;
    _setFetchStatus('presetFetchStatus', fresh.length
      ? `新增 ${fresh.length} 个可选项（共 ${data.models.length} 个${freeCount ? `，免费 ${freeCount}` : ''}）——拿不准就点「测活勾选项」`
      : `已列出全部 ${data.models.length} 个模型`, false);
  } catch (e) {
    _setFetchStatus('presetFetchStatus', `获取失败：${e.message}（可手填模型名）`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function fetchManualModelList() {
  const provider = /** @type {HTMLInputElement} */ (document.getElementById('newCustomProvider')).value.trim();
  const baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim();
  const { key: apiKey, fromSaved } = _dialogApiKeyWithFallback(provider, baseUrl);
  if (!baseUrl) { _setFetchStatus('manualFetchStatus', '请先填写 API 地址', true); return; }
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('manualFetchBtn'));
  _setFetchStatus('manualFetchStatus', fromSaved ? '正在获取…（密钥留空，使用已保存的密钥）' : '正在获取…', false);
  if (btn) btn.disabled = true;
  try {
    const pickedId = apiKey ? '' : _pickAuthConfigIdForProvider(provider, baseUrl);
    const resp = await fetch('/api/models/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        api_key: apiKey,
        base_url: baseUrl,
        ...(pickedId ? { model_config_id: pickedId } : {}),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.detail || `API ${resp.status}`);
    const ids = data.models || [];
    if (!ids.length) throw new Error('上游返回了空列表');
    const ta = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('newManualModels'));
    if (ta) ta.value = ids.join('\n');
    _setFetchStatus('manualFetchStatus', `已填入 ${ids.length} 个模型，可删减`, false);
  } catch (e) {
    _setFetchStatus('manualFetchStatus', `获取失败：${e.message}（可手动逐行填写）`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 纯添加核心（无 DOM，冒烟直测）：同 provider+model 重复跳过；密钥走组密钥通道
// （非空时统一落组并同步既有条目，空则继承组里已有密钥）。返回实际新增条数。
function addModelsForProvider(provider, apiKey, baseUrl, entries) {
  const preset = MODEL_PRESETS[provider];
  const finalBaseUrl = baseUrl || preset?.baseUrl || '';
  const newKey = String(apiKey || '').trim();
  let added = 0;
  for (const e of entries) {
    if (!e || !e.model) continue;
    if (userModelConfigs.some(c => c.provider === provider && c.model === e.model)) continue;
    addUserModel({ provider, model: e.model, label: e.label || e.model, baseUrl: finalBaseUrl });
    added++;
  }
  if (newKey) saveGroupKey(provider, newKey);
  return added;
}

function _savePresetModels() {
  const provider = /** @type {HTMLSelectElement} */ (document.getElementById('newProvider')).value;
  const preset = MODEL_PRESETS[provider];
  if (!preset) { alert('请选择供应商'); return -1; }
  const apiKey = /** @type {HTMLInputElement} */ (document.getElementById('newApiKey')).value.trim();
  const baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim() || preset.baseUrl;
  const labelOf = id => preset.models.find(m => m.id === id)?.label || '';
  const entries = [];
  document.querySelectorAll('#presetModelList input[type="checkbox"]:checked').forEach(cb => {
    entries.push({ model: /** @type {HTMLInputElement} */ (cb).value, label: labelOf(/** @type {HTMLInputElement} */ (cb).value) });
  });
  for (const extra of _parseExtraModelInput(/** @type {HTMLTextAreaElement} */ (document.getElementById('newExtraModels')).value)) {
    if (!entries.some(e => e.model === extra.model)) entries.push(extra);
  }
  if (!entries.length) { alert('请至少勾选或填写一个模型'); return -1; }
  return addModelsForProvider(provider, apiKey, baseUrl, entries);
}

function _saveManualModels() {
  const provider = /** @type {HTMLInputElement} */ (document.getElementById('newCustomProvider')).value.trim();
  const baseUrl = /** @type {HTMLInputElement} */ (document.getElementById('newBaseUrl')).value.trim();
  const apiKey = /** @type {HTMLInputElement} */ (document.getElementById('newApiKey')).value.trim();
  if (!provider) { alert('请填写供应商名称'); return -1; }
  if (!baseUrl) { alert('请填写 API 地址'); return -1; }
  const entries = [];
  for (const line of String(/** @type {HTMLTextAreaElement} */ (document.getElementById('newManualModels')).value || '').split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    const sepIdx = raw.indexOf('|');
    const model = (sepIdx === -1 ? raw : raw.slice(0, sepIdx)).trim();
    const label = (sepIdx === -1 ? '' : raw.slice(sepIdx + 1)).trim();
    if (model) entries.push({ model, label });
  }
  if (!entries.length) { alert('请至少填写一个模型（每行一个）'); return -1; }
  return addModelsForProvider(provider, apiKey, baseUrl, entries);
}

function saveNewModel() {
  const added = _addModelTab === 'manual' ? _saveManualModels() : _savePresetModels();
  if (added < 0) return; // 校验失败已在对应分支提示
  closeAddModelDialog();
  renderModelList();
  renderModelSelects();
  if (typeof showToast === 'function') {
    showToast(added > 0 ? `已添加 ${added} 个模型` : '没有新增模型（可能都已添加过）');
  }
}

// 组内快捷补模型（设置抽屉模型页「手动添加模型」行内入口，2026-11-14 用户拍板：
// 该按钮语义是往当前供应商的组里加模型，不是再开添加供应商大弹窗；同日再拍板改
// 双框——ID 框逗号批量、名称框按序一一对应，留空自动用 ID，不再写「id | 显示名」）。
// 写入全走 addModelsForProvider（重复跳过、密钥继承组密钥、baseUrl 沿用组配置→预设回落）。
// 返回实际新增条数；-1＝ID 框没解析出任何模型。
function addModelToGroup(provider, rawIds, rawNames) {
  const ids = String(rawIds || '').split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
  if (!ids.length) return -1;
  const names = String(rawNames || '').split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
  const entries = ids.map((id, i) => ({ model: id, label: names[i] || '' }));
  const cfg = (Array.isArray(userModelConfigs) ? userModelConfigs : []).find(c => c && c.provider === provider);
  const added = addModelsForProvider(provider, '', (cfg && cfg.baseUrl) || '', entries);
  renderModelList();
  renderModelSelects();
  if (typeof showToast === 'function') {
    showToast(added > 0 ? `已添加 ${added} 个模型` : '没有新增模型（可能都已添加过）');
  }
  return added;
}

// ====== 组级「更新模型列表」：已添加分组的在线刷新 ======
// 预设清单只是初值，已添加的分组也不会自己跟上上游——组头 ↻ 按钮经
// /api/models/list 在线拉取，与本地条目做差集：新增的可勾选加入，上游已
// 不列出的（下线或未开放）可勾选移除。两段都默认不勾：延续「没主动添加的
// 不进列表」的拍板，也防聚合商一拉几百个被一键灌爆；移除是破坏性操作同理。

// 纯 diff（无 DOM，冒烟直测）：入参去空白去重后对比。added 按上游顺序，
// removed 保持本地出现顺序。
function diffUpstreamModels(existingIds, upstreamIds) {
  const norm = arr => (Array.isArray(arr) ? arr : []).map(s => String(s == null ? '' : s).trim()).filter(Boolean);
  const upstream = [];
  const upSet = new Set();
  for (const id of norm(upstreamIds)) {
    if (!upSet.has(id)) { upSet.add(id); upstream.push(id); }
  }
  const local = [];
  const localSet = new Set();
  for (const id of norm(existingIds)) {
    if (!localSet.has(id)) { localSet.add(id); local.push(id); }
  }
  return {
    added: upstream.filter(id => !localSet.has(id)),
    removed: local.filter(id => !upSet.has(id)),
  };
}

// 纯应用核心（无 DOM，冒烟直测）：新增走 addModelsForProvider（重复跳过、
// 密钥继承组密钥通道），移除逐条 deleteUserModel（悬空槽位引用一并清）。
// 返回实际新增/移除条数。
function _applyModelListDiff(provider, baseUrl, addedEntries, removedModelIds) {
  let addedCount = 0;
  if (Array.isArray(addedEntries) && addedEntries.length) {
    addedCount = addModelsForProvider(provider, '', baseUrl, addedEntries);
  }
  const removeSet = new Set(Array.isArray(removedModelIds) ? removedModelIds : []);
  let removedCount = 0;
  if (removeSet.size) {
    const doomed = userModelConfigs.filter(c => c.provider === provider && removeSet.has(c.model));
    for (const m of doomed) deleteUserModel(m.id);
    removedCount = doomed.length;
  }
  return { added: addedCount, removed: removedCount };
}

// 纯判定（无 DOM，冒烟直测）：更新弹窗「应用更新」何时可用。
// keyChanged 只在输入非空且与已保存组密钥不同时为真——留空＝沿用已保存密钥，
// 避免把空串当「清空」（清空仍走模型面板组头输入框的确认流程）。
function _modelUpdateApplyState(savedKey, typedKey, diff) {
  const saved = String(savedKey == null ? '' : savedKey).trim();
  const typed = String(typedKey == null ? '' : typedKey).trim();
  const added = Array.isArray(diff && diff.added) ? diff.added.length : 0;
  const removed = Array.isArray(diff && diff.removed) ? diff.removed.length : 0;
  const keyChanged = !!typed && typed !== saved;
  const hasDiff = !!(added || removed);
  return { keyChanged, hasDiff, canApply: keyChanged || hasDiff };
}

// 当前更新会话的上下文：{ provider, baseUrl, diff, fetching }；异步回包时靠引用比对弃用过期结果
let _modelUpdateCtx = null;

// 应用按钮可用态统一出口：拉取在途一律禁用；密钥有改动或存在 diff 才可点。
function _syncModelUpdateApplyBtn() {
  const ctx = _modelUpdateCtx;
  const applyBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('umApplyBtn'));
  if (!applyBtn) return;
  if (!ctx || ctx.fetching) { applyBtn.disabled = true; return; }
  const keyEl = /** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey'));
  const typed = keyEl ? keyEl.value : '';
  applyBtn.disabled = !_modelUpdateApplyState('', typed, ctx.diff).canApply;
}

// 输入即刷新按钮态：填了新钥后「应用更新」立刻可点（保存并重取），不再无反应。
function onUmModelKeyInput() {
  _syncModelUpdateApplyBtn();
}

function openModelListUpdate(provider) {
  const entry = userModelConfigs.find(m => m.provider === provider);
  if (!entry) return;
  const baseUrl = entry.baseUrl || MODEL_PRESETS[provider]?.baseUrl || '';
  if (!baseUrl) { alert('该分组没有可用的 API 地址，请先在单个模型配置里补上'); return; }
  _modelUpdateCtx = { provider, baseUrl, diff: null, fetching: false };
  document.getElementById('umGroupTitle').textContent = MODEL_PRESETS[provider]?.name || provider;
  const keyEl = /** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey'));
  if (keyEl) {
    keyEl.value = '';
    keyEl.placeholder = (typeof hasGroupKey === 'function' && hasGroupKey(provider))
      ? '已配置分组密钥，留空不修改'
      : (MODEL_PRESETS[provider]?.apiKeyHint || 'sk-...');
  }
  document.getElementById('umNewSection').hidden = true;
  document.getElementById('umStaleSection').hidden = true;
  document.getElementById('umSameNote').hidden = true;
  document.getElementById('umNewList').innerHTML = '';
  document.getElementById('umStaleList').innerHTML = '';
  document.getElementById('updateModelsDialog').classList.add('show');
  _syncModelUpdateApplyBtn();
  _fetchModelListForUpdate();
}

function refetchModelListUpdate() {
  if (_modelUpdateCtx) _fetchModelListForUpdate();
}

function closeModelListUpdate() {
  document.getElementById('updateModelsDialog').classList.remove('show');
  _modelUpdateCtx = null;
}

async function _fetchModelListForUpdate() {
  const ctx = _modelUpdateCtx;
  if (!ctx) return;
  const provider = ctx.provider;
  const fetchBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('umFetchBtn'));
  const applyBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('umApplyBtn'));
  const statusEl = document.getElementById('umFetchStatus');
  const keyEl = /** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey'));
  const typedAtStart = String((keyEl && keyEl.value) || '').trim();
  ctx.fetching = true;
  statusEl.textContent = '正在从上游获取模型列表…';
  statusEl.classList.remove('um-fetch-error');
  if (fetchBtn) fetchBtn.disabled = true;
  if (applyBtn) applyBtn.disabled = true;
  try {
    // 弹窗里填的新钥优先；留空时按同源有钥优先挑 model_config_id 由服务端补钥
    const modelConfigId = typedAtStart ? '' : _pickAuthConfigIdForProvider(provider, ctx.baseUrl);
    const resp = await fetch('/api/models/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        api_key: typedAtStart,
        base_url: ctx.baseUrl,
        ...(modelConfigId ? { model_config_id: modelConfigId } : {}),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.detail || `API ${resp.status}`);
    // 回包时弹窗已关或已换分组 → 弃用（与添加弹窗「异步期间切换则弃用」同守卫）
    if (_modelUpdateCtx !== ctx || !document.getElementById('updateModelsDialog').classList.contains('show')) return;
    // 拉取期间用户改了密钥：旧回包按旧钥算，弃用，等用户重新获取
    const typedNow = String((/** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey')) || { value: '' }).value || '').trim();
    if (typedNow !== typedAtStart) {
      statusEl.textContent = '分组密钥已更换，请重新获取模型列表。';
      statusEl.classList.remove('um-fetch-error');
      return;
    }
    const existing = userModelConfigs.filter(m => m.provider === provider).map(m => m.model);
    const diff = diffUpstreamModels(existing, data.models || []);
    ctx.diff = diff;
    ctx.meta = (data.meta && typeof data.meta === 'object') ? data.meta : {};
    _renderUpdateDialog(provider, diff, (data.models || []).length, ctx.meta);
  } catch (e) {
    if (_modelUpdateCtx !== ctx) return;
    statusEl.textContent = `获取失败：${e.message}（可在上方「分组密钥」框填写新密钥后重试）`;
    statusEl.classList.add('um-fetch-error');
  } finally {
    if (fetchBtn) fetchBtn.disabled = false;
    if (_modelUpdateCtx === ctx) {
      ctx.fetching = false;
      _syncModelUpdateApplyBtn();
    }
  }
}

function _renderUpdateDialog(provider, diff, upstreamTotal, meta) {
  meta = (meta && typeof meta === 'object') ? meta : {};
  const preset = MODEL_PRESETS[provider];
  const localEntries = userModelConfigs.filter(m => m.provider === provider);
  const presetLabelOf = id => (preset?.models || []).find(m => m.id === id)?.label || '';
  const localLabelOf = id => {
    const hit = localEntries.find(m => m.model === id);
    return hit ? (hit.label || hit.model) : id;
  };
  const statusEl = document.getElementById('umFetchStatus');
  statusEl.classList.remove('um-fetch-error');
  statusEl.textContent = `上游共 ${upstreamTotal} 个模型：新增 ${diff.added.length}，已下线 ${diff.removed.length}，已有 ${localEntries.length - diff.removed.length} 个不受影响`;
  document.getElementById('umNewList').innerHTML = '';
  document.getElementById('umStaleList').innerHTML = '';
  /** @type {HTMLInputElement} */ (document.getElementById('umNewAll')).checked = false;
  /** @type {HTMLInputElement} */ (document.getElementById('umStaleAll')).checked = false;
  // 计数一并重置：上一次打开留下的数字不能漏进这次的小节头
  document.getElementById('umNewCount').textContent = '0';
  document.getElementById('umStaleCount').textContent = '0';
  document.getElementById('umNewSection').hidden = !diff.added.length;
  document.getElementById('umStaleSection').hidden = !diff.removed.length;
  document.getElementById('umSameNote').hidden = !!(diff.added.length || diff.removed.length);
  if (diff.added.length) {
    document.getElementById('umNewCount').textContent = String(diff.added.length);
    document.getElementById('umNewList').innerHTML = diff.added.map(id => _presetModelRowHtml(id, presetLabelOf(id) || id, false, { free: meta[id] ? meta[id].free : undefined, probe: 'update' })).join('');
  }
  if (diff.removed.length) {
    document.getElementById('umStaleCount').textContent = String(diff.removed.length);
    document.getElementById('umStaleList').innerHTML = diff.removed.map(id => _presetModelRowHtml(id, localLabelOf(id), false)).join('');
  }
  _syncModelUpdateApplyBtn();
}

// 小节头「全选」复选框：只管自己小节里的行
function toggleUmSectionAll(listId, checked) {
  document.querySelectorAll('#' + listId + ' input[type="checkbox"]').forEach(cb => { /** @type {HTMLInputElement} */ (cb).checked = !!checked; });
}

function applyModelListUpdate() {
  const ctx = _modelUpdateCtx;
  if (!ctx || ctx.fetching) return;
  const provider = ctx.provider;
  const statusEl = document.getElementById('umFetchStatus');
  const keyEl = /** @type {HTMLInputElement|null} */ (document.getElementById('umApiKey'));
  const typedKey = String((keyEl && keyEl.value) || '').trim();
  const state = _modelUpdateApplyState('', typedKey, ctx.diff);
  if (!state.canApply) {
    statusEl.textContent = '没有可应用的变更：请在上方填写新密钥，或先「重新获取」并勾选模型增删。';
    statusEl.classList.remove('um-fetch-error');
    return;
  }
  // 先落密钥：新增模型经 addModelsForProvider 继承的正是组密钥
  if (state.keyChanged) saveGroupKey(provider, typedKey);
  if (state.hasDiff) {
    const addedEntries = Array.from(document.querySelectorAll('#umNewList input[type="checkbox"]:checked')).map(cb => {
      const id = /** @type {HTMLInputElement} */ (cb).value;
      return { model: id, label: (MODEL_PRESETS[provider]?.models || []).find(m => m.id === id)?.label || '' };
    });
    const removedIds = Array.from(document.querySelectorAll('#umStaleList input[type="checkbox"]:checked')).map(cb => /** @type {HTMLInputElement} */ (cb).value);
    if (!addedEntries.length && !removedIds.length) {
      if (state.keyChanged) {
        statusEl.textContent = '分组密钥已保存；请先勾选要加入或移除的模型，或点「取消」关闭弹窗。';
        statusEl.classList.remove('um-fetch-error');
        _syncModelUpdateApplyBtn();
        return;
      }
      closeModelListUpdate();
      return;
    }
    const res = _applyModelListDiff(provider, ctx.baseUrl, addedEntries, removedIds);
    closeModelListUpdate();
    renderModelList();
    renderModelSelects();
    if (typeof showToast === 'function') {
      showToast(`已更新「${MODEL_PRESETS[provider]?.name || provider}」：新增 ${res.added} 个，移除 ${res.removed} 个${state.keyChanged ? '，分组密钥已更新' : ''}`);
    }
    return;
  }
  // 只改了密钥：本次已成功拉过且与上游一致 → 保存即完成；否则保存后自动重试
  if (ctx.diff) {
    closeModelListUpdate();
    renderModelList();
    renderModelSelects();
    if (typeof showToast === 'function') {
      showToast(`「${MODEL_PRESETS[provider]?.name || provider}」分组密钥已保存，模型列表与上游一致`);
    }
    return;
  }
  statusEl.textContent = '分组密钥已保存，正在重新获取模型列表…';
  statusEl.classList.remove('um-fetch-error');
  if (typeof showToast === 'function') showToast('分组密钥已保存');
  _fetchModelListForUpdate();
}


// ====== 模型配置向导（2026-10-26 简化计划 3）======
// 上手第一道坎是模型配置：没配主模型时首屏弹一屏向导——选预设 → 填 key → 测通，
// 测通即自动入列并坐进主模型槽（agent）。「测通」复用 T60 的 /api/models/probe
// （真发一条最小消息，结果缓存 5 分钟）；行为红线：打开向导本身零网络请求。
// 入口：ui.js load 尾部 modelWizardMaybeShow（返回 true 表示接管了首启流程）；
// 「稍后再说」只收本次加载（不落盘）——没配完刷新还会再弹，配完永不再弹。
let _wizardState = null;        // { provider }
let _wizardBusy = false;        // 测通在途：按钮防重复点
let _wizardAfterReady = null;   // 向导退场后接手的首次引导回调（ui.js 传入）

function _wizardConfigured() {
  const model = getActiveModelForRole('agent');
  return !!(model && (model.model || model.name));
}

function modelWizardMaybeShow(afterReady) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return false; // 查阅模式不打扰
  if (_wizardConfigured()) return false;
  _wizardAfterReady = typeof afterReady === 'function' ? afterReady : null;
  modelWizardRenderProviders();
  document.getElementById('modelWizardOverlay').classList.add('show');
  return true;
}

function _wizardRunAfterReady() {
  const cb = _wizardAfterReady;
  _wizardAfterReady = null;
  if (cb) cb();
}

function modelWizardSkip() {
  document.getElementById('modelWizardOverlay').classList.remove('show');
  _wizardRunAfterReady();
}

// 胶囊里只放短名：括号里的补充说明（本地/聚合/公司名）放 title 与选中后的说明行，
// 否则 17 个服务商在 620px 里要占五六行，又把表单顶到滚动区外。
function _wizardShortName(name) {
  const full = String(name || '').trim();
  const short = full.replace(/[（(][^）)]*[）)]/g, '').trim();
  return short || full;
}

function modelWizardRenderProviders() {
  const grid = document.getElementById('mwProviderGrid');
  if (!grid) return;
  if (!_wizardState) _wizardState = { provider: Object.keys(MODEL_PRESETS)[0] };
  const check = '<svg class="mw-chip-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5 12.5 10 17.5 19 7"></polyline></svg>';
  grid.innerHTML = Object.entries(MODEL_PRESETS).map(([id, p]) => {
    const local = p.keyOptional ? '<span class="mw-chip-tag">本地</span>' : '';
    return `<button type="button" class="mw-provider-card${id === _wizardState.provider ? ' active' : ''}" data-provider="${escapeHtml(id)}" title="${escapeHtml(p.name)}" onclick="modelWizardPickProvider('${escapeHtml(id)}')">
      <span class="mw-provider-name">${escapeHtml(_wizardShortName(p.name))}</span>${local}${check}
    </button>`;
  }).join('');
  _wizardApplyProvider();
}

function modelWizardPickProvider(id) {
  if (!MODEL_PRESETS[id]) return;
  _wizardState = { provider: id };
  _wizardApplyProvider();
  _setMwStatus('', false);
}

// 选中供应商后的就地刷新：胶囊高亮 / meta 文案 / 密钥提示（带申请链接）/ 模型清单
// （热门档排前；注册表没列模型的供应商如豆包改手填，进阶拉全量清单去模型设置）
function _wizardApplyProvider() {
  const id = _wizardState ? _wizardState.provider : '';
  const preset = MODEL_PRESETS[id];
  if (!preset) return;
  document.querySelectorAll('#mwProviderGrid .mw-provider-card').forEach(c => {
    c.classList.toggle('active', /** @type {HTMLElement} */ (c).dataset.provider === id);
  });
  const meta = document.getElementById('mwProviderMeta');
  if (meta) meta.textContent = preset.tagline || '';
  const aside = document.getElementById('mwKeyAside');
  if (aside) aside.textContent = preset.keyOptional ? '本地服务可留空' : '';
  const keyInput = /** @type {HTMLInputElement|null} */ (document.getElementById('mwApiKey'));
  if (keyInput) {
    keyInput.placeholder = preset.keyOptional
      ? '无需密钥，可留空'
      : '粘贴 API 密钥，例如 sk-...';
  }
  const hint = document.getElementById('mwKeyHint');
  if (hint) {
    hint.innerHTML = preset.keyOptional
      ? ''
      : (preset.docs
        ? '还没有密钥？<a href="' + escapeHtml(preset.docs) + '" target="_blank" rel="noopener">去 ' + escapeHtml(preset.name) + ' 控制台申请</a>' + (preset.apiKeyHint ? '（' + escapeHtml(preset.apiKeyHint) + '）' : '')
        : escapeHtml(preset.apiKeyHint || ''));
  }
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('mwModelSelect'));
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('mwModelInput'));
  const models = (preset.models || []).slice().sort((a, b) => ((b.hot ? 1 : 0) - (a.hot ? 1 : 0)));
  if (models.length) {
    sel.hidden = false;
    input.hidden = true;
    sel.innerHTML = models.map(m =>
      `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}${m.hot ? ' · 推荐' : ''}</option>`).join('');
  } else {
    sel.hidden = true;
    input.hidden = false;
    input.value = '';
    input.placeholder = '填写模型 ID（该服务商清单在线获取，可在模型设置里拉取）';
  }
}

function _setMwStatus(msg, kind) {
  const el = document.getElementById('mwStatus');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('error', kind === true || kind === 'error');
  el.classList.toggle('ok', kind === 'ok');
}

// 「测通并开始使用」：本地先校验（供应商/模型/密钥），过了就真发一条最小消息；
// 通了才落库（addModelsForProvider：入列＋组密钥）并坐进主模型槽。没通不写任何
// 配置——用户换 key 或换模型重试，不留半成品。
async function modelWizardGo() {
  if (_wizardBusy) return;
  const preset = MODEL_PRESETS[_wizardState ? _wizardState.provider : ''];
  if (!preset) { _setMwStatus('先选一个服务商', true); return; }
  const provider = _wizardState.provider;
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('mwModelSelect'));
  const model = sel.hidden
    ? String(/** @type {HTMLInputElement} */ (document.getElementById('mwModelInput')).value || '').trim()
    : sel.value;
  if (!model) { _setMwStatus('请选择或填写一个模型', true); return; }
  const apiKey = String(/** @type {HTMLInputElement} */ (document.getElementById('mwApiKey')).value || '').trim();
  if (!apiKey && !preset.keyOptional && !(typeof hasGroupKey === 'function' && hasGroupKey(provider))) {
    _setMwStatus('先填 API 密钥' + (preset.apiKeyHint ? '（' + preset.apiKeyHint + '）' : ''), true);
    document.getElementById('mwApiKey').focus({ preventScroll: true });
    return;
  }
  const baseUrl = preset.baseUrl || '';
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('mwGoBtn'));
  _wizardBusy = true;
  if (btn) btn.disabled = true;
  _setMwStatus('正在测通（真发一条最小消息，几秒钟）…', false);
  let result;
  try {
    const _wMcId = apiKey ? '' : _pickAuthConfigIdForProvider(provider, baseUrl, model);
    result = await _probeModelLive(provider, baseUrl, model, apiKey, _wMcId);
  } catch (e) {
    result = { ok: false, detail: String((e && e.message) || e), at: 0 };
  }
  _wizardBusy = false;
  if (btn) btn.disabled = false;
  if (!result || !result.ok) {
    _setMwStatus('没测通：' + ((result && result.detail) || '未知原因') + '。检查密钥或换一个模型再试。', true);
    return;
  }
  addModelsForProvider(provider, apiKey, baseUrl, [{ model, label: ((preset.models || []).find(m => m.id === model) || {}).label || '' }]);
  const entry = userModelConfigs.find(c => c.provider === provider && c.model === model);
  if (entry) {
    activeModels.agent_model = entry.id;
    persistActiveModels();
    renderModelSelects();
  }
  _setMwStatus('✓ 测通了！模型已就位，开始提问吧。', 'ok');
  setTimeout(() => {
    document.getElementById('modelWizardOverlay').classList.remove('show');
    _wizardRunAfterReady();
  }, 900);
}

// 左下「高级：手动添加模型」：让给既有添加弹窗（预设/手动两页签都在那边）；
// 向导收起且本次不再弹（引导也撤——用户自选了进阶路线，别再叠一层浮层）。
function modelWizardOpenManual() {
  document.getElementById('modelWizardOverlay').classList.remove('show');
  _wizardAfterReady = null;
  showAddModelDialog();
}
