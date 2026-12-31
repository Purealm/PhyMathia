"""
PhyMathia Web Application - 物理数学双域解释与可视化助手

模型在「模型设置」中配置（支持自定义 OpenAI 兼容模型）。
数据持久化使用 JSON 文件存储，无需 Supabase 或任何外部服务。
"""

import argparse
import asyncio
import base64
import contextlib
import copy
import hashlib
import json
import logging
import os
import re
import sys
import time
import uuid
from contextlib import asynccontextmanager
from logging.config import dictConfig
from pathlib import Path

import uvicorn
import httpx
from uvicorn.config import LOGGING_CONFIG as _UVICORN_LOGGING_CONFIG
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware

# 确保 src/ 与项目根目录都在模块搜索路径（兼容 embeddable python 等环境）
_SRC_DIR = os.path.dirname(os.path.abspath(__file__))
_ROOT_DIR = os.path.dirname(_SRC_DIR)
for _path in (_SRC_DIR, _ROOT_DIR):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from server import http_client  # noqa: E402  共享层：HTTP 客户端单例（lifespan 建连/收尾）
from server import llm_common  # noqa: E402  共享层：网关头/密钥兜底/token 估算唯一事实源
from server import llm_transport  # noqa: E402  共享层：统一传输错误信封异常处理器（05B）
from server import usage_stats  # noqa: E402  共享层：token 用量与缓存命中计量落盘

from server import accounts, backup, concept, continent, context, documents, embedding, family, json_io, knowledge, profile, prompts, request_ctx, storage, trash  # noqa: F401
from server.config import DATA_DIR, ROOT_DIR, STATIC_DIR, STATIC_EXTENSIONS  # noqa: E402
from server.knowledge import _dedupe_knowledge_file
from server.context_preview import router as context_preview_router  # 开发调试用，正式版可删
from server.generation_tasks import PhyMathiaServer as _PhyMathiaServer  # noqa: F401  L5-08 预落盘 shutdown（--reload 复用）
from server.generation_tasks import router as generation_tasks_router  # noqa: F401  484 生成断点续跑：探活/重接流/取消

# ====== 兼容再出口（T163 拆分后 tests/回归脚本仍从 main 命名空间取这些名字）======
# 只再出口「tests/脚本直取/直调」的符号；打桩类名字（get_http_client/
# _summary_tasks/_ai_extract_knowledge/_describe_formulas/UTOPIA_INBOX_DIR）
# 已改靶到属主模块（server.http_client / server.models_routes /
# server.knowledge / server.knowledge_routes），在此再出口反而会留一个
# 补丁打不中的死绑定。
# 路径常量与落盘助手：tests 仍从 main 命名空间直取/直调（RouteTestBase 等）。
# 一律显式点名再导出，不用 import *（pyproject 已恢复 F403/F405 检查）。
from server.config import (  # noqa: F401
    FORMULAS_PATH,
    KV_DIR,
    KNOWLEDGE_PATH,
    MESSAGES_DIR,
    SESSIONS_PATH,
)
from server.storage import _write_json  # noqa: F401
from server.knowledge_routes import (  # noqa: F401
    _card_vector_text,
    _json_get_cache,
    api_delete_formula,
    api_delete_formulas_by_session,
    api_delete_knowledge,
    api_extract_knowledge,
    api_get_continent,
    api_get_families,
    api_get_family_suggestions,
    api_get_formulas,
    api_get_knowledge,
    api_restore_formula,
    api_restore_knowledge,
    api_save_formulas,
    api_save_knowledge,
    api_utopia_inbox_get,
)
from server.models_routes import (  # noqa: F401
    _maybe_schedule_rolling_summary,
    _model_pricing_free,
    _run_rolling_summary,
    _summary_tasks,
    _thinking_request_params,
    api_models_chat,
    api_models_list,
    api_models_probe,
    api_usage_stats,
)
from server.profile_routes import (  # noqa: F401
    api_backup_export,
    api_backup_import,
    api_delete_profile,
    api_get_profile,
    api_profile_candidates,
    api_profile_dashboard,
    api_profile_event,
    api_profile_implicit_manage,
    api_profile_manage,
    api_update_profile,
)
from server.session_routes import (  # noqa: F401
    api_accounts_allow_browse,
    api_accounts_create,
    api_accounts_delete,
    api_accounts_list,
    api_accounts_rename,
    api_clear_all_sessions,
    api_clear_messages,
    api_delete_kv,
    api_delete_session,
    api_get_kv,
    api_get_messages,
    api_get_messages_batch,
    api_get_sessions,
    api_save_messages,
    api_save_sessions,
    api_trash_account_purge,
    api_trash_account_restore,
    api_trash_empty,
    api_trash_list,
    api_trash_purge,
    api_trash_restore,
    api_trash_settings,
    api_update_session,
)


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

