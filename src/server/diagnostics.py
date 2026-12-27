"""一键脱敏诊断包（用户反馈问题时附带的只读快照）。

内容：应用/运行环境版本、存储体检摘要（可写性、损坏文件数、最近备份）、
可选向量模型状态、当前服务端日志尾部（已脱敏）。不读会话正文/知识内容/密钥文件，
也不写任何东西。

脱敏规则（best-effort，分享前仍建议用户自己过目）：
- 密钥/令牌类字段值、常见供应商 key 前缀（sk-/AIza/GitHub/Slack/AWS 等）、
  Authorization Bearer 串 → `***`；
- `account_id` / `device_id` 值替换为稳定别名（`acct-1` / `dev-1`），同一日志内
  前后可对照但不暴露原值；`default` 账号保留原样便于排障；
- 本机用户目录（`C:\\Users\\<name>`、`/home/<name>`、`/Users/<name>`）用户名替换为 `<user>`。
"""

import logging
import os
import platform
import re
import time
from pathlib import Path

from . import accounts, backup, config, embedding, embedding_fetch, json_io, llm_common

BUNDLE_KIND = "phymathia-diagnostics"
BUNDLE_SCHEMA = 1
LOG_TAIL_MAX_BYTES = 128 * 1024
LOG_TAIL_MAX_LINES = 600

# ---------- 脱敏 ----------

_SECRET_KEYS = (
    r"api[_-]?key|apikey|x-api-key|authorization|auth[_-]?token|access[_-]?token|"
    r"refresh[_-]?token|api[_-]?token|secret|client[_-]?secret|password|passwd|pwd|"
    r"cookie|set[-_]cookie|token"
)
# 只匹配「键名 [:或=] 值」形态，值至少 3 个非空白/引号/逗号字符；保留键名与引号，值换 ***
_SECRET_KV_RE = re.compile(
    r"(?i)([\"']?(?:" + _SECRET_KEYS + r")[\"']?\s*[:=]\s*)([\"'])([^\"'\r\n]{1,4000}?)(\2)"
)
# 裸键值（api_key=xxx）：已脱敏值（***）与 Bearer 前缀不再重复吞掉
_SECRET_KV_BARE_RE = re.compile(
    r"(?i)([\"']?(?:" + _SECRET_KEYS + r")[\"']?\s*[:=]\s*)"
    r"(?!Bearer\b|\*\*\*)([^\s,;\"'}\]]{1,4000})"
)
_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:key|api[_-]?key|apikey|token|access_token|secret|password|auth)=)"
    r"([^&\s\"']+)"
)
_BEARER_RE = re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}")
_TOKEN_PREFIX_RES = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{8,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
)
_HOME_PATTERNS = (
    (re.compile(r"([A-Za-z]:\\Users\\)[^\\\s\"'/]+"), r"\1<user>"),
    (re.compile(r"(/home/)[^/\s\"']+"), r"\1<user>"),
    (re.compile(r"(/Users/)[^/\s\"']+"), r"\1<user>"),
)
_ID_PATTERNS = (
    ("acct", re.compile(r"(?i)((?:account_id|accountId)[\"']?\s*[:=]\s*[\"']?)([A-Za-z0-9_-]{3,64})")),
    ("dev", re.compile(r"(?i)((?:device_id|deviceId)[\"']?\s*[:=]\s*[\"']?)([A-Za-z0-9_-]{3,64})")),
)


def _redact_ids(text):
    aliases = {}

    def _sub(prefix_kind):
        def repl(m):
            prefix, value = m.group(1), m.group(2)
            if value.lower() in ("default", "true", "false", "null", "none"):
                return m.group(0)
            if value.startswith("<") and value.endswith(">"):
                return m.group(0)
            # 已是别名（重复脱敏幂等）
            if re.match(r"^(?:acct|dev)-\d+$", value):
                return m.group(0)
            key = (prefix_kind, value)
            if key not in aliases:
                n = sum(1 for k in aliases if k[0] == prefix_kind) + 1
                aliases[key] = f"{prefix_kind}-{n}"
            return prefix + aliases[key]
        return repl

    for kind, pattern in _ID_PATTERNS:
        text = pattern.sub(_sub(kind), text)
    return text


