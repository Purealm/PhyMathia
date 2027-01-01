"""统一打包台策略表（Q5-P / A-2 / D5-4 / L6-03）。

本模块只放纯常量与纯函数策略：任务契约表、模块键与边界映射、出题 `topic_focus`
白名单参数规则、上下文窗口与输入预算计算、锚点/410 门禁矩阵。
不做任何磁盘读写、模型调用或全局可变状态修改。
"""

from __future__ import annotations

MODULE_LABELS = {
    "physics": "物理视角",
    "math": "数学视角",
    "graph": "知识图谱",
    "viz": "交互可视化",
    "socratic": "苏格拉底追问",
    "learn": "进阶学习",
}
MODULE_KEYS = tuple(MODULE_LABELS.keys())

# 模块键边界别名（R-L5-1）：只在 API/解析边界转换为规范键 `learn`，内部不流通 extend。
MODULE_KEY_ALIASES = {"extend": "learn"}

# Skill 边界独立映射（D-L5-12）：与模块键映射分开定义，不在存储里双写。
SKILL_SCOPE_ALIASES = {"extend": "learn"}


class PackagePolicyError(ValueError):
    """打包契约拒绝（路由层转 HTTPException，保留 status_code 与业务 code）。"""

    def __init__(self, message: str, *, code: str = "invalid_task_order", status_code: int = 400):
        super().__init__(message)
        self.message = str(message)
        self.code = str(code or "invalid_task_order")
        self.status_code = int(status_code or 400)


def normalize_module_key(value, default: str = "") -> str:
    """模块键 API/解析边界归一：`extend` → `learn`，未知键不猜（返回 default）。"""
    if not isinstance(value, str):
        return default
    key = value.strip().lower()
    key = MODULE_KEY_ALIASES.get(key, key)
    return key if key in MODULE_LABELS else default


# ====== 上下文窗口与预算（L6-03 / D-L6-2 / D-L6-11） ======
MODEL_CONTEXT_WINDOWS = {
    "deepseek-chat": 65536,
    "deepseek-reasoner": 65536,
    "gpt-4o": 128000,
    "gpt-4o-mini": 128000,
}
# 未知模型保守默认 32k（首批保守默认可调，不写死不可变）；禁止无脑按 128k 乐观估计。
DEFAULT_UNKNOWN_CONTEXT_WINDOW = 32768
CONTEXT_OUTPUT_RESERVE_TOKENS = 8192
MAX_CONTEXT_BUDGET_TOKENS = 16000
MIN_CONTEXT_BUDGET_TOKENS = 2048
DEFAULT_THINKING_RESERVE_TOKENS = 2048


def resolve_model_window(model_name: str = "", context_window=None) -> tuple[int, str]:
    """返回 (窗口 W, 来源标记)：显式槽位配置 > 已知窗口表 > 保守 32k 默认。"""
    if isinstance(context_window, (int, float)) and int(context_window) >= 1024:
        return int(context_window), "slot_config"
    key = str(model_name or "").strip().lower()
    if key in MODEL_CONTEXT_WINDOWS:
        return MODEL_CONTEXT_WINDOWS[key], "table"
    for known, win in MODEL_CONTEXT_WINDOWS.items():
        if key and known in key:
            return win, "table"
    return DEFAULT_UNKNOWN_CONTEXT_WINDOW, "default_32k"


