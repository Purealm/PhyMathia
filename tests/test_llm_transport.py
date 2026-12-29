"""步骤 05B `llm_transport` 与统一错误信封回归（D5-5 / A-10 / L5-26~32）。

打桩属主：
- 传输策略与重试循环：直接测 `llm_transport` 公开 6 函数，网络经显式 `client` 注入或
  `http_client.get_http_client` 模块属性补丁；
- `/api/models/chat` HTTP 状态与信封：最小 FastAPI app 只挂 models_routes.router 与
  TransportHTTPError handler，上游假 client 走 `build_request`+`send`。
"""

from __future__ import annotations

import asyncio
import json
from unittest import mock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server import http_client, llm_transport, models_routes, usage_stats
from harness import api as harness_api
from harness.llm_runtime import HarnessError


def _run(coro):
    return asyncio.run(coro)


# ===== 1. 6 个公开策略函数纯函数契约 =====

def test_classify_transport_error_matrix():
    for st in (408, 429, 500, 502, 503, 504):
        info = llm_transport.classify_transport_error(st, "upstream body")
        assert info["retryable"] is True, st
        assert info["kind"] in ("timeout", "rate_limit", "server_error")
        assert llm_transport.should_retry_same_model(st) is True
        assert llm_transport.should_retry_same_model(st, content_emitted=True) is False

    for st in (400, 401, 403):
        info = llm_transport.classify_transport_error(st, "nope")
        assert info["retryable"] is False
        assert llm_transport.should_retry_same_model(st) is False
        assert llm_transport.should_switch_fallback(st) is False

    assert llm_transport.classify_transport_error(429)["httpStatus"] == 429
    assert llm_transport.classify_transport_error(401)["code"] == "upstream_auth"
    assert llm_transport.classify_transport_error(401)["httpStatus"] == 502  # 上游 401 → 本地 502
    timeout_info = llm_transport.classify_transport_error(httpx.ReadTimeout("slow"))
    assert timeout_info["code"] == "upstream_timeout" and timeout_info["httpStatus"] == 504
    conn_info = llm_transport.classify_transport_error(httpx.ConnectError("refused"))
    assert conn_info["kind"] == "connect" and conn_info["httpStatus"] == 502


def test_should_switch_fallback_strict_d5_5():
    # 401/403/400 绝不换备用；开启开关且未吐首正文时超时/连接/408/429/5xx 可换
    assert llm_transport.should_switch_fallback(401) is False
    assert llm_transport.should_switch_fallback(403) is False
    assert llm_transport.should_switch_fallback(400) is False
    assert llm_transport.should_switch_fallback(503) is True
    assert llm_transport.should_switch_fallback(503, content_emitted=True) is False
    assert llm_transport.should_switch_fallback(503, fallback_enabled=False) is False
    assert llm_transport.should_switch_fallback(httpx.ConnectError("down")) is True
    # 无码普通异常/未知错误不盲目切（L5-27）
    assert llm_transport.should_switch_fallback(RuntimeError("weird")) is False


def test_next_param_degrade_three_steps_order_and_once():
    body = {
        "model": "m",
        "messages": [{"role": "user", "content": "hi"}],
        "stream": True,
        "stream_options": {"include_usage": True},
        "reasoning_effort": "max",
        "thinking": {"type": "enabled"},
    }
    applied = set()
    s1 = llm_transport.next_param_degrade(body, applied)
    assert s1 == "strip_stream_options"
    assert "stream_options" not in body
    assert body["reasoning_effort"] == "max" and "thinking" in body

    s2 = llm_transport.next_param_degrade(body, applied)
    assert s2 == "effort_max_to_high"
    assert body["reasoning_effort"] == "high" and "thinking" in body

    s3 = llm_transport.next_param_degrade(body, applied)
    assert s3 == "strip_thinking"
    assert "reasoning_effort" not in body and "thinking" not in body
    assert llm_transport.next_param_degrade(body, applied) is None
    assert body["messages"] == [{"role": "user", "content": "hi"}]


