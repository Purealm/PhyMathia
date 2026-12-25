// ===== 知识大陆 · 海域与族表（图例与聚焦/领域指派与改名/海域覆盖 KV/批量归类 gate/族表编辑/纠正信号/新族候选）=====
// 自 graph-continent.js 拆出（2026-10-04，T36）。顶层经典脚本共享全局，顺序见 scripts/build/build_frontend.mjs。
const CONTINENT_REGION_SOURCE_LABEL = {
  family: '按概念族推断',
  gate: 'Φ 归类',
  user: '你指定',
};

function _continentRegionSourceLabel(source) {
  return CONTINENT_REGION_SOURCE_LABEL[source] || CONTINENT_REGION_SOURCE_LABEL.family;
}

// 混合岛次要领域色点（岛牌主导领域徽标旁）：后端 domains[1] 概率 ≥ 0.25 才有——
// 「多标签」的可见形态，悬停显示分布
function _continentSecondaryDot(cluster, domainList, colors) {
  const second = cluster && cluster.domains && cluster.domains[1];
  if (!second || !(Number(second.p) >= CONTINENT_CONF_LIGHT - 0.15)) return '';
  // v8.13：色点跟海域板同源——用户改过色就吃覆盖，否则色点与海域板会两副面孔
  const hue = _continentHueWithOverride(second.name, domainList, colors);
  return '<span class="continent-domain-dot" style="--region-h:' + hue + '"' +
    ' title="次要领域：' + _continentEsc(second.name) + '（' + Math.round(Number(second.p) * 100) + '%）"></span>';
}

// 图例本体（#continentLegend，挂在视口左下角——不与顶栏 #continentGuide/连接模式提示
// 争位，那是 v5.4 踩过的互斥坑）。自身可折叠（不许变成新的复杂度）。
// 图例折叠的查阅态内存影子：跳过落盘时保当次切换不弹回（重渲从这里读）；非查阅恒 null
let _continentLegendMem = null;

