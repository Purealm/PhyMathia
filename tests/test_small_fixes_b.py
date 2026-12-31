"""后端小修包组合 B 回归（2026-12-28）：#549 / #566 / #544（参数校验半条）/ #546。

- #549 harness/json_utils.py：未闭合代码围栏（max_tokens 在闭合 ``` 前掐断）里截断的 JSON 能剥头抢救，
  且既有闭合围栏回退、非 JSON 围栏不吞真载荷行为逐字不变；
- #566 src/server/models_routes.py + context.py：滚动摘要任务表 _summary_tasks 去重键与
  会话删除代次表 _rolling_memory_generations 纳入账号维度——A 档案不顶掉 B 档案任务、删 A 同名会话不误杀 B 在途摘要，
  同一账号内的去重与同账号删会话作废仍照常生效；
- #544 仅参数校验半条 src/server/context_preview.py：graph_path 非 list 或元素非 dict 返回 400（对齐 T231），
  非法 JSON 字符串仍退化为空路径走 410 门禁，账号上下文加载维度本轮不动；
- #546 harness/api.py + review_phase.py：snapshot 非 dict / focus_node_ids 非 list 在入口返回结构化 400，
  附属日志与用量统计对坏类型不二次抛错，_detect_phase 对坏类型容错。
"""

from __future__ import annotations

import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

from route_test_base import RouteTestBase

from harness import api as api_mod
from harness import review_phase as review_phase_mod
from harness.json_utils import extract_json
from server import accounts as accounts_mod
from server import context as context_mod
from server import http_client as http_client_mod
from server import models_routes as models_routes_mod
from server import storage as storage_mod


def _rounds(count: int) -> list:
    return [
        {"role": role, "content": f"topic_{i:03d}_{role}", "timestamp": i * 2 + j}
        for i in range(1, count + 1)
        for j, role in enumerate(("user", "assistant"))
    ]


def _seed_account_session(account: str, sid: str, rounds: int = 8) -> None:
    paths = accounts_mod.resolve_paths(account)
    paths.root.mkdir(parents=True, exist_ok=True)
    paths.messages_dir.mkdir(parents=True, exist_ok=True)
    paths.kv_meta_dir.mkdir(parents=True, exist_ok=True)
    storage_mod._write_json(paths.sessions_path, {sid: {"id": sid, "title": "同名会话"}})
    storage_mod._write_json(storage_mod._get_messages_path(sid, account), _rounds(rounds))


class _FakeSummaryResp:
    status_code = 200
    text = "OK"

    def __init__(self, content: str):
        self._content = content

    def json(self):
        return {"choices": [{"message": {"content": self._content}}]}


class ExtractJsonUnclosedFenceTest(unittest.TestCase):
    """#549：未闭合围栏里被 max_tokens 掐断的 JSON 抢救。"""

    def test_unclosed_json_fence_truncated_object_salvaged(self):
        got = extract_json('```json\n{"a": 1, "b": "hello')
        self.assertEqual(got, {"a": 1, "b": "hello"})

    def test_unclosed_json_fence_truncated_nested_ops_salvaged(self):
        text = '```json\n{"summary": "补链", "ops": [{"op": "create_node", "temp_id": "n1", "label": "牛二'
        got = extract_json(text)
        self.assertIsInstance(got, dict)
        self.assertEqual(got["summary"], "补链")
        self.assertEqual(got["ops"], [{"op": "create_node", "temp_id": "n1", "label": "牛二"}])

    def test_unclosed_plain_fence_truncated_top_array_salvaged(self):
        text = '前言\n```\n[{"op": "noop", "why": "a"}, {"op": "noop", "why": "b'
        got = extract_json(text)
        self.assertEqual(
            got,
            [{"op": "noop", "why": "a"}, {"op": "noop", "why": "b"}],
        )

    def test_prose_nonjson_fence_then_unclosed_json_fence_salvaged(self):
        text = '思路如下\n```\n先算受力，这不是 JSON\n```\n正式输出：\n```json\n{"ops": [{"op": "undo_last"'
        got = extract_json(text)
        self.assertEqual(got, {"ops": [{"op": "undo_last"}]})

    def test_closed_fence_regressions_preserved(self):
        # 闭合非 JSON 围栏在前不吞后面的真 JSON（2026-11-22 既有契约）
        self.assertEqual(
            extract_json('```\n草稿：这里没有 JSON 只有思路\n```\n{"ops": [{"op": "x"}]}'),
            {"ops": [{"op": "x"}]},
        )
        # 正常闭合围栏优先走围栏内容
        self.assertEqual(extract_json('前文 {"wrong": 1} ```json\n{"right": 2}\n```'), {"right": 2})
        # 未闭合非 JSON 语言围栏里的半截变量不是 JSON，不误造
        self.assertIsNone(extract_json('```python\ndef foo(:\n    pass'))


