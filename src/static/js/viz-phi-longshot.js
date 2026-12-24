// @ts-check
// 拆自 viz-phi.js（长截图滚动作业与长截图编辑器）
// ===== 长截图：滚动作业（2026-12-16） =====
// 选区在普通截图窗里定好后点「长截图」：桥内按步长滚动 → 每步抓一帧（后续帧
// 跳过 fixed/sticky）→ 按实际滚动位移在父页面拼接，最后打开可滚动长图编辑器。
function _vizPhiLongPreviewUrl(base) {
  if (!base) return '';
  const bw = Math.max(1, Number(base.width) || 1);
  const bh = Math.max(1, Number(base.height) || 1);
  const maxPix = 3000000;
  let k = Math.min(1, Math.sqrt(maxPix / (bw * bh)));
  if (base.tagName === 'CANVAS' || base.getContext) {
    // 捕获结果已在内存里，预览图不需要原分辨率；省内存也省编码时间。
    const maxW = 1000;
    k = Math.min(k, maxW / bw);
  }
  const w = Math.max(1, Math.round(bw * k));
  const h = Math.max(1, Math.round(bh * k));
  try {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (!g) return '';
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, w, h);
    g.drawImage(base, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.86);
  } catch (e) {
    return '';
  }
}

function _vizPhiLongCaptureIframe(L) {
  if (!L) return null;
  try {
    const ctx = _vizPhiResolveMount(L.mount);
    return (ctx && ctx.iframe) || (L.mount && L.mount.iframe) || L.iframe || null;
  } catch (e) { return L.iframe || null; }
}

function _vizPhiLongCaptureSyncBox(L) {
  if (!L) return;
  const iframe = _vizPhiLongCaptureIframe(L);
  let rect = null;
  try {
    if (iframe && iframe.getBoundingClientRect) rect = iframe.getBoundingClientRect();
  } catch (e) { rect = null; }
  const visible = !!(rect && rect.width > 0 && rect.height > 0);
  if (L.catcher) {
    if (visible) {
      _vizPhiShotBox(L.catcher, rect.left, rect.top, rect.width, rect.height);
      L.catcher.style.display = 'block';
    } else {
      _vizPhiShotBox(L.catcher, 0, 0, 0, 0);
      L.catcher.style.display = 'none';
    }
  }
  if (L.frame) {
    if (visible && L.cropCss && L.innerW && L.innerH) {
      const sx = rect.width / L.innerW;
      const sy = rect.height / L.innerH;
      _vizPhiShotBox(L.frame,
        rect.left + L.cropCss.x * sx,
        rect.top + L.cropCss.y * sy,
        L.cropCss.w * sx,
        L.cropCss.h * sy);
      L.frame.hidden = false;
    } else {
      L.frame.hidden = true;
    }
  }
  if (L.iframeRect) L.iframeRect = rect;
}

function _vizPhiLongCaptureToast(L, msg) {
  if (!L || !L.toast) return;
  L.toast.textContent = String(msg || '');
  L.toast.hidden = false;
  if (L.toastTimer) window.clearTimeout(L.toastTimer);
  L.toastTimer = window.setTimeout(() => {
    if (_vizPhiLongCapture === L && L.toast) L.toast.hidden = true;
  }, 1800);
}

function _vizPhiLongCaptureBuild(L) {
  const root = document.createElement('div');
  root.className = 'viz-shot-overlay viz-shot-long-capture';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '长截图');
  root.innerHTML = ''
    + '<div class="viz-shot-long-catcher"></div>'
    + '<div class="viz-shot-long-frame" hidden></div>'
    + '<div class="viz-shot-long-hud">'
    + '<div class="viz-shot-long-status">正在准备长截图…</div>'
    + '<div class="viz-shot-long-actions">'
    + '<button type="button" class="viz-shot-long-btn" data-long="auto" disabled>自动滚到底</button>'
    + '<button type="button" class="viz-shot-long-btn primary" data-long="finish" disabled>完成</button>'
    + '<button type="button" class="viz-shot-long-btn" data-long="cancel">取消</button>'
    + '</div>'
    + '<div class="viz-shot-long-tip">滚轮向下继续截取，滚到需要的位置后点「完成」</div>'
    + '</div>'
    + '<div class="viz-shot-toast" hidden></div>';
  document.body.appendChild(root);
  L.root = root;
  L.catcher = root.querySelector('.viz-shot-long-catcher');
  L.frame = root.querySelector('.viz-shot-long-frame');
  L.hud = root.querySelector('.viz-shot-long-hud');
  L.status = root.querySelector('.viz-shot-long-status');
  L.autoBtn = root.querySelector('[data-long="auto"]');
  L.finishBtn = root.querySelector('[data-long="finish"]');
  L.toast = root.querySelector('.viz-shot-toast');
  L.toastTimer = 0;
  L.wheelToastAt = 0;
  L.ready = false;
  L.wheelAccum = 0;
  L.autoScrolling = false;
  L.pumping = false;
  L.finishing = false;
  L.atBottom = false;
  L.capped = false;
  L.frameCount = 0;
  L.outH = 0;
  L.closed = false;
  _vizPhiLongCaptureSyncBox(L);
  L.onWheel = (ev) => {
    if (!L || L.closed) return;
    ev.preventDefault();
    if (L.finishing) return;
    if (!L.ready && L.frameCount === 0) return;
    if (L.atBottom || L.capped) {
      const now = Date.now();
      if (!L.wheelToastAt || now - L.wheelToastAt > 1500) {
        L.wheelToastAt = now;
        _vizPhiLongCaptureToast(L, L.atBottom ? '已滚到底，点「完成」生成长图' : '已达长图上限，点「完成」生成长图');
      }
      return;
    }
    const unit = ev.deltaMode === 1 ? 16
      : (ev.deltaMode === 2 ? Math.max(1, L.cropCss ? L.cropCss.h : 400) : 1);
    const dy = Number(ev.deltaY || 0) * unit;
    if (dy <= 0) {
      const now = Date.now();
      if (!L.wheelToastAt || now - L.wheelToastAt > 1500) {
        L.wheelToastAt = now;
        _vizPhiLongCaptureToast(L, '长截图只向下延伸，请向下滚动');
      }
      return;
    }
    if (L.autoScrolling) return;
    L.wheelAccum = Math.min((L.stepLimitCss || 300) * 2, (L.wheelAccum || 0) + dy);
    _vizPhiLongCapturePump(L).catch(() => {});
  };
  window.addEventListener('wheel', L.onWheel, { passive: false });
  L.onKey = (ev) => {
    if (!L || L.closed) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      _vizPhiLongCaptureClose(L, true);
    }
  };
  document.addEventListener('keydown', L.onKey, true);
  L.onResize = () => _vizPhiLongCaptureSyncBox(L);
  window.addEventListener('resize', L.onResize);
  root.addEventListener('click', (ev) => {
    const t = /** @type {any} */ (ev.target);
    const btn = t && t.closest ? t.closest('[data-long]') : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const act = String(btn.dataset.long || '');
    if (act === 'cancel') { _vizPhiLongCaptureClose(L, true); return; }
    if (act === 'finish') { _vizPhiLongCaptureFinish(L); return; }
    if (act === 'auto') { _vizPhiLongCaptureToggleAuto(L); return; }
  });
  root.addEventListener('contextmenu', (ev) => {
    const t = /** @type {any} */ (ev.target);
    if (t && t.closest && t.closest('.viz-shot-long-hud')) return;
    ev.preventDefault();
  });
}

