"""方案 B 阶段 0：chat 流式/非流式观测字段（obs）落盘口径与行为零变更回归（2026-12-26）。

打桩口径同 test_generation_tasks.py：出网口打 server.http_client 单点，上游假响应按行吐 SSE；
usage_stats 单测落临时 USAGE_DIR；路由集成断言 record_usage / record_failure 的 obs 入参，
同时验证下发给客户端的 SSE 字节与原上游完全一致（观测不改写、不增删帧）。
"""
import asyncio
import json
import tempfile
from pathlib import Path
from unittest import mock

import httpx
import pytest

from server import generation_tasks, models_routes, usage_stats


@pytest.fixture(autouse=True)
def _clean_registry():
    generation_tasks._tasks.clear()
    generation_tasks._sweeper_task = None
    yield
    generation_tasks._tasks.clear()
    generation_tasks._sweeper_task = None


async def _stop_sweeper():
    task = generation_tasks._sweeper_task
    if task is not None:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        generation_tasks._sweeper_task = None


class _FakeRequest:
    def __init__(self, payload=None):
        self._body = json.dumps(payload or {}).encode("utf-8")
        self.query_params = {}
        self.headers = {}

    async def body(self):
        return self._body


class _FakeSSEUpstream:
    def __init__(self, items):
        # items: str 行 或 (str 行,  yield 前 sleep 秒数) 或 Exception 实例
        self._items = items
        self.status_code = 200
        self.closed = False

    async def aiter_lines(self):
        for item in self._items:
            if isinstance(item, BaseException):
                raise item
            delay = 0.0
            line = item
            if isinstance(item, tuple):
                line, delay = item
            if delay:
                await asyncio.sleep(delay)
            yield line

    async def aclose(self):
        self.closed = True


class _FakeStreamClient:
    def __init__(self, items):
        self._items = items

    def build_request(self, method, url, json=None, headers=None, timeout=None):
        return object()

    async def send(self, request, stream=False):
        return _FakeSSEUpstream(self._items)


def _payload(gen_task_id=None, stream=True):
    body = {
        "messages": [{"role": "user", "content": "你好"}],
        "provider": "deepseek",
        "api_key": "key",
        "model": "obs-test-model",
        "base_url": "https://api.example.com",
        "stream": stream,
    }
    if gen_task_id:
        body["gen_task_id"] = gen_task_id
    return body


def _sse(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False)


async def _drain(resp):
    out = []
    async for chunk in resp.body_iterator:
        out.append(chunk if isinstance(chunk, str) else chunk.decode("utf-8"))
    return "".join(out)


# ===== usage_stats._normalize_obs 与落盘 =====

def test_obs_sanitizer_and_jsonl_entry():
    with tempfile.TemporaryDirectory() as td:
        orig = usage_stats.USAGE_DIR
        usage_stats.USAGE_DIR = Path(td)
        try:
            usage = {"prompt_tokens": 10, "completion_tokens": 5}
            # 不传 obs：旧形状零变化（不加 obs 键）
            plain = usage_stats.record_usage("p", "m", "chat", "s", usage)
            assert "obs" not in plain
            entry = usage_stats.record_usage("p", "m", "chat", "s", usage, obs={
                "ttfc_ms": -5, "reasoning_chars": "12", "content_chars": True,
                "max_frame_gap_ms": "bad", "finish_reason": "x" * 50, "hack": 1,
            })
            assert entry["obs"]["ttfc_ms"] == 0
            assert entry["obs"]["reasoning_chars"] == 12
            assert "content_chars" not in entry["obs"]  # bool 不当 int 收
            assert "max_frame_gap_ms" not in entry["obs"]
            assert entry["obs"]["finish_reason"] == "x" * 32
            assert "hack" not in entry["obs"]
            # summarize 面板聚合不受 obs 影响
            summary = usage_stats.summarize(days=1, records=5)
            assert summary["total"]["requests"] == 2
            fail_entry = usage_stats.record_failure("p", "m", "chat", "s", "断流", obs={
                "ttfc_ms": 123, "reasoning_chars": 40, "content_chars": 0,
                "max_frame_gap_ms": 88, "finish_reason": None,
            })
            assert fail_entry["status"] == "error" and fail_entry["obs"]["ttfc_ms"] == 123
        finally:
            usage_stats.USAGE_DIR = orig


# ===== 流式两条路径集成 =====

