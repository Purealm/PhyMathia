"""工作流上下文规范化与提示词渲染（从 server.context 按方案 Y 拆出的平级模块）。

纯函数模块：不读写磁盘、不依赖 server.context；models_routes / package_builder /
context_preview 共用同一份上下文规范化与 system/target 段渲染口径。
"""

from __future__ import annotations

def _module_output_instruction(module_key: str) -> str:
    if module_key == "socratic":
        return (
            "严格输出苏格拉底追问小节，格式如下，不得增加任何前言、答案、解释或无关小节：\n"
            "### 苏格拉底追问\n"
            "1. [基础] 只写一个基础引导问题\n"
            "2. [进阶] 只写一个进阶引导问题\n"
            "3. [拓展] 只写一个拓展引导问题\n"
            "禁止输出 XML 标签，禁止输出“进阶学习方向”，禁止展开问题背景或写“想一想”等引导语。"
        )
    if module_key == "learn":
        return (
            "严格输出进阶学习方向小节，格式如下，不得增加任何前言、公式段、步骤讲解或无关小节：\n"
            "### 进阶学习方向\n"
            "1. 方向1\n"
            "2. 方向2\n"
            "3. 方向3\n"
            "禁止输出 XML 标签，禁止输出“苏格拉底追问”，每条方向只保留一个短句。"
        )
    if module_key == "physics":
        return (
            "物理视角必须从现实系统如何发生出发，不能只是把数学视角换一种说法，也不要重复数学视角的形式推导。"
            "围绕一条因果主线讲：现实中什么在相互作用、如何变化、带来什么可观察的结果；"
            "类比选最贴切的一两个讲透，不用泛泛类比代替机制。"
            "模型假设、适用边界、实验测量或数量级估算，按末尾“知识门槛 + 回应风格”展开："
            "直观/简洁风格只保留理解主线所需的一两句；严谨/科研风格应明确关键假设、边界与可检验预测。"
            "公式只保留能表达物理机制的少量关键公式并解释物理意义，不展开数学推导。"
            "篇幅以讲清因果主线为限，不追求穷举。"
        )
    if module_key == "math":
        return (
            "数学视角必须解释数学结构和推理，不能复述物理故事，也不要重复物理视角的因果叙述。"
            "说清核心数学对象与关键公式；推导深度、符号解释详细度、对称性/不变性分析与成立条件，"
            "严格服从末尾“知识门槛 + 回应风格”：直观/简洁风格以符号含义、定性关系或简单数值代入为主，不强行推导；"
            "严谨/科研风格展开关键步骤、成立条件与边界。"
            "用 LaTeX 展示必要公式；常规代数变形可一笔带过；"
            "篇幅以讲清当前风格要求的主线为限，不为完备而穷举。"
        )
    if module_key == "graph":
        return (
            "严格输出知识图谱 Mermaid 代码，不要输出其他模块、不要输出 XML 标签：\n"
            "用 ```mermaid ... ``` 代码块包裹；优先保留真实且有教学价值的关系，通常提供 2~4 个上游和 2~4 个下游概念；如果真实关系不足，不要为了凑数编造节点。\n"
            "箭头尽量用关系标签说明前置概念、推广、特例或应用；中文标注，节点文字避免括号（可用下划线替代）。\n"
            "风格约束：直观/简洁只连本回答已经讲过的概念，通常 2～4 个上游/下游，不为了凑数引入新名词；"
            "严谨/科研可补充前置概念、适用条件或相关定理节点，但必须有真实关系，不得编造。"
        )
    if module_key == "viz":
        return (
            "严格输出 ```html ... ``` 完整 HTML 交互可视化页面，禁止只输出文字描述而不输出 HTML：\n"
            "页面内顶部必须包含图说四段（用页面内可见标题/提示框呈现，缺一不可）：\n"
            "**这张图在讲什么**：2~4 句大白话说明图的核心结论；\n"
            "**怎么看这张图**：1. 2. 3. 编号观察步骤，每步“操作 → 会看到什么”；\n"
            "**和公式的联系**：图中现象与公式如何互相印证；\n"
            "**自测**：1 个不实际操作就答不出的问题（只提问不给答案）。\n"
            "每个滑块/按钮旁标注对应物理量/数学量及在公式中的位置，关键结论数值旁给出对应公式。\n"
            "主图必须可缩放/平移：滚轮/双指以指针为中心缩放（0.4×–8×）、拖拽平移、双击或按 0 还原，并提供 +/−/还原按钮；"
            "缩放只改世界坐标到屏幕像素的仿射映射，HUD、读数、标注、箭头头部与字号保持屏幕尺寸不变，比例尺按当前缩放系数换算、始终标注真实长度；"
            "canvas 设 touch-action:none 以支持双指捏合，若不想劫持页面滚动则改用 Ctrl/⌘+滚轮缩放。\n"
            "优先使用简单、可暂停、可调速的交互；只有确实有助于理解时才使用动画或 3D。页面必须自包含，不引入 CDN 或外部资源。\n"
            "选题规则（防止同一会话的可视化页都讲同一件事）：\n"
            "1. 选题由上游内容决定：从上游摘要里挑这条链上最具体、最适合画的那一件事（某个特定关系、过程或机制），"
            "不要默认画原始问题最标志性的那张图。\n"
            "2. 如果上下文列出了本网已有的可视化页面，本页必须展示与它们不同的侧面/关系/过程；"
            "与已有页面讲同一件事即视为不合格，即使画法不同也不行。\n"
            "3. 上下文没有列出已有页面时，也不要假设这是本网第一张图：与「最标志性图示」重复的选题尽量换角度。\n"
            "风格约束：直观用大白话图说与生活类比、控件不超过 2 个；简洁只保留一个主图和必要控件，"
            "图说四段可压缩但不可删；严谨必须标坐标、单位、假设与边界条件；"
            "科研可增加参数扫描或多视图，但不得牺牲可运行性与缩放/平移要求。\n"
            "不要输出 XML 标签，不要输出其他模块内容。"
        )
    return ""


