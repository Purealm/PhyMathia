// 串行边界：模型配置服务端同步（T284，2026-10-11 拆出）
// model-update 用例体自 models-viz.mjs 挪来：T284 起 fetchModels 真异步（含
// await syncModelsConfigFromServer()），用例共享 phymathia_user_models 键且会
// await——按串行边界契约（见 AGENTS.md / 各分域文件头注）放 serial-*.mjs，
// 段尾 drain() 收口后才放行下一段，杜绝 await 窗口里后续用例插改共享沙箱状态。
import { check, drain, addFailed, code, sandbox, vm, fs, loose, localStorage, storageData, readContinentSrc, readJs, M2_TOPIC_KEY, M2_SESSION, m2SeedQuizStats, m2WrongQuestion } from './_runner.mjs';

export async function run() {
check('model-update：_applyModelListDiff（新增入库 + 移除条目 + 悬空槽位清理 + 幂等）', async () => {
  sandbox.localStorage.removeItem('phymathia_user_models');
  sandbox.localStorage.removeItem('phymathia_model_group_keys');
  sandbox.localStorage.removeItem('phymathia_active_models');
  sandbox.localStorage.removeItem('phymathia_models_synced_at');
  sandbox.loadUserModels();
  const goPreset = sandbox.window.MODEL_PRESETS['opencode-go'];
  const seeded = sandbox.addModelsForProvider('opencode-go', 'sk-upd', goPreset.baseUrl, [
    { model: 'm-keep', label: '保留模型' }, { model: 'm-stale', label: '已下线模型' },
  ]);
  if (seeded !== 2) throw new Error('播种 2 条应全部入库，实际 ' + seeded);
  const stale = sandbox.getAllModels().find(m => m.provider === 'opencode-go' && m.name.includes('已下线模型'));
  if (!stale) throw new Error('播种条目未找到');
  // 主模型槽位指向将被移除的条目，应用后必须被清空（deleteUserModel 的悬空引用清理）
  sandbox.localStorage.setItem('phymathia_active_models', JSON.stringify({ agent_model: stale.id, html_model: '', descriptor_model: '', quiz_model: '', graph_model: '', branch_model: '' }));
  await sandbox.fetchModels(); // T284 起含 await syncModelsConfigFromServer()，必须 await 到位再断言
  const res = sandbox._applyModelListDiff('opencode-go', goPreset.baseUrl, [{ model: 'm-new', label: '上游新增' }], ['m-stale']);
  if (res.added !== 1 || res.removed !== 1) throw new Error('应用结果不符: ' + JSON.stringify(res));
  const names = sandbox.getAllModels().filter(m => m.provider === 'opencode-go').map(m => m.name);
  if (names.length !== 2) throw new Error('应用后应剩 2 条: ' + names.join(','));
  if (!names.some(s => s.includes('保留模型')) || !names.some(s => s.includes('上游新增'))) throw new Error('保留/新增条目缺失: ' + names.join(','));
  if (JSON.parse(sandbox.localStorage.getItem('phymathia_active_models')).agent_model !== '') throw new Error('指向已移除条目的槽位未清空');
  const again = sandbox._applyModelListDiff('opencode-go', goPreset.baseUrl, [{ model: 'm-new', label: '上游新增' }], ['m-stale']);
  if (again.added !== 0 || again.removed !== 0) throw new Error('重复应用应零变更: ' + JSON.stringify(again));
  sandbox.localStorage.removeItem('phymathia_user_models');
  sandbox.localStorage.removeItem('phymathia_model_group_keys');
  sandbox.localStorage.removeItem('phymathia_active_models');
  sandbox.localStorage.removeItem('phymathia_models_synced_at');
  return true;
});
await drain();
check('models-sync：旧密钥迁移 POST 503 失败不擦除本地旧明文，刷新后成功补传并清理', async () => {
  const keys = ['phymathia_user_models', 'phymathia_model_group_keys', 'phymathia_active_models', 'phymathia_models_synced_at', 'phymathia_model_keys_migrated_v1'];
  for (const k of keys) sandbox.localStorage.removeItem(k);
  // 预置旧版 localStorage 明文条目钥 + 组密钥，且本地时间戳落后于服务端（触发 adopt 分支）
  sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
    { id: 'm_leg1', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-local-entry-only-111' },
  ]));
  sandbox.localStorage.setItem('phymathia_model_group_keys', JSON.stringify({ deepseek: 'sk-local-group-only-999' }));
  sandbox.localStorage.setItem('phymathia_models_synced_at', '100');
  const origFetch = sandbox.fetch;
  let postFail = true;
  const postedBodies = [];
  sandbox.fetch = async (url, opts = {}) => {
    if (String(url).includes('/api/models/config')) {
      if ((opts.method || 'GET').toUpperCase() === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            userModels: [{ id: 'm_leg1', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', hasKey: false, keySource: null, keyHint: '' }],
            groupKeyStatus: {},
            activeModels: {},
            disabledProviders: {},
            updatedAt: 200,
          }),
        };
      }
      postedBodies.push(JSON.parse(opts.body || '{}'));
      if (postFail) return { ok: false, status: 503, json: async () => ({ detail: 'unavailable' }) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          updatedAt: 300,
          modelKeyStatus: { m_leg1: { hasKey: true, keySource: 'model', keyHint: '****-111' } },
          groupKeyStatus: { deepseek: { hasKey: true, keyHint: '****-999' } },
        }),
      };
    }
    return origFetch(url, opts);
  };
  try {
    // 第一次启动：清空先前用例遗留内存暂存，模拟冷启动 adopt + 迁移 POST 503 失败
    vm.runInContext('_pendingEntryKeys = {}; _pendingGroupKeys = {}; _pendingModelKeyClears = []; _legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};', sandbox);
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    if (sandbox.localStorage.getItem('phymathia_model_group_keys') === null) {
      throw new Error('迁移 POST 503 失败后不应先删 phymathia_model_group_keys');
    }
    if (!(sandbox.localStorage.getItem('phymathia_user_models') || '').includes('sk-local-entry-only-111')) {
      throw new Error('迁移 POST 503 失败后不应先抹条目旧明文');
    }
    // 模拟刷新页面后服务端恢复 200：清空内存态并重新 loadUserModels + syncModelsConfigFromServer
    postFail = false;
    postedBodies.length = 0;
    vm.runInContext('_pendingEntryKeys = {}; _pendingGroupKeys = {}; _pendingModelKeyClears = []; _legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};', sandbox);
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    if (!postedBodies.length) throw new Error('刷新后未重试迁移 POST');
    const retryBody = postedBodies[0];
    if ((retryBody.modelGroupKeys || {}).deepseek !== 'sk-local-group-only-999') {
      throw new Error('刷新重试包丢失旧组密钥: ' + JSON.stringify(retryBody.modelGroupKeys));
    }
    const legEntry = (retryBody.userModels || []).find(m => m.id === 'm_leg1');
    if (!legEntry || legEntry.apiKey !== 'sk-local-entry-only-111') {
      throw new Error('刷新重试包丢失旧条目密钥: ' + JSON.stringify(legEntry));
    }
    // 确认 200 成功后本地明文才被彻底清空
    if (sandbox.localStorage.getItem('phymathia_model_group_keys') !== null) {
      throw new Error('迁移成功后应清除 phymathia_model_group_keys');
    }
    if ((sandbox.localStorage.getItem('phymathia_user_models') || '').includes('sk-local-entry-only-111')) {
      throw new Error('迁移成功后 localStorage 不应残留明文条目密钥');
    }
  } finally {
    sandbox.fetch = origFetch;
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.loadUserModels();
  }
  return true;
});

