"""步骤 04A（C-1）：画布图为主投影、严格消息边界、停双写与阶段二孤儿归档安全门禁测试。"""

from pathlib import Path
import importlib.util
import json
import sys

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

import main as main_mod  # noqa: E402
from server import accounts, config as config_mod, context, storage  # noqa: E402


@pytest.fixture
def c1_env(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(config_mod, "DATA_DIR", data_dir)
    storage._KV_BLOAT_WARNED.clear()
    return data_dir


def _client():
    return TestClient(main_mod.app, base_url="http://127.0.0.1")


def _seed_session(sid: str, title: str = "测试画布", account: str = "default"):
    paths = accounts.resolve_paths(account)
    paths.root.mkdir(parents=True, exist_ok=True)
    sessions = storage._read_json(paths.sessions_path, {})
    sessions[sid] = {"id": sid, "title": title, "createdAt": 1000, "updatedAt": 1000}
    storage._write_json(paths.sessions_path, sessions)


def test_graph_projection_excludes_deleted_nodes_from_llm_context(c1_env):
    """删除画布消息节点后，图投影与所有模型上下文构造入口均不得再看到已删内容。"""
    sid = "sess_c1_del"
    _seed_session(sid)
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "q-1001", "kind": "user", "fromMessage": True, "content": "保留的问题", "timestamp": 1001, "branchId": "main"},
            {"id": "a-1002", "kind": "answer", "fromMessage": True, "content": "保留的回答", "timestamp": 1002, "branchId": "main"},
            {"id": "q-1003", "kind": "user", "fromMessage": True, "content": "被 harnessDeleted 删掉的问题", "timestamp": 1003, "branchId": "main"},
            {"id": "a-1004", "kind": "answer", "fromMessage": True, "content": "被 deletedMessageTimestamps 删掉的回答", "timestamp": 1004, "branchId": "main"},
        ],
        "harnessDeleted": {"q-1003": True},
        "deletedMessageTimestamps": {"1004": True},
        "harnessNodeOverrides": {"a-1002": {"content": "覆写后的保留回答"}},
    }, account="default")

    projected = context.project_graph_to_messages(sid, account="default")
    assert len(projected) == 2
    assert projected[0]["role"] == "user" and projected[0]["content"] == "保留的问题"
    assert projected[1]["role"] == "assistant" and projected[1]["content"] == "覆写后的保留回答"

    # _load_session_context / _load_session_context_from_path / _load_messages 全链核对
    msgs = context._load_session_context(sid, account="default")
    joined = "\n".join(m.get("content", "") for m in msgs)
    assert "保留的问题" in joined
    assert "覆写后的保留回答" in joined
    assert "被 harnessDeleted 删掉的问题" not in joined
    assert "被 deletedMessageTimestamps 删掉的回答" not in joined

    path_msgs = context._load_session_context_from_path(
        sid,
        [
            {"kind": "user", "timestamp": 1001},
            {"kind": "answer", "timestamp": 1002},
            {"kind": "user", "timestamp": 1003},
            {"kind": "answer", "timestamp": 1004},
        ],
        account="default",
    )
    path_joined = "\n".join(m.get("content", "") for m in path_msgs)
    assert "保留的问题" in path_joined
    assert "覆写后的保留回答" in path_joined
    assert "被 harnessDeleted 删掉的问题" not in path_joined
    assert "被 deletedMessageTimestamps 删掉的回答" not in path_joined

    direct = context._load_messages(sid, account="default")
    assert len(direct) == 2