# T4 前缀缓存拍板（2026-10-01）：工作流上下文拆 shared/target 两段。shared 段
# （question/analysis/upstream）对同一次工作流的兄弟模块逐字节相同，前置供其命中
# 请求前缀；per-module 的 target 块与严格格式指令后移到公共前缀之后的缓存断点。
# T328：追问来源卡（前端 full 标记条目）的大额度上限——与前端
# WORKFLOW_FOLLOWUP_SOURCE_MAX_CHARS 对齐；普通条目仍是 800。
_UPSTREAM_FULL_MAX_CHARS = 6000


def workflow_targets_direct(workflow_context) -> bool:
    """该工作流请求是否落在「直接回答」节点上（2026-11-03：system 底座分叉的判据）。

    mode 与 target.kind 任一亮 direct 即算——首发生成带 mode，重新生成/深链请求
    只带 target，两处都要认，否则同一节点换个入口就换底座。
    """
    if not isinstance(workflow_context, dict):
        return False
    if str(workflow_context.get("mode") or "") == "direct":
        return True
    target = workflow_context.get("target") or {}
    return isinstance(target, dict) and str(target.get("kind") or "") == "direct"


def workflow_system_prompt(workflow_context, viz_spec: bool = False) -> str:
    """工作流请求该用的系统底座（2026-11-03）：direct 独立成文，其余节点增量正文。

    选哪一份只由工作流上下文决定，models_routes 与 context_preview 共用这一个入口，
    避免「预览里是增量底座、真机发的是独立底座」。viz_spec=True（2026-12-13 模板化）
    只对 viz 目标节点追加内容单口径，其它节点逐字节不变。
    """
    from .prompts import DIRECT_SYSTEM_PROMPT, MODULE_SYSTEM_PROMPT, VIZ_SPEC_SYSTEM_ADDENDUM
    base = DIRECT_SYSTEM_PROMPT if workflow_targets_direct(workflow_context) else MODULE_SYSTEM_PROMPT
    target = workflow_context.get("target") if isinstance(workflow_context, dict) else None
    target_module = target.get("module") if isinstance(target, dict) else ""
    if viz_spec and str(target_module or "") == "viz":
        return base + "\n\n" + VIZ_SPEC_SYSTEM_ADDENDUM
    return base


