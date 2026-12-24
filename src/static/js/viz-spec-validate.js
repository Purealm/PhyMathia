// @ts-check
// ====== 交互可视化内容单（viz-spec v1，2026-12-13）======
// 契约：docs/交互可视化模板契约-2026-12-13.md
//
// 分工：
//   - 模型只输出 <viz-spec> JSON（标题/公式/参数/数据/图说四段）；
//   - 本地模板负责布局、坐标轴、滑块、主题、读数与校验口；
//   - 旧 <viz>```html 完整页面不经过本文件，原样走 render.js 的 iframe 卡。
//
// 开关 phymathia_viz_spec（默认关）只影响「提示词要不要内容单」，不影响渲染：
// 关掉开关后，已经生成的内容单仍能正常显示，避免历史消息变白。

const VIZ_SPEC_SCHEMA_VERSION = 1;
const VIZ_SPEC_STORAGE_KEY = 'phymathia_viz_spec';
// 模板失败诊断（2026-12-13）：localStorage 最多存 20 条；设置页可复制/下载。
// config.js 有同名常量；预览/冒烟沙箱不载 config 时退回同值字面量。
const VIZ_SPEC_ERROR_STORAGE_KEY = 'phymathia_viz_spec_errors';
const VIZ_SPEC_ERROR_MAX = 20;
const VIZ_SPEC_MAX_JSON = 30000;
const VIZ_SPEC_MAX_SERIES = 6;
const VIZ_SPEC_MAX_POINTS = 2000;
const VIZ_SPEC_MAX_VECTORS = 24;
const VIZ_SPEC_MAX_FIELD_ARROWS = 400;
// 读数/派生值的来源词表：模板只认这几个词，避免每个模型各写各的。
const VIZ_SPEC_SOURCES = ['formula', 'parameter', 'data', 'given', 'text'];
// 每个模板只允许这三个布局变体：focus＝大图、split＝左右分栏、stack＝上下堆叠。
const VIZ_SPEC_LAYOUTS = ['focus', 'split', 'stack'];
// 第 2 步实现三类：line（函数与数据曲线）、oscillator（振动与波）、
// vector（几何与矢量，含矢量场）。P2（2026-12-14）加第四类 mechanism（机构与传动：
// 齿轮对 / 曲柄滑块 / 四连杆）。未登记的模板一律按「未实现」拒绝并回退旧 HTML。
const VIZ_SPEC_TEMPLATES = {
  line: { label: '函数与数据曲线', status: 'ready', defaultLayout: 'stack' },
  oscillator: {
    label: '振动与波',
    status: 'ready',
    defaultLayout: 'split',
    autoControls: true,
    hasBuiltinReadouts: true
  },
  vector: { label: '几何与矢量', status: 'ready', defaultLayout: 'split' },
  mechanism: {
    label: '机构与传动',
    status: 'ready',
    defaultLayout: 'split',
    autoControls: true,
    hasBuiltinReadouts: true
  }
};
// 振动模板的固定参数 id：模型只能填这些，模板据此算运动、周期与能量。
const VIZ_SPEC_OSC_PARAMS = {
  spring: ['m', 'k', 'x0', 'v0', 'zeta'],
  pendulum: ['m', 'L', 'g', 'theta0', 'omega0', 'zeta']
};
// 机构模板的固定参数 id：三类平面机构各自一套，模板据此算几何与读数。
// gears：模数 mm / 齿数 / 压力角 ° / 主动轮转速 r/min；中心距由模板按 m(z1+z2)/2 算。
const VIZ_SPEC_MECH_PARAMS = {
  gears: ['m', 'z1', 'z2', 'alpha', 'rpm'],
  'slider-crank': ['r', 'l', 'rpm'],
  'four-bar': ['a', 'b', 'c', 'd', 'rpm']
};
// 第 3 步（2026-12-13）：模板版本单独记账。schema_version 管字段格式，
// template_version 管同一模板的渲染升级；旧内容单没有这个字段时按 1 处理。
const VIZ_SPEC_TEMPLATE_VERSIONS = { line: 1, oscillator: 1, vector: 1, mechanism: 1 };
// 内置模型的固定 id → 国际单位。与 docs 契约 3.6 同表；模板按 SI 计算，
// 除非模型明确换算，否则单位不匹配就是错单（自动修正常见缺省/别名）。
const VIZ_SPEC_OSC_UNITS = {
  m: 'kg', k: 'N/m', x0: 'm', v0: 'm/s', zeta: '',
  L: 'm', g: 'm/s²', theta0: '°', omega0: 'rad/s'
};
// 内置模型的物理合理范围：滑块量程可以窄，但值不能跑到负质量/负摆长之外。
const VIZ_SPEC_OSC_PHYS = {
  m: [0.01, 100], k: [0.0001, 1e6], x0: [-100, 100], v0: [-1000, 1000], zeta: [0, 2],
  L: [0.01, 100], g: [0.01, 100], theta0: [-90, 90], omega0: [-100, 100]
};
// 模板自带读数（振动模板）：内容单重复填写这些词＝重复 UI，自动删除。
const VIZ_SPEC_OSC_BUILTIN_READOUTS = [
  '周期', '频率', '阻尼状态', '初始机械能', '当前动能', '当前势能', '当前机械能', '小角周期'
];
// 机构模板的固定 id → 单位与物理合理范围。齿数是无量纲整数，转速用 r/min。
const VIZ_SPEC_MECH_UNITS = {
  m: 'mm', z1: '', z2: '', alpha: '°', rpm: 'r/min',
  r: 'mm', l: 'mm', a: 'mm', b: 'mm', c: 'mm', d: 'mm'
};
const VIZ_SPEC_MECH_PHYS = {
  m: [0.2, 50], z1: [5, 200], z2: [5, 200], alpha: [10, 35], rpm: [0, 1200],
  r: [1, 500], l: [2, 2000],
  a: [1, 1000], b: [1, 2000], c: [1, 1000], d: [1, 2000]
};
// 机构模板自带读数：传动比/中心距/转速/节线速度，行程/连杆比/最大速度，类型/摆角。
// 内容单重复填写这些词会被自动删除，避免同一读数出现两次。
const VIZ_SPEC_MECH_BUILTIN_READOUTS = [
  '传动比', '中心距', '从动轮转速', '节线速度',
  '行程', '连杆比', '滑块最大速度',
  '机构类型', '摇杆摆角'
];
// 常见物理量 → 期望单位。只认“标签去掉尾部符号”后的精确词，避免把
// “概率密度”误判成密度。自动修复只填补缺失；明确写错时留给一致性检查报错。
const VIZ_SPEC_LABEL_UNITS = {
  '质量': 'kg', '劲度系数': 'N/m', '弹簧常数': 'N/m', '摆长': 'm', '长度': 'm',
  '重力加速度': 'm/s²', '加速度': 'm/s²', '阻尼比': '', '阻尼系数': 's^-1',
  '角频率': 'rad/s', '固有角频率': 'rad/s', '频率': 'Hz', '周期': 's', '时间': 's',
  '时间常数': 's', '衰减时间常数': 's', '初始位移': 'm', '位移': 'm', '振幅': 'm',
  '初始振幅': 'm', '距离': 'm', '深度': 'm', '高度': 'm', '波长': 'm',
  '速度': 'm/s', '速率': 'm/s', '切向分量': 'm/s', '法向分量': 'm/s', '波速': 'm/s',
  '力': 'N', '动能': 'J', '势能': 'J', '机械能': 'J', '能量': 'J', '功': 'J',
  '方向角': '°', '角度': '°', '相位': 'rad', '初相位': 'rad', '角位移': 'rad',
  '压强': 'Pa', '密度': 'kg/m³', '温度': 'K', '电荷': 'C', '电荷量': 'C',
  '电压': 'V', '电流': 'A', '电阻': 'Ω', '功率': 'W', '磁感应强度': 'T'
};
const VIZ_SPEC_DIMENSIONLESS_UNITS = ['', '%', '‰', '1'];
// 卡片渲染元数据：render.js 把「内容单原文 + 修复后的 spec」挂在 vizId 上，
// Φ 改内容单时可直接定位到原回答里的 <viz-spec> 块（刷新后还能从 HTML 里恢复）。
const _vizSpecCardMeta = Object.create(null);

function vizSpecRegisterCard(vizId, meta) {
  if (!vizId || !meta || !meta.spec) return;
  _vizSpecCardMeta[vizId] = { spec: meta.spec, raw: String(meta.raw || '') };
}

function vizSpecCardMetaFor(vizId) {
  return _vizSpecCardMeta[vizId] || null;
}

function _vizSpecClone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
}

function _vizSpecNum(v) {
  return (typeof v === 'number' && isFinite(v)) ? v : null;
}

function _vizSpecRound(v, digits) {
  const p = Math.pow(10, digits == null ? 3 : digits);
  return Math.round(v * p) / p;
}

function _vizSpecNiceStep(min, max) {
  const span = Math.abs((max == null ? 1 : max) - (min == null ? 0 : min));
  if (!isFinite(span) || span <= 0) return 0.01;
  const raw = span / 100;
  const pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
  const n = raw / pow;
  return _vizSpecRound((n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow, 6);
}

// 标签规范化：去掉括号注、空格与尾部符号（“初始振幅 A” → “初始振幅”）。
function _vizSpecLabelKey(label) {
  return String(label == null ? '' : label).trim()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s·\/]+/g, '')
    .replace(/[A-Za-zΑ-ωα-ω_\\][A-Za-z0-9_\\^{}]*$/, '')
    .trim();
}

function _vizSpecTexKey(tex) {
  return String(tex == null ? '' : tex).trim()
    .replace(/^\\+/, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, '')
    .replace(/_(.)/g, '$1');
}

// 单位比较前先归一：s^-1 / s^{-1} / s⁻¹ 视为同一个单位，m/s^2 / m/s² 同理。
function _vizSpecUnitKey(unit) {
  return String(unit == null ? '' : unit).trim()
    .replace(/[{}]/g, '')
    .replace(/\s+/g, '')
    .replace(/²/g, '2')
    .replace(/³/g, '3')
    .replace(/⁻¹/g, '-1')
    .replace(/\^/g, '')
    .replace(/\*/g, '·');
}

