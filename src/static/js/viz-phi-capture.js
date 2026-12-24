// @ts-check
// 拆自 viz-phi.js（截图纯函数、选区几何与截图标注编辑器）
// ===== 截图（纯函数，冒烟直测） =====
// 只缩不放：普通长边上限；粘贴/桥截图另有像素总上限（高清底图，不提前压成 1600）。
function vizPhiFitShot(w, h, maxEdge) {
  const width = Math.max(1, Number(w) || 1);
  const height = Math.max(1, Number(h) || 1);
  const cap = Number(maxEdge) || VIZ_PHI_SHOT_EDIT_MAX_EDGE;
  const scale = Math.min(1, cap / Math.max(width, height));
  return {
    w: Math.max(1, Math.round(width * scale)),
    h: Math.max(1, Math.round(height * scale)),
  };
}

// 编辑底图尺寸：同时受长边与总像素约束；只缩不放。
function vizPhiShotEditFit(w, h) {
  const width = Math.max(1, Number(w) || 1);
  const height = Math.max(1, Number(h) || 1);
  const scale = Math.min(1,
    VIZ_PHI_SHOT_EDIT_MAX_EDGE / Math.max(width, height),
    Math.sqrt(VIZ_PHI_SHOT_EDIT_MAX_PIXELS / (width * height)));
  return {
    w: Math.max(1, Math.round(width * scale)),
    h: Math.max(1, Math.round(height * scale)),
  };
}

// 长截图附件分段计划：先按宽度上限缩图，再尽量均分成可读高度（等分，不留碎段）。
function vizPhiShotSegmentPlan(w, h) {
  const width = Math.max(1, Math.round(Number(w) || 1));
  const height = Math.max(1, Math.round(Number(h) || 1));
  const scale = Math.min(1, VIZ_PHI_SHOT_ATTACH_MAX_WIDTH / width);
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const ideal = Math.max(VIZ_PHI_SHOT_SEG_MIN_H,
    Math.min(VIZ_PHI_SHOT_SEG_MAX_H, Math.round(outW * 1.25)));
  const count = Math.max(1, Math.ceil(outH / ideal));
  return {
    width: outW,
    height: outH,
    count,
    segmentHeight: Math.max(1, Math.ceil(outH / count)),
  };
}

// 长图拼接：按滚动位移算本帧新增行。返回 gap=true 表示两次截图之间漏了内容。
function vizPhiShotStitchStep(prevBottom, scrollDelta, cropH) {
  const bottom = Math.max(0, Number(prevBottom) || 0);
  const d = Math.max(0, Number(scrollDelta) || 0);
  const H = Math.max(1, Math.round(Number(cropH) || 1));
  const frameBottom = d + H;
  if (frameBottom <= bottom + 0.5) return { rowStart: 0, rows: 0, newBottom: bottom, gap: false };
  const gap = d > bottom + 0.5;
  const rowStart = gap ? 0 : Math.max(0, Math.round(bottom - d));
  const rows = Math.max(0, H - rowStart);
  return { rowStart, rows, newBottom: d + H, gap };
}

// 把附件展开成实际要发的图片序列：长截图按段展开，普通截图 1 张。
function vizPhiShotPlan(shots) {
  const list = (Array.isArray(shots) ? shots : []).filter(Boolean);
  const out = [];
  list.forEach((shot, shotIndex) => {
    const segs = (shot.long && Array.isArray(shot.segments)) ? shot.segments.filter(Boolean) : [];
    if (shot.long) {
      if (segs.length) {
        segs.forEach((seg, segmentIndex) => {
          out.push({
            shot,
            shotIndex,
            segmentIndex,
            segmentCount: segs.length,
            dataUrl: String((seg && seg.dataUrl) || ''),
            width: Math.max(0, Math.round(Number(seg && seg.width) || 0)),
            height: Math.max(0, Math.round(Number(seg && seg.height) || 0)),
            label: '长截图第 ' + (segmentIndex + 1) + '/' + segs.length + ' 段',
          });
        });
        return;
      }
      // 长截图必须按段发送：段数据缺失时也占一条非法项，交给发送守卫明确报错，
      // 不能悄悄退化成单张图或丢段。
      out.push({
        shot,
        shotIndex,
        segmentIndex: 0,
        segmentCount: Math.max(1, Math.round(Number(shot.segmentCount) || 1)),
        dataUrl: '',
        width: Math.max(0, Math.round(Number(shot.width) || 0)),
        height: Math.max(0, Math.round(Number(shot.height) || 0)),
        label: '长截图',
      });
      return;
    }
    out.push({
      shot,
      shotIndex,
      segmentIndex: 0,
      segmentCount: 1,
      dataUrl: String(shot.attachDataUrl || shot.dataUrl || ''),
      width: Math.max(0, Math.round(Number(shot.width) || 0)),
      height: Math.max(0, Math.round(Number(shot.height) || 0)),
      label: shot.long ? '长截图' : '',
    });
  });
  return out;
}

// 附件会展开成多少张图（UI 提前警示用；长截图按段数算）。
function vizPhiShotPlannedCount(shots) {
  let total = 0;
  (Array.isArray(shots) ? shots : []).forEach((shot) => {
    if (!shot) return;
    if (shot.long) {
      const segs = Array.isArray(shot.segments) ? shot.segments.filter(Boolean).length : 0;
      total += segs || Math.max(1, Math.round(Number(shot.segmentCount) || 1));
      return;
    }
    total += 1;
  });
  return total;
}

// 发送前守卫：超过服务端 6 张、或某张图数据缺失/过大时返回明确文案（绝不静默丢段）。
function vizPhiShotPayloadProblem(shots) {
  const list = (Array.isArray(shots) ? shots : []).filter(Boolean);
  if (!list.length) return '';
  const total = vizPhiShotPlannedCount(list);
  if (total > VIZ_PHI_SHOT_MAX_IMAGES) {
    return '附件会展开为 ' + total + ' 张图片，超过一次最多发送 ' + VIZ_PHI_SHOT_MAX_IMAGES
      + ' 张的上限；请移除部分截图或缩短长截图。';
  }
  const plan = vizPhiShotPlan(list);
  for (let i = 0; i < plan.length; i++) {
    const entry = plan[i];
    if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(entry.dataUrl)
      || entry.dataUrl.length > VIZ_PHI_SHOT_DATAURL_MAX) {
      return (entry.label || '截图附件') + '的数据不完整或过大，请重新截图。';
    }
  }
  return '';
}

// 附图按实际图片顺序展开（长截图分段有序），不再在 6 张处静默截断。
function vizPhiShotDataUrls(shots) {
  const out = [];
  vizPhiShotPlan(shots).forEach((entry) => {
    const url = String(entry.dataUrl || '');
    if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(url)) return;
    if (url.length > VIZ_PHI_SHOT_DATAURL_MAX) return;
    out.push(url);
  });
  return out;
}

// 送进对话的截图节（图片本身走 images 通道，文字只描述来源与“看标注”）。
function vizPhiShotsSection(shots) {
  const list = (Array.isArray(shots) ? shots : []).filter(Boolean);
  if (!list.length) return '';
  const lines = ['【用户附上的截图】'];
  list.forEach((shot, i) => {
    const w = Math.max(0, Math.round(Number(shot.width) || 0));
    const h = Math.max(0, Math.round(Number(shot.height) || 0));
    if (shot.long) {
      const segCount = Array.isArray(shot.segments) && shot.segments.length
        ? shot.segments.length
        : Math.max(1, Math.round(Number(shot.segmentCount) || 1));
      lines.push((i + 1) + '. 长截图' + (w && h ? (' ' + w + '×' + h) : '')
        + '：已按从上到下拆为 ' + segCount + ' 段随本条消息发送，请按顺序连续阅读。');
      for (let j = 0; j < segCount; j++) {
        const seg = Array.isArray(shot.segments) && shot.segments[j] ? shot.segments[j] : null;
        const sw = seg ? Math.max(0, Math.round(Number(seg.width) || 0)) : 0;
        const sh = seg ? Math.max(0, Math.round(Number(seg.height) || 0)) : 0;
        lines.push('   长截图第 ' + (j + 1) + '/' + segCount + ' 段'
          + (sw && sh ? (' ' + sw + '×' + sh) : '') + '（图片已随本条消息按顺序发送）');
      }
      return;
    }
    const src = shot.source === 'paste' ? '粘贴的截图' : '自动截图';
    lines.push((i + 1) + '. ' + src + (w && h ? (' ' + w + '×' + h) : '') + '（图片已随本条消息发送）');
  });
  lines.push('截图上可能画了框/箭头/文字标注，用来指出问题位置；请结合图片判断，不要只凭文字猜。');
  return lines.join('\n');
}

// 消息里只留截图元信息（dataURL 太大，不落 localStorage）。
function vizPhiShotMeta(shots) {
  return (Array.isArray(shots) ? shots : []).slice(0, VIZ_PHI_MAX_SHOTS).map((shot) => {
    const long = !!(shot && shot.long);
    const segCount = long
      ? (Array.isArray(shot.segments) && shot.segments.length
        ? shot.segments.length : Math.max(1, Math.round(Number(shot.segmentCount) || 1)))
      : 0;
    return {
      width: Math.max(0, Math.round(Number(shot && shot.width) || 0)),
      height: Math.max(0, Math.round(Number(shot && shot.height) || 0)),
      source: (shot && shot.source === 'paste') ? 'paste' : 'auto',
      long,
      segmentCount: segCount,
    };
  });
}

