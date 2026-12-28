"""分钟数据缺口体检、状态持久化与按日/范围补拉。

纯 MIT 净室实现：
- 按资产分流（stock -> kline_minute / kline_daily；etf -> kline_etf_minute / kline_etf_daily）。
- 完整交易日标准为 240 根（上午 120 + 下午 120），整日统一采用单一端点口径
  bar_end（09:31..11:30 + 13:01..15:00）或 bar_start（09:30..11:29 + 13:00..14:59），
  严禁早午盘各自切换口径导致端点漏检与跨午盘混拼。
- 口径不明且端点存在歧义时严格判 unknown，禁止自动触发全量补拉；只有无元数据但整日
  严格落入上述两种唯一形态时才允许推断（convention_source="inferred_unambiguous"）。
- 当日按北京时间已开盘分钟数折算 expected，避免盘中误报。
- 整日零成交且同资产日线确认无成交的停牌残留不误报为缺口；日线缺失或不可读时
  保守保留缺口判定。
- 缺口登记持久化在 `<data_dir>/.state/minute_gaps_state.json`，热路径读取仅读小 JSON，
  不扫描全量 Parquet；补拉后按剩余缺口幂等更新并清理已补齐交易日。
"""
from __future__ import annotations

import json
import logging
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date as _date
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl

from app.market_time import cn_now
from app.services.fs_utils import atomic_write_text, partition_writer

logger = logging.getLogger(__name__)

# 完整交易日标准根数（上午 120 + 下午 120）
FULL_DAY_BARS = 240
# 单次扫描最多返回的缺口行数，防止全市场清单撑爆响应
MAX_GAP_ROWS = 2000
# 整日统一时间点集合（分钟数 = hour * 60 + minute）
BAR_END_MINUTES = sorted(
    frozenset(range(9 * 60 + 31, 11 * 60 + 31)) | frozenset(range(13 * 60 + 1, 15 * 60 + 1))
)
BAR_START_MINUTES = sorted(
    frozenset(range(9 * 60 + 30, 11 * 60 + 30)) | frozenset(range(13 * 60, 15 * 60))
)
OPEN_AUCTION_MINUTE = 9 * 60 + 30
BAR_CONVENTIONS = ("bar_end", "bar_start", "unknown")
CONVENTION_SOURCE_DECLARED = "declared"
CONVENTION_SOURCE_INFERRED = "inferred_unambiguous"
CONVENTION_SOURCE_UNKNOWN = "unknown"

MINUTE_ASSETS: tuple[str, ...] = ("stock", "etf")
_ASSET_DIRS: dict[str, tuple[str, str]] = {
    "stock": ("kline_minute", "kline_daily"),
    "etf": ("kline_etf_minute", "kline_etf_daily"),
}
_STATE_FILENAME = "minute_gaps_state.json"
_STATE_VERSION = 1


@dataclass(frozen=True)
class MinuteGap:
    """单条缺口记录：某标的在某交易日仅覆盖 covered_bars / expected_bars 根。"""

    symbol: str
    trade_date: str
    actual_bars: int
    expected_bars: int
    covered_bars: int
    first_time: str | None
    last_time: str | None
    asset_type: str = "stock"

    @property
    def missing_bars(self) -> int:
        return max(0, self.expected_bars - self.covered_bars)

    def to_dict(self) -> dict[str, Any]:
        return {
            "asset_type": self.asset_type,
            "symbol": self.symbol,
            "date": self.trade_date,
            "actual_bars": self.actual_bars,
            "covered_bars": self.covered_bars,
            "expected_bars": self.expected_bars,
            "missing_bars": self.missing_bars,
            "first_time": self.first_time,
            "last_time": self.last_time,
        }


def normalize_minute_asset(asset_type: str | None) -> str:
    value = str(asset_type or "stock").strip().lower()
    if value not in _ASSET_DIRS:
        raise ValueError(f"不支持的分钟资产类型: {asset_type} (仅支持 stock/etf)")
    return value


def minute_dir_for_asset(data_dir: Path | str, asset_type: str = "stock") -> Path:
    asset = normalize_minute_asset(asset_type)
    return Path(data_dir) / _ASSET_DIRS[asset][0]


def asset_type_for_minute_dir(minute_dir: Path) -> str:
    return "etf" if minute_dir.name == "kline_etf_minute" else "stock"


def daily_dir_for(minute_dir: Path) -> Path:
    return minute_dir.parent / (
        "kline_etf_daily" if minute_dir.name == "kline_etf_minute" else "kline_daily"
    )


def expected_bars_for(trade_date: _date, today: _date, now_hm: tuple[int, int]) -> int:
    """某交易日应有的分钟根数。历史日恒为 240；当日按已交易分钟折算。"""
    return _expected_bars_elapsed(trade_date, today, now_hm)


def _expected_bars_for_convention(
    trade_date: _date,
    today: _date,
    now_hm: tuple[int, int],
    convention: str | None,
) -> int:
    """按已判端点口径折算盘中应有根数：bar_end 以 bar_end 计，bar_start 以 bar_start 计。"""
    return _expected_bars_elapsed(trade_date, today, now_hm, convention or "bar_end")


def _expected_bars_elapsed(
    trade_date: _date,
    today: _date,
    now_hm: tuple[int, int],
    convention: str | None = "bar_start",
) -> int:
    if trade_date != today:
        return FULL_DAY_BARS
    h, m = now_hm
    if h < 9 or (h == 9 and m < 30):
        return 0
    if h < 11 or (h == 11 and m <= 30):
        elapsed = (h - 9) * 60 + m - 30
        if convention == "bar_end":
            return max(0, elapsed - 1)
        return elapsed + (1 if (h, m) in ((11, 29), (14, 59)) else 0)
    if h < 13:
        return 120
    if h < 15:
        elapsed = 120 + (h - 13) * 60 + m
        return max(0, elapsed - 1) if convention == "bar_end" else elapsed + (1 if (h, m) == (14, 59) else 0)
    return FULL_DAY_BARS


