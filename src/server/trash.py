"""回收站（2026-10-07）：会话删除先整体快照进站，保留期内可恢复。

设计拍板（与当日日志「文件清单」节的声明一致）：
- 粒度＝会话（画布）。单删与清空全部两类入口在动手毁数据前先快照；快照抛
  异常时调用方（删除路由）必须中止删除——「防误删」的前提是删了还能回来，
  宁可让请求 500 也不能不可恢复地丢数据。
- 捕获集＝删除链路真正会抹掉的数据：sessions.json 条目、messages/<sid>.json、
  知识/公式里「本会话是唯一归属」的条目（共享条目只会被摘除归属而存活，
  见 knowledge._delete_items_by_session）、kv/<sid>.json（探索网快照：
  graph:/harness_history:/graph_history: 拆分键，storage._KV_SESSION_PREFIXES）、
  socratic: 状态键、quiz 统计与题库里本会话的条目（这几样由前端在删除返回后
  才清 kv，捕获点在 DELETE /api/sessions/{sid} 内、早于前端清理，所以还在）。
- 刻意不捕获：滚动记忆（kv 派生键，有代次失效机制，恢复后按消息自动重建）、
  continent_edges（跨会话投影，知识大陆会按恢复后的知识重新投影）。
- 目录布局：data/users/<账号>/trash/<sid>/，meta.json 最后落盘＝条目完整性
  标志（列表/恢复/彻底删除只认有 meta 的目录，半写入的孤儿目录不会被列出，
  且过期后会被过期清理顺手扫掉）。
- purgeAt 在入站时刻按当时保留天数算死；之后改保留天数只影响以后入站的
  条目（面板文案如实标注）。列表与启动时惰性清过期。
- 保留天数 0＝关闭回收站：capture 直接返回 False，删除走原链路（不留任何
  快照）；确认弹窗文案在前端按本地缓存的保留天数随之变化。

清空单画布消息（2026-10-07 T182）：清空与整删共用「先快照后毁数据」的纪律，
但粒度不同——清空后画布条目本身保留，捕获集＝清空链路真正会抹掉的数据
（kind="messages"）：消息、独占知识/公式、kv 拆分文件里的 graph: 键（清空链路
经 DELETE /api/kv/graph:<sid> 抹掉它；harness_history: 等 Φ 对话随画布存活，
不捕）、socratic: 状态、quiz 统计与题库条目——不含 session.json。目录名
<sid>__m<毫秒>：同一画布可多次清空、清空后又整删（整删条目仍用裸 sid），各次
快照互不覆盖；meta.id 仍是画布 id，list_items 附 key＝目录名（接口寻址用，
整删条目 key==id）。恢复口径（_restore_cleared_messages）：画布必须还活着
——整删了就先恢复对应的整画布条目再恢复消息；且画布当前无新消息（有新消息
＝活的优先，整体拒绝防覆盖）；名单条目绝不写回，其余回填与整删同款
setdefault「活的优先」。

账号级墓碑（2026-10-07 删账号回收站化，与当日日志「文件清单」节拍板一致）：
- 删除非 default 账号＝整个账号目录（含它自己的 trash/ 子目录）mv 进
  data/users/_trash/<id>_<删除时间戳>/，注册表先除名、移目录失败则按快照
  回滚注册表——「宁可 500 不可丢数据」同款纪律。
- meta.json 最后落盘＝完整性标志（同 capture_session）；entry 字段快照删除
  时刻的注册表条目，恢复时原样重登记（昵称/allowBrowse/createdAt 全还原，
  账号 id 不变——localStorage 前缀命名空间天然对齐，数据无缝复活）。
- purgeAt 入站时刻按发起删除的当前账号保留天数算死（路由层传；curl 直调
  回落目标账号自身设置，再回默认 7）。保留 0 天＝回收站关闭：不建墓碑，
  删除即彻底清除（与画布同口径，purge_account_data）。
- 「清空回收站」只清画布条目不清账号墓碑——一键抹掉整个账号是墓碑机制
  本身要防的事，逐条彻底删除才有。
- 恢复前防御性检查目标目录不存在（另一浏览器还开着已删账号的页面可能让
  ensure 复活空目录，见 accounts.forget_ensured）；恢复失败自动把目录放回
  墓碑区，可重试。
"""

import json
import logging
import re
import shutil
import time
from pathlib import Path

from server import accounts, context, documents, profile, storage

logger = logging.getLogger(__name__)

TRASH_DIR_NAME = "trash"
_META_NAME = "meta.json"

# 与 storage._SESSION_ID_RE 同款白名单：item id / 会话形态变体都要拼文件路径，
# 杜绝路径分隔符与 Windows 反斜杠穿越
_ITEM_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")

# quiz 全局 kv 键（与前端 QUIZ_STATS_KEY / phymathia_quiz_bank 一字对应）
QUIZ_STATS_KV_KEY = "phymathia_quiz_stats"
QUIZ_BANK_KV_KEY = "phymathia_quiz_bank"

_DAY_MS = 86_400_000


class TrashConflictError(Exception):
    """恢复目标会话 id 已被现存会话占用（随机 id 下实际几乎不可达，防御位）。"""


def trash_root(paths: accounts.AccountPaths) -> Path:
    return paths.root / TRASH_DIR_NAME


def retention_days(account: str) -> int:
    return accounts.get_trash_retention(account)


def set_retention_days(account: str, days) -> int:
    entry = accounts.set_trash_retention(account, days)
    return int(entry.get("trashRetentionDays"))


def _resync_upload_refs(paths: accounts.AccountPaths, sid: str) -> None:
    """A-9.1：恢复画布后按恢复出的图状态重建该画布附件引用（失败只告警）。"""
    try:
        state = storage.kv_read(f"graph:{sid}", None, paths.account)
        if isinstance(state, dict):
            documents.sync_upload_refs_for_graph(paths.account, sid, state)
    except Exception as e:  # noqa: BLE001 - 引用核对是附带收益
        logger.warning(f"trash restore: sync upload refs failed for {sid}: {e}")


# ====== 捕获（删除路由先调这里，失败即中止删除） ======

