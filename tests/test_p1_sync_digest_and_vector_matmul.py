"""P0/P1 性能优化与审查回归测试：
1. /api/sync/digest 完整性（sessions / messages_dir / knowledge / kv 分层含 kv/meta / 墓碑）
2. _JsonBarrierLock 并发安全（禁止共享→独占升级死锁、独占→共享重入、多线程并发与独占屏障）
3. api_set_kv 体积硬顶防 JSON 数值展开绕过（1e10 展开 > 512KB 拦截 413）
4. _continent_vectors float64 精度、近阈值排序稳定性、ndarray/空向量边界
5. session-storage.js 前端摘要预检回归（本地独有会话、本地知识上传、失败不缓存摘要、跨标签页 storage 失效）
"""

import asyncio
import json
import math
import os
import shutil
import subprocess
import sys
import threading
import time

import numpy as np
import pytest
from fastapi import HTTPException, Response
from starlette.requests import Request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
for p in (ROOT, SRC):
    if p not in sys.path:
        sys.path.insert(0, p)

os.environ.setdefault("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
os.environ.setdefault("PHYMATHIA_EMBEDDING", "0")

from server import accounts, config as config_mod, embedding, knowledge_routes, session_routes, storage, trash  # noqa: E402


@pytest.fixture
def acc_env(tmp_path, monkeypatch):
    monkeypatch.setattr(config_mod, "DATA_DIR", tmp_path)
    accounts._ENSURED.clear()
    accounts._REGISTRY_CACHE["key"] = None
    accounts._REGISTRY_CACHE["entries"] = {}
    yield tmp_path
    accounts._ENSURED.clear()
    accounts._REGISTRY_CACHE["key"] = None
    accounts._REGISTRY_CACHE["entries"] = {}


def _get_request(path: str = "/api/sync/digest", query: str = ""):
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "query_string": query.encode("utf-8"),
        "headers": [],
    }
    return Request(scope)


def _post_request(path: str, raw_body: bytes):
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw_body, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    scope = {
        "type": "http",
        "method": "POST",
        "path": path,
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
    }
    return Request(scope, receive)


