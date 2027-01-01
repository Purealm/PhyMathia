"""Φ model runtime — single owner for model resolution, retries, streaming, and _call_model.

Step 05A (L7-01 / C-4-3): extracted verbatim from ``harness.review`` so every
production call site and every test/bench patch targets ``harness.llm_runtime``
via module attributes (no duplicate patchable implementation in ``review.py``).
Must NOT import ``harness.review`` (avoid circular imports).
"""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import logging
import os
import re
import time
from contextlib import contextmanager
from typing import Any, Dict, Optional

import httpx

from server import llm_transport
from server import model_auth
from server import usage_stats  # 共享层：token 用量与缓存命中计量落盘
from server.http_client import get_http_client
from server.llm_common import (
    PROVIDER_BASE_URLS,
    opencode_gateway_headers,
    thinking_request_params,
    upstream_error_detail,
    validate_model_target,
)

from .json_utils import extract_json, strip_reasoning

logger = logging.getLogger("harness.llm_runtime")


class HarnessError(RuntimeError):
    def __init__(
        self,
        message: str = "",
        *,
        status_code: Optional[int] = None,
        http_status: Optional[int] = None,
        code: Optional[str] = None,
        retryable: Optional[bool] = None,
        error_kind: Optional[str] = None,
    ):
        super().__init__(message)
        if status_code is not None:
            self.status_code = int(status_code)
        if http_status is not None:
            self.http_status = int(http_status)
        if code is not None:
            self.code = code
        if retryable is not None:
            self.retryable = bool(retryable)
        if error_kind is not None:
            self.error_kind = error_kind


# harness 无会话上下文，按进程派生稳定 id（2026-10-01 起降级为兜底桶）：
# 请求带合法 Φ 会话 id 时分桶走会话键（见 _harness_session_key），进程级 id
# 只在缺失/非法时兜底；也是计量记录里 harness 调用的兜底会话桶标识
_HARNESS_SESSION_ID = "phymathia-harness-" + str(os.getpid())

# Φ 分桶按会话（2026-10-01）：同一 Φ 会话的请求落同一网关缓存桶
# （x-opencode-session 头与计量 sessionId 同源），保住网关侧缓存亲和，跨会话
# 不再互相挤占。api 层在调用 review_graph/resolve_focus 前经
# harness_session_bucket 置入按请求的会话 id，_call_model 读取后消毒；
# 非法/缺失回退上面的进程级 _HARNESS_SESSION_ID。
_HARNESS_SESSION_KEY: contextvars.ContextVar = contextvars.ContextVar(
    "phymathia_harness_session_key", default=""
)


def _harness_session_key(raw: str) -> str:
    """消毒 Φ 会话分桶键：1~64 位字母/数字/下划线/连字符原值直用；空/缺失回退
    进程级 _HARNESS_SESSION_ID。超长或含空格/特殊字符时（L5-33）改用确定性
    哈希键（仍为网关安全的 [A-Za-z0-9_-]{1,64}），不再回退进程级 PID 桶导致
    不同长会话挤进同一缓存桶；输出与输入同确定性，网关头与计量 sessionId 同源。"""
    raw = str(raw or "").strip()
    if not raw:
        return _HARNESS_SESSION_ID
    if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", raw):
        return raw
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    if re.fullmatch(r"[A-Za-z0-9_-]+", raw):
        return raw[:39] + "_" + digest
    return "phi_" + digest


@contextmanager
def harness_session_bucket(raw: str):
    """api 层专用：请求处理期间把 Φ 会话 id 置为网关分桶键，退出复位。

    走 ContextVar 而非显式传参：review_graph 到 _call_model 的链路穿过
    _counted_call/_summarize_history/_selfcheck_ops 多个内部函数，且模型调用
    桩是固定签名（多余 kwargs 直接 TypeError，见 _counted_call 上方拍板）。"""
    token = _HARNESS_SESSION_KEY.set(str(raw or ""))
    try:
        yield
    finally:
        _HARNESS_SESSION_KEY.reset(token)


