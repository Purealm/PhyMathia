"""Unit tests for harness preset, chat, and apply phase routing and guards."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import build_next_snapshot, normalize_snapshot
from harness.prompts import build_preset_messages
from harness.review import _detect_phase


class HarnessPresetPhaseTest(unittest.TestCase):
    """节点配方 P3：创造模式相位与配方库 op。"""

    def setUp(self):
        self.snapshot = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数"}],
            "edges": [],
            "user_recipes": [
                {"id": "recipe-1", "name": "错题复盘", "base_kind": "module",
                 "content_kind": "markdown", "ports": "静态 2"},
            ],
        }

    def _recipe(self, **over):
        payload = {
            "name": "考前速记",
            "desc": "分考点与口诀两段",
            "base": {"kind": "module"},
            "appearance": {"palette": "teal", "shape": "is-round"},
            "generate": {"prompt": "输出考点与口诀两段。", "context_channel": "workflow_context"},
            "ports": {"static": [{"label": "再测一道", "drag_form": "user"}]},
            "content_kind": "markdown",
        }
        payload.update(over)
        return payload

    def test_detect_phase_explicit_preset_passthrough(self):
        self.assertEqual(_detect_phase("preset", "随便说点什么", {}), "preset")
        # 意图词永不猜 preset（D-R6：显式按钮入口，不做自动识别）
        self.assertNotEqual(_detect_phase("auto", "帮我做一个考前速记配方", {}), "preset")

    def test_preset_ask_user_tool_short_circuits_to_clarify(self):
        """T263 访谈协议：preset 相位 ask_user 工具调用短路成 clarify 返回，
        问题文本随 questions 走（前端渲染进气泡并写进历史，多轮不失忆）。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "我先确认几个问题",
                "tool_calls": [
                    {"function": {"name": "ask_user", "arguments": '{"questions": [{"question": "这个节点帮用户做什么？", "options": ["受力分析"]}, {"question": "输入口叫什么？"}]}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [], "edges": []},
                "做一个受力分析节点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                retries=0,
                phase="preset",
            ))
        self.assertEqual(result["status"], "clarify")
        self.assertEqual(len(result["clarify"]["questions"]), 2)
        self.assertEqual(result["clarify"]["questions"][0]["question"], "这个节点帮用户做什么？")
        self.assertEqual(result["clarify"]["questions"][0]["options"], ["受力分析"])
        self.assertEqual(result["operations"], [])
        self.assertEqual(result["summary"], "我先确认几个问题")

    def test_phase_tools_preset_set(self):
        from harness.tools import PHASE_TOOLS, READONLY_TOOL_NAMES, TOOL_TO_OP, build_tools, _args_to_op
        self.assertEqual(
            set(PHASE_TOOLS["preset"]),
            {"ask_user", "create_recipe", "update_recipe", "delete_recipe", "create_node", "add_edge"} | set(READONLY_TOOL_NAMES),
        )
        tools = build_tools("preset")
        names = {t["function"]["name"] for t in tools}
        self.assertEqual(names, set(PHASE_TOOLS["preset"]))
        # _args_to_op 三件套转换
        op = _args_to_op("create_recipe", {"recipe": self._recipe(), "reason": "用户要求"})
        self.assertEqual(op["op"], "create_recipe")
        self.assertEqual(op["recipe"]["name"], "考前速记")
        op = _args_to_op("update_recipe", {"recipe_id": "recipe-1", "recipe": self._recipe(), "reason": "改口诀"})
        self.assertEqual(op["op"], "update_recipe")
        self.assertEqual(op["recipe_id"], "recipe-1")
        op = _args_to_op("delete_recipe", {"recipe_id": "recipe-1", "reason": "用户要求删除"})
        self.assertEqual(op, {"op": "delete_recipe", "recipe_id": "recipe-1", "reason": "用户要求删除"})
        self.assertIsNone(_args_to_op("delete_recipe", {"reason": "缺 id"}))
        # T263 访谈协议：ask_user 归一化成 questions[]；全部问题为空拒绝
        op = _args_to_op("ask_user", {"questions": [
            {"question": "这个节点帮用户做什么？", "options": ["错题复盘", "公式速查"]},
            {"question": "输入口叫什么？", "options": []},
        ]})
        self.assertEqual(op["op"], "ask_user")
        self.assertEqual(op["questions"][0]["options"], ["错题复盘", "公式速查"])
        self.assertEqual(op["questions"][1], {"question": "输入口叫什么？"})
        self.assertIsNone(_args_to_op("ask_user", {"questions": [{"question": "   "}]})
                          or _args_to_op("ask_user", {"questions": "不是列表"}))

    def test_create_recipe_valid_and_dup(self):
        result = build_next_snapshot(self.snapshot, [
            {"op": "create_recipe", "recipe": self._recipe(), "reason": "用户要求"},
        ])
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["operations"][0]["recipe_id"].startswith("recipe-hn-"))
        self.assertEqual(result["operations"][0]["recipe"]["name"], "考前速记")
        self.assertEqual(result["diff"], [], "配方库操作不改图元素")
        # 重名被校验器拦
        dup = build_next_snapshot(self.snapshot, [
            {"op": "create_recipe", "recipe": self._recipe(name="错题复盘"), "reason": "重名"},
        ])
        self.assertEqual(dup["status"], "invalid")
        self.assertIn("同名配方", dup["errors"][0]["reason"])

    def test_update_and_delete_recipe_target_must_exist(self):
        upd = build_next_snapshot(self.snapshot, [
            {"op": "update_recipe", "recipe_id": "recipe-1", "recipe": self._recipe(name="错题复盘·改"), "reason": "改"},
        ])
        self.assertEqual(upd["status"], "ok")
        self.assertEqual(upd["operations"][0]["recipe"]["name"], "错题复盘·改")
        missing = build_next_snapshot(self.snapshot, [
            {"op": "delete_recipe", "recipe_id": "recipe-x", "reason": "删"},
        ])
        self.assertEqual(missing["status"], "invalid")
        self.assertIn("配方不存在", missing["errors"][0]["reason"])

    def test_recipe_ops_carry_name_for_preview(self):
        """T243：三类配方操作都带 recipe_name——预览/历史行不再回落显示内部 id。"""
        dele = build_next_snapshot(self.snapshot, [
            {"op": "delete_recipe", "recipe_id": "recipe-1", "reason": "用户要求删除"},
        ])
        self.assertEqual(dele["status"], "ok")
        self.assertEqual(dele["operations"][0]["recipe_name"], "错题复盘")
        upd = build_next_snapshot(self.snapshot, [
            {"op": "update_recipe", "recipe_id": "recipe-1",
             "recipe": self._recipe(name="错题复盘·改"), "reason": "改个名"},
        ])
        # update 带的是旧名（新名在 payload 里）——前端差异行要 before→after
        self.assertEqual(upd["operations"][0]["recipe_name"], "错题复盘")
        self.assertEqual(upd["operations"][0]["recipe"]["name"], "错题复盘·改")
        cre = build_next_snapshot(self.snapshot, [
            {"op": "create_recipe", "recipe": self._recipe(), "reason": "用户要求"},
        ])
        self.assertEqual(cre["operations"][0]["recipe_name"], "考前速记")

    def test_recipe_desc_gap_warning_is_user_visible(self):
        """T242：「描述说改了、payload 没带」从纯服务端日志升级为用户可见 warnings。

        T79「只 warning 不拦截」拍板不变——链路照旧落库，只是用户在应用前
        终于看得见哪一栏会被静默重置。"""
        snapshot = dict(self.snapshot, user_recipes=[{
            "id": "recipe-1", "name": "三级追问", "base_kind": "module",
            "content_kind": "markdown", "ports": "动态解析出口",
        }])
        base_op = {"op": "update_recipe", "recipe_id": "recipe-1", "recipe": self._recipe(name="三级追问")}
        # 英文键说辞：reason 提 level_tags、payload 没带 → 档位标签将被重置
        result = build_next_snapshot(snapshot, [dict(base_op, reason="把 level_tags 改成基础/进阶/拓展")])
        self.assertEqual(result["status"], "ok")
        hits = [w for w in result["warnings"] if "档位标签" in w.get("reason", "")]
        self.assertEqual(len(hits), 1)
        self.assertIn("重置为默认值", hits[0]["reason"])
        # 中文说辞别名同样检出（模型 reason 常写中文）
        zh = build_next_snapshot(snapshot, [dict(base_op, reason="把兜底出口改一下")])
        self.assertTrue(any("兜底出口" in w.get("reason", "") for w in zh["warnings"]))
        # payload 真带了就不警告——不误报
        carried = dict(base_op, reason="把 level_tags 改成基础/进阶/拓展",
                       recipe=self._recipe(name="三级追问", ports={
                           "static": [{"label": "再测一道"}],
                           "dynamic": {"parser": {"level_tags": ["基础", "进阶", "拓展"]}},
                       }))
        ok = build_next_snapshot(snapshot, [carried])
        self.assertFalse(any("档位标签" in w.get("reason", "") for w in ok["warnings"]))

    def test_create_node_with_recipe_id(self):
        result = build_next_snapshot(self.snapshot, [
            {"op": "create_node", "temp_id": "t1", "kind": "module", "label": "考前速记",
             "recipe_id": "recipe-1", "reason": "在画布上放一个试试"},
        ])
        self.assertEqual(result["status"], "ok")
        node = result["next_snapshot"]["nodes"][1]
        self.assertEqual(node["recipe_id"], "recipe-1")
        self.assertEqual(node["module_key"], "", "配方实例节点 module_key 允许为空")
        # 引用不存在的配方被拦
        bad = build_next_snapshot(self.snapshot, [
            {"op": "create_node", "temp_id": "t1", "kind": "module", "label": "X",
             "recipe_id": "recipe-none", "reason": "不存在"},
        ])
        self.assertEqual(bad["status"], "invalid")
        self.assertIn("配方不存在", bad["errors"][0]["reason"])

    def test_inverse_of_create_recipe_is_delete(self):
        from harness.core import build_inverse_ops
        result = build_next_snapshot(self.snapshot, [
            {"op": "create_recipe", "recipe": self._recipe(), "reason": "用户要求"},
        ])
        inverse = build_inverse_ops(self.snapshot, result["operations"])
        self.assertEqual(len(inverse), 1)
        self.assertEqual(inverse[0]["op"], "delete_recipe")
        self.assertEqual(inverse[0]["recipe_id"], result["operations"][0]["recipe_id"])

    def test_normalize_snapshot_passes_user_recipes(self):
        normalized = normalize_snapshot(self.snapshot)
        self.assertEqual(normalized["user_recipes"][0]["name"], "错题复盘")
        stripped = normalize_snapshot({"nodes": [], "edges": [], "user_recipes": [{"id": "", "name": ""}]})
        self.assertNotIn("user_recipes", stripped)

    def test_normalize_snapshot_passes_named_input_ports(self):
        """T319：配方具名输入口的三份载体都穿过归一化——节点条目 inputs、
        连线条目 fromPort/toPort、user_recipes 条目 inputs；垃圾/空值静默剥除。"""
        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "M", "kind": "module", "label": "错题本",
                 "inputs": ["题目", "错因", "  ", None, "超长标签" * 5] + ["多余口%d" % i for i in range(10)]},
            ],
            "edges": [{"key": "A:out-0->M:in-0", "from": "A", "to": "M",
                       "fromPort": "out-0", "toPort": "in-0"}],
            "user_recipes": [
                {"id": "recipe-1", "name": "错题复盘", "ports": "入 2 / 出 1",
                 "inputs": ["题目", "错因", "", "  "]},
            ],
        }
        normalized = normalize_snapshot(snapshot)
        node = next(n for n in normalized["nodes"] if n["id"] == "M")
        # 空白/None 剥除；超长标签截到配方端口名上限（RECIPE_PORT_LABEL_MAX=12）；
        # 总数截到配方输入口上限（RECIPE_MAX_INPUTS=8），多余的口名不进提示词。
        self.assertEqual(node["inputs"][0], "题目")
        self.assertEqual(node["inputs"][1], "错因")
        self.assertEqual(len(node["inputs"][2]), 12)
        self.assertLessEqual(len(node["inputs"]), 8)
        plain = next(n for n in normalized["nodes"] if n["id"] == "A")
        self.assertNotIn("inputs", plain, "非配方节点不该带 inputs 字段")
        edge = normalized["edges"][0]
        self.assertEqual(edge["fromPort"], "out-0")
        self.assertEqual(edge["toPort"], "in-0")
        self.assertEqual(normalized["user_recipes"][0]["inputs"], ["题目", "错因"])
        # inputs 非列表（旧数据/脏数据）→ 整字段剥除，不带键
        bare = normalize_snapshot({"nodes": [{"id": "B", "kind": "human_note", "inputs": "题目"}]})
        self.assertNotIn("inputs", bare["nodes"][0])
        # 连线缺端口时回落默认 out-0/in-0（既有口径，防回归）
        default_edge = normalize_snapshot({"nodes": [
            {"id": "A", "kind": "human_note"}, {"id": "B", "kind": "human_note"}],
            "edges": [{"from": "A", "to": "B"}]})["edges"][0]
        self.assertEqual(default_edge["fromPort"], "out-0")
        self.assertEqual(default_edge["toPort"], "in-0")

    def test_preset_messages_reference_recipe_list(self):
        from harness.prompts import build_preset_messages
        msgs = build_preset_messages(normalize_snapshot(self.snapshot), "帮我做一个考前速记节点")
        self.assertIn("节点配方创造助手", msgs[0]["content"])
        self.assertIn("外观只能通过配方的结构化字段表达", msgs[0]["content"])
        self.assertIn("错题复盘", msgs[1]["content"], "配方清单应随快照进提示词")