await drain();

check('models-sync 迁移尾巴1：adopt 丢弃的本地孤儿条目旧钥不误判已迁移，push 保留的本地条目旧钥正常随包上传', async () => {
  const keys = ['phymathia_user_models', 'phymathia_model_group_keys', 'phymathia_active_models', 'phymathia_models_synced_at', 'phymathia_model_disabled_providers', 'phymathia_key_migration_v2'];
  const resetMem = () => vm.runInContext('if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; } _pendingEntryKeys = {}; _pendingGroupKeys = {}; _pendingModelKeyClears = []; _legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};', sandbox);
  for (const k of keys) sandbox.localStorage.removeItem(k);
  // A. 服务端较新触发 adopt：本地独有 m_orphan 不在服务端列表里，其旧钥不该塞进 _pendingEntryKeys 误判已迁移
  sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
    { id: 'm_orphan', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-local-only-never-synced-777' },
  ]));
  sandbox.localStorage.setItem('phymathia_models_synced_at', '100');
  const origFetch = sandbox.fetch;
  let serverBody = {
    userModels: [{ id: 'm_srv', provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1', hasKey: false, keySource: null, keyHint: '' }],
    groupKeyStatus: {},
    activeModels: {},
    disabledProviders: {},
    updatedAt: 200,
  };
  const postedBodies = [];
  sandbox.fetch = async (url, opts = {}) => {
    if (String(url).includes('/api/models/config')) {
      if ((opts.method || 'GET').toUpperCase() === 'GET') {
        return { ok: true, status: 200, json: async () => serverBody };
      }
      postedBodies.push(JSON.parse(opts.body || '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: 300, modelKeyStatus: {}, groupKeyStatus: {} }) };
    }
    return origFetch(url, opts);
  };
  try {
    resetMem();
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    if (postedBodies.some(b => JSON.stringify(b).includes('sk-local-only-never-synced-777') || (b.userModels || []).some(m => m.id === 'm_orphan'))) {
      throw new Error('adopt 已移除的孤儿条目旧钥不应塞进上传包');
    }
    const lsAfterOrphan = JSON.parse(sandbox.localStorage.getItem('phymathia_user_models') || '[]');
    if (lsAfterOrphan.length !== 1 || lsAfterOrphan[0].id !== 'm_srv' || JSON.stringify(lsAfterOrphan).includes('sk-local-only-never-synced-777')) {
      throw new Error('孤儿条目不应卡住脱敏 localStorage 覆写: ' + sandbox.localStorage.getItem('phymathia_user_models'));
    }
    const pendingAfterAdopt = vm.runInContext('Object.keys(_pendingEntryKeys)', sandbox);
    if (pendingAfterAdopt.length > 0) throw new Error('adopt 后 _pendingEntryKeys 不应残留孤儿键: ' + pendingAfterAdopt.join(','));

    // B. 反向保护：本地较新触发 push 时，本地独有条目仍在 userModelConfigs 里，其旧钥必须随包上传且成功后才清本地
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
      { id: 'm_local_push', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-local-push-888' },
    ]));
    sandbox.localStorage.setItem('phymathia_models_synced_at', '500');
    serverBody = { userModels: [], groupKeyStatus: {}, activeModels: {}, disabledProviders: {}, updatedAt: 200 };
    postedBodies.length = 0;
    resetMem();
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    const pushBody = postedBodies.find(b => (b.userModels || []).some(m => m.id === 'm_local_push'));
    const pushedEntry = pushBody && pushBody.userModels.find(m => m.id === 'm_local_push');
    if (!pushedEntry || pushedEntry.apiKey !== 'sk-local-push-888') {
      throw new Error('push 分支仍在本地列表里的独有条目旧钥应随包上传: ' + JSON.stringify(postedBodies));
    }
    if ((sandbox.localStorage.getItem('phymathia_user_models') || '').includes('sk-local-push-888')) {
      throw new Error('push 迁移成功后 localStorage 应抹除明文');
    }
  } finally {
    resetMem();
    sandbox.fetch = origFetch;
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.loadUserModels();
  }
  return true;
});
await drain();