function _vizPhiLongCaptureEnable(L, on) {
  if (!L || L.closed) return;
  L.ready = !!on;
  if (L.autoBtn) {
    L.autoBtn.disabled = !on || L.maxScrollDeltaCss <= 0 || !!L.finishing;
  }
  if (L.finishBtn) {
    L.finishBtn.disabled = !on || !L.frameCount || !!L.finishing;
  }
}

function _vizPhiLongCaptureUpdateHud(L) {
  if (!L || L.closed || !L.status) return;
  const parts = [];
  if (L.frameCount) parts.push('已截取 ' + L.outH + ' px · ' + L.frameCount + ' 帧');
  else parts.push('正在截取第一屏…');
  if (L.atBottom) parts.push('已到底');
  else if (L.capped || (L.maxOutH && L.outH >= L.maxOutH - 0.5)) parts.push('已到长图上限');
  else if (L.scaleY && L.cropCss && L.maxScrollDeltaCss > 0) {
    const tail = Math.max(L.cropCss.h, (Number(L.viewBottom) || 0) - L.cropCss.y);
    const total = Math.min(L.maxOutH || 999999, Math.round((L.maxScrollDeltaCss + tail) * L.scaleY));
    if (total > L.outH) parts.push('约 ' + total + ' px');
  }
  if (L.autoScrolling) parts.push('自动滚动中…');
  L.status.textContent = parts.join(' · ');
  if (L.autoBtn) {
    if (L.autoScrolling) {
      L.autoBtn.textContent = '停止滚动';
      L.autoBtn.classList.add('stopping');
      L.autoBtn.disabled = !!L.finishing;
    } else {
      L.autoBtn.textContent = '自动滚到底';
      L.autoBtn.classList.remove('stopping');
      L.autoBtn.disabled = !L.ready || L.maxScrollDeltaCss <= 0 || L.atBottom || L.capped || !!L.finishing;
    }
  }
  if (L.finishBtn) L.finishBtn.disabled = !L.ready || !L.frameCount || !!L.finishing;
}

function _vizPhiLongCaptureMaxTarget(L) {
  if (!L || !L.outCanvas || !L.outHFrame) return L ? L.currentDeltaCss : 0;
  const overlapPx = Math.max(4, Math.round(L.outHFrame * 0.12));
  const byOverlap = (L.outH - overlapPx) / L.scaleY;
  const byHeight = (L.maxOutH - L.outHFrame) / L.scaleY;
  return Math.max(L.currentDeltaCss, Math.min(L.maxScrollDeltaCss, byOverlap, byHeight));
}

async function _vizPhiLongCaptureFrame(L, opts) {
  if (!L || L.closed) throw new Error('已取消');
  const deltaCss = Math.max(0, Number(opts && opts.deltaCss) || 0);
  const res = await _vizPhiReqBridgeIframe(L.iframe, {
    op: 'shot',
    scale: L.scaleRequest,
    skipFixed: L.frameCount > 0,
    point: { x: L.point.x, y: L.point.y },
  }, 30000);
  if (!L || L.closed) return;
  const raw = res && res.shot;
  if (!raw || !_vizPhiShotDataOk(raw.dataUrl, VIZ_PHI_SHOT_RAW_MAX)) throw new Error('截图数据无效');
  const meta = raw.meta || {};
  const innerW = Math.max(1, Number(meta.innerW) || L.innerW);
  const innerH = Math.max(1, Number(meta.innerH) || L.innerH);
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('截图解码失败'));
    im.src = raw.dataUrl;
  });
  if (!L || L.closed) return;
  if (L.frameCount === 0) {
    const shotW = Math.max(1, Number(raw.width) || img.naturalWidth || 1);
    const shotH = Math.max(1, Number(raw.height) || img.naturalHeight || 1);
    const sx = Math.max(0.01, shotW / innerW);
    const sy = Math.max(0.01, shotH / innerH);
    L.outW = Math.max(1, Math.round(L.cropCss.w * sx));
    L.outHFrame = Math.max(1, Math.round(L.cropCss.h * sy));
    L.scaleY = L.outHFrame / L.cropCss.h;
    L.maxOutH = Math.min(VIZ_PHI_SHOT_LONG_MAX_H,
      Math.max(1, Math.floor(VIZ_PHI_SHOT_LONG_MAX_PIXELS / L.outW)));
    if (L.outHFrame > L.maxOutH) throw new Error('选区过高，超出长图尺寸上限');
    L.outCanvas = document.createElement('canvas');
    L.outCanvas.width = L.outW;
    L.outCanvas.height = L.outHFrame;
    L.accH = L.outHFrame;
    L.outH = 0;
  }
  const deltaPx = Math.max(0, Math.round(deltaCss * L.scaleY));
  const step = vizPhiShotStitchStep(L.outH, deltaPx, L.outHFrame);
  if (step.gap) throw new Error('两次截图之间漏了内容，请重新长截图');
  L.currentDeltaCss = Math.max(0, deltaCss);
  if (step.rows <= 0) { img.src = ''; return; }
  const rows = Math.max(1, step.rows);
  const shotW = Math.max(1, Number(raw.width) || img.naturalWidth || 1);
  const shotH = Math.max(1, Number(raw.height) || img.naturalHeight || 1);
  const srcScaleX = shotW / innerW;
  const srcScaleY = shotH / innerH;
  const baseSrcX = L.cropCss.x * srcScaleX;
  const baseSrcY = L.cropCss.y * srcScaleY;
  const srcW = Math.max(1, L.cropCss.w * srcScaleX);
  const srcH = Math.max(1, L.cropCss.h * srcScaleY);
  const newBottom = L.outH + rows;
  if (newBottom > L.maxOutH) {
    img.src = '';
    L.capped = true;
    return;
  }
  // 滚到页面/容器底部时，选区下沿到可视区底部还可能有内容（浏览器无法再滚）；
  // 这不是重叠帧，而应作为最后一截补齐，避免“自动滚到底”漏掉页面尾部。
  let extraRows = 0;
  if (opts && opts.extendBottom && !L.bottomExtended) {
    L.bottomExtended = true;
    const viewBottom = Number(L.viewBottom) || 0;
    const cropBottom = L.cropCss.y + L.cropCss.h;
    const extraCss = Math.max(0, viewBottom - cropBottom);
    const wantRows = Math.round(extraCss * L.scaleY);
    if (wantRows > 0) {
      extraRows = Math.min(wantRows, Math.max(0, L.maxOutH - newBottom));
      if (extraRows < wantRows) L.capped = true;
      var extraSrcY = baseSrcY + srcH;
      var extraSrcH = Math.max(0, Math.min(shotH - extraSrcY, (extraRows / L.scaleY) * srcScaleY));
      if (extraSrcH <= 0) extraRows = 0;
    }
  }
  const totalBottom = newBottom + extraRows;
  if (totalBottom > L.outCanvas.height) {
    const next = document.createElement('canvas');
    next.width = L.outW;
    next.height = Math.min(L.maxOutH, Math.max(totalBottom, Math.min(L.maxOutH, Math.max(L.accH * 2, totalBottom))));
    const ng = next.getContext('2d');
    if (!ng) throw new Error('无法创建长图画布');
    ng.fillStyle = '#ffffff';
    ng.fillRect(0, 0, next.width, next.height);
    ng.drawImage(L.outCanvas, 0, 0);
    L.outCanvas = next;
    L.accH = next.height;
  }
  const g = L.outCanvas.getContext('2d');
  if (!g) throw new Error('无法创建长图画布');
  const rowStart = L.outHFrame - rows;
  const sliceSrcY = baseSrcY + (rowStart / L.outHFrame) * srcH;
  const sliceH = (rows / L.outHFrame) * srcH;
  g.fillStyle = '#ffffff';
  g.fillRect(0, L.outH, L.outW, rows);
  g.drawImage(img, baseSrcX, sliceSrcY, srcW, sliceH, 0, L.outH, L.outW, rows);
  if (extraRows > 0) {
    g.fillRect(0, newBottom, L.outW, extraRows);
    g.drawImage(img, baseSrcX, extraSrcY, srcW, extraSrcH, 0, newBottom, L.outW, extraRows);
  }
  L.outH = totalBottom;
  L.frameCount++;
  try { img.src = ''; } catch (e) { /* 释放 */ }
  if (L.outH >= L.maxOutH - 0.5) L.capped = true;
}

