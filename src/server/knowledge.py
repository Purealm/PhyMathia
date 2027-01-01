"""知识点与公式：提取、归一化、去重、描述。"""

import json
import logging
import math
import os
import re
import time
import uuid
from pathlib import Path

# 出网样板（URL/鉴权/网关头/记账）收口在 http_client.post_chat_completion（T222）
from .http_client import get_http_client, post_chat_completion

from .config import (
    AI_PROVIDERS,
    LEVEL_PROMPTS,
    OPENCODE_DEFAULT_API_KEY,
    resolve_api_key,
    resolve_level,
    validate_model_target,
)
from . import accounts, storage, trash
from .accounts import DEFAULT_ACCOUNT
from .context import _is_socratic_followup
from .prompts import DESCRIBE_PROMPT, KNOWLEDGE_EXTRACT_PROMPT, PROFILE_CANDIDATES_SUFFIX
from .storage import _mutate_json

logger = logging.getLogger(__name__)

# D-L5-7：这些本地/网关 provider 允许无密钥直连（与 knowledge_routes.key_optional_providers 同口径）
_KEY_OPTIONAL_PROVIDERS = ("opencode", "opencode-go", "ollama", "lmstudio", "llama")

def _normalize_knowledge(data) -> dict:
    """将 knowledge 数据归一化为 id->item 映射。

    兼容三种历史格式：
    - {"items": [...]} 包装（POST 直写 payload 的历史残留）
    - {"items": {...}} 包装
    - 纯数组 [item, ...]
    以及垃圾数据 {"items": null} -> {}
    """
    if not isinstance(data, dict):
        return {}
    if "items" in data:
        items = data.get("items")
        if isinstance(items, dict):
            return items
        if isinstance(items, list):
            return {it.get("id") or ("k_" + uuid.uuid4().hex[:12]): it
                    for it in items if isinstance(it, dict)}
        return {}
    return data



def _normalize_formula(latex: str) -> str:
    r"""标准化公式：\$→$、去首尾 $、统一包 $..$；无效返回空串"""
    s = (latex or "").strip()
    s = s.replace("\\$", "$").strip()
    s = re.sub(r"^\$+|\$+$", "", s).strip()
    # 内部残留的 $ 会在包上 $..$ 后形成畸形嵌套定界符（KaTeX 扫描时提前截断），移除
    s = s.replace("$", "")
    # 清洗 PowerShell 转义等产生的无效 LaTeX 命令（\=）；\, \; \: 是合法间距命令不剥（T422）
    s = re.sub(r"\\=", "=", s)
    if not s:
        return ""
    return f"${s}$"


def _formula_key(latex: str) -> str:
    """生成用于跨来源去重的公式键，忽略定界符和常见空白差异。"""
    s = _normalize_formula(latex).strip("$").strip()
    s = s.replace("\\qquad", " ").replace("\\quad", " ").replace("\\,", " ")
    s = s.replace("\\;", " ").replace(";", " ")
    s = s.replace("\\cdot", " ")
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"\s*([=,+\-*/])\s*", r"\1", s)
    return s.strip()


def _looks_like_formula(latex: str) -> bool:
    """判断提取的文本是否像真正的公式（排除单字符、纯命令、纯单位、短字母串）。

    KaTeX 等解析工具只能校验语法合法性（单字符 m、纯命令 \\omega 都是合法 LaTeX），
    是否"算公式"是语义判断，需结构启发式：保留含运算符/函数/数字/上下标的结构。
    """
    s = (latex or "").strip().strip("$").strip()
    if not s:
        return False
    # 单个字符（字母/数字/符号）不算公式：m、k、ω
    if len(s) == 1:
        return False
    # 纯短字母串（≤3 个字母，无结构）：rad、kg、Hz
    if re.fullmatch(r"[A-Za-z]{1,3}", s):
        return False
    # 纯符号命令：\omega、\pi、\theta
    if re.fullmatch(r"\\[A-Za-z]+", s):
        return False
    # 纯 \text{...}（单位/文字）：\text{rad/s}
    if re.fullmatch(r"\\text\{[^{}]*\}", s):
        return False
    # 纯短字母+斜杠（单位）：rad/s、m/s
    if re.fullmatch(r"[A-Za-z]{1,4}(/[A-Za-z]{1,4})+", s):
        return False
    # 纯中文（含中文标点/全角字符）：是概念名不是公式——能量守恒、动量定理
    if re.fullmatch(r"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+", s):
        return False
    # 含中文散文但没有任何 LaTeX 结构（命令/上下标/花括号/关系符）：是回显的提示词/正文
    # 片段，不是公式。实测踩过：推理泄漏的正文被 AI 提取成
    # 「$标签包裹。物理直觉里"尽量少公式"。$」这样的条目公式，全是中文标点散文。
    # 2026-10-12 起 \d 不再算「结构」——「$5 一个，支架 $」这类中文＋数字散文
    # （美元金额/编号混进正文）前后端一致拒收；真带中文的公式总有 \ ^ _ { } = 等结构
    # （与前端 utils.js _looksLikeFormula 同口径，改一处必改另一处）。
    if re.search(r"[\u4e00-\u9fff]", s) and not re.search(r"[\\^_={}<>±≤≥→]", s):
        return False
    # 其余视为公式（含 = + - ( ) { } 数字、函数结构等）
    return True


def _num_or_zero(raw) -> float:
    """T224：任意时间戳/数值字段的数值兜底（与 continent._num_or_zero 同型，
    本地定义、不跨模块 import——knowledge 不该为一处兜底把投影层拖成依赖）。

    公式库与知识点条目全程假设 createdAt 是数值，真机存量数据里一条字符串
    时间戳就能让排序 key 变成 int/str 混比抛 TypeError，把读写全打成 500。
    读侧兜底即可：GET /api/formulas 是只读视图（读→去重→覆盖有竞态，
    knowledge_routes 已拍板），不做写回自愈。
    """
    try:
        return float(raw or 0)
    except (TypeError, ValueError):
        return 0.0


def _coerce_created_at(raw, now: int) -> int:
    """T224：POST /api/formulas 写入路径的 createdAt 收敛——入口不设防、
    原样收客户端值正是本 bug 的直接根因：字符串进得了库，读侧排序此后全炸。

    客户端数值（int/float）原样收；纯数字字符串转 int；其余（坏字符串/
    None/容器/bool）落 now（调用方传服务端当前毫秒）。bool 是 int 子类但
    真值不是时间戳，一并归入其余。
    """
    if isinstance(raw, bool):
        return now
    if isinstance(raw, (int, float)):
        # NaN/±Infinity 原样收会毒化 GET 响应体：json.loads 收得进（Python 扩展
        # 语法），json.dumps 默认吐出裸 NaN/Infinity——非法 JSON，浏览器
        # resp.json() 全炸且被 GET ETag 缓存固化。按「其余落 now」口径处理
        if isinstance(raw, float) and not math.isfinite(raw):
            return now
        return raw
    if isinstance(raw, str):
        s = raw.strip()
        if re.fullmatch(r"-?\d+", s):
            return int(s)
    return now


def _strip_nonfinite_ts(item: dict, now_ms: int) -> None:
    """NaN/±Infinity 防线：时间戳字段里的非有限浮点统一落当前毫秒（原地修改）。

    挡的是绕过 _coerce_created_at 的直写面——POST /api/knowledge 收的原始
    items、备份恢复回写的条目（手编备份 JSON 同样能带 NaN）。只清非有限浮点；
    字符串/bool/缺失不碰——各自已有 T224 读侧兜底与 526 闸门口径，不是本防线
    的目标（它们能进合法 JSON，毒不了响应体）。"""
    for field in ("createdAt", "updatedAt"):
        v = item.get(field)
        if isinstance(v, float) and not math.isfinite(v):
            item[field] = int(now_ms)


def _dedupe_formula_map(data: dict) -> dict:
    """按规范化公式全局去重（T146 起不再按会话分区），保留较优记录。

    同一公式在多个画布出现只留一条：meaningSource=model 优先、createdAt 新者
    优先。跨会话合并把全部归属写进 sessionIds（含保留条自身的 sessionId）——
    按会话删除与大陆公式亲缘据此不丢信号。无法归一 latex 的条目原样保留。
    """
    groups = {}
    passthrough = {}
    for fid, item in data.items():
        if not isinstance(item, dict):
            continue
        key = _formula_key(item.get("latex") or "")
        if not key:
            passthrough[fid] = item
            continue
        # 提取闸门口径收口（2026-10-12）：闸门补齐前混进库存的散文/概念「公式」
        # （POST /api/formulas 早已拒收同类新条目）在每次写入口径化清除——
        # 留着就是永远同步不上的僵尸数据
        if not _looks_like_formula(item.get("latex") or ""):
            continue
        groups.setdefault(key, []).append((fid, item))
    result = passthrough
    merge_fields = ("concept", "meaning", "meaningSource", "topic", "related", "messageId", "moduleKey")
    for entries in groups.values():
        entries.sort(key=lambda kv: (
            0 if (kv[1].get("meaningSource") or "") == "model" else 1,
            -_num_or_zero(kv[1].get("createdAt")),
        ))
        keep_id, keep = entries[0]
        for _, other in entries[1:]:
            for field in merge_fields:
                if not keep.get(field) and other.get(field):
                    keep[field] = other[field]
        sids = _merge_session_ids(entries)
        if len(sids) > 1:
            keep["sessionIds"] = sids
        if not str(keep.get("sessionId") or "") and sids:
            keep["sessionId"] = sids[0]
        result[keep_id] = keep
    return result


def _merge_session_ids(entries) -> list:
    """T146：一组待合并条目的全部归属会话（保序去重，保留条自身的 sessionId
    恒在首位——调用方先排好保优序再进来）。"""
    sids, seen = [], set()
    for _, it in entries:
        for sid in [it.get("sessionId"), *(it.get("sessionIds") or [])]:
            s = str(sid or "")
            if s and s not in seen:
                seen.add(s)
                sids.append(s)
    return sids



def _parse_extract_json(text: str) -> list:
    """容错解析模型输出的 JSON"""
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    if m:
        text = m.group(1)
    else:
        start, end = text.find("{"), text.rfind("}")
        if start >= 0 and end > start:
            text = text[start : end + 1]
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return []
    items = data.get("items", []) if isinstance(data, dict) else []
    result = []
    for it in items:
        if not isinstance(it, dict):
            continue
        title = _clean_knowledge_title(str(it.get("title", "")))
        if not title:
            continue
        # 非知识内容的标题（指令句回显「用户要求：…」/ 整句）整条丢弃：模型从推理泄漏的
        # 正文里"提取"出来的不是知识点，收进来只会污染知识库、概念地基与大陆投影
        if _is_junk_knowledge_title(title):
            continue
        category = it.get("category")
        if category not in ("physics", "math", "other"):
            category = "other"
        formulas = []
        for f in (it.get("formulas") or []):
            fs = str(f).strip()
            if fs and _looks_like_formula(fs):
                formulas.append(fs)
        tags = [str(t).strip() for t in (it.get("tags") or []) if str(t).strip()][:6]
        module_key = str(it.get("moduleKey") or "")
        if not module_key:
            if "数学" in tags:
                module_key = "math"
            elif "物理" in tags:
                module_key = "physics"
            elif category == "math":
                module_key = "math"
            elif category == "physics":
                module_key = "physics"
            else:
                module_key = "answer"
        result.append({
            "title": title[:80],
            "category": category,
            "tags": tags,
            # AI 增强路径的逐条摘要：summarySource 标记为 model（≤60 字由
            # EXTRACT_PROMPT 约束，此处 200 仅作防御性截断兜底）
            "summary": str(it.get("summary", ""))[:200],
            "summarySource": "model",
            "formulas": formulas[:8],
            "moduleKey": module_key,
        })
    return result[:6]


