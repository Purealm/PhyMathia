"""画像与备份路由（T163 自 main.py 收编）：设备画像 CRUD/隐式画像、
记忆候选与管理、备份导出导入。
"""

import asyncio
import logging
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

from . import accounts, json_io, profile
from .backup import (
    _build_backup_payload,
    _preview_backup,
    _restore_backup,
    create_auto_backup,
    create_salvage_backup,
    list_auto_backups,
    read_auto_backup,
)
from .request_ctx import _account_id, _account_id_raw, _parse_json_object, _readonly_request

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/api/profile/candidates")
async def api_profile_candidates(request: Request):
    """画像候选通用入口：确定性信号（检测错题/苏格拉底答错等）直接落候选。

    body: {"account_id"? (fetch 自动注入), "device_id"? (可选元数据), "candidates": [...], "source"?}
    合并语义与对话采集一致（new/规范化查重/两击固化），写入当前请求账号画像，返回 {"changed", "promoted"}。
    """
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or payload.get("deviceId") or "")
    if device_id and not _readonly_request(request):
        profile.note_device_binding(device_id, account=account)
    candidates = payload.get("candidates")
    # 单批上限：正常信号源（检测/提取）一次最多几条，超量只可能是异常或恶意输入
    if isinstance(candidates, list):
        candidates = candidates[:50]
    source = str(payload.get("source") or "signal")[:32]
    try:
        return profile.apply_profile_ops(account, candidates, source=source, report_acceptance=True)
    except Exception as e:
        logger.warning(f"Profile candidates ingest failed: {e}")
        raise HTTPException(status_code=500, detail="记忆候选保存失败，请稍后重试") from e


@router.post("/api/profile/manage")
async def api_profile_manage(request: Request):
    """画像条目原子管理操作：只动目标 ID，不整份覆盖其他数据（并发安全）。

    body: {"action": delete_fact|restore_fact|confirm_pending|
           delete_pending|restore_archive|delete_archive, "fact_id": str, "device_id"?}
    按请求账号定位画像；返回 {"changed", "promoted", "accepted"}；accepted=false 表示
    ID 不存在或容量不足（200，与 400 参数错误区分）。记忆开关关闭时管理操作仍可用。
    """
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or payload.get("deviceId") or "")
    if device_id and not _readonly_request(request):
        profile.note_device_binding(device_id, account=account)
    action = str(payload.get("action") or "")
    fact_id = str(payload.get("fact_id") or payload.get("factId") or "")
    if action not in ("delete_fact", "restore_fact", "confirm_pending", "delete_pending", "restore_archive", "delete_archive") or not fact_id:
        raise HTTPException(status_code=400, detail="无效 action 或缺少 fact_id")
    try:
        return profile.manage_profile_fact(account, action, fact_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

# ====== 用户画像（记忆）API ======
@router.get("/api/profile")
async def api_get_profile(request: Request, device_id: str = ""):
    """按请求账号读取画像；device_id 可选（仅作元数据，不参与文件定位）。"""
    account = _account_id(request)
    if device_id and not _readonly_request(request):
        profile.note_device_binding(device_id, account=account)
    return profile.get_profile(account)


@router.put("/api/profile")
async def api_update_profile(request: Request):
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or payload.get("deviceId") or "")
    if device_id and not _readonly_request(request):
        profile.note_device_binding(device_id, account=account)
    updates = payload.get("updates")
    if not isinstance(updates, dict):
        raise HTTPException(status_code=400, detail="updates must be an object")
    return profile.update_profile(account, updates)


@router.delete("/api/profile")
async def api_delete_profile(request: Request, device_id: str = ""):
    """按请求账号清除画像（不碰邻账号）；device_id 可选兼容。"""
    account = _account_id(request)
    profile.delete_profile(account)
    return {"ok": True}


@router.post("/api/profile/event")
async def api_profile_event(request: Request):
    """隐式画像事件上报（前端 expand/visualize/difficulty 等纯前端信号）。

    body: {"events": [{"type", "topic"?, "value"?}...], "device_id"?}
    fire-and-forget 语义：写入请求账号画像，失败只记日志，绝不影响调用方 UI。
    """
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or payload.get("deviceId") or "")
    events = payload.get("events")
    if not isinstance(events, list) or not events or len(events) > 20:
        raise HTTPException(status_code=400, detail="events must be a non-empty list (≤20)")
    recorded = profile.record_implicit_event(account, events, device_id=device_id)
    return {"ok": True, "recorded": bool(recorded)}