# ====== 服务端日志文件（T211） ======
# 应用此前只往 console 打日志：logs/server-<port>.log 是 shell 重定向的产物，无限
# append、换端口/启动方式另起新文件永不清理（实测约 0.5MB/h）。这里给应用装上自己的
# 轮转文件句柄——基于 uvicorn 默认 LOGGING_CONFIG 派生，单例 RotatingFileHandler
# 经 dictConfig 同时挂 root 与 uvicorn/uvicorn.access（uvicorn.error 无 handler，
# 记录经 root 传播一并进文件）；每文件 5MB×5 份封顶，console 观感不变。
# 文件不可写（只读目录/权限不足）时整体退回 console-only 原行为。
_LOG_FILE_TEMPLATE = "server-{port}.log"
_LOG_MAX_BYTES = 5 * 1024 * 1024
_LOG_BACKUP_COUNT = 5
_LOG_FORMATTER = "phymathia"
_LOG_FILE_HANDLER = "phymathia_file"
_LOG_CONSOLE_HANDLER = "phymathia_console"


def _resolve_log_file(port: int):
    """返回 logs/server-<port>.log 路径（目录不存在则建）；不可写时返回 None。"""
    base = Path(_ROOT_DIR)
    log_dir = base / "logs"
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / _LOG_FILE_TEMPLATE.format(port=port)
        with open(log_file, "a", encoding="utf-8"):
            pass  # 预建文件＋可写性探测，失败即走 console-only
        return log_file
    except OSError as e:
        logger.warning(f"file logging disabled: cannot write {log_dir} ({e})")
        return None


