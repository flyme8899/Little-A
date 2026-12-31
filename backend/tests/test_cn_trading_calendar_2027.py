"""Item 162 PR-C1：2026–2027 官方离线交易日历与消费方行为测试。

全部离线运行：fuyao/tickflow 外部边界用 monkeypatch 隔离，不写生产数据目录。
"""
from __future__ import annotations

from datetime import UTC, date, datetime, timedelta, timezone
from datetime import time as dt_time
from types import SimpleNamespace

import polars as pl
import pytest

from app.data_providers import custom as custom_sources
from app.news import etf_flow
from app.services import data_integrity as di
from app.services import trading_day
from app.services.cn_trading_calendar import (
    CN_WEEKDAY_HOLIDAYS,
    COVERAGE_END,
    COVERAGE_START,
    is_cn_trading_day_offline,
    next_cn_trading_day_offline,
    prev_cn_trading_day_offline,
)

CN = timezone(timedelta(hours=8))

# 按节日分组的独立需求口径（不引用被测模块常量反推预期）
OFFICIAL_HOLIDAYS_BY_GROUP = {
    "2026元旦": ["2026-01-01", "2026-01-02"],
    "2026春节": [
        "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23",
    ],
    "2026清明": ["2026-04-06"],
    "2026劳动": ["2026-05-01", "2026-05-04", "2026-05-05"],
    "2026端午": ["2026-06-19"],
    "2026中秋": ["2026-09-25"],
    "2026国庆": [
        "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
    ],
    "2027元旦": ["2027-01-01"],
    "2027春节": [
        "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
    ],
    "2027清明": ["2027-04-05"],
    "2027劳动": ["2027-05-03", "2027-05-04", "2027-05-05"],
    "2027端午": ["2027-06-09"],
    "2027中秋": ["2027-09-15"],
    "2027国庆": [
        "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
    ],
}
ALL_OFFICIAL_HOLIDAYS = [
    date.fromisoformat(s)
    for group in OFFICIAL_HOLIDAYS_BY_GROUP.values()
    for s in group
]


@pytest.fixture(autouse=True)
def _clean_probe_cache():
    trading_day.reset_cache()
    saved_cal = di._CAL
    di._CAL = (0.0, None)
    yield
    di._CAL = saved_cal
    trading_day.reset_cache()


def _set_fuyao(monkeypatch, days=None, raises=False):
    """配置假的 custom_sources.fuyao 边界；days=None 表示未配置 fuyao。"""
    def trading_days():
        if raises:
            raise RuntimeError("offline or upstream failure")
        return set(days or ())

    monkeypatch.setattr(custom_sources, "is_custom_provider", lambda name: days is not None)
    monkeypatch.setattr(
        custom_sources, "get_provider", lambda name: SimpleNamespace(trading_days=trading_days)
    )


def _offline_only(monkeypatch, today: date, clock_time: dt_time = dt_time(10, 0)):
    """模拟完全离线（无 fuyao、tickflow 快照异常），并把实时时钟冻结到指定日期。"""
    _set_fuyao(monkeypatch, None)

    def _no_tickflow_client():
        raise RuntimeError("tickflow offline")

    import app.tickflow.client as tf_client

    monkeypatch.setattr(tf_client, "get_client", _no_tickflow_client)
    monkeypatch.setattr(
        trading_day, "cn_now", lambda: datetime.combine(today, clock_time, tzinfo=CN)
    )


# ── 纯离线日历表 ──────────────────────────────────────────────────────


def test_constants_and_frozen_holiday_set():
    assert date(2026, 1, 1) == COVERAGE_START
    assert date(2027, 12, 31) == COVERAGE_END
    assert isinstance(CN_WEEKDAY_HOLIDAYS, frozenset)
    assert frozenset(ALL_OFFICIAL_HOLIDAYS) == CN_WEEKDAY_HOLIDAYS
    assert len(OFFICIAL_HOLIDAYS_BY_GROUP) == 14  # 两年各 7 个节日
    assert len(CN_WEEKDAY_HOLIDAYS) == 37  # 2026 19 天 + 2027 18 天
    assert all(d.weekday() < 5 for d in CN_WEEKDAY_HOLIDAYS)


