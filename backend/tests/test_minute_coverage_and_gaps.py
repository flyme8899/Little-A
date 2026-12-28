"""Wave 2 PR-4 测试：分钟覆盖分资产体检、热路径零 Parquet 扫描、缺口持久化与范围补拉、权限门禁。"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import auth as auth_api
from app.api import data as data_api
from app.services import auth as auth_service
from app.services import minute_coverage, minute_gaps
from app.services.data_status_cache import invalidate_data_cache
from app.tickflow.repository import DataStore, KlineRepository


def _full_day_timestamps(day: date, *, close_stamped: bool = False) -> list[datetime]:
    """生成完整交易日 240 根分钟时间戳（支持开盘/收盘标记法）。"""
    shift = 1 if close_stamped else 0
    morning_start = datetime(day.year, day.month, day.day, 9, 30) + timedelta(minutes=shift)
    afternoon_start = datetime(day.year, day.month, day.day, 13, 0) + timedelta(minutes=shift)
    return [morning_start + timedelta(minutes=i) for i in range(120)] + [
        afternoon_start + timedelta(minutes=i) for i in range(120)
    ]


def _make_minute_df(
    symbol: str,
    day: date,
    *,
    timestamps: list[datetime] | None = None,
    price: float = 10.0,
    volume: float = 100.0,
    amount: float = 100000.0,
) -> pl.DataFrame:
    ts = timestamps if timestamps is not None else _full_day_timestamps(day)
    n = len(ts)
    return pl.DataFrame(
        {
            "symbol": [symbol] * n,
            "datetime": ts,
            "open": [price] * n,
            "high": [price * 1.01] * n,
            "low": [price * 0.99] * n,
            "close": [price] * n,
            "volume": [volume] * n,
            "amount": [amount] * n,
        }
    )


def _write_minute(root: Path, asset: str, day: date, df: pl.DataFrame) -> Path:
    folder = root / ("kline_etf_minute" if asset == "etf" else "kline_minute")
    part = folder / f"date={day.isoformat()}" / "part.parquet"
    part.parent.mkdir(parents=True, exist_ok=True)
    df.write_parquet(part)
    return part


def _write_daily(
    root: Path,
    asset: str,
    day: date,
    rows: list[tuple[str, float, float]],
) -> Path:
    folder = root / ("kline_etf_daily" if asset == "etf" else "kline_daily")
    part = folder / f"date={day.isoformat()}" / "part.parquet"
    part.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(
        {
            "symbol": [r[0] for r in rows],
            "date": [day] * len(rows),
            "open": [10.0] * len(rows),
            "high": [10.5] * len(rows),
            "low": [9.5] * len(rows),
            "close": [10.2] * len(rows),
            "volume": [r[1] for r in rows],
            "amount": [r[2] for r in rows],
        }
    ).write_parquet(part)
    return part


def test_stock_and_etf_coverage_split_and_hot_path_zero_parquet_scan(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """股票与 ETF 分资产独立覆盖汇总（full/partial/unknown），且热路径严格零 Parquet 扫描。"""
    d1 = date(2026, 12, 18)
    d2 = date(2026, 12, 21)
    d3 = date(2026, 12, 22)

    # 股票：d1 完整 (open-stamped), d2 部分缺口 (仅上午 120 根), d3 缺日线对照 -> unknown
    _write_daily(tmp_path, "stock", d1, [("600001.SH", 1000.0, 10000.0)])
    p_s1 = _write_minute(tmp_path, "stock", d1, _make_minute_df("600001.SH", d1))

    _write_daily(tmp_path, "stock", d2, [("600001.SH", 1000.0, 10000.0)])
    p_s2 = _write_minute(
        tmp_path,
        "stock",
        d2,
        _make_minute_df("600001.SH", d2, timestamps=_full_day_timestamps(d2)[:120]),
    )

    p_s3 = _write_minute(tmp_path, "stock", d3, _make_minute_df("600001.SH", d3))

    # ETF：d1 完整 (close-stamped 09:31..11:30 & 13:01..15:00), d2 有停牌零成交残留 + 正常 ETF -> full
    _write_daily(tmp_path, "etf", d1, [("510300.SH", 5000.0, 20000.0)])
    p_e1 = _write_minute(
        tmp_path,
        "etf",
        d1,
        _make_minute_df("510300.SH", d1, timestamps=_full_day_timestamps(d1, close_stamped=True)),
    )

    _write_daily(
        tmp_path,
        "etf",
        d2,
        [("510300.SH", 5000.0, 20000.0), ("510500.SH", 0.0, 0.0)],
    )
    etf_d2_df = pl.concat(
        [
            _make_minute_df("510300.SH", d2),
            _make_minute_df(
                "510500.SH",
                d2,
                timestamps=_full_day_timestamps(d2)[:5],
                volume=0.0,
                amount=0.0,
            ),
        ]
    )
    p_e2 = _write_minute(tmp_path, "etf", d2, etf_d2_df)

    # 先执行一次离线体检/清单刷新（此时允许读 Parquet 生成轻量 minute-coverage.json）
    for part in (p_s1, p_s2, p_s3, p_e1, p_e2):
        res = minute_coverage.refresh_partition_manifest(part)
        assert res is not None

    # 强制封死 Polars Parquet 读写入口，验证全部热路径均 0 次 Parquet 扫描
    def _forbid_parquet(*args, **kwargs):
        raise AssertionError("热路径严禁扫描或读取 Parquet 文件！")

    monkeypatch.setattr(pl, "read_parquet", _forbid_parquet)
    monkeypatch.setattr(pl, "scan_parquet", _forbid_parquet)

    by_asset = minute_coverage.asset_coverage_summary(tmp_path)
    stock = by_asset["stock"]
    etf = by_asset["etf"]

    assert stock["asset_type"] == "stock"
    assert stock["trading_days"] == 3
    assert stock["checked_days"] == 3
    assert stock["full_days"] == 1
    assert stock["partial_days"] == 1
    assert stock["unknown_days"] == 1
    assert stock["earliest_full"] == d1.isoformat()
    assert stock["latest_full"] == d1.isoformat()
    assert stock["partial_dates"] == [d2.isoformat()]
    assert stock["unknown_dates"] == [d3.isoformat()]

    assert etf["asset_type"] == "etf"
    assert etf["trading_days"] == 2
    assert etf["checked_days"] == 2
    assert etf["full_days"] == 2
    assert etf["partial_days"] == 0
    assert etf["unknown_days"] == 0
    assert etf["earliest_full"] == d1.isoformat()
    assert etf["latest_full"] == d2.isoformat()

    # HTTP 只读体检接口同样零 Parquet 扫描
    invalidate_data_cache(None)
    app = FastAPI()
    app.include_router(data_api.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    with TestClient(app) as client:
        r_cov = client.get("/api/data/minute/coverage")
        assert r_cov.status_code == 200
        payload = r_cov.json()
        assert payload["by_asset"]["stock"]["full_days"] == 1
        assert payload["by_asset"]["etf"]["full_days"] == 2

        r_gaps = client.get("/api/data/minute/gaps")
        assert r_gaps.status_code == 200
        assert r_gaps.json()["total_gaps"] == 0


def test_coverage_manifest_invalidates_when_partition_changes(tmp_path: Path) -> None:
    """分钟或日线分区一旦被改写，旧 `minute-coverage.json` 签名立即失配，不再误报 full。"""
    day = date(2026, 12, 18)
    _write_daily(tmp_path, "stock", day, [("600001.SH", 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df("600001.SH", day))
    res = minute_coverage.refresh_partition_manifest(part)
    assert res is not None and res["level"] == "full"

    assert minute_coverage.summary(tmp_path / "kline_minute")["full_days"] == 1

    # 覆写为残缺分区（不刷新清单）
    _write_minute(
        tmp_path,
        "stock",
        day,
        _make_minute_df("600001.SH", day, timestamps=_full_day_timestamps(day)[:60]),
    )
    stale = minute_coverage.summary(tmp_path / "kline_minute")
    assert stale["full_days"] == 0
    assert stale["unknown_days"] == 1


def test_whole_day_convention_does_not_mask_midday_hole_and_expected_bars_intraday() -> None:
    """整日一致口径：两端都存在不能抵消中间空洞；盘中 expected 按北京时刻折算。"""
    day = date(2026, 12, 18)
    ts = _full_day_timestamps(day)
    # 去掉上午中间 20 根（bar_start 日内空洞），端点冗余不得抵消中间空洞
    holed = [*ts[:30], *ts[50:]]
    df = _make_minute_df("600001.SH", day, timestamps=holed)
    groups = minute_gaps.minute_groups(df, day, minute_gaps.FULL_DAY_BARS)
    assert groups["convention"][0] == "bar_start"
    assert int(groups["covered"][0]) == 220

    assert minute_gaps.expected_bars_for(day, day, (9, 25)) == 0
    assert minute_gaps.expected_bars_for(day, day, (10, 0)) == 30
    assert minute_gaps.expected_bars_for(day, day, (12, 0)) == 120
    assert minute_gaps.expected_bars_for(day, day, (14, 0)) == 180
    assert minute_gaps.expected_bars_for(day, day, (15, 5)) == 240
    assert minute_gaps.expected_bars_for(day, date(2026, 12, 19), (9, 0)) == 240


def test_endpoint_swap_and_cross_session_mix_never_false_full() -> None:
    """端点防漏检：早午盘混判与删 11:30 补 09:30 均不得再误判为覆盖 240。"""
    day = date(2026, 12, 18)
    close_ts = _full_day_timestamps(day, close_stamped=True)
    mixed = sorted(_full_day_timestamps(day, close_stamped=False)[:120] + close_ts[120:])
    assert len(mixed) == 240
    groups = minute_gaps.minute_groups(_make_minute_df("600001.SH", day, timestamps=mixed), day, 240)
    assert int(groups["covered"][0]) == 0
    assert groups["convention"][0] == "unknown"

    # 同类漏洞的端点表变体：删 11:30 补 09:30（bar_end 缺尾补竞价），当前 covered 虚高
    swapped = sorted([*close_ts[:-1], datetime(day.year, day.month, day.day, 9, 30)])
    swapped_groups = minute_gaps.minute_groups(
        _make_minute_df("600001.SH", day, timestamps=swapped), day, 240
    )
    assert swapped_groups["convention"][0] == "unknown"
    assert int(swapped_groups["covered"][0]) == 0


def test_gap_scan_persistence_backfill_and_idempotent_cleanup(tmp_path: Path) -> None:
    """缺口扫描持久化 -> 局部补拉后已补齐日自动清除、未补拉日保留 -> 支持显式清理。"""
    d1 = date(2026, 12, 17)
    d2 = date(2026, 12, 18)
    _write_daily(tmp_path, "etf", d1, [("510300.SH", 5000.0, 20000.0)])
    _write_daily(tmp_path, "etf", d2, [("510300.SH", 5000.0, 20000.0)])
    _write_minute(
        tmp_path,
        "etf",
        d1,
        _make_minute_df("510300.SH", d1, timestamps=_full_day_timestamps(d1)[:100]),
    )
    _write_minute(
        tmp_path,
        "etf",
        d2,
        _make_minute_df("510300.SH", d2, timestamps=_full_day_timestamps(d2)[:150]),
    )

    etf_dir = tmp_path / "kline_etf_minute"
    scan = minute_gaps.scan_minute_gaps(
        etf_dir,
        today=date(2026, 12, 21),
        now_hm=(16, 0),
    )
    assert len(scan["gaps"]) == 2
    state1 = minute_gaps.record_gap_scan(tmp_path, "etf", scan)
    assert state1["total_gaps"] == 2

    # 幂等重录同一扫描结果
    state1_again = minute_gaps.record_gap_scan(tmp_path, "etf", scan)
    assert state1_again["total_gaps"] == 2

    # 仅补拉 d1，验证 d1 缺口自动清除而 d2 缺口保留，且 d1 覆盖清单升级为 full
    repo = KlineRepository(DataStore(tmp_path))

    def _fake_sync(syms: list[str], day: date, asset: str) -> int:
        assert asset == "etf"
        df = pl.concat([_make_minute_df(s, day) for s in syms])
        _write_minute(tmp_path, asset, day, df)
        return df.height

    repaired = minute_gaps.repair_minute_gaps(
        repo,
        None,
        asset_type="etf",
        dates=[d1.isoformat()],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_fake_sync,
    )
    assert repaired["status"] == "ok"
    assert repaired["rows_written"] == 240
    assert repaired["remaining_gaps"] == 0

    state2 = minute_gaps.load_gap_state(tmp_path, asset_type="etf")
    assert state2["total_gaps"] == 1
    assert [g["date"] for g in state2["by_asset"]["etf"]["gaps"]] == [d2.isoformat()]

    cov = minute_coverage.summary(etf_dir)
    assert cov["full_days"] == 1
    assert cov["partial_days"] == 1
    assert cov["earliest_full"] == d1.isoformat()

    # 显式按日期清理剩余缺口状态
    cleared = minute_gaps.clear_gap_state(tmp_path, asset_type="etf", dates=[d2.isoformat()])
    assert cleared["total_gaps"] == 0


def test_minute_gap_management_endpoints_require_manage_auth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """所有分钟缺口扫描/修复/清理写端点均须挂 _MANAGE；只读查询不受写门禁阻断。"""
    monkeypatch.setattr(auth_service, "is_configured", lambda: True)
    monkeypatch.setattr(auth_service, "is_valid_session", lambda t: t == "admin-session")
    monkeypatch.delenv("TSP_CORS_ORIGINS", raising=False)
    monkeypatch.delenv("CORS_ALLOW_ORIGINS", raising=False)

    app = FastAPI()
    app.include_router(data_api.router)
    app.state.repo = KlineRepository(DataStore(tmp_path))
    app.state.capabilities = SimpleNamespace(has=lambda cap: False)

    with TestClient(app, base_url="http://127.0.0.1:3018", client=("127.0.0.1", 50000)) as client:
        # 未登录访问写端点 -> 401
        for path, body in (
            ("/api/data/minute/gaps/scan", {"asset_type": "stock"}),
            ("/api/data/minute/gaps/repair", {"asset_type": "stock"}),
            ("/api/data/minute/gaps/clear", {"asset_type": "stock"}),
        ):
            r = client.post(path, json=body)
            assert r.status_code == 401, (path, r.status_code)

        # 已登录但跨站 Origin -> 403
        client.cookies.set(auth_api.COOKIE_NAME, "admin-session")
        r_csrf = client.post(
            "/api/data/minute/gaps/scan",
            json={"asset_type": "stock"},
            headers={"Origin": "https://evil.example"},
        )
        assert r_csrf.status_code == 403

        # 同源已登录 -> 200
        r_ok = client.post("/api/data/minute/gaps/scan", json={"asset_type": "all"})
        assert r_ok.status_code == 200
        assert r_ok.json()["status"] == "ok"


def test_partial_symbol_repair_and_scan_preserve_other_symbols_on_same_day(tmp_path: Path) -> None:
    """R2 P2-1: 局部标的补拉或局部扫描仅更新 scoped_symbols，绝不误删同日其他标的缺口。"""
    day = date(2026, 12, 18)
    _write_daily(
        tmp_path,
        "stock",
        day,
        [("000001.SZ", 1000.0, 10000.0), ("600519.SH", 2000.0, 300000.0)],
    )
    _write_minute(
        tmp_path,
        "stock",
        day,
        pl.concat(
            [
                _make_minute_df("000001.SZ", day, timestamps=_full_day_timestamps(day)[:100]),
                _make_minute_df("600519.SH", day, timestamps=_full_day_timestamps(day)[:80]),
            ]
        ),
    )

    stock_dir = tmp_path / "kline_minute"
    full_scan = minute_gaps.scan_minute_gaps(
        stock_dir,
        today=date(2026, 12, 21),
        now_hm=(16, 0),
    )
    assert sorted(g["symbol"] for g in full_scan["gaps"]) == ["000001.SZ", "600519.SH"]
    minute_gaps.record_gap_scan(tmp_path, "stock", full_scan)

    # 仅对 000001.SZ 执行局部补拉：把 000001.SZ 补满 240 根，同时保留 600519.SH 的残缺数据
    repo = KlineRepository(DataStore(tmp_path))

    def _fake_sync(syms: list[str], target_day: date, asset: str) -> int:
        assert syms == ["000001.SZ"]
        part = stock_dir / f"date={target_day.isoformat()}" / "part.parquet"
        existing = pl.read_parquet(part).filter(~pl.col("symbol").is_in(syms))
        fixed = _make_minute_df("000001.SZ", target_day)
        pl.concat([existing, fixed]).sort(["symbol", "datetime"]).write_parquet(part)
        return fixed.height

    res = minute_gaps.repair_minute_gaps(
        repo,
        None,
        asset_type="stock",
        dates=[day.isoformat()],
        symbols=["000001.SZ"],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_fake_sync,
    )
    assert res["status"] == "ok"
    assert res["remaining_gaps"] == 0

    state = minute_gaps.load_gap_state(tmp_path, asset_type="stock")
    assert state["total_gaps"] == 1
    remaining_gaps = state["by_asset"]["stock"]["gaps"]
    assert len(remaining_gaps) == 1
    assert remaining_gaps[0]["symbol"] == "600519.SH"
    assert remaining_gaps[0]["date"] == day.isoformat()


def test_half_corrupt_manifest_does_not_pollute_summary_symbols(tmp_path: Path) -> None:
    """R2 P3-2: 半损坏 manifest（合法 stamp/date/symbols 但非法 rows）不得污染 symbols_covered 或 rows。"""
    import json

    d1 = date(2026, 12, 18)
    d2 = date(2026, 12, 21)
    _write_daily(tmp_path, "stock", d1, [("600001.SH", 1000.0, 10000.0)])
    p1 = _write_minute(tmp_path, "stock", d1, _make_minute_df("600001.SH", d1))
    assert minute_coverage.refresh_partition_manifest(p1) is not None

    _write_daily(tmp_path, "stock", d2, [("600002.SH", 1000.0, 10000.0)])
    p2 = _write_minute(tmp_path, "stock", d2, _make_minute_df("600002.SH", d2))
    stamp2 = minute_coverage.signature(p2)

    for bad_rows in ("not-an-int", True, -10):
        (p2.parent / "minute-coverage.json").write_text(
            json.dumps(
                {
                    "stamp": stamp2,
                    "symbols": ["POISON_SYM.SH"],
                    "result": {"date": d2.isoformat(), "rows": bad_rows, "level": "full"},
                }
            ),
            encoding="utf-8",
        )
        agg = minute_coverage.summary(tmp_path / "kline_minute")
        assert agg["full_days"] == 1
        assert agg["unknown_days"] == 1
        assert agg["symbols_covered"] == 1
        assert agg["rows"] == 240


def test_minute_post_endpoints_reject_non_object_json_with_400(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R2 P3-1: POST 传入非 JSON 对象（如 [] / 标量 / 坏 JSON）统一返回 HTTP 400 而非 500。"""
    monkeypatch.setattr(auth_service, "is_configured", lambda: True)
    monkeypatch.setattr(auth_service, "is_valid_session", lambda t: t == "admin-session")
    monkeypatch.delenv("TSP_CORS_ORIGINS", raising=False)
    monkeypatch.delenv("CORS_ALLOW_ORIGINS", raising=False)

    app = FastAPI()
    app.include_router(data_api.router)
    app.state.repo = KlineRepository(DataStore(tmp_path))
    app.state.capabilities = SimpleNamespace(has=lambda cap: False)

    with TestClient(app, base_url="http://127.0.0.1:3018", client=("127.0.0.1", 50000)) as client:
        client.cookies.set(auth_api.COOKIE_NAME, "admin-session")
        for path in (
            "/api/data/minute/gaps/scan",
            "/api/data/minute/gaps/repair",
            "/api/data/minute/gaps/clear",
        ):
            assert client.post(path, json=[]).status_code == 400
            assert client.post(path, json="bad").status_code == 400
            assert (
                client.post(path, content=b"{not-json", headers={"Content-Type": "application/json"}).status_code
                == 400
            )