# ---- T95 上游容错：瞬时失败静默重试 ----
# 线上实测（1432 次调用 358 次失败）里 429/503 与网络超时占大头，属可自愈的
# 瞬时故障；此前一律直接抛给用户。退避序列最多 2 次重试；Retry-After 优先，
# 毫秒级封顶防止上游给出离谱等待。测试用 monkeypatch 注入 (0, 0) 免真睡。
_RETRY_DELAYS = (1.0, 3.0)
_RETRY_AFTER_CAP = 30.0
# D5-5 统一重试码表（超时/连接失败另由传输层按异常类型识别）；网络循环本体在 llm_transport
_RETRYABLE_STATUS_CODES = (408, 429, 500, 502, 503, 504)
# L5-26：拆 connect=10s 与 read=90s，避免 connect 也占满 90s 挤压 review 180s 总钟
_HARNESS_TIMEOUT = httpx.Timeout(90.0, connect=10.0)


def _parse_retry_after(resp) -> Optional[float]:
    """上游 Retry-After 头（秒数形式）解析，封顶 _RETRY_AFTER_CAP；无/非法返回 None。

    HTTP-date 形式（RFC 7231 允许）不做时钟推算，直接回落退避序列——
    多等一两秒无妨，解析错时间才危险。"""
    try:
        raw = resp.headers.get("Retry-After") if resp is not None else None
    except Exception:
        raw = None
    if raw is None:
        return None
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        return None
    if value < 0:
        return None
    return min(value, float(_RETRY_AFTER_CAP))


def _retry_delay(round_index: int, retry_after: Optional[float] = None) -> float:
    """第 round_index 次重试的等待秒数：Retry-After 优先，否则退避序列该次值。"""
    if retry_after is not None:
        return float(retry_after)
    delays = _RETRY_DELAYS or ()
    if 0 <= round_index < len(delays):
        return float(delays[round_index])
    return float(delays[-1]) if delays else 0.0


def _supports_json_mode(provider: str) -> bool:
    """Providers that accept response_format={"type":"json_object"}."""
    return str(provider or "").strip().lower() in ("deepseek", "openai")


def _resolve_model(model: Optional[Dict[str, Any]], account: str = "default") -> Dict[str, Any]:
    model = model or {}
    provider = str(model.get("provider") or "deepseek").strip()
    model_name = str(model.get("model") or model.get("model_name") or "deepseek-chat").strip()
    base_url = str(model.get("base_url") or model.get("baseUrl") or "").strip()
    api_key = str(model.get("api_key") or model.get("apiKey") or "").strip()
    model_config_id = str(model.get("model_config_id") or model.get("modelConfigId") or "").strip()
    # L5-32 / A-10：model_config_id 由服务端共享 models.json 回填 canonical provider/model/base_url
    # （模型与密钥同源，不只拿 id 补钥却按前端临时字符串发模型名）；存储损坏异常不吞，照常上抛。
    if model_config_id:
        entries = model_auth.read_models_entries(account)
        matched = next((m for m in entries if str(m.get("id") or "") == model_config_id), None)
        if matched is not None:
            provider = str(matched.get("provider") or provider).strip()
            model_name = str(matched.get("model") or model_name).strip()
            if not base_url:
                base_url = str(matched.get("baseUrl") or matched.get("base_url") or "").strip()
    # 统一四级密钥解析（server.model_auth.resolve_request_api_key）：
    # 请求显式新 key → 当前账号 auth.json 按 model_config_id / provider 补钥（含 origin 锁）→ .env 兜底
    try:
        api_key, base_url, env_key_used, _used_saved = model_auth.resolve_request_api_key(
            account,
            provider=provider,
            req_api_key=api_key,
            base_url=base_url,
            model_config_id=model_config_id,
            model_name=model_name,
            wide_go=True,
            deepseek_last_resort=True,
        )
    except model_auth.ModelAuthError as exc:
        raise HarnessError(
            exc.detail,
            status_code=exc.status_code,
            http_status=exc.status_code,
        ) from exc
    if not base_url:
        base_url = PROVIDER_BASE_URLS.get(provider, "")
    if not model_name:
        raise HarnessError("模型名称不能为空")
    # 防 SSRF 外发 .env 密钥：与 main/documents/knowledge 同口径（唯一实现已
    # 下沉 llm_common.validate_model_target）——env 兜底 key 只允许发往官方
    # 域名，远程端点强制 https；base_url 为空时顺带回填 provider 默认地址。
    # harness 此前是唯一不校验的模块（T98），请求体写任意 base_url 就能把
    # .env 末位兜底的 DEEPSEEK_API_KEY 发过去。
    try:
        base_url = validate_model_target(provider, base_url, env_key_used)
    except ValueError as exc:
        raise HarnessError(str(exc)) from exc
    resolved = {
        "provider": provider,
        "model": model_name,
        "base_url": base_url,
        "api_key": api_key,
        # T97 推理档位随 model dict 透传（_call_model 不新加形参——测试桩是
        # 固定签名）；相位默认在 review_graph 里补，这里只认模型条目自带值。
        "thinking": str(model.get("thinking") or ""),
        # L5-33：账号随 model dict 透传给 _call_model 记账（_call_model 不加形参）
        "account": account,
    }
    if model_config_id:
        resolved["model_config_id"] = model_config_id
    return resolved


