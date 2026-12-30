"""Φ 会话独立存储（步骤 07B / L5-23 / L5-21 / D-L5-13）。

封装按账号隔离的 Φ 会话元数据、墓碑防复活、会话历史、以及 (account, phi_id)
持久滚动纪要（CAS 版本号防并发覆盖）。

设计红线：
- ``account`` 为必填参数且无默认值，从接口层消除跨账号串读/串写；
- 删除/清空 Φ 会话写入墓碑（tombstones），防多标签页/旧端合并时复活；
- 绝不因写滚动纪要而删除用户可见的完整对话历史；
- 存量 ``kv/<sid>.json`` 中按旧画布 sid 存的 ``harness_history:<sid>`` 仅标为
  「孤儿候选待确认」，绝不静默删除（D-L5-13）；
- 迁移采用先写后验再删源，避免写盘失败丢失历史。
"""

from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

_ACCOUNT_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PHI_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_STORE_LOCK = threading.RLock()

_DEFAULT_DATA_DIR: Optional[Path] = None


def set_data_dir(path: Optional[Path]) -> None:
    """测试专用：覆盖默认 data 根目录（传 None 恢复自动探测）。"""
    global _DEFAULT_DATA_DIR
    _DEFAULT_DATA_DIR = Path(path) if path is not None else None


def _resolve_data_dir() -> Path:
    if _DEFAULT_DATA_DIR is not None:
        return _DEFAULT_DATA_DIR
    try:
        from server import config as server_config  # noqa: PLC0415
        if getattr(server_config, "DATA_DIR", None):
            return Path(server_config.DATA_DIR)
    except Exception:
        pass
    return Path(__file__).resolve().parent.parent / "data"


def _validate_account(account: str) -> str:
    if not isinstance(account, str):
        raise ValueError("account 必须为非空字符串")
    acc = account.strip()
    if not acc or not _ACCOUNT_RE.match(acc):
        raise ValueError(f"非法的 account 标识：{account!r}")
    return acc


def _validate_phi_id(phi_id: str) -> str:
    if not isinstance(phi_id, str):
        raise ValueError("phi_id 必须为非空字符串")
    pid = phi_id.strip()
    if not pid or not _PHI_ID_RE.match(pid):
        raise ValueError(f"非法的 phi_id 标识：{phi_id!r}")
    return pid


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


