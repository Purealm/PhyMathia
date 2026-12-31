// ====== Knowledge Overview System ======
let kpFilterCategory = 'all';
let kpFilterSource = 'all';
let kpKnowledgeCache = null;
let kpKnowledgeSaveQueue = Promise.resolve();
let kpFormulaSaveQueue = Promise.resolve();
let kpFormulaLoadSeq = 0;

// 标题卫生（与后端 knowledge._strip_knowledge_section / _is_junk_knowledge_title 同一
// 把尺子）：章节号（「1. 定义与坐标表达」「二、从微元…」）不该进去重键，指令句回显
// （「用户要求：…」）与整句根本不是知识点。两边口径分叉 = 15 秒并集同步来回覆盖。
const KP_SECTION_PREFIX_RE = /^\s*(?:\d+\s*[、.．)）]|[一二三四五六七八九十百]+[、.．)）]|第\s*[一二三四五六七八九十百\d]+\s*[节章讲部])/;
const KP_INSTRUCTION_PREFIX_RE = /^\s*(?:用户要求|用户|请|注意|当前|根据|我们|这里|这是|如上|下面|以上|要求|本题|本节|本章)/;
const KP_CONTINUATION_RE = /[（(]\s*续\s*[)）]|续\s*$/;

function _stripKnowledgeSection(title) {
  return String(title || '').trim()
    .replace(KP_SECTION_PREFIX_RE, '')
    .replace(KP_CONTINUATION_RE, '')
    .trim();
}

function _isJunkKnowledgeTitle(title) {
  const s = _stripKnowledgeSection(title);
  if (!s) return true;
  if (KP_INSTRUCTION_PREFIX_RE.test(s)) return true;
  return /[。！？]/.test(s);
}

function _normalizeKnowledgeKey(title) {
  return _stripKnowledgeSection(title)
    .replace(/^#+\s*/, '')
    .replace(/^.*?PhyMathia\s*学习卡片\s*[:：]\s*/i, '')
    .replace(/的?(物理直觉|数学本质|物理视角|数学视角|知识图谱|延伸思考|进阶学习方向)$/g, '')
    .replace(/的?(本质|原理|物理意义|数学意义|数学本质|含义|解释|相关公式)$/g, '')
    .replace(/^[🔬📐🧠💡🗺️]+\s*/, '')
    .replace(/[，。；、：:()（）\[\]【】\s]+/g, '')
    .toLowerCase()
    .trim();
}

// 摘要来源保优等级：manual > model > local（与后端 _dedupe_knowledge 的
// _summary_source_rank 同一口径；旧数据无 summarySource 视为 local）
function _summarySourceRankOf(item) {
  const s = (item && item.summarySource) || 'local';
  return s === 'manual' ? 0 : s === 'model' ? 1 : 2;
}

function dedupeKnowledgeItems(items) {
  const map = items && typeof items === 'object' && !Array.isArray(items) ? items : {};
  const groups = {};
  let formulasCleaned = false;
  for (const id in map) {
    const item = map[id];
    if (!item || typeof item !== 'object') continue;
    // 2026-10-12：条目公式同过闸门（与后端 _dedupe_knowledge 同口径，单条不成组的
    // 也清）——散文「公式」在合并时清除；只在真有变化时赋值，减少无谓的落盘
    if (Array.isArray(item.formulas) && item.formulas.length) {
      const cleaned = [];
      const seenF = new Set();
      for (const formula of item.formulas) {
        const key = _canonicalFormulaText(formula);
        if (formula && key && !seenF.has(key) && _looksLikeFormula(key)) {
          seenF.add(key);
          cleaned.push(formula);
        }
      }
      if (cleaned.length !== item.formulas.length) {
        item.formulas = cleaned;
        formulasCleaned = true;
      }
    }
    // T146：按规范化标题全局合并（不再按会话分区）——同名概念跨会话只留一条，
    // 全部归属写 sessionIds（大陆投影/按会话删除据此保住跨画布信号）
    const key = _normalizeKnowledgeKey(item.title);
    if (!key) continue;
    if (!groups[key]) groups[key] = [];
    groups[key].push(id);
  }

  const removeIds = new Set();
  for (const ids of Object.values(groups)) {
    if (ids.length < 2) continue;
    const ranked = ids
      .map(id => ({ id, item: map[id] }))
      .sort((a, b) =>
        // 保优排序：summarySource 等级优先，长度仅作同源 tie-break
        // （与后端 _dedupe_knowledge 同步，保证 15 秒定时同步并集合并不来回覆盖）
        (_summarySourceRankOf(a.item) - _summarySourceRankOf(b.item)) ||
        ((b.item.summary || '').length - (a.item.summary || '').length) ||
        ((b.item.formulas || []).length - (a.item.formulas || []).length) ||
        ((b.item.createdAt || 0) - (a.item.createdAt || 0))
      );
    const keep = ranked[0].item;
    const formulas = [];
    const seen = new Set();
    for (const entry of ranked) {
      if (!keep.anchorSummary && entry.item.anchorSummary) keep.anchorSummary = entry.item.anchorSummary;
      for (const formula of entry.item.formulas || []) {
        const key = _canonicalFormulaText(formula);
        // 2026-10-12：同过 _looksLikeFormula 闸门（与后端 _dedupe_knowledge 同口径）——
        // 知识点条目里夹带的散文「公式」在合并时清除，POST /api/knowledge 不再收
        if (formula && key && !seen.has(key) && _looksLikeFormula(key)) {
          seen.add(key);
          formulas.push(formula);
        }
      }
    }
    keep.formulas = formulas;
    // 保留条目摘要为空时不丢整组摘要：只继承摘要文本与锚点；
    // summarySource 保留保留条自身的标记（降级会让 manual 条目在下轮去重中被误删）
    if (!String(keep.summary || '').trim()) {
      const donor = ranked.find(e => String(e.item.summary || '').trim());
      if (donor) keep.summary = donor.item.summary;
    }
    for (const entry of ranked.slice(1)) {
      if (!keep.moduleKey && entry.item.moduleKey) keep.moduleKey = entry.item.moduleKey;
      if (!keep.messageId && entry.item.messageId) keep.messageId = entry.item.messageId;
      if ((!keep.tags || !keep.tags.length) && entry.item.tags && entry.item.tags.length) {
        keep.tags = entry.item.tags.slice();
      }
    }
    // T146：跨会话归属合并（保留条自身 sessionId 恒在首位）
    const sids = [];
    const seenSids = new Set();
    for (const entry of ranked) {
      for (const sid of [entry.item.sessionId, ...(entry.item.sessionIds || [])]) {
        if (sid && !seenSids.has(sid)) { seenSids.add(sid); sids.push(sid); }
      }
    }
    if (sids.length > 1) keep.sessionIds = sids;
    if (!keep.sessionId && sids.length) keep.sessionId = sids[0];
    for (let i = 1; i < ranked.length; i++) removeIds.add(ranked[i].id);
  }

  if (removeIds.size || formulasCleaned) {
    for (const id of removeIds) delete map[id];
    try {
      localStorage.setItem(STORAGE_KEY_KNOWLEDGE, JSON.stringify(map));
    } catch (e) {}
  }
  return map;
}

// 强制失效知识缓存：下次 getKnowledgeItems() 重新读取 localStorage
// （_syncFromServer 等服务端同步只写 localStorage 不更新内存缓存，渲染前必须失效）
function invalidateKnowledgeCache() {
  kpKnowledgeCache = null;
}

// ===== 本地已删清单（526，2026-11-21）：知识删除跨标签页传播的客户端半边 =====
// 服务端 DELETE 时刻登记墓碑（trash._deleted_knowledge.json），POST 合并按
// 「updatedAt/createdAt ≤ 删除时刻」拒收删前旧副本。本地这份 {id: 删除时刻}：
// ① 删除链先落本地——服务端 DELETE 失败（网络/超时）时，清单随下一次全量
//   推送补登墓碑；② 定时同步/快速刷新的并集合并用它剔除已删 id，同页残留
//   副本不再复活；③ 服务端 deleted-ids 登记表反向并入（同 id 取较大时刻），
//   兄弟标签页删掉的条目据此清本地。
const KP_DELETED_TTL_MS = 90 * 24 * 3600 * 1000; // 与服务端墓碑 TTL 同口径

function _readKnowledgeDeleted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE_DELETED);
    const map = raw ? JSON.parse(raw) : {};
    return (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
  } catch { return {}; }
}