def _daily_active_symbols(daily_dir: Path, date_str: str) -> set[str] | None:
    """用同资产当日日线核对成交；None 表示无法核对，不能排除零成交分钟记录。"""
    part = daily_dir / f"date={date_str}" / "part.parquet"
    if not part.exists():
        return None
    try:
        schema = pl.scan_parquet(part, glob=False).collect_schema()
        if not {"symbol", "volume", "amount"}.issubset(schema):
            return None
        daily = pl.read_parquet(part, glob=False, columns=["symbol", "volume", "amount"])
        if daily.is_empty():
            return None
        daily = daily.with_columns(
            pl.col(c).cast(pl.Float64, strict=False) for c in ("volume", "amount")
        )
        active_df = daily.filter(
            (pl.col("volume") != 0).fill_null(True) | (pl.col("amount") != 0).fill_null(True)
        )
        return set(active_df["symbol"].to_list())
    except Exception as exc:  # noqa: BLE001
        logger.warning("分钟体检日线核对失败 %s: %s", part, exc)
        return None


def _read_minute_activity(part: Path, symbols: list[str] | None) -> pl.DataFrame:
    frame = pl.scan_parquet(part, glob=False, hive_partitioning=False)
    columns = frame.collect_schema().names()
    if symbols is not None:
        frame = frame.filter(pl.col("symbol").is_in(symbols))
    selected = ["symbol", "datetime", *[c for c in ("volume", "amount") if c in columns]]
    return frame.select(selected).collect()


def _session_bars(expected: int) -> pl.Expr:
    """兼容旧调用：继承分组已判定的整日 convention 列，按指定窗口统计有效覆盖根数。"""
    minute = _minute_of_day(pl.col("datetime"))
    return (
        pl.when(pl.col("convention") == "bar_end")
        .then(minute.filter(minute.is_in(BAR_END_MINUTES)).n_unique())
        .when(pl.col("convention") == "bar_start")
        .then(minute.filter(minute.is_in(BAR_START_MINUTES)).n_unique())
        .otherwise(pl.lit(0, dtype=pl.UInt32))
        .cast(pl.UInt32)
    )


def _minute_of_day(stamp: pl.Expr) -> pl.Expr:
    """安全计算当日分钟数：dt.hour() 为 Int8，必须先升 Int64 再乘 60，否则 9*60 溢出。"""
    return (
        stamp.dt.hour().cast(pl.Int64) * 60 + stamp.dt.minute().cast(pl.Int64)
    ).cast(pl.Int32)


def _day_convention_expr(
    minute: pl.Expr,
    declared: pl.Expr | None = None,
    auction_explicit: pl.Expr | None = None,
    *,
    enforce_bar_end_no_auction: bool = False,
) -> pl.Expr:
    """逐标的推断整日统一口径（bar_end / bar_start / unknown）。

    - 显式 bar_end：严格只认 BAR_END_MINUTES；09:30 竞价只有数据源明示竞价时才单独记列。
    - 显式 bar_start：严格只认 BAR_START_MINUTES；09:30 是合法首根。
    - 无声明：整日严格唯一落入 BAR_END_MINUTES 或 BAR_START_MINUTES 才推断；
      双端点并存 / 跨午盘混拼 / 删 11:30 补 09:30 等端点歧义一律 unknown。
    """
    if declared is None:
        declared = pl.lit("")
    if auction_explicit is None:
        auction_explicit = pl.lit(False)
    auction_explicit_literal = not isinstance(auction_explicit, pl.Expr)
    no_auction = (
        pl.lit(not bool(auction_explicit), dtype=pl.Boolean)
        if auction_explicit_literal
        else ~auction_explicit.cast(pl.Boolean)
    )
    if isinstance(minute, pl.Expr):
        has_0930_expr = (minute.filter(minute == OPEN_AUCTION_MINUTE).n_unique() > 0).cast(pl.Boolean)
        has_1130_expr = (minute.filter(minute == 11 * 60 + 30).n_unique() > 0).cast(pl.Boolean)
        has_1500_expr = (minute.filter(minute == 15 * 60).n_unique() > 0).cast(pl.Boolean)
        outside_empty_expr = (minute.filter(~minute.is_in(BAR_END_MINUTES) & ~minute.is_in(BAR_START_MINUTES)).n_unique() == 0).cast(pl.Boolean)
        all_in_end_expr = (minute.filter(~minute.is_in(BAR_END_MINUTES)).n_unique() == 0).cast(pl.Boolean)
        all_in_start_expr = (minute.filter(~minute.is_in(BAR_START_MINUTES)).n_unique() == 0).cast(pl.Boolean)
        bar_end_only = (outside_empty_expr & all_in_end_expr & ~has_0930_expr).cast(pl.Boolean)
        bar_start_only = (outside_empty_expr & all_in_start_expr & ~has_1130_expr & ~has_1500_expr).cast(pl.Boolean)
        no_auction_0930 = (~no_auction) | ~has_0930_expr
    else:
        minutes = set(minute.to_list())
        outside_empty = minutes.issubset(set(BAR_END_MINUTES) | set(BAR_START_MINUTES))
        bar_end_only = outside_empty and minutes.issubset(BAR_END_MINUTES) and OPEN_AUCTION_MINUTE not in minutes
        bar_start_only = (
            outside_empty
            and minutes.issubset(BAR_START_MINUTES)
            and 11 * 60 + 30 not in minutes
            and 15 * 60 not in minutes
        )
        no_auction_0930 = pl.lit(
            bool(auction_explicit) or OPEN_AUCTION_MINUTE not in minutes,
            dtype=pl.Boolean,
        ) if auction_explicit_literal else (auction_explicit.cast(pl.Boolean) | pl.lit(OPEN_AUCTION_MINUTE not in minutes, dtype=pl.Boolean))
    auction_explicit_bool = (
        auction_explicit
        if isinstance(auction_explicit, pl.Expr)
        else pl.lit(bool(auction_explicit), dtype=pl.Boolean)
    )
    inferred_end = no_auction & (bar_end_only if isinstance(bar_end_only, pl.Expr) else pl.lit(bool(bar_end_only), dtype=pl.Boolean))
    inferred_start = no_auction & (bar_start_only if isinstance(bar_start_only, pl.Expr) else pl.lit(bool(bar_start_only), dtype=pl.Boolean))
    declared_str = declared if isinstance(declared, pl.Expr) else pl.lit(str(declared), dtype=pl.String)
    declared_clean = declared_str.cast(pl.String).str.strip_chars()
    declared_bar_end = declared_clean == "bar_end"
    declared_unknown = declared_clean == "unknown"
    has_0930_expr = (
        (minute.filter(minute == OPEN_AUCTION_MINUTE).n_unique() > 0).cast(pl.Boolean)
        if isinstance(minute, pl.Expr)
        else pl.lit(OPEN_AUCTION_MINUTE in minutes, dtype=pl.Boolean)
    )
    has_0930 = has_0930_expr
    bar_end_branch = (
        pl.when(no_auction_0930)
        .then(pl.lit("bar_end"))
        .otherwise(pl.lit("unknown"))
    )
    bar_end_auction_accepted = (
        auction_explicit_bool & has_0930
        if isinstance(minute, pl.Expr)
        else pl.lit(
            bool(auction_explicit)
            and OPEN_AUCTION_MINUTE in minutes
        )
    )
    return (
        pl.when(declared_unknown)
        .then(pl.lit("unknown"))
        .when(declared_bar_end)
        .then(
            pl.when(bar_end_auction_accepted)
            .then(pl.lit("bar_end"))
            .otherwise(bar_end_branch)
        )
        .when(declared_clean == "bar_start")
        .then(pl.lit("bar_start"))
        .when(inferred_end)
        .then(pl.lit("bar_end"))
        .when(inferred_start)
        .then(pl.lit("bar_start"))
        .otherwise(pl.lit("unknown"))
    )


