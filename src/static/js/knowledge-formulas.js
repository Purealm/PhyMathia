// @ts-check
// 拆自 knowledge.js（公式速查库：去重/缓存/渲染/定位/删除）
// ====== 公式速查库 ======
const FORMULAS_STORAGE_KEY = 'phymathia_formulas';
let kpFormulaCache = null;

function _formulaKey(latex) {
  return _canonicalFormulaText(latex);
}

function _canonicalFormulaText(latex) {
  let s = _stripFormulaDelimiters(_normalizeFormulaLatex(latex));
  s = s.replace(/\\qquad|\\quad|\\,/g, ' ');
  s = s.replace(/\\;/g, ' ').replace(/;/g, ' ');
  s = s.replace(/\\cdot/g, ' ');
  s = s.replace(/\s+/g, ' ').replace(/\s*([=,+\-*/])\s*/g, '$1');
  return s.trim();
}

function dedupeFormulaItems(items) {
  const map = items && typeof items === 'object' && !Array.isArray(items) ? items : {};
  const groups = {};
  for (const id in map) {
    const it = map[id];
    if (!it || typeof it.latex !== 'string') continue;
    const latex = _normalizeFormulaLatex(it.latex);
    if (latex) it.latex = latex;
    // T146：按公式全局合并（不再按会话分区），归属写 sessionIds
    const key = _formulaKey(it.latex);
    if (!key) continue;
    // 2026-10-12：闸门不过的「公式」不进合并结果（与后端 _dedupe_formula_map 同口径）
    // ——POST /api/formulas 从未收过这类条目，留着就是永远同步不上的本地僵尸
    if (!_looksLikeFormula(it.latex)) continue;
    if (!groups[key]) groups[key] = [];
    groups[key].push([id, it]);
  }
  const normalized = {};
  const mergeFields = ['concept', 'meaning', 'meaningSource', 'topic', 'related', 'messageId', 'moduleKey', 'nodeId'];
  for (const entries of Object.values(groups)) {
    const sourceRank = item => ((item.meaningSource || '') === 'model' ? 0 : 1);
    entries.sort((a, b) =>
      (sourceRank(a[1]) - sourceRank(b[1])) ||
      ((b[1].createdAt || 0) - (a[1].createdAt || 0))
    );
    const keepId = entries[0][0];
    const keep = entries[0][1];
    for (const [, other] of entries.slice(1)) {
      for (const field of mergeFields) {
        if (!keep[field] && other[field]) keep[field] = other[field];
      }
    }
    // T146：跨会话归属合并（保留条自身 sessionId 恒在首位）
    const sids = [];
    const seenSids = new Set();
    for (const [, item] of entries) {
      for (const sid of [item.sessionId, ...(item.sessionIds || [])]) {
        if (sid && !seenSids.has(sid)) { seenSids.add(sid); sids.push(sid); }
      }
    }
    if (sids.length > 1) keep.sessionIds = sids;
    if (!keep.sessionId && sids.length) keep.sessionId = sids[0];
    normalized[keepId] = keep;
  }
  return normalized;
}

function getFormulaCache() {
  if (kpFormulaCache) return kpFormulaCache;
  try {
    const raw = localStorage.getItem(FORMULAS_STORAGE_KEY);
    kpFormulaCache = dedupeFormulaItems(raw ? JSON.parse(raw) : {});
    setFormulaCache(kpFormulaCache);
  } catch { kpFormulaCache = {}; }
  return kpFormulaCache;
}

function setFormulaCache(items) {
  kpFormulaCache = items;
  try {
    const cleaned = dedupeFormulaItems(items);
    kpFormulaCache = cleaned;
    localStorage.setItem(FORMULAS_STORAGE_KEY, JSON.stringify(cleaned));
  } catch (e) {}
}

