"""底层 JSON 读写安全原语（基础设施层）。

不 import `storage` / `accounts` / `config`（后两者依赖本模块，反向 import 会成环）。
统一全站三条底线：
1. 区分「文件不存在」「内容损坏」「读盘 OSError」——不再把三者混成空 `{}`：
   - 不存在：正常返回调用方给的 default（首次使用、新会话本就没文件）；
   - 内容损坏（JSON 语法错 / 非 UTF-8 编码；容忍 UTF-8 BOM）：第一次发现某个文件指纹时，
     把原字节原子复制到同目录 `<文件名>.corrupt-<毫秒>.bak` 留底并打 error 日志，
     原文件原地不动、一个字节不改。只读降级（strict=False）返回 default 保持读接口优雅降级，
     严格读（strict=True）与所有写入保护一律抛 StorageCorruptionError；
   - 读盘 OSError（权限/IO 故障，非 FileNotFoundError）：可能是临时故障而非内容坏，
     不隔离、不当空，直接抛 StorageReadError 中止后续写回。
2. 写入硬阻断防「空壳覆盖」：任何整写前先做 check_overwrite_allowed（现场读盘重解析，
   不靠进程内存黑名单——进程重启后同样有效；用户手动修好文件后下次写入自动放行）。
   只有「从备份恢复 / 恢复回滚」在 `corrupt_overwrite_allowed()` 上下文里显式放行，
   且放行前也会先把坏文件原字节留底 `.bak`。
3. fsync 按需开启（backlog 601 与 review-verdicts.md 已拍板口径：不全量加，只对用户明确动作
   ——会话消息、画布保存、备份、模型密钥与配置、恢复日志——开启），避免高频中间态写卡顿。
"""

from contextlib import contextmanager
import contextvars
import json
import logging
import os
from pathlib import Path
import threading
import time
import uuid

logger = logging.getLogger(__name__)


class StorageError(Exception):
    """持久化层可读错误基类：带文件路径与隔离副本位置，供路由统一转 503。"""

    def __init__(self, path: str, detail: str = "", quarantine: str | None = None):
        self.path = str(path)
        self.quarantine = str(quarantine) if quarantine else ""
        self.detail = detail or self.path
        super().__init__(self.detail)


class StorageCorruptionError(StorageError):
    """文件内容损坏（或 UTF-8 编码非法），写入被安全闸拦下、未触碰原文件。"""


class StorageReadError(StorageError):
    """文件存在但读盘失败（非 FileNotFoundError 的 OSError），拒绝盲目覆盖。"""


_CTX_FSYNC = contextvars.ContextVar("phymathia_json_fsync", default=False)
_CTX_ALLOW_CORRUPT = contextvars.ContextVar("phymathia_json_allow_corrupt", default=False)


@contextmanager
def durable_writes():
    """上下文内落盘开启 fsync（ContextVar 随 asyncio.to_thread 自动传入工作线程）。"""
    token = _CTX_FSYNC.set(True)
    try:
        yield
    finally:
        _CTX_FSYNC.reset(token)


@contextmanager
def corrupt_overwrite_allowed():
    """允许覆盖损坏目标（仅限备份恢复与回滚；覆盖前仍会先做 .bak 留底）。"""
    token = _CTX_ALLOW_CORRUPT.set(True)
    try:
        yield
    finally:
        _CTX_ALLOW_CORRUPT.reset(token)


def fsync_enabled() -> bool:
    return bool(_CTX_FSYNC.get())


_STATE_LOCK = threading.Lock()
# abspath -> {"path", "mtimeNs", "size", "quarantine", "detectedAt"}
_CORRUPT_TRACK: dict[str, dict] = {}
_CORRUPT_VERSION = 0  # 每发现一个新损坏指纹递增一次；中间件靠它给降级 GET 也打上告警头


def _key_of(path: Path) -> str:
    return os.path.abspath(str(path))


def corruption_version() -> int:
    with _STATE_LOCK:
        return _CORRUPT_VERSION


