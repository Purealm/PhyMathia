// @ts-check
// ===== HTML 生成等待态：RGB 点阵流体波浪（2026-12-25，来源 gemini_rgb.html 复刻循环态）=====
// 只取原演示「循环点阵等待态」（loopLoading: p=0.45，无照片贴图、不显影成片），
// 参数按用户拍板：暗部占比上限 maxDark = 0.36（36%）、流动幅度 amp = 1.8。
// 用在画布上「交互可视化 / 交互网页（html_iframe）」节点生成 HTML 期间：
// 还没有成品 iframe 时铺满节点正文区显示波浪，生成结束自动销毁画布与 GL 上下文。
// 生命周期零手接：MutationObserver 自动挂载/销毁，IntersectionObserver 管离屏暂停，
// document.hidden / html.aurora-paused / prefers-reduced-motion 自动让路（重活让路口径同 ui-glass.md）。

const VIZ_WAVE_PARAMS = Object.freeze({ amp: 1.8, maxDark: 0.36, freq: 38 });
const VIZ_WAVE_MAX_DPR = 2;
const VIZ_WAVE_MAX_BACKING = 1400; // 单维像素上限，防超大卡片把像素填充率拉爆
const VIZ_WAVE_ROOT_MARGIN = '150px 0px';

// 画布缩放 u_freq 自适应（2026-12-26）：
// getBoundingClientRect().width/height 已包含 graphInner 的 scale(zoom)，即屏幕 CSS 尺寸。
// 宽 >= refWidth（正常 100% 视角）保持基准 38；拉远后按宽度线性降密，并叠加「屏幕点间距
// 不小于 minPitchCss」的 Nyquist 下限保护（shader 竖向点距 ≈ height * 0.433 / freq）。
// 杜绝远景下点距逼近 1~2 屏幕像素产生的摩尔纹闪烁；频值在帧间平滑插值不跳变。
const VIZ_WAVE_FREQ_RULE = Object.freeze({
  min: 10,
  refZoom: 1.0,     // 画布缩放 >= 100% 时恒用基准 u_freq = 38
  minRefZoom: 0.25, // 拉远到 25% 视角时降密到约 12
  minZoomFreq: 12,
  minPitchCss: 3.0, // 屏幕 CSS 点间距下限：h_css * 0.433 / freq >= 3.0
});

// 多分支并发生成限流 + 退场衔接（2026-12-26）：
// maxGl 限制同时活跃的 WebGL 上下文数（超出走 2D 并排队，名额释放后自动晋升回 WebGL）；
// exitMs 对应成品 iframe 出现时的点阵淡出 + 波浪衰减时长（与 CSS 0.3s 过渡对齐）。
const VIZ_WAVE_LIMITS = Object.freeze({ maxGl: 5, exitMs: 320, promotePerPass: 2 });
const VIZ_WAVE_EXIT_AMP_KEEP = 0.28; // 退场结束时振幅保留比例（1.8 → 约 0.5，轻微衰减不骤停）

const _vizWaveInstances = new Set();
let _vizWaveRafId = 0;
let _vizWaveLastDomSweep = 0;
let _vizWaveObserver = null;
let _vizWaveReducedMql = null;
let _vizWavePromoting = false;

