"""Item 97 PR-1 / Item 99 B2-Main1 · Commit 1C：strict_pit 严格模式与缓存隔离对抗性回归。

覆盖:
- strict_pit 逐格有效性过滤（缺列 / 全空 / 非有限值一律不放行，不静默回退 display_compat）；
- strict_pit float_cap / market_cap 用 raw_close × 当时可见 PIT 股本（禁用复权 close）；
- 截断短窗 vs 追加未来行长窗：早期可见值 / 有效掩码 / 入池 / 排名不被未来公告改写；
- 冷/暖缓存与模式切换：display_compat ↔ strict_pit 缓存与内存计算缓存 0 串缓存；
- pipeline strict 换手率不从旧 enriched 缓存 coalesce；enriched turnover_rate 不被信任；
- 未启用字段与非股票标的保持原约定不误伤；
- 入口拒绝（内存矩阵 / 非矩阵回测 / API 非法模式）；
- float32 阈值邻域对账（只对账，不改 dtype）。
"""
from __future__ import annotations

from datetime import date

import numpy as np
import polars as pl
import pytest
from pydantic import ValidationError

from app.api.backtest import (
    StrategyBacktestRequest,
    _checked_share_asof_mode,
    _make_job_key,
)
from app.backtest.matrix import (
    MarketDataMatrix,
    MatrixComputeCache,
    _apply_bound_strict,
    _build_basic_filter_mask_uncached,
    build_basic_filter_mask,
    build_market_data_matrix,
    load_market_data_matrix_from_parquet,
    normalize_share_asof_mode,
)
from app.backtest.strategy import (
    StrategyBacktestConfig,
    StrategyBacktestService,
    StrategyDependencyResolver,
    _basic_filter_for_asset,
)
from app.indicators import pipeline
from app.share_capital import apply_historical_float_shares
from app.strategy.engine import StrategyEngine


def _market(
    close: list,
    *,
    raw_close: list | None = None,
    total_shares: list | None = None,
    float_shares: list | None = None,
    turnover_rate: list | None = None,
    amount: list | None = None,
    symbols: tuple[str, ...] | None = None,
    share_asof_mode: str = "display_compat",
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
        ("amount", amount),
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
        share_asof_mode=share_asof_mode,
    )


def _write_panel(
    root,
    days: list[date],
    *,
    symbols: tuple[str, ...] = ("000001.SZ",),
    close: float = 10.0,
    raw_close: float = 10.0,
) -> None:
    for current in days:
        partition = root / f"date={current.isoformat()}"
        partition.mkdir(parents=True, exist_ok=True)
        pl.DataFrame({
            "symbol": list(symbols),
            "date": [current] * len(symbols),
            "open": [close] * len(symbols),
            "high": [close] * len(symbols),
            "low": [close] * len(symbols),
            "close": [close] * len(symbols),
            "raw_close": [raw_close] * len(symbols),
            "volume": [1000.0] * len(symbols),
        }).write_parquet(partition / "part.parquet")


def _write_shares(data_dir, rows: dict[str, list]) -> None:
    path = data_dir / "financials" / "shares" / "part.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(rows).write_parquet(path)


def _instruments(symbols: tuple[str, ...] = ("000001.SZ",), shares: float = 999.0) -> pl.DataFrame:
    return pl.DataFrame({
        "symbol": list(symbols),
        "name": [f"标的{i}" for i in range(len(symbols))],
        "total_shares": [shares] * len(symbols),
        "float_shares": [shares] * len(symbols),
    })


# ---------------------------------------------------------------------------
# 1. strict_pit 逐格有效性过滤：缺列 / 全空 / 非有限值禁放行
# ---------------------------------------------------------------------------
def test_strict_missing_column_or_shape_never_passes() -> None:
    nan = float("nan")
    # 缺 float_shares 列: strict 必须全部拒绝; display_compat 维持既有跳过语义。
    market = _market(close=[[10.0], [10.0]], raw_close=[[10.0], [10.0]])
    strict_market = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        share_asof_mode="strict_pit",
    )
    cfg = {"enabled": True, "float_cap_min": 800}
    assert _build_basic_filter_mask_uncached(market, cfg).tolist() == [[True], [True]]
    assert _build_basic_filter_mask_uncached(strict_market, cfg).tolist() == [[False], [False]]

    # 全空 / 非有限值一律不得放行: 逐格过滤, 仅非有限的那一格被拒
    for bad, expected in (
        ([[nan], [nan]], [False, False]),
        ([[np.inf], [np.inf]], [False, False]),
        ([[-np.inf], [-np.inf]], [False, False]),
        ([[np.inf], [100.0]], [False, True]),
        ([[-np.inf], [100.0]], [False, True]),
        ([[np.nan], [100.0]], [False, True]),
        ([[np.nan], [np.nan]], [False, False]),
    ):
        m = _market(
            close=[[10.0], [10.0]],
            raw_close=[[10.0], [10.0]],
            float_shares=bad,
            share_asof_mode="strict_pit",
        )
        mask = _build_basic_filter_mask_uncached(m, cfg)
        assert mask[:, 0].tolist() == expected, f"strict 不得放行非有限值 {bad}"

    # strict 缺 raw_close: float_cap 不得回退复权 close
    no_raw = _market(
        close=[[10.0], [10.0]],
        float_shares=[[100.0], [100.0]],
        share_asof_mode="strict_pit",
    )
    assert _build_basic_filter_mask_uncached(no_raw, cfg).tolist() == [[False], [False]]


