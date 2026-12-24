"""Unit tests for harness undo, full undo, contextual undo, and short-instruction gates."""

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from harness.core import build_next_snapshot, normalize_snapshot


class HarnessUndoTest(unittest.TestCase):
    def _apply(self, snapshot, ops):
        from harness.core import build_next_snapshot

        return build_next_snapshot(snapshot, ops)

    def test_undo_roundtrip_restores_snapshot(self):
        from harness.core import build_inverse_ops, normalize_snapshot

        before = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "原内容", "formula": ""},
                {"id": "B", "kind": "human_note", "label": "极限", "content": "极限内容", "formula": ""},
            ],
            "edges": [
                {"key": "B:out-0->A:in-0", "from": "B", "to": "A", "relation": "依赖"},
            ],
        }
        ops = [
            {"op": "update_node", "id": "A", "patch": {"content": "新内容"}, "reason": "修改"},
            {"op": "create_node", "temp_id": "n1", "kind": "module", "module_key": "physics", "label": "物理视角", "content": "物理", "reason": "新增"},
            {"op": "add_edge", "from": "A", "to": "n1", "relation": "物理意义", "reason": "连线"},
            {"op": "delete_node", "id": "B", "reason": "删除"},
        ]
        applied = self._apply(before, ops)
        self.assertEqual(applied["status"], "ok", applied["errors"])
        inverse = build_inverse_ops(before, applied["operations"])
        restored = self._apply(applied["next_snapshot"], inverse)
        self.assertEqual(restored["status"], "ok", restored["errors"])
        from harness.core import normalize_snapshot

        def semantic(s):
            nodes = sorted(
                [
                    {
                        "id": n.get("id"),
                        "kind": n.get("kind"),
                        "label": n.get("label"),
                        "content": n.get("content"),
                        "formula": n.get("formula"),
                        "module_key": n.get("module_key"),
                    }
                    for n in s["nodes"]
                ],
                key=lambda n: n["id"],
            )
            edges = sorted(
                [
                    {
                        "key": e.get("key"),
                        "from": e.get("from"),
                        "to": e.get("to"),
                        "relation": e.get("relation"),
                        "label": e.get("label"),
                    }
                    for e in s["edges"]
                ],
                key=lambda e: e["key"],
            )
            return {"nodes": nodes, "edges": edges}

        self.assertEqual(semantic(restored["next_snapshot"]), semantic(normalize_snapshot(before)))

    # 步骤 1（2026-12-11 计划）：撤销只回滚「实际生效的操作」。前端
    # _applyOneHarnessOp 会把输入口顺延后的 edge_key 回写、把重复/无目标的条目标
    # skipped 且不进列表；后端这一侧负责「吃这份生效 op 列表」时删对有。
    def test_undo_uses_rebased_edge_key_from_applied_op(self):
        from harness.core import build_inverse_ops, build_next_snapshot

        before = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "M", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [{"key": "A:out-0->M:in-0", "from": "A", "to": "M",
                       "fromPort": "out-0", "toPort": "in-0"}],
        }
        # 前端应用结果：in-0 已占用 → 顺延到 in-1，edge_key 同步回写
        applied_op = {"op": "add_edge", "from": "A", "to": "M", "fromPort": "out-0",
                      "toPort": "in-1", "edge_key": "A:out-0->M:in-1",
                      "relation": "物理意义", "reason": "连线"}
        applied = build_next_snapshot(before, [applied_op])
        self.assertEqual(applied.get("errors", []), [])
        current = applied["next_snapshot"]
        inverse = build_inverse_ops(before, [applied_op], current)
        self.assertEqual([op["op"] for op in inverse], ["remove_edge"])
        self.assertEqual(inverse[0]["edge_key"], "A:out-0->M:in-1")
        restored = build_next_snapshot(current, inverse)
        self.assertEqual(restored.get("errors", []), [])
        keys = [edge["key"] for edge in restored["next_snapshot"]["edges"]]
        # 顺延那条消失，原有 in-0 那条不动（旧实现会报「连线不存在」/删错口）
        self.assertEqual(keys, ["A:out-0->M:in-0"])

    def test_undo_of_skipped_duplicate_keeps_original_edge(self):
        from harness.core import build_inverse_ops, build_next_snapshot

        before = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "human_note", "label": "极限"},
            ],
            "edges": [{"key": "A:out-0->B:in-0", "from": "A", "to": "B",
                       "fromPort": "out-0", "toPort": "in-0"}],
        }
        # 重复边在前端被标 skipped → 生效 op 列表为空 → 逆操作为空，图原样
        inverse = build_inverse_ops(before, [], before)
        self.assertEqual(inverse, [])
        untouched = build_next_snapshot(before, inverse)
        keys = [edge["key"] for edge in untouched["next_snapshot"]["edges"]]
        self.assertEqual(keys, ["A:out-0->B:in-0"])
        # 反面取证：若仍按「模型请求的操作」回滚，这条原有边会被删掉（P1 的误删）
        naive = build_inverse_ops(before, [{"op": "add_edge", "from": "A", "to": "B",
                                           "fromPort": "out-0", "toPort": "in-0"}], before)
        self.assertEqual([op["edge_key"] for op in naive], ["A:out-0->B:in-0"])

    def test_undo_of_skipped_missing_target_is_noop(self):
        from harness.core import UndoRestoreError, build_inverse_ops

        before = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []}
        # 目标不存在 → 前端 skipped，不追求逆；空列表不抛错也不再生成恢复操作
        self.assertEqual(build_inverse_ops(before, [], before), [])
        # 反面取证：把「没生效的 op」当生效上报会抛 UndoRestoreError（用户看到「撤销失败」）
        with self.assertRaises(UndoRestoreError):
            build_inverse_ops(before, [{"op": "update_node", "id": "ghost",
                                        "patch": {"content": "x"}}], before)

    def test_undo_detected_in_review_graph_without_model_call(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "不应被调用", "tool_calls": []}

        before = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "原"}], "edges": []}
        after = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "新"}], "edges": []}
        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                after,
                "撤销刚才的修改",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                previous_snapshot=before,
                previous_ops=[{"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"}],
            ))
        self.assertEqual(called["n"], 0)
        self.assertEqual(result["status"], "undo")
        self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "原")

    def test_clarify_passthrough(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"clarify": {"question": "想改哪个节点？", "options": ["导数", "极限"]}}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "帮我改一下这个",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "clarify")
        # T263：clarify 归一化成 questions[]（旧单问载荷走兼容通道）
        self.assertEqual(result["clarify"]["questions"][0]["question"], "想改哪个节点？")
        self.assertEqual(result["clarify"]["questions"][0]["options"], ["导数", "极限"])

    def test_history_block_injected_into_messages(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["user_content"] = messages[-1]["content"]
            return {"content": "明白了", "tool_calls": []}

        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "再深入一点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                history=[
                    {"role": "user", "instruction": "给导数加物理视角"},
                    {"role": "assistant", "summary": "已新增物理视角", "operations": [{"op": "create_node", "temp_id": "n1", "label": "物理视角"}]},
                ],
            ))
        self.assertIn("此前多轮编辑历史", captured["user_content"])
        self.assertIn("给导数加物理视角", captured["user_content"])


