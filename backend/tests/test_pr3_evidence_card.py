"""Item 97 Stage 3 (PR-3) 环 3 只读证据卡契约 + 环 4 跨仓合成只读 JSON 对账夹具。

环 4 说明: 仅以离线合成输入与规范化期望 JSON 对账, **不 import 任何跨仓包**
(只读参照跨仓审计模块的 PASS/WARN/BLOCK/INDETERMINATE 词表与「缺失即不可判」语义)。
"""
from __future__ import annotations

import json
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import monitor_rules as monitor_rules_api
from app.services import alert_store
from app.strategy import monitor_rules
from app.strategy.evidence_card import (
    CARD_FIELDS,
    CARD_STATUSES,
    EVIDENCE_CARD_SCHEMA_VERSION,
    build_evidence_card,
    card_to_json,
)
from app.strategy.evidence_snapshot import UNKNOWN, rule_version

FIXTURE = Path(__file__).parent / "fixtures" / "pr3_evidence_card_expected.json"

ASOF = 1_700_000_000_000
SYM = "000001.SH"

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


def _rule() -> dict:
    """落盘/接口路径会用 normalize 补齐默认字段, 这里对齐同一形态。"""
    return monitor_rules.normalize(dict(BASE_RULE))


def _complete_event(
    rule: dict,
    *,
    asof: int = ASOF,
    rv: str | None = None,
    validation: str = "reference_only",
    note: str = "历史未证实，仅供参考",
) -> dict:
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
        "rule_version": rule_version(rule) if rv is None else rv,
        "market_asof_ts": asof,
        "validation_status": validation,
        "validation_note": note,
        "episode": 1,
        "episode_id": "r1:000001.SH:signal_demo:e1",
    }


def _legacy_event(rule: dict, *, ts: int = ASOF) -> dict:
    return {
        "uid": "u-legacy",
        "ts": ts,
        "rule_id": rule["id"],
        "source": "signal",
        "type": "signal_demo",
        "symbol": SYM,
        "message": "旧事件",
    }


def _scenarios() -> dict[str, dict]:
    rule = dict(BASE_RULE)
    changed = dict(rule, cooldown_seconds=600)
    recovered_asof = ASOF + 3_600_000
    return {
        "complete_fresh": build_evidence_card(
            _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=ASOF + 60_000
        ),
        "warn_reverse": build_evidence_card(
            _complete_event(rule, validation="reverse", note="历史上该信号后 20 日显著跑输行业"),
            rule,
            evidence=dict(EVIDENCE),
            now_ms=ASOF + 60_000,
        ),
        "stale_and_expired": build_evidence_card(
            _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=ASOF + 3_600_000
        ),
        "recovered_fresh": build_evidence_card(
            _complete_event(rule, asof=recovered_asof),
            rule,
            evidence=dict(EVIDENCE),
            now_ms=recovered_asof + 1_000,
        ),
        "missing_evidence": build_evidence_card(
            _legacy_event(rule), rule, now_ms=ASOF + 60_000
        ),
        "rule_version_changed": build_evidence_card(
            _complete_event(rule, validation="reverse", note="历史上该信号后 20 日显著跑输行业"),
            changed,
            evidence=dict(EVIDENCE),
            now_ms=ASOF + 60_000,
        ),
    }


# ── 环 3: 契约字段 / 状态派生 / unknown 语义 ─────────────────────


def test_card_contract_fields_are_frozen_and_versioned():
    rule = dict(BASE_RULE)
    card = build_evidence_card(
        _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=ASOF + 60_000
    )
    assert card["schema_version"] == EVIDENCE_CARD_SCHEMA_VERSION == "evidence_card_v1"
    assert card["read_only"] is True
    assert set(CARD_FIELDS) <= set(card)
    # 契约必含字段一个不少
    for key in (
        "sample_purpose",
        "pool",
        "time_window",
        "executable_at",
        "blocks_and_missing",
        "cost_assumption",
        "benchmark_comparison",
        "status",
        "expires_at",
        "rule_version",
        "market_asof_ts",
        "observation_mode",
    ):
        assert key in card, key
    assert card["status"] in CARD_STATUSES
    assert card["blocks_and_missing"] == {"blocks": [], "missing": []}
    assert card["expires_at"] == ASOF + 900 * 1000


