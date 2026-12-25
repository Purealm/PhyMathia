// @ts-check
function _vizSpecJsonForScript(spec) {
  return JSON.stringify(spec)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function _vizSpecThemeAttrsSafe() {
  if (typeof vizThemeAttrs === 'function') {
    try { return vizThemeAttrs(); } catch (e) {}
  }
  return { theme: 'dark', skin: 'aurora' };
}

function _vizSpecThemeCssSafe() {
  if (typeof vizThemeCss === 'function') {
    try { return vizThemeCss(); } catch (e) {}
  }
  // 兜底：viz-theme.js 没载上时（理论上不会发生，bundle 里它排在前面）也要给全套 token，
  // 否则外壳引用的 var(--vz-*) 落空会渲染成透明/无边框。
  return ':root{--vz-bg:#f1f5fb;--vz-bg2:#e6eef8;--vz-panel:#fff;--vz-panel-2:#eef4fc;--vz-text:#0d1b33;'
    + '--vz-ink2:#243b61;--vz-muted:#4a6185;--vz-dim:#6a7f9f;--vz-border:rgba(28,62,118,.16);--vz-line:rgba(28,62,118,.13);'
    + '--vz-line-2:rgba(28,62,118,.26);--vz-grid:rgba(28,72,155,.11);--vz-axis:#6a7f9f;--vz-accent:#0284c7;--vz-accent-2:#2563eb;'
    + '--vz-accent-soft:rgba(2,132,199,.10);--vz-on-accent:#fff;--vz-warm:#e11d48;--vz-hi:#e11d48;--vz-chip:rgba(28,62,118,.06);'
    + '--vz-glass:rgba(244,248,254,.86);--vz-card:linear-gradient(180deg,rgba(255,255,255,.94),rgba(245,249,255,.92));'
    + '--vz-card-key:linear-gradient(180deg,rgba(255,246,248,.96),rgba(252,245,255,.94));'
    + '--vz-card-quiz:linear-gradient(180deg,rgba(255,251,235,.96),rgba(254,246,218,.92));'
    + '--vz-canvas-top:#f9fbff;--vz-canvas-bot:#edf3fc;--vz-toolbar-bg:rgba(255,255,255,.88);--vz-range-track:rgba(28,62,118,.16);'
    + '--vz-thumb-bg:#fff;--vz-thumb-ring:rgba(241,245,251,.95);--vz-thumb-radius:50%;'
    + '--vz-shadow:0 16px 40px rgba(15,35,70,.12);--vz-shadow-sm:0 4px 16px rgba(15,35,70,.08);'
    + '--vz-inset:inset 0 1px 0 rgba(255,255,255,.9);--vz-glow:none;--vz-radius:14px;--vz-radius-sm:10px;'
    + '--vz-blob1:rgba(32,145,235,.26);--vz-blob2:rgba(124,90,240,.20);--vz-blob3:rgba(235,64,95,.14);'
    + '--vz-blob-blend:multiply;--vz-blob-opacity:.5;--vz-gridline:rgba(30,75,155,.06);--vz-grid-size:40px;'
    + '--vz-ok:#059669;--vz-warn:#d97706;--vz-bad:#e11d48;--vz-info:#2563eb;'
    + '--vz-series-1:#0284c7;--vz-series-2:#e11d48;--vz-series-3:#059669;--vz-series-4:#7c3aed;--vz-series-5:#d97706;--vz-series-6:#0d9488;'
    + '--vz-sem-kinetic:#0e7490;--vz-sem-potential:#7c3aed;--vz-sem-total:#b45309;'
    + '--vz-sem-f1:#0e7490;--vz-sem-f2:#047857;--vz-sem-sum:#c2410c;'
    + '--vz-font-ui:system-ui,sans-serif;--vz-font-display:var(--vz-font-ui);--vz-font-mono:ui-monospace,monospace}';
}

function _vizSpecLayoutOf(spec) {
  if (VIZ_SPEC_LAYOUTS.indexOf(spec.layout) !== -1) return spec.layout;
  const tpl = VIZ_SPEC_TEMPLATES[spec.template];
  return (tpl && tpl.defaultLayout) || 'stack';
}

// 恒定徽章（P1 2026-12-14）：每个参数在范围内扫 5 个点，按 1e-6 相对误差比较；
// 全锁定 → 几何锁定，部分锁定 → 不随 X 变。只读参数表，不跑模板运行时。
function _vizSpecInvariance(spec) {
  const params = (spec.parameters || []).filter(function (p) {
    return p && p.id && isFinite(Number(p.min)) && isFinite(Number(p.max))
      && Number(p.max) > Number(p.min);
  });
  const derived = _vizSpecOrderDerived((spec.derived || []).slice(), []);
  const base = Object.create(null);
  (spec.parameters || []).forEach(function (p) { if (p && p.id) base[p.id] = Number(p.value); });
  const varsFor = function (overrides) {
    const vars = Object.assign({}, base, overrides);
    derived.forEach(function (d) {
      if (!d || !d.id) return;
      try {
        vars[d.id] = d.expr ? _vizSpecEvalExpr(d.expr, vars) : Number(d.value);
      } catch (e) { vars[d.id] = NaN; }
    });
    return vars;
  };
  const valueOf = function (r, vars) {
    try {
      return r.expr ? _vizSpecEvalExpr(r.expr, vars) : Number(r.value);
    } catch (e) { return NaN; }
  };
  const rows = (spec.readouts || []).map(function (r, i) {
    const out = { label: String((r && r.label) || ('读数 ' + (i + 1))), text: '', title: '' };
    if (!r) return out;
    const locked = [];
    const loose = [];
    params.forEach(function (p) {
      const lo = Number(p.min);
      const hi = Number(p.max);
      let first = NaN;
      let same = true;
      [0, 0.25, 0.5, 0.75, 1].forEach(function (k, idx) {
        const value = valueOf(r, varsFor({ [p.id]: lo + (hi - lo) * k }));
        if (!isFinite(value)) { same = false; return; }
        if (idx === 0) first = value;
        else if (Math.abs(value - first) > 1e-6 * Math.max(1, Math.abs(first), Math.abs(value))) {
          same = false;
        }
      });
      (same ? locked : loose).push(p);
    });
    const all = params.length === 0 || locked.length === params.length;
    const sym = function (p) { return _vizSpecParamSymbol(p.id); };
    if (all) out.text = '几何锁定';
    else if (locked.length) {
      out.text = '不随 ' + locked.slice(0, 2).map(sym).join('、')
        + (locked.length > 2 ? ' 等' : '') + ' 变';
    }
    const range = params.map(function (p) {
      return sym(p) + ' ' + _vizSpecRound(Number(p.min), 3) + '→' + _vizSpecRound(Number(p.max), 3);
    }).join('、');
    if (all) out.title = range ? ('扫描 ' + range + '：读数不变') : '读数与参数无关';
    else if (locked.length) {
      out.title = '读数不随 ' + locked.map(sym).join('、') + ' 变；扫描 '
        + loose.map(sym).join('、') + ' 时会变';
    } else if (range) out.title = '扫描 ' + range + '：读数会变';
    return out;
  });
  return {
    readouts: rows,
    claims: rows.filter(function (r) { return !!r.text; }).slice(0, 3).map(function (r) {
      return { label: r.label, text: r.text };
    })
  };
}

// 结论条（P1）：把 figure.what 从页头摘要提升为画布上方的一句“这次看什么”，
// 右侧挂扫描得到的恒定徽章；内容单不加字段，模型继续只写 figure.what。
function _vizSpecClaimHtml(spec, inv) {
  const what = String((spec.figure && spec.figure.what) || '').trim();
  const claims = (inv && inv.claims) || [];
  if (!what && !claims.length) return '';
  const chips = claims.map(function (c) {
    return '<span class="vz-claim-lock"><b>' + _vizSpecEsc(c.label) + '</b>' + _vizSpecEsc(c.text) + '</span>';
  }).join('');
  return '<p class="vz-claim"><span class="vz-claim-tag">这次看什么</span>'
    + '<span class="vz-claim-text">' + _vizSpecEsc(what) + '</span>'
    + (chips ? '<span class="vz-claim-locks">' + chips + '</span>' : '') + '</p>';
}

// DOM ↔ 内容单字段映射（第 3 步）：模板把每个可点选元素标上 data-vz-field，
// 这里再输出一份「字段 → 选择器」表，Φ 的点选元素标签才能定位到该改哪一项。
// 字段路径用 id 而不是数组下标（parameters.m.value），改参数顺序时不会指错。
function vizSpecFieldMap(spec) {
  const entries = [];
  const push = function (field, selector, label) {
    entries.push({ field: field, selector: selector, label: String(label == null ? '' : label) });
  };
  push('title', '.vz-head h1', '标题');
  push('figure.what', '.vz-figure .vz-block:nth-child(1) p', '这张图在讲什么');
  push('figure.how', '.vz-figure .vz-block:nth-child(2) ol', '怎么看这张图');
  push('figure.formula_link', '.vz-figure .vz-block:nth-child(3) p', '和公式的联系');
  push('figure.quiz', '.vz-figure .vz-block:nth-child(4) p', '自测');
  (spec.formula || []).forEach(function (f, i) {
    push('formula[' + i + ']', '.vz-formulas .vz-formula:nth-of-type(' + (i + 1) + ')', '公式 ' + (i + 1));
  });
  (spec.symbols || []).forEach(function (s, i) {
    push('symbols[' + i + ']', '.vz-symbols tbody tr:nth-child(' + (i + 1) + ')', s.name || s.tex || ('符号 ' + (i + 1)));
  });
  (spec.terms || []).forEach(function (t, i) {
    push('terms[' + i + ']', '.vz-terms .vz-term:nth-child(' + (i + 1) + ')', t.term || ('术语 ' + (i + 1)));
  });
  (spec.parameters || []).forEach(function (p) {
    if (!p || !p.id) return;
    const base = 'parameters.' + p.id;
    push(base + '.label', '[data-vz-field="' + base + '.label"]', p.label || p.id);
    push(base + '.value', '[data-vz-field="' + base + '.value"]', (p.label || p.id) + ' 的数值');
  });
  (spec.readouts || []).forEach(function (r, i) {
    push('readouts[' + i + '].label', '[data-vz-field="readouts.' + i + '.label"]', r.label || ('读数 ' + (i + 1)));
    push('readouts[' + i + '].value', '[data-vz-field="readouts.' + i + '.value"]', r.label || ('读数 ' + (i + 1)));
  });
  if (spec.template === 'line' && spec.data) {
    (spec.data.series || []).forEach(function (s, i) {
      push('data.series[' + i + '].label', '[data-vz-field="data.series.' + i + '.label"]', s.label || ('曲线 ' + (i + 1)));
      push('data.series[' + i + ']', '.vz-chartbox canvas', (s.label || ('曲线 ' + (i + 1))) + ' 的数据/表达式');
    });
    (spec.data.annotations || []).forEach(function (a, i) {
      push('data.annotations[' + i + '].text', '.vz-chartbox canvas', a.text || ('标注 ' + (i + 1)));
    });
  }
  if (spec.template === 'vector' && spec.data) {
    (spec.data.vectors || []).forEach(function (v, i) {
      push('data.vectors[' + i + '].label', '[data-vz-field="data.vectors.' + i + '.label"]', v.label || ('矢量 ' + (i + 1)));
    });
    (spec.data.annotations || []).forEach(function (a, i) {
      push('data.annotations[' + i + '].text', '.vz-chartbox canvas', a.text || ('标注 ' + (i + 1)));
    });
  }
  return entries;
}

function vizSpecFieldMapFor(vizId) {
  const meta = vizSpecCardMetaFor(vizId);
  return meta && meta.spec ? vizSpecFieldMap(meta.spec) : [];
}

function _vizSpecRepairNoteHtml(changes) {
  if (!changes || !changes.length) return '';
  const head = changes.slice(0, 3).join('；');
  return '<p class="vz-repair-note">已自动校正 ' + changes.length + ' 处' +
    (head ? '：' + _vizSpecEsc(head) + (changes.length > 3 ? '…' : '') : '') + '</p>';
}

function _vizSpecSelfCheckHtml(warnings) {
  const list = (warnings || []).slice(0, 12);
  if (!list.length) return '';
  return '<details class="vz-selfcheck"><summary>内容自检 · ' + list.length + ' 条提醒</summary><ul>' +
    list.map(function (w) { return '<li>' + _vizSpecEsc(w) + '</li>'; }).join('') + '</ul></details>';
}

// 外壳 CSS：只描述「共性骨架」（背景层、玻璃容器、画布取景标、发光滑块、读数色条、
// 导读序号），所有颜色/圆角/阴影/字体一律 var(--vz-*)——家族差异全在 viz-theme.js 的 token 里。
// 结构类名（vz-head/vz-panel/vz-block/vz-stage/vz-chartbox/vz-figure…）与 data-vz-field 不变，
// Φ 字段映射与冒烟锚点照旧。
function _vizSpecBaseCss() {
  return [
    '*{box-sizing:border-box}',
    'html{scroll-behavior:smooth}',
    'body{margin:0;padding:0;background:linear-gradient(180deg,var(--vz-bg),var(--vz-bg2));color:var(--vz-text);'
      + 'font:14px/1.6 var(--vz-font-ui);overflow-x:hidden;transition:background .3s ease,color .3s ease}',
    '::selection{background:var(--vz-accent-soft)}',
    '*::-webkit-scrollbar{width:9px;height:9px}',
    '*::-webkit-scrollbar-track{background:var(--vz-bg2)}',
    '*::-webkit-scrollbar-thumb{background:linear-gradient(180deg,var(--vz-accent),var(--vz-accent-2));border-radius:8px;border:2px solid var(--vz-bg2)}',
    // ---- 背景：极光光斑 + 图纸网格（固定层，不挡交互）----
    '.vz-bg{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}',
    '.vz-bg i{position:absolute;border-radius:50%;filter:blur(75px);mix-blend-mode:var(--vz-blob-blend);opacity:var(--vz-blob-opacity)}',
    '.vz-bg .a1{width:680px;height:680px;left:-160px;top:-220px;background:radial-gradient(circle,var(--vz-blob1),transparent 66%)}',
    '.vz-bg .a2{width:620px;height:620px;right:-170px;top:16%;background:radial-gradient(circle,var(--vz-blob2),transparent 66%)}',
    '.vz-bg .a3{width:540px;height:540px;left:30%;bottom:-240px;background:radial-gradient(circle,var(--vz-blob3),transparent 66%)}',
    '.vz-bg .vz-grid{position:absolute;inset:0;'
      + 'background-image:linear-gradient(var(--vz-gridline) 1px,transparent 1px),linear-gradient(90deg,var(--vz-gridline) 1px,transparent 1px);'
      + 'background-size:var(--vz-grid-size) var(--vz-grid-size);'
      + '-webkit-mask-image:radial-gradient(ellipse 92% 72% at 50% 0%,#000 32%,transparent 82%);'
      + 'mask-image:radial-gradient(ellipse 92% 72% at 50% 0%,#000 32%,transparent 82%)}',
    '@keyframes vz-drift1{to{transform:translate(56px,42px) scale(1.07)}}',
    '@keyframes vz-drift2{to{transform:translate(-48px,-34px) scale(1.09)}}',
    '@keyframes vz-rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}',
    // ---- 版心与首屏 Hero ----
    '.vz-wrap{position:relative;z-index:1;max-width:1120px;margin:0 auto;padding:16px 18px 26px}',
    '.vz-head{position:relative;margin:0 0 12px;padding:12px 14px 11px;border:1px solid var(--vz-line);'
      + 'border-radius:var(--vz-radius);background:var(--vz-glass);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);'
      + 'box-shadow:var(--vz-shadow-sm),var(--vz-inset);animation:vz-rise .5s .02s both}',
    '.vz-head::after{content:"";position:absolute;left:14px;right:14px;bottom:-1px;height:1px;'
      + 'background:linear-gradient(90deg,transparent,var(--vz-accent) 24%,var(--vz-accent-2) 58%,var(--vz-warm) 84%,transparent);opacity:.75}',
    '.vz-head-top{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap}',
    '.vz-head-main{flex:1 1 420px;min-width:0}',
    '.vz-eyebrow{display:inline-flex;align-items:center;gap:8px;font:700 10.5px var(--vz-font-mono);'
      + 'letter-spacing:.2em;color:var(--vz-accent);text-transform:uppercase}',
    '.vz-eyebrow::before{content:"";width:22px;height:1.5px;background:linear-gradient(90deg,var(--vz-accent),transparent)}',
    '.vz-head h1{margin:5px 0 4px;font:700 clamp(19px,2.5vw,25px)/1.26 var(--vz-font-display);letter-spacing:.01em;color:var(--vz-text)}',
    // 标题只给冒号后的关键词做渐变：整句渐变在浅色下会糊成一片。
    '.vz-title-key{background:linear-gradient(96deg,var(--vz-accent),var(--vz-accent-2));'
      + '-webkit-background-clip:text;background-clip:text;color:transparent}',
    '.vz-sub{display:flex;align-items:baseline;gap:0;flex-wrap:wrap;margin:0;color:var(--vz-muted);font-size:12.5px;min-width:0}',
    '.vz-sub-model{font:700 10px var(--vz-font-mono);letter-spacing:.08em;color:var(--vz-accent);'
      + 'background:var(--vz-accent-soft);border:1px solid var(--vz-line);padding:1px 7px;'
      + 'border-radius:999px;white-space:nowrap;margin-right:8px}',
    '.vz-specs{display:flex;gap:5px;flex-wrap:wrap;align-items:center;justify-content:flex-end;padding-bottom:1px}',
    '.vz-specs:empty{display:none}',
    '.vz-pcap{display:inline-flex;align-items:baseline;gap:4px;font:600 10.5px var(--vz-font-mono);'
      + 'color:var(--vz-muted);background:var(--vz-chip);border:1px solid var(--vz-line);'
      + 'padding:3px 8px;border-radius:var(--vz-radius-sm);white-space:nowrap}',
    '.vz-pcap em{font-style:normal;font-weight:700;color:var(--vz-accent)}',
    '.vz-pcap .vz-pcap-eq{color:var(--vz-dim);font-weight:400}',
    '.vz-pcap b{font-weight:700;color:var(--vz-text);font-variant-numeric:tabular-nums}',
    '.vz-pcap i{font-style:normal;color:var(--vz-dim);font-size:9.5px}',
    '.vz-repair-note{margin:8px 0 0;color:var(--vz-muted);font-size:11.5px}',
    '.vz-selfcheck{margin-top:10px;background:var(--vz-panel);border:1px dashed var(--vz-line-2);'
      + 'border-radius:var(--vz-radius-sm);padding:7px 10px;font-size:12px;color:var(--vz-muted)}',
    '.vz-selfcheck summary{cursor:pointer}',
    '.vz-selfcheck ul{margin:4px 0 0;padding-left:18px}',
    // ---- 主区栅格（三种布局）----
    '.vz-main{display:grid;gap:12px;align-items:start;margin-bottom:12px;animation:vz-rise .55s .1s both}',
    '.vz-layout-split .vz-main{grid-template-columns:minmax(0,1.62fr) minmax(250px,.92fr)}',
    // 振动模板读数多（周期/频率/阻尼/三项能量），右栏加宽到能排三列，画布不被撑成大竖条。
    '.vz-tpl-oscillator.vz-layout-split .vz-main{grid-template-columns:minmax(0,1.34fr) minmax(300px,1.12fr)}',
    '.vz-layout-focus .vz-main,.vz-layout-stack .vz-main{grid-template-columns:1fr}',
    '.vz-solo .vz-main{grid-template-columns:1fr}',
    '.vz-side{display:flex;flex-direction:column;gap:12px;min-width:0}',
    '.vz-layout-stack .vz-side,.vz-layout-focus .vz-side{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));align-items:start}',
    '.vz-side>.vz-panel,.vz-side>.vz-controls-wrap,.vz-side>.vz-readouts-wrap{margin-bottom:0}',
    '.vz-side:empty{display:none}',
    // 参考资料整行栅格（公式/符号/术语），与导读区同节奏。
    '.vz-refs{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:12px;'
      + 'animation:vz-rise .55s .14s both}',
    // ---- 卡片通用材质 ----
    '.vz-block,.vz-panel,.vz-controls-wrap,.vz-readouts-wrap{position:relative;background:var(--vz-card);'
      + 'border:1px solid var(--vz-line);border-radius:var(--vz-radius);padding:11px 13px 12px;'
      + 'box-shadow:var(--vz-shadow-sm),var(--vz-inset)}',
    '.vz-panel h2,.vz-controls-wrap h2,.vz-readouts-wrap h2{margin:0 0 8px;display:flex;align-items:center;gap:8px;'
      + 'font:700 10px var(--vz-font-mono);letter-spacing:.2em;color:var(--vz-accent);text-transform:uppercase}',
    '.vz-panel h2::before,.vz-controls-wrap h2::before,.vz-readouts-wrap h2::before{content:"";width:16px;height:1.5px;'
      + 'background:linear-gradient(90deg,var(--vz-accent),transparent)}',
    // ---- 实验台：画布视框 + 四角取景标 + 悬浮工具栏 ----
    '.vz-stage,.vz-chartbox{position:relative;background:var(--vz-card);border:1px solid var(--vz-line);'
      + 'border-radius:var(--vz-radius);padding:10px 12px 12px;box-shadow:var(--vz-shadow),var(--vz-inset)}',
    '.vz-chart-toolbar{display:flex;align-items:center;gap:10px;margin:0 0 8px;color:var(--vz-muted);'
      + 'font-size:11.5px;flex-wrap:wrap}',
    '.vz-fig{font:700 10px var(--vz-font-mono);letter-spacing:.16em;color:var(--vz-accent);'
      + 'border:1px solid var(--vz-line-2);background:var(--vz-accent-soft);padding:3px 8px;border-radius:var(--vz-radius-sm);white-space:nowrap}',
    '.vz-hint{color:var(--vz-dim)}',
    '.vz-toolbar-actions{margin-left:auto;display:inline-flex;gap:6px}',
    '.vz-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:5px 12px;'
      + 'border-radius:var(--vz-radius-sm);cursor:pointer;border:1px solid var(--vz-line-2);'
      + 'background:var(--vz-chip);color:var(--vz-ink2);font:600 11.5px var(--vz-font-ui);'
      + 'transition:transform .14s,border-color .2s,background .2s,color .2s;user-select:none}',
    '.vz-btn:hover{border-color:var(--vz-accent);color:var(--vz-accent);background:var(--vz-accent-soft);transform:translateY(-1px)}',
    '.vz-btn:active{transform:scale(.97)}',
    '.vz-btn:focus-visible{outline:2px solid var(--vz-accent);outline-offset:2px}',
    '.vz-btn.on{color:var(--vz-on-accent);border-color:transparent;'
      + 'background:linear-gradient(135deg,var(--vz-accent),var(--vz-accent-2));box-shadow:0 2px 10px var(--vz-accent-soft)}',
    // 结论条（P1）：画布上方一条“这次看什么”，右侧挂恒定徽章；窄屏自动换行。
    '.vz-claim{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:0 0 8px;padding:5px 9px 6px;'
      + 'border-top:1px solid var(--vz-line);border-bottom:1px solid var(--vz-line);background:var(--vz-accent-soft)}',
    '.vz-claim-tag{flex:none;font:700 9.5px var(--vz-font-mono);letter-spacing:.1em;color:var(--vz-accent);white-space:nowrap}',
    '.vz-claim-text{flex:1 1 240px;min-width:0;font-size:12.5px;line-height:1.55;color:var(--vz-ink2)}',
    '.vz-claim-locks{display:inline-flex;gap:5px;flex-wrap:wrap}',
    '.vz-claim-lock{font-size:10.5px;color:var(--vz-muted);background:var(--vz-chip);border:1px solid var(--vz-line);'
      + 'border-radius:999px;padding:1px 7px;white-space:nowrap}',
    '.vz-claim-lock b{font-weight:600;color:var(--vz-text);margin-right:4px}',
    '.vz-canvas-wrap{position:relative;width:100%;overflow:hidden;border:1px solid var(--vz-line-2);'
      + 'border-radius:var(--vz-radius-sm);background:linear-gradient(180deg,var(--vz-canvas-top),var(--vz-canvas-bot))}',
    '.vz-corner{position:absolute;width:14px;height:14px;pointer-events:none;z-index:2;opacity:.85}',
    '.vz-corner.tl{top:6px;left:6px;border-top:2px solid var(--vz-accent);border-left:2px solid var(--vz-accent);border-top-left-radius:3px}',
    '.vz-corner.tr{top:6px;right:6px;border-top:2px solid var(--vz-accent);border-right:2px solid var(--vz-accent);border-top-right-radius:3px}',
    '.vz-corner.bl{bottom:6px;left:6px;border-bottom:2px solid var(--vz-accent);border-left:2px solid var(--vz-accent);border-bottom-left-radius:3px}',
    '.vz-corner.br{bottom:6px;right:6px;border-bottom:2px solid var(--vz-accent);border-right:2px solid var(--vz-accent);border-bottom-right-radius:3px}',
    '#vzCanvas{display:block;width:100%;height:380px;touch-action:none;cursor:crosshair}',
    '.vz-stage-osc #vzCanvas{height:360px}',
    '.vz-stage-vec #vzCanvas{height:400px}',
    '.vz-stage-mech #vzCanvas{height:400px}',
    // 机构模板的读数四项、右栏稍宽；与振动模板同一套 split 配比。
    '.vz-tpl-mechanism.vz-layout-split .vz-main{grid-template-columns:minmax(0,1.34fr) minmax(300px,1.12fr)}',
    '.vz-layout-focus #vzCanvas{height:460px}',
    // split：左栏画布跟着右栏（参数+读数）的高度长，避免画布下方留大片空白；
    // 上下限兜住，右栏再长也不会把画布拉成巨幅。
    '.vz-layout-split .vz-main{align-items:stretch}',
    '.vz-layout-split .vz-stage{display:flex;flex-direction:column}',
    '.vz-layout-split .vz-canvas-wrap{flex:1 1 auto;display:flex;min-height:0}',
    '.vz-layout-split #vzCanvas{flex:1 1 auto;height:auto;min-height:340px;max-height:640px}',
    '#vzCanvas.is-dragging{cursor:grabbing}',
    '.vz-tip{display:none;position:absolute;z-index:3;min-width:120px;max-width:240px;background:var(--vz-toolbar-bg);'
      + 'backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid var(--vz-line-2);'
      + 'border-radius:var(--vz-radius-sm);box-shadow:var(--vz-shadow);padding:6px 9px;font-size:12px;pointer-events:none}',
    '.vz-tip-x{color:var(--vz-muted);margin-bottom:3px;font:600 11px var(--vz-font-mono)}',
    '.vz-tip-row{display:flex;align-items:center;gap:5px}',
    '.vz-tip-row i{width:7px;height:7px;border-radius:50%;flex:0 0 auto}',
    '.vz-tip-row span{flex:1 1 auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.vz-tip-row b{font-variant-numeric:tabular-nums;font-family:var(--vz-font-mono)}',
    // ---- 图例胶囊 ----
    '.vz-legend{display:flex;flex-wrap:wrap;gap:6px;margin:9px 0 0}',
    '.vz-legend-item{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--vz-muted);'
      + 'background:var(--vz-chip);border:1px solid var(--vz-line);padding:3px 10px;border-radius:999px}',
    '.vz-legend-item i{width:8px;height:8px;border-radius:50%;flex:none}',
    // ---- 参数控件：发光滑块 + 数值胶囊 ----
    '.vz-control{display:block;margin:0 0 11px;--ac:var(--vz-accent)}',
    '.vz-control:nth-child(3n+2){--ac:var(--vz-accent-2)}',
    '.vz-control:nth-child(3n+3){--ac:var(--vz-warm)}',
    '.vz-control:last-child{margin-bottom:0}',
    '.vz-control-head{display:flex;align-items:baseline;gap:6px;font-size:12.5px;margin-bottom:3px}',
    '.vz-control-head b{font-weight:600;color:var(--vz-ink2)}',
    '.vz-control-head em{color:var(--vz-dim);font-style:normal;font-size:11.5px}',
    '.vz-control-head code{margin-left:auto;color:var(--vz-dim);font:600 10.5px var(--vz-font-mono);'
      + 'background:var(--vz-chip);border:1px solid var(--vz-line);padding:1px 6px;border-radius:var(--vz-radius-sm)}',
    '.vz-control-line{display:flex;align-items:center;gap:10px}',
    '.vz-control input[type=range]{-webkit-appearance:none;appearance:none;flex:1 1 auto;min-width:80px;height:20px;'
      + 'margin:0;background:transparent;cursor:pointer;--p:50%;--ac:var(--vz-accent)}',
    '.vz-control input[type=range]::-webkit-slider-runnable-track{height:6px;border-radius:6px;'
      + 'background:linear-gradient(90deg,var(--ac) var(--p),var(--vz-range-track) var(--p))}',
    '.vz-control input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:15px;height:15px;'
      + 'border-radius:var(--vz-thumb-radius);margin-top:-4.5px;background:var(--vz-thumb-bg);border:3px solid var(--ac);'
      + 'box-shadow:0 0 0 3px var(--vz-thumb-ring),0 0 10px var(--ac);transition:transform .14s}',
    '.vz-control input[type=range]:hover::-webkit-slider-thumb{transform:scale(1.16)}',
    '.vz-control input[type=range]::-moz-range-track{height:6px;border-radius:6px;background:var(--vz-range-track)}',
    '.vz-control input[type=range]::-moz-range-progress{height:6px;border-radius:6px;background:var(--ac)}',
    '.vz-control input[type=range]::-moz-range-thumb{width:11px;height:11px;border-radius:var(--vz-thumb-radius);'
      + 'background:var(--vz-thumb-bg);border:3px solid var(--ac);box-shadow:0 0 10px var(--ac)}',
    '.vz-control input[type=range]:focus-visible{outline:2px solid var(--vz-accent);outline-offset:3px;border-radius:6px}',
    '.vz-control output{min-width:54px;text-align:right;font:600 11.5px var(--vz-font-mono);'
      + 'font-variant-numeric:tabular-nums;color:var(--ac);background:var(--vz-chip);'
      + 'border:1px solid var(--vz-line);border-radius:var(--vz-radius-sm);padding:2px 7px}',
    // ---- 读数仪表：语义色左缘 + 等宽数字 + 主指标卡 ----
    '.vz-readouts{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:6px}',
    '.vz-readout{--ro:var(--vz-accent);position:relative;display:flex;flex-direction:column;gap:0;min-width:0;'
      + 'background:var(--vz-panel-2);border:1px solid var(--vz-line);border-left:3px solid var(--ro);'
      + 'border-radius:var(--vz-radius-sm);padding:5px 9px 6px;transition:transform .2s,border-color .2s,box-shadow .2s}',
    // 颜色按物理量固定（动能青 / 势能紫 / 总能量琥珀；F₁ 青 / F₂ 绿 / 合力橙红），
    // 不再按 nth-child 顺序轮换，同一读数换位置也不换色。
    '.vz-readout.ro-kinetic{--ro:var(--vz-sem-kinetic,#0e7490)}',
    '.vz-readout.ro-potential{--ro:var(--vz-sem-potential,#7c3aed)}',
    '.vz-readout.ro-total{--ro:var(--vz-sem-total,#b45309)}',
    '.vz-readout.ro-f1{--ro:var(--vz-sem-f1,#0e7490)}',
    '.vz-readout.ro-f2{--ro:var(--vz-sem-f2,#047857)}',
    '.vz-readout.ro-sum{--ro:var(--vz-sem-sum,#c2410c)}',
    '.vz-readout:hover{transform:translateY(-1px);border-color:var(--vz-line-2)}',
    '.vz-readout span{color:var(--vz-muted);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.vz-readout b{font:600 15px/1.35 var(--vz-font-mono);font-variant-numeric:tabular-nums;color:var(--vz-text);'
      + 'word-break:break-word}',
    '.vz-readout.ro-kinetic b,.vz-readout.ro-potential b,.vz-readout.ro-total b,'
      + '.vz-readout.ro-f1 b,.vz-readout.ro-f2 b,.vz-readout.ro-sum b{color:var(--ro)}',
    '.vz-readout em{color:var(--vz-dim);font-style:normal;font-size:10.5px}',
    // 主读数跨两列：24px 数字 + 状态徽章，其余读数自然降为辅助。
    '.vz-readout.is-primary{grid-column:span 2;background:var(--vz-card-key);border-left-width:4px;'
      + 'padding:8px 12px 9px;box-shadow:var(--vz-shadow-sm),var(--vz-inset)}',
    '.vz-readout.is-primary span{padding-right:88px}',
    '.vz-readout.is-primary b{font-size:24px;line-height:1.24;color:var(--ro)}',
    '.vz-ro-badge{position:absolute;top:7px;right:8px;max-width:84px;overflow:hidden;text-overflow:ellipsis;'
      + 'font:700 9px/1.5 var(--vz-font-mono);letter-spacing:.04em;color:var(--ro);background:var(--vz-chip);'
      + 'border:1px solid var(--vz-line);border-radius:999px;padding:1px 6px;white-space:nowrap;pointer-events:none}',
    '@keyframes vz-ro-flash{0%{box-shadow:inset 0 0 0 2px var(--ro)}100%{box-shadow:none}}',
    '.vz-readout.is-flash{animation:vz-ro-flash .15s ease-out}',
    '@media (prefers-reduced-motion: reduce){.vz-readout.is-flash{animation:none}}',
    // ---- 公式 / 符号表 / 术语 ----
    '.vz-formula{font-size:15px;text-align:center;margin:4px 0;padding:6px 8px;overflow-x:auto;'
      + 'background:var(--vz-panel-2);border:1px solid var(--vz-line);border-radius:var(--vz-radius-sm)}',
    '.vz-symbols table{width:100%;border-collapse:collapse;font-size:12px}',
    '.vz-symbols th,.vz-symbols td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--vz-line)}',
    '.vz-symbols th{color:var(--vz-muted);font-weight:600;font:700 10px var(--vz-font-mono);letter-spacing:.12em;text-transform:uppercase}',
    '.vz-symbols tbody tr:last-child td{border-bottom:0}',
    '.vz-tex{font-family:var(--vz-font-mono);color:var(--vz-accent)}',
    '.vz-terms dl{margin:0}',
    '.vz-term{display:grid;grid-template-columns:max-content 1fr;gap:9px;font-size:12px;margin:5px 0}',
    '.vz-term dt{font-weight:600;color:var(--vz-ink2)}',
    '.vz-term dd{margin:0;color:var(--vz-muted)}',
    // ---- 四段导读：顶部色线 + 序号水印 + 图标块 ----
    '.vz-figure{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px;'
      + 'animation:vz-rise .55s .16s both}',
    '.vz-block{--ac:var(--vz-accent);overflow:hidden;transition:transform .22s,border-color .22s}',
    '.vz-block::before{content:"";position:absolute;top:0;left:0;right:0;height:2.5px;'
      + 'background:linear-gradient(90deg,var(--ac),transparent 72%);opacity:.85}',
    '.vz-block:hover{transform:translateY(-2px);border-color:var(--vz-line-2)}',
    '.vz-block .vz-num{position:absolute;right:12px;top:7px;font:800 34px/1 var(--vz-font-mono);'
      + 'color:var(--vz-line);letter-spacing:-.04em;user-select:none}',
    '.vz-block .vz-chead{display:flex;align-items:center;gap:9px;margin-bottom:7px}',
    '.vz-block h2{margin:0;font-size:14.5px;font-weight:700;color:var(--vz-text);letter-spacing:.01em}',
    '.vz-cicon{width:28px;height:28px;flex:none;border-radius:var(--vz-radius-sm);display:flex;'
      + 'align-items:center;justify-content:center;font:700 13px var(--vz-font-mono);color:var(--ac);'
      + 'background:var(--vz-accent-soft);border:1px solid var(--vz-line-2)}',
    '.vz-block p{margin:0;font-size:13px;color:var(--vz-ink2)}',
    '.vz-block ol{margin:0;padding-left:1.45em;font-size:13px;color:var(--vz-ink2)}',
    '.vz-block li{margin:5px 0}',
    '.vz-block li::marker{color:var(--ac);font-weight:700}',
    '.vz-block.vz-quiz{--ac:var(--vz-warm);background:var(--vz-card-quiz);border-color:var(--vz-line-2)}',
    '.vz-block.vz-quiz .vz-cicon{background:var(--vz-chip);color:var(--vz-warm)}',
    // ---- 页脚 ----
    '.vz-foot{margin-top:14px;border-top:1px solid var(--vz-line);padding-top:11px;display:flex;'
      + 'gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between}',
    '.vz-foot .vz-foot-note{font-size:11.5px;color:var(--vz-dim)}',
    '.vz-fbadge{font:700 10px var(--vz-font-mono);letter-spacing:.1em;color:var(--vz-ok);'
      + 'border:1px solid var(--vz-line-2);background:var(--vz-chip);padding:3px 10px;border-radius:999px}',
    // ---- 响应式 ----
    '@media(max-width:760px){.vz-main{grid-template-columns:1fr!important}.vz-side,.vz-layout-focus .vz-side,.vz-layout-stack .vz-side{display:flex!important}}',
    '@media(max-width:640px){#vzCanvas{height:300px!important}.vz-figure{grid-template-columns:1fr}.vz-wrap{padding:11px 11px 20px}.vz-head h1{font-size:18px}.vz-specs{gap:4px}.vz-pcap:nth-child(n+5){display:none}.vz-readout.is-primary{grid-column:1/-1}}',
    // 用户要求减少动效时：关掉光斑漂移与入场动画（截图/静态阅读也更稳）。
    '@media (prefers-reduced-motion: reduce){.vz-bg i,.vz-head,.vz-main,.vz-refs,.vz-figure{animation:none!important}}'
  ].join('\n');
}

// 实验台：FIG 角标 + 提示 + 按钮；画布带四角取景标（纯装饰，pointer-events:none）。
function _vizSpecStageHtml(spec, tpl, inv) {
  const stageClass = spec.template === 'oscillator' ? ' vz-stage-osc'
    : (spec.template === 'vector' ? ' vz-stage-vec'
      : (spec.template === 'mechanism' ? ' vz-stage-mech' : ' vz-stage-line'));
  const corners = '<span class="vz-corner tl"></span><span class="vz-corner tr"></span>'
    + '<span class="vz-corner bl"></span><span class="vz-corner br"></span>';
  const claim = _vizSpecClaimHtml(spec, inv);
  if (spec.template === 'oscillator' || spec.template === 'mechanism') {
    const hint = spec.template === 'oscillator' ? VIZ_UI_WORDS.oscHint : VIZ_UI_WORDS.mechHint;
    return '<section class="vz-stage vz-chartbox' + stageClass + '">'
      + '<div class="vz-chart-toolbar"><span class="vz-fig">FIG. 01</span>'
      + '<span class="vz-hint">' + hint + '</span>'
      + '<span class="vz-toolbar-actions"><button type="button" class="vz-btn" id="vzPlay">' + VIZ_UI_WORDS.play + '</button>'
      + '<button type="button" class="vz-btn" id="vzReset">' + VIZ_UI_WORDS.replay + '</button></span></div>'
      + claim
      + '<div class="vz-canvas-wrap"><canvas id="vzCanvas"></canvas>' + corners + '</div>'
      + _vizSpecLegendHtml() + '</section>';
  }
  return '<section class="vz-stage vz-chartbox' + stageClass + '">'
    + '<div class="vz-chart-toolbar"><span class="vz-fig">FIG. 01</span>'
    + '<span class="vz-hint">' + VIZ_UI_WORDS.panZoomHint + '</span>'
    + '<span class="vz-toolbar-actions"><button type="button" class="vz-btn" id="vzReset">' + VIZ_UI_WORDS.reset + '</button></span></div>'
    + claim
    + '<div class="vz-canvas-wrap"><canvas id="vzCanvas"></canvas><div id="vzTip" class="vz-tip"></div>'
    + corners + '</div>'
    + _vizSpecLegendHtml() + '</section>';
}

function _vizSpecSideHtml(spec, tpl) {
  return _vizSpecControlsHtml(spec, tpl) + _vizSpecReadoutsHtml(spec, tpl);
}

// 参考资料（公式/符号/术语）走整行栅格，不塞进右栏：split 布局下右栏会把画布下方撑出大片空白。
function _vizSpecRefsSectionHtml(spec) {
  const body = _vizSpecRefsHtml(spec);
  return body ? '<section class="vz-refs">' + body + '</section>' : '';
}

// 页头去开发味（P0 2026-12-14）：schema/模板版本角标撤掉，换成参数胶囊；
// 标题只给冒号后的关键词做渐变。副题只留模型中文名，「这次看什么」归结论条（P1）。
const _VIZ_SPEC_GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ',
  theta: 'θ', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω'
};
const _VIZ_SPEC_SUBSCRIPT = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉'
};