def capture_session(paths: accounts.AccountPaths, session_id: str, messages_path: Path = None,
                    kind: str = "session") -> bool:
    """把一个会话的现行数据整体快照进回收站。返回是否捕获到东西。

    任何读写异常都向上抛——调用方必须中止删除。本函数只写入 trash 目录，
    不碰任何活数据（删除仍由原链路执行）。

    kind="session"（整删，默认）捕全件套；kind="messages"（清空单画布消息，
    T182）画布条目本身保留，只捕清空链路真正会抹掉的数据——不含 session.json。
    """
    if kind not in ("session", "messages"):
        raise ValueError(f"unknown trash capture kind: {kind!r}")
    if retention_days(paths.account) == 0:
        return False  # 保留天数 0：回收站关闭，删除即彻底清除

    sessions = storage._read_json(paths.sessions_path, {})
    entry = sessions.get(session_id)
    match_variants, file_variants = _session_variants(session_id, entry)

    payloads = {}
    if kind == "session" and isinstance(entry, dict):
        payloads["session.json"] = entry

    if messages_path is None:
        try:
            messages_path = storage._get_messages_path(session_id, paths.account)
        except ValueError:
            messages_path = None
    if messages_path is not None and messages_path.exists():
        payloads["messages.json"] = storage._read_json(messages_path, [])

    knowledge = _sole_owner_items(paths.knowledge_path, match_variants)
    if knowledge:
        payloads["knowledge.json"] = knowledge
    formulas = _sole_owner_items(paths.formulas_path, match_variants)
    if formulas:
        payloads["formulas.json"] = formulas

    # 探索网快照按会话形态变体逐文件捕（graph:sess_xxx 与 graph:phymathia_xxx
    # 落在不同拆分文件），文件名带 kv__ 前缀、恢复时各回各的拆分文件
    for variant in sorted(file_variants):
        snap = paths.kv_dir / f"{variant}.json"
        if not snap.exists():
            continue
        kv_data = storage._read_json(snap, {})
        if kind == "messages":
            # 清空链路只经 DELETE /api/kv/graph:<sid> 抹 graph: 键；同一拆分文件里
            # 的 harness_history: 等 Φ 对话随画布存活，不捕不还
            kv_data = {k: v for k, v in kv_data.items() if str(k).startswith("graph:")}
            if not kv_data:
                continue
        payloads[f"kv__{variant}.json"] = kv_data

    socratic = context.snapshot_socratic_state(sorted(match_variants), paths.account)
    if socratic:
        payloads["socratic.json"] = socratic

    quiz = _capture_quiz(paths, match_variants)
    if quiz.get("stats"):
        payloads["quiz_stats.json"] = quiz["stats"]
    if quiz.get("bank"):
        payloads["quiz_bank.json"] = quiz["bank"]

    if not payloads:
        return False

    now = int(time.time() * 1000)
    days = retention_days(paths.account)
    if kind == "messages":
        # 目录名带毫秒时刻：同一画布可多次清空、清空后又整删（整删条目仍用裸
        # sid），各次快照互不覆盖；meta.id 仍是画布 id，list_items 附 key＝目录名
        item_dir = trash_root(paths) / f"{session_id}__m{now}"
    else:
        item_dir = trash_root(paths) / session_id
    # 556：复用同名目录（整删条目用裸 sid，可撞上删除链中止留下的半态残留）先
    # 把旧内容整体清掉再重建——修前按名逐个覆盖 payload，本轮捕不到的数据保留
    # 上一轮的旧文件（比如两次删除之间用户已清掉的知识），恢复时 setdefault 合并
    # 把用户已明确清掉的内容复活。旧目录没有 meta 就不是条目（列表/恢复都不认，
    # 超过一天还会被过期清理扫掉），清掉零损失；有 meta 的完整条目只会经恢复/
    # 彻底删除/过期清理移除，正常轮不到这里重建。
    if item_dir.exists():
        shutil.rmtree(item_dir, ignore_errors=True)
    item_dir.mkdir(parents=True, exist_ok=True)
    legacy_msgs = payloads.get("messages.json")
    legacy_msgs = legacy_msgs if isinstance(legacy_msgs, list) else []
    captured_graph = _snapshot_graph_state(payloads, match_variants)
    if captured_graph is not None:
        message_count = len(context.project_graph_state_to_messages(captured_graph, legacy_msgs))
    else:
        message_count = len(legacy_msgs)
    counts = {
        "messages": message_count,
        "knowledge": len(payloads.get("knowledge.json") or {}),
        "formulas": len(payloads.get("formulas.json") or {}),
    }
    for name, payload in payloads.items():
        storage._write_json(item_dir / name, payload)
    # meta 最后写：meta 在＝条目完整（半写入的孤儿目录不会被列出/恢复）
    storage._write_json(item_dir / _META_NAME, {
        "id": session_id,
        "title": (entry or {}).get("title") or "未命名画布",
        "kind": kind,
        "deletedAt": now,
        "purgeAt": now + days * _DAY_MS,
        "retentionDays": days,
        "counts": counts,
    })
    return True


def capture_cleared_messages(paths: accounts.AccountPaths, session_id: str, messages_path: Path = None) -> bool:
    """清空单画布消息（T182）入站：与整删同一纪律——先快照后毁数据、异常即中止。

    调用点在 DELETE /api/sessions/{sid}/messages 内、必须早于前端清理
    （session.js clearChat 已同步重排：服务端清空先行，graph/quiz 的前端清理
    在后），否则快照捕到的已是残骸。返回是否捕获到东西。
    """
    return capture_session(paths, session_id, messages_path=messages_path, kind="messages")


def capture_all(paths: accounts.AccountPaths) -> int:
    """清空全部前逐会话快照；任一失败向上抛（调用方中止清空）。返回入站条数。"""
    sessions = storage._read_json(paths.sessions_path, {})
    captured = 0
    for sid in list(sessions.keys()):
        if capture_session(paths, sid):
            captured += 1
    return captured


def _snapshot_graph_state(payloads: dict, variants: set):
    """从捕获的 kv 快照里找出本会话的 graph 状态（用于消息计数/恢复判断）。"""
    for name, kv in payloads.items():
        if not name.startswith("kv__") or not isinstance(kv, dict):
            continue
        for variant in sorted(variants):
            g = kv.get(f"graph:{variant}")
            if isinstance(g, dict):
                return g
        if isinstance(kv.get("graph"), dict):
            return kv["graph"]
    return None


def _node_identity(node: dict):
    nid = str(node.get("id") or "")
    if nid:
        return ("id", nid)
    ts = node.get("timestamp")
    if ts in (None, "", 0):
        ts = node.get("legacyTimestamp") or node.get("createdAt") or ""
    return ("ts", str(node.get("kind") or ""), str(node.get("role") or ""), str(ts), str(node.get("content") or "")[:120])


