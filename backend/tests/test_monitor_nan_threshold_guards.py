"""Item 112 监控四处边界缺陷回归测试 (纯离线合成, 不触网、不碰真实数据目录)。

覆盖:
1. QuoteService 快照差值 amount/volume 合法性、None 语义与 stop/pause/resume 基线清理。
2. volume_delta 规则 metric=amount 缺列不回退手数列 + 有限值守卫。
3. _build_condition_mask 浮点有限值守卫、change_pct round(12) 临界保护与非有限阈值拒绝。
4. monitor_rules API / strategy.validate 统一 _finite_number 阈值校验 (拒绝 bool/NaN/±inf/非数值)。
"""
from __future__ import annotations

import json
from datetime import date
from unittest.mock import MagicMock

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import monitor_rules as monitor_rules_api
from app.strategy import monitor_rules
from app.strategy.monitor import MonitorRuleEngine, _build_condition_mask

SYM_A = "600000.SH"
SYM_B = "000001.SZ"


# ── 1. QuoteService 差值与生命周期 ─────────────────────────

def _qs(monkeypatch, *, continuous: bool = True):
    from app.services.quote_service import QuoteService

    qs = QuoteService.__new__(QuoteService)
    qs._prev_stock_volume = None
    qs._vol_regress_counts = {}
    qs._amt_regress_counts = {}
    qs._prev_volume_fetched_at = None
    qs._prev_volume_date = None
    qs._volume_delta = {}
    qs._volume_delta_span_s = 0.0
    qs._thread = None
    qs._running = True
    qs._enabled = True
    qs._paused = False
    monkeypatch.setattr(QuoteService, "_is_continuous_trading", lambda self: continuous)
    monkeypatch.setattr(QuoteService, "_continuous_session_start_ms", staticmethod(lambda: 0.0))
    monkeypatch.setattr("app.services.quote_service.cn_today", lambda: date(2026, 12, 28))
    return qs


@pytest.mark.parametrize(
    "bad_amt",
    [None, "bad", True, False, float("nan"), float("inf"), float("-inf"), -1.0],
    ids=["none", "str", "true", "false", "nan", "inf", "-inf", "neg"],
)
def test_amount_invalid_stored_none_and_volume_delta_still_computed(monkeypatch, bad_amt):
    qs = _qs(monkeypatch)
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 10_000, "amount": 100_000.0}], 1_000_000.0,
    )
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 19_500, "amount": bad_amt}], 1_006_000.0,
    )
    assert qs._prev_stock_volume[SYM_A][1] is None
    assert SYM_A in qs._volume_delta
    assert qs._volume_delta[SYM_A][0] == 9_500.0
    amt_d = qs._volume_delta[SYM_A][1]
    assert amt_d is None, f"非法当期 amount 不得产生数值增量: {amt_d}"

    out = qs._inject_volume_delta(pl.DataFrame({"symbol": [SYM_A], "close": [10.0]}))
    assert out.schema["_volume_delta_amount"] == pl.Float64
    assert out["_volume_delta_amount"][0] is None
    assert out["_volume_delta"][0] == 9_500.0


@pytest.mark.parametrize(
    "bad_amt",
    [None, "bad", True, float("nan"), float("inf"), -5.0],
    ids=["none", "str", "bool", "nan", "inf", "neg"],
)
def test_prev_amount_invalid_makes_amt_delta_none_but_volume_ok(monkeypatch, bad_amt):
    qs = _qs(monkeypatch)
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 10_000, "amount": bad_amt}], 1_000_000.0,
    )
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 15_000, "amount": 200_000.0}], 1_006_000.0,
    )
    assert qs._volume_delta == {SYM_A: (5_000.0, None)}
    # 再下一轮前值已合法 → 恢复金额增量
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 16_000, "amount": 210_000.0}], 1_012_000.0,
    )
    assert qs._volume_delta == {SYM_A: (1_000.0, 10_000.0)}


def test_amount_decrease_never_yields_negative_delta(monkeypatch):
    qs = _qs(monkeypatch)
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 10_000, "amount": 500_000.0}], 1_000_000.0,
    )
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 12_000, "amount": 100_000.0}], 1_006_000.0,
    )
    assert qs._volume_delta[SYM_A][0] == 2_000.0
    assert qs._volume_delta[SYM_A][1] is None


@pytest.mark.parametrize(
    "bad_vol",
    [None, "bad", True, float("nan"), float("inf"), float("-inf"), -1.0],
    ids=["none", "str", "bool", "nan", "inf", "-inf", "neg"],
)
def test_invalid_volume_skipped_for_symbol(monkeypatch, bad_vol):
    qs = _qs(monkeypatch)
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 10_000, "amount": 100_000.0}], 1_000_000.0,
    )
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": bad_vol, "amount": 200_000.0}], 1_006_000.0,
    )
    assert SYM_A not in qs._volume_delta


