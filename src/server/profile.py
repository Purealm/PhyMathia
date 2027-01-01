"""用户画像（记忆）存储：按学习档案（账号）隔离，JSON 文件持久化（T184 / C-4a）。

隐私与归属设计（2026-12-31 步骤 08-C 起）：
- 画像主存储按账号隔离，路径 data/users/<account>/profile.json（经 accounts.resolve_paths(account)
  动态解析，显式与隐式画像同处）；device_id 只作可选客户端元数据（可用于登记设备绑定快照），永不作文件键。
- enabled=False 时：不注入、不写入（apply_profile_ops / add_fact_candidates 直接忽略），已存数据保留
- 开关与清除由前端驱动，本模块只负责存取与规则
- 旧版 data/profiles/<device>.json 由一次性确定性迁移 migrate_legacy_profiles 按账号绑定关系合并迁入，
  迁移前留原字节回滚快照，迁移后旧文件移入非 trash 的 data/migration_legacy/profiles/ 留存目录；
  无绑定孤儿文件不归任何账号、留在原处不动，重跑幂等。

采集（v2 合并式，2026-09-17）：
- 提取模型看到既有画像摘要，输出 profile_ops：new / confirm / update / remove
- new 中 stage/goal 属用户一句即可确信的高精度事实，直接入 facts；其余进 pending
- pending 被再次 confirm（或规范化文本撞上重复）达 2 次固化进 facts——
  旧版靠「同一句原文出现两次」，但 fact 是模型自由文本，逐字节相等几乎不可能，实测三份真机画像 0 固化
- update 原地更替并留 history（矛盾以新为准）；remove 删除并落 archive（面板可查看/恢复）

生命周期：
- 注入时记录 lastUsedAt；超过 IDLE_DAYS 未被注入的事实转入 idle（休眠），不再注入
- 面板可一键恢复（status 回 active，lastUsedAt 刷新）
"""

import copy
import hashlib
import logging
import math
import re
import shutil
import threading
import time
import uuid
from pathlib import Path

from . import accounts
from . import config as _config
from . import profile_implicit as _implicit
from .accounts import DEFAULT_ACCOUNT
from .config import DATA_DIR
from .storage import _invalidate_json_cache, _mutate_json, _read_json, _write_json

logger = logging.getLogger(__name__)

# 仅作旧版 data/profiles/ 遗留迁移/清理的兼容常量；不在 import 期建目录，读写路径一律现算。
PROFILES_DIR = DATA_DIR / "profiles"
_INITIAL_PROFILES_DIR = PROFILES_DIR

# 迁移器状态（进程内防重入锁 + 按 DATA_DIR 去重的一次性自动迁移标记）
_MIGRATION_LOCK = threading.RLock()
_MIGRATED_DATA_DIRS: set = set()

# v3（2026-10-06）：新增 implicit 隐式画像层（数学模型 v1，见 profile_implicit.py
# 与 docs/用户画像数学模型-2026-10-06.md）；旧 v2 文件缺 implicit 键，归一化时补默认值
PROFILE_VERSION = 3
MAX_FACTS = 50
MAX_PENDING = 30
MAX_ARCHIVE = 10
MAX_FACT_HISTORY = 3
IDLE_DAYS = 30
IDLE_SECONDS = IDLE_DAYS * 86400

# 注入预算：旧版 1200 字把事实掐到前几条；契约化段落后放宽，仍防挤占正文
INJECTION_MAX_CHARS = 1600
MAX_INJECT_FACTS = 12

DEFAULT_EXPLICIT = {
    "stage": "",      # 学段/年级
    "goal": "",       # 学习目标
    "interests": "",  # 兴趣方向
    "weakAreas": "",  # 薄弱章节
    "style": {"detail": "标准", "jargon": "标准", "visuals": "否"},
}

# 回答偏好三轴允许值
STYLE_VALUES = {
    "detail": ("简洁", "标准", "详细"),
    "jargon": ("通俗", "标准", "专业"),
    "visuals": ("否", "公式", "公式+可视化"),
}

FACT_CATEGORIES = ("stage", "goal", "interest", "weakness", "style", "other")
# 用户明确陈述一次即可确信的类别（「我是高二学生」不存在误读，要求说两遍是过度谨慎）
DIRECT_SOLID_CATEGORIES = ("stage", "goal")
PROFILE_OPS = ("new", "confirm", "update", "remove")
# 用户管理动作（manage_profile_fact）：按 ID 的原子操作，替代面板整份 PUT 回写
MANAGE_ACTIONS = (
    "delete_fact", "restore_fact", "confirm_pending",
    "delete_pending", "restore_archive", "delete_archive",
)


def _default_profile() -> dict:
    return {
        "version": PROFILE_VERSION,
        "enabled": True,
        "explicit": copy.deepcopy(DEFAULT_EXPLICIT),
        "facts": [],
        "pending": [],
        "archive": [],
        "implicit": _implicit.default_implicit(),
        "createdAt": time.time(),
        "updatedAt": time.time(),
    }


def _legacy_profiles_dir() -> Path:
    """旧版画像目录（仅迁移/遗留清理读取）：动态读 config.DATA_DIR，测试 patch 生效；
    若测试显式 monkeypatch 了模块级 PROFILES_DIR 则优先用其注入值。"""
    return Path(_config.DATA_DIR) / "profiles"


def _profile_path(account: str) -> Path:
    """账号画像主文件路径（纯计算）：data/users/<account>/profile.json。"""
    return accounts.resolve_paths(accounts.validate_account_id(account)).root / "profile.json"


def _legacy_device_profile_path(device_id) -> Path:
    """旧版按 device_id 折叠的文件路径（仅供一次性迁移与遗留清理定位旧文件）。"""
    safe = re.sub(r"[^A-Za-z0-9._-]", "", str(device_id or ""))
    if not safe:
        safe = "default"
    elif len(safe) > 64:
        digest = hashlib.sha1(str(device_id).encode("utf-8")).hexdigest()[:12]
        safe = safe[:48] + "-" + digest
    return _legacy_profiles_dir() / f"{safe}.json"


def device_key(device_id) -> str:
    """旧版 device_id → 文件名 stem 折叠规则（仅迁移/旧备份归属匹配用，不作新存储键）。"""
    return _legacy_device_profile_path(device_id).stem


_DEVICE_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def note_device_binding(device_id, account: str = "default") -> None:
    """登记账号↔设备归属元数据（存注册表 entry.devices）。

    T184 起画像读写一律走账号目录，device_id 不再决定画像文件位置；本绑定表仍保留：
    一供一次性迁移按 accounts.account_devices(account) 找本账号绑定过的旧设备文件，
    二供旧版备份 `profiles` dict（按设备 stem 键）在恢复时判定归属与设备提示圈定。
    异常静默：归属登记是附属元数据，不影响主链路。
    """
    try:
        raw = str(device_id or "")
        if not raw or not _DEVICE_KEY_RE.match(raw):
            return
        accounts.add_account_devices(account, [raw])
    except Exception as e:  # pragma: no cover - 登记失败不影响画像本体
        logger.warning(f"note_device_binding failed: {e}")