def test_strict_all_enabled_bounds_are_per_cell_and_unenabled_are_untouched() -> None:
    nan = float("nan")
    # 未启用字段 (total_shares/amount/turnover 全空) 不影响已启用 price 过滤
    m = _market(
        close=[[10.0], [3.0]],
        raw_close=[[10.0], [3.0]],
        total_shares=[[nan], [nan]],
        float_shares=[[nan], [nan]],
        amount=[[nan], [nan]],
        turnover_rate=[[nan], [nan]],
        share_asof_mode="strict_pit",
    )
    mask = _build_basic_filter_mask_uncached(m, {"enabled": True, "price_min": 5.0})
    assert mask[:, 0].tolist() == [True, False]

    # 启用 amount 后, 非有限 amount 的那一格被拒
    amount_m = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        amount=[[1_000.0], [nan]],
        share_asof_mode="strict_pit",
    )
    amask = _build_basic_filter_mask_uncached(amount_m, {"enabled": True, "amount_min": 100})
    assert amask[:, 0].tolist() == [True, False]

    # turnover 由 float_shares 重算, 非有限 turnover 不得放行
    turnover_m = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        turnover_rate=[[1.0], [nan]],
        share_asof_mode="strict_pit",
    )
    tmask = _build_basic_filter_mask_uncached(turnover_m, {"enabled": True, "turnover_min": 0.01})
    assert tmask[:, 0].tolist() == [True, False]


def test_strict_no_whole_block_any_inversion_short_vs_appended() -> None:
    nan = float("nan")
    short = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        total_shares=[[nan], [nan]],
        share_asof_mode="strict_pit",
    )
    short_mask = _build_basic_filter_mask_uncached(
        short, {"enabled": True, "market_cap_min": 5000}
    )
    assert short_mask.tolist() == [[False], [False]]

    appended = _market(
        close=[[10.0], [10.0], [10.0]],
        raw_close=[[10.0], [10.0], [10.0]],
        total_shares=[[nan], [nan], [100.0]],
        share_asof_mode="strict_pit",
    )
    appended_mask = _build_basic_filter_mask_uncached(
        appended, {"enabled": True, "market_cap_min": 5000}
    )
    # 早期缺失格保持 False, 不因追加未来行翻转；只有第三行有效 (10*100=1000 < 5000 也为 False)
    assert appended_mask.tolist() == [[False], [False], [False]]

    enough = _market(
        close=[[10.0], [10.0], [10.0]],
        raw_close=[[10.0], [10.0], [10.0]],
        total_shares=[[nan], [nan], [1000.0]],
        share_asof_mode="strict_pit",
    )
    assert _build_basic_filter_mask_uncached(
        enough, {"enabled": True, "market_cap_min": 5000}
    ).tolist() == [[False], [False], [True]]


# ---------------------------------------------------------------------------
# 2. strict float_cap 用 raw_close × PIT float_shares（只改复权 close 不翻边）
# ---------------------------------------------------------------------------
def test_strict_float_cap_is_invariant_to_adjusted_close() -> None:
    cfg = {"enabled": True, "float_cap_min": 800}
    # 固定 raw_close=10, float_shares=100, 下限 800 -> 两日都应入选, 与复权 close 无关
    for close in ([[2.5], [10.0]], [[10.0], [2.5]], [[2.5], [2.5]]):
        m = _market(
            close=close,
            raw_close=[[10.0], [10.0]],
            float_shares=[[100.0], [100.0]],
            share_asof_mode="strict_pit",
        )
        assert _build_basic_filter_mask_uncached(m, cfg).tolist() == [[True], [True]]

    # 原始价本身不够下限 -> 拒绝, 即使复权 close 很大
    low = _market(
        close=[[10.0], [10.0]],
        raw_close=[[7.9], [10.0]],
        float_shares=[[100.0], [100.0]],
        share_asof_mode="strict_pit",
    )
    assert _build_basic_filter_mask_uncached(low, cfg).tolist() == [[False], [True]]

    # raw_close_synthesized=True 视作无真实原始价 -> strict 全拒
    synth = _market(
        close=[[2.5], [10.0]],
        raw_close=[[2.5], [10.0]],
        float_shares=[[100.0], [100.0]],
        share_asof_mode="strict_pit",
    )
    object.__setattr__(synth, "raw_close_synthesized", True)
    assert _build_basic_filter_mask_uncached(synth, cfg).tolist() == [[False], [False]]


# ---------------------------------------------------------------------------
# 3. PIT 边界: 首条公告前不回填、迟到旧期不覆盖、未来极端报告不影响早期
# ---------------------------------------------------------------------------
def test_strict_loader_pre_announce_is_nan_and_display_compat_unchanged(tmp_path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 12), date(2024, 4, 15)]
    _write_panel(root, days)
    instruments = _instruments(shares=999.0)
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [100.0],
        "float_shares": [80.0],
    })
    strict = load_market_data_matrix_from_parquet(
        root, days[0], days[-1],
        field_columns={"raw_close", "total_shares", "float_shares"},
        instruments=instruments,
        cache_root=tmp_path / "cache_strict",
        share_asof_mode="strict_pit",
    )
    assert strict.share_asof_mode == "strict_pit"
    np.testing.assert_allclose(
        strict.field("total_shares")[:, 0], [np.nan, 100.0], equal_nan=True
    )
    np.testing.assert_allclose(
        strict.field("float_shares")[:, 0], [np.nan, 80.0], equal_nan=True
    )

    # display_compat 维持旧兼容语义: 首条公告前回填最早已知值 (total) / 当前维表 (float)
    display = load_market_data_matrix_from_parquet(
        root, days[0], days[-1],
        field_columns={"raw_close", "total_shares", "float_shares"},
        instruments=instruments,
        cache_root=tmp_path / "cache_display",
        share_asof_mode="display_compat",
    )
    assert display.share_asof_mode == "display_compat"
    assert display.field("total_shares")[:, 0].tolist() == [100.0, 100.0]
    assert display.field("float_shares")[:, 0].tolist() == [999.0, 999.0]

    # 首条公告前 strict 的 float_cap 不得放行
    mask = _build_basic_filter_mask_uncached(
        strict, {"enabled": True, "float_cap_min": 800}
    )
    assert mask[:, 0].tolist() == [False, True]


