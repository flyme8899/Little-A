"""Item 151 Phase 1 金十财经日历：版本化、推定 CST、休市表叠加与历史回放。"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from app.market_time import CN_TZ
from app.news import jin10_store as store_mod

PUB_TIME_TZ_NOTE = "推定 CST"
AFFECT_TXT_DISCLAIMER = "金十来源口径，不构成买卖建议"
EXCHANGE_HOLIDAYS_REL = Path("news_hub_v2") / "exchange_holidays.json"


def normalize_as_of_cst(value: str | None) -> str | None:
    if value is None or str(value).strip() == "":
        return None
    return store_mod.fmt_cst(store_mod.parse_cst(str(value)))


def week_key_for_date(day: date) -> str:
    monday = day - timedelta(days=day.weekday())
    return monday.isoformat()


def week_key_for_pub_time(pub_time: str) -> str:
    text = str(pub_time).strip()
    if "T" in text:
        day = datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(CN_TZ).date()
    else:
        day = datetime.strptime(text[:16], "%Y-%m-%d %H:%M").date()
    return week_key_for_date(day)


def load_exchange_holidays(data_dir: Path | str) -> dict[str, list[dict[str, str]]]:
    """读取可选的本地交易所休市表（data_dir/news_hub_v2/exchange_holidays.json）。

    格式: {"2027-01-01": {"SSE": "元旦休市", "SZSE": "元旦休市"}}；
    不存在或非法时返回空表，不影响金十日历主链路。
    """
    path = Path(data_dir) / EXCHANGE_HOLIDAYS_REL
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[dict[str, str]]] = {}
    for day, mapping in raw.items():
        if not isinstance(day, str) or not isinstance(mapping, dict):
            continue
        items: list[dict[str, str]] = []
        for exchange, reason in sorted(mapping.items(), key=lambda kv: str(kv[0])):
            items.append({"exchange": str(exchange), "reason": str(reason or "休市")})
        if items:
            out[day] = items
    return dict(sorted(out.items()))


def normalize_holidays(
    holidays: dict[str, Any] | None,
) -> dict[str, list[dict[str, str]]]:
    if not holidays:
        return {}
    out: dict[str, list[dict[str, str]]] = {}
    for day, mapping in sorted(holidays.items(), key=lambda kv: str(kv[0])):
        items: list[dict[str, str]] = []
        if isinstance(mapping, dict):
            for exchange, reason in sorted(mapping.items(), key=lambda kv: str(kv[0])):
                items.append({"exchange": str(exchange), "reason": str(reason or "休市")})
        elif isinstance(mapping, (list, tuple)):
            for item in mapping:
                if isinstance(item, dict):
                    items.append(
                        {
                            "exchange": str(item.get("exchange", "")),
                            "reason": str(item.get("reason", "休市")),
                        }
                    )
                else:
                    items.append({"exchange": str(item), "reason": "休市"})
        elif mapping:
            items.append({"exchange": "交易所", "reason": str(mapping)})
        if items:
            out[str(day)] = items
    return out


def annotate_calendar_entry(entry: dict[str, Any]) -> dict[str, Any]:
    out = dict(entry)
    out["pub_time_tz_note"] = PUB_TIME_TZ_NOTE
    out["affect_txt_disclaimer"] = AFFECT_TXT_DISCLAIMER
    out.setdefault("source", "jin10_mcp")
    return out


def overlay_exchange_holidays(
    entries: list[dict[str, Any]],
    holidays: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, str]]]]:
    """把交易所休市表叠加到日历条目与周视图上（不改动条目原始字段）。"""
    normalized = normalize_holidays(holidays)
    entry_dates = []
    for entry in entries:
        pub = str(entry.get("pub_time") or "")
        if len(pub) >= 10:
            entry_dates.append(pub[:10])
    if entry_dates:
        week_starts: list[date] = []
        week_ends: list[date] = []
        for day_text in entry_dates:
            try:
                day_value = date.fromisoformat(day_text)
            except ValueError:
                continue
            monday = day_value - timedelta(days=day_value.weekday())
            week_starts.append(monday)
            week_ends.append(monday + timedelta(days=6))
        if week_starts:
            start = min(week_starts).isoformat()
            end = max(week_ends).isoformat()
        else:
            start, end = min(entry_dates), max(entry_dates)
        week_holidays = {
            day: items for day, items in normalized.items() if start <= day <= end
        }
    else:
        week_holidays = dict(normalized)
    annotated: list[dict[str, Any]] = []
    for entry in entries:
        item = annotate_calendar_entry(entry)
        day = str(item.get("pub_time") or "")[:10]
        closed = week_holidays.get(day, [])
        item["exchange_holidays"] = closed
        item["exchange_closed"] = bool(closed)
        annotated.append(item)
    return annotated, week_holidays


def save_calendar_snapshot(
    store: store_mod.Jin10Store,
    entries: list[dict[str, Any]],
    *,
    now: datetime,
    holidays: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """把已通过四层校验的日历条目写入只追加版本链并返回最新视图。"""
    if not entries:
        return {
            "entries": [],
            "new_revisions": 0,
            "week_key": None,
            "pub_time_tz_note": PUB_TIME_TZ_NOTE,
            "affect_txt_disclaimer": AFFECT_TXT_DISCLAIMER,
            "exchange_holidays": {},
            "snapshot_identity": "empty",
            "is_historical": False,
            "snapshot_kind": "latest",
            "fetched_at_cst": store_mod.fmt_cst(now),
        }
    week_key = week_key_for_pub_time(entries[0]["pub_time"])
    stored = store.store_calendar_revisions(
        entries,
        week_key=week_key,
        as_of_cst=store_mod.fmt_cst(now),
        fetched_at=now,
        pub_time_tz_note=PUB_TIME_TZ_NOTE,
        affect_txt_disclaimer=AFFECT_TXT_DISCLAIMER,
    )
    annotated, week_holidays = overlay_exchange_holidays(stored["entries"], holidays)
    return {
        "entries": annotated,
        "new_revisions": stored["new_revisions"],
        "week_key": stored["week_key"],
        "pub_time_tz_note": PUB_TIME_TZ_NOTE,
        "affect_txt_disclaimer": AFFECT_TXT_DISCLAIMER,
        "exchange_holidays": week_holidays,
        "snapshot_identity": f"revision-{max((e['revision_id'] for e in annotated), default=0)}",
        "is_historical": False,
        "snapshot_kind": "latest",
        "fetched_at_cst": stored["fetched_at_cst"],
    }


def calendar_view(
    store: store_mod.Jin10Store,
    *,
    as_of_cst: str | None = None,
    revision_id: int | None = None,
    holidays: dict[str, Any] | None = None,
) -> dict[str, Any]:
    normalized_as_of = normalize_as_of_cst(as_of_cst)
    snapshot = store.calendar_snapshot(
        as_of_cst=normalized_as_of,
        revision_id=revision_id,
    )
    annotated, week_holidays = overlay_exchange_holidays(
        snapshot["entries"],
        holidays,
    )
    source_state = store.get_source_state("jin10_mcp") or {}
    if snapshot["is_historical"]:
        last_success_at = max(
            (
                entry.get("fetched_at_cst")
                for entry in snapshot["entries"]
                if entry.get("fetched_at_cst")
            ),
            default=snapshot.get("latest_fetched_at"),
        )
    else:
        last_success_at = source_state.get("last_success_at")
    return {
        "entries": annotated,
        "revision_max": snapshot["revision_max"],
        "latest_revision": snapshot["latest_revision"],
        "latest_fetched_at": snapshot["latest_fetched_at"],
        "is_historical": snapshot["is_historical"],
        "snapshot_kind": snapshot["snapshot_kind"],
        "snapshot_identity": snapshot["snapshot_identity"],
        "snapshot_label": (
            f"历史版本快照（{snapshot['snapshot_identity']}）"
            if snapshot["is_historical"]
            else f"当前最新快照（{snapshot['snapshot_identity']}）"
        ),
        "as_of_cst": snapshot["as_of_cst"],
        "revision_id_filter": snapshot["revision_id_filter"],
        "pub_time_tz_note": PUB_TIME_TZ_NOTE,
        "affect_txt_disclaimer": AFFECT_TXT_DISCLAIMER,
        "exchange_holidays": week_holidays,
        "last_success_at": last_success_at,
    }