@pytest.mark.parametrize("d", ALL_OFFICIAL_HOLIDAYS)
def test_each_official_weekday_holiday_is_closed(d):
    assert d.weekday() < 5
    assert is_cn_trading_day_offline(d) is False


def test_weekends_and_normal_weekdays_inside_coverage():
    total_days = (COVERAGE_END - COVERAGE_START).days + 1
    weekend_days = 0
    for offset in range(total_days):
        d = COVERAGE_START + timedelta(days=offset)
        verdict = is_cn_trading_day_offline(d)
        if d.weekday() >= 5:
            weekend_days += 1
            assert verdict is False
        else:
            assert verdict == (d not in CN_WEEKDAY_HOLIDAYS)
    assert weekend_days == 208


@pytest.mark.parametrize(
    ("base", "next_expected", "prev_expected"),
    [
        ("2026-12-31", "2027-01-04", "2026-12-30"),
        ("2027-01-01", "2027-01-04", "2026-12-31"),
        ("2027-01-04", "2027-01-05", "2026-12-31"),
        ("2027-02-04", "2027-02-15", "2027-02-03"),
        ("2027-02-05", "2027-02-15", "2027-02-04"),
        ("2027-02-14", "2027-02-15", "2027-02-04"),
        ("2026-02-14", "2026-02-24", "2026-02-13"),
        ("2027-04-03", "2027-04-06", "2027-04-02"),
        ("2027-05-01", "2027-05-06", "2027-04-30"),
        ("2027-06-09", "2027-06-10", "2027-06-08"),
        ("2027-09-15", "2027-09-16", "2027-09-14"),
        ("2027-10-01", "2027-10-08", "2027-09-30"),
    ],
)
def test_next_and_prev_across_major_holidays(base, next_expected, prev_expected):
    b = date.fromisoformat(base)
    assert next_cn_trading_day_offline(b) == date.fromisoformat(next_expected)
    assert prev_cn_trading_day_offline(b) == date.fromisoformat(prev_expected)


def test_spring_festival_2027_continuous_closure_through_feb_14():
    # 法定休市 2/5–2/13 的工作日 + 2/6-2/7、2/14 周末 → 2/5 至 2/14 连续休市，2/15 开市
    cur = date(2027, 2, 5)
    while cur <= date(2027, 2, 14):
        assert is_cn_trading_day_offline(cur) is False, cur
        cur += timedelta(days=1)
    assert is_cn_trading_day_offline(date(2027, 2, 4)) is True
    assert is_cn_trading_day_offline(date(2027, 2, 15)) is True
    assert next_cn_trading_day_offline(date(2027, 2, 4)) == date(2027, 2, 15)
    assert prev_cn_trading_day_offline(date(2027, 2, 15)) == date(2027, 2, 4)


def test_out_of_coverage_fail_closed_none_and_never_guess():
    assert is_cn_trading_day_offline(date(2025, 12, 31)) is None
    assert is_cn_trading_day_offline(date(2028, 1, 3)) is None  # 周一，窗外
    assert is_cn_trading_day_offline(date(2028, 1, 1)) is None  # 周六，窗外同样 fail-closed
    assert next_cn_trading_day_offline(date(2027, 12, 31)) is None
    assert prev_cn_trading_day_offline(date(2026, 1, 1)) is None
    # 2026-01-01/02 元旦休市 + 01-03/04 周末，1/5 往前覆盖窗内无更早交易日
    assert prev_cn_trading_day_offline(date(2026, 1, 5)) is None
    assert prev_cn_trading_day_offline(date(2026, 1, 6)) == date(2026, 1, 5)
    assert next_cn_trading_day_offline(date(2027, 12, 30)) == date(2027, 12, 31)


# ── trading_day 探针集成 ───────────────────────────────────────────────