def test_valid_amount_and_volume_delta_computed(monkeypatch):
    qs = _qs(monkeypatch)
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 10_000, "amount": 5_000_000}], 1_000_000.0,
    )
    qs._update_volume_delta(
        [{"symbol": SYM_A, "volume": 19_500, "amount": 9_500_000}], 1_006_000.0,
    )
    assert qs._volume_delta == {SYM_A: (9_500.0, 4_500_000.0)}


def test_stop_clears_volume_delta_state(monkeypatch):
    qs = _qs(monkeypatch)
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 100_000, "amount": 1e7}], 1_000_000.0)
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 200_000, "amount": 2e7}], 1_006_000.0)
    assert qs._volume_delta

    qs.stop()
    assert qs._prev_stock_volume is None
    assert qs._prev_volume_fetched_at is None
    assert qs._volume_delta == {}
    assert qs._volume_delta_span_s == 0.0

    # 重启后首轮仅建立基线, 不产生跨停启虚假突增
    qs.start(interval=5.0)
    # 不跑后台线程, 直接模拟两轮快照
    qs.stop()
    qs._running = True
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 300_000, "amount": 3e7}], 2_000_000.0)
    assert qs._volume_delta == {}
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 310_000, "amount": 3.1e7}], 2_006_000.0)
    assert qs._volume_delta == {SYM_A: (10_000.0, 1_000_000.0)}


def test_pause_resume_clears_baseline_no_cross_pause_surge(monkeypatch):
    qs = _qs(monkeypatch)
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 100_000, "amount": 1e7}], 1_000_000.0)
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 120_000, "amount": 1.2e7}], 1_006_000.0)
    assert qs._volume_delta

    qs.pause()
    assert qs._prev_stock_volume is None and qs._volume_delta == {}
    qs.resume()
    # 恢复后首轮 (即便与 pause 前间隔很久) 仅建基线
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 999_999, "amount": 9.9e8}], 1_600_000.0)
    assert qs._volume_delta == {}
    qs._update_volume_delta([{"symbol": SYM_A, "volume": 1_010_000, "amount": 1.0e9}], 1_606_000.0)
    assert qs._volume_delta[SYM_A][0] == 10_001.0


# ── 2. _evaluate_volume_delta 口径与有限值守卫 ─────────────

def _vd_rule(**kw):
    r = {
        "id": "vd_guard", "name": "轮询放量", "type": "volume_delta",
        "asset_type": "stock", "scope": "all", "enabled": True,
        "metric": "volume", "threshold_volume": 9000, "threshold_amount": 5e6,
        "cooldown_seconds": 0, "severity": "warn",
    }
    r.update(kw)
    return r


def test_volume_delta_amount_missing_column_never_falls_back_to_volume():
    eng = MonitorRuleEngine()
    eng.set_rules([_vd_rule(metric="amount")])
    # 只有 _volume_delta (手数很大), 没有 _volume_delta_amount 列
    df = pl.DataFrame({"symbol": [SYM_A], "_volume_delta": [999_999.0]})
    assert eng.evaluate(df) == []


def test_volume_delta_non_default_unknown_metric_fails_closed():
    eng = MonitorRuleEngine()
    eng.set_rules([_vd_rule(metric="turnover_unknown")])
    df = pl.DataFrame({"symbol": [SYM_A], "_volume_delta": [999_999.0]})
    assert eng.evaluate(df) == []


@pytest.mark.parametrize("cmp_col", ["_volume_delta", "_volume_delta_amount"])
def test_volume_delta_rejects_nan_inf_none(cmp_col):
    eng = MonitorRuleEngine()
    eng.set_rules([_vd_rule(
        metric="amount" if cmp_col == "_volume_delta_amount" else "volume",
        threshold_amount=5e6, threshold_volume=9000,
    )])
    vals = [None, float("nan"), float("inf"), float("-inf"), 9.0e6 if cmp_col.endswith("amount") else 20_000.0]
    df = pl.DataFrame({
        "symbol": [f"S{i}.SH" for i in range(len(vals))],
        "_volume_delta": [5000.0] * 4 + [20_000.0],
        "_volume_delta_amount": [2e6] * 4 + [9.0e6],
    }).with_columns(pl.Series(cmp_col, vals, dtype=pl.Float64))
    events = eng.evaluate(df)
    assert [e["symbol"] for e in events] == ["S4.SH"]


