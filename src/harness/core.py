"""Pure graph snapshot and operation handling.

This module intentionally has no dependency on PhyMathia UI code. It works
with a small semantic graph contract so the harness can be reused elsewhere.
"""

from __future__ import annotations

import copy
import json
import logging
import re
import time
from typing import Any, Dict, Iterable, List, Optional

from .registry import (
    ALLOWED_CREATE_KINDS,
    ALLOWED_MODULE_KEYS,
    ALLOWED_NODE_KINDS,
)
from .recipes import (
    RECIPE_DESC_MAX,
    RECIPE_MAX_INPUTS,
    RECIPE_NAME_MAX,
    RECIPE_PORT_LABEL_MAX,
    normalize_recipe_input,
    validate_recipe,
)

logger = logging.getLogger(__name__)

# 节点类型白名单的单一数据源见 harness/registry.py（前端投影 src/static/js/graph-recipes.js），
# 两侧由 tests/test_registry_consistency.py 对拍守护，改任何一侧先同步另一侧。

# M2（P0-A 检测闭环）：随快照进提示词的检测侧薄弱点条数上限（当前会话 Top3）
QUIZ_WEAK_LIMIT = 3
# 大陆计划 v3（Φ 摆渡）：随快照进提示词的跨画布共享点条数上限
CONTINENT_SHARED_LIMIT = 4

ALLOWED_OPERATIONS = {
    "create_node",
    "update_node",
    "delete_node",
    "add_edge",
    "remove_edge",
    "update_edge",
    "create_eval_node",
    # 节点配方 P3（创造模式）：配方库操作，不改图元素——校验器挡非法 payload，
    # 实际落库在前端配方层（localStorage＋服务端镜像），build_next_snapshot 只做校验与透传
    "create_recipe",
    "update_recipe",
    "delete_recipe",
}

UPDATEABLE_NODE_FIELDS = {"label", "content", "formula", "status"}
UPDATEABLE_EDGE_FIELDS = {"relation", "label"}

class _InverseOperations(list):
    """In-process capability for deterministic undo; JSON/model ops cannot set it."""


def make_inverse_operations(operations: Any = ()) -> list:
    """把逆操作批次包装为受信任能力对象（公开工厂，避免跨模块直接使用私有类）。"""
    return _InverseOperations(operations)


class UndoRestoreError(ValueError):
    """A recorded change cannot be restored without guessing missing data."""

MAX_NODE_CONTENT_LENGTH = 1200
# 新建节点只允许占位内容（正文由内容生成流程填充）
MAX_CREATED_NODE_CONTENT = 80
MAX_OPERATIONS = 80

# 大图守护：超过阈值时压缩非焦点节点，超过硬阈值直接拒绝
MAX_SNAPSHOT_CHARS = 40000
MAX_SNAPSHOT_HARD_CHARS = 60000
NON_FOCUS_CONTENT_CHARS = 120


def _text(value: Any, default: str = "") -> str:
    if value is None:
        return default
    return str(value).strip()