def test_real_workflow_canvas_never_projects_fake_chat_messages(c1_env):
    """回归：真实流程画布中的 user-custom-* / answer-custom-* 节点绝不得被误投影为聊天消息。"""
    sid = "sess_c1_workflow_real"
    _seed_session(sid, title="热力学流程画布")
    # 模拟真实用户画布：既有普通流程节点（无 fromMessage），又有 2 条存量聊天消息在 messages/<sid>.json
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "user-custom-1", "kind": "user", "content": "奥托循环", "timestamp": 3001},
            {"id": "answer-custom-1", "kind": "answer", "analysis": "这是一段画布流程分析文本", "timestamp": 3002},
            {"id": "mod-custom-1", "kind": "module", "title": "等容吸热", "content": "Q1 = Cv(T3-T2)"},
        ],
    }, account="default")
    storage._write_json(storage._get_messages_path(sid, account="default"), [
        {"role": "user", "content": "真实聊天问题1", "timestamp": 2001},
        {"role": "assistant", "content": "真实聊天回答1", "timestamp": 2002},
    ])

    projected = context.project_graph_to_messages(sid, account="default")
    assert len(projected) == 2
    assert [m["content"] for m in projected] == ["真实聊天问题1", "真实聊天回答1"]
    assert all("奥托循环" not in m["content"] and "画布流程分析" not in m["content"] for m in projected)

    # 在未迁移旧画布上删除一条旧聊天（通过 deletedMessageTimestamps），模型上下文也立即生效
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "user-custom-1", "kind": "user", "content": "奥托循环", "timestamp": 3001},
            {"id": "answer-custom-1", "kind": "answer", "analysis": "这是一段画布流程分析文本", "timestamp": 3002},
        ],
        "deletedMessageTimestamps": {"2002": True},
    }, account="default")
    projected_after = context.project_graph_to_messages(sid, account="default")
    assert [m["content"] for m in projected_after] == ["真实聊天问题1"]
    ctx_after = "\n".join(m.get("content", "") for m in context._load_session_context(sid, account="default"))
    assert "真实聊天问题1" in ctx_after
    assert "真实聊天回答1" not in ctx_after
    assert "奥托循环" not in ctx_after


def test_d_l5_1_module_shell_aggregation_fallback(c1_env):
    """D-L5-1：fromMessage 回答节点正文为空但连有 module 子节点时，按模块外壳聚合正文。"""
    sid = "sess_c1_mod_shell"
    _seed_session(sid)
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "q-6001", "kind": "user", "fromMessage": True, "content": "解释麦克斯韦方程组", "timestamp": 6001},
            {"id": "a-6002", "kind": "answer", "fromMessage": True, "content": "", "analysis": "总述", "timestamp": 6002},
            {"id": "m-1", "kind": "module", "title": "高斯定律", "content": "电通量正比于电荷"},
            {"id": "m-2", "kind": "module", "title": "法拉第定律", "content": "变化磁场产生电场"},
        ],
        "connections": [
            {"from": "a-6002", "to": "m-1"},
            {"from": "a-6002", "to": "m-2"},
        ],
    }, account="default")

    projected = context.project_graph_to_messages(sid, account="default")
    assert len(projected) == 2
    ans = projected[1]["content"]
    assert "高斯定律" in ans and "电通量正比于电荷" in ans
    assert "法拉第定律" in ans and "变化磁场产生电场" in ans


def test_legacy_timestamp_mapping_and_legacy_fallback_without_branch_type(c1_env):
    """兼容 legacyTimestamp 索引，且无图老会话（含无 branchType 遗留消息）平滑回退。"""
    sid_new = "sess_c1_legacy_ts"
    _seed_session(sid_new)
    storage.kv_write(f"graph:{sid_new}", {
        "customNodes": [
            {"id": "q-5001", "kind": "user", "fromMessage": True, "content": "带 legacyTimestamp 的问题", "timestamp": 5001, "legacyTimestamp": 9001},
            {"id": "a-5002", "kind": "answer", "fromMessage": True, "content": "带 legacyTimestamp 的回答", "timestamp": 5002, "legacyTimestamp": 9002},
        ],
    }, account="default")
    path_msgs = context._load_session_context_from_path(
        sid_new,
        [{"kind": "user", "timestamp": 9001}, {"kind": "answer", "timestamp": 9002}],
        account="default",
    )
    path_ctx = "\n".join(m.get("content", "") for m in path_msgs)
    assert "带 legacyTimestamp 的问题" in path_ctx
    assert "带 legacyTimestamp 的回答" in path_ctx

    # 无 graph:<sid> 的老会话：回退读旧 messages/<sid>.json，且不依赖 branchType
    sid_old = "sess_c1_old_no_graph"
    _seed_session(sid_old)
    storage._write_json(storage._get_messages_path(sid_old, account="default"), [
        {"role": "user", "content": "老会话问题（无 branchType）", "timestamp": 3001},
        {"role": "assistant", "content": "老会话回答（无 branchType）", "timestamp": 3002},
    ])
    old_msgs = context.project_graph_to_messages(sid_old, account="default")
    assert len(old_msgs) == 2
    assert old_msgs[0]["content"] == "老会话问题（无 branchType）"
    assert old_msgs[1]["content"] == "老会话回答（无 branchType）"


