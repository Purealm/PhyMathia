"""系统诊断与可选本地向量模型下载路由（2026-12-27）。

- GET  /api/embedding/status   本地向量模型状态 + 下载任务进度（只 stat，不加载推理引擎）
- POST /api/embedding/download 启动后台下载（force=true 强制重下；查阅态由只读中间件拦）
- GET  /api/embedding/verify   逐文件校验模型字节数 + SHA-256（只读，可慢 ~百毫秒级）
- GET  /api/diagnostics/bundle 一键脱敏诊断包（JSON 附件；不写盘、不读用户数据正文）
"""

import asyncio
import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import accounts, diagnostics, embedding, embedding_fetch
from .request_ctx import _account_id_raw, _parse_json_object

router = APIRouter()


@router.get("/api/embedding/status")
async def api_embedding_status():
    def _collect():
        status = embedding.model_status()
        status["download"] = embedding_fetch.download_state()
        return status

    return await asyncio.to_thread(_collect)


@router.post("/api/embedding/download")
async def api_embedding_download(request: Request):
    payload = await _parse_json_object(request)
    force = bool(payload.get("force"))
    state = await asyncio.to_thread(embedding_fetch.start_download, force)
    return {"ok": True, "state": state}


@router.get("/api/embedding/verify")
async def api_embedding_verify():
    files = await asyncio.to_thread(embedding_fetch.verify_model)
    return {"ok": embedding_fetch.verify_ok(files), "files": files}


def _clean_version(raw):
    text = str(raw or "").strip()
    safe = "".join(ch for ch in text if ch.isalnum() or ch in "._-")
    return safe[:40]


@router.get("/api/diagnostics/bundle")
async def api_diagnostics_bundle(request: Request):
    account = accounts.validate_account_id(_account_id_raw(request))
    version = _clean_version(request.query_params.get("v") if request is not None else "")
    user_agent = ""
    if request is not None:
        try:
            user_agent = request.headers.get("user-agent") or ""
        except Exception:
            user_agent = ""
    now = time.time()
    bundle = await asyncio.to_thread(
        diagnostics.build_bundle,
        account,
        version,
        user_agent,
        None,
        now,
    )
    filename = diagnostics.filename_for(now)
    headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    return JSONResponse(content=bundle, headers=headers)