def test_compute_backoff_delay_priority_and_cap():
    assert llm_transport.compute_backoff_delay(0, 17, cap=0.5) == 0.5
    assert llm_transport.compute_backoff_delay(0, None, base_delays=(1, 3), cap=30) == 1
    assert llm_transport.compute_backoff_delay(1, None, base_delays=(1, 3), cap=30) == 3
    assert llm_transport.compute_backoff_delay(5, None, base_delays=(1, 3), cap=30) == 3
    assert llm_transport.compute_backoff_delay(0, -5, base_delays=(2,)) == 2


# ===== 2. stream_chat_completion 网络执行层行为 =====

class _FakeResp:
    def __init__(self, status=200, payload=None, lines=None, headers=None, exc_after=None):
        self.status_code = status
        self._payload = payload
        self._lines = list(lines or [])
        self.headers = dict(headers or {})
        self.text = json.dumps(payload) if payload is not None else ""
        self._exc_after = exc_after
        self.closed = False

    async def aread(self):
        return self.text.encode("utf-8")

    def json(self):
        if self._payload is None:
            raise json.JSONDecodeError("no json", "", 0)
        return self._payload

    async def aclose(self):
        self.closed = True

    async def aiter_lines(self):
        for line in self._lines:
            yield line
        if self._exc_after is not None:
            raise self._exc_after


class _StreamCM:
    def __init__(self, resp):
        self._resp = resp

    async def __aenter__(self):
        return self._resp

    async def __aexit__(self, *args):
        await self._resp.aclose()
        return False


class _FakeClient:
    """同时提供 stream 上下文管理器与 post（按序列消费响应或异常）。"""

    def __init__(self, seq):
        self.seq = list(seq)
        self.bodies = []

    def _next(self, body):
        self.bodies.append(json.loads(json.dumps(body)))
        item = self.seq.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item

    def stream(self, method, url, json=None, headers=None, timeout=None):
        item = self._next(json)
        if isinstance(item, _FakeResp) and item.status_code == 200:
            item.headers.setdefault("content-type", "text/event-stream")
        return _StreamCM(item)

    async def post(self, url, json=None, headers=None, timeout=None):
        return self._next(json)


def test_stream_chat_completion_uses_pool_module_attr_and_retries_429_with_retry_after():
    client = _FakeClient([
        _FakeResp(429, payload={"error": "rate"}, headers={"Retry-After": "17"}),
        _FakeResp(200, payload={"choices": [{"message": {"content": "pong"}}], "usage": {"prompt_tokens": 1}}),
    ])
    slept = []

    async def fake_sleep(sec):
        slept.append(sec)

    with mock.patch.object(http_client, "get_http_client", return_value=client), \
         mock.patch.object(llm_transport.asyncio, "sleep", fake_sleep):
        res = _run(llm_transport.stream_chat_completion(
            "https://up.example/v1/chat/completions",
            headers={"Content-Type": "application/json"},
            body={"model": "m", "messages": [{"role": "user", "content": "hi"}]},
            stream=False,
            retry_after_cap=0.5,
        ))
    assert res["content"] == "pong"
    assert res["retry_count"] == 1
    assert slept == [0.5]  # Retry-After=17 被 0.5 上限截断
    assert len(client.bodies) == 2


def test_stream_chat_completion_400_ladder_three_steps_then_success():
    sse = [
        'data: {"choices":[{"delta":{"content":"好"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":10}}',
        'data: [DONE]',
    ]
    client = _FakeClient([
        _FakeResp(400, payload={"error": "unknown stream_options"}),
        _FakeResp(400, payload={"error": "unsupported max effort"}),
        _FakeResp(400, payload={"error": "unknown reasoning"}),
        _FakeResp(200, lines=sse),
    ])
    body = {
        "model": "m", "messages": [], "stream": True,
        "stream_options": {"include_usage": True}, "reasoning_effort": "max",
    }
    res = _run(llm_transport.stream_chat_completion(
        "https://up/chat/completions", headers={}, body=body, stream=True, client=client,
    ))
    assert res["content"] == "好" and res["usage"]["prompt_tokens"] == 10
    assert len(client.bodies) == 4
    assert "stream_options" in client.bodies[0]
    assert "stream_options" not in client.bodies[1] and client.bodies[1]["reasoning_effort"] == "max"
    assert client.bodies[2]["reasoning_effort"] == "high"
    assert "reasoning_effort" not in client.bodies[3] and "stream_options" not in client.bodies[3]


