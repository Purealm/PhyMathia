"""本地向量模型（bge-small-zh-v1.5 int8 ONNX）一键下载与校验。

背景（2026-12-27）：模型不随仓库分发，非技术用户要手动去 HuggingFace 下载
`onnx/model_quantized.onnx`、改名 `model_int8.onnx`、连同 `tokenizer.json` 放进
`models/bge-small-zh-v1.5/`，门槛偏高。这里收口成一份共享逻辑：
- 后端路由 `GET /api/embedding/status`、`POST /api/embedding/download`、
  `POST /api/embedding/verify`（数据管理面板按钮驱动，后台线程下载＋轮询进度）；
- CLI `scripts/ops/fetch_embedding_model.py`（无浏览器/首启前也能用）。

设计约束：
- 只写 `embedding.model_target_dir()`（env `PHYMATHIA_EMBEDDING_DIR` 优先，否则项目默认目录）；
- 先写同目录 `.download.tmp`，校验大小与 SHA-256 全部通过后再 `os.replace` 原子替换，
  绝不让半截文件冒充已安装模型；
- 官方源失败自动回退 `hf-mirror.com`（可用 `PHYMATHIA_HF_ENDPOINT` 覆盖/测试注入）；
- 已存在的文件若校验通过则跳过，损坏/缺失的单个文件才重新下载（修理成本最小）；
- 下载状态只留进程内存（不落盘），重启后归 idle；同一时刻只允许一个下载任务。
"""

import hashlib
import os
import threading
from pathlib import Path
from urllib import request as _urllib_request

from . import embedding
from .llm_common import PHYMATHIA_USER_AGENT

MODEL_REPO = "Xenova/bge-small-zh-v1.5"
ENDPOINTS = ("https://huggingface.co", "https://hf-mirror.com")

# 固定上游文件哈希：校验失败（上游悄悄改文件/下载被污染/磁盘写坏）一律拒绝落位。
# 更新模型版本时同步改 embedding.EMBED_MODEL_TAG 与这里的哈希/字节数。
FILES = (
    {
        "name": "tokenizer.json",
        "remote": "tokenizer.json",
        "sha256": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
        "size": 439125,
    },
    {
        "name": "model_int8.onnx",
        "remote": "onnx/model_quantized.onnx",
        "sha256": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
        "size": 24010842,
    },
)

_CHUNK_SIZE = 64 * 1024
_TIMEOUT_SECONDS = 30
_STATE_LOCK = threading.Lock()

_STATE = {
    "running": False,
    "done": False,
    "ok": False,
    "error": None,
    "stage": "idle",      # idle / download / verify / done / error
    "file": "",
    "downloadedBytes": 0,
    "totalBytes": 0,
    "percent": 0,
}


def _fresh_state(**overrides):
    state = {
        "running": False,
        "done": False,
        "ok": False,
        "error": None,
        "stage": "idle",
        "file": "",
        "downloadedBytes": 0,
        "totalBytes": 0,
        "percent": 0,
    }
    state.update(overrides)
    return state


def reset_state():
    """测试用：清空进程内下载状态（也用于 CLI 同步入口前复位）。"""
    with _STATE_LOCK:
        _STATE.clear()
        _STATE.update(_fresh_state())


def _set_state(**fields):
    with _STATE_LOCK:
        _STATE.update(fields)


def download_state():
    with _STATE_LOCK:
        return dict(_STATE)


def endpoint_bases():
    override = str(os.environ.get("PHYMATHIA_HF_ENDPOINT") or "").strip().rstrip("/")
    if override:
        return [override]
    return list(ENDPOINTS)


def _file_url(base, spec):
    return f"{base}/{MODEL_REPO}/resolve/main/{spec['remote']}"


def _hash_file(path):
    h = hashlib.sha256()
    total = 0
    with open(path, "rb") as f:
        while True:
            chunk = f.read(_CHUNK_SIZE)
            if not chunk:
                break
            h.update(chunk)
            total += len(chunk)
    return h.hexdigest(), total


def _file_ok(path, spec):
    try:
        if not path.is_file():
            return False
        if spec.get("size") is not None and path.stat().st_size != spec["size"]:
            return False
        digest, _size = _hash_file(path)
        return digest.lower() == str(spec["sha256"]).lower()
    except OSError:
        return False


def verify_model():
    """逐个校验目标目录里的模型文件（存在性 + 字节数 + SHA-256）。

    返回列表，每项含 name / path / present / bytes / ok / expectedSha256 / actualSha256。
    """
    target = embedding.model_target_dir()
    out = []
    for spec in FILES:
        path = target / spec["name"]
        item = {
            "name": spec["name"],
            "path": str(path),
            "present": False,
            "bytes": 0,
            "ok": False,
            "expectedSha256": spec["sha256"],
            "actualSha256": None,
        }
        try:
            if path.is_file():
                digest, size = _hash_file(path)
                item["present"] = True
                item["bytes"] = int(size)
                item["actualSha256"] = digest
                size_ok = spec.get("size") is None or int(size) == int(spec["size"])
                item["ok"] = bool(size_ok and digest.lower() == str(spec["sha256"]).lower())
        except OSError as e:
            item["error"] = f"{type(e).__name__}: {e}"
        out.append(item)
    return out


def verify_ok(files=None):
    items = files if files is not None else verify_model()
    return bool(items) and all(it.get("ok") for it in items)