@router.post("/api/profile/implicit")
async def api_profile_implicit_manage(request: Request):
    """隐式画像面板管理：freeze / unfreeze / set / reset（可见可纠原则的用户侧）。"""
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    try:
        return profile.manage_implicit(account, str(payload.get("action") or ""),
                                       dim=str(payload.get("dim") or ""),
                                       key=str(payload.get("key") or ""),
                                       value=payload.get("value"))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/api/profile/dashboard")
async def api_profile_dashboard(request: Request, device_id: str = ""):
    """画像仪表盘（按请求账号）：隐式状态的派生视图（衰减/保留/成熟度/账本都在服务端算）。"""
    account = _account_id(request)
    # 打开画像面板＝设备绑定元数据登记点；只读查阅态跳过（T187），绝不登记查阅者设备。
    # device_id 仅作元数据，画像本体读的是当前请求账号的 profile.json。
    if not _readonly_request(request):
        if device_id:
            profile.note_device_binding(device_id, account=account)
    return profile.implicit_dashboard(account)



@router.get("/api/backup/export")
async def api_backup_export(request: Request = None):
    # 查阅态拒绝整包导出（2026-10-07 拍板，T187 顺带项）：allowBrowse 的礼节是
    # 「只读查阅此账号的会话与知识」，整包 .pmu 是把对方全部内容（消息/知识/
    # KV/画像）一次带走，超出浏览语义——读得走、搬不走。PNG 海报与单画布
    # .pmu（纯前端产物）不受影响。前端 ui.js exportData 同步有闸（先礼后兵）。
    if _readonly_request(request):
        raise HTTPException(status_code=403, detail="查阅模式：只读，不能导出对方数据")
    account = _account_id(request)
    # 设备提示（前端 2026-10-07 起恒传）：画像按账号隔离的圈定键——导出只带
    # 本账号归属的画像设备；顺手登记绑定，归属随首次导出/使用自然长全
    device_id = str(request.query_params.get("device_id") or "") if request is not None else ""
    if device_id:
        profile.note_device_binding(device_id, account=account)
    # D5-6：scope=account（默认，当前学习档案）/ machine（本机全部档案）
    scope = str(request.query_params.get("scope") or "account").lower() if request is not None else "account"
    if scope not in ("account", "machine"):
        raise HTTPException(status_code=400, detail="scope 必须是 account 或 machine")
    # T201：整包导出要读全部会话消息文件，挪 to_thread 防卡事件循环
    return await asyncio.to_thread(_build_backup_payload, account, device_id, True, False, scope)


@router.post("/api/backup/preview")
async def api_backup_preview(request: Request):
    """导入预览：只读统计与冲突，不写盘。前端确认框据此渲染。"""
    payload = await _parse_json_object(request)
    backup = payload.get("backup") if isinstance(payload.get("backup"), dict) else payload
    if not isinstance(backup, dict):
        raise HTTPException(status_code=400, detail="Backup payload must be an object")
    mode = str(payload.get("mode") or "merge").lower()
    if mode not in ("merge", "replace"):
        raise HTTPException(status_code=400, detail="mode must be merge or replace")
    conflict = str(payload.get("conflict") or "newer").lower()
    if conflict not in ("newer", "backup", "manual"):
        raise HTTPException(status_code=400, detail="conflict must be newer, backup or manual")
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or "")
    return await asyncio.to_thread(
        _preview_backup, backup, mode == "replace", account, device_id, conflict)


@router.get("/api/backup/snapshots")
async def api_backup_snapshots(request: Request = None):
    """本账号最近的自动备份（导入/恢复前自动生成，最多 10 份；另有每日全量备份最多 3 份）。"""
    account = _account_id(request)
    snapshots = await asyncio.to_thread(list_auto_backups, account)
    return {"snapshots": snapshots}


@router.get("/api/backup/storage-health")
async def api_backup_storage_health(request: Request = None):
    """存储损坏体检（供前端全局告警横幅轮询与恢复入口使用）。

    刻意用 _account_id_raw 而非 _account_id：accounts.json 损坏时 _account_id 会抛 503，
    而体检接口正是给用户看「到底哪坏了、最近有什么备份可恢复」的，本身必须能打开。
    """
    account = accounts.validate_account_id(_account_id_raw(request))

    def _collect():
        snapshots = list_auto_backups(account)
        latest = snapshots[0] if snapshots else None
        items = []
        for info in json_io.list_active_corruptions():
            items.append({
                "file": Path(info["path"]).name,
                "path": info["path"],
                "quarantine": info["quarantine"],
                "detectedAt": info.get("detectedAt", 0),
            })
        return {"ok": True, "corruptions": items, "latestSnapshot": latest}

    return await asyncio.to_thread(_collect)