def test_trading_day_offline_new_year_and_first_open_day(monkeypatch):
    _offline_only(monkeypatch, date(2027, 1, 1), dt_time(10, 0))
    assert trading_day.is_trading_day() is False
    # 消费方：实时行情门控与分钟增量 gate 在元旦休市自动关闭
    from app.services.quote_service import QuoteService

    qs = QuoteService()
    assert qs._should_poll_for_phase("morning") is False

    from app.services.minute_refresh import MinuteRefreshService

    svc = MinuteRefreshService.__new__(MinuteRefreshService)
    svc._app_state = None
    monkeypatch.setattr(
        "app.services.minute_refresh.preferences.get_minute_refresh_enabled", lambda: True
    )
    monkeypatch.setattr(svc, "capability_ok", lambda: True)
    monkeypatch.setattr(
        "app.services.minute_refresh._in_continuous_session", lambda now=None: True
    )
    assert svc._gate_reason() == "holiday"

    _offline_only(monkeypatch, date(2027, 1, 4), dt_time(10, 0))
    trading_day.reset_cache()
    assert trading_day.is_trading_day() is True
    assert qs._should_poll_for_phase("morning") is True
    assert svc._gate_reason() is None


def test_trading_day_non_today_never_touches_today_cache(monkeypatch):
    today = date(2026, 12, 31)
    fuyao_calls = []

    def fake_fuyao(now):
        fuyao_calls.append(now.date())
        return True

    _set_fuyao(monkeypatch, None)
    monkeypatch.setattr(trading_day, "cn_now", lambda: datetime(2026, 12, 31, 11, 0, tzinfo=CN))
    monkeypatch.setattr(trading_day, "_probe_fuyao", fake_fuyao)
    monkeypatch.setattr(
        trading_day,
        "_probe_tickflow",
        lambda now: (_ for _ in ()).throw(AssertionError("非今日查询不应调 tickflow 快照探针")),
    )
    # 今日在线探针写入缓存
    assert trading_day.is_trading_day() is True
    assert trading_day._CACHE.day == today
    assert len(fuyao_calls) == 1

    # 非今日离线已知日期纯查表返回确定结果，不读写 _CACHE
    assert trading_day.is_trading_day(datetime(2027, 1, 1, 0, 0, tzinfo=CN)) is False
    assert trading_day.is_trading_day(datetime(2027, 1, 4, 0, 0, tzinfo=CN)) is True
    assert trading_day.is_trading_day(datetime(2027, 2, 8, 15, 0, tzinfo=CN)) is False
    assert trading_day.is_trading_day(datetime(2026, 9, 25, 12, 0, tzinfo=CN)) is False
    assert trading_day._CACHE.day == today
    assert trading_day._CACHE.verdict is True
    assert fuyao_calls == [today]

    # 非今日但超出离线覆盖窗：无在线结论时返回 None 且不写 _CACHE
    monkeypatch.setattr(trading_day, "_probe_fuyao", lambda now: None)
    assert trading_day.is_trading_day(datetime(2028, 1, 3, 10, 0, tzinfo=CN)) is None
    assert trading_day._CACHE.day == today
    # 再次查今日仍命中原缓存，不重打探针
    monkeypatch.setattr(
        trading_day, "_probe_fuyao", lambda now: (_ for _ in ()).throw(AssertionError("应命中缓存"))
    )
    assert trading_day.is_trading_day() is True


def test_trading_day_non_today_outside_coverage_can_use_online_fuyao(monkeypatch):
    monkeypatch.setattr(
        trading_day, "cn_now", lambda: datetime(2026, 12, 31, 10, 0, tzinfo=CN)
    )
    _set_fuyao(monkeypatch, {date(2028, 1, 3)})
    assert trading_day.is_trading_day(datetime(2028, 1, 3, 10, 0, tzinfo=CN)) is True
    assert trading_day._CACHE.day is None  # 非今日绝不写缓存


def test_probe_fuyao_outside_window_returns_none_not_false(monkeypatch):
    days = {date(2026, 9, 24), date(2026, 9, 28)}  # 窗口 09-24..09-28，09-25 休市
    _set_fuyao(monkeypatch, days)
    # 窗内工作日休市明确 False，窗内交易日 True
    assert trading_day._probe_fuyao(datetime(2026, 9, 25, 10, 0, tzinfo=CN)) is False
    assert trading_day._probe_fuyao(datetime(2026, 9, 28, 10, 0, tzinfo=CN)) is True
    # 上界/下界之外（含未来日期与窗口前日期）一律 None
    assert trading_day._probe_fuyao(datetime(2026, 9, 23, 10, 0, tzinfo=CN)) is None
    assert trading_day._probe_fuyao(datetime(2027, 1, 4, 10, 0, tzinfo=CN)) is None
    assert trading_day._probe_fuyao(datetime(2028, 1, 3, 10, 0, tzinfo=CN)) is None


