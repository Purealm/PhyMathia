// 讲解方式两轴（T613，2026-12-08）：知识门槛管「能用什么工具」，回应风格管「怎么讲」
// T66 拆分约定：本文件只追加本域用例，改共享 localStorage 键且会 await 的用例须放 serial-*.mjs。
// 本文件全部同步、只读源码，不 await、不写共享键。
import { check, fs, readJs } from './_runner.mjs';

export function run() {
// 三份手工同步的手工面靠这两条盯：前端常量必须与后端同措辞（全等，不是"包含"），
// 发送链必须走同一个拼装函数（各处自己拼字符串就会悄悄分叉）。

check('讲解方式：前端常量为后端单源生成产物（generated-pedagogy.js 与 config.py 一致且 config.js 无手抄）', () => {
  const py = fs.readFileSync('src/server/config.py', 'utf8');
  const gen = fs.readFileSync('src/static/js/generated-pedagogy.js', 'utf8');
  const cfg = fs.readFileSync('src/static/js/config.js', 'utf8');
  if (cfg.includes('const LEVEL_PROMPTS =') || cfg.includes('const STYLE_PROMPTS =')) {
    throw new Error('config.js 仍保留手抄 LEVEL_PROMPTS/STYLE_PROMPTS（应单源生成）');
  }
  const parseGenConst = (name) => {
    const line = gen.split('\n').find(l => l.startsWith('const ' + name + ' = '));
    if (!line) throw new Error('generated-pedagogy.js 缺少 ' + name);
    return JSON.parse(line.slice(('const ' + name + ' = ').length, -1));
  };
  const gLevels = parseGenConst('LEVEL_PROMPTS');
  const gStyles = parseGenConst('STYLE_PROMPTS');
  for (const [name, gObj] of [['LEVEL_PROMPTS', gLevels], ['STYLE_PROMPTS', gStyles]]) {
    const start = py.indexOf(name + ' = {');
    if (start < 0) throw new Error('server/config.py 缺少 ' + name);
    const seg = py.slice(start, py.indexOf('\n}', start)) + '\n';
    const bucket = {};
    for (const m of seg.matchAll(/"([a-z]+)": \(([\s\S]*?)\),\n/g)) {
      bucket[m[1]] = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(x => x[1]).join('');
    }
    const keys = Object.keys(bucket);
    if (keys.length < 3) throw new Error('config.py 的 ' + name + ' 解析失败');
    for (const k of keys) {
      if (gObj[k] !== bucket[k]) throw new Error('生成常量与后端不一致：' + name + '.' + k);
    }
  }
  const buildSrc = fs.readFileSync('scripts/build/build_frontend.mjs', 'utf8');
  const iGen = buildSrc.indexOf("'generated-pedagogy.js'");
  const iCfg = buildSrc.indexOf("'config.js'");
  if (iGen < 0 || iCfg < 0 || iGen > iCfg) throw new Error('build_frontend.mjs 未把 generated-pedagogy.js 排在 config.js 之前');
  return true;
});

check('讲解方式：所有发送点都走 getPedagogySuffix，没有各自拼档位字符串', () => {
  const files = [
    'src/static/js/graph-interact.js',
    'src/static/js/chat-features.js',
  ];
  for (const f of files) {
    const src = readJs(f);
    if (!src.includes('getPedagogySuffix(')) throw new Error(f + ' 未接入 getPedagogySuffix');
    // 旧口径：把档位文本塞进 system 或写死「难度要求：」
    for (const banned of ["role: 'system', content: getLevelPrompt()", "role: 'system', content: getLevelOnlyPrompt()"]) {
      if (src.includes(banned)) throw new Error(f + ' 仍把档位文本放进 system：' + banned);
    }
  }
  // 只有门槛这一轴该进产题/摘要链路（风格会变成少出题、摘要变短）
  const quiz = fs.readFileSync('src/static/js/quiz-ai.js', 'utf8');
  if (!quiz.includes('getLevelOnlyPrompt()')) throw new Error('quiz-ai 应只用门槛一轴');
  if (quiz.includes('.replace(/\\{\\{LEVEL_PROMPT\\}\\}/g, getLevelPrompt())')) {
    throw new Error('quiz-ai 的出题/审题误接了风格（会按「简洁」少出题）');
  }
  return true;
});

check('讲解方式：面板四档风格 + 自定义输入框 + 三档门槛都在页面上', () => {
  const html = fs.readFileSync('src/static/index.html', 'utf8');
  const panel = html.slice(html.indexOf('id="levelPanel"'), html.indexOf('id="themePanel"'));
  for (const token of [
    'data-level="middle"', 'data-level="university"', 'data-level="research"',
    'data-style="default"', 'data-style="intuitive"', 'data-style="concise"', 'data-style="rigorous"',
    'id="customStyleInput"', 'maxlength="500"',
  ]) {
    if (!panel.includes(token)) throw new Error('讲解方式面板缺 ' + token);
  }
  // 风格钮必须是 button：input 旁边误用 div 会被外点关闭监听当面板内点击漏判
  if (!/class="style-chip[^"]*" data-style="concise"/.test(panel)) {
    throw new Error('风格钮缺 style-chip 载体（样式与选中态都挂它）');
  }
  if (!panel.includes('onclick="event.stopPropagation(); setStyle(')) {
    throw new Error('点风格必须 stopPropagation——否则外点关闭监听会把面板关掉');
  }
  return true;
});