class RollingSummaryAccountIsolationTest(unittest.TestCase):
    """#566：滚动摘要调度去重键与删除代次按账号隔离。"""

    def setUp(self):
        self.base = RouteTestBase()
        self.base.setUp()
        self._orig_tasks = dict(models_routes_mod._summary_tasks)
        models_routes_mod._summary_tasks.clear()
        self._orig_gen = dict(context_mod._rolling_memory_generations)
        context_mod._rolling_memory_generations.clear()

    def tearDown(self):
        for t in list(models_routes_mod._summary_tasks.values()):
            if not t.done():
                t.cancel()
        models_routes_mod._summary_tasks.clear()
        models_routes_mod._summary_tasks.update(self._orig_tasks)
        context_mod._rolling_memory_generations.clear()
        context_mod._rolling_memory_generations.update(self._orig_gen)
        self.base.client.close()
        self.base.tearDown()

    def test_same_sid_other_account_not_skipped_while_first_inflight(self):
        sid = "shared_sid_566"
        acc_a, acc_b = accounts_mod.DEFAULT_ACCOUNT, "acct_b_566"
        _seed_account_session(acc_a, sid)
        _seed_account_session(acc_b, sid)

        async def run():
            a_entered, a_release = asyncio.Event(), asyncio.Event()
            calls = []

            class _Client:
                async def post(self, url, json=None, headers=None, timeout=None):
                    # 两账号消息内容默认相同，按上游收到请求的顺序区分：第 1 次是 A（先调度）
                    calls.append(json["model"])
                    if len(calls) == 1:
                        a_entered.set()
                        await asyncio.wait_for(a_release.wait(), 2)
                        return _FakeSummaryResp("SUMMARY_A")
                    return _FakeSummaryResp("SUMMARY_B")

            with patch.object(http_client_mod, "get_http_client", return_value=_Client()):
                models_routes_mod._maybe_schedule_rolling_summary(
                    sid, "opencode", "", "m", "https://mock.local/v1", account=acc_a
                )
                await asyncio.wait_for(a_entered.wait(), 2)
                # A 的任务还在上游等待中；B 同 sid 同模型来调度，不应被误判成「已在跑」
                models_routes_mod._maybe_schedule_rolling_summary(
                    sid, "opencode", "", "m", "https://mock.local/v1", account=acc_b
                )
                try:
                    # 给 B 的协程几次调度机会跑完（不阻塞在 A 的闸门上）
                    for _ in range(20):
                        await asyncio.sleep(0.01)
                        if len(calls) >= 2:
                            break
                    self.assertEqual(len(calls), 2, "A 在跑时 B 的滚动摘要被跨账号去重吞掉了")
                finally:
                    a_release.set()
                    pending = list(models_routes_mod._summary_tasks.values())
                    if pending:
                        await asyncio.wait_for(
                            asyncio.gather(*pending, return_exceptions=True), 3
                        )
                    await asyncio.sleep(0)

            self.assertEqual(
                context_mod._read_rolling_memory(sid, account=acc_a)["summary"], "SUMMARY_A"
            )
            self.assertEqual(
                context_mod._read_rolling_memory(sid, account=acc_b)["summary"], "SUMMARY_B"
            )
            self.assertEqual(models_routes_mod._summary_tasks, {})

        asyncio.run(run())

    def test_delete_in_a_invalidates_neither_b_inflight_nor_b_write(self):
        sid = "shared_sid_566_del"
        acc_a, acc_b = accounts_mod.DEFAULT_ACCOUNT, "acct_b_566"
        _seed_account_session(acc_a, sid)
        _seed_account_session(acc_b, sid)
        gen_a0 = context_mod._rolling_memory_generation(sid, account=acc_a)
        gen_b0 = context_mod._rolling_memory_generation(sid, account=acc_b)

        context_mod._delete_rolling_memory(sid, account=acc_a)

        # A 自己的在途代次作废（原有防复活语义不能丢），B 的代次不受影响
        self.assertNotEqual(context_mod._rolling_memory_generation(sid, account=acc_a), gen_a0)
        self.assertEqual(context_mod._rolling_memory_generation(sid, account=acc_b), gen_b0)

        async def run():
            b_entered, b_release = asyncio.Event(), asyncio.Event()
            calls = []

            class _Client:
                async def post(self, url, json=None, headers=None, timeout=None):
                    calls.append(1)
                    b_entered.set()
                    await asyncio.wait_for(b_release.wait(), 2)
                    return _FakeSummaryResp("B_SURVIVES")

            with patch.object(http_client_mod, "get_http_client", return_value=_Client()):
                models_routes_mod._maybe_schedule_rolling_summary(
                    sid, "opencode", "", "m", "https://mock.local/v1", account=acc_b
                )
                await asyncio.wait_for(b_entered.wait(), 2)
                # B 在途期间同账号重复调度仍应去重（只 1 个任务）
                models_routes_mod._maybe_schedule_rolling_summary(
                    sid, "opencode", "", "m", "https://mock.local/v1", account=acc_b
                )
                self.assertEqual(len(models_routes_mod._summary_tasks), 1)
                # A 又删了一次同名会话，不应误杀 B 在途任务
                context_mod._delete_rolling_memory(sid, account=acc_a)
                b_release.set()
                tasks = list(models_routes_mod._summary_tasks.values())
                await asyncio.wait_for(asyncio.gather(*tasks), 3)
                await asyncio.sleep(0)

            self.assertEqual(len(calls), 1)
            mem_b = context_mod._read_rolling_memory(sid, account=acc_b)
            self.assertIsNotNone(mem_b, "A 删同名会话把 B 的在途滚动摘要误作废了")
            self.assertEqual(mem_b["summary"], "B_SURVIVES")

        asyncio.run(run())

    def test_clear_all_in_a_does_not_invalidate_b_epoch_or_generations(self):
        """L5-49：清空 A 账号的滚动记忆不得递增 B 的 epoch 或清掉 B 的会话代次。"""
        sid = "shared_sid_l549"
        acc_a, acc_b = accounts_mod.DEFAULT_ACCOUNT, "acct_b_l549"
        _seed_account_session(acc_a, sid)
        _seed_account_session(acc_b, sid)
        context_mod._delete_rolling_memory(sid, account=acc_b)
        gen_a0 = context_mod._rolling_memory_generation(sid, account=acc_a)
        gen_b0 = context_mod._rolling_memory_generation(sid, account=acc_b)

        context_mod._clear_all_rolling_memory(account=acc_a)

        self.assertNotEqual(context_mod._rolling_memory_generation(sid, account=acc_a), gen_a0)
        self.assertEqual(context_mod._rolling_memory_generation(sid, account=acc_b), gen_b0)
        self.assertIn((acc_b, sid), context_mod._rolling_memory_generations)


