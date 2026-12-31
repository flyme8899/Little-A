"""Newey-West 重叠前瞻窗口滞后阶数测试 (纯离线, 无外部数据/网络)。"""
from __future__ import annotations

import math
from datetime import date, timedelta

import numpy as np
import polars as pl
import pytest

from app.backtest import stats_v2
from app.backtest.factor import (
    FactorBacktestService,
    FactorBatchConfig,
    FactorConfig,
    _finite_observation_count,
    _nw_bandwidth_rule_of_thumb,
    _resolve_newey_west_lag,
    _safe_newey_west_t,
)


def _ar1_values(n: int = 300, phi: float = 0.8, seed: int = 20261231) -> list[float]:
    rng = np.random.default_rng(seed)
    values = np.empty(n)
    values[0] = 0.0
    for index in range(1, n):
        values[index] = phi * values[index - 1] + rng.normal(0.0, 0.01)
    return (values + 0.05).tolist()


class _Engine:
    def __init__(self, panel: pl.DataFrame) -> None:
        self.panel = panel

    def load_panel(self, symbols, start, end, columns, asset_type):
        return self.panel.select([column for column in columns if column in self.panel.columns])


def _price_panel(days: int = 40, symbols: int = 5) -> pl.DataFrame:
    rng = np.random.default_rng(7)
    start = date(2026, 1, 5)
    prices = {f"S{index}": 10.0 for index in range(symbols)}
    rows: list[dict] = []
    for day in range(days):
        current = start + timedelta(days=day)
        for index in range(symbols):
            symbol = f"S{index}"
            prices[symbol] *= float(np.exp(rng.normal(0.0, 0.02)))
            rows.append({
                "symbol": symbol,
                "date": current,
                "open": prices[symbol],
                "high": prices[symbol],
                "low": prices[symbol],
                "close": prices[symbol],
                "volume": 1_000.0,
                "amount": 10_000.0,
                "turnover_rate": float(rng.normal(0.0, 1.0)),
            })
    return pl.DataFrame(rows)


def _decay_panel(days: int = 40, symbols: int = 5) -> pl.DataFrame:
    rng = np.random.default_rng(42)
    start = date(2026, 1, 5)
    rows: list[dict] = []
    for day in range(days):
        current = start + timedelta(days=day)
        for index in range(symbols):
            rows.append({
                "symbol": f"S{index}",
                "date": current,
                "factor": float(rng.normal()),
                "_forward_return_1d": float(rng.normal(0.0, 0.02)),
                "_forward_return_3d": float(rng.normal(0.0, 0.03)),
                "_forward_return_5d": float(rng.normal(0.0, 0.04)),
            })
    return pl.DataFrame(rows)


def _expected_decay_ic(panel: pl.DataFrame, horizon: int) -> list[float]:
    column = f"_forward_return_{horizon}d"
    frame = (
        panel.group_by("date")
        .agg(
            pl.corr(
                pl.col("factor").rank(method="average"),
                pl.col(column).rank(method="average"),
            ).alias("ic")
        )
        .sort("date")
    )
    return [
        float(value)
        for value in frame.filter(pl.col("ic").is_not_null() & pl.col("ic").is_finite())["ic"].to_list()
    ]


def test_bandwidth_rule_of_thumb_and_lag_bounds() -> None:
    assert _nw_bandwidth_rule_of_thumb(0) == 0
    assert _nw_bandwidth_rule_of_thumb(100) == 4
    assert _nw_bandwidth_rule_of_thumb(500) == 5
    assert _nw_bandwidth_rule_of_thumb(500) >= _nw_bandwidth_rule_of_thumb(100)

    # 1 日前瞻/非重叠调用: 沿用既有 lag=1 口径
    for n_obs in (4, 5, 10, 100, 500, 5000):
        assert _resolve_newey_west_lag(1, n_obs) == 1

    # 多日重叠前瞻: max(horizon - 1, 经验带宽), 受 n - 3 上限约束
    assert _resolve_newey_west_lag(5, 300) == 5
    assert _resolve_newey_west_lag(10, 300) == 9
    assert _resolve_newey_west_lag(20, 300) == 19
    assert _resolve_newey_west_lag(5, 100) == 4
    assert _resolve_newey_west_lag(20, 10) == 7
    assert _resolve_newey_west_lag(20, 5) == 2
    assert _resolve_newey_west_lag(20, 4) == 1

    # 样本不足 n=0/1/2/3: 无法估计 lag>=1 的 HAC
    for n_obs in (0, 1, 2, 3):
        for horizon in (1, 5, 10, 20):
            assert _resolve_newey_west_lag(horizon, n_obs) is None

    # 单调边界: 对 horizon / n_obs 均单调不减且有界
    for n_obs in (4, 5, 10, 50, 100, 250, 1000):
        lags = [_resolve_newey_west_lag(horizon, n_obs) for horizon in (1, 2, 3, 5, 10, 20, 60)]
        assert all(lag is not None and 1 <= lag <= n_obs - 3 for lag in lags)
        assert lags == sorted(lags)
    for horizon in (1, 5, 20):
        lags = [_resolve_newey_west_lag(horizon, n_obs) for n_obs in range(4, 400, 11)]
        assert lags == sorted(lags)
        assert all(lag is not None and lag <= n_obs - 3 for lag, n_obs in zip(lags, range(4, 400, 11), strict=True))