function _continentRenderLegend(regionInfo, data) {
  const legend = document.getElementById('continentLegend');
  if (!legend) return;
  const regions = (regionInfo && regionInfo.regions) || [];
  const pending = (regionInfo && regionInfo.pending) || [];
  const totalIslands = ((data && data.clusters) || []).length;
  // L1（2026-10-23）未归类（弃权）岛：domain=null 但 domains 带候选——图例要给出
  // 「候选是什么」的答案面与一键指派入口（「地图不给我答案了」的缓解）
  const clusterBySid = {};
  ((data && data.clusters) || []).forEach(c => { clusterBySid[c.sessionId] = c; });
  const unclassified = ((regionInfo && regionInfo.neutral) || [])
    .map(sid => clusterBySid[sid]).filter(c => c && (c.domains || []).length);
  // T286：散岛数＝总岛 − 板上岛（单岛领域/中性/待确认都在板上之外）。有散岛时图例
  // 必须亮着——「海域在哪」的答案面常驻视口左下，滚到散岛区的人才看得到；此前
  // regions/pending 双空即 hide，全单岛领域时答案面整个隐身（2026-10-11 用户实踩）
  const regionIslands = regions.reduce((s, r) => s + ((r.sessions || []).length), 0);
  const scattered = totalIslands - regionIslands;
  if (!regions.length && !pending.length && !scattered) { legend.hidden = true; legend.innerHTML = ''; return; }
  legend.hidden = false;
  let collapsed = false;
  // 查阅态：优先读内存影子（切换不落盘也能在重渲间存活）；非查阅恒 null 走 localStorage
  if (_continentLegendMem !== null) collapsed = _continentLegendMem;
  else try { collapsed = localStorage.getItem('phymathia_continent_legend') === '1'; } catch (e) { /* 容忍 */ }
  const esc = _continentEsc;
  const heatOn = (typeof _continentHeatmapEnabled === 'function') ? _continentHeatmapEnabled() : true; // v9.x 掌握度灯（图例照报当前态）
  const items = regions.map(r => {
    const hueAttr = (r.hue !== null && r.hue !== undefined) ? ' style="--region-h:' + r.hue + '"' : '';
    const over = r.sessions.length > CONTINENT_REGION_CAPACITY
      ? '<span class="continent-region-over" title="这片海域超过 ' + CONTINENT_REGION_CAPACITY +
        ' 座岛，地图还能画，但可以考虑拆成子海域">超容量</span>' : '';
    return '<li class="continent-legend-item' + (_continentLegendFocus === r.key ? ' is-active' : '') + '"' +
      hueAttr + ' data-region="' + esc(r.key) + '" title="点一下聚焦这片海域（其他海域淡出，再点恢复）">' +
      '<span class="continent-legend-chip"></span>' +
      '<span class="continent-legend-name">' + esc(r.name) + '</span>' +
      '<span class="continent-legend-count">' + r.sessions.length + ' 岛 · ' + r.itemCount + ' 卡</span>' +
      over +
      '<span class="continent-legend-src">' + esc(_continentRegionSourceLabel(r.source)) + '</span>' +
      (r.merged ? '' : '<button class="continent-legend-rename" data-rename="' + esc(r.key) +
        '" title="给这片海域改个名（只改显示名，颜色与归类不变）">改名</button>' +
        '<button class="continent-legend-color" data-color="' + esc(r.key) +
        '" title="' + (r.hueCustom
          ? '这片海的颜色是你改过的（点开可再调，或还原默认色）'
          : '给这片海域换个颜色（海域板/岸线/岛底/航线「跟海域色」一起变；归类与布局不变）') +
        '">换色</button>') +
      '</li>';
  }).join('');
  const pendingRatio = totalIslands ? Math.round(pending.length * 100 / totalIslands) : 0;
  // 负载均衡提示（MoE 的 aux loss 位：只提示不硬拆——均衡不是目标，可读才是）：
  // 某领域吃掉 >35% 的卡且库 ≥30 卡时提一句「可拆子海域」，拆不拆用户说了算
  let shareHint = '';
  const totalCards = (data && data.itemCount) || 0;
  if (totalCards >= 30) {
    const biggest = regions.reduce((a, b) => (!a || b.itemCount > a.itemCount) ? b : a, null);
    if (biggest && biggest.itemCount / totalCards > CONTINENT_GATE_DOMINANT_SHARE) {
      shareHint = '「' + biggest.name + '」占了 ' +
        Math.round(biggest.itemCount * 100 / totalCards) + '% 的卡片——海域过大可拆子海域';
    }
  }
  const footBits = [];
  if (pending.length) {
    footBits.push('疑似 ' + pending.length + '/' + totalIslands + '（' + pendingRatio +
      '%）——名字给了但证据不够硬（淡色＋「?」），占比高说明领域名单或词表该补了');
  }
  if (unclassified.length) {
    footBits.push('未归类 ' + unclassified.length + ' 座岛——证据不成立时不硬贴标签，' +
      '点「待确认」看候选并一键指派');
  }
  // L3 指派反哺：反复被指到同一个名字的岛群 → 一条「要不要把它变成一个族」的提议
  // （机器只提议，落笔在「待确认」弹层里的「建成族」钮）
  const proposals = ((data && data.familyProposals) || []).filter(p => p && p.name);
  if (proposals.length) {
    footBits.push('反哺提议 ' + proposals.length + ' 条——你把同样的岛指到了同一个名字，' +
      '点「待确认」可把它建成一个族');
  }
  if (shareHint) footBits.push(shareHint);
  // v8 纠正信号可见（缺失要可见）：记了几笔在图例照报，族表弹层里可清空
  if (_continentCorrectionCount > 0) {
    footBits.push('归类纠正已记录 ' + _continentCorrectionCount + ' 次（族表弹层可清空）');
  }
  // T286：滚到散岛区的人会误读「海域没分出来」——脚注把「海域在哪」说全，
  // 图例头的「海域在哪」钮把镜头直接带到岛上最多的那片海
  if (regions.length && scattered > 0) {
    footBits.push('另有 ' + scattered + ' 座散岛（单岛领域/中性/待确认）未并成海域——点图例「海域在哪」把镜头带到海域板');
  }
  legend.innerHTML =
    '<div class="continent-legend-head">' +
      '<span class="continent-legend-title">图例' + (collapsed ? ' ▸' : ' ▾') + '</span>' +
      (regions.length
        ? '<button class="continent-legend-locate" data-locate title="把镜头飞到岛上最多的那片海域">海域在哪</button>'
        : '') +
      (pending.length || unclassified.length
        ? '<button class="continent-legend-pending" data-pending>待确认 ' +
          (pending.length + unclassified.length) + ' 座岛</button>'
        : '') +
    '</div>' +
    (collapsed ? '' :
      (regions.length ? '' :
        '<div class="continent-legend-note">尚无海域：同一领域的岛至少 2 座才会并成一片海——现有 ' + scattered + ' 座散岛</div>') +
      '<ul class="continent-legend-list">' + items + '</ul>' +
      // T139 符号说明：三种前缀/三种线/布局语义不解释＝没画（前缀语义此前只有代码注释知道）
      '<div class="continent-legend-syms">' +
        '<span>联运港前缀：◈ 标题共享 · ∑ 公式共享 · ❖ 概念族</span>' +
        '<span>细线＝联运线（联运港↔岛，机器取证）；粗线＝你画的航线；虚线断桥＝一端已失效（工具条可清理）</span>' +
        '<span>相邻的岛＝学过共同概念——排布即亲缘</span>' +
        // v9.x2 掌握度灯：图例不再用彩色文字讲颜色，直接摆四颗灯（与地图上同一颗）——
        // 「看见灯」比「读到『绿＝扎实』」快，出处压到第二行小字
        '<div class="continent-legend-lamps">' +
          '<span class="continent-lamp-key" title="掌握度 ≥85%"><i class="continent-lamp is-good" aria-hidden="true"></i>扎实</span>' +
          '<span class="continent-lamp-key" title="掌握度 70–84%"><i class="continent-lamp is-medium" aria-hidden="true"></i>巩固</span>' +
          '<span class="continent-lamp-key" title="掌握度 &lt;70%"><i class="continent-lamp is-weak" aria-hidden="true"></i>薄弱</span>' +
          '<span class="continent-lamp-key" title="还没测过：灯座空着"><i class="continent-lamp is-none" aria-hidden="true"></i>未测</span>' +
          // 灯键：小灯泡图标，亮＝现在亮着（点一下关）。态靠灯泡亮灭表达，不再写「灯开/灯关」字
          '<button class="continent-legend-heat' + (heatOn ? ' is-on' : '') +
            '" data-heat title="掌握度亮灯开关" aria-label="掌握度亮灯开关">' +
            '<svg class="continent-heat-bulb" viewBox="0 0 24 24" aria-hidden="true">' +
              '<path class="bulb-glass" d="M12 2a6 6 0 0 0-3.5 10.9c.5.4.8 1 .9 1.6h5.2c.1-.6.4-1.2.9-1.6A6 6 0 0 0 12 2z"/>' +
              '<path class="bulb-base" d="M9.8 17h4.4M10.5 19.5h3"/>' +
            '</svg>' +
          '</button>' +
          '<span class="continent-legend-lampsrc">掌握度灯 · 数据来自画布检测的答题记录</span>' +
        '</div>' +
      '</div>' +
      (footBits.length ? '<div class="continent-legend-foot">' + esc(footBits.join('；')) + '</div>' : ''));
  const toggle = legend.querySelector ? legend.querySelector('.continent-legend-head') : null;
  if (toggle) toggle.addEventListener('pointerdown', e => {
    e.stopPropagation();
    // 查阅态：切换写内存影子不落盘（写经账号垫片会进对方命名空间），浏览交互保留
    if (phyIsReadonly()) {
      const cur = _continentLegendMem !== null ? _continentLegendMem
        : (function () {
            try { return localStorage.getItem('phymathia_continent_legend') === '1'; }
            catch (err) { return false; }
          })();
      _continentLegendMem = !cur;
      _continentReadonlyNudge();
    } else {
      try {
        localStorage.setItem('phymathia_continent_legend',
          localStorage.getItem('phymathia_continent_legend') === '1' ? '0' : '1');
      } catch (err) { /* 容忍 */ }
    }
    _continentRenderLegend(_continentRegionInfo, data);
  });
  if (toggle) _kact(toggle);  // T143 键盘可达
  (legend.querySelectorAll ? legend.querySelectorAll('[data-region]') : []).forEach(li => {
    li.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentToggleLegendFocus(li.getAttribute('data-region'));
    });
    _kact(li);  // T143 键盘可达
  });
  (legend.querySelectorAll ? legend.querySelectorAll('[data-rename]') : []).forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentRenameRegionMenu(e, btn.getAttribute('data-rename'));
    });
    _kact(btn);  // T143 键盘可达
  });
  (legend.querySelectorAll ? legend.querySelectorAll('[data-color]') : []).forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentColorRegionMenu(e, btn.getAttribute('data-color'));
    });
    _kact(btn);  // T143 键盘可达
  });
  const pendingBtn = legend.querySelector ? legend.querySelector('[data-pending]') : null;
  if (pendingBtn) {
    pendingBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentPendingPopover(e);
    });
    _kact(pendingBtn);
  }
  // T286：「海域在哪」钮——飞岛上最多的那片海（并列取图例行序第一片＝块序最前，
  // 确定性无歧义）。镜头直达复用 T137 搜索同款 _continentSearchFocusRegion，不另写数学
  const locateBtn = legend.querySelector ? legend.querySelector('[data-locate]') : null;
  if (locateBtn) {
    locateBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      const biggest = regions.reduce((a, b) =>
        (!a || (b.sessions || []).length > (a.sessions || []).length) ? b : a, null);
      if (biggest && typeof _continentSearchFocusRegion === 'function') {
        _continentSearchFocusRegion(biggest.key);
      }
    });
    _kact(locateBtn);  // T143 键盘可达
  }
  // v9.x 掌握度灯开关：_continentToggleHeatmap 内部已重渲（灯与图例一起刷）
  const heatBtn = legend.querySelector ? legend.querySelector('[data-heat]') : null;
  if (heatBtn) {
    heatBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentToggleHeatmap();
    });
    _kact(heatBtn);  // T143 键盘可达
  }
}

