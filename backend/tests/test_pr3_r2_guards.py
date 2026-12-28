"""Item 97 PR-3 R2 对抗回归: 复核 10 项意见逐条闭环 (纯离线, 不触真实数据目录)。"""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import polars as pl
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import alerts as alerts_api
from app.api import monitor_rules as monitor_rules_api
from app.services import alert_store
from app.services.sealed_state import (
    SEALED_STATE_CONFIRMED,
    UP_ALERTABLE_COL,
    UP_STATE_COL,
    UP_VOL_COL,
)
from app.strategy import monitor_rules
from app.strategy.evidence_card import (
    CARD_FIELDS,
    EVIDENCE_CARD_SCHEMA_VERSION,
    REQUIRED_EVIDENCE_FIELDS,
    build_evidence_card,
    card_to_json,
)
from app.strategy.evidence_snapshot import (
    SNAPSHOT_FIELDS,
    UNKNOWN,
    DataFreshnessTracker,
    EpisodeTracker,
    EventReplayLedger,
    resolve_strategy_validation,
    rule_version,
    strategy_baseline_rule,
)
from app.strategy.monitor import MonitorRuleEngine

SYM = "000001.SH"
ASOF = 1_700_000_000_000

BASE_RULE: dict = {
    "id": "r1",
    "name": "演示规则",
    "type": "signal",
    "scope": "symbols",
    "symbols": [SYM],
    "logic": "or",
    "conditions": [{"field": "signal_demo", "op": "truth"}],
    "cooldown_seconds": 300,
    "enabled": True,
}

EVIDENCE: dict = {
    "sample_purpose": "样本内观察",
    "pool": "全A",
    "time_window": "2020-01-01~2025-12-31",
    "executable_at": "信号次日开盘",
    "cost_assumption": "双边 0.1%",
    "benchmark_comparison": "相对沪深300",
}


def _reject_constant(name: str):
    raise ValueError(f"non-finite JSON constant: {name}")


def _rule() -> dict:
    """落盘/接口路径会用 normalize 补齐默认字段, 这里对齐同一形态。"""
    return monitor_rules.normalize(dict(BASE_RULE))


def _signal_rule(rid: str = "r1", **over) -> dict:
    rule = {
        "id": rid,
        "name": rid,
        "type": "signal",
        "asset_type": "stock",
        "scope": "symbols",
        "symbols": [SYM],
        "logic": "or",
        "conditions": [{"field": "signal_demo", "op": "truth"}],
        "cooldown_seconds": 0,
        "severity": "info",
        "enabled": True,
    }
    rule.update(over)
    return rule


def _signal_df(hit: bool) -> pl.DataFrame:
    return pl.DataFrame(
        {"symbol": [SYM], "close": [10.0], "change_pct": [0.01], "signal_demo": [hit]}
    )


def _strategy_engine(meta: dict):
    return SimpleNamespace(get=lambda sid: SimpleNamespace(meta=meta))


def _complete_event(rule: dict, *, asof: int = ASOF, validation: str = "reference_only") -> dict:
    return {
        "uid": "u-1",
        "ts": asof,
        "rule_id": rule["id"],
        "rule_name": rule["name"],
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "命中 signal_demo",
        "evidence_schema_version": "evidence_snapshot_v1",
        "observation_mode": "intraday_forming",
        "rule_version": rule_version(rule),
        "market_asof_ts": asof,
        "validation_status": validation,
        "validation_note": "历史未证实，仅供参考",
        "episode": 1,
        "episode_id": "r1:000001.SH:signal_demo:e1",
        "market_data_status": "fresh",
        "data_freshness_recovered": False,
    }


def _monitor_rules_client(tmp_path) -> TestClient:
    app = FastAPI()
    app.include_router(monitor_rules_api.router)
    repo = MagicMock()
    repo.store.data_dir = tmp_path
    repo.resolve_asset_type.return_value = "stock"
    app.state.repo = repo
    capset = MagicMock()
    capset.has.return_value = True
    app.state.capabilities = capset
    return TestClient(app, raise_server_exceptions=False)


def _alerts_client(tmp_path) -> TestClient:
    app = FastAPI()
    app.include_router(alerts_api.router)
    repo = MagicMock()
    repo.store.data_dir = tmp_path
    app.state.repo = repo
    return TestClient(app, raise_server_exceptions=False)


