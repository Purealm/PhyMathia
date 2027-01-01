"""上下文预览（T291 保留路由本体；Q5-P/A-3：内部统一走 build_package(purpose='preview')）。

预览＝实发、纯打包零写盘、零模型请求；POST 接收与 `/api/models/chat` 实发相同的任务单 JSON，
旧 GET query 参数过渡期兼容，两者账号均经统一 `resolve_request_account` 严格解析。
"""
import json

from fastapi import APIRouter, HTTPException, Request

from . import model_auth, package_builder, package_policy
from .config import DEFAULT_LEVEL, DEFAULT_STYLE
from .package_policy import MODULE_LABELS
from .request_ctx import enforce_retired_linear_chat_gate, has_canvas_anchor, resolve_request_account

router = APIRouter(prefix="/api/context", tags=["context-preview"])


def _resolve_preview_model_name(account: str, body: dict, query_model_name: str, task_order: dict) -> str:
    m = str(task_order.get("model") or task_order.get("model_name") or body.get("model") or query_model_name or "")
    cfg_id = str(task_order.get("model_config_id") or task_order.get("modelConfigId")
                 or body.get("model_config_id") or "")
    if cfg_id:
        try:
            entry = next((x for x in model_auth.read_models_entries(account)
                          if str(x.get("id") or "") == cfg_id), None)
            if entry and entry.get("model"):
                m = str(entry["model"])
        except Exception:
            pass
    return m


@router.get("/preview")
@router.post("/preview")
async def preview_context(
    request: Request,
    session_id: str = "",
    prompt: str = "",
    level: str = DEFAULT_LEVEL,
    style: str = DEFAULT_STYLE,
    custom_style: str = "",
    quick: int = 0,
    branch_id: str = "",
    source_module: str = "",
    parent_id: str = "",
    graph_path: str = "",
    workflow: int = 0,
    node_kind: str = "",
    viz_spec: int = 0,
    model_name: str = "",
    device_id: str = "",
):
    """返回与实发同一打包台产出的消息列表、预算统计与 manifest（零副作用）。"""
    body = {}
    if request.method == "POST":
        raw = await request.body()
        if raw and raw.strip():
            try:
                parsed = json.loads(raw)
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
                raise HTTPException(status_code=400, detail="Invalid JSON")
            if not isinstance(parsed, dict):
                raise HTTPException(status_code=400, detail="JSON object expected")
            body = parsed

    account = resolve_request_account(request, body)

    # 新任务单：与实发完全相同的 JSON，走同一 build_package
    has_task_order = (
        isinstance(body.get("task_order"), dict)
        or body.get("contract_version") is not None
        or body.get("task_kind") is not None
        or body.get("taskKind") is not None
    )
    if has_task_order:
        raw_order = body.get("task_order") if isinstance(body.get("task_order"), dict) else body
        task_order = dict(raw_order)
        # 补齐顶层传输/模型字段（与 api_models_chat 合并口径一致）
        for key in ("model", "model_config_id", "modelConfigId", "context_window", "images", "sourceImages", "source_images"):
            if key not in task_order and key in body:
                task_order[key] = body[key]
        task_order["model"] = _resolve_preview_model_name(account, body, model_name, task_order)
        try:
            return package_builder.build_package(task_order, account, purpose="preview")
        except package_policy.PackagePolicyError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message)

    # 旧 query/POST 字段兼容：POST 若传了对应 body 字段则覆盖 query 默认值
    if request.method == "POST" and body:
        for k in ("session_id", "prompt", "level", "style", "custom_style", "branch_id",
                  "source_module", "parent_id", "graph_path", "model_name"):
            if k in body and isinstance(body[k], str):
                if k == "session_id":
                    session_id = body[k]
                elif k == "prompt":
                    prompt = body[k]
                elif k == "level":
                    level = body[k]
                elif k == "style":
                    style = body[k]
                elif k == "custom_style":
                    custom_style = body[k]
                elif k == "branch_id":
                    branch_id = body[k]
                elif k == "source_module":
                    source_module = body[k]
                elif k == "parent_id":
                    parent_id = body[k]
                elif k == "graph_path":
                    graph_path = body[k]
                elif k == "model_name":
                    model_name = body[k]
        if "workflow" in body:
            workflow = 1 if body["workflow"] else 0
        if "node_kind" in body and isinstance(body["node_kind"], str):
            node_kind = body["node_kind"]
        if "viz_spec" in body:
            viz_spec = 1 if body["viz_spec"] else 0
        if "quick" in body:
            quick = 1 if body["quick"] else 0
    # 形状守卫（A-2.5：先形状校验再判门禁，与 /api/models/chat 同口径）
    if isinstance(graph_path, list):
        graph_path_list_in = graph_path
        graph_path = json.dumps(graph_path_list_in, ensure_ascii=False)
    elif graph_path is not None and not isinstance(graph_path, str):
        raise HTTPException(status_code=400, detail="graph_path must be a list")
    if "workflow_context" in body and body["workflow_context"] is not None and not isinstance(body["workflow_context"], dict):
        raise HTTPException(status_code=400, detail="workflow_context must be an object")

    # 旧 GET query 兼容：保留 T231/#544 形状守卫与 L5-39 锚/410 门禁同构口径
    if graph_path:
        try:
            graph_path_list = json.loads(graph_path)
        except Exception:
            raise HTTPException(status_code=400, detail="graph_path must be valid JSON")
    else:
        graph_path_list = []
    if graph_path and not isinstance(graph_path_list, list):
        raise HTTPException(status_code=400, detail="graph_path must be a list")
    for item in graph_path_list:
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="each item of graph_path must be an object")

    workflow_anchor = {"target": {"kind": node_kind, "module": source_module}} if workflow else None
    enforce_retired_linear_chat_gate(
        quick=bool(quick),
        unanchored_prompt=bool(prompt) and not has_canvas_anchor({
            "branch_id": branch_id,
            "graph_path": graph_path_list,
            "workflow_context": workflow_anchor,
        }),
        workflow_field="workflow",
    )
    target_module = source_module or (node_kind if node_kind == "viz" else "")
    if workflow:
        task_order = {
            "task_kind": "card_generate",
            "canvas_id": session_id or "preview",
            "node_id": "preview-target",
            "preview_target": {
                "kind": node_kind or "module",
                "module": target_module,
                "label": MODULE_LABELS.get(target_module, target_module or "节点"),
            },
            "level": level, "style": style, "custom_style": custom_style,
            "viz_spec": bool(viz_spec), "use_prior_knowledge": False, "use_profile": False,
            "model": _resolve_preview_model_name(account, body, model_name, {}),
        }
        # 旧 GET 的 prompt 作为用户补充要求注入预览（不伪造第二份上游）
        if prompt:
            task_order["intent"] = "preview_note"
    else:
        task_order = {
            "task_kind": "branch_explore",
            "legacy_prompt": prompt,
            "session_id": session_id,
            "branch_id": branch_id,
            "source_module": source_module,
            "parent_id": parent_id,
            "graph_path": graph_path_list,
            "level": level, "style": style, "custom_style": custom_style,
            "viz_spec": bool(viz_spec), "use_profile": False,
            "model": _resolve_preview_model_name(account, body, model_name, {}),
        }
    try:
        return package_builder.build_package(task_order, account, purpose="preview")
    except package_policy.PackagePolicyError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message)
