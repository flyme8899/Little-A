"""周 K / 月 K OHLCV 严格口径聚合服务 (PR-UX1A; 纯计算, 零 IO / 零网络 / 零全局可变状态)。

锁死 Item 173 核定的 5 条永久硬口径:

1. **源数据与时区**: 仅由交易日日线聚合, 时区固定 ``Asia/Shanghai``; 周按
   **交易日历周** (ISO 周一 00:00 至周日 24:00, 北京日期), 交易日/边界/
   最后交易日一律复用 :mod:`app.services.cn_trading_calendar` 离线日历,
   严禁另写漂移日历; 月按**自然月**。
2. **OHLCV 与完整桶元数据**: 每桶强制输出 ``open`` (首个有效 bar)、``high``
   (区间最大)、``low`` (区间最小)、``close`` (最后有效 bar)、``volume`` 求和、
   ``amount`` 求和; 缺失 ``amount`` / ``volume`` 绝不静默补零 (整桶对应字段返回
   ``None`` 并记录 ``amount_complete`` / ``amount_missing_bars`` 等覆盖状态)。
   每桶强制输出 5 项元数据: ``first_bar_time`` / ``last_bar_time``
   (交易日 15:00:00 Asia/Shanghai 的 ISO-8601 时刻, 如
   ``2026-09-28T15:00:00+08:00``) / ``bar_count`` / ``is_closed`` (严格 ``bool``) /
   ``coverage`` (``full`` | ``partial`` | 离线日历窗外 fail-closed 的 ``unknown``)。
   每桶另输出 ``invalid_bar_count`` (本周期被剔除的坏行数) 与顶层
   ``dropped_invalid_rows`` (全量坏行数), 与停牌/缺失区分。
3. **复权一致性**: 整段日线严格使用同一复权口径, 合法枚举永久限定
   ``none | forward``; 显式传入 ``raw`` / ``qfq`` / 其他非法值一律抛
   :class:`KlineRollupError` (API 层返回 422), 绝不静默降级。
4. **未收盘临时桶保护**: 当周/当月最后一个交易日尚未收盘 (北京 15:00 后才是
   已收盘) 或 ``as_of`` 早于该周期最后交易日时, 末根桶 ``is_closed = False``,
   响应元数据 ``has_provisional_bar = True`` 且 ``provisional_notice`` 为固定提示;
   ``exclude_provisional=True`` 时显式剔除该临时桶。``is_closed`` 与
   ``coverage`` 彻底解耦: 离线日历窗外 ``coverage="unknown"``, 但历史旧周期
   退化为自然周期结束日 ``period_end`` 判定为已收盘; 日历窗内还须满足数据
   新鲜度到位 (本桶末根 bar >= ``last_trading_day``, 或显式传入的全市场同步日
   ``data_synced_as_of >= last_trading_day``), 防止收盘后日线尚未入库时把残缺
   末桶误标 ``is_closed=True``。
5. **停牌与 as_of 截点**:
   - 整桶停牌 (无任何有效交易日线) 直接跳过, 不生成假零柱;
   - 停牌判定含零量无成交占位 (``volume == 0`` 且 ``amount is None`` 或 ``0``);
   - 部分停牌仅按实际有效交易日聚合, ``bar_count`` 少于交易日历应有交易日数时
     ``coverage = "partial"``, 否则 ``"full"``; 周期触及离线日历覆盖范围外时
     fail-closed 标 ``coverage = "unknown"`` (``expected_trading_days = None``),
     绝不猜测伪造 ``"full"``; 日历窗外仍按 ``weekday() >= 5`` 剔除周末脏行;
     日历窗外周末脏行与窗内已知休市日行统一静默跳过 (不计入 ``invalid_bar_count``);
   - 有效日线须满足几何一致性 ``low <= min(open, close) <= max(open, close) <= high``
     且全为有限正数; 坏行 (NaN / Inf / <=0 / 几何矛盾) 剔除并计入
     ``invalid_bar_count`` / ``dropped_invalid_rows``, 绝不混入桶 OHLC;
   - ``as_of`` 先于聚合 (PIT 铁律): 在任何分组、OHLCV 计算与快照哈希之前,
     先按 ``trade_date <= as_of`` 物理过滤掉截点之后的全部日线。

输入行契约 (``rows``): 每行至少含 ``trade_date`` (或 ``date``) 与
``open`` / ``high`` / ``low`` / ``close`` (仓库 enriched 行为前复权价),
可选 ``volume`` / ``amount`` 与 ``raw_open`` / ``raw_high`` / ``raw_low`` /
``raw_close`` (不复权原始价)。仓库既有不变量: 未携带 ``raw_close`` 字段的行
视为未应用复权 (``raw == adjusted``); 携带 ``raw_*`` 的行 ``raw_open`` 缺省时
由同一复权因子精确反推。
"""
from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from datetime import date, datetime, time, timedelta
from typing import Any

