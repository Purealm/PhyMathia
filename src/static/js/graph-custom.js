// ===== 输入节点（素材篮，2026-10-22 重做）=====
// 一条素材 = 一个条目 = 一个出口：out-i 对应 items[i]，出口名 = 素材名。
// 纯输入：不调 AI、不派生节点、不写知识面板/公式库。旧节点（items 是知识点形状
// 形状，判据 items.some(it => !it.kind)）走只读分支，旧连线/子节点原样保留，
// 不往旧节点里写新字段。
const SOURCE_ITEM_MAX_CHARS = 8000;  // 条目文本上限（超出截断，全文在后端 <fileId>.txt）
const SOURCE_MAX_ITEMS = 12;         // 条目上限（新增时拒绝；旧数据不裁剪）
// 与服务端 input_routes 的 IMAGE_EXTS/TEXT_EXTS 同口径，改一边要同步另一边
const SOURCE_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'bmp', 'webp', 'tiff'];
const SOURCE_TEXT_EXTS = ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'tex'];

function _sourceIsLegacyNode(node) {
  return !!(node && Array.isArray(node.items) && node.items.some(it => !it || !it.kind));
}

function _sourceFileKind(fileName) {
  const ext = String(fileName || '').split('.').pop().toLowerCase();
  if (SOURCE_IMAGE_EXTS.indexOf(ext) >= 0) return 'image';
  if (SOURCE_TEXT_EXTS.indexOf(ext) >= 0) return 'text';
  return 'file';
}

// 命名规则：粘贴文字取首行去空白截 20 字（空则「文本 N」）；图片/文件取文件名
// 去扩展名截 24 字。同名允许（端口按索引区分）
function _sourceItemName(node, kind, fileName, text) {
  const seq = ((node && node.items) || []).length + 1;
  if (kind === 'text') {
    const firstLine = String(text || '').split('\n').map(s => s.trim()).find(Boolean) || '';
    const base = firstLine.slice(0, 20).trim();
    return base || ('文本 ' + seq);
  }
  const stem = String(fileName || '').replace(/\.[^.]+$/, '').trim();
  return stem.slice(0, 24).trim() || ('素材 ' + seq);
}

// 条目进下游上下文时的占位（OCR 未转写/文件没抽出文本）
function _sourceItemPlaceholder(item) {
  const label = (item && (item.fileName || item.name)) || '';
  // 步骤 09（A-9.3）：断网上传失败保留本地占位（绝不自动删），标「待联网重试」
  if (item && item.pendingUpload) return '[「' + label + '」待联网重试]';
  if (item && item.kind === 'image') return '[图片「' + label + '」未转写]';
  // 扫描版 PDF（T382）：文字层抽不出字，发送时按前几页转图走图片通道——占位要
  // 说清楚「它并非空料」，否则用户以为这份素材白加了
  if (item && typeof _sourceItemIsScannedPdf === 'function' && _sourceItemIsScannedPdf(item)) {
    const pages = parseInt(item.pages, 10) || 0;
    return '[扫描版 PDF「' + label + '」' + (pages ? '共 ' + pages + ' 页，' : '')
      + '发送时按前 ' + Math.min(pages || WORKFLOW_PDF_PAGE_MAX, WORKFLOW_PDF_PAGE_MAX) + ' 页转图]';
  }
  return '[文件「' + label + '」未提取到文本]';
}

// 取材附图（2026-10-23）：按 fileId 取源文件字节，压到 ≤1600px JPEG dataURL。
// 压图是给聊天请求减负（截图原图常超 4K，b64 体积与上游时延都跟着涨）；
// 任何一步失败返回 null，调用方静默跳过该张——图是增益，不因附图失败挡发送
const SOURCE_IMAGE_MAX_EDGE = 1600;
// blob → ≤1600px JPEG dataURL（压图/兜白底逻辑的唯一定义，图片与 PDF 页共用；
// 2026-10-23 T382 页转图复用同一支，别另抄一份画布代码）
async function _sourceBlobDataUrl(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, SOURCE_IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.82);
}

async function _sourceImageDataUrl(fileId) {
  try {
    const resp = await fetch('/api/input/files/' + encodeURIComponent(String(fileId || '')));
    if (!resp.ok) return null;
    return await _sourceBlobDataUrl(await resp.blob());
  } catch (err) {
    return null;
  }
}
window._sourceImageDataUrl = _sourceImageDataUrl;

// 扫描版 PDF 第 page 页（1-based）→ 同款 JPEG dataURL；服务端现渲染（不落盘）。
// 任一步失败返回 null，调用方静默跳过该张（与附图同口径：图是增益不挡发送）
async function _sourcePdfPageDataUrl(fileId, page) {
  try {
    const resp = await fetch('/api/input/pdf_pages?fileId=' + encodeURIComponent(String(fileId || ''))
      + '&page=' + encodeURIComponent(String(page || 1)));
    if (!resp.ok) return null;
    return await _sourceBlobDataUrl(await resp.blob());
  } catch (err) {
    return null;
  }
}
window._sourcePdfPageDataUrl = _sourcePdfPageDataUrl;

