"""分钟覆盖分资产体检与轻量清单摘要（热路径仅读小状态文件，零全量 Parquet 扫描）。

纯 MIT 净室实现：
- 为股票（`kline_minute`）与 ETF（`kline_etf_minute`）各自维护分区级轻量清单
  `date=YYYY-MM-DD/minute-coverage.json`；
- 清单校验签名 `[minute_stamp, daily_stamp, _MANIFEST_VERSION]`，任何分钟或对应日线
  分区更新、或清单版本升级后自动失效，绝不复用陈旧「完整」结论；
- 整日统一端点口径 `bar_convention ∈ {bar_end, bar_start, unknown}`；歧义分区严格判
  `unknown` 且自动补拉入口遇 `unknown` 一律不触发全量补拉（防老库补拉风暴）；
- `summary()` 与 `asset_coverage_summary()` 在热路径上仅执行 `os.stat` + 小 JSON 读取，
  绝不扫描全量分钟 Parquet。
"""
from __future__ import annotations

import json
import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import polars as pl

from app.services.fs_utils import atomic_write_text
from app.services.minute_gaps import (
    BAR_CONVENTIONS,
    BAR_END_MINUTES,
    BAR_START_MINUTES,
    CONVENTION_SOURCE_DECLARED,
    CONVENTION_SOURCE_INFERRED,
    CONVENTION_SOURCE_UNKNOWN,
    FULL_DAY_BARS,
    MINUTE_ASSETS,
    _daily_active_symbols,
    _minute_of_day,
    _read_minute_activity,
    asset_type_for_minute_dir,
    daily_dir_for,
    day_bar_convention,
    minute_dir_for_asset,
    minute_groups,
)

logger = logging.getLogger(__name__)

# 清单版本：整日一致口径与端点防漏检规则升级，旧版 full 结论自动失效
_MANIFEST_VERSION = 3
_MANIFEST_NAME = "minute-coverage.json"
_CONVENTION_META_NAME = "minute-convention.json"
_AUCTION_MINUTE = 9 * 60 + 30


def _manifest(part: Path) -> Path:
    return part.parent / _MANIFEST_NAME


def _stamp(path: Path) -> list[int] | None:
    try:
        st = path.stat()
        return [st.st_mtime_ns, st.st_size, st.st_ino]
    except FileNotFoundError:
        return None


def signature(part: Path) -> list[Any]:
    """返回分区覆盖清单的有效性签名：绑定分钟分区、日线分区、口径声明与清单版本。"""
    daily = daily_dir_for(part.parent.parent) / part.parent.name / "part.parquet"
    return [_stamp(part), _stamp(daily), _stamp(part.parent / _CONVENTION_META_NAME), _MANIFEST_VERSION]


def read_bar_convention(part: Path) -> tuple[str | None, str | None, bool]:
    """读取数据源入口/清单对整日端点口径的显式声明。

    返回 `(bar_convention, convention_source, auction_explicit)`：
    - 仅在声明文件明确给出合法口径时返回 declared；
    - `auction_explicit=True` 表示数据源明示 09:30 为竞价行，需单独记列；
    - 无声明文件返回 `(None, None, False)`，由整日时间戳唯一形态推断或判 unknown；
    - 声明文件存在但读取失败、JSON 损坏、非 dict、字段非法或 `auction_explicit`
      非 JSON bool 时一律 fail-closed 为 `"unknown"`，绝不退回数据推断。
    """
    meta = part.parent / _CONVENTION_META_NAME
    try:
        payload = json.loads(meta.read_bytes())
    except FileNotFoundError:
        return None, None, False
    except (OSError, ValueError, TypeError):
        return "unknown", CONVENTION_SOURCE_UNKNOWN, False
    if not isinstance(payload, dict):
        return "unknown", CONVENTION_SOURCE_UNKNOWN, False
    convention = payload.get("bar_convention")
    source = payload.get("convention_source")
    auction = payload.get("auction_explicit")
    if convention not in ("bar_end", "bar_start", "unknown"):
        return "unknown", CONVENTION_SOURCE_UNKNOWN, False
    if "auction_explicit" in payload and not isinstance(auction, bool):
        return "unknown", CONVENTION_SOURCE_UNKNOWN, False
    if source not in (CONVENTION_SOURCE_DECLARED, CONVENTION_SOURCE_INFERRED, CONVENTION_SOURCE_UNKNOWN):
        source = CONVENTION_SOURCE_DECLARED if convention != "unknown" else CONVENTION_SOURCE_UNKNOWN
    if source == CONVENTION_SOURCE_INFERRED and convention == "unknown":
        return "unknown", CONVENTION_SOURCE_UNKNOWN, False
    return convention, source, auction if isinstance(auction, bool) else False