check('讲解方式：查看器固定默认档（只读产物不读 localStorage）', () => {
  const shims = fs.readFileSync('src/static/js/viewer-shims.js', 'utf8');
  for (const token of ["window.currentStyle = 'default';", "window.currentCustomStyle = '';"]) {
    if (!shims.includes(token)) throw new Error('viewer-shims 缺 ' + token);
  }
  // viewer 子集不载 harness/settings，但 config.js 在——常量必须齐（否则退出预设时键未定义）
  const cfg = fs.readFileSync('src/static/js/config.js', 'utf8');
  const gen = fs.readFileSync('src/static/js/generated-pedagogy.js', 'utf8');
  for (const token of ['const STYLE_PROMPTS =', 'const CUSTOM_STYLE_MAX_LEN = 500', 'AUTO-GENERATED']) {
    if (gen.indexOf(token) < 0) throw new Error('generated-pedagogy.js 缺 ' + token);
  }
  for (const token of ['function getPedagogySuffix(']) {
    if (!cfg.includes(token)) throw new Error('config.js 缺 ' + token);
  }
  return true;
});

check('讲解方式：顶栏风格芯片的选中态走 .style-chip 选择器', () => {
  const ui = fs.readFileSync('src/static/js/ui.js', 'utf8');
  const start = ui.indexOf('function updateStyleUI()');
  const end = ui.indexOf('function setLevel(', start);
  if (start < 0 || end < 0) throw new Error('ui.js 找不到 updateStyleUI/setLevel');
  const fn = ui.slice(start, end);
  // 风格钮是 .style-chip（门槛三档才是 .level-option）：选择器写错时芯片
  // 永远停在 index.html 硬编码的「默认」高亮，设置页却按 localStorage 显示已切换。
  if (!fn.includes('.style-chip[data-style]')) {
    throw new Error('updateStyleUI 未选 .style-chip[data-style]：顶栏风格高亮不跟随选择');
  }
  return true;
});

check('讲解方式：prompt 格式发送点都带 style + custom_style', () => {
  // 服务端 build_pedagogy_suffix 只认 payload 的 level/style/custom_style，
  // 少传任何一段都会静默回落默认档（2026-12-09 实测：风格切了但回答不变）。
  const models = readJs('src/static/js/models.js');
  const start = models.indexOf('async function proxyChat(');
  const end = models.indexOf('\nloadUserModels();', start);
  if (start < 0 || end < 0) throw new Error('models.js 找不到 proxyChat');
  const proxy = models.slice(start, end);
  for (const field of ['style:', 'custom_style:']) {
    if (!proxy.includes(field)) throw new Error('proxyChat 未带 ' + field + '——风格/自定义偏好到不了服务端');
  }
  // 模块生成（graph-workflow-generate）与配方工坊试跑（graph-workshop）
  // 是 proxyChatWithModel 的 prompt 直发点，不经过 proxyChat，各查一次。
  for (const f of ['src/static/js/graph-workflow-generate.js', 'src/static/js/graph-workshop.js']) {
    const src = fs.readFileSync(f, 'utf8');
    for (const field of ['style:', 'custom_style:']) {
      if (!src.includes(field)) throw new Error(f + ' 的 prompt 直发缺 ' + field);
    }
  }
  return true;
});
}
