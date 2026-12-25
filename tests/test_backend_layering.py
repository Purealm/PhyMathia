"""后端导入卫生与分层边界守卫（2026-12-25）。

背景：`src/main.py` 曾用 7 处 `from server.* import *` 做兼容再出口，导致
`pyproject.toml` 全局关闭 Ruff 的 F403/F405。星号导入清理后把口径钉成回归：
1. `src/` 与 `harness/` 不得再出现星号导入（会让 F403/F405 重新失效）；
2. `pyproject.toml` 不得再全局忽略 F403/F405；
3. 路由模块（`*_routes.py`）是叶子：除 `src/main.py` 外，server 非路由模块与
   `harness/` 不得导入它们（依赖方向：infra ← domain ← routes ← main，跨路由
   组合统一在 main.py `include_router`；拆大文件时也用本检查防反向依赖）。
"""

import ast
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _iter_py(base: Path):
    for path in sorted(base.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        yield path


def _star_import_sites():
    sites = []
    for base in (ROOT / "src", ROOT / "harness"):
        if not base.exists():
            continue
        for path in _iter_py(base):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names):
                    sites.append(f"{path.relative_to(ROOT)}:{node.lineno}")
    return sites


def _route_import_sites():
    """非 main 文件导入 `*_routes` 的位置（路由模块彼此/自身除外）。"""
    sites = []
    server_dir = ROOT / "src" / "server"
    for path in sorted(server_dir.glob("*.py")):
        if path.name.endswith("_routes.py"):
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                if (node.module or "").split(".")[-1].endswith("_routes"):
                    sites.append(f"{path.relative_to(ROOT)}:{node.lineno} <- {node.module}")
                elif node.level == 1:
                    for alias in node.names:
                        if alias.name.endswith("_routes"):
                            sites.append(f"{path.relative_to(ROOT)}:{node.lineno} <- .{alias.name}")
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.split(".")[-1].endswith("_routes"):
                        sites.append(f"{path.relative_to(ROOT)}:{node.lineno} <- {alias.name}")
    for path in _iter_py(ROOT / "harness"):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[-1].endswith("_routes"):
                sites.append(f"{path.relative_to(ROOT)}:{node.lineno} <- {node.module}")
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.split(".")[-1].endswith("_routes"):
                        sites.append(f"{path.relative_to(ROOT)}:{node.lineno} <- {alias.name}")
    return sites


class BackendLayeringGuardTest(unittest.TestCase):
    def test_no_star_imports_in_backend(self):
        self.assertEqual(_star_import_sites(), [], "后端/harness 出现星号导入；请显式点名符号")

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
            "非路由模块/ harness 反向导入了 *_routes；路由组合应集中在 src/main.py",
        )


if __name__ == "__main__":
    unittest.main()