def test_strict_late_old_period_does_not_regress_newer_period(tmp_path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 15), date(2024, 4, 16), date(2024, 4, 17)]
    _write_panel(root, days)
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ", "000001.SZ"],
        "period_end": [date(2024, 3, 31), date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 16)],
        "total_shares": [100.0, 80.0],
        "float_shares": [60.0, 50.0],
    })
    strict = load_market_data_matrix_from_parquet(
        root, days[0], days[-1],
        field_columns={"raw_close", "total_shares", "float_shares"},
        instruments=_instruments(),
        cache_root=tmp_path / "cache_late",
        share_asof_mode="strict_pit",
    )
    assert strict.field("total_shares")[:, 0].tolist() == [100.0, 100.0, 100.0]
    assert strict.field("float_shares")[:, 0].tolist() == [60.0, 60.0, 60.0]


def test_strict_truncated_short_window_equals_long_appended_window(tmp_path) -> None:
    """截断短窗 vs 追加未来行长窗: 早期值 / 掩码 / 入池 / 排名完全一致。"""
    early_days = [date(2024, 4, 12), date(2024, 4, 15), date(2024, 4, 16)]
    extended_days = [*early_days, date(2024, 4, 17), date(2024, 4, 18)]
    rows = {
        "symbol": ["000001.SZ", "000001.SZ", "600000.SH", "600000.SH"],
        "period_end": [date(2023, 12, 31), date(2024, 3, 31), date(2023, 12, 31), date(2024, 3, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 17), date(2024, 4, 15), date(2024, 4, 18)],
        "total_shares": [100.0, 9999.0, 200.0, 8888.0],
        "float_shares": [80.0, 7777.0, 150.0, 6666.0],
    }
    symbols = ("000001.SZ", "600000.SH")
    cfg = {"enabled": True, "market_cap_min": 1500, "float_cap_min": 900}

    results = {}
    for tag, days in (("short", early_days), ("long", extended_days)):
        base_root = tmp_path / f"panel_{tag}"
        root = base_root / "kline_daily_enriched"
        _write_panel(root, days, symbols=symbols)
        _write_shares(base_root, rows)
        results[tag] = load_market_data_matrix_from_parquet(
            root, days[0], days[-1],
            field_columns={"raw_close", "total_shares", "float_shares"},
            instruments=_instruments(symbols=symbols),
            cache_root=tmp_path / f"cache_{tag}",
            share_asof_mode="strict_pit",
        )

    short, long = results["short"], results["long"]
    n = len(early_days)
    for field in ("total_shares", "float_shares"):
        np.testing.assert_allclose(
            short.field(field), long.field(field)[:n, :], equal_nan=True
        )
    short_mask = _build_basic_filter_mask_uncached(short, cfg)
    long_mask = _build_basic_filter_mask_uncached(long, cfg)
    assert (short_mask == long_mask[:n, :]).all()

    # 入池与排名（按原始市值 raw_close * total_shares 降序）一致
    for t in range(n):
        pool_short = [s for j, s in enumerate(symbols) if short_mask[t, j]]
        pool_long = [s for j, s in enumerate(symbols) if long_mask[t, j]]
        assert pool_short == pool_long
        caps_short = sorted(
            (float(short.fields["raw_close"][t, j] * short.fields["total_shares"][t, j]), s)
            for j, s in enumerate(symbols) if short_mask[t, j]
        )
        caps_long = sorted(
            (float(long.fields["raw_close"][t, j] * long.fields["total_shares"][t, j]), s)
            for j, s in enumerate(symbols) if long_mask[t, j]
        )
        assert caps_short == caps_long