def test_volume_delta_int_dtype_column_supported():
    eng = MonitorRuleEngine()
    eng.set_rules([_vd_rule(metric="volume", threshold_volume=9000)])
    df = pl.DataFrame({"symbol": [SYM_A, SYM_B], "_volume_delta": [10000, 5000]}, schema={"symbol": pl.String, "_volume_delta": pl.Int64})
    events = eng.evaluate(df)
    assert [e["symbol"] for e in events] == [SYM_A]


def test_volume_delta_basic_mask_blocks_nan_close(monkeypatch):
    qs = _qs(monkeypatch)  # noqa: F841
    eng = MonitorRuleEngine()
    eng.set_rules([_vd_rule(basic_filter={"price_min": 3.0})])
    # Polars 中 NaN >= 3.0 为 True —— basic_filter 必须显式拒绝非有限值
    df = pl.DataFrame({
        "symbol": ["NAN.SH", "INF.SH", "OK.SH"],
        "_volume_delta": [20_000.0, 20_000.0, 20_000.0],
        "close": [float("nan"), float("inf"), 10.0],
    })
    events = eng.evaluate(df)
    # price_max 默认 300 (normalize 不在直接 set_rules 生效, 未给 price_max 时 close=inf 若仅有 price_min 也应被有限守卫拦下)
    assert [e["symbol"] for e in events] == ["OK.SH"]


# ── 3. _build_condition_mask 有限值守卫与 round(12) ─────────

@pytest.mark.parametrize("op", [">=", ">", "<=", "<", "==", "!="])
def test_condition_mask_rejects_nan_and_inf_in_float_column(op):
    df = pl.DataFrame({
        "symbol": ["NAN", "INF", "NINF", "NONE", "OK"],
        "change_pct": [float("nan"), float("inf"), float("-inf"), None, 0.10],
    })
    out = _build_condition_mask(df, [{"field": "change_pct", "op": op, "value": 0.05}], "and")
    syms = out["symbol"].to_list()
    assert "NAN" not in syms and "INF" not in syms and "NINF" not in syms
    for s in syms:
        assert s == "OK"


@pytest.mark.parametrize("dtype", [pl.Int64, pl.Int32, pl.Float32, pl.Float64])
def test_condition_mask_integer_and_float_dtypes_no_error(dtype):
    df = pl.DataFrame({"symbol": ["A", "B"], "vol": pl.Series("vol", [100, 50], dtype=dtype)})
    out = _build_condition_mask(df, [{"field": "vol", "op": ">=", "value": 100}], "and")
    assert out["symbol"].to_list() == ["A"]


def test_condition_mask_change_pct_float_epsilon_boundary():
    df = pl.DataFrame({
        "symbol": ["UP_EDGE", "DN_EDGE", "UP_BELOW", "DN_ABOVE"],
        "change_pct": [9.999999999999998, -5.000000000000001, 9.999999, -4.999999],
    })
    out_ge = _build_condition_mask(df, [{"field": "change_pct", "op": ">=", "value": 10.0}], "and")
    # 检查 >= 9.999999999 (小数口径下 >=10) 用 10.0 时 UP_EDGE 匹配
    out_ge_10 = _build_condition_mask(df, [{"field": "change_pct", "op": ">=", "value": 9.999999999999998}], "and")
    out_le = _build_condition_mask(df, [{"field": "change_pct", "op": "<=", "value": -5.0}], "and")
    assert "UP_EDGE" in out_ge_10["symbol"].to_list()
    assert "UP_EDGE" in out_ge["symbol"].to_list()  # round(12) 后 10.0 >= 10.0
    assert "DN_EDGE" in out_le["symbol"].to_list()  # round(12) 后 -5.0 <= -5.0
    assert "UP_BELOW" not in out_ge["symbol"].to_list()
    assert "DN_ABOVE" not in out_le["symbol"].to_list()


@pytest.mark.parametrize("bad_val", [None, True, False, float("nan"), float("inf"), float("-inf"), "5"])
def test_condition_mask_rejects_non_finite_or_bool_threshold(bad_val):
    df = pl.DataFrame({"symbol": [SYM_A], "change_pct": [0.10]})
    out = _build_condition_mask(df, [{"field": "change_pct", "op": ">=", "value": bad_val}], "and")
    assert out.is_empty()


def test_condition_mask_or_logic_invalid_condition_is_false_not_panic():
    df = pl.DataFrame({"symbol": [SYM_A, SYM_B], "change_pct": [0.10, 0.01]})
    out = _build_condition_mask(
        df,
        [
            {"field": "change_pct", "op": ">=", "value": float("nan")},
            {"field": "change_pct", "op": ">=", "value": 0.05},
        ],
        "or",
    )
    assert out["symbol"].to_list() == [SYM_A]


