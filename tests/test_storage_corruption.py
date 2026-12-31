"""数据持久化「最后一道防线」回归（2026-12-27）。

钉住七件事：
1. 损坏 JSON 只读降级留底（.corrupt-*.bak 原字节、原文件不动），写路径一律硬阻断不覆盖；
2. 读盘 OSError 不当空壳也不隔离，直接拒绝读写覆盖；UTF-8 BOM 不误判损坏；
3. 用户手动修好原文件后无需重启自动解锁；accounts.json / auth.json / models.json 同等保护；
4. 备份拒绝产出空壳假快照（写后读回校验），损坏备份本身不能被恢复成空数据；
5. 每日全量快照含附件字节且与轻量快照分池轮转；
6. 恢复事务日志落盘：进程被杀/断电（BaseException 绕过 except）留下半恢复状态后，
   启动 recover_interrupted_restores() 自动回滚到恢复前状态；附件 .bin 覆盖也进回滚；
7. fsync 只对用户明确动作开启（会话消息 / 画布 graph: / 备份 / 密钥），高频普通 KV 不加。
"""

import base64
import json
import os
import shutil
import time
from pathlib import Path
from unittest import mock

from route_test_base import RouteTestBase

from server import accounts, backup, config, documents, json_io, profile, storage, trash

UPLOAD_ID = "doc_0123456789ab"


def _read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


class StorageCorruptionBase(RouteTestBase):
    def setUp(self):
        super().setUp()
        json_io._CORRUPT_TRACK.clear()
        accounts._REGISTRY_CACHE["key"] = None
        accounts._REGISTRY_CACHE["entries"] = {}

    def tearDown(self):
        json_io._CORRUPT_TRACK.clear()
        accounts._REGISTRY_CACHE["key"] = None
        accounts._REGISTRY_CACHE["entries"] = {}
        super().tearDown()

    def _root(self):
        return Path(self._td.name) / "users" / "default"

    def _write_raw(self, path: Path, raw: bytes) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        return path

    def _baks(self, path: Path):
        return list(path.parent.glob(f"{path.name}.corrupt-*.bak"))


