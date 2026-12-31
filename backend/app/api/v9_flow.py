"""V9 I-1 观察计划与事件证据引用独立路由（前缀 /api/v9-flow，默认 OFF）。

- OFF 时全部端点统一返回 disabled 响应，0 建库、0 建表、0 写盘、0 后台任务。
- 与 /lots（实盘批次）和 /paper（模拟盘）物理隔离，绝不读写或替代二者。
- 人工显式确认/沿用/保存引用；绝不自动生效、自动下单或推送。
"""
from __future__ import annotations

import json
import threading
from datetime import date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from app.config import settings
from app.market_time import CN_TZ
from app.services import alert_store, market_recap_reports
from app.services.v9_flow_evidence import resolve_evidence_ref, resolve_review
from app.services.v9_watch_plan_store import (
    REPORT_ID_RE,
    ConflictError,
    WatchPlanStore,
    assert_strict_json,
    clock_ms,
    validate_client_evidence_ref,
    validate_date,
)

router = APIRouter(prefix="/api/v9-flow", tags=["v9-flow"])

_RUNTIME: dict[str, WatchPlanStore] = {}
_RUNTIME_LOCK = threading.Lock()
_CALENDAR: dict[str, Any] = {"holidays": frozenset(), "trading_days": None}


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


def set_trading_calendar(
    *,
    holidays: set[str] | frozenset[str] | None = None,
    trading_days: set[str] | frozenset[str] | None = None,
) -> None:
    """注入确定性交易日历（离线单测零外网依赖）；None 恢复主仓探针口径。"""
    _CALENDAR["holidays"] = frozenset(holidays or ())
    _CALENDAR["trading_days"] = frozenset(trading_days) if trading_days is not None else None


def _is_trading_day(d: date) -> bool | None:
    """True=交易日 False=休市 None=日历未知。"""
    text = d.isoformat()
    trading_days = _CALENDAR["trading_days"]
    if trading_days is not None:
        return text in trading_days
    if d.weekday() >= 5:
        return False
    if _CALENDAR["holidays"] and text in _CALENDAR["holidays"]:
        return False
    try:
        from app.services import trading_day as main_calendar

        moment = datetime.combine(d, datetime.min.time(), tzinfo=CN_TZ)
        verdict = main_calendar.is_trading_day(moment)
        if verdict is None:
            return None
        return bool(verdict)
    except Exception:  # noqa: BLE001 — 主仓探针不可用按日历未知处理
        return None


def _require_trading_day(d: date) -> bool:
    verdict = _is_trading_day(d)
    if verdict is None:
        raise ValueError("交易日历未知，拒绝推断交易日")
    if not verdict:
        raise ValueError("目标日期不是交易日历中的有效交易日")
    return True


def _next_trading_day(base: date) -> date:
    """按交易日历解析首个后续开放交易日，禁止简单 +1 天或任意更晚开放日。"""
    cur = base + timedelta(days=1)
    for _ in range(366):
        verdict = _is_trading_day(cur)
        if verdict is None:
            raise ValueError("交易日历未知，拒绝推断下一交易日")
        if verdict:
            return cur
        cur += timedelta(days=1)
    raise ValueError("交易日历缺口：366 天内无下一开放交易日")


def _parse_body_strict(raw_bytes: bytes) -> dict[str, Any]:
    """基于原始请求体递归拒收 NaN/Infinity、非法 JSON 与非对象（422）。"""
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=422, detail=f"非法 JSON 载荷: {exc}") from exc
    if not text.strip():
        raise HTTPException(status_code=422, detail="请求体不能为空")

    def _reject_constant(token: str) -> Any:
        raise ValueError(f"入参含 {token}，拒收")

    try:
        parsed = json.loads(text, parse_constant=_reject_constant)
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=422, detail=f"非法 JSON 载荷: {exc}") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=422, detail="请求体必须为对象")
    try:
        assert_strict_json(parsed)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return parsed


def _map_error(exc: Exception) -> HTTPException:
    if isinstance(exc, HTTPException):
        return exc
    if isinstance(exc, ConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=422, detail=str(exc))
    raise exc


def _current_rules(request: Request) -> dict[str, dict[str, Any]]:
    """只读提取当前监控规则（不改写任何规则文件/状态）；空表示未加载。"""
    engine = getattr(request.app.state, "monitor_engine", None)
    if engine is None:
        return {}
    rules = getattr(engine, "_rules", None)
    return dict(rules) if isinstance(rules, dict) else {}