def test_http_routes_graph_projection_and_honest_readonly_post(c1_env):
    """GET /messages 与 batch 走图投影；POST /messages 返回诚实只读响应与投影镜像；DELETE 只清消息节点保留流程节点。"""
    sid = "sess_c1_http"
    _seed_session(sid)
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "user-custom-keep", "kind": "user", "content": "普通流程节点"},
            {"id": "q-2001", "kind": "user", "fromMessage": True, "content": "图内问题", "timestamp": 2001},
            {"id": "a-2002", "kind": "answer", "fromMessage": True, "content": "图内回答", "timestamp": 2002},
        ],
        "deletedMessageTimestamps": {"9999": True},
    }, account="default")

    with _client() as client:
        sess_map = client.get("/api/sessions").json()
        assert sess_map[sid]["msgSaved"] is True

        msgs = client.get(f"/api/sessions/{sid}/messages").json()
        assert [m["content"] for m in msgs] == ["图内问题", "图内回答"]

        batch = client.post("/api/sessions/messages-batch", json={"ids": [sid]}).json()
        assert [m["content"] for m in batch["messages"][sid]] == ["图内问题", "图内回答"]

        # D-L5-3：POST /messages 不写盘、不假报 X-Phy-Stored: 1，返回只读标记与当前投影镜像
        r = client.post(f"/api/sessions/{sid}/messages", json={
            "messages": [{"role": "user", "content": "试图复活的旧消息", "timestamp": 9999}],
        })
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert body["written"] is False
        assert body["deprecated"] is True
        assert body["readOnly"] is True
        assert body["count"] == 2
        assert [m["content"] for m in body["messages"]] == ["图内问题", "图内回答"]
        assert r.headers.get("X-Phy-Deprecated") == "graph-projection"
        assert r.headers.get("X-Phy-ReadOnly") == "1"
        assert r.headers.get("X-Phy-Stored") == "0"
        assert not storage._get_messages_path(sid, account="default").exists()

        # DELETE /messages 只清空消息节点与墓碑，保留普通流程节点
        r_del = client.delete(f"/api/sessions/{sid}/messages")
        assert r_del.status_code == 200
        assert client.get(f"/api/sessions/{sid}/messages").json() == []
        g_after = storage.kv_read(f"graph:{sid}", {}, account="default")
        assert [n["id"] for n in g_after["customNodes"]] == ["user-custom-keep"]


def test_graph_kv_write_updates_md_archive_on_new_message_only_1124_rule(c1_env):
    """写新 fromMessage 节点进 graph:<sid> 自动更新 .md 归档；编辑既有正文或写覆写不重绘 .md（11-24 铁律）。"""
    sid = "sess_c1_md_arch"
    _seed_session(sid, title="拉格朗日力学")
    with _client() as client:
        # 第一次写入新消息节点 → 自动生成 .md 归档
        r1 = client.post(f"/api/kv/graph:{sid}", json={"value": {
            "customNodes": [
                {"id": "q-10", "kind": "user", "fromMessage": True, "content": "什么是作用量？", "timestamp": 10},
                {"id": "a-11", "kind": "answer", "fromMessage": True, "content": "原始回答正文", "timestamp": 11},
            ],
        }})
        assert r1.status_code == 200
        arch_dir = storage.history_dir("default")
        files = list(arch_dir.glob("*.md"))
        assert len(files) == 1
        md_text_1 = files[0].read_text(encoding="utf-8")
        assert "什么是作用量？" in md_text_1 and "原始回答正文" in md_text_1

        # 仅修改既有节点正文或追加 harnessNodeOverrides（无新增 fromMessage）→ 11-24 铁律：不重写 .md
        r2 = client.post(f"/api/kv/graph:{sid}", json={"value": {
            "customNodes": [
                {"id": "q-10", "kind": "user", "fromMessage": True, "content": "什么是作用量？", "timestamp": 10},
                {"id": "a-11", "kind": "answer", "fromMessage": True, "content": "编辑后的正文", "timestamp": 11},
            ],
            "harnessNodeOverrides": {"a-11": {"content": "覆写正文"}},
        }})
        assert r2.status_code == 200
        md_text_2 = files[0].read_text(encoding="utf-8")
        assert "原始回答正文" in md_text_2
        assert "编辑后的正文" not in md_text_2