def _merge_graph_snapshot(current, snap):
    """恢复图快照：活的优先。当前图键不存在时由外层整份 setdefault 回填；键已存在
    （如后端清空保留了普通画布节点、或用户清空后又编辑了普通节点）时只把快照里的
    fromMessage 消息节点与消息墓碑/覆写合并回去，当前节点与当前消息一律保留。"""
    if not isinstance(current, dict) or not isinstance(snap, dict):
        return current
    merged = dict(current)
    cur_nodes = current.get("customNodes")
    cur_nodes = list(cur_nodes) if isinstance(cur_nodes, list) else []
    seen = {_node_identity(n) for n in cur_nodes if isinstance(n, dict)}
    snap_nodes = snap.get("customNodes")
    additions = []
    if isinstance(snap_nodes, list):
        for n in snap_nodes:
            if not isinstance(n, dict) or not n.get("fromMessage"):
                continue
            ident = _node_identity(n)
            if ident in seen:
                continue
            seen.add(ident)
            additions.append(n)
    if additions:
        merged["customNodes"] = cur_nodes + additions
    for field in ("deletedMessageTimestamps", "harnessNodeOverrides", "harnessDeleted"):
        snap_val = snap.get(field)
        cur_val = current.get(field)
        if isinstance(snap_val, dict):
            combined = dict(cur_val) if isinstance(cur_val, dict) else {}
            changed = False
            for k, v in snap_val.items():
                if k not in combined:
                    combined[k] = v
                    changed = True
            if changed:
                merged[field] = combined
        elif isinstance(snap_val, list):
            combined_list = list(cur_val) if isinstance(cur_val, list) else []
            have = {json.dumps(x, ensure_ascii=False, sort_keys=True) for x in combined_list}
            added = [x for x in snap_val if json.dumps(x, ensure_ascii=False, sort_keys=True) not in have]
            if added:
                merged[field] = combined_list + added
    return merged


def _session_variants(session_id: str, entry) -> tuple:
    """会话的两种标识形态：列表键（sess_xxx）与 sessionId 字段（phymathia_xxx）。

    返回 (匹配集, 文件名安全集)：匹配集含原始值（字符串相等比较，不拼路径），
    文件名安全集只留过白名单的形态（entry.sessionId 来自前端 payload、未经
    服务端校验，绝不能直接拼路径）。
    """
    match = set()
    if isinstance(session_id, str) and session_id:
        match.add(session_id)
    if isinstance(entry, dict):
        raw = str(entry.get("sessionId") or "")
        if raw:
            match.add(raw)
    safe = {v for v in match if _ITEM_ID_RE.match(v)}
    return match, safe


def _sole_owner_items(path: Path, variants: set) -> dict:
    """知识/公式库中「仅归属本会话」的条目（删除时会整条抹掉的那些）。

    共享条目只会被摘除本会话归属而存活，不入站；恢复时按键合并回去，
    键已存在（活数据）一律跳过。归属判定与 knowledge._delete_items_by_session
    同口径：sessionId 字段 ∪ sessionIds 数组。
    """
    data = storage._read_json(path, {})
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, item in data.items():
        if not isinstance(item, dict):
            continue
        sids = {str(s) for s in [item.get("sessionId"), *(item.get("sessionIds") or [])] if s}
        if sids and sids <= set(variants):
            out[key] = item
    return out


def _capture_quiz(paths: accounts.AccountPaths, variants: set) -> dict:
    """检测统计与题库里本会话的条目（全局 kv 键内按 sessionId 归属的子条目）。"""
    # 两键都在 quiz 族拆分文件里（T214），经 kv_read 路由取，别直读主文件
    stats = storage.kv_read(QUIZ_STATS_KV_KEY, account=paths.account)
    bank = storage.kv_read(QUIZ_BANK_KV_KEY, account=paths.account)
    out = {"stats": None, "bank": None}
    if isinstance(stats, dict):
        captured = {"_meta": {}}
        got = False
        for key, val in stats.items():
            if key == "_meta":
                continue
            if isinstance(val, dict) and str(val.get("sessionId") or "") in variants:
                captured[key] = val
                got = True
        meta = stats.get("_meta")
        if isinstance(meta, dict):
            for field in ("wrongQuestions", "openResults"):
                items = meta.get(field)
                if isinstance(items, list):
                    hits = [it for it in items
                            if isinstance(it, dict) and str(it.get("sessionId") or "") in variants]
                    if hits:
                        captured["_meta"][field] = hits
                        got = True
        if got:
            out["stats"] = captured
    if isinstance(bank, dict) and isinstance(bank.get("questions"), list):
        hits = [q for q in bank["questions"]
                if isinstance(q, dict) and str(q.get("sessionId") or "") in variants]
        if hits:
            out["bank"] = {"questions": hits}
    return out


# ====== 列表 / 恢复 / 清除 ======

def list_items(paths: accounts.AccountPaths) -> list:
    """站内条目（新删的在前）；顺手惰性清掉过期条目与超过一天的孤儿目录。"""
    purge_expired(paths)
    root = trash_root(paths)
    if not root.is_dir():
        return []
    items = []
    for child in sorted(root.iterdir()):
        meta = storage._read_json(child / _META_NAME, {}) if child.is_dir() else {}
        if meta.get("id"):
            # 站内寻址键＝目录名：清空消息条目（<sid>__m<毫秒>）≠画布 id，恢复/
            # 彻底删除接口按它寻址。与账号墓碑的 stone 同款「id 是本体、key 寻址」。
            meta["key"] = child.name
            items.append(meta)
    items.sort(key=lambda m: m.get("deletedAt") or 0, reverse=True)
    return items


def restore_item(paths: accounts.AccountPaths, item_id: str) -> str:
    """整条恢复：快照数据写回原位，成功后移除站内条目。返回恢复的会话 id。

    键冲突一律「活的优先」（被删除会话的数据此刻不应存在，setdefault 兜底
    防御重复恢复等异常时序）；整删条目在目标会话 id 还活着时整体拒绝——
    半恢复比不恢复糟。清空消息条目（kind=messages）另有恢复口径，见
    _restore_cleared_messages。
    """
    _validate_item_id(item_id)
    item_dir = trash_root(paths) / item_id
    meta = storage._read_json(item_dir / _META_NAME, {})
    if not meta.get("id"):
        raise KeyError(f"trash item not found: {item_id}")

    if meta.get("kind") == "messages":
        return _restore_cleared_messages(paths, item_id, meta)
    if meta.get("kind") == "knowledge":
        # A-8/L5-43：来源全死且非个人资产的自动知识条目入站（kind="knowledge"）。
        # 不涉会话名单/消息，只把快照里的知识条目回写并除名墓碑（同锁事务顺序）。
        with storage._JSON_LOCK:
            _restore_payload_data(paths, item_dir, item_id)
            shutil.rmtree(item_dir, ignore_errors=True)
        return item_id

    sessions = storage._read_json(paths.sessions_path, {})
    if item_id in sessions:
        raise TrashConflictError(f"会话 {item_id} 已存在，无法恢复")

    p = item_dir / "session.json"
    entry = storage._read_json(p, None) if p.exists() else None
    if isinstance(entry, dict):
        def sess_updater(data):
            data[item_id] = entry
            return data
        storage._mutate_json(paths.sessions_path, sess_updater)

    _restore_payload_data(paths, item_dir, item_id)

    shutil.rmtree(item_dir, ignore_errors=True)
    # T271：整画布复活成功，同步除名墓碑登记——恢复后的画布要能照常收写
    tombstone_unregister(paths, item_id)
    _resync_upload_refs(paths, item_id)
    return item_id