function _sourceItemId() {
  return 'it_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

function _sourceOcrState(status, engine, ms, error) {
  return { status: status || 'none', engine: engine || '', ms: ms || 0, error: error || '' };
}

function _sourcePushItem(node, item) {
  node.items = Array.isArray(node.items) ? node.items : [];
  // 2026-10-24：附加口在场（portCounts＞条目数或有 addonPorts）时，新条目会占用
  // 附加口的 out-N 索引——先把附加口边整体右移一格、portCounts 按「条目数＋
  // 附加口数」重记，保住 out-i↔items[i] 对应（与 deleteSourceItem 的左移对称）；
  // 无附加口时本块零影响。addonPorts 按条目 id 绑定，索引平移不影响绑定。
  const state = _graphState();
  const oldLen = node.items.length;
  const savedPorts = (state.portCounts && state.portCounts[node.id]) || 0;
  const extraCount = Math.max(savedPorts - oldLen, _sourceAddonPorts(node).length);
  if (extraCount > 0) {
    _sourceNormalizeAddons(node, savedPorts);
    state.connections = (state.connections || []).map(edge =>
      (String(edge.from) === String(node.id) && _sourcePortIndex(edge.fromPort) >= oldLen)
        ? { ...edge, fromPort: 'out-' + (_sourcePortIndex(edge.fromPort) + 1) }
        : edge);
    state.portCounts[node.id] = oldLen + 1 + extraCount;
    _saveGraphState(state);
  }
  node.items.push(item);
  updateSourceNodeContent(node);
  _saveCustomNodes();
  renderGraphCanvas();
}

// 所有条目文本拼接写 node.content（≤8000）——兜底路径（节点体拖拽等不按口
// 取材的旧消费方）读它；按口取材的正式路径读 items[i] 本身
function updateSourceNodeContent(node) {
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const parts = (node.items || [])
    .map(it => it && it.kind ? (String(it.text || '') || _sourceItemPlaceholder(it)) : '')
    .filter(Boolean);
  node.content = parts.join('\n\n').slice(0, SOURCE_ITEM_MAX_CHARS);
}

function _utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function _readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function _sourceDropItem(node, item, data) {
  // ingest 成功回填：name/kind/fileName 保持本地口径（服务端只补机械转写结果）
  item.pendingUpload = false;
  item.uploadError = '';
  item.fileId = data.fileId || '';
  item.text = String(data.text || '');
  item.chars = Number(data.chars) || item.text.length;
  item.truncated = !!data.truncated;
  // 截断时服务端落了 <fileId>.txt（全文）；未截断时 resp.text 即全文，没有该文件。
  // 素材弹窗的「查看全文」只在这个标记为真时出现，避免把「本地编辑后超限」的
  // 条目也指向一个不存在的后端文件（旧条目没有该字段，按 true 兼容）。
  item.fulltext = !!data.truncated;
  item.mime = data.mime || item.mime;
  item.size = Number(data.size) || item.size;
  item.ocr = data.ocr ? {
    status: String(data.ocr.status || 'none'),
    engine: String(data.ocr.engine || ''),
    ms: Number(data.ocr.ms) || 0,
    error: String(data.ocr.error || '').slice(0, 200),
  } : _sourceOcrState('none');
  // 扫描版 PDF 打标（T382，2026-10-23）：抽不出字的扫描件在素材篮里＝空料，
  // 标出来让发送侧按前几页转图。text 清空——扫描件抽出的往往只有版式空白
  // （pypdf 对无文字层页面返回 "\n"），留着它占位文案就不出现了
  if (data.pdf && typeof data.pdf === 'object') {
    item.pages = Number(data.pdf.pages) || 0;
    item.scanned = data.pdf.scanned === true;
    if (item.scanned) item.text = '';
  }
}

// 断网上传待重试载荷（仅内存；条目本身带 pendingUpload 标记落盘，刷新后不假装能重试）
const _sourcePendingPayloads = new Map();

function _sourceRemoveItem(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (node && Array.isArray(node.items)) {
    node.items = node.items.filter(it => !it || it.id !== itemId);
    updateSourceNodeContent(node);
    _saveCustomNodes();
    renderGraphCanvas();
  }
}

async function _sourceIngest(nodeId, itemId, payload, pending) {
  let data = null;
  let failure = null;
  try {
    const resp = await fetch('/api/input/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      failure = {
        network: false,
        status: resp.status || 0,
        message: (data && (data.detail || data.error)) || '素材摄取失败',
      };
    }
  } catch (err) {
    failure = { network: true, status: 0, message: (err && err.message) || '网络不可用' };
  }
  if (failure) {
    // 步骤 09（A-9.3 / L5-47）：区分 4xx 与网络错误——4xx 回滚删占位；
    // 断网/本机服务暂不可达保留本地占位（绝不自动删除）并提示待联网重试
    const retryable = failure.network || failure.status >= 500;
    if (pending && retryable) {
      const node0 = _findGraphNode(nodeId);
      const it0 = node0 && Array.isArray(node0.items) ? node0.items.find(it => it && it.id === itemId) : null;
      if (it0) {
        it0.pendingUpload = true;
        it0.uploadError = failure.message;
        _sourcePendingPayloads.set(itemId, payload);
        updateSourceNodeContent(node0);
        _saveCustomNodes();
        renderGraphCanvas();
      }
      if (typeof showToast === 'function') showToast('本地服务未连接，素材暂存本地，联网后可重试');
      return;
    }
    if (pending) _sourceRemoveItem(nodeId, itemId);
    if (typeof showToast === 'function') showToast('素材加入失败：' + failure.message);
    return;
  }
  _sourcePendingPayloads.delete(itemId);
  // 等待期间节点/条目可能被删或被撤销：找不到就地丢弃
  const node = _findGraphNode(nodeId);
  const item = node && Array.isArray(node.items) ? node.items.find(it => it && it.id === itemId) : null;
  if (!item) return;
  _sourceDropItem(node, item, data);
  updateSourceNodeContent(node);
  _saveCustomNodes();
  renderGraphCanvas();
}

// 断网上传占位重试（条目行/弹窗的「重试」入口）：用内存里暂存的载荷重发 ingest
async function retrySourceIngest(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  const item = node && Array.isArray(node.items) ? node.items.find(it => it && it.id === itemId) : null;
  if (!item) return;
  const payload = _sourcePendingPayloads.get(itemId);
  if (!payload) {
    if (typeof showToast === 'function') showToast('请移除后重新添加该素材');
    return;
  }
  item.pendingUpload = false;
  item.uploadError = '';
  updateSourceNodeContent(node);
  _saveCustomNodes();
  renderGraphCanvas();
  await _sourceIngest(nodeId, itemId, payload, true);
}

function addSourceText(nodeId, text) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const value = String(text || '').trim();
  if (!value) {
    if (typeof showToast === 'function') showToast('请先输入文本');
    return;
  }
  if ((node.items || []).length >= SOURCE_MAX_ITEMS) {
    if (typeof showToast === 'function') showToast('素材条目已达上限（' + SOURCE_MAX_ITEMS + ' 条）');
    return;
  }
  const name = _sourceItemName(node, 'text', '', value);
  if (value.length > SOURCE_ITEM_MAX_CHARS) {
    // 超限走 ingest 落盘（全文进后端 <fileId>.txt）再截断；本地建条目会撑爆
    // localStorage，这是唯一的落盘通道
    const item = {
      id: _sourceItemId(),
      kind: 'text',
      name: name,
      text: '',
      chars: value.length,
      truncated: true,
      fulltext: false, // ingest 回填时置真（此时后端还没有 <fileId>.txt）
      fileId: '',
      fileName: name + '.txt',
      mime: 'text/plain',
      size: value.length,
      ocr: _sourceOcrState('none'),
      legacy: false,
      createdAt: Date.now(),
    };
    _sourcePushItem(node, item);
    _sourceIngest(node.id, item.id, {
      fileName: item.fileName,
      contentBase64: _utf8ToBase64(value),
    }, true);
    return;
  }
  _sourcePushItem(node, {
    id: _sourceItemId(),
    kind: 'text',
    name: name,
    text: value,
    chars: value.length,
    truncated: false,
    fulltext: false,
    fileId: '',
    fileName: '',
    mime: 'text/plain',
    size: value.length,
    ocr: _sourceOcrState('none'),
    legacy: false,
    createdAt: Date.now(),
  });
}

// 卡上「加入」按钮：读本卡 textarea 的文本入篮并清空输入框
function addSourceTextFromCard(nodeId) {
  const node = _findGraphNode(nodeId);
  const box = document.querySelector('.graph-node[data-node-id="' + nodeId + '"] .graph-source-text-input');
  const text = box ? String(box.value || '') : '';
  if (node && !text.trim()) {
    if (typeof showToast === 'function') showToast('请先输入文本');
    return;
  }
  addSourceText(nodeId, text);
  if (box) box.value = '';
}

