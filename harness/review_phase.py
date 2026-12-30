"""Φ 相位与意图识别（T82 关键词表超集契约）＋撤销意图/逆操作过滤。

自 review.py 拆出（2026-10-04，T163）：全部为纯函数与常量，不触模型、不触 IO；
调用方与 tests 仍经 harness.review 导入（那边已 re-import）。tests/test_harness_loop.py
的 T82 用例逐词钉住关键词表覆盖，改表先读那边。
"""

from .core import normalize_snapshot
from .tools import (
    DRY_RUN_TOOL_NAME,
    GRAPH_QUERY_TOOL_NAMES,
    GRAPH_STATS_TOOL_NAME,
    KB_TOOL_NAMES,
)

# T82 收敛（后端半边）：相位识别权归 _detect_phase 一处。前端 payload 只直通
# chat/preset/apply/expand，normal/evaluate 的本地猜测一律降级为 normal——所以
# 下面四张关键词表必须覆盖前端旧正则的每一个分支（超集，缺词＝识别退化；
# 逐词覆盖由 tests/test_harness_loop.py 的 T82 用例钉住）。
EVALUATE_HINTS = (
    "评价", "建议", "反馈", "点评", "指出", "哪里需要改进",
    "挑错", "有问题吗", "对不对", "哪里不对", "帮我看看",
)
APPLY_HINTS = ("应用建议", "采纳建议", "按建议", "执行建议", "应用评价", "按评价")
MODIFY_HINTS = (
    "修改", "改成", "更正", "纠正", "重写", "更新", "删掉", "删除",
    "补充", "新增", "创建", "连接", "加上", "加一个", "补一个", "改进", "完善",
    # T413：「补」类编辑意图必须带宾语/补语才收（补一句/补上/补进…）。
    # 不收单字「补」，避免「补课/补习/补充一下」这类正常答疑被误判。
    "补一句", "补一段", "补一条", "补一行", "补一点", "补个",
    "补上", "补进", "补入", "补齐", "补全",
)
EXPAND_HINTS = ("拓展", "进阶", "延伸学习", "深入学习", "深化")
# 路径六第 2 档（2026-10-09）：学习教练——课程表体检报告相位。关键词刻意收窄
# 且不与既有四表重叠（体检/课程表/学习路线……都不在 EVALUATE/MODIFY/EXPAND 词
# 表里），避免偷既有相位；自动识别排在 expand 之后 evaluate 之前：「拓展学习
# 路线」仍走 expand，「评价一下这张图」仍走 evaluate，只有「体检/该先学什么」
# 这类课程表级问题才进 coach。
COACH_HINTS = ("体检", "课程表", "学习路线", "学习规划", "学习计划", "先学什么")

TOOLS_USER_HINT = (
    "\n\n（本次请求支持工具调用：请优先使用提供的工具提交 operations，"
    "不要在文本里重复输出 JSON；文本内容只写一句话 summary。若工具不可用，再按上面的 JSON 结构输出。）"
)
TOOLS_AUTO_HINT = (
    "\n\n（本次支持两种回答方式：如果用户只是提问/讨论，请直接用文字回答，不需要调用工具；"
    "如果用户要求修改图，请使用工具提交 operations，文本只写一句话 summary。）"
)

