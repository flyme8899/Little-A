"""Item 173 PR-UX1A: DF-06/CF-15 live 行原始价补全 + 周/月 K OHLCV 聚合严格口径。

覆盖:
- CS-18: 盘中 live 行 raw_open/raw_high/raw_low/raw_close 在 none / forward、
  复权因子 == 1 / != 1、历史日线 + 盘中 live 拼接场景下的完整性、精确数学关系
  与非法枚举 422 拒收;
- 周 K / 月 K 聚合 5 条永久硬口径: 交易日历周(含国庆/春节跨长假/跨年)、自然月、
  整桶停牌不造零柱、部分停牌 coverage=partial、未收盘末桶 is_closed=False、
  as_of 先于聚合(PIT)、缺失 amount / NaN / Inf 护栏、source_snapshot_hash
  确定性复算、只读与断网验证、离线日历窗外 fail-closed。

全部离线: 外部边界用 monkeypatch 隔离, 不写生产数据目录、不触网。
"""
from __future__ import annotations

import hashlib
import json
import math
import socket
from datetime import date, datetime, timedelta, timezone

import polars as pl
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.api import kline as kline_api
from app.services import kline_rollup as rollup
from app.services.cn_trading_calendar import is_cn_trading_day_offline

CN = timezone(timedelta(hours=8))
SYMBOL = "600000.SH"
PROVISIONAL_NOTICE_LITERAL = (
    "当期未收盘临时桶，仅供展示参考，禁止写入不可变快照或用于 strict_pit 回测"
)


@pytest.fixture(autouse=True)
def _offline_preferences(monkeypatch):
    """隔离偏好读取: 测试统一走未压缩 JSON 路径, 不读真实用户偏好文件。"""
    monkeypatch.setattr("app.services.preferences.get_daily_batch_compress", lambda: False)
    monkeypatch.setattr("app.services.preferences.get_minute_batch_compress", lambda: False)


# ──────────────────────────────────────────────────────────────────────
# 通用断言 / 构造辅助
# ──────────────────────────────────────────────────────────────────────


def _assert_strict_json(payload) -> None:
    """响应必须严格 JSON 可序列化 (无 NaN / Infinity)。"""
    json.dumps(payload, ensure_ascii=False, allow_nan=False)


def _assert_all_finite(value) -> None:
    if isinstance(value, float):
        assert math.isfinite(value), value
    elif isinstance(value, dict):
        for item in value.values():
            _assert_all_finite(item)
    elif isinstance(value, list):
        for item in value:
            _assert_all_finite(item)


def _trading_days(start: date, end: date) -> list[date]:
    """独立日历口径 (权威 cn_trading_calendar): 窗内全部交易日。"""
    days: list[date] = []
    current = start
    while current <= end:
        verdict = is_cn_trading_day_offline(current)
        assert verdict is not None, current
        if verdict:
            days.append(current)
        current += timedelta(days=1)
    return days


def _bar(
    trade_date: date,
    open_: float,
    high: float,
    low: float,
    close: float,
    *,
    volume=100.0,
    amount=1000.0,
    **extra,
) -> dict:
    row = {
        "trade_date": trade_date,
        "open": open_,
        "high": high,
        "low": low,
        "close": close,
        "volume": volume,
        "amount": amount,
    }
    row.update(extra)
    return row


def _at(day: date, hour: int = 16, minute: int = 0, second: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=CN)


def _raw_bar(
    trade_date: date,
    raw_open: float,
    raw_high: float,
    raw_low: float,
    raw_close: float,
    factor: float,
    *,
    volume=100.0,
    amount=1000.0,
    with_raw_open: bool = False,
) -> dict:
    """仓库 enriched 行形态: 前复权 OHLC + 原始 raw_close/raw_high/raw_low。"""
    row = {
        "trade_date": trade_date,
        "open": raw_open * factor,
        "high": raw_high * factor,
        "low": raw_low * factor,
        "close": raw_close * factor,
        "volume": volume,
        "amount": amount,
        "raw_close": raw_close,
        "raw_high": raw_high,
        "raw_low": raw_low,
    }
    if with_raw_open:
        row["raw_open"] = raw_open
    return row


# ──────────────────────────────────────────────────────────────────────
# 日 K 端点测试辅助 (DF-06 / CS-18)
# ──────────────────────────────────────────────────────────────────────


class _FakeQuoteService:
    def __init__(self, frame: pl.DataFrame, trade_date: date | None) -> None:
        self._frame = frame
        self._trade_date = trade_date

    def get_enriched_today(self):
        return self._frame, self._trade_date


class _DailyRepo:
    """只读 fake repo: 日 K 历史 + 维表, 不触盘/不触网。"""

    def __init__(self, history: pl.DataFrame | None, asset_type: str = "stock") -> None:
        self.history = history if history is not None else pl.DataFrame()
        self.asset_type = asset_type
        self.calls: list[tuple[str, str, date, date, list[str] | None]] = []

    def resolve_asset_type(self, symbol: str) -> str:
        return self.asset_type

    def get_instruments(self) -> pl.DataFrame:
        return pl.DataFrame(
            {
                "symbol": [SYMBOL],
                "name": ["浦发银行"],
                "total_shares": [1.0],
                "float_shares": [1.0],
            }
        )

    def get_daily_asset(self, asset_type, symbol, start, end, columns=None):
        self.calls.append((asset_type, symbol, start, end, columns))
        if self.history.is_empty():
            return pl.DataFrame()
        df = self.history
        if "date" in df.columns:
            df = df.filter((pl.col("date") >= start) & (pl.col("date") <= end))
        if columns:
            existing = [column for column in columns if column in df.columns]
            df = df.select(existing)
        return df


def _daily_history(*rows: dict) -> pl.DataFrame:
    return pl.DataFrame(list(rows))


def _live_frame(
    trade_date: date,
    raw_open: float,
    raw_high: float,
    raw_low: float,
    raw_close: float,
    *,
    factor: float = 1.0,
    with_raw: bool = True,
    with_raw_open: bool = False,
    extra_columns: dict | None = None,
) -> pl.DataFrame:
    data: dict[str, list] = {
        "symbol": [SYMBOL],
        "date": [trade_date],
        "open": [raw_open * factor],
        "high": [raw_high * factor],
        "low": [raw_low * factor],
        "close": [raw_close * factor],
        "volume": [2000.0],
        "amount": [20000.0],
        "change_pct": [0.01],
    }
    if with_raw:
        data["raw_close"] = [raw_close]
        data["raw_high"] = [raw_high]
        data["raw_low"] = [raw_low]
    if with_raw_open:
        data["raw_open"] = [raw_open]
    if extra_columns:
        data.update(extra_columns)
    return pl.DataFrame(data)


def _daily_client(
    monkeypatch,
    *,
    history: pl.DataFrame | None,
    live: pl.DataFrame,
    trade_date: date,
    asset_type: str = "stock",
) -> tuple[TestClient, _DailyRepo]:
    monkeypatch.setattr(kline_api, "cn_today", lambda: trade_date)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(trade_date, 10, 0))
    repo = _DailyRepo(history, asset_type)
    app = FastAPI()
    app.include_router(kline_api.router)
    app.state.repo = repo
    app.state.quote_service = _FakeQuoteService(live, trade_date)
    app.state.capabilities = None
    return TestClient(app), repo


def _history_record(
    trade_date: date,
    raw_open: float,
    raw_high: float,
    raw_low: float,
    raw_close: float,
    factor: float,
    *,
    volume: float = 1000.0,
    amount: float = 10000.0,
) -> dict:
    return {
        "symbol": SYMBOL,
        "date": trade_date,
        "open": raw_open * factor,
        "high": raw_high * factor,
        "low": raw_low * factor,
        "close": raw_close * factor,
        "volume": volume,
        "amount": amount,
        "raw_close": raw_close,
        "raw_high": raw_high,
        "raw_low": raw_low,
    }


# ──────────────────────────────────────────────────────────────────────
# CS-18 / DF-06 / CF-15: 盘中 live 行原始 OHLC 投影
# ──────────────────────────────────────────────────────────────────────


def test_cs18_live_row_has_raw_fields_factor_one_default_and_forward(monkeypatch) -> None:
    today = date(2026, 3, 2)
    live = _live_frame(today, 10.0, 10.8, 9.9, 10.6, factor=1.0)
    client, _ = _daily_client(monkeypatch, history=None, live=live, trade_date=today)

    response = client.get("/api/kline/daily/latest", params={"symbol": SYMBOL})
    assert response.status_code == 200
    body = response.json()
    assert body["source"] == "live"
    assert "adjustment" not in body  # 未传新参数: 旧响应契约保持
    row = body["row"]
    for key in ("raw_open", "raw_high", "raw_low", "raw_close"):
        assert key in row
    assert row["raw_open"] == pytest.approx(10.0)
    assert row["raw_high"] == pytest.approx(10.8)
    assert row["raw_low"] == pytest.approx(9.9)
    assert row["raw_close"] == pytest.approx(10.6)
    assert row["open"] == pytest.approx(10.0)
    assert row["close"] == pytest.approx(10.6)
    _assert_strict_json(body)

    # 源行仅提供前复权 OHLC (无 raw_*): 按仓库未复权不变量 raw == adjusted。
    live_no_raw = _live_frame(today, 10.0, 10.8, 9.9, 10.6, factor=1.0, with_raw=False)
    client2, _ = _daily_client(
        monkeypatch, history=None, live=live_no_raw, trade_date=today
    )
    row2 = client2.get(
        "/api/kline/daily/latest", params={"symbol": SYMBOL}
    ).json()["row"]
    assert row2["raw_open"] == pytest.approx(10.0)
    assert row2["raw_high"] == pytest.approx(10.8)
    assert row2["raw_low"] == pytest.approx(9.9)
    assert row2["raw_close"] == pytest.approx(10.6)

    # 受控 forward 路径: 回传 adjustment, raw_* 同样齐备。
    response_fwd = client.get(
        "/api/kline/daily/latest",
        params={"symbol": SYMBOL, "adjustment": "forward"},
    )
    assert response_fwd.status_code == 200
    body_fwd = response_fwd.json()
    assert body_fwd["adjustment"] == "forward"
    assert body_fwd["row"]["raw_close"] == pytest.approx(10.6)