def _apply_thinking_default(target: Dict[str, Any], thinking: str) -> None:
    """思考档覆盖（2026-11-13 C）：显式 payload.thinking 优先，其余一律保留
    _resolve_model 里的模型条目自带值（通常为空＝不发思考参数）。

    旧 T97 相位默认（PHASE_THINKING）已退役——它让 Φ 与其余五功能用了两套规则，
    且同一个空值在前端既表示「跟随主槽」又表示「交给相位默认」，界面与实际发送
    对不上。现在六个功能统一跟随槽位档位，Φ 面板按钮仍是显式覆盖出口。
    primary 与备用候选共用（T95 换模型后必须对候选重新应用一遍）。"""
    if thinking:
        target["thinking"] = thinking


def _sanitize_fallback_models(raw: Any) -> Optional[list]:
    """T95 备用模型清洗：至多 2 个，每项只留四字段（全部 str 化），缺 model 整项丢弃。

    前端开关关闭时 payload 根本不带该字段；打开时才出现——但服务端不能信前端
    形状（与 _resolve_model 同款的非法即拒），未知字段一并剥掉，thinking 不在
    备用契约里（换模型后按相位默认重新解析）。无效/空列表 → None＝不启用。"""
    if not isinstance(raw, list):
        return None
    cleaned: list = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        model_name = str(item.get("model") or item.get("model_name") or "").strip()
        if not model_name:
            continue
        entry = {
            "provider": str(item.get("provider") or "").strip(),
            "api_key": str(item.get("api_key") or item.get("apiKey") or "").strip(),
            "model": model_name,
            "base_url": str(item.get("base_url") or item.get("baseUrl") or "").strip(),
        }
        mid = str(item.get("model_config_id") or item.get("modelConfigId") or "").strip()
        if mid:
            entry["model_config_id"] = mid
        cleaned.append(entry)
        if len(cleaned) >= 2:
            break
    return cleaned or None


def _transport_exc_to_harness_error(exc: BaseException) -> HarnessError:
    """把 llm_transport 的传输异常适配为 Φ HarnessError（不 import 非白名单类名）。"""
    detail = str(getattr(exc, "detail", "") or exc)
    err = HarnessError(
        detail,
        status_code=getattr(exc, "upstream_status", None),
        code=getattr(exc, "code", None),
        retryable=getattr(exc, "retryable", None),
        error_kind=getattr(exc, "error_kind", None),
    )
    partial = str(getattr(exc, "partial_content", "") or "")
    if partial:
        err.partial_content = partial
    retry_after = getattr(exc, "retry_after", None)
    if retry_after is not None:
        err.retry_after = retry_after
    return err


async def _stream_chat_completions(client, url: str, headers: dict, body: dict, on_delta):
    """流式拉取兼容入口（05B 起委托 llm_transport：三级 400 阶梯由传输层统一执行）。

    保留此函数名供既有直测/兼容调用（如 `test_stream_options_downgrade_on_400`）；
    自身不再写重试循环，返回 `(message dict, usage or None)`。
    """
    try:
        res = await llm_transport.stream_chat_completion(
            url, headers=headers, body=dict(body or {}), stream=True,
            timeout=_HARNESS_TIMEOUT, client=client, on_delta=on_delta, max_retries=0,
        )
    except HarnessError:
        raise
    except Exception as exc:
        raise _transport_exc_to_harness_error(exc) from exc
    message = dict(res.get("message") or {})
    if not message and not res.get("content"):
        raise HarnessError("模型响应缺少有效内容")
    return message, res.get("usage")


async def _stream_chat_completions_once(client, url: str, headers: dict, body: dict, on_delta):
    """单次流式拉取（不跑网络重试；400 参数阶梯仍由 llm_transport 处理）。"""
    return await _stream_chat_completions(client, url, headers, body, on_delta)


