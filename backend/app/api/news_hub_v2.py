"""Item 151 Phase 1 资讯工作台 v2 纯只读路由（/api/news-hub-v2，默认 OFF）。

- 仅 GET 只读端点：health / quotes / calendar / clusters / flash / kline / search / news。
- 0 写操作、0 后台轮询、0 触发推送；永不返回 API Key 或 Authorization。
- 双开关（news_hub_v2_enabled 与 jin10_mcp_enabled）任一关闭时快速返回未启用状态，
  且 0 出网请求、0 创建快照库副作用。
"""
from __future__ import annotations

import re
import threading
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query, Request

from app.config import settings
from app.market_time import CN_TZ
from app.news import jin10_calendar as calendar_mod
from app.news import jin10_mcp as mcp
from app.news.jin10_store import (
    Jin10Store,
    canonical_json,
    fmt_cst,
    now_cst,
    parse_cst,
    sha256_text,
)

router = APIRouter(prefix="/api/news-hub-v2", tags=["news-hub-v2"])

_ARTICLE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_RUNTIME: dict[str, dict] = {}
_RUNTIME_LOCK = threading.Lock()


def _effective_enabled() -> bool:
    return mcp.news_hub_v2_enabled() and mcp.mcp_enabled()


def _disabled_message() -> str:
    if not mcp.news_hub_v2_enabled():
        return "资讯工作台 v2 未启用（news_hub_v2_enabled=false）"
    return "金十 MCP 未启用（jin10_mcp_enabled=false）"


def _disabled_response(endpoint: str, now: datetime) -> dict:
    message = _disabled_message()
    return {
        "enabled": False,
        "status": "disabled",
        "endpoint": endpoint,
        "source": "news_hub_v2",
        "pub_time": None,
        "fetched_at_cst": fmt_cst(now),
        "last_success_at": None,
        "freshness_status": "error",
        "freshness_label": mcp.FRESHNESS_LABELS["error"],
        "message": message,
        "reason": message,
        "flags": {
            "news_hub_v2_enabled": mcp.news_hub_v2_enabled(),
            "jin10_mcp_enabled": mcp.mcp_enabled(),
        },
        "readonly": True,
        "no_push": True,
    }


def _data_dir(request: Request) -> Path:
    repo = getattr(request.app.state, "repo", None)
    store = getattr(repo, "store", None)
    data_dir = getattr(store, "data_dir", None)
    if data_dir is None:
        data_dir = getattr(request.app.state, "data_dir", None)
    if data_dir is None:
        data_dir = settings.data_dir
    return Path(data_dir)


def _runtime(data_dir: Path) -> dict:
    key = str(Path(data_dir).resolve())
    with _RUNTIME_LOCK:
        rt = _RUNTIME.get(key)
        if rt is None:
            store = Jin10Store(data_dir)
            client = mcp.Jin10MCPClient(store)
            rt = {"store": store, "client": client}
            _RUNTIME[key] = rt
        return rt


def close_runtime(data_dir: Path | str | None = None) -> None:
    """关闭并清理进程内运行时（供测试/优雅退出使用，非 HTTP 端点）。"""
    with _RUNTIME_LOCK:
        if data_dir is None:
            keys = list(_RUNTIME)
        else:
            target = str(Path(data_dir).resolve())
            keys = [k for k in _RUNTIME if k == target]
        for key in keys:
            rt = _RUNTIME.pop(key, None)
            if not rt:
                continue
            try:
                rt["client"].close()
            finally:
                rt["store"].close()


def _age_seconds(now: datetime, timestamp: str | None) -> int | None:
    if not timestamp:
        return None
    try:
        dt = parse_cst(timestamp)
    except (ValueError, TypeError):
        return None
    return max(0, round((now - dt).total_seconds()))


def _freshness_from_ts(
    now: datetime, timestamp: str | None, *, live: int = 300, delayed: int = 1800
) -> str:
    age = _age_seconds(now, timestamp)
    if age is None:
        return "error"
    if age <= live:
        return "live"
    if age <= delayed:
        return "delayed"
    return "stale_cache"


def _overall_freshness(now: datetime, store: Jin10Store, timestamps: list[str | None]) -> str:
    circuit = store.get_circuit("jin10_mcp", now=now)
    if circuit["is_open"]:
        return "circuit_open"
    source_state = store.get_source_state("jin10_mcp")
    if not source_state or not source_state.get("last_success_at"):
        if timestamps and any(timestamps):
            ages = [_age_seconds(now, ts) for ts in timestamps if ts]
            if ages and all(a is not None and a <= 300 for a in ages):
                return "live"
        return "error"
    return _freshness_from_ts(now, source_state.get("last_success_at"))


