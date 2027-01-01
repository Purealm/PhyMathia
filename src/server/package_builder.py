"""后端统一打包台（Q5-P / R-L6-1 / A-2 / A-3）。

唯一公开入口：`build_package(task_order, account, *, purpose='send')`。
- 纯函数：自身零写盘、零模型请求、不刷画像 `lastUsedAt`、不触发滚动摘要或 Skill 统计；
- 预览与实发走同一份打包逻辑，返回值（含 messages 与 manifest）逐字一致；
- 只读账号数据：模式一从服务端已确认画布图沿实线取材、T5-B 从节点版本账取旧文；
- Skill 与难度/风格后缀统一挂在末条 user 尾部（T4 前缀缓存不变量）。
"""

from __future__ import annotations

import base64
import re
from typing import Any

from . import accounts, concept, config, context, documents, knowledge, package_policy, profile, skill_refs, skill_registry, workflow_context
from .config import LEVEL_PROMPTS, build_pedagogy_suffix, resolve_level, resolve_style
from .llm_common import estimate_tokens
from .prompts import (
    DUAL_PERSPECTIVE_RECIPE_PROMPT,
    GENERAL_ANSWER_SYSTEM,
    UNIVERSAL_BASE_PROMPT,
    branch_system_prompt,
)

# 首批保守默认可调的打包策略常量（集中在此，不散落各处）
REQUIREMENTS_MAX_CHARS = 2000
UPSTREAM_MAX_ITEMS = 12
UPSTREAM_ITEM_MAX_CHARS = 800
UPSTREAM_FULL_MAX_CHARS = 6000
SOURCE_UPSTREAM_MAX_CHARS = 2000
LINKED_REF_ITEM_MAX_CHARS = 1200
PRIOR_KNOWLEDGE_MAX_ITEMS = 3
PRIOR_KNOWLEDGE_ITEM_MAX_CHARS = 140
PRIOR_KNOWLEDGE_MAX_CHARS = 600
RECIPE_PROMPT_MAX_CHARS = 2000
PROMPT_TEMPLATE_MAX_CHARS = 8000

_IMAGE_DATA_URL_RE = re.compile(r"^data:image/(?:png|jpeg|webp);base64,", re.I)

_MODE3_SYSTEM = {
    "quiz_grade": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：题目评分\n根据给定题目、作答与参考答案客观批改，给出得分依据与简要评语，只输出评分结果要求的内容。",
    "quiz_explain": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：题目解析\n围绕给定题目写清楚解题关键步骤与易错点，不引入无关扩展。",
    "knowledge_summary": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：知识摘要\n只依据给定原文提炼关键结论，不改写成学习卡片 XML。",
    "formula_meaning": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：公式释义\n只解释给定公式的含义、符号与适用条件，不编造原文没有的前提。",
    "formula_fix": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：公式修复\n修复给定 LaTeX 公式的语法错误，优先输出修复后的合法 LaTeX。",
    "knowledge_extract": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：知识点提取\n只从给定原文提取明确出现的知识点，不猜测用户个人信息。",
    "profile_candidates": UNIVERSAL_BASE_PROMPT + "\n\n# 任务：画像候选提取\n仅在用户明确陈述个人情况时提取画像候选，不臆测。",
}


def _msg_text(msg: dict) -> str:
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
    return str(content or "")


def _node_text(node: dict) -> str:
    content = str(node.get("content") or "").strip()
    analysis = str(node.get("analysis") or "").strip()
    if node.get("kind") == "answer" and not node.get("manual") and analysis:
        return analysis
    return content or analysis


def _strip_answer_marker(text: str) -> str:
    return re.sub(r"^\s*\[苏格拉底回答\]\s*", "", str(text or "")).strip()


def _graph_edges(graph_state: dict) -> list[dict]:
    conns = graph_state.get("connections")
    if isinstance(conns, list):
        return [e for e in conns if isinstance(e, dict)]
    edges = graph_state.get("edges")
    if isinstance(edges, list):
        return [e for e in edges if isinstance(e, dict)]
    return []


def _is_solid_edge(edge: dict) -> bool:
    if edge.get("draft") or edge.get("link"):
        return False
    fp = str(edge.get("fromPort") or edge.get("from_port") or "")
    tp = str(edge.get("toPort") or edge.get("to_port") or "")
    if fp.startswith("link-") or tp.startswith("link-"):
        return False
    src, dst = edge.get("from"), edge.get("to")
    return bool(src and dst and str(src) != str(dst))


def _is_link_edge(edge: dict) -> bool:
    fp = str(edge.get("fromPort") or "")
    return bool(edge.get("link")) or fp.startswith("link-")


def _edge_key(edge: dict) -> str:
    return "{}:{}->{}:{}".format(
        edge.get("from"), edge.get("fromPort") or "out-0",
        edge.get("to"), edge.get("toPort") or "in-0",
    )


def _node_label(node: dict) -> str:
    kind = str(node.get("kind") or "")
    module_key = package_policy.normalize_module_key(node.get("moduleKey"), "")
    if kind == "user":
        return "问题"
    if kind == "direct":
        return str(node.get("title") or "直接回答")
    if kind == "answer":
        if node.get("manual"):
            return str(node.get("title") or "我的回答")
        return "苏格拉底反馈" if node.get("socraticMeta") else "问题分析"
    if kind == "source":
        return str(node.get("portLabel") or node.get("title") or "输入")
    if kind == "summary":
        return "AI 总结"
    if kind == "note":
        return str(node.get("title") or "我的总结")
    if module_key:
        return package_policy.MODULE_LABELS[module_key]
    return str(node.get("title") or node.get("label") or "上游节点")


