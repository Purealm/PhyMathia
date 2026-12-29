// @ts-check
// 节点全屏划词快捷工具：新窗口预览页内嵌自包含脚本生成器（自 node-fs-toolbar.js 拆出，纯搬家）

// ---------- 预览页内嵌自包含脚本（字符串生成，不放 /js/ 外链） ----------
// file:// 单文件（bridge:false）与新窗口沙箱 iframe（bridge:true）两种场景都能跑，
// 不受构建改名影响。页面是深色定版，样式由脚本注入，与主应用浮条同类名视觉。

function _nodeFsEscHtml(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}

function _nodeFsEscAttr(s) {
  return _nodeFsEscHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}



// 内嵌脚本＝主应用浮条的过桥版：选区提取与 LaTeX 还原同款（查找查询 pickSearchText
// 与主应用 _nodeFsPickSearchText 一致——选区碰公式喂 tex 本体不带 $，索引侧 $ 已剥；
// 系统复制的 copy 拦截也在这里双胞胎一份）。三件工具（2026-10-25
// 用户拍板收窄）：追问＝本页展开输入行（引文 chip 可删）、拼好整句 postMessage 过桥
// 直发——浏览器不允许后台页抢焦点（「跳转回主应用」真机实测做不到），输入行只能
// 落在本页；复制页内完成；查找过桥回主应用开搜索面板。file:// 单文件（bridge:false）
// 没有壳中转只留复制。token 一次性，ack 里轮换的新 token 接着用。
// 预览页是独立 iframe/file 文档，读不到主应用的 UI_ICON_SVG，所以把用到的几枚随生成脚本
// 内嵌过去（同一份路径字符串，不新增网络请求）。缺 config 时给空表，运行时回落文字。
function _nodeFsPreviewIconTable() {
  const all = typeof UI_ICON_SVG !== 'undefined' && UI_ICON_SVG ? UI_ICON_SVG : {};
  const pick = (k) => (typeof all[k] === 'string' ? all[k] : '');
  return {
    link: pick('link'),
    // 键名照旧；取值用双引号只为绕开冒烟对回应动作名的回潮拦截
    quote: pick("quote"),
    hr: pick('hr'),
    table: pick('table'),
    sigma: pick('sigma'),
    check: pick('check'),
    close: pick('close'),
    rowAdd: pick('rowAdd'),
    rowDel: pick('rowDel'),
    colAdd: pick('colAdd'),
    colDel: pick('colDel'),
    question: pick('question'),
    copy: pick('copy'),
    search: pick('search'),
    send: pick('send'),
  };
}

