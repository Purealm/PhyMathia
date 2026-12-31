"""步骤 06：模型与密钥本机共享迁移器（D5-1 / D5-2 / A-7 第 4 条）测试。

覆盖：冲突组钥取 default、组钥副本归并成继承、重复模型保留 default ID 并写
modelIdAliases、孤儿键按原 ID 并集且撞 ID 不静默覆盖、activeModels/disabledProviders
以 default 为基线并重映射、严格读取损坏即中止源文件一字不动、committed 断电续跑
只 move 不重算、无源文件不落盘、别名解析走 canonical 条目锁域、未迁移旧文件存在时
GET 503 防线。
Run: python3 -m pytest tests/test_model_share_migration.py -q
"""

import json
import pathlib
import unittest

from route_test_base import RouteTestBase

from server import accounts as accounts_mod
from server import json_io
from server import model_auth
from server import model_config_store as store


def _register(account: str) -> None:
    accounts_mod._ENSURED.clear()
    accounts_mod._REGISTRY_CACHE["key"] = None
    accounts_mod._REGISTRY_CACHE["entries"] = {}
    accounts_mod.register_account(account)
    accounts_mod.ensure_account(account)


def _seed_account(base, account, models=None, auth=None):
    root = pathlib.Path(base) / "users" / account
    root.mkdir(parents=True, exist_ok=True)
    if models is not None:
        (root / "models.json").write_text(json.dumps(models, ensure_ascii=False), encoding="utf-8")
    if auth is not None:
        (root / "auth.json").write_text(json.dumps(auth, ensure_ascii=False), encoding="utf-8")
    return root


