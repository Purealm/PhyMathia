"""步骤 10A：后端统一打包台、预览同源、虚线 B1、L1 旧知、D5-4 模式三边界与预算账本回归。"""

import json
import os
import sys
import unittest
from unittest import mock

import httpx

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for p in (ROOT, os.path.join(ROOT, "src")):
    if p not in sys.path:
        sys.path.insert(0, p)

from fastapi.testclient import TestClient  # noqa: E402

import main as main_mod  # noqa: E402
from server import accounts, config, context, http_client, knowledge, llm_transport, package_builder, package_policy, profile, storage  # noqa: E402
from server.config import LEVEL_PROMPTS, append_pedagogy_once, build_pedagogy_suffix, strip_pedagogy_suffix  # noqa: E402
from server.models_routes import _normalize_chat_routing_fields  # noqa: E402
from route_test_base import RouteTestBase  # noqa: E402

PREVIEW = "/api/context/preview"


def _seed_graph(sid, nodes, conns, account="default"):
    graph = {
        "customNodes": nodes,
        "connections": conns,
        "updatedAt": 1700000000000,
    }
    storage.kv_write(f"graph:{sid}", graph, account=account)
    return graph


def _sample_graph():
    nodes = [
        {"id": "q1", "kind": "user", "timestamp": "1", "content": "阻尼振动的能量如何变化"},
        {"id": "up1", "kind": "module", "moduleKey": "physics", "timestamp": "2",
         "content": "阻尼力与速度方向相反，机械能持续耗散", "summary": "阻尼耗散机械能"},
        {"id": "peer", "kind": "module", "moduleKey": "math", "timestamp": "3",
         "content": "对数衰减包络 A0*exp(-gamma*t) 描述振幅衰减", "summary": "指数衰减包络"},
        {"id": "target", "kind": "module", "moduleKey": "math", "timestamp": "4",
         "content": "", "requirements": "请结合具体公式讲清衰减项",
         "versions": [{"content": "旧版数学正文：振幅按指数规律衰减。", "at": 1}], "activeVersion": 0},
    ]
    conns = [
        {"from": "q1", "to": "up1", "fromPort": "out-0", "toPort": "in-0"},
        {"from": "up1", "to": "target", "fromPort": "out-0", "toPort": "in-0"},
        # 虚线：peer -> target，默认 includeInContext 缺省/false 不应进上下文
        {"from": "peer", "fromPort": "link-0", "to": "target", "toPort": "link-0",
         "type": "custom", "custom": True, "link": True, "relation": "数学结构对应关系"},
    ]
    return nodes, conns