function _writeKnowledgeDeleted(map) {
  // 过期清理与服务端 TTL 同口径：90 天前的登记条目直接丢弃
  const cutoff = Date.now() - KP_DELETED_TTL_MS;
  const kept = {};
  for (const id in (map || {})) {
    const ts = Number(map[id]);
    if (Number.isFinite(ts) && ts > 0 && ts >= cutoff) kept[id] = ts;
  }
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_DELETED, JSON.stringify(kept));
  return kept;
}

function _knowledgeMarkDeleted(ids) {
  const map = _readKnowledgeDeleted();
  const now = Date.now();
  for (const id of (ids || [])) {
    if (id) map[id] = now;
  }
  return _writeKnowledgeDeleted(map);
}

// 撤销删除＝用户显式还原：从本地清单摘除，否则下一次推送的 deleted 载荷会把
// 服务端墓碑再登记一遍、15s 同步又把还原的条目从本地清掉（undo 变 15 秒体验）
function _knowledgeUnmarkDeleted(ids) {
  const map = _readKnowledgeDeleted();
  for (const id of (ids || [])) delete map[id];
  return _writeKnowledgeDeleted(map);
}

// 服务端 deleted-ids 登记表并入本地（同 id 取较大时刻＝删除时刻单调），
// 返回合并后的清单；调用方据此从并集合并两侧（本地+服务端响应）剔除已删 id。
function _knowledgeMergeDeleted(serverMap) {
  const map = _readKnowledgeDeleted();
  const src = (serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap)) ? serverMap : {};
  for (const id in src) {
    const ts = Number(src[id]);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (!(id in map) || Number(map[id]) < ts) map[id] = ts;
  }
  return _writeKnowledgeDeleted(map);
}

// ===== 本地已删公式清单（537，2026-11-21）：与 526 知识清单同款四件套 =====
// 复活向量在 loadFormulas 的「保留本地有而服务端没有的（离线收藏兜底）」——兄弟
// 标签页的残留副本借此一直活着，收集链再遇同公式（saveFormulasToServer 按 latex
// 命中 existing）就把它推回服务端。这份 {id: 删除时刻} 三用：①删除链先落本地
// （DELETE 失败随下一次推送补登）；②面板加载/快速刷新的并集两侧剔除；③服务端
// deleted-ids 反向并入，兄弟标签页删掉的公式据此清本地。
function _readFormulaDeleted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FORMULAS_DELETED);
    const map = raw ? JSON.parse(raw) : {};
    return (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
  } catch { return {}; }
}

function _writeFormulaDeleted(map) {
  // 过期清理与服务端 TTL 同口径（与知识清单共用 90 天常量）
  const cutoff = Date.now() - KP_DELETED_TTL_MS;
  const kept = {};
  for (const id in (map || {})) {
    const ts = Number(map[id]);
    if (Number.isFinite(ts) && ts > 0 && ts >= cutoff) kept[id] = ts;
  }
  safeLocalStorageSet(STORAGE_KEY_FORMULAS_DELETED, JSON.stringify(kept));
  return kept;
}

function _formulaMarkDeleted(ids) {
  const map = _readFormulaDeleted();
  const now = Date.now();
  for (const id of (ids || [])) {
    if (id) map[id] = now;
  }
  return _writeFormulaDeleted(map);
}

// 撤销删除＝用户显式还原：从本地清单摘除，否则下一次推送的 deleted 载荷会把
// 服务端墓碑再登记一遍、15s 同步又把还原的条目从本地清掉（undo 变 15 秒体验）
function _formulaUnmarkDeleted(ids) {
  const map = _readFormulaDeleted();
  for (const id of (ids || [])) delete map[id];
  return _writeFormulaDeleted(map);
}

function _formulaMergeDeleted(serverMap) {
  const map = _readFormulaDeleted();
  const src = (serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap)) ? serverMap : {};
  for (const id in src) {
    const ts = Number(src[id]);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (!(id in map) || Number(map[id]) < ts) map[id] = ts;
  }
  return _writeFormulaDeleted(map);
}

// 强制失效公式缓存：下次 getFormulaCache() 重新读 localStorage（同步链只写
// localStorage 不动内存缓存，与 invalidateKnowledgeCache 同口径）
function invalidateFormulaCache() {
  kpFormulaCache = null;
}

// ===== 步骤 09（A-8 / L5-40,42~44）：知识 outbox + 服务端回执盖章 =====
// 旧链路：保存即全量 POST /api/knowledge 合并、15 秒同步做 {…local,…server} 并集
// ——服务端已拒收/非法的条目留在本地，下一轮又被并集推回（僵尸复活）。新链路：
// 本地改动只进 outbox（明确标待盖章草稿），提交 /api/knowledge/sync 由服务端唯一
// 裁判，逐条回执 accepted/updated/merged/rejected 覆盖本地；rejected 移入「未收入
// 草稿箱」绝不并回正常列表，服务端回 fullSyncRequired 全量快照时整体替换已确认库。
function _kpReadJsonMap(key) {
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? JSON.parse(raw) : {};
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (e) { return {}; }
}

function _kpReadOutbox() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE_OUTBOX);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter(op => op && typeof op === 'object' && op.item && typeof op.item === 'object') : [];
  } catch (e) { return []; }
}

function _kpWriteOutbox(list) {
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_OUTBOX, JSON.stringify(Array.isArray(list) ? list : []));
}

// 条目内容签名（忽略服务端易变字段 updatedAt / 本地草稿标记）：确认基线与本地比对
function _kpItemSig(item) {
  if (!item || typeof item !== 'object') return '';
  const out = {};
  for (const k of Object.keys(item).sort()) {
    if (k === 'updatedAt' || k === 'localDraft') continue;
    out[k] = item[k];
  }
  try { return JSON.stringify(out); } catch (e) { return String(item.id || ''); }
}

function _kpEnsureConfirmed(items) {
  let raw = null;
  try { raw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE_CONFIRMED); } catch (e) {}
  if (raw !== null) return _kpReadJsonMap(STORAGE_KEY_KNOWLEDGE_CONFIRMED);
  const m = {};
  for (const id in (items || {})) m[id] = _kpItemSig(items[id]);
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_CONFIRMED, JSON.stringify(m));
  return m;
}

function _kpNewOpId() {
  return 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

// 本地改动 → outbox 草稿：只把「与确认基线不一致 / 尚未确认」的条目入队（就地改过的
// 缓存对象也能靠签名比对识别），同一内容不重复入队
function _kpEnqueueKnowledgeOps(items) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return 0;
  const confirmed = _kpReadJsonMap(STORAGE_KEY_KNOWLEDGE_CONFIRMED);
  const outbox = _kpReadOutbox();
  const pendingSigs = {};
  for (const op of outbox) {
    if (op.item && op.item.id) pendingSigs[op.item.id] = _kpItemSig(op.item);
  }
  let added = 0;
  for (const id in (items || {})) {
    const item = items[id];
    if (!item || typeof item !== 'object' || !item.id) continue;
    const sig = _kpItemSig(item);
    if (confirmed[id] === sig) continue;
    if (pendingSigs[id] === sig) continue;
    outbox.push({ clientOpId: _kpNewOpId(), clientDraftId: String(item.id), item });
    added++;
  }
  if (added) _kpWriteOutbox(outbox);
  return added;
}

