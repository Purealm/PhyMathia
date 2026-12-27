"""一键脱敏诊断包 + 本地向量模型路由回归（server/diagnostics.py / diagnostics_routes.py）。"""

import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from route_test_base import RouteTestBase

from server import config, diagnostics
from server import embedding
from server import embedding_fetch as ef


class RedactionTest(unittest.TestCase):
    def test_redacts_api_keys_tokens_and_paths(self):
        raw = (
            'apiKey="sk-proj-abcdef1234567890" api_key=plainsecret123 '
            'Authorization: Bearer eyJabcdefghij.abcdefghij.abcdefghij '
            'url="https://api.example.com/v1?key=AIzaSyA1234567890abcdefghij&x=1" '
            r'path="C:\Users\Alice\AppData\Roaming" '
            'home="/home/bob/project" mac="/Users/carol/Desktop"'
        )
        out = diagnostics.redact_text(raw)
        for needle in ("sk-proj-abcdef1234567890", "plainsecret123",
                       "eyJabcdefghij.abcdefghij.abcdefghij", "AIzaSyA1234567890abcdefghij",
                       "Alice", "bob", "carol"):
            self.assertNotIn(needle, out)
        self.assertIn("apiKey=\"***\"", out)
        self.assertIn("api_key=***", out)
        self.assertIn("Bearer ***", out)
        self.assertIn("key=***", out)
        self.assertIn(r"C:\Users\<user>\AppData", out)
        self.assertIn("/home/<user>/project", out)
        self.assertIn("/Users/<user>/Desktop", out)
        # 幂等：二次脱敏不再变化
        self.assertEqual(diagnostics.redact_text(out), out)

    def test_account_and_device_ids_aliased_consistently_but_default_kept(self):
        raw = (
            'GET /api/sessions?account_id=f61aaf72a211 200\n'
            'POST /api/kv?account_id=f61aaf72a211&device_id=dev0123456789 200\n'
            'GET /api/sync/digest?account_id=default 200\n'
            '{"deviceId": "dev0123456789", "ok": true}\n'
        )
        out = diagnostics.redact_text(raw)
        self.assertNotIn("f61aaf72a211", out)
        self.assertNotIn("dev0123456789", out)
        self.assertEqual(out.count("account_id=acct-1"), 2)
        self.assertIn("device_id=dev-1", out)
        self.assertIn('"deviceId": "dev-1"', out)
        self.assertIn("account_id=default", out)

    def test_redacts_project_root_and_home_paths(self):
        root = str(config.ROOT_DIR)
        raw = f"Traceback in {root}/src/main.py; data={root}/data/users/default"
        out = diagnostics.redact_text(raw)
        self.assertNotIn(root, out)
        self.assertIn("<app>/src/main.py", out)
        self.assertIn("<app>/data/users/default", out)
        self.assertEqual(diagnostics.redact_text(out), out)

    def test_redacts_common_key_prefixes_without_json_context(self):
        for raw, secret in (
            ("failed key sk-ant-api03-abcdefgh12345678 rejected", "sk-ant-api03-abcdefgh12345678"),
            ("token ghp_abcdefghijklmnopqrstuvwxyz123456", "ghp_abcdefghijklmnopqrstuvwxyz123456"),
            ("xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij"),
            ("AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"),
        ):
            out = diagnostics.redact_text(raw)
            self.assertIn("***", out)
            self.assertNotIn(secret, out)