# ── P1-2: 内存态剪枝 (删规则 / 停用 / 改参) ──────────────────────


def test_evidence_states_pruned_on_disable_change_and_remove():
    eng = MonitorRuleEngine()
    r1 = _signal_rule("r1")
    r2 = _signal_rule("r2")
    eng.set_rules([r1, r2])

    events = eng.evaluate(_signal_df(True))
    assert {e["rule_id"] for e in events} == {"r1", "r2"}
    assert eng._evidence_episodes.tracked_rules() == {"r1", "r2"}
    assert eng._evidence_freshness.tracked_rules() == {"r1", "r2"}
    assert eng._evidence_replay.tracked_rules() == {"r1", "r2"}
    assert set(eng._evidence_active) == {"r1", "r2"}

    # 停用/移除 r2 → r2 的全部证据状态被剪掉, r1 保留
    eng.set_rules([r1])
    assert eng._evidence_episodes.tracked_rules() == {"r1"}
    assert eng._evidence_freshness.tracked_rules() == {"r1"}
    assert eng._evidence_replay.tracked_rules() == {"r1"}
    assert set(eng._evidence_active) == {"r1"}

    # r1 参数指纹变化 → r1 的 episode/freshness/replay 也清掉 (无串态残留)
    eng.set_rules([dict(r1, cooldown_seconds=999)])
    assert eng._evidence_episodes.tracked_rules() == set()
    assert eng._evidence_freshness.tracked_rules() == set()
    assert eng._evidence_replay.tracked_rules() == set()
    assert eng._evidence_active == {}

    # remove_rule 同步清理全部证据状态 (含验证登记)
    eng2 = MonitorRuleEngine()
    eng2.set_rules([r1])
    eng2.evaluate(_signal_df(True))
    assert eng2._evidence_episodes.tracked_rules() == {"r1"}
    eng2.remove_rule("r1")
    assert eng2._evidence_episodes.tracked_rules() == set()
    assert eng2._evidence_freshness.tracked_rules() == set()
    assert eng2._evidence_replay.tracked_rules() == set()
    assert eng2._evidence_validation == {}


def test_validation_registry_survives_param_change_and_drops_only_on_delete():
    meta = {
        "id": "demo",
        "name": "示例策略",
        "validation_status": "reverse",
        "validation_note": "历史上该信号后 20 日显著跑输行业",
    }
    baseline = strategy_baseline_rule({"strategy_id": "demo"}, meta)
    rule_id = baseline["id"]
    eng = MonitorRuleEngine()
    eng._strategy_engine = _strategy_engine(meta)

    status, _note, reason = resolve_strategy_validation(
        baseline, meta, registry=eng._evidence_validation
    )
    assert (status, reason) == ("reverse", "ok")
    assert rule_id in eng._evidence_validation

    # 改参: 存续规则保留已记录版本用于比对改参失配 (不删登记)
    changed = dict(baseline, cooldown_seconds=120)
    eng.set_rules([changed])
    assert rule_id in eng._evidence_validation
    status2, _n2, reason2 = resolve_strategy_validation(
        changed, meta, registry=eng._evidence_validation
    )
    assert status2 == UNKNOWN and reason2 == "rule_version_changed"

    # 规则被删除 → 登记清除
    eng.set_rules([])
    assert eng._evidence_validation == {}


def test_trackers_bounded_capacity():
    episodes = EpisodeTracker(max_states=3)
    for i in range(10):
        episodes.observe(rule_id=f"r{i}", subject="s", namespace="n", active=True)
    assert len(episodes) <= 3

    ledger = EventReplayLedger(max_entries=2)
    for i in range(6):
        ledger.ingest({"uid": f"u{i}", "rule_id": f"r{i}", "ts": 1, "message": "m"})
    assert len(ledger) <= 2

    fresh = DataFreshnessTracker(max_keys=2)
    for i in range(6):
        fresh.observe((f"r{i}", "market"), asof_ts=1, now_ms=2)
    assert len(fresh) <= 2


# ── P1-3: 证据卡字段 / missing 单一源 + 非有限 event_ts ──────────


