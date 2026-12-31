"""模型 API 密钥后端代管与统一解析器（2026-12-27；2026-12-31 步骤 06 改本机共享）。

分层位置：domain 层（仅依赖 accounts / config / json_io / llm_common 与标准库，不导入
任何 *_routes 或 harness），供 models_routes、knowledge_routes 与 harness 共同调用。

职责：
1. 密钥脱敏提示（format_key_hint）与掩码哨兵判定（is_masked_key_value）；
2. 读取本机共享的 `<data-dir>/auth.json` 与 `<data-dir>/models.json`（strict=True，
   损坏抛 StorageCorruptionError，绝不静默吞成无密钥）；所有账号共用同一本机钥库；
3. 四级密钥解析（resolve_request_api_key）：
   ① 请求显式携带新 key（含掩码硬拒绝 400）
   ② 按 model_config_id（先经 `modelIdAliases` 别名映射到 canonical 条目）查共享
      auth.json（条目钥 → 组钥）+ 严格 base_url 约束
   ③ 按 provider 查共享组钥 + 可信 origin 集合校验
   ④ .env 环境变量兜底（委托 llm_common.resolve_api_key）
"""

import logging
import os
import re
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Set, Tuple
from urllib.parse import urlparse

from . import accounts, config, json_io, llm_common

logger = logging.getLogger(__name__)

MASK_SENTINEL_RE = re.compile(r"\*{4,}")
MASK_ERROR_DETAIL = "密钥字段不能传掩码占位，请传完整新密钥或留空"
ORIGIN_CHANGED_DETAIL = "更换服务域名后请先输入该服务的密钥"


class ModelAuthError(ValueError):
    """密钥校验或域名安全约束拒绝（带 HTTP 状态码，由路由/harness 映射为 400）。"""

    def __init__(self, detail: str, status_code: int = 400):
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


def is_masked_key_value(value: Any) -> bool:
    """判定字符串是否为掩码占位（连续 4 个及以上 * 或短密钥占位 '已配置'）。"""
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text:
        return False
    return bool(MASK_SENTINEL_RE.search(text)) or text == "已配置"


def format_key_hint(key: Any) -> str:
    """生成前端展示用脱敏尾号：空→''；<8 字符→'已配置'；≥8 字符→'****'+末4位。"""
    text = str(key or "").strip()
    if not text:
        return ""
    if len(text) < 8:
        return "已配置"
    return "****" + text[-4:]


def build_group_key_status(group_keys: Dict[str, str]) -> Dict[str, Dict[str, Any]]:
    """把 auth.json 的 groupKeys 转为前端安全的脱敏状态映射。"""
    out: Dict[str, Dict[str, Any]] = {}
    if not isinstance(group_keys, dict):
        return out
    for provider, raw_key in group_keys.items():
        key = str(raw_key or "").strip()
        if key:
            out[str(provider)] = {
                "hasKey": True,
                "keyHint": format_key_hint(key),
            }
    return out


def compute_model_key_status(
    entry: Dict[str, Any],
    model_keys: Dict[str, str],
    group_keys: Dict[str, str],
    inline_key: str = "",
) -> Dict[str, Any]:
    """计算单条模型配置的生效密钥状态（hasKey / keySource / keyHint）。"""
    mid = str(entry.get("id") or "")
    provider = str(entry.get("provider") or "")
    entry_key = str((model_keys.get(mid) if mid else "") or inline_key or "").strip()
    if entry_key:
        return {
            "hasKey": True,
            "keySource": "model",
            "keyHint": format_key_hint(entry_key),
        }
    group_key = str(group_keys.get(provider) or "").strip() if provider else ""
    if group_key:
        return {
            "hasKey": True,
            "keySource": "group",
            "keyHint": format_key_hint(group_key),
        }
    return {
        "hasKey": False,
        "keySource": None,
        "keyHint": "",
    }


def models_config_path(account: str = ""):
    """共享模型配置路径（本机共享层，跟电脑走，切学习档案不变）。"""
    return Path(config.DATA_DIR) / "models.json"


def models_auth_path(account: str = ""):
    """共享密钥文件路径（本机共享层；account 参数保留仅为兼容旧调用签名）。"""
    return Path(config.DATA_DIR) / "auth.json"


_DRIVE_FIXED = 3  # Windows kernel32 GetDriveTypeW: DRIVE_FIXED


def _windows_drive_type(path: Any) -> int:
    """查询 Windows 驱动器类型（DRIVE_FIXED=3, DRIVE_REMOVABLE=2）；失败返回 0（未知）。"""
    path_str = str(path)
    drive = os.path.splitdrive(path_str)[0]
    root = (drive + "\\") if drive else path_str
    try:
        import ctypes
        return int(ctypes.windll.kernel32.GetDriveTypeW(root))  # type: ignore[attr-defined]
    except Exception:
        return 0