function addSourceFiles(nodeId, files) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const list = Array.from(files || []).filter(Boolean);
  for (const file of list) {
    if ((node.items || []).length >= SOURCE_MAX_ITEMS) {
      if (typeof showToast === 'function') showToast('素材条目已达上限（' + SOURCE_MAX_ITEMS + ' 条），已跳过后续文件');
      break;
    }
    const kind = _sourceFileKind(file.name);
    const item = {
      id: _sourceItemId(),
      kind: kind,
      name: _sourceItemName(node, kind, file.name, ''),
      text: '',
      chars: 0,
      truncated: false,
      fulltext: false,
      fileId: '',
      fileName: file.name || '',
      mime: file.type || '',
      size: file.size || 0,
      // 图片先置 running（卡上显示「转写中…」），文本/文件 none（抽取在服务端一次完成）
      ocr: _sourceOcrState(kind === 'image' ? 'running' : 'none'),
      legacy: false,
      createdAt: Date.now(),
    };
    _sourcePushItem(node, item);
    // OCR 默认关（2026-10-23 拍板）：识别交给取材附图（多模态模型直接看原图），
    // 开关只影响之后新加的条目；非视觉模型附图失败时前端会提示开它
    const wantOcr = node.ocrOn === true;
    const payload = {
      fileName: item.fileName,
      contentBase64: null, // 由下方 IIFE 填充
      ocr: wantOcr,
    };
    (async function () {
      let base64 = '';
      try {
        base64 = await _readFileAsBase64(file);
      } catch (err) {
        if (typeof showToast === 'function') showToast('读取文件失败：' + (err.message || err));
        base64 = '';
      }
      if (!base64) {
        const owner = _findGraphNode(node.id);
        if (owner && Array.isArray(owner.items)) {
          owner.items = owner.items.filter(it => !it || it.id !== item.id);
          updateSourceNodeContent(owner);
          _saveCustomNodes();
          renderGraphCanvas();
        }
        return;
      }
      payload.contentBase64 = base64;
      await _sourceIngest(node.id, item.id, payload, true);
    })();
  }
}

// 剪贴板粘贴：有图片就地加条目；纯文本交给 textarea 默认行为（用户点「加入」入篮）
function handleSourcePaste(event, nodeId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const entries = event.clipboardData && event.clipboardData.items;
  if (!entries) return;
  const files = [];
  for (const entry of entries) {
    if (entry && entry.kind === 'file' && String(entry.type || '').indexOf('image/') === 0) {
      const file = entry.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) {
    event.preventDefault();
    addSourceFiles(nodeId, files);
  }
}

// 删条目必须重排边（风险 1）：from===nodeId 的边按端口索引左移（out-j →
// out-(j-1)，j>i），out-i 的边删除——漏了就会「接 A 拿到 B」
function deleteSourceItem(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const idx = (node.items || []).findIndex(it => it && it.id === itemId);
  if (idx < 0) return;
  if (typeof _pushGraphUndo === 'function') _pushGraphUndo();
  node.items.splice(idx, 1);
  const state = _graphState();
  // 2026-10-24（三）：删条目＝删它自己的口＋删绑它的附加口（addonPorts 按条目 id
  // 绑定），其余端口（条目口与附加口）整体左移补位——边按 old→new 端口映射重建，
  // 不再假设「只少一个口」（绑定的附加口可能不止一个）。
  const oldLen = node.items.length + 1;
  const savedPorts0 = (state.portCounts && state.portCounts[nodeId]) || 0;
  const addons = _sourceNormalizeAddons(node, savedPorts0, oldLen);
  const keptAddons = addons.filter(e => !e.item || e.item !== itemId);
  const keptAddonPos = new Map();
  let nextAddon = 0;
  addons.forEach((entry, k) => {
    if (!entry.item || entry.item !== itemId) keptAddonPos.set(k, nextAddon++);
  });
  const remapPort = (portIdx) => {
    if (portIdx < oldLen) {
      if (portIdx === idx) return null;
      return portIdx > idx ? portIdx - 1 : portIdx;
    }
    const k = portIdx - oldLen;
    if (!keptAddonPos.has(k)) return null;
    return node.items.length + keptAddonPos.get(k);
  };
  state.connections = (state.connections || [])
    .filter(edge => {
      if (String(edge.from) !== String(nodeId)) return true;
      return remapPort(_sourcePortIndex(edge.fromPort)) !== null;
    })
    .map(edge => {
      if (String(edge.from) !== String(nodeId)) return edge;
      const nextIdx = remapPort(_sourcePortIndex(edge.fromPort));
      const nextPort = 'out-' + nextIdx;
      return String(edge.fromPort || 'out-0') === nextPort ? edge : { ...edge, fromPort: nextPort };
    });
  if (keptAddons.length !== addons.length) node.addonPorts = keptAddons;
  if (addons.length || savedPorts0) {
    state.portCounts[nodeId] = node.items.length + keptAddons.length;
  }
  updateSourceNodeContent(node);
  _saveGraphState(state);
  // 条目与绑定表都是节点字段：先落 state（重排后的边/计数），再 _saveCustomNodes
  // 快照活节点进 customNodes——只存 state 的话下次重建会回滚删除（2026-10-24 四
  // 与 graphAddSourceItemPort 同坑；此前条目删除靠后续编辑的 _saveCustomNodes 顺带救回）
  if (typeof _saveCustomNodes === 'function') _saveCustomNodes();
  renderGraphCanvas();
}

function _sourcePortIndex(fromPort) {
  const m = /^out-(\d+)$/.exec(String(fromPort || 'out-0'));
  return m ? parseInt(m[1], 10) : 0;
}

// ===== 2026-10-24（三）按素材加口：附加口绑定 =====
// node.addonPorts[k] 对应第 k 个附加口（绝对口序 out-(items.length+k)）：
// {item:'<itemId>'}＝绑定该素材（只送它）；{} 或缺项＝整篮口（送全部素材）。
// 不变量：portCounts[nodeId] === items.length + addonPorts.length（新节点）。
// addonPorts 按条目 id 绑定，端口索引平移（加/删条目）不影响绑定本身。
function _sourceAddonPorts(node) {
  return (node && Array.isArray(node.addonPorts)) ? node.addonPorts : [];
}

// 归一化：portCounts 隐含的附加口若没有 addonPorts 记录（2026-10-24 上午「整篮口」
// 那轮建的数据只写了 portCounts），补成显式的无绑定条目——绑定表长度从此恒等于
// 附加口数，读写两侧口径合一。只在写入口调用；读路径缺记录自然回落整篮口，无需归一。
function _sourceNormalizeAddons(node, savedPorts, itemsLen) {
  const items = (node && Array.isArray(node.items)) ? node.items : [];
  // itemsLen：算「隐含附加口数」时的条目基数——删条目路径在 splice 之后调用，
  // 必须传删前的基数（oldLen），否则会把少掉的条目误当成待补的附加口
  const base = (typeof itemsLen === 'number') ? itemsLen : items.length;
  const implied = Math.max(0, (savedPorts || 0) - base);
  const list = _sourceAddonPorts(node).slice();
  while (list.length < implied) list.push({});
  if (node && list.length && list.length !== _sourceAddonPorts(node).length) node.addonPorts = list;
  return list;
}

function _sourceAddonBinding(node, portIndex) {
  const items = (node && Array.isArray(node.items)) ? node.items : [];
  const k = portIndex - items.length;
  if (k < 0) return null;
  return _sourceAddonPorts(node)[k] || null;
}

function graphAddSourceItemPort(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const item = (node.items || []).find(it => it && it.id === itemId && it.kind);
  if (!item) return;
  if (typeof _pushGraphUndo === 'function') _pushGraphUndo();
  const state = _graphState();
  state.portCounts = state.portCounts || {};
  const addons = _sourceNormalizeAddons(node, state.portCounts[nodeId] || 0);
  node.addonPorts = addons.concat([{ item: itemId }]);
  state.portCounts[nodeId] = (node.items || []).length + node.addonPorts.length;
  // 节点字段改动必须走 _saveCustomNodes（把 graphView 活节点快照进 state.customNodes
  // 再落盘）——只 _saveGraphState 存的是旧快照，下次整画布重建（materializeCustom
  // 从 state.customNodes 拷贝）绑定就被冲掉（2026-10-24 实锤：首版漏了这步，
  // 真机上按素材口全部退化成「待命名」整篮口）
  if (typeof _saveCustomNodes === 'function') _saveCustomNodes();
  else _saveGraphState(state);
  renderGraphCanvas();
}

function renameSourceItem(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const item = (node.items || []).find(it => it && it.id === itemId);
  if (!item) return;
  const next = String(window.prompt('素材名称（≤24 字）：', item.name || '') || '').trim();
  if (!next || next === item.name) return;
  item.name = next.slice(0, 24);
  _saveCustomNodes();
  renderGraphCanvas();
}

function toggleSourceOcr(nodeId, on) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  node.ocrOn = !!on;
  _saveCustomNodes();
}

