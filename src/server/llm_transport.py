"""统一网络传输与重试策略属主（步骤 05B，D5-5 甲 / A-10 / C-4-3）。

只负责：错误分类、重试/换备用判定、400 窄白名单参数降级阶梯、退避与 Retry-After、
以及底层 chat/completions 网络调用循环（流式与非流式）。

硬边界：
- 同模型自动重试仅限「超时 / 连接失败 / 408 / 429 / 5xx」，且必须在吐出首个正文
  ``delta.content`` 之前（``reasoning_content`` 不算正文）；401/403/400 绝不重试。
- 400 窄白名单协议降级固定阶梯：剥 ``stream_options`` → ``reasoning_effort:max`` 降
  ``high`` → 剥思考参数（各至多一次、限首正文前）。400 协议降级不消耗网络重试次数。
- 401/403/400 绝不驱动自动换备用模型；换备用同样限首正文前，取消立即上抛。
- 本模块不记 ``usage_stats`` 账（由调用方各记一次，防双记），也不 import ``*_routes``。
- ``llm_transport`` 内部通过模块属性 ``http_client.get_http_client()`` 取连接池，
  或接收调用方显式 ``client`` 注入，确保测试补丁打在真实属主上。

Q4：对 ``harness/`` 仅开放 ``__all__`` 中的 6 个公开函数；异常类与策略表供 ``server``
内部与 ``main.py`` 经模块属性使用（``harness`` 侧只读异常实例属性，不 import 异常类）。
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from typing import Any, Callable, Optional

import httpx
from fastapi import HTTPException

from . import http_client, llm_common

logger = logging.getLogger(__name__)

DEFAULT_RETRY_DELAYS = (1.0, 3.0)
DEFAULT_RETRY_AFTER_CAP = 30.0

_THINKING_PARAM_KEYS = ("reasoning_effort", "enable_thinking", "thinking", "think")
_RETRY_KINDS = frozenset({"timeout", "connect", "rate_limit", "server_error"})
_FALLBACK_KINDS = frozenset({"timeout", "connect", "rate_limit", "server_error"})

# 上游 6 槽与任务默认参数策略表（A-10.1 / L5-32）：服务端统一解析默认槽位与
# max_tokens 上限/思考地板档；调用方显式手动选模型/思考档仅覆盖本次。
MODEL_ROLES = ("agent", "html", "graph", "descriptor", "quiz", "branch")

# 供应商未显式指定模型时的默认模型策略表（L7-05：路由层不得写死模型名）
DEFAULT_MODELS_BY_PROVIDER: dict[str, str] = {
    "deepseek": "deepseek-chat",
}

TASK_PARAM_POLICY: dict[str, dict[str, Any]] = {
    "chat": {"model_role": "agent", "thinking_mode": "slot"},
    "analysis": {"model_role": "agent", "thinking_mode": "slot"},
    "workflow": {"model_role": "agent", "thinking_mode": "slot"},
    "socratic": {
        "model_role": "branch", "thinking_mode": "floor",
        "max_tokens_default": 2000, "max_tokens_cap": 2000,
    },
    "learn": {
        "model_role": "branch", "thinking_mode": "floor",
        "max_tokens_default": 2000, "max_tokens_cap": 2000,
    },
    "quiz_generate": {"model_role": "quiz", "thinking_mode": "slot"},
    "quiz_verify": {"model_role": "quiz", "thinking_mode": "slot"},
    "quiz_score": {"model_role": "quiz", "thinking_mode": "slot"},
    "quiz_explain": {"model_role": "quiz", "thinking_mode": "slot"},
    "viz": {"model_role": "html", "thinking_mode": "slot"},
    "descriptor": {"model_role": "descriptor", "thinking_mode": "slot"},
    "knowledge_extract": {"model_role": "descriptor", "thinking_mode": "slot"},
    "fix_formula": {"model_role": "descriptor", "thinking_mode": "slot"},
    "harness": {"model_role": "graph", "thinking_mode": "slot"},
}

# 已知上游错误码的静态属性表（供 classify_transport_error 归类携带 code 的包装异常）
_CODE_KIND_TABLE: dict[str, tuple[str, str, bool, int]] = {
    "upstream_auth": ("auth", "upstream_auth", False, 502),
    "upstream_rate_limit": ("rate_limit", "upstream_rate_limit", True, 429),
    "upstream_timeout": ("timeout", "upstream_timeout", True, 504),
    "upstream_connect": ("connect", "upstream_connect", True, 502),
    "upstream_disconnect": ("connect", "upstream_disconnect", True, 502),
    "upstream_bad_request": ("bad_request", "upstream_bad_request", False, 502),
    "upstream_server_error": ("server_error", "upstream_server_error", True, 502),
    "upstream_http_error": ("http", "upstream_http_error", False, 502),
    "upstream_error": ("unknown", "upstream_error", False, 502),
    "generation_interrupted": ("cancelled", "generation_interrupted", False, 499),
}


def resolve_default_model(provider: str = "") -> str:
    """按供应商查默认模型名（策略表唯一真源）；无默认时回空串，由调用方走缺参校验。"""
    return DEFAULT_MODELS_BY_PROVIDER.get(str(provider or "").strip().lower(), "")


def resolve_task_param_policy(task_kind: str = "", model_role: str = "") -> dict[str, Any]:
    """按任务类型/显式槽位查参数策略（非 6 公开网络函数之一，供 server 内部策略表用）。

    返回 ``{task_kind, model_role, model_role_valid, thinking_mode, max_tokens_default,
    max_tokens_cap}``；未知 ``model_role`` 不静默落 descriptor，而是回退任务默认槽并
    标 ``model_role_valid=False``。未知任务类型回退 ``agent`` 槽通用策略。
    """
    key = str(task_kind or "").strip()
    base = TASK_PARAM_POLICY.get(key)
    if base is None:
        # 按前缀归并 quiz_* 等子任务到已知策略行
        matched = next((v for k, v in TASK_PARAM_POLICY.items() if key.startswith(k + "_")), None)
        base = matched or TASK_PARAM_POLICY["chat"]
    out = dict(base)
    role = str(model_role or "").strip()
    out["task_kind"] = key
    if role:
        out["model_role_valid"] = role in MODEL_ROLES
        if role in MODEL_ROLES:
            out["model_role"] = role
    else:
        out["model_role_valid"] = True
    return out


class LLMTransportError(Exception):
    """统一传输层错误（内部传递；由调用方映射为 HTTP 信封或各自异常类型）。"""

    def __init__(
        self,
        detail: str,
        *,
        code: str = "upstream_error",
        kind: str = "unknown",
        retryable: bool = False,
        http_status: int = 502,
        upstream_status: Optional[int] = None,
        retry_after: Optional[float] = None,
        partial_content: str = "",
        retry_count: int = 0,
        degrade_steps: Optional[list] = None,
    ):
        super().__init__(detail)
        self.detail = detail
        self.code = code
        self.kind = kind
        self.error_kind = _kind_to_error_kind(kind)
        self.retryable = bool(retryable)
        self.http_status = int(http_status)
        self.status_code = http_status
        self.upstream_status = upstream_status
        self.retry_after = retry_after
        self.partial_content = partial_content
        self.retry_count = int(retry_count or 0)
        self.degrade_steps = list(degrade_steps or [])
        # 标记供适配壳（如 harness/llm_runtime）无需 import 本类即可识别
        self.is_llm_transport_error = True


class TransportHTTPError(HTTPException):
    """FastAPI 开流前 HTTP 错误信封（继承 HTTPException 兼容直调测试断言）。

    ``main.py`` 注册专属 exception_handler，输出
    ``{detail(中文str), code, retryable, upstreamStatus?, retryAfter?}`` 并在需要时
    带 ``Retry-After`` 响应头；``detail`` 保持字符串，旧前端与测试读取不变。
    """

    def __init__(
        self,
        status_code: int,
        detail: str,
        *,
        code: str = "upstream_error",
        retryable: bool = False,
        upstream_status: Optional[int] = None,
        retry_after: Optional[float] = None,
        headers: Optional[dict] = None,
    ):
        super().__init__(status_code=int(status_code), detail=str(detail), headers=headers)
        self.code = str(code or "upstream_error")
        self.retryable = bool(retryable)
        self.upstream_status = upstream_status
        self.retry_after = retry_after

    def envelope(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "detail": self.detail,
            "code": self.code,
            "retryable": self.retryable,
        }
        if self.upstream_status is not None:
            body["upstreamStatus"] = self.upstream_status
        if self.retry_after is not None:
            body["retryAfter"] = self.retry_after
        return body

    def response_headers(self) -> dict[str, str]:
        out = dict(self.headers or {})
        if self.retry_after is not None and "Retry-After" not in out:
            out["Retry-After"] = str(int(self.retry_after)) if float(self.retry_after).is_integer() else f"{self.retry_after:g}"
        return out

    @classmethod
    def from_transport_error(cls, err: LLMTransportError) -> "TransportHTTPError":
        return cls(
            err.http_status,
            err.detail,
            code=err.code,
            retryable=err.retryable,
            upstream_status=err.upstream_status,
            retry_after=err.retry_after,
        )


def transport_http_error(status_code: int, detail: str, *, code: str, retryable: bool = False,
                         upstream_status: Optional[int] = None,
                         retry_after: Optional[float] = None) -> TransportHTTPError:
    """便捷构造非网络类本地 HTTP 错误信封（供 models_routes 本地 4xx 出口用）。"""
    return TransportHTTPError(
        status_code, detail, code=code, retryable=retryable,
        upstream_status=upstream_status, retry_after=retry_after,
    )


def _kind_to_error_kind(kind: str) -> str:
    return {
        "auth": "auth",
        "rate_limit": "rate_limit",
        "timeout": "timeout",
        "connect": "connect",
        "bad_request": "bad_request",
        "server_error": "model_unavailable",
        "cancelled": "interrupted",
    }.get(str(kind or ""), str(kind or "unknown") or "unknown")


def _parse_retry_after_value(raw: Any, cap: float) -> Optional[float]:
    if raw is None:
        return None
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        return None
    if value < 0 or value != value:  # NaN 拒收
        return None
    return min(value, max(0.0, float(cap)))


def _response_retry_after(resp_or_exc: Any, cap: float) -> Optional[float]:
    # 优先已有属性（如包装异常透传的 retry_after）
    direct = getattr(resp_or_exc, "retry_after", None)
    if direct is not None:
        try:
            return _parse_retry_after_value(direct, cap)
        except Exception:
            pass
    for holder in (resp_or_exc, getattr(resp_or_exc, "response", None), getattr(resp_or_exc, "headers", None)):
        if holder is None:
            continue
        headers = holder if isinstance(holder, dict) or hasattr(holder, "get") else None
        if headers is None:
            continue
        try:
            val = headers.get("Retry-After") or headers.get("retry-after")
        except Exception:
            val = None
        parsed = _parse_retry_after_value(val, cap)
        if parsed is not None:
            return parsed
    return None


def classify_transport_error(
    error: Any = None,
    detail_text: str = "",
    *,
    status_code: Optional[int] = None,
    headers: Any = None,
    retry_after_cap: float = DEFAULT_RETRY_AFTER_CAP,
) -> dict[str, Any]:
    """把异常或上游状态码归为结构化错误描述（纯函数，不抛错、不改网络状态）。

    返回字段：``kind``（timeout/connect/rate_limit/server_error/auth/bad_request/http/
    cancelled/unknown）、``code``、``retryable``、``httpStatus``、``upstreamStatus``、
    ``retryAfter``、``detail``。
    支持：``classify_transport_error(exc)``、``classify_transport_error(429)``、
    ``classify_transport_error(exc, "正文", status_code=503)``。
    """
    if isinstance(error, int) and status_code is None:
        status_code = error
        error = None

    upstream_status = status_code
    if upstream_status is None:
        raw_up = getattr(error, "upstream_status", None)
        if isinstance(raw_up, int):
            upstream_status = raw_up
    raw_sc = getattr(error, "status_code", None)
    if upstream_status is None:
        resp_sc = getattr(getattr(error, "response", None), "status_code", None)
        if isinstance(resp_sc, int) and 100 <= resp_sc < 600:
            upstream_status = resp_sc
    if upstream_status is None and isinstance(raw_sc, int) and 100 <= raw_sc < 600:
        # LLMTransportError 的 status_code 是本地映射码时，优先用 response.status_code
        resp = getattr(error, "response", None)
        rsc = getattr(resp, "status_code", None)
        upstream_status = rsc if isinstance(rsc, int) else raw_sc

    detail = str(detail_text or getattr(error, "detail", "") or (str(error) if error is not None else ""))

    # 1) 取消信号：绝不重试/换模型
    if isinstance(error, asyncio.CancelledError) or type(error).__name__ in ("CancelledError", "AbortError") \
            or getattr(error, "name", "") == "AbortError":
        return {
            "kind": "cancelled", "code": "generation_interrupted", "retryable": False,
            "httpStatus": 499, "upstreamStatus": None, "retryAfter": None, "detail": detail,
        }

    retry_after = _response_retry_after(error, retry_after_cap)
    if headers is not None:
        h_val = _parse_retry_after_value(
            headers.get("Retry-After") or headers.get("retry-after") if hasattr(headers, "get") else None,
            retry_after_cap,
        )
        if h_val is not None:
            retry_after = h_val

    # 2) 已带结构化 code 的异常/错误实例（含 LLMTransportError）
    existing_code = getattr(error, "code", None)
    if isinstance(error, LLMTransportError) or (isinstance(existing_code, str) and existing_code in _CODE_KIND_TABLE):
        code = error.code if isinstance(error, LLMTransportError) else str(existing_code)
        kind, default_code, default_retryable, default_http = _CODE_KIND_TABLE.get(code, ("unknown", code, False, 502))
        retryable = bool(error.retryable) if hasattr(error, "retryable") else default_retryable
        http_status = int(error.http_status) if isinstance(error, LLMTransportError) else default_http
        if code == "generation_interrupted":
            http_status = 499
        return {
            "kind": getattr(error, "kind", kind) or kind,
            "code": code or default_code,
            "retryable": retryable,
            "httpStatus": http_status,
            "upstreamStatus": upstream_status,
            "retryAfter": retry_after if retry_after is not None else getattr(error, "retry_after", None),
            "detail": detail or getattr(error, "detail", ""),
        }

    # 3) httpx 超时（含 ConnectTimeout/ReadTimeout）与 asyncio 超时
    if isinstance(error, (httpx.TimeoutException, TimeoutError)) or type(error).__name__ == "TimeoutError":
        return {
            "kind": "timeout", "code": "upstream_timeout", "retryable": True,
            "httpStatus": 504, "upstreamStatus": upstream_status,
            "retryAfter": retry_after, "detail": detail or "上游模型响应超时",
        }

    # 4) HTTP 状态码（上游响应或 HTTPStatusError）
    if upstream_status is not None:
        st = int(upstream_status)
        if st in (401, 403):
            return {
                "kind": "auth", "code": "upstream_auth", "retryable": False,
                "httpStatus": 502, "upstreamStatus": st, "retryAfter": None, "detail": detail,
            }
        if st == 429:
            return {
                "kind": "rate_limit", "code": "upstream_rate_limit", "retryable": True,
                "httpStatus": 429, "upstreamStatus": st, "retryAfter": retry_after, "detail": detail,
            }
        if st == 408:
            return {
                "kind": "timeout", "code": "upstream_timeout", "retryable": True,
                "httpStatus": 504, "upstreamStatus": st, "retryAfter": retry_after, "detail": detail,
            }
        if st == 400:
            return {
                "kind": "bad_request", "code": "upstream_bad_request", "retryable": False,
                "httpStatus": 502, "upstreamStatus": st, "retryAfter": None, "detail": detail,
            }
        if 500 <= st < 600:
            return {
                "kind": "server_error", "code": "upstream_server_error", "retryable": True,
                "httpStatus": 502, "upstreamStatus": st, "retryAfter": retry_after, "detail": detail,
            }
        return {
            "kind": "http", "code": "upstream_http_error", "retryable": False,
            "httpStatus": 502, "upstreamStatus": st, "retryAfter": retry_after, "detail": detail,
        }

    # 5) httpx 传输/连接错误（含断流 RemoteProtocolError/ReadError）
    if isinstance(error, httpx.TransportError):
        code = "upstream_connect" if isinstance(error, httpx.ConnectError) else "upstream_disconnect"
        return {
            "kind": "connect", "code": code, "retryable": True,
            "httpStatus": 502, "upstreamStatus": None, "retryAfter": None,
            "detail": detail or str(error) or "上游连接失败",
        }

    # 6) 其它无状态错误：不盲目重试、不换备用（守 L5-27 无状态码不乱切）
    return {
        "kind": "unknown", "code": "upstream_error", "retryable": False,
        "httpStatus": 502, "upstreamStatus": None, "retryAfter": None, "detail": detail,
    }


def should_retry_same_model(error: Any, content_emitted: bool = False) -> bool:
    """是否允许同模型自动退避重试（限超时/连接失败/408/429/5xx 且首正文前）。"""
    if content_emitted:
        return False
    info = classify_transport_error(error)
    return bool(info["retryable"] and info["kind"] in _RETRY_KINDS)


def should_switch_fallback(error: Any, content_emitted: bool = False,
                           fallback_enabled: bool = True) -> bool:
    """是否允许自动切换备用模型（401/403/400 绝不换；限首正文前且开关开启）。"""
    if not fallback_enabled or content_emitted:
        return False
    for attr in ("code", "error_kind"):
        val = getattr(error, attr, None)
        if val in ("upstream_auth", "upstream_bad_request", "generation_interrupted", "auth", "bad_request", "model_config"):
            return False
    info = classify_transport_error(error)
    return bool(info["kind"] in _FALLBACK_KINDS)


def next_param_degrade(
    body: dict,
    applied_steps: Optional[set] = None,
    thinking_keys: Optional[list] = None,
) -> Optional[str]:
    """400 窄白名单协议降级固定阶梯（原地修改 ``body``，返回本次执行的阶梯名或 None）。

    顺序：``strip_stream_options`` → ``effort_max_to_high`` → ``strip_thinking``。
    每步至多执行一次；传 ``applied_steps`` 集合可同时防止调用方跨轮重复执行。
    """
    applied = applied_steps if applied_steps is not None else set()

    if "stream_options" in body and "strip_stream_options" not in applied:
        body.pop("stream_options", None)
        applied.add("strip_stream_options")
        return "strip_stream_options"

    if body.get("reasoning_effort") == "max" and "effort_max_to_high" not in applied:
        body["reasoning_effort"] = "high"
        applied.add("effort_max_to_high")
        return "effort_max_to_high"

    keys = list(thinking_keys) if thinking_keys is not None else list(_THINKING_PARAM_KEYS)
    present = [k for k in keys if k in body]
    if present and "strip_thinking" not in applied:
        for k in present:
            body.pop(k, None)
        applied.add("strip_thinking")
        return "strip_thinking"

    return None


def compute_backoff_delay(
    attempt: int,
    retry_after: Optional[float] = None,
    *,
    base_delays=(1.0, 3.0),
    cap: float = DEFAULT_RETRY_AFTER_CAP,
) -> float:
    """计算第 ``attempt`` 次重试（0 起）的退避秒数：Retry-After 优先并封顶。"""
    cap_f = max(0.0, float(cap))
    if retry_after is not None:
        try:
            val = float(retry_after)
            if val >= 0 and val == val:
                return min(val, cap_f)
        except (TypeError, ValueError):
            pass
    delays = tuple(base_delays or ())
    if not delays:
        return 0.0
    idx = max(0, int(attempt or 0))
    chosen = delays[idx] if idx < len(delays) else delays[-1]
    try:
        return min(max(0.0, float(chosen)), cap_f)
    except (TypeError, ValueError):
        return 0.0


async def _maybe_await(value: Any) -> Any:
    if asyncio.iscoroutine(value) or isinstance(value, asyncio.Future):
        return await value
    return value


async def _noop_async() -> None:
    return None


def _shielded_closer(close_fn):
    """把响应关闭包成独立 asyncio.Task 并幂等去重，防取消现场重入/打断把连接留在假关闭态。

    背景（05B 真机断流排查实锤）：取消发生在 `aiter_lines` 内层时，httpx 内部 `finally`
    与外层 `closer()` 会并发进入 `resp.aclose()`，其 `_closed` 标志先置 True 再 await；
    若首个关闭协程在外层任务/anyio 取消作用域内被再次 CancelledError 打断，底层
    `AsyncHTTP11Connection.aclose` 永远跑不完，连接被当成 IDLE 放回池里、上游 TCP 不断。
    这里让真正的 `close_fn()` 在独立 Task 里运行（不继承调用方取消作用域），调用方经
    `asyncio.shield` 等待；调用方自身被取消也只继续等该 Task 真关上再返回。
    """
    box: dict[str, Any] = {}

    async def _run_close():
        try:
            await _maybe_await(close_fn())
        except Exception:
            pass

    async def _closer():
        t = box.get("task")
        if t is None:
            t = box["task"] = asyncio.ensure_future(_run_close())
        while not t.done():
            try:
                await asyncio.shield(t)
            except asyncio.CancelledError:
                # 外层取消照常让上层收 CancelledError；此处先把底层 TCP 关干净再走
                continue

    return _closer


async def _force_close_response_network(resp: Any) -> None:
    """中途取消/断流时立即单方关闭底层 TCP（无锁直连 `_network_stream`，防池化状态机假关闭）。

    仅对异常/取消路径调用；正常读完 `[DONE]` 仍走池化 `resp.aclose()` 回收 keep-alive。
    """
    node = getattr(resp, "stream", None)
    visited = set()
    for _ in range(8):
        if node is None or id(node) in visited:
            break
        visited.add(id(node))
        net = getattr(node, "_network_stream", None)
        if net is not None and callable(getattr(net, "aclose", None)):
            try:
                await _maybe_await(net.aclose())
            except Exception:
                pass
            return
        nxt = (getattr(node, "_httpcore_stream", None) or getattr(node, "_stream", None)
               or getattr(node, "_connection", None))
        if nxt is node:
            break
        node = nxt


async def _open_response(client: Any, url: str, headers: dict, body: dict, *,
                         stream: bool, timeout: Any, prefer_build_send: bool):
    """按 fake/real client 能力打开上游请求，返回 ``(resp, closer_coro_fn)``。

    - ``prefer_build_send=True`` 且支持 ``build_request``/``send`` 时优先该形态
      （models_routes 既有打桩口径）；
    - 流式优先 ``client.stream`` 上下文管理器（harness modelguard 打桩口径）；
    - 非流式优先 ``client.post``（FakePostClient 打桩口径）；
    - 兜底 ``build_request``+``send`` 或 ``client.post``。
    """
    timeout_kw = {} if timeout is httpx.USE_CLIENT_DEFAULT else {"timeout": timeout}
    has_brs = callable(getattr(client, "build_request", None)) and callable(getattr(client, "send", None))

    async def _via_brs():
        req = client.build_request("POST", url, json=body, headers=headers, **timeout_kw)
        resp = await client.send(req, stream=True)

        async def _close():
            fn = getattr(resp, "aclose", None)
            if callable(fn):
                await _maybe_await(fn())
        return resp, _shielded_closer(_close)

    if stream:
        if prefer_build_send and has_brs:
            return await _via_brs()
        if callable(getattr(client, "stream", None)):
            cm = client.stream("POST", url, json=body, headers=headers, **timeout_kw)
            resp = await cm.__aenter__()

            async def _close_cm():
                try:
                    await cm.__aexit__(None, None, None)
                except Exception:
                    fn = getattr(resp, "aclose", None)
                    if callable(fn):
                        try:
                            await _maybe_await(fn())
                        except Exception:
                            pass
            return resp, _shielded_closer(_close_cm)
        if has_brs:
            return await _via_brs()

    # 非流式或兜底
    if not stream and callable(getattr(client, "post", None)) and not (prefer_build_send and has_brs):
        resp = await client.post(url, json=body, headers=headers, **timeout_kw)

        async def _close_post():
            fn = getattr(resp, "aclose", None)
            if callable(fn):
                await _maybe_await(fn())
        return resp, _shielded_closer(_close_post)
    if has_brs:
        return await _via_brs()
    if callable(getattr(client, "post", None)):
        resp = await client.post(url, json=body, headers=headers, **timeout_kw)

        async def _close_post2():
            fn = getattr(resp, "aclose", None)
            if callable(fn):
                await _maybe_await(fn())
        return resp, _shielded_closer(_close_post2)
    raise RuntimeError("client 不支持任何 chat/completions 请求方式")


async def _read_resp_text(resp: Any) -> str:
    aread = getattr(resp, "aread", None)
    if callable(aread):
        raw = await aread()
        if isinstance(raw, bytes):
            return raw.decode("utf-8", "replace")
        return str(raw or "")
    text = getattr(resp, "text", "")
    return str(text or "")


def _make_upstream_error(status: int, body_text: str, resp: Any, cap: float) -> LLMTransportError:
    detail = llm_common.upstream_error_detail(status, str(body_text or "")[:500])
    info = classify_transport_error(status, detail, status_code=status, headers=getattr(resp, "headers", None),
                                    retry_after_cap=cap)
    retry_after = info["retryAfter"]
    err = LLMTransportError(
        detail,
        code=info["code"],
        kind=info["kind"],
        retryable=info["retryable"],
        http_status=info["httpStatus"],
        upstream_status=info["upstreamStatus"],
        retry_after=retry_after,
    )
    # 兼容按 retry_after 属性读的对象
    return err


def _build_stream_result(content_parts, reasoning_parts, tool_acc, last_usage, finish_reason,
                         retry_count, degrade_steps) -> dict[str, Any]:
    content = "".join(content_parts)
    reasoning = "".join(reasoning_parts)
    message: dict[str, Any] = {}
    if content:
        message["content"] = content
    if reasoning:
        message["reasoning_content"] = reasoning
    tool_calls = [tool_acc[k] for k in sorted(tool_acc)]
    if tool_calls:
        message["tool_calls"] = tool_calls
    if finish_reason:
        message["finish_reason"] = finish_reason
    return {
        "content": content,
        "reasoning_content": reasoning,
        "message": message,
        "tool_calls": tool_calls,
        "usage": last_usage,
        "finish_reason": finish_reason,
        "non_json": False,
        "data": None,
        "retry_count": int(retry_count or 0),
        "degrade_steps": list(degrade_steps or []),
    }


def _accumulate_chunk(chunk: dict, content_parts, reasoning_parts, tool_acc, state: dict,
                      on_delta: Optional[Callable]) -> None:
    if not isinstance(chunk, dict):
        return
    if chunk.get("usage"):
        state["usage"] = chunk["usage"]
    choices = chunk.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        return
    choice = choices[0]
    if choice.get("finish_reason"):
        state["finish_reason"] = str(choice["finish_reason"])
    delta = choice.get("delta") or {}
    if not isinstance(delta, dict):
        return
    reasoning = delta.get("reasoning_content")
    if reasoning:
        reasoning_parts.append(str(reasoning))
    text = delta.get("content")
    if text:
        s = str(text)
        content_parts.append(s)
        state["content_emitted"] = True
        if on_delta is not None:
            try:
                on_delta(s)
            except Exception:
                # 预览回调异常不掐断上游读取（保持 llm_runtime 既有口径）
                pass
    for frag in delta.get("tool_calls") or []:
        if not isinstance(frag, dict):
            continue
        try:
            idx = int(frag.get("index") or 0)
        except (TypeError, ValueError):
            idx = 0
        slot = tool_acc.setdefault(
            idx, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
        )
        if frag.get("id"):
            slot["id"] = str(frag["id"])
        fn = frag.get("function") or {}
        if fn.get("name") and not slot["function"]["name"]:
            slot["function"]["name"] = str(fn["name"])
        if fn.get("arguments"):
            arg = fn["arguments"]
            if isinstance(arg, dict):
                arg = json.dumps(arg, ensure_ascii=False)
            slot["function"]["arguments"] += str(arg)


async def stream_chat_completion(
    url: str = "",
    *,
    base_url: str = "",
    headers: Optional[dict] = None,
    body: Optional[dict] = None,
    provider: str = "",
    api_key: str = "",
    gateway_bucket: str = "",
    model: str = "",
    messages: Optional[list] = None,
    temperature: Optional[float] = None,
    stream: bool = True,
    timeout: Any = httpx.USE_CLIENT_DEFAULT,
    client: Any = None,
    on_delta: Optional[Callable[[str], Any]] = None,
    on_line: Optional[Callable[[str], Any]] = None,
    on_open: Optional[Callable[[], Any]] = None,
    max_retries: int = 2,
    retry_delays: Any = None,
    retry_after_cap: float = DEFAULT_RETRY_AFTER_CAP,
    prefer_build_send: bool = False,
) -> dict[str, Any]:
    """统一 chat/completions 执行入口（首正文门 + 400 阶梯 + 同模型退避重试一层）。

    - 流式模式返回 ``{content, reasoning_content, message, tool_calls, usage,
      finish_reason, retry_count, degrade_steps}``，正文增量实时回调 ``on_delta``，
      原始 SSE 行（含 ``data: [DONE]`` 与其它非 data 行）经 ``on_line`` 原样回调；
      上游忽略 stream 回 JSON 时也兼容解析。
    - 非流式模式返回同上结构并附 ``data``（解析出的上游 JSON dict）或
      ``non_json=True, raw_text``（上游 200 非 JSON，由调用方决定透传/记账口径）。
    - 开流前失败抛 ``LLMTransportError``（携 ``http_status/code/retryable/upstream_status/
      retry_after``）；流中途失败抛带 ``partial_content`` 的 ``LLMTransportError``；
      取消（``asyncio.CancelledError``）立即原样上抛，绝不进重试或降级。
    """
    target_url = url or f"{str(base_url or '').rstrip('/')}/chat/completions"
    req_headers = dict(headers or {})
    if not req_headers:
        req_headers = {"Content-Type": "application/json"}
        if api_key and provider != "opencode":
            req_headers["Authorization"] = f"Bearer {api_key}"
        req_headers.update(llm_common.opencode_gateway_headers(base_url or target_url, gateway_bucket))

    orig_body = copy.deepcopy(dict(body or {}))
    if messages is not None and "messages" not in orig_body:
        orig_body["messages"] = messages
    if model and "model" not in orig_body:
        orig_body["model"] = model
    if temperature is not None and "temperature" not in orig_body:
        orig_body["temperature"] = temperature
    orig_body["stream"] = bool(stream)

    base_delays = tuple(retry_delays) if retry_delays is not None else DEFAULT_RETRY_DELAYS
    max_retries_i = max(0, int(max_retries if max_retries is not None else 0))
    work_body = copy.deepcopy(orig_body)
    applied_degrades: set[str] = set()
    degrade_history: list[str] = []

    client_obj = client if client is not None else http_client.get_http_client()

    last_err: Optional[LLMTransportError] = None
    retry_idx = 0
    while True:
        # 内层：400 协议降级阶梯（不消耗网络重试预算）
        retry_for_network = False
        retry_after_for_sleep: Optional[float] = None
        while True:
            resp, closer = None, None
            try:
                resp, closer = await _open_response(
                    client_obj, target_url, req_headers, work_body,
                    stream=bool(stream), timeout=timeout, prefer_build_send=bool(prefer_build_send),
                )
            except asyncio.CancelledError:
                raise
            except Exception as open_exc:
                info = classify_transport_error(open_exc, retry_after_cap=retry_after_cap)
                err = LLMTransportError(
                    info["detail"] or str(open_exc),
                    code=info["code"], kind=info["kind"], retryable=info["retryable"],
                    http_status=info["httpStatus"], upstream_status=info["upstreamStatus"],
                    retry_after=info["retryAfter"], retry_count=retry_idx,
                    degrade_steps=list(degrade_history),
                )
                if should_retry_same_model(err, False) and retry_idx < max_retries_i:
                    last_err = err
                    retry_after_for_sleep = err.retry_after
                    retry_for_network = True
                    break
                raise err from open_exc

            completed_normally = False
            status = getattr(resp, "status_code", None)
            if status is None:
                status = 200
            try:
                if int(status) != 200:
                    text = await _read_resp_text(resp)
                    err = _make_upstream_error(int(status), text, resp, retry_after_cap)
                    err.retry_count = retry_idx
                    err.degrade_steps = list(degrade_history)
                    if int(status) == 400:
                        step = next_param_degrade(work_body, applied_degrades)
                        if step:
                            degrade_history.append(step)
                            logger.warning("llm_transport: 400 degrade '%s' applied for %s", step, target_url)
                            continue
                    if should_retry_same_model(err, False) and retry_idx < max_retries_i:
                        last_err = err
                        retry_after_for_sleep = err.retry_after
                        retry_for_network = True
                        break
                    raise err

                # 200：通知调用方开流已建立（供开流前 HTTP 状态透传决策）
                if on_open is not None:
                    await _maybe_await(on_open())

                ctype = ""
                try:
                    ctype = str((getattr(resp, "headers", None) or {}).get("content-type") or "").lower()
                except Exception:
                    ctype = ""
                is_sse = bool(stream and callable(getattr(resp, "aiter_lines", None)))
                if is_sse and ctype and "text/event-stream" not in ctype:
                    # 上游忽略 stream 参数直接回整段 JSON（如非 SSE 网关）
                    is_sse = False

                if not is_sse:
                    data = None
                    json_fn = getattr(resp, "json", None)
                    if callable(json_fn):
                        try:
                            data = json_fn()
                        except Exception:
                            data = None
                    raw_aread = getattr(resp, "aread", None)
                    if data is not None:
                        raw_bytes = None
                        if callable(raw_aread):
                            try:
                                rb = await raw_aread()
                                if isinstance(rb, bytes) and rb:
                                    raw_bytes = rb
                            except Exception:
                                raw_bytes = None
                        if raw_bytes is None:
                            raw_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
                        text = raw_bytes.decode("utf-8", "replace")
                    else:
                        if callable(raw_aread):
                            rb = await raw_aread()
                            raw_bytes = rb if isinstance(rb, bytes) else str(rb or "").encode("utf-8")
                        else:
                            raw_bytes = str(getattr(resp, "text", "") or "").encode("utf-8")
                        text = raw_bytes.decode("utf-8", "replace")
                        try:
                            data = json.loads(text)
                        except (json.JSONDecodeError, ValueError):
                            data = None
                    if not isinstance(data, dict):
                        return {
                            "content": "", "reasoning_content": "", "message": {}, "tool_calls": [],
                            "usage": None, "finish_reason": "", "non_json": True, "data": data,
                            "raw_text": text, "raw_bytes": raw_bytes, "retry_count": retry_idx,
                            "degrade_steps": list(degrade_history),
                        }
                    msg = {}
                    try:
                        msg = data["choices"][0].get("message") or {}
                    except (KeyError, IndexError, TypeError, AttributeError):
                        msg = {}
                    content = str(msg.get("content") or "") if isinstance(msg, dict) else ""
                    reasoning = str(msg.get("reasoning_content") or "") if isinstance(msg, dict) else ""
                    tool_calls = list(msg.get("tool_calls") or []) if isinstance(msg, dict) else []
                    usage = data.get("usage")
                    finish_reason = ""
                    try:
                        finish_reason = str(data["choices"][0].get("finish_reason") or "")
                    except (KeyError, IndexError, TypeError, AttributeError):
                        pass
                    return {
                        "content": content, "reasoning_content": reasoning, "message": msg,
                        "tool_calls": tool_calls, "usage": usage, "finish_reason": finish_reason,
                        "non_json": False, "data": data, "raw_bytes": raw_bytes, "retry_count": retry_idx,
                        "degrade_steps": list(degrade_history),
                    }

                # SSE 增量读取
                content_parts: list[str] = []
                reasoning_parts: list[str] = []
                tool_acc: dict[int, dict] = {}
                st = {"usage": None, "finish_reason": "", "content_emitted": False}
                forwarded_any = False
                try:
                    async for line in resp.aiter_lines():
                        if on_line is not None:
                            await _maybe_await(on_line(line))
                            forwarded_any = True
                        s = str(line or "").strip()
                        if not s.startswith("data:"):
                            continue
                        payload_text = s[5:].strip()
                        if payload_text == "[DONE]":
                            break
                        try:
                            chunk = json.loads(payload_text)
                        except (json.JSONDecodeError, ValueError):
                            continue
                        _accumulate_chunk(chunk, content_parts, reasoning_parts, tool_acc, st, on_delta)
                except asyncio.CancelledError:
                    raise
                except Exception as stream_exc:
                    info = classify_transport_error(stream_exc, retry_after_cap=retry_after_cap)
                    detail = info["detail"] or str(stream_exc)
                    err = stream_exc if isinstance(stream_exc, LLMTransportError) else LLMTransportError(
                        detail, code=info["code"], kind=info["kind"], retryable=info["retryable"],
                        http_status=info["httpStatus"], upstream_status=info["upstreamStatus"],
                        retry_after=info["retryAfter"],
                    )
                    err.partial_content = "".join(content_parts)
                    err.retry_count = retry_idx
                    err.degrade_steps = list(degrade_history)
                    if should_retry_same_model(err, bool(st["content_emitted"])) and retry_idx < max_retries_i:
                        # 首正文未吐：若已下发过思考预览行，先发 reset 控制行让前端清临时预览
                        if on_line is not None and forwarded_any:
                            reset_line = "data: " + json.dumps(
                                {"phy_reset": True, "stage": "retry", "attempt": retry_idx + 1},
                                ensure_ascii=False,
                            )
                            await _maybe_await(on_line(reset_line))
                        last_err = err
                        retry_after_for_sleep = err.retry_after
                        retry_for_network = True
                        break
                    raise err

                completed_normally = True
                return _build_stream_result(
                    content_parts, reasoning_parts, tool_acc, st["usage"], st["finish_reason"],
                    retry_idx, degrade_history,
                )
            except asyncio.CancelledError:
                raise
            finally:
                if closer is not None:
                    try:
                        if not completed_normally:
                            # 异常/取消中途退出：先单方硬关底层 TCP（立即给上游断流信号），再池化清理
                            await _shielded_closer(lambda: _force_close_response_network(resp))()
                        await closer()
                    except Exception:
                        pass

        # 到这里说明需要同模型网络退避后进入下一轮
        if not retry_for_network or last_err is None or retry_idx >= max_retries_i:
            if last_err is not None:
                raise last_err
            raise LLMTransportError("模型调用失败")
        delay = compute_backoff_delay(
            retry_idx, retry_after_for_sleep, base_delays=base_delays, cap=retry_after_cap
        )
        logger.warning(
            "llm_transport: retryable failure (retry %d/%d) code=%s — sleeping %.2fs",
            retry_idx + 1, max_retries_i, last_err.code, delay,
        )
        retry_idx += 1
        if delay > 0:
            await asyncio.sleep(delay)


__all__ = [
    "classify_transport_error",
    "should_retry_same_model",
    "should_switch_fallback",
    "next_param_degrade",
    "compute_backoff_delay",
    "stream_chat_completion",
]
