"""联网检索默认关闭接口壳（#615 / L6-10 / BL-COST-1）。

封版边界（docs/架构评审结论总账.md 13.1-4 / §16.2 D-L6-4 与 BL-COST-1）：
- BL-COST-1：暂不签约、不充值、不实扣。本模块只是默认关闭的接口壳＋预算上限＋
  mock provider，**绝不发起任何真实外部 HTTP 搜索**（不 import httpx / urllib /
  socket / http_client，也无任何网络调用路径）。
- 统一 `SearchProvider.search(query, *, limit=5)` 接口，配置层区分两类未来供应商形状：
  独立搜索 API（预留 Tavily 类外部源，`provider="tavily"`）与白名单模型原生联网
  （`provider="model_native"`，且模型须在白名单内）。两者本轮解析出的壳 `search`
  同样返回 `[]`、零外呼。
- 默认档 `provider="off"`：零配置、文件缺失、JSON 损坏或读盘失败一律回退 off，
  `resolve_search_provider` 返回禁用空壳（`search` 返回空列表）。
- 一次任务固定一条计费通道（`SearchSession.channel` 锁定，不自动跨通道切换）；
  受控预检索每任务最多 `MAX_SEARCH_CALLS_PER_TASK` 次、结果最多
  `MAX_SEARCH_RESULTS` 条、查询只接受用户问题短文本（截断到
  `MAX_SEARCH_QUERY_CHARS` 字），绝不把画像或整张卡片拼进查询。
- 模式三（`mode=3`）拒收联网检索：`SearchSession.search` 抛 `SearchDisabledError`。
- 纯打包台只消费内部 `web_evidence`：`format_web_evidence` 是纯函数，给定相同
  `web_evidence` 输出逐字一致（preview / send 不受影响），预览本身不触发任何搜索。
- 搜索 Key 独立存 `<data-dir>/search_auth.json`（0600 写入、`public_search_auth`
  脱敏读取），绝不读写 `auth.json`；路径运行期动态读 `config.DATA_DIR`。
  `backup.py` 导出按固定段白名单收集（不扫根目录 `*.json`），天然不收本文件。
"""

import json
import logging
import os
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from . import config

logger = logging.getLogger(__name__)

# ====== 首批保守默认可调策略常量（BL-COST-1 / D-L6-2 口径）======
PROVIDER_OFF = "off"
PROVIDER_TAVILY = "tavily"
PROVIDER_MODEL_NATIVE = "model_native"
PROVIDER_MOCK = "mock"

EXTERNAL_API_PROVIDERS = frozenset({PROVIDER_TAVILY})
NATIVE_PROVIDER_ALIASES = frozenset({"native", PROVIDER_MODEL_NATIVE})
# 原生联网白名单首批保守取空集：未显式配置白名单模型时一律回退 off，防误开计费通道。
DEFAULT_NATIVE_MODEL_WHITELIST: frozenset = frozenset()

MAX_SEARCH_CALLS_PER_TASK = 1
MAX_SEARCH_RESULTS = 5
MAX_SEARCH_QUERY_CHARS = 300
DEFAULT_SEARCH_LIMIT = MAX_SEARCH_RESULTS
FORBIDDEN_SEARCH_MODE = 3

SEARCH_AUTH_FILENAME = "search_auth.json"
SEARCH_AUTH_MODE = 0o600


class SearchDisabledError(ValueError):
    """联网检索被策略禁用（如模式三拒收）时抛出的领域异常（兼 ValueError）。"""


def _normalize_provider_name(value: Any) -> str:
    name = str(value or PROVIDER_OFF).strip().lower()
    if name in NATIVE_PROVIDER_ALIASES:
        return PROVIDER_MODEL_NATIVE
    return name or PROVIDER_OFF


def _normalize_limit(limit: Any) -> int:
    if isinstance(limit, bool) or not isinstance(limit, int):
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = DEFAULT_SEARCH_LIMIT
    return max(1, min(int(limit), MAX_SEARCH_RESULTS))