def declare_bar_convention(
    part: Path,
    *,
    bar_convention: str,
    source: str = CONVENTION_SOURCE_DECLARED,
    auction_explicit: bool = False,
) -> Path:
    """数据源入口显式声明整日端点口径（原子写小 JSON，热路径仅需 stat）。"""
    if bar_convention not in BAR_CONVENTIONS:
        raise ValueError(f"非法 bar_convention: {bar_convention}")
    if source != CONVENTION_SOURCE_DECLARED:
        raise ValueError("显式声明仅允许 convention_source='declared'")
    meta = part.parent / _CONVENTION_META_NAME
    payload = {
        "bar_convention": bar_convention,
        "convention_source": source,
        "auction_explicit": bool(auction_explicit),
    }
    atomic_write_text(meta, json.dumps(payload, ensure_ascii=False, sort_keys=True))
    return meta


def declared_convention_for_frame(part: Path) -> tuple[str, bool]:
    """供缺口扫描读取入口声明：返回 `(declared_label, auction_explicit)`。"""
    declared, source, auction = read_bar_convention(part)
    if declared == "unknown":
        return "unknown", False
    if source == CONVENTION_SOURCE_DECLARED and declared in ("bar_end", "bar_start"):
        return declared, auction
    if declared is None and source is None and part.is_file():
        frame = _read_minute_activity(part, None)
        day = date.fromisoformat(part.parent.name.removeprefix("date="))
        return day_bar_convention(frame, day)
    return "", auction


