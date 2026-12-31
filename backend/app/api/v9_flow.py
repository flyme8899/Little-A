"""V9 I-1 观察计划与事件证据引用独立路由（前缀 /api/v9-flow，默认 OFF）。

- OFF 时全部端点统一返回 disabled 响应，0 建库、0 建表、0 写盘、0 后台任务。
- 与 /lots（实盘批次）和 /paper（模拟盘）物理隔离，绝不读写或替代二者。
- 人工显式确认/沿用/保存引用；绝不自动生效、自动下单或推送。
- 交易日历仅只读读取（注入日历 / fuyao 只读列表），绝不触碰任何共享缓存。
"""
from __future__ import annotations

import json
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from app.config import settings
from app.market_time import CN_TZ
from app.services import alert_store
from app.services.v9_flow_evidence import (
    StorageReadError,
    read_alerts,
    resolve_evidence_ref,
    resolve_review,
)
from app.services.v9_watch_plan_store import (
    REPORT_ID_RE,
    ConflictError,
    WatchPlanStore,
    assert_strict_json,
    clock_ms,
    ms_to_cst,
    ref_base,
    validate_client_evidence_ref,
    validate_date,
    validate_plan_version,
)

router = APIRouter(prefix="/api/v9-flow", tags=["v9-flow"])

MAX_BODY_BYTES = 256 * 1024  # 256 KB
_RUNTIME: dict[str, WatchPlanStore] = {}
_RUNTIME_LOCK = threading.Lock()
_CALENDAR: dict[str, Any] = {"trading_days": None, "provider": None}
_FUYAO_CACHE: dict[str, Any] = {"days": None, "at": 0.0}
_FUYAO_TTL_S = 3600.0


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
    trading_days: set[str] | frozenset[str] | None = None,
    provider: Any = None,
) -> None:
    """注入确定性交易日历（离线单测零外网依赖）；None 恢复 fuyao 只读离线列表口径。"""
    _CALENDAR["trading_days"] = frozenset(trading_days) if trading_days is not None else None
    _CALENDAR["provider"] = provider
    _FUYAO_CACHE["days"] = None
    _FUYAO_CACHE["at"] = 0.0


def _fuyao_trading_days() -> frozenset[date] | None:
    """只读 fuyao 交易日历列表（本地缓存 TTL；绝不触碰 trading_day 模块共享缓存）。"""
    now = time.monotonic()
    cached = _FUYAO_CACHE["days"]
    if cached is not None and now - float(_FUYAO_CACHE["at"]) < _FUYAO_TTL_S:
        return cached
    try:
        from app.data_providers import custom as custom_sources

        if not custom_sources.is_custom_provider("fuyao"):
            return None
        provider = custom_sources.get_provider("fuyao")
        days = provider.trading_days()
    except Exception:  # noqa: BLE001 — 日历不可用按未知处理
        return None
    if not days:
        return None
    out = frozenset(d for d in days if isinstance(d, date))
    if not out:
        return None
    _FUYAO_CACHE["days"] = out
    _FUYAO_CACHE["at"] = now
    return out


def _is_trading_day(d: date) -> bool | None:
    """True=交易日 False=休市 None=日历未知（未知年份/缺失日历一律 None）。"""
    provider = _CALENDAR["provider"]
    if provider is not None:
        verdict = provider(d)
        return None if verdict is None else bool(verdict)
    injected = _CALENDAR["trading_days"]
    if injected is not None:
        covered = frozenset(date.fromisoformat(x) for x in injected)
    else:
        covered = _fuyao_trading_days()
    if covered is None:
        return None
    if d < min(covered) or d > max(covered):
        return None
    return d in covered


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
    """严格解析请求体：体积上限 256KB、拒 NaN/Infinity、拒超深/超长、非对象 422。"""
    if len(raw_bytes) > MAX_BODY_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"请求体超过 {MAX_BODY_BYTES} 字节上限",
        )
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
    except (ValueError, TypeError, RecursionError) as exc:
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


def _rule_snapshot(request: Request) -> dict[str, dict[str, Any]] | None:
    """只读规则快照。

    返回 ``None`` 表示规则存储未加载/不可读（绝不据此放行 RESOLVED）；
    返回 ``dict``（可为空）表示已加载规则表（含 ``enabled=False`` 的停用规则）。
    持久化规则目录存在时，先只读加载并经 ``monitor_rules.normalize()`` 归一化全部规则
    （含引擎 ``set_rules()`` 会过滤掉的停用规则），再与 ``engine._rules`` 合并；
    仅目录不存在时才退回 ``engine._rules``，两者皆无才返回 ``None``。
    """
    engine = getattr(request.app.state, "monitor_engine", None)
    engine_rules: dict[str, dict[str, Any]] | None = None
    if engine is not None:
        raw_rules = getattr(engine, "_rules", None)
        if isinstance(raw_rules, dict):
            engine_rules = dict(raw_rules)
    rule_dir = Path(_data_dir(request)) / "user_data" / "monitor_rules"
    if rule_dir.is_dir():
        merged: dict[str, dict[str, Any]] = {}
        try:
            from app.strategy import monitor_rules as mr

            for path in sorted(rule_dir.glob("*.json")):
                obj = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(obj, dict) or not obj.get("id"):
                    return None
                normalized = mr.normalize(obj)
                merged[str(normalized["id"])] = normalized
        except Exception:  # noqa: BLE001 — 规则存储不可读按未知处理
            return None
        if engine_rules:
            merged.update(engine_rules)
        return merged
    if engine_rules is not None:
        return engine_rules
    return None


class ReviewReportStorageError(Exception):
    """主仓复盘报告存储读取失败（结构化 503，不伪装成 404）。"""


