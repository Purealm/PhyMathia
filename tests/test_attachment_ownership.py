"""步骤 09 / A-9.1（L5-45~47）：附件「共用仓库 + 账号标签」与引用维护。

覆盖：
- ingest 写 meta 补 owners/size/mime/sha256/refs，owners 含当前账号；
- 读取鉴权：files/fulltext/pdf_pages/重摄取 仅 owners 可读，非属主 404；
- 内容去重：同 sha256 复用原 fileId，只补登目标账号 owners；
- refs 服务端权威维护：图保存按素材节点 items[].fileId 建引用、删节点摘引用、
  删画布清引用；回收站恢复后按恢复图重建引用；
- 机器数据管理只读视图（归属数/引用数/占用）与清理候选判定（owners 空 +
  refs 空 + 回收站快照无引用才可删）；
- 旧备份恢复缺 owners 时按目标账号补登、refs 由图重算。
"""

import base64
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
for p in (ROOT, SRC):
    if p not in sys.path:
        sys.path.insert(0, p)

os.environ.setdefault("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
os.environ.setdefault("PHYMATHIA_EMBEDDING", "0")

from fastapi.testclient import TestClient  # noqa: E402

import main as main_mod  # noqa: E402
from server import accounts as accounts_mod  # noqa: E402
from server import backup as backup_mod  # noqa: E402
from server import config as config_mod  # noqa: E402
from server import documents as docs_mod  # noqa: E402
from server import input_routes as input_routes_mod  # noqa: E402


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def _graph_with_source(sid: str, file_ids) -> dict:
    items = [{"id": f"it{i}", "kind": "image", "name": f"素材{i}", "fileId": fid,
              "text": "", "createdAt": 1} for i, fid in enumerate(file_ids)]
    return {
        "customNodes": [
            {"id": "src1", "kind": "source", "items": items},
        ],
        "connections": [],
        "updatedAt": 1700000000000,
    }


class AttachmentOwnershipTest(unittest.TestCase):
    def setUp(self):
        self._orig_data_dir = config_mod.DATA_DIR
        self._td = tempfile.TemporaryDirectory()
        config_mod.DATA_DIR = Path(self._td.name)
        accounts_mod._ENSURED.clear()
        accounts_mod.register_account("alice", "Alice")
        accounts_mod.register_account("bob", "Bob")
        from fastapi.testclient import TestClient
        self.client = TestClient(main_mod.app, base_url="http://127.0.0.1")

    def tearDown(self):
        config_mod.DATA_DIR = self._orig_data_dir
        accounts_mod._ENSURED.clear()
        accounts_mod._ENSURED.add("default") if False else None
        self._td.cleanup()

    def _h(self, account: str = None):
        return {"X-Phymathia-Account-Id": account} if account else {}

    def _ingest(self, account=None, name="笔记.txt", content="牛顿第二定律 F=ma"):
        return self.client.post(
            "/api/input/ingest",
            json={"fileName": name, "contentBase64": _b64(content)},
            headers=self._h(account),
        )

    def _meta(self) -> dict:
        p = docs_mod.uploads_meta_path()
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}

    # ---- meta 字段与 owners ----

    def test_ingest_writes_meta_fields_and_owners(self):
        r = self._ingest("alice")
        self.assertEqual(r.status_code, 200, r.text)
        fid = r.json()["fileId"]
        meta = self._meta()
        entry = meta[fid]
        self.assertEqual(entry["owners"], ["alice"])
        self.assertEqual(entry["mime"], "text/plain")
        self.assertEqual(entry["size"], len("牛顿第二定律 F=ma".encode("utf-8")))
        self.assertTrue(entry["sha256"])
        self.assertEqual(entry["refs"], [])
        self.assertIn("createdAt", entry)
        self.assertTrue((docs_mod.uploads_dir() / f"{fid}.bin").exists())

    def test_non_owner_gets_404_on_all_read_routes(self):
        r = self._ingest("alice")
        fid = r.json()["fileId"]
        # 属主可读
        self.assertEqual(self.client.get(f"/api/input/files/{fid}", headers=self._h("alice")).status_code, 200)
        # 非属主（bob / default）一律 404，与不存在同形
        for acc in ("bob", None):
            self.assertEqual(self.client.get(f"/api/input/files/{fid}", headers=self._h(acc)).status_code, 404)
            self.assertEqual(self.client.get(f"/api/input/pdf_pages",
                                             params={"fileId": fid, "page": 1},
                                             headers=self._h(acc)).status_code, 404)
        # 重摄取（按 fileId）：非属主 404，属主可重跑
        r2 = self.client.post("/api/input/ingest", json={"fileId": fid}, headers=self._h("bob"))
        self.assertEqual(r2.status_code, 404)
        r3 = self.client.post("/api/input/ingest", json={"fileId": fid}, headers=self._h("alice"))
        self.assertEqual(r3.status_code, 200)
        self.assertEqual(r3.json()["fileId"], fid)

    def test_fulltext_route_owner_only(self):
        text = "物理直觉很重要。" * 1200  # > 8000 → 落全文
        r = self._ingest("alice", name="长文.txt", content=text)
        fid = r.json()["fileId"]
        ok = self.client.get(f"/api/input/fulltext/{fid}", headers=self._h("alice"))
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.text, text)
        for acc in ("bob", None):
            self.assertEqual(
                self.client.get(f"/api/input/fulltext/{fid}", headers=self._h(acc)).status_code, 404)

    def test_content_dedupe_reuses_file_id_and_unions_owners(self):
        r1 = self._ingest("alice", content="同一份字节内容")
        fid1 = r1.json()["fileId"]
        r2 = self._ingest("bob", content="同一份字节内容")
        fid2 = r2.json()["fileId"]
        self.assertEqual(fid1, fid2, "同 sha256 内容应复用同一 fileId（共用仓库只存一份）")
        self.assertEqual(self._meta()[fid1]["owners"], ["alice", "bob"])
        bins = list(docs_mod.uploads_dir().glob("*.bin"))
        self.assertEqual(len(bins), 1)
        # 两个账号现在都可读
        for acc in ("alice", "bob"):
            self.assertEqual(self.client.get(f"/api/input/files/{fid1}", headers=self._h(acc)).status_code, 200)

    def test_legacy_meta_without_owners_belongs_to_default(self):
        # 历史条目缺 owners：按 default 账号归属（旧备份/旧数据过渡口径）
        fid = "doc_0123456789ab"
        docs_mod.uploads_dir().mkdir(parents=True, exist_ok=True)
        (docs_mod.uploads_dir() / f"{fid}.bin").write_bytes(b"legacy")
        docs_mod.uploads_meta_path().write_text(json.dumps({
            fid: {"id": fid, "filename": "old.txt", "savedAt": 1}
        }), encoding="utf-8")
        self.assertEqual(self.client.get(f"/api/input/files/{fid}").status_code, 200)  # default
        self.assertEqual(self.client.get(f"/api/input/files/{fid}", headers=self._h("alice")).status_code, 404)

    # ---- refs 维护 ----

    def test_graph_save_delete_maintains_upload_refs(self):
        r = self._ingest("alice")
        fid = r.json()["fileId"]
        r = self._ingest("alice", content="第二份素材")
        fid2 = r.json()["fileId"]
        h = self._h("alice")
        g = _graph_with_source("s1", [fid, fid2])
        resp = self.client.post("/api/kv/graph:s1", json={"value": g}, headers=h)
        self.assertEqual(resp.status_code, 200)
        meta = self._meta()
        refs1 = meta[fid]["refs"]
        self.assertEqual(len(refs1), 1)
        self.assertEqual(refs1[0], {"accountId": "alice", "canvasId": "s1", "nodeId": "src1"})
        self.assertEqual(len(meta[fid2]["refs"]), 1)

        # 删掉第二个素材节点 → 保存新图：fid2 引用摘除、fid 保留
        g2 = {"customNodes": [
            {"id": "src1", "kind": "source", "items": [
                {"id": "it0", "kind": "image", "name": "素材0", "fileId": fid, "text": "", "createdAt": 1}]},
        ], "connections": [], "updatedAt": 1700000001000}
        resp = self.client.post("/api/kv/graph:s1", json={"value": g2}, headers=h)
        self.assertEqual(resp.status_code, 200)
        meta = self._meta()
        self.assertEqual(len(meta[fid]["refs"]), 1)
        self.assertEqual(meta[fid2]["refs"], [])

        # 删除画布（kv graph 删除）→ 引用清空
        resp = self.client.delete("/api/kv/graph:s1", headers=h)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self._meta()[fid]["refs"], [])

    def test_delete_session_clears_upload_refs_and_restore_rebuilds(self):
        r = self._ingest("alice")
        fid = r.json()["fileId"]
        h = self._h("alice")
        # 建画布 + 存含素材节点的图
        self.assertEqual(self.client.post("/api/sessions", json={
            "s1": {"id": "s1", "title": "素材画布", "createdAt": 1, "updatedAt": 1}}, headers=h).status_code, 200)
        g = _graph_with_source("s1", [fid])
        self.assertEqual(self.client.post("/api/kv/graph:s1", json={"value": g}, headers=h).status_code, 200)
        self.assertEqual(len(self._meta()[fid]["refs"]), 1)

        resp = self.client.delete("/api/sessions/s1", headers=h)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self._meta()[fid]["refs"], [])

        # 回收站恢复该画布 → 按恢复后的图状态重建引用
        trash_items = self.client.get("/api/trash", headers=h).json()["items"]
        s1_item = next(it for it in trash_items if it.get("id") == "s1")
        key = s1_item.get("key") or s1_item.get("id")
        rr = self.client.post(f"/api/trash/{key}/restore", headers=h)
        self.assertEqual(rr.status_code, 200, rr.text)
        refs = self._meta()[fid]["refs"]
        self.assertEqual(len(refs), 1)
        self.assertEqual(refs[0]["canvasId"], "s1")

    # ---- 机器数据管理 + 清理候选 ----

    def test_data_management_view_and_prune_rules(self):
        r = self._ingest("alice")
        fid = r.json()["fileId"]
        h_alice = self._h("alice")
        # 存图挂上引用
        self.assertEqual(self.client.post("/api/kv/graph:s1",
                                          json={"value": _graph_with_source("s1", [fid])},
                                          headers=h_alice).status_code, 200)
        dm = self.client.get("/api/data-management/uploads").json()
        item = next(it for it in dm["items"] if it["id"] == fid)
        self.assertEqual(item["owners"], ["alice"])
        self.assertEqual(item["ownerCount"], 1)
        self.assertEqual(item["refCount"], 1)
        self.assertFalse(item["prunable"])
        self.assertGreater(dm["totalBytes"], 0)
        # 有 owner/ref：prune 不删
        rp = self.client.post("/api/data-management/uploads/prune", json={"fileIds": [fid]}, headers=h_alice)
        self.assertEqual(rp.status_code, 200)
        self.assertEqual(rp.json()["removed"], 0)
        self.assertTrue((docs_mod.uploads_dir() / f"{fid}.bin").exists())

        # 清掉图（删画布引用）并把 owners 置空 → 满足回收条件才可删
        self.assertEqual(self.client.delete("/api/kv/graph:s1", headers=h_alice).status_code, 200)
        meta = self._meta()
        meta[fid]["owners"] = []
        docs_mod.uploads_meta_path().write_text(json.dumps(meta), encoding="utf-8")
        dm2 = self.client.get("/api/data-management/uploads").json()
        item2 = next(it for it in dm2["items"] if it["id"] == fid)
        self.assertTrue(item2["prunable"])
        self.assertEqual(item2["ownerCount"], 0)
        rp2 = self.client.post("/api/data-management/uploads/prune", json={"fileIds": [fid]}, headers=h_alice)
        self.assertEqual(rp2.json()["removed"], 1)
        self.assertFalse((docs_mod.uploads_dir() / f"{fid}.bin").exists())
        self.assertNotIn(fid, self._meta())

    # ---- 备份恢复：缺 owners 补登 + refs 由图重算 ----

    def test_backup_restore_adds_owner_and_recomputes_refs(self):
        fid = "doc_0123456789ab"
        docs_mod.uploads_dir().mkdir(parents=True, exist_ok=True)
        graph = _graph_with_source("s1", [fid])
        backup_payload = {
            "version": 4, "scope": "account",
            "sessions": {"s1": {"id": "s1", "title": "旧画布", "createdAt": 1, "updatedAt": 1}},
            "messages": {}, "knowledge": {}, "formulas": {},
            "kv": {"graph:s1": graph},
            "profiles": {}, "skills": {}, "skillsState": {}, "models": {}, "trash": {}, "usage": [],
            # 旧备份：owners 缺失、refs 为空（应由恢复目标账号补登、按图重算）
            "uploads": {"meta": {fid: {"id": fid, "filename": "旧图.png", "savedAt": 1}},
                        "files": {fid: base64.b64encode(b"img-bytes").decode("ascii")},
                        "fulltext": {}, "skipped": 0, "bytes": 0},
        }
        res = backup_mod._restore_backup(backup_payload, replace=False, account="bob")
        self.assertEqual(res["uploads"], 1)
        meta = self._meta()
        self.assertIn(fid, meta)
        self.assertIn("bob", meta[fid]["owners"])
        refs = meta[fid]["refs"]
        self.assertTrue(any(r.get("canvasId") == "s1" and r.get("accountId") == "bob" for r in refs),
                        f"恢复后应按图重算 refs: {refs}")


if __name__ == "__main__":
    unittest.main()