def _collect_upstream(graph_state: dict, target_node: dict) -> tuple[list[dict], str, list[str]]:
    """沿实线收集目标节点的上游（虚线/草稿线不进喂料），返回 (entries, question, downstream_modules)。"""
    target_id = str(target_node.get("id"))
    nodes = {str(n.get("id")): n for n in (graph_state.get("customNodes") or []) if isinstance(n, dict) and n.get("id") is not None}
    solid = [e for e in _graph_edges(graph_state) if _is_solid_edge(e)]
    incoming_by_to: dict[str, list[str]] = {}
    outgoing_by_from: dict[str, list[str]] = {}
    for e in solid:
        incoming_by_to.setdefault(str(e["to"]), []).append(str(e["from"]))
        outgoing_by_from.setdefault(str(e["from"]), []).append(str(e["to"]))

    # BFS 求全部实线祖先（去重、防环），同层内按 id 稳定排序保证兄弟前缀逐字节一致
    visited = {target_id}
    queue = sorted(set(incoming_by_to.get(target_id, [])))
    ordered_ids = []
    while queue and len(ordered_ids) < 120:
        nxt = []
        for nid in queue:
            if nid in visited:
                continue
            visited.add(nid)
            ordered_ids.append(nid)
            for parent in sorted(set(incoming_by_to.get(nid, []))):
                if parent not in visited:
                    nxt.append(parent)
        queue = sorted(set(nxt))

    question = ""
    entries = []
    for nid in ordered_ids:
        n = nodes.get(nid)
        if not n:
            continue
        kind = str(n.get("kind") or "")
        content = _strip_answer_marker(_node_text(n))
        if kind == "user" and not question and not (n.get("socraticMeta") or n.get("socraticAnswer")):
            question = content
        summary = str(n.get("summary") or "").strip()
        is_source = kind == "source"
        if is_source:
            body = content[:SOURCE_UPSTREAM_MAX_CHARS]
            summary = ""
            full = True
        else:
            body = content
            full = False
            # 来源卡/反馈卡全文额度（与 A-2 T328 对齐：跟随来源卡全文）
            if kind == "answer" and not n.get("manual") and n.get("socraticMeta"):
                full = True
            cap = UPSTREAM_FULL_MAX_CHARS if full else UPSTREAM_ITEM_MAX_CHARS
            body = body[:cap]
            summary = summary[:200]
        entry = {
            "node_id": nid,
            "kind": kind,
            "module": package_policy.normalize_module_key(n.get("moduleKey"), ""),
            "label": _node_label(n),
            "summary": summary,
            "content": body,
        }
        if full:
            entry["full"] = True
        entries.append(entry)
    # 稳定排序：按图内时间戳/坐标次序而非随机遍历顺序，同时排除目标自身
    entries = [e for e in entries if e["node_id"] != target_id]
    by_id = {e["node_id"]: e for e in entries}
    ts_of = {str(n.get("id")): str(n.get("timestamp") or "") for n in nodes.values()}
    entries = sorted(by_id.values(), key=lambda e: (ts_of.get(e["node_id"], ""), e["node_id"]))
    # 总上限按整卡截（保留更近的上游，不按句硬切）
    if len(entries) > UPSTREAM_MAX_ITEMS:
        entries = entries[-UPSTREAM_MAX_ITEMS:]
    if not question:
        for e in entries:
            if e["kind"] == "user" and e["content"]:
                question = e["content"]
                break
    downstream = []
    for did in sorted(set(outgoing_by_from.get(target_id, []))):
        dn = nodes.get(did)
        if not dn:
            continue
        mk = package_policy.normalize_module_key(dn.get("moduleKey"), "")
        if mk and mk not in downstream:
            downstream.append(mk)
    return entries, question, downstream


def _linked_references(graph_state: dict, target_id: str) -> list[dict]:
    """B1：已勾选 includeInContext 的虚线只一跳采集「关系备注＋对端内容」，统一标【关联线参考】。"""
    nodes = {str(n.get("id")): n for n in (graph_state.get("customNodes") or []) if isinstance(n, dict)}
    out = []
    seen = set()
    for e in sorted((x for x in _graph_edges(graph_state) if _is_link_edge(x)), key=_edge_key):
        if not e.get("includeInContext"):
            continue
        src, dst = str(e.get("from") or ""), str(e.get("to") or "")
        peer_id = None
        if dst == target_id and src != target_id:
            peer_id = src
        elif src == target_id and dst != target_id:
            peer_id = dst
        if not peer_id or peer_id in seen:
            continue
        peer = nodes.get(peer_id)
        if not peer:
            continue
        relation = str(e.get("relation") or e.get("label") or "").strip()
        body = _strip_answer_marker(_node_text(peer))[:LINKED_REF_ITEM_MAX_CHARS]
        if not relation and not body:
            continue
        seen.add(peer_id)
        rel_part = f"（关系备注：{relation}）" if relation else ""
        text = f"【关联线参考】{_node_label(peer)}{rel_part}：{body}" if body else f"【关联线参考】{_node_label(peer)}{rel_part}"
        out.append({"edge_key": _edge_key(e), "peer_id": peer_id, "text": text})
    return out


