"""文件上传存取与文档/图片文本抽取（素材摄取的机械转写端）。

2026-10-28（T383）：/api/documents/parse 知识点提取链退役，原 AI/本地
文档提取五函数（_parse_document_extract_json/_safe_score/
_extract_text_formulas/_local_/_ai_extract_document_knowledge）随链删除。
"""

import hashlib
import io
import logging
import mimetypes
import os
import re
import threading
import time
import uuid
from pathlib import Path

from . import config, json_io, storage

logger = logging.getLogger(__name__)

# ===== 动态路径解析（步骤 09 / A-9.1）=====
# 附件是「共用仓库 + 账号标签」：物理仍一份（data/uploads/ + data/uploads.json），
# 归属由 meta 的 owners/refs 决定。路径一律按调用时 config.DATA_DIR 现算（不缓存
# import 期常量——测试 patch config.DATA_DIR 一处即整体重定向；此前 documents.py/
# input_routes.py 各持一份 import 期常量，测试只能逐个 mock.patch.object）。


def uploads_dir() -> Path:
    return Path(config.DATA_DIR) / "uploads"


def uploads_meta_path() -> Path:
    return Path(config.DATA_DIR) / "uploads.json"


def upload_bin_path(file_id: str) -> Path:
    return uploads_dir() / f"{file_id}.bin"


def upload_fulltext_path(file_id: str) -> Path:
    return uploads_dir() / f"{file_id}.txt"


def _sanitize_filename(filename: str) -> str:
    name = Path(str(filename or "upload")).name
    name = re.sub(r'[\\/:*?"<>|]+', "_", name).strip()[:120] or "upload"
    return name


def guess_upload_mime(filename: str, mime: str = None) -> str:
    """附件 MIME：显式值优先（去掉参数/统一小写），否则按文件名猜，兜底八位字节流。"""
    m = str(mime or "").split(";")[0].strip().lower()
    if m and m != "application/octet-stream":
        return m
    mt, _ = mimetypes.guess_type(str(filename or ""))
    return mt or "application/octet-stream"


def upload_sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def upload_owners(entry) -> list:
    """条目的账号属主列表。历史条目缺 owners 字段：视为 default 账号（多账号 P1
    之前的上传都产生在默认账号语境；迁移在本步补标签，旧备份恢复按目标账号补登）。"""
    if not isinstance(entry, dict):
        return []
    owners = entry.get("owners")
    if isinstance(owners, list):
        out = []
        for x in owners:
            if isinstance(x, str) and x and x not in out:
                out.append(x)
        return out
    return ["default"]


def upload_readable_by(entry, account: str) -> bool:
    """当前账号是否可读该附件：owners 含当前账号才放行（非属主一律按不存在处理）。"""
    return bool(account) and account in upload_owners(entry)


def upload_refs(entry) -> list:
    if not isinstance(entry, dict):
        return []
    refs = entry.get("refs")
    return [r for r in refs if isinstance(r, dict)] if isinstance(refs, list) else []


def _read_upload(file_id: str, account: str = None):
    """读取附件 (entry, bytes)；account 给定时校验 owners（非属主返回 None→404）。"""
    if not isinstance(file_id, str) or not file_id or "/" in file_id or "\\" in file_id or ".." in file_id:
        return None
    meta = storage._read_json(uploads_meta_path(), {})
    if not isinstance(meta, dict):
        return None
    entry = meta.get(file_id)
    if not isinstance(entry, dict):
        return None
    if account is not None and not upload_readable_by(entry, account):
        return None
    path = upload_bin_path(file_id)
    if not path.exists():
        return None
    return entry, path.read_bytes()


def find_upload_by_sha256(digest: str):
    """按内容哈希查既有附件（共用仓库内容去重）：返回 (fileId, entry) 或 (None, None)。"""
    if not digest:
        return None, None
    meta = storage._read_json(uploads_meta_path(), {})
    if not isinstance(meta, dict):
        return None, None
    for fid, entry in meta.items():
        if isinstance(entry, dict) and str(entry.get("sha256") or "") == digest:
            return str(fid), entry
    return None, None