def _server_log_config(log_file: Path) -> dict:
    """派生 uvicorn 默认日志配置：console 句柄原样保留，另加单例轮转文件句柄。"""
    cfg = copy.deepcopy(_UVICORN_LOGGING_CONFIG)
    cfg["formatters"][_LOG_FORMATTER] = {
        "format": "%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    }
    cfg["handlers"][_LOG_FILE_HANDLER] = {
        "class": "logging.handlers.RotatingFileHandler",
        "formatter": _LOG_FORMATTER,
        "filename": str(log_file),
        "maxBytes": _LOG_MAX_BYTES,
        "backupCount": _LOG_BACKUP_COUNT,
        "encoding": "utf-8",
    }
    # root：dictConfig 的 root 段会整体替换 basicConfig 装的 console 句柄，
    # 所以 console 必须在这里显式列出，否则控制台直接静默
    cfg["handlers"][_LOG_CONSOLE_HANDLER] = {
        "formatter": _LOG_FORMATTER,
        "class": "logging.StreamHandler",
        "stream": "ext://sys.stderr",
    }
    cfg["root"] = {"level": "INFO", "handlers": [_LOG_CONSOLE_HANDLER, _LOG_FILE_HANDLER]}
    # uvicorn 两个自带 handler 的 logger 追加同一文件句柄实例（共享单例，不会出现
    # 两个句柄各转各的轮转混乱）；uvicorn.error 无 handler，靠 root 传播
    for name in ("uvicorn", "uvicorn.access"):
        handlers = cfg["loggers"].setdefault(name, {}).setdefault("handlers", [])
        if _LOG_FILE_HANDLER not in handlers:
            handlers.append(_LOG_FILE_HANDLER)
    return cfg

# ====== FastAPI 应用 ======
def _registered_accounts_safe() -> list:
    """读已登记账号列表；accounts.json 损坏时不阻塞 default 的启动迁移与后台任务。"""
    try:
        return [accounts.DEFAULT_ACCOUNT, *accounts.load_registry().keys()]
    except Exception as e:
        logger.warning(f"accounts registry unavailable, fallback to default only: {e}")
        return [accounts.DEFAULT_ACCOUNT]


def _migrate_kv_split_all_accounts() -> None:
    """启动迁移（幂等）：把主文件里的会话级键与族键搬进各自拆分文件。

    必须逐账号跑：读路由只认拆分落点，非 default 账号主文件里没迁走的旧键
    （T214 前 socratic/mem/quiz/continent 都写主文件）会变成读不到的孤儿。
    单个账号失败只记警告不中断启动——下次启动幂等重跑。
    """
    for account in _registered_accounts_safe():
        try:
            storage.kv_migrate_split_keys(account=account)
        except Exception as e:
            logger.warning(f"kv split migration failed for account {account}: {e}")


def _migrate_shared_models() -> None:
    """启动迁移（幂等，2026-12-31 步骤 06 方案甲）：把各账号 models.json/auth.json
    合并迁移到本机共享 `<data-dir>/models.json` 与 `<data-dir>/auth.json`，源文件原子
    move 到各账号 migration_legacy/。严格读取——任一源文件损坏即中止整个迁移、源文件
    一字不动（GET 随后返回 503 走损坏横幅）；失败只记错误不中断启动，下次启动幂等重跑。
    """
    from server import model_config_store as _store
    try:
        _store.migrate_shared_models()
    except Exception as e:  # noqa: BLE001 - 迁移失败不阻断启动，由 503 防线与诊断入口提示
        logger.error(f"shared models migration failed (legacy files kept intact): {e}")


async def _daily_backup_loop():
    """每日全量自动备份后台循环：启动 60s 后首查，之后每小时检查一次是否跨天未备份。

    首查留 60s 延迟让短生命周期实例（如测试 TestClient 启停）在零 IO 下即可取消任务；
    实际打包在 asyncio.to_thread 工作线程跑，不占事件循环。写盘与含附件口径见 backup.py。
    """
    await asyncio.sleep(60)
    while True:
        try:
            for account in await asyncio.to_thread(_registered_accounts_safe):
                await asyncio.to_thread(backup.run_daily_backup_if_due, account)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - 后台任务永不因单次失败退出
            logger.warning(f"daily backup loop tick failed: {e}")
        await asyncio.sleep(3600)


def _sweep_stale_busy_all_accounts() -> int:
    from server import generation_tasks as _gen_tasks
    total = 0
    for account in _registered_accounts_safe():
        try:
            total += _gen_tasks.sweep_stale_busy_graphs(account)
        except Exception as e:
            logger.warning(f"stale busy sweep failed for account {account}: {e}")
    return total


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _app.state.http_client = http_client.get_http_client()
    # 启动第一件事：续滚上次进程被杀/断电留下的未完成恢复事务，清掉已提交残留日志
    try:
        stats = await asyncio.to_thread(backup.recover_interrupted_restores)
        if stats.get("rolledBack"):
            logger.warning(f"startup rolled back {stats['rolledBack']} interrupted restore(s)")
    except Exception as e:
        logger.error(f"startup interrupted-restore recovery failed: {e}")
    _migrate_shared_models()
    # T184：旧版设备画像一次性迁移到账号目录（迁移前回滚快照、非 trash 留存、线程安全幂等）
    try:
        await asyncio.to_thread(profile.migrate_legacy_profiles)
    except Exception as _pm_e:
        logger.warning(f'startup profile account migration skipped: {_pm_e}')
    # 步骤 09（D5-7 甲）：旧全局 Φ 反馈文件一次性归户到 data/users/<account>/（幂等）
    try:
        from server import feedback_migration as _feedback_migration
        _fb_stats = await asyncio.to_thread(_feedback_migration.migrate_legacy_feedback)
        if _fb_stats.get("migrated") or _fb_stats.get("legacy"):
            logger.info(f"startup legacy feedback migration: {_fb_stats}")
    except Exception as _fb_e:
        logger.warning(f'startup legacy feedback migration skipped: {_fb_e}')
    _migrate_kv_split_all_accounts()
    try:
        swept = await asyncio.to_thread(_sweep_stale_busy_all_accounts)
        if swept:
            logger.info(f"startup swept {swept} stale busy node(s) to interrupted")
    except Exception as e:
        logger.warning(f"startup stale busy sweep failed: {e}")
    daily_task = asyncio.create_task(_daily_backup_loop())
    try:
        yield
    finally:
        # 幂等兜底：主入口由 _PhyMathiaServer.shutdown() 在等待在途请求之前先跑
        try:
            from server import generation_tasks as _gen_tasks
            await _gen_tasks.flush_inflight(timeout=3.0)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"lifespan shutdown flush_inflight failed: {e}")
        daily_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await daily_task
        await http_client.close_http_client()