# ====== 1. /api/sync/digest 完整性（审查问题 #2） ======
def test_sync_digest_tracks_messages_and_all_kv_layers(acc_env):
    r1 = asyncio.run(session_routes.api_sync_digest(_get_request()))
    r2 = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r1["digest"] == r2["digest"]
    assert set(r1["parts"].keys()) == {
        "sessions", "messages", "knowledge", "formulas", "kvLayers",
        "deletedSessions", "deletedKnowledge", "deletedFormulas",
        "knowledgeRevision", "formulaRevision",
    }

    paths = accounts.resolve_paths()

    # 建会话 → 取摘要 → 写消息 → 再取摘要：sessions.json 不变，但 messages_dir 变化必须体现在摘要里
    storage._write_json(paths.sessions_path, {"s1": {"id": "s1", "title": "力学", "updatedAt": 1000}})
    r_sess = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_sess["digest"] != r1["digest"]
    assert r_sess["parts"]["sessions"] != r1["parts"]["sessions"]

    # 模拟遗留消息文件变化（C-1 起 POST /messages 不再双写，直接落盘验证 digest 追踪）
    storage._write_json(paths.messages_dir / "s1.json", [{"role": "user", "content": "F=ma", "timestamp": 1001}])
    r_msg = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_msg["parts"]["sessions"] == r_sess["parts"]["sessions"]  # sessions.json 未改
    assert r_msg["parts"]["messages"] != r_sess["parts"]["messages"]
    assert r_msg["digest"] != r_sess["digest"]

    # 验证 GET /api/sessions 确实返回 msgSaved=True
    sess_list = asyncio.run(session_routes.api_get_sessions(_get_request("/api/sessions")))
    assert sess_list["s1"]["msgSaved"] is True

    # 写知识
    storage._write_json(paths.knowledge_path, {"k1": {"id": "k1", "title": "牛顿定律"}})
    r_know = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_know["digest"] != r_msg["digest"]
    assert r_know["parts"]["knowledge"] != r_msg["parts"]["knowledge"]

    # 写 KV 主文件
    storage.kv_write("phymathia_current_session", "s1")
    r_kv_main = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_kv_main["parts"]["kvLayers"] != r_know["parts"]["kvLayers"]
    assert r_kv_main["digest"] != r_know["digest"]

    # 写 KV 会话拆分层 data/kv/<sid>.json
    storage.kv_write("graph_state_s1", {"nodes": [1]})
    r_kv_sess = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_kv_sess["parts"]["kvLayers"] != r_kv_main["parts"]["kvLayers"]
    assert r_kv_sess["digest"] != r_kv_main["digest"]

    # 写 KV 族拆分层 data/kv/meta/*.json（原实现只 stat kv_dir 会漏掉）
    meta_key = next(iter(storage._KV_SOLO_KEYS))
    storage.kv_write(meta_key, {"v": 1})
    r_kv_meta1 = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_kv_meta1["parts"]["kvLayers"] != r_kv_sess["parts"]["kvLayers"]
    assert r_kv_meta1["digest"] != r_kv_sess["digest"]

    # 再次原地修改同一个 kv/meta 文件（不增删文件，只改内容）也要变更摘要
    time.sleep(0.01)
    storage.kv_write(meta_key, {"v": 2, "extra": "changed"})
    r_kv_meta2 = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_kv_meta2["parts"]["kvLayers"] != r_kv_meta1["parts"]["kvLayers"]
    assert r_kv_meta2["digest"] != r_kv_meta1["digest"]

    # 写墓碑登记表
    trash.tombstone_register(paths, ["s_deleted"])
    r_del = asyncio.run(session_routes.api_sync_digest(_get_request()))
    assert r_del["digest"] != r_kv_meta2["digest"]
    assert r_del["parts"]["deletedSessions"] != r_kv_meta2["parts"]["deletedSessions"]


# ====== 2. _JsonBarrierLock 并发安全（审查问题 #3） ======
def test_barrier_lock_forbids_shared_to_exclusive_upgrade():
    lock = storage._JsonBarrierLock()
    with lock.shared():
        with pytest.raises(RuntimeError, match="cannot upgrade"):
            lock.acquire()

    # 独占锁可重入，且持独占锁期间允许进入 shared()
    with lock:
        with lock:
            with lock.shared():
                pass


def test_barrier_lock_parallel_multi_file_and_exclusive_exclusion(acc_env):
    paths = accounts.resolve_paths()
    errors = []

    # 多线程并发写不同文件不应互相阻塞出错或丢失数据
    def worker(idx: int):
        try:
            target = paths.kv_dir / f"s_conc_{idx}.json"
            target.parent.mkdir(parents=True, exist_ok=True)
            for step in range(20):
                storage._mutate_json(target, lambda d, s=step: {**d, f"k{s}": s}, default={})
        except Exception as e:
            errors.append(e)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    for i in range(6):
        data = storage._read_json(paths.kv_dir / f"s_conc_{i}.json", {})
        assert len(data) == 20

    # 独占锁持有期间，单文件 _mutate_json 必须等待独占释放后才能进入
    entered_exclusive = threading.Event()
    release_exclusive = threading.Event()
    writer_finished = threading.Event()

    def hold_exclusive():
        with storage._JSON_LOCK:
            entered_exclusive.set()
            release_exclusive.wait(timeout=2.0)

    def shared_writer():
        entered_exclusive.wait(timeout=2.0)
        storage._mutate_json(paths.kv_path, lambda d: {**d, "after_exclusive": True}, default={})
        writer_finished.set()

    t_ex = threading.Thread(target=hold_exclusive)
    t_wr = threading.Thread(target=shared_writer)
    t_ex.start()
    t_wr.start()
    assert entered_exclusive.wait(timeout=1.0)
    time.sleep(0.05)
    assert not writer_finished.is_set(), "shared writer bypassed exclusive _JSON_LOCK"
    release_exclusive.set()
    t_ex.join(timeout=2.0)
    t_wr.join(timeout=2.0)
    assert writer_finished.is_set()
    assert storage._read_json(paths.kv_path, {}).get("after_exclusive") is True


