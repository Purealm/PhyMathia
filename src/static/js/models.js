const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';
// OpenCode Go 预设（2026-09-14 自 https://opencode.ai/zen/go/v1/models 实时拉取；
// 官方列表会滚动更新——预设清单只是初值，弹窗「获取模型列表」可随时在线刷新）。
// 注意：网关要求请求带 x-opencode-session 头（后端代理已按会话 id 注入，见 main.py）。
const OPENCODE_GO_MODEL_LABELS = {
  'glm-5.3': 'GLM-5.3',
  'glm-5.3-flash': 'GLM-5.3 Flash',
  'glm-5.2': 'GLM-5.2',
  'glm-5.1': 'GLM-5.1',
  'glm-5': 'GLM-5',
  'kimi-k3': 'Kimi K3',
  'kimi-k2.7-code': 'Kimi K2.7 Code',
  'kimi-k2.6': 'Kimi K2.6',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek-v4-flash': 'DeepSeek V4 Flash',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-flash-vision-exp': 'DeepSeek V4 Flash Vision',
  'qwen3.8-max': 'Qwen3.8 Max',
  'qwen3.8-flash': 'Qwen3.8 Flash',
  'qwen3.7-max': 'Qwen3.7 Max',
  'qwen3.7-plus': 'Qwen3.7 Plus',
  'qwen3.6-plus': 'Qwen3.6 Plus',
  'qwen3.5-plus': 'Qwen3.5 Plus',
  'minimax-m3': 'MiniMax M3',
  'minimax-m2.7': 'MiniMax M2.7',
  'minimax-m2.5': 'MiniMax M2.5',
  'mimo-v2.5-pro': 'MiMo V2.5 Pro',
  'mimo-v2.5': 'MiMo V2.5',
  'mimo-v2-pro': 'MiMo V2 Pro',
  'mimo-v2-omni': 'MiMo V2 Omni',
  'longcat-2.0': 'LongCat 2.0',
  'hy3': '混元 Hy3',
  'hy3-preview': '混元 Hy3 Preview',
  'hy4-preview': '混元 Hy4 Preview',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
  'grok-4.6': 'Grok 4.6',
  'grok-4.5': 'Grok 4.5',
  'muse-spark-1.3-contributor': 'Muse Spark 1.3 Contributor',
  'muse-spark-1.2-contributor': 'Muse Spark 1.2 Contributor',
  'omen-alpha': 'Omen Alpha',
};
// DeepSeek 官方预置（模型 id 见 https://api-docs.deepseek.com/），
// 密钥在模型面板 DeepSeek 组头统一填一次（platform.deepseek.com 申请）
// ⚠️ 2026-09-27：**「OpenCode（免费）」预置已整块删除**（用户决定：不需要给它专门标识）。
// 删除理由不是「清单过期」那么简单，是**这批免费模型第三方根本调不通**：
// 逐个真发验证上游 11 个 `-free` 模型，只有 `space-bunny-free` 能被第三方 API 调用，
// 其余 10 个分三类失败，且**都不是重试或过期能解决的**：
//   - 6 个 `FreeTierError`：free tier can only be used from within OpenCode
//     （网关侧写死的策略——免费额度只给 OpenCode 客户端本身，PhyMathia 作为
//      第三方调用方永远调不通）
//   - 2 个 `RegionError`：not available in your country（muse-spark-1.2/1.3-contributor-free）
//   - `deepseek-v4-flash-free`「Model is unavailable」；`jev-1.13-free`「Internal server error」
// 关键认知：**`-free` 后缀只代表「对 OpenCode 客户端免费」，不代表「对第三方 API 可调用」**。
// 留着一个只含 1 个模型的「免费」预置，会让人以为「填个网址就能白嫖一堆模型」。
//
// 仍然想用免费模型的用户走「手动添加」自己配（就是下面这个入口，2026-09-27 实测可用）：
//   供应商填 `opencode`（或任意自定义名）、baseUrl 填 https://opencode.ai/zen/v1、
//   密钥留空、模型名填 space-bunny-free。
// 加模型时可用「手动添加 → ↻ 获取模型列表」拉全量清单（该接口公开可读，不带 Bearer
// 才读得到，见 docs/dev/models-api.md），但**清单只说明「上游列得出」，不说明
// 「调得动」**——要自己发一发验证；上面那三类失败都不会在清单里体现。

// ====== 模型预设注册表 ======
// 添加模型弹窗「预设供应商」页的事实源：name/tagline 展示、baseUrl 预填、
// models 是勾选清单初值（hot = 默认勾选的推荐项）。清单会过期——用户可点
// 「获取模型列表」在线刷新（POST /api/models/list 代理），或用「其他模型」
// 手填，所以预设清单只是方便，不是门槛。
// 模型 id 口径（2026-09-15 核对各家官方文档）：智谱 glm-5.3 系 / Kimi k3 系
// （k2.5 与 moonshot-v1 已于 2026-08-31 下线，勿再加）/ 百炼 qwen3.8 系 /
// OpenAI gpt-6-astra + gpt-5.6 三档 / Gemini 3.x 系 /
// 小米 MiMo v2.6 系（2026-10-11 核对 mimo.mi.com 官方 model.md，v2.5 系 10-21 下线）。
// 标签口径（2026-10-11 用户拍板）：label 一律光模型名，不挂（旗舰）（性价比）这类注解；
// 档位/定位说明放供应商 tagline，不进模型名。
function _presetModels(labels, hotIds = []) {
  return Object.entries(labels).map(([id, label]) => ({ id, label, hot: hotIds.includes(id) }));
}

const MODEL_PRESETS = {
  'opencode-go': {
    name: 'OpenCode Go',
    tagline: '订阅制网关：一个密钥用 GLM / Kimi / DeepSeek / Qwen / GPT 等全家桶',
    baseUrl: OPENCODE_GO_BASE_URL,
    apiKeyHint: '需要订阅密钥（opencode.ai）',
    models: _presetModels(OPENCODE_GO_MODEL_LABELS, ['glm-5.3', 'kimi-k3', 'deepseek-v4-pro', 'hy3']),
  },
  deepseek: {
    name: 'DeepSeek（深度求索）',
    tagline: '官方 API：chat 通用 / reasoner 推理，密钥在 platform.deepseek.com 申请',
    baseUrl: 'https://api.deepseek.com',
    apiKeyHint: 'sk-...',
    docs: 'https://platform.deepseek.com/api_keys',
    models: _presetModels({
      'deepseek-chat': 'DeepSeek Chat',
      'deepseek-reasoner': 'DeepSeek Reasoner',
    }, ['deepseek-chat']),
  },
  zhipu: {
    name: '智谱 GLM',
    tagline: 'BigModel 平台官方 API，GLM-5.3 旗舰（2026-08 上线）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyHint: '密钥在 open.bigmodel.cn 获取',
    docs: 'https://open.bigmodel.cn/usercenter/apikeys',
    models: _presetModels({
      'glm-5.3': 'GLM-5.3',
      'glm-5.3-flash': 'GLM-5.3 Flash',
      'glm-5.2': 'GLM-5.2',
      'glm-5': 'GLM-5',
    }, ['glm-5.3']),
  },
  moonshot: {
    name: 'Kimi（月之暗面）',
    tagline: '官方 API，Kimi K3 旗舰；k2.5 与 moonshot-v1 系列已于 2026-08-31 下线',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKeyHint: 'sk-...',
    docs: 'https://platform.kimi.com/docs/get-api-key',
    models: _presetModels({
      'kimi-k3': 'Kimi K3',
      'kimi-k2.7-code': 'Kimi K2.7 Code',
      'kimi-k2.6': 'Kimi K2.6',
    }, ['kimi-k3']),
  },
  qwen: {
    name: '通义千问（阿里云百炼）',
    tagline: '百炼 OpenAI 兼容模式；qwen-plus / qwen-flash 是指向最新版的稳定别名',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyHint: 'sk-...',
    docs: 'https://bailian.console.aliyun.com/',
    models: _presetModels({
      'qwen3.8-max': 'Qwen3.8 Max',
      'qwen3.8-flash': 'Qwen3.8 Flash',
      'qwen3.7-plus': 'Qwen3.7 Plus',
      'qwen-plus': 'Qwen Plus',
      'qwen-flash': 'Qwen Flash',
    }, ['qwen3.8-max', 'qwen3.8-flash']),
  },
  doubao: {
    name: '豆包（火山方舟）',
    tagline: '字节方舟网关；模型 ID / 接入点在方舟控制台查看，或点「获取模型列表」在线拉取',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyHint: '密钥在 console.volcengine.com/ark 获取',
    docs: 'https://www.volcengine.com/docs/82379/1330310',
    models: [],
  },
  minimax: {
    name: 'MiniMax',
    tagline: '开放平台官方 API（国内站 api.minimaxi.com；国际站把地址换成 api.minimax.io）',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKeyHint: '密钥在 platform.minimaxi.com 获取',
    models: _presetModels({
      'MiniMax-M3': 'MiniMax M3',
      'MiniMax-M2.7-highspeed': 'MiniMax M2.7 高速版',
    }, ['MiniMax-M3']),
  },
  mimo: {
    name: '小米 MiMo',
    tagline: '小米官方 API，v2.6 系 1M 上下文深度思考（ultraspeed 限流需联系官方定制）；v2.5 系 2026-10-21 下线勿再加',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKeyHint: 'sk-...（Token 套餐密钥为 tp-... / ttp-...）',
    docs: 'https://platform.xiaomimimo.com/#/console/api-keys',
    models: _presetModels({
      'mimo-v2.6-pro': 'MiMo V2.6 Pro',
      'mimo-v2.6-flash': 'MiMo V2.6 Flash',
      'mimo-v2.6-pro-ultraspeed': 'MiMo V2.6 Pro UltraSpeed',
    }, ['mimo-v2.6-pro', 'mimo-v2.6-flash']),
  },
  siliconflow: {
    name: '硅基流动',
    tagline: '一个密钥聚合百家开源模型（DeepSeek/Qwen/GLM…），完整清单点「获取模型列表」',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyHint: 'sk-...',
    docs: 'https://cloud.siliconflow.cn/account/ak',
    models: [
      { id: 'deepseek-ai/DeepSeek-V4-Pro', label: 'DeepSeek V4 Pro', hot: true },
      { id: 'Qwen/Qwen3.5-397B-A17B', label: 'Qwen3.5 397B', hot: false },
      { id: 'Qwen/Qwen3-8B', label: 'Qwen3 8B', hot: false },
    ],
  },
  openai: {
    name: 'OpenAI',
    tagline: '官方 API：GPT-6 Astra 旗舰 + GPT-5.6 三档（Sol/Terra/Luna）',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyHint: 'sk-...',
    models: _presetModels({
      'gpt-6-astra': 'GPT-6 Astra',
      'gpt-5.6-sol': 'GPT-5.6 Sol',
      'gpt-5.6-terra': 'GPT-5.6 Terra',
      'gpt-5.6-luna': 'GPT-5.6 Luna',
    }, ['gpt-5.6-terra']),
  },
  gemini: {
    name: 'Google Gemini',
    tagline: 'AI Studio 的 OpenAI 兼容端点；密钥在 aistudio.google.com 免费申请',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyHint: 'AI Studio API 密钥',
    docs: 'https://aistudio.google.com/app/apikey',
    models: _presetModels({
      'gemini-3.1-pro': 'Gemini 3.1 Pro',
      'gemini-3.8-flash': 'Gemini 3.8 Flash',
      'gemini-3.5-flash': 'Gemini 3.5 Flash',
      'gemini-3.1-flash-lite': 'Gemini 3.1 Flash Lite',
    }, ['gemini-3.1-pro', 'gemini-3.8-flash']),
  },
  anthropic: {
    name: 'Anthropic Claude',
    tagline: '官方 OpenAI 兼容端点（api.anthropic.com/v1）',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyHint: 'sk-ant-...',
    models: _presetModels({
      'cla-opus-4-5': 'Claude Opus 4.5',
      'cla-sonnet-4-5': 'Claude Sonnet 4.5',
      'cla-haiku-4-5': 'Claude Haiku 4.5',
    }, ['cla-sonnet-4-5']),
  },
  openrouter: {
    name: 'OpenRouter（聚合）',
    tagline: '数百模型一个密钥；清单变化快，点「获取模型列表」在线拉取（无需密钥）',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyHint: 'sk-or-...',
    docs: 'https://openrouter.ai/keys',
    models: [],
  },
  groq: {
    name: 'Groq',
    tagline: '云端超快推理（免费档可用）；完整清单点「获取模型列表」',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyHint: 'gsk_...',
    docs: 'https://console.groq.com/keys',
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', hot: true },
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', hot: false },
    ],
  },
  ollama: {
    name: 'Ollama（本地）',
    tagline: '本机 Ollama 服务，无需密钥；点「获取模型列表」列出本机已安装模型',
    baseUrl: 'http://localhost:11434/v1',
    apiKeyHint: '本地服务无需密钥',
    keyOptional: true,
    models: [],
  },
  lmstudio: {
    name: 'LM Studio（本地）',
    tagline: '本机 LM Studio 本地服务器（默认端口 1234），无需密钥',
    baseUrl: 'http://localhost:1234/v1',
    apiKeyHint: '本地服务无需密钥',
    keyOptional: true,
    models: [],
  },
  llama: {
    name: 'llama.cpp（本地）',
    tagline: '本机 llama-server（默认端口 8080），无需密钥',
    baseUrl: 'http://localhost:8080/v1',
    apiKeyHint: '本地服务无需密钥',
    keyOptional: true,
    models: [],
  },
};
// const 声明不会挂到全局对象上：显式挂 window，供测试与跨模块读取注册表
window.MODEL_PRESETS = MODEL_PRESETS;

