"""滑点模型 + 毛/净成本归因拆解的离线单元测试。

覆盖:
1. 默认 slippage_model=percent 保持既有成本口径 0 漂移;
2. bps / ticks / rounded 买卖双向不利方向精确数值手算核对;
3. 涨跌停既有闸门外的价格有限性/正值/参数非法值 (NaN/Inf/负数) 拒收;
4. 毛收益 vs 佣金/印花税/滑点/净收益守恒, 以及 API/job_key 契约兼容。
"""

from __future__ import annotations

from datetime import date, timedelta

import polars as pl
import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.api.backtest import (
    _OPT_BT_FIELDS,
    StrategyBacktestRequest,
    _checked_slippage_model,
    _checked_slippage_ticks,
    _checked_tick_size,
    _make_job_key,
    _opt_backtest_kwargs,
)
from app.backtest.engine import BacktestEngine, MatcherConfig


def _panel(
    symbols: list[str],
    days: int = 3,
    price: float = 10.0,
    overrides: dict[tuple[str, int], dict] | None = None,
) -> pl.DataFrame:
    overrides = overrides or {}
    start = date(2024, 1, 1)
    rows = []
    for sym in symbols:
        for i in range(days):
            patch = overrides.get((sym, i), {})
            rows.append(
                {
                    "symbol": sym,
                    "name": sym,
                    "date": start + timedelta(days=i),
                    "open": patch.get("open", price),
                    "high": patch.get("high", price),
                    "low": patch.get("low", price),
                    "close": patch.get("close", price),
                    "volume": patch.get("volume", 100_000),
                    "score": patch.get("score", 1),
                    "signal_limit_up": patch.get("signal_limit_up", False),
                    "signal_limit_down": patch.get("signal_limit_down", False),
                }
            )
    return pl.DataFrame(rows).sort(["symbol", "date"])


def _mask(panel: pl.DataFrame, marks: set[tuple[str, int]]) -> pl.Series:
    values = []
    base = date(2024, 1, 1)
    for row in panel.select(["symbol", "date"]).iter_rows(named=True):
        day = (row["date"] - base).days
        values.append((row["symbol"], day) in marks)
    return pl.Series(values, dtype=pl.Boolean)


def _round_trip_result(price: float = 10.0, **cfg_kwargs):
    panel = _panel(["A"], days=3, price=price)
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_portfolio(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="open_t+1",
            max_positions=1,
            max_hold_days=1,
            initial_capital=100_000,
            **cfg_kwargs,
        ),
    )
    assert len(result.trades) == 1
    return result


# ---------------------------------------------------------------
# 1. 参数校验 / 默认向后兼容
# ---------------------------------------------------------------


def test_default_config_is_legacy_percent_zero_drift():
    cfg = MatcherConfig()
    assert cfg.slippage_model == "percent"
    assert cfg.slippage_ticks == 0.0
    assert cfg.tick_size is None
    assert cfg.buy_cost_pct() == pytest.approx(0.00025 + 5.0 / 10000)
    assert cfg.sell_cost_pct() == pytest.approx(0.00025 + 0.0005 + 5.0 / 10000)
    explicit = MatcherConfig(slippage_model="percent")
    assert explicit.buy_cost_pct() == cfg.buy_cost_pct()
    assert explicit.sell_cost_pct() == cfg.sell_cost_pct()


