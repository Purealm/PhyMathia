"""后端导入卫生与分层边界守卫（2026-12-25；步骤 01 加固）。

背景：`src/main.py` 曾用 7 处 `from server.* import *` 做兼容再出口，导致
`pyproject.toml` 全局关闭 Ruff 的 F403/F405。星号导入清理后把口径钉成回归：
1. `src/` 与 `src/harness/` 不得再出现星号导入（会让 F403/F405 重新失效）；
2. `pyproject.toml` 不得再全局忽略 F403/F405；
3. 路由模块（`*_routes.py`）是叶子：除 `src/main.py` 外，server 非路由模块与
   `src/harness/` 不得导入它们（含 `from server import xxx_routes` 与相对导入）；
4. Q4 白名单：`src/harness/` 允许导入的 `server` 模块与符号仅限现役 10 个模块
   （步骤 08 增补 `server.request_ctx.resolve_request_account`，步骤 09 摘除
   `server.config.DATA_DIR` 后收口为 10 个；步骤 10 `package_builder` 由 server 路由调用、
   `src/harness/` 不导入，故 Q4 保持 10 模块不扩表，`skill_registry` 新增 `read_skill` 符号），
   `server.llm_transport` 仅放行 6 个公开函数；
   步骤 10B 已删除 `src/harness/skill_forge.py` 的 2 处 `reg.get(...)` 存量例外，
   不得把 `get` 加进 `server.skill_registry` 白名单；
5. `src/server` 内部跨模块 `_` 私有符号 import 数量棘轮：只减不增；
6. 所有扫描前断言预期源码目录存在且非空，防止迁包或路径漂移时静默全绿。
"""

import ast
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = ROOT / "src"
SERVER_DIR = SRC_DIR / "server"
HARNESS_DIR = SRC_DIR / "harness"

# Q4 白名单：现役 10 个允许被 harness/ 导入的 server 模块及其公开符号。
# server.llm_transport 于步骤 05B 创建同批放行 6 个公开函数；server.request_ctx
# 于步骤 08 增补（账号严格校验统一喉咙）；步骤 09 摘除 server.config.DATA_DIR
# 过渡项（Φ 反馈改走 harness.feedback_store），收口为 10 模块。
HARNESS_SERVER_WHITELIST: dict[str, frozenset[str]] = {
    "server.accounts": frozenset({"resolve_paths"}),
    "server.embedding": frozenset({"cosine", "embed_texts", "gather_vectors"}),
    "server.http_client": frozenset({"get_http_client"}),
    "server.llm_transport": frozenset(
        {
            "classify_transport_error",
            "should_retry_same_model",
            "should_switch_fallback",
            "next_param_degrade",
            "compute_backoff_delay",
            "stream_chat_completion",
        }
    ),
    "server.llm_common": frozenset(
        {
            "PROVIDER_BASE_URLS",
            "estimate_tokens",
            "opencode_gateway_headers",
            "resolve_api_key",
            "thinking_request_params",
            "upstream_error_detail",
            "validate_model_target",
        }
    ),
    "server.model_auth": frozenset({"ModelAuthError", "resolve_request_api_key", "read_models_entries"}),
    "server.profile": frozenset({"profile_review_digest"}),
    "server.request_ctx": frozenset({"resolve_request_account"}),
    "server.skill_registry": frozenset(
        {
            "BODY_SECTIONS",
            "LIMITS",
            "MODULE_LABELS",
            "capabilities",
            "guess_modules",
            "menu_block",
            "read_skill",
            "save_skill",
            "skill_errors",
            "validate_skill",
        }
    ),
    "server.usage_stats": frozenset({"elapsed_ms", "record_failure", "record_usage"}),
}

# 存量违规例外（计划步骤 10 消除；严禁把 get 加进 server.skill_registry 白名单）
# 步骤 10B：skill_forge 两处 reg.get 已改走公开 read_skill，存量例外清零（不再给 get 留口）
HARNESS_SERVER_LEGACY_EXCEPTIONS: dict[tuple[str, str, str], int] = {}

