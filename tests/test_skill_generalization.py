"""步骤 10B：Skill 泛化（两层 cards/tags、三态导入、read_skill、预算、本地参考文件）与 #615 契约。"""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for _p in (str(ROOT), str(ROOT / "src")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from harness import skill_forge  # noqa: E402
from server import accounts, backup, config, package_builder, search_provider, skill_refs, skill_registry, storage  # noqa: E402
from route_test_base import RouteTestBase  # noqa: E402

BODY = (
    "## 适用\n斜面、悬挂、叠放受力分析。\n\n"
    "## 步骤\n1. 明确研究对象；2. 画受力清单；3. 正交分解列方程。\n"
)


@pytest.fixture(autouse=True)
def _isolated_data_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path, raising=False)
    monkeypatch.setenv("PHYMATHIA_SKILL_ROUTER", "1")
    skill_registry.reload_skills()
    yield
    skill_registry.reload_skills()


def _save(sid, cards=None, tags=None, body=BODY, account="alice", name=None):
    return skill_registry.save_skill(
        account,
        {
            "id": sid,
            "name": name or f"技能{sid}",
            "desc": f"适用描述 {sid}",
            "cards": cards,
            "tags": tags,
            "body": body,
        },
    )


def test_cards_tags_frontmatter_roundtrip_and_extend_alias():
    item = _save("rt-skill", cards=["direct", "extend"], tags=["explain", "derive"])
    assert item["cards"] == ["direct", "learn"]
    assert "extend" not in item["cards"]
    assert item["scope"] == ["learn"]
    assert item["tags"] == ["explain", "derive"]
    assert item["reviewStatus"] == "ok"

    md_path = skill_registry._user_dir("alice") / "rt-skill.md"
    raw = md_path.read_text(encoding="utf-8")
    assert "cards: direct, learn" in raw
    assert "tags: explain, derive" in raw
    assert "extend" not in raw.split("metadata:")[0]

    again = skill_registry.get("rt-skill", "alice")
    assert again["cards"] == ["direct", "learn"]
    assert again["tags"] == ["explain", "derive"]

    # 旧 md 写 scope: extend 仅在 Skill 边界映射 learn，不双写 extend
    (skill_registry._user_dir("alice") / "legacy-ext.md").write_text(
        "---\nname: legacy-ext\ndescription: 旧扩展\nmetadata:\n  title: 旧扩展\n  scope: extend\n---\n\n" + BODY,
        encoding="utf-8",
    )
    skill_registry.reload_skills("alice")
    leg = skill_registry.get("legacy-ext", "alice")
    assert leg["scope"] == ["learn"]
    assert leg["cards"] == ["learn"]
    assert "extend" not in leg["scope"]

    # 保存 cards: ['extend'] 的旧 md 经 state 覆盖也不能让对外 scope 出现 extend
    skill_registry.set_skill_scope("alice", "legacy-ext", ["extend"])
    leg2 = skill_registry.get("legacy-ext", "alice")
    assert "extend" not in (leg2.get("scope") or [])
    assert "extend" not in (leg2.get("cards") or [])

    # read_skill 账号严格必填与隔离
    assert skill_registry.read_skill("rt-skill", "alice")["body"] == BODY.strip()
    assert skill_registry.read_skill("rt-skill", "bob") is None
    assert skill_registry.read_skill("rt-skill", None) is None