let sourceItemModalOverlay = null;

function _sourceOcrStatusText(item) {
  const ocr = item.ocr || {};
  if (item.kind !== 'image') return '';
  if (ocr.status === 'running') return '转写中…';
  if (ocr.status === 'done') return '已转写 ' + (item.chars || 0) + ' 字';
  if (ocr.status === 'failed') return '识别失败' + (ocr.error ? '：' + ocr.error : '') + '（可重试）';
  if (ocr.status === 'skipped') return '未转写';
  return '';
}

function openSourceItemModal(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const item = (node.items || []).find(it => it && it.id === itemId);
  if (!item) return;
  closeSourceItemModal();
  // 全文文件只在 ingest 截断时落盘；本地编辑超限的条目没有后端全文，不给出入口
  const hasFulltext = !!(item.truncated && item.fileId && item.fulltext !== false);
  const metaBits = ['类型：' + (item.kind === 'image' ? '图片' : item.kind === 'text' ? '文本' : '文件')];
  if (item.fileName) metaBits.push('文件：' + item.fileName);
  metaBits.push('字数：' + (item.chars || String(item.text || '').length || 0)
    + (item.truncated ? (hasFulltext ? '（已截断，全文在后端）' : '（已截断）') : ''));
  if (item.kind === 'image') {
    metaBits.push('转写：' + (_sourceOcrStatusText(item) || '未转写')
      + (item.ocr && item.ocr.engine ? '（引擎 ' + item.ocr.engine + (item.ocr.ms ? '，' + item.ocr.ms + 'ms' : '') + '）' : ''));
  }
  const overlay = document.createElement('div');
  overlay.className = 'graph-network-modal-overlay';
  overlay.innerHTML = '<div class="graph-network-modal aurora-glass aurora-glass--dialog">'
    + '<div class="graph-network-modal-head"><span>素材：' + escapeHtml(item.name || '') + '</span>'
    + '<button onclick="closeSourceItemModal()" title="关闭">×</button></div>'
    + '<div class="graph-source-item-meta">' + escapeHtml(metaBits.join(' · ')) + '</div>'
    + '<textarea id="sourceItemText" rows="12" placeholder="该素材的可读文本（可修改）">' + escapeHtml(item.text || '') + '</textarea>'
    + (hasFulltext
      ? '<div class="graph-source-fulltext" id="sourceItemFulltext" hidden>'
        + '<div class="graph-source-fulltext-head"><span id="sourceItemFulltextCount">全文</span>'
        + '<button type="button" data-mact="source-fulltext-copy">复制全文</button></div>'
        + '<pre id="sourceItemFulltextBody"></pre></div>'
      : '')
    + '<div class="graph-network-modal-actions">'
    + (hasFulltext
      ? '<button type="button" class="graph-source-fulltext-btn" data-mact="source-fulltext" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">查看全文</button>'
      : '')
    + (item.kind === 'image'
      ? '<button type="button" class="graph-source-ocr-retry" data-mact="source-ocr-retry" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">重新识别</button>'
      : '')
    + '<button type="button" class="graph-network-modal-save" data-mact="source-item-save" data-node-id="' + escapeHtml(node.id) + '" data-item-id="' + escapeHtml(item.id) + '">保存</button>'
    + '<button type="button" onclick="closeSourceItemModal()">取消</button>'
    + '</div></div>';
  overlay.addEventListener('click', function (ev) {
    if (ev.target === overlay) closeSourceItemModal();
  });
  document.body.appendChild(overlay);
  sourceItemModalOverlay = overlay;
}

function closeSourceItemModal() {
  if (sourceItemModalOverlay) {
    sourceItemModalOverlay.remove();
    sourceItemModalOverlay = null;
  }
}

// 截断素材的全文按需取回（backlog 543）：不在打开弹窗时就拉——20MB 源文件抽出的
// 文本可能很大，只有用户真点「查看全文」才发请求；取回后缓存在本次弹窗的 <pre> 里，
// 收起再展开不重复请求。404 说明条目是本地编辑超限（后端没有全文），给一句人话。
async function toggleSourceItemFulltext(btn) {
  const box = document.getElementById('sourceItemFulltext');
  const body = document.getElementById('sourceItemFulltextBody');
  if (!box || !body || !btn) return;
  if (!box.hidden) {
    box.hidden = true;
    btn.textContent = '查看全文';
    return;
  }
  if (body.dataset.loaded === '1') {
    box.hidden = false;
    btn.textContent = '收起全文';
    return;
  }
  const node = _findGraphNode(btn.dataset.nodeId);
  const item = node && (node.items || []).find(it => it && it.id === btn.dataset.itemId);
  if (!item || !item.fileId) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '取回中…';
  try {
    const resp = await fetch('/api/input/fulltext/' + encodeURIComponent(item.fileId));
    if (!resp.ok) {
      throw new Error(resp.status === 404 ? '后端没有该素材的全文' : '全文取回失败');
    }
    const text = await resp.text();
    body.textContent = text;
    body.dataset.loaded = '1';
    const count = document.getElementById('sourceItemFulltextCount');
    if (count) count.textContent = '全文 ' + text.length + ' 字';
    box.hidden = false;
    btn.textContent = '收起全文';
  } catch (err) {
    btn.textContent = label;
    if (typeof showToast === 'function') {
      showToast(err && err.message ? err.message : '全文取回失败');
    }
  } finally {
    btn.disabled = false;
  }
}

function copySourceItemFulltext() {
  const body = document.getElementById('sourceItemFulltextBody');
  const text = body ? String(body.textContent || '') : '';
  if (!text) return;
  const done = () => {
    if (typeof showToast === 'function') showToast('已复制全文');
  };
  const fallback = () => {
    // file:// 或非安全上下文下 navigator.clipboard 不可用，退回 execCommand
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (typeof showToast === 'function') showToast(ok ? '已复制全文' : '复制失败，请手动选择文本');
    } catch (e) {
      if (typeof showToast === 'function') showToast('复制失败，请手动选择文本');
    }
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else {
    fallback();
  }
}

function saveSourceItemText(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const item = (node.items || []).find(it => it && it.id === itemId);
  const box = document.getElementById('sourceItemText');
  if (!item || !box) return;
  const value = String(box.value || '');
  if (value.length > SOURCE_ITEM_MAX_CHARS) {
    if (typeof showToast === 'function') showToast('文本超过 ' + SOURCE_ITEM_MAX_CHARS + ' 字，已截断保存');
  }
  item.text = value.slice(0, SOURCE_ITEM_MAX_CHARS);
  item.chars = value.length;
  item.truncated = value.length > SOURCE_ITEM_MAX_CHARS;
  updateSourceNodeContent(node);
  _saveCustomNodes();
  closeSourceItemModal();
  renderGraphCanvas();
}