def inspect_day(
    part: Path,
    stamp: list[Any],
    frame: pl.DataFrame | None = None,
    *,
    checked: tuple[pl.DataFrame, set[str] | None] | None = None,
) -> dict[str, Any]:
    """核对单日分钟覆盖并原子落盘 `minute-coverage.json`。

    - 有活跃日线对照且全部活跃/观测标的覆盖满 240 根 -> `level = "full"`
    - 任一活跃或观测标的覆盖不足 240 根 -> `level = "partial"`
    - 缺失同日同资产日线对照或存在未核实标的 -> `level = "unknown"`
    """
    day = part.parent.name.removeprefix("date=")
    if frame is None:
        frame = _read_minute_activity(part, None)
    declared_conv, declared_source, auction_explicit = read_bar_convention(part)
    auction_rows = (
        int(frame.filter(_minute_of_day(pl.col("datetime")) == _AUCTION_MINUTE).height)
        if "datetime" in frame.columns
        else 0
    )
    declared_label = (
        declared_conv
        if declared_source in (CONVENTION_SOURCE_DECLARED, CONVENTION_SOURCE_UNKNOWN)
        or declared_conv == "unknown"
        else None
    )
    groups_recomputed = False
    if checked is None:
        groups = minute_groups(frame, date.fromisoformat(day), FULL_DAY_BARS)
        active = _daily_active_symbols(daily_dir_for(part.parent.parent), day)
    else:
        groups, active = checked
    if declared_label == "unknown":
        groups = minute_groups(frame, date.fromisoformat(day), FULL_DAY_BARS, declared="unknown")
    elif declared_label in ("bar_end", "bar_start") and not frame.is_empty():
        groups = minute_groups(
            frame,
            date.fromisoformat(day),
            FULL_DAY_BARS,
            declared=declared_label,
            auction_explicit=auction_explicit,
            auction_rows=auction_rows,
        )
        groups_recomputed = True

    conventions = (
        sorted(set(groups["convention"].to_list())) if not groups.is_empty() and "convention" in groups.columns else []
    )
    bar_end_no_auction_degraded = (
        declared_label == "bar_end"
        and not auction_explicit
        and (not groups.is_empty())
        and "convention" in groups.columns
        and (groups["convention"] == "unknown").any()
    )
    declared_data_rejected = (
        declared_label in ("bar_end", "bar_start")
        and not groups.is_empty()
        and (groups["convention"] == "unknown").any()
    )
    mixed_convention = len(conventions) > 1 or "unknown" in conventions
    if (
        declared_label in ("bar_end", "bar_start")
        and not bar_end_no_auction_degraded
        and not declared_data_rejected
    ):
        bar_convention = declared_label
        convention_source = CONVENTION_SOURCE_DECLARED
    elif mixed_convention or declared_label == "unknown" or declared_data_rejected:
        bar_convention = "unknown"
        convention_source = CONVENTION_SOURCE_UNKNOWN
    elif conventions and conventions[0] in ("bar_end", "bar_start"):
        bar_convention = conventions[0]
        convention_source = CONVENTION_SOURCE_INFERRED
    else:
        bar_convention = "unknown"
        convention_source = CONVENTION_SOURCE_UNKNOWN

    complete = (
        set(groups.filter(pl.col("covered") == FULL_DAY_BARS)["symbol"].to_list())
        if not groups.is_empty()
        else set()
    )
    symbols = sorted(groups["symbol"].to_list()) if not groups.is_empty() else []
    observed = (
        set(groups.filter(~pl.col("zero_activity"))["symbol"].to_list())
        if not groups.is_empty()
        else set()
    )
    unverified = observed - (active or set())
    window_declared = declared_label in ("bar_end", "bar_start") and not bar_end_no_auction_degraded
    window_complete = (
        bool(
            window_declared
            and not groups.is_empty()
            and bool(groups["convention"].eq(declared_label).all())
            and bool(groups["covered"].ge(FULL_DAY_BARS).all())
        )
        if window_declared
        else None
    )
    if declared_label == "bar_end" and not auction_explicit and auction_rows > 0:
        window_complete = False
    declared_minutes = set(BAR_END_MINUTES if declared_label == "bar_end" else BAR_START_MINUTES)
    if window_declared and auction_rows > 0:
        declared_extra = {
            int(value)
            for value in frame.select(_minute_of_day(pl.col("datetime"))).to_series().to_list()
        } - declared_minutes
        if declared_extra and (not auction_explicit or declared_extra != {_AUCTION_MINUTE}):
            window_complete = False
    if bar_convention == "unknown" or mixed_convention or bar_end_no_auction_degraded or declared_data_rejected or (
        groups_recomputed and not groups.is_empty() and (groups["convention"] == "unknown").any()
    ):
        level = "unknown"
    elif (
        (
            window_declared
            or declared_label in ("bar_end", "bar_start")
        )
        and window_complete is False
    ) or (observed | (active or set())) - complete:
        level = "partial"
    elif not active or unverified:
        level = "unknown"
    else:
        level = "full"

    result: dict[str, Any] = {
        "date": day,
        "rows": frame.height,
        "symbols": len(symbols),
        "complete_symbols": len(complete),
        "expected_symbols": len(active) if active else None,
        "unverified_symbols": len(unverified),
        "level": level,
        "bar_convention": bar_convention,
        "convention_source": convention_source,
        "auction_explicit": bool(auction_explicit),
        "auction_rows": (
            int(
                frame.filter(
                    _minute_of_day(pl.col("datetime")) == _AUCTION_MINUTE
                ).height
            )
            if "datetime" in frame.columns
            else 0
        ),
        "checks": {
            "row_count_sufficient": bool(symbols) and frame.height >= FULL_DAY_BARS * len(symbols),
            "window_complete": bool(window_complete)
            if window_complete is not None
            else bool(symbols) and len(complete) == len(symbols) and not mixed_convention,
            "market_data_delivered": bool(observed) and (
                active is None or bool(observed & set(active))
            ),
        },
    }
    if stamp[0] is not None and stamp == signature(part):
        try:
            atomic_write_text(
                _manifest(part),
                json.dumps({"stamp": stamp, "symbols": symbols, "result": result}, ensure_ascii=False),
            )
        except OSError:
            logger.warning("无法保存 %s 分钟覆盖摘要", day)
    else:
        result["level"] = "unknown"
    return result