def _redact_local_roots(text):
    """把项目根与本机用户家目录整段替换掉（覆盖 /home 之外的自定义盘符路径用户名）。"""
    pairs = []
    for raw, repl in (
        (str(config.ROOT_DIR) if getattr(config, "ROOT_DIR", None) else "", "<app>"),
        (str(Path.home()) if Path.home() else "", "<home>"),
    ):
        if not raw or len(raw) <= 2:
            continue
        pairs.append((raw, repl))
        if "\\" in raw:
            pairs.append((raw.replace("\\", "\\\\"), repl))
    pairs.sort(key=lambda kv: len(kv[0]), reverse=True)
    for raw, repl in pairs:
        text = text.replace(raw, repl)
    return text


def redact_text(text):
    """对任意日志/文本做脱敏，返回同型字符串（幂等）。"""
    if not isinstance(text, str) or not text:
        return text
    out = _redact_local_roots(text)
    out = _SECRET_KV_RE.sub(lambda m: m.group(1) + m.group(2) + "***" + m.group(4), out)
    out = _QUERY_SECRET_RE.sub(lambda m: m.group(1) + "***", out)
    out = _BEARER_RE.sub(lambda m: m.group(1) + "***", out)
    out = _SECRET_KV_BARE_RE.sub(lambda m: m.group(1) + "***", out)
    for rx in _TOKEN_PREFIX_RES:
        out = rx.sub("***", out)
    for rx, repl in _HOME_PATTERNS:
        out = rx.sub(repl, out)
    out = _redact_ids(out)
    return out


# ---------- 日志定位与尾部读取 ----------

def find_active_log_file():
    """定位当前服务写入的日志文件：优先日志 handler 的 baseFilename，否则取 logs/ 最新 server-*.log。"""
    loggers = [logging.getLogger()]
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        loggers.append(logging.getLogger(name))
    for lg in loggers:
        for handler in list(getattr(lg, "handlers", []) or []):
            base = getattr(handler, "baseFilename", None)
            if not base:
                continue
            p = Path(base)
            if p.is_file() and p.name.startswith("server-"):
                return p
    log_dir = Path(config.ROOT_DIR) / "logs"
    try:
        candidates = [
            p for p in log_dir.glob("server-*.log")
            if p.is_file()
        ]
    except OSError:
        return None
    if not candidates:
        return None
    try:
        candidates.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return None
    return candidates[0]