def test_cs18_live_row_factor_not_one_forward_vs_none_exact_relation(monkeypatch) -> None:
    today = date(2026, 3, 2)
    factor = 2.0
    # raw_open 缺省, 由 adjusted_open / factor 精确反推。
    live = _live_frame(
        today,
        4.8,
        5.5,
        4.5,
        5.0,
        factor=factor,
        with_raw=True,
        with_raw_open=False,
    )
    client, _ = _daily_client(monkeypatch, history=None, live=live, trade_date=today)

    # forward: OHLC 为前复权价, raw_* 为原始价, 精确满足 adjusted = raw * factor。
    body_fwd = client.get(
        "/api/kline/daily/latest",
        params={"symbol": SYMBOL, "adjustment": "forward"},
    ).json()
    row_fwd = body_fwd["row"]
    assert row_fwd["open"] == pytest.approx(9.6)
    assert row_fwd["high"] == pytest.approx(11.0)
    assert row_fwd["low"] == pytest.approx(9.0)
    assert row_fwd["close"] == pytest.approx(10.0)
    assert row_fwd["raw_open"] == pytest.approx(4.8)
    assert row_fwd["raw_high"] == pytest.approx(5.5)
    assert row_fwd["raw_low"] == pytest.approx(4.5)
    assert row_fwd["raw_close"] == pytest.approx(5.0)
    live_factor = row_fwd["close"] / row_fwd["raw_close"]
    assert live_factor == pytest.approx(factor)
    for adjusted_key, raw_key in (
        ("open", "raw_open"),
        ("high", "raw_high"),
        ("low", "raw_low"),
        ("close", "raw_close"),
    ):
        assert row_fwd[raw_key] * live_factor == pytest.approx(row_fwd[adjusted_key])
        assert row_fwd[adjusted_key] / live_factor == pytest.approx(row_fwd[raw_key])

    # none: OHLC 直接切换为原始价口径, raw_* 与 OHLC 一致。
    body_none = client.get(
        "/api/kline/daily/latest",
        params={"symbol": SYMBOL, "adjustment": "none"},
    ).json()
    assert body_none["adjustment"] == "none"
    row_none = body_none["row"]
    assert row_none["open"] == pytest.approx(4.8)
    assert row_none["high"] == pytest.approx(5.5)
    assert row_none["low"] == pytest.approx(4.5)
    assert row_none["close"] == pytest.approx(5.0)
    assert row_none["raw_open"] == pytest.approx(4.8)
    assert row_none["raw_high"] == pytest.approx(5.5)
    assert row_none["raw_low"] == pytest.approx(4.5)
    assert row_none["raw_close"] == pytest.approx(5.0)
    _assert_strict_json(body_none)


def test_cs18_history_plus_live_splice_none_forward_and_default(monkeypatch) -> None:
    today = date(2026, 3, 3)  # 周二; 昨日 3/2 为交易日
    yesterday = date(2026, 3, 2)
    factor = 2.0
    history = _daily_history(
        _history_record(yesterday, 4.0, 5.0, 3.0, 4.5, factor)
    )
    live = _live_frame(
        today, 4.8, 5.5, 4.5, 5.0, factor=factor, with_raw=True, with_raw_open=False
    )
    client, _ = _daily_client(monkeypatch, history=history, live=live, trade_date=today)

    # ── forward 受控契约: 历史行 + live 行统一含 raw_*, OHLC 前复权 ──
    resp_fwd = client.get(
        "/api/kline/daily", params={"symbol": SYMBOL, "adjustment": "forward"}
    )
    assert resp_fwd.status_code == 200
    body_fwd = resp_fwd.json()
    assert body_fwd["adjustment"] == "forward"
    rows_fwd = body_fwd["rows"]
    assert [str(row["date"])[:10] for row in rows_fwd] == [
        yesterday.isoformat(),
        today.isoformat(),
    ]
    for row in rows_fwd:
        assert {"raw_open", "raw_high", "raw_low", "raw_close"} <= set(row)
        row_factor = row["close"] / row["raw_close"]
        assert row_factor == pytest.approx(factor)
        for adjusted_key, raw_key in (
            ("open", "raw_open"),
            ("high", "raw_high"),
            ("low", "raw_low"),
            ("close", "raw_close"),
        ):
            assert row[raw_key] * row_factor == pytest.approx(row[adjusted_key])

    hist_fwd, live_fwd = rows_fwd
    assert hist_fwd["open"] == pytest.approx(8.0)
    assert hist_fwd["high"] == pytest.approx(10.0)
    assert hist_fwd["low"] == pytest.approx(6.0)
    assert hist_fwd["close"] == pytest.approx(9.0)
    assert hist_fwd["raw_open"] == pytest.approx(4.0)
    assert hist_fwd["raw_high"] == pytest.approx(5.0)
    assert hist_fwd["raw_low"] == pytest.approx(3.0)
    assert hist_fwd["raw_close"] == pytest.approx(4.5)
    assert live_fwd["is_live"] is True
    assert live_fwd["open"] == pytest.approx(9.6)
    assert live_fwd["high"] == pytest.approx(11.0)
    assert live_fwd["low"] == pytest.approx(9.0)
    assert live_fwd["close"] == pytest.approx(10.0)
    assert live_fwd["raw_open"] == pytest.approx(4.8)
    assert live_fwd["raw_high"] == pytest.approx(5.5)
    assert live_fwd["raw_low"] == pytest.approx(4.5)
    assert live_fwd["raw_close"] == pytest.approx(5.0)

    # ── none 受控契约: 历史 + live 均投影到原始价 OHLC, raw_* 保持一致 ──
    resp_none = client.get(
        "/api/kline/daily", params={"symbol": SYMBOL, "adjustment": "none"}
    )
    assert resp_none.status_code == 200
    body_none = resp_none.json()
    assert body_none["adjustment"] == "none"
    hist_none, live_none = body_none["rows"]
    assert hist_none["open"] == pytest.approx(4.0)
    assert hist_none["high"] == pytest.approx(5.0)
    assert hist_none["low"] == pytest.approx(3.0)
    assert hist_none["close"] == pytest.approx(4.5)
    assert hist_none["raw_open"] == pytest.approx(4.0)
    assert hist_none["raw_close"] == pytest.approx(4.5)
    assert live_none["open"] == pytest.approx(4.8)
    assert live_none["high"] == pytest.approx(5.5)
    assert live_none["low"] == pytest.approx(4.5)
    assert live_none["close"] == pytest.approx(5.0)
    assert live_none["raw_open"] == pytest.approx(4.8)
    assert live_none["raw_close"] == pytest.approx(5.0)
    assert live_none["is_live"] is True
    # 量/额不随复权口径变化。
    assert hist_none["volume"] == pytest.approx(1000.0)
    assert hist_none["amount"] == pytest.approx(10000.0)
    assert live_none["volume"] == pytest.approx(2000.0)
    assert live_none["amount"] == pytest.approx(20000.0)

    # ── 默认(不传 adjustment): 历史行原样, live 行仍补齐 raw_* ──
    resp_default = client.get("/api/kline/daily", params={"symbol": SYMBOL})
    body_default = resp_default.json()
    assert "adjustment" not in body_default
    hist_def, live_def = body_default["rows"]
    assert "raw_open" not in hist_def  # 旧默认历史行字段不变
    assert hist_def["open"] == pytest.approx(8.0)
    assert live_def["open"] == pytest.approx(9.6)  # 旧默认仍为前复权 OHLC
    assert live_def["raw_open"] == pytest.approx(4.8)
    assert live_def["raw_close"] == pytest.approx(5.0)
    _assert_strict_json(body_fwd)
    _assert_strict_json(body_none)


@pytest.mark.parametrize("bad", ["raw", "qfq", "hfq", "Forward", "forward ", "", "unknown"])
def test_cs18_invalid_adjustment_rejected_422(monkeypatch, bad: str) -> None:
    today = date(2026, 3, 2)
    live = _live_frame(today, 10.0, 10.8, 9.9, 10.6)
    client, _ = _daily_client(monkeypatch, history=None, live=live, trade_date=today)

    for path in ("/api/kline/daily", "/api/kline/daily/latest"):
        response = client.get(path, params={"symbol": SYMBOL, "adjustment": bad})
        assert response.status_code == 422, (path, bad, response.text)

    with pytest.raises(HTTPException) as exc_info:
        kline_api._validate_daily_adjustment(bad)
    assert exc_info.value.status_code == 422


def test_cs18_validate_daily_adjustment_accepts_none_forward() -> None:
    assert kline_api._validate_daily_adjustment(None) is None
    assert kline_api._validate_daily_adjustment("none") == "none"
    assert kline_api._validate_daily_adjustment("forward") == "forward"


def test_cs18_live_raw_nonfinite_and_zero_never_fabricated(monkeypatch) -> None:
    today = date(2026, 3, 2)
    # 显式 raw_close=NaN / raw_high=Inf: 非有限值必须落 None, 不得为 0 或 NaN。
    live = _live_frame(
        today,
        4.8,
        5.5,
        4.5,
        5.0,
        factor=2.0,
        with_raw=True,
        extra_columns={
            "raw_close": [float("nan")],
            "raw_high": [float("inf")],
        },
    )
    client, _ = _daily_client(monkeypatch, history=None, live=live, trade_date=today)
    response = client.get("/api/kline/daily/latest", params={"symbol": SYMBOL})
    assert response.status_code == 200
    body = response.json()
    row = body["row"]
    assert row["raw_close"] is None
    assert row["raw_high"] is None
    assert row["raw_open"] is None
    assert row["raw_low"] == pytest.approx(4.5)  # 显式有限原始低价仍保留
    assert row["close"] == pytest.approx(10.0)
    _assert_strict_json(body)

    # 显式 raw_close=0: 绝不静默补零, 返回 None 并让无法反推的 raw_* 为 None。
    zero_raw = _live_frame(
        today,
        4.8,
        5.5,
        4.5,
        5.0,
        factor=2.0,
        with_raw=False,
        extra_columns={
            "raw_close": [0.0],
            "raw_high": [0.0],
            "raw_low": [0.0],
        },
    )
    client_zero, _ = _daily_client(
        monkeypatch, history=None, live=zero_raw, trade_date=today
    )
    row_zero = client_zero.get(
        "/api/kline/daily/latest", params={"symbol": SYMBOL}
    ).json()["row"]
    assert row_zero["raw_close"] is None
    assert row_zero["raw_high"] is None
    assert row_zero["raw_low"] is None
    assert row_zero["raw_open"] is None

    # 非交易时段 API 返回 open/high/low=0: 既有 close 兜底保留, raw_* 同口径兜底
    # 为 raw_close (不产生 0 值蜡烛/假零原始价)。
    zero_ohl = _live_frame(
        today, 0.0, 0.0, 0.0, 5.0, factor=2.0, with_raw=True, with_raw_open=False
    )
    client_ohl, _ = _daily_client(
        monkeypatch, history=None, live=zero_ohl, trade_date=today
    )
    row_ohl = client_ohl.get(
        "/api/kline/daily/latest", params={"symbol": SYMBOL}
    ).json()["row"]
    assert row_ohl["open"] == pytest.approx(10.0)
    assert row_ohl["high"] == pytest.approx(10.0)
    assert row_ohl["low"] == pytest.approx(10.0)
    assert row_ohl["raw_open"] == pytest.approx(5.0)
    assert row_ohl["raw_high"] == pytest.approx(5.0)
    assert row_ohl["raw_low"] == pytest.approx(5.0)
    assert row_ohl["raw_close"] == pytest.approx(5.0)


# ──────────────────────────────────────────────────────────────────────
# 周 K / 月 K 聚合: 5 条硬口径全场景
# ──────────────────────────────────────────────────────────────────────