def _save_upload(file_id: str, filename: str, content: bytes, account: str = "default",
                 mime: str = None) -> dict:
    """落附件字节并写 meta（owners 补登当前账号；size/mime/sha256/createdAt/refs 齐备）。"""
    now = int(time.time() * 1000)
    digest = upload_sha256(content)
    resolved_mime = guess_upload_mime(filename, mime)
    # 先原子落 .bin 字节（fsync）再写 meta：掉电/崩溃不会留下「meta 有记录但 .bin 半截或缺失」的断卡；
    # meta 走 _mutate_json 锁内读-改-写（uploads.json 损坏时拒绝覆盖并报错）
    json_io.atomic_write_bytes(upload_bin_path(file_id), content, fsync=True)
    holder = {}

    def updater(meta):
        if not isinstance(meta, dict):
            meta = {}
        meta = dict(meta)
        existing = meta.get(file_id) if isinstance(meta.get(file_id), dict) else {}
        owners = upload_owners(existing) if existing else []
        if account and account not in owners:
            owners.append(account)
        if not owners:
            owners = ["default"]
        created = existing.get("createdAt")
        if not isinstance(created, (int, float)):
            created = now
        entry = {
            "id": file_id,
            "filename": str(existing.get("filename") or filename),
            "savedAt": existing.get("savedAt") or now,
            "createdAt": int(created),
            "size": len(content),
            "mime": resolved_mime,
            "sha256": digest,
            "owners": owners,
            "refs": upload_refs(existing),
        }
        meta[file_id] = entry
        holder["entry"] = entry
        return meta

    storage._mutate_json(uploads_meta_path(), updater)
    return holder.get("entry") or {}


def add_upload_owner(file_id: str, account: str) -> dict:
    """把账号补登到附件 owners（已有 fileId 重摄取/跨账号复制/恢复备份用）。"""
    holder = {}

    def updater(meta):
        if not isinstance(meta, dict):
            return None
        entry = meta.get(file_id)
        if not isinstance(entry, dict):
            return None
        owners = upload_owners(entry)
        if account in owners:
            holder["entry"] = entry
            return None
        owners.append(account)
        updated = dict(entry)
        updated["owners"] = owners
        meta = dict(meta)
        meta[file_id] = updated
        holder["entry"] = updated
        return meta

    storage._mutate_json(uploads_meta_path(), updater)
    return holder.get("entry") or {}


# ===== 引用（refs）服务端权威维护（A-9.1 / L5-46）=====
# refs 由服务端在图保存/删除/恢复时扫描该图素材节点 items[].fileId 自动核对维护，
# 不靠客户端自报全量引用。物理文件回收条件：owners 空 + refs 空 + 无回收站快照引用。
def graph_upload_ref_pairs(graph_state) -> list:
    """从画布图状态提取素材节点条目引用：[(fileId, nodeId), ...]（去重保序）。"""
    out, seen = [], set()
    if not isinstance(graph_state, dict):
        return out
    nodes = graph_state.get("customNodes")
    if not isinstance(nodes, list):
        return out
    for node in nodes:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        items = node.get("items")
        if not isinstance(items, list):
            continue
        for it in items:
            if not isinstance(it, dict):
                continue
            fid = str(it.get("fileId") or "")
            if fid and (fid, nid) not in seen:
                seen.add((fid, nid))
                out.append((fid, nid))
    return out


def set_upload_refs_for_canvas(account: str, canvas_id: str, pairs) -> int:
    """把 (账号, 画布) 的 refs 重建为 pairs（先删该画布旧 refs 再按 pairs 写）。
    返回新增/重建的 ref 条数。"""
    pair_list = []
    for p in (pairs or []):
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            fid, nid = str(p[0] or ""), str(p[1] or "")
            if fid:
                pair_list.append((fid, nid))
    holder = {"n": 0}

    def updater(meta):
        if not isinstance(meta, dict):
            return None
        new_meta = dict(meta)
        changed = False
        for fid, entry in meta.items():
            if not isinstance(entry, dict):
                continue
            refs = upload_refs(entry)
            kept = [r for r in refs
                    if not (r.get("accountId") == account and r.get("canvasId") == canvas_id)]
            if len(kept) != len(refs):
                updated = dict(entry)
                updated["refs"] = kept
                new_meta[fid] = updated
                changed = True
        added = 0
        for fid, nid in pair_list:
            entry = new_meta.get(fid)
            if not isinstance(entry, dict):
                continue
            refs = upload_refs(entry)
            updated = None
            # 跨账号复制/粘贴/导入登记（A-9.1）：图保存时引用方账号自动补登 owners
            # （同账号已在 owners 内则无变化）；剪贴板跨账号粘贴素材卡由此拿到读取权
            owners = upload_owners(entry)
            if account and account not in owners:
                updated = dict(entry)
                updated["owners"] = owners + [account]
                changed = True
            if any(r.get("accountId") == account and r.get("canvasId") == canvas_id
                   and str(r.get("nodeId") or "") == nid for r in (updated or entry).get("refs", refs)):
                if updated is not None:
                    new_meta[fid] = updated
                continue
            refs = upload_refs(updated or entry) + [
                {"accountId": account, "canvasId": canvas_id, "nodeId": nid}]
            updated = dict(updated or entry)
            updated["refs"] = refs
            new_meta[fid] = updated
            changed = True
            added += 1
        holder["n"] = added
        return new_meta if changed else None

    storage._mutate_json(uploads_meta_path(), updater)
    return holder["n"]