async function retrySourceItemOcr(nodeId, itemId) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'source' || _sourceIsLegacyNode(node)) return;
  const item = (node.items || []).find(it => it && it.id === itemId);
  if (!item) return;
  if (!item.fileId) {
    if (typeof showToast === 'function') showToast('该素材没有可识别的源文件');
    return;
  }
  item.ocr = _sourceOcrState('running');
  _saveCustomNodes();
  renderGraphCanvas();
  await _sourceIngest(node.id, item.id, { fileId: item.fileId, ocr: true }, false);
  // 弹窗开着就刷新到识别结果
  if (sourceItemModalOverlay) {
    closeSourceItemModal();
    openSourceItemModal(node.id, item.id);
  }
}

function handleSourceNodeFile(inputEl, nodeId) {
  const files = inputEl && inputEl.files;
  if (!files || !files.length) return;
  addSourceFiles(nodeId, files);
  inputEl.value = '';
}

function handleSourceNodeDrop(event, nodeId) {
  event.preventDefault();
  const files = event.dataTransfer && event.dataTransfer.files;
  if (!files || !files.length) return;
  addSourceFiles(nodeId, files);
}

function openHarnessOrganizeRelations(sourceNodeId) {
  if (typeof window.openGraphHarness === 'function') window.openGraphHarness();
  const inputEl = document.getElementById('graphHarnessInstruction');
  if (inputEl) {
    inputEl.value = '请整理这些卡片之间的关系：删掉牵强的连线，补上遗漏的连线；每条连线都要用一句具体的话说明为什么有关，禁止“相关/有联系/关联”这类空泛关系；不要创建单独的“联系”节点，直接连线即可。';
  }
  const children = (graphView && graphView.edges || []).filter(e => String(e.from) === String(sourceNodeId)).map(e => String(e.to));
  const focusIds = [String(sourceNodeId)].concat(children).filter((v, i, a) => v && a.indexOf(v) === i);
  if (typeof window.runGraphHarnessWithFocus === 'function') {
    window.runGraphHarnessWithFocus('normal', focusIds);
  }
}
function generateRelationNode(nodeId, opts) {
  const node = _findGraphNode(nodeId);
  if (!node || node.kind !== 'relation' || node.busy) return;
  const incoming = (graphView.edges || []).filter(edge => String(edge.to) === node.id && !edge.draft && !edge.link);
  if (incoming.length < 2) {
    if (typeof showToast === 'function') showToast('请先连接至少两个上游节点');
    return;
  }
  // T280：忙则排队（同 generateBlankNode），Φ 带 {fromPhi:true} 直通
  if (!(opts && opts.fromPhi) && typeof _isActuallyBusy === 'function' && _isActuallyBusy()
      && typeof _enqueueNodeJob === 'function') {
    _enqueueNodeJob('生成联系节点', function (taskId) {
      if (typeof _queuedJobNodeGuard === 'function' && !_queuedJobNodeGuard(taskId, nodeId)) return;
      const fresh = _findGraphNode(nodeId);
      if (fresh) _generateCustomNodeAsTask(fresh, 'relation', '生成联系节点', taskId);
    }, { kind: 'node', replay: { nodeIds: [nodeId] } });
    return;
  }
  _generateCustomNodeAsTask(node, 'relation', '生成联系节点');
}

// T61：知识/联系节点的独立生成路接任务账。工作流内部的生成走的是调度口
// _generateCustomNode(current, nodeSignal)（graph-workflow.js），不经这两个包装，
// 所以这笔账不会和工作流那笔重复。不加 workflowRunActive 闸门：Φ 助手改图会在
// 工作流跑动期间补建知识/联系节点（harness-apply.js 走的正是这两个入口）。
// signal 用任务自己那颗 controller：面板上的「停止」掐的就是这一条流。
async function _generateCustomNodeAsTask(node, nodeKind, title, handoffTaskId) {
  if (!node || node.busy) return;
  const jobAbort = new AbortController();
  // T280：排队路径的账由队列先记（waiting），这里接手同一行（handoff），不再新开
  const taskId = handoffTaskId || ((typeof _taskBeginNodeJob === 'function')
    ? _taskBeginNodeJob({ title, nodeId: node.id, nodeKind })
    : null);
  if (taskId && typeof _taskBindCancel === 'function') {
    _taskBindCancel(taskId, () => jobAbort.abort());
  }
  try {
    await _generateCustomNode(node, jobAbort.signal);
  } catch (err) {
    // _generateCustomNode 自己兜住了生成链的异常；这层是保险丝——提示词构建等
    // 前置段若抛错，不能把任务账挂成「进行中」永不结账
    if (typeof showToast === 'function') showToast('生成失败：' + ((err && err.message) || err));
  } finally {
    if (taskId && typeof _taskFinish === 'function') {
      // 生成链里画布可能整体重建、节点对象被换成新对象（真机探针实证），账必须读
      // 画布上**活着的那个**——与流式代码处处 _findGraphNode(node.id) 重找是同一条纪律
      const live = (typeof _findGraphNode === 'function' && _findGraphNode(node.id)) || node;
      const status = live.status || '';
      if (jobAbort.signal.aborted) _taskFinish(taskId, 'stopped', '已停止');
      else if (status === 'done') _taskFinish(taskId, 'done');
      else _taskFinish(taskId, 'error', status === 'running' ? '节点已不在画布上' : '生成失败');
    }
  }
}

function _blankNodeGraphPath(node) {
  const ordered = [];
  const visited = new Set();
  let current = node;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (current.kind !== 'blank') ordered.push(current);
    const incoming = _workflowEdgeTable().find(edge => String(edge.to) === current.id && !edge.draft && !edge.link);
    current = incoming ? _findGraphNode(incoming.from) : null;
  }
  ordered.reverse();
  // T364：闭环身份随映射副本走（副本只带 kind/content 等几个键，socraticMeta 不在
  // 其上）——空白节点生成段的标签分设与问题判定在 graph-workflow.js 消费这两个标记
  return ordered.map(item => {
    const content = item.messageIndex >= 0
      ? _nodeContent(_workflowWorldMessages()[item.messageIndex] || null, item)
      : (item.content || '');
    return {
      kind: item.kind,
      timestamp: item.timestamp || '',
      module: item.moduleKey || '',
      branchType: item.branchType || '',
      socraticAnswer: _isSocraticLoopAnswer({ kind: item.kind, content: content }),
      socraticFeedback: !!(item.kind === 'answer' && !item.manual && item.socraticMeta),
      content: content,
    };
  });
}

window.addSourceText = addSourceText;
window.addSourceTextFromCard = addSourceTextFromCard;
window.addSourceFiles = addSourceFiles;
window.retrySourceIngest = retrySourceIngest;
window.handleSourcePaste = handleSourcePaste;
window.deleteSourceItem = deleteSourceItem;
window.renameSourceItem = renameSourceItem;
window.openSourceItemModal = openSourceItemModal;
window.closeSourceItemModal = closeSourceItemModal;
window.saveSourceItemText = saveSourceItemText;
window.retrySourceItemOcr = retrySourceItemOcr;
window.toggleSourceItemFulltext = toggleSourceItemFulltext;
window.copySourceItemFulltext = copySourceItemFulltext;
window.toggleSourceOcr = toggleSourceOcr;
window.openHarnessOrganizeRelations = openHarnessOrganizeRelations;


