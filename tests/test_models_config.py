"""T284 → 步骤 06：模型配置本机共享（GET/POST /api/models/config，方案甲）。

本组用例钉死：共享配置读写往返、服务端打 updatedAt 与单调 revision、形状校验
与消毒、共享生效（切账号不换配置/Key）、已删账号 404 带墓碑头（走 _account_id
单一咽喉）、baseRevision 冲突 409 回 canonical、增量模式只重放本次改动条目、
删钥新字段 clearModelIds/clearProviderKeys 不与同名 provider/id 互伤。
Run: python3 -m pytest tests/test_models_config.py -q
"""

import json
import pathlib

from route_test_base import RouteTestBase
from server import accounts as accounts_mod


BLOB = {
    "userModels": [
        {"id": "model_abc123456789", "provider": "deepseek", "model": "deepseek-chat",
         "apiKey": "sk-test-key", "baseUrl": "", "createdAt": 1728600000000},
    ],
    "modelGroupKeys": {"deepseek": "sk-group-key"},
    "activeModels": {"agent_model": "model_abc123456789", "agent_thinking": "high",
                     "html_model": "", "html_thinking": ""},
}


def _register(account: str) -> None:
    accounts_mod._ENSURED.clear()
    accounts_mod._REGISTRY_CACHE["key"] = None
    accounts_mod._REGISTRY_CACHE["entries"] = {}
    accounts_mod.register_account(account)
    accounts_mod.ensure_account(account)


