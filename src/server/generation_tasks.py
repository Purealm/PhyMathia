# ===== 生成任务注册表：服务端持任务＋重接流（484 生成断点续跑，2026-11-19）=====
# 拍板口径（用户 2026-11-19）：生成转服务端后台继续跑完，刷新页面凭 task id 无缝
# 重接流；约 GRACE_CANCEL_SECONDS 无人订阅自动掐上游省 token，帧缓冲保留供迟到
# 重放/结算。与 2026-11-17「不偷偷跑完让你以为在看」不冲突：回来时画布如实显示
# 「后台续跑中」，不是假装在看。
#
# 职责边界：本模块只管「任务的持有、订阅、探活、取消、回收」；上游怎么调、帧怎么
# 记账（usage/苏格拉底状态/wf 统计）全在 models_routes 的 reader 里——本模块不反向
# import models_routes（避免循环），也不认得 OpenAI 帧的语义，缓冲里存的就是逐字
# 原样 SSE 行（透传口径与旧路径一致，前端 _sseContentFrames 的解析零改动）。
import asyncio
import json
import logging
import os
import re
import time

import uvicorn
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from server.request_ctx import _account_id

logger = logging.getLogger("phymathia.generations")

router = APIRouter()

# 前端 crypto.randomUUID() 的形状（hex＋连字符）。消毒失败的 id 不入册——那类请求
# 自动退回旧透传路径，行为与 484 之前逐字节一致。
_GEN_TASK_ID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)

# 宽限自动停（拍板：约 10 分钟没人回来就停）。env 覆盖给真机回归档用
# （verify_generation_resume.mjs 设秒级），生产默认 600。
GRACE_CANCEL_SECONDS = float(os.environ.get("PHYMATHIA_GEN_GRACE_SECONDS", "600"))
# 清扫循环间隔：宽限的判定与 TTL 回收都靠它兜底触发，env 只给真机档调快用
_SWEEP_INTERVAL_SECONDS = float(os.environ.get("PHYMATHIA_GEN_SWEEP_SECONDS", "15"))

# 任务回收：已完成的留 60 分钟（迟到取件），已停/出错的留 30 分钟（够一次
# 「回来发现断了」的探活），注册表总量 64 个（LRU 淘汰最老的已结束任务）。
_DONE_TTL_SECONDS = 3600.0
_DEAD_TTL_SECONDS = 1800.0
_TASK_MAX = 64
# 单任务帧缓冲软上限（字符）：超限按出错收尾防失控上游把内存吃穿。
# 标定（2026-11-22 修静默截断时校准）：缓冲存的是逐字原样 SSE 行，开销≈正文
# 100-250×（单字 delta 帧的 JSON 包裹），且 reasoning_content 帧同样计入——
# 推理型模型 6 万 reasoning token（见 backlog 506 实测）单此一项就 ~12M 字符，
# 旧值 2M 在正常长生成内即触发。8M 覆盖常规正文＋中等 reasoning；真超限走
# 「补错误帧＋[DONE]」的显式报错，不静默截断。
_BUFFER_CHAR_LIMIT = 8_000_000

_tasks = {}  # f"{account}:{task_id}" -> GenerationTask（dict 按插入序，LRU 依此淘汰）
_sweeper_task = None


def normalize_gen_task_id(value) -> str:
    """POST body / URL 路径里的 gen_task_id 消毒：uuid 形状原样返回，其余空串。"""
    if not isinstance(value, str):
        return ""
    value = value.strip()
    return value if _GEN_TASK_ID_RE.fullmatch(value) else ""