// 聚焦：只淡化不删不重排——地图的空间记忆（哪片在哪）是用户的资产
function _continentToggleLegendFocus(key) {
  _continentLegendFocus = (_continentLegendFocus === key) ? '' : String(key || '');
  _continentApplyFocus();
  if (_continentRegionInfo && _continentData) {
    _continentRenderLegend(_continentRegionInfo, _continentData);
  }
}

function _continentApplyFocus() {
  const world = document.getElementById('continentWorld');
  if (!world || !world.querySelectorAll) return;
  const key = _continentLegendFocus;
  const info = _continentRegionInfo || { bySid: {} };
  world.classList.toggle('is-focused', !!key);
  const regionOf = sid => (info.bySid[sid] || {}).key;
  world.querySelectorAll('.continent-region').forEach(el =>
    el.classList.toggle('is-dim', !!key && el.dataset.region !== key));
  world.querySelectorAll('.continent-cluster').forEach(el =>
    el.classList.toggle('is-dim', !!key && regionOf(el.dataset.sessionId) !== key));
  world.querySelectorAll('.continent-node').forEach(el =>
    el.classList.toggle('is-dim', !!key && regionOf(el.dataset.sessionId) !== key));
  const dimBySids = el => {
    const sids = String(el.getAttribute('data-sids') || '').split(',').filter(Boolean);
    el.classList.toggle('is-dim', !!key && !sids.some(sid => regionOf(sid) === key));
  };
  world.querySelectorAll('.continent-city').forEach(dimBySids);
  world.querySelectorAll('.continent-spoke').forEach(dimBySids);
}

// 归到哪个领域：25 个领域 + 不归类，一步落笔（不做拖拽——画布平移已占用 pointerdown，
// v2 踩过 setPointerCapture 把 pointerup 重定向的坑）
function _continentDomainMenu(ev, sid) {
  const data = _continentData || {};
  // v8.14：指派菜单换**海域口径**名单（assign 从此写海域键，与 cluster.domain 同口径）；
  // 旧投影无 seaList 时回落细族名单（行为不变）
  const list = ((data.seaList && data.seaList.length) ? data.seaList : (data.domainList || [])).slice();
  const override = (_continentRegionOverrides && _continentRegionOverrides.assign) || {};
  const hadOverride = Object.prototype.hasOwnProperty.call(override, sid);
  const current = hadOverride ? override[sid]
    : ((((data.clusters || []).find(c => c.sessionId === sid) || {}).domain) || null);
  const esc = _continentEsc;
  const rows = list.map(d =>
    '<button class="continent-pop-btn' + (d === current ? ' is-current' : '') +
    '" data-assign="' + esc(d) + '">' + esc(d) +
    (d === current ? '（当前）' : '') + '</button>').join('');
  const html =
    '<div class="continent-pop-title">这座岛归到哪个领域？</div>' +
    '<div class="continent-pop-desc">你的指派优先于机器判断（Φ 归类 / 概念族推断），写进大陆记忆；Ctrl+Z 可撤销。</div>' +
    '<div class="continent-pop-actions is-wrap">' + rows +
    '<button class="continent-pop-btn is-danger" data-assign="">不归类</button></div>';
  const el = _continentOpenPopover(html, ev.clientX, ev.clientY);
  if (!el || !el.querySelectorAll) return;
  el.querySelectorAll('[data-assign]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      const domain = btn.getAttribute('data-assign') || null;
      _continentClosePopover();
      _continentAssignRegion(sid, domain, hadOverride ? current : undefined);
    });
    _kact(btn);  // T143 键盘可达
  });
}