def _workflow_context_parts(workflow_context) -> tuple:
    """拆分工作流上下文：(shared, target)，shared 为兄弟模块公共前缀段。"""
    if not isinstance(workflow_context, dict):
        return ("", "")
    mode = workflow_context.get("mode") or ""
    target = workflow_context.get("target") or {}
    question = str(workflow_context.get("question") or "").strip()
    requirements = str(workflow_context.get("requirements") or "").strip()
    upstream = workflow_context.get("upstream") or []
    shared_lines = ["\n\n# 工作流节点上下文"]
    if question:
        shared_lines.append(f"- 原始问题：{question[:1200]}")
    # T263 喂料分路：目标配方声明具名输入口时（upstream 条目带 input_port），按口分组
    # 渲染；未声明保持旧平铺（逐条 - label：content），字节级不变
    recent_upstream = upstream[:8] if isinstance(upstream, list) else []
    # T328：full 条目（追问来源卡 A）不被 8 条闸切掉——上游按时间戳排序，
    # 深链上 A 排得靠后；补到末尾不改变既有条目的字节与顺序
    if isinstance(upstream, list):
        for extra in upstream[8:]:
            if isinstance(extra, dict) and extra.get("full") and not any(extra is kept for kept in recent_upstream):
                recent_upstream.append(extra)
    if any(isinstance(item, dict) and item.get("input_port") for item in recent_upstream):
        grouped = {}
        port_order = []
        for item in recent_upstream:
            if not isinstance(item, dict):
                continue
            label = item.get("label") or item.get("kind") or "上游节点"
            content = str(item.get("summary") or item.get("content") or "").strip()
            if not content:
                continue
            cap = _UPSTREAM_FULL_MAX_CHARS if item.get("full") else 800
            port = str(item.get("input_port") or "").strip()
            if port not in grouped:
                grouped[port] = []
                port_order.append(port)
            grouped[port].append((label, str(item.get("input_type") or "").strip(), content, cap))
        for port in port_order:
            if port:
                shared_lines.append(f"【输入「{port}」】")
            for label, port_type, content, cap in grouped[port]:
                suffix = f"（{port_type}）" if port_type else ""
                shared_lines.append(f"- {label}{suffix}：{content[:cap]}")
    else:
        for item in recent_upstream:
            label = item.get("label") or item.get("kind") or "上游节点" if isinstance(item, dict) else "上游节点"
            content = str((item.get("summary") if isinstance(item, dict) else "") or (item.get("content") if isinstance(item, dict) else "") or "").strip()
            if content:
                cap = _UPSTREAM_FULL_MAX_CHARS if (isinstance(item, dict) and item.get("full")) else 800
                shared_lines.append(f"- {label}：{content[:cap]}")
    target_lines = ["\n\n# 工作流节点生成指令"]
    if mode == "analysis":
        target_lines.append("- 当前为隐藏问题分析模式：只输出简洁、可供下游节点使用的问题概要，不生成任何模块正文，不输出 XML 标签，不生成完整学习卡片。")
        target_lines.append("- 概要至少说明：用户真正要解决的问题、关键概念或变量、必要假设/适用条件，以及物理视角和数学视角各自的讲解重点；不要展开完整推导，不要替下游节点写成品正文。")
        target_lines.append("- 对题意歧义、缺失参数或结论依赖的条件要明确标出，不要擅自补齐；不要编造历史、定律或公式。")
        target_lines.append("- 问题分析不受“简洁”风格压缩：问题核心、关键概念、必要假设、物理/数学方向与可视化线索仍要覆盖，风格只影响措辞，不影响分析完整性。")
        target_lines.append("- 概要末尾单独一行列出建议生成的知识网络模块方向，格式：建议模块：物理视角、数学视角（候选：物理视角/数学视角/知识图谱/交互可视化/苏格拉底追问/进阶学习；追问等场景按实际需要选择，不必全部列出，也不要超出候选）。")
        # 2026-11-17：用户点名方向必须列入（弱模型常无视原话直接落回双域默认，
        # 「做个可视化给我看看吧」只拆出物理/数学两颗、交互可视化节点没建）。
        target_lines.append("- 用户原话明确点名某个候选方向时，建议模块必须列入该方向，不受「不必全部列出」限制：要求做可视化/画图/演示/交互演示必须列交互可视化，要求知识图谱/思维导图必须列知识图谱，其余候选同理。")
    if mode == "direct":
        # 直接回答（2026-10-24）：与 analysis 相反——成品答案，不是概要、不拆模块。
        # 2026-11-03 默认自适应：篇幅由问题体量决定，短问题不再要求写全；
        # 与前端 graph-workflow-prompt.js 的 direct 分支、graph-interact 修订提示同口径。
        # 这段必须在 target 段之前：target 段末尾那句「只生成当前目标节点内容」对
        # direct 会改成完整作答口径（见下方 else）
        target_lines.append("- 当前为直接回答模式：直接回答原始问题，篇幅由问题本身决定，不写问题概要，也不要拆成多个模块节点。")
        target_lines.append("- 先判断问题类型：事实/定义/单值/单一结论 → 1~3 句或一小段；概念/原因/简单比较 → 1~3 段；推导/证明/多步计算/多方比较 → 先结论后展开必要步骤。拿不准时按更短的一档回答。")
        target_lines.append("- 不强制「物理直觉＋数学本质」双段结构，也不强制小标题：问题涉及机制时补物理直觉，涉及公式或适用条件时补数学本质；问题不需要就不写。")
        target_lines.append("- 直接回答要能独立读懂：上游的关键结论可以简要复述，不要因为上游讲过就跳过必要解释；也不要重复无关模块。")
        target_lines.append("- 用户额外要求优先于以上默认篇幅与结构；末尾的“知识门槛”与“回应风格”共同决定术语深度、数学工具上限、推导详略与篇幅紧凑度，并优先于各模块的默认展开要求；但任何组合下都必须给出准确的核心结论，且不得改变模块标签与输出格式。")
        target_lines.append("- 风格落到直接回答上：直观先给结论和生活类比、弱化公式演算；默认先结论再一条主线；简洁只给结论、关键公式和必要步骤；严谨补假设、边界与逻辑链（科研档可用高级工具，常规代数可略）。任何风格都不得只给结论而不给至少一句理由。")
        target_lines.append("- 不要输出完整学习卡片 XML，不要输出 physics/math/graph/viz/extend/summary/socratic_meta 容器标签，不要输出「建议模块：」行。")
    if target:
        target_label = target.get("label") or target.get("module") or target.get("kind") or "目标节点"
        target_lines.append(f"- 当前生成目标：{target_label}")
        if target.get("module"):
            target_lines.append(f"- 当前模块：{target['module']}")
        if target.get("kind") == "module":
            target_lines.append("- 当前为局部节点生成模式：只生成该模块正文，不要输出完整学习卡片，不要输出其他模块。")
            strict_instruction = _module_output_instruction(target.get("module", ""))
            if strict_instruction:
                target_lines.append(strict_instruction)
        elif target.get("kind") == "answer":
            target_lines.append("- AI 回答节点是分发节点，不生成正文内容。")
        elif target.get("kind") == "direct":
            target_lines.append("- 当前生成目标是「直接回答」节点：按上面的篇幅规则输出答案正文，不要改写成问题分析或模块正文。")
        elif target.get("kind") == "summary":
            target_lines.append("- 当前为 AI 总结节点：根据上游内容生成简明总结正文。")
            target_lines.append("- 只输出总结正文，可使用 Markdown/LaTeX；不要输出完整学习卡片 XML，不要输出 physics/math/graph/viz/extend/summary 标签，不要输出 socratic_meta。")
            target_lines.append("- 只保留上游内容中有依据的关键结论、关系和下一步建议；不要为了完整而编造缺失信息，不要逐段复述上游。")
            target_lines.append("- 总结不受“简洁”风格删减核心内容：上游核心结论、关键公式与后续建议必须保留，简洁风格只压缩复述。")
            target_lines.append("- 总结中如出现公式，仍按全局 <formula> 规范标注，不标注单个符号或单位。")
        # viz 同网已有页清单（2026-11-18，防同质化）：前端只对 viz 目标收集同画布
        # 其他 viz 节点的选题一句话，服务端在此渲染进 target 段——只让 viz 消费，
        # 不进兄弟共享前缀段（T4 前缀缓存口径不破）
        if target.get("module") == "viz":
            existing_viz = workflow_context.get("existing_viz")
            if isinstance(existing_viz, list) and existing_viz:
                target_lines.append("- 本探索网中已有的可视化页面（列出是为了让本页换选题，不要与它们讲同一件事）：")
                for page in existing_viz:
                    if isinstance(page, dict) and (page.get("summary") or page.get("label")):
                        title = str(page.get("label") or "交互可视化").strip()
                        desc = str(page.get("summary") or "").strip()
                        target_lines.append(f"  - {title}：{desc[:100]}" if desc else f"  - {title}")
        elif target.get("kind") == "hub":
            target_lines.append("- 汇聚节点只负责收集上游内容，不生成正文。")
        elif target.get("kind") == "note":
            target_lines.append("- 人工总结节点由用户手动填写，AI 不生成正文。")
    if requirements:
        target_lines.append(f"- 用户额外要求：{requirements[:600]}")
    if mode == "direct":
        # direct 的成品口径：完整作答不是「重新生成完整卡片」，别让上面那句通用
        # 收尾把答案压成摘要（2026-10-24）
        target_lines.append("- 只生成当前目标节点（直接回答）的内容；上游内容以摘要形式提供，不要重复无关模块。")
    else:
        target_lines.append("- 只生成当前目标节点内容，不重新生成完整回答；上游内容以摘要形式提供，不要重复无关模块。")
    shared = "\n".join(shared_lines) if len(shared_lines) > 1 else ""
    target_text = "\n".join(target_lines) if len(target_lines) > 1 else ""
    return (shared, target_text)