function _vizSpecUnitSyntaxError(unit) {
  if (unit == null || unit === '') return '';
  if (typeof unit !== 'string') return '单位必须是字符串';
  const s = unit.trim();
  if (!s) return '';
  if (s.length > 24) return '单位过长（最多 24 个字符）';
  if (/[\u4e00-\u9fff]/.test(s)) return '单位不要用中文，请用国际符号（如 m、kg、N/m）';
  if (!/^[A-Za-zµμΩ°%‰⋅·\s\^\-\d\/²³(){}*]+$/.test(s)) return '单位含有无法识别的字符';
  return '';
}

function _vizSpecExpectedUnitForParameter(p, template) {
  if (!p || typeof p !== 'object') return null;
  // 固定 id 的单位只在对应的内置模型成立：line 里的 m 可能表示米，不能按质量 kg 判。
  if (template === 'oscillator' && VIZ_SPEC_OSC_UNITS[p.id] != null) return VIZ_SPEC_OSC_UNITS[p.id];
  if (template === 'mechanism' && VIZ_SPEC_MECH_UNITS[p.id] != null) return VIZ_SPEC_MECH_UNITS[p.id];
  const key = _vizSpecLabelKey(p.label);
  return Object.prototype.hasOwnProperty.call(VIZ_SPEC_LABEL_UNITS, key) ? VIZ_SPEC_LABEL_UNITS[key] : null;
}

function _vizSpecUnitMismatch(expected, actual) {
  if (expected == null) return false;
  const e = _vizSpecUnitKey(expected);
  const a = _vizSpecUnitKey(actual);
  if (e === a) return false;
  if (e === '' && VIZ_SPEC_DIMENSIONLESS_UNITS.indexOf(a) !== -1) return false;
  return true;
}

function _vizSpecDerivedDeps(expr) {
  const out = [];
  String(expr == null ? '' : expr).replace(/[A-Za-z_][A-Za-z0-9_]*/g, function (name) {
    if (['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh',
      'exp', 'log', 'ln', 'log10', 'sqrt', 'abs', 'pow', 'min', 'max',
      'floor', 'ceil', 'round', 'sign', 'pi', 'e'].indexOf(name) === -1) {
      out.push(name);
    }
    return name;
  });
  return out;
}

// 派生量按依赖顺序排一遍：模型先写 readout 引用、后写 derived 是常见笔误，
// 运行期按数组顺序求值，不排就会显示“—”。环状依赖保持原顺序，交给校验报错。
function _vizSpecOrderDerived(list, changes) {
  if (!Array.isArray(list) || list.length < 2) return list;
  const byId = Object.create(null);
  list.forEach(function (d) { if (d && typeof d.id === 'string') byId[d.id] = d; });
  const deps = Object.create(null);
  list.forEach(function (d) {
    if (!d || typeof d.id !== 'string') return;
    const names = _vizSpecDerivedDeps(d.expr);
    deps[d.id] = names.filter(function (n) { return n !== d.id && byId[n]; });
  });
  const done = Object.create(null);
  const out = [];
  let changed = false;
  const visit = function (d, stack) {
    if (!d || !d.id || done[d.id]) return;
    if (stack[d.id]) return;
    stack[d.id] = true;
    (deps[d.id] || []).forEach(function (dep) { visit(byId[dep], stack); });
    stack[d.id] = false;
    if (done[d.id]) return;
    done[d.id] = true;
    out.push(d);
  };
  list.forEach(function (d) { visit(d, Object.create(null)); });
  list.forEach(function (d) { if (d && !done[d.id]) out.push(d); });
  if (out.length !== list.length) return list;
  for (let i = 0; i < list.length; i++) if (out[i] !== list[i]) { changed = true; break; }
  if (changed) changes.push('derived 已按依赖顺序重排');
  return out;
}