def test_import_pending_confirm_not_delivered_until_confirm_and_http():
    parsed = skill_registry.parse_import(
        "---\nid: imp-direct\nname: 直接技能\ndescription: 直接回答时用\nscope: direct\n---\n\n" + BODY,
        "imp.md",
    )
    assert parsed["ok"] is True
    assert parsed["cards"] == ["direct"]
    assert parsed["reviewStatus"] == "pending_confirm"

    # 完全没写范围且猜不到时：仍能解析为 pending_confirm（不卡硬错误）
    orig_guess = skill_registry.guess_modules
    try:
        skill_registry.guess_modules = lambda *a, **k: []
        p_noscope = skill_registry.parse_import(
            "---\nid: imp-noscope\nname: 无范围技能\ndescription: 特殊专用\n---\n\n" + BODY,
            "noscope.md",
        )
    finally:
        skill_registry.guess_modules = orig_guess
    assert p_noscope["ok"] is True
    assert p_noscope["cards"] == []
    assert p_noscope["reviewStatus"] == "pending_confirm"

    res = skill_registry.import_skills("alice", [{
        "id": "imp-direct", "name": "直接技能", "desc": "直接回答时用",
        "cards": ["direct"], "tags": ["explain"], "body": BODY,
    }])
    assert res["imported"][0]["reviewStatus"] == "pending_confirm"

    # 确认前：正式投递、候选卡、by_scope 全部排除
    out_pre = skill_registry.deliver_skills({"target": {"kind": "direct"}}, "alice", skill_ids=["imp-direct"])
    assert out_pre["text"] == ""
    assert out_pre["dropped"][0]["reason"] == "unconfirmed"
    assert skill_registry.menu_block(["direct"], "alice") == ""
    assert "imp-direct" not in [x["id"] for x in skill_registry.by_scope(["direct"], "alice")]
    assert "imp-direct" in [x["id"] for x in skill_registry.by_scope(["direct"], "alice", include_unconfirmed=True)]

    # 试跑预览可见未确认条目（标记 reviewStatus 供 UI 区分）
    _save("pend-phys", cards=["physics"])
    skill_registry.import_skills("alice", [{
        "id": "imp-phys-pend", "name": "待确认物理", "desc": "斜面物理", "cards": ["physics"], "body": BODY,
    }])
    pv_rows = [c for c in skill_registry.preview("斜面受力分析", ["physics"], "alice")["candidates"] if c["id"] == "imp-phys-pend"]
    assert pv_rows and pv_rows[0]["reviewStatus"] == "pending_confirm"
    assert skill_registry.deliver_skills({"target": {"module": "physics"}}, "alice", skill_ids=["imp-phys-pend"])["text"] == ""

    # 确认后：翻 ok 且可挂 direct 卡
    confirmed = skill_registry.confirm_skill_scope("alice", "imp-direct")
    assert confirmed["reviewStatus"] == "ok"
    out_post = skill_registry.deliver_skills({"target": {"kind": "direct"}}, "alice", skill_ids=["imp-direct"])
    assert out_post["skill_ids"] == ["imp-direct"]
    assert BODY.strip() in out_post["text"]

    # 走 HTTP 三态接口与导出接口（非默认账号 + 只读查阅态保护）
    case = RouteTestBase("run")
    case.setUp()
    try:
        accounts.register_account("acc_b", name="B")
        accounts.ensure_account("acc_b")
        skill_registry.import_skills("acc_b", [{
            "id": "http-imp", "name": "HTTP导入", "desc": "测试用", "cards": ["direct"], "body": BODY,
        }])
        client = case.client
        r_list = client.get("/api/skills", params={"account_id": "acc_b"})
        assert r_list.status_code == 200
        row = next(x for x in r_list.json()["skills"] if x["id"] == "http-imp")
        assert row["reviewStatus"] == "pending_confirm"

        # 未确认直接 deliver 不到
        pre = skill_registry.requested_block({"skill": {"id": "http-imp", "module": "direct"}}, "acc_b")
        assert pre == ("", "")

        # 只读查阅态禁止确认
        r_ro = client.post(
            "/api/skills/confirm", params={"account_id": "acc_b"},
            json={"id": "http-imp"}, headers={"X-Phymathia-Readonly": "1"},
        )
        assert r_ro.status_code == 403

        r_c = client.post("/api/skills/confirm", params={"account_id": "acc_b"}, json={"id": "http-imp"})
        assert r_c.status_code == 200, r_c.text
        assert r_c.json()["reviewStatus"] == "ok"
        assert r_c.json()["cards"] == ["direct"]

        r_e = client.post("/api/skills/export", params={"account_id": "acc_b"}, json={"ids": ["http-imp"]})
        assert r_e.status_code == 200, r_e.text
        files = r_e.json()["files"]
        assert len(files) == 1 and files[0]["id"] == "http-imp"
        back = skill_registry.parse_import(files[0]["text"], files[0]["filename"])
        assert back["cards"] == ["direct"]
        assert back["id"] == "http-imp"
    finally:
        case.tearDown()