workflow_context_parts = _workflow_context_parts


def _norm_ctx_text(value) -> str:
    """工作流上下文文本字段消毒：str 原样、int/float 转串，其余（None/bool/
    容器）→ ''。渲染侧本就 strip，空值形态由这里统一成 ''。"""
    if isinstance(value, str):
        return value
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (int, float)):
        return str(value)
    return ""


_WF_CTX_TEXT_FIELDS = ("kind", "module", "label", "summary", "analysis", "content")


def normalize_workflow_context(workflow_context) -> dict:
    """工作流上下文入口规范化（T327）：下游只面对规范化形状。

    - 非 dict（None/字符串/列表）与空 dict → {}——按「无工作流上下文」处理。
      空 dict 必须保持 falsy：models_routes 用 `if workflow_context:` 判「这是
      不是工作流请求」（系统底座/画像注入范围都挂在这个真值上），补满空键会
      把 graph_path-only 的请求误判成工作流请求
    - target 非 dict → {}：此前的真形状缺口——`_workflow_context_parts` 的
      target.get 会在字符串 target 上抛 AttributeError（客户端传 "x" 即 500）
    - mode/question/analysis/requirements → 字符串（缺失 → ''，缺键与空串
      从此同形）；target 的 kind/module/label 同口径
    - upstream → list 的规范化条目：非 list → []、非 dict 项丢弃；已知文本字段
      统一成字符串；input_port/input_type 空值丢键（与前端条件带键的形状一致）；
      未识别键原样保留（前向兼容）
    - 顺序原样保持：规范顺序由前端 `_buildWorkflowContextForNode` 排定
      （timestamp 优先的稳定键，与 `_nodeInputHash` 的 sorted parts 同属
      「规范化后与边插入序无关」的口径），后端不重排——规范化不改提示词字节
    """
    if not isinstance(workflow_context, dict) or not workflow_context:
        return {}
    out = dict(workflow_context)
    target = out.get("target")
    if isinstance(target, dict):
        norm_target = dict(target)
        for field in ("kind", "module", "label"):
            norm_target[field] = _norm_ctx_text(target.get(field))
        out["target"] = norm_target
    else:
        out["target"] = {}
    for key in ("mode", "question", "analysis", "requirements"):
        out[key] = _norm_ctx_text(out.get(key))
    raw_upstream = out.get("upstream")
    items = []
    if isinstance(raw_upstream, list):
        for item in raw_upstream:
            if not isinstance(item, dict):
                continue
            entry = dict(item)
            for field in _WF_CTX_TEXT_FIELDS:
                entry[field] = _norm_ctx_text(item.get(field))
            for field in ("input_port", "input_type"):
                value = item.get(field)
                if isinstance(value, str) and value:
                    entry[field] = value
                else:
                    entry.pop(field, None)
            items.append(entry)
    out["upstream"] = items
    # viz 同网已有页清单（2026-11-18）：list of {label, summary}，非 dict 项丢弃、
    # 文本字段消毒、summary 截 100（渲染侧同长）、条目数截 8；缺键/非 list 丢键
    raw_existing = out.get("existing_viz")
    if isinstance(raw_existing, list):
        pages = []
        for page in raw_existing[:8]:
            if not isinstance(page, dict):
                continue
            entry = {
                "label": _norm_ctx_text(page.get("label"))[:80],
                "summary": _norm_ctx_text(page.get("summary"))[:100],
            }
            if entry["label"] or entry["summary"]:
                pages.append(entry)
        if pages:
            out["existing_viz"] = pages
        else:
            out.pop("existing_viz", None)
    else:
        out.pop("existing_viz", None)
    return out
