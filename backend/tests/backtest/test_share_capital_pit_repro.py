"""Item 97 / Item 99 B2-Main1 · Commit 1A：股本 PIT 边界 6 类缺陷的合成复现基线。

本文件只使用内存/临时目录合成样本，经真实加载器、过滤器与冷/暖缓存复现
``display_compat`` 基线下的 6 类边界缺陷。后续 Commit 1B（全模式必修 Bug）
与 Commit 1C（display_compat vs strict_pit 双模式）会逐步改写这些断言为正确
期望，并在 PR 描述中保留 1A 基线对照。
"""
from __future__ import annotations

from datetime import date
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from app.backtest.matrix import (
    MarketDataMatrix,
    _build_basic_filter_mask_uncached,
    _total_share_events,
    load_market_data_matrix_from_parquet,
)
from app.indicators import pipeline


def _write_panel(
    root: Path,
    days: list[date],
    *,
    symbol: str = "000001.SZ",
    close: float = 10.0,
    raw_close: float | None = 10.0,
    volume: float = 1000.0,
) -> None:
    for current in days:
        partition = root / f"date={current.isoformat()}"
        partition.mkdir(parents=True, exist_ok=True)
        payload: dict[str, object] = {
            "symbol": [symbol],
            "date": [current],
            "open": [close],
            "high": [close],
            "low": [close],
            "close": [close],
            "volume": [volume],
        }
        if raw_close is not None:
            payload["raw_close"] = [raw_close]
        pl.DataFrame(payload).write_parquet(partition / "part.parquet")


def _write_shares(data_dir: Path, rows: dict[str, list]) -> Path:
    path = data_dir / "financials" / "shares" / "part.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(rows).write_parquet(path)
    return path


def _market(
    close: list,
    *,
    raw_close: list | None = None,
    total_shares: list | None = None,
    float_shares: list | None = None,
    turnover_rate: list | None = None,
    symbols: tuple[str, ...] | None = None,
) -> MarketDataMatrix:
    prices = np.asarray(close, dtype=np.float32)
    if prices.ndim == 1:
        prices = prices.reshape(-1, 1)
    rows, assets = prices.shape
    if symbols is None:
        symbols = tuple(f"S{index}" for index in range(assets))
    fields: dict[str, np.ndarray] = {}
    for name, values in (
        ("raw_close", raw_close),
        ("total_shares", total_shares),
        ("float_shares", float_shares),
        ("turnover_rate", turnover_rate),
    ):
        if values is not None:
            fields[name] = np.asarray(values, dtype=np.float32).reshape(rows, assets)
    return MarketDataMatrix(
        timestamps=np.arange(rows, dtype=np.int64),
        timestamp_labels=tuple(f"d{index}" for index in range(rows)),
        session_ids=np.arange(rows, dtype=np.int32),
        symbols=symbols,
        names=symbols,
        open=prices,
        high=prices,
        low=prices,
        close=prices,
        volume=np.ones((rows, assets), dtype=np.float32),
        tradable=np.ones((rows, assets), dtype=np.uint8),
        limit_up_locked=np.zeros((rows, assets), dtype=np.uint8),
        limit_down_locked=np.zeros((rows, assets), dtype=np.uint8),
        fields=fields,
    )


# ---------------------------------------------------------------------------
# (a) matrix.py:2875-2885 首条公告前向前回填：改未来公告值 100->200 致 04-12 跟着变
# ---------------------------------------------------------------------------
def test_repro_a_pre_announce_backfill_follows_future_value(tmp_path: Path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 12), date(2024, 4, 15), date(2024, 4, 16)]
    _write_panel(root, days)
    instruments = pl.DataFrame({
        "symbol": ["000001.SZ"],
        "name": ["测试"],
        "total_shares": [999.0],
        "float_shares": [999.0],
    })
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [100.0],
        "float_shares": [80.0],
    })
    first = load_market_data_matrix_from_parquet(
        root,
        days[0],
        days[-1],
        field_columns={"raw_close", "total_shares"},
        instruments=instruments,
        cache_root=tmp_path / "cache_a1",
    )
    # 基线缺陷: 04-12 早于首条公告 04-15，却拿到未来公告值 100。
    assert first.field("total_shares")[:, 0].tolist() == [100.0, 100.0, 100.0]
    # 只改未来公告值 100 -> 200，04-12 的可见值跟着变。
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [200.0],
        "float_shares": [80.0],
    })
    second = load_market_data_matrix_from_parquet(
        root,
        days[0],
        days[-1],
        field_columns={"raw_close", "total_shares"},
        instruments=instruments,
        cache_root=tmp_path / "cache_a2",
    )
    assert second.field("total_shares")[:, 0].tolist() == [200.0, 200.0, 200.0]