const MODELS_STORAGE_KEY = 'phymathia_user_models';
// 步骤 06 方案甲：模型配置与密钥是本机共享层——本地显示缓存走「全机共享物理键」，
// 绕过 config.js 的账号前缀垫片（否则非 default 账号各存一份缓存互相推盖）。
// 旧版按账号命名空间遗留的明文密钥仍经垫片 localStorage 读取，只在补缺迁移时上送。
const MODELS_REVISION_KEY = 'phymathia_models_revision';
function _modelsRawLs() {
  try { return (typeof _RAW_LS !== 'undefined' && _RAW_LS) ? _RAW_LS : localStorage; }
  catch (e) { return localStorage; }
}
function _modelsLsGet(key) { try { return _modelsRawLs().getItem(key); } catch (e) { return null; } }
function _modelsLsSet(key, value) { try { _modelsRawLs().setItem(key, String(value)); } catch (e) {} }
function _modelsLsRemove(key) { try { _modelsRawLs().removeItem(key); } catch (e) {} }
// 供备份导出等模块读取全机共享模型缓存（非 default 账号也能读到同一份）
window.phyModelsLsGet = _modelsLsGet;
// 密钥后端代管（2026-12-27）：localStorage 与前端持久状态不再保存明文 apiKey/组密钥；
// 浏览器端只保留服务端下发的脱敏状态（hasKey/keySource/keyHint/groupKeyStatus），
// 用户本次新输入的明文仅暂存于内存 _pendingEntryKeys/_pendingGroupKeys，POST 成功后即刻清除。
const MODEL_GROUP_KEYS_STORAGE = 'phymathia_model_group_keys';
const MODEL_KEY_MIGRATION_DONE_KEY = 'phymathia_key_migration_v2';
/** @type {Record<string, { hasKey: boolean, keyHint: string }>} */
let modelGroupKeyStatus = {};
/** @type {Record<string, string>} */
let _pendingEntryKeys = {};
/** @type {Record<string, string>} */
let _pendingGroupKeys = {};
/** @type {Record<string, string>} */
let _legacyLocalEntryKeys = {};
/** @type {Record<string, string>} */
let _legacyLocalGroupKeys = {};
let _mcClearKeyPending = false;

function _stripModelApiKey(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  if (!('apiKey' in cfg)) return cfg;
  const copy = { ...cfg };
  delete copy.apiKey;
  return copy;
}

function hasGroupKey(provider) {
  const p = String(provider || '');
  if (!p) return false;
  if (_pendingGroupKeys[p]) return true;
  return !!(modelGroupKeyStatus[p] && modelGroupKeyStatus[p].hasKey);
}
window.hasGroupKey = hasGroupKey;

function getGroupKeyHint(provider) {
  const p = String(provider || '');
  return (modelGroupKeyStatus[p] && modelGroupKeyStatus[p].keyHint) || '';
}

function modelHasKey(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.id && _pendingEntryKeys[cfg.id]) return true;
  if (cfg.hasKey) return true;
  if (cfg.provider && hasGroupKey(cfg.provider)) return true;
  return false;
}
window.modelHasKey = modelHasKey;
// 供应商级开关（2026-11-19，模仿 zcode 的供应商 toggle）：按 provider 记「已停用」，
// 键缺失＝启用。停用＝该供应商全部模型从聊天模型下拉里消失；设置页仍列出整组，
// 好让人重新打开。与单模型的 enabled 互相独立——先关供应商再打开，各模型原本的
// 开关状态原样保留，所以不能用「批量改 enabled」来冒充这层开关。
const MODEL_DISABLED_PROVIDERS_STORAGE = 'phymathia_model_disabled_providers';
let modelDisabledProviders = {};
// 分组折叠：默认全部收起（2026-11-13 用户反馈：供应商一多，打开模型面板时每组都
// 摊开，列表被撑到要滚动才能找）。这里存的是「用户手动展开过的组」白名单——
// 没记过＝收起，只有显式点开过才展开；新加的分组天然落在收起态。
// 展开态只在内存里活到刷新（不落 localStorage），保证每次开页默认仍是收起；
// 但本次会话内的重渲染（改组密钥 / 增删模型）要保留用户点开过的组，别把他手里的
// 操作收走。语义从「折叠表」翻成「展开白名单」，正是为了让缺省值落在收起。
const _modelGroupExpanded = {};

function isModelGroupCollapsed(provider) {
  return _modelGroupExpanded[provider] !== true;
}
// 顶层 const 不挂全局：显式挂 window，供冒烟直接读默认态（同 MODEL_PRESETS 口径）
window.isModelGroupCollapsed = isModelGroupCollapsed;

function loadGroupKeys() {
  // 仅一次性捕获旧版 localStorage 遗留的明文组密钥，待 syncModelsConfigFromServer 迁移上送；
  // 不再把明文塞进持久内存变量 modelGroupKeys。
  _legacyLocalGroupKeys = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(MODEL_GROUP_KEYS_STORAGE) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) _legacyLocalGroupKeys[k] = v.trim();
      }
    }
  } catch {}
}

function loadDisabledProviders() {
  try {
    const parsed = JSON.parse(_modelsLsGet(MODEL_DISABLED_PROVIDERS_STORAGE) || '{}');
    modelDisabledProviders = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      ? Object.fromEntries(Object.entries(parsed).filter(([, v]) => v === true))
      : {};
  } catch { modelDisabledProviders = {}; }
}

// 只存停用的（键缺失＝启用）：读方一律走 isProviderEnabled，不需要「启用表」第二份状态
function isProviderEnabled(provider) {
  return modelDisabledProviders[String(provider || '')] !== true;
}

// 兼容保留：不再返回明文，只返回空串，杜绝任何调用方误以为能拿到明文。
function getGroupKey(provider) {
  void provider;
  return '';
}

// 组密钥写入（密钥后端代管版）：
//  · 非空新密钥只暂存 _pendingGroupKeys[provider] 等待 POST 上送，绝不落 localStorage
//  · 空串＝显式清空：记 provider 进 clearKeys，服务端仅删该组密钥，单条目自有钥不受影响
function saveGroupKey(provider, key) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return; }
  const p = String(provider || '').trim();
  if (!p) return;
  const next = String(key == null ? '' : key).trim();
  if (next) {
    _pendingGroupKeys[p] = next;
    _pendingProviderKeyClears = _pendingProviderKeyClears.filter(x => x !== p);
    modelGroupKeyStatus[p] = { hasKey: true, keyHint: '' };
    for (const cfg of userModelConfigs) {
      if (cfg.provider !== p) continue;
      if (cfg.keySource !== 'model') {
        cfg.hasKey = true;
        cfg.keySource = 'group';
      }
    }
  } else {
    delete _pendingGroupKeys[p];
    _markProviderKeyCleared(p);
    modelGroupKeyStatus[p] = { hasKey: false, keyHint: '' };
    for (const cfg of userModelConfigs) {
      if (cfg.provider !== p) continue;
      if (cfg.keySource !== 'model' && !_pendingEntryKeys[cfg.id]) {
        cfg.hasKey = false;
        cfg.keySource = null;
        cfg.keyHint = '';
      }
    }
  }
  // 本组旧迁移暂存已被本次显式新值/清空取代：从 _legacyLocalGroupKeys 剔除并回写剩余未迁旧组钥，
  // 绝不裸 removeItem 把其它组还没上送服务端的旧组钥一起从 localStorage 抹掉。
  delete _legacyLocalGroupKeys[p];
  try {
    if (Object.keys(_legacyLocalGroupKeys).length > 0) {
      localStorage.setItem(MODEL_GROUP_KEYS_STORAGE, JSON.stringify(_legacyLocalGroupKeys));
    } else {
      localStorage.removeItem(MODEL_GROUP_KEYS_STORAGE);
    }
  } catch (e) {}
  _markModelsPending();
  saveUserModels();
  _refreshGroupKeyBadges(p);
}

// 备份导入通道（ui-backup.js 调用）：新版备份不再含组密钥明文；
// 若导入旧版历史备份中带有非空组密钥明文且服务端当前未配置，经 saveGroupKey 一次性上送。
function importModelGroupKeys(incoming) {
  if (!incoming || typeof incoming !== 'object') return;
  for (const [provider, key] of Object.entries(incoming)) {
    if (typeof key !== 'string' || !key.trim()) continue;
    if (!hasGroupKey(provider)) saveGroupKey(provider, key.trim());
  }
}

// 输入过程中就地刷新组内条目的密钥徽标——不重建 DOM（会丢输入框焦点），
// 完整的重渲染留给 onchange（失焦）触发
function _refreshGroupKeyBadges(provider) {
  try {
    document.querySelectorAll('#modelList .model-group').forEach(g => {
      if (g.getAttribute('data-provider') !== provider) return;
      const has = hasGroupKey(provider);
      const html = has ? UI_ICON_SVG.check + ' 密钥已配置' : UI_ICON_SVG.key + ' 密钥可留空（后端环境变量）';
      g.querySelectorAll('.model-item-key').forEach(el => { el.innerHTML = html; });
    });
  } catch (e) {}
}

function toggleModelGroup(provider) {
  // 当前收起 → 这次动作是展开（白名单置 true）；当前展开 → 这次动作是收起
  const expanded = isModelGroupCollapsed(provider);
  _modelGroupExpanded[provider] = expanded;
  // 就地切换可见性，不重建列表——重建会让本次点击的按钮脱离 DOM，
  // 冒泡到 document 的“点外关闭”监听时 contains=false，面板被误关。
  // 因此收起态也必须把 .model-group-body 渲染出来（只是 display:none），
  // 否则初始收起时点「展开」只有箭头翻转、组内条目却出不来。
  document.querySelectorAll('#modelList .model-group').forEach(g => {
    if (g.getAttribute('data-provider') !== provider) return;
    const body = g.querySelector('.model-group-body');
    const btn = g.querySelector('.model-group-toggle');
    if (body) body.style.display = expanded ? '' : 'none';
    if (btn) {
      btn.textContent = expanded ? '▼' : '▶';
      btn.title = expanded ? '折叠' : '展开';
    }
  });
}