def read_log_tail(path, max_bytes=LOG_TAIL_MAX_BYTES, max_lines=LOG_TAIL_MAX_LINES):
    """读取日志尾部，返回 (text, meta)。只读最后 max_bytes 字节，截断处半行丢弃。"""
    meta = {"file": None, "sizeBytes": 0, "returnedBytes": 0, "lines": 0,
            "truncated": False, "available": False}
    if not path:
        return "", meta
    p = Path(path)
    meta["file"] = p.name
    try:
        with open(p, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            meta["sizeBytes"] = int(size)
            start = max(0, size - int(max_bytes))
            if start > 0:
                meta["truncated"] = True
            f.seek(start)
            data = f.read()
    except OSError as e:
        meta["error"] = f"{type(e).__name__}: {e}"
        return "", meta
    text = data.decode("utf-8", errors="replace")
    if start > 0:
        nl = text.find("\n")
        if nl >= 0:
            text = text[nl + 1:]
    lines = text.splitlines()
    if len(lines) > max_lines:
        lines = lines[-max_lines:]
        meta["truncated"] = True
    text = "\n".join(lines)
    if text:
        text += "\n"
    meta.update({
        "available": True,
        "returnedBytes": len(text.encode("utf-8")),
        "lines": len(lines),
    })
    return text, meta


# ---------- 报告组装 ----------

def _app_version():
    ua = str(getattr(llm_common, "PHYMATHIA_USER_AGENT", "") or "")
    ver = ua.partition("/")[2].strip()
    return ver or "unknown"


def _safe_str(value, limit=200):
    try:
        return str(value or "")[:limit]
    except Exception:
        return ""


def _data_dir_health():
    data_dir = Path(config.DATA_DIR)
    writable = False
    try:
        writable = data_dir.exists() and os.access(data_dir, os.W_OK)
    except OSError:
        writable = False
    return {"dataDirWritable": bool(writable)}


def _corruption_summary():
    out = []
    try:
        for info in json_io.list_active_corruptions():
            path = Path(str(info.get("path") or ""))
            item = {"file": path.name, "detectedAt": info.get("detectedAt", 0)}
            try:
                item["bytes"] = int(path.stat().st_size) if path.is_file() else 0
            except OSError:
                item["bytes"] = 0
            out.append(item)
    except Exception as e:  # noqa: BLE001 - 诊断包绝不允许因单项失败打不开
        return {"items": [], "error": f"{type(e).__name__}: {e}"}
    return {"items": out}


def _backup_summary(account):
    try:
        snaps = backup.list_auto_backups(account)
    except Exception as e:  # noqa: BLE001
        return {"count": 0, "latest": None, "error": f"{type(e).__name__}: {e}"}
    latest = None
    if snaps:
        top = snaps[0] or {}
        latest = {
            "id": _safe_str(top.get("id"), 128),
            "reason": _safe_str(top.get("reason"), 32),
            "createdAt": top.get("createdAt"),
            "size": top.get("size"),
        }
    return {"count": len(snaps), "latest": latest}


def _embedding_summary():
    try:
        status = embedding.model_status()
        fetch_state = embedding_fetch.download_state()
        files = {}
        for name, info in (status.get("files") or {}).items():
            files[name] = {"present": bool(info.get("present")), "bytes": int(info.get("bytes") or 0)}
        return {
            "model": status.get("model"),
            "installed": bool(status.get("installed")),
            "enabled": bool(status.get("enabled")),
            "active": bool(status.get("active")),
            "targetDir": _safe_str(status.get("targetDir"), 400),
            "files": files,
            "download": {
                "running": bool(fetch_state.get("running")),
                "stage": fetch_state.get("stage"),
                "percent": fetch_state.get("percent"),
            },
        }
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"}


def build_bundle(account=accounts.DEFAULT_ACCOUNT, client_version="", user_agent="",
                 log_path=None, now=None):
    """生成诊断包字典（全部字段可 JSON 序列化）。"""
    ts = float(now) if now is not None else time.time()
    safe_account = accounts.validate_account_id(account)
    if log_path is None:
        log_path = find_active_log_file()
    raw_log, log_meta = read_log_tail(log_path)
    redacted_log = redact_text(raw_log)
    bundle = {
        "kind": BUNDLE_KIND,
        "schema": BUNDLE_SCHEMA,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(ts)),
        "generatedAtMs": int(ts * 1000),
        "app": {
            "version": _app_version(),
            "clientVersion": _safe_str(client_version, 40),
            "python": platform.python_version(),
            "platform": _safe_str(platform.platform(), 160),
            "implementation": _safe_str(platform.python_implementation(), 40),
        },
        "storage": {
            **_data_dir_health(),
            "corruptions": _corruption_summary(),
            "backups": _backup_summary(safe_account),
        },
        "embedding": _embedding_summary(),
        "logs": {
            "meta": log_meta,
            "text": redacted_log,
        },
        "client": {
            "userAgent": _safe_str(user_agent, 240),
        },
        "redaction": {
            "applied": True,
            "rules": ["api_keys_and_tokens", "account_device_ids_aliased", "home_dir_usernames"],
            "note": "自动脱敏为尽力而为，分享前建议快速过目日志文本。",
        },
    }
    # 兜底：targetDir 含本机用户名时也脱敏
    bundle["embedding"]["targetDir"] = redact_text(bundle["embedding"].get("targetDir") or "")
    if isinstance(bundle.get("app"), dict):
        bundle["app"]["platform"] = redact_text(bundle["app"].get("platform") or "")
    bundle["logs"]["meta"]["file"] = redact_text(str(log_meta.get("file") or "")) if log_meta.get("file") else None
    return bundle


def filename_for(now=None):
    ts = float(now) if now is not None else time.time()
    return "phymathia-diagnostics-" + time.strftime("%Y%m%d-%H%M%S", time.localtime(ts)) + ".json"