// 剥掉四座桥：_vizStore 存的是注入桥之后的成品 iframe 源，送给模型的必须是原文。
// 主应用用 render.js 的 _VIZ_*_BRIDGE 常量精确匹配（顶层 const 同 bundle 词法可见）；
// 轻量预览页没有 render.js，按桥脚本里的启动标记整段剥掉——兜底只在常量缺席时使用。
function vizPhiStripBridgeScripts(html) {
  return String(html || '').replace(
    /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?(?:__pmViz(?:Math|Check|Phi)Booted|__pmVizSelectionBooted|phymathia-theme-native)(?:(?!<\/script>)[\s\S])*?<\/script>/gi,
    ''
  );
}

function vizPhiStripBridges(html) {
  let out = String(html || '');
  let hasConstants = false;
  const strip = (v) => {
    if (typeof v === 'string' && v) {
      hasConstants = true;
      if (out.indexOf(v) >= 0) out = out.split(v).join('');
    }
  };
  try {
    if (typeof _VIZ_MATH_BRIDGE === 'string') strip(_VIZ_MATH_BRIDGE);
    if (typeof _VIZ_THEME_BRIDGE === 'string') strip(_VIZ_THEME_BRIDGE);
    if (typeof _VIZ_CHECK_BRIDGE === 'string') strip(_VIZ_CHECK_BRIDGE);
    if (typeof _VIZ_PHI_BRIDGE === 'string') strip(_VIZ_PHI_BRIDGE);
    if (typeof _VIZ_SELECTION_BRIDGE === 'string') strip(_VIZ_SELECTION_BRIDGE);
  } catch (e) { /* 认不出桥就原样返回 */ }
  // 有常量就只认常量（内容里恰好出现同名字符串的普通脚本不该被误删）；
  // 轻量预览页没有常量，才按启动标记兜底。
  if (!hasConstants) out = vizPhiStripBridgeScripts(out);
  return out;
}


// ===== 截图 + 标注（第 4 期；2026-12-16 改为 QQ/微信式选区）=====
// 自动截图：父侧发 `{op:'shot'}`，桥内 SnapDOM 栅格化后回传 dataURL；
// 父页面把画面冻结在 iframe 原位、压暗四周，拖框选区后就地标注（矩形/椭圆/
// 箭头/画笔/文字/马赛克/撤销/复制/完成），不再进 Painterro 大窗。
// 自动截图不可用时（CSP/组件加载失败）仍可直接 Ctrl+V 粘贴截图，走同一个编辑器。

const VIZ_PHI_SHOT_MIN_SEL = 12;    // 选区最小边长（屏幕 px）
const VIZ_PHI_SHOT_COLORS = ['#e53935', '#f9a825', '#43a047', '#1e88e5', '#111827', '#ffffff'];
const VIZ_PHI_SHOT_TOOLS = ['move', 'rect', 'ellipse', 'arrow', 'pen', 'text', 'mosaic'];

let _vizPhiShotSession = null;      // 同一时刻只开一个截图编辑器
let _vizPhiLongCapture = null;      // 长截图滚动作业（同一时刻只一个）
let _vizPhiShotFontCache = '';

function _vizPhiShotDataOk(url, maxLen) {
  const s = String(url || '');
  return /^data:image\/(?:png|jpeg|webp);base64,/.test(s) && s.length <= maxLen;
}

function _vizPhiShotFromRaw(raw) {
  if (!raw) return null;
  const dataUrl = String(raw.dataUrl || '');
  if (!_vizPhiShotDataOk(dataUrl, VIZ_PHI_SHOT_RAW_MAX)) return null;
  const shot = {
    id: 'shot_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    dataUrl,
    width: Math.max(0, Math.round(Number(raw.width) || 0)),
    height: Math.max(0, Math.round(Number(raw.height) || 0)),
    source: raw.source === 'paste' ? 'paste' : 'auto',
    at: Number(raw.at) || Date.now(),
  };
  const attach = String(raw.attachDataUrl || '');
  if (_vizPhiShotDataOk(attach, VIZ_PHI_SHOT_DATAURL_MAX)) shot.attachDataUrl = attach;
  if (Array.isArray(raw.segments)) {
    const segs = [];
    raw.segments.forEach((seg) => {
      if (!seg) {
        segs.push({ dataUrl: '', width: 0, height: 0 });
        return;
      }
      const url = String(seg.dataUrl || '');
      // 保留占位，不在解析阶段静默丢段；缺失/非法段由发送前守卫明确报错。
      segs.push({
        dataUrl: _vizPhiShotDataOk(url, VIZ_PHI_SHOT_DATAURL_MAX) ? url : '',
        width: Math.max(0, Math.round(Number(seg.width) || 0)),
        height: Math.max(0, Math.round(Number(seg.height) || 0)),
      });
    });
    if (segs.length) {
      shot.segments = segs;
      shot.long = true;
      shot.segmentCount = Math.max(segs.length, Math.round(Number(raw.segmentCount) || 0));
    }
  }
  if (raw.long) {
    shot.long = true;
    shot.segmentCount = Math.max(1, Math.round(Number(raw.segmentCount) || (shot.segments ? shot.segments.length : 1)));
  }
  if (raw.meta && typeof raw.meta === 'object') {
    try { shot.meta = JSON.parse(JSON.stringify(raw.meta)); } catch (e) { /* 桥元信息只是增强 */ }
  }
  return shot;
}

function _vizPhiAddShot(st, raw, replaceIdx) {
  const shot = _vizPhiShotFromRaw(raw);
  if (!shot || !st) return null;
  const idx = Number(replaceIdx);
  if (Number.isInteger(idx) && idx >= 0 && st.attachments[idx]) {
    st.attachments[idx] = shot;
  } else {
    st.attachments.push(shot);
    while (st.attachments.length > VIZ_PHI_MAX_SHOTS) st.attachments.shift();
  }
  _vizPhiRenderAll(st);
  return shot;
}

function _vizPhiRemoveShot(mount, idx) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  if (!Number.isFinite(idx)) return;
  st.attachments.splice(idx, 1);
  _vizPhiRenderAll(st);
}

function _vizPhiRestoreShots(st, shots) {
  if (!st || !Array.isArray(shots) || !shots.length) return;
  if (st.attachments.length) return;
  st.attachments = shots.slice(0, VIZ_PHI_MAX_SHOTS);
  _vizPhiRenderAll(st);
}

function _vizPhiRequestShot(mount) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  if (_vizPhiThreadPending(st)) return;
  const ctx = _vizPhiResolveMount(mount);
  if (!ctx || !ctx.iframe) {
    if (typeof showToast === 'function') showToast('可视化还没加载好，稍后再试');
    return;
  }
  if (st.shotPending) {
    if (typeof showToast === 'function') showToast('正在截图…');
    return;
  }
  _vizPhiActiveMount = mount;
  st.shotPending = true;
  _vizPhiRenderAll(st);
  const ok = _vizPhiPostMount(mount, { op: 'shot' });
  if (!ok) {
    st.shotPending = false;
    _vizPhiRenderAll(st);
    if (typeof showToast === 'function') showToast('可视化还没加载好，稍后再试');
    return;
  }
  window.clearTimeout(st.shotTimer);
  st.shotTimer = window.setTimeout(() => {
    if (!st.shotPending) return;
    st.shotPending = false;
    _vizPhiRenderAll(st);
    _vizPhiAssistantNotice(st, '截图超时。可以直接按 Ctrl+V 把截图粘贴到对话窗，再标注发送。', 'notice');
  }, 20000);
}

function _vizPhiEditShot(mount, idx) {
  if (!mount) return;
  const st = _vizPhiState(mount.vizId);
  const shot = st.attachments[idx];
  if (!shot) return;
  if (shot.long) _vizPhiShotOpenLong(mount, shot, idx);
  else _vizPhiShotOpen(mount, shot, idx, false);
}

function _vizPhiPasteShot(mount, ev) {
  const cd = ev && ev.clipboardData;
  if (!cd) return;
  let file = null;
  const items = cd.items || [];
  for (let i = 0; i < items.length; i++) {
    if (items[i] && /^image\//i.test(String(items[i].type || ''))) {
      try { file = items[i].getAsFile(); } catch (e) { file = null; }
      if (file) break;
    }
  }
  if (!file) return;
  ev.preventDefault();
  _vizPhiShotFromFile(file).then((raw) => {
    if (!raw) {
      if (typeof showToast === 'function') showToast('这张剪贴板图片读不出来，换一张试试');
      return;
    }
    const shot = _vizPhiShotFromRaw(raw);
    if (!shot) {
      if (typeof showToast === 'function') showToast('这张图片太大，换一张小一点的');
      return;
    }
    _vizPhiShotOpen(mount, shot, -1, false);
  });
}

async function _vizPhiShotFromFile(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const box = vizPhiShotEditFit(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = box.w;
    canvas.height = box.h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, box.w, box.h);
    ctx.drawImage(bitmap, 0, 0, box.w, box.h);
    try { bitmap.close(); } catch (e) { /* 已释放 */ }
    const enc = _vizPhiShotEncodeEdit(canvas);
    if (!enc) return null;
    return {
      dataUrl: enc.dataUrl,
      width: enc.width,
      height: enc.height,
      source: 'paste',
    };
  } catch (e) {
    return null;
  }
}