class GenerationTask:
    """一次生成在服务端的持有态：帧缓冲＋订阅游标＋状态机。

    帧 = 逐字原样的 SSE 行（含行尾空行）。订阅者从游标 0 起重放再转实时——重放与
    实时走同一份缓冲，原客户端与重接客户端消费同一把尺子，游标制不可能丢帧。
    """

    def __init__(self, task_id: str, account: str,
                 canvas_id: str = "", node_id: str = "", task_kind: str = "content",
                 retry_of: str = ""):
        self.id = task_id
        self.account = account
        self.canvas_id = str(canvas_id or "")
        self.node_id = str(node_id or "")
        self.task_kind = "analysis" if task_kind == "analysis" else "content"
        self.retry_of = str(retry_of or "").strip()
        self.state = "running"  # running | done | error | interrupted
        self.frames = []
        self.chars = 0
        self._partial_parts = []
        self._partial_len = 0
        self.created_at = time.time()
        self.ended_at = None
        self.error_detail = None
        self.buffer_truncated = False
        self.upstream_task = None  # models_routes 的 reader 任务对象，cancel 的刀口
        self._cond = asyncio.Condition()
        self._subscribers = 0
        self._unwatched_since = None  # monotonic；None＝有人订阅（宽限不计时）

    # ---- 生命周期（models_routes 的 reader / 端点调用） ----

    def attach_upstream(self, task) -> None:
        self.upstream_task = task

    def cancel_upstream(self) -> None:
        task = self.upstream_task
        if task is not None and not task.done():
            task.cancel()

    def _record_partial_from_line(self, line: str) -> None:
        """只从 delta.content 攒正文半成品（不碰 reasoning_content）。"""
        if self._partial_len >= 500_000 or not line.startswith("data: "):
            return
        data_str = line[6:].strip()
        if not data_str or data_str == "[DONE]":
            return
        try:
            data = json.loads(data_str)
            if not isinstance(data, dict):
                return
            choices = data.get("choices")
            first = choices[0] if isinstance(choices, list) and choices else None
            delta = first.get("delta") if isinstance(first, dict) else None
            text = delta.get("content") if isinstance(delta, dict) else None
            if isinstance(text, str) and text:
                remaining = 500_000 - self._partial_len
                chunk = text[:remaining]
                self._partial_parts.append(chunk)
                self._partial_len += len(chunk)
        except Exception:
            return

    def extract_partial_text(self) -> str:
        """返回目前为止收到的 delta.content 正文半成品。"""
        return "".join(self._partial_parts)

    async def append_frame(self, line: str) -> bool:
        async with self._cond:
            if self.state != "running":
                return False
            if self.chars + len(line) > _BUFFER_CHAR_LIMIT:
                # 直接收尾：错误帧＋[DONE] 必须在这里就地补——注释原以为 finish 会补，
                # 但 finish 的幂等闸门（state != running 即 return）让 reader 末尾的
                # finish("done") 变 no-op，[DONE] 永远落不了地：订阅端把流末当正常
                # 完成，正文静默截断（2026-11-22 修）。reader 的 finally 照样关上游
                self.state = "error"
                self.error_detail = "帧缓冲超限"
                self.ended_at = time.time()
                self.buffer_truncated = True
                self.frames.append("data: " + json.dumps(
                    {"error": 500, "detail": "生成超出服务端缓冲上限，内容被截断",
                     "code": "stream_buffer_limit", "retryable": True, "state": "error"},
                    ensure_ascii=False) + "\n\n")
                self.frames.append("data: [DONE]\n\n")
                self._cond.notify_all()
                return False
            self.frames.append(line)
            self.chars += len(line)
            self._record_partial_from_line(line)
            self._cond.notify_all()
            return True

    async def finish(self, state: str, error_detail=None) -> None:
        async with self._cond:
            if self.state != "running":
                return
            self.state = state
            self.ended_at = time.time()
            self.error_detail = error_detail
            if state == "interrupted":
                detail = error_detail or "生成已停止（后台任务被取消）"
                self.frames.append("data: " + json.dumps(
                    {"error": 499, "detail": detail, "code": "generation_interrupted",
                     "retryable": True, "state": "interrupted"}, ensure_ascii=False) + "\n\n")
            if not self.frames or self.frames[-1].strip() != "data: [DONE]":
                # 上游没吐 [DONE] 就断（错误/取消的正常断法）：补终帧，订阅端才有明确收口
                self.frames.append("data: [DONE]\n\n")
            self.chars = sum(len(f) for f in self.frames)
            self._cond.notify_all()

    def status(self) -> dict:
        return {
            "id": self.id,
            "state": self.state,
            "chars": self.chars,
            "truncated": self.buffer_truncated,
            "createdAt": self.created_at,
            "endedAt": self.ended_at,
            "error": self.error_detail,
            "canvasId": self.canvas_id,
            "nodeId": self.node_id,
            "kind": self.task_kind,
            "retryOf": self.retry_of,
        }

    # ---- 订阅 ----

    async def subscribe(self):
        """从缓冲 0 号帧起重放再转实时；running 期间逐帧跟随，终态后收尾。

        订阅计数是宽限自动停的依据：归零即开始计时（_unwatched_since），重新
        有人订阅即撤销。生成器被断连取消时 finally 保证计数归位。
        """
        cursor = 0
        self._subscribers += 1
        self._unwatched_since = None
        try:
            while True:
                async with self._cond:
                    while cursor >= len(self.frames) and self.state == "running":
                        await self._cond.wait()
                    batch = self.frames[cursor:]
                    cursor = len(self.frames)
                    state = self.state
                for line in batch:
                    yield line
                if state != "running" and cursor >= len(self.frames):
                    break
        finally:
            self._subscribers = max(0, self._subscribers - 1)
            if self._subscribers == 0 and self.state == "running":
                self._unwatched_since = time.monotonic()


