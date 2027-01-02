"""A 股盘中分钟桶 OHLCV 严格口径聚合服务（PR-UX6-2A；纯计算，零 IO / 零网络 / 零全局可变状态）。

上游 1m 底表（``kline_minute`` / ``kline_etf_minute``）的 ``datetime`` 列存在两种
历史口径，调用方必须先从仓库源码、元数据与实际落盘形态证明其语义，再显式传入
``timestamp_semantics``：

- ``"end_labeled"``：``bar_end``，09:31..11:30 + 13:01..15:00；
- ``"start_labeled"``：``bar_start``，09:30..11:29 + 13:00..14:59。

本模块 **绝不猜测** 上游语义：任何未知 / 非法值一律抛 :class:`KlineIntradayRollupError`
（API 层映射为 HTTP 422）。

规范桶边界固定为 ``Asia/Shanghai`` 的 ``bucket_start`` ISO-8601，两交易段
``[09:30, 11:30)`` 与 ``[13:00, 15:00)`` 绝不跨午休混桶；``11:30`` / ``15:00``
作为右端点归入相邻尾桶，绝不新开桶。空桶直接缺失，不补零造桶；部分桶强制
``is_closed=False``、``coverage="partial"``；PIT 截点 ``as_of_effective`` 之前先按
``close_time <= as_of_effective`` 物理过滤，任何未来分钟绝不进入 OHLCV 或哈希。
"""
from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal

__all__ = [
    "ADJUSTMENTS",
    "PERIODS",
    "PERIOD_BAR_COUNTS",
    "PERIOD_MINUTES",
    "PROVISIONAL_NOTICE",
    "SCHEMA_VERSION",
    "TIMESTAMP_SEMANTICS",
    "TIMEZONE",
    "KlineIntradayRollupError",
    "parse_as_of_effective",
    "rollup_intraday_minute_bars",
    "validate_adjustment",
    "validate_period",
    "validate_timestamp_semantics",
]

TIMEZONE = "Asia/Shanghai"
SCHEMA_VERSION = "kline_intraday_rollup_v1"
PERIODS: tuple[str, ...] = ("5m", "15m", "30m", "60m")
ADJUSTMENTS: tuple[str, ...] = ("none",)
TIMESTAMP_SEMANTICS: tuple[str, ...] = ("start_labeled", "end_labeled")
PERIOD_MINUTES: dict[str, int] = {"5m": 5, "15m": 15, "30m": 30, "60m": 60}
# 上午 / 下午各自桶数：5m 24+24, 15m 8+8, 30m 4+4, 60m 2+2
PERIOD_BAR_COUNTS: dict[str, int] = {
    "5m": 48,
    "15m": 16,
    "30m": 8,
    "60m": 4,
}
PROVISIONAL_NOTICE = (
    "盘中未收盘临时桶，仅供展示参考，禁止写入不可变快照或用于 strict_pit 回测"
)

TimestampSemantics = Literal["start_labeled", "end_labeled"]

# 规范交易段（分钟数 = hour * 60 + minute）
_OPEN_AM = 9 * 60 + 30
_CLOSE_AM = 11 * 60 + 30
_OPEN_PM = 13 * 60 + 0
_CLOSE_PM = 15 * 60 + 0
_SESSIONS: tuple[tuple[int, int], ...] = ((_OPEN_AM, _CLOSE_AM), (_OPEN_PM, _CLOSE_PM))
_CN_TZ = timezone(timedelta(hours=8))
_HASH_FIELDS: tuple[str, ...] = ("open", "high", "low", "close", "volume", "amount")


class KlineIntradayRollupError(ValueError):
    """口径 / 输入非法（API 层映射为 422）。"""


def validate_period(period: Any) -> str:
    """聚合周期穷举校验：仅 ``5m | 15m | 30m | 60m``。"""
    if not isinstance(period, str) or period not in PERIODS:
        raise KlineIntradayRollupError(f"period 仅支持 '5m' | '15m' | '30m' | '60m'，收到 {period!r}")
    return period


def validate_adjustment(adjustment: Any) -> str:
    """分钟聚合禁止任何复权因子投影：仅 ``none``。"""
    if not isinstance(adjustment, str) or adjustment not in ADJUSTMENTS:
        raise KlineIntradayRollupError(
            "分钟聚合仅支持 adjustment='none'，不支持日级复权因子投影到分钟线"
            f"（forward/raw/qfq 均拒收），收到 {adjustment!r}"
        )
    return adjustment