def _persisted_review_report_ids() -> set[str]:
    """只读校验主仓持久化复盘报告 ID（从不改写既有报告文件）。"""
    try:
        return {
            str(r.get("id") or "")
            for r in market_recap_reports.list_reports()
            if isinstance(r, dict) and r.get("id")
        }
    except Exception:  # noqa: BLE001 — 读失败按空集合处理，拒绝绑定
        return set()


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
async def create_plan(request: Request) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/plans")
    payload = _parse_body_strict(await request.body())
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
        parsed = validate_date(trade_date, "trade_date")
        plans = _store(request).active(parsed)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "trade_date": trade_date, "active_plans": plans}


@router.post("/carry-over")
async def carry_over(request: Request) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/carry-over")
    payload = _parse_body_strict(await request.body())
    try:
        source_id = payload.get("source_plan_id")
        source_version = payload.get("source_plan_version")
        if not isinstance(source_id, str) or not source_id.strip():
            raise ValueError("source_plan_id 必须为字符串")
        if isinstance(source_version, bool) or not isinstance(source_version, int) or source_version < 1:
            raise ValueError("source_plan_version 必须为正整数")
        idem_key = payload.get("idempotency_key")
        if idem_key is not None and (
            not isinstance(idem_key, str) or not idem_key.strip() or len(idem_key) > 128
        ):
            raise ValueError("idempotency_key 必须为 1..128 字符字符串")
        st = _store(request)
        source = st.get_plan_version(source_id, source_version)
        if source is None:
            raise KeyError("来源计划版本不存在")
        source_date = date.fromisoformat(validate_date(source["effective_trade_date"], "effective_trade_date"))
        base_raw = payload.get("base_trade_date")
        base = date.fromisoformat(validate_date(base_raw, "base_trade_date")) if base_raw is not None else source_date
        if base < source_date:
            raise ValueError("base_trade_date 不得早于来源 effective_trade_date")
        raw_target = payload.get("target_trade_date")
        if raw_target is None:
            raw_target = payload.get("next_trade_date")
        if raw_target is not None:
            target = date.fromisoformat(validate_date(raw_target, "target_trade_date"))
        else:
            target = _next_trading_day(base)
        plan, idempotent = st.create_carry_over_draft(
            source_id,
            source_version,
            target.isoformat(),
            is_trading_day_fn=_require_trading_day,
            idempotency_key=idem_key.strip() if isinstance(idem_key, str) else None,
        )
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "plan": plan, "idempotent": idempotent}


@router.post("/evidence/resolve")
async def resolve_ref(request: Request) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/evidence/resolve")
    payload = _parse_body_strict(await request.body())
    try:
        ref = validate_client_evidence_ref(payload)
        resolved = resolve_evidence_ref(
            _data_dir(request),
            ref,
            current_rules=_current_rules(request),
            store=_store(request),
            now_ms=clock_ms(),
        )
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "resolution": resolved}


_REF_BASE_KEYS = (
    "uid",
    "event_time",
    "rule_version",
    "rule_id",
    "symbol",
    "plan_id",
    "plan_version",
    "link_origin",
)


def _ref_base(ref: dict[str, Any]) -> dict[str, Any]:
    return {k: ref.get(k) for k in _REF_BASE_KEYS}