async function _vizPhiLongCapturePump(L, force) {
  if (!L || L.closed || L.pumping || L.finishing) return;
  if (!L.ready && L.frameCount === 0) return;
  L.pumping = true;
  try {
    while (L === _vizPhiLongCapture && !L.closed && !L.finishing) {
      if (!L.frameCount) break;
      let advance = 0;
      if (L.autoScrolling) advance = L.stepLimitCss;
      else {
        if (!force && L.wheelAccum < 12) break;
        advance = Math.min(L.stepLimitCss, L.wheelAccum);
        if (advance <= 0) break;
      }
      const maxT = _vizPhiLongCaptureMaxTarget(L);
      const target = Math.min(L.maxScrollDeltaCss, maxT, L.currentDeltaCss + advance);
      if (target <= L.currentDeltaCss + 0.25) {
        L.autoScrolling = false;
        L.wheelAccum = 0;
        if (L.currentDeltaCss >= L.maxScrollDeltaCss - 0.5) L.atBottom = true;
        else L.capped = true;
        break;
      }
      if (!L.autoScrolling) {
        L.wheelAccum = Math.max(0, L.wheelAccum - (target - L.currentDeltaCss));
      } else {
        L.wheelAccum = 0;
      }
      const res = await _vizPhiReqBridgeIframe(L.iframe, {
        op: 'scroll-to',
        targetId: L.scrollTargetId || undefined,
        point: { x: L.point.x, y: L.point.y },
        y: L.startScrollY + target,
      }, 15000);
      if (!L || L.closed || L.finishing) break;
      const sc = res && res.info && res.info.scroll;
      if (sc) {
        if (sc.targetId && !L.scrollTargetId) L.scrollTargetId = String(sc.targetId);
        if (typeof sc.scrollY === 'number') {
          const maxY = Math.max(L.maxScrollY, Number(sc.maxScrollY) || 0);
          L.maxScrollY = maxY;
          L.maxScrollDeltaCss = Math.max(0, maxY - L.startScrollY);
        }
      }
      const actualScrollY = sc && typeof sc.scrollY === 'number'
        ? Number(sc.scrollY) : (L.startScrollY + target);
      const actualDelta = Math.max(0, actualScrollY - L.startScrollY);
      if (actualDelta <= L.currentDeltaCss + 0.25) {
        L.autoScrolling = false;
        L.wheelAccum = 0;
        if (actualScrollY >= L.maxScrollY - 0.5 || target >= L.maxScrollDeltaCss - 0.5) L.atBottom = true;
        else L.capped = true;
        break;
      }
      const reachedBottom = actualScrollY >= L.maxScrollY - 0.5;
      await _vizPhiLongCaptureFrame(L, { deltaCss: actualDelta, extendBottom: reachedBottom });
      if (!L || L.closed || L.finishing) break;
      if (reachedBottom) {
        L.atBottom = true;
        L.autoScrolling = false;
      }
      if (L.outH >= L.maxOutH - 0.5) {
        L.capped = true;
        L.autoScrolling = false;
      }
      _vizPhiLongCaptureUpdateHud(L);
      if (L.atBottom || L.capped) {
        L.wheelAccum = 0;
        break;
      }
      force = false;
      if (!L.autoScrolling && L.wheelAccum < 12) break;
    }
  } catch (err) {
    if (L === _vizPhiLongCapture && !L.closed) {
      const st = L.st;
      const msg = String((err && err.message) || err || '长截图失败');
      _vizPhiLongCaptureClose(L, false);
      _vizPhiAssistantNotice(st, '长截图失败：' + vizPhiClamp(msg, 120), 'error');
      if (typeof showToast === 'function') showToast('长截图失败');
    }
  } finally {
    L.pumping = false;
    if (L === _vizPhiLongCapture && !L.closed) {
      if (L.frameCount && !L.finishing) L.ready = true;
      _vizPhiLongCaptureUpdateHud(L);
      if (!L.finishing && !L.autoScrolling && L.wheelAccum > 0
        && !L.atBottom && !L.capped && !L.wheelTimer) {
        L.wheelTimer = window.setTimeout(() => {
          if (!L || L.closed) return;
          L.wheelTimer = 0;
          if (L !== _vizPhiLongCapture || L.pumping || L.finishing) return;
          if (L.wheelAccum > 0 && !L.atBottom && !L.capped) {
            _vizPhiLongCapturePump(L, true).catch(() => {});
          }
        }, 180);
      }
    }
  }
}