async function _continentAssignRegion(sid, domain, before) {
  // 纠正方向（「从纠正中学习」的信号）：改前的**生效归属** = 用户覆盖优先，没有覆盖
  // 才看机器判断（domain）；与改后相同就不算纠正（改了个寂寞不记一笔）
  const overrides = _continentRegionOverrides || {};
  const hadOverride = Object.prototype.hasOwnProperty.call(overrides.assign || {}, sid);
  const cluster = ((_continentData && _continentData.clusters) || []).find(c => c.sessionId === sid) || {};
  const fromDomain = hadOverride ? (overrides.assign[sid] || null) : (cluster.domain || null);
  const next = _continentCopyRegionOverrides();
  if (domain) next.assign[sid] = domain;
  else next.assign[sid] = null;   // 「不归类」也是一条用户决定（盖过机器）
  try {
    await _continentCommitRegionOverrides(next,
      { type: 'region', kind: 'assign', sid: sid, before: before });
    if (fromDomain !== domain) _continentRecordCorrection(sid, fromDomain, domain);
    _continentToast(domain ? '已归到「' + domain + '」（Ctrl+Z 可撤销）' : '已改为不归类（Ctrl+Z 可撤销）');
  } catch (err) {
    _continentToast('保存失败：' + (err && err.message || err));
  }
}

// ===== v8.14 海域粗粒度：族 → 海域 的用户归属（族表编辑弹层行内 ⚓ 入口）=====
// 归属写 KV continent_seas（{map:{细族:海域}}，稀疏覆盖内置默认）；「独立成海」也是
// 一条用户决定（族名→族名，把该族从内置海里拆出来，服务端 resolve 时解释成删键）。
// 落笔后地图自动重算（与族表编辑同一口径）；查阅态拦下不落盘。

async function _continentFetchSeasKv() {
  try {
    const r = await fetch(CONTINENT_SEAS_KV_API, { cache: 'no-cache' });
    if (r.ok) {
      const j = await r.json();
      const v = j && j.value;
      const m = (v && typeof v === 'object' && !Array.isArray(v))
        ? (v.map && typeof v.map === 'object' && !Array.isArray(v.map) ? v.map : v)
        : {};
      return m;
    }
  } catch (e) { /* 读不到就当空表 */ }
  return {};
}

function _continentSeaMenu(ev, fam, seaUser) {
  const data = _continentData || {};
  const esc = _continentEsc;
  const effective = (data.seaMap && data.seaMap[fam]) || fam;
  const names = [];
  const push = n => { n = String(n || ''); if (n && names.indexOf(n) < 0) names.push(n); };
  (data.seaList || []).forEach(push);
  Object.keys(data.seaMap || {}).forEach(k => push(data.seaMap[k]));
  const rows = names.map(n =>
    '<button class="continent-pop-btn' + (n === effective ? ' is-current' : '') +
    '" data-sea-pick="' + esc(n) + '">' + esc(n) +
    (n === effective ? '（当前）' : '') + '</button>').join('');
  const isCustom = seaUser && Object.prototype.hasOwnProperty.call(seaUser, fam);
  const html =
    '<div class="continent-pop-title">「' + esc(fam) + '」归到哪片海域？</div>' +
    '<div class="continent-pop-desc">海域是岛的分组口径（细族是证据语言）。你的指派优先于内置默认，' +
    '保存后地图自动重算；「独立成海」把该族从默认海里拆出来单独成片。</div>' +
    '<div class="continent-pop-actions is-wrap">' + rows +
    '<button class="continent-pop-btn' + (effective === fam ? ' is-current' : '') +
    '" data-sea-pick="' + esc(fam) + '">⚓ 独立成海</button>' +
    (isCustom ? '<button class="continent-pop-btn is-danger" data-sea-reset>跟随默认</button>' : '') +
    '</div>' +
    '<div class="continent-pop-row"><input class="continent-pop-input" data-sea-new maxlength="16" placeholder="新海域名（如：光学与声学）"></div>' +
    '<div class="continent-pop-actions"><button class="continent-pop-btn" data-sea-new-save>归入新海域</button></div>';
  const el = _continentOpenPopover(html, ev.clientX, ev.clientY);
  if (!el || !el.querySelectorAll) return;
  el.querySelectorAll('[data-sea-pick]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentClosePopover();
      _continentAssignSea(fam, btn.getAttribute('data-sea-pick'));
    });
    _kact(btn);
  });
  const resetBtn = el.querySelector('[data-sea-reset]');
  if (resetBtn) {
    resetBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentClosePopover();
      _continentResetSea(fam);
    });
    _kact(resetBtn);
  }
  const saveNew = el.querySelector('[data-sea-new-save]');
  if (saveNew) {
    saveNew.addEventListener('click', e => {
      e.stopPropagation();
      const input = el.querySelector('[data-sea-new]');
      const name = String((input && input.value) || '').trim();
      if (!name) { _continentToast('海域名要有'); return; }
      _continentClosePopover();
      _continentAssignSea(fam, name);
    });
    _kact(saveNew);
  }
}

async function _continentCommitSeasKv(map, message) {
  if (phyIsReadonly()) { _continentToast('查阅模式：修改不保存'); return false; }
  try {
    const resp = await fetch(CONTINENT_SEAS_KV_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { map: map } }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    await _continentRefreshAfterFamilies();
    _continentToast(message);
    return true;
  } catch (err) {
    _continentToast('保存失败：' + (err && err.message || err));
    return false;
  }
}

async function _continentAssignSea(fam, sea) {
  sea = String(sea || '').trim();
  if (!fam || !sea) return;
  const map = Object.assign({}, await _continentFetchSeasKv());
  map[fam] = sea;
  await _continentCommitSeasKv(map, '「' + fam + '」已归入「' + sea + '」，地图已重算');
}

async function _continentResetSea(fam) {
  const map = Object.assign({}, await _continentFetchSeasKv());
  if (!Object.prototype.hasOwnProperty.call(map, fam)) return;
  delete map[fam];
  await _continentCommitSeasKv(map, '「' + fam + '」已恢复内置归属，地图已重算');
}