// ====== 第 3 步：自动修复（最多一次，纯本地、确定性） ======
// 只修“有唯一合理答案”的问题：缺单位、值越界、source 缺失、重复读数、
// JSON 里混进 $ 定界符、派生量顺序、过密场网格。修不了的（缺 title/figure、
// 未知模板、未知变量）仍交给严格校验并回落到旧 HTML。
function vizSpecRepair(spec) {
  const changes = [];
  if (!_vizSpecIsObj(spec)) return { spec: spec, changes: changes };
  const out = _vizSpecClone(spec);

  if (out.schema_version == null) { out.schema_version = VIZ_SPEC_SCHEMA_VERSION; changes.push('补 schema_version=1'); }
  if (typeof out.title === 'string') {
    const t = out.title.trim();
    if (t.length > 120) { out.title = t.slice(0, 120); changes.push('title 超过 120 字，已截断'); }
    else if (t !== out.title) out.title = t;
  }
  if (out.layout != null && VIZ_SPEC_LAYOUTS.indexOf(out.layout) === -1) {
    delete out.layout;
    changes.push('layout 非法，已改回模板默认布局');
  }

  const fig = out.figure;
  if (_vizSpecIsObj(fig)) {
    ['what', 'formula_link', 'quiz'].forEach(function (k) {
      if (typeof fig[k] === 'string') fig[k] = fig[k].trim();
    });
    if (typeof fig.how === 'string') { fig.how = [fig.how]; changes.push('figure.how 由字符串改为数组'); }
    if (Array.isArray(fig.how)) {
      const how = fig.how.map(function (x) { return typeof x === 'string' ? x.trim() : x; })
        .filter(function (x) { return typeof x === 'string' && !!x; }).slice(0, 8);
      if (JSON.stringify(how) !== JSON.stringify(fig.how)) { fig.how = how; changes.push('figure.how 已去除空项/截到 8 条'); }
    }
  }

  if (Array.isArray(out.formula)) {
    const list = out.formula.map(function (f) {
      return String(f == null ? '' : f).trim()
        .replace(/^\$+/, '').replace(/\$+$/, '')
        .replace(/^\\[([]/, '').replace(/\\[)\]]$/, '')
        .trim();
    }).filter(function (f) { return !!f; }).slice(0, 8);
    if (JSON.stringify(list) !== JSON.stringify(out.formula)) { out.formula = list; changes.push('formula 已去掉 $ 定界符/空项'); }
  }

  // ---- 参数：范围、步长、值、单位 ----
  if (Array.isArray(out.parameters)) {
    const seen = Object.create(null);
    const list = [];
    out.parameters.forEach(function (p, i) {
      if (!_vizSpecIsObj(p)) { changes.push('parameters[' + i + '] 不是对象，已删除'); return; }
      if (typeof p.label === 'string') p.label = p.label.trim();
      if (typeof p.id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.id)) {
        changes.push('parameters[' + i + '].id 非法，已删除');
        return;
      }
      if (seen[p.id]) { changes.push('参数 id 重复：' + p.id + '，已删除后一条'); return; }
      seen[p.id] = true;
      let min = _vizSpecNum(p.min), max = _vizSpecNum(p.max);
      let step = _vizSpecNum(p.step), value = _vizSpecNum(p.value);
      if (min != null && max != null && min >= max) {
        const t = min; min = max; max = t;
        p.min = min; p.max = max;
        changes.push('parameters.' + p.id + ' 的 min/max 已交换');
      }
      if (step != null && step <= 0) {
        step = _vizSpecNiceStep(min, max);
        p.step = step;
        changes.push('parameters.' + p.id + ' 的 step 非法，已改为 ' + step);
      }
      if (value != null && min != null && max != null) {
        const clamped = Math.min(max, Math.max(min, value));
        if (clamped !== value) {
          value = clamped;
          p.value = value;
          changes.push('parameters.' + p.id + ' 的 value 超出范围，已夹到 ' + value);
        }
      }
      if (out.template === 'oscillator') {
        const expected = VIZ_SPEC_OSC_UNITS[p.id];
        if (expected != null) {
          if (typeof p.unit !== 'string' || p.unit.trim() === '') {
            if (expected !== '') { p.unit = expected; changes.push('parameters.' + p.id + ' 补单位 ' + expected); }
          } else if (_vizSpecUnitMismatch(expected, p.unit)) {
            p.unit = expected;
            changes.push('parameters.' + p.id + ' 单位改为 ' + expected);
          }
        }
        const range = VIZ_SPEC_OSC_PHYS[p.id];
        if (range) {
          if (min != null && min < range[0]) { min = range[0]; p.min = min; changes.push('parameters.' + p.id + ' 的 min 夹到 ' + min); }
          if (max != null && max > range[1]) { max = range[1]; p.max = max; changes.push('parameters.' + p.id + ' 的 max 夹到 ' + max); }
          if (value != null) {
            const clamped = Math.min(range[1], Math.max(range[0], value));
            if (clamped !== value) { p.value = clamped; changes.push('parameters.' + p.id + ' 的 value 夹到 ' + clamped); }
          }
        }
      } else if (out.template === 'mechanism') {
        const expected = VIZ_SPEC_MECH_UNITS[p.id];
        if (expected != null) {
          if (typeof p.unit !== 'string' || p.unit.trim() === '') {
            if (expected !== '') { p.unit = expected; changes.push('parameters.' + p.id + ' 补单位 ' + expected); }
          } else if (_vizSpecUnitMismatch(expected, p.unit)) {
            p.unit = expected;
            changes.push('parameters.' + p.id + ' 单位改为 ' + expected);
          }
        }
        const range = VIZ_SPEC_MECH_PHYS[p.id];
        if (range) {
          if (min != null && min < range[0]) { min = range[0]; p.min = min; changes.push('parameters.' + p.id + ' 的 min 夹到 ' + min); }
          if (max != null && max > range[1]) { max = range[1]; p.max = max; changes.push('parameters.' + p.id + ' 的 max 夹到 ' + max); }
          if (value != null) {
            const clamped = Math.min(range[1], Math.max(range[0], value));
            if (clamped !== value) { p.value = clamped; changes.push('parameters.' + p.id + ' 的 value 夹到 ' + clamped); }
          }
        }
        // 齿数必须整数：模型给 20.5 颗齿没有物理意义，确定性取整并让滑块按 1 走。
        if (p.id === 'z1' || p.id === 'z2') {
          const round2 = function (v) { return v == null ? v : Math.round(v); };
          const rMin = round2(min), rMax = round2(max), rValue = round2(value);
          if (rMin != null) p.min = rMin;
          if (rMax != null) p.max = rMax;
          if (rValue != null) p.value = rValue;
          if (p.step !== 1) { p.step = 1; changes.push('parameters.' + p.id + ' 齿数按 1 取整'); }
          min = rMin; max = rMax; value = rValue;
        }
      } else {
        const expected = _vizSpecExpectedUnitForParameter(p, out.template);
        if (expected != null && expected !== '' && (typeof p.unit !== 'string' || p.unit.trim() === '')) {
          p.unit = expected;
          changes.push('parameters.' + p.id + ' 补单位 ' + expected);
        }
      }
      if (typeof p.unit === 'string') p.unit = p.unit.trim();
      list.push(p);
    });
    out.parameters = list;
  }

  // 机构模板的尺寸关系：曲柄滑块的连杆必须比曲柄长，否则部分转角无法闭合。
  // 只做确定性修正（按 1.5r 改连杆），修不了的交给校验报错回落旧 HTML。
  if (out.template === 'mechanism' && _vizSpecIsObj(out.model) && out.model.kind === 'slider-crank') {
    const byId = Object.create(null);
    (out.parameters || []).forEach(function (p) { if (p && p.id) byId[p.id] = p; });
    const r = byId.r ? Number(byId.r.value) : NaN;
    const l = byId.l;
    if (l && isFinite(r) && r > 0 && isFinite(Number(l.value)) && Number(l.value) <= r) {
      const lo = Number(l.min);
      const hi = Number(l.max);
      let v = r * 1.5;
      if (isFinite(lo)) v = Math.max(lo, v);
      if (isFinite(hi) && v > hi) v = hi;
      l.value = _vizSpecRound(v, 3);
      changes.push('parameters.l 必须大于曲柄 r，已改为 ' + l.value);
    }
  }

  // ---- derived / readouts：source、digits、单位、重复标签 ----
  const repairValueList = function (list, name) {
    if (!Array.isArray(list)) return;
    const seen = Object.create(null);
    const result = [];
    list.forEach(function (item, i) {
      if (!_vizSpecIsObj(item)) { changes.push(name + '[' + i + '] 不是对象，已删除'); return; }
      if (typeof item.label === 'string') item.label = item.label.trim();
      if (item.expr != null && item.value != null) {
        delete item.value;
        changes.push(name + '[' + i + '] 同时有 expr/value，已保留 expr');
      }
      if (item.expr == null && _vizSpecNum(item.value) == null) {
        changes.push(name + '[' + i + '] 既没有 expr 也没有数值，已删除');
        return;
      }
      if (item.expr != null) {
        if (!item.source || VIZ_SPEC_SOURCES.indexOf(item.source) === -1) {
          item.source = 'formula';
          changes.push(name + '[' + i + '] 补 source=formula');
        }
      } else if (!item.source || VIZ_SPEC_SOURCES.indexOf(item.source) === -1) {
        item.source = 'given';
        changes.push(name + '[' + i + '] 补 source=given');
      }
      if (item.digits != null) {
        const d = Number(item.digits);
        if (!isFinite(d) || Math.floor(d) !== d || d < 0 || d > 6) {
          item.digits = 3;
          changes.push(name + '[' + i + '].digits 非法，已改为 3');
        }
      }
      const key = _vizSpecLabelKey(item.label);
      if (key && VIZ_SPEC_LABEL_UNITS[key] != null && VIZ_SPEC_LABEL_UNITS[key] !== '' &&
          (typeof item.unit !== 'string' || item.unit.trim() === '')) {
        item.unit = VIZ_SPEC_LABEL_UNITS[key];
        changes.push(name + '[' + i + '] 补单位 ' + item.unit);
      }
      if (typeof item.unit === 'string') item.unit = item.unit.trim();
      const label = String(item.label || '').trim();
      if (label && seen[label]) { changes.push(name + ' 重复读数“' + label + '”，已删除后一条'); return; }
      if (label) seen[label] = true;
      result.push(item);
    });
    out[name] = result;
  };
  repairValueList(out.derived, 'derived');
  if (Array.isArray(out.derived)) {
    const taken = Object.create(null);
    (out.parameters || []).forEach(function (p) { if (p && p.id) taken[p.id] = true; });
    const kept = [];
    out.derived.forEach(function (d) {
      if (!d || !d.id) { kept.push(d); return; }
      if (taken[d.id]) { changes.push('derived.id 与参数/其它派生量重复：' + d.id + '，已删除'); return; }
      taken[d.id] = true;
      kept.push(d);
    });
    if (kept.length !== out.derived.length) out.derived = kept;
  }
  out.derived = _vizSpecOrderDerived(out.derived, changes);
  repairValueList(out.readouts, 'readouts');

  // 内置模型自带读数：重复填写的自定义读数会让同一读数出现两次。
  if ((out.template === 'oscillator' || out.template === 'mechanism') && Array.isArray(out.readouts)) {
    const builtin = Object.create(null);
    const words = out.template === 'oscillator' ? VIZ_SPEC_OSC_BUILTIN_READOUTS : VIZ_SPEC_MECH_BUILTIN_READOUTS;
    words.forEach(function (w) { builtin[w] = true; });
    const kept = out.readouts.filter(function (r) {
      const key = _vizSpecLabelKey(r && r.label);
      if (builtin[key]) { changes.push('读数“' + r.label + '”由模板自带，已删除重复项'); return false; }
      return true;
    });
    if (kept.length !== out.readouts.length) out.readouts = kept;
  }

  // ---- symbols：去重、用参数单位作事实源 ----
  if (Array.isArray(out.symbols)) {
    const paramByTex = Object.create(null);
    (out.parameters || []).forEach(function (p) {
      if (p && typeof p.id === 'string') paramByTex[_vizSpecTexKey(p.id)] = p;
    });
    const seenTex = Object.create(null);
    const list = [];
    out.symbols.forEach(function (s, i) {
      if (!_vizSpecIsObj(s)) { changes.push('symbols[' + i + '] 不是对象，已删除'); return; }
      if (typeof s.tex === 'string') s.tex = s.tex.trim();
      if (typeof s.name === 'string') s.name = s.name.trim();
      if (typeof s.unit === 'string') s.unit = s.unit.trim();
      const key = _vizSpecTexKey(s.tex);
      if (!key) { changes.push('symbols[' + i + '] 缺 tex，已删除'); return; }
      if (seenTex[key]) { changes.push('符号重复：' + s.tex + '，已删除后一条'); return; }
      seenTex[key] = true;
      const param = paramByTex[key];
      if (param) {
        if (typeof s.unit !== 'string' || s.unit.trim() === '') {
          if (typeof param.unit === 'string' && param.unit !== '') { s.unit = param.unit; changes.push('符号 ' + s.tex + ' 补单位 ' + param.unit); }
        } else if (typeof param.unit === 'string' && _vizSpecUnitMismatch(param.unit, s.unit)) {
          s.unit = param.unit;
          changes.push('符号 ' + s.tex + ' 单位改为与参数一致：' + param.unit);
        }
      }
      list.push(s);
    });
    out.symbols = list;
  }

  // ---- terms：同名术语只留第一条 ----
  if (Array.isArray(out.terms)) {
    const seen = Object.create(null);
    const list = [];
    out.terms.forEach(function (t, i) {
      if (!_vizSpecIsObj(t)) { changes.push('terms[' + i + '] 不是对象，已删除'); return; }
      if (typeof t.term === 'string') t.term = t.term.trim();
      if (typeof t.def === 'string') t.def = t.def.trim();
      const key = String(t.term || '').trim();
      if (!key) { changes.push('terms[' + i + '] 缺 term，已删除'); return; }
      if (seen[key]) { changes.push('术语重复：' + key + '，已删除后一条'); return; }
      seen[key] = true;
      list.push(t);
    });
    out.terms = list;
  }

  // ---- 数据 ----
  const data = out.data;
  if (_vizSpecIsObj(data)) {
    if (out.template === 'line' && Array.isArray(data.series)) {
      // 横轴是各条曲线共享的同一个自变量（契约 3.5）：模型常把 x 提到 data.x
      // 顶层、或只写在第一条曲线上。来源 x 自身合法时确定性地补到缺 x 的曲线，
      // 免得整张单因「series[0].x 缺失」被拒、再花一整页 HTML 的时间兜底。
      const sharedXUsable = function (x) {
        if (!_vizSpecIsObj(x)) return false;
        const lo = _vizSpecNum(x.min), hi = _vizSpecNum(x.max);
        return lo != null && hi != null && lo < hi;
      };
      let sharedX = null;
      if (sharedXUsable(data.x)) sharedX = data.x;
      else {
        const donor = data.series.find(function (s) { return s && sharedXUsable(s.x); });
        if (donor) sharedX = donor.x;
      }
      data.series.forEach(function (s, i) {
        if (!_vizSpecIsObj(s)) return;
        if (typeof s.label === 'string') s.label = s.label.trim();
        if (!_vizSpecIsObj(s.x) && sharedX) {
          s.x = _vizSpecClone(sharedX);
          changes.push('data.series[' + i + '].x 缺失，已补共享横轴');
        }
        if (s.expr != null && s.points != null) {
          delete s.points;
          changes.push('data.series[' + i + '] 同时有 expr/points，已保留 expr');
        }
        if (s.color != null && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(s.color))) {
          delete s.color;
          changes.push('data.series[' + i + '].color 非法，已改用调色板');
        }
        if (_vizSpecIsObj(s.x)) {
          let min = _vizSpecNum(s.x.min), max = _vizSpecNum(s.x.max);
          if (min != null && max != null && min >= max) {
            s.x.min = max; s.x.max = min;
            changes.push('data.series[' + i + '].x 的 min/max 已交换');
          }
          let samples = _vizSpecNum(s.x.samples);
          if (samples != null) {
            const fixed = Math.max(2, Math.min(VIZ_SPEC_MAX_POINTS, Math.round(samples)));
            if (fixed !== s.x.samples) { s.x.samples = fixed; changes.push('data.series[' + i + '].x.samples 已夹到 ' + fixed); }
          }
        }
      });
    }
    if (Array.isArray(data.annotations)) {
      const okCoord = function (v) {
        if (_vizSpecIsNum(v)) return true;
        return out.template === 'vector' && typeof v === 'string' && !!v.trim() && v.length <= 400;
      };
      const list = data.annotations.filter(function (a) {
        return _vizSpecIsObj(a) && okCoord(a.x) && okCoord(a.y) && _vizSpecIsStr(a.text, 120);
      }).slice(0, out.template === 'line' ? 12 : 16);
      if (list.length !== data.annotations.length) { data.annotations = list; changes.push('data.annotations 去除无效项/超出上限'); }
    }
    if (out.template === 'vector') {
      if (Array.isArray(data.vectors)) {
        data.vectors.forEach(function (v, i) {
          if (!_vizSpecIsObj(v)) return;
          if (v.from == null) v.from = [0, 0];
          if (typeof v.label === 'string') v.label = v.label.trim();
          if (v.color != null && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(v.color))) {
            delete v.color;
            changes.push('data.vectors[' + i + '].color 非法，已改用调色板');
          }
        });
      }
      if (Array.isArray(data.guides)) {
        const seen = Object.create(null);
        const guides = data.guides.filter(function (g) {
          if (['x', 'y', 'grid'].indexOf(g) === -1 || seen[g]) return false;
          seen[g] = true;
          return true;
        }).slice(0, 3);
        if (JSON.stringify(guides) !== JSON.stringify(data.guides)) { data.guides = guides; changes.push('data.guides 已去重/去非法项'); }
      }
      if (_vizSpecIsObj(data.field)) {
        const f = data.field;
        ['x', 'y'].forEach(function (axis) {
          const a = f[axis];
          if (!_vizSpecIsObj(a)) return;
          let min = _vizSpecNum(a.min), max = _vizSpecNum(a.max), step = _vizSpecNum(a.step);
          if (min != null && max != null && min >= max) { a.min = max; a.max = min; changes.push('data.field.' + axis + ' 的 min/max 已交换'); }
          if (step != null && step <= 0) { a.step = _vizSpecNiceStep(a.min, a.max); changes.push('data.field.' + axis + '.step 非法，已改为 ' + a.step); }
        });
        let guard = 0;
        const count = function () {
          const nx = Math.floor((f.x.max - f.x.min) / f.x.step) + 1;
          const ny = Math.floor((f.y.max - f.y.min) / f.y.step) + 1;
          return nx * ny;
        };
        while (count() > VIZ_SPEC_MAX_FIELD_ARROWS && guard < 20) {
          f.x.step = _vizSpecRound(Math.max(f.x.step, Math.min(f.x.max - f.x.min, f.x.step * 1.15)), 6);
          f.y.step = _vizSpecRound(Math.max(f.y.step, Math.min(f.y.max - f.y.min, f.y.step * 1.15)), 6);
          guard++;
        }
        if (guard) changes.push('data.field 网格过密，step 已调大到 ≤' + VIZ_SPEC_MAX_FIELD_ARROWS + ' 支箭头');
      }
    }
  }

  // 机构模板的运动由内置几何模型算，data 通道没有意义；残留的 data 会误导模型以为能自绘。
  if (out.template === 'mechanism' && out.data != null) {
    delete out.data;
    changes.push('mechanism 由模板算运动，已忽略 data');
  }

  return { spec: out, changes: changes };
}