# ── 4. monitor_rules API 与 validate 阈值校验 ──────────────

BAD_NUMBERS = [True, False, float("nan"), float("inf"), float("-inf"), "bad"]


def test_finite_number_helper_strict():
    fn = monitor_rules_api._finite_number
    assert fn(0) == 0.0
    assert fn(-1.25) == -1.25
    assert fn(3.5) == 3.5
    for bad in [*BAD_NUMBERS, None]:
        with pytest.raises((ValueError, TypeError)):
            fn(bad)


def _build_client(tmp_path) -> TestClient:
    app = FastAPI()
    app.include_router(monitor_rules_api.router)
    repo = MagicMock()
    repo.store.data_dir = tmp_path
    repo.resolve_asset_type.return_value = "stock"
    capset = MagicMock()
    capset.has.return_value = True
    app.state.repo = repo
    app.state.capabilities = capset
    return TestClient(app, raise_server_exceptions=False)


def _post_raw(client: TestClient, payload: dict):
    # json.dumps 默认允许 NaN/Infinity 字面量, 直接发给 Starlette 解析
    return client.post(
        "/api/monitor-rules",
        content=json.dumps(payload, allow_nan=True).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )


def _base_price_rule() -> dict:
    return {
        "id": "p_thr_test", "name": "价格阈值", "type": "price", "asset_type": "stock",
        "scope": "symbols", "symbols": [SYM_A],
        "conditions": [{"field": "change_pct", "op": ">=", "value": 0.05}],
        "logic": "and", "cooldown_seconds": 300,
    }


@pytest.mark.parametrize("bad", BAD_NUMBERS, ids=["true", "false", "nan", "inf", "-inf", "str"])
@pytest.mark.parametrize(
    "rule_mutator",
    [
        pytest.param(lambda p, b: p["conditions"].__setitem__(0, {"field": "change_pct", "op": ">=", "value": b}), id="condition_value"),
        pytest.param(lambda p, b: p.update({"type": "volume_delta", "scope": "all", "metric": "volume", "threshold_volume": b}), id="vd_threshold_volume"),
        pytest.param(lambda p, b: p.update({"type": "volume_delta", "scope": "all", "metric": "amount", "threshold_amount": b}), id="vd_threshold_amount"),
        pytest.param(lambda p, b: p.update({"type": "volume_delta", "scope": "all", "basic_filter": {"price_min": b}}), id="vd_basic_filter_price_min"),
        pytest.param(lambda p, b: p.update({"type": "ladder", "metric": "sealed_vol", "direction": "up", "threshold": b}), id="ladder_threshold"),
        pytest.param(lambda p, b: p.update({"type": "abnormal", "scope": "all", "threshold_pct": b, "conditions": []}), id="abnormal_threshold_pct"),
        pytest.param(lambda p, b: p.update({"threshold_pct": b}), id="general_threshold_pct"),
    ],
)
def test_api_create_rejects_bad_thresholds(tmp_path, rule_mutator, bad):
    client = _build_client(tmp_path)
    payload = _base_price_rule()
    rule_mutator(payload, bad)
    resp = _post_raw(client, payload)
    assert resp.status_code in (400, 422), f"应拒绝 {payload}, 实得 {resp.status_code}: {resp.text[:200]}"
    assert "Traceback" not in resp.text
    assert monitor_rules.load_all(tmp_path) == []


@pytest.mark.parametrize("bad", [True, False, float("nan"), float("inf"), float("-inf")], ids=["true", "false", "nan", "inf", "-inf"])
def test_api_update_existing_rule_rejects_bad_and_preserves_saved(tmp_path, bad):
    client = _build_client(tmp_path)
    ok_payload = _base_price_rule()
    r1 = _post_raw(client, ok_payload)
    assert r1.status_code == 200, r1.text

    bad_payload = dict(ok_payload)
    bad_payload["conditions"] = [{"field": "change_pct", "op": ">=", "value": bad}]
    r2 = _post_raw(client, bad_payload)
    assert r2.status_code in (400, 422)
    saved = monitor_rules.load_all(tmp_path)
    assert len(saved) == 1
    assert saved[0]["conditions"][0]["value"] == 0.05


@pytest.mark.parametrize(
    "good_patch",
    [
        {"conditions": [{"field": "change_pct", "op": ">=", "value": 0.0}]},
        {"conditions": [{"field": "change_pct", "op": "<=", "value": -1.25}]},
        {"type": "volume_delta", "scope": "all", "metric": "volume", "threshold_volume": 9000.5},
        {"type": "ladder", "metric": "sealed_amount", "direction": "up", "threshold": 0},
    ],
)
def test_api_valid_thresholds_pass(tmp_path, good_patch):
    client = _build_client(tmp_path)
    payload = _base_price_rule()
    payload.update(good_patch)
    resp = _post_raw(client, payload)
    assert resp.status_code == 200, resp.text
    assert len(monitor_rules.load_all(tmp_path)) == 1