def _restore_payload_data(paths: accounts.AccountPaths, item_dir: Path, sid: str) -> None:
    """把快照里除名单条目外的数据写回原位：消息/知识/公式/探索网/苏格拉底/quiz。

    整删与清空消息两类条目共用；合并一律「活的优先」（setdefault，quiz 元
    列表按 JSON 串去重）。session.json 由调用方按条目种类决定是否写回。
    """
    def _payload(name):
        p = item_dir / name
        return storage._read_json(p, None) if p.exists() else None

    messages = _payload("messages.json")
    knowledge = _payload("knowledge.json") or {}
    formulas = _payload("formulas.json") or {}
    socratic = _payload("socratic.json") or {}
    quiz_stats = _payload("quiz_stats.json")
    quiz_bank = _payload("quiz_bank.json")

    if isinstance(messages, list):
        try:
            msgs_path = storage._get_messages_path(sid, paths.account)
        except ValueError:
            msgs_path = None
        if msgs_path is not None:
            storage._write_json(msgs_path, messages)

    for path, payload in ((paths.knowledge_path, knowledge), (paths.formulas_path, formulas)):
        if not payload:
            continue

        def merge(data, _payload=payload):
            for key, item in _payload.items():
                data.setdefault(key, item)
            return data

        storage._mutate_json(path, merge)

    # 526：回写的独占知识条目除名墓碑（删除时经会话删除链登记过）——不除名的
    # 话恢复条目的删前时间戳会被 POST 合并闸门拒收，改摘要/同步推回都收不进。
    if isinstance(knowledge, dict) and knowledge:
        knowledge_tombstone_unregister(paths, list(knowledge.keys()), strict=False)
    # 537：公式同款除名（会话删除链登记过公式的整删条目）
    if isinstance(formulas, dict) and formulas:
        formula_tombstone_unregister(paths, list(formulas.keys()), strict=False)

    # 探索网快照：kv__<variant>.json 各回各的拆分文件（文件名来自捕获时的白名单形态）
    for p in sorted(item_dir.glob("kv__*.json")):
        variant = p.name[len("kv__"):-len(".json")]
        if not _ITEM_ID_RE.match(variant):
            continue
        snap = storage._read_json(p, {})

        def kv_merge(data, _snap=snap):
            for k, v in _snap.items():
                if k in data and str(k).startswith("graph:"):
                    data[k] = _merge_graph_snapshot(data.get(k), v)
                else:
                    data.setdefault(k, v)
            return data

        storage._mutate_json(paths.kv_dir / f"{variant}.json", kv_merge)

    if socratic:
        def soc_merge(data, _snap=socratic):
            for k, v in _snap.items():
                data.setdefault(k, v)
            return data

        # socratic 族拆分文件（T214）：与 context._socratic_path 同一路由落点
        storage._mutate_json(storage._kv_meta_path("socratic", paths.account), soc_merge)

    # quiz 族拆分文件：统计与题库共居（T214）
    quiz_path = storage._kv_meta_path("quiz", paths.account)

    if isinstance(quiz_stats, dict):
        def stats_merge(data, _snap=quiz_stats):
            cur = data.get(QUIZ_STATS_KV_KEY)
            cur = cur if isinstance(cur, dict) else {}
            merged = dict(cur)
            for k, v in _snap.items():
                if k != "_meta":
                    merged.setdefault(k, v)
            snap_meta = _snap.get("_meta") if isinstance(_snap.get("_meta"), dict) else {}
            meta_cur = dict(cur.get("_meta")) if isinstance(cur.get("_meta"), dict) else {}
            for field in ("wrongQuestions", "openResults"):
                incoming = [it for it in (snap_meta.get(field) or []) if isinstance(it, dict)]
                if not incoming:
                    continue
                existing = [it for it in (meta_cur.get(field) or []) if isinstance(it, dict)]
                seen = {json.dumps(it, ensure_ascii=False, sort_keys=True) for it in existing}
                meta_cur[field] = existing + [it for it in incoming
                                              if json.dumps(it, ensure_ascii=False, sort_keys=True) not in seen]
            merged["_meta"] = meta_cur
            data[QUIZ_STATS_KV_KEY] = merged
            return data

        storage._mutate_json(quiz_path, stats_merge)

    if isinstance(quiz_bank, dict):
        def bank_merge(data, _snap=quiz_bank):
            cur = data.get(QUIZ_BANK_KV_KEY)
            cur = cur if isinstance(cur, dict) else {}
            questions = list(cur.get("questions")) if isinstance(cur.get("questions"), list) else []
            have = {q.get("id") for q in questions if isinstance(q, dict)}
            add = [q for q in (_snap.get("questions") or [])
                   if isinstance(q, dict) and q.get("id") not in have]
            if not add:
                return None  # 无可回填就不重写文件
            cur = dict(cur)
            cur["questions"] = questions + add
            cur["updatedAt"] = int(time.time() * 1000)
            data[QUIZ_BANK_KV_KEY] = cur
            return data

        storage._mutate_json(quiz_path, bank_merge)


def _restore_cleared_messages(paths: accounts.AccountPaths, item_id: str, meta: dict) -> str:
    """恢复「清空单画布消息」条目（T182）：把被清掉的数据回填进还活着的画布。

    两道闸（整体拒绝，半恢复比不恢复糟）：①画布已被整删——先恢复对应的整
    画布条目再来；②画布里已有新消息——活的优先，拒绝恢复防覆盖。名单条目
    绝不写回（画布从未死过）。

    555：两道闸的检查与回填整写收进同一把 _JSON_LOCK（检查-后-行动闭合）——
    修前空检查在锁外、回填的 _write_json 单独拿锁，检查通过后、回填落盘前并发
    POST /messages 推上的新消息会被快照整写覆盖（正是自述口径「活的优先」要防
    的形状）。收进临界区后，并发合并（msgs updater 同持 _JSON_LOCK）要么整体
    赶在检查前（检查看到非空 → 如实 409 拒恢复），要么排队到回填之后（合并在
    回填结果上做 → 新消息与快照共存）；锁内全为纯本地 JSON 操作与站内目录清理
    （独占 _JSON_LOCK 同线程再入安全，且持独占锁期间 _path_lock 共享槽直接放行），持锁时长＝恢复本身耗时。
    """
    sid = _validate_item_id(str(meta.get("id") or ""))
    with storage._JSON_LOCK:
        sessions = storage._read_json(paths.sessions_path, {})
        if sid not in sessions:
            raise TrashConflictError("画布已被删除：请先恢复对应的整画布条目，再恢复这条清空快照")
        try:
            msgs_path = storage._get_messages_path(sid, paths.account)
        except ValueError:
            raise KeyError(f"invalid session id in trash meta: {sid!r}")
        current = storage._read_json(msgs_path, [])
        if isinstance(current, list) and current:
            raise TrashConflictError("画布里已有新消息，恢复会覆盖它们，已中止")
        current_graph = context._load_graph_state(sid, paths.account)
        if isinstance(current_graph, dict):
            projected = context.project_graph_state_to_messages(current_graph, [])
            if projected:
                raise TrashConflictError("画布里已有新消息，恢复会覆盖它们，已中止")
        _restore_payload_data(paths, trash_root(paths) / item_id, sid)
        shutil.rmtree(trash_root(paths) / item_id, ignore_errors=True)
    _resync_upload_refs(paths, sid)
    return sid