# ===== 标题卫生（大陆共享概念 / 提取闸门 / 入库闸门共用的唯一一把尺子）=====
# 章节号（「1. 定义与坐标表达」「二、从微元立方体导出直角坐标表达式」）、指令句回显
# （「用户要求：…」）、整句（带句号 / 超长）都不是概念名。大陆的共享概念检测是在标题上
# 找公共子串，所以这类标题会立刻长出「表达」「坐标」这种语法碎片——实测一条 40 字的
# 推理泄漏标题就贡献了 4 条虚假共享概念（大陆 v4 修复）。这里定义，knowledge 之外的
# 模块只准引用，不准各写一份（尺子分叉就会出现「人眼相同、集合不同」）。
_SECTION_PREFIX_RE = re.compile(
    r"^\s*(?:\d+\s*[、.．)）]|[一二三四五六七八九十百]+[、.．)）]"
    r"|第\s*[一二三四五六七八九十百\d]+\s*[节章讲部])")
_INSTRUCTION_PREFIX_RE = re.compile(
    r"^\s*(?:用户要求|用户|请|注意|当前|根据|我们|这里|这是|如上|下面|以上|要求|本题|本节|本章)")
# 叙述/过程口吻：「从微元立方体导出直角坐标表达式」是步骤，不是概念名
_VERBAL_PREFIX_RE = re.compile(
    r"^\s*(?:从|在|由|用|对|把|将|通过|利用|导出|推导|说明|解释|计算|求解|证明|分析|讨论|介绍|给出|如何|怎么|为什么|怎样)")
_CONTINUATION_RE = re.compile(r"[（(]\s*续\s*[)）]|续\s*$")
_SENTENCE_PUNCT = ("。", "！", "？")
# 概念名的长度上限：超过就不像名字而像句子（实测库内真实标题最长 31 字）
CONCEPT_TITLE_MAX_CHARS = 32


def _strip_knowledge_section(title: str) -> str:
    """去掉章节号与「（续）」尾巴：标题该是概念名，不该带回答的小节编号。"""
    s = _SECTION_PREFIX_RE.sub("", str(title or "").strip()).strip()
    return _CONTINUATION_RE.sub("", s).strip()


def _is_junk_knowledge_title(title: str) -> bool:
    """非知识内容的标题：指令句回显 / 整句。这类条目不许入库（提取与入库两侧同判）。

    只认「不是知识」的硬证据，不碰口吻问题——「从微元立方体导出直角坐标表达式」
    虽不是概念名，但它是一张真卡片，过滤器不许越权删它。
    """
    s = _strip_knowledge_section(title)
    if not s:
        return True
    if _INSTRUCTION_PREFIX_RE.match(s):
        return True
    return any(p in s for p in _SENTENCE_PUNCT)


# ===== 推理泄漏闸门（提取入口）=====
# 模型把思维链当正文输出时（首行是「用户要求：…」这类转述），正文里还夹着系统提示词的
# 回显。从这种正文里"提取"出来的知识点是假的——实测一条泄漏正文污染了知识库、知识面板
# 摘要、概念地基与大陆投影四处（40 字假标题 + 2 条中文散文"公式"）。命中即整轮不提取：
# 宁可这一轮什么都没有，也不往库里塞垃圾。
_REASONING_LEAK_MARKERS = (
    "用户要求", "当前分支类型", "注意上下文", "必须只输出", "分支标签是",
    "我认为这里应该", "规则说", "这属于",
)
_REASONING_ECHO_MARKERS = (
    "标签包裹", "尽量少公式", "探索回答簇", "苏格拉底追问", "分支类型", "局部节点",
)


def _looks_like_reasoning_leak(content: str) -> bool:
    """正文首 300 字内命中 ≥2 个推理特征 → 判定为思维链泄漏（保守：单命中不算）。"""
    head = str(content or "")[:300]
    if not head.strip():
        return False
    hits = sum(1 for m in _REASONING_LEAK_MARKERS if m in head)
    hits += sum(1 for m in _REASONING_ECHO_MARKERS if m in head)
    return hits >= 2


def _is_concept_like_title(title: str, limit: int = CONCEPT_TITLE_MAX_CHARS) -> bool:
    """标题是否「像概念名」——大陆共享概念只认它（宁可漏报不可误报）。

    比 _is_junk_knowledge_title 更严：章节号、叙述口吻、超长句一律不参与子串匹配，
    但**不删除条目**（条目照旧是知识卡片，只是不当共享概念的证据来源）。
    """
    s = _strip_knowledge_section(title)
    if _is_junk_knowledge_title(s) or not s:
        return False
    if _SECTION_PREFIX_RE.match(str(title or "")) or _VERBAL_PREFIX_RE.match(s):
        return False
    return len(_clean_knowledge_title(s)) <= limit


def _is_acceptable_knowledge_item(item) -> bool:
    """入库闸门（POST /api/knowledge）：非知识条目拒收；手动条目永不拦。

    浏览器 localStorage 会把本地独有的知识点并集推回服务端，所以删掉的垃圾条目
    随时可能被再推一次——入口拒收才是「删得掉」的保证（实测踩过：清库后又被
    另一个标签页推回来）。
    """
    if not isinstance(item, dict):
        return False
    if str(item.get("source") or "") == "manual":
        return True
    return not _is_junk_knowledge_title(item.get("title"))


def _clean_knowledge_title(title: str) -> str:
    """把学习卡片标题规范成具体知识点名，过滤视角/图谱/追问等模块标题。"""
    title = str(title or "").strip()
    title = re.sub(r"^#+\s*", "", title).splitlines()[0].strip() if title else ""
    title = _strip_knowledge_section(title)
    title = re.sub(r"^.*?PhyMathia\s*学习卡片\s*[:：]\s*", "", title).strip()
    for _ in range(2):
        title = re.sub(r"的?(物理直觉|数学本质|物理视角|数学视角|知识图谱|延伸思考|进阶学习(?:方向)?|苏格拉底追问|学习方向|相关公式)$", "", title).strip()
    title = re.sub(r"的?(本质|原理|物理意义|数学意义|数学本质|含义|解释|相关公式)$", "", title).strip()
    title = re.sub(r"^[🔬📐🧠💡🗺️]+\s*", "", title).strip()
    return title



def _normalize_knowledge_key(title: str) -> str:
    s = _clean_knowledge_title(title)
    s = re.sub(r"^[#*\-•·>\s]+", "", s)
    s = re.sub(r"[，。；、：:()（）\[\]【】\s]+", "", s)
    return s.lower().strip()


def _summary_source_rank(item: dict) -> int:
    """摘要来源保优等级：manual(0) > model(1) > local/缺失(2)，数值越小越优。

    旧数据无 summarySource 字段一律视为 'local'。
    """
    src = str((item or {}).get("summarySource") or "local")
    if src == "manual":
        return 0
    if src == "model":
        return 1
    return 2


# ====== sourceRefs 多来源指针与个人资产保护（A-8/L5-43，2026-12-31 步骤 09）======
# 来源定位只认 sourceRefs:[{canvasId, nodeId}]（anchorSummary 只展示不定位，
# sessionIds 仅过渡/统计）。删卡/删画布只摘死指针；所有来源都没了时，星标 /
# 手改摘要 / 手动新建项保留为个人资产（sourceRefs:[] 合法），纯自动未碰项移入
# 带保留期回收站（可恢复）。旧条目无 sourceRefs 字段的读兼容：按 sessionId +
# nodeId 派生（迁移只按可证明显式关系，不按标题文本猜卡）。
_SOURCE_REF_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_MAX_SOURCE_REFS = 64


def normalize_source_refs(raw):
    """把 sourceRefs 归一为 [{canvasId, nodeId}]；形状非法返回 None（调用方拒收）。

    缺失/None → []（合法空表：个人资产）。项必须是 dict，canvasId 必填且过
    白名单（拼路径/索引安全），nodeId 可空串；同 (canvasId,nodeId) 去重保序。"""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > _MAX_SOURCE_REFS:
        return None
    out, seen = [], set()
    for ref in raw:
        if not isinstance(ref, dict):
            return None
        cid = ref.get("canvasId")
        if cid is None:
            cid = ref.get("canvas_id")
        nid = ref.get("nodeId")
        if nid is None:
            nid = ref.get("node_id", "")
        if nid is None:
            nid = ""
        if not isinstance(cid, str) or not _SOURCE_REF_ID_RE.match(cid):
            return None
        if not isinstance(nid, str) or (nid and not _SOURCE_REF_ID_RE.match(nid)):
            return None
        key = (cid, nid)
        if key in seen:
            continue
        seen.add(key)
        out.append({"canvasId": cid, "nodeId": nid})
    return out


def _item_source_refs(item: dict):
    """条目的来源指针（不含迁移写回）：优先 sourceRefs；旧条目按 sessionId 派生。"""
    if not isinstance(item, dict):
        return []
    if "sourceRefs" in item:
        refs = normalize_source_refs(item.get("sourceRefs"))
        return refs if refs is not None else []
    sid = str(item.get("sessionId") or "")
    if sid and _SOURCE_REF_ID_RE.match(sid):
        nid = str(item.get("nodeId") or "")
        if nid and not _SOURCE_REF_ID_RE.match(nid):
            nid = ""
        return [{"canvasId": sid, "nodeId": nid}]
    return []


def _merge_source_refs(*ref_lists) -> list:
    out, seen = [], set()
    for refs in ref_lists:
        if not isinstance(refs, list):
            continue
        for ref in refs:
            if not isinstance(ref, dict):
                continue
            cid, nid = ref.get("canvasId"), ref.get("nodeId") or ""
            if not isinstance(cid, str) or not cid:
                continue
            key = (cid, str(nid))
            if key in seen:
                continue
            seen.add(key)
            out.append({"canvasId": cid, "nodeId": str(nid)})
    return out


def _is_personal_knowledge(item: dict) -> bool:
    """个人资产：星标 / 手改摘要(summarySource=manual) / 手动新建(source=manual)。

    来源全部消失时这类条目不自动清理（保留为 sourceRefs:[] 的个人资产），
    纯自动未碰项才进带保留期回收站（L5-43）。"""
    if not isinstance(item, dict):
        return False
    if item.get("starred") is True:
        return True
    if str(item.get("summarySource") or "") == "manual":
        return True
    if str(item.get("source") or "") == "manual":
        return True
    return item.get("manual") is True


def _knowledge_item_ts(item):
    """知识条目时间戳：updatedAt 优先、缺省回退 createdAt（526 墓碑闸门口径）。"""
    if not isinstance(item, dict):
        return None
    for field in ("updatedAt", "createdAt"):
        raw = item.get(field)
        if raw is None:
            continue
        try:
            ts = int(raw)
        except (TypeError, ValueError):
            continue
        if ts > 0:
            return ts
    return None