def _prior_knowledge_block(query_text: str, account: str, session_id: str) -> tuple[str, list[str]]:
    """L1 跨会话旧知：≤3 条 summarySource∈('model','manual') 且非空摘要，硬顶字数，绝不放 local。"""
    if not str(query_text or "").strip():
        return "", []
    store = knowledge.read_knowledge_map(account)
    if not store:
        return "", []
    eligible = {}
    for kid, item in store.items():
        if not isinstance(item, dict):
            continue
        src = str(item.get("summarySource") or "")
        summary = str(item.get("summary") or "").strip()
        if src in ("model", "manual") and summary:
            eligible[str(kid)] = item
    if not eligible:
        return "", []
    ids = concept.match_concepts(query_text, eligible, limit=PRIOR_KNOWLEDGE_MAX_ITEMS, session_id=session_id)
    lines = []
    used_ids = []
    total = 0
    for kid in ids:
        item = eligible.get(str(kid))
        if not item or len(used_ids) >= PRIOR_KNOWLEDGE_MAX_ITEMS:
            continue
        title = str(item.get("title") or "").strip()[:60]
        summary = str(item.get("summary") or "").strip()[:PRIOR_KNOWLEDGE_ITEM_MAX_CHARS]
        line = f"- {title}：{summary}" if title else f"- {summary}"
        if total + len(line) + 8 > PRIOR_KNOWLEDGE_MAX_CHARS:
            continue
        lines.append(line)
        used_ids.append(str(kid))
        total += len(line)
    if not lines:
        return "", []
    return "【你之前学过】\n" + "\n".join(lines), used_ids


def _image_parts(task_order: dict, account: str) -> list[dict]:
    """打包内解析附图（纯只读）：images dataURL ＋ sourceImages 本账号可读附件原图/PDF页。"""
    parts = []
    max_count = int(getattr(config, "CHAT_IMAGES_MAX", 6))
    max_chars = int(getattr(config, "CHAT_IMAGE_B64_MAX_CHARS", 4_000_000))
    raw_images = task_order.get("images")
    if isinstance(raw_images, list):
        for item in raw_images:
            if len(parts) >= max_count:
                break
            if isinstance(item, str) and len(item) <= max_chars and _IMAGE_DATA_URL_RE.match(item):
                parts.append({"type": "image_url", "image_url": {"url": item}})
    refs = task_order.get("sourceImages")
    if refs is None:
        refs = task_order.get("source_images")
    if isinstance(refs, list) and len(parts) < max_count:
        for ref in refs:
            if len(parts) >= max_count or not isinstance(ref, dict):
                continue
            fid = str(ref.get("fileId") or "")
            if not fid or not re.fullmatch(r"[A-Za-z0-9_-]+", fid):
                continue
            try:
                loaded = documents._read_upload(fid, account)
            except Exception:
                loaded = None
            if not loaded:
                continue
            entry, content = loaded
            mime = documents.guess_upload_mime(str(entry.get("filename") or ""), entry.get("mime"))
            data = content
            if str(entry.get("filename") or "").lower().endswith(".pdf") or mime == "application/pdf":
                try:
                    page_no = max(1, int(ref.get("page") or 1))
                except (TypeError, ValueError):
                    page_no = 1
                data = documents.render_pdf_page(content, page_no)
                mime = "image/jpeg"
            if not data or mime not in ("image/png", "image/jpeg", "image/webp"):
                continue
            url = "data:%s;base64,%s" % (mime, base64.b64encode(data).decode("ascii"))
            if len(url) <= max_chars:
                parts.append({"type": "image_url", "image_url": {"url": url}})
    return parts


def _attach_images(messages: list[dict], image_parts: list[dict]) -> list[dict]:
    if not image_parts:
        return messages
    for i in range(len(messages) - 1, -1, -1):
        m = messages[i]
        if m.get("role") != "user":
            continue
        content = m.get("content")
        text = content if isinstance(content, str) else _msg_text(m)
        out = list(messages)
        out[i] = dict(m, content=[{"type": "text", "text": text}] + list(image_parts))
        return out
    return messages


def _previous_version_content(node: dict) -> str:
    """T5-B：从卡片版本账取上一版正文（前端开跑清空 content 不影响此处）。"""
    versions = node.get("versions") if isinstance(node.get("versions"), list) else []
    av = node.get("activeVersion")
    candidates = []
    if isinstance(av, int) and 0 <= av < len(versions):
        candidates.append(versions[av])
    for v in reversed(versions):
        if v not in candidates:
            candidates.append(v)
    for v in candidates:
        if isinstance(v, dict) and str(v.get("content") or "").strip():
            return str(v["content"]).strip()
    content_now = str(node.get("content") or "").strip()
    return content_now


def _summary_stats(messages: list[dict], budget_tokens: int, manifest: dict) -> dict:
    total_chars = sum(len(_msg_text(m)) for m in messages)
    est_tokens = estimate_tokens("".join(_msg_text(m) for m in messages))
    return {
        "messages": messages,
        "count": len(messages),
        "total_chars": total_chars,
        "est_tokens": est_tokens,
        "budget_tokens": budget_tokens,
        "over_budget": est_tokens > budget_tokens,
        "manifest": manifest,
    }


