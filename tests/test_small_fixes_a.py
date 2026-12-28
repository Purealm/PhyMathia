"""组合 A 纯后端小修补回归（2026-12-28）：#559 / #547 / #564 / #548 / #551。

- #559 harness/events.py：U+2028/U+2029 留在 JSON 字符串内不被 splitlines 切碎，seq 行号不漂移；
- #547 harness/semantic_recall.py：知识/公式桶签名含向量文本，同 id 改 summary/meaning 即重建；
- #564 src/server/models_routes.py：messages 直传附图保留原有图片部件（含路由级端到端断言）；
- #548 harness/workshop_agent.py：超 60 条保留最新尾部，切点落在工具批内时扩到所属 assistant；
- #551 清空全部会话 / 备份恢复：同步清理并重建可读 Markdown 归档，回滚与邻账号边界不破。
"""

from __future__ import annotations

import asyncio
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from route_test_base import RouteTestBase

from harness import events as events_mod
from harness import semantic_recall as sem
from harness import workshop_agent as agent_mod
from server import accounts as accounts_mod
from server import backup as backup_mod
from server import http_client as http_client_mod
from server import models_routes as models_routes_mod
from server import session_routes, storage, trash


class EventLogUnicodeSeparatorTest(unittest.TestCase):
    """#559：JSON 字符串里的 U+2028/U+2029 不是物理换行符。"""

    def setUp(self):
        self._old_dir = events_mod._EVENTS_DIR
        import tempfile
        self._td = tempfile.TemporaryDirectory()
        events_mod.set_events_dir(Path(self._td.name) / "events")

    def tearDown(self):
        events_mod.set_events_dir(self._old_dir)
        self._td.cleanup()

    def test_append_and_read_preserves_seq_and_text(self):
        sid = "phi_test_u2028"
        texts = [
            ("e1", "review", "第一行\u2028第二行"),
            ("e2", "review", "分号后\u2029继续段落"),
            ("e3", "applied", "普通结尾"),
        ]
        for eid, etype, body in texts:
            self.assertIsNotNone(events_mod.append_event(sid, {"id": eid, "type": etype, "body": body}))
        got = events_mod.read_events(sid, limit=10, include_snapshot=True)
        self.assertEqual([e["id"] for e in got], ["e1", "e2", "e3"])
        self.assertEqual([e["seq"] for e in got], [1, 2, 3])
        self.assertEqual([e["body"] for e in got], [t[2] for t in texts])

    def test_parse_lines_keeps_physical_lineno_with_crlf_and_bad_line(self):
        raw = '{"id":"a"}\r\n坏行\u2028不是合法JSON\r\n{"id":"b","v":"x\u2028y\u2029z"}\r\n'
        parsed = events_mod._parse_event_lines(raw)
        self.assertEqual(parsed, [
            (1, {"id": "a"}),
            (3, {"id": "b", "v": "x\u2028y\u2029z"}),
        ])

    def test_compaction_rewrite_keeps_seq_aligned(self):
        sid = "phi_test_u2028_compact"
        with patch.object(events_mod, "_COMPACT_SOFT_BYTES", 1), \
             patch.object(events_mod, "_COMPACT_MIN_INTERVAL", 0.0):
            for i in range(1, 4):
                events_mod.append_event(
                    sid, {"id": f"c{i}", "type": "applied",
                          "note": f"第{i}条\u2028含分隔符" + "长文" * 20},
                )
        got = events_mod.read_events(sid, limit=10, include_snapshot=True)
        self.assertEqual([e["id"] for e in got], ["c1", "c2", "c3"])
        self.assertEqual([e["seq"] for e in got], [1, 2, 3])
        self.assertIn("\u2028", got[1]["note"])


