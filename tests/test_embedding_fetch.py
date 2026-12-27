"""本地向量模型一键下载/校验（server/embedding_fetch.py）回归。

不触外网：用本地 ThreadingHTTPServer 扮演上游（含路径前缀），测试文件哈希校验、
镜像回退、已有完好文件跳过、坏哈希拒绝落位与状态收口。
"""

import functools
import hashlib
import http.server
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from server import embedding
from server import embedding_fetch as ef


def _spec(name, remote, data):
    return {
        "name": name,
        "remote": remote,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
    }


class _LocalFiles:
    """本地静态文件服务器，目录布局模拟 HF resolve/main 路径。"""

    def __init__(self, files):
        self.root = tempfile.TemporaryDirectory()
        base = Path(self.root.name)
        for rel, data in files.items():
            p = base / ef.MODEL_REPO / "resolve" / "main" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        class _QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args, **kwargs):
                return

        handler = functools.partial(_QuietHandler, directory=str(base))
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.root.cleanup()


class EmbeddingFetchTest(unittest.TestCase):
    def setUp(self):
        ef.reset_state()
        self.td = tempfile.TemporaryDirectory()
        self.model_dir = Path(self.td.name) / "model"
        self.env_patch = mock.patch.dict(os.environ, {
            "PHYMATHIA_EMBEDDING_DIR": str(self.model_dir),
        })
        self.env_patch.start()

    def tearDown(self):
        self.env_patch.stop()
        ef.reset_state()
        self.td.cleanup()

    def _patch_files(self, specs):
        patcher = mock.patch.object(ef, "FILES", specs)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_verify_reports_missing_ok_and_corrupt(self):
        tok = b'{"tokenizer": true}'
        onnx = b"fake-onnx-bytes" * 100
        specs = (_spec("tokenizer.json", "tokenizer.json", tok),
                 _spec("model_int8.onnx", "onnx/model_quantized.onnx", onnx))
        self._patch_files(specs)
        # 未安装
        files = ef.verify_model()
        self.assertFalse(ef.verify_ok(files))
        self.assertTrue(all(not it["present"] and not it["ok"] for it in files))
        # 安装后 OK
        self.model_dir.mkdir(parents=True, exist_ok=True)
        (self.model_dir / "tokenizer.json").write_bytes(tok)
        (self.model_dir / "model_int8.onnx").write_bytes(onnx)
        files = ef.verify_model()
        self.assertTrue(ef.verify_ok(files))
        self.assertEqual([it["name"] for it in files], ["tokenizer.json", "model_int8.onnx"])
        self.assertTrue(all(it["present"] and it["ok"] for it in files))
        # 损坏其中一个：只报那一个不 ok，另一个仍 ok
        (self.model_dir / "model_int8.onnx").write_bytes(b"corrupted")
        files = ef.verify_model()
        self.assertFalse(ef.verify_ok(files))
        by_name = {it["name"]: it for it in files}
        self.assertTrue(by_name["tokenizer.json"]["ok"])
        self.assertFalse(by_name["model_int8.onnx"]["ok"])
        self.assertEqual(by_name["model_int8.onnx"]["bytes"], len(b"corrupted"))

    def test_download_sync_falls_back_to_mirror_and_verifies(self):
        tok = b'{"tokenizer": "mirror"}'
        onnx = b"onnx-payload" * 4096
        specs = (_spec("tokenizer.json", "tokenizer.json", tok),
                 _spec("model_int8.onnx", "onnx/model_quantized.onnx", onnx))
        self._patch_files(specs)
        srv = _LocalFiles({"tokenizer.json": tok, "onnx/model_quantized.onnx": onnx})
        self.addCleanup(srv.close)
        with mock.patch.object(ef, "ENDPOINTS", ("http://127.0.0.1:1", srv.base_url)):
            final = ef.download_sync(progress=None)
        self.assertTrue(final["ok"], final)
        self.assertFalse(final["running"])
        self.assertTrue(final["done"])
        self.assertEqual(final["percent"], 100)
        self.assertEqual((self.model_dir / "tokenizer.json").read_bytes(), tok)
        self.assertEqual((self.model_dir / "model_int8.onnx").read_bytes(), onnx)
        self.assertTrue(ef.verify_ok(ef.verify_model()))
        # 临时文件不残留
        self.assertEqual(list(self.model_dir.glob("*.download.tmp")), [])

    def test_download_rejects_bad_hash_without_touching_target(self):
        wanted = b"expected-onsnx"
        specs = (_spec("tokenizer.json", "tokenizer.json", wanted),)
        self._patch_files(specs)
        srv = _LocalFiles({"tokenizer.json": b"tampered-bytes"})
        self.addCleanup(srv.close)
        with mock.patch.object(ef, "ENDPOINTS", (srv.base_url,)):
            final = ef.download_sync()
        self.assertFalse(final["ok"])
        self.assertTrue(final["done"])
        self.assertIn("校验失败", final["error"])
        self.assertFalse((self.model_dir / "tokenizer.json").exists())
        self.assertEqual(list(self.model_dir.glob("*.download.tmp")), [])

    def test_download_skips_valid_existing_files_without_network(self):
        tok = b"tok-valid"
        onnx = b"onnx-valid"
        specs = (_spec("tokenizer.json", "tokenizer.json", tok),
                 _spec("model_int8.onnx", "onnx/model_quantized.onnx", onnx))
        self._patch_files(specs)
        self.model_dir.mkdir(parents=True, exist_ok=True)
        (self.model_dir / "tokenizer.json").write_bytes(tok)
        (self.model_dir / "model_int8.onnx").write_bytes(onnx)
        with mock.patch.object(ef, "ENDPOINTS", ("http://127.0.0.1:1",)):
            final = ef.download_sync()
        self.assertTrue(final["ok"], final)
        self.assertEqual(final["percent"], 100)

    def test_start_download_background_reaches_done(self):
        data = b"bg-model"
        specs = (_spec("model_int8.onnx", "onnx/model_quantized.onnx", data),)
        self._patch_files(specs)
        srv = _LocalFiles({"onnx/model_quantized.onnx": data})
        self.addCleanup(srv.close)
        with mock.patch.object(ef, "ENDPOINTS", (srv.base_url,)):
            st = ef.start_download()
            self.assertTrue(st["running"])
            deadline = time.time() + 5
            while time.time() < deadline:
                st = ef.download_state()
                if not st["running"]:
                    break
                time.sleep(0.02)
        self.assertFalse(st["running"])
        self.assertTrue(st["ok"], st)
        self.assertTrue((self.model_dir / "model_int8.onnx").is_file())

    def test_embedding_model_status_reflects_files_and_env(self):
        with mock.patch.dict(os.environ, {"PHYMATHIA_EMBEDDING": ""}), \
                mock.patch.object(embedding, "model_default_dir",
                                  return_value=Path(self.td.name) / "default-missing"):
            st = embedding.model_status()
            self.assertFalse(st["installed"])
            self.assertTrue(st["enabled"])
            self.assertFalse(st["active"])
            self.model_dir.mkdir(parents=True, exist_ok=True)
            (self.model_dir / embedding._MODEL_FILE).write_bytes(b"x")
            (self.model_dir / embedding._TOKENIZER_FILE).write_bytes(b"y")
            st = embedding.model_status()
            self.assertTrue(st["installed"])
            self.assertTrue(st["active"])
        with mock.patch.dict(os.environ, {"PHYMATHIA_EMBEDDING": "0"}):
            st = embedding.model_status()
            self.assertTrue(st["installed"])
            self.assertFalse(st["enabled"])
            self.assertFalse(st["active"])


if __name__ == "__main__":
    unittest.main()