// 分组密钥失焦提交：全量重渲染（刷新组内徽标）+ 输入框闪绿提示保存成功。
// 空值只可能是人主动清空（或密码管理器把框清掉）——清空前确认一次：点开面板、
// 按了下退格再点别处，不该把整组密钥抹掉（旧版 oninput 逐键落盘，这种手滑当场
// 就写进了 auth.json）。逐键保存已经删掉：只有失焦这一处落盘。
function saveGroupKeyCommitted(provider, inputEl) {
  const raw = String((inputEl && inputEl.value) || '').trim();
  // 输入框默认留空（不回填明文）：失焦留空表示不修改，清空须走显式「清除」按钮
  if (!raw) return;
  saveGroupKey(provider, raw);
  renderModelList();
  renderModelSelects();
  try {
    const fresh = document.querySelector('#modelList .model-group[data-provider="' + CSS.escape(provider) + '"] .model-group-key');
    if (fresh) {
      fresh.classList.add('saved-flash');
      setTimeout(() => fresh.classList.remove('saved-flash'), 1200);
    }
  } catch (e) {}
}

function clearGroupKeyCommitted(provider) {
  const preset = MODEL_PRESETS[provider];
  const name = (preset && preset.name) || provider;
  if (!confirm('清空「' + name + '」的分组密钥？组内继承该密钥的模型会一起失去密钥。')) return;
  saveGroupKey(provider, '');
  renderModelList();
  renderModelSelects();
}

let userModelConfigs = [];
let activeModels = { agent_model: '', html_model: '', descriptor_model: '', quiz_model: '', graph_model: '', branch_model: '' };

// 思考程度：2026-10-11 起改挂**槽位**（activeModels 的 <role>_thinking 键），不再挂模型条目
// ——同一个模型主聊天要深思、出题/可视化不要，档位跟着用途走而不是跟着模型走。取值：
// 档位取值与发送语义见 llm_common.thinking_request_params（后端唯一映射表）。
// 2026-10-25 滑块重做：档位组＝真实 API 档，不再有「跟随默认」档——'' 存储语义
// 保留（不发思考参数），只是界面不再展示；无效存量档按语义就近改写（见
// _thinkingDisplayValue）。布尔开关族（qwen/zhipu 旧代/ollama/mimo）只有 开/关；
// effort 族 关/低/中/高 四档（reasoning_effort none/low/medium/high 一一对应）；
// 智谱 5.x（glm-5.3 等，思考关不掉）低/高/最高 三档（reasoning_effort low/high/max）。
const THINKING_LEVELS = ['low', 'high', 'max']; // 历史遗留档位（存储兼容用，界面不再提供）
const THINKING_BOOLEAN_PROVIDERS = ['qwen', 'zhipu', 'ollama', 'mimo'];
// 智谱 5.x：思考恒开、强度走 reasoning_effort（与后端 _ZHIPU_EFFORT_MODEL_RE 同口径）
const THINKING_ZHIPU_EFFORT_RE = /^glm-[5-9](\.|$)/;
window.THINKING_LEVELS = THINKING_LEVELS;
window.THINKING_BOOLEAN_PROVIDERS = THINKING_BOOLEAN_PROVIDERS;

// 槽位思考档位选项（纯函数，冒烟直测）：按供应商族给「真实存在」的档——
// 布尔族 关/开 两档；effort 族 关/低/中/高/最高 五档（off/low/medium/high/max 同名
// 直发，不认 max 的端点由后端 400 降级链降 high）；智谱 5.x（model 匹配 glm-5+）
// 低/高/最高 三档（关不掉思考，不给「关」假档）。
// 2026-11-13 用户拍板 C：六槽档组完全一致，不再给 Φ（graph）单开「自动」('') 首档。
// 旧的 '' 一值两义（Φ＝不发参数走相位默认／其余五槽＝跟随主槽）正是界面与实际发送
// 对不上的根源；现在槽位留空统一只表示「跟随主槽」，Φ 面板按钮仍是显式覆盖出口。
// role 参数保留仅为兼容既有调用点与冒烟，档组不再按角色分叉。
function _thinkingOptionsFor(provider, role, model) {
  const opts = [];
  const p = String(provider || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (p === 'zhipu' && THINKING_ZHIPU_EFFORT_RE.test(m)) {
    opts.push({ value: 'low', label: '思考：低' }, { value: 'high', label: '思考：高' }, { value: 'max', label: '思考：最高' });
  } else if (THINKING_BOOLEAN_PROVIDERS.includes(p)) {
    opts.push({ value: 'off', label: '思考：关' }, { value: 'on', label: '思考：开' });
  } else {
    opts.push({ value: 'off', label: '思考：关' }, { value: 'low', label: '思考：低' }, { value: 'medium', label: '思考：中' }, { value: 'high', label: '思考：高' }, { value: 'max', label: '思考：最高' });
  }
  return opts;
}

// 滑块档位（纯函数，冒烟直测）：选项转滑块档（值已按强度升序），附短标签与悬浮说明
function _thinkingSliderEntries(options) {
  const short = { off: '关', on: '开', low: '低', medium: '中', high: '高', max: '最高' };
  const titles = {
    off: '强制关闭思考', on: '开启思考',
    low: '低强度思考', medium: '中等强度思考', high: '高强度思考', max: '最高强度思考',
  };
  return (options || []).map(o => ({ value: o.value, short: short[o.value] || o.value, title: titles[o.value] || o.label || '' }));
}

// 存储值 → 滑块显示档（纯函数，冒烟直测）：现值在档组里原样返回；否则按语义就近
// ——''（不发参数）回该族「模型默认」对应的档（布尔族默认开、effort 族默认中、
// 智谱 5.x 默认最高）；旧强度档回最近可表达档（max/on/ultra→最右，low/high→同名或
// 最右，off→「关」或最左）。只决定显示与改写落点，不改「不发参数」的存量语义
function _thinkingDisplayValue(current, entries) {
  const list = entries || [];
  if (list.some(e => e.value === current)) return current;
  const vals = list.map(e => e.value);
  const last = vals[vals.length - 1] || '';
  if (current === '') {
    if (vals.includes('medium')) return 'medium';
    if (vals.includes('max')) return 'max';
    if (vals.includes('on')) return 'on';
    return last;
  }
  if (['max', 'on', 'ultra'].includes(current)) return last;
  if (current === 'off') return vals.includes('off') ? 'off' : (vals[0] || '');
  if (vals.includes(current)) return current;
  return last;
}

function loadUserModels() {
  _legacyLocalEntryKeys = {};
  try {
    const raw = _modelsLsGet(MODELS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    userModelConfigs = Array.isArray(parsed) ? parsed.filter(m => m && typeof m === 'object').map(m => {
      if (typeof m.apiKey === 'string' && m.apiKey.trim() && m.id) {
        _legacyLocalEntryKeys[m.id] = m.apiKey.trim();
      }
      return _stripModelApiKey(m);
    }) : [];
  } catch { userModelConfigs = []; }
  // 当前账号命名空间里旧版遗留的明文条目钥（共享缓存里没有，经垫片单独捕获）
  try {
    const legacyRaw = localStorage.getItem(MODELS_STORAGE_KEY);
    if (legacyRaw) {
      const legacyParsed = JSON.parse(legacyRaw);
      if (Array.isArray(legacyParsed)) {
        for (const m of legacyParsed) {
          if (m && typeof m === 'object' && m.id && typeof m.apiKey === 'string' && m.apiKey.trim()) {
            if (!_legacyLocalEntryKeys[m.id]) _legacyLocalEntryKeys[m.id] = m.apiKey.trim();
          }
        }
      }
    }
  } catch (e) {}
  loadGroupKeys();
  loadDisabledProviders();
}

function _hasPendingLegacyLocalKeys() {
  return Object.keys(_legacyLocalEntryKeys).length > 0
    || Object.keys(_legacyLocalGroupKeys).length > 0;
}

function _persistSanitizedModelsToLocal() {
  try {
    // 旧版明文密钥尚未确认迁移到服务端之前，严禁先擦除 localStorage 里的旧明文，
    // 否则一旦迁移 POST 失败，刷新后旧密钥会永久丢失。
    if (_hasPendingLegacyLocalKeys()) return;
    const clean = userModelConfigs.map(_stripModelApiKey);
    _modelsLsSet(MODELS_STORAGE_KEY, JSON.stringify(clean));
    _modelsLsRemove(MODEL_GROUP_KEYS_STORAGE);
    try { localStorage.removeItem(MODEL_GROUP_KEYS_STORAGE); } catch (e) {}
  } catch (e) {}
}

function saveUserModels() {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return;
  _persistSanitizedModelsToLocal();
  scheduleModelsSync();
}

// ====== 模型配置服务端同步（T284 → 2026-12-31 步骤 06 方案甲 / D5-3） ======
// 真相源＝本机共享 `<data-dir>/models.json` 与 `<data-dir>/auth.json`（服务端单一裁判，
// 全机共享，切学习档案不换配置/Key）。版本模型：服务端单调递增 revision；写请求带
// baseRevision，冲突 409 回最新 canonical 配置，前端重拉后只重放本次改动的字段/条目。
// 废除旧规则：不再按 updatedAt/Date.now() 比大小、不写乐观时间戳、GET 失败/服务端空
// 绝不自动整包 push。localStorage 只作全机共享显示缓存（新明文 Key 仍只活内存）。
const MODELS_CONFIG_SYNC_PATH = '/api/models/config';
let _modelsSyncTimer = null;
let _modelsSyncInflight = false;
let _modelsSyncPromise = null;
let _modelsBaseUrlDirty = false;
let _modelsDirtyAfterInflight = false;
let _modelsRevision = 0; // 服务端确认的 revision（唯一版本凭据）
let _modelsPendingEpoch = 0; // 每次本地改动 +1：回包时判断发送后是否又有新改动
// 本次改动集合（409 重拉后只重放这些，不拿旧整包快照盖掉别人改的条目）
const _pendingModelUpserts = new Set();
const _pendingModelDeletes = new Set();
let _pendingActiveModels = false;
let _pendingDisabledProviders = false;
// 显式清空清单：条目钥与供应商组钥拆开（clearModelIds / clearProviderKeys），
// 消除「模型 id 与 provider 同名」被双滤误删；成功才销账（失败留着下次重试）。
let _pendingModelKeyClears = [];
let _pendingProviderKeyClears = [];
function _markModelsPending() { _modelsPendingEpoch++; }
function _markModelKeyCleared(id) {
  const mid = String(id || '');
  if (!mid) return;
  if (!_pendingModelKeyClears.includes(mid)) _pendingModelKeyClears.push(mid);
}
function _markProviderKeyCleared(provider) {
  const p = String(provider || '');
  if (!p) return;
  if (!_pendingProviderKeyClears.includes(p)) _pendingProviderKeyClears.push(p);
}
function _hasPendingModelsSync() {
  return _pendingModelUpserts.size > 0 || _pendingModelDeletes.size > 0
    || _pendingActiveModels || _pendingDisabledProviders
    || _pendingModelKeyClears.length > 0 || _pendingProviderKeyClears.length > 0
    || Object.keys(_pendingEntryKeys).length > 0 || Object.keys(_pendingGroupKeys).length > 0;
}
function _toastModelsConflict() {
  try {
    if (typeof showToast === 'function') showToast('模型配置已被其他页面更新，请重试', 4000);
  } catch (e) {}
}

// 本次改动增量包：只发改动的条目/字段（baseRevision 存在即增量模式）。
function _modelsSyncBlob() {
  const modelsForPost = [];
  for (const cfg of userModelConfigs) {
    if (!cfg || !cfg.id || !_pendingModelUpserts.has(cfg.id)) continue;
    const clean = _stripModelApiKey(cfg);
    if (_pendingEntryKeys[cfg.id]) clean.apiKey = _pendingEntryKeys[cfg.id];
    modelsForPost.push(clean);
  }
  const groupKeysForPost = {};
  for (const [p, k] of Object.entries(_pendingGroupKeys)) {
    if (typeof k === 'string' && k.trim()) groupKeysForPost[p] = k.trim();
  }
  const payload = {
    baseRevision: _modelsRevision,
    userModels: modelsForPost,
    modelGroupKeys: groupKeysForPost,
    clearModelIds: _pendingModelKeyClears.slice(),
    clearProviderKeys: _pendingProviderKeyClears.slice(),
  };
  if (_pendingModelDeletes.size > 0) payload.deleteModelIds = Array.from(_pendingModelDeletes);
  if (_pendingActiveModels) payload.activeModels = activeModels;
  if (_pendingDisabledProviders) payload.disabledProviders = modelDisabledProviders;
  return payload;
}

// 服务端 canonical 配置 → 内存＋共享显示缓存（无本地挂起改动时整体采纳）。
function _adoptCanonical(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (Array.isArray(cfg.userModels)) {
    userModelConfigs = cfg.userModels.filter(m => m && typeof m === 'object').map(_stripModelApiKey);
  }
  if (cfg.groupKeyStatus && typeof cfg.groupKeyStatus === 'object') {
    modelGroupKeyStatus = { ...cfg.groupKeyStatus };
  } else {
    modelGroupKeyStatus = {};
  }
  if (cfg.activeModels && typeof cfg.activeModels === 'object') activeModels = { ...cfg.activeModels };
  if (cfg.disabledProviders && typeof cfg.disabledProviders === 'object' && !Array.isArray(cfg.disabledProviders)) {
    modelDisabledProviders = { ...cfg.disabledProviders };
  }
  _modelsRevision = Number(cfg.revision) || 0;
  try {
    _persistSanitizedModelsToLocal();
    _modelsLsSet('phymathia_active_models', JSON.stringify(activeModels));
    _modelsLsSet(MODEL_DISABLED_PROVIDERS_STORAGE, JSON.stringify(modelDisabledProviders));
    _modelsLsSet(MODELS_REVISION_KEY, String(_modelsRevision));
  } catch (e) {}
  return true;
}

// 兼容旧冒烟/调用名：采纳服务端 blob 并镜像本地
function _adoptModelsConfig(blob) {
  return _adoptCanonical(blob);
}

// 409 重拉或发送后又有新改动：以最新 canonical 为底，把当前挂起改动叠上去，
// 只重放本次实际改动的条目/字段（不拿旧整包快照重盖别人改的条目）。
function _adoptCanonicalWithPending(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const serverModels = Array.isArray(cfg.userModels)
    ? cfg.userModels.filter(m => m && typeof m === 'object').map(_stripModelApiKey)
    : [];
  const serverById = new Map();
  for (const m of serverModels) { if (m && m.id) serverById.set(m.id, m); }
  for (const id of _pendingModelDeletes) serverById.delete(id);
  const localById = new Map();
  for (const m of userModelConfigs) { if (m && m.id) localById.set(m.id, m); }
  for (const id of _pendingModelUpserts) {
    const local = localById.get(id);
    if (local) serverById.set(id, { ...(serverById.get(id) || {}), ..._stripModelApiKey(local) });
  }
  const merged = [];
  const seen = new Set();
  for (const m of serverModels) {
    const id = m && m.id;
    if (!id || seen.has(id) || !serverById.has(id)) continue;
    merged.push(serverById.get(id));
    seen.add(id);
  }
  for (const [id, m] of serverById) {
    if (!seen.has(id)) { merged.push(m); seen.add(id); }
  }
  userModelConfigs = merged;
  _modelsRevision = Number(cfg.revision) || 0;
  if (cfg.groupKeyStatus && typeof cfg.groupKeyStatus === 'object') {
    modelGroupKeyStatus = { ...cfg.groupKeyStatus };
  }
  if (!_pendingActiveModels && cfg.activeModels && typeof cfg.activeModels === 'object') {
    activeModels = { ...cfg.activeModels };
  }
  if (!_pendingDisabledProviders && cfg.disabledProviders && typeof cfg.disabledProviders === 'object'
      && !Array.isArray(cfg.disabledProviders)) {
    modelDisabledProviders = { ...cfg.disabledProviders };
  }
  try {
    _persistSanitizedModelsToLocal();
    _modelsLsSet('phymathia_active_models', JSON.stringify(activeModels));
    _modelsLsSet(MODEL_DISABLED_PROVIDERS_STORAGE, JSON.stringify(modelDisabledProviders));
    _modelsLsSet(MODELS_REVISION_KEY, String(_modelsRevision));
  } catch (e) {}
  return true;
}

function _refreshModelsUiAfterAdopt() {
  try {
    const active = document.activeElement;
    if (!active || !active.classList || !active.classList.contains('model-group-key')) {
      renderModelList();
      renderModelSelects();
    }
    for (const provider of Object.keys(modelGroupKeyStatus)) _refreshGroupKeyBadges(provider);
  } catch (e) {}
}

function _modelsCurrentAccountId() {
  try {
    if (typeof phyCurrentAccountId === 'function') return phyCurrentAccountId();
  } catch (e) {}
  return (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) ? String(ACCOUNT_ID) : 'default';
}

function scheduleModelsSync(delay = 400) {
  clearTimeout(_modelsSyncTimer);
  // A-10.5：防抖队列捕获发起账号，延迟重放显式带它
  const frozenAccount = _modelsCurrentAccountId();
  _modelsSyncTimer = setTimeout(() => { _modelsSyncTimer = null; flushModelsSync(frozenAccount); }, delay);
}

function _confirmSentPending(sent, sentBodyEntryIds) {
  for (const [id, k] of Object.entries(sent.entryKeys)) {
    if (sentBodyEntryIds.has(id) && _pendingEntryKeys[id] === k) delete _pendingEntryKeys[id];
  }
  for (const [p, k] of Object.entries(sent.groupKeys)) {
    if (_pendingGroupKeys[p] === k) delete _pendingGroupKeys[p];
  }
  if (_modelsPendingEpoch === sent.epoch) {
    for (const id of sent.upserts) _pendingModelUpserts.delete(id);
    for (const id of sent.deletes) _pendingModelDeletes.delete(id);
    _pendingModelKeyClears = _pendingModelKeyClears.filter(x => !sent.modelClears.includes(x));
    _pendingProviderKeyClears = _pendingProviderKeyClears.filter(x => !sent.providerClears.includes(x));
    if (sent.active) _pendingActiveModels = false;
    if (sent.disabled) _pendingDisabledProviders = false;
  }
}

async function flushModelsSync(accountId) {
  if (_modelsSyncInflight) { _modelsDirtyAfterInflight = true; return false; }
  if (!_hasPendingModelsSync()) return true;
  const frozenAccount = accountId || _modelsCurrentAccountId();
  _modelsSyncInflight = true;
  const sent = {
    epoch: _modelsPendingEpoch,
    upserts: new Set(_pendingModelUpserts),
    deletes: new Set(_pendingModelDeletes),
    entryKeys: { ..._pendingEntryKeys },
    groupKeys: { ..._pendingGroupKeys },
    modelClears: _pendingModelKeyClears.slice(),
    providerClears: _pendingProviderKeyClears.slice(),
    active: _pendingActiveModels,
    disabled: _pendingDisabledProviders,
  };
  let payload = _modelsSyncBlob();
  const run = (async () => {
    let ok = false;
    let attempts = 0;
    try {
      while (attempts < 3) {
        attempts += 1;
        const sentBodyEntryIds = new Set(payload.userModels.filter(m => m && m.id && m.apiKey).map(m => m.id));
        let resp = null;
        try {
          resp = await fetch(MODELS_CONFIG_SYNC_PATH, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Phymathia-Account-Id': frozenAccount,
            },
            body: JSON.stringify(payload),
          });
        } catch (e) { break; }
        if (resp.ok) {
          ok = true;
          _modelsBaseUrlDirty = false;
          const data = await resp.json().catch(() => null);
          _confirmSentPending(sent, sentBodyEntryIds);
          if (_modelsPendingEpoch !== sent.epoch) _modelsDirtyAfterInflight = true;
          const cfg = (data && data.config) ? data.config : data;
          if (cfg && typeof cfg === 'object') {
            if (_modelsPendingEpoch === sent.epoch) _adoptCanonical(cfg);
            else _adoptCanonicalWithPending(cfg);
            _refreshModelsUiAfterAdopt();
          }
          break;
        }
        if (resp.status === 409) {
          const data = await resp.json().catch(() => null);
          const cfg = data && (data.config || data);
          if (!cfg || typeof cfg !== 'object') break;
          // 重拉最新 canonical，把本次挂起改动叠上去再提交（只重放本次改动）
          _adoptCanonicalWithPending(cfg);
          _refreshModelsUiAfterAdopt();
          if (attempts >= 3) { _toastModelsConflict(); break; }
          payload = _modelsSyncBlob();
          continue;
        }
        break;
      }
    } finally {
      _modelsSyncInflight = false;
      _modelsSyncPromise = null;
      // 只在「发送期间又有新改动」时立刻续传；失败保留 pending 等下次用户改动或
      // 发送前补传（ensureModelsSynced）再试，绝不在离线时 0ms 无限重试。
      if (_modelsDirtyAfterInflight) {
        _modelsDirtyAfterInflight = false;
        scheduleModelsSync(0);
      }
    }
    return ok;
  })();
  _modelsSyncPromise = run;
  return run;
}