def _dedupe_knowledge(data) -> dict:
    """按规范化标题合并重复知识点（T146 起跨会话全局合并，不再按会话硬分区——
    实测 86 条同名概念重复跨 15 会话，知识面板时间线越积越重复）。

    保优排序：summarySource 等级优先（manual > model > local），长度仅在
    同源时作为 tie-break——避免「手动摘要被更长的 AI 摘要覆盖」以及本地
    整卡摘要把模型逐条摘要又拉回去的来回覆盖。

    跨会话合并保留多会话归属：保留条写 sessionIds（全部归属会话，含自身）。
    大陆投影与按会话删除据此把这张卡算进每一个出现它的画布——去重不能把
    「跨画布共享概念」的信号一起压掉（城市/亲缘全靠跨会话条目活着）。
    """
    data = _normalize_knowledge(data)
    groups = {}
    for item_id, item in data.items():
        if not isinstance(item, dict):
            continue
        # 2026-10-12：单条不成组的条目同样过公式闸门（成组的在下方合并时已过）——
        # 知识点里夹带的散文「公式」与公式库同口径清除；只在真有变化时赋值，
        # 不破坏 api_save_knowledge 的「合并结果与库存一致就不写盘」短路
        if item.get("formulas"):
            cleaned, seen = [], set()
            for formula in item["formulas"]:
                normalized = _normalize_formula(str(formula))
                if normalized and _looks_like_formula(normalized) and normalized not in seen:
                    seen.add(normalized)
                    cleaned.append(normalized)
            if len(cleaned) != len(item["formulas"]):
                item["formulas"] = cleaned
        title_key = _normalize_knowledge_key(item.get("title", ""))
        if not title_key:
            continue
        groups.setdefault(title_key, []).append((item_id, item))

    remove_ids = []
    for group in groups.values():
        if len(group) < 2:
            continue
        group.sort(key=lambda kv: (
            -_summary_source_rank(kv[1]),
            len(str(kv[1].get("summary") or "")),
            len(kv[1].get("formulas") or []),
            # T224：末位 createdAt tie-break 同样会 int/str 混比 TypeError
            _num_or_zero(kv[1].get("createdAt")),
        ))
        keep_id, keep = group[-1]
        formulas = []
        seen = set()
        # 锚点/摘要继承从最高保优等级成员向下找（reversed：升序排列的组尾是保留条），
        # 与前端 dedupeKnowledgeItems 的 ranked（最优在前）同方向，保证前后端同口径
        for _, it in reversed(group):
            if not keep.get("anchorSummary") and it.get("anchorSummary"):
                keep["anchorSummary"] = it["anchorSummary"]
            for formula in it.get("formulas") or []:
                normalized = _normalize_formula(str(formula))
                # 2026-10-12：同过 _looks_like_formula 闸门——知识点条目里夹带的
                # 散文「公式」与公式库同口径清除，POST /api/knowledge 不再收
                if normalized and _looks_like_formula(normalized) and normalized not in seen:
                    seen.add(normalized)
                    formulas.append(normalized)
        keep["formulas"] = formulas
        # 保留条目摘要为空时不丢整组摘要：从组内非空成员继承摘要文本与锚点；
        # summarySource 保留保留条自身的标记（降级会让 manual 条目在下轮去重中被误删）
        if not str(keep.get("summary") or "").strip():
            for _, other in reversed(group):
                if str(other.get("summary") or "").strip():
                    keep["summary"] = other["summary"]
                    break
        # T146：跨会话归属合并——sessionIds 记录这张概念卡属于哪些画布
        sids = _merge_session_ids(group)
        if len(sids) > 1:
            keep["sessionIds"] = sids
        if not str(keep.get("sessionId") or "") and sids:
            keep["sessionId"] = sids[0]
        # 步骤 09：来源指针取并集、星标个人资产标记不丢（任一组员星标即保留）
        # 只并显式带 sourceRefs 的组员（旧条目无该字段不凭空造，保迁移前口径）
        ref_lists = []
        for _, it in group:
            if "sourceRefs" in it:
                refs = normalize_source_refs(it.get("sourceRefs"))
                if refs is not None:
                    ref_lists.append(refs)
        if "sourceRefs" in keep or ref_lists:
            keep["sourceRefs"] = _merge_source_refs(*ref_lists)
        if any(it.get("starred") for _, it in group):
            keep["starred"] = True
        for item_id, _ in group:
            if item_id != keep_id:
                remove_ids.append(item_id)

    for item_id in remove_ids:
        data.pop(item_id, None)
    return data


def _dedupe_knowledge_file(account: str = DEFAULT_ACCOUNT) -> None:
    def updater(data):
        return _dedupe_knowledge(data)

    _mutate_json(accounts.resolve_paths(account).knowledge_path, updater)


def _pick_knowledge_title(titles: list, content: str) -> str:
    """优先取学习卡片标题，其次取第一个非模块标题。"""
    module_keywords = (
        "物理直觉", "数学本质", "物理视角", "数学视角",
        "知识图谱", "延伸思考", "进阶学习", "学习方向",
        "苏格拉底追问",
    )
    card_title = next((t for t in titles if "PhyMathia" in t and "学习卡片" in t), None)
    if card_title:
        cleaned = _clean_knowledge_title(card_title)
        if cleaned:
            return cleaned
    for t in titles:
        if any(k in t for k in module_keywords):
            continue
        cleaned = _clean_knowledge_title(t)
        if cleaned:
            return cleaned
    return ""


def _formula_tags_from_content(content: str, formulas: list) -> dict:
    """按公式所在的 <physics>/<math> 区块给公式打标签。"""
    def _section(tag: str) -> str:
        m = re.search(rf"<{tag}>([\s\S]*?)</{tag}>", content, re.I)
        return m.group(1) if m else ""

    physics_content = _section("physics")
    math_content = _section("math")
    result = {}
    for formula in formulas:
        stripped = formula.strip("$").strip()
        tags = []
        if stripped and stripped in physics_content:
            tags.append("物理")
        if stripped and stripped in math_content:
            tags.append("数学")
        if tags:
            result[formula] = tags
    return result


def _local_formula_meaning(latex: str, summary: str, concept: str) -> str:
    """没有描述模型时，为单个公式生成一句具体、简短的含义。"""
    s = _normalize_formula(latex).strip("$").strip()
    s = re.sub(r"\s+", " ", s)
    rules = [
        (r"(\\sum|\\int).*e\^", "傅里叶级数/变换：用指数基元把信号分解为频率成分"),
        (r"\\sum", "傅里叶级数：用离散频率谐波叠加表示周期信号"),
        (r"\\int", "傅里叶变换：把信号分解为连续频率分量的积分表示"),
        (r"^F\s*=\s*-?\s*k\s*x", "胡克定律：回复力与位移大小成正比、方向相反"),
        (r"^T\s*=\s*2\\pi\\sqrt\{\\frac\{m\}\{k\}\}", "简谐运动周期由质量与劲度系数决定"),
        (r"^f\s*=\s*1\s*/\s*T", "频率是周期的倒数"),
        (r"\\omega\s*=\s*\\sqrt\{\\frac\{k\}\{m\}\}", "角频率由劲度系数与质量共同决定"),
        (r"E\s*=\s*\\frac\{1\}\{2\}kA\^2", "简谐运动总机械能与振幅平方成正比"),
        (r"v\(t\).*\\sin", "速度随时间呈正弦变化，相位落后于位移"),
        (r"a\(t\).*\\omega\^2.*x", "加速度与位移反向且成正比"),
        (r"x\(t\).*\\cos", "位移随时间余弦变化，A 为振幅"),
        (r"\\frac\{d\^2x\}\{dt\^2\}.*\\omega\^2.*x", "二阶线性微分方程：加速度与位移成正比且反向"),
    ]
    for pattern, description in rules:
        if re.search(pattern, s):
            return description
    if concept and concept != "相关公式":
        clean_concept = re.sub(r"的?(本质|原理|物理意义|数学意义|数学本质|含义|解释|相关公式)$", "", concept).strip()
        return f"{clean_concept}相关公式：用于描述{clean_concept}的定量关系"
    return "该公式用于描述物理量之间的定量关系"


def _local_knowledge_summary(title: str, formulas: list, category: str) -> str:
    """本地兜底的展示用摘要模板（P4 方案 C，离线确定性）。

    口径：「{标题}」：{首个公式含义（_local_formula_meaning 规则表）}（{分类}）；
    无公式退化为「{标题}」：{分类}知识点。标题与公式含义随条目变化，
    保证不同公式/概念的本地摘要至少文案不同（不再共用同一句整卡摘要）。
    与前端 _buildLocalKnowledgeSummary（chat-features.js）逐字同口径，
    合并保优按 summarySource 等级天然兼容。

    超长（>120）时按预算压缩标题保结构（「」/含义/分类括注保持完整），
    概念回退含义以标题为原料（≈2×标题长），收紧时先用 24 字标题上限压含义；
    末位 120 硬截断仅作兜底——不改变原本就适配的短标题输出（审查修复）。
    """
    t = str(title or "").strip()
    label = "物理" if category == "physics" else "数学" if category == "math" else "其他"
    first_formula = next((str(f).strip() for f in (formulas or []) if str(f or "").strip()), "")
    meaning = _local_formula_meaning(first_formula, "", t).strip() if first_formula else ""
    if meaning:
        s = f"「{t}」：{meaning}（{label}）"
        if len(s) > 120:
            m2 = _local_formula_meaning(first_formula, "", t[:24]).strip() or meaning
            budget = max(120 - len(m2) - len(label) - 5, 1)  # 固定开销：「」：（）共 5 字
            s = f"「{t[:budget]}」：{m2}（{label}）"
        return s[:120]
    s = f"「{t}」：{label}知识点"
    if len(s) > 120:
        budget = max(120 - len(label) - 6, 1)  # 固定开销：「」：知识点共 6 字
        s = f"「{t[:budget]}」：{label}知识点"
    return s[:120]


def _strip_formula_scan_noise(content: str) -> str:
    """回退 $..$ 扫描前剥掉 <viz> 块与代码围栏：里面的 $ 属于演示物料/代码（JS 模板串
    $${x}、shell $HOME），不是公式标注——实测曾把「${r.p}</b> 和$」当公式提走。
    标记优先哲学：<formula> 才是权威标注，回退只为没按约定标注的旧模型兜底，宁缺勿滥。
    与前端 chat-features.js _stripFormulaScanNoise 同口径。"""
    s = re.sub(r"<viz-spec(?:\s[^>]*)?>[\s\S]*?</viz-spec>", " ", str(content or ""), flags=re.I)
    s = re.sub(r"<viz>[\s\S]*?</viz>", " ", s)
    s = re.sub(r"```[\s\S]*?```", " ", s)
    # 未闭合围栏/<viz>/<viz-spec>（流截断）：其后是代码尾，同样不参与扫描
    m = re.search(r"```|<viz[>\s]|<viz-spec", s, re.I)
    if m:
        s = s[:m.start()]
    return s