async function deleteFormulasBySession(sessionId) {
  const items = getFormulaCache();
  let changed = false;
  const removedIds = [];
  for (const id in items) {
    const it = items[id];
    // T146：sessionIds 感知——还有别的归属就摘除该会话并改主会话，全没了才删
    const sids = [...new Set([it.sessionId, ...(it.sessionIds || [])].filter(Boolean))];
    if (!sids.includes(sessionId)) continue;
    const rest = sids.filter(s => s !== sessionId);
    if (rest.length) {
      it.sessionIds = rest;
      it.sessionId = rest[0];
    } else {
      delete items[id];
      removedIds.push(id);
    }
    changed = true;
  }
  // 537：整删条目先落本地已删清单（口径与 confirmDeleteFormula 一致，DELETE
  // 失败随下一次推送补登）
  if (removedIds.length) _formulaMarkDeleted(removedIds);
  if (changed) setFormulaCache(items);
  // 服务端按会话删除（超时兜底 T195：无 signal 挂死会卡住清空/删会话链收尾）
  try {
    const resp = await fetch('/api/formulas?session_id=' + encodeURIComponent(sessionId), { method: 'DELETE', signal: AbortSignal.timeout(10000) });
    if (!resp.ok) console.warn('Delete formulas by session not ok:', resp.status);
  } catch (err) {
    console.warn('Delete formulas by session failed:', err);
  }
}

function _formulaContentFingerprint(item) {
  if (!item || typeof item !== 'object') return '';
  return JSON.stringify([
    _normalizeFormulaLatex(item.latex || ''),
    item.concept || '',
    item.meaning || '',
    item.meaningSource || 'local',
    item.topic || '',
    Array.isArray(item.related) ? item.related : [],
    item.sessionId || '',
    Array.isArray(item.sessionIds) ? item.sessionIds : [],
    item.messageId || '',
    item.moduleKey || '',
    item.nodeId || '',
  ]);
}

// ===== 步骤 09（A-8）：公式 outbox + 服务端回执盖章（与知识侧同款契约） =====
// 本地改动只入 outbox 草稿，提交 /api/formulas/sync 由服务端唯一裁判；回执逐条
// accepted/updated/merged/rejected 覆盖本地，rejected 移入「未收入草稿箱」绝不并回。
function _kpFormulaReadOutbox() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FORMULAS_OUTBOX);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter(op => op && typeof op === 'object' && op.item && typeof op.item === 'object') : [];
  } catch (e) { return []; }
}

function _kpFormulaWriteOutbox(list) {
  safeLocalStorageSet(STORAGE_KEY_FORMULAS_OUTBOX, JSON.stringify(Array.isArray(list) ? list : []));
}

function _kpFormulaEnqueueOps(items) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return 0;
  const outbox = _kpFormulaReadOutbox();
  const pendingSigs = {};
  for (const op of outbox) { if (op.item && op.item.id) pendingSigs[op.item.id] = _kpItemSig(op.item); }
  let added = 0;
  for (const item of (items || [])) {
    if (!item || typeof item !== 'object' || !item.id) continue;
    const sig = _kpItemSig(item);
    if (pendingSigs[item.id] === sig) continue;
    outbox.push({ clientOpId: _kpNewOpId(), clientDraftId: String(item.id), item });
    added++;
  }
  if (added) _kpFormulaWriteOutbox(outbox);
  return added;
}