// 海域名修改：只改显示名，色槽与归类键不变（颜色跟规范名走，改名不换色）
function _continentRenameRegionMenu(ev, key) {
  const renames = (_continentRegionOverrides && _continentRegionOverrides.renames) || {};
  const before = Object.prototype.hasOwnProperty.call(renames, key) ? renames[key] : undefined;
  const esc = _continentEsc;
  const html =
    '<div class="continent-pop-title">海域改名</div>' +
    '<div class="continent-pop-row"><input class="continent-pop-input" data-rename-input' +
    ' value="' + esc(renames[key] || key) + '" maxlength="16" placeholder="' + esc(key) + '"></div>' +
    '<div class="continent-pop-actions">' +
      // 次操作（还原默认名）在左、主操作（保存）在右，且「保存」由 CSS 顶到行尾——
      // 于是只有「保存」一个按钮时（没改过名就没有还原按钮）它也停在同一个位置，
      // 不会一会儿左一会儿右。两个按钮都吃 pointerdown，DOM 顺序不影响可点性。
      (before !== undefined ? '<button class="continent-pop-btn is-quiet" data-rename-reset>还原默认名</button>' : '') +
      '<button class="continent-pop-btn" data-rename-save>保存</button>' +
    '</div>';
  const el = _continentOpenPopover(html, ev.clientX, ev.clientY);
  if (!el || !el.querySelectorAll) return;
  const input = el.querySelector('[data-rename-input]');
  if (input && input.focus) { try { input.focus(); } catch (e) { /* 容忍 */ } }
  const save = async name => {
    _continentClosePopover();
    const next = _continentCopyRegionOverrides();
    if (name) next.renames[key] = name;
    else delete next.renames[key];
    try {
      await _continentCommitRegionOverrides(next,
        { type: 'region', kind: 'rename', key: key, before: before });
      _continentToast('海域已改名（Ctrl+Z 可撤销）');
    } catch (err) {
      _continentToast('保存失败：' + (err && err.message || err));
    }
  };
  const saveBtn = el.querySelector('[data-rename-save]');
  if (saveBtn) {
    saveBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      save(input ? String(input.value || '').trim().slice(0, 16) : '');
    });
    _kact(saveBtn);  // T143 键盘可达
  }
  const resetBtn = el.querySelector('[data-rename-reset]');
  if (resetBtn) {
    resetBtn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      save('');
    });
    _kact(resetBtn);  // T143 键盘可达
  }
  if (input) input.addEventListener('keydown', e => {
    if (e.key === 'Enter') save(String(input.value || '').trim().slice(0, 16));
  });
}

// 海域换色（v8.13）：图例每行「换色」的落点。色相是海域唯一的颜色旋钮——海域板、
// 岸带岸线、岛底色、航线「跟海域色」全部由 --region-h 派生（CSS 一处写死），所以这里
// 只调色相、不引入第二套颜色变量，也就不可能「海域板一个色、岛底另一个色」。调色盘＝
// 内置 12 槽（与自动配色同一份色盘；已被别片海占用的槽带点标记，撞色仍允许——撞不撞
// 用户自己定）+ 滑块给色盘外的任意色相。落笔走同一份 KV 覆盖（colors:{规范键:色相}）
// 与同一条撤销栈；弹层**不自动关**（点着试色、背后地图即时变），「完成」或点场外收起。
const CONTINENT_HUE_STEP = 360 / CONTINENT_HUE_COUNT;
function _continentNormHue(hue) {
  // 先挡 null/undefined/空串：Number(null)===0（有限数！）——否则「还原默认色」（传 null）
  // 会被归成色相 0，复位变成换成红色系。数字 0 是合法色相，只有「没有值」才返回 null
  if (hue === null || hue === undefined || hue === '') return null;
  const n = Number(hue);
  if (!Number.isFinite(n)) return null;
  return ((Math.round(n) % 360) + 360) % 360;
}
function _continentColorRegionMenu(ev, key) {
  const info = _continentRegionInfo || {};
  const defaultHue = _continentRegionHue(key, info.domainList);
  const table = (_continentRegionOverrides && _continentRegionOverrides.colors) || {};
  const hasOverride = Object.prototype.hasOwnProperty.call(table, key);
  let current = hasOverride ? _continentNormHue(table[key]) : defaultHue;
  if (current === null || current === undefined) current = defaultHue;
  const before = hasOverride ? current : undefined;   // 撤销栈口径：无覆盖时 before=undefined
  const esc = _continentEsc;
  // 槽占用：别片海（含自动配色算出来的）已经用的色相 → 槽上点一枚标记，撞色时可提示
  const usedBy = {};
  (info.regions || []).forEach(r => {
    if (!r || r.key === key) return;
    const hue = _continentNormHue(r.hue);
    if (hue === null) return;                         // 灰档（合并区「其他」）不占槽
    usedBy[hue] = r.name || r.key;
  });
  const cells = [];
  for (let i = 0; i < CONTINENT_HUE_COUNT; i++) {
    const hue = Math.round(i * CONTINENT_HUE_STEP) % 360;
    const who = usedBy[hue];
    cells.push('<button class="continent-color-cell' + (hue === current ? ' is-cur' : '') +
      (who ? ' is-taken' : '') + '" data-cell-hue="' + hue + '" style="--cell-h:' + hue + '"' +
      ' title="用这个色相' + (who ? '（「' + esc(who) + '」已经用它）' : '') + '"></button>');
  }
  const html =
    '<div class="continent-pop-title">海域换色</div>' +
    '<div class="continent-pop-desc">色相是这片海唯一的颜色旋钮：海域板、岸带岸线、岛底、' +
      '航线「跟海域色」都跟着它变。归类与布局不变，写进大陆记忆；Ctrl+Z 可撤销。</div>' +
    '<div class="continent-color-grid">' + cells.join('') + '</div>' +
    '<div class="continent-color-row">' +
      '<input type="range" class="continent-color-range" data-color-range min="0" max="359" step="1"' +
        ' value="' + current + '" title="任意色相（0–359）">' +
      '<span class="continent-color-preview" data-color-preview style="--cell-h:' + current + '"></span>' +
      '<span class="continent-color-val" data-color-val>' + current + '°</span>' +
    '</div>' +
    '<div class="continent-pop-actions">' +
      // 常驻渲染、没改过时 hidden：改完色当场就能还原，不必重开弹层（重开才出现＝白等一步）
      '<button class="continent-pop-btn is-quiet" data-color-reset' +
        (hasOverride ? '' : ' hidden') + '>还原默认色</button>' +
      '<button class="continent-pop-btn" data-color-done>完成</button>' +
    '</div>';
  const el = _continentOpenPopover(html, ev.clientX, ev.clientY);
  if (!el || !el.querySelectorAll) return;
  // 弹层自己的「当前」标记/预览就地刷新：大陆重渲不碰它（弹层在 layer 上，不在图例里）
  const paint = hue => {
    const at = _continentNormHue(hue);
    el.querySelectorAll('[data-cell-hue]').forEach(cell => {
      cell.classList.toggle('is-cur', Number(cell.getAttribute('data-cell-hue')) === at);
    });
    const range = el.querySelector('[data-color-range]');
    const preview = el.querySelector('[data-color-preview]');
    const val = el.querySelector('[data-color-val]');
    if (range) range.value = String(at);
    if (preview) preview.style.setProperty('--cell-h', String(at));
    if (val) val.textContent = at + '°';
  };
  // 「还原默认色」的可见性跟生效态走（落笔后可能从「没改过」变成「改过」，反之亦然）
  const syncReset = () => {
    const btn = el.querySelector('[data-color-reset]');
    if (!btn) return;
    const live = (_continentRegionOverrides && _continentRegionOverrides.colors) || {};
    btn.hidden = !Object.prototype.hasOwnProperty.call(live, key);
  };
  const after = hue => { paint(hue); syncReset(); };
  const pick = hue => _continentApplyRegionColor(key, hue, before, after);
  el.querySelectorAll('[data-cell-hue]').forEach(cell => {
    cell.addEventListener('pointerdown', e => {
      e.stopPropagation();
      pick(Number(cell.getAttribute('data-cell-hue')));
    });
    _kact(cell);  // T143 键盘可达
  });
  const range = el.querySelector('[data-color-range]');
  if (range) {
    // 拖动只刷预览（每次落笔都要重渲大陆，逐帧落笔会把拖动拖死）；松手才落笔
    range.addEventListener('input', () => paint(Number(range.value)));
    range.addEventListener('change', () => pick(Number(range.value)));
  }
  const reset = el.querySelector('[data-color-reset]');
  if (reset) {
    reset.addEventListener('pointerdown', e => {
      e.stopPropagation();
      pick(null);   // 还原＝删覆盖，回确定性色槽（不是写死一个「默认色」）
    });
    _kact(reset);  // T143 键盘可达
  }
  const done = el.querySelector('[data-color-done]');
  if (done) {
    done.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentClosePopover();
    });
    _kact(done);  // T143 键盘可达
  }
}