def _salvage_unclosed_formula(content: str) -> str:
    """未闭合 <formula>（流式截断/模型漏闭合）补捞：渲染层从标签处截断显示，提取层
    同位兜底——只收标签后到行尾的尾段，且必须花括号配平、不以悬空命令/上下标符结尾
    （截断常发生在公式中间，残缺 LaTeX 宁可不收）。与前端 _salvageUnclosedFormula 同口径。"""
    text = str(content or "")
    m = re.search(r"<formula>(?![\s\S]*</formula>)", text, re.I)
    if not m:
        return ""
    # 与渲染层同款围栏保护：未闭合标签在代码围栏内＝字面文本，不是标注
    if len(re.findall(r"```", text[:m.start()])) % 2 == 1:
        return ""
    tail = text[m.end():].split("\n", 1)[0].strip()
    if not tail:
        return ""
    if re.search(r"[\\^_{,]$", tail):
        return ""
    # 尾 token 是裸的吃参数命令（\frac、\sqrt 等）：参数还没写出来＝截断在公式中段
    if re.search(r"\\(frac|dfrac|tfrac|sqrt|text|textrm|textbf|mathrm|mathbf|mathit"
                 r"|vec|hat|bar|tilde|overline|underline|dot|ddot|left|right|begin|end)$", tail):
        return ""
    depth = 0
    for ch in tail:
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        if depth < 0:
            return ""
    return tail if depth == 0 else ""


def _local_extract_knowledge(messages: list) -> list:
    """本地正则兜底提取：从最近的 assistant 消息提取公式与标题"""
    for msg in reversed(messages):
        if msg.get("role") != "assistant":
            continue
        content = msg.get("content") or ""
        if not content.strip():
            continue
        if msg.get("branchType") in ("followup", "confused", "socratic"):
            return []
        if _is_socratic_followup(content):
            return []

        formulas = []
        # 标记优先：AI 按规范标注的 <formula>...</formula> 是唯一权威来源
        tagged = re.findall(r"<formula>([\s\S]*?)</formula>", content, re.I)
        if tagged:
            for expr in tagged:
                normalized = _normalize_formula(expr)
                if normalized and _looks_like_formula(normalized) and normalized not in formulas:
                    formulas.append(normalized)
                if len(formulas) >= 8:
                    break
        # 一条闭合标注都没有、但存在未闭合开标签时，按渲染层截断位补捞
        if not formulas:
            salvaged = _salvage_unclosed_formula(content)
            if salvaged:
                normalized = _normalize_formula(salvaged)
                if normalized and _looks_like_formula(normalized):
                    formulas.append(normalized)
        # 无标注时回退：同时匹配 $$..$$、\(..\)（AI 实际输出格式）、\[..\]、$..$；
        # 扫描源先剥 viz/代码围栏，$$ 与 \[..\] 允许多行（2026-10-12 前正则不跨行，
        # 多行块公式整块漏提），行内 $..$ 仍限单行
        if not formulas:
            for m in re.finditer(r"\$\$([\s\S]+?)\$\$|\\\((.+?)\\\)|\\\[([\s\S]+?)\\\]|\$([^$\n]+)\$",
                                 _strip_formula_scan_noise(content)):
                expr = next((g for g in m.groups() if g), "")
                normalized = _normalize_formula(expr)
                # 过滤单字符/纯命令/纯单位等非公式（如 \(m\)、\(\omega\)、\text{rad/s}）
                if normalized and _looks_like_formula(normalized) and normalized not in formulas:
                    formulas.append(normalized)
                if len(formulas) >= 8:
                    break

        titles = [t.strip() for t in re.findall(r"^#{1,3}\s+(.+?)\s*$", content, re.M) if t.strip()]
        title = _pick_knowledge_title(titles, content)
        if not title:
            text = re.sub(r"<[^>]+>", " ", content)
            text = re.sub(
                r"^\s*#{1,3}\s*(?:[🔬📐🧠💡🗺️]+\s*)?(?:物理视角|数学视角|物理直觉|数学本质|知识图谱|延伸思考)\s*",
                "",
                text,
            )
            text = re.sub(r"\s+", " ", text).strip()
            concept_match = re.match(r"^([^，。；、]{2,24})是", text)
            title = concept_match.group(1) if concept_match else (text[:40] + ("..." if len(text) > 40 else ""))
        # 本地兜底的 title 可能是整段正文的前 40 字（模型推理泄漏时尤其如此）——
        # 与 AI 路径同一把尺子：不像知识点的整条不建，宁缺勿滥
        if _is_junk_knowledge_title(title):
            continue
        c = content[:2000]
        has_math_kw = any(k in c for k in ("方程", "函数", "导数", "积分", "矩阵", "几何", "代数", "微分", "定理", "证明", "数学"))
        has_phy_kw = any(k in c for k in ("物理", "力学", "电磁", "光学", "热", "振动", "波", "场", "力", "能量", "实验"))
        if has_phy_kw and not has_math_kw:
            category = "physics"
        elif has_math_kw and not has_phy_kw:
            category = "math"
        elif has_phy_kw and has_math_kw:
            category = "math" if ("数学本质" in c or "数学视角" in c) else "physics"
        else:
            category = "other"

        formula_tags = _formula_tags_from_content(content, formulas)
        # 整卡摘要原文（正文头 120 字）仅作画布定位锚点（P2 anchorSummary 契约）；
        # 有 <summary> 标签时 main.py 会用其内容覆盖锚点（_extract_summary 口径）
        anchor = re.sub(r"\s+", " ", content)[:120]
        # 展示用摘要（P4 模板化）：「{title}」+ 首个公式含义（本地规则表）+ 分类，
        # 不同公式/概念文案不同；无模型/弱网时不再千篇一律
        summary = _local_knowledge_summary(title, formulas, category)
        tags = ["物理" if category == "physics" else "数学" if category == "math" else "其他"]
        module_key = ""
        for formula in formulas:
            module_key = _formula_module_key(
                {"formula_tags": formula_tags, "tags": tags, "category": category},
                formula,
            )
            if module_key:
                break
        if not module_key:
            module_key = "math" if category == "math" else "physics" if category == "physics" else "answer"
        return [{
            "title": title[:80],
            "category": category,
            "tags": tags,
            "summary": summary,
            # 整卡摘要原文仅作定位锚点（P4 起展示摘要为模板文案，两者分离）
            "anchorSummary": anchor,
            "summarySource": "local",
            "formulas": formulas,
            "formula_tags": formula_tags,
            "moduleKey": module_key,
        }]
    return []



_PROFILE_OP_KINDS = ("new", "confirm", "update", "remove")


def _extract_json_array(text: str, key: str):
    r"""从容错文本中提取 "key": [...] 的数组片段（含方括号），失败返回 None。

    用括号深度扫描而非懒惰正则：fact 文本本身含 `]`（如「物理[选修]」）时，
    `(\[[\s\S]*?\])` 停在第一个 `]` 上，截出的片段 JSON 非法 → 整轮画像
    ops 被静默丢弃（09-20 修复）。扫描跳过字符串字面量内部的括号。"""
    m = re.search(r'"' + re.escape(key) + r'"\s*:\s*\[', text)
    if not m:
        return None
    start = m.end() - 1
    depth = 0
    in_str = False
    esc = False
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return text[start:i + 1]
    return None


def _parse_profile_facts(text: str) -> list:
    """从提取模型输出中容错解析 profile_facts 候选（旧格式，失败返回空列表）。"""
    if not text:
        return []
    fragment = _extract_json_array(text, "profile_facts")
    if not fragment:
        return []
    try:
        data = json.loads(fragment)
    except (json.JSONDecodeError, ValueError):
        return []
    result = []
    for it in data if isinstance(data, list) else []:
        if isinstance(it, dict) and str(it.get("fact") or "").strip():
            result.append({
                "fact": str(it["fact"]).strip()[:120],
                "category": str(it.get("category") or "other")[:20],
            })
    return result


def _parse_profile_ops(text: str) -> list:
    """从提取模型输出中容错解析 profile_ops 合并操作（失败返回空列表）。"""
    if not text:
        return []
    fragment = _extract_json_array(text, "profile_ops")
    if not fragment:
        return []
    try:
        data = json.loads(fragment)
    except (json.JSONDecodeError, ValueError):
        return []
    result = []
    for it in data if isinstance(data, list) else []:
        if not isinstance(it, dict):
            continue
        kind = str(it.get("op") or "").strip().lower()
        if kind not in _PROFILE_OP_KINDS:
            continue
        result.append({
            "op": kind,
            "id": str(it.get("id") or "").strip()[:32],
            "fact": str(it.get("fact") or "").strip()[:120],
            "category": str(it.get("category") or "other").strip()[:20],
        })
    return result


def _reply_has_json_object(text: str) -> bool:
    """200 语义校验：回复含可解析的 JSON 对象（空 items 对象合法，纯闲聊/坏 JSON 不合法）。"""
    if not isinstance(text, str) or not text.strip():
        return False
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    if m:
        raw = m.group(1)
    else:
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            return False
        raw = text[start:end + 1]
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return False
    return isinstance(data, dict)


def read_knowledge_map(account: str) -> dict:
    """公开纯只读知识 map（id -> item），供打包台 L1 旧知筛选使用；账号必填无默认。"""
    raw = storage._read_json_cached(accounts.resolve_paths(account).knowledge_path, {})
    return dict(_normalize_knowledge(raw))


async def _ai_extract_knowledge(messages: list, provider: str, api_key: str, model: str, base_url: str,
                                level: str = "university", profile_digest: str = "",
                                env_key_used: bool = False, account: str = "") -> tuple:
    """调用 AI 模型提取知识点（非流式），返回 (items, profile_facts, profile_ops) 三元组。"""
    if not base_url:
        base_url = AI_PROVIDERS.get(provider, {}).get("base_url", "")
    if not base_url:
        return [], [], []
    # env_key_used 由路由层（resolve_api_key）传入：key 已解析时这里原样返回、
    # 标志沿用入参；直接以空 key 调用（测试/旧调用方）时在本地兜底并计算标志。
    # deepseek 的 env 密钥若不带头衔标志，validate_model_target 会放行任意
    # https 域名，密钥即外发（09-20 SSRF 修复）
    api_key, env_fallback = resolve_api_key(provider, api_key)
    env_key_used = env_key_used or env_fallback
    try:
        base_url = validate_model_target(provider, base_url, env_key_used)
    except ValueError:
        # 目标非法（SSRF 防护）：放弃 AI 提取，回退本地规则提取
        return [], [], []

    # 取最近一轮对话（最后一条 user 消息及之后）
    # 知识提取/公式描述只吃「门槛」这一轴（T613 拍板）：它们产的是知识点与公式
    # 描述，与回答的展开风格无关——注入 style/custom 只会让摘要跟着变长变短，
    # 污染知识库。难度串前仍保留「难度要求：」标签，与历史口径逐字节一致。
    level_suffix = LEVEL_PROMPTS[resolve_level(level)]
    # L6-18：默认 knowledge_extract 为纯模式三（零画像占位）；仅显式传入非空 profile_digest
    # （profile_candidates 显式任务/用户显式勾选）才追加画像候选指令段。
    system_prompt = KNOWLEDGE_EXTRACT_PROMPT
    if profile_digest and profile_digest.strip():
        system_prompt += "\n\n" + PROFILE_CANDIDATES_SUFFIX.replace("{profile_digest}", profile_digest.strip())
    msgs = [{"role": "system", "content": system_prompt + "\n\n难度要求：" + level_suffix}]
    last_user_idx = -1
    for i, m in enumerate(messages):
        if m.get("role") == "user":
            last_user_idx = i
    if last_user_idx >= 0:
        recent = messages[last_user_idx:]
    else:
        recent = messages[-4:]
    msgs.extend({"role": m.get("role", "user"), "content": (m.get("content") or "")[:4000]} for m in recent)

    # 出网样板收口（T222）：构造与记账在 http_client.post_chat_completion；
    # client 仍经本模块 get_http_client() 取得（tests 打桩锚，别挪进共享函数）。
    # 网关桶固定 phymathia-extract：同功能调用落同一缓存桶，不与对话链路挤占
    client = get_http_client()
    data = await post_chat_completion(
        client, provider=provider, model=model, base_url=base_url, api_key=api_key,
        messages=msgs, temperature=0.3, usage_kind="extract", gateway_bucket="phymathia-extract",
        account_id=account or None, semantic_validator=_reply_has_json_object)
    content = data["choices"][0]["message"]["content"]
    items = _parse_extract_json(content)
    profile_facts = _parse_profile_facts(content)
    profile_ops = _parse_profile_ops(content)
    return items, profile_facts, profile_ops