function _vizSpecParamSymbol(id) {
  const s = String(id == null ? '' : id);
  const m = s.match(/^([A-Za-z]+)([0-9]*)$/);
  if (!m) return s;
  const base = m[1];
  const greek = _VIZ_SPEC_GREEK[base.toLowerCase()];
  const suffix = m[2].split('').map(function (d) { return _VIZ_SPEC_SUBSCRIPT[d] || d; }).join('');
  return (greek || base) + suffix;
}

function _vizSpecParamValue(p) {
  const n = Number(p && p.value);
  if (!isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1000 || (abs > 0 && abs < 0.001)) return n.toExponential(2);
  return String(_vizSpecRound(n, 3));
}

function _vizSpecParamCapsulesHtml(spec) {
  const list = (spec.parameters || []).filter(function (p) { return p && p.id; });
  return list.map(function (p) {
    return '<span class="vz-pcap"><em>' + _vizSpecEsc(_vizSpecParamSymbol(p.id)) + '</em>'
      + '<span class="vz-pcap-eq">=</span>'
      + '<b data-pcap="' + _vizSpecEsc(p.id) + '">' + _vizSpecEsc(_vizSpecParamValue(p)) + '</b>'
      + (p.unit ? '<i>' + _vizSpecEsc(p.unit) + '</i>' : '') + '</span>';
  }).join('');
}

