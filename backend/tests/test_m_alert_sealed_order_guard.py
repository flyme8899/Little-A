"""M-Alert 封单告警回归: 方向分离 / 只认确认封板 / 开板清旧量 / 五态单列 / 手转股 / 三端一致。

纯离线合成测试, 不触网、不写主库。
"""
from __future__ import annotations

from datetime import date as date_cls
from types import SimpleNamespace

import polars as pl
import pytest

from app.api.monitor_rules import test_ladder as _test_ladder_endpoint
from app.api.screener import limit_ladder as limit_ladder_endpoint
from app.services.depth_service import DepthService
from app.services.quote_service import QuoteService
from app.services.sealed_state import (
    DOWN_STATE_COL,
    DOWN_VOL_COL,
    SEALED_STATE_CONFIRMED,
    SEALED_STATE_NOT_READY,
    SEALED_STATE_OPENED,
    SEALED_STATE_STALE,
    SEALED_STATE_UNCONFIRMED,
    UP_STATE_COL,
    UP_VOL_COL,
    classify_sealed_entry,
    unadjusted_price_expr,
)
from app.strategy.monitor import MonitorRuleEngine

SYM = "000001.SZ"
Q = date_cls(2026, 12, 18)


def _snapshot(*, limit_up: bool = True, limit_down: bool = False) -> pl.DataFrame:
    return pl.DataFrame({
        "symbol": [SYM],
        "name": ["平安银行"],
        "open": [9.0],
        "high": [9.5],
        "low": [8.8],
        "close": [9.0],
        "raw_close": [10.0],
        "change_pct": [10.0 if limit_up else -10.0],
        "volume": [1000000.0],
        "amount": [100000000.0],
        "turnover_rate": [1.5],
        "signal_limit_up": [limit_up],
        "signal_limit_down": [limit_down],
        "signal_broken_limit_up": [False],
        "signal_limit_down_recovery": [False],
        "consecutive_limit_ups": [1 if limit_up else 0],
        "consecutive_limit_downs": [1 if limit_down else 0],
    })


def _rules() -> list[dict]:
    base = {
        "name": "梯队封单", "type": "ladder", "scope": "all", "metric": "sealed_vol",
        "threshold": 100, "cooldown_seconds": 600, "severity": "warn", "enabled": True,
        "symbols": [SYM],
    }
    return [
        {**base, "id": "r_up", "direction": "up"},
        {**base, "id": "r_down", "direction": "down"},
    ]


def _engine(rules: list[dict] | None = None) -> MonitorRuleEngine:
    eng = MonitorRuleEngine()
    eng.set_rules(rules or _rules())
    return eng


def _quote_for(ds) -> QuoteService:
    q = QuoteService.__new__(QuoteService)
    q._app_state = SimpleNamespace(depth_service=ds)
    return q


def _seal(ds: DepthService, *, up: bool, ask1: int, bid1: int) -> None:
    """用 _seal_locked 走真实缓存/状态判定 (不触网)。"""
    data = {SYM: {"ask_volumes": [ask1], "bid_volumes": [bid1], "timestamp": 1000.0}}
    ds._seal_locked(data, [SYM] if up else [], [] if up else [SYM], Q, False)


def _monitor_events(ds, rules: list[dict] | None = None) -> list[dict]:
    q = _quote_for(ds)
    df = q._inject_sealed_vol(_snapshot(), Q)
    return _engine(rules).evaluate(df)


class _MapDepth:
    """直接注入 map 的假 depth (测 unconfirmed / not_ready / stale 口径)。"""

    def __init__(self, up: dict, down: dict, *, ready: bool = True, age: float | None = 1.0):
        self._maps = {False: up, True: down}
        self._ready = ready
        self._age = age

    def get_sealed_map(self, target, is_down=False):
        return dict(self._maps[is_down])

    def is_sealed_ready(self, target):
        return self._ready

    def get_sealed_age(self, target):
        return self._age


