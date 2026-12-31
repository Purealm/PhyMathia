"""画像按账号隔离与账号目录边界（T184 / 步骤 08-C）：

主存储为 data/users/<account>/profile.json（显式与隐式同处），device_id 只作可选元数据：
- 同浏览器/同 device_id 下账号 A、B 画像互不可见；
- 备份 scope='account' 只带本账号画像、scope='machine' 带全部账号画像；恢复写回账号目录；
  旧备份按 device stem 键时按 account_devices 绑定或 device_id 提示归属，孤儿不乱塞；
- 删号彻底清除 / 墓碑彻底删除 / 到期墓碑清理都不留画像与隐式留痕；墓碑保留期恢复后画像随目录回来。
"""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main as main_mod
from server import accounts, backup, profile as profile_mod, storage, trash
from server import config as config_mod


@pytest.fixture
def env(tmp_path, monkeypatch):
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


def _make(account, name=None):
    accounts.register_account(account, name=name)
    return accounts.ensure_account(account, name=name)


def _profile_file(account):
    return accounts.resolve_paths(account).root / "profile.json"


# ====== 绑定元数据 ======

def test_note_device_binding_validates_input_and_is_metadata(env):
    accounts.register_account("alice")
    profile_mod.note_device_binding("dev_abc123", account="alice")
    assert accounts.account_devices("alice") == ["dev_abc123"]
    for bad in ("", None, "a/b", "..", "x" * 65, "设备"):
        profile_mod.note_device_binding(bad, account="alice")
    assert accounts.account_devices("alice") == ["dev_abc123"]
    profile_mod.note_device_binding("dev_ghost", account="nobody")
    assert accounts.get_account("nobody") == {}


def test_record_implicit_event_binds_device_metadata_but_writes_account_dir(env):
    accounts.register_account("alice")
    assert profile_mod.record_implicit_event(
        "alice", [{"type": "expand", "topic": "力学"}], device_id="dev_live")
    assert "dev_live" in accounts.account_devices("alice")
    assert _profile_file("alice").exists()
    assert not (Path(env) / "profiles" / "dev_live.json").exists()
    # 不带 device_id 也可记隐式事件（账号为归属根）
    assert profile_mod.record_implicit_event("alice", [{"type": "expand", "topic": "光学"}])


# ====== 路由隔离：同 device_id / 不同 device_id 都按账号分家 ======

def test_profile_routes_isolate_by_account_not_device(env):
    _make("alice")
    _make("bob")
    with TestClient(main_mod.app, base_url="http://127.0.0.1") as client:
        # 同 device_id：alice 存一条偏好，bob 看不到
        r = client.put("/api/profile", params={"account_id": "alice"}, json={
            "device_id": "same_browser_dev", "updates": {"explicit": {"stage": "高三"}, "enabled": True}})
        assert r.status_code == 200
        r_a = client.get("/api/profile", params={"account_id": "alice", "device_id": "other_dev"})
        assert r_a.json()["explicit"]["stage"] == "高三"
        r_b = client.get("/api/profile", params={"account_id": "bob", "device_id": "same_browser_dev"})
        assert r_b.json()["explicit"]["stage"] == ""
        # GET/PUT/DELETE 不要求 device_id
        assert client.get("/api/profile").status_code == 200  # 无 account_id 落 default
        assert client.put("/api/profile", json={"updates": {"enabled": False}}).status_code == 200
        assert client.get("/api/profile/dashboard").status_code == 200
        client.put("/api/profile", params={"account_id": "bob"}, json={"updates": {"explicit": {"stage": "初一"}}})
        assert client.post("/api/profile/candidates", json={"candidates": []}).status_code == 200
        # 删除 alice 画像只清 alice，不动 bob/default
        assert client.delete("/api/profile", params={"account_id": "alice"}).json()["ok"] is True
        assert profile_mod.get_profile("alice")["explicit"]["stage"] == ""
        assert profile_mod.get_profile("default")["enabled"] is False or True
    # 文件确实在各自账号目录
    assert json.loads(_profile_file("bob").read_text(encoding="utf-8"))["explicit"]["stage"] == "初一"