def _promote_reasoning(content: str, reasoning: Any) -> tuple:
    """正文为空时的思考字段兜底判定（_call_model 与消费端共用一条门槛）。

    返回 (cleaned, promoted, prose_only)：
    - 剥掉思考标签后能解析出 JSON → 提升为正文（有的推理模型把完整操作
      方案全文写进思考字段，不提升会白白丢掉真实输出）；
    - 裸散文式思维链（网关不带 <think> 标签直接下发）绝不提升——曾整段
      英文推理被当 summary 渲染进面板（2026-09-30），返回 prose_only=True。
    """
    alt = strip_reasoning(str(reasoning or ""))
    if not alt.strip():
        return content, False, False
    if extract_json(alt) is not None:
        return alt, True, False
    return content, False, True


# ===== 498：max_tokens 统一清洗/钳制（唯一口径，照抄 workshop_agent/critic）=====
# 坏输入落默认（T222，与 api._safe_int 同款）、`or default` 保住 0/空串走默认、
# 负数落 256 下限、超大值落 ceiling。各通道用自己的上限常量调本函数；
# _call_model 入口再用 MAX_TOKENS_HARD_CEILING 兜一道，任何路径都绕不过。
MIN_MAX_TOKENS = 256
MAX_TOKENS_HARD_CEILING = 32000


def clamp_max_tokens(value, default: int, ceiling: int) -> int:
    """把任意 payload 值清洗成 [MIN_MAX_TOKENS, ceiling] 内的 int。"""
    try:
        tokens = int(value or default)
    except (TypeError, ValueError):
        tokens = default
    return max(MIN_MAX_TOKENS, min(tokens, ceiling))


