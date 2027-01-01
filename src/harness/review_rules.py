"""评审纯规则：错误分类、模型输出解析与相位/焦点/范围校验闸门（#603 纯函数块）。

从 harness.review 按方案 Y 拆出的平级模块：只做确定性规则判定，不发起模型调用、
不落盘；跨模块共享函数一律经模块属性调用（避免按值绑定导致补丁失效）。
"""

from __future__ import annotations

import logging
import re
from typing import Any, Dict

from . import json_utils, review_history, review_ops, review_phase, selfcheck, tools

logger = logging.getLogger("harness.review_rules")

_REASONING_ONLY_RETRY_REASON = (
    "上一轮没有正式回复：整轮输出都花在思考上，正文为空。"
    "请直接给出结果——需要改图就调用工具提交 operations，"
    "不需要改图就用一两句话说明结论；不要只输出思考过程。"
)
_EMPTY_REPLY_RETRY_REASON = (
    "上一轮正文为空，没有给出任何结果。请直接给出结果——"
    "需要改图就调用工具提交 operations，不需要改图就用一两句话说明结论。"
)


_ERROR_KIND_RULES = (
    ("auth", re.compile(
        r"\b40[13]\b|invalid api key|unauthorized|autherror|invalid credential|"
        r"credential|token expired|invalid token|access token|bearer|"
        r"令牌|身份验证|鉴权|认证|密钥|无权限", re.I)),
    ("rate_limit", re.compile(
        r"\b429\b|rate limit|freeusagelimit|too many requests|quota|限流|额度", re.I)),
    ("timeout", re.compile(r"timeout|timed out|超时|已停止", re.I)),
    ("model_config", re.compile(
        r"unknown provider|base_url|not configured|请先配置|未配置|模型配置|"
        r"invalid model", re.I)),
    ("model_unavailable", re.compile(
        r"\b50[0-4]\b|server_error|service unavailable|upstream request failed|"
        r"overloaded|模型不可用|上游模型不可用", re.I)),
    ("bad_request", re.compile(
        r"\b400\b|bad request|invalid_request|请求参数|request invalid", re.I)),
    ("context_limit", re.compile(r"快照过大|图太大|token|预算|上下文", re.I)),
    ("internal", re.compile(r"内部错误|internal|nonetype|has no attribute", re.I)),
    ("parse", re.compile(r"解析|parse|json|缺少有效内容|截断", re.I)),
)


def classify_harness_error(value: Any) -> str:
    """把上游/内部错误文本归到稳定小类（见 _ERROR_KIND_RULES）。

    只做文本归类，不改变抛错与重试语义；空文本返回空串（不算错误）。
    """
    text = str(value or "")
    if not text.strip():
        return ""
    for kind, pattern in _ERROR_KIND_RULES:
        if pattern.search(text):
            return kind
    return "unknown"