class PackageBuilderCoreTest(RouteTestBase):
    def _order(self, **kw):
        base = {
            "contract_version": 2,
            "task_kind": "card_generate",
            "canvas_id": "c1",
            "node_id": "target",
            "model": "deepseek-chat",
        }
        base.update(kw)
        return base

    def test_preview_and_send_return_identical_package(self):
        nodes, conns = _sample_graph()
        _seed_graph("c1", nodes, conns)
        order = self._order(skill_ids=[])
        s = package_builder.build_package(order, "default", purpose="send")
        p = package_builder.build_package(order, "default", purpose="preview")
        self.assertEqual(s, p)
        self.assertEqual(set(s.keys()), {
            "messages", "count", "total_chars", "est_tokens", "budget_tokens", "over_budget", "manifest",
        })
        # 实线上游带入、目标自身旧文不进首轮正文上游
        self.assertIn("up1", s["manifest"]["upstream_node_ids"])
        self.assertNotIn("peer", s["manifest"]["upstream_node_ids"])
        self.assertIn("阻尼耗散机械能", s["messages"][-1]["content"])

    def test_mode1_anchor_required_returns_400_anchor_required(self):
        for route in ("/api/models/chat", PREVIEW):
            body = {"contract_version": 2, "task_kind": "card_generate"}
            if route == "/api/models/chat":
                body.update({"provider": "deepseek", "api_key": "k", "model": "deepseek-chat", "stream": False})
            r = self.client.post(route, json=body)
            self.assertEqual(r.status_code, 400, (route, r.text))
            self.assertIn("anchor_required", r.text)
        with self.assertRaises(package_policy.PackagePolicyError) as cm:
            package_policy.validate_task_order_gate(
                {"task_kind": "card_regenerate", "canvas_id": "c1"}, purpose="send")
        self.assertEqual(cm.exception.code, "anchor_required")

    def test_link_edge_include_in_context_one_hop_only(self):
        nodes, conns = _sample_graph()
        # 再加一颗连到 peer 的孙子节点，验证「四不」之不沿虚线递归
        nodes.append({"id": "far", "kind": "module", "moduleKey": "physics", "timestamp": "0",
                      "content": "远处的力学祖先正文不应进参考"})
        conns.append({"from": "far", "to": "peer", "fromPort": "out-0", "toPort": "in-0"})
        g = _seed_graph("c1", nodes, conns)

        # 默认未勾选：虚线完全不进
        out_default = package_builder.build_package(self._order(), "default")
        text_def = out_default["messages"][-1]["content"]
        self.assertNotIn("【关联线参考】", text_def)
        self.assertNotIn("对数衰减包络", text_def)
        self.assertEqual(out_default["manifest"]["linked_edge_keys"], [])

        # 勾选 includeInContext=True：只一跳带入关系备注+对端内容
        g["connections"][2]["includeInContext"] = True
        storage.kv_write("graph:c1", g, account="default")
        out_on = package_builder.build_package(self._order(), "default")
        text_on = out_on["messages"][-1]["content"]
        self.assertIn("【关联线参考】", text_on)
        self.assertIn("关系备注：数学结构对应关系", text_on)
        self.assertIn("对数衰减包络", text_on)
        self.assertNotIn("远处的力学祖先正文", text_on)
        self.assertEqual(len(out_on["manifest"]["linked_edge_keys"]), 1)
        # 虚线不改喂料父子关系：peer 不是实线祖先，不进 upstream_node_ids
        self.assertNotIn("peer", out_on["manifest"]["upstream_node_ids"])

    def test_regenerate_uses_version_account_and_feedback(self):
        nodes, conns = _sample_graph()
        _seed_graph("c1", nodes, conns)
        out = package_builder.build_package(
            self._order(task_kind="card_regenerate", intent="revise", revision_text="请压缩到三句话"),
            "default",
        )
        user = out["messages"][-1]["content"]
        self.assertIn("旧版数学正文：振幅按指数规律衰减。", user)
        self.assertIn("请压缩到三句话", user)
        # 模块指令不重复双写（只出现一次「严格输出数学视角」或物理/数学指令核心句）
        self.assertEqual(user.count("用户额外要求（优先满足）："), 1)

    def test_prior_knowledge_only_model_or_manual_never_local(self):
        nodes, conns = _sample_graph()
        _seed_graph("c1", nodes, conns)
        store = {
            "k_model": {"title": "阻尼振动", "summarySource": "model", "summary": "阻力导致振幅按指数衰减", "formulas": []},
            "k_local": {"title": "阻尼振动", "summarySource": "local", "summary": "这是本地模板占位文案绝不进地基", "formulas": []},
            "k_manual": {"title": "机械能守恒条件", "summarySource": "manual", "summary": "只有保守力做功时机械能守恒", "formulas": []},
        }
        storage._write_json(accounts.resolve_paths("default").knowledge_path, store)
        on = package_builder.build_package(self._order(), "default")
        user = on["messages"][-1]["content"]
        self.assertIn("【你之前学过】", user)
        self.assertIn("阻力导致振幅按指数衰减", user)
        self.assertNotIn("这是本地模板占位文案绝不进地基", user)
        self.assertIn("k_model", on["manifest"]["prior_knowledge_ids"])
        self.assertNotIn("k_local", on["manifest"]["prior_knowledge_ids"])

        off = package_builder.build_package(self._order(use_prior_knowledge=False), "default")
        self.assertNotIn("【你之前学过】", off["messages"][-1]["content"])
        self.assertEqual(off["manifest"]["prior_knowledge_ids"], [])

    def test_profile_light_slot_and_preview_zero_side_effect(self):
        nodes, conns = _sample_graph()
        _seed_graph("c1", nodes, conns)
        profile.apply_profile_ops("default", [{"op": "new", "fact": "高二学生，正在学机械振动", "category": "stage"}])
        before_facts = json.dumps(profile.get_profile("default")["facts"], ensure_ascii=False)

        with mock.patch.object(profile, "mark_profile_used", wraps=profile.mark_profile_used) as m_mark, \
             mock.patch.object(profile._implicit, "ensure_seeded", side_effect=AssertionError("preview wrote implicit seed")), \
             mock.patch.object(storage, "_mutate_json", side_effect=AssertionError("preview wrote storage")):
            order = self._order()
            b_prev = package_builder.build_package(order, "default", purpose="preview")
            b_send = package_builder.build_package(order, "default", purpose="send")
            self.assertEqual(b_prev["messages"], b_send["messages"])
            self.assertTrue(b_prev["manifest"]["profile_fact_ids"])
            self.assertIn("<user_profile>", b_prev["messages"][-1]["content"])
            m_mark.assert_not_called()
        after_facts = json.dumps(profile.get_profile("default")["facts"], ensure_ascii=False)
        self.assertEqual(before_facts, after_facts, "纯打包 preview/send 均不得刷新画像 lastUsedAt")

        # 真实 HTTP preview 也不刷 lastUsedAt；实发在发送时才 mark_profile_used
        r_prev = self.client.post(PREVIEW, json=self._order())
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        m_prev = self.client.post(PREVIEW, json=self._order()).json()["manifest"]
        self.assertTrue(m_prev["profile_fact_ids"])
        after_preview_http = json.dumps(profile.get_profile("default")["facts"], ensure_ascii=False)
        self.assertEqual(before_facts, after_preview_http)