def _finite_number(value):
    """只接受有限的数字/数字字符串；bool 不是画像数值。"""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _positive_int(value, default=1):
    number = _finite_number(value)
    if number is None or number < 1:
        return default
    return int(min(number, 2**31 - 1))


def _timestamp(value, default=0):
    """秒为标准，兼容旧毫秒；未知时间不伪造为当前时间。"""
    number = _finite_number(value)
    if number is None or number < 0:
        return default
    if number >= 1e12:
        number /= 1000
    # 限于公元 9999 年以内，避免极大有限数污染排序/生命周期。
    return number if number <= 253402300799 else default


def _normalize_fact_item(item: dict) -> dict:
    """补齐旧字段；逐字段降级，保留扩展字段及未知历史时间。"""
    history = item.get("history")
    # id 白名单（2026-11-22）：正常生成恒为 pf_<hex>；备份导入（save_profile 原样
    # 落盘外来 JSON）可带入含引号/尖括号的脏 id，前端记忆面板把它拼进 onclick
    # 属性——" 切断属性、' 切断 JS 字符串（HTML 实体解码先于 JS 词法，escapeHtml
    # 救不了内联事件），剥净字符集同 517/519 拍板口径。剥空回退生成新 id。
    raw_id = re.sub(r"[^A-Za-z0-9_-]", "", str(item.get("id") or ""))
    return {
        **item,
        "id": raw_id or ("pf_" + uuid.uuid4().hex[:12]),
        "fact": str(item.get("fact") or "").strip(),
        "category": item.get("category") if item.get("category") in FACT_CATEGORIES else "other",
        "sourceSession": str(item.get("sourceSession") or "")[:64],
        "source": str(item.get("source") or "")[:32],
        "occurrences": _positive_int(item.get("occurrences")),
        "status": "idle" if item.get("status") == "idle" else "active",
        "history": [{**h, "at": _timestamp(h.get("at"))}
                    for h in (history if isinstance(history, list) else [])
                    if isinstance(h, dict)][:MAX_FACT_HISTORY],
        "createdAt": _timestamp(item.get("createdAt")),
        "updatedAt": _timestamp(item.get("updatedAt")),
        "lastUsedAt": _timestamp(item.get("lastUsedAt")),
    }


def _normalize_archive_item(item: dict) -> dict:
    return {**_normalize_fact_item(item),
            "removedAt": _timestamp(item.get("removedAt"), default=None)}


# 画像的三个事实列表共用同一套「逐条归一化 + 保尾截断」规则：
# 磁盘读取（_normalize_profile）与局部更新（update_profile）必须同口径，
# 否则一次面板更新就能把不相关列表里的扩展字段截掉。
FACT_LISTS = (("facts", MAX_FACTS, _normalize_fact_item),
              ("pending", MAX_PENDING, _normalize_fact_item),
              ("archive", MAX_ARCHIVE, _normalize_archive_item))


def _normalize_fact_lists(target: dict, source: dict) -> dict:
    """把 source 里出现的 facts/pending/archive 列表归一化进 target。"""
    for key, limit, normalizer in FACT_LISTS:
        if isinstance(source.get(key), list):
            target[key] = [normalizer(it) for it in source[key] if isinstance(it, dict)][-limit:]
    return target


def _merge_explicit(dest: dict, source, text_limit=None) -> dict:
    """把 explicit 的表单字段与 style 偏好并入 dest（只收合法值）。"""
    if not isinstance(source, dict):
        return dest
    for key in ("stage", "goal", "interests", "weakAreas"):
        value = source.get(key)
        if isinstance(value, str):
            dest[key] = value[:text_limit] if text_limit else value
    if isinstance(source.get("style"), dict):
        for key, allowed in STYLE_VALUES.items():
            if source["style"].get(key) in allowed:
                dest["style"][key] = source["style"][key]
    return dest


def _find_by_id(items, item_id):
    """按 id 找条目；列表里可能混有旧格式的非 dict 项。"""
    return next((it for it in (items or [])
                 if isinstance(it, dict) and it.get("id") == item_id), None)


def _find_by_norm(items, norm: str, exclude=None):
    """按规范化文本找条目（查重口径与 _norm_fact 一致；exclude 用于排除自身）。"""
    if not norm:
        return None
    return next((it for it in (items or [])
                 if it is not exclude and isinstance(it, dict)
                 and _norm_fact(it.get("fact", "")) == norm), None)


def _has_exact_text(items, text: str) -> bool:
    """列表里是否已有原文完全相同的条目（面板确认/恢复时的合并判定）。"""
    return any(isinstance(it, dict) and str(it.get("fact") or "") == text for it in (items or []))


def _normalize_profile(data) -> dict:
    """把任意磁盘数据归一化为完整画像结构（缺失/损坏字段回退默认值）。"""
    if not isinstance(data, dict):
        return _default_profile()
    base = _default_profile()
    base["version"] = _positive_int(data.get("version"), PROFILE_VERSION)
    for key in ("createdAt", "updatedAt"):
        base[key] = _timestamp(data.get(key))
    base["enabled"] = bool(data.get("enabled", True))
    _merge_explicit(base["explicit"], data.get("explicit"))
    _normalize_fact_lists(base, data)
    base["implicit"] = _implicit.normalize_implicit(data.get("implicit"))
    migrated_from = data.get("migratedFrom")
    if isinstance(migrated_from, list):
        base["migratedFrom"] = sorted({str(x) for x in migrated_from if isinstance(x, str) and x})
    return base


def _account_profile_path(account: str, *, migrate: bool = True) -> Path:
    """账号画像文件路径；默认在首次访问某 DATA_DIR 前自动跑一次性迁移（线程安全）。"""
    if migrate:
        _ensure_profiles_migrated_once()
    return _profile_path(account)


def get_profile(account: str, device_id: str = "") -> dict:
    """按账号读取画像；不存在或损坏时返回默认画像（device_id 仅为可选元数据）。"""
    return _normalize_profile(_read_json(_account_profile_path(account), None))


def save_profile(account: str, profile: dict, device_id: str = "") -> dict:
    """按账号整份写入画像（原样保留扩展字段，updatedAt 刷新为当前时间）。"""
    if not isinstance(profile, dict):
        profile = {}
    profile["updatedAt"] = time.time()
    path = _account_profile_path(account)
    _write_json(path, profile)
    return profile