function _vizSpecModelLabel(spec) {
  if (spec.template === 'oscillator') {
    return (spec.model && spec.model.kind === 'pendulum') ? '单摆' : '弹簧振子';
  }
  if (spec.template === 'mechanism') {
    const kind = spec.model && spec.model.kind;
    if (kind === 'slider-crank') return '曲柄滑块';
    if (kind === 'four-bar') return '四连杆';
    return '齿轮传动';
  }
  if (spec.template === 'vector') return '矢量';
  const ser = (spec.data && spec.data.series) || [];
  return ser.length > 1 ? ('函数曲线 ×' + ser.length) : '函数曲线';
}

function _vizSpecTitleHtml(title) {
  const s = String(title == null ? '' : title);
  let cut = -1;
  const full = s.indexOf('：');
  const half = s.indexOf(':');
  if (full >= 0) cut = full;
  if (half >= 0 && (cut < 0 || half < cut)) cut = half;
  if (cut <= 0 || cut >= s.length - 1) return _vizSpecEsc(s);
  return _vizSpecEsc(s.slice(0, cut + 1))
    + '<span class="vz-title-key">' + _vizSpecEsc(s.slice(cut + 1)) + '</span>';
}

function _vizSpecRenderPrepared(spec, check) {
  const tpl = VIZ_SPEC_TEMPLATES[spec.template] || { label: spec.template, defaultLayout: 'stack' };
  const layout = _vizSpecLayoutOf(spec);
  const attrs = _vizSpecThemeAttrsSafe();
  const title = _vizSpecEsc(spec.title);
  const json = _vizSpecJsonForScript(spec);
  const fieldMapJson = _vizSpecJsonForScript(vizSpecFieldMap(spec));
  const words = _vizSpecJsonForScript(
    (typeof VIZ_UI_WORDS === 'object' && VIZ_UI_WORDS) ? VIZ_UI_WORDS : {}
  );
  let invariance = { readouts: [], claims: [] };
  try { invariance = _vizSpecInvariance(spec); } catch (e) {}
  const invJson = _vizSpecJsonForScript(invariance);
  const runtime = spec.template === 'oscillator' ? String(_vizSpecOscRuntime)
    : (spec.template === 'vector' ? String(_vizSpecVectorRuntime)
      : (spec.template === 'mechanism' ? String(_vizSpecMechanismRuntime) : String(_vizSpecRuntime)));
  const evaluator = String(_vizSpecEvalExpr);
  const tplVersion = VIZ_SPEC_TEMPLATE_VERSIONS[spec.template] || 1;
  const sideHtml = _vizSpecSideHtml(spec, tpl);
  return '<!DOCTYPE html>\n<html lang="zh-CN" data-theme="' + attrs.theme + '" data-vz-skin="' + attrs.skin + '">\n<head>\n'
    + '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<title>' + title + '</title>\n<style>\n'
    + _vizSpecThemeCssSafe() + '\n' + _vizSpecBaseCss() + '\n'
    + '</style>\n</head>\n<body data-vz-spec-version="' + VIZ_SPEC_SCHEMA_VERSION +
      '" data-vz-template-version="' + tplVersion + '">\n'
    // 背景层：极光光斑 + 图纸网格。纯装饰、固定在内容之下，不参与交互。
    + '<div class="vz-bg" aria-hidden="true"><i class="a1"></i><i class="a2"></i><i class="a3"></i><span class="vz-grid"></span></div>'
    + '<div class="vz-wrap vz-layout-' + layout + ' vz-tpl-' + _vizSpecEsc(spec.template) + (sideHtml ? '' : ' vz-solo') + '">'
    + '<header class="vz-head"><div class="vz-head-top"><div class="vz-head-main">'
    + '<div class="vz-eyebrow">INTERACTIVE · ' + _vizSpecEsc(tpl.label) + '</div>'
    + '<h1 data-vz-field="title">' + _vizSpecTitleHtml(spec.title) + '</h1>'
    + '<p class="vz-sub"><span class="vz-sub-model">' + _vizSpecEsc(_vizSpecModelLabel(spec)) + '</span></p></div>'
    + '<div class="vz-specs">' + _vizSpecParamCapsulesHtml(spec) + '</div></div>'
    + _vizSpecRepairNoteHtml(check && check.changes) + '</header>'
    + '<div class="vz-main">' + _vizSpecStageHtml(spec, tpl, invariance)
    + (sideHtml ? '<aside class="vz-side">' + sideHtml + '</aside>' : '')
    + '</div>'
    + _vizSpecRefsSectionHtml(spec)
    + _vizSpecFigureHtml(spec)
    + _vizSpecSelfCheckHtml(check && check.warnings)
    + '<footer class="vz-foot"><span class="vz-foot-note">公式与读数随参数实时计算</span>'
    + '<span class="vz-fbadge">SELF-CONTAINED · 本页自包含</span></footer>'
    + '</div>\n'
    + '<script type="application/json" id="vzSpecSource">' + json + '</script>\n'
    + '<script type="application/json" id="vzFieldMap">' + fieldMapJson + '</script>\n'
    + '<script>(function(){\n'
    + 'var SPEC=' + json + ';\n'
    + 'var VZ_WORDS=' + words + ';\n'
    + 'var VZ_INV=' + invJson + ';\n'
    + 'var evalExpr=' + evaluator + ';\n'
    + '(' + runtime + ')();\n'
    // 滑块进度着色：模板运行时动态建控件，这里统一补 --p（事件委托 + 首次 + 重建后重涂）。
    + 'function paintRange(el){if(!el||el.type!=="range")return;'
    + 'var mn=Number(el.min),mx=Number(el.max);var span=mx-mn;'
    + 'el.style.setProperty("--p",(span>0?((Number(el.value)-mn)/span*100):0)+"%");}\n'
    // 页头参数胶囊跟随滑块：data-vz-field="parameters.<id>.value" → [data-pcap="<id>"]。
    + 'function paintPcap(el){try{var f=el&&el.getAttribute?el.getAttribute("data-vz-field"):"";'
    + 'if(!f||f.indexOf("parameters.")!==0||f.slice(-6)!==".value")return;'
    + 'var id=f.slice(11,f.length-6);var b=document.querySelector(\'[data-pcap="\'+id+\'"]\');'
    + 'if(!b)return;var v=Number(el.value);if(!isFinite(v))return;'
    + 'var a=Math.abs(v);b.textContent=(a>=1000||(a>0&&a<0.001))?v.toExponential(2):String(Math.round(v*1000)/1000);'
    + '}catch(e){}}\n'
    + 'function paintAll(){var rs=document.querySelectorAll(".vz-control input[type=range]");'
    + 'for(var i=0;i<rs.length;i++)paintRange(rs[i]);}\n'
    + 'document.addEventListener("input",function(e){paintRange(e&&e.target);paintPcap(e&&e.target);},true);\n'
    + 'paintAll();\n'
    + 'try{var ctl=document.getElementById("vzControls");'
    + 'if(ctl&&window.MutationObserver){new MutationObserver(paintAll).observe(ctl,{childList:true,subtree:true});}}catch(e){}\n'
    + '})();</script>\n</body>\n</html>';
}