class Mode3AndD54BoundaryTest(RouteTestBase):
    def test_topic_focus_only_quiz_generate_and_explicit(self):
        profile.apply_profile_ops("default", [{"op": "new", "fact": "电磁感应大题常错", "category": "weakness"}])
        # 未传 topic_focus：即便画像有薄弱点也绝不出现「本次指定重点范围」
        plain = package_builder.build_package(
            {"task_kind": "quiz_generate", "content": "楞次定律素材", "question_count": 3}, "default")
        user_plain = plain["messages"][-1]["content"]
        self.assertNotIn("本次指定重点范围", user_plain)
        self.assertNotIn("<user_profile>", user_plain)
        self.assertEqual(plain["manifest"]["profile_fact_ids"], [])
        self.assertEqual(plain["manifest"]["mode"], 3)

        focused = package_builder.build_package(
            {"task_kind": "quiz_generate", "content": "楞次定律素材", "topic_focus": ["楞次定律方向判断"]}, "default")
        user_f = focused["messages"][-1]["content"]
        self.assertIn("本次指定重点范围", user_f)
        self.assertIn("楞次定律方向判断", user_f)
        self.assertEqual(focused["manifest"]["profile_fact_ids"], [])
        self.assertEqual(focused["manifest"]["topic_focus"], ["楞次定律方向判断"])

    def test_other_mode3_tasks_reject_topic_focus(self):
        for kind in ("quiz_grade", "quiz_explain", "knowledge_summary", "formula_meaning",
                     "formula_fix", "knowledge_extract"):
            with self.subTest(kind=kind):
                with self.assertRaises(package_policy.PackagePolicyError) as cm:
                    package_builder.build_package(
                        {"task_kind": kind, "content": "材料", "latex": "F=ma", "topic_focus": ["磁通量"]},
                        "default",
                    )
                self.assertEqual(cm.exception.code, "topic_focus_forbidden")
        r = self.client.post("/api/models/chat", json={
            "contract_version": 2, "task_kind": "quiz_grade", "content": "材料",
            "topic_focus": ["磁通量"], "provider": "deepseek", "api_key": "k", "model": "deepseek-chat",
        })
        self.assertEqual(r.status_code, 400, r.text)

    def test_mode3_profile_fact_ids_always_empty(self):
        profile.apply_profile_ops("default", [{"op": "new", "fact": "初三学生", "category": "stage"}])
        out = package_builder.build_package(
            {"task_kind": "formula_fix", "latex": "\\frac12 m v^2", "error": "missing brace"}, "default")
        self.assertEqual(out["manifest"]["profile_fact_ids"], [])
        self.assertNotIn("<user_profile>", json.dumps(out["messages"], ensure_ascii=False))