def test_card_field_and_missing_share_single_resolved_source():
    rule = dict(BASE_RULE)
    event = {
        "uid": "u1",
        "ts": ASOF,
        "rule_id": "r1",
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "m",
        "pool": "csi300",
    }
    card = build_evidence_card(event, rule, evidence=None, now_ms=ASOF + 60_000)
    assert card["pool"] == "csi300"
    missing = card["blocks_and_missing"]["missing"]
    assert "pool" not in missing
    for field in REQUIRED_EVIDENCE_FIELDS:
        assert (card[field] == UNKNOWN) == (field in missing), field

    # evidence 显式值优先于 event 上的同名残留
    card2 = build_evidence_card(
        event, rule, evidence={**EVIDENCE, "pool": "csi500"}, now_ms=ASOF + 60_000
    )
    assert card2["pool"] == "csi500"
    assert "pool" not in card2["blocks_and_missing"]["missing"]


def test_card_nonfinite_event_ts_and_now_never_leak_nan():
    rule = dict(BASE_RULE)
    card = build_evidence_card(
        {"ts": float("nan"), "rule_id": "r1"}, rule, now_ms=float("inf")
    )
    assert card["event_ts"] == UNKNOWN
    raw = card_to_json(card)
    json.loads(raw, parse_constant=_reject_constant)
    assert "NaN" not in raw and "Infinity" not in raw


def test_evidence_card_endpoint_never_500_on_nonfinite_ts_in_store(tmp_path):
    rule = _rule()
    monitor_rules.save_one(tmp_path, rule)
    alerts_path = tmp_path / "user_data" / "alerts.jsonl"
    alerts_path.parent.mkdir(parents=True, exist_ok=True)
    alerts_path.write_text(
        '{"uid":"u-nan","ts":NaN,"rule_id":"r1","source":"signal",'
        '"type":"signal_demo","symbol":"000001.SH","message":"nan ts"}\n',
        encoding="utf-8",
    )
    client = _monitor_rules_client(tmp_path)
    resp = client.get("/api/monitor-rules/evidence-card", params={"rule_id": "r1"})
    assert resp.status_code == 200, resp.text
    assert "NaN" not in resp.text and "Infinity" not in resp.text
    assert resp.json()["event_ts"] == UNKNOWN


# ── P1-4(b): DataFreshnessTracker 真接线 ────────────────────────


def test_freshness_tracker_wired_into_evaluate_events():
    eng = MonitorRuleEngine()
    eng.set_rules([_signal_rule()])

    stale_ms = int(time.time() * 1000) - 3_600_000
    stale_df = _signal_df(True).with_columns(pl.lit(stale_ms, dtype=pl.Int64).alias("quote_ts"))
    ev_stale = eng.evaluate(stale_df)
    assert len(ev_stale) == 1
    assert ev_stale[0]["market_data_status"] == "stale"
    assert ev_stale[0]["data_freshness_recovered"] is False

    fresh_ms = int(time.time() * 1000)
    fresh_df = _signal_df(True).with_columns(pl.lit(fresh_ms, dtype=pl.Int64).alias("quote_ts"))
    ev_fresh = eng.evaluate(fresh_df)
    assert len(ev_fresh) == 1
    assert ev_fresh[0]["market_data_status"] == "fresh"
    assert ev_fresh[0]["data_freshness_recovered"] is True
    assert eng._evidence_freshness.tracked_rules() == {"r1"}

    # 无 quote_ts 列 → unknown (不谎报新鲜)
    ev_unknown = eng.evaluate(_signal_df(True))
    assert ev_unknown[0]["market_data_status"] == "unknown"


# ── P1-4(c)(d): 重放账本 / GET /api/alerts 只读归一化 ────────────


def test_engine_replay_ledger_is_wired_into_evaluate():
    eng = MonitorRuleEngine()
    eng.set_rules([_signal_rule()])
    events = eng.evaluate(_signal_df(True))
    assert len(events) == 1
    assert len(eng._evidence_replay) == 1
    assert eng._evidence_replay.tracked_rules() == {"r1"}