async function ensureModelsSynced() {
  if (!_modelsBaseUrlDirty) return;
  if (_modelsSyncTimer != null) {
    clearTimeout(_modelsSyncTimer);
    _modelsSyncTimer = null;
  }
  if (!_modelsSyncInflight) {
    // 无 timer 无 inflight（如上次立即上传已失败）：发送前主动补传一次
    await flushModelsSync();
  } else if (_modelsSyncPromise) {
    try { await _modelsSyncPromise; } catch (e) {}
    if (_modelsBaseUrlDirty && !_modelsSyncInflight) await flushModelsSync();
  }
}

// #640：直发 /api/models/chat 的链路（出题、评分、解析、Φ 助手等）发送前统一过这里——
// 刚改完 base_url 而上传失败时，先等本地配置补传落库再发，避免本次请求按服务端旧地址发出。
// 失败静默：后端 _resolve_model 已强制收敛到已保存地址并锁 origin，安全底线不破。
async function syncModelsConfigBeforeSend() {
  if (!_modelsBaseUrlDirty) return;
  try { await ensureModelsSynced(); } catch (e) {}
}

function _legacyKeyPromptHint(key) {
  const text = String(key || '').trim();
  if (!text) return '';
  return text.length < 8 ? '已配置' : '****' + text.slice(-4);
}

// A-7：旧 localStorage 明文密钥迁移改为「补缺上送」——不再由 serverTs=0 或同步戳触发。
// 仅当共享配置已初始化、对应条目/供应商服务端缺钥、且当前账号命名空间确有遗留明文时，
// 经一次性明确提示（显示条目/供应商＋掩码尾号）后补缺上送；服务端已有钥不覆盖，
// POST 成功才擦本地明文，失败保留重试。
async function _maybeMigrateLegacyLocalKeys(serverBlob) {
  const hasLegacyEntries = Object.keys(_legacyLocalEntryKeys).length > 0;
  const hasLegacyGroups = Object.keys(_legacyLocalGroupKeys).length > 0;
  if (!hasLegacyEntries && !hasLegacyGroups) return false;
  const serverModels = (serverBlob && Array.isArray(serverBlob.userModels)) ? serverBlob.userModels : [];
  const serverInitialized = Number(serverBlob && serverBlob.revision) > 0 || serverModels.length > 0;
  if (!serverInitialized) return false; // 共享配置尚未初始化：不自动上送
  const serverById = new Map(serverModels.filter(m => m && m.id).map(m => [m.id, m]));
  const serverGroupStatus = (serverBlob && serverBlob.groupKeyStatus && typeof serverBlob.groupKeyStatus === 'object')
    ? serverBlob.groupKeyStatus : {};
  const localIds = new Set(userModelConfigs.filter(m => m && m.id).map(m => m.id));
  const planEntries = [];
  for (const [id, k] of Object.entries(_legacyLocalEntryKeys)) {
    if (!localIds.has(id)) continue;
    const sm = serverById.get(id);
    if (sm && sm.keySource === 'model') continue; // 服务端已有条目钥：不覆盖
    const cfg = userModelConfigs.find(m => m && m.id === id);
    planEntries.push({ id, key: k, label: (cfg && (cfg.label || cfg.model)) || id, hint: _legacyKeyPromptHint(k) });
  }
  const planGroups = [];
  for (const [p, k] of Object.entries(_legacyLocalGroupKeys)) {
    if (serverGroupStatus[p] && serverGroupStatus[p].hasKey) continue; // 服务端已有组钥：不覆盖
    planGroups.push({ provider: p, key: k, hint: _legacyKeyPromptHint(k) });
  }
  if (!planEntries.length && !planGroups.length) {
    _legacyLocalEntryKeys = {};
    _legacyLocalGroupKeys = {};
    _persistSanitizedModelsToLocal();
    try { localStorage.setItem(MODEL_KEY_MIGRATION_DONE_KEY, '1'); } catch (e) {}
    return false;
  }
  const lines = [];
  for (const item of planEntries) lines.push('· 模型「' + item.label + '」的密钥 ' + item.hint);
  for (const item of planGroups) lines.push('· 供应商「' + item.provider + '」的组密钥 ' + item.hint);
  const message = '发现旧版本机保存的 API 密钥尚未进入本机共享密钥库：\n' + lines.join('\n')
    + '\n\n是否补传到本机共享密钥库？（服务端已有密钥不会被覆盖）';
  let confirmed = false;
  try {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') confirmed = !!window.confirm(message);
    else if (typeof confirm === 'function') confirmed = !!confirm(message);
  } catch (e) { confirmed = false; }
  if (!confirmed) return false; // 用户未确认：保留本地明文，不上送
  for (const item of planEntries) {
    if (!_pendingEntryKeys[item.id]) _pendingEntryKeys[item.id] = item.key;
    _pendingModelUpserts.add(item.id);
    _markModelsPending();
  }
  for (const item of planGroups) {
    if (!_pendingGroupKeys[item.provider]) _pendingGroupKeys[item.provider] = item.key;
    _markModelsPending();
  }
  const flushed = await flushModelsSync();
  if (!flushed) return false; // 失败保留旧 localStorage 以便下次重试
  _legacyLocalEntryKeys = {};
  _legacyLocalGroupKeys = {};
  _persistSanitizedModelsToLocal();
  try { localStorage.setItem(MODEL_KEY_MIGRATION_DONE_KEY, '1'); } catch (e) {}
  return true;
}