def purge_item(paths: accounts.AccountPaths, item_id: str) -> None:
    """彻底删除单条（不可恢复）。条目不存在抛 KeyError（路由层转 404）。"""
    _validate_item_id(item_id)
    item_dir = trash_root(paths) / item_id
    if not (item_dir / _META_NAME).exists():
        raise KeyError(f"trash item not found: {item_id}")
    shutil.rmtree(item_dir, ignore_errors=True)


def empty_trash(paths: accounts.AccountPaths) -> int:
    """清空本账号回收站，返回清除条数。"""
    root = trash_root(paths)
    if not root.is_dir():
        return 0
    purged = 0
    for child in sorted(root.iterdir()):
        if child.is_dir() and (child / _META_NAME).exists():
            shutil.rmtree(child, ignore_errors=True)
            purged += 1
    return purged


def purge_expired(paths: accounts.AccountPaths) -> int:
    """清除 purgeAt 已到的条目；顺带扫掉超过一天的孤儿目录（半写入残留）。"""
    root = trash_root(paths)
    if not root.is_dir():
        return 0
    now = int(time.time() * 1000)
    purged = 0
    for child in sorted(root.iterdir()):
        if not child.is_dir():
            continue
        meta = storage._read_json(child / _META_NAME, {})
        purge_at = meta.get("purgeAt")
        expired = isinstance(purge_at, int) and purge_at > 0 and purge_at <= now
        orphan = not meta.get("id") and _dir_age_ms(child) > _DAY_MS
        if expired or orphan:
            shutil.rmtree(child, ignore_errors=True)
            purged += 1
    return purged


def purge_expired_all() -> int:
    """启动期全账号清理（main.py 模块级调用；单账号失败只告警不拖垮启动）。"""
    total = 0
    seen = set()
    for account in [accounts.DEFAULT_ACCOUNT, *accounts.load_registry().keys()]:
        if account in seen:
            continue
        seen.add(account)
        try:
            total += purge_expired(accounts.resolve_paths(account))
        except Exception as e:  # 清理是附带收益，不许让它拖垮启动
            logger.warning("trash startup purge for %s failed: %s", account, e)
    try:
        total += purge_expired_tombstones()
    except Exception as e:  # 账号墓碑区是全局目录，单独兜底
        logger.warning("account tombstone startup purge failed: %s", e)
    return total


# ====== 已删会话墓碑登记表（2026-10-11 T271：删除「复活」防线，服务端半边） ======
# 背景（当日日志「T271：删掉的画布会复活」节实测取证）：删除链路本身干净，但
# 客户端的「并集合并＋本地独有重传」离线优先策略会把任何一份还活着的旧副本
# （兄弟标签页内存的卸载信标、15 秒同步与删除竞态写回的本地快照）重新推回服
# 务端，而 POST/PUT /api/sessions 原是盲 upsert——画布因此「复活」。本登记表
# 是权威防线：删除（单删/清空全部）把 id 登记进 trash/_deleted_sessions.json
# （id→删除毫秒时刻），名单写接口对登记中的 id 一律拒收；回收站整画布恢复时
# 除名，恢复后照常收写。彻底删除/清空回收站/保留期到期清除都**保留**登记——
# 「已彻底删除」被旧副本复活正是要防的事。登记表是 trash 目录下的一个文件：
# list_items/purge_expired/empty_trash 只认子目录（meta 在才成条目），不会把
# 它当条目列出或清掉；随删账号整体入墓碑区、恢复随账号回来，无需特殊处理。

DELETED_REGISTRY_NAME = "_deleted_sessions.json"

# 登记退役时限：90 天前的墓碑在下次登记时顺手 GC。旧标签页不可能开 90 天，
# 卸载信标复活 90 天前的删除不是真实威胁；不放 GC 登记表会无限膨胀（每轮
# /api/sessions/deleted-ids 都要全量下发）。
_TOMBSTONE_TTL_MS = 90 * _DAY_MS


def deleted_registry_path(paths: accounts.AccountPaths) -> Path:
    return trash_root(paths) / DELETED_REGISTRY_NAME


def tombstone_read(paths: accounts.AccountPaths) -> dict:
    """已删会话登记表（id→删除毫秒时刻）。脏值逐项剔除、缺失回落空表。

    只读不主动加锁——名单写接口在 updater（已持 _JSON_LOCK）里调它，与登记
    写天然串行；GET deleted-ids 在锁外调，读到片刻旧的登记无碍（前端清理是
    收敛性的，下一轮同步还会拉）。
    """
    data = storage._read_json(deleted_registry_path(paths), {})
    if not isinstance(data, dict):
        return {}
    out = {}
    for k, v in data.items():
        if isinstance(k, str) and _ITEM_ID_RE.match(k) and isinstance(v, (int, float)) and v > 0:
            out[k] = int(v)
    return out


def tombstone_register(paths: accounts.AccountPaths, session_ids, at_ms: int = None) -> None:
    """登记已删会话（删除/清空全部路由在 sessions.json 的 updater 内调用——
    同持全局锁，杜绝「POST 读登记表→删除登记→POST 写名单」的竞窗）。"""
    ids = [s for s in (session_ids or []) if isinstance(s, str) and _ITEM_ID_RE.match(s)]
    if not ids:
        return
    now = int(at_ms) if at_ms and int(at_ms) > 0 else int(time.time() * 1000)
    data = tombstone_read(paths)
    for sid in ids:
        data[sid] = now
    cutoff = now - _TOMBSTONE_TTL_MS
    data = {k: v for k, v in data.items() if v >= cutoff}
    trash_root(paths).mkdir(parents=True, exist_ok=True)
    storage._write_json(deleted_registry_path(paths), data)


def tombstone_unregister(paths: accounts.AccountPaths, session_id: str) -> None:
    """回收站整画布恢复成功后除名：恢复的画布要能照常收写（改名/推消息/同步）。

    失败不抛——恢复主体已成功，登记残留只挡这个 id 的后续写入，可由再次
    恢复纠正；向上抛反而会把已成功的恢复报成失败。"""
    try:
        if session_id not in tombstone_read(paths):
            return
        def _drop(data):
            data.pop(session_id, None)
            return data
        storage._mutate_json(deleted_registry_path(paths), _drop)
    except Exception as e:
        logger.warning("tombstone unregister %s failed: %s", session_id, e)