const VIZ_WAVE_VS_SOURCE = `
  attribute vec2 a_pos;
  varying vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const VIZ_WAVE_FS_SOURCE = `
  precision highp float;
  varying vec2 v_uv;

  uniform vec2 u_res;
  uniform float u_time;
  uniform float u_amp;
  uniform float u_maxDark;
  uniform float u_freq;
  uniform float u_isDark;

  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec3 permute(vec3 x) { return mod289(((x * 34.0) + 1.0) * x); }

  float snoise(vec2 v) {
    const vec4 C = vec4(0.211324865405187, 0.366025403784439,
                       -0.577350269189626, 0.024390243902439);
    vec2 i  = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = mod289(i);
    vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m = m * m;
    m = m * m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
    vec3 g;
    g.x  = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
  }

  vec2 curlNoise(vec2 p) {
    float e = 0.08;
    float n1 = snoise(p + vec2(0.0, e));
    float n2 = snoise(p - vec2(0.0, e));
    float n3 = snoise(p + vec2(e, 0.0));
    float n4 = snoise(p - vec2(e, 0.0));
    return vec2((n1 - n2) / (2.0 * e), -(n3 - n4) / (2.0 * e));
  }

  float sdRoundBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  }

  float silkHeight(vec2 p, float t, float amp) {
    vec2 drift = vec2(-t * 0.24, t * 0.18);
    vec2 c = curlNoise(p * 0.32 + drift * 0.55) * (0.14 * min(amp, 2.2));
    vec2 q = p + c;
    float n1 = snoise(q * 0.46 + drift);
    float ridge = sin((q.x * 1.15 + q.y * 0.95) - t * 0.65 + n1 * 0.85) * 0.55;
    return (n1 * 0.55 + ridge) * 0.58;
  }

  float opticalHexDot(vec2 p, float sigma) {
    float c = 0.8660254;
    float s = 0.5;
    p = mat2(c, -s, s, c) * p;
    vec2 r = vec2(1.0, 1.7320508);
    vec2 h = r * 0.5;
    vec2 a = mod(p, r) - h;
    vec2 b = mod(p - h, r) - h;
    vec2 gv = dot(a, a) < dot(b, b) ? a : b;
    return exp(-dot(gv, gv) / (2.0 * sigma * sigma));
  }

  void main() {
    vec2 aspect = vec2(u_res.x / min(u_res.x, u_res.y), u_res.y / min(u_res.x, u_res.y));
    vec2 p = (v_uv * 2.0 - 1.0) * aspect;

    float boxD = sdRoundBox(p, aspect * 0.95, 0.25);
    float cardMask = smoothstep(0.06, -0.14, boxD);

    float t = u_time;
    float amp = u_amp;

    float eps = 0.025;
    float hC = silkHeight(p, t, amp);
    float hX = silkHeight(p + vec2(eps, 0.0), t, amp);
    float hY = silkHeight(p + vec2(0.0, eps), t, amp);

    float bevel = smoothstep(-0.32, 0.02, boxD);
    vec2 bevelGrad = normalize(p + 0.0001) * bevel * 0.55;

    vec2 grad = vec2(hX - hC, hY - hC) / eps;
    vec3 N = normalize(vec3(-(grad.x * 0.56 + bevelGrad.x * 0.75), -(grad.y * 0.56 + bevelGrad.y * 0.75), 1.0));

    vec2 curlShift = curlNoise(p * 0.28 + vec2(-t * 0.20, t * 0.15)) * (0.048 * amp);
    vec2 parallaxUV = p - N.xy * (0.068 * min(amp, 2.2)) + curlShift;
    float r2 = dot(p / aspect, p / aspect);
    parallaxUV *= (1.0 + 0.09 * r2);

    vec2 baseGrid = parallaxUV * u_freq;

    vec3 V = vec3(0.0, 0.0, 1.0);
    vec3 L1 = normalize(vec3(0.38 + sin(t * 0.35) * 0.22, 0.52 + cos(t * 0.28) * 0.20, 0.82));
    vec3 H1 = normalize(L1 + V);
    float diff = clamp(dot(N, L1), 0.0, 1.0);
    float spec = pow(clamp(dot(N, H1), 0.0, 1.0), 12.0);
    float fresnel = pow(1.0 - clamp(N.z, 0.0, 1.0), 2.1);

    // Bounded dark-area threshold (u_maxDark = 0.36)
    float darkNorm = clamp((u_maxDark - 0.10) / 0.45, 0.0, 1.0);
    float rawNoise = snoise(p * 0.68 + vec2(-t * 0.18, t * 0.14)) * (0.28 * min(amp, 2.0));
    float noiseMask = clamp(rawNoise, -0.18 * (0.4 + darkNorm), 0.34);

    float darkShift = mix(0.62, -0.18, darkNorm);
    float diagLit = dot(p, normalize(vec2(0.76, 0.62))) + darkShift + noiseMask;
    float macroLit = smoothstep(-0.56, 0.36, diagLit);
    float ambientFloor = mix(0.30, 0.06, darkNorm);
    macroLit = mix(ambientFloor, 1.0, macroLit);

    vec2 pocketPos = vec2(0.48 + sin(t * 0.36) * 0.16, 0.44 + cos(t * 0.31) * 0.14);
    float pocket = exp(-dot(p - pocketPos, p - pocketPos) * 4.4);
    float pocketDepth = mix(0.22, 0.62, darkNorm);

    float rimBand = smoothstep(-0.26, -0.03, boxD) * smoothstep(0.04, -0.05, boxD);
    float rimDir = smoothstep(-0.20, 0.72, dot(normalize(p + 0.0001), normalize(vec2(0.65, 0.68))));
    float rimGlow = rimBand * rimDir;

    float lightIntensity = clamp(
      macroLit * (0.46 + 0.54 * diff + 0.28 * spec) * (1.0 - pocketDepth * pocket)
      + fresnel * macroLit * 0.24,
      0.0, 1.15
    );

    float chroma = 1.0;
    vec2 slopeDisp = N.xy * (0.24 * chroma);
    vec2 offR = vec2(0.18, 0.10) * chroma + slopeDisp;
    vec2 offG = vec2(-0.18, 0.10) * chroma;
    vec2 offB = vec2(0.0, -0.20) * chroma - slopeDisp;

    float sigma = mix(0.20, 0.26, clamp(lightIntensity * 0.7, 0.0, 1.0));
    float dR = opticalHexDot(baseGrid + offR, sigma);
    float dG = opticalHexDot(baseGrid + offG, sigma);
    float dB = opticalHexDot(baseGrid + offB, sigma);

    float warmZone = smoothstep(-0.08, 0.85, -p.x * 0.82 + p.y * 0.92 + noiseMask * 0.5)
                   * smoothstep(-0.42, 0.25, diagLit + 0.22);
    float crestZone = smoothstep(0.25, 0.95, lightIntensity);
    float phaseWave = hC * 3.1 + dot(N.xy, vec2(1.4, -1.1));
    float blueEdge = smoothstep(0.05, 0.88, p.x * 0.72 + p.y * 0.78);

    vec3 wavePalette = vec3(
      0.42 + 0.95 * warmZone + 0.68 * crestZone * (0.5 + 0.5 * sin(phaseWave + 0.9)),
      0.62 + 0.76 * crestZone * (0.55 + 0.45 * cos(phaseWave - 0.3)) + 0.34 * rimGlow,
      0.52 + 0.84 * blueEdge + 0.62 * crestZone * (0.5 + 0.5 * sin(phaseWave + 2.4))
    );

    vec3 rawDots = vec3(dR, dG, dB) * wavePalette;
    vec3 subtleSheen = wavePalette * vec3(0.11, 0.13, 0.16) * (0.35 + 0.65 * spec) * smoothstep(0.3, 1.0, lightIntensity);

    vec3 obsidian = mix(vec3(0.095, 0.105, 0.135), vec3(0.043, 0.045, 0.051), u_isDark);
    vec3 col = obsidian + rawDots * lightIntensity * 0.96 + subtleSheen;

    vec3 rimDots = vec3(dR * 0.12, dG * 0.72, dB * 1.22);
    col += (rimDots * 0.85 + vec3(0.02, 0.08, 0.22) * 0.25) * rimGlow;

    col = col / (1.0 + col * 0.24);
    col = mix(obsidian, col, cardMask);

    gl_FragColor = vec4(col, 1.0);
  }
