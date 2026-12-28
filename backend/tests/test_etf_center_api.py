"""V9-S3a ETF 中心纯后端只读端点隔离测试（合成临时 data_dir，零外网、零写生产）。"""
from __future__ import annotations

import json
import math
import sqlite3
from pathlib import Path

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import etf_center as etf_center_api
from app.services import etf_center as svc
from app.services.json_safe import SafeJSONResponse


def _write_part(root: Path, dataset: str, day: str, frame: pl.DataFrame) -> None:
    target = root / dataset / f"date={day}"
    target.mkdir(parents=True, exist_ok=True)
    frame.write_parquet(target / "part.parquet")


def _seed(root: Path, *, bad_float: bool = False) -> None:
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]
    amount_base = [100.0, 120.0, 140.0, 200.0]
    close_base = [10.0, 10.2, 10.5, 10.8]
    for idx, day in enumerate(days):
        rows = []
        for sym in ("510300.SH", "159919.SZ", "510500.SH"):
            code = sym.split(".")[0]
            mult = 1.0 if code == "510300" else (0.8 if code == "159919" else 1.4)
            amt = amount_base[idx] * (1e8 if code == "510300" else 1e7) * mult
            close = close_base[idx] * mult
            if bad_float and code == "159919" and idx == 3:
                amt = float("nan")
                close = float("inf")
            rows.append({
                "symbol": sym, "code": code, "trade_date": day,
                "close": close, "prev_close": close_base[max(0, idx - 1)] * mult,
                "amount": amt, "volume": 10000.0 * mult,
            })
        _write_part(root, "kline_etf_daily", day, pl.DataFrame(rows))
        if day in days[1:]:  # 份额缺首日，验证单日与窗口不足时 change_*d 留空
            share_rows = [
                {"code": "510300", "shares": 1_000_000_000.0 + idx * 1_000_000.0, "source": "exchange"},
                {"code": "159919", "shares": 500_000_000.0 + idx * 500_000.0, "source": "exchange"},
            ]
            _write_part(root, "fund_flow/fund_flow/etf_shares", day, pl.DataFrame(share_rows))
    news_dir = root / "news"
    news_dir.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(news_dir / "news.sqlite") as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS news_items (id INTEGER, title TEXT, published_at TEXT, source TEXT, raw_json TEXT)")
        conn.execute(
            "INSERT INTO news_items VALUES (1, 'ETF 资金 2026-01-08', '2026-01-08T17:00:00+08:00', 'etf_flow', ?)",
            (json.dumps({"trade_date": "2026-01-08", "extracted": {"trade_date": "2026-01-08", "etfs": [{"code": "510300", "net_1d": 1.25, "net_5d": 3.0, "net_20d": 8.0}]}}),),
        )
    meta_dir = root / "fund_flow/etf_meta"  # etf_meta.meta_path 自带 fund_flow 前缀
    meta_dir.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([
        {"code": "510300", "short_name": "沪深300ETF", "index_code": "000300", "index_name": "沪深300"},
        {"code": "159919", "short_name": "嘉实300ETF", "index_code": "000300", "index_name": "沪深300"},
        {"code": "510500", "short_name": "中证500ETF", "index_code": "000905", "index_name": "中证500"},
    ]).write_parquet(meta_dir / "meta.parquet")
    adj_dir = root / "adj_factor_etf"
    adj_dir.mkdir(parents=True, exist_ok=True)
    pl.DataFrame([{"symbol": "510300.SH", "trade_date": "2026-01-06", "ex_factor": 1.0}]).write_parquet(
        adj_dir / "part.parquet"
    )


def _client(root: Path) -> TestClient:
    app = FastAPI(default_response_class=SafeJSONResponse)
    app.include_router(etf_center_api.router)
    app.state.repo = type("Repo", (), {"store": type("Store", (), {"data_dir": root})()})()
    return TestClient(app)


def _strict(payload: dict) -> None:
    json.dumps(payload, allow_nan=False)


def test_ranking_three_caliber_separation_and_nulls_last(tmp_path: Path):
    _seed(tmp_path)
    client = _client(tmp_path)
    resp = client.get("/api/etf-center/ranking", params={"sort_by": "amount", "order": "asc"})
    assert resp.status_code == 200
    body = resp.json()
    _strict(body)
    assert body["schema_version"] == "etf_center_v1"
    assert body["data_frequency"] == "daily_t0_post_close"
    assert body["as_of_trade_date"] == "2026-01-08"
    assert body["deferred_capabilities"] == ["intraday_iopv_premium_discount", "intraday_minute_style_thermometer"]
    assert body["total"] == 3
    items = body["items"]
    assert items[0]["symbol"] == "159919"
    assert items[1]["symbol"] == "510500"
    assert items[2]["symbol"] == "510300"
    top = next(item for item in items if item["symbol"] == "510300")
    assert top["exchange_reported_shares"]["source_kind"] == "exchange_reported_shares"
    assert top["derived_estimate"]["source_kind"] == "derived_estimate"
    assert top["article_authoritative"]["source_kind"] == "article_authoritative"
    assert top["article_authoritative"]["flow_net"] == 1.25
    assert top["derived_estimate"]["inflow_1d_yi"] != 1.25  # 派生绝不覆盖权威
    assert top["exchange_reported_shares"]["change_1d"] is not None
    only_kline = next(item for item in items if item["symbol"] == "510500")
    assert only_kline["exchange_reported_shares"]["shares"] is None
    assert only_kline["exchange_reported_shares"]["change_5d"] is None
    assert only_kline["exchange_reported_shares"]["missing_reason"] is not None
    # nulls last：按 shares 排序无论 asc/desc，无份额的 510500 必须最后
    for order in ("asc", "desc"):
        ordered = client.get("/api/etf-center/ranking", params={"sort_by": "shares", "order": order}).json()["items"]
        assert ordered[-1]["symbol"] == "510500"