// 落笔：写覆盖 → 生效 → 弹层就地回读（复位走算法回默认槽，不缓存「原色」）
async function _continentApplyRegionColor(key, hue, before, paint) {
  const info = _continentRegionInfo || {};
  const at = _continentNormHue(hue);
  const next = _continentCopyRegionOverrides();
  if (at === null) delete next.colors[key];
  else next.colors[key] = at;
  try {
    await _continentCommitRegionOverrides(next,
      { type: 'region', kind: 'color', key: key, before: before });
    const table = (_continentRegionOverrides && _continentRegionOverrides.colors) || {};
    const now = Object.prototype.hasOwnProperty.call(table, key)
      ? table[key] : _continentRegionHue(key, info.domainList);
    if (typeof paint === 'function') paint(now);
    // 撞色不拦（用户自己定），但说一声：别片海已经用了这个色相
    const clash = at === null ? null
      : ((info.regions || []).find(r => r.key !== key && _continentNormHue(r.hue) === at) || null);
    _continentToast(at === null
      ? '海域已还原默认色（Ctrl+Z 可撤销）'
      : '海域已换色' + (clash ? '——和「' + (clash.name || clash.key) + '」同色了' : '') +
        '（Ctrl+Z 可撤销）');
  } catch (err) {
    _continentToast('保存失败：' + (err && err.message || err));
  }
}