def register_generation_task(task_id: str, account: str,
                             canvas_id: str = "", node_id: str = "",
                             task_kind: str = "content",
                             retry_of: str = ""):
    """登记新任务；返回 None 表示「别转任务路」——id 非法或同 id 活任务已存在，
    调用方（models_routes）自动退回旧透传路径。已结束的同 id 请求顶掉旧壳。"""
    global _sweeper_task
    if not task_id:
        return None
    key = f"{account}:{task_id}"
    existing = _tasks.get(key)
    if existing is not None:
        if existing.state == "running":
            return None
        del _tasks[key]
    task = GenerationTask(
        task_id, account,
        canvas_id=canvas_id, node_id=node_id, task_kind=task_kind,
        retry_of=retry_of,
    )
    _tasks[key] = task
    if _sweeper_task is None or _sweeper_task.done():
        async def _sweep_loop():
            while True:
                await asyncio.sleep(_SWEEP_INTERVAL_SECONDS)
                try:
                    _sweep_once()
                except Exception as e:  # 清扫只是兜底，别让它把循环带死
                    logger.warning(f"generation sweep error: {e}")
        _sweeper_task = asyncio.create_task(_sweep_loop())
    _sweep_once()
    return task


def get_generation_task(account: str, task_id: str):
    if not task_id:
        return None
    return _tasks.get(f"{account}:{task_id}")


def _persist_task_partial_sync(task: GenerationTask, partial: str) -> bool:
    """把在途任务已收到的半成品落进对应 (account, canvas_id, node_id) 的草稿版本。"""
    if not (task.account and task.canvas_id and task.node_id and partial.strip()):
        return False
    from server import accounts, storage, trash

    paths = accounts.resolve_paths(task.account)
    if task.canvas_id in trash.tombstone_read(paths):
        return False

    wrote = False
    now_ms = int(time.time() * 1000)

    def _updater(current):
        nonlocal wrote
        if not isinstance(current, dict):
            return None
        nodes = current.get("customNodes")
        if not isinstance(nodes, list):
            return None
        target = None
        for node in nodes:
            if isinstance(node, dict) and str(node.get("id") or "") == task.node_id:
                target = node
                break
        if target is None:
            return None
        updated = dict(current)
        next_nodes = list(nodes)
        idx = next_nodes.index(target)
        node_copy = dict(target)
        if task.task_kind == "analysis":
            existing_analysis = str(node_copy.get("analysis") or "")
            if len(partial) >= len(existing_analysis):
                node_copy["analysis"] = partial
            node_copy["busy"] = False
            node_copy["status"] = "interrupted"
        else:
            existing_content = str(node_copy.get("content") or "")
            if len(partial) >= len(existing_content):
                node_copy["content"] = partial
            versions = list(node_copy.get("versions")) if isinstance(node_copy.get("versions"), list) else []
            if not versions or str((versions[-1] or {}).get("content") or "") != partial:
                versions.append({
                    "content": partial,
                    "at": now_ms,
                    "interrupted": True,
                    "humanDone": bool(node_copy.get("humanDone")),
                })
            node_copy["versions"] = versions
            node_copy["activeVersion"] = len(versions) - 1
            node_copy["busy"] = False
            node_copy["status"] = "interrupted"
        next_nodes[idx] = node_copy
        updated["customNodes"] = next_nodes
        updated["updatedAt"] = max(int(current.get("updatedAt") or 0), now_ms)
        wrote = True
        return updated

    storage.kv_mutate(f"graph:{task.canvas_id}", _updater, account=task.account)
    return wrote