def test_week_rollup_full_week_ohlcv_metadata_and_response() -> None:
    days = [date(2026, 3, 2) + timedelta(days=offset) for offset in range(5)]
    bars = [
        _bar(days[0], 10.0, 10.4, 9.8, 10.2, volume=100.0, amount=1000.0),
        _bar(days[1], 10.5, 10.9, 10.2, 10.8, volume=200.0, amount=2000.0),
        _bar(days[2], 11.0, 11.3, 10.7, 10.9, volume=300.0, amount=3000.0),
        _bar(days[3], 10.8, 11.1, 10.5, 11.0, volume=400.0, amount=4000.0),
        _bar(days[4], 11.2, 11.6, 11.0, 11.4, volume=500.0, amount=5000.0),
    ]
    as_of = date(2026, 3, 9)
    result = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )

    assert result["symbol"] == SYMBOL
    assert result["period"] == "week"
    assert result["adjustment"] == "forward"
    assert result["timezone"] == "Asia/Shanghai"
    assert result["as_of"] == "2026-03-09"
    assert result["has_provisional_bar"] is False
    assert result["provisional_notice"] is None
    assert result["exclude_provisional"] is False
    assert len(result["source_snapshot_hash"]) == 64
    int(result["source_snapshot_hash"], 16)

    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["open"] == pytest.approx(10.0)
    assert bucket["high"] == pytest.approx(11.6)
    assert bucket["low"] == pytest.approx(9.8)
    assert bucket["close"] == pytest.approx(11.4)
    assert bucket["volume"] == pytest.approx(1500.0)
    assert bucket["amount"] == pytest.approx(15000.0)
    assert bucket["first_bar_time"] == "2026-03-02T15:00:00+08:00"
    assert bucket["last_bar_time"] == "2026-03-06T15:00:00+08:00"
    assert bucket["bar_count"] == 5
    assert bucket["is_closed"] is True
    assert type(bucket["is_closed"]) is bool
    assert bucket["coverage"] == "full"
    assert bucket["expected_trading_days"] == 5
    assert bucket["last_trading_day"] == "2026-03-06"
    assert bucket["amount_complete"] is True
    assert bucket["amount_missing_bars"] == 0
    assert bucket["volume_complete"] is True
    assert bucket["volume_missing_bars"] == 0
    _assert_strict_json(result)


def test_week_rollup_national_day_and_spring_festival_holiday_weeks() -> None:
    bars = [
        # 2026 国庆周: 9/28, 9/29, 9/30 三个交易日 (10/1-10/4 休市)
        _bar(date(2026, 9, 28), 10.0, 10.5, 9.5, 10.2),
        _bar(date(2026, 9, 29), 10.2, 10.8, 10.0, 10.6),
        _bar(date(2026, 9, 30), 10.6, 11.0, 10.4, 10.9),
        # 国庆后短周: 10/5-10/7 休市, 仅 10/8, 10/9 两个交易日
        _bar(date(2026, 10, 8), 11.0, 11.4, 10.8, 11.2),
        _bar(date(2026, 10, 9), 11.2, 11.6, 11.0, 11.5),
        # 2026 春节后首周: 2/23 休市, 2/24-2/27 四个交易日
        _bar(date(2026, 2, 24), 8.0, 8.4, 7.8, 8.2),
        _bar(date(2026, 2, 25), 8.2, 8.6, 8.0, 8.5),
        _bar(date(2026, 2, 26), 8.5, 8.9, 8.3, 8.7),
        _bar(date(2026, 2, 27), 8.7, 9.1, 8.6, 9.0),
    ]
    as_of = date(2026, 10, 12)
    result = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    buckets = result["bars"]
    assert [bucket["first_bar_time"][:10] for bucket in buckets] == [
        "2026-02-24",
        "2026-09-28",
        "2026-10-08",
    ]
    spring_bucket, national_bucket, post_national_bucket = buckets

    assert spring_bucket["expected_trading_days"] == 4
    assert spring_bucket["bar_count"] == 4
    assert spring_bucket["coverage"] == "full"
    assert spring_bucket["last_trading_day"] == "2026-02-27"
    assert spring_bucket["is_closed"] is True

    assert national_bucket["expected_trading_days"] == 3
    assert national_bucket["bar_count"] == 3
    assert national_bucket["coverage"] == "full"
    assert national_bucket["last_trading_day"] == "2026-09-30"
    assert national_bucket["last_bar_time"] == "2026-09-30T15:00:00+08:00"

    assert post_national_bucket["expected_trading_days"] == 2
    assert post_national_bucket["bar_count"] == 2
    assert post_national_bucket["coverage"] == "full"
    assert post_national_bucket["last_trading_day"] == "2026-10-09"

    # 2/16-2/22 整周无交易日 → 不产生桶; 10/1-10/4 也不得夹带进邻周。
    first_dates = {bucket["first_bar_time"][:10] for bucket in buckets}
    assert "2026-02-16" not in first_dates
    assert "2026-10-01" not in first_dates
    assert result["has_provisional_bar"] is False

    # 少一根 bar 时, 按交易日历应有 4 天 → 强制 coverage=partial。
    partial = rollup.rollup_daily_bars(
        bars[:5] + bars[5:8],  # 春节周仅 3 根 (2/24-2/26)
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    spring_partial = partial["bars"][0]
    assert spring_partial["expected_trading_days"] == 4
    assert spring_partial["bar_count"] == 3
    assert spring_partial["coverage"] == "partial"


def test_week_and_month_rollup_across_year_boundary_and_full_month() -> None:
    # 跨年交易周 2026-12-28(一)..2027-01-03(日): 12/28-12/31 四个交易日, 1/1 休市。
    week_bars = [
        _bar(date(2026, 12, 28), 20.0, 20.5, 19.5, 20.2),
        _bar(date(2026, 12, 29), 20.2, 20.8, 20.0, 20.6),
        _bar(date(2026, 12, 30), 20.6, 21.0, 20.4, 20.9),
        _bar(date(2026, 12, 31), 20.9, 21.4, 20.7, 21.2),
    ]
    week_result = rollup.rollup_daily_bars(
        week_bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2027, 1, 4),
        now=_at(date(2027, 1, 4), 10, 0),
    )
    week_bucket = week_result["bars"][0]
    assert week_bucket["first_bar_time"] == "2026-12-28T15:00:00+08:00"
    assert week_bucket["last_bar_time"] == "2026-12-31T15:00:00+08:00"
    assert week_bucket["expected_trading_days"] == 4
    assert week_bucket["bar_count"] == 4
    assert week_bucket["coverage"] == "full"
    assert week_bucket["last_trading_day"] == "2026-12-31"
    assert week_bucket["is_closed"] is True

    # 跨年自然月: 2026-12 与 2027-01 严格分桶, 高价不跨月泄漏。
    month_bars = [
        _bar(date(2026, 12, 30), 10.0, 999.0, 9.8, 10.2, volume=100.0, amount=1000.0),
        _bar(date(2026, 12, 31), 10.2, 10.6, 10.0, 10.5, volume=200.0, amount=2000.0),
        _bar(date(2027, 1, 4), 30.0, 31.0, 29.0, 30.5, volume=300.0, amount=3000.0),
        _bar(date(2027, 1, 5), 30.5, 32.0, 30.0, 31.5, volume=400.0, amount=4000.0),
    ]
    month_result = rollup.rollup_daily_bars(
        month_bars,
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=date(2027, 1, 31),
        now=_at(date(2027, 2, 1), 10, 0),
        # 全市场已同步到 1 月最后交易日: 1 月仅部分 bar 是该股停牌/缺失而非数据未入库。
        data_synced_as_of=date(2027, 1, 29),
    )
    assert month_result["period"] == "month"
    dec_bucket, jan_bucket = month_result["bars"]
    assert dec_bucket["first_bar_time"] == "2026-12-30T15:00:00+08:00"
    assert dec_bucket["last_bar_time"] == "2026-12-31T15:00:00+08:00"
    assert dec_bucket["open"] == pytest.approx(10.0)
    assert dec_bucket["high"] == pytest.approx(999.0)
    assert dec_bucket["low"] == pytest.approx(9.8)
    assert dec_bucket["close"] == pytest.approx(10.5)
    assert dec_bucket["volume"] == pytest.approx(300.0)
    assert dec_bucket["amount"] == pytest.approx(3000.0)
    assert dec_bucket["bar_count"] == 2
    assert dec_bucket["coverage"] == "partial"
    assert dec_bucket["expected_trading_days"] == len(
        _trading_days(date(2026, 12, 1), date(2026, 12, 31))
    )
    assert dec_bucket["last_trading_day"] == "2026-12-31"
    assert dec_bucket["is_closed"] is True

    assert jan_bucket["first_bar_time"] == "2027-01-04T15:00:00+08:00"
    assert jan_bucket["last_bar_time"] == "2027-01-05T15:00:00+08:00"
    assert jan_bucket["open"] == pytest.approx(30.0)
    assert jan_bucket["high"] == pytest.approx(32.0)  # 12 月 999 绝不泄漏进 1 月
    assert jan_bucket["low"] == pytest.approx(29.0)
    assert jan_bucket["close"] == pytest.approx(31.5)
    assert jan_bucket["volume"] == pytest.approx(700.0)
    assert jan_bucket["amount"] == pytest.approx(7000.0)
    assert jan_bucket["coverage"] == "partial"
    assert jan_bucket["expected_trading_days"] == len(
        _trading_days(date(2027, 1, 1), date(2027, 1, 31))
    )
    assert jan_bucket["last_trading_day"] == "2027-01-29"

    # 完整自然月: 2026-04 每个交易日一根 bar → coverage=full。
    april_days = _trading_days(date(2026, 4, 1), date(2026, 4, 30))
    april_bars = [
        _bar(day, 10.0 + index, 10.5 + index, 9.5 + index, 10.2 + index)
        for index, day in enumerate(april_days)
    ]
    april_result = rollup.rollup_daily_bars(
        april_bars,
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=date(2026, 5, 6),
        now=_at(date(2026, 5, 6), 10, 0),
    )
    april_bucket = april_result["bars"][0]
    assert april_bucket["bar_count"] == len(april_days)
    assert april_bucket["expected_trading_days"] == len(april_days)
    assert april_bucket["coverage"] == "full"
    assert april_bucket["is_closed"] is True
    assert april_bucket["open"] == pytest.approx(10.0)
    assert april_bucket["close"] == pytest.approx(10.2 + len(april_days) - 1)
    assert april_bucket["last_trading_day"] == april_days[-1].isoformat()


def test_full_halted_bucket_skipped_and_partial_halt_coverage() -> None:
    # 2026-01-05..09 完整交易周 (5 天) → 正常出桶。
    full_week = [
        _bar(date(2026, 1, 5) + timedelta(days=offset), 10.0 + offset, 10.5 + offset, 9.5 + offset, 10.2 + offset)
        for offset in range(5)
    ]
    # 2026-01-12..16 整周停牌: 只有停牌行 (零价/零量额) → 整桶跳过, 不造零柱。
    halted_week = [
        _bar(
            date(2026, 1, 12) + timedelta(days=offset),
            0.0,
            0.0,
            0.0,
            0.0,
            volume=0.0,
            amount=0.0,
        )
        for offset in range(5)
    ]
    # 2026-01-19..23 部分停牌: 3 根有效 + 1 根停牌行 + 1 天缺失。
    partial_week = [
        _bar(date(2026, 1, 19), 12.0, 12.5, 11.5, 12.2, volume=10.0, amount=100.0),
        _bar(date(2026, 1, 20), 12.2, 12.9, 12.0, 12.6, volume=20.0, amount=200.0),
        _bar(date(2026, 1, 21), 12.6, 13.0, 12.4, 12.8, volume=30.0, amount=300.0),
        _bar(
            date(2026, 1, 22),
            0.0,
            0.0,
            0.0,
            12.8,
            volume=0.0,
            amount=0.0,
        ),
    ]
    bars = full_week + halted_week + partial_week
    as_of = date(2026, 1, 26)
    result = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
        # 全市场已同步到 1/23 收盘: 1/19..21 的 3 根 bar 属该股部分停牌/缺失。
        data_synced_as_of=date(2026, 1, 23),
    )
    buckets = result["bars"]
    assert [bucket["first_bar_time"][:10] for bucket in buckets] == [
        "2026-01-05",
        "2026-01-19",
    ]
    assert all(bucket["open"] > 0 and bucket["close"] > 0 for bucket in buckets)
    assert all(bucket["bar_count"] > 0 for bucket in buckets)

    partial_bucket = buckets[1]
    assert partial_bucket["bar_count"] == 3  # 停牌行不计入有效交易日
    assert partial_bucket["expected_trading_days"] == 5
    assert partial_bucket["coverage"] == "partial"
    assert partial_bucket["open"] == pytest.approx(12.0)
    assert partial_bucket["high"] == pytest.approx(13.0)
    assert partial_bucket["low"] == pytest.approx(11.5)
    assert partial_bucket["close"] == pytest.approx(12.8)
    assert partial_bucket["volume"] == pytest.approx(60.0)  # 停牌 0 量不混入
    assert partial_bucket["amount"] == pytest.approx(600.0)
    assert partial_bucket["last_bar_time"] == "2026-01-21T15:00:00+08:00"
    assert partial_bucket["invalid_bar_count"] == 0  # 停牌行不计 invalid, 与坏行区分
    assert partial_bucket["is_closed"] is True


