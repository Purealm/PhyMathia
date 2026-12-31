"""步骤 08-C（T184 / C-4a）：画像迁账号目录的一次性确定性迁移、合并、回滚与只读契约。"""
import inspect
import json
import shutil
import threading
from pathlib import Path

import pytest

from server import accounts, config as config_mod, profile as profile_mod, storage


@pytest.fixture
def mig_env(tmp_path, monkeypatch):
    monkeypatch.setattr(config_mod, "DATA_DIR", tmp_path)
    accounts._ENSURED.clear()
    accounts._REGISTRY_CACHE["key"] = None
    accounts._REGISTRY_CACHE["entries"] = {}
    storage._JSON_READ_CACHE.clear()
    profile_mod._MIGRATED_DATA_DIRS.clear()
    yield tmp_path
    accounts._ENSURED.clear()
    accounts._REGISTRY_CACHE["key"] = None
    accounts._REGISTRY_CACHE["entries"] = {}
    storage._JSON_READ_CACHE.clear()
    profile_mod._MIGRATED_DATA_DIRS.clear()


def _legacy_file(tmp_path, stem, data, with_trace=False):
    d = tmp_path / "profiles"
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"{stem}.json"
    raw_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
    p.write_bytes(raw_bytes)
    if with_trace:
        (d / f"{stem}.eval.jsonl").write_text('{"p":0.3,"topic":"力学"}\n{"p":0.5,"topic":"电磁"}\n', encoding="utf-8")
    return raw_bytes