@pytest.mark.parametrize("bad", [True, float("nan"), float("inf")], ids=["bool", "nan", "inf"])
@pytest.mark.parametrize(
    "kind",
    ["condition_value", "ladder_threshold", "sector_threshold_pct", "abnormal_threshold_pct", "cooldown_seconds"],
)
def test_strategy_validate_rejects_bool_and_non_finite(bad, kind):
    rule = _base_price_rule()
    if kind == "condition_value":
        rule["conditions"] = [{"field": "change_pct", "op": ">=", "value": bad}]
    elif kind == "ladder_threshold":
        rule.update({"type": "ladder", "metric": "sealed_vol", "direction": "up", "threshold": bad})
    elif kind == "sector_threshold_pct":
        # 直接测通用阈值字段校验路径 (price 类型下的 threshold_pct 若提供也须拒绝非法值)
        rule["threshold_pct"] = bad
    elif kind == "abnormal_threshold_pct":
        rule.update({"type": "abnormal", "scope": "all", "threshold_pct": bad, "conditions": []})
    elif kind == "cooldown_seconds":
        rule["cooldown_seconds"] = bad
    with pytest.raises(ValueError):
        monitor_rules.validate(rule)



# ── R2 对抗测试: Grok R1 2 P2 + 3 P3 清零验证 ──────────────────

def _vd_seq(qs, rows_seq):
    out = []
    for i, rec in enumerate(rows_seq, start=1):
        qs._update_volume_delta([rec], 1_000_000.0 + i * 6_000.0)
        out.append(dict(qs._volume_delta))
    return out


def test_r2_p2_1_single_round_volume_and_amount_regression_no_fake_spike(monkeypatch):
    qs = _qs(monkeypatch)
    seq = _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 0, "amount": 0.0},
        {"symbol": SYM_A, "volume": 500_100, "amount": 5_002_500.0},
    ])
    assert seq[0] == {}  # 首轮仅建基线
    assert SYM_A not in seq[1], f"第2轮回退不得产生假增量: {seq[1]}"
    assert seq[2].get(SYM_A) == (100.0, 2500.0), f"第3轮恢复须精确输出增量 (100, 2500): {seq[2]}"


def test_r2_p2_1_volume_regression_independent_from_amount(monkeypatch):
    qs = _qs(monkeypatch)
    seq = _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 0, "amount": 5_001_000.0},  # 仅量回退, 额正常增
        {"symbol": SYM_A, "volume": 500_100, "amount": 5_003_000.0},
    ])
    assert SYM_A not in seq[1]
    # 第3轮量基线仍是 500_000 -> dv=100; 额基线未被第2轮量回退污染 (第2轮额正常累进时基线可更新为 5_001_000 或保留, 均不得算出全额假突增)
    dv, da = seq[2][SYM_A]
    assert dv == 100.0
    assert da is not None and 0 <= da < 10_000.0


def test_r2_p2_1_consecutive_two_rounds_regression_accepts_new_baseline(monkeypatch):
    qs = _qs(monkeypatch)
    seq = _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 1_000, "amount": 10_000.0},   # 第1轮回退: 无增量, 保旧基线
        {"symbol": SYM_A, "volume": 1_100, "amount": 10_500.0},   # 仍低于旧基线 (连续第2轮): 接受新基线, 本轮不输出增量
        {"symbol": SYM_A, "volume": 1_300, "amount": 12_000.0},   # 新基线上正常增量
    ])
    assert SYM_A not in seq[1], seq[1]
    assert SYM_A not in seq[2], seq[2]
    assert seq[3].get(SYM_A) == (200.0, 1500.0), seq[3]


def test_r2_p2_1_reset_clears_regression_counters(monkeypatch):
    qs = _qs(monkeypatch)
    _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 1_000, "amount": 10_000.0},  # 非零回退累计 1 次计数
    ])
    assert getattr(qs, "_vol_regress_counts", {}) == {SYM_A: 1}
    qs.stop()
    assert getattr(qs, "_vol_regress_counts", {}) == {}
    assert getattr(qs, "_amt_regress_counts", {}) == {}
    # stop 后计数与基线均已清零: 新基线上正常增量后首轮回退仍只计第 1 次 (保基线不输出), 恢复后正常差值
    seq = _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 1_000, "amount": 10_000.0},
        {"symbol": SYM_A, "volume": 1_200, "amount": 12_000.0},
        {"symbol": SYM_A, "volume": 800, "amount": 8_000.0},
        {"symbol": SYM_A, "volume": 1_300, "amount": 13_000.0},
    ])
    assert seq[1].get(SYM_A) == (200.0, 2000.0)
    assert SYM_A not in seq[2]
    assert seq[3].get(SYM_A) == (100.0, 1000.0)