def test_default_percent_trade_and_attribution_stable():
    default_res = _round_trip_result()
    explicit_res = _round_trip_result(slippage_model="percent", slippage_ticks=0.0, tick_size=None)
    assert default_res.trades[0] == explicit_res.trades[0]
    stats = default_res.stats
    for key in (
        "gross_return",
        "net_return",
        "total_commission",
        "total_stamp_duty",
        "total_slippage_cost",
        "total_trading_cost",
        "cost_drag_pct",
        "cost_conservation_ok",
        "cost_conservation_error",
    ):
        assert key in stats
    # total_return 保持旧 4 位舍入口径；net_return 用未取整账户净收益，避免 gross 尾差。
    assert stats["net_return"] == pytest.approx(stats["total_return"], abs=5e-5)
    assert stats["net_return"] == pytest.approx(
        stats["gross_return"] - stats["cost_drag_pct"], abs=1e-12
    )
    assert stats["cost_conservation_ok"] is True
    assert abs(stats["cost_conservation_error"]) < 1e-9
    assert stats["total_trading_cost"] == pytest.approx(
        stats["total_commission"] + stats["total_stamp_duty"] + stats["total_slippage_cost"],
        abs=1e-12,
    )
    assert stats["gross_return"] - stats["net_return"] == pytest.approx(
        stats["cost_drag_pct"], abs=1e-12
    )
    assert stats["cost_drag_pct"] == pytest.approx(stats["total_trading_cost"] / 100_000, abs=1e-12)
    # 默认口径下佣金/印花/滑点都非零, 且印花只来自卖出腿。
    trade = default_res.trades[0]
    buy_notional = trade.entry_value / (1 + MatcherConfig().buy_cost_pct())
    sell_notional = trade.exit_value / (1 - MatcherConfig().sell_cost_pct())
    assert stats["total_commission"] == pytest.approx(
        (buy_notional + sell_notional) * 0.00025, abs=0.05
    )
    assert stats["total_stamp_duty"] == pytest.approx(sell_notional * 0.0005, abs=0.05)
    assert stats["total_slippage_cost"] == pytest.approx(
        (buy_notional + sell_notional) * 5.0 / 10000, abs=0.05
    )


@pytest.mark.parametrize(
    "kwargs",
    [
        {"slippage_bps": -1.0},
        {"slippage_bps": float("nan")},
        {"slippage_bps": float("inf")},
        {"slippage_ticks": -0.5},
        {"slippage_ticks": float("nan")},
        {"slippage_ticks": float("inf")},
        {"tick_size": 0.0},
        {"tick_size": -0.01},
        {"tick_size": float("nan")},
        {"tick_size": float("inf")},
        {"slippage_model": "unknown"},
        {"commission_pct": -0.001},
        {"stamp_tax_pct": float("inf")},
    ],
)
def test_matcher_config_rejects_invalid_slippage_params(kwargs):
    with pytest.raises(ValueError):
        MatcherConfig(**kwargs)


def test_apply_slippage_price_rejects_bad_prices():
    cfg = MatcherConfig(slippage_model="bps", slippage_bps=10.0)
    for bad in (0.0, -1.0, float("nan"), float("inf"), float("-inf")):
        assert cfg.apply_slippage_price(bad, "buy") is None
        assert cfg.apply_slippage_price(bad, "sell") is None


# ---------------------------------------------------------------
# 2. bps / ticks / rounded 精确手算
# ---------------------------------------------------------------


def test_bps_model_adverse_price_and_exact_attribution():
    cfg_kwargs = dict(
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_bps=100.0,
        slippage_model="bps",
    )
    result = _round_trip_result(**cfg_kwargs)
    trade = result.trades[0]
    # 买价 10 * 1.01 = 10.10, 卖价 10 * 0.99 = 9.90。
    assert trade.entry_price == pytest.approx(10.10)
    assert trade.exit_price == pytest.approx(9.90)
    shares = trade.shares
    assert shares == 9_900.0
    assert trade.entry_value == pytest.approx(shares * 10.10, abs=0.01)
    assert trade.exit_value == pytest.approx(shares * 9.90, abs=0.01)
    stats = result.stats
    assert stats["total_commission"] == 0.0
    assert stats["total_stamp_duty"] == 0.0
    assert stats["total_slippage_cost"] == pytest.approx(
        shares * (10.10 - 10.0) + shares * (10.0 - 9.90), abs=1e-6
    )
    assert stats["total_trading_cost"] == pytest.approx(1_980.0, abs=1e-6)
    assert stats["cost_conservation_ok"] is True
    assert stats["net_return"] == pytest.approx(-1_980.0 / 100_000, abs=1e-9)
    assert stats["cost_drag_pct"] == pytest.approx(1_980.0 / 100_000, abs=1e-9)
    assert stats["gross_return"] == pytest.approx(0.0, abs=1e-9)


