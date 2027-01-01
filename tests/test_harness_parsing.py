"""Unit tests for harness JSON extraction/repair, reasoning strip, no-ops, and summary fallback."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import build_next_snapshot
from harness.json_utils import extract_json


class HarnessSummaryFallbackTest(unittest.TestCase):
    def test_fallback_summary_generated_when_model_content_empty(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "module", "module_key": "physics", "label": "物理视角", "reason": "用户要求"}'}},
                    {"function": {"name": "add_edge", "arguments": '{"from": "A", "to": "n1", "relation": "物理意义", "reason": "补充视角"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "给导数加物理视角",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["summary"].strip())
        self.assertIn("新增", result["summary"])

    def test_chat_answer_keeps_model_summary(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": "导数描述的是瞬时变化率……", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "解释一下导数是什么",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(result["summary"], "导数描述的是瞬时变化率……")


class HarnessFallbackSummaryEvalTest(unittest.TestCase):
    def test_fallback_summary_names_eval_target(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_eval_node", "arguments": '{"temp_id": "e1", "target_node_id": "D", "suggestion": "建议补充极限", "priority": "high", "reason": "不够严谨"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [
                    {"id": "A", "kind": "human_note", "label": "导数"},
                    {"id": "D", "kind": "human_note", "label": "我的理解"},
                ], "edges": []},
                "评价一下我的理解",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                phase="evaluate",
                focus_node_ids=["D"],
                retries=0,
            ))
        self.assertEqual(result["status"], "ok")
        self.assertIn("D", result["summary"])


class HarnessJsonExtractHardeningTest(unittest.TestCase):
    def test_extract_json_trailing_comma(self):
        from harness.json_utils import extract_json

        payload = extract_json('{"summary": "x", "operations": [{"op": "create_node", "temp_id": "n1", "kind": "human_note", "label": "L", "reason": "r",},],}')
        self.assertIsNotNone(payload)
        self.assertEqual(payload["operations"][0]["op"], "create_node")

    def test_extract_json_truncated_tail(self):
        from harness.json_utils import extract_json

        payload = extract_json('{"summary": "x", "operations": [{"op": "create_node", "temp_id": "n1", "kind": "human_note", "label": "L", "reason": "r"}]}')
        self.assertIsNotNone(payload)
        self.assertEqual(payload["summary"], "x")

    def test_extract_json_prose_after_json(self):
        from harness.json_utils import extract_json

        payload = extract_json('结果如下：{"summary": "s", "operations": []}，以上是修改建议。')
        self.assertIsNotNone(payload)
        self.assertEqual(payload["summary"], "s")


class HarnessArrayPayloadTest(unittest.TestCase):
    def test_extract_json_top_level_array(self):
        from harness.json_utils import extract_json

        payload = extract_json('[{"op": "create_node", "temp_id": "n1", "kind": "human_note", "label": "L", "reason": "r"}]')
        self.assertIsInstance(payload, list)
        self.assertEqual(payload[0]["op"], "create_node")

    def test_extract_json_fenced_array(self):
        from harness.json_utils import extract_json

        payload = extract_json("""```json
[{"op": "create_node", "temp_id": "n1", "kind": "human_note", "label": "L", "reason": "r"}]
```""")
        self.assertIsInstance(payload, list)

    def test_extract_json_array_with_trailing_prose(self):
        from harness.json_utils import extract_json

        payload = extract_json(
            '[{"op":"update_node","id":"n1"},{"op":"update_node","id":"n2"}] 以上是全部操作。'
        )
        self.assertIsInstance(payload, list)
        self.assertEqual([op["id"] for op in payload], ["n1", "n2"])
        self.assertTrue(all(op["op"] == "update_node" for op in payload))

    def test_extract_json_array_with_close_bracket_inside_string(self):
        from harness.json_utils import extract_json

        payload = extract_json('[{"op":"x","s":"] 不是结尾"}] 以上是全部操作。')
        self.assertIsInstance(payload, list)
        self.assertEqual(payload[0]["s"], "] 不是结尾")

    def test_review_graph_keeps_all_ops_from_array_with_trailing_prose(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": (
                    '[{"action": "create_node", "temp_id": "n1", "kind": "human_note", "label": "极限", "content": "趋近过程", "reason": "补全基础"},'
                    '{"action": "create_node", "temp_id": "n2", "kind": "human_note", "label": "连续", "content": "趋近方式", "reason": "补全基础"}]'
                    '\n\n以上是本次操作。'
                ),
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "新增两个知识点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok")
        # 两条 create 都要在（review 还会自动补两条 add_edge，故不数总数）
        created = [
            op["temp_id"] for op in result["operations"]
            if op.get("op") == "create_node"
        ]
        self.assertEqual(created, ["n1", "n2"])

    def test_review_graph_accepts_top_level_array_with_action_alias(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '[{"action": "create_node", "temp_id": "n1", "kind": "human_note", "label": "极限", "content": "趋近过程", "reason": "补全基础"}]',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "新增一个极限知识点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["operations"][0]["op"], "create_node")

    def test_review_graph_normalizes_operation_alias(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "s", "operations": [{"operation": "delete_node", "id": "A", "reason": "删除"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "把 A 删掉",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["operations"][0]["op"], "delete_node")


class HarnessRobustnessTest(unittest.TestCase):
    def test_evaluate_phase_retries_when_empty_ops(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                return {"content": '{"summary": "先看看", "operations": []}', "tool_calls": []}
            return {
                "content": '{"summary": "评价", "operations": [{"op": "create_eval_node", "temp_id": "e1", "target_node_id": "D", "suggestion": "建议补充极限", "priority": "high", "reason": "不够严谨"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [
                    {"id": "A", "kind": "human_note", "label": "导数"},
                    {"id": "D", "kind": "human_note", "label": "我的理解"},
                ], "edges": []},
                "评价一下我的理解",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                phase="evaluate",
                focus_node_ids=["D"],
                retries=1,
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["operations"][0]["op"], "create_eval_node")

    def test_auto_connect_isolated_created_node(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "human_note", "label": "链式法则", "reason": "新增"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "新增知识点：链式法则",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=1,
            ))
        ops = result["operations"]
        add_edges = [op for op in ops if op.get("op") == "add_edge"]
        self.assertTrue(add_edges, "应自动补一条连线避免孤立节点")
        self.assertTrue(any("自动连接" in str(w.get("reason", "")) for w in result.get("warnings", [])))


class HarnessNestedArgsTest(unittest.TestCase):
    def test_create_node_with_nested_node_object(self):
        from harness.core import build_next_snapshot

        result = build_next_snapshot(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            [
                {
                    "op": "create_node",
                    "reason": "新增",
                    "node": {"temp_id": "n1", "kind": "human_note", "label": "极限", "content": "趋近过程"},
                },
                {
                    "op": "add_edge",
                    "reason": "连线",
                    "edge": {"from": "n1", "to": "A", "relation": "依赖"},
                },
            ],
        )
        self.assertEqual(result["status"], "ok", result["errors"])
        self.assertEqual(len(result["operations"]), 2)
        created = [op for op in result["operations"] if op.get("op") == "create_node"][0]
        self.assertTrue(created.get("assigned_id"))

    def test_eval_node_on_ai_eval_is_rejected(self):
        from harness.core import build_next_snapshot

        result = build_next_snapshot(
            {"nodes": [
                {"id": "D", "kind": "human_note", "label": "我的理解"},
                {"id": "E1", "kind": "ai_eval", "label": "对「我的理解」的建议"},
            ], "edges": []},
            [
                {"op": "create_eval_node", "temp_id": "e_bad", "target_node_id": "E1", "suggestion": "评价评价", "priority": "low", "reason": "测试"},
            ],
        )
        self.assertEqual(result["status"], "invalid")
        self.assertTrue(any("不能评价 AI 评价节点" in str(e.get("reason")) for e in result["errors"]))


class HarnessNoOpsTransparencyTest(unittest.TestCase):
    """步骤 2（2026-12-11 计划）：零操作要能解释「看到了什么、为什么没改」。

    - 模型空 summary 的通用兜底句 → 后端补确定性原因（焦点点名 / 全图规模）
    - 模型给出真实拒绝原因 → 原样保留，不覆盖
    - view_scope 记录模型实际看到的节点/焦点；usage 行落 no_ops_reason
    """

    SNAPSHOT = {
        "nodes": [
            {"id": "A", "kind": "human_note", "label": "导数"},
            {"id": "B", "kind": "human_note", "label": "函数"},
        ],
        "edges": [],
    }
    MODEL = {"provider": "opencode", "model": "mimo-v2.5-free",
             "base_url": "https://opencode.ai/zen/v1", "api_key": ""}

    def _run(self, instruction, focus=None, content=""):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": content, "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            return asyncio.run(review_mod.review_graph(
                self.SNAPSHOT,
                instruction,
                model=dict(self.MODEL),
                mode="tools",
                self_check="off",
                retries=0,
                focus_node_ids=focus,
            ))

    def test_no_ops_with_focus_names_focus_and_scope(self):
        result = self._run("把导数改严谨点", ["A"])
        self.assertEqual(result["status"], "no_ops")
        self.assertIn("已检查焦点节点「导数」", result["summary"])
        self.assertEqual(result["view_scope"], {"nodes": 2, "focus_count": 1})
        self.assertEqual(result["no_ops_reason"], result["summary"][:200])

    def test_no_ops_without_focus_reports_graph_size_and_selection_hint(self):
        result = self._run("整理一下这张图")
        self.assertEqual(result["status"], "no_ops")
        self.assertIn("已检查全图 2 个节点", result["summary"])
        self.assertIn("选中后重发", result["summary"])
        self.assertEqual(result["view_scope"], {"nodes": 2, "focus_count": 0})

    def test_model_refusal_reason_is_kept(self):
        result = self._run("把导数改严谨点", ["A"], content="目标节点不存在，未做修改。")
        self.assertEqual(result["status"], "no_ops")
        self.assertEqual(result["summary"], "目标节点不存在，未做修改。")
        self.assertEqual(result["no_ops_reason"], "目标节点不存在，未做修改。")

    def test_usage_entry_records_no_ops_reason(self):
        from harness.api import _usage_entry
        payload = {"snapshot": {"nodes": [], "edges": []}, "instruction": "x",
                   "model": {"model": "m"}, "focus_node_ids": [], "phase": "normal"}
        row = _usage_entry(
            payload,
            {"status": "no_ops", "summary": "已检查全图 3 个节点，未找到与指令匹配的修改。",
             "operations": [], "warnings": [], "errors": [], "model_calls": 1},
            0.0, "review",
        )
        self.assertEqual(row["no_ops_reason"], "已检查全图 3 个节点，未找到与指令匹配的修改。")
        ok_row = _usage_entry(
            payload,
            {"status": "ok", "summary": "已修改", "operations": [{"op": "add_edge"}]},
            0.0, "review",
        )
        self.assertEqual(ok_row["no_ops_reason"], "")
        # chat 的零操作是正常形态：答案正文不得被当成「为什么没改」的原因
        chat_row = _usage_entry(
            dict(payload, phase="chat"),
            {"status": "no_ops", "summary": "导数描述的是瞬时变化率。", "operations": []},
            0.0, "review",
        )
        self.assertEqual(chat_row["no_ops_reason"], "")
        long_reason = "长" * 500
        truncated = _usage_entry(
            payload,
            {"status": "no_ops", "summary": long_reason, "operations": []},
            0.0, "review",
        )
        self.assertEqual(len(truncated["no_ops_reason"]), 200)


class HarnessNoOpsSummaryTest(unittest.TestCase):
    def test_empty_instruction_gets_fallback_summary(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": "", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
            ))
        self.assertTrue(result["summary"].strip())


class HarnessRepairJsonTest(unittest.TestCase):
    def test_repair_json_truncated_string_and_object(self):
        from harness.json_utils import repair_json

        payload = repair_json('{"temp_id": "eval_B", "target_node_id": "B", "reason": "当前正文过于口语化，')
        self.assertIsNotNone(payload)
        self.assertEqual(payload["target_node_id"], "B")

    def test_repair_json_truncated_before_close(self):
        from harness.json_utils import repair_json

        payload = repair_json('{"temp_id": "n1", "kind": "human_note", "label": "极限", "reason": "新增"')
        self.assertIsNotNone(payload)
        self.assertEqual(payload["label"], "极限")

    def test_repair_json_deeply_nested_truncation_closes_lifo(self):
        from harness.json_utils import repair_json

        payload = repair_json('{"ops":[{"op":"x","args":{"k":"v"')
        self.assertEqual(payload, {"ops": [{"op": "x", "args": {"k": "v"}}]})

    def test_repair_json_shallow_truncation_keeps_suffix_fastpath(self):
        from harness.json_utils import repair_json

        self.assertEqual(repair_json('{"a":[{"b":1'), {"a": [{"b": 1}]})

    def test_parse_tool_calls_salvages_truncated_args(self):
        from harness.tools import parse_tool_calls

        ops, errors = parse_tool_calls([
            {"function": {"name": "create_eval_node", "arguments": '{"temp_id": "e1", "target_node_id": "B", "suggestion": "补全", "reason": "严谨"'}},
        ])
        self.assertEqual(errors, [])
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0]["op"], "create_eval_node")

    def test_tool_choice_auto_for_opencode(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {"tool_choice": None}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["tool_choice"] = tool_choice
            return {"content": "", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "评价一下",
                model={"provider": "opencode", "model": "deepseek-v4-flash-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                phase="evaluate",
                retries=0,
            ))
        self.assertEqual(captured["tool_choice"], "auto")


class HarnessConcatenatedJsonTest(unittest.TestCase):
    def test_repair_json_concatenated_objects_takes_first(self):
        from harness.json_utils import repair_json

        args = '{"node_id": "D", "patch": {"content": "更深入的理解"}, "reason": "深入"}{"from": "n_math", "to": "A", "relation": "数学意义", "reason": "连线"}'
        payload = repair_json(args)
        self.assertIsNotNone(payload)
        self.assertEqual(payload["node_id"], "D")

    def test_parse_tool_calls_salvages_concatenated_args(self):
        from harness.tools import parse_tool_calls

        ops, errors = parse_tool_calls([
            {"function": {"name": "update_node", "arguments": '{"node_id": "D", "patch": {"content": "x"}, "reason": "r"}{"from": "A", "to": "B", "reason": "e"}'}},
        ])
        self.assertEqual(errors, [])
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0]["op"], "update_node")


class HarnessJsonShellSummaryTest(unittest.TestCase):
    """v1.2.1：纯问答时模型把 JSON 整体写进正文（引号未转义）→ 兜底只保留内层 summary。"""

    def test_extract_summary_from_json_shell(self):
        from harness.review import _extract_summary_from_json_shell
        raw = '{\n  "summary": "导数的物理意义本质上就是"变化率"：它刻画瞬时快慢。",\n  "operations": []\n}'
        out = _extract_summary_from_json_shell(raw)
        self.assertIsNotNone(out)
        self.assertIn("变化率", out)
        self.assertNotIn("operations", out)
        self.assertNotIn('"summary"', out)

    def test_extract_summary_plain_text_returns_none(self):
        from harness.review import _extract_summary_from_json_shell
        self.assertIsNone(_extract_summary_from_json_shell("导数的物理意义就是变化率。"))
        self.assertIsNone(_extract_summary_from_json_shell(""))
        self.assertIsNone(_extract_summary_from_json_shell(None))

    def test_extract_summary_escaped_quotes_preserved(self):
        from harness.review import _extract_summary_from_json_shell
        raw = '{\n  "summary": "他说\\"好的\\"，没问题。",\n  "operations": []\n}'
        out = _extract_summary_from_json_shell(raw)
        self.assertIsNotNone(out)
        self.assertIn('"好的"', out)


class ReasoningStripTest(unittest.TestCase):
    """推理模型（deepseek-v4-flash 等）思考块剥离：解析与展示两条防线。"""

    def _review(self, fake_payload, instruction="评价一下", mode="json"):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return dict(fake_payload)

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            return asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                instruction,
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode=mode, self_check="off",
            ))

    def test_strip_reasoning_removes_closed_block(self):
        from harness.json_utils import strip_reasoning
        text = '<think>先分析一下 {"ops": [残缺</think>\n{"summary": "s"}'
        self.assertEqual(strip_reasoning(text), '{"summary": "s"}')

    def test_strip_reasoning_cuts_unclosed_block(self):
        from harness.json_utils import strip_reasoning
        text = '{"summary": "ok"} <think>被截断的思考……'
        self.assertEqual(strip_reasoning(text), '{"summary": "ok"}')

    def test_strip_reasoning_keeps_plain_text(self):
        from harness.json_utils import strip_reasoning
        self.assertEqual(strip_reasoning('{"summary": "s"}'), '{"summary": "s"}')
        self.assertEqual(strip_reasoning(""), "")

    def test_review_parses_through_think_block(self):
        payload = {
            "content": '<think>用户想让我评价导数节点，先草拟 {"op": "bad"</think>\n'
                       '{"summary": "图结构清晰", "operations": []}',
            "tool_calls": [],
            "reasoning_stripped": True,
        }
        result = self._review(payload)
        self.assertEqual(result["status"], "no_ops")
        self.assertEqual(result["summary"], "图结构清晰")
        self.assertTrue(result.get("reasoning_stripped"))

    def test_review_falls_back_to_clean_reasoning_content(self):
        payload = {
            "content": "",
            "reasoning_content": '<think>思考</think>{"summary": "来自reasoning", "operations": []}',
        }
        result = self._review(payload)
        self.assertEqual(result["status"], "no_ops")
        self.assertEqual(result["summary"], "来自reasoning")

    def test_promote_reasoning_gates_on_json(self):
        # _promote_reasoning：思考字段只在剥掉标签后能解析出 JSON 时才提升
        from harness.llm_runtime import _promote_reasoning
        cleaned, promoted, prose_only = _promote_reasoning("", '{"summary": "s", "operations": []}')
        self.assertTrue(promoted)
        self.assertFalse(prose_only)
        self.assertIn('"summary"', cleaned)
        prose = "Let me think. The user wants to optimize the recipe, so I should call update_recipe."
        cleaned, promoted, prose_only = _promote_reasoning("", prose)
        self.assertEqual(cleaned, "")
        self.assertFalse(promoted)
        self.assertTrue(prose_only)
        # 带思考标签的纯思考（剥完为空）→ 什么都不提升
        cleaned, promoted, prose_only = _promote_reasoning("", "<think>只想不想答</think>")
        self.assertEqual(cleaned, "")
        self.assertFalse(promoted)
        self.assertFalse(prose_only)

    def test_review_never_promotes_prose_reasoning(self):
        # 裸散文式思维链（网关不带 <think> 标签的 reasoning_content）绝不提升为
        # summary——曾整段英文推理被渲染进面板（2026-09-30）。工具模式下答疑类
        # 指令不触发空操作重试，直接拿到友好提示而非推理原文。
        prose = ("The user wants to optimize the recipe. Let me look at the existing "
                 "details first. I should call update_recipe with a full payload.")
        payload = {"content": "", "tool_calls": [], "reasoning_content": prose}
        result = self._review(payload, instruction="这是什么？", mode="tools")
        self.assertNotIn(prose, str(result.get("summary") or ""))
        self.assertEqual(result["status"], "no_ops")
        self.assertIn("思考过程", result["summary"])

    def test_text_summary_clamped_for_display(self):
        from harness.review import _clamp_display_summary
        clamped = _clamp_display_summary("字" * 2000)
        self.assertLess(len(clamped), 900)
        self.assertIn("已截断", clamped)
        self.assertEqual(_clamp_display_summary("短"), "短")
        self.assertEqual(_clamp_display_summary(None), "")

    def test_usage_entry_records_out_chars_and_think_flag(self):
        from harness.api import _usage_entry
        entry = _usage_entry(
            {"snapshot": {"nodes": [], "edges": []}, "instruction": "x",
             "model": {"model": "m"}, "focus_node_ids": []},
            {"status": "no_ops", "operations": [], "warnings": [], "errors": [],
             "model_calls": 1, "out_chars": 1234, "reasoning_stripped": True},
            0.0, "review",
        )
        self.assertEqual(entry["out_chars"], 1234)
        self.assertTrue(entry["think_stripped"])


class ReasoningOnlyRetryTest(unittest.TestCase):
    """T412：推理模型把输出预算全花在思维链上（content 空）时定向重试。

    依据：glm-5.3-flash 编辑相位 84s/76s 两次空轮的 completion_tokens 恰为
    max_tokens 上限 4000、正文零字符——同一预算原样重发只会再空一次，所以
    重试轮把思考档压到 low，正常轮维持原档。
    """

    REASONING_ONLY = {
        "content": "", "tool_calls": [],
        "reasoning_content": "先想清楚这张图该怎么整理，逐条列出节点的关系……",
        "reasoning_only": True,
    }
    OK_EDIT = {
        "content": '{"summary": "已整理", "operations": [{"op": "update_node", '
                   '"node_id": "A", "patch": {"content": "整理后的内容"}, "reason": "整理"}]}',
        "tool_calls": [],
    }

    def _run(self, responses, instruction="把这张图整理一下", **kwargs):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = []

        async def fake_call(messages, model, max_tokens, tools=None,
                            tool_choice=None, json_mode=False):
            calls.append(dict(model))
            return dict(responses[min(len(calls) - 1, len(responses) - 1)])

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                instruction,
                model={"provider": "opencode", "model": "m",
                       "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                self_check="off",
                **kwargs,
            ))
        return result, calls

    def test_empty_reasoning_round_retries_with_low_thinking(self):
        # 「整理一下」不在 MODIFY_HINTS 里：旧逻辑直接落占位文案、图一点没动
        result, calls = self._run([self.REASONING_ONLY, self.OK_EDIT],
                                  mode="tools", retries=1)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].get("thinking"), "")
        self.assertEqual(calls[1].get("thinking"), "low")
        self.assertEqual(result["operations"][0]["op"], "update_node")

    def test_retry_keeps_explicit_thinking_off(self):
        # 用户已关思考：再「降档」会把思考重新打开，只能原样重试
        result, calls = self._run([self.REASONING_ONLY, self.OK_EDIT],
                                  mode="tools", retries=1, thinking="off")
        self.assertEqual([c.get("thinking") for c in calls], ["off", "off"])

    def test_exhausted_retries_keep_friendly_placeholder(self):
        result, calls = self._run([self.REASONING_ONLY], mode="tools", retries=0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["status"], "no_ops")
        self.assertIn("思考过程", result["summary"])

    def test_empty_reply_retries_in_json_mode(self):
        ok_json = {"content": '{"summary": "已整理", "operations": []}', "tool_calls": []}
        result, calls = self._run([self.REASONING_ONLY, ok_json],
                                  mode="json", retries=1)
        self.assertEqual(len(calls), 2)
        self.assertEqual(result["status"], "no_ops")
        self.assertEqual(result["summary"], "已整理")

    def test_lower_thinking_floor_skips_off_and_low(self):
        from harness.review import _lower_thinking_for_retry
        model = {"thinking": ""}
        self.assertTrue(_lower_thinking_for_retry(model))
        self.assertEqual(model["thinking"], "low")
        self.assertFalse(_lower_thinking_for_retry(model))
        off = {"thinking": "off"}
        self.assertFalse(_lower_thinking_for_retry(off))
        self.assertEqual(off["thinking"], "off")


class MachineTextSummaryTest(unittest.TestCase):
    """T118：工具分支 content 机器文本判定——无中文/配方键名 → 回落计数摘要。"""

    def test_english_monologue_is_machine_text(self):
        from harness.review import _looks_like_machine_text
        self.assertTrue(_looks_like_machine_text("Let me think about the recipe structure..."))
        self.assertTrue(_looks_like_machine_text(""))
        self.assertTrue(_looks_like_machine_text('{"level_tags": ["基础"]}'))

    def test_chinese_prose_is_not_machine_text(self):
        from harness.review import _looks_like_machine_text
        self.assertFalse(_looks_like_machine_text("已创建「三问追踪」配方，出口为基础/进阶/拓展三档。"))
        # 中文正文里夹少量英文术语不算机器文本
        self.assertFalse(_looks_like_machine_text("这个配方用 KaTeX 渲染公式，max 最多 12 个出口。"))

    def test_recipe_key_names_in_content_is_machine_text(self):
        from harness.review import _looks_like_machine_text
        self.assertTrue(_looks_like_machine_text("设置 confused_prompt 与 retry_prompt 两个槽"))
        self.assertTrue(_looks_like_machine_text("level_tags=['基础','进阶','拓展'] 已写入"))

    def test_english_meta_narration_with_chinese_labels_is_machine_text(self):
        # T414：英文推演夹中文节点名，躲过「无汉字」判定（基线 01/14 同型）
        from harness.review import _looks_like_machine_text
        self.assertTrue(_looks_like_machine_text(
            'The user wants to rename the node "法拉第电磁感应定律" (nd_f1) to '
            '"法拉第定律". This is a simple label update. I don\'t need to do any '
            'read operations really, since I can see the node in the snapshot.'
        ))
        self.assertTrue(_looks_like_machine_text(
            "Let me check the snapshot first. I need to update the node「法拉第定律」."
        ))
        self.assertTrue(_looks_like_machine_text(
            "I'll update the node「法拉第定律」now."
        ))
        # 中文开头之后接大段英文推演，英文占主导时同样判机器文本
        self.assertTrue(_looks_like_machine_text(
            "好的。The user wants to replace the content of「我的理解」with the new "
            "text, so I should call update_node with a full payload. Looking at the "
            "snapshot, this is a direct edit instruction."
        ))

    def test_chinese_prose_with_english_quote_is_not_machine_text(self):
        # 正常中文答复里引用英文术语/原句不误伤：英文不占主导或只是短引用
        from harness.review import _looks_like_machine_text
        self.assertFalse(_looks_like_machine_text(
            "这个节点讲的是法拉第定律：磁通量变化率决定感应电动势。为了对照，"
            "我在下面保留英文原句 The user wants to know the flux rule，其余解释都用中文。"
        ))
        self.assertFalse(_looks_like_machine_text(
            '教材原文："Faraday\'s law states that the induced electromotive force '
            'in any closed circuit is equal to the negative of the time rate of '
            'change of the magnetic flux." 这句话讲的就是磁通量变化率。'
        ))


if __name__ == '__main__':
    unittest.main()