def test_strict_future_extreme_report_does_not_fill_missing_mask_pool_or_rank(tmp_path) -> None:
    """FinRL 负例: 未来极端财报不改早期缺失填补、有效掩码、入池与排名。"""
    symbols = ("000001.SZ", "600000.SH")
    early_days = [date(2024, 4, 12), date(2024, 4, 15)]
    extended_days = [*early_days, date(2024, 4, 16), date(2024, 4, 17)]
    cfg = {"enabled": True, "market_cap_min": 500}

    def load(tag: str, days: list[date], future_shares: float, announce: date):
        base_root = tmp_path / f"panel_{tag}"
        root = base_root / "kline_daily_enriched"
        _write_panel(root, days, symbols=symbols)
        _write_shares(base_root, {
            "symbol": ["000001.SZ", "600000.SH"],
            "period_end": [date(2023, 12, 31), date(2023, 12, 31)],
            "announce_date": [date(2024, 4, 15), announce],
            "total_shares": [100.0, future_shares],
            "float_shares": [100.0, future_shares],
        })
        return load_market_data_matrix_from_parquet(
            root, days[0], days[-1],
            field_columns={"raw_close", "total_shares", "float_shares"},
            instruments=_instruments(symbols=symbols),
            cache_root=tmp_path / f"cache_{tag}",
            share_asof_mode="strict_pit",
        )

    base = load("base", early_days, future_shares=100.0, announce=date(2024, 4, 17))
    extreme = load(
        "extreme", extended_days, future_shares=1e9, announce=date(2024, 4, 17)
    )
    n = len(early_days)
    # 1) 早期缺失值保持 NaN, 不被未来极端值填补
    np.testing.assert_allclose(
        base.field("total_shares"), extreme.field("total_shares")[:n, :], equal_nan=True
    )
    assert np.isnan(extreme.field("total_shares")[0, 1])
    # 2) 有效掩码一致
    base_mask = _build_basic_filter_mask_uncached(base, cfg)
    extreme_mask = _build_basic_filter_mask_uncached(extreme, cfg)
    assert (base_mask == extreme_mask[:n, :]).all()
    # 04-12 两只均未公告 -> 无可见股本, 逐格禁用 (不是整块放行); 04-15 仅 000001 可见
    assert base_mask.tolist() == [[False, False], [True, False]]
    # 3) 入池一致
    for t in range(n):
        assert [s for j, s in enumerate(symbols) if base_mask[t, j]] == [
            s for j, s in enumerate(symbols) if extreme_mask[t, j]
        ]
    # 4) 早期排名（有效市值降序）完全一致
    def _rank(tag_market, t):
        mask = _build_basic_filter_mask_uncached(tag_market, cfg)
        items = [
            (float(tag_market.fields["raw_close"][t, j] * tag_market.fields["total_shares"][t, j]), symbols[j])
            for j in range(len(symbols)) if mask[t, j]
        ]
        return sorted(items, reverse=True)

    for t in range(n):
        assert _rank(base, t) == _rank(extreme, t)


# ---------------------------------------------------------------------------
# 4. 冷/暖缓存与模式切换隔离（0 串缓存）
# ---------------------------------------------------------------------------
def test_disk_cache_mode_switch_isolation_and_warm_hits(tmp_path) -> None:
    root = tmp_path / "kline_daily_enriched"
    days = [date(2024, 4, 12), date(2024, 4, 15)]
    _write_panel(root, days)
    _write_shares(tmp_path, {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "total_shares": [100.0],
        "float_shares": [80.0],
    })
    cache_root = tmp_path / "cache_mode"
    kw = dict(
        field_columns={"raw_close", "total_shares", "float_shares"},
        instruments=_instruments(),
        cache_root=cache_root,
    )

    # 冷缓存 display_compat
    d1 = load_market_data_matrix_from_parquet(root, days[0], days[-1], **kw)
    assert d1.cache_status == "built"
    assert d1.share_asof_mode == "display_compat"
    # 模式切换: 必须重算, 不能命中 display 旧缓存
    s1 = load_market_data_matrix_from_parquet(
        root, days[0], days[-1], share_asof_mode="strict_pit", **kw
    )
    assert s1.cache_status == "built"
    assert s1.share_asof_mode == "strict_pit"
    np.testing.assert_allclose(
        s1.field("total_shares")[:, 0], [np.nan, 100.0], equal_nan=True
    )
    # 暖缓存: 同模式再读 exact
    s2 = load_market_data_matrix_from_parquet(
        root, days[0], days[-1], share_asof_mode="strict_pit", **kw
    )
    assert s2.cache_status == "exact"
    assert s2.share_asof_mode == "strict_pit"
    np.testing.assert_allclose(
        s2.field("total_shares")[:, 0], [np.nan, 100.0], equal_nan=True
    )
    d2 = load_market_data_matrix_from_parquet(root, days[0], days[-1], **kw)
    assert d2.cache_status == "exact"
    assert d2.field("float_shares")[:, 0].tolist() == [999.0, 999.0]

    # 两种模式缓存文件互不相同
    assert d1.cache_path is not None and s1.cache_path is not None
    assert d1.cache_path != s1.cache_path


def test_warm_in_memory_mask_cache_isolated_by_share_asof_mode() -> None:
    cache = MatrixComputeCache(max_bytes=4 * 1024 * 1024)
    # close 复权 2.5/10, raw_close 10, float_shares 100 -> display [False, True], strict [True, True]
    m = _market(
        close=[[2.5], [10.0]],
        raw_close=[[10.0], [10.0]],
        float_shares=[[100.0], [100.0]],
        share_asof_mode="display_compat",
    )
    cfg = {"enabled": True, "float_cap_min": 800}
    with cache.activate(m):
        display_mask = build_basic_filter_mask(m, cfg)
    assert display_mask.tolist() == [[False], [True]]

    # 同一 market 对象切换模式标记: 缓存的 market_token 相同, 但模式 token 必须隔离
    object.__setattr__(m, "share_asof_mode", "strict_pit")
    with cache.activate(m):
        strict_mask = build_basic_filter_mask(m, cfg)
    assert strict_mask.tolist() == [[True], [True]]
    stats = cache.snapshot()
    assert stats["misses"] == 2
    assert stats["hits"] == 0

    # strict 暖命中
    with cache.activate(m):
        again = build_basic_filter_mask(m, cfg)
    assert again.tolist() == [[True], [True]]
    assert cache.snapshot()["hits"] == 1