# ---------------------------------------------------------------------------
# (b) matrix.py:2807-2885 迟到旧报告期覆盖较新有效期
# ---------------------------------------------------------------------------
def test_1b_late_old_period_does_not_overwrite_newer_period(tmp_path: Path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 15), date(2024, 4, 16)]
    _write_panel(root, days)
    instruments = pl.DataFrame({
        "symbol": ["000001.SZ"],
        "name": ["测试"],
        "total_shares": [999.0],
        "float_shares": [999.0],
    })
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ", "000001.SZ"],
        "period_end": [date(2024, 3, 31), date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 16)],
        "total_shares": [100.0, 80.0],
        "float_shares": [60.0, 50.0],
    })
    loaded = load_market_data_matrix_from_parquet(
        root,
        days[0],
        days[-1],
        field_columns={"raw_close", "total_shares"},
        instruments=instruments,
        cache_root=tmp_path / "cache_b",
    )
    # 1A 基线缺陷: 04-16 到达的 2023-12-31 旧报告期 80 覆盖 04-15 已可见的 2024-03-31 的 100。
    # 1B 修复: 报告期单调不降，迟到的旧报告期不得把较新有效期拨回。
    assert loaded.field("total_shares")[:, 0].tolist() == [100.0, 100.0]


def test_1b_same_period_revision_keeps_latest_announcement() -> None:
    history = pl.DataFrame({
        "symbol": ["AAA.SZ", "AAA.SZ"],
        "period_end": [date(2024, 3, 31), date(2024, 3, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 16)],
        "total_shares": [100.0, 105.0],
    })
    events = _total_share_events(history, ["AAA.SZ"])
    assert events is not None
    assert events["total_shares"].to_list() == [100.0, 105.0]


# ---------------------------------------------------------------------------
# (c) matrix.py:2759 紧凑日期字符串触发 ComputeError
# ---------------------------------------------------------------------------
def test_1b_compact_date_string_is_parsed() -> None:
    history = pl.DataFrame({
        "symbol": ["AAA.SZ", "AAA.SZ"],
        "period_end": ["20231231", "20240331"],
        "announce_date": ["20240415", "20240416"],
        "total_shares": [100.0, 200.0],
    })
    # 1A 基线缺陷: 紧凑日期 "20240331" 在 str.slice(0,10).str.to_date(strict=False) 下抛 ComputeError。
    # 1B 修复: 复用 financial_versions.report_day 解析紧凑日期。
    events = _total_share_events(history, ["AAA.SZ"])
    assert events is not None
    assert events["total_shares"].to_list() == [100.0, 200.0]
    assert events["_ord"].to_list() == [
        (date(2024, 4, 15) - date(1970, 1, 1)).days,
        (date(2024, 4, 16) - date(1970, 1, 1)).days,
    ]


def test_1b_unparseable_share_date_rows_are_isolated() -> None:
    history = pl.DataFrame({
        "symbol": ["AAA.SZ", "AAA.SZ"],
        "period_end": ["not-a-date", "20240331"],
        "announce_date": ["20240415", "20240416"],
        "total_shares": [999.0, 200.0],
    })
    events = _total_share_events(history, ["AAA.SZ"])
    assert events is not None
    assert events["total_shares"].to_list() == [200.0]