# ── data_integrity 离线候选与扫描 ──────────────────────────────────────


def test_data_integrity_offline_2027_01_04_excludes_new_year(monkeypatch):
    _set_fuyao(monkeypatch, None)
    got = di._candidate_days(date(2027, 1, 4), 7)
    assert date(2027, 1, 1) not in got
    assert date(2027, 1, 4) not in got  # 严格早于 today
    assert date(2026, 12, 31) in got
    assert date(2026, 12, 30) in got

    spring = di._candidate_days(date(2027, 2, 15), 12)
    assert not any(date(2027, 2, 5) <= d <= date(2027, 2, 14) for d in spring)
    assert date(2027, 2, 4) in spring


def test_scan_recent_integrity_offline_2027_01_04_no_false_missing(monkeypatch, tmp_path):
    _set_fuyao(monkeypatch, None)
    for table in di._DAILY_TABLES:
        part = tmp_path / table / "date=2026-12-31"
        part.mkdir(parents=True)
        pl.DataFrame(
            {
                "symbol": ["600001.SH", "000001.SZ"],
                "date": [date(2026, 12, 31)] * 2,
                "open": [10.0, 20.0],
                "high": [10.5, 20.5],
                "low": [9.5, 19.5],
                "close": [10.2, 20.2],
                "volume": [1000.0, 2000.0],
                "quote_ts": [None, None],
            }
        ).write_parquet(part / "part.parquet")
    issues = di.scan_recent_integrity(tmp_path, today=date(2027, 1, 4))
    assert all(i.day != date(2027, 1, 1) for i in issues)
    assert di.earliest_issue_day(issues) != date(2027, 1, 1)


# ── etf_flow 跨年补采窗口 ──────────────────────────────────────────────


def test_etf_flow_next_business_day_across_new_year_and_spring_offline(monkeypatch):
    _set_fuyao(monkeypatch, None)
    assert etf_flow.day_was_trading(date(2027, 1, 1)) is False
    assert etf_flow.next_business_day(date(2026, 12, 31)) == date(2027, 1, 4)
    assert etf_flow.previous_trading_day(date(2027, 1, 4)) == date(2026, 12, 31)
    assert etf_flow.next_business_day(date(2027, 2, 4)) == date(2027, 2, 15)
    assert etf_flow.previous_trading_day(date(2027, 2, 15)) == date(2027, 2, 4)

    pub = datetime(2026, 12, 31, 16, 0, tzinfo=CN)
    recovery = etf_flow._recovery_days("12月31日ETF基金申购和赎回", pub)
    assert date(2027, 1, 4) in recovery


def test_etf_flow_fuyao_window_end_does_not_false_close_future_weekdays(monkeypatch):
    days = {date(2026, 12, 24), date(2026, 12, 25), date(2026, 12, 30), date(2026, 12, 31)}
    _set_fuyao(monkeypatch, days)
    # 窗外未来工作日不再误判 False；窗内不在交易日集合里的工作日仍 False
    assert etf_flow._fuyao_contains(date(2027, 1, 4)) is None
    assert etf_flow._fuyao_contains(date(2026, 12, 28)) is False
    assert etf_flow.next_business_day(date(2026, 12, 31)) == date(2027, 1, 4)
    assert etf_flow.next_business_day(date(2027, 2, 4)) == date(2027, 2, 15)


# ── R2（Grok R1 2P1+2P2+1P3）专项回归 ───────────────────────────────────


def test_r2_p1_1_next_prev_fail_closed_on_first_unknown():
    assert next_cn_trading_day_offline(date(2025, 12, 29)) is None
    assert next_cn_trading_day_offline(date(2025, 12, 31)) == date(2026, 1, 5)
    assert prev_cn_trading_day_offline(date(2028, 1, 5)) is None
    assert prev_cn_trading_day_offline(date(2028, 1, 1)) == date(2027, 12, 31)