def update_profile(account: str, updates: dict, device_id: str = "") -> dict:
    """合并更新：支持 explicit / enabled / facts / pending / archive 局部更新。

    读-改-写全程在 _mutate_json 锁内，并发更新不再互相覆盖。
    """
    if not isinstance(updates, dict):
        return get_profile(account)
    path = _account_profile_path(account)

    def updater(raw):
        profile = _normalize_profile(raw)
        if "enabled" in updates:
            profile["enabled"] = bool(updates["enabled"])
        _merge_explicit(profile["explicit"], updates.get("explicit"), text_limit=200)
        _normalize_fact_lists(profile, updates)
        profile["updatedAt"] = time.time()
        return profile

    return _mutate_json(path, updater)


def delete_profile(account: str, device_id: str = "") -> bool:
    """删除本账号画像文件（连同隐式评估留痕），返回画像文件是否存在。不碰其他账号。"""
    path = _account_profile_path(account)
    existed = path.exists()
    if existed:
        path.unlink(missing_ok=True)
        _invalidate_json_cache(path)
    trace = _implicit.eval_trace_path(path)
    if trace.exists():
        trace.unlink(missing_ok=True)
    return existed


def _norm_fact(text: str) -> str:
    """规范化事实文本用于查重：去称谓前缀/标点/空白，忽略大小写。

    旧版逐字节比对是固化率归零的主因之一；模型对同一陈述的复述
    （「我是高二学生」vs「用户是高二学生」）在此归一为同一键。
    """
    t = str(text or "").strip().lower()
    t = re.sub(r"^(用户|我)+(是|的)?", "", t)
    t = re.sub(r"(的|了)$", "", t)
    t = re.sub(r"[\s，。；、：:()（）\[\]【】\"'“”‘’，.!?！？]+", "", t)
    return t


def _sanitize_op(op) -> dict:
    """容错清洗单条 profile_op；不合法返回空 dict。"""
    if not isinstance(op, dict):
        return {}
    kind = str(op.get("op") or "new").strip().lower()
    if kind not in PROFILE_OPS:
        kind = "new"
    fact = str(op.get("fact") or "").strip()
    if kind in ("new", "update") and (not fact or len(fact) > 120):
        return {}
    category = str(op.get("category") or "other").strip()
    if category not in FACT_CATEGORIES:
        category = "other"
    return {
        "op": kind,
        "id": str(op.get("id") or "")[:32],
        "fact": fact,
        "category": category,
        "sourceSession": str(op.get("sourceSession") or "")[:64],
        "source": str(op.get("source") or "")[:32],
    }


def apply_profile_ops(account: str, ops: list, source: str = "",
                      *, report_acceptance: bool = False, device_id: str = "") -> dict:
    """合并式采集入口：按 op 类型合并进画像，返回 {"changed", "promoted"}。

    - new：规范化查重后撞上已有事实按 confirm 处理；stage/goal 直接入 facts，其余进 pending
    - confirm：命中 facts 计数+1；命中 pending 计数达 2 固化（promoted 返回固化文本）
    - update：原地更替文本，旧文留 history；更替后文本撞上其他事实则合并为一次 confirm
    - remove：从 facts/pending 删除，落 archive（面板可查看/恢复）
    开关关闭时直接忽略（不写入）。
    changed 统计实际修改的操作次数（含计数），promoted 只报告真实固化。
    """
    result = {"changed": 0, "promoted": []}
    accepted_indices = []
    if report_acceptance:
        result.update(accepted=False, acceptedIndices=[])
    if not isinstance(ops, list) or not ops:
        return result

    def updater(raw):
        profile = _normalize_profile(raw)
        if not profile.get("enabled", True):
            if report_acceptance:
                result["ignored"] = "disabled"
            return None
        changed = 0
        now = time.time()
        facts = profile["facts"]
        pending = profile["pending"]

        def _confirm_item(item, op):
            """既有事实/候选计数+1；候选达 2 次固化（返回是否固化）。"""
            item["occurrences"] += 1
            item["updatedAt"] = now
            if op["sourceSession"]:
                item["sourceSession"] = op["sourceSession"]
            if item in pending and item["occurrences"] >= 2:
                pending.remove(item)
                facts.append(_normalize_fact_item({**item, "status": "active"}))
                result["promoted"].append(item["fact"])
                return True
            return False

        def _archive_item(item, reason):
            # pending 命中同样落 archive（2026-11-22 对齐契约）：docstring 与
            # models-api.md 都写「remove：从 facts/pending 删除，落 archive（面板可
            # 查看/恢复）」，修前 pending 分支无痕蒸发——AI 撤回候选后用户在面板
            # 看不到也找不回，违背「可以推断，但必须可见可纠」。恢复链落 pending
            # 重新走两击门槛，不存在绕过。
            if item in facts:
                facts.remove(item)
            elif item in pending:
                pending.remove(item)
            else:
                return
            profile["archive"].append({
                "id": item["id"], "fact": item["fact"], "category": item["category"],
                "removedAt": now, "source": reason,
            })
            profile["archive"] = profile["archive"][-MAX_ARCHIVE:]

        def _new_fact(op):
            """落地新事实：规范化查重撞上已有按 confirm；stage/goal 一次直接固化。"""
            norm = _norm_fact(op["fact"])
            if not norm:
                return False
            hit = _find_by_norm(facts, norm)
            if hit:
                _confirm_item(hit, op)
                return True
            pend_hit = _find_by_norm(pending, norm)
            if pend_hit:
                _confirm_item(pend_hit, op)
                return True
            item = _normalize_fact_item({
                "id": "pf_" + uuid.uuid4().hex[:12],
                "fact": op["fact"],
                "category": op["category"],
                "sourceSession": op["sourceSession"],
                "source": op["source"] or source,
                "occurrences": 1,
                "createdAt": now,
                "updatedAt": now,
            })
            if op["category"] in DIRECT_SOLID_CATEGORIES:
                facts.append(item)
                result["promoted"].append(op["fact"])
            else:
                pending.append(item)
            return True

        for index, raw_op in enumerate(ops):
            op = _sanitize_op(raw_op)
            if not op:
                continue
            kind = op["op"]

            if kind == "remove":
                hit = _find_by_id(facts, op["id"]) or _find_by_id(pending, op["id"])
                if hit:
                    _archive_item(hit, op["source"] or "user")
                    changed += 1
                    accepted_indices.append(index)
                continue

            if kind == "confirm":
                hit = _find_by_id(facts, op["id"]) or _find_by_id(pending, op["id"])
                if hit:
                    _confirm_item(hit, op)
                    changed += 1
                    accepted_indices.append(index)
                continue

            if kind == "update":
                target = _find_by_id(facts, op["id"]) or _find_by_id(pending, op["id"])
                if not target:
                    # 目标不存在：更正信息按新事实落地（内部查重兜底）
                    if _new_fact(op):
                        changed += 1
                        accepted_indices.append(index)
                    continue
                norm = _norm_fact(op["fact"])
                if norm and norm != _norm_fact(target["fact"]):
                    twin = _find_by_norm(facts, norm, exclude=target) \
                        or _find_by_norm(pending, norm, exclude=target)
                    if twin:
                        # 更正成了已知事实：旧条目退役，既有条目计数+1（矛盾更替）
                        _archive_item(target, "superseded")
                        _confirm_item(twin, op)
                        changed += 1
                        accepted_indices.append(index)
                        continue
                old_text = target["fact"]
                target["fact"] = op["fact"]
                target["category"] = op["category"]
                target["updatedAt"] = now
                if op["sourceSession"]:
                    target["sourceSession"] = op["sourceSession"]
                target.setdefault("history", []).append({"fact": old_text, "at": now})
                target["history"] = target["history"][-MAX_FACT_HISTORY:]
                changed += 1
                accepted_indices.append(index)
                continue

            # new
            if _new_fact(op):
                changed += 1
                accepted_indices.append(index)

        result["changed"] = changed
        if not changed:
            return None
        profile["pending"] = profile["pending"][-MAX_PENDING:]
        if len(profile["facts"]) > MAX_FACTS:
            # 容量满时不无声丢数据：被挤出的已固化事实落 archive（与 remove 同
            # 语义，面板可查可恢复），而不是静默蒸发。用户管理路径
            # confirm_pending 在容量满时本来就拒绝写入，自动采集路径不能更
            # 宽松地丢别人的数据（09-20 修复）
            overflow = profile["facts"][:-MAX_FACTS]
            profile["facts"] = profile["facts"][-MAX_FACTS:]
            for item in overflow:
                profile["archive"].append({
                    "id": item.get("id"), "fact": item.get("fact"),
                    "category": item.get("category"), "removedAt": now,
                    "source": "capacity",
                })
            profile["archive"] = profile["archive"][-MAX_ARCHIVE:]
        profile["updatedAt"] = time.time()
        if report_acceptance:
            retained = {_norm_fact(f["fact"]) for f in profile["facts"] + profile["pending"]}
            result["acceptedIndices"] = [i for i in accepted_indices
                if _sanitize_op(ops[i])["op"] not in ("new", "update")
                or _norm_fact(_sanitize_op(ops[i])["fact"]) in retained]
            result["accepted"] = bool(result["acceptedIndices"])
        return profile

    _mutate_json(_account_profile_path(account), updater)
    return result