def test_provisional_last_bucket_is_closed_false_and_exclude_provisional() -> None:
    bars = [
        _bar(date(2026, 9, 28), 10.0, 10.5, 9.5, 10.2),
        _bar(date(2026, 9, 29), 10.2, 10.8, 10.0, 10.6),
        _bar(date(2026, 9, 30), 10.6, 11.0, 10.4, 10.9),
    ]
    # 9/30 是国庆周最后交易日; 14:59:59 尚未收盘 → 末桶临时。
    before_close = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2026, 9, 30),
        now=_at(date(2026, 9, 30), 14, 59, 59),
    )
    bucket = before_close["bars"][0]
    assert bucket["is_closed"] is False
    assert type(bucket["is_closed"]) is bool
    assert before_close["has_provisional_bar"] is True
    assert before_close["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    # 15:00:00 收盘后 → 已收盘最终桶。
    after_close = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2026, 9, 30),
        now=_at(date(2026, 9, 30), 15, 0, 0),
    )
    assert after_close["bars"][0]["is_closed"] is True
    assert after_close["has_provisional_bar"] is False
    assert after_close["provisional_notice"] is None

    # as_of 早于周期最后交易日 (9/30) → 末桶强制 is_closed=False。
    mid_week = rollup.rollup_daily_bars(
        bars[:2],
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2026, 9, 29),
        now=_at(date(2026, 9, 29), 10, 0),
    )
    mid_bucket = mid_week["bars"][0]
    assert mid_bucket["is_closed"] is False
    assert mid_bucket["last_trading_day"] == "2026-09-30"
    assert mid_bucket["coverage"] == "partial"
    assert mid_week["has_provisional_bar"] is True
    assert mid_week["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    # exclude_provisional=True → 剔除临时桶并明确记录剔除数量。
    excluded = rollup.rollup_daily_bars(
        bars[:2],
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2026, 9, 29),
        now=_at(date(2026, 9, 29), 10, 0),
        exclude_provisional=True,
    )
    assert excluded["bars"] == []
    assert excluded["excluded_provisional_bars"] == 1
    assert excluded["has_provisional_bar"] is False
    assert excluded["provisional_notice"] is None

    # 前一根已收盘桶保留 + 末根临时桶在 exclude 时被剔除。
    two_weeks = [
        _bar(date(2026, 9, 21), 9.0, 9.5, 8.5, 9.2),
        _bar(date(2026, 9, 22), 9.2, 9.6, 9.0, 9.4),
        *bars[:2],
    ]
    result_excluded = rollup.rollup_daily_bars(
        two_weeks,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=date(2026, 9, 29),
        now=_at(date(2026, 9, 29), 10, 0),
        exclude_provisional=True,
        # 前一周 (最后交易日 9/25) 全市场已同步, 其 2 根 bar 属该股部分缺失。
        data_synced_as_of=date(2026, 9, 25),
    )
    assert len(result_excluded["bars"]) == 1
    assert result_excluded["bars"][0]["is_closed"] is True
    assert result_excluded["bars"][0]["first_bar_time"].startswith("2026-09-21")
    assert result_excluded["excluded_provisional_bars"] == 1
    assert result_excluded["has_provisional_bar"] is False


def test_as_of_filters_before_grouping_and_ohlcv_week_and_month() -> None:
    # 完整一周 2026-03-02..06; 周四/周五放极端高价与天量, 之后一周也有数据。
    week_bars = [
        _bar(date(2026, 3, 2), 10.0, 10.4, 9.8, 10.2, volume=100.0, amount=1000.0),
        _bar(date(2026, 3, 3), 10.2, 10.6, 10.0, 10.5, volume=200.0, amount=2000.0),
        _bar(date(2026, 3, 4), 10.5, 10.9, 10.3, 10.7, volume=300.0, amount=3000.0),
        _bar(date(2026, 3, 5), 10.7, 999.0, 10.6, 888.0, volume=99999.0, amount=999999.0),
        _bar(date(2026, 3, 6), 888.0, 1000.0, 10.5, 990.0, volume=88888.0, amount=888888.0),
        _bar(date(2026, 3, 9), 990.0, 1010.0, 980.0, 1000.0, volume=77777.0, amount=777777.0),
    ]
    as_of = date(2026, 3, 4)
    future_rows = [row for row in week_bars if row["trade_date"] > as_of]
    assert future_rows
    result_full = rollup.rollup_daily_bars(
        week_bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 16, 0),
    )
    result_prefiltered = rollup.rollup_daily_bars(
        [row for row in week_bars if row["trade_date"] <= as_of],
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 16, 0),
    )
    # 完整 dict 相等: as_of 过滤发生在哈希/分组/OHLCV 之前, 未来行零影响。
    assert result_full == result_prefiltered

    assert len(result_full["bars"]) == 1
    bucket = result_full["bars"][0]
    assert bucket["open"] == pytest.approx(10.0)
    assert bucket["high"] == pytest.approx(10.9)  # 未来 999/1000 绝不带入
    assert bucket["low"] == pytest.approx(9.8)
    assert bucket["close"] == pytest.approx(10.7)
    assert bucket["volume"] == pytest.approx(600.0)
    assert bucket["amount"] == pytest.approx(6000.0)
    assert bucket["bar_count"] == 3
    assert bucket["first_bar_time"] == "2026-03-02T15:00:00+08:00"
    assert bucket["last_bar_time"] == "2026-03-04T15:00:00+08:00"
    assert bucket["expected_trading_days"] == 5
    assert bucket["coverage"] == "partial"
    assert bucket["is_closed"] is False
    assert result_full["has_provisional_bar"] is True

    # 月中截点: 2026-03 月内 3/20 极端值绝不可进入 3/10 截点的月桶。
    march_days = _trading_days(date(2026, 3, 1), date(2026, 3, 31))
    march_bars = []
    for day in march_days:
        if day == date(2026, 3, 20):
            march_bars.append(
                _bar(day, 50.0, 999.0, 1.0, 900.0, volume=99999.0, amount=999999.0)
            )
        else:
            march_bars.append(_bar(day, 20.0, 21.0, 19.0, 20.5, volume=10.0, amount=100.0))
    month_as_of = date(2026, 3, 10)
    month_full = rollup.rollup_daily_bars(
        march_bars,
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=month_as_of,
        now=_at(month_as_of, 16, 0),
    )
    month_prefiltered = rollup.rollup_daily_bars(
        [row for row in march_bars if row["trade_date"] <= month_as_of],
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=month_as_of,
        now=_at(month_as_of, 16, 0),
    )
    assert month_full == month_prefiltered
    assert len(month_full["bars"]) == 1
    month_bucket = month_full["bars"][0]
    expected_days_to_cutoff = len(
        [day for day in march_days if day <= month_as_of]
    )
    assert month_bucket["bar_count"] == expected_days_to_cutoff
    assert month_bucket["close"] == pytest.approx(20.5)
    assert month_bucket["high"] == pytest.approx(21.0)
    assert month_bucket["low"] == pytest.approx(19.0)
    assert month_bucket["volume"] == pytest.approx(10.0 * expected_days_to_cutoff)
    assert month_bucket["amount"] == pytest.approx(100.0 * expected_days_to_cutoff)
    assert month_bucket["last_bar_time"][:10] <= month_as_of.isoformat()
    assert month_bucket["coverage"] == "partial"
    assert month_bucket["expected_trading_days"] == len(march_days)
    assert month_bucket["is_closed"] is False
    assert month_full["has_provisional_bar"] is True


