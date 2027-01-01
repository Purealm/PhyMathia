// @ts-check
// ===== 数据损坏全局告警横幅（2026-12-27；2027-01-01 步骤 12C 自 ui-backup.js 拆出的平级模块）=====
// 职责：监听 X-Phymathia-Storage-Corrupt 头并轮询 /api/backup/storage-health，
// 展示常驻修复横幅（从最近备份恢复 / 打开数据管理 / 稍后处理）。
// ====== 数据损坏全局告警横幅（2026-12-27 持久化防线加固）======
// 触发来源二合一：
// 1) config.js 全局 fetch 包装读到 X-Phymathia-Storage-Corrupt 头 → window.phyNotifyStorageAlert()；
// 2) 本模块启动 3s 后及每 30s（页面可见时）轻量轮询 /api/backup/storage-health。
// 横幅只读后端真实体检结果：原文件与 .corrupt-*.bak 隔离副本都由后端保住，这里负责让人看见、
// 能一键从最近自动备份恢复；用户手动修好文件或恢复完成后，下一轮体检自动收起横幅。
// 全部节点用 createElement + textContent 构建（不经 innerHTML，文件名再怪也不会注入）。
let _phyCorruptBannerEl = null;
let _phyCorruptBannerVisible = false;
let _phyCorruptRenderKey = '';
let _phyCorruptDismissedSig = '';
let _phyCorruptFetching = false;
let _phyNotifyTimer = null;
let _phyLastDismissToastAt = 0;
let _phyRepairBusy = false;

function _phyCorruptSig(items) {
  return (items || []).map(it => String(it && it.path || '')).sort().join('|');
}

function _phyMakeBtn(label, primary, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.style.cssText = primary
    ? 'padding:6px 12px;border:1px solid color-mix(in srgb, var(--accent) 45%, var(--border));border-radius:8px;background:color-mix(in srgb, var(--accent) 16%, var(--surface-container));color:var(--text-primary);cursor:pointer;font-size:12.5px;font-weight:600;'
    : 'padding:6px 12px;border:1px solid var(--border);border-radius:8px;background:var(--surface-container);color:var(--text-primary);cursor:pointer;font-size:12.5px;';
  btn.addEventListener('click', onClick);
  return btn;
}

function _hideStorageCorruptBanner() {
  _phyCorruptBannerVisible = false;
  _phyCorruptRenderKey = '';
  if (_phyCorruptBannerEl && _phyCorruptBannerEl.parentNode) {
    _phyCorruptBannerEl.parentNode.removeChild(_phyCorruptBannerEl);
  }
}