def compute_input_budget(window_tokens, output_reserve=CONTEXT_OUTPUT_RESERVE_TOKENS,
                         thinking_reserve: int = 0) -> int:
    """统一输入预算：M_in = min(16000, max(0, W - M_out - M_think))，M_out 不超过窗口。

    小窗口（如 W=4096）不再因 `max(2048, ...)` 出现「输入 2048＋输出 8192 > 4096」倒挂：
    先把 M_out 夹在窗口可承受范围内，剩余全部给输入。
    """
    try:
        w = max(512, int(window_tokens or DEFAULT_UNKNOWN_CONTEXT_WINDOW))
    except (TypeError, ValueError):
        w = DEFAULT_UNKNOWN_CONTEXT_WINDOW
    try:
        out = max(0, int(output_reserve if output_reserve is not None else CONTEXT_OUTPUT_RESERVE_TOKENS))
    except (TypeError, ValueError):
        out = CONTEXT_OUTPUT_RESERVE_TOKENS
    # M_out 不超过窗口（并给输入留至少余量，极端小窗压到窗口一半）
    m_out = min(out, max(0, w // 2)) if out else 0
    try:
        m_think = max(0, int(thinking_reserve or 0))
    except (TypeError, ValueError):
        m_think = 0
    m_think = min(m_think, max(0, w - m_out))
    remaining = max(0, w - m_out - m_think)
    return min(MAX_CONTEXT_BUDGET_TOKENS, remaining)


# ====== D5-4：模式三唯一例外参数 topic_focus 策略 ======
TOPIC_FOCUS_LIMITS = {
    "max_items": 5,
    "max_item_chars": 40,
    "max_total_chars": 200,
}


def normalize_topic_focus(raw) -> list[str]:
    """把显式 topic_focus 归一为短主题词列表（纯函数，绝不读画像补词）。"""
    if raw is None:
        return []
    items = raw.split(",") if isinstance(raw, str) else (raw if isinstance(raw, (list, tuple)) else [])
    out = []
    used_chars = 0
    max_items = int(TOPIC_FOCUS_LIMITS["max_items"])
    max_item = int(TOPIC_FOCUS_LIMITS["max_item_chars"])
    max_total = int(TOPIC_FOCUS_LIMITS["max_total_chars"])
    for entry in items:
        if not isinstance(entry, str):
            continue
        text = entry.strip()
        if not text:
            continue
        text = text[:max_item]
        if text in out:
            continue
        if len(out) >= max_items or used_chars + len(text) > max_total:
            break
        out.append(text)
        used_chars += len(text)
    return out


# ====== 任务契约表（A-2.1） ======
# 每个 task_kind 固定映射备料模式、默认槽位、锚要求与允许参数；前端不能自报 mode。
# allowed_params 之外的客户端自报键不会透传进打包；特别地，非 quiz_generate 的
# 模式三任务一旦携带非空 topic_focus 即拒收（D5-4）。
_COMMON_TASK_PARAMS = {
    "contract_version", "task_kind", "taskKind", "intent", "revision_text", "revisionText",
    "level", "style", "custom_style", "customStyle", "skill_ids", "skillIds",
    "allow_auto_skill", "use_prior_knowledge", "use_profile",
    "model_config_id", "modelConfigId", "model", "model_name", "provider", "base_url",
    "context_window", "stream", "thinking", "max_tokens",
    "canvas_id", "node_id", "session_id", "phi_session_id",
    "images", "sourceImages", "source_images", "viz_spec", "revision", "context_window",
    "gen_task_id", "gen_task_kind", "retry_of", "session_bucket", "wf_stats", "wfStats",
}
_CONTENT_TASK_PARAMS = _COMMON_TASK_PARAMS | {"content", "text", "material", "prompt_template", "question_count"}

TASK_CONTRACTS = {
    # 模式一：沿链生长（画布首发、带字修订、空字重跑、配方卡、direct 同一引擎）
    "card_generate": {
        "mode": 1, "model_role": "agent", "requires_anchor": True,
        "allow_skill": True, "allow_prior_knowledge": True, "allow_profile": True,
        "allowed_params": _COMMON_TASK_PARAMS | {"preview_target", "downstream"},
    },
    "card_regenerate": {
        "mode": 1, "model_role": "agent", "requires_anchor": True,
        "allow_skill": True, "allow_prior_knowledge": True, "allow_profile": True,
        "allowed_params": _COMMON_TASK_PARAMS | {"preview_target", "downstream", "old_content"},
    },
    "analysis_generate": {
        "mode": 1, "model_role": "agent", "requires_anchor": True,
        "allow_skill": True, "allow_prior_knowledge": False, "allow_profile": True,
        "allowed_params": _COMMON_TASK_PARAMS | {"preview_target", "downstream"},
    },
    # 模式二：面向画布对话 / Φ 会话
    "phi_chat": {
        "mode": 2, "model_role": "agent", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": True,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "phi_edit": {
        "mode": 2, "model_role": "agent", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": True,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "phi_create": {
        "mode": 2, "model_role": "agent", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": True,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "branch_explore": {
        "mode": 2, "model_role": "agent", "requires_anchor": True,
        "allow_skill": True, "allow_prior_knowledge": False, "allow_profile": True,
        "allowed_params": _CONTENT_TASK_PARAMS | {
            "branch_id", "branch_type", "branch_label", "source_module", "parent_id",
            "graph_path", "legacy_prompt", "preview_target",
        },
    },
    # 模式三：独立加工（默认零画像、零旧知、零闲聊历史；第④格恒空）
    "quiz_generate": {
        "mode": 3, "model_role": "quiz", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allow_topic_focus": True,
        "allowed_params": _CONTENT_TASK_PARAMS | {"topic_focus"},
    },
    "quiz_grade": {
        "mode": 3, "model_role": "quiz", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "quiz_explain": {
        "mode": 3, "model_role": "quiz", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "knowledge_summary": {
        "mode": 3, "model_role": "descriptor", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS,
    },
    "formula_meaning": {
        "mode": 3, "model_role": "descriptor", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS | {"latex", "error"},
    },
    "formula_fix": {
        "mode": 3, "model_role": "agent", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS | {"latex", "error"},
    },
    "knowledge_extract": {
        "mode": 3, "model_role": "descriptor", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "allowed_params": _CONTENT_TASK_PARAMS | {"messages"},
    },
    # 显式画像候选提取（L6-18 独立任务）：不是 knowledge_extract 的默认搭车行为
    "profile_candidates": {
        "mode": 3, "model_role": "descriptor", "requires_anchor": False,
        "allow_skill": False, "allow_prior_knowledge": False, "allow_profile": False,
        "explicit_profile_task": True,
        "allowed_params": _CONTENT_TASK_PARAMS | {"messages"},
    },
}

TASK_KIND_ALIASES = {
    "quiz_score": "quiz_grade",
    "fix_formula": "formula_fix",
}

# HTTP 入口禁止客户端自报备料模式或内部覆盖；`mode` 键一律由契约表决定。
_FORBIDDEN_SELF_REPORT_KEYS = ("contract_overlay",)


def canonical_task_kind(value) -> str:
    if not isinstance(value, str):
        return ""
    key = value.strip()
    return TASK_KIND_ALIASES.get(key, key)


def validate_task_order_gate(task_order: dict, *, purpose: str = "send") -> dict:
    """统一任务单校验与锚门禁矩阵（A-2.5 / D5-4）：send 与 preview 共用。

    顺序固定：形状校验 → 契约表查找 → 禁自报内部字段 → topic_focus 白名单 → 锚矩阵。
    通过后返回契约条目（含规范 task_kind），不修改调用方原 dict。
    """
    if not isinstance(task_order, dict):
        raise PackagePolicyError("task_order must be an object", code="invalid_task_order")
    for bad in _FORBIDDEN_SELF_REPORT_KEYS:
        if bad in task_order:
            raise PackagePolicyError(f"{bad} 仅允许内部任务传入", code="forbidden_task_param")
    task_kind = canonical_task_kind(task_order.get("task_kind") or task_order.get("taskKind"))
    if not task_kind or task_kind not in TASK_CONTRACTS:
        raise PackagePolicyError("未知或缺失 task_kind", code="unknown_task_kind")
    contract = TASK_CONTRACTS[task_kind]

    # D5-4：topic_focus 只准 quiz_generate 携带非空值；其他模式三任务一律拒收
    if "topic_focus" in task_order:
        raw_focus = task_order.get("topic_focus")
        has_focus = raw_focus is not None and raw_focus != "" and raw_focus != []
        if has_focus and (contract["mode"] != 3 or not contract.get("allow_topic_focus")):
            raise PackagePolicyError(
                "topic_focus 仅允许 quiz_generate 接收",
                code="topic_focus_forbidden",
            )
        if contract["mode"] != 3 and "topic_focus" in task_order:
            raise PackagePolicyError(
                "模式一/二任务不接受 topic_focus",
                code="topic_focus_forbidden",
            )

    if contract["requires_anchor"]:
        if task_kind == "branch_explore":
            has_branch_anchor = bool(
                task_order.get("branch_id") or task_order.get("branchId")
                or task_order.get("graph_path") or task_order.get("graphPath")
                or task_order.get("legacy_prompt") and task_order.get("session_id")
            )
            if purpose == "send" and not has_branch_anchor and not task_order.get("preview_target"):
                raise PackagePolicyError("anchor_required", code="anchor_required")
        elif contract["mode"] == 1:
            canvas_id = task_order.get("canvas_id") or task_order.get("session_id")
            node_id = task_order.get("node_id")
            # 预览兼容入口（旧 GET query 无 node_id）允许显式 preview_target；实发必须真锚
            if not (task_order.get("preview_target") and purpose != "send"):
                if not canvas_id or not node_id:
                    raise PackagePolicyError("anchor_required", code="anchor_required")
    return dict(contract, task_kind=task_kind)


def mode_for_task_kind(task_kind: str) -> int:
    contract = TASK_CONTRACTS.get(canonical_task_kind(task_kind)) or {}
    return int(contract.get("mode") or 0)