app = FastAPI(
    title="PhyMathia",
    description="物理数学双域解释与可视化助手",
    lifespan=lifespan,
)

if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from harness.api import router as harness_router, phi_router as phi_sessions_router
from harness.prompts import PHI_CONTEXT

app.include_router(harness_router, prefix="/api/harness")
app.include_router(phi_sessions_router)
app.include_router(context_preview_router)  # 开发调试用，正式版可删

# Φ 默认上下文：2026-10-11 随 src/system prompt.md 退役改为代码内常量
# （harness/api.py 的 payload.context 优先、app.state 兜底的取值口不变）。
app.state.harness_context = PHI_CONTEXT

def _resolve_active_port() -> int:
    """解析本服务监听端口：命令行 -p/--port 优先，其次 PHYMATHIA_PORT，默认 5050。"""
    argv = sys.argv[1:]
    for idx, arg in enumerate(argv):
        if arg in ("-p", "--port") and idx + 1 < len(argv):
            try:
                port = int(argv[idx + 1])
                if 1 <= port <= 65535:
                    return port
            except ValueError:
                pass
        elif arg.startswith("--port="):
            try:
                port = int(arg.split("=", 1)[1])
                if 1 <= port <= 65535:
                    return port
            except ValueError:
                pass
    try:
        port = int(os.environ.get("PHYMATHIA_PORT", "5050"))
        if 1 <= port <= 65535:
            return port
    except ValueError:
        pass
    return 5050


_ACTIVE_PORT = _resolve_active_port()
_LOCAL_ORIGIN_PATTERN = rf"^https?://(localhost|127\.0\.0\.1|\[::1\]):{_ACTIVE_PORT}$"