def add_fact_candidates(account: str, candidates: list, device_id: str = "") -> int:
    """旧入口兼容：候选数组（无 op 字段）按 new 语义合并进账号画像。返回处理条数。"""
    if not isinstance(candidates, list):
        return 0
    return apply_profile_ops(account, candidates, source="legacy", device_id=device_id)["changed"]


def manage_profile_fact(account: str, action, fact_id, device_id: str = "") -> dict:
    """用户管理单条记忆的原子操作（面板专用，替代整份 PUT 回写）。

    语义对齐原 memory.js 面板行为，避免业务漂移：
    - delete_fact：从 facts 彻底移除（不进 archive）
    - restore_fact：事实回 active，每次请求都刷新 lastUsedAt
    - confirm_pending：用户主动确认，直接固化进 facts（occurrences 至少 2、status active）
    - delete_pending：从 pending 移除，不归档
    - restore_archive：归档回 pending 重新确认——新 ID、occurrences=1、source="restored"；
      pending 已有同文本候选时仅移除归档（不合并计数、不固化）
    - delete_archive：从 archive 彻底删除
    只读写目标 ID 所在列表，不触碰 enabled/explicit/其他事实；与采集开关
    （apply_profile_ops 忽略 enabled=False）不同，用户主动管理在关闭时仍可用。
    返回 {"changed", "promoted", "accepted"}：accepted=true 表示请求有效执行
    （含幂等 no-op）；ID 不存在或容量不足 accepted=false 且不写盘；promoted
    只在真实固化时非空。
    """
    if not isinstance(action, str) or action not in MANAGE_ACTIONS:
        raise ValueError(f"unknown action: {action!r}")
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")

    result = {"changed": 0, "promoted": [], "accepted": False}

    def updater(raw):
        if not isinstance(raw, dict):
            return None
        # 不整份归一化：管理只写目标及 updatedAt，保留扩展字段、其他条目
        # 和历史超容量列表；否则一次删除也可能截断不相关的数据。
        profile = copy.deepcopy(raw)
        lists = {key: profile.get(key, []) for key in ("facts", "pending", "archive")}
        source_key = {"delete_fact": "facts", "restore_fact": "facts",
                      "confirm_pending": "pending", "delete_pending": "pending",
                      "restore_archive": "archive", "delete_archive": "archive"}[action]
        source = lists[source_key]
        if not isinstance(source, list):
            return None
        hit = _find_by_id(source, fact_id)
        if hit is None:
            return None
        now = time.time()
        facts = lists["facts"]
        pending = lists["pending"]
        archive = lists["archive"]

        if action in ("delete_fact", "delete_pending", "delete_archive"):
            source.remove(hit)
        elif action == "restore_fact":
            hit["status"] = "active"
            hit["lastUsedAt"] = now
        elif action == "confirm_pending":
            if not isinstance(facts, list):
                return None
            same_text = _has_exact_text(facts, str(hit.get("fact") or ""))
            if not same_text and len(facts) >= MAX_FACTS:
                return None
            pending.remove(hit)
            if not same_text:
                solid = _normalize_fact_item({**hit, "status": "active",
                    "occurrences": max(_positive_int(hit.get("occurrences")), 2),
                    "updatedAt": now, "lastUsedAt": now})
                facts.append(solid)
                profile["facts"] = facts
                result["promoted"].append(solid["fact"])
        elif action == "restore_archive":
            if not isinstance(pending, list):
                return None
            same_text = _has_exact_text(pending, str(hit.get("fact") or ""))
            if not same_text and len(pending) >= MAX_PENDING:
                return None
            archive.remove(hit)
            if not same_text:
                pending.append(_normalize_fact_item({
                    "id": "pf_" + uuid.uuid4().hex[:12],
                    "fact": hit.get("fact"), "category": hit.get("category"),
                    "source": "restored", "occurrences": 1,
                    "createdAt": now, "updatedAt": now,
                }))
                profile["pending"] = pending

        result["accepted"] = True
        result["changed"] = int(profile != raw)

        if not result["changed"]:
            return None  # 幂等 no-op：接受但不重写文件
        profile["updatedAt"] = now
        return profile

    _mutate_json(_account_profile_path(account), updater)
    return result