from app.market_time import CN_TZ, cn_now
from app.services.cn_trading_calendar import is_cn_trading_day_offline

__all__ = [
    "ADJUSTMENTS",
    "PERIODS",
    "PROVISIONAL_NOTICE",
    "SOURCE_SNAPSHOT_SCHEMA",
    "TIMEZONE",
    "KlineRollupError",
    "compute_source_snapshot_hash",
    "finite_positive",
    "project_row_adjustment",
    "raw_ohlc_from_row",
    "rollup_daily_bars",
    "validate_adjustment",
    "validate_period",
]

TIMEZONE = "Asia/Shanghai"
ADJUSTMENTS: tuple[str, ...] = ("none", "forward")
PERIODS: tuple[str, ...] = ("week", "month")
PROVISIONAL_NOTICE = (
    "当期未收盘临时桶，仅供展示参考，禁止写入不可变快照或用于 strict_pit 回测"
)
SOURCE_SNAPSHOT_SCHEMA = "kline_rollup_source_v1"

# 日线 bar 的收盘时刻 (Asia/Shanghai): 该时刻之后最后一个交易日才算已收盘。
_DAILY_BAR_CLOSE_TIME = time(15, 0)
_SOURCE_HASH_FIELDS: tuple[str, ...] = (
    "open",
    "high",
    "low",
    "close",
    "volume",
    "amount",
    "raw_open",
    "raw_high",
    "raw_low",
    "raw_close",
)


class KlineRollupError(ValueError):
    """口径 / 输入非法 (API 层映射为 422)。"""


def validate_adjustment(adjustment: Any) -> str:
    """复权口径穷举校验: 仅 ``none | forward``, 其余一律拒收。"""
    if not isinstance(adjustment, str) or adjustment not in ADJUSTMENTS:
        raise KlineRollupError(
            f"adjustment 仅支持 'none' | 'forward'，收到 {adjustment!r}"
        )
    return adjustment


def validate_period(period: Any) -> str:
    """聚合周期穷举校验: 仅 ``week | month``。"""
    if not isinstance(period, str) or period not in PERIODS:
        raise KlineRollupError(f"period 仅支持 'week' | 'month'，收到 {period!r}")
    return period


def _finite_number(value: Any) -> float | None:
    """有限浮点归一; None / bool / NaN / ±Inf / 不可解析一律返回 None (绝不补零)。"""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def finite_positive(value: Any) -> float | None:
    """有限正数 (价格字段合法域); 否则 None。"""
    number = _finite_number(value)
    return number if number is not None and number > 0 else None


def _finite_nonneg(value: Any) -> float | None:
    """有限非负数 (量/额合法域); 否则 None。"""
    number = _finite_number(value)
    return number if number is not None and number >= 0 else None