# --------------------------------------------------------------------------- #
# Item 97 PR-2 / Item 99 B3-Main2：整日一致口径与端点防漏检对抗回归
# --------------------------------------------------------------------------- #


def _endpoint_table(day: date, *, convention: str | None = None) -> list[datetime]:
    return _full_day_timestamps(day, close_stamped=(convention == "bar_end"))


def _declare_convention(part: Path, convention: str, *, auction_explicit: bool = False) -> None:
    minute_coverage.declare_bar_convention(
        part,
        bar_convention=convention,
        source=minute_coverage.CONVENTION_SOURCE_DECLARED,
        auction_explicit=auction_explicit,
    )


@pytest.mark.parametrize(
    ("label", "declared", "auction_explicit", "expected_conv", "expected_covered", "expected_level"),
    [
        ("1_full_bar_end", "bar_end", False, "bar_end", 240, "full"),
        ("2_bar_end_del1130_add0930", "bar_end", False, "unknown", 0, "unknown"),
        ("3_no_meta_del1130_add0930", None, False, "unknown", 0, "unknown"),
        ("4_del1050_add0930", None, False, "unknown", 0, "unknown"),
        ("5_full_bar_start", "bar_start", False, "bar_start", 240, "full"),
        ("6_cross_session_mix", None, False, "unknown", 0, "unknown"),
        ("7_both_0930_and_1130_no_auction", None, False, "unknown", 0, "unknown"),
    ],
)
def test_endpoint_table_adversarial_cases(
    tmp_path: Path,
    label: str,
    declared: str | None,
    auction_explicit: bool,
    expected_conv: str,
    expected_covered: int,
    expected_level: str,
) -> None:
    """4 类端点表、跨午盘混拼与双端点并存：严禁任何变体误判 full。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    bar_end = _endpoint_table(day, convention="bar_end")
    bar_start = _endpoint_table(day, convention="bar_start")
    auction = datetime(day.year, day.month, day.day, 9, 30)
    variants = {
        "1_full_bar_end": bar_end,
        "2_bar_end_del1130_add0930": sorted([t for t in bar_end if t.hour != 11 or t.minute != 30] + [auction]),
        "3_no_meta_del1130_add0930": sorted([t for t in bar_end if t.hour != 11 or t.minute != 30] + [auction]),
        "4_del1050_add0930": sorted([t for t in bar_end if t != datetime(day.year, day.month, day.day, 10, 50)] + [auction]),
        "5_full_bar_start": bar_start,
        "6_cross_session_mix": sorted([*bar_start[:120], *bar_end[120:]]),
        "7_both_0930_and_1130_no_auction": sorted([*bar_end, auction]),
    }
    ts = variants[label]
    if label in ("2_bar_end_del1130_add0930", "3_no_meta_del1130_add0930", "4_del1050_add0930"):
        assert datetime(day.year, day.month, day.day, 9, 30) in ts
        dropped = datetime(day.year, day.month, day.day, 10, 50) if label == "4_del1050_add0930" else datetime(day.year, day.month, day.day, 11, 30)
        assert dropped not in ts
        if label != "4_del1050_add0930":
            assert datetime(day.year, day.month, day.day, 11, 30) not in ts
        assert len(ts) == 240
        assert len(set(ts) & set(bar_end)) == 239
        expected_bar_end_stamps = set(bar_end) - {dropped}
        assert set(ts) & set(bar_end) == expected_bar_end_stamps, label
    df = _make_minute_df(symbol, day, timestamps=ts)
    groups = minute_gaps.minute_groups(
        df, day, 240, declared=declared, auction_explicit=auction_explicit
    )
    assert groups["convention"][0] == expected_conv, label
    assert int(groups["covered"][0]) == expected_covered, label
    assert minute_gaps.declared_bar_convention(df, day, declared=declared) == expected_conv, label

    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, df)
    if declared is not None:
        _declare_convention(part, declared, auction_explicit=auction_explicit)
    result = minute_coverage.refresh_partition_manifest(part)
    assert result is not None
    assert result["level"] == expected_level, label
    assert result["bar_convention"] == expected_conv, label
    assert result["convention_source"] in (
        minute_coverage.CONVENTION_SOURCE_DECLARED,
        minute_coverage.CONVENTION_SOURCE_INFERRED,
        minute_coverage.CONVENTION_SOURCE_UNKNOWN,
    )
    assert set(result["checks"]) == {"row_count_sufficient", "window_complete", "market_data_delivered"}
    if expected_level == "full":
        assert result["checks"]["row_count_sufficient"] is True
        assert result["checks"]["window_complete"] is True
        assert result["checks"]["market_data_delivered"] is True
    else:
        assert result["checks"]["window_complete"] is False
    if declared == "bar_end" and not auction_explicit:
        assert result["auction_explicit"] is False


def test_unknown_partition_never_triggers_auto_full_backfill(tmp_path: Path) -> None:
    """unknown 分区仅标记待核查：scan 与 repair 自动入口一律不触发全量补拉。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    bar_end = _endpoint_table(day, convention="bar_end")
    swapped = sorted([*bar_end[:-1], datetime(day.year, day.month, day.day, 9, 30)])
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=swapped))
    _declare_convention(part, "bar_end")

    scan = minute_gaps.scan_minute_gaps(
        tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0)
    )
    assert scan["status"] == "ok"
    assert scan["unknown_dates"] == [day.isoformat()]
    assert scan["auto_repair_allowed"] is False
    assert scan["gaps"] == []
    cov = minute_coverage.summary(tmp_path / "kline_minute")
    assert cov["unknown_days"] == 1
    assert cov["full_days"] == 0

    called: list[object] = []
    repo = KlineRepository(DataStore(tmp_path))

    def _forbidden_sync(*args, **kwargs):
        called.append((args, kwargs))
        return 999999

    repair = minute_gaps.repair_minute_gaps(
        repo,
        None,
        asset_type="stock",
        dates=[day.isoformat()],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_forbidden_sync,
    )
    assert called == []
    assert repair["skipped_unknown_dates"] == [day.isoformat()]
    assert repair["auto_repair_allowed"] is False
    assert repair["rows_written"] == 0

    # HTTP 补拉端点同样拦截，返回 unknown 而非 ok
    from app.api import auth as auth_api

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(auth_service, "is_configured", lambda: True)
    monkeypatch.setattr(auth_service, "is_valid_session", lambda t: t == "admin-session")
    monkeypatch.delenv("TSP_CORS_ORIGINS", raising=False)
    monkeypatch.delenv("CORS_ALLOW_ORIGINS", raising=False)
    try:
        app = FastAPI()
        app.include_router(data_api.router)
        app.state.repo = repo
        app.state.capabilities = SimpleNamespace(has=lambda cap: False)
        with TestClient(app, base_url="http://127.0.0.1:3018", client=("127.0.0.1", 50000)) as client:
            client.cookies.set(auth_api.COOKIE_NAME, "admin-session")
            resp = client.post("/api/data/minute/gaps/repair", json={"asset_type": "stock", "dates": [day.isoformat()]})
            assert resp.status_code == 200
            assert resp.json()["status"] == "unknown"
            assert resp.json()["auto_repair_allowed"] is False
    finally:
        monkeypatch.undo()