def _formula_module_key(item: dict, formula: str) -> str:
    module_key = item.get("moduleKey")
    if module_key in ("physics", "math"):
        return module_key
    tags = (item.get("formula_tags") or {}).get(formula) or item.get("tags") or []
    if "数学" in tags:
        return "math"
    if "物理" in tags:
        return "physics"
    category = item.get("category")
    if category == "math":
        return "math"
    if category == "physics":
        return "physics"
    return ""



def _add_formulas_from_items(items: list, session_id: str, descriptions: dict = None, message_id: str = "",
                             account: str = DEFAULT_ACCOUNT) -> int:
    """将提取出的公式自动写入公式库，返回新增数量；descriptions 为 {latex: 简要描述}"""
    if not items:
        return 0
    descriptions = descriptions or {}
    now = int(time.time() * 1000)
    count = 0
    changed = False

    def updater(data):
        nonlocal count, changed
        # 公式库可能被人工/外部写进 value 非 dict 的脏条目（JSON 语法合法，
        # 但 value 是 null/字符串/数字/数组）。下面的 v.get 会抛 AttributeError，
        # updater 一抛异常 _mutate_json 就不写回，坏条目永久滞留、每次 AI 入库
        # 都 500 且不自愈。入口复用 POST /api/formulas 的 _dedupe_formula_map
        # 全量重写（跳过非 dict 条目），三条写路径同口径；清洗造成的差异也要
        # 计入 changed，否则本轮没有新公式入库时坏条目仍不会落盘清除。
        cleaned = _dedupe_formula_map(data)
        if cleaned != data:
            data = cleaned
            changed = True
        formula_index = {
            _formula_key(v.get("latex")): v
            for v in data.values()
            if isinstance(v, dict)
        }
        for it in items:
            title = it.get("title", "")
            summary = it.get("summary", "")
            tags = it.get("tags", [])
            formula_tags = it.get("formula_tags") or {}
            for f in (it.get("formulas") or []):
                latex = _normalize_formula(str(f).strip())
                # 过滤单字符/纯命令/纯单位（双保险：提取层已过滤，入库层再拦一道）
                if not latex or not _looks_like_formula(latex):
                    continue
                fkey = _formula_key(latex)
                existing = formula_index.get(fkey)
                if existing:
                    # 快速本地提取可能先写入摘要，后续描述模型返回时只更新说明。
                    # T146：同公式跨会话不再各建一条——归属并入 sessionIds。
                    model_description = (descriptions.get(latex) or "").strip()
                    meaning_source = "model" if model_description else "local"
                    description = model_description or _local_formula_meaning(latex, summary, title)
                    old_meaning = (existing.get("meaning") or "").strip()
                    old_source = str(existing.get("meaningSource") or "local")
                    module_key = _formula_module_key(it, latex)
                    if session_id and session_id not in (existing.get("sessionIds") or []) \
                            and session_id != existing.get("sessionId"):
                        existing["sessionIds"] = _merge_session_ids([("keep", existing), ("new", {"sessionId": session_id})])
                        changed = True
                    if message_id and not existing.get("messageId"):
                        existing["messageId"] = message_id
                        changed = True
                    if module_key and not existing.get("moduleKey"):
                        existing["moduleKey"] = module_key
                        changed = True
                    if description and old_meaning != description[:200]:
                        can_update = meaning_source == "model" or old_source != "model"
                        if can_update and (
                            not old_meaning
                            or old_meaning == summary
                            or old_meaning.startswith("该公式")
                            or meaning_source == "model"
                        ):
                            existing["meaning"] = description[:200]
                            existing["meaningSource"] = meaning_source
                            changed = True
                    continue
                fid = "f_" + uuid.uuid4().hex[:12]
                # 描述模型生成的简要描述优先，否则为单个公式生成具体说明
                model_description = (descriptions.get(latex) or "").strip()
                meaning_source = "model" if model_description else "local"
                meaning = model_description or _local_formula_meaning(latex, summary, title)
                data[fid] = {
                    "id": fid,
                    "latex": latex,
                    "concept": title[:80],
                    "meaning": meaning[:200],
                    "meaningSource": meaning_source,
                    "topic": "",
                    "related": formula_tags.get(latex) or tags[:8],
                    "sessionId": session_id,
                    "messageId": message_id,
                    "moduleKey": _formula_module_key(it, latex),
                    "createdAt": now,
                }
                formula_index[fkey] = data[fid]
                count += 1
        # T146：写入路径顺手做一次全局去重（跨会话旧重复在第一次新写入时收敛）
        return _dedupe_formula_map(data) if count or changed else None

    _mutate_json(accounts.resolve_paths(account).formulas_path, updater)
    # 步骤 09：AI 入库直写公式库也算库存变化——递增 formula revision，让前端
    # 的「sinceRevision/baseRevision」同步能感知服务端侧的新增（不只 /sync 写入）
    if count or changed:
        bump_sync_revision(account, "formula")
    return count


def _delete_items_by_session(path: Path, session_id: str, on_removed=None, on_orphaned=None) -> int:
    """sessionIds 感知的按会话删除（T146）：条目从该会话的归属里摘除，
    还有别的归属就把主 sessionId 改到剩余归属（孤儿闸门要求 sessionId 指向
    活会话），一个归属都不剩才整条删除。返回受影响条数。

    on_removed(整条删除的 id 列表)：在 updater 内回调（同持全局 _JSON_LOCK）。
    526 起调用方在此登记知识墓碑——删会话连带删掉的独占条目与单条 DELETE 走
    同一条「删得掉」防线，兄弟标签页残留副本推回时被 POST 闸门拒收；回收站
    恢复链（trash._restore_payload_data）对回写条目按需除名。

    步骤 09（sourceRefs 生命周期，L5-43）：带 sourceRefs 的条目改为「只摘死
    指针」——删画布只移除该画布的 sourceRef，其他来源仍在则保留；来源全没了
    时，个人资产（星标/手改摘要/手动新建）保留为 `sourceRefs: []` 不删，纯
    自动未碰项移除并经 on_orphaned({id: item}) 回调移入回收站（调用方负责
    快照；未传 on_orphaned 时等同直接删除）。无 sourceRefs 字段的旧条目走原
    「sessionIds 归属」口径（旧孤儿闸门过渡期只在旧兼容入口）。"""
    affected = []
    removed_ids = []
    orphaned_items = {}

    def updater(data):
        nonlocal affected
        if not isinstance(data, dict):
            return None
        changed = False
        for key, item in list(data.items()):
            if not isinstance(item, dict):
                continue
            has_refs_field = "sourceRefs" in item
            refs = normalize_source_refs(item.get("sourceRefs")) if has_refs_field else None
            if has_refs_field and refs is None:
                refs = []
            sids, seen = [], set()
            for sid in [item.get("sessionId"), *(item.get("sessionIds") or [])]:
                s = str(sid or "")
                if s and s not in seen:
                    seen.add(s)
                    sids.append(s)
            ref_hit = bool(refs) and any(r.get("canvasId") == session_id for r in refs)
            if session_id not in sids and not ref_hit:
                continue
            rest = [s for s in sids if s != session_id]
            rest_refs = [r for r in (refs or []) if r.get("canvasId") != session_id]
            if rest_refs or rest:
                # 还有其他来源：只摘掉本画布的指针/归属
                if rest:
                    item["sessionId"] = rest[0]
                    if len(rest) > 1:
                        item["sessionIds"] = rest
                    else:
                        item.pop("sessionIds", None)
                else:
                    item.pop("sessionId", None)
                    item.pop("sessionIds", None)
                if has_refs_field:
                    item["sourceRefs"] = rest_refs
                affected.append(key)
                changed = True
            elif has_refs_field and _is_personal_knowledge(item):
                # 来源全没了的个人资产：保留为个人条目（sourceRefs:[] 合法）
                item["sourceRefs"] = []
                item.pop("sessionId", None)
                item.pop("sessionIds", None)
                affected.append(key)
                changed = True
            else:
                data.pop(key, None)
                removed_ids.append(key)
                if has_refs_field:
                    orphaned_items[key] = item
                affected.append(key)
                changed = True
        if removed_ids and on_removed:
            on_removed(removed_ids)
        if orphaned_items and on_orphaned:
            on_orphaned(orphaned_items)
        return data if changed else None

    _mutate_json(path, updater)
    return len(affected)



def _extract_summary(messages: list) -> str:
    """从最近 assistant 消息提取 <summary> 标签内容（主模型输出的一句话摘要）"""
    for msg in reversed(messages):
        if msg.get("role") != "assistant":
            continue
        m = re.search(r"<summary>([\s\S]*?)</summary>", msg.get("content") or "", re.I)
        if m:
            return m.group(1).strip()[:200]
    return ""