def test_ticks_model_uses_stock_default_tick_and_adverse_rounding():
    cfg = MatcherConfig(
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="ticks",
        slippage_ticks=2.0,
    )
    assert cfg.resolved_tick_size() == 0.01
    assert cfg.apply_slippage_price(10.0, "buy") == pytest.approx(10.02)
    assert cfg.apply_slippage_price(10.0, "sell") == pytest.approx(9.98)
    # 偏离价位网格时继续向不利方向取整: 10.005 + 0.02 = 10.025 -> 10.03;
    # 10.005 - 0.02 = 9.985 -> 9.98。
    assert cfg.apply_slippage_price(10.005, "buy") == pytest.approx(10.03)
    assert cfg.apply_slippage_price(10.005, "sell") == pytest.approx(9.98)

    result = _round_trip_result(
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="ticks",
        slippage_ticks=2.0,
    )
    trade = result.trades[0]
    assert trade.entry_price == pytest.approx(10.02)
    assert trade.exit_price == pytest.approx(9.98)
    shares = trade.shares
    assert shares == 9_900.0
    assert result.stats["total_slippage_cost"] == pytest.approx(shares * 0.04, abs=1e-6)
    assert result.stats["cost_conservation_ok"] is True


def test_ticks_model_etf_default_tick_and_explicit_override():
    etf_cfg = MatcherConfig(
        asset_type="etf",
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="ticks",
        slippage_ticks=1.0,
    )
    assert etf_cfg.resolved_tick_size() == 0.001
    assert etf_cfg.apply_slippage_price(10.0, "buy") == pytest.approx(10.001)
    assert etf_cfg.apply_slippage_price(10.0, "sell") == pytest.approx(9.999)
    override = MatcherConfig(
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="ticks",
        slippage_ticks=1.0,
        tick_size=0.005,
    )
    assert override.resolved_tick_size() == 0.005
    assert override.apply_slippage_price(10.0, "buy") == pytest.approx(10.005)
    assert override.apply_slippage_price(10.0, "sell") == pytest.approx(9.995)


def test_rounded_model_rounds_only_adversely():
    cfg = MatcherConfig(
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="rounded",
        tick_size=0.01,
    )
    assert cfg.apply_slippage_price(10.004, "buy") == pytest.approx(10.01)
    assert cfg.apply_slippage_price(10.004, "sell") == pytest.approx(10.00)
    # 已在最小价位网格上: 不制造额外滑点。
    assert cfg.apply_slippage_price(10.0, "buy") == pytest.approx(10.0)
    assert cfg.apply_slippage_price(10.0, "sell") == pytest.approx(10.0)

    result = _round_trip_result(
        price=10.004,
        commission_pct=0.0,
        stamp_tax_pct=0.0,
        slippage_model="rounded",
        tick_size=0.01,
    )
    trade = result.trades[0]
    assert trade.entry_price == pytest.approx(10.01)
    assert trade.exit_price == pytest.approx(10.0)
    shares = trade.shares
    assert shares == 9_900.0
    expected_slippage = shares * (10.01 - 10.004) + shares * (10.004 - 10.0)
    assert result.stats["total_slippage_cost"] == pytest.approx(expected_slippage, abs=1e-6)
    assert result.stats["cost_conservation_ok"] is True


def test_zero_slippage_all_models_do_not_shift_on_grid_price():
    for model in ("percent", "bps", "ticks"):
        cfg = MatcherConfig(
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_bps=0.0,
            slippage_model=model,
            slippage_ticks=0.0,
        )
        assert cfg.apply_slippage_price(10.0, "buy") == pytest.approx(10.0)
        assert cfg.apply_slippage_price(10.0, "sell") == pytest.approx(10.0)


def test_independent_candidates_matrix_path_gets_attribution():
    panel = _panel(["A"], days=2, price=10.0)
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_independent_candidates(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="close_t",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_bps=100.0,
            slippage_model="bps",
            max_hold_days=1,
        ),
    )
    assert len(result.trades) == 1
    trade = result.trades[0]
    assert trade.entry_price == pytest.approx(10.10)
    assert trade.exit_price == pytest.approx(9.90)
    assert trade.pnl_amount == pytest.approx(-20.0, abs=0.01)
    stats = result.stats
    assert stats["total_slippage_cost"] == pytest.approx(20.0, abs=1e-6)
    assert stats["total_trading_cost"] == pytest.approx(20.0, abs=1e-6)
    assert stats["cost_conservation_ok"] is True


