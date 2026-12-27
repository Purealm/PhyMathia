// @ts-check
// ====== 振动模板运行时（spring / pendulum，会被 String() 嵌进 iframe）======
// 只依赖 SPEC、evalExpr、VZ_WORDS 与浏览器全局。周期/能量由模板算，不让模型填。
function _vizSpecOscRuntime() {
  var canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('vzCanvas'));
  if (!canvas) return;
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  var wrap = /** @type {HTMLElement} */ (canvas.parentNode);
  var legend = document.getElementById('vzLegend');
  var controls = document.getElementById('vzControls');
  var readouts = document.getElementById('vzReadouts');
  // @ts-ignore -- iframe 注入
  var WORDS = (typeof VZ_WORDS === 'object' && VZ_WORDS) ? VZ_WORDS : {};
  var FALLBACK_PALETTE = ['#2f6fed', '#e0563f', '#1f9d74', '#8a5cf6', '#d08a00', '#0f8fa8'];
  // @ts-ignore -- iframe 注入
  var kind = (SPEC.model && SPEC.model.kind) === 'pendulum' ? 'pendulum' : 'spring';
  var params = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { params[p.id] = Number(p.value); });

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // 画布底：优先用主题的上下渐变 token（家族差异在 viz-theme.js），缺 token 时退回纯色面板。
  function fillCanvasBg(w, h) {
    var top = css('--vz-canvas-top', '');
    var bot = css('--vz-canvas-bot', '');
    if (top && bot) {
      var g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, top);
      g.addColorStop(1, bot);
      ctx.fillStyle = g;
    } else {
      ctx.fillStyle = css('--vz-panel', '#fff');
    }
    ctx.fillRect(0, 0, w, h);
  }
  function css(name, fallback) {
    var v = '';
    try { v = getComputedStyle(document.body).getPropertyValue(name) || ''; } catch (e) {}
    v = String(v).trim();
    return v || fallback || '';
  }
  function paletteColor(index) {
    return css('--vz-series-' + (index % 6 + 1), FALLBACK_PALETTE[index % FALLBACK_PALETTE.length]);
  }
  function font(size, weight) {
    return (weight ? weight + ' ' : '') + size + 'px ' + css('--vz-font-ui', 'system-ui,sans-serif');
  }
  function fmt(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    var d = (digits == null ? 3 : digits);
    if (Math.abs(v) >= 1000 || (Math.abs(v) > 0 && Math.abs(v) < 0.001)) return v.toExponential(2);
    return String(Number(v.toFixed(d)));
  }
  function fmtAny(v, digits) { return typeof v === 'string' ? v : fmt(v, digits); }
  function num(id, fallback) {
    var v = Number(params[id]);
    return isFinite(v) ? v : fallback;
  }
  function resize() {
    var w = Math.max(240, wrap.clientWidth || 600);
    var h = Math.max(220, canvas.clientHeight || 360);
    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: w, h: h };
  }
  function derivedValues() {
    var vars = {};
    Object.keys(params).forEach(function (k) { vars[k] = params[k]; });
    // @ts-ignore -- iframe 注入
    (SPEC.derived || []).forEach(function (d) {
      if (!d || !d.id) return;
      if (d.expr) {
        // @ts-ignore -- iframe 注入
        try { vars[d.id] = evalExpr(d.expr, vars); } catch (e) { vars[d.id] = NaN; }
      } else {
        vars[d.id] = Number(d.value);
      }
    });
    return vars;
  }
  function drawArrow(x1, y1, x2, y2, color, width, dashed, head) {
    var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy);
    if (!isFinite(len) || len < 0.5) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width || 2;
    ctx.setLineDash(dashed ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);
    var h = Math.min(head || 10, len * 0.45);
    var a = Math.atan2(dy, dx);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - h * Math.cos(a - 0.42), y2 - h * Math.sin(a - 0.42));
    ctx.lineTo(x2 - h * Math.cos(a + 0.42), y2 - h * Math.sin(a + 0.42));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  var DEFS = {
    spring: [
      { id: 'm', label: '质量', unit: 'kg', min: 0.2, max: 5, step: 0.1, value: 1 },
      { id: 'k', label: '劲度系数', unit: 'N/m', min: 0.5, max: 20, step: 0.1, value: 4 },
      { id: 'x0', label: '初始位移', unit: 'm', min: -1, max: 1, step: 0.01, value: 0.3 },
      { id: 'v0', label: '初始速度', unit: 'm/s', min: -2, max: 2, step: 0.05, value: 0 },
      { id: 'zeta', label: '阻尼比', unit: '', min: 0, max: 2, step: 0.02, value: 0 }
    ],
    pendulum: [
      { id: 'm', label: '摆球质量', unit: 'kg', min: 0.2, max: 5, step: 0.1, value: 1 },
      { id: 'L', label: '摆长', unit: 'm', min: 0.3, max: 3, step: 0.05, value: 1 },
      { id: 'g', label: '重力加速度', unit: 'm/s²', min: 1, max: 20, step: 0.1, value: 9.8 },
      { id: 'theta0', label: '初始角', unit: '°', min: -80, max: 80, step: 1, value: 20 },
      { id: 'omega0', label: '初始角速度', unit: 'rad/s', min: -2, max: 2, step: 0.05, value: 0 },
      { id: 'zeta', label: '阻尼比', unit: '', min: 0, max: 2, step: 0.02, value: 0 }
    ]
  };
  var defs = DEFS[kind];
  var declared = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { declared[p.id] = p; });
  defs.forEach(function (d) {
    var p = declared[d.id];
    if (p) {
      if (isFinite(Number(p.value))) d.value = Number(p.value);
      if (isFinite(Number(p.min)) && isFinite(Number(p.max)) && Number(p.min) < Number(p.max)) {
        d.min = Number(p.min);
        d.max = Number(p.max);
      }
      if (isFinite(Number(p.step)) && Number(p.step) > 0) d.step = Number(p.step);
      if (typeof p.label === 'string' && p.label) d.label = p.label;
      if (typeof p.unit === 'string') d.unit = p.unit;
    }
    params[d.id] = d.value;
  });

  function zeta() { return Math.max(0, Math.min(2, num('zeta', 0))); }
  function omega0() {
    return kind === 'spring'
      ? Math.sqrt(Math.max(1e-9, num('k', 4) / Math.max(1e-9, num('m', 1))))
      : Math.sqrt(Math.max(1e-9, num('g', 9.8) / Math.max(1e-9, num('L', 1))));
  }
  function springState(t) {
    var m = Math.max(1e-9, num('m', 1));
    var k = Math.max(1e-9, num('k', 4));
    var w0 = Math.sqrt(k / m);
    var z = zeta();
    var x0 = num('x0', 0);
    var v0 = num('v0', 0);
    var x, v;
    if (z < 1 - 1e-6) {
      var wd = w0 * Math.sqrt(1 - z * z);
      var a = z * w0;
      var C = x0;
      var D = (v0 + a * x0) / wd;
      var e = Math.exp(-a * t);
      var c = Math.cos(wd * t);
      var s = Math.sin(wd * t);
      x = e * (C * c + D * s);
      v = e * ((-a * C + D * wd) * c + (-a * D - C * wd) * s);
    } else if (z <= 1 + 1e-6) {
      var e2 = Math.exp(-w0 * t);
      x = e2 * (x0 + (v0 + w0 * x0) * t);
      v = e2 * ((v0 + w0 * x0) - w0 * (x0 + (v0 + w0 * x0) * t));
    } else {
      var r1 = -z * w0 + w0 * Math.sqrt(z * z - 1);
      var r2 = -z * w0 - w0 * Math.sqrt(z * z - 1);
      var C1 = (v0 - r2 * x0) / (r1 - r2);
      var C2 = x0 - C1;
      x = C1 * Math.exp(r1 * t) + C2 * Math.exp(r2 * t);
      v = C1 * r1 * Math.exp(r1 * t) + C2 * r2 * Math.exp(r2 * t);
    }
    return { x: x, v: v, t: t };
  }
  var state = { t: 0, theta: 0, omega: 0 };
  function pendReset() {
    state.t = 0;
    state.theta = num('theta0', 20) * Math.PI / 180;
    state.omega = num('omega0', 0);
  }
  function pendulumState(t) {
    if (t < state.t - 1e-9) pendReset();
    var g = Math.max(1e-9, num('g', 9.8));
    var L = Math.max(1e-9, num('L', 1));
    var z = zeta();
    var w0 = Math.sqrt(g / L);
    var target = t;
    var h = 1 / 240;
    var guard = 0;
    function acc(th, om) { return -(g / L) * Math.sin(th) - 2 * z * w0 * om; }
    while (state.t < target - 1e-9 && guard < 4000) {
      guard++;
      var dt = Math.min(h, target - state.t);
      var th = state.theta;
      var om = state.omega;
      var k1t = om, k1o = acc(th, om);
      var k2t = om + 0.5 * dt * k1o, k2o = acc(th + 0.5 * dt * k1t, om + 0.5 * dt * k1o);
      var k3t = om + 0.5 * dt * k2o, k3o = acc(th + 0.5 * dt * k2t, om + 0.5 * dt * k2o);
      var k4t = om + dt * k3o, k4o = acc(th + dt * k3t, om + dt * k3o);
      state.theta = th + dt / 6 * (k1t + 2 * k2t + 2 * k3t + k4t);
      state.omega = om + dt / 6 * (k1o + 2 * k2o + 2 * k3o + k4o);
      state.t += dt;
    }
    return { x: state.theta, v: state.omega, t: target };
  }
  function currentState() { return kind === 'spring' ? springState(state.t) : pendulumState(state.t); }
  function energyOf(s) {
    if (kind === 'spring') {
      return { kinetic: 0.5 * num('m', 1) * s.v * s.v, potential: 0.5 * num('k', 4) * s.x * s.x };
    }
    var L = Math.max(1e-9, num('L', 1));
    return {
      kinetic: 0.5 * num('m', 1) * Math.pow(L * s.v, 2),
      potential: num('m', 1) * num('g', 9.8) * L * (1 - Math.cos(s.x))
    };
  }
  function initialState() {
    return kind === 'spring'
      ? springState(0)
      : { x: num('theta0', 20) * Math.PI / 180, v: num('omega0', 0), t: 0 };
  }
  function exactPendulumPeriod() {
    var L = Math.max(1e-9, num('L', 1));
    var g = Math.max(1e-9, num('g', 9.8));
    var th = Math.abs(num('theta0', 20)) * Math.PI / 180;
    var k = Math.sin(th / 2);
    var a = 1, b = Math.sqrt(Math.max(0, 1 - k * k));
    for (var i = 0; i < 24 && Math.abs(a - b) > 1e-12; i++) {
      var aa = (a + b) / 2;
      b = Math.sqrt(a * b);
      a = aa;
    }
    return 4 * Math.sqrt(L / g) * (Math.PI / (2 * a));
  }
  function periodInfo() {
    var w0 = omega0();
    var z = zeta();
    var category = z < 1 - 1e-6 ? 'under' : (z <= 1 + 1e-6 ? 'critical' : 'over');
    if (kind === 'spring') {
      var T = category === 'under' ? 2 * Math.PI / (w0 * Math.sqrt(1 - z * z)) : NaN;
      return { period: T, small: NaN, frequency: isFinite(T) ? 1 / T : NaN, category: category };
    }
    var small = 2 * Math.PI / w0;
    var period = NaN;
    if (z < 1e-9 && Math.abs(num('omega0', 0)) < 1e-9) period = exactPendulumPeriod();
    else if (category === 'under') period = 2 * Math.PI / (w0 * Math.sqrt(1 - z * z));
    return { period: period, small: small, frequency: isFinite(period) ? 1 / period : NaN, category: category };
  }
  function dampingLabel(c) {
    if (zeta() < 1e-9) return WORDS.undamped || '无阻尼';
    if (c === 'under') return WORDS.underdamped || '欠阻尼';
    if (c === 'critical') return WORDS.critical || '临界阻尼';
    return WORDS.overdamped || '过阻尼';
  }

  var playing = false;
  var raf = 0;
  var last = 0;
  var trail = [];
  var ripples = [];
  var phase = [];
  var lastDir = 0;
  var reduceMotion = false;
  try { reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}
  if (kind === 'pendulum') pendReset();

  function buildControls() {
    if (!controls) return;
    controls.innerHTML = '';
    defs.forEach(function (p) {
      var row = document.createElement('label');
      row.className = 'vz-control';
      var head = document.createElement('span');
      head.className = 'vz-control-head';
      head.innerHTML = '<b data-vz-field="parameters.' + escapeHtml(p.id) + '.label">' + escapeHtml(p.label) + '</b>' +
        (p.unit ? ' <em>(' + escapeHtml(p.unit) + ')</em>' : '') +
        ' <code>' + escapeHtml(p.id) + '</code>';
      var out = document.createElement('output');
      out.textContent = fmt(params[p.id], 3);
      var input = document.createElement('input');
      input.type = 'range';
      input.min = String(p.min);
      input.max = String(p.max);
      input.step = String(p.step);
      input.value = String(params[p.id]);
      input.setAttribute('aria-label', p.label);
      input.setAttribute('data-vz-field', 'parameters.' + p.id + '.value');
      input.addEventListener('input', function () {
        params[p.id] = Number(input.value);
        out.textContent = fmt(params[p.id], 3);
        resetSim();
      });
      var line = document.createElement('span');
      line.className = 'vz-control-line';
      line.appendChild(input);
      line.appendChild(out);
      row.appendChild(head);
      row.appendChild(line);
      controls.appendChild(row);
    });
  }
  function readoutHtml(key, label, unit, value, cls, primary, badge) {
    return '<div class="vz-readout' + (cls || '') + (primary ? ' is-primary' : '') + '">' +
      (badge ? '<i class="vz-ro-badge" data-ro-badge="' + escapeHtml(key) + '">' + escapeHtml(badge) + '</i>' : '') +
      '<span>' + escapeHtml(label) + '</span><b data-ro="' + key + '">' +
      fmtAny(value, 3) + '</b><em>' + escapeHtml(unit || '') + '</em></div>';
  }
  // 读数按物理量固定语义色（动能青 / 势能紫 / 总能量琥珀），与主题 --vz-sem-* 对应。
  function roSem(label) {
    var s = String(label || '');
    if (s.indexOf('动能') >= 0) return ' ro-kinetic';
    if (s.indexOf('势能') >= 0) return ' ro-potential';
    if (/机械能|总能量/.test(s)) return ' ro-total';
    return '';
  }
  var roSynced = false;
  function buildReadouts() {
    if (!readouts) return;
    var info = periodInfo();
    var e0 = energyOf(initialState());
    var html = '';
    html += readoutHtml('period', WORDS.period || '周期', 's', info.period, '', true, dampingLabel(info.category));
    if (kind === 'pendulum') html += readoutHtml('small', WORDS.smallAnglePeriod || '小角周期', 's', info.small);
    html += readoutHtml('frequency', WORDS.frequency || '频率', 'Hz', info.frequency);
    html += readoutHtml('damping', WORDS.dampingState || '阻尼状态', '', dampingLabel(info.category));
    html += readoutHtml('initialEnergy', WORDS.initialEnergy || '初始机械能', 'J', e0.kinetic + e0.potential, ' ro-total');
    html += readoutHtml('kinetic', WORDS.kinetic || '当前动能', 'J', 0, ' ro-kinetic');
    html += readoutHtml('potential', WORDS.potential || '当前势能', 'J', 0, ' ro-potential');
    html += readoutHtml('totalEnergy', WORDS.totalEnergy || '当前机械能', 'J', 0, ' ro-total');
    // @ts-ignore -- iframe 注入
    (SPEC.readouts || []).forEach(function (r, i) {
      html += '<div class="vz-readout' + roSem(r.label) + '"><span data-vz-field="readouts.' + i + '.label">' +
        escapeHtml(r.label) + '</span><b data-vz-field="readouts.' + i + '.value" data-ro-custom="' + i +
        '">—</b><em>' + escapeHtml(r.unit || '') + '</em></div>';
    });
    readouts.innerHTML = html;
    roSynced = false;
    updateReadouts(currentState(), true);
  }
  function setRo(key, value, flash) {
    if (!readouts) return;
    var el = readouts.querySelector('[data-ro="' + key + '"]');
    if (!el) return;
    var text = fmtAny(value, 3);
    if (el.textContent === text) return;
    el.textContent = text;
    // 只在参数驱动的整表刷新时闪；播放中的动能/势能每帧都变，闪会变成常亮。
    if (flash && roSynced && el.parentNode) {
      var card = /** @type {HTMLElement} */ (el.parentNode);
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
    }
  }
  function updateReadouts(s, full) {
    if (!readouts) return;
    if (full) {
      var info = periodInfo();
      var e0 = energyOf(initialState());
      setRo('period', info.period, true);
      setRo('small', info.small, true);
      setRo('frequency', info.frequency, true);
      setRo('damping', dampingLabel(info.category), true);
      setRo('initialEnergy', e0.kinetic + e0.potential, true);
      var badge = readouts.querySelector('[data-ro-badge="period"]');
      if (badge) badge.textContent = dampingLabel(info.category);
      var vars = derivedValues();
      // @ts-ignore -- iframe 注入
      (SPEC.readouts || []).forEach(function (r, i) {
        var el = readouts.querySelector('[data-ro-custom="' + i + '"]');
        if (!el) return;
        var value;
        // @ts-ignore -- iframe 注入
        if (r.expr) { try { value = evalExpr(r.expr, vars); } catch (e) { value = NaN; } }
        else value = Number(r.value);
        var text = fmt(value, r.digits);
        if (el.textContent === text) return;
        el.textContent = text;
        if (roSynced && el.parentNode) {
          var card = /** @type {HTMLElement} */ (el.parentNode);
          card.classList.remove('is-flash');
          void card.offsetWidth;
          card.classList.add('is-flash');
        }
      });
    }
    var e = energyOf(s);
    setRo('kinetic', e.kinetic);
    setRo('potential', e.potential);
    setRo('totalEnergy', e.kinetic + e.potential);
    if (full) roSynced = true;
  }

  // 圆角矩形路径：振动台架里反复用（质量块、油缸、能量条底）。
  function roundRectPath(x, y, w, h, r) {
    var rr = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }
  // 斜线阴影：左墙/天花板/导轨的机械工程感都靠它，避免大面积实心色块。
  function drawHatchRect(x, y, w, h, gap, color) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    var step = Math.max(4, gap || 7);
    for (var i = -h; i < w + h; i += step) {
      ctx.beginPath();
      ctx.moveTo(x + i, y + h);
      ctx.lineTo(x + i + h, y);
      ctx.stroke();
    }
    ctx.restore();
  }
  // 画布底：细网格 22px + 主网格 110px + 中心聚光 + 四角暗角。
  function drawStageBg(w, h) {
    fillCanvasBg(w, h);
    var gl = css('--vz-gridline', 'rgba(120,150,190,.10)');
    ctx.save();
    ctx.strokeStyle = gl;
    ctx.lineWidth = 1;
    var x, y;
    for (x = 0.5; x < w; x += 22) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (y = 0.5; y < h; y += 22) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    ctx.globalAlpha = 0.8;
    for (x = 0.5; x < w; x += 110) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (y = 0.5; y < h; y += 110) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    ctx.restore();
    var spot = ctx.createRadialGradient(w * 0.5, h * 0.42, 8, w * 0.5, h * 0.42, Math.max(w, h) * 0.62);
    spot.addColorStop(0, css('--vz-accent-soft', 'rgba(47,111,237,.10)'));
    spot.addColorStop(0.55, 'rgba(0,0,0,0)');
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, w, h);
    var vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.30, w / 2, h / 2, Math.max(w, h) * 0.74);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,.17)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
  }
  function niceStep(span) {
    var raw = Math.max(1e-9, span / 6);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var n = raw / pow;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
  }
  // 质量块：渐变金属面 + 顶部高光 + 握把纹 + 描边；拖影复用同一轮廓。
  function drawMassBlock(cx, cy, bw, bh, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    roundRectPath(cx - bw / 2, cy - bh / 2, bw, bh, 7);
    ctx.fillStyle = color;
    ctx.fill();
    var g = ctx.createLinearGradient(0, cy - bh / 2, 0, cy + bh / 2);
    g.addColorStop(0, 'rgba(255,255,255,.36)');
    g.addColorStop(0.34, 'rgba(255,255,255,.04)');
    g.addColorStop(1, 'rgba(0,0,0,.26)');
    ctx.fillStyle = g;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,.28)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    if (alpha == null || alpha > 0.5) {
      ctx.strokeStyle = 'rgba(0,0,0,.24)';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      for (var k = -1; k <= 1; k++) {
        ctx.beginPath();
        ctx.moveTo(cx + k * bw * 0.18, cy - bh * 0.22);
        ctx.lineTo(cx + k * bw * 0.18, cy + bh * 0.22);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(255,255,255,.45)';
      ctx.beginPath();
      ctx.arc(cx - bw * 0.28, cy - bh * 0.30, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  function drawSpring(x1, x2, cy, color) {
    var coils = 16;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    var lead = Math.max(6, Math.min(16, (x2 - x1) * 0.10));
    ctx.moveTo(x1, cy);
    ctx.lineTo(x1 + lead, cy);
    var span = Math.max(10, x2 - x1 - lead * 2);
    for (var i = 1; i <= coils; i++) {
      var px = x1 + lead + span * i / coils;
      ctx.lineTo(px, cy + (i % 2 ? -14 : 14));
    }
    ctx.lineTo(x2, cy);
    ctx.stroke();
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 0.9;
    ctx.stroke();
    ctx.restore();
  }
  // 阻尼器：墙上一段油缸 + 两根伸缩杆，缸体随质量块移动到中段。
  function drawDashpot(wallX, massLeft, cy, color) {
    var y = cy + 24;
    var x1 = wallX + 4;
    var x2 = massLeft - 4;
    if (x2 - x1 < 46) return;
    var cw = Math.min(58, (x2 - x1) * 0.34);
    var cx = (x1 + x2) / 2 - cw / 2;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.moveTo(x1, y);
    ctx.lineTo(cx, y);
    ctx.moveTo(cx + cw, y);
    ctx.lineTo(x2, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    roundRectPath(cx, y - 7, cw, 14, 4);
    ctx.fillStyle = css('--vz-panel-2', '#1d2633');
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.22;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(cx + cw * 0.54, y - 6);
    ctx.lineTo(cx + cw * 0.54, y + 6);
    ctx.stroke();
    ctx.restore();
  }
  function drawRuler(x0, x1, y, eq, scale, accent, muted) {
    ctx.save();
    ctx.strokeStyle = muted;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    var span = (x1 - x0) / scale;
    var step = niceStep(span);
    var digits = Math.max(0, Math.ceil(-Math.log(step) / Math.LN10));
    var start = Math.ceil((x0 - eq) / scale / step) * step;
    ctx.font = font(9.5, 600);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var v = start; v * scale + eq <= x1 + 0.5; v += step) {
      var px = eq + v * scale;
      if (px < x0 - 0.5) continue;
      var zero = Math.abs(v) < step * 1e-6;
      ctx.strokeStyle = zero ? accent : muted;
      ctx.globalAlpha = zero ? 1 : 0.5;
      ctx.beginPath();
      ctx.moveTo(px, y);
      ctx.lineTo(px, y + (zero ? 9 : 5));
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (!zero) {
        ctx.fillStyle = muted;
        ctx.fillText(fmt(v, digits), px, y + 8);
      }
    }
    ctx.fillStyle = muted;
    ctx.font = font(9.5, 600);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('x / m', x1, y - 3);
    ctx.restore();
  }
  function drawHudPill(rightX, y, text, color) {
    ctx.save();
    ctx.font = font(10.5, 700);
    var tw = ctx.measureText(text).width;
    var pw = tw + 16;
    var x = rightX - pw;
    roundRectPath(x, y, pw, 19, 9.5);
    ctx.fillStyle = css('--vz-panel-2', '#1d2633');
    ctx.fill();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.14;
    ctx.fill();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + pw / 2, y + 9.8);
    ctx.restore();
  }

  function drawEnergyBar(w, h, e) {
    var e0 = energyOf(initialState());
    var total0 = e0.kinetic + e0.potential;
    var total = e.kinetic + e.potential;
    if (!isFinite(total0) || total0 <= 0) return;
    var kinetic = css('--vz-sem-kinetic', css('--vz-series-1', '#0e7490'));
    var potential = css('--vz-sem-potential', css('--vz-series-4', '#7c3aed'));
    var totalColor = css('--vz-sem-total', css('--vz-series-5', '#b45309'));
    var muted = css('--vz-muted', '#5b6b80');
    var x = 14, labelW = 58, rowH = 8, gap = 7;
    var barW = Math.min(210, Math.max(84, w * 0.40 - labelW));
    var bx = x + labelW;
    var top = h - (rowH * 3 + gap * 2) - 26;
    // 背板：能量条压在坐标轴上方，没有底板会和刻度文字糊成一行。
    var panelX = 8, panelY = top - 32;
    var panelW = Math.min(w - 16, labelW + barW + 60);
    var panelH = rowH * 3 + gap * 2 + 40;
    ctx.save();
    roundRectPath(panelX, panelY, panelW, panelH, 9);
    ctx.fillStyle = css('--vz-panel', '#fff');
    ctx.globalAlpha = 0.90;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = css('--vz-line-2', muted);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
    var rows = [
      { label: WORDS.kinetic || '当前动能', value: e.kinetic, color: kinetic },
      { label: WORDS.potential || '当前势能', value: e.potential, color: potential },
      { label: WORDS.totalEnergy || '当前机械能', value: total, color: totalColor, total: true }
    ];
    // 三条横杠分别对应动能/势能/机械能；机械能一条用初始值虚线做基准，耗散一眼可见。
    ctx.save();
    ctx.font = font(9.5, 700);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = muted;
    ctx.fillText((WORDS.initialEnergy || '初始机械能') + ' ' + fmt(total0, 2) + ' J', panelX + 9, top - 12);
    ctx.restore();
    rows.forEach(function (r, i) {
      var ry = top + i * (rowH + gap);
      ctx.save();
      ctx.font = font(9.5, 600);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = r.color;
      ctx.fillText(r.label, x, ry + rowH / 2);
      ctx.restore();
      roundRectPath(bx, ry, barW, rowH, rowH / 2);
      ctx.fillStyle = css('--vz-panel-2', '#1d2633');
      ctx.fill();
      ctx.strokeStyle = css('--vz-line-2', muted);
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
      var frac = Math.max(0, Math.min(1, r.value / total0));
      if (frac > 0.005) {
        ctx.save();
        roundRectPath(bx, ry, barW, rowH, rowH / 2);
        ctx.clip();
        ctx.fillStyle = r.color;
        ctx.globalAlpha = r.total ? 0.92 : 0.82;
        ctx.fillRect(bx, ry, barW * frac, rowH);
        ctx.restore();
      }
      if (r.total) {
        // 初始机械能基准线：机械能条越过它就是“多了”，低于它就是耗散。
        ctx.save();
        ctx.strokeStyle = totalColor;
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(bx + barW, ry - 2.5);
        ctx.lineTo(bx + barW, ry + rowH + 2.5);
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.font = font(9.5, 600);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = muted;
      ctx.fillText(fmt(r.value, 2) + ' J', bx + barW + 7, ry + rowH / 2);
      ctx.restore();
    });
  }

  // 相图（x–v）：左上角 inset，保留整段历史轨迹，最近一小段加粗成“短尾巴”，
  // 当前状态用发光点标出。放右上会压住弹簧墙/摆球；窗口太窄或太矮时不画。
  function phasePush(s) {
    var lastPoint = phase[phase.length - 1];
    if (lastPoint && Math.abs(lastPoint.x - s.x) < 1e-7 && Math.abs(lastPoint.v - s.v) < 1e-7) return;
    phase.push({ x: s.x, v: s.v });
    if (phase.length > 320) phase.shift();
  }
  function phaseBounds(s) {
    var e0 = energyOf(initialState());
    var total0 = Math.max(1e-9, e0.kinetic + e0.potential);
    var xAmp, vAmp;
    if (kind === 'spring') {
      xAmp = Math.sqrt(2 * total0 / Math.max(1e-9, num('k', 4)));
      vAmp = Math.sqrt(2 * total0 / Math.max(1e-9, num('m', 1)));
    } else {
      var L = Math.max(1e-9, num('L', 1));
      var mgL = Math.max(1e-9, num('m', 1) * num('g', 9.8) * L);
      var cosA = 1 - total0 / mgL;
      xAmp = total0 >= 2 * mgL ? Math.PI : Math.acos(Math.max(-1, Math.min(1, cosA)));
      vAmp = Math.sqrt(2 * total0 / (Math.max(1e-9, num('m', 1)) * L * L));
    }
    return {
      x: Math.max(xAmp * 1.12, Math.abs(s.x) * 1.05, 1e-3),
      v: Math.max(vAmp * 1.12, Math.abs(s.v) * 1.05, 1e-3)
    };
  }
  function drawPhase(w, h, s) {
    if (w < 320 || h < 380) return;
    var pw = Math.max(120, Math.min(178, w * 0.30));
    var ph = Math.max(96, Math.min(112, h * 0.26));
    var x = 12;
    var y = 42;
    var accent = css('--vz-accent', '#2f6fed');
    var muted = css('--vz-muted', '#5b6b80');
    var lim = phaseBounds(s);
    var px0 = x + 24, px1 = x + pw - 11;
    var py0 = y + 24, py1 = y + ph - 14;
    var cx = (px0 + px1) / 2, cy = (py0 + py1) / 2;
    var hw = Math.max(12, (px1 - px0) / 2), hh = Math.max(10, (py1 - py0) / 2);
    function mx(v) { return cx + (v / lim.x) * hw; }
    function my(v) { return cy - (v / lim.v) * hh; }
    ctx.save();
    roundRectPath(x, y, pw, ph, 9);
    ctx.fillStyle = css('--vz-panel', '#fff');
    ctx.globalAlpha = 0.92;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = css('--vz-line-2', muted);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.font = font(9.5, 700);
    ctx.fillStyle = accent;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText((WORDS.phase || '相图') + ' x–v', x + 9, y + 7);
    // 坐标轴：只画十字与轴名，不标刻度，inset 保持干净。
    ctx.strokeStyle = css('--vz-line-2', muted);
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px0, cy + 0.5); ctx.lineTo(px1, cy + 0.5);
    ctx.moveTo(cx + 0.5, py0); ctx.lineTo(cx + 0.5, py1);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.font = font(9, 600);
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('x', px1, cy - 2);
    ctx.textAlign = 'left';
    ctx.fillText('v', cx + 3, py0 + 1);
    function pathRange(from) {
      ctx.beginPath();
      for (var i = from; i < phase.length; i++) {
        var px = mx(phase[i].x), py = my(phase[i].v);
        if (i === from) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    if (phase.length > 1) {
      ctx.strokeStyle = accent;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.22;
      ctx.lineWidth = 1;
      pathRange(0);
      var tailStart = Math.max(0, phase.length - 36);
      ctx.globalAlpha = 0.52;
      ctx.lineWidth = 1.6;
      pathRange(tailStart);
      var shortStart = Math.max(0, phase.length - 10);
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 2.3;
      pathRange(shortStart);
      ctx.globalAlpha = 1;
    }
    var dotX = mx(s.x), dotY = my(s.v);
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.20;
    ctx.beginPath();
    ctx.arc(dotX, dotY, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(dotX, dotY, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function draw() {
    var size = resize();
    var w = size.w, h = size.h;
    // 底部 84px 留给能量条面板：机构/摆球/刻度尺都在 chartH 内排布，避免压住读数。
    var chartH = Math.max(180, h - 84);
    ctx.clearRect(0, 0, w, h);
    drawStageBg(w, h);
    var s = currentState();
    var e = energyOf(s);
    phasePush(s);
    var accent = css('--vz-accent', '#2f6fed');
    var accent2 = css('--vz-accent-2', '#2563eb');
    var muted = css('--vz-muted', '#5b6b80');
    var dim = css('--vz-dim', '#6a7f9f');
    var line2 = css('--vz-line-2', css('--vz-line', '#d7e0ee'));
    var panel2 = css('--vz-panel-2', '#1d2633');
    var kinetic = css('--vz-sem-kinetic', css('--vz-series-1', '#0e7490'));
    var potential = css('--vz-sem-potential', css('--vz-series-4', '#7c3aed'));
    var totalColor = css('--vz-sem-total', css('--vz-series-5', '#b45309'));
    var info = periodInfo();
    var stateColor = info.category === 'critical' ? css('--vz-warn', '#d97706')
      : (info.category === 'over' ? css('--vz-bad', '#e11d48') : accent);
    var dampingText = zeta() < 1e-9 ? (WORDS.undamped || '无阻尼') : dampingLabel(info.category);

    // 拖影与端点涟漪：只在播放时累积，暂停/重置后清掉。
    if (playing) {
      if (!trail.length || Math.abs(trail[trail.length - 1].x - s.x) > 1e-7) trail.push({ x: s.x });
      while (trail.length > 8) trail.shift();
      var dir = s.v >= 0 ? 1 : -1;
      if (lastDir !== 0 && dir !== lastDir) ripples.push({ x: s.x, age: 0 });
      lastDir = dir;
      for (var ri = ripples.length - 1; ri >= 0; ri--) {
        ripples[ri].age += 1 / 60;
        if (ripples[ri].age > 0.7) ripples.splice(ri, 1);
      }
    }

    if (kind === 'spring') {
      var w0 = omega0();
      var cy = Math.round(chartH * 0.58);
      var wallX = Math.round(Math.max(34, w * 0.10));
      var eq = Math.round(w * 0.54);
      var bw = Math.max(50, Math.min(86, w * 0.13));
      var bh = Math.round(bw * 0.80);
      var amp = Math.max(0.06, Math.abs(num('x0', 0)) + Math.abs(num('v0', 0)) / Math.max(0.2, w0), Math.abs(s.x));
      var leftRoom = Math.max(32, eq - wallX - bw / 2 - 28);
      var rightRoom = Math.max(32, w - 46 - bw / 2 - eq);
      var scale = Math.min((w * 0.34) / amp, leftRoom / amp, rightRoom / amp);
      var mx = eq + s.x * scale;
      var massLeft = mx - bw / 2;
      var railY = cy + bh / 2 + 12;
      var dispY = railY + 22;
      // 刻度尺沉到画布底部，用一条投影虚线把质量块的位置引下来——高画布下不留整块空白。
      var rulerY = Math.max(dispY + 30, chartH - 26);
      var springX1 = wallX + 4;
      var springX2 = Math.max(springX1 + 26, massLeft - 3);

      // 墙：面板 + 斜线阴影 + 上下端盖。相图占左上角时，墙顶从相图下沿开始。
      var wallTop = cy - Math.min(120, chartH * 0.28);
      if (w >= 320 && h >= 380) {
        wallTop = Math.max(wallTop, 42 + Math.max(96, Math.min(112, h * 0.26)) + 6);
      }
      var wallBot = cy + Math.min(120, chartH * 0.28);
      ctx.fillStyle = panel2;
      ctx.fillRect(wallX - 13, wallTop, 13, wallBot - wallTop);
      drawHatchRect(wallX - 13, wallTop, 13, wallBot - wallTop, 6, line2);
      ctx.strokeStyle = line2;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(wallX, wallTop - 5);
      ctx.lineTo(wallX, wallBot + 5);
      ctx.stroke();
      ctx.fillStyle = panel2;
      ctx.fillRect(wallX - 16, wallTop - 5, 19, 4);
      ctx.fillRect(wallX - 16, wallBot + 1, 19, 4);

      // 导轨与地面阴影。
      ctx.strokeStyle = line2;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(wallX, railY);
      ctx.lineTo(w - 30, railY);
      ctx.stroke();
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(wallX, railY + 4);
      ctx.lineTo(w - 30, railY + 4);
      ctx.stroke();
      ctx.globalAlpha = 1;
      drawHatchRect(wallX, railY + 4, w - 30 - wallX, 8, 6, line2);

      // 平衡位置虚线 + 刻度尺。
      ctx.save();
      ctx.strokeStyle = line2;
      ctx.globalAlpha = 0.8;
      ctx.setLineDash([5, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(eq, cy - bh / 2 - 46);
      ctx.lineTo(eq, rulerY);
      ctx.stroke();
      ctx.restore();
      drawRuler(wallX, w - 30, rulerY, eq, scale, accent, muted);
      // 质量块位置投影到刻度尺：一条虚线 + 小三角指针。
      ctx.save();
      ctx.strokeStyle = line2;
      ctx.globalAlpha = 0.45;
      ctx.setLineDash([3, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx, cy + bh / 2 + 5);
      ctx.lineTo(mx, rulerY - 3);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.moveTo(mx, rulerY - 1);
      ctx.lineTo(mx - 4, rulerY - 7);
      ctx.lineTo(mx + 4, rulerY - 7);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.font = font(9.5, 700);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('0', eq, rulerY - 2);

      // 拖影（先画，压在实体下面）。
      for (var ti = 0; ti < trail.length - 1; ti++) {
        var tx = eq + trail[ti].x * scale;
        drawMassBlock(tx, cy, bw, bh, accent, 0.05 + 0.02 * ti);
      }
      // 端点涟漪。
      for (var rj = 0; rj < ripples.length; rj++) {
        var rp = ripples[rj];
        var age = rp.age / 0.7;
        ctx.strokeStyle = totalColor;
        ctx.globalAlpha = 0.34 * (1 - age);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(eq + rp.x * scale, cy, 12 + age * 60, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      // 阻尼器（ζ>0 才有）。
      if (zeta() > 1e-3) drawDashpot(wallX, massLeft, cy, stateColor);
      // 弹簧 + 质量块。
      drawSpring(springX1, springX2, cy, stateColor);
      ctx.fillStyle = 'rgba(0,0,0,.16)';
      ctx.beginPath();
      ctx.ellipse(mx, railY + 1, bw * 0.52, 5, 0, 0, Math.PI * 2);
      ctx.fill();
      drawMassBlock(mx, cy, bw, bh, stateColor, 1);

      // 位移箭头（平衡位置 → 质量块中心）。
      var dpx = mx - eq;
      if (Math.abs(dpx) > 2) {
        drawArrow(eq, dispY, mx, dispY, accent, 1.8, false, 7);
        ctx.fillStyle = accent;
        ctx.font = font(10.5, 600);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText((WORDS.displacement || '位移') + ' ' + (s.x >= 0 ? '+' : '') + fmt(s.x, 2) + ' m',
          (eq + mx) / 2, dispY + 3);
      } else {
        ctx.fillStyle = muted;
        ctx.font = font(10.5, 600);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText((WORDS.displacement || '位移') + ' 0 m', eq + 6, dispY + 3);
      }

      // 速度 / 加速度箭头（画在质量块上方，长度归一化）。
      var vmax = Math.max(0.12, amp * w0);
      var vlen = Math.max(-1, Math.min(1, s.v / vmax)) * Math.min(72, w * 0.13);
      if (Math.abs(vlen) > 2) {
        drawArrow(mx, cy - bh / 2 - 22, mx + vlen, cy - bh / 2 - 22, kinetic, 2, false, 8);
        ctx.fillStyle = kinetic;
        ctx.font = font(10, 700);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(WORDS.velocity || '速度', mx + vlen / 2, cy - bh / 2 - 26);
      }
      var alen = Math.max(-1, Math.min(1, -s.x / Math.max(0.001, amp))) * Math.min(54, w * 0.10);
      if (Math.abs(alen) > 2) {
        drawArrow(mx, cy - bh / 2 - 46, mx + alen, cy - bh / 2 - 46, totalColor, 1.6, true, 7);
        ctx.fillStyle = totalColor;
        ctx.font = font(9.5, 600);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText('a', mx + alen / 2, cy - bh / 2 - 50);
      }

      // HUD：左上时刻与状态，右上阻尼状态胶囊。
      ctx.fillStyle = muted;
      ctx.font = font(10.5, 600);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('t = ' + fmt(state.t, 2) + ' s', 13, 11);
      ctx.fillStyle = dim;
      ctx.fillText('x = ' + (s.x >= 0 ? '+' : '') + fmt(s.x, 3) + ' m · v = ' +
        (s.v >= 0 ? '+' : '') + fmt(s.v, 3) + ' m/s', 13, 27);
      drawHudPill(w - 12, 10, 'ζ ' + fmt(zeta(), 2) + ' · ' + dampingText, stateColor);
    } else {
      var pivotX = Math.round(w / 2);
      var pivotY = Math.round(Math.max(48, Math.min(chartH * 0.14, 82)));
      // 摆长按画布高度吃满，同时按最大摆角反推上限，避免摆球甩出画布。
      var thAmp = Math.abs(num('theta0', 20)) * Math.PI / 180 +
        Math.abs(num('omega0', 0)) / Math.max(0.2, omega0());
      var maxLen = (w / 2 - 50) / Math.max(0.18, Math.sin(Math.min(1.45, thAmp)));
      var lenPx = Math.max(110, Math.min(chartH - pivotY - 60, maxLen, 380));
      var th = s.x;
      var bx = pivotX + Math.sin(th) * lenPx;
      var by = pivotY + Math.cos(th) * lenPx;

      // 天花板横梁 + 斜线阴影 + 支点。
      var beamW = Math.min(w * 0.42, 220);
      ctx.fillStyle = panel2;
      ctx.fillRect(pivotX - beamW / 2, pivotY - 15, beamW, 11);
      drawHatchRect(pivotX - beamW / 2, pivotY - 15, beamW, 11, 5, line2);
      ctx.strokeStyle = line2;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(pivotX - beamW / 2, pivotY - 15, beamW, 11);

      // 平衡位置虚线。
      ctx.save();
      ctx.strokeStyle = line2;
      ctx.globalAlpha = 0.8;
      ctx.setLineDash([5, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pivotX, pivotY);
      ctx.lineTo(pivotX, pivotY + lenPx + 18);
      ctx.stroke();
      ctx.restore();

      // 角度弧 + 端点刻度 + θ 标注。
      var a0 = Math.PI / 2, a1 = Math.PI / 2 - th;
      ctx.strokeStyle = css('--vz-accent-soft', 'rgba(47,111,237,.14)');
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.arc(pivotX, pivotY, lenPx * 0.52, Math.min(a0, a1), Math.max(a0, a1));
      ctx.stroke();
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(pivotX, pivotY, lenPx * 0.52, Math.min(a0, a1), Math.max(a0, a1));
      ctx.stroke();
      ctx.globalAlpha = 1;
      var arcR = lenPx * 0.52;
      ctx.fillStyle = accent;
      ctx.font = font(10.5, 700);
      ctx.textAlign = th >= 0 ? 'left' : 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText('θ ' + fmt(th * 180 / Math.PI, 1) + '°',
        pivotX + Math.sin(th / 2) * (arcR + 14), pivotY + Math.cos(th / 2) * (arcR + 14));

      // 拖影与涟漪。
      for (var pti = 0; pti < trail.length - 1; pti++) {
        var pth = trail[pti].x;
        var pxg = pivotX + Math.sin(pth) * lenPx;
        var pyg = pivotY + Math.cos(pth) * lenPx;
        ctx.globalAlpha = 0.05 + 0.02 * pti;
        ctx.fillStyle = stateColor;
        ctx.beginPath();
        ctx.arc(pxg, pyg, Math.max(10, lenPx * 0.065), 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      for (var prj = 0; prj < ripples.length; prj++) {
        var prp = ripples[prj];
        var page = prp.age / 0.7;
        var prx = pivotX + Math.sin(prp.x) * lenPx;
        var pry = pivotY + Math.cos(prp.x) * lenPx;
        ctx.strokeStyle = totalColor;
        ctx.globalAlpha = 0.34 * (1 - page);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(prx, pry, 20 + page * 56, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // 摆线：双层描边做出绳的质感。
      ctx.strokeStyle = 'rgba(0,0,0,.18)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(pivotX, pivotY);
      ctx.lineTo(bx, by);
      ctx.stroke();
      ctx.strokeStyle = css('--vz-axis', '#7d8ca0');
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(pivotX, pivotY);
      ctx.lineTo(bx, by);
      ctx.stroke();

      // 支点轴 + 阻尼轴套（ζ>0 时出现）。
      ctx.fillStyle = panel2;
      ctx.strokeStyle = line2;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(pivotX, pivotY, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = stateColor;
      ctx.beginPath();
      ctx.arc(pivotX, pivotY, 2.6, 0, Math.PI * 2);
      ctx.fill();
      if (zeta() > 1e-3) {
        ctx.strokeStyle = stateColor;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.arc(pivotX, pivotY, 11, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(pivotX, pivotY, 11, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 摆球：径向渐变 + 左上高光 + 阴影。
      var bobR = Math.max(13, Math.min(22, lenPx * 0.075));
      ctx.fillStyle = 'rgba(0,0,0,.16)';
      ctx.beginPath();
      ctx.ellipse(bx, by + bobR + 8, bobR * 0.8, 4, th, 0, Math.PI * 2);
      ctx.fill();
      var bg = ctx.createRadialGradient(bx - bobR * 0.35, by - bobR * 0.4, bobR * 0.15, bx, by, bobR);
      bg.addColorStop(0, 'rgba(255,255,255,.55)');
      bg.addColorStop(0.42, stateColor);
      bg.addColorStop(1, 'rgba(0,0,0,.18)');
      ctx.fillStyle = stateColor;
      ctx.beginPath();
      ctx.arc(bx, by, bobR, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.arc(bx, by, bobR, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.24)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(bx, by, bobR, 0, Math.PI * 2);
      ctx.stroke();

      // 速度箭头沿切线方向；长度归一化。
      var vmaxP = Math.max(0.15, Math.abs(num('theta0', 20)) * Math.PI / 180 * omega0());
      var vlenP = Math.max(-1, Math.min(1, s.v / vmaxP)) * Math.min(74, w * 0.14);
      if (Math.abs(vlenP) > 2) {
        drawArrow(bx, by, bx + Math.cos(th) * vlenP, by - Math.sin(th) * vlenP, kinetic, 2, false, 8);
        ctx.fillStyle = kinetic;
        ctx.font = font(10, 700);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(WORDS.velocity || '速度',
          bx + Math.cos(th) * vlenP * 0.55, by - Math.sin(th) * vlenP * 0.55 - 6);
      }

      // HUD：左上时刻与角状态，右上周期/阻尼状态。
      ctx.fillStyle = muted;
      ctx.font = font(10.5, 600);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('t = ' + fmt(state.t, 2) + ' s', 13, 11);
      ctx.fillStyle = dim;
      ctx.fillText('θ = ' + (th >= 0 ? '+' : '') + fmt(th * 180 / Math.PI, 2) + '° · ω = ' +
        (s.v >= 0 ? '+' : '') + fmt(s.v, 3) + ' rad/s', 13, 27);
      drawHudPill(w - 12, 10, (info.period ? 'T ' + fmt(info.period, 2) + ' s · ' : '') + dampingText, stateColor);
    }
    drawPhase(w, h, s);
    drawEnergyBar(w, h, e);
    if (legend) {
      legend.innerHTML = '<span class="vz-legend-item"><i style="background:' + escapeHtml(kinetic) + '"></i>' +
        escapeHtml(WORDS.kinetic || '当前动能') + '</span><span class="vz-legend-item"><i style="background:' + escapeHtml(potential) +
        '"></i>' + escapeHtml(WORDS.potential || '当前势能') + '</span><span class="vz-legend-item"><i style="background:' +
        escapeHtml(totalColor) + '"></i>' + escapeHtml(WORDS.totalEnergy || '当前机械能') + '</span>';
    }
  }

  function resetSim() {
    state.t = 0;
    if (kind === 'pendulum') pendReset();
    trail.length = 0;
    ripples.length = 0;
    phase.length = 0;
    lastDir = 0;
    last = 0;
    draw();
    updateReadouts(currentState(), true);
  }
  function autoDuration() {
    var w0 = omega0();
    return Math.max(4, Math.min(20, (2 * Math.PI / w0) * 3));
  }
  // 校验桥（第 3 步）：标准模型由模板自己声明，不再靠模型在 HTML 里手挂。
  // 无阻尼弹簧振子/小角单摆才开校验；阻尼或大摆角时 sample 返回 null，
  // 宿主采样不到点就静默撤角标——不会把能量耗散误判成“守恒漂移”。
  var checkClock = 0;
  function checkAllowed() {
    if (zeta() > 1e-9) return false;
    if (kind === 'pendulum' && Math.abs(num('theta0', 20)) > 20) return false;
    return true;
  }
  function installCheckBridge() {
    try {
      (/** @type {any} */ (window)).__PHYMATHIA_VIZ__ = {
        get model() { return kind === 'spring' ? 'spring-mass' : 'pendulum'; },
        get params() {
          return kind === 'spring'
            ? { m: num('m', 1), k: num('k', 4) }
            : { L: num('L', 1), g: num('g', 9.8) };
        },
        sample: function () {
          if (!checkAllowed() || checkClock <= 1e-6) return null;
          var s = currentState();
          var e = energyOf(s);
          return { t: checkClock, energy: { kinetic: e.kinetic, potential: e.potential } };
        }
      };
    } catch (e) { /* 校验桥只是增益，失败不影响模板 */ }
  }
  function tick(now) {
    if (!playing) return;
    if (!last) last = now;
    var dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    state.t += dt;
    checkClock += dt;
    // @ts-ignore -- iframe 注入
    var d = Number(SPEC.model && SPEC.model.duration);
    if (!(d >= 2)) d = autoDuration();
    if (state.t > d) resetSim();
    draw();
    updateReadouts(currentState(), false);
    raf = requestAnimationFrame(tick);
  }
  var playBtn = document.getElementById('vzPlay');
  function updatePlayBtn() {
    if (playBtn) playBtn.textContent = playing ? (WORDS.pause || '暂停') : (WORDS.play || '播放');
  }
  function play() {
    if (playing) return;
    playing = true;
    last = 0;
    updatePlayBtn();
    raf = requestAnimationFrame(tick);
  }
  function pause() {
    playing = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    updatePlayBtn();
    draw();
  }
  function togglePlay() { if (playing) pause(); else play(); }

  buildControls();
  buildReadouts();
  if (playBtn) playBtn.addEventListener('click', togglePlay);
  var resetBtn = document.getElementById('vzReset');
  if (resetBtn) resetBtn.addEventListener('click', resetSim);
  draw();
  updateReadouts(currentState(), true);
  updatePlayBtn();
  installCheckBridge();
  if (!reduceMotion) play();
  window.addEventListener('resize', draw);
  if (window.ResizeObserver) {
    try { new ResizeObserver(draw).observe(wrap); } catch (e) {}
  }
  try {
    new MutationObserver(draw).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-vz-skin']
    });
  } catch (e) {}
}

