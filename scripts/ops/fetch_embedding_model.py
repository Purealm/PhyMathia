#!/usr/bin/env python3
"""一键下载/校验本地向量模型（bge-small-zh-v1.5 int8 ONNX）。

用法（统一走项目 venv Python）：
    node scripts/ops/py.mjs scripts/ops/fetch_embedding_model.py            # 下载缺失/损坏的模型文件
    node scripts/ops/py.mjs scripts/ops/fetch_embedding_model.py --verify   # 只校验现有文件（不下载）
    node scripts/ops/py.mjs scripts/ops/fetch_embedding_model.py --force    # 强制重下

目标目录：PHYMATHIA_EMBEDDING_DIR 指定的目录，否则项目根 models/bge-small-zh-v1.5/。
下载源：huggingface.co，失败自动回退 hf-mirror.com（可用 PHYMATHIA_HF_ENDPOINT 覆盖）。
"""
import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from server import embedding, embedding_fetch  # noqa: E402


def _print_verify(files):
    ok_all = True
    for item in files:
        mark = "OK" if item.get("ok") else ("缺失" if not item.get("present") else "校验失败")
        if not item.get("ok"):
            ok_all = False
        print(f"  [{mark}] {item['name']}  ({item.get('bytes', 0)} 字节)")
        if item.get("present") and not item.get("ok"):
            print(f"         期望 sha256: {item.get('expectedSha256')}")
            print(f"         实际 sha256: {item.get('actualSha256')}")
    return ok_all


def main(argv=None):
    parser = argparse.ArgumentParser(description="下载/校验 PhyMathia 本地向量模型（bge-small-zh-v1.5 int8）")
    parser.add_argument("--verify", action="store_true", help="只校验现有模型文件，不下载")
    parser.add_argument("--force", action="store_true", help="强制重新下载（即使现有文件校验通过）")
    args = parser.parse_args(argv)

    target = embedding.model_target_dir()
    print(f"模型目录：{target}")
    if args.verify:
        files = embedding_fetch.verify_model()
        ok = _print_verify(files)
        if ok:
            print("模型文件完整，语义检索可启用。")
            return 0
        print("模型文件不完整或已损坏；去掉 --verify 重新运行可自动下载修复。")
        return 1

    if args.force:
        # 删除/覆盖前不需要额外动作：_run_download(force=True) 会重下每个文件
        pass
    final = embedding_fetch.download_sync(
        force=args.force,
        progress=lambda pct, name, st: print(f"  {pct:3d}%  {name or st.get('stage', '')}", flush=True),
    )
    if final.get("ok"):
        print(f"下载完成并通过校验：{target}")
        return 0
    print(f"下载失败：{final.get('error') or '未知错误'}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