def test_session_history_reads_graph_projection_directly(c1_env):
    """D-L5-1 读方收口：write_message_archive 在无旧消息文件时直接从图投影生成可读 Markdown。"""
    sid = "sess_c1_hist"
    _seed_session(sid, title="量子隧穿")
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "q-1", "kind": "user", "fromMessage": True, "content": "什么是势垒穿透？", "timestamp": 1700000000000},
            {"id": "a-2", "kind": "answer", "fromMessage": True, "content": "波函数在势垒内指数衰减。", "timestamp": 1700000001000},
        ],
    }, account="default")
    assert not storage._get_messages_path(sid, account="default").exists()
    storage.write_message_archive(sid, account="default")
    files = list(storage.history_dir("default").glob("*.md"))
    assert len(files) == 1
    text = files[0].read_text(encoding="utf-8")
    assert "什么是势垒穿透？" in text
    assert "波函数在势垒内指数衰减。" in text


def test_stage2_archive_legacy_orphan_messages_safety_gate_and_idempotency(c1_env):
    """阶段二（D-L5-2）：默认安全门禁跳过未迁移旧会话，只归档已迁移会话的真孤儿，幂等且永不删原文件。"""
    # 1. 未迁移旧会话（有普通流程画布节点，但无 fromMessage 节点）→ 绝不能被误判为孤儿
    sid_unmigrated = "sess_c1_unmigrated"
    _seed_session(sid_unmigrated)
    storage.kv_write(f"graph:{sid_unmigrated}", {
        "customNodes": [{"id": "user-custom-1", "kind": "user", "content": "普通流程节点"}],
    }, account="default")
    unmigrated_msg_path = storage._get_messages_path(sid_unmigrated, account="default")
    storage._write_json(unmigrated_msg_path, [
        {"role": "user", "content": "正常旧会话聊天1", "timestamp": 8001},
        {"role": "assistant", "content": "正常旧会话聊天2", "timestamp": 8002},
    ])

    # 2. 已迁移会话（含 fromMessage=True 节点），且旧文件里多出一条未被图收录的孤儿消息 ts=1003
    sid_migrated = "sess_c1_orphan"
    _seed_session(sid_migrated)
    storage.kv_write(f"graph:{sid_migrated}", {
        "customNodes": [
            {"id": "q-1001", "kind": "user", "fromMessage": True, "content": "已入图问题", "timestamp": 1001},
            {"id": "a-2002", "kind": "answer", "fromMessage": True, "content": "已入图回答", "timestamp": 2002, "legacyTimestamp": 1002},
        ],
    }, account="default")
    legacy_path = storage._get_messages_path(sid_migrated, account="default")
    storage._write_json(legacy_path, [
        {"role": "user", "content": "已入图问题", "timestamp": 1001},
        {"role": "assistant", "content": "已入图回答", "timestamp": 1002},
        {"role": "assistant", "content": "仅在旧消息文件的孤儿回复", "timestamp": 1003},
    ])

    res1 = storage.archive_legacy_orphan_messages(account="default")
    assert res1["archived_sessions"] == 1
    assert res1["archived_messages"] == 1

    # 未迁移会话不得出现在 migration_legacy/messages/ 中
    assert not (storage.legacy_messages_archive_dir("default") / f"{sid_unmigrated}.json").exists()

    # 原消息文件绝不能被物理删除
    assert legacy_path.is_file()
    assert unmigrated_msg_path.is_file()

    archived_file = storage.legacy_messages_archive_dir("default") / f"{sid_migrated}.json"
    assert archived_file.is_file()
    archived = storage._read_json(archived_file, [])
    assert len(archived) == 1
    assert archived[0]["timestamp"] == 1003

    # 幂等：重复执行不重复追加
    res2 = storage.archive_legacy_orphan_messages(account="default")
    assert res2["archived_sessions"] == 0
    assert res2["archived_messages"] == 0

    # 启动流程契约：main.py 启动时不得自动执行阶段二归档
    main_src = (ROOT / "src" / "main.py").read_text(encoding="utf-8")
    assert "archive_legacy_orphan_messages" not in main_src


