"""事件解释副基座纯只读 HTTP 路由（前缀 /api/event-attribution，仅 GET，默认 OFF）。

安全边界：
- OFF 前置门由自定义 APIRoute.get_route_handler 在 FastAPI solve_dependencies/Query 校验之前执行，
  保证 OFF 态即使缺参或参数非法也先返回 404（/health 返回 disabled）且 0 开库、0 读盘。
- ON 态查询参数强类型化为 boolean / integer(1..500) / string，OpenAPI 同步生成精确 schema；
  每次 ON 请求必过库外 5 锚点 verify_integrity，失败统一 503 固定 detail（0 路径泄露）。
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable, Coroutine, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict

from app.config import settings
from app.services.event_attribution import (
    ADAPTER_BY_NAME,
    REASON_GROUPS,
    SCHEMA_VERSION,
    EventIntegrityError,
    canonical_iso,
    open_verified_readonly_db,
    parse_iso8601_tz,
    query_budget_audits_verified,
    query_exclusions_verified,
    validate_safe_regular_file,
)

_INTEGRITY_DETAIL = "event_attribution_integrity_unavailable"


class EventAttributionHealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    status: str
    schema_version: str | None = None
    integrity_verified: bool | None = None
    latest_chain_sequence: int | None = None


class EventAttributionEventsResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    items: list[dict[str, Any]]
    count: int


class EventAttributionExclusionsResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    items: list[dict[str, Any]]
    count: int


class EventAttributionAuditResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    items: list[dict[str, Any]]
    count: int


class _OffGateFirstAPIRoute(APIRoute):
    """在 solve_dependencies（Query 参数解析校验与 Depends）之前先跑 OFF 门，确保 OFF 优先 404。"""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        inner = super().get_route_handler()
        is_health = self.path.endswith("/health")

        async def guarded_handler(request: Request) -> Response:
            if not _enabled():
                if is_health:
                    return JSONResponse({"enabled": False, "status": "disabled"})
                raise HTTPException(status_code=404, detail="Not Found")
            resp: Response = await inner(request)
            return resp

        return guarded_handler


router = APIRouter(
    prefix="/api/event-attribution",
    tags=["event-attribution"],
    route_class=_OffGateFirstAPIRoute,
)


def _enabled() -> bool:
    val = getattr(settings, "event_attribution_v1_enabled", False)
    return type(val) is bool and val is True


def _checked_regular_file(raw_cfg: str | Path) -> Path:
    """共享常规文件与逐级父目录符号链接校验（抛 EventIntegrityError 由路由映射 503）。"""
    return validate_safe_regular_file(raw_cfg)


def _configured_paths() -> tuple[Path, Path]:
    db_p = _checked_regular_file(getattr(settings, "event_attribution_db_path", ""))
    anc_p = _checked_regular_file(getattr(settings, "event_attribution_anchors_path", ""))
    return db_p, anc_p


def _checked_cutoff(value: str | None, *, required: bool) -> str | None:
    if value is None or value == "":
        if required:
            raise ValueError("decision_cutoff required")
        return None
    return canonical_iso(parse_iso8601_tz(value, "decision_cutoff"))


@contextmanager
def _map_service_errors() -> Iterator[None]:
    try:
        yield
    except EventIntegrityError:
        raise HTTPException(status_code=503, detail=_INTEGRITY_DETAIL) from None
    except ValueError:
        raise HTTPException(status_code=422, detail="invalid_event_attribution_query_parameter") from None
    except (sqlite3.Error, OSError):
        raise HTTPException(status_code=503, detail=_INTEGRITY_DETAIL) from None


@router.get("/health", response_model=EventAttributionHealthResponse, response_model_exclude_none=True)
def health() -> EventAttributionHealthResponse:
    # OFF 通常已被 _OffGateFirstAPIRoute 前置短路；此处保留防御性门控
    if not _enabled():
        return EventAttributionHealthResponse(enabled=False, status="disabled")
    with _map_service_errors():
        db_p, anc_p = _configured_paths()
        with open_verified_readonly_db(db_p, anc_p) as conn:
            head = conn.execute("SELECT chain_sequence FROM event_records ORDER BY chain_sequence DESC LIMIT 1").fetchone()
            seq = int(head[0]) if head else 0
        return EventAttributionHealthResponse(
            enabled=True,
            status="ok",
            schema_version=SCHEMA_VERSION,
            integrity_verified=True,
            latest_chain_sequence=seq,
        )


@router.get("/events", response_model=EventAttributionEventsResponse, response_model_exclude_none=True)
def list_events(
    decision_cutoff: Annotated[str, Query(min_length=1)],
    as_of: str | None = None,
    entity_id: str | None = None,
    symbol: str | None = None,
    adapter: str = "news_hub",
    include_ambiguous: bool = False,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
) -> EventAttributionEventsResponse:
    with _map_service_errors():
        cutoff_iso = _checked_cutoff(decision_cutoff, required=True)
        if adapter not in ADAPTER_BY_NAME:
            raise ValueError("invalid adapter")
        if symbol is not None and (len(symbol) != 6 or not symbol.isdigit()):
            raise ValueError("invalid symbol")
        db_p, anc_p = _configured_paths()
        adapter_obj = ADAPTER_BY_NAME[adapter](db_p, anc_p)
        items = adapter_obj.query(
            decision_cutoff=cutoff_iso,
            include_ambiguous=include_ambiguous,
            as_of=as_of,
            canonical_entity_id=entity_id,
            symbol=symbol,
            limit=limit,
        )
        return EventAttributionEventsResponse(enabled=True, items=items, count=len(items))


@router.get("/exclusions", response_model=EventAttributionExclusionsResponse, response_model_exclude_none=True)
def list_exclusions(
    decision_cutoff: Annotated[str, Query(min_length=1)],
    as_of: str | None = None,
    subject_entity_id: str | None = None,
    reason_group: str | None = None,
    include_revoked: bool = False,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> EventAttributionExclusionsResponse:
    with _map_service_errors():
        cutoff_iso = _checked_cutoff(decision_cutoff, required=True)
        if reason_group is not None and reason_group not in REASON_GROUPS:
            raise ValueError("invalid reason_group")
        db_p, anc_p = _configured_paths()
        items = query_exclusions_verified(
            db_p,
            anc_p,
            decision_cutoff=cutoff_iso,
            as_of=as_of,
            subject_entity_id=subject_entity_id,
            reason_group=reason_group,
            include_revoked=include_revoked,
            limit=limit,
        )
        return EventAttributionExclusionsResponse(enabled=True, items=items, count=len(items))


@router.get("/audit", response_model=EventAttributionAuditResponse, response_model_exclude_none=True)
def list_audit(
    decision_cutoff: str | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> EventAttributionAuditResponse:
    with _map_service_errors():
        cutoff_iso = _checked_cutoff(decision_cutoff, required=False)
        db_p, anc_p = _configured_paths()
        items = query_budget_audits_verified(db_p, anc_p, decision_cutoff=cutoff_iso, limit=limit)
        for it in items:
            if it["tier0_holdings_included"] is not False:
                raise EventIntegrityError("TIER0_ASSERT_FAILED")
        return EventAttributionAuditResponse(enabled=True, items=items, count=len(items))