def _messages_tokens(messages: list[dict]) -> int:
    return estimate_tokens("".join(_msg_text(m) for m in messages))


def _build_mode1(task_order: dict, account: str, contract: dict, window: int, budget: int,
                 window_source: str) -> dict:
    task_kind = contract["task_kind"]
    canvas_id = str(task_order.get("canvas_id") or task_order.get("session_id") or "").strip()
    node_id = str(task_order.get("node_id") or "").strip()
    graph_state = context.load_graph_state(canvas_id, account) if canvas_id else None
    nodes = {}
    if isinstance(graph_state, dict):
        nodes = {str(n.get("id")): n for n in (graph_state.get("customNodes") or []) if isinstance(n, dict) and n.get("id") is not None}
    node = nodes.get(node_id)
    if node is None and isinstance(task_order.get("preview_target"), dict):
        pt = task_order["preview_target"]
        node = {"id": node_id or "preview-target", "kind": str(pt.get("kind") or "module"),
                "moduleKey": package_policy.normalize_module_key(pt.get("module"), ""),
                "title": str(pt.get("label") or "")}
    if node is None:
        raise package_policy.PackagePolicyError("目标卡片不在服务端已确认画布中", code="node_not_found")

    target_kind_raw = str(node.get("kind") or "module")
    module_key = package_policy.normalize_module_key(
        node.get("moduleKey") or task_order.get("source_module"), "")
    is_analysis = task_kind == "analysis_generate"
    target_kind_wc = "answer" if is_analysis else ("module" if target_kind_raw in ("module", "blank") and module_key else target_kind_raw)
    target_label = str(node.get("title") or (package_policy.MODULE_LABELS.get(module_key) if module_key else "") or _node_label(node))

    upstream_entries, question, downstream = _collect_upstream(graph_state or {}, node) if graph_state else ([], "", [])
    if isinstance(task_order.get("downstream"), list):
        downstream = [package_policy.normalize_module_key(x, "") for x in task_order["downstream"] if package_policy.normalize_module_key(x, "")]
    linked_refs = _linked_references(graph_state or {}, node_id) if graph_state else []

    requirements = str(node.get("requirements") or task_order.get("requirements") or "").strip()[:REQUIREMENTS_MAX_CHARS]
    wc = {
        "target": {"kind": target_kind_wc, "module": module_key, "label": target_label},
        "question": question,
        "mode": "direct" if target_kind_raw == "direct" else ("analysis" if is_analysis else "module"),
        "requirements": "",  # requirements 由打包台整段渲染一次（不走 600 截断，也不双写）
        "upstream": upstream_entries,
    }
    existing_viz = []
    if module_key == "viz" and graph_state:
        for nid, n in nodes.items():
            if nid == node_id:
                continue
            is_viz = (n.get("kind") == "module" and n.get("moduleKey") == "viz") or (n.get("recipe") or {}).get("content_kind") == "html_iframe"
            if is_viz:
                existing_viz.append({"label": _node_label(n), "summary": str(n.get("summary") or n.get("title") or "")[:100]})
        if existing_viz:
            wc["existing_viz"] = existing_viz

    wf_shared, wf_target = workflow_context.workflow_context_parts(wc)
    system_content = workflow_context.workflow_system_prompt(wc, viz_spec=bool(task_order.get("viz_spec")))

    # 参考资料区（四格②）
    ref_blocks: list[dict] = []
    if wf_shared:
        ref_blocks.append({"id": "upstream_shared", "kind": "upstream", "text": wf_shared.strip(),
                           "priority": 70, "protected": False, "ids": [e["node_id"] for e in upstream_entries]})
    for ref in linked_refs:
        ref_blocks.append({"id": ref["edge_key"], "kind": "linked_ref", "text": ref["text"],
                           "priority": 45, "protected": False})
    prior_ids: list[str] = []
    use_prior = task_order.get("use_prior_knowledge") is not False and contract.get("allow_prior_knowledge")
    if use_prior and question:
        prior_text, prior_ids = _prior_knowledge_block(question, account, canvas_id)
        if prior_text:
            ref_blocks.append({"id": "prior_knowledge", "kind": "prior_knowledge", "text": prior_text,
                               "priority": 20, "protected": False})

    # 当前任务与对话（四格③）
    task_blocks: list[dict] = []
    if wf_target:
        task_blocks.append({"id": "target_instruction", "kind": "target", "text": wf_target.strip(),
                            "priority": 100, "protected": True})

    recipe = node.get("recipe") if isinstance(node.get("recipe"), dict) else None
    recipe_extra = []
    if recipe:
        gen = recipe.get("generate") if isinstance(recipe.get("generate"), dict) else {}
        rprompt = str(gen.get("prompt") or "").strip()[:RECIPE_PROMPT_MAX_CHARS]
        rstrict = str(gen.get("strict_output") or "").strip()[:RECIPE_PROMPT_MAX_CHARS]
        node_analysis = str(node.get("analysis") or "").strip()
        if node_analysis:
            recipe_extra.append("问题分析（概要）：\n" + node_analysis[:UPSTREAM_FULL_MAX_CHARS])
        if rprompt:
            recipe_extra.append(rprompt)
        if rstrict:
            recipe_extra.append(rstrict)
    if target_kind_raw == "relation":
        recipe_extra.append("根据上游卡片写清知识联系：具体说明各卡片为什么有关（前置、特例、对偶或应用等），不用空泛关系词。")
    if requirements:
        recipe_extra.append(f"用户额外要求（优先满足）：{requirements}")
    if recipe_extra:
        task_blocks.append({"id": "extra_requirements", "kind": "instruction", "text": "\n\n".join(recipe_extra),
                            "priority": 95, "protected": True})

    old_content = _previous_version_content(node)
    revision_feedback = str(task_order.get("revision_text") or task_order.get("revisionText") or "").strip()
    intent = str(task_order.get("intent") or "").strip()
    is_revise = task_kind == "card_regenerate" or bool(revision_feedback) or intent in ("revise", "revise_with_feedback", "revision")
    if is_revise and old_content:
        direct_note = ("\n这是「直接回答」节点：若用户要求更短或只要结论，允许删掉小标题与固定分段，按问题重新定篇幅。"
                       if target_kind_raw == "direct" else "")
        regen_lines = [
            f"# 带字修订指令（目标：{target_label}）",
            "请重写整份目标正文。用户指出具体问题时只改该问题、没提到的部分尽量原样保留；提出新要求按要求调整；未说明具体问题时换种讲法整体重写，不要照抄旧文。",
            "保留公式与 Markdown 结构，公式仍按 <formula> 规范标注。" + direct_note,
            "当前旧版内容：\n" + old_content,
        ]
        if revision_feedback:
            regen_lines.append("用户的反馈或修改要求：\n" + revision_feedback[:REQUIREMENTS_MAX_CHARS])
        task_blocks.append({"id": "revision_base", "kind": "revision", "text": "\n\n".join(regen_lines),
                            "priority": 110, "protected": True})

    if is_analysis:
        task_prompt = "请分析当前问题，只输出简洁的问题概要（按上方问题分析指令格式，不输出模块正文）。"
    elif is_revise:
        task_prompt = f"请按上方修订要求重写「{target_label}」的完整正文。"
    elif target_kind_raw == "direct":
        task_prompt = f"请直接回答原始问题（目标卡片「{target_label}」）。"
    elif target_kind_raw == "summary":
        task_prompt = "请根据上游内容生成简明总结正文。"
    else:
        task_prompt = f"请生成「{target_label}」节点正文。"

    # 画像轻提示（四格④）：废止 not workflow_context 判据，按开关进固定预算小格
    profile_ids: list[str] = []
    profile_block = None
    profile_sections: list = []
    if task_order.get("use_profile") is not False and contract.get("allow_profile"):
        pctx = profile.profile_context_readonly(account)
        profile_ids = list(pctx.get("factIds") or [])
        profile_sections = list(pctx.get("sections") or [])
        if pctx.get("text"):
            profile_block = {"id": "profile", "kind": "profile", "text": pctx["text"],
                             "priority": 10, "protected": False}

    ordered_blocks = ref_blocks + task_blocks + ([profile_block] if profile_block else [])
    level = task_order.get("level") if isinstance(task_order.get("level"), str) else config.DEFAULT_LEVEL
    style = resolve_style(task_order.get("style", config.DEFAULT_STYLE))
    custom_style = task_order.get("custom_style") if isinstance(task_order.get("custom_style"), str) else ""
    pedagogy = build_pedagogy_suffix(level, style, custom_style)

    # Skill 挂载（user 尾部，pedagogy 之前）：走 skill_registry.deliver_skills 统一预算与护栏；
    # 参考文件用本地确定性匹配 compose_local（禁调模型 _pick_skill_refs，预览与实发逐字一致）。
    skill_block = ""
    skill_source = ""
    delivered_skill_ids: list[str] = []
    skill_dropped: list[str] = []
    skill_ref_files: list[str] = []
    ref_texts: list[str] = []
    if contract.get("allow_skill") and skill_registry.enabled(account):
        try:
            if is_analysis or target_kind_raw == "answer":
                menu = skill_registry.menu_block(downstream or None, account)
                if menu:
                    skill_block = menu
                    skill_source = "menu"
            else:
                raw_ids = task_order.get("skill_ids")
                if raw_ids is None:
                    # 兼容任务单里的计划技能指定（或前端 _workflowSkillPickFor 推导）
                    plan_skill = task_order.get("skill")
                    if isinstance(plan_skill, dict) and plan_skill.get("id"):
                        raw_ids = [plan_skill["id"]]
                    elif isinstance(plan_skill, str) and plan_skill.strip():
                        raw_ids = [plan_skill.strip()]
                ctx_for_skill = {
                    "target": {
                        "module": module_key,
                        "kind": target_kind_raw,
                        "recipeId": node.get("recipeId") or task_order.get("recipe_id"),
                    },
                }
                deliv = skill_registry.deliver_skills(
                    ctx_for_skill, account,
                    skill_ids=raw_ids,
                    allow_auto=bool(task_order.get("allow_auto_skill", True)),
                    task_tags=task_order.get("task_tags"),
                )
                delivered_skill_ids = list(deliv.get("skill_ids") or [])
                skill_dropped = [f"skill:{d.get('id')}:{d.get('reason')}" for d in (deliv.get("dropped") or [])]
                skill_block = deliv.get("text") or ""
                skill_source = ("manual:" if raw_ids else "auto:") + ",".join(delivered_skill_ids) if delivered_skill_ids else ""
                # 本地参考文件匹配：全局 ≤2 份 / ≤12000 字 / ≤4000 token（compose_local 内再卡 ≤4000 token）
                refs_budget_files = 2
                refs_budget_chars = 12000
                for sid in delivered_skill_ids:
                    if refs_budget_files <= 0 or refs_budget_chars <= 0:
                        break
                    rtext, rfiles = skill_refs.compose_local(
                        sid, question or target_label, account,
                        max_files=refs_budget_files, max_chars=refs_budget_chars, max_tokens=4000,
                    )
                    if rtext and rfiles:
                        ref_texts.append(rtext)
                        refs_budget_files -= len(rfiles)
                        refs_budget_chars -= len(rtext)
                        skill_ref_files.extend([f"{sid}/{fn}" for fn in rfiles])
        except Exception:
            skill_block = ""
            skill_source = ""
            ref_texts = []

    image_parts = _image_parts(task_order, account)

    def render(keep_blocks: list[dict]) -> list[dict]:
        parts = [b["text"] for b in keep_blocks if b and b.get("text")]
        user_text = ("<上下文>\n" + "\n\n".join(parts) + "\n</上下文>\n\n" if parts else "") + task_prompt
        user_text = user_text + skill_block + "".join(ref_texts) + pedagogy
        return _attach_images([{"role": "system", "content": system_content}, {"role": "user", "content": user_text}], image_parts)

    keep = list(ordered_blocks)
    messages = render(keep)
    dropped: list[str] = []
    # 预算只在打包台算一次：从低优先级整段/整张舍（保来源标签与关系备注绑定），不拆半句、不动任务指令
    while _messages_tokens(messages) > budget:
        candidates = [b for b in keep if not b["protected"]]
        if not candidates:
            break
        victim = min(candidates, key=lambda b: (b["priority"], b["id"]))
        keep = [b for b in keep if b is not victim]
        dropped.append(f"{victim['kind']}:{victim['id']}")
        messages = render(keep)

    dropped_ids = set()
    kept_upstream_ids = []
    for b in keep:
        if b.get("kind") == "upstream" and not b.get("dropped"):
            # upstream_shared 未整体被舍时，里面包含的条目均视为带入
            kept_upstream_ids.extend(b.get("ids") or [])
    dropped_knowledge = any(d.startswith("prior_knowledge:") for d in dropped)
    if dropped_knowledge:
        prior_ids = []

    sections_chars = {b["kind"]: sum(len(x["text"]) for x in keep if x["kind"] == b["kind"])
                      for b in keep if b and b.get("text")}
    manifest = {
        "mode": 1,
        "task_kind": task_kind,
        "canvas_id": canvas_id,
        "node_id": node_id,
        "target_kind": target_kind_raw,
        "module": module_key,
        "upstream_node_ids": kept_upstream_ids,
        "linked_edge_keys": [r["edge_key"] for r in linked_refs if not any(d == f"linked_ref:{r['edge_key']}" for d in dropped)],
        "prior_knowledge_ids": prior_ids,
        "profile_fact_ids": profile_ids if any(b.get("kind") == "profile" for b in keep) else [],
        "rolling_cursor": None,
        "dropped_sections": dropped + skill_dropped,
        "skill_ids": delivered_skill_ids,
        "skill_ref_files": skill_ref_files,
        "sections": sections_chars,
        "model_window_tokens": window,
        "window_source": window_source,
        "skill_source": skill_source,
    }
    return _summary_stats(messages, budget, manifest)