async def _describe_formulas(summary: str, formulas: list, knowledge_items: list, provider: str, api_key: str, model: str, base_url: str, level: str = "university", env_key_used: bool = False, account: str = "") -> tuple:
    """调用描述模型，一次返回公式描述与知识点摘要两块（不增加请求数）。

    返回 (descriptions, summaries) 二元组：
    - descriptions: {latex: 公式描述}
    - summaries: {知识点名: 该知识点本身的摘要（≤60字，含公式含义）}
    失败返回 ({}, {})。
    """
    # env_key_used 语义同 _ai_extract_knowledge：路由层已解析则沿用标志，
    # 空 key 直接调用时本地兜底（09-20 SSRF 修复）
    api_key, env_fallback = resolve_api_key(provider, api_key)
    env_key_used = env_key_used or env_fallback
    knowledge_lines = []
    for it in (knowledge_items or []):
        if not isinstance(it, dict):
            continue
        title = str(it.get("title") or "").strip()
        if not title:
            continue
        fs = "、".join(str(f) for f in (it.get("formulas") or []) if str(f).strip())
        knowledge_lines.append(f"- {title}" + (f"（公式：{fs}）" if fs else ""))
    if (not formulas and not knowledge_lines) or not model:
        return {}, {}
    # 以下三条拒绝路径也必须返回二元组：main.py 对返回值做元组解包，
    # 漏改成裸 {} 会让 /api/extract_knowledge 整个 500
    if not api_key and provider not in _KEY_OPTIONAL_PROVIDERS:
        return {}, {}
    if not base_url:
        base_url = AI_PROVIDERS.get(provider, {}).get("base_url", "")
    if not base_url:
        return {}, {}
    try:
        base_url = validate_model_target(provider, base_url, env_key_used)
    except ValueError:
        return {}, {}
    user_parts = [f"对话摘要：{summary[:300]}"]
    if formulas:
        user_parts.append("公式列表：\n" + "\n".join(f"- {f}" for f in formulas))
    if knowledge_lines:
        user_parts.append("知识点列表：\n" + "\n".join(knowledge_lines))
    msgs = [
        {"role": "system", "content": DESCRIBE_PROMPT + "\n\n难度要求：" + LEVEL_PROMPTS[resolve_level(level)]},
        {"role": "user", "content": "\n".join(user_parts)},
    ]
    # 出网样板收口（T222）：同 extract 处说明；桶固定 phymathia-describe
    try:
        client = get_http_client()
        data = await post_chat_completion(
            client, provider=provider, model=model, base_url=base_url, api_key=api_key,
            messages=msgs, temperature=0.2, usage_kind="describe", gateway_bucket="phymathia-describe",
            account_id=account or None, semantic_validator=_reply_has_json_object)
        content = data["choices"][0]["message"]["content"]
        m = re.search(r"\{[\s\S]*\}", content)
        if not m:
            return {}, {}
        parsed = json.loads(m.group(0))
        descs = parsed.get("descriptions", {}) if isinstance(parsed, dict) else {}
        result = {}
        for k, v in descs.items():
            if isinstance(v, str) and v.strip():
                normalized_key = _normalize_formula(k)
                if normalized_key:
                    result[normalized_key] = v.strip()[:80]
        summaries = {}
        raw_summaries = parsed.get("summaries", {}) if isinstance(parsed, dict) else {}
        if isinstance(raw_summaries, dict):
            for k, v in raw_summaries.items():
                if isinstance(v, str) and v.strip():
                    summaries[str(k).strip()[:80]] = v.strip()[:200]
        return result, summaries
    except Exception as e:
        logger.warning(f"Describe formulas failed: {e}")
        return {}, {}



# ====== 步骤 09（A-8 / L5-40,42~44）：知识/公式「离线草稿→联网盖章」同步回执 ======
# 新接口 POST /api/knowledge/sync 与 POST /api/formulas/sync（旧 POST 保留兼容一版）。
# 请求信封 {protocol:2, baseRevision, sinceRevision, ops:[{clientOpId, clientDraftId,
# item, baseUpdatedAt}], deleted:{id:deletedAt}, restoreIds:[...]}；服务端在同一把
# 账号锁内原子完成 ①restoreIds 除碑→upsert 打新 updatedAt ②deleted 登记墓碑并清
# 删前旧副本 ③清洗/闸门/去重合并 ④无变化不写盘（T202）；⑤递增 revision 并写有界
# clientOpId→回执幂等表（kv/meta/ksync.json，重启后重试不重复建条目）。
# 回执 {ok, revision, fullSyncRequired, results[], upserts[], tombstones{}, removedIds[],
# items?/formulas?}；results 逐条 status ∈ accepted/updated/merged/rejected + canonicalId
# / mergedFromIds / canonicalItem / reasonCode / message。
SYNC_PROTOCOL = 2
KNOWLEDGE_ITEMS_MAX = 5000
KNOWLEDGE_ITEM_MAX_BYTES = 256 * 1024
FORMULAS_ITEMS_MAX = 5000
FORMULA_LATEX_MAX_CHARS = 5000
_SYNC_OPS_MAX = 300
_SYNC_OPS_TTL_MS = 7 * 24 * 3600 * 1000
_SYNC_META_KEYS = {"knowledge": "knowledge_sync_meta", "formula": "formula_sync_meta"}
_SYNC_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


class SyncRequestError(ValueError):
    """同步信封形状非法（路由转 HTTP 400/413，detail 带 code）。"""

    def __init__(self, message: str, status_code: int = 400, code: str = "invalid_sync_request"):
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def _parse_sync_envelope(payload, kind: str) -> dict:
    if not isinstance(payload, dict):
        raise SyncRequestError("同步请求必须是 JSON 对象")
    proto = payload.get("protocol", SYNC_PROTOCOL)
    if isinstance(proto, bool) or proto != SYNC_PROTOCOL:
        raise SyncRequestError("同步协议版本不支持（protocol 须为 2）", code="invalid_sync_protocol")
    ops = payload.get("ops", [])
    if ops is None:
        ops = []
    if not isinstance(ops, list):
        raise SyncRequestError("'ops' 必须是数组")
    deleted = payload.get("deleted", {})
    if deleted is None:
        deleted = {}
    if not isinstance(deleted, dict):
        raise SyncRequestError("'deleted' 必须是对象")
    restore_ids = payload.get("restoreIds", [])
    if restore_ids is None:
        restore_ids = []
    if not isinstance(restore_ids, list):
        raise SyncRequestError("'restoreIds' 必须是数组")
    max_ops = KNOWLEDGE_ITEMS_MAX if kind == "knowledge" else FORMULAS_ITEMS_MAX
    if len(ops) > max_ops:
        raise SyncRequestError(
            f"单次同步 {len(ops)} 条超过上限 {max_ops} 条，拒绝写入",
            status_code=413, code="batch_too_large")

    def _opt_int(name):
        raw = payload.get(name)
        if raw is None:
            return None
        if isinstance(raw, bool):
            raise SyncRequestError(f"'{name}' 必须是非负整数")
        if isinstance(raw, int):
            if raw < 0:
                raise SyncRequestError(f"'{name}' 必须是非负整数")
            return raw
        if isinstance(raw, float) and raw.is_integer() and raw >= 0:
            return int(raw)
        raise SyncRequestError(f"'{name}' 必须是非负整数")

    return {
        "ops": ops,
        "deleted": deleted,
        "restore_ids": [x for x in restore_ids if isinstance(x, str) and _SYNC_ID_RE.match(x)],
        "base_revision": _opt_int("baseRevision"),
        "since_revision": _opt_int("sinceRevision"),
    }


def _sync_meta_read(account: str, kind: str) -> dict:
    key = _SYNC_META_KEYS[kind]
    raw = storage.kv_read(key, None, account)
    meta = {"revision": 0, "ops": {}}
    if isinstance(raw, dict):
        rev = raw.get("revision")
        if isinstance(rev, int) and not isinstance(rev, bool) and rev >= 0:
            meta["revision"] = rev
        ops = raw.get("ops")
        if isinstance(ops, dict):
            meta["ops"] = {k: v for k, v in ops.items()
                           if isinstance(k, str) and isinstance(v, dict)}
    return meta


def _sync_meta_write(account: str, kind: str, meta: dict, now: int) -> None:
    ops = meta.get("ops") or {}
    cutoff = now - _SYNC_OPS_TTL_MS
    kept = []
    for k, v in ops.items():
        if not isinstance(k, str) or not isinstance(v, dict):
            continue
        try:
            at = int(v.get("at") or 0)
        except (TypeError, ValueError):
            at = 0
        if at >= cutoff:
            kept.append((k, v, at))
    kept.sort(key=lambda kv: kv[2])
    if len(kept) > _SYNC_OPS_MAX:
        kept = kept[-_SYNC_OPS_MAX:]
    storage.kv_write(_SYNC_META_KEYS[kind], {
        "revision": int(meta.get("revision") or 0),
        "ops": {k: {"at": at, "result": v.get("result")} for k, v, at in kept},
    }, account)


def sync_revision(account: str, kind: str = "knowledge") -> int:
    return int(_sync_meta_read(account, kind).get("revision") or 0)


def bump_sync_revision(account: str, kind: str = "knowledge") -> int:
    """旧写路径（legacy POST/DELETE/AI 入库/清空）变更库存后递增 revision。

    在写路径锁内调用（与库存修改同一临界区）；返回新 revision。"""
    now = int(time.time() * 1000)
    meta = _sync_meta_read(account, kind)
    meta["revision"] = int(meta.get("revision") or 0) + 1
    _sync_meta_write(account, kind, meta, now)
    return meta["revision"]


def _deep_copy_json(obj):
    return json.loads(json.dumps(obj, ensure_ascii=False))


def _merge_knowledge_fields(keep: dict, incoming: dict, now: int) -> None:
    """把 incoming 合并进 keep（就地）：摘要按来源保优、公式/来源指针/归属取并集、
    星标 OR、缺失字段补齐，最后打服务端权威 updatedAt。手动合并与 /sync 共用。"""
    inc_rank = _summary_source_rank(incoming)
    keep_rank = _summary_source_rank(keep)
    inc_summary = str(incoming.get("summary") or "").strip()
    keep_summary = str(keep.get("summary") or "").strip()
    if inc_summary and keep_summary != inc_summary:
        if inc_rank < keep_rank or (inc_rank == keep_rank and len(inc_summary) > len(keep_summary)):
            keep["summary"] = incoming["summary"]
            keep["summarySource"] = incoming.get("summarySource") or "local"
    elif not keep_summary and inc_summary:
        keep["summary"] = incoming["summary"]
        keep["summarySource"] = incoming.get("summarySource") or "local"
    formulas, seen = [], set()
    for src in (keep.get("formulas") or [], incoming.get("formulas") or []):
        for f in src:
            normalized = _normalize_formula(str(f))
            if normalized and _looks_like_formula(normalized) and normalized not in seen:
                seen.add(normalized)
                formulas.append(normalized)
    if formulas or "formulas" in keep or "formulas" in incoming:
        keep["formulas"] = formulas
    for field in ("anchorSummary", "moduleKey", "messageId", "nodeId", "concept"):
        if not keep.get(field) and incoming.get(field):
            keep[field] = incoming[field]
    if incoming.get("tags"):
        merged_tags, seen_t = [], set()
        for t in list(keep.get("tags") or []) + list(incoming.get("tags") or []):
            ts = str(t).strip()
            if ts and ts not in seen_t:
                seen_t.add(ts)
                merged_tags.append(ts)
        keep["tags"] = merged_tags[:12]
    for field in ("category", "source"):
        if not keep.get(field) and incoming.get(field):
            keep[field] = incoming[field]
    if "sourceRefs" in keep or "sourceRefs" in incoming:
        refs_keep = normalize_source_refs(keep.get("sourceRefs")) if "sourceRefs" in keep else []
        refs_inc = normalize_source_refs(incoming.get("sourceRefs")) if "sourceRefs" in incoming else []
        keep["sourceRefs"] = _merge_source_refs(refs_keep or [], refs_inc or [])
    sids = _merge_session_ids([("k", keep), ("i", incoming)])
    if len(sids) > 1:
        keep["sessionIds"] = sids
    if not str(keep.get("sessionId") or "") and sids:
        keep["sessionId"] = sids[0]
    if incoming.get("starred") is True or keep.get("starred") is True:
        keep["starred"] = True
    keep["updatedAt"] = now


