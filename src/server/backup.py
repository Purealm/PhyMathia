"""数据备份导出与导入。"""

import base64
import json
import logging
import math
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path

from . import accounts, config, context, documents, json_io, model_config_store, storage, trash, usage_stats
from .accounts import DEFAULT_ACCOUNT
from .context import _merge_message_fields, _message_identity, merge_message_lists
from .knowledge import (
    _dedupe_formula_map,
    _dedupe_knowledge,
    _normalize_formula_map,
    _normalize_knowledge,
    _strip_nonfinite_ts,
)
from . import profile as profile_mod
from .profile import PROFILES_DIR, device_key as _device_key  # 兼容外部补丁引用；新逻辑按账号目录走
from .storage import (
    _SESSION_ID_RE,
    _get_messages_path,
    _invalidate_json_cache,
    _read_json,
    _write_json,
    kv_all_data,
    kv_restore_bulk,
)

logger = logging.getLogger(__name__)

# 备份 id 末尾排序键：原纯随机 hex 后缀在同一秒内多次备份时字典序≠生成先后，
# 按文件名排序轮转会把刚写好的最新快照当旧文件删掉。改为「毫秒 3 位＋同毫秒序号 3 位」，
# 保持 <时间>-<reason>-<后缀> 三段结构不变，字典序严格等于生成先后。
_BACKUP_ID_LOCK = threading.Lock()
_BACKUP_LAST_KEY = None
_BACKUP_SEQ = 0


def _new_backup_stamp_id(reason: str) -> tuple:
    global _BACKUP_LAST_KEY, _BACKUP_SEQ
    with _BACKUP_ID_LOCK:
        now = time.time()
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
        ms = int(now * 1000) % 1000
        key = (stamp, ms)
        if key == _BACKUP_LAST_KEY:
            _BACKUP_SEQ += 1
        else:
            _BACKUP_LAST_KEY = key
            _BACKUP_SEQ = 0
        return stamp, f"{stamp}-{reason}-{ms:03d}{_BACKUP_SEQ:03d}"


def _profile_account_path(account: str) -> Path:
    """账号主画像文件路径（data/users/<account>/profile.json）。"""
    return accounts.resolve_paths(account).root / "profile.json"


def _select_backup_profiles_for_restore(profiles: dict, account: str,
                                        device_id: str = "") -> tuple:
    """从备份的 `profiles` 段挑出属于本账号的画像列表（T184）。

    - 新格式：键为账号 id（`profiles[account]`）→ 直接归属本账号；
    - 旧格式兼容：键为旧设备文件 stem → 只接受本账号注册表 `account_devices` 绑定
      或当前 `device_id` 提示折叠键匹配的条目（按 updatedAt 确定性排序合并）；
    - 两者都不命中（含陌生/孤儿设备键）→ 返回空列表，不硬塞给本账号。
    返回 `(items_list, is_new_account_key)`。
    """
    if not isinstance(profiles, dict) or not profiles:
        return [], False
    direct = profiles.get(account)
    if isinstance(direct, dict):
        return [direct], True
    allowed_stems = {str(d) for d in accounts.account_devices(account)}
    if device_id:
        allowed_stems.add(str(device_id))
        allowed_stems.add(_device_key(device_id))
    matched = [(k, v) for k, v in sorted(profiles.items())
               if isinstance(k, str) and k in allowed_stems and isinstance(v, dict)]
    matched.sort(key=lambda kv: (_item_ts(kv[1]), kv[0]))
    return [v for _, v in matched], False


_AUTO_BACKUP_KEEP = 10          # 导入/恢复前的轻量快照保留份数（不含附件字节）
_DAILY_BACKUP_KEEP = 3          # 每日全量快照（含附件字节）单独保留份数，不挤占上面的 10 份
_DAILY_BACKUP_MAX_TOTAL_BYTES = 256 * 1024 * 1024  # 每日快照合计字节软顶（恒保最新 1 份）
_SALVAGE_KEEP = 3               # 损坏修复前的原字节物理抢救目录保留份数
_AUTO_BACKUP_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")
# 备份画布桶（顶层 graphs/graphHistories）的 sid 白名单，与 storage._SESSION_ID_RE
# 同口径（kv 拆分落盘另有同款白名单，这里前置过滤是让手编备份的脏键直接丢弃）
_BACKUP_SID_RE = re.compile(r"[A-Za-z0-9_-]+")

# 586（2026-11-25）：备份覆盖补齐。四类内容与既有会话/知识不同——它们是
# 「只增不删」的补集（恢复从不删除本机现有内容），各自有体积上限：
# 附件按原始字节进 JSON（base64 涨 33%），超限的记 skipped 由 UI 说明；
# 用量/回收站/技能是纯文本，上限只是防病态体积把备份撑爆。
_UPLOAD_BACKUP_MAX_TOTAL = 64 * 1024 * 1024
_UPLOAD_FILE_ID_RE = re.compile(r"^doc_[0-9a-f]{12}$")
_USAGE_BACKUP_MAX_BYTES = 16 * 1024 * 1024
_SKILLS_BACKUP_MAX_BYTES = 4 * 1024 * 1024
_SKILL_FILE_MAX_BYTES = 512 * 1024
_TRASH_BACKUP_MAX_BYTES = 16 * 1024 * 1024
_TRASH_FILE_MAX_BYTES = 8 * 1024 * 1024
_UPLOAD_RESTORE_MAX_BYTES = 64 * 1024 * 1024
_BACKUP_TEXT_EXTS = {".md", ".txt", ".json", ".yaml", ".yml"}


