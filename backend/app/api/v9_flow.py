"""V9 I-1 观察计划与事件证据引用独立路由（前缀 /api/v9-flow，默认 OFF）。

- OFF 时全部端点统一返回 disabled 响应，0 建库、0 建表、0 写盘、0 后台任务。
- 与 /lots（实盘批次）和 /paper（模拟盘）物理隔离，绝不读写或替代二者。
- 人工显式确认/沿用/保存引用；绝不自动生效、自动下单或推送。
"""
from __future__ import annotations

import json
import threading
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from app.config import settings
from app.market_time import CN_TZ
from app.services import alert_store
from app.services.v9_flow_evidence import resolve_evidence_ref, resolve_review
from app.services.v9_watch_plan_store import (
    ConflictError,
    WatchPlanStore,
    dumps_safe,
)

router = APIRouter(prefix="/api/v9-flow", tags=["v9-flow"])

_RUNTIME: dict[str, WatchPlanStore] = {}
_RUNTIME_LOCK = threading.Lock()


def _enabled() -> bool:
    return bool(getattr(settings, "v9_watch_plan_enabled", False))


def _disabled_response(endpoint: str) -> dict[str, Any]:
    message = "V9 观察计划与证据引用未启用（v9_watch_plan_enabled=false）"
    return {
        "enabled": False,
        "status": "disabled",
        "endpoint": endpoint,
        "source": "v9_flow",
        "message": message,
        "reason": message,
        "readonly": True,
        "no_push": True,
        "flags": {"v9_watch_plan_enabled": False, "default_off": True},
    }


def _data_dir(request: Request) -> Any:
    repo = getattr(request.app.state, "repo", None)
    store = getattr(repo, "store", None)
    data_dir = getattr(store, "data_dir", None)
    if data_dir is None:
        data_dir = getattr(request.app.state, "data_dir", None)
    if data_dir is None:
        data_dir = settings.data_dir
    return data_dir


def _store(request: Request) -> WatchPlanStore:
    """仅启用时调用；实例化不触盘，首次写入才建库建表。"""
    key = str(_data_dir(request))
    with _RUNTIME_LOCK:
        st = _RUNTIME.get(key)
        if st is None:
            st = WatchPlanStore(_data_dir(request))
            _RUNTIME[key] = st
        return st


def close_runtime(data_dir: str | None = None) -> None:
    with _RUNTIME_LOCK:
        if data_dir is None:
            _RUNTIME.clear()
        else:
            _RUNTIME.pop(str(data_dir), None)


def _parse_body(request: Request, body: dict[str, Any] | None) -> dict[str, Any]:
    """拒收非有限浮点/NaN 载荷与非法 JSON，返回严格有限值 dict。"""
    if body is None:
        raise HTTPException(status_code=422, detail="请求体不能为空")
    try:
        raw = dumps_safe(body)
        parsed = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=f"非法 JSON 载荷: {exc}") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=422, detail="请求体必须为对象")
    return parsed


def _map_error(exc: Exception) -> HTTPException:
    if isinstance(exc, ConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=422, detail=str(exc))
    raise exc


def _current_rules(request: Request) -> dict[str, dict[str, Any]]:
    """只读提取当前监控规则（不改写任何规则文件/状态）。"""
    engine = getattr(request.app.state, "monitor_engine", None)
    if engine is None:
        return {}
    rules = getattr(engine, "_rules", None)
    return dict(rules) if isinstance(rules, dict) else {}


def _now_ms() -> int:
    from datetime import datetime

    return int(datetime.now(CN_TZ).timestamp() * 1000)


@router.get("/health")
def health(request: Request) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/health")
    st = _store(request)
    return {
        "enabled": True,
        "status": "ok",
        "endpoint": "/api/v9-flow/health",
        "source": "v9_flow",
        "schema_version": "watch_plan_v1",
        "db_path": str(st.path),
        "db_exists": st.path.exists(),
        "alert_retention": {"days": alert_store.MAX_DAYS, "max_records": alert_store.MAX_RECORDS},
        "readonly": True,
        "no_push": True,
        "isolated_from": ["/api/lots", "/api/paper"],
    }


@router.post("/plans")
def create_plan(request: Request, body: dict[str, Any] | None = None) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/plans")
    payload = _parse_body(request, body)
    try:
        plan = _store(request).create_draft(payload)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plan": plan}


@router.get("/plans")
def list_plans(
    request: Request,
    plan_id: str | None = Query(None),
    trade_date: str | None = Query(None),
) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/plans")
    try:
        plans = _store(request).list_plans(plan_id=plan_id, trade_date=trade_date)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plans": plans}