def test_calendar_out_of_coverage_fail_closed_unknown_never_full() -> None:
    # 2027-12-31 所在交易周跨入 2028-01-02 (周日, 离线日历窗外) → 整个周期
    # 无法按离线日历核验 → coverage=unknown / expected=None; 但 is_closed 与
    # coverage 解耦: 自然周期结束日 2028-01-02 早于 as_of/now → 历史已收盘桶。
    week_bars = [
        _bar(date(2027, 12, 27), 10.0, 10.5, 9.5, 10.2),
        _bar(date(2027, 12, 28), 10.2, 10.6, 10.0, 10.4),
        _bar(date(2027, 12, 29), 10.4, 10.8, 10.2, 10.6),
        _bar(date(2027, 12, 30), 10.6, 11.0, 10.4, 10.8),
        _bar(date(2027, 12, 31), 10.8, 11.2, 10.6, 11.0),
    ]
    as_of = date(2028, 1, 5)
    week_result = rollup.rollup_daily_bars(
        week_bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    bucket = week_result["bars"][0]
    assert bucket["coverage"] == "unknown"
    assert bucket["expected_trading_days"] is None
    assert bucket["last_trading_day"] is None
    assert bucket["is_closed"] is True
    assert week_result["has_provisional_bar"] is False
    assert week_result["provisional_notice"] is None

    # 2028-01 自然月完全在离线日历窗外: coverage=unknown; 月末工作日 1/31 已早于
    # 当前北京日期 (now=2028-02-01) 且无同步日信息 → 历史已完成周期已收盘。
    month_result = rollup.rollup_daily_bars(
        [_bar(date(2028, 1, 4), 10.0, 10.5, 9.5, 10.2)],
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=date(2028, 1, 31),
        now=_at(date(2028, 2, 1), 10, 0),
    )
    month_bucket = month_result["bars"][0]
    assert month_bucket["coverage"] == "unknown"
    assert month_bucket["expected_trading_days"] is None
    assert month_bucket["is_closed"] is True
    assert month_result["has_provisional_bar"] is False
    assert month_result["provisional_notice"] is None

    # 窗外当天刚过 15:00 且未同步当日收盘/末根 bar 未到 1/31 → 仍为临时桶。
    month_same_day = rollup.rollup_daily_bars(
        [_bar(date(2028, 1, 4), 10.0, 10.5, 9.5, 10.2)],
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=date(2028, 1, 31),
        now=_at(date(2028, 1, 31), 15, 1, 0),
    )
    assert month_same_day["bars"][0]["coverage"] == "unknown"
    assert month_same_day["bars"][0]["is_closed"] is False
    assert month_same_day["has_provisional_bar"] is True
    assert month_same_day["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    # as_of 越过自然月末后 → 窗外历史月桶同样 is_closed=True (coverage 仍 unknown)。
    month_closed_result = rollup.rollup_daily_bars(
        [_bar(date(2028, 1, 4), 10.0, 10.5, 9.5, 10.2)],
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=date(2028, 2, 1),
        now=_at(date(2028, 2, 1), 10, 0),
    )
    month_closed = month_closed_result["bars"][0]
    assert month_closed["coverage"] == "unknown"
    assert month_closed["is_closed"] is True
    assert month_closed_result["has_provisional_bar"] is False


def test_adjustment_none_vs_forward_rollup_exact_math_and_hash_stable() -> None:
    # 两日复权因子不同 (真实前复权逐日因子随除权事件变化), raw 与 forward 逐行精确对应。
    factor_day1 = 2.0
    factor_day2 = 1.5
    rows = [
        _raw_bar(date(2026, 3, 2), 4.0, 5.0, 3.0, 4.5, factor_day1, volume=100.0, amount=1000.0),
        _raw_bar(date(2026, 3, 3), 4.8, 5.5, 4.5, 5.0, factor_day2, volume=200.0, amount=2000.0),
    ]
    as_of = date(2026, 3, 9)
    forward = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    none = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="none",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    assert forward["adjustment"] == "forward"
    assert none["adjustment"] == "none"
    assert forward["source_snapshot_hash"] == none["source_snapshot_hash"]

    f_bucket = forward["bars"][0]
    n_bucket = none["bars"][0]
    assert n_bucket["open"] == pytest.approx(4.0)
    assert n_bucket["high"] == pytest.approx(5.5)
    assert n_bucket["low"] == pytest.approx(3.0)
    assert n_bucket["close"] == pytest.approx(5.0)
    assert f_bucket["open"] == pytest.approx(4.0 * factor_day1)
    assert f_bucket["high"] == pytest.approx(max(5.0 * factor_day1, 5.5 * factor_day2))
    assert f_bucket["low"] == pytest.approx(min(3.0 * factor_day1, 4.5 * factor_day2))
    assert f_bucket["close"] == pytest.approx(5.0 * factor_day2)
    assert f_bucket["volume"] == pytest.approx(n_bucket["volume"])
    assert f_bucket["amount"] == pytest.approx(n_bucket["amount"])
    assert f_bucket["bar_count"] == n_bucket["bar_count"] == 2
    _assert_strict_json(forward)
    _assert_strict_json(none)


def test_adjustment_and_period_validation_service_level() -> None:
    rows = [_bar(date(2026, 3, 2), 10.0, 10.5, 9.5, 10.2)]
    for bad in ("raw", "qfq", "hfq", "Forward", "", "forward "):
        with pytest.raises(rollup.KlineRollupError):
            rollup.rollup_daily_bars(
                rows,
                symbol=SYMBOL,
                period="week",
                adjustment=bad,
                as_of=date(2026, 3, 9),
                now=_at(date(2026, 3, 9), 10, 0),
            )
    with pytest.raises(rollup.KlineRollupError):
        rollup.rollup_daily_bars(
            rows,
            symbol=SYMBOL,
            period="day",
            adjustment="forward",
            as_of=date(2026, 3, 9),
            now=_at(date(2026, 3, 9), 10, 0),
        )
    with pytest.raises(ValueError):
        rollup.validate_adjustment("raw")
    with pytest.raises(ValueError):
        rollup.validate_period("quarter")


def test_missing_amount_and_nonfinite_guards_no_silent_zero() -> None:
    rows = [
        # 2026-01-05..07: 中段 amount 缺失 → 整桶 amount=None (绝不按 0 或部分求和)。
        _bar(date(2026, 1, 5), 10.0, 10.5, 9.5, 10.2, volume=10.0, amount=100.0),
        _bar(date(2026, 1, 6), 10.2, 10.6, 10.0, 10.4, volume=20.0, amount=None),
        _bar(date(2026, 1, 7), 10.4, 10.8, 10.2, 10.6, volume=30.0, amount=300.0),
        # 2026-01-12..15: NaN / Inf 与无效 OHLC 护栏。
        _bar(date(2026, 1, 12), 11.0, 11.5, 10.5, 11.2, volume=10.0, amount=float("nan")),
        _bar(date(2026, 1, 13), 11.2, 11.6, 11.0, 11.4, volume=float("inf"), amount=200.0),
        _bar(date(2026, 1, 14), 11.4, 11.8, 11.2, 11.6, volume=30.0, amount=float("inf")),
        _bar(date(2026, 1, 15), float("nan"), 11.0, 10.0, 10.5, volume=40.0, amount=400.0),
    ]
    as_of = date(2026, 1, 19)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    _assert_strict_json(result)
    _assert_all_finite(result)

    first_bucket, second_bucket = result["bars"]
    assert first_bucket["first_bar_time"].startswith("2026-01-05")
    assert first_bucket["amount"] is None
    assert first_bucket["amount_complete"] is False
    assert first_bucket["amount_missing_bars"] == 1
    assert first_bucket["volume"] == pytest.approx(60.0)
    assert first_bucket["volume_complete"] is True
    assert first_bucket["volume_missing_bars"] == 0
    assert first_bucket["bar_count"] == 3
    assert first_bucket["open"] == pytest.approx(10.0)
    assert first_bucket["close"] == pytest.approx(10.6)
    assert first_bucket["invalid_bar_count"] == 0

    assert second_bucket["first_bar_time"].startswith("2026-01-12")
    # 4 行输入中 1/15 OHLC=NaN 被剔除为无效交易日线 → 3 根有效。
    assert second_bucket["bar_count"] == 3
    assert second_bucket["invalid_bar_count"] == 1
    assert result["dropped_invalid_rows"] == 1
    assert result["data_synced_as_of"] is None
    assert second_bucket["amount"] is None
    assert second_bucket["amount_complete"] is False
    # 3 根有效 bar 中 1/12 amount=NaN、1/14 amount=Inf 视为缺失 (1/13 有效 200.0)
    assert second_bucket["amount_missing_bars"] == 2
    assert second_bucket["volume"] is None  # Inf 不得静默当 0/有限值
    assert second_bucket["volume_complete"] is False
    assert second_bucket["volume_missing_bars"] == 1
    assert second_bucket["open"] == pytest.approx(11.0)
    assert second_bucket["close"] == pytest.approx(11.6)
    assert second_bucket["coverage"] == "partial"

    # 缺失 amount 的周桶在 JSON 中必须为 null, 绝不是 0。
    payload = json.loads(json.dumps(result, ensure_ascii=False, allow_nan=False))
    assert payload["bars"][0]["amount"] is None


def test_source_snapshot_hash_deterministic_recompute_and_allow_nan_false() -> None:
    rows = [
        _bar(date(2026, 3, 2), 10.0, 10.5, 9.5, 10.2, volume=100.0, amount=1000.0),
        _bar(
            date(2026, 3, 3),
            10.2,
            10.6,
            10.0,
            10.5,
            volume=200.0,
            amount=float("nan"),
        ),
        _bar(date(2026, 3, 9), 99.0, 99.0, 99.0, 99.0),  # as_of 之后: 不参与哈希
    ]
    as_of = date(2026, 3, 4)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
    )
    digest = result["source_snapshot_hash"]
    assert len(digest) == 64
    assert digest == digest.lower()
    int(digest, 16)

    # 1) 公开复算函数一致。
    assert digest == rollup.compute_source_snapshot_hash(rows, as_of=as_of)

    # 2) 行序无关 + 额外无关列无关。
    shuffled = [rows[1], rows[0], rows[2]]
    extra_col_rows = [
        {**rows[0], "ma5": 123.456},
        {**rows[1], "rsi_14": 66.0},
        rows[2],
    ]
    assert rollup.compute_source_snapshot_hash(shuffled, as_of=as_of) == digest
    assert rollup.compute_source_snapshot_hash(extra_col_rows, as_of=as_of) == digest

    # 3) 任一源数据变化 (哪怕未来行之外的一天) → 哈希变化。
    changed = [
        rows[0],
        {**rows[1], "amount": 3000.0},
        rows[2],
    ]
    assert rollup.compute_source_snapshot_hash(changed, as_of=as_of) != digest

    # 4) 独立按公开规范手工复算 (固定字段 + sort_keys + allow_nan=False)。
    expected_payload = {
        "schema": "kline_rollup_source_v1",
        "bars": [
            {
                "trade_date": "2026-03-02",
                "open": 10.0,
                "high": 10.5,
                "low": 9.5,
                "close": 10.2,
                "volume": 100.0,
                "amount": 1000.0,
                "raw_open": None,
                "raw_high": None,
                "raw_low": None,
                "raw_close": None,
            },
            {
                "trade_date": "2026-03-03",
                "open": 10.2,
                "high": 10.6,
                "low": 10.0,
                "close": 10.5,
                "volume": 200.0,
                "amount": None,
                "raw_open": None,
                "raw_high": None,
                "raw_low": None,
                "raw_close": None,
            },
        ],
    }
    expected = hashlib.sha256(
        json.dumps(
            expected_payload,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    ).hexdigest()
    assert digest == expected


def test_rollup_helper_raw_ohlc_projection_and_math() -> None:
    row = {
        "open": 9.6,
        "high": 11.0,
        "low": 9.0,
        "close": 10.0,
        "raw_close": 5.0,
        "raw_high": 5.5,
        "raw_low": 4.5,
    }
    raws = rollup.raw_ohlc_from_row(row)
    assert raws["raw_open"] == pytest.approx(4.8)
    assert raws["raw_high"] == pytest.approx(5.5)
    assert raws["raw_low"] == pytest.approx(4.5)
    assert raws["raw_close"] == pytest.approx(5.0)

    forward = rollup.project_row_adjustment(row, "forward")
    assert forward["open"] == pytest.approx(9.6)
    assert forward["raw_open"] == pytest.approx(4.8)
    none = rollup.project_row_adjustment(row, "none")
    assert none["open"] == pytest.approx(4.8)
    assert none["close"] == pytest.approx(5.0)
    assert none["raw_close"] == pytest.approx(5.0)

    # 未携带 raw_close 字段 → 未复权不变量 raw == adjusted。
    plain = rollup.project_row_adjustment(
        {"open": 10.0, "high": 11.0, "low": 9.0, "close": 10.5}, "none"
    )
    assert plain["open"] == pytest.approx(10.0)
    assert plain["raw_close"] == pytest.approx(10.5)

    # 显式 NaN raw_close → 无伪造, raw_close=None 且无法反推的 raw_open=None。
    nan_row = {"open": 9.6, "high": 11.0, "low": 9.0, "close": 10.0, "raw_close": float("nan")}
    nan_raws = rollup.raw_ohlc_from_row(nan_row)
    assert nan_raws["raw_close"] is None
    assert nan_raws["raw_open"] is None
    assert nan_raws["raw_high"] is None
    assert nan_raws["raw_low"] is None

    with pytest.raises(rollup.KlineRollupError):
        rollup.project_row_adjustment(row, "raw")


# ──────────────────────────────────────────────────────────────────────
# 端点测试: 只读 + 断网 + 参数校验 + 严格 JSON
# ──────────────────────────────────────────────────────────────────────


class _RollupRepo:
    """只读 fake repo: 只实现读日线/资产类型/最新同步日, 其它访问一律报错。"""

    def __init__(
        self,
        rows: list[dict],
        asset_type: str = "stock",
        *,
        synced_as_of: date | None = date(2026, 12, 31),
    ) -> None:
        self.frame = pl.DataFrame(rows) if rows else pl.DataFrame()
        self.asset_type = asset_type
        self.synced_as_of = synced_as_of
        self.calls: list[dict] = []
        self.sync_calls: list[tuple[str, tuple]] = []

    def resolve_asset_type(self, symbol: str) -> str:
        return self.asset_type

    def latest_enriched_date(self, asset_type: str = "stock"):
        self.sync_calls.append(("latest_enriched_date", (asset_type,)))
        return self.synced_as_of

    def get_daily_asset(self, asset_type, symbol, start, end, columns=None):
        self.calls.append(
            {
                "asset_type": asset_type,
                "symbol": symbol,
                "start": start,
                "end": end,
                "columns": list(columns) if columns else None,
            }
        )
        if self.frame.is_empty():
            return pl.DataFrame()
        df = self.frame
        if "date" in df.columns:
            df = df.filter((pl.col("date") >= start) & (pl.col("date") <= end))
        if columns:
            existing = [column for column in columns if column in df.columns]
            df = df.select(existing)
        return df

    def __getattr__(self, name: str):
        raise AssertionError(f"只读端点不得访问 repo.{name}")


def _endpoint_client(repo: _RollupRepo) -> TestClient:
    app = FastAPI()
    app.include_router(kline_api.router)
    app.state.repo = repo
    return TestClient(app)


def _repo_rows() -> list[dict]:
    return [
        {
            "symbol": SYMBOL,
            "date": date(2026, 3, 2),
            "open": 10.0,
            "high": 10.5,
            "low": 9.5,
            "close": 10.2,
            "volume": 100.0,
            "amount": 1000.0,
            "raw_close": 10.2,
            "raw_high": 10.5,
            "raw_low": 9.5,
        },
        {
            "symbol": SYMBOL,
            "date": date(2026, 3, 3),
            "open": 10.2,
            "high": 10.8,
            "low": 10.0,
            "close": 10.6,
            "volume": 200.0,
            "amount": 2000.0,
            "raw_close": 10.6,
            "raw_high": 10.8,
            "raw_low": 10.0,
        },
    ]


def test_rollup_endpoint_contract_readonly_and_offline(monkeypatch) -> None:
    as_of = date(2026, 3, 9)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 10, 0))

    def _no_network(*args, **kwargs):
        raise AssertionError("只读 rollup 端点不得触网")

    monkeypatch.setattr(socket, "create_connection", _no_network)
    monkeypatch.setattr(kline_api.kline_sync, "sync_daily_batch", _no_network)
    monkeypatch.setattr(kline_api.kline_sync, "fetch_adj_factor_single", _no_network)

    repo = _RollupRepo(_repo_rows())
    client = _endpoint_client(repo)

    response = client.get(
        f"/api/kline/{SYMBOL}/rollup",
        params={"period": "week", "adjustment": "forward", "as_of": as_of.isoformat()},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["symbol"] == SYMBOL
    assert body["period"] == "week"
    assert body["adjustment"] == "forward"
    assert body["timezone"] == "Asia/Shanghai"
    assert body["as_of"] == "2026-03-09"
    assert body["has_provisional_bar"] is False
    assert body["provisional_notice"] is None
    assert body["data_synced_as_of"] == "2026-12-31"
    assert body["dropped_invalid_rows"] == 0
    assert len(body["bars"]) == 1
    bucket = body["bars"][0]
    assert bucket["open"] == pytest.approx(10.0)
    assert bucket["high"] == pytest.approx(10.8)
    assert bucket["low"] == pytest.approx(9.5)
    assert bucket["close"] == pytest.approx(10.6)
    assert bucket["volume"] == pytest.approx(300.0)
    assert bucket["amount"] == pytest.approx(3000.0)
    assert bucket["bar_count"] == 2
    assert bucket["is_closed"] is True
    assert bucket["invalid_bar_count"] == 0
    assert bucket["coverage"] == "partial"  # 该周应有 5 天, 仅 2 根有效
    assert bucket["expected_trading_days"] == 5
    _assert_strict_json(body)

    # 只读: 只调用一次 get_daily_asset 与一次 latest_enriched_date, window end 严格为 as_of。
    assert len(repo.calls) == 1
    assert repo.sync_calls == [("latest_enriched_date", ("stock",))]
    call = repo.calls[0]
    assert call["asset_type"] == "stock"
    assert call["symbol"] == SYMBOL
    assert call["end"] == as_of
    assert call["start"] <= date(2000, 1, 1)
    assert "raw_close" in call["columns"]
    assert "raw_high" in call["columns"]
    assert "raw_low" in call["columns"]

    # 只读端点不接受写方法。
    assert client.post(f"/api/kline/{SYMBOL}/rollup").status_code == 405
    assert client.put(f"/api/kline/{SYMBOL}/rollup").status_code == 405

    # 0 个数据时也返回完整元数据与空桶 (不编造)。
    empty_repo = _RollupRepo([])
    empty_client = _endpoint_client(empty_repo)
    empty_resp = empty_client.get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    )
    assert empty_resp.status_code == 200
    empty_body = empty_resp.json()
    assert empty_body["bars"] == []
    assert empty_body["has_provisional_bar"] is False
    assert len(empty_body["source_snapshot_hash"]) == 64


