"""步骤 09 / A-8：知识/公式 /sync 回执契约 + sourceRefs + 个人资产 + 手动合并。

覆盖：
- POST /api/knowledge/sync：accepted/merged/rejected 逐条回执、canonicalId/
  mergedFromIds/reasonCode（not_knowledge_title/oversize/invalid_source_ref/
  tombstoned/invalid_shape）、revision 递增与 fullSyncRequired + 全量快照；
- clientOpId 幂等（重放不重复建条目、rev 不二次递增）；
- restoreIds 同锁先除碑再 upsert（打服务端新 updatedAt）；
- deleted 上报补登墓碑 + 删前旧副本自愈（removedIds）；
- sourceRefs 多来源指针：删画布只摘死指针，来源全没时个人资产保留为
  sourceRefs:[]、纯自动未碰项进带保留期回收站；
- POST /api/knowledge/merge 手动合并（并集 + 被并条目登记墓碑）；
- POST /api/formulas/sync：同信封同回执（fullSyncRequired 全量键 formulas）；
- 旧接口兼容保留（POST /api/knowledge 仍回 {ok,count}）。
"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

os.environ.setdefault("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
os.environ.setdefault("PHYMATHIA_EMBEDDING", "0")

from fastapi.testclient import TestClient  # noqa: E402

import main as main_mod  # noqa: E402
from server import accounts as accounts_mod  # noqa: E402
from server import config as config_mod  # noqa: E402
from server import knowledge as knowledge_mod  # noqa: E402
from server import knowledge_routes as knowledge_routes_mod  # noqa: E402
from server import session_routes as session_routes_mod  # noqa: E402
from server import storage as storage_mod  # noqa: E402
from server import trash as trash_mod  # noqa: E402


def _now_ms() -> int:
    return int(time.time() * 1000)


def _kitem(kid, title="梯度下降", created_at=0, **extra):
    base = {"id": kid, "title": title, "summary": "沿负梯度方向迭代求极小",
            "source": "manual", "sessionId": "", "createdAt": created_at or _now_ms()}
    base.update(extra)
    return base


def _op(op_id, draft_id, item, **extra):
    op = {"clientOpId": op_id, "clientDraftId": draft_id, "item": item}
    op.update(extra)
    return op


class KnowledgeSyncTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main_mod.app, base_url="http://127.0.0.1")
        knowledge_routes_mod._json_get_cache.clear()
        self._orig_data_dir = config_mod.DATA_DIR
        self._td = tempfile.TemporaryDirectory()
        config_mod.DATA_DIR = Path(self._td.name)
        accounts_mod._ENSURED.clear()
        self.kp = Path(self._td.name) / "users" / "default" / "knowledge.json"
        self.fp = Path(self._td.name) / "users" / "default" / "formulas.json"
        self.kp.parent.mkdir(parents=True, exist_ok=True)
        self.kp.write_text("{}", encoding="utf-8")
        self.fp.write_text("{}", encoding="utf-8")

    def tearDown(self):
        config_mod.DATA_DIR = self._orig_data_dir
        accounts_mod._ENSURED.clear()
        self._td.cleanup()

    def _stock(self):
        return storage_mod._read_json(self.kp, {})

    def _fstock(self):
        return storage_mod._read_json(self.fp, {})

    def _sync(self, payload):
        body = {"protocol": 2}
        body.update(payload)
        return self.client.post("/api/knowledge/sync", json=body)

    def _fsync(self, payload):
        body = {"protocol": 2}
        body.update(payload)
        return self.client.post("/api/formulas/sync", json=body)

    # ---- accepted + 回执 + revision + fullSync ----

    def test_sync_accept_receipt_revision_and_full_snapshot(self):
        r = self._sync({"ops": [_op("op1", "draft1", _kitem("k1"))]})
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["revision"], 1)
        self.assertTrue(data["fullSyncRequired"])  # baseRevision 缺席 → 附全量权威快照
        self.assertIn("items", data)
        self.assertIn("k1", data["items"])
        res = data["results"][0]
        self.assertEqual(res["status"], "accepted")
        self.assertEqual(res["canonicalId"], "k1")
        self.assertEqual(res["clientOpId"], "op1")
        self.assertEqual(res["clientDraftId"], "draft1")
        self.assertEqual(res["canonicalItem"]["id"], "k1")
        self.assertEqual(data["upserts"][0]["id"], "k1")
        stock = self._stock()
        self.assertIn("k1", stock)
        # sourceRefs 显式迁移：旧条目无该字段时落 []（sessionId 空）
        self.assertEqual(stock["k1"]["sourceRefs"], [])
        self.assertIn("updatedAt", stock["k1"])

        # 携带当前 revision 的下一轮无变化请求：fullSyncRequired=False 且不带 items
        r2 = self._sync({"baseRevision": 1, "ops": []})
        self.assertEqual(r2.status_code, 200)
        d2 = r2.json()
        self.assertFalse(d2["fullSyncRequired"])
        self.assertNotIn("items", d2)
        self.assertEqual(d2["revision"], 1)

    def test_sync_idempotent_replay_by_client_op_id(self):
        r1 = self._sync({"ops": [_op("op_same", "d1", _kitem("k1"))]})
        self.assertEqual(r1.json()["revision"], 1)
        # 同 clientOpId 重试（网络超时重发）：不重复建条目、revision 不二次递增
        r2 = self._sync({"baseRevision": 1, "ops": [_op("op_same", "d1", _kitem("k1"))]})
        d2 = r2.json()
        self.assertEqual(d2["revision"], 1)
        self.assertEqual(d2["results"][0]["status"], "accepted")
        self.assertEqual(d2["results"][0]["canonicalId"], "k1")
        self.assertEqual(d2["upserts"][0]["id"], "k1")
        # 同 clientOpId 即使换了草稿 id/内容也不二次落库（幂等表优先）
        r3 = self._sync({"baseRevision": 1, "ops": [_op("op_same", "d2", _kitem("kX", "另一条"))]})
        self.assertEqual(r3.json()["revision"], 1)
        self.assertNotIn("kX", self._stock())

    def test_sync_rejections_have_reason_codes(self):
        big = _kitem("k_big")
        big["content"] = "x" * (knowledge_mod.KNOWLEDGE_ITEM_MAX_BYTES + 10)
        r = self._sync({"ops": [
            _op("op_shape", "d1", "not-a-dict"),
            _op("op_title", "d2", _kitem("k_t", "用户要求：请提取知识点。", source="ai_extract")),
            _op("op_big", "d3", big),
            _op("op_refs", "d4", _kitem("k_r", sourceRefs="bad-shape")),
            {"clientOpId": "op_noid", "clientDraftId": "d5"},
            "not-an-op",
        ]})
        self.assertEqual(r.status_code, 200)
        d = r.json()
        by_op = {x.get("clientOpId"): x for x in d["results"]}
        self.assertEqual(by_op["op_shape"]["status"], "rejected")
        self.assertEqual(by_op["op_shape"]["reasonCode"], "invalid_shape")
        self.assertEqual(by_op["op_title"]["reasonCode"], "not_knowledge_title")
        self.assertEqual(by_op["op_big"]["reasonCode"], "oversize")
        self.assertEqual(by_op["op_refs"]["reasonCode"], "invalid_source_ref")
        self.assertEqual(by_op["op_noid"]["reasonCode"], "invalid_shape")
        self.assertEqual(d["results"][-1]["reasonCode"], "invalid_shape")
        # 全部被拒：库存不变、revision 不递增
        self.assertEqual(self._stock(), {})
        self.assertEqual(d["revision"], 0)
        self.assertEqual(d["upserts"], [])

    def test_sync_tombstoned_rejected_then_restore_atomic(self):
        t0 = _now_ms() - 5000
        storage_mod._write_json(self.kp, {"k1": _kitem("k1", created_at=t0)})
        self.client.delete("/api/knowledge/k1")
        self.assertIn("k1", trash_mod.knowledge_tombstone_read(accounts_mod.resolve_paths("default")))

        # 删前旧副本（createdAt ≤ 删除时刻）→ rejected tombstoned，附 canonicalId
        r = self._sync({"ops": [_op("op_old", "d1", _kitem("k1", created_at=t0))]})
        d = r.json()
        res = d["results"][0]
        self.assertEqual(res["status"], "rejected")
        self.assertEqual(res["reasonCode"], "tombstoned")
        self.assertEqual(res["canonicalId"], "k1")
        self.assertNotIn("k1", self._stock())

        # 显式 restoreIds：同锁先除碑再 upsert（带删前 createdAt 也接受，打新 updatedAt）
        r2 = self._sync({"restoreIds": ["k1"],
                         "ops": [_op("op_restore", "d2", _kitem("k1", created_at=t0))]})
        res2 = r2.json()["results"][0]
        self.assertEqual(res2["status"], "accepted")
        self.assertEqual(res2["canonicalId"], "k1")
        stock = self._stock()
        self.assertIn("k1", stock)
        self.assertGreaterEqual(stock["k1"]["updatedAt"], t0 + 4000)
        self.assertNotIn("k1", trash_mod.knowledge_tombstone_read(accounts_mod.resolve_paths("default")))

    def test_sync_deleted_payload_registers_tombstone_and_purges_residue(self):
        t0 = _now_ms() - 5000
        storage_mod._write_json(self.kp, {"k1": _kitem("k1", created_at=t0)})
        r = self._sync({"deleted": {"k1": _now_ms()},
                        "ops": [_op("op_stale", "d1", _kitem("k1", created_at=t0))]})
        d = r.json()
        self.assertIn("k1", d["tombstones"])
        self.assertIn("k1", d["removedIds"])
        self.assertEqual(d["results"][0]["status"], "rejected")
        self.assertEqual(d["results"][0]["reasonCode"], "tombstoned")
        self.assertEqual(self._stock(), {})
        self.assertGreaterEqual(d["revision"], 1)

    def test_sync_merge_by_normalized_title(self):
        storage_mod._write_json(self.kp, {"k1": _kitem(
            "k1", "梯度下降", source="manual", summary="人工摘要", summarySource="manual",
            formulas=["$F=ma$"], sessionId="s1")})
        r = self._sync({"ops": [_op("op_dup", "draft_dup", _kitem(
            "k2", "梯度下降", source="ai_extract", summary="很长的自动摘要" * 3,
            summarySource="model", formulas=["$F=ma$", "$E=mc^2$"], sessionId="s2",
            sourceRefs=[{"canvasId": "s2", "nodeId": "n2"}], starred=True))]})
        d = r.json()
        res = d["results"][0]
        self.assertEqual(res["status"], "merged")
        self.assertEqual(res["canonicalId"], "k1")
        self.assertEqual(res["mergedFromIds"], ["k2"])
        stock = self._stock()
        self.assertEqual(set(stock), {"k1"})
        keep = stock["k1"]
        # 摘要来源保优：manual 不被 model 覆盖
        self.assertEqual(keep["summary"], "人工摘要")
        self.assertEqual(keep["summarySource"], "manual")
        # 公式并集 + 星标 OR + 来源指针并集
        self.assertIn("$E=mc^2$", keep["formulas"])
        self.assertTrue(keep["starred"])
        refs = {(r0["canvasId"], r0["nodeId"]) for r0 in keep["sourceRefs"]}
        self.assertIn(("s2", "n2"), refs)

    # ---- HTTP 信封错误 ----

    def test_sync_protocol_and_shape_errors(self):
        r = self.client.post("/api/knowledge/sync", json={"protocol": 3, "ops": []})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json().get("code"), "invalid_sync_protocol")
        r = self.client.post("/api/knowledge/sync", json={"protocol": 2, "ops": "x"})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/knowledge/sync", json={"protocol": 2, "deleted": []})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/knowledge/sync", json={"protocol": 2, "restoreIds": "k1"})
        self.assertEqual(r.status_code, 400)

    # ---- sourceRefs 生命周期 + 个人资产 ----

    def test_source_refs_prune_and_personal_asset_keep_vs_orphan_trash(self):
        starred_item = _kitem("k_star", "个人资产卡", source="ai_extract",
                              sourceRefs=[{"canvasId": "s1", "nodeId": "n1"}], starred=True)
        multi_item = _kitem("k_multi", "跨画布卡", source="ai_extract",
                            sourceRefs=[{"canvasId": "s1", "nodeId": "n1"},
                                        {"canvasId": "s2", "nodeId": "n2"}])
        auto_item = _kitem("k_auto", "自动卡", source="ai_extract",
                           sourceRefs=[{"canvasId": "s1", "nodeId": "n1"}])
        storage_mod._write_json(self.kp, {"k_star": starred_item, "k_multi": multi_item, "k_auto": auto_item})
        orphaned = {}
        removed = []

        def _on_orphaned(items):
            orphaned.update(items)
            trash_mod.capture_knowledge_items(accounts_mod.resolve_paths("default"), items)

        affected = knowledge_mod._delete_items_by_session(
            self.kp, "s1", on_removed=removed.extend, on_orphaned=_on_orphaned)
        self.assertEqual(affected, 3)
        stock = self._stock()
        # 个人资产：来源全没仍保留，sourceRefs=[]，sessionId 清空
        self.assertIn("k_star", stock)
        self.assertEqual(stock["k_star"]["sourceRefs"], [])
        self.assertNotIn("sessionId", stock["k_star"])
        # 多来源：只摘掉 s1 的指针
        self.assertEqual(stock["k_multi"]["sourceRefs"], [{"canvasId": "s2", "nodeId": "n2"}])
        # 纯自动未碰：移出库存并回调移入带保留期回收站；整删 id 登记墓碑
        self.assertNotIn("k_auto", stock)
        self.assertEqual(set(orphaned), {"k_auto"})
        self.assertEqual(set(removed), {"k_auto"})
        # 回收站落盘：kind=knowledge 条目可经 restore 写回
        items = trash_mod.list_items(accounts_mod.resolve_paths("default"))
        k_entries = [it for it in items if it.get("kind") == "knowledge"]
        self.assertEqual(len(k_entries), 1)
        trash_mod.restore_item(accounts_mod.resolve_paths("default"), k_entries[0]["key"])
        self.assertIn("k_auto", self._stock())

    def test_patch_delete_knowledge_item_trash_capture_end_to_end(self):
        # 删会话走 session_routes：on_orphaned 捕获自动条目进回收站
        auto_item = _kitem("k_auto", "自动卡", source="ai_extract",
                           sourceRefs=[{"canvasId": "s1", "nodeId": "n1"}])
        storage_mod._write_json(self.kp, {"k_auto": auto_item})
        removed = knowledge_mod._delete_items_by_session(
            self.kp, "s1",
            on_removed=lambda ids: trash_mod.knowledge_tombstone_register(
                accounts_mod.resolve_paths("default"), ids),
            on_orphaned=lambda items: trash_mod.capture_knowledge_items(
                accounts_mod.resolve_paths("default"), items))
        self.assertEqual(removed, 1)
        self.assertNotIn("k_auto", self._stock())
        self.assertIn("k_auto", trash_mod.knowledge_tombstone_read(accounts_mod.resolve_paths("default")))
        items = trash_mod.list_items(accounts_mod.resolve_paths("default"))
        self.assertTrue(any(it.get("kind") == "knowledge" for it in items))

    # ---- 手动合并 ----

    def test_manual_merge_knowledge(self):
        storage_mod._write_json(self.kp, {
            "k1": _kitem("k1", "梯度下降", summary="摘要A", summarySource="manual",
                         sourceRefs=[{"canvasId": "s1", "nodeId": "n1"}], formulas=["$F=ma$"]),
            "k2": _kitem("k2", "梯度下降法", summary="摘要B", summarySource="model",
                         sourceRefs=[{"canvasId": "s2", "nodeId": "n2"}], formulas=["$E=mc^2$"]),
        })
        r = self.client.post("/api/knowledge/merge", json={"targetId": "k1", "sourceIds": ["k2"]})
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        self.assertTrue(d["ok"])
        self.assertEqual(d["canonicalId"], "k1")
        self.assertEqual(d["mergedFromIds"], ["k2"])
        stock = self._stock()
        self.assertEqual(set(stock), {"k1"})
        refs = {(x["canvasId"], x["nodeId"]) for x in stock["k1"]["sourceRefs"]}
        self.assertEqual(refs, {("s1", "n1"), ("s2", "n2")})
        self.assertIn("$E=mc^2$", stock["k1"]["formulas"])
        self.assertEqual(stock["k1"]["summary"], "摘要A")
        # 被并掉的来源登记墓碑（防旧客户端把重复条目复活）
        reg = trash_mod.knowledge_tombstone_read(accounts_mod.resolve_paths("default"))
        self.assertIn("k2", reg)
        self.assertGreaterEqual(d["revision"], 1)

    def test_manual_merge_missing_target_404(self):
        r = self.client.post("/api/knowledge/merge", json={"targetId": "nope", "sourceIds": []})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json().get("code"), "target_not_found")

    # ---- 公式 /sync ----

    def test_formula_sync_contract(self):
        t0 = _now_ms() - 5000
        r = self._fsync({"ops": [
            _op("fop1", "fd1", {"id": "f1", "latex": "$F = ma$", "concept": "牛顿第二定律",
                                 "createdAt": t0}),
            _op("fop2", "fd2", {"id": "f2", "latex": "x", "createdAt": t0}),  # 单字符：非公式
            _op("fop3", "fd3", {"id": "f3", "latex": "$" + "a+" * 3000 + "b$", "createdAt": t0}),
            _op("fop4", "fd4", {"id": "f4", "latex": "$F=ma$", "concept": "重复公式",
                                "meaning": "模型说明", "meaningSource": "model", "createdAt": _now_ms()}),
        ]})
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()
        by_op = {x["clientOpId"]: x for x in d["results"]}
        self.assertEqual(by_op["fop1"]["status"], "accepted")
        self.assertEqual(by_op["fop1"]["canonicalId"], "f1")
        self.assertEqual(by_op["fop2"]["reasonCode"], "not_formula")
        self.assertEqual(by_op["fop3"]["reasonCode"], "oversize")
        # 同公式（忽略空白差异）→ merged 到保留条目
        self.assertEqual(by_op["fop4"]["status"], "merged")
        self.assertEqual(by_op["fop4"]["canonicalId"], "f1")
        self.assertEqual(by_op["fop4"]["mergedFromIds"], ["f4"])
        stock = self._fstock()
        self.assertEqual(set(stock), {"f1"})
        self.assertEqual(stock["f1"]["meaning"], "模型说明")
        self.assertEqual(stock["f1"]["meaningSource"], "model")
        self.assertTrue(d["fullSyncRequired"])
        self.assertIn("formulas", d)
        self.assertEqual(d["revision"], 1)

        # 幂等重放
        r2 = self._fsync({"baseRevision": 1, "ops": [_op("fop1", "fd1", {"id": "f1", "latex": "$F=m a$"})]})
        self.assertEqual(r2.json()["revision"], 1)
        self.assertFalse(r2.json()["fullSyncRequired"])

        # 删除后旧副本被墓碑闸门拒收
        self.client.delete("/api/formulas/f1")
        r3 = self._fsync({"ops": [_op("fop_old", "fd9", {"id": "f1", "latex": "$F=m a$", "createdAt": t0})]})
        self.assertEqual(r3.json()["results"][0]["status"], "rejected")
        self.assertEqual(r3.json()["results"][0]["reasonCode"], "tombstoned")

    # ---- 旧接口兼容 ----

    def test_legacy_post_endpoint_keeps_shape(self):
        r = self.client.post("/api/knowledge", json={"items": {"k1": _kitem("k1")}})
        self.assertEqual(r.status_code, 200)
        d = r.json()
        self.assertTrue(d["ok"])
        self.assertIn("count", d)
        self.assertIn("k1", self._stock())
        r2 = self.client.post("/api/formulas", json={"items": [{"id": "f1", "latex": "$a^2+b^2=c^2$"}]})
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.json()["ok"])
        self.assertIn("f1", self._fstock())

    def test_restore_route_runs_off_loop_thread(self):
        # L5-44：api_trash_restore 整块磁盘活（restore_item）挪工作线程
        class _Spy:
            def __init__(self, real):
                self._real = real
                self.run_thread = None

            def __call__(self, *args, **kwargs):
                self.run_thread = threading.current_thread()
                return self._real(*args, **kwargs)

        spy = _Spy(trash_mod.restore_item)
        orig = trash_mod.restore_item
        trash_mod.restore_item = spy
        try:
            r = self.client.post("/api/trash/no_such_item/restore")
            self.assertEqual(r.status_code, 404)
        finally:
            trash_mod.restore_item = orig
        self.assertIsNotNone(spy.run_thread)
        self.assertIsNot(spy.run_thread, threading.main_thread())

    def test_sync_state_lives_in_kv_meta_split_file(self):
        self._sync({"ops": [_op("op1", "d1", _kitem("k1"))]})
        meta_file = Path(self._td.name) / "users" / "default" / "kv" / "meta" / "ksync.json"
        self.assertTrue(meta_file.exists())
        raw = json.loads(meta_file.read_text(encoding="utf-8"))
        self.assertEqual(raw["knowledge_sync_meta"]["revision"], 1)
        self.assertIn("op1", raw["knowledge_sync_meta"]["ops"])
        # 不落主文件（避免主文件膨胀守卫）
        kv_main = Path(self._td.name) / "users" / "default" / "kv_store.json"
        if kv_main.exists():
            self.assertNotIn("knowledge_sync_meta", json.loads(kv_main.read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