# src/server 内部跨模块 `_` 私有符号 import 数量棘轮基线（只减不增）
SERVER_INTERNAL_PRIVATE_IMPORT_BASELINE = 103


def _iter_py(base: Path):
    for path in sorted(base.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        yield path


def _assert_dir_nonempty(base: Path) -> list[Path]:
    assert base.is_dir(), f"预期源码目录不存在：{base}"
    files = list(_iter_py(base))
    assert files, f"预期源码目录为空：{base}"
    return files


def _star_import_sites():
    sites = []
    for path in _assert_dir_nonempty(SRC_DIR):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names):
                sites.append(f"{path.relative_to(ROOT)}:{node.lineno}")
    return sites


def _check_route_import_node(node: ast.AST, rel: str, sites: list[str]) -> None:
    if isinstance(node, ast.ImportFrom):
        mod = node.module or ""
        if mod.split(".")[-1].endswith("_routes"):
            sites.append(f"{rel}:{node.lineno} <- {'.' * node.level}{mod}")
        elif node.level >= 1 or mod in ("server", "src.server") or mod.endswith(".server"):
            for alias in node.names:
                if alias.name.endswith("_routes"):
                    prefix = f"{'.' * node.level}{mod}." if (node.level or mod) else ""
                    sites.append(f"{rel}:{node.lineno} <- {prefix}{alias.name}")
    elif isinstance(node, ast.Import):
        for alias in node.names:
            if alias.name.split(".")[-1].endswith("_routes"):
                sites.append(f"{rel}:{node.lineno} <- {alias.name}")


