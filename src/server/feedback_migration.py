"""旧全局 `data/harness_feedback.json` 一次性归户迁移器（D5-7 甲 / D-L5-11 / 步骤 09）。

背景：Φ 反馈文件此前写全局 `data/harness_feedback.json`（无账号归属）；D5-7 甲已拍
按账号分存 `data/users/<account>/harness_feedback.json`（`harness.feedback_store`
属主）。本模块负责把存量全局文件归户，放在 `src/server` 侧是因为 legacy 归户需要
`accounts.account_devices`（Q4 白名单只给 harness 放行 `accounts.resolve_paths`）。

归户规则（每条独立判定，不硬塞 default）：
1. 先按 `session_id`（画布 id）查各账号 `sessions.json` 属主：唯一命中 → 归该账号；
   命中多个账号（跨账号冲突）→ 判定冲突，留 legacy；
2. 否则按 `device_id` 在 `accounts.account_devices(account)` 找唯一归属账号；唯一命中
   → 归该账号；无命中/多账号命中 → 留 legacy；
3. 认不出或冲突的条目原样写到只读 legacy 文件
   `data/migration_legacy/harness_feedback.legacy.json`（不丢弃、不改字段）；
4. 归户条目并入目标账号 `harness_feedback.json`（已有列表追加；条目补 `account_id`）；
   目标账号反馈文件损坏时该批条目改留 legacy（不覆盖损坏文件）；
5. 迁移完成写标记 `data/migration_legacy/harness_feedback.migrated.json` 并移除旧全局
   文件（防双写）；标记存在即幂等跳过。全程持 `storage._JSON_LOCK`。
"""

import json
import logging
import time
from pathlib import Path

from . import accounts, config, storage

logger = logging.getLogger(__name__)

LEGACY_FEEDBACK_FILE = "harness_feedback.json"


def legacy_dir() -> Path:
    return Path(config.DATA_DIR) / "migration_legacy"


def legacy_file() -> Path:
    return legacy_dir() / "harness_feedback.legacy.json"


def marker_file() -> Path:
    return legacy_dir() / "harness_feedback.migrated.json"


def _account_ids() -> list:
    try:
        registry = accounts.load_registry()
    except Exception:  # noqa: BLE001 - 注册表损坏时只迁 default
        registry = {}
    ids = [accounts.DEFAULT_ACCOUNT]
    for acc in (registry or {}).keys():
        if isinstance(acc, str) and acc and acc not in ids:
            ids.append(acc)
    return ids


def migrate_legacy_feedback() -> dict:
    """把旧全局反馈文件归户到账号目录；幂等（标记存在即跳过）。返回统计。"""
    result = {"migrated": 0, "legacy": 0, "accounts": {}, "skipped": False}
    src = Path(config.DATA_DIR) / LEGACY_FEEDBACK_FILE
    with storage._JSON_LOCK:
        marker = marker_file()
        if marker.exists():
            result["skipped"] = True
            return result
        if not src.exists():
            return result
        try:
            raw = src.read_bytes()
        except OSError as e:
            logger.warning("legacy feedback read failed: %s", e)
            return result
        try:
            data = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(data, list):
                raise ValueError("feedback file is not a list")
        except Exception as e:  # noqa: BLE001 - 坏文件不归户，原样留 legacy
            logger.warning("legacy feedback file corrupt, moved to legacy archive: %s", e)
            try:
                legacy_dir().mkdir(parents=True, exist_ok=True)
                dest = legacy_file()
                if dest.exists():
                    dest.unlink()
                src.replace(dest)
            except OSError as move_err:
                logger.warning("legacy feedback corrupt move failed: %s", move_err)
            storage._write_json(marker, {
                "migratedAt": int(time.time() * 1000),
                "migrated": 0, "legacy": 0, "accounts": {}, "corrupt": True,
            })
            return result

        acc_ids = _account_ids()
        sessions_by_account = {}
        devices_by_account = {}
        for acc in acc_ids:
            paths = accounts.resolve_paths(acc)
            sess = storage._read_json(paths.sessions_path, {})
            sessions_by_account[acc] = set(sess.keys()) if isinstance(sess, dict) else set()
            try:
                devices_by_account[acc] = set(accounts.account_devices(acc) or [])
            except Exception:  # noqa: BLE001
                devices_by_account[acc] = set()

        moved = {}
        legacy_keep = []
        for entry in data:
            if not isinstance(entry, dict):
                legacy_keep.append(entry)
                continue
            sid = str(entry.get("session_id") or "")
            owners = [acc for acc in acc_ids if sid and sid in sessions_by_account.get(acc, set())]
            target = None
            if len(owners) == 1:
                target = owners[0]
            elif len(owners) > 1:
                legacy_keep.append(entry)  # 跨账号冲突：不硬塞
                continue
            else:
                dev = str(entry.get("device_id") or entry.get("deviceId") or "")
                d_owners = [acc for acc in acc_ids if dev and dev in devices_by_account.get(acc, set())]
                if len(d_owners) == 1:
                    target = d_owners[0]
                else:
                    legacy_keep.append(entry)
                    continue
            item = dict(entry)
            item["account_id"] = target
            moved.setdefault(target, []).append(item)

        for acc, entries in moved.items():
            path = accounts.resolve_paths(acc).root / "harness_feedback.json"
            existing = []
            if path.exists():
                try:
                    current = json.loads(path.read_bytes().decode("utf-8-sig"))
                    if not isinstance(current, list):
                        raise ValueError("target feedback file is not a list")
                    existing = current
                except Exception as e:  # noqa: BLE001 - 目标文件损坏：不覆盖，条目留 legacy
                    logger.warning("target feedback file unreadable for %s, keeping entries in legacy: %s", acc, e)
                    legacy_keep.extend(entries)
                    continue
            try:
                storage._write_json(path, existing + entries)
            except Exception as e:  # noqa: BLE001 - 写失败：该批条目留 legacy 不丢
                logger.warning("feedback migration write failed for %s: %s", acc, e)
                legacy_keep.extend(entries)
                continue
            result["migrated"] += len(entries)
            result["accounts"][acc] = result["accounts"].get(acc, 0) + len(entries)

        legacy_dir().mkdir(parents=True, exist_ok=True)
        if legacy_keep:
            try:
                storage._write_json(legacy_file(), legacy_keep)
                result["legacy"] = len(legacy_keep)
            except Exception as e:  # noqa: BLE001
                logger.warning("legacy feedback archive write failed: %s", e)
        try:
            src.unlink()
        except OSError as e:
            logger.warning("legacy feedback unlink failed: %s", e)
        storage._write_json(marker, {
            "migratedAt": int(time.time() * 1000),
            "migrated": result["migrated"],
            "legacy": result["legacy"],
            "accounts": result["accounts"],
        })
    return result