def _build_branch_explore(task_order: dict, account: str, contract: dict, window: int, budget: int,
                          window_source: str) -> dict:
    """支线/分支预览任务（旧 GET query 预览过渡入口也走 build_package）。"""
    prompt_text = str(task_order.get("legacy_prompt") or task_order.get("content") or task_order.get("prompt") or "")
    session_id = str(task_order.get("session_id") or task_order.get("canvas_id") or "")
    branch_id = str(task_order.get("branch_id") or "")
    branch_type = str(task_order.get("branch_type") or "")
    raw_sm = str(task_order.get("source_module") or "")
    source_module = package_policy.normalize_module_key(raw_sm, raw_sm)
    parent_id = str(task_order.get("parent_id") or "")
    graph_path = task_order.get("graph_path") if isinstance(task_order.get("graph_path"), list) else []

    system_content = branch_system_prompt(viz_spec=bool(task_order.get("viz_spec")))
    context_parts = []
    memory_block = context.rolling_memory_block(session_id, account) if session_id else ""
    if memory_block:
        context_parts.append(memory_block)
    if branch_id:
        context_parts.append(context._branch_context_instruction(branch_type, source_module, str(task_order.get("branch_label") or ""), parent_id))
    if graph_path:
        context_parts.append(context._graph_path_instruction(graph_path, source_module, branch_type))
        ub = context.tree_upstream_detail_block(session_id, graph_path, source_module=source_module, branch_id=branch_id, account=account)
        ab = context.tree_active_content_block(session_id, graph_path, source_module=source_module, branch_id=branch_id, account=account)
        if ub:
            context_parts.append(ub)
        if ab:
            context_parts.append(ab)
    if not branch_id and prompt_text:
        concept_text = concept.concept_context_text(prompt_text, session_id=session_id, account=account)
        if concept_text:
            context_parts.append(concept_text)
    profile_ids = []
    if task_order.get("use_profile") is not False:
        pctx = profile.profile_context_readonly(account)
        profile_ids = list(pctx.get("factIds") or [])
        if pctx.get("text"):
            context_parts.append(pctx["text"])

    messages = [{"role": "system", "content": system_content}]
    if session_id:
        history = context._load_session_context(
            session_id, include_socratic=False, branch_id=branch_id, branch_type=branch_type,
            source_module=source_module, parent_id=parent_id, graph_path=graph_path,
            max_rounds=3, current_prompt=prompt_text, budget_tokens=budget, account=account)
        messages.extend(history)
    level = task_order.get("level") if isinstance(task_order.get("level"), str) else config.DEFAULT_LEVEL
    style = resolve_style(task_order.get("style", config.DEFAULT_STYLE))
    custom_style = task_order.get("custom_style") if isinstance(task_order.get("custom_style"), str) else ""
    user_text = ("<上下文>\n" + "\n\n".join(p.strip() for p in context_parts if p) + "\n</上下文>\n\n" if context_parts else "")
    user_text = user_text + prompt_text + build_pedagogy_suffix(level, style, custom_style)
    messages.append({"role": "user", "content": user_text})
    messages = _attach_images(messages, _image_parts(task_order, account))
    manifest = {
        "mode": 2, "task_kind": "branch_explore", "canvas_id": session_id, "node_id": "",
        "target_kind": "branch", "module": source_module,
        "upstream_node_ids": [], "linked_edge_keys": [], "prior_knowledge_ids": [],
        "profile_fact_ids": profile_ids, "rolling_cursor": None, "dropped_sections": [],
        "sections": {"branch_context": sum(len(p) for p in context_parts)},
        "model_window_tokens": window, "window_source": window_source, "skill_source": "",
    }
    return _summary_stats(messages, budget, manifest)


