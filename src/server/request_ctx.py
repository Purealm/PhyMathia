"""请求上下文公共层（T163 自 main.py 收编）：账号域解析与只读查阅判据。

全部账号化路由的单一咽喉（_account_id 的 404 语义＝T186 幽灵闸门）与
只读查阅态判据（T187）都住这里；路由模块经 from .request_ctx import 取用，
闸门中间件（_readonly_browse_gate，留在 main）不经过这里——它只认路径与
方法白名单。2026-10-25 T35 起线性主聊天退役门禁（chat 与 context/preview
共用）也住这里（文件尾）。命名空间里不持任何路径常量：账号域路径一律
调用期经 accounts.resolve_paths 解析（tests 的批量路径重定向夹具因此对路由模块免补丁）。
"""

import asyncio
import json

from fastapi import HTTPException, Request

from . import accounts


_DEFAULT_JSON_MAX_BYTES = 128 * 1024 * 1024  # 128MB 硬上限（覆盖含附件的大型备份导入）
_CSRF_FORBIDDEN_CT = ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data")


async def _parse_json_object(request: Request, max_bytes: int = _DEFAULT_JSON_MAX_BYTES) -> dict:
    headers = getattr(request, "headers", None)
    ct = ""
    if headers is not None:
        ct = (headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if ct in _CSRF_FORBIDDEN_CT:
        raise HTTPException(status_code=415, detail="Content-Type must be application/json")
    if hasattr(request, "stream"):
        chunks = []
        total = 0
        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            if max_bytes and total > max_bytes:
                raise HTTPException(status_code=413, detail="Request body too large")
            chunks.append(chunk)
        raw = b"".join(chunks)
    else:
        # 测试/内嵌桩只实现 body() 时的兼容路径
        raw = await request.body()
        if max_bytes and len(raw) > max_bytes:
            raise HTTPException(status_code=413, detail="Request body too large")
    try:
        payload = await asyncio.to_thread(json.loads, raw)
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid JSON")
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="JSON object expected")
    return payload


def _readonly_request(request: Request = None) -> bool:
    """请求是否来自只读查阅态（前端 fetch 包装恒带 X-Phymathia-Readonly 头）。

    GET 路由里有「带副作用」的少数派（画像归属登记）：查阅者的动作不能写进
    被查阅账号，用这个判据分流（T187 2026-10-07）。服务端无身份概念，只认头
    ——与 _readonly_browse_gate 同一条诚实声明（防前端漏闸，不防手写 curl）。
    """
    try:
        return bool(request is not None and request.headers.get("x-phymathia-readonly"))
    except Exception:
        return False


# 账号已删/不存在：404 同时带标记头。前端 config.js 的 fetch 包装读它触发
# 「自动切回」重载（指针悬空的活标签页不必等用户手动刷新）；detail 文案给人看、
# 头给代码认——改文案不动这个契约，头名两边同改。
_ACCOUNT_GONE_HEADERS = {"X-Phymathia-Account-Gone": "1"}


class RequestContextError(HTTPException):
    """请求上下文错误：在 FastAPI 默认 detail 之外带可机读 code（与可选 cause）。

    main.py 注册专属 handler 输出 `{detail, code, cause?}`；直接挂进裸
    FastAPI 测试 app（无专属 handler）时仍按父类 HTTPException 保留状态码。
    """

    def __init__(self, status_code: int, detail: str, *, code: str,
                 cause: str | None = None, headers: dict | None = None):
        super().__init__(status_code=status_code, detail=detail, headers=headers)
        self.code = code
        self.cause = cause

    def envelope(self) -> dict:
        body = {"detail": self.detail, "code": self.code}
        if self.cause is not None:
            body["cause"] = self.cause
        return body


# 账号 id 也可由请求头显式声明（A-10.5 / L5-38：query/body/header 三源统一校验）
_ACCOUNT_HEADER = "x-phymathia-account-id"


def _query_account_values(request: Request) -> list:
    """收集 query 里显式出现的 account_id / accountId 全部值（含重复参数与空串）。"""
    values = []
    if request is None:
        return values
    try:
        q = request.query_params
    except Exception:
        return values
    if q is None:
        return values
    for key in ("account_id", "accountId"):
        try:
            if hasattr(q, "getlist"):
                found = list(q.getlist(key) or [])
            else:
                found = []
                v = q.get(key)
                if v is not None:
                    found = [v]
        except Exception:
            found = []
        values.extend(found)
    return values


def _body_account_values(payload) -> list:
    if not isinstance(payload, dict):
        return []
    values = []
    for key in ("account_id", "accountId"):
        if key in payload:
            values.append(payload.get(key))
    return values


def _header_account_values(request: Request) -> list:
    """收集 X-Phymathia-Account-Id 头（若显式出现，空串也算显式非法）。"""
    if request is None:
        return []
    headers = getattr(request, "headers", None)
    if headers is None:
        return []
    try:
        v = headers.get(_ACCOUNT_HEADER)
        if v is None:
            v = headers.get("X-Phymathia-Account-Id")
        if v is not None:
            return [v]
    except Exception:
        return []
    try:
        if hasattr(headers, "keys"):
            for k in headers.keys():
                if str(k).lower() == _ACCOUNT_HEADER:
                    return [headers.get(k)]
    except Exception:
        pass
    return []