`;

function vizHtmlWaveIsTarget(node) {
  if (!node || typeof node !== 'object') return false;
  const recipe = node.recipe && typeof node.recipe === 'object' ? node.recipe : null;
  if (recipe && recipe.content_kind === 'html_iframe') return true;
  if (node.moduleKey === 'viz' && (node.kind === 'module' || node.kind === 'blank')) return true;
  return false;
}

function vizHtmlWaveNeeded(node) {
  if (!vizHtmlWaveIsTarget(node) || node.minimized) return false;
  const regenBusy = typeof _regeneratingNodes !== 'undefined' && _regeneratingNodes
    && typeof _regeneratingNodes.has === 'function' && _regeneratingNodes.has(node.id);
  const genVizBusy = typeof _generatingVizNodes !== 'undefined' && _generatingVizNodes
    && typeof _generatingVizNodes.has === 'function' && _generatingVizNodes.has(node.id);
  return !!(node.busy || node.status === 'running' || regenBusy || genVizBusy);
}

function vizHtmlWaveTitle(node) {
  const recipe = node && node.recipe && typeof node.recipe === 'object' ? node.recipe : null;
  if (recipe && recipe.content_kind === 'html_iframe' && node.moduleKey !== 'viz') return '正在生成交互网页';
  return '正在生成交互可视化';
}

function vizHtmlWaveCardHtml(node) {
  return '<div class="viz-wave-loading" data-viz-wave="1" role="status">'
    + '<canvas class="viz-wave-canvas" aria-hidden="true"></canvas>'
    + '<div class="viz-wave-overlay">'
    + '<div class="viz-wave-pill">'
    + '<svg class="viz-wave-icon" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
    + '<path d="M12 1.5C12.4 7.1 16.9 11.6 22.5 12C16.9 12.4 12.4 16.9 12 22.5C11.6 16.9 7.1 12.4 1.5 12C7.1 11.6 11.6 7.1 12 1.5Z"/></svg>'
    + '<span class="viz-wave-title">' + vizHtmlWaveTitle(node) + '</span>'
    + '<span class="viz-wave-sep" aria-hidden="true">·</span>'
    + '<span class="viz-wave-meta">点阵流体中</span>'
    + '</div></div></div>';
}

function vizHtmlWaveUpdateMeta(root) {
  if (!root || typeof root.querySelector !== 'function') return;
  const meta = root.querySelector('.viz-wave-meta');
  if (!meta) return;
  if (!root.__vizWaveT0) root.__vizWaveT0 = Date.now();
  const sec = Math.max(0, Math.floor((Date.now() - root.__vizWaveT0) / 1000));
  const next = sec >= 1 ? ('已等 ' + sec + ' 秒') : '点阵流体中';
  if (meta.textContent !== next) meta.textContent = next;
}

function _vizWaveIsDarkTheme() {
  try {
    return document.documentElement.getAttribute('data-theme') !== 'light';
  } catch (e) {
    return true;
  }
}

function _vizWaveNow() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
}

function _vizWaveClamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

// 纯函数：(画布缩放比 zoomScale, 屏幕 CSS 高度 cssHeight) → 目标 u_freq。
// 缩放比由 rect.width / root.offsetWidth 得出（不受端口列占宽影响），>=1 恒为基准 38。
function vizWaveFreqForSize(zoomScale, cssHeight) {
  const rule = VIZ_WAVE_FREQ_RULE;
  const base = VIZ_WAVE_PARAMS.freq;
  const s = Number(zoomScale) > 0 ? Number(zoomScale) : rule.refZoom;
  const tZ = _vizWaveClamp((s - rule.minRefZoom) / (rule.refZoom - rule.minRefZoom), 0, 1);
  const freqByZoom = rule.minZoomFreq + (base - rule.minZoomFreq) * tZ;
  const h = Number(cssHeight) || 0;
  const freqByPitch = h > 0 ? (h * 0.433 / rule.minPitchCss) : base;
  return Math.round(_vizWaveClamp(Math.min(base, freqByZoom, freqByPitch), rule.min, base) * 10) / 10;
}

function _vizWaveCompile(gl, type, src) {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function _vizWaveInitGL(inst) {
  const gl = inst.gl;
  if (!gl || inst.canvas === null) return false;
  const vs = _vizWaveCompile(gl, gl.VERTEX_SHADER, VIZ_WAVE_VS_SOURCE);
  const fs = _vizWaveCompile(gl, gl.FRAGMENT_SHADER, VIZ_WAVE_FS_SOURCE);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return false;
  }
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return false;
  }
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  gl.useProgram(program);
  const posLoc = gl.getAttribLocation(program, 'a_pos');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  inst.program = program;
  inst.buf = buf;
  inst.uniforms = {
    res: gl.getUniformLocation(program, 'u_res'),
    time: gl.getUniformLocation(program, 'u_time'),
    amp: gl.getUniformLocation(program, 'u_amp'),
    maxDark: gl.getUniformLocation(program, 'u_maxDark'),
    freq: gl.getUniformLocation(program, 'u_freq'),
    isDark: gl.getUniformLocation(program, 'u_isDark'),
  };
  inst.posLoc = posLoc;
  return true;
}

function _vizWaveSwitchTo2D(inst) {
  // 一旦 canvas 绑定过 webgl，同元素再 getContext('2d') 恒为 null——换一张新画布再拿 2D。
  let canvas = inst.canvas;
  if (inst.gl) _vizWaveScheduleGlRelease(inst.gl, inst.program, inst.buf, false);
  inst.gl = null;
  inst.program = null;
  inst.buf = null;
  try {
    if (canvas && canvas.parentNode && typeof document.createElement === 'function') {
      const fresh = document.createElement('canvas');
      fresh.className = 'viz-wave-canvas';
      fresh.setAttribute('aria-hidden', 'true');
      canvas.parentNode.replaceChild(fresh, canvas);
      canvas = fresh;
    }
    inst.canvas = canvas;
    inst.ctx2d = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  } catch (e) {
    inst.ctx2d = null;
  }
  return !!inst.ctx2d;
}

function _vizWaveResize(inst) {
  const canvas = inst.canvas;
  if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return;
  const rect = inst.root.getBoundingClientRect ? inst.root.getBoundingClientRect() : canvas.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  if (!inst.exiting) {
    // offsetWidth 是未乘 transform 的布局宽度，rect.width 是屏幕宽度——比值即真实画布缩放比。
    const layoutW = inst.root.offsetWidth || rect.width;
    inst.targetFreq = vizWaveFreqForSize(rect.width / Math.max(1, layoutW), rect.height);
    // 记录相对所属卡片（padding box 口径）的本地几何：退场 overlay 重挂时按原位置盖回。
    try {
      const host = inst.root.closest ? inst.root.closest('.graph-node') : null;
      if (host) {
        const hr = host.getBoundingClientRect();
        const sx = host.offsetWidth ? hr.width / host.offsetWidth : 1;
        const sy = host.offsetHeight ? hr.height / host.offsetHeight : 1;
        if (hr.width > 0 && sx > 0 && sy > 0) {
          inst.geom = {
            left: (rect.left - hr.left) / sx - (host.clientLeft || 0),
            top: (rect.top - hr.top) / sy - (host.clientTop || 0),
            width: rect.width / sx,
            height: rect.height / sy,
            cardId: host.getAttribute ? (host.getAttribute('data-node-id') || '') : '',
          };
        }
      }
    } catch (e) {}
  }
  let dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, VIZ_WAVE_MAX_DPR);
  dpr = Math.min(dpr, VIZ_WAVE_MAX_BACKING / Math.max(1, rect.width), VIZ_WAVE_MAX_BACKING / Math.max(1, rect.height));
  const w = Math.max(2, Math.round(rect.width * dpr));
  const h = Math.max(2, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    if (inst.gl) inst.gl.viewport(0, 0, w, h);
  }
}

function _vizWaveRender2D(inst, tSec) {
  const ctx = inst.ctx2d;
  const canvas = inst.canvas;
  if (!ctx || !canvas) return;
  const w = canvas.width;
  const h = canvas.height;
  if (w < 2 || h < 2) return;
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#0b0c0e';
  ctx.fillRect(0, 0, w, h);

  // 暗部上限 0.36 对应同样的 darkNorm/darkShift，映射到 2D 光带偏移与底色下限。
  const darkNorm = Math.max(0, Math.min(1, (VIZ_WAVE_PARAMS.maxDark - 0.10) / 0.45));
  const darkShift = 0.62 + (-0.18 - 0.62) * darkNorm;
  const ambientFloor = 0.30 + (0.06 - 0.30) * darkNorm;
  const step = Math.max(9, Math.round(Math.min(w, h) / 46));
  const r = step * 0.28;

  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const nx = (x / w) * 2 - 1;
      const ny = (y / h) * 2 - 1;
      const wave = Math.sin(nx * 2.5 + ny * 2.1 - tSec * 0.9) * 0.5 + Math.cos(nx * 1.8 - ny * 2.4 + tSec * 0.7) * 0.5;
      const light = Math.max(0, Math.min(1, ambientFloor + (nx * 0.72 - ny * 0.55 + (darkShift - 0.32) + wave * 0.45) * 0.9));
      if (light < 0.07) continue;

      const dx = Math.cos(nx * 1.6 + ny * 1.4 - tSec * 0.95) * step * 0.75 * VIZ_WAVE_PARAMS.amp * 0.55;
      const dy = Math.sin(nx * 1.3 - ny * 1.7 + tSec * 0.85) * step * 0.75 * VIZ_WAVE_PARAMS.amp * 0.55;
      const px = x + dx;
      const py = y + dy;

      ctx.fillStyle = 'rgba(240, 82, 118, ' + (light * 0.85).toFixed(2) + ')';
      ctx.beginPath(); ctx.arc(px - 1.5, py - 1, r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(68, 224, 130, ' + (light * 0.9).toFixed(2) + ')';
      ctx.beginPath(); ctx.arc(px, py + 1.2, r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(76, 132, 255, ' + (light * 0.92).toFixed(2) + ')';
      ctx.beginPath(); ctx.arc(px + 1.5, py - 0.8, r, 0, Math.PI * 2); ctx.fill();
    }
  }
}

function _vizWaveDraw(inst, tSec, ampScale) {
  if (inst.destroyed || inst.lost) return;
  _vizWaveResize(inst);
  const ampFactor = typeof ampScale === 'number' ? ampScale : 1;
  inst.lastAmp = Math.round(VIZ_WAVE_PARAMS.amp * ampFactor * 1000) / 1000;
  const freqNow = inst.freq || inst.targetFreq || VIZ_WAVE_PARAMS.freq;
  if (inst.gl && inst.program) {
    const gl = inst.gl;
    const u = inst.uniforms;
    const canvas = inst.canvas;
    gl.useProgram(inst.program);
    gl.clearColor(0.043, 0.045, 0.051, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(u.res, canvas.width, canvas.height);
    gl.uniform1f(u.time, tSec);
    gl.uniform1f(u.amp, VIZ_WAVE_PARAMS.amp * ampFactor);
    gl.uniform1f(u.maxDark, VIZ_WAVE_PARAMS.maxDark);
    gl.uniform1f(u.freq, freqNow);
    gl.uniform1f(u.isDark, _vizWaveIsDarkTheme() ? 1.0 : 0.0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  } else if (inst.ctx2d) {
    _vizWaveRender2D(inst, tSec);
  }
  inst.lastDrawnT = tSec;
}

// 当前占用的 WebGL 上下文槽位数（含退场淡出中的 + 已摘下但尚未执行 loseContext 的异步释放队列）。
// 只有 loseContext 真正执行完才归还名额——保证任意瞬间浏览器真实上下文数都不超过 maxGl。
let _vizWavePendingGlCount = 0;
let _vizWaveReleaseScheduled = false;
const _vizWavePendingRelease = [];

function _vizWaveActiveGlCount() {
  let n = _vizWavePendingGlCount;
  for (const inst of _vizWaveInstances) {
    if (!inst.destroyed && inst.gl) n++;
  }
  return n;
}

function _vizWaveScheduleGlRelease(gl, program, buf, countAsSlot) {
  if (!gl) return;
  if (countAsSlot !== false) _vizWavePendingGlCount++;
  _vizWavePendingRelease.push({ gl, program, buf, slot: countAsSlot !== false });
  if (_vizWaveReleaseScheduled || typeof setTimeout !== 'function') return;
  _vizWaveReleaseScheduled = true;
  // 放到宏任务里释放：loseContext 是跨 GPU 进程同步调用（软件渲染下可达上百毫秒），
  // 绝不放在 DOM 微任务里阻塞新 iframe 首帧排版与点阵淡出过渡启动。
  setTimeout(_vizWaveFlushGlRelease, 0);
}

function _vizWaveFlushGlRelease() {
  _vizWaveReleaseScheduled = false;
  // 每个宏任务最多释放 2 个上下文，摊平 IPC 峰值；释放完一批才归还对应槽位计数。
  const batch = _vizWavePendingRelease.splice(0, 2);
  for (const item of batch) {
    try {
      if (item.program) item.gl.deleteProgram(item.program);
      if (item.buf) item.gl.deleteBuffer(item.buf);
      const ext = item.gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    } catch (e) {}
    if (item.slot) _vizWavePendingGlCount = Math.max(0, _vizWavePendingGlCount - 1);
  }
  if (_vizWavePendingRelease.length && typeof setTimeout === 'function') {
    _vizWaveReleaseScheduled = true;
    setTimeout(_vizWaveFlushGlRelease, 24);
    return;
  }
  // 所有旧槽位确认归还后再晋升 2D 候补，确保晋升后真实 GL 数仍 <= maxGl。
  _vizWavePromoteQueued();
}

function _vizWaveBindCanvasEvents(inst) {
  if (!inst.canvas || !inst.canvas.addEventListener || !inst.onLost) return;
  inst.canvas.addEventListener('webglcontextlost', inst.onLost, false);
  inst.canvas.addEventListener('webglcontextrestored', inst.onRestored, false);
}

function _vizWaveUnbindCanvasEvents(inst, targetCanvas) {
  const c = targetCanvas || inst.canvas;
  if (!c || !c.removeEventListener || !inst.onLost) return;
  c.removeEventListener('webglcontextlost', inst.onLost);
  c.removeEventListener('webglcontextrestored', inst.onRestored);
}

// 尝试把指定 canvas 初始化为波浪 WebGL 实例；失败时清理并归还上下文名额（不触碰 inst 原状态）。
function _vizWaveTryCreateGL(canvasEl) {
  if (!canvasEl || typeof canvasEl.getContext !== 'function') return null;
  let gl = null;
  try {
    gl = canvasEl.getContext('webgl', { alpha: false, antialias: true, depth: false, stencil: false, powerPreference: 'low-power' }) ||
         canvasEl.getContext('experimental-webgl', { alpha: false, antialias: true, depth: false, stencil: false });
  } catch (e) {
    gl = null;
  }
  if (!gl) return null;
  const probe = { canvas: canvasEl, gl, program: null, buf: null, uniforms: null, posLoc: -1 };
  if (!_vizWaveInitGL(probe)) {
    _vizWaveScheduleGlRelease(gl, probe.program, probe.buf, false);
    return null;
  }
  return probe;
}

// 2D 候补晋升：别的 WebGL 实例释放名额后，把可见的 2D 候补换回 WebGL（同一节点平滑换画布）。
function _vizWavePromoteQueued() {
  if (_vizWavePromoting) return;
  if (typeof document === 'undefined' || document.nodeType !== 9 || typeof document.createElement !== 'function') return;
  _vizWavePromoting = true;
  try {
    const candidates = [];
    for (const inst of _vizWaveInstances) {
      if (inst.destroyed || inst.exiting || !inst.queuedForGl || !inst.ctx2d || !inst.canvas) continue;
      candidates.push(inst);
    }
    candidates.sort((a, b) => (b.visible === true ? 1 : 0) - (a.visible === true ? 1 : 0));
    let promoted = 0;
    for (const inst of candidates) {
      if (promoted >= VIZ_WAVE_LIMITS.promotePerPass) break;
      if (_vizWaveActiveGlCount() >= VIZ_WAVE_LIMITS.maxGl) break;
      const oldCanvas = inst.canvas;
      if (!oldCanvas.parentNode) continue;
      const fresh = document.createElement('canvas');
      fresh.className = 'viz-wave-canvas';
      fresh.setAttribute('aria-hidden', 'true');
      fresh.width = oldCanvas.width || 2;
      fresh.height = oldCanvas.height || 2;
      const res = _vizWaveTryCreateGL(fresh);
      if (!res) {
        // 浏览器本身拒绝再给 GL（非名额问题）——不再反复尝试，安心留在 2D。
        inst.queuedForGl = false;
        continue;
      }
      oldCanvas.parentNode.replaceChild(fresh, oldCanvas);
      inst.canvas = fresh;
      inst.gl = res.gl;
      inst.program = res.program;
      inst.buf = res.buf;
      inst.uniforms = res.uniforms;
      inst.posLoc = res.posLoc;
      inst.ctx2d = null;
      inst.lost = false;
      inst.queuedForGl = false;
      _vizWaveBindCanvasEvents(inst);
      _vizWaveDraw(inst, inst.t);
      promoted++;
    }
  } finally {
    _vizWavePromoting = false;
  }
}

function _vizWaveDestroy(inst) {
  if (!inst || inst.destroyed) return;
  inst.destroyed = true;
  _vizWaveInstances.delete(inst);
  if (inst.exitTimer) {
    clearTimeout(inst.exitTimer);
    inst.exitTimer = null;
  }
  try { if (inst.io) inst.io.disconnect(); } catch (e) {}
  _vizWaveUnbindCanvasEvents(inst);
  if (inst.gl) {
    // 主动释放上下文名额（异步宏任务执行，避免 loseContext 同步阻塞当前 DOM 微任务/首帧）：
    // 防止画布反复重排/重生成积满浏览器 16 个 WebGL 上下文上限。
    _vizWaveScheduleGlRelease(inst.gl, inst.program, inst.buf, true);
  }
  inst.gl = null;
  inst.program = null;
  inst.buf = null;
  // 退场残影由我们重新挂进卡片顶层——销毁时必须把它从 DOM 摘干净。
  if (inst.exiting && inst.root && inst.root.parentNode && inst.root.parentNode.removeChild) {
    try { inst.root.parentNode.removeChild(inst.root); } catch (e) {}
  }
  if (inst.root && inst.root.__vizWaveInst === inst) {
    try { delete inst.root.__vizWaveInst; } catch (e) { inst.root.__vizWaveInst = null; }
  }
}

// 成品 iframe 出现时的退场衔接（2026-12-26）：
// 收尾走 innerHTML / replaceWith 会把 loader 连根拔掉，CSS 过渡来不及播——这里把原 loader
// （原 canvas + 原 WebGL 上下文，不新建上下文）重新挂到仍存活的卡片顶层当悬浮残影：
// 上面 CSS 0.3s 淡出 + u_amp 波浪衰减，底下立即触发 _initVizIframes 并行挂载新 iframe。
// 只有卡片里真的出现 .viz-iframe / .viz-card 才做退场；失败、中止、删卡一律立即销毁。
function vizWaveMaybeHandoffExit(inst) {
  if (!inst || inst.destroyed) return false;
  if (inst.exiting) return true;
  if (_vizWaveIsReducedMotion() || _vizWaveShouldPauseAll()) return false;
  if (typeof document === 'undefined' || document.nodeType !== 9 || typeof document.querySelector !== 'function') return false;

  let liveCard = null;
  const g = inst.geom;
  try {
    if (g && g.cardId) {
      const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(g.cardId) : String(g.cardId).replace(/["\\]/g, '');
      liveCard = document.querySelector('.graph-node[data-node-id="' + esc + '"]');
    }
  } catch (e) {
    liveCard = null;
  }
  if (!liveCard || !liveCard.isConnected || liveCard === inst.root) return false;
  // 卡片里已经有新挂的波浪（例如重挂载）→ 旧实例直接让位销毁。
  if (liveCard.querySelector('.viz-wave-loading')) return false;
  const readyFrame = liveCard.querySelector('iframe.viz-iframe, .viz-card');
  if (!readyFrame) return false;

  try {
    const root = inst.root;
    inst.exiting = true;
    // exitStart 留 0 由 _vizWaveTick 首帧写入：确保过渡从「第一帧真正画出来时」起算满 320ms，
    // 不被交接前后的长任务吞掉前半段。
    inst.exitStart = 0;
    inst.lastNow = 0;
    root.classList.add('viz-wave-exit');
    root.setAttribute('aria-hidden', 'true');
    root.removeAttribute('role');
    const st = root.style;
    st.position = 'absolute';
    st.left = (g ? Math.round(g.left * 10) / 10 : 16) + 'px';
    st.top = (g ? Math.round(g.top * 10) / 10 : 60) + 'px';
    st.width = (g ? Math.round(g.width * 10) / 10 : 300) + 'px';
    st.height = (g ? Math.round(g.height * 10) / 10 : 240) + 'px';
    st.minHeight = '0px';
    st.flex = 'none';
    st.margin = '0px';
    st.zIndex = '8';
    st.pointerEvents = 'none';
    st.opacity = '1';
    // 挂到 .graph-node 直属子层：后续任何正文容器 innerHTML 覆写都不会二次拔走残影。
    liveCard.appendChild(root);
    // 强制一次同步排版确立 opacity=1 起点，再切到 0 触发 0.3s 过渡。
    void root.offsetWidth;
    st.opacity = '0';

    const bodyTarget = liveCard.querySelector('.graph-custom-node-render, .graph-node-full-content, .graph-blank-content');
    if (bodyTarget && bodyTarget.classList) {
      bodyTarget.classList.add('viz-wave-incoming');
      setTimeout(() => {
        if (bodyTarget.classList) bodyTarget.classList.remove('viz-wave-incoming');
      }, VIZ_WAVE_LIMITS.exitMs + 60);
    }

    // 关键：增量补丁 _patchGraphStreaming 换 innerHTML 后本身不调 _initVizIframes，
    // 这里顺手触发一次（幂等：只处理还挂着 data-viz-id 的 iframe）。
    // 延后到残影首帧绘制之后的宏任务执行：避免 iframe 挂载开销堵住淡出第一帧，srcdoc 与 0.3s 淡出并行推进。
    const runIframeInit = () => {
      if (inst.destroyed || typeof _initVizIframes !== 'function') return;
      try { _initVizIframes(liveCard); } catch (e) {}
    };
    if (typeof requestAnimationFrame === 'function' && typeof setTimeout === 'function') {
      requestAnimationFrame(() => setTimeout(runIframeInit, 0));
    } else {
      runIframeInit();
    }

    // 初始宽限兜底定时器：防极端长任务后 rAF 永远不回来；进入 tick 后每帧滚动续期为 exitDur+160ms。
    inst.exitTimer = setTimeout(() => {
      _vizWaveDestroy(inst);
    }, VIZ_WAVE_LIMITS.exitMs + 900);

    _vizWaveEnsureLoop();
    return true;
  } catch (e) {
    return false;
  }
}

function vizWaveMount(root) {
  if (!root || root.__vizWaveInst || root.getAttribute?.('data-viz-wave') !== '1') return null;
  let canvas = root.querySelector('canvas.viz-wave-canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return null;

  const inst = {
    root,
    canvas,
    gl: null,
    ctx2d: null,
    program: null,
    buf: null,
    uniforms: null,
    posLoc: -1,
    visible: true,
    lost: false,
    destroyed: false,
    t: 0,
    lastNow: 0,
    lastDrawnT: -1,
    metaAt: 0,
    freq: VIZ_WAVE_PARAMS.freq,
    targetFreq: VIZ_WAVE_PARAMS.freq,
    queuedForGl: false,
    exiting: false,
    exitStart: 0,
    exitDur: VIZ_WAVE_LIMITS.exitMs,
    exitTimer: null,
    geom: null,
    io: null,
    onLost: null,
    onRestored: null,
  };

  // 并发限流：未超 maxGl 才申请 WebGL；超限时直接走 2D 并挂候补（绝不硬抢第 6 个上下文）。
  let attachedGl = false;
  if (_vizWaveActiveGlCount() < VIZ_WAVE_LIMITS.maxGl) {
    const res = _vizWaveTryCreateGL(canvas);
    if (res) {
      inst.gl = res.gl;
      inst.program = res.program;
      inst.buf = res.buf;
      inst.uniforms = res.uniforms;
      inst.posLoc = res.posLoc;
      attachedGl = true;
    }
  }
  if (!attachedGl) {
    _vizWaveSwitchTo2D(inst);
    // 若只是名额满（非 2D 彻底失败）→ 排队等晋升；若 canvas 本身连 2D 都没有则不排。
    inst.queuedForGl = !!inst.ctx2d;
  }

  inst.onLost = (ev) => {
    if (ev && ev.preventDefault) ev.preventDefault();
    inst.lost = true;
  };
  inst.onRestored = () => {
    inst.lost = false;
    inst.program = null;
    inst.buf = null;
    inst.uniforms = null;
    if (inst.canvas && inst.canvas.width) {
      // 视口在下次绘制 resize 时重设；这里先强制按现尺寸对齐一次
      inst.gl && inst.gl.viewport(0, 0, inst.canvas.width, inst.canvas.height);
    }
    if (inst.gl) _vizWaveInitGL(inst);
    _vizWaveDraw(inst, inst.t);
  };
  if (inst.gl) _vizWaveBindCanvasEvents(inst);

  try {
    if (typeof IntersectionObserver === 'function') {
      inst.io = new IntersectionObserver((entries) => {
        const last = entries && entries[entries.length - 1];
        if (last) inst.visible = !!last.isIntersecting;
      }, { root: null, rootMargin: VIZ_WAVE_ROOT_MARGIN });
      inst.io.observe(root);
    }
  } catch (e) {
    inst.io = null;
  }

  root.__vizWaveT0 = Date.now();
  root.__vizWaveInst = inst;
  _vizWaveInstances.add(inst);

  // 首帧立即落笔：即使 rAF 尚未回调或开启减弱动效，卡片也直接有完整点阵波浪画面。
  // 首帧直接采用当前屏幕尺寸对应的 u_freq，保证拉远视角下第一帧就不带摩尔纹。
  _vizWaveResize(inst);
  inst.freq = inst.targetFreq || VIZ_WAVE_PARAMS.freq;
  const reduced = _vizWaveIsReducedMotion();
  _vizWaveDraw(inst, reduced ? 6.4 : 0);
  _vizWaveEnsureLoop();
  return inst;
}

function _vizWaveIsReducedMotion() {
  try {
    if (!_vizWaveReducedMql && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      _vizWaveReducedMql = window.matchMedia('(prefers-reduced-motion: reduce)');
    }
    return !!(_vizWaveReducedMql && _vizWaveReducedMql.matches === true);
  } catch (e) {
    return false;
  }
}

function _vizWaveShouldPauseAll() {
  try {
    if (document.hidden) return true;
    if (document.documentElement && document.documentElement.classList.contains('aurora-paused')) return true;
  } catch (e) {}
  return false;
}

function _vizWaveTick(now) {
  _vizWaveRafId = 0;
  const pausedAll = _vizWaveShouldPauseAll();
  const reduced = _vizWaveIsReducedMotion();
  let needLoop = false;

  for (const inst of Array.from(_vizWaveInstances)) {
    if (inst.destroyed) continue;
    const connected = typeof inst.root.isConnected === 'boolean'
      ? inst.root.isConnected
      : (typeof document.contains === 'function' ? document.contains(inst.root) : true);

    if (inst.exiting) {
      if (!inst.exitStart) inst.exitStart = now;
      const p = _vizWaveClamp((now - inst.exitStart) / inst.exitDur, 0, 1);
      if (p >= 1) {
        _vizWaveDestroy(inst);
        continue;
      }
      const ease = 1 - Math.pow(1 - p, 3);
      const dtExit = inst.lastNow ? Math.min(50, Math.max(0, now - inst.lastNow)) : 16;
      inst.lastNow = now;
      inst.t += (dtExit / 1000) * (1 - 0.7 * ease);
      _vizWaveDraw(inst, inst.t, 1 - (1 - VIZ_WAVE_EXIT_AMP_KEEP) * ease);
      // 滚动续期兜底：前台每帧续期，真正到 p>=1 由上方分支回收；切后台 rAF 停摆则 480ms 内定时器回收。
      if (inst.exitTimer) clearTimeout(inst.exitTimer);
      inst.exitTimer = setTimeout(() => { _vizWaveDestroy(inst); }, inst.exitDur + 160);
      needLoop = true;
      continue;
    }

    if (!connected) {
      // 全量替换路径未走 MutationObserver 时的兜底：同样先尝试成品交接，不行再销毁。
      if (!vizWaveMaybeHandoffExit(inst)) _vizWaveDestroy(inst);
      if (inst.exiting) needLoop = true;
      continue;
    }

    if (now - inst.metaAt >= 1000) {
      inst.metaAt = now;
      vizHtmlWaveUpdateMeta(inst.root);
    }

    if (reduced) {
      if (inst.lastDrawnT !== 6.4) _vizWaveDraw(inst, 6.4);
      inst.lastNow = now;
      continue;
    }

    if (pausedAll || !inst.visible) {
      inst.lastNow = now;
      needLoop = true;
      continue;
    }

    const dtMs = inst.lastNow ? Math.min(50, Math.max(0, now - inst.lastNow)) : 16;
    inst.lastNow = now;
    inst.t += dtMs / 1000;
    // 缩放过程中 u_freq 平滑逼近目标值（约 90ms 时间常数），避免滚轮缩放时密度跳格。
    inst.freq += ((inst.targetFreq || VIZ_WAVE_PARAMS.freq) - inst.freq) * Math.min(1, dtMs / 90);
    _vizWaveDraw(inst, inst.t);
    needLoop = true;
  }

  if (needLoop && _vizWaveInstances.size > 0 && typeof requestAnimationFrame === 'function') {
    _vizWaveRafId = requestAnimationFrame(_vizWaveTick);
  }
}

function _vizWaveEnsureLoop() {
  if (!_vizWaveRafId && typeof requestAnimationFrame === 'function') {
    _vizWaveRafId = requestAnimationFrame(_vizWaveTick);
  }
}

function _vizWaveScanTree(scope, attach) {
  if (!scope || typeof scope.querySelectorAll !== 'function') return;
  const list = [];
  if (attach && typeof scope.matches === 'function' && scope.matches('.viz-wave-loading')) list.push(scope);
  const found = scope.querySelectorAll('.viz-wave-loading');
  for (let i = 0; i < found.length; i++) list.push(found[i]);
  for (let i = 0; i < list.length; i++) {
    if (attach) vizWaveMount(list[i]);
    else _vizWaveDestroy(list[i].__vizWaveInst);
  }
}

function _vizWaveInitLifecycle() {
  // 只在真实浏览器 DOM 里挂全局监听；Node 冒烟沙箱的 document 是宽松代理（nodeType !== 9），直接跳过。
  if (typeof document === 'undefined' || document.nodeType !== 9 || !document.documentElement) return;

  _vizWaveScanTree(document, true);

  try {
    if (typeof MutationObserver === 'function') {
      _vizWaveObserver = new MutationObserver((records) => {
        for (const rec of records) {
          const removed = rec.removedNodes || [];
          for (let i = 0; i < removed.length; i++) {
            const rn = removed[i];
            if (!rn || rn.nodeType !== 1) continue;
            // 整张卡被换走时释放（后台标签页 rAF 停摆也照清）；
            // 若是同文档内移动（root 仍 isConnected）不算移除；若换成成品 iframe 走 300ms 交接。
            for (const inst of Array.from(_vizWaveInstances)) {
              if (inst.destroyed) continue;
              if (rn === inst.root || (rn.contains && rn.contains(inst.root))) {
                if (!inst.root.isConnected && !vizWaveMaybeHandoffExit(inst)) _vizWaveDestroy(inst);
              }
            }
          }
          const added = rec.addedNodes || [];
          for (let i = 0; i < added.length; i++) {
            if (added[i] && added[i].nodeType === 1) _vizWaveScanTree(added[i], true);
          }
        }
      });
      _vizWaveObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  } catch (e) {
    _vizWaveObserver = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) _vizWaveEnsureLoop();
  });

  if (_vizWaveReducedMql === null && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      _vizWaveReducedMql = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (_vizWaveReducedMql.addEventListener) {
        _vizWaveReducedMql.addEventListener('change', () => {
          for (const inst of _vizWaveInstances) inst.lastDrawnT = -1;
          _vizWaveEnsureLoop();
        });
      }
    } catch (e) {}
  }

  // 兜底对账：某些虚拟列表会整块替换 innerHTML 且绕过观察边界——每 5 秒对一次存活账。
  setInterval(() => {
    const now = Date.now();
    if (now - _vizWaveLastDomSweep < 4000) return;
    _vizWaveLastDomSweep = now;
    for (const inst of Array.from(_vizWaveInstances)) {
      if (inst.destroyed) continue;
      if (!inst.exiting && !inst.root.isConnected && !vizWaveMaybeHandoffExit(inst)) _vizWaveDestroy(inst);
    }
    _vizWavePromoteQueued();
    if (_vizWaveInstances.size > 0) _vizWaveEnsureLoop();
  }, 5000);
}

if (typeof document !== 'undefined' && document.nodeType === 9) {
  if (document.readyState === 'loading' && document.addEventListener) {
    document.addEventListener('DOMContentLoaded', _vizWaveInitLifecycle);
  } else {
    _vizWaveInitLifecycle();
  }
}

if (typeof window !== 'undefined') {
  /** @type {any} */ (window).vizWaveMount = vizWaveMount;
  /** @type {any} */ (window).vizWaveFreqForSize = vizWaveFreqForSize;
  /** @type {any} */ (window).vizWaveDebug = {
    params: VIZ_WAVE_PARAMS,
    limits: VIZ_WAVE_LIMITS,
    instances: _vizWaveInstances,
    activeGl: _vizWaveActiveGlCount,
    freqForSize: vizWaveFreqForSize,
    tick: _vizWaveTick,
    draw: _vizWaveDraw,
    mount: vizWaveMount,
    destroy: _vizWaveDestroy,
    promote: _vizWavePromoteQueued,
    handoffExit: vizWaveMaybeHandoffExit,
  };
}