def _build_mode2(task_order: dict, account: str, contract: dict, window: int, budget: int,
                 window_source: str) -> dict:
    kind = contract["task_kind"]
    content = str(task_order.get("content") or task_order.get("text") or task_order.get("prompt") or "")
    if not content and isinstance(task_order.get("messages"), list):
        for m in reversed(task_order["messages"]):
            if isinstance(m, dict) and m.get("role") == "user":
                content = _msg_text(m)
                break
    system = UNIVERSAL_BASE_PROMPT + "\n\n# 输出外壳\n面向当前画布的对话/编辑任务直接作答或给操作说明，不输出学习卡片 XML。"
    profile_ids = []
    pblock = ""
    if task_order.get("use_profile") is not False and contract.get("allow_profile"):
        pctx = profile.profile_context_readonly(account)
        profile_ids = list(pctx.get("factIds") or [])
        pblock = pctx.get("text") or ""
    user = ("<上下文>\n" + pblock + "\n</上下文>\n\n" if pblock else "") + content
    level = task_order.get("level") if isinstance(task_order.get("level"), str) else config.DEFAULT_LEVEL
    style = resolve_style(task_order.get("style", config.DEFAULT_STYLE))
    custom_style = task_order.get("custom_style") if isinstance(task_order.get("custom_style"), str) else ""
    user += build_pedagogy_suffix(level, style, custom_style)
    messages = _attach_images([{"role": "system", "content": system}, {"role": "user", "content": user}], _image_parts(task_order, account))
    manifest = {
        "mode": 2, "task_kind": kind, "canvas_id": str(task_order.get("canvas_id") or ""),
        "node_id": str(task_order.get("node_id") or ""), "target_kind": kind, "module": "",
        "upstream_node_ids": [], "linked_edge_keys": [], "prior_knowledge_ids": [],
        "profile_fact_ids": profile_ids, "rolling_cursor": None, "dropped_sections": [],
        "sections": {"task": len(content), "profile": len(pblock)},
        "model_window_tokens": window, "window_source": window_source, "skill_source": "",
    }
    return _summary_stats(messages, budget, manifest)


