// @ts-check
// ====== 可视化卡片 (iframe sandbox) ======
const _vizStore = {};        // vizId -> htmlContent（含桥接脚本），供全屏/复制/新窗口使用
const _vizSlotKeys = {};     // 渲染上下文+代码块序号 -> vizId：流式期间同一消息反复重渲染时复用同一 id
const _vizContentIndex = {}; // 内容 hash -> vizId：跨渲染去重（切回会话重放历史时不重复占用内存）
const _vizHashOfId = {};     // vizId -> 当前内容 hash：覆盖更新时同步修正 _vizContentIndex
const _vizLastUsed = {};     // vizId -> 最近使用时间戳，LRU 清理依据
// vizId -> { timestamp, moduleKey, convKey }：这张卡是哪条助手消息渲染出来的。
// Φ 可视化助手要按 vizId 反查原文（答疑上下文 / 后续改图写回）；同一条消息在
// 画布与节点全屏各渲染一次时这三项相同，覆盖写无害。
// _vizConvKey[vizId] 记「首个」convKey（= _vizCardForContent 的 slotKey，跨刷新
// 稳定）：同内容去重共用同一 vizId 时沿用它，不让后来的槽位覆盖（2026-12-16）。
const _vizOwner = {};
const _vizConvKey = {};
let _vizSeq = 0;
const VIZ_STORE_MAX_ENTRIES = 60;    // 常驻上限（页面同时可见的卡片远少于此）
const VIZ_PRUNE_MIN_AGE_MS = 60000;  // 保护期：刚生成、innerHTML 尚未挂到 DOM 的条目不会被误删

// ====== 可视化新窗口：单实例复用（2026-12-14） ======
// 同一来源只留一个 /viz-preview.html 标签页：已有预览页就「跳过去」而不是再开一个。
// ① 本次会话里开过、窗口引用还在 → postMessage 换内容 + focus，不重载；
// ② 主页面刷新过（引用丢了）→ 按窗口名复用已存在的标签页，内容经 localStorage
//    一次性令牌交接（sessionStorage 只在新建标签页那一刻被复制，之后主应用的
//    写入不会同步过去，复用重载只能靠令牌）。
// 只看主应用：查看器（.app-container 缺席）storage 是内存门面，交不出内容，仍走 _blank。
const VIZ_PREVIEW_WINDOW_NAME = 'phymathia_viz_preview';
const VIZ_PREVIEW_PAYLOAD_PREFIX = 'phymathia_viz_preview_payload_';
let _vizPreviewWin = null;
let _vizPreviewPayloadSeq = 0;