def normalize_search_query(query: Any) -> str:
    """只取短文本查询并压平空白、按字符上限截断（不带画像/整卡）。"""
    if query is None:
        return ""
    text = " ".join(str(query).split())
    return text[:MAX_SEARCH_QUERY_CHARS]


def _key_hint(key: str) -> str:
    """与 model_auth.format_key_hint 同口径的展示尾号（绝不回明文）。"""
    text = str(key or "").strip()
    if not text:
        return ""
    if len(text) < 8:
        return "已配置"
    return "****" + text[-4:]


# ====== 统一 Provider 接口与各类型壳 ======
class SearchProvider:
    """统一联网检索接口基类：子类实现 `search(query, *, limit=5)`。

    `channel` 为计费通道标识，任务期内由 `SearchSession` 锁定，不自动切换。
    """

    provider_type = PROVIDER_OFF
    channel = PROVIDER_OFF

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        raise NotImplementedError


class DisabledSearchProvider(SearchProvider):
    """默认关闭 / 未识别 provider / 非白名单模型的禁用空壳：恒返回空、零外呼。"""

    provider_type = PROVIDER_OFF

    def __init__(self, *, reason: str = "off"):
        self.channel = PROVIDER_OFF
        self.reason = reason

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        return []


class ExternalApiSearchProviderShell(SearchProvider):
    """独立搜索 API（如 Tavily）配置壳：仅保留通道/模型区分，本轮零 HTTP 恒回空。"""

    provider_type = "external_api"

    def __init__(self, name: str, *, base_url: str = "", has_key: bool = False):
        self.name = name
        self.channel = f"api:{name}"
        self.base_url = str(base_url or "")
        self.has_key = bool(has_key)

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        # BL-COST-1：真实外部 HTTP 未接入、未获批，接口壳绝不外呼。
        return []


class NativeModelSearchProviderShell(SearchProvider):
    """白名单模型原生联网配置壳：锁定 `model_native:<model>` 计费通道，本轮零外呼。"""

    provider_type = PROVIDER_MODEL_NATIVE

    def __init__(self, model: str, *, has_key: bool = False):
        self.model = str(model)
        self.channel = f"model_native:{self.model}"
        self.has_key = bool(has_key)

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        # BL-COST-1：模型原生联网本轮不启用，不借模型请求偷跑搜索。
        return []


class MockSearchProvider(SearchProvider):
    """测试/本地演示用固定结果 provider：返回可注入结果，不触网，并记录调用次数。"""

    provider_type = PROVIDER_MOCK

    def __init__(self, results: Optional[Iterable[Dict[str, Any]]] = None, *, channel: str = PROVIDER_MOCK):
        self._results = [dict(item) for item in (results or []) if isinstance(item, dict)]
        self.channel = str(channel or PROVIDER_MOCK)
        self.calls: List[Dict[str, Any]] = []

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        q = normalize_search_query(query)
        eff_limit = _normalize_limit(limit)
        self.calls.append({"query": q, "limit": eff_limit, "channel": self.channel})
        return [dict(item) for item in self._results[:eff_limit]]


