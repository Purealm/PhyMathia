"""Independent graph editing harness for PhyMathia."""

from .core import (
    build_next_snapshot,
    diff_snapshots,
    normalize_snapshot,
    normalize_operations,
)
from .tools import PHASE_TOOLS, build_tools, parse_tool_calls

__all__ = [
    "build_next_snapshot",
    "diff_snapshots",
    "normalize_snapshot",
    "normalize_operations",
    "review_graph",
    "build_tools",
    "parse_tool_calls",
    "PHASE_TOOLS",
]


def __getattr__(name):
    # review_graph 延迟加载（PEP 562）：纯图操作调用方（如 harness_metrics 只取
    # build_next_snapshot）import 本包时不再连带加载 review.py 与 server.* 依赖。
    if name == "review_graph":
        from .review import review_graph
        globals()["review_graph"] = review_graph
        return review_graph
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
