"""Unit tests for harness core snapshot, conflict, search, compress, and expand logic."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import build_next_snapshot, diff_snapshots, normalize_snapshot
from harness.json_utils import extract_json
from harness.prompts import (
    _level_requirement,
    _pedagogy_suffix,
    PEDAGOGY_SUFFIX_MARKER,
    build_evaluate_messages,
    build_expand_messages,
)
from harness.review import _cleanup_remaining_eval_nodes, _detect_phase


class HarnessCoreTest(unittest.TestCase):
    def setUp(self):
        self.snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "human_note", "label": "函数"},
            ],
            "edges": [
                {"key": "B:out-0->A:in-0", "from": "B", "to": "A", "relation": "依赖"},
            ],
        }

    def test_create_node_and_add_edge(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {
                    "op": "create_node",
                    "temp_id": "n_limit",
                    "kind": "human_note",
                    "label": "极限",
                    "content": "趋近过程",
                    "reason": "补全基础",
                },
                {
                    "op": "add_edge",
                    "from": "n_limit",
                    "to": "A",
                    "relation": "依赖",
                    "reason": "导数需要极限",
                },
            ],
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(len(result["operations"]), 2)
        self.assertEqual(len(result["next_snapshot"]["nodes"]), 3)
        self.assertEqual(len(result["next_snapshot"]["edges"]), 2)
        created = result["operations"][0]
        self.assertTrue(created.get("assigned_id"))
        self.assertNotEqual(created["assigned_id"], "n_limit")
        edge_op = result["operations"][1]
        self.assertEqual(edge_op["from"], created["assigned_id"])
        self.assertEqual(edge_op["to"], "A")

    def test_delete_node_cascades_edges(self):
        result = build_next_snapshot(
            self.snapshot,
            [{"op": "delete_node", "id": "A", "reason": "删除错误节点"}],
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual([node["id"] for node in result["next_snapshot"]["nodes"]], ["B"])
        self.assertEqual(result["next_snapshot"]["edges"], [])

    def test_invalid_operation_is_skipped(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {"op": "delete_node", "id": "missing", "reason": "不存在"},
                {"op": "update_node", "id": "A", "patch": {"label": "瞬时变化率"}, "reason": "更准确"},
            ],
        )
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["operations"]), 1)
        self.assertEqual(len(result["errors"]), 1)

    def test_read_only_node_cannot_be_updated(self):
        snapshot = {
            "nodes": [
                {"id": "AI", "kind": "answer", "label": "AI 回答", "read_only": True},
            ],
            "edges": [],
        }
        result = build_next_snapshot(
            snapshot,
            [{"op": "update_node", "id": "AI", "patch": {"label": "改了"}, "reason": "测试"}],
        )
        self.assertEqual(result["status"], "invalid")

    def test_create_module_node_with_module_key(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {
                    "op": "create_node",
                    "temp_id": "n_physics",
                    "kind": "module",
                    "module_key": "physics",
                    "label": "物理视角",
                    "content": "用物理场景解释",
                    "reason": "用户要求补充物理视角",
                }
            ],
        )
        self.assertEqual(result["status"], "ok")
        created = result["next_snapshot"]["nodes"][-1]
        self.assertEqual(created["kind"], "module")
        self.assertEqual(created["module_key"], "physics")

    def test_reject_invalid_module_key(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {
                    "op": "create_node",
                    "temp_id": "n_bad",
                    "kind": "module",
                    "module_key": "not_a_module",
                    "label": "坏模块",
                    "reason": "测试非法模块类型",
                }
            ],
        )
        self.assertEqual(result["status"], "invalid")

    def test_create_eval_node_builds_node_and_edge(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {
                    "op": "create_eval_node",
                    "temp_id": "eval_A",
                    "target_node_id": "A",
                    "suggestion": "把标题改为瞬时变化率",
                    "priority": "high",
                    "reason": "当前表述不够准确",
                }
            ],
        )
        self.assertEqual(result["status"], "ok")
        eval_node = result["next_snapshot"]["nodes"][-1]
        self.assertEqual(eval_node["kind"], "ai_eval")
        self.assertEqual(eval_node["target_node_id"], "A")
        self.assertEqual(len(result["next_snapshot"]["edges"]), 2)
        eval_op = result["operations"][0]
        self.assertTrue(eval_op["assigned_id"])
        self.assertEqual(eval_op["edge_key"], "A:out-0->" + eval_op["assigned_id"] + ":in-0")

    def test_create_eval_node_rejects_missing_target(self):
        result = build_next_snapshot(
            self.snapshot,
            [
                {
                    "op": "create_eval_node",
                    "temp_id": "eval_missing",
                    "target_node_id": "missing",
                    "suggestion": "不存在",
                    "reason": "测试非法目标",
                }
            ],
        )
        self.assertEqual(result["status"], "invalid")

    def test_apply_phase_cleanup_removes_eval_nodes(self):
        original = normalize_snapshot(self.snapshot)
        evaluated = build_next_snapshot(
            original,
            [
                {
                    "op": "create_eval_node",
                    "temp_id": "eval_A",
                    "target_node_id": "A",
                    "suggestion": "改为瞬时变化率",
                    "reason": "生成评价",
                }
            ],
        )
        cleaned = _cleanup_remaining_eval_nodes(evaluated, original)
        self.assertFalse(any(node["kind"] == "ai_eval" for node in cleaned["next_snapshot"]["nodes"]))
        self.assertTrue(any(op["op"] == "delete_node" for op in cleaned["operations"]))


    def test_detect_phase_modify_intent_is_normal(self):
        self.assertEqual(
            _detect_phase("normal", "修改这个回答", {"nodes": [], "edges": []}),
            "normal",
        )
        self.assertEqual(
            _detect_phase("normal", "改进一下这个回答", {"nodes": [], "edges": []}),
            "normal",
        )
        self.assertEqual(
            _detect_phase("normal", "哪里需要改进", {"nodes": [], "edges": []}),
            "evaluate",
        )

    def test_detect_phase_evaluate_still_works(self):
        self.assertEqual(
            _detect_phase("normal", "评价并修改这个回答", {"nodes": [], "edges": []}),
            "evaluate",
        )
    def test_detect_phase_from_instruction(self):
        self.assertEqual(
            _detect_phase("normal", "帮我评价这张图", {"nodes": [], "edges": []}),
            "evaluate",
        )
        with_eval = {
            "nodes": [{"id": "E", "kind": "ai_eval", "label": "建议"}],
            "edges": [],
        }
        self.assertEqual(
            _detect_phase("normal", "应用建议", with_eval),
            "apply",
        )
        self.assertEqual(
            _detect_phase("normal", "整理层级", with_eval),
            "normal",
        )

    def test_evaluate_prompt_includes_phymathia_standards_and_level(self):
        messages = build_evaluate_messages(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            "评价我对导数的理解",
            context="PhyMathia 系统上下文",
            level="middle",
            focus_node_ids=["A"],
        )
        system_text = messages[0]["content"]
        user_text = messages[-1]["content"]
        self.assertIn("PhyMathia 评价标准", system_text)
        # harness 前缀缓存拍板（2026-10-01）：难度后置出 system，落在末条 user 尾部
        self.assertNotIn("当前难度", system_text)
        self.assertIn("PhyMathia 系统上下文", system_text)
        self.assertIn("用户重点指定的节点", user_text)
        # T613：末尾是带固定标记的讲解方式块。style 缺省（""）时只拼门槛一段——
        # 空段省略，绝不拼空壳（与主聊天 build_pedagogy_suffix 同口径）
        self.assertTrue(
            user_text.endswith(_level_requirement("middle")),
            "讲解方式块必须落在末条 user 消息尾部",
        )
        self.assertIn(PEDAGOGY_SUFFIX_MARKER, user_text)
        self.assertNotIn("当前回应风格", user_text)

    def test_diff_reports_add_update_delete(self):
        after = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "瞬时变化率"},
                {"id": "C", "kind": "human_note", "label": "极限"},
            ],
            "edges": [],
        }
        diff = diff_snapshots(self.snapshot, after)
        kinds = {item["type"] for item in diff}
        self.assertIn("update_node", kinds)
        self.assertIn("add_node", kinds)
        self.assertIn("delete_node", kinds)

    def test_normalize_snapshot_filters_bad_rows(self):
        normalized = normalize_snapshot(
            {
                "nodes": [
                    {"id": "ok", "kind": "human_note", "label": "正常"},
                    {"id": "", "kind": "human_note", "label": "坏节点"},
                ],
                "edges": [
                    {"from": "ok", "to": "missing"},
                ],
            }
        )
        self.assertEqual(len(normalized["nodes"]), 1)
        self.assertEqual(len(normalized["edges"]), 0)

    def test_extract_json_tolerates_fence(self):
        payload = extract_json('```json\n{"summary":"x","operations":[]}\n```')
        self.assertEqual(payload["summary"], "x")

    def test_extract_json_non_json_fence_does_not_swallow_payload(self):
        """非 JSON 围栏在真载荷之前（弱模型先写思路/示例再给 JSON，2026-11-22）：
        修前命中第一个围栏就把整段文本替换成围栏内容，后面的真 JSON 被吞——
        _parse_plan_output 报 parse_error、draft_recipe 报格式不对，白烧一轮。"""
        text = '说明：\n```\n这是备注思路\n```\n{"summary":"x","operations":[]}'
        payload = extract_json(text)
        self.assertEqual(payload["summary"], "x")
        # 围栏内容是真 JSON 时行为不变（优先用围栏内容，不受回退影响）
        self.assertEqual(extract_json('```\n{"in_fence": true}\n```'), {"in_fence": True})
        # 无围栏纯文本照旧
        self.assertEqual(extract_json('前置说明 {"a": 1} 尾部'), {"a": 1})


class HarnessConflictTest(unittest.TestCase):
    def test_conflict_update_then_delete_skips_update(self):
        result = build_next_snapshot(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            [
                {"op": "update_node", "id": "A", "patch": {"label": "瞬时变化率"}, "reason": "更准确"},
                {"op": "delete_node", "id": "A", "reason": "删除错误节点"},
            ],
        )
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["operations"]), 1)
        self.assertEqual(result["operations"][0]["op"], "delete_node")
        self.assertTrue(any("update 操作被跳过" in item.get("reason", "") for item in result["errors"]))

    def test_conflict_delete_then_update_skips_update(self):
        result = build_next_snapshot(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            [
                {"op": "delete_node", "id": "A", "reason": "删除"},
                {"op": "update_node", "id": "A", "patch": {"label": "改"}, "reason": "再改"},
            ],
        )
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["operations"]), 1)
        self.assertEqual(result["operations"][0]["op"], "delete_node")

    def test_conflict_add_edge_to_deleted_node(self):
        result = build_next_snapshot(
            {
                "nodes": [
                    {"id": "A", "kind": "human_note", "label": "A"},
                    {"id": "B", "kind": "human_note", "label": "B"},
                ],
                "edges": [],
            },
            [
                {"op": "delete_node", "id": "A", "reason": "删除"},
                {"op": "add_edge", "from": "A", "to": "B", "relation": "依赖", "reason": "加边"},
            ],
        )
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["operations"]), 1)
        self.assertTrue(any("add_edge 引用了即将被删除" in item.get("reason", "") for item in result["errors"]))


class HarnessSemanticsTest(unittest.TestCase):
    def test_isolated_created_node(self):
        from harness.semantic_checks import find_isolated_created_nodes
        snapshot = {"nodes": [{"id": "A", "kind": "human_note", "label": "A"}], "edges": []}
        ops = [
            {"op": "create_node", "temp_id": "n1", "assigned_id": "hn_1", "label": "新节点", "kind": "human_note"},
            {"op": "add_edge", "from": "hn_1", "to": "A", "reason": "连接"},
        ]
        self.assertEqual(find_isolated_created_nodes(snapshot, ops), [])
        ops2 = [{"op": "create_node", "temp_id": "n1", "assigned_id": "hn_1", "label": "新节点", "kind": "human_note"}]
        isolated = find_isolated_created_nodes(snapshot, ops2)
        self.assertEqual(len(isolated), 1)
        self.assertEqual(isolated[0]["id"], "hn_1")

    def test_isolated_component_of_created_nodes(self):
        from harness.semantic_checks import find_isolated_created_nodes
        snapshot = {"nodes": [{"id": "A", "kind": "human_note", "label": "A"}], "edges": []}
        ops = [
            {"op": "create_node", "temp_id": "n1", "assigned_id": "hn_1", "label": "X", "kind": "human_note"},
            {"op": "create_node", "temp_id": "n2", "assigned_id": "hn_2", "label": "Y", "kind": "human_note"},
            {"op": "add_edge", "from": "hn_1", "to": "hn_2", "reason": "互连"},
        ]
        isolated = find_isolated_created_nodes(snapshot, ops)
        self.assertEqual(len(isolated), 2)
        ops.append({"op": "add_edge", "from": "hn_2", "to": "A", "reason": "连已有"})
        self.assertEqual(find_isolated_created_nodes(snapshot, ops), [])

    def test_rule_selfcheck_focus_untouched(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "A"}], "edges": []},
            "修改 A 的标题",
            ["A"],
            [{"op": "delete_node", "id": "B", "reason": "x"}],
        )
        self.assertFalse(result["ok"])
        self.assertTrue(any("未在本次操作中涉及" in issue for issue in result["issues"]))

    def test_rule_selfcheck_imperative_zero_ops(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck({"nodes": [], "edges": []}, "请删除这个节点", [], [])
        self.assertFalse(result["ok"])
        self.assertTrue(any("没有提出任何操作" in issue for issue in result["issues"]))

    def test_rule_selfcheck_bu_yiju_counts_as_edit_intent(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(
            {"nodes": [], "edges": []},
            "在『动生电动势公式』节点里补一句：上式中的 L 指有效切割长度",
            [], [],
        )
        self.assertFalse(result["ok"])
        self.assertTrue(any("没有提出任何操作" in issue for issue in result["issues"]))

    def test_rule_selfcheck_chat_phase_ignores_edit_intent(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(
            {"nodes": [], "edges": []}, "补充一下这个概念的含义", [], [], phase="chat",
        )
        self.assertTrue(result["ok"], "答疑模式本就不改图，不应报「没提出操作」")

    def test_rule_selfcheck_bare_bu_is_not_edit_intent(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck({"nodes": [], "edges": []}, "周末要去补课", [], [])
        self.assertTrue(result["ok"], "单字「补」不应算改图意图")

    def test_rule_selfcheck_over_delete(self):
        from harness.semantic_checks import rule_selfcheck
        nodes = [{"id": "n%d" % i, "kind": "human_note", "label": "n%d" % i} for i in range(10)]
        ops = [{"op": "delete_node", "id": "n%d" % i, "reason": "清理"} for i in range(6)]
        result = rule_selfcheck({"nodes": nodes, "edges": []}, "清理", [], ops)
        self.assertFalse(result["ok"])
        self.assertTrue(any("删除节点较多" in issue for issue in result["issues"]))


class HarnessSemanticSearchTest(unittest.TestCase):
    """路径三（2026-10-09）：语义检索层——字面 miss 补召回、账号分桶缓存、逐字降级。"""

    def test_semantic_recall_degrades_without_embedding(self):
        """conftest 已设 PHYMATHIA_EMBEDDING=0：召回回 []（降级＝字面行为逐字一致）。"""
        import asyncio
        from harness.semantic_recall import semantic_node_recall
        snap = {"nodes": [{"id": "F", "kind": "human_note", "label": "法拉第定律",
                           "content": "磁通量变化产生感应电动势"}]}
        self.assertEqual(asyncio.run(semantic_node_recall(snap, "电磁感应")), [])

    def test_semantic_node_recall_with_fake_vectors(self):
        import asyncio
        import unittest.mock
        from harness import semantic_recall as sem

        snap = {"nodes": [
            {"id": "F", "kind": "human_note", "label": "法拉第定律", "content": "磁通量变化产生感应电动势"},
            {"id": "A", "kind": "human_note", "label": "导数", "content": "瞬时变化率"},
        ]}
        vectors = {"F": [0.95, 0.1], "A": [0.0, 1.0]}
        gather_calls = {"n": 0}

        def fake_gather(texts):
            gather_calls["n"] += 1
            return ({k: vectors[k] for k in texts}, True)

        def fake_embed(texts):
            # 关键词 → 查询向量：「电磁感应」贴法拉第、「再搜一次」谁也不贴（反向）
            return [[1.0, 0.0] if "电磁" in str(t) else [-1.0, 0.0] for t in texts]

        async def run():
            with unittest.mock.patch.object(sem, "gather_vectors", new=fake_gather), \
                 unittest.mock.patch.object(sem, "embed_texts", new=fake_embed):
                first = await sem.semantic_node_recall(snap, "电磁感应")
                second = await sem.semantic_node_recall(snap, "再搜一次", account="default")
                other = await sem.semantic_node_recall(snap, "电磁感应", account="other-account")
            return first, second, other

        first, second, other = asyncio.run(run())
        self.assertEqual([h["id"] for h in first], ["F"])
        self.assertGreaterEqual(first[0]["score"], 0.40)
        # 同账号同图第二次复用索引（gather 只被叫一次）；换账号重建（T190 分桶）
        self.assertEqual(gather_calls["n"], 2)
        self.assertEqual(second, [])  # 反向查询向量：两个节点都过不了门槛
        self.assertEqual([h["id"] for h in other], ["F"])

    def test_semantic_node_recall_graph_change_invalidates(self):
        import asyncio
        import unittest.mock
        from harness import semantic_recall as sem

        snap = {"nodes": [{"id": "F", "kind": "human_note", "label": "法拉第定律", "content": "磁通量"}]}
        gather_calls = {"n": 0}

        def fake_gather(texts):
            gather_calls["n"] += 1
            return ({k: [0.9, 0.1] for k in texts}, True)

        async def run():
            with unittest.mock.patch.object(sem, "gather_vectors", new=fake_gather), \
                 unittest.mock.patch.object(sem, "embed_texts", new=lambda texts: [[1.0, 0.0]]):
                await sem.semantic_node_recall(snap, "电磁感应")
                snap["nodes"].append({"id": "A", "kind": "human_note", "label": "导数", "content": "x"})
                await sem.semantic_node_recall(snap, "电磁感应")

        asyncio.run(run())
        self.assertEqual(gather_calls["n"], 2)  # 图变化（签名变）即重建

    def test_search_nodes_semantic_only_on_miss(self):
        from harness.tools import execute_readonly_tool
        snap = {"nodes": [
            {"id": "A", "kind": "human_note", "label": "导数", "content": "瞬时变化率"},
            {"id": "F", "kind": "human_note", "label": "法拉第定律", "content": "磁通量变化产生感应电动势"},
        ], "edges": []}
        # 字面命中：输出与既有形状完全一致（不带 semantic 键）
        hit = execute_readonly_tool("search_nodes", {"keyword": "导数"}, snap)
        self.assertEqual(hit["count"], 1)
        self.assertNotIn("semantic", hit["matches"][0])
        self.assertNotIn("note", hit)
        # 字面 miss＋语义命中：补位条目带 semantic/score 标记
        miss = execute_readonly_tool("search_nodes", {"keyword": "电磁感应"}, snap, semantic_hits=[
            {"id": "F", "label": "法拉第定律", "kind": "human_note", "score": 0.55},
        ])
        self.assertEqual(miss["count"], 1)
        self.assertEqual(miss["matches"][0]["id"], "F")
        self.assertTrue(miss["matches"][0]["semantic"])
        self.assertEqual(miss["matches"][0]["score"], 0.55)
        self.assertIn("语义近似", miss["note"])
        # 字面 miss＋无召回：与从前逐字一致的空结果
        empty = execute_readonly_tool("search_nodes", {"keyword": "电磁感应"}, snap)
        self.assertEqual(empty, {"matches": [], "count": 0, "total": 0, "truncated": False, "retrieval_mode": "literal"})

    def test_search_knowledge_semantic_fill(self):
        from harness.tools import execute_readonly_tool
        kb = {"knowledge": [{"title": "法拉第定律", "summary": "磁通量变化产生感应电动势", "tags": []}]}
        out = execute_readonly_tool("search_knowledge", {"keyword": "电磁感应"}, None, kb=kb, semantic_hits=[
            {"item": {"title": "法拉第定律", "summary": "磁通量变化产生感应电动势", "tags": []}, "score": 0.55},
        ])
        self.assertEqual(out["count"], 1)
        self.assertEqual(out["matches"][0]["title"], "法拉第定律")
        self.assertTrue(out["matches"][0]["semantic"])

    def test_rank_recipes_degrades_and_promotes(self):
        import asyncio
        import unittest.mock
        from harness import semantic_recall as sem

        recipes = [{"id": "r%d" % i, "name": "配方%d" % i, "desc": ""} for i in range(34)]

        async def degraded():
            with unittest.mock.patch.object(sem, "embed_texts", new=lambda texts: None):
                return await sem.rank_recipes_for_instruction(recipes, "帮我出题")

        self.assertIsNone(asyncio.run(degraded()))

        async def promoted():
            with unittest.mock.patch.object(sem, "gather_vectors", new=lambda texts: ({
                    "r33": [1.0, 0.0], "r0": [0.0, 1.0]}, True)), \
                 unittest.mock.patch.object(sem, "embed_texts", new=lambda texts: [[1.0, 0.0]]):
                return await sem.rank_recipes_for_instruction(recipes, "帮我出题")

        ordered = asyncio.run(promoted())
        self.assertEqual(len(ordered), 34)  # 重排只挪位置不丢条目
        self.assertEqual(ordered[0]["id"], "r33")

    def test_review_tool_loop_injects_semantic_hits(self):
        """查询回灌循环接线穿透：字面 miss 的 search_nodes 回灌结果里带语义召回条目。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            if any(m.get("role") == "tool" for m in messages):
                captured["tool_results"] = [str(m.get("content") or "") for m in messages if m.get("role") == "tool"]
                return {"content": "", "tool_calls": [
                    {"function": {"name": "update_node",
                                  "arguments": '{"node_id": "F", "patch": {"content": "已复习"}, "reason": "补充标注"}'}},
                ]}
            return {"content": "", "tool_calls": [
                {"function": {"name": "search_nodes", "arguments": '{"keyword": "电磁感应"}'}},
            ]}

        async def fake_recall(snapshot, keyword, account="default", **kw):
            captured["keyword"] = keyword
            return [{"id": "F", "label": "法拉第定律", "kind": "human_note", "score": 0.55}]

        snap = {"nodes": [
            {"id": "A", "kind": "human_note", "label": "导数", "content": "变化率"},
            {"id": "F", "kind": "human_note", "label": "法拉第定律", "content": "磁通量变化产生感应电动势"},
        ], "edges": []}
        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "semantic_node_recall", new=fake_recall):
                result = asyncio.run(review_mod.review_graph(
                    snap, "搜一下电磁感应并补充标注", model=self.MODEL,
                    mode="tools", retries=1, self_check="auto",
                ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(captured["keyword"], "电磁感应")
        self.assertTrue(any("法拉第定律" in t for t in captured["tool_results"]))
        self.assertTrue(any(o.get("op") == "update_node" and o.get("id") == "F" for o in result["operations"]))

    def test_review_reorders_recipes_only_over_limit(self):
        """落点三接线：user_recipes 超后端截断上限（32）才触发重排，≤32 零打扰。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": "", "tool_calls": [
                {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"label": "导数（概念）"}, "reason": "整理"}'}},
            ]}

        async def fake_rank(recipes, instruction, account="default", **kw):
            calls["n"] += 1
            calls["count"] = len(recipes)
            return list(reversed(recipes))

        base_nodes = [{"id": "A", "kind": "human_note", "label": "导数", "content": "变化率"}]
        small = {"nodes": base_nodes, "edges": [], "user_recipes": [{"id": "r1", "name": "a"}]}
        big = {"nodes": base_nodes, "edges": [],
               "user_recipes": [{"id": "r%d" % i, "name": "n%d" % i} for i in range(33)]}
        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "rank_recipes_for_instruction", new=fake_rank):
                asyncio.run(review_mod.review_graph(
                    dict(small), "整理", model=self.MODEL, mode="tools", retries=0, self_check="off"))
                self.assertEqual(calls["n"], 0)  # 不超上限不重排
                result = asyncio.run(review_mod.review_graph(
                    dict(big), "帮我出题", model=self.MODEL, mode="tools", retries=0, self_check="off"))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(calls["n"], 1)
        self.assertEqual(calls["count"], 33)

    MODEL = {"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""}


class HarnessCompressTest(unittest.TestCase):
    def test_compact_snapshot_trims_non_focus(self):
        import json
        from harness.review import _compact_snapshot
        nodes = []
        for i in range(100):
            nodes.append({"id": "n%d" % i, "kind": "human_note", "label": "节点%d" % i, "content": "内" * 500, "formula": "F=ma"})
        snapshot = {"version": 1, "nodes": nodes, "edges": []}
        self.assertGreater(len(json.dumps(snapshot, ensure_ascii=False)), 40000)
        compact = _compact_snapshot(snapshot, ["n0"])
        self.assertLessEqual(len(compact["nodes"][1]["content"]), 120)
        self.assertGreater(len(compact["nodes"][0]["content"]), 120)
        self.assertEqual(compact["nodes"][1]["formula"], "")

    def test_compact_snapshot_too_large_raises(self):
        from harness.review import HarnessError, _compact_snapshot
        nodes = []
        for i in range(700):
            nodes.append({"id": "n%d" % i, "kind": "human_note", "label": "节点%d" % i, "content": "内" * 1200, "formula": "F=ma"})
        snapshot = {"version": 1, "nodes": nodes, "edges": []}
        with self.assertRaises(HarnessError):
            _compact_snapshot(snapshot, [])


class HarnessExpandTest(unittest.TestCase):
    def test_detect_phase_expand_with_focus(self):
        self.assertEqual(
            _detect_phase("normal", "这五个知识点如何拓展", {"nodes": []}, ["A", "B"]),
            "expand",
        )
        self.assertEqual(
            _detect_phase("normal", "这五个知识点如何拓展", {"nodes": []}, []),
            "normal",
        )
        self.assertEqual(
            _detect_phase("expand", "拓展一下", {"nodes": []}, ["A"]),
            "expand",
        )

    def test_build_expand_messages_includes_focus(self):
        from harness.prompts import build_expand_messages
        messages = build_expand_messages(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            "如何拓展",
            focus_node_ids=["A"],
        )
        self.assertIn("进阶学习", messages[0]["content"])
        self.assertIn("用户重点指定的节点", messages[1]["content"])
        self.assertIn("A", messages[1]["content"])

    def test_find_missing_expansion_chains_ok(self):
        from harness.semantic_checks import find_missing_expansion_chains
        ops = [
            {"op": "create_node", "temp_id": "a", "assigned_id": "A1", "kind": "answer", "label": "进阶", "reason": "x"},
            {"op": "create_node", "temp_id": "l", "assigned_id": "L1", "kind": "module", "module_key": "learn", "label": "进阶学习", "reason": "x"},
            {"op": "add_edge", "from": "K", "to": "A1", "reason": "x"},
            {"op": "add_edge", "from": "A1", "to": "L1", "reason": "x"},
        ]
        self.assertEqual(find_missing_expansion_chains({"nodes": []}, ops, ["K"]), [])

    def test_find_missing_expansion_chains_missing_answer_edge(self):
        from harness.semantic_checks import find_missing_expansion_chains
        ops = [
            {"op": "create_node", "temp_id": "a", "assigned_id": "A1", "kind": "answer", "label": "进阶", "reason": "x"},
            {"op": "create_node", "temp_id": "l", "assigned_id": "L1", "kind": "module", "module_key": "learn", "label": "进阶学习", "reason": "x"},
            {"op": "add_edge", "from": "A1", "to": "L1", "reason": "x"},
        ]
        missing = find_missing_expansion_chains({"nodes": []}, ops, ["K"])
        self.assertEqual(len(missing), 1)
        self.assertIn("缺少 AI 回答节点链", missing[0]["reason"])

    def test_find_missing_expansion_chains_missing_learn_edge(self):
        from harness.semantic_checks import find_missing_expansion_chains
        ops = [
            {"op": "create_node", "temp_id": "a", "assigned_id": "A1", "kind": "answer", "label": "进阶", "reason": "x"},
            {"op": "create_node", "temp_id": "l", "assigned_id": "L1", "kind": "module", "module_key": "learn", "label": "进阶学习", "reason": "x"},
            {"op": "add_edge", "from": "K", "to": "A1", "reason": "x"},
            {"op": "add_edge", "from": "X", "to": "L1", "reason": "x"},
        ]
        missing = find_missing_expansion_chains({"nodes": []}, ops, ["K"])
        self.assertEqual(len(missing), 1)
        self.assertIn("未连接进阶学习模块", missing[0]["reason"])

    def test_review_graph_expand_chain_retry(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                # L1 连到了已有节点 X，避免孤立；但缺少 A1->L1 边，链不完整
                return {
                    "content": "",
                    "tool_calls": [
                        {"function": {"name": "create_node", "arguments": '{"temp_id": "a", "kind": "answer", "label": "进阶", "reason": "x"}'}},
                        {"function": {"name": "create_node", "arguments": '{"temp_id": "l", "kind": "module", "module_key": "learn", "label": "进阶学习", "reason": "x"}'}},
                        {"function": {"name": "add_edge", "arguments": '{"from": "K", "to": "a", "relation": "进阶", "reason": "x"}'}},
                        {"function": {"name": "add_edge", "arguments": '{"from": "X", "to": "l", "relation": "模块", "reason": "x"}'}},
                    ],
                }
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "a", "kind": "answer", "label": "进阶", "reason": "x"}'}},
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "l", "kind": "module", "module_key": "learn", "label": "进阶学习", "reason": "x"}'}},
                    {"function": {"name": "add_edge", "arguments": '{"from": "K", "to": "a", "relation": "进阶", "reason": "x"}'}},
                    {"function": {"name": "add_edge", "arguments": '{"from": "a", "to": "l", "relation": "模块", "reason": "x"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {
                    "nodes": [
                        {"id": "K", "kind": "human_note", "label": "导数"},
                        {"id": "X", "kind": "human_note", "label": "极限"},
                    ],
                    "edges": [],
                },
                "这五个知识点如何拓展",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                retries=1,
                self_check="off",
                phase="expand",
                focus_node_ids=["K"],
            ))
        # 阶段1-1（2026-10-19）：单批 4 条操作触发复述确认，多一次轻量复述调用
        # （桩返回空正文 → 静默降级不带 confirm 字段，行为与无确认时一致）
        self.assertEqual(calls["n"], 3)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(len(result["operations"]), 4)
        self.assertNotIn("confirm", result)


class HarnessExpandCompletionTest(unittest.TestCase):
    def test_expand_auto_completes_missing_learn_module(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "进阶", "operations": [{"op": "create_node", "temp_id": "ans_A", "kind": "answer", "label": "「导数」的进阶学习", "content": "学习方向", "reason": "进阶"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "为导数生成进阶学习链",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                phase="expand",
                focus_node_ids=["A"],
                retries=1,
            ))
        self.assertEqual(result["status"], "ok", result["errors"])
        learns = [op for op in result["operations"] if op.get("op") == "create_node" and op.get("kind") == "module" and op.get("module_key") == "learn"]
        self.assertTrue(learns, "应自动补全 learn 模块")

    def test_expand_auto_completes_missing_answer_chain(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        # 模型只给 A 建了 answer，完全遗漏 B（弱模型合并/遗漏目标的已知行为）
        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "进阶", "operations": [{"op": "create_node", "temp_id": "ans_A", "kind": "answer", "label": "「导数」的进阶学习", "content": "学习方向", "reason": "进阶"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}, {"id": "B", "kind": "human_note", "label": "极限"}], "edges": []},
                "为导数和极限都生成进阶学习链",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                phase="expand",
                focus_node_ids=["A", "B"],
                retries=1,
            ))
        self.assertEqual(result["status"], "ok", result["errors"])
        ops = result["operations"]
        answers = [op for op in ops if op.get("op") == "create_node" and op.get("kind") == "answer"]
        learns = [op for op in ops if op.get("op") == "create_node" and op.get("kind") == "module" and op.get("module_key") == "learn"]
        self.assertGreaterEqual(len(answers), 2, "应自动为遗漏目标 B 补全 answer 节点")
        self.assertGreaterEqual(len(learns), 2, "应自动补全对应的 learn 模块")
        edges = [(str(op.get("from")), str(op.get("to"))) for op in ops if op.get("op") == "add_edge"]
        answer_ids = set(str(op.get("assigned_id") or op.get("id") or op.get("temp_id")) for op in answers)
        self.assertTrue(any(frm == "B" and to in answer_ids for frm, to in edges), "B 应连到自动补全的 answer 节点")
        self.assertTrue(any(frm in answer_ids and to not in answer_ids for frm, to in edges), "answer 应连到 learn 模块")


class HarnessEdgeRemapTest(unittest.TestCase):
    def test_update_edge_on_readonly_auto_remaps(self):
        from harness.core import build_next_snapshot

        result = build_next_snapshot(
            {"nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "human_note", "label": "极限"},
            ], "edges": [
                {"key": "B:out-0->A:in-0", "from": "B", "to": "A", "relation": "依赖", "label": "需要先掌握", "custom": False},
            ]},
            [
                {"op": "update_edge", "edge_key": "B:out-0->A:in-0", "patch": {"relation": "前置"}, "reason": "用户要求"},
            ],
        )
        self.assertEqual(result["status"], "ok", result["errors"])
        self.assertEqual(result["operations"][0]["op"], "update_edge")
        edge = result["next_snapshot"]["edges"][0]
        self.assertEqual(edge["relation"], "前置")


class HarnessNodeIdAliasTest(unittest.TestCase):
    def test_review_graph_accepts_node_id_alias(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": '{"summary": "改", "operations": [{"op": "update_node", "node_id": "A", "patch": {"content": "新"}, "reason": "改"}]}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "改一下",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok", result["errors"])
        self.assertEqual(result["operations"][0]["id"], "A")

    def test_create_node_with_kind_ai_eval_rejected(self):
        from harness.core import build_next_snapshot

        result = build_next_snapshot(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            [{"op": "create_node", "temp_id": "e1", "kind": "ai_eval", "label": "评价", "reason": "绕过"}],
        )
        self.assertEqual(result["status"], "invalid")
        self.assertTrue(any("只能通过 create_eval_node" in str(e.get("reason")) for e in result["errors"]))


class HarnessReadOnlyDeleteTest(unittest.TestCase):
    def test_read_only_node_cannot_be_deleted_by_default(self):
        from harness.core import build_next_snapshot

        result = build_next_snapshot(
            {"nodes": [{"id": "ROOT", "kind": "user", "label": "根问题", "read_only": True}], "edges": []},
            [{"op": "delete_node", "id": "ROOT", "reason": "删除根"}],
        )
        self.assertEqual(result["status"], "invalid")
        self.assertTrue(any("只读节点不能删除" in str(e.get("reason")) for e in result["errors"]))


class HarnessEmptyCanvasAutoConnectTest(unittest.TestCase):
    """空画布首建：_auto_connect_isolated 的锚点不得选本批新建节点自己——
    旧口径 existing_ids[0] 在空图上就是新建节点 → add_edge 自环被拒收
    （「不能添加自环」），首个节点的成功批次整批翻成 error。"""

    def test_no_self_loop_on_empty_canvas(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "human_note", "label": "牛顿第二定律", "reason": "新增"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [], "edges": []},
                "帮我建一个牛顿第二定律节点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok", result.get("errors"))
        self.assertEqual(
            [op for op in result["operations"] if op.get("op") == "add_edge"], [],
            "空画布上没有可锚的既有节点，不得生成自动连线（更不能自环）")
        self.assertTrue(
            [op for op in result["operations"] if op.get("op") == "create_node"],
            "首个节点应照常建出（孤立是空图首建的正常形态）")

    def test_still_connects_to_real_existing_node(self):
        # 回归锚：有既有节点时自动连线照常工作（不因本批修复被误伤）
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
                retries=0,
            ))
        add_edges = [op for op in result["operations"] if op.get("op") == "add_edge"]
        self.assertTrue(add_edges, "应自动补一条连线避免孤立节点")
        self.assertNotEqual(add_edges[0].get("from"), add_edges[0].get("to"))


if __name__ == '__main__':
    unittest.main()