def list_partition_days(folder: Path) -> list[str]:
    """仅列目录名提取有序交易日列表，不读任何 Parquet。"""
    if not folder.is_dir():
        return []
    days: list[str] = []
    for child in folder.iterdir():
        if child.is_dir() and child.name.startswith("date="):
            day_str = child.name.removeprefix("date=")
            try:
                date.fromisoformat(day_str)
            except ValueError:
                continue
            days.append(day_str)
    days.sort()
    return days


def summary(folder: Path, days: list[str] | None = None) -> dict[str, Any]:
    """热路径汇总：仅 stat + 读取轻量 `minute-coverage.json`，严禁扫描 Parquet。"""
    day_list = sorted(days) if days is not None else list_partition_days(folder)
    full: list[str] = []
    partial_dates: list[str] = []
    unknown_dates: list[str] = []
    rows = 0
    checked = 0
    symbols: set[str] = set()

    for day in day_list:
        part = folder / f"date={day}" / "part.parquet"
        manifest = _manifest(part)
        try:
            saved = json.loads(manifest.read_bytes())
            if not isinstance(saved, dict) or saved.get("stamp") != signature(part):
                unknown_dates.append(day)
                continue
            row = saved.get("result")
            if not isinstance(row, dict) or row.get("date") != day:
                unknown_dates.append(day)
                continue
            raw_rows = row.get("rows", 0)
            if isinstance(raw_rows, bool) or not isinstance(raw_rows, int) or raw_rows < 0:
                unknown_dates.append(day)
                continue
            raw_symbols = saved.get("symbols")
            if not isinstance(raw_symbols, list) or not all(
                isinstance(s, str) and s for s in raw_symbols
            ):
                unknown_dates.append(day)
                continue
            level = row.get("level")
            if level not in ("full", "partial", "unknown"):
                unknown_dates.append(day)
                continue
            # 全部字段校验通过后再合并汇总，避免半损坏 manifest 污染 symbols/rows
            symbols.update(raw_symbols)
            rows += raw_rows
            checked += 1
            if level == "full":
                full.append(day)
            elif level == "partial":
                partial_dates.append(day)
            else:
                unknown_dates.append(day)
        except (OSError, KeyError, ValueError, TypeError):
            unknown_dates.append(day)
            continue

    return {
        "asset_type": asset_type_for_minute_dir(folder),
        "rows": rows,
        "symbols_covered": len(symbols),
        "trading_days": len(day_list),
        "earliest_date": day_list[0] if day_list else None,
        "latest_date": day_list[-1] if day_list else None,
        "checked_days": checked,
        "full_days": len(full),
        "partial_days": len(partial_dates),
        "unknown_days": len(unknown_dates),
        "earliest_full": full[0] if full else None,
        "latest_full": full[-1] if full else None,
        "partial_dates": partial_dates,
        "unknown_dates": unknown_dates,
        "manifest_version": _MANIFEST_VERSION,
    }


def asset_coverage_summary(
    data_dir: Path | str,
    *,
    assets: tuple[str, ...] = MINUTE_ASSETS,
) -> dict[str, dict[str, Any]]:
    """按股票与 ETF 分别返回分钟覆盖摘要（热路径仅读轻量清单）。"""
    root = Path(data_dir)
    out: dict[str, dict[str, Any]] = {}
    for asset in assets:
        folder = minute_dir_for_asset(root, asset)
        out[asset] = summary(folder)
    return out


def refresh_partition_manifest(part: Path) -> dict[str, Any] | None:
    """对单个分钟分区刷新覆盖清单（仅在写盘后或显式体检时调用）。"""
    stamp = signature(part)
    if stamp[0] is None:
        return None
    return inspect_day(part, stamp)