async def _call_model(
    messages: list,
    model: Dict[str, Any],
    max_tokens: int,
    tools: Optional[list] = None,
    tool_choice: Optional[str] = None,
    json_mode: bool = False,
    on_delta=None,
) -> Dict[str, Any]:
    """Call the chat completions endpoint and return content + tool_calls.

    on_delta 提供时走流式（SSE），正文增量实时回调（前端打字机预览）；
    返回值与非流式完全一致。

    T95 上游容错：429/503 与超时/断连静默退避重试（最多 _RETRY_DELAYS 次），
    流式已吐出增量则不重试；确定性失败（401/400 等）直接抛。"""
    url = f"{model['base_url'].rstrip('/')}/chat/completions"
    # Φ 分桶按会话（2026-10-01）：网关头与计量标签同源——取 api 层置入的按请求
    # Φ 会话 id，非法/缺失回退进程级 id
    session_key = _harness_session_key(_HARNESS_SESSION_KEY.get())
    account = model.get("account")
    headers = {"Content-Type": "application/json"}
    if model["api_key"] and model["provider"] != "opencode":
        headers["Authorization"] = f"Bearer {model['api_key']}"
    headers.update(opencode_gateway_headers(model["base_url"], session_key))
    body = {
        "model": model["model"],
        "messages": messages,
        "stream": on_delta is not None,
        "temperature": 0.2,
        # 498 兜底：上游各通道已按自己的 ceiling 钳过，这里再压一次全局硬顶，
        # 杜绝任何新增/绕过路径把 1e9 之类的离谱值原样发给上游。
        "max_tokens": clamp_max_tokens(max_tokens, 4000, MAX_TOKENS_HARD_CEILING),
    }
    if on_delta is not None:
        # 流式也要计量（2026-09-25）：include_usage 让上游在 [DONE] 前补一帧
        # 带 usage 的 chunk；不认识的兼容端点整请求 400，由 _stream_chat_completions
        # 剥掉重发（只牺牲计量帧）。此前流式 Φ 调用拿不到计量帧，命中率统计缺 Φ 一角。
        body["stream_options"] = {"include_usage": True}
    # T97 推理档位：模型条目带 thinking 档位时注入供应商思考参数（与主聊天
    # 共用 llm_common.thinking_request_params）；档位只经 model dict 传递，
    # 不给本函数加形参——测试桩是固定签名（既有拍板，见 review_graph 调用点）。
    thinking_keys: list = []
    level = str(model.get("thinking") or "")
    if level:
        params = thinking_request_params(
            str(model.get("provider") or ""), level,
            str(model.get("model") or model.get("model_name") or ""),
        )
        if params:
            body.update(params)
            thinking_keys = list(params.keys())
    if tools:
        body["tools"] = tools
        if tool_choice:
            body["tool_choice"] = tool_choice
    elif json_mode:
        body["response_format"] = {"type": "json_object"}
    usage = None
    message: Dict[str, Any] = {}
    call_t0 = time.monotonic()  # 成功/失败记账共用：覆盖重试全程
    # D5-5 / L5-26：网络重试只住 llm_transport 一层（全码表 408/429/5xx/超时/连接失败、
    # 首正文 content 门、Retry-After 优先、400 三级窄白名单阶梯）；本壳只做 Φ 消息/工具适配
    # 与单次 usage 记账，外层不再叠加同一次失败的网络重发。client 与退避参数经显式传入，
    # 保留 `patch.object(llm_runtime, "get_http_client"/"_RETRY_DELAYS")` 测试锚点。
    client = get_http_client()
    try:
        res = await llm_transport.stream_chat_completion(
            url,
            headers=headers,
            body=body,
            stream=on_delta is not None,
            timeout=_HARNESS_TIMEOUT,
            client=client,
            on_delta=on_delta,
            max_retries=len(_RETRY_DELAYS or ()),
            retry_delays=tuple(_RETRY_DELAYS or ()),
            retry_after_cap=_RETRY_AFTER_CAP,
        )
    except HarnessError as exc:
        usage_stats.record_failure(model["provider"], model["model"], "harness",
                                   session_key, str(exc), usage_stats.elapsed_ms(call_t0),
                                   account_id=account)
        raise
    except Exception as exc:
        h_err = _transport_exc_to_harness_error(exc)
        usage_stats.record_failure(model["provider"], model["model"], "harness",
                                   session_key, str(h_err), usage_stats.elapsed_ms(call_t0),
                                   account_id=account)
        raise h_err from exc

    usage = res.get("usage")
    message = res.get("message") or {}
    if not message and not res.get("content") and not res.get("tool_calls"):
        err = HarnessError("模型响应缺少有效内容", code="upstream_empty_content", error_kind="parse")
        usage_stats.record_failure(model["provider"], model["model"], "harness",
                                   session_key, str(err), usage_stats.elapsed_ms(call_t0),
                                   account_id=account)
        raise err
    logger.info(
        "harness model call: %s/%s tools=%s tool_choice=%s json_mode=%s thinking=%s retry=%s degrade=%s",
        model["provider"], model["model"], bool(tools), tool_choice or "-", json_mode,
        level or "-", res.get("retry_count", 0), res.get("degrade_steps", []),
    )
    if usage:
        usage_stats.record_usage(model["provider"], model["model"], "harness",
                                 session_key, usage, duration_ms=usage_stats.elapsed_ms(call_t0),
                                 account_id=account)
    # 推理模型（deepseek-v4-flash / hy3 等）两种形态都要防：
    # ① 正文带 <think>…</think> 思考块（思考里还可能草拟残缺 JSON 干扰解析）；
    # ② 正文为空、全文落在 reasoning_content。
    # 先剥离再返回，避免思考文本污染 JSON 解析与 summary 展示。
    raw_content = str(message.get("content") or "")
    cleaned = strip_reasoning(raw_content)
    fallback_reasoning = False
    reasoning_only = False
    if not cleaned.strip():
        cleaned, fallback_reasoning, reasoning_only = _promote_reasoning(
            cleaned, message.get("reasoning_content")
        )
    if cleaned != raw_content or fallback_reasoning or reasoning_only:
        logger.info(
            "harness think-strip: %d -> %d chars (fallback_reasoning=%s reasoning_only=%s)",
            len(raw_content), len(cleaned), fallback_reasoning, reasoning_only,
        )
    return {
        "content": cleaned,
        "tool_calls": message.get("tool_calls") or [],
        "reasoning_stripped": bool(cleaned != raw_content) and not fallback_reasoning,
        "reasoning_fallback": fallback_reasoning,
        "reasoning_only": reasoning_only,
        # T96 事件日志用：剥思考前的正文原样与思维链原文（journal 落盘时再截长，
        # 业务路径不消费这两个字段；测试桩的固定返回形状不含它们也照常工作）
        "raw_content": raw_content,
        "reasoning_content": str(message.get("reasoning_content") or ""),
    }