class HarnessFullUndoTest(unittest.TestCase):
    def test_full_undo_uses_cumulative_ops(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        initial = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "原"},
                {"id": "B", "kind": "human_note", "label": "极限", "content": "极限内容"},
            ],
            "edges": [],
        }
        after_all = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "新"},
                {"id": "B", "kind": "human_note", "label": "极限的定义", "content": "极限内容"},
                {"id": "M", "kind": "module", "module_key": "math", "label": "数学视角", "content": "数学"},
            ],
            "edges": [],
        }
        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                after_all,
                "把刚才所有修改全部撤销",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                previous_snapshot={"nodes": [{"id": "B", "kind": "human_note", "label": "极限", "content": "极限内容"}], "edges": []},
                previous_ops=[{"op": "update_node", "id": "B", "patch": {"label": "极限的定义"}, "reason": "改名"}],
                initial_snapshot=initial,
                all_previous_ops=[
                    {"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"},
                    {"op": "create_node", "temp_id": "n_m", "kind": "module", "module_key": "math", "label": "数学视角", "content": "数学", "reason": "新增"},
                    {"op": "update_node", "id": "B", "patch": {"label": "极限的定义"}, "reason": "改名"},
                ],
            ))
        self.assertEqual(called["n"], 0)
        self.assertEqual(result["status"], "undo")
        ids = [n["id"] for n in result["next_snapshot"]["nodes"]]
        self.assertNotIn("M", ids)
        self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "原")
        self.assertEqual(result["next_snapshot"]["nodes"][1]["label"], "极限")

    def test_long_undo_history_keeps_newest_not_oldest(self):
        """T235：撤销历史超 80 条时切「最新 80 条」回滚，而不是最旧。

        旧行为 normalize_operations 留头截断会把最新改动整段留下、只回滚最早的
        改动——「撤销全部」语义拧反，且无任何提示。构造 90 个节点各一条
        update_node（旧→新），逆操作 1:1 展开不触限：断言最旧 10 步对应的节点
        保持「新」，其余 80 个回到「原」，summary 明示只回滚了最近 80 条。
        """
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        total = 90
        initial = {"nodes": [{"id": f"A{i}", "kind": "human_note", "label": f"节点{i}", "content": f"原{i}"} for i in range(total)], "edges": []}
        after_all = {"nodes": [{"id": f"A{i}", "kind": "human_note", "label": f"节点{i}", "content": f"新{i}"} for i in range(total)], "edges": []}
        ops = [{"op": "update_node", "id": f"A{i}", "patch": {"content": f"新{i}"}, "reason": "修改"} for i in range(total)]
        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                after_all,
                "把刚才所有修改全部撤销",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                previous_snapshot=None,
                previous_ops=[],
                initial_snapshot=initial,
                all_previous_ops=ops,
            ))
        self.assertEqual(called["n"], 0, "确定性撤销不调模型")
        self.assertEqual(result["status"], "undo", result.get("summary"))
        self.assertIn("仅回滚最近", result["summary"], "超上限要如实说明只回滚了最近 N 条")
        self.assertNotIn("未收到完整操作历史", result["summary"])
        contents = {n["id"]: n["content"] for n in result["next_snapshot"]["nodes"]}
        for i in range(total):
            expected = f"新{i}" if i < 10 else f"原{i}"
            self.assertEqual(
                contents[f"A{i}"], expected,
                f"A{i}：{'最旧 10 步应保留生效' if i < 10 else '最近 80 步应被回滚'}",
            )

    def test_normal_phase_edit_intent_retries_when_no_ops(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                return {"content": "链式法则是复合函数求导的规则……", "tool_calls": []}
            return {
                "content": '{"summary": "新增", "operations": [{"op": "create_node", "temp_id": "n1", "kind": "human_note", "label": "链式法则", "reason": "新增"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "新增知识点：链式法则",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=1,
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["operations"][0]["op"], "create_node")


class HarnessContextualUndoTest(unittest.TestCase):
    """第三轮：上下文反悔——自然措辞识别、选择性撤销跨历史、边联动过滤。"""

    def test_undo_intent_new_phrases(self):
        from harness.review import _detect_undo_intent

        for phrase in ("我觉得还是改回去比较好", "把刚才加的固有频率撤掉", "这个改动不要了", "刚加的模块撤了"):
            self.assertTrue(_detect_undo_intent(phrase), phrase)
        for phrase in ("把极限节点改一下", "给导数加一个物理视角", "新增知识点：链式法则"):
            self.assertFalse(_detect_undo_intent(phrase), phrase)

    def test_undo_scope_classification(self):
        from harness.review import _undo_scope

        self.assertEqual(_undo_scope("把刚才所有修改全部撤销", []), "full")
        self.assertEqual(_undo_scope("把所有修改全部撤销，回到最初", []), "full")
        self.assertEqual(_undo_scope("刚才简谐运动那边的改动不要了，恢复原样，导数那边保留", ["m1-phy"]), "targeted")
        self.assertEqual(_undo_scope("我觉得还是改回去比较好", ["m1-phy"]), "targeted")
        self.assertEqual(_undo_scope("把刚才加的固有频率撤掉", ["hn_1"]), "targeted")
        self.assertEqual(_undo_scope("撤销刚才的修改", ["A"]), "last")
        self.assertEqual(_undo_scope("撤销刚才的修改", []), "last")

    def test_filter_inverse_keeps_edges_touching_target(self):
        from harness.review import _filter_inverse_by_targets

        inverse = [
            {"op": "remove_edge", "edge_key": "A:out-0->M:in-0", "reason": "撤销"},
            {"op": "delete_node", "id": "M", "reason": "撤销"},
        ]
        current = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数"}, {"id": "M", "kind": "human_note", "label": "固有频率"}],
            "edges": [{"key": "A:out-0->M:in-0", "from": "A", "to": "M", "relation": "导出"}],
        }
        kept = _filter_inverse_by_targets(inverse, ["M"], current)
        self.assertEqual([op["op"] for op in kept], ["remove_edge", "delete_node"])

    def test_targeted_undo_reverts_only_focus_across_history(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        initial = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "原"},
                {"id": "B", "kind": "human_note", "label": "极限", "content": "极限内容"},
            ],
            "edges": [],
        }
        after_all = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "新"},
                {"id": "B", "kind": "human_note", "label": "极限的定义", "content": "极限内容"},
            ],
            "edges": [],
        }
        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                after_all,
                "刚才 A 那边的改动不要了，恢复原样，B 保留",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                focus_node_ids=["A"],
                previous_snapshot={"nodes": [{"id": "B", "kind": "human_note", "label": "极限的定义", "content": "极限内容"}], "edges": []},
                previous_ops=[{"op": "update_node", "id": "B", "patch": {"label": "极限的定义"}, "reason": "改名"}],
                initial_snapshot=initial,
                all_previous_ops=[
                    {"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"},
                    {"op": "update_node", "id": "B", "patch": {"label": "极限的定义"}, "reason": "改名"},
                ],
            ))
        self.assertEqual(called["n"], 0)
        self.assertEqual(result["status"], "undo")
        nodes = {n["id"]: n for n in result["next_snapshot"]["nodes"]}
        self.assertEqual(nodes["A"]["content"], "原")
        self.assertEqual(nodes["B"]["label"], "极限的定义")

    def test_targeted_undo_created_node_with_edge(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        initial = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "原"}],
            "edges": [],
        }
        after_all = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "原"},
                {"id": "M", "kind": "human_note", "label": "固有频率", "content": "系统自由振动的频率"},
            ],
            "edges": [
                {"key": "A:out-0->M:in-0", "from": "A", "to": "M", "relation": "导出"},
            ],
        }
        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                after_all,
                "把刚才加的固有频率撤掉",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                focus_node_ids=["M"],
                previous_snapshot=initial,
                previous_ops=[
                    {"op": "create_node", "temp_id": "n_freq", "assigned_id": "M", "kind": "human_note", "label": "固有频率", "content": "系统自由振动的频率", "reason": "新增"},
                    {"op": "add_edge", "from": "A", "to": "M", "relation": "导出", "edge_key": "A:out-0->M:in-0", "reason": "连线"},
                ],
                initial_snapshot=initial,
                all_previous_ops=[
                    {"op": "create_node", "temp_id": "n_freq", "assigned_id": "M", "kind": "human_note", "label": "固有频率", "content": "系统自由振动的频率", "reason": "新增"},
                    {"op": "add_edge", "from": "A", "to": "M", "relation": "导出", "edge_key": "A:out-0->M:in-0", "reason": "连线"},
                ],
            ))
        self.assertEqual(called["n"], 0)
        self.assertEqual(result["status"], "undo")
        self.assertEqual([n["id"] for n in result["next_snapshot"]["nodes"]], ["A"])
        self.assertEqual(result["next_snapshot"]["edges"], [])


