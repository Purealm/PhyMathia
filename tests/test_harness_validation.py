"""Unit tests for harness self-check, checklist, consistency, warnings, and payload guards."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import build_next_snapshot


class HarnessSelfCheckTest(unittest.TestCase):
    def test_parse_selfcheck_ok(self):
        from harness.selfcheck import parse_selfcheck
        parsed = parse_selfcheck('{"ok": true, "issues": [], "missing": []}')
        self.assertTrue(parsed["ok"])

    def test_parse_selfcheck_not_ok(self):
        from harness.selfcheck import parse_selfcheck
        parsed = parse_selfcheck('{"ok": false, "issues": ["选错节点"], "missing": ["删除 H"]}')
        self.assertFalse(parsed["ok"])
        self.assertIn("选错节点", parsed["issues"])
        self.assertIn("删除 H", parsed["missing"])

    def test_parse_selfcheck_bad_json_does_not_block(self):
        from harness.selfcheck import parse_selfcheck
        parsed = parse_selfcheck("不是 JSON")
        self.assertTrue(parsed["ok"])
        self.assertTrue(parsed.get("parse_error"))

    def test_review_graph_isolated_node_triggers_retry(self):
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
                        {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "human_note", "label": "新概念", "reason": "补全"}'}},
                    ],
                }
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "human_note", "label": "新概念", "reason": "补全"}'}},
                    {"function": {"name": "add_edge", "arguments": '{"from": "n1", "to": "A", "relation": "依赖", "reason": "连接到已有节点"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "补一个前置概念",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                retries=1,
                self_check="off",
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(len(result["operations"]), 2)
        self.assertEqual(result["operations"][1]["op"], "add_edge")

    def test_review_graph_isolated_node_warning_on_final_attempt(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "human_note", "label": "独立概念", "reason": "补全"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "补一个独立概念",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                retries=0,
                self_check="off",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertTrue(any("未连接到已有节点" in item.get("reason", "") for item in result["warnings"]))

    def test_review_graph_critic_retries_once(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
                ],
            }

        async def fake_selfcheck(snapshot, instruction, ops, model, counter=None, result_snapshot=None):
            return {"ok": False, "issues": ["用户要求删除 H，但操作只修改了 B"], "missing": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "_selfcheck_ops", new=fake_selfcheck):
                result = asyncio.run(review_mod.review_graph(
                    {"nodes": [{"id": "B", "kind": "human_note", "label": "B"}, {"id": "H", "kind": "human_note", "label": "H"}], "edges": []},
                    "把 H 删掉",
                    model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                    mode="tools",
                    retries=1,
                    self_check="auto",
                ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["status"], "ok")

    def test_review_graph_critic_ok_single_pass(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
                ],
            }

        async def fake_selfcheck(snapshot, instruction, ops, model, counter=None, result_snapshot=None):
            return {"ok": True, "issues": [], "missing": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "_selfcheck_ops", new=fake_selfcheck):
                result = asyncio.run(review_mod.review_graph(
                    {"nodes": [{"id": "H", "kind": "human_note", "label": "超纲"}], "edges": []},
                    "把 H 删掉",
                    model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                    mode="tools",
                    retries=1,
                    self_check="auto",
                ))
        self.assertEqual(calls["n"], 1)
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["self_check"]["critic"]["ok"])


    def test_review_graph_critic_receives_result_state(self):
        """路径二第一步：critic 收到的 result_snapshot 必须是操作执行后的结果图，
        before 快照保持旧值——「对账操作单」升级为「对账结果图」的接线穿透。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "update_node", "arguments": '{"node_id": "A", "patch": {"content": "改后的正文"}, "reason": "按指令修改"}'}},
                    {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
                ],
            }

        async def fake_selfcheck(snapshot, instruction, ops, model, counter=None, result_snapshot=None):
            captured["before"] = snapshot
            captured["result"] = result_snapshot
            return {"ok": True, "issues": [], "missing": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "_selfcheck_ops", new=fake_selfcheck):
                result = asyncio.run(review_mod.review_graph(
                    {"nodes": [
                        {"id": "A", "kind": "human_note", "label": "A", "content": "旧正文"},
                        {"id": "H", "kind": "human_note", "label": "超纲"},
                    ], "edges": []},
                    "把 A 的正文改掉并删掉 H",
                    model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                    mode="tools",
                    retries=1,
                    self_check="auto",
                ))
        self.assertEqual(result["status"], "ok")
        self.assertIsInstance(captured["result"], dict)
        result_nodes = {n["id"]: n for n in captured["result"].get("nodes", [])}
        self.assertEqual(result_nodes["A"]["content"], "改后的正文")
        self.assertNotIn("H", result_nodes)
        before_nodes = {n["id"]: n for n in captured["before"].get("nodes", [])}
        self.assertEqual(before_nodes["A"]["content"], "旧正文")
        self.assertIn("H", before_nodes)

    def test_parse_selfcheck_tool(self):
        from harness.selfcheck import parse_selfcheck_tool
        parsed = parse_selfcheck_tool([
            {"function": {"name": "submit_selfcheck", "arguments": '{"ok": false, "issues": ["选错节点"], "missing": ["删除 H"]}'}},
        ])
        self.assertFalse(parsed["ok"])
        self.assertIn("选错节点", parsed["issues"])
        self.assertIn("删除 H", parsed["missing"])

    def test_selfcheck_ops_uses_tool(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            self.assertTrue(tools)
            # provider=deepseek 支持 required（opencode 免费档不支持；_selfcheck_ops
            # 09-20 起按 _supports_required_tool_choice 门控，opencode 走 auto）
            self.assertEqual(tool_choice, "required")
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "submit_selfcheck", "arguments": '{"ok": true, "issues": [], "missing": []}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod._selfcheck_ops(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "A"}], "edges": []},
                "删除 H",
                [{"op": "delete_node", "id": "H", "reason": "x"}],
                {"provider": "deepseek", "model": "deepseek-chat", "base_url": "https://api.deepseek.com", "api_key": "k"},
            ))
        self.assertTrue(result["ok"])

    def test_selfcheck_ops_falls_back_to_text_json(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if tools:
                raise review_mod.HarnessError("模型返回 400: tools not supported")
            return {"content": '{"ok": true, "issues": [], "missing": []}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod._selfcheck_ops(
                {"nodes": [], "edges": []},
                "整理",
                [],
                {"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
            ))
        self.assertEqual(calls["n"], 2)
        self.assertTrue(result["ok"])


class HarnessSelfCheckSkipTest(unittest.TestCase):
    def test_small_edge_ops_skip_selfcheck(self):
        from harness.review import _should_selfcheck_ops
        self.assertFalse(_should_selfcheck_ops([{"op": "add_edge", "from": "A", "to": "B"}]))
        self.assertFalse(_should_selfcheck_ops([
            {"op": "update_node", "id": "A", "patch": {"label": "x"}},
            {"op": "remove_edge", "edge_key": "k"},
        ]))

    def test_create_delete_or_many_ops_keep_selfcheck(self):
        from harness.review import _should_selfcheck_ops
        self.assertTrue(_should_selfcheck_ops([{"op": "create_node", "temp_id": "n1"}]))
        self.assertTrue(_should_selfcheck_ops([{"op": "delete_node", "id": "A"}]))
        self.assertTrue(_should_selfcheck_ops([{"op": "create_eval_node", "id": "e1"}]))
        many = [{"op": "add_edge", "from": "A", "to": "B" + str(i)} for i in range(4)]
        self.assertTrue(_should_selfcheck_ops(many))


class HarnessChecklistTest(unittest.TestCase):
    """路径二第二步（2026-10-09）：显式达成清单——机检/重试/降级/语义条目交 critic。"""

    MODEL = {"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""}

    SNAPSHOT = {
        "nodes": [
            {"id": "A", "kind": "human_note", "label": "导数", "content": "旧正文", "formula": ""},
            {"id": "H", "kind": "human_note", "label": "旧笔记", "content": ""},
        ],
        "edges": [],
    }

    def test_verify_checklist_machine_patterns(self):
        from harness.selfcheck import verify_checklist
        before = self.SNAPSHOT
        result = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数", "content": "新正文", "formula": "F=ma"},
                {"id": "N1", "kind": "human_note", "label": "新概念", "content": ""},
            ],
            "edges": [{"key": "N1:out-0->A:in-0", "from": "N1", "to": "A", "relation": "支持"}],
        }
        v = verify_checklist([
            "「导数」的 formula 已更新为「F=ma」",      # 更新达成（含空格容忍）
            "「导数」的公式已更新为「F = ma」",
            "「旧笔记」已删除",                          # 删除达成（改前有、结果无）
            "「新概念」已创建",                          # 存在达成
            "「新概念」与「导数」已连线",                # 边达成（无向）
            "「导数」的 label 已更新为「导数（核心）」",  # 更新未达成（改得比声明的少）
            "「幽灵」已删除",                            # 删除未达成（本就没有）
            "「导数」的正文足够严谨",                    # 语义条目（解析不出机检结构）
        ], before, result)
        kinds = {i["text"]: (i["kind"], i["passed"]) for i in v["items"]}
        self.assertEqual(kinds["「导数」的 formula 已更新为「F=ma」"], ("machine", True))
        self.assertEqual(kinds["「导数」的公式已更新为「F = ma」"], ("machine", True))
        self.assertEqual(kinds["「旧笔记」已删除"], ("machine", True))
        self.assertEqual(kinds["「新概念」已创建"], ("machine", True))
        self.assertEqual(kinds["「新概念」与「导数」已连线"], ("machine", True))
        self.assertEqual(kinds["「导数」的 label 已更新为「导数（核心）」"], ("machine", False))
        self.assertEqual(kinds["「幽灵」已删除"], ("machine", False))
        self.assertEqual(kinds["「导数」的正文足够严谨"], ("semantic", None))
        self.assertEqual(v["achieved"], 5)
        self.assertEqual(len(v["machine_failed"]), 2)
        self.assertEqual(len(v["semantic"]), 1)

    def test_verify_checklist_bad_shapes_all_semantic(self):
        from harness.selfcheck import verify_checklist
        v = verify_checklist(["「导数」已删除"], None, None)
        self.assertEqual(v["items"][0]["kind"], "semantic")
        self.assertEqual(v["semantic"], ["「导数」已删除"])

    def test_normalize_checklist(self):
        from harness.selfcheck import normalize_checklist
        self.assertEqual(normalize_checklist("bad"), [])
        self.assertEqual(normalize_checklist(None), [])
        self.assertEqual(normalize_checklist(["  ", "ok"]), ["ok"])
        self.assertEqual(len(normalize_checklist(["x"] * 20)), 8)  # 条数封顶

    def _tool_call(self, name, args):
        return {"function": {"name": name, "arguments": __import__("json").dumps(args, ensure_ascii=False)}}

    def test_checklist_machine_retry_and_summary(self):
        """机检未达成→带反馈重试（T236 体例）；重试达成→warnings 汇总「本次目标」。"""
        import asyncio
        import json
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}
        checklist = ["「导数」的 formula 已更新为「F=ma」"]

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                # 两条合法操作但没一条改公式——checklist 自报目标未达成
                return {
                    "content": json.dumps({"summary": "已按要求整理导数", "checklist": checklist}, ensure_ascii=False),
                    "tool_calls": [
                        self._tool_call("update_node", {"node_id": "A", "patch": {"label": "导数（概念）"}, "reason": "整理标题"}),
                        self._tool_call("update_node", {"node_id": "H", "patch": {"content": "润色"}, "reason": "顺手润色"}),
                    ],
                }
            # 重试轮：反馈里必须带机检失败原因
            self.assertTrue(any("达成清单未达成" in str(m.get("content") or "") for m in messages))
            return {
                "content": json.dumps({"summary": "已把导数公式改成 F=ma", "checklist": checklist}, ensure_ascii=False),
                "tool_calls": [
                    self._tool_call("update_node", {"node_id": "A", "patch": {"formula": "F=ma"}, "reason": "按清单改公式"}),
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                self.SNAPSHOT, "把导数的公式改成 F=ma", model=self.MODEL,
                mode="tools", retries=1, self_check="auto",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(calls["n"], 2)
        # 结果级断言：公式确实改成了 F=ma
        ops = result["operations"]
        self.assertTrue(any(o.get("op") == "update_node" and o.get("id") == "A"
                            and o.get("patch", {}).get("formula") == "F=ma" for o in ops))
        # warnings 汇总行（「本次目标 N 条，达成 M 条」）
        self.assertTrue(any(w.get("index") == "checklist" and "本次目标 1 条" in w.get("reason", "")
                            for w in result["warnings"]))
        self.assertEqual(result["self_check"]["checklist"]["achieved"], 1)
        # ≤3 条操作不触发质检门：机检独立起效，无 critic 调用
        self.assertNotIn("critic", result["self_check"])
        # 工具通道的 JSON 外壳 summary 被顶替成外壳里的人话 summary
        self.assertEqual(result["summary"], "已把导数公式改成 F=ma")

    def test_checklist_last_attempt_downgrades_to_warnings(self):
        """无重试机会（retries=0）时机检失败不拦截，末次放行降 warnings。"""
        import asyncio
        import json
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": json.dumps({"summary": "整理", "checklist": ["「导数」的 formula 已更新为「F=ma」"]}, ensure_ascii=False),
                "tool_calls": [
                    self._tool_call("update_node", {"node_id": "A", "patch": {"label": "导数（概念）"}, "reason": "整理"}),
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                self.SNAPSHOT, "把导数的公式改成 F=ma", model=self.MODEL,
                mode="tools", retries=0, self_check="auto",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertTrue(any(w.get("index") == "checklist" and "达成清单未达成" in w.get("reason", "")
                            for w in result["warnings"]))
        self.assertTrue(any(w.get("index") == "checklist" and "本次目标 1 条，达成 0 条" in w.get("reason", "")
                            for w in result["warnings"]))

    def test_checklist_json_payload_path(self):
        """JSON 降级通道（无工具）的 checklist 同样生效——顶层可选字段。"""
        import asyncio
        import json
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                payload = {
                    "summary": "整理一下",
                    "checklist": ["「旧笔记」已删除"],
                    "operations": [
                        {"op": "update_node", "id": "A", "patch": {"label": "导数（概念）"}, "reason": "整理"},
                    ],
                }
                return {"content": json.dumps(payload, ensure_ascii=False)}
            return {"content": json.dumps({
                "summary": "已删除旧笔记",
                "checklist": ["「旧笔记」已删除"],
                "operations": [
                    {"op": "delete_node", "id": "H", "reason": "按清单删除"},
                ],
            }, ensure_ascii=False)}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                self.SNAPSHOT, "把旧笔记删掉", model=self.MODEL,
                mode="json", retries=1, self_check="auto",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(calls["n"], 2)
        self.assertTrue(any(o.get("op") == "delete_node" and o.get("id") == "H" for o in result["operations"]))
        self.assertEqual(result["self_check"]["checklist"]["achieved"], 1)

    def test_checklist_missing_degrades_silently(self):
        """checklist 缺失＝静默降级：无 checklist 键、无 checklist warnings、消息无清单段。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod
        from harness.selfcheck import build_selfcheck_messages

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": "", "tool_calls": [
                self._tool_call("update_node", {"node_id": "A", "patch": {"label": "导数（概念）"}, "reason": "整理"}),
            ]}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                self.SNAPSHOT, "把导数改严谨", model=self.MODEL,
                mode="tools", retries=1, self_check="auto",
            ))
        self.assertEqual(result["status"], "ok")
        self.assertNotIn("checklist", result["self_check"])
        self.assertFalse(any(w.get("index") == "checklist" for w in result["warnings"]))
        msgs = build_selfcheck_messages("指令", self.SNAPSHOT, [{"op": "update_node", "id": "A"}], None, None)
        self.assertNotIn("达成清单", msgs[1]["content"])

    def test_checklist_semantic_items_reach_critic(self):
        """语义条目交 critic（条件 kwargs），机检达成条目不重复喂。"""
        import asyncio
        import json
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": json.dumps({"summary": "删掉", "checklist": [
                "「旧笔记」已删除",             # 机检达成
                "「导数」的正文足够严谨",        # 语义条目
            ]}, ensure_ascii=False), "tool_calls": [
                self._tool_call("delete_node", {"node_id": "H", "reason": "删除"}),
            ]}

        async def fake_selfcheck(snapshot, instruction, ops, model, counter=None,
                                 result_snapshot=None, checklist=None):
            captured["checklist"] = checklist
            return {"ok": True, "issues": [], "missing": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            with unittest.mock.patch.object(review_mod, "_selfcheck_ops", new=fake_selfcheck):
                result = asyncio.run(review_mod.review_graph(
                    self.SNAPSHOT, "把旧笔记删掉", model=self.MODEL,
                    mode="tools", retries=1, self_check="auto",
                ))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(captured["checklist"], ["「导数」的正文足够严谨"])


class HarnessConsistencyTest(unittest.TestCase):
    """C：图一致性体检——断链/孤儿/重复标签/重复模块。"""

    def test_clean_graph_ok(self):
        from harness.selfcheck import check_snapshot_consistency

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [
                {"key": "A:out-0->B:in-0", "from": "A", "to": "B", "relation": "物理意义"},
            ],
        }
        result = check_snapshot_consistency(snapshot)
        self.assertTrue(result["ok"])
        self.assertEqual(result["total"], 0)

    def test_broken_edge_reported(self):
        from harness.selfcheck import check_snapshot_consistency

        snapshot = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数"}],
            "edges": [
                {"key": "A:out-0->X:in-0", "from": "A", "to": "X", "relation": "导出"},
            ],
        }
        result = check_snapshot_consistency(snapshot)
        self.assertFalse(result["ok"])
        types = [item["type"] for item in result["issues"]]
        self.assertIn("broken_edge", types)
        broken = [item for item in result["issues"] if item["type"] == "broken_edge"]
        self.assertTrue(any(item["node_id"] == "X" for item in broken))

    def test_orphan_detected(self):
        from harness.selfcheck import check_snapshot_consistency

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "human_note", "label": "极限"},
                {"id": "C", "kind": "human_note", "label": "连续"},
            ],
            "edges": [{"key": "A:out-0->B:in-0", "from": "A", "to": "B", "relation": "依赖"}],
        }
        result = check_snapshot_consistency(snapshot)
        self.assertTrue(result["ok"])
        orphan = [item for item in result["issues"] if item["type"] == "orphan"]
        self.assertEqual([item["node_id"] for item in orphan], ["C"])

    def test_duplicate_module(self):
        # 2026-10-23 知识点节点退役：同名知识卡片的 duplicate_label 体检项随节点删除，
        # 这里只剩模块重复与孤儿两类
        from harness.selfcheck import check_snapshot_consistency

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "human_note", "label": "导数"},
                {"id": "M1", "kind": "module", "module_key": "physics", "label": "物理视角"},
                {"id": "M2", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [],
        }
        result = check_snapshot_consistency(snapshot)
        types = [item["type"] for item in result["issues"]]
        self.assertNotIn("duplicate_label", types)
        self.assertIn("duplicate_module", types)
        self.assertIn("orphan", types)

    def test_health_api_route(self):
        import asyncio

        from harness.api import router
        from fastapi.testclient import TestClient
        from fastapi import FastAPI

        app = FastAPI()
        app.include_router(router, prefix="/api/harness")
        client = TestClient(app)
        resp = client.post("/api/harness/graph/health", json={
            "snapshot": {
                "nodes": [{"id": "A", "kind": "human_note", "label": "导数"}],
                "edges": [{"key": "A:out-0->X:in-0", "from": "A", "to": "X"}],
            }
        })
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["status"], "ok")
        self.assertFalse(data["ok"])
        self.assertTrue(any(i["type"] == "broken_edge" for i in data["issues"]))


class HarnessDedupWarningTest(unittest.TestCase):
    def test_rule_selfcheck_warns_duplicate_module(self):
        from harness.semantic_checks import rule_selfcheck

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "C", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [],
        }
        ops = [
            {"op": "create_node", "temp_id": "n_phy2", "kind": "module", "module_key": "physics", "label": "物理视角2"},
        ]
        check = rule_selfcheck(snapshot, "给导数加物理视角", [], ops)
        self.assertFalse(check["ok"])
        self.assertTrue(any("重复" in issue for issue in check["issues"]))

    def test_rule_selfcheck_no_warning_for_new_module_key(self):
        from harness.semantic_checks import rule_selfcheck

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "C", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [],
        }
        ops = [
            {"op": "create_node", "temp_id": "n_math", "kind": "module", "module_key": "math", "label": "数学视角"},
        ]
        check = rule_selfcheck(snapshot, "给导数加数学视角", [], ops)
        self.assertTrue(check["ok"])


class HarnessAnchorAddWarningTest(unittest.TestCase):
    """v1.2.1：给 X 加视角类指令，模型扩展现有模块（未直接动 X）不应误报 focus 未涉及。"""

    def _snapshot(self):
        return {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "C", "kind": "module", "module_key": "physics", "label": "物理视角"},
            ],
            "edges": [
                {"key": "A:out-0->C:in-0", "from": "A", "to": "C", "relation": "物理意义"},
            ],
        }

    def test_anchor_add_extend_module_no_warning(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(
            self._snapshot(),
            "给导数加一个物理视角",
            ["A"],
            [{"op": "update_node", "id": "C", "patch": {"content": "更完整"}, "reason": "扩展现有物理视角"}],
        )
        self.assertTrue(result["ok"])
        self.assertFalse(any("未在本次操作中涉及" in issue for issue in result["issues"]))

    def test_non_anchor_modify_still_warns(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(
            self._snapshot(),
            "把导数改得更严谨",
            ["A"],
            [{"op": "update_node", "id": "C", "patch": {"content": "x"}, "reason": "改错了目标"}],
        )
        self.assertFalse(result["ok"])
        self.assertTrue(any("未在本次操作中涉及" in issue for issue in result["issues"]))

    def test_anchor_add_with_no_ops_still_warns(self):
        from harness.semantic_checks import rule_selfcheck
        result = rule_selfcheck(self._snapshot(), "给导数加一个物理视角", ["A"], [])
        self.assertFalse(result["ok"])


class HarnessPlaceholderContentTest(unittest.TestCase):
    def test_created_node_content_capped_to_placeholder(self):
        from harness.core import build_next_snapshot

        long_content = "这是一段非常长的正文" * 20
        result = build_next_snapshot(
            {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
            [{"op": "create_node", "temp_id": "n1", "kind": "module", "module_key": "physics", "label": "物理视角", "content": long_content, "reason": "新增"}],
        )
        self.assertEqual(result["status"], "ok", result["errors"])
        created = result["next_snapshot"]["nodes"][-1]
        self.assertLessEqual(len(created["content"]), 80)


class RecipeDescPayloadMismatchTest(unittest.TestCase):
    """T79：op 描述声称改了配方字段而 payload 未携带 → 后端 warning（不拦截）。"""

    def _create_op(self, reason, recipe_extra=None):
        recipe = {"name": "三问追踪", "base": {"kind": "module"}, "generate": {"prompt": "生成"}}
        if recipe_extra:
            recipe.update(recipe_extra)
        return {"op": "create_recipe", "recipe": recipe, "reason": reason}

    def test_desc_mentions_missing_key_warns(self):
        from harness.core import build_next_snapshot
        with self.assertLogs("harness.core", level="WARNING") as cm:
            result = build_next_snapshot(
                {"nodes": [], "edges": [], "user_recipes": []},
                [self._create_op("把 level_tags 改为基础/进阶/拓展三档")],
            )
        self.assertTrue(any("level_tags" in line for line in cm.output))
        # 只告警不拦截：配方照常入列
        self.assertFalse(result["errors"])

    def test_desc_without_keys_no_warn(self):
        from harness.core import build_next_snapshot
        recipe = {"name": "三问追踪", "base": {"kind": "module"}, "generate": {"prompt": "生成"},
                  "ports": {"dynamic": {"parser": {"pattern": "numbered_list", "level_tags": ["基础", "进阶", "拓展"]}}}}
        with self.assertNoLogs("harness.core", level="WARNING"):
            build_next_snapshot(
                {"nodes": [], "edges": [], "user_recipes": []},
                [{"op": "create_recipe", "recipe": recipe, "reason": "建好苏格拉底式配方，带三档等级标签"}],
            )


if __name__ == '__main__':
    unittest.main()