def _build_mode3(task_order: dict, account: str, contract: dict, window: int, budget: int,
                 window_source: str) -> dict:
    kind = contract["task_kind"]
    level = task_order.get("level") if isinstance(task_order.get("level"), str) else config.DEFAULT_LEVEL
    topic_focus: list[str] = []

    if kind == "quiz_generate":
        template = task_order.get("prompt_template")
        system = (str(template).strip()[:PROMPT_TEMPLATE_MAX_CHARS]
                  if isinstance(template, str) and template.strip() else _default_quiz_prompt())
        system = system.replace("{{LEVEL_PROMPT}}", "难度要求：" + LEVEL_PROMPTS[resolve_level(level)])
        try:
            qcount = int(task_order.get("question_count") or 5)
        except (TypeError, ValueError):
            qcount = 5
        system = system.replace("{{QUESTION_COUNT}}", str(max(1, qcount)))
        content = str(task_order.get("content") or task_order.get("material") or task_order.get("text") or "")
        # D5-4：仅消费显式 topic_focus，绝不自行读画像；标签明确写「本次指定重点范围」
        topic_focus = package_policy.normalize_topic_focus(task_order.get("topic_focus")) if "topic_focus" in task_order else []
        user_parts = ["出题素材：\n" + content] if content else []
        if topic_focus:
            user_parts.append("本次指定重点范围（仅本次出题参考）：" + "、".join(topic_focus))
        user_parts.append("请只基于素材中的具体知识点和公式生成检测题，不要讨论“出题素材”或“知识上下文”本身。\n\n"
                          "公式格式要求：题干、选项、解析中的公式一律用 <formula>纯LaTeX</formula> 或 $...$ 包裹（如 $\\nabla \\cdot \\vec{F}$），禁止输出不带定界符的裸 LaTeX。")
        user_text = "\n\n".join(user_parts)
    else:
        system = _MODE3_SYSTEM.get(kind, GENERAL_ANSWER_SYSTEM)
        if kind == "formula_fix":
            latex = str(task_order.get("latex") or "").strip()
            err = str(task_order.get("error") or "").strip()
            user_text = f"公式：\n{latex}" + (f"\n\n报错：\n{err}" if err else "")
        else:
            content = str(task_order.get("content") or task_order.get("text") or "")
            if not content and isinstance(task_order.get("messages"), list):
                for m in reversed(task_order["messages"]):
                    if isinstance(m, dict) and m.get("role") == "user":
                        content = _msg_text(m)
                        break
            user_text = content
        if not user_text:
            raise package_policy.PackagePolicyError("模式三任务缺少加工原文", code="content_required")
        # 模式三门槛轴放 system（无风格轴，防「简洁」风格缩短摘要/少出题）
        user_text = user_text

    if kind in _MODE3_SYSTEM or kind == "knowledge_extract":
        system += "\n\n难度要求：" + LEVEL_PROMPTS[resolve_level(level)]

    messages = _attach_images([{"role": "system", "content": system}, {"role": "user", "content": user_text}],
                              _image_parts(task_order, account))
    manifest = {
        "mode": 3, "task_kind": kind, "canvas_id": str(task_order.get("canvas_id") or ""),
        "node_id": str(task_order.get("node_id") or ""), "target_kind": kind, "module": "",
        "upstream_node_ids": [], "linked_edge_keys": [], "prior_knowledge_ids": [],
        # 模式三第④格恒空（profile_candidates 是显式画像提取提示词，也不注入画像上下文格）
        "profile_fact_ids": [], "rolling_cursor": None, "dropped_sections": [],
        "sections": {"system": len(system), "task": len(user_text)},
        "model_window_tokens": window, "window_source": window_source, "skill_source": "",
        "topic_focus": topic_focus,
    }
    return _summary_stats(messages, budget, manifest)