// 启动对齐（A-7）：只 GET 采纳服务端 canonical 配置；503 损坏或 GET 失败绝不 push。
async function syncModelsConfigFromServer() {
  _modelsRevision = Number(_modelsLsGet(MODELS_REVISION_KEY) || 0) || 0;
  let blob = null;
  let storageCorrupt = false;
  try {
    const resp = await fetch(MODELS_CONFIG_SYNC_PATH, { cache: 'no-cache' });
    if (resp.ok) blob = await resp.json();
    else if (resp.status === 503) storageCorrupt = true;
  } catch (e) {}
  if (storageCorrupt) return;
  if (!blob || typeof blob !== 'object') return;
  _pendingModelKeyClears = [];
  _pendingProviderKeyClears = [];
  _adoptCanonical(blob);
  try { await _maybeMigrateLegacyLocalKeys(blob); } catch (e) {}
}

// 切回标签页时对齐其他标签页的改动（本地有挂起改动就不拉，防把未上传改动盖掉）
async function refreshModelsIfServerNewer() {
  if (_modelsSyncInflight || _modelsSyncTimer != null || _hasPendingModelsSync()) return;
  let blob = null;
  try {
    const resp = await fetch(MODELS_CONFIG_SYNC_PATH, { cache: 'no-cache' });
    if (resp.ok) blob = await resp.json();
  } catch (e) {}
  if (!blob || typeof blob !== 'object') return;
  const rev = Number(blob.revision) || 0;
  if (rev !== _modelsRevision && _adoptCanonical(blob)) {
    _refreshModelsUiAfterAdopt();
  }
}

if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshModelsIfServerNewer();
  });
}

// 导入备份等通道：把内存拉回最新（共享缓存 + revision）
function reloadModelsFromStorage() {
  loadUserModels();
  try {
    const raw = _modelsLsGet('phymathia_active_models');
    if (raw) activeModels = JSON.parse(raw) || activeModels;
  } catch (e) {}
  _modelsRevision = Number(_modelsLsGet(MODELS_REVISION_KEY) || 0) || 0;
}

// activeModels 的统一写出口：本地镜像＋标记 active 字段改动并调度同步（槽位/思考档变更走这里）
function persistActiveModels() {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return;
  try { _modelsLsSet('phymathia_active_models', JSON.stringify(activeModels)); } catch (e) {}
  _pendingActiveModels = true;
  _markModelsPending();
  scheduleModelsSync();
}

function addUserModel(config) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return ''; }
  const id = 'model_' + crypto.randomUUID().replace(/-/g, '').substring(0, 12);
  const rawKey = (config && typeof config.apiKey === 'string') ? config.apiKey.trim() : '';
  const clean = _stripModelApiKey({ ...config, id, createdAt: Date.now() });
  if (rawKey) {
    _pendingEntryKeys[id] = rawKey;
    clean.hasKey = true;
    clean.keySource = 'model';
    clean.keyHint = '';
  } else {
    const grpHas = hasGroupKey(clean.provider);
    clean.hasKey = grpHas;
    clean.keySource = grpHas ? 'group' : null;
    clean.keyHint = grpHas ? getGroupKeyHint(clean.provider) : '';
  }
  userModelConfigs.push(clean);
  _pendingModelUpserts.add(id);
  _markModelsPending();
  saveUserModels();
  return id;
}

function updateUserModel(id, updates) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return false; }
  const idx = userModelConfigs.findIndex(m => m.id === id);
  if (idx === -1) return false;
  const rawKey = (updates && typeof updates.apiKey === 'string') ? updates.apiKey.trim() : '';
  const cleanUpdates = _stripModelApiKey(updates);
  const prevBaseUrl = String((userModelConfigs[idx] && userModelConfigs[idx].baseUrl) || '').trim();
  const merged = _stripModelApiKey({ ...userModelConfigs[idx], ...cleanUpdates });
  if (String(merged.baseUrl || '').trim() !== prevBaseUrl) {
    _modelsBaseUrlDirty = true;
  }
  if (rawKey) {
    _pendingEntryKeys[id] = rawKey;
    _pendingModelKeyClears = _pendingModelKeyClears.filter(x => x !== id);
    merged.hasKey = true;
    merged.keySource = 'model';
    merged.keyHint = '';
  }
  userModelConfigs[idx] = merged;
  _pendingModelUpserts.add(id);
  _markModelsPending();
  saveUserModels();
  return true;
}

// 六个槽位键：删除模型后把指向它的槽位引用一并清空
function _clearActiveModelRefs(ids) {
  let changed = false;
  for (const key of ['agent_model', 'html_model', 'descriptor_model', 'quiz_model', 'graph_model', 'branch_model']) {
    if (ids.includes(activeModels[key])) {
      activeModels[key] = '';
      changed = true;
    }
  }
  if (changed) {
    _pendingActiveModels = true;
    _markModelsPending();
    persistActiveModels();
  }
}

function deleteUserModel(id) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return; }
  userModelConfigs = userModelConfigs.filter(m => m.id !== id);
  delete _pendingEntryKeys[id];
  delete _legacyLocalEntryKeys[id];
  _pendingModelUpserts.delete(id);
  _pendingModelDeletes.add(id);
  _markModelKeyCleared(id);
  _markModelsPending();
  _clearActiveModelRefs([id]);
  saveUserModels();
}

// 单个模型启用/停用（2026-11-11 设置抽屉「模型设置」页每行右侧开关）：条目新增
// 可选字段 enabled，undefined/true＝启用，false＝停用；旧配置无该字段一律按启用，
// 不需要迁移。停用＝从所有槽位下拉里隐藏，并清掉指向它的槽位引用——引用不清的话
// 发送链仍会按 activeModels 拿到它，开关就成了摆设。写出口复用 updateUserModel
// （本地镜像＋服务端整包同步），不另造第二份状态；后端整包消毒收标量，bool 原样落盘。
function setModelEnabled(id, enabled) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return false; }
  const cfg = userModelConfigs.find(m => m.id === id);
  if (!cfg) return false;
  const on = !!enabled;
  updateUserModel(id, { enabled: on });
  if (!on) _clearActiveModelRefs([id]);
  try { renderModelList(); renderModelSelects(); } catch (e) {}
  return true;
}

// 供应商级开关写入（2026-11-19，模仿 zcode）：停用＝整个供应商从聊天模型下拉消失，
// 并清掉指向该供应商模型的槽位引用（同 setModelEnabled 的口径——引用不清，发送链
// 照旧能拿到它，开关就成了摆设）。启用只移除停用标记：各模型自己的 enabled 开关
// 是独立状态，不在这里批量改写，重开后原样回来。写出口统一走 saveDisabledProviders
// （本地镜像＋服务端整包同步），不另造第二份状态。
function setProviderEnabled(provider, enabled) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return false; }
  const p = String(provider || '');
  if (!p) return false;
  const on = !!enabled;
  if (on) delete modelDisabledProviders[p];
  else modelDisabledProviders[p] = true;
  saveDisabledProviders();
  if (!on) _clearActiveModelRefs(userModelConfigs.filter(m => m.provider === p).map(m => m.id));
  try { renderModelList(); renderModelSelects(); } catch (e) {}
  return true;
}

function saveDisabledProviders() {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) return;
  try { _modelsLsSet(MODEL_DISABLED_PROVIDERS_STORAGE, JSON.stringify(modelDisabledProviders)); } catch (e) {}
  _pendingDisabledProviders = true;
  _markModelsPending();
  scheduleModelsSync();
}

// 整组删除：清理旧版自动预置的大分组（如 37 个 OpenCode Go 条目）的出口
function deleteModelGroup(provider) {
  if (typeof phyIsReadonly === 'function' && phyIsReadonly()) { if (typeof phyReadonlyBlock === 'function') phyReadonlyBlock('修改模型配置'); return 0; }
  const ids = userModelConfigs.filter(m => m.provider === provider).map(m => m.id);
  if (!ids.length) return 0;
  userModelConfigs = userModelConfigs.filter(m => m.provider !== provider);
  _clearActiveModelRefs(ids);
  delete _pendingGroupKeys[provider];
  delete _legacyLocalGroupKeys[provider];
  delete modelGroupKeyStatus[provider];
  _markProviderKeyCleared(provider);
  for (const id of ids) {
    delete _pendingEntryKeys[id];
    delete _legacyLocalEntryKeys[id];
    _pendingModelUpserts.delete(id);
    _pendingModelDeletes.add(id);
    _markModelKeyCleared(id);
  }
  _markModelsPending();
  // 组都没了，供应商停用标记一并清掉（否则重建同名自定义供应商会被旧标记直接藏掉）
  if (modelDisabledProviders[provider]) {
    delete modelDisabledProviders[provider];
    saveDisabledProviders();
  }
  saveUserModels();
  return ids.length;
}

function confirmDeleteModelGroup(provider) {
  const preset = MODEL_PRESETS[provider];
  const name = (preset && preset.name) || provider;
  const count = userModelConfigs.filter(m => m.provider === provider).length;
  if (!count) return;
  if (!confirm(`确定删除「${name}」分组的全部 ${count} 个模型吗？（分组密钥也会一并删除）`)) return;
  deleteModelGroup(provider);
  renderModelList();
  renderModelSelects();
}

function getAllModels() {
  const result = [];
  for (const cfg of userModelConfigs) {
    const preset = MODEL_PRESETS[cfg.provider];
    const display = cfg.label || cfg.model;
    // enabled 带出给设置抽屉的开关与槽位下拉共用；undefined（旧配置）按启用处理。
    // providerOn 同理带出供应商级开关（该供应商整组是否停用）；undefined（服务端
    // 旧档没有 disabledProviders 键）按启用处理，不需要迁移。
    // display 单独带出：下拉里按供应商分组后，组内只显示模型名（不重复组标题）；
    // 原 name 仍是「供应商 · 模型名」，供需要完整称呼的地方（如筛选、日志）使用
    result.push({ id: cfg.id, name: (preset?.name || cfg.provider) + ' · ' + display, display, desc: preset?.name || cfg.provider, tags: [display], provider: cfg.provider, hasKey: modelHasKey(cfg), enabled: cfg.enabled !== false, providerOn: isProviderEnabled(cfg.provider) });
  }
  return result;
}