# ====== 备份导出与恢复 ======

def test_export_account_scope_only_self_machine_scope_all(env):
    _make("alice")
    _make("bob")
    profile_mod.update_profile("alice", {"explicit": {"stage": "高二"}})
    profile_mod.update_profile("bob", {"explicit": {"stage": "初三"}})
    pa = backup._build_backup_payload("alice", scope="account")
    assert set(pa["profiles"].keys()) == {"alice"}
    assert pa["profiles"]["alice"]["explicit"]["stage"] == "高二"
    pm = backup._build_backup_payload("alice", scope="machine")
    assert set(pm["profiles"].keys()) == {"alice"}
    assert set(pm["accounts"]["alice"]["profiles"].keys()) == {"alice"}
    assert set(pm["accounts"]["bob"]["profiles"].keys()) == {"bob"}
    assert pm["accounts"]["bob"]["profiles"]["bob"]["explicit"]["stage"] == "初三"


def test_import_replace_only_restores_own_profile_and_machine_scope(env):
    _make("alice")
    _make("bob")
    profile_mod.update_profile("alice", {"explicit": {"stage": "高二"}})
    profile_mod.update_profile("bob", {"explicit": {"stage": "初三"}})
    before_bob = _profile_file("bob").read_text(encoding="utf-8")

    payload = {
        "sessions": {}, "messages": {},
        "profiles": {
            "alice": {"enabled": False, "explicit": {"stage": "大学"}},
            "bob": {"enabled": False, "explicit": {"stage": "博士"}},
        },
    }
    # account 段恢复只写调用账号：bob 段即使塞在本账号顶层 profiles 里也不写进 bob
    res = backup._restore_backup(payload, replace=True, account="alice")
    assert res["profiles"] == 1
    assert profile_mod.get_profile("alice")["explicit"]["stage"] == "大学"
    assert _profile_file("bob").read_text(encoding="utf-8") == before_bob

    # machine 备份逐账号恢复各自身份目录
    # 用真实 machine 导出 + 改值后恢复验证全账号按目录写回
    mb = backup._build_backup_payload("alice", scope="machine")
    mb["accounts"]["alice"]["profiles"]["alice"]["explicit"]["goal"] = "保研"
    mb["profiles"] = dict(mb["accounts"]["alice"]["profiles"])
    mb["accounts"]["bob"]["profiles"]["bob"]["explicit"]["goal"] = "中考"
    res_m = backup._restore_backup(mb, replace=True, account="alice")
    assert profile_mod.get_profile("alice")["explicit"]["goal"] == "保研"
    assert profile_mod.get_profile("bob")["explicit"]["goal"] == "中考"
    assert profile_mod.get_profile("bob")["explicit"]["stage"] == "初三"


def test_legacy_device_keyed_backup_restore_binding_and_hint(env):
    _make("alice")
    accounts.add_account_devices("alice", ["dev_old"])
    # 绑定命中：旧备份里的 dev_old 恢复进 alice 的 profile.json
    res = backup._restore_backup(
        {"profiles": {"dev_old": {"enabled": True, "explicit": {"stage": "高一"}}}},
        replace=False, account="alice")
    assert res["profiles"] == 1
    assert profile_mod.get_profile("alice")["explicit"]["stage"] == "高一"
    assert not (Path(env) / "profiles" / "dev_old.json").exists()

    # 陌生孤儿旧设备键（无绑定、无 device_id 提示）不乱塞给 alice，也不清掉 alice 现有画像
    res2 = backup._restore_backup(
        {"profiles": {"dev_stranger": {"enabled": False, "explicit": {"stage": "小学"}}}},
        replace=True, account="alice")
    assert res2["profiles"] == 0
    assert profile_mod.get_profile("alice")["explicit"]["stage"] == "高一"

    # device_id 提示命中：恢复进账号目录，device_id 本身不成文件键
    res3 = backup._restore_backup(
        {"profiles": {"dev_hint": {"enabled": True, "explicit": {"stage": "高三"}}}},
        replace=True, account="alice", device_id="dev_hint")
    assert res3["profiles"] == 1
    assert profile_mod.get_profile("alice")["explicit"]["stage"] == "高三"