class BudgetAndSingleSourceTest(unittest.TestCase):
    def test_unknown_model_uses_conservative_32k_not_128k(self):
        win, source = package_policy.resolve_model_window("some-brand-new-model-x")
        self.assertEqual(win, 32768)
        self.assertEqual(source, "default_32k")
        self.assertLessEqual(context.resolve_context_budget("some-brand-new-model-x"), 16000)
        self.assertEqual(context.DEFAULT_CONTEXT_WINDOW, 32768)

    def test_small_window_budget_no_overflow(self):
        # W=4096：M_out 夹到窗口一半，M_in 不为负且 M_in + M_out <= W
        b = package_policy.compute_input_budget(4096, output_reserve=8192)
        self.assertGreaterEqual(b, 0)
        self.assertLess(b, 4096)
        b2 = package_policy.compute_input_budget(2048, output_reserve=8192, thinking_reserve=500)
        self.assertGreaterEqual(b2, 0)
        self.assertLess(b2, 2048)

    def test_budget_prunes_whole_optional_blocks_and_keeps_task(self):
        nodes, conns = _sample_graph()
        # 拉长虚线参考与上游文本促使小预算裁剪
        nodes[2]["content"] = "虚线对端参考长文" * 120
        conns[2]["includeInContext"] = True
        import tempfile
        from route_test_base import patched_paths
        with tempfile.TemporaryDirectory() as td:
            from server import config as cfg
            orig_dd = cfg.DATA_DIR
            cfg.DATA_DIR = td
            try:
                _seed_graph("c_small", nodes, conns)
                out = package_builder.build_package({
                    "task_kind": "card_generate", "canvas_id": "c_small", "node_id": "target",
                    "model": "deepseek-chat", "context_window": 2500, "use_prior_knowledge": False,
                }, "default")
                self.assertTrue(out["manifest"]["dropped_sections"])
                self.assertNotIn("…（已截断）", out["messages"][-1]["content"])
                self.assertIn("请生成「数学视角」节点正文", out["messages"][-1]["content"])
            finally:
                cfg.DATA_DIR = orig_dd

    def test_pedagogy_suffix_strip_and_append_once_idempotent(self):
        text = "正文内容" + build_pedagogy_suffix("research", "concise", "多举例")
        self.assertEqual(strip_pedagogy_suffix(text), "正文内容")
        once = append_pedagogy_once(append_pedagogy_once(text, "research", "concise", "多举例"), "research", "concise", "多举例")
        self.assertEqual(once, text)
        self.assertEqual(strip_pedagogy_suffix(strip_pedagogy_suffix(text)), "正文内容")


class LearnExtendBoundaryTest(RouteTestBase):
    def test_module_key_boundary_maps_extend_to_learn(self):
        self.assertEqual(package_policy.normalize_module_key("extend"), "learn")
        out = _normalize_chat_routing_fields({"source_module": "extend"})
        self.assertEqual(out["source_module"], "learn")
        self.assertEqual(package_policy.SKILL_SCOPE_ALIASES["extend"], "learn")

    def test_socratic_source_container_no_three_line_list_rule(self):
        gp = [{"kind": "answer", "timestamp": "1", "module": "learn"}]
        txt_socratic = context._graph_path_instruction(gp, "learn", branch_type="socratic")
        self.assertNotIn("必须只输出三行列表", txt_socratic)
        txt_branch = context._graph_path_instruction(gp, "learn", branch_type="blank")
        self.assertIn("必须只输出三行列表", txt_branch)

    def test_socratic_extend_request_sends_explain_without_three_line_conflict(self):
        seen = {}

        async def fake_stream(url, *, body, **kw):
            seen["body"] = body
            return {
                "data": {"choices": [{"message": {"content": "ok"}}]},
                "raw_bytes": b"{}", "retry_count": 0, "degrade_steps": [],
            }

        with mock.patch.object(llm_transport, "stream_chat_completion", new=fake_stream), \
             mock.patch.object(http_client, "get_http_client", return_value=httpx.AsyncClient()):
            r = self.client.post("/api/models/chat", json={
                "prompt": "[苏格拉底讲解] 牛顿第二定律",
                "level": "university", "session_id": "s_socratic",
                "branch_id": "br_s", "branch_type": "socratic", "source_module": "extend",
                "provider": "deepseek", "api_key": "k", "model": "deepseek-chat",
                "base_url": "https://api.deepseek.com", "stream": False,
            })
        self.assertEqual(r.status_code, 200, r.text)
        all_text = json.dumps(seen["body"]["messages"], ensure_ascii=False)
        self.assertIn("【讲解】", all_text)
        self.assertNotIn("必须只输出三行列表", all_text)