// 待确认清单（疑似/未归类岛）：每行「岛名 → 最优猜测（置信度）」+ 快捷指派——「不确定
// 也要可见」的落点，机器不确定的事交给人一锤定音。v7.1b 起，Φ 归类跑出的建议（新领域
// 提名 / 归并组）也落在这里等确认——模型只建议，落笔权永远在用户。
// L1（2026-10-23）起加「未归类（候选）」一节：弃权岛（domain=null）把候选摊开列出，
// 每座岛带「指派海域」直达钮——与低置信岛共用 _continentDomainMenu/_continentAssignRegion。
// L3（同日）再加两件：① 行首标「疑似」（三态里的 light，与老口径的低置信同列）；
// ②「你的指派可以变成一个族」一节——同一名字被 ≥2 座岛指过（后端 familyProposals），
// 用户点「建成族」才写族表 KV（机器只提议，落笔在用户）。
function _continentPendingPopover(ev) {
  const info = _continentRegionInfo || {};
  const pending = info.pending || [];
  const clusterBySid = {};
  ((_continentData && _continentData.clusters) || []).forEach(c => {
    clusterBySid[c.sessionId] = c;
  });
  const unclassified = (info.neutral || []).map(sid => clusterBySid[sid])
    .filter(c => c && (c.domains || []).length);
  const proposals = ((_continentData && _continentData.familyProposals) || [])
    .filter(p => p && p.name);
  const esc = _continentEsc;
  const rows = pending.map(p =>
    '<div class="continent-pop-row">' +
    '<span class="continent-pop-row-text">' + esc(p.title || p.sid) +
    ' <span class="continent-pop-reason">疑似 ' + esc(p.domain) + '（' +
    Math.round((Number(p.conf) || 0) * 100) + '%）</span></span>' +
    '<button class="continent-pop-btn is-quiet" data-pending-sid="' + esc(p.sid) + '">指派领域</button>' +
    '</div>').join('');
  const unclassRows = unclassified.map(c =>
    '<div class="continent-pop-row">' +
    '<span class="continent-pop-row-text">' + esc(c.title || c.sessionId) +
    ' <span class="continent-pop-reason">候选：' + (c.domains || []).slice(0, 2).map(d =>
      esc(((d && d.name) || '?') + ' ' + Math.round((Number(d && d.p) * 100) || 0) + '%')
    ).join(' · ') + '</span></span>' +
    '<button class="continent-pop-btn is-quiet" data-unclass-sid="' + esc(c.sessionId) + '">指派海域</button>' +
    '</div>').join('');
  const sug = _continentGateSuggestions;
  let sugHtml = '';
  if (sug) {
    const mergeRows = (sug.merges || []).map((m, i) =>
      '<div class="continent-pop-row">' +
      '<span class="continent-pop-row-text">Φ 说这几张是一回事：<b>' + esc(m.name) + '</b>' +
      ' <span class="continent-pop-reason">' + (m.titles || []).map(esc).join(' / ') + '</span></span>' +
      '<button class="continent-pop-btn" data-adopt="' + i + '">采纳进族表</button>' +
      '</div>').join('');
    const newRows = (sug.newDomains || []).length
      ? '<div class="continent-pop-desc">名单缺领域：' + sug.newDomains.map(esc).join('、') +
        '——领域名单是固定的，可在顶栏「族表」里补（补完旧打标自动作废重打）。</div>'
      : '';
    sugHtml = '<div class="continent-pop-title" style="margin-top:6px">Φ 的建议（待你确认）</div>' + mergeRows + newRows;
  }
  const unclassHtml = unclassified.length
    ? '<div class="continent-pop-title" style="margin-top:6px">未归类 ' + unclassified.length +
      ' 座岛（候选）</div>' +
      '<div class="continent-pop-desc">这些岛的证据不成立（份额/边际/一致率都不够）——机器不给名字，' +
      '候选摊开给你看；指派后立刻上色（Ctrl+Z 可撤销），也可对它们跑一次「Φ 归类」。</div>' +
      unclassRows
    : '';
  // L3 指派反哺：同一名字被 ≥2 座岛指过 → 提议建族（词条由后端从这些岛的标题里提炼）
  const proposalRows = proposals.map((p, i) =>
    '<div class="continent-pop-row">' +
    '<span class="continent-pop-row-text">「' + esc(p.name) + '」' +
    ' <span class="continent-pop-reason">' + (Number(p.count) || 0) + ' 座岛指到了这里：' +
      (p.islands || []).slice(0, 3).map(x => esc((x && x.title) || (x && x.sid) || '')).join(' / ') +
    '</span><br><span class="continent-pop-reason">词条：' +
      ((p.terms || []).map(esc).join('、') || '（无）') + '</span></span>' +
    '<button class="continent-pop-btn" data-proposal-create="' + i + '">建成族</button>' +
    '<button class="continent-pop-btn is-quiet" data-proposal-dismiss="' + i + '">不要</button>' +
    '</div>').join('');
  const proposalHtml = proposals.length
    ? '<div class="continent-pop-title" style="margin-top:6px">你的指派可以变成一个族</div>' +
      '<div class="continent-pop-desc">同一个名字你已经在 ≥2 座岛上指过了——词表接不住这些卡，' +
      '把它们建成一个族，以后同题材的新岛会自动归进来（写进族表，机器不自动落笔）。</div>' +
      proposalRows
    : '';
  const html =
    '<div class="continent-pop-title">待确认 ' + (pending.length + unclassified.length) + ' 座岛</div>' +
    '<div class="continent-pop-desc">疑似＝机器给了名字但证据不够硬（图上淡色＋「?」）；未归类＝证据不成立、' +
    '不硬贴标签。点一行指派，立刻上色（Ctrl+Z 可撤销）。</div>' +
    (rows || '<div class="continent-pop-desc">暂时没有疑似的岛。</div>') +
    unclassHtml +
    proposalHtml +
    sugHtml;
  const el = _continentOpenPopover(html, ev.clientX, ev.clientY);
  if (!el || !el.querySelectorAll) return;
  el.querySelectorAll('[data-proposal-create]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      const p = proposals[Number(btn.getAttribute('data-proposal-create'))];
      if (p) _continentCreateFamilyFromProposal(p);
    });
    _kact(btn);  // T143 键盘可达
  });
  el.querySelectorAll('[data-proposal-dismiss]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      const p = proposals[Number(btn.getAttribute('data-proposal-dismiss'))];
      if (p) _continentDismissProposal(p);
    });
    _kact(btn);  // T143 键盘可达
  });
  el.querySelectorAll('[data-pending-sid]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentDomainMenu(e, btn.getAttribute('data-pending-sid'));
    });
    _kact(btn);  // T143 键盘可达
  });
  el.querySelectorAll('[data-unclass-sid]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      _continentDomainMenu(e, btn.getAttribute('data-unclass-sid'));
    });
    _kact(btn);  // T143 键盘可达
  });
  el.querySelectorAll('[data-adopt]').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.stopPropagation();
      const m = (_continentGateSuggestions && _continentGateSuggestions.merges || [])
        [Number(btn.getAttribute('data-adopt'))];
      if (m) _continentAdoptGateMerge(m);
    });
    _kact(btn);  // T143 键盘可达
  });
}

