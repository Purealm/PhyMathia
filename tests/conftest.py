"""tests/conftest.py：全测试进程的公共环境。

v9 向量证据（server/embedding.py）在本机存在模型文件时会真加载 613MB 模型——
路由级测试（TestClient 打 /api/continent）绝不能烧这个：统一在此关掉向量证据，
投影自动退回纯词面口径（这正是设计好的降级路径）。需要测向量模块本身的用例
在各自文件里 monkeypatch 环境变量或注入假向量，不碰真模型。
"""

import os
import sys
from pathlib import Path

os.environ.setdefault("PHYMATHIA_EMBEDDING", "0")  # 键名须与 embedding.py 的开关一致（曾少写 H 形同虚设）

# 全局补搜索路径：src/ 既是 server 包与 main 模块所在，也是 harness 包所在
# （T1 迁包后统一单源码根；各测试文件自己的插入与此幂等，留着不碍事）。
_ROOT = str(Path(__file__).resolve().parent.parent)
_SRC = _ROOT + "/src"
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

import pytest  # noqa: E402

from server import usage_stats as _usage_stats  # noqa: E402


@pytest.fixture(autouse=True)
def _isolate_usage_dir(tmp_path, monkeypatch):
    """用量记账（record_usage/record_failure）在测试里一律落 tmp 目录。

    2026-10-08 起失败调用也进账：打上游错误路径的用例（非 200/非 JSON/连接
    异常）会触发 record_failure，不隔离就会写真仓库的 data/usage。
    test_usage_stats 的 setUp 自设 USAGE_DIR，晚于本 fixture 生效，不受影响。
    """
    monkeypatch.setattr(_usage_stats, "USAGE_DIR", tmp_path / "usage")


@pytest.fixture(autouse=True)
def _isolate_data_dir(tmp_path, monkeypatch):
    """数据目录全局隔离：config.DATA_DIR 一律指向 tmp，杜绝测试夹具写真库。

    2026-10-13 实证：只补 main/storage 路径常量、漏补 config.DATA_DIR 的测试
    （test_message_merge.SaveMessagesRouteTest）里，storage._get_messages_path
    经 accounts.resolve_paths 在调用期读真 DATA_DIR，sess_merge/sess_empty/
    sess_same 等夹具直接落进 data/users/default/，再被前端 15 秒并集同步拉进
    用户侧栏——空会话事故的出生点之一（同款坑 test_review_backend 已犯过一次，
    见其 _patched_paths 注释）。各测试文件自带的同款补丁与本 fixture 幂等，
    setUp 晚于本 fixture 生效、后到者胜，行为不变。
    """
    from server import accounts as _accounts
    from server import config as _config
    from server import storage as _storage

    monkeypatch.setattr(_config, "DATA_DIR", tmp_path)
    _accounts._ENSURED.clear()
    _storage._JSON_READ_CACHE.clear()