// 六个槽位键：agent_model 等（模型引用）＋ <role>_thinking（槽位思考档位，2026-10-11 起）
const SLOT_MODEL_KEYS = { agent: 'agent_model', html: 'html_model', descriptor: 'descriptor_model', quiz: 'quiz_model', graph: 'graph_model', branch: 'branch_model' };

// 条目读取：条目自己没有钥时按组密钥回落（返回浅拷贝，调用点只读）。
// 有这一层，组密钥与条目钥万一不同步（历史遗留、某一版把组钥写空又写回），
// 发送链也不会带着空钥出去 401——8 处直读 model.apiKey 的调用点零改动受益。
function getModelById(id) {
  const cfg = userModelConfigs.find(m => m.id === id) || null;
  if (!cfg) return null;
  return { ...cfg, hasKey: modelHasKey(cfg) };
}

function getActiveModelForRole(role) {
  // L5-32：未知 role 不再静默落到 descriptor_model（防配方写错槽位拿到公式描述模型）
  if (!Object.prototype.hasOwnProperty.call(SLOT_MODEL_KEYS, role)) return null;
  const id = activeModels[SLOT_MODEL_KEYS[role]];
  if (!id) return null;
  return getModelById(id);
}

// 槽位思考档位（纯读，冒烟直测）：跟随**提供模型的那个槽**——槽配了自己的模型就用
// 该槽档位；槽空（与主模型相同）连思考也跟主模型，保住「与主模型相同」的字面语义。
// 2026-11-13 用户拍板 C：graph（Φ 槽）不再例外。旧版空 Φ 槽返回 '' 是给 T97 相位默认
// 让路，但同一份 '' 在其余五槽表示「跟随主槽」，一值两义让界面显示与实际发送打架。
// 现在六个功能一律跟随主槽；Φ 面板按钮仍是显式覆盖出口（harness-run 的短路优先级）。
function getSlotThinkingForRole(role) {
  if (!Object.prototype.hasOwnProperty.call(SLOT_MODEL_KEYS, role)) return '';
  const own = activeModels[SLOT_MODEL_KEYS[role]] ? getModelById(activeModels[SLOT_MODEL_KEYS[role]]) : null;
  if (own) return activeModels[role + '_thinking'] || '';
  if (role === 'agent') return '';
  return activeModels.agent_thinking || '';
}
window.getSlotThinkingForRole = getSlotThinkingForRole;

// 槽位思考下拉的档位选项按「实际会被调用的模型」的供应商族渲染：槽空时跟随主模型，
// 就用主模型的族；主模型也没有时给 effort 族全集（后端按真实供应商映射，错档无害）
function _slotThinkingProvider(role) {
  const model = getActiveModelForRole(role) || (role !== 'agent' ? getActiveModelForRole('agent') : null);
  return model ? model.provider : '';
}

// 槽位实际会用的模型名（glm-5.3 之类的代次识别用；与 _slotThinkingProvider 同口径）
function _slotThinkingModelName(role) {
  const model = getActiveModelForRole(role) || (role !== 'agent' ? getActiveModelForRole('agent') : null);
  return model ? String(model.model || model.name || '') : '';
}

async function fetchModels() {
  loadUserModels();
  try { const raw = _modelsLsGet('phymathia_active_models'); if (raw) activeModels = JSON.parse(raw); } catch {}
  // T284：先与服务端真相源对齐（首启迁移上传／服务端较新采纳／本地较新补传），
  // 再跑下面的思考档迁移与悬空清理——迁移的是对齐后的最终状态
  await syncModelsConfigFromServer();
  // 一次性迁移（2026-10-11）：旧版思考档位挂在模型条目上，播种到指向它的槽位后删条目
  // 字段——槽位是思考档位的唯一事实源。布尔族旧档位（low/high/max）语义都是「开」，归一
  // 为 on。条目字段此后无写入方（配置弹窗已删该输入）；备份恢复回来的旧条目下次加载再迁。
  let thinkingMigrated = false;
  for (const role of Object.keys(SLOT_MODEL_KEYS)) {
    const model = activeModels[SLOT_MODEL_KEYS[role]] ? getModelById(activeModels[SLOT_MODEL_KEYS[role]]) : null;
    if (model && model.thinking && !activeModels[role + '_thinking']) {
      activeModels[role + '_thinking'] = THINKING_BOOLEAN_PROVIDERS.includes(model.provider) && model.thinking !== 'off'
        ? 'on'
        : model.thinking;
      thinkingMigrated = true;
    }
  }
  for (const m of userModelConfigs) {
    if (m.thinking !== undefined) { delete m.thinking; thinkingMigrated = true; }
  }
  if (thinkingMigrated) {
    for (const m of userModelConfigs) { if (m && m.id) _pendingModelUpserts.add(m.id); }
    _pendingActiveModels = true;
    _markModelsPending();
    try { _modelsLsSet('phymathia_active_models', JSON.stringify(activeModels)); } catch (e) {}
    saveUserModels();
  }
  // 悬空引用清理：槽位指向已删除的条目时回空（不强行回退到任何预设——
  // 列表里只该有用户主动加过的模型，回空由界面提示补配）。
  // 指向「供应商已停用」条目的引用同样回空：停用动作本身会当场清引用，这里兜的是
  // 在别的标签页/设备上停了供应商、本页从服务端采纳旧槽位状态的场景。
  let activeRefsChanged = false;
  for (const key of ['agent_model', 'html_model', 'descriptor_model', 'quiz_model', 'graph_model', 'branch_model']) {
    if (activeModels[key]) {
      const ref = getModelById(activeModels[key]);
      if (!ref || !isProviderEnabled(ref.provider)) { activeModels[key] = ''; activeRefsChanged = true; }
    }
  }
  if (activeRefsChanged) persistActiveModels();
  renderModelSelects();
}

// 六个槽位下拉＋简略模式的统一下拉（T456 自绘层按 id 批量增强）
const MODEL_PICKER_SELECT_IDS = ['agentModelSelect', 'htmlModelSelect', 'descriptorModelSelect', 'quizModelSelect', 'graphModelSelect', 'branchModelSelect', 'unifiedModelSelect'];

function renderModelSelects() {
  // 停用的模型不进聊天模型选择下拉（页头口径「配置后可在聊天时选择使用」）；
  // 设置抽屉的「模型设置」页仍展示全部条目，好让开关能重新启用。
  // 供应商级停用（2026-11-19）同样在这层挡：整组隐藏，单模型开关原状保留。
  const allModels = getAllModels().filter(m => m.enabled !== false && m.providerOn !== false);
  const agentSelect = document.getElementById('agentModelSelect');
  const htmlSelect = document.getElementById('htmlModelSelect');
  const descriptorSelect = document.getElementById('descriptorModelSelect');
  const quizSelect = document.getElementById('quizModelSelect');
  const graphSelect = document.getElementById('graphModelSelect');
  const branchSelect = document.getElementById('branchModelSelect');
  if (!agentSelect || !htmlSelect || !quizSelect || !graphSelect) return;

  const emptyOpt = '<option value="">— 请选择模型 —</option>';
  // 非主模型角色留空 = 跟随主模型（各调用点均为 getActiveModelForRole(角色) || 主模型），
  // 统一用同一份选项文案，避免五种角色各写一套描述漂移
  const sameAsMainOpt = '<option value="">— 与主模型相同（默认）—</option>';
  // 槽位下拉按 provider 分组（<optgroup>）：与模型面板的分组一致，组内模型按序可选
  const groupOrder = [];
  const byProvider = {};
  for (const m of allModels) {
    if (!byProvider[m.provider]) {
      byProvider[m.provider] = [];
      groupOrder.push(m.provider);
    }
    byProvider[m.provider].push(m);
  }
  const opts = groupOrder.map(provider => {
    const preset = MODEL_PRESETS[provider];
    const groupLabel = (preset && preset.name) || provider;
    // data-label＝组内展示的短文案（纯模型名），optgroup 已经写明供应商，
    // 再拼一遍就成「DeepSeek（深度求索）· DeepSeek（深度求索） · deepseek-flash」
    const items = byProvider[provider].map(m =>
      `<option value="${escapeHtml(m.id)}" data-label="${escapeHtml(m.display || m.name)}">${escapeHtml(m.name)}</option>`
    ).join('');
    return `<optgroup label="${escapeHtml(groupLabel)}">${items}</optgroup>`;
  }).join('');

  agentSelect.innerHTML = emptyOpt + opts;
  htmlSelect.innerHTML = sameAsMainOpt + opts;
  if (descriptorSelect) descriptorSelect.innerHTML = sameAsMainOpt + opts;
  quizSelect.innerHTML = sameAsMainOpt + opts;
  graphSelect.innerHTML = sameAsMainOpt + opts;
  agentSelect.value = activeModels.agent_model || '';
  htmlSelect.value = activeModels.html_model || '';
  if (descriptorSelect) descriptorSelect.value = activeModels.descriptor_model || '';
  quizSelect.value = activeModels.quiz_model || '';
  graphSelect.value = activeModels.graph_model || '';
  if (branchSelect) {
    branchSelect.innerHTML = sameAsMainOpt + opts;
    branchSelect.value = activeModels.branch_model || '';
  }
  updateModelMeta('agent');
  updateModelMeta('html');
  updateModelMeta('descriptor');
  updateModelMeta('quiz');
  updateModelMeta('graph');
  updateModelMeta('branch');
  // 简略模式统一控件（2026-10-25）：值恒取主槽（agent）现值，仅展示不落盘；
  // 滑块档位组随主模型供应商族渲染（六槽刷新已先把无效存量档位归一）
  const unifiedSelect = document.getElementById('unifiedModelSelect');
  if (unifiedSelect) {
    unifiedSelect.innerHTML = emptyOpt + opts;
    unifiedSelect.value = activeModels.agent_model || '';
    updateUnifiedModelMeta();
    _refreshUnifiedThinkingSlider();
  }
  // 自绘下拉（T456）：<select> 留作数据源与事件源（隐藏但仍可读写 .value、照旧派发
  // change），上层画成分组菜单——原生弹层由浏览器绘制，分组标题是系统灰条，
  // 既不跟主题，也会把供应商名在组标题和选项里各写一遍
  MODEL_PICKER_SELECT_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (typeof pmPickerAttach === 'function') pmPickerAttach(el);
    if (typeof pmPickerSync === 'function') pmPickerSync(el);
  });
}

// 槽位/统一模型的描述行与徽标（isMain＝主槽口径：空值提示「未配置」而非「可选」）
function _fillModelMeta(selectValue, descEl, tagsEl, isMain) {
  const model = getModelById(selectValue);
  if (model) {
    const preset = MODEL_PRESETS[model.provider];
    descEl.textContent = (preset?.name || model.provider) + ' · ' + (model.label || model.model);
      tagsEl.innerHTML = `<span class="model-tag">${escapeHtml(model.provider)}</span><span class="model-tag">${modelHasKey(model) ? UI_ICON_SVG.check + ' 已配置密钥' : UI_ICON_SVG.key + ' 密钥可留空'}</span>`;
  } else if (isMain) {
    descEl.textContent = selectValue ? '' : '未配置模型。请在下方「管理自定义模型」里添加';
    tagsEl.innerHTML = selectValue ? '' : '<span class="model-tag">未配置</span>';
  } else {
    // 其余角色统一口径：留空即与主模型相同，仅描述回退行为，不再各写一份角色说明
    descEl.textContent = selectValue ? '' : '默认与主模型相同，无需单独配置';
    tagsEl.innerHTML = selectValue ? '' : '<span class="model-tag">可选</span>';
  }
}