// 回执落位：upserts/tombstones/removedIds 覆盖本地已确认区；results 逐条落位
// （merged 改指 canonicalId 并删重复项；rejected 移入「未收入草稿箱」绝不并回）
function _kpApplyKnowledgeReceipt(data, sentOps) {
  const local = _kpReadJsonMap(STORAGE_KEY_KNOWLEDGE);
  const confirmed = _kpReadJsonMap(STORAGE_KEY_KNOWLEDGE_CONFIRMED);
  const rejected = _kpReadJsonMap(STORAGE_KEY_KNOWLEDGE_REJECTED);
  const opById = {};
  for (const op of (sentOps || [])) if (op.clientOpId) opById[op.clientOpId] = op;
  let accepted = 0;
  let rejectedN = 0;
  for (const res of (data.results || [])) {
    const op = opById[res.clientOpId] || null;
    const draftId = res.clientDraftId || (op && op.clientDraftId) || '';
    const status = res.status;
    if (status === 'accepted' || status === 'updated' || status === 'merged') {
      accepted++;
      const cid = res.canonicalId;
      if (draftId && draftId !== cid) { delete local[draftId]; delete confirmed[draftId]; }
      const item = res.canonicalItem;
      if (item && cid) { local[cid] = item; confirmed[cid] = _kpItemSig(item); }
      else if (cid && !local[cid]) { delete confirmed[draftId]; }
    } else if (status === 'rejected') {
      rejectedN++;
      if (res.reasonCode === 'tombstoned') {
        if (draftId) { delete local[draftId]; delete confirmed[draftId]; }
      } else if (draftId && local[draftId]) {
        rejected[draftId] = { item: local[draftId], reasonCode: res.reasonCode || '', message: res.message || '', at: Date.now() };
        delete local[draftId];
        delete confirmed[draftId];
      }
    }
  }
  for (const it of (data.upserts || [])) {
    if (it && it.id) { local[it.id] = it; confirmed[it.id] = _kpItemSig(it); }
  }
  for (const id of (data.removedIds || [])) { delete local[id]; delete confirmed[id]; }
  const tombstones = (data.tombstones && typeof data.tombstones === 'object') ? data.tombstones : {};
  for (const id in tombstones) { delete confirmed[id]; if (local[id]) delete local[id]; }
  // baseRevision 过旧：服务端回全量权威快照——整体替换已确认本地库
  if (data.fullSyncRequired && data.items && typeof data.items === 'object' && !Array.isArray(data.items)) {
    for (const id in local) delete local[id];
    for (const id in confirmed) delete confirmed[id];
    for (const id in data.items) {
      const it = data.items[id];
      if (it && typeof it === 'object') { local[id] = it; confirmed[id] = _kpItemSig(it); }
    }
  }
  // 本批已回执的 op 摘除；回执后新入队的草稿保留并叠回本地显示
  const sentIds = {};
  for (const op of (sentOps || [])) if (op.clientOpId) sentIds[op.clientOpId] = 1;
  const rest = _kpReadOutbox().filter(op => !(op.clientOpId && sentIds[op.clientOpId]));
  _kpWriteOutbox(rest);
  for (const op of rest) { if (op.item && op.item.id) local[op.item.id] = op.item; }
  kpKnowledgeCache = dedupeKnowledgeItems(local);
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE, JSON.stringify(kpKnowledgeCache));
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_CONFIRMED, JSON.stringify(confirmed));
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_REJECTED, JSON.stringify(rejected));
  if (typeof data.revision === 'number') safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_REV, String(data.revision));
  if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
  return { accepted: accepted, rejected: rejectedN };
}

// 提交通知：有 outbox 草稿或待上报删除清单才发请求；非 2xx 不当作成功（草稿保留重试）
async function _kpKnowledgeSyncFlush() {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return false;
  const outbox = _kpReadOutbox();
  const deleted = (typeof _readKnowledgeDeleted === 'function') ? _readKnowledgeDeleted() : {};
  if (!outbox.length && !Object.keys(deleted || {}).length) return true;
  const body = {
    protocol: 2,
    ops: outbox.map(op => ({ clientOpId: op.clientOpId, clientDraftId: op.clientDraftId, item: op.item })),
    deleted: deleted || {},
  };
  let revRaw = '';
  try { revRaw = (localStorage.getItem(STORAGE_KEY_KNOWLEDGE_REV) || '').trim(); } catch (e) {}
  if (/^\d+$/.test(revRaw)) body.baseRevision = Number(revRaw);
  const resp = await fetch('/api/knowledge/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error('Knowledge sync HTTP ' + resp.status);
  const data = await resp.json();
  const stat = _kpApplyKnowledgeReceipt(data, outbox);
  if (stat.rejected > 0 && typeof showToast === 'function') {
    showToast('已同步 ' + stat.accepted + ' 条，' + stat.rejected + ' 条未收入草稿箱');
  }
  return data;
}

function getKnowledgeItems() {
  if (kpKnowledgeCache) return kpKnowledgeCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE);
    kpKnowledgeCache = raw ? JSON.parse(raw) : {};
    // 兼容旧数组格式 [item, ...] → 迁移为 id->item 映射
    if (Array.isArray(kpKnowledgeCache)) {
      const map = {};
      for (const it of kpKnowledgeCache) {
        if (it && it.id) map[it.id] = it;
      }
      kpKnowledgeCache = map;
      localStorage.setItem(STORAGE_KEY_KNOWLEDGE, JSON.stringify(map));
    }
    // 兼容 {"items": [...]} / {"items": {...}} 包装格式（历史服务端残留）
    if (kpKnowledgeCache && typeof kpKnowledgeCache === 'object' && !Array.isArray(kpKnowledgeCache) && 'items' in kpKnowledgeCache) {
      const inner = kpKnowledgeCache.items;
      if (Array.isArray(inner)) {
        const map = {};
        for (const it of inner) if (it && it.id) map[it.id] = it;
        kpKnowledgeCache = map;
        localStorage.setItem(STORAGE_KEY_KNOWLEDGE, JSON.stringify(map));
      } else if (inner && typeof inner === 'object') {
        kpKnowledgeCache = inner;
        localStorage.setItem(STORAGE_KEY_KNOWLEDGE, JSON.stringify(inner));
      } else {
        kpKnowledgeCache = {};
        localStorage.setItem(STORAGE_KEY_KNOWLEDGE, '{}');
      }
    }
    kpKnowledgeCache = dedupeKnowledgeItems(kpKnowledgeCache);
  } catch { kpKnowledgeCache = {}; }
  // 步骤 09：首次读取本地库时把现有内容记为「已确认基线」（升级即有的本地数据
  // 不当作新草稿）；之后 save 只把相对基线的改动入 outbox
  if (typeof _kpEnsureConfirmed === 'function') _kpEnsureConfirmed(kpKnowledgeCache);
  return kpKnowledgeCache;
}

async function saveKnowledgeItems(items) {
  items = dedupeKnowledgeItems(items);
  kpKnowledgeCache = items;
  // 本地写失败（配额满）不阻断：队列里的服务端同步照常，数据不丢
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE, JSON.stringify(items));
  const snapshot = JSON.parse(JSON.stringify(items));
  // 步骤 09：不再全量推回合并——只把与确认基线不一致的改动入 outbox 草稿，
  // 走 /api/knowledge/sync 交服务端裁决并按回执覆盖本地
  _kpEnqueueKnowledgeOps(snapshot);
  kpKnowledgeSaveQueue = kpKnowledgeSaveQueue
    .catch(() => false)
    .then(() => _kpKnowledgeSyncFlush().catch(err => { console.warn('Knowledge sync failed:', err); return false; }));
  return kpKnowledgeSaveQueue;
}

// 面板打开时的快速刷新通道：直接 fetch 知识+公式（不经 _checkServer/全量同步）。
// 步骤 09 起服务端为唯一裁判：服务端响应即「已确认基线」，本地独有只作为离线草稿
// 入 outbox 提交 /sync 盖章（不再做本地并集硬推回）；已删 id 仍两侧剔除。
async function _quickRefreshKnowledge() {
  try {
    // #637：先等在途保存/撤销恢复链落盘再发拉取——若并行先拉 deleted-ids，刚点撤销时
    // 可能在 POST /restore 到达服务端前拿到旧墓碑，把刚恢复的条目再次从本地清掉
    await Promise.all([
      kpKnowledgeSaveQueue.catch(() => false),
      kpFormulaSaveQueue.catch(() => false),
    ]);
    const [knowResp, formulaResp, kdelResp, fdelResp] = await Promise.all([
      fetch('/api/knowledge', { cache: 'no-cache' }),
      fetch('/api/formulas', { cache: 'no-cache' }),
      // 526：墓碑登记表（自带 catch 落 null，网络挂了不拖垮整轮刷新）
      fetch('/api/knowledge/deleted-ids', { cache: 'no-cache' }).catch(() => null),
      // 537：公式墓碑登记表（同款 catch 兜底）
      fetch('/api/formulas/deleted-ids', { cache: 'no-cache' }).catch(() => null),
    ]);
    if (knowResp.ok) {
      const serverMap = await knowResp.json();
      if (serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap)) {
        let kdelData = null;
        if (kdelResp && kdelResp.ok) {
          try { kdelData = await kdelResp.json(); } catch (e) { kdelData = null; }
        }
        const deletedMap = _knowledgeMergeDeleted(kdelData && kdelData.deleted);
        const local = getKnowledgeItems() || {};
        for (const id in deletedMap) {
          delete local[id];
          delete serverMap[id];
        }
        _kpApplyServerKnowledge(serverMap, local, deletedMap);
      }
    }
    if (formulaResp.ok) {
      const data = await formulaResp.json();
      // 537：公式墓碑并入本地清单，已删 id 从本地残留与服务端响应两侧剔除
      let fdelData = null;
      if (fdelResp && fdelResp.ok) {
        try { fdelData = await fdelResp.json(); } catch (e) { fdelData = null; }
      }
      const deletedFormulas = _formulaMergeDeleted(fdelData && fdelData.deleted);
      const serverFormulas = {};
      for (const it of (data.items || [])) {
        if (!deletedFormulas[it.id]) serverFormulas[it.id] = it;
      }
      const localFormulas = getFormulaCache() || {};
      for (const id in deletedFormulas) delete localFormulas[id];
      if (typeof _kpFormulaQuickMerge === 'function') {
        _kpFormulaQuickMerge(serverFormulas, localFormulas, deletedFormulas);
      } else {
        const mergedFormulas = dedupeFormulaItems({ ...localFormulas, ...serverFormulas });
        setFormulaCache(mergedFormulas);
      }
    }
    // 刷新期间本地独有已入草稿箱：触发一次 /sync 盖章（不等 15 秒轮询）
    await Promise.all([
      kpKnowledgeSaveQueue.catch(() => false).then(() => _kpKnowledgeSyncFlush().catch(() => false)),
      kpFormulaSaveQueue.catch(() => false).then(() => (typeof _kpFormulaSyncFlush === 'function' ? _kpFormulaSyncFlush().catch(() => false) : false)),
    ]);
    kpKnowledgeCache = null;
  } catch (e) {
    console.warn('Quick refresh knowledge failed:', e);
  }
}