class HarnessPresetGateLastAttemptTest(unittest.TestCase):
    """preset 白名单闸的末次出口（T236 体例）：末次尝试放行合法配方操作、
    越权项丢弃降 summary 注明——此前末次也整批拒，合法 recipe 操作随葬 parse_error。"""

    def test_last_attempt_passes_recipe_ops(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {
                "content": "",
                "content": "已放置受力分析模板。",
                "tool_calls": [
                    {"function": {"name": "create_node", "arguments": '{"temp_id": "n1", "kind": "module", "module_key": "force", "label": "受力分析模板", "reason": "新放实例", "recipe_id": "recipe-hn-1"}'}},
                    {"function": {"name": "update_node", "arguments": '{"node_id": "A", "reason": "越权改动", "patch": {"label": "越权标签"}}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "斜面"}],
                 "edges": [],
                 "user_recipes": [{"id": "recipe-hn-1", "name": "受力分析模板"}]},
                "放一个受力分析模板",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                phase="preset",
                retries=0,
            ))
        self.assertEqual(result["status"], "ok", result.get("errors"))
        ops = result["operations"]
        self.assertTrue([op for op in ops if op.get("op") == "create_node"],
                        "带 recipe_id 的合法 create_node 应放行")
        self.assertEqual([op for op in ops if op.get("op") == "update_node"], [],
                         "越权 update_node 应丢弃")
        self.assertIn("越权", str(result.get("summary") or ""))


class HarnessChatPhaseTest(unittest.TestCase):
    """三模式切换器（2026-09-30）：答疑相位显式直通、只读红线与 ops 保险丝。"""

    def test_detect_phase_explicit_chat_passthrough(self):
        self.assertEqual(_detect_phase("chat", "帮我修改这个图", {}), "chat")
        # 意图词永不猜 chat（显式模式入口，不做自动识别，D-R6 哲学推广）
        self.assertNotEqual(_detect_phase("auto", "帮我修改这个图", {}), "chat")

    def test_detect_phase_explicit_expand_passthrough(self):
        # 09-30 补严：此前 explicit expand 混在 auto_phases 里，会被评价词覆盖成 evaluate
        self.assertEqual(_detect_phase("expand", "顺便评价一下这个图", {"nodes": []}), "expand")

    def test_phase_tools_chat_readonly_only(self):
        from harness.tools import PHASE_TOOLS, READONLY_TOOL_NAMES, build_tools
        # 2026-10-03 智能化第二期：chat 工具表收敛为纯只读（图查询＋知识检索），
        # 编辑工具根本不在表里——「只说不改」由工具表结构保证（旧口径「编辑表＋
        # 红线禁用」已随用户点名的智能化升级修订；红线 prompt 与服务端保险丝保留）
        self.assertEqual(PHASE_TOOLS["chat"], list(READONLY_TOOL_NAMES))
        for edit_name in ("create_node", "update_node", "delete_node", "add_edge", "remove_edge", "update_edge"):
            self.assertNotIn(edit_name, PHASE_TOOLS["chat"])
        self.assertEqual({t["function"]["name"] for t in build_tools("chat")}, set(READONLY_TOOL_NAMES))

    def test_review_graph_chat_readonly_redline_and_fuse(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        seen = {"system": "", "tool_choice": None}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            seen["system"] = messages[0]["content"]
            seen["tool_choice"] = tool_choice
            # 红线失效假设：模型仍输出图操作 JSON——服务端保险丝必须清空
            return {"content": '{"summary":"已添加节点","operations":[{"op":"create_node","temp_id":"t1","kind":"human_note","label":"X"}]}', "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "帮我在图上加一个节点",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                phase="chat",
                mode="tools",
                self_check="off",
            ))
        self.assertIn("答疑模式红线", seen["system"])
        self.assertEqual(seen["tool_choice"], "auto", "答疑相位即使有改图意图词也不得强制工具调用")
        self.assertEqual(result["operations"], [], "答疑保险丝必须清空图操作")
        self.assertIn("答疑模式不改图", result["summary"])
        self.assertFalse(
            any("没有提出任何操作" in str(w.get("reason") or "") for w in result.get("warnings") or []),
            "答疑模式清空操作后不应再报「没提出操作」",
        )

    def test_undo_in_locked_phases_goes_to_model(self):
        # 488（2026-11-19 翻案）：chat/preset 是显式锁定的模式通道，「撤销/不要了」
        # 指的是本模式产物（聊到的内容/创造中的稿子），不是画布图操作——确定性
        # 回滚会误撤上一批编辑。即使是指令完全命中的「↩撤销上一条」按钮文案，
        # 在锁定相位也必须交给模型（按钮本身固定发 phase=normal，见
        # harness-run.js runGraphHarnessWithText；按钮契约由
        # HarnessUndoShortInstructionGateTest.test_composer_button_instruction_stays_deterministic 钉住）
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        snapshot = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "新"}],
            "edges": [],
        }
        previous = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "原"}], "edges": []}
        for locked in ("preset", "chat"):
            with self.subTest(phase=locked):
                with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
                    result = asyncio.run(review_mod.review_graph(
                        snapshot,
                        "撤销刚才的修改，恢复原样",
                        model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                        phase=locked,
                        mode="tools",
                        self_check="off",
                        previous_snapshot=previous,
                        previous_ops=[{"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"}],
                    ))
                self.assertGreaterEqual(called["n"], 1, "锁定相位下撤销必须交给模型")
                self.assertNotEqual(result["status"], "undo")
                self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "新",
                                 "画布不得被确定性回滚")

    def test_forge_phase_skips_deterministic_undo(self):
        # forge 里「撤销/重来」指的是技能草稿，不是画布——不得短路回滚上一批图操作
        # （2026-11-18；488 于 2026-11-19 把同口径扩到 preset/chat，见上一条用例）
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        called = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            called["n"] += 1
            return {"content": "", "tool_calls": []}

        snapshot = {
            "nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "新"}],
            "edges": [],
        }
        previous = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数", "content": "原"}], "edges": []}
        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                snapshot,
                "撤销刚才的修改，恢复原样",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                phase="forge",
                mode="tools",
                self_check="off",
                previous_snapshot=previous,
                previous_ops=[{"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "修改"}],
            ))
        self.assertGreaterEqual(called["n"], 1, "forge 的撤销语义应交给模型处理，不得短路回滚画布")
        self.assertNotEqual(result.get("status"), "undo")
        self.assertEqual(result["next_snapshot"]["nodes"][0]["content"], "新")

    def test_forge_tool_choice_stays_auto(self):
        # forge 提示词要求信息不足先开口问——「创建技能」命中编辑意图词
        # 也不得触发 required 逼模型硬调工具（2026-11-18，与 chat 同口径）
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        seen = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            seen["tool_choice"] = tool_choice
            seen["tools"] = tools
            return {"content": "先问清楚：这条技能要解决什么问题？", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "帮我创建一条技能",
                # openai 支持 required——修前这里会被判成 required，用例才钉得住。
                # 显式密钥：空密钥会走 env 兜底，被 SSRF 守卫拦在非官方端点外
                model={"provider": "openai", "model": "m", "base_url": "https://x", "api_key": "sk-test"},
                phase="forge",
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(seen["tool_choice"], "auto")
        self.assertTrue(seen["tools"], "工具表照给，只是不强制调用")


class HarnessChatTest(unittest.TestCase):
    def test_review_graph_chat_only_answer(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0, "tool_choice": None}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            calls["tool_choice"] = tool_choice
            return {"content": "导数描述的是瞬时变化率，可以理解为速度……", "tool_calls": []}

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []},
                "解释一下导数是什么",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(calls["n"], 1)
        self.assertEqual(calls["tool_choice"], "auto")
        self.assertEqual(result["status"], "no_ops")
        self.assertEqual(result["operations"], [])
        self.assertIn("瞬时变化率", result["summary"])

    def test_review_graph_edit_intent_uses_required_tool_choice(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {"tool_choice": None}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["tool_choice"] = tool_choice
            return {
                "content": "",
                "tool_calls": [
                    {"function": {"name": "delete_node", "arguments": '{"node_id": "H", "reason": "超纲"}'}},
                ],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                {"nodes": [{"id": "H", "kind": "human_note", "label": "超纲"}], "edges": []},
                "把 H 删掉",
                model={"provider": "deepseek", "model": "deepseek-chat", "base_url": "https://api.deepseek.com", "api_key": ""},
                mode="tools",
                self_check="off",
            ))
        self.assertEqual(captured["tool_choice"], "required")
        self.assertEqual(result["operations"][0]["op"], "delete_node")


