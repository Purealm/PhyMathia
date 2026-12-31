"""备份覆盖补齐回归（586，2026-11-25）＋步骤 06 D5-6 备份范围收口（2026-12-31）。

钉住三件事：
- 导出确实带上五类内容，且模型配置里的 apiKey 绝不进备份；备份永不含
  auth.json / migration_legacy/；
- 恢复按「补集只增不删」：素材/用量/回收站不删本机现有内容，技能随 replace
  整包替换；共享模型默认不覆盖，只有恢复预览显式勾选条目（restoreModels）才
  按条目合并进共享配置；
- 范围分「当前学习档案（默认 account）」与「本机全部档案（machine）」：
  account 不带全机用量/别人的附件；machine 带全账号、全量用量、去重附件仓库。
  历史 v3 旧混合包走兼容预览/恢复（模型默认不盖、附件给目标账号补 owners、用量
  按签名去重不改归属）。
"""

import base64
import json
import unittest
from pathlib import Path

from route_test_base import RouteTestBase

from server import accounts as accounts_mod
from server import backup as backup_mod
from server import config as config_mod
from server import storage as storage_mod


def _read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _register(account: str) -> None:
    accounts_mod._ENSURED.clear()
    accounts_mod._REGISTRY_CACHE["key"] = None
    accounts_mod._REGISTRY_CACHE["entries"] = {}
    accounts_mod.register_account(account)
    accounts_mod.ensure_account(account)