class ContextPreviewGraphPathGuardTest(unittest.TestCase):
    """#544（仅参数校验）：graph_path 形状守卫对齐 /api/models/chat T231。"""

    def setUp(self):
        self.base = RouteTestBase()
        self.base.setUp()

    def tearDown(self):
        self.base.client.close()
        self.base.tearDown()

    def test_non_dict_items_return_400_over_http(self):
        for raw in ('["x"]', "[1]", "[null]"):
            with self.subTest(raw=raw):
                resp = self.base.client.get(
                    "/api/context/preview",
                    params={"prompt": "追问一下", "graph_path": raw},
                )
                self.assertEqual(resp.status_code, 400, resp.text[:200])
                self.assertEqual(
                    resp.json()["detail"], "each item of graph_path must be an object"
                )

    def test_non_list_json_returns_400_over_http(self):
        for raw in ('{"kind": "answer"}', '"node1"', "123"):
            with self.subTest(raw=raw):
                resp = self.base.client.get(
                    "/api/context/preview",
                    params={"prompt": "追问一下", "graph_path": raw},
                )
                self.assertEqual(resp.status_code, 400, resp.text[:200])
                self.assertEqual(resp.json()["detail"], "graph_path must be a list")

    def test_malformed_json_returns_400_and_valid_dict_list_still_passes(self):
        bad = self.base.client.get(
            "/api/context/preview",
            params={"prompt": "追问一下", "graph_path": "{不是 json"},
        )
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(bad.json()["detail"], "graph_path must be valid JSON")
        ok = self.base.client.get(
            "/api/context/preview",
            params={
                "prompt": "追问一下",
                "graph_path": json.dumps(
                    [{"kind": "answer", "timestamp": "1", "module": "physics"}]
                ),
            },
        )
        self.assertEqual(ok.status_code, 200, ok.text[:200])
        self.assertGreaterEqual(ok.json()["count"], 2)