def _parse_plan_output(
    raw: Dict[str, Any], last_raw: str, reasoning_only_seen: bool,
    current_tools, phase: str, attempt: int, retries: int,
) -> Dict[str, Any]:
    """执行阶段：把一次模型输出解析成操作批/摘要/达成清单，或追问、重试信号。

    返回三态 dict：
    - {"kind":"ok","ops","summary","checklist","tool_errors"}——解析成功；
    - {"kind":"clarify","summary","clarify"}——T263 访谈 ask_user 或 JSON clarify，
      主流程用 _clarify_result_payload 组装返回（追问轮零操作）；
    - {"kind":"retry","errors"}——解析失败/末次前的 tool_calls 失败，带反馈重试。"""
    pending_tool_errors = []
    # T236：本趟尝试里解析失败的 tool_calls——末次放行时降级成 warnings
    # （见 _assemble_result_with_selfchecks）。每次尝试重新初始化，重试成功不得带上轮残留。
    pending_checklist: list = []
    if raw.get("tool_calls"):
        raw_ops, tool_errors = tools.parse_tool_calls(raw["tool_calls"])
        # T263 访谈协议：创造模式的 ask_user＝追问，立即结束本轮返回前端
        # （与 JSON clarify 同出口）；访谈轮不夹带配方/图操作，其余调用一并忽略
        ask_op = next(
            (o for o in raw_ops if isinstance(o, dict) and o.get("op") == "ask_user"),
            None,
        ) if phase == "preset" else None
        if ask_op:
            ask_summary = review_history._clamp_display_summary(str(raw.get("content") or "").strip())
            if review_history._looks_like_machine_text(ask_summary):
                ask_summary = ""
            return {
                "kind": "clarify",
                "summary": ask_summary,
                "clarify": {"questions": ask_op.get("questions") or []},
            }
        pending_tool_errors = tool_errors
        if tool_errors and attempt < retries:
            logger.warning("tool_calls 解析失败: %s", tool_errors)
            return {"kind": "retry", "errors": tool_errors}
        # T236：末次尝试放行已解析出的合法 ops——tools.parse_tool_calls 逐条
        # 解析、好坏分开返回，整批丢弃会让合法操作被连坐，重试耗尽后更只剩
        # operations: []（parse_error 出口全丢）。此时失败项转 warnings，
        # 与孤立节点/进阶链「有重试机会就重试、末次降 warnings」同体例；
        # 不能留 errors：errors 非空前端 harness-run.js:604 整批抛错，
        # 合法操作照样应用不上。
        if tool_errors:
            logger.warning("tool_calls 末次放行合法 ops，失败项降级 warnings: %s", tool_errors)
        # T118：content 里常是模型独白/配方键名等机器文本（创造模式
        # create_recipe 高发），与纯文字分支同口径 clamp＋机器文本判定；
        # 空/机器文本回落计数摘要（结果组装处的 _fallback_summary）
        summary = review_history._clamp_display_summary(str(raw.get("content") or "").strip())
        if review_history._looks_like_machine_text(summary):
            summary = ""
        # 路径二第二步：工具通道下 checklist 从 content 的 JSON 外壳惰性
        # 提取（模型自报、可选）。外壳里同时给了人话 summary 就用它顶替
        # 整段 JSON 文本（否则会被机器文本判定整段丢掉）；纯散文 content
        # 解析不出 dict，零影响。
        content_payload = json_utils.extract_json(str(raw.get("content") or ""))
        if isinstance(content_payload, dict) and isinstance(content_payload.get("checklist"), list):
            pending_checklist = selfcheck.normalize_checklist(content_payload.get("checklist"))
            if pending_checklist and isinstance(content_payload.get("summary"), str) and str(content_payload.get("summary") or "").strip():
                summary = review_history._clamp_display_summary(str(content_payload["summary"]).strip())
    else:
        payload = json_utils.extract_json(last_raw)
        # T412：空正文轮（content 为空、无 tool_calls）不是「模型选了纯文字回答」，
        # 而是失败轮——推理模型会把输出预算全花在思维链上（实测 glm-5.3-flash
        # 两次 84s/76s 的 completion_tokens 恰为上限 4000、正文零字符）。判定
        # 与相位/意图词无关：「整理一下」不在 MODIFY_HINTS 里，旧逻辑直接落占位
        # 文案、图一点没动。只要还有重试机会就先定向重试；若本轮确实只吐了
        # 思考（reasoning_only_seen），主链会把重试轮思考档压到 RETRY_THINKING_LEVEL
        # ——否则同一预算下会再空一次。纯空正文（无思考可证）重试维持原档。
        if payload is None and not last_raw.strip() and attempt < retries:
            return {
                "kind": "retry",
                "reasoning_only": bool(reasoning_only_seen),
                "errors": [{
                    "index": "reply",
                    "op": "reasoning_only" if reasoning_only_seen else "empty",
                    "reason": (
                        _REASONING_ONLY_RETRY_REASON if reasoning_only_seen
                        else _EMPTY_REPLY_RETRY_REASON
                    ),
                }],
            }
        if payload is None and current_tools is not None:
            # 模型选择纯文字回答（未调用工具），视为对话，不强制图操作；
            # 若文本是“JSON 外壳”（模型把 JSON 写进正文且引号未转义），只保留内层 summary
            summary = review_history._clamp_display_summary(
                review_history._extract_summary_from_json_shell(last_raw) or last_raw
            )
            if not summary.strip() and reasoning_only_seen:
                # 正文为空且只产出裸思维链（不提升为正文，2026-09-30）：
                # 给明确提示，不把推理散文当回复，也不让面板沉默
                summary = "模型这一轮只输出了思考过程，没有给出正式回复，请重试或换个说法。"
            raw_ops = []
        elif payload is None:
            logger.warning("模型输出不是合法 JSON: %s", last_raw[:300])
            return {"kind": "retry", "errors": [{"index": "parse", "op": "json", "reason": "模型输出不是合法 JSON"}]}
        elif isinstance(payload, list):
            # 模型直接输出了顶层操作数组
            raw_ops = payload
            summary = ""
        else:
            raw_ops = payload.get("operations") or payload.get("ops") or []
            if not isinstance(raw_ops, list):
                return {"kind": "retry", "errors": [{"index": "schema", "op": "operations", "reason": "operations 必须是数组"}]}
            summary = str(payload.get("summary") or "").strip()
            # 路径二第二步：JSON 通道的 checklist 是顶层可选字段（弱模型
            # 丢了不影响任何既有行为——selfcheck.normalize_checklist 坏形态回 []）
            pending_checklist = selfcheck.normalize_checklist(payload.get("checklist"))
            if isinstance(payload.get("clarify"), dict):
                # T263：clarify 归一化——兼容旧单问 {question, options} 与新多问
                # {questions:[...]}；全部问题为空不返回（落到下方空操作路径走重试反馈）
                clarify_payload = tools.normalize_ask_questions(payload["clarify"])
                if clarify_payload:
                    return {"kind": "clarify", "summary": summary, "clarify": clarify_payload}
    return {
        "kind": "ok",
        "ops": raw_ops,
        "summary": summary,
        "checklist": pending_checklist,
        "tool_errors": pending_tool_errors,
    }