def mark_profile_used(account: str, fact_ids: list, device_id: str = "") -> None:
    """注入回写：命中事实刷新 lastUsedAt；长期未命中的事实转入 idle 休眠。

    只在注入路径调用（每轮主回答一次）；休眠事实不参与后续注入，
    面板「休眠」区可一键恢复。写失败静默——回写失败不该影响回答。
    """
    fact_ids = fact_ids or []

    def updater(raw):
        profile = _normalize_profile(raw)
        if not profile.get("enabled", True):
            return None
        now = time.time()
        changed = False
        hit_ids = set(str(i) for i in fact_ids)
        for f in profile["facts"]:
            if f["id"] in hit_ids:
                if f["status"] != "active" or f["lastUsedAt"] != now:
                    f["status"] = "active"
                    f["lastUsedAt"] = now
                    changed = True
            elif f["status"] == "active":
                ref = f["lastUsedAt"] or f["createdAt"]
                if ref and now - ref > IDLE_SECONDS:
                    f["status"] = "idle"
                    changed = True
        if not changed:
            return None
        profile["updatedAt"] = now
        return profile

    try:
        _mutate_json(_account_profile_path(account), updater)
    except Exception as e:  # pragma: no cover - 存储异常不阻断回答
        logger.warning(f"Profile mark_used failed: {e}")


def record_implicit_event(account: str, events: list, now: float = None,
                          device_id: str = "") -> bool:
    """隐式画像事件入口（行为痕迹 → W/M/F，数学模型 v1），写入账号画像。

    enabled=False 时忽略（与显式采集同一开关）；首次调用触发一次性回填
    （账号 knowledge.json → W、历史测验 → M 回放）；异常静默——画像采集
    永不影响主回答链路。device_id 只作可选元数据登记绑定，不作文件键。
    """
    if not account or not isinstance(events, list) or not events:
        return False
    acc = accounts.validate_account_id(account)
    if device_id:
        note_device_binding(device_id, account=acc)
    try:
        path = _account_profile_path(acc)
        _implicit.ensure_seeded(path, account=acc)
        return _implicit.record_events(path, events, now=now)
    except Exception as e:  # pragma: no cover - 存储异常不阻断回答
        logger.warning(f"Implicit profile event failed: {e}")
        return False


def manage_implicit(account: str, action: str, dim: str = "",
                    key: str = "", value=None, device_id: str = "") -> dict:
    """面板原子操作（freeze/unfreeze/set/reset），用户主动管理不受 enabled 限制。

    返回操作后的 implicit 状态子树（面板直接消费 frozen 等字段）。
    """
    result = _implicit.manage_implicit(_account_profile_path(account), action, dim=dim,
                                       key=key, value=value)
    if isinstance(result, dict) and "implicit" in result:
        return result["implicit"]
    return result if isinstance(result, dict) else {}


def implicit_dashboard(account: str, device_id: str = "") -> dict:
    """仪表盘派生视图（衰减到当前的 W/π、保留调整后的 m̂、成熟度、账本）。"""
    profile = get_profile(account)
    if not profile.get("enabled", True):
        return {"enabled": False}
    view = _implicit.dashboard_view(profile.get("implicit"))
    view["enabled"] = True
    return view


def _profile_section_texts(profile: dict) -> tuple:
    """把画像组装为结构化段落（契约化注入的正文）。

    返回 (sections, fact_ids)：sections 每项为 (label, items, ids)——items 是
    实际进入正文的条目文本，ids 与 items 一一对应（显式表单条目无事实 id，
    以 None 占位）。fact_ids 只含真正进入正文的事实，供注入后回写 lastUsedAt；
    休眠（idle）事实与被显式信息去重合并的事实都不返回。预算裁剪时按同结构
    丢弃条目，ID 与正文永不脱节。
    """
    exp = profile["explicit"]
    facts = [f for f in profile["facts"] if f.get("status", "active") == "active" and str(f.get("fact") or "").strip()]
    facts.sort(key=lambda f: (-int(f.get("occurrences", 1)), -float(f.get("updatedAt") or 0)))
    facts = facts[:MAX_INJECT_FACTS]

    sections = []
    for key, label, category in (
        ("stage", "【学段】", "stage"),
        ("goal", "【目标】", "goal"),
        ("weakAreas", "【薄弱】", "weakness"),
        ("interests", "【兴趣】", "interest"),
    ):
        candidates = []
        if exp.get(key):
            candidates.append((exp[key], None))
        candidates.extend((str(f["fact"]), f["id"]) for f in facts if f["category"] == category)
        seen = set()
        items, ids = [], []
        for t, fid in candidates:
            k = _norm_fact(t)
            if k and k not in seen:
                seen.add(k)
                items.append(t[:60])
                ids.append(fid)
                if len(items) >= 5:
                    break
        if items:
            sections.append((label, items, ids))
    style = exp.get("style") or {}
    style_parts = []
    if style.get("detail") and style["detail"] != "标准":
        style_parts.append((f"详略={style['detail']}", None))
    if style.get("jargon") and style["jargon"] != "标准":
        style_parts.append((f"术语={style['jargon']}", None))
    if style.get("visuals") and style["visuals"] != "否":
        style_parts.append((f"可视化={style['visuals']}", None))
    # style 类别的自动事实与显式偏好同段注入：否则该类事实永不进段落，
    # 却仍计入 factIds 被 lastUsedAt 刷新，成为不休眠也永不出场的死数据
    style_seen = set()
    for f in facts:
        if f["category"] != "style":
            continue
        t = str(f["fact"])[:60]
        k = _norm_fact(t)
        if k and k not in style_seen:
            style_seen.add(k)
            style_parts.append((t, f["id"]))
    if style_parts:
        sections.append(("【偏好】", [t for t, _ in style_parts], [fid for _, fid in style_parts]))
    other_seen = set()
    other_items, other_ids = [], []
    for f in facts:
        if f["category"] != "other":
            continue
        t = str(f["fact"])[:60]
        k = _norm_fact(t)
        if k and k not in other_seen:
            other_seen.add(k)
            other_items.append(t)
            other_ids.append(f["id"])
            if len(other_items) >= 5:
                break
    if other_items:
        sections.append(("【其他】", other_items, other_ids))
    return sections, [fid for _, _, ids in sections for fid in ids if fid]


def _render_profile_context_sections(sections: list, max_chars: int) -> dict:
    if not sections:
        return {"text": "", "factIds": [], "sections": []}
    rules = [
        "1. 学段/目标决定深度与素材：基础学段用对应考试的素材与语言，回避超纲术语；"
        "提升类目标（考研/竞赛）可用教材级表述。",
        "2. 薄弱章节首次涉及时多给一步铺垫或推导，不必反复点破。",
        "3. 兴趣方向可用于举例，不强求。",
        "4. 与本对话中最新陈述冲突时，以对话为准；术语偏好与难度等级冲突时，以难度等级为准；"
        "不得编造画像之外的用户信息。",
    ]

    def render(sel):
        parts, ids, usage = [], [], []
        for label, items, sec_ids in sel:
            joined = "；".join(str(i) for i in items)
            parts.append(label + joined)
            usage.append({"label": label.strip("【】"), "text": joined})
            ids.extend(fid for fid in sec_ids if fid)
        text = (
            "<user_profile>\n"
            "以下是从用户长期使用中积累的学习画像，用于个性化本次回答：\n"
            + "\n".join(parts)
            + "\n使用规则：\n" + "\n".join(rules)
            + "\n</user_profile>"
        )
        return text, ids, usage

    while sections:
        text, fact_ids, usage = render(sections)
        if len(text) <= max_chars:
            return {"text": text, "factIds": fact_ids, "sections": usage}
        _, items, ids = sections[-1]
        items.pop()
        ids.pop()
        if not items:
            sections.pop()
    return {"text": "", "factIds": [], "sections": []}