// 服务端知识吸收（15 秒同步 _syncFromServer 调用，行为同快速刷新）：服务端 map
// 即已确认基线；本地独有（服务端没有且不在已删清单/草稿箱）作为离线草稿入
// outbox 交 /sync 盖章（废除本地并集硬推回循环——被拒/非法条目不再复活）。
function _kpApplyServerKnowledge(serverMap, localKnow, deletedMap) {
  const outbox = _kpReadOutbox();
  const drafted = {};
  for (const op of outbox) { if (op.item && op.item.id) drafted[op.item.id] = 1; }
  const extras = {};
  for (const id in (localKnow || {})) {
    if (!serverMap[id] && !(deletedMap && deletedMap[id]) && !drafted[id]) extras[id] = localKnow[id];
  }
  const confirmed = {};
  for (const id in serverMap) confirmed[id] = _kpItemSig(serverMap[id]);
  safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE_CONFIRMED, JSON.stringify(confirmed));
  // 注意不做本地 dedupe 改写（T204 稳态判据：与本地原串逐字节一致才返回 changed=false）
  const merged = { ...(localKnow || {}), ...serverMap };
  for (const id in extras) merged[id] = extras[id];
  // 尚未提交的草稿叠回展示（localDraft，明确与服务端已确认区分）：同 id 多条草稿
  // 取最后一条（最新本地改动）；与本地现行内容一致则不覆盖（保 T204 逐字节稳定）
  const draftItems = {};
  for (const op of outbox) { if (op.item && op.item.id) draftItems[op.item.id] = op.item; }
  for (const id in draftItems) {
    if (JSON.stringify(merged[id]) !== JSON.stringify(draftItems[id])) merged[id] = draftItems[id];
  }
  const mergedJson = JSON.stringify(merged);
  let changed = false;
  if (mergedJson !== JSON.stringify(localKnow || {})) {
    safeLocalStorageSet(STORAGE_KEY_KNOWLEDGE, mergedJson);
    changed = true;
  }
  let drafts = 0;
  if (Object.keys(extras).length) drafts = _kpEnqueueKnowledgeOps(extras);
  return { changed: changed, drafts: drafts > 0 };
}

function addKnowledgeItem(item) {
  const items = getKnowledgeItems();
  items[item.id] = item;
  saveKnowledgeItems(items);
}

async function _deleteKnowledgeOnServer(ids) {
  // 后端 POST /api/knowledge 是纯 merge：本地删除必须逐条调 DELETE（服务端在
  // 删除时刻登记墓碑、残留副本推回被闸门拒收，526），否则 15 秒定时同步会把
  // 服务端残留条目整表拉回（“删了又复活”）；DELETE 失败由本地已删清单随推送补登
  const list = (ids || []).filter(Boolean);
  for (const id of list) {
    try {
      // 超时兜底（T194）：无 signal 时挂死一条，循环里后续 id 全不执行、调用方整条删除链卡死
      const resp = await fetch('/api/knowledge/' + encodeURIComponent(id), { method: 'DELETE', signal: AbortSignal.timeout(10000) });
      if (!resp.ok) console.warn('Delete knowledge on server not ok:', id, resp.status);
    } catch (err) {
      console.warn('Delete knowledge on server failed:', id, err);
    }
  }
}