@pytest.mark.parametrize("horizon", [0, -1, True, False, 1.5, "5", None])
def test_resolve_lag_rejects_invalid_horizon(horizon) -> None:
    with pytest.raises(ValueError, match="horizon"):
        _resolve_newey_west_lag(horizon, 100)


@pytest.mark.parametrize("n_obs", [4.9, 5.0, True, False, "100", None])
def test_resolve_lag_rejects_non_integer_n_obs(n_obs) -> None:
    with pytest.raises(ValueError, match="n_obs"):
        _resolve_newey_west_lag(5, n_obs)


@pytest.mark.parametrize("horizon", [1, 5, 10])
def test_newey_west_t_raw_constant_float_series_returns_none(horizon) -> None:
    # 0.1 非二进制精确浮点: 减均值后 ~1 ULP 残差不得被误当方差放大成虚高 t 值
    values = [0.1] * 50
    assert stats_v2.newey_west_t(values, lag=horizon) is None
    assert _safe_newey_west_t(values, lag=horizon) is None
    assert stats_v2.newey_west_t([0.3] * 80, lag=horizon) is None


def test_overlapping_horizons_deflate_autocorrelated_t() -> None:
    values = _ar1_values()
    n_obs = len(values)
    legacy = stats_v2.newey_west_t(values, lag=1)
    assert legacy is not None

    for horizon in (1, 5, 10, 20):
        lag = _resolve_newey_west_lag(horizon, n_obs)
        assert lag is not None
        result = _safe_newey_west_t(values, lag)
        assert result is not None
        t_stat, _mean, se = result
        assert math.isfinite(t_stat) and se > 0
        if horizon == 1:
            # lag=1 对比验证: 1 日前瞻与 legacy 口径完全一致
            assert lag == 1
            assert result == legacy
        else:
            # 重叠窗口 h-1 期: 滞后阶数至少覆盖 horizon-1, 且 t 值被正确收缩
            assert lag >= min(horizon - 1, n_obs - 3)
            assert abs(t_stat) < abs(legacy[0])
            assert result == _safe_newey_west_t(values, lag)


def test_safe_newey_west_t_guards_numeric_edges(monkeypatch) -> None:
    # 空/过短/零方差
    assert _safe_newey_west_t([], 1) is None
    assert _safe_newey_west_t([0.1], 1) is None
    assert _safe_newey_west_t([0.1, 0.2], 1) is None
    assert _safe_newey_west_t([1.0] * 20, 1) is None
    assert _safe_newey_west_t([0.1, 0.2, 0.3, 0.4], -1) is None

    # NaN / ±inf / None 过滤结果与干净序列一致
    dirty = [0.1, None, float("nan"), 0.2, float("inf"), -float("inf"), 0.3, 0.15, 0.25, 0.05]
    clean = [0.1, 0.2, 0.3, 0.15, 0.25, 0.05]
    assert _safe_newey_west_t(dirty, 1) == _safe_newey_west_t(clean, 1)

    # 极端值导致上溢时 fail-closed 为 None, 不把 NaN/inf 当有效 t 值返回
    assert _safe_newey_west_t([1e308] * 20, 1) is None
    assert _safe_newey_west_t([1e308 if index % 2 else -1e308 for index in range(20)], 1) is None

    # 交错序列的长程方差接近 0 但仍非负: 只能返回有限正值 SE 或 None, 不得 sqrt(<0)
    alternating = _safe_newey_west_t([1.0, -1.0] * 20, 1)
    assert alternating is not None
    assert all(math.isfinite(part) for part in alternating)
    assert alternating[2] > 0

    # 长程方差为负/不可开方时 stats_v2 可能抛 ValueError; 护栏必须吞掉并返回 None
    def _raise_sqrt(*args, **kwargs):
        raise ValueError("math domain error")

    monkeypatch.setattr(stats_v2, "newey_west_t", _raise_sqrt)
    assert _safe_newey_west_t([0.1, 0.2, 0.3, 0.4, 0.5], 1) is None

    # stats_v2 若返回非有限值或零标准误, 同样不得泄漏
    for bad in (
        (float("nan"), 0.1, 0.2),
        (float("inf"), 0.1, 0.2),
        (1.0, float("nan"), 0.2),
        (1.0, 0.1, 0.0),
    ):
        monkeypatch.setattr(stats_v2, "newey_west_t", lambda *args, _bad=bad, **kwargs: _bad)
        assert _safe_newey_west_t([0.1, 0.2, 0.3, 0.4, 0.5], 1) is None