def test_reasoning_only_not_content_gate_and_reset_control_line():
    # 第 1 次只吐了 reasoning_content（不算正文）就断流 → 可重试，并发 reset 行清临时思考预览
    reasoning_line = 'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}'
    client = _FakeClient([
        _FakeResp(200, lines=[reasoning_line], exc_after=httpx.ReadError("drop")),
        _FakeResp(200, lines=['data: {"choices":[{"delta":{"content":"正文"}}]}', 'data: [DONE]']),
    ])
    deltas, lines = [], []
    res = _run(llm_transport.stream_chat_completion(
        "https://up/chat/completions", headers={}, body={"model": "m", "messages": []},
        stream=True, client=client, on_delta=deltas.append, on_line=lines.append,
        max_retries=1, retry_delays=(0, 0),
    ))
    assert res["content"] == "正文"
    assert deltas == ["正文"]  # 重试前没吐正文，delta 无重字
    assert any("phy_reset" in l for l in lines)


def test_first_content_emitted_never_retries_and_carries_partial():
    client = _FakeClient([
        _FakeResp(200, lines=['data: {"choices":[{"delta":{"content":"半截"}}]}'],
                  exc_after=httpx.ReadError("mid drop")),
        _FakeResp(200, lines=['data: {"choices":[{"delta":{"content":"重跑"}}]}']),
    ])
    deltas = []
    with pytest.raises(llm_transport.LLMTransportError) as ei:
        _run(llm_transport.stream_chat_completion(
            "https://up/chat/completions", headers={}, body={"model": "m"},
            stream=True, client=client, on_delta=deltas.append, max_retries=2, retry_delays=(0, 0),
        ))
    assert ei.value.partial_content == "半截"
    assert deltas == ["半截"]
    assert len(client.bodies) == 1  # 已吐正文绝不重发


def test_cancelled_error_immediately_propagates_without_retry():
    client = _FakeClient([asyncio.CancelledError(), _FakeResp(200, payload={"choices": [{"message": {"content": "x"}}]})])
    with pytest.raises(asyncio.CancelledError):
        _run(llm_transport.stream_chat_completion(
            "https://up/chat/completions", headers={}, body={"model": "m"},
            stream=False, client=client, max_retries=3, retry_delays=(0, 0, 0),
        ))
    assert len(client.bodies) == 1


# ===== 3. /api/models/chat 开流前 HTTP 状态与错误信封集成 =====

def _make_chat_app():
    app = FastAPI()

    @app.exception_handler(llm_transport.TransportHTTPError)
    async def _h(request, exc):
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=exc.status_code, content=exc.envelope(), headers=exc.response_headers())

    app.include_router(models_routes.router)
    return app


class _SendClient:
    """只实现 models_routes 代理用到的 build_request + send。"""

    def __init__(self, items):
        self.items = list(items)
        self.requests = []

    def build_request(self, method, url, json=None, headers=None, timeout=None):
        return {"url": url, "json": json, "headers": headers}

    async def send(self, req, stream=True):
        self.requests.append(req)
        item = self.items.pop(0) if len(self.items) > 1 else self.items[0]
        if isinstance(item, BaseException):
            raise item
        return item


class _JsonUpstream:
    def __init__(self, status, data=None, headers=None):
        self.status_code = status
        self._data = data or {}
        self.headers = headers or {}
        self.text = json.dumps(self._data, ensure_ascii=False)

    async def aread(self):
        return self.text.encode("utf-8")

    async def aclose(self):
        pass


