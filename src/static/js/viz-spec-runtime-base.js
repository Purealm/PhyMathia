// @ts-check
// ====== 安全表达式求值 ======
// 只支持数字、变量、+ - * / ^、括号、逗号与白名单函数。不 eval、不访问任何宿主对象。
// 这个函数会被 String() 嵌进模板页，必须完全自包含。
function _vizSpecEvalExpr(expr, vars) {
  var src = String(expr == null ? '' : expr);
  var i = 0;
  var scope = vars || {};
  function fail(msg) { throw new Error(msg || '表达式语法错误'); }
  function skip() { while (i < src.length && /\s/.test(src[i])) i++; }
  function eat(ch) { skip(); if (src[i] !== ch) fail('缺少 ' + ch); i++; }
  function parseExpr() {
    var v = parseTerm();
    for (;;) {
      skip();
      var c = src[i];
      if (c === '+') { i++; v += parseTerm(); }
      else if (c === '-') { i++; v -= parseTerm(); }
      else return v;
    }
  }
  function parseTerm() {
    var v = parseUnary();
    for (;;) {
      skip();
      var c = src[i];
      if (c === '*') { i++; v *= parseUnary(); }
      else if (c === '/') { i++; v /= parseUnary(); }
      else return v;
    }
  }
  function parseUnary() {
    skip();
    if (src[i] === '+') { i++; return parseUnary(); }
    if (src[i] === '-') { i++; return -parseUnary(); }
    return parsePower();
  }
  function parsePower() {
    var base = parsePrimary();
    skip();
    if (src[i] === '^') {
      i++;
      return Math.pow(base, parseUnary());
    }
    return base;
  }
  function applyFn(name, args) {
    var table = {
      sin: Math.sin, cos: Math.cos, tan: Math.tan,
      asin: Math.asin, acos: Math.acos, atan: Math.atan,
      sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
      exp: Math.exp, log: Math.log, ln: Math.log,
      log10: Math.log10 || function (x) { return Math.log(x) / Math.LN10; },
      sqrt: Math.sqrt, abs: Math.abs, pow: Math.pow,
      min: Math.min, max: Math.max,
      floor: Math.floor, ceil: Math.ceil, round: Math.round,
      sign: function (x) { return x < 0 ? -1 : (x > 0 ? 1 : 0); }
    };
    var fn = table[name];
    if (typeof fn !== 'function') fail('未知函数：' + name);
    return fn.apply(null, args);
  }
  function parsePrimary() {
    skip();
    if (src[i] === '(') {
      i++;
      var v = parseExpr();
      eat(')');
      return v;
    }
    if (src[i] === '.' || /[0-9]/.test(src[i] || '')) {
      var start = i;
      if (src[i] === '.') i++;
      while (/[0-9]/.test(src[i] || '')) i++;
      if (src[i] === '.') {
        i++;
        while (/[0-9]/.test(src[i] || '')) i++;
      }
      if (src[i] === 'e' || src[i] === 'E') {
        var save = i;
        i++;
        if (src[i] === '+' || src[i] === '-') i++;
        if (/[0-9]/.test(src[i] || '')) {
          while (/[0-9]/.test(src[i] || '')) i++;
        } else {
          i = save;
        }
      }
      var n = Number(src.slice(start, i));
      if (!isFinite(n)) fail('数字无效');
      return n;
    }
    if (/[A-Za-z_]/.test(src[i] || '')) {
      var st = i;
      i++;
      while (/[A-Za-z0-9_]/.test(src[i] || '')) i++;
      var name = src.slice(st, i);
      skip();
      if (src[i] === '(') {
        i++;
        var args = [];
        skip();
        if (src[i] !== ')') {
          args.push(parseExpr());
          for (;;) {
            skip();
            if (src[i] === ',') { i++; args.push(parseExpr()); }
            else break;
          }
        }
        eat(')');
        return applyFn(name, args);
      }
      if (name === 'pi') return Math.PI;
      if (name === 'e') return Math.E;
      if (Object.prototype.hasOwnProperty.call(scope, name)) {
        var value = Number(scope[name]);
        if (!isFinite(value)) fail('变量不是有限数：' + name);
        return value;
      }
      fail('未知变量：' + name);
    }
    fail('无法识别的字符：' + (src[i] || '结尾'));
  }
  var out = parseExpr();
  skip();
  if (i < src.length) fail('表达式尾部有多余字符');
  return out;
}