// 编辑底图编码：优先无损 PNG；极端复杂/超大才退 JPEG q0.95，仍超内存上限再等比缩。
// 这是父页面手里继续裁剪/标注的高清底图，草稿不进服务端请求（附件另压）。
function _vizPhiShotEncodeEdit(canvas) {
  if (!canvas) return null;
  let work = canvas;
  for (let round = 0; round < 5 && work; round++) {
    let url = '';
    let mime = 'image/png';
    try { url = work.toDataURL('image/png'); } catch (e) { url = ''; }
    if (!_vizPhiShotDataOk(url, VIZ_PHI_SHOT_RAW_MAX)) {
      mime = 'image/jpeg';
      try { url = work.toDataURL('image/jpeg', 0.95); } catch (e) { url = ''; }
    }
    if (_vizPhiShotDataOk(url, VIZ_PHI_SHOT_RAW_MAX)) {
      return { dataUrl: url, mime, width: Math.max(1, work.width), height: Math.max(1, work.height) };
    }
    if (round === 4) break;
    const next = document.createElement('canvas');
    next.width = Math.max(1, Math.round(work.width * 0.82));
    next.height = Math.max(1, Math.round(work.height * 0.82));
    const g = next.getContext('2d');
    if (!g) break;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, next.width, next.height);
    g.drawImage(work, 0, 0, next.width, next.height);
    work = next;
  }
  return null;
}

// 送模型的附件编码：与编辑底图分开，质量 0.9 起步；超 8M 逐档降质/缩图，
// 保证每张都塞得进服务端单图上限，不静默丢图。
function _vizPhiShotEncodeJpeg(canvas) {
  let work = canvas;
  for (let round = 0; round < 5 && work; round++) {
    let q = VIZ_PHI_SHOT_ATTACH_QUALITY;
    while (q >= 0.49) {
      let url = '';
      try { url = work.toDataURL('image/jpeg', q); } catch (e) { url = ''; }
      if (_vizPhiShotDataOk(url, VIZ_PHI_SHOT_DATAURL_MAX) && /^data:image\/jpeg;base64,/.test(url)) return url;
      q = Math.round((q - 0.1) * 100) / 100;
    }
    if (round === 4) break;
    const next = document.createElement('canvas');
    next.width = Math.max(1, Math.round(work.width * 0.82));
    next.height = Math.max(1, Math.round(work.height * 0.82));
    const g = next.getContext('2d');
    if (!g) break;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, next.width, next.height);
    g.drawImage(work, 0, 0, next.width, next.height);
    work = next;
  }
  return '';
}

function _vizPhiShotAttachJpeg(canvas) {
  if (!canvas) return '';
  const box = vizPhiFitShot(canvas.width, canvas.height, VIZ_PHI_SHOT_ATTACH_MAX_EDGE);
  if (box.w === canvas.width && box.h === canvas.height) return _vizPhiShotEncodeJpeg(canvas);
  const scaled = document.createElement('canvas');
  scaled.width = box.w;
  scaled.height = box.h;
  const g = scaled.getContext('2d');
  if (!g) return '';
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, box.w, box.h);
  g.drawImage(canvas, 0, 0, box.w, box.h);
  return _vizPhiShotEncodeJpeg(scaled);
}

// 长截图附件：宽压到 1800 内，再从上到下均分成可读高度的 JPEG 段（顺序即阅读顺序）。
function _vizPhiShotLongSegments(canvas) {
  if (!canvas) return null;
  const plan = vizPhiShotSegmentPlan(canvas.width, canvas.height);
  let scaled = canvas;
  if (canvas.width !== plan.width || canvas.height !== plan.height) {
    scaled = document.createElement('canvas');
    scaled.width = plan.width;
    scaled.height = plan.height;
    const g = scaled.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, plan.width, plan.height);
    g.drawImage(canvas, 0, 0, plan.width, plan.height);
  }
  const segs = [];
  for (let i = 0; i < plan.count; i++) {
    const y = i * plan.segmentHeight;
    const h = Math.min(plan.segmentHeight, plan.height - y);
    if (h <= 0) break;
    const slice = document.createElement('canvas');
    slice.width = plan.width;
    slice.height = h;
    const g = slice.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, slice.width, slice.height);
    g.drawImage(scaled, 0, y, plan.width, h, 0, 0, plan.width, h);
    const url = _vizPhiShotEncodeJpeg(slice);
    if (!url) return null;
    segs.push({ dataUrl: url, width: slice.width, height: slice.height });
  }
  return segs.length ? segs : null;
}

// --- 纯几何（冒烟直测）：屏幕坐标/图片坐标互算，不碰 DOM ---
function vizPhiShotRect(x1, y1, x2, y2) {
  const ax = Number(x1) || 0;
  const ay = Number(y1) || 0;
  const bx = Number(x2) || 0;
  const by = Number(y2) || 0;
  return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
}

function vizPhiShotClampRect(rect, bounds) {
  if (!rect || !bounds) return null;
  const bx = Number(bounds.x) || 0;
  const by = Number(bounds.y) || 0;
  const bw = Math.max(0, Number(bounds.w) || 0);
  const bh = Math.max(0, Number(bounds.h) || 0);
  const x1 = Math.max(bx, Math.min(Number(rect.x) || 0, bx + bw));
  const y1 = Math.max(by, Math.min(Number(rect.y) || 0, by + bh));
  const x2 = Math.max(x1, Math.min((Number(rect.x) || 0) + (Number(rect.w) || 0), bx + bw));
  const y2 = Math.max(y1, Math.min((Number(rect.y) || 0) + (Number(rect.h) || 0), by + bh));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function vizPhiShotContainRect(iw, ih, vw, vh, pad) {
  const W = Math.max(1, Number(iw) || 1);
  const H = Math.max(1, Number(ih) || 1);
  const VW = Math.max(1, Number(vw) || 1);
  const VH = Math.max(1, Number(vh) || 1);
  const p = Math.max(0, Number(pad) || 0);
  const scale = Math.min(1,
    Math.max(0.01, (VW - p * 2) / W),
    Math.max(0.01, (VH - p * 2) / H));
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  return { x: Math.round((VW - w) / 2), y: Math.round((VH - h) / 2), w, h };
}

// 冻结画面放哪：优先贴 iframe 原位（至少露出四成才用），否则居中适配。
function vizPhiShotImageRect(anchor, iw, ih, vw, vh) {
  const W = Math.max(1, Number(iw) || 1);
  const H = Math.max(1, Number(ih) || 1);
  const VW = Math.max(1, Number(vw) || 1);
  const VH = Math.max(1, Number(vh) || 1);
  const a = anchor && Number(anchor.w) > 0 && Number(anchor.h) > 0 ? anchor : null;
  if (a) {
    const inter = vizPhiShotClampRect({ x: a.x, y: a.y, w: a.w, h: a.h }, { x: 0, y: 0, w: VW, h: VH });
    if (inter && inter.w >= Math.min(120, Number(a.w) * 0.4) && inter.h >= Math.min(90, Number(a.h) * 0.4)) {
      // 以截图比例为准：可见区截图通常与 iframe 同尺寸；万一有边框/缩放差异，
      // 居中留边而不是拉伸（变形比留 1px 边更糟）。
      const scale = Math.min(Number(a.w) / W, Number(a.h) / H);
      const w = Math.max(1, Math.round(W * scale));
      const h = Math.max(1, Math.round(H * scale));
      return {
        x: Math.round((Number(a.x) || 0) + (Number(a.w) - w) / 2),
        y: Math.round((Number(a.y) || 0) + (Number(a.h) - h) / 2),
        w,
        h,
      };
    }
  }
  return vizPhiShotContainRect(W, H, VW, VH, 48);
}

// 工具条默认贴选区右下角外侧；下方放不下就翻到上方，左右夹在视口内。
function vizPhiShotBarPos(sel, vw, vh, bw, bh, gap) {
  const VW = Math.max(1, Number(vw) || 1);
  const VH = Math.max(1, Number(vh) || 1);
  const BW = Math.max(1, Number(bw) || 1);
  const BH = Math.max(1, Number(bh) || 1);
  const g = Math.max(0, Number(gap) || 0);
  const margin = 8;
  let x = Math.round((Number(sel.x) || 0) + (Number(sel.w) || 0) - BW);
  let y = Math.round((Number(sel.y) || 0) + (Number(sel.h) || 0) + g);
  if (y + BH > VH - margin) y = Math.round((Number(sel.y) || 0) - BH - g);
  if (y < margin) y = margin;
  x = Math.max(margin, Math.min(x, VW - BW - margin));
  return { x, y };
}

// 屏幕选区 → 原图裁剪框（图片坐标）；选区在图片内时四边都夹紧。
function vizPhiShotCropRect(imgRect, imgW, imgH, sel) {
  if (!imgRect || !sel || imgRect.w <= 0 || imgRect.h <= 0) return null;
  const W = Math.max(1, Number(imgW) || 1);
  const H = Math.max(1, Number(imgH) || 1);
  const x = Math.max(0, Math.min(W, ((Number(sel.x) || 0) - imgRect.x) / imgRect.w * W));
  const y = Math.max(0, Math.min(H, ((Number(sel.y) || 0) - imgRect.y) / imgRect.h * H));
  if (x >= W || y >= H) return null;
  const w = Math.max(1, Math.min(W - x, (Number(sel.w) || 0) / imgRect.w * W));
  const h = Math.max(1, Math.min(H - y, (Number(sel.h) || 0) / imgRect.h * H));
  return { x, y, w, h };
}

// --- 编辑器 DOM ---
function _vizPhiShotIcon(body) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
    + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
}

function _vizPhiShotColorName(color) {
  const map = {
    '#e53935': '红色', '#f9a825': '黄色', '#43a047': '绿色',
    '#1e88e5': '蓝色', '#111827': '黑色', '#ffffff': '白色',
  };
  return map[String(color || '').toLowerCase()] || '颜色';
}