def tighten_authfile_permissions(path: Any) -> Dict[str, Any]:
    """D-L6-10 尽力收紧 auth.json 文件权限（绝不阻断启动或保存）。

    - Windows 固定盘：调用 icacls 禁用继承并仅授予当前用户读写；
      可移动盘/网络盘或不支持 ACL 的文件系统（FAT32/exFAT 等）仅告警不抛错。
    - 非 Windows：调用 os.chmod(path, 0o600)，失败仅告警不抛错。
    """
    target = str(path)
    if os.name == "nt":
        drive_type = _windows_drive_type(target)
        if drive_type != _DRIVE_FIXED:
            logger.warning(
                "auth.json 位于非固定盘（drive_type=%s），跳过 icacls 权限收紧：%s",
                drive_type, target,
            )
            return {"platform": "windows", "action": "warn_only", "reason": "non_fixed_drive", "ok": False}
        user = os.environ.get("USERNAME") or ""
        if not user:
            logger.warning("无法确定当前 Windows 用户名，跳过 icacls 权限收紧：%s", target)
            return {"platform": "windows", "action": "warn_only", "reason": "missing_user", "ok": False}
        domain = os.environ.get("USERDOMAIN") or ""
        principal = f"{domain}\\{user}" if domain else user
        # (R,W,D)：保留读写并允许当前用户删除/替换该文件——否则后续原子保存
        # （临时文件 os.replace 覆盖 auth.json）会被自身收紧的 ACL 拒绝访问。
        cmd = ["icacls", target, "/inheritance:r", "/grant:r", f"{principal}:(R,W,D)"]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=10, check=False)
        except (OSError, subprocess.SubprocessError) as exc:
            logger.warning("icacls 执行失败（可能文件系统不支持 ACL），已忽略：%s (%s)", target, exc)
            return {"platform": "windows", "action": "warn_only", "reason": "icacls_error", "ok": False}
        if proc.returncode != 0:
            logger.warning(
                "icacls 返回非零退出码 %s（可能文件系统不支持 ACL），已忽略：%s %s",
                proc.returncode, target, (proc.stderr or proc.stdout or "").strip(),
            )
            return {"platform": "windows", "action": "warn_only", "reason": "icacls_failed", "ok": False}
        return {"platform": "windows", "action": "icacls", "ok": True}

    try:
        os.chmod(target, 0o600)
        return {"platform": "posix", "action": "chmod", "ok": True}
    except OSError as exc:
        logger.warning("chmod 0600 失败，已忽略：%s (%s)", target, exc)
        return {"platform": "posix", "action": "warn_only", "reason": "chmod_error", "ok": False}


def read_models_auth(account: str = "") -> Dict[str, Dict[str, str]]:
    """严格读取本机共享 auth.json。缺失返回空壳；损坏抛 StorageCorruptionError。"""
    data = json_io.read_json_file(models_auth_path(account), None, strict=True)
    if not isinstance(data, dict):
        return {"modelKeys": {}, "groupKeys": {}}
    model_keys, group_keys = data.get("modelKeys"), data.get("groupKeys")
    return {
        "modelKeys": {str(k): str(v)[:4096] for k, v in model_keys.items()}
        if isinstance(model_keys, dict) else {},
        "groupKeys": {str(k)[:128]: str(v)[:4096] for k, v in group_keys.items()}
        if isinstance(group_keys, dict) else {},
    }


def _read_shared_models_raw() -> Dict[str, Any]:
    data = json_io.read_json_file(models_config_path(), None, strict=True)
    return data if isinstance(data, dict) else {}


def read_models_entries(account: str = "") -> List[Dict[str, Any]]:
    """严格读取本机共享 models.json 中 userModels 列表。缺失返回 []；损坏抛错。"""
    data = _read_shared_models_raw()
    raw = data.get("userModels")
    if not isinstance(raw, list):
        return []
    return [m for m in raw if isinstance(m, dict)]


def read_model_id_aliases() -> Dict[str, str]:
    """读取持久化的 `modelIdAliases`（旧条目 ID → 保留条目 ID）。"""
    data = _read_shared_models_raw()
    aliases = data.get("modelIdAliases")
    if not isinstance(aliases, dict):
        return {}
    return {str(k): str(v) for k, v in aliases.items() if str(k) and str(v)}


def _url_origin(url: str) -> str:
    """提取规范化 origin（scheme://host[:port]），非法 URL 返回空串。"""
    text = str(url or "").strip()
    if not text:
        return ""
    try:
        parsed = urlparse(text)
    except Exception:
        return ""
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        return ""
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parsed.port
    except ValueError:
        return ""
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    return f"{scheme}://{host}:{port}" if port is not None else f"{scheme}://{host}"


def _provider_default_base_url(provider: str) -> str:
    base = llm_common.PROVIDER_BASE_URLS.get(provider, "")
    if base:
        return base
    if provider == "opencode-go":
        return "https://opencode.ai/zen/go/v1"
    return ""


def _trusted_provider_origins(provider: str, entries: List[Dict[str, Any]]) -> Set[str]:
    origins: Set[str] = set()
    default_url = _provider_default_base_url(provider)
    default_origin = _url_origin(default_url)
    if default_origin:
        origins.add(default_origin)
    for item in entries:
        if str(item.get("provider") or "").strip() != provider:
            continue
        item_url = str(item.get("baseUrl") or item.get("base_url") or "").strip()
        origin = _url_origin(item_url)
        if origin:
            origins.add(origin)
    return origins


