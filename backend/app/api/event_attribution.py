"""事件解释副基座纯只读 HTTP 路由（前缀 /api/event-attribution，仅 GET，默认 OFF）。

安全边界：
- 受 settings.event_attribution_v1_enabled（严格 bool，默认 False）门控；
- OFF 时全部非 health 端点返回 404，health 返回 disabled，且 0 次 sqlite3.connect、0 次磁盘读取；
- ON 时校验配置路径为无 '..' 段、非符号链接的常规文件，且每次请求先过 verify_integrity
  库外锚点校验；任何配置/路径/锚点/链完整性失败统一 503（detail 固定英文常量，0 路径泄露）。
"""
from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from fastapi import APIRouter, HTTPException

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
)

router = APIRouter(prefix="/api/event-attribution", tags=["event-attribution"])

_INTEGRITY_DETAIL = "event_attribution_integrity_unavailable"
_SEG_SPLIT_RE = re.compile(r"[\\/]+")
_UINT_RE = re.compile(r"^[0-9]+$")


def _enabled() -> bool:
    val = getattr(settings, "event_attribution_v1_enabled", False)
    return type(val) is bool and val is True


def _require_enabled_or_404() -> None:
    if not _enabled():
        raise HTTPException(status_code=404, detail="Not Found")


def _parse_bool_param(raw: str, field: str) -> bool:
    if not isinstance(raw, str):
        raise ValueError(f"{field} must be bool string")
    s = raw.strip().lower()
    if s in ("true", "1"):
        return True
    if s in ("false", "0"):
        return False
    raise ValueError(f"invalid {field}")


def _parse_limit_param(raw: str, *, default_max: int = 500) -> int:
    if not isinstance(raw, str) or not _UINT_RE.fullmatch(raw.strip()):
        raise ValueError("invalid limit")
    n = int(raw.strip())
    if not 1 <= n <= default_max:
        raise ValueError("limit out of range")
    return n


def _checked_regular_file(raw_cfg) -> Path:
    if not isinstance(raw_cfg, str) or not raw_cfg.strip() or raw_cfg != raw_cfg.strip():
        raise EventIntegrityError("CONFIGURED_PATH_INVALID")
    if any(seg == ".." for seg in _SEG_SPLIT_RE.split(raw_cfg)):
        raise EventIntegrityError("CONFIGURED_PATH_TRAVERSAL_FORBIDDEN")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_cfg):
        raise EventIntegrityError("CONFIGURED_PATH_CONTROL_CHAR")
    p = Path(raw_cfg)
    try:
        if p.is_symlink() or not p.is_file():
            raise EventIntegrityError("CONFIGURED_PATH_NOT_REGULAR_FILE")
    except OSError as exc:
        raise EventIntegrityError("CONFIGURED_PATH_STAT_FAILED") from exc
    return p


def _configured_paths() -> tuple[Path, Path]:
    db_p = _checked_regular_file(getattr(settings, "event_attribution_db_path", ""))
    anc_p = _checked_regular_file(getattr(settings, "event_attribution_anchors_path", ""))
    return db_p, anc_p


def _optional_iso(value: str | None, *, required: bool) -> str | None:
    if value is None or value == "":
        if required:
            raise ValueError("decision_cutoff required")
        return None
    if not isinstance(value, str):
        raise ValueError("decision_cutoff must be str")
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


@router.get("/health")
def health() -> dict:
    if not _enabled():
        return {"enabled": False, "status": "disabled"}
    with _map_service_errors():
        db_p, anc_p = _configured_paths()
        with open_verified_readonly_db(db_p, anc_p) as conn:
            head = conn.execute("SELECT chain_sequence FROM event_records ORDER BY chain_sequence DESC LIMIT 1").fetchone()
            seq = int(head[0]) if head else 0
        return {
            "enabled": True,
            "status": "ok",
            "schema_version": SCHEMA_VERSION,
            "integrity_verified": True,
            "latest_chain_sequence": seq,
        }


@router.get("/events")
def list_events(
    decision_cutoff: str | None = None,
    as_of: str | None = None,
    entity_id: str | None = None,
    symbol: str | None = None,
    adapter: str = "news_hub",
    include_ambiguous: str = "false",
    limit: str = "50",
) -> dict:
    _require_enabled_or_404()
    with _map_service_errors():
        cutoff_iso = _optional_iso(decision_cutoff, required=True)
        inc_amb = _parse_bool_param(include_ambiguous, "include_ambiguous")
        lim = _parse_limit_param(limit)
        if adapter not in ADAPTER_BY_NAME:
            raise ValueError("invalid adapter")
        if symbol is not None and (len(symbol) != 6 or not symbol.isdigit()):
            raise ValueError("invalid symbol")
        db_p, anc_p = _configured_paths()
        adapter_obj = ADAPTER_BY_NAME[adapter](db_p, anc_p)
        items = adapter_obj.query(
            decision_cutoff=cutoff_iso,
            include_ambiguous=inc_amb,
            as_of=as_of,
            canonical_entity_id=entity_id,
            symbol=symbol,
            limit=lim,
        )
        return {"enabled": True, "items": items, "count": len(items)}


@router.get("/exclusions")
def list_exclusions(
    decision_cutoff: str | None = None,
    as_of: str | None = None,
    subject_entity_id: str | None = None,
    reason_group: str | None = None,
    include_revoked: str = "false",
    limit: str = "200",
) -> dict:
    _require_enabled_or_404()
    with _map_service_errors():
        cutoff_iso = _optional_iso(decision_cutoff, required=True)
        inc_rev = _parse_bool_param(include_revoked, "include_revoked")
        lim = _parse_limit_param(limit)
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
            include_revoked=inc_rev,
            limit=lim,
        )
        return {"enabled": True, "items": items, "count": len(items)}


@router.get("/audit")
def list_audit(
    decision_cutoff: str | None = None,
    limit: str = "100",
) -> dict:
    _require_enabled_or_404()
    with _map_service_errors():
        cutoff_iso = _optional_iso(decision_cutoff, required=False)
        lim = _parse_limit_param(limit, default_max=1000)
        db_p, anc_p = _configured_paths()
        items = query_budget_audits_verified(db_p, anc_p, decision_cutoff=cutoff_iso, limit=lim)
        for it in items:
            if it["tier0_holdings_included"] is not False:
                raise EventIntegrityError("TIER0_ASSERT_FAILED")
        return {"enabled": True, "items": items, "count": len(items)}