def test_r2_p1_2_probe_fuyao_today_holiday_upper_extends_to_today(monkeypatch):
    # 模拟今日 2027-01-01 元旦休市：fuyao 列表最后一天 max(days)=2026-12-31 < 今日
    _set_fuyao(monkeypatch, {date(2026, 12, 30), date(2026, 12, 31)})
    monkeypatch.setattr(
        trading_day, "cn_now", lambda: datetime(2027, 1, 1, 10, 0, tzinfo=CN)
    )
    monkeypatch.setattr(
        trading_day,
        "_probe_tickflow",
        lambda now: (_ for _ in ()).throw(AssertionError("fuyao 今日休市已明确，不应再打 tickflow")),
    )
    assert trading_day._probe_fuyao(datetime(2027, 1, 1, 10, 0, tzinfo=CN)) is False
    assert trading_day.is_trading_day() is False


def test_r2_p1_2_probe_fuyao_outside_offline_coverage_today_holiday(monkeypatch):
    # 2028 窗外节假日：fuyao max(days)=2027-12-31，今日 2028-01-03 仍应按今日休市判 False；未来 01-04 为 None
    _set_fuyao(monkeypatch, {date(2027, 12, 30), date(2027, 12, 31)})
    monkeypatch.setattr(
        trading_day, "cn_now", lambda: datetime(2028, 1, 3, 10, 0, tzinfo=CN)
    )
    assert trading_day._probe_fuyao(datetime(2028, 1, 3, 10, 0, tzinfo=CN)) is False
    assert trading_day.is_trading_day() is False
    assert trading_day._probe_fuyao(datetime(2028, 1, 4, 10, 0, tzinfo=CN)) is None


def test_r2_p1_2_fuyao_contains_upper_extends_to_today_holiday(monkeypatch):
    _set_fuyao(monkeypatch, {date(2026, 12, 30), date(2026, 12, 31)})
    monkeypatch.setattr(etf_flow, "cn_now", lambda: datetime(2027, 1, 1, 8, 30, tzinfo=CN))
    assert etf_flow._fuyao_contains(date(2027, 1, 1)) is False
    assert etf_flow._fuyao_contains(date(2027, 1, 4)) is None


def test_r2_p2_1_day_was_trading_offline_fallback_and_check_morning(monkeypatch):
    # 离线 2027-01-01 08:30：昨日 2026-12-31 应判 True，昨日休市检查 is_check_morning 正常放行
    _offline_only(monkeypatch, date(2027, 1, 1), dt_time(8, 30))
    yesterday = etf_flow.day_was_trading(date(2026, 12, 31))
    today_flag = etf_flow.day_was_trading(date(2027, 1, 1))
    assert yesterday is True
    assert today_flag is False
    assert etf_flow.is_check_morning(
        datetime(2027, 1, 1, 8, 30, tzinfo=CN), today_flag, yesterday
    ) is True


def test_r2_p3_1_is_trading_day_normalizes_utc_to_cn_before_probes(monkeypatch):
    # UTC 2026-12-31 16:30 = 北京 2027-01-01 00:30（元旦休市，而非 2026-12-31 交易日）
    monkeypatch.setattr(
        trading_day, "cn_now", lambda: datetime(2027, 1, 1, 0, 30, tzinfo=CN)
    )
    _set_fuyao(monkeypatch, {date(2026, 12, 30), date(2026, 12, 31)})
    utc_instant = datetime(2026, 12, 31, 16, 30, tzinfo=UTC)
    assert trading_day.is_trading_day(utc_instant) is False

    seen = []

    def spy_tickflow(now):
        seen.append(now)
        return True

    trading_day.reset_cache()
    monkeypatch.setattr(trading_day, "_probe_fuyao", lambda now: None)
    monkeypatch.setattr(trading_day, "_probe_tickflow", spy_tickflow)
    assert trading_day.is_trading_day(utc_instant) is True
    assert len(seen) == 1
    assert seen[0].utcoffset() == timedelta(hours=8)
    assert seen[0].date() == date(2027, 1, 1)
