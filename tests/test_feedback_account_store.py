"""步骤 09 / 9C（D5-7 甲 / A-11 / L5-48）：Φ 反馈按账号归户、legacy 迁移与 Q4 摘除。

覆盖：
- POST /api/harness/graph/feedback 落 data/users/<account>/harness_feedback.json，
  条目带 account_id；不同账号互不相见；路由薄壳（不再写全局 data/harness_feedback.json）；
- 迁移器：session_id → 画布属主账号；device_id → 唯一绑定账号；认不出/冲突留只读
  legacy 文件；归户并入目标账号既有反馈（不覆盖）；旧全局文件移除＋标记幂等；
  坏 legacy 文件原样移留存；
- harness.feedback_store 属主：损坏抢救/非 list 备份/溢出归档/原子替换仍生效（test_harness_events 已覆盖）；
- Q4 白名单不再含 server.config.DATA_DIR（由 test_backend_layering 守）。
"""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
for p in (ROOT, SRC):
    if p not in sys.path:
        sys.path.insert(0, p)

os.environ.setdefault("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from harness import api as api_mod  # noqa: E402
from harness import feedback_store  # noqa: E402
from harness.api import router  # noqa: E402
from server import accounts as accounts_mod  # noqa: E402
from server import config as config_mod  # noqa: E402
from server import feedback_migration  # noqa: E402
from server import storage as storage_mod  # noqa: E402


class FeedbackAccountStoreTest(unittest.TestCase):
    def setUp(self):
        self._orig = config_mod.DATA_DIR
        self._td = tempfile.TemporaryDirectory()
        self.data = Path(self._td.name)
        config_mod.DATA_DIR = self.data
        accounts_mod._ENSURED.clear()
        accounts_mod._REGISTRY_CACHE["key"] = None
        accounts_mod._REGISTRY_CACHE["entries"] = {}
        accounts_mod.register_account("alice", "Alice")
        accounts_mod.register_account("bob", "Bob")
        app = FastAPI()
        app.include_router(router, prefix="/api/harness")
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        config_mod.DATA_DIR = self._orig
        accounts_mod._ENSURED.clear()
        accounts_mod._REGISTRY_CACHE["key"] = None
        accounts_mod._REGISTRY_CACHE["entries"] = {}
        self._td.cleanup()

    def _fb_path(self, account):
        return accounts_mod.resolve_paths(account).root / "harness_feedback.json"

    def _post(self, account, body):
        return self.client.post("/api/harness/graph/feedback", json=body,
                                headers={"X-Phymathia-Account-Id": account})

    def test_feedback_stored_per_account_with_account_id(self):
        r = self._post("alice", {"kind": "bad", "note": "alice 的反馈", "phi_session_id": "../evil"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["count"], 1)
        items = json.loads(self._fb_path("alice").read_text(encoding="utf-8"))
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["account_id"], "alice")
        self.assertEqual(items[0]["note"], "alice 的反馈")
        # 默认账号与 bob 的反馈文件不受影响；全局旧位置不再被写
        self.assertFalse(self._fb_path("default").exists())
        self.assertFalse(self._fb_path("bob").exists())
        self.assertFalse((self.data / "harness_feedback.json").exists())
        # bob 再发一条 → 落 bob 自己的文件，互不串
        r2 = self._post("bob", {"kind": "good", "note": "bob 的反馈"})
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(len(feedback_store.read_feedback("bob")), 1)
        self.assertEqual(len(feedback_store.read_feedback("alice")), 1)
        self.assertEqual(feedback_store.read_feedback("alice")[0]["note"], "alice 的反馈")

    def test_feedback_rejects_non_dict_and_bad_json(self):
        r = self.client.post("/api/harness/graph/feedback", json=["x"],
                             headers={"X-Phymathia-Account-Id": "alice"})
        self.assertEqual(r.status_code, 400)
        r2 = self.client.post("/api/harness/graph/feedback", content=b"{bad",
                              headers={"Content-Type": "application/json",
                                       "X-Phymathia-Account-Id": "alice"})
        self.assertEqual(r2.status_code, 400)

    # ---- legacy 归户迁移 ----

    def _seed_legacy(self, entries):
        (self.data / "harness_feedback.json").write_text(
            json.dumps(entries, ensure_ascii=False), encoding="utf-8")

    def _seed_sessions(self, account, sid):
        p = accounts_mod.resolve_paths(account).sessions_path
        storage_mod._write_json(p, {sid: {"id": sid, "title": "某画布", "updatedAt": 1}})

    def test_migration_by_session_then_device_and_legacy_leftovers(self):
        self._seed_sessions("alice", "sess_alice_1")
        accounts_mod.add_account_devices("bob", ["dev_bob_1"])
        self._seed_legacy([
            {"ts": 1.0, "kind": "bad", "note": "画布属主可判", "session_id": "sess_alice_1"},
            {"ts": 2.0, "kind": "good", "note": "设备唯一", "session_id": "sess_unknown", "device_id": "dev_bob_1"},
            {"ts": 3.0, "kind": "bad", "note": "认不出", "session_id": "sess_ghost", "device_id": "dev_ghost"},
        ])
        # 目标账号已有既有反馈：迁移应追加合并、不覆盖
        storage_mod._write_json(self._fb_path("alice"), [{"ts": 0.5, "kind": "good", "note": "既有"}])
        stats = feedback_migration.migrate_legacy_feedback()
        self.assertEqual(stats["migrated"], 2)
        self.assertEqual(stats["legacy"], 1)
        self.assertEqual(stats["accounts"].get("alice"), 1)
        self.assertEqual(stats["accounts"].get("bob"), 1)
        alice = json.loads(self._fb_path("alice").read_text(encoding="utf-8"))
        self.assertEqual([it["note"] for it in alice], ["既有", "画布属主可判"])
        self.assertEqual(alice[-1]["account_id"], "alice")
        bob = json.loads(self._fb_path("bob").read_text(encoding="utf-8"))
        self.assertEqual([it["note"] for it in bob], ["设备唯一"])
        self.assertEqual(bob[0]["account_id"], "bob")
        # 认不出条目原样留只读 legacy 文件（字段不改）
        legacy = json.loads(feedback_migration.legacy_file().read_text(encoding="utf-8"))
        self.assertEqual(len(legacy), 1)
        self.assertEqual(legacy[0]["note"], "认不出")
        self.assertNotIn("account_id", legacy[0])
        # 旧全局文件已移除、标记已写；幂等重跑跳过且不再动 legacy
        self.assertFalse((self.data / "harness_feedback.json").exists())
        self.assertTrue(feedback_migration.marker_file().exists())
        legacy_raw = feedback_migration.legacy_file().read_bytes()
        stats2 = feedback_migration.migrate_legacy_feedback()
        self.assertTrue(stats2["skipped"])
        self.assertEqual(feedback_migration.legacy_file().read_bytes(), legacy_raw)
        self.assertEqual(len(feedback_store.read_feedback("alice")), 2)

    def test_migration_conflict_stays_legacy(self):
        # 同一 session_id 命中多个账号 = 跨账号冲突：不硬塞，留 legacy
        self._seed_sessions("alice", "sess_shared")
        self._seed_sessions("bob", "sess_shared")
        self._seed_legacy([{"ts": 1.0, "kind": "bad", "note": "冲突", "session_id": "sess_shared"}])
        stats = feedback_migration.migrate_legacy_feedback()
        self.assertEqual(stats["migrated"], 0)
        self.assertEqual(stats["legacy"], 1)
        self.assertFalse(self._fb_path("alice").exists())
        self.assertFalse(self._fb_path("bob").exists())
        legacy = json.loads(feedback_migration.legacy_file().read_text(encoding="utf-8"))
        self.assertEqual(legacy[0]["note"], "冲突")

    def test_migration_missing_global_is_noop_and_corrupt_moves_to_legacy(self):
        stats = feedback_migration.migrate_legacy_feedback()
        self.assertEqual(stats["migrated"], 0)
        self.assertEqual(stats["legacy"], 0)
        self.assertFalse(feedback_migration.marker_file().exists())
        # 坏文件：不归户、原样移到 legacy 归档并写标记（不丢）
        (self.data / "harness_feedback.json").write_bytes(b'[{"broken": ')
        stats2 = feedback_migration.migrate_legacy_feedback()
        self.assertEqual(stats2["migrated"], 0)
        self.assertTrue(feedback_migration.legacy_file().exists())
        self.assertEqual(feedback_migration.legacy_file().read_bytes(), b'[{"broken": ')
        self.assertFalse((self.data / "harness_feedback.json").exists())
        self.assertTrue(feedback_migration.marker_file().exists())
        self.assertEqual(feedback_migration.migrate_legacy_feedback()["skipped"], True)


class FeedbackStoreOwnerTest(unittest.TestCase):
    def setUp(self):
        self._orig = config_mod.DATA_DIR
        self._td = tempfile.TemporaryDirectory()
        config_mod.DATA_DIR = Path(self._td.name)
        accounts_mod._ENSURED.clear()

    def tearDown(self):
        config_mod.DATA_DIR = self._orig
        accounts_mod._ENSURED.clear()
        self._td.cleanup()

    def test_feedback_store_paths_under_account_root(self):
        root = accounts_mod.resolve_paths("alice").root
        self.assertEqual(feedback_store.feedback_path("alice"), root / "harness_feedback.json")
        self.assertEqual(feedback_store.archive_path("alice"), root / "harness_feedback.archive.jsonl")

    def test_record_feedback_overflow_and_non_list_backup(self):
        path = feedback_store.feedback_path("default")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"not": "a list"}), encoding="utf-8")
        res = feedback_store.record_feedback("default", {"kind": "bad", "note": "新"}, max_items=1)
        self.assertEqual(res["count"], 1)
        items = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(items[0]["note"], "新")
        self.assertEqual(len(list(path.parent.glob("harness_feedback.nonlist-*.json"))), 1)
        res2 = feedback_store.record_feedback("default", {"kind": "good", "note": "第二条"}, max_items=1)
        self.assertEqual(res2["count"], 1)
        self.assertEqual(res2["archived"], 1)
        lines = feedback_store.archive_path("default").read_text(encoding="utf-8").splitlines()
        self.assertEqual(json.loads(lines[0])["note"], "新")


if __name__ == "__main__":
    unittest.main()