# ====== 3. api_set_kv 防 JSON 数值展开绕过上限（审查问题 #4） ======
def test_api_set_kv_blocks_numeric_expansion_bypass(acc_env):
    # 约 40,000 个 1e10：原始请求体约 200KB（远低于主文件 512KB 上限），
    # 但 json.dumps 重新序列化后会展开为 10000000000.0，约 586KB > 512KB，必须拦截 413。
    raw = ('{"value":[' + ",".join(["1e10"] * 40000) + "]}").encode("utf-8")
    assert len(raw) < session_routes._KV_MAIN_VALUE_BLOCK_BYTES
    req = _post_request("/api/kv/custom_main_key", raw)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(session_routes.api_set_kv("custom_main_key", req))
    assert exc_info.value.status_code == 413


# ====== 4. _continent_vectors float64 精度与边界（审查问题 #5） ======
def test_continent_vectors_matmul_matches_scalar_cosine_float64(monkeypatch):
    rng = np.random.default_rng(42)
    dim = 64
    items = {f"c{i}": {"title": f"概念{i}", "summary": "", "summarySource": "local"} for i in range(20)}
    families = [
        {"canonical": f"族{j}", "terms": [f"术语{j}_0", f"术语{j}_1"]}
        for j in range(6)
    ]

    fake_vecs = {}
    for iid in items:
        v = rng.standard_normal(dim).astype(np.float64)
        if iid == "c0":
            v = np.zeros(dim, dtype=np.float64)
        elif iid == "c1":
            v = v * 7.5
        fake_vecs[iid] = v.tolist()
    for fam in families:
        for t in [fam["canonical"], *fam["terms"]]:
            v = rng.standard_normal(dim).astype(np.float64)
            v = v / np.linalg.norm(v)
            fake_vecs[t] = v.tolist()

    monkeypatch.setattr(embedding, "gather_vectors", lambda texts: (
        {k: fake_vecs[k] for k in texts if k in fake_vecs}, False
    ))

    sims, card_vecs = knowledge_routes._continent_vectors(items, families)
    assert len(sims) == len(items)
    assert len(card_vecs) == len(items)

    fam_vecs = embedding.family_centroid_vectors(families, fake_vecs)
    for iid in items:
        for dom, fv in fam_vecs.items():
            expected = embedding.cosine(fake_vecs[iid], fv)
            assert math.isclose(sims[iid][dom], expected, abs_tol=1e-12), (
                f"mismatch for {iid}/{dom}: {sims[iid][dom]} vs {expected}"
            )