@pytest.mark.parametrize("bad_metric", ["Amount", "foo", "VOLUME", "turnover"], ids=["Amount", "foo", "VOLUME", "turnover"])
def test_r2_p2_2_post_and_upsert_unknown_metric_rejected_422_zero_saved(tmp_path, bad_metric):
    client = _build_client(tmp_path)
    payload = {
        "id": "vd_bad_m", "name": "坏metric", "type": "volume_delta", "scope": "all",
        "metric": bad_metric, "threshold_amount": 5_000_000,
    }
    r = client.post("/api/monitor-rules", json=payload)
    assert r.status_code == 422, f"期望422实得 {r.status_code}: {r.text[:200]}"
    assert "Traceback" not in r.text
    assert monitor_rules.load_all(tmp_path) == []
    # 先存合法规则再 upsert 同 id 坏 metric 也不得覆盖
    ok = dict(payload, metric="volume", threshold_volume=9000)
    assert client.post("/api/monitor-rules", json=ok).status_code == 200
    r2 = client.post("/api/monitor-rules", json=payload)
    assert r2.status_code == 422
    saved = monitor_rules.load_all(tmp_path)
    assert len(saved) == 1 and saved[0]["metric"] == "volume"


def test_r2_p2_2_normalize_default_only_for_missing_or_blank_metric():
    for r_in in (
        {"id": "v1", "name": "量增", "type": "volume_delta"},
        {"id": "v1", "name": "量增", "type": "volume_delta", "metric": None},
        {"id": "v1", "name": "量增", "type": "volume_delta", "metric": ""},
    ):
        r = monitor_rules.normalize(r_in)
        assert r["metric"] == "volume", r
        monitor_rules.validate(r)  # 补默认后应可合法通过
    for bad in ("Amount", "unknown", "turnover"):
        r = monitor_rules.normalize({"id": "v1", "name": "量增", "type": "volume_delta", "metric": bad})
        assert r["metric"] == bad, f"未知 metric 不得被静默改写: {r['metric']}"
        with pytest.raises(ValueError):
            monitor_rules.validate(r)


def test_r2_p2_2_corrupted_disk_rule_unknown_metric_runtime_fail_closed(monkeypatch, tmp_path):
    from app.strategy import monitor_rules as mr_mod
    mr_dir = tmp_path / "user_data" / "monitor_rules"
    mr_dir.mkdir(parents=True)
    (mr_dir / "corrupt_vd.json").write_text(
        json.dumps({"id": "corrupt_vd", "type": "volume_delta", "scope": "all", "metric": "Amount", "threshold_amount": 100}, ensure_ascii=False),
        encoding="utf-8",
    )
    loaded = mr_mod.load_all(tmp_path)
    assert len(loaded) == 1 and loaded[0]["metric"] == "Amount", loaded
    eng = MonitorRuleEngine.__new__(MonitorRuleEngine)
    eng._name_map = {}
    eng._last_fire = {}
    df = pl.DataFrame({"symbol": [SYM_A], "close": [10.0], "amount": [5e8], "total_mv": [1e9], "_volume_delta": [999_999.0], "_volume_delta_amount": [10.0]})
    # 直接送入 _evaluate_volume_delta: 未知 metric 返回 []
    assert eng._evaluate_volume_delta(df, loaded[0], 1_700_000_000.0) == []


@pytest.mark.parametrize("int_key", ["cooldown_seconds", "lead_days", "window_minutes"])
@pytest.mark.parametrize("lit", ["NaN", "Infinity", "-Infinity"], ids=["nan", "inf", "-inf"])
def test_r2_p3_1_int_fields_nonfinite_json_literal_return_422(tmp_path, int_key, lit):
    client = _build_client(tmp_path)
    base = json.loads(json.dumps(_base_price_rule()))
    if int_key == "cooldown_seconds":
        raw = json.dumps(base).replace('"cooldown_seconds": 300', f'"cooldown_seconds": {lit}')
    else:
        raw = json.dumps(base)[:-1] + f', "{int_key}": {lit}}}'
    assert f'"{int_key}": {lit}' in raw
    resp = client.post("/api/monitor-rules", content=raw.encode("utf-8"), headers={"Content-Type": "application/json"})
    assert resp.status_code == 422, f"{int_key}={lit} 期望422实得 {resp.status_code}: {resp.text[:200]}"
    assert "Traceback" not in resp.text
    assert monitor_rules.load_all(tmp_path) == []


