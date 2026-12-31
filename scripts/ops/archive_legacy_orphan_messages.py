#!/usr/bin/env python3
"""C-1 阶段 2：旧消息文件中的孤儿消息只读归档入口（D-L5-2）。

背景：C-1 图上位后，模型/搜索/导出/归档等读方都走统一图投影；旧
`messages/<sid>.json` 仍保留作只读兼容，绝不物理删除用户内容。本脚本负责把
「只在旧消息文件里、画布图 `fromMessage` 节点里找不到」的孤儿消息归档到
`data/users/<account>/migration_legacy/messages/<sid>.json`，以免直接删旧文件
前内容丢失。

安全门禁（与 `storage.archive_legacy_orphan_messages` 同口径）：
- 默认只归档已经完成图迁移（`graph:<sid>` 至少存在一条 `fromMessage=True` 节点）
  的会话；未迁移旧会话跳过，避免把正常旧聊天误判为孤儿；
- 只新增归档文件，绝不 unlink/改写旧 `messages/` 与 `kv/` 文件；
- 幂等：重复执行按消息身份去重，已归档且无新增时不重写磁盘。

用法：
  node scripts/ops/py.mjs scripts/ops/archive_legacy_orphan_messages.py
  node scripts/ops/py.mjs scripts/ops/archive_legacy_orphan_messages.py --account default
"""

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from server import accounts, storage  # noqa: E402


def _account_ids(explicit: str) -> list:
    explicit = str(explicit or "").strip()
    if explicit:
        valid = accounts.validate_account_id(explicit)
        if valid != explicit:
            raise ValueError(f"非法账号 ID：{explicit}")
        return [valid]
    # 账号存在性的唯一权威判据是注册表（accounts.json）；default 恒在
    ids = ["default"]
    try:
        registry = accounts.load_registry()
    except Exception as exc:  # noqa: BLE001 - 注册表损坏时明确报错，不静默漏账号
        raise RuntimeError(f"读取账号注册表失败：{exc}") from exc
    for aid in sorted(registry or {}):
        if aid and aid != "default" and accounts.validate_account_id(aid) == aid:
            ids.append(aid)
    return ids


def main() -> int:
    parser = argparse.ArgumentParser(description="归档旧消息文件中已迁移会话的孤儿消息（只增不删）")
    parser.add_argument("--account", default="", help="只处理指定账号（默认全部在册账号）")
    args = parser.parse_args()

    try:
        account_ids = _account_ids(args.account)
    except (ValueError, RuntimeError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2

    total_scanned = total_sessions = total_messages = 0
    for account in account_ids:
        # 安全门禁始终保留：require_migrated=True，未迁移旧会话跳过
        stats = storage.archive_legacy_orphan_messages(account=account, require_migrated=True)
        total_scanned += stats.get("scanned", 0)
        total_sessions += stats.get("archived_sessions", 0)
        total_messages += stats.get("archived_messages", 0)
        print(
            f"== 账号 {account}：扫描 {stats.get('scanned', 0)} 个旧消息文件，"
            f"归档 {stats.get('archived_sessions', 0)} 个会话 / {stats.get('archived_messages', 0)} 条孤儿消息"
        )

    print(
        f"\n汇总：扫描 {total_scanned} 个旧消息文件，归档 {total_sessions} 个会话 / "
        f"{total_messages} 条孤儿消息（旧文件原样保留，归档落 data/users/<account>/migration_legacy/messages/）"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