def test_continent_vectors_handles_ndarray_empty_and_near_ties(monkeypatch):
    # 近阈值 / 极小分差（1e-7 量级）与 numpy.ndarray、空向量输入测试
    items = {
        "c_hi": {"title": "高分卡", "summary": "", "summarySource": "local"},
        "c_lo": {"title": "略低卡", "summary": "", "summarySource": "local"},
        "c_empty": {"title": "空向量卡", "summary": "", "summarySource": "local"},
    }
    families = [{"canonical": "力学", "terms": []}]
    # c_hi 与 [1, 0] 夹角略小于 c_lo（余弦差约 1.5e-7，float32 下容易翻转或相等）
    fake_vecs = {
        "c_hi": np.array([1.0, 1e-4, 0.0, 0.0], dtype=np.float64),
        "c_lo": np.array([1.0, 5.5e-4, 0.0, 0.0], dtype=np.float64),
        "c_empty": np.array([], dtype=np.float64),
        "力学": np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float64),
    }

    monkeypatch.setattr(embedding, "gather_vectors", lambda texts: (
        {k: fake_vecs[k] for k in texts if k in fake_vecs}, False
    ))
    monkeypatch.setattr(embedding, "family_centroid_vectors", lambda fams, vecs: {"力学": fake_vecs["力学"]})

    sims, _ = knowledge_routes._continent_vectors(items, families)
    assert "c_empty" not in sims
    assert sims["c_hi"]["力学"] > sims["c_lo"]["力学"]
    assert math.isclose(sims["c_hi"]["力学"], embedding.cosine(fake_vecs["c_hi"].tolist(), fake_vecs["力学"].tolist()), abs_tol=1e-12)
    assert math.isclose(sims["c_lo"]["力学"], embedding.cosine(fake_vecs["c_lo"].tolist(), fake_vecs["力学"].tolist()), abs_tol=1e-12)