def sync_upload_refs_for_graph(account: str, canvas_id: str, graph_state) -> int:
    """按图状态核对维护 (账号, 画布) 的附件引用（保存/恢复后调用）。"""
    return set_upload_refs_for_canvas(account, canvas_id, graph_upload_ref_pairs(graph_state))


def clear_upload_refs_for_canvas(account: str, canvas_id: str) -> int:
    """画布删除/清空后摘除该画布的附件引用（不删物理文件）。"""
    return set_upload_refs_for_canvas(account, canvas_id, [])


def clear_upload_refs_for_account(account: str) -> int:
    """清空某账号在所有画布上的附件引用（清空全部画布等整账号级清理用）。"""
    holder = {"n": 0}

    def updater(meta):
        if not isinstance(meta, dict):
            return None
        new_meta = dict(meta)
        changed = False
        for fid, entry in meta.items():
            if not isinstance(entry, dict):
                continue
            refs = upload_refs(entry)
            kept = [r for r in refs if r.get("accountId") != account]
            if len(kept) != len(refs):
                holder["n"] += len(refs) - len(kept)
                updated = dict(entry)
                updated["refs"] = kept
                new_meta[fid] = updated
                changed = True
        return new_meta if changed else None

    storage._mutate_json(uploads_meta_path(), updater)
    return holder["n"]


def _upload_in_trash_snapshots(file_id: str) -> bool:
    """是否有保留期内回收站快照引用该 fileId（回收站/墓碑目录里的图快照文本扫描）。"""
    try:
        users_dir = Path(config.DATA_DIR) / "users"
        if not users_dir.is_dir():
            return False
        needle = f'"{file_id}"'
        for trash_dir in users_dir.glob("*/trash"):
            if not trash_dir.is_dir():
                continue
            for path in trash_dir.glob("*/*.json"):
                try:
                    if path.stat().st_size > 32 * 1024 * 1024:
                        continue
                    if needle in path.read_text(encoding="utf-8", errors="ignore"):
                        return True
                except OSError:
                    continue
    except OSError:
        return False
    return False


def upload_is_prunable(entry, file_id: str) -> bool:
    """物理文件回收条件：owners 空 + refs 空 + 无保留期内回收站快照引用。"""
    if not isinstance(entry, dict):
        return False
    explicit_owners = entry.get("owners")
    owners = explicit_owners if isinstance(explicit_owners, list) else ["default"]
    if owners:
        return False
    if upload_refs(entry):
        return False
    if _upload_in_trash_snapshots(file_id):
        return False
    return True


def list_uploads_admin() -> dict:
    """机器数据管理只读视图：全部附件、占用、归属数、引用数（不按账号过滤）。"""
    meta = storage._read_json(uploads_meta_path(), {})
    if not isinstance(meta, dict):
        meta = {}
    items = []
    total_bytes = 0
    for fid, entry in sorted(meta.items(), key=lambda kv: str(kv[0])):
        if not isinstance(entry, dict):
            continue
        path = upload_bin_path(str(fid))
        try:
            size = path.stat().st_size if path.exists() else int(entry.get("size") or 0)
        except OSError:
            size = int(entry.get("size") or 0)
        total_bytes += size
        owners = upload_owners(entry)
        refs = upload_refs(entry)
        items.append({
            "id": str(fid),
            "filename": str(entry.get("filename") or ""),
            "savedAt": entry.get("savedAt"),
            "size": size,
            "mime": str(entry.get("mime") or guess_upload_mime(str(entry.get("filename") or ""))),
            "sha256": str(entry.get("sha256") or ""),
            "owners": owners,
            "ownerCount": len(owners),
            "refs": refs,
            "refCount": len(refs),
            "hasFile": path.exists(),
            "prunable": upload_is_prunable(entry, str(fid)),
        })
    # 孤儿 .bin（meta 无记录但磁盘有文件）：数据管理页可见，供用户确认清理
    known = {it["id"] for it in items}
    orphans = []
    udir = uploads_dir()
    if udir.is_dir():
        for p in sorted(udir.glob("*.bin")):
            fid = p.stem
            if fid in known:
                continue
            try:
                orphans.append({"id": fid, "size": p.stat().st_size})
            except OSError:
                continue
    return {"ok": True, "items": items, "total": len(items), "totalBytes": total_bytes,
            "orphanFiles": orphans}