function _vizPhiShotHandlesHtml() {
  return ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((dir) =>
    '<span class="viz-shot-handle" data-dir="' + dir + '"></span>').join('');
}

function _vizPhiShotToolbarHtml(longMode) {
  const tools = [
    ['move', longMode ? '拖动浏览' : '移动选区', _vizPhiShotIcon('<path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"></path>')],
    ['rect', '矩形', _vizPhiShotIcon('<rect x="4" y="5" width="16" height="14" rx="1.5"></rect>')],
    ['ellipse', '椭圆', _vizPhiShotIcon('<ellipse cx="12" cy="12" rx="8" ry="6.5"></ellipse>')],
    ['arrow', '箭头', _vizPhiShotIcon('<path d="M4 20 20 4"></path><path d="M11 4h9v9"></path>')],
    ['pen', '画笔', _vizPhiShotIcon('<path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>')],
    ['text', '文字', _vizPhiShotIcon('<path d="M5 6V4h14v2"></path><path d="M12 4v16"></path><path d="M8 20h8"></path>')],
    ['mosaic', '马赛克', _vizPhiShotIcon('<rect x="4" y="4" width="5" height="5"></rect><rect x="15" y="4" width="5" height="5"></rect><rect x="9.5" y="9.5" width="5" height="5"></rect><rect x="4" y="15" width="5" height="5"></rect><rect x="15" y="15" width="5" height="5"></rect>')],
  ];
  if (longMode) {
    tools.unshift(['crop', '裁剪（单击取消裁剪）', _vizPhiShotIcon('<path d="M6 2v14a2 2 0 0 0 2 2h14"></path><path d="M18 22V8a2 2 0 0 0-2-2H2"></path>')]);
  }
  const icons = {
    undo: _vizPhiShotIcon('<path d="M9 14 4 9l5-5"></path><path d="M4 9h9a7 7 0 0 1 0 14H8"></path>'),
    copy: _vizPhiShotIcon('<rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>'),
    save: _vizPhiShotIcon('<path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path>'),
    long: _vizPhiShotIcon('<rect x="6" y="3" width="12" height="18" rx="2"></rect><path d="M9 7h6M9 11h6M9 15h6"></path>'),
    done: _vizPhiShotIcon('<path d="M20 6 9 17l-5-5"></path>'),
    cancel: _vizPhiShotIcon('<path d="M6 6l12 12M18 6 6 18"></path>'),
  };
  let html = '<div class="viz-shot-tools">';
  tools.forEach((item) => {
    html += '<button type="button" class="viz-shot-tool' + (item[0] === 'move' ? ' active' : '')
      + '" data-tool="' + item[0] + '" title="' + item[1] + '" aria-label="' + item[1] + '">' + item[2] + '</button>';
  });
  html += '</div><span class="viz-shot-sep"></span>';
  html += '<button type="button" class="viz-shot-act" data-act="undo" title="撤销" aria-label="撤销" disabled>'
    + icons.undo + '</button>';
  html += '<span class="viz-shot-sep"></span><div class="viz-shot-colors">';
  VIZ_PHI_SHOT_COLORS.forEach((color, i) => {
    const name = _vizPhiShotColorName(color);
    html += '<button type="button" class="viz-shot-color' + (i === 0 ? ' active' : '')
      + '" data-color="' + color + '" style="--shot-color:' + color
      + '" title="' + name + '" aria-label="' + name + '"></button>';
  });
  html += '</div><span class="viz-shot-sep"></span>';
  if (!longMode) {
    html += '<button type="button" class="viz-shot-act viz-shot-long" data-act="long" title="长截图" aria-label="长截图">'
      + icons.long + '</button>';
  }
  html += '<button type="button" class="viz-shot-act" data-act="save" title="保存 PNG" aria-label="保存 PNG">'
    + icons.save + '</button>';
  html += '<button type="button" class="viz-shot-act" data-act="copy" title="复制 PNG" aria-label="复制 PNG">'
    + icons.copy + '</button>';
  html += '<button type="button" class="viz-shot-act viz-shot-done" data-act="done" title="完成" aria-label="完成">'
    + icons.done + '</button>';
  html += '<button type="button" class="viz-shot-act" data-act="cancel" title="取消" aria-label="取消">'
    + icons.cancel + '</button>';
  return html;
}

function _vizPhiShotBox(el, x, y, w, h) {
  if (!el || !el.style) return;
  el.style.left = Math.round(x) + 'px';
  el.style.top = Math.round(y) + 'px';
  el.style.width = Math.max(0, Math.round(w)) + 'px';
  el.style.height = Math.max(0, Math.round(h)) + 'px';
}

function _vizPhiShotClosest(el, selector) {
  try { return !!(el && el.closest && el.closest(selector)); } catch (e) { return false; }
}

function _vizPhiShotPoint(ev) {
  return { x: Number(ev && ev.clientX) || 0, y: Number(ev && ev.clientY) || 0 };
}

function _vizPhiShotInside(rect, pt) {
  return !!rect && pt.x >= rect.x && pt.x <= rect.x + rect.w && pt.y >= rect.y && pt.y <= rect.y + rect.h;
}

function _vizPhiShotToImage(s, x, y) {
  const r = s.imgRect;
  const sx = r.w > 0 ? s.imgW / r.w : 1;
  const sy = r.h > 0 ? s.imgH / r.h : 1;
  return {
    x: Math.max(0, Math.min(s.imgW, (x - r.x) * sx)),
    y: Math.max(0, Math.min(s.imgH, (y - r.y) * sy)),
  };
}

function _vizPhiShotToast(sOrMsg, maybeMsg) {
  // 兼容两参 _vizPhiShotToast(s, msg) 与单参 _vizPhiShotToast(msg)。
  const msg = maybeMsg !== undefined ? maybeMsg : sOrMsg;
  const s = _vizPhiShotSession;
  if (s && s.toast) {
    s.toast.textContent = String(msg || '');
    s.toast.hidden = false;
    window.clearTimeout(s.toastTimer);
    s.toastTimer = window.setTimeout(() => {
      if (_vizPhiShotSession === s && s.toast) s.toast.hidden = true;
    }, 1800);
    return;
  }
  try { if (typeof showToast === 'function') { showToast(msg); return; } } catch (e) { /* 无 toast */ }
  try {
    if (s) _vizPhiAssistantNotice(s.st, msg, 'notice');
  } catch (e) { /* 无面板 */ }
}

function _vizPhiShotFont() {
  if (_vizPhiShotFontCache) return _vizPhiShotFontCache;
  let family = '';
  try {
    if (typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.body) {
      family = getComputedStyle(document.body).fontFamily || '';
    }
  } catch (e) { family = ''; }
  _vizPhiShotFontCache = family || 'system-ui, -apple-system, "Segoe UI", sans-serif';
  return _vizPhiShotFontCache;
}

function _vizPhiShotBuild(s) {
  const vw = Math.max(1, (typeof window !== 'undefined' && window.innerWidth) || 1);
  const vh = Math.max(1, (typeof window !== 'undefined' && window.innerHeight) || 1);
  s.imgRect = vizPhiShotImageRect(s.anchor, s.imgW, s.imgH, vw, vh);
  s.limit = vizPhiShotClampRect(s.imgRect, { x: 0, y: 0, w: vw, h: vh }) || { x: 0, y: 0, w: 0, h: 0 };
  const root = document.createElement('div');
  root.className = 'viz-shot-overlay';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '截图');
  root.innerHTML = ''
    + '<div class="viz-shot-dim" data-dim="top"></div>'
    + '<div class="viz-shot-dim" data-dim="bottom"></div>'
    + '<div class="viz-shot-dim" data-dim="left"></div>'
    + '<div class="viz-shot-dim" data-dim="right"></div>'
    + '<div class="viz-shot-selection" hidden>'
    + '<canvas class="viz-shot-canvas"></canvas>'
    + _vizPhiShotHandlesHtml()
    + '</div>'
    + '<div class="viz-shot-size" hidden></div>'
    + '<div class="viz-shot-hint">拖拽选择区域 · Esc 取消</div>'
    + '<div class="viz-shot-toolbar" hidden>' + _vizPhiShotToolbarHtml() + '</div>'
    + '<div class="viz-shot-toast" hidden></div>';
  s.image.className = 'viz-shot-freeze';
  s.image.alt = '';
  root.insertBefore(s.image, root.firstChild);
  document.body.appendChild(root);
  s.root = root;
  s.dims = {
    top: root.querySelector('[data-dim="top"]'),
    bottom: root.querySelector('[data-dim="bottom"]'),
    left: root.querySelector('[data-dim="left"]'),
    right: root.querySelector('[data-dim="right"]'),
  };
  s.selBox = root.querySelector('.viz-shot-selection');
  s.canvas = root.querySelector('.viz-shot-canvas');
  s.sizeTag = root.querySelector('.viz-shot-size');
  s.hint = root.querySelector('.viz-shot-hint');
  s.toolbar = root.querySelector('.viz-shot-toolbar');
  s.toast = root.querySelector('.viz-shot-toast');
  s.toastTimer = 0;
  s.undoBtn = root.querySelector('[data-act="undo"]');
  s.handles = Array.prototype.slice.call(root.querySelectorAll('.viz-shot-handle'));
  _vizPhiShotBind(s);
  _vizPhiShotLayout(s);
}