# ---- T93（评审路线 #8）只读查询回灌：先查图，看完了再决定改哪 ----
# 工具表含只读查询工具时（normal/expand/apply/preset），给 user 消息补的使用说明。
# 2026-10-09 优化新路径六第 1 档：并入 graph_stats（学习教练）。
# 能力反射（2026-10-26 方向 2）：工具名一律从 tools.py 的分组常量插值（工坊 B
# 范式），拼出文案与旧手写版逐字节一致——改工具名单只动 tools.py，这里自动跟。
READONLY_TOOLS_HINT = (
    "\n\n（你可以先调用只读查询工具（"
    + " / ".join(GRAPH_QUERY_TOOL_NAMES) + "）"
    "了解图中内容，用 " + " / ".join(KB_TOOL_NAMES)
    + " 检索用户的知识库与公式速查，"
    "用 " + GRAPH_STATS_TOOL_NAME
    + " 做整图学习结构体检（连通分量/链深梯度/无先修知识节点/检测薄弱点覆盖）；"
    "再输出编辑操作；查询不会修改图。）"
)
# 试改自检（2026-10-25 方向 1，DSH 对照）：编辑相位随只读提示一起拼接。
# 与工坊「先交付→看结果字段→在同一件东西上修」同一哲学——定稿前把逐条
# 错误喂回给模型，弱模型不再靠整批重试兜协议错误。
DRY_RUN_HINT_PHASES = ("normal", "apply", "coach", "expand")
DRY_RUN_TOOLS_HINT = (
    "\n\n（提交最终方案前，建议先调用 " + DRY_RUN_TOOL_NAME
    + " 工具试改：把草稿操作数组（与 operations "
    "同形状）交给系统在图副本上校验，返回逐条错误（节点 id 不存在/字段缺失/同批冲突）、"
    "范围外剔除预演与新节点未连线警告——修正后再给最终方案。试改不落图、至多 2 轮；"
    "操作数 ≥4 条或引用多个既有节点时特别值得先试改一轮。）"
)
# 技能工坊（2026-11-17，skill 第 9 版）：forge 相位的工具说明。这四项由**服务端**
# 执行（写盘也在服务端），不产图操作——所以不能沿用「要求修改图请使用工具」那段。
SKILL_TOOLS_HINT = (
    "\n\n（你可以调用技能工具，由服务端执行、不产生图操作："
    "skill_spec 查格式与现有清单、read_skill 读一条现役技能的正文、"
    "preview_skill 校验整份草稿并试跑路由（返回逐字段错误/结构体检/草稿指纹）、"
    "install_skill 把预览过的草稿入册。"
    "先查再写；预览通过并把结果讲给用户之后，等用户明确同意再入册。）"
)

# 答疑模式（2026-10-03 智能化第二期）专用的 user 消息工具说明：chat 相位工具表
# 是纯只读，通用 TOOLS_AUTO_HINT 的「用户要求修改图请使用工具」与答疑红线矛盾，
# 不能照抄——chat 只讲「先查后答、绝不改图」。工具名同样从 tools.py 反射。
HARNESS_CHAT_TOOLS_HINT = (
    "\n\n（你可以调用只读查询工具：" + " / ".join(GRAPH_QUERY_TOOL_NAMES) + " 查看图，"
    + " / ".join(KB_TOOL_NAMES) + " 检索用户的知识库与公式速查，"
    + GRAPH_STATS_TOOL_NAME + " 查整图学习结构统计——"
    "用户问「该先学什么/学习路线合不合理」时先拉它再答；"
    "先查再答，回答引用出处。当前是答疑模式：不要输出任何编辑操作，直接用文字回答。）"
)
UNDO_HINTS = (
    "撤销", "回退", "恢复", "还原", "撤回", "不要刚才", "重来",
    "改回去", "改回", "退回", "退回去", "撤掉", "撤了", "不要了",
    "刚加的", "删掉刚才", "undo", "rollback",
)


def _detect_undo_intent(instruction: str) -> bool:
    text = str(instruction or "")
    return any(hint in text.lower() for hint in UNDO_HINTS)