function _kpApplyFormulaReceipt(data, sentOps) {
  let local = {};
  try {
    const raw = localStorage.getItem(FORMULAS_STORAGE_KEY);
    const v = raw ? JSON.parse(raw) : {};
    local = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (e) { local = {}; }
  const rejected = _kpReadJsonMap(STORAGE_KEY_FORMULAS_REJECTED);
  const opById = {};
  for (const op of (sentOps || [])) if (op.clientOpId) opById[op.clientOpId] = op;
  let accepted = 0;
  let rejectedN = 0;
  for (const res of (data.results || [])) {
    const op = opById[res.clientOpId] || null;
    const draftId = res.clientDraftId || (op && op.clientDraftId) || '';
    if (res.status === 'accepted' || res.status === 'updated' || res.status === 'merged') {
      accepted++;
      const cid = res.canonicalId;
      if (draftId && draftId !== cid) delete local[draftId];
      if (res.canonicalItem && cid) local[cid] = res.canonicalItem;
    } else if (res.status === 'rejected') {
      rejectedN++;
      if (res.reasonCode === 'tombstoned') {
        if (draftId) delete local[draftId];
      } else if (draftId && local[draftId]) {
        rejected[draftId] = { item: local[draftId], reasonCode: res.reasonCode || '', message: res.message || '', at: Date.now() };
        delete local[draftId];
      }
    }
  }
  for (const it of (data.upserts || [])) { if (it && it.id) local[it.id] = it; }
  for (const id of (data.removedIds || [])) delete local[id];
  const tombstones = (data.tombstones && typeof data.tombstones === 'object') ? data.tombstones : {};
  for (const id in tombstones) delete local[id];
  if (data.fullSyncRequired && data.formulas && typeof data.formulas === 'object' && !Array.isArray(data.formulas)) {
    local = {};
    for (const id in data.formulas) {
      const it = data.formulas[id];
      if (it && typeof it === 'object') local[id] = it;
    }
  }
  const sentIds = {};
  for (const op of (sentOps || [])) if (op.clientOpId) sentIds[op.clientOpId] = 1;
  const rest = _kpFormulaReadOutbox().filter(op => !(op.clientOpId && sentIds[op.clientOpId]));
  _kpFormulaWriteOutbox(rest);
  for (const op of rest) { if (op.item && op.item.id) local[op.item.id] = op.item; }
  setFormulaCache(local);
  safeLocalStorageSet(STORAGE_KEY_FORMULAS_REJECTED, JSON.stringify(rejected));
  if (typeof data.revision === 'number') safeLocalStorageSet(STORAGE_KEY_FORMULAS_REV, String(data.revision));
  return { accepted: accepted, rejected: rejectedN };
}

async function _kpFormulaSyncFlush(opts) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return false;
  const outbox = _kpFormulaReadOutbox();
  const deleted = (opts && opts.deleted && typeof opts.deleted === 'object') ? opts.deleted : _readFormulaDeleted();
  if (!outbox.length && !Object.keys(deleted || {}).length) return true;
  const body = {
    protocol: 2,
    ops: outbox.map(op => ({ clientOpId: op.clientOpId, clientDraftId: op.clientDraftId, item: op.item })),
    deleted: deleted || {},
  };
  let revRaw = '';
  try { revRaw = (localStorage.getItem(STORAGE_KEY_FORMULAS_REV) || '').trim(); } catch (e) {}
  if (/^\d+$/.test(revRaw)) body.baseRevision = Number(revRaw);
  const resp = await fetch('/api/formulas/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error('Formula sync HTTP ' + resp.status);
  const data = await resp.json();
  const stat = _kpApplyFormulaReceipt(data, outbox);
  if (stat.rejected > 0 && typeof showToast === 'function') {
    showToast('已同步 ' + stat.accepted + ' 条公式，' + stat.rejected + ' 条未收入草稿箱');
  }
  return data;
}

// 面板加载/快速刷新共用：服务端响应即基线，本地独有公式作为草稿入 outbox 提交盖章
function _kpFormulaQuickMerge(serverFormulas, localFormulas, deletedFormulas) {
  const outbox = _kpFormulaReadOutbox();
  const drafted = {};
  for (const op of outbox) { if (op.item && op.item.id) drafted[op.item.id] = 1; }
  const extras = [];
  for (const id in (localFormulas || {})) {
    if (!serverFormulas[id] && !(deletedFormulas && deletedFormulas[id]) && !drafted[id]) extras.push(localFormulas[id]);
  }
  const merged = dedupeFormulaItems({ ...(localFormulas || {}), ...serverFormulas });
  for (const op of outbox) { if (op.item && op.item.id) merged[op.item.id] = op.item; }
  setFormulaCache(merged);
  if (extras.length) _kpFormulaEnqueueOps(extras);
  return extras.length > 0;
}

async function saveFormulasToServer(formulas) {
  if (!formulas || formulas.length === 0) return;
  const cache = getFormulaCache();
  const nextCache = { ...cache };
  const pending = [];
  let changed = false;
  for (const item of formulas) {
    const latex = _normalizeFormulaLatex(item.latex);
    const normalized = _stripFormulaDelimiters(latex);
    if (!_looksLikeFormula(normalized)) continue;
    const key = _formulaKey(latex);
    // T146：全局找同公式（不再限同会话），跨会话归属并入 sessionIds
    const existing = Object.values(nextCache).find(it => _formulaKey(it.latex) === key);
    if (existing) {
      const candidate = { ...existing };
      const beforeFp = _formulaContentFingerprint(existing);
      const incomingSource = item.meaningSource || 'local';
      const existingSource = existing.meaningSource || 'local';
      if (
        item.meaning &&
        existing.meaning !== item.meaning &&
        (incomingSource === 'model' || existingSource !== 'model')
      ) {
        candidate.meaning = item.meaning;
        candidate.meaningSource = incomingSource;
      }
      if (item.concept && (!existing.concept || /(相关公式|物理视角|数学视角)/.test(existing.concept))) {
        candidate.concept = item.concept;
      }
      if (item.messageId && !existing.messageId) {
        candidate.messageId = item.messageId;
      }
      if (item.moduleKey && !existing.moduleKey) {
        candidate.moduleKey = item.moduleKey;
      }
      // T146：并入本次会话归属（若尚不是它的归属之一）
      const inSid = item.sessionId || '';
      if (inSid && inSid !== existing.sessionId && !(existing.sessionIds || []).includes(inSid)) {
        candidate.sessionIds = [...new Set([existing.sessionId, ...(existing.sessionIds || []), inSid].filter(Boolean))];
      }
      if (_formulaContentFingerprint(candidate) !== beforeFp) {
        nextCache[candidate.id] = candidate;
        changed = true;
        pending.push(candidate);
      }
      continue;
    }

    const id = item.id || ('f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12));
    const saved = {
      id,
      latex,
      concept: item.concept || '',
      meaning: item.meaning || '',
      meaningSource: item.meaningSource || 'local',
      topic: item.topic || '',
      related: item.related || [],
      sessionId: item.sessionId || '',
      messageId: item.messageId || '',
      moduleKey: item.moduleKey || '',
      nodeId: item.nodeId || '',
      createdAt: item.createdAt || Date.now(),
    };
    nextCache[id] = saved;
    pending.push(saved);
    changed = true;
  }
  if (!pending.length) return;

  const snapshot = pending.map(item => ({ ...item }));
  if (changed) {
    const latest = getFormulaCache();
    for (const savedItem of snapshot) {
      latest[savedItem.id] = savedItem;
    }
    setFormulaCache(latest);
  }
  // 537：删除清单随同步请求携带（DELETE 失败时服务端据此补登墓碑并清残留）
  const deletedPayload = _readFormulaDeleted();
  // 步骤 09（A-8）：不再全量推回——pending 只入 outbox 草稿，提交 /api/formulas/sync
  // 由服务端裁决并按回执覆盖本地（非 2xx 不当作成功，草稿留在 outbox 重试）
  _kpFormulaEnqueueOps(snapshot);
  const savePromise = kpFormulaSaveQueue
    .catch(() => false)
    .then(async () => _kpFormulaSyncFlush({ deleted: deletedPayload }));
  kpFormulaSaveQueue = savePromise.then(() => undefined, err => {
    console.warn('Save formulas to server failed:', err);
  });
  return savePromise;
}

function switchKpTab(tab) {
  document.querySelectorAll('.kp-tab').forEach(b => b.classList.toggle('active', /** @type {HTMLElement} */ (b).dataset.tab === tab));
  document.getElementById('kpKnowledgeView').style.display = tab === 'knowledge' ? '' : 'none';
  document.getElementById('kpFormulasView').style.display = tab === 'formulas' ? '' : 'none';
  // 优化按钮随 tab 换语义（T148：知识点页「优化摘要」/ 公式页「优化含义」），
  // 进度状态在模块级变量里，切 tab 即恢复显示
  _syncKpOptimizeWidgets();
  // 标签页记忆（仅 knowledge/formulas 两个合法值入 localStorage，键在 config.js）
  if (tab === 'knowledge' || tab === 'formulas') {
    try { localStorage.setItem(STORAGE_KEY_KP_TAB, tab); } catch (e) {}
  }
  if (tab === 'formulas') loadFormulas();
}

async function loadFormulas() {
  const requestSeq = ++kpFormulaLoadSeq;
  // 先显示本地缓存，服务端请求只负责补齐，避免保存期间界面为空。
  renderFormulaList();
  await kpFormulaSaveQueue.catch(() => false);
  try {
    // 537：墓碑登记表并行拉（自带 catch 落 null，网络挂不拖垮整轮加载）——
    // 下面「保留本地有而服务端没有的」离线收藏兜底必须先剔除已删 id，否则
    // 兄弟标签页删掉的公式会借本地残留副本一直活着并被收集链推回复活
    const [resp, fdelResp] = await Promise.all([
      fetch('/api/formulas', { cache: 'no-cache' }),
      fetch('/api/formulas/deleted-ids', { cache: 'no-cache' }).catch(() => null),
    ]);
    if (resp.ok) {
      const data = await resp.json();
      if (requestSeq !== kpFormulaLoadSeq) return;
      let fdelData = null;
      if (fdelResp && fdelResp.ok) {
        try { fdelData = await fdelResp.json(); } catch (e) { fdelData = null; }
      }
      const deletedMap = _formulaMergeDeleted(fdelData && fdelData.deleted);
      const merged = {};
      for (const it of (data.items || [])) {
        if (!deletedMap[it.id]) merged[it.id] = it;
      }
      // 保留本地有而服务端没有的（离线收藏兜底；已删 id 不在其列）——步骤 09 起
      // 这些本地独有公式作为草稿入 outbox 提交 /sync 盖章，由服务端裁决去留
      const cache = getFormulaCache();
      const extras = [];
      for (const id in cache) {
        if (deletedMap[id]) continue;
        if (!merged[id]) {
          merged[id] = cache[id];
          extras.push(cache[id]);
        } else if (!merged[id].nodeId && cache[id].nodeId) {
          merged[id].nodeId = cache[id].nodeId;
        }
      }
      setFormulaCache(dedupeFormulaItems(merged));
      if (extras.length && typeof _kpFormulaEnqueueOps === 'function') {
        _kpFormulaEnqueueOps(extras);
        kpFormulaSaveQueue = kpFormulaSaveQueue.catch(() => false)
          .then(() => _kpFormulaSyncFlush().catch(() => false));
      }
    }
  } catch (err) {
    console.warn('Load formulas failed, use local cache:', err);
  }
  renderFormulaList();
}

// 公式搜索与知识点页 filterKnowledge 同款 200ms 防抖（空输入立即执行，回退场景不等）
let _kpFormulaFilterTimer = 0;
function filterFormulas() {
  const input = document.getElementById('kpFormulaSearch');
  kpFormulaRenderLimit = KP_PAGE_SIZE; // 搜索词变化重置分批上限
  if (_kpFormulaFilterTimer) { clearTimeout(_kpFormulaFilterTimer); _kpFormulaFilterTimer = 0; }
  if (!input || !/** @type {HTMLInputElement} */ (input).value.trim()) { renderFormulaList(); return; }
  _kpFormulaFilterTimer = setTimeout(() => { _kpFormulaFilterTimer = 0; renderFormulaList(); }, 200);
}

// 公式速查「加载更多」：与时间线同款分批（初始 60，每次 +60）
function loadMoreFormulas() {
  kpFormulaRenderLimit += KP_PAGE_SIZE;
  renderFormulaList();
}

function _cleanFormulaConcept(item) {
  const raw = String(item.concept || '')
    .replace(/^[🔬📐🧠💡🗺️]+\s*/, '')
    .trim();
  const moduleHeading = /(物理直觉|数学本质|物理视角|数学视角|知识图谱|延伸思考|PhyMathia|学习卡片)/;
  if (!raw || moduleHeading.test(raw)) {
    const meaning = String(item.meaning || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const colonMatch = meaning.match(/^([^：，。；、]{2,24})[：:]/);
    if (colonMatch && !moduleHeading.test(colonMatch[1])) return colonMatch[1].trim();
    const match = meaning.match(/^([^，。；、]{2,24})是/);
    if (match && !moduleHeading.test(match[1])) return match[1].trim();
    return '相关公式';
  }
  return raw.replace(/的?(本质|原理|物理意义|数学意义|数学本质|含义|解释|相关公式)$/, '').trim();
}

function renderFormulaList() {
  _kpBindDelegates();
  const listEl = document.getElementById('kpFormulaList');
  const items = Object.values(getFormulaCache());
  const search = (/** @type {HTMLInputElement|null} */ (document.getElementById('kpFormulaSearch'))?.value || '').toLowerCase().trim();
  let filtered = items;
  if (search) {
    filtered = filtered.filter(it =>
      (it.concept || '').toLowerCase().includes(search) ||
      (it.meaning || '').toLowerCase().includes(search) ||
      (it.topic || '').toLowerCase().includes(search) ||
      (it.latex || '').toLowerCase().includes(search) ||
      (it.related || []).some(t => String(t).toLowerCase().includes(search))
    );
  }
  // 结果计数（公式页无统计条，常显）
  const formulaCountEl = document.getElementById('kpFormulaCount');
  if (formulaCountEl) formulaCountEl.textContent = '共 ' + filtered.length + ' 条';
  filtered.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (filtered.length === 0) {
      listEl.innerHTML = `<div class="kp-empty"><div class="kp-empty-icon">${UI_ICON_SVG.formula}</div><div class="kp-empty-text">${escapeHtml(search ? '没有找到匹配的公式' : '还没有公式，提问回答会自动收集公式，收藏回复时也可手动填写')}</div></div>`;
    return;
  }

  // 分批渲染：上限随「加载更多」增长（搜索变化时已重置）
  const totalCount = filtered.length;
  if (totalCount > kpFormulaRenderLimit) filtered = filtered.slice(0, kpFormulaRenderLimit);

  // 先过滤后渲染：语义层不合格的条目（单字符/纯命令/纯单位等，旧库已存的不再显示）
  // 在进 KaTeX 编译与 HTML 构建之前剔除，不再为废条目白跑 renderToString
  const qualified = [];
  for (const it of filtered) {
    // 渲染前清洗兜底（服务端返回的条目也可能未标准化）
    const latex = _stripFormulaDelimiters(_normalizeFormulaLatex(it.latex));
    if (_looksLikeFormula(latex)) qualified.push({ it, latex });
  }

  let html = '';
  for (const { it, latex } of qualified) {
    // 工具层：KaTeX 语法校验（throwOnError:false 时非法命令输出 katex-error 标记 → 跳过）
    const latexHtml = _katexHtml(latex);
    if (!latexHtml || /katex-error/.test(latexHtml)) continue;
    let relatedTags = (it.related || []).map(t => String(t).trim()).filter(Boolean);
    const rawConcept = String(it.concept || '');
    if (/物理视角|物理直觉/.test(rawConcept)) {
      relatedTags = relatedTags.filter(t => t !== '数学');
      if (!relatedTags.includes('物理')) relatedTags.unshift('物理');
    } else if (/数学视角|数学本质/.test(rawConcept)) {
      relatedTags = relatedTags.filter(t => t !== '物理');
      if (!relatedTags.includes('数学')) relatedTags.unshift('数学');
    }
    const relatedHtml = relatedTags.map(t => {
      const tag = t;
      const tagClass = tag === '物理' ? 'kp-tag kp-tag-physics' : tag === '数学' ? 'kp-tag kp-tag-math' : 'kp-tag';
      return `<span class="${tagClass}">${escapeHtml(tag)}</span>`;
    }).join('');
    const timeStr = it.createdAt ? new Date(it.createdAt).toLocaleDateString('zh-CN') : '';
    const concept = _cleanFormulaConcept(it);
    const meaning = String(it.meaning || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const meaningHtml = meaning ? escapeHtml(meaning.length > 320 ? meaning.slice(0, 320) + '...' : meaning) : '';
    // 来源会话：存在则显示可点击定位（跳转到产生该公式的对话）
    const srcSession = it.sessionId && typeof /** @type {any} */ (window).getSessionById === 'function' ? /** @type {any} */ (window).getSessionById(it.sessionId) : null;
    const srcHtml = srcSession
      ? `<div class="kp-formula-src" data-kact="locate-formula" data-fid="${escapeHtml(it.id)}" title="点击跳转到对应节点">📌 ${escapeHtml(srcSession.title || '来源画布')}</div>`
      : '';
    html += `
      <div class="kp-formula-card">
        <div class="kp-formula-latex">${latexHtml}</div>
        <div class="kp-formula-info">
          <div class="kp-formula-concept">${escapeHtml(concept)}</div>
          ${srcHtml}
          <div class="kp-formula-meta">${escapeHtml(it.topic || '')}${it.topic ? ' · ' : ''}${timeStr}</div>
          ${meaningHtml ? `<div class="kp-formula-meaning">${meaningHtml}</div>` : ''}
          ${relatedHtml ? `<div class="kp-card-tags">${relatedHtml}</div>` : ''}
        </div>
        <div class="kp-formula-actions">
          <button class="kp-action-btn kp-btn-primary" data-kact="locate-formula" data-fid="${escapeHtml(it.id)}">定位节点</button>
          <button class="kp-action-btn kp-btn-danger" data-kact="delete-formula" data-fid="${escapeHtml(it.id)}">删除</button>
        </div>
      </div>`;
  }
  const remaining = totalCount - filtered.length;
  if (remaining > 0) {
    html += `<button class="kp-load-more" onclick="loadMoreFormulas()">加载更多（还有 ${remaining} 条）</button>`;
  }
  listEl.innerHTML = html;
}

function _resolveFormulaAnchor(item, messages) {
  let messageId = String(item.messageId || '');
  let moduleKey = '';
  let message = _messageByTimestamp(messages, messageId);

  if (!messageId) {
    const conceptKey = _normalizeKnowledgeKey(item.concept);
    if (conceptKey) {
      const knowledgeItem = Object.values(getKnowledgeItems()).find(k =>
        k.sessionId === item.sessionId && _normalizeKnowledgeKey(k.title) === conceptKey
      );
      if (knowledgeItem && knowledgeItem.messageId) {
        messageId = String(knowledgeItem.messageId);
        message = _messageByTimestamp(messages, messageId);
      }
    }
  }

  if (!messageId || !message) {
    for (const m of [...(messages || [])].reverse()) {
      if (m.role === 'assistant' && _contentContainsFormula(m.content, item.latex)) {
        message = m;
        messageId = String(m.timestamp);
        break;
      }
    }
  }

  if (!messageId) {
    if (item.nodeId) {
      return { sessionId: item.sessionId, messageId: '', moduleKey: moduleKey || '', nodeId: item.nodeId };
    }
    return null;
  }
  if (!moduleKey && message) moduleKey = _moduleKeyForFormulaInMessage(message, item.latex);
  if (!moduleKey && item.moduleKey && item.moduleKey !== 'answer') moduleKey = item.moduleKey;
  if (!moduleKey) {
    const tags = item.related || [];
    if (tags.includes('数学')) moduleKey = 'math';
    else if (tags.includes('物理')) moduleKey = 'physics';
  }
  return { sessionId: item.sessionId, messageId, moduleKey: moduleKey || '', nodeId: item.nodeId || '' };
}

async function locateFormulaNode(formulaId) {
  _rememberLocatedGraphNode('');
  const item = getFormulaCache()[formulaId];
  if (!item) {
    _showJumpError('找不到对应的公式');
    return false;
  }
  const session = typeof /** @type {any} */ (window).getSessionById === 'function' ? /** @type {any} */ (window).getSessionById(item.sessionId) : null;
  if (!session) {
    _showJumpError('来源画布已删除，无法定位');
    return false;
  }
  closeKnowledgePanel();
  const currentId = typeof window.getCurrentSessionId === 'function' ? window.getCurrentSessionId() : '';
  if (item.sessionId !== currentId && typeof window.switchToSession === 'function') {
    await window.switchToSession(item.sessionId);
  }
  await _ensureSessionMessages(item.sessionId);
  const messages = typeof /** @type {any} */ (window).getChatHistory === 'function' ? /** @type {any} */ (window).getChatHistory() : [];
  const anchor = _resolveFormulaAnchor(item, messages);
  if (!anchor) {
    _showJumpError('找不到公式对应的节点');
    return false;
  }
  if (anchor.nodeId && typeof window.focusGraphNodeById === 'function') {
    const ok = await window.focusGraphNodeById(anchor.nodeId);
    if (ok) {
      _rememberLocatedGraphNode(anchor.nodeId);
      return true;
    }
  }
  if (anchor.messageId && typeof window.focusGraphNode === 'function') {
    const ok = await window.focusGraphNode(anchor.sessionId, anchor.messageId, anchor.moduleKey);
    if (ok) return true;
  }
  const matched = await _focusKnowledgeNodeByContent(item, anchor.moduleKey);
  if (matched) return true;
  _showJumpError('找不到公式对应的节点');
  return false;
}

async function confirmDeleteFormula(id) {
  if (!confirm('确定删除此公式？')) return;
  // 537：删除时刻先落本地已删清单——服务端 DELETE 失败时清单随下一次推送
  // 补登墓碑；本页面板合并也据此剔除，不等服务端登记表（526 同款口径）
  _formulaMarkDeleted([id]);
  const snapshot = getFormulaCache()[id] || null; // 删除前快照（撤销＝原样写回）
  const items = getFormulaCache();
  delete items[id];
  setFormulaCache(items);
  try {
    const resp = await fetch('/api/formulas/' + encodeURIComponent(id), { method: 'DELETE', signal: AbortSignal.timeout(10000) });
    if (!resp.ok) console.warn('Delete formula on server not ok:', resp.status);
  } catch (err) {
    console.warn('Delete formula on server failed:', err);
  }
  renderFormulaList();
  if (snapshot) _showKpUndoToast('公式', { kind: 'formula', item: snapshot });
}
