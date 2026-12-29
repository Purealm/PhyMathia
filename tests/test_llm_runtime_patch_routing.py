"""Step 05A (L7-01 / C-4-3) regression: intentional stub hits on harness.llm_runtime._call_model.

Proves that every model-calling entry point routes through ``llm_runtime._call_model``
so patching ``harness.llm_runtime._call_model`` intercepts:
1. review main chain (``review.review_graph``)
2. history summary (``review._summarize_history``)
3. self-check (``review._selfcheck_ops``)
4. resolve_focus (``review.resolve_focus``)
5. ``recipe_draft.draft_recipe``
6. ``workshop_agent.workshop_step_call``
7. ``workshop_critic.workshop_critic_call``
"""

from __future__ import annotations

import asyncio
import json
import unittest
from unittest import mock

from harness import (
    llm_runtime,
    recipe_draft,
    review,
    workshop_agent,
    workshop_critic,
)

MODEL = {
    "provider": "deepseek",
    "model": "deepseek-chat",
    "base_url": "https://api.deepseek.com",
    "api_key": "test-key",
}

MIN_SNAPSHOT = {
    "nodes": [
        {"id": "n1", "title": "线性代数", "kind": "concept", "content": "矩阵与向量空间"},
        {"id": "n2", "title": "特征值", "kind": "concept", "content": "Av = lambda v"},
    ],
    "edges": [{"from": "n1", "to": "n2", "label": "前置"}],
}


class TestLlmRuntimePatchRouting(unittest.TestCase):
    def test_review_main_chain_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("review_graph")
            return {
                "content": json.dumps({"operations": [], "summary": "ok"}),
                "tool_calls": [],
            }

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call), \
                mock.patch.object(llm_runtime, "_resolve_model", new=lambda m, **kw: dict(MODEL)):
            asyncio.run(review.review_graph(
                MIN_SNAPSHOT,
                "整理一下当前图谱",
                model=MODEL,
                mode="json",
                retries=0,
            ))

        self.assertGreaterEqual(len(hits), 1)

    def test_summarize_history_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("summary")
            return {"content": "历史摘要内容", "tool_calls": []}

        older = [{"instruction": "整理图谱", "summary": "已整理", "phase": "normal", "op_count": 2}]
        with mock.patch.object(llm_runtime, "_call_model", new=fake_call):
            out = asyncio.run(review._summarize_history(older, dict(MODEL, model="stub-routing-summary")))

        self.assertEqual(out, "历史摘要内容")
        self.assertEqual(hits, ["summary"])

    def test_selfcheck_ops_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("selfcheck")
            return {
                "content": json.dumps({"ok": True, "issues": [], "missing": []}),
                "tool_calls": [],
            }

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call):
            out = asyncio.run(review._selfcheck_ops(MIN_SNAPSHOT, "检查图谱", [], dict(MODEL)))

        self.assertTrue(out.get("ok"))
        self.assertEqual(hits, ["selfcheck"])

    def test_resolve_focus_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("resolve_focus")
            return {
                "content": json.dumps({
                    "focus_node_ids": ["n1"],
                    "ambiguous": False,
                    "question": "",
                    "candidates": [],
                }),
                "tool_calls": [],
            }

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call), \
                mock.patch.object(llm_runtime, "_resolve_model", new=lambda m, **kw: dict(MODEL)):
            out = asyncio.run(review.resolve_focus(
                MIN_SNAPSHOT,
                "帮我看看那个概念",
                model=MODEL,
                retries=0,
            ))

        self.assertEqual(out.get("focus_node_ids"), ["n1"])
        self.assertEqual(hits, ["resolve_focus"])

    def test_recipe_draft_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("recipe_draft")
            return {
                "content": json.dumps({
                    "action": "ask",
                    "say": "请问目标难度？",
                    "question": {"id": "q1", "text": "目标难度？", "options": ["入门", "进阶"]},
                }),
                "tool_calls": [],
            }

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call), \
                mock.patch.object(llm_runtime, "_resolve_model", new=lambda m, **kw: dict(MODEL)):
            asyncio.run(recipe_draft.draft_recipe(
                instruction="帮我做一份线性代数学习配方",
                model=MODEL,
            ))

        self.assertEqual(hits, ["recipe_draft"])

    def test_workshop_agent_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("workshop_agent")
            return {"content": "好的，下一步。", "tool_calls": []}

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call), \
                mock.patch.object(llm_runtime, "_resolve_model", new=lambda m, **kw: dict(MODEL)):
            out = asyncio.run(workshop_agent.workshop_step_call(
                messages=[{"role": "user", "content": "开始"}],
                model=MODEL,
            ))

        self.assertEqual(out.get("content"), "好的，下一步。")
        self.assertEqual(hits, ["workshop_agent"])

    def test_workshop_critic_hits_llm_runtime_stub(self):
        hits = []

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False, on_delta=None):
            hits.append("workshop_critic")
            return {
                "content": json.dumps({"verdict": "pass", "score": 9, "issues": [], "say": "不错"}),
                "tool_calls": [],
            }

        with mock.patch.object(llm_runtime, "_call_model", new=fake_call), \
                mock.patch.object(llm_runtime, "_resolve_model", new=lambda m, **kw: dict(MODEL)):
            out = asyncio.run(workshop_critic.workshop_critic_call(
                output="试跑输出内容",
                model=MODEL,
            ))

        self.assertEqual(out.get("verdict"), "pass")
        self.assertEqual(hits, ["workshop_critic"])

    def test_review_reexport_is_same_object_not_duplicate(self):
        for name in (
            "_call_model",
            "_resolve_model",
            "_apply_thinking_default",
            "_sanitize_fallback_models",
            "clamp_max_tokens",
            "_supports_json_mode",
            "HarnessError",
        ):
            self.assertIs(getattr(review, name), getattr(llm_runtime, name), name)


if __name__ == "__main__":
    unittest.main()