def _knowledge_sync_apply_item(stock: dict, title_index: dict, item, now: int, tombstones: dict) -> dict:
    """单条知识 op 的清洗/闸门/去重合并（就地改 stock）。返回不带 clientOpId 的结果。"""

    def rej(code, message, cid=None):
        return {"status": "rejected", "canonicalId": cid, "reasonCode": code, "message": message}

    if not isinstance(item, dict):
        return rej("invalid_shape", "条目必须是对象")
    try:
        raw_size = len(json.dumps(item, ensure_ascii=False, default=str).encode("utf-8"))
    except (TypeError, ValueError):
        raw_size = KNOWLEDGE_ITEM_MAX_BYTES + 1
    if raw_size > KNOWLEDGE_ITEM_MAX_BYTES:
        return rej("oversize", f"单条条目超过 {KNOWLEDGE_ITEM_MAX_BYTES // 1024}KB 上限")
    has_refs_key = "sourceRefs" in item
    if has_refs_key:
        refs = normalize_source_refs(item.get("sourceRefs"))
        if refs is None:
            return rej("invalid_source_ref", "sourceRefs 形状非法（需为 [{canvasId, nodeId}]）")
    else:
        refs = None
    it = dict(item)
    if refs is None:
        refs = _item_source_refs(it)  # 旧字段过渡：sessionId(+nodeId) 派生显式指针
    it["sourceRefs"] = refs
    _strip_nonfinite_ts(it, now)
    it["createdAt"] = _coerce_created_at(it.get("createdAt"), now)
    if "updatedAt" in it:
        coerced = _coerce_created_at(it.get("updatedAt"), 0)
        if coerced and coerced > 0:
            it["updatedAt"] = coerced
        else:
            it.pop("updatedAt", None)
    if not _is_acceptable_knowledge_item(it):
        return rej("not_knowledge_title", "标题不像知识点名称，未收入")
    tkey = _normalize_knowledge_key(it.get("title", ""))
    if not tkey:
        return rej("not_knowledge_title", "缺少有效标题，未收入")
    raw_id = it.get("id")
    iid = raw_id if isinstance(raw_id, str) and _SYNC_ID_RE.match(raw_id) else ""
    if not iid:
        iid = "k_" + uuid.uuid4().hex[:12]
    it["id"] = iid
    ts = _knowledge_item_ts(it)
    deleted_at = tombstones.get(iid)
    if deleted_at is not None and ts is not None and ts <= deleted_at:
        return rej("tombstoned", "该条目已被删除，不静默复活；如确需重建请作为新条目提交", cid=iid)
    existing_id = title_index.get(tkey)
    if existing_id and existing_id != iid and isinstance(stock.get(existing_id), dict):
        keep = stock[existing_id]
        _merge_knowledge_fields(keep, it, now)
        return {"status": "merged", "canonicalId": existing_id, "mergedFromIds": [iid],
                "canonicalItem": _deep_copy_json(keep)}
    if iid in stock and isinstance(stock.get(iid), dict):
        keep = stock[iid]
        old_tkey = _normalize_knowledge_key(keep.get("title", ""))
        if it.get("title") and tkey != old_tkey:
            title_index.pop(old_tkey, None)
            keep["title"] = it["title"]
        _merge_knowledge_fields(keep, it, now)
        title_index[tkey] = iid
        return {"status": "updated", "canonicalId": iid, "canonicalItem": _deep_copy_json(keep)}
    it["updatedAt"] = now
    stock[iid] = it
    title_index[tkey] = iid
    return {"status": "accepted", "canonicalId": iid, "canonicalItem": _deep_copy_json(it)}


def apply_knowledge_sync(account: str, payload) -> dict:
    """POST /api/knowledge/sync 领域属主实现（路由薄壳）。"""
    env = _parse_sync_envelope(payload, "knowledge")
    paths = accounts.resolve_paths(account)
    now = int(time.time() * 1000)
    with storage._JSON_LOCK:
        meta = _sync_meta_read(account, "knowledge")
        rev_before = int(meta.get("revision") or 0)
        meta_ops = meta["ops"]
        tombstones = trash.knowledge_tombstone_read(paths)
        tomb_before = dict(tombstones)
        restore_ids = env["restore_ids"]
        if restore_ids:
            # ① 同锁先除碑，再 upsert（#637 升级为服务端原子动作，跨标签页无夹缝）
            trash.knowledge_tombstone_unregister(paths, restore_ids)
            tombstones = trash.knowledge_tombstone_read(paths)
        if env["deleted"]:
            # ② 客户端上报已删清单：补登记墓碑（登记后的整表同轮生效）
            tombstones = trash.knowledge_tombstone_register(paths, env["deleted"])
        tomb_changed = tombstones != tomb_before
        results = []
        removed_ids = []
        upsert_ids = []
        new_ops = {}
        state = {"changed": False}

        def updater(data):
            stock = dict(_normalize_knowledge(data))
            # 残留自愈：登记表里的 id 若仍活在库存且时间戳 ≤ 删除时刻，一并清掉
            for key, deleted_at in list(tombstones.items()):
                ts = _knowledge_item_ts(stock.get(key))
                if ts is not None and ts <= deleted_at:
                    stock.pop(key, None)
                    removed_ids.append(key)
                    state["changed"] = True
            title_index = {}
            for sid_key, sitem in stock.items():
                if isinstance(sitem, dict):
                    tk = _normalize_knowledge_key(sitem.get("title", ""))
                    if tk and tk not in title_index:
                        title_index[tk] = sid_key
            for op in env["ops"]:
                if not isinstance(op, dict):
                    results.append({"clientOpId": "", "clientDraftId": "", "status": "rejected",
                                    "canonicalId": None, "reasonCode": "invalid_shape",
                                    "message": "op 必须是对象"})
                    continue
                raw_op_id = op.get("clientOpId")
                op_id = raw_op_id if isinstance(raw_op_id, str) and _SYNC_ID_RE.match(raw_op_id) else ""
                draft_id = op.get("clientDraftId") if isinstance(op.get("clientDraftId"), str) else ""
                cached = meta_ops.get(op_id) or new_ops.get(op_id) if op_id else None
                if cached is not None:
                    res = dict(cached.get("result") or {})
                    cid = res.get("canonicalId")
                    if res.get("status") in ("accepted", "updated", "merged") and isinstance(stock.get(cid), dict):
                        res["canonicalItem"] = _deep_copy_json(stock[cid])
                    res["clientOpId"] = op_id
                    res["clientDraftId"] = draft_id or res.get("clientDraftId") or ""
                    results.append(res)
                    if res.get("status") in ("accepted", "updated", "merged") and cid:
                        upsert_ids.append(cid)
                    continue
                res = _knowledge_sync_apply_item(stock, title_index, op.get("item"), now, tombstones)
                if res.get("status") != "rejected":
                    state["changed"] = True
                    cid = res.get("canonicalId")
                    if cid:
                        upsert_ids.append(cid)
                full = {"clientOpId": op_id, "clientDraftId": draft_id, **res}
                results.append(full)
                if op_id:
                    new_ops[op_id] = {"at": now,
                                      "result": {k: v for k, v in full.items() if k != "canonicalItem"}}
            if not state["changed"]:
                return None
            before_ids = set(stock)
            stock = _dedupe_knowledge(stock)
            for gone in before_ids - set(stock):
                if gone not in removed_ids:
                    removed_ids.append(gone)
            return stock

        final_stock = _mutate_json(paths.knowledge_path, updater)
        if not isinstance(final_stock, dict):
            final_stock = {}
        for r in results:
            cid = r.get("canonicalId")
            if r.get("status") in ("accepted", "updated", "merged") and isinstance(final_stock.get(cid), dict):
                r["canonicalItem"] = _deep_copy_json(final_stock[cid])
        upserts = []
        seen_up = set()
        for cid in upsert_ids:
            if cid in seen_up or not isinstance(final_stock.get(cid), dict):
                continue
            seen_up.add(cid)
            upserts.append(_deep_copy_json(final_stock[cid]))
        rev_after = rev_before + 1 if (state["changed"] or tomb_changed or restore_ids) else rev_before
        if state["changed"] or tomb_changed or restore_ids or new_ops:
            meta["revision"] = rev_after
            meta["ops"].update(new_ops)
            _sync_meta_write(account, "knowledge", meta, now)
        base_rev = env["base_revision"]
        full_sync = base_rev is None or base_rev != rev_before
        resp = {
            "ok": True,
            "protocol": SYNC_PROTOCOL,
            "revision": rev_after,
            "fullSyncRequired": bool(full_sync),
            "results": results,
            "upserts": upserts,
            "tombstones": trash.knowledge_tombstone_read(paths),
            "removedIds": removed_ids,
        }
        if full_sync:
            resp["items"] = _deep_copy_json(final_stock)
        return resp


def merge_knowledge_items(account: str, target_id: str, source_ids: list) -> dict:
    """知识总览手动合并两条（A-8/L5-43）：来源指针/归属/公式取并集，摘要保优；
    被并掉的来源 id 登记墓碑（防旧客户端把重复条目复活），回执带 mergedFromIds。"""
    if not isinstance(target_id, str) or not _SYNC_ID_RE.match(target_id):
        raise SyncRequestError("targetId 非法")
    if not isinstance(source_ids, list):
        raise SyncRequestError("sourceIds 必须是数组")
    src_ids = [s for s in source_ids if isinstance(s, str) and _SYNC_ID_RE.match(s) and s != target_id]
    paths = accounts.resolve_paths(account)
    now = int(time.time() * 1000)
    merged_removed = []
    with storage._JSON_LOCK:
        def updater(data):
            stock = dict(_normalize_knowledge(data))
            target = stock.get(target_id)
            if not isinstance(target, dict):
                raise SyncRequestError("要合并到的目标知识点不存在", status_code=404, code="target_not_found")
            for sid in src_ids:
                src = stock.get(sid)
                if not isinstance(src, dict):
                    continue
                _merge_knowledge_fields(target, src, now)
                stock.pop(sid, None)
                merged_removed.append(sid)
            if not merged_removed:
                return None
            tkey = _normalize_knowledge_key(target.get("title", ""))
            for other_id, other in list(stock.items()):
                if other_id == target_id or not isinstance(other, dict):
                    continue
                if tkey and _normalize_knowledge_key(other.get("title", "")) == tkey:
                    _merge_knowledge_fields(target, other, now)
                    stock.pop(other_id, None)
                    merged_removed.append(other_id)
            return stock

        final = _mutate_json(paths.knowledge_path, updater)
        if merged_removed:
            trash.knowledge_tombstone_register(paths, merged_removed)
            rev = bump_sync_revision(account, "knowledge")
        else:
            rev = sync_revision(account, "knowledge")
        item = final.get(target_id) if isinstance(final, dict) else None
        return {"ok": True, "canonicalId": target_id, "mergedFromIds": merged_removed,
                "revision": rev, "item": _deep_copy_json(item) if isinstance(item, dict) else None}


# ---- 公式 /sync ----