// 普通截图窗滚轮：未选区时真滚动 iframe 并刷新冻结画面；已选区/已标注时
// 明确拦截，绝不悄悄换掉用户正在标注的图（2026-12-16）。
function _vizPhiShotLocalPoint(s, ev) {
  const meta = s && s.meta && s.meta.scroll ? s.meta : null;
  const iframe = (function () {
    try {
      const ctx = _vizPhiResolveMount(s.mount);
      return (ctx && ctx.iframe) || (s.mount && s.mount.iframe) || null;
    } catch (e) { return null; }
  })();
  const iw = Math.max(1, Number(meta && s.meta.innerW) || Number(iframe && iframe.clientWidth) || s.imgW || 1);
  const ih = Math.max(1, Number(meta && s.meta.innerH) || Number(iframe && iframe.clientHeight) || s.imgH || 1);
  let nx = 0.5;
  let ny = 0.5;
  const r = s.imgRect;
  if (ev && r && r.w > 0 && r.h > 0) {
    const x = (Number(ev.clientX) - r.x) / r.w;
    const y = (Number(ev.clientY) - r.y) / r.h;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) { nx = x; ny = y; }
  }
  return { x: nx * iw, y: ny * ih };
}

function _vizPhiShotOnWheel(s, ev) {
  if (!s || !s.root || s.kind === 'long') return;
  ev.preventDefault();
  if (s.sel) {
    const now = Date.now();
    if (!s.wheelToastAt || now - s.wheelToastAt > 1200) {
      s.wheelToastAt = now;
      _vizPhiShotToast(s, '已选区域：点空白处取消后再滚动');
    }
    return;
  }
  if (s.source === 'paste' || !s.meta || !s.meta.scroll) {
    const now = Date.now();
    if (!s.wheelToastAt || now - s.wheelToastAt > 1200) {
      s.wheelToastAt = now;
      _vizPhiShotToast(s, '当前画面不能滚动刷新，请直接拖拽选择区域');
    }
    return;
  }
  if (ev.ctrlKey) return; // 触控板捏合缩放不要当成滚动
  const unitY = ev.deltaMode === 1 ? 16 : (ev.deltaMode === 2 ? Math.max(1, s.imgRect ? s.imgRect.h : 400) : 1);
  const unitX = ev.deltaMode === 1 ? 16 : (ev.deltaMode === 2 ? Math.max(1, s.imgRect ? s.imgRect.w : 600) : 1);
  const dx = Number(ev.deltaX || 0) * unitX;
  const dy = Number(ev.deltaY || 0) * unitY;
  if (!dx && !dy) return;
  const pt = _vizPhiShotLocalPoint(s, ev);
  const ok = _vizPhiPostMount(s.mount, { op: 'scroll', dx: dx, dy: dy, point: { x: pt.x, y: pt.y } });
  if (!ok) {
    _vizPhiShotToast(s, '可视化还没加载好，稍后再试');
    return;
  }
  // 立刻露出真页面滚动；停手后再抓一张新冻结画面替换。
  s.refreshToken = (s.refreshToken || 0) + 1;
  s.refreshing = false;
  s.root.classList.add('scrolling');
  if (s.hint) s.hint.textContent = '滚动中，停手后自动刷新画面…';
  s.scrollSeq = (s.scrollSeq || 0) + 1;
  const seq = s.scrollSeq;
  if (s.scrollTimer) window.clearTimeout(s.scrollTimer);
  s.scrollTimer = window.setTimeout(() => {
    s.scrollTimer = 0;
    if (_vizPhiShotSession !== s) return;
    _vizPhiShotScrollRefresh(s, seq, pt);
  }, 150);
}

function _vizPhiShotScrollRefresh(s, seq, pt) {
  if (!s || _vizPhiShotSession !== s) return;
  const token = (s.refreshToken || 0) + 1;
  s.refreshToken = token;
  s.refreshing = true;
  _vizPhiReqMount(s.mount, { op: 'shot', point: { x: pt.x, y: pt.y } }, 20000).then((res) => {
    if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
    const shot = _vizPhiShotFromRaw(res && res.shot);
    if (!shot) throw new Error('截图无效');
    const img = new Image();
    img.onload = () => {
      if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
      try {
        const w = Math.max(1, img.naturalWidth || shot.width || 1);
        const h = Math.max(1, img.naturalHeight || shot.height || 1);
        const base = document.createElement('canvas');
        base.width = w;
        base.height = h;
        const g = base.getContext('2d');
        if (!g) throw new Error('canvas');
        const bg = (shot.meta && shot.meta.bgColor) || (s.meta && s.meta.bgColor) || '#0b1220';
        g.fillStyle = bg;
        g.fillRect(0, 0, w, h);
        g.drawImage(img, 0, 0, w, h);
        s.base = base;
        s.imgW = w;
        s.imgH = h;
        s.meta = shot.meta || s.meta;
        s.image.onload = null;
        s.image.onerror = null;
        s.image.src = shot.dataUrl;
        s.sel = null;
        s.strokes = [];
        s.draft = null;
        const reveal = () => {
          if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
          s.refreshing = false;
          _vizPhiShotRelayout(s);
          const finish = () => {
            if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
            if (s.root) s.root.classList.remove('scrolling');
            if (s.hint) {
              s.hint.textContent = s.hintDefault || '拖拽选择区域 · Esc 取消';
              s.hint.hidden = false;
            }
          };
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(finish);
          } else {
            finish();
          }
        };
        if (typeof s.image.decode === 'function') {
          s.image.decode().then(reveal, reveal);
        } else {
          reveal();
        }
      } catch (e) {
        s.refreshing = false;
        s.root.classList.remove('scrolling');
        if (s.hint) s.hint.textContent = s.hintDefault || '拖拽选择区域 · Esc 取消';
        _vizPhiShotToast(s, '滚动后刷新画面失败，请重试');
      }
    };
    img.onerror = () => {
      if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
      s.refreshing = false;
      s.root.classList.remove('scrolling');
      if (s.hint) s.hint.textContent = s.hintDefault || '拖拽选择区域 · Esc 取消';
      _vizPhiShotToast(s, '滚动后刷新画面失败，请重试');
    };
    img.src = shot.dataUrl;
  }).catch((err) => {
    if (_vizPhiShotSession !== s || s.refreshToken !== token) return;
    s.refreshing = false;
    s.root.classList.remove('scrolling');
    if (s.hint) s.hint.textContent = s.hintDefault || '拖拽选择区域 · Esc 取消';
    _vizPhiShotToast(s, '滚动刷新失败：' + vizPhiClamp((err && err.message) || '请重试', 40));
  });
}

function _vizPhiShotBind(s) {
  const root = s.root;
  root.addEventListener('pointerdown', (ev) => _vizPhiShotOnDown(s, ev));
  root.addEventListener('pointermove', (ev) => {
    if (s.drag) return;
    const pt = _vizPhiShotPoint(ev);
    root.style.cursor = (s.tool === 'move' && _vizPhiShotInside(s.sel, pt)) ? 'move' : 'crosshair';
  });
  root.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    _vizPhiShotClose(true);
  });
  root.addEventListener('wheel', (ev) => _vizPhiShotOnWheel(s, ev), { passive: false });
  s.toolbar.addEventListener('click', (ev) => _vizPhiShotOnToolbar(s, ev));
  s.handles.forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => _vizPhiShotOnHandleDown(s, ev, handle));
  });
  s.onKey = (ev) => _vizPhiShotOnKey(s, ev);
  document.addEventListener('keydown', s.onKey, true);
  s.onResize = () => _vizPhiShotRelayout(s);
  window.addEventListener('resize', s.onResize);
}

function _vizPhiShotRelayout(s) {
  if (!s || _vizPhiShotSession !== s || !s.root) return;
  if (s.useAnchor) {
    const ctx = _vizPhiResolveMount(s.mount);
    const iframe = (ctx && ctx.iframe) || s.mount.iframe || null;
    try {
      const rect = iframe && iframe.getBoundingClientRect ? iframe.getBoundingClientRect() : null;
      if (rect && rect.width > 0 && rect.height > 0) {
        s.anchor = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
      }
    } catch (e) { /* 保持旧锚点 */ }
  }
  const vw = Math.max(1, (typeof window !== 'undefined' && window.innerWidth) || 1);
  const vh = Math.max(1, (typeof window !== 'undefined' && window.innerHeight) || 1);
  s.imgRect = vizPhiShotImageRect(s.anchor, s.imgW, s.imgH, vw, vh);
  s.limit = vizPhiShotClampRect(s.imgRect, { x: 0, y: 0, w: vw, h: vh }) || { x: 0, y: 0, w: 0, h: 0 };
  if (s.sel) {
    s.sel = vizPhiShotClampRect(s.sel, s.limit);
    if (!s.sel || s.sel.w < VIZ_PHI_SHOT_MIN_SEL || s.sel.h < VIZ_PHI_SHOT_MIN_SEL) {
      s.sel = null;
      s.strokes = [];
      s.draft = null;
    }
  }
  _vizPhiShotLayout(s);
}