def test_migration_merge_rules_snapshot_retention_orphan_and_idempotency(mig_env):
    tmp_path = mig_env
    accounts.register_account("alice")
    accounts.register_account("bob")
    accounts.add_account_devices("alice", ["dev_a1", "dev_a2"])
    # 绑定另一未注册孤儿设备名？只绑 alice 的两台；dev_orphan 不绑任何账号
    dev1 = {
        "version": 3, "enabled": True, "updatedAt": 1000, "createdAt": 90,
        "explicit": {"stage": "高二", "goal": "", "style": {"detail": "简洁", "jargon": "标准", "visuals": "否"}},
        "facts": [{"id": "pf_1", "fact": "喜欢物理", "category": "interest", "occurrences": 3,
                   "createdAt": 100, "updatedAt": 200, "lastUsedAt": 150,
                   "history": [{"fact": "喜欢运动", "at": 50}]}],
        "pending": [{"id": "pp_1", "fact": "薄弱电磁", "category": "weakness", "occurrences": 1}],
        "implicit": {"events": 5, "seeded": True, "topics": {"力学": {"w": 2.0, "wAt": 100, "p": 0.5, "ans": 4, "ok": 3}}},
    }
    dev2 = {
        "version": 3, "enabled": True, "updatedAt": 2000, "createdAt": 80,
        "explicit": {"stage": "高三", "weakAreas": "电磁", "style": {"detail": "标准", "jargon": "专业", "visuals": "否"}},
        "facts": [{"id": "pf_2", "fact": "用户喜欢物理", "category": "interest", "occurrences": 5,
                   "createdAt": 300, "updatedAt": 400, "lastUsedAt": 350,
                   "history": [{"fact": "爱物理", "at": 350}]}],
        "pending": [{"id": "pp_2", "fact": "用户薄弱电磁", "category": "weakness", "occurrences": 1}],
        "implicit": {"events": 7, "seeded": False, "topics": {"力学": {"w": 1.5, "wAt": 300, "p": 0.8, "ans": 6, "ok": 5}}},
    }
    orphan = {"enabled": True, "explicit": {"stage": "小学"}, "facts": [{"id": "pf_o", "fact": "孤儿事实"}]}
    b1 = _legacy_file(tmp_path, "dev_a1", dev1, with_trace=True)
    b2 = _legacy_file(tmp_path, "dev_a2", dev2)
    _legacy_file(tmp_path, "dev_orphan", orphan)

    res = profile_mod.migrate_legacy_profiles()
    assert res["skipped"] is False
    assert res["migratedAccounts"] == 1
    assert res["orphanFiles"] == 1

    # 路径与文件去向：账号目录画像存在；已迁旧文件移到非 trash 留存目录；孤儿原地不动
    acc_path = tmp_path / "users" / "alice" / "profile.json"
    assert acc_path.is_file()
    assert (tmp_path / "migration_legacy" / "profiles" / "dev_a1.json").is_file()
    assert (tmp_path / "migration_legacy" / "profiles" / "dev_a2.json").is_file()
    assert not (tmp_path / "profiles" / "dev_a1.json").exists()
    assert (tmp_path / "profiles" / "dev_orphan.json").is_file()
    assert not list(tmp_path.glob("users/_trash/**/dev_a1.json"))

    # 回滚快照：原字节完整可复制回去恢复
    snap1 = tmp_path / "migration_legacy" / "profiles-pre-account-migration" / "dev_a1.json"
    assert snap1.is_file() and snap1.read_bytes() == b1
    assert (snap1.parent / "dev_a2.json").read_bytes() == b2

    p = profile_mod.get_profile("alice")
    # explicit 非空冲突 updatedAt 较新者胜（dev2 stage=高三 覆盖 dev1 高二；style detail 非默认简洁保留）
    assert p["explicit"]["stage"] == "高三"
    assert p["explicit"]["weakAreas"] == "电磁"
    assert p["explicit"]["style"]["detail"] == "简洁"
    assert p["explicit"]["style"]["jargon"] == "专业"
    # facts 规范化同义并集：occurrences 取较大 5、createdAt 取早 100、updatedAt/lastUsedAt 取最新、history 合并去重
    interest_facts = [f for f in p["facts"] if "物理" in f["fact"]]
    assert len(interest_facts) == 1
    f0 = interest_facts[0]
    assert f0["occurrences"] == 5
    assert f0["createdAt"] == 100 and f0["updatedAt"] == 400 and f0["lastUsedAt"] == 350
    assert len(f0["history"]) == 2
    # pending 同键去重且未确认不注入 facts
    assert len(p["pending"]) == 1
    assert p["pending"][0]["occurrences"] == 1
    assert all("电磁" not in f["fact"] for f in p["facts"])
    # implicit 按既有规则合并：w 相加 3.5、events 12、seeded True（不重复冷启动）
    assert p["implicit"]["topics"]["力学"]["w"] == pytest.approx(3.5)
    assert p["implicit"]["events"] == 12
    assert p["implicit"]["seeded"] is True
    assert sorted(p["migratedFrom"]) == ["dev_a1", "dev_a2"]
    # eval trace 随迁到账号 profile.eval.jsonl，原文件已搬走
    trace_text = (tmp_path / "users" / "alice" / "profile.eval.jsonl").read_text(encoding="utf-8")
    assert "力学" in trace_text and "电磁" in trace_text
    assert not (tmp_path / "profiles" / "dev_a1.eval.jsonl").exists()

    # bob 未绑定这些设备 → 没分到 alice 的画像；孤儿事实不塞给任何账号
    assert profile_mod.get_profile("bob")["facts"] == []
    assert not any("孤儿" in f["fact"] for f in p["facts"])

    # 幂等：重跑不重复合并、不重复搬运、快照不被覆盖、文件字节不变
    before_bytes = acc_path.read_bytes()
    res2 = profile_mod.migrate_legacy_profiles()
    assert res2["skipped"] is True and res2["migratedAccounts"] == 0
    assert acc_path.read_bytes() == before_bytes
    assert snap1.read_bytes() == b1
    # 连「经 _ensure 首次访问自动迁移」也不会动已迁账号画像
    profile_mod._MIGRATED_DATA_DIRS.clear()
    assert profile_mod.get_profile("alice") == p


def test_explicit_enabled_account_setting_wins_and_default_true(mig_env):
    tmp_path = mig_env
    accounts.register_account("alice")
    accounts.add_account_devices("alice", ["dev_off"])
    _legacy_file(tmp_path, "dev_off", {"enabled": False, "explicit": {"stage": "高一"}})
    # 账号已有显式 enabled=True 设置 → 取账号显式设置
    profile_mod.update_profile("alice", {"enabled": True})
    profile_mod.migrate_legacy_profiles()
    assert profile_mod.get_profile("alice")["enabled"] is True
    # 已迁 stem 不重复合并；另一个 enabled=False 旧设备在新账号无显式设置时不静默丢用户关闭意图
    accounts.register_account("carol")
    accounts.add_account_devices("carol", ["dev_off2"])
    _legacy_file(tmp_path, "dev_off2", {"enabled": False, "explicit": {"stage": "高二"}})
    profile_mod.migrate_legacy_profiles()
    assert profile_mod.get_profile("carol")["enabled"] is False