def profile_context(account: str, max_chars: int = INJECTION_MAX_CHARS,
                    device_id: str = "") -> dict:
    """按账号生成契约化注入段；返回 {"text", "factIds", "sections"}。

    只组装正文（必要时做一次性 implicit 冷启动回填），不刷新 lastUsedAt——
    由调用方在确认注入后显式调 mark_profile_used(account, ctx["factIds"])。
    device_id 只作可选客户端元数据（传入则登记账号↔设备绑定快照）。
    """
    acc = accounts.validate_account_id(account)
    if device_id:
        note_device_binding(device_id, account=acc)
    path = _account_profile_path(acc)
    prof = get_profile(acc)
    if not prof.get("enabled", True):
        return {"text": "", "factIds": [], "sections": []}
    try:
        if _implicit.ensure_seeded(path, account=acc):
            prof = get_profile(acc)
    except Exception as e:  # pragma: no cover - 回填失败不影响显式注入
        logger.warning(f"Implicit profile seed failed: {e}")
    sections, _ = _profile_section_texts(prof)
    implicit_items = _implicit.compile_user_model(prof.get("implicit"), prof, account=acc)
    if implicit_items:
        sections.append(("【画像】", implicit_items, [None] * len(implicit_items)))
    return _render_profile_context_sections(sections, max_chars)


def profile_context_readonly(account: str, max_chars: int = INJECTION_MAX_CHARS) -> dict:
    """纯只读画像注入段（Q5-P 打包台预览/实发共用）：零写盘、不刷 lastUsedAt、不触发 implicit 回填。"""
    acc = accounts.validate_account_id(account)
    prof = get_profile(acc)
    if not prof.get("enabled", True):
        return {"text": "", "factIds": [], "sections": []}
    sections, _ = _profile_section_texts(prof)
    try:
        implicit_items = _implicit.compile_user_model(prof.get("implicit"), prof, account=acc)
    except Exception:
        implicit_items = []
    if implicit_items:
        sections.append(("【画像】", [str(i) for i in implicit_items], [None] * len(implicit_items)))
    return _render_profile_context_sections(sections, max_chars)


def profile_review_digest(account: str, max_chars: int = 220, device_id: str = "") -> str:
    """给 Φ（harness）的一句话画像摘要（按账号只读读取）：与 profile_context 同一份分节口径。

    形态：`学段：高中；目标：考研；薄弱：等时性、三角函数；偏好：详略=详细`。
    只读不记账、不回填、不刷新 lastUsedAt——Φ 只是「看了一眼」。超预算从尾部整节丢弃。
    """
    profile = get_profile(account)
    if not profile.get("enabled", True):
        return ""
    sections, _ = _profile_section_texts(profile)
    if not sections:
        return ""
    parts = [
        label.strip("【").rstrip("】") + "：" + "、".join(items)
        for label, items, _ids in sections
    ]
    while len(parts) > 1 and len("；".join(parts)) > max_chars:
        parts.pop()
    return "；".join(parts)[:max_chars]


def profile_weak_terms(account: str, limit: int = 4, device_id: str = "") -> list:
    """按账号只读提取薄弱关键词（概念检索加权用）：显式薄弱章节 + weakness 类事实拆短词。

    只提供「排序倾向」，不做检索放水，也不刷新 lastUsedAt。
    """
    profile = get_profile(account)
    if not profile.get("enabled", True):
        return []
    raw = []
    exp = str(profile["explicit"].get("weakAreas") or "").strip()
    if exp:
        raw.append(exp)
    for f in profile["facts"]:
        if f.get("category") == "weakness" and f.get("status", "active") == "active":
            raw.append(re.sub(r"^(?:检测多次答错|苏格拉底答错|经常提问)[:：]", "", str(f.get("fact") or "")))
    terms = []
    for text in raw:
        for piece in re.split(r"[、，,;；。：:\s/]+", text):
            piece = piece.strip()
            if len(piece) >= 2 and piece not in terms:
                terms.append(piece)
                if len(terms) >= limit:
                    return terms
    return terms


def profile_ops_digest(account: str, max_lines: int = 20, device_id: str = "") -> str:
    """按账号只读生成给提取模型的既有画像摘要：facts 与 pending 各带 id。"""
    profile = get_profile(account)
    if not profile.get("enabled", True):
        return ""
    lines = []
    for f in profile["facts"][:max_lines]:
        lines.append(f'{f["id"]}（{"已确认"}）[{f["category"]}] {str(f["fact"])[:60]}')
    for p in profile["pending"][:max(0, max_lines - len(lines))]:
        lines.append(f'{p["id"]}（待确认）[{p["category"]}] {str(p["fact"])[:60]}')
    return "\n".join(lines)



# ===== 画像合并与一次性迁移（T184） =====

def _merge_fact_group(group: list) -> dict:
    """合并同一规范化事实的多条记录：occurrences 取最大，createdAt 取最早非零，
    updatedAt/lastUsedAt 取最大，history 并集按时间排序保尾，status 全 idle 才 idle。"""
    newest = max(group, key=lambda it: (_timestamp(it.get("updatedAt")), str(it.get("id") or "")))
    base = copy.deepcopy(newest)
    base["occurrences"] = max(int(it.get("occurrences") or 1) for it in group)
    created_vals = [v for v in (_timestamp(it.get("createdAt")) for it in group) if v]
    base["createdAt"] = min(created_vals) if created_vals else 0
    base["updatedAt"] = max(_timestamp(it.get("updatedAt")) for it in group)
    base["lastUsedAt"] = max(_timestamp(it.get("lastUsedAt")) for it in group)
    base["status"] = "idle" if all(it.get("status") == "idle" for it in group) else "active"
    hist = []
    seen_h = set()
    for it in sorted(group, key=lambda x: (_timestamp(x.get("updatedAt")), str(x.get("id") or ""))):
        for h in it.get("history") or []:
            if not isinstance(h, dict):
                continue
            hk = (str(h.get("fact") or ""), _timestamp(h.get("at")))
            if hk not in seen_h:
                seen_h.add(hk)
                hist.append(h)
    base["history"] = hist[-MAX_FACT_HISTORY:]
    return base