async def flush_inflight(timeout: float = 3.0) -> dict:
    """优雅停机（L5-08）：硬上限 timeout 秒内取消在途任务并落盘半成品草稿。

    可幂等重复调用：已终态的任务不会再落盘。
    """
    running = [t for t in list(_tasks.values()) if t.state == "running"]
    if not running:
        return {"flushed": 0, "cancelled": 0, "timedOut": False}

    flushed = 0
    cancelled = 0
    timed_out = False

    async def _do_flush():
        nonlocal flushed, cancelled
        for task in running:
            task.cancel_upstream()
            cancelled += 1
            partial = task.extract_partial_text()
            await task.finish("interrupted", "服务正在退出，已保留已生成内容")
            if partial.strip() and task.canvas_id and task.node_id:
                try:
                    ok = await asyncio.to_thread(_persist_task_partial_sync, task, partial)
                    if ok:
                        flushed += 1
                except Exception as e:
                    logger.warning(f"flush_inflight persist failed for {task.id}: {e}")

    try:
        await asyncio.wait_for(_do_flush(), timeout=max(0.05, float(timeout)))
    except asyncio.TimeoutError:
        timed_out = True
        logger.warning(f"flush_inflight hit {timeout}s budget (flushed={flushed}, cancelled={cancelled})")
    return {"flushed": flushed, "cancelled": cancelled, "timedOut": timed_out}


class PhyMathiaServer(uvicorn.Server):
    """L5-08：覆盖 uvicorn Server.shutdown()，在等待在途 SSE/HTTP 任务之前先触发
    3s 硬上限落盘并取消在途生成——否则 timeout_graceful_shutdown 默认 None 会让
    lifespan.shutdown 永远被长流挡住。

    放在可导入模块而非 ``__main__``：``--reload`` 的 spawn 子进程要反序列化这个类，
    目标类必须可按模块路径导入，才能让热重载也走同一预落盘 shutdown。
    """

    async def shutdown(self, sockets=None):
        try:
            res = await flush_inflight(timeout=3.0)
            if res.get("cancelled") or res.get("flushed"):
                logger.info(
                    "graceful shutdown flushed %s in-flight generation(s), cancelled %s (timedOut=%s)",
                    res.get("flushed", 0), res.get("cancelled", 0), res.get("timedOut", False),
                )
        except Exception as e:  # noqa: BLE001
            logger.warning(f"graceful shutdown flush failed: {e}")
        return await super().shutdown(sockets=sockets)