def prune_uploads(file_ids) -> int:
    """按用户确认清理回收候选：仅当 owners 空、refs 空、回收站无引用才删 .bin/.txt/meta。"""
    if not isinstance(file_ids, list):
        return 0
    ids = [str(f) for f in file_ids if isinstance(f, str) and f]
    if not ids:
        return 0
    removed = 0
    for fid in ids:
        meta = storage._read_json(uploads_meta_path(), {})
        entry = meta.get(fid) if isinstance(meta, dict) else None
        if not isinstance(entry, dict) or not upload_is_prunable(entry, fid):
            continue

        def updater(m):
            if isinstance(m, dict) and fid in m:
                m = dict(m)
                m.pop(fid, None)
                return m
            return None

        storage._mutate_json(uploads_meta_path(), updater)
        for path in (upload_bin_path(fid), upload_fulltext_path(fid)):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        removed += 1
    return removed


# OCR 引擎进程级单例：RapidOCR() 构造要加载 ONNX 模型，是图片识别最贵的一步
# （此前每次识别都重建实例）。推理期并发极少了；引擎初始化用锁防双建。
_OCR_ENGINE = None
_OCR_LOCK = threading.Lock()


def _get_ocr_engine():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        with _OCR_LOCK:
            if _OCR_ENGINE is None:
                from rapidocr_onnxruntime import RapidOCR
                _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def _extract_image_text(content: bytes) -> str:
    try:
        _get_ocr_engine()
    except ImportError:
        return ""
    # 唯一临时文件名：并发图片解析共用固定名会互相覆盖；用完即删不留残留
    tmp_path = uploads_dir() / f"ocr_tmp_{uuid.uuid4().hex[:8]}.png"
    try:
        tmp_path.write_bytes(content)
        result, _ = _get_ocr_engine()(str(tmp_path))
        if result:
            return "\n".join(str(item[1]) for item in result if len(item) > 1)
    except Exception as e:
        logger.warning(f"Image OCR failed: {e}")
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
    return ""


def _extract_document_text(filename: str, content: bytes) -> str:
    ext = Path(filename).suffix.lower()
    if ext in {".txt", ".md", ".markdown", ".csv", ".json", ".log", ".tex"}:
        for enc in ("utf-8", "utf-8-sig", "gbk"):
            try:
                return content.decode(enc)
            except (UnicodeDecodeError, ValueError):
                continue
        return content.decode("utf-8", "ignore")
    if ext == ".pdf":
        try:
            from pypdf import PdfReader
        except ImportError:
            return ""
        try:
            reader = PdfReader(io.BytesIO(content))
            return "\n".join((page.extract_text() or "") for page in reader.pages)
        except Exception as e:
            logger.warning(f"PDF extraction failed: {e}")
            return ""
    if ext == ".docx":
        try:
            import docx
        except ImportError:
            return ""
        try:
            doc = docx.Document(io.BytesIO(content))
            parts = [p.text for p in doc.paragraphs]
            for table in doc.tables:
                for row in table.rows:
                    parts.append(" | ".join(cell.text for cell in row.cells))
            return "\n".join(parts)
        except Exception as e:
            logger.warning(f"DOCX extraction failed: {e}")
            return ""
    if ext in {".pptx", ".ppt"}:
        try:
            from pptx import Presentation
        except ImportError:
            return ""
        try:
            prs = Presentation(io.BytesIO(content))
            parts = []
            for slide in prs.slides:
                for shape in slide.shapes:
                    if hasattr(shape, "text") and shape.text:
                        parts.append(shape.text)
                    if hasattr(shape, "has_table") and shape.has_table:
                        for row in shape.table.rows:
                            parts.append(" | ".join(cell.text for cell in row.cells))
            return "\n".join(parts)
        except Exception as e:
            logger.warning(f"PPTX extraction failed: {e}")
            return ""
    if ext in {".png", ".jpg", ".jpeg", ".bmp", ".webp", ".tiff"}:
        return _extract_image_text(content)
    return ""