@pytest.mark.parametrize(
    "extra",
    [
        {"metric": "volume", "threshold_volume": 0, "threshold_amount": 1e6},
        {"metric": "volume", "threshold_volume": -5, "threshold_amount": 1e6},
        {"metric": "amount", "threshold_volume": 9000, "threshold_amount": 0},
        {"metric": "amount", "threshold_volume": 9000, "threshold_amount": -100},
    ],
)
def test_r2_p3_3_runtime_threshold_below_1_fail_closed(extra):
    eng = MonitorRuleEngine.__new__(MonitorRuleEngine)
    eng._name_map = {}
    eng._last_fire = {}
    df = pl.DataFrame({
        "symbol": [SYM_A], "close": [10.0], "amount": [5e8], "total_mv": [1e9],
        "_volume_delta": [5_000.0], "_volume_delta_amount": [50_000.0],
    })
    rule = {"id": "vd_low", "type": "volume_delta", "scope": "all", "basic_filter": {}, **extra}
    assert eng._evaluate_volume_delta(df, rule, 1_700_000_000.0) == []



# ── R3 对抗测试: Grok R2 1 P1 + 1 P2 + 3 P3 清零验证 ──────────────────

def test_r3_p1_volume_delta_missing_null_blank_metric_all_200_and_default_volume(tmp_path):
    client = _build_client(tmp_path)
    client.app.state.monitor_engine = MagicMock()
    for i, extra in enumerate(({}, {"metric": None}, {"metric": ""})):
        payload = {
            "id": f"vd_def_{i}", "name": "默认量增", "type": "volume_delta", "scope": "all",
            "threshold_volume": 9000, **extra,
        }
        if extra.get("metric") == "":
            pass
        r = client.post("/api/monitor-rules", json=payload)
        assert r.status_code == 200, f"case {extra} 期望200实得 {r.status_code}: {r.text[:200]}"
    saved = {r["id"]: r for r in monitor_rules.load_all(tmp_path)}
    assert len(saved) == 3
    for sid, rule in saved.items():
        assert rule["metric"] == "volume", f"{sid} 落盘 metric 应 volume 实得 {rule.get('metric')}"


def test_r3_p1_volume_delta_explicit_bad_metric_422_ladder_default_200(tmp_path):
    client = _build_client(tmp_path)
    client.app.state.monitor_engine = MagicMock()
    for i, m in enumerate(("sealed_vol", "Amount", "foo")):
        payload = {
            "id": f"vd_bad_{i}", "name": "错配metric", "type": "volume_delta", "scope": "all",
            "metric": m, "threshold_volume": 9000,
        }
        r = client.post("/api/monitor-rules", json=payload)
        assert r.status_code == 422, f"{m} 期望422实得 {r.status_code}: {r.text[:200]}"
    # ladder 缺省 / None / "" metric 均默认 sealed_vol 且 200
    for i, extra in enumerate(({}, {"metric": None}, {"metric": ""})):
        lp = {
            "id": f"lad_def_{i}", "name": "封单默认", "type": "ladder", "scope": "symbols",
            "symbols": [SYM_A], "direction": "up", "threshold": 1000, **extra,
        }
        lr = client.post("/api/monitor-rules", json=lp)
        assert lr.status_code == 200, f"ladder {extra} 期望200实得 {lr.status_code}: {lr.text[:200]}"
    saved = {r["id"]: r for r in monitor_rules.load_all(tmp_path)}
    assert len(saved) == 3, saved.keys()
    for i in range(3):
        assert saved[f"lad_def_{i}"]["metric"] == "sealed_vol"


def _nonfinite_injectors():
    return [
        pytest.param(lambda p, x: p.update({"id": x}), id="id_nonfinite"),
        pytest.param(lambda p, x: p.update({"webhook_url": x}), id="webhook_url_nonfinite"),
        pytest.param(lambda p, x: p.update({"type": "price", "conditions": [x]}), id="conditions_list_nonfinite"),
        pytest.param(lambda p, x: p.update({"type": "price", "conditions": [{"field": "change_pct", "op": ">", "value": [x]}]}), id="cond_value_list_nonfinite"),
        pytest.param(lambda p, x: p.update({"basic_filter": [x]}), id="basic_filter_list_nonfinite"),
        pytest.param(lambda p, x: p.update({"type": "price", "conditions": {"a": x}}), id="conditions_dict_nonfinite"),
        pytest.param(lambda p, x: p.update({"symbols": [x]}), id="symbols_list_nonfinite"),
        pytest.param(lambda p, x: p.update({"notify_events": [x]}), id="notify_events_list_nonfinite"),
        pytest.param(lambda p, x: p.update({"sector_targets": [{"code": x}]}), id="sector_targets_nested_nonfinite"),
    ]