def test_rollup_endpoint_defaults_are_week_forward_and_beijing_today(monkeypatch) -> None:
    as_of = date(2026, 3, 9)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 10, 0))
    client = _endpoint_client(_RollupRepo(_repo_rows()))

    response = client.get(f"/api/kline/{SYMBOL}/rollup")
    assert response.status_code == 200
    body = response.json()
    assert body["period"] == "week"
    assert body["adjustment"] == "forward"
    assert body["as_of"] == as_of.isoformat()
    assert body["timezone"] == "Asia/Shanghai"


def test_rollup_endpoint_provisional_notice_and_exclude_provisional(monkeypatch) -> None:
    rows = [
        {
            "symbol": SYMBOL,
            "date": date(2026, 9, 28),
            "open": 10.0,
            "high": 10.5,
            "low": 9.5,
            "close": 10.2,
            "volume": 100.0,
            "amount": 1000.0,
            "raw_close": 10.2,
            "raw_high": 10.5,
            "raw_low": 9.5,
        },
        {
            "symbol": SYMBOL,
            "date": date(2026, 9, 29),
            "open": 10.2,
            "high": 10.8,
            "low": 10.0,
            "close": 10.6,
            "volume": 200.0,
            "amount": 2000.0,
            "raw_close": 10.6,
            "raw_high": 10.8,
            "raw_low": 10.0,
        },
    ]
    as_of = date(2026, 9, 29)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 10, 0))
    client = _endpoint_client(_RollupRepo(rows))

    body = client.get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    assert body["has_provisional_bar"] is True
    assert body["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL
    assert body["bars"][0]["is_closed"] is False
    assert body["bars"][0]["coverage"] == "partial"

    excluded_body = client.get(
        f"/api/kline/{SYMBOL}/rollup",
        params={"as_of": as_of.isoformat(), "exclude_provisional": "true"},
    ).json()
    assert excluded_body["bars"] == []
    assert excluded_body["excluded_provisional_bars"] == 1
    assert excluded_body["has_provisional_bar"] is False
    assert excluded_body["provisional_notice"] is None

    # 收盘后同一 as_of → 末桶已收盘最终桶。
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 15, 0))
    closed_body = client.get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    # 9/29 仍是国庆周 (最后交易日 9/30) 的周中 → as_of 早于 9/30, 仍为临时桶。
    assert closed_body["bars"][0]["is_closed"] is False
    assert closed_body["bars"][0]["last_trading_day"] == "2026-09-30"

    # as_of 到周期最后交易日 9/30 且已过 15:00 → 已收盘。
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(date(2026, 9, 30), 15, 0))
    final_rows = [
        *rows,
        {
            "symbol": SYMBOL,
            "date": date(2026, 9, 30),
            "open": 10.6,
            "high": 11.0,
            "low": 10.4,
            "close": 10.9,
            "volume": 300.0,
            "amount": 3000.0,
            "raw_close": 10.9,
            "raw_high": 11.0,
            "raw_low": 10.4,
        }
    ]
    final_client = _endpoint_client(_RollupRepo(final_rows))
    final_body = final_client.get(
        f"/api/kline/{SYMBOL}/rollup",
        params={"as_of": "2026-09-30", "adjustment": "none"},
    ).json()
    assert final_body["adjustment"] == "none"
    assert final_body["bars"][0]["is_closed"] is True
    assert final_body["has_provisional_bar"] is False
    assert final_body["provisional_notice"] is None


@pytest.mark.parametrize(
    ("params", "status"),
    [
        ({"adjustment": "raw"}, 422),
        ({"adjustment": "qfq"}, 422),
        ({"adjustment": "hfq"}, 422),
        ({"adjustment": "Forward"}, 422),
        ({"adjustment": ""}, 422),
        ({"adjustment": "none"}, 200),
        ({"adjustment": "forward"}, 200),
        ({"period": "day"}, 422),
        ({"period": "week"}, 200),
        ({"period": "month"}, 200),
        ({"as_of": "not-a-date"}, 422),
        ({"exclude_provisional": "maybe"}, 422),
    ],
)
def test_rollup_endpoint_validation_and_enums(monkeypatch, params, status) -> None:
    as_of = date(2026, 3, 9)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 10, 0))
    client = _endpoint_client(_RollupRepo(_repo_rows()))
    query = {"as_of": as_of.isoformat(), **params}
    response = client.get(f"/api/kline/{SYMBOL}/rollup", params=query)
    assert response.status_code == status, (params, response.text)
    if status == 200:
        assert response.json()["timezone"] == "Asia/Shanghai"


def test_rollup_endpoint_index_uses_no_raw_columns_and_nan_safe(monkeypatch) -> None:
    as_of = date(2026, 3, 9)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 10, 0))
    index_rows = [
        {
            "symbol": "000001.SH",
            "date": date(2026, 3, 2),
            "open": 3000.0,
            "high": 3050.0,
            "low": 2980.0,
            "close": 3040.0,
            "volume": 1.0e8,
            "amount": float("nan"),
        }
    ]
    repo = _RollupRepo(index_rows, asset_type="index")
    client = _endpoint_client(repo)
    response = client.get(
        "/api/kline/000001.SH/rollup",
        params={"as_of": as_of.isoformat(), "adjustment": "none"},
    )
    assert response.status_code == 200
    assert "NaN" not in response.text
    assert "Infinity" not in response.text
    body = response.json()
    assert body["bars"][0]["open"] == pytest.approx(3000.0)
    assert body["bars"][0]["amount"] is None
    assert "raw_close" not in (repo.calls[0]["columns"] or [])
    _assert_strict_json(body)


# ──────────────────────────────────────────────────────────────────────
# R2 六项全量清零回归 (1 P1 + 1 P2 + 4 P3)
# ──────────────────────────────────────────────────────────────────────