// ====== 第 3 步：一致性检查（渲染前交叉核对） ======
// 返回 errors（阻断，错误卡）与 warnings（不阻断，卡片底部“内容自检”）。
// 修复在 vizSpecCheck 里先跑一次；这里只判“修完后仍然明显矛盾”的单。
function vizSpecConsistency(spec) {
  const errors = [];
  const warnings = [];
  if (!_vizSpecIsObj(spec)) return { errors: ['内容单顶层必须是 JSON 对象'], warnings: warnings };
  const probe = _vizSpecProbeVars(spec);
  const params = Array.isArray(spec.parameters) ? spec.parameters : [];
  const paramIds = Object.create(null);
  params.forEach(function (p) { if (p && typeof p.id === 'string') paramIds[p.id] = p; });
  const derivedIds = Object.create(null);
  (Array.isArray(spec.derived) ? spec.derived : []).forEach(function (d) {
    if (d && typeof d.id === 'string') {
      if (derivedIds[d.id]) errors.push('derived.id 重复：' + d.id);
      derivedIds[d.id] = d;
    }
  });
  Object.keys(derivedIds).forEach(function (id) {
    if (paramIds[id]) errors.push('derived.id 与参数 id 重复：' + id);
  });

  const checkUnit = function (item, at, expected) {
    if (!item) return;
    const msg = _vizSpecUnitSyntaxError(item.unit);
    if (msg) { errors.push(at + ' 的' + msg); return; }
    if (expected != null && _vizSpecUnitMismatch(expected, item.unit)) {
      errors.push(at + ' 的单位与物理量不匹配（应为 “' + (expected || '无量纲') + '”，现在是 “' + (item.unit || '空') + '”）');
    }
  };

  params.forEach(function (p, i) {
    const at = 'parameters[' + i + ']' + (p && p.id ? '(' + p.id + ')' : '');
    if (!p) return;
    const expected = _vizSpecExpectedUnitForParameter(p, spec.template);
    if (expected != null) checkUnit(p, at, expected);
    else checkUnit(p, at, null);
    if (p.min != null && p.max != null && p.min >= p.max) errors.push(at + ' 的 min 必须小于 max');
    if (p.step != null && p.step <= 0) errors.push(at + ' 的 step 必须大于 0');
    if (p.value != null && p.min != null && p.max != null && (p.value < p.min - 1e-9 || p.value > p.max + 1e-9)) {
      errors.push(at + ' 的 value 超出 [min,max]');
    }
  });

  // 符号与参数同符号必须同单位（自动修复会把符号改成参数单位，这里兜底）。
  (Array.isArray(spec.symbols) ? spec.symbols : []).forEach(function (s, i) {
    if (!s) return;
    checkUnit(s, 'symbols[' + i + '](' + (s.tex || '') + ')', null);
    const key = _vizSpecTexKey(s.tex);
    /** @type {any} */ let match = null;
    params.forEach(function (item) { if (_vizSpecTexKey(item && item.id) === key) match = item; });
    if (match && _vizSpecUnitMismatch(match.unit, s.unit)) {
      errors.push('符号 ' + s.tex + ' 与参数 ' + match.id + ' 的单位不一致（' + (s.unit || '空') + ' vs ' + (match.unit || '空') + '）');
    }
  });

  ['derived', 'readouts'].forEach(function (name) {
    const list = Array.isArray(spec[name]) ? spec[name] : [];
    list.forEach(function (item, i) {
      if (!item) return;
      const expected = _vizSpecLabelKey(item.label) && VIZ_SPEC_LABEL_UNITS[_vizSpecLabelKey(item.label)] != null
        ? VIZ_SPEC_LABEL_UNITS[_vizSpecLabelKey(item.label)] : null;
      checkUnit(item, name + '[' + i + '](' + (item.label || '') + ')', expected);
      if (item.expr != null) {
        let value = NaN;
        try { value = _vizSpecEvalExpr(item.expr, probe); } catch (e) { value = NaN; }
        if (!isFinite(value)) {
          warnings.push(name + '[' + i + '](' + (item.label || '') + ') 在默认参数下算不出有限值，卡片会显示“—”；可把参数范围调开奇点');
        }
      }
      if (item.source === 'parameter' && item.expr != null) {
        const names = _vizSpecDerivedDeps(item.expr);
        if (!names.some(function (n) { return !!paramIds[n]; })) {
          warnings.push(name + '[' + i + '] 标了 source=parameter，但表达式没有直接引用任何参数');
        }
      }
    });
  });

  // 重复/冲突：修完后仍重复就报错（例如模型把两个不同量起了同一个标签）。
  const seenReadout = Object.create(null);
  (Array.isArray(spec.readouts) ? spec.readouts : []).forEach(function (r, i) {
    if (!r || !r.label) return;
    const key = String(r.label).trim();
    if (seenReadout[key]) errors.push('readouts 标签重复：' + key);
    seenReadout[key] = true;
    if (spec.template === 'oscillator' && VIZ_SPEC_OSC_BUILTIN_READOUTS.indexOf(_vizSpecLabelKey(key)) !== -1) {
      errors.push('readouts 重复了振动模板自带读数：' + key + '（模板已提供，不要在内容单里再填）');
    }
    if (spec.template === 'mechanism' && VIZ_SPEC_MECH_BUILTIN_READOUTS.indexOf(_vizSpecLabelKey(key)) !== -1) {
      errors.push('readouts 重复了机构模板自带读数：' + key + '（模板已提供，不要在内容单里再填）');
    }
    // 同名量在参数与读数里单位必须一致（例如参数“质量” kg，读数不能写成 g 而不换算）。
    const readoutKey = _vizSpecLabelKey(key);
    params.forEach(function (p) {
      const paramKey = p && p.label ? _vizSpecLabelKey(p.label) : '';
      if (!readoutKey || !paramKey || paramKey !== readoutKey) return;
      if (typeof p.unit === 'string' && typeof r.unit === 'string' &&
          p.unit !== '' && r.unit !== '' && _vizSpecUnitMismatch(p.unit, r.unit)) {
        errors.push('readouts[' + i + '](' + key + ') 与参数 ' + p.id + ' 的单位不一致');
      }
    });
  });

  const seenSymbol = Object.create(null);
  (Array.isArray(spec.symbols) ? spec.symbols : []).forEach(function (s) {
    if (!s) return;
    const key = _vizSpecTexKey(s.tex);
    if (seenSymbol[key]) errors.push('symbols.tex 重复：' + s.tex);
    seenSymbol[key] = true;
  });
  const seenTerm = Object.create(null);
  (Array.isArray(spec.terms) ? spec.terms : []).forEach(function (t) {
    if (!t || !t.term) return;
    const key = String(t.term).trim();
    if (seenTerm[key]) errors.push('terms 重复：' + key);
    seenTerm[key] = true;
  });

  (Array.isArray(spec.formula) ? spec.formula : []).forEach(function (f, i) {
    if (/\$/.test(String(f || ''))) errors.push('formula[' + i + '] 不要带 $ 定界符');
  });

  // 表达式在默认参数下是否至少有一个有限采样点（能挡住 sqrt 负数/除零曲线）。
  if (spec.template === 'line' && spec.data && Array.isArray(spec.data.series)) {
    spec.data.series.forEach(function (s, i) {
      if (!s) return;
      if (s.expr != null && _vizSpecIsObj(s.x)) {
        const x0 = _vizSpecNum(s.x.min), x1 = _vizSpecNum(s.x.max);
        if (x0 != null && x1 != null) {
          let finite = 0;
          for (let k = 0; k < 5; k++) {
            const xv = x0 + (x1 - x0) * k / 4;
            const local = {};
            Object.keys(probe).forEach(function (key) { local[key] = probe[key]; });
            local.x = xv;
            try { if (isFinite(_vizSpecEvalExpr(s.expr, local))) finite++; } catch (e) { /* 非有限 */ }
          }
          if (!finite) errors.push('data.series[' + i + '] 的表达式在 x 范围内没有任何有限值');
        }
        const anns = Array.isArray(spec.data.annotations) ? spec.data.annotations : [];
        anns.forEach(function (a, j) {
          if (!a) return;
          if (a.x < x0 - 1e-9 || a.x > x1 + 1e-9) {
            warnings.push('data.annotations[' + j + '] 的 x=' + a.x + ' 落在曲线横轴 [' + x0 + ',' + x1 + '] 之外，可能看不见');
          }
        });
      }
    });
  }

  if (spec.template === 'vector' && spec.data) {
    const vprobe = { x: 0.5, y: 0.5 };
    Object.keys(probe).forEach(function (k) { vprobe[k] = probe[k]; });
    (Array.isArray(spec.data.vectors) ? spec.data.vectors : []).forEach(function (v, i) {
      if (!v || !Array.isArray(v.to)) return;
      const finite = [0, 1].some(function (j) {
        if (_vizSpecIsNum(v.to[j])) return true;
        try { return isFinite(_vizSpecEvalExpr(v.to[j], vprobe)); } catch (e) { return false; }
      });
      if (!finite) errors.push('data.vectors[' + i + '] 的分量在默认参数下都不是有限数');
    });
    if (_vizSpecIsObj(spec.data.field) && Array.isArray(spec.data.field.expr)) {
      const f = spec.data.field;
      const cx = (Number(f.x.min) + Number(f.x.max)) / 2;
      const cy = (Number(f.y.min) + Number(f.y.max)) / 2;
      const local = {};
      Object.keys(vprobe).forEach(function (k) { local[k] = vprobe[k]; });
      local.x = cx; local.y = cy;
      const finite = f.expr.some(function (expr) {
        if (_vizSpecIsNum(expr)) return true;
        try { return isFinite(_vizSpecEvalExpr(expr, local)); } catch (e) { return false; }
      });
      if (!finite) errors.push('data.field 的表达式在网格中心没有任何有限值');
    }
  }

  return { errors: errors, warnings: warnings };
}