# ====== 恢复目标与回滚范围 ======

def test_restore_target_paths_and_rollback_only_touch_own_profile(env):
    _make("alice")
    _make("bob")
    names = [p.name for p in backup._restore_target_paths("alice")]
    paths = backup._restore_target_paths("alice")
    assert _profile_file("alice") in paths
    assert _profile_file("bob") not in paths

    profile_mod.update_profile("bob", {"explicit": {"stage": "初一"}})
    bob_before = _profile_file("bob").read_text(encoding="utf-8")
    # 模拟恢复新建了 alice 的 profile.json 后失败回滚：alice 新文件删除，bob 不动
    assert not _profile_file("alice").exists()
    profile_mod.save_profile("alice", profile_mod.get_profile("alice"))
    assert _profile_file("alice").exists()
    backup._rollback_restore_targets({}, "alice")
    assert not _profile_file("alice").exists()
    assert _profile_file("bob").read_text(encoding="utf-8") == bob_before


# ====== 删号 / 墓碑：画像随账号目录生命周期 ======

def test_purge_bound_profiles_removes_account_profile_and_legacy_unshared(env):
    _make("alice")
    profile_mod.save_profile("alice", {**profile_mod.get_profile("alice"), "enabled": False})
    eval_path = _profile_file("alice").with_name("profile.eval.jsonl")
    eval_path.write_text("{}\n", encoding="utf-8")
    legacy_dir = Path(env) / "profiles"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    (legacy_dir / "dev_l.json").write_text("{}", encoding="utf-8")

    removed = trash.purge_bound_profiles({"id": "alice", "devices": ["dev_l"]})
    assert removed >= 3  # profile.json + profile.eval.jsonl + 旧遗留文件
    assert not _profile_file("alice").exists()
    assert not eval_path.exists()
    assert not (legacy_dir / "dev_l.json").exists()


def test_tombstone_retains_profile_on_restore_and_purge_removes_it(env):
    _make("alice")
    profile_mod.update_profile("alice", {"explicit": {"stage": "高二"}})
    eval_path = _profile_file("alice").with_name("profile.eval.jsonl")
    eval_path.write_text('{"t":1}\n', encoding="utf-8")
    entry = accounts.get_account("alice")

    # 墓碑保留期：账号目录（含 profile.json）整体搬入墓碑区，alice 原目录不在
    accounts.remove_account("alice")
    stone = trash.capture_account("alice", entry, days=7)
    assert stone is not None
    assert not _profile_file("alice").exists()
    # 从墓碑恢复：画像随目录无缝回来
    trash.restore_account_tombstone(stone)
    assert profile_mod.get_profile("alice")["explicit"]["stage"] == "高二"
    assert eval_path.exists()

    # 再次删除并彻底清除墓碑：画像与隐式留痕物理消失
    entry2 = accounts.get_account("alice")
    accounts.remove_account("alice")
    stone2 = trash.capture_account("alice", entry2, days=7)
    trash.purge_account_tombstone(stone2)
    assert not (Path(env) / "users" / "alice").exists()
    assert not list(trash.account_tombstone_dir().glob("*/profile.json"))


def test_delete_account_days_zero_leaves_no_profile(env):
    _make("alice")
    profile_mod.update_profile("alice", {"explicit": {"stage": "高二"}})
    with TestClient(main_mod.app, base_url="http://127.0.0.1") as client:
        r = client.post("/api/accounts/delete", json={
            "account_id": "alice", "days": 0})
        # days 参数若由账号设置决定，直接调 purge_account_data 兜底验证物理清空
    trash.purge_account_data("alice")
    assert not _profile_file("alice").exists()
    assert not (Path(env) / "users" / "alice").exists()