def _route_import_sites():
    """非 main 文件导入 `*_routes` 的位置（路由模块彼此/自身除外）。"""
    sites = []
    for path in _assert_dir_nonempty(SERVER_DIR):
        if path.name.endswith("_routes.py"):
            continue
        rel = path.relative_to(ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            _check_route_import_node(node, rel, sites)
    for path in _assert_dir_nonempty(HARNESS_DIR):
        rel = path.relative_to(ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            _check_route_import_node(node, rel, sites)
    return sites


def _harness_server_violations():
    """检查 src/harness/ 对 server 的导入与属性访问是否全部符合 Q4 白名单。"""
    violations = []
    legacy_counts: dict[tuple[str, str, str], int] = {}

    def _record_usage(rel: str, lineno: int, mod: str, sym: str | None = None):
        if mod not in HARNESS_SERVER_WHITELIST:
            violations.append(f"{rel}:{lineno}: 禁止导入非白名单模块 {mod}")
            return
        if sym is None:
            return
        allowed = HARNESS_SERVER_WHITELIST[mod]
        if sym in allowed:
            return
        key = (rel, mod, sym)
        if key in HARNESS_SERVER_LEGACY_EXCEPTIONS:
            legacy_counts[key] = legacy_counts.get(key, 0) + 1
            return
        violations.append(f"{rel}:{lineno}: 禁止使用非白名单符号 {mod}.{sym}")

    for path in _assert_dir_nonempty(HARNESS_DIR):
        rel = path.relative_to(ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        # alias -> module name for whole-module imports like `from server import profile as server_profile`
        mod_aliases: dict[str, str] = {}
        # Special case: helper function returning module (`_skill_registry()` -> `reg` in skill_forge.py)
        helper_returns_mod: dict[str, str] = {}

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "server" or alias.name.startswith("server."):
                        _record_usage(rel, node.lineno, alias.name)
                        if alias.name.startswith("server."):
                            mod_aliases[alias.asname or alias.name] = alias.name
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod == "server":
                    for alias in node.names:
                        full_mod = f"server.{alias.name}"
                        _record_usage(rel, node.lineno, full_mod)
                        mod_aliases[alias.asname or alias.name] = full_mod
                elif mod.startswith("server."):
                    for alias in node.names:
                        _record_usage(rel, node.lineno, mod, alias.name)

        # Detect functions that return a known imported server module alias (e.g., _skill_registry)
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for child in ast.walk(node):
                    if isinstance(child, ast.Return) and isinstance(child.value, ast.Name):
                        if child.value.id in mod_aliases:
                            helper_returns_mod[node.name] = mod_aliases[child.value.id]

        # Track local variables assigned from those helper functions (e.g., reg = _skill_registry())
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
                func = node.value.func
                if isinstance(func, ast.Name) and func.id in helper_returns_mod:
                    target_mod = helper_returns_mod[func.id]
                    for tgt in node.targets:
                        if isinstance(tgt, ast.Name):
                            mod_aliases[tgt.id] = target_mod

        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                mod = mod_aliases.get(node.value.id)
                if mod:
                    _record_usage(rel, node.lineno, mod, node.attr)

    for key, limit in HARNESS_SERVER_LEGACY_EXCEPTIONS.items():
        actual = legacy_counts.get(key, 0)
        if actual > limit:
            violations.append(
                f"{key[0]}: 存量例外 {key[1]}.{key[2]} 次数增加（当前 {actual} > 上限 {limit}）"
            )
    return violations


def _server_internal_private_imports() -> list[str]:
    """统计 src/server/ 内部跨模块导入 `_` 私有符号（不含 dunder）的条目。"""
    sites = []
    for path in _assert_dir_nonempty(SERVER_DIR):
        rel = path.relative_to(ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                is_internal = (node.level == 1) or mod == "server" or mod.startswith("server.")
                if not is_internal:
                    continue
                for alias in node.names:
                    if alias.name.startswith("_") and not alias.name.startswith("__"):
                        sites.append(f"{rel}:{node.lineno} <- {'.' * node.level}{mod}.{alias.name}")
    return sites


class BackendLayeringGuardTest(unittest.TestCase):
    def test_scan_dirs_exist_and_nonempty(self):
        src_files = _assert_dir_nonempty(SRC_DIR)
        self.assertGreater(len(src_files), 0)
        self.assertGreater(len(_assert_dir_nonempty(SERVER_DIR)), 0)
        self.assertGreater(len(_assert_dir_nonempty(HARNESS_DIR)), 0)
        # T1 迁包后防路径漂移空转：src/harness 必须确实扫到 .py 文件
        self.assertTrue(any(p.suffix == ".py" for p in HARNESS_DIR.rglob("*.py")))

    def test_no_star_imports_in_backend(self):
        self.assertEqual(_star_import_sites(), [], "后端/src/harness 出现星号导入；请显式点名符号")

    def test_ruff_star_import_rules_not_disabled(self):
        with open(ROOT / "pyproject.toml", "rb") as fh:
            cfg = tomllib.load(fh)
        lint = cfg.get("tool", {}).get("ruff", {}).get("lint", {})
        ignore = set(lint.get("ignore", []))
        self.assertNotIn("F403", ignore)
        self.assertNotIn("F405", ignore)
        per_file = lint.get("per-file-ignores", {}) or {}
        for pattern, rules in per_file.items():
            rules = {rules} if isinstance(rules, str) else set(rules or [])
            self.assertFalse({"F403", "F405"} & rules, f"per-file-ignores[{pattern!r}] 不得忽略 F403/F405")

    def test_route_modules_are_leaves(self):
        self.assertEqual(
            _route_import_sites(),
            [],
            "非路由模块/ src/harness 反向导入了 *_routes；路由组合应集中在 src/main.py",
        )

    def test_harness_server_imports_q4_whitelist(self):
        self.assertEqual(
            _harness_server_violations(),
            [],
            "src/harness/ 对 server 的导入/调用超出 Q4 白名单（新增项需同步评审白名单；不得扩权 skill_registry.get）",
        )

    def test_server_internal_private_imports_ratchet(self):
        sites = _server_internal_private_imports()
        self.assertLessEqual(
            len(sites),
            SERVER_INTERNAL_PRIVATE_IMPORT_BASELINE,
            f"src/server 内部跨模块 `_` 私有 import 数量回升：{len(sites)} > 基线 {SERVER_INTERNAL_PRIVATE_IMPORT_BASELINE}",
        )


if __name__ == "__main__":
    unittest.main()
