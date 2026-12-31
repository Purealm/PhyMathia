// 串行边界：步骤 06 / D5-6 备份范围与恢复模型勾选（导出范围选择 + 导入显式勾选 + 不推整包）
// 用例共享沙箱与 document 桩，放 serial-*.mjs。
import { check, drain, sandbox, fs } from './_runner.mjs';

export async function run() {
  check('backup 步骤 06：导出范围选择器 + 导入模型勾选显式合并 + 恢复后不推整包（静态契约）', () => {
    const html = fs.readFileSync('src/static/index.html', 'utf8');
    if (!html.includes('id="exportScopeSelect"')) throw new Error('index.html 缺导出范围选择器 exportScopeSelect');
    if (!html.includes('本机全部档案') || !html.includes('当前学习档案')) {
      throw new Error('导出范围选项缺「当前学习档案／本机全部档案」');
    }
    const src = fs.readFileSync('src/static/js/ui-backup.js', 'utf8');
    for (const frag of ['scope=', 'restoreModels', '_selectedRestoreModelIds', '_renderImportModelPicker', 'syncModelsConfigFromServer']) {
      if (!src.includes(frag)) throw new Error('ui-backup.js 缺步骤 06 接线：' + frag);
    }
    if (src.includes('scheduleModelsSync(') || src.includes('flushModelsSync(')) {
      throw new Error('备份导入/恢复链路不应再触发模型整包同步');
    }
    return true;
  });

  check('backup 步骤 06：整机备份可被识别与规范化（accounts/scope 保留）', () => {
    const machine = {
      version: 4,
      scope: 'machine',
      accounts: { default: { sessions: {}, knowledge: {}, formulas: {}, kv: {}, skills: {}, trash: {} } },
      models: { userModels: [{ id: 'm1', provider: 'p', model: 'x' }] },
      usage: [{ ts: '2026-01-01T00:00:00', accountId: 'default' }],
      uploads: { meta: {}, files: {}, fulltext: {} },
    };
    if (!sandbox._backupHasPayload(machine)) throw new Error('整机备份应被识别为有效备份');
    const norm = sandbox._normalizeBackup(machine);
    if (!norm.accounts || norm.scope !== 'machine') throw new Error('规范化后丢失 accounts/scope');
    if (!norm.models || !Array.isArray(norm.models.userModels)) throw new Error('规范化后丢失模型参考快照');
    // 旧 v3 混合包（无 scope/accounts）仍可识别
    const legacy = { version: 3, sessions: { s1: { id: 's1' } }, models: { userModels: [{ id: 'm2' }] } };
    if (!sandbox._backupHasPayload(legacy)) throw new Error('v3 旧混合包应仍可识别');
    return true;
  });
  await drain();
}