function _vizPhiShotLayout(s) {
  if (!s || !s.root) return;
  const vw = Math.max(1, (typeof window !== 'undefined' && window.innerWidth) || 1);
  const vh = Math.max(1, (typeof window !== 'undefined' && window.innerHeight) || 1);
  _vizPhiShotBox(s.image, s.imgRect.x, s.imgRect.y, s.imgRect.w, s.imgRect.h);
  const sel = s.sel;
  if (!sel) {
    s.root.classList.remove('has-selection');
    _vizPhiShotBox(s.dims.top, 0, 0, vw, vh);
    _vizPhiShotBox(s.dims.bottom, 0, vh, 0, 0);
    _vizPhiShotBox(s.dims.left, 0, 0, 0, 0);
    _vizPhiShotBox(s.dims.right, 0, 0, 0, 0);
    s.selBox.hidden = true;
    s.sizeTag.hidden = true;
    s.hint.hidden = false;
    s.toolbar.hidden = true;
    return;
  }
  // 选区存在时由 .viz-shot-selection 的外扩阴影统一承接暗幕，彻底消除四块矩形
  // 在非整数坐标/高分屏下的 1px 亮缝闪烁（保留四块 DOM 节点兼容既有结构）。
  s.root.classList.add('has-selection');
  s.selBox.hidden = false;
  s.selBox.classList.toggle('selecting', !!s.selecting);
  _vizPhiShotBox(s.selBox, sel.x, sel.y, sel.w, sel.h);
  s.sizeTag.hidden = false;
  const crop = vizPhiShotCropRect(s.imgRect, s.imgW, s.imgH, sel);
  s.sizeTag.textContent = crop ? (Math.round(crop.w) + ' × ' + Math.round(crop.h)) : '';
  const tagX = Math.max(4, Math.min(sel.x, vw - 120));
  let tagY = sel.y - 28;
  if (tagY < 4) tagY = sel.y + 6;
  s.sizeTag.style.left = Math.round(tagX) + 'px';
  s.sizeTag.style.top = Math.round(tagY) + 'px';
  s.hint.hidden = true;
  if (s.selecting) {
    s.toolbar.hidden = true;
  } else {
    s.toolbar.hidden = false;
    // 拖拽移动/缩放期间复用已测得的工具条尺寸，避免每帧写样式后立刻读 offsetWidth 触发同步重排
    if (!s._tbW || !s._tbH || !s.drag) {
      s._tbW = s.toolbar.offsetWidth || 360;
      s._tbH = s.toolbar.offsetHeight || 40;
    }
    const pos = vizPhiShotBarPos(sel, vw, vh, s._tbW, s._tbH, 10);
    s.toolbar.style.left = pos.x + 'px';
    s.toolbar.style.top = pos.y + 'px';
  }
  // 拉框选择阶段没有任何笔画，跳过 canvas 尺寸重置与清屏，消除显存缓冲重建引起的闪烁
  if (!s.selecting || s.strokes.length || s.draft) {
    _vizPhiShotRender(s);
  }
  if (!s.drag) _vizPhiShotSyncTools(s);
}

function _vizPhiShotSyncTools(s) {
  if (!s || !s.toolbar) return;
  const toolBtns = s.toolbar.querySelectorAll('[data-tool]');
  for (let i = 0; i < toolBtns.length; i++) {
    const tool = String((toolBtns[i].dataset && toolBtns[i].dataset.tool) || '');
    toolBtns[i].classList.toggle('active', tool === s.tool);
  }
  const colorBtns = s.toolbar.querySelectorAll('[data-color]');
  for (let i = 0; i < colorBtns.length; i++) {
    const color = String((colorBtns[i].dataset && colorBtns[i].dataset.color) || '');
    colorBtns[i].classList.toggle('active', color === s.color);
  }
  if (s.undoBtn) s.undoBtn.disabled = !s.strokes.length && !(s.kind === 'long' && s.cropUndo);
}

function _vizPhiShotRender(s) {
  if (!s || !s.sel || !s.canvas) return;
  const dpr = Math.max(1, Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1));
  const cw = Math.max(1, Math.round(s.sel.w * dpr));
  const ch = Math.max(1, Math.round(s.sel.h * dpr));
  if (s.canvas.width !== cw) s.canvas.width = cw;
  if (s.canvas.height !== ch) s.canvas.height = ch;
  const ctx = s.canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, s.sel.w, s.sel.h);
  const sx = s.imgRect.w > 0 ? s.imgRect.w / s.imgW : 1;
  const sy = s.imgRect.h > 0 ? s.imgRect.h / s.imgH : 1;
  const map = (x, y) => ({
    x: s.imgRect.x + x * sx - s.sel.x,
    y: s.imgRect.y + y * sy - s.sel.y,
  });
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, s.sel.w, s.sel.h);
  ctx.clip();
  s.strokes.forEach((cmd) => _vizPhiShotDrawCmd(ctx, cmd, map, (sx + sy) / 2, s.base));
  if (s.draft) _vizPhiShotDrawCmd(ctx, s.draft, map, (sx + sy) / 2, s.base);
  ctx.restore();
}