@router.post("/reviews")
async def save_review(request: Request) -> dict[str, Any]:
    """按真实持久化 review_report_id 保存不可变引用清单；冻结摘要由服务端生成。"""
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews")
    payload = _parse_body_strict(await request.body())
    st = _store(request)
    try:
        report_id = payload.get("review_report_id")
        if not isinstance(report_id, str) or not REPORT_ID_RE.fullmatch(report_id):
            raise ValueError("review_report_id 格式非法")
        report_date = validate_date(payload.get("review_report_date"), "review_report_date")
        raw_refs = payload.get("evidence_refs")
        if not isinstance(raw_refs, list):
            raise ValueError("evidence_refs 必须为数组")
        for raw in raw_refs:
            if isinstance(raw, dict) and raw.get("frozen_summary") is not None:
                raise ValueError("frozen_summary 由服务端核对后生成，不接受前端自报")
        candidates = [validate_client_evidence_ref(r) for r in raw_refs]

        existing = st.get_review(report_id)
        if existing is not None:
            unchanged = (
                existing.get("review_report_date") == report_date
                and [_ref_base(r) for r in existing["evidence_refs"]] == [_ref_base(r) for r in candidates]
            )
            if not unchanged:
                raise ConflictError("该复盘报告引用清单已存在且不可变")
            return {
                "enabled": True,
                "status": "ok",
                "review": resolve_review(
                    _data_dir(request),
                    existing,
                    current_rules=_current_rules(request),
                    store=st,
                    now_ms=clock_ms(),
                ),
                "idempotent": True,
            }

        if report_id not in _persisted_review_report_ids():
            raise HTTPException(status_code=404, detail="review_report_id 在主仓复盘报告存储中不存在")

        # 保存前核验计划版本与事件日期归属（不依赖冻结结果）
        for item in candidates:
            plan = st.get_plan_version(str(item.get("plan_id") or ""), int(item.get("plan_version") or 0))
            if plan is None or plan["status"] not in ("confirmed", "superseded"):
                raise ValueError("绑定的 (plan_id, plan_version) 不存在或未曾生效")
            if not item.get("symbol") or not any(
                s.get("symbol") == item["symbol"] for s in plan.get("symbols") or []
            ):
                raise ValueError("绑定标的不属于该计划版本")
            event_date = datetime.fromtimestamp(int(item["event_time"]) / 1000.0, tz=CN_TZ).date().isoformat()
            if event_date != plan["effective_trade_date"]:
                raise ValueError("事件所属交易日与计划生效交易日不一致")

        review = st.save_review_skeleton(
            {"review_report_id": report_id, "review_report_date": report_date}, candidates
        )
        saved_at = review["created_at_cst"]
        frozen_refs: list[dict[str, Any]] = []
        for item in review["evidence_refs"]:
            plan = st.get_plan_version(str(item["plan_id"]), int(item["plan_version"]))
            resolved = resolve_evidence_ref(
                _data_dir(request),
                item,
                current_rules=_current_rules(request),
                store=st,
                now_ms=clock_ms(),
            )
            status = resolved["resolution_status"]
            plan_date = plan["effective_trade_date"] if plan else "unknown"
            source_as_of = plan.get("source_as_of") if plan else None
            source_snapshot_hash = plan.get("source_snapshot_hash") if plan else None
            frozen_summary = {
                "uid": item.get("uid"),
                "event_time": item.get("event_time"),
                "rule_id": item.get("rule_id"),
                "rule_version": item.get("rule_version"),
                "symbol": item.get("symbol"),
                "plan_id": item.get("plan_id"),
                "plan_version": item.get("plan_version"),
                "plan_effective_trade_date": plan_date,
                "source_as_of": source_as_of,
                "source_snapshot_hash": source_snapshot_hash,
                "review_report_date": report_date,
                "saved_at_cst": saved_at,
                "validation_status": (
                    (resolved.get("evidence_card") or {}).get("validation_status", "unknown")
                ),
                "message": "server_verified_summary",
                "frozen_resolution_status": status,
            }
            frozen_refs.append(
                {
                    **item,
                    "plan_effective_trade_date": plan_date,
                    "source_as_of": source_as_of,
                    "source_snapshot_hash": source_snapshot_hash,
                    "review_report_id": report_id,
                    "review_report_date": report_date,
                    "saved_at_cst": saved_at,
                    "link_status": resolved["link_status"],
                    "link_reason": resolved["link_reason"],
                    "was_ever_verified": status == "RESOLVED",
                    "frozen_resolution_status": status,
                    "frozen_summary": frozen_summary,
                }
            )
        st.update_review_frozen(report_id, frozen_refs)
        review["evidence_refs"] = frozen_refs
        resolved_review = resolve_review(
            _data_dir(request),
            review,
            current_rules=_current_rules(request),
            store=st,
            now_ms=clock_ms(),
        )
    except HTTPException as exc:
        raise exc from None
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "review": resolved_review, "idempotent": False}


@router.get("/reviews")
def list_reviews(request: Request, review_date: str | None = Query(None)) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews")
    try:
        parsed = validate_date(review_date, "review_date") if review_date is not None else None
        st = _store(request)
        reviews = [
            resolve_review(
                _data_dir(request),
                r,
                current_rules=_current_rules(request),
                store=st,
                now_ms=clock_ms(),
            )
            for r in st.list_reviews(parsed)
        ]
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "reviews": reviews}


@router.get("/reviews/{review_report_id}")
def get_review(request: Request, review_report_id: str) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews/{review_report_id}")
    if not REPORT_ID_RE.fullmatch(review_report_id or ""):
        raise HTTPException(status_code=422, detail="review_report_id 格式非法")
    try:
        review = _store(request).get_review(review_report_id)
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    if review is None:
        raise HTTPException(status_code=404, detail="该复盘报告引用绑定不存在")
    resolved = resolve_review(
        _data_dir(request),
        review,
        current_rules=_current_rules(request),
        store=_store(request),
        now_ms=clock_ms(),
    )
    return {"enabled": True, "status": "ok", "review": resolved}