function _vizHash(s) {
  // 双 32 位哈希拼成 64 位：单个 32 位在数百条目下碰撞概率不可忽略，
  // 复用到错误 id 会把旧内容渲染进新卡片
  let h1 = 5381, h2 = 52711;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = ((h1 << 5) + h1 + c) >>> 0;
    h2 = ((h2 << 5) + h2 + c) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

// 清理 _vizStore：删除「已不在 DOM 且超过保护期」的条目；超过上限时按最久未用强制淘汰不在 DOM 的条目
function pruneVizStore() {
  const now = Date.now();
  const ids = Object.keys(_vizStore);
  const notInDom = id => !document.getElementById(id);
  const byAge = (a, b) => (_vizLastUsed[a] || 0) - (_vizLastUsed[b] || 0);
  const doomed = new Set(ids.filter(id => notInDom(id) && now - (_vizLastUsed[id] || 0) > VIZ_PRUNE_MIN_AGE_MS));
  const overflow = ids.length - VIZ_STORE_MAX_ENTRIES;
  if (overflow > 0) {
    for (const id of ids.filter(id => !doomed.has(id) && notInDom(id)).sort(byAge)) {
      doomed.add(id);
      if (doomed.size >= overflow) break;
    }
  }
  if (!doomed.size) return;
  for (const id of doomed) {
    delete _vizStore[id];
    delete _vizLastUsed[id];
    const h = _vizHashOfId[id];
    if (h && _vizContentIndex[h] === id) delete _vizContentIndex[h];
    delete _vizHashOfId[id];
    delete _vizOwner[id];
    delete _vizConvKey[id];
    // 内容单登记与 _vizStore 同寿：不留一张已淘汰卡的旧 spec/meta。
    if (typeof _vizSpecCardMeta === 'object' && _vizSpecCardMeta) delete _vizSpecCardMeta[id];
  }
  for (const k in _vizSlotKeys) if (doomed.has(_vizSlotKeys[k])) delete _vizSlotKeys[k];
}

function _escapeAttr(str) {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function _decodeHTMLEntities(str) {
  const ta = document.createElement('textarea');
  ta.innerHTML = str;
  return ta.value;
}

function _sanitizeMarkdownHtml(html) {
  const protectPlaceholders = (marker, attr) => {
    const re = new RegExp(`<!--${marker}_(\\d+)-->`, 'g');
    html = html.replace(re, `<span data-phymathia-${attr}="$1"></span>`);
  };
  protectPlaceholders('MATH_PLACEHOLDER', 'math');
  protectPlaceholders('MERMAID_PLACEHOLDER', 'mermaid');
  // 内容单占位（2026-12-13）：注释在 DOMPurify 里会被剥掉，先换成可保留的空 span。
  protectPlaceholders('VIZ_SPEC_PLACEHOLDER', 'vizspec');

  const _domPurify = /** @type {any} */ (window).DOMPurify;
  if (_domPurify) {
    html = _domPurify.sanitize(html, {
      ADD_ATTR: ['target', 'data-phymathia-math', 'data-phymathia-mermaid', 'data-phymathia-vizspec'],
    });
  } else {
    // 消毒器缺席时 fail-closed：剥标签后按纯文本转义展示，避免不完整正则过滤被绕过
    html = '<pre>' + escapeHtml(String(html || '').replace(/<[^>]*>/g, '')) + '</pre>';
  }

  html = html.replace(/<span data-phymathia-math="(\d+)"><\/span>/g, '<!--MATH_PLACEHOLDER_$1-->');
  html = html.replace(/<span data-phymathia-mermaid="(\d+)"><\/span>/g, '<!--MERMAID_PLACEHOLDER_$1-->');
  html = html.replace(/<span data-phymathia-vizspec="(\d+)"><\/span>/g, '<!--VIZ_SPEC_PLACEHOLDER_$1-->');
  return html;
}

function _sanitizeVizHtml(html) {
  // 移除对 parent/top/window.open 的危险引用，保留正常脚本
  return html
    .replace(/\bparent\s*\./g, '/* removed */.')
    .replace(/\btop\s*\./g, '/* removed */.')
    .replace(/\bwindow\[["']parent["']\]/g, '/* removed */')
    .replace(/\bwindow\[["']top["']\]/g, '/* removed */')
    .replace(/\bwindow\.open\s*\(/g, '/* removed */(')
    .replace(/\bwindow\.close\s*\(/g, '/* removed */(');
}

function buildVizCard(htmlContent, vizId, owner) {
  const safe = _sanitizeVizHtml(htmlContent);
  // 注入公式桥接 + 主题桥接脚本（在 sanitize 之后，避免被清理）：
  // 公式桥接：iframe 与主页面 KaTeX 隔离，统一注入本地 KaTeX auto-render，
  // 保证可视化内 $...$/$$...$$/\(..\)/\[...\] 公式确定性地渲染（不再取决于
  // 该次生成是否碰巧自带 CDN 数学库）；主题桥接：监听父页面主题切换消息 +
  // 加载时读取父主题，设置 data-theme 并尝试调用页面内主题机制
  // 注意：必须用函数形式的 replace——字符串替换里 $$ 是特殊模式（转义为单个 $），
  // 会把桥接脚本的 $$ 定界符吞掉一个，导致可视化内公式全部渲染失败
  let finalHtml = safe.replace(/<\/head>/i, () => _VIZ_MATH_BRIDGE + _VIZ_THEME_BRIDGE + _VIZ_CHECK_BRIDGE + _VIZ_PHI_BRIDGE + _VIZ_SELECTION_BRIDGE + '</head>');
  if (finalHtml === safe) {
    finalHtml = safe.replace(/<\/body>/i, () => _VIZ_MATH_BRIDGE + _VIZ_THEME_BRIDGE + _VIZ_CHECK_BRIDGE + _VIZ_PHI_BRIDGE + _VIZ_SELECTION_BRIDGE + '</body>');
  }
  if (finalHtml === safe) {
    finalHtml = safe + _VIZ_MATH_BRIDGE + _VIZ_THEME_BRIDGE + _VIZ_CHECK_BRIDGE + _VIZ_PHI_BRIDGE + _VIZ_SELECTION_BRIDGE;
  }
  _vizStore[vizId] = finalHtml;  // 保存（含桥接脚本）供全屏/复制/新标签页使用
  _vizLastUsed[vizId] = Date.now();
  if (owner) {
    const convKey = String(owner.convKey || '');
    _vizOwner[vizId] = {
      timestamp: String(owner.timestamp || ''),
      moduleKey: String(owner.moduleKey || ''),
      convKey,
    };
    // 同内容去重共用 vizId 时沿用首个归属的 convKey，别被后来的槽位覆盖。
    if (convKey && !_vizConvKey[vizId]) _vizConvKey[vizId] = convKey;
  }

  const isTall = safe.length > 8000 || /canvas|svg|three|chart|d3/i.test(safe);
  const heightClass = isTall ? ' viz-iframe-tall' : '';

  // 使用占位 iframe，通过 JS 动态设置 srcdoc 避免属性转义问题。
  // srcdoc 的写入时机由 _initVizIframes 的视口观察器门控（T375）——这里不能写
  // loading="lazy" 自欺：该属性只约束 src 导航，对 JS 写入的 srcdoc 无效。
  const convKeyAttr = (owner && owner.convKey) ? ' data-viz-conv-key="' + _escapeAttr(String(owner.convKey)) + '"' : '';
  return '<div class="viz-card" id="' + vizId + '"' + convKeyAttr + '>'
    + '<div class="viz-toolbar">'
    + '<span class="viz-label"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 3v18"/></svg> 交互式可视化</span>'
    + '<div class="viz-actions">'
    // Φ 可视化助手（2026-12-13，第 2.5 期）：常驻形象由 viz-phi.js 扫描 .viz-card
    // 后挂到卡片右下角，工具栏不再放 Φ/◎ 入口（viewer 不载 viz-phi.js，自然没有）。
    + '<button class="viz-btn" onclick="toggleVizFullscreen(\'' + vizId + '\')" title="全屏查看">' + UI_ICON_SVG.expand + '</button>'
    + '<button class="viz-btn" onclick="copyVizCode(\'' + vizId + '\')" title="复制源码">' + UI_ICON_SVG.copy + '</button>'
    + '<button class="viz-btn" onclick="openVizNewTab(\'' + vizId + '\')" title="新标签页打开">' + UI_ICON_SVG.external + '</button>'
    + '</div></div>'
    + '<iframe class="viz-iframe' + heightClass + '" sandbox="allow-scripts" data-viz-id="' + vizId + '"></iframe>'
    + '</div>';
}

// 把一段「已经是完整 HTML 的可视化页」落到稳定 vizId 并生成卡片。
// 旧 HTML 代码块与 <viz-spec> 本地模板共用这一条去重/流式覆盖链：
// slotKey 保证流式期间同一位置复用同一 id，内容 hash 保证跨消息去重。
function _vizCardForContent(decodedHtml, renderCtx, slotKey, specMeta) {
  const contentHash = _vizHash(decodedHtml);
  let vizId = _vizSlotKeys[slotKey];
  if (!vizId || !_vizStore[vizId]) {
    const byHash = _vizContentIndex[contentHash];
    if (byHash && _vizStore[byHash]) {
      vizId = byHash;
    } else {
      vizId = 'viz_' + (++_vizSeq).toString(36) + Math.random().toString(36).slice(2, 6);
      _vizContentIndex[contentHash] = vizId;
    }
    _vizSlotKeys[slotKey] = vizId;
  }
  const prevHash = _vizHashOfId[vizId];
  if (prevHash && prevHash !== contentHash && _vizContentIndex[prevHash] === vizId) {
    delete _vizContentIndex[prevHash];
  }
  _vizHashOfId[vizId] = contentHash;
  _vizContentIndex[contentHash] = vizId;
  // 第 3 步：把内容单原文挂在 vizId 上，Φ 改内容级时可直接定位回答里的 <viz-spec>。
  // 流式/重复渲染会覆盖成最新原文，不影响去重后的同一张卡。
  if (specMeta && specMeta.spec && typeof vizSpecRegisterCard === 'function') {
    vizSpecRegisterCard(vizId, specMeta);
  }
  return buildVizCard(decodedHtml, vizId, {
    timestamp: renderCtx.parentId || '',
    moduleKey: renderCtx.sourceModule || '',
    convKey: slotKey || '',
  });
}

// ====== 可视化 iframe 主题桥接 ======
// 注入到 AI 生成的 HTML 中：应用父页面主题（data-theme 属性 + 按钮点击兜底 + setter 函数），
// 并检测页面是否自带主题机制（有则通知父页面走原生切换，无则父页面用滤镜兜底深色化）。
// 2026-10-01：原桥还向 iframe 注入 * 通配 0.4s 颜色过渡（主题切换渐变的一部分），
// 随渐变整体删除——iframe 换主题即切即稳，不再逐帧插值。
// T258（2026-10-11）：原生机制检测**延后到 DOMContentLoaded**——桥接脚本注入在 </head>，
// AI 页面的主题脚本常在 body 末尾，桥接当场检测时函数还没定义，必误判「无机制」，
// 深色设计的页面被父侧 invert 滤镜翻成浅色、文字发糊；DOMContentLoaded 时 body 末尾的
// 经典脚本已全部跑完，函数扫描才可信。另：页面在 <html> 上静态声明 data-theme（applyT
// 覆写前抓拍存 st）＝页面 CSS 自带主题键，直接视为有机制放行（hook 进 detect 的兜底位）。
const _VIZ_THEME_BRIDGE = '<script>(function(){'
  + 'var st=null;try{st=document.documentElement.getAttribute("data-theme");}catch(e){}'
  + 'function applyT(t){'
  + 'try{'
  + 'document.documentElement.setAttribute("data-theme",t);'
  + 'document.body.setAttribute("data-theme",t);'
  + 'var btns=document.querySelectorAll("button,[class*=\\"theme\\" i],[id*=\\"theme\\" i]");'
  + 'for(var i=0;i<btns.length;i++){'
  + 'var b=btns[i],txt=(b.textContent||"")+(b.title||"");'
  + 'if(t==="light"&&/🌙|暗|深色/.test(txt)){b.click();return;}'
  + 'if(t==="dark"&&/☀️|亮|浅色/.test(txt)){b.click();return;}'
  + '}'
  + 'if(typeof window.applyTheme==="function"){window.applyTheme(t);return;}'
  + 'if(typeof window.setTheme==="function"){window.setTheme(t);return;}'
  + '}catch(e){}}'
  // 风格家族（2026-12-13，模板化第 2 步）：模板的 --vz-* token 按 data-vz-skin 选一套。
  // 只挂属性、不碰页面自己的配色——旧通道 HTML 没有 --vz-* 引用，挂上去零影响。
  + 'function applyS(s){try{document.documentElement.setAttribute("data-vz-skin",s);}catch(e){}}'
  + 'try{var p=window["parent"];if(p&&p.document&&p.document.documentElement){'
  + 'var pt=p.document.documentElement.getAttribute("data-theme");'
  + 'if(pt==="light"||pt==="dark")applyT(pt);}}catch(e){}'
  + 'window.addEventListener("message",function(e){if(e.source!==window["parent"])return;var d=e.data;'
  + 'if(d&&d.type==="phymathia-theme"){if(d.theme==="light"||d.theme==="dark")applyT(d.theme);'
  + 'if(d.skin)applyS(d.skin);}});'
  + 'var has=false;'
  + 'function _vizNativeDetect(){'
  + 'try{'
  + 'var nodes=document.querySelectorAll("button,[class*=\\"theme\\" i],[id*=\\"theme\\" i]");'
  + 'for(var i=0;i<nodes.length;i++){var txt=(nodes[i].textContent||"")+(nodes[i].title||"");'
  + 'if(/🌙|☀️|深色|浅色|暗色|亮色|dark|light/i.test(txt)){has=true;break;}}'
  + 'if(!has&&(typeof window.applyTheme==="function"||typeof window.setTheme==="function"||typeof window.toggleTheme==="function"))has=true;'
  + 'if(!has&&st)has=true;'
  + '}catch(e){}'
  + 'try{window["parent"].postMessage({type:"phymathia-theme-native",has:has},"*");}catch(e){}'
  + '}'
  + 'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",_vizNativeDetect);}else{_vizNativeDetect();}'
  + '})();<\/script>';

// ====== 可视化 iframe 公式桥接 ======
// 注入到 AI 生成的 HTML 中：从宿主拿本地 KaTeX（/vendor/katex/），auto-render 渲染
// 页面内的 $...$、$$...$$、\(...\)、\[...\]。资产来源分三档：
// ① 宿主应答 postMessage（file:// 单文件网页：utopia-html 打包时预内联 data URI，
//    绝对路径在 file:// 下全被拦，用户实测公式全裸奔）；
// ② 兜底绝对路径（http 宿主：srcdoc 相对 URL 继承父页面 base 命中 /vendor/katex；
//    blob URL 文档是 cannot-be-a-base，必须写死 location.origin 的绝对地址）。
// 让位规则：页面已自带 MathJax 则不完全干预；已自带 KaTeX（renderMathInElement）则直接用。
// 加载失败静默降级（公式保持原文，不影响页面其余功能）。
const _VIZ_ASSET_BASE = (function () {
  try {
    const o = window.location.origin;
    return (o && o.indexOf('http') === 0) ? o : '';
  } catch (e) { return ''; }
})();
const _VIZ_MATH_BRIDGE = '<script>(function(){'
  + 'if(window.__pmVizMathBooted)return;window.__pmVizMathBooted=true;'
  + 'var BASE=' + JSON.stringify(_VIZ_ASSET_BASE) + ';'
  + 'var OPTS={delimiters:['
  + '{left:"$$",right:"$$",display:true},'
  + '{left:"\\\\[",right:"\\\\]",display:true},'
  + '{left:"\\\\(",right:"\\\\)",display:false},'
  + '{left:"$",right:"$",display:false}'
  + '],throwOnError:false,ignoredTags:["script","noscript","style","textarea","pre","code","option"]};'
  + 'function run(){try{if(window.renderMathInElement){renderMathInElement(document.body||document.documentElement,OPTS);}}catch(e){}}'
  + 'function done(){run();watch();try{if(document.fonts&&document.fonts.ready){document.fonts.ready.then(function(){run();},function(){});}}catch(e){}}'
  + 'function load(src,next){var s=document.createElement("script");s.src=src;s.onload=next;s.onerror=function(){};(document.head||document.documentElement).appendChild(s);}'
  + 'function addCss(href){try{var l=document.createElement("link");l.rel="stylesheet";l.href=href;(document.head||document.documentElement).appendChild(l);}catch(e){}}'
  // 向宿主要 KaTeX 资产（data URI 或空）；800ms 无应答判为宿主没有供给通道，回 null 走绝对路径
  + 'function reqAssets(next){'
  + 'var got=false;'
  + 'function fin(a){if(got)return;got=true;next(a||null);}'
  + 'try{var p=window["parent"];if(!p||p===window){fin(window.__PM_VIZ_ASSETS__||null);return;}'
  + 'window.addEventListener("message",function h(ev){if(!ev||ev.source!==p)return;var d=ev.data||{};if(d.__pmVizAssets!==true)return;window.removeEventListener("message",h);fin(d);});'
  + 'p.postMessage({__pmVizAssetsRequest:true},"*");'
  + 'setTimeout(function(){fin(null);},800);}catch(e){fin(null);}}'
  + 'var ASSETS=null;'
  + 'var _t=null,_obs=null;'
  // 异步补渲：页面脚本在 boot 之后才注入/更新的公式文本（动画、分步揭示等），
  // 由 MutationObserver 防抖 200ms 后补跑一次 auto-render。
  // 自渲染期间先 disconnect 再重连——auto-render 自身的 DOM 改动不触发下一轮，避免死循环。
  + 'function schedule(){if(_t)return;_t=setTimeout(function(){_t=null;try{if(_obs)_obs.disconnect();}catch(e){}run();try{if(_obs)_obs.observe(document.body||document.documentElement,{childList:true,subtree:true,characterData:true});}catch(e){}},200);}'
  + 'function watch(){try{if(!window.MutationObserver||_obs)return;_obs=new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var t=ms[i].target;if(t&&t.closest&&t.closest(".katex"))continue;schedule();return;}});_obs.observe(document.body||document.documentElement,{childList:true,subtree:true,characterData:true});}catch(e){}}'
  // <formula> 标签兜底转换：模型偶尔把主对话的 <formula> 约定带进可视化页，
  // 且这类页面的转换钩子常挂在自家数学库启动流程上——库一死转换就没人做了
  + 'function cvtFormulaTags(){try{var fs=document.querySelectorAll("formula");for(var i=0;i<fs.length;i++){var f=fs[i],el=document.createElement("span"),d=f.hasAttribute("display");el.textContent=(d?"\\\\[":"\\\\(")+f.textContent.trim()+(d?"\\\\]":"\\\\)");f.parentNode.replaceChild(el,f);}}catch(e){}}'
  + 'function goKatex(){cvtFormulaTags();var k=(ASSETS&&ASSETS.katex)||BASE+"/vendor/katex/katex.min.js";var au=(ASSETS&&ASSETS.auto)||BASE+"/vendor/katex/contrib/auto-render.min.js";load(k,function(){load(au,done);});}'
  + 'function boot(){reqAssets(function(a){ASSETS=a;addCss((a&&a.css)||BASE+"/vendor/katex/katex.min.css");startMath();});}'
  + 'function startMath(){'
  + 'if(window.renderMathInElement){done();return;}'
  // 让位规则升级：页面声明 MathJax ≠ MathJax 可用。CDN 数学库可能被墙/失败，
  // 死等只会让公式永远裸奔。给 3s 宽限轮询它是否真正就绪（typesetPromise/startup.document），
  // 就绪则完全让位；超时判为死配置，转宿主本地 KaTeX 兜底
  + 'if(!window.MathJax){goKatex();return;}'
  + 'var n=0;'
  + 'var iv=setInterval(function(){n++;'
  + 'var mj=window.MathJax,ready=mj&&(mj.typesetPromise||(mj.startup&&mj.startup.document));'
  // 就绪也不全信：AI 生成的 MathJax 配置常漏定界符（典型：只配圆括号/方括号，丢了双美元），
  // 延迟 600ms 等它首轮 typeset 落地后用本地 KaTeX 补扫剩余裸公式——
  // 已被 MathJax 替换成 SVG 的位置不再有定界符文本，KaTeX 只捡漏网之鱼，不会重复渲染
  + 'if(ready){clearInterval(iv);setTimeout(goKatex,600);return;}'
  + 'if(n>=15){clearInterval(iv);goKatex();}'
  + '},200);'
  + '}'
  + 'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",boot);}else{boot();}'
  + '})();<\/script>';

// ====== 可视化资产供给（宿主侧） ======
// iframe 公式桥向宿主要 KaTeX 资产。两档：
// ① window.__PM_VIZ_ASSETS__（单文件网页打包时预内联的 data URI）——离线可用；
// ② 其余宿主一律回 null，桥走绝对路径命中 /vendor/katex（http 下照旧，字体相对路径也能解析）。
window.addEventListener('message', function (ev) {
  const d = (ev && ev.data) || {};
  if (d.__pmVizAssetsRequest !== true) return;
  if (!ev || !ev.source || ev.source === window || typeof ev.source.postMessage !== 'function') return;
  const frames = document.querySelectorAll('.viz-iframe, #vizFullscreenIframe, #vizFrame');
  let known = false;
  for (let i = 0; i < frames.length; i++) {
    if (/** @type {HTMLIFrameElement} */ (frames[i]).contentWindow === ev.source) { known = true; break; }
  }
  if (!known) return;
  const assets = /** @type {any} */ (window).__PM_VIZ_ASSETS__ || null;
  try {
    /** @type {any} */ (ev.source).postMessage({
      __pmVizAssets: true,
      css: (assets && assets.css) || '',
      katex: (assets && assets.katex) || '',
      auto: (assets && assets.auto) || '',
    }, '*');
  } catch (e) {}
});

// ====== 可视化 iframe 校验桥（M1：数值实验自动判卷） ======
// 约定（system prompt 输出模块3b）：模拟物理系统的页面挂
//   window.__PHYMATHIA_VIZ__ = { model, params, sample(){ return {t, energy:{...分量}} } }
// 页面未声明约定 → 轮询超时静默退出，不回报、无角标——宁可漏报不可误报。
// M0 spike（scripts/archive/spike_viz_check/）三条结论已吸收：
// ①探测必须轮询（迟挂约定页 1s 后才出现，DOMContentLoaded 一次性判定会漏）；
// ②回传用 window["parent"] 写法（与主题桥一致，双保险穿过 _sanitizeVizHtml）；
// ③采样 250ms×40 点回传原始序列，判卷在 parent 侧纯函数完成（见 _vizCheck* 一族）。
const _VIZ_CHECK_BRIDGE = '<script>(function(){'
  + 'if(window.__pmVizCheckBooted)return;window.__pmVizCheckBooted=true;'
  + 'var POLL_MS=200,POLL_MAX=40,SAMPLE_MS=250,SAMPLE_MAX=40;'
  + 'var tries=0,viz=null;'
  + 'function post(p){try{p.type="phymathia-viz-check";window["parent"].postMessage(p,"*");}catch(e){}}'
  + 'var poll=setInterval(function(){'
  + 'tries++;'
  + 'var v=window.__PHYMATHIA_VIZ__;'
  + 'if(v&&typeof v.sample==="function"){viz=v;clearInterval(poll);post({status:"sampling",probeMs:tries*POLL_MS});run();return;}'
  + 'if(tries>=POLL_MAX){clearInterval(poll);}'
  + '},POLL_MS);'
  + 'function run(){'
  + 'var samples=[],n=0,model=null,params=null;'
  + 'var iv=setInterval(function(){'
  + 'n++;'
  + 'var s=null;'
  + 'try{s=viz.sample();}catch(err){clearInterval(iv);post({status:"unsupported",reason:"sample-error"});return;}'
  + 'if(s&&typeof s.t==="number"&&s.energy)samples.push({t:s.t,energy:s.energy});'
  + 'if(model===null&&viz.model)model=viz.model;'
  + 'if(params===null&&viz.params)params=viz.params;'
  + 'if(n>=SAMPLE_MAX){clearInterval(iv);post({status:"result",model:model,params:params,probeMs:tries*POLL_MS,samples:samples});}'
  + '},SAMPLE_MS);'
  + '}'
  + '})();<\/script>';

// ====== 可视化 iframe Φ 桥（第四座桥，2026-12-12） ======
// 父页面看不见 sandbox iframe 内部（allow-scripts 无 allow-same-origin），元素选择、
// 运行时错误采集、截图都必须在 iframe 内完成再 postMessage 回传。本桥只做第 1–2 期
// 的范围：握手、运行错误、点选高亮与元素采集；截图在第 4 期接 SnapDOM。
// 安全边界：不读 cookie/localStorage/token；input 的 value 一律不取；HTML 摘要先克隆
// 再删 script/style/link/meta/iframe/object/embed/noscript/template、全体 on* 与
// href/src 里的 javascript:、textarea 文本，最后截断 600 字符。桥自己画的高亮框
// 全部带 data-pm-phi-ignore，elementFromPoint 命中后直接忽略。
// String.raw：桥内正则的 \s/\d 保持字面反斜杠；结尾 </script> 在 raw 外拼接。
const _VIZ_PHI_BRIDGE = String.raw`<script>(function(){
if(window.__pmVizPhiBooted)return;window.__pmVizPhiBooted=true;
var BASE=` + JSON.stringify(_VIZ_ASSET_BASE) + String.raw`;
var TYPE="phymathia-viz-phi",CMD="phymathia-viz-phi-cmd";
var selectOn=false,hoverEl=null,hoverBox=null,hoverLabel=null,pickStyle=null;
var boxes={},boxTimer=0,selBound=false,errors=[],seenErr={},swallowClickUntil=0;
var snapQueue=null,shotBusy=false,SHOT_MAX_EDGE=4096,SHOT_MAX_PIXELS=12000000,SHOT_MAX_SCALE=2;
function post(p){try{p.type=TYPE;window["parent"].postMessage(p,"*");}catch(e){}}
function clamp(s,n){s=String(s==null?"":s);return s.length>n?s.slice(0,n)+"…":s;}
function cssEscape(v){
  var s=String(v);
  try{if(window.CSS&&typeof window.CSS.escape==="function")return window.CSS.escape(s);}catch(e){}
  return s.replace(/([^a-zA-Z0-9_-])/g,"\\$1").replace(/^(-?[0-9])/,"\\3$1 ");
}
function cssPath(el){
  var parts=[];
  while(el&&el.nodeType===1&&el!==document.documentElement){
    var tag=String(el.tagName||"").toLowerCase();
    if(el.id){
      var idSel="#"+cssEscape(el.id);
      try{if(document.querySelectorAll(idSel).length===1){parts.unshift(idSel);break;}}catch(e){}
    }
    var p=el.parentElement;
    if(!p){parts.unshift(tag);break;}
    var idx=1,sib=el;
    while((sib=sib.previousElementSibling)){if(sib.tagName===el.tagName)idx++;}
    parts.unshift(tag+":nth-of-type("+idx+")");
    el=p;
  }
  return parts.join(" > ")||"body";
}
function unique(sel,el){try{var hits=document.querySelectorAll(sel);return hits.length===1&&hits[0]===el;}catch(e){return false;}}
function pickSelector(el){
  if(el.id){var idSel="#"+cssEscape(el.id);try{if(unique(idSel,el))return idSel;}catch(e){}}
  if(window.PMFinder&&typeof window.PMFinder.finder==="function"){
    try{var f=window.PMFinder.finder(el,{root:document.body||document.documentElement,timeoutMs:800});if(f&&unique(f,el))return f;}catch(e){}
  }
  return cssPath(el);
}
function safeSummary(el){
  var clone=el.cloneNode(true);
  var drop=clone.querySelectorAll("script,style,link,meta,iframe,object,embed,noscript,template");
  for(var i=0;i<drop.length;i++)if(drop[i].parentNode)drop[i].parentNode.removeChild(drop[i]);
  var all=[clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*")));
  for(var k=0;k<all.length;k++){
    var n=all[k];if(!n.attributes)continue;
    var rm=[];
    for(var x=0;x<n.attributes.length;x++){
      var at=n.attributes[x],name=at.name,val=String(at.value||"");
      if(/^on/i.test(name))rm.push(name);
      else if(/^(href|src|action|xlink:href|srcdoc)$/i.test(name)&&/^\s*javascript:/i.test(val))rm.push(name);
      else if(/^value$/i.test(name))rm.push(name);
    }
    for(var y=0;y<rm.length;y++)n.removeAttribute(rm[y]);
    if(String(n.tagName||"").toUpperCase()==="TEXTAREA")n.textContent="";
    if(String(n.tagName||"").toUpperCase()==="INPUT")n.removeAttribute("value");
  }
  var html=clone.outerHTML||"";
  return html.length>600?html.slice(0,600)+"…":html;
}
function collect(el){
  if(!el||el.nodeType!==1)return null;
  try{if(el.closest&&el.closest("[data-pm-phi-ignore]"))return null;}catch(e){}
  var r=el.getBoundingClientRect();
  var text="";
  try{text=(el.innerText||el.textContent||"").trim().replace(/\s+/g," ");}catch(e){}
  var sel=pickSelector(el);
  return {
    selector:sel,
    unique:unique(sel,el),
    htmlSummary:safeSummary(el),
    text:clamp(text,200),
    tagName:String(el.tagName||"").toUpperCase(),
    attrs:{id:String(el.id||""),class:(el.getAttribute?String(el.getAttribute("class")||""):"")},
    rect:{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)},
    path:cssPath(el),
    pageTitle:String(document.title||""),
    pickedAt:Date.now()
  };
}
function makeBox(cls){
  var b=document.createElement("div");
  b.className=cls;
  b.setAttribute("data-pm-phi-ignore","1");
  b.style.cssText="position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;display:none;border-radius:3px;";
  (document.body||document.documentElement).appendChild(b);
  return b;
}
function updateBox(box,el){
  if(!box||!el){if(box)box.style.display="none";return false;}
  var r=el.getBoundingClientRect();
  if(!r||r.width<=0||r.height<=0){box.style.display="none";return false;}
  box.style.left=r.left+"px";
  box.style.top=r.top+"px";
  box.style.width=r.width+"px";
  box.style.height=r.height+"px";
  box.style.display="block";
  return true;
}
function ensureHover(){
  if(!hoverBox){
    hoverBox=makeBox("__pm_phi_hover");
    hoverBox.style.border="1.5px solid #4a9eff";
    hoverBox.style.background="rgba(74,158,255,.12)";
    hoverBox.style.boxShadow="0 0 0 1px rgba(74,158,255,.35)";
  }
  if(!hoverLabel){
    hoverLabel=makeBox("__pm_phi_label");
    hoverLabel.style.background="rgba(17,24,39,.92)";
    hoverLabel.style.color="#e8f1ff";
    hoverLabel.style.border="1px solid rgba(74,158,255,.55)";
    hoverLabel.style.font="11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace";
    hoverLabel.style.padding="2px 6px";
    hoverLabel.style.width="auto";
    hoverLabel.style.height="auto";
  }
}
function showHover(el){
  ensureHover();
  if(!updateBox(hoverBox,el)){hideHover();return;}
  var r=el.getBoundingClientRect();
  var label=String(el.tagName||"").toLowerCase();
  if(el.id)label+="#"+el.id;
  else {var cls=String(el.getAttribute("class")||"").trim().split(/\s+/)[0];if(cls)label+="."+cls;}
  hoverLabel.textContent=label;
  hoverLabel.style.left=r.left+"px";
  hoverLabel.style.top=Math.max(0,r.top-20)+"px";
  hoverLabel.style.display="block";
}
function hideHover(){
  if(hoverBox)hoverBox.style.display="none";
  if(hoverLabel)hoverLabel.style.display="none";
}
function ensurePickStyle(){
  if(pickStyle)return;
  pickStyle=document.createElement("style");
  pickStyle.setAttribute("data-pm-phi-ignore","1");
  pickStyle.textContent="html.__pm-phi-picking,html.__pm-phi-picking *{cursor:crosshair !important}";
  (document.head||document.documentElement).appendChild(pickStyle);
}
function refreshBoxes(){
  for(var sel in boxes){try{var el=document.querySelector(sel);updateBox(boxes[sel],el);}catch(e){updateBox(boxes[sel],null);}}
}
function startBoxTimer(){
  if(boxTimer)return;
  boxTimer=setInterval(function(){
    var any=false;for(var k in boxes){any=true;break;}
    if(!any){clearInterval(boxTimer);boxTimer=0;return;}
    refreshBoxes();
  },700);
}
function highlight(sel,scroll){
  if(!sel)return false;
  var el=null;
  try{el=document.querySelector(sel);}catch(e){}
  if(!el){if(boxes[sel]){boxes[sel].style.display="none";}return false;}
  if(!boxes[sel]){
    var b=makeBox("__pm_phi_keep");
    b.style.border="2px dashed rgba(74,158,255,.95)";
    b.style.background="rgba(74,158,255,.06)";
    boxes[sel]=b;
  }
  if(scroll){try{el.scrollIntoView({block:"nearest",inline:"nearest"});}catch(e){}}
  updateBox(boxes[sel],el);
  startBoxTimer();
  return true;
}
function clearHighlights(){
  for(var sel in boxes){var b=boxes[sel];if(b&&b.parentNode)b.parentNode.removeChild(b);}
  boxes={};
}
function onMove(ev){
  if(!selectOn)return;
  var el=null;
  try{el=document.elementFromPoint(ev.clientX,ev.clientY);}catch(e){}
  if(!el||el===document.documentElement||el===document.body){hideHover();return;}
  try{if(el.closest&&el.closest("[data-pm-phi-ignore]")){hideHover();return;}}catch(e){}
  hoverEl=el;showHover(el);
}
function onDown(ev){
  if(!selectOn)return;
  ev.preventDefault();ev.stopPropagation();
}
function onUp(ev){
  if(!selectOn)return;
  ev.preventDefault();ev.stopPropagation();
  var el=ev.target;
  try{if(el&&el.closest&&el.closest("[data-pm-phi-ignore]"))return;}catch(e){}
  var info=collect(el);
  // 点选完成后的那次 click 不能落到页面自己身上（否则选按钮＝顺手触发按钮）。
  // click 监听常驻（不随 select 开关解绑），用时间窗吞掉紧随 pointerup 的一发。
  swallowClickUntil=Date.now()+600;
  exitSelect();
  if(info)post({op:"picked",element:info});
}
function onClick(ev){
  if(selectOn){ev.preventDefault();ev.stopPropagation();return;}
  if(swallowClickUntil&&Date.now()<swallowClickUntil){
    swallowClickUntil=0;
    ev.preventDefault();ev.stopPropagation();
  }
}
function onKey(ev){
  if(!selectOn)return;
  if(ev.key==="Escape"){ev.preventDefault();ev.stopPropagation();exitSelect();}
}
function onViewport(){
  if(selectOn)hideHover();
  refreshBoxes();
}
function bindSelect(){
  if(selBound)return;
  selBound=true;
  window.addEventListener("pointermove",onMove,true);
  window.addEventListener("pointerdown",onDown,true);
  window.addEventListener("pointerup",onUp,true);
  window.addEventListener("keydown",onKey,true);
  window.addEventListener("scroll",onViewport,true);
  window.addEventListener("resize",onViewport,true);
}
function unbindSelect(){
  if(!selBound)return;
  selBound=false;
  window.removeEventListener("pointermove",onMove,true);
  window.removeEventListener("pointerdown",onDown,true);
  window.removeEventListener("pointerup",onUp,true);
  window.removeEventListener("keydown",onKey,true);
  window.removeEventListener("scroll",onViewport,true);
  window.removeEventListener("resize",onViewport,true);
}
function enterSelect(){
  if(selectOn)return;
  if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",function(){enterSelect();});return;}
  selectOn=true;
  hoverEl=null;
  ensurePickStyle();
  try{document.documentElement.classList.add("__pm-phi-picking");}catch(e){}
  bindSelect();
  post({op:"select-state",on:true});
}
function exitSelect(){
  if(!selectOn)return;
  selectOn=false;
  hideHover();
  unbindSelect();
  try{document.documentElement.classList.remove("__pm-phi-picking");}catch(e){}
  post({op:"select-state",on:false});
}
function ensureFinder(next){
  if(window.PMFinder&&typeof window.PMFinder.finder==="function"){next();return;}
  var s=document.createElement("script");
  s.src=BASE+"/vendor/finder/finder.js";
  s.onload=function(){next();};
  s.onerror=function(){next();};
  (document.head||document.documentElement).appendChild(s);
}
function reportError(message,stack,source){
  var key=String(message||"")+"|"+String(source||"");
  if(seenErr[key])return;
  seenErr[key]=1;
  var e={message:clamp(message||"未知错误",500),stack:clamp(stack||"",2000),source:clamp(source||"",200),at:Date.now()};
  errors.push(e);
  if(errors.length>20)errors.shift();
  post({op:"error",error:e});
}
// click 监听常驻：点选后的同一次点击要在捕获阶段吞掉（见 onUp/onClick）。
window.addEventListener("click",onClick,true);
window.addEventListener("error",function(ev){
  try{
    if(ev&&ev.error)reportError(ev.error.message||ev.message,ev.error.stack||"",ev.filename?ev.filename+":"+ev.lineno:"");
    else if(ev&&ev.message)reportError(ev.message,"",ev.filename?ev.filename+":"+ev.lineno:"");
  }catch(e){}
},true);
window.addEventListener("unhandledrejection",function(ev){
  try{
    var r=ev&&ev.reason;
    reportError((r&&r.message)||String(r||"未处理的 Promise 拒绝"),(r&&r.stack)||"","unhandledrejection");
  }catch(e){}
},true);
var origConsoleError=console.error;
if(typeof origConsoleError==="function"){
  console.error=function(){
    try{
      var parts=[];
      for(var i=0;i<arguments.length;i++){var a=arguments[i];parts.push(a&&a.stack?a.stack:String(a));}
      reportError(parts.join(" "),"","console.error");
    }catch(e){}
    return origConsoleError.apply(console,arguments);
  };
}
// ===== 截图（第 4 期；2026-12-16 高清化）：沙箱内动态加载 SnapDOM classic，按 DPR 栅格化 =====
// 桥本身在 iframe 里跑，读自己的 DOM 不受 opaque origin 限制；截图仍全部在 iframe 内完成，
// 只把 dataURL 回传父页面。exclude 是硬闸：密码框与桥自己的高亮框永远不进图。
function ensureSnapdom(ok,fail){
  if(window.snapdom&&typeof window.snapdom==="function"){ok();return;}
  if(!snapQueue){
    snapQueue=[];
    var s=document.createElement("script");
    s.src=BASE+"/vendor/snapdom/snapdom.js";
    s.onload=function(){var q=snapQueue;snapQueue=null;for(var i=0;i<q.length;i++){try{q[i]();}catch(e){}}};
    s.onerror=function(){var q=snapQueue;snapQueue=null;for(var i=0;i<q.length;i++){try{q[i](new Error("截图组件加载失败"));}catch(e){}}};
    (document.head||document.documentElement).appendChild(s);
  }
  snapQueue.push(function(err){if(err)fail(err);else ok();});
}
function docEl(){return document.scrollingElement||document.documentElement||document.body;}
function isScrollable(el,horizontal){
  if(!el||el.nodeType!==1)return false;
  try{
    var cs=window.getComputedStyle(el);
    if(horizontal){
      if(!/(auto|scroll|overlay)/.test(cs.overflowX))return false;
      return el.scrollWidth>el.clientWidth+1;
    }
    if(!/(auto|scroll|overlay)/.test(cs.overflowY))return false;
    return el.scrollHeight>el.clientHeight+1;
  }catch(e){return false;}
}
function scrollInfo(target){
  var root=docEl();
  if(!target||target===window||target===document||target===root||target===document.documentElement||target===document.body){
    var vw=Math.max(1,window.innerWidth||(document.documentElement&&document.documentElement.clientWidth)||1);
    var vh=Math.max(1,window.innerHeight||(document.documentElement&&document.documentElement.clientHeight)||1);
    var sw=Math.max(vw,(root&&root.scrollWidth)||0,(document.body&&document.body.scrollWidth)||0);
    var sh=Math.max(vh,(root&&root.scrollHeight)||0,(document.body&&document.body.scrollHeight)||0);
    return {kind:"document",scrollX:Math.max(0,window.scrollX||0),scrollY:Math.max(0,window.scrollY||0),maxScrollX:Math.max(0,sw-vw),maxScrollY:Math.max(0,sh-vh),clientW:vw,clientH:vh,scrollW:sw,scrollH:sh,rect:{x:0,y:0,w:vw,h:vh}};
  }
  var r=null;
  try{r=target.getBoundingClientRect();}catch(e){r=null;}
  return {kind:"element",scrollX:Math.max(0,target.scrollLeft||0),scrollY:Math.max(0,target.scrollTop||0),maxScrollX:Math.max(0,target.scrollWidth-target.clientWidth),maxScrollY:Math.max(0,target.scrollHeight-target.clientHeight),clientW:target.clientWidth,clientH:target.clientHeight,scrollW:target.scrollWidth,scrollH:target.scrollHeight,rect:r?{x:r.left,y:r.top,w:r.width,h:r.height}:{x:0,y:0,w:Math.max(1,target.clientWidth||1),h:Math.max(1,target.clientHeight||1)}};
}
function pickScrollTarget(point,horizontal){
  if(point&&typeof point.x==="number"&&typeof point.y==="number"){
    var stack=[];
    try{stack=document.elementsFromPoint(point.x,point.y)||[];}catch(e){stack=[];}
    if(!stack.length){try{var one=document.elementFromPoint(point.x,point.y);if(one)stack=[one];}catch(e){}}
    for(var i=0;i<stack.length;i++){
      var start=stack[i];
      if(!start)continue;
      try{if(start.closest&&start.closest("[data-pm-phi-ignore]"))continue;}catch(e){}
      for(var el=start;el&&el.nodeType===1;el=el.parentElement){
        if(isScrollable(el,horizontal))return el;
      }
    }
  }
  return docEl();
}
var scrollTargetSeq=0,scrollTargetMap=(typeof WeakMap==="function")?new WeakMap():null,scrollTargetStore={};
function scrollTargetIdFor(target,create){
  var isDoc=!target||target===docEl();
  if(isDoc)return "document";
  if(!scrollTargetMap)return "";
  var id=scrollTargetMap.get(target);
  if(!id&&create){
    id="st"+(++scrollTargetSeq);
    scrollTargetMap.set(target,id);
    scrollTargetStore[id]=target;
  }
  return id||"";
}
function scrollTargetById(id){
  if(!id)return null;
  if(id==="document")return docEl();
  var el=scrollTargetStore[String(id)];
  if(!el)return null;
  try{if(!el.isConnected)return null;}catch(e){return null;}
  return el;
}
function resolveScrollTarget(d,horizontal){
  var byId=scrollTargetById(d&&d.targetId);
  if(byId)return byId;
  return pickScrollTarget(d&&d.point,horizontal);
}
function forceInstantScroll(target){
  var saved=[];
  var fix=function(el){try{if(!el||!el.style)return;saved.push([el,el.style.getPropertyValue("scroll-behavior"),el.style.getPropertyPriority("scroll-behavior")]);el.style.setProperty("scroll-behavior","auto","important");}catch(e){}};
  if(target&&target.nodeType===1)fix(target);
  fix(document.documentElement);fix(document.body);
  return function(){for(var i=0;i<saved.length;i++){try{var rec=saved[i];if(rec[1])rec[0].style.setProperty("scroll-behavior",rec[1],rec[2]);else rec[0].style.removeProperty("scroll-behavior");}catch(e){}}};
}
function applyScroll(d){
  var dx=Number(d&&d.dx)||0,dy=Number(d&&d.dy)||0;
  var horizontal=Math.abs(dx)>Math.abs(dy);
  var target=resolveScrollTarget(d,horizontal);
  var restore=forceInstantScroll(target);
  try{
    if(target&&target.nodeType===1&&target!==docEl()){
      target.scrollLeft=Math.max(0,target.scrollLeft+dx);
      target.scrollTop=Math.max(0,target.scrollTop+dy);
    }else{
      window.scrollTo(Math.max(0,(window.scrollX||0)+dx),Math.max(0,(window.scrollY||0)+dy));
    }
  }catch(e){}
  restore();
  var info=scrollInfo(target);
  try{info.targetId=scrollTargetIdFor(target,true);}catch(e){}
  return info;
}
function applyScrollTo(d){
  var x=Number(d&&d.x),y=Number(d&&d.y);
  var horizontal=!!(d&&d.horizontal);
  var target=resolveScrollTarget(d,horizontal);
  var restore=forceInstantScroll(target);
  try{
    if(target&&target.nodeType===1&&target!==docEl()){
      if(isFinite(x))target.scrollLeft=Math.max(0,x);
      if(isFinite(y))target.scrollTop=Math.max(0,y);
    }else{
      window.scrollTo(isFinite(x)?Math.max(0,x):(window.scrollX||0),isFinite(y)?Math.max(0,y):(window.scrollY||0));
    }
  }catch(e){}
  restore();
  var info=scrollInfo(target);
  try{info.targetId=scrollTargetIdFor(target,true);}catch(e){}
  return info;
}
function waitPaint(){
  return new Promise(function(res){
    var done=false;
    var fin=function(){if(done)return;done=true;res();};
    try{
      if(typeof window.requestAnimationFrame==="function"){
        var t=setTimeout(fin,80);
        window.requestAnimationFrame(function(){window.requestAnimationFrame(function(){clearTimeout(t);fin();});});
        return;
      }
    }catch(e){}
    fin();
  });
}
function viewMeta(point){
  var target=pickScrollTarget(point,false);
  var info=scrollInfo(target);
  try{info.targetId=scrollTargetIdFor(target,true);}catch(e){}
  return {
    innerW:Math.max(1,window.innerWidth||1),
    innerH:Math.max(1,window.innerHeight||1),
    dpr:Number(window.devicePixelRatio)||1,
    scroll:info
  };
}
function markLongSkip(on){
  var marked=[];
  if(!on)return marked;
  try{
    var nodes=document.body?document.body.querySelectorAll("*"):[];
    for(var i=0;i<nodes.length;i++){
      var el=nodes[i];
      if(el===document.body||el===document.documentElement)continue;
      var cs=window.getComputedStyle(el);
      if(cs&&(cs.position==="fixed"||cs.position==="sticky")){
        // 只隐藏可见性、不移出布局：固定/吸顶栏首帧已截过一次，后续帧别重复出现，
        // 同时不改变文档流高度（否则下方内容会错位重行）。
        marked.push({el:el,value:el.style.getPropertyValue("visibility"),priority:el.style.getPropertyPriority("visibility")});
        try{el.setAttribute("data-pm-phi-long-skip","1");}catch(e){}
        try{el.style.setProperty("visibility","hidden","important");}catch(e){}
      }
    }
  }catch(e){}
  return marked;
}
function clearLongSkip(marked){
  for(var i=0;i<marked.length;i++){
    var rec=marked[i];if(!rec||!rec.el)continue;
    try{rec.el.removeAttribute("data-pm-phi-long-skip");}catch(e){}
    try{
      if(rec.value)rec.el.style.setProperty("visibility",rec.value,rec.priority||"");
      else rec.el.style.removeProperty("visibility");
    }catch(e){}
  }
}
function shotScale(requested){
  var vw=Math.max(1,window.innerWidth||1),vh=Math.max(1,window.innerHeight||1);
  var dpr=Number(window.devicePixelRatio)||1;
  var scale=Number(requested);
  if(!(scale>0))scale=Math.min(SHOT_MAX_SCALE,Math.max(1,dpr));
  scale=Math.max(0.15,Math.min(SHOT_MAX_SCALE,scale));
  var cap=Math.min(1,SHOT_MAX_EDGE/Math.max(vw*scale,vh*scale),Math.sqrt(SHOT_MAX_PIXELS/(vw*vh*scale*scale)));
  return Math.max(0.15,scale*cap);
}
function captureShot(opts){
  opts=opts||{};
  if(shotBusy)return Promise.reject(new Error("正在截图，请稍候"));
  shotBusy=true;
  return new Promise(function(resolve,reject){
    ensureSnapdom(function(){
      (async function(){
        var marked=[];
        try{
          if(opts.skipFixed)marked=markLongSkip(true);
          var scale=shotScale(opts.scale);
          var exclude=['input[type="password"]','[data-pm-phi-ignore]'];
          await waitPaint();
          var cap=await window.snapdom(document.body,{scale:scale,dpr:1,clip:"viewport",exclude:exclude});
          var bgColor=(function(){
            var pick=function(el){
              try{
                if(!el)return"";
                var c=window.getComputedStyle(el).backgroundColor||"";
                if(!c||c==="transparent"||c==="rgba(0, 0, 0, 0)")return"";
                var m=c.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\s*\)$/i);
                if(m&&parseFloat(m[1])<=0.02)return"";
                return c;
              }catch(e){return"";}
            };
            var c=pick(document.body)||pick(document.documentElement);
            if(c)return c;
            var th="";
            try{th=String(document.documentElement.getAttribute("data-theme")||"");}catch(e){}
            if(th==="light")return"#ffffff";
            if(th==="dark")return"#0b1220";
            try{if(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)return"#0b1220";}catch(e){}
            return"#0b1220";
          })();
          var src=await cap.toCanvas();
          var out=document.createElement("canvas");
          out.width=Math.max(1,src.width||1);out.height=Math.max(1,src.height||1);
          var g=out.getContext("2d");
          g.fillStyle=bgColor;g.fillRect(0,0,out.width,out.height);
          g.drawImage(src,0,0);
          var mime="image/png";
          var data=out.toDataURL(mime);
          // 极端复杂的画布 PNG 会过大：改用高质量 JPEG，仍明显高于旧 q0.82。
          if(!data||data.length>20000000){data=out.toDataURL("image/jpeg",0.95);mime="image/jpeg";}
          if(!/^data:image\/(?:png|jpeg);base64,/.test(data))throw new Error("截图编码失败");
          var meta=viewMeta(opts.point);
          meta.bgColor=bgColor;
          resolve({dataUrl:data,width:out.width,height:out.height,source:"auto",mime:mime,meta:meta});
        }catch(e){reject(e);}
        finally{clearLongSkip(marked);shotBusy=false;}
      })();
    },function(err){shotBusy=false;reject(err);});
  });
}
function ready(){
  post({op:"ready",title:String(document.title||""),url:(function(){try{return String(location.href||"");}catch(e){return"";}})()});
}
if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",ready);}else{ready();}
window.addEventListener("message",function(ev){
  if(ev.source!==window.parent)return;
  var d=ev&&ev.data;
  if(!d||d.type!==CMD)return;
  var op=d.op;
  if(op==="select"){
    if(d.on){ensureFinder(function(){enterSelect();});}
    else{exitSelect();}
  }else if(op==="highlight"){
    var ok=highlight(String(d.selector||""),d.scroll!==false);
    post({op:"highlight-result",selector:String(d.selector||""),alive:ok});
  }else if(op==="restore-highlights"){
    clearHighlights();
    var list=Array.isArray(d.selectors)?d.selectors:[];
    for(var i=0;i<list.length;i++){
      var sel=String(list[i]||"");
      var alive=highlight(sel,false);
      post({op:"highlight-result",selector:sel,alive:alive});
    }
  }else if(op==="clear-highlights"){
    clearHighlights();
  }else if(op==="get-errors"){
    post({op:"errors",errors:errors.slice(-20)});
  }else if(op==="scroll"){
    var info=applyScroll(d);
    post({op:"scroll-result",info:info,reqId:d.reqId||""});
  }else if(op==="scroll-to"){
    var infoTo=applyScrollTo(d);
    post({op:"scroll-result",info:infoTo,reqId:d.reqId||""});
  }else if(op==="scroll-info"){
    post({op:"scroll-info",info:viewMeta(d.point),reqId:d.reqId||""});
  }else if(op==="shot"){
    captureShot(d).then(function(shot){post({op:"shot",shot:shot,reqId:d.reqId||""});},function(err){
      post({op:"shot-error",message:clamp((err&&(err.message||err))||"截图失败",300),reqId:d.reqId||""});
    });
  }else if(op==="ping"){
    ready();
  }
},false);
})();` + '</script>';

// 父页面主题切换时（含风格家族），向所有可视化 iframe（含全屏 iframe）广播。
// skin 与 theme 同一条消息（2026-12-13，模板化第 2 步）：模板只认 --vz-* token，
// 换家族＝换一整套 token，不需要重新生成内容。
// （第四轮曾拆成全屏/卡片两路配合 ui.js 延后 250ms 广播卡片，同批撤回——iframe 本就在
// 消息任务里翻、叠不进主文档那一帧，推测收益不实现，卡片若有时按需再拆）
function syncVizThemes(theme) {
  const t = (theme === 'light' || theme === 'dark') ? theme
    : (typeof vizThemeCurrentTheme === 'function' ? vizThemeCurrentTheme() : 'dark');
  const skin = (typeof vizThemeCurrentSkin === 'function') ? vizThemeCurrentSkin(t) : 'aurora';
  const frames = document.querySelectorAll('.viz-iframe, #vizFullscreenIframe');
  frames.forEach(f => {
    try { /** @type {HTMLIFrameElement} */ (f).contentWindow.postMessage({ type: 'phymathia-theme', theme: t, skin: skin }, '*'); } catch (e) {}
  });
}

// 接收 iframe 的原生主题检测结果：
// 有原生主题机制的走原生切换（不加滤镜）；没有的加滤镜兜底深色化
window.addEventListener('message', function(e) {
  const d = e.data;
  if (!d || d.type !== 'phymathia-theme-native') return;
  const frames = document.querySelectorAll('.viz-iframe, #vizFullscreenIframe');
  for (let i = 0; i < frames.length; i++) {
    if (/** @type {HTMLIFrameElement} */ (frames[i]).contentWindow === e.source) {
      frames[i].classList.toggle('viz-theme-filtered', !d.has);
      break;
    }
  }
});

// ====== 可视化校验：parent 侧判卷（M1） ======
// 阈值即约定口径：能量漂移 >2% fail；声明 model 且周期偏差 >5% warn；NaN/Infinity 采样多发判数值发散 fail
const VIZ_CHECK_DRIFT_FAIL = 0.02;
const VIZ_CHECK_PERIOD_WARN = 0.05;
const VIZ_CHECK_NONFINITE_FAIL = 3;

// 能量分量求和：任一分量非有限记入 nonFinite（数值发散证据）；分量缺失的采样整点跳过
function _vizCheckEnergyTotals(samples) {
  const totals = [];
  let nonFinite = 0;
  for (let i = 0; i < samples.length; i++) {
    const e = samples[i] && samples[i].energy;
    if (!e) continue;
    let sum = 0, bad = false, has = false;
    for (const k in e) {
      const v = Number(e[k]);
      if (!Number.isFinite(v)) { bad = true; break; }
      sum += v; has = true;
    }
    if (bad) { nonFinite++; continue; }
    if (!has) continue;
    totals.push(sum);
  }
  return { totals: totals, nonFinite: nonFinite };
}

// 守恒漂移：(max−min)/|mean|；有效点不足或均值≈0（分量缺失/恒零）返回 null → 跳过守恒项
function _vizCheckComputeDrift(totals) {
  if (!totals || totals.length < 4) return null;
  let max = -Infinity, min = Infinity, sum = 0;
  for (let i = 0; i < totals.length; i++) {
    if (totals[i] > max) max = totals[i];
    if (totals[i] < min) min = totals[i];
    sum += totals[i];
  }
  const mean = sum / totals.length;
  if (!Number.isFinite(mean) || Math.abs(mean) < 1e-12) return null;
  return (max - min) / Math.abs(mean);
}

// 由 KE 分量估测振荡周期：弹簧振子/单摆 KE(t)=C(1−cos2ωt) 以 2 倍频率摆动，
// (KE−mean) 相邻过零间隔 = T/4 → T = 4×平均间隔；过零点线性插值取亚采样精度
// （M0 spike：恒能页精度 ~0.1%；指数漂移序列会被偏置——warn 判定排在守恒通过之后，不受影响）
function _vizCheckEstimatePeriod(samples) {
  const kes = [], ts = [];
  for (let i = 0; i < samples.length; i++) {
    const e = samples[i] && samples[i].energy;
    const ke = e ? Number(e.kinetic) : NaN;
    const t = Number(samples[i] && samples[i].t);
    if (!Number.isFinite(ke) || !Number.isFinite(t)) return null;
    kes.push(ke); ts.push(t);
  }
  if (kes.length < 8) return null;
  let sum = 0;
  for (let i = 0; i < kes.length; i++) sum += kes[i];
  const mean = sum / kes.length;
  const crossings = [];
  for (let i = 1; i < kes.length; i++) {
    const a = kes[i - 1] - mean, b = kes[i] - mean;
    if (a === 0) { crossings.push(ts[i - 1]); continue; }
    if (a * b < 0) crossings.push(ts[i - 1] + (ts[i] - ts[i - 1]) * (0 - a) / (b - a));
  }
  if (crossings.length < 5) return null;
  let gapSum = 0;
  for (let i = 1; i < crossings.length; i++) gapSum += crossings[i] - crossings[i - 1];
  return 4 * (gapSum / (crossings.length - 1));
}

// v1 标准模型表只收两张；「识别为标准模型」由页面声明 model 字段承担，前端不猜
function _vizCheckTheoryPeriod(model, params) {
  const p = params || {};
  const m = Number(p.m), k = Number(p.k), L = Number(p.L), g = Number(p.g);
  if (model === 'spring-mass' && m > 0 && k > 0) return 2 * Math.PI * Math.sqrt(m / k);
  if (model === 'pendulum' && L > 0 && g > 0) return 2 * Math.PI * Math.sqrt(L / g);
  return null;
}

// 判定：数值发散/守恒漂移 → fail；解析解偏差 → warn；其余 → pass；采样不足 → none（无角标）
function _vizCheckVerdict(samples, model, params) {
  if (!samples || samples.length < 4) return { status: 'none', kind: 'none', label: '', detail: '' };
  const agg = _vizCheckEnergyTotals(samples);
  if (agg.nonFinite >= VIZ_CHECK_NONFINITE_FAIL) {
    return { status: 'fail', kind: 'diverge', label: '数值发散 ⚠ 建议重新生成',
      detail: '采样出现 ' + agg.nonFinite + ' 次 NaN/Infinity，模拟已发散' };
  }
  const drift = _vizCheckComputeDrift(agg.totals);
  const driftPct = drift == null ? null : drift * 100;
  if (drift != null && drift > VIZ_CHECK_DRIFT_FAIL) {
    return { status: 'fail', kind: 'drift', label: '守恒漂移 ⚠ 建议重新生成',
      detail: '能量漂移 ' + driftPct.toFixed(1) + '%（阈值 2%）' };
  }
  const theory = _vizCheckTheoryPeriod(model, params);
  const est = _vizCheckEstimatePeriod(samples);
  const periodPct = (theory && est) ? (est - theory) / theory * 100 : null;
  if (periodPct != null && Math.abs(periodPct) > VIZ_CHECK_PERIOD_WARN * 100) {
    return { status: 'warn', kind: 'period', label: '与解析解偏差 ⚠',
      detail: '估测周期 ' + est.toFixed(2) + 's，理论 ' + theory.toFixed(2) + 's（偏差 ' + periodPct.toFixed(1) + '%，阈值 5%）' };
  }
  const parts = [];
  if (driftPct != null) parts.push('能量漂移 ' + driftPct.toFixed(1) + '%');
  if (periodPct != null) parts.push('周期偏差 ' + periodPct.toFixed(1) + '%');
  return { status: 'pass', kind: 'pass', label: '校验通过 ✓', detail: parts.join('，') || '能量守恒' };
}

// 定位角标宿主：卡片 → 工具栏（.viz-actions 前）；全屏 → 顶栏常驻位（显示切换，不移除）
function _vizCheckBadgeFor(iframe) {
  if (iframe.id === 'vizFullscreenIframe') {
    return document.getElementById('vizFullscreenCheckBadge');
  }
  const card = iframe.closest ? iframe.closest('.viz-card') : null;
  if (!card) return null;
  let badge = card.querySelector('.viz-check-badge');
  if (!badge) {
    const actions = card.querySelector('.viz-actions');
    badge = document.createElement('span');
    badge.className = 'viz-check-badge';
    if (actions && actions.parentNode) actions.parentNode.insertBefore(badge, actions);
    else {
      const bar = card.querySelector('.viz-toolbar');
      if (!bar) return null;
      bar.appendChild(badge);
    }
  }
  return badge;
}

function _vizCheckRemoveBadge(badge) {
  if (!badge) return;
  if (badge.id === 'vizFullscreenCheckBadge') badge.style.display = 'none';
  else if (badge.parentNode) badge.parentNode.removeChild(badge);
}

function _vizCheckSetBadge(badge, verdict) {
  badge.className = 'viz-check-badge ' + verdict.status;
  badge.style.display = '';
  badge.textContent = verdict.label;
  badge.title = verdict.detail || '';
  const clickable = verdict.status === 'fail' || verdict.status === 'warn';
  if (clickable) badge.classList.add('clickable');
  badge.onclick = clickable ? function () { _vizCheckRegenerate(verdict, badge); } : null;
}

// 红/黄角标点击：收起全屏 → 按宿主路由重做（2026-09-25 线性主聊天退役，不再发
// 无锚线性请求）。工作流 viz 节点 → 记录重做要求后 runWorkflowNode 原地重生成；
// 消息派生节点 → 以该回答为父开 viz 追问分支；全屏角标/找不到宿主 → 提示到卡片上点。
function _vizCheckRegenerate(verdict, badge) {
  const overlay = document.getElementById('vizFullscreenOverlay');
  if (overlay && overlay.classList.contains('active')) closeVizFullscreen();
  const what = verdict.kind === 'period' ? '与解析解偏差过大'
    : verdict.kind === 'diverge' ? '出现数值发散' : '能量不守恒';
  const text = '重新生成可视化：上次数值实验' + what + '，请检查模型参数与积分步长后重做';
  const card = badge && badge.closest ? badge.closest('.viz-card') : null;
  const nodeEl = card ? card.closest('.graph-node[data-node-id]') : null;
  const nodeId = nodeEl ? nodeEl.dataset.nodeId : '';
  const node = (nodeId && typeof _findGraphNode === 'function') ? _findGraphNode(nodeId) : null;
  if (!node) {
    if (typeof showToast === 'function') showToast('已退出全屏，点击可视化卡片角标重做');
    return;
  }
  if (node.messageIndex >= 0) {
    // T361：消息派生节点以自己为来源开一条工作流追问分支（消息簇链路退役）
    if (typeof window.startQuestionWorkflow === 'function') {
      window.startQuestionWorkflow(text, {
        sourceNodeId: node.id,
        sourcePort: (typeof _branchSourcePort === 'function') ? _branchSourcePort(node, 'followup') : 'out-0',
        queueLabel: '重做可视化',
      });
      return;
    }
  }
  // 工作流 viz 节点：把重做要求写进 requirements（会进入 workflow_context），
  // 强制重跑该节点——工作流失败重试/重生成的既有通道
  node.requirements = text;
  if (typeof runWorkflowNode === 'function') runWorkflowNode(nodeId, true);
  else if (typeof showToast === 'function') showToast('工作流未就绪，请稍后重试');
}

// 接收校验桥回报：sampling → 灰角标「校验中」；result → 三态角标；
// unsupported/采样不足 → 撤角标保持无痕（未声明约定的页面桥自身不回报，同样无角标）
window.addEventListener('message', function (e) {
  const d = e.data;
  if (!d || d.type !== 'phymathia-viz-check') return;
  const frames = document.querySelectorAll('.viz-iframe, #vizFullscreenIframe');
  let iframe = null;
  for (let i = 0; i < frames.length; i++) {
    if (/** @type {HTMLIFrameElement} */ (frames[i]).contentWindow === e.source) { iframe = frames[i]; break; }
  }
  if (!iframe) return;  // 新标签页预览等无 parent 匹配场景：静默
  const badge = _vizCheckBadgeFor(iframe);
  if (!badge) return;
  if (d.status === 'sampling') {
    badge.className = 'viz-check-badge pending';
    badge.style.display = '';
    badge.textContent = '校验中…';
    badge.title = '正在采样页面状态（约 10 秒）';
    badge.onclick = null;
    return;
  }
  if (d.status === 'result') {
    const verdict = _vizCheckVerdict(d.samples || [], d.model, d.params);
    if (verdict.status === 'none') { _vizCheckRemoveBadge(badge); return; }
    _vizCheckSetBadge(badge, verdict);
    return;
  }
  _vizCheckRemoveBadge(badge);  // unsupported（sample 抛错等）：撤「校验中」，保持无角标
});

// ====== 可视化 iframe 划词追问宿主端（2026-12-16） ======
// 桥在 sandbox iframe 内（见 viz-selection-bridge.js）；宿主只按来源定位全屏 iframe，
// 即时算设置与资格应答，并执行追问/查找动作。追问问 Φ 助手（可视化全屏的常驻
// 可视化 Φ），不生成主画布追问分支。
// 2026-12-16 用户拍板：主页面（及节点全屏）里的可视化卡片不再提供划词，卡片挂载时
// 由 _vizMountSrcdoc 剥掉划词桥，只有可视化全屏与新窗口预览保留。
function _vizSelIframeInfo(source) {
  if (!source) return null;
  const fs = /** @type {HTMLIFrameElement|null} */ (document.getElementById('vizFullscreenIframe'));
  if (fs && fs.contentWindow === source) {
    const overlay = document.getElementById('vizFullscreenOverlay');
    const vizId = (overlay && overlay.dataset && overlay.dataset.vizId) || '';
    return { scope: 'fullscreen', vizId: vizId, owner: (vizId && _vizOwner[vizId]) || null, iframe: fs };
  }
  return null;
}

function _vizSelToast(msg) {
  if (typeof showToast === 'function') { try { showToast(msg); } catch (e) {} }
}

// 划词追问（2026-12-16 用户拍板）：问 Φ 助手，不生成主画布追问分支。
// 本处有常驻可视化 Φ（可视化全屏）→ 直接问它（vizPhiAskSelection），固定走答疑链
// 只答疑不改图。主页面卡片不再提供划词，不再回落主页面 Φ 面板。
// 只读/关闭/按钮名单由 cfg 拦；Φ 忙碌由 viz Φ 返回 'busy' 提示稍候，不排队。
function _vizSelRunFollowup(info, text, cfg) {
  if (!cfg || !cfg.enabled || cfg.readonly || !cfg.actions.followup || !cfg.canFollow) return;
  const q = String(text || '').trim();
  if (!q) return;
  const _askSel = /** @type {any} */ (window).vizPhiAskSelection;
  if (info && info.iframe && typeof _askSel === 'function') {
    const r = _askSel(info.iframe, q);
    if (r === 'ok' || r === 'readonly') return;
    if (r === 'busy') { _vizSelToast('Φ 正在回答上一条，请稍候'); return; }
  }
  _vizSelToast('Φ 助手暂不可用');
}

function _vizSelRunSearch(text, cfg) {
  if (!cfg || !cfg.enabled || !cfg.actions.search || !cfg.canSearch) return;
  const q = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const overlay = document.getElementById('vizFullscreenOverlay');
  if (overlay && overlay.classList && overlay.classList.contains('active') && typeof closeVizFullscreen === 'function') {
    closeVizFullscreen();
  }
  if (typeof openGraphSearchPanel !== 'function') { _vizSelToast('搜索面板未就绪'); return; }
  openGraphSearchPanel();
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('graphSearchInput'));
  if (input) input.value = q;
  if (typeof graphSearchInputChanged === 'function') graphSearchInputChanged(q);
}

window.addEventListener('message', function (e) {
  const d = e && e.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'phymathia-viz-sel-query') {
    const info = _vizSelIframeInfo(e.source);
    if (!info) return;
    const cfg = _vizSelectionHostConfig(info.scope);
    try { /** @type {any} */ (e.source).postMessage({ type: 'phymathia-viz-sel-cfg', seq: d.seq, cfg: cfg }, '*'); } catch (err) {}
    return;
  }
  if (d.type === 'phymathia-viz-sel-action') {
    const info = _vizSelIframeInfo(e.source);
    if (!info) return;
    const cfg = _vizSelectionHostConfig(info.scope);
    if (!cfg.enabled) return;
    if (d.action === 'followup') _vizSelRunFollowup(info, d.text, cfg);
    else if (d.action === 'search') _vizSelRunSearch(d.text, cfg);
    return;
  }
  // 预览页转发的动作（预览页同源，但 opener 可能是主应用或查看器）：
  // 2026-12-16 起追问留在预览页问本处常驻可视化 Φ，只有「查找」还转发回主页面。
  if (d.type === 'phymathia-viz-preview-action') {
    try { if (!e.origin || e.origin !== location.origin) return; } catch (err) { return; }
    if (!e.source || e.source === window || !_vizPreviewWin || _vizPreviewWin.closed || e.source !== _vizPreviewWin) return;
    const cfg = _vizSelectionHostConfig('preview');
    if (!cfg.enabled) return;
    if (d.action === 'search') _vizSelRunSearch(d.text, cfg);
  }
});


// 延迟挂载 viz iframe（DOM 插入后调用）。
// T375（2026-10-23）：loading="lazy" 拦不住 srcdoc——旧版会话恢复时全部可视化
// 一进页面就各自执行脚本并参与首屏布局（实测 82 节点会话：4 个 iframe 共 4,475
// 节点、脚本合计 ≈140ms，一条 466ms 长任务在恢复段）。改为 IntersectionObserver
// 门控：iframe 进视口（rootMargin 400px 预载，同 KaTeX 观察器先例）才写 srcdoc，
// 之前只留 data-viz-pending 占位壳（styles-panels.css 给轻提示）。序列化场景
// （openNodeNewWindow 的离屏 holder 永不进视口）传 {force:true} 立即挂载；
// 无 IntersectionObserver 的环境回退立即挂载，行为同旧版。全屏/复制/新标签页
// 都走 _vizStore，不依赖 iframe 是否已挂载。
let _vizMountObserver = null;
const _VIZ_MOUNT_ROOT_MARGIN = '400px 0px';
function _vizMountSrcdoc(iframe) {
  let html = _vizStore[iframe.getAttribute('data-viz-id')];
  // 2026-12-16 用户拍板：主页面/节点全屏里的可视化卡片不提供划词——_vizStore 里仍
  // 保留划词桥（可视化全屏与新窗口预览直接用成品），卡片挂载时剥掉，卡片 iframe 里
  // 既不弹浮条也不拦截复制。
  if (html && typeof _VIZ_SELECTION_BRIDGE === 'string' && _VIZ_SELECTION_BRIDGE) {
    html = html.split(_VIZ_SELECTION_BRIDGE).join('');
  }
  // 载入完成后再补一次主题/家族消息：主题可能在 iframe 等待进视口期间已经切换，
  // 而 srcdoc 里烘焙的是生成时的那一套；沙箱 origin 读不到父页 data-theme。
  // 用元素扩展属性记绑定状态（不碰 dataset：单测桩对象没有 DOM 属性面）。
  if (typeof syncVizThemes === 'function' && iframe.addEventListener && !iframe.__vzThemeReplay) {
    iframe.__vzThemeReplay = 1;
    iframe.addEventListener('load', function () { syncVizThemes(); });
  }
  if (html) iframe.srcdoc = html;
  iframe.removeAttribute('data-viz-id');
  iframe.removeAttribute('data-viz-pending');
}
function _initVizIframes(container, opts) {
  const iframes = (container || document).querySelectorAll('iframe[data-viz-id]');
  // 常驻 Φ（2026-12-13，第 2.5 期）：卡片插入后立刻挂载，不等 MutationObserver
  // 下一帧。离屏序列化 holder（openNodeNewWindow）不挂——那份 DOM 不是活页面。
  if (typeof window !== 'undefined' && typeof window.vizPhiMountWithin === 'function' && !(opts && opts.force)) {
    try { window.vizPhiMountWithin(container || document); } catch (e) { /* 助手缺席不影响可视化 */ }
  }
  if ((opts && opts.force) || typeof IntersectionObserver !== 'function') {
    iframes.forEach(_vizMountSrcdoc);
    return;
  }
  if (!_vizMountObserver) {
    _vizMountObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        _vizMountObserver.unobserve(en.target);
        _vizMountSrcdoc(en.target);
      });
    }, { rootMargin: _VIZ_MOUNT_ROOT_MARGIN });
  }
  iframes.forEach(function (iframe) {
    iframe.setAttribute('data-viz-pending', '1');
    _vizMountObserver.observe(iframe);
  });
}

// 全屏浮层懒创建：主应用 index.html 自带该 DOM，查看器/单文件网页没有——
// 缺了就按同样结构现建（样式来自 styles-panels.css，查看器包里同样进包），
// 否则全屏按钮在查看器里点了直接 null.srcdoc 报错（用户单文件实测踩过）
function _ensureVizFullscreenOverlay() {
  let overlay = document.getElementById('vizFullscreenOverlay');
  if (overlay) {
    // 第 2.5 期（2026-12-13）：全屏顶栏不再放 Φ/◎，常驻 Φ 由 viz-phi.js 挂到
    // 浮层右下角；这里只保证浮层结构存在。
    return overlay;
  }
  overlay = document.createElement('div');
  overlay.className = 'viz-fullscreen-overlay';
  overlay.id = 'vizFullscreenOverlay';
  overlay.innerHTML = '<div class="viz-fullscreen-bar aurora-glass aurora-glass--panel">'
    + '<span class="viz-fullscreen-title" id="vizFullscreenTitle">交互式可视化</span>'
    + '<span class="viz-check-badge" id="vizFullscreenCheckBadge" style="display:none"></span>'
    + '<button class="viz-fullscreen-close" aria-label="退出全屏" onclick="closeVizFullscreen()">× 退出全屏</button>'
    + '</div>'
    + '<iframe class="viz-fullscreen-iframe" id="vizFullscreenIframe" sandbox="allow-scripts"></iframe>';
  document.body.appendChild(overlay);
  return overlay;
}

function toggleVizFullscreen(vizId) {
  const html = _vizStore[vizId];
  if (!html) return;
  const overlay = _ensureVizFullscreenOverlay();
  const iframe = /** @type {HTMLIFrameElement & { __vzThemeReplay?: number } | null} */ (document.getElementById('vizFullscreenIframe'));
  // 全屏 iframe 每次重载都补发当前主题/家族（见 _vizMountSrcdoc 同因）。
  if (typeof syncVizThemes === 'function' && iframe.addEventListener && !iframe.__vzThemeReplay) {
    iframe.__vzThemeReplay = 1;
    iframe.addEventListener('load', function () { syncVizThemes(); });
  }
  iframe.srcdoc = html;
  overlay.dataset.vizId = vizId;
  overlay.dataset.convKey = (_vizConvKey[vizId] || (_vizOwner[vizId] && _vizOwner[vizId].convKey) || '');
  overlay.classList.add('active');
  if (typeof window.vizPhiFullscreenOpened === 'function') window.vizPhiFullscreenOpened();
}

function closeVizFullscreen() {
  const overlay = document.getElementById('vizFullscreenOverlay');
  if (!overlay) return;
  const iframe = /** @type {HTMLIFrameElement|null} */ (document.getElementById('vizFullscreenIframe'));
  overlay.classList.remove('active');
  delete overlay.dataset.vizId;
  iframe.srcdoc = '';
  if (typeof window.vizPhiClosePanel === 'function') window.vizPhiClosePanel();
  if (typeof window.vizPhiSyncMounts === 'function') window.vizPhiSyncMounts();
}

function copyVizCode(vizId) {
  const html = _vizStore[vizId];
  if (!html) return;
  const ok = () => { if (typeof showToast === 'function') showToast('已复制可视化源码到剪贴板'); };
  const fallback = () => {
    // file:// 下 navigator.clipboard 不可用（用户单文件实测静默失败）——退回 execCommand
    try {
      const ta = document.createElement('textarea');
      ta.value = html;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      const done = document.execCommand('copy');
      ta.remove();
      if (typeof showToast === 'function') showToast(done ? '已复制可视化源码到剪贴板' : '复制失败：请用「新窗口」打开后手动复制');
    } catch (e) {
      if (typeof showToast === 'function') showToast('复制失败：请用「新窗口」打开后手动复制');
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(html).then(() => {
      ok();
      // 简易提示
      // 按钮已改纯图标（无中文文字），反馈换成图标切换：copy → check 一闪
      const btn = /** @type {HTMLElement|null} */ (document.querySelector('#' + vizId + ' .viz-btn[title="复制源码"]'));
      if (btn) {
        const orig = btn.innerHTML;
        btn.innerHTML = UI_ICON_SVG.check;
        btn.title = '已复制';
        setTimeout(() => { btn.innerHTML = orig; btn.title = '复制源码'; }, 1500);
      }
    }, fallback);
  } else {
    fallback();
  }
}

// ---- 新窗口单实例（2026-12-14）：辅助 ----
// 本次会话里开过的预览页是否还活着、且仍停在预览页（被用户导航走就不算）。
function _vizPreviewLiveWindow() {
  const win = _vizPreviewWin;
  if (!win) return null;
  try {
    if (win.closed) return null;
    if (String(win.location.pathname || '').indexOf('viz-preview.html') < 0) return null;
    return win;
  } catch (e) {
    return null;  // 跨域读不到：已不是我们的预览页
  }
}

// 复用「主页面刷新过」的标签页时给内容留的一次性令牌。
// 走原生存储（_RAW_LS）：账号垫片的前缀由预览页 head 无从得知，这段交接不属账号数据。
function _vizPreviewRawStorage() {
  try { if (typeof _RAW_LS !== 'undefined' && _RAW_LS) return _RAW_LS; } catch (e) {}
  try { return localStorage; } catch (e) { return null; }
}

// 618（2026-12-16）：查看器把 sessionStorage 换成内存门面（只读护栏），直接写
// sessionStorage 的内容到不了新标签页克隆到的真实存储，预览页拿到空内容恒空白。
// viewer-shims.js 暴露原生 sessionStorage 专供这次性交接；主应用没有该属性，仍走
// 正常 sessionStorage。
function _vizPreviewSessionStorage() {
  try {
    // @ts-ignore
    if (typeof window !== 'undefined' && window.__utopiaRealSessionStorage) return window.__utopiaRealSessionStorage;
  } catch (e) {}
  try { return sessionStorage; } catch (e) { return null; }
}

function _vizPreviewStashPayload(payload) {
  const store = _vizPreviewRawStorage();
  if (!store) return '';
  const token = 'pv' + Date.now().toString(36) + (++_vizPreviewPayloadSeq).toString(36)
    + Math.random().toString(36).slice(2, 6);
  const key = VIZ_PREVIEW_PAYLOAD_PREFIX + token;
  try {
    store.setItem(key, JSON.stringify(payload));
  } catch (e) {
    return '';  // 配额满/禁用：退回 _blank + sessionStorage（老通道）
  }
  // 预览页读完即删；弹窗被拦/加载失败时这里兜底清掉，别在存储里留垃圾
  setTimeout(() => { try { store.removeItem(key); } catch (e2) {} }, 60000);
  return token;
}

function openVizNewTab(vizId) {
  const html = _vizStore[vizId];
  if (!html) return;
  // 隐式画像：主动打开可视化 = 具象/例子侧偏好信号
  if (typeof window.reportProfileEvent === 'function') window.reportProfileEvent('visualize');
  // file:// 单文件场景：没有 /viz-preview.html 可跳，也没有可提权的站点 origin
  // （blob 继承 null origin），直接 Blob URL 打开是安全的
  if (location.protocol === 'file:') {
    try {
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      const win = window.open(url, '_blank');
      if (!win) {
        if (typeof showToast === 'function') showToast('浏览器拦截了弹出窗口，请允许弹窗后重试');
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      if (typeof showToast === 'function') showToast('新窗口打开失败');
    }
    return;
  }
  // 2026-12-14：新窗口跟随主应用「当前」深浅 + 风格家族（与全屏一致）。
  // URL 带上 theme + skin，预览页 head 优先用它定首帧；之后主应用切主题/换家族由
  // 预览页的 storage 事件实时同步。真相源与全屏的 syncVizThemes() 同源：
  // vizThemeCurrentTheme() / vizThemeCurrentSkin()（viz-theme.js）。
  // 查看器/快照页（没有 .app-container）不传 skin：那里没有「当前风格家族」概念，
  // 不能拿浏览器 localStorage 里的家族把快照烘焙的 data-vz-skin 覆盖掉。
  const t = (typeof vizThemeCurrentTheme === 'function') ? vizThemeCurrentTheme() : 'dark';
  const inMainApp = (function () {
    try { return !!document.querySelector('.app-container'); } catch (e) { return false; }
  })();
  const s = (inMainApp && typeof vizThemeCurrentSkin === 'function')
    ? vizThemeCurrentSkin(t) : '';
  // 第 3 期跨窗口写回：预览页要知道改完的 HTML 该写回哪条回答（timestamp）。
  // 归属信息丢了不影响预览/答疑，只是无法把改动交回主页面。
  const owner = (typeof _vizOwner !== 'undefined' && _vizOwner) ? _vizOwner[vizId] : null;
  const ownerInfo = {
    vizId: String(vizId || ''),
    timestamp: String((owner && owner.timestamp) || ''),
    moduleKey: String((owner && owner.moduleKey) || ''),
    convKey: String(_vizConvKey[vizId] || (owner && owner.convKey) || ''),
  };
  const selCfg = (typeof _vizSelectionPreviewConfig === 'function') ? _vizSelectionPreviewConfig() : null;
  let url = '/viz-preview.html?theme=' + encodeURIComponent(t);
  if (s) url += '&skin=' + encodeURIComponent(s);

  // ① 已有预览页（本次会话开过、窗口引用还在）：不再开标签页，直接把内容推过去。
  // 只对主应用生效——查看器是只读产物，不持有可复用的预览窗引用，保持另开新标签页。
  const live = inMainApp ? _vizPreviewLiveWindow() : null;
  if (live) {
    try {
      live.postMessage({
        type: 'phymathia-viz-preview-load',
        html: String(html),
        owner: ownerInfo,
        theme: t,
        skin: s,
        selection: selCfg,
      }, location.origin);
      try { live.focus(); } catch (e2) { /* 浏览器可能不允许跨标签页 focus */ }
      if (typeof showToast === 'function') showToast('已在预览标签页中打开');
      return;
    } catch (e) { /* 推送失败：继续走命名窗口复用 */ }
  }

  // 内容经 sessionStorage 交给同源预览页，在 sandbox iframe 内渲染。
  // 不要退回 Blob URL 直接打开：Blob 文档继承主站 origin，AI 生成的脚本
  // 将能读取 localStorage 明文密钥并调用全部 /api/*（XSS 提权链）。
  const sessionStore = _vizPreviewSessionStorage();
  if (!sessionStore) {
    if (typeof showToast === 'function') showToast('可视化内容过大，无法在新窗口打开');
    return;
  }
  try {
    sessionStore.setItem('phymathia_viz_preview', html);
    sessionStore.setItem('phymathia_viz_preview_owner', JSON.stringify(ownerInfo));
    if (selCfg) sessionStore.setItem('phymathia_viz_preview_selection', JSON.stringify(selCfg));
  } catch (e) {
    if (typeof showToast === 'function') showToast('可视化内容过大，无法在新窗口打开');
    return;
  }
  // ② 主页面刷新过（窗口引用丢了）也要复用标签页：内容放一次性令牌，预览页按 ?pt= 认领。
  const token = inMainApp ? _vizPreviewStashPayload({
    html: String(html),
    owner: ownerInfo,
    theme: t,
    skin: s,
    selection: selCfg,
  }) : '';
  if (token) url += '&pt=' + token;
  // 命名窗口：同名标签页存在时浏览器直接导航并切过去（不再 _blank 多开）。
  // 令牌拿不到（配额满/禁用）或查看器来源时退回 _blank：没有内容交接，复用只会打开空白预览。
  const win = (inMainApp && token)
    ? window.open(url, VIZ_PREVIEW_WINDOW_NAME)
    : window.open(url, '_blank');
  if (win) _vizPreviewWin = win;
  if (!win) {
    try { sessionStore.removeItem('phymathia_viz_preview'); } catch (e2) {}
    if (typeof showToast === 'function') showToast('浏览器拦截了弹出窗口，请允许弹窗后重试');
  }
}