def test_invalid_scope_needs_adapt_keeps_raw_and_review_survives_other_writes():
    res = skill_registry.import_skills("alice", [{
        "id": "bad-scope-s", "name": "坏范围", "desc": "范围写错",
        "rawScope": "bogus-card", "cards": [], "body": BODY,
    }])
    assert res["imported"][0]["reviewStatus"] == "needs_adapt"
    item = skill_registry.get("bad-scope-s", "alice")
    assert item["reviewStatus"] == "needs_adapt"
    assert item["rawScope"] == "bogus-card"
    assert skill_registry.deliver_skills({"target": {"kind": "physics"}}, "alice", skill_ids=["bad-scope-s"])["text"] == ""

    # 其他 state 写入不会冲掉 review 表
    _save("other-s", cards=["physics"])
    skill_registry.set_skill_scope("alice", "other-s", ["math"])
    st = skill_registry.read_state("alice")
    assert st["review"]["bad-scope-s"]["status"] == "needs_adapt"
    assert st["review"]["bad-scope-s"]["rawScope"] == "bogus-card"


def test_read_skill_public_and_forge_never_calls_reg_get(monkeypatch):
    _save("forge-base", cards=["physics"], tags=["explain"])
    first = skill_forge.execute_skill_tool("read_skill", {"id": "forge-base"}, "alice")
    assert first["id"] == "forge-base" and first["body"] == BODY.strip()
    assert first["cards"] == ["physics"] and first["tags"] == ["explain"]

    # 封死 forge 可见的 reg.get：forge 的查/预览/入册依然全部走公开 read_skill 成功
    class _NoGetReg:
        def __getattr__(self, name):
            if name == "get":
                raise AssertionError("skill_forge 不得再调用 skill_registry.get")
            return getattr(skill_registry, name)

    monkeypatch.setattr(skill_forge, "_registry", lambda: _NoGetReg())
    r1 = skill_forge.execute_skill_tool("read_skill", {"id": "forge-base"}, "alice")
    assert r1["id"] == "forge-base"
    spec = skill_forge.execute_skill_tool("skill_spec", {}, "alice")
    assert spec.get("scopeSpec") or spec.get("authorGuide") or "scopeSpec" in json.dumps(spec) or "authorGuide" in json.dumps(spec)

    draft = {
        "id": "forge-new", "name": "新技能", "desc": "新技能描述", "cards": ["direct"], "tags": ["derive"], "body": BODY,
    }
    pv = skill_forge.execute_skill_tool("preview_skill", {"skill": draft}, "alice")
    assert pv.get("ok") is not False, pv
    token = pv["draftToken"]
    ins = skill_forge.execute_skill_tool("install_skill", {"skill": draft, "token": token}, "alice")
    assert ins.get("ok") is not False, ins
    d_cards1 = skill_registry.validate_skill("alice", dict(draft, cards=["direct"]))
    d_cards2 = skill_registry.validate_skill("alice", dict(draft, cards=["physics"]))
    d_tags2 = skill_registry.validate_skill("alice", dict(draft, tags=["explain"]))
    assert skill_forge.draft_token(d_cards1) != skill_forge.draft_token(d_cards2)
    assert skill_forge.draft_token(d_cards1) != skill_forge.draft_token(d_tags2)

    caps = skill_registry.capabilities("alice")
    assert caps.get("scopeSpec") or "scopeSpec" in json.dumps(caps, ensure_ascii=False)
    assert caps.get("authorGuide")
    for row in caps["existing"]:
        assert "body" not in row
        assert "cards" in row and "reviewStatus" in row