def resolve_search_provider(
    config: Optional[Dict[str, Any]] = None,
    *,
    native_whitelist: Optional[Iterable[str]] = None,
) -> SearchProvider:
    """按配置解析 SearchProvider：默认 off；未知 provider 或非白名单原生模型回退禁用壳。

    `config` 为 None 时从 `<data-dir>/search_auth.json` 安全读取（坏文件回退 off）。
    所有分支本轮均零网络外呼。
    """
    cfg = load_search_config() if config is None else (config if isinstance(config, dict) else {})
    name = _normalize_provider_name(cfg.get("provider"))
    api_key = str(cfg.get("apiKey") or cfg.get("api_key") or "").strip()

    if name in (PROVIDER_OFF, ""):
        return DisabledSearchProvider(reason="off")
    if name in EXTERNAL_API_PROVIDERS:
        return ExternalApiSearchProviderShell(
            name, base_url=str(cfg.get("baseUrl") or ""), has_key=bool(api_key)
        )
    if name == PROVIDER_MODEL_NATIVE:
        model = str(cfg.get("model") or "").strip()
        if native_whitelist is not None:
            allowed = {str(m).strip() for m in native_whitelist}
        elif isinstance(cfg.get("nativeModelWhitelist"), (list, tuple, set, frozenset)):
            allowed = {str(m).strip() for m in cfg["nativeModelWhitelist"]}
        else:
            allowed = set(DEFAULT_NATIVE_MODEL_WHITELIST)
        if model and model in allowed:
            return NativeModelSearchProviderShell(model, has_key=bool(api_key))
        return DisabledSearchProvider(reason="native_model_not_whitelisted")
    if name == PROVIDER_MOCK:
        raw_results = cfg.get("mockResults")
        return MockSearchProvider(raw_results if isinstance(raw_results, list) else [])
    return DisabledSearchProvider(reason=f"unknown_provider:{name}")


# ====== 单次任务会话：通道锁定 + 受控预检索预算 ======
class SearchSession:
    """单次任务检索会话：锁定一条计费通道，限制 ≤1 次预检索与 ≤5 条结果。

    - 模式三（`mode=3`）调用 `search` 抛 `SearchDisabledError`；
    - 超出每任务调用上限不再调用底层 provider，返回 `[]` 并记 `rejected_reason`；
    - 重复调用（含空结果/异常路径）绝不改变 `channel` 或切换底层 provider。
    """

    def __init__(
        self,
        provider: SearchProvider,
        *,
        mode: Optional[int] = None,
        max_calls: int = MAX_SEARCH_CALLS_PER_TASK,
        max_results: int = MAX_SEARCH_RESULTS,
    ):
        self.provider = provider
        self.channel = provider.channel
        self.mode = mode
        self.max_calls = max(0, min(int(max_calls), MAX_SEARCH_CALLS_PER_TASK))
        self.max_results = max(1, min(int(max_results), MAX_SEARCH_RESULTS))
        self.calls_made = 0
        self.rejected_reason = ""

    @classmethod
    def from_config(cls, config: Optional[Dict[str, Any]] = None, *, mode: Optional[int] = None) -> "SearchSession":
        return cls(resolve_search_provider(config), mode=mode)

    def search(self, query: str, *, limit: int = DEFAULT_SEARCH_LIMIT) -> List[Dict[str, Any]]:
        if self.mode == FORBIDDEN_SEARCH_MODE:
            self.rejected_reason = "mode_3_forbidden"
            raise SearchDisabledError("模式三（mode=3）禁用联网检索（BL-COST-1 / D-L6-4）")

        if self.calls_made >= self.max_calls:
            self.rejected_reason = "max_calls_reached"
            return []

        q = normalize_search_query(query)
        if not q:
            self.rejected_reason = "empty_query"
            return []

        eff_limit = min(_normalize_limit(limit), self.max_results)
        locked_channel = self.channel
        self.calls_made += 1
        raw = self.provider.search(q, limit=eff_limit)
        # 通道锁定语义：不因结果为空或底层返回内容而改道。
        self.channel = locked_channel
        items = raw if isinstance(raw, list) else []
        return [dict(item) for item in items[:eff_limit] if isinstance(item, dict)]


# ====== web_evidence 纯格式化（打包台唯一消费入口）======
def format_web_evidence(evidence_items: Any) -> str:
    """把 `web_evidence` 列表渲染为带来源 URL 标签的参考文本块（纯函数、零副作用）。

    空列表 / None / 非列表返回空串；相同输入输出逐字一致，preview 与 send 共用同一
    结果时 messages 不受预览或实发动作影响，也不触发任何搜索。
    """
    if not isinstance(evidence_items, (list, tuple)) or not evidence_items:
        return ""
    blocks: List[str] = []
    for item in evidence_items:
        if not isinstance(item, dict):
            continue
        title = " ".join(str(item.get("title") or "未命名来源").split())
        url = str(item.get("url") or "").strip()
        snippet = " ".join(str(item.get("snippet") or item.get("content") or "").split())
        if not (title or url or snippet):
            continue
        idx = len(blocks) + 1
        header = f"[{idx}] {title}" + (f"（来源 URL：{url}）" if url else "")
        blocks.append(header + (f"\n摘要：{snippet}" if snippet else ""))
    if not blocks:
        return ""
    return "联网检索参考（web_evidence）：\n" + "\n\n".join(blocks)