def raw_ohlc_from_row(row: Mapping[str, Any]) -> dict[str, float | None]:
    """从 enriched 日线行还原 ``raw_open`` / ``raw_high`` / ``raw_low`` / ``raw_close``。

    精确关系 (前复权): ``adjusted = raw * factor``,
    ``factor = adjusted_close / raw_close``; 同一因子作用于 O/H/L/C。

    - 行内 ``raw_*`` 字段有效 (有限正数) 时直接采用;
    - ``raw_open`` 等字段缺失时, 用 ``adjusted / factor`` 精确反推;
    - 行内未携带 ``raw_close`` 字段 → 按仓库既有不变量视为该行未应用复权
      (``raw == adjusted``, ``factor == 1``);
    - 任一字段为 None / NaN / ±Inf / <= 0 → ``None``; 绝不补零或伪造。
    """
    adj_close = finite_positive(row.get("close"))
    raw_close = (
        finite_positive(row.get("raw_close")) if "raw_close" in row else adj_close
    )
    factor = (
        adj_close / raw_close
        if (adj_close is not None and raw_close is not None)
        else None
    )

    def _raw_of(raw_key: str, adj_key: str) -> float | None:
        if raw_key in row:
            direct = finite_positive(row.get(raw_key))
            if direct is not None:
                return direct
        adj = finite_positive(row.get(adj_key))
        if factor is not None and adj is not None:
            return adj / factor
        return None

    raw_close_value = raw_close
    if raw_close_value is None:
        raw_close_value = _raw_of("raw_close", "close")
    return {
        "raw_open": _raw_of("raw_open", "open"),
        "raw_high": _raw_of("raw_high", "high"),
        "raw_low": _raw_of("raw_low", "low"),
        "raw_close": raw_close_value,
    }


def project_row_adjustment(row: Mapping[str, Any], adjustment: str) -> dict[str, Any]:
    """按受控复权口径投影单根日线行, 并统一补齐 4 个 ``raw_*`` 字段。

    - ``adjustment="forward"``: OHLC 保持前复权价, ``raw_*`` 为不复权原始价;
    - ``adjustment="none"``: OHLC 切换为原始价 (与 ``raw_*`` 一致);
    - 其它值抛 :class:`KlineRollupError` (绝不静默降级)。
    """
    validate_adjustment(adjustment)
    out = dict(row)
    raws = raw_ohlc_from_row(row)
    out.update(raws)
    if adjustment == "none":
        out["open"] = raws["raw_open"]
        out["high"] = raws["raw_high"]
        out["low"] = raws["raw_low"]
        out["close"] = raws["raw_close"]
    return out


def _as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        text = value.strip()
        try:
            return date.fromisoformat(text[:10])
        except ValueError:
            return None
    return None


def _row_trade_date(row: Mapping[str, Any]) -> date | None:
    """读取行交易日: 优先 ``trade_date``, 缺省回退仓库列名 ``date``。"""
    value = row.get("trade_date")
    if value is None:
        value = row.get("date")
    return _as_date(value)


def _canonical_source_row(trade_date: date, row: Mapping[str, Any]) -> dict[str, Any]:
    """快照哈希用的固定字段规范化 (与列顺序 / 额外指标列无关)。"""
    canonical: dict[str, Any] = {"trade_date": trade_date.isoformat()}
    for key in _SOURCE_HASH_FIELDS:
        canonical[key] = _finite_number(row.get(key))
    return canonical