def _ensure_account_live(account: str) -> None:
    """非 default 账号必须已登记且不在墓碑期，否则 404＋墓碑头（前端自动切号）。"""
    if account == accounts.DEFAULT_ACCOUNT:
        return
    if accounts.has_account_tombstone(account):
        raise HTTPException(
            status_code=404,
            detail="该账号已删除（保留期内可在回收站恢复）",
            headers=dict(_ACCOUNT_GONE_HEADERS),
        )
    if not accounts.is_registered(account):
        raise HTTPException(
            status_code=404,
            detail="该账号不存在（已被彻底删除）",
            headers=dict(_ACCOUNT_GONE_HEADERS),
        )


def resolve_request_account(request: Request = None, payload: dict = None) -> str:
    """严格解析请求账号域（A-10.5 / L5-38）。

    - 未显式传 account_id（query/body/header 均无）→ 兼容落 default；
    - 显式传了但格式非法（非 str / 空串 / 带空白 / 不匹配白名单 / `_` 前缀）
      → 400 `invalid_account_id`（不再悄悄洗成 default）；
    - 多处同时传了规范化后不同的值 → 400 `account_mismatch`；
    - 合法但已删/未注册的非 default 账号 → 404 ＋ X-Phymathia-Account-Gone。

    刻意**不回退 device_id**（accounts.py 模块注释有完整论证）。这是全部账号化
    路由的单一咽喉：ensure 闸门只拦「经 _account_paths 的写」，而 kv_write 等
    存储原语自带 mkdir 会绕开它把已删账号目录拼回来；404 对活人 tab 是明白话，
    前端读墓碑头自动切号；恢复账号后状态消失，请求自然恢复。default 无墓碑可言、
    且是兜底落点，零开销直通。
    """
    values = []
    values.extend(_query_account_values(request))
    values.extend(_body_account_values(payload))
    values.extend(_header_account_values(request))
    if not values:
        account = accounts.DEFAULT_ACCOUNT
    else:
        normalized = []
        for raw in values:
            if not accounts.is_valid_account_id(raw):
                raise RequestContextError(
                    400, "invalid account_id", code="invalid_account_id")
            normalized.append(raw)
        if len(set(normalized)) > 1:
            raise RequestContextError(
                400, "account_id mismatch across request sources",
                code="account_mismatch")
        account = normalized[0]
    _ensure_account_live(account)
    return account


def _account_id(request: Request = None, payload: dict = None) -> str:
    """请求的账号域（严格解析见 resolve_request_account，保留旧名供路由调用）。"""
    return resolve_request_account(request, payload)


def _account_id_raw(request: Request = None, payload: dict = None) -> str:
    if request is not None:
        try:
            q = request.query_params.get("account_id") or request.query_params.get("accountId")
        except Exception:
            q = None
        if q:
            return accounts.validate_account_id(q)
    if isinstance(payload, dict):
        v = payload.get("account_id") or payload.get("accountId")
        if v:
            return accounts.validate_account_id(v)
    return accounts.DEFAULT_ACCOUNT


def _account_paths(request: Request = None, payload: dict = None):
    """账号域解析 + 目录确保（ensure_account 幂等，热路径有 _ENSURED 缓存）。"""
    return accounts.ensure_account(_account_id(request, payload))


# ====== 线性主聊天退役门禁（2026-09-25 拍板；2026-10-25 T35 自 chat/preview 两份实现收编） ======
# 见 docs/dev/linear-chat-retired.md。原本 /api/models/chat 与 /api/context/preview
# 各写一份、tests 只对拍非同源，加第三种锚要记得改两处；现在锚键与 410 文案只在
# 这里定义一处——preview 的 query 参数名（workflow）在调用点映射成本表的规范锚键。

# prompt 新格式请求的画布锚键（snake/camel 双写）：分支 / 树路径 / 工作流。
_CANVAS_ANCHOR_KEYS = (
    "branch_id", "branchId",
    "graph_path", "graphPath",
    "workflow_context", "workflowContext",
)


def has_canvas_anchor(payload: dict) -> bool:
    """prompt 新格式请求是否带画布锚——两端口共用的同源判据。

    L5-39：锚按类型与合法性判定，不再只看原始真值——branch_id 必须是非空
    字符串，graph_path 必须是非空 dict 列表，workflow_context 必须是非空 dict。
    """
    if not isinstance(payload, dict):
        return False
    for key in _CANVAS_ANCHOR_KEYS:
        value = payload.get(key)
        if key in ("branch_id", "branchId"):
            if isinstance(value, str) and value.strip():
                return True
        elif key in ("graph_path", "graphPath"):
            if (isinstance(value, list) and value
                    and all(isinstance(item, dict) for item in value)):
                return True
        elif key in ("workflow_context", "workflowContext"):
            if isinstance(value, dict) and value:
                return True
    return False


def enforce_retired_linear_chat_gate(*, quick: bool, unanchored_prompt: bool,
                                     workflow_field: str = "workflow_context") -> None:
    """quick 寒暄一律 410（线性语义，带锚也拒，只防外部直调）；带 prompt 无锚
    同样 410——保证「预览里能看到」与「真实请求能发出」是同一套边界。
    workflow_field 只进提示文案：chat 请求体叫 workflow_context、preview 的
    query 参数叫 workflow，两端口原文案逐字保留（T35 合并时零变化）。
    410 响应统一带 `code='retired_linear_chat'` 与机读 `cause`（L5-39）。
    """
    if quick:
        raise RequestContextError(
            410,
            "quick 寒暄通道已随线性主聊天退役（2026-09-25），不再受理",
            code="retired_linear_chat", cause="quick",
        )
    if unanchored_prompt:
        raise RequestContextError(
            410,
            "无锚普通 prompt 已随线性主聊天退役（2026-09-25）："
            f"分支/苏格拉底请带 branch_id 或 graph_path，工作流请带 {workflow_field}",
            code="retired_linear_chat", cause="unanchored_prompt",
        )