class SemanticKbSignatureContentTest(unittest.TestCase):
    """#547：同 key 原地改文本必须换桶签名，未变内容复用索引。"""

    def test_kb_and_formula_content_edit_invalidates_cache(self):
        account = "testkb547acct"
        sem._INDEX_CACHE.pop(account, None)
        self.addCleanup(sem._INDEX_CACHE.pop, account, None)

        for kind, field, extra_key in (("knowledge", "summary", "title"), ("formulas", "meaning", "concept")):
            with self.subTest(kind=kind):
                sem._INDEX_CACHE.pop(account, None)
                kb = {kind: [{"id": "item_1", extra_key: "法拉第定律", field: "磁通量变化产生感应电动势"}]}
                gather_calls = []

                def fake_gather(texts):
                    gather_calls.append(dict(texts))
                    return ({k: ([1.0, 0.0] if "磁通量" in v else [0.0, 1.0])
                             for k, v in texts.items()}, True)

                with patch.object(sem, "gather_vectors", new=fake_gather), \
                     patch.object(sem, "embed_texts", new=lambda ts: [[1.0, 0.0] for _ in ts]), \
                     patch.object(sem, "cosine", new=lambda a, b: sum(x * y for x, y in zip(a, b))):
                    first = asyncio.run(sem.semantic_kb_recall(kind, kb, "电磁感应", account=account))
                    self.assertEqual(len(first), 1)
                    self.assertEqual(len(gather_calls), 1)

                    # 内容未变：签名命中，不重复取向量
                    again = asyncio.run(sem.semantic_kb_recall(kind, kb, "电磁感应", account=account))
                    self.assertEqual(len(again), 1)
                    self.assertEqual(len(gather_calls), 1)

                    # 只改文本不改 key：必须换签名重建，且新向量不再命中旧语义查询
                    kb[kind][0][field] = "牛顿第三定律：作用力与反作用力等大反向"
                    after_edit = asyncio.run(sem.semantic_kb_recall(kind, kb, "电磁感应", account=account))
                    self.assertEqual(len(gather_calls), 2, "同 id 改文本后未重建向量桶（仍用陈旧签名）")
                    self.assertEqual(after_edit, [])


class _FakeHttpResponse:
    def __init__(self, status_code=200, json_body=None):
        self.status_code = status_code
        self._json_body = json_body

    @property
    def text(self):
        return json.dumps(self._json_body, ensure_ascii=False)

    def json(self):
        return self._json_body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise ValueError(f"HTTP {self.status_code}")

    async def aread(self):
        return self.text.encode("utf-8")

    async def aclose(self):
        return None


class _CaptureHttpClient:
    def __init__(self, responder):
        self.calls = []
        self._responder = responder

    def build_request(self, method, url, json=None, headers=None, timeout=None):
        return {"method": method, "url": url, "json": json, "headers": dict(headers or {})}

    async def send(self, req, stream=False):
        self.calls.append(req)
        return self._responder(req)

    async def post(self, url, json=None, headers=None, timeout=None):
        req = {"method": "POST", "url": url, "json": json, "headers": dict(headers or {})}
        self.calls.append(req)
        return self._responder(req)


