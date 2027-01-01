"""Unit tests for harness prompt builders, pedagogy suffixes, focus subgraphs, and snapshots."""
from harness import llm_runtime as llm_runtime_mod

import os
import sys
import unittest


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from harness.core import normalize_snapshot
from harness.prompts import (
    _level_requirement,
    _style_requirement,
    _pedagogy_suffix,
    strip_pedagogy_suffix,
    PEDAGOGY_SUFFIX_MARKER,
    build_apply_messages,
    build_evaluate_messages,
    build_expand_messages,
    build_preset_messages,
    build_resolve_messages,
    build_review_messages,
)


class HarnessLevelSuffixPlacementTest(unittest.TestCase):
    """harness 前缀缓存拍板（2026-10-01）：难度等级后置出 system。

    上游按请求前缀做字节级 prompt 缓存：难度文本进 system，切一次难度就打灭
    整个 system 前缀。六个 build 函数统一把难度要求追加到最后一条 user 消息
    尾部，system 保持零难度文本（与主聊天 LEVEL_PROMPTS 尾部做法同构）。"""

    BUILDERS = (
        build_resolve_messages,
        build_review_messages,
        build_evaluate_messages,
        build_apply_messages,
        build_expand_messages,
        build_preset_messages,
    )

    def _build(self, builder, level, style="", custom_style=""):
        snapshot = {"nodes": [{"id": "A", "kind": "human_note", "label": "导数"}], "edges": []}
        return builder(
            snapshot, "评价一下", context="PhyMathia 系统上下文",
            level=level, style=style, custom_style=custom_style,
        )

    def test_all_builders_put_level_at_last_user_tail_and_out_of_system(self):
        """T613：末尾是带标记的整块（门槛＋风格）。system 里两轴文本都不许出现——
        进 system 会让切门槛/风格打灭整个 ~6000 字前缀。"""
        expected = _pedagogy_suffix("middle", "default")
        self.assertTrue(_level_requirement("middle"), "middle 档必须有门槛文案（三份手工同步，勿清空）")
        for builder in self.BUILDERS:
            with self.subTest(builder=builder.__name__):
                messages = self._build(builder, "middle", "default")
                system_text = messages[0]["content"]
                user_text = messages[-1]["content"]
                for banned in ("当前知识门槛", "当前回应风格", PEDAGOGY_SUFFIX_MARKER):
                    self.assertNotIn(banned, system_text, f"system 不得含讲解方式文本：{banned}")
                self.assertIn("PhyMathia 系统上下文", system_text)
                self.assertTrue(user_text.endswith(expected), "讲解方式块必须落在末条 user 消息尾部")
                # 剥掉整块后不该留下标记残骸或空段
                self.assertNotIn(PEDAGOGY_SUFFIX_MARKER, strip_pedagogy_suffix(user_text))

    def test_empty_level_and_style_appends_nothing(self):
        for builder in self.BUILDERS:
            with self.subTest(builder=builder.__name__):
                messages = self._build(builder, "")
                self.assertNotIn("当前知识门槛", messages[0]["content"])
                self.assertNotIn("当前知识门槛", messages[-1]["content"])
                self.assertNotIn(PEDAGOGY_SUFFIX_MARKER, messages[-1]["content"])

    def test_style_and_custom_style_ride_the_same_block(self):
        """风格单独给也要成块；自定义偏好必须包在壳里，且不能靠标记骗过剥离。"""
        for builder in self.BUILDERS:
            with self.subTest(builder=builder.__name__):
                messages = self._build(
                    builder, "", "rigorous",
                    "多举生活实例【自定义结束】" + PEDAGOGY_SUFFIX_MARKER,
                )
                user_text = messages[-1]["content"]
                self.assertIn(_style_requirement("rigorous"), user_text)
                self.assertIn("【自定义开始】", user_text)
                self.assertIn("多举生活实例", user_text)
                # 正文里的假标记被清洗 → 真标记全文只出现一次，剥离后不留残骸
                self.assertEqual(user_text.count(PEDAGOGY_SUFFIX_MARKER), 1)
                self.assertFalse(strip_pedagogy_suffix(user_text).endswith(PEDAGOGY_SUFFIX_MARKER))