def test_legacy_paths_fail_closed_for_price_level_models():
    panel = _panel(["A"], days=3, price=10.0)
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    cfg = MatcherConfig(slippage_model="bps", slippage_bps=5.0)
    with pytest.raises(ValueError, match="legacy"):
        BacktestEngine(repo=None).simulate_portfolio_legacy(panel, entries, exits, cfg)
    with pytest.raises(ValueError, match="legacy"):
        BacktestEngine(repo=None).simulate_independent_candidates_legacy(panel, entries, exits, cfg)


def test_price_level_slippage_keeps_existing_limit_up_guard():
    panel = _panel(
        ["A"],
        days=3,
        overrides={
            ("A", 1): {
                "open": 11,
                "high": 11,
                "low": 11,
                "close": 11,
                "signal_limit_up": True,
            },
        },
    )
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_portfolio(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="open_t+1",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_model="bps",
            slippage_bps=100.0,
            max_positions=1,
            initial_capital=100_000,
        ),
    )
    assert result.trades == []
    assert result.stats["execution"]["buy_limit_up"] >= 1


# ---------------------------------------------------------------
# 3. API / OpenAPI 契约兼容
# ---------------------------------------------------------------


def test_strategy_request_defaults_and_bounds():
    req = StrategyBacktestRequest(strategy_id="demo")
    assert req.commission_pct == 0.00025
    assert req.stamp_tax_pct == 0.0005
    assert req.slippage_bps == 5.0
    assert req.slippage_model == "percent"
    assert req.slippage_ticks == 0.0
    assert req.tick_size is None

    ok = StrategyBacktestRequest(
        strategy_id="demo",
        slippage_model="ticks",
        slippage_ticks=2,
        tick_size=0.01,
    )
    assert ok.slippage_model == "ticks"
    for bad_kwargs in (
        {"slippage_model": "bogus"},
        {"slippage_ticks": -1},
        {"slippage_ticks": 10_001},
        {"slippage_ticks": float("nan")},
        {"slippage_ticks": float("inf")},
        {"tick_size": 0},
        {"tick_size": -0.01},
        {"tick_size": float("inf")},
        {"slippage_bps": -1},
        {"slippage_bps": float("inf")},
    ):
        with pytest.raises(ValidationError):
            StrategyBacktestRequest(strategy_id="demo", **bad_kwargs)


def test_openapi_schema_exposes_new_fields_with_legacy_defaults():
    schema = StrategyBacktestRequest.model_json_schema()
    props = schema["properties"]
    assert props["slippage_model"]["default"] == "percent"
    assert props["slippage_ticks"]["default"] == 0.0
    assert props["tick_size"]["default"] is None
    assert props["slippage_model"].get("enum") == ["percent", "bps", "ticks", "rounded"]


def test_job_key_distinguishes_slippage_model_params():
    base_args = (
        "s",
        None,
        None,
        None,
        "open_t+1",
        None,
        None,
        0.0002,
        5.0,
        10,
        1.0,
        1e6,
        "equal",
        None,
        None,
        "position",
        5,
    )
    k_default = _make_job_key(*base_args)
    assert _make_job_key(*base_args, slippage_model="bps") != k_default
    assert _make_job_key(*base_args, slippage_ticks=1.0) != k_default
    assert _make_job_key(*base_args, tick_size=0.001) != k_default


def test_stream_query_slippage_validators_reject_bad_values():
    assert _checked_slippage_model("bps") == "bps"
    assert _checked_slippage_ticks(2.0) == 2.0
    assert _checked_tick_size(None) is None
    assert _checked_tick_size(0.001) == 0.001
    for bad in ("bogus", "", "BPS"):
        with pytest.raises(HTTPException):
            _checked_slippage_model(bad)
    for bad in (-1.0, float("nan"), float("inf"), 10_001.0):
        with pytest.raises(HTTPException):
            _checked_slippage_ticks(bad)
    for bad in (0.0, -0.01, float("nan"), float("inf"), 1.01):
        with pytest.raises(HTTPException):
            _checked_tick_size(bad)


