"""步骤 08-B：用量分账（T180 / L5-33）回归。

覆盖：entry accountId 写入（漏传 null 绝不 default）、summarize 双过滤与 scope/unscopedRequests、
/api/usage/stats 路由 usage_scope、chat/fix-formula/skill_refs/probe/rolling 记账点账号透传、
200 语义失败单条 failure 不双记、_pick_skill_refs/probe 补账、Φ model dict 账号透传与会话键。
"""
import asyncio
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from unittest import mock

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
for _p in (str(ROOT), str(ROOT / "src")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from server import accounts, config as config_mod, http_client, knowledge, llm_transport, models_routes, usage_stats
from harness import llm_runtime

from test_routes import RouteTestBase  # noqa: E402


# ====== 纯函数与 summarize 单测（pytest fixture 隔离 USAGE_DIR） ======

def _seed_entry(account_id, session_id="", prompt=10, model="m1", kind="chat", wf=None, status="ok"):
    entry = {
        "ts": datetime.now().isoformat(timespec="seconds"),
        "kind": kind,
        "provider": "deepseek",
        "model": model,
        "sessionId": session_id,
        "status": status,
        "durationMs": 50,
        "prompt_tokens": prompt,
        "completion_tokens": 5,
        "cache_hit_tokens": None,
    }
    if account_id != "__missing__":
        entry["accountId"] = account_id
    if wf:
        entry["wf"] = wf
    return entry


def _write_day(entries):
    usage_stats.USAGE_DIR.mkdir(parents=True, exist_ok=True)
    path = usage_stats.USAGE_DIR / f"{datetime.now():%Y-%m-%d}.jsonl"
    with path.open("a", encoding="utf-8") as f:
        for e in entries:
            f.write(json.dumps(e, ensure_ascii=False) + "\n")
    return path


class TestAccountIdRecordAndSummarize:
    def test_record_writes_account_id_and_defaults_to_none(self):
        u = {"prompt_tokens": 10, "completion_tokens": 2}
        e1 = usage_stats.record_usage("deepseek", "m", "chat", "s1", u, account_id="alice")
        assert e1["accountId"] == "alice"
        e2 = usage_stats.record_usage("deepseek", "m", "chat", "s1", u)
        assert e2["accountId"] is None  # 绝不默认 default
        e3 = usage_stats.record_failure("deepseek", "m", "chat", "s1", "boom", account_id="bob_1")
        assert e3["accountId"] == "bob_1"
        e4 = usage_stats.record_failure("deepseek", "m", "chat", "s1", "boom")
        assert e4["accountId"] is None
        for bad in ("", "default account", "_reserved", "a" * 65, " alice", 123, None):
            row = usage_stats.record_usage("deepseek", "m", "chat", "s1", u, account_id=bad)
            assert row["accountId"] is None, bad

    def test_summarize_scope_filter_session_intersection_and_unscoped(self):
        # 两条 legacy null（其中一条同 session）、alice 两条、bob 一条、primary 脏记录一条
        legacy_a = _seed_entry("__missing__", session_id="phymathia_s1", prompt=100)
        legacy_b = _seed_entry(None, session_id="other", prompt=50)
        alice_a = _seed_entry("alice", session_id="phymathia_s1", prompt=10,
                              wf={"run": "wf-1", "node": "n1"})
        alice_b = _seed_entry("alice", session_id="phymathia_s2", prompt=20)
        bob_a = _seed_entry("bob", session_id="phymathia_s1", prompt=30, status="error")
        dirty = _seed_entry(None, session_id="phymathia_s1", prompt=1, model="primary")
        path = _write_day([legacy_a, legacy_b, alice_a, alice_b, bob_a, dirty])
        before_text = path.read_text(encoding="utf-8")

        all_res = usage_stats.summarize(days=7, records=20, session="phymathia_s1")
        assert all_res["total"]["requests"] == 5
        assert all_res["scope"] == {"mode": "all", "accountId": None, "unscopedRequests": 2}
        # session 匹配 phymathia_s1 的有 legacy_a、alice_a、bob_a（dirty 跳过）= 3
        assert all_res["currentSession"]["requests"] == 3
        assert all(r["accountId"] in (None, "alice", "bob") for r in all_res["records"])
        assert sum(1 for r in all_res["records"] if r["accountId"] is None) == 2

        cur = usage_stats.summarize(days=7, records=20, session="phymathia_s1",
                                    account_id="alice", usage_scope="current")
        assert cur["scope"] == {"mode": "current", "accountId": "alice", "unscopedRequests": 2}
        assert cur["total"]["requests"] == 2  # alice_a + alice_b
        assert cur["total"]["promptTokens"] == 30
        assert cur["currentSession"]["requests"] == 1  # 只 alice_a 同时满足 session+account
        assert all(r["accountId"] == "alice" for r in cur["records"])
        assert set(cur["wfRuns"].keys()) == {"wf-1"}
        assert cur["models"] == {"m1": cur["models"]["m1"]}

        # all 模式也回显归一后的 accountId；非法 scope 归 all
        all_bob = usage_stats.summarize(account_id="bob", usage_scope="BOGUS")
        assert all_bob["scope"]["mode"] == "all" and all_bob["scope"]["accountId"] == "bob"
        assert usage_stats.summarize(usage_scope=" current ", account_id="bob")["scope"]["mode"] == "current"
        # current 无有效 account_id 时不把 null 旧行当当前账号
        cur_null = usage_stats.summarize(account_id=None, usage_scope="current")
        assert cur_null["total"]["requests"] == 0

        # 历史旧行不改写
        assert path.read_text(encoding="utf-8") == before_text
        for line in before_text.splitlines():
            if '"__missing__"' not in line:
                pass

    def test_primary_dirty_and_window_excluded_from_unscoped(self):
        old = _seed_entry(None, prompt=10)
        old_day = (datetime.now() - __import__("datetime").timedelta(days=10)).strftime("%Y-%m-%d")
        usage_stats.USAGE_DIR.mkdir(parents=True, exist_ok=True)
        (usage_stats.USAGE_DIR / f"{old_day}.jsonl").write_text(json.dumps(old) + "\n", encoding="utf-8")
        _write_day([_seed_entry(None, model="primary")])
        res = usage_stats.summarize(days=7)
        assert res["scope"]["unscopedRequests"] == 0


# ====== 路由与调用点账号透传 ======

class TestUsageStatsRouteScope(RouteTestBase):
    def test_usage_scope_route_and_strict_account(self):
        accounts.register_account("acct_a", "A")
        accounts.register_account("acct_b", "B")
        usage_stats.USAGE_DIR.mkdir(parents=True, exist_ok=True)
        _write_day([
            _seed_entry("acct_a", prompt=11, session_id="phymathia_a"),
            _seed_entry("acct_b", prompt=22, session_id="phymathia_a"),
            _seed_entry(None, prompt=33, session_id="phymathia_a"),
        ])
        r_all = self.client.get("/api/usage/stats", params={"days": 7})
        assert r_all.status_code == 200
        body_all = r_all.json()
        assert body_all["scope"]["mode"] == "all"
        assert body_all["total"]["requests"] == 3

        r_cur = self.client.get("/api/usage/stats", params={
            "days": 7, "usage_scope": "current", "session": "phymathia_a", "records": 10,
        }, headers={"X-Phymathia-Account-Id": "acct_b"})
        assert r_cur.status_code == 200
        body_cur = r_cur.json()
        assert body_cur["scope"] == {"mode": "current", "accountId": "acct_b", "unscopedRequests": 1}
        assert body_cur["total"]["requests"] == 1
        assert body_cur["total"]["promptTokens"] == 22
        assert body_cur["currentSession"]["requests"] == 1
        assert body_cur["records"][0]["accountId"] == "acct_b"

        # account_id 查询参数是请求身份而非筛选参数：带 account_id=acct_a + usage_scope=all 仍返回全量
        r_id_all = self.client.get("/api/usage/stats", params={
            "days": 7, "usage_scope": "all", "account_id": "acct_a",
        })
        assert r_id_all.status_code == 200 and r_id_all.json()["total"]["requests"] == 3
        # 显式非法 account_id 走 A 的 400 严格校验
        bad = self.client.get("/api/usage/stats", params={"account_id": "bad id"})
        assert bad.status_code == 400


class TestCallSitesAccountAndSemantics:
    def test_chat_usage_session_id_not_session_bucket_and_account(self):
        class FakeResp:
            status_code = 200
            headers = {}

            def json(self):
                return {"choices": [{"message": {"content": "ok"}}],
                        "usage": {"prompt_tokens": 9, "completion_tokens": 3}}

            def raise_for_status(self):
                return None

        class FakeClient:
            def __init__(self):
                self.headers_seen = None

            async def post(self, url, json=None, headers=None, **kw):
                self.headers_seen = headers or {}
                return FakeResp()

            async def aclose(self):
                pass

        fake_client = FakeClient()
        body = json.dumps({
            "provider": "deepseek", "model": "m1", "api_key": "k", "base_url": "https://api.deepseek.com",
            "stream": False, "messages": [{"role": "user", "content": "hi"}],
            "session_bucket": "phymathia-workflow", "account_id": "default",
        }).encode()

        class Req:
            query_params = {"account_id": "default"}
            headers = {}

            async def body(self):
                return body

        captured = {}
        real_record_usage = usage_stats.record_usage

        def spy_record_usage(*args, **kwargs):
            entry = real_record_usage(*args, **kwargs)
            captured["entry"] = entry
            captured["kwargs"] = kwargs
            return entry

        with mock.patch.object(models_routes.http_client, "get_http_client", return_value=fake_client), \
             mock.patch.object(models_routes.usage_stats, "record_usage", side_effect=spy_record_usage):
            resp = asyncio.run(models_routes.api_models_chat(Req()))
        assert resp.status_code == 200
        entry = captured["entry"]
        assert entry["sessionId"] == ""  # 不把 session_bucket 写进计量 sessionId
        assert entry["accountId"] == "default"
        # 非 opencode 网关地址不注入 x-opencode-session；分桶键只在 session_bucket 头逻辑内用

    def test_fix_formula_semantic_failure_single_failure_record(self):
        for include_usage in (True, False):
            payload = {"choices": [{"message": {"content": "   "}}]}
            if include_usage:
                payload["usage"] = {"prompt_tokens": 12, "completion_tokens": 1}

            class R:
                status_code = 200

                def raise_for_status(self):
                    return None

                def json(self):
                    return payload

            class C:
                async def post(self, *a, **kw):
                    return R()

            req = models_routes.Request  # only for typing; build minimal fake below

            class Req:
                query_params = {}

                async def body(self):
                    return json.dumps({
                        "latex": "x^2", "provider": "deepseek", "api_key": "k",
                        "model": "m", "base_url": "https://api.deepseek.com",
                        "account_id": "default",
                    }).encode()

            with mock.patch.object(models_routes.http_client, "get_http_client", return_value=C()), \
                 mock.patch.object(models_routes.usage_stats, "record_usage") as ru, \
                 mock.patch.object(models_routes.usage_stats, "record_failure") as rf:
                from fastapi import HTTPException
                with pytest.raises(HTTPException) as ei:
                    asyncio.run(models_routes.api_fix_formula(Req()))
            assert ei.value.status_code == 502
            ru.assert_not_called()
            assert rf.call_count == 1
            assert rf.call_args.kwargs["account_id"] == "default"

    def test_skill_refs_records_usage_and_failure(self):
        def run_with(resp=None, exc=None):
            class C:
                async def post(self, *a, **kw):
                    if exc:
                        raise exc
                    return resp

            with mock.patch.object(models_routes.http_client, "get_http_client", return_value=C()), \
                 mock.patch.object(models_routes.usage_stats, "record_usage") as ru, \
                 mock.patch.object(models_routes.usage_stats, "record_failure") as rf:
                out = asyncio.run(models_routes._pick_skill_refs(
                    "anatomy", "q", "http://x", {}, "m1", "alice",
                    provider="deepseek", session_id="s_real"))
            return out, ru, rf

        class Resp200:
            status_code = 200
            text = "ok"

            def json(self):
                return {"choices": [{"message": {"content": '{"read":[]}'}}],
                        "usage": {"prompt_tokens": 5, "completion_tokens": 1}}

        out, ru, rf = run_with(resp=Resp200())
        assert out == ""
        ru.assert_called_once()
        assert ru.call_args.args[2] == "skill_refs" and ru.call_args.args[3] == "s_real"
        assert ru.call_args.kwargs["account_id"] == "alice"
        rf.assert_not_called()

        class Resp500:
            status_code = 500
            text = "bad gateway"

            def json(self):
                return {}

        out, ru, rf = run_with(resp=Resp500())
        assert out == "" and rf.call_count == 1 and not ru.called
        assert rf.call_args.kwargs["account_id"] == "alice"

        class RespBadShape:
            status_code = 200
            text = "{}"

            def json(self):
                return {"choices": []}

        out, ru, rf = run_with(resp=RespBadShape())
        assert out == "" and rf.call_count == 1 and not ru.called

        out, ru, rf = run_with(exc=httpx.ConnectError("down"))
        assert out == "" and rf.call_count == 1 and not ru.called

    def test_probe_records_success_and_failures(self):
        def run_probe(payload=None, status=200, exc=None):
            class R:
                status_code = status
                text = json.dumps(payload or {})

                def json(self):
                    if payload is None:
                        raise ValueError("not json")
                    return payload

            class C:
                async def post(self, *a, **kw):
                    if exc:
                        raise exc
                    return R()

            class Req:
                query_params = {}

                async def body(self):
                    return json.dumps({"provider": "deepseek", "model": "m-probe",
                                       "api_key": "k", "base_url": "https://api.deepseek.com",
                                       "account_id": "default"}).encode()

            with mock.patch.object(models_routes.http_client, "get_http_client", return_value=C()), \
                 mock.patch.object(models_routes.usage_stats, "record_usage") as ru, \
                 mock.patch.object(models_routes.usage_stats, "record_failure") as rf:
                res = asyncio.run(models_routes.api_models_probe(Req()))
            return res, ru, rf

        res, ru, rf = run_probe({"choices": [{"message": {"content": "pong"}}],
                                 "usage": {"prompt_tokens": 2, "completion_tokens": 1}})
        assert res["ok"] is True
        assert ru.call_count == 1 and not rf.called
        assert ru.call_args.args[2] == "probe"
        assert ru.call_args.kwargs["account_id"] == "default"

        res, ru, rf = run_probe({"choices": [{"message": {"content": ""}}]})
        assert res["ok"] is False and rf.call_count == 1 and not ru.called

        res, ru, rf = run_probe(status=503, payload={})
        assert res["ok"] is False and rf.call_count == 1 and not ru.called

        res, ru, rf = run_probe(payload=None)
        assert res["ok"] is False and rf.call_count == 1 and not ru.called

        res, ru, rf = run_probe(exc=httpx.ConnectError("refused"))
        assert res["ok"] is False and rf.call_count == 1 and not ru.called

    def test_post_chat_completion_semantic_failure_both_usage_cases(self):
        for usage in ({"prompt_tokens": 4, "completion_tokens": 1}, None):
            payload = {"choices": [{"message": {"content": "not json at all"}}]}
            if usage:
                payload["usage"] = usage

            class R:
                def raise_for_status(self):
                    return None

                def json(self):
                    return payload

            class C:
                async def post(self, *a, **kw):
                    return R()

            with mock.patch.object(http_client.usage_stats, "record_usage") as ru, \
                 mock.patch.object(http_client.usage_stats, "record_failure") as rf:
                out = asyncio.run(http_client.post_chat_completion(
                    C(), provider="deepseek", model="m", base_url="https://api.deepseek.com",
                    api_key="k", messages=[{"role": "user", "content": "hi"}], temperature=0.1,
                    usage_kind="extract", gateway_bucket="b", retry_delays=(0, 0),
                    account_id="carol", semantic_validator=knowledge._reply_has_json_object))
            assert out == payload
            ru.assert_not_called()
            assert rf.call_count == 1
            assert rf.call_args.kwargs["account_id"] == "carol"

    def test_knowledge_extract_and_describe_pass_account_id(self):
        seen = []

        async def fake_post(client, **kwargs):
            seen.append(kwargs)
            return {"choices": [{"message": {"content": '{"items": [], "descriptions": {}}'}}],
                    "usage": {"prompt_tokens": 3, "completion_tokens": 2}}

        with mock.patch.object(knowledge, "post_chat_completion", new=fake_post):
            asyncio.run(knowledge._ai_extract_knowledge(
                [{"role": "user", "content": "hi"}], "deepseek", "k", "m",
                "https://api.deepseek.com", account="dave"))
            asyncio.run(knowledge._describe_formulas(
                "sum", [], [{"title": "简谐运动"}], "deepseek", "k", "m",
                "https://api.deepseek.com", account="dave"))
        assert len(seen) == 2
        assert all(kw["account_id"] == "dave" and callable(kw["semantic_validator"]) for kw in seen)

    def test_resolve_model_carries_account_and_call_model_passes_account_id(self):
        resolved = llm_runtime._resolve_model(
            {"provider": "deepseek", "model": "deepseek-chat", "base_url": "https://api.deepseek.com",
             "api_key": "sk-test"}, account="erin")
        assert resolved["account"] == "erin"

        seen = {}

        async def fake_stream(*args, **kwargs):
            return {"message": {"content": "ok"}, "usage": {"prompt_tokens": 3, "completion_tokens": 1}}

        with mock.patch.object(llm_runtime.llm_transport, "stream_chat_completion", new=fake_stream), \
             mock.patch.object(llm_runtime, "get_http_client", return_value=object()), \
             mock.patch.object(llm_runtime.usage_stats, "record_usage") as ru:
            asyncio.run(llm_runtime._call_model([{"role": "user", "content": "hi"}], resolved, 50))
        assert ru.call_args.kwargs["account_id"] == "erin"

        # 测试直接造 model dict 不带 account → 落 None（不默认 default）
        plain = {k: v for k, v in resolved.items() if k != "account"}
        with mock.patch.object(llm_runtime.llm_transport, "stream_chat_completion", new=fake_stream), \
             mock.patch.object(llm_runtime, "get_http_client", return_value=object()), \
             mock.patch.object(llm_runtime.usage_stats, "record_usage") as ru:
            asyncio.run(llm_runtime._call_model([{"role": "user", "content": "hi"}], plain, 50))
        assert ru.call_args.kwargs["account_id"] is None