def _default_quiz_prompt() -> str:
    """兜底出题提示词：与前端同源读取 src/static/quiz-prompt.md 的「## 出题」段。"""
    try:
        from pathlib import Path
        md = Path(__file__).resolve().parents[1] / "static" / "quiz-prompt.md"
        text = md.read_text(encoding="utf-8") if md.is_file() else ""
        m = re.search(r"##\s*出题\s*\n([\s\S]*?)(?=\n##\s*审题\s*\n|$)", text)
        if m and m.group(1).strip():
            return m.group(1).strip()
    except Exception:
        pass
    return (
        "你是 PhyMathia 的出题老师。只根据用户消息中“出题素材”里的知识点标题、概述、公式和分类出题，不要编造素材之外的概念。\n"
        "{{LEVEL_PROMPT}}\n- 生成 {{QUESTION_COUNT}} 道选择题，每题 4 个选项、唯一正确答案。\n- 输出严格 JSON。"
    )


def build_package(task_order: dict, account: str, *, purpose: str = "send") -> dict:
    """统一打包入口（纯函数，预览＝实发，零写盘、零模型调用、不刷 lastUsedAt）。"""
    if purpose not in ("send", "preview", "trial"):
        raise package_policy.PackagePolicyError("非法 purpose", code="invalid_purpose")
    if not isinstance(account, str) or not account:
        raise package_policy.PackagePolicyError("account 必填", code="account_required")
    contract = package_policy.validate_task_order_gate(task_order, purpose=purpose)
    acc = accounts.validate_account_id(account)
    model_name = str(task_order.get("model") or task_order.get("model_name") or "")
    thinking = bool(task_order.get("thinking")) and str(task_order.get("thinking")) not in ("off", "none", "0")
    thinking_reserve = package_policy.DEFAULT_THINKING_RESERVE_TOKENS if thinking else 0
    window, window_source = package_policy.resolve_model_window(model_name, task_order.get("context_window"))
    budget = package_policy.compute_input_budget(window, package_policy.CONTEXT_OUTPUT_RESERVE_TOKENS, thinking_reserve)

    mode = contract["mode"]
    if mode == 1:
        return _build_mode1(task_order, acc, contract, window, budget, window_source)
    if contract["task_kind"] == "branch_explore":
        return _build_branch_explore(task_order, acc, contract, window, budget, window_source)
    if mode == 2:
        return _build_mode2(task_order, acc, contract, window, budget, window_source)
    return _build_mode3(task_order, acc, contract, window, budget, window_source)