class _Repo:
    def __init__(self, tmp_path, snap: pl.DataFrame, as_of=None):
        self.store = SimpleNamespace(data_dir=tmp_path, db=None)
        self._snap = snap
        self._as_of = as_of

    def enriched_latest_date(self):
        return self._as_of

    def get_enriched_latest(self):
        return self._snap, self._as_of

    def get_instruments(self):
        return pl.DataFrame({"symbol": [SYM], "name": ["平安银行"]})

    def execute_all(self, *args, **kwargs):
        return []


class _EngineView:
    def __init__(self, rules):
        self.rules = {r["id"]: r for r in rules}

    def has_rule_type(self, rule_type):
        return any(r.get("type") == rule_type for r in self.rules.values())


def _api_request(tmp_path, ds, snap: pl.DataFrame, rules: list[dict] | None = None):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(
        repo=_Repo(tmp_path, snap, Q),
        depth_service=ds,
        monitor_engine=_EngineView(rules or _rules()),
    )))


def _ladder_row(payload: dict, symbol: str = SYM, direction: str = "up") -> dict:
    rows = [s for t in payload["tiers"] for s in t["stocks"] if s["symbol"] == symbol]
    assert len(rows) == 1
    row = rows[0]
    if direction == "down":
        # down ladder 用同一 payload 结构; 这里仅取 stocks
        return row
    return row


@pytest.fixture()
def patch_ladder(monkeypatch):
    """limit_ladder 绕过 parquet 加载, 直接返回合成 enriched。"""
    def _apply(snap: pl.DataFrame):
        monkeypatch.setattr(
            "app.api.screener.ScreenerService._load_enriched_for_date",
            lambda self, d: snap,
        )
        monkeypatch.setattr(
            "app.api.screener.ScreenerService.load_prior_consecutive",
            lambda self, d, col: pl.DataFrame(),
        )
    return _apply


# ── ① 已开板涨停 (bid1=500, ask1=12, 阈值 100) 零误报 ────────────


def test_opened_up_not_misreported_as_small_seal():
    ds = DepthService()
    _seal(ds, up=True, ask1=12, bid1=500)
    up = ds.get_sealed_map(Q, is_down=False)[SYM]
    down = ds.get_sealed_map(Q, is_down=True)[SYM]
    assert up["state"] == SEALED_STATE_OPENED
    assert up["vol"] is None
    assert down["state"] == SEALED_STATE_UNCONFIRMED

    events = _monitor_events(ds)
    assert events == []


# ── ② 确认涨停且封单 80 手 <= 100 手 精准触发 up 炸板预警 ──────────


def test_confirmed_up_low_seal_triggers_once():
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    events = _monitor_events(ds)
    assert len(events) == 1
    ev = events[0]
    assert ev["rule_id"] == "r_up"
    assert ev["type"] == "炸板预警"
    assert ev["sealed_value"] == 80
    assert "80 手" in ev["message"]
    assert ev["rule_id"] != "r_down"


# ── ③ 镜像: 确认跌停封单 80 手触发 down; 未封跌停零误报 ────────────


def test_confirmed_down_low_seal_triggers_mirror():
    ds = DepthService()
    _seal(ds, up=False, ask1=80, bid1=0)
    events = _monitor_events(ds)
    assert len(events) == 1
    ev = events[0]
    assert ev["rule_id"] == "r_down"
    assert ev["type"] == "翘板预警"
    assert ev["sealed_value"] == 80


def test_unsealed_down_opened_mirror_zero_false_alarm():
    ds = DepthService()
    # 未封跌停: 买一 500 手、卖一 12 手; 旧实现会把 up/down 混压导致误报
    _seal(ds, up=False, ask1=12, bid1=500)
    down = ds.get_sealed_map(Q, is_down=True)[SYM]
    assert down["state"] == SEALED_STATE_OPENED
    assert down["vol"] is None
    assert _monitor_events(ds) == []


# ── ④ 封板 → 开板清旧量 → 重封恢复 ──────────────────────────────