def test_card_missing_fields_are_explicit_unknown_never_zero_filled():
    rule = dict(BASE_RULE)
    card = build_evidence_card(_legacy_event(rule), rule, now_ms=ASOF + 60_000)
    for key in (
        "sample_purpose",
        "pool",
        "time_window",
        "executable_at",
        "cost_assumption",
        "benchmark_comparison",
        "rule_version",
        "market_asof_ts",
        "observation_mode",
        "expires_at",
        "validation_status",
        "episode",
        "episode_id",
    ):
        assert card[key] == UNKNOWN, key
    assert card["status"] == "INDETERMINATE"
    missing = card["blocks_and_missing"]["missing"]
    for key in (
        "sample_purpose",
        "pool",
        "time_window",
        "executable_at",
        "cost_assumption",
        "benchmark_comparison",
        "market_asof_ts",
        "rule_version",
        "validation_status_unknown",
    ):
        assert key in missing, key


def test_card_status_derivation():
    rule = dict(BASE_RULE)
    fresh_now = ASOF + 60_000
    assert (
        build_evidence_card(
            _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=fresh_now
        )["status"]
        == "PASS"
    )
    assert (
        build_evidence_card(
            _complete_event(rule, validation="retired", note="已下线，不作为买点展示，也不推送"),
            rule,
            evidence=dict(EVIDENCE),
            now_ms=fresh_now,
        )["status"]
        == "WARN"
    )
    stale = build_evidence_card(
        _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=ASOF + 3_600_000
    )
    assert stale["status"] == "BLOCK"
    assert stale["stale"] is True
    assert stale["blocks_and_missing"]["blocks"] == ["stale_market_data", "evidence_expired"]
    assert (
        build_evidence_card(
            _legacy_event(rule), rule, now_ms=fresh_now
        )["status"]
        == "INDETERMINATE"
    )


def test_card_rule_version_changed_never_inherits_validation():
    rule = dict(BASE_RULE)
    changed = dict(rule, cooldown_seconds=600)
    event = _complete_event(rule, validation="reverse", note="历史上该信号后 20 日显著跑输行业")
    card = build_evidence_card(event, changed, evidence=dict(EVIDENCE), now_ms=ASOF + 60_000)
    assert card["rule_version"] == rule_version(rule)
    assert card["validation_status"] == UNKNOWN
    assert card["validation_note"] == UNKNOWN
    assert card["status"] == "INDETERMINATE"
    missing = card["blocks_and_missing"]["missing"]
    assert "rule_version_mismatch" in missing
    assert "validation_status_unknown" in missing


def test_card_expiry_boundary_is_inclusive_of_ttl():
    rule = dict(BASE_RULE)
    event = _complete_event(rule)
    at_boundary = build_evidence_card(
        event, rule, evidence=dict(EVIDENCE), now_ms=ASOF + 900 * 1000
    )
    assert at_boundary["status"] == "PASS"
    past = build_evidence_card(
        event, rule, evidence=dict(EVIDENCE), now_ms=ASOF + 900 * 1000 + 1
    )
    assert past["status"] == "BLOCK"
    assert "evidence_expired" in past["blocks_and_missing"]["blocks"]


def test_card_stale_then_recovered_does_not_inherit_stale_flag():
    rule = dict(BASE_RULE)
    stale = build_evidence_card(
        _complete_event(rule), rule, evidence=dict(EVIDENCE), now_ms=ASOF + 3_600_000
    )
    assert stale["stale"] is True
    recovered_asof = ASOF + 3_600_000
    recovered = build_evidence_card(
        _complete_event(rule, asof=recovered_asof),
        rule,
        evidence=dict(EVIDENCE),
        now_ms=recovered_asof + 1_000,
    )
    assert recovered["stale"] is False
    assert recovered["status"] == "PASS"
    assert recovered["blocks_and_missing"] == {"blocks": [], "missing": []}


def test_card_strict_json_rejects_nan_and_normalizes_non_finite():
    rule = dict(BASE_RULE)
    evidence = dict(EVIDENCE)
    evidence["pool"] = float("nan")
    card = build_evidence_card(_complete_event(rule), rule, evidence=evidence, now_ms=ASOF + 60_000)
    assert card["pool"] == UNKNOWN
    raw = card_to_json(card)
    parsed = json.loads(raw, parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)))
    assert parsed == card
    assert "NaN" not in raw and "Infinity" not in raw