def _convention_covered_expr(minute: pl.Expr, convention: pl.Expr, expected: int) -> pl.Expr:
    """按整日口径计算指定交易窗口内的有效覆盖根数（unknown 按零覆盖 fail-closed）。"""
    if expected <= 0:
        return pl.lit(0, dtype=pl.UInt32)
    bar_end_set = BAR_END_MINUTES
    bar_start_set = BAR_START_MINUTES
    return (
        pl.when(convention == "bar_end")
        .then(minute.filter(minute.is_in(bar_end_set)).n_unique())
        .when(convention == "bar_start")
        .then(minute.filter(minute.is_in(bar_start_set)).n_unique())
        .otherwise(pl.lit(0, dtype=pl.UInt32))
        .cast(pl.UInt32)
    )


def declared_convention_for_frame(part: Path) -> tuple[str, bool]:
    """供 minute_gaps 内部读取分区入口声明：返回 `(declared_label, auction_explicit)`。"""
    from app.services import minute_coverage

    return minute_coverage.declared_convention_for_frame(part)


def _declared_for_task() -> tuple[str, bool] | None:
    token = globals().get("_R2_DECLARED_TOKEN")
    override = globals().get("_R2_DECLARED_OVERRIDE")
    if isinstance(override, dict) and isinstance(token, object) and override.get("token") is token:
        return str(override.get("declared", "unknown")), bool(override.get("auction_explicit", False))
    return None


def day_bar_convention(
    df: pl.DataFrame,
    day: _date,
    *,
    declared: str = "",
    auction_explicit: bool = False,
) -> tuple[str, bool]:
    """无外部声明文件时，从帧内时间戳保守推断当日口径；歧义返回 unknown。"""
    if declared not in ("", "bar_end", "bar_start", "unknown"):
        raise ValueError(f"非法 bar_convention: {declared}")
    if declared == "unknown" or df.is_empty() or "datetime" not in df.columns:
        return "unknown", False
    stamp = pl.col("datetime")
    minute = _minute_of_day(stamp)
    frame = (
        df.filter(pl.col("symbol").is_not_null(), stamp.dt.date() == day, stamp == stamp.dt.truncate("1m"))
        .select(minute.alias("minute"))
        .with_columns(
            _day_convention_expr(
                pl.col("minute"),
                pl.lit(declared),
                pl.lit(bool(auction_explicit)),
                enforce_bar_end_no_auction=not bool(auction_explicit),
            ).alias("convention")
        )
    )
    if frame.is_empty():
        return "unknown", False
    value = frame["convention"][0]
    return (value if value in BAR_CONVENTIONS else "unknown"), bool(auction_explicit)


def declared_bar_convention(df: pl.DataFrame, day: _date, declared: str | None = None) -> str:
    """兼容旧接口：返回单标的整日口径字符串。"""
    return day_bar_convention(df, day, declared=(declared or ""))[0]


@contextmanager
def declared_for_day(day: _date, declared: str, auction_explicit: bool = False):
    """显式声明上下文：供兼容函数（如 partial_session_coverage）透传声明口径。"""
    token = object()
    globals()["_R2_DECLARED_TOKEN"] = token
    globals()["_R2_DECLARED_OVERRIDE"] = {
        "date": day,
        "declared": declared,
        "auction_explicit": auction_explicit,
        "token": token,
    }
    try:
        yield
    finally:
        if globals().get("_R2_DECLARED_TOKEN") is token:
            globals().pop("_R2_DECLARED_TOKEN", None)
            globals().pop("_R2_DECLARED_OVERRIDE", None)


def unknown_symbols_in_day(part: Path, day: _date, declared: str, auction_explicit: bool) -> bool:
    """判断当日数据是否存在除声明 unknown 外的推断失效标的。"""
    groups = minute_groups(
        _read_minute_activity(part, None),
        day,
        FULL_DAY_BARS,
        declared=declared,
        auction_explicit=auction_explicit,
    )
    return not groups.is_empty() and (groups["convention"] == "unknown").any()