def test_seal_open_reseal_lifecycle_clears_old_volume_then_recovers():
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    assert ds.get_sealed_map(Q, False)[SYM]["state"] == SEALED_STATE_CONFIRMED
    assert ds.get_sealed_map(Q, False)[SYM]["vol"] == 80

    # 开板: 旧量必须清除, 即便买一档仍有 500 手也不能残留 80
    _seal(ds, up=True, ask1=12, bid1=500)
    opened = ds.get_sealed_map(Q, False)[SYM]
    assert opened["state"] == SEALED_STATE_OPENED
    assert opened["vol"] is None
    assert ds._sealed_cache[SYM]["bid1_vol"] is None
    assert _monitor_events(ds) == []

    # 重封: 恢复有效低封单监测
    _seal(ds, up=True, ask1=0, bid1=60)
    resealed = ds.get_sealed_map(Q, False)[SYM]
    assert resealed["state"] == SEALED_STATE_CONFIRMED
    assert resealed["vol"] == 60
    events = _monitor_events(ds)
    assert len(events) == 1
    assert events[0]["sealed_value"] == 60


# ── ⑤ sealed=None / ready=False / age 过期: 单列未知且零误报 ───────


@pytest.mark.parametrize("case, expected_state, ready, age", [
    ("unconfirmed", SEALED_STATE_UNCONFIRMED, True, 1.0),
    ("not_ready", SEALED_STATE_NOT_READY, False, 1.0),
    ("stale", SEALED_STATE_STALE, True, 10_000.0),
])
def test_unknown_not_ready_stale_are_distinct_and_never_fire(case, expected_state, ready, age):
    if case == "unconfirmed":
        up = {SYM: {"sealed": None, "vol": 50, "ready": True, "age": 1.0}}
    elif case == "not_ready":
        up = {SYM: {"sealed": True, "vol": 50, "ready": False, "age": 1.0}}
    else:
        up = {SYM: {"sealed": True, "vol": 50, "ready": True, "age": 10_000.0, "ttl": 60.0}}
    ds = _MapDepth(up, {}, ready=ready, age=age)
    assert classify_sealed_entry(ds.get_sealed_map(Q, False)[SYM])["state"] == expected_state

    q = _quote_for(ds)
    df = q._inject_sealed_vol(_snapshot(), Q)
    row = df.to_dicts()[0]
    assert row[UP_STATE_COL] == expected_state
    assert row[UP_VOL_COL] is None
    assert _engine().evaluate(df) == []


def test_real_depth_service_stale_age_is_separate_from_opened():
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    ds._sealed_fetched_ts -= 10_000.0
    stale = ds.get_sealed_map(Q, False)[SYM]
    assert stale["state"] == SEALED_STATE_STALE
    assert stale["vol"] is None
    assert _monitor_events(ds) == []
    assert ds.get_sealed_map(Q, False)[SYM]["state"] != SEALED_STATE_OPENED


def test_ready_flag_false_forces_not_ready_even_if_entry_says_ready():
    ds = _MapDepth({SYM: {"sealed": True, "vol": 50, "ready": True, "age": 1.0}}, {}, ready=False)
    q = _quote_for(ds)
    row = q._inject_sealed_vol(_snapshot(), Q).to_dicts()[0]
    assert row[UP_STATE_COL] == SEALED_STATE_NOT_READY
    assert row[UP_VOL_COL] is None
    assert _monitor_events(ds) == []


# ── ⑥ 手转股 (×100) 必须用同日未复权现价 ─────────────────────────


def test_sealed_amount_uses_unadjusted_raw_close_and_converts_hands():
    # raw_close=10, close=9 (前复权价); 80 手 * 100 * 10 = 80,000 元
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    rule = {**_rules()[0], "id": "r_amt", "metric": "sealed_amount", "threshold": 80_000}
    events = _monitor_events(ds, [rule])
    assert len(events) == 1
    ev = events[0]
    assert ev["sealed_value"] == 80_000
    assert "8万元" in ev["message"]
    # 若误用前复权 close=9 则会是 72,000
    assert ev["sealed_value"] != 80 * 100 * 9

    # 阈值 79,999 时 raw 口径不触发 (若误用 close 口径 72,000 会错误触发)
    rule_below = {**_rules()[0], "id": "r_amt2", "metric": "sealed_amount", "threshold": 79_999}
    assert _monitor_events(ds, [rule_below]) == []