# ---------------------------------------------------------------------------
# 5. pipeline strict 换手率: 不 coalesce 旧 enriched 缓存列, 不回退当前维表
# ---------------------------------------------------------------------------
def test_strict_pipeline_turnover_does_not_coalesce_stale_enriched_column() -> None:
    bars = pl.DataFrame({
        "symbol": ["600000.SH", "600000.SH"],
        "date": [date(2024, 4, 12), date(2024, 4, 15)],
        "volume": [10_000.0, 10_000.0],
        "turnover_rate": [555.0, 555.0],  # 无来源旧 enriched 缓存列
    })
    instruments = pl.DataFrame({
        "symbol": ["600000.SH"],
        "name": ["浦发银行"],
        # 当前维表股本 (用于验证 strict 不把旧 enriched 换手率缓存列 coalesce 进来)
        "float_shares": [0.0],
    })
    shares = pl.DataFrame({
        "symbol": ["600000.SH"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "float_shares": [100_000_000.0],
    })
    strict = pipeline.compute_limit_signals(
        bars,
        instruments,
        needed={"turnover_rate"},
        historical_shares=shares,
        share_asof_mode="strict_pit",
    )
    # 04-12 早于公告无 PIT 股本 -> 不得用旧 enriched 555 填充; 04-15 用 100e6 重算
    vals = strict["turnover_rate"].to_list()
    assert vals[0] is None
    assert vals[1] == pytest.approx(10_000.0 * 10_000.0 / 100_000_000.0)

    display = pipeline.compute_limit_signals(
        bars,
        instruments,
        needed={"turnover_rate"},
        historical_shares=shares,
    )
    assert display["turnover_rate"].to_list()[0] == pytest.approx(555.0)

    # 非法模式显式报错
    with pytest.raises(ValueError, match="share_asof_mode"):
        pipeline.compute_limit_signals(
            bars, instruments, needed={"turnover_rate"},
            historical_shares=shares, share_asof_mode="bogus",
        )


def test_strict_pipeline_turnover_without_volume_clears_stale_column() -> None:
    """P2-1: strict_pit 下输入已有旧 turnover_rate 但缺 volume 时不得原样保留旧值。"""
    bars = pl.DataFrame({
        "symbol": ["600000.SH", "600000.SH"],
        "date": [date(2024, 4, 12), date(2024, 4, 15)],
        "turnover_rate": [88.8, 88.8],
    })
    instruments = pl.DataFrame({
        "symbol": ["600000.SH"],
        "name": ["浦发银行"],
        "float_shares": [100_000_000.0],
    })
    shares = pl.DataFrame({
        "symbol": ["600000.SH"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
        "float_shares": [100_000_000.0],
    })
    strict = pipeline.compute_limit_signals(
        bars,
        instruments,
        needed={"turnover_rate"},
        historical_shares=shares,
        share_asof_mode="strict_pit",
    )
    assert strict["turnover_rate"].to_list() == [None, None]
    assert strict["turnover_rate"].dtype == pl.Float64

    display = pipeline.compute_limit_signals(
        bars,
        instruments,
        needed={"turnover_rate"},
        historical_shares=shares,
    )
    assert display["turnover_rate"].to_list() == pytest.approx([88.8, 88.8])


def test_strict_apply_historical_float_shares_rejects_missing_schema() -> None:
    rows = pl.DataFrame({
        "symbol": ["600000.SH"],
        "date": [date(2024, 4, 12)],
        "float_shares": [0.0],
        "volume": [1.0],
    })
    no_announce = pl.DataFrame({
        "symbol": ["600000.SH"],
        "period_end": [date(2023, 12, 31)],
        "float_shares": [100.0],
    })
    with pytest.raises(ValueError, match="announce_date"):
        apply_historical_float_shares(rows, no_announce, today=date(2024, 4, 16), strict=True)
    # display_compat 维持兼容: 缺 announce_date 无序回退
    compat = apply_historical_float_shares(
        rows, no_announce, today=date(2024, 4, 16), strict=False
    )
    assert "float_shares" in compat.columns

    no_rows_col = rows.drop("float_shares")
    with pytest.raises(ValueError, match="float_shares"):
        apply_historical_float_shares(
            no_rows_col,
            pl.DataFrame({
                "symbol": ["600000.SH"],
                "period_end": [date(2023, 12, 31)],
                "announce_date": [date(2024, 4, 15)],
                "float_shares": [100.0],
            }),
            today=date(2024, 4, 16),
            strict=True,
        )


# ---------------------------------------------------------------------------
# 6. Polars 基础过滤表达式 strict: 缺列报错 / 非有限值拒绝 / 未启用与 ETF 不误伤
# ---------------------------------------------------------------------------
def _panel() -> pl.DataFrame:
    return pl.DataFrame({
        "date": [date(2024, 4, 12), date(2024, 4, 15), date(2024, 4, 16)],
        "symbol": ["000001.SZ"] * 3,
        "close": [2.5, 10.0, 10.0],
        "raw_close": [10.0, 10.0, 10.0],
        "total_shares": [100.0, 100.0, float("nan")],
        "float_shares": [100.0, float("inf"), float("nan")],
        "amount": [2000.0, 2000.0, 2000.0],
        "turnover_rate": [1.0, 1.0, 1.0],
    })


def test_polars_strict_basic_filter_expr_fails_closed_and_never_fallback() -> None:
    df = _panel()
    # float_cap 用 raw_close × float_shares, 只放行有限且达标的格
    expr = StrategyEngine._basic_filter_expr(
        df, {"float_cap_min": 800}, share_asof_mode="strict_pit"
    )
    assert expr is not None
    out = df.select(expr.alias("ok"))["ok"].to_list()
    assert out == [True, False, False]

    # 缺列: strict 必须显式报错, 不静默回退 display_compat
    missing = df.drop("float_shares")
    with pytest.raises(ValueError, match="strict_pit 基础过滤缺少列 float_shares"):
        StrategyEngine._basic_filter_expr(
            missing, {"float_cap_min": 800}, share_asof_mode="strict_pit"
        )
    with pytest.raises(ValueError, match="strict_pit 基础过滤缺少列 raw_close"):
        StrategyEngine._basic_filter_expr(
            df.drop("raw_close"), {"market_cap_min": 800}, share_asof_mode="strict_pit"
        )
    with pytest.raises(ValueError, match="strict_pit 基础过滤缺少列 amount"):
        StrategyEngine._basic_filter_expr(
            df.drop("amount"), {"amount_min": 1}, share_asof_mode="strict_pit"
        )
    with pytest.raises(ValueError, match="strict_pit 基础过滤缺少列 turnover_rate"):
        StrategyEngine._basic_filter_expr(
            df.drop("turnover_rate"), {"turnover_min": 0.01}, share_asof_mode="strict_pit"
        )

    # display_compat 维持旧语义: 缺列静默跳过, 返回 None / 不报错
    assert StrategyEngine._basic_filter_expr(
        missing, {"float_cap_min": 800}, share_asof_mode="display_compat"
    ) is None
    display_out = df.select(
        StrategyEngine._basic_filter_expr(
            df, {"float_cap_min": 800}, share_asof_mode="display_compat"
        ).alias("ok")
    )["ok"].to_list()
    # display_compat 维持旧语义: Polars 中 NaN >= 阈值 为 True (既有行为, 不收紧)
    assert display_out == [False, True, True]

    # 无任何启用过滤键时返回 None (不构造多余表达式)
    unenabled = StrategyEngine._basic_filter_expr(
        df.drop("float_shares", "total_shares", "raw_close", "amount", "turnover_rate"),
        {"enabled": True},
        share_asof_mode="strict_pit",
    )
    assert unenabled is None

    # strict price 对齐 raw_close: 改复权 close 不翻转
    price_expr = StrategyEngine._basic_filter_expr(
        df, {"price_min": 5.0, "price_max": 15.0}, share_asof_mode="strict_pit"
    )
    assert price_expr is not None
    assert df.select(price_expr.alias("ok"))["ok"].to_list() == [True, True, True]
    with pytest.raises(ValueError, match="raw_close"):
        StrategyEngine._basic_filter_expr(
            df.drop("raw_close"), {"price_min": 5.0}, share_asof_mode="strict_pit"
        )

    # 非股票 (ETF): 股票专属过滤键被中和, strict 下缺股本列不报错
    etf_filter = _basic_filter_for_asset(
        {"enabled": True, "float_cap_min": 800, "market_cap_min": 1, "price_min": 5, "amount_min": 100},
        "etf",
    )
    assert etf_filter["float_cap_min"] is None
    assert etf_filter["market_cap_min"] is None
    assert etf_filter["price_min"] is None
    etf_expr = StrategyEngine._basic_filter_expr(
        df.drop("float_shares", "total_shares", "raw_close", "turnover_rate"),
        etf_filter,
        share_asof_mode="strict_pit",
    )
    assert etf_expr is not None
    assert all(df.select(etf_expr.alias("ok"))["ok"].to_list())


def test_matrix_field_columns_strict_adds_raw_close_for_caps_only() -> None:
    from types import SimpleNamespace

    strategy = SimpleNamespace(
        matrix_strategy=SimpleNamespace(required_fields=lambda: frozenset({"close"})),
        basic_filter={"enabled": True, "float_cap_min": 800, "amount_min": 1},
        meta={"scoring": {}, "order_by": "score"},
    )
    display = StrategyEngine._matrix_field_columns(strategy)
    strict = StrategyEngine._matrix_field_columns(
        strategy, share_asof_mode="strict_pit"
    )
    assert "raw_close" not in display
    assert {"float_shares", "amount", "raw_close"} <= strict

    # 未启用市值过滤时不强制 raw_close
    no_cap = SimpleNamespace(
        matrix_strategy=SimpleNamespace(required_fields=lambda: frozenset({"close"})),
        basic_filter={"enabled": True, "amount_min": 1},
        meta={"scoring": {}, "order_by": "score"},
    )
    assert "raw_close" not in StrategyEngine._matrix_field_columns(
        no_cap, share_asof_mode="strict_pit"
    )


# ---------------------------------------------------------------------------
# 7. 入口可达性与拒绝（不静默回退） / 缓存签名与 API 参数
# ---------------------------------------------------------------------------
def test_strict_refused_on_unsupported_entries() -> None:
    # 内存面板矩阵入口不支持 strict (无财务股本历史)
    panel = pl.DataFrame({
        "symbol": ["000001.SZ"],
        "date": [date(2024, 4, 15)],
        "open": [10.0], "high": [10.0], "low": [10.0], "close": [10.0],
        "volume": [1.0], "amount": [100.0],
    })
    with pytest.raises(ValueError, match="strict_pit"):
        build_market_data_matrix(panel, share_asof_mode="strict_pit")

    # 非矩阵后端 (Polars 历史) 显式拒绝 strict
    from types import SimpleNamespace

    strategy = SimpleNamespace(execution_backend="legacy", meta={"id": "demo"})
    with pytest.raises(ValueError, match="strict_pit"):
        StrategyDependencyResolver().resolve(
            strategy,
            params={},
            basic_filter={},
            entry_signals=[],
            exit_signals=[],
            share_asof_mode="strict_pit",
        )

    # 配置/归一化/API 非法模式拒绝
    assert normalize_share_asof_mode(None) == "display_compat"
    assert normalize_share_asof_mode("strict_pit") == "strict_pit"
    with pytest.raises(ValueError):
        normalize_share_asof_mode("bogus")
    with pytest.raises(ValueError):
        StrategyBacktestConfig(
            strategy_id="x", symbols=None, start=date(2024, 1, 1),
            end=date(2024, 1, 2), share_asof_mode="bogus",
        )
    assert _checked_share_asof_mode("") == "display_compat"
    with pytest.raises(Exception) as excinfo:
        _checked_share_asof_mode("bogus")
    assert getattr(excinfo.value, "status_code", None) == 400
    with pytest.raises(ValidationError):
        StrategyBacktestRequest(strategy_id="x", share_asof_mode="bogus")
    req = StrategyBacktestRequest(strategy_id="x", share_asof_mode="strict_pit")
    assert req.share_asof_mode == "strict_pit"

    # 缓存签名按模式隔离
    base = dict(strategy_id="x", symbols=None, start=date(2024, 1, 1), end=date(2024, 1, 2))
    sig_display = StrategyBacktestService._matrix_prepare_signature(
        StrategyBacktestConfig(**base, share_asof_mode="display_compat")
    )
    sig_strict = StrategyBacktestService._matrix_prepare_signature(
        StrategyBacktestConfig(**base, share_asof_mode="strict_pit")
    )
    assert sig_display != sig_strict

    # 作业 key 按模式隔离
    args = ("s", None, None, None, "open_t+1", None, None, 0.0002, 5.0, 10, 1.0, 1e6, "equal", None, None)
    assert _make_job_key(*args, share_asof_mode="display_compat") != _make_job_key(
        *args, share_asof_mode="strict_pit"
    )


# ---------------------------------------------------------------------------
# 8. float32 阈值邻域对账（不改 dtype）
# ---------------------------------------------------------------------------
def test_float32_threshold_neighborhood_reconciliation() -> None:
    shares = np.float32(3.5e11)  # 超大盘股量级 (> 多数 A 股总股本)
    price = np.float32(10.0)
    product32 = np.float32(shares * price)
    exact64 = 3.5e11 * 10.0
    ulp32 = float(np.spacing(product32))
    rel_err = abs(float(product32) - exact64) / exact64
    # 结论: 相对误差 <= float32 机器精度 ~1.2e-7, 阈值翻边只可能发生在 ±1 ulp 邻域内
    assert rel_err <= 2.0 ** -23
    assert ulp32 == pytest.approx(262144.0)  # 3.5e12 量级 float32 的 1 ulp ≈ 262,144 元
    assert ulp32 / exact64 < 1e-6

    values = np.array([[product32]], dtype=np.float32)
    # 阈值比 float32 乘积高半个 ulp 且恰落在精确 float64 乘积之上/之下:
    threshold_far = exact64 + 2.0 * ulp32
    mask_far = np.ones((1, 1), dtype=bool)
    _apply_bound_strict(mask_far, values, {"market_cap_min": threshold_far}, "market_cap")
    assert mask_far.tolist() == [[False]]

    threshold_below = exact64 - 2.0 * ulp32
    mask_below = np.ones((1, 1), dtype=bool)
    _apply_bound_strict(mask_below, values, {"market_cap_min": threshold_below}, "market_cap")
    assert mask_below.tolist() == [[True]]

    # 精确值等于 float32 可表示的乘积: 不翻边
    mask_exact = np.ones((1, 1), dtype=bool)
    _apply_bound_strict(
        mask_exact, values, {"market_cap_min": float(product32)}, "market_cap"
    )
    assert mask_exact.tolist() == [[True]]

    # 展示 1 ulp 邻域内阈值可能因舍入翻转（documented, 暂不改 dtype）:
    # 阈值略高于 exact64 (< 半个 ulp), float32 比较把阈值舍入到 product32 得 True,
    # 而 float64 精确比较得 False。
    threshold_inside = exact64 + ulp32 * 0.05
    mask_inside = np.ones((1, 1), dtype=bool)
    _apply_bound_strict(
        mask_inside, values, {"market_cap_min": float(threshold_inside)}, "market_cap"
    )
    values64 = np.array([[exact64]], dtype=np.float64)
    mask_inside64 = np.ones((1, 1), dtype=bool)
    mask_inside64 &= values64 >= threshold_inside
    assert mask_inside64.tolist() == [[False]]
    assert mask_inside.tolist() == [[True]]


# ---------------------------------------------------------------------------
# 9. Grok R2 抛光：非有限股本/价格、override 模式校验、单列 shares、冲突告警
# ---------------------------------------------------------------------------
def test_positive_inf_share_capital_is_filtered_out(tmp_path) -> None:
    """P2-2: +inf 股本不得进入 PIT 事件表，也不得放行基础过滤。"""
    from app.backtest.matrix import _share_events, _total_share_events
    from app.share_capital import apply_historical_float_shares

    shares = pl.DataFrame({
        "symbol": ["000001.SZ", "000001.SZ"],
        "period_end": [date(2023, 12, 31), date(2024, 3, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 16)],
        "float_shares": [float("inf"), 100_000_000.0],
        "total_shares": [float("inf"), 200_000_000.0],
    })
    events = _share_events(shares, ["000001.SZ"], "float_shares")
    assert events is not None
    assert events["float_shares"].to_list() == [100_000_000.0]
    total_events = _total_share_events(shares, ["000001.SZ"])
    assert total_events is not None
    assert total_events["total_shares"].to_list() == [200_000_000.0]

    rows = pl.DataFrame({
        "symbol": ["000001.SZ"],
        "date": [date(2024, 4, 17)],
        "float_shares": [10_000.0],
        "volume": [1.0],
    })
    resolved = apply_historical_float_shares(
        rows, shares, today=date(2024, 4, 18), strict=True
    )
    assert resolved["float_shares"].to_list()[0] == pytest.approx(100_000_000.0)

    inf_market = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        float_shares=[[float("inf")], [100.0]],
        share_asof_mode="strict_pit",
    )
    mask = _build_basic_filter_mask_uncached(inf_market, {"enabled": True, "float_cap_min": 800.0})
    assert mask[:, 0].tolist() == [False, True]


def test_prepare_matrix_optimization_rejects_mismatched_override_share_asof_mode(tmp_path) -> None:
    """P2-3: market_data_override 与首个 config 的 share_asof_mode 不一致时显式报错。"""
    from types import SimpleNamespace

    from app.backtest.strategy import StrategyBacktestConfig

    service = StrategyBacktestService.__new__(StrategyBacktestService)
    strategy = SimpleNamespace(
        execution_backend="matrix_native",
        meta={"id": "demo", "scoring": {}, "order_by": "score"},
        basic_filter=None,
        entry_signals=[],
        exit_signals=[],
        max_hold_days=5,
        matrix_strategy=SimpleNamespace(
            required_fields=lambda: frozenset({"close"}),
            required_warmup_bars=lambda params: 60,
        ),
        required_features=[],
    )
    service.strategy_engine = SimpleNamespace(get=lambda strategy_id: strategy)
    base = dict(
        strategy_id="demo",
        symbols=("000001.SZ",),
        start=date(2024, 4, 12),
        end=date(2024, 4, 15),
        share_asof_mode="strict_pit",
    )
    config = StrategyBacktestConfig(**base)
    override = _market(
        close=[[10.0], [10.0]],
        raw_close=[[10.0], [10.0]],
        share_asof_mode="display_compat",
    )
    with pytest.raises(ValueError, match="share_asof_mode"):
        service.prepare_matrix_optimization([config], market_data_override=override)


def test_strict_basic_filter_price_bounds_aligned_to_raw_close() -> None:
    """P2-4: strict=True 下 price_min/price_max 对齐 raw_close，改复权价不翻转结果。"""
    df = pl.DataFrame({
        "date": [date(2024, 4, 12), date(2024, 4, 15)],
        "symbol": ["000001.SZ"] * 2,
        "close": [2.5, 25.0],
        "raw_close": [10.0, 10.0],
    })
    expr = StrategyEngine._basic_filter_expr(
        df, {"price_min": 5.0, "price_max": 15.0}, share_asof_mode="strict_pit"
    )
    assert expr is not None
    assert df.select(expr.alias("ok"))["ok"].to_list() == [True, True]

    no_raw = df.drop("raw_close")
    with pytest.raises(ValueError, match="raw_close"):
        StrategyEngine._basic_filter_expr(
            no_raw, {"price_min": 5.0}, share_asof_mode="strict_pit"
        )


def test_strict_share_history_accepts_single_value_column(tmp_path, monkeypatch) -> None:
    """P3-1: strict=True 按实际存在的 total_shares/float_shares 列读取。"""
    from app.backtest.matrix import _load_matrix_share_history

    root = tmp_path / "kline_daily" / "date=2024-04-15"
    root.mkdir(parents=True)
    shares_dir = tmp_path / "kline_daily" / "financials" / "shares"
    shares_dir.mkdir(parents=True)
    base = {
        "symbol": ["000001.SZ"],
        "period_end": [date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15)],
    }
    only_total = pl.DataFrame({**base, "total_shares": [100_000_000.0]})
    only_total.write_parquet(shares_dir / "part.parquet")
    loaded = _load_matrix_share_history(root, strict=True)
    assert loaded is not None
    assert loaded.columns == ["symbol", "period_end", "total_shares", "announce_date"]

    only_float = pl.DataFrame({**base, "float_shares": [50_000_000.0]})
    only_float.write_parquet(shares_dir / "part.parquet")
    loaded = _load_matrix_share_history(root, strict=True)
    assert loaded is not None
    assert loaded.columns == ["symbol", "period_end", "float_shares", "announce_date"]


