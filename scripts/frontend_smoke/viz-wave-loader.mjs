// HTML 生成等待态：RGB 点阵流体波浪（viz-wave-loader.js，2026-12-25）契约。
// 全部纯同步：不碰共享 window/fetch/document 桩位，参数与卡片模板直接读沙箱导出。
import vm from 'node:vm';
import { readCss, check, sandbox, fs, bundleChunk } from './_runner.mjs';

const readSrc = (p) => fs.readFileSync(p, 'utf8');

export function run() {
  check('HTML 生成等待波浪：构建注册在 render-viz 之前、参数为幅度 1.8 / 暗部上限 36%', () => {
    bundleChunk(['viz-wave-loader.js']);
    const build = readSrc('scripts/build/build_frontend.mjs');
    const entriesBlock = build.match(/const entries = \[([\s\S]*?)\n\];/);
    if (!entriesBlock) throw new Error('解析不到 build_frontend entries');
    const names = [...entriesBlock[1].matchAll(/^\s*'([^']+\.js)'/gm)].map((m) => m[1]);
    const waveIdx = names.indexOf('viz-wave-loader.js');
    const renderVizIdx = names.indexOf('render-viz.js');
    const cardsIdx = names.indexOf('graph-render-cards.js');
    if (waveIdx < 0 || renderVizIdx < 0 || waveIdx > renderVizIdx || waveIdx > cardsIdx) {
      throw new Error(`viz-wave-loader 注册顺序不对：wave=${waveIdx} render-viz=${renderVizIdx} cards=${cardsIdx}`);
    }
    const params = JSON.parse(vm.runInContext('JSON.stringify(VIZ_WAVE_PARAMS)', sandbox));
    if (params.amp !== 1.8 || params.maxDark !== 0.36) {
      throw new Error('波浪参数偏离用户拍板（1.8 / 0.36）：' + JSON.stringify(params));
    }
    const src = readSrc('src/static/js/viz-wave-loader.js');
    if (!src.includes('u.amp, VIZ_WAVE_PARAMS.amp') || !src.includes('u.maxDark, VIZ_WAVE_PARAMS.maxDark')) {
      throw new Error('WebGL uniform 未绑定 VIZ_WAVE_PARAMS 参数');
    }
    return true;
  });

  check('HTML 生成等待波浪：目标与忙态判定只覆盖 HTML 载体且非折叠', () => {
    const need = (n) => sandbox.vizHtmlWaveNeeded(n);
    if (!need({ id: 'w1', kind: 'module', moduleKey: 'viz', messageIndex: -1, busy: true })) {
      throw new Error('工作流 viz 模块 busy 未触发波浪');
    }
    if (!need({ id: 'w2', kind: 'module', messageIndex: -1, recipe: { content_kind: 'html_iframe' }, status: 'running' })) {
      throw new Error('html_iframe 配方 running 未触发波浪');
    }
    if (need({ id: 'w3', kind: 'module', moduleKey: 'viz', busy: true, minimized: true })) {
      throw new Error('折叠节点不应渲染波浪画布');
    }
    if (need({ id: 'w4', kind: 'module', moduleKey: 'physics', busy: true })) {
      throw new Error('物理模块 busy 不应触发 HTML 波浪');
    }
    if (need({ id: 'w5', kind: 'module', moduleKey: 'viz', busy: false, status: 'done' })) {
      throw new Error('非忙态不应保留波浪');
    }

    // 消息派生 viz 卡走 _generatingVizNodes 集合而非 node.busy
    const msgNode = { id: '__viz_wave_smoke_msg__', kind: 'module', moduleKey: 'viz', messageIndex: 0, busy: false };
    if (need(msgNode)) throw new Error('未开工的消息派生 viz 卡误报忙态');
    vm.runInContext(`_generatingVizNodes.add('${msgNode.id}')`, sandbox);
    try {
      if (!need(msgNode)) throw new Error('加入 _generatingVizNodes 后未识别为忙态');
    } finally {
      vm.runInContext(`_generatingVizNodes.delete('${msgNode.id}')`, sandbox);
    }
    if (need(msgNode)) throw new Error('移出 _generatingVizNodes 后波浪未收掉');
    return true;
  });

  check('HTML 生成等待波浪：卡片模板与正文渲染接线', () => {
    const card = sandbox.vizHtmlWaveCardHtml({ kind: 'module', moduleKey: 'viz' });
    if (!card.includes('class="viz-wave-loading"') || !card.includes('class="viz-wave-canvas"')) {
      throw new Error('卡片模板缺容器或 canvas');
    }
    if (!card.includes('正在生成交互可视化')) throw new Error('官方 viz 标题不对');
    const recipeCard = sandbox.vizHtmlWaveCardHtml({ kind: 'module', recipe: { content_kind: 'html_iframe' } });
    if (!recipeCard.includes('正在生成交互网页')) throw new Error('html_iframe 配方标题不对');

    const rendered = sandbox._renderCustomNodeContentHtml({
      id: 'w-html', kind: 'module', moduleKey: 'viz', messageIndex: -1, busy: true, content: '',
    });
    if (!rendered.includes('viz-wave-loading')) throw new Error('_renderCustomNodeContentHtml 忙时未返回波浪卡片');

    const cardsSrc = readJsGroup('graph-render.js');
    if (!cardsSrc.includes('typeof vizHtmlWaveNeeded === \'function\'') || !cardsSrc.includes('vizHtmlWaveNeeded(node)')) {
      throw new Error('graph-render 系未接入带 typeof 守卫的波浪判定');
    }
    const sigSrc = readJsGroup('graph-render.js');
    if (!sigSrc.includes('_graphNodeHtmlSig') || !sigSrc.includes('vizHtmlWaveNeeded(node)) ? 1 : 0')) {
      throw new Error('_graphNodeHtmlSig 未纳入波浪忙态，增量补丁可能漏刷新');
    }

    const css = readCss('src/static/css/styles-panels/onboarding-canvas.css');
    const cssBlockIdx = css.indexOf('.viz-wave-loading {');
    if (cssBlockIdx < 0) throw new Error('onboarding-canvas.css 缺 .viz-wave-loading 规则');
    const waveCss = css.slice(cssBlockIdx, css.indexOf('/* 全屏覆盖层 */', cssBlockIdx));
    if (waveCss.includes('backdrop-filter') || waveCss.includes('!important')) {
      throw new Error('波浪 CSS 不应引入 backdrop-filter 或 !important');
    }
    return true;
  });
}

function readJsGroup(base) {
  const files = base === 'graph-render.js'
    ? ['graph-render-nodes.js', 'graph-render-cards.js', 'graph-render.js']
    : [base];
  return files.map((f) => readSrc('src/static/js/' + f)).join('\n');
}