def test_manifest_version_invalidates_v2_full_and_hot_path_zero_scan(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """旧版 v2 full 清单随版本升级自然失效；热路径严格零 Parquet 扫描。"""
    import json

    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    stamp = minute_coverage.signature(part)
    (part.parent / "minute-coverage.json").write_text(
        json.dumps(
            {
                "stamp": [stamp[0], stamp[1], None, 2],
                "symbols": [symbol],
                "result": {"date": day.isoformat(), "rows": 240, "level": "full"},
            }
        ),
        encoding="utf-8",
    )
    assert minute_coverage._MANIFEST_VERSION >= 3
    assert stamp[-1] == minute_coverage._MANIFEST_VERSION

    def _forbid_parquet(*args, **kwargs):
        raise AssertionError("热路径严禁扫描 Parquet")

    monkeypatch.setattr(pl, "read_parquet", _forbid_parquet)
    monkeypatch.setattr(pl, "scan_parquet", _forbid_parquet)
    agg = minute_coverage.summary(tmp_path / "kline_minute")
    assert agg["full_days"] == 0
    assert agg["unknown_days"] == 1
    assert agg["checked_days"] == 0
    assert agg["manifest_version"] == minute_coverage._MANIFEST_VERSION


def test_open_terminal_ui_negative_cases_time_set_drives_coverage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """OpenTerminalUI 负例：交易日/标的固定，仅篡改底层分钟时间集合，覆盖状态准确响应。"""
    day = date(2026, 12, 18)
    symbol = "000001.SZ"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(
        tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True))
    )
    assert minute_coverage.refresh_partition_manifest(part)["level"] == "full"
    invalidate_data_cache(None)
    app = FastAPI()
    app.include_router(data_api.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    expected_url = f"/api/data/minute/coverage?symbol={symbol}&date={day.isoformat()}"

    def _forbid_parquet(*args, **kwargs):
        raise AssertionError("热路径严禁扫描 Parquet")

    with TestClient(app) as client:
        assert client.get(expected_url).json()["by_asset"]["stock"]["full_days"] == 1
        with monkeypatch.context() as ctx:
            ctx.setattr(pl, "read_parquet", _forbid_parquet)
            ctx.setattr(pl, "scan_parquet", _forbid_parquet)
            assert client.get(expected_url).json()["by_asset"]["stock"]["full_days"] == 1
    # 仅篡改时间集合：删 11:30 补 09:30（bar_end 声明下不得再 full）
    dropped = datetime(day.year, day.month, day.day, 11, 30)
    swapped = sorted([t for t in _full_day_timestamps(day, close_stamped=True) if t != dropped] + [datetime(day.year, day.month, day.day, 9, 30)])
    assert dropped not in swapped
    _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=swapped))
    invalidate_data_cache(None)
    assert minute_coverage.refresh_partition_manifest(part)["level"] == "unknown"
    with monkeypatch.context() as ctx:
        ctx.setattr(pl, "read_parquet", _forbid_parquet)
        ctx.setattr(pl, "scan_parquet", _forbid_parquet)
        assert client.get(expected_url).json()["by_asset"]["stock"]["full_days"] == 0
        assert client.get(expected_url).json()["by_asset"]["stock"]["unknown_days"] == 1
    # 恢复完整 bar_start 时间集合：准确恢复 full
    _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day)))
    invalidate_data_cache(None)
    assert minute_coverage.refresh_partition_manifest(part)["level"] == "full"
    with monkeypatch.context() as ctx:
        ctx.setattr(pl, "read_parquet", _forbid_parquet)
        ctx.setattr(pl, "scan_parquet", _forbid_parquet)
        assert client.get(expected_url).json()["by_asset"]["stock"]["full_days"] == 1