@router.post("/api/backup/snapshots/{snapshot_id}/restore")
async def api_backup_snapshot_restore(snapshot_id: str, request: Request):
    if _readonly_request(request):
        raise HTTPException(status_code=403, detail="查阅模式：只读，不能恢复备份")
    payload = await _parse_json_object(request)
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or "")
    if device_id:
        profile.note_device_binding(device_id, account=account)
    try:
        backup = await asyncio.to_thread(read_auto_backup, account, snapshot_id)
        # 恢复本身也是破坏性写入：先把当前状态再存一份，恢复错了还能退回。
        # 若当前数据文件已损坏导致无法生成正常逻辑快照，改做原字节物理抢救快照（不生成空壳假备份），
        # 绝不因为「前置备份失败」把用户修复损坏文件的路堵死。
        try:
            auto = await asyncio.to_thread(create_auto_backup, account, device_id, "restore")
        except (json_io.StorageCorruptionError, json_io.StorageReadError) as exc:
            logger.warning("恢复前逻辑快照因现存文件损坏未生成，改做原字节抢救备份：%s", exc)
            try:
                salvage = await asyncio.to_thread(create_salvage_backup, account, "restore")
            except Exception as salvage_exc:
                raise HTTPException(status_code=500, detail=f"原文件抢救备份失败，已取消恢复：{salvage_exc}") from salvage_exc
            auto = {"salvage": True, "reason": "salvage", "note": str(exc), **salvage}
        result = await asyncio.to_thread(
            _restore_backup, backup, True, account=account, device_id=device_id,
            conflict="backup")
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="备份不存在或已清理")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (HTTPException, json_io.StorageError):
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    result["restoredFrom"] = snapshot_id
    result["autoBackup"] = auto
    return result


@router.post("/api/backup/import")
async def api_backup_import(request: Request):
    payload = await _parse_json_object(request)
    backup = payload.get("backup") if isinstance(payload.get("backup"), dict) else payload
    if not isinstance(backup, dict):
        raise HTTPException(status_code=400, detail="Backup payload must be an object")
    mode = str(payload.get("mode") or "merge").lower()
    if mode not in ("merge", "replace"):
        raise HTTPException(status_code=400, detail="mode must be merge or replace")
    conflict = str(payload.get("conflict") or "newer").lower()
    if conflict not in ("newer", "backup", "manual"):
        raise HTTPException(status_code=400, detail="conflict must be newer, backup or manual")
    decisions = payload.get("decisions")
    restore_models = payload.get("restoreModels")
    if restore_models is not None and not isinstance(restore_models, list):
        raise HTTPException(status_code=400, detail="restoreModels 必须是字符串数组")
    account = _account_id(request, payload)
    device_id = str(payload.get("device_id") or "")
    if device_id:
        profile.note_device_binding(device_id, account=account)
    # 583：默认先自动备份当前账号；备份没写成就不做破坏性写入。
    auto_backup = payload.get("auto_backup", True) is not False
    auto_meta = None
    if auto_backup:
        try:
            auto_meta = await asyncio.to_thread(
                create_auto_backup, account, device_id, "import")
        except (json_io.StorageCorruptionError, json_io.StorageReadError) as exc:
            # 现存文件本身损坏时逻辑快照只能是空壳（拒绝污染快照池）；改做原字节物理抢救后继续导入修复
            logger.warning("导入前逻辑快照因现存文件损坏未生成，改做原字节抢救备份：%s", exc)
            try:
                salvage = await asyncio.to_thread(create_salvage_backup, account, "import")
            except Exception as salvage_exc:
                raise HTTPException(status_code=500, detail=f"原文件抢救备份失败，已取消导入：{salvage_exc}") from salvage_exc
            auto_meta = {"salvage": True, "reason": "salvage", "note": str(exc), **salvage}
        except Exception as exc:
            raise HTTPException(
                status_code=500, detail=f"导入前自动备份失败，已取消导入：{exc}")
    try:
        # T201：导入是全量写（会话/消息/知识/公式/KV），挪 to_thread 防卡事件循环
        result = await asyncio.to_thread(
            _restore_backup, backup, mode == "replace", account=account,
            device_id=device_id, conflict="backup" if mode == "replace" else conflict,
            decisions=decisions, restore_model_ids=restore_models)
    except (HTTPException, json_io.StorageError):
        raise
    except Exception as exc:
        # _restore_backup 失败时已整体回滚，把回滚报告带回给调用方
        raise HTTPException(status_code=500, detail=str(exc))
    # 只在调用方明确要求自动备份时回传元信息（既有 API 调用方的响应形状不变）
    if auto_meta is not None and payload.get("auto_backup") is True:
        result["autoBackup"] = auto_meta
    return result
