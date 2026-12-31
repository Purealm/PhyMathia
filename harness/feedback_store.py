"""Φ 反馈存储属主模块（D5-7 甲 / A-11 / 步骤 09 落点）。

反馈文件按账号落 `data/users/<account>/harness_feedback.json`：路径经已白名单的
`server.accounts.resolve_paths(account).root` 运行时解析（不持路径常量、不 import
server.config）。`harness/api.py` 的 `POST /graph/feedback` 路由改薄——只做 JSON
解析、账号解析与「记一条 Φ 会话 feedback 事件」，读写/锁/损坏抢救/溢出归档全
在本模块：

- 锁内读-改-写（`_FEEDBACK_LOCK`，临界区无 await）；
- 非 list 的合法 JSON 不当空表覆盖：先备份原文件再按条抢救/原文归档（#496 纪律）；
- 读/解码/解析失败：坏文件原子改名 `harness_feedback.corrupt-<ts>.json` 保留原字节，
  能救的条目逐行进 `harness_feedback.archive.jsonl`，救不出打包一行 `_corrupt`；
- 超上限（FEEDBACK_MAX=2000）的旧条目逐行追加进归档 jsonl（不静默丢，T109）；
- 临时文件 + `os.replace` 原子替换热文件（绝不半截覆盖）；
- 条目写 `account_id`（归属账号）。

历史全局 `data/harness_feedback.json` 的归户迁移由 `src/server/feedback_migration.py`
完成（本模块只许用白名单符号 resolve_paths，不导入 account_devices）。
"""

import json
import logging
import os
import threading
import time
from pathlib import Path

from server.accounts import resolve_paths

logger = logging.getLogger(__name__)

# T109：反馈文件上限（旧条目溢出进归档 jsonl）。测试可 monkeypatch 本常量。
FEEDBACK_MAX = 2000

# 进程内锁：本服务单进程单事件轮，临界区内无 await 本不会交错；锁是多线程派发/
# 未来多 worker 演化时的保险（多进程部署不在此保护范围——本应用是本地单用户服务）。
_FEEDBACK_LOCK = threading.Lock()


def feedback_dir(account: str) -> Path:
    return resolve_paths(account).root


def feedback_path(account: str) -> Path:
    return feedback_dir(account) / "harness_feedback.json"


def archive_path(account: str) -> Path:
    return feedback_dir(account) / "harness_feedback.archive.jsonl"


def _safe_int(raw, default: int = 0) -> int:
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def build_entry(payload: dict, account: str) -> dict:
    """从请求载荷构造一条反馈（白名单字段 + 截长；归因三件套 T109）。"""
    model_raw = payload.get("model")
    model_name = (str((model_raw or {}).get("model") or "")
                  if isinstance(model_raw, dict) else str(model_raw or ""))
    ops = payload.get("operations") if isinstance(payload.get("operations"), list) else []
    return {
        "ts": round(time.time(), 3),
        "kind": str(payload.get("kind") or "bad")[:10],
        "instruction": str(payload.get("instruction") or "")[:500],
        "summary": str(payload.get("summary") or "")[:1000],
        "ops_count": _safe_int(payload.get("ops_count") or 0, 0),
        "phase": str(payload.get("phase") or "")[:20],
        "note": str(payload.get("note") or "")[:500],
        "session_id": str(payload.get("session_id") or "")[:100],
        # T96 反馈归因：挂上事件 id 与 Φ 会话 id，挖矿/排障时可 join 事件日志
        "event_id": str(payload.get("event_id") or "")[:48],
        "phi_session_id": str(payload.get("phi_session_id") or "")[:80],
        # T109 归因三件套：设备号、模型名、操作明细（截前 20 条）
        "model": model_name[:100],
        "device_id": str(payload.get("device_id") or payload.get("deviceId") or "")[:80],
        "operations": ops[:20],
        # D5-7 甲：反馈按账号落盘，条目自带归属账号
        "account_id": account,
    }