// ===== 联系箭头（改法 A）：节点之间的注释性连线 =====
let graphLinkModalOverlay = null;
// 曲线样式弹窗的待应用选择：null=保持当前形状；'default'|'straight'|'smooth'|'s'
let linkCurvePending = null;
// 曲率滑杆系数（0~0.6 倍连线长度）
let linkCurveBendFactor = 0.3;
// 曲线编辑态：当前正在编辑的联系线 edgeKey
let linkCurveDrag = null;
let linkCurveUndoPushed = false;
let linkCurveListenersBound = false;

function toggleGraphLinkMode() {
  graphView.linkMode = !graphView.linkMode;
  graphView.linkFirstNodeId = null;
  _applyGraphLinkMode();
}

function _applyGraphLinkMode() {
  if (!graphCanvas) return;
  graphCanvas.classList.toggle('graph-link-mode', !!graphView.linkMode);
  const btn = graphCanvas.querySelector('.graph-link-btn');
  if (btn) {
    btn.classList.toggle('active', !!graphView.linkMode);
    btn.title = graphView.linkMode ? '退出联系模式' : '联系模式（点两个节点添加联系箭头）';
    btn.setAttribute('aria-pressed', String(!!graphView.linkMode));
  }
  if (!graphView.linkMode) graphView.linkFirstNodeId = null;
}

function _graphLinkPickNode(nodeId) {
  if (!graphView.linkMode) return;
  if (!graphView.linkFirstNodeId) {
    graphView.linkFirstNodeId = nodeId;
    if (typeof showToast === 'function') showToast('已选起点，再点一个节点作为终点');
    return;
  }
  if (graphView.linkFirstNodeId === nodeId) {
    if (typeof showToast === 'function') showToast('不能连到同一个节点');
    return;
  }
  const fromId = graphView.linkFirstNodeId;
  graphView.linkFirstNodeId = null;
  toggleGraphLinkMode();
  openLinkEdgeModal(null, fromId, nodeId);
}

function openLinkEdgeModal(edgeKey, fromId, toId) {
  closeLinkEdgeModal();
  linkCurvePending = null;
  let edge = null;
  if (edgeKey) {
    edge = (graphView.edges || []).find(item => _edgeKey(item) === edgeKey);
    if (!edge) return;
    fromId = edge.from;
    toId = edge.to;
  }
  const fromNode = _findGraphNode(fromId);
  const toNode = _findGraphNode(toId);
  if (!fromNode || !toNode) return;
  const fromLabel = _shortGraphNodeLabel(fromNode);
  const toLabel = _shortGraphNodeLabel(toNode);
  const text = edge ? String(edge.relation || edge.label || '') : '';
  let activeCurve = 'default';
  if (edge && edge.curve) {
    if (edge.curve.shape === 'straight') activeCurve = 'straight';
    else if (Number.isFinite(edge.curve.dx1)) activeCurve = '';
  }
  const overlay = document.createElement('div');
  overlay.className = 'graph-network-modal-overlay';
  overlay.innerHTML = '<div class="graph-network-modal aurora-glass aurora-glass--dialog">'
    + '<div class="graph-network-modal-head"><span>联系箭头</span><button onclick="closeLinkEdgeModal()" title="关闭">×</button></div>'
    + '<div class="graph-link-edge-info">' + escapeHtml(fromLabel) + ' <span class="graph-link-edge-arrow">↔</span> ' + escapeHtml(toLabel) + '</div>'
    + '<label>关系说明（一句话，为什么有关）</label>'
    + '<textarea id="linkEdgeRelation" rows="3" placeholder="例如：两者都描述局部变化率">' + escapeHtml(text) + '</textarea>'
    + '<label><input type="checkbox" id="linkEdgeIncludeContext"' + (edge && edge.includeInContext ? ' checked' : '') + '> 生成时参考</label>'
    + '<div class="graph-link-curve-hint">勾选后生成参考对端内容；不勾选只表关系</div>'
    + '<label>箭头方向</label>'
    + '<div class="graph-link-arrow-options">'
    + '<button type="button" class="graph-link-arrow-option" data-arrow="right" onclick="selectLinkArrow(this)" title="向右箭头"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="12" x2="19" y2="12"></line><polyline points="13 6 19 12 13 18"></polyline></svg></button>'
    + '<button type="button" class="graph-link-arrow-option" data-arrow="left" onclick="selectLinkArrow(this)" title="向左箭头"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="21" y1="12" x2="5" y2="12"></line><polyline points="11 6 5 12 11 18"></polyline></svg></button>'
    + '<button type="button" class="graph-link-arrow-option" data-arrow="both" onclick="selectLinkArrow(this)" title="双向箭头"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="12" x2="21" y2="12"></line><polyline points="11 6 5 12 11 18"></polyline><polyline points="13 6 19 12 13 18"></polyline></svg></button>'
    + '<button type="button" class="graph-link-arrow-option" data-arrow="none" onclick="selectLinkArrow(this)" title="无箭头"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="3" y1="12" x2="21" y2="12"></line></svg></button>'
    + '</div>'
    + '<label>曲线样式</label>'
    + '<div class="graph-link-curve-options">'
    + '<button type="button" class="graph-link-curve-option" data-curve="default" onclick="selectLinkCurve(this)">默认</button>'
    + '<button type="button" class="graph-link-curve-option" data-curve="straight" onclick="selectLinkCurve(this)">直线</button>'
    + '<button type="button" class="graph-link-curve-option" data-curve="smooth" onclick="selectLinkCurve(this)">平滑弯</button>'
    + '<button type="button" class="graph-link-curve-option" data-curve="s" onclick="selectLinkCurve(this)">S 弯</button>'
    + '</div>'
    + '<label class="graph-link-bend-row">曲率 <input type="range" id="linkCurveBend" min="0" max="100" value="' + Math.round(linkCurveBendFactor * 100 / 0.6) + '" oninput="updateLinkCurveBend(this.value)"> <span id="linkCurveBendVal"></span></label>'
    + '<div class="graph-link-curve-hint">提示：单击连线进入手柄精调（拖动圆点调整弯曲）；双击连线打开此弹窗。</div>'
    + '<div class="graph-network-modal-actions">'
    + '<button class="graph-network-modal-save" onclick="saveLinkEdge(\'' + (edgeKey || '') + '\',\'' + fromId + '\',\'' + toId + '\')">' + (edge ? '保存修改' : '添加联系') + '</button>'
    + (edge ? '<button class="graph-link-edge-curve-btn" onclick="editLinkCurveFromModal(\'' + edgeKey + '\')" title="关闭弹窗，在线上拖动控制圆点精调曲线">手柄精调曲线</button>' : '')
    + (edge ? '<button class="graph-link-edge-delete" onclick="deleteLinkEdge(\'' + edgeKey + '\')">删除</button>' : '')
    + '<button onclick="closeLinkEdgeModal()">取消</button>'
    + '</div>'
    + '</div>';
  overlay.addEventListener('pointerdown', event => {
    if (event.target === overlay) closeLinkEdgeModal();
  });
  document.body.appendChild(overlay);
  const arrow = edge ? String(edge.arrow || 'right') : 'right';
  overlay.querySelector('[data-arrow="' + arrow + '"]')?.classList.add('active');
  if (activeCurve) overlay.querySelector('[data-curve="' + activeCurve + '"]')?.classList.add('active');
  updateLinkCurveBend(document.getElementById('linkCurveBend')?.value);
  graphLinkModalOverlay = overlay;
}