def test_opt_backtest_kwargs_carries_slippage_model_fields():
    bt = _opt_backtest_kwargs(
        "open_t+1",
        0.0002,
        None,
        None,
        5.0,
        10,
        1.0,
        1e6,
        "equal",
        "position",
        5,
        slippage_model="ticks",
        slippage_ticks=2.0,
        tick_size=0.001,
    )
    assert bt["slippage_model"] == "ticks"
    assert bt["slippage_ticks"] == 2.0
    assert bt["tick_size"] == 0.001
    for key in ("slippage_model", "slippage_ticks", "tick_size"):
        assert key in _OPT_BT_FIELDS


# ---------------------------------------------------------------
# 4. R2 清零回归: 未平仓成本 / 独立候选复利毛收益 / 失败原因 /
#    涨跌停 clamp / bool 拒收 / 空结果归因字段
# ---------------------------------------------------------------


def _unclosed_portfolio_result(legacy: bool = False):
    panel = _panel(
        ["A"],
        days=3,
        overrides={
            ("A", 2): {
                "open": 9.0,
                "high": 9.0,
                "low": 9.0,
                "close": 9.0,
                "signal_limit_down": True,
            },
        },
    )
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    if legacy:
        cfg = MatcherConfig(
            matching="open_t+1",
            entry_fill="open_t+1",
            exit_fill="close_t",
            commission_pct=0.001,
            stamp_tax_pct=0.0,
            slippage_bps=100.0,
            max_positions=1,
            max_hold_days=1,
            initial_capital=100_000,
        )
        return BacktestEngine(repo=None).simulate_portfolio_legacy(panel, entries, exits, cfg)
    cfg = MatcherConfig(
        matching="open_t+1",
        entry_fill="open_t+1",
        exit_fill="close_t",
        commission_pct=0.001,
        stamp_tax_pct=0.0,
        slippage_model="bps",
        slippage_bps=100.0,
        max_positions=1,
        max_hold_days=1,
        initial_capital=100_000,
    )
    return BacktestEngine(repo=None).simulate_portfolio(panel, entries, exits, cfg)


def test_unclosed_position_costs_are_included_and_reconciled_to_final_equity():
    for legacy in (False, True):
        result = _unclosed_portfolio_result(legacy=legacy)
        stats = result.stats
        assert stats["n_trades"] == 0
        assert stats["total_commission"] > 0
        assert stats["total_slippage_cost"] > 0
        assert stats["total_stamp_duty"] == 0
        assert stats["gross_return"] > stats["net_return"]
        assert stats["cost_conservation_ok"] is True
        assert abs(stats["cost_conservation_error"]) < 1e-6
        assert stats["total_trading_cost"] == pytest.approx(
            stats["total_commission"] + stats["total_slippage_cost"] + stats["total_stamp_duty"],
            abs=1e-9,
        )
        expected_final_equity = 89_122.0 if legacy else 89_121.02
        assert stats["final_equity"] == pytest.approx(expected_final_equity, abs=0.02)
        assert stats["gross_return"] - stats["net_return"] == pytest.approx(
            stats["cost_drag_pct"], abs=1e-12
        )