# ====== search_auth.json 独立读写（0600 + 脱敏 + 安全回退 off）======
def search_auth_path() -> Path:
    """运行期动态读 `config.DATA_DIR`，方便测试 monkeypatch，不触碰 auth.json。"""
    return Path(config.DATA_DIR) / SEARCH_AUTH_FILENAME


def _read_search_auth_raw() -> Dict[str, Any]:
    """安全读 search_auth.json：缺失/损坏/非对象/IO 错误一律回 `{}`，不产生副作用。"""
    path = search_auth_path()
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def load_search_config() -> Dict[str, Any]:
    """读取联网检索配置；文件不存在/损坏/读取失败安全回退默认 `off` 配置。"""
    data = _read_search_auth_raw()
    provider = _normalize_provider_name(data.get("provider"))
    cfg: Dict[str, Any] = {"provider": provider}
    api_key = str(data.get("apiKey") or data.get("api_key") or "").strip()
    if api_key:
        cfg["apiKey"] = api_key
    if data.get("model"):
        cfg["model"] = str(data["model"])
    if data.get("baseUrl"):
        cfg["baseUrl"] = str(data["baseUrl"])
    if isinstance(data.get("nativeModelWhitelist"), list):
        cfg["nativeModelWhitelist"] = [str(m) for m in data["nativeModelWhitelist"]]
    return cfg


def save_search_auth(data: Dict[str, Any]) -> Dict[str, Any]:
    """原子写入 `<data-dir>/search_auth.json` 并强制 0600 权限，绝不碰 `auth.json`。

    未传 `provider` 时沿用原配置（缺省 `off`）；接受 `api_key` 别名并归一为 `apiKey`。
    返回写入的内部配置字典（对外接口请用 `public_search_auth`）。
    """
    if not isinstance(data, dict):
        raise ValueError("search_auth 必须是 dict")
    merged = _read_search_auth_raw()
    merged.update(data)
    api_key = str(merged.get("apiKey") or merged.get("api_key") or "").strip()
    normalized: Dict[str, Any] = {
        "provider": _normalize_provider_name(merged.get("provider")),
    }
    if api_key:
        normalized["apiKey"] = api_key
    for key in ("model", "baseUrl"):
        if merged.get(key):
            normalized[key] = str(merged[key])
    if isinstance(merged.get("nativeModelWhitelist"), list):
        normalized["nativeModelWhitelist"] = [str(m) for m in merged["nativeModelWhitelist"]]

    path = search_auth_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    payload = (json.dumps(normalized, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, SEARCH_AUTH_MODE)
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(str(tmp), SEARCH_AUTH_MODE)
        except OSError:
            pass
        os.replace(str(tmp), str(path))
        try:
            os.chmod(str(path), SEARCH_AUTH_MODE)
        except OSError:
            pass
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return dict(normalized)


def public_search_auth(data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """脱敏视图：只回 `provider` / `hasKey` / `keyHint` / `model`，绝不泄露明文 Key。"""
    src = _read_search_auth_raw() if data is None else (data if isinstance(data, dict) else {})
    api_key = str(src.get("apiKey") or src.get("api_key") or "").strip()
    out: Dict[str, Any] = {
        "provider": _normalize_provider_name(src.get("provider")),
        "hasKey": bool(api_key),
        "keyHint": _key_hint(api_key),
    }
    if src.get("model"):
        out["model"] = str(src["model"])
    return out