check('models-sync 迁移尾巴2：改一组组密钥不抹其它组未迁旧组钥，清空分支也只剔除本组旧暂存', async () => {
  const keys = ['phymathia_user_models', 'phymathia_model_group_keys', 'phymathia_active_models', 'phymathia_models_synced_at', 'phymathia_model_disabled_providers', 'phymathia_key_migration_v2'];
  const resetMemTimerOnly = () => vm.runInContext('if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; }', sandbox);
  const resetMem = () => vm.runInContext('if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; } _pendingEntryKeys = {}; _pendingGroupKeys = {}; _pendingModelKeyClears = []; _legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};', sandbox);
  for (const k of keys) sandbox.localStorage.removeItem(k);
  sandbox.localStorage.setItem('phymathia_model_group_keys', JSON.stringify({ deepseek: 'sk-legacy-deepseek-111', openai: 'sk-legacy-openai-222' }));
  sandbox.localStorage.setItem('phymathia_models_synced_at', '100');
  const origFetch = sandbox.fetch;
  let postFail = true;
  const postedBodies = [];
  sandbox.fetch = async (url, opts = {}) => {
    if (String(url).includes('/api/models/config')) {
      if ((opts.method || 'GET').toUpperCase() === 'GET') {
        return { ok: true, status: 200, json: async () => ({ userModels: [], groupKeyStatus: {}, activeModels: {}, disabledProviders: {}, updatedAt: 200 }) };
      }
      postedBodies.push(JSON.parse(opts.body || '{}'));
      if (postFail) return { ok: false, status: 503, json: async () => ({ detail: 'unavailable' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: 400, modelKeyStatus: {}, groupKeyStatus: { openai: { hasKey: true, keyHint: '****-222' } } }) };
    }
    return origFetch(url, opts);
  };
  try {
    resetMem();
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    if (!(sandbox.localStorage.getItem('phymathia_model_group_keys') || '').includes('sk-legacy-openai-222')) {
      throw new Error('初始迁移 503 失败后 localStorage 应保留两组旧组钥');
    }
    // 非空分支：给 deepseek 填新组钥 → 其它组 openai 旧钥仍在 localStorage，deepseek 旧值被新值取代从 localStorage 剔除
    sandbox.saveGroupKey('deepseek', 'sk-new-deepseek-333');
    resetMemTimerOnly();
    let gk = JSON.parse(sandbox.localStorage.getItem('phymathia_model_group_keys') || 'null');
    if (!gk || gk.openai !== 'sk-legacy-openai-222') {
      throw new Error('saveGroupKey 非空分支不得抹掉其它组未迁旧组钥: ' + JSON.stringify(gk));
    }
    if ('deepseek' in gk) throw new Error('已被新值取代的 deepseek 旧组钥不应再留在迁移来源里');
    // 模拟网络未恢复就刷新页面 → openai 旧组钥重新从 localStorage 读入内存
    resetMem();
    sandbox.loadUserModels();
    const legacyAfterReload = vm.runInContext('({ ..._legacyLocalGroupKeys })', sandbox);
    if (legacyAfterReload.openai !== 'sk-legacy-openai-222' || 'deepseek' in legacyAfterReload) {
      throw new Error('刷新后重读的旧组钥迁移源不符: ' + JSON.stringify(legacyAfterReload));
    }
    // 网络恢复 → openai 旧组钥在后续上传包里补传成功，成功后清 localStorage
    postFail = false;
    postedBodies.length = 0;
    await sandbox.syncModelsConfigFromServer();
    if (!postedBodies.some(b => (b.modelGroupKeys || {}).openai === 'sk-legacy-openai-222')) {
      throw new Error('后续上传包丢失 openai 未迁旧组钥: ' + JSON.stringify(postedBodies));
    }
    if (sandbox.localStorage.getItem('phymathia_model_group_keys') !== null) {
      throw new Error('openai 旧组钥补传成功后应清理 localStorage 组钥明文');
    }

    // 空串清空分支：openai/zhipu 均未迁时清空 zhipu → clearKeys 点名 zhipu，openai 旧钥保留且 zhipu 不再入迁移源
    postFail = true;
    postedBodies.length = 0;
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.localStorage.setItem('phymathia_model_group_keys', JSON.stringify({ zhipu: 'sk-legacy-zhipu-444', openai: 'sk-legacy-openai-555' }));
    resetMem();
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer();
    sandbox.saveGroupKey('zhipu', '');
    resetMemTimerOnly();
    gk = JSON.parse(sandbox.localStorage.getItem('phymathia_model_group_keys') || 'null');
    if (!gk || gk.openai !== 'sk-legacy-openai-555' || 'zhipu' in gk) {
      throw new Error('saveGroupKey 空串分支应只剔除本组旧暂存并保留其它组: ' + JSON.stringify(gk));
    }
    const clears = vm.runInContext('_pendingModelKeyClears.slice()', sandbox);
    if (!clears.includes('zhipu')) throw new Error('空串清空应把 zhipu 记入 clearKeys');
  } finally {
    resetMem();
    sandbox.fetch = origFetch;
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.loadUserModels();
  }
  return true;
});