def _load_ops_script(name: str):
    path = ROOT / "scripts" / "ops" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"_c1_ops_{name}", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _seed_account_with_orphans(account: str, sid: str):
    paths = accounts.resolve_paths(account)
    paths.root.mkdir(parents=True, exist_ok=True)
    sessions_path = paths.sessions_path
    sessions = storage._read_json(sessions_path, {})
    sessions[sid] = {"id": sid, "title": "测试画布", "createdAt": 1, "updatedAt": 1}
    storage._write_json(sessions_path, sessions)
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "q-1", "kind": "user", "fromMessage": True, "content": "已入图问题", "timestamp": 1},
        ],
    }, account=account)
    legacy_path = storage._get_messages_path(sid, account=account)
    storage._write_json(legacy_path, [
        {"role": "user", "content": "已入图问题", "timestamp": 1},
        {"role": "assistant", "content": "孤儿回复", "timestamp": 2},
    ])
    return legacy_path


def _init_ops_env(c1_env):
    accounts._ENSURED.clear()
    accounts._REGISTRY_CACHE["key"] = None
    accounts._REGISTRY_CACHE["entries"] = {}


def test_stage2_archive_script_scans_registry_and_only_archives_requested_account(c1_env, monkeypatch, capsys):
    """运维入口：按注册表扫描全部账号、--account 只处理指定账号、非法账号返回 2，绝不删旧文件。"""
    _init_ops_env(c1_env)
    accounts.save_registry({
        "default": {"id": "default", "name": "我的"},
        "acctb0000001": {"id": "acctb0000001", "name": "账号B"},
    })
    legacy_default = _seed_account_with_orphans("default", "sess_orphan_default")
    legacy_b = _seed_account_with_orphans("acctb0000001", "sess_orphan_b")
    script = _load_ops_script("archive_legacy_orphan_messages")

    monkeypatch.setattr(sys, "argv", ["archive_legacy_orphan_messages.py"])
    assert script.main() == 0
    out = capsys.readouterr().out
    assert "账号 default" in out and "账号 acctb0000001" in out
    assert "归档 1 个会话 / 1 条孤儿消息" in out
    for account, sid in (("default", "sess_orphan_default"), ("acctb0000001", "sess_orphan_b")):
        archived = storage.legacy_messages_archive_dir(account) / f"{sid}.json"
        assert archived.is_file()
        rows = storage._read_json(archived, [])
        assert len(rows) == 1 and rows[0]["content"] == "孤儿回复"
    assert legacy_default.is_file() and legacy_b.is_file()

    # --account 指定只处理一个账号（另一账号新增孤儿也不应被扫到）
    extra_legacy_b = storage._get_messages_path("sess_orphan_b", account="acctb0000001")
    rows_b = storage._read_json(extra_legacy_b, [])
    rows_b.append({"role": "assistant", "content": "账号B新增孤儿", "timestamp": 3})
    storage._write_json(extra_legacy_b, rows_b)
    monkeypatch.setattr(sys, "argv", ["archive_legacy_orphan_messages.py", "--account", "default"])
    assert script.main() == 0
    rows_b_after = storage._read_json(storage.legacy_messages_archive_dir("acctb0000001") / "sess_orphan_b.json", [])
    assert len(rows_b_after) == 1

    # 非法账号显式传入必须返回 2，不能悄悄回落到 default 误操作
    monkeypatch.setattr(sys, "argv", ["archive_legacy_orphan_messages.py", "--account", "../evil"])
    assert script.main() == 2
    err = capsys.readouterr().err
    assert "非法账号" in err
    assert legacy_default.is_file()