def _chat_post(client, payload=None, extra_patch=True):
    app = _make_chat_app()
    body = {
        "messages": [{"role": "user", "content": "hi"}],
        "provider": "deepseek", "model": "m", "base_url": "https://api.deepseek.com",
        "api_key": "sk-test", "stream": False,
    }
    if payload:
        body.update(payload)
    with mock.patch.object(http_client, "get_http_client", return_value=client), \
         mock.patch.object(models_routes, "_CHAT_RETRY_DELAYS", (0, 0)), \
         mock.patch.object(usage_stats, "record_failure"), \
         mock.patch.object(usage_stats, "record_usage"):
        return TestClient(app).post("/api/models/chat", json=body)


def test_models_chat_upstream_401_maps_502_upstream_auth_without_retry():
    up = _JsonUpstream(401, {"error": "bad key"})
    c = _SendClient([up, _JsonUpstream(200, {"choices": [{"message": {"content": "never"}}]})])
    r = _chat_post(c)
    assert r.status_code == 502
    j = r.json()
    assert j["code"] == "upstream_auth" and j["upstreamStatus"] == 401 and j["retryable"] is False
    assert isinstance(j["detail"], str) and "密钥" in j["detail"]
    assert len(c.requests) == 1  # 401 绝不重试


def test_models_chat_upstream_429_passthrough_http_429_with_retry_after():
    up = _JsonUpstream(429, {"error": "rate"}, headers={"Retry-After": "9"})
    c = _SendClient([up])
    r = _chat_post(c)
    assert r.status_code == 429  # 上游 429 直接透传 HTTP 429
    j = r.json()
    assert j["code"] == "upstream_rate_limit" and j["retryable"] is True and j["upstreamStatus"] == 429
    assert r.headers.get("Retry-After") == "9"
    assert len(c.requests) == 3  # 1 首发 + 2 退避重试（首正文前）


def test_models_chat_upstream_timeout_maps_504_and_connect_maps_502():
    c_timeout = _SendClient([httpx.ReadTimeout("upstream slow")])
    r = _chat_post(c_timeout)
    assert r.status_code == 504 and r.json()["code"] == "upstream_timeout" and r.json()["retryable"] is True

    c_conn = _SendClient([httpx.ConnectError("refused")])
    r2 = _chat_post(c_conn)
    assert r2.status_code == 502 and r2.json()["code"] == "upstream_connect"


def test_models_chat_nonstream_phy_meta_and_model_config_id_backfill():
    c = _SendClient([_JsonUpstream(200, {"choices": [{"message": {"content": "pong"}, "finish_reason": "stop"}]})])
    entry = {"id": "cfg_openai_1", "provider": "openai", "model": "gpt-4o-mini", "baseUrl": "https://api.openai.com/v1"}
    with mock.patch.object(models_routes.model_auth, "read_models_entries", return_value=[entry]), \
         mock.patch.object(models_routes.model_auth, "resolve_request_api_key",
                           return_value=("sk-openai", "https://api.openai.com/v1", False, True)) as res_key:
        r = _chat_post(c, {"model_config_id": "cfg_openai_1", "model": "", "provider": "", "model_role": "quiz"})
    assert r.status_code == 200
    j = r.json()
    assert j["phy_meta"]["used_model_role"] == "quiz"
    assert j["phy_meta"]["model_config_id"] == "cfg_openai_1"
    assert j["phy_meta"]["fallback_used"] is False
    # 上游收到的模型名已由服务端 models.json 条目回填
    assert c.requests[0]["json"]["model"] == "gpt-4o-mini"
    assert res_key.call_args.kwargs["provider"] == "openai"
    assert res_key.call_args.kwargs["model_name"] == "gpt-4o-mini"