def test_alerts_api_normalizes_legacy_readonly_and_dedupes_replay(tmp_path):
    alerts_path = tmp_path / "user_data" / "alerts.jsonl"
    alerts_path.parent.mkdir(parents=True, exist_ok=True)
    now_ms = int(time.time() * 1000)
    legacy = {
        "uid": "u-old",
        "ts": now_ms,
        "rule_id": "r1",
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "旧事件",
    }
    line = json.dumps(legacy, ensure_ascii=False)
    # 同一旧事件被重放两次 (老格式, 缺全部证据快照字段)
    alerts_path.write_text(line + "\n" + line + "\n", encoding="utf-8")
    before = hashlib.sha256(alerts_path.read_bytes()).hexdigest()

    client = _alerts_client(tmp_path)
    resp = client.get("/api/alerts")
    assert resp.status_code == 200, resp.text
    alerts = resp.json()["alerts"]
    # 重放幂等: 同一事件只返回一条
    assert len(alerts) == 1
    # 旧记录缺字段一律显式 unknown (绝不补零/默认已验证)
    for field in SNAPSHOT_FIELDS:
        assert alerts[0][field] == UNKNOWN, field
    # 只读: 磁盘字节逐字节不变
    assert hashlib.sha256(alerts_path.read_bytes()).hexdigest() == before


# ── P2-3: 证据卡端点 ID 校验与 404 语义 ─────────────────────────


def test_evidence_card_endpoint_rejects_illegal_id_and_returns_404():
    tmp_path = Path(__import__("tempfile").mkdtemp())
    try:
        client = _monitor_rules_client(tmp_path)
        bad = client.get("/api/monitor-rules/evidence-card", params={"rule_id": "Bad-ID!"})
        assert bad.status_code == 400, bad.text

        missing = client.get(
            "/api/monitor-rules/evidence-card", params={"rule_id": "no_such_rule"}
        )
        assert missing.status_code == 404, missing.text

        # 仅事件存在 (规则已删除) → 200 且保留真实 rule_id
        rule = _rule()
        now_ms = int(time.time() * 1000)
        alert_store.append_many(tmp_path, [_complete_event(rule, asof=now_ms)])
        only_event = client.get(
            "/api/monitor-rules/evidence-card", params={"rule_id": "r1"}
        )
        assert only_event.status_code == 200, only_event.text
        body = only_event.json()
        assert body["rule_id"] == "r1"
        assert body["rule_version"] == rule_version(rule)
        assert body["schema_version"] == EVIDENCE_CARD_SCHEMA_VERSION
    finally:
        import shutil

        shutil.rmtree(tmp_path, ignore_errors=True)


# ── P2-4: volume_delta / ladder episode 接线 ─────────────────────


def test_volume_delta_episode_increments_after_resolution():
    eng = MonitorRuleEngine()
    rule = {
        "id": "vd1",
        "name": "放量",
        "type": "volume_delta",
        "scope": "all",
        "metric": "volume",
        "threshold_volume": 9000,
        "cooldown_seconds": 0,
        "severity": "warn",
        "enabled": True,
    }
    eng.set_rules([rule])

    def _vd_df(v: float) -> pl.DataFrame:
        return pl.DataFrame(
            {
                "symbol": [SYM],
                "close": [10.0],
                "_volume_delta": [v],
                "_volume_delta_span": [3.0],
            }
        )

    first = eng.evaluate(_vd_df(20_000.0))
    assert [e["episode"] for e in first] == [1]
    assert eng.evaluate(_vd_df(10.0)) == []  # 风险解除
    second = eng.evaluate(_vd_df(20_000.0))
    assert [e["episode"] for e in second] == [2]
    assert second[0]["episode_id"] != first[0]["episode_id"]


def test_ladder_episode_increments_after_resolution():
    eng = MonitorRuleEngine()
    rule = {
        "id": "ld1",
        "name": "封单",
        "type": "ladder",
        "scope": "symbols",
        "symbols": [SYM],
        "direction": "up",
        "metric": "sealed_vol",
        "threshold": 1000,
        "cooldown_seconds": 0,
        "severity": "warn",
        "enabled": True,
    }
    eng.set_rules([rule])

    def _ladder_df(vol: float) -> pl.DataFrame:
        return pl.DataFrame(
            {
                "symbol": [SYM],
                "name": ["平安银行"],
                "close": [10.0],
                "change_pct": [0.01],
                UP_VOL_COL: [vol],
                UP_STATE_COL: [SEALED_STATE_CONFIRMED],
                UP_ALERTABLE_COL: [True],
                "signal_limit_up": [True],
            }
        )

    first = eng.evaluate(_ladder_df(500.0))
    assert [e["episode"] for e in first] == [1]
    assert eng.evaluate(_ladder_df(5000.0)) == []  # 封单超阈值 → 解除
    second = eng.evaluate(_ladder_df(500.0))
    assert [e["episode"] for e in second] == [2]
    assert second[0]["episode_id"] != first[0]["episode_id"]