# ---- T226：确定性撤销的「短指令」门槛 ----
# UNDO_HINTS 是宽泛子串匹配，「这个公式不要了，删掉它」「把公式恢复成正确写法」
# 这类**复合编辑指令**会误命中撤销词 → 图被确定性回滚、summary 还谎报「已撤销
# 上一步修改」。修法：给确定性撤销加「指令足够短」门槛，配在 review.py:1018
# 使用处（_detect_undo_intent 函数内部**不动**——它还有 review.py:1605 的
# 「编辑意图重试」判定在用，改内部会顺带改掉那处语义）。
# 取舍一：长指令＝复合编辑指令，交给模型带上下文自行判断；「命中即不调模型」的
# 拍板对短指令原样保留。
# 取舍二：前端「↩ 撤销上一条」按钮的实际文案是「撤销刚才的修改，恢复原样」
# （12 字符，harness-run.js undoLastHarnessEdit 实发），语义却毫不含糊就是撤
# 上一步；而误报示例「把公式恢复成正确写法」只有 10 字符——**任何纯长度阈值
# 都无法同时放行前者又分流后者**。故对明确指回「上一步」的指令放开长度限制
# （回溯标记均出自本表撤销语族：刚才/刚加/上一步…）。复合编辑指令不会指回
# 上一步，两者可分。
UNDO_MAX_INSTRUCTION_CHARS = 8
_PREVIOUS_STEP_MARKERS = ("刚才", "刚刚", "刚加", "上一步", "上一次")


_UNDO_NEGATION_OR_QUESTION_MARKERS = (
    "别撤销", "不要撤销", "先别撤销", "不用撤销", "不必撤销", "无需撤销", "取消撤销",
    "别撤回", "不要撤回", "别回退", "不要回退", "别恢复", "不要恢复", "别还原",
    "别退回", "别改回", "别撤", "不要撤", "不用撤",
    "吗", "呢", "嘛", "?", "？", "怎么", "如何", "什么", "为何", "为什么",
    "能否", "可以不", "是不是", "是否", "要不要", "该不该",
)


_UNDO_COMPOUND_ACTION_MARKERS = (
    "删", "去掉", "移除", "改成", "改为", "修改成", "替换",
    "新建", "新增", "添加", "加上", "连线", "断开", "重画", "重生成",
    "顺便", "同时", "并且", "然后", "再把", "再改", "再删", "再加",
    "delete", "remove", "create", "add ", "change ",
)


def _is_unambiguous_undo(text: str) -> bool:
    """指令是否构成无歧义撤销（T226 + R-L5-2 严格门槛）。

    拒绝含否定/疑问/复合编辑从句的指令（如「别撤销」「撤销吗」「撤销刚才的修改，把节点删了」
    「刚才那个公式不要了，删掉它」），仅放行明确指回上一步且不含额外编辑意图的纯撤销指令。
    """
    s = str(text or "").strip()
    if not s:
        return False
    lower = s.lower()
    if any(marker in lower for marker in _UNDO_NEGATION_OR_QUESTION_MARKERS):
        return False
    cleaned = lower.rstrip("。！!，,.;； ")
    strict_exact = {
        "撤销", "撤销吧", "撤回", "回退", "回退一下", "恢复", "恢复原样", "还原",
        "撤掉", "撤了", "不要了", "改回去", "改回", "退回", "退回去", "重来",
        "撤销上一步", "撤销上一条", "撤销本次", "撤销修改", "撤销全部",
        "回退上一步", "撤回上一步", "撤销刚才的修改", "撤销刚才的修改，恢复原样",
        "把刚才所有修改全部撤销", "undo", "rollback",
    }
    if cleaned in strict_exact:
        return True
    # 拒绝含额外编辑/删除动作或未命中白名单的逗号/分号复合句
    if any(marker in lower for marker in _UNDO_COMPOUND_ACTION_MARKERS):
        return False
    if any(marker in s for marker in _PREVIOUS_STEP_MARKERS) and len(s) <= 24:
        return True
    return False