function updateModelMeta(type) {
  _refreshSlotThinkingSelect(type);
  const selectMap = { agent: 'agentModelSelect', html: 'htmlModelSelect', descriptor: 'descriptorModelSelect', quiz: 'quizModelSelect', graph: 'graphModelSelect', branch: 'branchModelSelect' };
  const descMap = { agent: 'agentModelDesc', html: 'htmlModelDesc', descriptor: 'descriptorModelDesc', quiz: 'quizModelDesc', graph: 'graphModelDesc', branch: 'branchModelDesc' };
  const tagsMap = { agent: 'agentModelTags', html: 'htmlModelTags', descriptor: 'descriptorModelTags', quiz: 'quizModelTags', graph: 'graphModelTags', branch: 'branchModelTags' };
  const select = document.getElementById(selectMap[type]);
  const descEl = document.getElementById(descMap[type]);
  const tagsEl = document.getElementById(tagsMap[type]);
  if (!select || !descEl || !tagsEl) return;
  _fillModelMeta(select.value, descEl, tagsEl, type === 'agent');
  // 代码里直接改 .value 不会触发 change，自绘按钮文案得在这里跟一次
  if (typeof pmPickerSync === 'function') pmPickerSync(select);
}

// 简略模式统一模型的 meta（恒按主槽口径展示）
function updateUnifiedModelMeta() {
  const select = document.getElementById('unifiedModelSelect');
  const descEl = document.getElementById('unifiedModelDesc');
  const tagsEl = document.getElementById('unifiedModelTags');
  if (!select || !descEl || !tagsEl) return;
  _fillModelMeta(select.value, descEl, tagsEl, true);
  if (typeof pmPickerSync === 'function') pmPickerSync(select);
}

async function onModelChange(type) {
  const selectMap = { agent: 'agentModelSelect', html: 'htmlModelSelect', descriptor: 'descriptorModelSelect', quiz: 'quizModelSelect', graph: 'graphModelSelect', branch: 'branchModelSelect' };
  const select = document.getElementById(selectMap[type]);
  updateModelMeta(type);
  if (type === 'agent') activeModels.agent_model = select.value;
  else if (type === 'html') activeModels.html_model = select.value;
  else if (type === 'quiz') activeModels.quiz_model = select.value;
  else if (type === 'graph') activeModels.graph_model = select.value;
  else if (type === 'branch') activeModels.branch_model = select.value;
  else activeModels.descriptor_model = select.value;
  persistActiveModels();
  // 主模型换了供应商族时，回落主模型的空槽思考选项也要跟着换族（如 on 只在布尔族有效）
  _refreshSlotThinkingSelects();
}

// ====== 槽位思考档位（2026-10-11 从模型条目迁来，见 fetchModels 迁移注释）======
// 2026-10-25 起界面从下拉换思考强度滑块（createThinkingSlider，见 thinking-slider.js）：
// 档位序/短标签走 _thinkingSliderEntries，存储键与取值语义不变（仍是 <role>_thinking）。

// 挂载点惰性建滑块（每挂载点只建一次，onChange 闭包捕获角色/统一路径）
function _ensureThinkingSliderOn(mount, onChangeCb) {
  if (!mount) return null;
  if (mount._ts) return mount._ts;
  try {
    mount._ts = window.createThinkingSlider(mount, { options: [], value: '', onChange: onChangeCb });
  } catch (e) {
    mount._ts = null;
  }
  return mount._ts;
}

// 槽位滑块显示档（纯函数，冒烟直测）：只决定显示，绝不写回存储。
// 简略态其余槽留空＝「与主模型相同」，实际发送走 getSlotThinkingForRole 跟随主槽，
// 所以滑块也如实显示主槽档位，而不是 _thinkingDisplayValue('') 回退的「族默认档」
// （旧版六槽同值时显示天然一致，改留空后不改这里就会看着像没联动）。
// agent 槽永远按自身值；配了自有模型的槽留空＝不发参数，显示族默认档。
// 2026-11-13 起 graph 不再例外：空 Φ 槽与其他槽一样显示主槽档位（六槽界面一致）。
function _slotThinkingDisplay(role, current, entries) {
  const stored = current || '';
  if (stored) return _thinkingDisplayValue(stored, entries);
  if (role === 'agent' || activeModels[SLOT_MODEL_KEYS[role]]) {
    return _thinkingDisplayValue('', entries);
  }
  return _thinkingDisplayValue(activeModels.agent_thinking || '', entries);
}

// 单个槽位思考滑块：档位按实际会被调用的模型的供应商族＋代次渲染；存量档位在新档组
// 无效（如 on 遇 effort 族）时按语义就近改写并落盘，''（不发参数）保留不改只就近显示
function _refreshSlotThinkingSelect(role) {
  const mount = document.getElementById(role + 'ModelThinking');
  if (!mount) return;
  const slider = _ensureThinkingSliderOn(mount, v => onSlotThinkingChange(role, v));
  const entries = _thinkingSliderEntries(_thinkingOptionsFor(_slotThinkingProvider(role), role, _slotThinkingModelName(role)));
  const current = activeModels[role + '_thinking'] || '';
  const valid = entries.some(e => e.value === current);
  const display = _slotThinkingDisplay(role, current, entries);
  if (slider) {
    slider.setOptions(entries);
    slider.setValue(display);
  }
  if (!valid && current) {
    activeModels[role + '_thinking'] = display;
    persistActiveModels();
  }
}

function _refreshSlotThinkingSelects() {
  for (const role of Object.keys(SLOT_MODEL_KEYS)) _refreshSlotThinkingSelect(role);
}

function onSlotThinkingChange(role, value) {
  let v = value;
  if (typeof v !== 'string') {   // 兼容无第二参调用：从挂载点滑块读当前值
    const mount = document.getElementById(role + 'ModelThinking');
    v = (mount && mount._ts && typeof mount._ts.getValue === 'function') ? mount._ts.getValue() : '';
  }
  if (typeof v !== 'string') v = '';
  activeModels[role + '_thinking'] = v || '';
  persistActiveModels();
}

// ====== 模型面板 简略/详细模式（2026-10-25 建，2026-11-13 用户重定语义）======
// 简略＝只有主槽（agent）有值，其余五槽留空＝「与主模型相同（默认）」，六个功能
// 统一跟随主模型；详细＝六槽各自可改。切到简略时把其余五槽清成默认，切回详细只是
// 换视图、绝不写数据；再切回简略又统一一次。循环可预测、无隐藏状态。
// 旧版「首次统一前拍快照、切回详细自动还原」整体退役：它把视图切换变成了破坏性
// 写操作，快照还会挂几周后突然把配置退回旧值。现在没有后悔药，进简略＝统一，
// 进详细＝如实看到现状。boot 只套用模式视图（不归一化），避免与 fetchModels 的
// 服务端同步打架；归一化只发生在用户主动点「简略」时。
const MODEL_PANEL_MODE_KEY = 'phymathia_model_config_mode';

function getModelPanelMode() {
  try { return localStorage.getItem(MODEL_PANEL_MODE_KEY) === 'detail' ? 'detail' : 'simple'; } catch (e) { return 'simple'; }
}

// 用户点模式钮的入口：简略态恒等＝主槽有值＋其余槽全空。幂等，无变化不落盘。
function setModelPanelMode(mode) {
  const next = mode === 'detail' ? 'detail' : 'simple';
  if (next === 'simple') _normalizeToSimple();
  applyModelPanelMode(next);
}

// 纯视图套用：只写模式键、切 CSS 类、刷下拉。绝不碰槽位——boot 与「切详细」都走这里。
function applyModelPanelMode(mode) {
  if (mode !== 'detail') mode = 'simple';
  try { localStorage.setItem(MODEL_PANEL_MODE_KEY, mode); } catch (e) {}
  const panel = document.getElementById('modelPanel');
  if (panel && panel.classList) {
    panel.classList.toggle('mode-simple', mode === 'simple');
    panel.classList.toggle('mode-detail', mode === 'detail');
  }
  const btnSimple = document.getElementById('modelModeBtnSimple');
  const btnDetail = document.getElementById('modelModeBtnDetail');
  if (btnSimple && btnSimple.classList) btnSimple.classList.toggle('current', mode === 'simple');
  if (btnDetail && btnDetail.classList) btnDetail.classList.toggle('current', mode === 'detail');
  renderModelSelects();
}

// 把除主槽外的五槽（模型＋思考档）清成默认；返回是否真的写了。
// 槽空时 getSlotThinkingForRole 本来就跟随主槽档位（六个功能一律如此，含 Φ）。
function _normalizeToSimple() {
  let changed = false;
  for (const role of Object.keys(SLOT_MODEL_KEYS)) {
    if (role === 'agent') continue;
    const modelKey = SLOT_MODEL_KEYS[role], thinkKey = role + '_thinking';
    if (activeModels[modelKey]) { activeModels[modelKey] = ''; changed = true; }
    if (activeModels[thinkKey]) { activeModels[thinkKey] = ''; changed = true; }
  }
  if (changed) persistActiveModels();
  return changed;
}

// 简略模式写入：只写主槽（模型/思考档），其余五槽保证为空＝跟随主模型。
// thinkingLevel 传字符串才写思考键——只换模型不动思考。现状已合恒等时不写盘。
function applyUnifiedConfig(modelId, thinkingLevel) {
  const model = modelId || '';
  const hasLevel = typeof thinkingLevel === 'string';
  const level = hasLevel ? thinkingLevel : '';
  const others = Object.keys(SLOT_MODEL_KEYS).filter(role => role !== 'agent');
  const modelChanged = (activeModels.agent_model || '') !== model;
  const thinkChanged = hasLevel && (activeModels.agent_thinking || '') !== level;
  const needClear = others.some(role => activeModels[SLOT_MODEL_KEYS[role]] || activeModels[role + '_thinking']);
  if (!modelChanged && !thinkChanged && !needClear) return false;
  activeModels.agent_model = model;
  if (hasLevel) activeModels.agent_thinking = level;
  for (const role of others) {
    activeModels[SLOT_MODEL_KEYS[role]] = '';
    activeModels[role + '_thinking'] = '';
  }
  persistActiveModels();
  renderModelSelects();
  return true;
}

// 简略模式统一下拉：只换主槽模型，思考档保持现值，其余槽仍为空（跟随主模型）
function onUnifiedModelChange(modelId) {
  applyUnifiedConfig(modelId || '');
}

// 简略模式统一滑块：只写主槽思考档，其余五槽留空即跟随主槽（含 Φ，六功能统一）
function onUnifiedThinkingChange(level) {
  const sel = document.getElementById('unifiedModelSelect');
  applyUnifiedConfig(sel ? sel.value : (activeModels.agent_model || ''), level || '');
}

// 简略模式统一滑块刷新：档位组随主模型供应商族＋代次渲染；展示值取主槽（无效存量档
// 就近回退，同 _refreshSlotThinkingSelect 口径）
function _refreshUnifiedThinkingSlider() {
  const mount = document.getElementById('unifiedThinkingSlider');
  if (!mount) return;
  const slider = _ensureThinkingSliderOn(mount, v => onUnifiedThinkingChange(v));
  const entries = _thinkingSliderEntries(_thinkingOptionsFor(_slotThinkingProvider('agent'), 'agent', _slotThinkingModelName('agent')));
  const current = activeModels.agent_thinking || '';
  const valid = entries.some(e => e.value === current);
  const display = _thinkingDisplayValue(current, entries);
  if (slider) {
    slider.setOptions(entries);
    slider.setValue(display);
  }
  if (!valid && current) {
    activeModels.agent_thinking = display;
    persistActiveModels();
  }
}

function _positionPanelBelowBtn(panel, btn) {
  if (!panel || !btn) return;
  const r = btn.getBoundingClientRect();
  const pw = panel.offsetWidth || 320;
  const toolbar = btn.closest('.chat-header, .header-secondary-bar');
  const top = Math.max(8, (toolbar ? toolbar.getBoundingClientRect().bottom : r.bottom) + 6);
  const maxH = Math.max(120, window.innerHeight - top - 8);
  panel.style.top = top + 'px';
  panel.style.left = Math.max(8, Math.min(r.right - pw, window.innerWidth - pw - 8)) + 'px';
  panel.style.maxHeight = maxH + 'px';
  panel.style.overflowY = 'auto';
}
window._positionPanelBelowBtn = _positionPanelBelowBtn;

// toggleModelPanel 统一定义在 ui.js（打包顺序在后、实现更完整：联动关闭
// level/data 面板 + renderModelSelects）；此处不再重复定义，避免两份实现漂移

