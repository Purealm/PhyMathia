"""上下文预览（server/context_preview.py）契约测试（Q5-P / A-3 / T291）。

保留两条同构性守护并升级为整包口径：
1. 门禁同构：旧 query 预览的 410/400 门禁与 `/api/models/chat` 判在同一件事上；
2. 预览＝打包：返回 `{messages, count, total_chars, est_tokens, budget_tokens, over_budget, manifest}`
   七键，内部调同一 `build_package(..., purpose='preview')`，支持 POST 同任务单与旧 GET query。
"""

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for p in (ROOT, os.path.join(ROOT, "src")):
    if p not in sys.path:
        sys.path.insert(0, p)

from server.config import LEVEL_PROMPTS, STYLE_PROMPTS, build_pedagogy_suffix  # noqa: E402
from server.prompts import BRANCH_SYSTEM_PROMPT, DIRECT_SYSTEM_PROMPT, MODULE_SYSTEM_PROMPT, VIZ_SPEC_SYSTEM_ADDENDUM  # noqa: E402
from route_test_base import RouteTestBase  # noqa: E402

PREVIEW = "/api/context/preview"
CHAT = "/api/models/chat"
REQUIRED_KEYS = {"messages", "count", "total_chars", "est_tokens", "budget_tokens", "over_budget", "manifest"}


class GateIsomorphismTest(RouteTestBase):
    def _get(self, **params):
        return self.client.get(PREVIEW, params=params)

    def test_workflow_uses_module_system_prompt(self):
        r = self._get(prompt="讲讲梯度", workflow=1)
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(set(out.keys()), REQUIRED_KEYS)
        self.assertEqual(out["messages"][0]["content"], MODULE_SYSTEM_PROMPT)
        self.assertIn("manifest", out)

    def test_quick_always_410_even_with_anchor(self):
        for params in (
            {"prompt": "在吗", "quick": 1},
            {"prompt": "在吗", "quick": 1, "branch_id": "br_1"},
            {"quick": 1, "workflow": 1},
        ):
            r = self._get(**params)
            self.assertEqual(r.status_code, 410, (params, r.text))
            self.assertIn("quick", str(r.json().get("detail")))

    def test_quick_code_and_cause_fields_present(self):
        r = self._get(prompt="在吗", quick=1)
        self.assertEqual(r.status_code, 410)
        body = r.json()
        self.assertEqual(body.get("code"), "retired_linear_chat")
        self.assertEqual(body.get("cause"), "quick")

    def test_prompt_without_anchor_410(self):
        r = self._get(prompt="裸问题无锚")
        self.assertEqual(r.status_code, 410)
        self.assertEqual(r.json().get("code"), "retired_linear_chat")

    def test_anchored_prompts_pass(self):
        for params in (
            {"prompt": "继续", "branch_id": "br_1"},
            {"prompt": "继续", "graph_path": json.dumps([{"kind": "answer", "timestamp": 1}])},
            {"prompt": "继续", "workflow": 1},
        ):
            r = self._get(**params)
            self.assertEqual(r.status_code, 200, (params, r.text))

    def test_malformed_graph_path_is_rejected_400(self):
        for raw, expected in (
            ("{bad json", "graph_path must be valid JSON"),
            ("{}", "graph_path must be a list"),
            ('["x"]', "each item of graph_path must be an object"),
        ):
            r = self._get(prompt="讲讲", branch_id="br_1", graph_path=raw)
            self.assertEqual(r.status_code, 400, r.text)
            self.assertEqual(r.json().get("detail"), expected)

    def test_post_workflow_context_non_dict_rejected_400(self):
        r = self.client.post(PREVIEW, json={"workflow_context": "bad", "prompt": "x"})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json().get("detail"), "workflow_context must be an object")

    def test_chat_endpoint_agrees_on_410_cases(self):
        for params in (
            {"prompt": "无锚", "quick": 0},
            {"prompt": "在吗", "quick": 1},
            {"prompt": "在吗", "quick": 1, "branch_id": "br_1"},
        ):
            prev = self._get(**params)
            chat_body = {
                "prompt": params.get("prompt", ""),
                "quick": params.get("quick", 0),
                "branch_id": params.get("branch_id", ""),
                "provider": "deepseek", "api_key": "k", "model": "deepseek-chat",
            }
            chat = self.client.post(CHAT, json=chat_body)
            self.assertEqual(prev.status_code, 410, (params, prev.text))
            self.assertEqual(chat.status_code, 410, (params, chat.text))


class PreviewAssemblyTest(RouteTestBase):
    def test_direct_workflow_uses_direct_system_prompt(self):
        r = self.client.get(PREVIEW, params={"prompt": "简谐运动周期", "workflow": 1, "node_kind": "direct"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["messages"][0]["content"], DIRECT_SYSTEM_PROMPT)

    def test_non_workflow_uses_branch_system_prompt(self):
        r = self.client.get(PREVIEW, params={"prompt": "讲讲梯度", "branch_id": "br_1"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["messages"][0]["content"], BRANCH_SYSTEM_PROMPT)

    def test_viz_spec_addendum_only_for_viz_target(self):
        a = self.client.get(PREVIEW, params={"prompt": "画图", "workflow": 1, "node_kind": "module", "source_module": "viz", "viz_spec": 1}).json()
        b = self.client.get(PREVIEW, params={"prompt": "讲讲", "workflow": 1, "node_kind": "module", "source_module": "physics", "viz_spec": 1}).json()
        self.assertEqual(a["messages"][0]["content"], MODULE_SYSTEM_PROMPT + "\n\n" + VIZ_SPEC_SYSTEM_ADDENDUM)
        self.assertEqual(b["messages"][0]["content"], MODULE_SYSTEM_PROMPT)

    def test_pedagogy_suffix_on_last_user_and_stats_consistent(self):
        r = self.client.get(PREVIEW, params={
            "prompt": "讲讲梯度", "branch_id": "br_1", "level": "research",
            "style": "intuitive", "custom_style": "多举生活实例",
        })
        self.assertEqual(r.status_code, 200)
        out = r.json()
        last = out["messages"][-1]
        self.assertEqual(last["role"], "user")
        self.assertTrue(last["content"].endswith(build_pedagogy_suffix("research", "intuitive", "多举生活实例")))
        self.assertNotIn(STYLE_PROMPTS["intuitive"], out["messages"][0]["content"])
        self.assertEqual(out["total_chars"], sum(len(m["content"]) for m in out["messages"]))
        self.assertEqual(out["over_budget"], out["est_tokens"] > out["budget_tokens"])
        self.assertEqual(out["count"], len(out["messages"]))

    def test_unknown_level_style_fall_back(self):
        r = self.client.get(PREVIEW, params={"prompt": "讲讲", "branch_id": "br_1", "level": "bad", "style": "bad"})
        self.assertTrue(r.json()["messages"][-1]["content"].endswith(build_pedagogy_suffix("university", "default")))

    def test_manifest_distinguishes_mode_and_sources(self):
        r = self.client.post(PREVIEW, json={"task_kind": "quiz_generate", "content": "勾股定理", "question_count": 2})
        self.assertEqual(r.status_code, 200, r.text)
        m = r.json()["manifest"]
        self.assertEqual(m["mode"], 3)
        self.assertEqual(m["profile_fact_ids"], [])
