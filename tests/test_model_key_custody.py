"""阶段 2A 密钥后端代管与四级解析器专项测试（2026-12-27）。

覆盖实施计划 2A 节全部 10 项必测场景（均在隔离临时数据目录运行）：
1. GET /api/models/config 不回明文，返回 hasKey / keySource / keyHint（短 key <8 不露尾号）与 groupKeyStatus；
2. POST /api/models/config 响应不回明文，且 auth.json 正确落盘；
3. 缺省 apiKey 不丢钥；
4. 组密钥空串不删、clearKeys 才删，且删条目钥后有组钥自动回落 keySource='group'；
5. 掩码哨兵（****）在 POST 配置与 chat 代理均返回 400 且不污染 auth.json；
6. 服务端补钥覆盖 chat / probe / list / fix-formula / extract_knowledge（含 descriptor_model_config_id）；
7. 恶意 base_url（http://evil.invalid）不外送已存密钥（业务强制收敛、探活换域 400、组钥陌生域不补钥、显式新 key 对照）；
8. 本机共享（方案甲）：所有账号共用同一本机钥库（切账号不换 Key），陌生域名仍不外发已存钥；
9. harness 主模型与 fallback_models 按 model_config_id + account 各自补钥；
10. 损坏 auth.json 不被吞成无钥（chat 入口冒泡 503）。
"""

from harness import llm_runtime as llm_runtime_mod
import json
import pathlib
import unittest
from unittest.mock import patch

from route_test_base import RouteTestBase

from harness import review as harness_review
from server import accounts as accounts_mod
from server import http_client as http_client_mod
from server import model_auth


def _user_dir(base) -> pathlib.Path:
    """共享根目录（models.json / auth.json 本机共享层，不再按账号分目录）。"""
    return pathlib.Path(base)


def _register(account: str) -> None:
    accounts_mod._ENSURED.clear()
    accounts_mod._REGISTRY_CACHE["key"] = None
    accounts_mod._REGISTRY_CACHE["entries"] = {}
    accounts_mod.register_account(account)
    accounts_mod.ensure_account(account)


class _FakeResponse:
    def __init__(self, status_code=200, json_body=None, lines=None, text_body=""):
        self.status_code = status_code
        self._json_body = json_body
        self._lines = lines or []
        self._text_body = text_body

    @property
    def text(self):
        if self._text_body:
            return self._text_body
        if self._json_body is not None:
            return json.dumps(self._json_body, ensure_ascii=False)
        return ""

    def json(self):
        return self._json_body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise ValueError(f"HTTP {self.status_code}")

    async def aiter_lines(self):
        for line in self._lines:
            yield line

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

    async def get(self, url, headers=None, timeout=None):
        req = {"method": "GET", "url": url, "json": None, "headers": dict(headers or {})}
        self.calls.append(req)
        return self._responder(req)