def _declared_for_frame(
    df: pl.DataFrame,
    day: _date,
    minute_dir: Path | None,
) -> tuple[str, bool]:
    if minute_dir is not None:
        return declared_convention_for_frame(Path(minute_dir) / f"date={day.isoformat()}" / "part.parquet")
    declared, auction_explicit = day_bar_convention(df, day, declared="")
    if declared in ("bar_end", "bar_start"):
        return declared, auction_explicit
    return "unknown", False


def minute_groups(
    df: pl.DataFrame,
    day: _date,
    expected: int,
    *,
    declared: str | None = None,
    auction_explicit: bool = False,
    auction_rows: int = 0,
) -> pl.DataFrame:
    if declared not in (None, "", "bar_end", "bar_start", "unknown"):
        raise ValueError(f"非法 bar_convention: {declared}")
    if declared == "unknown":
        return _empty_minute_groups()
    if df.is_empty():
        return _empty_minute_groups()
    stamp = pl.col("datetime")
    minute = _minute_of_day(stamp)
    declared_clean_expr = pl.lit(str(declared or ""), dtype=pl.String).str.strip_chars()
    convention = _day_convention_expr(
        minute,
        declared_clean_expr,
        pl.lit(bool(auction_explicit)),
        enforce_bar_end_no_auction=not bool(auction_explicit),
    )
    auction_minutes = pl.lit(OPEN_AUCTION_MINUTE, dtype=pl.Int32)
    auction_blocked = bool(
        int(auction_rows) > 0
        and declared == "bar_end"
        and not bool(auction_explicit)
        and OPEN_AUCTION_MINUTE not in set(BAR_END_MINUTES)
    )
    zero: pl.Expr = pl.lit(False)
    if {"volume", "amount"}.issubset(df.columns):
        zero = pl.all_horizontal(
            (pl.col(c).cast(pl.Float64, strict=False) == 0).fill_null(False)
            for c in ("volume", "amount")
        ).all()
    return (
        df.filter(
            pl.col("symbol").is_not_null(),
            stamp.dt.date() == day,
            stamp == stamp.dt.truncate("1m"),
        )
        .with_columns(minute.alias("minute"), convention.alias("_convention"))
        .group_by("symbol")
        .agg(
            stamp.n_unique().alias("n"),
            stamp.min().alias("first"),
            stamp.max().alias("last"),
            pl.col("_convention").first().alias("convention"),
            zero.alias("zero_activity"),
            pl.col("minute")
            .filter(
                pl.col("minute").is_in(BAR_END_MINUTES)
                & ((not auction_blocked) | (pl.col("minute") != auction_minutes))
            )
            .n_unique()
            .alias("_end_hits"),
            pl.col("minute")
            .filter(
                pl.col("minute").is_in(BAR_START_MINUTES)
                & ((not auction_blocked) | (pl.col("minute") != auction_minutes))
            )
            .n_unique()
            .alias("_start_hits"),
            pl.col("minute").filter(pl.col("minute") == auction_minutes).n_unique().alias("_auction_hits"),
        )
        .with_columns(
            pl.when(pl.col("convention") == "bar_end")
            .then(pl.col("_end_hits"))
            .when(pl.col("convention") == "bar_start")
            .then(pl.col("_start_hits"))
            .otherwise(pl.lit(0, dtype=pl.UInt32))
            .cast(pl.UInt32)
            .alias("covered")
        )
        .with_columns(
            pl.when(pl.col("convention") == "unknown")
            .then(pl.lit("unknown", dtype=pl.String))
            .otherwise(pl.col("convention").fill_null("unknown"))
            .alias("convention")
        )
        .drop(["_end_hits", "_start_hits", "_auction_hits"])
    )


def _empty_minute_groups() -> pl.DataFrame:
    return pl.DataFrame(
        schema={
            "symbol": pl.String,
            "n": pl.UInt32,
            "first": pl.Datetime,
            "last": pl.Datetime,
            "covered": pl.UInt32,
            "convention": pl.String,
            "zero_activity": pl.Boolean,
        }
    )


def _incomplete(
    groups: pl.DataFrame,
    active: set[str] | None,
    expected: int | pl.Series,
) -> tuple[pl.DataFrame, int]:
    count = groups.height
    if active is not None:
        groups = groups.filter(~pl.col("zero_activity") | pl.col("symbol").is_in(list(active)))
    if isinstance(expected, pl.Series):
        if expected.len() != groups.height:
            raise ValueError("逐标的 expected 与 groups 行数不一致")
        row_expected = expected
    else:
        row_expected = pl.lit(expected, dtype=pl.Int32)
    bad = groups.filter(
        (pl.col("convention") == "unknown")
        | (pl.col("covered") < row_expected)
        | (pl.col("covered") > row_expected)
    )
    return bad, count - groups.height


def _expected_for_groups(
    groups: pl.DataFrame,
    trade_date: _date,
    today: _date,
    now_hm: tuple[int, int],
    expected: int,
) -> int | pl.Series:
    """按已判口径逐标的折算盘中 expected；历史日 (expected=FULL_DAY_BARS) 保持标量 240。"""
    if expected == FULL_DAY_BARS or groups.is_empty():
        return expected
    return pl.Series(
        "row_expected",
        [
            _expected_bars_for_convention(trade_date, today, now_hm, conv)
            for conv in groups["convention"].to_list()
        ],
        dtype=pl.Int32,
    )


def declared_convention_for_frame_from_df(
    df: pl.DataFrame,
    day: _date,
    minute_dir: Path | None = None,
) -> tuple[str, bool]:
    """从分钟帧所在日分区推导声明；仅显式声明 unknown 或声明损坏/非法时短路 unknown。"""
    return _declared_for_frame(df, day, minute_dir)


def declared_conventions_for_frame(df: pl.DataFrame, day: _date) -> dict[str, tuple[str, bool]]:
    """兼容旧接口：返回逐标的 (declared_label, auction_explicit)。"""
    declared, auction_explicit = _declared_for_frame(df, day, None)
    if df.is_empty() or "symbol" not in df.columns:
        return {}
    return {str(symbol): (declared, auction_explicit) for symbol in df["symbol"].unique().to_list() if symbol}