def _hash_canonical_rows(canonical_rows: list[dict[str, Any]]) -> str:
    payload = {"schema": SOURCE_SNAPSHOT_SCHEMA, "bars": canonical_rows}
    raw = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def compute_source_snapshot_hash(
    rows: Sequence[Mapping[str, Any]],
    *,
    as_of: date,
) -> str:
    """对 PIT 过滤后的输入日线集合计算确定性 SHA-256 (严格 ``allow_nan=False``)。

    规范形式:
    1. 先按 ``trade_date <= as_of`` 过滤 (PIT), 重复交易日按输入顺序后者覆盖前者;
    2. 每行取固定字段 ``trade_date`` + ``open/high/low/close/volume/amount``
       + ``raw_open/raw_high/raw_low/raw_close``, 非有限浮点归一为 ``None``;
    3. 按 ``trade_date`` 升序;
    4. ``json.dumps({"schema": ..., "bars": [...]}, sort_keys=True,
       separators=(",", ":"), ensure_ascii=False, allow_nan=False)`` 的 UTF-8
       SHA-256 十六进制摘要 (64 位小写)。
    """
    by_date: dict[date, Mapping[str, Any]] = {}
    for row in rows or ():
        if not isinstance(row, Mapping):
            raise KlineRollupError("日线行必须是 Mapping")
        trade_date = _row_trade_date(row)
        if trade_date is None:
            raise KlineRollupError("日线行缺少合法 trade_date/date")
        if trade_date > as_of:
            continue
        by_date[trade_date] = row
    canonical_rows = [
        _canonical_source_row(trade_date, by_date[trade_date])
        for trade_date in sorted(by_date)
    ]
    return _hash_canonical_rows(canonical_rows)


class _DailyBar:
    """聚合内部使用的单根有效交易日日线 (已按请求复权口径投影)。"""

    __slots__ = ("amount", "close", "high", "low", "open", "trade_date", "volume")

    def __init__(
        self,
        trade_date: date,
        open_: float,
        high: float,
        low: float,
        close: float,
        volume: float | None,
        amount: float | None,
    ) -> None:
        self.trade_date = trade_date
        self.open = open_
        self.high = high
        self.low = low
        self.close = close
        self.volume = volume
        self.amount = amount


def _is_halted_row(row: Mapping[str, Any]) -> bool:
    """与仓库 ``filter_halt_days`` 同口径判定停牌行 (不给停牌日造假零柱)。

    补充零量无成交占位: ``volume == 0`` 且 (``amount is None`` 或 ``amount == 0``)
    同样视为停牌无成交行跳过, 不计入有效 ``bar_count``。
    """
    open_value = _finite_number(row.get("open"))
    high_value = _finite_number(row.get("high"))
    if open_value is not None and high_value is not None and open_value == 0 and high_value == 0:
        return True
    volume = _finite_number(row.get("volume"))
    amount = _finite_number(row.get("amount"))
    return volume == 0 and (amount is None or amount == 0)


def _calendar_window(start: date, end: date) -> tuple[int | None, date | None]:
    """交易日历窗口汇总: (应有交易日数, 最后交易日); 窗内任一未知 → (None, None)。"""
    expected = 0
    last_trading_day: date | None = None
    current = start
    while current <= end:
        verdict = is_cn_trading_day_offline(current)
        if verdict is None:
            return None, None
        if verdict:
            expected += 1
            last_trading_day = current
        current += timedelta(days=1)
    return expected, last_trading_day


def _period_bounds(trade_date: date, period: str) -> tuple[date, date]:
    if period == "week":
        start = trade_date - timedelta(days=trade_date.weekday())
        return start, start + timedelta(days=6)
    start = date(trade_date.year, trade_date.month, 1)
    if trade_date.month == 12:
        next_month_first = date(trade_date.year + 1, 1, 1)
    else:
        next_month_first = date(trade_date.year, trade_date.month + 1, 1)
    return start, next_month_first - timedelta(days=1)


def _bar_time(trade_date: date) -> str:
    """日线 bar 时间: 该交易日 15:00:00 Asia/Shanghai 的 ISO 8601 时刻。"""
    return datetime.combine(trade_date, _DAILY_BAR_CLOSE_TIME, tzinfo=CN_TZ).isoformat()