class ModelKeyCustodyTest(RouteTestBase):
    def _seed_models(self, account_query=""):
        blob = {
            "userModels": [
                {
                    "id": "m_long",
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "baseUrl": "https://api.deepseek.com",
                    "apiKey": "sk-long-secret-a1b2",
                },
                {
                    "id": "m_short",
                    "provider": "openai",
                    "model": "gpt-4o-mini",
                    "baseUrl": "https://api.openai.com/v1",
                    "apiKey": "short1",  # < 8 字符
                },
                {
                    "id": "m_inherited",
                    "provider": "deepseek",
                    "model": "deepseek-reasoner",
                    "baseUrl": "https://api.deepseek.com",
                },
            ],
            "modelGroupKeys": {"deepseek": "sk-group-secret-9z8y"},
            "activeModels": {"agent_model": "m_long"},
        }
        resp = self.client.post(f"/api/models/config{account_query}", json=blob)
        self.assertEqual(resp.status_code, 200)
        return resp

    # 1. GET 不回明文 + 正确 hasKey/keySource/keyHint（含短密钥 <8）+ modelGroupKeys == {}
    def test_01_get_returns_no_plaintext_and_accurate_status(self):
        self._seed_models()
        resp = self.client.get("/api/models/config")
        self.assertEqual(resp.status_code, 200)
        raw = resp.text
        for secret in ("sk-long-secret-a1b2", "short1", "sk-group-secret-9z8y"):
            self.assertNotIn(secret, raw)
        data = resp.json()
        self.assertEqual(data["modelGroupKeys"], {})
        self.assertEqual(
            data["groupKeyStatus"],
            {"deepseek": {"hasKey": True, "keyHint": "****9z8y"}},
        )
        by_id = {m["id"]: m for m in data["userModels"]}
        for m in by_id.values():
            self.assertNotIn("apiKey", m)
        self.assertEqual(by_id["m_long"]["hasKey"], True)
        self.assertEqual(by_id["m_long"]["keySource"], "model")
        self.assertEqual(by_id["m_long"]["keyHint"], "****a1b2")
        self.assertEqual(by_id["m_short"]["hasKey"], True)
        self.assertEqual(by_id["m_short"]["keySource"], "model")
        self.assertEqual(by_id["m_short"]["keyHint"], "已配置")  # <8 不露尾号
        self.assertEqual(by_id["m_inherited"]["hasKey"], True)
        self.assertEqual(by_id["m_inherited"]["keySource"], "group")
        self.assertEqual(by_id["m_inherited"]["keyHint"], "****9z8y")

    # 2. POST 响应不回明文，且 auth.json 正确落盘
    def test_02_post_returns_no_plaintext_and_writes_authfile(self):
        resp = self._seed_models()
        for secret in ("sk-long-secret-a1b2", "short1", "sk-group-secret-9z8y"):
            self.assertNotIn(secret, resp.text)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertNotIn("modelKeys", body)
        self.assertNotIn("groupKeys", body)
        self.assertEqual(body["modelKeyStatus"]["m_long"]["keyHint"], "****a1b2")
        self.assertEqual(body["groupKeyStatus"]["deepseek"]["keyHint"], "****9z8y")
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"]["m_long"], "sk-long-secret-a1b2")
        self.assertEqual(auth["groupKeys"]["deepseek"], "sk-group-secret-9z8y")

    # 3. 缺省 apiKey 不丢钥
    def test_03_omitted_api_key_preserves_saved_key(self):
        self._seed_models()
        resp = self.client.post(
            "/api/models/config",
            json={
                "userModels": [
                    {"id": "m_long", "provider": "deepseek", "model": "deepseek-chat", "baseUrl": "https://api.deepseek.com"},
                ],
                "modelGroupKeys": {},
                "activeModels": {},
            },
        )
        self.assertEqual(resp.status_code, 200)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["modelKeys"]["m_long"], "sk-long-secret-a1b2")
        self.assertEqual(auth["groupKeys"]["deepseek"], "sk-group-secret-9z8y")

    # 4. 组密钥空串不删、clearKeys 才删；删条目钥后若组钥在则自动回落 group
    def test_04_group_key_empty_ignored_and_clear_keys_deletes(self):
        self._seed_models()
        # 加第二个组密钥以便验证不误伤
        self.client.post(
            "/api/models/config",
            json={"userModels": [], "modelGroupKeys": {"openai": "sk-openai-grp-1234"}, "activeModels": {}},
        )
        # 空串忽略
        r_empty = self.client.post(
            "/api/models/config",
            json={"userModels": [], "modelGroupKeys": {"deepseek": ""}, "activeModels": {}},
        )
        self.assertEqual(r_empty.status_code, 200)
        auth = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(auth["groupKeys"]["deepseek"], "sk-group-secret-9z8y")

        # 仅清空 m_long 条目钥 → 仍继承 deepseek 组钥
        r_clear_entry = self.client.post(
            "/api/models/config",
            json={
                "userModels": [{"id": "m_long", "provider": "deepseek", "model": "deepseek-chat", "baseUrl": "https://api.deepseek.com"}],
                "modelGroupKeys": {},
                "activeModels": {},
                "clearKeys": ["m_long"],
            },
        )
        self.assertEqual(r_clear_entry.status_code, 200)
        st = r_clear_entry.json()["modelKeyStatus"]["m_long"]
        self.assertEqual(st, {"hasKey": True, "keySource": "group", "keyHint": "****9z8y"})

        # clearKeys 清空 deepseek 组钥，openai 组钥不受影响
        r_clear_grp = self.client.post(
            "/api/models/config",
            json={
                "userModels": [{"id": "m_long", "provider": "deepseek", "model": "deepseek-chat", "baseUrl": "https://api.deepseek.com"}],
                "modelGroupKeys": {},
                "activeModels": {},
                "clearKeys": ["deepseek"],
            },
        )
        self.assertEqual(r_clear_grp.status_code, 200)
        auth2 = json.loads((_user_dir(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertNotIn("deepseek", auth2["groupKeys"])
        self.assertEqual(auth2["groupKeys"]["openai"], "sk-openai-grp-1234")
        self.assertEqual(
            r_clear_grp.json()["modelKeyStatus"]["m_long"],
            {"hasKey": False, "keySource": None, "keyHint": ""},
        )

    # 5. 掩码哨兵拒绝写入（400）且 auth.json 原字节不变
    def test_05_mask_sentinel_rejected_with_400(self):
        self._seed_models()
        auth_path = _user_dir(self._td.name) / "auth.json"
        before = auth_path.read_bytes()

        r1 = self.client.post(
            "/api/models/config",
            json={
                "userModels": [{"id": "m_long", "provider": "deepseek", "model": "deepseek-chat", "apiKey": "****a1b2"}],
                "modelGroupKeys": {},
                "activeModels": {},
            },
        )
        self.assertEqual(r1.status_code, 400)
        self.assertEqual(auth_path.read_bytes(), before)

        r2 = self.client.post(
            "/api/models/config",
            json={
                "userModels": [],
                "modelGroupKeys": {"deepseek": "****xxxx"},
                "activeModels": {},
            },
        )
        self.assertEqual(r2.status_code, 400)
        self.assertEqual(auth_path.read_bytes(), before)

        r3 = self.client.post(
            "/api/models/chat",
            json={
                "provider": "deepseek",
                "model": "deepseek-chat",
                "api_key": "****a1b2",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": False,
            },
        )
        self.assertEqual(r3.status_code, 400)

    # 6. 服务端补钥正常发上游：chat / probe / list / fix-formula / extract_knowledge（含 descriptor）
    def test_06_server_key_injection_across_endpoints(self):
        self._seed_models()
        # 给 descriptor 单独配一把易区分的 key
        self.client.post(
            "/api/models/config",
            json={
                "userModels": [
                    {
                        "id": "m_long",
                        "provider": "deepseek",
                        "model": "deepseek-chat",
                        "baseUrl": "https://api.deepseek.com",
                    },
                    {
                        "id": "m_desc",
                        "provider": "openai",
                        "model": "gpt-4o-mini",
                        "baseUrl": "https://api.openai.com/v1",
                        "apiKey": "sk-desc-secret-7777",
                    },
                ],
                "modelGroupKeys": {},
                "activeModels": {},
            },
        )

        def responder(req):
            url = req["url"]
            if url.endswith("/models"):
                return _FakeResponse(200, {"data": [{"id": "deepseek-chat"}]})
            body = req.get("json") or {}
            msgs = body.get("messages") or []
            sys_txt = str(msgs[0].get("content") if msgs else "")
            if "fix-formula" in str(req["headers"].get("x-opencode-session", "")) or "LaTeX" in sys_txt:
                return _FakeResponse(200, {"choices": [{"message": {"content": r"\frac{1}{2}"}}]})
            if "提取" in sys_txt or "知识点" in sys_txt:
                return _FakeResponse(
                    200,
                    {"choices": [{"message": {"content": json.dumps({"items": [{"title": "牛顿第二定律", "topic": "力学", "summary": "F=ma", "formulas": ["F=ma"]}]})}}]},
                )
            return _FakeResponse(200, {"choices": [{"message": {"content": "pong"}}]})

        fake = _CaptureHttpClient(responder)
        import server.knowledge as knowledge_mod
        with patch.object(http_client_mod, "get_http_client", return_value=fake), patch.object(knowledge_mod, "get_http_client", return_value=fake):
            # chat
            r_chat = self.client.post(
                "/api/models/chat",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "api_key": "",
                    "messages": [{"role": "user", "content": "hi"}],
                    "stream": False,
                },
            )
            self.assertEqual(r_chat.status_code, 200)
            self.assertEqual(fake.calls[-1]["headers"].get("Authorization"), "Bearer sk-long-secret-a1b2")

            # probe
            r_probe = self.client.post(
                "/api/models/probe",
                json={"provider": "deepseek", "model": "deepseek-chat", "model_config_id": "m_long", "api_key": ""},
            )
            self.assertEqual(r_probe.status_code, 200)
            self.assertTrue(r_probe.json()["ok"])
            self.assertEqual(fake.calls[-1]["headers"].get("Authorization"), "Bearer sk-long-secret-a1b2")

            # list
            r_list = self.client.post(
                "/api/models/list",
                json={"provider": "deepseek", "model_config_id": "m_long", "api_key": ""},
            )
            self.assertEqual(r_list.status_code, 200)
            self.assertEqual(fake.calls[-1]["headers"].get("Authorization"), "Bearer sk-long-secret-a1b2")

            # fix-formula
            r_fix = self.client.post(
                "/api/models/fix-formula",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "api_key": "",
                    "latex": r"\frac{1}{2",
                    "error": "parse error",
                },
            )
            self.assertEqual(r_fix.status_code, 200)
            self.assertEqual(fake.calls[-1]["headers"].get("Authorization"), "Bearer sk-long-secret-a1b2")

            # extract_knowledge (main + descriptor_model_config_id)
            start_idx = len(fake.calls)
            r_ext = self.client.post(
                "/api/extract_knowledge",
                json={
                    "sessionId": "s1",
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "api_key": "",
                    "descriptor_provider": "openai",
                    "descriptor_model": "gpt-4o-mini",
                    "descriptor_model_config_id": "m_desc",
                    "descriptor_api_key": "",
                    "messages": [
                        {"role": "user", "content": "解释牛顿第二定律"},
                        {"role": "assistant", "content": "牛顿第二定律：<formula>F=ma</formula>"},
                    ],
                },
            )
            self.assertEqual(r_ext.status_code, 200)
            ext_calls = fake.calls[start_idx:]
            auth_headers = [c["headers"].get("Authorization") for c in ext_calls]
            # D-L5-7：配置了 descriptor 时，提取与公式描述均走 descriptor 托管密钥
            self.assertIn("Bearer sk-desc-secret-7777", auth_headers)
            self.assertEqual(r_ext.json().get("extract_meta", {}).get("model_role"), "descriptor")

            # 未配置 descriptor 时，extract_knowledge 回退 agent 槽并注入 agent 托管密钥
            start_idx_fb = len(fake.calls)
            r_ext_fb = self.client.post(
                "/api/extract_knowledge",
                json={
                    "sessionId": "s1",
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "api_key": "",
                    "messages": [
                        {"role": "user", "content": "解释牛顿第二定律"},
                        {"role": "assistant", "content": "牛顿第二定律：<formula>F=ma</formula>"},
                    ],
                },
            )
            self.assertEqual(r_ext_fb.status_code, 200)
            fb_headers = [c["headers"].get("Authorization") for c in fake.calls[start_idx_fb:]]
            self.assertIn("Bearer sk-long-secret-a1b2", fb_headers)
            self.assertEqual(r_ext_fb.json().get("extract_meta", {}).get("model_role"), "agent")

    # 7. 恶意 base_url 不外送已存密钥
    def test_07_malicious_base_url_never_receives_saved_key(self):
        self._seed_models()
        fake = _CaptureHttpClient(lambda req: _FakeResponse(200, {"choices": [{"message": {"content": "ok"}}]}))
        with patch.object(http_client_mod, "get_http_client", return_value=fake):
            # 7a. 业务 chat 带恶意 base_url：强制收敛到已保存的 api.deepseek.com，绝不发往 evil.invalid
            r_chat = self.client.post(
                "/api/models/chat",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "base_url": "https://evil.invalid/v1",
                    "api_key": "",
                    "messages": [{"role": "user", "content": "hi"}],
                    "stream": False,
                },
            )
            self.assertEqual(r_chat.status_code, 200)
            self.assertTrue(fake.calls[-1]["url"].startswith("https://api.deepseek.com/"))
            self.assertNotIn("evil.invalid", fake.calls[-1]["url"])

            # 7b. probe 更换不同 origin：返回 400 且零出网请求
            before_calls = len(fake.calls)
            r_probe = self.client.post(
                "/api/models/probe",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "base_url": "https://evil.invalid/v1",
                    "api_key": "",
                },
            )
            self.assertEqual(r_probe.status_code, 400)
            self.assertEqual(len(fake.calls), before_calls)

            # 7c. 按 provider 组密钥探测陌生 origin：不补组密钥
            r_grp = self.client.post(
                "/api/models/probe",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "base_url": "https://evil.invalid/v1",
                    "api_key": "",
                },
            )
            # 无 .env 兜底时，probe 要么无 Authorization 头，要么被 validate_model_target 403
            if r_grp.status_code == 200 and len(fake.calls) > before_calls:
                self.assertNotEqual(
                    fake.calls[-1]["headers"].get("Authorization"),
                    "Bearer sk-group-secret-9z8y",
                )

            # 7d. 对照组：显式携带用户新输入的 api_key 时允许正常探测
            r_explicit = self.client.post(
                "/api/models/probe",
                json={
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "model_config_id": "m_long",
                    "base_url": "https://custom.example.com/v1",
                    "api_key": "sk-user-explicit-new-key",
                },
            )
            self.assertEqual(r_explicit.status_code, 200)
            self.assertEqual(fake.calls[-1]["url"], "https://custom.example.com/v1/chat/completions")
            self.assertEqual(fake.calls[-1]["headers"].get("Authorization"), "Bearer sk-user-explicit-new-key")

    # 8. 本机共享（方案甲）：所有账号共用同一本机钥库，切学习档案不换 Key
    def test_08_shared_key_store_across_accounts(self):
        _register("alice")
        _register("bob")
        self.client.post(
            "/api/models/config?account_id=bob",
            json={
                "userModels": [
                    {
                        "id": "m_bob",
                        "provider": "deepseek",
                        "model": "deepseek-chat",
                        "baseUrl": "https://api.deepseek.com",
                        "apiKey": "sk-bob-private-key",
                    }
                ],
                "modelGroupKeys": {"deepseek": "sk-bob-group-key"},
                "activeModels": {},
            },
        )
        # alice 传 bob 写入的 model_config_id：共享层命中同一份已存钥（切档案不换 Key）
        key, _url, _env, used_saved = model_auth.resolve_request_api_key(
            "alice",
            provider="deepseek",
            req_api_key="",
            base_url="https://api.deepseek.com",
            model_config_id="m_bob",
        )
        self.assertTrue(used_saved)
        self.assertEqual(key, "sk-bob-private-key")

        # bob 自己同样命中
        bkey, _burl, _benv, bused = model_auth.resolve_request_api_key(
            "bob",
            provider="deepseek",
            req_api_key="",
            base_url="",
            model_config_id="m_bob",
        )
        self.assertTrue(bused)
        self.assertEqual(bkey, "sk-bob-private-key")

        # 安全底线不破：陌生域名仍不外发已存钥（换域探活 400）
        with self.assertRaises(model_auth.ModelAuthError) as ctx:
            model_auth.resolve_request_api_key(
                "alice",
                provider="deepseek",
                req_api_key="",
                base_url="https://evil.example.com/v1",
                model_config_id="m_bob",
                allow_same_origin_override=True,
            )
        self.assertEqual(ctx.exception.status_code, 400)

    # 9. harness 主模型与 fallback_models 按 model_config_id + account 补钥
    def test_09_harness_primary_and_fallback_key_resolution(self):
        _register("alice")
        self.client.post(
            "/api/models/config?account_id=alice",
            json={
                "userModels": [
                    {
                        "id": "m_primary",
                        "provider": "deepseek",
                        "model": "deepseek-chat",
                        "baseUrl": "https://api.deepseek.com",
                        "apiKey": "sk-alice-primary-1111",
                    },
                    {
                        "id": "m_fb",
                        "provider": "openai",
                        "model": "gpt-4o-mini",
                        "baseUrl": "https://api.openai.com/v1",
                        "apiKey": "sk-alice-fallback-2222",
                    },
                ],
                "modelGroupKeys": {},
                "activeModels": {},
            },
        )
        primary = llm_runtime_mod._resolve_model(
            {"provider": "deepseek", "model": "deepseek-chat", "model_config_id": "m_primary", "api_key": ""},
            account="alice",
        )
        self.assertEqual(primary["api_key"], "sk-alice-primary-1111")

        sanitized = llm_runtime_mod._sanitize_fallback_models([
            {"provider": "openai", "model": "gpt-4o-mini", "model_config_id": "m_fb", "api_key": ""},
        ])
        self.assertEqual(len(sanitized), 1)
        self.assertEqual(sanitized[0]["model_config_id"], "m_fb")
        fb_resolved = llm_runtime_mod._resolve_model(sanitized[0], account="alice")
        self.assertEqual(fb_resolved["api_key"], "sk-alice-fallback-2222")

    # 10. 损坏 auth.json 不被吞成无钥，chat 冒泡 503
    def test_10_corrupted_auth_json_returns_503_not_silent_empty(self):
        self._seed_models()
        auth_path = _user_dir(self._td.name) / "auth.json"
        auth_path.write_bytes(b"{corrupt json")
        resp = self.client.post(
            "/api/models/chat",
            json={
                "provider": "deepseek",
                "model": "deepseek-chat",
                "model_config_id": "m_long",
                "api_key": "",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": False,
            },
        )
        self.assertEqual(resp.status_code, 503)


    # 11. Φ / harness 全部 5 个 HTTP 入口 + 流式 review 传掩码密钥均返回 400（而非 500/502）
    def test_11_harness_all_endpoints_masked_key_returns_400(self):
        masked_model = {
            "provider": "deepseek",
            "model": "deepseek-chat",
            "base_url": "https://api.deepseek.com",
            "api_key": "****abcd",
        }
        cases = [
            (
                "/api/harness/graph/review",
                {
                    "snapshot": {"version": 1, "nodes": [{"id": "n1", "label": "A"}], "edges": []},
                    "instruction": "检查一下",
                    "model": masked_model,
                },
            ),
            (
                "/api/harness/graph/resolve",
                {
                    "snapshot": {"version": 1, "nodes": [{"id": "n1", "label": "A"}], "edges": []},
                    "instruction": "找一下 A",
                    "model": masked_model,
                },
            ),
            (
                "/api/harness/recipe/draft",
                {
                    "instruction": "生成一个配方",
                    "model": masked_model,
                },
            ),
            (
                "/api/harness/workshop/step",
                {
                    "messages": [{"role": "user", "content": "你好"}],
                    "model": masked_model,
                },
            ),
            (
                "/api/harness/workshop/critic",
                {
                    "output": "测试输出",
                    "recipe_name": "测试配方",
                    "materials_summary": "测试素材",
                    "model": masked_model,
                },
            ),
        ]
        for url, payload in cases:
            with self.subTest(url=url):
                resp = self.client.post(url, json=payload)
                self.assertEqual(resp.status_code, 400, f"{url} returned {resp.status_code}: {resp.text}")
                body = resp.json()
                self.assertEqual(body.get("status"), "error")
                reason = ((body.get("errors") or [{}])[0]).get("reason") or ""
                self.assertIn("掩码", reason)
                self.assertNotIn("TypeError", reason)
                self.assertNotIn("内部错误", reason)

        # 流式 review 也不能 500/TypeError，必须优雅返回掩码错误文案
        stream_resp = self.client.post(
            "/api/harness/graph/review",
            json={
                "snapshot": {"version": 1, "nodes": [{"id": "n1", "label": "A"}], "edges": []},
                "instruction": "检查一下",
                "model": masked_model,
                "stream": True,
            },
        )
        self.assertEqual(stream_resp.status_code, 200)
        self.assertIn("掩码", stream_resp.text)
        self.assertNotIn("TypeError", stream_resp.text)
        self.assertNotIn("内部错误", stream_resp.text)

    # 12. auth.json 有条目专属钥但 models.json 暂时缺该条目时，不误拿组密钥且仍受同源约束
    def test_12_orphan_entry_key_in_auth_json_beats_group_key(self):
        self.client.post(
            "/api/models/config",
            json={
                "userModels": [
                    {
                        "id": "m_orphan",
                        "provider": "deepseek",
                        "model": "deepseek-chat",
                        "baseUrl": "https://api.deepseek.com",
                        "apiKey": "sk-orphan-own-1234",
                    }
                ],
                "modelGroupKeys": {"deepseek": "sk-group-fallback-9999"},
                "activeModels": {},
            },
        )
        # 模拟旧标签页覆盖导致 models.json 暂时不含 m_orphan（auth.json 仍保留 m_orphan 专属钥）
        self.client.post(
            "/api/models/config",
            json={
                "userModels": [
                    {
                        "id": "m_other",
                        "provider": "deepseek",
                        "model": "deepseek-reasoner",
                        "baseUrl": "https://api.deepseek.com",
                    }
                ],
                "modelGroupKeys": {},
                "activeModels": {},
            },
        )
        key, base_url, env_used, used_saved = model_auth.resolve_request_api_key(
            "default",
            provider="deepseek",
            req_api_key="",
            base_url="https://api.deepseek.com",
            model_config_id="m_orphan",
        )
        self.assertEqual(key, "sk-orphan-own-1234")
        self.assertEqual(base_url, "https://api.deepseek.com")
        self.assertFalse(env_used)
        self.assertTrue(used_saved)

        # 陌生域名不可外发孤儿专属钥
        with self.assertRaises(model_auth.ModelAuthError) as ctx:
            model_auth.resolve_request_api_key(
                "default",
                provider="deepseek",
                req_api_key="",
                base_url="https://evil.example.com/v1",
                model_config_id="m_orphan",
                allow_same_origin_override=True,
            )
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