def test_delivery_budget_and_card_guardrails(monkeypatch):
    _save("s-long", cards=["physics"], body="长" * 6001)
    r1 = skill_registry.deliver_skills({"target": {"module": "physics"}}, "alice", skill_ids=["s-long"])
    assert r1["text"] == "" and r1["dropped"][0]["reason"] == "item_over_6000"

    for sid in ("p1", "p2", "p3"):
        _save(sid, cards=["physics"], body=f"{sid}:" + "内" * 4500)
    r2 = skill_registry.deliver_skills(
        {"target": {"module": "physics"}}, "alice",
        skill_ids=["p1", "p2", "p3", "p1"], allow_auto=True,
    )
    assert r2["skill_ids"] == ["p1", "p2"]
    assert any(d["reason"] == "pool_over_12000" for d in r2["dropped"])

    # 手动 ≤3 挤占自动槽；不传手动时自动最多 1 条
    _save("auto-s", cards=["physics"])
    r_manual = skill_registry.deliver_skills(
        {"target": {"module": "physics"}}, "alice", skill_ids=["p1"], allow_auto=True,
    )
    assert r_manual["skill_ids"] == ["p1"]
    r_auto = skill_registry.deliver_skills(
        {"target": {"module": "physics"}}, "alice", skill_ids=None, allow_auto=True,
    )
    assert len(r_auto["skill_ids"]) == 1

    # 缺失/未知卡片绝不注入
    assert skill_registry.requested_block({"skill": {"id": "auto-s", "module": "bogus-card"}}, "alice") == ("", "")
    r_nocard = skill_registry.deliver_skills({}, "alice", skill_ids=["auto-s"], card_keys=[])
    assert r_nocard["text"] == ""
    # 纯 tags 技能在已知卡片下显式手动点名可用；未知卡片仍拒
    _save("tag-only-s", tags=["explain"])
    r_tag = skill_registry.deliver_skills({}, "alice", skill_ids=["tag-only-s"], card_keys=["direct"])
    assert r_tag["skill_ids"] == ["tag-only-s"]
    r_tag_bad = skill_registry.deliver_skills({}, "alice", skill_ids=["tag-only-s"], card_keys=["bogus"])
    assert r_tag_bad["text"] == ""

    # menu_block 超预算整卡略去（不截半行）
    monkeypatch.setattr(skill_registry, "MENU_BLOCK_MAX_CHARS", 220)
    for i in range(6):
        _save(f"m-{i}", cards=["physics"], body=BODY)
    menu = skill_registry.menu_block(["physics"], "alice")
    assert len(menu) > 0 and "整条略去未列出" in menu
    menu_lines = [ln for ln in menu.splitlines() if ln.startswith("- id=")]
    assert 1 <= len(menu_lines) < 6  # 超预算的整卡略去，不会半行截断
    for ln in menu_lines:
        sid_in = ln.split("｜", 1)[0].replace("- id=", "").strip()
        assert ln.endswith(f"适用描述 {sid_in}")