# ====== 参数化墓碑登记表原语（H-3，2026-12-31 步骤 09）======
# 会话/知识/公式三张墓碑表（_deleted_sessions/_deleted_knowledge/_deleted_formulas）
# 结构完全相同：{id: 删除毫秒时刻}，90 天 TTL、id 白名单、丢失回落空表。此前三
# 处各抄一份读写注册/除名逻辑，改一处漏一处就会「已删的又复活」；现统一收口到
# 这三个原语，三张表各自只保留「表名/路径函数」薄壳。返回值/清洗口径与原实现
# 逐字一致（TTL 按真实时钟 GC；客户端上报的时刻钳到不晚于 now）。
def registry_tombstone_read(registry_path: Path) -> dict:
    """已删条目登记表（id→删除毫秒时刻）。脏值逐项剔除、缺失回落空表。"""
    data = storage._read_json(registry_path, {})
    if not isinstance(data, dict):
        return {}
    out = {}
    for k, v in data.items():
        if isinstance(k, str) and _ITEM_ID_RE.match(k) and isinstance(v, (int, float)) and v > 0:
            out[k] = int(v)
    return out


def registry_tombstone_register(registry_path: Path, item_ids, at_ms: int = None) -> dict:
    """登记已删条目，返回登记后的整表（调用方免二次读）。

    item_ids 收列表（统一记 at_ms/now）或 {id: 删除时刻} 映射（客户端上报的
    逐条时刻，钳到不晚于 now 防未来时钟）。TTL 清理按真实时钟，过期登记当场
    剔除。调用方应在同一条写路径的锁内调用（与删除/合并同锁）。"""
    now = int(at_ms) if at_ms and int(at_ms) > 0 else int(time.time() * 1000)
    if isinstance(item_ids, dict):
        marks = {}
        for k, v in item_ids.items():
            if not isinstance(k, str) or not _ITEM_ID_RE.match(k):
                continue
            try:
                ts = int(v)
            except (TypeError, ValueError):
                ts = now
            marks[k] = min(ts, now) if ts > 0 else now
    else:
        marks = {s: now for s in (item_ids or [])
                 if isinstance(s, str) and _ITEM_ID_RE.match(s)}
    if not marks:
        return registry_tombstone_read(registry_path)
    data = registry_tombstone_read(registry_path)
    data.update(marks)
    cutoff = int(time.time() * 1000) - _TOMBSTONE_TTL_MS
    data = {k: v for k, v in data.items() if v >= cutoff}
    registry_path.parent.mkdir(parents=True, exist_ok=True)
    storage._write_json(registry_path, data)
    return data


def registry_tombstone_unregister(registry_path: Path, item_ids, *, strict: bool = True) -> None:
    """按条目除名（回收站恢复/显式撤销删除时用）。

    strict=True（默认）：失败向上抛、不吞——调用方（restore 路由）必须知道
    「墓碑没除名」这个事实，否则后续回写会被闸门静默拒收（L5-44）；调用方
    把异常转成失败回执。strict=False：仅告警（兼容旧「恢复主体已成功不因
    除名失败把恢复报错」的调用方，保留给会话整画布恢复）。"""
    ids = [s for s in (item_ids or []) if isinstance(s, str) and _ITEM_ID_RE.match(s)]
    if not ids:
        return
    try:
        def _drop(data):
            if isinstance(data, dict):
                for sid in ids:
                    data.pop(sid, None)
            return data
        storage._mutate_json(registry_path, _drop)
    except Exception as e:
        logger.warning("tombstone unregister failed (%s): %s", registry_path.name, e)
        if strict:
            raise


# ====== 知识条目墓碑（526，2026-11-21：知识删除跨标签页传播） ======
# 与会话墓碑（T271）同一套纪律：DELETE 时刻登记 id→删除毫秒；POST 合并时
# 「updatedAt（缺省回退 createdAt，知识条目历来讲 createdAt）≤ 删除时刻」的
# 删前旧副本拒收不重建；登记/除名一律在 knowledge.json 的 updater 内调用
# （同持全局 _JSON_LOCK，杜绝「读表→删除登记→POST 合并」竞窗）。
# 复活防线客户端半边：GET /api/knowledge/deleted-ids 供前端 15 秒同步清本地残留。

KNOWLEDGE_DELETED_REGISTRY_NAME = "_deleted_knowledge.json"


def knowledge_deleted_registry_path(paths: accounts.AccountPaths) -> Path:
    return trash_root(paths) / KNOWLEDGE_DELETED_REGISTRY_NAME


def knowledge_tombstone_read(paths: accounts.AccountPaths) -> dict:
    """已删知识条目登记表（id→删除毫秒时刻）。"""
    return registry_tombstone_read(knowledge_deleted_registry_path(paths))


def knowledge_tombstone_register(paths: accounts.AccountPaths, item_ids, at_ms: int = None) -> dict:
    """登记已删知识条目，返回登记后的整表（调用方免二次读）。"""
    return registry_tombstone_register(knowledge_deleted_registry_path(paths), item_ids, at_ms)


def knowledge_tombstone_unregister(paths: accounts.AccountPaths, item_ids, *, strict: bool = True) -> None:
    """回收站恢复/撤销删除时按条目除名；失败默认上抛不吞（L5-44）。"""
    registry_tombstone_unregister(knowledge_deleted_registry_path(paths), item_ids, strict=strict)


# ====== 公式条目墓碑（537，2026-11-21：公式删除跨标签页传播，仿 526 知识墓碑） ======
# 同一套纪律：DELETE 时刻登记 id→删除毫秒；POST 合并时「createdAt ≤ 删除时刻」的
# 删前旧副本拒收不重建（公式无 updatedAt，时间戳只讲 createdAt）；登记/除名一律在
# formulas.json 的 updater 内调用（同持全局 _JSON_LOCK，杜绝竞窗）。复活防线的
# 客户端半边：GET /api/formulas/deleted-ids 供前端清本地残留（loadFormulas 的
# 「保留本地有而服务端没有的」离线收藏兜底会让兄弟标签页的残留副本一直活着）。

FORMULAS_DELETED_REGISTRY_NAME = "_deleted_formulas.json"


def formulas_deleted_registry_path(paths: accounts.AccountPaths) -> Path:
    return trash_root(paths) / FORMULAS_DELETED_REGISTRY_NAME


def formula_tombstone_read(paths: accounts.AccountPaths) -> dict:
    """已删公式条目登记表（id→删除毫秒时刻）。"""
    return registry_tombstone_read(formulas_deleted_registry_path(paths))


def formula_tombstone_register(paths: accounts.AccountPaths, item_ids, at_ms: int = None) -> dict:
    """登记已删公式条目，返回登记后的整表（调用方免二次读）。"""
    return registry_tombstone_register(formulas_deleted_registry_path(paths), item_ids, at_ms)


def formula_tombstone_unregister(paths: accounts.AccountPaths, item_ids, *, strict: bool = True) -> None:
    """回收站恢复/撤销删除时按条目除名；失败默认上抛不吞（L5-44）。"""
    registry_tombstone_unregister(formulas_deleted_registry_path(paths), item_ids, strict=strict)


