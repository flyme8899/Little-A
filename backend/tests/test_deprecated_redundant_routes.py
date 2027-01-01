"""Item 181 PR-C2': 3 条冗余端点仅加 OpenAPI deprecated=True, 路由与行为零破坏。"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import kline_sync, preferences

REPO_ROOT = Path(__file__).resolve().parents[2]
NEWS_PY_SHA256 = "b311fd125d3cf928c1aa7c0a285abea154a773f4689fdb6b61755ef7091e7590"

DEPRECATED_ROUTES = (
    ("post", "/api/kline/sync_batch"),
    ("post", "/api/strategies/ai/generate"),
    ("put", "/api/settings/preferences/mining-schedule"),
)

REPLACEMENT_ROUTES = (
    ("post", "/api/kline/sync"),
    ("post", "/api/strategies/build"),
    ("post", "/api/strategies/ai/iterate"),
    ("patch", "/api/backtest/mining/config"),
    ("post", "/api/custom-signals/ai/generate"),
)


def test_openapi_marks_exact_three_routes_deprecated() -> None:
    spec = app.openapi()
    for method, path in DEPRECATED_ROUTES:
        op = spec["paths"][path][method]
        assert op.get("deprecated") is True, f"{method.upper()} {path} 未标记 deprecated"
        assert "已废弃" in op.get("description", "")

    sync_batch_desc = spec["paths"]["/api/kline/sync_batch"]["post"]["description"]
    assert "POST /api/kline/sync" in sync_batch_desc
    assert "daily-batch" not in sync_batch_desc


def test_replacement_routes_and_frozen_news_not_deprecated() -> None:
    spec = app.openapi()
    for method, path in REPLACEMENT_ROUTES:
        op = spec["paths"][path][method]
        assert op.get("deprecated") is not True, f"非废弃入口 {method.upper()} {path} 被误标 deprecated"

    # daily-batch 是只读查询入口（非同步写替代），同样不得被误标 deprecated
    assert spec["paths"]["/api/kline/daily-batch"]["post"].get("deprecated") is not True

    news_ops = [
        op
        for path, item in spec["paths"].items()
        if path.startswith("/api/news")
        for method, op in item.items()
        if method in {"get", "post", "put", "delete", "patch"}
    ]
    assert news_ops, "OpenAPI 中未找到 /api/news 路由, 断言失去意义"
    assert all(op.get("deprecated") is not True for op in news_ops)

    raw = (REPO_ROOT / "backend/app/api/news.py").read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == NEWS_PY_SHA256


def test_deprecated_routes_still_serve_original_behavior(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.api import strategy as strategy_api

    monkeypatch.setattr(app.state, "repo", object(), raising=False)
    monkeypatch.setattr(
        app.state,
        "capabilities",
        SimpleNamespace(has=lambda c: True, limits=lambda c: None),
        raising=False,
    )

    def fake_sync_batch(symbols, repo, capset, count=250, zero_row_out=None):
        assert count == 30
        if zero_row_out is not None:
            zero_row_out.append("000001.SZ")
        return len(symbols)

    def fake_set_mining_schedule(enabled, weekday, profile):
        return {
            "mining_schedule_enabled": enabled,
            "mining_schedule_weekday": weekday,
            "mining_budget_profile": profile,
        }

    class _FakeGenerator:
        async def generate(self, prompt: str) -> dict:
            return {"prompt": prompt, "generated": True}

    monkeypatch.setattr(kline_sync, "sync_and_persist_daily_batch", fake_sync_batch)
    monkeypatch.setattr(preferences, "set_mining_schedule", fake_set_mining_schedule)
    monkeypatch.setattr(strategy_api, "AIStrategyGenerator", _FakeGenerator)

    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    try:
        resp_kline = client.post("/api/kline/sync_batch?days=30", json=["600000.SH"])
        assert resp_kline.status_code == 200
        assert resp_kline.json() == {
            "symbols": ["600000.SH"],
            "rows_written": 1,
            "zero_row_symbols": ["000001.SZ"],
        }

        resp_ai = client.post("/api/strategies/ai/generate", json={"prompt": "突破20日线"})
        assert resp_ai.status_code == 200
        assert resp_ai.json() == {"prompt": "突破20日线", "generated": True}

        resp_mining = client.put(
            "/api/settings/preferences/mining-schedule",
            json={
                "mining_schedule_enabled": True,
                "mining_schedule_weekday": 1,
                "mining_budget_profile": "strict",
            },
        )
        assert resp_mining.status_code == 200
        assert resp_mining.json() == {
            "mining_schedule_enabled": True,
            "mining_schedule_weekday": 1,
            "mining_budget_profile": "strict",
        }
    finally:
        client.close()