# ====== 5. 前端 session-storage.js 摘要预检回归（审查问题 #1） ======
@pytest.mark.skipif(shutil.which("node") is None, reason="node runtime not available")
def test_frontend_session_storage_digest_regression():
    js_path = os.path.join(ROOT, "src", "static", "js", "session-storage.js")
    # 1. 语法检查
    chk = subprocess.run(["node", "--check", js_path], capture_output=True, text=True)
    assert chk.returncode == 0, f"node --check failed: {chk.stderr}"

    # 2. 在 Node vm 沙箱中驱动 _periodicSyncTick 验证 4 类关键场景
    harness = r"""
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const code = fs.readFileSync(process.argv[1], 'utf8');

function createHarness() {
  const store = new Map();
  const listeners = { window: {}, document: {} };
  const calls = [];
  let serverDigest = 'd-1';
  let serverSessions = { s1: { id: 's1', title: 'S1', updatedAt: 100, msgSaved: true } };
  let serverKnowledge = {};
  let failSessionsFetch = false;

  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    key: (i) => Array.from(store.keys())[i] || null,
    get length() { return store.size; },
  };
  const makeResp = (ok, body, headers = {}) => ({
    ok,
    status: ok ? 200 : 503,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  const fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push(`${method} ${url}`);
    if (url === '/api/sync/digest') return makeResp(true, { digest: serverDigest });
    if (method === 'GET' && url === '/api/sessions') {
      if (failSessionsFetch) return makeResp(false, {});
      return makeResp(true, serverSessions);
    }
    if (method === 'POST' && url === '/api/sessions') {
      const b = JSON.parse(opts.body);
      const id = b.id || b.sessionId;
      serverSessions[id] = b;
      return makeResp(true, { ok: true });
    }
    if (method === 'POST' && url.startsWith('/api/sessions/') && url.endsWith('/messages')) {
      return makeResp(true, { ok: true }, { 'x-phy-stored': '1' });
    }
    if (method === 'POST' && url === '/api/sessions/messages-batch') {
      return makeResp(true, { messages: {} });
    }
    if (method === 'POST' && url === '/api/sessions/graph-stats') {
      return makeResp(true, { stats: {} });
    }
    if (method === 'GET' && url === '/api/knowledge') {
      return makeResp(true, serverKnowledge);
    }
    if (method === 'POST' && url === '/api/knowledge') {
      const b = JSON.parse(opts.body);
      serverKnowledge = b.items || {};
      return makeResp(true, { ok: true });
    }
    if (method === 'POST' && url === '/api/knowledge/sync') {
      const b = JSON.parse(opts.body || '{}');
      const results = [];
      for (const op of (b.ops || [])) {
        const item = op.item || {};
        if (item.id) serverKnowledge[item.id] = item;
        results.push({ clientOpId: op.clientOpId, clientDraftId: op.clientDraftId, status: 'accepted', canonicalId: item.id, canonicalItem: item });
      }
      return makeResp(true, { ok: true, revision: 1, fullSyncRequired: false, results, upserts: [], tombstones: {}, removedIds: [] });
    }
    if (method === 'GET' && url === '/api/kv/phymathia_current_session') {
      return makeResp(true, { value: 's1' });
    }
    if (url.endsWith('/deleted-ids')) {
      return makeResp(true, { deleted: {} });
    }
    return makeResp(true, {});
  };

  const sandbox = {
    console: { log: () => {}, warn: (...a) => console.error('WARN:', ...a), error: (...a) => console.error('ERR:', ...a) },
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortSignal: { timeout: () => undefined },
    Blob: function(a) { this.a = a; },
    navigator: {},
    localStorage,
    fetch,
    ACCOUNT_ID: 'default',
    STORAGE_KEY_SESSIONS: 'phymathia_sessions',
    STORAGE_KEY_KNOWLEDGE: 'phymathia_knowledge',
    STORAGE_KEY_CURRENT: 'phymathia_current_session',
    SESSION_LOCAL_CACHE_KEEP: 20,
    phyIsReadonly: () => false,
    safeLocalStorageSet: (k, v) => localStorage.setItem(k, v),
    pruneLocalSessionCaches: () => {},
    _localCacheKeepSids: (s) => new Set(Object.keys(s || {})),
    loadSessions: () => {},
    renderSessionList: () => {},
    _streamingSessionId: () => null,
    _sessionDeletionBusy: false,
    _tombstonedSids: new Set(),
    _serverMsgGapSids: new Set(),
    _serverGraphStats: new Map(),
    _emptyBadgeCache: new Map(),
    _badgeDirty: false,
    _lastPushedMsgsSig: new Map(),
    _flushGraphStateLocalSave: () => {},
    _fetchServerGraphStats: async () => ({}),
    // 步骤 09：知识同步改 outbox + /api/knowledge/sync（函数属 knowledge.js，vm 只载
    // session-storage.js，按其契约给最小桩：本地独有 → 入草稿箱 → 提交 /sync）
    _kpApplyServerKnowledge: (serverMap, localKnow, deletedMap) => {
      const extras = {};
      for (const id in (localKnow || {})) {
        if (!serverMap[id] && !(deletedMap && deletedMap[id])) extras[id] = localKnow[id];
      }
      if (Object.keys(extras).length) {
        const ob = JSON.parse(localStorage.getItem('phymathia_knowledge_outbox') || '[]');
        for (const id in extras) ob.push({ clientOpId: 'op_' + id, clientDraftId: id, item: extras[id] });
        localStorage.setItem('phymathia_knowledge_outbox', JSON.stringify(ob));
        return { changed: false, drafts: true };
      }
      return { changed: false, drafts: false };
    },
    _kpKnowledgeSyncFlush: async () => {
      const ob = JSON.parse(localStorage.getItem('phymathia_knowledge_outbox') || '[]');
      if (!ob.length) return true;
      const resp = await fetch('/api/knowledge/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocol: 2, ops: ob }),
      });
      const data = await resp.json();
      localStorage.setItem('phymathia_knowledge_outbox', '[]');
      return data;
    },
    document: {
      hidden: false,
      addEventListener: (ev, fn) => { listeners.document[ev] = fn; },
      getElementById: () => null,
      querySelector: () => null,
    },
    window: {
      addEventListener: (ev, fn) => { listeners.window[ev] = fn; },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  return {
    sandbox, store, calls, listeners,
    setDigest: (d) => { serverDigest = d; },
    setFailSessions: (v) => { failSessionsFetch = v; },
    getServerSessions: () => serverSessions,
    getServerKnowledge: () => serverKnowledge,
  };
}

(async () => {
  const h = createHarness();
  const { sandbox, store, calls, listeners } = h;

  // 场景 A：首次同步成功建立基线，第二轮摘要未变且无本地待上传数据 → 跳过 6 路拉取
  await sandbox._periodicSyncTick();
  assert(calls.includes('GET /api/sessions'), 'first tick must run full sync');
  calls.length = 0;

  // 首轮因 _hasCompletedInitialSync=false 未取摘要，第二轮取摘要并建基线
  await sandbox._periodicSyncTick();
  assert(calls.includes('GET /api/sync/digest'));
  assert(calls.includes('GET /api/sessions'));
  calls.length = 0;

  // 第三轮摘要相同且本地已收敛 → 仅打 digest，不打 6 路拉取
  await sandbox._periodicSyncTick();
  assert.deepStrictEqual(calls, ['GET /api/sync/digest'], 'steady state should skip full sync');
  calls.length = 0;

  // 场景 B：本地新建独有会话（服务端摘要未变）→ 不得跳过，必须上传到服务端
  const localSess = JSON.parse(store.get('phymathia_sessions') || '{}');
  localSess.local_only_1 = { id: 'local_only_1', title: '离线画布', updatedAt: 200 };
  store.set('phymathia_sessions', JSON.stringify(localSess));
  store.set('phymathia_msgs_local_only_1', JSON.stringify([{ role: 'user', content: 'hi', timestamp: 201 }]));
  await sandbox._periodicSyncTick();
  assert(calls.includes('POST /api/sessions'), 'local-only session must be uploaded even when server digest unchanged');
  assert(!calls.includes('POST /api/sessions/local_only_1/messages'), 'C-1 must NOT dual-write POST /messages');
  assert(h.getServerSessions().local_only_1, 'server should receive local-only session');
  calls.length = 0;

  // 场景 C：本地新增知识而服务端为空（服务端摘要未变）→ 不得跳过，本地独有作为
  // 草稿经 /api/knowledge/sync 提交盖章（步骤 09：不再全量 POST /api/knowledge 并集）
  store.set('phymathia_knowledge', JSON.stringify({ k_local: { id: 'k_local', title: '离线知识' } }));
  await sandbox._periodicSyncTick();
  assert(calls.includes('POST /api/knowledge/sync'), 'local knowledge draft must be submitted to /api/knowledge/sync');
  assert(h.getServerKnowledge().k_local, 'server should receive local knowledge draft');
  calls.length = 0;

  // 场景 D：先建立稳态，再模拟服务端摘要变化但 _syncFromServer 网络失败 → 绝不缓存失败摘要，下一轮必须重试
  await sandbox._periodicSyncTick(); // 建基线
  calls.length = 0;
  h.setDigest('d-2');
  h.setFailSessions(true);
  await sandbox._periodicSyncTick();
  assert(calls.includes('GET /api/sessions'), 'changed digest must attempt full sync');
  calls.length = 0;

  // 网络恢复，摘要仍为 d-2 → 因为上一轮失败没记摘要，这一轮必须重新同步而不是跳过
  h.setFailSessions(false);
  await sandbox._periodicSyncTick();
  assert(calls.includes('GET /api/sessions'), 'failed sync must NOT cache digest; next tick must retry');
  calls.length = 0;

  // 场景 E：跨标签页 storage 事件 → 清空摘要缓存，下一轮重新同步
  await sandbox._periodicSyncTick(); // 稳态跳过
  assert.deepStrictEqual(calls, ['GET /api/sync/digest']);
  calls.length = 0;
  listeners.window.storage({ key: 'phymathia_sessions' });
  await sandbox._periodicSyncTick();
  assert(calls.includes('GET /api/sessions'), 'cross-tab storage event must invalidate cached digest');

  console.log('ALL_FRONTEND_REGRESSION_PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""
    res = subprocess.run(["node", "-e", harness, js_path], capture_output=True, text=True)
    assert res.returncode == 0, f"Frontend regression failed:\nSTDOUT: {res.stdout}\nSTDERR: {res.stderr}"
    assert "ALL_FRONTEND_REGRESSION_PASSED" in res.stdout