def test_hot_objective_methodology_and_missing_policy(tmp_path: Path):
    _seed(tmp_path)
    body = _client(tmp_path).get("/api/etf-center/hot").json()
    _strict(body)
    assert body["minute_hot_status"] == "UNOBSERVABLE_SAMPLING_GAP"
    assert "0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct" in body["methodology"]["formula"]
    assert body["sample_window_days"] == 4
    by_sym = {item["symbol"]: item for item in body["items"]}
    assert by_sym["510500"]["hot_score"] is None
    assert by_sym["510500"]["unobservable_reason"] == "UNOBSERVABLE_SAMPLING_GAP"
    assert by_sym["510300"]["hot_score"] is not None
    assert "/api/news/hot" in body["methodology"]["forbidden_sources"]


def test_compare_normalized_weights_and_missing_portfolio_nav(tmp_path: Path):
    _seed(tmp_path)
    client = _client(tmp_path)
    body = client.get(
        "/api/etf-center/compare",
        params={"symbols": "510300,159919", "weights": "1,3", "days": 10},
    ).json()
    _strict(body)
    assert body["cost_included"] is False
    assert "不含交易成本" in body["methodology_note"]
    assert body["normalized_weights"] == {"510300": 0.25, "159919": 0.75}
    assert body["base_trade_date"] == "2026-01-05"
    assert len(body["summary"]) == 2
    # 造一日仅一只标的收盘，portfolio_nav 必须为 null，绝不静默重配
    day = "2026-01-09"
    _write_part(tmp_path, "kline_etf_daily", day, pl.DataFrame([{
        "symbol": "510300.SH", "code": "510300", "trade_date": day,
        "close": 11.0, "prev_close": 10.8, "amount": 1e8, "volume": 10000.0,
    }]))
    body2 = client.get("/api/etf-center/compare", params={"symbols": "510300,159919", "weights": "1,3"}).json()
    last = body2["series"][-1]
    assert last["trade_date"] == day
    assert last["prices"]["159919"] is None
    assert last["portfolio_nav"] is None


def test_coverage_datasets_and_minute_gap(tmp_path: Path):
    _seed(tmp_path)
    body = _client(tmp_path).get("/api/etf-center/coverage", params={"days": 5}).json()
    _strict(body)
    assert body["minute_sample_status"] == "UNOBSERVABLE_SAMPLING_GAP"
    assert body["datasets"]["kline_etf_daily"]["covered_days"] == 4
    assert body["datasets"]["fund_flow/etf_shares"]["covered_days"] == 3
    assert "2026-01-05" in body["share_gap_dates"]
    assert "fund_flow/etf_shares_sse" in body["datasets"]
    assert "fund_flow/etf_shares_szse" in body["datasets"]
    assert body["datasets"]["etf_meta"]["exists"] is True
    assert body["datasets"]["adj_factor_etf"]["exists"] is True


def test_empty_data_dir_graceful(tmp_path: Path):
    client = _client(tmp_path)
    for path in ("ranking", "hot", "coverage"):
        resp = client.get(f"/api/etf-center/{path}")
        assert resp.status_code == 200
        _strict(resp.json())
    resp = client.get("/api/etf-center/compare", params={"symbols": "510300,159919"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["base_trade_date"] is None
    assert body["series"] == []
    assert body["missing_reason"] == "no_common_valid_trade_date"


@pytest.mark.parametrize("params,code", [
    ({"trade_date": "bad-date"}, 422),
    ({"sort_by": "evil"}, 422),
    ({"order": "sideways"}, 422),
    ({"limit": 0}, 422),
    ({"limit": 999}, 422),
    ({"offset": -1}, 422),
])
def test_invalid_ranking_params(tmp_path: Path, params: dict, code: int):
    assert _client(tmp_path).get("/api/etf-center/ranking", params=params).status_code == code


@pytest.mark.parametrize("params,code", [
    ({"symbols": "510300"}, 400),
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
    assert math.isnan(float("nan"))  # 仅确保测试环境浮点语义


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


def test_service_direct_strict_json_never_nan(tmp_path: Path):
    assert svc.SCHEMA_VERSION == "etf_center_v1"
    assert svc._safe({"x": float("nan"), "y": float("inf")}) == {"x": None, "y": None}