@pytest.mark.parametrize("inject", _nonfinite_injectors())
@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")], ids=["nan", "inf", "-inf"])
def test_r3_p2_p3bc_all_nonfinite_positions_422_zero_saved(tmp_path, inject, bad):
    client = _build_client(tmp_path)
    client.app.state.monitor_engine = MagicMock()
    p = _base_price_rule()
    p.update({"id": "nf_case", "webhook_url": "https://example.invalid/hook", "notify_events": ["buy_signal"]})
    inject(p, bad)
    resp = _post_raw(client, p)
    assert resp.status_code == 422, f"期望422实得 {resp.status_code}: {resp.text[:200]}"
    assert "Traceback" not in resp.text
    assert monitor_rules.load_all(tmp_path) == []


def test_r3_p2_p3bc_legitimate_floats_and_strings_still_200(tmp_path):
    client = _build_client(tmp_path)
    client.app.state.monitor_engine = MagicMock()
    for i, v in enumerate((1.5, -5.0, 0.0, 9000.5)):
        p = {
            "id": f"ok_num_{i}", "name": "合法数值", "type": "price", "asset_type": "stock",
            "scope": "symbols", "symbols": [SYM_A], "webhook_url": "https://example.com/hook",
            "conditions": [{"field": "change_pct", "op": ">=", "value": v}],
            "cooldown_seconds": 300,
        }
        r = client.post("/api/monitor-rules", json=p)
        assert r.status_code == 200, f"合法 {v} 应200实得 {r.status_code}: {r.text[:200]}"
    saved = monitor_rules.load_all(tmp_path)
    assert len(saved) == 4
    assert saved[0]["webhook_url"] == "https://example.com/hook"


def test_r3_p3a_zero_rounds_never_accept_zero_baseline_4th_round_exact_100(monkeypatch):
    qs = _qs(monkeypatch)
    seq = _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 0, "amount": 0.0},
        {"symbol": SYM_A, "volume": 0, "amount": 0.0},
        {"symbol": SYM_A, "volume": 500_100, "amount": 5_001_000.0},
    ])
    assert seq[0] == {}
    assert SYM_A not in seq[1] and SYM_A not in seq[2], seq[1:3]
    assert seq[3].get(SYM_A) == (100.0, 1000.0), seq[3]


@pytest.mark.parametrize(
    "vols",
    [
        [500_000, 0, 100, 500_100],
        [500_000, 1_000, 1_100, 500_100],
    ],
    ids=["zero_100_jump", "1000_1100_jump"],
)
def test_r3_p3a_jump_back_above_high_water_outputs_only_real_excess_100(monkeypatch, vols):
    qs = _qs(monkeypatch)
    seq = _vd_seq(qs, [{"symbol": SYM_A, "volume": v, "amount": 5_000_000.0} for v in vols])
    for d in seq[1:3]:
        assert SYM_A not in d, seq
    assert seq[3].get(SYM_A, (None, None))[0] == 100.0, seq[3]


def test_r3_p3a_low_band_true_reset_still_tracks_small_normal_increments(monkeypatch):
    qs = _qs(monkeypatch)
    vols = [500_000, 1_000, 1_100, 1_300, 1_450]
    seq = _vd_seq(qs, [{"symbol": SYM_A, "volume": v, "amount": 5_000_000.0} for v in vols])
    assert SYM_A not in seq[1] and SYM_A not in seq[2]
    assert seq[3].get(SYM_A, (None, None))[0] == 200.0, seq[3]
    assert seq[4].get(SYM_A, (None, None))[0] == 150.0, seq[4]


def test_r3_p3a_stop_clears_high_water_dicts(monkeypatch):
    qs = _qs(monkeypatch)
    _vd_seq(qs, [
        {"symbol": SYM_A, "volume": 500_000, "amount": 5_000_000.0},
        {"symbol": SYM_A, "volume": 1_000, "amount": 10_000.0},
        {"symbol": SYM_A, "volume": 1_100, "amount": 10_500.0},
    ])
    assert len(getattr(qs, "_vol_high_water", {})) == 1 and len(getattr(qs, "_amt_high_water", {})) == 1
    qs.stop()
    assert getattr(qs, "_vol_high_water", None) == {} and getattr(qs, "_amt_high_water", None) == {}