# ===== 扫描版 PDF 页转图（T382，2026-10-23）=====
# 文字版 PDF/Word/txt 照旧抽文字进管道；只有**抽不出字**的扫描版（图片型、无
# 文字层）才需要页转图——各家供应商的文档块格式互不通用（17 家随便配），统一
# 走「页渲染成 JPEG → 图片通道」，与素材篮附图同一套。渲染在发送时按需做
# （GET /api/input/pdf_pages），ingest 只打标、不落任何渲染产物。
PDF_PAGE_MAX = 8              # 单份 PDF 最多参与前 8 页（配额见前端 _allocateSendImageRefs）
PDF_RENDER_MAX_EDGE = 1600    # 与前端压图上限同口径：渲染就不给超大图
PDF_RENDER_QUALITY = 82
PDF_SCANNED_AVG_CHARS = 10    # 平均每页可抽字数低于此值＝「抽不出字」（扫描版判定）


def pdf_page_count(content: bytes) -> int:
    """PDF 页数；读不出来返回 0（加密/损坏）。只读目录，不做渲染。"""
    try:
        from pypdf import PdfReader

        return len(PdfReader(io.BytesIO(content)).pages)
    except Exception as e:
        logger.warning(f"PDF page count failed: {e}")
        return 0


def pdf_is_scanned(text: str, pages: int) -> bool:
    """扫描版判定：有页却几乎抽不出字（每页平均 < PDF_SCANNED_AVG_CHARS）。

    严格按空白归一后的字符数算——版式空行不算「字」。文字版 PDF 即使短也常
    有几十字/页，不会误判；扫描版即使带页眉页码（OCR 层）也能识别。
    """
    if pages <= 0:
        return False
    chars = len(re.sub(r"\s+", "", str(text or "")))
    return chars < pages * PDF_SCANNED_AVG_CHARS


def render_pdf_page(content: bytes, page_number: int,
                    max_edge: int = PDF_RENDER_MAX_EDGE,
                    quality: int = PDF_RENDER_QUALITY) -> bytes:
    """把第 page_number 页（1-based）渲染成 JPEG 字节；失败返回 b""。

    pypdfium2 缺失/页号越界/渲染异常一律静默降级为空——页图是增益，缺了就
    回落成「未提取到文本」的占位，不因渲染失败挡发送（与附图同口径）。
    """
    if page_number < 1 or page_number > PDF_PAGE_MAX:
        return b""
    try:
        import pypdfium2 as pdfium
    except ImportError:
        logger.warning("pypdfium2 未安装：扫描版 PDF 页渲染不可用（pip install pypdfium2）")
        return b""
    doc = None
    try:
        doc = pdfium.PdfDocument(content)
        if page_number > len(doc):
            return b""
        page = doc[page_number - 1]
        width, height = page.get_size()
        longest = max(float(width or 0), float(height or 0), 1.0)
        # 长边对齐 max_edge：普通页放大（封顶 2 倍）到约 max_edge 保清晰度，
        # 大图纸/海报页（longest > max_edge）降采样，不原尺寸渲染撑爆内存。
        # 注意不能套 max(1.0, ...)——会把 <1 的降采样比拉回 1；longest >= 1 时比例恒 > 0，
        # 也无需设固定下限（下限反而会让超大页长边超过 max_edge）。
        scale = min(2.0, max_edge / longest)
        bitmap = page.render(scale=scale)
        image = bitmap.to_pil().convert("RGB")
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=quality)
        return buf.getvalue()
    except Exception as e:
        logger.warning(f"PDF page render failed (page {page_number}): {e}")
        return b""
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass


__all__ = [
    "_sanitize_filename", "_read_upload", "_save_upload", "_extract_document_text",
    "uploads_dir", "uploads_meta_path", "upload_bin_path", "upload_fulltext_path",
    "guess_upload_mime", "upload_sha256", "upload_owners", "upload_readable_by",
    "upload_refs", "find_upload_by_sha256", "add_upload_owner",
    "graph_upload_ref_pairs", "set_upload_refs_for_canvas",
    "sync_upload_refs_for_graph", "clear_upload_refs_for_canvas", "clear_upload_refs_for_account",
    "upload_is_prunable", "list_uploads_admin", "prune_uploads",
]