async function _restoreKnowledgeOnServer(id) {
  if (!id) return false;
  try {
    const resp = await fetch('/api/knowledge/' + encodeURIComponent(id) + '/restore', {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) console.warn('Restore knowledge on server not ok:', id, resp.status);
    return resp.ok;
  } catch (err) {
    console.warn('Restore knowledge on server failed:', id, err);
    return false;
  }
}

async function _restoreFormulaOnServer(id) {
  if (!id) return false;
  try {
    const resp = await fetch('/api/formulas/' + encodeURIComponent(id) + '/restore', {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) console.warn('Restore formula on server not ok:', id, resp.status);
    return resp.ok;
  } catch (err) {
    console.warn('Restore formula on server failed:', id, err);
    return false;
  }
}

async function deleteKnowledgeItem(id) {
  // 526：删除时刻先落本地已删清单——服务端 DELETE 失败时清单随下一次全量
  // 推送补登墓碑；本页并集合并也据此剔除，不等服务端登记表
  _knowledgeMarkDeleted([id]);
  // 先删服务端再删本地，避免删除瞬间被定时同步的并集合并拉回
  await _deleteKnowledgeOnServer([id]);
  const items = getKnowledgeItems();
  delete items[id];
  await saveKnowledgeItems(items);
}

async function deleteKnowledgeBySession(sessionId) {
  const items = getKnowledgeItems();
  const removedIds = [];
  // T146：sessionIds 感知——同名概念跨会话合并后，删一个画布只摘除该归属，
  // 还有别的归属就改主会话留下，全没了才删（与后端 _delete_items_by_session 同口径）
  for (const id in items) {
    const it = items[id];
    const sids = [...new Set([it.sessionId, ...(it.sessionIds || [])].filter(Boolean))];
    if (!sids.includes(sessionId)) continue;
    const rest = sids.filter(s => s !== sessionId);
    if (rest.length) {
      it.sessionIds = rest;
      it.sessionId = rest[0];
    } else {
      removedIds.push(id);
    }
  }
  if (!removedIds.length) {
    await saveKnowledgeItems(items);
    return;
  }
  // 526：整条删除的条目先落本地已删清单（口径与 deleteKnowledgeItem 一致）
  _knowledgeMarkDeleted(removedIds);
  await _deleteKnowledgeOnServer(removedIds);
  for (const id of removedIds) {
    delete items[id];
  }
  await saveKnowledgeItems(items);
}

// KaTeX 渲染缓存：latex 原文 → renderToString 结果（displayMode 恒 true）。
// 面板重渲染频繁（搜索防抖/筛选/加载更多都整面重画），同一公式反复编译是最大热点。
// 上限 2000 条 FIFO：Map 保持插入序，超限删最早键。渲染抛异常的结果不入缓存
// （坏 latex 每次重试而非永久缓存失败输出），调用方各自的兜底逻辑不变。
const _KP_KATEX_CACHE_MAX = 2000;
const _katexCache = new Map();
function _katexHtml(latex) {
  const key = String(latex == null ? '' : latex);
  const hit = _katexCache.get(key);
  if (hit !== undefined) return hit;
  let html;
  try {
    html = katex.renderToString(key, { throwOnError: false, displayMode: true });
  } catch (e) {
    return '';
  }
  if (_katexCache.size >= _KP_KATEX_CACHE_MAX) {
    _katexCache.delete(_katexCache.keys().next().value);
  }
  _katexCache.set(key, html);
  return html;
}

// 长列表分批渲染上限：初次 60 条，「加载更多」每次 +60；筛选/搜索变化时重置。
// 知识时间线与公式速查各持一份（两页互不干扰）。
const KP_PAGE_SIZE = 60;
let kpRenderLimit = KP_PAGE_SIZE;
let kpFormulaRenderLimit = KP_PAGE_SIZE;

// 展开卡记忆（仅内存级，不落 localStorage）：15 秒定时同步触发的整面重渲染
// 不再把用户展开的卡收起。renderKnowledgePanel 重建 DOM 时对集合内的卡直接
// 恢复 expanded 类并当场填好详情（置 dataset.rendered，toggleKpCard 不再重复填充）。
const _kpExpandedIds = new Set();

// Toggle panel
function toggleKnowledgePanel() {
  const panel = document.getElementById('knowledgePanel');
  const isOpen = panel.classList.contains('active');
  if (isOpen) {
    closeKnowledgePanel();
  } else {
    panel.classList.add('active');
    // 清缓存强制重读 localStorage（内存缓存可能持有旧数据/空对象）
    invalidateKnowledgeCache();
    // 恢复上次停留的标签页（键见 config.js STORAGE_KEY_KP_TAB；公式页懒加载
    // 在 switchKpTab 内保持既有行为）
    let lastTab = '';
    try { lastTab = localStorage.getItem(STORAGE_KEY_KP_TAB) || ''; } catch (e) {}
    if (lastTab === 'knowledge' || lastTab === 'formulas') switchKpTab(lastTab);
    // 关面板不再中止批量优化（2026-10-01 设计变更）：重开时若批量仍在跑，
    // 恢复「■ 停止优化」按钮运行态并重填 n/N 进度显示（进度状态存模块级变量）
    _syncKpOptimizeWidgets();
    renderKnowledgePanel();
    // 打开面板时走快速刷新通道：直接拉取服务端最新知识+公式（不等 15 秒定时同步）
    _quickRefreshKnowledge().then(() => {
      invalidateKnowledgeCache();
      renderKnowledgePanel();
      const activeTab = document.querySelector('.kp-tab.active');
      if (activeTab && activeTab.dataset.tab === 'formulas' && typeof loadFormulas === 'function') {
        loadFormulas();
      }
    }).catch(() => {});
  }
}

function closeKnowledgePanel() {
  // 关面板不再中止批量摘要优化（2026-10-01 设计变更）：任务后台继续、toast 继续提示，
  // 重开面板恢复按钮运行态；中止路径＝再次点击「优化摘要」按钮 / Esc
  document.getElementById('knowledgePanel').classList.remove('active');
}

// Filter
function setKpFilter(btn) {
  const filter = btn.dataset.filter;
  const value = btn.dataset.value;
  const group = btn.parentElement;
  group.querySelectorAll('.kp-filter-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  if (filter === 'category') kpFilterCategory = value;
  else if (filter === 'source') kpFilterSource = value;
  kpRenderLimit = KP_PAGE_SIZE; // 筛选变化重置分批上限
  renderKnowledgePanel();
}

// 搜索框 oninput 每键触发一次 renderKnowledgePanel：整面 innerHTML 重画，
// 时间线上每条公式还要跑 katex.renderToString——大知识库打字会一顿一顿。
// 200ms 防抖合并；清空搜索词立即出结果（回退场景不该等）。
let _kpFilterTimer = 0;
function filterKnowledge() {
  const input = document.getElementById('kpSearch');
  kpRenderLimit = KP_PAGE_SIZE; // 搜索词变化重置分批上限
  if (_kpFilterTimer) { clearTimeout(_kpFilterTimer); _kpFilterTimer = 0; }
  if (!input || !input.value.trim()) { renderKnowledgePanel(); return; }
  _kpFilterTimer = setTimeout(() => { _kpFilterTimer = 0; renderKnowledgePanel(); }, 200);
}

// 时间线「加载更多」：提高分批上限后整面重渲染（KaTeX 缓存令已渲染部分近乎免费）
function loadMoreKnowledge() {
  kpRenderLimit += KP_PAGE_SIZE;
  renderKnowledgePanel();
}

// 一键清除筛选/搜索（时间线空态按钮）：分类/来源重置为全部、清空搜索框、重渲染
function clearKpFilters() {
  kpFilterCategory = 'all';
  kpFilterSource = 'all';
  document.querySelectorAll('#kpKnowledgeView .kp-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.value === 'all'));
  const input = document.getElementById('kpSearch');
  if (input) input.value = '';
  kpRenderLimit = KP_PAGE_SIZE;
  renderKnowledgePanel();
}

// 搜索框 × 清除按钮：清空并立即重渲染（知识点页）
function clearKpSearch() {
  const input = document.getElementById('kpSearch');
  if (input) input.value = '';
  kpRenderLimit = KP_PAGE_SIZE;
  renderKnowledgePanel();
}

// 搜索框 × 清除按钮：清空并立即重渲染（公式速查页）
function clearKpFormulaSearch() {
  const input = document.getElementById('kpFormulaSearch');
  if (input) input.value = '';
  kpFormulaRenderLimit = KP_PAGE_SIZE;
  renderFormulaList();
}

// Render
function renderKnowledgePanel() {
  _kpBindDelegates();
  const items = getKnowledgeItems();
  const arr = Object.values(items);
  const search = (document.getElementById('kpSearch')?.value || '').toLowerCase().trim();

  // Stats（单趟遍历累加，替代原来 3 趟 filter——大库每次重渲染都要跑）
  // 「本周新增」统一为自然周口径（2026-10-01）：与时间线「本周」分组共用同一个
  // weekStart（原统计按滚动 7 天、分组按自然周，两边数字对不上）
  const today = new Date();
  const weekStart = new Date(today); weekStart.setDate(today.getDate() - today.getDay());
  const weekStartMs = weekStart.getTime();
  let physicsCount = 0, mathCount = 0, weekCount = 0;
  for (const it of arr) {
    if (it.category === 'physics') physicsCount++;
    else if (it.category === 'math') mathCount++;
    if (it.createdAt >= weekStartMs) weekCount++;
  }
  document.getElementById('kpTotal').textContent = arr.length;
  document.getElementById('kpPhysics').textContent = physicsCount;
  document.getElementById('kpMath').textContent = mathCount;
  document.getElementById('kpThisWeek').textContent = weekCount;

  // Filter
  let filtered = arr;
  if (kpFilterCategory !== 'all') filtered = filtered.filter(i => i.category === kpFilterCategory);
  if (kpFilterSource !== 'all') filtered = filtered.filter(i => i.source === kpFilterSource);
  if (search) {
    filtered = filtered.filter(i =>
      i.title.toLowerCase().includes(search) ||
      (i.tags || []).some(t => t.toLowerCase().includes(search)) ||
      (i.summary || '').toLowerCase().includes(search) ||
      // 公式内容也纳入搜索：剥掉 $ 定界符再匹配，用户不带 $ 也能搜中
      (i.formulas || []).some(f => _stripFormulaDelimiters(f).toLowerCase().includes(search))
    );
  }

  // 结果计数：仅筛选/搜索激活时显示（全库条数统计条已有，避免重复）
  const filtersActive = !!search || kpFilterCategory !== 'all' || kpFilterSource !== 'all';
  const countEl = document.getElementById('kpResultCount');
  if (countEl) countEl.textContent = filtersActive ? '共 ' + filtered.length + ' 条' : '';

  // Sort by date desc
  filtered.sort((a, b) => b.createdAt - a.createdAt);

  // 分批渲染：先切片再分组，组序逻辑不变；上限随「加载更多」增长（筛选/搜索时已重置）
  const totalCount = filtered.length;
  if (totalCount > kpRenderLimit) filtered = filtered.slice(0, kpRenderLimit);

  // Group by date（today/weekStart 复用统计段的计算——自然周口径已统一）；
  // yesterday 提到循环外同理
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const groups = {};
  for (const item of filtered) {
    const d = new Date(item.createdAt);
    let label;
    if (d.toDateString() === today.toDateString()) label = '今天';
    else if (d.toDateString() === yesterday.toDateString()) label = '昨天';
    else {
      if (d >= weekStart) label = '本周';
      else label = `${d.getMonth() + 1}月${d.getDate()}日`;
    }
    if (!groups[label]) groups[label] = [];
    groups[label].push(item);
  }

  // Order: 今天 > 昨天 > 本周 > older
  const orderedLabels = ['今天', '昨天', '本周'];
  const otherLabels = Object.keys(groups).filter(l => !orderedLabels.includes(l)).sort((a, b) => {
    // 按组内最新 createdAt 倒序（2026-10-01 修复跨年错序）：原先解析「M月D日」标签
    // 按 月*100+日 比较，12月31日=1231 会排在 1月1日=101 前/后颠倒
    const latestOf = l => Math.max(...groups[l].map(it => it.createdAt || 0));
    return latestOf(b) - latestOf(a);
  });
  const allLabels = [...orderedLabels.filter(l => groups[l]), ...otherLabels];

  const timeline = document.getElementById('kpTimeline');
  if (filtered.length === 0) {
    // 筛选/搜索激活且无结果：显示「无结果」+ 一键清除（重置分类/来源/搜索并重渲染）
    const clearBtn = filtersActive ? '<button class="kp-clear-btn" onclick="clearKpFilters()">清除筛选</button>' : '';
    timeline.innerHTML = `<div class="kp-empty"><div class="kp-empty-icon">${UI_ICON_SVG.book}</div><div class="kp-empty-text">${escapeHtml(filtersActive ? '无结果' : '还没有知识条目，开始提问或收藏回复吧')}</div>${clearBtn}</div>`;
    return;
  }

  let html = '';
  for (const label of allLabels) {
    const groupItems = groups[label];
    html += `<div class="kp-date-group"><div class="kp-date-label">${label}</div>`;
    for (const item of groupItems) {
      const catClass = item.category || 'other';
      // 来源标记走 UI_ICON_SVG 线稿，跟面板其余线条图标同一套笔画（emoji 走系统彩色字体，
      // 与界面里其它线性图标不统一）。sparkles 区分于 star：一个是"AI 提取"，一个是"手动收藏"。
      const sourceIcon = item.source === 'ai_extract' ? UI_ICON_SVG.sparkles
        : item.source === 'harness' ? UI_ICON_SVG.pencil
        : UI_ICON_SVG.star;
      const sourceText = item.source === 'ai_extract' ? 'AI提取' : item.source === 'harness' ? 'AI 编辑' : '手动收藏';
      const tagsHtml = (item.tags || []).map(t => `<span class="kp-tag">${escapeHtml(t)}</span>`).join('');
      const timeStr = new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      // 展开状态记忆：重渲染时对集合内的卡直接恢复 expanded 并当场填好详情
      //（置 data-rendered，避免 toggleKpCard 再填一遍）
      const isExpanded = _kpExpandedIds.has(item.id);
      const detailHtml = isExpanded ? _kpCardDetailHtml(item) : '';
      html += `
        <div class="kp-card${isExpanded ? ' expanded' : ''}" data-id="${escapeHtml(item.id)}">
          <div class="kp-card-header">
            <div class="kp-card-dot ${catClass}"></div>
            <div class="kp-card-info">
              <div class="kp-card-title">${escapeHtml(item.title)}</div>
              <div class="kp-card-meta"><span class="kp-source-icon">${sourceIcon}</span>${sourceText} · ${catClass === 'physics' ? '物理' : catClass === 'math' ? '数学' : '其他'} · ${timeStr}</div>
            </div>
          </div>
          <div class="kp-card-summary">${escapeHtml(item.summary || '')}</div>
          <div class="kp-card-tags">${tagsHtml}</div>
          <div class="kp-card-detail"${isExpanded ? ' data-rendered="1"' : ''}>${detailHtml}</div>
        </div>`;
    }
    html += '</div>';
  }
  const remaining = totalCount - filtered.length;
  if (remaining > 0) {
    html += `<button class="kp-load-more" onclick="loadMoreKnowledge()">加载更多（还有 ${remaining} 条）</button>`;
  }
  timeline.innerHTML = html;
}

// 单张知识卡的详情 HTML（纯函数：传 item 返回字符串）。折叠卡懒渲染后主循环不再
// 调它，由 toggleKpCard 首次展开时调用；后续恢复展开态的会话同样复用。
  // 行为与旧内联版逐字等价：公式过滤/清洗/KaTeX 路径、三个按钮（517 起改 data-kact
  // 由 _kpBindDelegates 委托，id 从卡根 data-id 读回，不再直插本模板）、
  // isLegacyCardSummaryItem 判定全部保持原样，仅 KaTeX 走缓存 helper。
function _kpCardDetailHtml(item) {
  const formulasHtml = (item.formulas || [])
    .filter(f => _looksLikeFormula(_stripFormulaDelimiters(f)))
    .map(f => {
      const rendered = _katexHtml(_stripFormulaDelimiters(f));
      if (!rendered || /katex-error/.test(rendered)) return '';
      return `<div class="kp-formula-item">${rendered}</div>`;
    }).join('');
  return `
    <div class="kp-card-detail-inner">
      ${formulasHtml ? `<div class="kp-formulas">${formulasHtml}</div>` : ''}
      <div class="kp-detail-actions">
        <button class="kp-action-btn kp-btn-primary" data-kact="goto-node">跳转到节点</button>
        ${isLegacyCardSummaryItem(item) ? `<button class="kp-action-btn kp-btn-primary" data-kact="restat-summary">重述摘要</button>` : ''}
        <button class="kp-action-btn kp-btn-danger" data-kact="delete-knowledge">删除</button>
      </div>
    </div>`;
}

function toggleKpCard(card) {
  // 折叠卡懒渲染：折叠态详情只是空壳 div，首次展开才填 HTML（KaTeX 编译推迟到此刻）；
  // dataset.rendered 防重复填充（收起再展开直接复用已渲染内容）。
  // 展开态同步进 _kpExpandedIds：15 秒同步触发的整面重渲染据此恢复展开卡。
  if (!card.classList.contains('expanded')) {
    const detail = card.querySelector('.kp-card-detail');
    if (detail && !detail.dataset.rendered) {
      const item = getKnowledgeItems()[card.dataset.id];
      if (item) {
        detail.innerHTML = _kpCardDetailHtml(item);
        detail.dataset.rendered = '1';
      }
    }
    _kpExpandedIds.add(card.dataset.id);
  } else {
    _kpExpandedIds.delete(card.dataset.id);
  }
  card.classList.toggle('expanded');
}

// ===== 517（2026-11-21）：知识/公式面板渲染面去内联事件 =====
// item.id 是存储键，备份导入链可能带脏 id（ui-backup.js 的白名单是入库第一道，
// 这里是不依赖入库口径的渲染兜底）：卡根与动作按钮不再内联 onclick（id 曾直插
// JS 串上下文可执行、data-id 曾裸插属性可逃逸），改 data-kact/data-fid + 容器级
// 委托。id 经 escapeHtml 进属性，委托侧 dataset 读回的是浏览器解码后的原串，
// 各动作函数收到的 id 与旧内联版逐字相同。容器是 index.html 静态元素，绑一次即可。
function _kpBindDelegates() {
  const timeline = document.getElementById('kpTimeline');
  if (timeline && !timeline.dataset.kpDelegateBound) {
    timeline.dataset.kpDelegateBound = '1';
    timeline.addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-kact]');
      if (actEl && actEl.closest('.kp-card')) {
        e.stopPropagation(); // 复刻旧内联按钮的 stopPropagation：动作不触发卡片折叠
        const id = actEl.closest('.kp-card').dataset.id;
        if (actEl.dataset.kact === 'goto-node') goToKnowledgeNode(id);
        else if (actEl.dataset.kact === 'restat-summary') restatKnowledgeItemSummary(id);
        else if (actEl.dataset.kact === 'delete-knowledge') confirmDeleteKnowledge(id);
        return;
      }
      const card = e.target.closest('.kp-card');
      if (card) toggleKpCard(card);
    });
  }
  const formulaList = document.getElementById('kpFormulaList');
  if (formulaList && !formulaList.dataset.kpDelegateBound) {
    formulaList.dataset.kpDelegateBound = '1';
    formulaList.addEventListener('click', (e) => {
      const el = e.target.closest('[data-kact]');
      if (!el) return;
      if (el.dataset.kact === 'locate-formula') locateFormulaNode(el.dataset.fid);
      else if (el.dataset.kact === 'delete-formula') confirmDeleteFormula(el.dataset.fid);
    });
  }
}

// ===== 删除可撤销（删后 8 秒内一键写回） =====
// 服务端 DELETE 链路原样保留：撤销＝「删后把快照原样重写回」——知识点走
// saveKnowledgeItems（POST merge 天然推回服务端）、公式走 saveFormulasToServer 同款
// 写入路径（入缓存 + 排队 POST），都不绕过各自的保存队列。
// 快照只保最新一条：连续删第二条时前一条的撤销机会作废。取舍：撤销提示条只有
// 一个挂点，多条快照栈会把「撤销」变成「逐个恢复」，交互语义复杂化不划算。
const KP_UNDO_MS = 8000;
let _kpUndoSnapshot = null; // { kind: 'knowledge' | 'formula', item }
let _kpUndoTimer = 0;

function _hideKpUndoToast() {
  if (_kpUndoTimer) { clearTimeout(_kpUndoTimer); _kpUndoTimer = 0; }
  _kpUndoSnapshot = null;
  const el = document.getElementById('phymathia_kp_undo');
  if (el) el.remove();
}

// 专用撤销提示条：showToast 不支持按钮/回调（签名不能动，全仓调用点依赖纯文本），
// 这里做一个独立挂点；样式沿用全局 toast 的极光磨砂胶囊（aurora-glass--compact），
// 位置在 toast 上方错开，不互相遮挡
function _showKpUndoToast(label, snapshot) {
  _hideKpUndoToast(); // 连续删除：前一条的撤销机会作废（只保最新快照）
  _kpUndoSnapshot = snapshot;
  let el = document.getElementById('phymathia_kp_undo');
  if (!el) {
    el = document.createElement('div');
    el.id = 'phymathia_kp_undo';
    // 样式在 styles-panels.css（.kp-undo-toast）：与全局 toast 同套极光磨砂胶囊，
    // 位置在其上方错开，不互相遮挡
    el.className = 'kp-undo-toast aurora-glass aurora-glass--compact';
    document.body.appendChild(el);
  }
  el.innerHTML = '<span>已删除' + escapeHtml(label) + '</span><button class="kp-undo-toast-btn" onclick="_undoKpDelete()">撤销</button>';
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateX(-50%) translateY(0)';
  });
  _kpUndoTimer = setTimeout(_hideKpUndoToast, KP_UNDO_MS); // 8 秒超时自动消失
}