def _merge_fact_lists(lists: list, key: str) -> list:
    """按规范化文本（空文本回退 id）合并 facts 或 pending 列表，保序去重。"""
    groups: dict = {}
    order = []
    for items in lists:
        for it in (items or []):
            if not isinstance(it, dict):
                continue
            norm = _norm_fact(str(it.get("fact") or "")) or ("id:" + str(it.get("id") or ""))
            if norm not in groups:
                groups[norm] = []
                order.append(norm)
            groups[norm].append(it)
    return [_merge_fact_group(groups[n]) for n in order]


def merge_profile_dicts(sources: list, base: dict = None,
                        include_base_lists: bool = False) -> dict:
    """确定性合并多份画像（迁移/备份合并共用），返回规范化完整画像 dict，不改入参。

    规则（对应 T184 契约）：
    - enabled：base（账号本已存在的画像）显式 enabled 优先；否则 sources 显式 False 优先于缺省 True；
    - explicit：sources 按给定顺序合并（非空字符串覆盖、style 非默认值覆盖），base 的非空显式最后叠加
      （手动表单/本账号显式设置优先）；
    - facts：按规范化键取并集，同义保留较大 occurrences 并合并时间/历史；
    - pending：同键去重并集，且排除已在 facts 中的键（未确认留在 pending，绝不借合并直接注入）；
    - archive：按规范化键并集（同键取 removedAt 较新者）；
    - implicit：走 profile_implicit.merge_implicit_states（既有模型规则合并）。
    """
    raws = [p for p in (sources or []) if isinstance(p, dict)]
    normed = [_normalize_profile(p) for p in raws]
    base_norm = _normalize_profile(base) if isinstance(base, dict) else None

    out = _default_profile()
    created_vals = [n["createdAt"] for n in normed if n.get("createdAt")] + (
        [base_norm["createdAt"]] if base_norm and base_norm.get("createdAt") else [])
    if created_vals:
        out["createdAt"] = min(created_vals)
    elif normed:
        out["createdAt"] = normed[0].get("createdAt") or 0
    else:
        out["createdAt"] = 0
    out["updatedAt"] = max([n.get("updatedAt") or 0 for n in normed] + (
        [base_norm.get("updatedAt") or 0] if base_norm else [0]))

    if base_norm is not None and isinstance(base, dict) and "enabled" in base:
        out["enabled"] = bool(base.get("enabled"))
    elif normed:
        out["enabled"] = not any(p.get("enabled") is False for p in (raws or []))
    else:
        out["enabled"] = True

    for n in normed:
        _merge_non_empty_explicit(out["explicit"], n["explicit"])
    if base_norm is not None:
        _merge_non_empty_explicit(out["explicit"], base_norm["explicit"])

    fact_lists = [n["facts"] for n in normed]
    pending_lists = [n["pending"] for n in normed]
    if include_base_lists and base_norm is not None:
        fact_lists.append(base_norm["facts"])
        pending_lists.append(base_norm["pending"])
    facts = _merge_fact_lists(fact_lists, "facts")
    fact_norms = {_norm_fact(f["fact"]) for f in facts}
    pending = [p for p in _merge_fact_lists(pending_lists, "pending")
               if _norm_fact(p["fact"]) not in fact_norms]
    archive_lists = [n["archive"] for n in normed] + ([base_norm["archive"]] if (include_base_lists and base_norm) else [])
    archive = _merge_fact_lists(archive_lists, "archive")[-MAX_ARCHIVE:]

    out["facts"] = facts[-MAX_FACTS:]
    out["pending"] = pending[-MAX_PENDING:]
    out["archive"] = archive
    implicit_sources = [n["implicit"] for n in normed]
    if include_base_lists and base_norm is not None:
        implicit_sources.append(base_norm["implicit"])
    out["implicit"] = _implicit.merge_implicit_states(implicit_sources)
    migrated = sorted({s for r in raws for s in (r.get("migratedFrom") or []) if isinstance(s, str)})
    if migrated:
        out["migratedFrom"] = migrated
    return out


def _merge_non_empty_explicit(dest: dict, src: dict) -> None:
    if not isinstance(src, dict):
        return
    for key in ("stage", "goal", "interests", "weakAreas"):
        v = src.get(key)
        if isinstance(v, str) and v.strip():
            dest[key] = v[:200]
    if isinstance(src.get("style"), dict):
        for axis, allowed in STYLE_VALUES.items():
            val = src["style"].get(axis)
            default_val = DEFAULT_EXPLICIT["style"][axis]
            if val in allowed and val != default_val:
                dest["style"][axis] = val


def _profile_retention_dir() -> Path:
    """非 trash 的旧画像迁移留存目录：data/migration_legacy/profiles/。"""
    return Path(_config.DATA_DIR) / "migration_legacy" / "profiles"


def _profile_snapshot_dir() -> Path:
    """迁移前原字节回滚快照目录：data/migration_legacy/profiles-pre-account-migration/。"""
    return Path(_config.DATA_DIR) / "migration_legacy" / "profiles-pre-account-migration"