async function _vizPhiLongCaptureBoot(L) {
  const ctx = _vizPhiResolveMount(L.mount);
  const iframe = (ctx && ctx.iframe) || (L.mount && L.mount.iframe) || null;
  if (!iframe) throw new Error('可视化还没加载好');
  L.iframe = iframe;
  let rect = null;
  try { rect = iframe.getBoundingClientRect ? iframe.getBoundingClientRect() : null; } catch (e) { rect = null; }
  const wPx = Math.max(1, (rect && rect.width) || iframe.clientWidth || 1);
  const hPx = Math.max(1, (rect && rect.height) || iframe.clientHeight || 1);
  const cx = L.cropNorm.x + L.cropNorm.w / 2;
  const cy = L.cropNorm.y + L.cropNorm.h / 2;
  const res = await _vizPhiReqBridgeIframe(iframe, {
    op: 'scroll-info',
    point: { x: cx * wPx, y: cy * hPx },
  }, 15000);
  if (!L || L.closed) return;
  const info = res && res.info;
  if (!info || !info.scroll) throw new Error('拿不到页面滚动信息');
  const innerW = Math.max(1, Number(info.innerW) || 1);
  const innerH = Math.max(1, Number(info.innerH) || 1);
  const sc = info.scroll;
  const docRect = { x: 0, y: 0, w: innerW, h: innerH };
  let viewRect = docRect;
  if (sc.kind !== 'document') {
    const r = sc.rect || { x: 0, y: 0, w: innerW, h: innerH };
    const vr = {
      x: Number(r.x) || 0,
      y: Number(r.y) || 0,
      w: Math.max(1, Math.min(Number(r.w) || innerW, Number(sc.clientW) || innerW)),
      h: Math.max(1, Math.min(Number(r.h) || innerH, Number(sc.clientH) || innerH)),
    };
    viewRect = vizPhiShotClampRect(vr, docRect) || docRect;
  }
  const rawCrop = {
    x: L.cropNorm.x * innerW,
    y: L.cropNorm.y * innerH,
    w: L.cropNorm.w * innerW,
    h: L.cropNorm.h * innerH,
  };
  const crop = vizPhiShotClampRect(rawCrop, viewRect);
  if (!crop || crop.w < 8 || crop.h < 8) {
    throw new Error('选区不在可滚动区域内，请重新框选');
  }
  L.innerW = innerW;
  L.innerH = innerH;
  L.dpr = Math.max(1, Number(info.dpr) || 1);
  L.cropCss = crop;
  L.viewRect = viewRect;
  L.viewBottom = sc.kind === 'document' ? innerH : (viewRect.y + viewRect.h);
  L.scroll = sc;
  L.scrollTargetId = String(sc.targetId || '');
  L.startScrollY = Number(sc.scrollY) || 0;
  L.maxScrollY = Math.max(L.startScrollY, Number(sc.maxScrollY) || 0);
  L.maxScrollDeltaCss = Math.max(0, L.maxScrollY - L.startScrollY);
  L.currentDeltaCss = 0;
  L.point = { x: crop.x + crop.w / 2, y: crop.y + crop.h / 2 };
  L.scaleRequest = Math.min(2, Math.max(1, L.dpr));
  L.stepLimitCss = Math.max(16, crop.h * 0.78);
  L.overlapCss = Math.max(8, crop.h - L.stepLimitCss);
  L.autoScrolling = false;
  L.pumping = false;
  L.finishing = false;
  L.atBottom = false;
  L.capped = false;
  L.wheelAccum = 0;
  L.frameCount = 0;
  L.outH = 0;
  L.ready = false;
  _vizPhiLongCaptureSyncBox(L);
  if (L.status) L.status.textContent = '正在截取第一屏…';
  _vizPhiLongCaptureEnable(L, false);
  await _vizPhiLongCaptureFrame(L, { deltaCss: 0 });
  if (!L || L.closed) return;
  if (L.maxScrollDeltaCss <= 0) L.atBottom = true;
  _vizPhiLongCaptureEnable(L, true);
  _vizPhiLongCaptureUpdateHud(L);
}

function _vizPhiLongStart(s) {
  if (!s || !s.sel || s.kind === 'long') return;
  const crop = vizPhiShotCropRect(s.imgRect, s.imgW, s.imgH, s.sel);
  if (!crop || crop.w < 4 || crop.h < 4) {
    _vizPhiShotToast(s, '选区太小，无法生成长截图');
    return;
  }
  const norm = {
    x: crop.x / Math.max(1, s.imgW),
    y: crop.y / Math.max(1, s.imgH),
    w: crop.w / Math.max(1, s.imgW),
    h: crop.h / Math.max(1, s.imgH),
  };
  const mount = s.mount;
  const st = s.st;
  const source = s.source;
  const replaceIdx = s.replaceIdx;
  if (_vizPhiLongCapture) _vizPhiLongCaptureClose(_vizPhiLongCapture, false);
  _vizPhiShotClose(false);
  const L = {
    kind: 'capture',
    mount: mount,
    st: st,
    source: source,
    replaceIdx: replaceIdx,
    cropNorm: norm,
    iframe: null,
    root: null,
    ready: false,
    frameCount: 0,
    outH: 0,
    currentDeltaCss: 0,
  };
  _vizPhiLongCapture = L;
  _vizPhiLongCaptureBuild(L);
  _vizPhiLongCaptureBoot(L).catch((err) => {
    if (_vizPhiLongCapture !== L) return;
    const msg = String((err && err.message) || err || '长截图失败');
    _vizPhiLongCaptureClose(L, false);
    _vizPhiAssistantNotice(st, '长截图失败：' + vizPhiClamp(msg, 120), 'error');
    if (typeof showToast === 'function') showToast('长截图失败');
  });
}

function _vizPhiLongCaptureToggleAuto(L) {
  if (!L || L.closed || L.finishing) return;
  if (L.autoScrolling) {
    L.autoScrolling = false;
    L.wheelAccum = 0;
    _vizPhiLongCaptureUpdateHud(L);
    return;
  }
  if (L.maxScrollDeltaCss <= 0) {
    _vizPhiLongCaptureToast(L, '当前页面没有更多可滚动内容');
    return;
  }
  if (L.atBottom || L.capped) {
    _vizPhiLongCaptureToast(L, L.atBottom ? '已滚到底，点「完成」生成长图' : '已达长图上限，点「完成」生成长图');
    return;
  }
  L.autoScrolling = true;
  L.wheelAccum = 0;
  _vizPhiLongCaptureUpdateHud(L);
  _vizPhiLongCapturePump(L).catch(() => {});
}

function _vizPhiLongCaptureFinish(L) {
  if (!L || L.closed || L.finishing) return;
  if (!L.frameCount || !L.outCanvas) {
    _vizPhiLongCaptureToast(L, '还没有截到画面，请稍候');
    return;
  }
  L.finishing = true;
  L.autoScrolling = false;
  L.wheelAccum = 0;
  _vizPhiLongCaptureUpdateHud(L);
  const wait = () => {
    if (L !== _vizPhiLongCapture || L.closed) return;
    if (L.pumping) { window.setTimeout(wait, 60); return; }
    const canvas = document.createElement('canvas');
    canvas.width = L.outW;
    canvas.height = Math.max(1, L.outH);
    const g = canvas.getContext('2d');
    if (!g) {
      const st = L.st;
      _vizPhiLongCaptureClose(L, false);
      _vizPhiAssistantNotice(st, '长截图失败：无法创建长图画布', 'error');
      return;
    }
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(L.outCanvas, 0, 0, L.outW, L.outH, 0, 0, canvas.width, canvas.height);
    const mount = L.mount;
    const source = L.source;
    const replaceIdx = L.replaceIdx;
    _vizPhiLongCaptureClose(L, false);
    _vizPhiShotOpenLong(mount, {
      base: canvas,
      width: canvas.width,
      height: canvas.height,
      source: source,
      previewSrc: _vizPhiLongPreviewUrl(canvas),
    }, replaceIdx);
  };
  wait();
}