def _filter_inverse_by_targets(inverse_ops: list, targets, snapshot=None) -> list:
    targets = {str(item) for item in (targets or []) if str(item)}
    if not targets:
        return inverse_ops
    edge_ends = {}
    if snapshot is not None:
        try:
            norm = normalize_snapshot(snapshot)
            for e in norm["edges"]:
                key = str(e.get("key") or "")
                if key:
                    edge_ends[key] = {str(e.get("from") or ""), str(e.get("to") or "")}
        except Exception:
            edge_ends = {}
    kept = []
    for op in inverse_ops:
        ids = [op.get("id"), op.get("from"), op.get("to"), op.get("temp_id"), op.get("force_id")]
        if any(str(item) in targets for item in ids if item):
            kept.append(op)
            continue
        ek = str(op.get("edge_key") or op.get("key") or "")
        ends = edge_ends.get(ek)
        if ends and ends & targets:
            kept.append(op)
    if kept:
        # 恢复对成对判定：保住 add_edge(T->D) 时，它端点 D 的 restore_node 也
        # 必须一起保——只留边不留节点，build_next_snapshot 会报「终点不存在」，
        # 这条边从此撤不回来（09-20 修复）
        kept_ends = set()
        for op in kept:
            if str(op.get("op") or "") == "add_edge":
                for end in (op.get("from"), op.get("to")):
                    if end:
                        kept_ends.add(str(end))
        if kept_ends:
            for op in inverse_ops:
                if str(op.get("op") or "") == "restore_node" \
                        and str(op.get("id") or "") in kept_ends and op not in kept:
                    kept.append(op)
    return kept


def _undo_scope(instruction: str, focus_node_ids) -> str:
    """Decide how much history an undo request should revert.

    - 'full': 撤销全部/所有修改（回到最初快照）
    - 'targeted': 指定了目标节点，且表达“恢复原样/改回去/撤掉”等上下文反悔
      —— 撤销该目标相关的全部历史改动，保留其它改动
    - 'last': 只撤销上一步修改
    """
    text = str(instruction or "")
    if "全部" in text or "所有" in text:
        return "full"
    if focus_node_ids and any(k in text for k in (
        "恢复", "还原", "原样", "改回", "退回", "撤掉", "撤了", "不要了", "刚加的", "那边",
    )):
        return "targeted"
    return "last"
def _has_edit_intent(text: str) -> bool:
    """True when the instruction contains explicit graph-edit verbs."""
    return any(hint in str(text or "") for hint in MODIFY_HINTS)


# 模型用文字解释"为什么不做操作"时的特征词：目标不存在/已满足/受保护/无内容等。
# 此时再强制重试只是浪费一次模型调用（线上即数十秒延迟），应直接接受空操作结果。
_REFUSAL_MARKERS = (
    "不存在", "没有找到", "未找到", "找不到", "没有名为", "无此节点", "查无",
    "只读", "无法删除", "无法修改", "不能删除", "不能修改", "受保护", "不适合", "不宜",
    "已存在", "已经存在", "已有连线", "无需重复", "重复添加", "已经是",
    "空的", "空图", "没有节点", "暂无节点", "没有可评价", "无可评价", "无从评价", "没有内容",
)


def _refusal_explained(summary: str) -> bool:
    """模型是否在 summary 里给出了不做操作的具体原因。

    空操作 + 解释 = 合法拒绝（目标不存在 / 操作已满足 / 节点只读 / 图为空），
    强制重试只会逼模型编造操作；空操作 + 无解释才视为偷懒，需要重试。"""
    text = str(summary or "").strip()
    if len(text) < 8:
        return False
    return any(marker in text for marker in _REFUSAL_MARKERS)


