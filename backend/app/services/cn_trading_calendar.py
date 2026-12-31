"""A 股官方离线交易日历（2026-01-01 至 2027-12-31，纯 stdlib、零全局可变状态）。

数据口径：国务院办公厅节假日通知与沪深北交易所休市公告（Item 162 已逐日核验星期）。
A 股周末（周六/周日）恒休市、不因调休上班；本表只列落在周一至周五的休市日。
超出 ``[COVERAGE_START, COVERAGE_END]`` 的日期一律返回 ``None``（未知），绝不外推猜测。
"""
from __future__ import annotations

from datetime import date, timedelta

__all__ = [
    "CN_WEEKDAY_HOLIDAYS",
    "COVERAGE_END",
    "COVERAGE_START",
    "is_cn_trading_day_offline",
    "next_cn_trading_day_offline",
    "prev_cn_trading_day_offline",
]

COVERAGE_START = date(2026, 1, 1)
COVERAGE_END = date(2027, 12, 31)

# 2026 年 19 天工作日休市 + 2027 年 18 天工作日休市（周末已恒休市，不重复列入）。
CN_WEEKDAY_HOLIDAYS: frozenset[date] = frozenset(
    date.fromisoformat(s)
    for s in (
        # 2026 元旦
        "2026-01-01", "2026-01-02",
        # 2026 春节
        "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23",
        # 2026 清明
        "2026-04-06",
        # 2026 劳动节
        "2026-05-01", "2026-05-04", "2026-05-05",
        # 2026 端午
        "2026-06-19",
        # 2026 中秋
        "2026-09-25",
        # 2026 国庆
        "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
        # 2027 元旦（1/1–1/3 休市，1/4 周一开市）
        "2027-01-01",
        # 2027 春节（法定休市 2/5–2/13 内的工作日，叠加周末后连续休市至 2/14，2/15 周一开市）
        "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
        # 2027 清明
        "2027-04-05",
        # 2027 劳动节
        "2027-05-03", "2027-05-04", "2027-05-05",
        # 2027 端午
        "2027-06-09",
        # 2027 中秋
        "2027-09-15",
        # 2027 国庆
        "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
    )
)


def is_cn_trading_day_offline(d: date) -> bool | None:
    """离线判定某日是否 A 股交易日：周末 False，窗内工作日按官方表，窗外 None。"""
    if d < COVERAGE_START or d > COVERAGE_END:
        return None
    if d.weekday() >= 5:
        return False
    return d not in CN_WEEKDAY_HOLIDAYS


def next_cn_trading_day_offline(d: date) -> date | None:
    """严格晚于 ``d`` 的首个离线交易日；先遇窗外未知(None)立即 fail-closed 返回 None。"""
    cur = d + timedelta(days=1)
    while True:
        verdict = is_cn_trading_day_offline(cur)
        if verdict is None:
            return None
        if verdict:
            return cur
        cur += timedelta(days=1)


def prev_cn_trading_day_offline(d: date) -> date | None:
    """严格早于 ``d`` 的首个离线交易日；先遇窗外未知(None)立即 fail-closed 返回 None。"""
    cur = d - timedelta(days=1)
    while True:
        verdict = is_cn_trading_day_offline(cur)
        if verdict is None:
            return None
        if verdict:
            return cur
        cur -= timedelta(days=1)