function _vizPhiLongCaptureClose(L, cancelled) {
  const s = L || _vizPhiLongCapture;
  if (!s) return;
  if (_vizPhiLongCapture === s) _vizPhiLongCapture = null;
  if (s.closed) return;
  s.closed = true;
  s.autoScrolling = false;
  if (s.wheelTimer) {
    window.clearTimeout(s.wheelTimer);
    s.wheelTimer = 0;
  }
  if (s.toastTimer) {
    window.clearTimeout(s.toastTimer);
    s.toastTimer = 0;
  }
  if (s.onWheel) {
    try { window.removeEventListener('wheel', s.onWheel); } catch (e) { /* 已移除 */ }
    s.onWheel = null;
  }
  if (s.onKey) {
    try { document.removeEventListener('keydown', s.onKey, true); } catch (e) { /* 已移除 */ }
    s.onKey = null;
  }
  if (s.onResize) {
    try { window.removeEventListener('resize', s.onResize); } catch (e) { /* 已移除 */ }
    s.onResize = null;
  }
  if (s.root && s.root.parentNode) {
    try { s.root.parentNode.removeChild(s.root); } catch (e) { /* 已移除 */ }
  }
  s.root = null;
  if (!s.restoredScroll && s.iframe && s.startScrollY != null && s.point) {
    s.restoredScroll = true;
    try {
      _vizPhiReqBridgeIframe(s.iframe, {
        op: 'scroll-to',
        targetId: s.scrollTargetId || undefined,
        point: s.point,
        y: s.startScrollY,
      }, 4000).catch(() => {});
    } catch (e) { /* 忽略 */ }
  }
}


// ===== 长截图编辑器（2026-12-16） =====
// 独立可滚动长图编辑窗：滚轮/拖动浏览整张长图，支持框选裁剪、画框/箭头/文字标注，
// 复制/保存高清 PNG，完成后拆成有序分段随消息发送。
function _vizPhiShotLongFlatten(s) {
  if (!s || !s.base) return null;
  const W = Math.max(1, Math.round(s.imgW));
  const H = Math.max(1, Math.round(s.imgH));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  try { ctx.drawImage(s.base, 0, 0, W, H); } catch (e) { return null; }
  const map = (x, y) => ({ x: Number(x) || 0, y: Number(y) || 0 });
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.clip();
  s.strokes.forEach((cmd) => _vizPhiShotDrawCmd(ctx, cmd, map, 1, s.base));
  ctx.restore();
  return canvas;
}

function _vizPhiShotLongCopy(s) {
  if (!s || !s.base) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotLongFlatten(s);
  if (!canvas) { _vizPhiShotToast(s, '长截图生成失败，请重试'); return; }
  _vizPhiShotCopyCanvas(canvas, 'phymathia-long-shot', (msg) => _vizPhiShotToast(s, msg));
}

function _vizPhiShotLongSave(s) {
  if (!s || !s.base) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotLongFlatten(s);
  if (!canvas) { _vizPhiShotToast(s, '长截图生成失败，请重试'); return; }
  if (_vizPhiShotTriggerDownload(canvas, 'phymathia-long-shot-' + Date.now() + '.png')) {
    _vizPhiShotToast(s, '已保存高清长图 PNG');
  } else {
    _vizPhiShotToast(s, '保存失败，请重试');
  }
}

function _vizPhiShotLongDone(s) {
  if (!s || !s.base) return;
  if (s.text) _vizPhiShotTextCommit(s);
  const canvas = _vizPhiShotLongFlatten(s);
  if (!canvas) { _vizPhiShotToast(s, '长截图生成失败，请重试'); return; }
  const edit = _vizPhiShotEncodeEdit(canvas);
  if (!edit) { _vizPhiShotToast(s, '长截图编码失败，请裁剪小一点再试'); return; }
  const segs = _vizPhiShotLongSegments(canvas);
  if (!segs || !segs.length) { _vizPhiShotToast(s, '长截图分段失败，请裁剪小一点再试'); return; }
  const st = s.st;
  const replaceIdx = s.replaceIdx;
  const source = s.source;
  _vizPhiShotClose(false);
  const added = _vizPhiAddShot(st, {
    dataUrl: edit.dataUrl,
    width: edit.width,
    height: edit.height,
    source,
    long: true,
    segmentCount: segs.length,
    segments: segs,
  }, replaceIdx);
  if (!added) {
    _vizPhiAssistantNotice(st, '长截图添加失败，请重试。', 'notice');
    return;
  }
  const problem = vizPhiShotPayloadProblem(st.attachments);
  if (problem) {
    _vizPhiAssistantNotice(st, problem, 'error');
    if (typeof showToast === 'function') {
      showToast('长截图已添加（' + segs.length + ' 段），但超过单次 ' + VIZ_PHI_SHOT_MAX_IMAGES + ' 张上限');
    }
  } else if (typeof showToast === 'function') {
    showToast('已添加长截图（' + segs.length + ' 段）');
  }
}

function _vizPhiShotLongSyncRect(s) {
  if (!s || !s.canvas) return s && s.imgRect ? s.imgRect : null;
  let r = null;
  try { r = s.canvas.getBoundingClientRect(); } catch (e) { r = null; }
  if (!r || !r.width || !r.height) return s.imgRect;
  s.imgRect = { x: r.left, y: r.top, w: r.width, h: r.height };
  return s.imgRect;
}

function _vizPhiShotLongClientToImage(s, ev) {
  if (!s) return null;
  _vizPhiShotLongSyncRect(s);
  const r = s.imgRect;
  if (!r || r.w <= 0 || r.h <= 0) return null;
  const pt = _vizPhiShotPoint(ev);
  const x = (pt.x - r.x) / r.w * s.imgW;
  const y = (pt.y - r.y) / r.h * s.imgH;
  return {
    x: Math.max(0, Math.min(s.imgW, x)),
    y: Math.max(0, Math.min(s.imgH, y)),
  };
}

function _vizPhiShotLongLayout(s, keepRatio) {
  if (!s || _vizPhiShotSession !== s || !s.root || !s.scrollEl || !s.stage || !s.canvas) return;
  const oldH = s.scrollEl.scrollHeight || 1;
  const ratio = s.scrollEl.scrollTop / Math.max(1, oldH - (s.scrollEl.clientHeight || 0));
  const vw = Math.max(1, (typeof window !== 'undefined' && window.innerWidth) || 1);
  const availW = Math.max(160, vw - 40);
  let dw = Math.min(s.imgW, availW);
  dw = Math.max(1, Math.round(dw));
  let dh = Math.max(1, Math.round(s.imgH * (dw / s.imgW)));
  s.displayW = dw;
  s.displayH = dh;
  s.stage.style.width = dw + 'px';
  s.stage.style.height = dh + 'px';
  s.canvas.style.width = dw + 'px';
  s.canvas.style.height = dh + 'px';
  let k = Math.max(1, Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1));
  const maxPix = 8000000;
  if (dw * dh * k * k > maxPix) k = Math.sqrt(maxPix / (dw * dh));
  if (dh * k > 16000) k = 16000 / dh;
  if (dw * k > 16000) k = 16000 / dw;
  k = Math.max(0.15, k);
  const bw = Math.max(1, Math.round(dw * k));
  const bh = Math.max(1, Math.round(dh * k));
  if (s.canvas.width !== bw) s.canvas.width = bw;
  if (s.canvas.height !== bh) s.canvas.height = bh;
  s.renderScale = k;
  s.imgRect = { x: 0, y: 0, w: dw, h: dh };
  if (keepRatio) {
    try {
      const maxScroll = Math.max(0, s.scrollEl.scrollHeight - s.scrollEl.clientHeight);
      s.scrollEl.scrollTop = Math.round(ratio * maxScroll);
    } catch (e) { /* 忽略 */ }
  }
  _vizPhiShotLongRender(s);
}