def _detect_phase(phase: str, instruction: str, snapshot: dict, focus_node_ids=None) -> str:
    """Choose the intended harness phase from explicit phase or instruction hints."""
    text = str(instruction or "")
    has_eval = any(hint in text for hint in EVALUATE_HINTS)
    has_modify = any(hint in text for hint in MODIFY_HINTS)
    has_expand = any(hint in text for hint in EXPAND_HINTS)
    has_apply = any(hint in text for hint in APPLY_HINTS)
    # #546：直调或非 list 形状不把字符串/整数逐字符迭代或抛 TypeError，统一按无焦点处理
    focus_list = focus_node_ids if isinstance(focus_node_ids, list) else []
    focus_ids = [str(item) for item in focus_list if str(item)]
    snap = snapshot if isinstance(snapshot, dict) else {}
    has_eval_nodes = any(node.get("kind") == "ai_eval" for node in (snap.get("nodes") or []))
    # 创造模式（P3，D-R6）：只有前端「✦ 创造模式」按钮显式锁定 phase=preset 才进入，
    # 意图词检测永不猜它——误触少、边界清楚
    if phase == "preset":
        return "preset"
    # 答疑模式（三模式切换器，2026-09-30）：显式只读通道，与 preset 同款直通，
    # 意图词检测永不改写它
    if phase == "chat":
        return "chat"
    # 课程表体检（路径六第 2 档，2026-10-09）：显式直通（battery/未来前端入口），
    # 与 preset/chat 同款——意图词检测永不改写显式 coach
    if phase == "coach":
        return "coach"
    # 技能工坊（2026-11-17，skill 第 9 版）：显式直通。**别漏这一条**——落进
    # auto_phases 之外的默认分支会被归一成 normal，模型拿到的是编辑工具表，
    # 工具定义里根本没有 skill_spec/install_skill（真机才暴露，桩测看不出来）。
    if phase == "forge":
        return "forge"
    auto_phases = ("", "auto", "normal")
    if phase == "apply" or (phase in auto_phases and has_apply and has_eval_nodes):
        return "apply"
    # 显式 expand 直通（此前 explicit expand 混在 auto_phases 里，会被评价词覆盖）
    if phase == "expand" or (phase in auto_phases and has_expand and focus_ids):
        return "expand"
    # 课程表体检的自动识别：排在 expand 之后（「拓展学习路线」归 expand）、
    # evaluate 之前（「体检/评价学习路线合不合理」归 coach——产品意图就是要
    # 报告＋建议批次，不是 evaluate 的 ai_eval 节点循环）
    if phase in auto_phases and any(hint in text for hint in COACH_HINTS):
        return "coach"
    if phase == "evaluate" or (phase in auto_phases and has_eval):
        return "evaluate"
    if phase in auto_phases and has_modify and not has_eval:
        return "normal"
    return "normal"


def resolve_locked_mode(
    user_mode: str,
    phase: str,
    instruction: str,
    snapshot: dict,
    focus_node_ids=None,
) -> tuple:
    """步骤 07（C-3 / L5-17）：显式用户模式硬锁定解析。

    注意：``user_mode`` 是前端三模式/工坊模式（chat / edit / preset / forge / auto），
    与工具提交协议 ``mode``（auto / tools / json）彻底分离，避免关闭工具表。

    返回 ``(effective_phase, locked)``：
    - 显式 ``user_mode == "chat"`` 或 ``phase == "chat"`` → 锁定 ``("chat", True)``，
      后端只给只读工具表并硬拒绝任何 edit ops；
    - 显式 ``user_mode == "preset"`` 或 ``phase == "preset"`` → 锁定 ``("preset", True)``；
    - 显式 ``user_mode == "forge"`` 或 ``phase == "forge"`` → 锁定 ``("forge", True)``；
    - 显式 ``user_mode == "edit"`` → 锁定为编辑族（保留 evaluate/apply/expand/coach
      意图识别，且绝不退化为 chat 或空快照，默认归 normal），``locked=True``；
    - ``user_mode`` 为空或 ``"auto"`` → 沿用 ``_detect_phase`` 自动识别，``locked=False``。
    """
    um = str(user_mode or "").strip().lower()
    p = str(phase or "").strip().lower()
    # 先按显式 user_mode 判定，避免 edit 模式下重试旧 chat 历史条目时被陈旧 phase='chat' 锁死
    if um == "chat":
        return "chat", True
    if um == "preset":
        return "preset", True
    if um == "forge":
        return "forge", True
    if um == "edit":
        clean_p = "normal" if p in ("chat", "preset", "forge") else p
        detected = _detect_phase(clean_p, instruction, snapshot, focus_node_ids=focus_node_ids)
        if detected in ("chat", "preset", "forge"):
            detected = "normal"
        return detected, True
    if p in ("chat", "preset", "forge"):
        return p, True
    return _detect_phase(p, instruction, snapshot, focus_node_ids=focus_node_ids), False