class HarnessUndoShortInstructionGateTest(unittest.TestCase):
    """T226：确定性撤销的短指令门槛 + 部分失败的 status 语义。

    背景：UNDO_HINTS 是宽泛子串匹配，「这个公式不要了，删掉它」这类**复合编辑
    指令**误命中撤销词 → 图被确定性回滚、summary 谎报「已撤销上一步修改」；
    且 build_next_snapshot 带回 errors 时 status 仍被无条件盖成 undo。修法：
    review.py:1018 处给撤销意图加「指令足够短/指回上一步」门槛、review.py:1060
    处 errors 非空时报 error。桩姿势与同文件其它撤销测试一致（patch
    review_mod._call_model 计数）。
    """

    MODEL = {"provider": "opencode", "model": "mimo-v2.5-free",
             "base_url": "https://opencode.ai/zen/v1", "api_key": ""}
    BEFORE = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "原"}], "edges": []}
    AFTER = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "新"}], "edges": []}
    PREV_OPS = [{"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"}]

    def _run(self, instruction, previous_ops=None, previous_snapshot=None, snapshot=None, **kw):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        with unittest.mock.patch.object(review_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                self.AFTER if snapshot is None else snapshot,
                instruction,
                model=self.MODEL,
                mode="tools",
                self_check="off",
                retries=0,
                previous_ops=self.PREV_OPS if previous_ops is None else previous_ops,
                previous_snapshot=self.BEFORE if previous_snapshot is None else previous_snapshot,
                **kw,
            ))
        return result, called

    def test_gate_counts_short_undo_phrases(self):
        from harness.review import _is_unambiguous_undo

        for phrase in ("撤销", "撤销上一步", "不要了", "恢复", "回退一下",
                       "撤销刚才的修改", "撤销刚才的修改，恢复原样",
                       "把刚才所有修改全部撤销", "把刚才加的固有频率撤掉"):
            self.assertTrue(_is_unambiguous_undo(phrase), phrase)
        for phrase in ("这个公式不要了，删掉它", "把公式恢复成正确写法", "", "   "):
            self.assertFalse(_is_unambiguous_undo(phrase), phrase)

    def test_compound_edit_instructions_no_longer_roll_back_deterministically(self):
        """复合编辑指令（撤销词只是从句里的附带说法）必须改走模型路径（T226）。"""
        for instruction in ("这个公式不要了，删掉它", "把公式恢复成正确写法"):
            with self.subTest(instruction=instruction):
                result, called = self._run(instruction)
                self.assertGreaterEqual(called["n"], 1, "应到达模型路径，而不是确定性回滚")
                self.assertNotEqual(result["status"], "undo")
                self.assertEqual(
                    result["next_snapshot"]["nodes"][0]["content"], "新",
                    "不得把图反向回滚成撤销前",
                )

    def test_short_undo_instructions_still_skip_model(self):
        """短小的明确撤销指令零模型调用、直接回滚（命中即不调模型的拍板原样保留）。"""
        for instruction in ("撤销", "撤销上一步", "不要了", "恢复", "回退一下"):
            with self.subTest(instruction=instruction):
                result, called = self._run(instruction)
                self.assertEqual(called["n"], 0, "短明确的撤销指令必须不调模型")
                self.assertEqual(result["status"], "undo")
                self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "原")

    def test_mode_phases_never_roll_back_deterministically(self):
        """模式相位不吃确定性撤销短路（488：forge 2026-11-18，chat/preset 2026-11-19）。

        答疑/创造/技能工坊都是显式锁定的模式通道，用户在里面说「撤销/不要了」指的是
        本模式产物（聊到的内容/草稿/技能稿），不是画布上那批图操作——短路会把上一批
        编辑误回滚。三个相位都必须到达模型路径（called ≥ 1）且不产生 undo 结果。
        """
        for phase in ("chat", "preset", "forge"):
            with self.subTest(phase=phase):
                result, called = self._run("撤销", phase=phase)
                self.assertGreaterEqual(called["n"], 1, f"{phase} 相位应交给模型，不做确定性回滚")
                self.assertNotEqual(result["status"], "undo")
                self.assertNotEqual(result.get("phase"), "undo")

    def test_composer_button_instruction_stays_deterministic(self):
        """前端「↩ 撤销上一条」按钮实发文案（harness-run.js undoLastHarnessEdit）：

        「撤销刚才的修改，恢复原样」——12 字符，比误报示例「把公式恢复成正确写法」
        （10 字符）还长，任何纯长度阈值都无法放行它又分流误报；靠「明确指回上一步」
        豁免留在确定性路径（T226）。这条用例钉住主撤销入口不回归。
        """
        result, called = self._run("撤销刚才的修改，恢复原样")
        self.assertEqual(called["n"], 0)
        self.assertEqual(result["status"], "undo")
        self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "原")

    def test_undo_partial_failure_reports_error_not_undo(self):
        """build_next_snapshot 部分失败（errors 非空）时 status 不得盖成 undo（T226）。

        构造：delete_node 的逆 = restore_node + 每条入射边一条 add_edge——删两个各带
        40 条边的节点 → 82 条逆操作，超过 MAX_OPERATIONS=80 → build_next_snapshot
        记 1 条 limit error、前 80 条生效（status 本是 partial）。后端必须如实报
        error 与失败项数。注意不能靠 previous_ops 条数超限：normalize_operations
        会先把入参截到 80，逆操作永远碰不到上限。
        """
        neighbors = 40
        before = {"nodes": [
            {"id": "A", "kind": "human_note", "label": "甲", "content": "a"},
            {"id": "B", "kind": "human_note", "label": "乙", "content": "b"},
        ] + [{"id": f"n{i}", "kind": "human_note", "label": f"邻{i}", "content": "c"}
             for i in range(neighbors)],
            "edges": [{"key": f"A:out-0->n{i}:in-0", "from": "A", "to": f"n{i}"}
                      for i in range(neighbors)] +
                     [{"key": f"B:out-0->n{i}:in-0", "from": "B", "to": f"n{i}"}
                      for i in range(neighbors)]}
        ops = [{"op": "delete_node", "id": "A", "reason": "删除"},
               {"op": "delete_node", "id": "B", "reason": "删除"}]
        after = {"nodes": before["nodes"][2:], "edges": []}
        result, called = self._run(
            "撤销", previous_ops=ops, previous_snapshot=before, snapshot=after,
        )
        self.assertEqual(called["n"], 0, "撤销路径不调模型")
        self.assertEqual(result["status"], "error", result.get("summary"))
        self.assertIn("撤销未完全成功：1 项失败", result["summary"])
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("上限", result["errors"][0]["reason"])
        # T235：撤销语境的 limit error 必须重写——原文案「请把剩余修改拆成下一批指令」
        # 是编辑语境建议，撤销没有下一批；改为告知「画布未应用、可再次撤销逐步回滚」。
        self.assertNotIn("拆成下一批指令", result["errors"][0]["reason"])
        self.assertIn("未应用", result["errors"][0]["reason"])
        self.assertEqual(len(result["operations"]), 80)
        restored = {nd["id"] for nd in result["next_snapshot"]["nodes"]}
        self.assertIn("A", restored)
        self.assertIn("B", restored)


if __name__ == '__main__':
    unittest.main()