app.add_middleware(
    CORSMiddleware,
    # 仅允许本机当前服务端口来源（服务只绑定 127.0.0.1），避免本机其他端口网页跨域读取配置与数据
    allow_origin_regex=_LOCAL_ORIGIN_PATTERN,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# 静态 JS/CSS/JSON 走 gzip；SSE（text/event-stream）会自动跳过压缩。
app.add_middleware(GZipMiddleware, minimum_size=1024)


# ====== Host 白名单（T289，2026-10-12）：本地服务只认本机 Host ======
# 防 DNS rebinding：恶意网页把攻击域名解析到 127.0.0.1，就能借浏览器对本地 API
# 发「简单请求」（不经 CORS 预检，POST 写动作会真实执行）。服务只绑 127.0.0.1，
# 合法 Host 只有本机名——其余一律 403，rebinding 域名进不了任何路由。HTTP/1.0
# 无 Host 头放行（浏览器必带 Host，无头请求构不成 rebinding 面）。日后若要开放
# 局域网访问，绑定地址与这里白名单要一起改。tests 的 TestClient 已统一指到
# 127.0.0.1（base_url），与真实 localhost 语义一致。
_LOCAL_HOSTNAMES = {"localhost", "127.0.0.1", "::1"}
_LOCAL_ORIGIN_RE = re.compile(_LOCAL_ORIGIN_PATTERN, re.IGNORECASE)
_CSRF_MUTATING_METHODS = {"POST", "PUT", "DELETE", "PATCH"}


def _host_hostname(raw: str) -> str:
    if raw.startswith("["):  # [::1]:5050
        return raw[1:raw.index("]")] if "]" in raw else raw[1:]
    if raw.count(":") == 1:  # localhost:5050
        return raw.split(":", 1)[0]
    return raw  # 不带端口（普通域名或裸 IPv6）


@app.middleware("http")
async def _host_allowlist_gate(request: Request, call_next):
    raw = (request.headers.get("host") or "").strip().lower()
    if raw and _host_hostname(raw) not in _LOCAL_HOSTNAMES:
        return JSONResponse({"detail": "forbidden: 本地服务只接受本机 Host 访问"}, status_code=403)
    if request.method.upper() in _CSRF_MUTATING_METHODS:
        sec_fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
        if sec_fetch_site == "cross-site":
            return JSONResponse({"detail": "forbidden: 拒绝跨站写请求 (CSRF)"}, status_code=403)
        origin = (request.headers.get("origin") or "").strip()
        if origin and not _LOCAL_ORIGIN_RE.match(origin):
            return JSONResponse({"detail": "forbidden: 非本机 Origin 禁止发起写请求"}, status_code=403)
    return await call_next(request)


# ====== 只读查阅（P3 2026-10-07）：后端兜底闸门 ======
# 前端处于只读查阅态时（config.js 查阅元键 → window.PHYMATHIA_READONLY），fetch
# 包装给所有 /api/ 请求带 X-Phymathia-Readonly 头，并在客户端先拦非 GET。这里按
# 同一张白名单兜底 403——防的是前端漏打的写点闸门让改写请求溜出去，不防手写
# curl（本地无认证，allow_browse 是 UI 层礼节性隔离，诚实声明口径见 backlog T179）。
_READONLY_MUTATING = {"POST", "PUT", "DELETE", "PATCH"}
# 读语义 POST 白名单：上游代理查询，无本地存储写动作，查阅态放行
# （与 config.js PHY_READONLY_SAFE_POST 一字对应，两边同改）
_READONLY_SAFE_POST = {"/api/models/list"}


@app.middleware("http")
async def _readonly_browse_gate(request: Request, call_next):
    if request.method in _READONLY_MUTATING and request.headers.get("x-phymathia-readonly"):
        path = request.url.path
        if path.startswith("/api/") and path not in _READONLY_SAFE_POST:
            return JSONResponse({"detail": "查阅模式：只读，不能修改数据"}, status_code=403)
    return await call_next(request)


@app.middleware("http")
async def _security_headers_gate(request: Request, call_next):
    """S0 防点击劫持响应头：禁止被外部页面 iframe 嵌入。
    仅设 frame-ancestors 'none' 与 X-Frame-Options: DENY，不上 script-src 'self'
    以免破坏现存内联事件处理器与 srcdoc iframe 可视化渲染。"""
    response = await call_next(request)
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Content-Security-Policy", "frame-ancestors 'none'")
    return response


# ====== 数据损坏 / 读盘失败防线（2026-12-27）======
# 两类情况统一返回 503 + JSON detail/code + X-Phymathia-Storage-Corrupt 头：
# ① StorageCorruptionError：文件内容损坏，写入已被阻断且原字节已留底 .corrupt-*.bak；
# ② StorageReadError：文件存在但读盘 OSError（权限/IO 故障），拒绝盲目覆盖。
# 前端 config.js 全局 fetch 包装监听该响应头弹出常驻警示横幅与备份恢复入口——
# 不会像 404 Account-Gone 那样触发自动切账号，也不会像普通 500 那样只留 console 报错。
@app.exception_handler(json_io.StorageCorruptionError)
async def _storage_corruption_error_handler(request: Request, exc: json_io.StorageCorruptionError):
    return JSONResponse(
        status_code=503,
        content={
            "detail": exc.detail,
            "code": "storage_corrupt",
            "path": Path(exc.path).name,
            "quarantine": exc.quarantine,
        },
        headers={"X-Phymathia-Storage-Corrupt": "1"},
    )


@app.exception_handler(json_io.StorageReadError)
async def _storage_read_error_handler(request: Request, exc: json_io.StorageReadError):
    return JSONResponse(
        status_code=503,
        content={
            "detail": exc.detail,
            "code": "storage_read_error",
            "path": Path(exc.path).name,
        },
        headers={"X-Phymathia-Storage-Corrupt": "1"},
    )


@app.exception_handler(request_ctx.RequestContextError)
async def _request_context_error_handler(request: Request, exc: request_ctx.RequestContextError):
    """账号严格校验 400 / 线性退役 410 统一结构化信封：保留 HTTPException 头。"""
    return JSONResponse(
        status_code=exc.status_code,
        content=exc.envelope(),
        headers=exc.headers,
    )


@app.exception_handler(llm_transport.TransportHTTPError)
async def _llm_transport_http_error_handler(request: Request, exc: llm_transport.TransportHTTPError):
    """05B / A-10.4：开流前上游错误统一结构化信封（detail 恒中文串，另带 code/retryable 等）。"""
    return JSONResponse(
        status_code=exc.status_code,
        content=exc.envelope(),
        headers=exc.response_headers(),
    )


@app.middleware("http")
async def _storage_corruption_header_gate(request: Request, call_next):
    """只读接口遇到损坏降级返回 200/304 时（如 GET messages 返回 [] 保持兼容），本中间件
    也会补上 X-Phymathia-Storage-Corrupt 头，确保用户同样立刻收到前端醒目告警，不被静默蒙住。
    正常请求零开销（仅比较两次整数版本号）。"""
    before = json_io.corruption_version()
    response = await call_next(request)
    try:
        if json_io.corruption_version() != before:
            response.headers["X-Phymathia-Storage-Corrupt"] = "1"
    except Exception:
        pass
    return response


# ====== 页面路由 ======
# 显式缓存口径（根治「改了没生效必须 Ctrl+Shift+R」）：应用产物文件名无内容指纹
# （app.js 靠构建时写入 index.html 的 ?v=<内容哈希> 区分版本，HTML 本身必须每次
# 协商才能拿到新哈希），统一发 no-cache——每次协商、ETag 命中回 304、永不 stale。
# 别换成 max-age（哪怕很短）：/vendor/ 第三方本地副本没有版本指纹，长了就是更新不掉。
# 例外（T377）：带 ?v=<内容哈希> 的请求是构建写死在 index.html 里的内容寻址 URL，
# 内容变＝哈希变＝URL 变，长缓存永不 stale——这类走 immutable 一年，刷新不再发
# 41 个条件请求；HTML 仍每次协商，新构建落地即换新 ?v=，用户普通刷新拿新产物。
# /api/*、/v1/*、/health 走各自路由，不经静态通道，结构上不受影响。
_CACHE_NO_CACHE = {"Cache-Control": "no-cache"}
_CACHE_IMMUTABLE = {"Cache-Control": "public, max-age=31536000, immutable"}
# 构建写 ?v= 时用内容哈希前 8 位十六进制（build_frontend.mjs），按此放宽到 6–16 位防格式微调
_VERSIONED_RE = re.compile(r"^[0-9a-f]{6,16}$")


def _static_file_response(request: Request, file_path: Path) -> Response:
    """静态文件响应：?v= 内容指纹走 immutable 长缓存，其余 no-cache 协商 + 304。

    本环境 starlette(1.6) 的 FileResponse 只发 ETag、不再做条件判定（老版本
    会在响应类内部比对其返回 304）——no-cache 若没有 304，浏览器每次都全量
    重拉。这里按 starlette 同一算法（md5(mtime-size)）自行比对，命中即 304
    并保留缓存头；不命中走 FileResponse（它自带的 ETag 与这里一致）。
    """
    v = request.query_params.get("v", "")
    if _VERSIONED_RE.fullmatch(v):
        # immutable：浏览器连协商都不发；FileResponse 仍带 ETag，只是没人再问
        return FileResponse(str(file_path), headers=_CACHE_IMMUTABLE)
    stat = file_path.stat()
    etag = '"%s"' % hashlib.md5(
        f"{stat.st_mtime}-{stat.st_size}".encode(), usedforsecurity=False
    ).hexdigest()
    inm = request.headers.get("if-none-match", "")
    candidates = [t.strip().removeprefix("W/").removeprefix("w/") for t in inm.split(",") if t.strip()]
    if etag in candidates or "*" in candidates:
        return Response(status_code=304, headers={**_CACHE_NO_CACHE, "ETag": etag})
    return FileResponse(str(file_path), headers=_CACHE_NO_CACHE)


@app.get("/")
async def root(request: Request):
    index_html = STATIC_DIR / "index.html"
    if index_html.exists():
        # FileResponse（而非 HTMLResponse）：自带 ETag/Last-Modified，配合
        # no-cache 让普通刷新就能命中 304，构建新产物后普通刷新即拿到新 JS
        return _static_file_response(request, index_html)
    raise HTTPException(status_code=404, detail="Index page not found")


@app.get("/chat")
async def chat_ui(request: Request):
    return await root(request)


@app.get("/health")
async def health_check():
    data_writable = False
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        data_writable = os.access(DATA_DIR, os.W_OK)
    except OSError:
        data_writable = False
    active_corruptions = json_io.list_active_corruptions()
    checks = {
        "data_dir_writable": data_writable,
        "corrupt_file_count": len(active_corruptions),
    }
    if not data_writable:
        return JSONResponse(
            status_code=503,
            content={
                "status": "error",
                "message": "PhyMathia data directory is not writable",
                "checks": checks,
            },
        )
    if active_corruptions:
        return {
            "status": "degraded",
            "message": "PhyMathia is running with quarantined storage corruption",
            "checks": checks,
        }
    return {"status": "ok", "message": "PhyMathia is running", "checks": checks}


# ====== 业务路由（T163 拆分：模型对话 / 用户数据 / 知识内容 / 画像备份四域）======
# include 顺序＝原 main.py 路由定义顺序（chat→sessions→knowledge→profile），
# serve_static_file 的 catch-all 必须留在所有 API 路由之后（见其节头注释）。
from server import diagnostics_routes, input_routes, knowledge_routes, models_routes, profile_routes, session_routes, skills_routes  # noqa: E402
app.include_router(models_routes.router)
# 生成任务（484 断点续跑）：服务端持任务，GET 探活/重接流、DELETE 取消
app.include_router(generation_tasks_router)
app.include_router(session_routes.router)
app.include_router(knowledge_routes.router)
# 输入节点素材摄取（2026-10-22 重做）：机械转写通道（documents/parse 已退役，T383）
app.include_router(input_routes.router)
app.include_router(profile_routes.router)
# 技能（skill）自建内容 CRUD（2026-11-16 skill 系统第 2 版）
app.include_router(skills_routes.router)
# 系统诊断与可选本地向量模型下载（2026-12-27）：脱敏诊断包 / 模型一键下载校验
app.include_router(diagnostics_routes.router)

# ====== 静态文件 catch-all（必须放在所有 API 路由之后）======
@app.get("/{filename:path}")
async def serve_static_file(filename: str, request: Request):
    if not filename:
        return await root(request)
    path = Path(filename)
    if path.suffix.lower() in STATIC_EXTENSIONS:
        try:
            file_path = (STATIC_DIR / filename).resolve()
            # 防目录穿越：仅允许解析后仍位于 STATIC_DIR 内的文件
            if file_path.is_relative_to(STATIC_DIR.resolve()) and file_path.exists() and file_path.is_file():
                return _static_file_response(request, file_path)
        except (ValueError, OSError):
            raise HTTPException(status_code=404, detail="Not found")
    raise HTTPException(status_code=404, detail="Not found")

# 启动前初始化账号域（默认账号）并清理历史重复知识点：
# ensure_account 幂等——首次启动把 data/ 根的旧全局文件整体搬进 default 账号
# 目录（只 mv 不删，flag 防重跑），之后每请求 ensure 命中缓存零开销。
# 账号注册表或知识库若损坏，启动阶段记 error 后继续拉起服务（健康检查、备份恢复与
# 体检接口照常可用；坏文件的写入仍由底层写闸拒绝，绝不会在启动时被空壳覆盖）。
for _startup_init_name, _startup_init_fn in (
    ("ensure default account", accounts.ensure_account),
    ("dedupe knowledge file", _dedupe_knowledge_file),
):
    try:
        _startup_init_fn()
    except Exception as _init_e:
        logger.error(f"startup {_startup_init_name} skipped: {_init_e}")
try:
    # 回收站过期清理（2026-10-07，全账号惰性兜底；trash 目录缺失时 no-op）
    trash.purge_expired_all()
except Exception as _trash_e:
    logger.warning(f"trash startup purge failed: {_trash_e}")

# ====== 启动 ======
def parse_args():
    parser = argparse.ArgumentParser(description="Start PhyMathia")
    parser.add_argument("-p", "--port", type=int, default=_ACTIVE_PORT, help="Server port")
    parser.add_argument("--reload", action="store_true", help="Enable auto reload")
    parser.add_argument("--no-file-log", action="store_true",
                        help="Disable rotating file logging (logs/server-<port>.log)")
    return parser.parse_args()


def _run_reload_server(_config):
    """--reload 子进程入口：照 uvicorn.run 的 ChangeReload 流程，但 target 换成
    会预落盘的 _PhyMathiaServer.run，热重载重启/退出也走 L5-08 的 3s 落盘。"""
    from uvicorn.supervisors import ChangeReload

    _sock = _config.bind_socket()
    try:
        ChangeReload(_config, target=_PhyMathiaServer(_config).run, sockets=[_sock]).run()
    except KeyboardInterrupt:
        pass


def _run_http_server(args, extra_uvicorn):
    """启动 HTTP 服务；--reload 与普通模式共用 _PhyMathiaServer（L5-08）。"""
    if args.reload:
        logger.warning(
            "--reload 仅用于开发热重载：已接入 _PhyMathiaServer.shutdown() 预落盘；日常运行请勿加 --reload"
        )
        _config = uvicorn.Config(
            "main:app",
            host="127.0.0.1",
            port=args.port,
            reload=True,
            workers=1,
            timeout_graceful_shutdown=3,
            **extra_uvicorn,
        )
        _run_reload_server(_config)
    else:
        _config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=args.port,
            workers=1,
            timeout_graceful_shutdown=3,
            **extra_uvicorn,
        )
        _PhyMathiaServer(_config).run()


if __name__ == "__main__":
    args = parse_args()
    # T211：文件日志在 banner 之前装配，启动横幅与后续 uvicorn 访问日志都进文件；
    # 未启用（--no-file-log 或文件不可写）时 uvicorn 侧保持默认装配，行为不变
    _log_config = None
    if not args.no_file_log:
        _log_file = _resolve_log_file(args.port)
        if _log_file is not None:
            _log_config = _server_log_config(_log_file)
            dictConfig(_log_config)
    logger.info("=" * 50)
    logger.info("PhyMathia")
    logger.info(f"  - Port: {args.port}")
    logger.info("  - 模型：需在「模型设置」中配置（支持 OpenAI 兼容接口）")
    logger.info("=" * 50)
    logger.info(f"访问地址: http://localhost:{args.port}")

    _extra_uvicorn = {"log_config": None} if _log_config is not None else {}
    _run_http_server(args, _extra_uvicorn)