// 外部统一入口：先确定性修复一次，再严格校验 + 一致性检查。
// repaired 里的 spec 是修复后的单，调用方应使用它（message 内容单也写回修复版）。
function vizSpecCheck(spec, opts) {
  const repaired = vizSpecRepair(spec);
  const strict = vizSpecValidate(repaired.spec);
  if (!strict.ok) {
    return { ok: false, spec: repaired.spec, errors: strict.errors, warnings: [], changes: repaired.changes, template: strict.template || '' };
  }
  const consistency = vizSpecConsistency(repaired.spec);
  const warnings = consistency.warnings.slice();
  if (opts && opts.includeChanges) {
    repaired.changes.forEach(function (c) { warnings.push('已自动校正：' + c); });
  }
  return {
    ok: !consistency.errors.length,
    spec: repaired.spec,
    errors: consistency.errors,
    warnings: warnings,
    changes: repaired.changes,
    template: repaired.spec.template || ''
  };
}

function vizSpecEnabled() {
  try {
    // config.js 的键名是唯一事实源；本文件单独在冒烟沙箱里跑时退回同值字面量。
    const key = (typeof STORAGE_KEY_VIZ_SPEC === 'string')
      ? STORAGE_KEY_VIZ_SPEC
      : ((typeof VIZ_SPEC_STORAGE_KEY === 'string') ? VIZ_SPEC_STORAGE_KEY : 'phymathia_viz_spec');
    return localStorage.getItem(key) === '1';
  } catch (e) {
    return false;
  }
}

function setVizSpecEnabled(on) {
  try {
    const key = (typeof STORAGE_KEY_VIZ_SPEC === 'string')
      ? STORAGE_KEY_VIZ_SPEC
      : ((typeof VIZ_SPEC_STORAGE_KEY === 'string') ? VIZ_SPEC_STORAGE_KEY : 'phymathia_viz_spec');
    localStorage.setItem(key, on ? '1' : '0');
    return true;
  } catch (e) {
    return false;
  }
}

function _vizSpecIsObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function _vizSpecIsStr(v, max) {
  return typeof v === 'string' && !!v.trim() && v.length <= (max || 400);
}

function _vizSpecIsNum(v) {
  return typeof v === 'number' && isFinite(v);
}