function _undoKpDelete() {
  const snap = _kpUndoSnapshot;
  _hideKpUndoToast();
  if (!snap || !snap.item) return;
  if (snap.kind === 'knowledge') {
    // #637：撤销＝显式还原，先摘除本地已删清单，再在 kpKnowledgeSaveQueue 内串行
    // 「POST /restore 清服务端墓碑 → POST /api/knowledge 推回快照」；不先清服务端墓碑
    // 会被 POST 闸门拒收，且 15s 定时同步/快速刷新拉回 deleted-ids 后会再次清掉
    _knowledgeUnmarkDeleted([snap.item.id]);
    const items = getKnowledgeItems();
    items[snap.item.id] = snap.item;
    kpKnowledgeSaveQueue = /** @type {Promise<void>} */ (kpKnowledgeSaveQueue
      .catch(() => false)
      .then(() => _restoreKnowledgeOnServer(snap.item.id)));
    saveKnowledgeItems(items); // 走保存队列：本地写回 + POST merge 推回服务端
    showToast('已撤销删除：' + String(snap.item.title || '').slice(0, 16));
  } else {
    // #637：公式撤销同款——摘除本地已删清单 → 排队清服务端公式墓碑 → 排队 POST 推回
    _formulaUnmarkDeleted([snap.item.id]);
    kpFormulaSaveQueue = /** @type {Promise<void>} */ (kpFormulaSaveQueue
      .catch(() => false)
      .then(() => _restoreFormulaOnServer(snap.item.id)));
    // 公式走 saveFormulasToServer 同款写入路径（语义归一 + 入缓存 + 排队 POST）
    saveFormulasToServer([snap.item]).then(() => {
      // 被语义校验（_looksLikeFormula）拦下的废条目不会经它入缓存：仅本地写回兜底
      if (!getFormulaCache()[snap.item.id]) {
        const cache = getFormulaCache();
        cache[snap.item.id] = snap.item;
        setFormulaCache(cache);
      }
      showToast('已撤销删除');
    });
  }
  renderKnowledgePanel();
  renderFormulaList();
}

