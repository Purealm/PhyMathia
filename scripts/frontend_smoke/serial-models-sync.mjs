// 串行边界：模型配置服务端同步（T284 → 2026-12-31 步骤 06 方案甲 / D5-3 重写）
// 新协议：本机共享配置 + 单调 revision + baseRevision/409 回 canonical + 只重放
// 本次改动条目/字段；废除时间戳比较、serverTs=0/GET 失败自动 push、乐观戳预写；
// 旧 localStorage 明文改「经确认后补缺上送」；预览页删客户端推配置旁路。
import { check, drain, addFailed, code, sandbox, vm, fs, localStorage, readJs } from './_runner.mjs';

const CLEAN_KEYS = [
  'phymathia_user_models', 'phymathia_model_group_keys', 'phymathia_active_models',
  'phymathia_models_revision', 'phymathia_model_disabled_providers', 'phymathia_key_migration_v2',
  'phymathia_models_synced_at',
];

export async function run() {
  const cleanup = () => {
    for (const k of CLEAN_KEYS) sandbox.localStorage.removeItem(k);
  };
  const reset = () => vm.runInContext(`if (_modelsSyncTimer != null) { clearTimeout(_modelsSyncTimer); _modelsSyncTimer = null; }
_pendingModelUpserts.clear(); _pendingModelDeletes.clear();
_pendingActiveModels = false; _pendingDisabledProviders = false;
_pendingModelKeyClears = []; _pendingProviderKeyClears = [];
_pendingEntryKeys = {}; _pendingGroupKeys = {};
_legacyLocalEntryKeys = {}; _legacyLocalGroupKeys = {};
_modelsBaseUrlDirty = false; _modelsRevision = 0; _modelsPendingEpoch = 0;
_modelsSyncInflight = false; _modelsSyncPromise = null; _modelsDirtyAfterInflight = false;`, sandbox);

  check('model-update：_applyModelListDiff（新增入库 + 移除条目 + 悬空槽位清理 + 幂等）', async () => {
    cleanup(); reset();
    sandbox.loadUserModels();
    const goPreset = sandbox.window.MODEL_PRESETS['opencode-go'];
    const seeded = sandbox.addModelsForProvider('opencode-go', 'sk-upd', goPreset.baseUrl, [
      { model: 'm-keep', label: '保留模型' }, { model: 'm-stale', label: '已下线模型' },
    ]);
    if (seeded !== 2) throw new Error('播种 2 条应全部入库，实际 ' + seeded);
    const stale = sandbox.getAllModels().find(m => m.provider === 'opencode-go' && m.name.includes('已下线模型'));
    if (!stale) throw new Error('播种条目未找到');
    // 主模型槽位指向将被移除的条目，应用后必须被清空（deleteUserModel 的悬空引用清理）
    vm.runInContext('activeModels = { agent_model: ' + JSON.stringify(stale.id) + ", html_model: '', descriptor_model: '', quiz_model: '', graph_model: '', branch_model: '' };", sandbox);
    await sandbox.fetchModels();
    const res = sandbox._applyModelListDiff('opencode-go', goPreset.baseUrl, [{ model: 'm-new', label: '上游新增' }], ['m-stale']);
    if (res.added !== 1 || res.removed !== 1) throw new Error('应用结果不符: ' + JSON.stringify(res));
    const names = sandbox.getAllModels().filter(m => m.provider === 'opencode-go').map(m => m.name);
    if (names.length !== 2) throw new Error('应用后应剩 2 条: ' + names.join(','));
    if (!names.some(s => s.includes('保留模型')) || !names.some(s => s.includes('上游新增'))) throw new Error('保留/新增条目缺失: ' + names.join(','));
    if (vm.runInContext('activeModels.agent_model', sandbox) !== '') throw new Error('指向已移除条目的槽位未清空');
    const again = sandbox._applyModelListDiff('opencode-go', goPreset.baseUrl, [{ model: 'm-new', label: '上游新增' }], ['m-stale']);
    if (again.added !== 0 || again.removed !== 0) throw new Error('重复应用应零变更: ' + JSON.stringify(again));
    cleanup(); reset(); sandbox.loadUserModels();
    return true;
  });
  await drain();

  check('models-sync 步骤 06：GET 失败或 503 不自动整包 push、不 adopt 覆盖本地缓存', async () => {
    cleanup(); reset();
    sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
      { id: 'm_cache', provider: 'deepseek', model: 'deepseek-chat', baseUrl: '' },
    ]));
    sandbox.loadUserModels();
    const origFetch = sandbox.fetch;
    const calls = [];
    let mode = '503';
    sandbox.fetch = async (url, opts = {}) => {
      calls.push(String(opts.method || 'GET').toUpperCase() + ' ' + String(url));
      if (String(url).includes('/api/models/config')) {
        if (mode === '503') return { ok: false, status: 503, json: async () => ({ detail: 'corrupt' }) };
        throw new Error('network down');
      }
      return origFetch(url, opts);
    };
    try {
      await sandbox.syncModelsConfigFromServer();
      if (calls.some(c => c.startsWith('POST'))) throw new Error('503 后不应自动 push 整包配置');
      if (sandbox.getAllModels().length !== 1 || sandbox.getAllModels()[0].id !== 'm_cache') throw new Error('503 不应覆盖本地缓存');
      calls.length = 0; mode = 'throw';
      await sandbox.syncModelsConfigFromServer();
      if (calls.some(c => c.startsWith('POST'))) throw new Error('GET 失败不应自动 push 整包配置');
      if (sandbox.getAllModels().length !== 1) throw new Error('GET 失败不应清本地缓存');
    } finally { sandbox.fetch = origFetch; cleanup(); reset(); sandbox.loadUserModels(); }
    return true;
  });
  await drain();

  check('models-sync 步骤 06：409 冲突重拉 canonical 后只重放本次改动条目', async () => {
    cleanup(); reset();
    const origFetch = sandbox.fetch;
    let rev = 5;
    let serverModels = [
      { id: 'm_a', provider: 'deepseek', model: 'deepseek-chat', baseUrl: '', label: 'A', hasKey: true, keySource: 'group', keyHint: '****aaaa' },
      { id: 'm_b', provider: 'deepseek', model: 'deepseek-reasoner', baseUrl: '', label: 'B' },
    ];
    const posts = [];
    let firstPost = true;
    const mkCfg = () => ({
      ok: true, revision: rev, scope: 'machine', updatedAt: 100 + rev,
      userModels: serverModels.map(m => ({ ...m })),
      modelGroupKeys: {}, groupKeyStatus: { deepseek: { hasKey: true, keyHint: '****aaaa' } },
      activeModels: { agent_model: 'm_a' }, disabledProviders: {},
    });
    sandbox.fetch = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      if (String(url).includes('/api/models/config')) {
        if (method === 'GET') return { ok: true, status: 200, json: async () => mkCfg() };
        const body = JSON.parse(opts.body || '{}');
        posts.push(body);
        if (firstPost) {
          firstPost = false;
          // 另一标签页刚改了配置：rev 6，新增 m_c 且改了 m_b
          rev = 6;
          serverModels = serverModels.map(m => m.id === 'm_b' ? { ...m, label: 'B-other' } : m)
            .concat([{ id: 'm_c', provider: 'openai', model: 'gpt-4o-mini', baseUrl: '' }]);
          return { ok: false, status: 409, json: async () => ({ ok: false, error: 'revision_conflict', detail: 'conflict', revision: rev, config: mkCfg() }) };
        }
        if (body.baseRevision !== rev) throw new Error('重放 baseRevision 应等于重拉后的 revision，实际 ' + body.baseRevision);
        rev += 1;
        for (const up of body.userModels || []) {
          const idx = serverModels.findIndex(m => m.id === up.id);
          if (idx >= 0) serverModels[idx] = { ...serverModels[idx], ...up }; else serverModels.push(up);
        }
        return { ok: true, status: 200, json: async () => ({ ...mkCfg(), ok: true }) };
      }
      return origFetch(url, opts);
    };
    try {
      sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (vm.runInContext('_modelsRevision', sandbox) !== 5) throw new Error('初始采纳 revision 应为 5');
      sandbox.updateUserModel('m_a', { label: 'A-mine' });
      await sandbox.flushModelsSync();
      if (posts.length !== 2) throw new Error('应先 409 再重放一次，实际 POST 次数 ' + posts.length);
      if (posts[0].baseRevision !== 5) throw new Error('首次提交 baseRevision 应为 5');
      if (posts[1].baseRevision !== 6) throw new Error('重放 baseRevision 应为重拉后的 6');
      const replayIds = (posts[1].userModels || []).map(m => m.id);
      if (replayIds.join(',') !== 'm_a') throw new Error('重放应只带本次改动的 m_a，实际 ' + replayIds.join(','));
      const ids = sandbox.getAllModels().map(m => m.id).sort().join(',');
      if (ids !== 'm_a,m_b,m_c') throw new Error('最终本地应合并对方新增 m_c，实际 ' + ids);
      const ma = sandbox.getModelById('m_a'); const mb = sandbox.getModelById('m_b');
      if (!ma || ma.label !== 'A-mine') throw new Error('本次改动未保留');
      if (!mb || mb.label !== 'B-other') throw new Error('409 重拉后应保留对方对 m_b 的改动');
      if (sandbox.localStorage.getItem('phymathia_models_revision') !== '7') throw new Error('成功后 revision 缓存应为 7');
    } finally { sandbox.fetch = origFetch; cleanup(); reset(); sandbox.loadUserModels(); }
    return true;
  });
  await drain();

  check('models-sync 步骤 06：旧 localStorage 明文补缺经确认上送，服务端有钥不覆盖，成功才擦', async () => {
    cleanup(); reset();
    const origFetch = sandbox.fetch;
    const origConfirm = sandbox.window.confirm;
    const posts = [];
    let serverCfg = {
      ok: true, revision: 3, scope: 'machine', updatedAt: 100,
      userModels: [{ id: 'm_leg1', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', hasKey: false, keySource: null, keyHint: '' }],
      modelGroupKeys: {}, groupKeyStatus: {}, activeModels: {}, disabledProviders: {},
    };
    let postFail = true;
    sandbox.fetch = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      if (String(url).includes('/api/models/config')) {
        if (method === 'GET') return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(serverCfg)) };
        const body = JSON.parse(opts.body || '{}');
        posts.push(body);
        if (postFail) return { ok: false, status: 503, json: async () => ({ detail: 'unavailable' }) };
        serverCfg = {
          ...serverCfg, revision: serverCfg.revision + 1, updatedAt: 200,
          userModels: serverCfg.userModels.map(m => m.id === 'm_leg1' ? { ...m, hasKey: true, keySource: 'model', keyHint: '****-111' } : m),
          groupKeyStatus: { deepseek: { hasKey: true, keyHint: '****-999' } },
        };
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(serverCfg)) };
      }
      return origFetch(url, opts);
    };
    try {
      // 旧版账号命名空间遗留明文（default 与共享缓存同键；loadUserModels 捕获进 _legacyLocal*）
      sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
        { id: 'm_leg1', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-local-entry-only-111' },
      ]));
      sandbox.localStorage.setItem('phymathia_model_group_keys', JSON.stringify({ deepseek: 'sk-local-group-only-999' }));
      // 用户未确认（取消）→ 不上送、保留明文
      sandbox.window.confirm = () => false;
      reset(); sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (posts.length) throw new Error('用户未确认不应补缺上送');
      if (sandbox.localStorage.getItem('phymathia_model_group_keys') === null) throw new Error('取消后不应擦本地明文');
      // 确认但 POST 失败 → 保留明文供下次重试
      sandbox.window.confirm = () => true;
      reset(); sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (!posts.length) throw new Error('确认后应尝试补缺上送');
      const first = posts[0];
      if (first.baseRevision !== 3) throw new Error('补缺上送应带当前 revision，实际 ' + first.baseRevision);
      if ((first.modelGroupKeys || {}).deepseek !== 'sk-local-group-only-999') throw new Error('补缺包丢失旧组密钥');
      const leg = (first.userModels || []).find(m => m.id === 'm_leg1');
      if (!leg || leg.apiKey !== 'sk-local-entry-only-111') throw new Error('补缺包丢失旧条目密钥');
      if (sandbox.localStorage.getItem('phymathia_model_group_keys') === null) throw new Error('POST 失败不应先擦旧组密钥');
      if (!(sandbox.localStorage.getItem('phymathia_user_models') || '').includes('sk-local-entry-only-111')) throw new Error('POST 失败不应先擦旧条目明文');
      // 恢复后重试成功 → 本地明文清除
      postFail = false; posts.length = 0;
      reset(); sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (!posts.length) throw new Error('刷新后未重试补缺上送');
      if (sandbox.localStorage.getItem('phymathia_model_group_keys') !== null) throw new Error('补缺成功后应清除旧组密钥键');
      if ((sandbox.localStorage.getItem('phymathia_user_models') || '').includes('sk-local-entry-only-111')) throw new Error('补缺成功后不应残留明文条目密钥');
      // 服务端已有钥：不覆盖、直接清本地旧明文
      sandbox.localStorage.setItem('phymathia_model_group_keys', JSON.stringify({ deepseek: 'sk-local-group-old-777' }));
      sandbox.localStorage.setItem('phymathia_user_models', JSON.stringify([
        { id: 'm_leg1', provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-local-entry-old-777' },
      ]));
      posts.length = 0;
      reset(); sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (posts.length) throw new Error('服务端已有钥时不应再上送本地旧明文');
      if (sandbox.localStorage.getItem('phymathia_model_group_keys') !== null) throw new Error('服务端已有组钥应清本地旧明文');
    } finally { sandbox.window.confirm = origConfirm; sandbox.fetch = origFetch; cleanup(); reset(); sandbox.loadUserModels(); }
    return true;
  });
  await drain();

  check('models-sync #640：改 base_url 后上传失败，主聊天发送前先补传配置（失败不卡发送/成功清脏）', async () => {
    cleanup(); reset();
    const origFetch = sandbox.fetch;
    let rev = 4;
    let serverModels = [{ id: 'm640', provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://old.example.com/v1', hasKey: true, keySource: 'model', keyHint: '****-1234' }];
    const mkCfg = () => ({
      ok: true, revision: rev, scope: 'machine', updatedAt: 100 + rev,
      userModels: serverModels.map(m => ({ ...m })), modelGroupKeys: {}, groupKeyStatus: {},
      activeModels: { agent_model: 'm640' }, disabledProviders: {},
    });
    let postMode = 'fail';
    const calls = [];
    const postedBodies = [];
    sandbox.fetch = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      const u = String(url);
      if (u.includes('/api/models/config')) {
        calls.push(method + ' /api/models/config');
        if (method === 'GET') return { ok: true, status: 200, json: async () => mkCfg() };
        const body = JSON.parse(opts.body || '{}');
        postedBodies.push(body);
        if (postMode === 'fail') return { ok: false, status: 503, json: async () => ({ detail: 'unavailable' }) };
        if (body.baseRevision !== rev) return { ok: false, status: 409, json: async () => ({ ok: false, error: 'revision_conflict', config: mkCfg() }) };
        rev += 1;
        const up = (body.userModels || []).find(x => x.id === 'm640');
        serverModels = serverModels.map(m => m.id === 'm640' ? { ...m, baseUrl: up ? up.baseUrl : m.baseUrl } : m);
        return { ok: true, status: 200, json: async () => mkCfg() };
      }
      if (u.includes('/api/models/chat')) {
        calls.push(method + ' /api/models/chat');
        return { ok: true, status: 200, json: async () => ({ choices: [] }) };
      }
      return origFetch(url, opts);
    };
    try {
      sandbox.loadUserModels();
      await sandbox.syncModelsConfigFromServer();
      if (vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('初始不应 dirty');
      sandbox.updateUserModel('m640', { baseUrl: 'https://new.example.com/v1' });
      if (!vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('改 base_url 后应置脏');
      const model = sandbox.getModelById('m640');
      if (!model || model.baseUrl !== 'https://new.example.com/v1') throw new Error('改后条目应带新 base_url');
      // 第一次发送：补传失败也照常把聊天发出去（不卡死），顺序＝先补传再聊天
      calls.length = 0; postedBodies.length = 0; postMode = 'fail';
      await sandbox.proxyChatWithModel(model, { messages: [] });
      if (calls.join(' | ') !== 'POST /api/models/config | POST /api/models/chat') {
        throw new Error('应先补传配置再发聊天，实际顺序: ' + calls.join(' | '));
      }
      if (!(postedBodies[0].userModels || []).some(m => m.id === 'm640' && m.baseUrl === 'https://new.example.com/v1')) {
        throw new Error('补传包未带新 base_url: ' + JSON.stringify(postedBodies[0]));
      }
      if (!vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('补传失败后应保持脏标记以便下次重试');
      if (String(serverModels[0].baseUrl) !== 'https://old.example.com/v1') throw new Error('桩服务端失败时不应落新地址');
      // 第二次发送：补传成功（服务端落新地址）后才发聊天
      calls.length = 0; postedBodies.length = 0; postMode = 'ok';
      await sandbox.proxyChatWithModel(model, { messages: [] });
      if (calls.join(' | ') !== 'POST /api/models/config | POST /api/models/chat') {
        throw new Error('第二次发送应先补传再聊天，实际顺序: ' + calls.join(' | '));
      }
      if (String(serverModels[0].baseUrl) !== 'https://new.example.com/v1') throw new Error('补传成功后服务端应落新 base_url');
      if (vm.runInContext('_modelsBaseUrlDirty', sandbox)) throw new Error('补传成功后脏标记应清除');
      if (sandbox.localStorage.getItem('phymathia_models_revision') !== String(rev)) throw new Error('补传成功后本地 revision 应回写服务端 revision');
    } finally { sandbox.fetch = origFetch; cleanup(); reset(); sandbox.loadUserModels(); }
    return true;
  });
  await drain();

  check('models-sync 步骤 06：直发链路接线保留，预览页删除客户端推配置旁路（静态）', () => {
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
    // 预览页：A-7 删除 previewEnsureModelsSynced 客户端时间戳推配置旁路
    const preview = readJs('src/static/js/viz-preview-phi.js');
    if (preview.includes('previewEnsureModelsSynced')) throw new Error('预览页仍残留 previewEnsureModelsSynced 旁路');
    if (preview.includes('phymathia_models_synced_at')) throw new Error('预览页仍残留时间戳同步戳逻辑');
    const pIdx = preview.indexOf('window.proxyChatWithModel = async function');
    if (pIdx < 0) throw new Error('预览页缺 proxyChatWithModel');
    if (preview.slice(pIdx, pIdx + 500).includes('previewEnsureModelsSynced')) throw new Error('预览页发送前仍调补传旁路');
    return true;
  });
  await drain();
}