class BackupCoverageTest(RouteTestBase):
    def setUp(self):
        super().setUp()
        self.data = Path(self._td.name)
        self.root = self.data / "users" / "default"
        self.upload_dir = self.data / "uploads"
        self.upload_dir.mkdir(parents=True, exist_ok=True)

    def _write_text(self, path, text):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def _seed_everything(self):
        self._write_text(self.root / "skills" / "my-skill.md", "---\nname: my-skill\n---\n正文")
        self._write_text(self.root / "skills" / "dir-skill" / "phymathia.md", "# 目录型")
        self._write_text(self.root / "skills_state.json",
                         json.dumps({"router": False, "disabled": ["a"], "scope": {"a": ["viz"]}}))
        # 共享模型配置（步骤 06 起本机共享根）
        self._write_text(self.data / "models.json", json.dumps({
            "userModels": [{"id": "m1", "provider": "p", "model": "x", "apiKey": "SECRET"}],
            "modelGroupKeys": {},
            "activeModels": {"chat": "m1"},
            "disabledProviders": {},
            "updatedAt": 10,
            "revision": 1,
        }))
        self._write_text(self.root / "trash" / "sess_x" / "meta.json", json.dumps({"id": "sess_x"}))
        self._write_text(self.data / "uploads.json", json.dumps({
            "doc_aaaaaaaaaaaa": {"id": "doc_aaaaaaaaaaaa", "filename": "笔记.txt", "savedAt": 5},
        }))
        (self.upload_dir / "doc_aaaaaaaaaaaa.bin").write_bytes(b"hello")
        self._write_text(self.upload_dir / "doc_aaaaaaaaaaaa.txt", "完整全文")
        usage_dir = Path(config_mod.DATA_DIR) / 'usage'
        usage_dir.mkdir(parents=True, exist_ok=True)
        self._write_text(usage_dir / "2026-01-01.jsonl",
                         json.dumps({"ts": "2026-01-01T10:00:00", "kind": "chat",
                                     "accountId": "default",
                                     "provider": "p", "model": "x", "prompt_tokens": 1,
                                     "completion_tokens": 2}) + "\n")

    # ---------- 导出 ----------

    def test_export_includes_new_sections(self):
        self._seed_everything()
        payload = backup_mod._build_backup_payload()
        self.assertEqual(payload["version"], 4)
        self.assertEqual(payload["scope"], "account")
        self.assertIn("my-skill.md", payload["skills"])
        self.assertIn("dir-skill/phymathia.md", payload["skills"])
        self.assertFalse(payload["skillsState"]["router"])
        self.assertEqual(payload["trash"]["sess_x/meta.json"], '{"id": "sess_x"}')
        self.assertEqual(payload["uploads"]["meta"]["doc_aaaaaaaaaaaa"]["filename"], "笔记.txt")
        self.assertEqual(base64.b64decode(payload["uploads"]["files"]["doc_aaaaaaaaaaaa"]), b"hello")
        self.assertEqual(payload["uploads"]["fulltext"]["doc_aaaaaaaaaaaa"], "完整全文")
        self.assertEqual(payload["usage"][0]["kind"], "chat")
        self.assertEqual(payload["models"]["activeModels"], {"chat": "m1"})

    def test_export_never_carries_api_keys(self):
        self._seed_everything()
        payload = backup_mod._build_backup_payload()
        self.assertNotIn("apiKey", payload["models"]["userModels"][0])
        self.assertNotIn("SECRET", json.dumps(payload["models"], ensure_ascii=False))

    def test_export_never_includes_auth_or_migration_legacy(self):
        self._seed_everything()
        self._write_text(self.root / "auth.json", json.dumps({"modelKeys": {"m1": "sk-secret-auth-9999"}, "groupKeys": {}}))
        self._write_text(self.root / "migration_legacy" / "models.json", json.dumps({"userModels": [{"id": "old"}]}))
        self._write_text(self.root / "migration_legacy" / "auth.json", json.dumps({"modelKeys": {"old": "sk-legacy-8888"}, "groupKeys": {}}))
        for scope in ("account", "machine"):
            payload = backup_mod._build_backup_payload(scope=scope)
            text = json.dumps(payload, ensure_ascii=False)
            self.assertNotIn("sk-secret-auth-9999", text)
            self.assertNotIn("sk-legacy-8888", text)
            self.assertNotIn("migration_legacy", text)
            self.assertNotIn("auth.json", text)

    def test_export_without_files_keeps_metadata_counts(self):
        self._seed_everything()
        payload = backup_mod._build_backup_payload(include_files=False)
        self.assertEqual(payload["uploads"]["files"], {})
        self.assertIn("doc_aaaaaaaaaaaa", payload["uploads"]["meta"])
        self.assertEqual(payload["uploads"]["bytes"], 5)

    def test_upload_cap_skips_and_reports(self):
        self._write_text(self.data / "uploads.json", json.dumps({
            "doc_aaaaaaaaaaaa": {"id": "doc_aaaaaaaaaaaa", "filename": "a.bin", "savedAt": 2},
            "doc_bbbbbbbbbbbb": {"id": "doc_bbbbbbbbbbbb", "filename": "b.bin", "savedAt": 1},
        }))
        (self.upload_dir / "doc_aaaaaaaaaaaa.bin").write_bytes(b"0123456789")
        (self.upload_dir / "doc_bbbbbbbbbbbb.bin").write_bytes(b"0123456789")
        original = backup_mod._UPLOAD_BACKUP_MAX_TOTAL
        backup_mod._UPLOAD_BACKUP_MAX_TOTAL = 12
        try:
            payload = backup_mod._build_backup_payload()
        finally:
            backup_mod._UPLOAD_BACKUP_MAX_TOTAL = original
        # 新→旧收录：第一份进、第二份超限被跳过（元数据也不留，避免断卡）
        self.assertIn("doc_aaaaaaaaaaaa", payload["uploads"]["files"])
        self.assertNotIn("doc_bbbbbbbbbbbb", payload["uploads"]["files"])
        self.assertNotIn("doc_bbbbbbbbbbbb", payload["uploads"]["meta"])
        self.assertEqual(payload["uploads"]["skipped"], 1)

    def test_account_scope_excludes_other_accounts_usage_and_uploads(self):
        _register("alice")
        self._write_text(self.data / "uploads.json", json.dumps({
            "doc_aaaaaaaaaaaa": {"id": "doc_aaaaaaaaaaaa", "filename": "mine.txt",
                                 "savedAt": 5, "owners": ["default"]},
            "doc_bbbbbbbbbbbb": {"id": "doc_bbbbbbbbbbbb", "filename": "theirs.txt",
                                 "savedAt": 6, "owners": ["alice"]},
        }))
        (self.upload_dir / "doc_aaaaaaaaaaaa.bin").write_bytes(b"mine")
        (self.upload_dir / "doc_bbbbbbbbbbbb.bin").write_bytes(b"theirs")
        usage_dir = Path(config_mod.DATA_DIR) / 'usage'
        usage_dir.mkdir(parents=True, exist_ok=True)
        self._write_text(usage_dir / "2026-01-01.jsonl", "\n".join([
            json.dumps({"ts": "2026-01-01T10:00:00", "kind": "chat", "accountId": "default"}),
            json.dumps({"ts": "2026-01-01T11:00:00", "kind": "chat", "accountId": "alice"}),
        ]) + "\n")
        account_payload = backup_mod._build_backup_payload("default", scope="account")
        self.assertEqual([e["accountId"] for e in account_payload["usage"]], ["default"])
        self.assertEqual(set(account_payload["uploads"]["meta"].keys()), {"doc_aaaaaaaaaaaa"})
        # 非默认账号的 account 包只带自己 owners 的附件
        alice_payload = backup_mod._build_backup_payload("alice", scope="account")
        self.assertEqual([e["accountId"] for e in alice_payload["usage"]], ["alice"])
        self.assertEqual(set(alice_payload["uploads"]["meta"].keys()), {"doc_bbbbbbbbbbbb"})
        # machine 包含全部
        machine_payload = backup_mod._build_backup_payload("default", scope="machine")
        self.assertEqual(len(machine_payload["usage"]), 2)
        self.assertEqual(set(machine_payload["uploads"]["meta"].keys()),
                         {"doc_aaaaaaaaaaaa", "doc_bbbbbbbbbbbb"})

    def test_machine_scope_includes_all_accounts(self):
        _register("alice")
        self._write_text(self.data / "users" / "alice" / "sessions.json",
                         json.dumps({"sess_a1": {"id": "sess_a1", "title": "A 的画布", "updatedAt": 20}}))
        self._write_text(self.data / "users" / "alice" / "knowledge.json",
                         json.dumps({"k1": {"id": "k1", "title": "A 的知识"}}))
        self._seed_everything()
        payload = backup_mod._build_backup_payload("default", scope="machine")
        self.assertEqual(payload["scope"], "machine")
        self.assertIn("default", payload["accounts"])
        self.assertIn("alice", payload["accounts"])
        self.assertIn("sess_a1", payload["accounts"]["alice"]["sessions"])
        self.assertEqual(payload["accounts"]["alice"]["knowledge"]["k1"]["title"], "A 的知识")
        self.assertIn("sess_x", [p.name for p in (self.root / "trash").iterdir()])
        # 顶层仍是调用账号资产（兼容旧读取）
        self.assertIn("my-skill.md", payload["skills"])
        self.assertIn("models", payload)

    # ---------- 恢复 ----------

    def _backup(self):
        return {
            "version": 4,
            "scope": "account",
            "skills": {"from-backup.md": "# 备份技能"},
            "skillsState": {"router": False, "disabled": ["b"], "scope": {"b": ["quiz"]}},
            "models": {"userModels": [{"id": "m2", "provider": "p", "model": "y"}],
                       "activeModels": {"chat": "m2"}, "updatedAt": 20},
            "trash": {"sess_y/meta.json": '{"id": "sess_y"}'},
            "usage": [{"ts": "2026-01-02T10:00:00", "kind": "chat", "accountId": "default",
                       "provider": "p", "model": "x", "prompt_tokens": 3, "completion_tokens": 4}],
            "uploads": {
                "meta": {"doc_cccccccccccc": {"id": "doc_cccccccccccc",
                                              "filename": "恢复.txt", "savedAt": 7}},
                "files": {"doc_cccccccccccc": base64.b64encode(b"restored").decode("ascii")},
                "fulltext": {},
            },
        }

    def test_restore_writes_new_sections_without_overwriting_shared_models(self):
        self._seed_everything()
        shared_before = (self.data / "models.json").read_bytes()
        result = backup_mod._restore_backup(self._backup(), replace=False)
        self.assertTrue(result["ok"])
        self.assertEqual(result["models"], 0)  # 默认不覆盖共享模型
        self.assertEqual((self.data / "models.json").read_bytes(), shared_before)
        self.assertEqual((self.root / "skills" / "from-backup.md").read_text(encoding="utf-8"),
                         "# 备份技能")
        state = _read(self.root / "skills_state.json")
        self.assertFalse(state["router"])
        self.assertIn("b", state["disabled"])
        self.assertIn("sess_y/meta.json", [p.relative_to(self.root / "trash").as_posix()
                                           for p in (self.root / "trash").rglob("*.json")])
        upload_meta = _read(self.data / "uploads.json")
        self.assertEqual(upload_meta["doc_cccccccccccc"]["filename"], "恢复.txt")
        # D5-6：恢复附件给目标账号补 owners
        self.assertIn("default", upload_meta["doc_cccccccccccc"]["owners"])
        self.assertEqual((self.upload_dir / "doc_cccccccccccc.bin").read_bytes(), b"restored")
        usage_lines = (Path(config_mod.DATA_DIR) / 'usage' / "2026-01-02.jsonl").read_text(
            encoding="utf-8").strip().splitlines()
        self.assertEqual(len(usage_lines), 1)
        self.assertEqual(json.loads(usage_lines[0])["accountId"], "default")

    def test_restore_models_only_when_explicitly_selected(self):
        self._seed_everything()
        result = backup_mod._restore_backup(
            self._backup(), replace=False, restore_model_ids=["m2"])
        self.assertEqual(result["models"], 1)
        shared = _read(self.data / "models.json")
        self.assertEqual(shared["revision"], 2)
        self.assertIn("m2", [m["id"] for m in shared["userModels"]])
        # 槽位不被备份覆盖（仍保持原 activeModels）
        self.assertEqual(shared["activeModels"], {"chat": "m1"})
        # 未勾选（空名单）再次恢复不重复合并
        result2 = backup_mod._restore_backup(self._backup(), replace=False)
        self.assertEqual(result2["models"], 0)
        self.assertEqual(_read(self.data / "models.json")["revision"], 2)

    def test_restore_is_idempotent_for_additive_sections(self):
        backup_mod._restore_backup(self._backup(), replace=False)
        backup_mod._restore_backup(self._backup(), replace=False)
        usage_dir = Path(config_mod.DATA_DIR) / 'usage'
        lines = []
        for path in usage_dir.glob("*.jsonl"):
            lines.extend(line for line in path.read_text(encoding="utf-8").splitlines() if line.strip())
        self.assertEqual(len(lines), 1)
        self.assertEqual(len(_read(self.data / "uploads.json")), 1)

    def test_replace_replaces_skills_and_keeps_shared_models_by_default(self):
        self._write_text(self.root / "skills" / "old.md", "# 本机旧技能")
        self._write_text(self.data / "models.json",
                         json.dumps({"userModels": [], "activeModels": {"chat": "newer"},
                                     "updatedAt": 100, "revision": 5}))
        backup_mod._restore_backup(self._backup(), replace=True)
        self.assertFalse((self.root / "skills" / "old.md").exists())
        self.assertTrue((self.root / "skills" / "from-backup.md").exists())
        # replace 也不覆盖共享模型（D5-6）
        shared = _read(self.data / "models.json")
        self.assertEqual(shared["activeModels"], {"chat": "newer"})
        self.assertEqual(shared["revision"], 5)

    def test_merge_keeps_existing_skills_and_shared_models(self):
        self._write_text(self.root / "skills" / "from-backup.md", "# 本机版本")
        self._write_text(self.data / "models.json",
                         json.dumps({"userModels": [], "activeModels": {"chat": "newer"},
                                     "updatedAt": 100, "revision": 5}))
        backup_mod._restore_backup(self._backup(), replace=False)
        self.assertEqual((self.root / "skills" / "from-backup.md").read_text(encoding="utf-8"),
                         "# 本机版本")
        self.assertEqual(_read(self.data / "models.json")["activeModels"], {"chat": "newer"})

    def test_replace_never_deletes_uploads_usage_or_trash(self):
        self._write_text(self.root / "trash" / "sess_keep" / "meta.json", '{"id": "sess_keep"}')
        self._write_text(self.data / "uploads.json",
                         json.dumps({"doc_dddddddddddd": {"id": "doc_dddddddddddd",
                                                          "filename": "keep", "savedAt": 1}}))
        (self.upload_dir / "doc_dddddddddddd.bin").write_bytes(b"keep")
        usage_dir = Path(config_mod.DATA_DIR) / 'usage'
        usage_dir.mkdir(parents=True, exist_ok=True)
        self._write_text(usage_dir / "2025-12-31.jsonl", '{"ts": "2025-12-31T00:00:00"}\n')
        backup_mod._restore_backup(self._backup(), replace=True)
        self.assertTrue((self.root / "trash" / "sess_keep" / "meta.json").exists())
        self.assertTrue((self.upload_dir / "doc_dddddddddddd.bin").exists())
        self.assertIn("doc_dddddddddddd", _read(self.data / "uploads.json"))
        self.assertTrue((usage_dir / "2025-12-31.jsonl").exists())

    def test_path_traversal_is_rejected(self):
        evil = self.data / "evil.md"
        backup = {
            "skills": {"../evil.md": "x", "a/../../evil.md": "x", "/abs.md": "x", "ok.md": "ok"},
            "trash": {"../evil.json": "{}", "sess_z/../../evil.json": "{}"},
            "uploads": {"files": {"../../evil": base64.b64encode(b"x").decode("ascii")}},
        }
        backup_mod._restore_backup(backup, replace=False)
        self.assertFalse(evil.exists())
        self.assertTrue((self.root / "skills" / "ok.md").exists())

    def test_preview_counts_include_new_sections(self):
        self._seed_everything()
        preview = backup_mod._preview_backup(backup_mod._build_backup_payload(), False)
        self.assertEqual(preview["incoming"]["skills"], 2)
        self.assertEqual(preview["incoming"]["uploads"], 1)
        self.assertEqual(preview["incoming"]["usage"], 1)
        self.assertEqual(preview["incoming"]["trash"], 1)
        self.assertEqual(preview["incoming"]["models"], 1)
        self.assertEqual(preview["current"]["skills"], 2)
        # 恢复预览带模型条目清单，默认不覆盖
        self.assertFalse(preview["models"]["defaultApply"])
        self.assertEqual([e["id"] for e in preview["models"]["entries"]], ["m1"])

    def test_v3_legacy_mixed_backup_preview_and_restore_compat(self):
        """历史 v3 旧混合包（无 scope/version 字段）：预览不报错、共享模型默认不盖、
        附件给目标账号补 owners、用量按签名去重且不改写归属。"""
        _register("alice")
        self._seed_everything()
        legacy = {
            "version": 3,
            "sessions": {},
            "messages": {},
            "knowledge": {},
            "formulas": {},
            "kv": {},
            "profiles": {},
            "skills": {},
            "skillsState": {},
            "models": {"userModels": [{"id": "m_legacy", "provider": "p", "model": "z"}],
                       "activeModels": {"chat": "m_legacy"}, "updatedAt": 1},
            "trash": {},
            "usage": [{"ts": "2026-01-03T10:00:00", "kind": "chat",
                       "provider": "p", "model": "x", "prompt_tokens": 9}],
            "uploads": {
                "meta": {"doc_eeeeeeeeeeee": {"id": "doc_eeeeeeeeeeee",
                                              "filename": "legacy.txt", "savedAt": 3}},
                "files": {"doc_eeeeeeeeeeee": base64.b64encode(b"legacy").decode("ascii")},
                "fulltext": {},
            },
        }
        preview = backup_mod._preview_backup(legacy, False, account="alice")
        self.assertTrue(preview["ok"])
        self.assertEqual(preview["scope"], "account")
        self.assertFalse(preview["models"]["defaultApply"])
        self.assertEqual([e["id"] for e in preview["models"]["entries"]], ["m_legacy"])
        shared_before = (self.data / "models.json").read_bytes()
        result = backup_mod._restore_backup(legacy, False, account="alice")
        self.assertEqual(result["models"], 0)
        self.assertEqual((self.data / "models.json").read_bytes(), shared_before)
        meta = _read(self.data / "uploads.json")
        self.assertIn("alice", meta["doc_eeeeeeeeeeee"]["owners"])
        # 用量不改写归属（无 accountId 保持原样）
        usage_file = Path(config_mod.DATA_DIR) / "usage" / "2026-01-03.jsonl"
        entries = [json.loads(line) for line in usage_file.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual(len(entries), 1)
        self.assertNotIn("accountId", entries[0])
        # 再次恢复：签名去重不重复追加
        backup_mod._restore_backup(legacy, False, account="alice")
        entries = [json.loads(line) for line in usage_file.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual(len(entries), 1)

    def test_export_messages_follow_graph_projection_and_compat_legacy(self):
        """P2-2：消息段以图主事实源导出（图投影+旧文件兼容），删除墓地不复活、普通节点不误入。"""
        sid = "sess_graph_src"
        self._write_text(self.root / "sessions.json", json.dumps({
            sid: {"id": sid, "title": "图会话", "updatedAt": 10},
        }))
        storage_mod.kv_write(f"graph:{sid}", {
            "customNodes": [
                {"id": "user-custom-1", "kind": "user", "content": "流程节点不是聊天"},
                {"id": "q-1", "kind": "user", "fromMessage": True, "content": "图内问题", "timestamp": 100},
                {"id": "a-2", "kind": "answer", "fromMessage": True, "content": "图内回答", "timestamp": 200},
                {"id": "a-3", "kind": "answer", "fromMessage": True, "content": "已被删", "timestamp": 300},
            ],
            "deletedMessageTimestamps": {"300": True},
        }, account="default")
        # 旧文件只读兼容：一条同时间戳旧副本不重复、一条未入图旧消息保留，已删的不复活
        storage_mod._write_json(self.root / "messages" / f"{sid}.json", [
            {"role": "user", "content": "旧副本", "timestamp": 100},
            {"role": "assistant", "content": "旧消息孤儿", "timestamp": 400},
            {"role": "assistant", "content": "旧墓碑", "timestamp": 300},
        ])
        payload = backup_mod._build_backup_payload("default")
        msgs = payload["messages"][sid]
        self.assertEqual([m["content"] for m in msgs], ["图内问题", "图内回答", "旧消息孤儿"])
        self.assertNotIn("流程节点不是聊天", [m["content"] for m in msgs])
        self.assertIn(f"graph:{sid}", payload["kv"])

    def test_restore_legacy_messages_writes_graph_nodes_and_canonical_shadow(self):
        """P2-2：旧备份只有 messages 段（无 graph kv）也能恢复，消息写入图 fromMessage 节点，
        导出/投影/旧消息影子文件三者一致。"""
        self._write_text(self.root / "sessions.json", json.dumps({
            "sess_legacy_bak": {"id": "sess_legacy_bak", "title": "旧包", "updatedAt": 10},
        }))
        legacy_backup = {
            "version": 3,
            "sessions": {"sess_legacy_bak": {"id": "sess_legacy_bak", "title": "旧包", "updatedAt": 10}},
            "messages": {"sess_legacy_bak": [
                {"id": "u1", "role": "user", "content": "老问题", "timestamp": 1000},
                {"id": "a1", "role": "assistant", "content": "老回答", "timestamp": 2000,
                 "summary": "摘要"},
            ]},
            "knowledge": {}, "formulas": {}, "kv": {}, "profiles": {}, "skills": {},
            "skillsState": {}, "models": {}, "trash": {}, "usage": [], "uploads": {},
        }
        result = backup_mod._restore_backup(legacy_backup, replace=True)
        self.assertEqual(result["messages"], 2)
        graph = storage_mod.kv_read("graph:sess_legacy_bak", {}, account="default")
        fms = [n for n in graph.get("customNodes", []) if isinstance(n, dict) and n.get("fromMessage")]
        self.assertEqual([n["content"] for n in fms], ["老问题", "老回答"])
        self.assertTrue(all(n["id"].startswith(("q-", "a-")) for n in fms))
        exported = backup_mod._build_backup_payload("default")
        projected = exported["messages"]["sess_legacy_bak"]
        self.assertEqual([m["content"] for m in projected], ["老问题", "老回答"])
        self.assertEqual([m["nodeId"] for m in projected], ["q-1000", "a-2000"])
        self.assertEqual(projected[1]["summary"], "摘要")
        disk = _read(self.root / "messages" / "sess_legacy_bak.json")
        self.assertEqual(disk, projected)
        # 再恢复一次（幂等，不重复节点）
        backup_mod._restore_backup(exported, replace=False, conflict="backup")
        graph2 = storage_mod.kv_read("graph:sess_legacy_bak", {}, account="default")
        fms2 = [n for n in graph2.get("customNodes", []) if isinstance(n, dict) and n.get("fromMessage")]
        self.assertEqual(len(fms2), 2)

    def test_machine_backup_restore_roundtrip(self):
        _register("alice")
        self._seed_everything()
        self._write_text(self.data / "users" / "alice" / "sessions.json",
                         json.dumps({"sess_a1": {"id": "sess_a1", "title": "A 的画布", "updatedAt": 20}}))
        payload = backup_mod._build_backup_payload("default", scope="machine")
        # 清掉 alice 的会话模拟新机/丢失，再用整机包恢复
        (self.data / "users" / "alice" / "sessions.json").unlink()
        result = backup_mod._restore_backup(payload, replace=True)
        self.assertTrue(result["ok"])
        self.assertIn("alice", result["accounts"])
        restored = _read(self.data / "users" / "alice" / "sessions.json")
        self.assertIn("sess_a1", restored)
        # 顶层调用账号资产也恢复
        self.assertTrue((self.root / "skills" / "my-skill.md").exists())
        self.assertTrue((self.root / "trash" / "sess_x" / "meta.json").exists())

    def test_restore_targets_cover_shared_models_and_trash(self):
        self._seed_everything()
        targets = {str(path) for path in backup_mod._restore_target_paths()}
        self.assertIn(str(self.root / "models.json"), targets)
        self.assertIn(str(self.data / "models.json"), targets)
        self.assertIn(str(self.root / "skills_state.json"), targets)
        self.assertIn(str(self.root / "skills" / "my-skill.md"), targets)
        self.assertIn(str(self.root / "trash" / "sess_x" / "meta.json"), targets)
        # auth.json 永不进恢复目标快照
        self.assertFalse(any(str(path).endswith("auth.json") for path in targets))


if __name__ == "__main__":
    unittest.main()