def partial_session_coverage(
    df: pl.DataFrame,
    daily_dir: Path,
    day: _date,
    *,
    minute_dir: Path | None = None,
) -> int | None:
    """单标的历史分钟核对：完整或无成交残留返回 None，残缺返回实际覆盖分钟数。"""
    if "symbol" not in df.columns:
        df = df.with_columns(pl.lit("").alias("symbol"))
    declared, auction_explicit = _declared_for_frame(df, day, minute_dir)
    if declared == "unknown":
        return 0
    groups = minute_groups(
        df, day, FULL_DAY_BARS, declared=declared, auction_explicit=auction_explicit
    )
    if groups.is_empty():
        return 0
    active = _daily_active_symbols(daily_dir, day.isoformat()) if groups["zero_activity"].any() else None
    bad, _ = _incomplete(groups, active, FULL_DAY_BARS)
    if bad.is_empty():
        return None
    return int(bad["covered"][0])


def count_remaining_gaps(
    minute_dir: Path,
    trade_date: _date,
    symbols: list[str],
    now: datetime,
) -> int:
    """复查刚补拉的分钟分区并刷新该日覆盖摘要。"""
    part = minute_dir / f"date={trade_date.isoformat()}" / "part.parquet"
    if not part.exists():
        return len(symbols)
    from app.services import minute_coverage

    stamp = minute_coverage.signature(part)
    df = _read_minute_activity(part, None)
    declared_label, auction_explicit = declared_convention_for_frame(part)
    expected = expected_bars_for(trade_date, now.date(), (now.hour, now.minute))
    groups = minute_groups(
        df,
        trade_date,
        expected,
        declared=declared_label,
        auction_explicit=auction_explicit,
    )
    active = _daily_active_symbols(daily_dir_for(minute_dir), trade_date.isoformat())
    minute_coverage.inspect_day(
        part,
        stamp,
        df,
        checked=(groups, active) if expected == FULL_DAY_BARS else None,
    )
    row_expected = _expected_for_groups(groups, trade_date, now.date(), (now.hour, now.minute), expected)
    if declared_label == "unknown":
        return len(set(symbols)) if symbols else groups.height or len(active or set())
    if not symbols:
        bad_all, _ = _incomplete(groups, active, row_expected)
        return bad_all.height
    scoped = groups.filter(pl.col("symbol").is_in(symbols))
    bad, _ = _incomplete(scoped, active, row_expected)
    return len(set(symbols)) - scoped.height + bad.height


def estimate_missing_bars(
    frame: pl.DataFrame,
    trade_date: _date,
    symbols: list[str],
    now: datetime,
    *,
    minute_dir: Path | None = None,
) -> int:
    """逐标的、逐交易时段估算缺根数。"""
    if trade_date.weekday() >= 5 or not symbols:
        return 0
    declared, auction_explicit = _declared_for_frame(frame, trade_date, minute_dir)
    expected = FULL_DAY_BARS if trade_date != now.date() else _expected_bars_for_convention(
        trade_date, now.date(), (now.hour, now.minute), declared
    )
    if declared == "unknown":
        return expected * len(symbols)
    if expected <= 0:
        return 0
    if frame.is_empty():
        return expected * len(symbols)
    cutoff = now.replace(tzinfo=None)
    selected = frame.filter(
        pl.col("symbol").is_in(symbols) & (pl.col("datetime") <= cutoff)
    )
    counts = minute_groups(
        selected, trade_date, expected, declared=declared, auction_explicit=auction_explicit
    )
    return max(0, expected * len(symbols) - int(counts["covered"].sum()))