def _normal_op_hits_focus(op: Dict[str, Any], focus_set: set) -> bool:
    """P1-4：normal 阶段单条 op 是否触碰/命中 focus 节点（按 op 类型取真实目标与端点）。"""
    if not isinstance(op, dict):
        return False
    name = str(op.get("op") or op.get("type") or "")
    refs = []
    if name in ("update_node", "delete_node", "restore_node"):
        refs.append(op.get("id") or op.get("node_id"))
    elif name in ("add_edge", "remove_edge", "update_edge"):
        refs.extend([op.get("from"), op.get("to")])
    elif name == "create_eval_node":
        refs.append(op.get("target_node_id") or op.get("target") or op.get("from"))
    edge_key = str(op.get("edge_key") or op.get("key") or "")
    if edge_key and "->" in edge_key:
        left, right = edge_key.split("->", 1)
        refs.extend([left.rsplit(":", 1)[0] if ":" in left else left,
                     right.rsplit(":", 1)[0] if ":" in right else right])
    return any(r and str(r) in focus_set for r in refs)


def _is_valid_confirm_restatement(text: Any, allowed_names=None) -> bool:
    """P1-4：复述确认文本校验——非空、限长（拒绝 800 字长篇/思考泄漏）、非机器文本、
    无 JSON/代码/schema 键名；若带「…」引用节点名，不得出现快照/方案外的伪造标题。
    静默降级策略不变：校验不过就不带 confirm 字段，直接出操作清单。"""
    t = str(text or "").strip()
    if not t or len(t) > 160:
        return False
    if review_history._looks_like_machine_text(t):
        return False
    # JSON 括号/代码围栏/键值结构或内部 op/schema 键名
    if re.search(r"[{}\[\]`]|\"\s*\w+\s*\"\s*:", t):
        return False
    if re.search(r"\b(?:create_node|update_node|delete_node|add_edge|remove_edge|update_edge|temp_id|recipe_id|edge_key|operations|summary)\b", t):
        return False
    names = {str(n).strip() for n in (allowed_names or []) if str(n or "").strip()}
    if names:
        for quoted in re.findall(r"「([^」]+)」", t):
            q = quoted.strip()
            if not q:
                return False
            if q not in names and not any(q in n or n in q for n in names if len(n) >= 2):
                return False
    return True