function vizSpecRenderHtml(spec) {
  const check = vizSpecCheck(spec);
  if (!check.ok) return vizSpecRenderErrorHtml(check.errors.join('；'), JSON.stringify(spec));
  return _vizSpecRenderPrepared(check.spec, check);
}

function vizSpecRenderErrorHtml(error, raw) {
  const msg = _vizSpecEsc(error || '内容单格式有误');
  const source = _vizSpecEsc(String(raw || '').slice(0, 2000));
  const attrs = _vizSpecThemeAttrsSafe();
  return '<!DOCTYPE html>\n<html lang="zh-CN" data-theme="' + attrs.theme + '" data-vz-skin="' + attrs.skin + '"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1"><title>可视化内容单有误</title>'
    + '<style>' + _vizSpecThemeCssSafe()
    + 'body{margin:0;padding:16px;background:var(--vz-bg);color:var(--vz-text);font:14px/1.6 var(--vz-font-ui)}'
    + '.vz-error{max-width:760px;margin:0 auto;background:var(--vz-panel);border:1px solid var(--vz-warm,#b23a2a);border-radius:var(--vz-radius);padding:14px 16px;box-shadow:var(--vz-shadow)}'
    + 'h1{font-size:17px;margin:0 0 6px;color:var(--vz-warm,#b23a2a)}'
    + 'p{margin:6px 0}.vz-hint{color:var(--vz-muted);font-size:13px}'
    + 'pre{white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;background:var(--vz-panel-2);border-radius:var(--vz-radius-sm);padding:8px;font-size:12px}'
    + '</style></head><body><div class="vz-error"><h1>可视化内容单格式有误</h1><p>' + msg + '</p>'
    + '<p class="vz-hint">可以点卡片上的「重新生成」；关掉模板开关后重试会回到完整网页路径。</p>'
    + '<details><summary>原始内容</summary><pre>' + source + '</pre></details>'
    + '</div></body></html>';
}