def test_lazy_first_access_migration_thread_safe(mig_env):
    tmp_path = mig_env
    accounts.register_account("alice")
    accounts.add_account_devices("alice", ["dev_t1", "dev_t2"])
    _legacy_file(tmp_path, "dev_t1", {"explicit": {"stage": "高二"}, "facts": [
        {"id": "pf_a", "fact": "喜欢力学", "category": "interest", "occurrences": 2}]})
    _legacy_file(tmp_path, "dev_t2", {"explicit": {"stage": "高三"}, "facts": [
        {"id": "pf_b", "fact": "喜欢光学", "category": "interest", "occurrences": 2}]})

    results = []
    errs = []

    def worker():
        try:
            results.append(profile_mod.get_profile("alice"))
        except Exception as e:  # pragma: no cover
            errs.append(e)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errs
    assert len(results) == 8
    expected = results[0]
    assert all(r == expected for r in results)
    assert len(expected["facts"]) == 2
    assert sorted(expected["migratedFrom"]) == ["dev_t1", "dev_t2"]


def test_read_only_consumers_do_not_touch_last_used_or_write_file(mig_env):
    profile_mod.apply_profile_ops("reader_acc", [{"op": "new", "fact": "薄弱电磁感应", "category": "weakness"}])
    pid = profile_mod.get_profile("reader_acc")["pending"][0]["id"]
    profile_mod.manage_profile_fact("reader_acc", "confirm_pending", pid)
    profile_mod.update_profile("reader_acc", {"explicit": {"weakAreas": "光学"}})
    path = tmp_path_file = profile_mod._profile_path("reader_acc")
    before = path.read_bytes()
    before_ts = next(f for f in profile_mod.get_profile("reader_acc")["facts"] if f["id"] == pid)["lastUsedAt"]

    assert profile_mod.profile_review_digest("reader_acc") != ""
    assert profile_mod.profile_weak_terms("reader_acc")
    assert profile_mod.profile_ops_digest("reader_acc")
    ctx = profile_mod.profile_context("reader_acc")
    assert isinstance(ctx["text"], str)  # 只组装，lastUsedAt 留给显式 mark_profile_used
    after_facts = profile_mod.get_profile("reader_acc")["facts"]
    assert next(f for f in after_facts if f["id"] == pid)["lastUsedAt"] == before_ts

    # mark_profile_used 显式回写才刷新 lastUsedAt
    profile_mod.mark_profile_used("reader_acc", ctx["factIds"])
    if ctx["factIds"]:
        after_mark = next(f for f in profile_mod.get_profile("reader_acc")["facts"] if f["id"] in ctx["factIds"])
        assert after_mark["lastUsedAt"] >= before_ts
    # 邻账号画像完全不存在（只读不建文件）
    assert not profile_mod._profile_path("nonexistent_other").exists()


def test_public_profile_functions_account_first_and_no_default_account_param():
    fns = [
        profile_mod.get_profile, profile_mod.save_profile, profile_mod.update_profile,
        profile_mod.delete_profile, profile_mod.apply_profile_ops, profile_mod.add_fact_candidates,
        profile_mod.manage_profile_fact, profile_mod.mark_profile_used, profile_mod.record_implicit_event,
        profile_mod.manage_implicit, profile_mod.implicit_dashboard, profile_mod.profile_context,
        profile_mod.profile_review_digest, profile_mod.profile_weak_terms, profile_mod.profile_ops_digest,
    ]
    for fn in fns:
        params = list(inspect.signature(fn).parameters.values())
        assert params[0].name == "account", fn.__name__
        assert params[0].default is inspect.Parameter.empty, f"{fn.__name__} account 不该有默认参"
        for p in params:
            assert p.default != "default", f"{fn.__name__} 参数 {p.name} 不得默认 'default'"