def _freshness_label(status: str) -> str:
    return mcp.FRESHNESS_LABELS.get(status, "异常降级")


def _parse_as_of(value: str | None) -> str | None:
    if value is None or value.strip() == "":
        return None
    try:
        return calendar_mod.normalize_as_of_cst(value)
    except (ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=422,
            detail="as_of_cst 必须为带时区的 ISO 时间（例如 2026-12-31T01:00:00+08:00）",
        ) from exc


def _base_response(*, now: datetime, last_success_at: str | None, freshness: str) -> dict:
    return {
        "enabled": True,
        "status": "ok",
        "source": "news_hub_v2",
        "pub_time": None,
        "fetched_at_cst": fmt_cst(now),
        "last_success_at": last_success_at,
        "freshness_status": freshness,
        "freshness_label": _freshness_label(freshness),
        "readonly": True,
        "no_push": True,
    }


def _annotate_required(
    item: dict,
    *,
    source: str,
    pub_time: str | None,
    fetched_at_cst: str | None,
    last_success_at: str | None,
    freshness_status: str,
) -> dict:
    item["source"] = source
    item["pub_time"] = pub_time
    item["fetched_at_cst"] = fetched_at_cst
    item["last_success_at"] = last_success_at
    item["freshness_status"] = freshness_status
    item["freshness_label"] = _freshness_label(freshness_status)
    return item


@router.get("/health")
def health(request: Request) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("health", now)
    data_dir = _data_dir(request)
    store = _runtime(data_dir)["store"]
    health_data = store.health(now=now)
    source_state = store.get_source_state("jin10_mcp")
    circuit = store.get_circuit("jin10_mcp", now=now)
    last_success = source_state.get("last_success_at") if source_state else None
    freshness = (
        "circuit_open" if circuit["is_open"] else _freshness_from_ts(now, last_success)
    )
    day = now.astimezone(CN_TZ).date().isoformat()
    resp = _base_response(now=now, last_success_at=last_success, freshness=freshness)
    resp.update(
        {
            "status": "ok",
            "flags": {
                "news_hub_v2_enabled": mcp.news_hub_v2_enabled(),
                "jin10_mcp_enabled": mcp.mcp_enabled(),
                "default_off": True,
            },
            "schema_version": health_data["schema_version"],
            "db_path": health_data["db_path"],
            "tables": health_data["tables"],
            "evicted_count": health_data["evicted_count"],
            "evicted_by_table": health_data["evicted_by_table"],
            "quota": {
                "day_cst": day,
                "daily_limit": mcp.configured_daily_limit(),
                "max_daily_calls": mcp.MAX_DAILY_CALLS,
                "tool_bucket_limits": dict(mcp.TOOL_BUCKET_LIMITS),
                "session_daily_limit": mcp.SESSION_DAILY_LIMIT,
                "min_interval_seconds": dict(mcp.MIN_INTERVAL_SECONDS),
                "cache_ttl_seconds": dict(mcp.CACHE_TTL_SECONDS),
                "max_concurrency": mcp.MAX_CONCURRENCY,
                "timeout_seconds": mcp.REQUEST_TIMEOUT_S,
                "used_today": store.quota_used_by_day(day),
            },
            "circuit": circuit,
            "next_retry_at": circuit.get("next_retry_at") if circuit["is_open"] else None,
            "source_state": source_state,
            "source_freshness": {"jin10_mcp": freshness},
        }
    )
    return resp


def _validate_quote_codes(codes: str | None) -> list[str]:
    if codes is None or codes.strip() == "":
        return list(mcp.MAIN_QUOTE_CODES)
    parsed: list[str] = []
    for part in codes.split(","):
        code = part.strip().upper()
        if not code:
            continue
        if code in mcp.RESERVE_A_SHARE_CODES:
            raise HTTPException(
                status_code=422,
                detail="A 股指数属于候选储备池，未获独立授权不得启用",
            )
        if code not in mcp.MAIN_QUOTE_CODES:
            raise HTTPException(
                status_code=422,
                detail="品种不在锁定 13 只主池中（严禁全扫 97 品种或单次批量）",
            )
        if code not in parsed:
            parsed.append(code)
    if not parsed:
        raise HTTPException(status_code=422, detail="codes 不能为空")
    return parsed


