"""#615 / L6-10 / BL-COST-1 联网检索默认关闭接口壳测试。

全程离线：用例通过 monkeypatch 把 httpx.Client / httpx.AsyncClient 与底层 socket
连接替换为一调即抛错的炸弹，钉住「默认 off / 接口壳 / mock / 配置读取」零外呼。
"""

import json
import socket
import stat
import urllib.request

import httpx
import pytest

from server import config as config_mod
from server import search_provider as sp


class _NetworkBomb:
    """任何实例化或调用都立刻失败的网络炸弹。"""

    def __init__(self, *args, **kwargs):
        raise AssertionError("BL-COST-1 禁止任何网络调用（httpx Client/AsyncClient 被实例化）")

    def __call__(self, *args, **kwargs):
        raise AssertionError("BL-COST-1 禁止任何网络调用")

    def __enter__(self):
        raise AssertionError("BL-COST-1 禁止进入 httpx context")

    async def __aenter__(self):
        raise AssertionError("BL-COST-1 禁止进入 httpx async context")


def _no_network_call(*args, **kwargs):
    raise AssertionError("BL-COST-1 禁止任何网络调用")


@pytest.fixture
def zero_network(monkeypatch):
    real_client, real_async = httpx.Client, httpx.AsyncClient
    # 即便有代码绕过 __init__（例如缓存的旧引用），HTTP 方法同样被锁死
    monkeypatch.setattr(real_client, "request", _no_network_call)
    monkeypatch.setattr(real_async, "request", _no_network_call)
    monkeypatch.setattr(httpx, "Client", _NetworkBomb)
    monkeypatch.setattr(httpx, "AsyncClient", _NetworkBomb)
    monkeypatch.setattr(urllib.request, "urlopen", _no_network_call)
    monkeypatch.setattr(socket.socket, "connect", _no_network_call)
    return True


def test_default_off_and_shells_zero_network(zero_network, tmp_path, monkeypatch):
    monkeypatch.setattr(config_mod, "DATA_DIR", tmp_path)

    # 未传配置且磁盘无文件 -> 默认 off
    cfg = sp.load_search_config()
    assert cfg["provider"] == "off"

    for config in (None, {}, {"provider": "off"}, {"provider": "不存在的供应商"}, {"provider": "BING"}):
        provider = sp.resolve_search_provider(config)
        assert provider.search("傅里叶变换") == []
        session = sp.SearchSession.from_config(config)
        assert session.search("傅里叶变换") == []
        assert session.channel == "off"
        assert session.channel == session.provider.channel

    # 两类预留 provider 形状的配置区分，本轮壳 search 也零外呼返回空
    ext = sp.resolve_search_provider({"provider": "tavily", "apiKey": "tvly-secret-1234"})
    assert isinstance(ext, sp.ExternalApiSearchProviderShell)
    assert ext.provider_type == "external_api"
    assert ext.channel == "api:tavily"
    assert ext.search("黎曼猜想", limit=5) == []

    native = sp.resolve_search_provider(
        {"provider": "model_native", "model": "demo-search-model"},
        native_whitelist={"demo-search-model"},
    )
    assert isinstance(native, sp.NativeModelSearchProviderShell)
    assert native.provider_type == "model_native"
    assert native.channel == "model_native:demo-search-model"
    assert native.search("黎曼猜想") == []

    # 原生模型不在白名单 -> 回退禁用壳
    rejected = sp.resolve_search_provider(
        {"provider": "model_native", "model": "other-model"},
        native_whitelist={"demo-search-model"},
    )
    assert isinstance(rejected, sp.DisabledSearchProvider)
    assert rejected.channel == "off"
    assert rejected.search("x") == []


def test_mock_provider_and_per_task_limits(zero_network):
    results = [
        {"title": f"来源{i}", "url": f"https://example.com/{i}", "snippet": f"摘要{i}"}
        for i in range(10)
    ]
    mock = sp.MockSearchProvider(results)
    session = sp.SearchSession(mock)

    # 单次结果最多 5 条（即便调用方请求 99 条）
    first = session.search("傅里叶级数 收敛条件", limit=99)
    assert 1 <= len(first) <= sp.MAX_SEARCH_RESULTS == 5
    assert session.calls_made == 1
    assert len(mock.calls) == 1

    # 单次任务受控预检索最多 1 次：第二次直接返回空且不再调用底层 provider
    second = session.search("另一个问题")
    assert second == []
    assert session.calls_made == 1
    assert len(mock.calls) == 1
    assert session.rejected_reason == "max_calls_reached"

    # 空查询不消耗预检索次数
    fresh_mock = sp.MockSearchProvider(results)
    fresh_session = sp.SearchSession(fresh_mock)
    assert fresh_session.search("   \n ") == []
    assert fresh_mock.calls == [] and fresh_session.calls_made == 0
    assert len(fresh_session.search("正常问题")) == 5

    # 直接调用 provider 也受 5 条与 300 字上限约束
    direct = mock.search("q" * 1000, limit=50)
    assert len(direct) == 5
    assert len(mock.calls[-1]["query"]) == sp.MAX_SEARCH_QUERY_CHARS


def test_mode_3_rejects_with_domain_error(zero_network):
    mock = sp.MockSearchProvider([{"title": "a", "url": "https://a.test", "snippet": "b"}])
    session = sp.SearchSession(mock, mode=3)
    with pytest.raises(sp.SearchDisabledError) as exc_info:
        session.search("模式三不许联网")
    assert isinstance(exc_info.value, ValueError)
    assert session.rejected_reason == "mode_3_forbidden"
    assert mock.calls == [] and session.calls_made == 0

    off_session = sp.SearchSession.from_config({"provider": "off"}, mode=3)
    with pytest.raises(sp.SearchDisabledError):
        off_session.search("模式三同样拒绝")