class CorruptReadWriteGuardTest(StorageCorruptionBase):
    def test_corrupt_file_quarantined_and_mutate_and_write_refused(self):
        path = self._root() / "sessions.json"
        corrupt = b'{"s1": {"id": "s1", "title": "\xe4\xbd'
        self._write_raw(path, corrupt)

        # 只读降级返回 default，但原文件原样保留、留了 1 份 .bak
        self.assertEqual(storage._read_json(path, {}), {})
        self.assertEqual(storage._read_json(path, {}), {})
        self.assertEqual(path.read_bytes(), corrupt)
        baks = self._baks(path)
        self.assertEqual(len(baks), 1)
        self.assertEqual(baks[0].read_bytes(), corrupt)

        # 读-改-写与直接整写都必须拒绝，绝不写回空壳
        with self.assertRaises(json_io.StorageCorruptionError):
            storage._mutate_json(path, lambda d: {**d, "s1": {"id": "s1"}}, default={})
        with self.assertRaises(json_io.StorageCorruptionError):
            storage._write_json(path, {"s2": {"id": "s2"}})
        self.assertEqual(path.read_bytes(), corrupt)
        self.assertEqual(len(self._baks(path)), 1, "同指纹坏文件只留底一次，不反复复制")

    def test_read_cache_not_poisoned_and_external_fix_unlocks_without_restart(self):
        path = self._root() / "messages" / "s1.json"
        corrupt = '[{"role": "user", "content": "半截'.encode("utf-8")
        self._write_raw(path, corrupt)
        self.assertEqual(storage._read_json_cached(path, []), [])
        self.assertNotIn(str(path), storage._JSON_READ_CACHE, "损坏降级结果不得进读缓存")
        active = json_io.list_active_corruptions()
        self.assertEqual(len(active), 1)

        # 外部手动修好文件（不重启进程、不调任何解锁 API）→ 下次读自动读到新数据、写自动放行
        fixed = [{"role": "user", "content": "修好了", "timestamp": 1}]
        path.write_text(json.dumps(fixed, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(storage._read_json_cached(path, []), fixed)
        self.assertEqual(json_io.list_active_corruptions(), [])
        out = storage._mutate_json(path, lambda lst: lst + [{"role": "assistant", "content": "收到"}], default=[])
        self.assertEqual(len(out), 2)

    def test_utf8_bom_tolerated_not_quarantined(self):
        path = self._root() / "knowledge.json"
        self._write_raw(path, b"\xef\xbb\xbf" + '{"k1": {"id": "k1"}}'.encode("utf-8"))
        self.assertEqual(storage._read_json(path, {}), {"k1": {"id": "k1"}})
        self.assertEqual(self._baks(path), [])
        self.assertEqual(json_io.list_active_corruptions(), [])

    def test_oserror_read_failure_never_quarantines_or_overwrites(self):
        path = self._root() / "sessions.json"
        raw = b'{"s1": {"id": "s1"}}'
        self._write_raw(path, raw)
        real_read = Path.read_bytes

        def denied(p):
            if Path(p) == path:
                raise PermissionError("permission denied")
            return real_read(p)

        with mock.patch.object(Path, "read_bytes", denied):
            with self.assertRaises(json_io.StorageReadError):
                storage._read_json(path, {})
            with self.assertRaises(json_io.StorageReadError):
                storage._mutate_json(path, lambda d: {"x": 1})
            with self.assertRaises(json_io.StorageReadError):
                storage._write_json(path, {"x": 1})
        self.assertEqual(path.read_bytes(), raw)
        self.assertEqual(self._baks(path), [], "IO 权限故障不是内容损坏，不该隔离坏文件")

    def test_kv_delete_does_not_unlink_corrupt_split_file(self):
        kv_file = storage._kv_session_path("sess_bad")
        self._write_raw(kv_file, b'{"graph:sess_bad":')
        with self.assertRaises(json_io.StorageCorruptionError):
            storage.kv_delete("graph:sess_bad", account="default")
        self.assertTrue(kv_file.exists())
        self.assertEqual(kv_file.read_bytes(), b'{"graph:sess_bad":')

    def test_profile_direct_save_blocked_on_corrupt_target(self):
        p = Path(config.DATA_DIR) / "users" / "dev_guard" / "profile.json"
        self._write_raw(p, b'{"facts": [')
        with self.assertRaises(json_io.StorageCorruptionError):
            profile.save_profile("dev_guard", {"facts": []})
        self.assertEqual(p.read_bytes(), b'{"facts": [')


class CorruptRoutesAndSpecialFilesTest(StorageCorruptionBase):
    def test_http_503_header_on_blocked_writes_and_degraded_get_header(self):
        sess_dir = self._root() / "sessions.json"
        # C-1 图主存储：损坏的 kv/<sid>.json 写入 graph:<sid> → 503 + 告警头 + 原文件不动
        kv_file = self._root() / "kv" / "s_corrupt.json"
        self._write_raw(kv_file, b'{"broken":')
        raw_before = kv_file.read_bytes()

        r = self.client.post("/api/kv/graph:s_corrupt",
                             json={"value": {"customNodes": [{"id": "u1", "kind": "user", "content": "新", "timestamp": 2}]}})
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.headers.get("X-Phymathia-Storage-Corrupt"), "1")
        self.assertEqual(r.json().get("code"), "storage_corrupt")
        self.assertEqual(kv_file.read_bytes(), raw_before)

        # 会话总表损坏 → POST /api/sessions 同样 503
        self._write_raw(sess_dir, b'{"s":')
        r2 = self.client.post("/api/sessions", json={"id": "s_new", "title": "不该落盘"})
        self.assertEqual(r2.status_code, 503)
        self.assertEqual(sess_dir.read_bytes(), b'{"s":')

        # 对另一个首次发现的损坏文件做只读 GET → 优雅降级 200，但带损坏告警头让前端弹横幅
        msg_other = self._root() / "messages" / "s_corrupt2.json"
        self._write_raw(msg_other, b'not json')
        r3 = self.client.get("/api/sessions/s_corrupt2/messages")
        self.assertEqual(r3.status_code, 200)
        self.assertEqual(r3.json(), [])
        self.assertEqual(r3.headers.get("X-Phymathia-Storage-Corrupt"), "1")

        # 体检接口列出损坏文件
        h = self.client.get("/api/backup/storage-health").json()
        files = {c["file"] for c in h["corruptions"]}
        self.assertIn("s_corrupt.json", files)
        self.assertIn("sessions.json", files)

    def test_accounts_json_corrupt_503_not_404_and_registry_never_overwritten(self):
        accounts.register_account("alice", name="爱丽丝")
        accounts.ensure_account("alice")
        reg = accounts.registry_path()
        good_bytes = reg.read_bytes()
        reg.write_bytes(b'{"accounts": [{"id": "ali')
        accounts._REGISTRY_CACHE["key"] = None
        accounts._REGISTRY_CACHE["entries"] = {}

        with self.assertRaises(json_io.StorageCorruptionError):
            accounts.load_registry()

        # 非 default 请求绝不能误报 404（前端会当账号已删自动切号！）
        resp = self.client.get("/api/sessions", params={"account_id": "alice"})
        self.assertEqual(resp.status_code, 503)
        self.assertIsNone(resp.headers.get("X-Phymathia-Account-Gone"))
        self.assertEqual(resp.headers.get("X-Phymathia-Storage-Corrupt"), "1")

        # 登记新账号不得把只剩 bob 的表盖回注册表
        with self.assertRaises(json_io.StorageCorruptionError):
            accounts.register_account("bob")
        self.assertEqual(reg.read_bytes(), b'{"accounts": [{"id": "ali')

        # 修好后立即恢复识别 alice
        reg.write_bytes(good_bytes)
        self.assertIn("alice", accounts.load_registry())
        self.assertEqual(self.client.get("/api/sessions", params={"account_id": "alice"}).status_code, 200)

    def test_auth_json_corrupt_preserves_all_existing_keys_and_models_get_503(self):
        # 先正常存一次模型拿到 200
        blob1 = {"userModels": [{"id": "m1", "provider": "p", "model": "a", "apiKey": "sk-first"}],
                 "modelGroupKeys": {}, "activeModels": {}, "disabledProviders": {}}
        self.assertEqual(self.client.post("/api/models/config", json=blob1).status_code, 200)
        # 步骤 06 起模型配置与密钥住本机共享根（data/models.json、data/auth.json）
        auth_path = Path(self._td.name) / "auth.json"
        # 模拟 auth.json 写坏（坏字节里还含 m1 的旧密钥原文）
        broken_auth = b'{"modelKeys": {"m1": "sk-first"},'
        auth_path.write_bytes(broken_auth)

        blob2 = {"userModels": [{"id": "m2", "provider": "p", "model": "b", "apiKey": "sk-second"}],
                 "modelGroupKeys": {}, "activeModels": {}, "disabledProviders": {}}
        r = self.client.post("/api/models/config", json=blob2)
        self.assertEqual(r.status_code, 503)
        self.assertEqual(auth_path.read_bytes(), broken_auth, "坏 auth.json 绝不能被合并空壳覆盖丢钥")

        g = self.client.get("/api/models/config")
        self.assertEqual(g.status_code, 503)
        self.assertEqual(g.headers.get("X-Phymathia-Storage-Corrupt"), "1")

    def test_upload_meta_corrupt_blocks_save_upload_and_keeps_original(self):
        data_dir = Path(config.DATA_DIR)
        # 步骤 09：documents 附件路径改按调用时 config.DATA_DIR 动态解析（uploads_dir()/
        # uploads_meta_path()）——无需再逐个 patch 模块常量
        meta_path = documents.uploads_meta_path()
        upload_dir = documents.uploads_dir()
        upload_dir.mkdir(parents=True, exist_ok=True)
        self.assertEqual(meta_path, data_dir / "uploads.json")
        documents._save_upload(UPLOAD_ID, "原图.png", b"PNG-BYTES")
        self.assertEqual((upload_dir / f"{UPLOAD_ID}.bin").read_bytes(), b"PNG-BYTES")
        self.assertIn(UPLOAD_ID, _read_json(meta_path))

        meta_path.write_bytes(b'{"doc_')
        with self.assertRaises(json_io.StorageCorruptionError):
            documents._save_upload("doc_ffffffffffff", "第二张.png", b"NEW")
        self.assertEqual(meta_path.read_bytes(), b'{"doc_')


class BackupAndJournalSafetyTest(StorageCorruptionBase):
    def test_corrupt_snapshot_cannot_wipe_live_data_on_restore(self):
        s_path = self._root() / "sessions.json"
        self._write_raw(s_path, json.dumps({"s1": {"id": "s1", "title": "还在这里"}}).encode("utf-8"))
        bdir = Path(config.DATA_DIR) / "backups" / "default"
        bdir.mkdir(parents=True, exist_ok=True)
        bad_id = "20261227-120000-restore-abc123"
        self._write_raw(bdir / f"{bad_id}.json", b'{"version": 3, "sessions":')

        r = self.client.post(f"/api/backup/snapshots/{bad_id}/restore", json={})
        self.assertEqual(r.status_code, 503)
        self.assertIn("s1", _read_json(s_path))
        self.assertEqual(_read_json(s_path)["s1"]["title"], "还在这里")

        # 不存在的快照走 404
        r404 = self.client.post("/api/backup/snapshots/20261227-120001-import-ffffff/restore", json={})
        self.assertEqual(r404.status_code, 404)

    def test_auto_backup_refuses_empty_shell_and_preserves_existing_snapshots(self):
        self._write_raw(self._root() / "sessions.json",
                        json.dumps({"s1": {"id": "s1", "title": "完好"}}).encode("utf-8"))
        meta = backup.create_auto_backup(reason="import")
        self.assertTrue(meta["verified"])
        bdir = Path(config.DATA_DIR) / "backups" / "default"
        before = {p.name: p.read_bytes() for p in bdir.glob("*.json")}

        # 画布拆分 KV 文件损坏也不能生成缺画布的假快照
        kv_bad = storage._kv_session_path("s1")
        self._write_raw(kv_bad, b'{"graph:s1": {"customNodes": [')
        with self.assertRaises(json_io.StorageCorruptionError):
            backup.create_auto_backup(reason="import")
        after = {p.name: p.read_bytes() for p in bdir.glob("*.json")}
        self.assertEqual(after, before, "坏数据时不得写入空壳快照，也不得触发轮转删旧快照")
        self.assertIsNone(backup.run_daily_backup_if_due(force=True))

    def test_daily_backup_includes_upload_bytes_and_separate_quotas(self):
        data_dir = Path(config.DATA_DIR)
        self._write_raw(data_dir / "uploads.json", json.dumps({
            UPLOAD_ID: {"id": UPLOAD_ID, "filename": "笔记.pdf", "savedAt": 10},
        }).encode("utf-8"))
        upload_dir = data_dir / "uploads"
        upload_dir.mkdir(parents=True, exist_ok=True)
        (upload_dir / f"{UPLOAD_ID}.bin").write_bytes(b"PDF-RAW-CONTENT")
        (upload_dir / f"{UPLOAD_ID}.txt").write_text("PDF 全文", encoding="utf-8")

        daily = backup.run_daily_backup_if_due(force=True)
        self.assertIsNotNone(daily)
        self.assertEqual(daily["reason"], "daily")
        payload = backup.read_auto_backup("default", daily["id"])
        self.assertEqual(base64.b64decode(payload["uploads"]["files"][UPLOAD_ID]), b"PDF-RAW-CONTENT")
        self.assertEqual(payload["uploads"]["fulltext"][UPLOAD_ID], "PDF 全文")
        self.assertIsNone(backup.run_daily_backup_if_due(force=False), "同一天不重复生成 daily")

        # 灌 4 份 daily + 12 份 import，验证分池配额（3 与 10）互不吃掉对方
        for i in range(3):
            time.sleep(0.01)
            backup.create_auto_backup(reason="daily", include_files=False)
        for i in range(12):
            time.sleep(0.005)
            backup.create_auto_backup(reason="import")
        stems = [p.stem for p in (data_dir / "backups" / "default").glob("*.json")]
        daily_count = sum(1 for s in stems if backup._auto_backup_reason(s) == "daily")
        import_count = sum(1 for s in stems if backup._auto_backup_reason(s) == "import")
        self.assertEqual(daily_count, 3)
        self.assertEqual(import_count, 10)

    def test_replace_restore_rollback_restores_overwritten_attachment_bytes(self):
        data_dir = Path(config.DATA_DIR)
        upload_dir = data_dir / "uploads"
        upload_dir.mkdir(parents=True, exist_ok=True)
        bin_path = upload_dir / f"{UPLOAD_ID}.bin"
        bin_path.write_bytes(b"ORIGINAL-BIN")
        self._write_raw(data_dir / "uploads.json", json.dumps({
            UPLOAD_ID: {"id": UPLOAD_ID, "filename": "a.bin", "savedAt": 1},
        }).encode("utf-8"))

        incoming_b64 = base64.b64encode(b"REPLACED-BIN").decode("ascii")
        orig_restore_uploads = backup._restore_uploads

        def fail_after_uploads(data, replace, account="default"):
            orig_restore_uploads(data, replace, account)
            self.assertEqual(bin_path.read_bytes(), b"REPLACED-BIN")
            raise RuntimeError("post-upload crash")

        with mock.patch.object(backup, "_restore_uploads", fail_after_uploads):
            with self.assertRaises(RuntimeError):
                backup._restore_backup({
                    "sessions": {"s_new": {"id": "s_new", "title": "新"}},
                    "uploads": {
                        "meta": {UPLOAD_ID: {"id": UPLOAD_ID, "filename": "a.bin", "savedAt": 2}},
                        "files": {UPLOAD_ID: incoming_b64},
                    },
                }, replace=True)
        self.assertEqual(bin_path.read_bytes(), b"ORIGINAL-BIN", "覆盖过的附件字节必须随回滚还原")
        self.assertFalse((self._root() / "sessions.json").exists() and
                         "s_new" in _read_json(self._root() / "sessions.json"))

    def test_interrupted_restore_left_by_crash_auto_rolled_back_at_startup(self):
        # 恢复前状态
        self._write_raw(self._root() / "sessions.json",
                        json.dumps({"s1": {"id": "s1", "title": "恢复前"}}).encode("utf-8"))
        self._write_raw(self._root() / "messages" / "s1.json",
                        json.dumps([{"role": "user", "content": "旧", "timestamp": 1}]).encode("utf-8"))
        upload_dir = Path(config.DATA_DIR) / "uploads"
        upload_dir.mkdir(parents=True, exist_ok=True)
        bin_path = upload_dir / f"{UPLOAD_ID}.bin"
        bin_path.write_bytes(b"BIN-BEFORE")
        self._write_raw(Path(config.DATA_DIR) / "uploads.json", json.dumps({
            UPLOAD_ID: {"id": UPLOAD_ID, "filename": "a.bin", "savedAt": 1},
        }).encode("utf-8"))

        class _PowerLoss(BaseException):
            pass

        orig_apply = backup._apply_restore

        def crash_midway(backup_data, replace, **kw):
            result = orig_apply(backup_data, replace, **kw)
            # 数据已经写了一半甚至全部写完后，突然断电/进程被强杀（非 Exception，绕过回滚 except）
            raise _PowerLoss("simulated power cut")

        incoming_b64 = base64.b64encode(b"BIN-DURING").decode("ascii")
        with mock.patch.object(backup, "_apply_restore", crash_midway):
            with self.assertRaises(_PowerLoss):
                backup._restore_backup({
                    "sessions": {"s2": {"id": "s2", "title": "恢复后"}},
                    "messages": {"s2": [{"role": "user", "content": "新", "timestamp": 2}]},
                    "uploads": {
                        "meta": {UPLOAD_ID: {"id": UPLOAD_ID, "filename": "a.bin", "savedAt": 2}},
                        "files": {UPLOAD_ID: incoming_b64},
                    },
                }, replace=True)

        # 此时磁盘确实停在「恢复了一半」的状态，且 journal 目录还在盘上
        jroot = Path(config.DATA_DIR) / "restore_journals"
        journals = [p for p in jroot.iterdir() if p.is_dir()] if jroot.is_dir() else []
        self.assertEqual(len(journals), 1)
        self.assertEqual(_read_json(journals[0] / "manifest.json")["status"], "prepared")
        self.assertTrue((self._root() / "messages" / "s2.json").exists())
        self.assertEqual(bin_path.read_bytes(), b"BIN-DURING")

        # 重启后 lifespan 调 recover_interrupted_restores() → 幂等回滚全部目标（含附件）
        stats = backup.recover_interrupted_restores()
        self.assertEqual(stats["rolledBack"], 1)
        self.assertEqual(_read_json(self._root() / "sessions.json")["s1"]["title"], "恢复前")
        self.assertFalse((self._root() / "messages" / "s2.json").exists())
        self.assertEqual(bin_path.read_bytes(), b"BIN-BEFORE")
        self.assertFalse(any(p.is_dir() for p in jroot.iterdir()))

        # 已 committed 的残留目录只清理、绝不回滚已提交数据
        self._write_raw(jroot / "txn-done" / "manifest.json", json.dumps({
            "version": 1, "status": "committed", "account": "default",
            "entries": [], "scanPaths": [],
        }).encode("utf-8"))
        stats2 = backup.recover_interrupted_restores()
        self.assertEqual(stats2["cleaned"], 1)
        self.assertEqual(_read_json(self._root() / "sessions.json")["s1"]["title"], "恢复前")

    def test_import_on_corrupt_live_file_uses_salvage_backup_and_repairs(self):
        s_path = self._root() / "sessions.json"
        corrupt = b'{"sessions": [broken'
        self._write_raw(s_path, corrupt)

        r = self.client.post("/api/backup/import", json={
            "mode": "replace",
            "auto_backup": True,
            "backup": {"sessions": {"s_fix": {"id": "s_fix", "title": "修复后"}}},
        })
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(_read_json(s_path)["s_fix"]["title"], "修复后")
        # 坏文件原字节在隔离副本与物理抢救备份里都能找到
        self.assertEqual(self._baks(s_path)[0].read_bytes(), corrupt)
        salvage_root = Path(config.DATA_DIR) / "backups" / "default" / "salvage"
        self.assertTrue(salvage_root.is_dir() and any(salvage_root.iterdir()))
        # 体检接口确认已无未决损坏
        self.assertEqual(self.client.get("/api/backup/storage-health").json()["corruptions"], [])


class FsyncPolicyTest(StorageCorruptionBase):
    def test_fsync_only_for_explicit_user_durable_writes(self):
        real_fsync = os.fsync
        calls = []

        def counting_fsync(fd):
            calls.append(fd)
            return real_fsync(fd)

        with mock.patch("os.fsync", counting_fsync):
            calls.clear()
            storage.kv_write("node_recipes", {"a": 1})
            self.assertEqual(len(calls), 0, "普通高频 KV 不应加 fsync（review-verdicts 拍板口径）")

            calls.clear()
            storage.kv_write("graph:s_fsync", {"updatedAt": 1, "customNodes": []})
            self.assertGreaterEqual(len(calls), 1, "画布保存 graph: 必须开 fsync")

            calls.clear()
            r = self.client.post("/api/sessions/s_fsync/messages",
                                 json={"messages": [{"role": "user", "content": "落盘", "timestamp": 1}]})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(len(calls), 0, "C-1 停双写后 POST /messages 不落盘、不触发 fsync")

            calls.clear()
            backup.create_auto_backup(reason="import")
            self.assertGreaterEqual(len(calls), 1, "自动备份落盘必须开 fsync")
