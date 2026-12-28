"""Item 97 Stage 3 (PR-3) 环 1 / 环 2 测试: 证据快照留存、API 透传与三类对抗状态机。

全部离线、纯内存/临时目录; 不触真实数据目录, 不改写任何历史事件。
"""
from __future__ import annotations

from types import SimpleNamespace

import polars as pl

from app.services import alert_store
from app.strategy.evidence_snapshot import (
    EVIDENCE_SCHEMA_VERSION,
    SNAPSHOT_FIELDS,
    UNKNOWN,
    DataFreshnessTracker,
    EpisodeTracker,
    EventReplayLedger,
    build_event_snapshot,
    normalize_event_evidence,
    observation_mode,
    record_validation,
    resolve_rule_validation,
    resolve_validation,
    rule_version,
)
from app.strategy.monitor import MonitorRuleEngine

SYM = "000001.SH"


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


# ── 环 1: 事件证据快照 + 持久化 / API 原样透传 ───────────────────


def test_event_snapshot_fields_and_alert_store_passthrough(tmp_path):
    eng = MonitorRuleEngine()
    rule = _signal_rule()
    eng.set_rules([rule])

    events = eng.evaluate(_signal_df(True))
    assert len(events) == 1
    ev = events[0]
    assert ev["evidence_schema_version"] == EVIDENCE_SCHEMA_VERSION == "evidence_snapshot_v1"
    assert ev["observation_mode"] == "intraday_forming"
    assert ev["rule_version"] == rule_version(rule)
    assert ev["rule_version"].startswith("rv1:")
    assert ev["market_asof_ts"] == ev["ts"]
    # 非 strategy 规则不允许伪装已验证
    assert ev["validation_status"] == UNKNOWN
    assert ev["validation_note"] == UNKNOWN
    assert ev["episode"] == 1
    assert ev["episode_id"].endswith(":e1")

    # 落盘 → 读取: 新字段原样透传 (GET /api/alerts 走 list_recent)
    alert_store.append_many(tmp_path, events)
    stored = alert_store.list_recent(tmp_path)
    assert len(stored) == 1
    for key in SNAPSHOT_FIELDS:
        assert stored[0][key] == ev[key]


def _strategy_engine(meta: dict):
    return SimpleNamespace(get=lambda sid: SimpleNamespace(meta=meta))


def test_strategy_validation_only_trusted_for_baseline_or_explicit_version():
    from app.strategy import monitor_rules
    from app.strategy.evidence_snapshot import strategy_baseline_rule

    meta = {
        "id": "demo",
        "name": "示例策略",
        "validation_status": "reverse",
        "validation_note": "历史上该信号后 20 日显著跑输行业",
    }
    baseline = strategy_baseline_rule({"strategy_id": "demo"}, meta)
    assert baseline["id"] == monitor_rules.strategy_rule_id("demo")

    eng = MonitorRuleEngine()
    eng._strategy_engine = _strategy_engine(meta)
    # 未改参 (参数指纹 == 默认基准) → 采信策略级验证状态
    first = eng._evidence_snapshot_fields(baseline, "strategy", now=1_700_000_000.0)
    assert first["validation_status"] == "reverse"
    assert first["rule_version"] == rule_version(baseline)

    # 改任一语义参数 → rule_version 变 → 旧验证状态不继承
    changed = dict(baseline, cooldown_seconds=120)
    assert rule_version(changed) != rule_version(baseline)
    second = eng._evidence_snapshot_fields(changed, "strategy", now=1_700_000_100.0)
    assert second["validation_status"] == UNKNOWN
    assert second["validation_note"] == UNKNOWN

    # 模拟进程重启: 新引擎上改参规则首次触发仍是 unknown (不对任意参数自动绑定)
    eng2 = MonitorRuleEngine()
    eng2._strategy_engine = _strategy_engine(meta)
    restarted = eng2._evidence_snapshot_fields(changed, "strategy", now=1_700_000_200.0)
    assert restarted["validation_status"] == UNKNOWN

    # 显式 validated_rule_version == 当前指纹 → 采信
    explicit = dict(changed, validated_rule_version=rule_version(changed))
    assert (
        eng2._evidence_snapshot_fields(explicit, "strategy", now=1_700_000_300.0)[
            "validation_status"
        ]
        == "reverse"
    )
    # 显式版本滞后 (参数又被改) → 回落 unknown
    stale_explicit = dict(explicit, cooldown_seconds=999)
    assert (
        eng2._evidence_snapshot_fields(stale_explicit, "strategy", now=1_700_000_400.0)[
            "validation_status"
        ]
        == UNKNOWN
    )