class HarnessReviewPayloadGuardTest(unittest.TestCase):
    """#546：/api/harness/graph/review 形状 400 与附属日志/统计防二次抛错。"""

    def setUp(self):
        self.base = RouteTestBase()
        self.base.setUp()
        # 事件落盘统一打桩，测试零写真实 logs/ 目录；_log_usage 在各用例里按需打桩
        self._append_patcher = patch.object(api_mod, "append_event", return_value=None)

    def tearDown(self):
        self._append_patcher.stop()
        self.base.client.close()
        self.base.tearDown()

    def test_snapshot_non_dict_returns_structured_400(self):
        for bad_snap in ("oops", [1, 2], 123):
            with self.subTest(snapshot=bad_snap):
                with patch.object(api_mod, "_log_usage"):
                    resp = self.base.client.post(
                        "/api/harness/graph/review",
                        json={"snapshot": bad_snap, "instruction": "看看"},
                    )
                self.assertEqual(resp.status_code, 400, resp.text[:200])
                body = resp.json()
                self.assertEqual(body["status"], "error")
                self.assertIn("snapshot", body["errors"][0]["reason"])

    def test_focus_node_ids_non_list_returns_structured_400_not_bare_500(self):
        snap = {"nodes": [{"id": "n1", "kind": "answer", "label": "x"}], "edges": []}
        for bad_focus in (123, True, "n1", {"id": "n1"}):
            with self.subTest(focus=bad_focus):
                with patch.object(api_mod, "_log_usage"):
                    resp = self.base.client.post(
                        "/api/harness/graph/review",
                        json={"snapshot": snap, "instruction": "看看", "focus_node_ids": bad_focus},
                    )
                self.assertEqual(resp.status_code, 400, resp.text[:200])
                body = resp.json()
                self.assertEqual(body["status"], "error")
                self.assertIn("focus_node_ids", body["errors"][0]["reason"])

        # 组合坏形状：即便走进异常分支，附属日志也绝不二次抛错成无 body 裸 500
        with patch.object(api_mod, "_log_usage"):
            resp = self.base.client.post(
                "/api/harness/graph/review",
                json={
                    "snapshot": "oops",
                    "instruction": "看看",
                    "focus_node_ids": 123,
                    "history": 456,
                },
            )
        self.assertEqual(resp.status_code, 400, resp.text[:200])
        self.assertEqual(resp.json()["status"], "error")

    def test_auxiliary_log_and_usage_helpers_tolerate_bad_types(self):
        payload = {
            "snapshot": "oops",
            "focus_node_ids": 123,
            "history": 456,
            "harness_history": None,
            "model": "plain-model-string",
            "session_id": "sess_aux_test",
        }
        entry = api_mod._usage_entry(payload, {"status": "error", "errors": []}, 0.0, "review")
        self.assertEqual(entry["focus_count"], 0)
        self.assertEqual(entry["nodes"], 0)
        self.assertEqual(entry["model"], "plain-model-string")

        result = {"status": "ok", "operations": []}
        api_mod._attach_view_scope(result, payload)
        self.assertEqual(result["view_scope"]["focus_count"], 0)

        # session_id 合法、append_event 已打桩：真正走到事件字典构造段也不许抛
        evt_id = api_mod._log_review_event(payload, result, 0.0, "review", [])
        self.assertTrue(evt_id)
        self.assertEqual(result["event_id"], evt_id)

    def test_detect_phase_tolerates_bad_types(self):
        phase = review_phase_mod._detect_phase("normal", "撤销刚才", snapshot="bad", focus_node_ids=123)
        self.assertIsInstance(phase, str)
        self.assertTrue(phase)

    def test_valid_payload_still_reaches_review_and_view_scope(self):
        snap = {"nodes": [{"id": "n1", "kind": "answer", "label": "x"}], "edges": []}
        fake_result = {"status": "ok", "summary": "好", "operations": [], "errors": []}
        review_mock = AsyncMock(return_value=fake_result)
        with patch.object(api_mod, "review_graph", review_mock), patch.object(api_mod, "_log_usage"):
            resp = self.base.client.post(
                "/api/harness/graph/review",
                json={
                    "snapshot": snap,
                    "instruction": "解释一下",
                    "focus_node_ids": ["n1"],
                    "stream": False,
                },
            )
        self.assertEqual(resp.status_code, 200, resp.text[:200])
        body = resp.json()
        self.assertEqual(body["view_scope"]["focus_count"], 1)
        review_mock.assert_awaited_once()
        self.assertEqual(review_mock.await_args.kwargs["focus_node_ids"], ["n1"])


if __name__ == "__main__":
    unittest.main()