function vizSpecCardHtml(text) {
  var ex = vizSpecExtract(text);
  if (!ex.ok) {
    return { ok: false, html: vizSpecRenderErrorHtml(ex.error, ex.raw || text), errors: [ex.error] };
  }
  var check = vizSpecCheck(ex.spec);
  if (!check.ok) {
    return { ok: false, html: vizSpecRenderErrorHtml(check.errors.join('；'), ex.raw), errors: check.errors };
  }
  return {
    ok: true,
    html: _vizSpecRenderPrepared(check.spec, check),
    spec: check.spec,
    warnings: check.warnings,
    changes: check.changes
  };
}

// 便于控制台/真机排障（不参与业务逻辑）
if (typeof window !== 'undefined') {
  window.vizSpecEnabled = vizSpecEnabled;
  window.setVizSpecEnabled = setVizSpecEnabled;
  window.vizSpecHas = vizSpecHas;
  window.vizSpecExtract = vizSpecExtract;
  window.vizSpecValidate = vizSpecValidate;
  window.vizSpecNormalizeReply = vizSpecNormalizeReply;
  window.vizSpecStripInvalid = vizSpecStripInvalid;
  window.vizSpecDiagnoseReply = vizSpecDiagnoseReply;
  window.vizSpecRecordFailure = vizSpecRecordFailure;
  window.vizSpecUpdateRecord = vizSpecUpdateRecord;
  window.vizSpecListErrors = vizSpecListErrors;
  window.vizSpecClearErrors = vizSpecClearErrors;
  window.vizSpecErrorReportText = vizSpecErrorReportText;
  window.vizSpecRenderHtml = vizSpecRenderHtml;
  window.vizSpecCardHtml = vizSpecCardHtml;
  window.vizSpecCheck = vizSpecCheck;
  window.vizSpecRepair = vizSpecRepair;
  window.vizSpecConsistency = vizSpecConsistency;
  window.vizSpecFieldMap = vizSpecFieldMap;
  window.vizSpecFieldMapFor = vizSpecFieldMapFor;
  window.vizSpecCardMetaFor = vizSpecCardMetaFor;
  window.vizSpecRegisterCard = vizSpecRegisterCard;
}