def _merge_formula_fields(existing: dict, it: dict, now: int) -> bool:
    """把 incoming 公式字段并入 existing（就地）：meaningSource=model 优先覆盖、
    缺失字段补齐、sessionIds 并集。返回是否发生变化。"""
    changed = False
    incoming_source = str(it.get("meaningSource") or "local")
    existing_source = str(existing.get("meaningSource") or "local")
    incoming_meaning = str(it.get("meaning") or "").strip()
    if incoming_meaning and (incoming_source == "model" or existing_source != "model") \
            and existing.get("meaning") != incoming_meaning[:200]:
        existing["meaning"] = incoming_meaning[:200]
        existing["meaningSource"] = incoming_source
        changed = True
    for key in ("concept", "topic", "related", "messageId", "moduleKey", "nodeId"):
        value = it.get(key)
        if value and not existing.get(key):
            existing[key] = value
            changed = True
    it_sid = str(it.get("sessionId") or "")
    if it_sid and it_sid != existing.get("sessionId") and it_sid not in (existing.get("sessionIds") or []):
        existing["sessionIds"] = _merge_session_ids(
            [("keep", existing), ("new", {"sessionId": it_sid})])
        changed = True
    if changed:
        existing["updatedAt"] = now
    return changed


def _formula_created_ts(item):
    if not isinstance(item, dict):
        return None
    try:
        ts = int(item.get("createdAt"))
    except (TypeError, ValueError):
        return None
    return ts if ts > 0 else None


def _formula_sync_apply_item(stock: dict, formula_index: dict, item, now: int, tombstones: dict) -> dict:
    """单条公式 op（就地改 stock）。返回不带 clientOpId 的结果。"""

    def rej(code, message, cid=None):
        return {"status": "rejected", "canonicalId": cid, "reasonCode": code, "message": message}

    if not isinstance(item, dict):
        return rej("invalid_shape", "公式条目必须是对象")
    try:
        raw_size = len(json.dumps(item, ensure_ascii=False, default=str).encode("utf-8"))
    except (TypeError, ValueError):
        raw_size = KNOWLEDGE_ITEM_MAX_BYTES + 1
    if raw_size > KNOWLEDGE_ITEM_MAX_BYTES:
        return rej("oversize", f"单条公式超过 {KNOWLEDGE_ITEM_MAX_BYTES // 1024}KB 上限")
    latex = _normalize_formula(str(item.get("latex") or ""))
    if not latex or not _looks_like_formula(latex):
        return rej("not_formula", "不像有效公式，未收入")
    if len(latex) > FORMULA_LATEX_MAX_CHARS:
        return rej("oversize", f"公式长度超过 {FORMULA_LATEX_MAX_CHARS} 字符上限")
    it = dict(item)
    it["latex"] = latex
    raw_id = it.get("id")
    fid = raw_id if isinstance(raw_id, str) and _SYNC_ID_RE.match(raw_id) else ("f_" + uuid.uuid4().hex[:12])
    it["id"] = fid
    created_at = _coerce_created_at(it.get("createdAt"), now)
    it["createdAt"] = created_at
    deleted_at = tombstones.get(fid)
    if deleted_at is not None and created_at <= deleted_at:
        return rej("tombstoned", "该公式已被删除，不静默复活；如确需重建请作为新公式提交", cid=fid)
    fkey = _formula_key(latex)
    existing_id = formula_index.get(fkey)
    if existing_id and isinstance(stock.get(existing_id), dict):
        keep = stock[existing_id]
        _merge_formula_fields(keep, it, now)
        if existing_id == fid:
            return {"status": "updated", "canonicalId": existing_id,
                    "canonicalItem": _deep_copy_json(keep)}
        return {"status": "merged", "canonicalId": existing_id, "mergedFromIds": [fid],
                "canonicalItem": _deep_copy_json(keep)}
    if fid in stock and isinstance(stock.get(fid), dict) \
            and _formula_key(stock[fid].get("latex") or "") != fkey:
        return rej("invalid_shape", "公式 id 与既有条目冲突且 LaTeX 不同，未收入", cid=None)
    it.update({
        "concept": str(it.get("concept") or "")[:80],
        "meaning": str(it.get("meaning") or "")[:200],
        "meaningSource": it.get("meaningSource") or "local",
        "topic": str(it.get("topic") or "")[:60],
        "related": [str(t) for t in (it.get("related") or [])][:8],
        "sessionId": it.get("sessionId", ""),
        "messageId": it.get("messageId", ""),
        "moduleKey": it.get("moduleKey", ""),
        "nodeId": it.get("nodeId", ""),
        "createdAt": created_at,
        "updatedAt": now,
    })
    stock[fid] = it
    formula_index[fkey] = fid
    return {"status": "accepted", "canonicalId": fid, "canonicalItem": _deep_copy_json(it)}


def apply_formula_sync(account: str, payload) -> dict:
    """POST /api/formulas/sync 领域属主实现（路由薄壳）。"""
    env = _parse_sync_envelope(payload, "formula")
    paths = accounts.resolve_paths(account)
    now = int(time.time() * 1000)
    with storage._JSON_LOCK:
        meta = _sync_meta_read(account, "formula")
        rev_before = int(meta.get("revision") or 0)
        meta_ops = meta["ops"]
        tombstones = trash.formula_tombstone_read(paths)
        tomb_before = dict(tombstones)
        restore_ids = env["restore_ids"]
        if restore_ids:
            trash.formula_tombstone_unregister(paths, restore_ids)
            tombstones = trash.formula_tombstone_read(paths)
        if env["deleted"]:
            tombstones = trash.formula_tombstone_register(paths, env["deleted"])
        tomb_changed = tombstones != tomb_before
        results = []
        removed_ids = []
        upsert_ids = []
        new_ops = {}
        state = {"changed": False}

        def updater(data):
            stock = dict(_normalize_formula_map(data))
            for key, deleted_at in list(tombstones.items()):
                ts = _formula_created_ts(stock.get(key))
                if ts is not None and ts <= deleted_at:
                    stock.pop(key, None)
                    removed_ids.append(key)
                    state["changed"] = True
            formula_index = {}
            for sid_key, sitem in stock.items():
                if isinstance(sitem, dict):
                    fk = _formula_key(sitem.get("latex") or "")
                    if fk and fk not in formula_index:
                        formula_index[fk] = sid_key
            for op in env["ops"]:
                if not isinstance(op, dict):
                    results.append({"clientOpId": "", "clientDraftId": "", "status": "rejected",
                                    "canonicalId": None, "reasonCode": "invalid_shape",
                                    "message": "op 必须是对象"})
                    continue
                raw_op_id = op.get("clientOpId")
                op_id = raw_op_id if isinstance(raw_op_id, str) and _SYNC_ID_RE.match(raw_op_id) else ""
                draft_id = op.get("clientDraftId") if isinstance(op.get("clientDraftId"), str) else ""
                cached = meta_ops.get(op_id) or new_ops.get(op_id) if op_id else None
                if cached is not None:
                    res = dict(cached.get("result") or {})
                    cid = res.get("canonicalId")
                    if res.get("status") in ("accepted", "updated", "merged") and isinstance(stock.get(cid), dict):
                        res["canonicalItem"] = _deep_copy_json(stock[cid])
                    res["clientOpId"] = op_id
                    res["clientDraftId"] = draft_id or res.get("clientDraftId") or ""
                    results.append(res)
                    if res.get("status") in ("accepted", "updated", "merged") and cid:
                        upsert_ids.append(cid)
                    continue
                res = _formula_sync_apply_item(stock, formula_index, op.get("item"), now, tombstones)
                if res.get("status") != "rejected":
                    state["changed"] = True
                    cid = res.get("canonicalId")
                    if cid:
                        upsert_ids.append(cid)
                full = {"clientOpId": op_id, "clientDraftId": draft_id, **res}
                results.append(full)
                if op_id:
                    new_ops[op_id] = {"at": now,
                                      "result": {k: v for k, v in full.items() if k != "canonicalItem"}}
            if not state["changed"]:
                return None
            before_ids = set(stock)
            cleaned = _dedupe_formula_map(stock)
            for gone in before_ids - set(cleaned):
                if gone not in removed_ids:
                    removed_ids.append(gone)
            return cleaned

        final_stock = _mutate_json(paths.formulas_path, updater)
        if not isinstance(final_stock, dict):
            final_stock = {}
        for r in results:
            cid = r.get("canonicalId")
            if r.get("status") in ("accepted", "updated", "merged") and isinstance(final_stock.get(cid), dict):
                r["canonicalItem"] = _deep_copy_json(final_stock[cid])
        upserts = []
        seen_up = set()
        for cid in upsert_ids:
            if cid in seen_up or not isinstance(final_stock.get(cid), dict):
                continue
            seen_up.add(cid)
            upserts.append(_deep_copy_json(final_stock[cid]))
        rev_after = rev_before + 1 if (state["changed"] or tomb_changed or restore_ids) else rev_before
        if state["changed"] or tomb_changed or restore_ids or new_ops:
            meta["revision"] = rev_after
            meta["ops"].update(new_ops)
            _sync_meta_write(account, "formula", meta, now)
        base_rev = env["base_revision"]
        full_sync = base_rev is None or base_rev != rev_before
        resp = {
            "ok": True,
            "protocol": SYNC_PROTOCOL,
            "revision": rev_after,
            "fullSyncRequired": bool(full_sync),
            "results": results,
            "upserts": upserts,
            "tombstones": trash.formula_tombstone_read(paths),
            "removedIds": removed_ids,
        }
        if full_sync:
            resp["formulas"] = _deep_copy_json(final_stock)
        return resp


def _normalize_formula_map(data) -> dict:
    if isinstance(data, dict):
        if "items" in data:
            items = data["items"]
            if isinstance(items, dict):
                return items
            if isinstance(items, list):
                return {it.get("id") or ("f_" + uuid.uuid4().hex[:12]): it
                        for it in items if isinstance(it, dict)}
            return {}
        return data
    if isinstance(data, list):
        return {it.get("id") or ("f_" + uuid.uuid4().hex[:12]): it
                for it in data if isinstance(it, dict)}
    return {}



__all__ = [
    "_normalize_knowledge", "_normalize_formula", "_formula_key",
    "_looks_like_formula", "_dedupe_formula_map", "_normalize_formula_map",
    "_strip_nonfinite_ts",
    "_parse_extract_json", "_parse_profile_facts", "_parse_profile_ops", "_clean_knowledge_title", "_normalize_knowledge_key",
    "_strip_knowledge_section", "_is_junk_knowledge_title", "_is_concept_like_title",
    "_looks_like_reasoning_leak", "_is_acceptable_knowledge_item",
    "_summary_source_rank", "_dedupe_knowledge", "_dedupe_knowledge_file", "_pick_knowledge_title",
    "_formula_tags_from_content", "_local_formula_meaning", "_local_knowledge_summary",
    "_local_extract_knowledge",
    "_ai_extract_knowledge", "_formula_module_key", "_add_formulas_from_items",
    "_extract_summary", "_describe_formulas", "_delete_items_by_session",
    # 步骤 09（A-8）：sourceRefs/个人资产/同步回执与手动合并
    "normalize_source_refs", "_item_source_refs", "_merge_source_refs",
    "_is_personal_knowledge", "_knowledge_item_ts", "_merge_knowledge_fields",
    "SYNC_PROTOCOL", "SyncRequestError", "apply_knowledge_sync", "apply_formula_sync",
    "merge_knowledge_items", "sync_revision", "bump_sync_revision",
    "KNOWLEDGE_ITEMS_MAX", "KNOWLEDGE_ITEM_MAX_BYTES",
    "FORMULAS_ITEMS_MAX", "FORMULA_LATEX_MAX_CHARS",
]