def capture_knowledge_items(paths: accounts.AccountPaths, items: dict, reason: str = "source_gone") -> bool:
    """把「来源全死且非个人资产」的自动知识条目移入带保留期的回收站（A-8/L5-43）。

    与画布回收站同目录纪律：条目目录带 meta.json 才算完整条目；恢复走
    `restore_item` 的 kind="knowledge" 分支（回写 knowledge.json + 除墓碑）。
    保留天数 0（回收站关闭）时返回 False——此时调用方按「直接删除」处理。
    目录名用 `k_orphan_<毫秒>`：非会话 id，不会与画布条目目录冲突。"""
    if not isinstance(items, dict) or not items:
        return False
    days = retention_days(paths.account)
    if days == 0:
        return False
    now = int(time.time() * 1000)
    item_key = f"k_orphan_{now}"
    item_dir = trash_root(paths) / item_key
    n = 1
    while item_dir.exists():
        n += 1
        item_key = f"k_orphan_{now}_{n}"
        item_dir = trash_root(paths) / item_key
    item_dir.mkdir(parents=True, exist_ok=True)
    storage._write_json(item_dir / "knowledge.json", items)
    storage._write_json(item_dir / _META_NAME, {
        "id": item_key,
        "title": "来源已删除的自动知识条目",
        "kind": "knowledge",
        "reason": reason,
        "deletedAt": now,
        "purgeAt": now + days * _DAY_MS,
        "retentionDays": days,
        "counts": {"messages": 0, "knowledge": len(items), "formulas": 0},
    })
    return True


# ====== 账号级墓碑（删账号回收站化：整个账号目录暂存，保留期内可恢复） ======

ACCOUNT_TRASH_DIR_NAME = "_trash"


class AccountRollbackError(RuntimeError):
    """账号入墓后 meta 落盘失败、移回原位的回滚也失败（数据滞留回收站区）。

    552 窗口一的灾难分支：普通失败已在 capture_account 内逆序回滚（目录移回
    原位再抛，调用方文案「原账号未受影响」属实）；唯独回滚本身也失败时数据
    停在无 meta 的孤儿墓碑里（1 天后会被孤儿规则清除）——独立异常类型让删除
    路由把这种「没能恢复原状」的失败与普通失败区分开，按实际状态出文案。
    """


def account_tombstone_dir() -> Path:
    """账号墓碑区：data/users/_trash/（全局一处，不分账号——删除的是账号本身）。"""
    return accounts.users_dir() / ACCOUNT_TRASH_DIR_NAME


def tombstone_account_ids() -> set:
    """墓碑区现存账号 id 集合（只读扫描 meta，不触发过期清理等副作用）。

    建账号重摇 id 用（main.py）：撞墓碑 id 时目录建不起来（墓碑目录占名），
    请求又被「已删账号」闸门 404，只能换号；半写入孤儿（无 meta.id）不算。
    """
    root = account_tombstone_dir()
    if not root.is_dir():
        return set()
    ids = set()
    for child in root.iterdir():
        if not child.is_dir():
            continue
        meta = storage._read_json(child / _META_NAME, {})
        if meta.get("kind") == "account" and meta.get("id"):
            ids.add(str(meta["id"]))
    return ids


def capture_account(account: str, entry: dict, days: int) -> str | None:
    """删除账号：整个账号目录移入墓碑区，meta.json 最后落盘。返回墓碑目录名。

    调用方（session_routes 删除路由）已先做注册表除名；本函数抛异常时由调用方
    restore_entry 回滚。账号目录不存在（从未产生数据）→ 不建墓碑返回 None。
    """
    account = accounts.validate_account_id(account)
    if account == accounts.DEFAULT_ACCOUNT:
        raise ValueError("default 账号不可删除")
    root = accounts.users_dir() / account
    if not root.exists():
        return None
    try:
        days = max(0, int(days))
    except (TypeError, ValueError):
        days = accounts.TRASH_RETENTION_DEFAULT_DAYS
    stone_dir = account_tombstone_dir() / f"{account}_{int(time.time() * 1000)}"
    stone_dir.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(root), str(stone_dir))
    now = int(time.time() * 1000)
    # meta 最后写：meta 在＝墓碑完整（同 capture_session 的完整性标志口径）
    try:
        storage._write_json(stone_dir / _META_NAME, {
            "id": account,
            "name": (entry or {}).get("name") or account,
            "kind": "account",
            "deletedAt": now,
            "purgeAt": now + days * _DAY_MS,
            "retentionDays": days,
            "entry": entry or {},
        })
    except Exception:
        # 552 窗口一：move 成功后 meta 落盘失败＝无 meta 孤儿墓碑——列表/恢复都
        # 不认它，1 天后被孤儿规则连账号数据整目录 rmtree，而调用方已 restore_entry
        # 把账号登记回去，成了「有登记没数据」的幽灵空账号。失败链逆序回滚：把
        # 目录移回原位再抛，调用方的「原账号未受影响」才属实（_write_json 原子写，
        # meta 不会半截残留；防御性 unlink 只兜 tmp 清理也失败的极端）。
        try:
            (stone_dir / _META_NAME).unlink(missing_ok=True)
        except OSError:
            pass
        try:
            shutil.move(str(stone_dir), str(root))
        except Exception as back_exc:
            raise AccountRollbackError(
                f"账号 {account} 目录已移入回收站但 meta 落盘失败，移回原位也失败，"
                f"数据滞留回收站区 {stone_dir.name}，请人工处理（{back_exc}）"
            ) from back_exc
        raise
    return stone_dir.name


def purge_account_data(account: str) -> None:
    """保留天数 0（回收站关闭）时的删账号＝彻底清除，不留墓碑（与画布同口径）。
    仅在注册表已除名后由删除路由调用。"""
    account = accounts.validate_account_id(account)
    if account == accounts.DEFAULT_ACCOUNT:
        raise ValueError("default 账号不可删除")
    root = accounts.users_dir() / account
    if root.exists():
        shutil.rmtree(root, ignore_errors=True)


def list_account_tombstones() -> list:
    """墓碑条目（新删的在前）；顺手惰性清过期墓碑与孤儿目录。stone＝墓碑目录名
    （恢复/彻底删除接口用它；meta.id 是账号 id，二者在目录名里以时间戳区分）。"""
    purge_expired_tombstones()
    root = account_tombstone_dir()
    if not root.is_dir():
        return []
    items = []
    for child in sorted(root.iterdir()):
        meta = storage._read_json(child / _META_NAME, {}) if child.is_dir() else {}
        if meta.get("id") and meta.get("kind") == "account":
            meta["stone"] = child.name
            items.append(meta)
    items.sort(key=lambda m: m.get("deletedAt") or 0, reverse=True)
    return items