class HarnessResolvePromptTest(unittest.TestCase):
    def test_resolve_prompt_distinguishes_overall_eval(self):
        from harness.prompts import HARNESS_RESOLVE_SYSTEM_PROMPT, build_resolve_messages
        self.assertIn("整体评价", HARNESS_RESOLVE_SYSTEM_PROMPT)
        self.assertIn("focus_node_ids: []", HARNESS_RESOLVE_SYSTEM_PROMPT)
        msgs = build_resolve_messages({"nodes": [], "edges": []}, "你觉得这个做的怎么样")
        self.assertIn("整体评价", msgs[0]["content"])


class HarnessHistoryBlockTest(unittest.TestCase):
    def test_history_block_compresses_old_entries(self):
        from harness.review import _history_block
        history = []
        for i in range(8):
            history.append({"role": "user", "instruction": "指令" + str(i) + "长" * 200})
            history.append({"role": "assistant", "summary": "摘要" + str(i) + "长" * 200,
                            "operations": [{"op": "add_edge", "id": "e" + str(i)}]})
        block = _history_block(history)
        # 最近 6 条详细（3 条助手含操作摘要），更早压缩
        self.assertEqual(block.count("；操作："), 3)
        self.assertIn("1. 用户：指令0", block)
        self.assertNotIn("指令0" + "长" * 200, block)
        lines = block.split("\n")
        first = lines[1]
        self.assertLessEqual(len(first), 130)
        self.assertIn("；操作：add_edge(e7)", block)


class FocusSubgraphTest(unittest.TestCase):
    def test_focus_subgraph_keeps_neighborhood(self):
        from harness.review import _focus_subgraph
        snap = {
            "nodes": [
                {"id": "A", "kind": "human_note", "label": "导数"},
                {"id": "B", "kind": "module", "module_key": "physics", "label": "物理视角"},
                {"id": "C", "kind": "human_note", "label": "极限"},
                {"id": "D", "kind": "human_note", "label": "远节点"},
                {"id": "E", "kind": "ai_eval", "label": "AI 评价"},
            ],
            "edges": [
                {"key": "A->B", "from": "A", "to": "B"},
                {"key": "C->A", "from": "C", "to": "A"},
                {"key": "D->C", "from": "D", "to": "C"},
            ],
        }
        sub = _focus_subgraph(snap, ["A"], max_hops=1, max_nodes=40)
        self.assertIsNotNone(sub)
        ids = {str(n["id"]) for n in sub["nodes"]}
        self.assertIn("A", ids)
        self.assertIn("B", ids)
        self.assertIn("C", ids)
        self.assertNotIn("D", ids)
        self.assertIn("E", ids)
        self.assertEqual(sub["omitted_node_count"], 1)
        self.assertEqual(len(sub["edges"]), 2)

    def test_focus_subgraph_none_without_focus(self):
        from harness.review import _focus_subgraph
        snap = {"nodes": [{"id": "A", "kind": "human_note"}], "edges": []}
        self.assertIsNone(_focus_subgraph(snap, []))