@router.get("/plans/{plan_id}")
def get_plan(request: Request, plan_id: str) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/plans/{plan_id}")
    try:
        plans = _store(request).get_plan(plan_id)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plan_id": plan_id, "versions": plans}


@router.post("/plans/{plan_id}/versions/{plan_version}/confirm")
def confirm_plan(request: Request, plan_id: str, plan_version: int) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/plans/{plan_id}/versions/{plan_version}/confirm")
    try:
        plan = _store(request).confirm(plan_id, plan_version)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plan": plan}


@router.get("/active")
def active(request: Request, trade_date: str | None = Query(None)) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/active")
    try:
        if trade_date is None:
            raise ValueError("trade_date 不能为空")
        from datetime import date

        try:
            parsed = date.fromisoformat(trade_date.strip())
        except ValueError as exc:
            raise ValueError("trade_date 必须为 YYYY-MM-DD") from exc
        if parsed.isoformat() != trade_date.strip():
            raise ValueError("trade_date 必须为规范 YYYY-MM-DD")
        plans = _store(request).active(trade_date)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "trade_date": trade_date, "active_plans": plans}


@router.post("/carry-over")
def carry_over(request: Request, body: dict[str, Any] | None = None) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/carry-over")
    payload = _parse_body(request, body)
    source_id = payload.get("source_plan_id")
    source_version = payload.get("source_plan_version")
    next_date = payload.get("next_trade_date")
    try:
        if isinstance(source_version, bool) or not isinstance(source_version, int) or source_version < 1:
            raise ValueError("source_plan_version 必须为正整数")
        versions = _store(request).get_plan(str(source_id or ""))
        source = next((p for p in versions if p["plan_version"] == source_version), None)
        if source is None:
            raise KeyError("来源计划版本不存在")
        if source["status"] != "confirmed":
            raise ValueError("仅 confirmed 来源计划可显式沿用")
        nd = str(next_date or "").strip()
        try:
            from datetime import date

            parsed_nd = date.fromisoformat(nd)
        except ValueError as exc:
            raise ValueError("next_trade_date 必须为 YYYY-MM-DD") from exc
        if parsed_nd.isoformat() != nd:
            raise ValueError("next_trade_date 必须为规范 YYYY-MM-DD")
        if nd <= source["effective_trade_date"]:
            raise ValueError("next_trade_date 必须晚于来源 effective_trade_date")
        existing = [
            p for p in versions
            if p.get("carried_from_plan_id") == source["plan_id"]
            and p.get("carried_from_version") == source_version
            and p["effective_trade_date"] == nd
            and p["status"] == "draft"
        ]
        if existing:
            return {"enabled": True, "status": "ok", "plan": existing[-1], "idempotent": True}
        draft_payload = {
            "plan_id": source["plan_id"],
            "effective_trade_date": nd,
            "source_as_of": source.get("source_as_of"),
            "source_page": source.get("source_page"),
            "source_strategy": source.get("source_strategy"),
            "source_snapshot_hash": source.get("source_snapshot_hash"),
            "share_asof_mode": source.get("share_asof_mode"),
            "carried_from_plan_id": source["plan_id"],
            "carried_from_version": source_version,
            "symbols": source["symbols"],
            "frozen_context": source.get("frozen_context") or {},
        }
        plan = _store(request).create_draft(draft_payload)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plan": plan, "idempotent": False}


@router.post("/evidence/resolve")
def resolve_ref(request: Request, body: dict[str, Any] | None = None) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/evidence/resolve")
    payload = _parse_body(request, body)
    try:
        resolved = resolve_evidence_ref(
            _data_dir(request),
            payload,
            current_rules=_current_rules(request),
            now_ms=_now_ms(),
        )
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "resolution": resolved}


@router.post("/reviews")
def save_review(request: Request, body: dict[str, Any] | None = None) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews")
    payload = _parse_body(request, body)
    try:
        review = _store(request).save_review(payload)
        resolved = resolve_review(
            _data_dir(request),
            review,
            current_rules=_current_rules(request),
            now_ms=_now_ms(),
        )
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "review": resolved}


@router.get("/reviews/{review_date}")
def get_review(request: Request, review_date: str) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews/{review_date}")
    try:
        review = _store(request).get_review(review_date)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    if review is None:
        raise HTTPException(status_code=404, detail="该复盘日引用清单不存在")
    resolved = resolve_review(
        _data_dir(request),
        review,
        current_rules=_current_rules(request),
        now_ms=_now_ms(),
    )
    return {"enabled": True, "status": "ok", "review": resolved}
