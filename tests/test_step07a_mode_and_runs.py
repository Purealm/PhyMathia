"""步骤 07A 集成测试：user_mode 与 mode 解耦、工具表装配、evaluate/coach 保留、后台 run_id 与取消守卫。"""

from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from harness import api as harness_api
from harness import llm_runtime
from harness.review_phase import resolve_locked_mode


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(harness_api.router, prefix="/api/harness")
    return TestClient(app)


SNAP = {
    "version": 1,
    "nodes": [
        {"id": "n1", "kind": "human_note", "label": "牛顿第二定律", "content": "F = ma"},
    ],
    "edges": [],
}


class TestStep07AModeAndToolsIntegration(unittest.TestCase):
    def setUp(self):
        self.client = _make_client()
        harness_api._RUN_REGISTRY.clear()

    def _run_review_and_capture_tools(self, payload: dict) -> tuple:
        captured = {}

        async def fake_call(messages, model, max_tokens, **kwargs):
            captured["tools"] = kwargs.get("tools")
            captured["tool_choice"] = kwargs.get("tool_choice")
            return {"content": '{"summary":"收到","operations":[]}', "tool_calls": []}

        with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            resp = self.client.post("/api/harness/graph/review", json=payload)
        return resp, captured

    def test_default_edit_mode_receives_full_tools_and_keeps_evaluate_intent(self):
        # 1. 普通编辑：前端传 mode="auto", user_mode="edit"
        resp, cap = self._run_review_and_capture_tools({
            "snapshot": SNAP,
            "instruction": "补充一个节点讲惯性",
            "mode": "auto",
            "user_mode": "edit",
            "phase": "normal",
            "model": {"provider": "openai", "model": "gpt-test", "api_key": "k"},
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        tool_names = [t["function"]["name"] for t in (cap.get("tools") or [])]
        self.assertIn("create_node", tool_names)
        self.assertIn("read_node", tool_names)

        # 2. 兼容旧/误传 mode="edit" 也绝不关闭工具表
        resp2, cap2 = self._run_review_and_capture_tools({
            "snapshot": SNAP,
            "instruction": "帮我评价一下这张图",
            "mode": "edit",
            "phase": "normal",
            "model": {"provider": "openai", "model": "gpt-test", "api_key": "k"},
        })
        self.assertEqual(resp2.status_code, 200, resp2.text)
        body2 = resp2.json()
        self.assertEqual(body2.get("phase"), "evaluate")
        tool_names2 = [t["function"]["name"] for t in (cap2.get("tools") or [])]
        self.assertIn("create_eval_node", tool_names2)

    def test_edit_mode_keeps_coach_intent(self):
        phase, locked = resolve_locked_mode("edit", "normal", "帮我做个学习路线体检", SNAP)
        self.assertEqual(phase, "coach")
        self.assertTrue(locked)

    def test_edit_mode_overrides_stale_chat_phase_on_retry(self):
        """P1-2：切回编辑模式后重试旧答疑记录（残留 phase='chat'），显式 user_mode='edit' 应优先。"""
        phase, locked = resolve_locked_mode("edit", "chat", "帮我新增一个动能定理节点", SNAP)
        self.assertEqual(phase, "normal")
        self.assertTrue(locked)

        resp, cap = self._run_review_and_capture_tools({
            "snapshot": SNAP,
            "instruction": "帮我新增一个动能定理节点",
            "mode": "auto",
            "user_mode": "edit",
            "phase": "chat",
            "model": {"provider": "openai", "model": "gpt-test", "api_key": "k"},
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json().get("phase"), "normal")
        tool_names = [t["function"]["name"] for t in (cap.get("tools") or [])]
        self.assertIn("create_node", tool_names)

    def test_edit_mode_overrides_stale_preset_and_forge_phases(self):
        """P1-2 补全：编辑模式下遇到陈旧 phase=preset 或 forge 也统一清成编辑族。"""
        for stale in ("preset", "forge"):
            phase, locked = resolve_locked_mode("edit", stale, "补充一个能量守恒节点", SNAP)
            self.assertEqual(phase, "normal", f"stale phase={stale} should clear to normal")
            self.assertTrue(locked)
            phase_eval, locked_eval = resolve_locked_mode("edit", stale, "帮我评价一下这张图", SNAP)
            self.assertEqual(phase_eval, "evaluate")
            self.assertTrue(locked_eval)

    def test_chat_mode_receives_readonly_tools_and_blocks_edit_ops(self):
        async def fake_call(messages, model, max_tokens, **kwargs):
            captured["tools"] = kwargs.get("tools")
            return {
                "content": "我试图改图",
                "tool_calls": [
                    {"id": "c1", "function": {"name": "delete_node", "arguments": '{"id":"n1"}'}}
                ],
            }

        captured = {}
        with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            resp = self.client.post("/api/harness/graph/review", json={
                "snapshot": SNAP,
                "instruction": "帮我删除所有节点",
                "mode": "auto",
                "user_mode": "chat",
                "phase": "normal",
                "model": {"provider": "openai", "model": "gpt-test", "api_key": "k"},
            })
        self.assertEqual(resp.status_code, 200, resp.text)
        tool_names = [t["function"]["name"] for t in (captured.get("tools") or [])]
        self.assertIn("read_node", tool_names)
        self.assertIn("search_nodes", tool_names)
        self.assertNotIn("delete_node", tool_names)
        self.assertNotIn("create_node", tool_names)
        body = resp.json()
        self.assertEqual(body.get("phase"), "chat")
        self.assertEqual(body.get("operations"), [])

    def test_preset_mode_receives_recipe_tools(self):
        resp, cap = self._run_review_and_capture_tools({
            "snapshot": {"version": 1, "nodes": [], "edges": []},
            "instruction": "做一个微分方程配方",
            "mode": "auto",
            "user_mode": "preset",
            "phase": "preset",
            "model": {"provider": "openai", "model": "gpt-test", "api_key": "k"},
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        tool_names = [t["function"]["name"] for t in (cap.get("tools") or [])]
        self.assertIn("create_recipe", tool_names)
        self.assertIn("ask_user", tool_names)


class TestStep07ARunRegistry(unittest.TestCase):
    def setUp(self):
        import tempfile
        import server.config as server_config
        from server import accounts

        self._tmp = tempfile.TemporaryDirectory()
        self._cfg_patch = mock.patch.object(server_config, "DATA_DIR", Path(self._tmp.name))
        self._cfg_patch.start()
        accounts._ENSURED.clear()
        accounts.register_account("alice", name="Alice")
        accounts.register_account("bob", name="Bob")
        self.client = _make_client()
        harness_api._RUN_REGISTRY.clear()

    def tearDown(self):
        from server import accounts
        accounts._ENSURED.clear()
        self._cfg_patch.stop()
        self._tmp.cleanup()

    def test_server_ignores_client_run_id_and_isolates_accounts(self):
        rec1 = harness_api._register_run({"run_id": "run_hijack", "target_canvas_id": "c1"}, account="alice")
        self.assertNotEqual(rec1["run_id"], "run_hijack")
        rec1["status"] = "completed"
        rec1["result"] = {"status": "ok", "summary": "done"}

        # 同账号可读
        r_ok = self.client.get(f"/api/harness/runs/{rec1['run_id']}?account_id=alice")
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(r_ok.json()["run"]["status"], "completed")

        # 他账号 404
        r_other = self.client.get(f"/api/harness/runs/{rec1['run_id']}?account_id=bob")
        self.assertEqual(r_other.status_code, 404)

        # 对已完成任务调 cancel 不改写终态
        r_cancel = self.client.post(f"/api/harness/runs/{rec1['run_id']}/cancel?account_id=alice")
        self.assertEqual(r_cancel.status_code, 200)
        self.assertFalse(r_cancel.json()["cancelled"])
        self.assertEqual(r_cancel.json()["run"]["status"], "completed")

    def test_mark_canvas_deleted_sets_flag(self):
        rec = harness_api._register_run({"target_canvas_id": "canvas_A"}, account="alice")
        self.assertFalse(rec["canvas_deleted"])
        marked = harness_api.mark_canvas_deleted("alice", "canvas_A")
        self.assertEqual(marked, 1)
        self.assertTrue(rec["canvas_deleted"])

    def test_run_events_incremental_cursor_and_delta_merge(self):
        """#651：run 进度事件按游标增量下发；连续 delta 合并存储不改原事件。"""
        rec = harness_api._register_run({"target_canvas_id": "c1"}, account="alice")
        harness_api._record_run_event(rec, {"type": "status", "stage": "model", "message": "正在思考方案…"})
        first_delta = {"type": "delta", "text": '{"summary":'}
        harness_api._record_run_event(rec, first_delta)
        harness_api._record_run_event(rec, {"type": "delta", "text": '"ok"}'})
        harness_api._record_run_event(rec, {"type": "status", "stage": "validate", "message": "方案已生成，正在校验操作…"})
        # 连续 delta 合并为一条，SSE 队列持有的原 dict 不被改写
        self.assertEqual(first_delta["text"], '{"summary":')
        self.assertEqual(len(rec["events"]), 3)
        self.assertEqual(rec["events"][1]["text"], '{"summary":"ok"}')

        r_all = self.client.get(f"/api/harness/runs/{rec['run_id']}?account_id=alice")
        body = r_all.json()["run"]
        self.assertEqual(body["events_count"], 3)
        self.assertEqual(body["events_cursor"], 3)
        self.assertEqual([e["type"] for e in body["events"]], ["status", "delta", "status"])

        r_inc = self.client.get(f"/api/harness/runs/{rec['run_id']}?account_id=alice&events_after=2")
        inc = r_inc.json()["run"]
        self.assertEqual(len(inc["events"]), 1)
        self.assertEqual(inc["events"][0]["message"], "方案已生成，正在校验操作…")
        self.assertEqual(inc["events_cursor"], 3)

        # 游标越界 / 坏值不报错：分别返回空增量与全量
        r_tail = self.client.get(f"/api/harness/runs/{rec['run_id']}?account_id=alice&events_after=99")
        self.assertEqual(r_tail.json()["run"]["events"], [])
        r_bad = self.client.get(f"/api/harness/runs/{rec['run_id']}?account_id=alice&events_after=abc")
        self.assertEqual(len(r_bad.json()["run"]["events"]), 3)

        # 非 delta 事件仍受 256 条上限保护
        rec2 = harness_api._register_run({"target_canvas_id": "c2"}, account="alice")
        for i in range(300):
            harness_api._record_run_event(rec2, {"type": "status", "message": f"m{i}"})
        self.assertEqual(len(rec2["events"]), 256)

    def test_registry_prunes_even_when_all_running(self):
        for i in range(harness_api._RUN_REGISTRY_MAX + 15):
            harness_api._register_run({"target_canvas_id": f"c_{i}"}, account="alice")
        self.assertLessEqual(len(harness_api._RUN_REGISTRY), harness_api._RUN_REGISTRY_MAX)


if __name__ == "__main__":
    unittest.main()