def _is_bucket_closed(
    last_trading_day: date | None,
    *,
    period_end: date,
    last_bar_date: date,
    as_of: date,
    now_cn: datetime,
    data_synced_as_of: date | None,
) -> bool:
    """周期桶是否已收盘最终桶 (P1 解耦日历未知 + P2 数据新鲜度判据)。

    - 日历可确定 ``last_trading_day`` (2026-2027 窗内): 需同时满足时间已过该日
      收盘 (``last_trading_day <= as_of`` 且北京当前时间已过该日 15:00) 与数据
      新鲜度到位 (本桶实际 ``last_bar_date >= last_trading_day``, 或全市场最新
      同步日 ``data_synced_as_of >= last_trading_day``);
    - 日历窗外未知 (``last_trading_day is None``): 取周期内最后一个工作日
      ``last_weekday`` (由 ``period_end`` 向前跳过周末) 统一判定, 消除周日与
      周五同步日的错配: ``last_weekday > as_of`` → 临时桶; 北京当前时间尚未过
      ``last_weekday`` 15:00 → 临时桶; 历史已完成周期 (``last_weekday < now_date``)
      在 ``data_synced_as_of is None`` / 同步日已到 / 本桶末根 bar 已到任一成立时
      判已收盘; 当天刚过 15:00 (``last_weekday == now_date``) 严格要求本桶末根
      bar 或显式同步日 >= ``last_weekday``。``coverage`` 仍保持 ``unknown``,
      绝不猜测 ``full``。
    """
    now_date = now_cn.date()
    now_time = now_cn.time()
    if last_trading_day is None:
        # 日历窗外: 用周期内最后一个工作日 last_weekday 对齐窗内外收盘语义
        # (周日 period_end 与周五最后交易日/同步日不再错配)。
        last_weekday = period_end
        while last_weekday.weekday() >= 5:
            last_weekday -= timedelta(days=1)
        if last_weekday > as_of:
            return False
        if last_weekday > now_date or (
            last_weekday == now_date and now_time < _DAILY_BAR_CLOSE_TIME
        ):
            return False
        if last_weekday < now_date:
            # 历史已完成周期: 无同步日信息 / 同步日已到 / 本桶末根 bar 已到 → 已收盘。
            return (
                data_synced_as_of is None
                or data_synced_as_of >= last_weekday
                or last_bar_date >= last_weekday
            )
        # last_weekday == now_date 且已过 15:00: 严格要求当日数据到位。
        return last_bar_date >= last_weekday or (
            data_synced_as_of is not None and data_synced_as_of >= last_weekday
        )
    if last_trading_day > as_of:
        return False
    if not (
        last_trading_day < now_date
        or (last_trading_day == now_date and now_time >= _DAILY_BAR_CLOSE_TIME)
    ):
        return False
    if last_bar_date >= last_trading_day:
        return True
    return data_synced_as_of is not None and data_synced_as_of >= last_trading_day


def _ohlc_geometry_ok(open_: float, high: float, low: float, close: float) -> bool:
    """单根 OHLC 几何一致性: low <= min(open, close) <= max(open, close) <= high。"""
    return low <= min(open_, close) and max(open_, close) <= high


def _normalize_now(now: datetime | None) -> datetime:
    if now is None:
        return cn_now()
    if now.tzinfo is None:
        return now.replace(tzinfo=CN_TZ)
    return now.astimezone(CN_TZ)


def _prepare_pit_rows(
    rows: Sequence[Mapping[str, Any]],
    *,
    as_of: date,
) -> list[tuple[date, Mapping[str, Any]]]:
    """PIT 物理过滤 + 重复交易日去重 (后者覆盖) + 升序。

    严格要求在分组与 OHLCV 计算之前调用: 截点之后的日线一律不进入后续任何阶段。
    """
    by_date: dict[date, Mapping[str, Any]] = {}
    for row in rows or ():
        if not isinstance(row, Mapping):
            raise KlineRollupError("日线行必须是 Mapping")
        trade_date = _row_trade_date(row)
        if trade_date is None:
            raise KlineRollupError("日线行缺少合法 trade_date/date")
        if trade_date > as_of:
            continue
        by_date[trade_date] = row
    return [(trade_date, by_date[trade_date]) for trade_date in sorted(by_date)]