def test_r2_p1_2025_historical_buckets_closed_with_calendar_unknown() -> None:
    """[P1-1] 离线日历窗外: coverage 保持 unknown, 但历史旧周期 is_closed 必须 True。"""
    june_week = [
        _bar(date(2025, 6, 2) + timedelta(days=offset), 10.0 + offset, 10.5 + offset, 9.5 + offset, 10.2 + offset)
        for offset in range(5)
    ]
    as_of = date(2026, 12, 31)
    now = _at(date(2027, 1, 1), 10, 0)

    week_result = rollup.rollup_daily_bars(
        june_week,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
    )
    week_bucket = week_result["bars"][0]
    assert week_bucket["first_bar_time"].startswith("2025-06-02")
    assert week_bucket["last_bar_time"].startswith("2025-06-06")
    assert week_bucket["coverage"] == "unknown"
    assert week_bucket["expected_trading_days"] is None
    assert week_bucket["last_trading_day"] is None
    assert week_bucket["is_closed"] is True  # 自然周期结束日 2025-06-08 已过
    assert week_result["has_provisional_bar"] is False
    assert week_result["provisional_notice"] is None
    week_excluded = rollup.rollup_daily_bars(
        june_week,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        exclude_provisional=True,
    )
    assert week_excluded["bars"] == week_result["bars"]
    assert week_excluded["excluded_provisional_bars"] == 0

    # 2025-06 历史自然月: 同样 coverage=unknown 且 is_closed=True。
    june_month_result = rollup.rollup_daily_bars(
        june_week,
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=as_of,
        now=now,
    )
    june_month = june_month_result["bars"][0]
    assert june_month["coverage"] == "unknown"
    assert june_month["expected_trading_days"] is None
    assert june_month["is_closed"] is True
    assert june_month_result["has_provisional_bar"] is False

    # 2025-12 历史月桶 (月份结束日 2025-12-31 早于 as_of=2026-12-31) → 已收盘。
    dec_result = rollup.rollup_daily_bars(
        [
            _bar(date(2025, 12, 1), 10.0, 10.5, 9.5, 10.2),
            _bar(date(2025, 12, 2), 10.2, 10.6, 10.0, 10.4),
        ],
        symbol=SYMBOL,
        period="month",
        adjustment="forward",
        as_of=as_of,
        now=now,
        exclude_provisional=True,
    )
    assert len(dec_result["bars"]) == 1
    dec_bucket = dec_result["bars"][0]
    assert dec_bucket["first_bar_time"].startswith("2025-12-01")
    assert dec_bucket["coverage"] == "unknown"
    assert dec_bucket["expected_trading_days"] is None
    assert dec_bucket["is_closed"] is True
    assert dec_result["has_provisional_bar"] is False
    assert dec_result["excluded_provisional_bars"] == 0


def test_r2_p1_cross_calendar_start_week_2025_12_29_to_2026_01_04() -> None:
    """[P1-1] 跨 2025-12-29..2026-01-04 日历起点周: 周五(2026-01-02)休市行剔除,
    自然周期结束日 2026-01-04 已过 → is_closed=True 且 coverage=unknown。"""
    rows = [
        _bar(date(2025, 12, 29), 10.0, 10.5, 9.5, 10.2),
        _bar(date(2025, 12, 30), 10.2, 10.6, 10.0, 10.4),
        _bar(date(2025, 12, 31), 10.4, 10.8, 10.2, 10.6),
        # 2026-01-01/02 官方休市 (窗内已知 False) → 即使有脏行也必须剔除。
        _bar(date(2026, 1, 1), 99.0, 99.0, 99.0, 99.0),
        _bar(date(2026, 1, 2), 88.0, 88.0, 88.0, 88.0),
    ]
    as_of = date(2026, 12, 31)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(date(2027, 1, 1), 10, 0),
    )
    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["first_bar_time"] == "2025-12-29T15:00:00+08:00"
    assert bucket["last_bar_time"] == "2025-12-31T15:00:00+08:00"
    assert bucket["bar_count"] == 3
    assert bucket["high"] == pytest.approx(10.8)  # 休市脏行 99/88 不得混入
    assert bucket["coverage"] == "unknown"
    assert bucket["expected_trading_days"] is None
    assert bucket["last_trading_day"] is None
    assert bucket["is_closed"] is True
    assert result["has_provisional_bar"] is False
    assert result["provisional_notice"] is None


def test_r2_p2_data_freshness_prevents_premature_closed() -> None:
    """[P2-1] 收盘后日线尚未入库: 缺周五 bar 且同步日未到 → 必须保持临时桶。"""
    rows = [
        _bar(date(2026, 12, 21), 10.0, 10.5, 9.5, 10.2, volume=10.0, amount=100.0),
        _bar(date(2026, 12, 22), 10.2, 10.6, 10.0, 10.4, volume=20.0, amount=200.0),
        _bar(date(2026, 12, 23), 10.4, 10.8, 10.2, 10.6, volume=30.0, amount=300.0),
        _bar(date(2026, 12, 24), 10.6, 11.0, 10.4, 10.8, volume=40.0, amount=400.0),
    ]
    as_of = date(2026, 12, 25)
    now = _at(date(2026, 12, 25), 15, 1, 0)

    stale_none = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=None,
    )
    stale_none_bucket = stale_none["bars"][0]
    assert stale_none_bucket["last_trading_day"] == "2026-12-25"
    assert stale_none_bucket["is_closed"] is False
    assert stale_none_bucket["coverage"] == "partial"
    assert stale_none_bucket["bar_count"] == 4
    assert stale_none_bucket["expected_trading_days"] == 5
    assert stale_none_bucket["invalid_bar_count"] == 0
    assert stale_none["data_synced_as_of"] is None
    assert stale_none["has_provisional_bar"] is True
    assert stale_none["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    stale_old = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=date(2026, 12, 24),
    )
    assert stale_old["bars"][0]["is_closed"] is False
    assert stale_old["has_provisional_bar"] is True
    assert stale_old["data_synced_as_of"] == "2026-12-24"

    # 全市场已同步到 12/25 收盘: 该股缺周五 bar 属停牌/缺失, 周期已收盘。
    synced_fresh = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=date(2026, 12, 25),
    )
    fresh_bucket = synced_fresh["bars"][0]
    assert fresh_bucket["is_closed"] is True
    assert fresh_bucket["coverage"] == "partial"
    assert fresh_bucket["bar_count"] == 4
    assert synced_fresh["data_synced_as_of"] == "2026-12-25"
    assert synced_fresh["has_provisional_bar"] is False
    assert synced_fresh["provisional_notice"] is None

    # 时间未过 15:00 收盘: 即便同步日已有 12/25 也必须是临时桶。
    before_close = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(date(2026, 12, 25), 14, 59, 59),
        data_synced_as_of=date(2026, 12, 25),
    )
    assert before_close["bars"][0]["is_closed"] is False
    assert before_close["has_provisional_bar"] is True

    # 补齐周五 12-25 bar: 本桶末根 bar >= last_trading_day → 无需同步日也可收盘。
    full_rows = [
        *rows,
        _bar(date(2026, 12, 25), 10.8, 11.2, 10.6, 11.0, volume=50.0, amount=500.0),
    ]
    complete = rollup.rollup_daily_bars(
        full_rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=None,
    )
    complete_bucket = complete["bars"][0]
    assert complete_bucket["bar_count"] == 5
    assert complete_bucket["coverage"] == "full"
    assert complete_bucket["is_closed"] is True
    assert complete["has_provisional_bar"] is False

    with pytest.raises(rollup.KlineRollupError):
        rollup.rollup_daily_bars(
            rows,
            symbol=SYMBOL,
            period="week",
            adjustment="forward",
            as_of=as_of,
            now=now,
            data_synced_as_of="2026-13-99",
        )


def test_r2_p3_ohlc_geometry_and_invalid_row_counts() -> None:
    """[P3-1][P3-2] 几何矛盾/NaN/Inf/<=0 坏行剔除并计数, 绝不混入桶 OHLC。"""
    rows = [
        _bar(date(2026, 5, 11), 10.0, 10.5, 9.5, 10.2, volume=10.0, amount=100.0),
        _bar(date(2026, 5, 12), 10.2, 10.6, 10.0, 10.4, volume=20.0, amount=200.0),
        _bar(date(2026, 5, 13), 10.4, 10.8, 10.2, 10.6, volume=30.0, amount=300.0),
        # high < low 几何矛盾
        _bar(date(2026, 5, 14), 10.0, 5.0, 20.0, 10.0),
        # <= 0 非法价
        _bar(date(2026, 5, 15), -1.0, 10.0, 9.0, 9.5),
        # 下一周: Inf / NaN / 0 均为坏行 → 整周无有效 bar, 不生成桶。
        _bar(date(2026, 5, 18), 10.0, float("inf"), 9.0, 10.0),
        _bar(date(2026, 5, 19), 10.0, 10.5, 9.5, float("nan")),
        _bar(date(2026, 5, 20), 0.0, 10.5, 9.5, 10.0),
    ]
    as_of = date(2026, 5, 25)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
        data_synced_as_of=date(2026, 5, 22),
    )
    _assert_strict_json(result)
    _assert_all_finite(result)
    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["first_bar_time"].startswith("2026-05-11")
    assert bucket["last_bar_time"].startswith("2026-05-13")
    assert bucket["bar_count"] == 3
    assert bucket["invalid_bar_count"] == 2  # 5/14 high<low + 5/15 <=0
    assert result["dropped_invalid_rows"] == 5  # 再加入 5/18 Inf / 5/19 NaN / 5/20 0
    assert bucket["open"] == pytest.approx(10.0)
    assert bucket["high"] == pytest.approx(10.8)  # 坏行的 20/5/Inf/NaN 绝不混入
    assert bucket["low"] == pytest.approx(9.5)
    assert bucket["close"] == pytest.approx(10.6)
    assert bucket["volume"] == pytest.approx(60.0)
    assert bucket["amount"] == pytest.approx(600.0)
    assert bucket["coverage"] == "partial"
    assert bucket["expected_trading_days"] == 5
    assert bucket["is_closed"] is True


def test_r2_p3_volume_zero_halt_with_amount_none_or_zero() -> None:
    """[P3-3] volume==0 且 (amount is None 或 amount==0) 视为停牌无成交行跳过。"""
    rows = [
        _bar(date(2026, 6, 1), 10.0, 10.4, 9.8, 10.2, volume=10.0, amount=100.0),
        _bar(date(2026, 6, 2), 10.2, 10.6, 10.0, 10.4, volume=20.0, amount=200.0),
        _bar(date(2026, 6, 3), 10.4, 10.8, 10.2, 10.6, volume=30.0, amount=300.0),
        # 零量无成交占位 (amount 缺失): OHLC 价格看似有效且极端, 必须按停牌跳过。
        _bar(date(2026, 6, 4), 10.6, 999.0, 1.0, 10.6, volume=0.0, amount=None),
        # 零量零额占位: 同样按停牌跳过。
        _bar(date(2026, 6, 5), 10.6, 888.0, 2.0, 10.6, volume=0.0, amount=0.0),
    ]
    as_of = date(2026, 6, 8)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(as_of, 10, 0),
        data_synced_as_of=date(2026, 6, 5),
    )
    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["bar_count"] == 3  # 两根零量占位行不计入有效 bar_count
    assert bucket["invalid_bar_count"] == 0  # 停牌不是 invalid 坏行
    assert result["dropped_invalid_rows"] == 0
    assert bucket["high"] == pytest.approx(10.8)  # 停牌占位行 999/888 不混入
    assert bucket["low"] == pytest.approx(9.8)
    assert bucket["close"] == pytest.approx(10.6)
    assert bucket["volume"] == pytest.approx(60.0)
    assert bucket["amount"] == pytest.approx(600.0)
    assert bucket["coverage"] == "partial"
    assert bucket["expected_trading_days"] == 5
    assert bucket["is_closed"] is True