def validate_timestamp_semantics(value: Any) -> TimestampSemantics:
    """上游时间戳语义必须显式证明；未知一律 fail-closed 拒收，绝不猜测。"""
    if not isinstance(value, str) or value not in TIMESTAMP_SEMANTICS:
        raise KlineIntradayRollupError(
            "timestamp_semantics 必须为已证明的 'start_labeled' 或 'end_labeled'，"
            f"未知/未证明语义一律拒绝，收到 {value!r}"
        )
    return value  # type: ignore[return-value]


def _finite_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def finite_positive(value: Any) -> float | None:
    number = _finite_number(value)
    return number if number is not None and number > 0 else None


def _finite_nonneg(value: Any) -> float | None:
    number = _finite_number(value)
    return number if number is not None and number >= 0 else None


def _ohlc_geometry_ok(open_: float, high: float, low: float, close: float) -> bool:
    """与 ``kline_rollup.py`` 一致：low <= min(open, close) <= max(open, close) <= high。"""
    return low <= min(open_, close) and max(open_, close) <= high


def _as_cn_datetime(value: Any) -> datetime | None:
    """解析输入时刻并归一到 Asia/Shanghai aware datetime；无法解析返回 None。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        # 纯日期（如 2026-12-31）由 parse_as_of_effective 单独检查，这里不接受
        if "T" not in text and " " not in text:
            return None
    else:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=_CN_TZ)
    return dt.astimezone(_CN_TZ)


def parse_as_of_effective(as_of: str | datetime | None) -> datetime:
    """把 ``as_of`` 向下截断到分钟，返回 ``Asia/Shanghai`` aware ``as_of_effective``。

    - ``None`` → 调用方传入的 ``cn_now()`` 已在此函数外确定；本函数仅在显式给定
      ``as_of`` 时调用，缺省由 API 层传 ``cn_now()`` 后同样走截断。
    - 裸日期 ``YYYY-MM-DD`` 固定拒收（HTTP 422），杜绝把全天收盘误当盘中可见。
    - 必须含时分（``T`` 或空格分隔）；带时区偏移则换算到 +08:00，无偏移按北京墙钟。
    """
    if isinstance(as_of, str):
        text = as_of.strip()
        if not text:
            raise KlineIntradayRollupError("as_of 必须为含时分的显式 ISO-8601 时间戳，收到空值")
        # ISO 裸日期: "YYYY-MM-DD" 或 "YYYYMMDD"
        if len(text) == 10 and text[4] == "-" and text[7] == "-":
            raise KlineIntradayRollupError(
                f"as_of 必须为含时分的显式时间戳（日期级 {text!r} 固定 422）；"
                "请提供如 2026-12-31T10:30:00+08:00"
            )
        if "T" not in text and " " not in text:
            raise KlineIntradayRollupError(
                f"as_of 必须为含时分的显式 ISO-8601 时间戳，收到 {as_of!r}"
            )
    dt = _as_cn_datetime(as_of)
    if dt is None:
        raise KlineIntradayRollupError(
            f"as_of 必须为显式 ISO-8601 时间戳（含时分，带偏移或按 Asia/Shanghai 解释），"
            f"收到 {as_of!r}"
        )
    return dt.replace(second=0, microsecond=0)


def _row_close_time(row: Mapping[str, Any], semantics: TimestampSemantics) -> datetime | None:
    """按已证明的上游语义还原原始 1m bar 的 ``close_time``（Asia/Shanghai aware）。"""
    value = row.get("datetime")
    if value is None:
        value = row.get("bar_end") if semantics == "end_labeled" else row.get("bar_start")
    dt = _as_cn_datetime(value)
    return dt


def _bucket_bounds(
    close_time: datetime,
    *,
    semantics: TimestampSemantics,
    step: int,
) -> tuple[datetime, datetime] | None:
    """把单根 1m bar 映射到规范 ``(bucket_start, bucket_end)``。

    严格按以下两条不变量：
    1. ``09:30``（start_labeled 首根）/ ``09:31``（end_labeled 首根）落入首桶；
    2. ``11:30`` / ``15:00`` 作为右端点归入相邻最后一个桶，绝不新开桶。

    因此先由已证明语义推出 ``bar_start``：
    - ``start_labeled``: ``bar_start = label``；
    - ``end_labeled``: ``bar_start = label - 1m``。
    若 ``bar_start`` 落在 ``[09:30, 11:30)`` 或 ``[13:00, 15:00)`` 之内，取该交易段
    自段首起 step 分钟对齐的桶；否则（pre/post/lunch）丢弃。
    """
    bar_start = (
        close_time if semantics == "start_labeled" else close_time - timedelta(minutes=1)
    )
    if semantics == "end_labeled":
        # 双保险：11:30:30 / 15:00:01 等非整分钟不得借 -1m 混入任何桶
        assert (
            bar_start < close_time <= bar_start + timedelta(minutes=1)
        ), "bucket_start < close_time <= bucket_end invariant violated"
        assert close_time.second == 0 and close_time.microsecond == 0, (
            "close_time must have minute precision"
        )

    day = bar_start.date()
    minute_of_day = bar_start.hour * 60 + bar_start.minute
    for open_mod, close_mod in _SESSIONS:
        if not (open_mod <= minute_of_day < close_mod):
            continue
        # 严格两交易段各自从段首 open_mod 起按 step 分钟切桶，最后一块
        # 截断在 close_mod（11:30 / 15:00）；不能用绝对分钟整除 step，
        # 否则 60m 会把上午 09:30 错归入 09:00 桶。
        offset = minute_of_day - open_mod
        start_offset = (offset // step) * step
        end_offset = min(start_offset + step, close_mod - open_mod)
        bucket_start_mod = open_mod + start_offset
        bucket_end_mod = open_mod + end_offset
        bucket_start = datetime.combine(day, datetime.min.time(), tzinfo=_CN_TZ) + timedelta(
            minutes=bucket_start_mod
        )
        bucket_end = datetime.combine(day, datetime.min.time(), tzinfo=_CN_TZ) + timedelta(
            minutes=bucket_end_mod
        )
        assert bucket_start < close_time <= bucket_end, (
            "bucket_start < close_time <= bucket_end invariant violated"
        )
        return bucket_start, bucket_end
    return None


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _nonneg_or_missing_ok(raw_value: Any, parsed: float | None) -> bool:
    """volume/amount 只允许缺失(None)或严格有限非负；NaN/Inf/bool/负数/字符串一律拒收。"""
    if raw_value is None:
        return True
    return _finite_nonneg(raw_value) is not None


def _sha256_payload(payload: dict[str, Any]) -> str:
    raw = json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _source_snapshot_hash(
    pit_rows: Sequence[tuple[datetime, Mapping[str, Any]]],
    *,
    symbol: str,
    as_of_effective: datetime,
    timestamp_semantics: TimestampSemantics,
) -> str:
    """PIT 过滤后 1m 源快照的规范化哈希，与 period / exclude_provisional 完全解耦。

    所有时间戳统一采用归一化 Asia/Shanghai ``close_time.isoformat()``，消除
    ``+08:00`` / ``Z`` / naive / ``bar_end`` / ``bar_start`` 替代键的格式敏感性。
    """
    canonical_rows = [
        {
            "close_time": _iso(close_time),
            **{key: _finite_number(row.get(key)) for key in _HASH_FIELDS},
        }
        for close_time, row in sorted(
            pit_rows,
            key=lambda pair: (
                _iso(pair[0]),
                *[_finite_number(pair[1].get(key)) for key in _HASH_FIELDS],
            ),
        )
    ]
    payload = {
        "schema": f"{SCHEMA_VERSION}.source_snapshot",
        "symbol": str(symbol),
        "as_of_effective": _iso(as_of_effective),
        "timestamp_semantics": timestamp_semantics,
        "rows": canonical_rows,
    }
    return _sha256_payload(payload)


def _bar_data_hash(
    bars: Sequence[Mapping[str, Any]],
    *,
    symbol: str,
    period: str,
    adjustment: str,
    timestamp_semantics: TimestampSemantics,
    as_of_effective: datetime,
    exclude_provisional: bool,
) -> str:
    """最终输出 bars 视图的规范化哈希，与 exclude_provisional 剔除的临时桶完全解耦。"""
    payload = {
        "schema": f"{SCHEMA_VERSION}.bar_data",
        "symbol": str(symbol),
        "period": period,
        "adjustment": adjustment,
        "timestamp_semantics": timestamp_semantics,
        "as_of_effective": _iso(as_of_effective),
        "exclude_provisional": bool(exclude_provisional),
        "bars": list(bars),
    }
    return _sha256_payload(payload)


def rollup_intraday_minute_bars(
    rows: Sequence[Mapping[str, Any]],
    *,
    symbol: str,
    period: str,
    adjustment: str = "none",
    timestamp_semantics: TimestampSemantics,
    as_of: str | datetime,
    exclude_provisional: bool = False,
) -> dict[str, Any]:
    """把原始 1m 行按 A 股严格两交易段聚合为分钟桶 OHLCV 响应。

    ``timestamp_semantics`` 必须由调用方基于上游源码/元数据证明后显式传入；
    未知或非法立即抛 :class:`KlineIntradayRollupError`。
    """
    validate_period(period)
    validate_adjustment(adjustment)
    validate_timestamp_semantics(timestamp_semantics)
    as_of_effective = parse_as_of_effective(as_of)
    step = PERIOD_MINUTES[period]

    # ── PIT 铁律：先物理过滤 close_time <= as_of_effective，再计算哈希与 OHLCV ──
    pit_rows: list[tuple[datetime, Mapping[str, Any]]] = []
    dropped_invalid_rows = 0
    groups: dict[tuple[date, int], list[dict[str, Any]]] = {}
    invalid_by_bucket: dict[tuple[date, int], int] = {}
    seen_close_times: set[datetime] = set()

    for row in rows or ():
        if not isinstance(row, Mapping):
            raise KlineIntradayRollupError("分钟行必须是 Mapping")
        # 入参 datetime 一律表示 1m bar 的 end_labeled 结束时刻（bar_end）：
        # end_labeled 直接用；start_labeled 需先 +1m 还原 bar_end。
        close_time = _row_close_time(row, timestamp_semantics)
        if close_time is not None and timestamp_semantics == "start_labeled":
            close_time = close_time + timedelta(minutes=1)
        if close_time is None:
            dropped_invalid_rows += 1
            continue
        # PIT 铁律：先物理排除全部未来时刻，再对 <= as_of_effective 做非整分钟拒收计数。
        if close_time > as_of_effective:
            # 未来分钟物理排除，绝不进入 OHLCV、bar_data_hash 或 dropped_invalid_rows
            continue
        # 分钟精度 fail-closed：非整分钟绝不进入 seen_close_times / pit_rows / groups
        if close_time.second != 0 or close_time.microsecond != 0:
            dropped_invalid_rows += 1
            bounds = _bucket_bounds(
                close_time.replace(second=0, microsecond=0), semantics="end_labeled", step=step
            )
            if bounds is not None:
                key = (bounds[0].date(), bounds[0].hour * 60 + bounds[0].minute)
                invalid_by_bucket[key] = invalid_by_bucket.get(key, 0) + 1
            continue
        # 现在 close_time 已是 1m bar 的真实结束时刻（end_labeled 语义），
        # 由 _bucket_bounds 统一 -1m 得到 bar_start，再映射到两交易段桶。
        bounds = _bucket_bounds(close_time, semantics="end_labeled", step=step)
        if bounds is None:
            # 盘前 / 午休 / 盘后时间戳直接丢弃，不混入交易段
            continue
        bucket_start, bucket_end = bounds
        key = (bucket_start.date(), bucket_start.hour * 60 + bucket_start.minute)
        if close_time in seen_close_times:
            # 同一分钟内重复 1m bar 绝不重复计入 OHLCV / 覆盖度，fail-closed 丢弃并计数。
            invalid_by_bucket[key] = invalid_by_bucket.get(key, 0) + 1
            dropped_invalid_rows += 1
            continue
        open_value = finite_positive(row.get("open"))
        high_value = finite_positive(row.get("high"))
        low_value = finite_positive(row.get("low"))
        close_value = finite_positive(row.get("close"))
        if (
            open_value is None
            or high_value is None
            or low_value is None
            or close_value is None
            or not _ohlc_geometry_ok(open_value, high_value, low_value, close_value)
        ):
            invalid_by_bucket[key] = invalid_by_bucket.get(key, 0) + 1
            dropped_invalid_rows += 1
            continue
        volume = _finite_nonneg(row.get("volume"))
        amount = _finite_nonneg(row.get("amount"))
        if not _nonneg_or_missing_ok(row.get("volume"), volume):
            invalid_by_bucket[key] = invalid_by_bucket.get(key, 0) + 1
            dropped_invalid_rows += 1
            continue
        if not _nonneg_or_missing_ok(row.get("amount"), amount):
            invalid_by_bucket[key] = invalid_by_bucket.get(key, 0) + 1
            dropped_invalid_rows += 1
            continue
        seen_close_times.add(close_time)
        pit_rows.append((close_time, row))
        groups.setdefault(key, []).append(
            {
                "bucket_start": bucket_start,
                "bucket_end": bucket_end,
                "open": open_value,
                "high": high_value,
                "low": low_value,
                "close": close_value,
                "close_time": close_time,
                "volume": volume,
                "amount": amount,
            }
        )

    source_snapshot_hash = _source_snapshot_hash(
        pit_rows,
        symbol=symbol,
        as_of_effective=as_of_effective,
        timestamp_semantics=timestamp_semantics,
    )

    bars: list[dict[str, Any]] = []
    for key in sorted(groups):
        group = groups[key]
        group.sort(key=lambda item: item["close_time"])
        bucket_start = group[0]["bucket_start"]
        bucket_end = group[-1]["bucket_end"]
        expected = step
        bar_count = len(group)
        coverage = "full" if bar_count == expected else "partial"
        # is_closed 解耦：既要求桶右端 <= as_of_effective，又要求覆盖完整
        is_closed = bool(
            bucket_end <= as_of_effective
            and coverage == "full"
            and bar_count == expected
        )
        missing_volume = sum(1 for item in group if item["volume"] is None)
        missing_amount = sum(1 for item in group if item["amount"] is None)
        volume_total = (
            None if missing_volume else float(sum(item["volume"] for item in group))
        )
        amount_total = (
            None if missing_amount else float(sum(item["amount"] for item in group))
        )
        bars.append(
            {
                "bucket_start": _iso(bucket_start),
                "bucket_end": _iso(bucket_end),
                "open": group[0]["open"],
                "high": max(item["high"] for item in group),
                "low": min(item["low"] for item in group),
                "close": group[-1]["close"],
                "volume": volume_total,
                "amount": amount_total,
                "first_bar_time": _iso(group[0]["close_time"]),
                "last_bar_time": _iso(group[-1]["close_time"]),
                "bar_count": bar_count,
                "expected_bar_count": expected,
                "is_closed": is_closed,
                "coverage": coverage,
                "invalid_bar_count": invalid_by_bucket.get(key, 0),
                "volume_complete": missing_volume == 0,
                "volume_missing_bars": missing_volume,
                "amount_complete": missing_amount == 0,
                "amount_missing_bars": missing_amount,
            }
        )

    excluded_provisional_bars = 0
    if exclude_provisional:
        kept = [bar for bar in bars if bar["is_closed"]]
        excluded_provisional_bars = len(bars) - len(kept)
        bars = kept

    bar_data_hash = _bar_data_hash(
        bars,
        symbol=symbol,
        period=period,
        adjustment=adjustment,
        timestamp_semantics=timestamp_semantics,
        as_of_effective=as_of_effective,
        exclude_provisional=exclude_provisional,
    )
    has_provisional_bar = any(not bar["is_closed"] for bar in bars)
    return {
        "symbol": str(symbol),
        "period": period,
        "adjustment": adjustment,
        "timezone": TIMEZONE,
        "schema_version": SCHEMA_VERSION,
        "as_of_effective": _iso(as_of_effective),
        "timestamp_semantics": timestamp_semantics,
        "bar_data_hash": bar_data_hash,
        "source_snapshot_hash": source_snapshot_hash,
        "has_provisional_bar": has_provisional_bar,
        "provisional_notice": PROVISIONAL_NOTICE if has_provisional_bar else None,
        "exclude_provisional": bool(exclude_provisional),
        "excluded_provisional_bars": excluded_provisional_bars,
        "dropped_invalid_rows": dropped_invalid_rows,
        "bars": bars,
    }