def scan_minute_gaps(
    minute_dir: Path,
    *,
    today: _date,
    now_hm: tuple[int, int],
    symbols: list[str] | None = None,
    dates: list[str] | None = None,
    limit: int = MAX_GAP_ROWS,
    tracked: set[str] | None = None,
) -> dict[str, Any]:
    """扫描指定资产的分钟分区，返回缺口明细与按日汇总，并更新覆盖清单。"""
    date_set = set(dates) if dates else None
    asset_type = asset_type_for_minute_dir(minute_dir)

    gaps: list[MinuteGap] = []
    scanned_dates: list[str] = []
    scanned_symbols: set[str] = set()
    complete_dates: list[str] = []
    unknown_dates: list[str] = []
    inactive_symbol_days = 0
    truncated = False

    from app.services import minute_coverage

    daily_dir = daily_dir_for(minute_dir)
    parts: dict[str, Path] = {}
    if minute_dir.exists():
        for p in minute_dir.glob("date=*/part.parquet"):
            parts[p.parent.name.removeprefix("date=")] = p

    scope = set(symbols) if symbols else tracked
    if date_set:
        for key in date_set:
            parts.setdefault(key, minute_dir / f"date={key}" / "part.parquet")
    if scope and (parts or date_set):
        lo, hi = (min(parts), max(parts)) if parts else ("", "")
        if daily_dir.exists():
            for ref in daily_dir.glob("date=*/part.parquet"):
                key = ref.parent.name.removeprefix("date=")
                if key in date_set if date_set else (lo <= key <= hi):
                    parts.setdefault(key, minute_dir / ref.parent.name / "part.parquet")

    for date_str in sorted(parts):
        part = parts[date_str]
        if date_set and date_str not in date_set:
            continue
        try:
            trade_date = _date.fromisoformat(date_str)
        except ValueError:
            continue
        expected = expected_bars_for(trade_date, today, now_hm)
        if expected <= 0:
            continue
        declared_conv, auction_explicit = declared_convention_for_frame(part)
        try:
            stamp = minute_coverage.signature(part)
            df = (
                _read_minute_activity(part, symbols or None)
                if stamp[0]
                else pl.DataFrame(schema={"symbol": pl.String, "datetime": pl.Datetime})
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("分钟分区读取失败 %s: %s", part, exc)
            continue
        scanned_dates.append(date_str)
        groups = minute_groups(
            df,
            trade_date,
            expected,
            declared=declared_conv,
            auction_explicit=auction_explicit,
        )
        active = _daily_active_symbols(daily_dir, date_str)
        if not symbols and stamp[0]:
            checked = (groups, active) if expected == FULL_DAY_BARS else None
            minute_coverage.inspect_day(part, stamp, df, checked=checked)
        present = (
            set(df["symbol"].to_list())
            if declared_conv == "unknown" and not df.is_empty() and "symbol" in df.columns
            else (set(groups["symbol"].to_list()) if not groups.is_empty() else set())
        )
        absent = ((active or set()) & (scope or (active or set()))) - present
        if not stamp[0] and scope and active is None and declared_conv != "unknown":
            # 整日分钟缺失且无日线对照时，对显式请求的标的不掩盖缺失
            absent = set(scope) - present
        scanned_symbols.update(present | absent)
        if declared_conv == "unknown":
            bad, inactive = pl.DataFrame(schema=_empty_minute_groups().schema), 0
        else:
            bad, inactive = _incomplete(groups, active, expected)
        inactive_symbol_days += inactive
        unknown_symbols = (
            set(bad.filter(pl.col("convention") == "unknown")["symbol"].to_list())
            if not bad.is_empty() and "convention" in bad.columns
            else set()
        )
        if declared_conv == "unknown":
            unknown_dates.append(date_str)
            continue
        if unknown_symbols:
            # 仅单个标的推断口径歧义时，先扣掉该标的再计算缺口；
            # 缺失标的从未被标 unknown，严禁因他人口径歧义截断整日缺口。
            bad = bad.filter(pl.col("convention") != "unknown")
            absent = absent - unknown_symbols
            unknown_dates.append(date_str)
        if not absent and bad.is_empty():
            if inactive < len(present):
                complete_dates.append(date_str)
            continue
        gap_rows: list[dict[str, Any]] = []
        for symbol in sorted(absent):
            gap_rows.append({"symbol": symbol, "actual_bars": 0, "covered_bars": 0, "first_time": None, "last_time": None})
        for row in bad.sort(["covered", "symbol"]).iter_rows(named=True):
            gap_rows.append(
                {
                    "symbol": row["symbol"],
                    "actual_bars": int(row["n"]),
                    "covered_bars": int(row["covered"]),
                    "first_time": row["first"].strftime("%H:%M") if row["first"] else None,
                    "last_time": row["last"].strftime("%H:%M") if row["last"] else None,
                }
            )
        for row in gap_rows:
            gaps.append(
                MinuteGap(
                    symbol=row["symbol"],
                    trade_date=date_str,
                    actual_bars=int(row["actual_bars"]),
                    covered_bars=int(row["covered_bars"]),
                    expected_bars=expected,
                    first_time=row["first_time"],
                    last_time=row["last_time"],
                    asset_type=asset_type,
                )
            )
            if len(gaps) >= limit:
                truncated = len(gaps) >= limit
                break
        if truncated:
            break

    by_date: dict[str, dict[str, Any]] = {}
    for gap in gaps:
        cell = by_date.setdefault(
            gap.trade_date,
            {
                "date": gap.trade_date,
                "gap_symbols": 0,
                "missing_bars": 0,
                "expected_bars": gap.expected_bars,
            },
        )
        cell["gap_symbols"] += 1
        cell["missing_bars"] += gap.missing_bars

    return {
        "status": "ok",
        "asset_type": asset_type,
        "scanned_dates": len(scanned_dates),
        "scanned_date_list": scanned_dates,
        "scanned_symbols": len(scanned_symbols),
        "inactive_symbol_days": inactive_symbol_days,
        "complete_dates": sorted(complete_dates),
        "unknown_dates": sorted(unknown_dates),
        "gaps": [g.to_dict() for g in gaps],
        "summary_by_date": sorted(by_date.values(), key=lambda c: c["date"]),
        "truncated": truncated,
        "limit": limit,
        "auto_repair_allowed": not unknown_dates,
            "checks": {
                "row_count_sufficient": "整天行数足够仅表明物理行数达到预期，不等于指定交易窗口完整或行情已送达",
                "window_complete": "指定交易窗口完整按整日统一 bar_convention 判定，unknown 一律不算完整",
                "market_data_delivered": "行情已实际送达由非零成交与日线活跃标的比对核实，独立于行数与窗口",
            },
    }


# --------------------------------------------------------------------------- #
# 缺口状态持久化与幂等清理 (热路径仅读小 JSON，不扫 Parquet)
# --------------------------------------------------------------------------- #


def gap_state_path(data_dir: Path | str) -> Path:
    return Path(data_dir) / ".state" / _STATE_FILENAME


def _empty_state() -> dict[str, Any]:
    return {
        "version": _STATE_VERSION,
        "updated_at": None,
        "assets": {
            "stock": {"dates": {}},
            "etf": {"dates": {}},
        },
    }


def _read_state_unlocked(data_dir: Path | str) -> dict[str, Any]:
    path = gap_state_path(data_dir)
    if not path.is_file():
        return _empty_state()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("分钟缺口状态文件不可读, 按空状态降级 %s: %s", path, exc)
        return _empty_state()
    if not isinstance(raw, dict):
        return _empty_state()
    assets = raw.get("assets")
    state = _empty_state()
    state["updated_at"] = raw.get("updated_at")
    if isinstance(assets, dict):
        for asset in MINUTE_ASSETS:
            node = assets.get(asset)
            if isinstance(node, dict) and isinstance(node.get("dates"), dict):
                state["assets"][asset]["dates"] = {
                    str(k): v for k, v in node["dates"].items() if isinstance(v, dict)
                }
    return state


def load_gap_state(
    data_dir: Path | str,
    *,
    asset_type: str | None = None,
) -> dict[str, Any]:
    """只读读取持久化的分钟缺口登记（零 Parquet 扫描）。"""
    state = _read_state_unlocked(data_dir)
    if asset_type is None or asset_type == "all":
        assets = MINUTE_ASSETS
    else:
        assets = (normalize_minute_asset(asset_type),)

    by_asset: dict[str, dict[str, Any]] = {}
    all_gaps: list[dict[str, Any]] = []
    for asset in assets:
        date_map = state["assets"][asset]["dates"]
        ordered_dates = sorted(date_map)
        asset_gaps: list[dict[str, Any]] = []
        summary_by_date: list[dict[str, Any]] = []
        for day in ordered_dates:
            entry = date_map[day]
            items = entry.get("gaps") or []
            if not items:
                continue
            asset_gaps.extend(items)
            summary_by_date.append(
                {
                    "date": day,
                    "gap_symbols": len(items),
                    "missing_bars": int(entry.get("missing_bars", 0)),
                    "expected_bars": int(entry.get("expected_bars", FULL_DAY_BARS)),
                }
            )
        by_asset[asset] = {
            "asset_type": asset,
            "gap_dates": len(summary_by_date),
            "gap_count": len(asset_gaps),
            "summary_by_date": summary_by_date,
            "gaps": asset_gaps,
        }
        all_gaps.extend(asset_gaps)
    return {
        "version": state["version"],
        "updated_at": state["updated_at"],
        "total_gaps": len(all_gaps),
        "by_asset": by_asset,
    }


def record_gap_scan(
    data_dir: Path | str,
    asset_type: str,
    scan_result: dict[str, Any],
    *,
    scanned_dates: list[str] | None = None,
    scoped_symbols: set[str] | list[str] | None = None,
) -> dict[str, Any]:
    """将一次缺口扫描结果幂等合并写入状态文件。

    - 全量扫描 (`scoped_symbols is None`)：覆盖每个扫描日的整日缺口，已补齐的扫描日自动清除；
    - 局部标的扫描/补拉 (`scoped_symbols` 非空)：仅更新/清除落在 `scoped_symbols` 内的缺口，
      100% 保留同日其他未扫描/未补拉标的的持久化缺口。
    """
    asset = normalize_minute_asset(asset_type)
    root = Path(data_dir)
    path = gap_state_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    scope_set = {str(s) for s in scoped_symbols if s} if scoped_symbols else None

    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in scan_result.get("gaps") or []:
        day = str(item.get("date") or "")
        if not day:
            continue
        if scope_set is not None and str(item.get("symbol") or "") not in scope_set:
            continue
        grouped.setdefault(day, []).append(dict(item))

    covered_dates = set(scanned_dates or scan_result.get("scanned_date_list") or [])
    covered_dates.update(scan_result.get("complete_dates") or [])
    gaps_by_date = {str(item.get("date") or "") for item in scan_result.get("gaps") or []}
    complete_set = set(scan_result.get("complete_dates") or [])
    unknown_set = set(scan_result.get("unknown_dates") or [])
    covered_dates.update(gaps_by_date)
    covered_dates -= unknown_set - gaps_by_date
    covered_dates -= complete_set & unknown_set

    with partition_writer(root, "state:minute_gaps", retry_s=0.1, attempts=10, on_busy="info"):
        state = _read_state_unlocked(root)
        dates_map = dict(state["assets"][asset]["dates"])
        for day in covered_dates:
            incoming_items = grouped.get(day, [])
            if scope_set is not None:
                existing_entry = dates_map.get(day) or {}
                preserved = [
                    dict(r)
                    for r in (existing_entry.get("gaps") or [])
                    if str(r.get("symbol") or "") not in scope_set
                ]
                merged_items = [*preserved, *incoming_items]
            else:
                merged_items = incoming_items

            if not merged_items:
                dates_map.pop(day, None)
            else:
                merged_items.sort(key=lambda r: (str(r.get("symbol", "")), str(r.get("date", ""))))
                dates_map[day] = {
                    "date": day,
                    "gap_symbols": len(merged_items),
                    "missing_bars": sum(int(r.get("missing_bars", 0)) for r in merged_items),
                    "expected_bars": int(merged_items[0].get("expected_bars", FULL_DAY_BARS)),
                    "gaps": merged_items,
                }
        state["assets"][asset]["dates"] = {k: dates_map[k] for k in sorted(dates_map)}
        state["updated_at"] = cn_now().isoformat(timespec="seconds")
        atomic_write_text(path, json.dumps(state, ensure_ascii=False, indent=2))
    return load_gap_state(root, asset_type=asset)


def clear_gap_state(
    data_dir: Path | str,
    *,
    asset_type: str | None = None,
    dates: list[str] | None = None,
) -> dict[str, Any]:
    """清理持久化的分钟缺口登记（可按资产与日期精确清理）。"""
    root = Path(data_dir)
    path = gap_state_path(root)
    assets = MINUTE_ASSETS if (asset_type is None or asset_type == "all") else (normalize_minute_asset(asset_type),)
    date_set = set(dates) if dates else None

    if not path.exists():
        return load_gap_state(root)

    with partition_writer(root, "state:minute_gaps", retry_s=0.1, attempts=10, on_busy="info"):
        state = _read_state_unlocked(root)
        for asset in assets:
            if date_set is None:
                state["assets"][asset]["dates"] = {}
            else:
                for d in date_set:
                    state["assets"][asset]["dates"].pop(d, None)
        state["updated_at"] = cn_now().isoformat(timespec="seconds")
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(path, json.dumps(state, ensure_ascii=False, indent=2))
    return load_gap_state(root)


def _expand_date_list(
    *,
    dates: list[str] | None,
    start_date: _date | None,
    end_date: _date | None,
) -> list[_date]:
    resolved: set[_date] = set()
    for raw in dates or []:
        resolved.add(_date.fromisoformat(str(raw)[:10]))
    if start_date is not None or end_date is not None:
        if start_date is None or end_date is None:
            raise ValueError("start_date 与 end_date 必须同时提供")
        if end_date < start_date:
            raise ValueError("end_date 不能早于 start_date")
        if (end_date - start_date).days > 90:
            raise ValueError("单次分钟缺口补拉范围不能超过 90 自然日")
        cur = start_date
        while cur <= end_date:
            if cur.weekday() < 5:
                resolved.add(cur)
            cur += timedelta(days=1)
    return sorted(resolved)


def repair_minute_gaps(
    repo,
    capset,
    *,
    asset_type: str = "stock",
    dates: list[str] | None = None,
    start_date: _date | None = None,
    end_date: _date | None = None,
    symbols: list[str] | None = None,
    now: datetime | None = None,
    sync_fn=None,
) -> dict[str, Any]:
    """按日期/范围与资产类型补拉分钟缺口，并幂等更新缺口状态与覆盖摘要。"""
    from app.services import kline_sync

    asset = normalize_minute_asset(asset_type)
    root = Path(repo.store.data_dir)
    minute_dir = minute_dir_for_asset(root, asset)
    now_dt = now or cn_now()

    target_dates = _expand_date_list(dates=dates, start_date=start_date, end_date=end_date)
    persisted = load_gap_state(root, asset_type=asset)["by_asset"][asset]
    persisted_by_day: dict[str, list[str]] = {}
    for item in persisted["gaps"]:
        persisted_by_day.setdefault(item["date"], []).append(item["symbol"])

    if not target_dates:
        target_dates = sorted(_date.fromisoformat(d) for d in persisted_by_day)

    if not target_dates:
        return {
            "status": "noop",
            "asset_type": asset,
            "repaired_dates": [],
            "rows_written": 0,
            "remaining_gaps": 0,
        }

    explicit_symbols = sorted(set(s for s in (symbols or []) if s))
    total_written = 0
    per_day_results: list[dict[str, Any]] = []
    remaining_total = 0
    skipped_unknown_dates: list[str] = []
    unknown_auto_repair_blocked = False
    processed_dates: list[_date] = []

    for day in target_dates:
        day_iso = day.isoformat()
        part = minute_dir / f"date={day_iso}" / "part.parquet"
        from app.services import minute_coverage

        declared_conv, auction_explicit = minute_coverage.declared_convention_for_frame(part)
        if declared_conv == "unknown":
            skipped_unknown_dates.append(day_iso)
            unknown_auto_repair_blocked = True
            logger.warning("分钟口径 unknown，禁止自动全量补拉: %s %s", asset, day_iso)
            per_day_results.append(
                {"date": day_iso, "symbols": 0, "rows_written": 0, "remaining_gaps": 0, "status": "unknown"}
            )
            continue
        if part.exists():
            day_df = _read_minute_activity(part, explicit_symbols or None)
            day_groups = minute_groups(
                day_df,
                day,
                expected_bars_for(day, now_dt.date(), (now_dt.hour, now_dt.minute)),
                declared=declared_conv,
                auction_explicit=auction_explicit,
            )
            if declared_conv == "unknown" or (
                not day_groups.is_empty() and (day_groups["convention"] == "unknown").any()
            ):
                skipped_unknown_dates.append(day_iso)
                unknown_auto_repair_blocked = True
                logger.warning("分钟口径 unknown，禁止自动全量补拉: %s %s", asset, day_iso)
                per_day_results.append(
                    {"date": day_iso, "symbols": 0, "rows_written": 0, "remaining_gaps": 0, "status": "unknown"}
                )
                continue
        day_symbols = explicit_symbols or sorted(set(persisted_by_day.get(day_iso, [])))
        if not day_symbols:
            # 兜底：若用户显式按日重拉且未指定标的，从同资产当日日线取活跃标的
            active = _daily_active_symbols(daily_dir_for(minute_dir), day_iso)
            day_symbols = sorted(active) if active else []
        if not day_symbols:
            per_day_results.append(
                {"date": day_iso, "symbols": 0, "rows_written": 0, "remaining_gaps": 0}
            )
            continue

        if sync_fn is not None:
            written = int(sync_fn(day_symbols, day, asset))
        else:
            written = int(
                kline_sync.sync_and_persist_minute(
                    day_symbols,
                    repo,
                    capset,
                    days=1,
                    force_full_days=True,
                    asset_type=asset,
                    start_date=day,
                    end_date=day,
                )
            )
        total_written += written
        remaining = count_remaining_gaps(minute_dir, day, day_symbols, now_dt)
        remaining_total += remaining
        processed_dates.append(day)
        per_day_results.append(
            {
                "date": day_iso,
                "symbols": len(day_symbols),
                "rows_written": written,
                "remaining_gaps": remaining,
            }
        )

    # 复扫本次实际补拉的日期并幂等回写持久化缺口状态：unknown 日不进入扫描，避免清空其历史缺口登记；
    # 局部补拉透传 scoped_symbols，绝不误删同日其他标的缺口。
    if processed_dates:
        post_scan = scan_minute_gaps(
            minute_dir,
            today=now_dt.date(),
            now_hm=(now_dt.hour, now_dt.minute),
            symbols=explicit_symbols or None,
            dates=[d.isoformat() for d in processed_dates],
            tracked=set(explicit_symbols) if explicit_symbols else None,
        )
        record_gap_scan(
            root,
            asset,
            post_scan,
            scanned_dates=[d.isoformat() for d in processed_dates],
            scoped_symbols=set(explicit_symbols) if explicit_symbols else None,
        )

    if unknown_auto_repair_blocked:
        return {
            "status": "unknown",
            "asset_type": asset,
            "repaired_dates": [d.isoformat() for d in processed_dates],
            "rows_written": total_written,
            "remaining_gaps": remaining_total,
            "details": per_day_results,
            "skipped_unknown_dates": skipped_unknown_dates,
            "auto_repair_allowed": False,
            "message": "存在端点口径 unknown 分区，仅标记待核查，禁止自动全量补拉",
        }

    return {
        "status": "ok",
        "asset_type": asset,
        "repaired_dates": [d.isoformat() for d in processed_dates],
        "rows_written": total_written,
        "remaining_gaps": remaining_total,
        "details": per_day_results,
        "skipped_unknown_dates": skipped_unknown_dates,
        "auto_repair_allowed": True,
    }