def test_unadjusted_price_expr_does_not_fallback_when_raw_close_missing_value():
    df_missing_raw = pl.DataFrame({"symbol": [SYM], "close": [9.0]})
    out = df_missing_raw.select(unadjusted_price_expr(df_missing_raw).alias("p")).to_dicts()[0]
    assert out["p"] == 9.0  # 旧帧完全没有 raw_close 列时才兼容回退

    df_null_raw = pl.DataFrame({"symbol": [SYM], "close": [9.0], "raw_close": [None]})
    out2 = df_null_raw.select(unadjusted_price_expr(df_null_raw).alias("p")).to_dicts()[0]
    assert out2["p"] is None  # 有列但缺失时不回退前复权 close


# ── ⑦ 梯队 / 看板 / 告警三端一致 ─────────────────────────────────


def _three_end(ds, tmp_path, snap: pl.DataFrame, *, direction: str = "up", patch_ladder=None):
    if patch_ladder is not None:
        patch_ladder(snap)
    events = _monitor_events(ds)
    test_payload = _test_ladder_endpoint(_api_request(tmp_path, ds, snap))
    limit_payload = limit_ladder_endpoint(
        _api_request(tmp_path, ds, snap), as_of=Q, direction=direction, ext_columns=None
    )
    from app.services.market_overview_builder import build_market_overview

    overview = build_market_overview(_Repo(tmp_path, snap, Q), None, ds, as_of=Q)
    return events, test_payload, limit_payload, overview["limit"]


def test_three_end_opened_up_consistent(tmp_path, patch_ladder):
    snap = _snapshot(limit_up=True)
    ds = DepthService()
    _seal(ds, up=True, ask1=12, bid1=500)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, patch_ladder=patch_ladder)

    assert events == []
    assert test_payload["triggered"] == []
    nt_up = next(x for x in test_payload["not_triggered"] if x["rule_id"] == "r_up")
    assert nt_up["sealed_state"] == SEALED_STATE_OPENED
    assert nt_up["current_sealed_vol"] is None

    row = _ladder_row(limit_payload)
    assert row["status"] == "broken"
    assert row["sealed_status"] == "fake"
    assert row["sealed_state"] == SEALED_STATE_OPENED
    assert row["sealed_vol"] is None
    assert row["sealed_amount"] is None
    assert limit_payload["counts"]["up"] == 0
    assert limit_payload["sealed_counts_up"]["fake"] == 1

    assert limit["limit_up"] == 0
    assert limit["fake_up"] == 1
    assert limit["sealed_ready"] is True


def test_three_end_confirmed_up_low_consistent(tmp_path, patch_ladder):
    snap = _snapshot(limit_up=True)
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, patch_ladder=patch_ladder)

    assert len(events) == 1
    assert events[0]["sealed_value"] == 80
    assert [e["rule_id"] for e in test_payload["triggered"]] == ["r_up"]
    assert test_payload["triggered"][0]["sealed_value"] == 80

    row = _ladder_row(limit_payload)
    assert row["status"] == "limit_up"
    assert row["sealed_status"] == "real"
    assert row["sealed_state"] == SEALED_STATE_CONFIRMED
    assert row["sealed_vol"] == 80
    assert row["sealed_amount"] == 80_000
    assert limit_payload["counts"]["up"] == 1
    assert limit_payload["sealed_counts_up"]["real"] == 1

    assert limit["limit_up"] == 1
    assert limit["fake_up"] == 0


def test_three_end_confirmed_high_volume_no_alert_consistent(tmp_path, patch_ladder):
    snap = _snapshot(limit_up=True)
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=500)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, patch_ladder=patch_ladder)

    assert events == []
    assert test_payload["triggered"] == []
    row = _ladder_row(limit_payload)
    assert row["sealed_status"] == "real"
    assert row["sealed_vol"] == 500
    assert row["sealed_amount"] == 500_000
    assert limit["limit_up"] == 1
    assert limit["fake_up"] == 0