@dataclass
class MinuteAudit:
    """分钟同步/回填的增量计数与逐日核实审计器。"""

    received: int = 0
    rejected: int = 0
    added: int = 0
    updated: int = 0
    symbols: set[str] = field(default_factory=set)
    parts: set[Path] = field(default_factory=set)
    folders: set[Path] = field(default_factory=set)

    def record(self, part: Path, incoming: pl.DataFrame, old: pl.DataFrame | None) -> None:
        self.parts.add(part)
        self.folders.add(part.parent.parent)
        self.received += incoming.height
        if incoming.is_empty():
            return
        self.symbols.update(incoming["symbol"].unique().to_list())
        keys = ["symbol", "datetime"]
        batch = incoming.unique(subset=keys, keep="last")
        if old is None or old.is_empty():
            self.added += batch.height
            return
        old_scoped = old.filter(pl.col("symbol").is_in(batch["symbol"].unique().implode()))
        if old_scoped.is_empty():
            self.added += batch.height
            return
        aligned = pl.concat([old_scoped, batch], how="diagonal_relaxed")
        before, after = aligned.head(old_scoped.height), aligned.slice(old_scoped.height)
        before = before.unique(subset=keys, keep="last")
        matched = after.join(before, on=keys, how="semi")
        self.added += after.height - matched.height
        self.updated += matched.join(before, on=after.columns, how="anti", nulls_equal=True).height

    def finish(
        self,
        universe: list[str],
        date_range: tuple[date, date] | None = None,
        on_check: Callable[[int, int], None] | None = None,
        trading_calendar: set[date] | None = None,
    ) -> dict[str, Any]:
        """在写锁外按交易日核实覆盖并产出分资产报告。"""
        parts = set(self.parts)
        calendar_unknown = False
        if date_range and self.folders:
            start, end = date_range
            calendar = trading_calendar
            if calendar is None:
                try:
                    from app.services.data_integrity import _trading_calendar

                    calendar = _trading_calendar()
                except Exception:  # noqa: BLE001
                    calendar = None
            for folder in self.folders:
                daily_dir = daily_dir_for(folder)
                if daily_dir.is_dir():
                    for daily in daily_dir.glob("date=*/part.parquet"):
                        day_str = daily.parent.name.removeprefix("date=")
                        if start.isoformat() <= day_str <= end.isoformat():
                            parts.add(folder / daily.parent.name / "part.parquet")
                if calendar is not None:
                    cur = start
                    while cur <= end:
                        if cur in calendar:
                            parts.add(folder / f"date={cur.isoformat()}" / "part.parquet")
                        cur += timedelta(days=1)
                else:
                    calendar_unknown = True

        days: list[dict[str, Any]] = []
        ordered_parts = sorted(parts)
        for index, part in enumerate(ordered_parts, 1):
            if on_check:
                on_check(index, len(ordered_parts))
            day = part.parent.name.removeprefix("date=")
            try:
                stamp = signature(part)
                row = (
                    inspect_day(part, stamp)
                    if stamp[0]
                    else {"date": day, "level": "missing", "rows": 0}
                )
            except (OSError, ValueError, pl.exceptions.PolarsError):
                logger.warning("无法核对 %s 的分钟覆盖", day)
                row = {"date": day, "level": "unknown"}
            days.append({"asset_type": asset_type_for_minute_dir(part.parent.parent), **row})

        returned = len(self.symbols.intersection(universe))
        partial = (
            self.rejected > 0
            or calendar_unknown
            or returned < len(universe)
            or not days
            or any(d.get("level") != "full" for d in days)
        )
        return {
            "minute_rows": self.added + self.updated,
            "minute_received": self.received,
            "minute_added": self.added,
            "minute_source_rows": self.received + self.rejected,
            "minute_rejected": self.rejected,
            "minute_updated": self.updated,
            "minute_skipped": max(0, self.received - self.added - self.updated),
            "symbols_covered": returned,
            "symbols_missing": max(0, len(universe) - returned),
            "minute_requested": len(universe),
            "distinct_days": len({d["date"] for d in days if d.get("rows")}),
            "coverage_by_day": days,
            "coverage_status": "partial" if partial else "full",
        }