def resolve_request_api_key(
    account: str,
    *,
    provider: str,
    req_api_key: str = "",
    base_url: str = "",
    model_config_id: str = "",
    model_name: str = "",
    wide_go: bool = False,
    deepseek_last_resort: bool = False,
    allow_same_origin_override: bool = False,
) -> Tuple[str, str, bool, bool]:
    """统一四级密钥解析。

    返回 `(api_key, effective_base_url, env_key_used, used_saved_key)`。
    """
    acct = str(account or accounts.DEFAULT_ACCOUNT).strip() or accounts.DEFAULT_ACCOUNT
    prov = str(provider or "").strip()
    req_key = str(req_api_key or "").strip()
    req_base = str(base_url or "").strip()
    cfg_id = str(model_config_id or "").strip()

    # 1. 请求显式携带新 key（先拦截掩码哨兵）
    if req_key:
        if is_masked_key_value(req_key):
            raise ModelAuthError(MASK_ERROR_DETAIL, status_code=400)
        return req_key, req_base, False, False

    # 2 & 3. 从本机共享 auth.json / models.json 补已存密钥（所有账号共用同一本机钥库，
    # 严禁吞损坏异常）。account 首参保留兼容签名，不再用于路径分域。
    if cfg_id or prov:
        auth = read_models_auth(acct)
        raw_config = _read_shared_models_raw()
        entries = [m for m in (raw_config.get("userModels") or []) if isinstance(m, dict)] \
            if isinstance(raw_config.get("userModels"), list) else []
        raw_aliases = raw_config.get("modelIdAliases")
        aliases = {str(k): str(v) for k, v in raw_aliases.items()
                   if str(k) and str(v)} if isinstance(raw_aliases, dict) else {}

        # 2. 按 model_config_id 命中共享条目（及 auth.json 中保留的专属钥）。
        # 别名先映射到 canonical 保留 ID，再按保留条目的 baseUrl 做锁域检查。
        if cfg_id:
            original_id = cfg_id
            mapped_id = aliases.get(cfg_id)
            if mapped_id:
                cfg_id = mapped_id
            matched = next((m for m in entries if str(m.get("id") or "") == cfg_id), None)
            own_key = str(auth["modelKeys"].get(cfg_id) or "").strip()
            if not own_key and original_id != cfg_id:
                own_key = str(auth["modelKeys"].get(original_id) or "").strip()
            if matched is not None:
                saved_provider = str(matched.get("provider") or prov).strip()
                saved_base = str(matched.get("baseUrl") or matched.get("base_url") or "").strip()
                saved_base_effective = saved_base or _provider_default_base_url(saved_provider)
                saved_key = (
                    own_key
                    or str(matched.get("apiKey") or "").strip()
                    or (str(auth["groupKeys"].get(saved_provider) or "").strip() if saved_provider else "")
                )
                if saved_key:
                    if not req_base or req_base == saved_base or req_base == saved_base_effective:
                        return saved_key, (saved_base_effective or req_base), False, True
                    if allow_same_origin_override:
                        req_origin = _url_origin(req_base)
                        saved_origin = _url_origin(saved_base_effective)
                        if req_origin and saved_origin and req_origin == saved_origin:
                            return saved_key, req_base, False, True
                        raise ModelAuthError(ORIGIN_CHANGED_DETAIL, status_code=400)
                    # 业务调用：强制收敛到服务端已保存的 baseUrl，防密钥外发到篡改地址
                    if saved_base_effective:
                        return saved_key, saved_base_effective, False, True
                    # 既无保存地址也无官方默认地址，不可把已存密钥发给陌生 req_base
            elif own_key and prov:
                # models.json 暂时缺失该条目（例如旧标签页覆盖导致延迟），但 auth.json
                # 仍保留了该 id 的专属钥：仅允许发往该供应商的可信 origin 集合，防密钥外发，
                # 同时避免错拿组密钥代替专属钥。
                target_url = req_base or _provider_default_base_url(prov)
                target_origin = _url_origin(target_url)
                trusted = _trusted_provider_origins(prov, entries)
                if target_origin and target_origin in trusted:
                    return own_key, target_url, False, True
                if allow_same_origin_override and req_base:
                    raise ModelAuthError(ORIGIN_CHANGED_DETAIL, status_code=400)

        # 3. 按供应商组补已存组密钥（仅允许发往该供应商的可信 origin 集合）
        if prov:
            group_key = str(auth["groupKeys"].get(prov) or "").strip()
            if group_key:
                target_url = req_base or _provider_default_base_url(prov)
                target_origin = _url_origin(target_url)
                trusted = _trusted_provider_origins(prov, entries)
                if target_origin and target_origin in trusted:
                    return group_key, target_url, False, True

    # 4. .env 环境变量兜底（原逻辑不变）
    env_key, env_key_used = llm_common.resolve_api_key(
        prov,
        "",
        req_base,
        wide_go=wide_go,
        deepseek_last_resort=deepseek_last_resort,
    )
    return env_key, req_base, env_key_used, False