def test_card_never_mutates_event_and_does_not_write_files(tmp_path):
    rule = dict(BASE_RULE)
    event = _legacy_event(rule)
    before = dict(event)
    build_evidence_card(event, rule, now_ms=ASOF + 60_000)
    assert event == before
    assert list(tmp_path.iterdir()) == []


# ── 环 4: 跨仓合成只读 JSON 对账夹具 ───────────────────────────


def test_status_vocabulary_matches_cross_repo_audit_literals():
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert list(CARD_STATUSES) == ["PASS", "WARN", "BLOCK", "INDETERMINATE"]
    assert fixture["status_vocabulary"] == list(CARD_STATUSES)
    assert fixture["schema_version"] == EVIDENCE_CARD_SCHEMA_VERSION


@pytest.mark.parametrize(
    "name",
    [
        "complete_fresh",
        "warn_reverse",
        "stale_and_expired",
        "recovered_fresh",
        "missing_evidence",
        "rule_version_changed",
    ],
)
def test_card_json_reconciles_with_normalized_expected_fixture(name):
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    cards = _scenarios()
    assert set(cards) == set(fixture["scenarios"])
    expected = fixture["scenarios"][name]
    actual_raw = card_to_json(cards[name])
    actual = json.loads(actual_raw, parse_constant=_reject_constant)
    assert actual == expected
    # 严格 JSON: 无 NaN/Infinity 字面量, 键序稳定 (sort_keys)
    assert "NaN" not in actual_raw and "Infinity" not in actual_raw
    assert actual_raw == json.dumps(
        expected, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )


def _reject_constant(name: str):
    raise ValueError(f"non-finite JSON constant: {name}")


# ── 环 1 读侧: 只读证据卡 API 透传 (旧事件原样还原) ─────────────


def _client(tmp_path) -> TestClient:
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


def test_evidence_card_endpoint_reads_event_and_rule_readonly(tmp_path):
    rule = _rule()
    monitor_rules.save_one(tmp_path, rule)
    now_ms = int(time.time() * 1000)
    event = _complete_event(rule, asof=now_ms)
    alert_store.append_many(tmp_path, [event])
    before = (tmp_path / "user_data" / "alerts.jsonl").read_text(encoding="utf-8")

    client = _client(tmp_path)
    resp = client.get(
        "/api/monitor-rules/evidence-card",
        params={"rule_id": "r1", "event_uid": "u-1"},
    )
    assert resp.status_code == 200, resp.text
    card = resp.json()
    assert card["schema_version"] == "evidence_card_v1"
    assert card["read_only"] is True
    assert card["rule_id"] == "r1"
    assert card["rule_version"] == rule_version(rule)
    assert card["validation_status"] == "reference_only"
    assert card["status"] == "INDETERMINATE"  # 无外部证据字段 → 不编造
    assert card["blocks_and_missing"]["missing"]
    # 只读: 告警文件字节未变
    assert (tmp_path / "user_data" / "alerts.jsonl").read_text(encoding="utf-8") == before


def test_evidence_card_endpoint_legacy_event_yields_unknown(tmp_path):
    rule = _rule()
    monitor_rules.save_one(tmp_path, rule)
    alert_store.append_many(tmp_path, [_legacy_event(rule, ts=int(time.time() * 1000))])

    client = _client(tmp_path)
    resp = client.get(
        "/api/monitor-rules/evidence-card",
        params={"rule_id": "r1", "event_uid": "u-legacy"},
    )
    assert resp.status_code == 200, resp.text
    card = resp.json()
    assert card["rule_version"] == UNKNOWN
    assert card["market_asof_ts"] == UNKNOWN
    assert card["validation_status"] == UNKNOWN
    assert card["status"] == "INDETERMINATE"


def test_evidence_card_endpoint_missing_event_still_returns_card(tmp_path):
    rule = _rule()
    monitor_rules.save_one(tmp_path, rule)
    client = _client(tmp_path)
    resp = client.get("/api/monitor-rules/evidence-card", params={"rule_id": "r1"})
    assert resp.status_code == 200, resp.text
    card = resp.json()
    assert card["status"] == "INDETERMINATE"
    assert card["rule_id"] == "r1"
    assert card["rule_version"] == rule_version(rule)