def atomic_write_bytes(path, data: bytes, *, fsync: bool = False, mode: int | None = None) -> None:
    """同目录临时文件写满（可选 fsync）后 os.replace 原子替换；失败清理临时文件。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        if mode is not None:
            fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
            handle = os.fdopen(fd, "wb")
        else:
            handle = open(tmp_path, "wb")
        with handle:
            handle.write(data)
            handle.flush()
            if fsync:
                os.fsync(handle.fileno())
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, path)
        if fsync and os.name != "nt":
            # 目录项 fsync 让 rename 本身落盘；部分文件系统不支持目录 fsync，尽力即可
            try:
                dir_fd = os.open(str(path.parent), os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
            except OSError:
                pass
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _parse_bytes(raw: bytes):
    # utf-8-sig 容忍 Windows 记事本保存时加的 BOM；不做 GBK 静默强解（仓库既有口径：
    # 非 UTF-8 字节按损坏处理而不是猜编码解出乱码当正常数据）
    return json.loads(raw.decode("utf-8-sig"))


def _quarantine_bytes(path: Path, raw: bytes) -> str:
    """把损坏原字节原子复制到 .corrupt-<ms>.bak（原文件不动）；同指纹只留一份不刷屏。"""
    global _CORRUPT_VERSION
    key = _key_of(path)
    try:
        st = path.stat()
        mtime_ns, size = st.st_mtime_ns, st.st_size
    except OSError:
        mtime_ns, size = 0, len(raw)

    with _STATE_LOCK:
        tracked = _CORRUPT_TRACK.get(key)
        if (tracked and tracked["mtimeNs"] == mtime_ns and tracked["size"] == size
                and Path(tracked["quarantine"]).is_file()):
            return tracked["quarantine"]

    ms = int(time.time() * 1000)
    while True:
        candidate = path.with_name(f"{path.name}.corrupt-{ms}.bak")
        if not candidate.exists():
            break
        try:
            if candidate.read_bytes() == raw:
                break  # 同一字节已有留底，直接复用
        except OSError:
            pass
        ms += 1

    atomic_write_bytes(candidate, raw, fsync=True)
    info = {
        "path": str(path),
        "mtimeNs": mtime_ns,
        "size": size,
        "quarantine": str(candidate),
        "detectedAt": int(time.time() * 1000),
    }
    with _STATE_LOCK:
        _CORRUPT_TRACK[key] = info
        _CORRUPT_VERSION += 1
    logger.error(
        "JSON 数据文件损坏，已隔离留底并保护原文件不被空壳覆盖：%s → 隔离副本 %s",
        path, candidate,
    )
    return str(candidate)


def _clear_track(path: Path) -> None:
    key = _key_of(path)
    with _STATE_LOCK:
        _CORRUPT_TRACK.pop(key, None)


def read_json_file(path, default, *, strict: bool = False):
    """底层读 JSON：缺失回 default；损坏留底后按 strict 抛错或回 default；IO 错误抛 StorageReadError。"""
    path = Path(path)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        _clear_track(path)
        return default
    except OSError as e:
        logger.error("读取 JSON 数据文件遇到 IO 错误（拒绝按空数据处理）：%s (%s)", path, e)
        raise StorageReadError(str(path), f"读取数据文件失败：{e.strerror or e}") from e

    try:
        data = _parse_bytes(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as e:
        quarantine = _quarantine_bytes(path, raw)
        if strict:
            raise StorageCorruptionError(
                str(path),
                f"数据文件已损坏，已隔离留底并暂停写入保护：{path.name}",
                quarantine=quarantine,
            ) from e
        return default
    _clear_track(path)
    return data


def check_overwrite_allowed(path) -> None:
    """独立整写前的现场保护检查（在调用方路径锁内执行）：目标已损坏且非恢复上下文则抛错。

    总是现场读盘解析而不只信内存表：进程重启后第一次直写同样受保护，外部修好文件后立即可写。
    """
    path = Path(path)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        _clear_track(path)
        return
    except OSError as e:
        raise StorageReadError(str(path), f"写入前校验原文件失败，已取消覆盖：{e.strerror or e}") from e

    try:
        _parse_bytes(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        quarantine = _quarantine_bytes(path, raw)
        if _CTX_ALLOW_CORRUPT.get():
            logger.warning("恢复流程覆盖损坏文件（坏文件原字节已留底 %s）：%s", quarantine, path)
            return
        raise StorageCorruptionError(
            str(path),
            f"数据文件已损坏，为保护数据已暂停写入：{path.name}",
            quarantine=quarantine,
        )
    _clear_track(path)


def is_tracked_corrupt(path) -> bool:
    with _STATE_LOCK:
        return _key_of(Path(path)) in _CORRUPT_TRACK


def list_active_corruptions() -> list[dict]:
    """当前仍处于损坏状态的文件清单（顺带剔除已修好/已删除的过期登记）。"""
    with _STATE_LOCK:
        entries = list(_CORRUPT_TRACK.items())
    active = []
    stale_keys = []
    for key, info in entries:
        p = Path(info["path"])
        try:
            raw = p.read_bytes()
        except FileNotFoundError:
            stale_keys.append(key)
            continue
        except OSError:
            # 读盘失败的坏文件仍列在清单里提醒用户
            active.append(info)
            continue
        try:
            _parse_bytes(raw)
            stale_keys.append(key)
        except (json.JSONDecodeError, UnicodeDecodeError):
            active.append(info)
    if stale_keys:
        with _STATE_LOCK:
            for key in stale_keys:
                _CORRUPT_TRACK.pop(key, None)
    active.sort(key=lambda item: item.get("detectedAt", 0), reverse=True)
    return active