// L3 指派反哺·落笔：提案建成族（写 continent_families，走既有族表 KV 通道）。
// 三件事都按既有纪律办：写前重读（别覆盖期间别处落的族）、查重与上限先挡、
// 查阅态拦下。词条来自后端从这些岛标题里提炼的干净词条——用户不点头就不落笔。
async function _continentCreateFamilyFromProposal(p) {
  if (!p || !p.name) return;
  if (phyIsReadonly()) { _continentToast('查阅模式：建族要写对方的族表，不可用'); return; }
  const terms = (p.terms || []).filter(t => typeof t === 'string' && t.length >= 2);
  if (!terms.length) { _continentToast('这条提议没有可用词条——去「族表」里手动建更稳'); return; }
  try {
    let list = [];
    try {
      const r = await fetch(CONTINENT_FAMILIES_KV_API, { cache: 'no-cache' });
      if (r.ok) {
        const j = await r.json();
        const v = j && j.value;
        list = _continentFamilyNormalizeList(
          (v && Array.isArray(v.families)) ? v.families : (Array.isArray(v) ? v : []));
      }
    } catch (e) { /* 读不到就当空表：下面的查重只剩本地这一份，服务端仍会归一 */ }
    if (list.some(f => f.canonical === p.name)) {
      _continentToast('已有同名族——地图刷新后就能看到它'); return;
    }
    if (list.length >= CONTINENT_FAMILY_LIMIT) {
      _continentToast('族表上限 ' + CONTINENT_FAMILY_LIMIT + ' 个'); return;
    }
    const entry = { canonical: p.name,
                    terms: terms.slice(0, CONTINENT_FAMILY_TERMS_MAX), source: 'user' };
    const resp = await fetch(CONTINENT_FAMILIES_KV_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { families: list.concat([entry]) } }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    _continentClosePopover();
    await _continentRefreshAfterFamilies();
    _continentToast('已建成族「' + p.name + '」，地图已重算');
  } catch (err) {
    _continentToast('保存失败：' + (err && err.message || err));
  }
}

// L3 指派反哺·拒绝：记进 continent_family_suggestions.dismissed（键 region:<名字>），
// 与补词/新族候选同一条「防骚扰」记性——证据没长出来（islands 数不长）就不再提。
async function _continentDismissProposal(p) {
  if (!p || !p.name) return;
  if (phyIsReadonly()) { _continentToast('查阅模式：拒绝记录不会写进对方账号'); return; }
  try {
    let state = {};
    try {
      const r = await fetch(CONTINENT_FAMILY_SUGGEST_KV_API, { cache: 'no-cache' });
      if (r.ok) {
        const j = await r.json();
        const v = j && j.value;
        if (v && typeof v === 'object') state = v;
      }
    } catch (e) { /* 读不到就当空记录 */ }
    const dismissed = (state.dismissed && typeof state.dismissed === 'object')
      ? state.dismissed : (state.dismissed = {});
    dismissed[p.key || ('region:' + p.name)] =
      { islands: Number(p.count) || 0, at: Date.now() };
    const resp = await fetch(CONTINENT_FAMILY_SUGGEST_KV_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: Object.assign({ version: 1 }, state) }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    _continentClosePopover();
    await _continentRefreshAfterFamilies();
    _continentToast('已记住：岛再多也不会再提这条（族表里还能手动建）');
  } catch (err) {
    _continentToast('记录失败：' + (err && err.message || err));
  }
}

function _continentCopyRegionOverrides() {
  const src = _continentRegionOverrides || {};
  const renames = {}, assign = {}, colors = {};
  Object.keys(src.renames || {}).forEach(k => { renames[k] = src.renames[k]; });
  Object.keys(src.assign || {}).forEach(k => { assign[k] = src.assign[k]; });
  // v8.13 换色：键＝规范领域键，值＝0–359 色相整数（脏值在载入与生效两端各兜一次）
  Object.keys(src.colors || {}).forEach(k => {
    const hue = _continentNormHue(src.colors[k]);   // 归一化只此一份（空值/脏值都当没写）
    if (hue !== null) colors[k] = hue;
  });
  return { renames: renames, assign: assign, colors: colors };
}

async function _continentLoadRegionOverrides() {
  try {
    const resp = await fetch(CONTINENT_REGIONS_API, { cache: 'no-cache' });
    if (!resp.ok) return;
    const data = await resp.json();
    const v = (data && data.value) || {};
    const rawColors = (v && typeof v.colors === 'object' && !Array.isArray(v.colors)) ? v.colors : {};
    const colors = {};
    Object.keys(rawColors).forEach(k => {
      // 手改过 KV 的库也吃得下：空值/非数当没写，负数/超界取模（别把 --region-h 写成 NaN）
      const hue = _continentNormHue(rawColors[k]);
      if (hue !== null) colors[k] = hue;
    });
    _continentRegionOverrides = {
      renames: (v && typeof v.renames === 'object' && !Array.isArray(v.renames)) ? v.renames : {},
      assign: (v && typeof v.assign === 'object' && !Array.isArray(v.assign)) ? v.assign : {},
      colors: colors,
    };
  } catch (e) { /* 查空是正常路径：没写过就是空覆盖 */ }
}

async function _continentCommitRegionOverrides(next, undoEntry) {
  // 查阅态：跳过落盘（会被 fetch 闸 403），继续走本地镜像——挪岛/改名在内存生效、
  // 撤销栈照常，刷新即失；_continentAssignRegion 的纠正信号随后自行短路
  if (!phyIsReadonly()) {
    const resp = await fetch(CONTINENT_REGIONS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: next }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
  } else {
    _continentReadonlyNudge('查阅模式：海域调整只在本次浏览内生效，不会保存');
  }
  if (undoEntry) _continentEdgeUndo.push(undoEntry);
  _continentRegionOverrides = next;
  _continentLegendFocus = '';  // 分组可能变了，聚焦态不作数
  if (_continentOpen && _continentData) _continentRender(_continentData);  // 归属变了 → 重排重渲
  _continentUpdateTools();
}

// 撤销「海域操作」：assign 的 before=undefined 表示原本没有覆盖（撤销=删键）；
// rename 的 before=undefined 表示原本用默认名（撤销=删改名）
async function _continentUndoRegionOp(op) {
  const next = _continentCopyRegionOverrides();
  if (op.kind === 'assign') {
    if (op.before === undefined || op.before === null) delete next.assign[op.sid];
    else next.assign[op.sid] = op.before;
  } else if (op.kind === 'rename') {
    if (op.before === undefined || op.before === null) delete next.renames[op.key];
    else next.renames[op.key] = op.before;
  } else if (op.kind === 'color') {
    // 与改名同口径：before=undefined＝原本没覆盖（撤销=删键，回确定性色槽）
    if (op.before === undefined || op.before === null) delete next.colors[op.key];
    else next.colors[op.key] = op.before;
  }
  await _continentCommitRegionOverrides(next);
}

