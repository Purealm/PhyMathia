// 串行边界：模型配置服务端同步（T284，2026-10-11 拆出）
// model-update 用例体自 models-viz.mjs 挪来：T284 起 fetchModels 真异步（含
// await syncModelsConfigFromServer()），用例共享 phymathia_user_models 键且会
// await——按串行边界契约（见 AGENTS.md / 各分域文件头注）放 serial-*.mjs，
// 段尾 drain() 收口后才放行下一段，杜绝 await 窗口里后续用例插改共享沙箱状态。
import { check, drain, addFailed, code, sandbox, vm, fs, loose, localStorage, storageData, readContinentSrc, M2_TOPIC_KEY, M2_SESSION, m2SeedQuizStats, m2WrongQuestion } from './_runner.mjs';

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

await drain(); // 串行边界收口：本段全部用例结算完才放行下一段
}