def test_registry_reason_codes():
    registry: dict[str, dict] = {}
    rule = {"id": "r1", "type": "signal", "threshold": 5}
    assert resolve_rule_validation(registry, rule)[2] == "no_recorded_validation"

    recorded = record_validation(registry, rule, "reference_only", "历史未证实，仅供参考")
    assert recorded["recorded"] is True
    status, note, reason = resolve_rule_validation(registry, rule)
    assert (status, note, reason) == ("reference_only", "历史未证实，仅供参考", "ok")

    changed = dict(rule, threshold=6)
    assert resolve_rule_validation(registry, changed) == (
        UNKNOWN,
        UNKNOWN,
        "rule_version_changed",
    )
    assert resolve_validation(registry, "r1", UNKNOWN) == (
        UNKNOWN,
        UNKNOWN,
        "rule_version_unknown",
    )
    # 缺 rule_id 或 status 时不登记
    assert record_validation(registry, {"type": "signal"}, "reverse")["recorded"] is False
    assert record_validation(registry, {"id": "x"}, None)["recorded"] is False


def test_observation_mode_and_unknown_timestamp():
    assert observation_mode("date") == "calendar_only"
    assert observation_mode("signal") == "intraday_forming"
    assert observation_mode("eod") == "eod_snapshot"
    assert observation_mode(None) == UNKNOWN
    snap = build_event_snapshot({"id": "r1", "type": "date"}, "date", market_asof_ts=None)
    assert snap["market_asof_ts"] == UNKNOWN
    assert snap["episode"] == UNKNOWN
    assert snap["episode_id"] == UNKNOWN


def test_rule_version_ignores_volatile_keys_but_not_semantic_ones():
    rule = {"id": "r1", "threshold_pct": 3.0, "cooldown_seconds": 60}
    base = rule_version(rule)
    with_volatile = dict(rule, created_at=123, runtime_warning="w", resolved_symbol_count=9)
    assert rule_version(with_volatile) == base
    assert rule_version(dict(rule, threshold_pct=3.5)) != base
    assert rule_version(None) == UNKNOWN


# ── 环 2: 历史读取兼容 (旧记录缺字段显式 unknown, 不原地回写) ────


def test_legacy_event_normalized_read_only_without_rewriting():
    legacy = {
        "uid": "u-legacy",
        "ts": 1_700_000_000_000,
        "rule_id": "r1",
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "旧事件",
    }
    snapshot_before = dict(legacy)
    normalized = normalize_event_evidence(legacy)

    for field in SNAPSHOT_FIELDS:
        assert normalized[field] == UNKNOWN
    # 原记录不被改写
    assert legacy == snapshot_before
    assert "rule_version" not in legacy
    # 不补 bar_state / evidence_class (老记录缺它们时前端本就不渲染徽章)
    assert "bar_state" not in normalized and "evidence_class" not in normalized
    # 不补零、不填默认验证状态
    assert normalized["market_asof_ts"] == UNKNOWN
    assert normalized["validation_status"] == UNKNOWN


def test_legacy_event_not_rewritten_on_disk(tmp_path):
    import json
    import time

    data_dir = tmp_path
    (data_dir / "user_data").mkdir(parents=True, exist_ok=True)
    path = data_dir / "user_data" / "alerts.jsonl"
    legacy = {
        "uid": "u1",
        "ts": int(time.time() * 1000),
        "rule_id": "r1",
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "旧事件",
    }
    path.write_text(json.dumps(legacy, ensure_ascii=False) + "\n", encoding="utf-8")
    raw_before = path.read_text(encoding="utf-8")

    events = alert_store.list_recent(data_dir)
    assert len(events) == 1
    normalized = normalize_event_evidence(events[0])
    assert normalized["rule_version"] == UNKNOWN
    # 读取 + 归一化后磁盘字节一字未动
    assert path.read_text(encoding="utf-8") == raw_before


# ── 环 2 (a): 同一风险解除后复发 → 新 episode ──────────────────


def test_episode_recurrence_generic_rule():
    eng = MonitorRuleEngine()
    eng.set_rules([_signal_rule()])

    first = eng.evaluate(_signal_df(True))
    assert [e["episode"] for e in first] == [1]
    ep1 = first[0]["episode_id"]

    # 风险解除: 条件不再命中 → 本轮无事件, 但 episode 被置为已解除
    assert eng.evaluate(_signal_df(False)) == []

    second = eng.evaluate(_signal_df(True))
    assert [e["episode"] for e in second] == [2]
    assert second[0]["episode_id"] != ep1
    assert second[0]["episode_id"].endswith(":e2")

    # 持续命中 (冷却 0) 仍属同一 episode, 不递增
    third = eng.evaluate(_signal_df(True))
    assert [e["episode"] for e in third] == [2]


class _FakeSectorService:
    def __init__(self) -> None:
        self.value = 0.0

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


def test_episode_recurrence_sector_rule():
    svc = _FakeSectorService()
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

    # 首轮观测不触发 (上升沿语义): 先建立 False 基线
    svc.value = 0.0
    assert eng.evaluate_sectors(empty, empty, now=99.0) == []

    svc.value = 2.0
    first = eng.evaluate_sectors(empty, empty, now=100.0)
    assert [e["episode"] for e in first] == [1]
    ep1 = first[0]["episode_id"]

    svc.value = 0.0
    assert eng.evaluate_sectors(empty, empty, now=101.0) == []

    svc.value = 2.0
    second = eng.evaluate_sectors(empty, empty, now=102.0)
    assert [e["episode"] for e in second] == [2]
    assert second[0]["episode_id"] != ep1