def _finite_ts(value) -> float:
    """把时间戳字段归一成有限浮点；布尔/非数值/NaN/Inf 一律 0。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if math.isfinite(number) else 0.0


def _item_ts(item) -> float:
    """条目更新时间：updatedAt 优先、createdAt 兜底；非数值/非有限一律 0。

    备份合并按它取新（583/584）：手编或旧版条目可能缺字段，缺时间戳时
    不能拿「新备份」的身份去覆盖同 id 的现有条目。
    """
    if not isinstance(item, dict):
        return 0.0
    for field in ("updatedAt", "createdAt"):
        number = _finite_ts(item.get(field))
        if number:
            return number
    return 0.0


def _message_ts(message) -> float:
    """消息时间戳（毫秒）；缺字段时 0。仅用于逐项选择列表的展示与排序。"""
    if not isinstance(message, dict):
        return 0.0
    return _finite_ts(message.get("timestamp"))


def _conflict_text(value, limit: int = 80) -> str:
    """冲突列表的单行标签：压空白、截断，避免手编备份里的超长文本撑爆预览。"""
    text = " ".join(str(value or "").split())
    return text[:limit] + ("…" if len(text) > limit else "")


def _message_conflict_label(message) -> str:
    role = {"user": "我", "assistant": "AI"}.get(
        str((message or {}).get("role") or ""), str((message or {}).get("role") or "消息"))
    return role + "：" + _conflict_text((message or {}).get("content"), 60)


def _normalize_decisions(raw) -> dict:
    """逐项选择的用户决定：{类型: {条目 id: "backup"|"current"}}。

    未出现的条目沿用「保留较新」——只把用户明确翻面的条目传上来，
    预览里有上千项时请求体仍然很小。
    """
    out = {}
    if not isinstance(raw, dict):
        return out
    for kind in ("sessions", "messages", "knowledge", "formulas", "graphs"):
        part = raw.get(kind)
        if not isinstance(part, dict):
            continue
        chosen = {}
        for key, value in part.items():
            if value in ("backup", "current"):
                chosen[str(key)] = value
        if chosen:
            out[kind] = chosen
    return out


def _manual_side(decisions: dict, kind: str, key: str) -> str | None:
    part = decisions.get(kind) if isinstance(decisions, dict) else None
    if not isinstance(part, dict):
        return None
    value = part.get(str(key))
    return value if value in ("backup", "current") else None


def _sessions_map(data) -> dict:
    """sessions 两吃（dict / 旧版数组），只保留对象值。"""
    if isinstance(data, dict):
        return {str(k): v for k, v in data.items() if isinstance(v, dict)}
    if isinstance(data, list):
        out = {}
        for item in data:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or "")
            if sid:
                out[sid] = item
        return out
    return {}


def _payload_counts(payload: dict) -> dict:
    if isinstance(payload.get("accounts"), dict) and payload.get("accounts"):
        total = {"sessions": 0, "messages": 0, "knowledge": 0, "formulas": 0,
                 "graphs": 0, "profiles": 0, "skills": 0, "trash": 0}
        for section in payload["accounts"].values():
            if not isinstance(section, dict):
                continue
            counts = _payload_counts(section)
            for key in total:
                total[key] += counts.get(key, 0)
        top = _payload_counts({k: v for k, v in payload.items() if k != "accounts"})
        total.update({"kv": top.get("kv", 0), "usage": top.get("usage", 0),
                      "uploads": top.get("uploads", 0), "models": top.get("models", 0)})
        return total
    sessions = _sessions_map(payload.get("sessions"))
    messages = payload.get("messages") if isinstance(payload.get("messages"), dict) else {}
    knowledge = _normalize_knowledge(payload.get("knowledge") or {})
    formulas = _normalize_formula_map(payload.get("formulas") or {})
    kv = payload.get("kv") if isinstance(payload.get("kv"), dict) else {}
    profiles = payload.get("profiles") if isinstance(payload.get("profiles"), dict) else {}
    skills = payload.get("skills") if isinstance(payload.get("skills"), dict) else {}
    trash = payload.get("trash") if isinstance(payload.get("trash"), dict) else {}
    usage = payload.get("usage") if isinstance(payload.get("usage"), list) else []
    uploads = payload.get("uploads") if isinstance(payload.get("uploads"), dict) else {}
    upload_meta = uploads.get("meta") if isinstance(uploads.get("meta"), dict) else {}
    models = payload.get("models") if isinstance(payload.get("models"), dict) else {}
    return {
        "sessions": len(sessions),
        "messages": sum(len(v) for v in messages.values() if isinstance(v, list)),
        "knowledge": len(knowledge),
        "formulas": len(formulas),
        "graphs": sum(1 for key in kv if str(key).startswith("graph:")),
        "profiles": len(profiles),
        "kv": len(kv),
        # 586：技能按「顶层条目」计（单文件 md 与目录型各算一条）；回收站按
        # 条目目录计（顶层 `_deleted_sessions.json` 不算条目）；素材按元数据条数。
        "skills": len({str(rel).split("/")[0] for rel in skills}),
        "trash": len({str(rel).split("/")[0] for rel in trash
                      if not str(rel).startswith("_")}),
        "usage": len(usage),
        "uploads": len(upload_meta),
        "models": 1 if models.get("userModels") or models.get("activeModels") else 0,
    }


def _message_overlap(current_msgs, incoming_msgs) -> int:
    if not isinstance(current_msgs, list) or not isinstance(incoming_msgs, list):
        return 0
    keys = set()
    for msg in current_msgs:
        if isinstance(msg, dict):
            keys.add(_message_identity(msg))
    return sum(1 for msg in incoming_msgs
               if isinstance(msg, dict) and _message_identity(msg) in keys)


def _preview_backup(backup: dict, replace: bool, account: str = DEFAULT_ACCOUNT,
                    device_id: str = None, conflict: str = "newer") -> dict:
    """导入预览：只读，不改任何文件。条数 + 同名冲突 + 备份里较旧的条数。

    预览与真正导入分开，前端先给用户看「会动多少、哪些会被较旧备份盖回去」，
    再让用户确认（583 的确认＋自动备份前置）。逐项选择（manual）额外返回
    内容确有差异的冲突条目清单，供前端逐项翻面；相同条目不需要判断，不列。
    """
    # 586：预览只要条数——不读附件字节（几十 MB），元数据足以算数
    current = _build_backup_payload(account, device_id, include_files=False)
    incoming = backup if isinstance(backup, dict) else {}
    effective_conflict = "backup" if replace else (
        conflict if conflict in ("backup", "manual") else "newer")

    cur_sessions = _sessions_map(current.get("sessions"))
    inc_sessions = _sessions_map(incoming.get("sessions"))
    session_ids = set(cur_sessions) & set(inc_sessions)

    cur_msgs = current.get("messages") if isinstance(current.get("messages"), dict) else {}
    inc_msgs = incoming.get("messages") if isinstance(incoming.get("messages"), dict) else {}
    msg_overlap = 0
    for sid in set(cur_msgs) & set(inc_msgs):
        msg_overlap += _message_overlap(cur_msgs.get(sid), inc_msgs.get(sid))

    cur_knowledge = _normalize_knowledge(current.get("knowledge") or {})
    inc_knowledge = _normalize_knowledge(incoming.get("knowledge") or {})
    knowledge_ids = set(cur_knowledge) & set(inc_knowledge)

    cur_formulas = _normalize_formula_map(current.get("formulas") or {})
    inc_formulas = _normalize_formula_map(incoming.get("formulas") or {})
    formula_ids = set(cur_formulas) & set(inc_formulas)

    cur_kv = current.get("kv") if isinstance(current.get("kv"), dict) else {}
    inc_kv = incoming.get("kv") if isinstance(incoming.get("kv"), dict) else {}
    graph_keys = {str(k) for k in inc_kv if str(k).startswith("graph:")} & \
                 {str(k) for k in cur_kv if str(k).startswith("graph:")}

    items = []
    if effective_conflict == "manual":
        def add_item(kind, item_id, label, current_label, current_ts, backup_ts):
            entry = {
                "kind": kind,
                "id": item_id,
                "label": label or "",
                "currentTs": current_ts,
                "backupTs": backup_ts,
            }
            if current_label and current_label != label:
                entry["currentLabel"] = current_label
            items.append(entry)

        session_titles = {}
        for source in (cur_sessions, inc_sessions):
            for sid, session in source.items():
                title = session.get("title") if isinstance(session, dict) else None
                if title:
                    session_titles[sid] = str(title)

        for sid in session_ids:
            cur = cur_sessions.get(sid) or {}
            inc = inc_sessions.get(sid) or {}
            if cur == inc:
                continue
            add_item("sessions", sid, _conflict_text(inc.get("title") or sid),
                     _conflict_text(cur.get("title") or sid),
                     _item_ts(cur), _item_ts(inc))

        for sid in sorted(set(cur_msgs) & set(inc_msgs)):
            cur_list = cur_msgs.get(sid)
            inc_list = inc_msgs.get(sid)
            if not isinstance(cur_list, list) or not isinstance(inc_list, list):
                continue
            cur_by_id = {_message_identity(msg): msg for msg in cur_list if isinstance(msg, dict)}
            inc_by_id = {_message_identity(msg): msg for msg in inc_list if isinstance(msg, dict)}
            for identity in set(cur_by_id) & set(inc_by_id):
                cur = cur_by_id[identity]
                inc = inc_by_id[identity]
                if cur == inc:
                    continue
                add_item("messages", str(sid) + "|" + identity,
                         _message_conflict_label(inc), _message_conflict_label(cur),
                         _message_ts(cur), _message_ts(inc))

        for kid in knowledge_ids:
            cur = cur_knowledge.get(kid) or {}
            inc = inc_knowledge.get(kid) or {}
            if cur == inc:
                continue
            add_item("knowledge", kid,
                     _conflict_text(inc.get("title") or inc.get("concept") or kid),
                     _conflict_text(cur.get("title") or cur.get("concept") or kid),
                     _item_ts(cur), _item_ts(inc))

        for fid in formula_ids:
            cur = cur_formulas.get(fid) or {}
            inc = inc_formulas.get(fid) or {}
            if cur == inc:
                continue
            add_item("formulas", fid,
                     _conflict_text(inc.get("latex") or inc.get("concept") or fid),
                     _conflict_text(cur.get("latex") or cur.get("concept") or fid),
                     _item_ts(cur), _item_ts(inc))

        for key in graph_keys:
            cur = cur_kv.get(key) or {}
            inc = inc_kv.get(key) or {}
            if cur == inc:
                continue
            sid = key[len("graph:"):]
            label = _conflict_text(session_titles.get(sid) or sid)
            add_item("graphs", key, label, label, _item_ts(cur), _item_ts(inc))

        kind_order = {"sessions": 0, "messages": 1, "knowledge": 2, "formulas": 3, "graphs": 4}
        items.sort(key=lambda item: (
            kind_order.get(item["kind"], 9),
            -max(item["currentTs"], item["backupTs"]),
            item["label"],
        ))

    result = {
        "ok": True,
        "mode": "replace" if replace else "merge",
        "conflict": effective_conflict,
        "serverAvailable": True,
        "incoming": _payload_counts(incoming),
        "current": _payload_counts(current),
        "conflicts": {
            "sessions": len(session_ids),
            "messages": msg_overlap,
            "knowledge": len(knowledge_ids),
            "formulas": len(formula_ids),
            "graphs": len(graph_keys),
            "olderInBackup": {
                "sessions": sum(1 for sid in session_ids
                                if _item_ts(inc_sessions.get(sid)) < _item_ts(cur_sessions.get(sid))),
                "knowledge": sum(1 for kid in knowledge_ids
                                 if _item_ts(inc_knowledge.get(kid)) < _item_ts(cur_knowledge.get(kid))),
                "formulas": sum(1 for fid in formula_ids
                                if _item_ts(inc_formulas.get(fid)) < _item_ts(cur_formulas.get(fid))),
                "graphs": sum(1 for key in graph_keys
                              if _item_ts(inc_kv.get(key)) < _item_ts(cur_kv.get(key))),
            },
        },
    }
    if effective_conflict == "manual":
        result["items"] = items
    models_in = _sanitize_models_payload(incoming.get("models"))
    model_entries = []
    for entry in models_in.get("userModels") or []:
        if not isinstance(entry, dict):
            continue
        mid = str(entry.get("id") or "")
        if not mid:
            continue
        model_entries.append({
            "id": mid,
            "provider": str(entry.get("provider") or ""),
            "model": str(entry.get("model") or ""),
            "label": str(entry.get("label") or entry.get("model") or mid),
        })
    result["scope"] = "machine" if (
        incoming.get("scope") == "machine" or isinstance(incoming.get("accounts"), dict)
    ) else "account"
    result["models"] = {
        "entries": model_entries,
        "defaultApply": False,
        "note": "共享模型默认不覆盖；勾选条目后才按条目合并进本机共享配置",
    }
    return result


def _backup_dir(account: str = DEFAULT_ACCOUNT) -> Path:
    return Path(config.DATA_DIR) / "backups" / accounts.validate_account_id(account)


def _auto_backup_reason(stem: str) -> str:
    parts = str(stem or "").split("-")
    return parts[2] if len(parts) > 2 else "backup"


def _prune_auto_backups(directory: Path) -> None:
    """轻量快照（import/restore）与每日全量快照（daily）分开配额轮转，互不挤占。

    - 非 daily：保留最近 _AUTO_BACKUP_KEEP（10）份；
    - daily：保留最近 _DAILY_BACKUP_KEEP（3）份且合计字节不过 _DAILY_BACKUP_MAX_TOTAL_BYTES，
      但恒保最新 1 份（防单份超软顶时刚写完就被自己清掉）。
    """
    files = [p for p in directory.glob("*.json") if _AUTO_BACKUP_ID_RE.match(p.stem)]
    normal = [p for p in files if _auto_backup_reason(p.stem) != "daily"]
    daily = [p for p in files if _auto_backup_reason(p.stem) == "daily"]
    normal.sort(key=lambda p: p.stem, reverse=True)
    daily.sort(key=lambda p: p.stem, reverse=True)
    doomed = list(normal[_AUTO_BACKUP_KEEP:])
    total = 0
    for idx, path in enumerate(daily):
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        total += size
        if idx >= _DAILY_BACKUP_KEEP or (idx >= 1 and total > _DAILY_BACKUP_MAX_TOTAL_BYTES):
            doomed.append(path)
    for path in doomed:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


def _read_backup_json(path, default, strict: bool = False):
    if strict:
        return json_io.read_json_file(path, default, strict=True)
    return _read_json(path, default)


def _kv_all_data_backup(account: str, strict: bool = False) -> dict:
    if not strict:
        return kv_all_data(account)
    merged = {}
    for path in storage._kv_layer_paths(account):
        data = json_io.read_json_file(path, {}, strict=True)
        if isinstance(data, dict):
            merged.update(data)
    return merged


def _verify_written_backup(path: Path, expected_created_at: float) -> None:
    """落盘后立刻读回解析校验（自动恢复演练）：确认这份备份真的能读回完整结构。

    校验不过说明磁盘写入/读回有异常——删掉这份坏快照并抛错，绝不留下「以为有备份其实读不出」
    的假安全感，也绝不拿它去轮换掉更早的好快照。
    """
    try:
        loaded = json_io.read_json_file(path, None, strict=True)
        ok = (isinstance(loaded, dict)
              and loaded.get("version") in (3, 4)
              and loaded.get("backupCreatedAt") == expected_created_at
              and isinstance(loaded.get("sessions"), dict)
              and isinstance(loaded.get("kv"), dict))
    except Exception as exc:
        path.unlink(missing_ok=True)
        raise RuntimeError(f"备份写入后读回校验失败，已删除坏备份文件：{exc}") from exc
    if not ok:
        path.unlink(missing_ok=True)
        raise RuntimeError("备份写入后读回校验不一致，已取消本次备份")


def create_auto_backup(account: str = DEFAULT_ACCOUNT, device_id: str = None,
                       reason: str = "import", include_files: bool = None) -> dict:
    """把当前账号数据落到 data/backups/<账号>/。

    - reason="import"/"restore"：轻量快照（不含附件字节，保留最近 10 份）——导入/恢复前的安全网；
    - reason="daily"：每日全量快照（含附件字节，独立保留最近 3 份＋256MB 配额）。
    两种快照都在生成前做严格读（strict=True）：任一账号 JSON 文件损坏就拒绝生成空壳假备份，
    绝不用空壳把历史好快照轮换掉。写盘开 fsync 并读回校验。失败直接抛给调用方。
    """
    reason = re.sub(r"[^a-z0-9_-]", "", str(reason or "import").lower())[:24] or "import"
    if include_files is None:
        include_files = reason == "daily"
    # 严格构建：遇到损坏 JSON 会抛 StorageCorruptionError（坏文件原字节已在读取时留底 .bak）
    payload = _build_backup_payload(account, device_id, include_files=bool(include_files), strict=True)
    payload["backupReason"] = reason
    payload["backupCreatedAt"] = time.time()
    directory = _backup_dir(account)
    directory.mkdir(parents=True, exist_ok=True)
    _stamp, backup_id = _new_backup_stamp_id(reason)
    path = directory / (backup_id + ".json")
    with json_io.durable_writes():
        _write_json(path, payload)
    _verify_written_backup(path, payload["backupCreatedAt"])
    _prune_auto_backups(directory)
    stat = path.stat()
    return {
        "id": backup_id,
        "createdAt": int(stat.st_mtime * 1000),
        "size": stat.st_size,
        "reason": reason,
        "counts": _payload_counts(payload),
        "uploadsSkipped": int((payload.get("uploads") or {}).get("skipped") or 0),
        "verified": True,
    }


_DAILY_BACKUP_LOCK = threading.Lock()


def run_daily_backup_if_due(account: str = DEFAULT_ACCOUNT, force: bool = False):
    """当天尚未生成 daily 全量快照时生成一份；返回备份元信息（未到期或失败返回 None）。

    由 main.py lifespan 后台任务周期调用（后台线程 to_thread 跑，不占事件循环）。
    遇到文件损坏只记 error 并跳过——宁可少做一份快照，也不造空壳顶替好快照。
    """
    if not _DAILY_BACKUP_LOCK.acquire(blocking=False):
        return None
    try:
        directory = _backup_dir(account)
        today = time.strftime("%Y%m%d", time.localtime())
        if not force and directory.is_dir():
            for existing in directory.glob(f"{today}-*-daily-*.json"):
                if _auto_backup_reason(existing.stem) == "daily":
                    return None
        try:
            meta = create_auto_backup(account, None, reason="daily")
            logger.info("每日全量备份完成（账号 %s）：%s（含附件，skipped=%d）",
                        account, meta["id"], meta.get("uploadsSkipped", 0))
            return meta
        except (json_io.StorageCorruptionError, json_io.StorageReadError) as exc:
            logger.error("每日备份已跳过：数据文件损坏或读取失败，拒绝生成空壳备份（账号 %s）：%s", account, exc)
            return None
        except Exception as exc:  # noqa: BLE001 - 后台附带任务不能影响服务
            logger.warning("每日备份失败（账号 %s）：%s", account, exc)
            return None
    finally:
        _DAILY_BACKUP_LOCK.release()


def list_auto_backups(account: str = DEFAULT_ACCOUNT) -> list:
    directory = _backup_dir(account)
    if not directory.exists():
        return []
    out = []
    for path in directory.glob("*.json"):
        if not _AUTO_BACKUP_ID_RE.match(path.stem):
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        out.append({
            "id": path.stem,
            "createdAt": int(stat.st_mtime * 1000),
            "size": stat.st_size,
            "reason": _auto_backup_reason(path.stem),
        })
    out.sort(key=lambda item: item["id"], reverse=True)
    return out


def read_auto_backup(account: str = DEFAULT_ACCOUNT, backup_id: str = "") -> dict:
    """按 id 读一份自动备份；id 白名单校验防路径穿越。

    注意：必须用 strict=True 且 default=None——旧版 _read_json(path, None) 在文件缺失/损坏时
    因 `default if default is not None else {}` 返回 `{}`，会被当成空备份 replace 恢复到线上抹空数据！
    """
    text = str(backup_id or "")
    if not _AUTO_BACKUP_ID_RE.match(text):
        raise ValueError("备份 id 不合法")
    path = _backup_dir(account) / (text + ".json")
    payload = json_io.read_json_file(path, None, strict=True)
    if not isinstance(payload, dict):
        raise FileNotFoundError("备份不存在")
    return payload


def _uploads_dir() -> Path:
    """附件目录。调用时由 config.DATA_DIR 派生——config.UPLOAD_DIR 是 import 期
    捕获的常量，测试补丁 DATA_DIR 后不会跟着变（accounts.resolve_paths 同款口径）。"""
    return Path(config.DATA_DIR) / "uploads"


def _uploads_meta_path() -> Path:
    return Path(config.DATA_DIR) / "uploads.json"


def _usage_dir() -> Path:
    """用量账本目录。同样调用时由 config.DATA_DIR 派生：usage_stats.USAGE_DIR 是
    import 期捕获的常量，隔离测试把 DATA_DIR 改到临时目录后它仍指真仓库。"""
    return Path(config.DATA_DIR) / "usage"


def _safe_rel_path(value):
    """备份里的相对路径 → 安全 Path；绝对路径/盘符/`..`/隐藏文件一律拒绝。

    手编备份能把任意字符串塞进 skills/trash 的文件名——这里只放行纯相对
    路径（最多 6 段），写入前再由调用方拼到固定根目录下。
    """
    text = str(value or "").replace("\\", "/").strip()
    if not text or "\x00" in text or text.startswith("/") or text.startswith("~"):
        return None
    parts = []
    for part in text.split("/"):
        if part in ("", "."):
            continue
        if part == ".." or ":" in part or part.startswith("."):
            return None
        parts.append(part)
    if not parts or len(parts) > 6:
        return None
    return Path(*parts)


def _collect_text_tree(base: Path, max_total: int, max_file: int) -> dict:
    """把目录下的文本文件收成 {相对路径: 文本}；二进制/超限文件跳过。"""
    files = {}
    if not base.is_dir():
        return files
    total = 0
    for path in sorted(base.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in _BACKUP_TEXT_EXTS:
            continue
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if size > max_file or total + size > max_total:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        files[path.relative_to(base).as_posix()] = text
        total += size
    return files


def _usage_signature(value):
    """用量条目去重签名：按 key 排序的规范 JSON（同一条记录写法不同也能认）。"""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return "raw:" + value.strip()
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError):
        return "raw:" + str(value)


def _collect_usage(account: str = None) -> list:
    """用量账本。account=None 收全量（整机搬家）；给账号时只收带该 accountId 的记录
    （历史无 accountId 的旧行不归属任何账号，仅在整机包里出现）。"""
    base = _usage_dir()
    entries = []
    total = 0
    if not base.is_dir():
        return entries
    for path in sorted(base.glob("*.jsonl")):
        try:
            raw = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict):
                continue
            if account is not None and str(entry.get("accountId") or "") != account:
                continue
            entries.append(entry)
            total += len(line) + 1
            if total >= _USAGE_BACKUP_MAX_BYTES:
                return entries
    return entries


def _upload_belongs_to_account(entry: dict, account: str) -> bool:
    """附件归属判定（D5-6）：owners 含该账号，或 refs 有该账号引用；无 owners/refs 的
    历史旧条目归默认账号（旧数据无归属登记，不把别人附件装进非默认账号的备份）。"""
    owners = entry.get("owners")
    if isinstance(owners, list) and owners:
        if account in [str(x) for x in owners]:
            return True
    refs = entry.get("refs")
    if isinstance(refs, list) and refs:
        for ref in refs:
            if isinstance(ref, dict) and str(ref.get("accountId") or "") == account:
                return True
    if not owners and not refs:
        return account == DEFAULT_ACCOUNT
    return False


def _collect_uploads(include_files: bool = True, strict: bool = False, account: str = None) -> dict:
    """素材篮附件：元数据照抄 + 文件字节（base64）。

    只收「元数据在、.bin 也在」的条目（本机就有元数据残留但文件已不在的旧账，
    收进去只会在新机器上变成断卡）。总量超 _UPLOAD_BACKUP_MAX_TOTAL 时按
    savedAt 新→旧收录，其余记 skipped 供 UI 说明。account 给定时只收该账号
    owners/refs 涉及的附件（D5-6 当前学习档案不再装别人的附件）。
    """
    meta = _read_backup_json(_uploads_meta_path(), {}, strict=strict)
    if not isinstance(meta, dict):
        meta = {}
    upload_dir = _uploads_dir()
    out_meta, files, fulltext = {}, {}, {}
    total = 0
    skipped = 0
    ordered = sorted(
        ((fid, entry) for fid, entry in meta.items()
         if _UPLOAD_FILE_ID_RE.match(str(fid)) and isinstance(entry, dict)
         and (account is None or _upload_belongs_to_account(entry, account))),
        key=lambda pair: -_finite_ts(pair[1].get("savedAt")),
    )
    for file_id, entry in ordered:
        path = upload_dir / (str(file_id) + ".bin")
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if total + size > _UPLOAD_BACKUP_MAX_TOTAL:
            skipped += 1
            continue
        clean_meta = {
            "id": str(file_id),
            "filename": str(entry.get("filename") or ""),
            "savedAt": entry.get("savedAt"),
        }
        if isinstance(entry.get("owners"), list):
            clean_meta["owners"] = [str(x) for x in entry["owners"] if str(x)]
        if isinstance(entry.get("refs"), list):
            clean_meta["refs"] = [r for r in entry["refs"] if isinstance(r, dict)]
        out_meta[str(file_id)] = clean_meta
        total += size
        if not include_files:
            continue
        try:
            files[str(file_id)] = base64.b64encode(path.read_bytes()).decode("ascii")
        except OSError:
            out_meta.pop(str(file_id), None)
            total -= size
            continue
        txt = upload_dir / (str(file_id) + ".txt")
        if txt.is_file():
            try:
                fulltext[str(file_id)] = txt.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                pass
    return {"meta": out_meta, "files": files, "fulltext": fulltext,
            "skipped": skipped, "bytes": total}


def _sanitize_models_payload(data) -> dict:
    """模型配置只留非密钥字段：密钥住 auth.json，任何 apiKey/组密钥都不进备份。"""
    if not isinstance(data, dict):
        return {}
    models = []
    value = data.get("userModels")
    if isinstance(value, list):
        for item in value:
            if not isinstance(item, dict):
                continue
            models.append({k: v for k, v in item.items()
                           if k not in ("apiKey", "api_key", "key")})
    out = {
        "userModels": models,
        "activeModels": dict(data.get("activeModels")) if isinstance(data.get("activeModels"), dict) else {},
        "disabledProviders": dict(data.get("disabledProviders")) if isinstance(data.get("disabledProviders"), dict) else {},
        "updatedAt": _finite_ts(data.get("updatedAt")),
    }
    if isinstance(data.get("revision"), (int, float)) and not isinstance(data.get("revision"), bool):
        out["revision"] = int(data.get("revision") or 0)
    return out


def _sanitize_skills_state(data) -> dict:
    """技能开关只收已知形状：router 布尔、disabled 字符串数组、scope 字符串数组表。"""
    if not isinstance(data, dict):
        return {}
    disabled = []
    for item in (data.get("disabled") or []):
        text = str(item or "")[:64]
        if text and text not in disabled:
            disabled.append(text)
        if len(disabled) >= 200:
            break
    scope = {}
    raw_scope = data.get("scope")
    if isinstance(raw_scope, dict):
        for key, value in list(raw_scope.items())[:200]:
            if isinstance(value, list):
                modules = [str(item)[:64] for item in value if str(item)][:32]
                scope[str(key)[:64]] = modules
    return {"router": bool(data.get("router", True)), "disabled": disabled, "scope": scope}


def _collect_skills(account: str = DEFAULT_ACCOUNT) -> dict:
    return _collect_text_tree(accounts.resolve_paths(account).skills_dir,
                              _SKILLS_BACKUP_MAX_BYTES, _SKILL_FILE_MAX_BYTES)


def _collect_skills_state(account: str = DEFAULT_ACCOUNT, strict: bool = False) -> dict:
    return _sanitize_skills_state(
        _read_backup_json(accounts.resolve_paths(account).root / "skills_state.json", {}, strict=strict))


def _collect_trash(account: str = DEFAULT_ACCOUNT) -> dict:
    return _collect_text_tree(accounts.resolve_paths(account).trash_dir,
                              _TRASH_BACKUP_MAX_BYTES, _TRASH_FILE_MAX_BYTES)


def _collect_models(account: str = DEFAULT_ACCOUNT, strict: bool = False) -> dict:
    """共享模型配置的非密钥参考快照（模型槽位/供应商开关/条目，永不含量钥）。"""
    path = model_config_store.shared_models_path()
    return _sanitize_models_payload(_read_backup_json(path, {}, strict=strict))


def _registered_accounts_for_backup() -> list:
    """整机备份的账号名单：default ＋ 注册表在册账号（读注册表失败退回仅 default）。"""
    out = [DEFAULT_ACCOUNT]
    try:
        registry = accounts.load_registry()
        if isinstance(registry, dict):
            for account in sorted(registry.keys()):
                if isinstance(account, str) and account and account != DEFAULT_ACCOUNT:
                    out.append(account)
    except Exception:  # noqa: BLE001 - 备份不因注册表缓存异常中断
        pass
    return out


def _graph_state_from_kv(kv_data, sid: str, sessions: dict):
    """从备份/导出的 kv 合并视图里找该会话的画布图状态（兼容别名 graph:<sessionId>）。"""
    if not isinstance(kv_data, dict):
        return None
    candidates = [sid]
    entry = sessions.get(sid) if isinstance(sessions, dict) else None
    if isinstance(entry, dict):
        alias = str(entry.get("sessionId") or "")
        if alias and alias != sid:
            candidates.append(alias)
    for cand in candidates:
        graph = kv_data.get(f"graph:{cand}")
        if isinstance(graph, dict):
            return graph
    plain = kv_data.get("graph")
    return plain if isinstance(plain, dict) else None


_MESSAGE_GRAPH_FIELDS = (
    "branchType", "branch", "branchId", "branchLabel", "parentId",
    "sourceModule", "moduleKey", "fromPort", "position", "duration",
    "summary", "summary_detail", "attribute", "modules", "interrupted", "aborted",
)


def _message_to_graph_node(msg: dict) -> dict:
    """与前端 session.js `_messageToGraphCustomNode` 同口径的 fromMessage 节点。"""
    role = "user" if str(msg.get("role") or "") == "user" else "assistant"
    kind = "user" if role == "user" else "answer"
    ts = msg.get("timestamp")
    if ts is None:
        ts = int(time.time() * 1000)
    digits = re.sub(r"[^0-9]", "", str(ts))
    if not digits:
        digits = uuid.uuid4().hex[:6]
    node = {
        "id": ("q-" if role == "user" else "a-") + digits,
        "kind": kind,
        "role": role,
        "fromMessage": True,
        "content": str(msg.get("content") or ""),
        "timestamp": ts,
        "legacyTimestamp": msg.get("legacyTimestamp") if msg.get("legacyTimestamp") is not None else ts,
        "createdAt": ts,
    }
    for field in _MESSAGE_GRAPH_FIELDS:
        val = msg.get(field)
        if val not in (None, ""):
            node[field] = val
    return node


def _merge_messages_into_graph_state(state: dict, messages: list) -> dict:
    """把消息列表合并进画布图状态（graph 主事实源）：按 id 或时间戳+角色更新/追加
    fromMessage 节点，并清掉恢复消息对应的删除墓碑（与前端 mergeMessagesIntoGraphState 同口径）。"""
    next_state = dict(state) if isinstance(state, dict) else {}
    raw_nodes = next_state.get("customNodes")
    nodes = list(raw_nodes) if isinstance(raw_nodes, list) else []
    harness_deleted = dict(next_state.get("harnessDeleted")) if isinstance(next_state.get("harnessDeleted"), dict) else None
    deleted_ts = dict(next_state.get("deletedMessageTimestamps")) if isinstance(next_state.get("deletedMessageTimestamps"), dict) else None
    for msg in (messages or []):
        if not isinstance(msg, dict):
            continue
        cn = _message_to_graph_node(msg)
        idx = -1
        for i, n in enumerate(nodes):
            if not isinstance(n, dict) or not n.get("fromMessage"):
                continue
            if (str(n.get("id") or "") == str(cn["id"])
                    or (n.get("timestamp") is not None
                        and str(n.get("timestamp")) == str(cn["timestamp"])
                        and str(n.get("role") or "") == str(cn["role"] or ""))):
                idx = i
                break
        if idx >= 0:
            merged = dict(nodes[idx])
            merged.update(cn)
            nodes[idx] = merged
        else:
            nodes.append(cn)
        if harness_deleted is not None and cn["id"] in harness_deleted:
            harness_deleted.pop(cn["id"], None)
        if deleted_ts is not None and str(cn["timestamp"]) in deleted_ts:
            deleted_ts.pop(str(cn["timestamp"]), None)
    if nodes or "customNodes" in next_state:
        next_state["customNodes"] = nodes
    if harness_deleted is not None:
        next_state["harnessDeleted"] = harness_deleted
    if deleted_ts is not None:
        next_state["deletedMessageTimestamps"] = deleted_ts
    return next_state


def _collect_account_section(account: str, device_id: str = None, include_files: bool = True,
                             strict: bool = False) -> dict:
    """收集单账号学习资产（不含模型/用量/附件这三类跨账号或共享内容）。"""
    paths = accounts.resolve_paths(account)
    sessions = _read_backup_json(paths.sessions_path, {}, strict=strict)
    if not isinstance(sessions, dict):
        sessions = {}
    # C-1：消息段以图为主事实源导出（graph:<sid> 投影 + 旧 messages 只读兼容合并），
    # 与 GET /messages 读到的聊天完全一致；kv 段先读好供投影复用（strict 仍逐文件严格读）。
    kv_data = _kv_all_data_backup(account, strict=strict)
    messages = {}
    for sid in sessions:
        if not isinstance(sessions[sid], dict):
            continue
        try:
            path = _get_messages_path(sid, account)
        except ValueError:
            # 历史脏键（非法 id 曾经能写进 sessions.json）：跳过而不是让
            # 整个导出 500——写入口已加同口径校验，这里只做纵深防御
            continue
        value = _read_backup_json(path, [], strict=strict)
        legacy_msgs = value if isinstance(value, list) else []
        graph_state = _graph_state_from_kv(kv_data, sid, sessions)
        if graph_state is not None:
            messages[sid] = context.project_graph_state_to_messages(graph_state, legacy_msgs)
        else:
            messages[sid] = [dict(m) for m in legacy_msgs if isinstance(m, dict)]
    for path in sorted(paths.messages_dir.glob("*.json")):
        sid = path.stem
        if sid in messages:
            continue
        value = _read_backup_json(path, [], strict=strict)
        legacy_msgs = value if isinstance(value, list) else []
        graph_state = _graph_state_from_kv(kv_data, sid, sessions)
        if graph_state is not None:
            messages[sid] = context.project_graph_state_to_messages(graph_state, legacy_msgs)
        else:
            messages[sid] = [dict(m) for m in legacy_msgs if isinstance(m, dict)]
    # 画像按账号目录打包（T184）：`profiles` dict 键为账号 id，值为本账号 profile.json
    # 原样 JSON（不含任何 API Key）；文件不存在则为 {}。device_id 不参与定位。
    profiles = {}
    prof_path = _profile_account_path(account)
    if prof_path.exists():
        value = _read_backup_json(prof_path, None, strict=strict)
        if isinstance(value, dict):
            profiles[account] = value
    if isinstance(kv_data, dict):
        # 步骤 09：知识/公式同步内部状态（revision + clientOpId 幂等表）是基础设施
        # 键、不是用户数据——不进备份载荷（恢复后旧 revision 反而会与库存错位）
        kv_data = {k: v for k, v in kv_data.items()
                   if k not in ("knowledge_sync_meta", "formula_sync_meta")}
    return {
        "sessions": sessions,
        "messages": messages,
        "knowledge": _read_backup_json(paths.knowledge_path, {}, strict=strict),
        "formulas": _read_backup_json(paths.formulas_path, {}, strict=strict),
        # 合并视图：主文件 + data/kv/ 会话文件（graph:<sid> 等会话键已拆分存放）
        "kv": kv_data,
        "profiles": profiles,
        # 586 覆盖补齐：技能与技能开关、回收站（模型槽位/用量/素材见外层）
        "skills": _collect_skills(account),
        "skillsState": _collect_skills_state(account, strict=strict),
        "trash": _collect_trash(account),
    }


def _build_backup_payload(account: str = DEFAULT_ACCOUNT, device_id: str = None,
                          include_files: bool = True, strict: bool = False,
                          scope: str = "account") -> dict:
    """构建备份包（D5-6 甲）。

    - scope='account'（默认）：当前学习档案——本账号学习资产、本账号 accountId 的
      用量记录、本账号 owners/refs 涉及的附件字节，附共享非密钥 models 参考快照；
    - scope='machine'：本机全部档案——顶层仍是调用账号资产（兼容旧读取），另带
      `accounts`（全部在册账号各自资产）、全量用量、物理去重附件仓库与共享 models。
    两类备份都永不包含任何明文密钥、`auth.json` 与 `migration_legacy/`。
    """
    scope = str(scope or "account").lower()
    if scope not in ("account", "machine"):
        raise ValueError("scope must be account or machine")
    if scope == "machine":
        all_accounts = _registered_accounts_for_backup()
        per_account = {}
        for acc in all_accounts:
            per_account[acc] = _collect_account_section(
                acc, device_id if acc == account else None,
                include_files=include_files, strict=strict)
        base = per_account.get(account) or per_account.get(all_accounts[0]) or {}
        return {
            "version": 4,
            "scope": "machine",
            "exportedAt": time.time(),
            **base,
            "accounts": per_account,
            "models": _collect_models(strict=strict),
            "usage": _collect_usage(None),
            "uploads": _collect_uploads(include_files=include_files, strict=strict, account=None),
        }
    return {
        "version": 4,
        "scope": "account",
        "exportedAt": time.time(),
        **_collect_account_section(account, device_id, include_files=include_files, strict=strict),
        "models": _collect_models(strict=strict),
        "usage": _collect_usage(account),
        "uploads": _collect_uploads(include_files=include_files, strict=strict, account=account),
    }


def _restore_sessions(data: dict, replace: bool, account: str = DEFAULT_ACCOUNT,
                      conflict: str = "newer", decisions: dict = None) -> int:
    paths = accounts.resolve_paths(account)
    existing = _read_json(paths.sessions_path, {})
    sessions = {} if replace or not isinstance(existing, dict) else existing
    if not isinstance(data, (dict, list)):
        return 0
    count = 0
    restored = []
    entries = data.items() if isinstance(data, dict) else [(None, item) for item in data]
    for raw_key, sdata in entries:
        if not isinstance(sdata, dict):
            continue
        sid = str(sdata.get("id") or raw_key or "")
        # 导入侧同口径校验：非法 id 不落盘（否则一条脏键毒化 sessions.json，
        # 备份导出永久 500 且 DELETE 拒收删不掉）
        if not sid or not _SESSION_ID_RE.match(sid):
            continue
        now = int(time.time() * 1000)
        incoming = {
            "id": sid,
            "title": sdata.get("title", "新对话"),
            "icon": sdata.get("icon", ""),
            "sessionId": sdata.get("sessionId", ""),
            "createdAt": sdata.get("createdAt", now),
            "updatedAt": sdata.get("updatedAt", now),
        }
        # 584：合并模式下同名会话按 updatedAt 取新——旧设备/旧缓存导出的备份
        # 不能把服务端后来改过的标题与活动时间盖回去。replace 与显式「以备份
        # 为准」仍按备份写。逐项选择（manual）只在用户明确翻面的条目上偏离
        # 较新规则，其余仍按时间取新。
        current = sessions.get(sid)
        side = _manual_side(decisions or {}, "sessions", sid) if conflict == "manual" else None
        if not replace and conflict != "backup":
            if side == "current" and isinstance(current, dict):
                continue
            if side != "backup" and isinstance(current, dict) \
                    and _item_ts(current) > _item_ts(incoming):
                continue
        sessions[sid] = incoming
        count += 1
        restored.append(sid)
    paths.sessions_path.parent.mkdir(parents=True, exist_ok=True)
    _write_json(paths.sessions_path, sessions)
    # T271：恢复出的会话若还在「已删登记表」里，同步除名——否则恢复后改名/推
    # 消息/同步全被墓碑闸门拒收（备份导入是用户明确要回来的数据，等同回收站恢复）。
    # 只清本次导入新增的 id：存量活会话不在册，逐个空写一遍纯浪费
    for sid in restored:
        trash.tombstone_unregister(paths, sid)
    return count


def _restore_messages(data: dict, sessions: dict, replace: bool, account: str = DEFAULT_ACCOUNT,
                      conflict: str = "newer", decisions: dict = None,
                      touched_sids: list = None, final_by_sid: dict = None) -> int:
    paths = accounts.resolve_paths(account)
    if replace:
        paths.messages_dir.mkdir(parents=True, exist_ok=True)
        for path in paths.messages_dir.glob("*.json"):
            path.unlink(missing_ok=True)
        # 551：replace 先清空消息，同口径清掉本账号旧可读归档——否则不在备份名单里
        # 的会话旧 .md 会原样残留成「删不掉的第二份历史」。归档在下方全量落盘后重建。
        history_dir = storage.history_dir(account)
        if history_dir.is_dir():
            for old in history_dir.glob("*.md"):
                old.unlink(missing_ok=True)
    if not isinstance(data, dict):
        return 0
    alias_to_sid = {}
    for sid, sdata in sessions.items():
        if isinstance(sdata, dict) and sdata.get("sessionId"):
            alias_to_sid[sdata["sessionId"]] = sid
    count = 0
    for raw_sid, msgs in data.items():
        sid = alias_to_sid.get(raw_sid, raw_sid)
        if not isinstance(msgs, list):
            continue
        try:
            msgs_path = _get_messages_path(sid, account)
        except ValueError:
            continue
        if replace:
            final_msgs = msgs
        else:
            # 584：消息按时间戳逐条合并，而不是整份覆盖。默认现有服务端数据
            # 在前（内容冲突时现有版本赢）；用户显式选「以备份为准」时备份在前。
            # C-1：现有消息以图投影为准（含旧消息文件只读兼容），不再只读旧文件。
            existing = context.project_graph_to_messages(sid, account)
            if not isinstance(existing, list):
                existing = []
            if conflict == "backup":
                final_msgs = merge_message_lists(msgs, existing)
            elif conflict == "manual":
                final_msgs = merge_message_lists(existing, msgs)
                overrides = (decisions or {}).get("messages") or {}
                if isinstance(overrides, dict) and overrides:
                    cur_by_id = {_message_identity(msg): msg
                                 for msg in existing if isinstance(msg, dict)}
                    inc_by_id = {_message_identity(msg): msg
                                 for msg in msgs if isinstance(msg, dict)}
                    rebuilt = []
                    for msg in final_msgs:
                        identity = _message_identity(msg)
                        side = overrides.get(str(raw_sid) + "|" + identity)
                        if side is None and sid != raw_sid:
                            side = overrides.get(str(sid) + "|" + identity)
                        if side == "backup" and identity in inc_by_id:
                            rebuilt.append(_merge_message_fields(
                                inc_by_id[identity], cur_by_id.get(identity, {})))
                        elif side == "current" and identity in cur_by_id:
                            rebuilt.append(_merge_message_fields(
                                cur_by_id[identity], inc_by_id.get(identity, {})))
                        else:
                            rebuilt.append(msg)
                    final_msgs = rebuilt
            else:
                final_msgs = merge_message_lists(existing, msgs)
        _write_json(msgs_path, final_msgs)
        if final_by_sid is not None:
            final_by_sid[sid] = final_msgs
        if touched_sids is not None and sid not in touched_sids:
            touched_sids.append(sid)
        count += len(final_msgs)
    return count


def _rebuild_restored_archives(touched_sids: list, saved_sessions: dict, replace: bool,
                               account: str = DEFAULT_ACCOUNT) -> None:
    """消息与 kv 全量恢复完成后，同步受影响会话的可读 Markdown 归档（#551）。

    必须在 kv_restore_bulk 之后调用：write_message_archive 会读 kv/<sid>.json 里的
    graph:<sid> 画布节点与 sessions.json 标题，提前建会写入旧画布/旧标题。
    归档是消息本体的副本，单会话重建失败只告警不拖垮整个恢复。
    """
    if replace:
        # replace 已在前面清掉全部旧 .md，这里把恢复后仍存活于名单的会话补齐重建
        # （含备份里只带画布/标题没带 messages 条目的会话）。
        candidates = list(saved_sessions.keys()) if isinstance(saved_sessions, dict) else list(touched_sids)
        extra = [s for s in touched_sids if s not in candidates]
        sids_to_build = list(dict.fromkeys(list(candidates) + extra))
    else:
        sids_to_build = list(touched_sids)
    for sid in sids_to_build:
        try:
            # 先按 sid 尾 8 位清旧文件：标题改过会换文件名，且内容空时不残留旧归档。
            # C-1：消息由统一图投影派生（messages=None），不只读旧消息文件。
            storage.remove_message_archive(sid, account)
            storage.write_message_archive(sid, None, account)
        except Exception as exc:  # noqa: BLE001 - 归档是副本，写失败不影响恢复结果
            logger.warning(f"restore: rebuild message archive for {sid} failed: {exc}")


def _restore_target_paths(account: str = DEFAULT_ACCOUNT, extra_upload_ids=None) -> list:
    p = accounts.resolve_paths(account)
    paths = [p.sessions_path, p.knowledge_path, p.formulas_path, p.kv_path,
             # 586：模型槽位会整包覆盖、技能文件在 replace 下会先清空——三者
             # 都进回滚快照；回收站与墓碑登记表会被同名覆盖/除名，也一并纳入
             p.root / "models.json", p.root / "skills_state.json",
             _uploads_meta_path(),
             trash.deleted_registry_path(p),
             trash.knowledge_deleted_registry_path(p),
             trash.formulas_deleted_registry_path(p)]
    # 附件字节：_restore_uploads 在 replace 下会覆盖同名 .bin/.txt，凡本次备份
    # 涉及写入的附件 id 都进快照与回滚扫描清单（只列本次会写的 id，避免回滚第二段
    # 误删恢复窗口内并发新上传的其它附件）
    for fid in (extra_upload_ids or ()):
        text = str(fid)
        if _UPLOAD_FILE_ID_RE.match(text):
            paths.append(_uploads_dir() / (text + ".bin"))
            paths.append(_uploads_dir() / (text + ".txt"))
    paths.extend(sorted(p.messages_dir.glob("*.json")))
    # 551：可读 Markdown 归档在 replace/清空与恢复重建中会被删改或新建，一并纳入
    # 字节快照与「快照外新文件清理」枚举；history/<account> 按账号圈定，不碰邻账号。
    history = storage.history_dir(account)
    if history.is_dir():
        paths.extend(sorted(history.glob("*.md")))
    # 画像回滚枚举（T184）：本账号目录内的 profile.json 与 profile.eval.jsonl，
    # 天然只覆盖本账号——快照外新文件清理也绝不会误删邻账号画像。
    paths.append(p.root / "profile.json")
    paths.append(p.root / "profile.eval.jsonl")
    # 会话级 KV 拆分文件也是恢复目标：回滚与「新建文件清理」都必须覆盖
    if p.kv_dir.exists():
        paths.extend(sorted(p.kv_dir.glob("*.json")))
    # 族拆分文件（socratic/mem/quiz/continent）同理
    if p.kv_meta_dir.exists():
        paths.extend(sorted(p.kv_meta_dir.glob("*.json")))
    # 用户技能与回收站文件（都是小 JSON/文本；目录项跳过——快照按字节读）
    for base in (p.skills_dir, p.trash_dir):
        if base.exists():
            paths.extend(sorted(path for path in base.rglob("*") if path.is_file()))
    # 共享模型配置（非密钥）：恢复显式勾选条目时才可能被合并写，纳入回滚快照；
    # auth.json 永不进恢复目标快照或写清单（D5-6 / A-7）。
    shared_models = model_config_store.shared_models_path()
    if shared_models.exists():
        paths.append(shared_models)
    return list(dict.fromkeys(paths))


_SNAPSHOT_MISSING = object()


def _snapshot_restore_targets(account: str = DEFAULT_ACCOUNT) -> dict:
    """读取完整快照；仅文件不存在可回滚删除，其他读取异常在写入前抛出。"""
    snap = {}
    for p in _restore_target_paths(account):
        try:
            snap[str(p)] = p.read_bytes()
        except FileNotFoundError:
            snap[str(p)] = _SNAPSHOT_MISSING
    return snap


def _rollback_restore_targets(snap: dict, account: str = DEFAULT_ACCOUNT,
                              scan_paths=None) -> list:
    """尽力把数据文件恢复到快照状态；返回仍然失败的目标名。

    原子写字节（不经过 JSON 解析闸，快照原字节一字不差写回），空文件 b"" 也原样恢复。
    scan_paths 供落盘 journal 重启续滚传入当时记录的精确扫描清单；缺省保持原枚举口径。
    """
    failed = []
    with json_io.corrupt_overwrite_allowed():
        for path_str, content in snap.items():
            p = Path(path_str)
            try:
                if content is _SNAPSHOT_MISSING:
                    p.unlink(missing_ok=True)
                else:
                    json_io.atomic_write_bytes(p, content, fsync=True)
                _invalidate_json_cache(p)
            except OSError:
                failed.append(p.name)
        # 恢复过程中新建、快照里不存在的文件也一并移除（account 必须传：漏传会
        # 按默认账号枚举，误删邻账号在恢复窗口内新建的文件）
        candidates = scan_paths if scan_paths is not None else _restore_target_paths(account)
        for p in candidates:
            p = Path(p)
            if str(p) not in snap:
                try:
                    p.unlink(missing_ok=True)
                    _invalidate_json_cache(p)
                except OSError:
                    failed.append(p.name)
    return failed


# ====== 恢复事务日志（落盘快照 + 断电/进程被杀后启动续滚） ======
# 旧版快照只存在内存 dict：恢复中途进程被杀或断电，内存快照蒸发，磁盘停在「恢复了一半」
# 且下次启动无从回滚。现在恢复前先把快照原字节与目标清单 fsync 落盘到
# data/restore_journals/<txn_id>/（manifest.json 记状态机），状态迁移顺序严格为：
#   prepared → rolling_back → rolled_back（成功回滚后删目录）
#   prepared → committed（提交后先落 committed 标记再删目录——删目录途中断电也只会清垃圾，绝不误回滚）
# 启动时 recover_interrupted_restores() 扫到 prepared/rolling_back/rollback_failed 即自动幂等续滚。


def _journal_root() -> Path:
    return Path(config.DATA_DIR) / "restore_journals"


def _manifest_path(journal_dir: Path) -> Path:
    return journal_dir / "manifest.json"


def _write_journal_manifest(journal_dir: Path, manifest: dict) -> None:
    raw = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    json_io.atomic_write_bytes(_manifest_path(journal_dir), raw, fsync=True)


def _write_journal_snapshot(journal_dir: Path, scan_list: list) -> dict:
    """在 _JSON_LOCK 独占期内把目标文件原字节落盘成 journal 快照，返回 manifest。

    源文件读取刻意用 Path.read_bytes()（与既有 B1 故障注入测试同一打桩点）：
    任何非 FileNotFoundError 的读取异常都在写入前原样抛出，journal 由调用方清理。
    """
    entries = []
    blobs_dir = journal_dir / "files"
    blobs_dir.mkdir(parents=True, exist_ok=True)
    for idx, p in enumerate(scan_list):
        try:
            raw = Path(p).read_bytes()
        except FileNotFoundError:
            entries.append({"path": str(p), "existed": False, "blob": ""})
            continue
        blob_rel = f"files/{idx:05d}.bin"
        json_io.atomic_write_bytes(journal_dir / blob_rel, raw, fsync=True)
        entries.append({"path": str(p), "existed": True, "blob": blob_rel})
    return {
        "version": 1,
        "status": "prepared",
        "startedAt": time.time(),
        "entries": entries,
        "scanPaths": [str(p) for p in scan_list],
    }


def _snapshot_dict_from_manifest(journal_dir: Path, manifest: dict) -> tuple:
    """把落盘 journal 还原成 _rollback_restore_targets 用的 snap dict；返回 (snap, missing_blobs)。"""
    snap = {}
    missing_blobs = []
    for entry in manifest.get("entries") or []:
        path_str = str(entry.get("path") or "")
        if not path_str:
            continue
        if not entry.get("existed"):
            snap[path_str] = _SNAPSHOT_MISSING
            continue
        blob = journal_dir / str(entry.get("blob") or "")
        try:
            snap[path_str] = blob.read_bytes()
        except OSError:
            # 快照 blob 读不出时不能假装「恢复前不存在」去删用户文件——保留文件并记入失败项
            missing_blobs.append(Path(path_str).name)
    return snap, missing_blobs


def _finish_journal(journal_dir: Path, manifest: dict, final_status: str) -> None:
    manifest["status"] = final_status
    _write_journal_manifest(journal_dir, manifest)
    shutil.rmtree(journal_dir, ignore_errors=True)


def recover_interrupted_restores() -> dict:
    """启动恢复扫描：续滚上次因进程被杀/断电/回滚失败而未完成的恢复事务，清理已提交残留目录。

    绝不触碰 manifest 缺失/损坏或结构不符的目录（保留现场并打 error 日志供人工查看）。
    """
    root = _journal_root()
    stats = {"rolledBack": 0, "cleaned": 0, "stillFailed": 0}
    if not root.is_dir():
        return stats
    for child in sorted(root.iterdir(), key=lambda p: p.name):
        if not child.is_dir():
            continue
        mp = _manifest_path(child)
        try:
            manifest = json.loads(mp.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.error("恢复事务日志 manifest 读取失败，保留现场不自动处置：%s (%s)", child, exc)
            stats["stillFailed"] += 1
            continue
        if not isinstance(manifest, dict) or not isinstance(manifest.get("entries"), list) \
                or not isinstance(manifest.get("scanPaths"), list):
            logger.error("恢复事务日志 manifest 结构非法，保留现场不自动处置：%s", child)
            stats["stillFailed"] += 1
            continue
        status = manifest.get("status")
        if status in ("committed", "rolled_back"):
            shutil.rmtree(child, ignore_errors=True)
            stats["cleaned"] += 1
            continue
        if status not in ("prepared", "rolling_back", "rollback_failed"):
            logger.error("恢复事务日志状态未知，保留现场不自动处置：%s (%s)", child, status)
            stats["stillFailed"] += 1
            continue
        acct = manifest.get("account") or DEFAULT_ACCOUNT
        with storage._JSON_LOCK:
            try:
                snap, missing_blobs = _snapshot_dict_from_manifest(child, manifest)
                # 回滚时刻现场重新枚举目标文件：把恢复期间新建落盘的半成品（如新建会话消息文件）
                # 也纳入第二段「快照外新文件删除」；不能用恢复前冻结的清单（那时新文件还不存在）
                fresh_scan = _restore_target_paths(
                    acct, extra_upload_ids=manifest.get("extraUploadIds"))
                failed = _rollback_restore_targets(
                    snap, acct, scan_paths=fresh_scan)
                failed = sorted(set(list(failed) + missing_blobs))
            except Exception as exc:  # noqa: BLE001 - 单个日志失败不拖垮服务启动
                logger.exception("启动续滚恢复日志异常：%s (%s)", child, exc)
                failed = [str(exc)]
        if failed:
            manifest["status"] = "rollback_failed"
            manifest["lastError"] = ", ".join(failed)[:500]
            try:
                _write_journal_manifest(child, manifest)
            except OSError:
                pass
            logger.error("中断恢复的自动回滚仍有文件未恢复（下次启动将继续重试）：%s → %s",
                         child, ", ".join(failed))
            stats["stillFailed"] += 1
        else:
            _finish_journal(child, manifest, "rolled_back")
            logger.warning("检测到上次备份恢复被中断（进程退出/断电），已自动回滚到恢复前状态：%s", child.name)
            stats["rolledBack"] += 1
    return stats


def create_salvage_backup(account: str = DEFAULT_ACCOUNT, reason: str = "corrupt") -> dict:
    """原字节物理抢救备份：不解析 JSON，把账号现存文件原样复制到
    data/backups/<账号>/salvage/<时间戳>-<原因>/（保留最近 _SALVAGE_KEEP 份）。

    用于「现存数据文件已损坏」时的恢复/导入前置兜底——逻辑快照在损坏时只能导出空壳，
    物理快照原样留住坏文件字节，恢复不成也能完整找回现场。
    """
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
    clean_reason = re.sub(r"[^a-z0-9_-]", "", str(reason or "corrupt").lower())[:24] or "corrupt"
    base = _backup_dir(account) / "salvage"
    salvage_dir = base / f"{stamp}-{clean_reason}-{uuid.uuid4().hex[:6]}"
    scan_list = _restore_target_paths(account)
    manifest = _write_journal_snapshot(salvage_dir, scan_list)
    manifest["kind"] = "salvage"
    manifest["account"] = account
    manifest["reason"] = clean_reason
    _write_journal_manifest(salvage_dir, manifest)
    total = sum((salvage_dir / e["blob"]).stat().st_size
                for e in manifest["entries"] if e.get("existed") and e.get("blob"))
    if base.is_dir():
        dirs = [d for d in base.iterdir() if d.is_dir()]
        dirs.sort(key=lambda d: d.name, reverse=True)
        for old in dirs[_SALVAGE_KEEP:]:
            shutil.rmtree(old, ignore_errors=True)
    return {"id": salvage_dir.name, "path": str(salvage_dir), "files": len(manifest["entries"]), "bytes": total}


def _restore_skills(files, replace: bool, account: str = DEFAULT_ACCOUNT) -> int:
    """恢复用户技能文件（skills/<id>.md 或 skills/<id>/…）。"""
    if not isinstance(files, dict):
        return 0
    base = accounts.resolve_paths(account).skills_dir
    if replace and base.is_dir():
        # 只清空技能目录内部（路径固定，不碰账号其它文件）；replace 的语义是
        # 「以备份为准」，与 sessions/knowledge 的替换口径一致。
        for path in sorted(base.rglob("*"), key=lambda p: len(p.parts), reverse=True):
            try:
                if path.is_symlink() or path.is_file():
                    path.unlink()
                elif path.is_dir():
                    path.rmdir()
            except OSError:
                continue
    count = 0
    base_resolved = base.resolve()
    for rel, text in files.items():
        rp = _safe_rel_path(rel)
        if rp is None or not isinstance(text, str) or rp.suffix.lower() not in _BACKUP_TEXT_EXTS:
            continue
        target = base / rp
        if target.is_symlink():
            continue
        try:
            if not target.resolve().is_relative_to(base_resolved):
                continue
        except (OSError, ValueError):
            continue
        if target.exists() and not replace:
            continue  # 合并模式不覆盖本机同名技能（没有时间戳可判新旧）
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        except OSError:
            continue
        count += 1
    return count


def _restore_skills_state(data, replace: bool, account: str = DEFAULT_ACCOUNT) -> int:
    """技能开关/范围：replace 整包写；合并按「本机优先、关闭取并集」。"""
    data = _sanitize_skills_state(data)
    if not data:
        return 0
    path = accounts.resolve_paths(account).root / "skills_state.json"
    current = _read_json(path, {})
    if replace or not isinstance(current, dict) or not current:
        _write_json(path, data)
        return 1
    merged = dict(current)
    if "router" in data and "router" not in current:
        merged["router"] = bool(data.get("router"))
    disabled = [str(item) for item in (current.get("disabled") or []) if str(item)]
    for item in (data.get("disabled") or []):
        text = str(item or "")
        if text and text not in disabled:
            disabled.append(text)
    merged["disabled"] = disabled
    scope = data.get("scope") if isinstance(data.get("scope"), dict) else {}
    scope = dict(scope)
    scope.update(current.get("scope") or {})  # 本机已指定的范围优先
    merged["scope"] = scope
    _write_json(path, merged)
    return 1


def _restore_models(data, replace: bool, account: str = DEFAULT_ACCOUNT, selected_ids=None) -> int:
    """共享模型配置恢复（D5-6 甲）：默认不覆盖共享模型设置。

    只有用户在恢复预览里显式勾选条目（selected_ids 非空）时，才把这些条目按 id
    合并进本机共享配置——走 model_config_store 全机锁，不碰密钥、不改槽位/停用表。
    """
    if not selected_ids:
        return 0
    payload = _sanitize_models_payload(data)
    wanted = {str(x) for x in selected_ids if isinstance(x, str) and str(x)}
    entries = [m for m in payload.get("userModels") or []
               if isinstance(m, dict) and str(m.get("id") or "") in wanted]
    if not entries:
        return 0
    return model_config_store.merge_models_entries(entries)


def _restore_trash(files, replace: bool, account: str = DEFAULT_ACCOUNT) -> int:
    """回收站快照：只写进回收站目录，绝不还原成活数据；merge 不覆盖同名条目。"""
    if not isinstance(files, dict):
        return 0
    base = accounts.resolve_paths(account).trash_dir
    count = 0
    base_resolved = base.resolve()
    for rel, text in files.items():
        rp = _safe_rel_path(rel)
        if rp is None or not isinstance(text, str) or rp.suffix.lower() != ".json":
            continue
        target = base / rp
        if target.is_symlink():
            continue
        try:
            if not target.resolve().is_relative_to(base_resolved):
                continue
        except (OSError, ValueError):
            continue
        if target.exists() and not replace:
            continue
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        except OSError:
            continue
        count += 1
    return count


def _restore_usage(entries) -> int:
    """用量账本：只追加缺的条目（按规范 JSON 去重），replace 也不清历史。"""
    if not isinstance(entries, list) or not entries:
        return 0
    base = _usage_dir()
    seen = set()
    if base.is_dir():
        for path in sorted(base.glob("*.jsonl")):
            try:
                raw = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            for line in raw.splitlines():
                line = line.strip()
                if line:
                    seen.add(_usage_signature(line))
    by_day = {}
    appended = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        line = json.dumps(entry, ensure_ascii=False, sort_keys=True)
        signature = _usage_signature(line)
        if signature in seen:
            continue
        seen.add(signature)
        ts = str(entry.get("ts") or "")
        day = ts[:10] if re.match(r"^\d{4}-\d{2}-\d{2}$", ts[:10]) else time.strftime("%Y-%m-%d")
        by_day.setdefault(day, []).append(line)
        appended += 1
    if not appended:
        return 0
    try:
        base.mkdir(parents=True, exist_ok=True)
        with usage_stats._APPEND_LOCK:
            for day, lines in by_day.items():
                with (base / (day + ".jsonl")).open("a", encoding="utf-8") as handle:
                    for line in lines:
                        handle.write(line + "\n")
    except OSError:
        return 0
    return appended


def _recompute_upload_refs(account: str) -> None:
    """按恢复后的各画布图状态重算附件引用（A-9.1 / L5-46）。"""
    try:
        kv = storage.kv_all_data(account)
    except Exception:  # noqa: BLE001
        return
    if not isinstance(kv, dict):
        return
    for key, state in kv.items():
        if isinstance(key, str) and key.startswith("graph:"):
            try:
                documents.sync_upload_refs_for_graph(account, key[len("graph:"):], state)
            except Exception as e:  # noqa: BLE001
                logger.warning(f"recompute upload refs for {key} failed: {e}")


def _restore_uploads(data, replace: bool, account: str = DEFAULT_ACCOUNT) -> int:
    """素材篮附件：文件按 id 落盘（同 id 内容相同，merge 不重写），元数据合并。"""
    if not isinstance(data, dict):
        return 0
    files = data.get("files") if isinstance(data.get("files"), dict) else {}
    fulltext = data.get("fulltext") if isinstance(data.get("fulltext"), dict) else {}
    meta_in = data.get("meta") if isinstance(data.get("meta"), dict) else {}
    if not files:
        return 0
    base = _uploads_dir()
    try:
        base.mkdir(parents=True, exist_ok=True)
        base_resolved = base.resolve()
    except OSError:
        return 0
    meta = _read_json(_uploads_meta_path(), {})
    if not isinstance(meta, dict):
        meta = {}
    count = 0
    changed = False
    restored_bytes = 0
    for file_id, encoded in files.items():
        file_id = str(file_id)
        if not _UPLOAD_FILE_ID_RE.match(file_id) or not isinstance(encoded, str):
            continue
        try:
            content = base64.b64decode(encoded, validate=True)
        except (ValueError, TypeError):
            continue
        if len(content) > 20 * 1024 * 1024:
            continue
        target = base / (file_id + ".bin")
        if target.is_symlink():
            continue
        try:
            if not target.resolve().is_relative_to(base_resolved):
                continue
        except (OSError, ValueError):
            continue
        if not target.exists() or replace:
            if restored_bytes + len(content) > _UPLOAD_RESTORE_MAX_BYTES:
                continue
            try:
                json_io.atomic_write_bytes(target, content, fsync=True)
            except OSError:
                continue
            restored_bytes += len(content)
            count += 1
        txt = fulltext.get(file_id)
        txt_target = base / (file_id + ".txt")
        if isinstance(txt, str) and not txt_target.is_symlink():
            try:
                txt_safe = txt_target.resolve().is_relative_to(base_resolved)
            except (OSError, ValueError):
                txt_safe = False
            if txt_safe and (not txt_target.exists() or replace):
                try:
                    json_io.atomic_write_bytes(txt_target, txt.encode("utf-8"))
                except OSError:
                    pass
        entry = meta_in.get(file_id)
        if isinstance(entry, dict):
            clean = {
                "id": file_id,
                "filename": str(entry.get("filename") or ""),
                "savedAt": entry.get("savedAt"),
            }
            owners = ([str(x) for x in entry.get("owners") if str(x)]
                      if isinstance(entry.get("owners"), list) else [])
            if account not in owners:
                owners.append(account)
            clean["owners"] = owners
            if isinstance(entry.get("refs"), list):
                clean["refs"] = [r for r in entry["refs"] if isinstance(r, dict)]
            existing = meta.get(file_id) if isinstance(meta.get(file_id), dict) else None
            if file_id not in meta or replace:
                meta[file_id] = clean
                changed = True
            elif existing is not None:
                cur_owners = ([str(x) for x in existing.get("owners") if str(x)]
                              if isinstance(existing.get("owners"), list) else [])
                if account not in cur_owners:
                    cur_owners.append(account)
                    updated = dict(existing)
                    updated["owners"] = cur_owners
                    meta[file_id] = updated
                    changed = True
    if changed:
        try:
            _write_json(_uploads_meta_path(), meta)
        except OSError:
            pass
    return count


def _restore_backup(backup: dict, replace: bool, account: str = DEFAULT_ACCOUNT,
                    device_id: str = None, conflict: str = "newer",
                    decisions: dict = None, restore_model_ids=None) -> dict:
    # 恢复按 sessions→消息→知识→公式→kv→画像 依次落盘，中途异常（文件被占用/
    # 磁盘满/进程被杀/断电）都可能打断。这里先把完整原字节快照落到磁盘事务日志
    # （data/restore_journals/<id>/，fsync）再开始写：Python 异常当场回滚，进程被杀/断电
    # 由下次启动 recover_interrupted_restores() 依据落盘日志幂等续滚，不再留半恢复状态。
    # 决定只在逐项选择模式下生效——newer/backup 收到 decisions 也不改口径。
    decisions = _normalize_decisions(decisions) if conflict == "manual" else {}
    with storage._JSON_LOCK:
        uploads_in = backup.get("uploads") if isinstance(backup, dict) else None
        upload_files = uploads_in.get("files") if isinstance(uploads_in, dict) else {}
        extra_ids = list(upload_files.keys()) if isinstance(upload_files, dict) else []
        extra_accounts = []
        if isinstance(backup, dict) and backup.get("scope") == "machine" \
                and isinstance(backup.get("accounts"), dict):
            extra_accounts = [str(a) for a in backup["accounts"].keys()
                              if isinstance(a, str) and a and a != account]
        scan_list = _restore_target_paths(account, extra_upload_ids=extra_ids)
        for extra_account in extra_accounts:
            scan_list.extend(_restore_target_paths(extra_account))
        scan_list = list(dict.fromkeys(scan_list))
        journal_dir = _journal_root() / (
            time.strftime("%Y%m%d-%H%M%S", time.localtime()) + "-" + uuid.uuid4().hex[:8])
        manifest = None
        try:
            manifest = _write_journal_snapshot(journal_dir, scan_list)
            manifest["account"] = account
            manifest["extraUploadIds"] = extra_ids
            _write_journal_manifest(journal_dir, manifest)
        except Exception:
            # 快照没落盘成功＝尚未写任何业务文件：清理半成品 journal 后原样抛出异常，
            # 绝不能进入回滚（否则会拿不全的快照去删用户原有文件——B1 测试红线）
            shutil.rmtree(journal_dir, ignore_errors=True)
            raise

        try:
            with json_io.corrupt_overwrite_allowed():
                result = _apply_restore(backup, replace, account=account, device_id=device_id,
                                        conflict=conflict, decisions=decisions,
                                        restore_model_ids=restore_model_ids)
        except Exception as exc:
            try:
                manifest["status"] = "rolling_back"
                _write_journal_manifest(journal_dir, manifest)
            except OSError:
                pass
            snapshot, missing_blobs = _snapshot_dict_from_manifest(journal_dir, manifest)
            fresh_scan = _restore_target_paths(account, extra_upload_ids=extra_ids)
            for extra_account in extra_accounts:
                fresh_scan.extend(_restore_target_paths(extra_account))
            fresh_scan = list(dict.fromkeys(fresh_scan))
            rollback_failed = _rollback_restore_targets(snapshot, account, scan_paths=fresh_scan)
            rollback_failed = sorted(set(list(rollback_failed) + missing_blobs))
            if rollback_failed:
                manifest["status"] = "rollback_failed"
                manifest["lastError"] = ", ".join(rollback_failed)[:500]
            else:
                manifest["status"] = "rolled_back"
            try:
                _write_journal_manifest(journal_dir, manifest)
            except OSError:
                pass
            if not rollback_failed:
                shutil.rmtree(journal_dir, ignore_errors=True)
            detail = f"恢复失败，已回滚到导入前状态：{exc}"
            if rollback_failed:
                detail += (f"；以下文件回滚仍失败（已保留恢复日志，重启后会自动继续回滚）："
                           f"{', '.join(rollback_failed)}")
            raise RuntimeError(detail) from exc

        # 提交成功：先把 manifest 改成 committed 并 fsync，再删 journal 目录。
        # 若删目录途中断电，启动扫描看到 committed 只继续清目录，绝不回滚已成功的恢复。
        try:
            manifest["status"] = "committed"
            _write_journal_manifest(journal_dir, manifest)
        except OSError as exc:
            logger.warning("恢复已成功但写入 committed 标记失败（保留 journal 供检查）：%s", exc)
        shutil.rmtree(journal_dir, ignore_errors=True)
        return result


def _apply_restore(backup: dict, replace: bool, account: str = DEFAULT_ACCOUNT,
                   device_id: str = None, conflict: str = "newer",
                   decisions: dict = None, restore_model_ids=None) -> dict:
    paths = accounts.resolve_paths(account)
    decisions = _normalize_decisions(decisions) if conflict == "manual" else {}
    sessions = backup.get("sessions") or {}
    session_count = _restore_sessions(sessions, replace, account, conflict=conflict,
                                      decisions=decisions)
    saved_sessions = _read_json(paths.sessions_path, {})
    touched_message_sids: list = []
    restored_messages: dict = {}
    message_count = _restore_messages(backup.get("messages") or {}, saved_sessions, replace,
                                      account, conflict=conflict, decisions=decisions,
                                      touched_sids=touched_message_sids,
                                      final_by_sid=restored_messages)

    knowledge = _normalize_knowledge(backup.get("knowledge") or {})
    # 手编备份 JSON 能带 NaN/Infinity（json.loads 收得进）——恢复回写前统一落
    # 当前毫秒，否则 GET 响应体从恢复那刻起持续非法（浏览器 JSON.parse 全炸）
    _restore_now_ms = int(time.time() * 1000)
    for _it in knowledge.values():
        if isinstance(_it, dict):
            _strip_nonfinite_ts(_it, _restore_now_ms)
    if replace:
        for target in (paths.knowledge_path, paths.formulas_path, paths.kv_path):
            target.parent.mkdir(parents=True, exist_ok=True)
            _write_json(target, {})
    if knowledge:
        existing_knowledge = _read_json(paths.knowledge_path, {})
        if not isinstance(existing_knowledge, dict):
            existing_knowledge = {}
        merged_knowledge = dict(existing_knowledge)
        for item_id, item in knowledge.items():
            current = merged_knowledge.get(item_id)
            # 584：合并时同 id 按 updatedAt/createdAt 取新；备份版本更旧就保留
            # 现有条目。replace 与「以备份为准」仍直接写备份版本；逐项选择
            # 只覆盖用户明确翻面的条目。
            side = _manual_side(decisions, "knowledge", item_id)
            if not replace and conflict != "backup":
                if side == "current" and isinstance(current, dict):
                    continue
                if side != "backup" and isinstance(current, dict) \
                        and _item_ts(current) > _item_ts(item):
                    continue
            merged_knowledge[item_id] = item
        _write_json(paths.knowledge_path, _dedupe_knowledge(merged_knowledge))
        # 备份导入是用户明确要回来的数据，等同回收站恢复（会话侧 T271 同款纪律）：
        # 恢复条目若还在条目级墓碑登记表里，同步除名——否则下一轮 15 秒同步的
        # POST 闸门/残留自愈会按「删前时间戳 ≤ 删除时刻」把刚恢复的条目二次清除
        trash.knowledge_tombstone_unregister(paths, list(knowledge.keys()))

    formulas = _normalize_formula_map(backup.get("formulas") or {})
    for _it in formulas.values():
        if isinstance(_it, dict):
            _strip_nonfinite_ts(_it, _restore_now_ms)
    if formulas:
        existing_formulas = _read_json(paths.formulas_path, {})
        if not isinstance(existing_formulas, dict):
            existing_formulas = {}
        merged_formulas = dict(existing_formulas)
        for item_id, item in formulas.items():
            current = merged_formulas.get(item_id)
            side = _manual_side(decisions, "formulas", item_id)
            if not replace and conflict != "backup":
                if side == "current" and isinstance(current, dict):
                    continue
                if side != "backup" and isinstance(current, dict) \
                        and _item_ts(current) > _item_ts(item):
                    continue
            merged_formulas[item_id] = item
        _write_json(paths.formulas_path, _dedupe_formula_map(merged_formulas))
        trash.formula_tombstone_unregister(paths, list(formulas.keys()))

    kv_data = backup.get("kv") or {}
    # 浏览器导出的备份把画布放顶层 graphs/graphHistories 桶（本机 localStorage 键
    # 拆出来的），服务端 kv 里对应 graph:<sid>/graph_history:<sid>。此前恢复只认
    # kv——浏览器导出的备份在线导入时画布内容不入服务端存档，只活在本机缓存那
    # 一份（2026-11-24 实测：本机缓存被配额满卡掉时画布内容就丢了）。折进 kv 后
    # 与 kv 内 graph: 键同走下方 584 合并/replace 口径；sid 白名单与前端导入同款
    # （^[A-Za-z0-9_-]+$，防手编备份借键名搞路径花样），history_ 前缀旧备份按
    # 前端导入同款归位到 graph_history。
    graphs_bucket = backup.get("graphs") if isinstance(backup.get("graphs"), dict) else {}
    for _sid, _state in graphs_bucket.items():
        _s = str(_sid)
        if not _BACKUP_SID_RE.fullmatch(_s):
            continue
        if _s.startswith("history_"):
            if isinstance(_state, list):
                kv_data.setdefault("graph_history:" + _s[len("history_"):], _state)
            continue
        if isinstance(_state, dict):
            kv_data.setdefault("graph:" + _s, _state)
    histories_bucket = backup.get("graphHistories") if isinstance(backup.get("graphHistories"), dict) else {}
    for _sid, _env in histories_bucket.items():
        _s = str(_sid)
        if _BACKUP_SID_RE.fullmatch(_s) and isinstance(_env, (list, dict)):
            kv_data.setdefault("graph_history:" + _s, _env)
    if isinstance(kv_data, dict):
        if not replace and conflict != "backup":
            # 584：画布状态按 updatedAt 取新；graph_history 信封按 t（保存时刻）
            # 取新。备份里更旧的状态不覆盖当前画布，避免旧设备回滚新图。
            existing_kv = kv_all_data(account)
            filtered_kv = {}
            for key, value in kv_data.items():
                current = existing_kv.get(key)
                side = _manual_side(decisions, "graphs", key)
                if side == "current" and isinstance(current, dict):
                    continue
                if side != "backup" and isinstance(current, dict) and isinstance(value, dict):
                    if str(key).startswith("graph:") and _item_ts(current) > _item_ts(value):
                        continue
                    if (str(key).startswith("graph_history:")
                            and _item_ts({"updatedAt": current.get("t")})
                            > _item_ts({"updatedAt": value.get("t")})):
                        continue
                filtered_kv[key] = value
            kv_data = filtered_kv
        # 拆分路由落盘：全局键合并主文件、会话键按 sid 进 data/kv/；replace 先清两边
        kv_restore_bulk(kv_data, replace, account)

    # C-1：恢复出的消息（备份导出段 + 旧备份兼容段，已完成合并/逐项选择决策）回写进
    # graph:<sid> 的 fromMessage 节点，保证图主事实源与旧消息文件一致。
    for sid, final_msgs in restored_messages.items():
        if not isinstance(final_msgs, list) or not final_msgs:
            continue
        try:
            def _merge_graph_existing(current, _msgs=final_msgs):
                base = current if isinstance(current, dict) else {}
                return _merge_messages_into_graph_state(base, _msgs)
            storage.kv_mutate(f"graph:{sid}", _merge_graph_existing, account=account)
            # 旧消息文件是只读兼容影子：恢复后统一落成图投影形状，保证磁盘文件、
            # GET /api/sessions/<sid>/messages 与下次备份导出的消息段完全一致。
            canonical = context.project_graph_to_messages(sid, account)
            _write_json(_get_messages_path(sid, account), canonical)
        except Exception as exc:  # noqa: BLE001 - 图写回失败向上抛，由外层恢复事务回滚
            logger.warning(f"restore: merge messages into graph for {sid} failed: {exc}")
            raise

    profiles = backup.get("profiles") or {}
    profile_count = 0
    if isinstance(profiles, dict) and profiles:
        matched_profs, _ = _select_backup_profiles_for_restore(profiles, account, device_id)
        if matched_profs:
            current_path = _profile_account_path(account)
            existing_raw = _read_backup_json(current_path, None, strict=False)
            if replace or not isinstance(existing_raw, dict):
                final_prof = profile_mod.merge_profile_dicts(matched_profs, base=None, include_base_lists=False)
            else:
                final_prof = profile_mod.merge_profile_dicts(matched_profs, base=existing_raw, include_base_lists=True)
            # 恢复写入也先刷新内存画像（merge_profile_dicts 已归一化，save_profile 原子落盘）
            profile_mod.save_profile(account, final_prof)
            profile_count += 1

    # 586：补集内容（技能/模型槽位/回收站/用量/素材）。恢复口径统一为
    # 「不删本机现有内容」——素材与用量只增、回收站只写进回收站目录，
    # replace 也不清；技能与模型槽位随 replace 整包替换（有导入前自动备份兜底）。
    skills_count = _restore_skills(backup.get("skills"), replace, account)
    skills_state_count = _restore_skills_state(backup.get("skillsState"), replace, account)
    models_count = _restore_models(backup.get("models"), replace, account,
                                   selected_ids=restore_model_ids)
    trash_count = _restore_trash(backup.get("trash"), replace, account)
    usage_count = _restore_usage(backup.get("usage"))
    upload_count = _restore_uploads(backup.get("uploads"), replace, account)

    # 整机备份（scope='machine'）：accounts 里其余在册账号逐个恢复各自资产；
    # 未在册账号跳过并记入结果（账号注册表不在备份里，需先在本机建好账号）。
    restored_accounts = {}
    skipped_accounts = []
    accounts_extra = (backup.get("accounts")
                      if backup.get("scope") == "machine" and isinstance(backup.get("accounts"), dict)
                      else {})
    if accounts_extra:
        try:
            registry = accounts.load_registry()
        except Exception:  # noqa: BLE001
            registry = {}
        for acc_id, section in accounts_extra.items():
            if not isinstance(acc_id, str) or not acc_id or acc_id == account:
                continue
            if not isinstance(section, dict):
                continue
            if acc_id != DEFAULT_ACCOUNT and acc_id not in (registry or {}):
                skipped_accounts.append(acc_id)
                continue
            sub = dict(section)
            sub["version"] = 4
            sub["scope"] = "account"
            sub_res = _apply_restore(sub, replace, account=acc_id, device_id=None,
                                     conflict=conflict, decisions=decisions,
                                     restore_model_ids=None)
            restored_accounts[acc_id] = {
                key: sub_res.get(key, 0)
                for key in ("sessions", "messages", "knowledge", "formulas", "kv",
                            "profiles", "skills", "skillsState", "trash")
            }

    # 551：归档重建放在消息、名单与 kv（画布节点）全部落盘之后，保证读到的标题/节点最新
    _rebuild_restored_archives(touched_message_sids, saved_sessions, replace, account)
    # 步骤 09（A-9.1）：附件 refs 由图重算——旧备份里的 refs 可能缺失/过期，恢复后
    # 按恢复出的各画布图状态（素材节点 items[].fileId）重新核对维护
    try:
        _recompute_upload_refs(account)
    except Exception as e:  # noqa: BLE001 - 引用重算是附带收益，不拖垮恢复
        logger.warning(f"restore: recompute upload refs failed: {e}")

    result = {
        "ok": True,
        "sessions": session_count,
        "messages": message_count,
        "knowledge": len(knowledge),
        "formulas": len(formulas),
        "kv": len(kv_data) if isinstance(kv_data, dict) else 0,
        "profiles": profile_count,
        "skills": skills_count,
        "skillsState": skills_state_count,
        "models": models_count,
        "trash": trash_count,
        "usage": usage_count,
        "uploads": upload_count,
    }
    if accounts_extra:
        result["accounts"] = restored_accounts
        result["skippedAccounts"] = skipped_accounts
    return result



__all__ = [
    "_build_backup_payload",
    "_restore_backup",
    "_apply_restore",
    "_snapshot_restore_targets",
    "_rollback_restore_targets",
    "_preview_backup",
    "create_auto_backup",
    "create_salvage_backup",
    "run_daily_backup_if_due",
    "recover_interrupted_restores",
    "list_auto_backups",
    "read_auto_backup",
]