def _download_one(url, tmp_path, spec, on_progress):
    """下载单个文件到临时路径并边下边算哈希；校验失败抛 ValueError。"""
    req = _urllib_request.Request(url, headers={"User-Agent": PHYMATHIA_USER_AGENT})
    expected_size = int(spec.get("size") or 0)
    hard_cap = max(expected_size * 2 + _CHUNK_SIZE, 8 * 1024 * 1024)
    digest = hashlib.sha256()
    got = 0
    try:
        with _urllib_request.urlopen(req, timeout=_TIMEOUT_SECONDS) as resp:
            status = getattr(resp, "status", 200)
            if status and int(status) >= 400:
                raise ValueError(f"HTTP {status}")
            with open(tmp_path, "wb") as out:
                while True:
                    chunk = resp.read(_CHUNK_SIZE)
                    if not chunk:
                        break
                    got += len(chunk)
                    if got > hard_cap:
                        raise ValueError("下载体积异常（超出预期上限）")
                    digest.update(chunk)
                    out.write(chunk)
                    if on_progress:
                        on_progress(got)
                    if expected_size and got > expected_size:
                        # 超出预期大小不必继续下，直接判失败（上游文件已变）
                        raise ValueError(f"下载体积不符预期（>{expected_size} 字节）")
    except Exception:
        try:
            Path(tmp_path).unlink()
        except OSError:
            pass
        raise
    if expected_size and got != expected_size:
        try:
            Path(tmp_path).unlink()
        except OSError:
            pass
        raise ValueError(f"下载大小不符：期望 {expected_size}，实际 {got}")
    actual = digest.hexdigest()
    if actual.lower() != str(spec["sha256"]).lower():
        try:
            Path(tmp_path).unlink()
        except OSError:
            pass
        raise ValueError("SHA-256 校验失败")
    return got


def _run_download(force=False):
    try:
        target = embedding.model_target_dir()
        target.mkdir(parents=True, exist_ok=True)
        total_expected = sum(int(s.get("size") or 0) for s in FILES)
        completed_bytes = 0
        for spec in FILES:
            dest = target / spec["name"]
            if not force and _file_ok(dest, spec):
                completed_bytes += int(spec.get("size") or 0)
                _set_state(
                    stage="download",
                    file=spec["name"],
                    downloadedBytes=completed_bytes,
                    totalBytes=total_expected,
                    percent=int(completed_bytes * 100 / total_expected) if total_expected else 0,
                )
                continue
            errors = []
            last_error = None
            for base in endpoint_bases():
                url = _file_url(base, spec)
                tmp_path = target / (spec["name"] + ".download.tmp")

                def _on_progress(got, _base=completed_bytes):
                    done = _base + got
                    _set_state(
                        downloadedBytes=done,
                        totalBytes=total_expected,
                        percent=min(99, int(done * 100 / total_expected)) if total_expected else 0,
                    )

                _set_state(stage="download", file=spec["name"], error=None)
                try:
                    got = _download_one(url, tmp_path, spec, _on_progress)
                    os.replace(tmp_path, dest)
                    completed_bytes += got
                    last_error = None
                    break
                except Exception as exc:  # noqa: BLE001 - 逐源回退，最后统一报错
                    last_error = exc
                    errors.append(f"{base}: {type(exc).__name__}: {exc}")
            if last_error is not None:
                raise RuntimeError("；".join(errors) or f"{spec['name']} 下载失败")
        _set_state(stage="verify", percent=99)
        checked = verify_model()
        if not verify_ok(checked):
            bad = [it["name"] for it in checked if not it.get("ok")]
            raise RuntimeError("下载后校验未通过：" + ", ".join(bad))
        _set_state(
            running=False, done=True, ok=True, error=None, stage="done",
            downloadedBytes=total_expected, totalBytes=total_expected, percent=100,
        )
        return True
    except Exception as exc:  # noqa: BLE001 - 状态里如实带回错误结论
        _set_state(
            running=False, done=True, ok=False, stage="error",
            error=str(exc)[:500],
        )
        return False


def start_download(force=False):
    """启动后台下载线程（已在跑则直接返回当前状态）。"""
    with _STATE_LOCK:
        if _STATE.get("running"):
            return dict(_STATE)
        _STATE.clear()
        _STATE.update(
            _fresh_state(running=True, done=False, ok=False, stage="download",
                         error=None, file="", downloadedBytes=0,
                         totalBytes=sum(int(s.get("size") or 0) for s in FILES),
                         percent=0),
        )
    t = threading.Thread(target=_run_download, kwargs={"force": bool(force)},
                         name="embedding-model-download", daemon=True)
    t.start()
    return download_state()


def download_sync(force=False, progress=None):
    """同步下载（CLI 用）；progress(percent, file, state) 可按需打印进度。

    返回最终状态字典。已有下载在跑时抛 RuntimeError。
    """
    with _STATE_LOCK:
        if _STATE.get("running"):
            raise RuntimeError("已有模型下载任务在进行中")
        _STATE.clear()
        _STATE.update(
            _fresh_state(running=True, done=False, ok=False, stage="download",
                         error=None, file="", downloadedBytes=0,
                         totalBytes=sum(int(s.get("size") or 0) for s in FILES),
                         percent=0),
        )
    result_holder = {}

    def _worker():
        result_holder["ok"] = _run_download(force=force)

    t = threading.Thread(target=_worker, name="embedding-model-download-sync", daemon=True)
    t.start()
    last_key = None
    while t.is_alive():
        t.join(timeout=0.5)
        if progress:
            st = download_state()
            key = (st.get("file"), int(st.get("percent") or 0), st.get("stage"))
            if key != last_key:
                last_key = key
                try:
                    progress(int(st.get("percent") or 0), st.get("file") or "", st)
                except Exception:
                    pass
    t.join()
    final = download_state()
    if progress:
        try:
            progress(int(final.get("percent") or 0), final.get("file") or "", final)
        except Exception:
            pass
    return final