async function confirmDeleteKnowledge(id) {
  if (!confirm('确定删除此知识条目？')) return;
  const snapshot = getKnowledgeItems()[id] || null; // 删除前快照（撤销＝原样写回）
  _kpExpandedIds.delete(id); // 展开记忆同步清理，防幽灵展开态
  await deleteKnowledgeItem(id);
  renderKnowledgePanel();
  if (snapshot) _showKpUndoToast('知识条目「' + String(snapshot.title || '').slice(0, 16) + '」', { kind: 'knowledge', item: snapshot });
}

function _messageByTimestamp(messages, messageId) {
  return (messages || []).find(m => String(m.timestamp) === String(messageId)) || null;
}

async function _ensureSessionMessages(sessionId) {
  if (typeof window.getChatHistory === 'function' && window.getChatHistory().length) return;
  // C-1：优先直接从画布图状态投影消息，避免依赖旧消息缓存或额外往返
  if (typeof window.getGraphState === 'function' && typeof window.projectGraphStateToMessages === 'function') {
    const projected = window.projectGraphStateToMessages(window.getGraphState(sessionId));
    if (projected.length && typeof window.replaceChatHistory === 'function') {
      await window.replaceChatHistory(projected);
      return;
    }
  }
  try {
    const resp = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/messages', { cache: 'no-cache' });
    if (resp.ok && typeof window.replaceChatHistory === 'function') {
      const messages = await resp.json();
      await window.replaceChatHistory(messages);
    }
  } catch (e) {
    console.warn('Load session messages for knowledge jump failed:', e);
  }
}

function _contentContainsFormula(content, latex) {
  const target = _canonicalFormulaText(latex);
  if (!target || typeof extractLocalFormulas !== 'function') return false;
  return extractLocalFormulas(String(content || '')).some(f => _canonicalFormulaText(f) === target);
}

function _moduleKeyForFormulaInMessage(message, latex) {
  if (!message) return '';
  const sections = typeof parseXmlSections === 'function' ? parseXmlSections(message.content || '') : {};
  for (const key of ['physics', 'math', 'graph', 'viz']) {
    if (sections[key] && _contentContainsFormula(sections[key], latex)) return key;
  }
  return '';
}

function _resolveKnowledgeAnchor(item, messages) {
  const messageId = String(item.messageId || '');
  let moduleKey = '';
  const message = _messageByTimestamp(messages, messageId);
  for (const formula of (item.formulas || [])) {
    const key = _moduleKeyForFormulaInMessage(message, formula);
    if (key) {
      moduleKey = key;
      break;
    }
  }
  if (!moduleKey && item.moduleKey && item.moduleKey !== 'answer') moduleKey = item.moduleKey;
  if (!moduleKey) {
    const tags = item.tags || [];
    if (tags.includes('数学')) moduleKey = 'math';
    else if (tags.includes('物理')) moduleKey = 'physics';
    else if (item.category === 'math') moduleKey = 'math';
    else if (item.category === 'physics') moduleKey = 'physics';
  }
  return { sessionId: item.sessionId, messageId, moduleKey: moduleKey || '', nodeId: item.nodeId || '' };
}

function _showJumpError(message) {
  if (typeof showToast === 'function') {
    showToast(message);
  } else {
    alert(message);
  }
}

// M2（检测闭环）：最近一次成功定位到的画布节点 id——检测侧的「重学引导」拿它作落点与连线起点
// （goToKnowledgeNode/locateFormulaNode 的布尔返回契约保持不变，既有调用方零改动）
let _lastLocatedGraphNodeId = '';

function _rememberLocatedGraphNode(nodeId) {
  _lastLocatedGraphNodeId = String(nodeId || '');
}

function getLastLocatedGraphNodeId() {
  return _lastLocatedGraphNodeId;
}

async function goToKnowledgeNode(itemId) {
  _rememberLocatedGraphNode('');
  const item = getKnowledgeItems()[itemId];
  if (!item) {
    _showJumpError('找不到对应的知识点');
    return false;
  }
  const sessionId = item.sessionId;
  const session = typeof window.getSessionById === 'function' ? window.getSessionById(sessionId) : null;
  if (!session) {
    _showJumpError('来源画布已删除，无法定位');
    return false;
  }
  closeKnowledgePanel();
  const currentId = typeof window.getCurrentSessionId === 'function' ? window.getCurrentSessionId() : '';
  if (sessionId !== currentId && typeof window.switchToSession === 'function') {
    await window.switchToSession(sessionId);
  }
  await _ensureSessionMessages(sessionId);
  const messages = typeof window.getChatHistory === 'function' ? window.getChatHistory() : [];
  const anchor = _resolveKnowledgeAnchor(item, messages);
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
  _showJumpError('对应节点不存在，无法定位');
  return false;
}