function _vizPhiShotDrawCmd(ctx, cmd, map, scale, base) {
  if (!ctx || !cmd) return;
  const color = cmd.color || '#e53935';
  const width = Math.max(1, (Number(cmd.width) || 3) * scale);
  const a = map(Number(cmd.x1) || 0, Number(cmd.y1) || 0);
  const b = map(Number(cmd.x2) || 0, Number(cmd.y2) || 0);
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  if (cmd.tool === 'rect') {
    ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    return;
  }
  if (cmd.tool === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2,
      Math.max(0.5, Math.abs(b.x - a.x) / 2), Math.max(0.5, Math.abs(b.y - a.y) / 2), 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }
  if (cmd.tool === 'arrow') {
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const head = Math.max(8, 12 * scale);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - head * Math.cos(angle - Math.PI / 6), b.y - head * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - head * Math.cos(angle + Math.PI / 6), b.y - head * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
    return;
  }
  if (cmd.tool === 'pen') {
    const points = Array.isArray(cmd.points) ? cmd.points : [];
    if (points.length < 2) return;
    ctx.beginPath();
    const first = map(points[0].x, points[0].y);
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < points.length; i++) {
      const p = map(points[i].x, points[i].y);
      ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    return;
  }
  if (cmd.tool === 'text') {
    const p = map(Number(cmd.x) || 0, Number(cmd.y) || 0);
    const size = Math.max(10, (Number(cmd.size) || 16) * scale);
    ctx.font = '600 ' + size + 'px ' + _vizPhiShotFont();
    ctx.textBaseline = 'top';
    String(cmd.text || '').split('\n').forEach((line, i) => {
      ctx.fillText(line, p.x, p.y + i * size * 1.35);
    });
    return;
  }
  if (cmd.tool === 'mosaic') {
    if (!base) return;
    const x1 = Math.min(Number(cmd.x1) || 0, Number(cmd.x2) || 0);
    const y1 = Math.min(Number(cmd.y1) || 0, Number(cmd.y2) || 0);
    const iw = Math.abs((Number(cmd.x2) || 0) - (Number(cmd.x1) || 0));
    const ih = Math.abs((Number(cmd.y2) || 0) - (Number(cmd.y1) || 0));
    if (iw < 2 || ih < 2) return;
    if (!cmd._mosaic) {
      const cols = Math.max(1, Math.round(iw / 10));
      const rows = Math.max(1, Math.round(ih / 10));
      const tmp = document.createElement('canvas');
      tmp.width = cols;
      tmp.height = rows;
      const tctx = tmp.getContext('2d');
      if (!tctx) return;
      tctx.imageSmoothingEnabled = true;
      tctx.drawImage(base, x1, y1, iw, ih, 0, 0, cols, rows);
      cmd._mosaic = tmp;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(cmd._mosaic, Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    ctx.restore();
  }
}

function _vizPhiShotFlatten(s, maxEdge) {
  if (!s || !s.base || !s.sel) return null;
  const crop = vizPhiShotCropRect(s.imgRect, s.imgW, s.imgH, s.sel);
  if (!crop) return null;
  const cap = Math.max(1, Number(maxEdge) || VIZ_PHI_SHOT_EDIT_MAX_EDGE);
  const k = Math.min(1, cap / Math.max(crop.w, crop.h));
  const outW = Math.max(1, Math.round(crop.w * k));
  const outH = Math.max(1, Math.round(crop.h * k));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = (s.meta && s.meta.bgColor) || '#0b1220';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(s.base, crop.x, crop.y, crop.w, crop.h, 0, 0, outW, outH);
  const kx = outW / crop.w;
  const ky = outH / crop.h;
  const map = (x, y) => ({ x: (x - crop.x) * kx, y: (y - crop.y) * ky });
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, outW, outH);
  ctx.clip();
  s.strokes.forEach((cmd) => _vizPhiShotDrawCmd(ctx, cmd, map, (kx + ky) / 2, s.base));
  ctx.restore();
  return canvas;
}

function _vizPhiShotUndo(s) {
  if (!s) return;
  if (s.text) { _vizPhiShotTextCommit(s); return; }
  if (s.kind === 'long') { _vizPhiShotLongUndo(s); return; }
  if (!s.strokes.length) return;
  s.strokes.pop();
  _vizPhiShotRender(s);
  _vizPhiShotSyncTools(s);
}

function _vizPhiShotCmdValid(cmd) {
  if (!cmd) return false;
  if (cmd.tool === 'pen') return Array.isArray(cmd.points) && cmd.points.length >= 2;
  const w = Math.abs((Number(cmd.x2) || 0) - (Number(cmd.x1) || 0));
  const h = Math.abs((Number(cmd.y2) || 0) - (Number(cmd.y1) || 0));
  if (cmd.tool === 'arrow') return Math.hypot(w, h) >= 6;
  return w >= 3 && h >= 3;
}

function _vizPhiShotOnDown(s, ev) {
  if (!s || !s.root) return;
  if (ev.button != null && ev.button !== 0) return;
  if (_vizPhiShotClosest(ev.target, '.viz-shot-toolbar')
    || _vizPhiShotClosest(ev.target, '.viz-shot-text-input')
    || _vizPhiShotClosest(ev.target, '.viz-shot-handle')) return;
  if (s.kind !== 'long' && (s.refreshing || s.scrollTimer || (s.root && s.root.classList.contains('scrolling')))) {
    ev.preventDefault();
    _vizPhiShotToast(s, '正在刷新画面，请稍候');
    return;
  }
  ev.preventDefault();
  const pt = _vizPhiShotPoint(ev);
  if (s.text) _vizPhiShotTextCommit(s);
  const sel = s.sel;
  if (sel && _vizPhiShotInside(sel, pt)) {
    if (s.tool === 'move') {
      s.drag = {
        kind: 'move',
        startX: pt.x,
        startY: pt.y,
        origin: { x: sel.x, y: sel.y, w: sel.w, h: sel.h },
      };
      _vizPhiShotBindDrag(s);
      return;
    }
    if (s.tool === 'text') {
      _vizPhiShotTextStart(s, pt);
      return;
    }
    const img = _vizPhiShotToImage(s, pt.x, pt.y);
    // 线宽存图像坐标，但按当前显示比例折算：屏幕上恒约 3px，截图缩小后不会细成一条。
    const perScreen = s.imgRect.h > 0 ? s.imgH / s.imgRect.h : 1;
    const cmd = {
      tool: s.tool, x1: img.x, y1: img.y, x2: img.x, y2: img.y,
      color: s.color, width: Math.max(1, 3 * perScreen),
    };
    if (s.tool === 'pen') cmd.points = [{ x: img.x, y: img.y }];
    s.drag = { kind: 'draw', cmd };
    s.draft = cmd;
    _vizPhiShotRender(s);
    _vizPhiShotBindDrag(s);
    return;
  }
  s.sel = null;
  s.strokes = [];
  s.draft = null;
  s.selecting = true;
  s.drag = { kind: 'select', startX: pt.x, startY: pt.y };
  _vizPhiShotLayout(s);
  _vizPhiShotBindDrag(s);
}

function _vizPhiShotOnHandleDown(s, ev, handle) {
  if (!s || !s.sel) return;
  if (ev.button != null && ev.button !== 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  if (s.text) _vizPhiShotTextCommit(s);
  s.drag = {
    kind: 'resize',
    dir: String((handle.dataset && handle.dataset.dir) || 'se'),
    origin: { x: s.sel.x, y: s.sel.y, w: s.sel.w, h: s.sel.h },
  };
  _vizPhiShotBindDrag(s);
}

function _vizPhiShotScheduleFrame(s, mode) {
  if (!s) return;
  if (mode === 'layout') s._rafNeedLayout = true;
  else s._rafNeedRender = true;
  if (s._rafId) return;
  const run = () => {
    s._rafId = 0;
    const needLayout = !!s._rafNeedLayout;
    const needRender = !!s._rafNeedRender;
    s._rafNeedLayout = false;
    s._rafNeedRender = false;
    if (_vizPhiShotSession !== s || !s.root) return;
    if (needLayout) _vizPhiShotLayout(s);
    else if (needRender) _vizPhiShotRender(s);
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    s._rafId = window.requestAnimationFrame(run);
  } else {
    run();
  }
}

function _vizPhiShotCancelFrame(s) {
  if (!s || !s._rafId) return;
  try {
    if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(s._rafId);
    }
  } catch (e) { /* 忽略 */ }
  s._rafId = 0;
  s._rafNeedLayout = false;
  s._rafNeedRender = false;
}

function _vizPhiShotOnMove(s, ev) {
  const d = s && s.drag;
  if (!d) return;
  const pt = _vizPhiShotPoint(ev);
  if (d.kind === 'select') {
    s.sel = vizPhiShotClampRect(vizPhiShotRect(d.startX, d.startY, pt.x, pt.y), s.limit);
    _vizPhiShotScheduleFrame(s, 'layout');
    return;
  }
  if (d.kind === 'move') {
    const dx = pt.x - d.startX;
    const dy = pt.y - d.startY;
    const x = Math.max(s.limit.x, Math.min(d.origin.x + dx, s.limit.x + s.limit.w - d.origin.w));
    const y = Math.max(s.limit.y, Math.min(d.origin.y + dy, s.limit.y + s.limit.h - d.origin.h));
    s.sel = { x, y, w: d.origin.w, h: d.origin.h };
    _vizPhiShotScheduleFrame(s, 'layout');
    return;
  }
  if (d.kind === 'resize') {
    const r = d.origin;
    let x1 = r.x;
    let y1 = r.y;
    let x2 = r.x + r.w;
    let y2 = r.y + r.h;
    if (d.dir.indexOf('w') >= 0) x1 = Math.min(pt.x, x2 - VIZ_PHI_SHOT_MIN_SEL);
    if (d.dir.indexOf('e') >= 0) x2 = Math.max(pt.x, x1 + VIZ_PHI_SHOT_MIN_SEL);
    if (d.dir.indexOf('n') >= 0) y1 = Math.min(pt.y, y2 - VIZ_PHI_SHOT_MIN_SEL);
    if (d.dir.indexOf('s') >= 0) y2 = Math.max(pt.y, y1 + VIZ_PHI_SHOT_MIN_SEL);
    const clamped = vizPhiShotClampRect({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 }, s.limit);
    if (clamped && clamped.w >= VIZ_PHI_SHOT_MIN_SEL && clamped.h >= VIZ_PHI_SHOT_MIN_SEL) {
      s.sel = clamped;
      _vizPhiShotScheduleFrame(s, 'layout');
    }
    return;
  }
  if (d.kind === 'move' || d.kind === 'resize') {
    _vizPhiShotLayout(s);
    return;
  }
  if (d.kind === 'draw') {
    const img = _vizPhiShotToImage(s, pt.x, pt.y);
    const cmd = d.cmd;
    cmd.x2 = img.x;
    cmd.y2 = img.y;
    if (cmd.tool === 'pen') {
      const points = cmd.points;
      const last = points[points.length - 1];
      if (!last || Math.abs(last.x - img.x) + Math.abs(last.y - img.y) > 0.5) points.push(img);
    }
    s.draft = cmd;
    _vizPhiShotScheduleFrame(s, 'render');
  }
}

function _vizPhiShotOnUp(s) {
  const d = s && s.drag;
  if (!d) return;
  _vizPhiShotCancelFrame(s);
  _vizPhiShotUnbindDrag(s);
  s.drag = null;
  if (d.kind === 'select') {
    s.selecting = false;
    if (s.sel && s.sel.w >= VIZ_PHI_SHOT_MIN_SEL && s.sel.h >= VIZ_PHI_SHOT_MIN_SEL) {
      s.strokes = [];
      s.draft = null;
      s.tool = 'move';
      _vizPhiShotLayout(s);
    } else {
      s.sel = null;
      s.strokes = [];
      s.draft = null;
      _vizPhiShotLayout(s);
    }
    return;
  }
  if (d.kind === 'draw') {
    const cmd = d.cmd;
    s.draft = null;
    if (_vizPhiShotCmdValid(cmd)) {
      s.strokes.push(cmd);
      _vizPhiShotRender(s);
      _vizPhiShotSyncTools(s);
    } else {
      _vizPhiShotRender(s);
    }
  }
}

function _vizPhiShotBindDrag(s) {
  if (!s || !s.drag) return;
  _vizPhiShotUnbindDrag(s);
  const move = (ev) => _vizPhiShotOnMove(s, ev);
  const up = (ev) => {
    _vizPhiShotUnbindDrag(s);
    _vizPhiShotOnUp(s);
  };
  const cancel = () => {
    _vizPhiShotUnbindDrag(s);
    s.drag = null;
    s.draft = null;
    s.selecting = false;
    _vizPhiShotLayout(s);
  };
  s.drag.listeners = { move, up, cancel };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', up, { once: true });
  window.addEventListener('pointercancel', cancel, { once: true });
}

function _vizPhiShotUnbindDrag(s) {
  const d = s && s.drag;
  const listeners = d && d.listeners;
  if (!listeners) return;
  window.removeEventListener('pointermove', listeners.move);
  window.removeEventListener('pointerup', listeners.up);
  window.removeEventListener('pointercancel', listeners.cancel);
  d.listeners = null;
}

function _vizPhiShotOnToolbar(s, ev) {
  const target = ev.target && ev.target.closest ? ev.target.closest('button') : null;
  if (!target) return;
  ev.preventDefault();
  ev.stopPropagation();
  const tool = String((target.dataset && target.dataset.tool) || '');
  if (tool) {
    if (s.text) _vizPhiShotTextCommit(s);
    if (s.kind === 'long') {
      const next = (tool === 'crop' || VIZ_PHI_SHOT_TOOLS.indexOf(tool) >= 0) ? tool : 'move';
      if (s.tool === 'crop' && next !== 'crop') _vizPhiShotLongCropClear(s);
      s.tool = next;
      _vizPhiShotSyncTools(s);
      _vizPhiShotLongRender(s);
      return;
    }
    s.tool = VIZ_PHI_SHOT_TOOLS.indexOf(tool) >= 0 ? tool : 'move';
    _vizPhiShotSyncTools(s);
    _vizPhiShotRender(s);
    return;
  }
  const color = String((target.dataset && target.dataset.color) || '');
  if (color) {
    s.color = color;
    if (s.text) s.text.input.style.color = color;
    _vizPhiShotSyncTools(s);
    return;
  }
  const act = String((target.dataset && target.dataset.act) || '');
  if (act === 'undo') { _vizPhiShotUndo(s); return; }
  if (act === 'long') { _vizPhiLongStart(s); return; }
  if (s.kind === 'long') {
    if (act === 'copy') { _vizPhiShotLongCopy(s); return; }
    if (act === 'save') { _vizPhiShotLongSave(s); return; }
    if (act === 'done') { _vizPhiShotLongDone(s); return; }
    if (act === 'cancel') _vizPhiShotClose(true);
    return;
  }
  if (act === 'copy') { _vizPhiShotCopy(s); return; }
  if (act === 'save') { _vizPhiShotSave(s); return; }
  if (act === 'done') { _vizPhiShotDone(s); return; }
  if (act === 'cancel') _vizPhiShotClose(true);
}

function _vizPhiShotOnKey(s, ev) {
  if (!s || _vizPhiShotSession !== s) return;
  if (s.text && s.text.input === ev.target) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    _vizPhiShotClose(true);
    return;
  }
  if (ev.key === 'Enter' && s.kind !== 'long') {
    ev.preventDefault();
    _vizPhiShotDone(s);
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
    const key = String(ev.key || '').toLowerCase();
    if (key === 'c' && (s.kind === 'long' || s.sel)) {
      ev.preventDefault();
      if (s.kind === 'long') _vizPhiShotLongCopy(s);
      else _vizPhiShotCopy(s);
      return;
    }
    if (key === 'z') {
      ev.preventDefault();
      _vizPhiShotUndo(s);
    }
  }
}