def test_r2_p3_outside_coverage_weekend_dirty_row_filtered() -> None:
    """[P3-4] 离线日历窗外仍按 weekday()>=5 剔除周末脏行, 不生成周六假桶。"""
    rows = [
        _bar(date(2025, 6, 6), 10.0, 10.4, 9.8, 10.2),  # 周五 (窗外, 保留)
        _bar(date(2025, 6, 7), 99.0, 99.0, 99.0, 99.0),  # 周六脏行 (必须剔除)
        _bar(date(2025, 6, 14), 88.0, 88.0, 88.0, 88.0),  # 另一个周六 (整周无有效 bar)
    ]
    as_of = date(2026, 12, 31)
    result = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(date(2027, 1, 1), 10, 0),
    )
    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["first_bar_time"] == "2025-06-06T15:00:00+08:00"
    assert bucket["last_bar_time"] == "2025-06-06T15:00:00+08:00"
    assert bucket["bar_count"] == 1
    assert bucket["high"] == pytest.approx(10.4)  # 周六脏行 99 不得混入
    assert bucket["invalid_bar_count"] == 0  # 周末脏行按非交易日剔除, 不是坏行
    assert result["dropped_invalid_rows"] == 0
    assert bucket["coverage"] == "unknown"
    assert bucket["is_closed"] is True
    assert result["has_provisional_bar"] is False


def _repo_row(
    trade_date: date,
    open_: float,
    high: float,
    low: float,
    close: float,
    *,
    volume: float = 100.0,
    amount=1000.0,
) -> dict:
    return {
        "symbol": SYMBOL,
        "date": trade_date,
        "open": open_,
        "high": high,
        "low": low,
        "close": close,
        "volume": volume,
        "amount": amount,
        "raw_close": close,
        "raw_high": high,
        "raw_low": low,
    }


def test_r2_p2_rollup_endpoint_wires_data_synced_as_of_freshness(monkeypatch) -> None:
    """[P2-1] 端点安全查询仓库同步日并下传; 未同步/不可查时 fail-closed 判临时桶。"""
    rows = [
        _repo_row(date(2026, 12, 21), 10.0, 10.5, 9.5, 10.2, volume=10.0, amount=100.0),
        _repo_row(date(2026, 12, 22), 10.2, 10.6, 10.0, 10.4, volume=20.0, amount=200.0),
        _repo_row(date(2026, 12, 23), 10.4, 10.8, 10.2, 10.6, volume=30.0, amount=300.0),
        _repo_row(date(2026, 12, 24), 10.6, 11.0, 10.4, 10.8, volume=40.0, amount=400.0),
    ]
    as_of = date(2026, 12, 25)
    monkeypatch.setattr(kline_api, "cn_today", lambda: as_of)
    monkeypatch.setattr(kline_api, "cn_now", lambda: _at(as_of, 15, 1, 0))

    stale_repo = _RollupRepo(rows, synced_as_of=date(2026, 12, 24))
    stale_body = _endpoint_client(stale_repo).get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    assert stale_body["data_synced_as_of"] == "2026-12-24"
    assert stale_body["bars"][0]["is_closed"] is False
    assert stale_body["has_provisional_bar"] is True
    assert stale_body["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL
    assert stale_repo.sync_calls == [("latest_enriched_date", ("stock",))]

    fresh_repo = _RollupRepo(rows, synced_as_of=date(2026, 12, 25))
    fresh_body = _endpoint_client(fresh_repo).get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    assert fresh_body["data_synced_as_of"] == "2026-12-25"
    assert fresh_body["bars"][0]["is_closed"] is True
    assert fresh_body["bars"][0]["coverage"] == "partial"
    assert fresh_body["has_provisional_bar"] is False
    assert fresh_body["provisional_notice"] is None

    # 仓库不可查同步日 (返回 None) → data_synced_as_of=None, 严格 fail-closed 临时桶。
    unknown_repo = _RollupRepo(rows, synced_as_of=None)
    unknown_body = _endpoint_client(unknown_repo).get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    assert unknown_body["data_synced_as_of"] is None
    assert unknown_body["bars"][0]["is_closed"] is False
    assert unknown_body["has_provisional_bar"] is True

    # 仓库同步查询异常同样按不可查处理, 不 500、严格 fail-closed。
    failing_repo = _RollupRepo(rows, synced_as_of=date(2026, 12, 25))

    def _boom(asset_type: str = "stock"):
        raise RuntimeError("sync date unavailable")

    failing_repo.latest_enriched_date = _boom  # type: ignore[method-assign]
    failing_body = _endpoint_client(failing_repo).get(
        f"/api/kline/{SYMBOL}/rollup", params={"as_of": as_of.isoformat()}
    ).json()
    assert failing_body["data_synced_as_of"] is None
    assert failing_body["bars"][0]["is_closed"] is False
    assert failing_body["has_provisional_bar"] is True


# ──────────────────────────────────────────────────────────────────────
# R3 单点封口回归 (Grok R2 唯一 P2-1: 窗外分支对齐 last_weekday)
# ──────────────────────────────────────────────────────────────────────


def _r3_june_2025_week_bars() -> list[dict]:
    """2025-06-02 (周一) .. 2025-06-06 (周五) 五个工作日 bar (离线日历窗外)。"""
    return [
        _bar(date(2025, 6, 2) + timedelta(days=offset), 10.0 + offset, 10.5 + offset, 9.5 + offset, 10.2 + offset)
        for offset in range(5)
    ]


def test_r3_p2_month_outside_coverage_closed_on_last_weekday() -> None:
    """[R2 P2-1] 窗外月桶: as_of=月末工作日且 now 已越过 → is_closed=True、coverage=unknown。"""
    now = _at(date(2027, 1, 1), 10, 0)
    cases = [
        (
            date(2025, 12, 31),
            [
                _bar(date(2025, 12, 1), 10.0, 10.5, 9.5, 10.2),
                _bar(date(2025, 12, 2), 10.2, 10.6, 10.0, 10.4),
            ],
        ),
        (date(2025, 6, 30), _r3_june_2025_week_bars()),
    ]
    for as_of, rows in cases:
        result = rollup.rollup_daily_bars(
            rows,
            symbol=SYMBOL,
            period="month",
            adjustment="forward",
            as_of=as_of,
            now=now,
            exclude_provisional=True,
        )
        assert len(result["bars"]) == 1
        bucket = result["bars"][0]
        assert type(bucket["is_closed"]) is bool
        assert bucket["is_closed"] is True
        assert bucket["coverage"] == "unknown"
        assert bucket["expected_trading_days"] is None
        assert bucket["last_trading_day"] is None
        assert result["has_provisional_bar"] is False
        assert result["provisional_notice"] is None
        assert result["excluded_provisional_bars"] == 0
        _assert_strict_json(result)


def test_r3_p2_week_as_of_friday_and_sunday_closed() -> None:
    """[R2 P2-1] 2025-06-02 周: as_of=周五 (6/6) 或周日 (6/8) 均为已收盘, exclude 不剔除。"""
    bars = _r3_june_2025_week_bars()
    now = _at(date(2027, 1, 1), 10, 0)
    for as_of in (date(2025, 6, 6), date(2025, 6, 8)):
        result = rollup.rollup_daily_bars(
            bars,
            symbol=SYMBOL,
            period="week",
            adjustment="forward",
            as_of=as_of,
            now=now,
            exclude_provisional=True,
        )
        assert len(result["bars"]) == 1
        bucket = result["bars"][0]
        assert bucket["first_bar_time"].startswith("2025-06-02")
        assert bucket["bar_count"] == 5
        assert bucket["is_closed"] is True
        assert bucket["coverage"] == "unknown"
        assert bucket["expected_trading_days"] is None
        assert result["has_provisional_bar"] is False
        assert result["provisional_notice"] is None
        assert result["excluded_provisional_bars"] == 0


def test_r3_p2_week_as_of_thursday_is_provisional() -> None:
    """[R2 P2-1] 2025-06-02 周: as_of=周四 (6/5) 仍早于最后工作日 6/6 → 临时桶。"""
    bars = _r3_june_2025_week_bars()
    now = _at(date(2027, 1, 1), 10, 0)
    as_of = date(2025, 6, 5)
    result = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
    )
    assert len(result["bars"]) == 1
    bucket = result["bars"][0]
    assert bucket["first_bar_time"].startswith("2025-06-02")
    assert bucket["last_bar_time"].startswith("2025-06-05")
    assert bucket["bar_count"] == 4  # 6/6 周五 bar 被 as_of=6/5 PIT 剔除
    assert bucket["coverage"] == "unknown"
    assert bucket["expected_trading_days"] is None
    assert bucket["is_closed"] is False
    assert bucket["invalid_bar_count"] == 0
    assert result["has_provisional_bar"] is True
    assert result["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    excluded = rollup.rollup_daily_bars(
        bars,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        exclude_provisional=True,
    )
    assert excluded["bars"] == []
    assert excluded["excluded_provisional_bars"] == 1
    assert excluded["has_provisional_bar"] is False
    assert excluded["provisional_notice"] is None


def test_r3_p2_future_outside_coverage_same_day_last_weekday_freshness() -> None:
    """[R2 P2-1] 2028-03-10 (周五, 窗外) 当天 15:01 缺周五 bar: 同日分支用
    last_weekday (周五) 判新鲜度, 不再错配到周日 period_end。"""
    rows = [
        _bar(date(2028, 3, 6) + timedelta(days=offset), 10.0 + offset, 10.5 + offset, 9.5 + offset, 10.2 + offset)
        for offset in range(4)  # 3/6 周一 .. 3/9 周四, 缺 3/10 周五
    ]
    as_of = date(2028, 3, 10)
    now = _at(date(2028, 3, 10), 15, 1, 0)

    for synced in (date(2028, 3, 9), None):
        stale = rollup.rollup_daily_bars(
            rows,
            symbol=SYMBOL,
            period="week",
            adjustment="forward",
            as_of=as_of,
            now=now,
            data_synced_as_of=synced,
        )
        stale_bucket = stale["bars"][0]
        assert stale_bucket["last_trading_day"] is None
        assert stale_bucket["coverage"] == "unknown"
        assert stale_bucket["is_closed"] is False
        assert stale["has_provisional_bar"] is True
        assert stale["provisional_notice"] == PROVISIONAL_NOTICE_LITERAL

    # 全市场同步到周五 2028-03-10 当日 (不是周日 03-12) 即满足新鲜度 → 已收盘。
    fresh = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=date(2028, 3, 10),
    )
    fresh_bucket = fresh["bars"][0]
    assert fresh_bucket["is_closed"] is True
    assert fresh_bucket["coverage"] == "unknown"
    assert fresh_bucket["expected_trading_days"] is None
    assert fresh["data_synced_as_of"] == "2028-03-10"
    assert fresh["has_provisional_bar"] is False
    assert fresh["provisional_notice"] is None

    # 当日 15:00 前仍未收盘 → 即使同步日已有当日也为临时桶。
    before_close = rollup.rollup_daily_bars(
        rows,
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=_at(date(2028, 3, 10), 14, 59, 59),
        data_synced_as_of=date(2028, 3, 10),
    )
    assert before_close["bars"][0]["is_closed"] is False
    assert before_close["has_provisional_bar"] is True

    # 补齐周五 bar: 本桶末根 bar >= last_weekday → 无同步日信息也可判已收盘。
    complete = rollup.rollup_daily_bars(
        [
            *rows,
            _bar(date(2028, 3, 10), 14.0, 14.5, 13.5, 14.2),
        ],
        symbol=SYMBOL,
        period="week",
        adjustment="forward",
        as_of=as_of,
        now=now,
        data_synced_as_of=None,
    )
    assert complete["bars"][0]["bar_count"] == 5
    assert complete["bars"][0]["is_closed"] is True
    assert complete["has_provisional_bar"] is False