class ModelShareMigrationTest(RouteTestBase):
    def _seed_two_accounts(self):
        _register("sample")
        _seed_account(
            self._td.name, "default",
            models={
                "userModels": [
                    {"id": "m_d1", "provider": "deepseek", "model": "deepseek-chat",
                     "baseUrl": "https://api.deepseek.com"},
                    {"id": "m_dup1", "provider": "书生", "model": "Sage-S2.1-Flash",
                     "baseUrl": "https://discovery-api.intern-ai.org.cn/v1"},
                ],
                "modelGroupKeys": {},
                "activeModels": {"agent_model": "m_dup1", "agent_thinking": "off",
                                 "html_model": ""},
                "disabledProviders": {"opencode-go": True},
                "updatedAt": 100,
            },
            auth={
                "modelKeys": {
                    "m_d1": "sk-default-ds-1111",      # 组钥副本 → 归并
                    "m_dup1": "sk-default-sr-2222",    # 组钥副本 → 归并
                    "m_orphan": "sk-orphan-9999",      # 孤儿键 → 原 ID 保留
                },
                "groupKeys": {
                    "deepseek": "sk-default-ds-1111",
                    "书生": "sk-default-sr-2222",
                    "zhipu": "sk-default-zp-3333",
                },
            },
        )
        _seed_account(
            self._td.name, "sample",
            models={
                "userModels": [
                    {"id": "m_dup2", "provider": "书生", "model": "Sage-S2.1-Flash",
                     "baseUrl": "https://discovery-api.intern-ai.org.cn/v1"},
                    {"id": "m_s1", "provider": "zhipu", "model": "glm-5.3-flash",
                     "baseUrl": "https://open.bigmodel.cn"},
                ],
                "modelGroupKeys": {},
                "activeModels": {"agent_model": "m_dup2", "agent_thinking": "low"},
                "disabledProviders": {},
                "updatedAt": 200,
            },
            auth={
                "modelKeys": {
                    "m_dup2": "sk-sample-sr-7777",     # 副本 → 归并
                    "m_s1": "sk-sample-own-4444",      # 独立条目钥 → 保留
                },
                "groupKeys": {
                    "deepseek": "sk-sample-ds-8888",   # 冲突 → 取 default
                    "书生": "sk-sample-sr-7777",        # 冲突 → 取 default
                    "zhipu": "sk-sample-zp-5555",      # 冲突 → 取 default
                    "duck": "sk-sample-duck-6666",     # 独有 → 并集
                },
            },
        )

    def test_migration_merges_accounts_with_d5_rules(self):
        self._seed_two_accounts()
        marker = store.migrate_shared_models()
        self.assertIsNotNone(marker)
        self.assertEqual(marker["status"], "committed")

        models_blob = json.loads((pathlib.Path(self._td.name) / "models.json").read_text(encoding="utf-8"))
        auth_blob = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))

        # 共享 models.json 零明文密钥
        self.assertNotIn("apiKey", json.dumps(models_blob, ensure_ascii=False))
        self.assertEqual(models_blob["modelGroupKeys"], {})
        self.assertEqual(models_blob["revision"], 1)

        # 条目并集去重：重复模型保留 default ID，旧 ID 写别名
        ids = [m["id"] for m in models_blob["userModels"]]
        self.assertEqual(sorted(ids), ["m_d1", "m_dup1", "m_s1"])
        self.assertEqual(models_blob["modelIdAliases"], {"m_dup2": "m_dup1"})

        # 组钥：冲突取 default 的值；不冲突并集
        self.assertEqual(auth_blob["groupKeys"], {
            "deepseek": "sk-default-ds-1111",
            "书生": "sk-default-sr-2222",
            "zhipu": "sk-default-zp-3333",
            "duck": "sk-sample-duck-6666",
        })
        # 条目钥：组钥副本不写入（继承共享组钥）；独立钥保留；孤儿键原 ID 保留
        self.assertEqual(auth_blob["modelKeys"], {
            "m_s1": "sk-sample-own-4444",
            "m_orphan": "sk-orphan-9999",
        })
        report = marker["report"]
        self.assertEqual(report["groupKeyCopiesMerged"], 3)
        self.assertEqual(report["orphansKept"], 1)
        self.assertEqual(report["independentKeysKept"], 1)
        self.assertEqual(report["duplicateGroups"], 1)
        self.assertEqual(report["aliases"], 1)
        conflict_providers = {c["provider"] for c in report["groupConflicts"]}
        self.assertEqual(conflict_providers, {"deepseek", "书生", "zhipu"})
        # 报告里只出现掩码，不含明文
        self.assertNotIn("sk-default-ds-1111", json.dumps(report, ensure_ascii=False))

        # 槽位/停用表以 default 为基线并重映射引用
        self.assertEqual(models_blob["activeModels"]["agent_model"], "m_dup1")
        self.assertEqual(models_blob["activeModels"]["agent_thinking"], "off")
        self.assertEqual(models_blob["disabledProviders"], {"opencode-go": True})

        # 源文件 move 到各账号 migration_legacy/，原目录不再有旧文件
        for account in ("default", "sample"):
            root = pathlib.Path(self._td.name) / "users" / account
            self.assertFalse((root / "models.json").exists())
            self.assertFalse((root / "auth.json").exists())
            self.assertTrue((root / "migration_legacy" / "models.json").exists())
            self.assertTrue((root / "migration_legacy" / "auth.json").exists())

        # GET 公开配置：共享状态（脱敏）+ 副本继承组钥 + 独立钥
        data = store.build_public_config()
        self.assertEqual(data["revision"], 1)
        self.assertEqual(data["scope"], "machine")
        by_id = {m["id"]: m for m in data["userModels"]}
        self.assertEqual(by_id["m_d1"]["keySource"], "group")
        self.assertEqual(by_id["m_dup1"]["keySource"], "group")
        self.assertEqual(by_id["m_s1"]["keySource"], "model")
        self.assertNotIn("sk-", json.dumps(data, ensure_ascii=False))

    def test_alias_resolution_uses_canonical_entry_and_origin_lock(self):
        self._seed_two_accounts()
        store.migrate_shared_models()
        # 旧 ID m_dup2（别名）→ 解析到保留条目 m_dup1 + 共享组钥（default 的书生钥）
        key, base_url, env_used, used_saved = model_auth.resolve_request_api_key(
            "default",
            provider="书生",
            req_api_key="",
            base_url="https://discovery-api.intern-ai.org.cn/v1",
            model_config_id="m_dup2",
        )
        self.assertEqual(key, "sk-default-sr-2222")
        self.assertEqual(base_url, "https://discovery-api.intern-ai.org.cn/v1")
        self.assertFalse(env_used)
        self.assertTrue(used_saved)
        # 陌生域名仍按 canonical 条目 saved_base 锁域拒绝
        with self.assertRaises(model_auth.ModelAuthError) as ctx:
            model_auth.resolve_request_api_key(
                "sample",
                provider="书生",
                req_api_key="",
                base_url="https://evil.example.com/v1",
                model_config_id="m_dup2",
                allow_same_origin_override=True,
            )
        self.assertEqual(ctx.exception.status_code, 400)

    def test_migration_aborts_on_corrupt_source_and_keeps_sources(self):
        self._seed_two_accounts()
        sample_auth = pathlib.Path(self._td.name) / "users" / "sample" / "auth.json"
        sample_auth.write_text("{corrupt json", encoding="utf-8")
        before_default = (pathlib.Path(self._td.name) / "users" / "default" / "models.json").read_bytes()
        with self.assertRaises(json_io.StorageCorruptionError):
            store.migrate_shared_models()
        # 共享文件与标记都不生成；源文件一字不动
        self.assertFalse((pathlib.Path(self._td.name) / "models.json").exists())
        self.assertFalse((pathlib.Path(self._td.name) / "auth.json").exists())
        self.assertFalse(store.migration_marker_path().exists())
        self.assertEqual(
            (pathlib.Path(self._td.name) / "users" / "default" / "models.json").read_bytes(),
            before_default,
        )
        self.assertEqual(sample_auth.read_text(encoding="utf-8"), "{corrupt json")
        # 未迁移旧文件仍在 → 公开读走 503 防线（不返回空壳）
        with self.assertRaises(json_io.StorageCorruptionError):
            store.build_public_config()

    def test_migration_resume_after_crash_only_moves_remaining_files(self):
        self._seed_two_accounts()
        marker = store.migrate_shared_models()
        self.assertEqual(marker["status"], "committed")
        # 模拟用户已改共享配置
        shared_models = pathlib.Path(self._td.name) / "models.json"
        blob = json.loads(shared_models.read_text(encoding="utf-8"))
        blob["revision"] = 7
        blob["activeModels"]["agent_model"] = "m_d1"
        shared_models.write_text(json.dumps(blob, ensure_ascii=False), encoding="utf-8")
        # 模拟断电：move 只完成一半——把 sample 的 auth.json 从 migration_legacy 移回原目录
        sample_root = pathlib.Path(self._td.name) / "users" / "sample"
        legacy_auth = sample_root / "migration_legacy" / "auth.json"
        sample_root.joinpath("auth.json").write_bytes(legacy_auth.read_bytes())
        legacy_auth.unlink()
        # 重启再跑：只续做 move，不重新合并覆盖已改共享配置
        store.migrate_shared_models()
        self.assertFalse((sample_root / "auth.json").exists())
        self.assertTrue((sample_root / "migration_legacy" / "auth.json").exists())
        after = json.loads(shared_models.read_text(encoding="utf-8"))
        self.assertEqual(after["revision"], 7)
        self.assertEqual(after["activeModels"]["agent_model"], "m_d1")

    def test_migration_without_sources_writes_nothing(self):
        self.assertIsNone(store.migrate_shared_models())
        self.assertFalse((pathlib.Path(self._td.name) / "models.json").exists())
        self.assertFalse((pathlib.Path(self._td.name) / "auth.json").exists())
        self.assertFalse(store.migration_marker_path().exists())
        data = store.build_public_config()
        self.assertEqual(data["revision"], 0)
        self.assertEqual(data["userModels"], [])

    def test_orphan_key_id_collision_not_silently_overwritten(self):
        _register("sample")
        _seed_account(self._td.name, "default", models={"userModels": [], "activeModels": {}},
                      auth={"modelKeys": {"shared_id": "sk-default-orphan-aaaa"}, "groupKeys": {}})
        _seed_account(self._td.name, "sample", models={"userModels": [], "activeModels": {}},
                      auth={"modelKeys": {"shared_id": "sk-sample-orphan-bbbb"}, "groupKeys": {}})
        marker = store.migrate_shared_models()
        auth_blob = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        # default 优先保留，sample 的冲突值不静默覆盖，进报告冲突清单
        self.assertEqual(auth_blob["modelKeys"], {"shared_id": "sk-default-orphan-aaaa"})
        conflicts = marker["report"]["orphanConflicts"]
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["id"], "shared_id")
        self.assertEqual(conflicts[0]["ignoredAccount"], "sample")

    def test_inline_legacy_keys_are_migrated_without_plaintext_in_models(self):
        _seed_account(self._td.name, "default", models={
            "userModels": [
                {"id": "m_inline", "provider": "deepseek", "model": "deepseek-chat",
                 "apiKey": "sk-inline-entry-1234"},
                {"id": "m_group", "provider": "deepseek", "model": "deepseek-reasoner",
                 "apiKey": "sk-inline-group-5678"},
            ],
            "modelGroupKeys": {"deepseek": "sk-inline-group-5678"},
            "activeModels": {"agent_model": "m_inline"},
        }, auth=None)
        store.migrate_shared_models()
        models_blob = json.loads((pathlib.Path(self._td.name) / "models.json").read_text(encoding="utf-8"))
        auth_blob = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        self.assertNotIn("apiKey", json.dumps(models_blob, ensure_ascii=False))
        self.assertEqual(auth_blob["groupKeys"], {"deepseek": "sk-inline-group-5678"})
        # m_inline 的 key 不等于组钥 → 独立钥保留；m_group 的 key 等于组钥 → 副本归并
        self.assertEqual(auth_blob["modelKeys"], {"m_inline": "sk-inline-entry-1234"})

    def test_duplicate_models_independent_key_conflict_is_reported(self):
        _register("sample")
        _seed_account(self._td.name, "default", models={
            "userModels": [{"id": "m_d", "provider": "deepseek", "model": "deepseek-chat",
                            "baseUrl": "https://api.deepseek.com"}],
            "activeModels": {"agent_model": "m_d"},
        }, auth={"modelKeys": {"m_d": "sk-default-own-1111"}, "groupKeys": {}})
        _seed_account(self._td.name, "sample", models={
            "userModels": [{"id": "m_s", "provider": "deepseek", "model": "deepseek-chat",
                            "baseUrl": "https://api.deepseek.com"}],
            "activeModels": {},
        }, auth={"modelKeys": {"m_s": "sk-sample-own-2222"}, "groupKeys": {}})
        marker = store.migrate_shared_models()
        auth_blob = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        # 重复模型保留 default 条目与 default 独立钥；sample 的不同独立钥不静默覆盖，进报告
        self.assertEqual(auth_blob["modelKeys"], {"m_d": "sk-default-own-1111"})
        self.assertEqual(len(marker["report"]["independentConflicts"]), 1)
        self.assertEqual(marker["report"]["independentConflicts"][0]["id"], "m_d")

    def test_duplicate_model_sample_only_independent_key_maps_to_canonical(self):
        _register("sample")
        _seed_account(self._td.name, "default", models={
            "userModels": [{"id": "m_d", "provider": "deepseek", "model": "deepseek-chat",
                            "baseUrl": "https://api.deepseek.com"}],
            "activeModels": {},
        }, auth={"modelKeys": {}, "groupKeys": {}})
        _seed_account(self._td.name, "sample", models={
            "userModels": [{"id": "m_s", "provider": "deepseek", "model": "deepseek-chat",
                            "baseUrl": "https://api.deepseek.com"}],
            "activeModels": {},
        }, auth={"modelKeys": {"m_s": "sk-sample-only-3333"}, "groupKeys": {}})
        store.migrate_shared_models()
        auth_blob = json.loads((pathlib.Path(self._td.name) / "auth.json").read_text(encoding="utf-8"))
        models_blob = json.loads((pathlib.Path(self._td.name) / "models.json").read_text(encoding="utf-8"))
        self.assertEqual(models_blob["modelIdAliases"], {"m_s": "m_d"})
        # sample 独有独立钥映射到保留条目 ID（旧请求经别名仍能命中）
        self.assertEqual(auth_blob["modelKeys"], {"m_d": "sk-sample-only-3333"})
        key, _url, _env, used = model_auth.resolve_request_api_key(
            "sample", provider="deepseek", req_api_key="",
            base_url="https://api.deepseek.com", model_config_id="m_s",
        )
        self.assertTrue(used)
        self.assertEqual(key, "sk-sample-only-3333")


if __name__ == "__main__":
    unittest.main()