function _vizSpecEsc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// 从回复里取第一段内容单。兼容三种写法：
//   1. <viz-spec>{...}</viz-spec>
//   2. <viz-spec>```json {...} ```</viz-spec>
//   3. 只给 ```viz-spec / ```json 围栏（模型漏了标签）
function vizSpecExtract(text) {
  const source = String(text || '');
  let raw = '';
  const tag = source.match(/<viz-spec(?:\s[^>]*)?>([\s\S]*?)<\/viz-spec>/i);
  if (tag) {
    raw = String(tag[1] || '');
  } else {
    const fence = source.match(/```(?:viz-spec|json)\s*\n([\s\S]*?)```/i);
    if (fence) raw = String(fence[1] || '');
  }
  if (!raw) return { ok: false, error: '没有找到 <viz-spec> 内容单', spec: null, raw: '' };
  raw = raw.trim().replace(/^```(?:json|viz-spec)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (raw.length > VIZ_SPEC_MAX_JSON) {
    return { ok: false, error: '内容单超过 ' + VIZ_SPEC_MAX_JSON + ' 字符', spec: null, raw: raw.slice(0, 400) };
  }
  let spec = null;
  try {
    spec = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: 'JSON 解析失败：' + ((e && e.message) || e), spec: null, raw: raw };
  }
  if (!_vizSpecIsObj(spec)) {
    return { ok: false, error: '内容单顶层必须是 JSON 对象', spec: null, raw: raw };
  }
  return { ok: true, error: '', spec: spec, raw: raw };
}

function vizSpecHas(text) {
  const ex = vizSpecExtract(text);
  if (!ex.ok) return false;
  // 必须过完整校验：只解析成功不算「有可视化」，否则坏内容单会挡住旧 HTML 兜底。
  // 第 3 步起先走一次确定性修复；能救回的常见笔误不触发旧 HTML 重生成。
  return vizSpecCheck(ex.spec).ok;
}

function _vizSpecProbeVars(spec) {
  const vars = { x: 0 };
  const list = (spec && spec.parameters) || [];
  if (Array.isArray(list)) {
    list.forEach(function (p) {
      if (p && typeof p.id === 'string') vars[p.id] = Number(p.value) || 0;
    });
  }
  const derived = (spec && spec.derived) || [];
  if (Array.isArray(derived)) {
    // 派生量按声明顺序真算一遍：readout/后续 derived 引用它时才能得到有限值，
    // 不能一律填 0（那会把 2*pi/omega 误判成 Infinity）。
    derived.forEach(function (d) {
      if (!d || typeof d.id !== 'string') return;
      if (d.expr) {
        try { vars[d.id] = _vizSpecEvalExpr(d.expr, vars); } catch (e) { vars[d.id] = 0; }
      } else {
        vars[d.id] = Number(d.value) || 0;
      }
      // 校验用的探针值只要求可解析：默认参数落在奇点上（如 1/gamma、γ=0）时
      // 给后续表达式一个有限占位，避免把“运行期显示 —”误判成坏单；
      // 奇点本身由一致性检查的提醒项负责。
      if (!isFinite(vars[d.id])) vars[d.id] = 1;
    });
  }
  return vars;
}

function _vizSpecCheckValueList(list, name, errors, probe) {
  if (list == null) return;
  if (!Array.isArray(list) || list.length > 12) {
    errors.push(name + ' 必须是最多 12 条的数组');
    return;
  }
  list.forEach(function (item, i) {
    const at = name + '[' + i + ']';
    if (!_vizSpecIsObj(item)) { errors.push(at + ' 必须是对象'); return; }
    if (!_vizSpecIsStr(item.label, 80)) errors.push(at + '.label 缺失或过长');
    if (item.unit != null && typeof item.unit !== 'string') errors.push(at + '.unit 必须是字符串');
    if (item.expr == null && !_vizSpecIsNum(item.value)) {
      errors.push(at + ' 需要 expr 或数值 value');
    }
    if (item.expr != null) {
      if (!_vizSpecIsStr(item.expr, 400)) errors.push(at + '.expr 必须是短字符串');
      else {
        // 与曲线共用同一张变量表试算：未知变量/函数在生成时就拦住，别等模板里显示「—」。
        try {
          _vizSpecEvalExpr(item.expr, probe || { x: 0 });
        } catch (e) {
          errors.push(at + '.expr 无法解析：' + ((e && e.message) || e));
        }
      }
    }
    if (item.value != null && !item.source) errors.push(at + ' 写死 value 必须标 source');
    if (item.source != null) {
      if (typeof item.source !== 'string') errors.push(at + '.source 必须是字符串');
      else if (VIZ_SPEC_SOURCES.indexOf(item.source) === -1) {
        errors.push(at + '.source 只能是 ' + VIZ_SPEC_SOURCES.join('/'));
      }
    }
    if (item.digits != null && (!(typeof item.digits === 'number') || item.digits < 0 || item.digits > 6 || Math.floor(item.digits) !== item.digits)) {
      errors.push(at + '.digits 必须是 0~6 的整数');
    }
  });
}

function _vizSpecCheckColor(v, at, errors) {
  if (v == null) return;
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(v))) {
    errors.push(at + ' 需为 #RGB / #RRGGBB');
  }
}

// 矢量分量/场表达式：数字直接放行，字符串走与曲线共用的白名单求值器。
function _vizSpecCheckExprValue(v, at, errors, probe) {
  if (_vizSpecIsNum(v)) return;
  if (!_vizSpecIsStr(v, 400)) {
    errors.push(at + ' 必须是数字或短表达式');
    return;
  }
  try {
    _vizSpecEvalExpr(v, probe);
  } catch (e) {
    errors.push(at + ' 表达式无法解析：' + ((e && e.message) || e));
  }
}

function _vizSpecCheckVecPair(pair, at, errors, probe) {
  if (!Array.isArray(pair) || pair.length !== 2) {
    errors.push(at + ' 必须是 [x,y] 数字或表达式对');
    return;
  }
  _vizSpecCheckExprValue(pair[0], at + '[0]', errors, probe);
  _vizSpecCheckExprValue(pair[1], at + '[1]', errors, probe);
}

function _vizSpecCheckVectorData(data, errors, probe) {
  if (!_vizSpecIsObj(data)) {
    errors.push('data 缺失（vector 需要 data.vectors）');
    return;
  }
  const vectors = data.vectors;
  if (!Array.isArray(vectors) || !vectors.length || vectors.length > VIZ_SPEC_MAX_VECTORS) {
    errors.push('data.vectors 需要 1~' + VIZ_SPEC_MAX_VECTORS + ' 条矢量');
  } else {
    vectors.forEach(function (v, i) {
      const at = 'data.vectors[' + i + ']';
      if (!_vizSpecIsObj(v)) { errors.push(at + ' 必须是对象'); return; }
      if (!_vizSpecIsStr(v.label, 80)) errors.push(at + '.label 缺失');
      if (v.from != null) _vizSpecCheckVecPair(v.from, at + '.from', errors, probe);
      if (v.to == null) errors.push(at + '.to 缺失');
      else _vizSpecCheckVecPair(v.to, at + '.to', errors, probe);
      _vizSpecCheckColor(v.color, at + '.color', errors);
      if (v.dashed != null && typeof v.dashed !== 'boolean') errors.push(at + '.dashed 必须是布尔值');
    });
  }
  if (data.guides != null) {
    if (!Array.isArray(data.guides) || data.guides.length > 3 ||
        data.guides.some(function (g) { return ['x', 'y', 'grid'].indexOf(g) === -1; })) {
      errors.push('data.guides 只能包含 x / y / grid，最多 3 项');
    } else if (new Set(data.guides).size !== data.guides.length) {
      errors.push('data.guides 不能重复');
    }
  }
  if (data.annotations != null) {
    if (!Array.isArray(data.annotations) || data.annotations.length > 16) {
      errors.push('data.annotations 必须是最多 16 条');
    } else {
      data.annotations.forEach(function (a, i) {
        const at = 'data.annotations[' + i + ']';
        if (!_vizSpecIsObj(a)) { errors.push(at + ' 必须是对象'); return; }
        _vizSpecCheckExprValue(a.x, at + '.x', errors, probe);
        _vizSpecCheckExprValue(a.y, at + '.y', errors, probe);
        if (!_vizSpecIsStr(a.text, 120)) errors.push(at + '.text 缺失或过长');
      });
    }
  }
  if (data.paths != null) {
    if (!Array.isArray(data.paths) || data.paths.length > 8) {
      errors.push('data.paths 必须是最多 8 条');
    } else {
      data.paths.forEach(function (p, i) {
        const at = 'data.paths[' + i + ']';
        if (!_vizSpecIsObj(p)) { errors.push(at + ' 必须是对象'); return; }
        if (p.label != null && !_vizSpecIsStr(p.label, 80)) errors.push(at + '.label 过长');
        if (!Array.isArray(p.points) || p.points.length < 2 || p.points.length > 500) {
          errors.push(at + '.points 需要 2~500 个点');
        } else {
          p.points.forEach(function (pt, j) {
            _vizSpecCheckVecPair(pt, at + '.points[' + j + ']', errors, probe);
          });
        }
        if (p.closed != null && typeof p.closed !== 'boolean') errors.push(at + '.closed 必须是布尔值');
        if (p.dashed != null && typeof p.dashed !== 'boolean') errors.push(at + '.dashed 必须是布尔值');
        _vizSpecCheckColor(p.color, at + '.color', errors);
      });
    }
  }
  if (data.field != null) {
    const f = data.field;
    if (!_vizSpecIsObj(f)) {
      errors.push('data.field 必须是对象');
    } else {
      let gridOk = true;
      ['x', 'y'].forEach(function (axis) {
        const a = f[axis];
        if (!_vizSpecIsObj(a) || !_vizSpecIsNum(a.min) || !_vizSpecIsNum(a.max) ||
            !_vizSpecIsNum(a.step) || a.min >= a.max || a.step <= 0) {
          errors.push('data.field.' + axis + ' 需要 min<max 与正 step');
          gridOk = false;
        }
      });
      if (!Array.isArray(f.expr) || f.expr.length !== 2) {
        errors.push('data.field.expr 需要 [Fx, Fy] 两条表达式');
      } else {
        f.expr.forEach(function (expr, i) {
          _vizSpecCheckExprValue(expr, 'data.field.expr[' + i + ']', errors, probe);
        });
      }
      if (f.scale != null && (!_vizSpecIsNum(f.scale) || f.scale <= 0)) {
        errors.push('data.field.scale 必须是正数');
      }
      _vizSpecCheckColor(f.color, 'data.field.color', errors);
      if (gridOk) {
        const nx = Math.floor((f.x.max - f.x.min) / f.x.step) + 1;
        const ny = Math.floor((f.y.max - f.y.min) / f.y.step) + 1;
        if (nx * ny > VIZ_SPEC_MAX_FIELD_ARROWS) {
          errors.push('data.field 网格箭头过多（' + (nx * ny) + ' > ' + VIZ_SPEC_MAX_FIELD_ARROWS + '），请调大 step');
        }
      }
    }
  }
}

function vizSpecValidate(spec) {
  const errors = [];
  if (!_vizSpecIsObj(spec)) return { ok: false, errors: ['内容单顶层必须是 JSON 对象'], template: '' };

  if (spec.schema_version !== VIZ_SPEC_SCHEMA_VERSION) {
    errors.push('schema_version 必须是 ' + VIZ_SPEC_SCHEMA_VERSION);
  }
  if (!_vizSpecIsStr(spec.template, 40)) {
    errors.push('template 缺失');
  } else if (!VIZ_SPEC_TEMPLATES[spec.template]) {
    errors.push('未实现的模板：' + spec.template);
  }
  if (spec.layout != null && VIZ_SPEC_LAYOUTS.indexOf(spec.layout) === -1) {
    errors.push('layout 只能是 ' + VIZ_SPEC_LAYOUTS.join(' / '));
  }
  if (!_vizSpecIsStr(spec.title, 120)) errors.push('title 缺失或超过 120 字');

  const fig = spec.figure;
  if (!_vizSpecIsObj(fig)) {
    errors.push('figure 缺失（图说四段必填）');
  } else {
    if (!_vizSpecIsStr(fig.what, 800)) errors.push('figure.what 缺失或过长');
    if (!Array.isArray(fig.how) || !fig.how.length || fig.how.length > 8 ||
        fig.how.some(function (x) { return !_vizSpecIsStr(x, 300); })) {
      errors.push('figure.how 必须是 1~8 条短句');
    }
    if (!_vizSpecIsStr(fig.formula_link, 800)) errors.push('figure.formula_link 缺失或过长');
    if (!_vizSpecIsStr(fig.quiz, 400)) errors.push('figure.quiz 缺失或过长');
  }

  if (spec.formula != null) {
    if (!Array.isArray(spec.formula) || spec.formula.length > 8 ||
        spec.formula.some(function (x) { return !_vizSpecIsStr(x, 500); })) {
      errors.push('formula 必须是最多 8 条 LaTeX 字符串');
    }
  }
  if (spec.symbols != null) {
    if (!Array.isArray(spec.symbols) || spec.symbols.length > 20) {
      errors.push('symbols 必须是最多 20 条');
    } else {
      spec.symbols.forEach(function (s, i) {
        if (!_vizSpecIsObj(s) || !_vizSpecIsStr(s.tex, 80) || !_vizSpecIsStr(s.name, 80)) {
          errors.push('symbols[' + i + '] 需要 tex 与 name');
        }
      });
    }
  }
  if (spec.terms != null) {
    if (!Array.isArray(spec.terms) || spec.terms.length > 20) {
      errors.push('terms 必须是最多 20 条');
    } else {
      spec.terms.forEach(function (t, i) {
        if (!_vizSpecIsObj(t) || !_vizSpecIsStr(t.term, 80) || !_vizSpecIsStr(t.def, 400)) {
          errors.push('terms[' + i + '] 需要 term 与 def');
        }
      });
    }
  }

  const probe = _vizSpecProbeVars(spec);
  const params = spec.parameters;
  if (params != null) {
    if (!Array.isArray(params) || params.length > 8) {
      errors.push('parameters 必须是最多 8 条');
    } else {
      const seen = {};
      params.forEach(function (p, i) {
        const at = 'parameters[' + i + ']';
        if (!_vizSpecIsObj(p)) { errors.push(at + ' 必须是对象'); return; }
        if (!_vizSpecIsStr(p.id, 40) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.id)) {
          errors.push(at + '.id 必须是英文字母/下划线开头的变量名');
        } else if (seen[p.id]) {
          errors.push(at + '.id 重复：' + p.id);
        } else {
          seen[p.id] = true;
        }
        if (!_vizSpecIsStr(p.label, 80)) errors.push(at + '.label 缺失');
        if (!_vizSpecIsNum(p.min) || !_vizSpecIsNum(p.max) || !_vizSpecIsNum(p.step) || !_vizSpecIsNum(p.value)) {
          errors.push(at + ' 需要数值 min/max/step/value');
        } else {
          if (p.min >= p.max) errors.push(at + ' 的 min 必须小于 max');
          if (p.step <= 0) errors.push(at + ' 的 step 必须大于 0');
          if (p.value < p.min - 1e-9 || p.value > p.max + 1e-9) errors.push(at + ' 的 value 超出范围');
        }
      });
    }
  }

  _vizSpecCheckValueList(spec.derived, 'derived', errors, probe);
  _vizSpecCheckValueList(spec.readouts, 'readouts', errors, probe);

  if (spec.template === 'line') {
    const data = spec.data;
    if (!_vizSpecIsObj(data)) {
      errors.push('data 缺失');
    } else {
      const series = data.series;
      if (!Array.isArray(series) || !series.length || series.length > VIZ_SPEC_MAX_SERIES) {
        errors.push('data.series 需要 1~' + VIZ_SPEC_MAX_SERIES + ' 条曲线');
      } else {
        series.forEach(function (s, i) {
          const at = 'data.series[' + i + ']';
          if (!_vizSpecIsObj(s)) { errors.push(at + ' 必须是对象'); return; }
          if (!_vizSpecIsStr(s.label, 80)) errors.push(at + '.label 缺失');
          _vizSpecCheckColor(s.color, at + '.color', errors);
          if (!_vizSpecIsObj(s.x)) {
            errors.push(at + '.x 缺失');
          } else {
            if (!_vizSpecIsNum(s.x.min) || !_vizSpecIsNum(s.x.max) || s.x.min >= s.x.max) {
              errors.push(at + '.x 的 min/max 无效');
            }
            if (s.x.samples != null && (!(typeof s.x.samples === 'number') || s.x.samples < 2 ||
                s.x.samples > VIZ_SPEC_MAX_POINTS || Math.floor(s.x.samples) !== s.x.samples)) {
              errors.push(at + '.x.samples 必须是 2~' + VIZ_SPEC_MAX_POINTS + ' 的整数');
            }
          }
          if (s.expr != null) {
            if (!_vizSpecIsStr(s.expr, 400)) {
              errors.push(at + '.expr 必须是短字符串');
            } else {
              try {
                _vizSpecEvalExpr(s.expr, probe);
              } catch (e) {
                errors.push(at + '.expr 无法解析：' + ((e && e.message) || e));
              }
            }
          } else if (Array.isArray(s.points)) {
            if (s.points.length < 2 || s.points.length > VIZ_SPEC_MAX_POINTS) {
              errors.push(at + '.points 需要 2~' + VIZ_SPEC_MAX_POINTS + ' 个点');
            } else {
              s.points.forEach(function (p, j) {
                if (!Array.isArray(p) || p.length < 2 || !_vizSpecIsNum(p[0]) || !_vizSpecIsNum(p[1])) {
                  errors.push(at + '.points[' + j + '] 必须是 [x,y] 数字对');
                }
              });
            }
          } else {
            errors.push(at + ' 需要 expr 或 points');
          }
        });
      }
      if (data.annotations != null) {
        if (!Array.isArray(data.annotations) || data.annotations.length > 12) {
          errors.push('data.annotations 必须是最多 12 条');
        } else {
          data.annotations.forEach(function (a, i) {
            if (!_vizSpecIsObj(a) || !_vizSpecIsNum(a.x) || !_vizSpecIsNum(a.y) || !_vizSpecIsStr(a.text, 120)) {
              errors.push('data.annotations[' + i + '] 需要数值 x/y 与 text');
            }
          });
        }
      }
    }
  } else if (spec.template === 'vector') {
    // 矢量/场表达式允许用 x、y（场图按网格点求值），与参数/派生量共用白名单求值器。
    const vprobe = { x: 0.5, y: 0.5 };
    Object.keys(probe).forEach(function (k) { vprobe[k] = probe[k]; });
    _vizSpecCheckVectorData(spec.data, errors, vprobe);
  } else if (spec.template === 'oscillator') {
    const model = spec.model;
    if (!_vizSpecIsObj(model)) {
      errors.push('model 缺失（oscillator 需要指定 spring 或 pendulum）');
    } else {
      const kind = model.kind;
      if (kind !== 'spring' && kind !== 'pendulum') {
        errors.push('model.kind 只能是 spring 或 pendulum');
      }
      if (model.duration != null && (!_vizSpecIsNum(model.duration) || model.duration < 2 || model.duration > 60)) {
        errors.push('model.duration 必须是 2~60 秒');
      }
      const allowed = VIZ_SPEC_OSC_PARAMS[kind];
      if (allowed && Array.isArray(params)) {
        params.forEach(function (p, i) {
          if (p && typeof p.id === 'string' && allowed.indexOf(p.id) === -1) {
            errors.push('parameters[' + i + '].id 不是 ' + kind + ' 模型支持的参数：' + p.id +
              '（可用：' + allowed.join(' / ') + '）');
          }
        });
      }
    }
  } else if (spec.template === 'mechanism') {
    const model = spec.model;
    if (!_vizSpecIsObj(model)) {
      errors.push('model 缺失（mechanism 需要指定 gears / slider-crank / four-bar）');
    } else {
      const kind = model.kind;
      if (!VIZ_SPEC_MECH_PARAMS[kind]) {
        errors.push('model.kind 只能是 gears / slider-crank / four-bar');
      }
      if (model.duration != null && (!_vizSpecIsNum(model.duration) || model.duration < 2 || model.duration > 60)) {
        errors.push('model.duration 必须是 2~60 秒');
      }
      const allowed = VIZ_SPEC_MECH_PARAMS[kind];
      if (allowed && Array.isArray(params)) {
        params.forEach(function (p, i) {
          if (p && typeof p.id === 'string' && allowed.indexOf(p.id) === -1) {
            errors.push('parameters[' + i + '].id 不是 ' + kind + ' 模型支持的参数：' + p.id +
              '（可用：' + allowed.join(' / ') + '）');
          }
        });
      }
      // 装配条件：曲柄滑块 l>r；四连杆最长杆必须小于其余三杆之和，否则画不出来。
      const pv = Object.create(null);
      params.forEach(function (p) { if (p && typeof p.id === 'string') pv[p.id] = Number(p.value); });
      if (kind === 'slider-crank' && isFinite(pv.r) && isFinite(pv.l) && pv.l <= pv.r) {
        errors.push('slider-crank 的连杆 l 必须大于曲柄 r（当前 l=' + pv.l + '，r=' + pv.r + '）');
      }
      if (kind === 'four-bar') {
        const lens = [pv.a, pv.b, pv.c, pv.d];
        if (lens.every(function (v) { return isFinite(v) && v > 0; })) {
          const sum = lens.reduce(function (s, v) { return s + v; }, 0);
          const longest = Math.max.apply(null, lens);
          if (longest >= sum - longest - 1e-9) {
            errors.push('four-bar 的最长杆必须小于其余三杆之和，否则四连杆无法装配');
          }
        }
      }
    }
  }

  return { ok: !errors.length, errors: errors, template: spec.template || '' };
}

// 合法的内容单折成唯一写法，供工作流节点落盘与重复生成判定复用。
function vizSpecNormalizeReply(content) {
  const ex = vizSpecExtract(content);
  if (!ex.ok) return '';
  const check = vizSpecCheck(ex.spec);
  if (!check.ok) return '';
  // 写回修复后的单：下一轮渲染、Φ 改内容单和一致性检查都以这份为准。
  return '<viz-spec>\n' + JSON.stringify(check.spec) + '\n</viz-spec>';
}

// 自动回落用：合法内容单原样保留，坏内容单整段删掉（随后由旧 HTML 通道补图）。
// 不能把坏 JSON 留在正文里——渲染侧会给它出一张错误卡，用户会同时看到错误卡和补好的图。
function vizSpecStripInvalid(content) {
  return String(content || '').replace(/<viz-spec(?:\s[^>]*)?>[\s\S]*?<\/viz-spec>/gi, function (block) {
    return vizSpecHas(block) ? block : '';
  });
}

// ====== 模板失败诊断（2026-12-13）======
// 为什么要有：内容单一坏，生成链会静默丢掉模型原始回复，再花一整页 HTML 的时间
// 回落旧版。这里把「原始回复＋抽取/校验错误＋模型/思考档＋回退结果」落 localStorage，
// 设置→交互可视化可一键复制/下载；同时 POST /api/log 落服务端日志
// （logs/server-<端口>.log 搜 viz-spec-fail），开发侧不用等用户手工导出。
// 诊断自身全程 try/catch：记录失败绝不许影响生成。
function _vizSpecErrorKey() {
  return (typeof STORAGE_KEY_VIZ_SPEC_ERRORS === 'string')
    ? STORAGE_KEY_VIZ_SPEC_ERRORS
    : VIZ_SPEC_ERROR_STORAGE_KEY;
}

function _vizSpecClip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + '\n…（已截断，共 ' + s.length + ' 字符）' : s;
}

function _vizSpecErrorListRaw() {
  try {
    const raw = localStorage.getItem(_vizSpecErrorKey());
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(function (r) { return r && typeof r === 'object'; }) : [];
  } catch (e) { return []; }
}

function vizSpecListErrors() {
  return _vizSpecErrorListRaw().slice(0, VIZ_SPEC_ERROR_MAX);
}

function vizSpecClearErrors() {
  try { localStorage.removeItem(_vizSpecErrorKey()); } catch (e) { /* 禁用 localStorage 时无事可做 */ }
  return true;
}

function _vizSpecSafeModel(model) {
  if (!model) return null;
  try {
    return {
      id: String(model.id || ''),
      provider: String(model.provider || ''),
      model: String(model.model || ''),
      label: String(model.label || ''),
    };
  } catch (e) { return null; }
}

function vizSpecDiagnoseReply(text) {
  const source = String(text || '');
  const ex = vizSpecExtract(source);
  if (!ex.ok) {
    return {
      ok: false, stage: 'extract', error: ex.error || '没有找到内容单',
      errors: [ex.error || '没有找到内容单'], warnings: [], changes: [],
      template: '', spec: null, raw: ex.raw || '',
    };
  }
  let check;
  try {
    check = vizSpecCheck(ex.spec);
  } catch (e) {
    const msg = '校验函数异常：' + ((e && e.message) || e);
    return {
      ok: false, stage: 'check', error: msg, errors: [msg],
      warnings: [], changes: [], template: '', spec: ex.spec, raw: ex.raw || '',
    };
  }
  if (!check.ok) {
    return {
      ok: false, stage: 'check', error: (check.errors && check.errors[0]) || '内容单校验失败',
      errors: check.errors || [], warnings: check.warnings || [], changes: check.changes || [],
      template: check.template || '', spec: check.spec || ex.spec, raw: ex.raw || '',
    };
  }
  return {
    ok: true, stage: 'ok', error: '', errors: [], warnings: check.warnings || [],
    changes: check.changes || [], template: check.template || '', spec: check.spec || ex.spec,
    raw: ex.raw || '',
  };
}

function _vizSpecStageOf(text, diag) {
  if (diag && diag.stage && diag.stage !== 'extract') return diag.stage;
  const s = String(text || '');
  if (/不适合模板|不适合.*模板/.test(s)) return 'declined';
  if (/<html[\s>]|<!doctype/i.test(s)) return 'html-bypass';
  return 'extract';
}

function _vizSpecErrorRecord(text, meta, diag) {
  const d = diag || vizSpecDiagnoseReply(text);
  const source = String(text || '');
  const m = meta || {};
  const model = _vizSpecSafeModel(m.model);
  return {
    id: 'vzerr-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    ts: Date.now(),
    stage: _vizSpecStageOf(source, d),
    path: String(m.path || ''),
    nodeId: String(m.nodeId || ''),
    nodeLabel: String(m.nodeLabel || ''),
    moduleKey: String(m.moduleKey || ''),
    sessionId: String(m.sessionId || ''),
    genTaskId: String(m.genTaskId || ''),
    background: !!m.background,
    switchOn: !!m.switchOn,
    role: String(m.role || ''),
    model: model ? [model.provider, model.model].filter(Boolean).join('/') : '',
    modelId: model ? model.id : '',
    modelLabel: model ? model.label : '',
    thinking: m.thinking === undefined || m.thinking === null ? '' : String(m.thinking),
    error: String(d.error || ''),
    errors: (d.errors || []).slice(0, 10).map(function (x) { return _vizSpecClip(x, 300); }),
    warnings: (d.warnings || []).slice(0, 10).map(function (x) { return _vizSpecClip(x, 300); }),
    changes: (d.changes || []).slice(0, 10).map(function (x) { return _vizSpecClip(x, 300); }),
    template: String(d.template || ''),
    spec: _vizSpecClip(d.spec ? JSON.stringify(d.spec) : (d.raw || ''), 6000),
    raw: _vizSpecClip(source, 12000),
    contentLen: source.length,
    hasSpec: /<viz-spec/i.test(source),
    hasHtml: /<html[\s>]|<!doctype/i.test(source),
    preview: source.replace(/\s+/g, ' ').slice(0, 200),
    fallback: null,
  };
}

function _vizSpecReportToServer(rec, kind, msg) {
  try {
    if (typeof fetch !== 'function') return;
    const body = {
      kind: kind || 'viz-spec-fail',
      msg: String(msg || ([rec.stage, rec.template ? 'template=' + rec.template : '', rec.error || ''].filter(Boolean).join(' | '))).slice(0, 480),
      src: ['node=' + (rec.nodeId || ''), 'model=' + (rec.model || ''), 'role=' + (rec.role || ''), 'path=' + (rec.path || ''), 'bg=' + (rec.background ? '1' : '0')].join(' ').slice(0, 190),
      stack: _vizSpecClip(rec.raw || '', 1800),
    };
    const p = fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify(body),
    });
    if (p && typeof p.catch === 'function') p.catch(function () { /* 上报失败不影响生成 */ });
  } catch (e) { /* 诊断上报绝不许再抛 */ }
}

function vizSpecRecordFailure(text, meta, opts) {
  let diag = meta && meta.diag ? meta.diag : null;
  if (!diag) diag = vizSpecDiagnoseReply(text);
  if (diag.ok) return '';
  const rec = _vizSpecErrorRecord(text, meta, diag);
  try {
    const list = _vizSpecErrorListRaw();
    const last = list[0];
    if (last && last.nodeId === rec.nodeId && last.stage === rec.stage
        && last.error === rec.error && Math.abs((last.ts || 0) - rec.ts) < 5000) {
      return last.id;
    }
    list.unshift(rec);
    if (list.length > VIZ_SPEC_ERROR_MAX) list.length = VIZ_SPEC_ERROR_MAX;
    localStorage.setItem(_vizSpecErrorKey(), JSON.stringify(list));
  } catch (e) { /* localStorage 满/禁用：只打控制台 */ }
  try { console.warn('[viz-spec] 模板失败已记录', rec.stage, rec.error, rec); } catch (e) {}
  if (!(opts && opts.report === false)) _vizSpecReportToServer(rec, 'viz-spec-fail');
  return rec.id;
}

function vizSpecUpdateRecord(id, patch, opts) {
  if (!id || !patch) return false;
  let merged = null;
  try {
    const list = _vizSpecErrorListRaw();
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return false;
    merged = Object.assign({}, list[idx], patch);
    list[idx] = merged;
    localStorage.setItem(_vizSpecErrorKey(), JSON.stringify(list.slice(0, VIZ_SPEC_ERROR_MAX)));
  } catch (e) { return false; }
  if (patch.fallback && !(opts && opts.report === false)) {
    const fb = patch.fallback;
    _vizSpecReportToServer(merged, 'viz-spec-fallback',
      'fallback attempted=' + (fb.attempted ? '1' : '0') + ' ok=' + (fb.ok ? '1' : '0')
      + ' directHtml=' + (fb.directHtml ? '1' : '0') + ' durationMs=' + (fb.durationMs || 0)
      + ' htmlChars=' + (fb.htmlChars || 0) + ' attempts=' + (fb.attempts || 0)
      + (fb.error ? ' error=' + String(fb.error).slice(0, 160) : ''));
  }
  return true;
}

function _vizSpecErrorTime(ts) {
  try { return new Date(ts || 0).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return String(ts || ''); }
}

function _vizSpecStageLabel(stage) {
  const map = {
    extract: '没找到/解析不了内容单',
    check: '内容单校验失败',
    declined: '模型判断不适合模板',
    'html-bypass': '模型直接写了完整网页',
    ok: '通过',
  };
  return map[stage] || stage || '未知';
}

function vizSpecErrorReportText(records) {
  const list = Array.isArray(records) ? records : vizSpecListErrors();
  if (!list.length) return '';
  const parts = ['PhyMathia 交互可视化模板失败诊断（' + list.length + ' 条）'];
  list.forEach(function (r, i) {
    parts.push('');
    parts.push('--- 第 ' + (i + 1) + ' 条 ---');
    parts.push('时间: ' + _vizSpecErrorTime(r.ts));
    parts.push('阶段: ' + _vizSpecStageLabel(r.stage));
    if (r.path) parts.push('路径: ' + r.path);
    if (r.nodeId) parts.push('节点: ' + r.nodeId + (r.nodeLabel ? '（' + r.nodeLabel + '）' : ''));
    if (r.sessionId) parts.push('会话: ' + r.sessionId);
    if (r.genTaskId) parts.push('生成任务: ' + r.genTaskId);
    if (r.model) parts.push('模型: ' + r.model + (r.role ? '（' + r.role + ' 槽）' : '') + (r.thinking !== '' ? '，思考档=' + r.thinking : ''));
    parts.push('开关: ' + (r.switchOn ? '开' : '关') + '，后台: ' + (r.background ? '是' : '否'));
    if (r.error) parts.push('错误: ' + r.error);
    if (r.errors && r.errors.length > 1) parts.push('全部校验错误:\n- ' + r.errors.join('\n- '));
    if (r.changes && r.changes.length) parts.push('自动校正:\n- ' + r.changes.join('\n- '));
    if (r.fallback) {
      const fb = r.fallback;
      parts.push('回退: ' + (fb.attempted ? '已重试完整网页' : '未重试') + '；' + (fb.ok ? '成功' : '失败')
        + (fb.directHtml ? '（模型直接给了完整网页）' : '')
        + '；耗时 ' + (fb.durationMs || 0) + 'ms；HTML ' + (fb.htmlChars || 0) + ' 字符'
        + (fb.error ? '；错误: ' + fb.error : ''));
    }
    if (r.spec) parts.push('内容单/抽取结果（截断）:\n' + r.spec);
    if (r.raw) parts.push('模型原始回复（截断）:\n' + r.raw);
  });
  return parts.join('\n');
}