# --------------------------------------------------------------------------- #
# R2 复核闭环：P1×4 + P2×4 + P3×4 回归
# --------------------------------------------------------------------------- #


def _symbols_three() -> tuple[str, str, str]:
    return "600001.SH", "600002.SH", "600003.SH"


def test_r2_p1_absent_symbols_never_marked_unknown_and_persisted(tmp_path: Path) -> None:
    """P1-1: 缺失标的一律不得标 unknown 截断漏报；同日 1 完整+2 缺失报齐 2 条、整日 3 缺失报齐 3 条。"""
    day = date(2026, 12, 18)
    s1, s2, s3 = _symbols_three()
    _write_daily(tmp_path, "stock", day, [(s1, 1000.0, 10000.0), (s2, 1000.0, 10000.0), (s3, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(s1, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    _declare_convention(part, "bar_end")

    stock_dir = tmp_path / "kline_minute"
    scan = minute_gaps.scan_minute_gaps(stock_dir, today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == []
    assert scan["auto_repair_allowed"] is True
    assert sorted((g["symbol"], g["missing_bars"]) for g in scan["gaps"]) == [
        (s2, 240),
        (s3, 240),
    ]
    assert all(g["expected_bars"] == 240 and g["covered_bars"] == 0 for g in scan["gaps"])
    state = minute_gaps.record_gap_scan(tmp_path, "stock", scan)
    assert state["total_gaps"] == 2
    assert sorted(g["symbol"] for g in state["by_asset"]["stock"]["gaps"]) == [s2, s3]

    # 整日分钟分区缺失：显式请求的 3 只全部报齐，不得因 unknown 截断
    missing_day = date(2026, 12, 17)
    _write_daily(tmp_path, "stock", missing_day, [(s1, 1000.0, 10000.0), (s2, 1000.0, 10000.0), (s3, 1000.0, 10000.0)])
    full_missing = minute_gaps.scan_minute_gaps(
        stock_dir, today=date(2026, 12, 21), now_hm=(16, 0), dates=[missing_day.isoformat()]
    )
    assert full_missing["unknown_dates"] == []
    assert sorted(g["symbol"] for g in full_missing["gaps"]) == [s1, s2, s3]
    assert all(g["missing_bars"] == 240 for g in full_missing["gaps"])
    state2 = minute_gaps.record_gap_scan(tmp_path, "stock", full_missing)
    assert state2["total_gaps"] == 5
    assert sorted(g["symbol"] for g in state2["by_asset"]["stock"]["gaps"] if g["date"] == missing_day.isoformat()) == [s1, s2, s3]


@pytest.mark.parametrize("convention", ["bar_end", "bar_start"])
@pytest.mark.parametrize("now_hm", [(9, 31), (9, 45), (10, 0), (11, 29), (11, 30), (13, 1), (13, 30), (14, 59)])
def test_r3_p1_1_intraday_expected_convention_all_eight_intraday_moments(
    tmp_path: Path,
    convention: str,
    now_hm: tuple[int, int],
) -> None:
    """P1-1: bar_end/bar_start 全部 8 个盘中时刻按统一 <= cutoff 构造，scan/count 零误报且删 1 根真缺口能检出。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    cutoff = now_hm[0] * 60 + now_hm[1]
    minutes = minute_gaps.BAR_END_MINUTES if convention == "bar_end" else minute_gaps.BAR_START_MINUTES
    expected = sum(1 for m in minutes if m <= cutoff)
    assert minute_gaps.expected_bars_for(day, day, now_hm) == sum(1 for m in minute_gaps.BAR_END_MINUTES if m <= cutoff)
    assert minute_gaps._expected_bars_for_convention(day, day, now_hm, convention) == expected
    ts = [
        datetime(day.year, day.month, day.day, m // 60, m % 60)
        for m in minutes
        if m <= cutoff
    ]
    assert len(ts) == expected
    df = _make_minute_df(symbol, day, timestamps=ts)
    groups = minute_gaps.minute_groups(df, day, expected)
    assert groups["convention"][0] == convention
    assert int(groups["covered"][0]) == expected

    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, df)
    _declare_convention(part, convention)
    stock_dir = tmp_path / "kline_minute"
    scan = minute_gaps.scan_minute_gaps(stock_dir, today=day, now_hm=now_hm)
    assert scan["unknown_dates"] == []
    assert scan["gaps"] == []
    assert scan["auto_repair_allowed"] is True
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [], datetime(day.year, day.month, day.day, *now_hm)) == 0

    # 盘中删 1 根真实缺口：scan 与 count_remaining_gaps 都能检出（cutoff 前至少 2 根时删末根）
    if len(ts) < 2:
        return
    holed = sorted(ts[:-1])
    _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=holed))
    scan_hole = minute_gaps.scan_minute_gaps(stock_dir, today=day, now_hm=now_hm)
    assert scan_hole["auto_repair_allowed"] is True
    assert len(scan_hole["gaps"]) == 1
    assert scan_hole["gaps"][0]["missing_bars"] == 1
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [], datetime(day.year, day.month, day.day, *now_hm)) == 1


def test_r3_p1_2_count_remaining_gaps_intraday_subset_and_zero_activity(tmp_path: Path) -> None:
    """P1-2: 盘中 subset symbols 与含停牌 zero_activity 标的均不得抛 ValueError。"""
    day = date(2026, 12, 18)
    now = datetime(day.year, day.month, day.day, 10, 0)
    s_active, s_suspended = "600001.SH", "600002.SH"
    _write_daily(
        tmp_path,
        "stock",
        day,
        [(s_active, 1000.0, 10000.0), (s_suspended, 0.0, 0.0)],
    )
    ts = [
        datetime(day.year, day.month, day.day, m // 60, m % 60)
        for m in minute_gaps.BAR_END_MINUTES
        if m <= 10 * 60
    ]
    part = _write_minute(
        tmp_path,
        "stock",
        day,
        pl.concat(
            [
                _make_minute_df(s_active, day, timestamps=ts),
                _make_minute_df(s_suspended, day, timestamps=ts[:5], volume=0.0, amount=0.0),
            ]
        ),
    )
    _declare_convention(part, "bar_end")
    stock_dir = tmp_path / "kline_minute"

    assert minute_gaps.count_remaining_gaps(stock_dir, day, [s_active], now) == 0
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [], now) == 0

    # bar_start 口径（含 09:30）同样不得抛异常
    bar_start_ts = [
        datetime(day.year, day.month, day.day, m // 60, m % 60)
        for m in minute_gaps.BAR_START_MINUTES
        if m <= 10 * 60
    ]
    _write_minute(
        tmp_path,
        "stock",
        day,
        pl.concat(
            [
                _make_minute_df(s_active, day, timestamps=bar_start_ts),
                _make_minute_df(s_suspended, day, timestamps=bar_start_ts[:5], volume=0.0, amount=0.0),
            ]
        ),
    )
    _declare_convention(part, "bar_start")
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [s_active], now) == 0
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [], now) == 0
    _declare_convention(part, "bar_end")

    holed = ts[:-1]
    _write_minute(
        tmp_path,
        "stock",
        day,
        pl.concat(
            [
                _make_minute_df(s_active, day, timestamps=holed),
                _make_minute_df(s_suspended, day, timestamps=ts[:5], volume=0.0, amount=0.0),
            ]
        ),
    )
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [s_active], now) == 1
    assert minute_gaps.count_remaining_gaps(stock_dir, day, [], now) == 1


def test_r3_p2_1_empty_part_parquet_without_meta_allows_repair_without_double_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P2-1: 0 行空 part.parquet 不判 unknown、不双倍读 Parquet，repair 正常触发补拉。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    empty = pl.DataFrame(
        schema={
            "symbol": pl.String,
            "datetime": pl.Datetime,
            "open": pl.Float64,
            "high": pl.Float64,
            "low": pl.Float64,
            "close": pl.Float64,
            "volume": pl.Float64,
            "amount": pl.Float64,
        }
    )
    part = _write_minute(tmp_path, "stock", day, empty)
    assert not (part.parent / "minute-convention.json").exists()

    assert minute_coverage.declared_convention_for_frame(part) == ("", False)
    read_calls: list[str] = []
    orig_read = pl.read_parquet
    orig_scan = pl.scan_parquet

    def _count_read(*args, **kwargs):
        read_calls.append("read")
        return orig_read(*args, **kwargs)

    def _count_scan(*args, **kwargs):
        read_calls.append("scan")
        return orig_scan(*args, **kwargs)

    monkeypatch.setattr(pl, "read_parquet", _count_read)
    monkeypatch.setattr(pl, "scan_parquet", _count_scan)
    scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == []
    assert scan["auto_repair_allowed"] is True
    assert len(read_calls) == 3
    assert read_calls.count("scan") == 2
    assert read_calls.count("read") == 1
    monkeypatch.undo()

    def _fake_sync(syms: list[str], target_day: date, asset: str) -> int:
        assert syms == [symbol] and target_day == day and asset == "stock"
        df = _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True))
        _write_minute(tmp_path, asset, day, df)
        return df.height

    repair = minute_gaps.repair_minute_gaps(
        KlineRepository(DataStore(tmp_path)),
        None,
        asset_type="stock",
        dates=[day.isoformat()],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_fake_sync,
    )
    assert repair["status"] == "ok"
    assert repair["rows_written"] == 240
    assert repair["auto_repair_allowed"] is True
    assert repair["remaining_gaps"] == 0


@pytest.mark.parametrize("auction_explicit", [False, True])
def test_r3_p2_2_declared_convention_rejects_out_of_window_timestamp(
    tmp_path: Path,
    auction_explicit: bool,
) -> None:
    """P2-2: 声明 bar_end（含/不含竞价）混入 11:31 一律 unknown，inspect_day 与 scan_minute_gaps 一致。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    ts = [datetime(day.year, day.month, day.day, 9, 31), datetime(day.year, day.month, day.day, 11, 31)]
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=ts))
    _declare_convention(part, "bar_end", auction_explicit=auction_explicit)

    inspected = minute_coverage.refresh_partition_manifest(part)
    assert inspected is not None
    assert inspected["level"] == "unknown"
    assert inspected["bar_convention"] == "unknown"
    assert inspected["checks"]["window_complete"] is False
    scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == [day.isoformat()]
    assert scan["auto_repair_allowed"] is False
    groups = minute_gaps.minute_groups(
        _make_minute_df(symbol, day, timestamps=ts), day, 240, declared="bar_end", auction_explicit=auction_explicit
    )
    assert groups["convention"][0] == "unknown"


def test_r3_p3_2_invalid_or_conflicting_convention_source_fail_closed(tmp_path: Path) -> None:
    """P3-2: 非法或矛盾 convention_source（如 garbage / declared+unknown）一律 fail-closed unknown。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    meta = part.parent / "minute-convention.json"
    cases = [
        {"bar_convention": "bar_end", "convention_source": "garbage", "auction_explicit": False},
        {"bar_convention": "bar_end", "convention_source": "unknown", "auction_explicit": False},
        {"bar_convention": "bar_start", "convention_source": "unknown", "auction_explicit": False},
    ]
    for payload in cases:
        meta.write_text(json.dumps(payload), encoding="utf-8")
        assert minute_coverage.read_bar_convention(part) == ("unknown", minute_coverage.CONVENTION_SOURCE_UNKNOWN, False)
        assert minute_coverage.declared_convention_for_frame(part) == ("unknown", False)
        inspected = minute_coverage.refresh_partition_manifest(part)
        assert inspected is not None
        assert inspected["level"] == "unknown"
        assert inspected["convention_source"] == minute_coverage.CONVENTION_SOURCE_UNKNOWN
        scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
        assert scan["unknown_dates"] == [day.isoformat()]


def test_r2_p1_declared_unknown_short_circuits_inspect_scan_repair(tmp_path: Path) -> None:
    """P1-3: 元数据显式声明 unknown 时严禁退回数据推断，inspect/scan/repair 三处一致。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    _declare_convention(part, "unknown")

    inspected = minute_coverage.refresh_partition_manifest(part)
    assert inspected is not None
    assert inspected["level"] == "unknown"
    assert inspected["bar_convention"] == "unknown"
    assert inspected["convention_source"] == minute_coverage.CONVENTION_SOURCE_UNKNOWN

    scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == [day.isoformat()]
    assert scan["complete_dates"] == []
    assert scan["auto_repair_allowed"] is False

    called: list[object] = []

    def _forbidden_sync(*args, **kwargs):
        called.append((args, kwargs))
        return 1

    repair = minute_gaps.repair_minute_gaps(
        KlineRepository(DataStore(tmp_path)),
        None,
        asset_type="stock",
        dates=[day.isoformat()],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_forbidden_sync,
    )
    assert called == []
    assert repair["rows_written"] == 0
    assert repair["skipped_unknown_dates"] == [day.isoformat()]


@pytest.mark.parametrize(
    ("label", "drop_time", "expected_level", "expected_covered"),
    [
        ("del1130_add0930", datetime(2026, 12, 18, 11, 30), "partial", 239),
        ("del1500_add0930", datetime(2026, 12, 18, 15, 0), "partial", 239),
        ("del1050_add0930", datetime(2026, 12, 18, 10, 50), "partial", 239),
        ("full240_plus0930", None, "full", 240),
    ],
)
def test_r2_p1_auction_explicit_0930_never_counted_in_240(
    tmp_path: Path,
    label: str,
    drop_time: datetime | None,
    expected_level: str,
    expected_covered: int,
) -> None:
    """P1-4: auction_explicit=true 下 09:30 只计 auction_rows，窗口完整性严格按 240 根 bar_end 判定。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    auction = datetime(day.year, day.month, day.day, 9, 30)
    bar_end = _endpoint_table(day, convention="bar_end")
    if drop_time is None:
        ts = [*bar_end, auction]
    else:
        ts = sorted([*bar_end, *([] if drop_time == auction else [auction])])
        ts.remove(drop_time)
    ts.sort()
    assert auction in ts and len(ts) == (240 if drop_time is not None else 241)
    assert len(set(ts) & set(bar_end)) == expected_covered
    if drop_time is not None:
        assert drop_time not in ts
    df = _make_minute_df(symbol, day, timestamps=ts)
    groups = minute_gaps.minute_groups(df, day, 240, declared="bar_end", auction_explicit=True)
    assert groups["convention"][0] == "bar_end"
    assert int(groups["covered"][0]) == expected_covered

    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, df)
    _declare_convention(part, "bar_end", auction_explicit=True)
    result = minute_coverage.refresh_partition_manifest(part)
    assert result is not None
    assert result["level"] == expected_level, label
    assert result["bar_convention"] == "bar_end"
    assert result["auction_explicit"] is True
    assert result["auction_rows"] == 1


def test_r2_p3_11_swap_variants_explicitly_assert_removed_timestamp() -> None:
    """P3-11: 三组端点表反例精确对应「删 11:30 补 09:30」「删 15:00 补 09:30」「仅删 10:50 补 09:30」。"""
    day = date(2026, 12, 18)
    bar_end = _endpoint_table(day, convention="bar_end")
    auction = datetime(day.year, day.month, day.day, 9, 30)
    cases = [
        ("del1130_add0930", datetime(day.year, day.month, day.day, 11, 30), auction),
        ("del1500_add0930", datetime(day.year, day.month, day.day, 15, 0), auction),
        ("del1050_add0930", datetime(day.year, day.month, day.day, 10, 50), auction),
    ]
    for label, dropped, added in cases:
        ts = sorted([t for t in bar_end if t != dropped] + [added])
        assert dropped not in ts, label
        assert added in ts, label
        assert len(ts) == 240 and len(set(ts) & set(bar_end)) == 239, label
        expected_minutes = set(minute_gaps.BAR_END_MINUTES) - {dropped.hour * 60 + dropped.minute}
        assert {stamp.hour * 60 + stamp.minute for stamp in ts if stamp in set(bar_end)} == expected_minutes, label
        groups = minute_gaps.minute_groups(
            _make_minute_df("600001.SH", day, timestamps=ts), day, 240
        )
        assert groups["convention"][0] == "unknown", label
        assert int(groups["covered"][0]) == 0, label


@pytest.mark.parametrize(
    "corrupt",
    [
        "not-json",
        "[]",
        '"bar_end"',
        "{}",
        '{"bar_convention": "BAR_END"}',
        '{"bar_convention": []}',
        '{"bar_convention": {}}',
        '{"bar_convention": "bar_end", "auction_explicit": "false"}',
        '{"bar_convention": "bar_end", "auction_explicit": "true"}',
        '{"bar_convention": "bar_end", "auction_explicit": 1}',
    ],
)
def test_r2_p2_corrupt_convention_meta_fail_closed(tmp_path: Path, corrupt: str) -> None:
    """P2-5/P2-6: 损坏或非法 minute-convention.json（含 auction_explicit 非 bool）一律 fail-closed unknown。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    (part.parent / "minute-convention.json").write_text(corrupt, encoding="utf-8")

    assert minute_coverage.read_bar_convention(part) == ("unknown", minute_coverage.CONVENTION_SOURCE_UNKNOWN, False)
    assert minute_coverage.declared_convention_for_frame(part) == ("unknown", False)
    inspected = minute_coverage.refresh_partition_manifest(part)
    assert inspected is not None
    assert inspected["level"] == "unknown"
    assert inspected["bar_convention"] == "unknown"
    scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == [day.isoformat()]
    assert scan["complete_dates"] == []
    assert scan["auto_repair_allowed"] is False


def test_r2_p2_repair_mixed_partial_and_unknown_respects_real_rows(tmp_path: Path) -> None:
    """P2-7: 多日 repair 混含 partial 与 unknown 时仅跳过 unknown，partial 日保留真实 rows_written/repaired_dates 并复扫回写。"""
    d_partial = date(2026, 12, 17)
    d_unknown = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", d_partial, [(symbol, 1000.0, 10000.0)])
    _write_daily(tmp_path, "stock", d_unknown, [(symbol, 1000.0, 10000.0)])
    part_p = _write_minute(tmp_path, "stock", d_partial, _make_minute_df(symbol, d_partial, timestamps=_full_day_timestamps(d_partial, close_stamped=True)[:100]))
    part_u = _write_minute(tmp_path, "stock", d_unknown, _make_minute_df(symbol, d_unknown, timestamps=_full_day_timestamps(d_unknown, close_stamped=True)))
    _declare_convention(part_p, "bar_end")
    _declare_convention(part_u, "unknown")

    initial = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    minute_gaps.record_gap_scan(tmp_path, "stock", initial)
    assert [g["date"] for g in minute_gaps.load_gap_state(tmp_path, asset_type="stock")["by_asset"]["stock"]["gaps"]] == [d_partial.isoformat()]

    def _fake_sync(syms: list[str], day: date, asset: str) -> int:
        assert day == d_partial
        df = _make_minute_df(syms[0], day, timestamps=_full_day_timestamps(day, close_stamped=True))
        _write_minute(tmp_path, asset, day, df)
        return df.height

    res = minute_gaps.repair_minute_gaps(
        KlineRepository(DataStore(tmp_path)),
        None,
        asset_type="stock",
        dates=[d_partial.isoformat(), d_unknown.isoformat()],
        now=datetime(2026, 12, 21, 16, 0),
        sync_fn=_fake_sync,
    )
    assert res["status"] == "unknown"
    assert res["skipped_unknown_dates"] == [d_unknown.isoformat()]
    assert res["repaired_dates"] == [d_partial.isoformat()]
    assert res["rows_written"] == 240
    assert res["auto_repair_allowed"] is False
    state = minute_gaps.load_gap_state(tmp_path, asset_type="stock")
    assert state["by_asset"]["stock"]["gaps"] == []


def test_r2_p2_scan_endpoint_auto_repair_allowed_false_when_unknown(tmp_path: Path) -> None:
    """P2-8: scan HTTP 端点 unknown_dates 非空时 auto_repair_allowed 必须为 False。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True)))
    _declare_convention(part, "unknown")

    app = FastAPI()
    app.include_router(data_api.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    with TestClient(app, base_url="http://127.0.0.1:3018", client=("127.0.0.1", 50000)) as client:
        resp = client.post("/api/data/minute/gaps/scan", json={"asset_type": "stock"})
        assert resp.status_code == 200
        assert resp.json()["results"]["stock"]["unknown_dates"] == [day.isoformat()]
        assert resp.json()["results"]["stock"]["auto_repair_allowed"] is False


def test_r2_p3_declared_unknown_propagates_to_helper_functions(tmp_path: Path) -> None:
    """P3-9: 声明 unknown 时 partial_session_coverage/count_remaining_gaps/estimate_missing_bars 一致不误判完整。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    df = _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day, close_stamped=True))
    part = _write_minute(tmp_path, "stock", day, df)
    _declare_convention(part, "unknown")

    assert minute_gaps.partial_session_coverage(df, tmp_path / "kline_daily", day, minute_dir=tmp_path / "kline_minute") == 0
    assert minute_gaps.count_remaining_gaps(tmp_path / "kline_minute", day, [symbol], datetime(2026, 12, 21, 16, 0)) == 1
    assert minute_gaps.estimate_missing_bars(df, day, [symbol], datetime(2026, 12, 21, 16, 0), minute_dir=tmp_path / "kline_minute") == 240


def test_r2_p3_unknown_day_scan_preserves_registered_gaps(tmp_path: Path) -> None:
    """P3-10: unknown 日扫描不得清空历史缺口登记。"""
    day = date(2026, 12, 18)
    symbol = "600001.SH"
    _write_daily(tmp_path, "stock", day, [(symbol, 1000.0, 10000.0)])
    part = _write_minute(tmp_path, "stock", day, _make_minute_df(symbol, day, timestamps=_full_day_timestamps(day)[:100]))
    initial = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert len(initial["gaps"]) == 1
    state1 = minute_gaps.record_gap_scan(tmp_path, "stock", initial)
    assert state1["total_gaps"] == 1

    _declare_convention(part, "unknown")
    scan = minute_gaps.scan_minute_gaps(tmp_path / "kline_minute", today=date(2026, 12, 21), now_hm=(16, 0))
    assert scan["unknown_dates"] == [day.isoformat()]
    assert scan["gaps"] == []
    state2 = minute_gaps.record_gap_scan(tmp_path, "stock", scan)
    assert state2["total_gaps"] == 1
    assert state2["by_asset"]["stock"]["gaps"][0]["symbol"] == symbol
    assert state2["by_asset"]["stock"]["gaps"][0]["date"] == day.isoformat()