@router.get("/quotes")
def quotes(
    request: Request,
    codes: str | None = Query(None, description="锁定主池 13 只代码，逗号分隔"),
    refresh: bool = Query(False, description="显式受控按需刷新"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("quotes", now)
    requested = _validate_quote_codes(codes)
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    refresh_errors: dict[str, str] = {}
    if refresh:
        for code in requested:
            res = client.get_quote(code, session_id="api")
            if not res.get("ok"):
                refresh_errors[code] = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    items: list[dict] = []
    missing: list[str] = []
    for code in requested:
        cache = store.get_quote_cache(code)
        if cache is None:
            missing.append(code)
            continue
        payload = dict(cache["payload"])
        pub_time = payload.get("pub_time") or payload.get("time_cst")
        if circuit["is_open"]:
            freshness = "circuit_open"
        else:
            age = _age_seconds(now, pub_time)
            if age is not None and age <= 120:
                freshness = "live"
            elif age is not None and age <= 900:
                freshness = "delayed"
            else:
                freshness = "stale_cache"
        _annotate_required(
            payload,
            source="jin10_mcp",
            pub_time=pub_time,
            fetched_at_cst=cache["fetched_at_cst"],
            last_success_at=cache["last_success_at"] or last_success,
            freshness_status=freshness,
        )
        payload["from_cache"] = True
        payload["cached_only"] = not refresh
        items.append(payload)
    item_freshnesses = [item["freshness_status"] for item in items]
    if circuit["is_open"]:
        overall = "circuit_open"
    elif not items:
        overall = "error"
    elif "stale_cache" in item_freshnesses:
        overall = "stale_cache"
    elif "delayed" in item_freshnesses:
        overall = "delayed"
    else:
        overall = "live"
    resp = _base_response(now=now, last_success_at=last_success, freshness=overall)
    resp.update(
        {
            "status": "ok" if items else "no_cache",
            "items": items,
            "missing_codes": missing,
            "refresh_errors": refresh_errors,
            "cached_only": not refresh,
            "main_pool": list(mcp.MAIN_QUOTE_CODES),
            "quote_names": {k: mcp.QUOTE_CODE_NAMES[k] for k in requested},
            "pub_time": items[0]["pub_time"] if items else None,
            "message": None
            if items
            else "尚未拉取或缓存已淘汰，请显式刷新（refresh=true）",
        }
    )
    return resp


@router.get("/calendar")
def calendar(
    request: Request,
    as_of_cst: str | None = Query(None, description="历史回放时刻（带时区 ISO）"),
    revision_id: int | None = Query(None, ge=1, description="历史回放版本号"),
    refresh: bool = Query(False, description="显式受控按需刷新"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("calendar", now)
    normalized_as_of = _parse_as_of(as_of_cst)
    data_dir = _data_dir(request)
    rt = _runtime(data_dir)
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    holidays = calendar_mod.load_exchange_holidays(data_dir)
    refresh_error: str | None = None
    if refresh:
        res = client.list_calendar(session_id="api", holidays=holidays)
        if not res.get("ok"):
            refresh_error = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    view = calendar_mod.calendar_view(
        store,
        as_of_cst=normalized_as_of,
        revision_id=revision_id,
        holidays=holidays,
    )
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = view.get("last_success_at") or source_state.get("last_success_at")
    base_freshness = (
        "circuit_open" if circuit["is_open"] else _freshness_from_ts(now, last_success)
    )
    entries = []
    for entry in view["entries"]:
        item = dict(entry)
        _annotate_required(
            item,
            source="jin10_mcp",
            pub_time=item.get("pub_time_iso_cst") or item.get("pub_time"),
            fetched_at_cst=item.get("fetched_at_cst"),
            last_success_at=last_success,
            freshness_status=base_freshness,
        )
        item["is_historical_snapshot"] = bool(view.get("is_historical"))
        entries.append(item)
    resp = _base_response(now=now, last_success_at=last_success, freshness=base_freshness)
    resp.update(
        {
            "status": "ok" if entries else "no_cache",
            "pub_time": entries[0]["pub_time"] if entries else None,
            "entries": entries,
            "revision_max": view.get("revision_max"),
            "latest_revision": view.get("latest_revision"),
            "is_historical": bool(view.get("is_historical")),
            "snapshot_kind": view.get("snapshot_kind"),
            "snapshot_identity": view.get("snapshot_identity"),
            "snapshot_label": view.get("snapshot_label"),
            "as_of_cst": view.get("as_of_cst"),
            "revision_id_filter": view.get("revision_id_filter"),
            "pub_time_tz_note": calendar_mod.PUB_TIME_TZ_NOTE,
            "affect_txt_disclaimer": calendar_mod.AFFECT_TXT_DISCLAIMER,
            "exchange_holidays": view.get("exchange_holidays"),
            "refresh_error": refresh_error,
            "message": None if entries else "当前无已归档财经日历，请受控刷新（refresh=true）",
        }
    )
    return resp


@router.get("/clusters")
def clusters(
    request: Request,
    as_of_cst: str | None = Query(None, description="历史回放时刻（带时区 ISO）"),
    limit: int = Query(200, ge=1, le=500),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("clusters", now)
    normalized_as_of = _parse_as_of(as_of_cst)
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    base_freshness = (
        "circuit_open" if circuit["is_open"] else _freshness_from_ts(now, last_success)
    )
    rows = store.list_clusters(as_of_cst=normalized_as_of)
    mapping = store.cluster_mapping()
    items: list[dict] = []
    keep_ids: set[str] = set()
    for row in rows[:limit]:
        keep_ids.add(row["cluster_id"])
        item = {
            "cluster_id": row["cluster_id"],
            "first_pub_time": row["first_pub_time"],
            "last_pub_time": row["last_pub_time"],
            "member_count": row["member_count"],
            "members": row["members"],
            "member_records": row["member_records"],
            "canonical_json": row["canonical_json"],
            "primary_record_key": (
                row["canonical"].get("primary_record_key")
                if isinstance(row.get("canonical"), dict)
                else None
            ),
            "event_type": (
                row["canonical"].get("event_type")
                if isinstance(row.get("canonical"), dict)
                else None
            ),
            "sources": row["canonical"].get("sources")
            if isinstance(row.get("canonical"), dict)
            else None,
        }
        _annotate_required(
            item,
            source="jin10_mcp",
            pub_time=row["first_pub_time"],
            fetched_at_cst=row["fetched_at_cst"],
            last_success_at=row["last_success_at"] or last_success,
            freshness_status=base_freshness,
        )
        items.append(item)
    digest = sha256_text(canonical_json([row["canonical_json"] for row in rows[:limit]]))
    filtered_mapping = {
        key: cid for key, cid in mapping.items() if cid in keep_ids
    }
    resp = _base_response(now=now, last_success_at=last_success, freshness=base_freshness)
    resp.update(
        {
            "status": "ok" if items else "no_cache",
            "pub_time": items[0]["pub_time"] if items else None,
            "clusters": items,
            "source_to_cluster": filtered_mapping,
            "canonical_digest": digest,
            "as_of_cst": normalized_as_of,
            "message": None if items else "当前无已归档事件簇",
        }
    )
    return resp


@router.get("/flash")
def flash(
    request: Request,
    limit: int = Query(50, ge=1, le=200),
    as_of_cst: str | None = Query(None, description="历史回放时刻（带时区 ISO）"),
    refresh: bool = Query(False, description="显式受控按需刷新"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("flash", now)
    normalized_as_of = _parse_as_of(as_of_cst)
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    refresh_error: str | None = None
    if refresh:
        res = client.list_flash(session_id="api")
        if not res.get("ok"):
            refresh_error = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    rows = store.list_flash(limit=limit, as_of_cst=normalized_as_of)
    items: list[dict] = []
    for row in rows:
        item = dict(row)
        if circuit["is_open"]:
            freshness = "circuit_open"
        else:
            age = _age_seconds(now, item.get("pub_time"))
            if age is not None and age <= 120:
                freshness = "live"
            elif age is not None and age <= 3600:
                freshness = "delayed"
            else:
                freshness = "stale_cache"
        _annotate_required(
            item,
            source=item.get("source") or "jin10_mcp",
            pub_time=item.get("pub_time"),
            fetched_at_cst=item.get("fetched_at_cst"),
            last_success_at=item.get("last_success_at") or last_success,
            freshness_status=freshness,
        )
        items.append(item)
    overall = _overall_freshness(now, store, [item.get("pub_time") for item in items])
    if circuit["is_open"]:
        overall = "circuit_open"
    resp = _base_response(now=now, last_success_at=last_success, freshness=overall)
    resp.update(
        {
            "status": "ok" if items else "no_cache",
            "pub_time": items[0]["pub_time"] if items else None,
            "items": items,
            "count": len(items),
            "as_of_cst": normalized_as_of,
            "refresh_error": refresh_error,
            "message": None if items else "当前无已归档快讯，请受控刷新（refresh=true）",
        }
    )
    return resp


@router.get("/kline")
def kline(
    request: Request,
    code: str = Query(..., description="锁定主池 13 只之一"),
    count: int = Query(100, ge=1, le=100),
    anchor_time: int | None = Query(None, ge=0, description="Unix 秒锚点，可选"),
    refresh: bool = Query(False, description="用户主动展开微图时受控拉取"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("kline", now)
    normalized_code = (code or "").strip().upper()
    if normalized_code in mcp.RESERVE_A_SHARE_CODES:
        raise HTTPException(
            status_code=422, detail="A 股指数属于候选储备池，未获独立授权不得启用"
        )
    if normalized_code not in mcp.MAIN_QUOTE_CODES:
        raise HTTPException(
            status_code=422, detail="品种不在锁定 13 只主池中（严禁全扫 97 品种）"
        )
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    refresh_error: str | None = None
    if refresh:
        res = client.get_kline(
            normalized_code, anchor_time=anchor_time, count=count, session_id="api"
        )
        if not res.get("ok"):
            refresh_error = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    cache = store.get_kline_cache(normalized_code)
    if cache is None:
        freshness = "circuit_open" if circuit["is_open"] else "error"
        resp = _base_response(now=now, last_success_at=last_success, freshness=freshness)
        resp.update(
            {
                "status": "no_cache",
                "code": normalized_code,
                "count": 0,
                "bars": [],
                "anchor": anchor_time,
                "status_marker": "UNFETCHED",
                "refresh_error": refresh_error,
                "message": "尚未拉取该品种微图或缓存已淘汰，请显式刷新（refresh=true）",
            }
        )
        return resp
    bars = cache["bars"]
    if bars:
        newest = datetime.fromtimestamp(int(bars[-1]["time"]), tz=CN_TZ)
        pub_time: str | None = fmt_cst(newest)
        age = _age_seconds(now, pub_time)
        if circuit["is_open"]:
            freshness = "circuit_open"
        elif age is not None and age <= 120:
            freshness = "live"
        elif age is not None and age <= 600:
            freshness = "delayed"
        else:
            freshness = "stale_cache"
    else:
        pub_time = None
        freshness = "circuit_open" if circuit["is_open"] else "live"
    resp = _base_response(now=now, last_success_at=last_success, freshness=freshness)
    resp.update(
        {
            "status": "ok",
            "code": normalized_code,
            "anchor": cache["anchor"],
            "count": len(bars),
            "bars": bars,
            "status_marker": cache["status_marker"],
            "pub_time": pub_time,
            "fetched_at_cst": cache["fetched_at_cst"],
            "last_success_at": cache["last_success_at"] or last_success,
            "refresh_error": refresh_error,
            "window_note": "金十 get_kline 仅覆盖近 24 小时；已强制按 time 升序重排",
        }
    )
    return resp


@router.get("/search")
def search(
    request: Request,
    keyword: str = Query(..., min_length=1, max_length=100),
    scope: str = Query("all", pattern="^(all|flash|news)$"),
    limit: int = Query(20, ge=1, le=100),
    refresh: bool = Query(False, description="用户主动检索时受控调用 search_news"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("search", now)
    term = keyword.strip()
    if not term:
        raise HTTPException(status_code=422, detail="keyword 不能为空")
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    refresh_error: str | None = None
    live_raw_items: list[dict] | None = None
    if refresh:
        res = client.search_news(term, session_id="api")
        if res.get("ok"):
            data = res.get("data") or {}
            live_raw_items = [dict(item) for item in (data.get("items") or [])]
        else:
            refresh_error = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    base_freshness = (
        "circuit_open" if circuit["is_open"] else _freshness_from_ts(now, last_success)
    )
    local = store.search_local(term, limit=limit, scope=scope)
    items: list[dict] = []
    if live_raw_items is not None:
        for item in live_raw_items:
            entry = dict(item)
            entry["kind"] = "news"
            _annotate_required(
                entry,
                source=entry.get("source") or "jin10_mcp",
                pub_time=entry.get("pub_time"),
                fetched_at_cst=entry.get("fetched_at_cst"),
                last_success_at=entry.get("last_success_at") or last_success,
                freshness_status=entry.get("freshness_status") or "live",
            )
            items.append(entry)
    else:
        for row in local.get("flash") or []:
            item = dict(row)
            item["kind"] = "flash"
            age = _age_seconds(now, item.get("pub_time"))
            if circuit["is_open"]:
                freshness = "circuit_open"
            elif age is not None and age <= 120:
                freshness = "live"
            elif age is not None and age <= 3600:
                freshness = "delayed"
            else:
                freshness = "stale_cache"
            _annotate_required(
                item,
                source=item.get("source") or "jin10_mcp",
                pub_time=item.get("pub_time"),
                fetched_at_cst=item.get("fetched_at_cst"),
                last_success_at=item.get("last_success_at") or last_success,
                freshness_status=freshness,
            )
            items.append(item)
        for row in local.get("news") or []:
            item = dict(row)
            item["kind"] = "news"
            _annotate_required(
                item,
                source=item.get("source") or "jin10_mcp",
                pub_time=item.get("pub_time"),
                fetched_at_cst=item.get("fetched_at_cst"),
                last_success_at=item.get("last_success_at") or last_success,
                freshness_status=base_freshness,
            )
            items.append(item)
    resp = _base_response(now=now, last_success_at=last_success, freshness=base_freshness)
    resp.update(
        {
            "status": "ok" if items else "no_cache",
            "pub_time": items[0]["pub_time"] if items else None,
            "keyword": term,
            "scope": scope,
            "items": items,
            "count": len(items),
            "refresh_error": refresh_error,
            "message": None if items else "本地未命中；可显式受控检索（refresh=true）",
        }
    )
    return resp


@router.get("/news/{article_id}")
def news_article(
    request: Request,
    article_id: str,
    refresh: bool = Query(False, description="用户主动点击文章时受控调用 get_news"),
) -> dict:
    now = now_cst()
    if not _effective_enabled():
        return _disabled_response("news", now)
    if not _ARTICLE_ID_RE.fullmatch(article_id or ""):
        raise HTTPException(status_code=422, detail="article_id 非法")
    rt = _runtime(_data_dir(request))
    store: Jin10Store = rt["store"]
    client: mcp.Jin10MCPClient = rt["client"]
    refresh_error: str | None = None
    if refresh:
        res = client.get_news(article_id, session_id="api")
        if not res.get("ok"):
            refresh_error = str(res.get("reason") or res.get("error_code"))
    now = now_cst()
    circuit = store.get_circuit("jin10_mcp", now=now)
    source_state = store.get_source_state("jin10_mcp") or {}
    last_success = source_state.get("last_success_at")
    cache = store.get_news_article(article_id)
    if cache is None:
        freshness = "circuit_open" if circuit["is_open"] else "error"
        resp = _base_response(now=now, last_success_at=last_success, freshness=freshness)
        resp.update(
            {
                "status": "no_cache",
                "article": None,
                "refresh_error": refresh_error,
                "message": "尚未拉取该文章或缓存已淘汰，请显式刷新（refresh=true）",
            }
        )
        return resp
    freshness = (
        "circuit_open" if circuit["is_open"] else _freshness_from_ts(now, cache["fetched_at_cst"])
    )
    placeholder = cache["quality_status"] == mcp.QUALITY_PLACEHOLDER
    article = {
        "id": cache["id"],
        "title": cache["title"],
        "url": cache["url"],
        "time": cache["time"],
        "introduction": cache["introduction"],
        "content": None if placeholder else cache["content"],
        "quality_status": cache["quality_status"],
        "body_available": not placeholder,
    }
    _annotate_required(
        article,
        source=cache["source"],
        pub_time=cache["time"],
        fetched_at_cst=cache["fetched_at_cst"],
        last_success_at=cache["last_success_at"] or last_success,
        freshness_status=freshness,
    )
    resp = _base_response(now=now, last_success_at=last_success, freshness=freshness)
    resp.update(
        {
            "status": "ok",
            "pub_time": article["pub_time"],
            "article": article,
            "quality_status": cache["quality_status"],
            "refresh_error": refresh_error,
        }
    )
    return resp