function _shortGraphNodeLabel(node) {
  return String(node && (node.label || node.title || node.summary || node.content || '')).trim().slice(0, 24) || '节点';
}

function selectLinkArrow(btn) {
  const parent = btn && btn.closest ? btn.closest('.graph-link-arrow-options') : null;
  if (!parent) return;
  parent.querySelectorAll('.graph-link-arrow-option').forEach(item => item.classList.remove('active'));
  btn.classList.add('active');
}

function closeLinkEdgeModal() {
  if (graphLinkModalOverlay) {
    graphLinkModalOverlay.remove();
    graphLinkModalOverlay = null;
  }
}

function saveLinkEdge(edgeKey, fromId, toId) {
  const text = (document.getElementById('linkEdgeRelation')?.value || '').trim();
  const fromNode = _findGraphNode(fromId);
  const toNode = _findGraphNode(toId);
  if (!fromNode || !toNode || fromId === toId) return;
  _pushGraphUndo();
  const state = _graphState();
  state.connections = state.connections || [];
  let conn = null;
  if (edgeKey) {
    conn = state.connections.find(item => _edgeKey(item) === edgeKey) || null;
  }
  if (!conn) {
    conn = state.connections.find(item => item.link && String(item.from) === String(fromId) && String(item.to) === String(toId)) || null;
  }
  if (!conn) {
    conn = { from: fromId, fromPort: 'link-0', to: toId, toPort: 'link-0', type: 'custom', custom: true, link: true, includeInContext: false };
    state.connections.push(conn);
  }
  conn.link = true;
  conn.relation = text;
  conn.label = text;
  conn.includeInContext = !!(document.getElementById('linkEdgeIncludeContext') && document.getElementById('linkEdgeIncludeContext').checked);
  conn.arrow = document.querySelector('.graph-link-arrow-option.active')?.dataset?.arrow || conn.arrow || 'right';
  // 曲线样式：仅在弹窗里明确选择了样式时才改写，保留手柄精调的自定义曲线
  if (linkCurvePending === 'default') {
    delete conn.curve;
  } else if (linkCurvePending === 'straight') {
    conn.curve = { shape: 'straight' };
  } else if (linkCurvePending === 'smooth' || linkCurvePending === 's') {
    const anchors = _linkCurveAnchors(_edgeKey(conn));
    if (anchors) {
      conn.curve = computeLinkCurveOffsets(linkCurvePending, anchors.p1, anchors.p2, linkCurveBendFactor);
    }
  }
  linkCurvePending = null;
  _saveGraphState(state);
  closeLinkEdgeModal();
  renderGraphCanvas();
}

function deleteLinkEdge(edgeKey) {
  if (!edgeKey) return;
  _pushGraphUndo();
  const state = _graphState();
  state.connections = (state.connections || []).filter(item => _edgeKey(item) !== edgeKey);
  if (graphView.edgeCurveEditKey === edgeKey) graphView.edgeCurveEditKey = null;
  linkCurveUndoPushed = false;
  _saveGraphState(state);
  closeLinkEdgeModal();
  renderGraphCanvas();
}

// ===== 单击/双击入口 =====
// 单击联系线：直接进入手柄精调（由画布 click 处理器调用 enterLinkCurveEdit）
// 双击联系线：打开本弹窗（由画布 dblclick 处理器调用 openLinkEdgeModal）

// 弹窗里的「手柄精调曲线」按钮：关弹窗并进入钢笔式编辑态
function editLinkCurveFromModal(edgeKey) {
  if (!edgeKey) return;
  closeLinkEdgeModal();
  enterLinkCurveEdit(edgeKey);
}

// ===== 联系线贝塞尔曲线：预设样式 + 钢笔式手柄编辑 =====

function selectLinkCurve(btn) {
  const parent = btn && btn.closest ? btn.closest('.graph-link-curve-options') : null;
  if (!parent) return;
  parent.querySelectorAll('.graph-link-curve-option').forEach(item => item.classList.remove('active'));
  btn.classList.add('active');
  linkCurvePending = btn.dataset.curve || null;
}

function updateLinkCurveBend(value) {
  const factor = Math.max(0, Math.min(100, Number(value) || 0)) / 100;
  linkCurveBendFactor = factor * 0.6;
  const valEl = document.getElementById('linkCurveBendVal');
  if (valEl) valEl.textContent = String(Math.round(factor * 100));
}

// 按预设形状生成控制点偏移（相对两端锚点），bend 为连线长度比例
function computeLinkCurveOffsets(shape, p1, p2, bend) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bow = len * (Number.isFinite(bend) ? bend : 0.3);
  if (shape === 's') {
    // S 弯：两个控制点在法线的相反两侧
    return {
      dx1: dx * 0.3 + nx * bow,
      dy1: dy * 0.3 + ny * bow,
      dx2: -dx * 0.3 - nx * bow,
      dy2: -dy * 0.3 - ny * bow,
    };
  }
  // 平滑弯：同侧弓形
  return {
    dx1: dx * 0.35 + nx * bow,
    dy1: dy * 0.35 + ny * bow,
    dx2: -dx * 0.35 + nx * bow,
    dy2: -dy * 0.35 + ny * bow,
  };
}

// 取联系线两端的锚点与边对象（与 _redrawEdges 的取点方式一致）
function _linkCurveAnchors(edgeKey) {
  const edge = (graphView.edges || []).find(item => _edgeKey(item) === edgeKey);
  if (!edge) return null;
  const a = graphView.nodeById[edge.from];
  const b = graphView.nodeById[edge.to];
  if (!a || !b) return null;
  const sourceEl = graphInner?.querySelector('[data-node-id="' + edge.from + '"][data-port-id="' + edge.fromPort + '"]');
  const targetEl = graphInner?.querySelector('[data-node-id="' + edge.to + '"][data-port-id="' + edge.toPort + '"]');
  return { p1: _portAnchor(a, sourceEl, true), p2: _portAnchor(b, targetEl, false), edge };
}

function enterLinkCurveEdit(edgeKey) {
  const found = _linkCurveAnchors(edgeKey);
  if (!found || !found.edge || !found.edge.link) return;
  // 已处于同一条线的编辑态（如手柄拖拽结束后的 click 事件）时直接忽略
  if (graphView.edgeCurveEditKey === edgeKey) return;
  _ensureLinkCurveDragListeners();
  graphView.edgeCurveEditKey = edgeKey;
  linkCurveUndoPushed = false;
  // 尚无自定义曲线时，把当前默认形状物化为偏移，手柄才有合理的初始位置
  const curve = found.edge.curve;
  if (!curve || (!Number.isFinite(curve.dx1))) {
    if (curve && curve.shape === 'straight') {
      found.edge.curve = {
        dx1: (found.p2.x - found.p1.x) / 3,
        dy1: (found.p2.y - found.p1.y) / 3,
        dx2: (found.p2.x - found.p1.x) / 3,
        dy2: (found.p2.y - found.p1.y) / 3,
      };
    } else {
      found.edge.curve = _linkDefaultCurveOffsets(found.p1, found.p2);
    }
  }
  if (typeof showToast === 'function') showToast('拖动圆点调整曲线；点击空白处或按 Esc 退出');
  if (typeof _redrawEdges === 'function') _redrawEdges();
}