def test_sector_first_round_baseline_skips_episode_and_first_alert_is_e1():
    class _Svc:
        value = 2.0

        def build_snapshots(self, stock_df, index_df, targets, windows, now=None):
            return {
                t["key"]: {
                    "valid": True,
                    "kind": "concept",
                    "name": t.get("name", "板块"),
                    "change_pct": self.value,
                    "value": self.value,
                    "price": None,
                    "level": None,
                    "coverage_ratio": 1.0,
                    "valid_count": 10,
                    "total_count": 10,
                    "up_count": 5,
                    "down_count": 5,
                    "leader": None,
                    "source_field": "change_pct",
                    "symbol": None,
                }
                for t in targets
            }

    svc = _Svc()
    eng = MonitorRuleEngine()
    eng._sector_monitor_service = svc
    rule = {
        "id": "sec1",
        "name": "板块",
        "type": "sector",
        "sector_trigger": "change_pct",
        "direction": "up",
        "threshold_pct": 1.0,
        "window_minutes": 5,
        "sector_targets": [{"key": "concept:X", "kind": "concept", "name": "X"}],
        "cooldown_seconds": 0,
        "severity": "info",
        "enabled": True,
    }
    eng.set_rules([rule])
    empty = pl.DataFrame()

    # 首轮条件已达标也只作基线 (首轮抑制不告警), 不得预开 episode
    assert eng.evaluate_sectors(empty, empty, now=100.0) == []
    assert eng._evidence_episodes.tracked_rules() == set()
    # 回落 → 再次上升才是第一次真正告警 (必须是 e1, 不是被基线误开的 e2)
    svc.value = 0.0
    assert eng.evaluate_sectors(empty, empty, now=101.0) == []
    svc.value = 2.0
    first = eng.evaluate_sectors(empty, empty, now=102.0)
    assert [e["episode"] for e in first] == [1]
    svc.value = 0.0  # 解除
    assert eng.evaluate_sectors(empty, empty, now=103.0) == []
    svc.value = 2.0  # 复发
    second = eng.evaluate_sectors(empty, empty, now=104.0)
    assert [e["episode"] for e in second] == [2]


def test_abnormal_first_round_baseline_skips_episode_and_first_alert_is_e1():
    eng = MonitorRuleEngine()
    rule = {
        "id": "ab1",
        "name": "异动",
        "type": "abnormal",
        "direction": "up",
        "threshold_pct": 70,
        "abnormal_window": "any",
        "cooldown_seconds": 0,
        "severity": "info",
        "enabled": True,
    }
    eng.set_rules([rule])
    hot = {
        "symbol": SYM,
        "name": "平安银行",
        "board": "主板",
        "st": False,
        "close": 10.0,
        "rt_pct": 0.01,
        "windows": {"3d": {"value": 0.09, "threshold": 0.08, "closeness": 1.12}},
    }
    calm = {
        "symbol": SYM,
        "name": "平安银行",
        "board": "主板",
        "st": False,
        "close": 10.0,
        "rt_pct": 0.01,
        "windows": {"3d": {"value": 0.01, "threshold": 0.08, "closeness": 0.1}},
    }
    # 首轮已过热也只建立基线, 不预开 episode
    assert eng.evaluate_abnormal([hot], now=100.0) == []
    assert eng._evidence_episodes.tracked_rules() == set()
    # 回落 → 再次过热才是第一次真正告警 (必须是 e1)
    assert eng.evaluate_abnormal([calm], now=101.0) == []
    first = eng.evaluate_abnormal([hot], now=102.0)
    assert [e["episode"] for e in first] == [1]
    assert eng.evaluate_abnormal([calm], now=103.0) == []
    second = eng.evaluate_abnormal([hot], now=104.0)
    assert [e["episode"] for e in second] == [2]


def test_episode_tracker_prune_and_clear_rule_helpers():
    tracker = EpisodeTracker()
    tracker.observe(rule_id="r1", subject="a", namespace="n", active=True)
    tracker.observe(rule_id="r2", subject="a", namespace="n", active=True)
    assert tracker.prune_rules({"r1"}) == 1
    assert tracker.tracked_rules() == {"r1"}
    assert tracker.clear_rule("r1") == 1
    assert len(tracker) == 0
    assert CARD_FIELDS  # 契约字段集合仍导出 (导入时不因 __all__ 丢失)