def _load_review_reports(data_dir: Any) -> list[dict[str, Any]]:
    """只读读取主仓复盘报告存储（不创建目录、不改写任何文件）。"""
    p = Path(data_dir) / "user_data" / "ai_market_recaps.json"
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ReviewReportStorageError(f"report_index_read_failed:{type(exc).__name__}") from exc
    if not isinstance(data, list):
        raise ReviewReportStorageError("report_index_invalid")
    return [r for r in data if isinstance(r, dict)]


def _alerts_view(data_dir: Any) -> tuple[list[dict[str, Any]], str | None]:
    try:
        return read_alerts(data_dir), None
    except StorageReadError as exc:
        return [], str(exc)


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
        source_version = validate_plan_version(source_version, "source_plan_version")
        idem_key = payload.get("idempotency_key")
        if idem_key is not None and (
            not isinstance(idem_key, str) or not idem_key.strip() or len(idem_key) > 128
        ):
            raise ValueError("idempotency_key 必须为 1..128 字符字符串")
        st = _store(request)
        source = st.get_plan_version(source_id, source_version)
        if source is None:
            raise KeyError("来源计划版本不存在")
        source_date = date.fromisoformat(
            validate_date(source["effective_trade_date"], "effective_trade_date")
        )
        base_raw = payload.get("base_trade_date")
        base = (
            date.fromisoformat(validate_date(base_raw, "base_trade_date"))
            if base_raw is not None
            else source_date
        )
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
            current_rules=_rule_snapshot(request),
            store=_store(request),
            now_ms=clock_ms(),
        )
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "resolution": resolved}


@router.post("/reviews")
async def save_review(request: Request) -> dict[str, Any]:
    """按真实持久化 review_report_id 保存不可变引用清单；单事务原子写入。"""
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

        # 已存在且一致 → 幂等命中（不重新计算冻结摘要，也不依赖报告是否仍在 20 份窗口内）
        existing = st.get_review(report_id)
        if existing is not None:
            unchanged = existing.get("review_report_date") == report_date and [
                ref_base(r) for r in existing.get("evidence_refs") or []
            ] == [ref_base(r) for r in candidates]
            if not unchanged:
                raise ConflictError("该复盘报告引用清单已存在且不可变")
            return {
                "enabled": True,
                "status": "ok",
                "review": resolve_review(
                    _data_dir(request),
                    existing,
                    current_rules=_rule_snapshot(request),
                    store=st,
                    now_ms=clock_ms(),
                ),
                "idempotent": True,
            }

        # 校验真实持久化复盘报告（只读）
        try:
            reports = _load_review_reports(_data_dir(request))
        except ReviewReportStorageError as exc:
            raise HTTPException(
                status_code=503,
                detail={"code": "REVIEW_REPORT_STORAGE_READ_FAILED", "message": str(exc)},
            ) from None
        report = next((r for r in reports if str(r.get("id") or "") == report_id), None)
        if report is None:
            raise HTTPException(status_code=404, detail="review_report_id 在主仓复盘报告存储中不存在")
        raw_as_of = report.get("as_of")
        report_as_of = str(raw_as_of) if raw_as_of is not None else None
        matches_report = (report_as_of == report_date) if report_as_of is not None else None

        # 保存前核验计划版本与事件日期归属
        plans: list[dict[str, Any]] = []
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
            plans.append(plan)

        now = clock_ms()
        saved_at = ms_to_cst(now)
        rules = _rule_snapshot(request)
        alerts_view = _alerts_view(_data_dir(request))
        frozen_refs: list[dict[str, Any]] = []
        for item, plan in zip(candidates, plans, strict=True):
            resolved = resolve_evidence_ref(
                _data_dir(request),
                item,
                current_rules=rules,
                store=st,
                now_ms=now,
                alerts_view=alerts_view,
            )
            status = resolved["resolution_status"]
            plan_date = plan["effective_trade_date"]
            source_as_of = plan.get("source_as_of")
            source_snapshot_hash = plan.get("source_snapshot_hash")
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
                    # 只要保存时精确核实到原事件记录存在即 True（含当时 RULE_VERSION_MISMATCH）
                    "was_ever_verified": bool(resolved.get("event_record_found")),
                    "frozen_resolution_status": status,
                    "frozen_summary": frozen_summary,
                }
            )
        review, idempotent = st.save_review_atomic(
            review_report_id=report_id,
            review_report_date=report_date,
            base_refs=candidates,
            frozen_refs=frozen_refs,
            report_as_of=report_as_of,
            review_report_date_matches_report=matches_report,
            saved_at_cst=saved_at,
        )
        resolved_review = resolve_review(
            _data_dir(request),
            review,
            current_rules=rules,
            store=st,
            now_ms=now,
            alerts_view=alerts_view,
        )
    except HTTPException as exc:
        raise exc from None
    except (ValueError, ConflictError, KeyError) as exc:
        raise _map_error(exc) from exc
    return {"enabled": True, "status": "ok", "review": resolved_review, "idempotent": idempotent}


@router.get("/reviews")
def list_reviews(request: Request, review_date: str | None = Query(None)) -> dict[str, Any]:
    if not _enabled():
        return _disabled_response("/api/v9-flow/reviews")
    try:
        parsed = validate_date(review_date, "review_date") if review_date is not None else None
        st = _store(request)
        rules = _rule_snapshot(request)
        alerts_view = _alerts_view(_data_dir(request))
        reviews = [
            resolve_review(
                _data_dir(request),
                r,
                current_rules=rules,
                store=st,
                now_ms=clock_ms(),
                alerts_view=alerts_view,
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
        current_rules=_rule_snapshot(request),
        store=_store(request),
        now_ms=clock_ms(),
    )
    return {"enabled": True, "status": "ok", "review": resolved}