def test_finite_observation_count_and_safe_t_handle_non_numeric_symmetrically() -> None:
    clean = [0.1, 0.2, 0.3, 0.15, 0.25, 0.05]
    mixed = [0.1, "bad", object(), True, False, None, float("nan"), float("inf"),
             -float("inf"), 0.2, 0.3, 0.15, 0.25, 0.05]
    assert _finite_observation_count(mixed) == len(clean)
    assert _finite_observation_count([True, False, 1.0, 2.0, 3.0, 4.0]) == 4
    assert _safe_newey_west_t(mixed, 1) == _safe_newey_west_t(clean, 1)
    assert _safe_newey_west_t(mixed, 1) is not None

    invalid = ["bad", object(), True, False, None, float("nan"), float("inf"), -float("inf")]
    assert _finite_observation_count(invalid) == 0
    assert _safe_newey_west_t(invalid, 1) is None


def test_ic_decay_uses_horizon_aware_lag_and_keeps_existing_fields() -> None:
    panel = _decay_panel()
    rows = FactorBacktestService._calc_ic_decay(panel, "factor")

    assert [row["horizon"] for row in rows] == [1, 3, 5]
    for row in rows:
        horizon = row["horizon"]
        assert {"horizon", "ic_mean", "n_dates", "t_newey_west", "nw_lag"} <= set(row)
        values = _expected_decay_ic(panel, horizon)
        assert row["n_dates"] == len(values)
        assert row["ic_mean"] == pytest.approx(round(float(np.mean(values)), 4))
        expected_lag = _resolve_newey_west_lag(horizon, len(values))
        expected_nw = _safe_newey_west_t(values, expected_lag)
        assert expected_nw is not None
        assert row["nw_lag"] == expected_lag
        assert row["t_newey_west"] == pytest.approx(round(float(expected_nw[0]), 4))

    by_horizon = {row["horizon"]: row for row in rows}
    assert by_horizon[1]["nw_lag"] == 1
    assert by_horizon[5]["nw_lag"] is not None and by_horizon[5]["nw_lag"] >= 4


def test_ic_decay_short_panel_fails_closed_without_dropping_rows() -> None:
    panel = _decay_panel(days=2, symbols=4)
    rows = FactorBacktestService._calc_ic_decay(panel, "factor")

    assert [row["horizon"] for row in rows] == [1, 3, 5]
    for row in rows:
        assert row["n_dates"] == 2
        assert row["ic_mean"] is not None
        assert row["t_newey_west"] is None
        assert row["nw_lag"] is None


def test_batch_primary_ic_lag_one_is_backward_compatible() -> None:
    panel = _price_panel()
    start, end = date(2026, 1, 5), date(2026, 2, 13)
    service = FactorBacktestService(_Engine(panel))

    for rebalance in ("daily", "weekly", "monthly"):
        single = service.run(FactorConfig(
            factor_name="turnover_rate",
            symbols=None,
            start=start,
            end=end,
            n_groups=2,
            rebalance=rebalance,
            fees_pct=0.0,
            commission_pct=None,
            stamp_tax_pct=None,
            slippage_bps=0.0,
        ))
        batch = service.run_batch(FactorBatchConfig(
            factor_names=["turnover_rate"],
            symbols=None,
            start=start,
            end=end,
            n_groups=2,
            rebalance=rebalance,
            fees_pct=0.0,
            commission_pct=None,
            stamp_tax_pct=None,
            slippage_bps=0.0,
        ))
        item = batch.results[0]
        assert single.error is None and item.error is None
        assert all(set(row) == {"date", "ic"} for row in single.ic_series)

        ic_values = [row["ic"] for row in single.ic_series]
        expected = stats_v2.newey_west_t(ic_values, lag=1)
        expected_naive = stats_v2.naive_t(ic_values)
        if expected is None:
            assert item.t_newey_west is None
            assert item.nw_lag is None
        else:
            assert item.t_newey_west == pytest.approx(expected[0])
            assert item.nw_lag == 1
        if expected_naive is None:
            assert item.t_naive is None
        else:
            assert item.t_naive == pytest.approx(expected_naive)

    # 日频 40 日序列应可估; 月频仅 2 个调仓期 IC, 样本不足保持 None
    daily = service.run_batch(FactorBatchConfig(
        factor_names=["turnover_rate"],
        symbols=None,
        start=start,
        end=end,
        n_groups=2,
        rebalance="daily",
        fees_pct=0.0,
        commission_pct=None,
        stamp_tax_pct=None,
        slippage_bps=0.0,
    )).results[0]
    monthly = service.run_batch(FactorBatchConfig(
        factor_names=["turnover_rate"],
        symbols=None,
        start=start,
        end=end,
        n_groups=2,
        rebalance="monthly",
        fees_pct=0.0,
        commission_pct=None,
        stamp_tax_pct=None,
        slippage_bps=0.0,
    )).results[0]
    assert daily.nw_lag == 1 and daily.t_newey_west is not None
    assert monthly.nw_lag is None and monthly.t_newey_west is None
    assert [row["horizon"] for row in daily.ic_decay] == [1, 3, 5]
