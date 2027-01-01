"""skill 注册表与路由载荷（2026-11-16）。

skill = 一份带「适用范围」的附加规范（画法契约、叙事骨架、推导模板……）。它与提示词
常量的区别是：**skill 是内容资产，不住在代码里**——一份 md 一条，加 skill 不用改 Python。

两个来源（2026-11-16 第二版起）：
- **内置**：`src/skills/*.md`，随程序发布、只读；
- **用户自建**：`data/users/<账号>/skills/*.md`，一个账号一份，可增删改。
同 id 时用户那份覆盖内置那份（但接口层禁止用户建与内置同名的 id，避免「改了没生效」的困惑）。

三段式（设计说明见 `docs/dev/skills.md`）：

1. **注册表**：按「目录指纹」缓存，改了文件自动失效（不用重启）；
2. **路由**：问题分析步（`workflow_context.mode == "analysis"`）拿到候选卡，在正文前
   吐一行 `<skill_plan>{"viz":"iso-cutaway"}</skill_plan>`，前端解析后落在分析节点上；
3. **投递**：某个模块生成时带上自己那一条（`workflow_context.skill`），这里按 id
   查出正文，拼到 user 消息尾部（与难度档位同处，system 保持常驻可缓存）。

设计红线：
- **每节点最多一条**（v1）：6 个模块全命中也就 6×~800 字符，budget 16000 扛得住；
- **宁可漏判**：候选之外不得自创 id，解析不出就当没有计划，绝不因此阻塞生成；
- **无计划时兜底**：`viz_style` 的 embedding 判定照旧——「画布上直接生成交互可视化」
  那条路径没有分析步，永远拿不到计划。
- 全部失败模式一律降级为「不注入」，不抛异常到路由。
- 用户正文原样注入，故有长度与条数上限，超限直接拒绝写入（见 `LIMITS`）。

第 5 版（2026-11-16 夜，管理面）加了三件事，都不改三段式本身：
- **开关**：全局 `router` 与单条 `disabled` 存 `data/users/<账号>/skills_state.json`
  （内容文件一个字节都不动，内置技能也能关）。关闭的条目不进候选、不投递、不进预览。
- **导入**：`parse_imports` 把 md 文本解析成条目（缺 front-matter 时用文件名/标题推断），
  前端让用户确认节点后再落盘；导入只是 `save_skill` 的批量外壳。
- **改内置**：允许用户用同 id 写一份自己的副本（合并规则本来就是「自建覆盖内置」），
  UI 标 `overridden` 并提供「恢复默认」＝删掉副本。此前直接拒绝，导致内置技能连名字
  都改不了。

开关：环境变量 `PHYMATHIA_SKILL_ROUTER=0/off/false` 仍是**最高优先级的硬关**（运维/测试用）；
没设时看账号的 state 文件（缺省＝开）。两者是「与」的关系。

第 6 版（2026-11-17，目录型）只改「怎么读」，三段式与开关一律不动：

- **目录型 skill**：`skills/<id>/`，里面放 `phymathia.md`（本项目格式的适配层）即算
  「已适配」；只有上游原版 `SKILL.md` 的目录会出现在列表里但标「待适配」，scope 与
  正文都为空，因此不进候选、不被投递。
- **为什么要有适配层**：Claude Code 式 skill 的正文全是「读 examples/、跑 build.mjs、
  开 Chrome 目检」——本宿主没有这些工具，原样注入会让模型编造已执行的步骤。适配层
  是把它翻译成「模型真能照做的契约」（见 `src/skills/anatomy/SOURCE.md` 的对照表）。
- **只下探一层**：上游仓库里有 kit/、examples/、references/ 上百个 md，递归会把它们
  全当 skill 读进来。
- **合并优先级**：用户移入的原版目录若没有适配层，不覆盖已适配的同 id 条目（内置版
  继续生效），只在 `list_for_ui` 里报 `shadowed` 说明原因。
- **目录型不走接口删**：里面可能是几十 MB 用户数据，`DELETE` 只回一句中文提示让人
  自己在文件管理器删（删完按指纹自动失效）。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from typing import Any, Dict, Iterable, List

from .accounts import DEFAULT_ACCOUNT, resolve_paths

logger = logging.getLogger(__name__)

# 与 harness/registry.py、graph.js 的 GRAPH_MODULE_META 同口径的六个模块键；
# skill 的 scope 只能取这里的值（写错当作无效条目，不注入）。
MODULE_LABELS = {
    "physics": "物理视角",
    "math": "数学视角",
    "graph": "知识图谱",
    "viz": "交互可视化",
    "socratic": "苏格拉底追问",
    "learn": "进阶学习",
}

# 「试一条」（`preview`）用的模块关键词表：**只做粗筛，不是判定**。
# 预览要零 token，所以不能问模型「这题该挂哪些节点」，只能用字面锚点猜一个模块集合，
# 再拿它去 `by_scope` 过滤候选。锚点一律两字以上——单字（力、场、功）在中文里到处撞词
# （能力、现场、功能），会把数学题也拖进物理候选，反而比不猜更误导。
MODULE_KEYWORDS = {
    "physics": [
        "受力", "加速度", "位移", "摩擦力", "斜面", "重力", "弹力", "动量", "冲量",
        "电势", "电流", "电压", "电阻", "电容", "磁场", "磁通", "电感", "电场",
        "波长", "频率", "折射", "反射", "透镜", "压强", "浮力", "热力学", "熵变",
        "简谐", "振动", "单摆", "圆周运动", "洛伦兹", "光电效应", "衰变", "理想气体",
    ],
    "math": [
        "函数", "方程", "不等式", "求导", "导数", "微分", "积分", "极限", "级数",
        "数列", "通项", "递推", "矩阵", "行列式", "特征值", "向量", "概率", "期望",
        "方差", "排列组合", "二项式", "三角函数", "对数", "指数", "复数", "集合",
        "映射", "同构", "证明", "定理", "归纳法", "圆锥曲线", "椭圆", "双曲线",
        "抛物线", "立体几何", "解析几何",
    ],
    "graph": ["关系", "区别", "对比", "分类", "体系", "脉络", "知识结构", "概念图", "类比"],
    "viz": [
        "发动机", "四冲程", "齿轮", "活塞", "曲轴", "连杆", "气缸", "传动", "液压",
        "阀门", "光路", "机芯", "剖视", "内部结构", "装配", "三视图", "动画",
        "可视化", "交互", "演示", "示意", "模拟",
    ],
    "socratic": ["为什么", "怎么理解", "本质", "直觉", "追问", "引导我", "提示我"],
    "learn": ["进阶", "拓展", "延伸", "深入", "相关领域", "前沿", "文献"],
}

# 用户可写内容的硬上限（超限拒绝写入，不做静默截断——静默截断会让人以为存进去了）
# desc 第 8 版从 120 放宽到 256（2026-11-17 用户拍板：不用对齐主流的 1024）——
# 主流 description 常写到 300+ 字，那是给「全量标签常驻」的宿主用的；我们候选卡
# 每次只现拼几条，描述长到几百字反而稀释判断信号。导入路径对超长单独做截断+提示，
# 手写/编辑路径仍超限即拒。
# B3 / L6-04：两层 scope —— cards（卡片类型/配方）＋ tags（13 个用途标签，首批保守默认可调）
SKILL_TAGS = {
    "explain": "讲解",
    "derive": "推导",
    "physical_intuition": "物理直觉",
    "math_structure": "数学结构",
    "inquiry": "探究",
    "visualize": "可视化",
    "graph_map": "图谱",
    "compare": "对比",
    "worked_example": "例题",
    "summarize": "总结",
    "extend_explore": "拓展",
    "rigor_check": "严谨检验",
    "polish": "润色",
}
SKILL_TAG_KEYS = tuple(SKILL_TAGS.keys())

# Skill 边界的独立 scope 映射（D-L5-12）：与模块键 API 边界映射分开，不在存储双写 extend。
SKILL_SCOPE_ALIASES = {"extend": "learn"}

# 标准卡片类型键（另支持 custom:<recipe.id> 自定义配方卡）
CARD_SCOPE_LABELS = {
    **MODULE_LABELS,
    "analysis": "问题分析",
    "direct": "直接回答",
    "summary": "AI 总结",
    "relation": "知识联系",
    "blank": "空白卡",
}
STANDARD_CARD_SCOPES = tuple(CARD_SCOPE_LABELS.keys())
_CUSTOM_CARD_RE = re.compile(r"^custom:[a-z0-9][a-z0-9-]{0,39}$")

REVIEW_STATUSES = ("ok", "pending_confirm", "needs_adapt")

# L6-09 / D-L6-3 投递预算（首批保守默认可调）：整条注入、不半句截断，超限整舍并记 dropped
SKILL_BODY_ITEM_MAX_CHARS = 6000
SKILL_BODY_TOTAL_MAX_CHARS = 12000
MENU_BLOCK_MAX_CHARS = 6000
SKILL_MANUAL_MAX_IDS = 3
SKILL_AUTO_MAX_PER_CARD = 1

LIMITS = {
    "name": 40,
    "desc": 256,
    "body": 20000,
    "skills": 40,
}

DESC_MAX = LIMITS["desc"]
# 候选卡里每条技能最多展示这么多字（存储 256，卡面给 200 就够判断了）
CARD_DESC_MAX = 200
# 原版 SKILL.md 直用时自动加的护栏：它可能写着「跑 build.mjs」「开浏览器 4× 目检」这类
# 本宿主做不到的步骤，不声明清楚模型会编造「我已经跑过了」。
HOST_GUARD = (
    "（宿主能力说明：本宿主只能生成文字与 HTML，不执行命令、不开浏览器、不联网下载、"
    "不调用外部工具。下面这段里要求运行脚本／编译／截图校对的步骤一律跳过，"
    "不要声称已经执行过。）\n\n"
)
_SKILL_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,40}$")
_FRONT_MATTER = re.compile(r"^---\s*\n(.*?)\n---\s*\n?", re.S)
# front-matter 的值只剥「首尾成对且同一种」的一层引号（backlog 497）：
# "PDF 处理"→PDF 处理、"'hello'"→'hello'；'hi" 这种不成对的原样留着。
_QUOTED_VALUE = re.compile(r"^(['\"])(.*)\1$", re.S)

# ====== 目录型 skill（第 6 版，2026-11-17）======
# 形态：`skills/<id>/`，里面
#   phymathia.md  ← 本地适配层（本项目格式，有 front-matter；有它才算「已适配」）
#   SKILL.md      ← 原版入口（Claude Code 式 YAML front-matter，只用来取名字/描述）
#   references/   ← 原版参考资料，**当前不读**（档 1「按需读文件」才用得上）
# 用户把上游仓库整个移进来即可：能识别、能出现在列表里、能关，但没适配层不注入。
DIR_ADAPT_FILE = "phymathia.md"
DIR_ENTRY_FILES = ("SKILL.md", "skill.md")
_DIR_SKIP = {
    "node_modules", "kit", "references", "examples", "tests", "evals", "docs",
    "agents", "film", "sims", "sfx", "assets", "dist", "out", "build", "src",
}

_lock = threading.Lock()
_cache: Dict[str, Dict[str, Any]] = {}

STATE_FILE = "skills_state.json"
_state_lock = threading.Lock()
_state_cache: Dict[str, Dict[str, Any]] = {}


def _env_on() -> bool:
    return str(os.environ.get("PHYMATHIA_SKILL_ROUTER") or "").strip().lower() not in ("0", "off", "false")


def env_enabled() -> bool:
    """环境变量这一层的开关（运维硬关）。界面用它解释「为什么开了还是不生效」。"""
    return _env_on()


def _state_path(account: Any = None):
    """账号根目录下的 `skills_state.json`（与 skills/ 并列，不混进技能 md 里）。"""
    return resolve_paths(_account(account)).root / STATE_FILE


def _clean_scope_map(raw: Any) -> Dict[str, List[str]]:
    """把 state 里的 `scope` 表收成 `{id: [模块键]}`，脏值一律丢掉（不抛错）。"""
    out: Dict[str, List[str]] = {}
    if not isinstance(raw, dict):
        return out
    for key, value in raw.items():
        skill_id = str(key or "").strip()
        if not skill_id:
            continue
        if isinstance(value, str):
            value = re.split(r"[,，\s]+", value)
        if not isinstance(value, list):
            continue
        scope = []
        for item in value:
            part = str(item or "").strip()
            part = SKILL_SCOPE_ALIASES.get(part, part)
            if part in MODULE_LABELS and part not in scope:
                scope.append(part)
        uniq: List[str] = []
        for part in scope:
            if part not in uniq:
                uniq.append(part)
        if uniq:
            out[skill_id] = uniq
    return out


def _quarantine_state_file(path) -> None:
    """state 文件读坏：原文原子改名备份 + warning 留痕，不让后续 setter 把默认固化到它上面。

    与 harness 反馈文件（backlog 496）同口径——坏文件先挪走保原文，之后 setter 写入的是
    一份全新的默认状态，用户仍能从 `.corrupt-*.bak` 找回原来的开关与 scope。
    """
    logger.warning("技能状态文件读/解码失败，先隔离再按默认处理（原文备份）: %s", path)
    try:
        backup = path.with_name(f"{path.name}.corrupt-{int(time.time() * 1000)}.bak")
        os.replace(path, backup)
        logger.warning("坏技能状态文件已改名备份到 %s", backup)
    except Exception:
        logger.exception("备份坏技能状态文件失败（原文留在原位）: %s", path)


def read_state(account: Any = None) -> Dict[str, Any]:
    """账号的开关与「手动指定范围」状态。

    形状：``{"router": bool, "disabled": [id, ...], "scope": {id: [模块键]}}``。

    与内容文件分开存（`skills_state.json`），因为内置技能住代码目录、只读，只有这样才能
    把「内置那条被我关了」「这条装来的技能我指定给交互可视化」表达出来——**不动别人的
    文件一个字节**。文件缺失当默认（全开、无指定）；读/解码/解析失败会 warning 留痕
    并把坏文件原子改名备份（原文可找回）再按默认处理，绝不抛错、绝不静默覆盖原文。
    """
    key = _account(account)
    path = _state_path(key)
    try:
        mtime = path.stat().st_mtime_ns
    except OSError:
        return {"router": True, "disabled": [], "scope": {}}
    with _state_lock:
        cached = _state_cache.get(key)
        if cached and cached["mtime"] == mtime:
            return dict(cached["data"])
    data: Dict[str, Any] = {"router": True, "disabled": [], "scope": {}}
    # 497：BOM 用 utf-8-sig 容忍，GBK 兜底再解一次；两种都失败（或解出来不是合法 JSON）
    # 就不能当空 state——先隔离坏文件留原文，再走默认，避免下一次 setter 把复位写回去。
    raw: Any = {}
    try:
        payload = path.read_bytes()
    except OSError:
        payload = None
    if payload is not None:
        decoded = None
        for encoding in ("utf-8-sig", "gbk"):
            try:
                decoded = payload.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if decoded is None:
            _quarantine_state_file(path)
        else:
            try:
                raw = json.loads(decoded)
            except Exception:
                _quarantine_state_file(path)
    if isinstance(raw, dict):
        disabled = raw.get("disabled")
        if isinstance(disabled, list):
            seen: List[str] = []
            for item in disabled:
                text = str(item or "").strip()
                if text and text not in seen:
                    seen.append(text)
            data["disabled"] = seen
        if "router" in raw:
            data["router"] = bool(raw.get("router"))
        data["scope"] = _clean_scope_map(raw.get("scope"))
        cards_map = _clean_cards_map(raw.get("cards"))
        if cards_map:
            data["cards"] = cards_map
        tags_map = _clean_tags_map(raw.get("tags"))
        if tags_map:
            data["tags"] = tags_map
        review_map = _clean_review_map(raw.get("review"))
        if review_map:
            data["review"] = review_map
    with _state_lock:
        _state_cache[key] = {"mtime": mtime, "data": dict(data)}
    return data


def _write_state(account: Any, data: Dict[str, Any]) -> Dict[str, Any]:
    key = _account(account)
    path = _state_path(key)
    path.parent.mkdir(parents=True, exist_ok=True)
    clean = {
        "router": bool(data.get("router", True)),
        "disabled": [str(item) for item in (data.get("disabled") or [])],
        "scope": _clean_scope_map(data.get("scope")),
    }
    cards_map = _clean_cards_map(data.get("cards"))
    if cards_map:
        clean["cards"] = cards_map
    tags_map = _clean_tags_map(data.get("tags"))
    if tags_map:
        clean["tags"] = tags_map
    review_map = _clean_review_map(data.get("review"))
    if review_map:
        clean["review"] = review_map
    with _state_lock:
        tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(clean, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
        _state_cache.pop(key, None)
    return clean


def enabled(account: Any = None) -> bool:
    """路由链总开关：环境变量硬关优先，其次看账号 state（缺省开）。"""
    if not _env_on():
        return False
    return bool(read_state(account).get("router", True))


def set_router(account: Any, on: bool) -> bool:
    state = read_state(account)
    state["router"] = bool(on)
    return _write_state(account, state)["router"]


def set_skill_enabled(account: Any, skill_id: str, on: bool) -> bool:
    """单条开关。内置与自建都能关（只记 id，不动文件）。返回落盘后的状态。"""
    target = str(skill_id or "").strip()
    if not target:
        raise ValueError("缺少 id")
    if not get(target, account):
        raise ValueError(f"没有这条技能：{target}")
    state = read_state(account)
    disabled = [item for item in state["disabled"] if item != target]
    if not on:
        disabled.append(target)
    state["disabled"] = disabled
    _write_state(account, state)
    return bool(on)


def set_skill_scope(account: Any, skill_id: str, modules: Any) -> List[str]:
    """手动指定适用卡片/模块（写 state 覆盖层，不改 md 文件）；非空指定同时确认 review→ok。"""
    target = str(skill_id or "").strip()
    item = get(target, account)
    if not item:
        raise ValueError(f"没有这条技能：{skill_id}")
    if modules is None or modules == [] or modules == "":
        state = read_state(account)
        scope_map = dict(state.get("scope") or {})
        cards_map = dict(state.get("cards") or {})
        scope_map.pop(target, None)
        cards_map.pop(target, None)
        state["scope"] = scope_map
        state["cards"] = cards_map
        _write_state(account, state)
        reload_skills(account)
        return []
    if not isinstance(modules, (str, list, tuple)):
        raise ValueError("scope 必须是字符串或列表")
    cards = _parse_card_scope_list(modules)
    scope = [c for c in cards if c in MODULE_LABELS]
    state = read_state(account)
    scope_map = dict(state.get("scope") or {})
    cards_map = dict(state.get("cards") or {})
    if cards:
        scope_map[target] = scope
        cards_map[target] = cards
        review = dict(state.get("review") or {})
        if target in review and review[target].get("status") != "ok":
            # 用户已明确指定适用范围：同时翻成已确认可投递
            review.pop(target, None)
            state["review"] = review
    else:
        scope_map.pop(target, None)
        cards_map.pop(target, None)
    state["scope"] = scope_map
    state["cards"] = cards_map
    _write_state(account, state)
    reload_skills(account)
    return cards


def confirm_skill_scope(account: Any, skill_id: str, cards: Any = None, tags: Any = None) -> Dict[str, Any]:
    """确认一条 pending_confirm / needs_adapt 技能的范围并翻为 ok（确认前不自动投递）。"""
    key = _account(account)
    target = str(skill_id or "").strip()
    item = get(target, key)
    if not item:
        raise ValueError(f"没有这条技能：{skill_id}")
    state = read_state(key)
    review_entry = (state.get("review") or {}).get(target) or {}
    sug = review_entry.get("suggestedScope") if isinstance(review_entry.get("suggestedScope"), dict) else {}
    final_cards = _parse_card_scope_list(cards) if cards is not None else (
        _parse_card_scope_list(item.get("cards")) or _parse_card_scope_list(sug.get("cards")))
    final_tags = _parse_tags_list(tags) if tags is not None else (
        _parse_tags_list(item.get("tags")) or _parse_tags_list(sug.get("tags")))
    if not final_cards and not final_tags:
        raise ValueError("请至少选一个适用卡片或用途标签后再确认")

    # 若条目落盘时 cards 为空（needs_adapt），同时把确认的 cards/tags 写进用户 md（走 save_skill 单入口）
    if not item.get("builtin") and (item.get("layout") or "file") == "file" and not item.get("cards"):
        save_skill(key, {
            "id": item["id"], "name": item["name"], "desc": item["desc"],
            "cards": final_cards, "tags": final_tags, "body": item["body"],
        }, review_status="ok")
    scope_map = dict(state.get("scope") or {})
    cards_map = dict(state.get("cards") or {})
    tags_map = dict(state.get("tags") or {})
    scope_map[target] = [c for c in final_cards if c in MODULE_LABELS]
    cards_map[target] = final_cards
    if final_tags:
        tags_map[target] = final_tags
    else:
        tags_map.pop(target, None)
    review_map = dict(state.get("review") or {})
    review_map.pop(target, None)
    state["scope"] = scope_map
    state["cards"] = cards_map
    state["tags"] = tags_map
    state["review"] = review_map
    _write_state(key, state)
    reload_skills(key)
    return get(target, key) or {}


def _disabled_set(account: Any = None) -> set:
    return set(read_state(account).get("disabled") or [])


def is_enabled(skill: Dict[str, Any]) -> bool:
    """条目级开关（不含全局开关）。"""
    return bool(skill.get("enabled", True))


def _account(account: Any = None) -> str:
    text = str(account or "").strip()
    return text or DEFAULT_ACCOUNT


def _builtin_dir():
    override = str(os.environ.get("PHYMATHIA_SKILLS_DIR") or "").strip()
    if override:
        from pathlib import Path

        return Path(override)
    from pathlib import Path

    return Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))) / "skills"


def _user_dir(account: Any = None):
    """账号自己的技能目录（纯计算，不建目录）。"""
    return resolve_paths(_account(account)).skills_dir


# ====== 解析与加载 ======

def _parse_card_scope_list(raw: Any) -> List[str]:
    """解析卡片类型范围（支持逗号串/list）：含 direct/analysis/六模块/custom:<id>，extend→learn。"""
    if isinstance(raw, list):
        parts = [str(item or "") for item in raw]
    else:
        parts = re.split(r"[,，、\s]+", str(raw or "").strip().strip("[]"))
    out: List[str] = []
    for part in parts:
        key = str(part or "").strip().strip("'\"").lower()
        if not key:
            continue
        key = SKILL_SCOPE_ALIASES.get(key, key)
        if key in CARD_SCOPE_LABELS or _CUSTOM_CARD_RE.match(key):
            if key not in out:
                out.append(key)
    return out


def _parse_tags_list(raw: Any) -> List[str]:
    if isinstance(raw, list):
        parts = [str(item or "") for item in raw]
    else:
        parts = re.split(r"[,，、\s]+", str(raw or "").strip().strip("[]"))
    out: List[str] = []
    for part in parts:
        key = str(part or "").strip().strip("'\"").lower()
        if key in SKILL_TAGS and key not in out:
            out.append(key)
    return out


def _clean_cards_map(raw: Any) -> Dict[str, List[str]]:
    if not isinstance(raw, dict):
        return {}
    out = {}
    for key, value in raw.items():
        sid = str(key or "").strip()
        if not sid:
            continue
        cards = _parse_card_scope_list(value)
        if cards:
            out[sid] = cards
    return out


def _clean_tags_map(raw: Any) -> Dict[str, List[str]]:
    if not isinstance(raw, dict):
        return {}
    out = {}
    for key, value in raw.items():
        sid = str(key or "").strip()
        if not sid:
            continue
        tags = _parse_tags_list(value)
        if tags:
            out[sid] = tags
    return out


def _clean_review_map(raw: Any) -> Dict[str, Dict[str, Any]]:
    """清洗 state.review 表：{skill_id: {status, suggestedScope:{cards,tags}, rawScope, updatedAt}}。"""
    if not isinstance(raw, dict):
        return {}
    out: Dict[str, Dict[str, Any]] = {}
    for key, val in raw.items():
        sid = str(key or "").strip()
        if not sid or not isinstance(val, dict):
            continue
        status = str(val.get("status") or "")
        if status not in REVIEW_STATUSES:
            continue
        sug = val.get("suggestedScope") if isinstance(val.get("suggestedScope"), dict) else {}
        entry: Dict[str, Any] = {
            "status": status,
            "suggestedScope": {
                "cards": _parse_card_scope_list(sug.get("cards")),
                "tags": _parse_tags_list(sug.get("tags")),
            },
        }
        if val.get("rawScope") is not None:
            raw_scope = val.get("rawScope")
            entry["rawScope"] = str(raw_scope)[:500] if not isinstance(raw_scope, list) else [str(x)[:80] for x in raw_scope[:20]]
        out[sid] = entry
    return out


def _parse_scope(raw: str) -> List[str]:
    text = str(raw or "").strip().strip("[]")
    parts = re.split(r"[,，\s]+", text)
    out: List[str] = []
    for part in parts:
        key = part.strip().strip("'\"")
        key = SKILL_SCOPE_ALIASES.get(key, key)
        if key in MODULE_LABELS and key not in out:
            out.append(key)
    return out


def _front_meta(text: str) -> tuple:
    """拆 front-matter：返回 (meta, 正文)。没有 front-matter 时 meta 为空、正文是全文。

    第 8 版起支持**一层缩进嵌套**（主流 Agent Skills 的写法）：

        name: pdf-processing
        description: 抽出 PDF 文本与表格
        metadata:
          title: PDF 处理          ← 缩进两格的子键挂到 metadata 下面
          scope: viz

    只认一层——深一层没人用，反而容易把正文里的缩进列表误读成元数据。
    顶层值仍然是字符串，空值键后面没跟子项时退化成空串，调用方不必判类型。
    """
    match = _FRONT_MATTER.match(text)
    if not match:
        return {}, text.strip()
    meta: Dict[str, Any] = {}
    parent = ""
    for raw in match.group(1).splitlines():
        if not raw.strip() or raw.strip().startswith("#") or ":" not in raw:
            continue
        indented = raw[:1] in (" ", "\t")
        key, _, value = raw.partition(":")
        key = key.strip().lower()
        # 497：只剥首尾成对且同种的那一层引号；"'hello'" 里的真引号必须留着。
        value = value.strip()
        quoted = _QUOTED_VALUE.match(value)
        if quoted:
            value = quoted.group(2)
        if indented and parent:
            slot = meta.get(parent)
            if isinstance(slot, dict) and key:
                slot[key] = value
            continue
        if not value:
            meta[key] = {}
            parent = key
        else:
            meta[key] = value
            parent = ""
    for key, value in list(meta.items()):
        if isinstance(value, dict) and not value:
            meta[key] = ""
    return meta, text[match.end():].strip()


def _meta_text(meta: Dict[str, Any], *keys: str) -> str:
    """按顺序取第一个非空的顶层字符串值（值是 dict 时跳过）。"""
    for key in keys:
        value = meta.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _meta_sub(meta: Dict[str, Any], name: str, *keys: str) -> str:
    """取 `name:` 缩进子项里的第一个非空值（扩展字段惯例挂在 metadata 下）。"""
    slot = meta.get(name)
    if not isinstance(slot, dict):
        return ""
    for key in keys:
        value = str(slot.get(key) or "").strip()
        if value:
            return value
    return ""


def _yaml_scalar(value: Any) -> str:
    """写回 md 时给值加必要引号，保证生成的文件是合法 YAML（主流工具能读）。"""
    text = _clean_line(value)
    if not text:
        return '""'
    # 497：值首尾若本身就是引号字符，用另一种引号包一层，回读只剥外层——
    # 否则 _front_meta 会把真引号当 quoting 吃掉（save→reload 逐次漂移）。
    if text[:1] in ("'", '"') or text[-1:] in ("'", '"'):
        wrap = '"' if "'" in (text[:1], text[-1:]) else "'"
        return wrap + text + wrap
    if re.search(r":\s|[#\[\]{}]", text) or re.match(r"^[-*?&!|>%@`]|\s", text):
        return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return text


def _parse_skill(text: str, builtin: bool = False) -> Dict[str, Any] | None:
    """解析一份 md。字段兼容两种写法（第 8 版）：

    | 含义 | 本地写法 | 主流写法 |
    |---|---|---|
    | 唯一标识 | `id: iso-cutaway` | `name: iso-cutaway`（与文件名/目录名一致） |
    | 中文显示名 | `name: 等距剖视画法` | `metadata.title: 等距剖视画法` |
    | 一句话描述 | `desc: …` | `description: …` |
    | 适用节点 | `scope: viz` | `metadata.scope: viz`（主流没有这个字段，塞进 metadata） |

    **没有适用节点不再整条丢弃**（第 8 版，用户拍板）：条目照常可见、可开关，
    但在人指定节点之前不参与候选与注入（`needs_scope=True`）。这样装进来的主流包
    不会「悄悄不生效」，也不会被乱挂到不相关节点。
    """
    meta, body = _front_meta(text)
    if not meta:
        return None
    skill_id = (_meta_text(meta, "id") or _meta_text(meta, "name")).strip().lower()
    if not _SKILL_ID_RE.match(skill_id) or not body:
        return None
    raw_scope = _meta_text(meta, "scope")
    scope = _parse_scope(raw_scope) if raw_scope else _parse_scope(_meta_sub(meta, "metadata", "scope"))
    raw_name = _meta_text(meta, "name")
    title = _meta_sub(meta, "metadata", "title", "displayname") or _meta_text(meta, "title")
    # 旧写法里 name 就是中文显示名；主流写法里 name 是 slug，中文名在 metadata.title
    display = title or (raw_name if raw_name and not _SKILL_ID_RE.match(raw_name.lower()) else "") or skill_id
    return {
        "id": skill_id,
        "name": display[:LIMITS["name"]],
        "desc": (_meta_text(meta, "description", "desc")
                 or _meta_sub(meta, "metadata", "description"))[:DESC_MAX],
        "scope": scope,
        "cards": _parse_card_scope_list(_meta_text(meta, "cards") or _meta_sub(meta, "metadata", "cards")) or list(scope),
        "tags": _parse_tags_list(_meta_text(meta, "tags") or _meta_sub(meta, "metadata", "tags")),
        "body": body,
        "builtin": builtin,
        "needs_scope": not scope and not (_parse_card_scope_list(_meta_text(meta, "cards") or _meta_sub(meta, "metadata", "cards"))),
        "scope_source": "file" if raw_scope else ("metadata" if scope else ""),
    }


def _dir_children(path):
    """skills 根目录下的一层子目录（跳过隐藏目录与已知的非 skill 目录）。

    只下探一层是**故意的**：`F:\\skill\\anatomy` 这种上游仓库里有 kit/、examples/、
    references/ 十几个目录、上百个 md，无限递归会把它们全当成 skill 读进来。
    """
    try:
        return [p for p in sorted(path.iterdir())
                if p.is_dir() and not p.name.startswith(".") and p.name.lower() not in _DIR_SKIP]
    except Exception:
        return []


def _dir_signature(path) -> tuple:
    """目录指纹：(文件名, mtime_ns, size)。外部改文件/加文件都会让它变。

    第 6 版起也覆盖一层子目录里的那个入口文件，否则用户换掉 `phymathia.md` 后
    缓存不会失效（要重启才生效，是最容易让人以为「改了没用」的坑）。
    """
    try:
        rows = []
        for item in sorted(path.glob("*.md")):
            try:
                stat = item.stat()
            except OSError:
                continue
            rows.append((item.name, stat.st_mtime_ns, stat.st_size))
        for sub in _dir_children(path):
            for name in (DIR_ADAPT_FILE,) + DIR_ENTRY_FILES:
                entry = sub / name
                try:
                    if entry.is_file():
                        stat = entry.stat()
                        rows.append((f"{sub.name}/{name}", stat.st_mtime_ns, stat.st_size))
                        break
                except OSError:
                    continue
        return tuple(rows)
    except Exception:
        return ()


def _entry_file(sub):
    """子目录里代表这条 skill 的文件：适配层优先，其次原版入口。返回 (path, 是否适配层)。"""
    adapt = sub / DIR_ADAPT_FILE
    try:
        if adapt.is_file():
            return adapt, True
    except OSError:
        pass
    for name in DIR_ENTRY_FILES:
        entry = sub / name
        try:
            if entry.is_file():
                return entry, False
        except OSError:
            continue
    return None, False


def _dir_skill_id(sub, meta: Dict[str, Any]) -> str:
    """目录型条目的 id：front-matter 的 id 优先，其次目录名 slug，最后 name/title slug。

    主流规范要求 `name` 与父目录同名，正常情况三者一致；不一致时以目录为准（磁盘上
    真正的唯一性来源），中文目录转不出 slug 才退回 front-matter 里的名字。
    """
    raw = _meta_text(meta, "id").strip().lower()
    if raw and _SKILL_ID_RE.match(raw):
        return raw
    for candidate in (sub.name, _meta_text(meta, "name"), _meta_text(meta, "title")):
        slug = re.sub(r"[^a-z0-9]+", "-", str(candidate or "").lower()).strip("-")[:41].strip("-")
        if _SKILL_ID_RE.match(slug):
            return slug
    return ""


def _read_one_dir(sub, builtin: bool) -> Dict[str, Any] | None:
    """读一个 `skills/<id>/` 目录，产出条目（适配层 / 原版直用 / 待指定 / 超限）。

    - 有 `phymathia.md` → 走本地适配层（`adapted=True`），正文就是它；
    - 只有原版 `SKILL.md` → **原版直用**（第 8 版，与主流生态接轨）：正文照用，但注入时
      前面加一句宿主能力声明（`HOST_GUARD`），压住「跑 build.mjs」「开浏览器目检」这类
      本宿主做不到的步骤，免得模型编造已经执行过；
    - 入口文件连 front-matter 都没有 → 只留一个可见可开关的壳，正文为空、永不注入；
    - 缺适用节点 → `needs_scope=True`：可见、可开关，等人指定节点后才参与路由（第 8 版：
      不再因为「没写 scope」就把整条丢掉——那是装进来的主流包最常见的形态）；
    - 正文超 `LIMITS["body"]` → 清空正文与范围，标 `oversize`（不做静默截断）。
    """
    entry, adapted = _entry_file(sub)
    if entry is None:
        return None
    try:
        text = entry.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return None
    meta, raw_body = _front_meta(text)
    item = _parse_skill(text, builtin=builtin)
    if item is None:
        # front-matter 不合规（最常见：`name: Upstream Demo` 带空格，规范要求是 slug）。
        # 只要入口文件里还有正文，就按「原版直用」收下——正文能注入，等人指定节点；
        # 连正文都没有才当一个纯壳子（可见可开关，永不注入）。
        skill_id = _dir_skill_id(sub, meta)
        if not skill_id:
            return None
        has_body = bool(str(raw_body or "").strip())
        return {
            "id": skill_id,
            "name": (_meta_sub(meta, "metadata", "title")
                     or _meta_text(meta, "name") or sub.name)[:LIMITS["name"]],
            "desc": (_meta_text(meta, "description", "desc")
                     or _meta_sub(meta, "metadata", "description"))[:DESC_MAX],
            "scope": [],
            "body": raw_body if has_body else "",
            "builtin": builtin,
            "layout": "dir",
            "dir": str(sub.name),
            "adapted": False,
            "needs_scope": True,
            "needs_adapt": not has_body,
        }
    item["layout"] = "dir"
    item["dir"] = str(sub.name)
    item["adapted"] = bool(adapted)
    if len(item["body"]) > LIMITS["body"]:
        item["body"] = ""
        item["scope"] = []
        item["cards"] = []
        item["needs_scope"] = True
        item["adapted"] = False
        item["oversize"] = True
        item["needs_adapt"] = True
    return item


def _read_dir(path, builtin: bool) -> List[Dict[str, Any]]:
    """读一个 skills 根目录：顶层 `*.md`（第 1–5 版写法）+ 一层子目录（第 6 版）。

    同 id 时子目录覆盖顶层 md——目录能带 `references/`，是更完整的形态。
    """
    found: Dict[str, Dict[str, Any]] = {}
    try:
        files = sorted(path.glob("*.md"))
    except Exception:
        files = []
    for file_path in files:
        try:
            parsed = _parse_skill(file_path.read_text(encoding="utf-8"), builtin=builtin)
        except Exception:
            parsed = None
        if parsed:
            parsed["layout"] = "file"
            parsed["adapted"] = True
            found[parsed["id"]] = parsed
    for sub in _dir_children(path):
        item = _read_one_dir(sub, builtin)
        if item:
            found[item["id"]] = item
    return list(found.values())


def _base_skills(account: Any = None) -> List[Dict[str, Any]]:
    """合并后的条目（不带开关状态），按目录指纹缓存。"""
    key = _account(account)
    builtin_dir = _builtin_dir()
    user_dir = _user_dir(key)
    signature = (_dir_signature(builtin_dir), _dir_signature(user_dir))
    with _lock:
        cached = _cache.get(key)
        if cached and cached["sig"] == signature:
            return cached["items"]
    merged: Dict[str, Dict[str, Any]] = {}
    builtin_ids = set()
    for item in _read_dir(builtin_dir, builtin=True):
        builtin_ids.add(item["id"])
        item["source"] = "builtin"
        item["overridden"] = False
        merged[item["id"]] = item
    for item in _read_dir(user_dir, builtin=False):
        prev = merged.get(item["id"])
        if prev and prev.get("adapted") and not item.get("adapted"):
            # 用户把上游原版整个移进来（没有 phymathia.md）时，别让它顶掉已经能用的那份。
            # 只在 prev 上记一笔，设置页据此说明「这个目录缺适配层，按内置的版本在用」。
            prev["shadowed"] = {"dir": item.get("dir") or "", "needs_adapt": True}
            continue
        item["source"] = "user"
        # 同 id 有内置那份 → 这是用户覆盖出来的副本（可「恢复默认」）
        item["overridden"] = item["id"] in builtin_ids
        merged[item["id"]] = item
    items = [merged[i] for i in sorted(merged)]
    with _lock:
        _cache[key] = {"sig": signature, "items": items}
    return items


def all_skills(account: Any = None, only_enabled: bool = False) -> List[Dict[str, Any]]:
    """该账号全部 skill：叠加 state 的 scope/cards/tags 覆盖层与 review 三态，不修改磁盘 md。"""
    state = read_state(account)
    disabled = set(state.get("disabled") or [])
    overrides = state.get("scope") or {}
    cards_over = state.get("cards") or {}
    tags_over = state.get("tags") or {}
    review_map = state.get("review") or {}
    out: List[Dict[str, Any]] = []
    for item in _base_skills(account):
        row = dict(item)
        base_scope = [str(x) for x in (item.get("scope") or []) if x in MODULE_LABELS]
        cards = list(item.get("cards") or base_scope)
        tags = list(item.get("tags") or [])
        override = overrides.get(item["id"])
        if override:
            base_scope = list(override)
            cards = list(cards_over.get(item["id"]) or override)
            row["scope_source"] = "override"
        else:
            row["scope_source"] = row.get("scope_source") or "file"
        if item["id"] in cards_over:
            cards = list(cards_over[item["id"]])
        if item["id"] in tags_over:
            tags = list(tags_over[item["id"]])
        scope = [c for c in cards if c in MODULE_LABELS]
        # 无 cards 但有 override scope 时同步（含 legacy 兼容）
        if not cards and base_scope:
            cards = list(base_scope)
            scope = [c for c in cards if c in MODULE_LABELS]
        row["cards"] = cards
        row["tags"] = tags
        row["scope"] = scope
        row["needs_scope"] = not cards and not tags
        row["enabled"] = item["id"] not in disabled
        rev = review_map.get(item["id"])
        if isinstance(rev, dict) and rev.get("status") in REVIEW_STATUSES:
            row["reviewStatus"] = rev["status"]
            row["suggestedScope"] = dict(rev.get("suggestedScope") or {})
            if rev.get("rawScope") is not None:
                row["rawScope"] = rev.get("rawScope")
        else:
            row["reviewStatus"] = "ok"
        if only_enabled and not row["enabled"]:
            continue
        out.append(row)
    return out


def reload_skills(account: Any = None) -> List[Dict[str, Any]]:
    """丢掉缓存重读（测试与运维用；正常读写已经按目录指纹自动失效）。"""
    with _lock:
        _cache.clear()
    with _state_lock:
        _state_cache.clear()
    return all_skills(account)


def by_scope(modules: Iterable[str] | None = None, account: Any = None, *,
                   include_unconfirmed: bool = False) -> List[Dict[str, Any]]:
    """按卡片范围（兼容六模块参数，支持 direct/analysis/custom:）过滤可投递 skill。"""
    wanted: set = set()
    for raw in (modules or []):
        k = str(raw or "").strip().lower()
        k = SKILL_SCOPE_ALIASES.get(k, k)
        if k in CARD_SCOPE_LABELS or _CUSTOM_CARD_RE.match(k):
            wanted.add(k)
    items = [it for it in all_skills(account, only_enabled=True)
             if it.get("body") and (include_unconfirmed or it.get("reviewStatus") == "ok")]
    if not wanted:
        return list(items)
    out = []
    for item in items:
        icards = set(item.get("cards") or item.get("scope") or [])
        if wanted.intersection(icards):
            out.append(item)
    return out


def get(skill_id: str, account: Any = None) -> Dict[str, Any] | None:
    target = str(skill_id or "").strip()
    if not target:
        return None
    for item in all_skills(account):
        if item["id"] == target:
            return item
    return None


def read_skill(skill_id: str, account: Any) -> Dict[str, Any] | None:
    """Q4 公开正文读取接口（账号必填无默认）：读本账号可见的内置＋自建条目完整正文。

    供 harness/skill_forge 替代白名单外 `reg.get`；按 account 命名空间隔离（不能跨账号读），
    可读 disabled 或待确认条目（创作改稿/写前查重需要），但纯函数只读不写盘、不返回别账号数据。
    """
    target = str(skill_id or "").strip()
    if not target or not isinstance(account, str) or not account.strip():
        return None
    for item in all_skills(account):
        if item["id"] == target:
            return item
    return None


def export_skills(account: Any, skill_ids: Any = None) -> List[Dict[str, str]]:
    """导出当前账号可见技能的 front-matter md（含 cards/tags，扁平逗号串）。"""
    wanted = None
    if isinstance(skill_ids, (list, tuple, set)):
        wanted = {str(x or "").strip() for x in skill_ids if str(x or "").strip()}
    out: List[Dict[str, str]] = []
    for item in all_skills(account):
        if wanted is not None and item["id"] not in wanted:
            continue
        cards = list(item.get("cards") or item.get("scope") or [])
        tags = list(item.get("tags") or [])
        lines = [
            "---",
            f"name: {item['id']}",
            f"description: {_yaml_scalar(item.get('desc') or '')}",
            "metadata:",
            f"  title: {_yaml_scalar(item.get('name') or item['id'])}",
            f"  scope: {', '.join(s for s in cards if s in MODULE_LABELS)}",
        ]
        if cards:
            lines.append(f"cards: {', '.join(cards)}")
        if tags:
            lines.append(f"tags: {', '.join(tags)}")
        lines.append("---")
        lines.append("")
        text = "\n".join(lines) + "\n" + str(item.get("body") or "").rstrip() + "\n"
        out.append({"filename": f"{item['id']}.md", "id": item["id"], "text": text})
    return out


def payload(skill_id: str, account: Any = None) -> str:
    """skill 正文（投递用）；查不到返回空串。"""
    item = get(skill_id, account)
    return item["body"] if item else ""


def skill_dir(skill_id: str, account: Any = None):
    """该 skill 的目录（只有目录型有）；文件型或查不到返回 None。

    第 7 版给 `skill_refs` 用：参考资料住在 `<skill 目录>/references/`，这里负责
    回答「这个 id 的目录到底在哪个根下」（内置在 `src/skills`，自建在账号目录）。
    越界一律 None——`dir` 字段来自真实目录名，但不赌它一定干净。
    """
    item = get(skill_id, account)
    if not item or item.get("layout") != "dir":
        return None
    name = str(item.get("dir") or item["id"])
    base = _user_dir(_account(account)) if item.get("source") == "user" else _builtin_dir()
    sub = base / name
    try:
        if not sub.is_dir():
            return None
        root = os.path.realpath(str(base))
        if os.path.commonpath([root, os.path.realpath(str(sub))]) != root:
            return None
    except Exception:
        return None
    return sub


# ====== 用户自建：写 / 删 / 列表 ======

def _clean_line(value: Any) -> str:
    """只做空白归一（换行收成空格），**不截断**——截断会让人以为存全了。

    长度校验在 `save_skill` 里显式做：超限抛 ValueError（400 中文原因），
    与 `LIMITS` 的承诺一致（backlog 476①）。
    """
    return str(value or "").replace("\r", " ").replace("\n", " ").strip()


def _skill_errors(key: str, data: Dict[str, Any], *, allow_unconfirmed: bool = False) -> tuple:
    """逐项校验，返回 (归一化草稿, 逐字段错误清单)。clean 含 scope（六键视图）＋ cards/tags。"""
    errors: List[Dict[str, str]] = []
    skill_id = str(data.get("id") or "").strip().lower()
    if not _SKILL_ID_RE.match(skill_id):
        errors.append({
            "field": "id",
            "reason": "id 只能用小写字母开头、字母数字与连字符（2–41 位），例如 force-analysis",
        })
    name = _clean_line(data.get("name"))
    desc = _clean_line(data.get("desc"))
    body = str(data.get("body") or "").replace("\r\n", "\n").strip()
    raw_scope_src = data.get("cards") if data.get("cards") is not None else data.get("scope")
    cards = _parse_card_scope_list(raw_scope_src)
    tags = _parse_tags_list(data.get("tags"))
    scope = [c for c in cards if c in MODULE_LABELS]
    if not name:
        errors.append({"field": "name", "reason": "请填写技能名"})
    elif len(name) > LIMITS["name"]:
        errors.append({"field": "name", "reason": f"技能名太长（{len(name)} 字），上限 {LIMITS['name']} 字"})
    if not desc:
        errors.append({"field": "desc", "reason": "请填写一句话适用描述（用来判断什么时候挂它）"})
    elif len(desc) > LIMITS["desc"]:
        errors.append({
            "field": "desc",
            "reason": f"描述太长（{len(desc)} 字），上限 {LIMITS['desc']} 字——写清「什么题用它」就够",
        })
    if not cards and not tags and not allow_unconfirmed:
        errors.append({"field": "scope", "reason": "请至少选一个适用卡片或用途标签"})
    if not body:
        errors.append({"field": "body", "reason": "请填写正文"})
    elif len(body) > LIMITS["body"]:
        errors.append({"field": "body", "reason": f"正文太长（{len(body)} 字），上限 {LIMITS['body']} 字"})

    user_dir = _user_dir(key)
    existing_item = get(skill_id, key) if _SKILL_ID_RE.match(skill_id) else None
    if existing_item and (existing_item.get("layout") or "file") != "file":
        errors.append({
            "field": "id",
            "reason": (
                f"这条是目录型技能（skills/{skill_id}/），接口写不进它："
                "想改就换个新 id 重造，或让用户直接编辑它目录里的 phymathia.md"
            ),
        })
    elif _SKILL_ID_RE.match(skill_id) and (user_dir / skill_id).is_dir():
        errors.append({
            "field": "id",
            "reason": (
                f"这个技能是目录型（skills/{skill_id}/），请直接编辑它目录里的 phymathia.md，"
                "设置页只做改名/描述这类轻量修改不适用于它"
            ),
        })
    existing = list(user_dir.glob("*.md")) if user_dir.exists() else []
    dir_count = len(_dir_children(user_dir)) if user_dir.exists() else 0
    if (
        _SKILL_ID_RE.match(skill_id)
        and not (user_dir / f"{skill_id}.md").exists()
        and len(existing) + dir_count >= LIMITS["skills"]
    ):
        errors.append({"field": "id", "reason": f"自建技能最多 {LIMITS['skills']} 条，先删几条再加"})
    return {"id": skill_id, "name": name, "desc": desc, "scope": scope, "cards": cards, "tags": tags, "body": body}, errors


def skill_errors(account: Any, data: Dict[str, Any]) -> List[Dict[str, str]]:
    """逐字段错误清单（创造模式的预览用；空列表＝能写进去）。"""
    _clean, errors = _skill_errors(_account(account), data)
    return errors


def validate_skill(account: Any, data: Dict[str, Any]) -> Dict[str, Any]:
    """校验并归一化一条待写的技能，**不落盘**（写入口与创造模式的预览共用这一份）。

    返回 `{"id","name","desc","scope","body"}`；非法抛 `ValueError`（中文原因，取第一条）。
    只管数据形状与写入前置条件（目录型冲突、条数上限），不管环境开关——「现在别路由」
    不该阻断预览与编辑，硬关由 `save_skill` 自己判。
    """
    clean, errors = _skill_errors(_account(account), data)
    if errors:
        raise ValueError(errors[0]["reason"])
    return clean


def save_skill(account: Any, data: Dict[str, Any], *, review_status: str = "ok") -> Dict[str, Any]:
    """新建或更新一条自建 skill（硬规则 10 唯一写入口）。

    `review_status` 默认 `ok`（手写保存与创造模式入册即时生效，并清掉旧待确认记录）；
    仅 `import_skills` 传入 `pending_confirm` / `needs_adapt` 让外部导入先落待确认缓冲。
    """
    key = _account(account)
    if not _env_on():
        raise ValueError("技能系统已关闭（PHYMATHIA_SKILL_ROUTER=0）")
    if review_status not in REVIEW_STATUSES:
        raise ValueError("非法技能确认状态")
    if review_status == "ok":
        clean = validate_skill(key, data)
    else:
        clean, errors = _skill_errors(key, data, allow_unconfirmed=True)
        if errors:
            raise ValueError(errors[0]["reason"])
    skill_id = clean["id"]
    name = clean["name"]
    desc = clean["desc"]
    scope = clean["scope"]
    cards = clean["cards"]
    tags = clean["tags"]
    body = clean["body"]

    user_dir = _user_dir(key)
    user_dir.mkdir(parents=True, exist_ok=True)
    fm_lines = [
        "---",
        f"name: {skill_id}",
        f"description: {_yaml_scalar(desc)}",
    ]
    if cards:
        fm_lines.append(f"cards: {', '.join(cards)}")
    if tags:
        fm_lines.append(f"tags: {', '.join(tags)}")
    fm_lines.extend([
        "metadata:",
        f"  title: {_yaml_scalar(name)}",
        f"  scope: {', '.join(scope)}",
        "---",
        "",
        "",
        body,
        "",
    ])
    text = "\n".join(fm_lines)
    target = user_dir / f"{skill_id}.md"
    tmp = target.with_name(f".{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, target)
    reload_skills(key)

    # 同步 state.review 表（仍走同一状态原子写；reviewStatus 不落 md 正文双写）
    state = read_state(key)
    review_map = dict(state.get("review") or {})
    if review_status == "ok":
        review_map.pop(skill_id, None)
    else:
        entry: Dict[str, Any] = {
            "status": review_status,
            "suggestedScope": {"cards": list(cards), "tags": list(tags)},
        }
        if review_status == "needs_adapt" and data.get("rawScope") is not None:
            raw_sc = data.get("rawScope")
            entry["rawScope"] = str(raw_sc)[:500] if not isinstance(raw_sc, list) else [str(x)[:80] for x in raw_sc[:20]]
        review_map[skill_id] = entry
    state["review"] = review_map
    _write_state(key, state)
    reload_skills(key)
    return get(skill_id, key) or {}


def delete_skill(account: Any, skill_id: str) -> bool:
    """删一条技能文件。返回是否真的删掉。

    - 自建：删掉它的 md；
    - 内置 + 有用户副本（改过）：删副本＝**恢复默认**（内置那份重新生效，仍是 True）；
    - 纯内置（没改过）：抛 ValueError——它随程序发布，只能关掉，不能删。

    第 2 版对所有内置一律抛错，用户改过内置之后就没有「反悔」入口了（用户实测提的需求）。
    """
    key = _account(account)
    target = str(skill_id or "").strip()
    if not _SKILL_ID_RE.match(target):
        raise ValueError("id 不合法")
    item = get(target, key)
    if not item:
        return False
    if item.get("layout") == "dir":
        # 目录型（用户整个移入的上游仓库）一律不走接口删：里面可能有几十 MB 用户数据，
        # 静默 rmtree 是不可逆的。让用户自己在文件管理器里删，删完注册表按指纹自动失效。
        if item.get("builtin"):
            raise ValueError("内置目录型技能随程序发布，删不掉——可以先把开关关掉")
        where = f"data/users/{key}/skills/{item.get('dir') or target}"
        raise ValueError(f"目录型技能请手动删除整个文件夹：{where}")
    path = _user_dir(key) / f"{target}.md"
    if path.exists():
        path.unlink()
        reload_skills(key)
        return True
    if item.get("builtin"):
        raise ValueError("内置技能随程序发布，删不掉——可以用它右边的开关先关掉，或改成你自己的版本")
    return False


def list_for_ui(account: Any = None) -> Dict[str, Any]:
    """设置页用：条目 + 每个模块有哪些候选（让人一眼看出该给谁挂）。"""
    items = all_skills(account)
    rows = [{
        "id": item["id"],
        "name": item["name"],
        "desc": item["desc"],
        "scope": list(item["scope"]),
        "cards": list(item.get("cards") or []),
        "tags": list(item.get("tags") or []),
        "reviewStatus": item.get("reviewStatus") or "ok",
        "suggestedScope": dict(item.get("suggestedScope") or {}),
        "rawScope": item.get("rawScope"),
        "chars": len(item["body"]),
        "builtin": bool(item.get("builtin")),
        "source": item.get("source") or ("builtin" if item.get("builtin") else "user"),
        "overridden": bool(item.get("overridden")),
        "enabled": bool(item.get("enabled", True)),
        "body": item["body"],
        # 第 6 版：目录型/md 型、是否已适配、超限、以及「用户移入的原版被内置版挡住」
        "layout": item.get("layout") or "file",
        "dir": item.get("dir") or "",
        "adapted": bool(item.get("adapted", True)),
        "needsAdapt": bool(item.get("needs_adapt")),
        "oversize": bool(item.get("oversize")),
        "shadowed": dict(item["shadowed"]) if isinstance(item.get("shadowed"), dict) else None,
        # 第 8 版：缺适用节点（装进来的主流包常见）——列表里要提示人去指定，不能静默不生效
        "needsScope": bool(item.get("needs_scope")),
        "scopeSource": item.get("scope_source") or "",
    } for item in items]
    # 分组只算「开着」的：关掉的技能不会出现在任何节点的候选里，放进分组会误导
    active = [row for row in rows if row["enabled"] and row.get("reviewStatus") == "ok"]
    by_module: Dict[str, List[str]] = {key: [] for key in MODULE_LABELS}
    for item in active:
        for module in item["scope"]:
            by_module.setdefault(module, []).append(item["id"])
    return {
        "skills": rows,
        "byModule": by_module,
        "modules": MODULE_LABELS,
        "cardScopes": CARD_SCOPE_LABELS,
        "tags": SKILL_TAGS,
        "limits": dict(LIMITS),
        "enabled": enabled(account),
        "counts": {
            "total": len(rows),
            "enabled": len(active),
            "user": len([row for row in rows if row["source"] == "user"]),
            "disabled": len([row for row in rows if not row["enabled"]]),
            "needsScope": len([row for row in rows if row["needsScope"]]),
        },
    }


# ====== 能力清单（第 9 版，2026-11-17：创造模式造 skill 的「查」端）======
# 与 `harness/recipes.py::recipe_capabilities` 同一范式：枚举、上限、路径一律从属主
# 常量反射，绝不手抄第二份。将来的技能工坊（Φ 的造技能相位）提示词与工具都从这里取
# 说明书——格式一改这里自动跟上，不会出现「指南说 120 字、校验器说 256 字」各说各话。
# 对应设计口径见 docs/dev/skills.md 第 9 版。
BODY_SECTIONS = ("适用", "不适用", "若采用按什么做", "红线")
PLAN_TAG = "skill_plan"
PLAN_WHY_MAX = 40


def capabilities(account: Any = None) -> Dict[str, Any]:
    """技能系统能力清单（作者面说明书＋现役摘要）。

    口径（L6-06 修订）：只读账号磁盘（扫描技能目录/读 state），**不发模型调用**；`existing` 只给
    摘要不含正文——正文用公开 `read_skill(skill_id, account)` 按 id 取（Q4 白名单符号）。
    `scope` 保留六键视图兼容，新两层口径在 `scopeSpec` / `authorGuide`。
    """
    key = _account(account)
    items = all_skills(key)
    rows = [{
        "id": item["id"],
        "name": item["name"],
        "desc": item["desc"],
        "scope": list(item["scope"]),
        "cards": list(item.get("cards") or []),
        "tags": list(item.get("tags") or []),
        "reviewStatus": item.get("reviewStatus") or "ok",
        "layout": item.get("layout") or "file",
        "enabled": bool(item.get("enabled", True)),
        "builtin": bool(item.get("builtin")),
        "overridden": bool(item.get("overridden")),
        "needsScope": bool(item.get("needs_scope")),
    } for item in items]
    return {
        "format": {
            "frontMatter": {
                "name": "技能 id（小写 slug，必须与文件名/目录名一致）",
                "description": "一句话「做什么＋什么时候用」，进候选卡",
                "metadata.title": "中文显示名",
                "metadata.scope": "旧六键适用节点，逗号分隔（兼容保留）",
                "cards": "适用卡片类型扁平逗号串（physics/math/.../direct/analysis/summary/relation/blank/custom:<id>）",
                "tags": "用途标签扁平逗号串（13 个 tags 枚举内选取）",
            },
            "legacyKeys": ["id", "desc", "scope"],
            "bodySections": list(BODY_SECTIONS),
        },
        "planBlock": {
            "tag": PLAN_TAG,
            "shape": '{"<卡片键或用途键>":"<技能 id>","why":"为什么挂它"}',
            "whyMax": PLAN_WHY_MAX,
            "none": f"<{PLAN_TAG}>none</{PLAN_TAG}>",
        },
        "id": {
            "pattern": _SKILL_ID_RE.pattern,
            "hint": "小写字母开头，字母数字与连字符，2–41 位（主流规范上限 64，我们更严）",
        },
        "limits": dict(LIMITS),
        "cards": {"desc": CARD_DESC_MAX},
        "scope": dict(MODULE_LABELS),
        "scopeSpec": {
            "cards": dict(CARD_SCOPE_LABELS),
            "customPattern": _CUSTOM_CARD_RE.pattern,
            "tags": dict(SKILL_TAGS),
            "scopeAliases": dict(SKILL_SCOPE_ALIASES),
            "reviewStates": list(REVIEW_STATUSES),
            "budget": {
                "itemBodyChars": SKILL_BODY_ITEM_MAX_CHARS,
                "totalBodyChars": SKILL_BODY_TOTAL_MAX_CHARS,
                "menuChars": MENU_BLOCK_MAX_CHARS,
                "manualMax": SKILL_MANUAL_MAX_IDS,
                "autoPerCard": SKILL_AUTO_MAX_PER_CARD,
            },
        },
        "authorGuide": (
            "新字段用两层 scope：cards 写适用卡片（六模块、direct 直接回答、analysis、summary、relation、blank、"
            "或 custom:<配方id>），tags 写用途标签（" + "、".join(SKILL_TAGS.keys()) + "）。旧 scope 六键继续可读，"
            "scope:['extend'] 在 Skill 边界映射为 learn（不存双份）。外部导入默认落 review 表 pending_confirm"
            "（非法范围落 needs_adapt 并留 rawScope），未确认前只可预览/试跑、不自动投递；确认后 status 为 ok。"
            "正文软目标 ≤3000 字（存储硬上限 LIMITS.body=20000 不变）；投递单条 ≤6000 字、总池 ≤12000 字，"
            "超限整条舍不截半句。写 skill 只走 save_skill，正文结构推荐 BODY_SECTIONS 四段。"
        ),
        "layouts": {
            "file": "skills/<id>.md——一份 md 一条；接口只能写这种",
            "dir": f"skills/<id>/{DIR_ADAPT_FILE}——目录型技能包（可带 references/）",
            "adapter": DIR_ADAPT_FILE,
            "entries": list(DIR_ENTRY_FILES),
            "writable": ["file"],
            "states": {
                "adapted": "有适配层：正常参与候选与投递",
                "original": "只有上游 SKILL.md：正文直接用，注入前自动加宿主能力声明",
                "needsScope": "缺适用节点：可见可开关，但不参与候选与投递，等人指定",
                "oversize": "正文超上限：不注入也不截断",
            },
        },
        "hostGuard": HOST_GUARD,
        "router": {"account": enabled(key), "env": _env_on()},
        "existing": rows,
        "counts": {
            "total": len(rows),
            "user": len([row for row in rows if not row["builtin"]]),
            "limit": LIMITS["skills"],
        },
    }


# ====== 路由载荷 ======

def _downstream_modules(downstream: Any) -> List[str]:
    out: List[str] = []
    if isinstance(downstream, list):
        for entry in downstream:
            keys: List[str] = []
            if isinstance(entry, dict):
                mk = package_policy_normalize_module(entry.get("module"))
                if mk:
                    keys.append(mk)
                kind = str(entry.get("kind") or "").strip().lower()
                if kind in ("direct", "analysis", "summary", "relation", "blank") and kind not in keys:
                    keys.append(kind)
                rid = str(entry.get("recipeId") or entry.get("recipe_id") or "").strip().lower()
                if rid and _CUSTOM_CARD_RE.match("custom:" + rid):
                    keys.append("custom:" + rid)
            else:
                k = SKILL_SCOPE_ALIASES.get(str(entry or "").strip().lower(), str(entry or "").strip().lower())
                if k in CARD_SCOPE_LABELS:
                    keys.append(k)
            for k in keys:
                if k not in out:
                    out.append(k)
    return out


def package_policy_normalize_module(value: Any) -> str:
    key = str(value or "").strip().lower()
    key = SKILL_SCOPE_ALIASES.get(key, key)
    return key if key in MODULE_LABELS else ""


def menu_block(downstream: Any = None, account: Any = None) -> str:
    """分析步候选卡：只列 reviewStatus='ok' 且卡片范围匹配的 skill，整条预算裁剪。"""
    if not enabled(account):
        return ""
    scopes = _downstream_modules(downstream)
    items: List[Dict[str, Any]] = []
    for skill in all_skills(account, only_enabled=True):
        if skill.get("reviewStatus") != "ok" or skill.get("needs_scope"):
            continue
        cards = list(skill.get("cards") or skill.get("scope") or [])
        usable = [s for s in cards if (not scopes or s in scopes)]
        if not usable:
            continue
        row = dict(skill)
        row["usable"] = usable
        items.append(row)
    if not items:
        return ""

    lines = ["\n\n# 可挂的 skill 候选（这一步只决定「后面生成节点时挂不挂」，不改变你现在写概要的任务）"]
    included: List[Dict[str, Any]] = []
    cur_len = len(lines[0])
    omitted = 0
    for skill in items:
        labels = "、".join(CARD_SCOPE_LABELS.get(s, s) for s in skill["usable"])
        desc = str(skill["desc"] or "")
        if len(desc) > CARD_DESC_MAX:
            desc = desc[:CARD_DESC_MAX].rstrip() + "…"
        tag_part = ("｜用途：" + "、".join(SKILL_TAGS.get(t, t) for t in skill.get("tags") or [])) if skill.get("tags") else ""
        line = f"- id={skill['id']}｜{skill['name']}｜适用节点：{labels}{tag_part}｜{desc}"
        if included and cur_len + len(line) + 1 > MENU_BLOCK_MAX_CHARS:
            omitted += 1
            continue
        lines.append(line)
        cur_len += len(line) + 1
        included.append(skill)
    items = included
    if omitted:
        lines.append(f"- （另有 {omitted} 条候选超出候选池字符预算，整条略去未列出）")

    sample = items[0]
    sample_module = sample["usable"][0]
    lines.append("")
    lines.append("怎么决定：")
    lines.append("- 逐条对照「适用节点／用途标签」与描述：这道题确实落在某条的范围里，就把那条挂给对应节点；")
    lines.append("  明确不适用才跳过，不要因为「这步只写概要」就默认全部不挂——挂的是后面节点，不是这一步。")
    lines.append("- 挂法：在正文最前面单独输出一行（只此一行，不要解释、不要写进概要）：")
    lines.append(f'<skill_plan>{{"{sample_module}":"{sample["id"]}","why":"一句话说清为什么挂它"}}</skill_plan>')
    lines.append(f"- why 选填但强烈建议写：一句话（≤{PLAN_WHY_MAX} 字）说清为什么挂这条，用户会在分析卡上点开看；")
    lines.append("  挂了多条时按节点用「；」分开写。")
    lines.append("- 一条都不合适就输出 <skill_plan>none</skill_plan>。")
    lines.append("- 键可用卡片英文键（六模块、direct 等）或 custom:<配方id>：" + "、".join(f"{k}={v}" for k, v in MODULE_LABELS.items()) + "。")
    lines.append("- 严禁自创候选之外的 id；同一节点最多一条。")
    lines.append("- 这一行与「不要输出 XML 标签」「不要生成模块内容」不冲突：它只是一条调度记录，"
                 "不是模块正文，也不是概要的一部分。")
    return "\n".join(lines)


def _card_keys_for_target(module: Any = "", kind: Any = "", recipe_id: Any = "") -> List[str]:
    out: List[str] = []
    raw_m = str(module or "").strip().lower()
    if _CUSTOM_CARD_RE.match(raw_m):
        out.append(raw_m)
    mk = package_policy_normalize_module(module)
    if mk:
        out.append(mk)
    k = str(kind or "").strip().lower()
    if k in ("direct", "analysis", "summary", "relation", "blank") and k not in out:
        out.append(k)
    if str(module or "").strip().lower() == "direct" and "direct" not in out:
        out.append("direct")
    rid = str(recipe_id or "").strip().lower()
    if rid and _CUSTOM_CARD_RE.match("custom:" + rid) and "custom:" + rid not in out:
        out.append("custom:" + rid)
    return out


def _target_card_keys(ctx: Dict[str, Any]) -> List[str]:
    out: List[str] = []
    def add(keys):
        for k in keys:
            if k not in out:
                out.append(k)
    raw = ctx.get("skill")
    if isinstance(raw, dict):
        mk = raw.get("module")
        # skill.module 可能是模块键或卡片键（如 direct）
        if _CUSTOM_CARD_RE.match(str(mk or "").strip().lower()):
            add([str(mk).strip().lower()])
        elif str(mk or "").strip().lower() in CARD_SCOPE_LABELS:
            k = str(mk).strip().lower()
            k = SKILL_SCOPE_ALIASES.get(k, k)
            add([k])
        else:
            add(_card_keys_for_target(mk))
    top_m = str(ctx.get("module") or "").strip().lower()
    if top_m:
        k = SKILL_SCOPE_ALIASES.get(top_m, top_m)
        add([k] if (k in CARD_SCOPE_LABELS or _CUSTOM_CARD_RE.match(k)) else _card_keys_for_target(top_m))
    target = ctx.get("target") if isinstance(ctx.get("target"), dict) else {}
    add(_card_keys_for_target(target.get("module"), target.get("kind"), target.get("recipeId") or target.get("recipe_id")))
    return out


def _skill_matches_card_keys(item: Dict[str, Any], card_keys: List[str], task_tags: Any = None) -> bool:
    if not card_keys:
        return False  # L6-04：目标卡缺失/未知绝不跳过护栏
    icards = list(item.get("cards") or item.get("scope") or [])
    if icards:
        return bool(set(icards).intersection(card_keys))
    # 纯 tags 范围技能：需标签与本次需求标签相交（未给需求标签时仅在显式指定下由外层放行）
    itags = set(item.get("tags") or [])
    if itags and isinstance(task_tags, (list, tuple)):
        return bool(itags.intersection({str(t) for t in task_tags}))
    return False


def _body_block(item: Dict[str, Any]) -> str:
    body = str(item.get("body") or "")
    if item.get("layout") == "dir" and not item.get("adapted"):
        body = HOST_GUARD + body
    return "\n\n" + body


def deliver_skills(workflow_context: Any = None, account: Any = None, *, skill_ids: Any = None,
                   allow_auto: bool = False, card_keys: Any = None, task_tags: Any = None,
                   allow_unconfirmed: bool = False) -> Dict[str, Any]:
    """Skill 投递（L6-07/L6-09 预算）：返回 {text, skill_ids, dropped}。

    - 自动匹配默认每卡最多 1 条，手动 `skill_ids`（≤3）挤占自动槽；
    - 正文整条注入、不截半句：单条 >6000 字整舍，总池 >12000 字整条舍并写进 dropped；
    - `reviewStatus != 'ok'` 只在试跑预览（allow_unconfirmed=True）出现，正式投递绝不注入。
    """
    result = {"text": "", "skill_ids": [], "dropped": []}
    if not enabled(account):
        return result
    ctx = workflow_context if isinstance(workflow_context, dict) else {}
    resolved_cards = list(card_keys) if isinstance(card_keys, list) else _target_card_keys(ctx)
    resolved_cards = [
        str(c).strip().lower() for c in resolved_cards
        if c and (str(c).strip().lower() in CARD_SCOPE_LABELS or _CUSTOM_CARD_RE.match(str(c).strip().lower()))
    ]

    manual_ids: List[str] = []
    raw_ids = skill_ids
    if raw_ids is None:
        legacy = ctx.get("skill")
        if isinstance(legacy, dict):
            raw_ids = [legacy.get("id") or legacy.get("skill")]
        elif isinstance(legacy, str):
            raw_ids = [legacy]
    if isinstance(raw_ids, (list, tuple)):
        for x in raw_ids:
            sid = str((x.get("id") if isinstance(x, dict) else x) or "").strip()
            if sid and sid not in manual_ids and len(manual_ids) < SKILL_MANUAL_MAX_IDS:
                manual_ids.append(sid)

    ordered_candidates: List[Dict[str, Any]] = []
    seen_ids = set()
    for sid in manual_ids:
        item = get(sid, account)
        if item is None:
            result["dropped"].append({"id": sid, "reason": "not_found"})
            continue
        ordered_candidates.append(item)
        seen_ids.add(item["id"])

    if allow_auto:
        auto_room = max(0, SKILL_AUTO_MAX_PER_CARD - len(manual_ids))
        if auto_room > 0:
            for item in sorted(all_skills(account, only_enabled=True), key=lambda x: x["id"]):
                if auto_room <= 0:
                    break
                if item["id"] in seen_ids:
                    continue
                if _skill_matches_card_keys(item, resolved_cards, task_tags):
                    ordered_candidates.append(item)
                    seen_ids.add(item["id"])
                    auto_room -= 1

    blocks: List[str] = []
    chosen: List[str] = []
    pool_chars = 0
    for item in ordered_candidates:
        sid = item["id"]
        if item.get("reviewStatus") != "ok" and not allow_unconfirmed:
            result["dropped"].append({"id": sid, "reason": "unconfirmed"})
            continue
        if not item.get("enabled", True) or not item.get("body"):
            result["dropped"].append({"id": sid, "reason": "disabled_or_empty"})
            continue
        # 卡片护栏：手动 skill_ids 若给了明确 skill.module 仍判卡范围；无 card_keys 不跳过
        target_cards = resolved_cards
        raw_sk = ctx.get("skill")
        if isinstance(raw_sk, dict) and raw_sk.get("module"):
            target_cards = _card_keys_for_target(raw_sk.get("module"))
        is_manual = sid in manual_ids
        matched = _skill_matches_card_keys(item, target_cards, task_tags)
        if (not matched and is_manual and target_cards and task_tags is None
                and not (item.get("cards") or item.get("scope")) and (item.get("tags") or [])):
            # 纯 tags 技能被显式手动点名且未给任务标签：目标卡已知即可投递（卡缺失仍拒）
            matched = True
        if not matched:
            result["dropped"].append({"id": sid, "reason": "scope_mismatch_or_unknown_card"})
            continue
        body_len = len(str(item.get("body") or ""))
        if body_len > SKILL_BODY_ITEM_MAX_CHARS:
            result["dropped"].append({"id": sid, "reason": "item_over_6000", "chars": body_len})
            continue
        block = _body_block(item)
        if pool_chars + len(block) > SKILL_BODY_TOTAL_MAX_CHARS:
            result["dropped"].append({"id": sid, "reason": "pool_over_12000", "chars": len(block)})
            continue
        blocks.append(block)
        pool_chars += len(block)
        chosen.append(sid)
    result["text"] = "".join(blocks)
    result["skill_ids"] = chosen
    return result


def requested_block(workflow_context: Any, account: Any = None) -> tuple:
    """兼容旧签名返回 `(text, skill_id)`；内部走 deliver_skills 同一套护栏与预算。

    L6-04 变更：目标卡缺失/未知不再默认放行（返回空），`extend` 在边界映射 `learn`。
    """
    if not isinstance(workflow_context, dict):
        return ("", "")
    # 兼容仅传字符串 skill 但由 skill.module 指定的旧调用
    res = deliver_skills(workflow_context, account)
    if not res["skill_ids"]:
        return ("", "")
    return (res["text"], res["skill_ids"][0])


def guess_modules(question: Any) -> Dict[str, List[str]]:
    """从问题里猜出涉及哪几个模块，返回 {模块键: 命中的关键词}。

    **这是粗筛，不是判定**：预览要零 token，不能问模型；关键词只用来决定「拿哪些模块
    去 `by_scope` 过滤」，让「问数学题不会看到交互可视化的候选」这类直觉成立。
    真实路由仍由分析步的模型看候选卡决定，两者不要混为一谈。
    """
    text = str(question or "")
    hits: Dict[str, List[str]] = {}
    if not text.strip():
        return hits
    for module, words in MODULE_KEYWORDS.items():
        matched = [word for word in words if word in text]
        if matched:
            hits[module] = matched
    return hits


def preview(question: Any, modules: Iterable[str] | None = None, account: Any = None) -> Dict[str, Any]:
    """「这条技能会不会被选中 / 注入多少字 / 实际注入什么」——不跑模型。

    回答的是**候选层**：这条问题会让哪些 skill 进入候选卡、若挂上会追加多少字、追加的
    正文是什么。候选里具体挂不挂仍由分析步的模型决定（`menu_block` 那段），这里不猜。

    `modules` 给了就按给的过滤（`module_source="explicit"`）；没给就按 `guess_modules`
    猜；一个关键词都没命中时按全部节点列出（`module_source="all"`）——那种问题属于
    「模型自己看着办」，报「空候选」会让人误以为技能永远用不上。
    """
    text = str(question or "").strip()
    explicit: List[str] = []
    for raw in (modules or []):
        key = str(raw or "").strip()
        if key in MODULE_LABELS and key not in explicit:
            explicit.append(key)

    if explicit:
        targets = explicit
        source = "explicit"
        matched: Dict[str, List[str]] = {key: [] for key in explicit}
    else:
        matched = guess_modules(text)
        if matched:
            targets = [key for key in MODULE_LABELS if key in matched]
            source = "keywords"
        else:
            targets = list(MODULE_LABELS)
            source = "all"

    out: Dict[str, Any] = {
        "question": text,
        "modules": targets,
        "moduleSource": source,
        "matched": matched,
        "candidates": [],
        "totalChars": 0,
        "enabled": enabled(account),
        "notes": [],
    }

    if not enabled(account):
        out["notes"].append("技能路由已关闭，现在不会有任何技能被注入。")
        return out

    disabled = [item["id"] for item in all_skills(account) if not item.get("enabled", True)]
    if disabled:
        out["notes"].append(
            "已关闭的技能不参与预览：" + "、".join(disabled) + "（要试它们，先在列表里打开开关）。"
        )

    if source == "keywords":
        pairs = "、".join(
            f"{MODULE_LABELS[key]}（{'/'.join(matched[key])}）" for key in targets
        )
        out["notes"].append(f"按问题里的字面词认出这些节点：{pairs}。")
    elif source == "all":
        out["notes"].append(
            "问题里没有命中任何模块关键词，按全部 6 个节点列出候选——真实判定由分析步的模型做。"
        )
    else:
        out["notes"].append("节点由请求指定（modules 参数），未按问题推断。")

    total = 0
    for item in by_scope(targets, account, include_unconfirmed=True):
        usable = [key for key in (item.get('cards') or item['scope']) if key in targets]
        if not usable:
            continue
        # 真到节点上注入时走的就是同一个函数（含 "\n\n" 前缀），预览不做第二套算法
        block = _body_block(item)
        if not block:
            continue
        total += len(block)
        out["candidates"].append({
            "id": item["id"],
            "name": item["name"],
            "desc": item["desc"],
            "scope": list(item["scope"]),
            "reviewStatus": item.get("reviewStatus") or "ok",
            "builtin": bool(item.get("builtin")),
            "usable": usable,
            "usableLabels": [MODULE_LABELS[key] for key in usable],
            "chars": len(block),
            "text": block,
        })
    out["totalChars"] = total

    if not out["candidates"]:
        out["notes"].append(
            "没有候选：这些节点上一条技能都没有，模型这次看不到任何技能正文。"
            "换一个问题、或把技能的「适用节点」勾上这些节点再看。"
        )
    else:
        out["notes"].append(
            "预览只回答「会不会进候选卡」——候选里到底挂不挂，由分析步的模型看题目决定，"
            "这里不跑模型（零 token）。"
        )
    return out


# ====== 导入（2026-11-16 第 5 版：管理面）======
# 导入 = 「把一份 md 变成一条技能」的外壳，落盘仍走 save_skill（同一套校验，不做第二套）。
# 分两步：`parse_imports` 只解析给前端确认（改名字/节点/id），`import_skills` 才落盘。
# 这样「导入前能看见会发生什么」，也不用把 front-matter 规则抄一遍到 JS 里。

IMPORT_MAX = 20


def _slugify(text: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")[:41]


def _auto_id(raw: str, filename: str = "") -> str:
    """文件名能转成合法 id 就用它，否则给一个稳定的 import-xxxx（同名文件重复导入会覆盖自己）。"""
    stem = os.path.splitext(os.path.basename(str(filename or "")))[0]
    slug = _slugify(stem)
    if _SKILL_ID_RE.match(slug):
        return slug
    digest = hashlib.sha1(str(raw or "").encode("utf-8")).hexdigest()[:6]
    return f"import-{digest}"


def _plain_line(text: Any) -> str:
    """去掉 markdown 记号，用于从正文推断标题/描述。"""
    out = re.sub(r"^\s*[#>*+\-]+\s*", "", str(text or "")).strip()
    out = re.sub(r"[`*_]", "", out)
    return out.strip()


def _guess_meta(body: str) -> tuple:
    """返回 (标题候选, 描述候选)：标题取第一行，描述取第一条不是标题的正文行。"""
    title = ""
    desc = ""
    for line in str(body or "").splitlines():
        text = line.strip()
        if not text:
            continue
        plain = _plain_line(text)
        if not plain:
            continue
        if not title:
            title = plain
            continue
        if text.startswith("#"):
            continue
        desc = plain
        break
    return title, desc


def parse_import(text: Any, filename: str = "") -> Dict[str, Any]:
    """把一段 md 解析成「待确认的条目」。不落盘、不抛异常（问题放进 problems）。

    三态（L6-05）：无范围/旧 scope 含 direct 等 -> `pending_confirm`（带 suggestedScope）；
    非法 scope 或字段校验失败 -> `needs_adapt`（保留 rawScope）。
    """
    raw = str(text or "").replace("\r\n", "\n").strip()
    if not raw:
        return {"ok": False, "filename": filename, "problems": ["内容是空的"], "warnings": [],
                "reviewStatus": "needs_adapt", "cards": [], "tags": []}
    warnings: List[str] = []
    meta, body = _front_meta(raw)
    if not body:
        body = raw
        warnings.append("front-matter 后面没有正文，已把整段当正文")
    elif not meta:
        warnings.append("没有 front-matter，已按文件名与正文推断（可在这里直接改）")

    guess_title, guess_desc = _guess_meta(body)
    skill_id = (_meta_text(meta, "id") or _meta_text(meta, "name")).strip().lower() \
        or _auto_id(raw, filename)
    title = _meta_sub(meta, "metadata", "title") or _meta_text(meta, "title")
    raw_name = _plain_line(_meta_text(meta, "name"))
    name = title or (raw_name if raw_name and not _SKILL_ID_RE.match(raw_name.lower()) else "") \
        or guess_title or os.path.splitext(os.path.basename(str(filename or "")))[0] or skill_id
    desc = _clean_line(_meta_text(meta, "description", "desc")) or guess_desc or guess_title
    raw_scope_text = _meta_text(meta, "scope") or _meta_sub(meta, "metadata", "scope")
    raw_cards_text = _meta_text(meta, "cards") or _meta_sub(meta, "metadata", "cards")
    cards = _parse_card_scope_list(raw_cards_text) if raw_cards_text else _parse_card_scope_list(raw_scope_text)
    tags = _parse_tags_list(_meta_text(meta, "tags") or _meta_sub(meta, "metadata", "tags"))

    if len(desc) > DESC_MAX:
        desc = desc[:DESC_MAX - 1].rstrip() + "…"
        warnings.append(f"描述超过 {DESC_MAX} 字，已截断到 {DESC_MAX} 字——落盘前可以在这里改写")
    guessed_scope = False
    if not cards:
        hits = guess_modules(name + " " + desc + " " + body[:400])
        cards = [key for key in MODULE_LABELS if key in hits] if not raw_scope_text and not raw_cards_text else []
        guessed_scope = bool(cards)
        if guessed_scope:
            warnings.append(
                "没写适用范围，已按内容猜成：" + "、".join(MODULE_LABELS[s] for s in cards) + "（导入后待确认）"
            )
        elif not raw_scope_text and not raw_cards_text:
            warnings.append("没写适用范围，也没猜出来——导入前至少勾一个适用卡片或用途标签")
    scope = [c for c in cards if c in MODULE_LABELS]

    problems: List[str] = []
    if not _SKILL_ID_RE.match(skill_id):
        problems.append("id 不合法：小写字母开头，只能有字母数字与连字符（2–41 位）")
    if not name:
        problems.append("缺技能名")
    if len(name) > LIMITS["name"]:
        problems.append(f"技能名太长（{len(name)} 字，上限 {LIMITS['name']}）")
    if not desc:
        problems.append("缺一句话描述（模型靠它判断挂不挂）")
    if len(desc) > LIMITS["desc"]:
        problems.append(f"描述太长（{len(desc)} 字，上限 {LIMITS['desc']}）")
    invalid_scope = bool((raw_scope_text or raw_cards_text).strip()) and not cards
    if not cards and not tags and not invalid_scope and "没写适用范围，也没猜出来——导入前至少勾一个适用卡片或用途标签" not in warnings:
        warnings.append("没写适用范围，导入后先进待确认，确认前不会自动挂载")
    if len(body) > LIMITS["body"]:
        problems.append(f"正文太长（{len(body)} 字，上限 {LIMITS['body']}）")

    review_status = "needs_adapt" if (invalid_scope or problems) else "pending_confirm"
    out = {
        "ok": not problems,
        "filename": str(filename or ""),
        "id": skill_id,
        "name": name[:LIMITS["name"]],
        "desc": (desc or "")[:LIMITS["desc"]],
        "scope": scope,
        "cards": cards,
        "tags": tags,
        "body": body,
        "chars": len(body),
        "guessedScope": guessed_scope,
        "reviewStatus": review_status,
        "warnings": warnings,
        "problems": problems,
    }
    if invalid_scope:
        out["rawScope"] = raw_scope_text or raw_cards_text
    out["suggestedScope"] = {"cards": list(cards), "tags": list(tags)}
    return out


def parse_imports(texts: Any, account: Any = None) -> Dict[str, Any]:
    """批量解析（导入前预览）。`texts` 接受字符串或 `{name, text}`，返回逐条结论。"""
    rows = texts if isinstance(texts, list) else []
    if len(rows) > IMPORT_MAX:
        raise ValueError(f"一次最多导入 {IMPORT_MAX} 条")
    existing = {item["id"]: item for item in all_skills(account)}
    entries: List[Dict[str, Any]] = []
    for row in rows:
        if isinstance(row, dict):
            text = row.get("text")
            filename = row.get("name") or row.get("filename") or ""
        else:
            text, filename = row, ""
        parsed = parse_import(text, filename)
        if parsed.get("ok") and parsed.get("id") in existing:
            prev = existing[parsed["id"]]
            parsed["conflict"] = "builtin" if prev.get("builtin") else "user"
            parsed["conflictName"] = prev.get("name") or ""
        entries.append(parsed)
    return {"ok": True, "entries": entries, "limits": dict(LIMITS), "max": IMPORT_MAX}


def import_skills(account: Any, skills: Any) -> Dict[str, Any]:
    """把前端导入的条目落盘（仍逐条走唯一入口 save_skill），默认进入 review 三态缓冲。

    - 范围合法/可猜出：落 `pending_confirm`（不自动投递，确认后才翻 ok）；
    - 显式带非法范围但其余字段合法：落 `needs_adapt` 并保存 `rawScope`；
    - id/name/desc/body 硬校验失败：记入 failed（与旧版一致）。
    """
    rows = skills if isinstance(skills, list) else []
    if not rows:
        raise ValueError("没有要导入的技能")
    if len(rows) > IMPORT_MAX:
        raise ValueError(f"一次最多导入 {IMPORT_MAX} 条")
    imported: List[Dict[str, Any]] = []
    failed: List[Dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            failed.append({"id": "", "reason": "条目格式不对"})
            continue
        try:
            cards_src = row.get("cards") if row.get("cards") is not None else row.get("scope")
            cards = _parse_card_scope_list(cards_src)
            tags = _parse_tags_list(row.get("tags"))
            raw_sc = row.get("rawScope")
            invalid_raw_scope = bool(str(raw_sc or "").strip()) and not cards and not tags
            review_status = "needs_adapt" if invalid_raw_scope else "pending_confirm"
            payload = {
                "id": row.get("id"),
                "name": row.get("name"),
                "desc": row.get("desc"),
                "cards": cards,
                "tags": tags,
                "body": row.get("body"),
                "rawScope": raw_sc if review_status == "needs_adapt" else None,
            }
            saved = save_skill(account, payload, review_status=review_status)
        except ValueError as exc:
            failed.append({"id": str(row.get("id") or ""), "reason": str(exc)})
            continue
        imported.append({
            "id": saved.get("id", ""),
            "name": saved.get("name", ""),
            "scope": saved.get("scope", []),
            "cards": list(saved.get("cards") or []),
            "tags": list(saved.get("tags") or []),
            "reviewStatus": saved.get("reviewStatus") or review_status,
            "chars": len(saved.get("body", "")),
            "overridden": bool(saved.get("overridden")),
        })
    return {"ok": True, "imported": imported, "failed": failed}