function _vizPhiShotLongRender(s) {
  if (!s || !s.canvas || !s.base) return;
  const ctx = s.canvas.getContext('2d');
  if (!ctx) return;
  const k = s.renderScale || 1;
  const dw = s.displayW;
  const dh = s.displayH;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, dw, dh);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dw, dh);
  ctx.imageSmoothingEnabled = true;
  try { ctx.drawImage(s.base, 0, 0, s.imgW, s.imgH, 0, 0, dw, dh); } catch (e) { /* 保持空白 */ }
  const sx = s.imgW > 0 ? dw / s.imgW : 1;
  const sy = s.imgH > 0 ? dh / s.imgH : 1;
  const map = (x, y) => ({ x: (Number(x) || 0) * sx, y: (Number(y) || 0) * sy });
  const scale = (sx + sy) / 2;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, dw, dh);
  ctx.clip();
  s.strokes.forEach((cmd) => _vizPhiShotDrawCmd(ctx, cmd, map, scale, s.base));
  if (s.draft) _vizPhiShotDrawCmd(ctx, s.draft, map, scale, s.base);
  ctx.restore();
  if (s.cropDraft) {
    const r = s.cropDraft;
    const x = Math.max(0, r.x * sx);
    const y = Math.max(0, r.y * sy);
    const w = Math.max(0, Math.min(dw - x, r.w * sx));
    const h = Math.max(0, Math.min(dh - y, r.h * sy));
    ctx.save();
    ctx.fillStyle = 'rgba(2, 6, 23, 0.5)';
    ctx.fillRect(0, 0, dw, y);
    ctx.fillRect(0, y + h, dw, Math.max(0, dh - y - h));
    ctx.fillRect(0, y, x, h);
    ctx.fillRect(x + w, y, Math.max(0, dw - x - w), h);
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.strokeRect(x + 0.75, y + 0.75, Math.max(0, w - 1.5), Math.max(0, h - 1.5));
    ctx.restore();
  }
}

function _vizPhiShotLongCropClear(s) {
  if (!s) return;
  if (s.drag && s.drag.kind === 'crop') {
    _vizPhiShotUnbindDrag(s);
    s.drag = null;
  }
  s.cropDraft = null;
  if (s.canvas) s.canvas.style.cursor = '';
  if (_vizPhiShotSession === s) _vizPhiShotLongRender(s);
}

function _vizPhiShotLongUndo(s) {
  if (!s) return;
  if (s.cropUndo) {
    const u = s.cropUndo;
    s.cropUndo = null;
    s.base = u.base;
    s.imgW = u.imgW;
    s.imgH = u.imgH;
    s.strokes = u.strokes;
    s.cropDraft = null;
    s.draft = null;
    _vizPhiShotLongLayout(s, true);
    _vizPhiShotSyncTools(s);
    _vizPhiShotToast(s, '已撤销裁剪');
    return;
  }
  if (!s.strokes.length) return;
  s.strokes.pop();
  _vizPhiShotLongRender(s);
  _vizPhiShotSyncTools(s);
}

function _vizPhiShotLongApplyCrop(s, rect) {
  if (!s || !s.base || !rect) return;
  const x = Math.max(0, Math.min(s.imgW - 1, Math.round(rect.x)));
  const y = Math.max(0, Math.min(s.imgH - 1, Math.round(rect.y)));
  const w = Math.max(1, Math.min(s.imgW - x, Math.round(rect.w)));
  const h = Math.max(1, Math.min(s.imgH - y, Math.round(rect.h)));
  if (w < 8 || h < 8) {
    s.cropDraft = null;
    _vizPhiShotLongRender(s);
    _vizPhiShotToast(s, '裁剪区域太小，请拖大一点');
    return;
  }
  if (w >= s.imgW - 1 && h >= s.imgH - 1) {
    s.cropDraft = null;
    _vizPhiShotLongRender(s);
    _vizPhiShotToast(s, '裁剪区域就是整张图，未改动');
    return;
  }
  const oldBase = s.base;
  const prev = {
    base: oldBase,
    imgW: s.imgW,
    imgH: s.imgH,
    strokes: s.strokes,
    keep: s.imgW * s.imgH <= 6000000,
  };
  const next = document.createElement('canvas');
  next.width = w;
  next.height = h;
  const g = next.getContext('2d');
  if (!g) {
    _vizPhiShotToast(s, '裁剪失败，请重试');
    return;
  }
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  g.drawImage(oldBase, x, y, w, h, 0, 0, w, h);
  const remap = (cmd) => {
    const out = Object.assign({}, cmd);
    delete out._mosaic;
    if (typeof out.x1 === 'number') out.x1 -= x;
    if (typeof out.y1 === 'number') out.y1 -= y;
    if (typeof out.x2 === 'number') out.x2 -= x;
    if (typeof out.y2 === 'number') out.y2 -= y;
    if (typeof out.x === 'number') out.x -= x;
    if (typeof out.y === 'number') out.y -= y;
    if (Array.isArray(cmd.points)) {
      out.points = cmd.points.map((p) => ({
        x: (Number(p && p.x) || 0) - x,
        y: (Number(p && p.y) || 0) - y,
      }));
    }
    return out;
  };
  s.strokes = s.strokes.map(remap);
  s.base = next;
  s.imgW = w;
  s.imgH = h;
  s.cropUndo = prev.keep ? prev : null;
  s.cropDraft = null;
  s.draft = null;
  s.tool = 'move';
  _vizPhiShotLongLayout(s, true);
  _vizPhiShotSyncTools(s);
  _vizPhiShotToast(s, prev.keep ? '已裁剪 · 可点撤销或 Ctrl+Z 还原' : '已裁剪');
}

function _vizPhiShotLongBindDrag(s) {
  if (!s || !s.drag) return;
  _vizPhiShotUnbindDrag(s);
  const move = (ev) => _vizPhiShotLongDragMove(s, ev);
  const up = (ev) => {
    _vizPhiShotLongDragMove(s, ev);
    _vizPhiShotUnbindDrag(s);
    _vizPhiShotLongDragUp(s);
  };
  const cancel = () => {
    _vizPhiShotUnbindDrag(s);
    s.drag = null;
    s.draft = null;
    s.cropDraft = null;
    if (s.canvas) s.canvas.style.cursor = '';
    _vizPhiShotLongRender(s);
  };
  s.drag.listeners = { move, up, cancel };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', up, { once: true });
  window.addEventListener('pointercancel', cancel, { once: true });
}