# ---------------------------------------------------------------------------
# (d) share_capital.py:64-153 首条公告前无历史流通股本退回当前维表 999
# ---------------------------------------------------------------------------
def test_repro_d_pre_announce_float_shares_falls_back_to_current_dimension() -> None:
    bars = pl.DataFrame({
        "symbol": ["600000.SH", "600000.SH"],
        "date": [date(2024, 4, 12), date(2024, 4, 15)],
        "volume": [10_000.0, 10_000.0],
    })
    instruments = pl.DataFrame({
        "symbol": ["600000.SH"],
        "name": ["浦发银行"],
        "float_shares": [999_000_000.0],
    })
    shares = pl.DataFrame({
        "symbol": ["600000.SH"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "float_shares": [100_000_000.0],
    })
    result = pipeline.compute_limit_signals(
        bars,
        instruments,
        needed={"turnover_rate"},
        historical_shares=shares,
    )
    # 基线缺陷: 04-12 早于首条公告，却按当前维表 999e6 算换手率；04-15 才用 100e6。
    assert result["turnover_rate"].to_list() == pytest.approx([
        10_000.0 * 10_000.0 / 999_000_000.0,
        10_000.0 * 10_000.0 / 100_000_000.0,
    ])


# ---------------------------------------------------------------------------
# (e) matrix.py:5314-5320 _apply_bound 与 L4587 整块 np.isfinite.any() 反转
# ---------------------------------------------------------------------------
def test_repro_e_whole_block_any_inversion_short_vs_appended_window() -> None:
    nan = float("nan")
    short = _market(close=[[10.0], [10.0]], total_shares=[[nan], [nan]])
    short_mask = _build_basic_filter_mask_uncached(
        short,
        {"enabled": True, "market_cap_min": 5000},
    )
    # 基线缺陷: 全缺股本时整块 any() 为假 → 跳过下限，首日全缺反而放行 True。
    assert short_mask[:, 0].tolist() == [True, True]

    appended = _market(
        close=[[10.0], [10.0], [10.0]],
        total_shares=[[nan], [nan], [100.0]],
    )
    appended_mask = _build_basic_filter_mask_uncached(
        appended,
        {"enabled": True, "market_cap_min": 5000},
    )
    # 追加未来一行有效股本后，整块 any() 为真 → 缺失的前两日翻 False（截断反转）。
    assert appended_mask[:, 0].tolist() == [False, False, False]


# ---------------------------------------------------------------------------
# (f) matrix.py:4592 float_cap 用复权 close 而非 raw_close；L4558-4563 漏护；
#     L1039 缓存指纹漏查 float_shares 股本文件
# ---------------------------------------------------------------------------
def test_repro_f_float_cap_uses_adjusted_close_instead_of_raw_close() -> None:
    market = _market(
        close=[[2.5], [10.0]],
        raw_close=[[10.0], [10.0]],
        float_shares=[[100.0], [100.0]],
    )
    mask = _build_basic_filter_mask_uncached(
        market,
        {"enabled": True, "float_cap_min": 800},
    )
    # 基线缺陷: 流通股本 100、raw_close 固定 10、下限 800；只改复权 close 2.5->10，
    # 结果从 False 翻 True。正确口径应为 raw_close×float_shares=1000，两日都入选。
    assert mask[:, 0].tolist() == [False, True]

    same_adjusted = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        float_shares=[[100.0], [100.0]],
    )
    assert _build_basic_filter_mask_uncached(
        same_adjusted,
        {"enabled": True, "float_cap_min": 800},
    )[:, 0].tolist() == [True, True]


def test_repro_f_float_cap_ignores_allow_close_fallback_false() -> None:
    market = _market(close=[[10.0]], raw_close=None, float_shares=[[100.0]])
    mask = _build_basic_filter_mask_uncached(
        market,
        {"enabled": True, "float_cap_min": 800},
        allow_close_fallback=False,
    )
    # 基线缺陷: uses_price 漏护 float_cap，且 L4592 用复权 close 绕过
    # allow_close_fallback=False，无 raw_close 时仍放行。
    assert mask.tolist() == [[True]]


def test_repro_f_cache_fingerprint_misses_float_shares_share_file(tmp_path: Path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 15), date(2024, 4, 16)]
    _write_panel(root, days)
    instruments = pl.DataFrame({
        "symbol": ["000001.SZ"],
        "name": ["测试"],
        "total_shares": [999.0],
        "float_shares": [100.0],
    })
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [999.0],
        "float_shares": [100.0],
    })
    cache_root = tmp_path / "cache_f"
    first = load_market_data_matrix_from_parquet(
        root,
        days[0],
        days[-1],
        field_columns={"raw_close", "float_shares"},
        instruments=instruments,
        cache_root=cache_root,
    )
    assert first.cache_status == "built"
    # 改动 financials/shares 的 float_shares 后重载：基线指纹只查 total_shares，
    # 仅选流通股本时缓存键不变，直接命中旧缓存（1A 复现）。1C 修复后
    # float_shares 也纳入股本文件指纹，必须失效重建。
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [999.0],
        "float_shares": [50.0],
    })
    second = load_market_data_matrix_from_parquet(
        root,
        days[0],
        days[-1],
        field_columns={"raw_close", "float_shares"},
        instruments=instruments,
        cache_root=cache_root,
    )
    assert second.cache_status == "built"