def test_backfill_history_archive_script_uses_graph_projection(c1_env, monkeypatch, capsys):
    """回填脚本从图投影取消息并由 write_message_archive 统一重绘，图内 fromMessage 正文不丢。"""
    _init_ops_env(c1_env)
    sid = "sess_backfill_graph"
    _seed_session(sid, title="图投影回填")
    storage.kv_write(f"graph:{sid}", {
        "customNodes": [
            {"id": "q-1", "kind": "user", "fromMessage": True, "content": "图里的问题", "timestamp": 1001},
            {"id": "a-2", "kind": "answer", "fromMessage": True, "content": "图里的回答", "timestamp": 1002},
            {"id": "m-3", "kind": "module", "content": "普通模块节点", "timestamp": 1003},
        ],
    }, account="default")
    assert not storage._get_messages_path(sid, account="default").exists()
    script = _load_ops_script("backfill_history_archive")
    monkeypatch.setattr(sys, "argv", ["backfill_history_archive.py", "--account", "default"])
    assert script.main() == 0
    files = list(storage.history_dir("default").glob(f"*-{sid[-8:]}.md"))
    assert len(files) == 1
    text = files[0].read_text(encoding="utf-8")
    assert "图里的问题" in text and "图里的回答" in text and "普通模块节点" in text
    assert "聊天消息 2 条" in text and "画布节点 1 个" in text
    out = capsys.readouterr().out
    assert "消息 2" in out
    assert not storage._get_messages_path(sid, account="default").exists()


def test_import_browser_messages_script_writes_frommessage_graph_and_keeps_legacy_file(c1_env, tmp_path, monkeypatch):
    """浏览器消息导入写入 graph:<sid> 的 fromMessage 节点、超长正文截断，旧消息文件原样保留。"""
    _init_ops_env(c1_env)
    sid = "sess_browser_import"
    _seed_session(sid, title="浏览器导入")
    legacy_path = storage._get_messages_path(sid, account="default")
    legacy_rows = [{"role": "user", "content": "旧文件已有问题", "timestamp": 11}]
    storage._write_json(legacy_path, legacy_rows)
    long_text = "长" * 300_500
    dump_path = tmp_path / "browser_msgs.json"
    dump_path.write_text(json.dumps({
        "phymathia_msgs_" + sid: [
            {"role": "user", "content": "浏览器问题", "timestamp": 12},
            {"role": "assistant", "content": long_text, "timestamp": 13},
            {"role": "system", "content": "系统提示不入图", "timestamp": 14},
        ],
    }, ensure_ascii=False), encoding="utf-8")

    script = _load_ops_script("import_browser_messages")
    monkeypatch.setattr(sys, "argv", ["import_browser_messages.py", str(dump_path), "--account", "default"])
    assert script.main() == 0

    graph = storage.kv_read(f"graph:{sid}", {}, account="default")
    nodes = [n for n in graph.get("customNodes", []) if n.get("fromMessage")]
    contents = {n.get("content"): n for n in nodes}
    assert "旧文件已有问题" in contents
    assert "浏览器问题" in contents
    assert "系统提示不入图" not in contents
    long_nodes = [n for n in nodes if str(n.get("content", "")).startswith("长长长")]
    assert long_nodes and len(long_nodes[0]["content"]) == 300_000

    # 旧消息文件不得被删除或改写；归档走统一图投影
    assert legacy_path.is_file()
    assert storage._read_json(legacy_path, []) == legacy_rows
    files = list(storage.history_dir("default").glob(f"*-{sid[-8:]}.md"))
    assert len(files) == 1
    text = files[0].read_text(encoding="utf-8")
    assert "旧文件已有问题" in text and "浏览器问题" in text
    assert "系统提示不入图" not in text