def _bool(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    return str(value).lower() in {"1", "true", "yes", "y", "on"}


def _edge_key(from_id: str, to_id: str, from_port: str = "out-0", to_port: str = "in-0") -> str:
    return f"{from_id}:{from_port}->{to_id}:{to_port}"


def _label_list(raw: Any) -> List[str]:
    """T319：具名输入口名清单清洗（快照节点条目 inputs / user_recipes inputs 共用）。

    只收非空字符串标签，逐条截到配方端口名上限、总数截到配方输入口上限——
    与 recipes.py 的 normalize/validate 口径一致，超限垃圾静默剥除。
    """
    if not isinstance(raw, list):
        return []
    result: List[str] = []
    for item in raw:
        label = str(item or "").strip()[:RECIPE_PORT_LABEL_MAX]
        if label:
            result.append(label)
        if len(result) >= RECIPE_MAX_INPUTS:
            break
    return result


def normalize_node(node: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(node, dict):
        return None
    node_id = _text(node.get("id") or node.get("node_id"))
    if not node_id:
        return None
    kind = _text(node.get("kind"), "note")
    if kind == "knowledge":
        # 2026-10-23 知识点节点退役：旧快照里的知识卡片按「我的理解」读，
        # 与前端 materializeCustom 的同名迁移口径一致（该 kind 本身已不合法）
        kind = "human_note"
    if kind not in ALLOWED_NODE_KINDS:
        kind = "note"
    label = _text(node.get("label") or node.get("title") or node.get("name"))
    content = _text(node.get("content") or node.get("summary"))[:MAX_NODE_CONTENT_LENGTH]
    formula = _text(node.get("formula"))[:500]
    normalized: Dict[str, Any] = {
        "id": node_id,
        "kind": kind,
        "label": label,
        "content": content,
        "formula": formula,
        "module_key": _text(node.get("module_key") or node.get("moduleKey")),
        "manual": _bool(node.get("manual")),
        "target_node_id": _text(node.get("target_node_id") or node.get("targetNodeId")),
        "target_label": _text(node.get("target_label") or node.get("targetLabel")),
        "suggestion": _text(node.get("suggestion")),
        "priority": _text(node.get("priority"), "medium"),
        "status": _text(node.get("status")),
        "read_only": _bool(node.get("read_only") or node.get("readOnly")),
    }
    # T319：配方节点的具名输入口名（提示词参考字段，非图元素）必须穿过归一化——
    # 与 quiz_weak 同理，前端注入了、这里一白名单就剥，提示词永远看不到。非空才带。
    inputs = _label_list(node.get("inputs"))
    if inputs:
        normalized["inputs"] = inputs
    return normalized


def normalize_edge(edge: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(edge, dict):
        return None
    from_id = _text(edge.get("from") or edge.get("source"))
    to_id = _text(edge.get("to") or edge.get("target"))
    if not from_id or not to_id:
        return None
    from_port = _text(edge.get("fromPort") or edge.get("from_port"), "out-0")
    to_port = _text(edge.get("toPort") or edge.get("to_port"), "in-0")
    key = _text(edge.get("key") or edge.get("edge_key") or _edge_key(from_id, to_id, from_port, to_port))
    return {
        "key": key,
        "from": from_id,
        "to": to_id,
        "fromPort": from_port,
        "toPort": to_port,
        "relation": _text(edge.get("relation")),
        "label": _text(edge.get("label")),
        "custom": _bool(edge.get("custom")),
    }


def normalize_snapshot(snapshot: Any) -> Dict[str, Any]:
    if not isinstance(snapshot, dict):
        snapshot = {}
    nodes: List[Dict[str, Any]] = []
    seen_node_ids = set()
    for raw_node in snapshot.get("nodes") or []:
        node = normalize_node(raw_node)
        if node and node["id"] not in seen_node_ids:
            seen_node_ids.add(node["id"])
            nodes.append(node)

    edges: List[Dict[str, Any]] = []
    seen_edge_keys = set()
    for raw_edge in snapshot.get("edges") or []:
        edge = normalize_edge(raw_edge)
        if edge and edge["key"] not in seen_edge_keys:
            seen_edge_keys.add(edge["key"])
            edges.append(edge)

    node_ids = {node["id"] for node in nodes}
    edges = [edge for edge in edges if edge["from"] in node_ids and edge["to"] in node_ids]

    normalized: Dict[str, Any] = {"version": 1, "nodes": nodes, "edges": edges}
    # M2（P0-A 检测闭环）：quiz_weak 是检测侧薄弱点（提示词参考字段，不是图元素），
    # 必须原样穿过归一化——否则前端注入了、后端一 normalize 就丢，提示词永远看不到。
    quiz_weak = normalize_quiz_weak(snapshot.get("quiz_weak"))
    if quiz_weak:
        normalized["quiz_weak"] = quiz_weak
    # 大陆 v3（Φ 摆渡）：continent_shared 是跨画布共享点（提示词参考字段，不是图
    # 元素），同样必须穿过归一化——Φ 只口头建议去大陆连接，不落任何图操作。
    continent_shared = normalize_continent_shared(snapshot.get("continent_shared"))
    if continent_shared:
        normalized["continent_shared"] = continent_shared
    # 记忆第二步「用起来」：user_profile 是服务端注入的画像一行摘要（api 层
    # _profile_digest_for 生成，不是客户端数据），与 quiz_weak 同为提示词参考
    # 字段——非空字符串原样穿过归一化，缺失/非法即不带。
    user_profile = snapshot.get("user_profile")
    if isinstance(user_profile, str) and user_profile.strip():
        normalized["user_profile"] = user_profile.strip()
    # 节点配方 P3（创造模式）：user_recipes 是用户配方清单摘要（提示词参考字段，
    # 仿 quiz_weak 范式——normalize 白名单放行＋preset 提示词行为规则）。Φ 在创造
    # 模式里据此查重/更新/删除；空清单不带该字段。
    user_recipes = normalize_user_recipes(snapshot.get("user_recipes"))
    raw_detail = snapshot.get("recipe_detail")
    detail = normalize_recipe_input(raw_detail) if isinstance(raw_detail, dict) and _text(raw_detail.get("id")) else None
    if detail and validate_recipe(detail, [])["ok"]:
        normalized["recipe_detail"] = detail
        user_recipes = [entry for entry in user_recipes if entry["id"] != detail["id"]]
        user_recipes.insert(0, {"id": detail["id"], "name": detail["name"]})
    if user_recipes:
        normalized["user_recipes"] = user_recipes[:32]
    # 选中即范围（2026-10-19 阶段1-2）：scope_node_ids 是前端画布选中集（提示词
    # 参考字段＋范围硬闸输入，不是图元素），仿 quiz_weak 范式白名单穿过归一化——
    # 此前前端一直有发、后端一 normalize 就丢，「选中」因此只能靠快照可见性软约束。
    # 步骤 4（2026-12-12，D1=A）：它只表示改动范围，不再裁剪快照可见性；
    # 改/删目标须在其中，连线至少一端在内（见 review_ops._op_out_of_scope_refs）。
    # 只保留快照里真实存在的节点 id（去重保序、截 200）；空集不带字段。
    scope_seen = set()
    scope_ids = []
    for raw_id in snapshot.get("scope_node_ids") or []:
        sid = _text(raw_id)
        if sid and sid in node_ids and sid not in scope_seen:
            scope_seen.add(sid)
            scope_ids.append(sid)
    if scope_ids:
        normalized["scope_node_ids"] = scope_ids[:200]
    return normalized


def _merge_recipe_patch(before: dict, patch: dict) -> dict:
    """对象递归合并；数组整体替换，显式 null/空值仍可用于清除配置。"""
    result = copy.deepcopy(before)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _merge_recipe_patch(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def normalize_user_recipes(raw: Any) -> List[Dict[str, Any]]:
    """用户配方清单摘要（P3）：每项 {id, name, desc, base_kind, content_kind, ports, inputs}。

    只保留 Φ 感知所需的身份字段（完整 payload 不进快照——preset 相位产出完整配方，
    这里只让 Φ 看见「已有什么」）；id/name 缺失的条目跳过，上限 32 条。
    """
    if not isinstance(raw, list):
        return []
    result: List[Dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        rid = str(item.get("id") or "").strip()[:64]
        name = str(item.get("name") or "").strip()[:RECIPE_NAME_MAX]
        if not rid or not name:
            continue
        entry: Dict[str, str] = {"id": rid, "name": name}
        desc = str(item.get("desc") or "").strip()[:RECIPE_DESC_MAX]
        if desc:
            entry["desc"] = desc
        base_kind = str(item.get("base_kind") or "").strip()[:24]
        if base_kind:
            entry["base_kind"] = base_kind
        content_kind = str(item.get("content_kind") or "").strip()[:24]
        if content_kind:
            entry["content_kind"] = content_kind
        ports = str(item.get("ports") or "").strip()[:40]
        if ports:
            entry["ports"] = ports
        # T319：具名输入口名清单（按序对应 in-0..k）——同批 create_node(recipe_id)
        # 放完实例就接线时节点不在快照里，Φ 只能从这条清单拿到口名指名接线。
        inputs = _label_list(item.get("inputs"))
        if inputs:
            entry["inputs"] = inputs
        result.append(entry)
        if len(result) >= 32:
            break
    return result


def normalize_quiz_weak(raw: Any) -> List[Dict[str, Any]]:
    """检测侧薄弱知识点（M2）：白名单字段 + 限条数，缺失/非法即空（无薄弱点 = 零噪音）。"""
    if not isinstance(raw, list):
        return []
    result: List[Dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        if not title:
            continue
        result.append(
            {
                "title": title[:40],
                "wrong": _safe_int(item.get("wrong")),
                "mastery": _safe_int(item.get("mastery")),
                "sessionId": str(item.get("sessionId") or "")[:80],
            }
        )
        if len(result) >= QUIZ_WEAK_LIMIT:
            break
    return result


def normalize_continent_shared(raw: Any) -> List[Dict[str, Any]]:
    """跨画布共享点（大陆 v3，Φ 摆渡）：白名单字段 + 限条数。

    每条 = {label(共享词), kind(title|formula), my_title, peer_title,
    peer_session}；label 为空即丢弃。Φ 的消费口径见 HARNESS_SYSTEM_PROMPT：
    只许在 summary 口头建议，严禁输出图操作。"""
    if not isinstance(raw, list):
        return []
    result: List[Dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or "").strip()
        if not label:
            continue
        kind = str(item.get("kind") or "").strip()
        result.append(
            {
                "label": label[:40],
                # v6：family（概念族）也是共享点的一种来源——族表给的领域关系，
                # Φ 可以说「这两座岛同属某族」，但照旧只许口头建议、不许输出图操作
                "kind": kind if kind in ("title", "formula", "family") else "title",
                "my_title": str(item.get("my_title") or "").strip()[:40],
                "peer_title": str(item.get("peer_title") or "").strip()[:40],
                "peer_session": str(item.get("peer_session") or "").strip()[:40],
            }
        )
        if len(result) >= CONTINENT_SHARED_LIMIT:
            break
    return result


def _safe_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0



def _flatten_op(op: Any) -> Any:
    """Flatten nested argument objects some models emit, e.g.
    {"op": "create_node", "node": {"temp_id": "n1", "kind": "human_note", ...}}."""
    if not isinstance(op, dict):
        return op
    for key in ("node", "edge", "data", "properties"):
        sub = op.get(key)
        if isinstance(sub, dict):
            merged = dict(op)
            for k, v in sub.items():
                if k not in merged or merged[k] in (None, ""):
                    merged[k] = v
            return merged
    return op


def normalize_operations(operations: Any) -> List[Dict[str, Any]]:
    if not isinstance(operations, list):
        return []
    result: List[Dict[str, Any]] = []
    for item in operations:
        if isinstance(item, dict):
            result.append(_flatten_op(item))
    return result[:MAX_OPERATIONS]


def _next_temp_id(nodes: Dict[str, Any], index: int) -> str:
    candidate = f"hn_{time.time_ns()}_{index + 1}"
    suffix = 2
    while candidate in nodes:
        candidate = f"hn_{index + 1}_{suffix}"
        suffix += 1
    return candidate


def _operation_edge_key(op: Dict[str, Any], edges: Dict[str, Any]) -> Optional[str]:
    key = _text(op.get("edge_key") or op.get("key"))
    if key:
        return key
    from_id = _text(op.get("from") or op.get("source"))
    to_id = _text(op.get("to") or op.get("target"))
    if from_id and to_id:
        from_port = _text(op.get("fromPort") or op.get("from_port"), "out-0")
        to_port = _text(op.get("toPort") or op.get("to_port"), "in-0")
        return _edge_key(from_id, to_id, from_port, to_port)
    return None


# T79：描述里声称要改的配方 schema 键名；reason 提到而 payload 未携带即告警
# （confused_prompt 槽已随「没看懂」退役，2026-10-17 T335，从三张表一并摘除）
_RECIPE_DESC_KEYS = (
    "level_tags", "label_from", "numbered_list", "fallback", "content_kind",
    "palette", "shape", "context_channel", "model_role", "on_incomplete",
    "followup_prompt", "retry_prompt", "strict_output",
    "drag_form", "on_generated", "inputs", "type",
)


# schema 键名 → 人话标签（警告文案给用户读，不进英文键名）
_RECIPE_KEY_LABELS = {
    "level_tags": "档位标签", "label_from": "出口标签方式", "numbered_list": "编号解析",
    "fallback": "兜底出口", "content_kind": "内容载体", "palette": "色板", "shape": "形状",
    "context_channel": "上下文通道", "model_role": "模型槽位", "on_incomplete": "重试次数",
    "followup_prompt": "追问语", "retry_prompt": "重试语",
    "strict_output": "严格输出提示词", "drag_form": "拖出方式", "on_generated": "生成后动作",
    "inputs": "输入端口", "type": "端口类型",
}


# 中文说辞别名 → schema 键：模型 reason 常写中文（「把三档标签改一下」），
# 只匹配英文键名会大面积漏检
_RECIPE_DESC_ALIASES = {
    "档位标签": "level_tags", "三档": "level_tags",
    "出口标签": "label_from", "编号解析": "numbered_list",
    "兜底出口": "fallback", "兜底": "fallback",
    "内容载体": "content_kind", "色板": "palette",
    "形状": "shape", "上下文通道": "context_channel", "模型槽": "model_role",
    "重试次数": "on_incomplete", "追问语": "followup_prompt",
    "重试语": "retry_prompt", "严格输出": "strict_output", "拖出方式": "drag_form",
    "生成后动作": "on_generated",
    "输入端口": "inputs", "输入口": "inputs",
}


def _recipe_desc_payload_gaps(op: Dict[str, Any], raw_recipe: Any) -> List[str]:
    """T79/T242：op 描述里点名、payload 却没带的 schema 键（将被静默重置成默认）。

    实测形态＝ports.dynamic.parser.level_tags 被归零成 []（模型说改三档、payload
    没带），链路本身无损。返回缺失键名（英文 schema 键，调用方翻人话）。"""

    def _has_key(node: Any, key: str) -> bool:
        if isinstance(node, dict):
            if key in node:
                return True
            return any(_has_key(v, key) for v in node.values())
        if isinstance(node, list):
            return any(_has_key(item, key) for item in node)
        return False

    desc = " ".join(
        _text(op.get(key)) for key in ("reason", "desc", "description") if op.get(key)
    )
    if not desc:
        return []
    claimed = {key for key in _RECIPE_DESC_KEYS if key in desc}
    for alias, key in _RECIPE_DESC_ALIASES.items():
        if alias in desc:
            claimed.add(key)
    return [key for key in sorted(claimed) if not _has_key(raw_recipe, key)]


def _note_recipe_desc_payload_mismatch(
    op: Dict[str, Any], index: int, op_name: str, raw_recipe: Any, warnings: List[Dict[str, Any]],
    *, merged_target: bool = False,
) -> None:
    """T79「只 warning 不拦截」拍板的双通道落地：服务端日志归因＋用户可见 warnings。

    T242 前只有日志——用户侧零可见，应用前无从判断哪一栏会被抹掉。warnings 键随
    build_next_snapshot 返回值直达客户端（前端 _harnessOpsCardHtml 渲染）。

    merged_target：本次 update 是否对 recipe_detail 选定目标做局部合并。合并路径下
    未提交字段保持原值（不是被重置），文案必须照实说，否则用户会去「补」根本不缺的字段。"""
    missing = _recipe_desc_payload_gaps(op, raw_recipe)
    if not missing:
        return
    logger.warning(
        "harness: %s op[%d] 描述声称修改 %s 但 recipe payload 未携带（%s）",
        op_name, index, "/".join(missing),
        "局部合并：未提交字段保持原值" if merged_target else "整份覆盖：未提交字段按默认值落库",
    )
    labels = "、".join(_RECIPE_KEY_LABELS.get(key, key) for key in missing)
    if merged_target:
        reason = (
            f"修改说明里提到「{labels}」但这次提交的字段里没有它们；对选中的目标配方是"
            "局部合并，这些字段会保持原值（不会被重置）——若确实要改，请把改后的完整值"
            "带上；若说明与实际不符，请修正修改说明"
        )
    else:
        reason = (
            f"修改说明里提到「{labels}」但新配方没有带上这些内容，对应字段将被重置为默认值"
            "——请核对预览中的前后差异，或应用后到配方编辑器补上"
        )
    warnings.append({"index": index, "op": op_name, "reason": reason})


def build_next_snapshot(
    snapshot: Any,
    operations: Any,
    *,
    allow_read_only_delete: bool = False,
) -> Dict[str, Any]:
    """Validate operations and return the resulting snapshot.

    The original snapshot is not mutated. Invalid operations are skipped and
    reported in ``errors``. Valid operations are returned in ``operations``.
    """

    current = normalize_snapshot(snapshot)
    nodes: Dict[str, Dict[str, Any]] = {node["id"]: dict(node) for node in current["nodes"]}
    edges: Dict[str, Dict[str, Any]] = {edge["key"]: dict(edge) for edge in current["edges"]}
    ops = normalize_operations(operations)
    valid_ops: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    # T107（2026-10-03 销账）：单批操作数超上限不再静默截断——记入 errors
    # 带反馈重试，让模型把剩余修改拆成下一批；attempts 耗尽时 errors 随结果
    # 返回，用户在界面上看得到丢了多少条，而不是无声消失。
    if isinstance(operations, list) and len(operations) > MAX_OPERATIONS:
        errors.append({
            "index": "limit",
            "op": "operations",
            "reason": (
                f"操作数 {len(operations)} 超过单批上限 {MAX_OPERATIONS}，仅保留前 {MAX_OPERATIONS} 条、"
                f"其余 {len(operations) - MAX_OPERATIONS} 条被丢弃；请把剩余修改拆成下一批指令分两次执行"
            ),
        })
    temp_to_assigned: Dict[str, str] = {}
    recipe_refs: Dict[str, str] = {}
    recipe_entries = copy.deepcopy(current.get("user_recipes") or [])
    recipe_detail = current.get("recipe_detail")

    # ---- 冲突预检：同一批次内“既改又删 / 引用即将被删除的节点/配方” ----
    blocked_indices: set = set()
    deleted_ids: set = set()
    deleted_recipe_ids: set = set()
    for op in ops:
        op_name = _text(op.get("op"))
        if op_name == "delete_node":
            node_id = _text(op.get("id"))
            if node_id:
                deleted_ids.add(node_id)
        elif op_name == "delete_recipe":
            raw_recipe = op.get("recipe") if isinstance(op.get("recipe"), dict) else {}
            recipe_id = _text(op.get("recipe_id") or op.get("recipeId") or raw_recipe.get("id"))
            if recipe_id:
                deleted_recipe_ids.add(recipe_id)
    for index, op in enumerate(ops):
        op_name = _text(op.get("op"))
        if op_name == "update_node" and _text(op.get("id")) in deleted_ids:
            errors.append({"index": index, "op": op_name, "reason": f"节点 {_text(op.get('id'))} 在同一批中将被删除，update 操作被跳过"})
            blocked_indices.add(index)
        elif op_name == "add_edge":
            from_id = _text(op.get("from") or op.get("source"))
            to_id = _text(op.get("to") or op.get("target"))
            if from_id in deleted_ids or to_id in deleted_ids:
                target = from_id if from_id in deleted_ids else to_id
                errors.append({"index": index, "op": op_name, "reason": f"add_edge 引用了即将被删除的节点 {target}，已跳过"})
                blocked_indices.add(index)
        elif op_name == "create_node":
            # 同批「删配方 + 放该配方的节点」= 节点落成没有配方快照的空壳
            # （前端查不到配方会静默退化成普通 module 节点），与节点删除预检同口径拦截。
            recipe_ref = _text(op.get("recipe_id") or op.get("recipeId"))
            if recipe_ref and recipe_ref in deleted_recipe_ids:
                errors.append({"index": index, "op": op_name, "reason": f"配方 {recipe_ref} 在同一批中将被删除，不能放置该配方的节点，已跳过"})
                blocked_indices.add(index)
        elif op_name == "update_recipe":
            raw_recipe = op.get("recipe") if isinstance(op.get("recipe"), dict) else {}
            recipe_ref = _text(op.get("recipe_id") or op.get("recipeId") or raw_recipe.get("id"))
            if recipe_ref and recipe_ref in deleted_recipe_ids:
                errors.append({"index": index, "op": op_name, "reason": f"配方 {recipe_ref} 在同一批中将被删除，不能修改，已跳过"})
                blocked_indices.add(index)

    def resolve_ref(value: Any) -> str:
        key = _text(value)
        return temp_to_assigned.get(key, key)

    for index, op in enumerate(ops):
        if index in blocked_indices:
            continue
        op_name = _text(op.get("op"))
        reason = _text(op.get("reason"))
        label = f"operation[{index}]"

        if op_name == "restore_node" and isinstance(operations, _InverseOperations):
            # F5 确定性恢复：只由 build_inverse_ops 产生的内部操作，逐字段还原
            # 节点被改/删前的无损原始数据（不截断、不丢 ai_eval 等类型）。
            node_id = _text(op.get("id") or op.get("force_id"))
            raw = op.get("node")
            if not node_id or not isinstance(raw, dict):
                errors.append({"index": index, "op": op_name, "reason": "restore_node 缺少 id 或 node 数据"})
                continue
            if raw.get("kind") not in ALLOWED_NODE_KINDS:
                raise UndoRestoreError("不支持恢复的节点类型，请使用画布撤销本次")
            restored = {**(normalize_node(raw) or {}), **copy.deepcopy(raw)}
            restored["id"] = node_id
            nodes[node_id] = restored
            valid_ops.append({**op, "id": node_id})
            continue

        if op_name not in ALLOWED_OPERATIONS:
            errors.append({"index": index, "op": op_name, "reason": "不支持的操作类型"})
            continue
        if not reason:
            errors.append({"index": index, "op": op_name, "reason": "缺少修改理由"})
            continue

        if op_name == "create_node":
            temp_id = _text(op.get("temp_id") or op.get("id"))
            kind = _text(op.get("kind"), "note")
            node_label = _text(op.get("label") or op.get("title"))
            if not temp_id:
                errors.append({"index": index, "op": op_name, "reason": "缺少 temp_id"})
                continue
            if temp_id in nodes:
                errors.append({"index": index, "op": op_name, "reason": f"temp_id 与现有节点冲突: {temp_id}"})
                continue
            if temp_id in temp_to_assigned:
                errors.append({"index": index, "op": op_name, "reason": f"temp_id 重复: {temp_id}"})
                continue
            force_id = _text(op.get("force_id"))
            if force_id and (force_id in nodes or force_id in temp_to_assigned):
                errors.append({"index": index, "op": op_name, "reason": f"force_id 与现有节点冲突: {force_id}"})
                continue
            if kind not in ALLOWED_CREATE_KINDS:
                errors.append({"index": index, "op": op_name, "reason": f"不允许新建节点类型: {kind}"})
                continue
            if kind == "ai_eval":
                errors.append({"index": index, "op": op_name, "reason": "AI 评价节点只能通过 create_eval_node 创建，不能使用 create_node"})
                continue
            if not node_label:
                errors.append({"index": index, "op": op_name, "reason": "缺少节点标题"})
                continue
            # 配方节点（P3 创造模式「在画布上放一个试试」）：带 recipe_id 的 create_node
            # 是配方实例——module 底座允许空 module_key（外观/出口/提示词都由配方快照决定）
            recipe_id = _text(op.get("recipe_id") or op.get("recipeId"))
            recipe_id = recipe_refs.get(recipe_id, recipe_id)
            module_key = _text(op.get("module_key") or op.get("moduleKey"))
            if recipe_id:
                if kind != "module":
                    errors.append({"index": index, "op": op_name, "reason": "配方节点只支持 module 底座"})
                    continue
                if not any(r.get("id") == recipe_id for r in recipe_entries):
                    errors.append({"index": index, "op": op_name, "reason": f"配方不存在: {recipe_id}（只可引用 user_recipes 里列出的）"})
                    continue
            elif kind == "module" and module_key not in ALLOWED_MODULE_KEYS:
                errors.append({"index": index, "op": op_name, "reason": f"无效模块类型: {module_key or '空'}"})
                continue
            assigned_id = force_id if force_id else _next_temp_id(nodes, index)
            nodes[assigned_id] = {
                "id": assigned_id,
                "kind": kind,
                "label": node_label,
                "content": _text(op.get("content") or op.get("summary"))[:MAX_CREATED_NODE_CONTENT],
                "formula": _text(op.get("formula"))[:500],
                "module_key": module_key,
                "recipe_id": recipe_id,
                "manual": _bool(op.get("manual")),
                "status": _text(op.get("status"), "done"),
                "read_only": False,
            }
            temp_to_assigned[temp_id] = assigned_id
            valid_ops.append({**op, "assigned_id": assigned_id, "recipe_id": recipe_id})
            continue

        # ---- 配方库操作（P3 创造模式）：不改图元素，只校验 payload 并透传给前端配方层 ----
        if op_name in ("create_recipe", "update_recipe", "delete_recipe"):
            existing_names = recipe_entries
            if op_name == "create_recipe":
                temp_recipe_id = _text(op.get("temp_recipe_id"))
                if temp_recipe_id and (temp_recipe_id in recipe_refs or any(r.get("id") == temp_recipe_id for r in existing_names)):
                    errors.append({"index": index, "op": op_name, "reason": "配方临时 ID 重复，请使用新的 temp_recipe_id"})
                    continue
                normalized_recipe = normalize_recipe_input(op.get("recipe"))
                if normalized_recipe is None:
                    errors.append({"index": index, "op": op_name, "reason": "配方 payload 不合法（normalize 失败：缺名称或底座不合法）"})
                    continue
                verdict = validate_recipe(normalized_recipe, existing_names)
                if not verdict["ok"]:
                    errors.append({"index": index, "op": op_name, "reason": "配方未通过校验：" + "；".join(verdict["errors"])})
                    continue
                requested_id = _text(op.get("recipe_id") or (op.get("recipe") or {}).get("id")) if isinstance(operations, _InverseOperations) else ""
                recipe_id = requested_id or f"recipe-hn-{time.time_ns()}_{index + 1}"
                normalized_recipe["id"] = recipe_id
                recipe_entries.append({"id": recipe_id, "name": normalized_recipe["name"]})
                if temp_recipe_id:
                    recipe_refs[temp_recipe_id] = recipe_id
                _note_recipe_desc_payload_mismatch(op, index, op_name, op.get("recipe"), warnings)
                valid_ops.append({
                    **op,
                    "recipe": normalized_recipe,
                    "recipe_id": recipe_id,
                    # T243：新配方的名字（预览行/历史不再回落显示内部 id）
                    "recipe_name": normalized_recipe["name"],
                })
                continue
            raw_recipe = op.get("recipe") if isinstance(op.get("recipe"), dict) else {}
            recipe_id = _text(op.get("recipe_id") or op.get("recipeId") or raw_recipe.get("id"))
            if not recipe_id:
                errors.append({"index": index, "op": op_name, "reason": "缺少 recipe_id（只能操作 user_recipes 里列出的配方）"})
                continue
            # T243：删除/修改都要把「操作对象的名字」带上——此前只透传 recipe_id，
            # 前端 _opDescription 的 delete 分支没有 recipe_name 可显示，预览行
            # 回落成内部 id（recipe-hn-<ns>_1），用户应用前认不出删的是哪个配方。
            matched = next((r for r in existing_names if r.get("id") == recipe_id), None)
            if matched is None:
                errors.append({"index": index, "op": op_name, "reason": f"配方不存在: {recipe_id}"})
                continue
            if op_name == "update_recipe":
                payload = op.get("recipe")
                merged_target = bool(
                    recipe_detail and recipe_detail.get("id") == recipe_id and isinstance(payload, dict)
                )
                if merged_target:
                    payload = _merge_recipe_patch(recipe_detail, payload)
                normalized_recipe = normalize_recipe_input(payload)
                if normalized_recipe is None:
                    errors.append({"index": index, "op": op_name, "reason": "配方 payload 不合法（normalize 失败：缺名称或底座不合法）"})
                    continue
                # 先归位 id 再校验：查重按「同名且不同 id」判，id 晚归位会把
                # 「保持原名更新」误判成重名（battery preset-update-recipe 抓到）
                normalized_recipe["id"] = recipe_id
                verdict = validate_recipe(normalized_recipe, existing_names)
                if not verdict["ok"]:
                    errors.append({"index": index, "op": op_name, "reason": "配方未通过校验：" + "；".join(verdict["errors"])})
                    continue
                _note_recipe_desc_payload_mismatch(
                    op, index, op_name, op.get("recipe"), warnings, merged_target=merged_target,
                )
                if merged_target:
                    recipe_detail = normalized_recipe
                # T243：旧名必须在改账本【之前】捕获——matched 就是账本里的同一个
                # dict，先改 name 会把「before→after」的 before 也改成新名。
                matched_name = _text(matched.get("name"))
                # 名称账本批内更新：同批后续 create/update 的重名判定必须按改后的
                # 名字来，否则「把 A 改名为 X」+「新建名叫 X 的配方」会双双通过。
                for entry in recipe_entries:
                    if entry.get("id") == recipe_id:
                        entry["name"] = normalized_recipe["name"]
                        break
                valid_ops.append({
                    **op,
                    "recipe": normalized_recipe,
                    "recipe_id": recipe_id,
                    # 旧名（update 的 payload 里可能是新名；前端差异行要 before→after）
                    "recipe_name": matched_name,
                })
            else:
                # 名称账本同步移除：同批删除后，同名新建/引用检查按「删完」的状态判。
                recipe_entries = [entry for entry in recipe_entries if entry.get("id") != recipe_id]
                valid_ops.append({**op, "recipe_id": recipe_id, "recipe_name": _text(matched.get("name"))})
            continue

        if op_name == "create_eval_node":
            temp_id = _text(op.get("temp_id") or op.get("id"))
            target_id = resolve_ref(op.get("target_node_id") or op.get("target_node") or op.get("target"))
            target_node = nodes.get(target_id)
            suggestion = _text(op.get("suggestion") or op.get("content"))
            if not temp_id:
                errors.append({"index": index, "op": op_name, "reason": "缺少 temp_id"})
                continue
            if not target_node:
                errors.append({"index": index, "op": op_name, "reason": f"评价目标节点不存在: {target_id}"})
                continue
            if target_node.get("kind") == "ai_eval":
                errors.append({"index": index, "op": op_name, "reason": "不能评价 AI 评价节点本身，请改为评价真实节点"})
                continue
            if not suggestion:
                errors.append({"index": index, "op": op_name, "reason": "缺少评价建议"})
                continue
            if temp_id in nodes or temp_id in temp_to_assigned:
                errors.append({"index": index, "op": op_name, "reason": f"temp_id 冲突: {temp_id}"})
                continue
            priority = _text(op.get("priority"), "medium")
            if priority not in {"high", "medium", "low"}:
                priority = "medium"
            assigned_id = _next_temp_id(nodes, index)
            target_label = _text(target_node.get("label"), target_id)
            nodes[assigned_id] = {
                "id": assigned_id,
                "kind": "ai_eval",
                "label": f"对「{target_label}」的建议",
                "content": suggestion,
                "formula": "",
                "module_key": "",
                "manual": False,
                "target_node_id": target_id,
                "target_label": target_label,
                "suggestion": suggestion,
                "priority": priority,
                "status": "pending",
                "read_only": False,
            }
            temp_to_assigned[temp_id] = assigned_id
            key = _edge_key(target_id, assigned_id)
            edges[key] = {
                "key": key,
                "from": target_id,
                "to": assigned_id,
                "fromPort": "out-0",
                "toPort": "in-0",
                "relation": "评价",
                "label": "评价",
                "custom": True,
            }
            valid_ops.append(
                {
                    **op,
                    "assigned_id": assigned_id,
                    "edge_key": key,
                    "from": target_id,
                    "to": assigned_id,
                    "fromPort": "out-0",
                    "toPort": "in-0",
                }
            )
            continue

        if op_name == "update_node":
            node_id = _text(op.get("id"))
            node = nodes.get(node_id)
            if not node:
                errors.append({"index": index, "op": op_name, "reason": f"节点不存在: {node_id}"})
                continue
            if node["read_only"]:
                errors.append({"index": index, "op": op_name, "reason": f"只读节点不能修改: {node_id}"})
                continue
            patch = op.get("patch") if isinstance(op.get("patch"), dict) else {}
            # 别名归一：title/summary 是 create/展示侧的名字，节点归一化只产出
            # label/content——原样写入会落成永不被读取的孤儿字段，diff 也看不见
            # （09-20 修复；与 normalize_node 的读取别名同一口径）
            patch = dict(patch)
            for alias, real in (("title", "label"), ("summary", "content")):
                if alias in patch:
                    value = patch.pop(alias)
                    if real not in patch:
                        patch[real] = value
            changed = False
            for field in UPDATEABLE_NODE_FIELDS:
                if field not in patch:
                    continue
                if isinstance(operations, _InverseOperations):
                    # F5 + A-5：确定性撤销路径原样还原字段（不裁截、不去首尾空白），同时保留未触碰字段上的手改
                    raw_val = patch.get(field)
                    value = "" if raw_val is None else (raw_val if isinstance(raw_val, str) else str(raw_val))
                else:
                    value = _text(patch.get(field), "")
                    if field == "content":
                        value = value[:MAX_NODE_CONTENT_LENGTH]
                    if field == "formula":
                        value = value[:500]
                if nodes[node_id].get(field) != value:
                    nodes[node_id][field] = value
                    changed = True
            if isinstance(operations, _InverseOperations) and isinstance(op.get("restore_missing"), dict):
                for extra_k, extra_v in op["restore_missing"].items():
                    if extra_k not in UPDATEABLE_NODE_FIELDS and extra_k not in nodes[node_id]:
                        nodes[node_id][extra_k] = copy.deepcopy(extra_v)
            if not changed:
                warnings.append({"index": index, "op": op_name, "reason": "修改前后没有变化"})
            valid_ops.append({**op, "id": node_id, "label": _text(nodes[node_id].get("label"), node_id)})
            continue

        if op_name == "delete_node":
            node_id = _text(op.get("id"))
            node = nodes.get(node_id)
            if not node:
                errors.append({"index": index, "op": op_name, "reason": f"节点不存在: {node_id}"})
                continue
            if node["read_only"] and not allow_read_only_delete:
                errors.append({"index": index, "op": op_name, "reason": f"只读节点不能删除: {node_id}"})
                continue
            nodes.pop(node_id, None)
            removed_edge_keys = [key for key, edge in edges.items() if edge["from"] == node_id or edge["to"] == node_id]
            for key in removed_edge_keys:
                edges.pop(key, None)
            valid_ops.append({**op, "id": node_id, "label": _text(node.get("label"), node_id), "cascade_edges": removed_edge_keys})
            continue

        if op_name == "add_edge":
            from_id = resolve_ref(op.get("from") or op.get("source"))
            to_id = resolve_ref(op.get("to") or op.get("target"))
            if from_id not in nodes:
                errors.append({"index": index, "op": op_name, "reason": f"起点不存在: {from_id}"})
                continue
            if to_id not in nodes:
                errors.append({"index": index, "op": op_name, "reason": f"终点不存在: {to_id}"})
                continue
            if from_id == to_id:
                errors.append({"index": index, "op": op_name, "reason": "不能添加自环"})
                continue
            from_port = _text(op.get("fromPort") or op.get("from_port"), "out-0")
            to_port = _text(op.get("toPort") or op.get("to_port"), "in-0")
            key = _text(op.get("edge_key") or op.get("key") or _edge_key(from_id, to_id, from_port, to_port))
            if key in edges:
                errors.append({"index": index, "op": op_name, "reason": f"连线已存在: {key}"})
                continue
            edges[key] = {
                "key": key,
                "from": from_id,
                "to": to_id,
                "fromPort": from_port,
                "toPort": to_port,
                "relation": _text(op.get("relation")),
                "label": _text(op.get("label")),
                "custom": str(op.get("custom")).lower() in {"1", "true", "yes", "y", "on"} if op.get("custom") is not None else True,
            }
            valid_ops.append(
                {
                    **op,
                    "from": from_id,
                    "to": to_id,
                    "fromPort": from_port,
                    "toPort": to_port,
                    "edge_key": key,
                    "from_label": _text(nodes[from_id].get("label"), from_id),
                    "to_label": _text(nodes[to_id].get("label"), to_id),
                }
            )
            continue

        if op_name == "remove_edge":
            key = _operation_edge_key(op, edges)
            if not key or key not in edges:
                errors.append({"index": index, "op": op_name, "reason": f"连线不存在: {key or ''}"})
                continue
            removed_edge = edges.pop(key, None) or {}
            valid_ops.append({**op, "edge_key": key,
                "from_label": _text(nodes.get(removed_edge.get("from"), {}).get("label"), removed_edge.get("from", "")),
                "to_label": _text(nodes.get(removed_edge.get("to"), {}).get("label"), removed_edge.get("to", ""))})
            continue

        if op_name == "update_edge":
            key = _operation_edge_key(op, edges)
            edge = edges.get(key or "")
            if not key or not edge:
                errors.append({"index": index, "op": op_name, "reason": f"连线不存在: {key or ''}"})
                continue
            patch = op.get("patch") if isinstance(op.get("patch"), dict) else {}
            if not edge.get("custom"):
                # 只读连线不能原地修改：自动转为 remove+add（同端点、应用 patch），
                # 避免模型反复报错。对外仍记录为 update_edge。
                removed = edges.pop(key, None)
                if removed is None:
                    errors.append({"index": index, "op": op_name, "reason": f"连线不存在: {key or ''}"})
                    continue
                edges[key] = {
                    **removed,
                    "relation": _text(patch.get("relation"), removed.get("relation", "")),
                    "label": _text(patch.get("label"), removed.get("label", "")),
                }
                valid_ops.append({**op, "edge_key": key, "auto_remap": True,
                    "from_label": _text(nodes.get(edge.get("from"), {}).get("label"), edge.get("from", "")),
                    "to_label": _text(nodes.get(edge.get("to"), {}).get("label"), edge.get("to", ""))})
                continue
            for field in UPDATEABLE_EDGE_FIELDS:
                if field in patch:
                    edges[key][field] = _text(patch.get(field), "")
            valid_ops.append({**op, "edge_key": key,
                "from_label": _text(nodes.get(edge.get("from"), {}).get("label"), edge.get("from", "")),
                "to_label": _text(nodes.get(edge.get("to"), {}).get("label"), edge.get("to", ""))})
            continue

    next_snapshot = {
        "version": 1,
        "nodes": list(nodes.values()),
        "edges": list(edges.values()),
    }
    diff = diff_snapshots(current, next_snapshot)
    status = "ok" if valid_ops else "no_ops"
    if errors:
        status = "partial" if valid_ops else "invalid"
    return {
        "status": status,
        "summary": "",
        "operations": valid_ops,
        "next_snapshot": next_snapshot,
        "diff": diff,
        "errors": errors,
        "warnings": warnings,
    }




def build_inverse_ops(before_snapshot: Any, operations: Any, after_snapshot: Any = None) -> List[Dict[str, Any]]:
    """Deterministically compute inverse operations that undo the given operations.

    ``before_snapshot`` is the snapshot the operations were applied to (used to
    recover old node/edge values). ``after_snapshot`` optionally helps resolve
    created-node ids when operations lack assigned_id. The returned ops can be applied to the
    current (after) snapshot to restore the before state. Restored nodes keep
    their original ids via ``force_id`` so undo is byte-for-byte reproducible.
    """
    before = normalize_snapshot(before_snapshot)
    # 审阅归一化会截断正文/公式并丢弃本地字段，不能用作撤销来源。
    raw_nodes = before_snapshot.get("nodes", []) if isinstance(before_snapshot, dict) else []
    before_nodes = {str(node["id"]): copy.deepcopy(node) for node in raw_nodes
                    if isinstance(node, dict) and node.get("id")}
    before_edges = {edge["key"]: edge for edge in before["edges"]}
    after = normalize_snapshot(after_snapshot) if after_snapshot is not None else None
    raw_after_nodes = after_snapshot.get("nodes", []) if isinstance(after_snapshot, dict) else []
    after_nodes = {str(node["id"]): node for node in raw_after_nodes if isinstance(node, dict) and node.get("id")} if after_snapshot is not None else {}
    after_edges = {edge["key"]: edge for edge in after["edges"]} if after is not None else {}
    inverse: _InverseOperations = _InverseOperations()
    # 撤销入参是调用方记录的操作历史（前端上一步记录/测试），不是模型批量输出：
    # 这里不做 normalize_operations 的 MAX_OPERATIONS 留头截断——那会静默丢掉
    # 最新的改动，而撤销要回滚的恰恰是它们。单批上限由 review.py 撤销分支显式切
    # 「最新 N 条」并如实告知，截断语义不外溢到这个纯函数里。
    history = operations if isinstance(operations, list) else []
    for op in reversed([_flatten_op(op) for op in history if isinstance(op, dict)]):
        name = _text(op.get("op"))
        reason = "撤销上一步修改"
        if name == "create_node":
            node_id = _text(op.get("assigned_id") or op.get("id") or op.get("temp_id"))
            matched_in_after = False
            if node_id and node_id not in before_nodes and after is not None:
                if node_id in after_nodes:
                    matched_in_after = True
                else:
                    # 原始操作可能只有 temp_id：用 kind+label+content 在 after 中定位真实节点
                    created_key = (
                        str(op.get("kind") or ""),
                        str(op.get("label") or ""),
                        str(op.get("content") or ""),
                    )
                    for nid, node in after_nodes.items():
                        if (
                            nid not in before_nodes
                            and (str(node.get("kind") or ""), str(node.get("label") or ""), str(node.get("content") or "")) == created_key
                        ):
                            node_id = nid
                            matched_in_after = True
                            break
            if node_id:
                # 幂等保护：after_snapshot 明确存在且节点已被手动删除时，跳过 delete_node，避免报错
                if after_snapshot is not None and node_id not in after_nodes and not matched_in_after:
                    continue
                inverse.append({"op": "delete_node", "id": node_id, "reason": reason})
        elif name == "create_recipe":
            # 配方库操作的逆（P3）：create 的逆是 delete（id 由后端分配、闭环可得）。
            raw_recipe = op.get("recipe") if isinstance(op.get("recipe"), dict) else {}
            recipe_id = _text(op.get("recipe_id") or raw_recipe.get("id"))
            if recipe_id:
                inverse.append({"op": "delete_recipe", "recipe_id": recipe_id, "reason": reason})
        elif name == "update_recipe":
            # A-5 原子配方逆操作：调用方携带 prev_recipe / before_recipe 时直接生成精确逆操作
            prev_recipe = op.get("prev_recipe") if isinstance(op.get("prev_recipe"), dict) else (
                op.get("before_recipe") if isinstance(op.get("before_recipe"), dict) else None
            )
            recipe_id = _text(op.get("recipe_id") or (prev_recipe.get("id") if prev_recipe else ""))
            if recipe_id and prev_recipe:
                inverse.append({
                    "op": "update_recipe",
                    "recipe_id": recipe_id,
                    "recipe": copy.deepcopy(prev_recipe),
                    "reason": reason,
                })
        elif name == "delete_recipe":
            # A-5 原子配方逆操作：携带前态快照时恢复该配方，避免整库覆盖
            prev_recipe = op.get("prev_recipe") if isinstance(op.get("prev_recipe"), dict) else (
                op.get("before_recipe") if isinstance(op.get("before_recipe"), dict) else None
            )
            if prev_recipe:
                inverse.append({
                    "op": "create_recipe",
                    "recipe_id": _text(prev_recipe.get("id") or op.get("recipe_id")),
                    "recipe": copy.deepcopy(prev_recipe),
                    "reason": reason,
                })
        elif name == "create_eval_node":
            node_id = _text(op.get("assigned_id") or op.get("id") or op.get("temp_id"))
            if node_id:
                if after_snapshot is not None and node_id not in after_nodes:
                    continue
                inverse.append({"op": "delete_node", "id": node_id, "reason": reason})
        elif name == "update_node":
            node_id = _text(op.get("id"))
            old = before_nodes.get(node_id)
            if not old:
                raise UndoRestoreError(f"缺少节点 {node_id} 的撤销前态，请使用画布撤销本次")
            # 幂等保护：目标节点在当前图中已被用户删除时，不生成必然失败的恢复/更新
            if after_snapshot is not None and node_id not in after_nodes:
                continue
            raw_patch = op.get("patch") if isinstance(op.get("patch"), dict) else None
            if raw_patch:
                # A-5 字段级选择性回退：只回滚本次 op 实际修改过的字段，保留用户在未触碰字段上的手改
                norm_patch = dict(raw_patch)
                for alias, real in (("title", "label"), ("summary", "content")):
                    if alias in norm_patch:
                        val = norm_patch.pop(alias)
                        if real not in norm_patch:
                            norm_patch[real] = val
                revert_patch: Dict[str, Any] = {}
                for field in sorted(UPDATEABLE_NODE_FIELDS):
                    if field in norm_patch:
                        revert_patch[field] = old.get(field, "")
                if revert_patch:
                    inv_op: Dict[str, Any] = {
                        "op": "update_node",
                        "id": node_id,
                        "patch": revert_patch,
                        "reason": reason,
                    }
                    cur_node = after_nodes.get(node_id) if after_snapshot is not None else None
                    restore_missing = {
                        k: copy.deepcopy(v)
                        for k, v in old.items()
                        if k not in UPDATEABLE_NODE_FIELDS and (cur_node is None or k not in cur_node)
                    }
                    if restore_missing:
                        inv_op["restore_missing"] = restore_missing
                    inverse.append(inv_op)
                continue
            inverse.append({"op": "restore_node", "id": node_id, "node": copy.deepcopy(old), "reason": reason})
        elif name == "delete_node":
            node_id = _text(op.get("id"))
            old = before_nodes.get(node_id)
            if not old:
                raise UndoRestoreError(f"缺少节点 {node_id} 的撤销前态，请使用画布撤销本次")
            # 幂等保护：节点已在当前图中存在时不重复恢复
            if after_snapshot is not None and node_id in after_nodes:
                continue
            # F5：无损恢复。restore_node 携带被删节点的完整原始数据（含 ai_eval
            # 专属字段与坐标等），由 build_next_snapshot 逐字段还原，不走会截断
            # 的 create_node 通道。
            inverse.append({
                "op": "restore_node",
                "id": node_id,
                "node": copy.deepcopy(old),
                "reason": reason,
            })
            for edge in before_edges.values():
                if edge["from"] == node_id or edge["to"] == node_id:
                    inverse.append({
                        "op": "add_edge",
                        "from": edge["from"],
                        "to": edge["to"],
                        "fromPort": edge.get("fromPort", "out-0"),
                        "toPort": edge.get("toPort", "in-0"),
                        "relation": edge.get("relation", ""),
                        "label": edge.get("label", ""),
                        "custom": edge.get("custom", True),
                        "reason": reason,
                    })
        elif name == "add_edge":
            key = _text(op.get("edge_key") or op.get("key"))
            if not key:
                # 未经校验的原始 add_edge 可能只有 from/to（无 edge_key）——按
                # 同款规则推导候选 key，否则撤销后这条边静默漏撤（09-20 修复）
                key = _operation_edge_key(op, before_edges)
            if key:
                if after_snapshot is not None and key not in after_edges:
                    continue
                inverse.append({"op": "remove_edge", "edge_key": key, "reason": reason})
        elif name == "remove_edge":
            key = _text(op.get("edge_key") or op.get("key"))
            old = before_edges.get(key)
            if old:
                if after_snapshot is not None and key in after_edges:
                    continue
                inverse.append({
                    "op": "add_edge",
                    "from": old["from"],
                    "to": old["to"],
                    "fromPort": old.get("fromPort", "out-0"),
                    "toPort": old.get("toPort", "in-0"),
                    "relation": old.get("relation", ""),
                    "label": old.get("label", ""),
                    "custom": old.get("custom", True),
                    "reason": reason,
                })
        elif name == "update_edge":
            key = _text(op.get("edge_key") or op.get("key"))
            old = before_edges.get(key)
            if old:
                if after_snapshot is not None and key not in after_edges:
                    continue
                raw_patch = op.get("patch") if isinstance(op.get("patch"), dict) else None
                if raw_patch:
                    revert_patch = {
                        field: old.get(field, "")
                        for field in sorted(UPDATEABLE_EDGE_FIELDS)
                        if field in raw_patch
                    }
                    if revert_patch:
                        inverse.append({
                            "op": "update_edge",
                            "edge_key": key,
                            "patch": revert_patch,
                            "reason": reason,
                        })
                else:
                    inverse.append({
                        "op": "update_edge",
                        "edge_key": key,
                        "patch": {"relation": old.get("relation", ""), "label": old.get("label", "")},
                        "reason": reason,
                    })
    # 多节点同批删除时确保所有 restore_node 先于 add_edge 执行，并对恢复边去重
    restore_ops = [op for op in inverse if op.get("op") == "restore_node"]
    other_ops = []
    seen_add_edges = set()
    for op in inverse:
        if op.get("op") == "restore_node":
            continue
        if op.get("op") == "add_edge":
            ek = (op.get("from"), op.get("fromPort"), op.get("to"), op.get("toPort"))
            if ek in seen_add_edges:
                continue
            seen_add_edges.add(ek)
        other_ops.append(op)
    return _InverseOperations(restore_ops + other_ops)

def _node_signature(node: Dict[str, Any]) -> tuple:
    return (
        node.get("kind", ""),
        node.get("label", ""),
        node.get("content", ""),
        node.get("formula", ""),
        node.get("module_key", ""),
        node.get("manual", ""),
        # status 参与 diff：patch 改状态（如标 done）是真实变更，漏掉会让
        # 对拍与前端高亮报「没有变化」（09-20 修复）
        node.get("status", ""),
    )


def diff_snapshots(before: Any, after: Any) -> List[Dict[str, Any]]:
    before = normalize_snapshot(before)
    after = normalize_snapshot(after)
    before_nodes = {node["id"]: node for node in before["nodes"]}
    after_nodes = {node["id"]: node for node in after["nodes"]}
    before_edges = {edge["key"]: edge for edge in before["edges"]}
    after_edges = {edge["key"]: edge for edge in after["edges"]}

    diff: List[Dict[str, Any]] = []
    for node_id, node in after_nodes.items():
        if node_id not in before_nodes:
            diff.append({"type": "add_node", "id": node_id, "label": node.get("label", "")})
        elif _node_signature(before_nodes[node_id]) != _node_signature(node):
            diff.append({"type": "update_node", "id": node_id, "label": node.get("label", "")})
    for node_id, node in before_nodes.items():
        if node_id not in after_nodes:
            diff.append({"type": "delete_node", "id": node_id, "label": node.get("label", "")})

    for key, edge in after_edges.items():
        if key not in before_edges:
            diff.append(
                {
                    "type": "add_edge",
                    "key": key,
                    "from": edge.get("from", ""),
                    "to": edge.get("to", ""),
                    "relation": edge.get("relation", ""),
                }
            )
        elif before_edges[key].get("relation") != edge.get("relation") or before_edges[key].get("label") != edge.get("label"):
            diff.append({"type": "update_edge", "key": key, "relation": edge.get("relation", "")})
    for key, edge in before_edges.items():
        if key not in after_edges:
            diff.append(
                {
                    "type": "delete_edge",
                    "key": key,
                    "from": edge.get("from", ""),
                    "to": edge.get("to", ""),
                }
            )
    return diff


_MODULE_HEADING_PATTERNS = {
    "physics": re.compile(r"^#{1,6}\s*[^\n]*(物理直觉|物理视角)[^\n]*\n?", re.I),
    "math": re.compile(r"^#{1,6}\s*[^\n]*(数学本质|数学视角)[^\n]*\n?", re.I),
    "graph": re.compile(r"^#{1,6}\s*[^\n]*知识图谱[^\n]*\n?", re.I),
    "viz": re.compile(r"^#{1,6}\s*[^\n]*(交互探索|交互式可视化)[^\n]*\n?", re.I),
    "extend": re.compile(r"^#{1,6}\s*[^\n]*延伸思考[^\n]*\n?", re.I),
    "socratic": re.compile(r"^#{1,6}\s*[^\n]*(苏格拉底追问|延伸思考)[^\n]*\n?", re.I),
    "learn": re.compile(r"^#{1,6}\s*[^\n]*(进阶学习方向|进阶学习)[^\n]*\n?", re.I),
}
_CARD_TITLE_RE = re.compile(r"^#{1,6}\s*[^\n]*PhyMathia\s*学习卡片\s*[:：]?\s*[^\n]*\n?", re.I)
_EXTEND_SOCRATIC_RE = re.compile(r"^#{1,6}\s*[^\n]*苏格拉底追问[^\n]*\n?", re.I | re.M)
_EXTEND_LEARN_RE = re.compile(r"^#{1,6}\s*[^\n]*进阶学习方向[^\n]*\n?", re.I | re.M)
_HTML_BLOCK_RE = re.compile(r"```html[\s\S]*?```", re.I)
_HTML_BLOCK_CAPTURE_RE = re.compile(r"```html\s*([\s\S]*?)```", re.I)
_FORMULA_TAG_RE = re.compile(r"\${0,2}<formula(?:\s[^>]*)?>([\s\S]*?)</formula>\${0,2}", re.I)
_PREVIEW_XML_TAG_RE = re.compile(
    r"</?(?:physics|math|graph|viz|extend|answer|summary|derivation|intuition|example|socratic_meta|viz-spec)(?:\s[^>]*)?>",
    re.I,
)


def _looks_like_complete_html(html: str) -> bool:
    s = str(html or "").strip()
    if len(s) < 100:
        return False
    if not re.search(r"<html[\s>]|<!doctype|<body[\s>]", s, re.I):
        return False
    return bool(re.search(r"</html|</body", s, re.I))


def _find_complete_html_block(text: str) -> str:
    for m in _HTML_BLOCK_CAPTURE_RE.finditer(str(text or "")):
        if _looks_like_complete_html(m.group(1)):
            return "```html\n" + m.group(1).strip() + "\n```"
    return ""


def _preview_plain_text(text: str) -> str:
    """与前端 _graphAnswerPreview 同口径：公式标签转 $...$、剥常见 XML 标签、折叠空白。"""
    s = str(text or "")
    s = _FORMULA_TAG_RE.sub(lambda m: f"${m.group(1).strip()}$", s)
    s = _PREVIEW_XML_TAG_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _is_same_origin_prefix(cur_content: str, full_content: str, allow_tail_slack: bool = True) -> bool:
    cur_prefix = str(cur_content or "").rstrip("….").strip().replace("\r\n", "\n")
    if not cur_prefix:
        return True
    full_norm = str(full_content or "").strip().replace("\r\n", "\n")
    if full_norm.startswith(cur_prefix):
        return True
    cur_plain = _preview_plain_text(cur_prefix)
    full_plain = _preview_plain_text(full_content)
    if cur_plain and full_plain.startswith(cur_plain):
        return True
    # 兼容空白/公式分隔符微小差异（严格保持字符序一致，不放松同源守卫）
    cur_compact = re.sub(r"\s+", "", cur_plain)
    full_compact = re.sub(r"\s+", "", full_plain)
    if cur_compact and full_compact.startswith(cur_compact):
        return True
    # 仅版本一致（服务端真图可信任）时容忍末尾 2 字符的预览截断差异；
    # 版本不一致（400ms 保存防抖窗口）必须严格前缀，避免旧长文覆盖刚改的尾部
    if allow_tail_slack and len(cur_compact) >= 16 and full_compact.startswith(cur_compact[:-2]):
        return True
    return False


def _read_json_file(path: Any, default: Any) -> Any:
    try:
        if path and path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _strip_module_heading(content: str, module_key: str) -> str:
    text = _CARD_TITLE_RE.sub("", str(content or "").strip()).strip()
    pat = _MODULE_HEADING_PATTERNS.get(module_key)
    return pat.sub("", text).strip() if pat else text


def _parse_xml_sections(content: str) -> Dict[str, str]:
    """与前端 render.js:parseXmlSections + graph-data.js:_splitGraphSections 同口径拆分区。"""
    text = str(content or "")
    sections: Dict[str, str] = {}
    for tag in ("physics", "math", "graph", "viz", "extend", "answer", "derivation", "intuition", "example", "summary"):
        m = re.search(rf"<{tag}(?:\s[^>]*)?>([\s\S]*?)</{tag}>", text, re.I)
        if m:
            sections[tag] = m.group(1).strip()
    spec = re.search(r"<viz-spec(?:\s[^>]*)?>([\s\S]*?)</viz-spec>", text, re.I)
    if spec:
        sections["viz-spec"] = spec.group(1).strip()
    # 与 _splitVizFromGraph 同口径：从 graph 中拆出 html 块到 viz
    if sections.get("graph"):
        html_blocks = _HTML_BLOCK_RE.findall(sections["graph"])
        if html_blocks:
            if not sections.get("viz"):
                sections["viz"] = "\n\n".join(html_blocks)
            sections["graph"] = _HTML_BLOCK_RE.sub("", sections["graph"]).strip()
    # 与 _splitExtendSections 同口径：把 extend 拆为 socratic / learn
    ext = sections.get("extend") or ""
    if ext:
        found = []
        for k, pat in (("socratic", _EXTEND_SOCRATIC_RE), ("learn", _EXTEND_LEARN_RE)):
            mm = pat.search(ext)
            if mm:
                found.append((mm.start(), k))
        if found:
            found.sort(key=lambda x: x[0])
            for idx, (start, k) in enumerate(found):
                end = found[idx + 1][0] if idx + 1 < len(found) else len(ext)
                sections[k] = ext[start:end].strip()
            sections.pop("extend", None)
    return sections


def _extract_message_node_text(msg: Dict[str, Any], kind: str, module_key: str) -> str:
    """从服务端持久化的会话消息中提取消息派生节点（user/answer/module）的完整正文。"""
    if not isinstance(msg, dict):
        return ""
    raw_content = str(msg.get("content") or msg.get("summary") or "")
    if kind == "user":
        return raw_content
    sections = _parse_xml_sections(raw_content)
    if kind == "module" and module_key:
        if module_key == "viz":
            sec = _strip_module_heading(sections.get("viz") or "", "viz")
            if sec and (_find_complete_html_block(sec) or _HTML_BLOCK_RE.search(sec)):
                return sec
            if sections.get("viz-spec"):
                return "<viz-spec>\n" + sections["viz-spec"] + "\n</viz-spec>"
            fallback_html = _find_complete_html_block(raw_content)
            if fallback_html:
                return fallback_html
            if sec:
                return sec
        elif sections.get(module_key):
            return _strip_module_heading(sections[module_key], module_key)
        # 兼容极少数带显式 modules 字段的消息格式；绝不退回整段含其他分区的原始 XML
        modules = msg.get("modules")
        if isinstance(modules, dict):
            mod_val = modules.get(module_key)
            if isinstance(mod_val, dict):
                return str(mod_val.get("content") or mod_val.get("text") or mod_val.get("summary") or "")
            if isinstance(mod_val, str):
                return mod_val
        return ""
    if kind == "answer":
        if sections.get("summary"):
            return sections["summary"]
        if sections.get("answer"):
            return sections["answer"]
    return raw_content


def _load_server_canvas_truth(target_canvas_id: str, account: str) -> Dict[str, Any]:
    """读取服务端画布真图数据：customNodes、harnessNodeOverrides、messages 列表及真实落盘版本。"""
    cid = str(target_canvas_id or "").strip()
    if not cid:
        return {"custom_by_id": {}, "overrides_by_id": {}, "messages": [], "server_rev": ""}
    custom_by_id: Dict[str, Dict[str, Any]] = {}
    overrides_by_id: Dict[str, Dict[str, Any]] = {}
    messages: List[Dict[str, Any]] = []
    server_rev = ""
    try:
        from server import accounts as server_accounts  # noqa: PLC0415
        paths = server_accounts.resolve_paths(account or "default")
        kv_path = paths.kv_dir / f"{cid}.json"
        kv_data = _read_json_file(kv_path, {})
        if isinstance(kv_data, dict):
            graph = kv_data.get(f"graph:{cid}") or kv_data.get("graph") or {}
            if isinstance(graph, dict):
                raw_rev = graph.get("canvasRev") or graph.get("updatedAt") or graph.get("graphVersion") or ""
                server_rev = str(raw_rev) if raw_rev not in ("", 0, None) else ""
                for sn in (graph.get("customNodes") or []):
                    if isinstance(sn, dict) and sn.get("id"):
                        custom_by_id[str(sn["id"])] = sn
                ov_map = graph.get("harnessNodeOverrides")
                if isinstance(ov_map, dict):
                    for k, v in ov_map.items():
                        if isinstance(v, dict):
                            overrides_by_id[str(k)] = v
        msgs_path = paths.messages_dir / f"{cid}.json"
        raw_msgs = _read_json_file(msgs_path, [])
        if isinstance(raw_msgs, list):
            messages = [m for m in raw_msgs if isinstance(m, dict)]
    except Exception:
        pass
    return {
        "custom_by_id": custom_by_id,
        "overrides_by_id": overrides_by_id,
        "messages": messages,
        "server_rev": server_rev,
    }


def hydrate_snapshot_from_server_graph(
    snapshot: Any,
    target_canvas_id: str = "",
    account: str = "default",
    canvas_rev: str = "",
) -> Dict[str, Any]:
    """L5-20（P0-1 完整收口）：在服务端真图上补全前端为省 token 截断或降级为目录行的节点全文。

    四重红线保障：
    1. **绝不复活已删节点**：只遍历前端快照中已存在的节点，绝不把磁盘有但前端已删的节点补回来；
    2. **覆盖目录行与消息派生节点**：``directory=True`` 的大图非邻域节点与 ``truncated=True`` 节点
       均会按 ``harnessNodeOverrides`` → ``customNodes`` → ``messages/<sid>.json``（XML 分区解析）补全文；
    3. **校验真实落盘版本**：服务端读 ``canvasRev``/``updatedAt``，与请求 ``canvas_rev`` 不一致
       （典型为 400ms 保存防抖窗口内刚编辑过）时，``customNodes``/``harnessNodeOverrides`` 等
       可变图来源一律跳过回填（防旧版本覆盖刚改的新正文）；仅消息原文派生节点继续按严格前缀补全；
    4. **前缀同源守卫**：对已有截断正文的节点，仅当当前正文确为服务端正文前缀时才补全，
       防止用户刚改过长节点尚未落盘就被旧长文覆盖；``truncated=False`` 绝不覆盖。
    """
    norm = normalize_snapshot(snapshot)
    cid = str(target_canvas_id or "").strip()
    if not cid:
        return norm
    raw_nodes_by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(snapshot, dict):
        for rn in (snapshot.get("nodes") or []):
            if isinstance(rn, dict) and rn.get("id"):
                raw_nodes_by_id[str(rn["id"])] = rn

    truth = _load_server_canvas_truth(cid, account)
    server_rev = str(truth.get("server_rev") or "")
    req_rev = str(canvas_rev or "").strip()
    rev_mismatch = bool(server_rev and req_rev and server_rev != req_rev)

    custom_by_id = truth["custom_by_id"]
    overrides_by_id = truth["overrides_by_id"]
    messages = truth["messages"]
    if not custom_by_id and not overrides_by_id and not messages:
        return norm

    msg_by_ts: Dict[str, Dict[str, Any]] = {}
    for m in messages:
        ts = m.get("timestamp")
        if ts is not None and str(ts):
            msg_by_ts[str(ts)] = m

    hydrated_nodes = []
    for node in norm.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        raw_node = raw_nodes_by_id.get(nid) or {}
        copy = dict(node)

        is_directory = bool(raw_node.get("directory"))
        raw_trunc = raw_node.get("truncated")
        cur_content = str(copy.get("content") or "")
        is_answer_preview_clipped = (
            str(copy.get("kind") or "") == "answer"
            and cur_content.rstrip().endswith("...")
        )
        if raw_trunc is False and not is_directory and not is_answer_preview_clipped:
            hydrated_nodes.append(copy)
            continue
        if not is_directory and raw_trunc is None and not is_answer_preview_clipped and len(cur_content) not in (80, 600):
            hydrated_nodes.append(copy)
            continue

        full_content = ""
        from_mutable_graph = False
        ov = overrides_by_id.get(nid)
        if isinstance(ov, dict) and ov.get("content") is not None:
            full_content = str(ov.get("content") or "")
            from_mutable_graph = True
        sn = custom_by_id.get(nid)
        if sn is not None:
            if not full_content:
                full_content = str(sn.get("content") or sn.get("summary") or "")
                from_mutable_graph = True
            if not rev_mismatch:
                full_formula = str(sn.get("formula") or "")
                if len(full_formula) > len(str(copy.get("formula") or "")):
                    copy["formula"] = full_formula
                if isinstance(sn.get("items"), list) and len(sn["items"]) > len(copy.get("items") or []):
                    copy["items"] = sn["items"]
        elif not full_content:
            msg_obj = None
            msg_idx = raw_node.get("message_index")
            if msg_idx is None:
                msg_idx = raw_node.get("messageIndex")
            if isinstance(msg_idx, int) and 0 <= msg_idx < len(messages):
                msg_obj = messages[msg_idx]
            else:
                ts_val = raw_node.get("timestamp")
                if ts_val is not None and str(ts_val) in msg_by_ts:
                    msg_obj = msg_by_ts[str(ts_val)]
            if msg_obj is not None:
                full_content = _extract_message_node_text(
                    msg_obj,
                    str(copy.get("kind") or ""),
                    str(copy.get("module_key") or raw_node.get("moduleKey") or ""),
                )

        # 版本防抖竞态保护：若画布 updatedAt 与落盘不一致（如 400ms 防抖窗口内刚编辑了节点），
        # 服务端可变图（customNodes / harnessNodeOverrides）可能是旧版本，一律跳过补全
        # （目录行与普通 override/自定义节点都不回填，避免旧正文覆盖刚编辑的新内容）；
        # 只对由服务端消息原文派生的节点（只增不改）按严格同源前缀守卫补全。
        if rev_mismatch and from_mutable_graph:
            hydrated_nodes.append(copy)
            continue

        if full_content and len(full_content) > len(cur_content):
            if _is_same_origin_prefix(cur_content, full_content, allow_tail_slack=not rev_mismatch):
                copy["content"] = full_content
        hydrated_nodes.append(copy)

    out = dict(norm)
    out["nodes"] = hydrated_nodes
    return out