class ModelsConfigRouteTest(RouteTestBase):
    def test_get_fresh_account_returns_empty_and_creates_nothing(self):
        resp = self.client.get("/api/models/config")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["userModels"], [])
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertEqual(data["activeModels"], {})
        self.assertEqual(data["updatedAt"], 0)
        self.assertEqual(data["revision"], 0)
        self.assertEqual(data["scope"], "machine")
        # 读路径刻意不 ensure：不建目录不落文件（共享根 models.json 也不该被创建）
        shared_models = pathlib.Path(self._td.name) / "models.json"
        self.assertFalse(shared_models.exists())
        account_models = pathlib.Path(self._td.name) / "users" / "default" / "models.json"
        self.assertFalse(account_models.exists())

    def test_post_roundtrip_and_server_stamped_updatedat(self):
        resp = self.client.post("/api/models/config", json=BLOB)
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["revision"], 1)
        self.assertEqual(body["scope"], "machine")
        ts = body["updatedAt"]
        self.assertGreater(ts, 0)
        # 回包即 canonical 配置：含最终 userModels（脱敏）与槽位
        self.assertEqual(len(body["userModels"]), 1)
        self.assertNotIn("apiKey", body["userModels"][0])
        self.assertEqual(body["activeModels"]["agent_model"], "model_abc123456789")
        # 客户端伪造的 updatedAt 不被采纳（时间戳由服务端打）
        resp2 = self.client.post("/api/models/config", json={**BLOB, "updatedAt": 12345.0})
        self.assertNotEqual(resp2.json()["updatedAt"], 12345.0)
        self.assertEqual(resp2.json()["revision"], 2)
        data = self.client.get("/api/models/config").json()
        self.assertEqual(len(data["userModels"]), 1)
        self.assertNotIn("apiKey", data["userModels"][0])
        self.assertTrue(data["userModels"][0]["hasKey"])
        self.assertEqual(data["userModels"][0]["keySource"], "model")
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertTrue(data["groupKeyStatus"]["deepseek"]["hasKey"])
        self.assertEqual(data["activeModels"]["agent_model"], "model_abc123456789")
        self.assertEqual(data["activeModels"]["agent_thinking"], "high")
        self.assertEqual(data["revision"], 2)

    def test_post_sanitizes_non_scalar_fields(self):
        dirty = {
            "userModels": [{"id": "m1", "nested": {"x": 1}, "list": [1, 2]}],
            "modelGroupKeys": {"deepseek": "sk-group"},
            "activeModels": {"agent_model": "m1"},
        }
        self.assertEqual(self.client.post("/api/models/config", json=dirty).status_code, 200)
        data = self.client.get("/api/models/config").json()
        self.assertNotIn("nested", data["userModels"][0])
        self.assertNotIn("list", data["userModels"][0])
        self.assertEqual(data["userModels"][0]["id"], "m1")

    def test_post_validates_shapes(self):
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": "not-a-list", "modelGroupKeys": {}, "activeModels": {}}).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": ["not-a-dict"], "modelGroupKeys": {}, "activeModels": {}}).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": [], "activeModels": {}}).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": []}).status_code, 400)

    def test_disabled_providers_roundtrip_and_sanitize(self):
        # 供应商级停用表（2026-11-19）：只收布尔真值、键长限幅；旧客户端不传按空表覆盖
        blob = {**BLOB, "disabledProviders": {"openasi": True, "duckai": "yes", 123: True}}
        self.assertEqual(self.client.post("/api/models/config", json=blob).status_code, 200)
        data = self.client.get("/api/models/config").json()
        # "yes" 是字符串不是布尔 → 丢弃；数字键转字符串保留
        self.assertEqual(data["disabledProviders"], {"openasi": True, "123": True})
        # 旧客户端（不带该键）整包上传 → 覆盖为空表（与 activeModels 同「新盖旧」口径）
        self.assertEqual(self.client.post("/api/models/config", json=BLOB).status_code, 200)
        self.assertEqual(self.client.get("/api/models/config").json()["disabledProviders"], {})

    def test_get_fresh_account_disabled_providers_empty(self):
        data = self.client.get("/api/models/config").json()
        self.assertEqual(data["disabledProviders"], {})

    def test_post_rejects_oversized_model_list(self):
        bloated = {**BLOB, "userModels": [{"id": f"m{i}"} for i in range(1001)]}
        self.assertEqual(self.client.post("/api/models/config", json=bloated).status_code, 400)

    def test_shared_across_accounts(self):
        """方案甲：模型与密钥本机共享——切学习档案不换配置/Key。"""
        _register("alice")
        self.client.post("/api/models/config?account_id=alice", json=BLOB)
        # default 域读到的就是同一份共享配置
        data = self.client.get("/api/models/config").json()
        self.assertEqual(len(data["userModels"]), 1)
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertTrue(data["groupKeyStatus"]["deepseek"]["hasKey"])
        # 反方向：default 修改后 alice 读到同一份
        self.client.post("/api/models/config", json={**BLOB, "activeModels": {"agent_model": "model_abc123456789", "agent_thinking": "low"}})
        alice = self.client.get("/api/models/config?account_id=alice").json()
        self.assertEqual(alice["activeModels"]["agent_thinking"], "low")
        self.assertEqual(alice["revision"], 2)

    def test_unregistered_account_404_with_gone_marker(self):
        resp = self.client.get("/api/models/config?account_id=ghost")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(resp.headers.get("X-Phymathia-Account-Gone"), "1")

    def test_deleted_account_404_with_gone_marker(self):
        _register("bob")
        self.assertEqual(
            self.client.post("/api/models/config?account_id=bob", json=BLOB).status_code, 200)
        resp = self.client.post("/api/accounts/delete", json={"account_id": "bob"})
        self.assertEqual(resp.status_code, 200)
        # 删除后（保留期内＝墓碑态）读写都 404 且带标记头（共享配置仍在，账号门禁照旧）
        resp = self.client.get("/api/models/config?account_id=bob")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(resp.headers.get("X-Phymathia-Account-Gone"), "1")
        resp = self.client.post("/api/models/config?account_id=bob", json=BLOB)
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(resp.headers.get("X-Phymathia-Account-Gone"), "1")

    # ===== 步骤 06 · D5-3 revision + 409 + 增量重放 =====

    def test_base_revision_conflict_returns_409_with_canonical_config(self):
        first = self.client.post("/api/models/config", json=BLOB)
        self.assertEqual(first.json()["revision"], 1)
        # 另一标签页先写了一次（revision → 2）
        self.client.post("/api/models/config", json={
            **BLOB,
            "baseRevision": 1,
            "userModels": [{**BLOB["userModels"][0], "id": "model_other", "model": "deepseek-reasoner"}],
        })
        # 持旧 baseRevision=1 的请求 → 409 + 最新 canonical 配置
        stale = self.client.post("/api/models/config", json={
            **BLOB, "baseRevision": 1,
        })
        self.assertEqual(stale.status_code, 409)
        body = stale.json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "revision_conflict")
        self.assertEqual(body["revision"], 2)
        self.assertEqual(body["config"]["revision"], 2)
        self.assertEqual(sorted(m["id"] for m in body["config"]["userModels"]),
                         ["model_abc123456789", "model_other"])
        self.assertNotIn("apiKey", json.dumps(body["config"]))

    def test_incremental_upsert_and_delete_only_touch_changed_entries(self):
        """D5-3：409 重拉后只重放本次改动条目，不拿旧整包快照盖掉别人改的另一条。"""
        seed = self.client.post("/api/models/config", json={
            "userModels": [
                {"id": "m_a", "provider": "deepseek", "model": "deepseek-chat", "baseUrl": ""},
                {"id": "m_b", "provider": "deepseek", "model": "deepseek-reasoner", "baseUrl": ""},
            ],
            "modelGroupKeys": {"deepseek": "sk-g"},
            "activeModels": {"agent_model": "m_a"},
        })
        self.assertEqual(seed.json()["revision"], 1)
        # 标签页 A 加一条新模型（增量：只发 m_new）
        r1 = self.client.post("/api/models/config", json={
            "baseRevision": 1,
            "userModels": [{"id": "m_new", "provider": "openai", "model": "gpt-4o-mini", "apiKey": "sk-new-12345678"}],
            "activeModels": {"agent_model": "m_new"},
        })
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["revision"], 2)
        self.assertEqual(sorted(m["id"] for m in r1.json()["userModels"]), ["m_a", "m_b", "m_new"])
        # 标签页 B 在重拉后只重放自己改的 m_b（改 model 名），m_new 不受影响
        r2 = self.client.post("/api/models/config", json={
            "baseRevision": 2,
            "userModels": [{"id": "m_b", "provider": "deepseek", "model": "deepseek-v4", "baseUrl": ""}],
        })
        self.assertEqual(r2.status_code, 200)
        by_id = {m["id"]: m for m in r2.json()["userModels"]}
        self.assertEqual(by_id["m_b"]["model"], "deepseek-v4")
        self.assertEqual(by_id["m_new"]["model"], "gpt-4o-mini")
        self.assertEqual(by_id["m_a"]["model"], "deepseek-chat")
        # activeModels 未在增量请求里提供 → 保持上次值
        self.assertEqual(r2.json()["activeModels"]["agent_model"], "m_new")
        # 删除条目：deleteModelIds 只删点名条目并清理悬空槽位引用
        r3 = self.client.post("/api/models/config", json={
            "baseRevision": 3,
            "userModels": [],
            "deleteModelIds": ["m_new"],
        })
        self.assertEqual(r3.status_code, 200)
        self.assertEqual(sorted(m["id"] for m in r3.json()["userModels"]), ["m_a", "m_b"])
        self.assertEqual(r3.json()["activeModels"]["agent_model"], "")
        # 密钥：删除条目不等于删钥（缺钥＝不知道），m_new 的 key 仍保留
        auth = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"].get("m_new"), "sk-new-12345678")

    def test_clear_model_ids_and_provider_keys_do_not_cross_delete(self):
        """拆 clearModelIds/clearProviderKeys：模型 id 与 provider 同名时不互伤。"""
        self.client.post("/api/models/config", json={
            "userModels": [
                {"id": "same", "provider": "deepseek", "model": "deepseek-chat", "apiKey": "sk-entry-1111"},
            ],
            "modelGroupKeys": {"same": "sk-group-2222", "deepseek": "sk-group-3333"},
            "activeModels": {},
        })
        # 只清模型条目钥（id='same'）：provider='same' 的组钥必须保留
        r1 = self.client.post("/api/models/config", json={
            "userModels": [{"id": "same", "provider": "deepseek", "model": "deepseek-chat"}],
            "modelGroupKeys": {},
            "activeModels": {},
            "clearModelIds": ["same"],
        })
        self.assertEqual(r1.status_code, 200)
        auth = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertNotIn("same", auth["modelKeys"])
        self.assertEqual(auth["groupKeys"].get("same"), "sk-group-2222")
        self.assertEqual(auth["groupKeys"].get("deepseek"), "sk-group-3333")
        # 只清供应商组钥（provider='same'）：模型条目钥不参与（已清），deepseek 组钥保留
        r2 = self.client.post("/api/models/config", json={
            "userModels": [{"id": "same", "provider": "deepseek", "model": "deepseek-chat"}],
            "modelGroupKeys": {},
            "activeModels": {},
            "clearProviderKeys": ["same"],
        })
        self.assertEqual(r2.status_code, 200)
        auth = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertNotIn("same", auth["groupKeys"])
        self.assertEqual(auth["groupKeys"].get("deepseek"), "sk-group-3333")
        self.assertNotIn("deepseek", auth["modelKeys"])

    def test_incremental_requires_valid_base_revision(self):
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": {}, "baseRevision": "x",
        }).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": {}, "baseRevision": -1,
        }).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": {},
            "clearModelIds": "m1",
        }).status_code, 400)
        self.assertEqual(self.client.post("/api/models/config", json={
            "userModels": [], "modelGroupKeys": {}, "activeModels": {},
            "clearProviderKeys": "deepseek",
        }).status_code, 400)