class HarnessApplyPhaseGuardTest(unittest.TestCase):
    def test_apply_phase_rejects_create_eval_node(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        calls = {"n": 0}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            calls["n"] += 1
            if calls["n"] == 1:
                return {
                    "content": '{"summary": "评价", "operations": [{"op": "create_eval_node", "temp_id": "e1", "target_node_id": "A", "suggestion": "建议", "priority": "high", "reason": "评价"}]}',
                    "tool_calls": [],
                }
            return {
                "content": '{"summary": "应用", "operations": [{"op": "update_node", "id": "A", "patch": {"content": "新"}, "reason": "应用建议"}]}',
                "tool_calls": [],
            }

        snapshot = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "E1", "kind": "ai_eval", "label": "对「导数」的建议", "target_node_id": "A", "suggestion": "改内容"},
            ],
            "edges": [{"key": "A:out-0->E1:in-0", "from": "A", "to": "E1", "relation": "评价"}],
        }
        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                snapshot,
                "应用建议",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="json",
                self_check="off",
                phase="apply",
                retries=1,
            ))
        self.assertEqual(calls["n"], 2)
        self.assertEqual(result["status"], "ok", result["errors"])
        ops = result["operations"]
        self.assertTrue(all(o.get("op") != "create_eval_node" for o in ops))


class HarnessApplyZeroOpsEvalCleanupTest(unittest.TestCase):
    """apply 相位零操作（重试耗尽的空手返回）不得触发评价节点脚手架回收——
    否则用户全部待处理评价节点连同连线被静默删光。"""

    def test_zero_ops_keeps_eval_nodes(self):
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            return {"content": "这些修改之前已经应用过了，没有需要改动的地方。", "tool_calls": []}

        graph = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "E1", "kind": "ai_eval", "label": "对「导数」的建议"},
            ],
            "edges": [],
        }
        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            result = asyncio.run(review_mod.review_graph(
                graph, "应用评价建议",
                model={"provider": "opencode", "model": "mimo-v2.5-free", "base_url": "https://opencode.ai/zen/v1", "api_key": ""},
                mode="tools",
                self_check="off",
                phase="apply",
                retries=1,
            ))
        self.assertEqual(
            [op for op in result["operations"] if op.get("op") == "delete_node"], [],
            "零操作批次不得生成 delete_node")
        remaining = [n for n in result["next_snapshot"]["nodes"] if n.get("kind") == "ai_eval"]
        self.assertEqual(len(remaining), 1, "待处理评价节点必须还在")


if __name__ == '__main__':
    unittest.main()