class PreviewEqualsSendRouteTest(RouteTestBase):
    def test_http_preview_post_equals_real_send_messages_and_zero_preview_model_calls(self):
        nodes, conns = _sample_graph()
        _seed_graph("c_http", nodes, conns)
        captured = {}

        async def fake_stream(url, *, body, **kw):
            captured["messages"] = body["messages"]
            return {
                "data": {"choices": [{"message": {"content": "回答完成"}}], "usage": {}},
                "raw_bytes": b"{}", "retry_count": 0, "degrade_steps": [],
            }

        with mock.patch.object(llm_transport, "stream_chat_completion", new=fake_stream), \
             mock.patch.object(http_client, "get_http_client", return_value=httpx.AsyncClient()) as m_http:
            task_order = {
                "contract_version": 2, "task_kind": "card_regenerate", "intent": "revise",
                "revision_text": "突出衰减常数 gamma 的物理意义",
                "canvas_id": "c_http", "node_id": "target",
                "level": "research", "style": "rigorous",
                "model": "deepseek-chat", "provider": "deepseek", "api_key": "sk-test",
                "base_url": "https://api.deepseek.com", "stream": False,
            }
            r_prev = self.client.post(PREVIEW, json=task_order)
            self.assertEqual(r_prev.status_code, 200, r_prev.text)
            prev_data = r_prev.json()
            m_http.assert_not_called()  # 预览零模型请求（连 HTTP client 都不取）

            r_send = self.client.post("/api/models/chat", json=task_order)
            self.assertEqual(r_send.status_code, 200, r_send.text)
            self.assertEqual(prev_data["messages"], captured["messages"], "预览 messages 必须与实发逐字一致")
            self.assertEqual(prev_data["messages"], r_send.json() and prev_data["messages"])
            self.assertEqual(r_send.json().get("phy_meta", {}).get("package_manifest", {}).get("mode"), 1)
            # 旧 GET query 过渡兼容也带 manifest 并调同一打包台
            r_get = self.client.get(PREVIEW, params={"prompt": "讲讲梯度", "branch_id": "br_1"})
            self.assertEqual(r_get.status_code, 200, r_get.text)
            for key in ("messages", "count", "total_chars", "est_tokens", "budget_tokens", "over_budget", "manifest"):
                self.assertIn(key, r_get.json())

    def test_non_default_account_reads_own_graph_and_readonly_safe_post_allowed(self):
        accounts.register_account("acc_second", name="第二档案")
        accounts.ensure_account("acc_second")
        nodes, conns = _sample_graph()
        nodes[0]["content"] = "第二档案专属问题：非线性振子周期"
        _seed_graph("c_acc2", nodes, conns, account="acc_second")
        order = {
            "contract_version": 2, "task_kind": "card_generate",
            "canvas_id": "c_acc2", "node_id": "target", "model": "deepseek-chat",
        }
        # 非 default 账号经 query account_id 解析；不带账号时 default 图里无此节点
        r_acc2 = self.client.post(PREVIEW, params={"account_id": "acc_second"}, json=order)
        self.assertEqual(r_acc2.status_code, 200, r_acc2.text)
        self.assertIn("第二档案专属问题", r_acc2.json()["messages"][-1]["content"])

        # default 账号同名 sid 无图 -> node_not_found（预览不串号）
        r_def = self.client.post(PREVIEW, json=order)
        self.assertEqual(r_def.status_code, 400)

        # 只读查阅态头下 POST /api/context/preview 不被 403 只读闸拦截
        r_ro = self.client.post(PREVIEW, params={"account_id": "acc_second"},
                                json=order, headers={"X-Phymathia-Readonly": "1"})
        self.assertEqual(r_ro.status_code, 200, r_ro.text)

    def test_extract_knowledge_default_does_not_read_profile_digest(self):
        seen = {}

        async def fake_extract(messages, provider, api_key, model, base_url, level,
                               profile_digest="", env_key_used=False, account=""):
            seen["digest"] = profile_digest
            return ([{"title": "测试点", "category": "other", "tags": [], "summary": "摘要内容", "formulas": []}], [], [])

        with mock.patch.object(knowledge, "_ai_extract_knowledge", new=fake_extract):
            r = self.client.post("/api/extract_knowledge", json={
                "messages": [{"role": "user", "content": "问"}, {"role": "assistant", "content": "答"}],
                "provider": "deepseek", "api_key": "k", "model": "m",
            })
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(seen["digest"], "")
        self.assertIn("60", __import__("server.prompts", fromlist=["KNOWLEDGE_EXTRACT_PROMPT"]).KNOWLEDGE_EXTRACT_PROMPT)