await drain();

check('models-sync #640：改 base_url 后上传失败，主聊天发送前先补传配置（失败不卡发送/成功清脏）', async () => {
  const keys = ['phymathia_user_models', 'phymathia_model_group_keys', 'phymathia_active_models', 'phymathia_models_synced_at', 'phymathia_model_disabled_providers', 'phymathia_key_migration_v2'];
  const resetMem = () => vm.runInContext('if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; } _modelsBaseUrlDirty = false; _pendingEntryKeys = {}; _pendingGroupKeys = {}; _pendingModelKeyClears = []; _legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};', sandbox);
  for (const k of keys) sandbox.localStorage.removeItem(k);
  const origFetch = sandbox.fetch;
  let serverBlob = {
    userModels: [{ id: 'm640', provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://old.example.com/v1', hasKey: true, keySource: 'model', keyHint: '****-1234' }],
    groupKeyStatus: {},
    activeModels: { agent_model: 'm640' },
    disabledProviders: {},
    updatedAt: 100,
  };
  sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify(serverBlob.userModels));
  sandbox.localStorage.setItem('phymathia_models_synced_at', '100');
  let postMode = 'fail';
  const calls = [];
  const postedBodies = [];
  sandbox.fetch = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const u = String(url);
    if (u.includes('/api/models/config')) {
      calls.push(method + ' /api/models/config');
      if (method === 'GET') return { ok: true, status: 200, json: async () => serverBlob };
      const body = JSON.parse(opts.body || '{}');
      postedBodies.push(body);
      if (postMode === 'fail') return { ok: false, status: 503, json: async () => ({ detail: 'unavailable' }) };
      serverBlob = { ...serverBlob, userModels: body.userModels, activeModels: body.activeModels, updatedAt: 500 };
      return { ok: true, status: 200, json: async () => ({ ok: true, updatedAt: 500, modelKeyStatus: {}, groupKeyStatus: {} }) };
    }
    if (u.includes('/api/models/chat')) {
      calls.push(method + ' /api/models/chat');
      return { ok: true, status: 200, json: async () => ({ choices: [] }) };
    }
    return origFetch(url, opts);
  };
  try {
    resetMem();
    sandbox.loadUserModels();
    await sandbox.syncModelsConfigFromServer(); // 采纳服务端旧配置，dirty=false
    if (vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('初始不应 dirty');

    // 改 base_url → 置脏（此刻同步上传仍会失败）
    sandbox.updateUserModel('m640', { baseUrl: 'https://new.example.com/v1' });
    if (!vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('改 base_url 后应置脏');
    const model = sandbox.getModelById('m640');
    if (!model || model.baseUrl !== 'https://new.example.com/v1') throw new Error('改后条目应带新 base_url');

    // 第一次发送：补传失败也照常把聊天发出去（不卡死），顺序＝先补传再聊天
    calls.length = 0;
    postedBodies.length = 0;
    postMode = 'fail';
    await sandbox.proxyChatWithModel(model, { messages: [] });
    if (calls.join(' | ') !== 'POST /api/models/config | POST /api/models/chat') {
      throw new Error('应先补传配置再发聊天，实际顺序: ' + calls.join(' | '));
    }
    if (!(postedBodies[0].userModels || []).some(m => m.id === 'm640' && m.baseUrl === 'https://new.example.com/v1')) {
      throw new Error('补传包未带新 base_url: ' + JSON.stringify(postedBodies[0]));
    }
    if (!vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('补传失败后应保持脏标记以便下次重试');
    if (String(serverBlob.userModels[0].baseUrl) !== 'https://old.example.com/v1') throw new Error('桩服务端失败时不应落新地址');

    // 第二次发送：补传成功（服务端落新地址）后才发聊天
    calls.length = 0;
    postedBodies.length = 0;
    postMode = 'ok';
    await sandbox.proxyChatWithModel(model, { messages: [] });
    if (calls.join(' | ') !== 'POST /api/models/config | POST /api/models/chat') {
      throw new Error('第二次发送应先补传再聊天，实际顺序: ' + calls.join(' | '));
    }
    if (String(serverBlob.userModels[0].baseUrl) !== 'https://new.example.com/v1') throw new Error('补传成功后服务端应落新 base_url');
    if (vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('补传成功后脏标记应清除');
    if (String(sandbox.localStorage.getItem('phymathia_models_synced_at')) !== '500') throw new Error('补传成功后本地同步戳应回写服务端 updatedAt');
  } finally {
    sandbox.fetch = origFetch;
    resetMem();
    for (const k of keys) sandbox.localStorage.removeItem(k);
    sandbox.loadUserModels();
  }
  return true;
});

await drain();

check('models-sync #640：出题/评分/解析/Φ 与预览页直发链路均接发送前补传（静态接线）', () => {
  const expectGuardBeforeFetch = (src, fetchNeedle, label, expectedCount) => {
    let from = 0;
    let count = 0;
    while (true) {
      const idx = src.indexOf(fetchNeedle, from);
      if (idx < 0) break;
      count++;
      const before = src.slice(Math.max(0, idx - 600), idx);
      if (!before.includes('await syncModelsConfigBeforeSend()')) {
        throw new Error(label + ' 第 ' + count + ' 处 ' + fetchNeedle + ' 前缺 await syncModelsConfigBeforeSend()');
      }
      from = idx + fetchNeedle.length;
    }
    if (count !== expectedCount) throw new Error(label + ' 直发请求应有 ' + expectedCount + ' 处，实际 ' + count);
  };
  const modelsSrc = readJs('src/static/js/models.js');
  if (!modelsSrc.includes('async function syncModelsConfigBeforeSend()')) throw new Error('models.js 缺 syncModelsConfigBeforeSend');
  const proxyIdx = modelsSrc.indexOf('async function proxyChatWithModel(');
  if (proxyIdx < 0 || !modelsSrc.slice(proxyIdx, proxyIdx + 300).includes('await syncModelsConfigBeforeSend();')) {
    throw new Error('proxyChatWithModel 未接 syncModelsConfigBeforeSend');
  }
  expectGuardBeforeFetch(readJs('src/static/js/quiz-ai.js'), "fetch('/api/models/chat'", 'quiz-ai.js', 2);
  expectGuardBeforeFetch(readJs('src/static/js/quiz-ui.js'), "fetch('/api/models/chat'", 'quiz-ui.js', 2);
  expectGuardBeforeFetch(readJs('src/static/js/harness-run.js'), 'fetch(HARNESS_API', 'harness-run.js', 1);
  // 预览页独立打包（无 models.js）：自含最小补传，只在本地同步戳领先服务端时 POST 非密钥字段
  const preview = readJs('src/static/js/viz-preview-phi.js');
  if (!preview.includes('function previewEnsureModelsSynced()')) throw new Error('预览页缺 previewEnsureModelsSynced');
  const pIdx = preview.indexOf('window.proxyChatWithModel = async function');
  if (pIdx < 0 || !preview.slice(pIdx, pIdx + 400).includes('await previewEnsureModelsSynced();')) {
    throw new Error('预览页 proxyChatWithModel 发送前未补传');
  }
  if (!preview.includes('if (serverTs >= localTs) return;')) throw new Error('预览页补传应仅在本地同步戳领先服务端时触发');
  if (!preview.includes('delete clean.apiKey;')) throw new Error('预览页补传包应剥离 apiKey');
  if (!preview.includes('modelGroupKeys: {},')) throw new Error('预览页补传包不应带组密钥明文');
  return true;
});

await drain(); // 串行边界收口：本段全部用例结算完才放行下一段
}