def rollup_daily_bars(
    rows: Sequence[Mapping[str, Any]],
    *,
    symbol: str,
    period: str,
    adjustment: str,
    as_of: date,
    now: datetime | None = None,
    exclude_provisional: bool = False,
    data_synced_as_of: date | None = None,
) -> dict[str, Any]:
    """按 5 条硬口径把交易日日线聚合为周 K / 月 K OHLCV 响应。

    参数:
        rows: 日线行序列 (``trade_date``/``date`` + OHLCV + 可选 raw_*);
        symbol: 标的代码 (原样回传);
        period: ``week`` (交易日历周) | ``month`` (自然月);
        adjustment: ``none`` | ``forward``; 其它值抛 :class:`KlineRollupError`;
        as_of: PIT 截点 (含当日); 严格先过滤 ``trade_date <= as_of``;
        now: 当前北京时间 (用于判定当期最后交易日是否已收盘), 缺省取 ``cn_now()``;
        exclude_provisional: True 时剔除 ``is_closed=False`` 的临时桶。
        data_synced_as_of: 可选的全市场/仓库本地日线最新已同步落盘交易日; 日历窗内
            周期判 ``is_closed=True`` 时须以本桶末根 bar 或该同步日证明数据新鲜度
            到位, 缺省/偏旧则 fail-closed 判临时桶。

    返回响应 dict (可直接 JSON 序列化, 全部数值有限或 None)。
    """
    validate_period(period)
    validate_adjustment(adjustment)
    cutoff = _as_date(as_of)
    if cutoff is None:
        raise KlineRollupError(f"as_of 必须为合法日期，收到 {as_of!r}")
    synced_cutoff: date | None
    if data_synced_as_of is None:
        synced_cutoff = None
    else:
        synced_cutoff = _as_date(data_synced_as_of)
        if synced_cutoff is None:
            raise KlineRollupError(
                f"data_synced_as_of 必须为合法日期或 None，收到 {data_synced_as_of!r}"
            )
    now_cn = _normalize_now(now)

    # ── PIT 铁律: 在任何分组 / OHLCV / 哈希之前, 先物理过滤 trade_date <= as_of ──
    pit_rows = _prepare_pit_rows(rows, as_of=cutoff)

    # 快照哈希: 基于 PIT 过滤后的输入日线集合 (确定性, allow_nan=False)。
    canonical_rows = [
        _canonical_source_row(trade_date, row) for trade_date, row in pit_rows
    ]
    snapshot_hash = _hash_canonical_rows(canonical_rows)

    # ── 逐行校验 → 投影到请求复权口径 → 仅保留有效交易日线 ──
    valid_bars: list[_DailyBar] = []
    invalid_by_period: dict[date, int] = {}
    dropped_invalid_rows = 0
    for trade_date, row in pit_rows:
        calendar_verdict = is_cn_trading_day_offline(trade_date)
        if calendar_verdict is False or (
            calendar_verdict is None and trade_date.weekday() >= 5
        ):
            # 已知休市日 (周末/官方节假日), 以及离线日历窗外的周末脏行 → 跳过。
            continue
        if _is_halted_row(row):
            # 停牌行不参与聚合, 不产生假零柱。
            continue
        projected = project_row_adjustment(row, adjustment)
        open_value = finite_positive(projected.get("open"))
        high_value = finite_positive(projected.get("high"))
        low_value = finite_positive(projected.get("low"))
        close_value = finite_positive(projected.get("close"))
        if (
            open_value is None
            or high_value is None
            or low_value is None
            or close_value is None
            or not _ohlc_geometry_ok(open_value, high_value, low_value, close_value)
        ):
            # 无效/非有限/几何矛盾 OHLC 行不作为有效交易日线 (fail-closed),
            # 计入 invalid_bar_count / dropped_invalid_rows 便于与停牌缺失区分。
            invalid_period_start, _ = _period_bounds(trade_date, period)
            invalid_by_period[invalid_period_start] = (
                invalid_by_period.get(invalid_period_start, 0) + 1
            )
            dropped_invalid_rows += 1
            continue
        valid_bars.append(
            _DailyBar(
                trade_date=trade_date,
                open_=open_value,
                high=high_value,
                low=low_value,
                close=close_value,
                volume=_finite_nonneg(row.get("volume")),
                amount=_finite_nonneg(row.get("amount")),
            )
        )

    # ── 分组 (周按交易日历周 / 月按自然月), 桶按首日升序 ──
    groups: dict[date, list[_DailyBar]] = {}
    for bar in valid_bars:
        period_start, _period_end = _period_bounds(bar.trade_date, period)
        groups.setdefault(period_start, []).append(bar)

    buckets: list[dict[str, Any]] = []
    for period_start in sorted(groups):
        group = groups[period_start]
        first_bar = group[0]
        last_bar = group[-1]
        _period_start, period_end = _period_bounds(first_bar.trade_date, period)
        expected_days, last_trading_day = _calendar_window(period_start, period_end)

        if expected_days is None or expected_days == 0:
            # 离线日历窗外/无应有交易日 (fail-closed): 绝不猜测伪造 "full"。
            coverage = "unknown"
        elif len(group) < expected_days:
            coverage = "partial"
        else:
            coverage = "full"

        missing_volume = sum(1 for bar in group if bar.volume is None)
        volume_total = (
            None
            if missing_volume
            else float(sum(bar.volume for bar in group if bar.volume is not None))
        )
        missing_amount = sum(1 for bar in group if bar.amount is None)
        amount_total = (
            None
            if missing_amount
            else float(sum(bar.amount for bar in group if bar.amount is not None))
        )
        is_closed = _is_bucket_closed(
            last_trading_day,
            period_end=period_end,
            last_bar_date=last_bar.trade_date,
            as_of=cutoff,
            now_cn=now_cn,
            data_synced_as_of=synced_cutoff,
        )
        buckets.append(
            {
                "open": first_bar.open,
                "high": max(bar.high for bar in group),
                "low": min(bar.low for bar in group),
                "close": last_bar.close,
                "volume": volume_total,
                "amount": amount_total,
                "first_bar_time": _bar_time(first_bar.trade_date),
                "last_bar_time": _bar_time(last_bar.trade_date),
                "bar_count": len(group),
                "is_closed": bool(is_closed),
                "coverage": coverage,
                "expected_trading_days": expected_days,
                "last_trading_day": (
                    last_trading_day.isoformat() if last_trading_day else None
                ),
                "invalid_bar_count": invalid_by_period.get(period_start, 0),
                "amount_complete": missing_amount == 0,
                "amount_missing_bars": missing_amount,
                "volume_complete": missing_volume == 0,
                "volume_missing_bars": missing_volume,
            }
        )

    excluded_provisional_bars = 0
    if exclude_provisional:
        kept = [bucket for bucket in buckets if bucket["is_closed"]]
        excluded_provisional_bars = len(buckets) - len(kept)
        buckets = kept

    has_provisional_bar = any(not bucket["is_closed"] for bucket in buckets)
    return {
        "symbol": str(symbol),
        "period": period,
        "adjustment": adjustment,
        "timezone": TIMEZONE,
        "as_of": cutoff.isoformat(),
        "data_synced_as_of": (
            synced_cutoff.isoformat() if synced_cutoff is not None else None
        ),
        "source_snapshot_hash": snapshot_hash,
        "has_provisional_bar": has_provisional_bar,
        "provisional_notice": PROVISIONAL_NOTICE if has_provisional_bar else None,
        "exclude_provisional": bool(exclude_provisional),
        "excluded_provisional_bars": excluded_provisional_bars,
        "dropped_invalid_rows": dropped_invalid_rows,
        "bars": buckets,
    }