function exitLinkCurveEdit() {
  if (!graphView.edgeCurveEditKey) return;
  graphView.edgeCurveEditKey = null;
  linkCurveUndoPushed = false;
  if (typeof _redrawEdges === 'function') _redrawEdges();
}

function _beginLinkCurveDrag(edgeKey, which, event) {
  const found = _linkCurveAnchors(edgeKey);
  if (!found || !found.edge || !found.edge.link) return;
  if (!found.edge.curve || !Number.isFinite(found.edge.curve.dx1)) {
    found.edge.curve = _linkDefaultCurveOffsets(found.p1, found.p2);
  }
  if (!linkCurveUndoPushed) {
    if (typeof _pushGraphUndo === 'function') _pushGraphUndo();
    linkCurveUndoPushed = true;
  }
  // 记录画布本地坐标系下的起点与控制点绝对位置：
  // 之后每帧用实时变换(client→local)反推增量，拖拽中缩放/平移都不会让曲线跳变
  const startLocal = (typeof _clientToGraphLocal === 'function')
    ? _clientToGraphLocal(event.clientX, event.clientY)
    : { x: event.clientX, y: event.clientY };
  linkCurveDrag = {
    edgeKey,
    which,
    startLocal,
    startC1: { x: found.p1.x + (found.edge.curve.dx1 || 0), y: found.p1.y + (found.edge.curve.dy1 || 0) },
    startC2: { x: found.p2.x + (found.edge.curve.dx2 || 0), y: found.p2.y + (found.edge.curve.dy2 || 0) },
  };
  try { event.target.setPointerCapture(event.pointerId); } catch { /* ignore */ }
}

function _ensureLinkCurveDragListeners() {
  if (linkCurveListenersBound) return;
  linkCurveListenersBound = true;
  document.addEventListener('pointerdown', event => {
    // 右键/中键不计入双击检测、不进入手柄拖拽（与 graph-workflow.js 的 pointerdown
    // 入口过滤同口径，M1 细化）：快速右双击联系线不再误开编辑弹窗，右键只走菜单链路
    if (event.button !== 0) return;
    const handle = event.target && event.target.closest
      ? event.target.closest('.graph-edge-handle, .graph-curve-knob-hit')
      : null;
    if (handle && handle.dataset.edgeKey) {
      event.preventDefault();
      event.stopPropagation();
      _beginLinkCurveDrag(handle.dataset.edgeKey, handle.dataset.handle, event);
      return;
    }
    // 双击检测必须在 pointerdown 做（重渲染前、且不受 click 改派影响）：
    // 进/出精调态都会重绘替换 SVG 元素，第二次点击的 click 事件常被浏览器
    // 改派到公共祖先容器，导致原生 dblclick 与 click 分支都收不到连线目标。
    const linkEl = event.target && event.target.closest
      ? event.target.closest('.graph-edge-link, .graph-edge-link-label')
      : null;
    const pressNow = Date.now();
    const lastPress = graphView._lastLinkEdgePress || null;
    if (linkEl && linkEl.dataset.edgeKey) {
      const pressKey = linkEl.dataset.edgeKey;
      if (lastPress && lastPress.key === pressKey && (pressNow - lastPress.t) < 450
          && Math.abs(lastPress.cx - event.clientX) < 10 && Math.abs(lastPress.cy - event.clientY) < 10) {
        graphView._lastLinkEdgePress = null;
        graphView.suppressClick = true;      // 吞掉本次手势的 click，避免再次进入精调态
        graphView.edgeCurveEditKey = null;
        openLinkEdgeModal(pressKey);
        return;
      }
      graphView._lastLinkEdgePress = { key: pressKey, t: pressNow, cx: event.clientX, cy: event.clientY };
    } else {
      graphView._lastLinkEdgePress = null;
    }
    if (graphView.edgeCurveEditKey) exitLinkCurveEdit();
  }, true);
  document.addEventListener('pointermove', event => {
    if (!linkCurveDrag) return;
    const edge = (graphView.edges || []).find(item => _edgeKey(item) === linkCurveDrag.edgeKey);
    if (!edge) return;
    // 用实时变换把当前指针位置换算到画布本地坐标系：
    // 拖拽期间缩放/平移发生变化时，控制点仍严格跟随指针，不会跳变
    const cur = (typeof _clientToGraphLocal === 'function')
      ? _clientToGraphLocal(event.clientX, event.clientY)
      : { x: event.clientX, y: event.clientY };
    const ddx = cur.x - linkCurveDrag.startLocal.x;
    const ddy = cur.y - linkCurveDrag.startLocal.y;
    const anchors = _linkCurveAnchors(linkCurveDrag.edgeKey);
    if (!anchors) return;
    edge.curve = {
      dx1: (linkCurveDrag.startC1.x + (linkCurveDrag.which === 'c1' ? ddx : 0)) - anchors.p1.x,
      dy1: (linkCurveDrag.startC1.y + (linkCurveDrag.which === 'c1' ? ddy : 0)) - anchors.p1.y,
      dx2: (linkCurveDrag.startC2.x + (linkCurveDrag.which === 'c2' ? ddx : 0)) - anchors.p2.x,
      dy2: (linkCurveDrag.startC2.y + (linkCurveDrag.which === 'c2' ? ddy : 0)) - anchors.p2.y,
    };
    if (typeof requestAnimationFrame === 'function') {
      if (!linkCurveDrag.raf) {
        linkCurveDrag.raf = requestAnimationFrame(() => {
          linkCurveDrag && (linkCurveDrag.raf = 0);
          if (typeof _redrawEdges === 'function') _redrawEdges();
        });
      }
    } else if (typeof _redrawEdges === 'function') {
      _redrawEdges();
    }
  });
  document.addEventListener('pointerup', () => {
    if (!linkCurveDrag) return;
    const drag = linkCurveDrag;
    linkCurveDrag = null;
    const viewEdge = (graphView.edges || []).find(item => _edgeKey(item) === drag.edgeKey);
    const state = _graphState();
    state.connections = state.connections || [];
    const conn = state.connections.find(item => item.link && _edgeKey(item) === drag.edgeKey)
      || state.connections.find(item => _edgeKey(item) === drag.edgeKey);
    if (conn && viewEdge && viewEdge.curve) {
      conn.curve = { ...viewEdge.curve };
      conn.link = true;
      _saveGraphState(state);
    }
    if (typeof _redrawEdges === 'function') _redrawEdges();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && graphView.edgeCurveEditKey) exitLinkCurveEdit();
  });
}

window.selectLinkArrow = selectLinkArrow;
window.toggleGraphLinkMode = toggleGraphLinkMode;
window.openLinkEdgeModal = openLinkEdgeModal;
window.closeLinkEdgeModal = closeLinkEdgeModal;
window.saveLinkEdge = saveLinkEdge;
window.deleteLinkEdge = deleteLinkEdge;
window.selectLinkCurve = selectLinkCurve;
window.updateLinkCurveBend = updateLinkCurveBend;
window.enterLinkCurveEdit = enterLinkCurveEdit;
window.exitLinkCurveEdit = exitLinkCurveEdit;
window.editLinkCurveFromModal = editLinkCurveFromModal;