def test_legacy_stream_obs_reasoning_then_content_and_passthrough():
    slow_reason = _sse({"choices": [{"delta": {"reasoning_content": "空帧后到正文前的行"}}]})
    lines = [
        "",
        _sse(["not-dict"]),  # 非 dict data（#628 同款）不炸
        _sse({"choices": []}),  # 空 choices 合法帧不炸
        _sse({"choices": [{"delta": {"reasoning_content": "abc"}}]}),
        _sse({"choices": [{"delta": {"reasoning_content": "de", "content": ""}}]}),  # 空 content 不算首正文
        (slow_reason, 0.03),
        _sse({"choices": [{"delta": {"content": "你好"}}]}),
        _sse({"choices": [{"delta": {"content": "<html>"}, "finish_reason": "length"}]}),
        _sse({"choices": [{"delta": {}, "finish_reason": "stop"}]}),  # 末个非空 finish_reason 胜
        "data: " + json.dumps({"choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 9}}),
        "data: [DONE]",
    ]
    plain_lines = [it[0] if isinstance(it, tuple) else it for it in lines]
    # proxy_stream 只对 data: 行原样透传（含 data: [DONE]），非 data 空行跳过
    expected_wire = "".join(l + "\n\n" for l in plain_lines if l.startswith("data: "))

    async def scenario():
        fake = _FakeStreamClient(lines)
        with mock.patch.object(models_routes.http_client, "get_http_client", return_value=fake), \
             mock.patch.object(models_routes.usage_stats, "record_usage") as rec:
            resp = await models_routes.api_models_chat(_FakeRequest(_payload(None)))
            got = await _drain(resp)
            assert got == expected_wire  # 下发字节零改动
            rec.assert_called_once()
            obs = rec.call_args.kwargs["obs"]
            assert obs["reasoning_chars"] == 5 + len("空帧后到正文前的行")
            assert obs["content_chars"] == len("你好<html>")
            assert obs["finish_reason"] == "stop"
            assert isinstance(obs["ttfc_ms"], int) and obs["ttfc_ms"] >= 20  # 思考 20ms 后才见正文
            assert isinstance(obs["max_frame_gap_ms"], int) and obs["max_frame_gap_ms"] >= 15
        await _stop_sweeper()

    asyncio.run(scenario())


def test_task_stream_obs_pure_reasoning_length_zero_content():
    """12-13 失控同款：全 reasoning、正文 0、finish_reason=length，任务照常收尾、缓冲完整。"""
    tid = "66666666-7777-8888-9999-000000000001"
    lines = [
        _sse({"choices": [{"delta": {"reasoning_content": "思考中"}}]}),
        _sse({"choices": [{"delta": {"reasoning_content": "一直转"}}], }),
        _sse({"choices": [{"delta": {}, "finish_reason": "length"}]}),
        "data: " + json.dumps({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 32768}}),
        "data: [DONE]",
    ]

    async def scenario():
        fake = _FakeStreamClient(lines)
        with mock.patch.object(models_routes.http_client, "get_http_client", return_value=fake), \
             mock.patch.object(models_routes.usage_stats, "record_usage") as rec:
            resp = await models_routes.api_models_chat(_FakeRequest(_payload(tid)))
            got = await _drain(resp)
            assert "思考中" in got and "[DONE]" in got
            obs = rec.call_args.kwargs["obs"]
            assert obs["ttfc_ms"] is None and obs["content_chars"] == 0
            assert obs["reasoning_chars"] == len("思考中一直转")
            assert obs["finish_reason"] == "length"
            assert obs["max_frame_gap_ms"] is not None
            # 上游完整读完未被提前取消
            assert fake._items is not None and generation_tasks._tasks["default:" + tid].state == "done"
            assert getattr(generation_tasks._tasks["default:" + tid], "upstream_task") is not None
        await _stop_sweeper()

    asyncio.run(scenario())


def test_stream_error_midway_records_partial_obs_in_failure():
    # 05B 首正文门：已吐正文 delta.content 后断流绝不自动重发（防重复渲染/重复扣费），
    # 保留已收半截、记一次 partial obs 失败账，并下发带 code/retryable/state 的结构化错误帧与 [DONE]。
    lines = [
        _sse({"choices": [{"delta": {"reasoning_content": "前半段思考"}}]}),
        _sse({"choices": [{"delta": {"content": "已吐半截正文"}}]}),
        httpx.ReadError("simulated reset"),
    ]

    async def scenario():
        fake = _FakeStreamClient(lines)
        with mock.patch.object(models_routes.http_client, "get_http_client", return_value=fake), \
             mock.patch.object(models_routes, "_CHAT_RETRY_DELAYS", (0, 0)), \
             mock.patch.object(models_routes.usage_stats, "record_failure") as rf, \
             mock.patch.object(models_routes.usage_stats, "record_usage") as rec:
            resp = await models_routes.api_models_chat(_FakeRequest(_payload(None)))
            got = await _drain(resp)
            assert '"error"' in got and '"code"' in got and "data: [DONE]" in got
            assert got.count("已吐半截正文") == 1  # 半截正文未被清空也未重发重复拼接
            rec.assert_not_called()
            rf.assert_called_once()
            obs = rf.call_args.kwargs["obs"]
            assert obs["reasoning_chars"] == len("前半段思考")
            assert obs["content_chars"] == len("已吐半截正文") and obs["ttfc_ms"] is not None
        await _stop_sweeper()

    asyncio.run(scenario())


def test_nonstream_obs_fields():
    data = {
        "choices": [{"message": {"content": "pong", "reasoning_content": "abc"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 5, "completion_tokens": 3},
    }

    class _NonStreamUpstream:
        status_code = 200

        async def aread(self):
            return json.dumps(data).encode("utf-8")

        async def aclose(self):
            pass

    class _Client:
        def build_request(self, *a, **k):
            return object()

        async def send(self, *a, **k):
            return _NonStreamUpstream()

    with mock.patch.object(models_routes.http_client, "get_http_client", return_value=_Client()), \
         mock.patch.object(models_routes.usage_stats, "record_usage") as rec:
        resp = asyncio.run(models_routes.api_models_chat(_FakeRequest(_payload(None, stream=False))))
        assert resp.status_code == 200
        assert rec.call_args.kwargs["obs"] == {
            "ttfc_ms": None, "reasoning_chars": 3, "content_chars": 4,
            "finish_reason": "stop", "max_frame_gap_ms": None,
        }