def test_harness_api_error_body_and_sse_result_carry_code_retryable_kind():
    err = HarnessError("上游返回 401: invalid key", status_code=401, code="upstream_auth", retryable=False, error_kind="auth")
    base_payload = {"snapshot": {"version": 1, "nodes": [{"id": "A", "kind": "human_note", "label": "a"}], "edges": []}, "instruction": "改一下"}
    with mock.patch.object(harness_api, "review_graph", side_effect=err), \
         mock.patch.object(harness_api, "_log_review_event"), mock.patch.object(harness_api, "_log_usage"):
        app = FastAPI()
        app.include_router(harness_api.router)
        c = TestClient(app)
        r = c.post("/graph/review", json=base_payload)
        assert r.status_code == 502
        body = r.json()
        assert body["status"] == "error" and "上游返回 401" in body["errors"][0]["reason"]
        assert body["code"] == "upstream_auth" and body["retryable"] is False and body["error_kind"] == "auth"

        r2 = c.post("/graph/review", json={**base_payload, "stream": True})
        assert r2.status_code == 200
        lines = [l for l in r2.text.splitlines() if l.startswith("data: ")]
        result_obj = json.loads(lines[-1][6:])["data"]
        assert result_obj["status"] == "error" and result_obj["code"] == "upstream_auth" and result_obj["retryable"] is False


def test_post_chat_completion_retries_transient_and_reraises_connect_error():
    # ConnectError 重试用尽仍原样抛 httpx.ConnectError（T222 契约）
    from server.http_client import post_chat_completion

    class _C:
        def __init__(self):
            self.n = 0

        async def post(self, url, **kw):
            self.n += 1
            raise httpx.ConnectError("down")

    c = _C()
    with mock.patch.object(http_client.usage_stats, "record_failure") as rf, \
         mock.patch.object(llm_transport.asyncio, "sleep", side_effect=lambda s: asyncio.sleep(0)):
        with pytest.raises(httpx.ConnectError):
            _run(post_chat_completion(
                c, provider="deepseek", model="m", base_url="https://api.deepseek.com",
                api_key="sk-x", messages=[{"role": "user", "content": "hi"}],
                temperature=0.2, usage_kind="extract", gateway_bucket="b", retry_delays=(0, 0),
            ))
    assert rf.call_count == 1
    assert c.n == 3  # 首发 + 2 次瞬时重试


def test_passthrough_stream_cancel_closes_upstream_tcp_immediately():
    """12-27 取消即停红线回归：proxy_stream 被消费端取消时，底层 TCP 必须立刻给上游发 EOF。

    防复发：旧包装在取消现场发生 httpx 内部 `aiter_bytes` 关闭与外层 `closer()` 并发重入，
    连接被误放回池 IDLE 而上游继续慢滴烧 token。此处起真 socket 慢流验证 EOF < 1s。
    """
    async def scenario():
        import anyio

        eof_event = asyncio.Event()

        async def handle(reader, writer):
            head = await reader.readuntil(b"\r\n\r\n")
            cl = int(next((l.split(":")[1] for l in head.decode().split("\r\n")
                           if l.lower().startswith("content-length:")), 0))
            if cl:
                await reader.readexactly(cl)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
            writer.write(b'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
            await writer.drain()
            try:
                r = await asyncio.wait_for(reader.read(1), timeout=3.0)
                if r == b"":
                    eof_event.set()
            except asyncio.TimeoutError:
                pass
            finally:
                writer.close()

        server = await asyncio.start_server(handle, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        real_client = httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0), trust_env=False)
        payload = {
            "messages": [{"role": "user", "content": "hi"}], "provider": "deepseek",
            "model": "m", "base_url": f"http://127.0.0.1:{port}", "api_key": "k", "stream": True,
        }

        class _Req:
            headers = {}
            query_params = {}

            async def body(self):
                return json.dumps(payload).encode("utf-8")

        try:
            with mock.patch.object(http_client, "get_http_client", return_value=real_client), \
                 mock.patch.object(usage_stats, "record_usage"), \
                 mock.patch.object(usage_stats, "record_failure"):
                sr = await models_routes.api_models_chat(_Req())
                it = sr.body_iterator
                first = await it.__anext__()
                assert "hello" in (first if isinstance(first, str) else first.decode("utf-8"))

                async def _consume():
                    try:
                        async for _ in it:
                            pass
                    except BaseException:
                        pass

                async with anyio.create_task_group() as tg:
                    tg.start_soon(_consume)
                    await anyio.sleep(0.1)
                    tg.cancel_scope.cancel()
                await asyncio.wait_for(eof_event.wait(), timeout=1.0)
        finally:
            server.close()
            await real_client.aclose()

    asyncio.run(scenario())