def test_share_events_conflict_warns_once(monkeypatch, caplog) -> None:
    """P3-2: 同 (symbol, 可用日, 报告期) 冲突取最大值时补齐一次性告警。"""
    import app.backtest.matrix as matrix_module
    from app.backtest.matrix import _share_events

    monkeypatch.setattr(matrix_module, "_warned_share_value_conflicts", False)
    shares = pl.DataFrame({
        "symbol": ["000001.SZ", "000001.SZ"],
        "period_end": [date(2023, 12, 31), date(2023, 12, 31)],
        "announce_date": [date(2024, 4, 15), date(2024, 4, 15)],
        "float_shares": [100_000_000.0, 200_000_000.0],
    })
    with caplog.at_level("WARNING", logger="app.backtest.matrix"):
        events = _share_events(shares, ["000001.SZ"], "float_shares")
    assert events is not None
    assert events["float_shares"].to_list() == [200_000_000.0]
    assert any("冲突" in record.message or "多条" in record.message for record in caplog.records)
    assert matrix_module._warned_share_value_conflicts is True


def test_strict_pit_price_min_rejects_positive_inf_raw_close() -> None:
    """P3-3: strict_pit 下 price_min 统一走 _apply_bound_strict，拒绝 +inf raw_close。"""
    raw = np.array([[10.0], [np.inf]], dtype=np.float32)
    market = _market(
        close=[[10.0], [10.0]],
        raw_close=raw,
        share_asof_mode="strict_pit",
    )
    mask = _build_basic_filter_mask_uncached(
        market, {"enabled": True, "price_min": 5.0}
    )
    assert mask[:, 0].tolist() == [True, False]