function _summaryFragmentsForMatch(text) {
  const clean = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*`_>\[\]()\\$|~^+\-]/g, '')
    .replace(/\s+/g, '');
  const frags = [];
  for (let i = 0; i < clean.length; i++) {
    const frag = clean.slice(i, i + 6);
    if (frag.length >= 4) frags.push(frag);
  }
  return frags;
}

async function _focusKnowledgeNodeByContent(item, moduleKey) {
  if (typeof window.getGraphViewNodes !== 'function') return false;
  const formulas = (item.formulas && item.formulas.length) ? item.formulas
    : (item.latex ? [item.latex] : []);
  // 定位锚点：优先 anchorSummary（保存时的整卡摘要原文），旧数据无该字段回退
  // summary——摘要被保优合并改写后仍能按原文本匹配画布节点
  const frags = _summaryFragmentsForMatch(item.anchorSummary || item.summary || item.concept || item.title || '');
  const nodes = window.getGraphViewNodes().filter(n =>
    n && n.messageIndex === -1 && (!moduleKey || !n.moduleKey || n.moduleKey === moduleKey)
  );
  for (const node of nodes) {
    const text = String(node.content || node.label || '');
    if (formulas.length && formulas.some(f => _contentContainsFormula(text, f))) {
      if (await _tryFocusGraphNodeById(node.id)) return true;
    }
  }
  for (const node of nodes) {
    const text = String(node.content || node.label || '');
    if (frags.length && frags.some(f => text.includes(f))) {
      if (await _tryFocusGraphNodeById(node.id)) return true;
    }
  }
  return false;
}

async function _tryFocusGraphNodeById(nodeId) {
  if (!nodeId || typeof window.focusGraphNodeById !== 'function') return false;
  try {
    const ok = !!await window.focusGraphNodeById(nodeId);
    if (ok) _rememberLocatedGraphNode(nodeId);
    return ok;
  } catch (e) {
    return false;
  }
}

// ===== 导出 Markdown（header「⇩ 导出」按钮） =====
// 导出语义是整库备份/分享：导出当前 tab 的**全部**条目，忽略筛选/搜索；
// 数据源用既有缓存（getKnowledgeItems / getFormulaCache），不新拉接口，零后端改动。
// graph-export 的 _download 是其函数内私有 helper、不跨模块可见，这里按同款写法
// 本地实现一份（Blob → a[download] → click → revoke）。
function _kpDownloadTextFile(text, filename) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// 导出时间线分组口径：今天/昨天/M月D日（与面板时间线一致的直观分组；导出是静态
// 快照，不需要「本周」中间档）
function _kpExportDateLabel(ts, today, yesterday) {
  const d = new Date(ts || 0);
  if (!ts || isNaN(d.getTime())) return '未标注日期';
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

function _kpKnowledgeMarkdown() {
  const items = Object.values(getKnowledgeItems()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const groups = {};
  const order = [];
  for (const item of items) {
    const label = _kpExportDateLabel(item.createdAt, today, yesterday);
    if (!groups[label]) { groups[label] = []; order.push(label); }
    groups[label].push(item);
  }
  const lines = [];
  lines.push('# PhyMathia 知识点总览');
  lines.push('');
  lines.push('> 导出时间：' + new Date().toLocaleString('zh-CN') + ' ｜ 共 ' + items.length + ' 条');
  for (const label of order) {
    lines.push('');
    lines.push('## ' + label);
    for (const item of groups[label]) {
      lines.push('');
      lines.push('### ' + String(item.title || '（无标题）').trim());
      const catLabel = item.category === 'physics' ? '物理' : item.category === 'math' ? '数学' : '其他';
      const tagList = (item.tags || []).filter(Boolean);
      lines.push('');
      lines.push('- 分类：' + catLabel + (tagList.length ? ' ｜ 标签：' + tagList.join('、') : ''));
      const summary = _normalizePlainSummaryText(item.summary);
      if (summary) {
        lines.push('');
        lines.push(summary);
      }
      for (const f of (item.formulas || [])) {
        const latex = _stripFormulaDelimiters(f);
        if (!latex) continue;
        lines.push('');
        // $$ 数学块而非 ```latex 代码围栏：代码块在任何查看器都只按字面显示，
        // $$ 才能被 Typora/Obsidian/GitHub/VS Code 等数学渲染查看器画成公式
        //（latex 已剥定界符，不会生成 $$$$；空行会截断数学块，压成单行）
        lines.push('$$');
        lines.push(latex.replace(/\n\s*\n+/g, '\n').trim());
        lines.push('$$');
      }
    }
  }
  return lines.join('\n') + '\n';
}

function _kpFormulasMarkdown() {
  const items = Object.values(getFormulaCache())
    .filter(it => _looksLikeFormula(_stripFormulaDelimiters(_normalizeFormulaLatex(it.latex)))) // 与面板显示同一语义过滤口径
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const lines = [];
  lines.push('# PhyMathia 公式速查清单');
  lines.push('');
  lines.push('> 导出时间：' + new Date().toLocaleString('zh-CN') + ' ｜ 共 ' + items.length + ' 条');
  for (const it of items) {
    lines.push('');
    lines.push('## ' + (_cleanFormulaConcept(it) || '（未命名）'));
    lines.push('');
    // 同上：$$ 数学块而非代码围栏，数学渲染查看器才能画成公式
    lines.push('$$');
    lines.push(_stripFormulaDelimiters(_normalizeFormulaLatex(it.latex)).replace(/\n\s*\n+/g, '\n').trim());
    lines.push('$$');
    const meaning = _normalizePlainSummaryText(it.meaning);
    if (meaning) { lines.push('- 含义：' + meaning); }
    if (it.topic) { lines.push('- 主题：' + it.topic); }
    const related = (it.related || []).filter(Boolean);
    if (related.length) { lines.push('- 相关：' + related.join('、')); }
    if (it.createdAt) { lines.push('- 收录：' + new Date(it.createdAt).toLocaleDateString('zh-CN')); }
  }
  return lines.join('\n') + '\n';
}

function exportKnowledgeMarkdown() {
  const tab = document.querySelector('.kp-tab.active');
  const isFormulasTab = !!(tab && tab.dataset.tab === 'formulas');
  const md = isFormulasTab ? _kpFormulasMarkdown() : _kpKnowledgeMarkdown();
  const date = new Date().toISOString().slice(0, 10);
  _kpDownloadTextFile(md, 'PhyMathia-知识总览-' + date + '.md');
  showToast('已导出' + (isFormulasTab ? '公式清单' : '知识点') + ' Markdown（PhyMathia-知识总览-' + date + '.md）', TOAST_MS_LONG);
}

// 「去知识大陆」入口：大陆是全屏画布层（非面板），与知识面板叠开会互相挡操作——
// 沿记忆面板 openMemoryPanel 关知识面板的先例，先关面板再进大陆；批量优化若在跑
// 按既有设计后台继续，不受影响
function openKnowledgeContinentView() {
  closeKnowledgePanel();
  if (typeof window.openContinentView === 'function') {
    window.openContinentView();
  } else {
    showToast('知识大陆暂不可用');
  }
}

// 暴露缓存失效接口给其他模块（session.js 定时同步、chat.js 提取刷新使用）
window.invalidateKnowledgeCache = invalidateKnowledgeCache;
window.isKnowledgeSummaryOptimizeRunning = isKnowledgeSummaryOptimizeRunning;
window.goToKnowledgeNode = goToKnowledgeNode;
window.locateFormulaNode = locateFormulaNode;
window.getLastLocatedGraphNodeId = getLastLocatedGraphNodeId;
window.waitForKnowledgeSave = () => kpKnowledgeSaveQueue.catch(() => false);
window.waitForFormulaSave = () => kpFormulaSaveQueue.catch(() => false);
window.exportKnowledgeMarkdown = exportKnowledgeMarkdown;
window.openKnowledgeContinentView = openKnowledgeContinentView;
window._undoKpDelete = _undoKpDelete;
