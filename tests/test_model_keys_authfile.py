"""密钥分家（2026-10-12）：条目 apiKey 与组密钥只落 auth.json（0600），
models.json 只存无害配置。对外 GET/POST /api/models/config 契约不变——GET 按
条目 id 回填、POST 拆开落两份，前端与发送链零改动。启动迁移幂等：旧档（密钥
内联）搬一次家；GET 全程只读零副作用（T187 口径）。
Run: python3 -m pytest tests/test_model_keys_authfile.py -q
"""

import json
import os
import pathlib
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

from test_models_config import BLOB
from route_test_base import RouteTestBase

from server import models_routes as mr


def _user_dir(base) -> pathlib.Path:
    return pathlib.Path(base) / "users" / "default"


class ModelKeysAuthfileTest(RouteTestBase):
    def test_post_splits_keys_out_of_models_json(self):
        self.assertEqual(self.client.post("/api/models/config", json=BLOB).status_code, 200)
        models_blob = json.loads((_user_dir(self._td.name) / "models.json").read_text(encoding="utf-8"))
        self.assertNotIn("apiKey", models_blob["userModels"][0])  # 条目密钥不落 models.json
        self.assertEqual(models_blob["modelGroupKeys"], {})  # 组密钥同理
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"], {"model_abc123456789": "sk-test-key"})
        self.assertEqual(auth["groupKeys"], {"deepseek": "sk-group-key"})

    @unittest.skipIf(os.name == "nt", "POSIX 权限位")
    def test_authfile_restricted_to_owner(self):
        self.client.post("/api/models/config", json=BLOB)
        mode = (_user_dir(self._td.name) / "auth.json").stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)

    def test_get_returns_merged_contract(self):
        # 配置接口 v2（去明文）：GET 返回脱敏状态（hasKey/keySource/keyHint/groupKeyStatus），不回明文
        self.client.post("/api/models/config", json=BLOB)
        data = self.client.get("/api/models/config").json()
        self.assertNotIn("apiKey", data["userModels"][0])
        self.assertTrue(data["userModels"][0]["hasKey"])
        self.assertEqual(data["userModels"][0]["keySource"], "model")
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertTrue(data["groupKeyStatus"]["deepseek"]["hasKey"])
        self.assertEqual(data["activeModels"]["agent_model"], "model_abc123456789")

    def test_get_has_no_side_effect_on_files(self):
        self.client.post("/api/models/config", json=BLOB)
        before = [(p.name, p.read_bytes()) for p in sorted(_user_dir(self._td.name).glob("*.json"))]
        self.client.get("/api/models/config")
        after = [(p.name, p.read_bytes()) for p in sorted(_user_dir(self._td.name).glob("*.json"))]
        self.assertEqual(before, after)

    def test_clearing_key_updates_authfile(self):
        self.client.post("/api/models/config", json=BLOB)
        # 2026-10-24 起「缺钥」不再等于「删钥」：整包上传里条目没带 apiKey 只是
        # 这个客户端不知道这把钥，服务端必须保留（旧契约的整份重写是密钥丢失源）
        cleared = {**BLOB, "userModels": [{**BLOB["userModels"][0], "apiKey": ""}],
                   "modelGroupKeys": {}}
        resp = self.client.post("/api/models/config", json=cleared)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"], {"model_abc123456789": "sk-test-key"})
        self.assertEqual(auth["groupKeys"], {"deepseek": "sk-group-key"})
        # 回包只带脱敏状态，不带明文 modelKeys/groupKeys
        self.assertNotIn("modelKeys", resp.json())
        self.assertNotIn("groupKeys", resp.json())
        self.assertTrue(resp.json()["modelKeyStatus"]["model_abc123456789"]["hasKey"])
        self.assertTrue(resp.json()["groupKeyStatus"]["deepseek"]["hasKey"])

    def test_clear_keys_is_the_only_delete_path(self):
        self.client.post("/api/models/config", json=BLOB)
        # 显式清空口：条目 id 与组 provider 均通过 clearKeys 删除（空串不删组密钥）
        cleared = {**BLOB, "userModels": [{**BLOB["userModels"][0], "apiKey": ""}],
                   "modelGroupKeys": {}, "clearKeys": ["model_abc123456789", "deepseek"]}
        self.client.post("/api/models/config", json=cleared)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth, {"modelKeys": {}, "groupKeys": {}})
        data = self.client.get("/api/models/config").json()
        self.assertFalse(data["userModels"][0].get("hasKey"))
        self.assertEqual(data["groupKeyStatus"], {})

    def test_removed_entry_keeps_key_unless_explicitly_cleared(self):
        self.client.post("/api/models/config", json=BLOB)
        # 2026-11-20：条目从 payload 消失只当「旧快照」，不再按孤儿清钥——这正是
        # 上次并发丢钥修复留下的残留窗口，别把「删模型顺手清钥」写回来
        self.client.post("/api/models/config", json={"userModels": [], "modelGroupKeys": {},
                                                    "activeModels": {}})
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth, {"modelKeys": {"model_abc123456789": "sk-test-key"},
                                "groupKeys": {"deepseek": "sk-group-key"}})
        # 真要连钥一起删，必须显式点名（clearKeys 同时包含条目 id 与组 provider）
        self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": {},
            "clearKeys": ["model_abc123456789", "deepseek"]})
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth, {"modelKeys": {}, "groupKeys": {}})

    def test_partial_payload_keeps_other_entries_keys(self):
        two = {**BLOB, "userModels": [
            {**BLOB["userModels"][0]},
            {"id": "model_second", "provider": "deepseek", "model": "deepseek-reasoner",
             "apiKey": "sk-second", "baseUrl": ""},
        ]}
        self.client.post("/api/models/config", json=two)
        # 旧标签页/导入替换：只认识第二条、且手里没有钥 → 两条的钥都得留。
        # 2026-11-20 起第一条的 id 从 payload 消失也不再触发孤儿清钥（残留竞态源）
        stale = {**two, "userModels": [{"id": "model_second", "provider": "deepseek",
                                        "model": "deepseek-reasoner", "apiKey": ""}]}
        self.client.post("/api/models/config", json=stale)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"], {"model_abc123456789": "sk-test-key",
                                              "model_second": "sk-second"})

    def test_stale_snapshot_after_new_model_keeps_new_model_key(self):
        """2026-11-20 并发丢钥主回归：含新模型 M 的标签页先保存，创建 M 之前的
        旧快照后保存——M 的钥既不能被当孤儿清掉，也要随回包补回前端本地镜像。"""
        fresh_model = {"id": "model_fresh", "provider": "deepseek",
                       "model": "deepseek-chat", "apiKey": "sk-fresh-key", "baseUrl": ""}
        fresh = {**BLOB, "userModels": [BLOB["userModels"][0], fresh_model]}
        self.assertEqual(self.client.post("/api/models/config", json=fresh).status_code, 200)
        stale = {**BLOB}  # 另一标签页的旧快照：列表里没有 model_fresh，也没有它的钥
        resp = self.client.post("/api/models/config", json=stale)
        self.assertEqual(resp.status_code, 200)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"].get("model_fresh"), "sk-fresh-key")
        self.assertEqual(auth["groupKeys"], {"deepseek": "sk-group-key"})
        # 回包只带脱敏状态（不含明文），且保留 model_fresh 的状态
        self.assertTrue(resp.json()["modelKeyStatus"].get("model_fresh", {}).get("hasKey"))
        # GET 返回脱敏状态，不回明文
        data = self.client.get("/api/models/config").json()
        for m in data["userModels"]:
            self.assertNotIn("apiKey", m)
            self.assertEqual(m.get("hasKey"), bool(auth["modelKeys"].get(str(m.get("id"))) or auth["groupKeys"].get(str(m.get("provider")))))
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertTrue(data["groupKeyStatus"]["deepseek"]["hasKey"])
        disk = json.loads((_user_dir(self._td.name) / "models.json").read_text(encoding="utf-8"))
        self.assertNotIn("apiKey", json.dumps(disk))  # 约束：绝不把钥写回 models.json

    def test_concurrent_posts_do_not_lose_each_others_new_keys(self):
        """两标签页真并发：后保存者不得抹掉先保存者刚填的钥。

        先保存者被闸门挡在写 auth.json 处；此时后保存者若能在锁外读到 auth.json，
        就会拿旧快照算出合并结果，最终丢钥。RLock 修好后它连读都进不来。"""
        entered = threading.Event()
        release = threading.Event()
        reads = []
        orig_write = mr._write_models_auth
        orig_read = mr._read_models_auth

        def slow_write(account, model_keys, group_keys):
            entered.set()
            if not release.wait(timeout=5):
                raise AssertionError("写 auth.json 的闸门超时")
            return orig_write(account, model_keys, group_keys)

        def counted_read(account):
            reads.append(account)
            return orig_read(account)

        blob_a = {"userModels": [{"id": "m_a", "provider": "deepseek", "model": "m-a",
                                  "apiKey": "sk-A"}], "modelGroupKeys": {}, "activeModels": {}}
        blob_b = {"userModels": [{"id": "m_b", "provider": "deepseek", "model": "m-b",
                                  "apiKey": "sk-B"}], "modelGroupKeys": {}, "activeModels": {}}
        mr._write_models_auth = slow_write
        mr._read_models_auth = counted_read
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                fa = pool.submit(self.client.post, "/api/models/config", json=blob_a)
                self.assertTrue(entered.wait(timeout=5), "先保存者没进到写 auth.json 段")
                fb = pool.submit(self.client.post, "/api/models/config", json=blob_b)
                time.sleep(0.08)  # 给第二请求走到锁前的机会；持锁时它连 auth 都读不到
                self.assertEqual(len(reads), 1, "并发请求在锁外读到了 auth.json")
                release.set()
                ra, rb = fa.result(timeout=10), fb.result(timeout=10)
            self.assertEqual(ra.status_code, 200)
            self.assertEqual(rb.status_code, 200)
            auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
            self.assertEqual(auth["modelKeys"], {"m_a": "sk-A", "m_b": "sk-B"})
            data = self.client.get("/api/models/config").json()
            for m in data["userModels"]:
                self.assertNotIn("apiKey", m)
                self.assertEqual(m.get("hasKey"), bool(auth["modelKeys"].get(str(m.get("id")))))
        finally:
            release.set()
            mr._write_models_auth = orig_write
            mr._read_models_auth = orig_read

    def test_clear_keys_rejects_non_list(self):
        bad = {**BLOB, "clearKeys": "model_abc123456789"}
        self.assertEqual(self.client.post("/api/models/config", json=bad).status_code, 400)

    def test_entry_without_id_gets_generated_id(self):
        no_id = {"userModels": [{"provider": "deepseek", "model": "deepseek-chat", "apiKey": "sk-x"}],
                 "modelGroupKeys": {}, "activeModels": {}}
        self.client.post("/api/models/config", json=no_id)
        entry = self.client.get("/api/models/config").json()["userModels"][0]
        self.assertTrue(entry.get("id"))  # 现场补 id，密钥才有地方挂
        self.assertNotIn("apiKey", entry)
        self.assertTrue(entry["hasKey"])
        self.assertEqual(entry["keyHint"], "已配置")
        disk = json.loads((_user_dir(self._td.name) / "models.json").read_text(encoding="utf-8"))
        self.assertNotIn("apiKey", disk["userModels"][0])

    def test_startup_migration_moves_legacy_inline_keys(self):
        legacy = {**BLOB, "updatedAt": 12345.0}
        d = _user_dir(self._td.name)
        d.mkdir(parents=True, exist_ok=True)
        (d / "models.json").write_text(json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        self.assertTrue(mr.migrate_split_model_keys(account="default"))
        disk = json.loads((d / "models.json").read_text(encoding="utf-8"))
        self.assertNotIn("apiKey", disk["userModels"][0])
        self.assertEqual(disk["modelGroupKeys"], {})
        self.assertEqual(disk["updatedAt"], 12345.0)  # 其余字段原样保留
        auth = json.loads((d / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"], {"model_abc123456789": "sk-test-key"})
        self.assertEqual(auth["groupKeys"], {"deepseek": "sk-group-key"})
        # 迁移后 GET 返回脱敏状态（不回明文）
        data = self.client.get("/api/models/config").json()
        self.assertNotIn("apiKey", data["userModels"][0])
        self.assertTrue(data["userModels"][0]["hasKey"])

    def test_startup_migration_idempotent(self):
        d = _user_dir(self._td.name)
        d.mkdir(parents=True, exist_ok=True)
        (d / "models.json").write_text(json.dumps(BLOB, ensure_ascii=False), encoding="utf-8")
        self.assertTrue(mr.migrate_split_model_keys(account="default"))
        self.assertFalse(mr.migrate_split_model_keys(account="default"))  # 第二次零改动


class ModelAuthPermissionsTest(unittest.TestCase):
    """D-L6-10：Windows 固定盘 icacls / 可移动盘告警 / 不支持 ACL 告警 / POSIX chmod 分支。"""

    def test_windows_fixed_drive_runs_icacls(self):
        from unittest import mock
        from server import model_auth as ma

        fake_proc = mock.Mock(returncode=0, stdout="", stderr="")
        with mock.patch.object(ma.os, "name", "nt"), \
             mock.patch.dict(ma.os.environ, {"USERNAME": "alice", "USERDOMAIN": "PC"}, clear=False), \
             mock.patch.object(ma, "_windows_drive_type", return_value=3), \
             mock.patch.object(ma.subprocess, "run", return_value=fake_proc) as mock_run:
            res = ma.tighten_authfile_permissions("C:\\data\\auth.json")
        self.assertTrue(res["ok"])
        self.assertEqual(res["action"], "icacls")
        cmd = mock_run.call_args[0][0]
        self.assertEqual(cmd[0], "icacls")
        self.assertIn("/inheritance:r", cmd)
        self.assertIn("PC\\alice:(R,W)", cmd)

    def test_windows_removable_drive_warns_without_raising(self):
        from unittest import mock
        from server import model_auth as ma

        with mock.patch.object(ma.os, "name", "nt"), \
             mock.patch.object(ma, "_windows_drive_type", return_value=2), \
             mock.patch.object(ma.subprocess, "run") as mock_run, \
             self.assertLogs("server.model_auth", level="WARNING"):
            res = ma.tighten_authfile_permissions("E:\\data\\auth.json")
        self.assertFalse(res["ok"])
        self.assertEqual(res["action"], "warn_only")
        self.assertEqual(res["reason"], "non_fixed_drive")
        mock_run.assert_not_called()

    def test_windows_icacls_failure_warns_without_blocking(self):
        from unittest import mock
        from server import model_auth as ma

        fail_proc = mock.Mock(returncode=1332, stdout="", stderr="ACL not supported")
        with mock.patch.object(ma.os, "name", "nt"), \
             mock.patch.dict(ma.os.environ, {"USERNAME": "alice", "USERDOMAIN": ""}, clear=False), \
             mock.patch.object(ma, "_windows_drive_type", return_value=3), \
             mock.patch.object(ma.subprocess, "run", return_value=fail_proc), \
             self.assertLogs("server.model_auth", level="WARNING"):
            res = ma.tighten_authfile_permissions("D:\\data\\auth.json")
        self.assertFalse(res["ok"])
        self.assertEqual(res["action"], "warn_only")
        self.assertEqual(res["reason"], "icacls_failed")

    def test_posix_chmod_0600(self):
        from unittest import mock
        from server import model_auth as ma

        with mock.patch.object(ma.os, "name", "posix"), \
             mock.patch.object(ma.os, "chmod") as mock_chmod:
            res = ma.tighten_authfile_permissions("/tmp/auth.json")
        self.assertTrue(res["ok"])
        self.assertEqual(res["action"], "chmod")
        mock_chmod.assert_called_once_with("/tmp/auth.json", 0o600)
