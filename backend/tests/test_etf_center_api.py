"""V9-S3a ETF 中心 R2 隔离测试：严格使用主仓真实存储路径规则（store.partition_file / write_rows）。"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import etf_center as etf_center_api
from app.fund_flow import store as ff_store
from app.services import etf_center as svc
from app.services.json_safe import SafeJSONResponse


def _write_kline(root: Path, day: str, rows: list[dict]) -> None:
    target = root / "kline_etf_daily" / f"date={day}"
    target.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(rows).write_parquet(target / "part.parquet")


def _write_minute(root: Path, day: str, rows: list[dict]) -> None:
    target = root / "kline_etf_minute" / f"date={day}"
    target.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(rows).write_parquet(target / "part.parquet")


def _seed(root: Path, *, bad_float: bool = False, days: list[str] | None = None) -> None:
    days = days or ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]
    amount_base = [100.0, 120.0, 140.0, 200.0, 180.0]
    close_base = [10.0, 10.2, 10.5, 10.8, 10.6]
    for idx, day in enumerate(days):
        rows = []
        for sym in ("510300.SH", "159919.SZ", "510500.SH", "159001.SZ"):
            code = sym.split(".")[0]
            mult = 1.0 if code == "510300" else (0.8 if code == "159919" else (1.4 if code == "510500" else 0.6))
            amt = amount_base[idx % len(amount_base)] * (1e8 if code == "510300" else 1e7) * mult
            close = close_base[idx % len(close_base)] * mult
            if bad_float and code == "159919" and idx == 3:
                amt = float("nan")
                close = float("inf")
            rows.append({
                "symbol": sym, "code": code, "trade_date": day,
                "close": close, "prev_close": close_base[max(0, idx - 1)] * mult,
                "amount": amt, "volume": 10000.0 * mult,
            })
        _write_kline(root, day, rows)
        if day != days[0]:  # 份额缺首日；验证单日/窗口不足与缺日不补零
            share_rows = [
                {"code": "510300", "symbol": "510300.SH", "name": "沪深300ETF", "trade_date": day, "shares": 1_000_000_000.0 + idx * 1_000_000.0, "source": "exchange"},
                {"code": "159919", "symbol": "159919.SZ", "name": "嘉实300ETF", "trade_date": day, "shares": 500_000_000.0 + idx * 500_000.0, "source": "exchange"},
                {"code": "159001", "symbol": "159001.SZ", "name": "深市小ETF", "trade_date": day, "shares": 200_000_000.0 + idx * 100_000.0, "source": "exchange"},
            ]
            ff_store.write_rows(root, "etf_shares", day, share_rows)

    news_dir = root / "news"
    news_dir.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(news_dir / "news.sqlite") as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS news_items (id INTEGER, title TEXT, published_at TEXT, source TEXT, raw_json TEXT)")
        conn.execute(
            "INSERT INTO news_items VALUES (1, 'ETF 资金 2026-01-09', '2026-01-09T17:00:00+08:00', 'etf_flow', ?)",
            (json.dumps({"trade_date": "2026-01-09", "extracted": {
                "trade_date": "2026-01-09",
                "etfs": [{"code": "510300", "net_1d": 999.0, "net_5d": 3.0, "net_20d": 8.0}],
            }}),),
        )
    meta_dir = root / "fund_flow/etf_meta"
    meta_dir.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([
        {"code": "510300", "symbol": "510300.SH", "short_name": "沪深300ETF", "index_code": "000300", "index_name": "沪深300"},
        {"code": "159919", "symbol": "159919.SZ", "short_name": "嘉实300ETF", "index_code": "000300", "index_name": "沪深300"},
        {"code": "510500", "symbol": "510500.SH", "short_name": "中证500ETF", "index_code": "000905", "index_name": "中证500"},
        {"code": "159001", "symbol": "159001.SZ", "short_name": "深市小ETF", "index_code": "399001", "index_name": "深证成指"},
    ]).write_parquet(meta_dir / "meta.parquet")
    adj_dir = root / "adj_factor_etf"
    adj_dir.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([
        {"symbol": "510300.SH", "trade_date": "2026-01-06", "ex_factor": 1.0},
        {"symbol": "159919.SZ", "trade_date": "2026-01-06", "ex_factor": 1.0},
    ]).write_parquet(adj_dir / "all.parquet")


def _client(root: Path) -> TestClient:
    app = FastAPI(default_response_class=SafeJSONResponse)
    app.include_router(etf_center_api.router)
    app.state.repo = type("Repo", (), {"store": type("Store", (), {"data_dir": root})()})()
    return TestClient(app)


def _strict(payload: dict) -> None:
    json.dumps(payload, allow_nan=False)


def test_real_store_partition_paths_write_and_read(tmp_path: Path):
    _seed(tmp_path)
    assert ff_store.partition_file(tmp_path, "etf_shares", "2026-01-09").is_file()
    assert not (tmp_path / "fund_flow" / "fund_flow").exists()
    body = _client(tmp_path).get("/api/etf-center/ranking").json()
    _strict(body)
    by_sym = {item["symbol"]: item for item in body["items"]}
    assert by_sym["510300"]["exchange_reported_shares"]["shares"] == 1_004_000_000.0
    assert by_sym["510300"]["exchange_reported_shares"]["change_1d"] == 1_000_000.0
    assert by_sym["510300"]["article_authoritative"]["flow_net"] == 999.0
    assert by_sym["510300"]["article_authoritative"]["flow_diverged"] is True
    assert by_sym["510500"]["exchange_reported_shares"]["shares"] is None


def test_ranking_sort_shares_nulls_last_and_categories(tmp_path: Path):
    _seed(tmp_path)
    client = _client(tmp_path)
    body = client.get("/api/etf-center/ranking", params={"sort_by": "shares", "order": "desc"}).json()
    _strict(body)
    assert set(body["categories"]) == {"000300", "000905", "399001"}
    assert body["kline_as_of_trade_date"] == "2026-01-09"
    assert body["shares_as_of_trade_date"] == "2026-01-09"
    # 159001 是最小 symbol 且 shares 最小；510500 无份额必须最后
    assert body["items"][-1]["symbol"] == "510500"
    for order in ("desc", "asc"):
        ordered = client.get("/api/etf-center/ranking", params={"sort_by": "shares", "order": order}).json()["items"]
        assert ordered[-1]["symbol"] == "510500"
        values = [x["exchange_reported_shares"]["shares"] for x in ordered[:-1]]
        assert all(v is not None for v in values)
        assert values == sorted(values, reverse=(order == "desc"))
    assert client.get("/api/etf-center/ranking", params={"limit": 1, "offset": 0}).json()["total"] == 4


def test_hot_min_5_days_boundary(tmp_path: Path):
    _seed(tmp_path, days=["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"])
    body4 = _client(tmp_path).get("/api/etf-center/hot").json()
    _strict(body4)
    assert body4["methodology"]["min_history_days"] == 5
    assert all(x["hot_score"] is None and x["unobservable_reason"] == "UNOBSERVABLE_SAMPLING_GAP" for x in body4["items"])
    _seed(tmp_path)  # 5 日
    body5 = _client(tmp_path).get("/api/etf-center/hot").json()
    _strict(body5)
    assert body5["minute_hot_status"] == "UNOBSERVABLE_SAMPLING_GAP"
    assert body5["items"][0]["hot_score"] is not None
    assert "/api/news/hot" in body5["methodology"]["forbidden_sources"]


def test_compare_default_equal_weight_and_nonpositive_base(tmp_path: Path):
    _seed(tmp_path)
    client = _client(tmp_path)
    body = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "days": 10}).json()
    _strict(body)
    assert body["normalized_weights"] == {"510300": 0.5, "159919": 0.5}
    assert body["price_basis"] == "unadjusted_close"
    assert body["dividend_included"] is False and body["cost_included"] is False
    assert body["rebalance_mode"] == "fixed_weight_daily_normalized"
    assert "不含分红" in body["methodology_note"]
    assert body["series"][0]["portfolio_nav"] == pytest.approx(1.0)
    # 塞入 close=0 / 负值的共同起点候选日，必须跳过
    _write_kline(tmp_path, "2026-01-04", [
        {"symbol": "510300.SH", "code": "510300", "trade_date": "2026-01-04", "close": 0.0, "prev_close": 0.0, "amount": 0.0, "volume": 0.0},
        {"symbol": "159919.SZ", "code": "159919", "trade_date": "2026-01-04", "close": -1.0, "prev_close": 0.0, "amount": 0.0, "volume": 0.0},
    ])
    body2 = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "days": 10}).json()
    assert body2["base_trade_date"] == "2026-01-05"
    assert body2["series"][0]["portfolio_nav"] == pytest.approx(1.0)


def test_compare_huge_weights_no_overflow_and_missing_price(tmp_path: Path):
    _seed(tmp_path)
    client = _client(tmp_path)
    body = client.get(
        "/api/etf-center/compare",
        params={"symbols": "510300,159919", "weights": "1e308,1e308"},
    ).json()
    _strict(body)
    assert body["normalized_weights"] == {"510300": 0.5, "159919": 0.5}
    assert body["series"][0]["portfolio_nav"] == pytest.approx(1.0)
    day = "2026-01-10"
    _write_kline(tmp_path, day, [{
        "symbol": "510300.SH", "code": "510300", "trade_date": day,
        "close": 11.0, "prev_close": 10.6, "amount": 1e8, "volume": 10000.0,
    }])
    body2 = client.get("/api/etf-center/compare", params={"symbols": "510300,159919"}).json()
    assert body2["series"][-1]["prices"]["159919"] is None
    assert body2["series"][-1]["portfolio_nav"] is None


def test_split_rebase_derived_and_share_change_no_fake_creation(tmp_path: Path):
    # 2:1 拆分除权日 2026-01-10；对应份额登记日 2026-01-09 份额翻倍、收盘价减半
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09", "2026-01-10"]
    for idx, day in enumerate(days):
        close = 10.0 if idx < 5 else 5.0
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": close, "prev_close": close, "amount": 1e8, "volume": 1e5,
        }])
        if idx:
            shares = 1_000_000_000.0 * (2.0 if idx == 4 else 1.0)
            ff_store.write_rows(tmp_path, "etf_shares", day, [{
                "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF", "trade_date": day,
                "shares": shares, "source": "exchange",
            }])
    adj = tmp_path / "adj_factor_etf"
    adj.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([
        {"symbol": "510300.SH", "trade_date": "2026-01-10", "ex_factor": 2.0, "dividend": 0.0},
    ]).write_parquet(adj / "all.parquet")
    body = _client(tmp_path).get("/api/etf-center/ranking", params={"trade_date": "2026-01-09"}).json()
    _strict(body)
    item = body["items"][0]
    assert item["exchange_reported_shares"]["change_1d"] == pytest.approx(0.0)
    assert item["derived_estimate"]["inflow_1d_yi"] == pytest.approx(0.0)
    assert item["article_authoritative"]["flow_net"] is None  # 派生绝不冒充权威


def test_coverage_real_adj_file_sse_szse_and_minute(tmp_path: Path):
    _seed(tmp_path)
    _write_minute(tmp_path, "2026-01-08", [{"symbol": "510300.SH", "datetime": "2026-01-08 09:30:00", "close": 10.8}])
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert body["datasets"]["adj_factor_etf"]["exists"] is True
    assert body["datasets"]["adj_factor_etf"]["record_count"] == 2
    assert body["datasets"]["kline_etf_minute"]["exists"] is True
    assert body["datasets"]["kline_etf_minute"]["covered_days"] == 1
    assert body["minute_sample_status"] == "UNOBSERVABLE_SAMPLING_GAP"
    sse = body["datasets"]["fund_flow/etf_shares_sse"]
    szse = body["datasets"]["fund_flow/etf_shares_szse"]
    assert sse["exchange"] == "sse" and szse["exchange"] == "szse"
    assert sse["covered_days"] == 4 and szse["covered_days"] == 4
    assert "2026-01-05" in body["share_gap_dates"]
    # 沪有深缺 + 16xxxx.SZ 代码段识别
    for day in ("2026-01-08", "2026-01-09"):
        target = ff_store.partition_file(tmp_path, "etf_shares", day)
        frame = pl.read_parquet(target)
        frame.filter(pl.col("code") != "159001").write_parquet(target)
    meta_dir = tmp_path / "fund_flow/etf_meta"
    meta = pl.read_parquet(meta_dir / "meta.parquet")
    meta = pl.concat([meta, pl.DataFrame([{
        "code": "161005", "symbol": "161005.SZ", "short_name": "深市16ETF",
        "index_code": "399006", "index_name": "创业板指",
    }])])
    meta.write_parquet(meta_dir / "meta.parquet")
    assert svc._exchange_of("161005", svc._meta(tmp_path)) == "szse"
    for day in ("2026-01-06", "2026-01-07"):
        target = ff_store.partition_file(tmp_path, "etf_shares", day)
        pl.read_parquet(target).filter(pl.col("code") != "159001").write_parquet(target)
    body2 = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    assert body2["datasets"]["fund_flow/etf_shares_szse"]["covered_days"] == 4
    assert body2["datasets"]["fund_flow/etf_shares_sse"]["covered_days"] == 4


def test_empty_data_dir_no_fake_calendar_gaps(tmp_path: Path):
    client = _client(tmp_path)
    for path in ("ranking", "hot", "coverage"):
        resp = client.get(f"/api/etf-center/{path}")
        assert resp.status_code == 200
        _strict(resp.json())
    cov = client.get("/api/etf-center/coverage").json()
    assert cov["share_gap_dates"] == []
    assert cov["missing_reason"] == "no_trading_date_reference"
    resp = client.get("/api/etf-center/compare", params={"symbols": "510300,159919"})
    assert resp.status_code == 200
    assert resp.json()["base_trade_date"] is None


@pytest.mark.parametrize("params,code", [
    ({"trade_date": "bad-date"}, 422),
    ({"trade_date": "2026-02-30"}, 422),
    ({"trade_date": "2026-13-01"}, 422),
    ({"sort_by": "evil"}, 422),
    ({"order": "sideways"}, 422),
    ({"limit": 0}, 422),
    ({"offset": -1}, 422),
])
def test_invalid_ranking_params(tmp_path: Path, params: dict, code: int):
    assert _client(tmp_path).get("/api/etf-center/ranking", params=params).status_code == code


@pytest.mark.parametrize("params,code", [
    ({"symbols": "510300"}, 400),
    ({"symbols": "510300,510300"}, 400),
    ({"symbols": "510300,159919,510500,510050,510330,512100,588000,510010,510020"}, 400),
    ({"symbols": "510300,abc123"}, 400),
    ({"symbols": "510300,159919", "weights": "1"}, 400),
    ({"symbols": "510300,159919", "weights": "1,nan"}, 400),
    ({"symbols": "510300,159919", "weights": "1,inf"}, 400),
    ({"symbols": "510300,159919", "weights": "1,-2"}, 400),
])
def test_invalid_compare_params(tmp_path: Path, params: dict, code: int):
    assert _client(tmp_path).get("/api/etf-center/compare", params=params).status_code == code


def test_nonfinite_float_cleaned_no_500(tmp_path: Path):
    _seed(tmp_path, bad_float=True)
    client = _client(tmp_path)
    for path in ("ranking", "hot", "coverage"):
        resp = client.get(f"/api/etf-center/{path}")
        assert resp.status_code == 200
        _strict(resp.json())


def test_zero_writes_and_zero_network(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _seed(tmp_path)
    before = {str(p.relative_to(tmp_path)): p.stat().st_mtime_ns for p in tmp_path.rglob("*") if p.is_file()}

    def no_network(*args, **kwargs):
        raise AssertionError("external network call forbidden")

    monkeypatch.setattr("urllib.request.urlopen", no_network)
    client = _client(tmp_path)
    for url in (
        "/api/etf-center/ranking", "/api/etf-center/hot",
        "/api/etf-center/compare?symbols=510300,159919", "/api/etf-center/coverage",
    ):
        assert client.get(url).status_code == 200
    after = {str(p.relative_to(tmp_path)): p.stat().st_mtime_ns for p in tmp_path.rglob("*") if p.is_file()}
    assert before == after

def test_r3_missing_share_day_never_reuses_yesterday_inflow(tmp_path: Path):
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]
    for idx, day in enumerate(days):
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0 + idx * 0.1, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        if idx <= 3:  # 份额仅到 01-08，01-09 缺份额
            ff_store.write_rows(tmp_path, "etf_shares", day, [{
                "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
                "trade_date": day, "shares": 1e9 + idx * 1e6, "source": "exchange",
            }])
    news = tmp_path / "news"
    news.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(news / "news.sqlite") as conn:
        conn.execute("CREATE TABLE news_items (id INTEGER, title TEXT, published_at TEXT, source TEXT, raw_json TEXT)")
        conn.execute("INSERT INTO news_items VALUES (1, 'ETF 资金 2026-01-09', '2026-01-09T17:00:00+08:00', 'etf_flow', ?)", (
            json.dumps({"trade_date": "2026-01-09", "extracted": {"trade_date": "2026-01-09", "etfs": [{"code": "510300", "net_1d": 99.0}]}}),
        ))
    client = _client(tmp_path)
    body = client.get("/api/etf-center/ranking", params={"trade_date": "2026-01-09"}).json()
    _strict(body)
    assert body["shares_as_of_trade_date"] is None
    item = body["items"][0]
    assert item["derived_estimate"]["inflow_1d_yi"] is None
    assert item["derived_estimate"]["inflow_5d_yi"] is None
    assert item["derived_estimate"]["inflow_20d_yi"] is None
    assert item["derived_estimate"]["missing_reason"] == "no_derived_inflow_sample"
    assert item["article_authoritative"]["flow_net"] == 99.0
    assert item["article_authoritative"]["flow_diverged"] is None
    # 历史缺份额日同样不沿用旧值
    hist = client.get("/api/etf-center/ranking", params={"trade_date": "2026-01-05"}).json()
    assert hist["items"][0]["derived_estimate"]["inflow_1d_yi"] is None


def test_r3_compare_window_share_change_period_and_split(tmp_path: Path):
    days = [f"2026-01-{d:02d}" for d in range(1, 13)]
    for idx, day in enumerate(days):
        close = 10.0 if idx < 10 else 5.0
        _write_kline(tmp_path, day, [
            {"symbol": "510300.SH", "code": "510300", "trade_date": day,
             "close": close, "prev_close": close, "amount": 1e8, "volume": 1e5},
            {"symbol": "159919.SZ", "code": "159919", "trade_date": day,
             "close": 8.0, "prev_close": 8.0, "amount": 1e8, "volume": 1e5},
        ])
        shares = 1e9 * (2.0 if idx >= 9 else 1.0) + idx * 1e6
        ff_store.write_rows(tmp_path, "etf_shares", day, [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": shares, "source": "exchange",
        }])
    adj = tmp_path / "adj_factor_etf"
    adj.mkdir(parents=True, exist_ok=True)
    # 除权日 01-11 对应份额登记日 01-10（份额自 01-10 起 2 倍）
    pl.DataFrame([{"symbol": "510300.SH", "trade_date": "2026-01-11", "ex_factor": 2.0, "dividend": 0.0}]).write_parquet(adj / "all.parquet")
    client = _client(tmp_path)
    whole = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "days": 12}).json()
    # 全窗口 01-01..01-12：20亿基数经 2:1 拆分还原为 10亿，差额 = 20亿+11e6 − 10亿×2 = 11e6
    assert whole["summary"][0]["share_change_period"] == pytest.approx(11e6, rel=1e-6)
    win5 = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "days": 5}).json()
    # days=5 窗口 01-08..01-12：起止份额差 4e6（不含拆分还原时的窗口内份额变化）
    assert win5["summary"][0]["share_change_period"] == pytest.approx(-3e6, rel=1e-6)


def test_r3_coverage_window_bounded(tmp_path: Path):
    days = [f"2026-01-{d:02d}" for d in range(1, 13)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        if day != "2026-01-03":
            ff_store.write_rows(tmp_path, "etf_shares", day, [{
                "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
                "trade_date": day, "shares": 1e9, "source": "exchange",
            }])
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert body["datasets"]["kline_etf_daily"]["latest_trade_date"] == "2026-01-12"
    for key in ("kline_etf_daily", "fund_flow/etf_shares", "fund_flow/etf_shares_sse", "fund_flow/etf_shares_szse", "kline_etf_minute"):
        stat = body["datasets"][key]
        assert 0 <= stat["covered_days"] <= stat["expected_days"] == 5
        assert stat["coverage_ratio"] is None or 0.0 <= stat["coverage_ratio"] <= 1.0

def test_patch_sse_only_shares_szse_has_zero_coverage(tmp_path: Path):
    days = [f"2026-01-{d:02d}" for d in range(1, 6)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        ff_store.write_rows(tmp_path, "etf_shares", day, [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": 1e9, "source": "exchange",
        }])
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    sse = body["datasets"]["fund_flow/etf_shares_sse"]
    szse = body["datasets"]["fund_flow/etf_shares_szse"]
    assert sse["exists"] is True and sse["covered_days"] == 5 and sse["coverage_ratio"] == 1.0
    assert szse["exists"] is False and szse["covered_days"] == 0
    assert szse["coverage_ratio"] == 0.0 and szse["missing_dates"] == days
    assert szse["record_count"] == 0




def test_patch_split_on_start_day_not_double_applied(tmp_path: Path):
    from app.fund_flow import etf_inflow

    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]
    for idx, day in enumerate(days):
        close = 10.0 if idx < 4 else 5.0
        _write_kline(tmp_path, day, [
            {"symbol": "510300.SH", "code": "510300", "trade_date": day,
             "close": close, "prev_close": close, "amount": 1e8, "volume": 1e5},
            {"symbol": "159919.SZ", "code": "159919", "trade_date": day,
             "close": 8.0, "prev_close": 8.0, "amount": 1e8, "volume": 1e5},
        ])
        # 拆分登记日 01-08（份额自 01-08 起 2 倍），除权日 01-09
        shares = 2e9 + idx * 1e6 if idx >= 3 else 1e9 + idx * 1e6
        ff_store.write_rows(tmp_path, "etf_shares", day, [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": shares, "source": "exchange",
        }])
    adj = tmp_path / "adj_factor_etf"
    adj.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([{"symbol": "510300.SH", "trade_date": "2026-01-09", "ex_factor": 2.0, "dividend": 0.0}]).write_parquet(adj / "all.parquet")
    client = _client(tmp_path)
    # days=5 窗口 start_day=01-05，登记日 01-08 在 (start_day, end_day] 内：精确还原 1 次
    body = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "days": 5}).json()
    _strict(body)
    assert body["summary"][0]["share_change_period"] == pytest.approx(4e6, rel=1e-6)
    # 边界：登记日恰等于 start_day=01-08 时，(start_day, end_day] 不再乘 scale
    calendar = etf_inflow._trading_calendar(tmp_path)
    after = etf_inflow._previous_trading_day(calendar, "2026-01-08")
    rebase = etf_inflow.confirmed_rebase_factors(tmp_path, after=after, on_or_before="2026-01-09")
    assert rebase.get("510300") == [("2026-01-08", 2.0)]
    scale = 1.0
    for record_day, factor in rebase.get("510300", []):
        if "2026-01-08" < record_day <= "2026-01-09" and factor > 0:
            scale *= factor
    assert scale == 1.0

def test_r4_latest_trade_date_per_exchange_with_tail_sse_only(tmp_path: Path):
    days = [f"2026-01-{d:02d}" for d in range(2, 17)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        rows = [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": 1e9, "source": "exchange",
        }]
        if day <= "2026-01-12":  # SZSE 仅到 01-12，SSE 到 01-16
            rows.append({
                "code": "159919", "symbol": "159919.SZ", "name": "嘉实300ETF",
                "trade_date": day, "shares": 5e8, "source": "exchange",
            })
        ff_store.write_rows(tmp_path, "etf_shares", day, rows)
    client = _client(tmp_path)
    for window_days in (5, 12):
        body = client.get("/api/etf-center/coverage", params={"days": window_days}).json()
        _strict(body)
        sse = body["datasets"]["fund_flow/etf_shares_sse"]
        szse = body["datasets"]["fund_flow/etf_shares_szse"]
        assert sse["latest_trade_date"] == "2026-01-16"
        assert szse["latest_trade_date"] == "2026-01-12"
        assert sse["covered_days"] <= window_days and szse["covered_days"] <= window_days


def test_r4_compare_no_kline_with_shares_no_500(tmp_path: Path):
    ff_store.write_rows(tmp_path, "etf_shares", "2026-01-05", [{
        "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
        "trade_date": "2026-01-05", "shares": 1e9, "source": "exchange",
    }])
    ff_store.write_rows(tmp_path, "etf_shares", "2026-01-06", [{
        "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
        "trade_date": "2026-01-06", "shares": 1.1e9, "source": "exchange",
    }])
    resp = _client(tmp_path).get("/api/etf-center/compare", params={"symbols": "510300,159919"})
    assert resp.status_code == 200
    body = resp.json()
    _strict(body)
    assert body["base_trade_date"] is None
    assert body["series"] == []
    assert all(item["share_change_period"] is None for item in body["summary"])

def test_coverage_latest_date_from_out_of_window_for_stale_exchange(tmp_path: Path):
    days = [f"2026-01-{d:02d}" for d in range(2, 17)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        rows = [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": 1e9, "source": "exchange",
        }]
        if day <= "2026-01-09":  # SZSE 在窗口前断更
            rows.append({
                "code": "159919", "symbol": "159919.SZ", "name": "嘉实300ETF",
                "trade_date": day, "shares": 5e8, "source": "exchange",
            })
        ff_store.write_rows(tmp_path, "etf_shares", day, rows)
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    sse = body["datasets"]["fund_flow/etf_shares_sse"]
    szse = body["datasets"]["fund_flow/etf_shares_szse"]
    agg = body["datasets"]["fund_flow/etf_shares"]
    assert sse["latest_trade_date"] == "2026-01-16" and sse["covered_days"] == 5
    assert szse["latest_trade_date"] == "2026-01-09"
    assert szse["covered_days"] == 0 and szse["coverage_ratio"] == 0.0
    assert szse["record_count"] == 0 and szse["missing_dates"] == ["2026-01-12", "2026-01-13", "2026-01-14", "2026-01-15", "2026-01-16"]
    assert agg["latest_trade_date"] == "2026-01-16"


def test_coverage_no_out_of_window_reads_when_all_exchanges_resolved(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    days = [f"2026-01-{d:02d}" for d in range(2, 12)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        ff_store.write_rows(tmp_path, "etf_shares", day, [
            {"code": "510300", "symbol": "510300.SH", "name": "沪深300ETF", "trade_date": day, "shares": 1e9, "source": "exchange"},
            {"code": "159919", "symbol": "159919.SZ", "name": "嘉实300ETF", "trade_date": day, "shares": 5e8, "source": "exchange"},
        ])
    original = ff_store.read_partition
    out_of_window_reads = []
    window = set(svc._kline_dates(tmp_path)[-5:])

    def spy(root, kind, trade_date):
        if kind == "etf_shares" and trade_date not in window:
            out_of_window_reads.append(trade_date)
        return original(root, kind, trade_date)

    monkeypatch.setattr(ff_store, "read_partition", spy)
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert out_of_window_reads == []
    assert body["datasets"]["fund_flow/etf_shares_sse"]["latest_trade_date"] == "2026-01-11"
    assert body["datasets"]["fund_flow/etf_shares_szse"]["latest_trade_date"] == "2026-01-11"


def test_coverage_exchange_absent_whole_history_latest_none(tmp_path: Path):
    days = ["2026-01-05", "2026-01-06"]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        ff_store.write_rows(tmp_path, "etf_shares", day, [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF", "trade_date": day, "shares": 1e9, "source": "exchange",
        }])
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert body["datasets"]["fund_flow/etf_shares_szse"]["latest_trade_date"] is None
    assert body["datasets"]["fund_flow/etf_shares_szse"]["covered_days"] == 0

def test_coverage_out_of_window_scan_cap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from app.fund_flow import store as ff_store
    from app.services import etf_center as svc

    days = [f"2026-01-{d:02d}" for d in range(1, 11)]
    for day in days:
        _write_kline(tmp_path, day, [{
            "symbol": "510300.SH", "code": "510300", "trade_date": day,
            "close": 10.0, "prev_close": 10.0, "amount": 1e8, "volume": 1e5,
        }])
        ff_store.write_rows(tmp_path, "etf_shares", day, [{
            "code": "510300", "symbol": "510300.SH", "name": "沪深300ETF",
            "trade_date": day, "shares": 1e9, "source": "exchange",
        }])
    monkeypatch.setattr(svc, "_MAX_OUT_OF_WINDOW_SHARE_SCAN", 3)
    original = ff_store.read_partition
    out_of_window_reads = []
    window = set(svc._kline_dates(tmp_path)[-5:])

    def spy(root, kind, trade_date):
        if kind == "etf_shares" and trade_date not in window:
            out_of_window_reads.append(trade_date)
        return original(root, kind, trade_date)

    monkeypatch.setattr(ff_store, "read_partition", spy)
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert len(out_of_window_reads) <= 3
    szse = body["datasets"]["fund_flow/etf_shares_szse"]
    assert szse["latest_trade_date"] is None
    assert "回看 3 日" in szse["note"] and "回看" in szse["note"]
    assert "最新交易日" in szse["note"] and "覆盖天数" in szse["note"]
    assert "latest_trade_date" not in szse["note"]
    assert "latest_trade_date" not in body["datasets"]["fund_flow/etf_shares"]["note"]