@pytest.mark.parametrize("case, expected_state, ready", [
    ("unconfirmed", SEALED_STATE_UNCONFIRMED, True),
    ("not_ready", SEALED_STATE_NOT_READY, False),
    ("stale", SEALED_STATE_STALE, True),
])
def test_three_end_unknown_states_consistent(tmp_path, patch_ladder, case, expected_state, ready):
    snap = _snapshot(limit_up=True)
    if case == "unconfirmed":
        up = {SYM: {"sealed": None, "vol": 80, "ready": True, "age": 1.0}}
        age = 1.0
    elif case == "not_ready":
        up = {SYM: {"sealed": True, "vol": 80, "ready": False, "age": 1.0}}
        age = 1.0
    else:
        up = {SYM: {"sealed": True, "vol": 80, "ready": True, "age": 10000.0, "ttl": 60.0}}
        age = 10000.0
    ds = _MapDepth(up, {}, ready=ready, age=age)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, patch_ladder=patch_ladder)

    assert events == []
    assert test_payload["triggered"] == []
    nt_up = next(x for x in test_payload["not_triggered"] if x["rule_id"] == "r_up")
    assert nt_up["sealed_state"] == expected_state
    assert nt_up["current_sealed_vol"] is None

    row = _ladder_row(limit_payload)
    assert row["status"] == "limit_up"
    assert row["sealed_status"] == "pending"
    assert row["sealed_state"] == expected_state
    assert row["sealed_vol"] is None
    assert row["sealed_amount"] is None
    assert limit["limit_up"] == 1
    assert limit["fake_up"] == 0


def test_three_end_down_mirror_confirmed_consistent(tmp_path, patch_ladder):
    snap = _snapshot(limit_up=False, limit_down=True)
    ds = DepthService()
    _seal(ds, up=False, ask1=80, bid1=0)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, direction="down", patch_ladder=patch_ladder)

    assert len(events) == 1
    assert events[0]["rule_id"] == "r_down"
    assert [e["rule_id"] for e in test_payload["triggered"]] == ["r_down"]
    assert test_payload["triggered"][0]["sealed_value"] == 80

    row = _ladder_row(limit_payload, direction="down")
    assert row["status"] == "limit_down"
    assert row["sealed_status"] == "real"
    assert row["sealed_state"] == SEALED_STATE_CONFIRMED
    assert row["sealed_vol"] == 80
    assert row["sealed_amount"] == 80_000
    assert limit_payload["counts"]["down"] == 1
    assert limit_payload["sealed_counts_down"]["real"] == 1

    assert limit["limit_down"] == 1
    assert limit["fake_down"] == 0


def test_three_end_down_mirror_opened_consistent(tmp_path, patch_ladder):
    snap = _snapshot(limit_up=False, limit_down=True)
    ds = DepthService()
    _seal(ds, up=False, ask1=12, bid1=500)
    events, test_payload, limit_payload, limit = _three_end(ds, tmp_path, snap, direction="down", patch_ladder=patch_ladder)

    assert events == []
    assert test_payload["triggered"] == []
    nt_down = next(x for x in test_payload["not_triggered"] if x["rule_id"] == "r_down")
    assert nt_down["sealed_state"] == SEALED_STATE_OPENED
    assert nt_down["current_sealed_vol"] is None

    row = _ladder_row(limit_payload, direction="down")
    assert row["status"] == "recovery"
    assert row["sealed_status"] == "fake"
    assert row["sealed_state"] == SEALED_STATE_OPENED
    assert row["sealed_vol"] is None
    assert limit_payload["counts"]["down"] == 0
    assert limit["limit_down"] == 0
    assert limit["fake_down"] == 1


def test_no_depth_data_monitor_safely_downgrades():
    ds = _MapDepth({}, {})
    events = _monitor_events(ds)
    assert events == []


def test_inject_columns_are_direction_separated_no_cross_direction_bleed():
    ds = DepthService()
    _seal(ds, up=True, ask1=0, bid1=80)
    q = _quote_for(ds)
    row = q._inject_sealed_vol(_snapshot(), Q).to_dicts()[0]
    assert row[UP_VOL_COL] == 80
    assert row[UP_STATE_COL] == SEALED_STATE_CONFIRMED
    assert row[DOWN_VOL_COL] is None
    assert row[DOWN_STATE_COL] == SEALED_STATE_UNCONFIRMED