function _vizPhiShotLongDragMove(s, ev) {
  const d = s && s.drag;
  if (!d || !ev) return;
  if (d.kind === 'pan') {
    if (!s.scrollEl) return;
    s.scrollEl.scrollLeft = d.scrollLeft - (Number(ev.clientX) - d.startX);
    s.scrollEl.scrollTop = d.scrollTop - (Number(ev.clientY) - d.startY);
    return;
  }
  if (d.kind === 'crop') {
    const pt = _vizPhiShotLongClientToImage(s, ev);
    if (!pt) return;
    d.x2 = pt.x;
    d.y2 = pt.y;
    const x = Math.max(0, Math.min(d.x1, d.x2));
    const y = Math.max(0, Math.min(d.y1, d.y2));
    s.cropDraft = {
      x: x,
      y: y,
      w: Math.max(0, Math.min(s.imgW, Math.max(d.x1, d.x2)) - x),
      h: Math.max(0, Math.min(s.imgH, Math.max(d.y1, d.y2)) - y),
    };
    _vizPhiShotLongRender(s);
    return;
  }
  if (d.kind === 'draw') {
    const pt = _vizPhiShotLongClientToImage(s, ev);
    if (!pt) return;
    const cmd = d.cmd;
    cmd.x2 = pt.x;
    cmd.y2 = pt.y;
    if (cmd.tool === 'pen') {
      const points = cmd.points;
      const last = points[points.length - 1];
      if (!last || Math.abs(last.x - pt.x) + Math.abs(last.y - pt.y) > 0.5) points.push(pt);
    }
    s.draft = cmd;
    _vizPhiShotLongRender(s);
  }
}

function _vizPhiShotLongDragUp(s) {
  const d = s && s.drag;
  if (!d) return;
  s.drag = null;
  if (d.kind === 'pan') {
    if (s.canvas) s.canvas.style.cursor = '';
    return;
  }
  if (d.kind === 'crop') {
    const r = s.cropDraft;
    s.cropDraft = null;
    if (r && r.w >= 8 && r.h >= 8) _vizPhiShotLongApplyCrop(s, r);
    else {
      _vizPhiShotLongRender(s);
      if (r) _vizPhiShotToast(s, '裁剪区域太小，请拖大一点');
    }
    return;
  }
  if (d.kind === 'draw') {
    const cmd = d.cmd;
    s.draft = null;
    if (_vizPhiShotCmdValid(cmd)) {
      s.strokes.push(cmd);
      s.cropUndo = null;
    }
    _vizPhiShotLongRender(s);
    _vizPhiShotSyncTools(s);
  }
}

function _vizPhiShotLongOnDown(s, ev) {
  if (!s || !s.root) return;
  if (ev.button != null && ev.button !== 0) return;
  if (_vizPhiShotClosest(ev.target, '.viz-shot-toolbar')
    || _vizPhiShotClosest(ev.target, '.viz-shot-text-input')) return;
  if (!_vizPhiShotClosest(ev.target, '.viz-shot-long-canvas')) return;
  ev.preventDefault();
  if (s.text) _vizPhiShotTextCommit(s);
  const pt = _vizPhiShotLongClientToImage(s, ev);
  if (!pt) return;
  if (s.tool === 'move') {
    s.drag = {
      kind: 'pan',
      startX: Number(ev.clientX) || 0,
      startY: Number(ev.clientY) || 0,
      scrollLeft: s.scrollEl ? s.scrollEl.scrollLeft : 0,
      scrollTop: s.scrollEl ? s.scrollEl.scrollTop : 0,
    };
    if (s.canvas) s.canvas.style.cursor = 'grabbing';
    _vizPhiShotLongBindDrag(s);
    return;
  }
  if (s.tool === 'crop') {
    s.drag = { kind: 'crop', x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    s.cropDraft = { x: pt.x, y: pt.y, w: 0, h: 0 };
    _vizPhiShotLongBindDrag(s);
    _vizPhiShotLongRender(s);
    return;
  }
  if (s.tool === 'text') {
    _vizPhiShotLongSyncRect(s);
    _vizPhiShotTextStart(s, { x: Number(ev.clientX) || 0, y: Number(ev.clientY) || 0 });
    return;
  }
  _vizPhiShotLongSyncRect(s);
  const perScreen = s.imgRect && s.imgRect.h > 0 ? s.imgH / s.imgRect.h : 1;
  const cmd = {
    tool: s.tool,
    x1: pt.x,
    y1: pt.y,
    x2: pt.x,
    y2: pt.y,
    color: s.color,
    width: Math.max(1, 3 * perScreen),
  };
  if (s.tool === 'pen') cmd.points = [{ x: pt.x, y: pt.y }];
  s.drag = { kind: 'draw', cmd };
  s.draft = cmd;
  _vizPhiShotLongBindDrag(s);
  _vizPhiShotLongRender(s);
}

function _vizPhiShotLongBind(s) {
  const root = s.root;
  root.addEventListener('pointerdown', (ev) => _vizPhiShotLongOnDown(s, ev));
  root.addEventListener('contextmenu', (ev) => {
    if (_vizPhiShotClosest(ev.target, '.viz-shot-toolbar')) return;
    ev.preventDefault();
    _vizPhiShotClose(true);
  });
  s.toolbar.addEventListener('click', (ev) => _vizPhiShotOnToolbar(s, ev));
  s.onKey = (ev) => _vizPhiShotOnKey(s, ev);
  document.addEventListener('keydown', s.onKey, true);
  s.onResize = () => { if (_vizPhiShotSession === s) _vizPhiShotLongLayout(s, true); };
  window.addEventListener('resize', s.onResize);
  if (s.canvas) {
    s.canvas.addEventListener('pointermove', (ev) => {
      if (!s.drag && s.canvas) s.canvas.style.cursor = s.tool === 'move' ? 'grab' : (s.tool === 'text' ? 'text' : 'crosshair');
    });
  }
}

function _vizPhiShotLongBuild(s) {
  const root = document.createElement('div');
  root.className = 'viz-shot-overlay viz-shot-long-editor';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '长截图编辑');
  root.innerHTML = ''
    + '<div class="viz-shot-long-top">'
    + '<div class="viz-shot-hint">滚轮浏览 · 框选裁剪 / 画框 / 箭头 / 文字标注</div>'
    + '<div class="viz-shot-toolbar">' + _vizPhiShotToolbarHtml(true) + '</div>'
    + '</div>'
    + '<div class="viz-shot-long-scroll"><div class="viz-shot-long-stage"><canvas class="viz-shot-long-canvas"></canvas></div></div>'
    + '<div class="viz-shot-toast" hidden></div>';
  document.body.appendChild(root);
  s.root = root;
  s.topBar = root.querySelector('.viz-shot-long-top');
  s.hint = root.querySelector('.viz-shot-hint');
  s.toolbar = root.querySelector('.viz-shot-toolbar');
  s.scrollEl = root.querySelector('.viz-shot-long-scroll');
  s.stage = root.querySelector('.viz-shot-long-stage');
  s.canvas = root.querySelector('.viz-shot-long-canvas');
  s.toast = root.querySelector('.viz-shot-toast');
  s.toastTimer = 0;
  s.undoBtn = root.querySelector('[data-act="undo"]');
  s.handles = [];
  s.sel = null;
  s.limit = null;
  _vizPhiShotLongBind(s);
  _vizPhiShotLongLayout(s, false);
  _vizPhiShotSyncTools(s);
  if (s.canvas) s.canvas.style.cursor = 'grab';
}