function _vizPhiShotTextStart(s, pt) {
  if (!s || (!s.sel && s.kind !== 'long')) return;
  _vizPhiShotTextCommit(s);
  const input = document.createElement('textarea');
  input.className = 'viz-shot-text-input';
  input.rows = 1;
  input.spellcheck = false;
  input.style.left = Math.round(pt.x) + 'px';
  input.style.top = Math.round(pt.y) + 'px';
  input.style.color = s.color;
  s.root.appendChild(input);
  const img = _vizPhiShotToImage(s, pt.x, pt.y);
  const sy = s.imgRect.h > 0 ? s.imgH / s.imgRect.h : 1;
  const text = { input, x: pt.x, y: pt.y, imgX: img.x, imgY: img.y, size: 16 * sy };
  s.text = text;
  const grow = () => {
    input.style.height = '20px';
    input.style.height = Math.max(20, input.scrollHeight) + 'px';
    input.style.width = Math.max(96, Math.min(320, (input.scrollWidth || 0) + 12)) + 'px';
  };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      ev.preventDefault();
      _vizPhiShotTextCancel(s);
      return;
    }
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      _vizPhiShotTextCommit(s);
    }
  });
  input.addEventListener('blur', () => {
    if (s.text === text) _vizPhiShotTextCommit(s);
  });
  grow();
  window.setTimeout(() => { try { input.focus(); } catch (e) { /* 已关闭 */ } }, 0);
}

function _vizPhiShotTextCommit(s) {
  if (!s || !s.text) return;
  const text = s.text;
  s.text = null;
  const value = String(text.input.value || '');
  try { if (text.input.parentNode) text.input.parentNode.removeChild(text.input); } catch (e) { /* 已移除 */ }
  if (!value.trim() || (!s.sel && s.kind !== 'long')) return;
  const img = _vizPhiShotToImage(s, text.x, text.y);
  s.strokes.push({
    tool: 'text',
    x: (typeof text.imgX === 'number') ? text.imgX : img.x,
    y: (typeof text.imgY === 'number') ? text.imgY : img.y,
    text: value,
    color: s.color,
    size: Number(text.size) > 0 ? Number(text.size) : 16,
  });
  if (s.kind === 'long') {
    s.cropUndo = null;
    _vizPhiShotLongRender(s);
  } else {
    _vizPhiShotRender(s);
  }
  _vizPhiShotSyncTools(s);
}

function _vizPhiShotTextCancel(s) {
  if (!s || !s.text) return;
  const text = s.text;
  s.text = null;
  try { if (text.input.parentNode) text.input.parentNode.removeChild(text.input); } catch (e) { /* 已移除 */ }
}

function _vizPhiShotTriggerDownload(canvas, filename) {
  if (!canvas) return false;
  const name = filename || ('phymathia-shot-' + Date.now() + '.png');
  const click = (href) => {
    try {
      const a = document.createElement('a');
      a.href = href;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      if (a.parentNode) a.parentNode.removeChild(a);
      return true;
    } catch (e) { return false; }
  };
  try {
    if (typeof canvas.toBlob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      let queued = false;
      try {
        canvas.toBlob((blob) => {
          let url = '';
          if (blob) {
            try { url = URL.createObjectURL(blob); } catch (e) { url = ''; }
          }
          if (!url) {
            try { url = canvas.toDataURL('image/png'); } catch (e) { url = ''; }
          }
          if (!url) return;
          click(url);
          if (blob && url.indexOf('blob:') === 0) {
            try { setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* 已回收 */ } }, 2000); } catch (e) { /* 忽略 */ }
          }
        }, 'image/png');
        queued = true;
      } catch (e) { queued = false; }
      if (queued) return true;
    }
  } catch (e) { /* 落到 dataURL */ }
  try { return click(canvas.toDataURL('image/png')); } catch (e) { return false; }
}

// 高清 PNG 复制：能写剪贴板就写 PNG；不能写时明确提示并落到下载。
function _vizPhiShotCopyCanvas(canvas, prefix, toast) {
  if (!canvas) return;
  const notify = typeof toast === 'function' ? toast : () => {};
  const fallback = () => {
    if (_vizPhiShotTriggerDownload(canvas, (prefix || 'phymathia-shot') + '-' + Date.now() + '.png')) {
      notify('当前环境不能写剪贴板，已下载高清 PNG');
    } else {
      notify('复制失败');
    }
  };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard
      && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
      const blobPromise = new Promise((resolve, reject) => {
        try {
          if (typeof canvas.toBlob === 'function') {
            canvas.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error('encode')); }, 'image/png');
            return;
          }
          reject(new Error('no-blob'));
        } catch (e) { reject(e); }
      });
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })]).then(() => {
        notify('已复制高清 PNG，可粘贴到别处');
      }, fallback);
      return;
    }
  } catch (e) { /* 落到下载 */ }
  fallback();
}

function _vizPhiShotCopy(s) {
  if (!s || !s.sel) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotFlatten(s, VIZ_PHI_SHOT_EDIT_MAX_EDGE);
  if (!canvas) { _vizPhiShotToast(s, '截图生成失败，请重试'); return; }
  _vizPhiShotCopyCanvas(canvas, 'phymathia-shot', (msg) => _vizPhiShotToast(s, msg));
}

function _vizPhiShotSave(s) {
  if (!s || !s.sel) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotFlatten(s, VIZ_PHI_SHOT_EDIT_MAX_EDGE);
  if (!canvas) { _vizPhiShotToast(s, '截图生成失败，请重试'); return; }
  if (_vizPhiShotTriggerDownload(canvas, 'phymathia-shot-' + Date.now() + '.png')) {
    _vizPhiShotToast(s, '已保存高清 PNG');
  } else {
    _vizPhiShotToast(s, '保存失败，请重试');
  }
}

function _vizPhiShotDone(s) {
  if (!s || !s.sel) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotFlatten(s, VIZ_PHI_SHOT_EDIT_MAX_EDGE);
  if (!canvas) { _vizPhiShotToast(s, '截图生成失败，请重试'); return; }
  const edit = _vizPhiShotEncodeEdit(canvas);
  if (!edit) { _vizPhiShotToast(s, '截图编码失败，换个小一点的区域再试'); return; }
  const attach = _vizPhiShotAttachJpeg(canvas);
  if (!attach) { _vizPhiShotToast(s, '截图太大，换个小一点的区域再试'); return; }
  const st = s.st;
  const replaceIdx = s.replaceIdx;
  const source = s.source;
  _vizPhiShotClose(false);
  _vizPhiAddShot(st, {
    dataUrl: edit.dataUrl,
    attachDataUrl: attach,
    width: edit.width,
    height: edit.height,
    source,
    meta: s.meta || undefined,
  }, replaceIdx);
}

function _vizPhiShotClose(cancelled) {
  const s = _vizPhiShotSession;
  if (!s) return;
  _vizPhiShotCancelFrame(s);
  _vizPhiShotSession = null;
  try {
    if (s.image) {
      s.image.onload = null;
      s.image.onerror = null;
    }
  } catch (e) { /* 已释放 */ }
  if (s.text) {
    const text = s.text;
    s.text = null;
    try { if (text.input.parentNode) text.input.parentNode.removeChild(text.input); } catch (e) { /* 已移除 */ }
  }
  _vizPhiShotUnbindDrag(s);
  if (s.onResize) {
    try { window.removeEventListener('resize', s.onResize); } catch (e) { /* 已移除 */ }
    s.onResize = null;
  }
  if (s.toastTimer) {
    window.clearTimeout(s.toastTimer);
    s.toastTimer = 0;
  }
  if (s.scrollTimer) {
    window.clearTimeout(s.scrollTimer);
    s.scrollTimer = 0;
  }
  s.refreshToken = (s.refreshToken || 0) + 1;
  s.refreshing = false;
  if (s.onKey) {
    try { document.removeEventListener('keydown', s.onKey, true); } catch (e) { /* 已移除 */ }
    s.onKey = null;
  }
  try { if (s.root && s.root.parentNode) s.root.parentNode.removeChild(s.root); } catch (e) { /* 已移除 */ }
  s.root = null;
  if (cancelled && typeof s.onCancel === 'function') {
    try { s.onCancel(); } catch (e) { /* 单个回调失败不连带 */ }
  }
}