def test_episode_recurrence_abnormal_rule():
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
    calm = {
        "symbol": SYM,
        "name": "平安银行",
        "board": "主板",
        "st": False,
        "close": 10.0,
        "rt_pct": 0.01,
        "windows": {"3d": {"value": 0.01, "threshold": 0.08, "closeness": 0.1}},
    }
    row = {
        "symbol": SYM,
        "name": "平安银行",
        "board": "主板",
        "st": False,
        "close": 10.0,
        "rt_pct": 0.01,
        "windows": {"3d": {"value": 0.09, "threshold": 0.08, "closeness": 1.12}},
    }

    # 首轮观测不触发 (上升沿语义): 先建立 False 基线
    assert eng.evaluate_abnormal([calm], now=99.0) == []

    first = eng.evaluate_abnormal([row], now=100.0)
    assert [e["episode"] for e in first] == [1]
    ep1 = first[0]["episode_id"]

    # 标的跌出预过滤区间 → 状态置 False (不删除), episode 解除
    assert eng.evaluate_abnormal([], now=101.0) == []

    second = eng.evaluate_abnormal([row], now=102.0)
    assert [e["episode"] for e in second] == [2]
    assert second[0]["episode_id"] != ep1


def test_episode_tracker_direct_semantics():
    tracker = EpisodeTracker()
    v1 = tracker.observe(rule_id="r1", subject="s", namespace="n", active=True)
    assert (v1["episode"], v1["state"], v1["recurred"]) == (1, "active", False)
    assert tracker.observe(rule_id="r1", subject="s", namespace="n", active=True)["episode"] == 1
    resolved = tracker.observe(rule_id="r1", subject="s", namespace="n", active=False)
    assert resolved["state"] == "resolved"
    assert (
        tracker.observe(rule_id="r1", subject="s", namespace="n", active=False)["state"]
        == "resolved"
    )
    v2 = tracker.observe(rule_id="r1", subject="s", namespace="n", active=True)
    assert (v2["episode"], v2["recurred"]) == (2, True)
    assert v2["episode_id"] == "r1:s:n:e2"
    idle = tracker.state_of(rule_id="r1", subject="none", namespace="n")
    assert idle["state"] == "idle" and idle["episode"] == UNKNOWN


# ── 环 2 (b): 旧事件重放幂等, 不污染新状态 ─────────────────────


def test_replay_ledger_idempotent_and_isolated_from_episode_state():
    tracker = EpisodeTracker()
    tracker.observe(rule_id="r1", subject=SYM, namespace="signal_demo", active=True)

    ledger = EventReplayLedger()
    legacy = {
        "uid": "u-1",
        "ts": 1_700_000_000_000,
        "rule_id": "r1",
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "旧事件",
    }
    first = ledger.ingest(legacy)
    second = ledger.ingest(dict(legacy))
    assert first["accepted"] is True and first["duplicate"] is False
    assert second["accepted"] is False and second["duplicate"] is True
    assert len(ledger) == 1
    assert first["identity"] == "uid:u-1"
    # 入账副本缺字段仍为 unknown, 且不污染入参
    assert first["event"]["rule_version"] == UNKNOWN
    assert "rule_version" not in legacy
    assert ledger.ingest(legacy)["duplicate"] is True

    # 无 uid 的旧事件按指纹去重
    no_uid = {k: v for k, v in legacy.items() if k != "uid"}
    assert ledger.ingest(no_uid)["identity"].startswith("fp:")
    assert ledger.ingest(dict(no_uid))["duplicate"] is True

    # 重放不触碰 episode 状态机 (仍为 episode 1 / active)
    view = tracker.state_of(rule_id="r1", subject=SYM, namespace="signal_demo")
    assert view["episode"] == 1 and view["state"] == "active"


# ── 环 2 (c): 陈旧数据恢复 ─────────────────────────────────────


def test_stale_data_then_recovery_is_not_inherited():
    tracker = DataFreshnessTracker(max_age_seconds=900.0)
    asof = 1_700_000_000_000

    stale = tracker.observe("r1", asof_ts=asof, now_ms=asof + 3_600_000)
    assert stale["state"] == "stale" and stale["stale"] is True
    assert stale["recovered"] is False

    recovered = tracker.observe("r1", asof_ts=asof + 3_600_000, now_ms=asof + 3_600_100)
    assert recovered["state"] == "fresh"
    assert recovered["stale"] is False
    assert recovered["recovered"] is True
    assert recovered["previous"] == "stale"

    unknown = tracker.observe("r1", asof_ts=None, now_ms=asof)
    assert unknown["state"] == UNKNOWN and unknown["undecidable"] is True
    assert tracker.state_of("r1") == UNKNOWN
    again = tracker.observe("r1", asof_ts=asof + 3_600_000, now_ms=asof + 3_600_200)
    assert again["state"] == "fresh" and again["recovered"] is True