function _vizPhiShotLongLoadBase(shot) {
  return new Promise((resolve) => {
    if (!shot) { resolve(null); return; }
    if (shot.base && shot.base.width > 0 && shot.base.height > 0 && typeof shot.base.getContext === 'function') {
      resolve(shot.base);
      return;
    }
    const loadUrl = (url) => new Promise((res) => {
      const im = new Image();
      im.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = Math.max(1, im.naturalWidth || im.width || 1);
          c.height = Math.max(1, im.naturalHeight || im.height || 1);
          const g = c.getContext('2d');
          if (!g) { res(null); return; }
          g.fillStyle = '#ffffff';
          g.fillRect(0, 0, c.width, c.height);
          g.drawImage(im, 0, 0, c.width, c.height);
          res(c);
        } catch (e) { res(null); }
      };
      im.onerror = () => res(null);
      im.src = url;
    });
    (async () => {
      const dataUrl = String(shot.dataUrl || '');
      if (_vizPhiShotDataOk(dataUrl, VIZ_PHI_SHOT_RAW_MAX)) {
        const c = await loadUrl(dataUrl);
        if (c) { resolve(c); return; }
      }
      const segs = Array.isArray(shot.segments) ? shot.segments.filter(Boolean) : [];
      if (!segs.length) { resolve(null); return; }
      const parts = [];
      for (let i = 0; i < segs.length; i++) {
        const url = String(segs[i].dataUrl || '');
        if (!_vizPhiShotDataOk(url, VIZ_PHI_SHOT_DATAURL_MAX)) { resolve(null); return; }
        const part = await loadUrl(url);
        if (!part) { resolve(null); return; }
        parts.push(part);
      }
      const w = Math.max.apply(null, parts.map((p) => p.width));
      const h = parts.reduce((n, p) => n + p.height, 0);
      if (!w || !h || w * h > VIZ_PHI_SHOT_LONG_MAX_PIXELS * 2) { resolve(null); return; }
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      if (!g) { resolve(null); return; }
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
      let y = 0;
      parts.forEach((p) => {
        g.drawImage(p, 0, 0, p.width, p.height, Math.round((w - p.width) / 2), y, p.width, p.height);
        y += p.height;
      });
      resolve(c);
    })();
  });
}

function _vizPhiShotOpenLong(mount, shot, replaceIdx) {
  if (!mount || !shot) return;
  const st = _vizPhiState(mount.vizId);
  _vizPhiActiveMount = mount;
  if (_vizPhiLongCapture) _vizPhiLongCaptureClose(_vizPhiLongCapture, false);
  _vizPhiShotClose(false);
  const s = {
    kind: 'long',
    mount,
    st,
    replaceIdx: Number.isInteger(Number(replaceIdx)) ? Number(replaceIdx) : -1,
    source: shot.source === 'paste' ? 'paste' : 'auto',
    imgW: Math.max(1, Math.round(Number(shot.width) || 1)),
    imgH: Math.max(1, Math.round(Number(shot.height) || 1)),
    base: null,
    strokes: [],
    draft: null,
    drag: null,
    text: null,
    sel: null,
    imgRect: null,
    limit: null,
    tool: 'move',
    color: VIZ_PHI_SHOT_COLORS[0],
    root: null,
    topBar: null,
    hint: null,
    toolbar: null,
    scrollEl: null,
    stage: null,
    canvas: null,
    toast: null,
    toastTimer: 0,
    undoBtn: null,
    handles: [],
    displayW: 0,
    displayH: 0,
    renderScale: 1,
    cropDraft: null,
    cropUndo: null,
    onKey: null,
    onResize: null,
  };
  _vizPhiShotSession = s;
  _vizPhiShotLongLoadBase(shot).then((base) => {
    if (_vizPhiShotSession !== s) return;
    if (!base) {
      _vizPhiShotClose(false);
      _vizPhiAssistantNotice(st, '长截图载入失败，请重新截取。', 'notice');
      if (typeof showToast === 'function') showToast('长截图载入失败');
      return;
    }
    s.base = base;
    s.imgW = Math.max(1, Math.round(base.width || s.imgW || 1));
    s.imgH = Math.max(1, Math.round(base.height || s.imgH || 1));
    try {
      _vizPhiShotLongBuild(s);
    } catch (e) {
      _vizPhiShotClose(false);
      _vizPhiAssistantNotice(st, '长截图编辑器打开失败，请重试。', 'notice');
    }
  });
}

function _vizPhiShotOpen(mount, shot, replaceIdx, useAnchor) {
  if (!mount || !shot) return;
  const st = _vizPhiState(mount.vizId);
  _vizPhiActiveMount = mount;
  if (_vizPhiLongCapture) _vizPhiLongCaptureClose(_vizPhiLongCapture, false);
  _vizPhiShotClose(false);
  const s = {
    mount,
    st,
    replaceIdx: Number.isInteger(Number(replaceIdx)) ? Number(replaceIdx) : -1,
    source: shot.source === 'paste' ? 'paste' : 'auto',
    useAnchor: !!useAnchor,
    imgW: Math.max(1, Number(shot.width) || 1),
    imgH: Math.max(1, Number(shot.height) || 1),
    anchor: null,
    imgRect: null,
    limit: null,
    sel: null,
    selecting: false,
    tool: 'move',
    color: VIZ_PHI_SHOT_COLORS[0],
    strokes: [],
    draft: null,
    drag: null,
    text: null,
    image: null,
    base: null,
    root: null,
    dims: null,
    selBox: null,
    canvas: null,
    sizeTag: null,
    hint: null,
    toolbar: null,
    undoBtn: null,
    toast: null,
    toastTimer: 0,
    handles: [],
    onKey: null,
    onResize: null,
    meta: (shot && shot.meta && typeof shot.meta === 'object') ? shot.meta : null,
    kind: 'shot',
    scrollTimer: 0,
    scrollSeq: 0,
    refreshToken: 0,
    refreshing: false,
    wheelToastAt: 0,
    hintDefault: '拖拽选择区域 · Esc 取消',
  };
  if (useAnchor) {
    const ctx = _vizPhiResolveMount(mount);
    const iframe = (ctx && ctx.iframe) || mount.iframe || null;
    try {
      const rect = iframe && iframe.getBoundingClientRect ? iframe.getBoundingClientRect() : null;
      if (rect && rect.width > 0 && rect.height > 0) {
        s.anchor = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
      }
    } catch (e) { s.anchor = null; }
  }
  const image = new Image();
  s.image = image;
  image.onload = () => {
    if (_vizPhiShotSession !== s) return;
    try {
      s.imgW = Math.max(1, image.naturalWidth || s.imgW);
      s.imgH = Math.max(1, image.naturalHeight || s.imgH);
      s.base = document.createElement('canvas');
      s.base.width = s.imgW;
      s.base.height = s.imgH;
      const bctx = s.base.getContext('2d');
      if (!bctx) throw new Error('canvas');
      bctx.drawImage(image, 0, 0, s.imgW, s.imgH);
      image.onload = null;
      image.onerror = null;
      _vizPhiShotBuild(s);
    } catch (e) {
      _vizPhiShotClose(false);
      _vizPhiAssistantNotice(st, '截图载入失败，可以直接按 Ctrl+V 把截图粘贴到对话窗。', 'notice');
    }
  };
  image.onerror = () => {
    if (_vizPhiShotSession !== s) return;
    _vizPhiShotClose(false);
    _vizPhiAssistantNotice(st, '截图载入失败，可以直接按 Ctrl+V 把截图粘贴到对话窗。', 'notice');
  };
  _vizPhiShotSession = s;
  image.src = String(shot.dataUrl || '');
}