def sweep_stale_busy_graphs(account: str) -> int:
    """启动时清扫遗留的假忙碌节点（进程刚起，内存中没有任何运行中任务）。"""
    from server import accounts, json_io, storage

    swept = 0
    now_ms = int(time.time() * 1000)
    paths = accounts.resolve_paths(account)
    try:
        layer_paths = storage._kv_layer_paths(account)
    except Exception:
        return 0

    seen_keys = set()
    for path in layer_paths:
        if paths.kv_meta_dir and path.parent == paths.kv_meta_dir:
            continue
        if not path.exists():
            continue
        try:
            data = json_io.read_json_file(path, {})
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        for key in list(data.keys()):
            if not key.startswith("graph:") or key in seen_keys:
                continue
            sid = key[len("graph:"):]
            if not sid:
                continue
            seen_keys.add(key)

            def _heal(current):
                nonlocal swept
                if not isinstance(current, dict):
                    return None
                nodes = current.get("customNodes")
                if not isinstance(nodes, list):
                    return None
                changed = False
                next_nodes = []
                for node in nodes:
                    if isinstance(node, dict) and (node.get("busy") or node.get("status") == "running"):
                        nc = dict(node)
                        nc["busy"] = False
                        nc["status"] = "interrupted"
                        next_nodes.append(nc)
                        changed = True
                        swept += 1
                    else:
                        next_nodes.append(node)
                if not changed:
                    return None
                updated = dict(current)
                updated["customNodes"] = next_nodes
                updated["updatedAt"] = max(int(current.get("updatedAt") or 0), now_ms)
                return updated

            try:
                storage.kv_mutate(key, _heal, account=account)
            except Exception as e:
                logger.warning(f"stale busy sweep failed for {key} ({account}): {e}")
    return swept


def _sweep_once() -> None:
    """宽限掐上游＋TTL 回收＋LRU 限容。懒触发（注册/清扫循环），不动 lifespan。"""
    now_mono = time.monotonic()
    now = time.time()
    for key, task in list(_tasks.items()):
        if task.state == "running":
            if task._subscribers <= 0 and task._unwatched_since is None:
                # 没有订阅者却从没记过「无人」时刻（reader 起飞后从未有人接上，
                # 或订阅计数被异常路径漏清）：从现在起算宽限
                task._unwatched_since = now_mono
            if (task._subscribers <= 0 and task._unwatched_since is not None
                    and now_mono - task._unwatched_since >= GRACE_CANCEL_SECONDS):
                logger.info(f"generation task {task.id}: 宽限到点无人回来，掐上游（缓冲保留）")
                task.cancel_upstream()  # reader 捕 CancelledError → finish("interrupted")
        elif task.ended_at is not None:
            ttl = _DONE_TTL_SECONDS if task.state == "done" else _DEAD_TTL_SECONDS
            if now - task.ended_at > ttl:
                del _tasks[key]
    finished = [k for k, t in _tasks.items() if t.state != "running"]
    while len(_tasks) > _TASK_MAX and finished:
        del _tasks[finished.pop(0)]


# ===== 端点：探活 / 重接流 / 取消 =====

@router.get("/api/generations/{task_id}")
async def api_generation_status(task_id: str, request: Request):
    account = _account_id(request)
    task = get_generation_task(account, normalize_gen_task_id(task_id))
    if task is None:
        raise HTTPException(status_code=404, detail="generation not found")
    return task.status()


@router.get("/api/generations/{task_id}/stream")
async def api_generation_stream(task_id: str, request: Request):
    """重接流：先逐帧重放缓冲（原客户端已见过的内容也在内），再转实时跟随。
    线上形状与 /api/models/chat 的 SSE 完全一致，前端 _sseContentFrames 零改动。"""
    account = _account_id(request)
    task = get_generation_task(account, normalize_gen_task_id(task_id))
    if task is None:
        raise HTTPException(status_code=404, detail="generation not found")
    return StreamingResponse(task.subscribe(), media_type="text/event-stream")


@router.delete("/api/generations/{task_id}")
async def api_generation_cancel(task_id: str, request: Request):
    """取消后台任务（停止生成必须补的这刀：订阅断开≠取消）。fire-and-forget，
    任务不在了回 missing 而不是 404——前端不停留、不看结果。"""
    account = _account_id(request)
    task = get_generation_task(account, normalize_gen_task_id(task_id))
    if task is None:
        return {"state": "missing"}
    if task.state == "running":
        task.cancel_upstream()
        return {"state": "cancelling"}
    return {"state": task.state}
