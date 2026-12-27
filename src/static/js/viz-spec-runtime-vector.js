// @ts-check
// ====== 矢量模板运行时（会被 String() 嵌进 iframe）======
// 只依赖 SPEC、evalExpr、VZ_WORDS 与浏览器全局。等比例坐标，支持矢量、路径、
// 标注与可选网格矢量场；拖拽/滚轮/双击与 line 模板同一套交互。
function _vizSpecVectorRuntime() {
  var canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('vzCanvas'));
  if (!canvas) return;
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  var wrap = /** @type {HTMLElement} */ (canvas.parentNode);
  var tip = document.getElementById('vzTip');
  var legend = document.getElementById('vzLegend');
  var controls = document.getElementById('vzControls');
  var readouts = document.getElementById('vzReadouts');
  // @ts-ignore -- iframe 注入
  var INV = (typeof VZ_INV === 'object' && VZ_INV) ? VZ_INV : null;
  var FALLBACK_PALETTE = ['#2f6fed', '#e0563f', '#1f9d74', '#8a5cf6', '#d08a00', '#0f8fa8'];
  // @ts-ignore -- iframe 注入
  var data = SPEC.data || {};
  // P1：默认开网格（契约里旧默认是 x/y 两条轴）。
  var guides = (Array.isArray(data.guides) && data.guides.length) ? data.guides : ['x', 'y', 'grid'];
  var params = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { params[p.id] = Number(p.value); });
  var paramDefs = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { if (p && p.id) paramDefs[p.id] = p; });
  var derivedDefs = {};
  // @ts-ignore -- iframe 注入
  (SPEC.derived || []).forEach(function (d) { if (d && d.id) derivedDefs[d.id] = d; });
  var vectors = [];
  var paths = [];
  var annotations = [];
  var field = null;
  var construction = { quads: [], angles: [], projections: [] };
  var arrowMax = 1;
  var view = null;
  var userView = false;
  var drag = null;
  var tipDrag = null;
  var hover = null;
  var hoverVector = -1;
  var lastRo = null;
  var labelBoxes = [];
  // P2：合力尖端的 0.8s 渐隐轨迹；只在用户拖参数/拖箭头时记录，初始加载不画。
  var tail = [];
  var tailRaf = 0;
  var TAIL_MS = 800;

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // 读数按物理量固定语义色：F₁ 青、F₂ 绿、合力橙红（分力/切向/法向按顺序归位）。
  function roSem(label) {
    var s = String(label || '');
    if (/合力|合矢量|合速度|合成|总量/.test(s)) return ' ro-sum';
    if (/^F\s*1\b|^F₁|分力\s*1|切向/.test(s)) return ' ro-f1';
    if (/^F\s*2\b|^F₂|分力\s*2|法向/.test(s)) return ' ro-f2';
    if (s.indexOf('动能') >= 0) return ' ro-kinetic';
    if (s.indexOf('势能') >= 0) return ' ro-potential';
    if (/机械能|总能量/.test(s)) return ' ro-total';
    return '';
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
  function rgbaOf(color, alpha) {
    var c = String(color == null ? '' : color).trim();
    var m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (m) {
      var h = m[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      var n = parseInt(h, 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
    }
    var m2 = c.match(/^rgba?\(([^)]+)\)$/);
    if (m2) {
      var p = m2[1].split(',').map(function (x) { return x.trim(); });
      if (p.length >= 3) return 'rgba(' + p[0] + ',' + p[1] + ',' + p[2] + ',' + alpha + ')';
    }
    return c;
  }
  // 仪器底：细网格 22px + 主网格 110px + 中心聚光 + 四角暗角（与振动模板同口径）。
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
  function paletteColor(index) {
    return css('--vz-series-' + (index % 6 + 1), FALLBACK_PALETTE[index % FALLBACK_PALETTE.length]);
  }
  function colorOf(v, index) {
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(v || '')) ? v : paletteColor(index);
  }
  function font(size, weight) {
    return (weight ? weight + ' ' : '') + size + 'px ' + css('--vz-font-ui', 'system-ui,sans-serif');
  }
  function fmt(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    var d = (digits == null ? 3 : digits);
    var av = Math.abs(v);
    if (av < 1e-9) return '0';
    if (av >= 1000 || (av > 0 && av < 0.001)) return v.toExponential(2);
    return String(Number(v.toFixed(d)));
  }
  function evalNum(value, vars, xv, yv) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value !== 'string' || !value) return NaN;
    var local = {};
    Object.keys(vars).forEach(function (k) { local[k] = vars[k]; });
    local.x = xv == null ? 0 : xv;
    local.y = yv == null ? 0 : yv;
    // @ts-ignore -- iframe 注入
    try { return evalExpr(value, local); } catch (e) { return NaN; }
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
  function niceStep(span, count) {
    var raw = span / Math.max(2, count);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var n = raw / pow;
    var step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
    return step || 1;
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
  // 参数依赖：表达式里出现的参数（含 derived 展开），拖箭头尖端时只动这些参数。
  function depsOfExpr(expr, seen) {
    var out = {};
    if (typeof expr !== 'string') return out;
    expr.replace(/[A-Za-z_][A-Za-z0-9_]*/g, function (name) {
      if (paramDefs[name]) out[name] = true;
      else if (derivedDefs[name] && !seen[name]) {
        seen[name] = true;
        var sub = depsOfExpr(derivedDefs[name].expr, seen);
        Object.keys(sub).forEach(function (k) { out[k] = true; });
        seen[name] = false;
      }
      return name;
    });
    return out;
  }
  function depsOfVector(v) {
    var out = {};
    var parts = [];
    (v.from || [0, 0]).forEach(function (x) { parts.push(x); });
    (v.to || []).forEach(function (x) { parts.push(x); });
    parts.forEach(function (part) {
      var sub = depsOfExpr(part, {});
      Object.keys(sub).forEach(function (k) { out[k] = true; });
    });
    return Object.keys(out);
  }
  function drawArrow(x1, y1, x2, y2, color, width, dashed, head, alpha, outline) {
    var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy);
    if (!isFinite(len) || len < 0.5) return;
    ctx.save();
    if (alpha != null) ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width || 2;
    ctx.setLineDash(dashed ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);
    var h = Math.min(head || 10, len * 0.5);
    var a = Math.atan2(dy, dx);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - h * Math.cos(a - 0.42), y2 - h * Math.sin(a - 0.42));
    ctx.lineTo(x2 - h * Math.cos(a + 0.42), y2 - h * Math.sin(a + 0.42));
    ctx.closePath();
    ctx.fill();
    if (outline) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }
    ctx.restore();
  }
  function arrowMetrics(mag) {
    var r = arrowMax > 0 ? Math.min(1, mag / arrowMax) : 0;
    var k = Math.sqrt(Math.max(0, r));
    return { width: 1.7 + 2.5 * k, head: 7 + 7 * k };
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
  function shortLabel(text) {
    var s = String(text == null ? '' : text);
    return s.length > 22 ? s.slice(0, 22) + '…' : s;
  }
  function labelMetrics(text) {
    ctx.save();
    ctx.font = font(12, '600');
    var w = ctx.measureText(String(text)).width;
    ctx.restore();
    return { w: w + 10, h: 18 };
  }
  function clampBox(box) {
    var w = canvas.clientWidth || 600;
    var h = canvas.clientHeight || 400;
    box.w = Math.min(box.w, Math.max(40, w - 8));
    box.x = Math.max(3, Math.min(w - box.w - 3, box.x));
    box.y = Math.max(3, Math.min(h - box.h - 3, box.y));
    return box;
  }
  function boxOverlaps(a, b) {
    return !(a.x + a.w + 2 < b.x || b.x + b.w + 2 < a.x || a.y + a.h + 2 < b.y || b.y + b.h + 2 < a.y);
  }
  function drawLabelBox(text, box, color) {
    ctx.save();
    ctx.fillStyle = rgbaOf(css('--vz-panel', '#fff'), 0.84);
    roundRectPath(box.x, box.y, box.w, box.h, 5);
    ctx.fill();
    ctx.strokeStyle = rgbaOf(css('--vz-line-2', '#ccc'), 0.6);
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = font(12, '600');
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, box.x + 5, box.y + box.h / 2 + 0.5);
    ctx.restore();
    labelBoxes.push(box);
  }
  function placeVectorLabel(text, x2, y2, color) {
    var t = shortLabel(text);
    var m = labelMetrics(t);
    var cands = [
      { x: x2 + 9, y: y2 - 23 }, { x: x2 + 9, y: y2 + 5 },
      { x: x2 - m.w - 9, y: y2 - 23 }, { x: x2 - m.w - 9, y: y2 + 5 },
      { x: x2 - m.w / 2, y: y2 - 29 }, { x: x2 - m.w / 2, y: y2 + 11 }
    ];
    var pick = null;
    for (var i = 0; i < cands.length; i++) {
      var b = clampBox({ x: cands[i].x, y: cands[i].y, w: m.w, h: m.h });
      if (!labelBoxes.some(function (box) { return boxOverlaps(box, b); })) { pick = b; break; }
    }
    if (!pick) pick = clampBox({ x: cands[0].x, y: cands[0].y, w: m.w, h: m.h });
    drawLabelBox(t, pick, color);
  }
  function fixedLabel(text, x, y, color, align, baseline) {
    var t = shortLabel(text);
    var m = labelMetrics(t);
    var box = { w: m.w, h: m.h, x: x, y: y };
    if (align === 'center') box.x = x - m.w / 2;
    else if (align === 'right') box.x = x - m.w;
    if (baseline === 'middle') box.y = y - m.h / 2;
    else if (baseline === 'bottom') box.y = y - m.h;
    drawLabelBox(t, clampBox(box), color);
  }
  function buildField(vars) {
    if (!data.field) return null;
    var f = data.field;
    var stepX = Math.max(1e-6, Math.abs(Number(f.x.step) || 0.1));
    var stepY = Math.max(1e-6, Math.abs(Number(f.y.step) || 0.1));
    var xs = [], ys = [];
    for (var x = f.x.min; x <= f.x.max + 1e-9; x += stepX) xs.push(x);
    for (var y = f.y.min; y <= f.y.max + 1e-9; y += stepY) ys.push(y);
    var arrows = [], maxMag = 0;
    xs.forEach(function (xv) {
      ys.forEach(function (yv) {
        var fx = evalNum(f.expr[0], vars, xv, yv);
        var fy = evalNum(f.expr[1], vars, xv, yv);
        if (isFinite(fx) && isFinite(fy)) {
          var mag = Math.sqrt(fx * fx + fy * fy);
          if (mag > maxMag) maxMag = mag;
          arrows.push({ x: xv, y: yv, fx: fx, fy: fy, mag: mag });
        }
      });
    });
    var cell = Math.min(stepX, stepY);
    var scale = f.scale != null ? Number(f.scale) : (maxMag > 0 ? cell * 0.8 / maxMag : 0);
    return {
      arrows: arrows,
      scale: scale,
      color: colorOf(f.color, 0),
      x0: f.x.min, x1: f.x.max, y0: f.y.min, y1: f.y.max
    };
  }
  function buildAll() {
    var vars = derivedValues();
    vectors = [];
    arrowMax = 1;
    (data.vectors || []).forEach(function (v, i) {
      var from = v.from ? [evalNum(v.from[0], vars), evalNum(v.from[1], vars)] : [0, 0];
      var to = [evalNum(v.to[0], vars), evalNum(v.to[1], vars)];
      if (!isFinite(from[0]) || !isFinite(from[1]) || !isFinite(to[0]) || !isFinite(to[1])) return;
      var dx = to[0] - from[0], dy = to[1] - from[1];
      var mag = Math.sqrt(dx * dx + dy * dy);
      if (mag > arrowMax) arrowMax = mag;
      vectors.push({
        specIndex: i,
        label: v.label || ('矢量 ' + (i + 1)),
        from: from,
        to: to,
        color: colorOf(v.color, i),
        dashed: !!v.dashed,
        mag: mag,
        paramDeps: depsOfVector(v),
        isResultant: false
      });
    });
    paths = [];
    (data.paths || []).forEach(function (p, i) {
      var pts = [];
      (p.points || []).forEach(function (pt) {
        var x = evalNum(pt[0], vars), y = evalNum(pt[1], vars);
        if (isFinite(x) && isFinite(y)) pts.push([x, y]);
      });
      if (pts.length) {
        paths.push({
          label: p.label || '',
          points: pts,
          color: colorOf(p.color, i + vectors.length),
          closed: !!p.closed,
          dashed: !!p.dashed
        });
      }
    });
    annotations = [];
    (data.annotations || []).forEach(function (a) {
      var x = evalNum(a.x, vars), y = evalNum(a.y, vars);
      if (isFinite(x) && isFinite(y)) annotations.push({ x: x, y: y, text: a.text || '' });
    });
    field = buildField(vars);
    buildConstruction();
    // 旧内容单常把平行四边形也画成 data.paths；与模板自动构造重复，且容易把另一条对角线画出来。
    if (construction.quads.length) {
      paths = paths.filter(function (p) { return !/平行四边形/.test(p.label || ''); });
    }
  }
  function eqPoint(a, b) {
    var tol = 1e-6 * Math.max(1, Math.abs(a[0]), Math.abs(a[1]), Math.abs(b[0]), Math.abs(b[1]));
    return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
  }
  // 同起点的两个矢量自动补平行四边形、对角线、夹角弧；单矢量补分量虚线投影。
  function buildConstruction() {
    construction = { quads: [], angles: [], projections: [] };
    if (field || !vectors.length || vectors.length > 8) return;
    var groups = [];
    vectors.forEach(function (v, i) {
      var g = null;
      for (var k = 0; k < groups.length; k++) {
        if (eqPoint(v.from, groups[k].from)) { g = groups[k]; break; }
      }
      if (!g) { g = { from: v.from.slice(), items: [] }; groups.push(g); }
      g.items.push(i);
    });
    groups.forEach(function (g) {
      if (g.items.length >= 2) {
        /** @type {any} */ var best = null;
        for (var a = 0; a < g.items.length; a++) {
          for (var b = a + 1; b < g.items.length; b++) {
            var ia = g.items[a], ib = g.items[b];
            var va = vectors[ia], vb = vectors[ib];
            var ax = va.to[0] - va.from[0], ay = va.to[1] - va.from[1];
            var bx = vb.to[0] - vb.from[0], by = vb.to[1] - vb.from[1];
            var ma = Math.sqrt(ax * ax + ay * ay);
            var mb = Math.sqrt(bx * bx + by * by);
            if (ma < 1e-9 || mb < 1e-9) continue;
            var cross = ax * by - ay * bx;
            var dot = ax * bx + ay * by;
            var ang = Math.atan2(Math.abs(cross), dot);
            if (ang < 0.10 || ang > Math.PI - 0.10) continue;
            var sum = [va.from[0] + ax + bx, va.from[1] + ay + by];
            var diag = -1;
            for (var c = 0; c < g.items.length; c++) {
              if (c === a || c === b) continue;
              var vk = vectors[g.items[c]];
              if (eqPoint(vk.to, sum)) { diag = g.items[c]; break; }
            }
            var score = ma + mb + (diag >= 0 ? 1e6 : 0);
            if (!best || score > best.score) {
              best = { a: ia, b: ib, diag: diag, sum: sum, from: g.from.slice(), angle: ang, score: score };
            }
          }
        }
        if (best && (g.items.length === 2 || best.diag >= 0)) {
          construction.quads.push(best);
          construction.angles.push(best);
          if (best.diag >= 0) vectors[best.diag].isResultant = true;
        }
      } else if (g.items.length === 1) {
        var i = g.items[0], v = vectors[i];
        var dx = v.to[0] - v.from[0], dy = v.to[1] - v.from[1];
        var mag = Math.sqrt(dx * dx + dy * dy);
        if (mag < 1e-9) return;
        if (Math.abs(dx) > mag * 0.04 && Math.abs(dy) > mag * 0.04) {
          construction.projections.push({ i: i, from: v.from.slice(), end: v.to.slice() });
        }
      }
    });
  }
  function hasPathEdge(p1, p2) {
    return paths.some(function (p) {
      var n = p.points.length;
      var last = p.closed ? n : n - 1;
      for (var i = 0; i < last; i++) {
        var a = p.points[i], b = p.points[(i + 1) % n];
        if ((eqPoint(a, p1) && eqPoint(b, p2)) || (eqPoint(a, p2) && eqPoint(b, p1))) return true;
      }
      return false;
    });
  }
  function unitOf() {
    var u = '';
    // @ts-ignore -- iframe 注入
    (SPEC.readouts || []).some(function (r) {
      if (r && r.unit && r.unit !== '°') { u = r.unit; return true; }
      return false;
    });
    if (!u) {
      // @ts-ignore -- iframe 注入
      (SPEC.symbols || []).some(function (s) {
        if (s && s.unit && s.unit !== '°') { u = s.unit; return true; }
        return false;
      });
    }
    return u;
  }
  function bounds() {
    var xs = [], ys = [];
    vectors.forEach(function (v) {
      xs.push(v.from[0], v.to[0]);
      ys.push(v.from[1], v.to[1]);
    });
    construction.quads.forEach(function (q) {
      xs.push(q.sum[0]);
      ys.push(q.sum[1]);
    });
    paths.forEach(function (p) {
      p.points.forEach(function (pt) { xs.push(pt[0]); ys.push(pt[1]); });
    });
    annotations.forEach(function (a) { xs.push(a.x); ys.push(a.y); });
    if (field) { xs.push(field.x0, field.x1); ys.push(field.y0, field.y1); }
    var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    xs.forEach(function (x) { if (isFinite(x)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); } });
    ys.forEach(function (y) { if (isFinite(y)) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); } });
    if (!isFinite(x0) || !isFinite(x1) || x0 === x1) { x0 = -1; x1 = 1; }
    if (!isFinite(y0) || !isFinite(y1) || y0 === y1) { y0 = -1; y1 = 1; }
    var xp = (x1 - x0) * 0.14 || 1;
    var yp = (y1 - y0) * 0.14 || 1;
    return { x0: x0 - xp, x1: x1 + xp, y0: y0 - yp, y1: y1 + yp };
  }
  function plotBox(w, h) {
    return { l: 46, r: 24, t: 20, b: 38, w: Math.max(40, w - 70), h: Math.max(40, h - 58) };
  }
  function transform(size, v) {
    var pad = plotBox(size.w, size.h);
    var s = Math.min(pad.w / (v.x1 - v.x0), pad.h / (v.y1 - v.y0));
    var ox = pad.l + (pad.w - (v.x1 - v.x0) * s) / 2;
    var oy = pad.t + (pad.h - (v.y1 - v.y0) * s) / 2;
    return {
      s: s, ox: ox, oy: oy, pad: pad,
      x: function (x) { return ox + (x - v.x0) * s; },
      y: function (y) { return oy + (v.y1 - y) * s; }
    };
  }
  function drawGrid(t, v) {
    var step = niceStep(Math.max(v.x1 - v.x0, v.y1 - v.y0), 8);
    ctx.strokeStyle = css('--vz-grid', '#e8eef7');
    ctx.lineWidth = 1;
    ctx.beginPath();
    var x, y;
    for (x = Math.ceil(v.x0 / step) * step; x <= v.x1; x += step) {
      var px = Math.round(t.x(x)) + 0.5;
      ctx.moveTo(px, t.pad.t);
      ctx.lineTo(px, t.pad.t + t.pad.h);
    }
    for (y = Math.ceil(v.y0 / step) * step; y <= v.y1; y += step) {
      var py = Math.round(t.y(y)) + 0.5;
      ctx.moveTo(t.pad.l, py);
      ctx.lineTo(t.pad.l + t.pad.w, py);
    }
    ctx.stroke();
  }
  function drawAxes(t, v) {
    var axis = css('--vz-axis', '#7d8ca0');
    var muted = css('--vz-muted', '#5b6b80');
    var axisY = t.y(0);
    if (!isFinite(axisY) || axisY < t.pad.t || axisY > t.pad.t + t.pad.h) {
      axisY = v.y0 > 0 ? t.pad.t + t.pad.h : t.pad.t;
    }
    var axisX = t.x(0);
    if (!isFinite(axisX) || axisX < t.pad.l || axisX > t.pad.l + t.pad.w) {
      axisX = v.x0 > 0 ? t.pad.l : t.pad.l + t.pad.w;
    }
    ctx.strokeStyle = axis;
    ctx.lineWidth = 1;
    if (guides.indexOf('x') !== -1) {
      ctx.beginPath();
      ctx.moveTo(t.pad.l, axisY + 0.5);
      ctx.lineTo(t.pad.l + t.pad.w, axisY + 0.5);
      ctx.stroke();
      drawArrow(t.pad.l + t.pad.w - 16, axisY, t.pad.l + t.pad.w - 2, axisY, axis, 1.2, false, 7, 0.9);
    }
    if (guides.indexOf('y') !== -1) {
      ctx.beginPath();
      ctx.moveTo(axisX + 0.5, t.pad.t);
      ctx.lineTo(axisX + 0.5, t.pad.t + t.pad.h);
      ctx.stroke();
      drawArrow(axisX, t.pad.t + 16, axisX, t.pad.t + 2, axis, 1.2, false, 7, 0.9);
    }
    ctx.fillStyle = muted;
    ctx.font = font(11);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var stepX = niceStep(v.x1 - v.x0, 8);
    for (var x = Math.ceil(v.x0 / stepX) * stepX; x <= v.x1; x += stepX) {
      if (Math.abs(x) < stepX * 1e-6) continue;
      var px = t.x(x);
      if (px < t.pad.l || px > t.pad.l + t.pad.w) continue;
      ctx.fillText(fmt(x), px, Math.min(t.pad.t + t.pad.h + 4, axisY + 4));
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    var stepY = niceStep(v.y1 - v.y0, 6);
    for (var y = Math.ceil(v.y0 / stepY) * stepY; y <= v.y1; y += stepY) {
      if (Math.abs(y) < stepY * 1e-6) continue;
      var py = t.y(y);
      if (py < t.pad.t || py > t.pad.t + t.pad.h) continue;
      ctx.fillText(fmt(y), Math.max(t.pad.l - 4, axisX - 4), py);
    }
    // 轴端小箭头会占用最后一点空间，轴名放箭头内侧。
    ctx.font = font(10.5, '700');
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    if (guides.indexOf('x') !== -1) ctx.fillText('x', t.pad.l + t.pad.w - 4, axisY - 5);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    if (guides.indexOf('y') !== -1) ctx.fillText('y', axisX + 6, t.pad.t + 2);
  }
  function drawConstruction(t) {
    if (!construction.quads.length) return;
    var accent = css('--vz-accent', '#2f6fed');
    construction.quads.forEach(function (q) {
      var from = q.from, A = vectors[q.a].to, B = vectors[q.b].to, S = q.sum;
      var p0 = { x: t.x(from[0]), y: t.y(from[1]) };
      var pA = { x: t.x(A[0]), y: t.y(A[1]) };
      var pB = { x: t.x(B[0]), y: t.y(B[1]) };
      var pS = { x: t.x(S[0]), y: t.y(S[1]) };
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(pA.x, pA.y);
      ctx.lineTo(pS.x, pS.y);
      ctx.lineTo(pB.x, pB.y);
      ctx.closePath();
      ctx.fillStyle = rgbaOf(accent, 0.07);
      ctx.fill();
      ctx.strokeStyle = rgbaOf(accent, 0.5);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      if (!hasPathEdge(A, S)) { ctx.moveTo(pA.x, pA.y); ctx.lineTo(pS.x, pS.y); }
      if (!hasPathEdge(B, S)) { ctx.moveTo(pB.x, pB.y); ctx.lineTo(pS.x, pS.y); }
      if (q.diag < 0 && !hasPathEdge(from, S)) { ctx.moveTo(p0.x, p0.y); ctx.lineTo(pS.x, pS.y); }
      ctx.stroke();
      ctx.restore();
    });
  }
  function rightAngleMark(corner, a, b, color) {
    var ux = a.x - corner.x, uy = a.y - corner.y;
    var vx = b.x - corner.x, vy = b.y - corner.y;
    var lu = Math.sqrt(ux * ux + uy * uy), lv = Math.sqrt(vx * vx + vy * vy);
    if (lu < 10 || lv < 10) return;
    var s = 6;
    var p1 = { x: corner.x + ux / lu * s, y: corner.y + uy / lu * s };
    var p2 = { x: corner.x + vx / lv * s, y: corner.y + vy / lv * s };
    var p3 = { x: p1.x + vx / lv * s, y: p1.y + vy / lv * s };
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p3.x, p3.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
  }
  function drawProjections(t) {
    construction.projections.forEach(function (pr) {
      var v = vectors[pr.i];
      var from = pr.from, end = pr.end;
      var dx = end[0] - from[0], dy = end[1] - from[1];
      var c1 = [from[0] + dx, from[1]], c2 = [from[0], from[1] + dy];
      var p0 = { x: t.x(from[0]), y: t.y(from[1]) };
      var pe = { x: t.x(end[0]), y: t.y(end[1]) };
      var pc1 = { x: t.x(c1[0]), y: t.y(c1[1]) };
      var pc2 = { x: t.x(c2[0]), y: t.y(c2[1]) };
      ctx.save();
      ctx.strokeStyle = rgbaOf(v.color, 0.55);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(pe.x, pe.y); ctx.lineTo(pc1.x, pc1.y);
      ctx.moveTo(pe.x, pe.y); ctx.lineTo(pc2.x, pc2.y);
      ctx.stroke();
      ctx.setLineDash([]);
      rightAngleMark(pc1, p0, pe, rgbaOf(v.color, 0.55));
      rightAngleMark(pc2, p0, pe, rgbaOf(v.color, 0.55));
      ctx.restore();
    });
  }
  function drawScaleBar(t) {
    var unit = unitOf();
    var targetPx = 86;
    var raw = targetPx / Math.max(1e-9, t.s);
    var step = niceStep(raw, 4);
    var px = step * t.s;
    if (px < 32) { step *= 2; px = step * t.s; }
    if (px > 150) { step /= 2; px = step * t.s; }
    var x1 = t.pad.l + t.pad.w - 12;
    var x0 = x1 - px;
    var y = t.pad.t + t.pad.h - 12;
    if (x0 < t.pad.l + 8) return;
    ctx.save();
    ctx.strokeStyle = css('--vz-muted', '#5b6b80');
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x0, y); ctx.lineTo(x1, y);
    ctx.moveTo(x0, y - 4); ctx.lineTo(x0, y + 4);
    ctx.moveTo(x1, y - 4); ctx.lineTo(x1, y + 4);
    ctx.stroke();
    ctx.fillStyle = css('--vz-muted', '#5b6b80');
    ctx.font = font(10.5, '600');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fmt(step) + (unit ? ' ' + unit : ''), (x0 + x1) / 2, y - 6);
    ctx.restore();
  }
  function distToSegment(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return Math.sqrt((px - x1) * (px - x1) + (py - y1) * (py - y1));
    var t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    var qx = x1 + t * dx, qy = y1 + t * dy;
    return Math.sqrt((px - qx) * (px - qx) + (py - qy) * (py - qy));
  }
  function nearestVector(px, py, t) {
    var best = -1, bestD = 13;
    vectors.forEach(function (v, i) {
      var d = distToSegment(px, py, t.x(v.from[0]), t.y(v.from[1]), t.x(v.to[0]), t.y(v.to[1]));
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }
  function nearestDraggableTip(px, py, t) {
    var best = -1, bestD = 16;
    vectors.forEach(function (v, i) {
      if (!v.paramDeps || !v.paramDeps.length) return;
      var x = t.x(v.to[0]), y = t.y(v.to[1]);
      var d = Math.sqrt((px - x) * (px - x) + (py - y) * (py - y));
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }
  function resultantVector() {
    for (var i = 0; i < vectors.length; i++) {
      if (vectors[i].isResultant) return vectors[i];
    }
    return null;
  }
  function nowMs() {
    return (window.performance && window.performance.now) ? window.performance.now() : Date.now();
  }
  function recordTail() {
    var r = resultantVector();
    if (!r) return;
    var lastPoint = tail[tail.length - 1];
    if (lastPoint && Math.abs(lastPoint.x - r.to[0]) < 1e-9 && Math.abs(lastPoint.y - r.to[1]) < 1e-9) return;
    tail.push({ x: r.to[0], y: r.to[1], born: nowMs() });
    if (tail.length > 160) tail.shift();
    kickTail();
  }
  function purgeTail(now) {
    while (tail.length && now - tail[0].born > TAIL_MS) tail.shift();
  }
  function tailTick(now) {
    purgeTail(now);
    draw();
    if (tail.length) tailRaf = requestAnimationFrame(tailTick);
    else tailRaf = 0;
  }
  function kickTail() {
    if (tailRaf) return;
    tailRaf = requestAnimationFrame(tailTick);
  }
  function drawTail(t) {
    if (tail.length < 2) return;
    var now = nowMs();
    var r = resultantVector();
    var color = r ? r.color : css('--vz-sem-sum', '#c2410c');
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (var i = 1; i < tail.length; i++) {
      var age = (now - tail[i].born) / TAIL_MS;
      if (age < 0) age = 0;
      if (age > 1) continue;
      ctx.strokeStyle = rgbaOf(color, (1 - age) * 0.55);
      ctx.lineWidth = 1 + (1 - age) * 2.4;
      ctx.beginPath();
      ctx.moveTo(t.x(tail[i - 1].x), t.y(tail[i - 1].y));
      ctx.lineTo(t.x(tail[i].x), t.y(tail[i].y));
      ctx.stroke();
    }
    ctx.restore();
  }
  function draw() {
    if (!view) view = bounds();
    var size = resize();
    var t = transform(size, view);
    ctx.clearRect(0, 0, size.w, size.h);
    drawStageBg(size.w, size.h);
    if (guides.indexOf('grid') !== -1) drawGrid(t, view);
    drawAxes(t, view);
    ctx.font = font(12);
    labelBoxes = [];
    if (field) {
      field.arrows.forEach(function (a) {
        var x1 = t.x(a.x), y1 = t.y(a.y);
        var x2 = t.x(a.x + a.fx * field.scale), y2 = t.y(a.y + a.fy * field.scale);
        drawArrow(x1, y1, x2, y2, field.color, 1, false, 5, 0.55);
      });
    }
    drawConstruction(t);
    drawTail(t);
    paths.forEach(function (p) {
      ctx.save();
      ctx.strokeStyle = p.color;
      ctx.lineWidth = 2;
      if (p.dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      p.points.forEach(function (pt, i) {
        var x = t.x(pt[0]), y = t.y(pt[1]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      if (p.closed) ctx.closePath();
      ctx.stroke();
      ctx.restore();
    });
    drawProjections(t);
    var outline = rgbaOf(css('--vz-canvas-bot', '#fff'), 0.65);
    vectors.forEach(function (v, i) {
      var x1 = t.x(v.from[0]), y1 = t.y(v.from[1]);
      var x2 = t.x(v.to[0]), y2 = t.y(v.to[1]);
      var m = arrowMetrics(v.mag);
      if (v.isResultant) { m.width += 0.5; m.head += 1.5; }
      if (i === hoverVector) {
        drawArrow(x1, y1, x2, y2, v.color, m.width + 5, v.dashed, m.head + 2, 0.16);
      }
      drawArrow(x1, y1, x2, y2, v.color, m.width, v.dashed, m.head, 1, outline);
    });
    // 角度弧画在矢量之上，避免被箭头压住。
    drawAngleLabels(t);
    annotations.forEach(function (a) {
      var x = t.x(a.x), y = t.y(a.y);
      ctx.fillStyle = css('--vz-accent', '#2f6fed');
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
      fixedLabel(a.text, x + 6, y - 5, css('--vz-text', '#172231'), 'left', 'bottom');
    });
    vectors.forEach(function (v) {
      var x2 = t.x(v.to[0]), y2 = t.y(v.to[1]);
      placeVectorLabel(v.label, x2, y2, v.color);
    });
    // 可拖拽的箭头尖端留一个小圆环：用户第一眼就知道这里能拖。
    vectors.forEach(function (v) {
      if (!v.paramDeps || !v.paramDeps.length) return;
      var x2 = t.x(v.to[0]), y2 = t.y(v.to[1]);
      ctx.save();
      ctx.strokeStyle = rgbaOf(v.color, 0.8);
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(x2, y2, 5.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    });
    drawScaleBar(t);
    if (hover) {
      var hx = t.x(hover.x), hy = t.y(hover.y);
      if (hx >= t.pad.l && hx <= t.pad.l + t.pad.w && hy >= t.pad.t && hy <= t.pad.t + t.pad.h) {
        ctx.save();
        ctx.strokeStyle = css('--vz-accent', '#2f6fed');
        ctx.globalAlpha = 0.34;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(hx, t.pad.t);
        ctx.lineTo(hx, t.pad.t + t.pad.h);
        ctx.moveTo(t.pad.l, hy);
        ctx.lineTo(t.pad.l + t.pad.w, hy);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        if (hoverVector >= 0) {
          var hv = vectors[hoverVector];
          var tx = t.x(hv.to[0]), ty = t.y(hv.to[1]);
          ctx.strokeStyle = rgbaOf(hv.color, 0.9);
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(tx, ty, 8, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }
    }
    if (legend) {
      var items = vectors.map(function (v) { return { label: v.label, color: v.color, field: 'data.vectors.' + v.specIndex + '.label' }; })
        .concat(paths.filter(function (p) { return !!p.label; }).map(function (p) {
          return { label: p.label, color: p.color, field: '' };
        }));
      legend.innerHTML = items.map(function (it) {
        return '<span class="vz-legend-item"' + (it.field ? ' data-vz-field="' + escapeHtml(it.field) + '"' : '') +
          '><i style="background:' + escapeHtml(it.color) + '"></i>' + escapeHtml(it.label) + '</span>';
      }).join('');
    }
  }
  function drawAngleLabels(t) {
    var accent = css('--vz-accent', '#2f6fed');
    construction.angles.forEach(function (q) {
      var from = q.from, A = vectors[q.a].to, B = vectors[q.b].to;
      var cx = t.x(from[0]), cy = t.y(from[1]);
      var ax = t.x(A[0]) - cx, ay = t.y(A[1]) - cy;
      var bx = t.x(B[0]) - cx, by = t.y(B[1]) - cy;
      var la = Math.sqrt(ax * ax + ay * ay), lb = Math.sqrt(bx * bx + by * by);
      if (la < 18 || lb < 18) return;
      var r = Math.min(36, Math.max(18, Math.min(la, lb) * 0.30));
      var a1 = Math.atan2(ay, ax), a2 = Math.atan2(by, bx);
      var delta = a2 - a1;
      while (delta <= -Math.PI) delta += Math.PI * 2;
      while (delta > Math.PI) delta -= Math.PI * 2;
      ctx.save();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, r, a1, a1 + delta, delta < 0);
      ctx.stroke();
      ctx.restore();
      var mid = a1 + delta / 2;
      var lx = cx + Math.cos(mid) * (r + 16);
      var ly = cy + Math.sin(mid) * (r + 16);
      var text = 'θ';
      if (!paramDefs.theta && !paramDefs.angle) text = 'θ ' + fmt(q.angle * 180 / Math.PI, 1) + '°';
      fixedLabel(text, lx, ly, accent, 'center', 'middle');
    });
  }
  function updateReadouts(vars) {
    if (!readouts) return;
    var next = [];
    // @ts-ignore -- iframe 注入
    readouts.innerHTML = (SPEC.readouts || []).map(function (r, i) {
      var value;
      // @ts-ignore -- iframe 注入
      if (r.expr) { try { value = evalExpr(r.expr, vars); } catch (e) { value = NaN; } }
      else value = Number(r.value);
      var text = fmt(value, r.digits);
      next[i] = text;
      var flash = !!(lastRo && lastRo[i] != null && lastRo[i] !== text);
      var inv = (INV && INV.readouts && INV.readouts[i]) || null;
      var badge = (i === 0 && inv && inv.text) ? inv.text : '';
      return '<div class="vz-readout' + roSem(r.label) + (i === 0 ? ' is-primary' : '') +
        (flash ? ' is-flash' : '') + '"' + (badge && inv.title ? ' title="' + escapeHtml(inv.title) + '"' : '') + '>' +
        (badge ? '<i class="vz-ro-badge" data-ro-badge="' + i + '">' + escapeHtml(badge) + '</i>' : '') +
        '<span data-vz-field="readouts.' + i + '.label">' + escapeHtml(r.label) +
        '</span><b data-vz-field="readouts.' + i + '.value">' + escapeHtml(text) +
        '</b><em>' + escapeHtml(r.unit || '') + '</em></div>';
    }).join('');
    lastRo = next;
  }
  function buildControls() {
    if (!controls) return;
    controls.innerHTML = '';
    // @ts-ignore -- iframe 注入
    (SPEC.parameters || []).forEach(function (p) {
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
        buildAll();
        recordTail();
        updateReadouts(derivedValues());
        if (!userView) view = bounds();
        hover = null;
        hoverVector = -1;
        if (tip) tip.style.display = 'none';
        draw();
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
  function paintRange(el) {
    if (!el || el.type !== 'range') return;
    var mn = Number(el.min), mx = Number(el.max);
    var span = mx - mn;
    el.style.setProperty('--p', (span > 0 ? ((Number(el.value) - mn) / span * 100) : 0) + '%');
  }
  function syncInputs() {
    if (!controls) return;
    var inputs = controls.querySelectorAll('input[type=range]');
    for (var i = 0; i < inputs.length; i++) {
      var input = /** @type {HTMLInputElement} */ (inputs[i]);
      var field = input.getAttribute('data-vz-field') || '';
      if (field.indexOf('parameters.') !== 0 || field.slice(-6) !== '.value') continue;
      var id = field.slice(11, field.length - 6);
      if (!(id in params)) continue;
      input.value = String(params[id]);
      var out = input.parentNode ? input.parentNode.querySelector('output') : null;
      if (out) out.textContent = fmt(params[id], 3);
      paintRange(input);
      var pcap = document.querySelector('[data-pcap="' + id + '"]');
      if (pcap) {
        var v = Number(params[id]), a = Math.abs(v);
        pcap.textContent = (a >= 1000 || (a > 0 && a < 0.001)) ? v.toExponential(2) : String(Number(v.toFixed(3)));
      }
    }
  }
  // 拖箭头尖端：只动这条矢量的依赖参数，牛顿迭代求最小二乘，再吸附到滑块步长。
  function applyTipDrag(index, target) {
    var item = vectors[index];
    if (!item) return;
    var specV = (data.vectors || [])[item.specIndex];
    if (!specV) return;
    var deps = item.paramDeps || [];
    if (!deps.length) return;
    function endpoint() {
      var vs = derivedValues();
      var from = specV.from ? [evalNum(specV.from[0], vs), evalNum(specV.from[1], vs)] : [0, 0];
      var to = [evalNum(specV.to[0], vs), evalNum(specV.to[1], vs)];
      return { from: from, to: to };
    }
    function err() {
      var e = endpoint();
      var dx = e.to[0] - target[0], dy = e.to[1] - target[1];
      return dx * dx + dy * dy;
    }
    function evalWith(id, val) {
      var old = params[id];
      params[id] = val;
      var e = err();
      params[id] = old;
      return e;
    }
    for (var iter = 0; iter < 18; iter++) {
      var moved = false;
      for (var di = 0; di < deps.length; di++) {
        var id = deps[di], p = paramDefs[id];
        if (!p) continue;
        var lo = Number(p.min), hi = Number(p.max);
        if (!(hi > lo)) continue;
        var h = Math.max(Number(p.step) || 0, (hi - lo) * 0.002) * 2;
        if (!(h > 0)) h = (hi - lo) * 0.01;
        var cur = Number(params[id]);
        var e0 = err();
        var eP = evalWith(id, Math.min(hi, cur + h));
        var eM = evalWith(id, Math.max(lo, cur - h));
        var denom = eP + eM - 2 * e0;
        var delta;
        if (denom > 1e-12) {
          delta = -(eP - eM) * h / (2 * denom);
          if (delta > h * 3) delta = h * 3;
          if (delta < -h * 3) delta = -h * 3;
        } else {
          delta = (eM > eP ? h : -h) * 0.5;
        }
        var next = cur + delta;
        if (next < lo) next = lo;
        if (next > hi) next = hi;
        if (Math.abs(next - cur) > 1e-9) {
          params[id] = next;
          moved = true;
        }
      }
      if (!moved || err() < 1e-8) break;
    }
    deps.forEach(function (id) {
      var p = paramDefs[id];
      if (!p) return;
      var step = Number(p.step);
      var lo = Number(p.min), hi = Number(p.max);
      if (step > 0) params[id] = lo + Math.round((params[id] - lo) / step) * step;
      if (params[id] < lo) params[id] = lo;
      if (params[id] > hi) params[id] = hi;
    });
    buildAll();
    syncInputs();
    updateReadouts(derivedValues());
    recordTail();
  }
  function hideTip() {
    if (tip) tip.style.display = 'none';
    hover = null;
    hoverVector = -1;
  }
  function showTip(px, py) {
    if (!tip || !hover) return;
    var html = '<div class="vz-tip-x">x = ' + fmt(hover.x) + '　y = ' + fmt(hover.y) + '</div>';
    if (hoverVector >= 0 && vectors[hoverVector]) {
      var v = vectors[hoverVector];
      var u = unitOf();
      var deg = Math.atan2(v.to[1] - v.from[1], v.to[0] - v.from[0]) * 180 / Math.PI;
      var magLabel = /N\b/.test(u) ? '|F|' : (/m\/s/.test(u) ? '|v|' : '|矢量|');
      html += '<div class="vz-tip-row"><i style="background:' + escapeHtml(v.color) + '"></i><span>' + escapeHtml(v.label) + '</span></div>';
      html += '<div class="vz-tip-row"><span>' + magLabel + '</span><b>' + fmt(v.mag, 3) + (u ? ' ' + escapeHtml(u) : '') + '</b></div>';
      html += '<div class="vz-tip-row"><span>θ</span><b>' + fmt(deg, 1) + '°</b></div>';
      if (v.paramDeps && v.paramDeps.length) {
        html += '<div class="vz-tip-slope">拖箭头尖端可调</div>';
      }
    }
    tip.innerHTML = html;
    tip.style.display = 'block';
    var w = wrap.clientWidth || 600;
    var tw = tip.offsetWidth || 160;
    var left = px + 14;
    if (left + tw > w - 4) left = px - tw - 14;
    if (left < 4) left = 4;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(4, py + 12) + 'px';
  }
  function onMove(e) {
    if (!view) return;
    var rect = canvas.getBoundingClientRect();
    var px = e.clientX - rect.left;
    var py = e.clientY - rect.top;
    if (tipDrag) {
      e.preventDefault();
      var tt = transform({ w: rect.width, h: rect.height }, tipDrag.view);
      var lpx = Math.max(tt.pad.l, Math.min(tt.pad.l + tt.pad.w, px));
      var lpy = Math.max(tt.pad.t, Math.min(tt.pad.t + tt.pad.h, py));
      var tx = tipDrag.view.x0 + (lpx - tt.ox) / tt.s;
      var ty = tipDrag.view.y1 - (lpy - tt.oy) / tt.s;
      hover = { x: tx, y: ty };
      hoverVector = tipDrag.index;
      applyTipDrag(tipDrag.index, [tx, ty]);
      if (tip) tip.style.display = 'none';
      draw();
      return;
    }
    if (drag) {
      e.preventDefault();
      var t = transform({ w: rect.width, h: rect.height }, drag.view);
      var dx = (e.clientX - drag.x) / t.s;
      var dy = (e.clientY - drag.y) / t.s;
      view = {
        x0: drag.view.x0 - dx,
        x1: drag.view.x1 - dx,
        y0: drag.view.y0 + dy,
        y1: drag.view.y1 + dy
      };
      userView = true;
      draw();
      return;
    }
    var t2 = transform({ w: rect.width, h: rect.height }, view);
    var pad = t2.pad;
    if (px < pad.l || px > pad.l + pad.w || py < pad.t || py > pad.t + pad.h) {
      if (hover) { hideTip(); draw(); }
      canvas.style.cursor = '';
      return;
    }
    hover = {
      x: view.x0 + (px - t2.ox) / t2.s,
      y: view.y1 - (py - t2.oy) / t2.s
    };
    hoverVector = nearestVector(px, py, t2);
    var hitTip = nearestDraggableTip(px, py, t2);
    canvas.style.cursor = hitTip >= 0 ? 'grab' : '';
    draw();
    showTip(px, py);
  }
  function install() {
    canvas.addEventListener('pointerdown', function (e) {
      if (!view) return;
      var rect = canvas.getBoundingClientRect();
      var t = transform({ w: rect.width, h: rect.height }, view);
      var px = e.clientX - rect.left;
      var py = e.clientY - rect.top;
      var hit = nearestDraggableTip(px, py, t);
      if (hit >= 0) {
        if (!userView) { view = bounds(); userView = true; }
        tipDrag = {
          index: hit,
          view: { x0: view.x0, x1: view.x1, y0: view.y0, y1: view.y1 }
        };
        try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
        canvas.classList.add('is-dragging');
        canvas.style.cursor = 'grabbing';
        if (tip) tip.style.display = 'none';
        hover = null;
        hoverVector = hit;
        draw();
        return;
      }
      drag = { x: e.clientX, y: e.clientY, view: { x0: view.x0, x1: view.x1, y0: view.y0, y1: view.y1 } };
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      canvas.classList.add('is-dragging');
      if (tip) tip.style.display = 'none';
      hover = null;
      hoverVector = -1;
      draw();
    });
    canvas.addEventListener('pointermove', onMove);
    var endDrag = function () {
      var wasTip = !!tipDrag;
      drag = null;
      tipDrag = null;
      try { canvas.classList.remove('is-dragging'); } catch (e) {}
      canvas.style.cursor = '';
      if (wasTip) {
        // 松手后保留当前视口（拖拽中视口冻结，避免屏幕映射跟着参数跑）。
        draw();
      }
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', function () {
      if (hover) { hideTip(); draw(); }
      canvas.style.cursor = '';
    });
    canvas.addEventListener('dblclick', function () {
      userView = false;
      view = bounds();
      draw();
    });
    canvas.addEventListener('wheel', function (e) {
      if (!view) return;
      var rect = canvas.getBoundingClientRect();
      var t = transform({ w: rect.width, h: rect.height }, view);
      var pad = t.pad;
      var px = e.clientX - rect.left;
      var py = e.clientY - rect.top;
      if (px < pad.l || px > pad.l + pad.w || py < pad.t || py > pad.t + pad.h) return;
      e.preventDefault();
      var xv = view.x0 + (px - t.ox) / t.s;
      var yv = view.y1 - (py - t.oy) / t.s;
      var factor = Math.exp((e.deltaY || 0) * 0.0015);
      view = {
        x0: xv - (xv - view.x0) * factor,
        x1: xv + (view.x1 - xv) * factor,
        y0: yv - (yv - view.y0) * factor,
        y1: yv + (view.y1 - yv) * factor
      };
      userView = true;
      draw();
    }, { passive: false });
    var reset = document.getElementById('vzReset');
    if (reset) {
      reset.addEventListener('click', function () {
        userView = false;
        view = bounds();
        tail.length = 0;
        if (tailRaf) { cancelAnimationFrame(tailRaf); tailRaf = 0; }
        if (tip) tip.style.display = 'none';
        hover = null;
        hoverVector = -1;
        draw();
      });
    }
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

  buildAll();
  view = bounds();
  buildControls();
  updateReadouts(derivedValues());
  draw();
  install();
}