class PhiSessionStore:
    """按账号隔离的 Φ 独立存储（``account`` 必填，无默认值）。"""

    def __init__(self, account: str, base_dir: Optional[Path] = None) -> None:
        self.account = _validate_account(account)
        self._base_dir = Path(base_dir) if base_dir is not None else _resolve_data_dir()

    @property
    def account_dir(self) -> Path:
        return self._base_dir / "users" / self.account

    @property
    def kv_dir(self) -> Path:
        return self.account_dir / "kv"

    @property
    def registry_path(self) -> Path:
        return self.account_dir / "phi_sessions.json"

    @property
    def summary_dir(self) -> Path:
        return self.account_dir / "phi_summaries"

    def history_path(self, phi_id: str) -> Path:
        pid = _validate_phi_id(phi_id)
        name = pid if pid.startswith("phi_") else f"phi_{pid}"
        return self.kv_dir / f"{name}.json"

    def summary_path(self, phi_id: str) -> Path:
        pid = _validate_phi_id(phi_id)
        return self.summary_dir / f"{pid}.json"

    def _history_key(self, phi_id: str) -> str:
        pid = _validate_phi_id(phi_id)
        return f"harness_history:{pid if pid.startswith('phi_') else 'phi_' + pid}"

    def _read_registry(self) -> Dict[str, Any]:
        raw = _read_json(self.registry_path, None)
        if isinstance(raw, dict) and ("sessions" in raw or "tombstones" in raw):
            sessions = raw.get("sessions") if isinstance(raw.get("sessions"), dict) else {}
            tombstones = raw.get("tombstones") if isinstance(raw.get("tombstones"), dict) else {}
            return {"sessions": dict(sessions), "tombstones": dict(tombstones)}
        # P0-3：实际项目主 KV 文件名为 kv_store.json（同时兼容旧测试可能写的 kv.json）
        for legacy_name in ("kv_store.json", "kv.json"):
            legacy_kv = _read_json(self.account_dir / legacy_name, {})
            if isinstance(legacy_kv, dict) and isinstance(legacy_kv.get("phi_sessions"), dict):
                return {"sessions": dict(legacy_kv["phi_sessions"]), "tombstones": {}}
        return {"sessions": {}, "tombstones": {}}

    def _write_registry(self, sessions: Dict[str, Any], tombstones: Dict[str, Any]) -> None:
        _atomic_write_json(self.registry_path, {
            "account": self.account,
            "sessions": sessions,
            "tombstones": tombstones,
            "updated_at": round(time.time(), 3),
        })

    def get_sessions(self) -> Dict[str, Any]:
        with _STORE_LOCK:
            reg = self._read_registry()
            tombstones = reg["tombstones"]
            sessions = {
                sid: meta for sid, meta in reg["sessions"].items()
                if sid not in tombstones and isinstance(meta, dict)
            }
            return {"sessions": sessions, "tombstones": tombstones}

    def save_sessions(
        self,
        incoming_sessions: Dict[str, Any],
        incoming_tombstones: Optional[Dict[str, Any]] = None,
        merge: bool = True,
    ) -> Dict[str, Any]:
        with _STORE_LOCK:
            reg = self._read_registry()
            tombstones = dict(reg["tombstones"])
            if isinstance(incoming_tombstones, dict):
                for sid, ts in incoming_tombstones.items():
                    if isinstance(sid, str) and _PHI_ID_RE.match(sid):
                        tombstones[sid] = float(ts or time.time()) if isinstance(ts, (int, float)) else round(time.time(), 3)
            sessions = dict(reg["sessions"]) if merge else {}
            if isinstance(incoming_sessions, dict):
                for sid, meta in incoming_sessions.items():
                    if not isinstance(sid, str) or not _PHI_ID_RE.match(sid):
                        continue
                    if sid in tombstones:
                        continue
                    if not isinstance(meta, dict):
                        continue
                    prev = sessions.get(sid)
                    if isinstance(prev, dict):
                        prev_ts = float(prev.get("updatedAt") or prev.get("updated_at") or 0)
                        next_ts = float(meta.get("updatedAt") or meta.get("updated_at") or 0)
                        if next_ts >= prev_ts:
                            sessions[sid] = dict(meta)
                    else:
                        sessions[sid] = dict(meta)
            for sid in list(sessions.keys()):
                if sid in tombstones:
                    sessions.pop(sid, None)
            self._write_registry(sessions, tombstones)
            return {"sessions": sessions, "tombstones": tombstones}

    def delete_session(
        self,
        phi_id: str,
        on_delete_events: Optional[Callable[[str, str], Any]] = None,
    ) -> Dict[str, Any]:
        pid = _validate_phi_id(phi_id)
        with _STORE_LOCK:
            reg = self._read_registry()
            existed = pid in reg["sessions"]
            sessions = dict(reg["sessions"])
            sessions.pop(pid, None)
            tombstones = dict(reg["tombstones"])
            tombstones[pid] = round(time.time(), 3)
            self._write_registry(sessions, tombstones)
            for path in (self.history_path(pid), self.summary_path(pid)):
                if path.exists():
                    try:
                        path.unlink()
                    except OSError:
                        pass
        events_removed = False
        if on_delete_events is not None:
            try:
                events_removed = bool(on_delete_events(pid, self.account))
            except Exception:
                events_removed = False
        return {"deleted": True, "existed": existed, "tombstoned": True, "events_removed": events_removed}

    def clear_all_sessions(
        self,
        on_clear_events: Optional[Callable[[str], int]] = None,
    ) -> Dict[str, Any]:
        with _STORE_LOCK:
            reg = self._read_registry()
            now = round(time.time(), 3)
            tombstones = dict(reg["tombstones"])
            for sid in reg["sessions"].keys():
                tombstones[sid] = now
            self._write_registry({}, tombstones)
            removed_history = 0
            if self.kv_dir.exists():
                for path in self.kv_dir.glob("phi_*.json"):
                    try:
                        path.unlink()
                        removed_history += 1
                    except OSError:
                        pass
            if self.summary_dir.exists():
                for path in self.summary_dir.glob("*.json"):
                    try:
                        path.unlink()
                    except OSError:
                        pass
        events_removed = 0
        if on_clear_events is not None:
            try:
                events_removed = int(on_clear_events(self.account) or 0)
            except Exception:
                events_removed = 0
        return {
            "cleared": True,
            "tombstones": tombstones,
            "removed_history": removed_history,
            "events_removed": events_removed,
        }

    def get_history(self, phi_id: str) -> List[Any]:
        pid = _validate_phi_id(phi_id)
        path = self.history_path(pid)
        raw = _read_json(path, None)
        if isinstance(raw, list):
            return raw
        if isinstance(raw, dict):
            key = self._history_key(pid)
            if isinstance(raw.get(key), list):
                return raw[key]
            if isinstance(raw.get("value"), list):
                return raw["value"]
        return []

    def save_history(self, phi_id: str, entries: List[Any]) -> Dict[str, Any]:
        pid = _validate_phi_id(phi_id)
        if not isinstance(entries, list):
            raise ValueError("entries 必须为数组")
        path = self.history_path(pid)
        payload = {
            self._history_key(pid): entries,
            "value": entries,
            "updated_at": round(time.time(), 3),
        }
        with _STORE_LOCK:
            _atomic_write_json(path, payload)
        return {"ok": True, "count": len(entries)}

    def get_rolling_summary(self, phi_id: str) -> Dict[str, Any]:
        pid = _validate_phi_id(phi_id)
        raw = _read_json(self.summary_path(pid), None)
        if isinstance(raw, dict):
            return {
                "phi_id": pid,
                "account": self.account,
                "version": int(raw.get("version") or 0),
                "summary": str(raw.get("summary") or ""),
                "covered_count": int(raw.get("covered_count") or 0),
                "model_used": str(raw.get("model_used") or ""),
                "fallback_reason": str(raw.get("fallback_reason") or ""),
                "updated_at": float(raw.get("updated_at") or 0),
            }
        return {
            "phi_id": pid,
            "account": self.account,
            "version": 0,
            "summary": "",
            "covered_count": 0,
            "model_used": "",
            "fallback_reason": "",
            "updated_at": 0.0,
        }

    def compare_and_swap_rolling_summary(
        self,
        phi_id: str,
        expected_version: int,
        summary: str,
        covered_count: int,
        *,
        model_used: str = "",
        fallback_reason: str = "",
    ) -> Dict[str, Any]:
        pid = _validate_phi_id(phi_id)
        with _STORE_LOCK:
            cur = self.get_rolling_summary(pid)
            if cur["version"] != int(expected_version):
                return {"ok": False, "conflict": True, "current": cur}
            new_record = {
                "phi_id": pid,
                "account": self.account,
                "version": cur["version"] + 1,
                "summary": str(summary or ""),
                "covered_count": max(0, int(covered_count)),
                "model_used": str(model_used or ""),
                "fallback_reason": str(fallback_reason or ""),
                "updated_at": round(time.time(), 3),
            }
            _atomic_write_json(self.summary_path(pid), new_record)
            return {"ok": True, "conflict": False, "record": new_record}

    def migrate_legacy_history(
        self,
        legacy_sid: str,
        target_phi_id: str,
        entries: List[Any],
        source_path: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """先写目标并回读验证成功后，才删除源数据（防止迁移丢历史）。"""
        if not isinstance(entries, list):
            return {"ok": False, "error": "entries 必须为数组", "source_deleted": False}
        pid = _validate_phi_id(target_phi_id)
        self.save_history(pid, entries)
        verify = self.get_history(pid)
        if len(verify) != len(entries):
            return {
                "ok": False,
                "error": f"回读验证失败：写入 {len(entries)} 条，回读 {len(verify)} 条",
                "source_deleted": False,
            }
        source_deleted = False
        if source_path is not None and source_path.exists():
            try:
                source_path.unlink()
                source_deleted = True
            except OSError:
                source_deleted = False
        return {"ok": True, "phi_id": pid, "legacy_sid": legacy_sid, "count": len(verify), "source_deleted": source_deleted}

    def find_orphan_legacy_histories(self) -> List[Dict[str, Any]]:
        """D-L5-13 孤儿历史保护：扫存量 kv/<sid>.json 中的 harness_history:<sid>，
        对照 phi_sessions 名单，仅标注「孤儿候选待确认」，绝不静默删除。"""
        reg = self.get_sessions()
        active_ids = set(reg["sessions"].keys())
        bound_sids = {
            str(meta.get("boundSid") or "")
            for meta in reg["sessions"].values()
            if isinstance(meta, dict) and meta.get("boundSid")
        }
        orphans: List[Dict[str, Any]] = []
        if not self.kv_dir.exists():
            return orphans
        for path in sorted(self.kv_dir.glob("*.json")):
            stem = path.stem
            if stem.startswith("phi_"):
                continue
            raw = _read_json(path, None)
            if not isinstance(raw, dict):
                continue
            for key, value in raw.items():
                if not str(key).startswith("harness_history:"):
                    continue
                hist_sid = str(key)[len("harness_history:"):]
                if hist_sid in active_ids or hist_sid in bound_sids:
                    continue
                count = len(value) if isinstance(value, list) else 0
                if count <= 0:
                    continue
                orphans.append({
                    "key": str(key),
                    "legacy_sid": hist_sid,
                    "file": path.name,
                    "entries_count": count,
                    "status": "orphan_candidate_pending_confirm",
                    "label": "孤儿候选待确认",
                })
        return orphans