class DiagnosticsUnitTest(unittest.TestCase):
    def test_read_log_tail_truncates_whole_lines(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "server-9999.log"
            lines = [f"line-{i:04d} " + "x" * 40 for i in range(50)]
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")
            text, meta = diagnostics.read_log_tail(p, max_bytes=250, max_lines=100)
            self.assertTrue(meta["truncated"])
            self.assertTrue(meta["available"])
            got = text.splitlines()
            self.assertTrue(got)
            self.assertTrue(got[0].startswith("line-"))
            # 首行是完整行（不保留截断半行）
            self.assertRegex(got[0], r"^line-\d{4} x+$")
            self.assertEqual(got[-1], lines[-1])
            self.assertLess(len(got), len(lines))
            # 行数上限
            text2, meta2 = diagnostics.read_log_tail(p, max_bytes=100000, max_lines=5)
            self.assertEqual(len(text2.splitlines()), 5)
            self.assertTrue(meta2["truncated"])

    def test_read_log_tail_missing_file_is_safe(self):
        with tempfile.TemporaryDirectory() as td:
            text, meta = diagnostics.read_log_tail(Path(td) / "definitely-not-here.log")
        self.assertEqual(text, "")
        self.assertFalse(meta["available"])
        self.assertIn("error", meta)

    def test_filename_for_is_stable_shape(self):
        name = diagnostics.filename_for(now=1700000000)
        self.assertRegex(name, r"^phymathia-diagnostics-\d{8}-\d{6}\.json$")


class DiagnosticsRoutesTest(RouteTestBase):
    def setUp(self):
        super().setUp()
        self.log_path = Path(self._td.name) / "server-9999.log"
        self.log_path.write_text(
            "\n".join([
                '2026-12-27 10:00:00 - uvicorn.access - INFO - 127.0.0.1 - "GET /api/sessions?account_id=f61aaf72a211" 200',
                '2026-12-27 10:00:01 - server.models - WARNING - upstream failed apiKey=sk-abcdef1234567890 Authorization: Bearer abcdefghijklmnop',
                '2026-12-27 10:00:02 - client-js - WARNING - {"kind":"error","msg":"boom","deviceId":"dev_abcdef123456","home":"/home/alice/x"}',
                '2026-12-27 10:00:03 - server.backup - INFO - 每日全量备份完成（账号 default）',
            ]) + "\n",
            encoding="utf-8",
        )
        self.patch_log = mock.patch.object(diagnostics, "find_active_log_file",
                                           return_value=self.log_path)
        self.patch_log.start()
        self.addCleanup(self.patch_log.stop)

    def test_bundle_route_returns_sanitized_attachment(self):
        r = self.client.get("/api/diagnostics/bundle?v=1.5.3")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("attachment; filename=\"phymathia-diagnostics-", r.headers.get("content-disposition", ""))
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        body = r.json()
        self.assertEqual(body["kind"], "phymathia-diagnostics")
        self.assertEqual(body["schema"], 1)
        self.assertEqual(body["app"]["clientVersion"], "1.5.3")
        self.assertTrue(body["app"]["version"])
        self.assertIn("dataDirWritable", body["storage"])
        self.assertIn("corruptions", body["storage"])
        self.assertIn("backups", body["storage"])
        self.assertIn("embedding", body)
        log_text = body["logs"]["text"]
        self.assertIn("每日全量备份完成", log_text)
        self.assertNotIn("sk-abcdef1234567890", log_text)
        self.assertNotIn("abcdefghijklmnop", log_text)
        self.assertNotIn("f61aaf72a211", log_text)
        self.assertNotIn("dev_abcdef123456", log_text)
        self.assertNotIn("/home/alice", log_text)
        self.assertIn("account_id=acct-1", log_text)
        self.assertIn("/home/<user>/x", log_text)
        self.assertTrue(body["logs"]["meta"]["available"])
        self.assertTrue(body["redaction"]["applied"])

    def test_bundle_tolerates_missing_log(self):
        with mock.patch.object(diagnostics, "find_active_log_file", return_value=None):
            r = self.client.get("/api/diagnostics/bundle")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["logs"]["text"], "")
        self.assertFalse(body["logs"]["meta"]["available"])

    def test_embedding_status_and_verify_routes(self):
        with tempfile.TemporaryDirectory() as td:
            tok = b"tok-fake"
            onnx = b"onnx-fake"
            specs = (
                {"name": "tokenizer.json", "remote": "tokenizer.json",
                 "sha256": hashlib.sha256(tok).hexdigest(), "size": len(tok)},
                {"name": "model_int8.onnx", "remote": "onnx/model_quantized.onnx",
                 "sha256": hashlib.sha256(onnx).hexdigest(), "size": len(onnx)},
            )
            with mock.patch.dict(os.environ, {"PHYMATHIA_EMBEDDING_DIR": td, "PHYMATHIA_EMBEDDING": ""}), \
                    mock.patch.object(ef, "FILES", specs), \
                    mock.patch.object(embedding, "model_default_dir",
                                      return_value=Path(td) / "default-missing"), \
                    mock.patch.object(embedding, "_MODEL_FILE", "model_int8.onnx"), \
                    mock.patch.object(embedding, "_TOKENIZER_FILE", "tokenizer.json"):
                r = self.client.get("/api/embedding/status")
                self.assertEqual(r.status_code, 200)
                data = r.json()
                self.assertFalse(data["installed"])
                self.assertIn("download", data)
                r = self.client.get("/api/embedding/verify")
                self.assertEqual(r.status_code, 200)
                self.assertFalse(r.json()["ok"])
                (Path(td) / "tokenizer.json").write_bytes(tok)
                (Path(td) / "model_int8.onnx").write_bytes(onnx)
                r = self.client.get("/api/embedding/status")
                self.assertTrue(r.json()["installed"])
                r = self.client.get("/api/embedding/verify")
                self.assertEqual(r.status_code, 200)
                self.assertTrue(r.json()["ok"])

    def test_embedding_download_route_starts_job_and_readonly_blocked(self):
        fake_state = {"running": True, "done": False, "ok": False, "stage": "download",
                      "error": None, "file": "", "downloadedBytes": 0,
                      "totalBytes": 10, "percent": 0}
        with mock.patch.object(ef, "start_download", return_value=fake_state) as started:
            r = self.client.post("/api/embedding/download", json={"force": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["state"], fake_state)
        started.assert_called_once_with(True)
        r = self.client.post("/api/embedding/download", json={"force": False},
                             headers={"X-Phymathia-Readonly": "1"})
        self.assertEqual(r.status_code, 403)


if __name__ == "__main__":
    unittest.main()