class AttachImagesPreservePartsTest(RouteTestBase):
    """#564：_attach_images_to_last_user 与 /api/models/chat 直传分支。"""

    OLD_URL = "data:image/png;base64,OLDIMG111="
    NEW_URL = "data:image/png;base64,NEWIMG222="

    def test_helper_keeps_existing_parts_and_does_not_mutate_input(self):
        original_parts = [
            {"type": "text", "text": "带字修订"},
            {"type": "image_url", "image_url": {"url": self.OLD_URL}},
        ]
        messages = [
            {"role": "user", "content": "第一条普通文字"},
            {"role": "assistant", "content": "答"},
            {"role": "user", "content": original_parts},
        ]
        new_parts = [{"type": "image_url", "image_url": {"url": self.NEW_URL}}]
        out = models_routes_mod._attach_images_to_last_user(messages, new_parts)

        # 不改入参（浅拷贝契约）
        self.assertEqual(len(original_parts), 2)
        self.assertIs(out[0], messages[0])
        self.assertIsNot(out[2], messages[2])
        urls = [p["image_url"]["url"] for p in out[2]["content"] if p.get("type") == "image_url"]
        self.assertEqual(urls, [self.OLD_URL, self.NEW_URL])
        self.assertEqual(out[2]["content"][0], {"type": "text", "text": "带字修订"})

        # 纯字符串仍转 text 在前、图片在后；无 user 原样返回
        str_out = models_routes_mod._attach_images_to_last_user([{"role": "user", "content": "纯文本"}], new_parts)
        self.assertEqual(str_out[0]["content"], [{"type": "text", "text": "纯文本"}] + new_parts)
        no_user = [{"role": "assistant", "content": "只有助手"}]
        self.assertIs(models_routes_mod._attach_images_to_last_user(no_user, new_parts), no_user)

    def test_route_raw_messages_keeps_old_image_and_appends_new(self):
        r_cfg = self.client.post("/api/models/config", json={
            "userModels": [{
                "id": "m_img564", "provider": "openai", "model": "gpt-4o-mini",
                "baseUrl": "http://127.0.0.1:5065/v1", "apiKey": "sk-img-564-secret",
            }],
            "modelGroupKeys": {}, "activeModels": {},
        })
        self.assertEqual(r_cfg.status_code, 200)

        fake = _CaptureHttpClient(lambda req: _FakeHttpResponse(200, {
            "choices": [{"message": {"content": "pong"}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
        }))
        payload = {
            "provider": "openai", "model": "gpt-4o-mini", "model_config_id": "m_img564",
            "api_key": "", "stream": False,
            "messages": [
                {"role": "user", "content": [
                    {"type": "text", "text": "第一版"},
                    {"type": "image_url", "image_url": {"url": self.OLD_URL}},
                ]},
                {"role": "assistant", "content": "上一版回答"},
                {"role": "user", "content": "请再按新图修订"},
            ],
            "images": [self.NEW_URL],
        }
        with patch.object(http_client_mod, "get_http_client", return_value=fake):
            resp = self.client.post("/api/models/chat", json=payload)
        self.assertEqual(resp.status_code, 200, resp.text)

        chat_calls = [c for c in fake.calls if isinstance(c.get("json"), dict) and c["json"].get("messages")]
        self.assertTrue(chat_calls, "上游未收到带 messages 的请求体")
        sent_last = chat_calls[-1]["json"]["messages"][-1]["content"]
        sent_urls = [p["image_url"]["url"] for p in sent_last if p.get("type") == "image_url"]
        self.assertEqual(sent_urls, [self.NEW_URL])

        # 真正丢图场景：最后一条 user 的 content 已是多部件数组（含旧图）时再附新图
        fake.calls.clear()
        payload["messages"][-1] = {
            "role": "user",
            "content": [
                {"type": "text", "text": "请再按新图修订"},
                {"type": "image_url", "image_url": {"url": self.OLD_URL}},
            ],
        }
        with patch.object(http_client_mod, "get_http_client", return_value=fake):
            resp2 = self.client.post("/api/models/chat", json=payload)
        self.assertEqual(resp2.status_code, 200, resp2.text)
        chat_calls2 = [c for c in fake.calls if isinstance(c.get("json"), dict) and c["json"].get("messages")]
        last_content = chat_calls2[-1]["json"]["messages"][-1]["content"]
        urls2 = [p["image_url"]["url"] for p in last_content if p.get("type") == "image_url"]
        self.assertEqual(urls2, [self.OLD_URL, self.NEW_URL], "旧图被吞或新图未挂上")


class WorkshopKeepLatestWindowTest(unittest.TestCase):
    """#548：超 60 条留最新尾部；切点在工具批内时完整保留该 assistant+tools。"""

    def _assert_tool_pairs_valid(self, msgs):
        pending = None
        for m in msgs:
            role = m.get("role")
            if role == "tool":
                self.assertIsNotNone(pending, f"孤立 tool 消息：{m}")
                self.assertIn(m.get("tool_call_id"), pending, f"tool_call_id 不在本批调用里：{m}")
                pending.discard(m.get("tool_call_id"))
                if not pending:
                    pending = None
            else:
                self.assertIsNone(pending, "tool 批次未收齐就被下一条非 tool 消息打断")
                if role == "assistant" and m.get("tool_calls"):
                    pending = {tc["id"] for tc in m["tool_calls"]}

    def test_plain_long_history_keeps_newest_60(self):
        raw = [{"role": "user", "content": f"第{i}条"} for i in range(75)]
        clean = agent_mod.sanitize_workshop_messages(raw)
        self.assertEqual(len(clean), 60)
        self.assertEqual(clean[0]["content"], "第15条")
        self.assertEqual(clean[-1]["content"], "第74条")

    def test_cut_on_tool_batch_expands_to_owning_assistant(self):
        for k in (1, 2, 3):
            with self.subTest(cut_offset=k):
                prefix_n = 5  # assistant 落在索引 5，T1/T2/T3 在 6/7/8
                suffix_n = 56 + k  # 总长 5+4+(56+k)=65+k，切点起点 = 总长-60 = 5+k 落在 T_k
                raw = [{"role": "user", "content": f"前置{i}"} for i in range(prefix_n)]
                raw.append({
                    "role": "assistant", "content": "我来调用工具",
                    "tool_calls": [{"id": f"tc{j}", "type": "function",
                                    "function": {"name": "workshop_get_recipe", "arguments": "{}"}}
                                   for j in (1, 2, 3)],
                })
                raw.extend({"role": "tool", "tool_call_id": f"tc{j}", "content": "{}"} for j in (1, 2, 3))
                raw.extend({"role": "user", "content": f"后续{i}"} for i in range(suffix_n - 1))
                raw.append({"role": "user", "content": "最新一轮指令"})

                clean = agent_mod.sanitize_workshop_messages(raw)
                self.assertIsNotNone(clean)
                self.assertEqual(len(clean), 60 + k)
                self.assertEqual(clean[0]["role"], "assistant")
                self.assertEqual([tc["id"] for tc in clean[0]["tool_calls"]], ["tc1", "tc2", "tc3"])
                self.assertEqual([m["role"] for m in clean[1:4]], ["tool", "tool", "tool"])
                self.assertEqual(clean[-1]["content"], "最新一轮指令")
                self._assert_tool_pairs_valid(clean)

    def test_cut_exactly_on_assistant_keeps_window_and_pairs(self):
        raw = [{"role": "user", "content": f"前置{i}"} for i in range(5)]
        raw.append({"role": "assistant", "content": "", "tool_calls": [
            {"id": "t1", "type": "function", "function": {"name": "workshop_get_recipe", "arguments": "{}"}},
        ]})
        raw.append({"role": "tool", "tool_call_id": "t1", "content": "{}"})
        raw.extend({"role": "user", "content": f"后续{i}"} for i in range(58))
        # 总长 5+1+1+58 = 65，切点 = 5 正好落在 assistant 上
        clean = agent_mod.sanitize_workshop_messages(raw)
        self.assertEqual(len(clean), 60)
        self.assertEqual(clean[0]["role"], "assistant")
        self._assert_tool_pairs_valid(clean)
        self.assertEqual(clean[-1]["content"], "后续57")


class MessageArchiveLifecycleTest(RouteTestBase):
    """#551：清空全部与备份恢复的 Markdown 归档生命周期。"""

    def _seed_session(self, sid, title, text, ts=1000, nodes=None):
        paths = accounts_mod.ensure_account("default")
        paths.root.mkdir(parents=True, exist_ok=True)
        sessions = storage._read_json(paths.sessions_path, {}) or {}
        sessions[sid] = {"id": sid, "title": title, "sessionId": "",
                         "createdAt": ts, "updatedAt": ts}
        storage._write_json(paths.sessions_path, sessions)
        msgs = [{"role": "user", "content": text, "timestamp": ts}]
        storage._write_json(paths.messages_dir / f"{sid}.json", msgs)
        if nodes:
            storage.kv_write(f"graph:{sid}", {"customNodes": nodes}, account="default")
        archive = storage.write_message_archive(sid, msgs, "default")
        return paths, archive

    def test_clear_all_removes_own_archives_and_trash_restore_rebuilds(self):
        sid = "sess_clr_a10001"
        paths, archive = self._seed_session(sid, "待清空画布", "这段内容要被清空")
        self.assertIsNotNone(archive)
        self.assertTrue(archive.exists())

        # 邻账号归档与本账号非 md 文件都不能被连带删掉
        other_dir = storage.history_dir("bob")
        other_dir.mkdir(parents=True, exist_ok=True)
        other_md = other_dir / "鲍勃画布-bob99999.md"
        other_md.write_text("鲍勃的归档", encoding="utf-8")
        keep_txt = storage.history_dir("default") / "说明.txt"
        keep_txt.write_text("非归档文件", encoding="utf-8")

        asyncio.run(session_routes.api_clear_all_sessions(None))

        self.assertFalse(archive.exists(), "清空全部后旧 Markdown 归档仍残留")
        self.assertFalse((paths.messages_dir / f"{sid}.json").exists())
        self.assertTrue(other_md.exists(), "误删了邻账号的归档")
        self.assertTrue(keep_txt.exists(), "误删了 history 目录下的非 .md 文件")

        # 回收站恢复：不依赖被清的 .md，且按既有逻辑把归档重建回来
        items = trash.list_items(paths)
        hit = next(it for it in items if it.get("id") == sid)
        result = asyncio.run(session_routes.api_trash_restore(hit["key"], None))
        self.assertTrue(result["ok"])
        rebuilt = list(storage.history_dir("default").glob(f"*-{sid[-8:]}.md"))
        self.assertEqual(len(rebuilt), 1, "回收站恢复后归档未重建")
        self.assertIn("这段内容要被清空", rebuilt[0].read_text(encoding="utf-8"))

    def test_backup_replace_clears_stale_archives_and_rebuilds_fresh(self):
        old_sid = "sess_old_x20002"
        _, old_archive = self._seed_session(old_sid, "名单外旧画布", "备份里根本没有我")
        self.assertTrue(old_archive.exists())

        in_sid = "sess_in_y30003"
        _, stale_archive = self._seed_session(in_sid, "改标题前的旧名字", "旧版本消息正文")
        self.assertTrue(stale_archive.exists())
        stale_bytes = stale_archive.read_bytes()

        backup = {
            "sessions": {in_sid: {"id": in_sid, "title": "恢复后的新标题", "createdAt": 2000, "updatedAt": 2000}},
            "messages": {in_sid: [{"role": "user", "content": "备份里的新消息正文", "timestamp": 2000}]},
            "kv": {f"graph:{in_sid}": {"customNodes": [{"id": "n1", "kind": "human_note",
                                                        "label": "恢复节点标签", "content": "节点正文"}]}},
        }
        res = backup_mod._apply_restore(backup, True, account="default")
        self.assertTrue(res["ok"])

        self.assertFalse(old_archive.exists(), "replace 恢复没删掉备份名单外会话的旧归档")
        # 恢复后 sessions 与 kv 都已落盘，重建出的归档必须带新标题、新消息与新画布节点
        rebuilt = [p for p in storage.history_dir("default").glob(f"*-{in_sid[-8:]}.md")]
        self.assertEqual(len(rebuilt), 1, f"同一 sid 残留了多份标题版本归档：{rebuilt}")
        self.assertIn("恢复后的新标题", rebuilt[0].name)
        text = rebuilt[0].read_text(encoding="utf-8")
        self.assertIn("备份里的新消息正文", text)
        self.assertIn("恢复节点标签", text)
        self.assertNotIn("旧版本消息正文", text)
        self.assertNotEqual(rebuilt[0].read_bytes(), stale_bytes)

    def test_backup_merge_refreshes_touched_archive_and_keeps_untouched(self):
        keep_sid = "sess_keep_c40004"
        merge_sid = "sess_mrg_d50005"
        _, keep_md = self._seed_session(keep_sid, "不用动的画布", "保留原内容")
        _, merge_md = self._seed_session(merge_sid, "要合并的画布", "合并前旧消息", ts=1000)
        keep_bytes_before = keep_md.read_bytes()

        backup = {
            "sessions": {merge_sid: {"id": merge_sid, "title": "要合并的画布", "createdAt": 1000, "updatedAt": 3000}},
            "messages": {merge_sid: [{"role": "user", "content": "合并进来的新消息", "timestamp": 3000}]},
        }
        backup_mod._apply_restore(backup, False, account="default", conflict="newer")

        self.assertEqual(keep_md.read_bytes(), keep_bytes_before, "合并恢复误动了无关会话的归档")
        rebuilt = list(storage.history_dir("default").glob(f"*-{merge_sid[-8:]}.md"))
        self.assertEqual(len(rebuilt), 1)
        text = rebuilt[0].read_text(encoding="utf-8")
        self.assertIn("合并前旧消息", text)
        self.assertIn("合并进来的新消息", text)

    def test_rollback_restores_deleted_archives_and_removes_new_ones(self):
        keep_sid = "sess_rb_a60006"
        new_sid = "sess_rb_b70007"
        _, old_md = self._seed_session(keep_sid, "回滚前画布", "回滚前消息内容")
        old_bytes = old_md.read_bytes()

        backup = {
            "sessions": {
                keep_sid: {"id": keep_sid, "title": "回滚前画布", "createdAt": 1000, "updatedAt": 1000},
                new_sid: {"id": new_sid, "title": "恢复中途新建", "createdAt": 1000, "updatedAt": 1000},
            },
            "messages": {
                keep_sid: [{"role": "user", "content": "覆盖后的新正文", "timestamp": 2000}],
                new_sid: [{"role": "user", "content": "新会话的消息", "timestamp": 2000}],
            },
        }

        # 让 _rebuild_restored_archives 真跑完（已删旧 .md 并新建两份新 .md），随后立刻炸掉触发回滚
        orig_rebuild = backup_mod._rebuild_restored_archives

        def failing_after_rebuild(*args, **kwargs):
            orig_rebuild(*args, **kwargs)
            raise RuntimeError("模拟归档重建后发生异常")

        with patch.object(backup_mod, "_rebuild_restored_archives", side_effect=failing_after_rebuild):
            with self.assertRaises(RuntimeError):
                backup_mod._restore_backup(backup, True, account="default")

        self.assertTrue(old_md.exists(), "回滚后原有 .md 归档未恢复")
        self.assertEqual(old_md.read_bytes(), old_bytes, "回滚后旧 .md 字节不一致")
        new_mds = list(storage.history_dir("default").glob(f"*-{new_sid[-8:]}.md"))
        self.assertEqual(new_mds, [], "回滚后恢复过程中新建的 .md 未被清理")
        self.assertFalse((accounts_mod.resolve_paths("default").messages_dir / f"{new_sid}.json").exists())


if __name__ == "__main__":
    unittest.main()