// ====== 模板运行时（会被 String() 嵌进 iframe）======
// 只依赖 SPEC、evalExpr 与浏览器全局；不要引用本文件其它函数。
function _vizSpecRuntime() {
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
  var params = {};
  // @ts-ignore -- iframe 注入
  (SPEC.parameters || []).forEach(function (p) { params[p.id] = Number(p.value); });
  var series = [];
  var story = null;
  var view = null;
  var userView = false;
  var drag = null;
  var hover = null;
  var lastRo = null;
  var revealFrac = 1;
  var revealRaf = 0;
  var FALLBACK_PALETTE = ['#2f6fed', '#e0563f', '#1f9d74', '#8a5cf6', '#d08a00', '#0f8fa8'];
  // P1 故事层（2026-12-14）：从图说/公式/术语里读“这张图该补什么”。
  var COPY = [
    // @ts-ignore -- iframe 注入
    (SPEC.formula || []).join(' '),
    // @ts-ignore -- iframe 注入
    (SPEC.figure && SPEC.figure.formula_link) || '',
    // @ts-ignore -- iframe 注入
    (SPEC.figure && SPEC.figure.what) || '',
    // @ts-ignore -- iframe 注入
    (SPEC.terms || []).map(function (t) { return (t && t.term) || ''; }).join(' ')
  ].join(' ');
  var wantsArea = /\\int|积分|面积|曲线下|总量|累计/.test(COPY);
  var wantsDerivative = /\\frac\{d|\\dot|\\prime|导数|斜率|变化率|微分/.test(COPY);

  // 读数按物理量固定语义色（与 viz-theme.js 的 --vz-sem-* 对应），不按卡片顺序轮换。
  function roSem(label) {
    var s = String(label || '');
    if (s.indexOf('动能') >= 0) return ' ro-kinetic';
    if (s.indexOf('势能') >= 0) return ' ro-potential';
    if (/机械能|总能量/.test(s)) return ' ro-total';
    if (/合力|合矢量|合速度|合成|总量/.test(s)) return ' ro-sum';
    if (/^F\s*1\b|^F₁|分力\s*1|切向/.test(s)) return ' ro-f1';
    if (/^F\s*2\b|^F₂|分力\s*2|法向/.test(s)) return ' ro-f2';
    return '';
  }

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
    v = v.trim();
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
  function buildSeries() {
    var vars = derivedValues();
    var list = [];
    // @ts-ignore -- iframe 注入
    var data = (SPEC.data && SPEC.data.series) || [];
    data.forEach(function (s, index) {
      var pts = [];
      var x = s.x || {};
      if (s.points && s.points.length) {
        s.points.forEach(function (p) { pts.push({ x: Number(p[0]), y: Number(p[1]) }); });
      } else if (s.expr) {
        var xmin = Number(x.min);
        var xmax = Number(x.max);
        var n = Math.max(2, Math.min(2000, Number(x.samples) || 240));
        for (var k = 0; k < n; k++) {
          var xv = xmin + (xmax - xmin) * k / (n - 1);
          var yv = NaN;
          try {
            var local = {};
            Object.keys(vars).forEach(function (key) { local[key] = vars[key]; });
            local.x = xv;
            // @ts-ignore -- iframe 注入
            yv = evalExpr(s.expr, local);
          } catch (e) { yv = NaN; }
          if (isFinite(yv)) pts.push({ x: xv, y: yv });
        }
      }
      pts = pts.filter(function (p) { return isFinite(p.x) && isFinite(p.y); })
        .sort(function (a, b) { return a.x - b.x; });
      var color = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(s.color || '')) ? s.color : paletteColor(index);
      list.push({ label: s.label || ('曲线 ' + (index + 1)), color: color, points: pts, x: x, y: s.y || {} });
    });
    return list;
  }
  function paletteColor(index) {
    return css('--vz-series-' + (index % 6 + 1), FALLBACK_PALETTE[index % FALLBACK_PALETTE.length]);
  }
  function bounds() {
    var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    series.forEach(function (s) {
      if (s.x && isFinite(Number(s.x.min)) && isFinite(Number(s.x.max))) {
        x0 = Math.min(x0, Number(s.x.min));
        x1 = Math.max(x1, Number(s.x.max));
      }
      s.points.forEach(function (p) {
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
        y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      });
    });
    if (!isFinite(x0) || !isFinite(x1) || x0 === x1) { x0 = -1; x1 = 1; }
    if (!isFinite(y0) || !isFinite(y1)) { y0 = -1; y1 = 1; }
    if (y0 === y1) { y0 -= 1; y1 += 1; }
    var xp = (x1 - x0) * 0.04 || 1;
    var yp = (y1 - y0) * 0.12 || 1;
    return { x0: x0 - xp, x1: x1 + xp, y0: y0 - yp, y1: y1 + yp };
  }
  function niceStep(span, count) {
    var raw = span / Math.max(2, count);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var n = raw / pow;
    var step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
    return step || 1;
  }
  function ticks(min, max, count) {
    var step = niceStep(max - min, count);
    var start = Math.ceil(min / step) * step;
    var out = [];
    for (var v = start; v <= max + step * 0.001; v += step) out.push(v);
    return out;
  }
  function resize() {
    var w = Math.max(240, wrap.clientWidth || 600);
    // 高度交给 CSS（380 / focus 460 / 手机 300），canvas 只同步像素缓冲，
    // 不再写内联高度——否则媒体查询与布局变体会被首帧的内联值锁死。
    var h = Math.max(220, canvas.clientHeight || 380);
    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: w, h: h };
  }
  function plotBox(w, h) {
    return { l: 58, r: 18, t: 18, b: 42, w: Math.max(40, w - 76), h: Math.max(40, h - 60) };
  }
  function nearestIndex(pts, xv) {
    var best = 0, bestD = Infinity;
    for (var i = 0; i < pts.length; i++) {
      var d = Math.abs(pts[i].x - xv);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }
  function slopeAt(pts, i) {
    if (!pts || pts.length < 2) return NaN;
    if (i <= 0) return (pts[1].y - pts[0].y) / (pts[1].x - pts[0].x);
    if (i >= pts.length - 1) {
      var n = pts.length;
      return (pts[n - 1].y - pts[n - 2].y) / (pts[n - 1].x - pts[n - 2].x);
    }
    var x0 = pts[i - 1].x, x1 = pts[i + 1].x;
    if (x0 === x1) return NaN;
    return (pts[i + 1].y - pts[i - 1].y) / (x1 - x0);
  }
  // 故事层：极值 / 零点 / 包络 / 渐近线 / 面积 / 自动切线。只对主角曲线计算，
  // 副线保持安静（P1 2026-12-14）。
  function buildStory() {
    var st = { extrema: [], zeros: [], envelope: [], asymptotes: [], tangent: null, areaValue: NaN };
    var s = series[0];
    if (!s || s.points.length < 3) return st;
    var pts = s.points;
    var yMin = Infinity, yMax = -Infinity;
    pts.forEach(function (p) { if (p.y < yMin) yMin = p.y; if (p.y > yMax) yMax = p.y; });
    var ySpan = Math.max(1e-9, yMax - yMin);
    var xMin = pts[0].x, xMax = pts[pts.length - 1].x;
    var xSpan = Math.max(1e-9, xMax - xMin);
    var internal = [];
    var dir = 0;
    var i;
    for (i = 1; i < pts.length; i++) {
      var dy = pts[i].y - pts[i - 1].y;
      if (Math.abs(dy) < ySpan * 1e-6) continue;
      var nd = dy > 0 ? 1 : -1;
      if (dir !== 0 && nd !== dir) {
        var e = { x: pts[i - 1].x, y: pts[i - 1].y, kind: dir > 0 ? 'max' : 'min' };
        var last = internal[internal.length - 1];
        if (!last || Math.abs(e.y - last.y) >= ySpan * 0.008) internal.push(e);
      }
      dir = nd;
    }
    if (internal.length) {
      // 只有曲线真的来回振荡时才补边界极值；单调直线不标端点。
      var firstDir = pts[1].y - pts[0].y;
      if (firstDir < -ySpan * 1e-6) internal.unshift({ x: pts[0].x, y: pts[0].y, kind: 'max', boundary: true });
      else if (firstDir > ySpan * 1e-6) internal.unshift({ x: pts[0].x, y: pts[0].y, kind: 'min', boundary: true });
      var lastDir = pts[pts.length - 1].y - pts[pts.length - 2].y;
      if (lastDir > ySpan * 1e-6 && dir > 0) {
        internal.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y, kind: 'max', boundary: true });
      } else if (lastDir < -ySpan * 1e-6 && dir < 0) {
        internal.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y, kind: 'min', boundary: true });
      }
      var dedup = [];
      internal.forEach(function (e2) {
        var prev = dedup[dedup.length - 1];
        if (prev && Math.abs(prev.x - e2.x) < xSpan * 1e-6) dedup[dedup.length - 1] = e2;
        else dedup.push(e2);
      });
      st.extrema = dedup.slice(0, 60);
    }
    for (i = 1; i < pts.length; i++) {
      var a = pts[i - 1], b = pts[i];
      if (a.y === 0 && (i === 1 || pts[i - 2].y !== 0)) st.zeros.push({ x: a.x, y: 0 });
      if (a.y * b.y < 0) {
        var t = a.y / (a.y - b.y);
        st.zeros.push({ x: a.x + (b.x - a.x) * t, y: 0 });
      }
      if (st.zeros.length >= 24) break;
    }
    var maxs = st.extrema.filter(function (e3) { return e3.kind === 'max'; });
    var mins = st.extrema.filter(function (e4) { return e4.kind === 'min'; });
    if (maxs.length >= 2 && mins.length >= 2 && st.extrema.length >= 5) {
      st.envelope = [
        { kind: 'max', points: maxs.slice(0, 16) },
        { kind: 'min', points: mins.slice(0, 16) }
      ];
    }
    // 水平渐近：两端各取 8% 且足够平、离 0 轴有距离时才画。
    function tailMean(from, to) {
      var lo = Infinity, hi = -Infinity, sum = 0, n = 0;
      for (var k = from; k < to; k++) {
        var y = pts[k].y;
        if (!isFinite(y)) continue;
        lo = Math.min(lo, y); hi = Math.max(hi, y); sum += y; n++;
      }
      if (n < 5 || hi - lo > ySpan * 0.006) return null;
      var mean = sum / n;
      if (Math.abs(mean) < ySpan * 0.012) return null;
      return mean;
    }
    var tail = Math.max(6, Math.floor(pts.length * 0.08));
    var leftMean = tailMean(0, tail);
    var rightMean = tailMean(pts.length - tail, pts.length);
    if (leftMean != null) st.asymptotes.push({ axis: 'y', v: leftMean, side: 'left' });
    if (rightMean != null && (leftMean == null || Math.abs(rightMean - leftMean) > ySpan * 0.002)) {
      st.asymptotes.push({ axis: 'y', v: rightMean, side: 'right' });
    }
    for (i = 1; i < pts.length; i++) {
      var dyj = pts[i].y - pts[i - 1].y;
      var dxj = pts[i].x - pts[i - 1].x;
      if (Math.abs(dyj) > ySpan * 0.7 && Math.abs(dxj) < xSpan * 0.01) {
        st.asymptotes.push({ axis: 'x', v: (pts[i].x + pts[i - 1].x) / 2 });
        if (st.asymptotes.length >= 4) break;
      }
    }
    if (wantsArea) {
      var area = 0;
      for (i = 1; i < pts.length; i++) area += (pts[i].x - pts[i - 1].x) * (pts[i].y + pts[i - 1].y) / 2;
      if (isFinite(area) && Math.abs(area) < 1e9) st.areaValue = area;
    }
    if (wantsDerivative) {
      var tx = xMin + (xMax - xMin) * 0.3;
      var ti = nearestIndex(pts, tx);
      var slope = slopeAt(pts, ti);
      if (isFinite(slope)) st.tangent = { x: pts[ti].x, y: pts[ti].y, slope: slope };
    }
    return st;
  }
  function areaUnit(s) {
    var xu = (s.x && s.x.unit) || '';
    var yu = (s.y && s.y.unit) || '';
    if (xu && yu) return ' ' + yu + '·' + xu;
    return xu ? ' ' + xu : (yu ? ' ' + yu : '');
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
  function drawHaloLabel(text, x, y, color, align, baseline) {
    if (!text) return null;
    var padX = 5, padY = 3;
    ctx.save();
    ctx.font = font(11.5, '600');
    var tw = ctx.measureText(String(text)).width;
    var w = tw + padX * 2;
    var h = 11.5 + padY * 2;
    var bx = align === 'center' ? x - w / 2 : (align === 'right' ? x - w : x);
    var by = baseline === 'middle' ? y - h / 2 : (baseline === 'top' ? y : y - h);
    bx = Math.max(3, Math.min((canvas.clientWidth || 600) - w - 3, bx));
    by = Math.max(3, Math.min((canvas.clientHeight || 380) - h - 3, by));
    ctx.fillStyle = rgbaOf(css('--vz-panel', '#fff'), 0.84);
    roundRectPath(bx, by, w, h, 5);
    ctx.fill();
    ctx.strokeStyle = rgbaOf(css('--vz-line-2', '#ccc'), 0.6);
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(text), bx + padX, by + h / 2 + 0.5);
    ctx.restore();
    return { x: bx, y: by, w: w, h: h };
  }
  function draw() {
    if (!view) view = bounds();
    var size = resize();
    var pad = plotBox(size.w, size.h);
    var x0 = view.x0, x1 = view.x1, y0 = view.y0, y1 = view.y1;
    function sx(x) { return pad.l + (x - x0) / (x1 - x0) * pad.w; }
    function sy(y) { return pad.t + (y1 - y) / (y1 - y0) * pad.h; }
    ctx.clearRect(0, 0, size.w, size.h);
    drawStageBg(size.w, size.h);
    var grid = css('--vz-grid', '#e9eef6');
    var axis = css('--vz-axis', css('--vz-muted', '#5b6b80'));
    var text = css('--vz-text', '#182230');
    var muted = css('--vz-muted', '#5b6b80');
    var accent = css('--vz-accent', '#2f6fed');
    var tickCountX = Math.max(3, Math.min(9, Math.round(pad.w / 88)));
    var tickCountY = Math.max(3, Math.min(7, Math.round(pad.h / 58)));
    var xt = ticks(x0, x1, tickCountX), yt = ticks(y0, y1, tickCountY);
    var xStep = niceStep(x1 - x0, tickCountX), yStep = niceStep(y1 - y0, tickCountY);
    // 主次网格分开：细网格只做空间感，主网格承担读刻度。
    var minorX = xStep / 5, minorY = yStep / 5;
    ctx.save();
    ctx.strokeStyle = grid;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    if (minorX * pad.w / (x1 - x0) >= 6) {
      for (var mx = Math.ceil(x0 / minorX) * minorX; mx <= x1; mx += minorX) {
        var mpx = Math.round(sx(mx)) + 0.5;
        ctx.beginPath(); ctx.moveTo(mpx, pad.t); ctx.lineTo(mpx, pad.t + pad.h); ctx.stroke();
      }
    }
    if (minorY * pad.h / (y1 - y0) >= 6) {
      for (var my = Math.ceil(y0 / minorY) * minorY; my <= y1; my += minorY) {
        var mpy = Math.round(sy(my)) + 0.5;
        ctx.beginPath(); ctx.moveTo(pad.l, mpy); ctx.lineTo(pad.l + pad.w, mpy); ctx.stroke();
      }
    }
    ctx.restore();
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    xt.forEach(function (v) {
      var x = Math.round(sx(v)) + 0.5;
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + pad.h);
    });
    yt.forEach(function (v) {
      var y = Math.round(sy(v)) + 0.5;
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pad.w, y);
    });
    ctx.stroke();
    // 零轴加重：过原点的两条线比普通网格重，让正负方向一眼可见。
    if (y0 < 0 && y1 > 0) {
      ctx.save();
      ctx.strokeStyle = axis;
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.5;
      var zy = Math.round(sy(0)) + 0.5;
      ctx.beginPath(); ctx.moveTo(pad.l, zy); ctx.lineTo(pad.l + pad.w, zy); ctx.stroke();
      ctx.restore();
    }
    if (x0 < 0 && x1 > 0) {
      ctx.save();
      ctx.strokeStyle = axis;
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.5;
      var zx = Math.round(sx(0)) + 0.5;
      ctx.beginPath(); ctx.moveTo(zx, pad.t); ctx.lineTo(zx, pad.t + pad.h); ctx.stroke();
      ctx.restore();
    }
    // 只留左、下两条轴线，上/右不封口，图更透气。
    ctx.strokeStyle = axis;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(pad.l, pad.t);
    ctx.lineTo(pad.l, pad.t + pad.h);
    ctx.lineTo(pad.l + pad.w, pad.t + pad.h);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = font(12);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    xt.forEach(function (v) { ctx.fillText(fmt(v), sx(v), pad.t + pad.h + 8); });
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    yt.forEach(function (v) { ctx.fillText(fmt(v), pad.l - 8, sy(v)); });
    var first = series[0] || {};
    var xLabel = (first.x && (first.x.label || '')) || 'x';
    var xUnit = (first.x && first.x.unit) ? (' / ' + first.x.unit) : '';
    var yLabel = (first.y && (first.y.label || '')) || 'y';
    var yUnit = (first.y && first.y.unit) ? (' / ' + first.y.unit) : '';
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(xLabel + xUnit, pad.l + pad.w / 2, size.h - 4);
    ctx.save();
    ctx.translate(13, pad.t + pad.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = 'top';
    ctx.fillText(yLabel + yUnit, 0, 0);
    ctx.restore();
    // 数据层按揭示进度裁剪：首帧 500ms 从左到右描画。
    var clipW = (pad.w + 4) * Math.max(0, Math.min(1, revealFrac));
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l - 2, pad.t - 2, clipW, pad.h + 4);
    ctx.clip();
    var protagonist = series[0];
    if (protagonist && protagonist.points.length) {
      // 8% 透明渐变填充（有面积/积分语义时加重），只给主角。
      var baseY = (y0 <= 0 && y1 >= 0) ? sy(0) : sy(y0);
      var meanY = 0;
      protagonist.points.forEach(function (p) { meanY += p.y; });
      meanY /= protagonist.points.length;
      var areaAlpha = wantsArea ? 0.18 : 0.08;
      var ag = ctx.createLinearGradient(0, sy(meanY), 0, baseY);
      ag.addColorStop(0, rgbaOf(protagonist.color, areaAlpha * 1.35));
      ag.addColorStop(1, rgbaOf(protagonist.color, 0));
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(sx(protagonist.points[0].x), baseY);
      protagonist.points.forEach(function (p) { ctx.lineTo(sx(p.x), sy(p.y)); });
      ctx.lineTo(sx(protagonist.points[protagonist.points.length - 1].x), baseY);
      ctx.closePath();
      ctx.fillStyle = ag;
      ctx.fill();
      ctx.restore();
    }
    // 包络与渐近线在曲线下方，保持“副线安静”。
    if (story) {
      story.envelope.forEach(function (env) {
        if (!env.points.length) return;
        ctx.save();
        ctx.strokeStyle = rgbaOf(protagonist.color, 0.48);
        ctx.lineWidth = 1.3;
        ctx.setLineDash([6, 5]);
        ctx.beginPath();
        env.points.forEach(function (e, i) {
          var x = sx(e.x), y = sy(e.y);
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      });
      story.asymptotes.forEach(function (as) {
        ctx.save();
        ctx.strokeStyle = rgbaOf(muted, 0.55);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        if (as.axis === 'y') {
          var yy = sy(as.v);
          if (yy >= pad.t && yy <= pad.t + pad.h) {
            ctx.moveTo(pad.l, yy); ctx.lineTo(pad.l + pad.w, yy); ctx.stroke();
          }
        } else {
          var xx = sx(as.v);
          if (xx >= pad.l && xx <= pad.l + pad.w) {
            ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + pad.h); ctx.stroke();
          }
        }
        ctx.restore();
      });
    }
    // 副线先画，主角最后画：发光的只有主角。
    function strokeSeries(s, primary) {
      if (!s.points.length) return;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = primary ? 2.2 : 1.7;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.globalAlpha = primary ? 1 : 0.86;
      if (primary) {
        ctx.shadowColor = rgbaOf(s.color, 0.55);
        ctx.shadowBlur = 9;
      }
      ctx.beginPath();
      s.points.forEach(function (p, idx) {
        var x = sx(p.x), y = sy(p.y);
        if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }
    for (var bi = series.length - 1; bi >= 1; bi--) strokeSeries(series[bi], false);
    if (series[0]) strokeSeries(series[0], true);
    // 线端柔和发光点：主角曲线走到哪里，亮点就在哪里。
    if (series[0] && series[0].points.length) {
      var lp = series[0].points[series[0].points.length - 1];
      var lx = sx(lp.x), ly = sy(lp.y);
      var lg = ctx.createRadialGradient(lx, ly, 0, lx, ly, 13);
      lg.addColorStop(0, rgbaOf(series[0].color, 0.55));
      lg.addColorStop(1, rgbaOf(series[0].color, 0));
      ctx.save();
      ctx.fillStyle = lg;
      ctx.beginPath(); ctx.arc(lx, ly, 13, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = series[0].color;
      ctx.beginPath(); ctx.arc(lx, ly, 2.6, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    // 故事层标记：极值实心点 + 引线标注、零点空心点、包络名、渐近线名、面积、自动切线。
    if (story) {
      story.extrema.forEach(function (e) {
        var x = sx(e.x), y = sy(e.y);
        if (x < pad.l - 4 || x > pad.l + pad.w + 4 || y < pad.t - 4 || y > pad.t + pad.h + 4) return;
        ctx.save();
        ctx.fillStyle = protagonist.color;
        ctx.strokeStyle = rgbaOf(css('--vz-panel', '#fff'), 0.9);
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();
      });
      var labelList = story.extrema.filter(function (e) { return !e.boundary; });
      if (!labelList.length) labelList = story.extrema.slice();
      labelList = labelList.sort(function (a, b) {
        return Math.abs(b.y) - Math.abs(a.y);
      }).slice(0, 3);
      labelList.forEach(function (e) {
        var x = sx(e.x), y = sy(e.y);
        if (x < pad.l || x > pad.l + pad.w || y < pad.t || y > pad.t + pad.h) return;
        var isMax = e.kind === 'max';
        var rightSide = x > pad.l + pad.w - 96;
        var lx = rightSide ? x - 12 : x + 12;
        var ly = y + (isMax ? -18 : 18);
        var box = drawHaloLabel((isMax ? '峰 ' : '谷 ') + fmt(e.y, 2), lx, ly,
          isMax ? protagonist.color : css('--vz-muted', '#5b6b80'), rightSide ? 'right' : 'left', 'bottom');
        if (box) {
          ctx.save();
          ctx.strokeStyle = rgbaOf(text, 0.38);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x + (rightSide ? -4 : 4), y + (isMax ? -3 : 3));
          ctx.lineTo(rightSide ? box.x + box.w : box.x, box.y + box.h / 2);
          ctx.stroke();
          ctx.restore();
        }
      });
      story.zeros.forEach(function (z) {
        var x = sx(z.x), y = sy(0);
        if (x < pad.l || x > pad.l + pad.w || y < pad.t || y > pad.t + pad.h) return;
        ctx.save();
        ctx.fillStyle = css('--vz-panel', '#fff');
        ctx.strokeStyle = rgbaOf(css('--vz-axis', '#5b6b80'), 0.85);
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(x, y, 2.6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();
      });
      story.envelope.forEach(function (env) {
        if (!env.points.length || env.kind !== 'max') return;
        var last = env.points[env.points.length - 1];
        var x = sx(last.x), y = sy(last.y);
        if (x < pad.l || x > pad.l + pad.w) return;
        drawHaloLabel('包络', Math.min(x + 8, pad.l + pad.w - 34), y - 12,
          rgbaOf(protagonist.color, 0.85), 'left', 'bottom');
      });
      story.asymptotes.forEach(function (as) {
        if (as.axis === 'y') {
          var yy = sy(as.v);
          if (yy < pad.t || yy > pad.t + pad.h) return;
          drawHaloLabel('y→' + fmt(as.v), pad.l + pad.w - 4, yy - 4, muted, 'right', 'bottom');
        } else {
          var xx = sx(as.v);
          if (xx < pad.l || xx > pad.l + pad.w) return;
          drawHaloLabel('x→' + fmt(as.v), xx + 4, pad.t + 2, muted, 'left', 'top');
        }
      });
      if (isFinite(story.areaValue) && wantsArea) {
        drawHaloLabel('面积 ≈ ' + fmt(story.areaValue, 3) + areaUnit(first),
          pad.l + 8, pad.t + 8, accent, 'left', 'top');
      }
      if (story.tangent && !hover) {
        drawTangent(story.tangent, sx, sy, pad, x0, x1, y0, y1, true, yUnit, xUnit);
      }
    }
    ctx.restore();
    // 悬停：十字线 + 每条曲线上的圆点 + 主角切线三角。
    if (hover && hover.x != null && !drag) {
      var hx = sx(hover.x);
      if (hx >= pad.l && hx <= pad.l + pad.w) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(pad.l, pad.t, pad.w, pad.h);
        ctx.clip();
        ctx.strokeStyle = rgbaOf(accent, 0.45);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + pad.h);
        ctx.stroke();
        /** @type {any} */ var primaryHit = null;
        series.forEach(function (s) {
          if (!s.points.length) return;
          var idx = nearestIndex(s.points, hover.x);
          var p = s.points[idx];
          var px = sx(p.x), py = sy(p.y);
          if (px < pad.l || px > pad.l + pad.w || py < pad.t || py > pad.t + pad.h) return;
          if (s === series[0]) primaryHit = { p: p, idx: idx };
          ctx.fillStyle = s.color;
          ctx.strokeStyle = rgbaOf(css('--vz-panel', '#fff'), 0.95);
          ctx.lineWidth = 1.6;
          ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        });
        if (primaryHit) {
          var hy = sy(primaryHit.p.y);
          ctx.strokeStyle = rgbaOf(accent, 0.28);
          ctx.beginPath(); ctx.moveTo(pad.l, hy); ctx.lineTo(pad.l + pad.w, hy); ctx.stroke();
          var slope = slopeAt(series[0].points, primaryHit.idx);
          if (isFinite(slope)) {
            drawTangent({ x: primaryHit.p.x, y: primaryHit.p.y, slope: slope },
              sx, sy, pad, x0, x1, y0, y1, false, yUnit, xUnit);
          }
        }
        ctx.restore();
      }
    }
    if (legend) {
      legend.innerHTML = series.map(function (s, i) {
        return '<span class="vz-legend-item" data-vz-field="data.series.' + i + '.label"><i style="background:' + escapeHtml(s.color) + '"></i>' + escapeHtml(s.label) + '</span>';
      }).join('');
    }
  }
  // 切线三角：水平边 Δx、竖直边 Δy、斜边就是切线；单位换算只在屏幕坐标里做。
  function drawTangent(t, sx, sy, pad, x0, x1, y0, y1, withLabel, yUnit, xUnit) {
    var px = sx(t.x), py = sy(t.y);
    if (px < pad.l - 2 || px > pad.l + pad.w + 2 || py < pad.t - 2 || py > pad.t + pad.h + 2) return;
    var slopePx = -t.slope * ((x1 - x0) / pad.w) * (pad.h / (y1 - y0));
    var dx = 30, dy = slopePx * dx;
    if (Math.abs(dy) > 52) {
      dx *= 52 / Math.abs(dy);
      dy = dy > 0 ? 52 : -52;
    }
    if (Math.abs(dx) < 8) dx = 8 * (dx < 0 ? -1 : 1);
    var accent = css('--vz-accent', '#2f6fed');
    ctx.save();
    ctx.strokeStyle = rgbaOf(accent, 0.45);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(px - dx * 1.9, py - dy * 1.9);
    ctx.lineTo(px + dx * 1.9, py + dy * 1.9);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + dx, py);
    ctx.lineTo(px + dx, py + dy);
    ctx.closePath();
    ctx.stroke();
    ctx.fillStyle = rgbaOf(accent, 0.1);
    ctx.fill();
    ctx.restore();
    if (withLabel) {
      var unit = '';
      var yu = String(yUnit || '').replace(/^ \/ /, '');
      var xu = String(xUnit || '').replace(/^ \/ /, '');
      if (yu && xu) unit = ' ' + yu + '/' + xu;
      drawHaloLabel('dy/dx = ' + fmt(t.slope, 3) + unit,
        Math.min(px + dx + 9, pad.l + pad.w - 4), py + dy - 8,
        accent, 'left', 'bottom');
    }
  }
  function updateReadouts() {
    if (!readouts) return;
    var vars = derivedValues();
    var next = [];
    // @ts-ignore -- iframe 注入
    readouts.innerHTML = (SPEC.readouts || []).map(function (r, i) {
      var value;
      if (r.expr) {
        // @ts-ignore -- iframe 注入
        try { value = evalExpr(r.expr, vars); } catch (e) { value = NaN; }
      } else {
        value = Number(r.value);
      }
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
  function hideTip() {
    if (tip) tip.style.display = 'none';
    hover = null;
  }
  function showTip(xv, px, py) {
    if (!tip) return;
    var primary = series[0];
    var xUnit = (primary && primary.x && primary.x.unit) || '';
    var yUnit = (primary && primary.y && primary.y.unit) || '';
    var rows = series.map(function (s) {
      if (!s.points.length) return '';
      /** @type {any} */ var best = null;
      var bestD = Infinity;
      s.points.forEach(function (p) {
        var d = Math.abs(p.x - xv);
        if (d < bestD) { bestD = d; best = p; }
      });
      if (!best) return '';
      var u = (s.y && s.y.unit) ? (' ' + escapeHtml(s.y.unit)) : '';
      return '<div class="vz-tip-row"><i style="background:' + escapeHtml(s.color) + '"></i><span>' + escapeHtml(s.label) +
        '</span><b>' + fmt(best.y) + u + '</b></div>';
    }).join('');
    var slopeLine = '';
    if (primary && primary.points.length) {
      var idx = nearestIndex(primary.points, xv);
      var slope = slopeAt(primary.points, idx);
      if (isFinite(slope)) {
        var unit = (yUnit && xUnit) ? (' ' + escapeHtml(yUnit) + '/' + escapeHtml(xUnit)) : '';
        slopeLine = '<div class="vz-tip-slope">dy/dx = ' + fmt(slope, 3) + unit + '</div>';
      }
    }
    tip.innerHTML = '<div class="vz-tip-x">x = ' + fmt(xv) + (xUnit ? ' ' + escapeHtml(xUnit) : '') + '</div>' + rows + slopeLine;
    tip.style.display = 'block';
    var w = wrap.clientWidth || 600;
    var tw = tip.offsetWidth || 160;
    var left = px + 14;
    if (left + tw > w - 4) left = px - tw - 14;
    if (left < 4) left = 4;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(4, py + 12) + 'px';
  }
  function buildControls() {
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
        series = buildSeries();
        story = buildStory();
        updateReadouts();
        if (!userView) view = bounds();
        hover = null;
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
  function onPointerMove(e) {
    if (!view) return;
    var rect = canvas.getBoundingClientRect();
    var w = rect.width, h = rect.height;
    var pad = plotBox(w, h);
    var px = e.clientX - rect.left;
    var py = e.clientY - rect.top;
    if (drag) {
      e.preventDefault();
      var dx = (e.clientX - drag.x) / pad.w * (drag.view.x1 - drag.view.x0);
      var dy = (e.clientY - drag.y) / pad.h * (drag.view.y1 - drag.view.y0);
      view = {
        x0: drag.view.x0 - dx, x1: drag.view.x1 - dx,
        y0: drag.view.y0 + dy, y1: drag.view.y1 + dy
      };
      userView = true;
      draw();
      return;
    }
    if (px < pad.l || px > pad.l + pad.w || py < pad.t || py > pad.t + pad.h) {
      if (hover) { hideTip(); draw(); }
      return;
    }
    var xv = view.x0 + (px - pad.l) / pad.w * (view.x1 - view.x0);
    hover = { x: xv };
    draw();
    showTip(xv, px, py);
  }
  if (controls) buildControls();
  series = buildSeries();
  story = buildStory();
  view = bounds();
  updateReadouts();
  if (canvas) {
    canvas.addEventListener('pointerdown', function (e) {
      if (!view) return;
      drag = { x: e.clientX, y: e.clientY, view: { x0: view.x0, x1: view.x1, y0: view.y0, y1: view.y1 } };
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      canvas.classList.add('is-dragging');
      if (tip) tip.style.display = 'none';
      hover = null;
      draw();
    });
    canvas.addEventListener('pointermove', onPointerMove);
    var endDrag = function () {
      drag = null;
      try { canvas.classList.remove('is-dragging'); } catch (e) {}
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', function () {
      if (hover) { hideTip(); draw(); }
    });
    canvas.addEventListener('dblclick', function () {
      userView = false;
      view = bounds();
      draw();
    });
    canvas.addEventListener('wheel', function (e) {
      if (!view) return;
      var rect = canvas.getBoundingClientRect();
      var pad = plotBox(rect.width, rect.height);
      var px = e.clientX - rect.left;
      var py = e.clientY - rect.top;
      if (px < pad.l || px > pad.l + pad.w || py < pad.t || py > pad.t + pad.h) return;
      e.preventDefault();
      var xv = view.x0 + (px - pad.l) / pad.w * (view.x1 - view.x0);
      var yv = view.y1 - (py - pad.t) / pad.h * (view.y1 - view.y0);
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
  }
  var reset = document.getElementById('vzReset');
  if (reset) {
    reset.addEventListener('click', function () {
      userView = false;
      view = bounds();
      if (tip) tip.style.display = 'none';
      hover = null;
      draw();
    });
  }
  window.addEventListener('resize', function () { draw(); });
  if (window.ResizeObserver) {
    try { new ResizeObserver(function () { draw(); }).observe(wrap); } catch (e) {}
  }
  try {
    new MutationObserver(function () { draw(); }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-vz-skin']
    });
  } catch (e) {}
  // 首帧 500ms 描画；用户要求减少动效时直接出全图（截图基线也走这条）。
  function startReveal() {
    var reduce = false;
    try {
      reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {}
    if (reduce || !window.requestAnimationFrame) {
      revealFrac = 1;
      draw();
      return;
    }
    revealFrac = 0;
    var t0 = 0;
    function step(now) {
      if (!t0) t0 = now;
      var k = Math.min(1, (now - t0) / 500);
      revealFrac = 1 - Math.pow(1 - k, 3);
      draw();
      if (k < 1) revealRaf = window.requestAnimationFrame(step);
      else { revealFrac = 1; revealRaf = 0; draw(); }
    }
    revealRaf = window.requestAnimationFrame(step);
  }
  startReveal();
}

