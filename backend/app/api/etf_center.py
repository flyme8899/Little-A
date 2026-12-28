"""V9-S3a ETF 中心日频版独立只读路由（/api/etf-center）。"""
from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request

from app.services import etf_center

router = APIRouter(prefix="/api/etf-center", tags=["etf-center"])

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ETF_CODE_RE = re.compile(r"^\d{6}$")


def _data_dir(request: Request):
    repo = getattr(request.app.state, "repo", None)
    store = getattr(repo, "store", None)
    return etf_center._data_dir(getattr(store, "data_dir", None))


def _validated_date(value: str | None) -> str | None:
    if value is None:
        return None
    if not _DATE_RE.fullmatch(value):
        raise HTTPException(status_code=422, detail="trade_date must be YYYY-MM-DD")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="trade_date is not a valid calendar date") from exc
    return value


@router.get("/ranking")
def ranking(
    request: Request,
    trade_date: Annotated[str | None, Query()] = None,
    sort_by: Annotated[str, Query()] = "amount",
    order: Annotated[str, Query()] = "desc",
    category: Annotated[str | None, Query()] = None,
    q: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    day = _validated_date(trade_date)
    if sort_by not in etf_center._SORT_FIELDS:
        raise HTTPException(status_code=422, detail="invalid sort_by")
    if order not in ("desc", "asc"):
        raise HTTPException(status_code=422, detail="invalid order")
    return etf_center.ranking(
        root=_data_dir(request), trade_date=day, sort_by=sort_by, order=order,
        category=category, q=q, limit=limit, offset=offset,
    )


@router.get("/hot")
def hot(
    request: Request,
    trade_date: Annotated[str | None, Query()] = None,
    window_days: Annotated[int, Query(ge=5, le=60)] = 20,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
) -> dict:
    day = _validated_date(trade_date)
    return etf_center.hot(
        root=_data_dir(request), trade_date=day, window_days=window_days, limit=limit,
    )


def _parse_symbols(raw: str) -> list[str]:
    parts = [item.strip().upper() for item in raw.split(",") if item.strip()]
    out: list[str] = []
    for item in parts:
        code = item.split(".")[0] if "." in item else item
        if not _ETF_CODE_RE.fullmatch(code):
            raise HTTPException(status_code=400, detail="invalid ETF symbol")
        if code in out:
            raise HTTPException(status_code=400, detail="duplicate ETF symbol")
        out.append(code)
    if not 2 <= len(out) <= 8:
        raise HTTPException(status_code=400, detail="symbols must contain 2..8 unique ETF codes")
    return out


def _parse_weights(raw: str | None, count: int) -> list[float] | None:
    if raw is None:
        return None
    parts = [item.strip() for item in raw.split(",")]
    if len(parts) != count:
        raise HTTPException(status_code=400, detail="weights count must match unique symbols")
    out: list[float] = []
    for part in parts:
        try:
            value = float(part)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid weight") from exc
        if value <= 0 or not math_isfinite(value):
            raise HTTPException(status_code=400, detail="weights must be positive finite numbers")
        out.append(value)
    return out


def math_isfinite(value: float) -> bool:
    import math
    return math.isfinite(value)


@router.get("/compare")
def compare(
    request: Request,
    symbols: Annotated[str, Query()],
    weights: Annotated[str | None, Query()] = None,
    days: Annotated[int, Query(ge=5, le=250)] = 60,
) -> dict:
    codes = _parse_symbols(symbols)
    parsed_weights = _parse_weights(weights, len(codes))
    return etf_center.compare(
        root=_data_dir(request), symbols=codes, weights=parsed_weights, days=days,
    )


@router.get("/coverage")
def coverage(
    request: Request,
    days: Annotated[int, Query(ge=5, le=120)] = 30,
) -> dict:
    return etf_center.coverage(root=_data_dir(request), days=days)