def test_query_truncation_and_channel_lock(zero_network):
    class _EmptyThenFailingProvider(sp.SearchProvider):
        provider_type = "external_api"
        channel = "api:tavily"

        def __init__(self):
            self.seen = []

        def search(self, query, *, limit=5):
            self.seen.append(query)
            return []  # 空结果也不触发跨通道切换

    p = _EmptyThenFailingProvider()
    session = sp.SearchSession(p)
    long_query = "  傅里叶  变换\n" + ("很长的问题描述" * 100)
    assert session.search(long_query, limit=99) == []
    expected_q = ("傅里叶 变换 " + ("很长的问题描述" * 100))[:sp.MAX_SEARCH_QUERY_CHARS]
    assert p.seen[0] == expected_q
    assert len(p.seen[0]) == sp.MAX_SEARCH_QUERY_CHARS == 300

    # 多次调用（包括预算耗尽后）通道始终锁定不变
    assert session.search("第二次尝试") == []
    assert session.channel == "api:tavily"
    assert session.provider is p

    # 底层抛错时也不改变锁定通道
    class _BoomProvider(sp.SearchProvider):
        channel = "model_native:locked-m"

        def search(self, query, *, limit=5):
            raise RuntimeError("模拟上游失败")

    boom_session = sp.SearchSession(_BoomProvider())
    with pytest.raises(RuntimeError):
        boom_session.search("测试异常不改道")
    assert boom_session.channel == "model_native:locked-m"


def test_format_web_evidence_pure_and_has_urls():
    items = [
        {"title": "傅里叶变换 - 百科", "url": "https://example.com/fourier", "snippet": "一种积分变换"},
        {"title": "解析延拓笔记", "url": "https://math.example.org/analytic", "content": "解析延拓简介"},
    ]
    snapshot = json.dumps(items, ensure_ascii=False, sort_keys=True)
    text_preview = sp.format_web_evidence(items)
    text_send = sp.format_web_evidence(items)
    assert text_preview == text_send  # 相同 web_evidence 下 preview / send 逐字一致
    assert json.dumps(items, ensure_ascii=False, sort_keys=True) == snapshot  # 不修改入参
    assert "https://example.com/fourier" in text_preview
    assert "https://math.example.org/analytic" in text_preview
    assert "来源 URL" in text_preview and "傅里叶变换 - 百科" in text_preview

    assert sp.format_web_evidence([]) == ""
    assert sp.format_web_evidence(None) == ""
    assert sp.format_web_evidence("not a list") == ""


def test_search_auth_0600_masked_and_never_touches_auth_json(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True)
    monkeypatch.setattr(config_mod, "DATA_DIR", data_dir)

    auth_json = data_dir / "auth.json"
    sentinel = '{"modelKeys": {"m1": "model-key-untouched-123"}, "groupKeys": {}}'
    auth_json.write_text(sentinel, encoding="utf-8")

    secret = "sk-search-super-secret-987654321"
    saved = sp.save_search_auth({"provider": "tavily", "apiKey": secret})
    assert saved["provider"] == "tavily"
    assert saved["apiKey"] == secret

    path = data_dir / "search_auth.json"
    assert path.exists()
    assert sp.search_auth_path() == path
    # 0600 权限（新建及覆盖旧宽松权限文件都要收紧）
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    path.chmod(0o644)
    sp.save_search_auth({"provider": "tavily", "api_key": secret})
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    # 脱敏读取不泄露明文（无论落盘读还是直接传 dict）
    pub = sp.public_search_auth()
    pub_inline = sp.public_search_auth({"provider": "tavily", "apiKey": secret})
    for view in (pub, pub_inline):
        assert view["hasKey"] is True
        assert view["provider"] == "tavily"
        assert view["keyHint"] == "****4321"
        assert "apiKey" not in view and "api_key" not in view
        assert secret not in json.dumps(view, ensure_ascii=False)
        assert secret not in repr(view)

    short_pub = sp.public_search_auth({"provider": "tavily", "apiKey": "short1"})
    assert short_pub["keyHint"] == "已配置"
    assert "short1" not in json.dumps(short_pub)

    # auth.json 一个字节都没被动；save_search_auth 也不新建 auth.json
    assert auth_json.read_text(encoding="utf-8") == sentinel
    auth_json.unlink()
    sp.save_search_auth({"provider": "off", "apiKey": secret})
    assert not auth_json.exists()


def test_corrupt_or_missing_search_auth_falls_back_off(zero_network, tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True)
    monkeypatch.setattr(config_mod, "DATA_DIR", data_dir)
    path = data_dir / "search_auth.json"

    # 不存在
    assert sp.load_search_config()["provider"] == "off"
    assert sp.public_search_auth() == {"provider": "off", "hasKey": False, "keyHint": ""}
    assert sp.resolve_search_provider().search("anything") == []

    # 坏 JSON / 非 UTF-8 / 非 dict JSON 均回退默认 off，且不抛异常
    for bad in ('{"provider": "tavily", "apiKey": "sk-broken-9999",', b"\xff\xfe\x80", '["tavily"]', '123'):
        raw = bad.encode("utf-8") if isinstance(bad, str) else bad
        path.write_bytes(raw)
        cfg = sp.load_search_config()
        assert cfg == {"provider": "off"}
        provider = sp.resolve_search_provider()  # 从文件读取
        assert isinstance(provider, sp.DisabledSearchProvider)
        assert provider.search("anything") == []
        assert sp.public_search_auth()["hasKey"] is False