def test_compose_local_deterministic_zero_model_and_package_consistency(monkeypatch):
    udir = skill_registry._user_dir("alice")
    sdir = udir / "dir-ref-s"
    (sdir / "references").mkdir(parents=True)
    (sdir / "phymathia.md").write_text(
        "---\nname: dir-ref-s\ndescription: 斜面参考\nmetadata:\n  title: 斜面参考\n  scope: physics\ncards: physics\n---\n\n" + BODY,
        encoding="utf-8",
    )
    (sdir / "references" / "friction-slope.md").write_text(
        "# 斜面摩擦力受力分解\n斜面上物体受重力支持力与沿斜面向上的静摩擦力，正交分解到沿斜面与垂直斜面方向。" * 40,
        encoding="utf-8",
    )
    (sdir / "references" / "unrelated-cooking.md").write_text(
        "# 烘焙面包配方\n高筋面粉酵母温水揉成面团后发酵烘烤。" * 40,
        encoding="utf-8",
    )
    skill_registry.reload_skills("alice")

    # 禁掉模型挑选函数与网络请求，证明 compose_local 纯本地
    if hasattr(skill_refs, "_pick_skill_refs"):
        monkeypatch.setattr(skill_refs, "_pick_skill_refs", lambda *a, **k: (_ for _ in ()).throw(AssertionError("禁调模型选参考")))
    import httpx
    monkeypatch.setattr(httpx.Client, "post", lambda *a, **k: (_ for _ in ()).throw(AssertionError("禁发网络")))

    txt, files = skill_refs.compose_local("dir-ref-s", "斜面摩擦力正交分解", "alice")
    assert txt and "friction-slope.md" in files
    assert len(files) <= 2 and len(txt) <= 12000
    empty_txt, empty_files = skill_refs.compose_local("dir-ref-s", "zzzzqqqqxxxx", "alice")
    assert empty_txt == "" and empty_files == []

    # 打包台：挂载参考文件后 purpose='preview' 与 'send' 的 messages 与 manifest 完全一致
    nodes = [
        {"id": "q1", "kind": "user", "timestamp": "1", "content": "斜面摩擦力怎么正交分解"},
        {"id": "t1", "kind": "module", "moduleKey": "physics", "timestamp": "2", "content": "", "requirements": "讲斜面"},
    ]
    conns = [{"from": "q1", "to": "t1", "fromPort": "out-0", "toPort": "in-0"}]
    storage.kv_write("graph:cref", {"customNodes": nodes, "connections": conns, "updatedAt": 1}, account="alice")
    order = {
        "contract_version": 2, "task_kind": "card_generate",
        "canvas_id": "cref", "node_id": "t1", "model": "deepseek-chat",
        "skill_ids": ["dir-ref-s"],
    }
    prev = package_builder.build_package(order, "alice", purpose="preview")
    sent = package_builder.build_package(order, "alice", purpose="send")
    assert prev == sent
    assert "dir-ref-s" in prev["manifest"]["skill_ids"]
    # 打包台源码绝不 import 网络搜索或 HTTP 客户端自行外呼
    tree = ast.parse(Path(package_builder.__file__).read_text(encoding="utf-8"))
    imported = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            imported.update(a.name for a in n.names)
        elif isinstance(n, ast.ImportFrom) and n.module:
            imported.add(n.module)
    assert not any("search_provider" in m or "http_client" in m or "httpx" in m for m in imported)


def test_search_auth_0600_off_default_and_not_in_backup(monkeypatch):
    assert search_provider.load_search_config().get("provider") == "off"
    prov = search_provider.resolve_search_provider()
    assert isinstance(prov, search_provider.DisabledSearchProvider)
    assert prov.search("测试") == []
    sess = search_provider.SearchSession(prov, mode=3)
    with pytest.raises(search_provider.SearchDisabledError):
        sess.search("模式三禁止检索")

    p = search_provider.save_search_auth({"provider": "off", "apiKey": "sk-super-secret-615"})
    st_mode = search_provider.search_auth_path().stat().st_mode & 0o777
    assert st_mode == 0o600, oct(st_mode)
    assert "sk-super-secret-615" not in json.dumps(search_provider.public_search_auth(), ensure_ascii=False)

    payload = backup._build_backup_payload("default")
    dumped = json.dumps(payload, ensure_ascii=False)
    assert "sk-super-secret-615" not in dumped
    assert "search_auth.json" not in dumped
