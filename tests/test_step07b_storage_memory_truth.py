"""步骤 07B 集成测试：服务端真图读全文（含消息派生节点与防复活/版本校验）、四层滚动纪要主链、清空防复活、字面降级全覆盖、账号事件隔离与非法账号 400。"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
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
from harness import core as harness_core
from harness import events as harness_events
from harness import llm_runtime
from harness import review as harness_review
from harness import session_store
from harness.session_store import PhiSessionStore


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(harness_api.router, prefix="/api/harness")
    app.include_router(harness_api.phi_router)
    return TestClient(app)


class TestStep07BServerTruthGraphReadNode(unittest.TestCase):
    """L5-20 & P0-1：真图补全覆盖消息派生节点，绝不复活已删节点，绝不覆盖用户改短的正文，并校验 canvas_rev。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_read_node_reads_full_content_from_server_graph(self):
        import server.config as server_config

        full_text = "拉格朗日力学完整推导：" + ("δS = ∫(∂L/∂q - d/dt ∂L/∂q̇)δq dt = 0；" * 40)
        self.assertGreater(len(full_text), 800)

        # 写入服务端画布磁盘（users/alice/kv/canvas_big.json）
        kv_dir = self.base / "users" / "alice" / "kv"
        kv_dir.mkdir(parents=True, exist_ok=True)
        (kv_dir / "canvas_big.json").write_text(
            json.dumps({
                "graph:canvas_big": {
                    "customNodes": [
                        {"id": "n_far", "kind": "human_note", "label": "拉格朗日方程", "content": full_text},
                    ]
                }
            }, ensure_ascii=False),
            encoding="utf-8",
        )

        # 前端发送的是截断后的 80 字快照
        truncated_snapshot = {
            "version": 1,
            "nodes": [
                {"id": "n_far", "kind": "human_note", "label": "拉格朗日方程", "content": full_text[:80], "truncated": True},
            ],
            "edges": [],
        }

        tool_results_seen = []
        call_idx = {"n": 0}

        async def fake_call(messages, model, max_tokens, **kwargs):
            call_idx["n"] += 1
            if call_idx["n"] == 1:
                return {
                    "content": "",
                    "tool_calls": [
                        {"id": "tc1", "function": {"name": "read_node", "arguments": '{"node_id":"n_far"}'}}
                    ],
                }
            for m in messages:
                if m.get("role") == "tool":
                    tool_results_seen.append(json.loads(m["content"]))
            return {"content": "已读完拉格朗日全文。", "tool_calls": []}

        with mock.patch.object(server_config, "DATA_DIR", self.base), \
             mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            result = asyncio.run(harness_review.review_graph(
                snapshot=truncated_snapshot,
                instruction="请帮我读一下拉格朗日方程节点的完整内容",
                model={"provider": "openai", "model": "gpt-test", "api_key": "k"},
                phase="chat",
                user_mode="chat",
                account="alice",
                target_canvas_id="canvas_big",
            ))

        self.assertEqual(result["status"], "no_ops")
        self.assertTrue(tool_results_seen, "read_node 应被执行并返回工具结果")
        node_content = tool_results_seen[0]["node"]["content"]
        self.assertEqual(node_content, full_text)

    def test_hydrate_covers_message_derived_nodes_without_resurrection_or_stale_overwrite(self):
        """P0-1 核心回归：消息派生 answer/module 节点可补全文；已删节点不复活；未截断改短正文不被旧长文覆盖；canvas_rev 不一致跳过补全。"""
        import server.config as server_config

        ans_full = "哈密顿正则方程完整推导：" + ("dq/dt = ∂H/∂p, dp/dt = -∂H/∂q；" * 20)
        mod_full = "核心定理证明步骤：" + ("由勒让德变换 H = p q̇ - L 可得变分恒等式；" * 20)
        old_long_custom = "旧的长正文：" + ("这是一段很长很长的旧笔记内容。" * 25)
        user_shortened = "我刚改短的新笔记"

        kv_dir = self.base / "users" / "alice" / "kv"
        msg_dir = self.base / "users" / "alice" / "messages"
        kv_dir.mkdir(parents=True, exist_ok=True)
        msg_dir.mkdir(parents=True, exist_ok=True)

        (kv_dir / "canvas_m.json").write_text(
            json.dumps({
                "graph:canvas_m": {
                    "canvasRev": "rev_10",
                    "customNodes": [
                        {"id": "n_shortened", "kind": "human_note", "label": "笔记", "content": old_long_custom},
                        {"id": "n_deleted_locally", "kind": "human_note", "label": "已删节点", "content": "绝不应复活"},
                    ],
                }
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        (msg_dir / "canvas_m.json").write_text(
            json.dumps([
                {"role": "user", "content": "请推导哈密顿方程", "timestamp": 1001},
                {
                    "role": "assistant",
                    "content": f"<answer>{ans_full}</answer>\n<physics>### 物理视角\n{mod_full}</physics>",
                    "timestamp": 1002,
                },
            ], ensure_ascii=False),
            encoding="utf-8",
        )

        snapshot = {
            "version": 1,
            "nodes": [
                {
                    "id": "ans_1",
                    "kind": "answer",
                    "label": "哈密顿推导",
                    "content": ans_full[:80],
                    "truncated": True,
                    "message_index": 1,
                    "timestamp": 1002,
                },
                {
                    "id": "mod_1",
                    "kind": "module",
                    "module_key": "physics",
                    "label": "物理视角",
                    "content": mod_full[:80],
                    "truncated": True,
                    "message_index": 1,
                    "timestamp": 1002,
                },
                {
                    "id": "n_shortened",
                    "kind": "human_note",
                    "label": "笔记",
                    "content": user_shortened,
                    "truncated": False,
                },
            ],
            "edges": [],
        }

        with mock.patch.object(server_config, "DATA_DIR", self.base):
            # 1. canvas_rev 一致：消息派生节点补全文、改短节点保持原样、已删节点绝不复活
            hydrated = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_m", account="alice", canvas_rev="rev_10"
            )
            by_id = {n["id"]: n for n in hydrated["nodes"]}
            self.assertEqual(by_id["ans_1"]["content"], ans_full)
            self.assertEqual(by_id["mod_1"]["content"], mod_full)
            self.assertEqual(by_id["n_shortened"]["content"], user_shortened)
            self.assertNotIn("n_deleted_locally", by_id)

            # 2. canvas_rev 不一致（如 400ms 保存防抖窗口内编辑了其他节点）：
            # 带前缀可验的消息派生节点仍按同源前缀守卫补全，改短节点绝不被覆盖，已删节点绝不复活
            during_debounce = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_m", account="alice", canvas_rev="rev_11"
            )
            by_id_deb = {n["id"]: n for n in during_debounce["nodes"]}
            self.assertEqual(by_id_deb["ans_1"]["content"], ans_full)
            self.assertEqual(by_id_deb["n_shortened"]["content"], user_shortened)
            self.assertNotIn("n_deleted_locally", by_id_deb)


    def test_real_xml_modules_updatedAt_directory_and_prefix_guard(self):
        """P0-1 真实数据形态四合一回归：
        1) 模块节点按真实 XML 分区解析，绝不吐出整段 <answer>/<derivation>；
        2) 版本校验使用真实落盘字段 updatedAt（非手写 canvasRev）；
        3) 大图 directory:true 非邻域节点（无 content/truncated）也能补出全文；
        4) 用户刚改过的长节点（truncated=True 但不是旧文前缀）绝不被旧服务端长文覆盖。
        """
        import server.config as server_config

        phys_body = "物理直觉核心：惯性系下动量守恒等价于空间平移对称性。" + ("对称性与守恒律一一对应；" * 15)
        deriv_body = "数学推导步骤：对作用量 S 取变分并应用分部积分即可得欧拉-拉格朗日方程。" + ("δS = 0；" * 15)
        xml_msg = (
            "<answer>这是整段助手回答摘要。</answer>\n"
            f"<physics>### 物理视角\n{phys_body}</physics>\n"
            f"<derivation>{deriv_body}</derivation>"
        )
        dir_custom_full = "远端目录自定义笔记全文：" + ("麦克斯韦方程组统一了电与磁；" * 20)
        old_server_long = "旧服务端长正文：" + ("这是旧版本的牛顿力学笔记内容。" * 25)
        new_edited_long = "全新编辑的长正文：" + ("用户刚刚改成量子力学新内容尚未落盘。" * 25)

        kv_dir = self.base / "users" / "alice" / "kv"
        msg_dir = self.base / "users" / "alice" / "messages"
        kv_dir.mkdir(parents=True, exist_ok=True)
        msg_dir.mkdir(parents=True, exist_ok=True)

        # 使用真实 session-storage.js 落盘字段 updatedAt（无手写 canvasRev）
        (kv_dir / "canvas_real.json").write_text(
            json.dumps({
                "graph:canvas_real": {
                    "updatedAt": 1735000001000,
                    "customNodes": [
                        {"id": "n_dir_custom", "kind": "human_note", "label": "远端笔记", "content": dir_custom_full},
                        {"id": "n_edited_long", "kind": "human_note", "label": "刚改长的笔记", "content": old_server_long},
                    ],
                }
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        (msg_dir / "canvas_real.json").write_text(
            json.dumps([
                {"role": "user", "content": "讲解诺特定理", "timestamp": 2000},
                {"role": "assistant", "content": xml_msg, "timestamp": 2001},
            ], ensure_ascii=False),
            encoding="utf-8",
        )

        snapshot = {
            "version": 1,
            "nodes": [
                # 大图非邻域目录节点：无 content / 无 truncated，只有 directory: true
                {"id": "n_dir_custom", "kind": "human_note", "label": "远端笔记", "directory": True},
                {"id": "n_dir_phys", "kind": "module", "module_key": "physics", "label": "物理视角", "directory": True, "message_index": 1, "timestamp": 2001},
                {"id": "n_trunc_deriv", "kind": "module", "module_key": "derivation", "label": "推导", "content": deriv_body[:80], "truncated": True, "message_index": 1, "timestamp": 2001},
                {"id": "n_missing_mod", "kind": "module", "module_key": "nonexistent", "label": "空模块", "directory": True, "message_index": 1, "timestamp": 2001},
                # 用户刚改过的长节点：前端截成 80 字标 truncated: True，但不是旧文前缀
                {"id": "n_edited_long", "kind": "human_note", "label": "刚改长的笔记", "content": new_edited_long[:80], "truncated": True},
            ],
            "edges": [],
        }

        with mock.patch.object(server_config, "DATA_DIR", self.base):
            # 1) updatedAt 版本一致
            hydrated = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_real", account="alice", canvas_rev="1735000001000"
            )
            by_id = {n["id"]: n for n in hydrated["nodes"]}
            self.assertEqual(by_id["n_dir_custom"]["content"], dir_custom_full)
            self.assertEqual(by_id["n_dir_phys"]["content"], phys_body)
            self.assertNotIn("<answer>", by_id["n_dir_phys"]["content"])
            self.assertNotIn("<derivation>", by_id["n_dir_phys"]["content"])
            self.assertEqual(by_id["n_trunc_deriv"]["content"], deriv_body)
            self.assertEqual(by_id["n_missing_mod"]["content"], "")
            # 前缀守卫：绝不用旧服务端长文覆盖用户刚改的新内容
            self.assertEqual(by_id["n_edited_long"]["content"], new_edited_long[:80].strip())

            # 2) updatedAt 版本不一致：跳过旧图回填
            skipped = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_real", account="alice", canvas_rev="1735000009999"
            )
            by_id_skip = {n["id"]: n for n in skipped["nodes"]}
            self.assertEqual(by_id_skip["n_dir_custom"]["content"], "")

    def test_debounce_window_stale_mutable_graph_never_overwrites_tail_edit(self):
        """v6 P1 回归：400ms 保存防抖窗口内（canvas_rev 与服务端不一致），
        普通 override / 自定义节点只改了尾部的新正文，绝不被服务端旧长文回填覆盖；
        版本一致时目录节点仍能正常补全。"""
        import server.config as server_config

        old_server = "旧版本长正文：" + ("用户上一版保存的牛顿力学笔记内容，等待新版本落盘。" * 12)
        # 新正文只改尾部且更短：旧的宽松前缀规则（允许少最后 2 字符）会误判同源并覆盖
        new_local = old_server[:len(old_server) - 6] + "刚改"
        self.assertNotEqual(old_server, new_local)
        self.assertTrue(old_server.startswith(new_local[:-2]))

        kv_dir = self.base / "users" / "alice" / "kv"
        kv_dir.mkdir(parents=True, exist_ok=True)
        (kv_dir / "canvas_deb.json").write_text(
            json.dumps({
                "graph:canvas_deb": {
                    "updatedAt": 1735000010000,
                    "customNodes": [
                        {"id": "n_note", "kind": "human_note", "label": "笔记", "content": old_server},
                    ],
                    "harnessNodeOverrides": {
                        "n_ov": {"content": old_server},
                    },
                }
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        snapshot = {
            "version": 1,
            "nodes": [
                {"id": "n_note", "kind": "human_note", "label": "笔记", "content": new_local, "truncated": True},
                {"id": "n_ov", "kind": "answer", "label": "回答", "content": new_local, "truncated": True, "message_index": 0},
                {"id": "n_dir", "kind": "human_note", "label": "目录笔记", "directory": True},
            ],
            "edges": [],
        }
        with mock.patch.object(server_config, "DATA_DIR", self.base):
            # 防抖窗口：本地 updatedAt 已变、服务端还是旧版
            during = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_deb", account="alice", canvas_rev="1735000010500"
            )
            by_id = {n["id"]: n for n in during["nodes"]}
            self.assertEqual(by_id["n_note"]["content"], new_local)
            self.assertEqual(by_id["n_ov"]["content"], new_local)
            self.assertEqual(by_id["n_dir"]["content"], "")

            # 版本一致（保存已完成）：旧长文确实更长时，目录节点正常补全
            (kv_dir / "canvas_deb.json").write_text(
                json.dumps({
                    "graph:canvas_deb": {
                        "updatedAt": 1735000010500,
                        "customNodes": [
                            {"id": "n_note", "kind": "human_note", "label": "笔记", "content": old_server},
                            {"id": "n_dir", "kind": "human_note", "label": "目录笔记", "content": old_server},
                        ],
                    }
                }, ensure_ascii=False),
                encoding="utf-8",
            )
            synced = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_deb", account="alice", canvas_rev="1735000010500"
            )
            by_id_sync = {n["id"]: n for n in synced["nodes"]}
            self.assertEqual(by_id_sync["n_dir"]["content"], old_server)

    def test_answer_preview_focused_nonfocused_all_real_modules_and_viz_html_fallback(self):
        """v5 P0 回归：
        1) 真实 _graphAnswerPreview 形态（剥 XML、formula 转 $...$、压空白、240 字+... 或 80 字）
           无论是聚焦（甚至旧前端误标 truncated:False）还是非聚焦回答卡，均能补出服务端完整原文；
        2) 覆盖前端真实模块键 physics/math/graph/viz/socratic/learn 与 viz HTML 兜底块。
        """
        import server.config as server_config

        raw_answer = (
            "牛顿第二定律与动量定理指出：\n\n"
            "<formula>F = ma = \\frac{dp}{dt}</formula>\n\n"
            + ("在惯性参考系中，物体动量随时间的变化率严格等于所受合外力，且该关系在变质量系统中需谨慎区分瞬时质量与喷射动量。" * 6)
        )
        preview_240 = (
            "牛顿第二定律与动量定理指出： $F = ma = \\frac{dp}{dt}$ "
            + ("在惯性参考系中，物体动量随时间的变化率严格等于所受合外力，且该关系在变质量系统中需谨慎区分瞬时质量与喷射动量。" * 6)
        )[:240] + "..."
        preview_80 = preview_240[:80]

        html_doc = "<!DOCTYPE html><html><body><canvas id='c'></canvas>" + ("<script>/* sim */</script>" * 6) + "</body></html>"
        full_mod_msg = (
            "<physics>### 物理视角\n" + ("惯性系中的力与加速度直觉解析。" * 10) + "</physics>\n"
            "<math>### 数学视角\n" + ("微分方程 m d^2x/dt^2 = F(t) 的通解推导。" * 10) + "</math>\n"
            "<graph>### 知识图谱\n" + ("力 -> 加速度 -> 动量变化率。" * 10) + "</graph>\n"
            "<extend>### 苏格拉底追问\n" + ("如果质量随时间变化，F=ma 还成立吗？" * 8)
            + "\n### 进阶学习方向\n" + ("分析力学中的拉格朗日方程与虚功原理。" * 8) + "</extend>\n"
            f"```html\n{html_doc}\n```"
        )

        kv_dir = self.base / "users" / "alice" / "kv"
        msg_dir = self.base / "users" / "alice" / "messages"
        kv_dir.mkdir(parents=True, exist_ok=True)
        msg_dir.mkdir(parents=True, exist_ok=True)
        (kv_dir / "canvas_v5.json").write_text(json.dumps({
            "graph:canvas_v5": {"updatedAt": 1735000099000, "customNodes": []}
        }, ensure_ascii=False), encoding="utf-8")
        (msg_dir / "canvas_v5.json").write_text(json.dumps([
            {"role": "user", "content": "推导牛顿第二定律", "timestamp": 5000},
            {"role": "assistant", "content": raw_answer, "timestamp": 5001},
            {"role": "assistant", "content": full_mod_msg, "timestamp": 5002},
        ], ensure_ascii=False), encoding="utf-8")

        snapshot = {
            "version": 1,
            "nodes": [
                {"id": "ans_focus", "kind": "answer", "label": "聚焦回答", "content": preview_240, "truncated": False, "message_index": 1, "timestamp": 5001},
                {"id": "ans_nonfocus", "kind": "answer", "label": "非聚焦回答", "content": preview_80, "truncated": True, "message_index": 1, "timestamp": 5001},
                {"id": "m_phys", "kind": "module", "module_key": "physics", "directory": True, "message_index": 2},
                {"id": "m_math", "kind": "module", "module_key": "math", "directory": True, "message_index": 2},
                {"id": "m_graph", "kind": "module", "module_key": "graph", "directory": True, "message_index": 2},
                {"id": "m_socratic", "kind": "module", "module_key": "socratic", "directory": True, "message_index": 2},
                {"id": "m_learn", "kind": "module", "module_key": "learn", "directory": True, "message_index": 2},
                {"id": "m_viz", "kind": "module", "module_key": "viz", "directory": True, "message_index": 2},
            ],
            "edges": [],
        }
        with mock.patch.object(server_config, "DATA_DIR", self.base):
            hydrated = harness_core.hydrate_snapshot_from_server_graph(
                snapshot, target_canvas_id="canvas_v5", account="alice", canvas_rev="1735000099000"
            )
        by_id = {n["id"]: n for n in hydrated["nodes"]}
        self.assertEqual(by_id["ans_focus"]["content"], raw_answer)
        self.assertEqual(by_id["ans_nonfocus"]["content"], raw_answer)
        self.assertIn("惯性系中的力与加速度直觉解析", by_id["m_phys"]["content"])
        self.assertIn("微分方程", by_id["m_math"]["content"])
        self.assertIn("力 -> 加速度", by_id["m_graph"]["content"])
        self.assertIn("质量随时间变化", by_id["m_socratic"]["content"])
        self.assertIn("拉格朗日方程", by_id["m_learn"]["content"])
        self.assertIn("<!DOCTYPE html>", by_id["m_viz"]["content"])


class TestStep07BRollingMemoryAndDescriptorFallback(unittest.TestCase):
    """L5-21 / D-L5-7 / P1-1：持久滚动纪要与 descriptor 槽位优先/空槽回退接入主链。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        session_store.set_data_dir(self.base)
        harness_review._HISTORY_SUMMARY_CACHE.clear()

    def tearDown(self):
        session_store.set_data_dir(None)
        self._tmp.cleanup()

    def test_compact_history_uses_descriptor_fallback_persists_cas_and_reuses(self):
        store = PhiSessionStore("alice", base_dir=self.base)
        history = [{"role": "user", "instruction": f"第 {i} 轮讨论量子力学与哈密顿量"} for i in range(14)]
        store.save_history("phi_mem1", history)

        calls = []

        async def fake_call(messages, model, max_tokens, **kwargs):
            calls.append(dict(model))
            return {"content": "持久化滚动纪要：已定下量子力学推导主线。"}

        journal1 = []
        with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            h1, compacted1, _ = asyncio.run(harness_review._compact_history_budget(
                history,
                lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                {"provider": "openai", "model": "gpt-agent", "api_key": "k", "thinking": "high"},
                journal1,
                account="alice",
                phi_session_id="phi_mem1",
                descriptor_model=None,  # descriptor 空槽 -> 回退 agent + thinking='low'
            ))

        self.assertTrue(compacted1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["model"], "gpt-agent")
        self.assertEqual(calls[0]["thinking"], "low")
        self.assertEqual(journal1[-1]["fallback_reason"], "descriptor_empty_fallback_agent_low")
        self.assertEqual(journal1[-1]["model_used"], "gpt-agent")
        # 持久化纪要已落盘，且用户完整历史 14 条毫发无损
        rec = store.get_rolling_summary("phi_mem1")
        self.assertEqual(rec["version"], 1)
        self.assertIn("持久化滚动纪要", rec["summary"])
        self.assertEqual(len(store.get_history("phi_mem1")), 14)

        # 第二次压缩直接命中持久化滚动纪要（零额外模型调用）
        journal2 = []
        with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            h2, compacted2, _ = asyncio.run(harness_review._compact_history_budget(
                history,
                lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                {"provider": "openai", "model": "gpt-agent", "api_key": "k"},
                journal2,
                account="alice",
                phi_session_id="phi_mem1",
                descriptor_model=None,
            ))
        self.assertTrue(compacted2)
        self.assertEqual(len(calls), 1, "已有覆盖足够条数的持久化纪要应直接复用")
        self.assertEqual(h2[0]["role"], "compact_summary")

    def test_compact_history_uses_configured_descriptor_model_when_provided(self):
        """P1-1：当请求显式携带 descriptor_model 时，摘要调用应走该描述模型而非回退到 agent。"""
        history = [{"role": "user", "instruction": f"第 {i} 轮讨论相对论"} for i in range(14)]
        calls = []

        async def fake_call(messages, model, max_tokens, **kwargs):
            calls.append(dict(model))
            return {"content": "由描述模型生成的滚动纪要。"}

        journal = []
        with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            _, compacted, _ = asyncio.run(harness_review._compact_history_budget(
                history,
                lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                {"provider": "openai", "model": "gpt-agent", "api_key": "k"},
                journal,
                account="alice",
                phi_session_id="phi_desc_slot",
                descriptor_model={"provider": "openai", "model": "gpt-mini-descriptor", "api_key": "k"},
            ))
        self.assertTrue(compacted)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["model"], "gpt-mini-descriptor")
        self.assertEqual(journal[-1].get("fallback_reason", ""), "")
        self.assertEqual(journal[-1]["model_used"], "gpt-mini-descriptor")

    def test_descriptor_model_resolves_server_key_and_falls_back_on_error(self):
        """P1-1：前端传 model_config_id + api_key='' 时必须经 _resolve_model 补服务端托管密钥；解析失败时明确回退 agent+low。"""
        history = [{"role": "user", "instruction": f"第 {i} 轮讨论统计物理"} for i in range(14)]
        calls = []

        async def fake_call(messages, model, max_tokens, **kwargs):
            calls.append(dict(model))
            return {"content": "由服务端托管密钥描述模型生成的纪要。"}

        # 1) _resolve_model 补回托管密钥与默认 base_url
        journal_ok = []
        with mock.patch.object(
            llm_runtime,
            "_resolve_model",
            return_value={
                "provider": "openai",
                "model": "gpt-mini-managed",
                "api_key": "sk-server-managed",
                "base_url": "https://api.openai.com/v1",
                "thinking": "",
            },
        ) as m_res, mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            _, compacted, _ = asyncio.run(harness_review._compact_history_budget(
                history,
                lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                {"provider": "openai", "model": "gpt-agent", "api_key": "k-agent"},
                journal_ok,
                account="alice",
                phi_session_id="phi_desc_managed",
                descriptor_model={"provider": "openai", "model": "gpt-mini-managed", "model_config_id": "cfg_desc", "api_key": ""},
            ))
        self.assertTrue(compacted)
        self.assertTrue(m_res.called)
        self.assertEqual(calls[0]["api_key"], "sk-server-managed")
        self.assertEqual(calls[0]["base_url"], "https://api.openai.com/v1")
        self.assertEqual(journal_ok[-1].get("fallback_reason", ""), "")

        # 2) _resolve_model 抛出鉴权/SSRF 错误时，明确回退 agent + thinking='low'
        calls.clear()
        harness_review._HISTORY_SUMMARY_CACHE.clear()
        journal_fb = []
        with mock.patch.object(
            llm_runtime,
            "_resolve_model",
            side_effect=llm_runtime.HarnessError("SSRF blocked"),
        ), mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            _, compacted2, _ = asyncio.run(harness_review._compact_history_budget(
                history,
                lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                {"provider": "openai", "model": "gpt-agent", "api_key": "k-agent"},
                journal_fb,
                account="alice",
                phi_session_id="phi_desc_ssrf_fb",
                descriptor_model={"provider": "openai", "model": "gpt-bad", "base_url": "http://127.0.0.1:9999", "api_key": ""},
            ))
        self.assertTrue(compacted2)
        self.assertEqual(calls[0]["model"], "gpt-agent")
        self.assertEqual(calls[0]["thinking"], "low")
        self.assertEqual(journal_fb[-1].get("fallback_reason"), "descriptor_resolve_failed_fallback_agent_low")

    def test_knowledge_extract_policy_defaults_to_descriptor(self):
        from server.llm_transport import resolve_task_param_policy
        self.assertEqual(resolve_task_param_policy("knowledge_extract")["model_role"], "descriptor")

    def test_non_default_account_managed_descriptor_and_local_ollama_no_key(self):
        """v5 P1 回归：
        1) 非 default 账号（alice）托管 descriptor 密钥时，实际模型调用与 journal/落盘 model_used 100% 一致；
        2) 本地无密钥提供商（ollama/lmstudio/llama）配置到 descriptor 槽时正常启用而非误回退。
        """
        import server.config as server_config
        from server import model_auth

        alice_dir = self.base / "users" / "alice"
        alice_dir.mkdir(parents=True, exist_ok=True)
        with mock.patch.object(server_config, "DATA_DIR", self.base):
            model_auth.models_config_path("alice").write_text(json.dumps({
                "userModels": [
                    {
                        "id": "cfg_alice_desc",
                        "name": "Alice Desc",
                        "provider": "openai",
                        "model": "gpt-desc-alice",
                        "baseUrl": "https://api.openai.com/v1",
                    }
                ]
            }, ensure_ascii=False), encoding="utf-8")
            model_auth.models_auth_path("alice").write_text(json.dumps({
                "modelKeys": {"cfg_alice_desc": "sk-alice-managed-9999"},
                "groupKeys": {},
            }, ensure_ascii=False), encoding="utf-8")

            history = [{"role": "user", "instruction": f"第 {i} 轮讨论电动力学"} for i in range(14)]
            calls = []

            async def fake_call(messages, model, max_tokens, **kwargs):
                calls.append(dict(model))
                return {"content": "alice 托管 descriptor 纪要。"}

            journal = []
            with mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
                _, compacted, _ = asyncio.run(harness_review._compact_history_budget(
                    history,
                    lambda _err="": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"}],
                    {"provider": "openai", "model": "gpt-agent", "api_key": "k-agent"},
                    journal,
                    account="alice",
                    phi_session_id="phi_alice_managed",
                    descriptor_model={
                        "provider": "openai",
                        "model": "gpt-desc-alice",
                        "model_config_id": "cfg_alice_desc",
                        "api_key": "",
                    },
                ))
            self.assertTrue(compacted)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["model"], "gpt-desc-alice")
            self.assertEqual(calls[0]["api_key"], "sk-alice-managed-9999")
            self.assertEqual(journal[-1]["model_used"], "gpt-desc-alice")
            self.assertEqual(journal[-1].get("fallback_reason", ""), "")

            # 本地无密钥提供商 ollama
            sm, used, fb = harness_review._resolve_summary_model(
                {"provider": "openai", "model": "gpt-agent", "api_key": "k-agent"},
                {"provider": "ollama", "model": "qwen2.5:7b", "api_key": "", "base_url": "http://127.0.0.1:11434/v1"},
                account="alice",
            )
            self.assertEqual(used, "qwen2.5:7b")
            self.assertEqual(fb, "")
            self.assertEqual(sm["provider"], "ollama")

    def test_extract_knowledge_ai_failure_updates_extract_meta_to_local(self):
        """v5 P1 回归：/api/extract_knowledge 调用 AI 提取抛异常回退本地时，extract_meta 必须如实标注 local 与失败回退原因。"""
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        import server.config as server_config
        from server import knowledge, knowledge_routes

        app = FastAPI()
        app.include_router(knowledge_routes.router)
        client = TestClient(app)

        async def boom(*args, **kwargs):
            raise RuntimeError("upstream 502")

        async def fake_desc(*args, **kwargs):
            return {}, {}

        with mock.patch.object(server_config, "DATA_DIR", self.base), mock.patch.object(
            knowledge, "_ai_extract_knowledge", side_effect=boom
        ), mock.patch.object(
            knowledge, "_describe_formulas", side_effect=fake_desc
        ):
            r = client.post(
                "/api/extract_knowledge",
                json={
                    "sessionId": "s_fb",
                    "provider": "openai",
                    "model": "gpt-agent",
                    "api_key": "sk-test",
                    "descriptor_provider": "openai",
                    "descriptor_model": "gpt-desc",
                    "descriptor_api_key": "sk-desc",
                    "messages": [
                        {"role": "user", "content": "解释能量守恒"},
                        {"role": "assistant", "content": "能量守恒定律：<formula>E_k + E_p = const</formula>"},
                    ],
                },
            )
        self.assertEqual(r.status_code, 200)
        meta = r.json().get("extract_meta") or {}
        self.assertEqual(meta.get("model_used"), "local")
        self.assertEqual(meta.get("model_role"), "local")
        self.assertEqual(meta.get("fallback_reason"), "ai_extract_failed_fallback_local")

    def test_extract_knowledge_no_key_agent_slot_reports_local_meta(self):
        """v6 P1 回归：descriptor 空槽 + agent 槽有模型名但没密钥时实际走本地规则提取，
        extract_meta 必须如实返回 local 与真实原因，不能继续报 agent 模型。"""
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        import server.config as server_config
        from server import knowledge, knowledge_routes

        app = FastAPI()
        app.include_router(knowledge_routes.router)
        client = TestClient(app)

        called = []

        async def fake_ai(*args, **kwargs):
            called.append(True)
            return [], [], []

        async def fake_desc(*args, **kwargs):
            return {}, {}

        with mock.patch.object(server_config, "DATA_DIR", self.base), mock.patch.object(
            knowledge, "_ai_extract_knowledge", side_effect=fake_ai
        ), mock.patch.object(
            knowledge, "_describe_formulas", side_effect=fake_desc
        ):
            r = client.post(
                "/api/extract_knowledge",
                json={
                    "sessionId": "s_nokey",
                    "provider": "openai",
                    "model": "gpt-agent",
                    "api_key": "",
                    "messages": [
                        {"role": "user", "content": "解释牛顿第二定律"},
                        {"role": "assistant", "content": "牛顿第二定律：<formula>F=ma</formula>"},
                    ],
                },
            )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(called, [], "无密钥不应发起 AI 提取")
        meta = r.json().get("extract_meta") or {}
        self.assertEqual(meta.get("model_used"), "local")
        self.assertEqual(meta.get("model_role"), "local")
        self.assertEqual(meta.get("fallback_reason"), "agent_key_missing_fallback_local")

    def test_describe_formulas_keyless_ollama_not_blocked(self):
        """v6 P1 回归：ollama/lmstudio/llama 等无密钥本地模型应能进入公式描述（不被空 key 拦截）。"""
        from server import knowledge as knowledge_mod

        payload = {"choices": [{"message": {"content": json.dumps({
            "descriptions": {"$F=ma$": "牛顿第二定律：合外力等于质量乘加速度"},
        }, ensure_ascii=False)}}]}
        calls = []

        class _FakeResp:
            status_code = 200

            def __init__(self):
                self._payload = payload

            def json(self):
                return self._payload

            def raise_for_status(self):
                return None

        class _FakeClient:
            async def post(self, url, json=None, headers=None):
                calls.append({"url": url, "json": json, "headers": headers})
                return _FakeResp()

        with mock.patch.object(knowledge_mod, "get_http_client", return_value=_FakeClient()):
            descs, summaries = asyncio.run(knowledge_mod._describe_formulas(
                "整卡摘要", ["$F=ma$"], [{"title": "牛顿第二定律", "formulas": ["$F=ma$"]}],
                "ollama", "", "qwen2.5:7b", "http://127.0.0.1:11434/v1", "university"))
        self.assertEqual(len(calls), 1)
        self.assertIn("127.0.0.1:11434", calls[0]["url"])
        self.assertEqual(descs.get("$F=ma$"), "牛顿第二定律：合外力等于质量乘加速度")
        self.assertEqual(summaries, {})


class TestStep07BClearAllAntiResurrectionAndOrphans(unittest.TestCase):
    """L5-23 & D-L5-13 & P0-3 & P1-3：清空防复活、孤儿标注、真实 kv_store.json 迁移回读、非法账号 400。"""

    def setUp(self):
        import server.config as server_config
        from server import accounts

        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._cfg_patch = mock.patch.object(server_config, "DATA_DIR", self.base)
        self._cfg_patch.start()
        accounts._ENSURED.clear()
        accounts.register_account("alice", name="Alice")
        accounts.register_account("bob", name="Bob")
        session_store.set_data_dir(self.base)
        harness_events.set_events_dir(self.base / "events")
        self.client = _make_client()

    def tearDown(self):
        session_store.set_data_dir(None)
        self._cfg_patch.stop()
        from server import accounts
        accounts._ENSURED.clear()
        self._tmp.cleanup()

    def test_legacy_kv_store_json_migration_readback(self):
        """P0-3：旧数据实际保存在 kv_store.json（不是 kv.json），PhiSessionStore 必须能正确回读迁移。"""
        user_dir = self.base / "users" / "alice"
        user_dir.mkdir(parents=True, exist_ok=True)
        (user_dir / "kv_store.json").write_text(
            json.dumps({
                "phi_sessions": {
                    "phi_legacy_1": {"id": "phi_legacy_1", "title": "旧浏览器里的会话", "updatedAt": 12345}
                }
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        r = self.client.get("/api/phi/sessions?account_id=alice")
        self.assertEqual(r.status_code, 200)
        sessions = r.json()["sessions"]
        self.assertIn("phi_legacy_1", sessions)
        self.assertEqual(sessions["phi_legacy_1"]["title"], "旧浏览器里的会话")

    def test_invalid_account_id_returns_400_not_500(self):
        """P1-3：非法 account_id 应返回 400，而非未捕获 ValueError 导致 500。"""
        for bad in ("bad!id", "../evil", "a/b"):
            r_get = self.client.get(f"/api/phi/sessions?account_id={bad}")
            self.assertEqual(r_get.status_code, 400, f"GET {bad} should be 400, got {r_get.status_code}")
            r_del = self.client.delete(f"/api/phi/sessions?account_id={bad}")
            self.assertEqual(r_del.status_code, 400, f"DELETE {bad} should be 400, got {r_del.status_code}")

    def test_clear_all_prevents_resurrection_after_reload_merge(self):
        # 1. 保存两个 Φ 会话
        r1 = self.client.post("/api/phi/sessions?account_id=alice", json={
            "sessions": {
                "phi_old_1": {"id": "phi_old_1", "title": "旧对话1", "updatedAt": 100},
                "phi_old_2": {"id": "phi_old_2", "title": "旧对话2", "updatedAt": 200},
            },
            "merge": True,
        })
        self.assertEqual(r1.status_code, 200)

        # 2. 清空所有 Φ 会话（登记墓碑）
        r_clear = self.client.delete("/api/phi/sessions?account_id=alice")
        self.assertEqual(r_clear.status_code, 200)
        self.assertIn("phi_old_1", r_clear.json()["tombstones"])
        self.assertIn("phi_old_2", r_clear.json()["tombstones"])

        # 3. 模拟旧标签页/新建会话以 merge=True 重新提交（带更大 updatedAt 的旧会话 + 新会话）
        r_push = self.client.post("/api/phi/sessions?account_id=alice", json={
            "sessions": {
                "phi_old_1": {"id": "phi_old_1", "title": "僵尸复活", "updatedAt": 999999},
                "phi_fresh": {"id": "phi_fresh", "title": "新对话", "updatedAt": 300},
            },
            "merge": True,
        })
        self.assertEqual(r_push.status_code, 200)

        # 4. 刷新重新拉取：旧会话绝不复活，仅保留新会话
        r_list = self.client.get("/api/phi/sessions?account_id=alice")
        self.assertEqual(r_list.status_code, 200)
        sessions = r_list.json()["sessions"]
        self.assertNotIn("phi_old_1", sessions)
        self.assertNotIn("phi_old_2", sessions)
        self.assertIn("phi_fresh", sessions)

    def test_migrate_and_orphans_endpoints(self):
        r_mig = self.client.post("/api/phi/sessions/migrate?account_id=alice", json={
            "legacy_sid": "sess_legacy_1",
            "target_phi_id": "phi_migrated_1",
            "entries": [{"role": "user", "content": "旧消息"}],
        })
        self.assertEqual(r_mig.status_code, 200)
        self.assertTrue(r_mig.json()["ok"])
        r_hist = self.client.get("/api/phi/sessions/phi_migrated_1/history?account_id=alice")
        self.assertEqual(len(r_hist.json()["value"]), 1)

        # 放一份孤儿文件并调 /orphans
        kv_dir = self.base / "users" / "alice" / "kv"
        kv_dir.mkdir(parents=True, exist_ok=True)
        orphan_path = kv_dir / "sess_orphan.json"
        orphan_path.write_text(json.dumps({"harness_history:sess_orphan": [{"role": "user", "content": "o"}]}), encoding="utf-8")
        r_orp = self.client.get("/api/phi/sessions/orphans?account_id=alice")
        self.assertEqual(r_orp.status_code, 200)
        self.assertEqual(len(r_orp.json()["orphans"]), 1)
        self.assertEqual(r_orp.json()["orphans"][0]["label"], "孤儿候选待确认")
        self.assertTrue(orphan_path.exists())


class TestStep07BRetrievalModeAndAccountEvents(unittest.TestCase):
    """L5-22 & L5-24：字面命中/未命中均标 retrieval_mode='literal'；所有 API 事件路径按账号隔离。"""

    def setUp(self):
        import server.config as server_config
        from server import accounts

        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._cfg_patch = mock.patch.object(server_config, "DATA_DIR", self.base)
        self._cfg_patch.start()
        accounts._ENSURED.clear()
        accounts.register_account("alice", name="Alice")
        accounts.register_account("bob", name="Bob")
        harness_events.set_events_dir(self.base / "events")
        self.client = _make_client()

    def tearDown(self):
        self._cfg_patch.stop()
        from server import accounts
        accounts._ENSURED.clear()
        self._tmp.cleanup()

    def test_search_nodes_literal_hit_marks_retrieval_mode_when_embedding_disabled(self):
        snap = {"version": 1, "nodes": [{"id": "n1", "kind": "human_note", "label": "导数", "content": "瞬时变化率"}], "edges": []}
        tool_outputs = []
        step = {"n": 0}

        async def fake_call(messages, model, max_tokens, **kwargs):
            step["n"] += 1
            if step["n"] == 1:
                return {
                    "content": "",
                    "tool_calls": [
                        {"id": "t1", "function": {"name": "search_nodes", "arguments": '{"keyword":"导数"}'}}
                    ],
                }
            for m in messages:
                if m.get("role") == "tool":
                    tool_outputs.append(json.loads(m["content"]))
            return {"content": "找到了导数节点", "tool_calls": []}

        with mock.patch.object(harness_review, "semantic_recall_enabled", return_value=False), \
             mock.patch.object(llm_runtime, "_call_model", side_effect=fake_call):
            asyncio.run(harness_review.review_graph(
                snapshot=snap,
                instruction="搜一下导数",
                model={"provider": "openai", "model": "gpt-test", "api_key": "k"},
                phase="chat",
                user_mode="chat",
            ))

        self.assertTrue(tool_outputs)
        self.assertEqual(tool_outputs[0]["count"], 1)
        self.assertEqual(tool_outputs[0].get("retrieval_mode"), "literal")

    def test_empty_snapshot_and_delete_all_events_isolated_by_account(self):
        # 空快照路径也要传 account，写到 alice 目录而非 default
        r = self.client.post("/api/harness/graph/review?account_id=alice", json={
            "snapshot": {"version": 1, "nodes": [], "edges": []},
            "instruction": "改图",
            "session_id": "phi_empty_a",
        })
        self.assertEqual(r.status_code, 200)
        self.assertTrue((self.base / "events" / "alice" / "phi_empty_a.jsonl").exists())
        self.assertFalse((self.base / "events" / "default" / "phi_empty_a.jsonl").exists())

        # bob 也写一条，alice 调 all=1 绝不清 bob
        harness_events.append_event("phi_b", {"id": "eb1", "type": "review", "summary": "bob"}, account="bob")
        r_del = self.client.delete("/api/harness/graph/events?all=1&account_id=alice")
        self.assertEqual(r_del.status_code, 200)
        self.assertEqual(harness_events.read_events("phi_empty_a", account="alice"), [])
        self.assertEqual(len(harness_events.read_events("phi_b", account="bob")), 1)


if __name__ == "__main__":
    unittest.main()