def migrate_legacy_profiles() -> dict:
    """把旧版 data/profiles/<device>.json 按注册表绑定关系一次性确定性迁入账号目录。

    线程安全（进程内 RLock 串行）；幂等（已迁移的 `<stem>` 记入账号 profile 的
    `migratedFrom`，且旧文件移出 data/profiles/ 到留存目录，重跑找不到源文件即零动作）；
    崩溃后重跑不会重复合并同一旧文件。步骤：
      1. 按 accounts.account_devices(account) 找到本账号绑定过的现存旧文件；
         孤儿旧文件（不属于任何账号绑定）不归户、不搬运，原样留在 data/profiles/；
      2. 无新增可迁移文件 → 直接返回零计数（不建目录、不碰已有画像）；
      3. 先把当前 data/profiles/ 全部 .json/.eval.jsonl 原字节复制进回滚快照目录
         （已存在的快照文件绝不覆盖，保住最早现场）；
      4. 逐账号确定性合并并原子写 data/users/<account>/profile.json，随迁 `.eval.jsonl`
         到账号 `profile.eval.jsonl`（按行去重）；
      5. 已合并旧文件移到非 trash 留存目录 data/migration_legacy/profiles/（防双写）。
    """
    with _MIGRATION_LOCK:
        legacy_dir = _legacy_profiles_dir()
        empty_summary = {"migratedAccounts": 0, "movedFiles": 0, "orphanFiles": 0, "skipped": True}
        if not legacy_dir.is_dir():
            return empty_summary
        json_files = sorted(p for p in legacy_dir.glob("*.json") if p.is_file())
        if not json_files:
            return empty_summary

        try:
            entries = accounts.load_registry()
        except Exception as e:
            logger.warning(f"profile migration skipped (registry unreadable): {e}")
            return {**empty_summary, "error": str(e)}

        account_ids = sorted(set(entries.keys()) | {accounts.DEFAULT_ACCOUNT})
        # 先读全部旧文件，避免共享绑定在逐账号处理时漏读（先全量合并，再统一搬运）
        disk_profiles: dict = {}
        for p in json_files:
            try:
                raw = _read_json(p, None)
            except Exception as e:
                logger.warning(f"profile migration read failed {p.name}: {e}")
                continue
            if isinstance(raw, dict):
                disk_profiles[p.stem] = raw

        plan: dict = {}  # acc -> list of stems (sorted)
        claimed_stems: set = set()
        for acc in account_ids:
            devices = accounts.account_devices(acc)
            stems = set()
            for dev in devices:
                for cand in (str(dev), device_key(dev)):
                    if cand in disk_profiles:
                        stems.add(cand)
            if stems:
                # 过滤掉本账号已迁移过的 stem（崩溃续跑不重复合并）
                existing_acc_raw = _read_json(_profile_path(acc), None)
                already = set(existing_acc_raw.get("migratedFrom") or []) if isinstance(existing_acc_raw, dict) else set()
                fresh_stems = sorted(stems - already)
                # 即使 fresh_stems 为空但文件仍在（上次写完未搬走），也要纳入搬运清单
                if fresh_stems or stems:
                    plan[acc] = fresh_stems
                    claimed_stems |= stems

        if not plan:
            return empty_summary

        # 3. 迁移前回滚快照（全量原始文件字节，含孤儿，先快照后写/移）
        snapshot_dir = _profile_snapshot_dir()
        snapshot_dir.mkdir(parents=True, exist_ok=True)
        for src in sorted(legacy_dir.iterdir()):
            if src.is_file() and (src.suffix == ".json" or src.name.endswith(".eval.jsonl")):
                dst = snapshot_dir / src.name
                if not dst.exists():
                    shutil.copy2(str(src), str(dst))

        # 4. 逐账号合并落盘 + eval trace 随迁
        retention_dir = _profile_retention_dir()
        merged_count = 0
        for acc in sorted(plan.keys()):
            fresh_stems = plan[acc]
            acc_path = _profile_path(acc)
            existing_raw = _read_json(acc_path, None)
            if fresh_stems:
                ordered = sorted(fresh_stems, key=lambda st: (_timestamp(disk_profiles[st].get("updatedAt")), st))
                sources = [disk_profiles[st] for st in ordered]
                merged = merge_profile_dicts(sources, base=existing_raw, include_base_lists=False)
                prior_migrated = existing_raw.get("migratedFrom") if isinstance(existing_raw, dict) else []
                merged["migratedFrom"] = sorted(set(prior_migrated or []) | set(fresh_stems))
                _write_json(acc_path, merged)
                merged_count += 1
            # eval trace 随迁（按行去重后追加到账号 profile.eval.jsonl）
            trace_stems = _account_all_bound_stems(acc, disk_profiles, account_ids, entries)
            new_lines = []
            existing_trace = _implicit.eval_trace_path(acc_path)
            seen_lines = set()
            if existing_trace.exists():
                try:
                    seen_lines = {ln for ln in existing_trace.read_text(encoding="utf-8").splitlines() if ln.strip()}
                except OSError:
                    seen_lines = set()
            for st in trace_stems:
                legacy_trace = legacy_dir / f"{st}.eval.jsonl"
                if not legacy_trace.is_file():
                    continue
                try:
                    for ln in legacy_trace.read_text(encoding="utf-8").splitlines():
                        if ln.strip() and ln not in seen_lines:
                            seen_lines.add(ln)
                            new_lines.append(ln)
                except OSError:
                    continue
            if new_lines:
                try:
                    with open(existing_trace, "a", encoding="utf-8") as tf:
                        for ln in new_lines:
                            tf.write(ln + "\n")
                except OSError as e:
                    logger.warning(f"eval trace migration failed for {acc}: {e}")

        # 5. 统一把已认领旧文件移入非 trash 留存目录（孤儿不动）
        retention_dir.mkdir(parents=True, exist_ok=True)
        moved = 0
        for st in sorted(claimed_stems):
            for suffix in (".json", ".eval.jsonl"):
                src = legacy_dir / f"{st}{suffix}"
                if not src.exists():
                    continue
                dst = retention_dir / src.name
                try:
                    if dst.exists():
                        src.unlink(missing_ok=True)
                    else:
                        shutil.move(str(src), str(dst))
                    moved += 1
                except OSError as e:
                    logger.warning(f"legacy profile move failed {src.name}: {e}")
        orphan_count = sum(1 for p in legacy_dir.glob("*.json") if p.is_file())
        manifest = {
            "version": 1,
            "finishedAt": time.time(),
            "retentionDir": str(retention_dir),
            "snapshotDir": str(snapshot_dir),
            "movedLegacyStems": sorted(claimed_stems),
            "remainingOrphans": sorted(p.stem for p in legacy_dir.glob("*.json") if p.is_file()),
        }
        try:
            _write_json(Path(_config.DATA_DIR) / "migration_legacy" / "profile_migration_manifest.json", manifest)
        except Exception:
            pass
        return {"migratedAccounts": merged_count, "movedFiles": moved,
                "orphanFiles": orphan_count, "skipped": False}


def _account_all_bound_stems(acc, disk_profiles, account_ids, entries):
    stems = set()
    for dev in accounts.account_devices(acc):
        for cand in (str(dev), device_key(dev)):
            if cand in disk_profiles:
                stems.add(cand)
    return stems


def _ensure_profiles_migrated_once() -> None:
    """每个 DATA_DIR 进程内首次访问账号画像时自动跑一次迁移（线程安全，失败可重试）。"""
    try:
        key = str(Path(_config.DATA_DIR).resolve())
    except Exception:
        return
    with _MIGRATION_LOCK:
        if key in _MIGRATED_DATA_DIRS:
            return
        migrate_legacy_profiles()
        _MIGRATED_DATA_DIRS.add(key)


__all__ = [
    "PROFILES_DIR", "get_profile", "save_profile", "update_profile", "migrate_legacy_profiles", "merge_profile_dicts",
    "delete_profile", "add_fact_candidates", "apply_profile_ops", "manage_profile_fact",
    "mark_profile_used", "profile_context",
    "profile_review_digest", "profile_weak_terms",
    "profile_ops_digest", "_norm_fact",
    # 隐式画像层（数学模型 v1）转发：main.py 只 import profile，不直接碰 implicit
    "record_implicit_event", "manage_implicit", "implicit_dashboard",
    "QUIZ_STATS_KEY", "quiz_stats_events", "assign_topic",
]

# main.py 挂钩用的转发符号（保持 main.py 的 import 面不变）
QUIZ_STATS_KEY = _implicit.QUIZ_KV_KEY
quiz_stats_events = _implicit.quiz_stats_events
assign_topic = _implicit.assign_topic