function _renderStorageCorruptBanner(health, sig) {
  if (typeof document === 'undefined' || !document.body) return;
  const items = Array.isArray(health.corruptions) ? health.corruptions : [];
  if (!items.length) { _hideStorageCorruptBanner(); return; }
  const renderKey = (sig || _phyCorruptSig(items)) + '|'
    + ((health.latestSnapshot && health.latestSnapshot.id) || '');
  // 轮询命中同一份损坏与同一个最近备份时不重建按钮节点，防用户点下瞬间节点被替换导致漏点
  if (_phyCorruptBannerVisible && _phyCorruptBannerEl && _phyCorruptBannerEl.parentNode
      && _phyCorruptRenderKey === renderKey) {
    return;
  }
  if (!_phyCorruptBannerEl) {
    _phyCorruptBannerEl = document.createElement('div');
    _phyCorruptBannerEl.id = 'phyStorageCorruptBanner';
    _phyCorruptBannerEl.className = 'aurora-glass aurora-glass--dialog';
    _phyCorruptBannerEl.setAttribute('role', 'alert');
    _phyCorruptBannerEl.setAttribute('aria-live', 'assertive');
  }
  const box = _phyCorruptBannerEl;
  box.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:var(--z-guide-top, 10050);width:min(92vw,660px);padding:14px 18px;border-radius:14px;border:1px solid var(--warning, #d08a2e);color:var(--text-primary);box-shadow:0 10px 34px rgba(0,0,0,0.22);';
  box.textContent = '';

  const title = document.createElement('div');
  title.style.cssText = 'font-size:14px;font-weight:700;color:var(--danger, #c0392b);';
  title.textContent = '数据文件损坏保护已触发';
  box.appendChild(title);

  const names = items.slice(0, 3).map(it => String(it.file || '数据文件')).join('、');
  const more = items.length > 3 ? ' 等 ' + items.length + ' 个文件' : '';
  const line1 = document.createElement('div');
  line1.style.cssText = 'margin-top:6px;font-size:12.5px;line-height:1.5;word-break:break-all;font-weight:600;';
  line1.textContent = '受影响：' + names + more;
  box.appendChild(line1);

  const line2 = document.createElement('div');
  line2.style.cssText = 'margin-top:4px;font-size:12.5px;line-height:1.55;color:var(--text-secondary);';
  line2.textContent = '原文件和隔离副本（.bak）都完好保留，已停止向坏文件写回覆盖。恢复备份或手动修好原文件后会自动解锁。';
  box.appendChild(line2);

  const latest = health.latestSnapshot;
  if (latest && latest.id) {
    const info = document.createElement('div');
    info.style.cssText = 'margin-top:6px;font-size:12px;color:var(--text-secondary);';
    const when = new Date(Number(latest.createdAt) || Date.now());
    const whenText = isNaN(when.getTime()) ? String(latest.id) : when.toLocaleString();
    info.textContent = '最近可用备份：' + whenText + '（' + _snapshotReasonLabel(latest.reason) + '）';
    box.appendChild(info);
  } else {
    const none = document.createElement('div');
    none.style.cssText = 'margin-top:6px;font-size:12px;color:var(--text-secondary);';
    none.textContent = '暂无自动备份，可在数据管理导入备份文件，或到隔离副本目录手动恢复。';
    box.appendChild(none);
  }

  const hasRegistry = items.some(it => String(it.file || '') === 'accounts.json');
  if (hasRegistry) {
    const regNote = document.createElement('div');
    regNote.style.cssText = 'margin-top:4px;font-size:12px;line-height:1.5;color:var(--warning, #d08a2e);';
    regNote.textContent = 'accounts.json 是账号总表，账号快照不含它，请用隔离副本或导入备份修复。';
    box.appendChild(regNote);
  }

  if (items[0] && items[0].quarantine) {
    const q = document.createElement('div');
    q.style.cssText = 'margin-top:6px;font-size:11px;color:var(--text-secondary);word-break:break-all;user-select:all;';
    q.title = '隔离副本路径';
    q.textContent = String(items[0].quarantine);
    box.appendChild(q);
  }

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center;';
  const readonly = typeof phyIsReadonly === 'function' && phyIsReadonly();
  if (latest && latest.id && !readonly) {
    row.appendChild(_phyMakeBtn(_phyRepairBusy ? '正在恢复…' : '从最近备份恢复', true, () => {
      _phyRestoreSnapshotForRepair(latest.id, sig);
    }));
  }
  row.appendChild(_phyMakeBtn('打开数据管理', false, () => {
    try {
      const panel = document.getElementById('dataPanel');
      if (panel && !panel.classList.contains('show') && typeof toggleDataPanel === 'function') {
        toggleDataPanel();
      }
      if (typeof updateBackupSnapshots === 'function') updateBackupSnapshots();
    } catch (e) {}
  }));
  row.appendChild(_phyMakeBtn('稍后处理', false, () => {
    _phyCorruptDismissedSig = sig || _phyCorruptSig(items);
    _hideStorageCorruptBanner();
  }));
  box.appendChild(row);

  if (!box.parentNode) document.body.appendChild(box);
  _phyCorruptRenderKey = renderKey;
  _phyCorruptBannerVisible = true;
}

async function _phyFetchStorageHealth(opts, accountId) {
  if (_phyCorruptFetching || typeof fetch !== 'function') return;
  _phyCorruptFetching = true;
  try {
    const healthUrl = accountId
      ? '/api/backup/storage-health?account_id=' + encodeURIComponent(String(accountId))
      : '/api/backup/storage-health';
    const resp = await fetch(healthUrl, {
      cache: 'no-cache',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(8000) : undefined
    });
    if (!resp.ok) {
      // 体检接口本身暂时不通：若横幅正亮着保持原样（不假装已修好）；503 损坏头交给全局横幅兜底
      return;
    }
    const health = await resp.json();
    const items = health && Array.isArray(health.corruptions) ? health.corruptions : [];
    if (!items.length) {
      const wasVisible = _phyCorruptBannerVisible;
      _phyCorruptDismissedSig = '';
      _hideStorageCorruptBanner();
      if (wasVisible && typeof showToast === 'function') showToast('数据文件已恢复正常', 3000);
      return;
    }
    const sig = _phyCorruptSig(items);
    const force = !!(opts && opts.forceShow);
    if (_phyCorruptBannerVisible || force || sig !== _phyCorruptDismissedSig) {
      _renderStorageCorruptBanner(health, sig);
    }
  } catch (e) {
    // 网络瞬断静默，下次轮询再试
  } finally {
    _phyCorruptFetching = false;
  }
}

function phyNotifyStorageAlert() {
  // 15 秒同步一波会并发打出好几个带损坏头的请求——合并 200ms 内触发为一次体检
  if (typeof setTimeout !== 'function') return;
  if (_phyNotifyTimer) return;
  // A-10.5：延迟体检捕获触发时的账号（storage-health 走 _account_id_raw，用 query 显式传）
  let frozenAccount = 'default';
  try {
    if (typeof phyCurrentAccountId === 'function') frozenAccount = phyCurrentAccountId();
    else if (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) frozenAccount = String(ACCOUNT_ID);
  } catch (e) {}
  _phyNotifyTimer = setTimeout(() => {
    _phyNotifyTimer = null;
    _phyFetchStorageHealth({ forceShow: false }, frozenAccount);
  }, 200);
  // 用户此前点了「稍后处理」隐藏横幅时，写仍被拦不能让 ta 以为存上了：节流给一句结论 toast
  if (_phyCorruptDismissedSig && typeof showToast === 'function'
      && Date.now() - _phyLastDismissToastAt > 10000) {
    _phyLastDismissToastAt = Date.now();
    showToast('保存已拦截：数据文件损坏保护中', 4000);
  }
}
window.phyNotifyStorageAlert = phyNotifyStorageAlert;

async function _phyRestoreSnapshotForRepair(snapshotId, sig) {
  if (_phyRepairBusy || !snapshotId) return;
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) {
    if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('恢复备份');
    return;
  }
  if (!confirm('恢复这份最近备份？当前文件（含损坏原文件）会先做原字节抢救备份，然后用该备份替换当前账号数据。')) return;
  _phyRepairBusy = true;
  try {
    const resp = await fetch('/api/backup/snapshots/' + encodeURIComponent(snapshotId) + '/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: getDeviceId() }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(120000) : undefined
    });
    if (!resp.ok) {
      let detail = 'HTTP ' + resp.status;
      try {
        const body = await resp.json();
        if (body && body.detail) detail = body.detail;
      } catch (e) {}
      _phyRepairBusy = false;
      alert('恢复失败：' + detail);
      return;
    }
    _phyCorruptDismissedSig = '';
    _hideStorageCorruptBanner();
    // 本地缓存清掉后刷新，以恢复落盘的服务端数据为准（设置与设备编号保留）
    _clearLocalDataForReplace();
    if (typeof showToast === 'function') showToast('已恢复备份，页面即将刷新', 5000);
    _reloadAfterDataWrite(800);
  } catch (e) {
    _phyRepairBusy = false;
    alert('恢复失败：' + (e && e.message ? e.message : String(e)));
  }
}
/** @type {any} */ (window).phyRestoreSnapshotForRepair = _phyRestoreSnapshotForRepair;

// 启动体检：仅浏览器环境执行（smoke 沙箱 setTimeout 为空桩不会触发，安全无副作用）
if (typeof window !== 'undefined' && typeof document !== 'undefined'
    && typeof window.setTimeout === 'function') {
  try {
    window.setTimeout(() => {
      try {
        if (/** @type {any} */ (window).__phyStorageAlertPending) {
          /** @type {any} */ (window).__phyStorageAlertPending = false;
          _phyFetchStorageHealth({ forceShow: true });
        } else {
          _phyFetchStorageHealth({ forceShow: false });
        }
      } catch (e) {}
    }, 3000);
    window.setInterval(() => {
      try {
        if (typeof document.hidden === 'boolean' && document.hidden) return;
        _phyFetchStorageHealth({ forceShow: false });
      } catch (e) {}
    }, 30000);
  } catch (e) {}
}
