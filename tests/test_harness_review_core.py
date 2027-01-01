"""Unit tests for harness review model loop, tool batching, metering, and session buckets."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import build_next_snapshot
from harness.prompts import build_review_messages


class HarnessReviewModelTest(unittest.TestCase):
    def test_model_calls_counted_on_result(self):
        """F1-R4: 结果应携带 model_calls 计数（主路径 1 次调用）。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": '{"summary": "已修改导数内容", "operations": [{"op": "update_node", "node_id": "A", "patch": {"content": "新内容"}, "reason": "r"}]}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "把导数内容改掉",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json", self_check="off",
            ))
        self.assertEqual(result.get("model_calls"), 1)

    def test_snapshot_prompt_slimmed(self):
        """F1-R4: 提示词里的快照应剔除空/默认字段并紧凑序列化。"""
        from harness.prompts import build_review_messages

        snap = {"version": 1, "nodes": [
            {"id": "A", "kind": "human_note", "label": "导数", "content": "c", "formula": "",
             "module_key": "", "manual": False, "target_node_id": "", "target_label": "",
             "suggestion": "", "priority": "medium", "status": "", "read_only": False},
        ], "edges": []}
        msgs = build_review_messages(snap, "改一下")
        text = msgs[-1]["content"]
        self.assertNotIn('"target_node_id"', text)
        self.assertNotIn('"manual"', text)
        self.assertIn('"label"', text)

    def test_resolve_deterministic_fast_path_zero_calls(self):
        """F1-R4: 引号标签唯一定位时 resolve 零模型调用。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {"content": "{}", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.resolve_focus(
                {"nodes": [{"id": "D", "kind": "human_note", "label": "我的理解"}], "edges": []},
                "把「我的理解」的内容改得更清楚一些",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
            ))
        self.assertEqual(calls["n"], 0)
        self.assertEqual(result["focus_node_ids"], ["D"])
        self.assertTrue(result.get("deterministic"))

    def test_resolve_ambiguous_quoted_term_falls_back_to_model(self):
        """引号词命中多个/零个节点时应回退模型解析，不能瞎猜。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {"content": '{"focus_node_ids": ["N1"]}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.resolve_focus(
                {"nodes": [
                    {"id": "N1", "kind": "human_note", "label": "导数"},
                    {"id": "N2", "kind": "human_note", "label": "导数"},
                 ], "edges": []},
                "把「导数」删掉",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
            ))
        self.assertGreaterEqual(calls["n"], 1)
        self.assertEqual(result["focus_node_ids"], ["N1"])

    def test_context_metrics_attached_to_result(self):
        """F1-R5: 结果应携带 context_metrics（est_tokens 等）供长期追踪。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": '{"summary": "已修改", "operations": [{"op": "update_node", "node_id": "A", "patch": {"content": "x"}, "reason": "r"}]}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "c"}], "edges": []},
                "改内容",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json", self_check="off",
            ))
        cm = result.get("context_metrics") or {}
        self.assertIn("est_tokens", cm)
        self.assertGreater(cm.get("est_tokens", 0), 0)

    def test_selfcheck_prompt_compact(self):
        """F1-R5: selfcheck 提示词应为紧凑序列化（无缩进换行浪费）。"""
        from harness.selfcheck import build_selfcheck_messages

        msgs = build_selfcheck_messages(
            "删掉B",
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"},
                       {"id": "B", "kind": "human_note", "label": "极限"}],
             "edges": [{"key": "A:out-0->B:in-0", "from": "A", "to": "B"}]},
            [{"op": "delete_node", "node_id": "B", "reason": "r"}],
        )
        text = msgs[-1]["content"]
        self.assertNotIn('\n  "', text)  # 无两空格缩进的键行
        self.assertIn('"id":"A"', text.replace(" ", "")) or self.assertIn('{"id"', text)

    def test_evaluate_focus_miss_retries_then_hits(self):
        """F1-R8: 评价未命中重点节点时应带反馈重试并最终命中。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            import json
            calls["n"] += 1
            if calls["n"] == 1:
                target = "C"  # 第一次评错对象
            else:
                target = "D"
            return {"content": json.dumps({
                "summary": f"评价了节点",
                "operations": [{"op": "create_eval_node", "temp_id": "e1", "target_node_id": target,
                                "suggestion": "s", "priority": "high", "reason": "r"}]}, ensure_ascii=False),
                "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [
                    {"id": "C", "kind": "module", "label": "物理视角"},
                    {"id": "D", "kind": "human_note", "label": "我的理解"},
                 ], "edges": []},
                "评价一下我对导数的理解",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json", self_check="off",
                focus_node_ids=["D"],
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["operations"][0]["target_node_id"], "D")

    def test_update_focus_miss_retries_then_hits(self):
        """F1-R8: 修改未命中重点节点时应带反馈重试并最终命中。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            import json
            calls["n"] += 1
            nid = "B" if calls["n"] == 1 else "A"
            return {"content": json.dumps({
                "summary": "已修改",
                "operations": [{"op": "update_node", "node_id": nid, "patch": {"content": "x"}, "reason": "r"}]},
                ensure_ascii=False), "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [
                    {"id": "A", "kind": "human_note", "label": "导数"},
                    {"id": "B", "kind": "human_note", "label": "极限"},
                 ], "edges": []},
                "把导数的定义改得更严谨一些",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json", self_check="off",
                focus_node_ids=["A"],
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["operations"][0]["id"], "A")

    def test_refusal_explained_accepts_empty_ops_without_retry(self):
        """F1: 目标不存在等合法拒绝（空操作+说明）不应触发强制重试。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {
                "content": '{"summary": "当前图里没有找到名为 H 的节点，未做任何修改；现有节点为导数、极限。", "operations": []}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "把 H 节点删掉，它超纲了",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://x", "api_key": ""},
                mode="auto",
                self_check="off",
            ))
        self.assertEqual(calls["n"], 1)
        self.assertEqual(result["status"], "no_ops")
        self.assertIn("没有找到", result["summary"])

    def test_lazy_empty_ops_still_triggers_retry(self):
        """无解释的空操作仍应被强制重试（防模型偷懒）。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {"content": '{"summary": "好的。", "operations": []}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "给导数补充内容",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://x", "api_key": ""},
                mode="auto",
                self_check="off",
                retries=1,
            ))
        self.assertEqual(calls["n"], 2)

    def test_bu_yiju_intent_retries_instead_of_fake_done(self):
        """T413：「在 X 节点里补一句」必须算改图意图，空操作要重试而不是放行假完成。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                return {
                    "content": '{"summary": "已在「动生电动势公式」里追加了说明。", "operations": []}',
                    "tool_calls": [],
                }
            return {
                "content": '{"summary": "已补入说明。", "operations": [{"op": "update_node", "node_id": "A", "patch": {"content": "L 指有效切割长度"}, "reason": "补一句"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "动生电动势公式"}], "edges": []},
                "在『动生电动势公式』节点里补一句：上式中的 L 指有效切割长度",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://x", "api_key": ""},
                mode="auto",
                self_check="off",
                retries=1,
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["operations"][0]["op"], "update_node")

    def test_bu_yiju_zero_ops_emits_visible_warning(self):
        """T413：重试后仍是假完成时，兜底警告必须可见。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "已在「动生电动势公式」里追加了说明。", "operations": []}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "动生电动势公式"}], "edges": []},
                "在『动生电动势公式』节点里补一句：上式中的 L 指有效切割长度",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://x", "api_key": ""},
                mode="auto",
                self_check="off",
                retries=0,
            ))
        self.assertTrue(any("没有提出任何操作" in str(w.get("reason") or "") for w in result.get("warnings") or []))

    def test_evaluate_empty_graph_short_circuits_without_model_call(self):
        """F1: 空图的评价阶段应零调用直接短路返回。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {"content": "{}", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [], "edges": []},
                "评价一下这个图",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://x", "api_key": ""},
                mode="auto",
                self_check="off",
            ))
        self.assertEqual(calls["n"], 0)
        self.assertNotEqual(result["status"], "error")
        self.assertEqual(result["operations"], [])

    def test_review_graph_uses_tool_calls(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            self.assertTrue(tools)
            return {
                "content": "删除超纲节点",
                "tool_calls": [
                    {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "H", "kind": "human_note", "label": "超纲内容"}], "edges": []},
                "把 H 删掉",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["operations"][0]["op"], "delete_node")
        self.assertEqual(result["operations"][0]["id"], "H")
        self.assertEqual(result["summary"], "删除超纲节点")

    def test_review_graph_falls_back_to_json_when_tools_rejected(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if tools:
                raise review_mod.HarnessError("模型返回 400: tools not supported")
            return {
                "content": '{"summary": "删除", "operations": [{"op": "delete_node", "id": "H", "reason": "超纲"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "H", "kind": "human_note", "label": "超纲内容"}], "edges": []},
                "把 H 删掉",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="auto",
                self_check="off",
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["operations"][0]["op"], "delete_node")

    def test_review_graph_rejects_eval_node_in_normal_phase(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "x", "operations": [{"op": "create_eval_node", "temp_id": "e", "target_node_id": "A", "suggestion": "改", "reason": "评价"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "整理层级",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                retries=0,
            ))
        self.assertEqual(result["status"], "parse_error")
        self.assertTrue(any("不能创建 AI 评价节点" in item.get("reason", "") for item in result["errors"]))


class HarnessToolsTest(unittest.TestCase):
    def test_build_tools_per_phase(self):
        from harness.tools import PHASE_TOOLS, READONLY_TOOL_NAMES, build_tools
        edit_tools = {"create_node", "update_node", "delete_node", "add_edge", "remove_edge", "update_edge"}
        # T93＋2026-10-03 智能化第二期＋2026-10-09 优化新路径六：normal/expand/
        # apply/preset 追加六只读工具（图查询三件套＋知识检索两件套＋graph_stats
        # 学习体检，先查再改）；coach（路径六第 2 档课程表体检）与 normal 同表；
        # 2026-10-25 方向 1（DSH 对照）：编辑相位再加 dry_run 试改自检
        from harness.tools import DRY_RUN_TOOL_NAME
        self.assertEqual(set(PHASE_TOOLS["normal"]), edit_tools | {DRY_RUN_TOOL_NAME} | set(READONLY_TOOL_NAMES))
        self.assertEqual(set(PHASE_TOOLS["coach"]), set(PHASE_TOOLS["normal"]))
        self.assertEqual(PHASE_TOOLS["evaluate"], ["create_eval_node"])
        self.assertNotIn("create_node", PHASE_TOOLS["apply"])
        self.assertIn(DRY_RUN_TOOL_NAME, PHASE_TOOLS["apply"])
        self.assertEqual(len(build_tools("normal")), 13)
        self.assertEqual(len(build_tools("coach")), 13)
        self.assertEqual(len(build_tools("evaluate")), 1)
        self.assertEqual(len(build_tools("apply")), 12)
        self.assertEqual(build_tools("resolve"), [])

    def test_parse_tool_calls_basic(self):
        from harness.tools import parse_tool_calls
        ops, errors = parse_tool_calls([
            {"function": {"name": "create_node", "arguments": '{"temp_id": "n_lim", "kind": "human_note", "label": "极限", "reason": "补全基础"}'}},
            {"function": {"name": "add_edge", "arguments": '{"from": "n_lim", "to": "A", "relation": "依赖", "reason": "导数需要极限"}'}},
            {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
            {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"label": "瞬时变化率"}, "reason": "更准确"}'}},
        ])
        self.assertEqual(errors, [])
        self.assertEqual([op["op"] for op in ops], ["create_node", "add_edge", "delete_node", "update_node"])
        self.assertEqual(ops[0]["temp_id"], "n_lim")
        self.assertEqual(ops[2]["id"], "H")
        self.assertEqual(ops[3]["id"], "A")
        self.assertEqual(ops[3]["patch"]["label"], "瞬时变化率")

    def test_parse_tool_calls_bad_arguments(self):
        from harness.tools import parse_tool_calls
        ops, errors = parse_tool_calls([
            {"function": {"name": "delete_node", "arguments": "{not json"}},
        ])
        self.assertEqual(ops, [])
        self.assertEqual(len(errors), 1)
        self.assertIn("不是合法 JSON", errors[0]["reason"])

    def test_parse_tool_calls_missing_required(self):
        from harness.tools import parse_tool_calls
        ops, errors = parse_tool_calls([
            {"function": {"name": "delete_node", "arguments": '{"node_id": "H"}'}},
        ])
        self.assertEqual(ops, [])
        self.assertEqual(len(errors), 1)
        self.assertIn("缺少必填参数", errors[0]["reason"])

    def test_parse_tool_calls_unknown_tool(self):
        from harness.tools import parse_tool_calls
        ops, errors = parse_tool_calls([
            {"function": {"name": "explode", "arguments": "{}"}},
        ])
        self.assertEqual(ops, [])
        self.assertEqual(len(errors), 1)
        self.assertIn("不支持的工具", errors[0]["reason"])


class HarnessToolBatchFallthroughTest(unittest.TestCase):
    """T236：工具批一错不全弃——末次尝试放行合法 ops，失败项降级 warnings。"""

    MODEL = {"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""}

    def test_last_attempt_applies_valid_ops_and_warns_failed_item(self):
        """一个坏 tool call 不再连坐整批：retries=0（末次即第一次）也要放行合法项。

        旧行为：任一项失败即 continue 整批重试，retries 耗尽后落 parse_error、
        operations: []——两个完全合法的 update_node 被[1,2,3]这个坏项带走。
        新行为：合法 ops 照常应用，坏项进 warnings（前端渲染 ⚠️、存历史）。
        """
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"label": "瞬时变化率"}, "reason": "更准确"}'}},
                    # 合法 JSON 但不是对象：repair_json 也救不回来，该项注定失败
                    {"function": {"name": "create_node", "arguments": "[1, 2, 3]"}},
                    {"function": {"name": "update_node", "arguments": '{"node_id": "B", "patch": {"content": "深入理解"}, "reason": "展开"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"},
                           {"id": "B", "kind": "human_note", "label": "极限"}], "edges": []},
                "把这两个知识点改准确些",
                model=self.MODEL,
                mode="tools",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(called["n"], 1)
        self.assertEqual(result["status"], "ok", result.get("errors"))
        self.assertEqual(result["errors"], [])
        self.assertEqual(len(result["operations"]), 2)
        nodes = {n["id"]: n for n in result["next_snapshot"]["nodes"]}
        self.assertEqual(nodes["A"]["label"], "瞬时变化率")
        self.assertEqual(nodes["B"]["content"], "深入理解")
        failed = [w for w in result["warnings"] if "工具调用解析失败" in str(w.get("reason") or "")]
        self.assertEqual(len(failed), 1)
        self.assertIn("create_node", failed[0]["reason"])

    def test_retryable_attempt_still_retries_whole_batch(self):
        """还有重试机会时仍旧整批重试——保留「JSON 被截断就重新生成干净批次」的好处。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                return {
                    "content": "",
                    "tool_calls": [
                        {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"label": "对"}, "reason": "r"}'}},
                        {"function": {"name": "create_node", "arguments": "[1, 2, 3]"}},
                    ],
                }
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"label": "对"}, "reason": "r"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "改准确些",
                model=self.MODEL,
                mode="tools",
                self_check="off",
                retries=2,
            ))
        self.assertEqual(calls["n"], 2, "首轮有坏项应整批重试，而不是就地放行")
        self.assertEqual(result["status"], "ok", result.get("errors"))
        self.assertEqual(
            [w for w in result["warnings"] if "工具调用解析失败" in str(w.get("reason") or "")],
            [], "重试成功了就不该留失败 warnings",
        )


class ToolResultClipTest(unittest.TestCase):
    """499b：工具结果回灌截断按结构截——模型收到的永远是合法 JSON，不再有半截。

    旧实现 `text[:4000] + "…（结果过长已截断）"` 把 json.dumps 的产物从中间切断，
    模型侧拿到的 tool 消息语法已断（read_skill 的半截 JSON 即此病）。修法：先试按
    结构截（列表丢尾条/字符串掐尾/字典递归分预算），截不动才退回老硬切。
    """

    def test_long_list_drops_tail_items_keeps_valid_json(self):
        import json
        from harness.review import _clip_tool_result_text, _TOOL_RESULT_CHARS
        payload = json.dumps(
            {"matches": [{"title": f"条目{i}", "excerpt": "内容" * 30} for i in range(200)],
             "count": 200, "total": 200}, ensure_ascii=False)
        assert len(payload) > _TOOL_RESULT_CHARS
        out = _clip_tool_result_text(payload, _TOOL_RESULT_CHARS)
        self.assertLessEqual(len(out), _TOOL_RESULT_CHARS)
        data = json.loads(out)  # 语法完整，能解析
        self.assertLess(len(data["matches"]), 200)
        self.assertIn("已截断", str(data["matches"][-1]))

    def test_long_string_field_clipped_with_marker(self):
        import json
        from harness.review import _clip_tool_result_text, _SKILL_TOOL_RESULT_CHARS
        payload = json.dumps({"ok": True, "chars": 50000, "body": "很" * 50000}, ensure_ascii=False)
        out = _clip_tool_result_text(payload, _SKILL_TOOL_RESULT_CHARS)
        self.assertLessEqual(len(out), _SKILL_TOOL_RESULT_CHARS)
        data = json.loads(out)
        self.assertTrue(data["ok"])  # 信封字段原样保留
        self.assertIn("已截断", data["body"])
        self.assertLess(len(data["body"]), 50000)

    def test_short_result_untouched(self):
        from harness.review import _clip_tool_result_text, _TOOL_RESULT_CHARS
        text = '{"ok": true}'
        self.assertEqual(_clip_tool_result_text(text, _TOOL_RESULT_CHARS), text)

    def test_non_json_falls_back_to_hard_cut(self):
        from harness.review import _clip_tool_result_text, _TOOL_RESULT_CHARS
        text = "x" * (_TOOL_RESULT_CHARS + 500)
        out = _clip_tool_result_text(text, _TOOL_RESULT_CHARS)
        self.assertTrue(out.startswith("x" * 10))
        self.assertIn("结果过长已截断", out)
        self.assertLessEqual(len(out), _TOOL_RESULT_CHARS + 20)


class OperationsLimitTest(unittest.TestCase):
    """T107（2026-10-03 销账）：单批操作数超上限不再静默截断。"""

    def _ops(self, count):
        return [
            {"op": "create_node", "temp_id": f"t{i}", "kind": "human_note",
             "label": f"节点{i}", "reason": "批量"}
            for i in range(count)
        ]

    def test_over_limit_records_error_and_truncates(self):
        from harness.core import MAX_OPERATIONS, build_next_snapshot, normalize_operations
        self.assertEqual(len(normalize_operations(self._ops(MAX_OPERATIONS + 5))), MAX_OPERATIONS)
        snapshot = {"nodes": [], "edges": []}
        result = build_next_snapshot(snapshot, self._ops(MAX_OPERATIONS + 5))
        self.assertEqual(len(result["operations"]), MAX_OPERATIONS)
        limit_errors = [e for e in result["errors"] if e.get("index") == "limit"]
        self.assertEqual(len(limit_errors), 1)
        self.assertIn("拆成下一批", limit_errors[0]["reason"])

    def test_at_limit_no_error(self):
        from harness.core import MAX_OPERATIONS, build_next_snapshot
        result = build_next_snapshot({"nodes": [], "edges": []}, self._ops(MAX_OPERATIONS))
        self.assertFalse([e for e in result["errors"] if e.get("index") == "limit"])


class HarnessStreamMeteringTest(unittest.TestCase):
    """2026-09-25 流式计量拍板：Φ 流式请求发 stream_options include_usage 拿
    计量帧；不认识的端点整请求 400 时剥掉重发一次（只牺牲计量帧，不牺牲对话）。
    此前流式 Φ 调用拿不到 usage，命中率统计缺 Φ 一角。"""

    def test_stream_options_downgrade_on_400(self):
        import asyncio
        import json as _json
        import httpx
        from harness import review as review_mod

        bodies = []

        def handler(request):
            body = _json.loads(request.content.decode())
            bodies.append(body)
            if "stream_options" in body:
                return httpx.Response(400, json={"error": "unknown field: stream_options"})
            sse = (
                'data: {"choices": [{"delta": {"content": "好"}}]}\n\n'
                'data: {"choices": [], "usage": {"prompt_tokens": 100, '
                '"prompt_cache_hit_tokens": 80, "completion_tokens": 5}}\n\n'
                "data: [DONE]\n\n"
            )
            return httpx.Response(200, content=sse,
                                  headers={"content-type": "text/event-stream"})

        async def run():
            client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            try:
                return await llm_runtime_mod._stream_chat_completions(
                    client, "https://x/v1/chat/completions", {},
                    {"stream_options": {"include_usage": True}}, None)
            finally:
                await client.aclose()

        message, usage = asyncio.run(run())
        self.assertEqual(len(bodies), 2, "400 后应剥掉 stream_options 重发一次")
        self.assertNotIn("stream_options", bodies[1])
        self.assertEqual(message.get("content"), "好")
        self.assertEqual((usage or {}).get("prompt_cache_hit_tokens"), 80,
                         "计量帧应被接住并随返回值带出")


class HarnessSessionBucketTest(unittest.TestCase):
    """Φ 分桶按会话（2026-10-01）：网关分桶（x-opencode-session 头）与计量
    sessionId 从进程级改为按 Φ 会话——api 层把 payload 里的 session_id 经
    harness_session_bucket 置入，_call_model 读取后消毒；非法/缺失回退进程级
    _HARNESS_SESSION_ID。同 Φ 会话落同桶保网关侧缓存亲和，跨会话不再互相挤占。"""

    MODEL = {"provider": "opencode", "model": "m",
             "base_url": "https://opencode.ai/zen/v1", "api_key": ""}

    def _call_model_with_bucket(self, raw_session=None):
        """raw_session 非 None 时经 harness_session_bucket 置桶（api 层同款），
        真调 _call_model（MockTransport 接上游），抓网关请求头与计量 sessionId。"""
        import asyncio
        import httpx
        import unittest.mock
        from harness import review as review_mod

        captured = {"headers": None, "usage_session": None}

        def handler(request):
            captured["headers"] = request.headers
            return httpx.Response(200, json={
                "choices": [{"message": {"content": "{\"summary\": \"好\", \"operations\": []}"}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2},
            })

        def fake_record_usage(provider, model, kind, session_id, usage, duration_ms=None, account_id=None, **kw):
            captured["usage_session"] = session_id
            captured["account_id"] = account_id
            return None

        async def run():
            client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            try:
                with unittest.mock.patch.object(
                    llm_runtime_mod.usage_stats, "record_usage", fake_record_usage
                ), unittest.mock.patch.object(
                    llm_runtime_mod, "get_http_client", lambda: client
                ):
                    if raw_session is None:
                        return await llm_runtime_mod._call_model(
                            [{"role": "user", "content": "hi"}], self.MODEL, 100)
                    with llm_runtime_mod.harness_session_bucket(raw_session):
                        return await llm_runtime_mod._call_model(
                            [{"role": "user", "content": "hi"}], self.MODEL, 100)
            finally:
                await client.aclose()

        asyncio.run(run())
        return captured

    def test_valid_session_lands_in_gateway_header_and_metering(self):
        captured = self._call_model_with_bucket("phi_123")
        self.assertEqual(captured["headers"].get("x-opencode-session"), "phi_123")
        self.assertEqual(captured["usage_session"], "phi_123")

    def test_missing_session_falls_back_to_process_id(self):
        from harness import review as review_mod

        captured = self._call_model_with_bucket(None)
        self.assertEqual(captured["headers"].get("x-opencode-session"),
                         llm_runtime_mod._HARNESS_SESSION_ID)
        self.assertEqual(captured["usage_session"], llm_runtime_mod._HARNESS_SESSION_ID)

    def test_invalid_session_maps_to_deterministic_bucket(self):
        # L5-33：非法/超长会话键不再回退进程级 PID 桶（防跨会话共享缓存桶），
        # 改走确定性哈希键且网关头与计量 sessionId 同源
        captured = self._call_model_with_bucket("bad session!")
        key = captured["headers"].get("x-opencode-session")
        self.assertNotEqual(key, llm_runtime_mod._HARNESS_SESSION_ID)
        self.assertRegex(key, r"^[A-Za-z0-9_-]{1,64}$")
        self.assertEqual(captured["usage_session"], key)

    def test_session_key_sanitizer(self):
        import re as _re

        self.assertEqual(llm_runtime_mod._harness_session_key("phi_123"), "phi_123")
        self.assertEqual(llm_runtime_mod._harness_session_key("A-b_9"), "A-b_9")
        self.assertEqual(llm_runtime_mod._harness_session_key("x" * 64), "x" * 64)
        self.assertEqual(llm_runtime_mod._harness_session_key(""), llm_runtime_mod._HARNESS_SESSION_ID)
        self.assertEqual(llm_runtime_mod._harness_session_key(None), llm_runtime_mod._HARNESS_SESSION_ID)
        for raw in ("bad session!", "x" * 65, "y" * 65):
            key = llm_runtime_mod._harness_session_key(raw)
            self.assertTrue(_re.fullmatch(r"[A-Za-z0-9_-]{1,64}", key), key)
            self.assertEqual(key, llm_runtime_mod._harness_session_key(raw))
            self.assertNotEqual(key, llm_runtime_mod._HARNESS_SESSION_ID)
        self.assertNotEqual(llm_runtime_mod._harness_session_key("x" * 65),
                            llm_runtime_mod._harness_session_key("y" * 65))

    def test_api_routes_thread_session_id_into_bucket(self):
        """graph_review / graph_resolve 都把 payload 的 session_id 置入分桶键；
        缺失时回退进程级 id。在 _call_model 桩内读键（api 置桶 → review 层可读）。
        T253（2026-10-19）：事件写盘重定向到临时目录并标记 test——这条测试用的
        phi_api/phi_api2 会话此前每次跑套件都往真实 logs/harness_events 追假模型
        "m" 事件（记分牌 159 条里 156 条测试流量的直接来源），从此不再污染。"""
        import tempfile
        import unittest.mock
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from harness import events as events_mod
        from harness import review as review_mod
        from harness.api import router

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["bucket"] = llm_runtime_mod._harness_session_key(
                llm_runtime_mod._HARNESS_SESSION_KEY.get())
            return {"content": "{\"summary\": \"好\", \"operations\": []}", "tool_calls": []}

        with tempfile.TemporaryDirectory() as tmp:
            original_dir = events_mod._EVENTS_DIR
            original_env = events_mod.event_env()
            events_mod.set_events_dir(tmp)
            events_mod.set_event_env("test")
            try:
                app = FastAPI()
                app.include_router(router, prefix="/api/harness")
                client = TestClient(app)
                snapshot = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []}
                with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
                    resp = client.post("/api/harness/graph/review", json={
                        "snapshot": snapshot, "instruction": "评价一下", "session_id": "phi_api",
                        "model": self.MODEL, "mode": "json", "self_check": "off",
                    })
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(captured.get("bucket"), "phi_api")
                    captured.clear()
                    resp = client.post("/api/harness/graph/review", json={
                        "snapshot": snapshot, "instruction": "评价一下",
                        "model": self.MODEL, "mode": "json", "self_check": "off",
                    })
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(captured.get("bucket"), llm_runtime_mod._HARNESS_SESSION_ID)
                    captured.clear()
                    resp = client.post("/api/harness/graph/resolve", json={
                        "snapshot": snapshot, "instruction": "改一下A", "session_id": "phi_api2",
                        "model": self.MODEL,
                    })
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(captured.get("bucket"), "phi_api2")
            finally:
                events_mod.set_events_dir(original_dir)
                events_mod.set_event_env(original_env)


if __name__ == '__main__':
    unittest.main()