def restore_account_tombstone(stone_id: str) -> str:
    """墓碑恢复：账号目录移回原位 + 注册表按快照原样重登记。返回账号 id。

    防御性检查目标目录不存在与注册表无同 id 条目（同 id 目录还在＝同号冲突；
    同 id 账号已新建＝restore_entry/register_account 会静默覆盖它的注册表条
    目）；注册表登记失败时把目录放回墓碑区（可重试），不让账号落在「有数据
    没登记」的半态。
    """
    _validate_item_id(stone_id)
    stone_dir = account_tombstone_dir() / stone_id
    meta = storage._read_json(stone_dir / _META_NAME, {})
    account = accounts.validate_account_id(meta.get("id"))
    if not meta.get("id") or account != meta.get("id") or account == accounts.DEFAULT_ACCOUNT:
        # meta 缺失＝半写入孤儿（列表/恢复本就不该看到）；id 消毒变形或指向
        # default 都不该发生——发生即拒绝，绝不把墓碑数据恢复成别人的账号
        raise KeyError(f"account tombstone not found: {stone_id}")
    target = accounts.users_dir() / account
    if target.exists():
        raise TrashConflictError(f"账号 {account} 已存在（同 id 目录还在），无法恢复")
    if account in accounts.load_registry():
        # 同 id 账号已新建（目录可以不在，注册表条目才是账号存在的判据）：
        # 继续恢复会让 restore_entry/register_account 静默覆盖它的条目，整体拒
        raise TrashConflictError(f"账号 {account} 已存在（同 id 注册表条目还在），无法恢复")
    shutil.move(str(stone_dir), str(target))
    entry = meta.get("entry")
    try:
        if isinstance(entry, dict) and entry.get("id"):
            accounts.restore_entry(entry)
        else:
            accounts.register_account(account, name=meta.get("name"))
    except Exception:
        shutil.move(str(target), str(stone_dir))
        raise
    return account


def _devices_still_in_use(exclude_account: str = None, exclude_stone: str = None) -> set:
    """仍被需要的画像设备键保护集：注册表全部条目 + 墓碑区其余 meta.entry。

    只读扫描，不触发 purge_expired_tombstones 等手段的副作用（清理另行调度）；
    exclude_* 排除正在彻底清除的那个账号/墓碑——它的设备不该保护自己（注册表
    除名失败或 rmtree 失败时也要删得干净）。
    """
    keep = set()
    for account, entry in accounts.load_registry().items():
        if account == exclude_account:
            continue
        keep.update(d for d in ((entry or {}).get("devices") or []) if isinstance(d, str) and d)
    root = account_tombstone_dir()
    if root.is_dir():
        for child in root.iterdir():
            if not child.is_dir() or child.name == exclude_stone:
                continue
            meta = storage._read_json(child / _META_NAME, {})
            entry = meta.get("entry")
            if meta.get("kind") != "account" or not isinstance(entry, dict):
                continue
            keep.update(d for d in (entry.get("devices") or []) if isinstance(d, str) and d)
    return keep


def purge_bound_profiles(entry: dict, exclude_stone: str = None) -> int:
    """彻底清除账号时连画像一起删（T184）。

    主存储画像在账号目录内（`data/users/<account>/profile.json` 及 `profile.eval.jsonl`）：
    正常墓碑流程已随账号目录整体移入墓碑区并随 rmtree 删除；本函数仍显式清理账号目录内
    残留画像文件（如保留天数 0 的即删路径在 rmtree 前调用、或直接单测调用），确保无幽灵画像。
    旧版 `data/profiles/<stem>.json` 遗留文件保留共享设备保护（T188：仍被其它注册表账号
    或未到期墓碑引用的旧文件跳过）。
    """
    entry = entry if isinstance(entry, dict) else {}
    removed = 0
    acc_id = entry.get("id")
    if isinstance(acc_id, str) and accounts.is_valid_account_id(acc_id):
        acc_root = accounts.resolve_paths(acc_id).root
        for p in (acc_root / "profile.json", acc_root / "profile.eval.jsonl"):
            try:
                if p.exists():
                    p.unlink()
                    removed += 1
            except OSError:
                pass
    # 旧版按 device 折叠的文件：共享设备保护（仍被其它账号/墓碑绑定则跳过）
    devices = [d for d in (entry.get("devices") or []) if isinstance(d, str) and d]
    keep = _devices_still_in_use(exclude_account=entry.get("id"),
                                 exclude_stone=exclude_stone)
    legacy_dir = profile._legacy_profiles_dir()
    for dev in devices:
        if dev in keep:
            continue
        stems = {dev, profile.device_key(dev)}
        for stem in stems:
            for suffix in (".json", ".eval.jsonl"):
                p = legacy_dir / (stem + suffix)
                try:
                    if p.exists():
                        p.unlink()
                        removed += 1
                except OSError:
                    pass
    return removed


def purge_account_tombstone(stone_id: str) -> None:
    """彻底删除一个墓碑（该账号全部数据不可恢复）。不存在抛 KeyError（路由层 404）。"""
    _validate_item_id(stone_id)
    stone_dir = account_tombstone_dir() / stone_id
    if not (stone_dir / _META_NAME).exists():
        raise KeyError(f"account tombstone not found: {stone_id}")
    meta = storage._read_json(stone_dir / _META_NAME, {})
    shutil.rmtree(stone_dir, ignore_errors=True)
    # 账号目录画像已随 rmtree 删除；顺带清理遗留 data/profiles 旧文件（共享设备保护）
    purge_bound_profiles(meta.get("entry") or {}, exclude_stone=stone_id)


def purge_expired_tombstones() -> int:
    """清除 purgeAt 已到的账号墓碑；顺带扫掉超过一天的孤儿目录（半写入残留）。
    挂在 purge_expired_all 的启动期清理里，list_account_tombstones 惰性兜底。"""
    root = account_tombstone_dir()
    if not root.is_dir():
        return 0
    now = int(time.time() * 1000)
    purged = 0
    for child in sorted(root.iterdir()):
        if not child.is_dir():
            continue
        meta = storage._read_json(child / _META_NAME, {})
        purge_at = meta.get("purgeAt")
        expired = isinstance(purge_at, int) and purge_at > 0 and purge_at <= now
        orphan = not meta.get("id") and _dir_age_ms(child) > _DAY_MS
        if expired or orphan:
            shutil.rmtree(child, ignore_errors=True)
            if expired and isinstance(meta.get("entry"), dict):
                # 到期墓碑同款：遗留旧画像清理（共享设备保护按「除这个之外」算）
                purge_bound_profiles(meta["entry"], exclude_stone=child.name)
            purged += 1
    return purged


def _dir_age_ms(path: Path) -> float:
    try:
        return max(0.0, (time.time() - path.stat().st_mtime) * 1000)
    except OSError:
        return 0.0


def _validate_item_id(item_id: str) -> str:
    """item id 直接拼 trash 目录名，白名单外一律 KeyError（路由层 404，不泄露合法性）。"""
    if not isinstance(item_id, str) or not _ITEM_ID_RE.match(item_id) or len(item_id) > 128:
        raise KeyError(f"invalid trash item id: {item_id!r}")
    return item_id