function renderModelList() {
  // 配置变更信号：所有增删改（saveModelConfig / confirmDeleteModel / saveNewModel /
  // confirmDeleteModelGroup / applyModelListUpdate）最后都会走到这里，统一设置抽屉的
  // 「模型设置」页据此重画。两者读同一份 userModelConfigs，不复制表单、不会两处不同步。
  try {
    if (typeof document !== 'undefined' && document.dispatchEvent && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('phymathia:models-changed'));
    }
  } catch (e) {}
  const container = document.getElementById('modelList');
  if (!container) return;
  if (userModelConfigs.length === 0) {
    container.innerHTML = '<div class="model-empty">暂无模型。点击下方「添加模型」：<br>从预设供应商勾选添加（只需填密钥），或手动配置</div>';
    return;
  }
  // 按 provider 分组渲染（保持首次出现顺序）：组头统一配置密钥，组内模型可折叠
  const groupOrder = [];
  const byProvider = {};
  for (const m of userModelConfigs) {
    if (!byProvider[m.provider]) {
      byProvider[m.provider] = [];
      groupOrder.push(m.provider);
    }
    byProvider[m.provider].push(m);
  }
  container.innerHTML = groupOrder.map(provider => {
    const models = byProvider[provider];
    const preset = MODEL_PRESETS[provider];
    const groupName = (preset && preset.name) || provider;
    // provider 进 onclick/oninput 单引号串需做 JS 转义（自定义 provider 是用户自由输入）
    const jsProvider = String(provider).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
    const collapsed = isModelGroupCollapsed(provider);
    const hint = (preset && preset.apiKeyHint) || 'sk-...';
    const items = models.map(m => {
      // label/model 是用户自由输入，必须转义；id 进 onclick 单引号串需做 JS 转义
      const jsId = String(m.id || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
      const hasKey = modelHasKey(m);
      const hintTitle = (hasKey && m.keyHint && m.keyHint.startsWith('****')) ? ('尾号 ' + m.keyHint.slice(-4)) : '';
      return `<div class="model-item">
        <div class="model-item-info">
          <div class="model-item-name">${escapeHtml(m.label || m.model)}</div>
          <div class="model-item-key"${hintTitle ? ' title="' + escapeHtml(hintTitle) + '"' : ''}>${hasKey ? UI_ICON_SVG.check + ' 密钥已配置' : UI_ICON_SVG.key + ' 密钥可留空（后端环境变量）'}${m.enabled === false ? ' · 已停用（设置→模型 里可重新启用）' : ''}</div>
        </div>
        <div class="model-item-actions">
          <button class="model-item-btn" onclick="openModelConfig('${jsId}')" title="配置">${UI_ICON_SVG.sliders}</button>
          <button class="model-item-btn model-item-btn-del" onclick="confirmDeleteModel('${jsId}')" title="删除">${UI_ICON_SVG.trash}</button>
        </div>
      </div>`;
    }).join('');
    const grpHas = hasGroupKey(provider);
    const grpHint = getGroupKeyHint(provider);
    const grpPlaceholder = grpHas
      ? ('已配置' + (grpHint && grpHint.startsWith('****') ? ' 尾号 ' + grpHint.slice(-4) + '，' : '，') + '留空不修改')
      : ('分组密钥（' + hint + '）');
    const clearGrpBtn = grpHas
      ? `<button class="model-group-refresh" onclick="clearGroupKeyCommitted('${jsProvider}')" title="清除该分组密钥">${UI_ICON_SVG.x || '×'}</button>`
      : '';
    return `<div class="model-group" data-provider="${escapeHtml(provider)}">
      <div class="model-group-header">
        <button class="model-group-toggle" onclick="toggleModelGroup('${jsProvider}')" title="${collapsed ? '展开' : '折叠'}">${collapsed ? '▶' : '▼'}</button>
        <div class="model-group-title">${escapeHtml(groupName)}<span class="model-group-count">${models.length} 个模型</span></div>
        <input type="password" class="model-group-key" placeholder="${escapeHtml(grpPlaceholder)}" value="" autocomplete="new-password" spellcheck="false" data-lpignore="true" onchange="saveGroupKeyCommitted('${jsProvider}', this)" title="统一配置组内密钥；单条目单独设过的钥不会被覆盖，输完自动保存">${clearGrpBtn}
        <button class="model-group-refresh" onclick="openModelListUpdate('${jsProvider}')" title="从上游更新模型列表（对比新增 / 已下线）">${UI_ICON_SVG.reset}</button>
        <button class="model-group-del" onclick="confirmDeleteModelGroup('${jsProvider}')" title="删除该分组的全部模型">${UI_ICON_SVG.trash}</button>
      </div>
      <div class="model-group-body"${collapsed ? ' style="display:none"' : ''}>${items}</div>
    </div>`;
  }).join('');
}

function openModelConfig(id) {
  const model = getModelById(id);
  if (!model) return;
  const preset = MODEL_PRESETS[model.provider];
  _mcClearKeyPending = false;
  document.getElementById('mcId').value = model.id;
  document.getElementById('mcProvider').value = model.provider;
  const keyEl = document.getElementById('mcApiKey');
  keyEl.value = '';
  const hasKey = modelHasKey(model);
  keyEl.placeholder = hasKey
    ? ('已配置' + (model.keyHint && model.keyHint.startsWith('****') ? ' 尾号 ' + model.keyHint.slice(-4) + '，' : '，') + '留空不修改')
    : (preset?.apiKeyHint || 'sk-...');
  const clearBtn = document.getElementById('mcClearKeyBtn');
  if (clearBtn) {
    clearBtn.style.display = (model.keySource === 'model' || _pendingEntryKeys[model.id]) ? '' : 'none';
    clearBtn.textContent = '清除密钥';
    clearBtn.disabled = false;
  }
  document.getElementById('mcModel').value = model.model;
  document.getElementById('mcBaseUrl').value = model.baseUrl || preset?.baseUrl || '';
  document.getElementById('mcPresetName').textContent = preset?.name || model.provider;
  document.getElementById('modelConfigDialog').classList.add('show');
}

function markMcApiKeyCleared() {
  _mcClearKeyPending = true;
  const keyEl = document.getElementById('mcApiKey');
  if (keyEl) {
    keyEl.value = '';
    keyEl.placeholder = '保存后将清除该模型单独密钥';
  }
  const clearBtn = document.getElementById('mcClearKeyBtn');
  if (clearBtn) {
    clearBtn.textContent = '已标记清除';
    clearBtn.disabled = true;
  }
}

function closeModelConfig() {
  _mcClearKeyPending = false;
  document.getElementById('modelConfigDialog').classList.remove('show');
}

function saveModelConfig() {
  const id = document.getElementById('mcId').value;
  const apiKey = document.getElementById('mcApiKey').value.trim();
  const model = document.getElementById('mcModel').value.trim();
  const baseUrl = document.getElementById('mcBaseUrl').value.trim();
  if (!model) { alert('请填写模型名称'); return; }
  const updates = { model, baseUrl };
  if (apiKey) {
    updates.apiKey = apiKey;
  } else if (_mcClearKeyPending) {
    delete _pendingEntryKeys[id];
    _markModelKeyCleared(id);
    const stored = userModelConfigs.find(m => m.id === id) || null;
    if (stored) {
      const grpHas = hasGroupKey(stored.provider);
      updates.hasKey = grpHas;
      updates.keySource = grpHas ? 'group' : null;
      updates.keyHint = grpHas ? getGroupKeyHint(stored.provider) : '';
    }
  }
  const ok = updateUserModel(id, updates);
  if (ok) {
    if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; }
    flushModelsSync();
    closeModelConfig();
    renderModelList();
    renderModelSelects();
  }
}

function confirmDeleteModel(id) {
  if (!confirm('确定删除该模型配置吗？')) return;
  deleteUserModel(id);
  renderModelList();
  renderModelSelects();
}

async function proxyChatWithModel(model, body, signal) {
  await syncModelsConfigBeforeSend();
  // 补传共享配置期间用户已取消：不再发出主模型请求（共享补传本身不绑单次 signal）
  if (signal && signal.aborted) {
    const abortErr = new Error('已取消');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const resp = await fetch('/api/models/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      provider: model.provider,
      model_config_id: model.id || '',
      api_key: '',
      model: model.model,
      base_url: model.baseUrl,
      device_id: (typeof getDeviceId === 'function' ? getDeviceId() : ''),
      // 网关会话分桶：没有聊天会话 id 的旧格式调用按功能落稳定桶
      // （后端按 session_bucket 白名单消毒后用作 x-opencode-session）；
      // proxyChat（分支/苏格拉底发送）传的是 session_id，优先级更高
      session_bucket: body.session_bucket || 'phymathia-web',
      ...body,
      // 思考档位放展开之后：防 body 自带 thinking:undefined 把计算值覆盖丢字段
      // （hub 回退：body.thinking → 条目遗留 thinking → ''，continent-core 契约保留）
      thinking: (body && body.thinking) || model.thinking || '',
      model_config_id: (body && body.model_config_id) || model.id || '',
    }),
  });
  if (!resp.ok) {
    // 05B：解析后端结构化错误信封（detail 中文 + code/retryable/upstreamStatus/retryAfter）
    const errText = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(errText); } catch (e) { parsed = null; }
    if (typeof phyMakeApiError === 'function') {
      throw phyMakeApiError(resp.status, parsed || errText.slice(0, 300), '模型请求失败');
    }
    throw new Error(`API ${resp.status}: ${errText.substring(0, 200)}`);
  }
  return resp;
}

async function proxyChat(prompt, level, sessionId, stream = true, signal, branchMeta = {}, extra = {}) {
  // 临时分支模型：苏格拉底追问(socratic)和进阶学习(learn)可单独指定模型
  // 若配置了 branch_model，则这两个节点走独立模型，方便用 llama.cpp 本地服务测试
  let agentModel = getActiveModelForRole('agent');
  if (!agentModel) return null;
  const branchType = branchMeta.branchType;
  const srcMod = branchMeta.sourceModule || '';
  const isSocraticOrLearn = branchType === 'socratic' || branchType === 'learn'
    || srcMod === 'socratic' || srcMod === 'learn';
  if (isSocraticOrLearn && activeModels.branch_model) {
    const branchModel = getModelById(activeModels.branch_model);
    if (branchModel) agentModel = branchModel;
  }
  // 分支锚点使用 camelCase，后端契约是 snake_case：在 API 边界统一转换
  const { graphPath, parentId, sourceModule, branchId, branchLabel, position, ...rest } = branchMeta;
  // 槽位思考档位：苏格拉底/进阶学习走 branch 槽，其余走主模型槽（槽空连思考一起跟主模型）
  return proxyChatWithModel(agentModel, {
    prompt,
    level,
    // 讲解方式两轴（T613）：服务端 build_pedagogy_suffix 只认 payload 里的
    // style/custom_style，缺了就按默认档补。2026-12-09 用户实测：设置页已选中
    // 风格、主聊天回答却毫无变化，根因正是这条链路只传了 level。
    style: getCurrentStyleValue(),
    custom_style: getCurrentCustomStyleValue(),
    session_id: sessionId,
    stream,
    thinking: getSlotThinkingForRole(isSocraticOrLearn ? 'branch' : 'agent'),
    ...rest,
    parent_id: parentId || '',
    source_module: sourceModule || '',
    branch_type: branchType || '',
    branch_id: branchId || '',
    branch_label: branchLabel || '',
    graph_path: graphPath || [],
    ...extra,
  }, signal);
}

loadUserModels();
// 模型面板简略/详细模式（默认简略）：boot 只套用视图，不动槽位——详细模式的分散
// 配置刷新后必须原样保留（归一化只在用户主动点「简略」时发生）；顺带把七个思考
// 滑块建好（renderModelSelects → updateModelMeta → _refreshSlotThinkingSelect）。
// 旧版快照键 2026-11-13 退役，已无任何读写方，残留只占空间，boot 顺手清一次。
try { localStorage.removeItem('phymathia_model_detail_snapshot'); } catch (e) {}
applyModelPanelMode(getModelPanelMode());
