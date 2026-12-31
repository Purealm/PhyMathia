"""模型配置与密钥本机共享属主模块（步骤 06 · 方案甲 / A-7）。

分层位置：domain 层（仅依赖 accounts / config / json_io / model_auth 与标准库，
不导入任何 *_routes 或 harness）。

职责：
1. 共享配置 `<data-dir>/models.json` 与共享密钥 `<data-dir>/auth.json` 的读写、
   合并、删钥（`clearModelIds` / `clearProviderKeys`，兼容旧 `clearKeys`）；
2. 配置接口的版本模型：服务端单调递增 `revision`，写请求可带 `baseRevision`，
   不匹配抛 `ModelsConfigConflict`（路由转 409 + 最新 canonical 配置）；
3. 全机唯一模型配置锁 `MODELS_CONFIG_LOCK`（API 写、启动迁移、备份恢复模型写共用）；
4. 存量多账号迁移器 `migrate_shared_models()`（D5-1 / D5-2 / A-7 第 4 条）：
   严格读取 → 计算目标共享配置 → 先写 auth 再写 models → 校验 → 写 `committed`
   标记 → 原子 move 各账号原文件到 `migration_legacy/`；断电重启见标记只续做
   move，绝不重新覆盖已改的共享配置。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Tuple

from . import accounts, config, json_io, model_auth

logger = logging.getLogger(__name__)

MODELS_CONFIG_LOCK = threading.RLock()

MODELS_CONFIG_MAX_BYTES = 512 * 1024
AUTH_MAX_BYTES = 256 * 1024
MIGRATION_MARKER_NAME = "models_share_migration.json"
LEGACY_DIR_NAME = "migration_legacy"

_MASK_ERROR_DETAIL = model_auth.MASK_ERROR_DETAIL


class ModelsConfigError(ValueError):
    """配置请求校验失败（路由映射为 400）。"""

    def __init__(self, detail: str, status_code: int = 400):
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


class ModelsConfigConflict(Exception):
    """baseRevision 与当前 revision 不一致（路由映射为 409 + 最新 canonical 配置）。"""

    def __init__(self, current: Dict[str, Any]):
        super().__init__("模型配置版本冲突")
        self.current = current


# ====== 路径（调用期由 config.DATA_DIR 派生，测试补丁 DATA_DIR 后自动跟随） ======

def data_root() -> Path:
    return Path(config.DATA_DIR)


def shared_models_path() -> Path:
    return data_root() / "models.json"


def shared_auth_path() -> Path:
    return data_root() / "auth.json"


def migration_marker_path() -> Path:
    return data_root() / MIGRATION_MARKER_NAME


def legacy_dir(account: str) -> Path:
    return accounts.resolve_paths(account).root / LEGACY_DIR_NAME


def _account_models_path(account: str) -> Path:
    return accounts.resolve_paths(account).root / "models.json"


def _account_auth_path(account: str) -> Path:
    return accounts.resolve_paths(account).root / "auth.json"


# ====== 基础读写 ======

def _write_json_atomic(path: Path, data: Dict[str, Any], *, fsync: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    json_io.check_overwrite_allowed(path)
    raw = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    json_io.atomic_write_bytes(path, raw, fsync=fsync)


def write_auth_file(model_keys: Dict[str, str], group_keys: Dict[str, str]) -> None:
    """写共享 auth.json（0600 + fsync + 尽力 ACL 收紧）。"""
    path = shared_auth_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    json_io.check_overwrite_allowed(path)
    raw = json.dumps(
        {"modelKeys": model_keys, "groupKeys": group_keys},
        ensure_ascii=False, indent=2,
    ).encode("utf-8")
    if len(raw) > AUTH_MAX_BYTES:
        raise ModelsConfigError("密钥体量异常（>256KB），拒绝写入")
    json_io.atomic_write_bytes(path, raw, fsync=True, mode=0o600)
    model_auth.tighten_authfile_permissions(path)


def read_shared_models_raw() -> Dict[str, Any]:
    """严格读取共享 models.json。缺失返回 {}；损坏抛 StorageCorruptionError。"""
    data = json_io.read_json_file(shared_models_path(), None, strict=True)
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise json_io.StorageCorruptionError(
            f"模型配置格式损坏（不是对象）：{shared_models_path()}")
    return data


def read_shared_auth() -> Dict[str, Dict[str, str]]:
    return model_auth.read_models_auth(accounts.DEFAULT_ACCOUNT)


def _revision_of(raw: Dict[str, Any]) -> int:
    try:
        value = raw.get("revision")
        if isinstance(value, bool):
            return 0
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _sanitize_models_list(models: Any) -> List[Dict[str, Any]]:
    if not isinstance(models, list):
        return []
    return [m for m in models if isinstance(m, dict)]


def _sanitize_active_models(value: Any) -> Dict[str, str]:
    if not isinstance(value, dict):
        return {}
    return {str(k)[:64]: str(v)[:256] for k, v in value.items()
            if isinstance(v, (str, int, float, bool))}


def _sanitize_disabled_providers(value: Any) -> Dict[str, bool]:
    if not isinstance(value, dict):
        return {}
    return {str(k)[:128]: v for k, v in value.items() if isinstance(v, bool)}


def _sanitize_entry_fields(entry: Dict[str, Any]) -> Dict[str, Any]:
    clean: Dict[str, Any] = {}
    for k, v in entry.items():
        if isinstance(v, (str, int, float, bool)) or v is None:
            clean[str(k)[:64]] = v
    return clean


def _strip_key_fields(entry: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(entry)
    for key in ("apiKey", "api_key", "key", "hasKey", "keySource", "keyHint"):
        out.pop(key, None)
    return out


# ====== 公开配置（GET 响应形状，含脱敏密钥状态与 revision） ======

def _public_config_from(raw: Dict[str, Any], auth: Dict[str, Dict[str, str]]) -> Dict[str, Any]:
    models = _sanitize_models_list(raw.get("userModels"))
    group_keys = dict(auth.get("groupKeys") or {})
    model_keys = auth.get("modelKeys") or {}
    sanitized = []
    for m in models:
        entry = dict(m)
        inline_key = entry.pop("apiKey", "")
        if not isinstance(inline_key, str):
            inline_key = ""
        status = model_auth.compute_model_key_status(
            entry, model_keys, group_keys, inline_key=inline_key
        )
        entry.update(status)
        sanitized.append(entry)
    updated = raw.get("updatedAt", 0)
    return {
        "userModels": sanitized,
        "modelGroupKeys": {},
        "groupKeyStatus": model_auth.build_group_key_status(group_keys),
        "activeModels": _sanitize_active_models(raw.get("activeModels")),
        "disabledProviders": _sanitize_disabled_providers(raw.get("disabledProviders")),
        "updatedAt": updated if isinstance(updated, (int, float)) and not isinstance(updated, bool) else 0,
        "revision": _revision_of(raw),
        "scope": "machine",
    }


def _has_pending_legacy_sources() -> bool:
    """共享根还没有 models.json/auth.json，但仍有账号目录旧文件（迁移未完成/被中止）。"""
    if shared_models_path().exists() or shared_auth_path().exists():
        return False
    for account in _registered_accounts_or_empty():
        if _account_models_path(account).exists() or _account_auth_path(account).exists():
            return True
    return False


def build_public_config() -> Dict[str, Any]:
    """读共享配置并输出脱敏公开形状。只读零副作用（不落盘、不建目录）。"""
    if _has_pending_legacy_sources():
        raise json_io.StorageCorruptionError("模型配置尚未完成本机共享迁移")
    raw = read_shared_models_raw()
    auth = read_shared_auth()
    return _public_config_from(raw, auth)


# ====== 保存（合并密钥 / 版本冲突 / canonical 回包） ======

def _split_entry_keys(clean_models: List[Dict[str, Any]]) -> Dict[str, str]:
    model_keys: Dict[str, str] = {}
    for entry in clean_models:
        for status_key in ("hasKey", "keySource", "keyHint"):
            entry.pop(status_key, None)
        key = entry.pop("apiKey", "")
        if isinstance(key, str) and key:
            if model_auth.is_masked_key_value(key):
                raise ModelsConfigError(_MASK_ERROR_DETAIL)
            mid = str(entry.get("id") or "")
            if not mid:
                mid = "m" + uuid.uuid4().hex[:12]
                entry["id"] = mid
            model_keys[mid] = key[:4096]
    return model_keys


def _parse_clear_list(payload: Dict[str, Any], field: str) -> List[str]:
    value = payload.get(field)
    if value is None:
        return []
    if not isinstance(value, list):
        raise ModelsConfigError(f"{field} 必须是字符串数组")
    if len(value) > 1000:
        raise ModelsConfigError("清理名单过长")
    return [str(x)[:128] for x in value if isinstance(x, str) and x]


def _parse_base_revision(payload: Dict[str, Any]):
    value = payload.get("baseRevision")
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ModelsConfigError("baseRevision 必须是整数")
    if value < 0 or int(value) != value:
        raise ModelsConfigError("baseRevision 必须是整数")
    return int(value)


def _model_key_status_map(
    models: List[Dict[str, Any]],
    model_keys: Dict[str, str],
    group_keys: Dict[str, str],
) -> Dict[str, Dict[str, Any]]:
    status: Dict[str, Dict[str, Any]] = {}
    for entry in models:
        mid = str(entry.get("id") or "")
        if mid:
            status[mid] = model_auth.compute_model_key_status(entry, model_keys, group_keys)
    for mid, mkey in model_keys.items():
        if mid not in status and str(mkey or "").strip():
            status[mid] = {
                "hasKey": True,
                "keySource": "model",
                "keyHint": model_auth.format_key_hint(mkey),
            }
    return status


def save_config(payload: Dict[str, Any]) -> Dict[str, Any]:
    """保存共享模型配置。

    - 旧整包模式（不带 `baseRevision`）：`userModels` 整包替换，`activeModels`
      必填对象、`disabledProviders` 缺省按空表；`clearKeys` 同时作用于条目钥与
      组钥（历史兼容）。
    - 增量模式（显式带 `baseRevision`）：`userModels` 仅按 id upsert 本次改动的
      条目，未提及条目保持不动；删除条目用 `deleteModelIds`；`activeModels` /
      `disabledProviders` 缺省表示不修改该字段；删钥用 `clearModelIds` /
      `clearProviderKeys`。
    - 两种模式都先校验 `baseRevision`（若提供）与当前 `revision` 是否一致，
      不一致抛 `ModelsConfigConflict`（带最新 canonical 配置）。
    - 密钥只合并不重写：缺钥/空串保留原钥；显式清理名单才是唯一删钥口。
    """
    if not isinstance(payload, dict):
        raise ModelsConfigError("请求体必须是对象")
    base_revision = _parse_base_revision(payload)
    incremental = base_revision is not None

    raw_models = payload.get("userModels")
    if not isinstance(raw_models, list) or not all(isinstance(m, dict) for m in raw_models):
        raise ModelsConfigError("userModels 必须是对象数组")
    if len(raw_models) > 1000:
        raise ModelsConfigError("userModels 条目过多")

    if "modelGroupKeys" in payload and payload.get("modelGroupKeys") is not None:
        if not isinstance(payload.get("modelGroupKeys"), dict):
            raise ModelsConfigError("modelGroupKeys/activeModels 必须是对象")
    group_keys_in = payload.get("modelGroupKeys") or {}

    active_provided = "activeModels" in payload and payload.get("activeModels") is not None
    if active_provided and not isinstance(payload.get("activeModels"), dict):
        raise ModelsConfigError("modelGroupKeys/activeModels 必须是对象")
    if not incremental and not active_provided:
        raise ModelsConfigError("modelGroupKeys/activeModels 必须是对象")

    disabled_provided = "disabledProviders" in payload and payload.get("disabledProviders") is not None
    if disabled_provided and not isinstance(payload.get("disabledProviders"), dict):
        raise ModelsConfigError("disabledProviders 必须是对象")

    clear_keys = payload.get("clearKeys")
    if clear_keys is None:
        clear_keys = []
    if not isinstance(clear_keys, list):
        raise ModelsConfigError("clearKeys 必须是字符串数组")
    if len(clear_keys) > 1000:
        raise ModelsConfigError("userModels 条目过多")
    legacy_clear = {str(x)[:128] for x in clear_keys if isinstance(x, str) and x}
    clear_model_ids = set(_parse_clear_list(payload, "clearModelIds"))
    clear_provider_keys = set(_parse_clear_list(payload, "clearProviderKeys"))
    delete_model_ids = set(_parse_clear_list(payload, "deleteModelIds"))

    clean_models: List[Dict[str, Any]] = []
    for m in raw_models:
        clean_models.append(_sanitize_entry_fields(m))
    incoming_group_keys = {
        str(k)[:128]: str(v)[:4096]
        for k, v in group_keys_in.items()
        if isinstance(v, (str, int, float, bool))
    }
    for value in incoming_group_keys.values():
        if model_auth.is_masked_key_value(value):
            raise ModelsConfigError(_MASK_ERROR_DETAIL)
    incoming_active = _sanitize_active_models(payload.get("activeModels")) if active_provided else None
    incoming_disabled = (
        _sanitize_disabled_providers(payload.get("disabledProviders"))
        if disabled_provided else None
    )

    with MODELS_CONFIG_LOCK:
        current_raw = read_shared_models_raw()
        cur_revision = _revision_of(current_raw)
        old_auth = read_shared_auth()
        if incremental and base_revision != cur_revision:
            raise ModelsConfigConflict(_public_config_from(current_raw, old_auth))

        model_keys_in = _split_entry_keys(clean_models)
        if incremental:
            existing_models = [_sanitize_entry_fields(m) for m in _sanitize_models_list(current_raw.get("userModels"))]
            upsert_map: Dict[str, Dict[str, Any]] = {}
            new_entries: List[Dict[str, Any]] = []
            for entry in clean_models:
                mid = str(entry.get("id") or "")
                if mid in upsert_map:
                    upsert_map[mid] = entry
                else:
                    upsert_map[mid] = entry
                    new_entries.append(entry)
            merged_models: List[Dict[str, Any]] = []
            for old in existing_models:
                mid = str(old.get("id") or "")
                if mid in delete_model_ids:
                    continue
                if mid in upsert_map:
                    merged_models.append(upsert_map.pop(mid))
                else:
                    merged_models.append(old)
            for entry in new_entries:
                mid = str(entry.get("id") or "")
                if mid in upsert_map:
                    merged_models.append(upsert_map.pop(mid))
            final_models = merged_models
            active = incoming_active if incoming_active is not None else _sanitize_active_models(current_raw.get("activeModels"))
            disabled = incoming_disabled if incoming_disabled is not None else _sanitize_disabled_providers(current_raw.get("disabledProviders"))
            if delete_model_ids:
                for slot_key, slot_val in list(active.items()):
                    if slot_val in delete_model_ids:
                        active[slot_key] = ""
        else:
            final_models = clean_models
            active = incoming_active if incoming_active is not None else {}
            disabled = incoming_disabled if incoming_disabled is not None else {}

        # 密钥合并：缺钥＝不知道，不等于删钥；只有显式清理名单才删。
        model_keys = {
            mid: key for mid, key in old_auth["modelKeys"].items()
            if mid not in clear_model_ids and mid not in legacy_clear
        }
        model_keys.update(model_keys_in)
        group_keys = {
            p: key for p, key in old_auth["groupKeys"].items()
            if p not in clear_provider_keys and p not in legacy_clear
        }
        for provider, key in incoming_group_keys.items():
            if key:
                group_keys[provider] = key

        now = time.time()
        blob = {
            "userModels": final_models,
            "modelGroupKeys": {},
            "activeModels": active,
            "disabledProviders": disabled,
            "updatedAt": now,
            "revision": cur_revision + 1,
            "modelIdAliases": (
                dict(current_raw.get("modelIdAliases"))
                if isinstance(current_raw.get("modelIdAliases"), dict) else {}
            ),
        }
        raw = json.dumps(blob, ensure_ascii=False)
        if len(raw.encode("utf-8")) > MODELS_CONFIG_MAX_BYTES:
            raise ModelsConfigError("模型配置体量异常（>512KB），拒绝写入")
        with json_io.durable_writes():
            write_auth_file(model_keys, group_keys)
            _write_json_atomic(shared_models_path(), blob)

        public = _public_config_from(blob, {"modelKeys": model_keys, "groupKeys": group_keys})
        public["ok"] = True
        public["modelKeyStatus"] = _model_key_status_map(final_models, model_keys, group_keys)
        return public


def merge_models_entries(entries: List[Dict[str, Any]]) -> int:
    """备份恢复显式勾选后：按条目 id 合并进共享 userModels。

    只动非密钥条目字段（不碰密钥、activeModels、disabledProviders、别名表），
    整段读-改-写在 MODELS_CONFIG_LOCK 内完成并递增 revision。返回合并条数。
    """
    clean: List[Dict[str, Any]] = []
    for entry in entries or []:
        if not isinstance(entry, dict):
            continue
        item = _strip_key_fields(_sanitize_entry_fields(entry))
        mid = str(item.get("id") or "")
        if not mid:
            continue
        item["id"] = mid
        clean.append(item)
    if not clean:
        return 0
    with MODELS_CONFIG_LOCK:
        raw = read_shared_models_raw()
        current = _sanitize_models_list(raw.get("userModels"))
        by_id: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        for m in current:
            mid = str(m.get("id") or "")
            if not mid:
                continue
            by_id[mid] = dict(m)
            order.append(mid)
        count = 0
        for item in clean:
            mid = str(item.get("id") or "")
            if mid in by_id:
                merged = dict(by_id[mid])
                merged.update(item)
                merged["id"] = mid
                by_id[mid] = merged
            else:
                by_id[mid] = item
                order.append(mid)
            count += 1
        blob = dict(raw)
        blob.update({
            "userModels": [by_id[mid] for mid in order if mid in by_id],
            "modelGroupKeys": {},
            "activeModels": _sanitize_active_models(raw.get("activeModels")),
            "disabledProviders": _sanitize_disabled_providers(raw.get("disabledProviders")),
            "updatedAt": time.time(),
            "revision": _revision_of(raw) + 1,
            "modelIdAliases": (
                dict(raw.get("modelIdAliases"))
                if isinstance(raw.get("modelIdAliases"), dict) else {}
            ),
        })
        raw_json = json.dumps(blob, ensure_ascii=False)
        if len(raw_json.encode("utf-8")) > MODELS_CONFIG_MAX_BYTES:
            raise ModelsConfigError("模型配置体量异常（>512KB），拒绝写入")
        with json_io.durable_writes():
            _write_json_atomic(shared_models_path(), blob)
        return count


# ====== 启动迁移（D5-1 / D5-2 / A-7 第 4 条） ======

def _registered_accounts() -> List[str]:
    """注册表在册账号（default 优先，其余按 id 排序；不含 _trash 与未登记目录）。"""
    ordered = [accounts.DEFAULT_ACCOUNT]
    registry = accounts.load_registry()
    if isinstance(registry, dict):
        for account in sorted(registry.keys()):
            if account != accounts.DEFAULT_ACCOUNT and isinstance(account, str) and account:
                ordered.append(account)
    return ordered


def _registered_accounts_or_empty() -> List[str]:
    try:
        return _registered_accounts()
    except Exception:  # noqa: BLE001 - 仅用于只读探测，注册表损坏时按空处理
        return []


def _url_origin(url: Any) -> str:
    return model_auth._url_origin(str(url or ""))


def _file_fingerprint(path: Path) -> Dict[str, Any]:
    raw = path.read_bytes()
    return {
        "size": len(raw),
        "mtime": int(path.stat().st_mtime),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _read_source_json(path: Path, label: str) -> Dict[str, Any]:
    """严格读取源文件（缺失返回 {}）；损坏/读失败直接抛错中止整个迁移。"""
    if not path.exists():
        return {}
    data = json_io.read_json_file(path, None, strict=True)
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise json_io.StorageCorruptionError(f"{label} 不是 JSON 对象：{path}")
    return data


def _collect_sources() -> Tuple[List[str], Dict[str, Dict[str, Any]]]:
    sources: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for account in _registered_accounts():
        models_path = _account_models_path(account)
        auth_path = _account_auth_path(account)
        if not models_path.exists() and not auth_path.exists():
            continue
        models_raw = _read_source_json(models_path, "models.json")
        auth_raw = _read_source_json(auth_path, "auth.json")
        model_keys = auth_raw.get("modelKeys")
        group_keys = auth_raw.get("groupKeys")
        if model_keys is not None and not isinstance(model_keys, dict):
            raise json_io.StorageCorruptionError(f"auth.json modelKeys 形状损坏：{auth_path}")
        if group_keys is not None and not isinstance(group_keys, dict):
            raise json_io.StorageCorruptionError(f"auth.json groupKeys 形状损坏：{auth_path}")
        order.append(account)
        sources[account] = {
            "models": models_raw,
            "auth": {
                "modelKeys": {str(k): str(v)[:4096] for k, v in (model_keys or {}).items() if str(v or "")},
                "groupKeys": {str(k)[:128]: str(v)[:4096] for k, v in (group_keys or {}).items() if str(v or "")},
            },
            "hasModels": models_path.exists(),
            "hasAuth": auth_path.exists(),
        }
    return order, sources


def _compute_target(order: List[str], sources: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    """按 D5-1 / D5-2 计算目标共享配置（纯函数，不写盘）。"""
    # 1) 每账号组钥（含 models.json 内联旧 modelGroupKeys：auth 优先，内联补缺）
    group_by_account: Dict[str, Dict[str, str]] = {}
    for account in order:
        src = sources[account]
        inline_groups = src["models"].get("modelGroupKeys")
        merged = {}
        if isinstance(inline_groups, dict):
            for provider, key in inline_groups.items():
                if isinstance(key, str) and key.strip():
                    merged[str(provider)[:128]] = key[:4096]
        merged.update(src["auth"]["groupKeys"])
        group_by_account[account] = merged

    # 2) 选定共享组钥：default 优先，冲突保留先出现（default）的值并记脱敏报告
    selected_group_keys: Dict[str, str] = {}
    group_conflicts: List[Dict[str, Any]] = []
    for account in order:
        for provider, key in group_by_account[account].items():
            if provider not in selected_group_keys:
                selected_group_keys[provider] = key
            elif selected_group_keys[provider] != key:
                group_conflicts.append({
                    "provider": provider,
                    "keptHint": model_auth.format_key_hint(selected_group_keys[provider]),
                    "ignored": [{"account": account, "hint": model_auth.format_key_hint(key)}],
                })

    # 3) 条目并集 + 重复模型归并（(provider, model, baseUrl origin) 相同）
    def _entry_key(entry: Dict[str, Any]) -> Tuple[str, str, str]:
        provider = str(entry.get("provider") or "").strip()
        model = str(entry.get("model") or "").strip()
        base = entry.get("baseUrl") if entry.get("baseUrl") is not None else entry.get("base_url")
        return (provider, model, _url_origin(base))

    groups: Dict[Tuple[str, str, str], List[Dict[str, Any]]] = {}
    group_order: List[Tuple[str, str, str]] = []
    for account in order:
        for raw_entry in _sanitize_models_list(sources[account]["models"].get("userModels")):
            entry = _strip_key_fields(_sanitize_entry_fields(raw_entry))
            inline_key = raw_entry.get("apiKey")
            if isinstance(inline_key, str) and inline_key.strip():
                # 内联旧密钥：视为该账号该条目的独立密钥（不写回 models）
                entry["_inlineKey"] = inline_key.strip()[:4096]
            key = _entry_key(entry)
            if key not in groups:
                groups[key] = []
                group_order.append(key)
            groups[key].append({"account": account, "entry": entry})

    kept_entries: List[Dict[str, Any]] = []
    aliases: Dict[str, str] = {}
    used_ids: set = set()
    duplicate_groups: List[Dict[str, Any]] = []
    id_conflicts: List[Dict[str, Any]] = []

    # 先给每条保留条目定 id：优先 default 的条目；无 id 现场补
    resolved: List[Dict[str, Any]] = []
    for key in group_order:
        members = groups[key]
        preferred = next((m for m in members if m["account"] == accounts.DEFAULT_ACCOUNT), members[0])
        kept = dict(preferred["entry"])
        kept_id = str(kept.get("id") or "")
        if not kept_id:
            kept_id = "m" + uuid.uuid4().hex[:12]
        if kept_id in used_ids:
            # 不同模型撞同一 ID：不静默覆盖，生成新 ID 并记录冲突清单
            old_id = kept_id
            new_id = "m" + uuid.uuid4().hex[:12]
            id_conflicts.append({"oldId": old_id, "newId": new_id, "provider": kept.get("provider", "")})
            aliases[old_id] = new_id
            kept_id = new_id
        kept["id"] = kept_id
        used_ids.add(kept_id)
        others = []
        for member in members:
            other_id = str(member["entry"].get("id") or "")
            if other_id and other_id != kept_id:
                aliases[other_id] = kept_id
            if member is not preferred:
                others.append(other_id or "?")
                # 保留条目缺失字段时用同组其他条目补齐（不覆盖已有值）
                for field, value in member["entry"].items():
                    if field in ("id", "_inlineKey"):
                        continue
                    if field not in kept:
                        kept[field] = value
                if not kept.get("_inlineKey") and member["entry"].get("_inlineKey"):
                    kept["_inlineKey"] = member["entry"]["_inlineKey"]
        if others:
            duplicate_groups.append({"keptId": kept_id, "provider": kept.get("provider", ""),
                                     "model": kept.get("model", ""), "aliases": others})
        resolved.append({"key": key, "kept": kept, "members": members})

    # 4) 密钥归并：组钥副本归并成继承；独立条目钥保留并映射到保留 ID；孤儿键原 ID 并集
    target_model_keys: Dict[str, str] = {}
    orphan_conflicts: List[Dict[str, Any]] = []
    independent_conflicts: List[Dict[str, Any]] = []
    copies_merged = 0
    orphans_kept = 0
    independent_kept = 0

    # 先建 id -> 保留 id 的映射（含同 id 映射到自身的条目）
    id_to_kept: Dict[str, str] = {}
    entry_by_account_id: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for account in order:
        for raw_entry in _sanitize_models_list(sources[account]["models"].get("userModels")):
            mid = str(raw_entry.get("id") or "")
            if mid:
                entry_by_account_id[(account, mid)] = raw_entry
    for account in order:
        for raw_entry in _sanitize_models_list(sources[account]["models"].get("userModels")):
            mid = str(raw_entry.get("id") or "")
            if mid:
                id_to_kept[(account, mid)] = aliases.get(mid, mid)

    def _put_model_key(target_id: str, key: str, source_account: str, conflicts: List[Dict[str, Any]]):
        if target_id in target_model_keys and target_model_keys[target_id] != key:
            conflicts.append({
                "id": target_id,
                "keptHint": model_auth.format_key_hint(target_model_keys[target_id]),
                "ignoredAccount": source_account,
                "ignoredHint": model_auth.format_key_hint(key),
            })
            return
        target_model_keys[target_id] = key

    # 4a) 条目钥（auth.modelKeys 中 ID 在本账号 userModels 内）+ 内联 apiKey
    for account in order:
        acc_group = group_by_account[account]
        acc_models = {str(m.get("id") or ""): m for m in _sanitize_models_list(sources[account]["models"].get("userModels"))
                      if str(m.get("id") or "")}
        seen_ids = set()
        for mid, key in sources[account]["auth"]["modelKeys"].items():
            if not key:
                continue
            raw_entry = acc_models.get(mid)
            if raw_entry is None:
                continue
            seen_ids.add(mid)
            provider = str(raw_entry.get("provider") or "")
            if acc_group.get(provider) and key == acc_group.get(provider):
                copies_merged += 1
                continue
            target_id = id_to_kept.get((account, mid), mid)
            _put_model_key(target_id, key, account, independent_conflicts)
            independent_kept += 1
        # 内联 apiKey
        for mid, raw_entry in acc_models.items():
            inline_key = raw_entry.get("apiKey")
            if not isinstance(inline_key, str) or not inline_key.strip():
                continue
            if mid in seen_ids:
                continue
            provider = str(raw_entry.get("provider") or "")
            if acc_group.get(provider) and inline_key.strip() == acc_group.get(provider):
                copies_merged += 1
                continue
            target_id = id_to_kept.get((account, mid), mid)
            _put_model_key(target_id, inline_key.strip()[:4096], account, independent_conflicts)
            independent_kept += 1
    # 4b) 孤儿键（ID 不在本账号 userModels）：按原 ID 保留；撞 ID 不静默覆盖
    for account in order:
        acc_models = {str(m.get("id") or "") for m in _sanitize_models_list(sources[account]["models"].get("userModels"))
                      if str(m.get("id") or "")}
        for mid, key in sources[account]["auth"]["modelKeys"].items():
            if not key or mid in acc_models:
                continue
            # 若孤儿 ID 恰好是重复模型的旧 ID（别名），把键并到保留 ID；否则原 ID 保留
            target_id = aliases.get(mid, mid)
            _put_model_key(target_id, key, account, orphan_conflicts)
            orphans_kept += 1

    # 5) 共享 activeModels / disabledProviders 以 default（或首个账号）为基线，引用重映射
    baseline_account = accounts.DEFAULT_ACCOUNT if accounts.DEFAULT_ACCOUNT in sources else order[0]
    baseline_models = sources[baseline_account]["models"]
    active = _sanitize_active_models(baseline_models.get("activeModels"))
    for slot_key, slot_val in list(active.items()):
        if isinstance(slot_val, str) and slot_val in aliases:
            active[slot_key] = aliases[slot_val]
    # 基线槽位指向不存在条目时清空（保持「读回校验 active 引用全部有效」）
    resolved_ids = {str(item["kept"].get("id") or "") for item in resolved}
    for slot_key, slot_val in list(active.items()):
        if str(slot_key).endswith("_model") and isinstance(slot_val, str) and slot_val and slot_val not in resolved_ids:
            active[slot_key] = ""
    disabled = _sanitize_disabled_providers(baseline_models.get("disabledProviders"))

    # 组装最终保留条目（去掉临时内联键）
    final_models: List[Dict[str, Any]] = []
    for item in resolved:
        kept = dict(item["kept"])
        kept.pop("_inlineKey", None)
        final_models.append(kept)

    # 校验 active 引用：指向不存在条目的槽位保留原值（前端加载时会清理悬空引用），不阻断迁移
    return {
        "models": {
            "userModels": final_models,
            "modelGroupKeys": {},
            "activeModels": active,
            "disabledProviders": disabled,
            "updatedAt": time.time(),
            "revision": 1,
            "modelIdAliases": aliases,
        },
        "auth": {"modelKeys": target_model_keys, "groupKeys": selected_group_keys},
        "report": {
            "accounts": list(order),
            "models": len(final_models),
            "modelKeys": len(target_model_keys),
            "groupKeys": len(selected_group_keys),
            "duplicateGroups": len(duplicate_groups),
            "aliases": len(aliases),
            "groupKeyCopiesMerged": copies_merged,
            "orphansKept": orphans_kept,
            "independentKeysKept": independent_kept,
            "groupConflicts": group_conflicts,
            "orphanConflicts": orphan_conflicts,
            "independentConflicts": independent_conflicts,
            "idConflicts": id_conflicts,
        },
    }


def _validate_shared_target(models_blob: Dict[str, Any], auth_blob: Dict[str, Any]) -> None:
    """读回校验：models.json 零明文、无内联组钥、选定组钥齐全。"""
    for entry in _sanitize_models_list(models_blob.get("userModels")):
        for secret_field in ("apiKey", "api_key", "key"):
            if str(entry.get(secret_field) or "").strip():
                raise json_io.StorageCorruptionError(
                    f"迁移校验失败：共享条目残留密钥字段 {secret_field}")
    inline_groups = models_blob.get("modelGroupKeys")
    if isinstance(inline_groups, dict) and any(str(v or "").strip() for v in inline_groups.values()):
        raise json_io.StorageCorruptionError("迁移校验失败：共享 models.json 残留组密钥")
    if not isinstance(auth_blob.get("groupKeys"), dict) or not isinstance(auth_blob.get("modelKeys"), dict):
        raise json_io.StorageCorruptionError("迁移校验失败：共享 auth.json 形状异常")
    model_ids = {str(m.get("id") or "") for m in _sanitize_models_list(models_blob.get("userModels"))}
    active = models_blob.get("activeModels") if isinstance(models_blob.get("activeModels"), dict) else {}
    for slot_key, slot_val in active.items():
        if str(slot_key).endswith("_model") and isinstance(slot_val, str) and slot_val and slot_val not in model_ids:
            raise json_io.StorageCorruptionError(f"迁移校验失败：槽位 {slot_key} 引用不存在的模型 {slot_val}")


def _read_marker() -> Dict[str, Any] | None:
    path = migration_marker_path()
    if not path.exists():
        return None
    data = json_io.read_json_file(path, None, strict=True)
    if data is None:
        return None
    if not isinstance(data, dict):
        raise json_io.StorageCorruptionError(f"迁移标记损坏：{path}")
    return data


def _write_marker(marker: Dict[str, Any]) -> None:
    _write_json_atomic(migration_marker_path(), marker, fsync=True)


def _move_source_to_legacy(account: str, fname: str, fingerprint: Dict[str, Any] | None = None) -> str:
    """把账号原文件原子 move 到 migration_legacy/。返回 'moved'|'missing'|'skipped'。"""
    root = accounts.resolve_paths(account).root
    src = root / fname
    if not src.exists():
        return "missing"
    if fingerprint:
        try:
            current = _file_fingerprint(src)
            if current.get("sha256") != fingerprint.get("sha256"):
                logger.warning("迁移续跑跳过已变化源文件（指纹不符）：%s", src)
                return "skipped"
        except OSError:
            return "skipped"
    dst_dir = legacy_dir(account)
    dst_dir.mkdir(parents=True, exist_ok=True)
    dst = dst_dir / fname
    if dst.exists():
        dst = dst_dir / (fname + "." + str(int(time.time() * 1000)) + ".bak")
    os.replace(src, dst)
    return "moved"


def _resume_legacy_moves(marker: Dict[str, Any]) -> Dict[str, Any]:
    fingerprints = marker.get("sourceFingerprints") if isinstance(marker.get("sourceFingerprints"), dict) else {}
    moved = 0
    for account, files in fingerprints.items():
        if not isinstance(files, dict):
            continue
        for fname in ("models.json", "auth.json"):
            fp = files.get(fname) if isinstance(files.get(fname), dict) else None
            if _move_source_to_legacy(account, fname, fp) == "moved":
                moved += 1
    if moved:
        logger.info("模型共享迁移续跑：补移 %s 个旧文件到 migration_legacy/", moved)
    return marker


def migrate_shared_models() -> Dict[str, Any] | None:
    """启动时调用的幂等共享迁移器。

    - 已 committed：只核对指纹并续做剩余 move，绝不重新合并覆盖共享配置；
    - 未 committed：扫描在册账号源文件（strict=True，任一损坏即中止、不写任何东西），
      按 D5-1/D5-2 算目标共享配置，原子提交后写 committed 标记再 move 源文件。
    - 没有任何账号源文件（全新环境/测试）：不写任何文件，返回 None。
    """
    with MODELS_CONFIG_LOCK:
        marker = _read_marker()
        if marker is not None and marker.get("status") == "committed":
            return _resume_legacy_moves(marker)

        order, sources = _collect_sources()
        if not order:
            return None

        target = _compute_target(order, sources)
        models_blob = target["models"]
        auth_blob = target["auth"]

        raw_models = json.dumps(models_blob, ensure_ascii=False).encode("utf-8")
        if len(raw_models) > MODELS_CONFIG_MAX_BYTES:
            raise json_io.StorageCorruptionError("迁移失败：目标共享模型配置超过体量上限")
        _validate_shared_target(models_blob, auth_blob)

        fingerprints: Dict[str, Dict[str, Any]] = {}
        for account in order:
            fingerprints[account] = {}
            for fname in ("models.json", "auth.json"):
                path = accounts.resolve_paths(account).root / fname
                if path.exists():
                    fingerprints[account][fname] = _file_fingerprint(path)

        # 原子提交顺序：先写共享 auth.json（0600+fsync）→ 再写共享 models.json → 读回校验
        with json_io.durable_writes():
            write_auth_file(auth_blob["modelKeys"], auth_blob["groupKeys"])
            _write_json_atomic(shared_models_path(), models_blob, fsync=True)
        verify_models = read_shared_models_raw()
        verify_auth = read_shared_auth()
        _validate_shared_target(verify_models, verify_auth)
        if set(verify_auth["groupKeys"].keys()) != set(auth_blob["groupKeys"].keys()):
            raise json_io.StorageCorruptionError("迁移校验失败：共享 auth.json 读回不一致")

        marker_doc = {
            "status": "committed",
            "committedAt": time.time(),
            "sourceFingerprints": fingerprints,
            "aliases": models_blob.get("modelIdAliases") or {},
            "report": target["report"],
        }
        _write_marker(marker_doc)

        # 提交后再 move 源文件；move 失败只记日志，重启见 committed 会续做
        for account in order:
            for fname in ("models.json", "auth.json"):
                try:
                    _move_source_to_legacy(account, fname, fingerprints.get(account, {}).get(fname))
                except OSError as exc:  # noqa: PERF203 - 逐文件容错，重启续跑
                    logger.warning("迁移移动旧文件失败（重启将续做）：%s %s", account, exc)
        logger.info("模型与密钥本机共享迁移完成：%s", json.dumps(target["report"], ensure_ascii=False))
        return marker_doc


__all__ = [
    "MODELS_CONFIG_LOCK",
    "MODELS_CONFIG_MAX_BYTES",
    "AUTH_MAX_BYTES",
    "ModelsConfigError",
    "ModelsConfigConflict",
    "data_root",
    "shared_models_path",
    "shared_auth_path",
    "migration_marker_path",
    "legacy_dir",
    "write_auth_file",
    "read_shared_models_raw",
    "read_shared_auth",
    "build_public_config",
    "save_config",
    "merge_models_entries",
    "migrate_shared_models",
]
