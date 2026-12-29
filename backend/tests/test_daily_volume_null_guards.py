"""Item112 P2 日线缺量（null vs 0）对抗测试：矩阵双路径 + 量比双零分母护栏。"""
from __future__ import annotations

from datetime import date, timedelta

import numpy as np
import polars as pl
import pytest

from app.backtest import matrix as matrix_module
from app.backtest.matrix import build_market_data_matrix
from app.indicators.pipeline import compute_all, compute_indicators, compute_signals

SYMBOL = "600001.SH"


def _panel_with_volumes(volumes: list[float | None]) -> pl.DataFrame:
    start = date(2024, 1, 1)
    rows = []
    for idx, vol in enumerate(volumes):
        rows.append({
            "symbol": SYMBOL,
            "date": start + timedelta(days=idx),
            "open": 10.0,
            "high": 10.3,
            "low": 9.8,
            "close": 10.1 + idx * 0.01,
            "volume": vol,
        })
    return pl.DataFrame(rows).sort(["symbol", "date"])


def test_d1_matrix_preserves_null_as_nan_and_true_zero_as_zero():
    volumes: list[float | None] = [1000.0] * 6 + [None, 0.0, 1500.0]
    panel = _panel_with_volumes(volumes)
    market = build_market_data_matrix(panel)
    assert np.isnan(market.volume[6, 0])
    assert market.volume[7, 0] == 0.0
    assert market.volume[8, 0] == 1500.0
    assert market.volume_observed is True


def test_d1_dataset_builder_and_direct_builder_agree_on_null_and_zero(tmp_path):
    from app.backtest.matrix import load_market_data_matrix_from_parquet

    market_root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 1, 1) + timedelta(days=i) for i in range(7)]
    rows = []
    for idx, day in enumerate(days):
        # A 股：含 None、真 0.0、正常正量；B 股：第 3 日缺行
        rows.append({
            "symbol": "000001.SZ", "date": day,
            "open": 10.0, "high": 10.3, "low": 9.8, "close": 10.1 + idx * 0.01,
            "volume": [1000.0, 1000.0, 1000.0, None, 0.0, 1200.0, 1500.0][idx],
            "amount": 10000.0,
        })
        if idx != 3:
            rows.append({
                "symbol": "000002.SZ", "date": day,
                "open": 20.0, "high": 20.3, "low": 19.8, "close": 20.1,
                "volume": 2000.0, "amount": 20000.0,
            })
    panel = pl.DataFrame(rows).sort(["symbol", "date"])
    for day in days:
        partition = market_root / f"date={day.isoformat()}"
        partition.mkdir(parents=True)
        panel.filter(pl.col("date") == day).write_parquet(partition / "part.parquet")
    instruments = pl.DataFrame({"symbol": ["000001.SZ", "000002.SZ"], "name": ["A", "B"]})

    direct = build_market_data_matrix(panel)
    from_dataset = load_market_data_matrix_from_parquet(
        market_root, days[0], days[-1], field_columns=set(),
        instruments=instruments, cache_root=None,
    )
    assert direct.symbols == from_dataset.symbols
    assert np.array_equal(direct.volume, from_dataset.volume, equal_nan=True)
    a = direct.symbols.index("000001.SZ")
    b = direct.symbols.index("000002.SZ")
    assert np.isnan(direct.volume[3, a]) and np.isnan(from_dataset.volume[3, a])
    assert np.isnan(direct.volume[3, b]) and np.isnan(from_dataset.volume[3, b])
    assert direct.volume[4, a] == 0.0 and from_dataset.volume[4, a] == 0.0
    assert direct.volume[6, a] == 1500.0 and from_dataset.volume[6, a] == 1500.0
    prev5_mean = float(np.nanmean(direct.volume[0:3, a]))
    assert not (direct.volume[3, a] / prev5_mean <= 0.7)
    assert matrix_module._DIRECT_MATRIX_LOADER_VERSION >= 11


@pytest.mark.parametrize("history_volume,today_volume", [(0.0, 0.0), (0.0, 5000.0), (1000.0, None)])
def test_d2_daily_vol_ratio_no_zero_denominator_and_no_false_surge(history_volume, today_volume):
    dates = [date(2024, 1, 1) + timedelta(days=i) for i in range(10)]
    history = pl.DataFrame({
        "symbol": [SYMBOL] * 9,
        "date": dates[:9],
        "open": [10.0] * 9, "high": [10.3] * 9, "low": [9.8] * 9,
        "close": [10.1] * 9, "volume": [history_volume] * 9,
        "amount": [history_volume * 10.1] * 9,
    })
    today = pl.DataFrame({
        "symbol": [SYMBOL], "date": [dates[9]],
        "open": [10.0], "high": [10.3], "low": [9.8], "close": [10.1],
        "volume": [today_volume], "amount": [None if today_volume is None else today_volume * 10.1],
    })
    combined = compute_indicators(pl.concat([history, today]))
    signals = compute_signals(combined)
    assert combined["vol_ratio_5d"][-1] is None
    assert signals["signal_volume_surge"][-1] is False
    # compute_all 落盘路径同样不误报
    all_out = compute_all(combined)
    assert all_out["vol_ratio_5d"][-1] is None
    assert all_out["signal_volume_surge"][-1] is False


def test_d2_normal_volume_bitwise_unchanged():
    volumes = [1000.0] * 10
    panel = _panel_with_volumes(volumes)
    out = compute_indicators(panel)
    assert out["vol_ratio_5d"][-1] == pytest.approx(1.0)
    assert compute_signals(out)["signal_volume_surge"][-1] is False

def test_d2_intraday_vol_ratio_no_zero_denominator_and_no_false_surge(tmp_path):
    from app.indicators.pipeline import compute_enriched_today
    from app.tickflow.repository import DataStore, KlineRepository
    from tests.test_intraday_vol_ratio_curve import SYMBOL, _history_bars, _today_ohlcv

    # 前 80 日 volume=0 -> _vol_ma5_prev_sum=0；今日 5000 测 x/0，今日 0 测 0/0
    hist = _history_bars(0.0)
    hist_ind = compute_indicators(hist)
    prev_day = hist["date"].max()
    repo = KlineRepository(DataStore(tmp_path))
    repo._enriched_history_cache = hist_ind
    repo._build_live_agg(prev_day)
    for today_vol in (0.0, 5000.0):
        out = compute_enriched_today(
            repo.get_live_agg(),
            hist_ind.filter(pl.col("date") == prev_day),
            _today_ohlcv(today_vol),
            None,
            240.0,
        )
        row = out.filter(pl.col("symbol") == SYMBOL).row(0, named=True)
        assert row["vol_ratio_5d"] is None
        assert row["signal_volume_surge"] is False