def test_independent_candidate_flat_ten_roundtrips_compound_gross_zero():
    # 10 笔连续 1 日平盘交易（开收均 10.0, bps=50）：真实毛收益必须为 0。
    panel = _panel(["A"], days=11, price=10.0)
    entries = _mask(panel, {("A", i) for i in range(10)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_independent_candidates(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="close_t",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_bps=50.0,
            slippage_model="bps",
            max_hold_days=1,
        ),
    )
    assert len(result.trades) == 10
    stats = result.stats
    assert stats["gross_return"] == pytest.approx(0.0, abs=1e-12)
    assert stats["gross_return"] - stats["net_return"] == pytest.approx(
        stats["cost_drag_pct"], abs=1e-12
    )
    assert stats["net_return"] < 0
    assert stats["cost_conservation_ok"] is True
    assert abs(stats["cost_conservation_error"]) < 1e-6
    # 金额维度仍守恒: 每笔成本合计 = total_slippage_cost（本例佣金/印花为 0）。
    assert stats["total_trading_cost"] == pytest.approx(stats["total_slippage_cost"])


def test_legacy_independent_candidate_flat_compound_gross_zero():
    panel = _panel(["A"], days=11, price=10.0)
    entries = _mask(panel, {("A", i) for i in range(10)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_independent_candidates_legacy(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="close_t",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_bps=50.0,
            max_hold_days=1,
        ),
    )
    assert len(result.trades) == 10
    stats = result.stats
    assert stats["gross_return"] == pytest.approx(0.0, abs=1e-12)
    assert stats["gross_return"] - stats["net_return"] == pytest.approx(
        stats["cost_drag_pct"], abs=1e-12
    )
    assert stats["cost_conservation_ok"] is True


def test_sell_invalid_price_does_not_increment_sell_volume_limit():
    panel = _panel(["A"], days=3, price=10.0)
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_portfolio(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="open_t+1",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_model="bps",
            slippage_bps=10_000.0,
            max_positions=1,
            max_hold_days=1,
            initial_capital=100_000,
            volume_limit=None,
        ),
    )
    assert result.stats["execution"]["sell_invalid_price"] > 0
    assert result.stats["execution"]["sell_volume_limit"] == 0


def test_price_level_slippage_clamps_to_limit_up_and_limit_down():
    # 前收 10.00, 次日开盘 10.95, bps=200 → 买价 10.95*1.02=11.169 被 clamp 至涨停 11.00。
    panel = _panel(
        ["A"],
        days=3,
        overrides={
            ("A", 1): {"open": 10.95, "high": 11.0, "low": 10.95, "close": 10.98},
            ("A", 2): {"open": 10.98, "high": 10.98, "low": 10.98, "close": 10.98},
        },
    )
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    result = BacktestEngine(repo=None).simulate_portfolio(
        panel,
        entries,
        exits,
        MatcherConfig(
            matching="open_t+1",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_model="bps",
            slippage_bps=200.0,
            max_positions=1,
            max_hold_days=1,
            initial_capital=100_000,
        ),
    )
    assert len(result.trades) == 1
    trade = result.trades[0]
    assert trade.entry_price == pytest.approx(11.00)
    assert result.stats["cost_conservation_ok"] is True
    assert result.stats["total_slippage_cost"] > 0

    # 前收 10.00, 次日开盘 9.05, bps=200 → 卖价 9.05*0.98=8.869 被 clamp 至跌停 9.00。
    panel_down = _panel(
        ["A"],
        days=3,
        overrides={
            ("A", 1): {"open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0},
            ("A", 2): {"open": 9.05, "high": 9.05, "low": 9.05, "close": 9.05},
        },
    )
    entries_down = _mask(panel_down, {("A", 0)})
    exits_down = _mask(panel_down, set())
    result_down = BacktestEngine(repo=None).simulate_portfolio(
        panel_down,
        entries_down,
        exits_down,
        MatcherConfig(
            matching="open_t+1",
            commission_pct=0.0,
            stamp_tax_pct=0.0,
            slippage_model="bps",
            slippage_bps=200.0,
            max_positions=1,
            max_hold_days=1,
            initial_capital=100_000,
        ),
    )
    assert len(result_down.trades) == 1
    assert result_down.trades[0].exit_price == pytest.approx(9.00)
    assert result_down.stats["cost_conservation_ok"] is True
    assert result_down.stats["total_slippage_cost"] > 0


@pytest.mark.parametrize(
    "field",
    [
        "fees_pct",
        "commission_pct",
        "stamp_tax_pct",
        "slippage_bps",
        "slippage_ticks",
        "tick_size",
    ],
)
def test_matcher_config_rejects_bool_cost_fields(field):
    with pytest.raises(ValueError):
        MatcherConfig(**{field: True})


def test_empty_result_includes_zero_cost_attribution_fields():
    stats = BacktestEngine._empty_result().stats
    assert stats["error"] == "no data or no signals"
    assert stats["gross_return"] == 0.0
    assert stats["net_return"] == 0.0
    assert stats["total_commission"] == 0.0
    assert stats["total_stamp_duty"] == 0.0
    assert stats["total_slippage_cost"] == 0.0
    assert stats["total_trading_cost"] == 0.0
    assert stats["cost_drag_pct"] == 0.0
    assert stats["cost_conservation_ok"] is True
    assert stats["cost_conservation_error"] == 0.0


def test_portfolio_gross_return_uses_unrounded_account_base():
    """P3-a: 组合 gross_return 必须等于 gross_pnl/initial_capital，无 4 位舍入尾差。"""
    for legacy in (False, True):
        stats = _unclosed_portfolio_result(legacy=legacy).stats
        expected_gross_pnl = -9_800.0  # 9,800 股 × (期末 9.00 - 参考 10.00)
        expected_net_pnl = stats["final_equity"] - 100_000.0
        assert stats["gross_return"] == pytest.approx(expected_gross_pnl / 100_000.0, abs=1e-12)
        assert stats["net_return"] == pytest.approx(expected_net_pnl / 100_000.0, abs=1e-12)
        assert stats["net_return"] == pytest.approx(
            stats["gross_return"] - stats["cost_drag_pct"], abs=1e-12
        )
        # 不得出现 net_return 先四舍五入再叠 cost_drag 的约 1e-5 尾差。
        assert abs(stats["gross_return"] - (-0.0980)) < 1e-12
        assert stats["cost_conservation_ok"] is True
        assert abs(stats["cost_conservation_error"]) < 1e-6


def _partial_exit_result(legacy: bool):
    """第 1 日买入 9,900 股；第 2 日因成交量上限部分卖出 200 股；
    第 3 日末日一字跌停无法继续卖出，剩余 9,700 股留到期末未平仓。
    """
    panel = _panel(
        ["A"],
        days=4,
        overrides={
            ("A", 2): {"volume": 4},
            ("A", 3): {
                "open": 9.0,
                "high": 9.0,
                "low": 9.0,
                "close": 9.0,
                "signal_limit_down": True,
            },
        },
    )
    entries = _mask(panel, {("A", 0)})
    exits = _mask(panel, set())
    cfg = MatcherConfig(
        matching="open_t+1",
        entry_fill="open_t+1",
        exit_fill="close_t",
        commission_pct=0.001,
        stamp_tax_pct=0.001,
        slippage_bps=50.0,
        max_positions=1,
        max_hold_days=1,
        initial_capital=100_000,
        volume_limit=0.5,
    )
    if legacy:
        return BacktestEngine(repo=None).simulate_portfolio_legacy(panel, entries, exits, cfg)
    return BacktestEngine(repo=None).simulate_portfolio(panel, entries, exits, cfg)


def test_partial_exit_remaining_position_open_at_end_attribution():
    """分批卖出 + 剩余持仓留到期末：逐项精确手算归因与 final_equity 守恒。"""
    for legacy in (False, True):
        result = _partial_exit_result(legacy=legacy)
        stats = result.stats
        assert stats["n_trades"] == 0  # 未全部卖出，不产生完整 TradeRecord
        # 买入 9,900 股 @10（买成本 0.6%=佣金0.1%+滑点0.5%）；
        # 第2日部分卖出 200 股 @10（卖成本 0.7%=佣金0.1%+印花0.1%+滑点0.5%）；
        # 剩余 9,700 股按末日 last_close=9.0 计浮动。
        assert stats["total_commission"] == pytest.approx(101.0, abs=1e-9)
        assert stats["total_stamp_duty"] == pytest.approx(2.0, abs=1e-9)
        assert stats["total_slippage_cost"] == pytest.approx(505.0, abs=1e-9)
        assert stats["total_trading_cost"] == pytest.approx(608.0, abs=1e-9)
        assert stats["gross_return"] == pytest.approx(-0.097, abs=1e-12)
        assert stats["net_return"] == pytest.approx(-0.10308, abs=1e-12)
        assert stats["cost_drag_pct"] == pytest.approx(0.00608, abs=1e-12)
        assert stats["gross_return"] - stats["net_return"] == pytest.approx(
            stats["cost_drag_pct"], abs=1e-12
        )
        assert stats["final_equity"] == pytest.approx(89_692.0, abs=0.01)
        assert stats["final_equity"] == pytest.approx(100_000 * (1 + stats["net_return"]), abs=1e-6)
        assert stats["cost_conservation_ok"] is True
        assert abs(stats["cost_conservation_error"]) < 1e-6