def _enforce_phase_gates(
    raw_ops: list, phase: str, instruction: str, summary: str,
    current: Dict[str, Any], full_snapshot: Dict[str, Any], focus_node_ids,
    attempt: int, retries: int,
) -> tuple:
    """执行阶段：相位白名单过滤与遵从校验——preset 三件套约束、chat 保险丝、
    evaluate 单类过滤、create_eval_node 禁区、焦点遵从、apply 必须出操作、
    选中即范围硬闸。返回 (raw_ops, summary, retry_errors, scope_dropped)：
    retry_errors 非空＝带反馈重试（对应主链原 `continue`，含末次也重试的 preset
    越权）；chat 保险丝会改写 summary（要带上返回）；scope_dropped 供 warnings
    与复述确认的 reason=scope 使用。"""
    # 归一化操作名与字段别名：action/operation/type -> op；node_id -> id
    normalized_ops = []
    for op in raw_ops:
        if not isinstance(op, dict):
            normalized_ops.append(op)
            continue
        op = dict(op)
        op["op"] = str(op.get("op") or op.get("action") or op.get("operation") or op.get("type") or "")
        if not op.get("id") and op.get("node_id"):
            op["id"] = op.get("node_id")
        normalized_ops.append(op)
    raw_ops = normalized_ops

    if phase == "preset":
        # 创造模式（P3）：只放行配方三件套＋「放一个试试」的配方实例 create_node；
        # 模型若跑偏去改普通图节点，带反馈重试而不是静默丢弃。
        # T320 翻案（2026-10-14）：add_edge 受约束放行——to 必须是本批带 recipe_id 的
        # create_node 的 temp_id、from 必须不是（「画布既有材料 → 本次新放实例」单向），
        # 其余图操作照旧剥掉带反馈重试；护栏落在这里而非只靠提示词
        preset_temp_ids: set = set()
        for _op in raw_ops:
            if not isinstance(_op, dict) or _op.get("op") != "create_node":
                continue
            if not str(_op.get("recipe_id") or _op.get("recipeId") or ""):
                continue
            _node_payload = _op.get("node") if isinstance(_op.get("node"), dict) else {}
            _temp = str(_op.get("temp_id") or _op.get("id") or _node_payload.get("temp_id") or "").strip()
            if _temp:
                preset_temp_ids.add(_temp)
        preset_ops = [
            op for op in raw_ops
            if isinstance(op, dict) and (
                op.get("op") in ("create_recipe", "update_recipe", "delete_recipe")
                or (op.get("op") == "create_node" and str(op.get("recipe_id") or op.get("recipeId") or ""))
                or (op.get("op") == "add_edge"
                    and str(op.get("to") or "") in preset_temp_ids
                    and str(op.get("from") or "") not in preset_temp_ids)
            )
        ]
        dropped = len(raw_ops) - len(preset_ops)
        if dropped:
            gate_error = {
                "index": "phase",
                "op": "preset",
                "reason": f"创造模式只允许配方操作（create_recipe / update_recipe / delete_recipe / 带 recipe_id 的 create_node），外加从画布既有节点接进本次新放实例的 add_edge（to 写新实例 temp_id、from 写快照既有节点，禁止既有节点之间互连或反向），本次丢弃了 {dropped} 个越权图操作",
            }
            if attempt < retries:
                return raw_ops, summary, [gate_error], []
            # 末次尝试放行合法配方操作、越权项丢弃并在 summary 注明（T236 体例：
            # scope 闸同款末次出口）——此前末次也整批拒，批内合法 recipe 操作
            # 全部随葬 parse_error
            return preset_ops, (str(summary or "") + "\n\n（" + gate_error["reason"] + "）").strip(), [], []
        raw_ops = preset_ops
    if phase == "chat":
        # 答疑模式保险丝：红线 prompt 失效时的服务端兜底——图操作一律清空，
        # 不带反馈重试（答疑本就不该产出操作）；summary 里注明，避免「嘴上说改了」
        if raw_ops:
            summary = (str(summary or "") + "\n\n（答疑模式不改图：已忽略其中的图操作，需要修改请切回「编辑」模式）").strip()
            raw_ops = []
    if phase == "forge":
        # 技能工坊（2026-11-17）：产物是一条技能文件，不是图操作。模型若顺手产了
        # 图操作一律清空并注明（与 chat 保险丝同一手法，不带重试——它不是跑偏，
        # 而是「这条相位本来就没有图操作」）。
        if raw_ops:
            summary = (str(summary or "") + "\n\n（技能工坊只造技能，不改图：已忽略其中的图操作，需要改图请切回「编辑」模式）").strip()
            raw_ops = []
    if phase == "evaluate":
        raw_ops = [
            op for op in raw_ops
            if isinstance(op, dict) and op.get("op") == "create_eval_node"
        ]
    elif phase in ("normal", "apply", "coach"):
        eval_ops = [
            op for op in raw_ops
            if isinstance(op, dict) and op.get("op") == "create_eval_node"
        ]
        if eval_ops:
            if phase == "normal":
                reason = "正常审阅不能创建 AI 评价节点，请改用“评价/建议”类指令"
            elif phase == "coach":
                reason = "课程表体检只做结构修复（补先修连线/扩进阶链），不要创建 AI 评价节点"
            else:
                reason = "应用阶段不能创建 AI 评价节点，请根据已有评价节点执行真实修改"
            return raw_ops, summary, [{
                "index": "phase",
                "op": "create_eval_node",
                "reason": reason,
            }], []

    # ---- 焦点遵从校验：指定了重点节点却全部未命中时，带反馈重试 ----
    focus_set = {str(f) for f in (focus_node_ids or []) if str(f)}
    if phase == "evaluate" and raw_ops and focus_set and attempt < retries:
        eval_targets = {str(op.get("target_node_id") or "") for op in raw_ops}
        if not eval_targets & focus_set:
            focus_labels = [
                str(n.get("label") or n.get("id"))
                for n in current.get("nodes") or []
                if str(n.get("id")) in focus_set
            ]
            return raw_ops, summary, [{
                "index": "evaluate",
                "op": "create_eval_node",
                "reason": "评价目标未命中用户指定的重点节点（"
                          + "、".join(focus_labels) + "）。只评价这些节点，不要评价其他节点",
            }], []

    if phase == "evaluate" and not raw_ops:
        if attempt < retries and not review_phase._refusal_explained(summary):
            return raw_ops, summary, [{
                "index": "evaluate",
                "op": "create_eval_node",
                "reason": "评价阶段必须生成 create_eval_node 操作，不要只返回文字或空操作",
            }], []

    if phase == "normal" and not raw_ops and review_phase._has_edit_intent(instruction) and not review_phase._detect_undo_intent(instruction):
        if attempt < retries and not review_phase._refusal_explained(summary):
            return raw_ops, summary, [{
                "index": "normal",
                "op": "operation",
                "reason": "指令包含明确的修改意图（新增/删除/修改/补充等），请输出真实图操作，不要只返回文字",
            }], []

    if phase == "normal" and raw_ops and focus_set and attempt < retries:
        # P1-4：不再只盯 update_node——delete_node/边类端点/create_eval_node 等任一
        # 命中 focus（含「新建节点 add_edge from focus」）即算遵从；全批零命中才重试。
        if not any(_normal_op_hits_focus(op, focus_set) for op in raw_ops):
            focus_labels = [
                str(n.get("label") or n.get("id"))
                for n in current.get("nodes") or []
                if str(n.get("id")) in focus_set
            ]
            has_upd = any(isinstance(op, dict) and op.get("op") == "update_node" for op in raw_ops)
            first_op = next((str(op.get("op")) for op in raw_ops if isinstance(op, dict) and op.get("op")), "operation")
            return raw_ops, summary, [{
                "index": "normal",
                "op": "update_node" if has_upd else first_op,
                "reason": "修改目标未命中用户指定的重点节点（"
                          + "、".join(focus_labels) + "）。请改为修改这些节点",
            }], []

    if phase == "apply" and not raw_ops:
        if attempt < retries:
            return raw_ops, summary, [{
                "index": "apply",
                "op": "update_node",
                "reason": "应用阶段必须根据 ai_eval 节点输出真实修改操作（update/delete/add_edge/remove_edge/update_edge），不要只返回文字",
            }], []

    # ---- 选中即范围硬闸（阶段1-2，2026-10-19）----
    # 选中集从提示词软提示升级为校验器硬闸：范围外既有节点的改动先带
    # 反馈软重试（模型还有机会自己纠正），末次尝试剔除并落 warnings
    # （T236 体例：不静默丢弃也不整批失败）。批内新建节点不算越界。
    # 步骤 4（2026-12-12，D1=A）：边类 op 放宽为「至少一端在范围内」，只选 A
    # 说「把 A 和 B 连起来」不再被旧口径（add_edge 两端都须选中）剔掉。
    # scope_ids 取 full_snapshot（current 可能被焦点收缩/压缩替换过）。
    scope_ids_all = [str(s) for s in (full_snapshot.get("scope_node_ids") or [])]
    scope_dropped: list = []
    if scope_ids_all and phase in review_ops.SCOPE_GATE_PHASES and raw_ops:
        kept_ops, dropped_items = review_ops.split_ops_by_scope(current, raw_ops, scope_ids_all)
        if dropped_items and attempt < retries:
            labels_all = "、".join(
                label for item in dropped_items for label in item["labels"]
            )[:300]
            return raw_ops, summary, [{
                "index": "scope",
                "op": str(dropped_items[0]["op"].get("op") or ""),
                "reason": f"以下操作触及未选中的节点（{labels_all}）：本次只允许改动选中的节点"
                          "（连线至少一端要在选中范围内），请去掉对这些节点的修改，只保留对选中节点的操作",
            }], []
        if dropped_items:
            raw_ops = kept_ops
            scope_dropped = dropped_items
    return raw_ops, summary, [], scope_dropped