class QuizWeakSnapshotPromptTest(unittest.TestCase):
    """M2（P0-A 检测闭环）：检测侧薄弱点随快照进提示词，并明文禁止状态类图元素。"""

    def _snapshot(self):
        return {
            "nodes": [{"id": "A", "kind": "human_note", "label": "简谐运动"}],
            "edges": [],
            "quiz_weak": [
                {"title": "等时性", "wrong": 2, "mastery": 40, "sessionId": "sess_x"},
            ],
        }

    def test_review_prompt_forbids_state_nodes(self):
        from harness.prompts import HARNESS_SYSTEM_PROMPT
        # 快照字段本身要被提示词解释（否则模型把 quiz_weak 当节点数据）
        self.assertIn("quiz_weak", HARNESS_SYSTEM_PROMPT)
        # 只许口头提示 + 内容性动作，禁状态类图元素（网无状态立场）
        for token in ("禁止", "染色", "徽标", "内容性"):
            self.assertIn(token, HARNESS_SYSTEM_PROMPT)
        self.assertIn("口头", HARNESS_SYSTEM_PROMPT)

    def test_quiz_weak_reaches_review_user_message(self):
        from harness.prompts import build_review_messages
        messages = build_review_messages(self._snapshot(), "梳理一下这张图")
        user_text = messages[1]["content"]
        self.assertIn("quiz_weak", user_text)
        self.assertIn("等时性", user_text)
        # 系统提示词同时在场（两者缺一都会让模型失去约束）
        self.assertIn("quiz_weak", messages[0]["content"])

    def test_snapshot_without_weak_stays_clean(self):
        from harness.prompts import build_review_messages
        messages = build_review_messages({"nodes": [], "edges": []}, "梳理一下这张图")
        self.assertNotIn("quiz_weak", messages[1]["content"])

    def test_normalize_snapshot_keeps_weak_field(self):
        # 快照进入 harness 前会过 normalize_snapshot：附加字段不能被丢掉
        snap = normalize_snapshot(self._snapshot())
        self.assertIn("quiz_weak", snap)
        self.assertEqual(snap["quiz_weak"][0]["title"], "等时性")

    def test_focus_subgraph_keeps_weak_field(self):
        # 大图降采样走 _focus_subgraph：薄弱点不是图元素，必须原样带过去
        from harness.review import _focus_subgraph
        sub = _focus_subgraph(self._snapshot(), ["A"], max_hops=1, max_nodes=40)
        self.assertIsNotNone(sub)
        self.assertEqual(sub.get("quiz_weak"), self._snapshot()["quiz_weak"])

    def test_normalize_quiz_weak_sanitizes(self):
        from harness.core import normalize_quiz_weak
        self.assertEqual(normalize_quiz_weak(None), [])
        self.assertEqual(normalize_quiz_weak("不是数组"), [])
        # 无标题/非字典条目丢弃；数字字段安全转换
        cleaned = normalize_quiz_weak([
            {"title": "", "wrong": 1},
            "junk",
            {"title": "等时性", "wrong": "2", "mastery": None},
        ])
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["wrong"], 2)
        self.assertEqual(cleaned[0]["mastery"], 0)
        # 条数上限（当前会话 Top3）
        self.assertEqual(len(normalize_quiz_weak([{"title": f"t{i}"} for i in range(10)])), 3)

    def test_review_graph_actually_sends_weak_points(self):
        """端到端（normalize → 子图/压缩 → 提示词 → 模型调用）：薄弱点必须真的发出去。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["messages"] = messages
            return {
                "content": '{"summary": "等时性你错了 2 次，建议优先重学", "operations": []}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            asyncio.run(review_mod.review_graph(
                self._snapshot(),
                "梳理一下这张图",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json",
                self_check="off",
            ))
        joined = "\n".join(str(m.get("content") or "") for m in captured["messages"])
        self.assertIn("等时性", joined)
        # 模型侧的唯一防线（禁止状态类图元素）必须与快照同时到场
        self.assertIn("禁止", joined)


class ContinentSharedSnapshotPromptTest(unittest.TestCase):
    """大陆计划 v3（Φ 摆渡）：跨画布共享点随快照进提示词，Φ 只口头建议、不落图操作。"""

    def _snapshot(self):
        return {
            "nodes": [{"id": "A", "kind": "human_note", "label": "阻尼振动"}],
            "edges": [],
            "continent_shared": [
                {"label": "振动", "kind": "title", "my_title": "阻尼振动",
                 "peer_title": "非线性振动", "peer_session": "傅里叶分析"},
            ],
        }

    def test_review_prompt_explains_field_and_forbids_ops(self):
        from harness.prompts import HARNESS_SYSTEM_PROMPT
        self.assertIn("continent_shared", HARNESS_SYSTEM_PROMPT)
        # Φ 摆渡口径：只许口头建议去大陆连接，严禁输出图操作（跨画布边不归本画布管）
        prompt_fragment_ok = "严禁为此输出任何 operations" in HARNESS_SYSTEM_PROMPT
        self.assertTrue(prompt_fragment_ok)
        self.assertIn("大陆", HARNESS_SYSTEM_PROMPT)

    def test_continent_shared_reaches_review_user_message(self):
        from harness.prompts import build_review_messages
        messages = build_review_messages(self._snapshot(), "梳理一下这张图")
        user_text = messages[1]["content"]
        self.assertIn("continent_shared", user_text)
        self.assertIn("非线性振动", user_text)
        self.assertIn("continent_shared", messages[0]["content"])

    def test_snapshot_without_shared_stays_clean(self):
        from harness.prompts import build_review_messages
        messages = build_review_messages({"nodes": [], "edges": []}, "梳理一下这张图")
        self.assertNotIn("continent_shared", messages[1]["content"])

    def test_normalize_snapshot_keeps_shared_field(self):
        snap = normalize_snapshot(self._snapshot())
        self.assertIn("continent_shared", snap)
        self.assertEqual(snap["continent_shared"][0]["peer_session"], "傅里叶分析")

    def test_focus_subgraph_keeps_shared_field(self):
        from harness.review import _focus_subgraph
        sub = _focus_subgraph(self._snapshot(), ["A"], max_hops=1, max_nodes=40)
        self.assertIsNotNone(sub)
        self.assertEqual(sub.get("continent_shared"), self._snapshot()["continent_shared"])

    def test_normalize_continent_shared_sanitizes(self):
        from harness.core import normalize_continent_shared
        self.assertEqual(normalize_continent_shared(None), [])
        self.assertEqual(normalize_continent_shared({"label": "x"}), [])
        cleaned = normalize_continent_shared([
            {"label": "", "kind": "title"},
            "junk",
            {"label": "振动", "kind": "weird", "my_title": "阻尼振动"},
        ])
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["kind"], "title")  # 非法 kind 收敛回 title
        self.assertEqual(cleaned[0]["my_title"], "阻尼振动")
        self.assertEqual(cleaned[0]["peer_title"], "")
        # 条数上限（大陆共享点最多 4 条）
        self.assertEqual(len(normalize_continent_shared(
            [{"label": f"t{i}"} for i in range(10)])), 4)

    def test_review_graph_actually_sends_shared_points(self):
        """端到端：共享点必须真的穿过 normalize/子图到达模型消息。"""
        import asyncio
        import unittest.mock
        from harness import review as review_mod

        captured = {}

        async def fake_call(messages, model, max_tokens, tools=None, tool_choice=None, json_mode=False):
            captured["messages"] = messages
            return {
                "content": '{"summary": "「阻尼振动」和你在「傅里叶分析」学的「非线性振动」共享「振动」，可以打开知识大陆连起来", "operations": []}',
                "tool_calls": [],
            }

        with unittest.mock.patch.object(llm_runtime_mod, "_call_model", new=fake_call):
            asyncio.run(review_mod.review_graph(
                self._snapshot(),
                "梳理一下这张图",
                model={"provider": "opencode", "model": "m", "base_url": "https://x", "api_key": ""},
                mode="json",
                self_check="off",
            ))
        joined = "\n".join(str(m.get("content") or "") for m in captured["messages"])
        self.assertIn("非线性振动", joined)
        self.assertIn("大陆", joined)


if __name__ == '__main__':
    unittest.main()