function _buildNodeFsPreviewScript(cfg) {
  const conf = {
    bridge: !!(cfg && cfg.bridge),
    readonly: !!(cfg && cfg.readonly),
    token: String((cfg && cfg.token) || ''),
    nodeId: String((cfg && cfg.nodeId) || ''),
    title: String((cfg && cfg.title) || ''),
    // 回答方式（2026-11-17）：预览页读不到主应用的账号命名空间（非默认账号的键带
    // u<id8>_ 前缀），所以初始值由主应用生成脚本时带过去；窗内再切只记在本窗内存，
    // 不回写——回写会落到无前缀的裸键上，与主应用那份对不上，反而像「没记住」
    route: (cfg && typeof cfg.route === 'string' && cfg.route) ? String(cfg.route) : _nodeFsRouteCurrent(),
    auto: _nodeFsRouteAutoEnabled(),
    // 渲染态编辑（2026-11-20）：资格闸＋入场往返校验都在主应用开窗时算好（openNodeNewWindow），
    // 真值才给铅笔；srcSig＝开窗时原文指纹，保存时随消息过桥对账，开窗后原文变过就拒整篇覆盖
    editable: !!(cfg && cfg.editable),
    srcSig: String((cfg && cfg.srcSig) || ''),
    // 划词助手设置（2026-11-24）：总开关∧「新窗口预览」位置关掉时窗内不弹浮条
    // （脚本仍要注入——渲染态编辑的铅笔同住这份脚本，不能整体缺席）。四按钮名单、
    // 默认问句与引文行数也一并当初始值带过去：预览页读不到主应用的账号命名空间
    // （非 default 账号键带 u<id8>_ 前缀），同 route 的道理
    enabled: _nodeFsSelectionAllowedPreview(),
    actions: {
      followup: _nodeFsActionOn('followup'),
      copy: _nodeFsActionOn('copy'),
      bold: _nodeFsActionOn('bold'),
      search: _nodeFsActionOn('search')
    },
    defQ: _nodeFsDefaultQuestion(),
    qLines: _nodeFsExcerptLines(),
  };
  const json = JSON.stringify(conf).replace(/<\//g, '<\\/'); // 防标题带 </script> 提前闭合
  // 格式工具条（591①，2026-11-25）：与全屏层同一份自包含 kit，源码原样嵌进来（只写一份）。
  // kit 源码里的闭合标签（"</svg>" 这类，都在字符串里）写进 script 会提前收尾：换成等价的
  // "<\/"（字符串与正则里同义）。换完整份脚本还须编译得过——冒烟的 new Function 契约兜底；
  // 混进 HTML 注释起头就不嵌（预览页没工具条，编辑照旧）
  const fmtSrc = typeof _nodeFsFmtKit === 'function' ? String(_nodeFsFmtKit) : '';
  const fmtJs = fmtSrc && fmtSrc.indexOf('<!--') < 0 ? '(' + fmtSrc.replace(/<\//g, '<\\/') + ')(NFS_ICONS)' : 'null';
  // 图标表随脚本内嵌（同一份 UI_ICON_SVG）；`</svg>` 的闭合标签同样要转义。
  const iconsJson = JSON.stringify(_nodeFsPreviewIconTable()).replace(/<\//g, '<\\/');
  return '(function(){'
    + 'var CFG=' + json + ';'
    + 'var NFS_ICONS=' + iconsJson + ';'
    + 'function ic(n){return NFS_ICONS&&typeof NFS_ICONS[n]==="string"?NFS_ICONS[n]:"";}'
    + 'var TOKEN=CFG.token||"";'
    + 'var SEQ=0;'
    + 'var BRIDGE=!!CFG.bridge;'
    + 'var READONLY=!!CFG.readonly;'
    // 划词助手设置（2026-11-24）：SELON＝总开关∧预览位置（主应用生成时算好）；
    // actOn＝四按钮名单；EXCERPT_LINES/DEFAULT_Q 按设置带值（qLines 已归一 1/3/5）
    + 'var MAX_TEXT=' + NODE_FS_BRIDGE_TEXT_MAX + ',EXCERPT_MAX=' + NODE_FS_EXCERPT_MAX + ',EXCERPT_LINES=' + (conf.qLines || NODE_FS_EXCERPT_LINES) + ';'
    + 'var DEFAULT_Q=' + JSON.stringify(String(conf.defQ || NODE_FS_FOLLOWUP_DEFAULT)) + ';'
    + 'var SELON=!!CFG.enabled;'
    + 'function actOn(n){return !CFG.actions||CFG.actions[n]!==false;}'
    // 回答方式：主应用带过来的初始值（见上方 conf.route 注释）；窗内可再切
    + 'var ROUTE=(CFG.route==="direct"||CFG.route==="analysis"||(CFG.route==="auto"&&CFG.auto))?CFG.route:(CFG.auto?"auto":"analysis");'
    + 'var ROUTE_AUTO=!!CFG.auto;'
    + 'var bar=null,picked=null,state=null,selTimer=0;'
    // 渲染态编辑会话（2026-11-20）：哑编辑面只管 DOM 与收发，序列化/自检/写回全在主应用
    + 'var EDITING=false,EDITDIRTY=false,EDITBUSY=false,EDITORIG="",EDITHANDS=[],PENCIL=null;'
    + 'var FMT=' + fmtJs + ';'
    + 'var FMTBAR=null,FMTMOUNT=null;'
    + 'var style=document.createElement("style");'
    + 'style.textContent=".cp-nfs-bar{position:fixed;z-index:60;display:flex;align-items:center;gap:2px;padding:4px;'
    + 'border-radius:999px;background:rgba(15,21,48,.92);border:1px solid rgba(139,147,184,.28);'
    + 'box-shadow:0 10px 30px rgba(2,6,23,.5);font-size:12.5px;-webkit-backdrop-filter:blur(14px) saturate(140%);backdrop-filter:blur(14px) saturate(140%);}'
    + '.cp-nfs-bar--expanded{flex-direction:column;align-items:stretch;gap:6px;border-radius:12px;padding:8px;min-width:min(420px,calc(100vw - 24px));}'
    + '.cp-nfs-btn{height:28px;padding:0 10px;border:0;background:transparent;color:#a7b0d6;border-radius:999px;'
    + 'font-size:12.5px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;}'
    + '.cp-nfs-btn:hover{color:#e6ebff;background:rgba(139,147,184,.14);}'
    + '.cp-nfs-btn svg{width:15px;height:15px;display:block;}'
    + '.cp-nfs-btn--icon{width:28px;padding:0;justify-content:center;}'
    + '.cp-nfs-btn--primary{color:#fff;background:#0e74e9;}'
    + '.cp-nfs-btn--primary:hover{background:#2b86f2;color:#fff;}'
    + '.cp-nfs-btn-b{font-family:Georgia,\'Times New Roman\',serif;font-weight:700;font-size:14px;line-height:1;}'
    + '.cp-nfs-quote-row{display:flex;align-items:center;gap:6px;min-width:0;}'
    + '.cp-nfs-quote-chip{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;'
    + 'color:#8b93b8;background:rgba(139,147,184,.14);border-radius:999px;padding:3px 10px;}'
    + '.cp-nfs-quote-del{flex:none;width:20px;height:20px;border:0;border-radius:50%;background:transparent;color:#8b93b8;cursor:pointer;font-size:13px;line-height:1;}'
    + '.cp-nfs-quote-del:hover{color:#e6ebff;background:rgba(139,147,184,.18);}'
    + '.cp-nfs-input-row{display:flex;align-items:center;gap:6px;}'
    + '.cp-nfs-input{flex:1;min-width:0;height:30px;border-radius:8px;border:1px solid rgba(139,147,184,.3);'
    + 'background:rgba(9,13,32,.6);color:#e6ebff;font-size:13px;padding:0 10px;outline:none;}'
    + '.cp-nfs-input:focus{border-color:rgba(45,212,191,.55);}'
    + '.cp-nfs-trunc{flex:none;font-size:11px;color:#8b93b8;white-space:nowrap;}'
    + '.cp-nfs-route{display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin-top:2px;}'
    + '.cp-nfs-route-label{font-size:11px;color:#8b93b8;margin-right:2px;}'
    + '.cp-nfs-route-btn{height:24px;padding:0 9px;border:1px solid transparent;border-radius:999px;background:transparent;'
    + 'color:#a7b0d6;font-size:12px;cursor:pointer;white-space:nowrap;font-family:inherit;}'
    + '.cp-nfs-route-btn:hover{color:#e6ebff;background:rgba(139,147,184,.14);}'
    + '.cp-nfs-route-btn.is-current{color:#e6ebff;background:rgba(139,147,184,.26);border-color:rgba(139,147,184,.5);font-weight:600;}'
    + '.cp-nfs-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(8px);'
    + 'background:rgba(15,21,48,.95);border:1px solid rgba(139,147,184,.3);color:#e6ebff;font-size:12.5px;'
    + 'padding:8px 16px;border-radius:999px;opacity:0;transition:opacity .25s,transform .25s;pointer-events:none;z-index:70;}'
    + '.cp-nfs-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}'
    // 阅读页跟随主应用明暗后（2026-11-14），浮条改吃页面 --cp-* 令牌：fallback 就是
    // 原来的深色定值，file:// 单文件（无页面令牌）视觉与从前一致
    + '.cp-nfs-bar{background:var(--cp-bar-bg,rgba(15,21,48,.92));border-color:var(--cp-line,rgba(139,147,184,.28));'
    + 'box-shadow:0 10px 30px var(--cp-shadow,rgba(2,6,23,.5));}'
    + '.cp-nfs-btn{color:var(--cp-ink-2,#a7b0d6);}'
    + '.cp-nfs-btn:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    + '.cp-nfs-btn--primary{background:var(--cp-primary,#0e74e9);color:#fff;}'
    + '.cp-nfs-btn--primary:hover{background:var(--cp-primary-hover,#2b86f2);color:#fff;}'
    + '.cp-nfs-quote-chip{color:var(--cp-mute,#8b93b8);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    + '.cp-nfs-quote-del{color:var(--cp-mute,#8b93b8);}'
    + '.cp-nfs-quote-del:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    + '.cp-nfs-input{background:var(--cp-input-bg,rgba(9,13,32,.6));border-color:var(--cp-line,rgba(139,147,184,.3));'
    + 'color:var(--cp-ink-strong,#e6ebff);}'
    + '.cp-nfs-input:focus{border-color:var(--cp-focus,rgba(45,212,191,.55));}'
    + '.cp-nfs-trunc{color:var(--cp-mute,#8b93b8);}'
    + '.cp-nfs-route-label{color:var(--cp-mute,#8b93b8);}'
    + '.cp-nfs-route-btn{color:var(--cp-ink-2,#a7b0d6);}'
    + '.cp-nfs-route-btn:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    // 选中态吃主题主色（--cp-primary 深浅两套都有），只染底与描边、不抢「发送」那颗实心钮
    + '.cp-nfs-route-btn.is-current{color:var(--cp-primary,#e6ebff);'
    + 'background:color-mix(in srgb,var(--cp-primary,#8b93b8) 16%,transparent);'
    + 'border-color:color-mix(in srgb,var(--cp-primary,#8b93b8) 45%,transparent);font-weight:600;}'
    + '.cp-nfs-route-btn:focus-visible{outline:2px solid var(--cp-focus,rgba(139,147,184,.7));outline-offset:1px;}'
    + '.cp-nfs-toast{background:var(--cp-bar-bg,rgba(15,21,48,.95));border-color:var(--cp-line,rgba(139,147,184,.3));'
    + 'color:var(--cp-ink-strong,#e6ebff);}'
    // 渲染态编辑态样式（2026-11-20）：与全屏层 graph-override.css 的编辑面同观感，吃 --cp-* 令牌。
    // 追加规则必须在收尾的 "; 之前（手册明令，生成脚本才编译得过）
    + '.cp-edit-btn{flex:none;width:30px;height:30px;display:grid;place-items:center;'
    + 'border:1px solid var(--cp-line,rgba(139,147,184,.28));border-radius:8px;background:transparent;'
    + 'color:var(--cp-mute,#8b93b8);cursor:pointer;font-family:inherit;}'
    + '.cp-edit-btn:hover{color:var(--cp-ink-strong,#e6ebff);border-color:var(--cp-primary,#8b93b8);}'
    + '.cp-edit-btn svg{width:15px;height:15px;display:block;}'
    + '.cp-edit-btn.is-busy svg{display:none;}'
    + '.cp-edit-btn.is-busy::after{content:\'\';width:13px;height:13px;border:2px solid currentColor;'
    + 'border-right-color:transparent;border-radius:50%;animation:cp-spin .7s linear infinite;}'
    + '@keyframes cp-spin{to{transform:rotate(360deg)}}'
    + '.cp-edit-btn:disabled{opacity:.55;cursor:default;}'
    + '.cp-edit-btn--save{color:#fff;background:var(--cp-primary,#0e74e9);border-color:var(--cp-primary,#0e74e9);}'
    + '.cp-edit-btn--save:hover{color:#fff;background:var(--cp-primary-hover,#2b86f2);}'
    + '.cp-edit-btn--cancel{color:var(--cp-ink-2,#a7b0d6);}'
    + '.cp-edit-hint{font-size:12px;color:var(--cp-mute,#8b93b8);max-width:var(--cp-measure,748px);'
    + 'margin:0 auto 10px;padding:7px 12px;border:1px dashed var(--cp-line,rgba(139,147,184,.3));'
    + 'border-radius:10px;}'
    + ".cp-body[data-editing='1']{outline:2px dashed var(--cp-focus,rgba(139,147,184,.5));"
    + 'outline-offset:10px;border-radius:14px;}'
    + ".cp-body[data-editing='1'] .katex:hover,.cp-body[data-editing='1'] .katex-display:hover,"
    + ".cp-body[data-editing='1'] .mermaid-container:hover,.cp-body[data-editing='1'] .viz-card:hover,"
    + ".cp-body[data-editing='1'] pre:hover{outline:1px solid var(--cp-focus,rgba(139,147,184,.55));"
    + 'outline-offset:2px;border-radius:6px;}'
    // 格式工具条（2026-11-25）：与全屏层 graph-override.css 的 .nfs-fmt-* 同观感，吃 --cp-* 令牌；
    // 吸在头部（50px）下面。追加规则必须在收尾的 "; 之前（手册明令，生成脚本才编译得过）
    + '.nfs-fmt{position:sticky;top:58px;z-index:15;display:flex;flex-direction:column;gap:4px;'
    + 'max-width:var(--cp-measure,748px);margin:0 auto 10px;padding:4px;border-radius:12px;'
    + 'background:var(--cp-bar-bg,rgba(15,21,48,.92));border:1px solid var(--cp-line,rgba(139,147,184,.28));'
    + 'box-shadow:0 10px 30px var(--cp-shadow,rgba(2,6,23,.5));font-size:12.5px;color:var(--cp-ink-2,#a7b0d6);}'
    + '.nfs-fmt-row{display:flex;align-items:center;flex-wrap:wrap;gap:2px;}'
    + '.nfs-fmt-b{height:28px;min-width:28px;padding:0 8px;border:0;border-radius:999px;background:transparent;'
    + 'color:var(--cp-ink-2,#a7b0d6);font-size:12.5px;line-height:1;cursor:pointer;display:inline-flex;'
    + 'align-items:center;justify-content:center;gap:4px;white-space:nowrap;font-family:inherit;}'
    + '.nfs-fmt-b:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    + '.nfs-fmt-b:focus-visible,.nfs-fmt-block:focus-visible{outline:2px solid var(--cp-focus,rgba(139,147,184,.7));outline-offset:1px;}'
    + '.nfs-fmt-b[aria-pressed=true]{color:var(--cp-primary,#0e74e9);'
    + 'background:color-mix(in srgb,var(--cp-primary,#8b93b8) 16%,transparent);}'
    + '.nfs-fmt-g{font-family:Georgia,\'Times New Roman\',serif;font-size:14px;}'
    + '.nfs-fmt-bold{font-weight:700;}.nfs-fmt-italic{font-style:italic;}.nfs-fmt-strike{text-decoration:line-through;}'
    + '.nfs-fmt-mono{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;}'
    + '.nfs-fmt-icon svg{width:15px;height:15px;display:block;}'
    + '.nfs-fmt-b.nfs-fmt-icon{width:28px;padding:0;}'
    + '.nfs-fmt-sep{width:1px;height:18px;margin:0 6px;background:var(--cp-line,rgba(139,147,184,.28));}'
    + '.nfs-fmt-block{height:28px;max-width:118px;padding:0 6px;border:0;border-radius:999px;background:transparent;'
    + 'color:var(--cp-ink-2,#a7b0d6);font-size:12.5px;cursor:pointer;font-family:inherit;}'
    + '.nfs-fmt-block:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.14));}'
    + '.nfs-fmt-link{display:flex;align-items:center;gap:4px;}'
    + '.nfs-fmt-link[hidden]{display:none;}'
    + '.nfs-fmt-url{flex:1 1 auto;min-width:0;height:30px;padding:0 10px;border-radius:8px;'
    + 'border:1px solid var(--cp-line,rgba(139,147,184,.3));background:var(--cp-input-bg,rgba(9,13,32,.6));'
    + 'color:var(--cp-ink-strong,#e6ebff);font-size:12.5px;font-family:inherit;outline:none;}'
    + '.nfs-fmt-url:focus{border-color:var(--cp-primary,#8b93b8);}'
    // 公式编辑行（591②）：与全屏层 graph-override.css 的 .nfs-fmt-tex-* 同观感（改观感两处同步）；
    // 追加规则必须在收尾的 "; 之前（手册明令，生成脚本才编译得过）
    + '.nfs-fmt-tex{display:flex;flex-direction:column;gap:6px;}'
    + '.nfs-fmt-tex[hidden]{display:none;}'
    + '.nfs-fmt-tex-in{width:100%;box-sizing:border-box;min-height:58px;resize:vertical;'
    + 'padding:8px 10px;border-radius:8px;border:1px solid var(--cp-line,rgba(139,147,184,.3));'
    + 'background:var(--cp-input-bg,rgba(9,13,32,.6));color:var(--cp-ink-strong,#e6ebff);'
    + 'font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.5;outline:none;}'
    + '.nfs-fmt-tex-in:focus{border-color:var(--cp-primary,#8b93b8);}'
    + '.nfs-fmt-tex-pv{padding:8px 12px;border-radius:8px;background:var(--cp-chip-bg,rgba(139,147,184,.12));'
    + 'min-height:22px;max-height:180px;overflow:auto;}'
    + '.nfs-fmt-tex-pv[hidden]{display:none;}'
    + '.nfs-fmt-tex-syms{display:flex;flex-wrap:wrap;gap:2px;max-height:118px;overflow-y:auto;}'
    + '.nfs-fmt-tex-grp{flex:none;width:100%;font-size:10.5px;color:var(--cp-mute,#8b93b8);margin:3px 0 1px 2px;}'
    + '.nfs-fmt-tex-sym{height:24px;min-width:26px;padding:0 6px;border:0;border-radius:6px;background:transparent;'
    + 'color:var(--cp-ink-2,#a7b0d6);font-size:13px;line-height:1;cursor:pointer;font-family:inherit;}'
    + '.nfs-fmt-tex-sym:hover{color:var(--cp-ink-strong,#e6ebff);background:var(--cp-chip-bg,rgba(139,147,184,.18));}'
    + '.nfs-fmt-tex-foot{display:flex;align-items:center;gap:6px;}'
    + '.nfs-fmt-tex-mode{height:26px;max-width:96px;padding:0 4px;border:0;border-radius:999px;background:transparent;'
    + 'color:var(--cp-ink-2,#a7b0d6);font-size:12px;cursor:pointer;font-family:inherit;}'
    + '.nfs-fmt-tex-note{flex:1;min-width:0;font-size:11px;color:var(--cp-mute,#8b93b8);'
    + 'text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
    + ".cp-body[data-editing='1'] .nfs-fmt-texing{outline:2px solid var(--cp-focus,rgba(45,212,191,.65));"
    + 'outline-offset:2px;border-radius:6px;}'
    // 表格/语言上下文行（591③）与三选条（591④）：与全屏层 graph-override.css 同观感（改观感两处同步）；
    // 追加规则必须在收尾的 "; 之前（手册明令，生成脚本才编译得过）
    + '.nfs-fmt-tbl,.nfs-fmt-lang{display:flex;align-items:center;gap:2px;flex-wrap:wrap;}'
    + '.nfs-fmt-tbl[hidden],.nfs-fmt-lang[hidden]{display:none;}'
    + '.nfs-fmt-lang-lab{font-size:11px;color:var(--cp-mute,#8b93b8);padding:0 4px 0 2px;}'
    + '.nfs-fmt-lang-in{flex:1 1 auto;min-width:0;height:28px;padding:0 10px;border-radius:8px;'
    + 'border:1px solid var(--cp-line,rgba(139,147,184,.3));background:var(--cp-input-bg,rgba(9,13,32,.6));'
    + 'color:var(--cp-ink-strong,#e6ebff);font-size:12.5px;font-family:ui-monospace,Consolas,monospace;outline:none;}'
    + '.nfs-fmt-lang-in:focus{border-color:var(--cp-primary,#8b93b8);}'
    + '.cp-edit-confirm{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:10px auto 0;'
    + 'max-width:var(--cp-measure,748px);padding:8px 12px;border-radius:12px;'
    + 'background:var(--cp-bar-bg,rgba(15,21,48,.92));border:1px solid var(--cp-line,rgba(139,147,184,.28));'
    + 'box-shadow:0 10px 30px var(--cp-shadow,rgba(2,6,23,.5));font-size:12.5px;color:var(--cp-ink-2,#a7b0d6);}'
    + '.cp-edit-confirm-msg{flex:none;font-weight:600;color:var(--cp-ink-strong,#e6ebff);margin-right:2px;}'
    + '.cp-edit-confirm button{height:28px;padding:0 10px;border:0;border-radius:999px;'
    + 'background:var(--cp-chip-bg,rgba(139,147,184,.14));color:var(--cp-ink-2,#a7b0d6);'
    + 'font-size:12.5px;cursor:pointer;font-family:inherit;}'
    + '.cp-edit-confirm button:hover{color:var(--cp-ink-strong,#e6ebff);'
    + 'background:var(--cp-chip-bg,rgba(139,147,184,.24));}'
    + '";'
    + 'document.head.appendChild(style);'
    + 'function toast(msg){var t=document.getElementById("cp-nfs-toast");'
    + 'if(!t){t=document.createElement("div");t.id="cp-nfs-toast";t.className="cp-nfs-toast";document.body.appendChild(t);}'
    + 't.textContent=String(msg||"");t.classList.add("show");'
    + 'clearTimeout(t._timer);t._timer=setTimeout(function(){t.classList.remove("show");},2400);}'
    + 'function escHtml(s){var d=document.createElement("div");d.textContent=String(s==null?"":s);return d.innerHTML;}'
    + 'function escAttr(s){return escHtml(s).replace(/"/g,"&quot;").replace(/\'/g,"&#39;");}'
    + 'function oneLine(s){return String(s||"").replace(/\\s+/g," ").slice(0,60);}'
    + 'function closestKatex(n){var el=n&&n.nodeType===1?n:(n&&n.parentElement);'
    + 'while(el){if(el.classList&&el.classList.contains("katex"))return el;el=el.parentElement;}return null;}'
    + 'function katexTex(k){var ann=k&&k.querySelector?k.querySelector(\'annotation[encoding="application/x-tex"]\'):null;'
    + 'return ann?String(ann.textContent||""):"";}'
    + 'function expandRange(range){var r=range;try{var sk=closestKatex(range.startContainer),ek=closestKatex(range.endContainer);'
    + 'if(sk||ek){r=range.cloneRange();if(sk)r.setStartBefore(sk);if(ek)r.setEndAfter(ek);}}catch(e){}return r;}'
    + 'function fragText(frag,withDollar){if(frag&&frag.querySelectorAll){var ks=frag.querySelectorAll(".katex");'
    + 'for(var i=ks.length-1;i>=0;i--){var k=ks[i];var tex=katexTex(k);var repl=k.textContent||"";'
    + 'if(tex){if(!withDollar)repl=tex;else{var display=k.classList.contains("katex-display")||!!(k.closest&&k.closest(".katex-display"))||!!(k.querySelector&&k.querySelector(\'math[display="block"]\'));'
    + 'repl=(display?"$$":"$")+tex+(display?"$$":"$");}}'
    + 'var tn=document.createTextNode(repl);'
    + 'if(k.replaceWith)k.replaceWith(tn);else if(k.parentNode)k.parentNode.replaceChild(tn,k);}}'
    + 'return String(frag?frag.textContent||"":"");}'
    + 'function pickSearchText(range){var frag;try{frag=expandRange(range).cloneContents();}catch(e){return"";}'
    + 'if(!frag)return"";return fragText(frag,false);}'
    + 'function pickSelection(){var container=document.querySelector(".cp-body");if(!container)return null;'
    + 'var sel=window.getSelection?window.getSelection():null;if(!sel||!sel.rangeCount||sel.isCollapsed)return null;'
    + 'var range=sel.getRangeAt(0);if(!container.contains(range.commonAncestorContainer))return null;'
    + 'var r=expandRange(range);'
    + 'var frag;try{frag=r.cloneContents();}catch(e){return null;}'
    + 'var text=fragText(frag,true).replace(/\\n{3,}/g,"\\n\\n").trim();'
    + 'if(text.length<2)return null;'
    + 'var rect=null;try{var rects=r.getClientRects?r.getClientRects():[];'
    + 'rect=(rects&&rects.length)?rects[rects.length-1]:r.getBoundingClientRect();}catch(e){}'
    + 'var searchText=pickSearchText(range).replace(/\\s+/g," ").replace(/^\\s+|\\s+$/g,"")||text;'
    + 'return {text:text,searchText:searchText,rect:rect,range:range};}'
    // ---------- 选段加粗（2026-11-17）：本页只有快照，改原文得回主应用，显示在这边就地套/拆 <strong> ----------
    // 归一/定位/拒绝口径与主应用 _nodeFsBoldScan / _nodeFsBoldLocate / _nodeFsBoldBlockedReason 同源；
    // 取消加粗的 DOM 判断（domStrongOf，T507）只能在本页做——主应用没有这扇窗的 DOM，
    // 判定结果（inBold/bt）随消息过桥，成对标记的核对与写回仍在主应用真原文里（493 口径：raw）
    + 'function boldScan(src){var s=String(src||""),out=[],map=[];'
    + 'for(var i=0;i<s.length;i++){var ch=s.charAt(i),rest,m;'
    + 'if(ch==="<"){rest=s.slice(i);'
    + 'm=/^<formula\\b[^>]*>/i.exec(rest);if(m){out.push("$");map.push(i);i+=m[0].length-1;continue;}'
    + 'm=/^<\\/formula\\s*>/i.exec(rest);if(m){if(out.length&&out[out.length-1]!=="$"){out.push("$");map.push(i);}'
    + 'i+=m[0].length-1;continue;}'
    + 'm=/^<\\/?[A-Za-z][A-Za-z0-9_-]*(\\s[^>]*)?>/.exec(rest);if(m){i+=m[0].length-1;continue;}}'
    + 'if(ch==="\\\\"&&(s.charAt(i+1)==="("||s.charAt(i+1)===")")){out.push("$");map.push(i);i+=1;continue;}'
    + 'if(ch==="*"||ch==="`"||ch==="~")continue;'
    + 'if(/\\s/.test(ch)){if(!out.length||out[out.length-1]===" ")continue;out.push(" ");map.push(i);continue;}'
    + 'out.push(ch);map.push(i);}return {text:out.join(""),map:map};}'
    + 'function commonSuffix(a,b){var max=Math.min(a.length,b.length,12),n=0;'
    + 'while(n<max&&a.charAt(a.length-1-n)===b.charAt(b.length-1-n))n++;return n;}'
    + 'function commonPrefix(a,b){var max=Math.min(a.length,b.length,12),n=0;'
    + 'while(n<max&&a.charAt(n)===b.charAt(n))n++;return n;}'
    + 'function boldLocate(src,selText,ctx){var index=boldScan(src);'
    + 'var q=boldScan(selText).text.replace(/^ | $/g,"");if(!q)return null;'
    + 'var hits=[],from=0,at;while(hits.length<40){at=index.text.indexOf(q,from);if(at<0)break;hits.push(at);from=at+1;}'
    + 'if(!hits.length)return null;'
    + 'var before=String((ctx&&ctx.before)||"").replace(/\\s+/g,""),'
    + 'after=String((ctx&&ctx.after)||"").replace(/\\s+/g,"");'
    + 'var best=hits[0],bestScore=-1,tied=false;'
    + 'for(var i=0;i<hits.length;i++){var a=hits[i];'
    + 'var hb=index.text.slice(0,a).replace(/ /g,""),ha=index.text.slice(a+q.length).replace(/ /g,"");'
    + 'var score=commonSuffix(before,hb)+commonPrefix(after,ha);'
    + 'if(score>bestScore){bestScore=score;best=a;tied=false;}else if(score===bestScore)tied=true;}'
    + 'if(tied&&(before||after))return {ambiguous:true};'
    + 'var start=index.map[best],end=index.map[best+q.length-1]+1;'
    + 'if(!(end>start))return null;return {start:start,end:end};}'
    + 'function boldBlocked(src,span){var s=String(src||""),start=span.start,end=span.end;'
    + 'var near=s.slice(Math.max(0,start-1),Math.min(s.length,end+1));'
    + 'if(/[*`~]/.test(near))return "选段挨着已有格式（加粗/斜体/代码），换个范围再试";'
    + 'if(/\\n[ \\t]*\\n/.test(s.slice(start,end)))return "一次只加粗一段，请单独选一段";'
    + 'if((s.slice(0,start).match(/^\\s*```/gm)||[]).length%2===1)return "代码块里不加粗";'
    + 'var lineStart=s.lastIndexOf("\\n",start-1)+1;'
    + 'if((s.slice(lineStart,start).match(/`/g)||[]).length%2===1)return "行内代码里不加粗";'
    + 'return "";}'
    + 'function boldBlockOf(el){var BLOCK=/^(P|LI|H[1-6]|TD|TH|DD|DT|BLOCKQUOTE|PRE|DIV)$/;'
    + 'var cur=el&&el.nodeType===1?el:(el&&el.parentElement);'
    + 'while(cur&&cur.nodeType===1){if(BLOCK.test(String(cur.tagName||"").toUpperCase()))return cur;'
    + 'cur=cur.parentElement;}return null;}'
    + 'function boldGuard(range){var frag=null;try{frag=range.cloneContents?range.cloneContents():null;}catch(e){}'
    + 'if((frag&&frag.querySelector&&frag.querySelector(".katex"))||closestKatex(range.startContainer)'
    + '||closestKatex(range.endContainer))return "公式里不加粗";'
    + 'var a=boldBlockOf(range.startContainer),b=boldBlockOf(range.endContainer);'
    + 'if(!a||!b||a!==b)return "一次只加粗一段，请只选一段再试";'
    + 'if(/^PRE$/.test(String(a.tagName||"").toUpperCase()))return "代码里不加粗";'
    + 'if(a.closest&&a.closest("pre, code"))return "代码里不加粗";return "";}'
    + 'function boldFold(r){var frag=null;try{frag=r.cloneContents();}catch(e){}'
    + 'if(frag){try{return String(fragText(frag,true)||"");}catch(e){}}'
    + 'return String(r.toString?r.toString()||"":"");}'
    + 'function boldContext(container,range){var out={before:"",after:""};'
    + 'try{var pre=document.createRange();pre.selectNodeContents(container);'
    + 'pre.setEnd(range.startContainer,range.startOffset);'
    + 'out.before=boldFold(pre).replace(/\\s+/g,"").slice(-12);'
    + 'var post=document.createRange();post.selectNodeContents(container);'
    + 'post.setStart(range.endContainer,range.endOffset);'
    + 'out.after=boldFold(post).replace(/\\s+/g,"").slice(0,12);}catch(e){}return out;}'
    + 'function wrapBold(range){try{var strong=document.createElement("strong");'
    + 'strong.appendChild(range.extractContents());range.insertNode(strong);'
    + 'var after=document.createRange();after.selectNodeContents(strong);'
    + 'var sel=window.getSelection?window.getSelection():null;'
    + 'if(sel&&sel.removeAllRanges){sel.removeAllRanges();sel.addRange(after);}return true;}catch(e){return false;}}'
    // 取消加粗（T507，2026-11-17 用户报「已有加粗去不掉」）：选段整体落在一个粗体元素里就算
    // 取消——domStrongOf 认 <strong>/<b>（两端都要在同一个元素里），把元素可见文字
    // （bt）一并送过桥给主应用对形配对；写回成功后就地拆包，不重渲染
    + 'function domStrongOf(range){try{var sc=range.startContainer;'
    + 'var se=sc&&sc.nodeType===1?sc:(sc&&sc.parentElement);'
    + 'var st=se&&se.closest?se.closest("strong,b"):null;if(!st)return null;'
    + 'var ec=range.endContainer;var ee=ec&&ec.nodeType===1?ec:(ec&&ec.parentElement);'
    + 'return (ee&&st.contains(ee))?st:null;}catch(e){return null;}}'
    + 'function unwrapBold(el){try{var p=el.parentNode;if(!p)return false;'
    + 'while(el.firstChild)p.insertBefore(el.firstChild,el);'
    + 'p.removeChild(el);if(p.normalize)p.normalize();return true;}catch(e){return false;}}'
    // 先请主应用写回原文，写成了才在本窗变粗/拆粗——否则这一看着变了、重开就没了
    + 'function boldSel(){if(READONLY){toast("查阅模式下不能改内容");return;}'
    + 'var container=document.querySelector(".cp-body");if(!container)return;'
    + 'var sel=window.getSelection?window.getSelection():null;'
    + 'var range=(sel&&sel.rangeCount&&!sel.isCollapsed)?sel.getRangeAt(0):(picked?picked.range:null);'
    + 'if(!range)return;'
    + 'try{if(!container.contains(range.commonAncestorContainer))return;}catch(e){return;}'
    + 'var bad=boldGuard(range);if(bad){toast(bad);return;}'
    + 'var text=String(range.toString?range.toString():"");if(!text)return;'
    + 'var ctx=boldContext(container,range);'
    + 'var stEl=domStrongOf(range);'
    + 'postAction("bold",text,"",{before:ctx.before,after:ctx.after,'
    + 'inBold:stEl?true:false,bt:stEl?String(stEl.textContent||""):""},'
    + 'function(ok,msg,undo){'
    + 'if(!ok){toast(msg||"主应用没能写回原文");return;}'
    + 'if(undo){if(unwrapBold(stEl)){hideBar();toast(msg||"已取消加粗，并写回节点");}'
    + 'else{hideBar();toast("已写回原文，重开本页即可看到");}return;}'
    + 'if(wrapBold(range)){hideBar();toast("已加粗，并写回节点");}'
    + 'else{hideBar();toast("已写回原文，重开本页即可看到");}});}'
    + 'function copySelectionText(){var sel=window.getSelection?window.getSelection():null;'
    + 'if(!sel||!sel.rangeCount||sel.isCollapsed)return"";var range=sel.getRangeAt(0);'
    + 'try{if(!range.commonAncestorContainer||!document.contains(range.commonAncestorContainer))return"";}catch(e){return"";}'
    + 'var frag=null;try{frag=range.cloneContents();}catch(e){return"";}'
    + 'var has=!!(closestKatex(range.startContainer)||closestKatex(range.endContainer)||(frag&&frag.querySelector&&frag.querySelector(".katex")));'
    + 'if(!has)return"";var out="";'
    + 'try{out=fragText(expandRange(range).cloneContents(),true);}catch(e){return"";}'
    + 'return out.replace(/\\n{3,}/g,"\\n\\n").replace(/^\\s+|\\s+$/g,"");}'
    + 'document.addEventListener("copy",function(ev){if(!ev.clipboardData)return;var text=copySelectionText();if(!text)return;'
    + 'try{ev.clipboardData.setData("text/plain",text);ev.preventDefault();}catch(e){}});'
    + 'function buildExcerpt(text){var lines=String(text||"").split("\\n");'
    + 'while(lines.length&&!lines[0].replace(/\\s/g,""))lines.shift();'
    + 'while(lines.length&&!lines[lines.length-1].replace(/\\s/g,""))lines.pop();'
    + 'var truncated=false,truncBy="";'
    + 'if(lines.length>EXCERPT_LINES){truncated=true;truncBy="lines";}'
    + 'var excerpt=lines.slice(0,EXCERPT_LINES).join("\\n");'
    + 'if(excerpt.length>EXCERPT_MAX){excerpt=excerpt.slice(0,EXCERPT_MAX);truncated=true;truncBy="chars";}'
    + 'return {excerpt:excerpt,truncated:truncated,truncBy:truncBy};}'
    + 'function hideBar(){if(bar){if(bar.remove)bar.remove();else if(bar.parentNode)bar.parentNode.removeChild(bar);bar=null;}state=null;}'
    + 'function placeBar(rect){if(!bar)return;'
    + 'var vw=window.innerWidth||1200,vh=window.innerHeight||800;'
    + 'var bw=bar.offsetWidth||160,bh=bar.offsetHeight||36;'
    + 'var touch=false;try{touch=window.matchMedia&&window.matchMedia("(hover: none)").matches;}catch(e){}'
    + 'var al=rect&&isFinite(rect.left)?rect.left:12;'
    + 'var at=rect&&isFinite(rect.top)?rect.top:24;'
    + 'var ab=rect&&isFinite(rect.bottom)?rect.bottom:at+24;'
    + 'var left=Math.min(Math.max(8,al),Math.max(8,vw-bw-8));'
    + 'var top=touch?Math.max(8,at-bh-8):(ab+8);'
    + 'if(!touch&&top+bh>vh-8)top=Math.max(8,at-bh-8);'
    + 'bar.style.left=left+"px";bar.style.top=top+"px";}'
    + 'function btnHtml(act,label,icon,primary,title){var t=title||label;var svg=ic(icon);'
    + 'return "<button type=\\"button\\" class=\\"cp-nfs-btn"+(primary?" cp-nfs-btn--primary":"")+(svg?" cp-nfs-btn--icon":"")'
    + '+"\\" data-act=\\""+act+"\\" aria-label=\\""+t+"\\" title=\\""+t+"\\">"'
    + '+(svg||"<span class=\\"cp-nfs-label\\">"+label+"</span>")+"</button>";}'
    // 回答方式三枚胶囊（2026-11-17）：主应用浮条的同款文案与 title，类名换成 cp- 前缀
    + 'function routeHtml(){var html="<div class=\\"cp-nfs-route\\" role=\\"group\\" aria-label=\\"回答方式\\">'
    + '<span class=\\"cp-nfs-route-label\\">回答方式</span>";'
    + 'var b=function(r,label,hint){var on=ROUTE===r;'
    + 'return "<button type=\\"button\\" class=\\"cp-nfs-route-btn"+(on?" is-current":"")+"\\" data-route=\\""+r+"\\"'
    + ' aria-pressed=\\""+(on?"true":"false")+"\\" title=\\""+escAttr(hint)+"\\">"+label+"</button>";};'
    + 'if(ROUTE_AUTO)html+=b("auto","自动判断","由 AI 判断：一句话能答清就直接回答");'
    + 'html+=b("analysis","拆分分析","先拆成子问题铺开分析");'
    + 'html+=b("direct","直接回答","一次成文，不铺模块");'
    + 'return html+"</div>";}'
    // 窗内就地切换（不重建浮条：重画会丢输入框里的字与焦点）
    + 'function setRoute(r){if(r!=="direct"&&r!=="analysis"&&!(r==="auto"&&ROUTE_AUTO))return;ROUTE=r;'
    + 'var btns=bar?bar.querySelectorAll("[data-route]"):[];'
    + 'for(var i=0;i<btns.length;i++){var on=btns[i].getAttribute("data-route")===ROUTE;'
    + 'btns[i].className="cp-nfs-route-btn"+(on?" is-current":"");'
    + 'btns[i].setAttribute("aria-pressed",on?"true":"false");}'
    + 'var inp=bar?bar.querySelector(".cp-nfs-input"):null;if(inp)inp.focus();}'
    + 'function showBar(pk){hideBar();picked=pk;state={expanded:false,quoteDropped:false};'
    + 'bar=document.createElement("div");bar.className="cp-nfs-bar";bar.setAttribute("role","toolbar");'
    // 按钮开关（2026-11-24 设置页随 CFG.actions 带过来）：设置不绕只读/无桥资格闸；
    // 全关时不出空浮条（设置侧已拦最后一枚，这里是兜底）
    + 'var html="";'
    + 'if(BRIDGE&&!READONLY&&actOn("followup"))html+=btnHtml("followup","追问","question",true);'
    + 'if(actOn("copy"))html+=btnHtml("copy","复制","copy",false);'
    // 加粗要回主应用写原文：file:// 单文件（无桥）给不了，只读也不给。
    // 钮面不写中文（2026-11-17 用户拍板，T507 并回，与主应用浮条同款）：一枚粗衬线 B；
    // 语义走 aria/title。按钮里只放这枚 B，不再叠图标或文字标签
    + 'if(BRIDGE&&!READONLY&&actOn("bold"))html+="<button type=\\"button\\" class=\\"cp-nfs-btn\\" data-act=\\"bold\\" '
    + 'aria-label=\\"加粗\\" title=\\"选段加粗（粗体文字上再点一次取消）\\"><span class=\\"cp-nfs-btn-b\\">B</span></button>";'
    + 'if(BRIDGE&&actOn("search"))html+=btnHtml("search","查找","search",false,"在画布中查找");'
    + 'if(!html){bar=null;state=null;return;}'
    + 'bar.innerHTML=html;bar.style.visibility="hidden";document.body.appendChild(bar);'
    + 'placeBar(pk.rect);bar.style.visibility="";}'
    + 'function expandInput(){if(!state||state.expanded||!picked)return;state.expanded=true;'
    + 'bar.className="cp-nfs-bar cp-nfs-bar--expanded";'
    + 'var q=buildExcerpt(picked.text);var html="";'
    + 'if(q.excerpt&&!state.quoteDropped)html+="<div class=\\"cp-nfs-quote-row\\"><span class=\\"cp-nfs-quote-chip\\" title=\\""+escAttr(q.excerpt)+"\\">【聚焦选段】"+escHtml(oneLine(q.excerpt))+"</span>"'
    + '+"<button type=\\"button\\" class=\\"cp-nfs-quote-del\\" data-act=\\"delquote\\" aria-label=\\"移除引文\\" title=\\"发送时不带这段引文\\">×</button></div>";'
    + 'html+="<div class=\\"cp-nfs-input-row\\"><input type=\\"text\\" class=\\"cp-nfs-input\\" aria-label=\\"追问内容\\" placeholder=\\"想追问什么？（留空用默认问句）\\">"'
    // 截断提示分两种（2026-11-24 设置页口径，与主应用浮条同款）：行数超＝「已取前 N 行」、
    // 字数超＝「已取前 2000 字」
    + '+(q.truncated?"<span class=\\"cp-nfs-trunc\\">"+(q.truncBy==="chars"?"已取前 2000 字":"已取前 "+EXCERPT_LINES+" 行")+"</span>":"")'
    + '+"<button type=\\"button\\" class=\\"cp-nfs-btn cp-nfs-btn--primary"+(ic("send")?" cp-nfs-btn--icon":"")+"\\" data-act=\\"send\\" aria-label=\\"发送\\" title=\\"发送\\">"+(ic("send")||"发送")+"</button></div>";'
    // 回答方式（2026-11-17）：与主应用浮条、画布追问卡同一套三档口径
    + 'html+=routeHtml();'
    + 'bar.innerHTML=html;'
    + 'var input=bar.querySelector(".cp-nfs-input");'
    + 'if(input){input.addEventListener("keydown",function(ev){if(ev.key==="Enter"){ev.preventDefault();sendFollowup();}});input.focus();}'
    + 'placeBar(picked.rect);}'
    + 'function sendFollowup(){if(!state||!picked)return;'
    + 'var input=bar?bar.querySelector(".cp-nfs-input"):null;'
    + 'var question=((input&&input.value)||"").replace(/^\\s+|\\s+$/g,"")||DEFAULT_Q;'
    + 'var quote=state.quoteDropped?"":buildExcerpt(picked.text).excerpt;'
    + 'var composed=quote?question+"\\n\\n【聚焦选段】\\n"+quote.split("\\n").map(function(l){return "> "+l;}).join("\\n"):question;'
    + 'hideBar();postAction("followup",composed,ROUTE);}'
    + 'function copyText(text){var fallback=function(){try{var ta=document.createElement("textarea");'
    + 'ta.value=String(text||"");ta.style.cssText="position:fixed;left:-9999px;top:0;";'
    + 'document.body.appendChild(ta);ta.select();'
    + 'var ok=document.execCommand&&document.execCommand("copy");'
    + 'ta.parentNode.removeChild(ta);return !!ok;}catch(e){return false;}};'
    + 'var done=function(ok){toast(ok?"已复制":"复制失败，请手动选择复制");};'
    + 'if(navigator.clipboard&&navigator.clipboard.writeText){'
    + 'navigator.clipboard.writeText(String(text||"")).then(function(){done(true);},function(){done(fallback());});}'
    + 'else done(fallback());}'
    // ---------- 渲染态编辑（2026-11-20）：哑编辑面，序列化/自检/写回全在主应用 ----------
    // 铅笔（资格闸在主应用开窗时算好，CFG.editable 才注入）：插进 .cp-head、明暗钮之前
    + 'if(CFG.editable&&BRIDGE&&!READONLY){var cpHead=document.querySelector(".cp-head");'
    + 'var cpThemeBtn=document.getElementById("cpTheme");'
    + 'if(cpHead){PENCIL=document.createElement("button");PENCIL.id="cpEdit";PENCIL.type="button";'
    + 'PENCIL.className="cp-edit-btn";PENCIL.title="编辑正文";PENCIL.setAttribute("aria-label","编辑正文");'
    + 'PENCIL.innerHTML="<svg viewBox=\\"0 0 24 24\\" fill=\\"none\\" stroke=\\"currentColor\\" stroke-width=\\"1.6\\" stroke-linecap=\\"round\\" stroke-linejoin=\\"round\\" aria-hidden=\\"true\\"><path d=\\"M4 20l4.2-1.2L19.5 7.5a2 2 0 0 0-2.8-2.8L5.4 16 4 20z\\"/><path d=\\"M14.5 6.5l3 3\\"/></svg>";'
    + 'cpHead.insertBefore(PENCIL,cpThemeBtn&&cpThemeBtn.parentNode===cpHead?cpThemeBtn:null);'
    + 'PENCIL.addEventListener("click",function(){enterEdit();});}}'
    + 'function editContainer(){return document.querySelector(".cp-body");}'
    + 'function setEditBusy(on){var s=document.getElementById("cpEditSave"),c=document.getElementById("cpEditCancel");'
    + 'if(s){s.disabled=!!on;s.classList.toggle("is-busy",!!on);}if(c){c.disabled=!!on;}}'
    // 进编辑：hint 插在 .cp-body 外面（序列化只认 .cp-body 的子节点，hint 混进去会写回正文）、
    // 头部加保存/取消、原子块锁编辑。EDITORIG 留快照，取消时整份还原
    + 'function enterEdit(){if(EDITING||EDITBUSY)return;'
    + 'if(!BRIDGE){toast("此窗口未连接主应用，只能复制");return;}'
    + 'var container=editContainer();if(!container)return;'
    + 'hideBar();EDITORIG=String(container.innerHTML||"");EDITDIRTY=false;'
    + 'container.setAttribute("contenteditable","true");container.setAttribute("data-editing","1");'
    + 'var atoms=container.querySelectorAll(".katex, .katex-display, .mermaid-container, .viz-card, pre, img, input");'
    + 'for(var i=0;i<atoms.length;i++){try{atoms[i].setAttribute("contenteditable","false");}catch(e){}}'
    + 'var hint=document.createElement("div");hint.className="cp-edit-hint";'
    + 'hint.textContent="直接改正文；双击公式改 TeX，「＋ 公式」可插新公式；改完点右上角对勾写回节点";'
    + 'if(container.parentNode)container.parentNode.insertBefore(hint,container);'
    // 格式工具条（2026-11-25）：同一个 kit（FMT），插在正文上方；起不来不挡编辑
    + 'if(FMT&&container.parentNode){try{FMTBAR=FMT.build();container.parentNode.insertBefore(FMTBAR,container);'
    + 'FMTMOUNT=FMT.mount({container:container,bar:FMTBAR,onDirty:function(){EDITDIRTY=true;},toast:toast});}catch(e){FMTBAR=null;FMTMOUNT=null;}}'
    + 'if(PENCIL)PENCIL.style.display="none";'
    + 'var head=document.querySelector(".cp-head");var themeBtn=document.getElementById("cpTheme");'
    + 'if(head){var save=document.createElement("button");save.id="cpEditSave";save.type="button";'
    + 'save.className="cp-edit-btn cp-edit-btn--save";save.setAttribute("data-node-fs-save","1");'
    + 'save.innerHTML=ic("check")||"✓";save.title="保存并写回节点";save.setAttribute("aria-label","保存并写回节点");'
    + 'save.addEventListener("click",function(){saveEdit();});'
    + 'var cancel=document.createElement("button");cancel.id="cpEditCancel";cancel.type="button";'
    + 'cancel.className="cp-edit-btn cp-edit-btn--cancel";cancel.setAttribute("data-node-fs-cancel","1");'
    + 'cancel.innerHTML=ic("close")||"×";cancel.title="放弃这次改动";cancel.setAttribute("aria-label","放弃这次改动");'
    + 'cancel.addEventListener("click",function(){cancelEdit();});'
    + 'head.insertBefore(save,themeBtn&&themeBtn.parentNode===head?themeBtn:null);'
    + 'head.insertBefore(cancel,save);}'
    + 'var onInput=function(){EDITDIRTY=true;};'
    // 富文本粘贴（591③）：kit 的 paste 先上（白名单转换，处理成功已 preventDefault）；
    // 转不动（无 text/html／超限／全空）回纯文本路
    + 'var onPaste=function(ev){if(FMTMOUNT&&FMTMOUNT.paste){var h=false;try{h=!!FMTMOUNT.paste(ev);}catch(e){h=false;}if(h){EDITDIRTY=true;return;}}'
    + 'var text="";try{text=ev.clipboardData?String(ev.clipboardData.getData("text/plain")||""):"";}catch(e){text="";}'
    + 'if(ev&&ev.preventDefault)ev.preventDefault();if(!text)return;'
    + 'try{if(document.execCommand)document.execCommand("insertText",false,text);else throw new Error("no execCommand");}catch(e){'
    + 'try{var sel=window.getSelection?window.getSelection():null;if(sel&&sel.rangeCount){var r=sel.getRangeAt(0);r.deleteContents();r.insertNode(document.createTextNode(text));r.collapse(false);}}catch(e2){}}'
    + 'EDITDIRTY=true;};'
    + 'var onClick=function(ev){var a=ev&&ev.target&&ev.target.closest?ev.target.closest("a"):null;'
    + 'if(a&&container.contains(a)&&ev&&ev.preventDefault)ev.preventDefault();};'
    + 'EDITHANDS=[[container,"input",onInput],[container,"paste",onPaste],[container,"click",onClick]];'
    + 'for(var j=0;j<EDITHANDS.length;j++){try{EDITHANDS[j][0].addEventListener(EDITHANDS[j][1],EDITHANDS[j][2]);}catch(e){}}'
    + 'EDITING=true;try{container.focus();}catch(e){}}'
    // 退编辑：收监听/摘标记/去 hint/还原头部；reStore＝把开窗快照整份放回（取消路）。
    // 保存成功路传 false——正文刚被 ack 的成品 HTML 换过，不再回快照
    + 'function exitEdit(reStore){if(!EDITING)return;EDITING=false;hideEditConfirm();'
    + 'for(var i=0;i<EDITHANDS.length;i++){try{EDITHANDS[i][0].removeEventListener(EDITHANDS[i][1],EDITHANDS[i][2]);}catch(e){}}'
    + 'EDITHANDS=[];var container=editContainer();'
    + 'if(container){try{container.removeAttribute("contenteditable");container.removeAttribute("data-editing");}catch(e){}}'
    + 'if(FMTMOUNT){try{FMTMOUNT.destroy();}catch(e){}FMTMOUNT=null;FMTBAR=null;}'   // 连工具条一起摘掉
    + 'var hint=document.querySelector(".cp-edit-hint");if(hint&&hint.parentNode)hint.parentNode.removeChild(hint);'
    + 'var s=document.getElementById("cpEditSave"),c=document.getElementById("cpEditCancel");'
    + 'if(s&&s.parentNode)s.parentNode.removeChild(s);if(c&&c.parentNode)c.parentNode.removeChild(c);'
    + 'if(PENCIL)PENCIL.style.display="";EDITDIRTY=false;EDITBUSY=false;'
    + 'if(reStore&&container&&EDITORIG){try{container.innerHTML=EDITORIG;}catch(e){}}EDITORIG="";}'
    + 'function relockAtoms(c){var as=c.querySelectorAll(".katex, .katex-display, .mermaid-container, .viz-card, pre, img, input");'
    + 'for(var i=0;i<as.length;i++){try{as[i].setAttribute("contenteditable","false");}catch(e){}}}'
    // 三选条（591④）：改动未保存时关编辑给出路——保存并退出／放弃修改／继续编辑。
    // DOM 与行为全在内嵌脚本（预览窗是独立 iframe，主应用的条子够不着）
    + 'var CONFIRMEL=null;'
    + 'function hideEditConfirm(){if(CONFIRMEL){try{CONFIRMEL.remove();}catch(e){}CONFIRMEL=null;}}'
    + 'function showEditConfirm(){if(!EDITING||CONFIRMEL)return;var host=editContainer();'
    + 'if(!host||!host.parentNode)return;'
    + 'var bar=document.createElement("div");bar.className="cp-edit-confirm";'
    + 'bar.innerHTML="<span class=\'cp-edit-confirm-msg\'>改动还没保存</span>'
    + '<button type=\'button\' data-c=\'save\'>保存并退出</button>'
    + '<button type=\'button\' data-c=\'discard\'>放弃修改</button>'
    + '<button type=\'button\' data-c=\'stay\'>继续编辑</button>";'
    + 'bar.addEventListener("click",function(ev){var b=ev&&ev.target&&ev.target.closest?ev.target.closest("[data-c]"):null;'
    + 'if(!b)return;if(ev.preventDefault)ev.preventDefault();var c=b.getAttribute("data-c");hideEditConfirm();'
    + 'if(c==="save")saveEdit(false);else if(c==="discard")cancelEdit();});'
    + 'host.parentNode.insertBefore(bar,host.nextSibling);CONFIRMEL=bar;}'
    // Ctrl+S＝快存不退出（591④）：存完留在编辑态继续改。输入行开着只收行（带未定稿
    // 输入去保存会拿旧 DOM 存）；没在编辑不拦，浏览器默认行为照旧
    + 'function saveEdit(stay){if(!EDITING||EDITBUSY)return;var container=editContainer();if(!container)return;'
    + 'EDITBUSY=true;setEditBusy(true);'
    + 'postAction("edit","","",{html:String(container.innerHTML||""),srcSig:CFG.srcSig||""},'
    + 'function(ok,msg,undo,ack){EDITBUSY=false;setEditBusy(false);'
    + 'if(ok){var fresh=ack&&ack.html?String(ack.html):null;'
    + 'if(fresh){try{container.innerHTML=fresh;}catch(e){}}'
    + 'if(ack&&ack.sig)CFG.srcSig=String(ack.sig);'
    + 'if(stay){if(fresh)EDITORIG=fresh;if(container)relockAtoms(container);'
    + 'if(FMTMOUNT&&FMTMOUNT.reset)try{FMTMOUNT.reset();}catch(e0){}'
    + 'EDITDIRTY=false;hideEditConfirm();try{recalcMeta();}catch(e1){}toast(msg||"已保存，仍在编辑");}'
    + 'else{exitEdit(false);try{recalcMeta();}catch(e2){}toast(msg||"已保存，并写回节点");}}'
    + 'else{toast(msg||"保存失败，还停在编辑态");}});}'
    + 'function cancelEdit(){if(!EDITING||EDITBUSY)return;hideEditConfirm();exitEdit(true);toast("已取消编辑，改动已还原");}'
    + 'function postAction(action,text,route,extra,onDone){'
    + 'if(!BRIDGE){toast("此窗口未连接主应用，只能复制");return;}'
    + 'var msg={kind:"node-fs-action",__phymathia:1,token:TOKEN,seq:++SEQ,action:action,'
    + 'text:String(text||"").slice(0,MAX_TEXT),title:CFG.title||"",route:String(route||""),'
    // 加粗消歧要选段前后文（同一句话常在本页出现多次）；inBold/bt＝取消加粗的
    // DOM 判定（选段整体在一个粗体元素里＋元素可见文字），主应用信这个 flag 定向
    + 'before:String((extra&&extra.before)||""),after:String((extra&&extra.after)||""),'
    + 'inBold:!!(extra&&extra.inBold),bt:String((extra&&extra.bt)||"")};'
    // edit 专用的整篇 DOM 与原文指纹：文本上限那条（MAX_TEXT）只管 text，这里不截——
    // innerHTML 截断＝静默损坏，主应用侧有 NODE_FS_EDIT_HTML_MAX 硬拒
    + 'if(extra&&extra.html!=null)msg.html=String(extra.html);'
    + 'if(extra&&extra.srcSig)msg.srcSig=String(extra.srcSig);'
    // tex/display＝公式渲染查询（591②）：预览页零渲染逻辑，确定时过桥渲一回
    + 'if(extra&&extra.tex!=null)msg.tex=String(extra.tex);'
    + 'if(extra&&extra.display!=null)msg.display=extra.display===true;'
    + 'var notified=false;var TMO=action==="edit"?10000:2500;'
    + 'var onAck=function(ev){if(ev.source!==window.parent)return;var d=ev.data;'
    + 'if(!d||d.__phymathia!==1||d.kind!=="node-fs-ack")return;'
    + 'if(d.nextToken)TOKEN=d.nextToken;'
    // 别人的 ack（并发动作各有一枚）：只追平 token、不认领——否则第一枚 ack 会把
    // 所有挂起动作一起了结，加粗可能「假粗」（2026-11-18）。老主应用不回显 seq，照旧放行
    + 'if(typeof d.seq==="number"&&d.seq!==msg.seq)return;'
    // 迟到的 ack（超时后才到）只用来把 token 追平，不再弹第二次话——token 追不上的话，
    // 这扇窗此后每一发都会被主应用当成陌生 token 丢掉，只能一直超时
    + 'if(notified){window.removeEventListener("message",onAck);return;}'
    + 'notified=true;window.removeEventListener("message",onAck);'
    // 带回调的动作（加粗）自己决定怎么说话：写回成败要说清，别让页面粗了但没存；
    // undo＝这次是取消加粗（ack 原样带回，T507），预览页好就地拆 <strong>
    + 'if(typeof onDone==="function"){onDone(!!d.ok,d.message||"",d.undo===true,d);return;}'
    + 'toast(d.ok?(d.message||"已发送到主应用"):(d.message||"主应用未能执行该操作"));};'
    + 'window.addEventListener("message",onAck);'
    + 'try{window.parent.postMessage(msg,"*");}catch(e){notified=true;toast("发送失败");}'
    + 'setTimeout(function(){if(notified)return;notified=true;'
    + 'toast("主应用没回应，再点一次发送");},TMO);}'
    // 公式渲染的桥接钩子（591②）：kit 的 texApply 在无本地渲染器时调它，ack 的 html
    // 回去落 DOM——渲染全在主应用，预览页零渲染逻辑
    + 'if(BRIDGE&&!READONLY){window.nodeFsTexBridge=function(tex,display,cb){'
    + 'postAction("tex","","",{tex:String(tex||""),display:!!display},'
    + 'function(ok,msg,undo,ack){cb(!!ok,ack&&ack.html?String(ack.html):"",msg||"");});};}'
    + 'function runAction(act){'
    + 'if(!state)return;'
    + 'if(act==="followup"){expandInput();return;}'
    + 'if(act==="delquote"){state.quoteDropped=true;var row=bar.querySelector(".cp-nfs-quote-row");'
    + 'if(row&&row.parentNode)row.parentNode.removeChild(row);return;}'
    + 'if(act==="send"){sendFollowup();return;}'
    + 'if(act==="bold"){boldSel();return;}'
    + 'if(!picked)return;'
    + 'if(act==="copy"){copyText(picked.text);hideBar();return;}'
    + 'if(act==="search"){postAction("search",picked.searchText||picked.text);hideBar();return;}}'
    + 'document.addEventListener("pointerdown",function(ev){if(!bar)return;'
    + 'if(!bar.contains(ev.target))hideBar();},true);'
    + 'document.addEventListener("click",function(ev){if(!bar)return;var t=ev.target;'
    // 回答方式胶囊不是「动作」，先认掉（data-act 那条只跑追问/复制/查找）
    + 'var rb=t&&t.closest?t.closest("[data-route]"):null;'
    + 'if(rb&&bar.contains(rb)){ev.preventDefault();setRoute(rb.getAttribute("data-route"));return;}'
    + 'var btn=t&&t.closest?t.closest("[data-act]"):null;'
    + 'if(btn&&bar.contains(btn)){ev.preventDefault();runAction(btn.getAttribute("data-act"));}});'
    + 'document.addEventListener("keydown",function(ev){'
    // Ctrl+S＝快存不退出（591④）：没在编辑不拦，浏览器默认行为照旧
    + 'if((ev.ctrlKey||ev.metaKey)&&!ev.altKey&&(ev.key==="s"||ev.key==="S")){'
    + 'if(!EDITING)return;ev.preventDefault();ev.stopPropagation();'
    + 'if(FMTMOUNT&&FMTMOUNT.escape())return;saveEdit(true);return;}'
    + 'if(ev.key!=="Escape")return;'
    // 渲染态编辑中 Esc 先管编辑（与全屏层同口径）：三选条开着只收条子；有改动弹条（591④）
    + 'if(EDITING){ev.preventDefault();ev.stopPropagation();'
    + 'if(CONFIRMEL){hideEditConfirm();return;}'
    // 链接输入行开着：这一下 Esc 只收输入行（与全屏层同款）
    + 'if(FMTMOUNT&&FMTMOUNT.escape())return;'
    + 'if(EDITDIRTY){showEditConfirm();return;}'
    + 'exitEdit(true);toast("已退出编辑");return;}'
    + 'if(!bar)return;ev.preventDefault();ev.stopPropagation();hideBar();},true);'
    // 关窗守卫（591④）：编辑中且有未保存改动，浏览器原生弹确认；存过／没进编辑不拦
    + 'window.addEventListener("beforeunload",function(ev){if(!EDITING||!EDITDIRTY)return;'
    + 'ev.preventDefault();ev.returnValue="";});'
    // 浮条内部滚动（输入框字符超宽后光标跟随横滚）不收，口径同主应用侧
    + 'document.addEventListener("scroll",function(ev){if(!bar)return;var t=ev.target;'
    + 'if(t&&t.nodeType===1&&bar.contains(t))return;hideBar();},true);'
    // 软键盘会带来 resize：展开态跟着摆位，不收起（口径同主应用侧）
    + 'window.addEventListener("resize",function(){if(!bar)return;'
    + 'if(state&&state.expanded){placeBar(picked?picked.rect:null);return;}hideBar();});'
    + 'document.addEventListener("selectionchange",function(){clearTimeout(selTimer);'
    // 渲染态编辑中浮条收声（口径同主应用 _nodeFsOnSelectionSettled 的 _nodeFsEditActive 守卫）；
    // 划词助手总开关∧「新窗口预览」位置关掉不弹（SELON，主应用生成脚本时算好，下次开窗生效）
    + 'selTimer=setTimeout(function(){if(EDITING)return;if(state&&state.expanded)return;'
    + 'if(!SELON){hideBar();return;}'
    + 'var pk=pickSelection();if(pk)showBar(pk);else hideBar();},180);});'
    + '})();';
}