def record_feedback(account: str, payload: dict, max_items: int = None) -> dict:
    """把一条反馈写进 `data/users/<account>/harness_feedback.json`。

    返回 {count, archived, entry}。读写异常向上抛（路由转 500）。"""
    limit = FEEDBACK_MAX if max_items is None else int(max_items)
    entry = build_entry(payload or {}, account)
    directory = feedback_dir(account)
    directory.mkdir(parents=True, exist_ok=True)
    path = feedback_path(account)
    archive = archive_path(account)
    archived = 0
    with _FEEDBACK_LOCK:
        items = []
        if path.exists():
            raw_bytes = b""
            try:
                raw_bytes = path.read_bytes()
                items = json.loads(raw_bytes.decode("utf-8"))
            except Exception as exc:
                # 496：读/解码/解析失败绝不能当空历史继续写。坏文件先原子改名备份
                # （原文一字不动），再把能救的条目逐条 append 进归档；救不出
                # （半截 JSON / 非 UTF-8）则把原文包成一条 JSON 行归档，保持
                # 归档 jsonl「每行一条 JSON」格式不变。全程留痕。
                logger.warning("反馈文件读/解码失败，先隔离再重建（历史不丢）: %s (%s)", path, exc)
                corrupt_bytes = raw_bytes
                if not corrupt_bytes:
                    try:
                        corrupt_bytes = path.read_bytes()
                    except Exception:
                        logger.exception("读取坏反馈文件失败: %s", path)
                try:
                    backup = path.with_name(f"harness_feedback.corrupt-{int(time.time() * 1000)}.json")
                    path.replace(backup)   # 原子改名，原文保底
                    logger.warning("坏反馈文件已改名备份到 %s", backup)
                except Exception:
                    logger.exception("备份坏反馈文件失败: %s", path)
                rescued = []
                try:
                    maybe = json.loads(corrupt_bytes.decode("utf-8-sig"))
                    if isinstance(maybe, list):
                        rescued = maybe
                except Exception:
                    pass   # 半截 JSON / 非 UTF-8：走下面的原文归档
                try:
                    with open(archive, "a", encoding="utf-8") as af:
                        if rescued:
                            for old in rescued:
                                af.write(json.dumps(old, ensure_ascii=False) + "\n")
                            archived += len(rescued)
                        else:
                            af.write(json.dumps({
                                "_corrupt": True,
                                "ts": round(time.time(), 3),
                                "raw": corrupt_bytes.decode("utf-8", errors="replace")[:10000],
                            }, ensure_ascii=False) + "\n")
                            archived += 1
                    logger.warning("坏反馈文件内容已归档 %d 条到 %s", archived, archive)
                except Exception:
                    logger.exception("坏反馈文件归档失败: %s", archive)
                items = []
        if not isinstance(items, list):
            # 合法 JSON 但不是 list（如对象/字符串）：不当空表覆盖，先备份原文件再重建
            try:
                backup = path.with_name(f"harness_feedback.nonlist-{int(time.time() * 1000)}.json")
                if path.exists():
                    path.replace(backup)
                    logger.warning("非列表反馈文件已备份到 %s", backup)
            except Exception:
                logger.exception("备份非列表反馈文件失败: %s", path)
            items = []
        items.append(entry)
        if len(items) > limit:
            dropped = items[:-limit]
            items = items[-limit:]
            try:
                with open(archive, "a", encoding="utf-8") as af:
                    for old in dropped:
                        af.write(json.dumps(old, ensure_ascii=False) + "\n")
                archived += len(dropped)
            except Exception:
                logger.exception("超上限反馈条目归档失败")
        # 496：临时文件 + os.replace 原子替换，绝不半截覆盖热文件（挖掘脚本
        # 与下一次请求都只会看到「旧版」或「完整新版」之一）。
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        try:
            tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, path)
        except Exception:
            try:
                tmp.unlink()
            except Exception:
                pass
            raise
    return {"count": len(items), "archived": archived, "entry": entry}


def read_feedback(account: str) -> list:
    """读本账号反馈列表（损坏回落空表；只读，不迁移不写盘）。"""
    path = feedback_path(account)
    if not path.exists():
        return []
    try:
        items = json.loads(path.read_bytes().decode("utf-8-sig"))
    except Exception:
        return []
    return items if isinstance(items, list) else []
