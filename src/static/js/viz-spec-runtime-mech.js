// @ts-check
// ====== 机构模板运行时（P2 2026-12-14，会被 String() 嵌进 iframe）======
// 三类平面机构：gears（外啮合渐开线齿轮副）、slider-crank（曲柄滑块）、
// four-bar（四连杆）。模型只给几何尺寸与转速；齿廓、啮合线、运动学、读数、
// HUD 和比例尺全部由模板算，保证同一份内容单在本地稳定复现。
function _vizSpecMechanismRuntime() {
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
  var kind = (SPEC.model && SPEC.model.kind) ? String(SPEC.model.kind) : 'gears';

  var DEFS = {
    gears: [
      { id: 'm', label: '模数', unit: 'mm', min: 1, max: 10, step: 0.5, value: 4 },
      { id: 'z1', label: '主动轮齿数', unit: '', min: 8, max: 80, step: 1, value: 18 },
      { id: 'z2', label: '从动轮齿数', unit: '', min: 8, max: 80, step: 1, value: 36 },
      { id: 'alpha', label: '压力角', unit: '°', min: 14.5, max: 25, step: 0.5, value: 20 },
      { id: 'rpm', label: '主动轮转速', unit: 'r/min', min: 0, max: 300, step: 5, value: 60 }
    ],
    'slider-crank': [
      { id: 'r', label: '曲柄半径', unit: 'mm', min: 10, max: 150, step: 5, value: 50 },
      { id: 'l', label: '连杆长度', unit: 'mm', min: 40, max: 500, step: 5, value: 150 },
      { id: 'rpm', label: '曲柄转速', unit: 'r/min', min: 0, max: 300, step: 5, value: 60 }
    ],
    'four-bar': [
      { id: 'a', label: '机架长度', unit: 'mm', min: 40, max: 300, step: 5, value: 120 },
      { id: 'b', label: '曲柄长度', unit: 'mm', min: 15, max: 150, step: 5, value: 40 },
      { id: 'c', label: '连杆长度', unit: 'mm', min: 30, max: 300, step: 5, value: 120 },
      { id: 'd', label: '摇杆长度', unit: 'mm', min: 30, max: 300, step: 5, value: 90 },
      { id: 'rpm', label: '曲柄转速', unit: 'r/min', min: 0, max: 300, step: 5, value: 40 }
    ]
  };
  if (!DEFS[kind]) kind = 'gears';
  var defs = DEFS[kind];
  var params = {};
  var declared = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { if (p && p.id) declared[p.id] = p; });
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { params[p.id] = Number(p.value); });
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
    if (d.id === 'z1' || d.id === 'z2') {
      d.step = 1;
      d.min = Math.round(d.min);
      d.max = Math.round(d.max);
      d.value = Math.round(d.value);
    }
    params[d.id] = d.value;
  });

  var T = { s: 1, ox: 0, oy: 0, w: 600, h: 400 };
  var playing = false;
  var raf = 0;
  var last = 0;
  var time = 0;
  var couplerTrail = [];
  var reduceMotion = false;
  try { reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function css(name, fallback) {
    var v = '';
    try { v = getComputedStyle(document.body).getPropertyValue(name) || ''; } catch (e) {}
    v = String(v).trim();
    return v || fallback || '';
  }
  function rgbaOf(color, alpha) {
    var c = String(color == null ? '' : color).trim();
    var m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (m) {
      var h = m[1];
      if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
      var r = parseInt(h.slice(0, 2), 16);
      var g = parseInt(h.slice(2, 4), 16);
      var b = parseInt(h.slice(4, 6), 16);
      return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
    }
    return c;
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
  function resize() {
    var w = Math.max(240, wrap.clientWidth || 600);
    var h = Math.max(220, canvas.clientHeight || 400);
    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: w, h: h };
  }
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
  function drawStageBg(w, h) {
    fillCanvasBg(w, h);
    var gl = css('--vz-gridline', 'rgba(120,150,190,.10)');
    ctx.save();
    ctx.strokeStyle = gl;
    ctx.lineWidth = 1;
    var x, y;
    for (x = 0.5; x < w; x += 22) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (y = 0.5; y < h; y += 22) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    ctx.globalAlpha = 0.8;
    for (x = 0.5; x < w; x += 110) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (y = 0.5; y < h; y += 110) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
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
  function niceStep(raw) {
    var pow = Math.pow(10, Math.floor(Math.log(Math.max(1e-9, raw)) / Math.LN10));
    var n = raw / pow;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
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
  function readoutHtml(key, label, unit, value, cls, primary) {
    return '<div class="vz-readout' + (cls || '') + (primary ? ' is-primary' : '') + '">' +
      '<span>' + escapeHtml(label) + '</span><b data-ro="' + key + '">' + fmtAny(value, 3) +
      '</b><em>' + escapeHtml(unit || '') + '</em></div>';
  }
  function roSem(label) {
    var s = String(label || '');
    if (/传动比|机构类型/.test(s)) return ' ro-f1';
    if (/中心距|连杆比|摇杆摆角/.test(s)) return ' ro-f2';
    if (/从动轮转速|滑块最大速度/.test(s)) return ' ro-sum';
    if (/节线速度|行程/.test(s)) return ' ro-kinetic';
    return '';
  }
  var roSynced = false;
  function buildReadouts() {
    if (!readouts) return;
    var html = '';
    if (kind === 'gears') {
      html += readoutHtml('ratio', WORDS.transmissionRatio || '传动比', '', 0, ' ro-f1', true);
      html += readoutHtml('center', WORDS.centerDistance || '中心距', 'mm', 0, ' ro-f2');
      html += readoutHtml('driven', WORDS.drivenRpm || '从动轮转速', 'r/min', 0, ' ro-sum');
      html += readoutHtml('pitch', WORDS.pitchSpeed || '节线速度', 'm/s', 0, ' ro-kinetic');
    } else if (kind === 'slider-crank') {
      html += readoutHtml('stroke', WORDS.stroke || '行程', 'mm', 0, ' ro-f1', true);
      html += readoutHtml('rod', WORDS.rodRatio || '连杆比', '', 0, ' ro-f2');
      html += readoutHtml('maxV', WORDS.sliderMaxSpeed || '滑块最大速度', 'm/s', 0, ' ro-kinetic');
    } else {
      html += readoutHtml('type', WORDS.mechType || '机构类型', '', '—', ' ro-f1', true);
      html += readoutHtml('swing', WORDS.rockerSwing || '摇杆摆角', '°', 0, ' ro-f2');
    }
    // @ts-ignore -- iframe 注入
    (SPEC.readouts || []).forEach(function (r, i) {
      html += '<div class="vz-readout' + roSem(r.label) + '"><span data-vz-field="readouts.' + i + '.label">' +
        escapeHtml(r.label) + '</span><b data-vz-field="readouts.' + i + '.value" data-ro-custom="' + i +
        '">—</b><em>' + escapeHtml(r.unit || '') + '</em></div>';
    });
    readouts.innerHTML = html;
    roSynced = false;
    updateReadouts(true);
  }
  function setRo(key, value, flash) {
    if (!readouts) return;
    var el = readouts.querySelector('[data-ro="' + key + '"]');
    if (!el) return;
    var text = fmtAny(value, 3);
    if (el.textContent === text) return;
    el.textContent = text;
    if (flash && roSynced && el.parentNode) {
      var card = /** @type {HTMLElement} */ (el.parentNode);
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
    }
  }
  function updateReadouts(full) {
    if (!readouts) return;
    if (kind === 'gears') {
      var g = gearInfo();
      setRo('ratio', g.ratio, true);
      setRo('center', g.a, true);
      setRo('driven', g.drivenRpm, true);
      setRo('pitch', g.pitchSpeed, true);
    } else if (kind === 'slider-crank') {
      var s = sliderInfo();
      setRo('stroke', s.stroke, true);
      setRo('rod', s.ratio, true);
      setRo('maxV', s.maxV / 1000, true);
    } else {
      var f = fourBarInfo();
      setRo('type', f.type, true);
      setRo('swing', f.swing, true);
    }
    if (full) {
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
      roSynced = true;
    }
  }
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

  // ---- 运动学 ----
  function omega() { return num('rpm', 60) * Math.PI / 30; }
  function gearInfo() {
    var m = Math.max(0.05, num('m', 4));
    var z1 = Math.max(3, Math.round(num('z1', 18)));
    var z2 = Math.max(3, Math.round(num('z2', 36)));
    var alpha = Math.max(1, Math.min(40, num('alpha', 20))) * Math.PI / 180;
    var rpm = num('rpm', 60);
    var r1 = m * z1 / 2;
    var r2 = m * z2 / 2;
    return {
      m: m, z1: z1, z2: z2, alpha: alpha, rpm: rpm,
      r1: r1, r2: r2, a: r1 + r2,
      ra1: r1 + m, ra2: r2 + m,
      rb1: r1 * Math.cos(alpha), rb2: r2 * Math.cos(alpha),
      ratio: z2 / z1,
      drivenRpm: rpm * z1 / z2,
      pitchSpeed: Math.PI * m * z1 * Math.abs(rpm) / 60000
    };
  }
  function sliderInfo() {
    var r = Math.max(1, num('r', 50));
    var l = Math.max(r * 1.001, num('l', 150));
    var w = omega();
    var maxV = 0;
    for (var i = 0; i < 720; i++) {
      var th = i * Math.PI / 360;
      var den = Math.sqrt(Math.max(1e-9, l * l - r * r * Math.sin(th) * Math.sin(th)));
      var v = -r * w * Math.sin(th) - (r * r * w * Math.sin(th) * Math.cos(th)) / den;
      if (Math.abs(v) > maxV) maxV = Math.abs(v);
    }
    return { r: r, l: l, w: w, stroke: 2 * r, ratio: r / l, maxV: maxV };
  }
  function sliderState(theta) {
    var r = Math.max(1, num('r', 50));
    var l = Math.max(r * 1.001, num('l', 150));
    var s2 = r * r * Math.sin(theta) * Math.sin(theta);
    var den = Math.sqrt(Math.max(1e-9, l * l - s2));
    var x = r * Math.cos(theta) + den;
    var v = -r * omega() * Math.sin(theta) -
      (r * r * omega() * Math.sin(theta) * Math.cos(theta)) / den;
    return { theta: theta, x: x, v: v };
  }
  function fourBarSolve(theta) {
    var a = num('a', 120);
    var b = Math.max(1, num('b', 40));
    var c = Math.max(1, num('c', 120));
    var d = Math.max(1, num('d', 90));
    var Bx = b * Math.cos(theta), By = b * Math.sin(theta);
    var dx = a - Bx, dy = -By;
    var dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < 1e-9 || dist > c + d + 1e-9 || dist < Math.abs(c - d) - 1e-9) return null;
    var k = (c * c - d * d + dist * dist) / (2 * dist);
    var h2 = c * c - k * k;
    if (h2 < -1e-7) return null;
    var h = Math.sqrt(Math.max(0, h2));
    var mx = Bx + k * dx / dist, my = By + k * dy / dist;
    var perpX = -dy / dist, perpY = dx / dist;
    var c1 = { x: mx + h * perpX, y: my + h * perpY };
    var c2 = { x: mx - h * perpX, y: my - h * perpY };
    var C = c1.y >= c2.y ? c1 : c2;
    return { B: { x: Bx, y: By }, C: C };
  }
  function fourBarInfo() {
    var a = num('a', 120), b = Math.max(1, num('b', 40));
    var c = Math.max(1, num('c', 120)), d = Math.max(1, num('d', 90));
    var lens = [a, b, c, d];
    var sum = 0, longest = -Infinity, shortest = Infinity, shortestIdx = 0;
    for (var i = 0; i < 4; i++) {
      sum += lens[i];
      if (lens[i] > longest) longest = lens[i];
      if (lens[i] < shortest) { shortest = lens[i]; shortestIdx = i; }
    }
    var grashof = longest < sum - longest + 1e-9;
    var type;
    if (Math.abs(a - c) < 1e-6 && Math.abs(b - d) < 1e-6) type = '平行四边形机构';
    else if (!grashof) type = '非格拉肖夫机构';
    else if (shortestIdx === 0) type = '双曲柄机构';
    else if (shortestIdx === 1) type = '曲柄摇杆机构';
    else type = '双摇杆机构';
    var minA = Infinity, maxA = -Infinity;
    var prevA = null;
    for (var j = 0; j < 720; j++) {
      var sol = fourBarSolve(j * Math.PI / 360);
      if (!sol) continue;
      var ang = Math.atan2(sol.C.y, sol.C.x - a);
      // 角度按相邻样本展开，避免在 ±π 处把摆角算成近 360°。
      if (prevA != null) {
        while (ang - prevA > Math.PI) ang -= Math.PI * 2;
        while (ang - prevA < -Math.PI) ang += Math.PI * 2;
      }
      prevA = ang;
      if (ang < minA) minA = ang;
      if (ang > maxA) maxA = ang;
    }
    return {
      a: a, b: b, c: c, d: d, type: type, grashof: grashof,
      minA: minA, maxA: maxA,
      swing: isFinite(minA) ? (maxA - minA) * 180 / Math.PI : NaN
    };
  }

  // ---- 世界坐标 → 屏幕坐标 ----
  function setFit(bounds) {
    var size = resize();
    var w = size.w, h = size.h;
    var padL = 46, padR = 28, padT = 48, padB = 56;
    var bw = Math.max(1e-6, bounds.x1 - bounds.x0);
    var bh = Math.max(1e-6, bounds.y1 - bounds.y0);
    var s = Math.min((w - padL - padR) / bw, (h - padT - padB) / bh);
    if (!isFinite(s) || s <= 0) s = 1;
    var ox = padL + ((w - padL - padR) - bw * s) / 2 - bounds.x0 * s;
    var oy = padT + ((h - padT - padB) - bh * s) / 2 + bounds.y1 * s;
    T = { s: s, ox: ox, oy: oy, w: w, h: h };
  }
  function X(x) { return T.ox + x * T.s; }
  function Y(y) { return T.oy - y * T.s; }

  function drawSpin(cx, cy, radius, dir, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = 1.6;
    var a0 = -Math.PI * 0.72;
    var a1 = a0 + Math.PI * 1.05 * dir;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, a0, a1, dir < 0);
    ctx.stroke();
    var ax = cx + Math.cos(a1) * radius;
    var ay = cy + Math.sin(a1) * radius;
    var tangent = a1 + (dir > 0 ? Math.PI / 2 : -Math.PI / 2);
    drawArrow(ax - Math.cos(tangent) * 8, ay - Math.sin(tangent) * 8, ax, ay, color, 1.6, false, 7);
    ctx.restore();
  }
  function drawScaleBar(w, h) {
    var target = 82;
    var step = niceStep(target / Math.max(1e-9, T.s));
    var px = step * T.s;
    if (px < 34) { step *= 2; px = step * T.s; }
    if (px > 150) { step /= 2; px = step * T.s; }
    var x1 = w - 16;
    var x0 = x1 - px;
    var y = h - 18;
    if (x0 < 20) return;
    var muted = css('--vz-muted', '#5b6b80');
    ctx.save();
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x0, y); ctx.lineTo(x1, y);
    ctx.moveTo(x0, y - 4); ctx.lineTo(x0, y + 4);
    ctx.moveTo(x1, y - 4); ctx.lineTo(x1, y + 4);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fmt(step) + ' mm', (x0 + x1) / 2, y - 6);
    ctx.restore();
  }

  // ---- 齿轮副 ----
  function invAt(r, rb) {
    if (r <= rb) return 0;
    var t = Math.sqrt(Math.max(0, (r / rb) * (r / rb) - 1));
    return t - Math.atan(t);
  }
  function gearPath(cx, cy, z, m, alpha, rot) {
    var rp = m * z / 2;
    var rb = rp * Math.cos(alpha);
    var ra = rp + m;
    var rf = Math.max(0.18 * m, rp - 1.25 * m);
    var rStart = Math.max(rb, rf);
    var invA = Math.tan(alpha) - alpha;
    var step = Math.PI * 2 / z;
    var halfPiZ = Math.PI / (2 * z);
    var rootHalf = halfPiZ + invAt(rStart, rb) - invA;
    var tipHalf = halfPiZ + invAt(ra, rb) - invA;
    var flankN = z <= 30 ? 6 : 4;
    function px(r, ang) { return X(cx + r * Math.cos(ang)); }
    function py(r, ang) { return Y(cy + r * Math.sin(ang)); }
    ctx.beginPath();
    for (var k = 0; k < z; k++) {
      var phi = rot + k * step;
      var a0 = phi - rootHalf;
      if (k === 0) ctx.moveTo(px(rf, a0), py(rf, a0));
      else ctx.lineTo(px(rf, a0), py(rf, a0));
      if (rStart > rf + 1e-9) ctx.lineTo(px(rStart, a0), py(rStart, a0));
      var i;
      for (i = 0; i <= flankN; i++) {
        var r = rStart + (ra - rStart) * i / flankN;
        var ang = phi - (halfPiZ + invAt(r, rb) - invA);
        ctx.lineTo(px(r, ang), py(r, ang));
      }
      var a1 = phi - tipHalf, a2 = phi + tipHalf;
      for (i = 1; i <= 3; i++) {
        var ta = a1 + (a2 - a1) * i / 3;
        ctx.lineTo(px(ra, ta), py(ra, ta));
      }
      for (i = flankN; i >= 0; i--) {
        var r2 = rStart + (ra - rStart) * i / flankN;
        var ang2 = phi + (halfPiZ + invAt(r2, rb) - invA);
        ctx.lineTo(px(r2, ang2), py(r2, ang2));
      }
      if (rStart > rf + 1e-9) {
        var a3 = phi + rootHalf;
        ctx.lineTo(px(rf, a3), py(rf, a3));
      }
      // 齿根圆弧连到下一颗齿：角度从 φ+rootHalf 走到 φ+step−rootHalf。
      var a4 = phi + step - rootHalf;
      var arcN = 3;
      for (i = 1; i <= arcN; i++) {
        var aa = (phi + rootHalf) + (a4 - (phi + rootHalf)) * i / arcN;
        ctx.lineTo(px(rf, aa), py(rf, aa));
      }
    }
    ctx.closePath();
  }
  function drawGear(cx, cy, z, m, alpha, rot, color) {
    var rp = m * z / 2;
    var rb = rp * Math.cos(alpha);
    var ra = rp + m;
    var cxs = X(cx), cys = Y(cy);
    ctx.save();
    gearPath(cx, cy, z, m, alpha, rot);
    ctx.fillStyle = rgbaOf(color, 0.12);
    ctx.fill();
    var grad = ctx.createRadialGradient(
      cxs - ra * T.s * 0.25, cys - ra * T.s * 0.30, Math.max(2, ra * T.s * 0.08),
      cxs, cys, Math.max(8, ra * T.s)
    );
    grad.addColorStop(0, 'rgba(255,255,255,.24)');
    grad.addColorStop(0.55, rgbaOf(color, 0.06));
    grad.addColorStop(1, 'rgba(0,0,0,.20)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    // 节圆（虚线）与基圆（点线）：看得出啮合发生在节圆上。
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = rgbaOf(color, 0.55);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cxs, cys, rp * T.s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([2, 4]);
    ctx.strokeStyle = rgbaOf(color, 0.35);
    ctx.beginPath();
    ctx.arc(cxs, cys, rb * T.s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    // 轮毂与轴孔。
    var hub = Math.max(3, rp * T.s * 0.18);
    ctx.beginPath();
    ctx.arc(cxs, cys, hub, 0, Math.PI * 2);
    ctx.fillStyle = css('--vz-panel', '#fff');
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cxs, cys, Math.max(1.2, hub * 0.34), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }
  function drawGears(w, h) {
    var g = gearInfo();
    var maxR = Math.max(g.ra1, g.ra2);
    var margin = g.m * 2.2;
    setFit({ x0: -g.ra1 - margin, x1: g.a + g.ra2 + margin, y0: -maxR - margin, y1: maxR + margin });
    var accent = css('--vz-accent', '#2f6fed');
    var accent2 = css('--vz-series-2', '#e0563f');
    var sum = css('--vz-sem-sum', '#c2410c');
    var muted = css('--vz-muted', '#5b6b80');
    var line2 = css('--vz-line-2', css('--vz-line', '#d7e0ee'));
    var theta1 = omega() * time;
    var theta2 = -theta1 * g.z1 / g.z2 + Math.PI - Math.PI / g.z2;
    // 先画从动大轮，再画主动轮：啮合处小轮齿廓保持清晰，不会被打大轮的半透明填充盖住。
    drawGear(g.a, 0, g.z2, g.m, g.alpha, theta2, accent2);
    drawGear(0, 0, g.z1, g.m, g.alpha, theta1, accent);
    // 啮合线：过节点、与公切线成压力角 α，且同时切于两个基圆。
    var px = X(g.r1), py = Y(0);
    var dx = Math.sin(g.alpha), dy = Math.cos(g.alpha);
    var L = (g.ra1 + g.ra2) * 1.15;
    ctx.save();
    ctx.strokeStyle = rgbaOf(sum, 0.7);
    ctx.lineWidth = 1.4;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(X(g.r1 - dx * L), Y(0 + dy * L));
    ctx.lineTo(X(g.r1 + dx * L), Y(0 - dy * L));
    ctx.stroke();
    ctx.restore();
    // 力流：沿啮合线从主动轮指向从动轮。
    var startX = g.r1 - dx * L * 0.42, startY = dy * L * 0.42;
    var endX = g.r1 + dx * L * 0.42, endY = -dy * L * 0.42;
    drawArrow(X(startX), Y(startY), X(endX), Y(endY), sum, 2.4, false, 11);
    // 节点。
    ctx.fillStyle = sum;
    ctx.beginPath();
    ctx.arc(px, py, 3.5, 0, Math.PI * 2);
    ctx.fill();
    // 转向弧标。
    drawSpin(X(0), Y(0), Math.max(14, g.r1 * T.s * 0.55), -1, accent);
    drawSpin(X(g.a), Y(0), Math.max(14, g.r2 * T.s * 0.55), 1, accent2);
    // 轮名。
    ctx.save();
    ctx.font = font(11, 700);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = accent;
    ctx.fillText('主动轮 z₁=' + g.z1, X(0), Y(g.ra1) - 9);
    ctx.fillStyle = accent2;
    ctx.fillText('从动轮 z₂=' + g.z2, X(g.a), Y(g.ra2) - 9);
    // 中心距标注。
    var dimY = Math.max(Y(-g.ra1), Y(-g.ra2)) + 20;
    ctx.strokeStyle = muted;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(X(0), dimY - 4); ctx.lineTo(X(0), dimY + 4);
    ctx.moveTo(X(g.a), dimY - 4); ctx.lineTo(X(g.a), dimY + 4);
    ctx.moveTo(X(0), dimY); ctx.lineTo(X(g.a), dimY);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = muted;
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('中心距 a = ' + fmt(g.a, 2) + ' mm', (X(0) + X(g.a)) / 2, dimY + 5);
    ctx.restore();
    // 渐开线齿廓引注：指向主动轮右上的一颗齿，标签垫底避免压在轮齿上看不清。
    var toothAng = theta1 + Math.PI * 2 / g.z1 * 2;
    var lx = X(g.r1 * Math.cos(toothAng)), ly = Y(g.r1 * Math.sin(toothAng));
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.5);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(lx + 27, ly - 23);
    ctx.stroke();
    ctx.font = font(9.5, 600);
    var leaderText = '渐开线齿廓';
    var leaderW = ctx.measureText(leaderText).width + 10;
    roundRectPath(lx + 27, ly - 32, leaderW, 16, 8);
    ctx.fillStyle = css('--vz-panel', '#fff');
    ctx.globalAlpha = 0.86;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = muted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(leaderText, lx + 32, ly - 24);
    ctx.restore();
    // HUD。
    ctx.fillStyle = muted;
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('t = ' + fmt(time, 2) + ' s', 13, 11);
    ctx.fillStyle = css('--vz-dim', '#6a7f9f');
    ctx.fillText('n₁ = ' + fmt(g.rpm, 0) + ' r/min · n₂ = ' + fmt(g.drivenRpm, 1) + ' r/min', 13, 27);
    drawHudPill(w - 12, 10, 'i = ' + fmt(g.ratio, 2) + ' · α = ' + fmt(g.alpha * 180 / Math.PI, 0) + '°', sum);
    drawScaleBar(w, h);
    if (legend) {
      legend.innerHTML = '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent) + '"></i>主动轮</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent2) + '"></i>从动轮</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(sum) + '"></i>啮合线 / 力流</span>';
    }
  }

  // ---- 曲柄滑块 ----
  function drawSlider(w, h) {
    var sInfo = sliderInfo();
    var r = sInfo.r, l = sInfo.l;
    var margin = r * 0.45;
    setFit({ x0: -r - margin, x1: l + r + margin, y0: -r - margin, y1: r + margin });
    var accent = css('--vz-accent', '#2f6fed');
    var accent2 = css('--vz-series-2', '#e0563f');
    var green = css('--vz-series-3', '#1f9d74');
    var sum = css('--vz-sem-sum', '#c2410c');
    var muted = css('--vz-muted', '#5b6b80');
    var dim = css('--vz-dim', '#6a7f9f');
    var line2 = css('--vz-line-2', css('--vz-line', '#d7e0ee'));
    var panel2 = css('--vz-panel-2', '#1d2633');
    var st = sliderState(omega() * time + Math.PI / 3);
    var cxs = X(0), cys = Y(0);
    var pinX = X(r * Math.cos(st.theta)), pinY = Y(r * Math.sin(st.theta));
    var qx = X(st.x), qy = Y(0);
    var blockW = Math.max(18, r * T.s * 0.34);
    var blockH = Math.max(14, r * T.s * 0.26);

    // 导轨：两条水平线 + 外侧斜线阴影。
    var railL = X(-r * 1.05), railR = X(l + r * 1.02);
    ctx.save();
    ctx.strokeStyle = line2;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(railL, qy - blockH / 2 - 7); ctx.lineTo(railR, qy - blockH / 2 - 7);
    ctx.moveTo(railL, qy + blockH / 2 + 7); ctx.lineTo(railR, qy + blockH / 2 + 7);
    ctx.stroke();
    ctx.restore();
    drawHatchRect(railL, qy - blockH / 2 - 13, railR - railL, 5, 6, line2);
    drawHatchRect(railL, qy + blockH / 2 + 8, railR - railL, 5, 6, line2);
    // 机架与曲柄中心轴承。
    ctx.strokeStyle = line2;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cxs - 26, cys + blockH * 1.9);
    ctx.lineTo(cxs + 26, cys + blockH * 1.9);
    ctx.stroke();
    drawHatchRect(cxs - 26, cys + blockH * 1.9, 52, 6, 6, line2);
    // 曲柄圆（虚线）和曲柄。
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.55);
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.arc(cxs, cys, r * T.s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cxs, cys);
    ctx.lineTo(pinX, pinY);
    ctx.stroke();
    ctx.strokeStyle = accent2;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(pinX, pinY);
    ctx.lineTo(qx, qy);
    ctx.stroke();
    ctx.restore();
    // 止点虚线。
    var deadL = X(l - r), deadR = X(l + r);
    ctx.save();
    ctx.strokeStyle = rgbaOf(muted, 0.55);
    ctx.setLineDash([4, 5]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(deadL, qy - blockH * 1.45); ctx.lineTo(deadL, qy + blockH * 1.45);
    ctx.moveTo(deadR, qy - blockH * 1.45); ctx.lineTo(deadR, qy + blockH * 1.45);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = muted;
    ctx.font = font(9.5, 600);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('内止点', deadL, qy + blockH * 1.5);
    ctx.fillText('外止点', deadR, qy + blockH * 1.5);
    // 滑块：渐变金属块 + 销轴。
    ctx.save();
    var sg = ctx.createLinearGradient(0, qy - blockH / 2, 0, qy + blockH / 2);
    sg.addColorStop(0, 'rgba(255,255,255,.30)');
    sg.addColorStop(0.45, green);
    sg.addColorStop(1, 'rgba(0,0,0,.28)');
    roundRectPath(qx - blockW / 2, qy - blockH / 2, blockW, blockH, 5);
    ctx.fillStyle = green;
    ctx.fill();
    ctx.fillStyle = sg;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,.28)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
    // 铰链。
    function joint(x, y, color) {
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = panel2;
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 1.7, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    joint(cxs, cys, accent);
    joint(pinX, pinY, accent);
    joint(qx, qy, green);
    // 转角弧。
    var arcR = Math.max(26, r * T.s * 0.55);
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.7);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cxs, cys, arcR, 0, -st.theta, st.theta > 0);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = accent;
    ctx.font = font(10, 700);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('θ ' + fmt(st.theta * 180 / Math.PI, 0) + '°',
      cxs + Math.cos(st.theta / 2) * (arcR + 10), cys - Math.sin(st.theta / 2) * (arcR + 10));
    // 位移箭头。
    var innerX = X(l - r);
    var arrowY = qy + blockH / 2 + 22;
    if (Math.abs(qx - innerX) > 2) {
      drawArrow(innerX, arrowY, qx, arrowY, sum, 1.8, false, 7);
      ctx.fillStyle = sum;
      ctx.font = font(9.5, 600);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('s = ' + fmt(st.x - (l - r), 1) + ' mm', (innerX + qx) / 2, arrowY + 4);
    }
    // 滑块推力箭头。
    drawArrow(qx + blockW / 2 + 4, qy, qx + blockW / 2 + 34, qy, sum, 2, false, 8);
    // HUD。
    ctx.fillStyle = muted;
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('t = ' + fmt(time, 2) + ' s', 13, 11);
    ctx.fillStyle = dim;
    ctx.fillText('θ = ' + fmt(st.theta * 180 / Math.PI, 1) + '° · v = ' + fmt(st.v / 1000, 2) + ' m/s', 13, 27);
    drawHudPill(w - 12, 10, 'λ = r/l = ' + fmt(sInfo.ratio, 2), sum);
    drawScaleBar(w, h);
    if (legend) {
      legend.innerHTML = '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent) + '"></i>曲柄</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent2) + '"></i>连杆</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(green) + '"></i>滑块</span>';
    }
  }

  // ---- 四连杆 ----
  function fourBarBounds() {
    var a = num('a', 120), b = Math.max(1, num('b', 40));
    var minX = Math.min(0, a), maxX = Math.max(0, a);
    var minY = 0, maxY = 0;
    for (var i = 0; i < 360; i++) {
      var sol = fourBarSolve(i * Math.PI / 180);
      if (!sol) continue;
      minX = Math.min(minX, sol.B.x, sol.C.x);
      maxX = Math.max(maxX, sol.B.x, sol.C.x);
      minY = Math.min(minY, sol.B.y, sol.C.y);
      maxY = Math.max(maxY, sol.B.y, sol.C.y);
    }
    minX = Math.min(minX, -b);
    maxX = Math.max(maxX, a + b);
    var span = Math.max(maxX - minX, maxY - minY, 1);
    var pad = span * 0.16 + 4;
    return { x0: minX - pad, x1: maxX + pad, y0: minY - pad, y1: maxY + pad };
  }
  function drawFourBar(w, h) {
    var f = fourBarInfo();
    var a = f.a, b = f.b, c = f.c, d = f.d;
    setFit(fourBarBounds());
    var accent = css('--vz-accent', '#2f6fed');
    var accent2 = css('--vz-series-2', '#e0563f');
    var green = css('--vz-series-3', '#1f9d74');
    var sum = css('--vz-sem-sum', '#c2410c');
    var muted = css('--vz-muted', '#5b6b80');
    var dim = css('--vz-dim', '#6a7f9f');
    var line2 = css('--vz-line-2', css('--vz-line', '#d7e0ee'));
    var panel2 = css('--vz-panel-2', '#1d2633');
    var theta = omega() * time + Math.PI / 3;
    var sol = fourBarSolve(theta);
    if (!sol) {
      ctx.save();
      ctx.fillStyle = css('--vz-warn', '#d97706');
      ctx.font = font(13, 700);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('这组尺寸无法装配：请调大/调小连杆或摇杆', w / 2, h / 2);
      ctx.restore();
      drawScaleBar(w, h);
      return;
    }
    var Ax = X(0), Ay = Y(0), Dx = X(a), Dy = Y(0);
    var Bx = X(sol.B.x), By = Y(sol.B.y);
    var Cx = X(sol.C.x), Cy = Y(sol.C.y);
    // 地面：机架 + 两个固定铰支座。
    ctx.save();
    ctx.strokeStyle = line2;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(Ax, Ay); ctx.lineTo(Dx, Dy);
    ctx.stroke();
    drawHatchRect(Math.min(Ax, Dx) - 14, Ay + 1, Math.abs(Dx - Ax) + 28, 7, 6, line2);
    ctx.restore();
    function ground(x, y) {
      ctx.save();
      ctx.fillStyle = panel2;
      ctx.strokeStyle = line2;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(x, y - 8);
      ctx.lineTo(x - 9, y + 7);
      ctx.lineTo(x + 9, y + 7);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
    ground(Ax, Ay);
    ground(Dx, Dy);
    // 摇杆摆角范围：按真实极限位置画弧，而不是画满半圈。
    if (isFinite(f.swing) && f.swing > 0.5 && isFinite(f.minA) && isFinite(f.maxA)) {
      ctx.save();
      ctx.strokeStyle = rgbaOf(green, 0.35);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.arc(Dx, Dy, d * T.s, -f.maxA, -f.minA, false);
      ctx.stroke();
      ctx.restore();
    }
    // 曲柄圆。
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.45);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.arc(Ax, Ay, b * T.s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    // 连杆中点轨迹（最近约 3 秒）：四连杆最值得看的运动曲线。
    var midX = (sol.B.x + sol.C.x) / 2, midY = (sol.B.y + sol.C.y) / 2;
    if (playing) {
      var lastP = couplerTrail[couplerTrail.length - 1];
      if (!lastP || Math.abs(lastP.x - midX) > 1e-6 || Math.abs(lastP.y - midY) > 1e-6) {
        couplerTrail.push({ x: midX, y: midY });
        if (couplerTrail.length > 220) couplerTrail.shift();
      }
    }
    if (couplerTrail.length > 1) {
      ctx.save();
      ctx.strokeStyle = rgbaOf(sum, 0.45);
      ctx.lineWidth = 1.4;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (var ti = 0; ti < couplerTrail.length; ti++) {
        var tp = couplerTrail[ti];
        var tx = X(tp.x), ty = Y(tp.y);
        if (ti === 0) ctx.moveTo(tx, ty);
        else ctx.lineTo(tx, ty);
      }
      ctx.stroke();
      ctx.restore();
    }
    // 三根杆：曲柄 / 连杆 / 摇杆。
    function link(x1, y1, x2, y2, color, width) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    }
    link(Ax, Ay, Bx, By, accent, 5);
    link(Bx, By, Cx, Cy, accent2, 4);
    link(Cx, Cy, Dx, Dy, green, 4.5);
    function joint(x, y, color, r0) {
      ctx.beginPath();
      ctx.arc(x, y, r0 || 5, 0, Math.PI * 2);
      ctx.fillStyle = panel2;
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 1.7, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    joint(Ax, Ay, accent);
    joint(Bx, By, accent);
    joint(Cx, Cy, accent2);
    joint(Dx, Dy, green);
    // 连杆中点。
    ctx.fillStyle = sum;
    ctx.beginPath();
    ctx.arc(X(midX), Y(midY), 3, 0, Math.PI * 2);
    ctx.fill();
    // 转角弧与摇杆角。
    var arcR = Math.max(24, b * T.s * 0.7);
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.7);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(Ax, Ay, arcR, 0, -theta, theta > 0);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = accent;
    ctx.font = font(10, 700);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('θ ' + fmt(theta * 180 / Math.PI, 0) + '°',
      Ax + Math.cos(theta / 2) * (arcR + 9), Ay - Math.sin(theta / 2) * (arcR + 9));
    // HUD 与图例。
    ctx.fillStyle = muted;
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('t = ' + fmt(time, 2) + ' s', 13, 11);
    ctx.fillStyle = dim;
    ctx.fillText('曲柄转角 θ = ' + fmt(theta * 180 / Math.PI, 1) + '°', 13, 27);
    drawHudPill(w - 12, 10, f.type, sum);
    drawScaleBar(w, h);
    if (legend) {
      legend.innerHTML = '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent) + '"></i>曲柄</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(accent2) + '"></i>连杆</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(green) + '"></i>摇杆</span>' +
        '<span class="vz-legend-item"><i style="background:' + escapeHtml(sum) + '"></i>连杆中点轨迹</span>';
    }
  }

  function draw() {
    var size = resize();
    var w = size.w, h = size.h;
    ctx.clearRect(0, 0, w, h);
    drawStageBg(w, h);
    T.w = w;
    T.h = h;
    if (kind === 'gears') drawGears(w, h);
    else if (kind === 'slider-crank') drawSlider(w, h);
    else drawFourBar(w, h);
  }

  function autoDuration() {
    var rpm = Math.abs(num('rpm', 60));
    if (!(rpm > 1e-6)) return 8;
    var rev = 60 / rpm;
    return Math.max(4, Math.min(20, rev * 2));
  }
  function resetSim() {
    time = 0;
    couplerTrail.length = 0;
    last = 0;
    draw();
    updateReadouts(true);
  }
  function tick(now) {
    if (!playing) return;
    if (!last) last = now;
    var dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    time += dt;
    // @ts-ignore -- iframe 注入
    var d = Number(SPEC.model && SPEC.model.duration);
    if (!(d >= 2)) d = autoDuration();
    if (time > d) {
      time = 0;
      couplerTrail.length = 0;
    }
    draw();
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
  updateReadouts(true);
  updatePlayBtn();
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

