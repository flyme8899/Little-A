"""V9 I-1 R3 离线合成闭环：六组对照 + 反例 + 并发探针 + R3 全量修补实证（零外网依赖）。"""
from __future__ import annotations

import json
import math
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import v9_flow
from app.config import settings
from app.market_time import CN_TZ
from app.services import alert_store, market_recap_reports
from app.services import v9_flow_evidence as v9ev
from app.services import v9_watch_plan_store as wp
from app.services.v9_watch_plan_store import RESOLUTION_STATUSES, db_path
from app.strategy.evidence_snapshot import EVIDENCE_SCHEMA_VERSION, rule_version


def _weekday_after(d: date, direction: int = 1) -> date:
    cur = d + timedelta(days=direction)
    while cur.weekday() >= 5:
        cur += timedelta(days=direction)
    return cur


TODAY = datetime.now(CN_TZ).date()
D1 = TODAY.isoformat()
D0 = _weekday_after(TODAY, -1).isoformat()
D2 = _weekday_after(TODAY, 1).isoformat()
OLD_DAY = (TODAY - timedelta(days=10)).isoformat()

SYMBOLS = [
    {"symbol": "000001.SZ", "read_only_note": "只读观察", "frozen_context": {"as_of": D0}},
    {"symbol": "600519.SH", "read_only_note": "同股多计划可并存", "frozen_context": {"strategy": "synthetic"}},
]
RULE_V1 = {
    "id": "rule_v9_i1",
    "name": "合成规则",
    "type": "signal",
    "scope": "symbols",
    "symbols": ["000001.SZ", "600519.SH"],
    "logic": "or",
    "conditions": [{"field": "signal_demo", "op": "truth"}],
    "cooldown_seconds": 300,
    "enabled": True,
}
RULE_V2 = {**RULE_V1, "cooldown_seconds": 600}
RULE_DISABLED = {**RULE_V1, "enabled": False}

_CLOCK: dict[str, int] = {"ms": 0}


def _at(date_str: str, hour: int, minute: int = 0) -> int:
    return int(datetime.fromisoformat(f"{date_str}T{hour:02d}:{minute:02d}:00+08:00").timestamp() * 1000)


def _clock(ms: int) -> None:
    _CLOCK["ms"] = int(ms)


@pytest.fixture(autouse=True)
def _reset_runtime():
    wp.set_clock_ms(lambda: _CLOCK["ms"])
    v9_flow.close_runtime()
    v9_flow.set_trading_calendar()
    yield
    wp.set_clock_ms(None)
    v9_flow.close_runtime()
    v9_flow.set_trading_calendar()


def _client(tmp_path: Path) -> TestClient:
    v9_flow.close_runtime()
    app = FastAPI()
    app.include_router(v9_flow.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    app.state.monitor_engine = SimpleNamespace(_rules={"rule_v9_i1": RULE_V1})
    return TestClient(app)


def _enable(monkeypatch) -> None:
    monkeypatch.setattr(settings, "v9_watch_plan_enabled", True)


def _plan_body(date_str: str, plan_id: str = "plan_A", **kwargs) -> dict:
    return {
        "plan_id": plan_id,
        "effective_trade_date": date_str,
        "source_as_of": D0,
        "source_page": "stock-picker",
        "source_strategy": "synthetic_strategy",
        "source_snapshot_hash": "sig_339",
        "share_asof_mode": None,
        "symbols": SYMBOLS,
        "frozen_context": {"as_of": D0, "signature": "sig_1"},
        **kwargs,
    }


def _alert(uid: str, ts: int, rv: str, *, rule_id: str = "rule_v9_i1", symbol: str = "000001.SZ") -> dict:
    return {
        "uid": uid,
        "ts": ts,
        "rule_id": rule_id,
        "rule_version": rv,
        "source": "monitor",
        "type": "signal",
        "symbol": symbol,
        "name": "合成标的",
        "message": "合成告警",
        "evidence_schema_version": EVIDENCE_SCHEMA_VERSION,
        "observation_mode": "intraday_forming",
        "market_asof_ts": ts,
        "validation_status": "pass",
        "validation_note": "synthetic",
        "market_data_status": "fresh",
    }


def _ref(alert: dict, **kwargs) -> dict:
    base = {
        "uid": alert.get("uid"),
        "event_time": alert["ts"],
        "rule_version": alert.get("rule_version") or "unknown",
        "rule_id": alert.get("rule_id"),
        "symbol": alert.get("symbol"),
        "link_origin": "manual_reference",
    }
    base.update(kwargs)
    return base


def _write_alerts(tmp_path: Path, alerts: list[dict]) -> None:
    p = alert_store._path(tmp_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("".join(json.dumps(a, ensure_ascii=False) + "\n" for a in alerts), encoding="utf-8")


def _assert_json_finite(obj) -> None:
    text = json.dumps(obj, allow_nan=False)
    assert "NaN" not in text and "Infinity" not in text

    def walk(x):
        if isinstance(x, float):
            assert math.isfinite(x)
        elif isinstance(x, dict):
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)

    walk(obj)


def _persist_reports(monkeypatch, tmp_path: Path, ids: list[str], report_date: str) -> None:
    """在主仓复盘报告持久化存储中真实写入报告（只读校验路径同款）。"""
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    for rid in ids:
        market_recap_reports.save_report(
            {"id": rid, "as_of": report_date, "content": f"# 合成复盘 {rid}", "summary": "synthetic"}
        )


# ── 组 1：选股上下文与 share_asof_mode 白名单 / 同签名不同标的不可互换 ────────

def test_group1_picker_context_whitelist_and_same_signature_isolation(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))

    sym_a = [{"symbol": "000001.SZ", "read_only_note": "A", "frozen_context": {"as_of": D0}}]
    sym_b = [{"symbol": "600519.SH", "read_only_note": "B", "frozen_context": {"as_of": D0}}]
    r1 = client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A", symbols=sym_a))
    r2 = client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_B", symbols=sym_b))
    assert r1.status_code == 200 and r2.status_code == 200, (r1.text, r2.text)
    pa, pb = r1.json()["plan"], r2.json()["plan"]
    assert pa["source_snapshot_hash"] == pb["source_snapshot_hash"] == "sig_339"
    assert pa["symbols"] != pb["symbols"]
    assert [s["symbol"] for s in pa["symbols"]] == ["000001.SZ"]
    assert [s["symbol"] for s in pb["symbols"]] == ["600519.SH"]
    assert pa["share_asof_mode"] is None and pb["share_asof_mode"] is None, "空值必须存 null"

    # 同一签名下的标的不可互换：plan_A 不含 600519.SH
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    alert_b = _alert("uid_sym_interchange", _at(D1, 9), rule_version(RULE_V1), symbol="600519.SH")
    _write_alerts(tmp_path, [alert_b])
    crossed = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(alert_b, plan_id="plan_A", plan_version=1),
    ).json()["resolution"]
    assert crossed["link_status"] == "UNVERIFIED_LINK", crossed
    assert crossed["link_reason"] == "bound_plan_version_not_effective_for_event"
    assert crossed["resolution_status"] == "RESOLVED"

    # share_asof_mode 白名单：null / display_compat / strict_pit 合法；as_of 等非法 422
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_M", share_asof_mode="display_compat")
    ).json()["plan"]["share_asof_mode"] == "display_compat"
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_N", share_asof_mode="strict_pit")
    ).json()["plan"]["share_asof_mode"] == "strict_pit"
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_X", share_asof_mode="as_of")
    ).status_code == 422
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_Y", share_asof_mode="auto")
    ).status_code == 422
    alias = client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_Z", source_page="stock_picker")
    )
    assert alias.status_code == 200 and alias.json()["plan"]["source_page"] == "stock-picker"
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_W", source_page="other_page")
    ).status_code == 422
    _assert_json_finite(alias.json())


# ── 组 2：作用域生效 + 日内改版精确边界（切换前/边界/切换后/迟到） ───────────

def test_group2_scope_and_same_day_boundary(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    client = _client(tmp_path)
    rv1 = rule_version(RULE_V1)
    t10, t11 = _at(D1, 10), _at(D1, 11)

    _clock(t10)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    _clock(t11)
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A", source_snapshot_hash="sig_v2")
    ).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/2/confirm").status_code == 200
    _clock(_at(D2, 9))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D2, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/3/confirm").status_code == 200

    versions = {v["plan_version"]: v for v in client.get("/api/v9-flow/plans/plan_A").json()["versions"]}
    assert versions[1]["status"] == "superseded" and versions[1]["superseded_at_cst"]
    assert versions[1]["superseded_at_ms"] == t11
    assert versions[2]["status"] == "confirmed"
    assert versions[3]["status"] == "confirmed"
    assert {p["plan_version"] for p in client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]} == {2}
    assert {p["plan_version"] for p in client.get("/api/v9-flow/active", params={"trade_date": D2}).json()["active_plans"]} == {3}

    e_before = _alert("uid_before", _at(D1, 9, 30), rv1)
    e_boundary = _alert("uid_boundary", t10, rv1)
    e_switch = _alert("uid_switch", t11, rv1)
    e_after = _alert("uid_after", _at(D1, 13), rv1)
    _write_alerts(tmp_path, [e_before, e_boundary, e_switch, e_after])

    def resolve(alert, **kw):
        return client.post("/api/v9-flow/evidence/resolve", json=_ref(alert, **kw)).json()["resolution"]

    before = resolve(e_before, plan_id="plan_A", plan_version=1)
    assert before["link_status"] == "UNVERIFIED_LINK" and before["resolution_status"] == "RESOLVED"

    b1 = resolve(e_boundary, plan_id="plan_A", plan_version=1)
    assert b1["link_status"] == "VERIFIED_LINK" and b1["resolution_status"] == "RESOLVED"
    assert b1["candidate_plans"][0]["plan_version"] == 1
    b2 = resolve(e_boundary, plan_id="plan_A", plan_version=2)
    assert b2["link_status"] == "UNVERIFIED_LINK"

    s1 = resolve(e_switch, plan_id="plan_A", plan_version=1)
    assert s1["link_status"] == "UNVERIFIED_LINK"
    s2 = resolve(e_switch, plan_id="plan_A", plan_version=2)
    assert s2["link_status"] == "VERIFIED_LINK"
    assert [c["plan_version"] for c in s2["candidate_plans"]] == [2]

    after = resolve(e_after, plan_id="plan_A", plan_version=2)
    assert after["link_status"] == "VERIFIED_LINK"
    late_bad = resolve(e_before, plan_id="plan_A", plan_version=2)
    assert late_bad["link_status"] == "UNVERIFIED_LINK"

    _clock(_at(D1, 13, 30))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_B")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_B/versions/1/confirm").status_code == 200
    e_two = _alert("uid_two_plans", _at(D1, 14), rv1)
    _write_alerts(tmp_path, [e_two])
    unbound = resolve(e_two)
    assert unbound["resolution_status"] == "RESOLVED"
    assert unbound["link_status"] == "UNVERIFIED_LINK"
    assert unbound["link_reason"] == "ambiguous_plan_candidates"
    assert {c["plan_id"] for c in unbound["candidate_plans"]} == {"plan_A", "plan_B"}
    bound = resolve(e_two, plan_id="plan_B", plan_version=1)
    assert bound["link_status"] == "VERIFIED_LINK"

    # P2-1：仅给 plan_id 缺 plan_version 严禁 VERIFIED_LINK
    missing_version = resolve(e_two, plan_id="plan_B")
    assert missing_version["link_status"] == "UNVERIFIED_LINK"
    assert missing_version["link_reason"] == "plan_version_binding_required"
    assert {c["plan_id"] for c in missing_version["candidate_plans"]} == {"plan_A", "plan_B"}

    assert client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(e_two, plan_id="plan_B", plan_version=1, link_origin="auto_triggered_verified"),
    ).status_code == 422


def test_group2_reverse_confirm_and_duplicate_confirm(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 10))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_R")).status_code == 200
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_R")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_R/versions/2/confirm").status_code == 200
    assert client.post("/api/v9-flow/plans/plan_R/versions/1/confirm").status_code == 409
    assert client.post("/api/v9-flow/plans/plan_R/versions/2/confirm").status_code == 409
    assert {p["plan_version"] for p in client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]} == {2}


# ── 组 3：同日多报告 × 多计划引用 × 跨日补录 × 并发幂等 ──────────────────────

def test_group3_multi_reports_and_review_binding(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_1", "mkr_2"], D1)
    _persist_reports(monkeypatch, tmp_path, ["mkr_3"], D2)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    for pid in ("plan_A", "plan_B"):
        assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id=pid)).status_code == 200
        assert client.post(f"/api/v9-flow/plans/{pid}/versions/1/confirm").status_code == 200
    a1 = _alert("uid_A1", _at(D1, 9), rv, symbol="000001.SZ")
    b1 = _alert("uid_B1", _at(D1, 10), rv, symbol="600519.SH")
    _write_alerts(tmp_path, [a1, b1])
    ref_a = _ref(a1, plan_id="plan_A", plan_version=1)
    ref_b = _ref(b1, plan_id="plan_B", plan_version=1)

    r1 = {"review_report_id": "mkr_1", "review_report_date": D1, "evidence_refs": [ref_a, ref_b]}
    r2 = {"review_report_id": "mkr_2", "review_report_date": D1, "evidence_refs": [ref_b]}
    s1 = client.post("/api/v9-flow/reviews", json=r1)
    s2 = client.post("/api/v9-flow/reviews", json=r2)
    assert s1.status_code == 200 and s2.status_code == 200, (s1.text, s2.text)
    rev1 = s1.json()["review"]
    assert rev1["resolution_counts"]["RESOLVED"] == 2
    assert len(rev1["manual_references"]) == 2 and rev1["auto_triggered_verified"] == []
    assert rev1["report_as_of"] == D1
    assert rev1["review_report_date_matches_report"] is True
    for item in rev1["evidence_refs"]:
        assert item["link_status"] == "VERIFIED_LINK"
        assert item["was_ever_verified"] is True
        assert item["frozen_summary"]["message"] == "server_verified_summary"
        assert item["frozen_summary"]["frozen_resolution_status"] == "RESOLVED"
        assert item["frozen_summary"]["plan_effective_trade_date"] == D1
        assert item["frozen_summary"]["review_report_date"] == D1

    rev2 = s2.json()["review"]
    assert len(rev2["evidence_refs"]) == 1 and rev2["evidence_refs"][0]["uid"] == "uid_B1"

    retry = client.post("/api/v9-flow/reviews", json=r1)
    assert retry.status_code == 200 and retry.json()["idempotent"] is True
    assert retry.json()["review"]["evidence_refs"] == rev1["evidence_refs"]
    assert client.post("/api/v9-flow/reviews", json={**r1, "evidence_refs": [ref_a]}).status_code == 409
    assert client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_ghost", "review_report_date": D1, "evidence_refs": []},
    ).status_code == 404

    day_list = client.get("/api/v9-flow/reviews", params={"review_date": D1}).json()["reviews"]
    assert {r["review_report_id"] for r in day_list} == {"mkr_1", "mkr_2"}
    assert client.get("/api/v9-flow/reviews/mkr_1").json()["review"]["review_report_id"] == "mkr_1"
    assert client.get("/api/v9-flow/reviews/mkr_2").json()["review"]["review_report_id"] == "mkr_2"
    assert client.get("/api/v9-flow/reviews/mkr_ghost").status_code == 404

    # 跨日补录：报告日 D2、引用 D1 计划/事件
    s3 = client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_3", "review_report_date": D2, "evidence_refs": [ref_a]},
    )
    assert s3.status_code == 200, s3.text
    rev3 = s3.json()["review"]
    cross = rev3["evidence_refs"][0]
    assert cross["frozen_summary"]["review_report_date"] == D2
    assert cross["frozen_summary"]["plan_effective_trade_date"] == D1
    assert cross["review_report_date"] == D2
    # P3-6：报告自带 as_of=D2 与请求 D2 一致
    assert rev3["report_as_of"] == D2 and rev3["review_report_date_matches_report"] is True

    # 回读隔离：裁剪 A 事件后 mkr_1 中 A 变 NOT_FOUND 而 B 仍 RESOLVED
    _write_alerts(tmp_path, [b1])
    back1 = client.get("/api/v9-flow/reviews/mkr_1").json()["review"]
    by_uid = {item["uid"]: item for item in back1["evidence_refs"]}
    assert by_uid["uid_A1"]["resolution_status"] == "NOT_FOUND_UNKNOWN"
    assert by_uid["uid_B1"]["resolution_status"] == "RESOLVED"
    assert by_uid["uid_A1"]["frozen_summary"]["uid"] == "uid_A1"
    assert by_uid["uid_A1"]["frozen_resolution_status"] == "RESOLVED"
    assert client.get("/api/v9-flow/reviews/mkr_2").json()["review"]["resolution_counts"]["RESOLVED"] == 1
    _assert_json_finite(back1)


def test_group3_p3_6_report_date_mismatch_disclosed(tmp_path: Path, monkeypatch):
    """P3-6：报告 as_of 与请求 review_report_date 不一致时显式披露。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_old"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    a1 = _alert("uid_A", _at(D1, 9), rv)
    _write_alerts(tmp_path, [a1])
    s = client.post(
        "/api/v9-flow/reviews",
        json={
            "review_report_id": "mkr_old",
            "review_report_date": D2,
            "evidence_refs": [_ref(a1, plan_id="plan_A", plan_version=1)],
        },
    )
    assert s.status_code == 200, s.text
    rv_obj = s.json()["review"]
    assert rv_obj["report_as_of"] == D1
    assert rv_obj["review_report_date_matches_report"] is False
    assert rv_obj["review_report_date"] == D2


def test_group3_p3_1_concurrent_same_review_all_200(tmp_path: Path, monkeypatch):
    """P3-1：8 线程并发相同 POST /reviews → 8/8 全 200（1 新建 + 7 幂等）。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_conc"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    a1 = _alert("uid_conc", _at(D1, 9), rv)
    _write_alerts(tmp_path, [a1])
    body = {
        "review_report_id": "mkr_conc",
        "review_report_date": D1,
        "evidence_refs": [_ref(a1, plan_id="plan_A", plan_version=1)],
    }
    with ThreadPoolExecutor(max_workers=8) as pool:
        replies = list(pool.map(lambda _: client.post("/api/v9-flow/reviews", json=body), range(8)))
    assert all(r.status_code == 200 for r in replies), [r.status_code for r in replies]
    payloads = [r.json() for r in replies]
    assert sum(1 for p in payloads if p["idempotent"] is False) == 1
    assert sum(1 for p in payloads if p["idempotent"] is True) == 7
    # 无残缺记录：冻结摘要完整
    stored = client.get("/api/v9-flow/reviews/mkr_conc").json()["review"]
    assert stored["evidence_refs"][0]["frozen_summary"]["frozen_resolution_status"] == "RESOLVED"
    assert stored["evidence_refs"][0]["was_ever_verified"] is True


def test_group3_p2_3_failed_save_leaves_no_partial_record(tmp_path: Path, monkeypatch):
    """P2-3：保存失败（无效计划版本）不落半成品记录，重试成功。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_atomic"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    a1 = _alert("uid_atomic", _at(D1, 9), rv)
    _write_alerts(tmp_path, [a1])
    bad = {
        "review_report_id": "mkr_atomic",
        "review_report_date": D1,
        "evidence_refs": [_ref(a1, plan_id="plan_A", plan_version=99)],
    }
    assert client.post("/api/v9-flow/reviews", json=bad).status_code == 422
    assert client.get("/api/v9-flow/reviews/mkr_atomic").status_code == 404
    good = {
        "review_report_id": "mkr_atomic",
        "review_report_date": D1,
        "evidence_refs": [_ref(a1, plan_id="plan_A", plan_version=1)],
    }
    ok = client.post("/api/v9-flow/reviews", json=good)
    assert ok.status_code == 200 and ok.json()["idempotent"] is False
    assert ok.json()["review"]["evidence_refs"][0]["frozen_summary"]["frozen_resolution_status"] == "RESOLVED"


def test_group3_p3_5_report_storage_error_returns_503(tmp_path: Path, monkeypatch):
    """P3-5：主仓复盘报告存储损坏 → 结构化 503，不再吞成 404。"""
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    reports_path = tmp_path / "user_data" / "ai_market_recaps.json"
    reports_path.parent.mkdir(parents=True, exist_ok=True)
    reports_path.write_text("{broken-json", encoding="utf-8")
    resp = client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_x", "review_report_date": D1, "evidence_refs": []},
    )
    assert resp.status_code == 503, resp.text
    assert resp.json()["detail"]["code"] == "REVIEW_REPORT_STORAGE_READ_FAILED"


# ── 组 4：六态反例 + P2-2 规则存储四场景 + P3-2 was_ever_verified ───────────

def test_group4_six_resolution_states(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_state"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    assert {
        "RESOLVED",
        "EXPIRED_PRUNED",
        "RULE_VERSION_MISMATCH",
        "NOT_FOUND_UNKNOWN",
        "STORAGE_READ_ERROR",
        "UNAVAILABLE",
    } == RESOLUTION_STATUSES
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_S")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_S/versions/1/confirm").status_code == 200

    live = _alert("uid_live", _at(D1, 9), rv)
    _write_alerts(tmp_path, [live])
    ok = client.post(
        "/api/v9-flow/evidence/resolve", json=_ref(live, plan_id="plan_S", plan_version=1)
    ).json()["resolution"]
    assert ok["resolution_status"] == "RESOLVED"
    assert ok["evidence_card"]["schema_version"] == "evidence_card_v1"
    assert ok["link_status"] == "VERIFIED_LINK"
    assert ok["event_record_found"] is True

    fake_old = _alert("uid_fake_old", _at(OLD_DAY, 9), rv)
    fake = client.post("/api/v9-flow/evidence/resolve", json=_ref(fake_old)).json()["resolution"]
    assert fake["resolution_status"] == "NOT_FOUND_UNKNOWN", fake

    aged = _alert("uid_aged", _at(OLD_DAY, 10), rv)
    _write_alerts(tmp_path, [aged])
    aged_res = client.post("/api/v9-flow/evidence/resolve", json=_ref(aged)).json()["resolution"]
    assert aged_res["resolution_status"] == "RESOLVED", aged_res

    _write_alerts(tmp_path, [live])
    frozen = client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_state", "review_report_date": D1,
              "evidence_refs": [_ref(live, plan_id="plan_S", plan_version=1)]},
    ).json()["review"]
    assert frozen["resolution_counts"]["RESOLVED"] == 1
    assert frozen["evidence_refs"][0]["was_ever_verified"] is True

    _write_alerts(tmp_path, [])
    deleted = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert deleted["resolution_status"] == "NOT_FOUND_UNKNOWN", deleted
    assert deleted["resolution_reason"] == "deleted_or_unproven_missing"
    assert deleted["frozen_resolution_status"] == "RESOLVED"

    _clock(_at(D1, 9) + 8 * 86400 * 1000)
    pruned = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert pruned["resolution_status"] == "EXPIRED_PRUNED", pruned
    assert pruned["resolution_reason"] == "older_than_7_day_retention_window"
    assert pruned["frozen_resolution_status"] == "RESOLVED"
    assert pruned["evidence_card"] is None

    _clock(_at(D1, 10))
    base_ts = _at(D1, 9, 30)
    fillers = [_alert(f"uid_fill_{i}", base_ts + 1000 + i, rv) for i in range(alert_store.MAX_RECORDS)]
    _write_alerts(tmp_path, fillers)
    capped = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert capped["resolution_status"] == "EXPIRED_PRUNED", capped
    assert capped["resolution_reason"] == "older_than_5000_record_retention_floor"

    _write_alerts(tmp_path, [live])
    p = alert_store._path(tmp_path)
    with p.open("a", encoding="utf-8") as fh:
        fh.write("{broken-json\n")
    broken = client.post("/api/v9-flow/evidence/resolve", json=_ref(live)).json()["resolution"]
    assert broken["resolution_status"] == "STORAGE_READ_ERROR"
    assert broken["error_code"] == "ALERT_STORAGE_READ_FAILED"

    legacy = {"ts": _at(D1, 11), "rule_id": "rule_v9_i1", "source": "monitor", "message": "老数据"}
    _write_alerts(tmp_path, [legacy])
    legacy_ref = {
        "uid": None, "event_time": legacy["ts"], "rule_version": rv,
        "rule_id": "rule_v9_i1", "symbol": "000001.SZ", "link_origin": "manual_reference",
    }
    unavail = client.post("/api/v9-flow/evidence/resolve", json=legacy_ref).json()["resolution"]
    assert unavail["resolution_status"] == "UNAVAILABLE", unavail
    assert "uid" in unavail["missing_fields"]

    unknown_ver = {"uid": "uid_nover", "ts": _at(D1, 12), "rule_id": "rule_v9_i1", "symbol": "000001.SZ"}
    _write_alerts(tmp_path, [unknown_ver])
    unavail2 = client.post("/api/v9-flow/evidence/resolve", json=_ref(unknown_ver)).json()["resolution"]
    assert unavail2["resolution_status"] == "UNAVAILABLE", unavail2

    _write_alerts(tmp_path, [live])
    client.app.state.monitor_engine = SimpleNamespace(_rules={"rule_v9_i1": RULE_V2})
    changed = client.post(
        "/api/v9-flow/evidence/resolve", json=_ref(live, plan_id="plan_S", plan_version=1)
    ).json()["resolution"]
    assert changed["resolution_status"] == "RULE_VERSION_MISMATCH"
    assert changed["reason"] == "rule_version_changed"
    client.app.state.monitor_engine = SimpleNamespace(_rules={"other_rule": RULE_V1})
    removed = client.post(
        "/api/v9-flow/evidence/resolve", json=_ref(live, plan_id="plan_S", plan_version=1)
    ).json()["resolution"]
    assert removed["resolution_status"] == "RULE_VERSION_MISMATCH"
    assert removed["reason"] == "rule_deleted"
    _assert_json_finite(changed)


def test_group4_p2_2_rule_storage_four_scenarios(tmp_path: Path, monkeypatch):
    """P2-2：无规则引擎 / 规则库空表 / 唯一规则停用 / 规则已删 四场景。"""
    _enable(monkeypatch)
    from app.strategy import monitor_rules
    from app.strategy.monitor import MonitorRuleEngine

    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_S")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_S/versions/1/confirm").status_code == 200
    live = _alert("uid_rule_scn", _at(D1, 9), rv)
    _write_alerts(tmp_path, [live])
    ref = _ref(live, plan_id="plan_S", plan_version=1)

    # 1) 无规则引擎且无持久化规则目录 → 规则存储未加载 → UNAVAILABLE（绝不放行 RESOLVED）
    saved_engine = client.app.state.monitor_engine
    del client.app.state.monitor_engine
    no_engine = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert no_engine["resolution_status"] == "UNAVAILABLE", no_engine
    assert no_engine["reason"] == "rule_storage_unavailable"
    assert no_engine["current_rule_version"] == "unknown"
    assert "current_rules" in no_engine["missing_fields"]

    # 1b) 只读持久化规则目录存在时，无引擎也可核验（经 monitor_rules.normalize 归一化）
    norm_v1 = monitor_rules.normalize(dict(RULE_V1))
    disk_alert = _alert("uid_disk_norm", _at(D1, 9, 30), rule_version(norm_v1))
    _write_alerts(tmp_path, [disk_alert])
    rule_dir = tmp_path / "user_data" / "monitor_rules"
    monitor_rules.save_one(tmp_path, norm_v1)
    via_disk = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(disk_alert, plan_id="plan_S", plan_version=1),
    ).json()["resolution"]
    assert via_disk["resolution_status"] == "RESOLVED", via_disk

    # 2) 规则库空表（目录空且引擎空表）→ 查不到 → rule_deleted
    for stale in rule_dir.glob("*.json"):
        stale.unlink()
    client.app.state.monitor_engine = SimpleNamespace(_rules={})
    empty_table = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(disk_alert, plan_id="plan_S", plan_version=1),
    ).json()["resolution"]
    assert empty_table["resolution_status"] == "RULE_VERSION_MISMATCH"
    assert empty_table["reason"] == "rule_deleted"

    # 3) 真实 MonitorRuleEngine + save_one(disabled) + set_rules(load_all)：
    #    引擎会过滤停用规则，但磁盘归一化规则经合并后仍可核验
    norm_dis = monitor_rules.normalize(dict(RULE_DISABLED))
    monitor_rules.save_one(tmp_path, norm_dis)
    engine = MonitorRuleEngine()
    engine.set_rules(monitor_rules.load_all(tmp_path))
    assert "rule_v9_i1" not in getattr(engine, "_rules", {}), "引擎应过滤 enabled=False 规则"
    client.app.state.monitor_engine = engine
    disabled_alert = _alert("uid_disabled_real", _at(D1, 10), rule_version(norm_dis))
    _write_alerts(tmp_path, [disabled_alert])
    disabled_ref = _ref(disabled_alert, plan_id="plan_S", plan_version=1)
    disabled_res = client.post("/api/v9-flow/evidence/resolve", json=disabled_ref).json()["resolution"]
    assert disabled_res["resolution_status"] == "RESOLVED", disabled_res
    # 改版前告警（旧指纹）→ rule_version_changed（非 rule_deleted）
    old_rv = rule_version({**norm_dis, "cooldown_seconds": 120})
    old_alert = _alert("uid_disabled_oldver", _at(D1, 11), old_rv)
    _write_alerts(tmp_path, [old_alert])
    old_res = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(old_alert, plan_id="plan_S", plan_version=1),
    ).json()["resolution"]
    assert old_res["resolution_status"] == "RULE_VERSION_MISMATCH", old_res
    assert old_res["reason"] == "rule_version_changed"

    # 4) 规则已删（目录空且引擎规则库不含该 rule_id）→ rule_deleted
    for stale in rule_dir.glob("*.json"):
        stale.unlink()
    _write_alerts(tmp_path, [live])
    client.app.state.monitor_engine = SimpleNamespace(_rules={"other_rule": RULE_V1})
    removed_res = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert removed_res["resolution_status"] == "RULE_VERSION_MISMATCH"
    assert removed_res["reason"] == "rule_deleted"

    client.app.state.monitor_engine = saved_engine


def test_group4_p3_2_was_ever_verified_on_rule_mismatch(tmp_path: Path, monkeypatch):
    """P3-2：保存时规则改版但原事件真实存在 → was_ever_verified=True，裁剪后可进 EXPIRED_PRUNED。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_mismatch"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_S")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_S/versions/1/confirm").status_code == 200
    live = _alert("uid_rule_changed_save", _at(D1, 9), rv)
    _write_alerts(tmp_path, [live])
    client.app.state.monitor_engine = SimpleNamespace(_rules={"rule_v9_i1": RULE_V2})
    saved = client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_mismatch", "review_report_date": D1,
              "evidence_refs": [_ref(live, plan_id="plan_S", plan_version=1)]},
    )
    assert saved.status_code == 200, saved.text
    item = saved.json()["review"]["evidence_refs"][0]
    assert item["frozen_resolution_status"] == "RULE_VERSION_MISMATCH"
    assert item["was_ever_verified"] is True
    # 8 天后出窗裁剪 → EXPIRED_PRUNED
    _clock(_at(D1, 9) + 8 * 86400 * 1000)
    _write_alerts(tmp_path, [])
    back = client.get("/api/v9-flow/reviews/mkr_mismatch").json()["review"]["evidence_refs"][0]
    assert back["resolution_status"] == "EXPIRED_PRUNED", back
    assert back["frozen_resolution_status"] == "RULE_VERSION_MISMATCH"


# ── 组 5：交易日历（连休跳日 / 缺日历拒推 / 缓存零污染）+ P1-1 同日限定 ─────

def test_group5_calendar_and_concurrency(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_C")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_C/versions/1/confirm").status_code == 200

    d_next = TODAY + timedelta(days=1)
    d_gap = TODAY + timedelta(days=3)
    cal = {D1, d_gap.isoformat()}
    v9_flow.set_trading_calendar(trading_days=cal)
    assert client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1,
              "target_trade_date": d_next.isoformat()},
    ).status_code == 422
    co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1},
    )
    assert co.status_code == 200, co.text
    assert co.json()["plan"]["effective_trade_date"] == d_gap.isoformat()
    assert co.json()["idempotent"] is False
    assert co.json()["plan"]["status"] == "draft"
    assert client.get("/api/v9-flow/active", params={"trade_date": d_gap.isoformat()}).json()["active_plans"] == []

    target2 = (d_gap + timedelta(days=1)).isoformat()
    v9_flow.set_trading_calendar(trading_days={D1, d_gap.isoformat(), target2})
    with ThreadPoolExecutor(max_workers=8) as pool:
        replies = list(pool.map(
            lambda _: client.post(
                "/api/v9-flow/carry-over",
                json={"source_plan_id": "plan_C", "source_plan_version": 1,
                      "target_trade_date": target2, "idempotency_key": "carry-once"},
            ),
            range(8),
        ))
    assert all(r.status_code == 200 for r in replies), [r.text for r in replies]
    bodies = [r.json() for r in replies]
    assert len({b["plan"]["plan_version"] for b in bodies}) == 1
    assert sum(1 for b in bodies if not b["idempotent"]) == 1
    assert sum(1 for b in bodies if b["idempotent"]) == 7
    assert client.get("/api/v9-flow/active", params={"trade_date": target2}).json()["active_plans"] == []

    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_C2")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_C2/versions/1/confirm").status_code == 200
    swapped = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C2", "source_plan_version": 1,
              "target_trade_date": target2, "idempotency_key": "carry-once"},
    )
    assert swapped.status_code == 409, swapped.text

    draft_v = bodies[0]["plan"]["plan_version"]
    assert client.post(f"/api/v9-flow/plans/plan_C/versions/{draft_v}/confirm").status_code == 200
    retry = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1, "target_trade_date": target2},
    )
    assert retry.status_code == 409, retry.text

    v9_flow.set_trading_calendar(trading_days={"2026-01-05", "2026-01-06", "2026-01-07"})
    assert client.post("/api/v9-flow/plans", json=_plan_body("2026-01-05", plan_id="plan_old")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_old/versions/1/confirm").status_code == 200
    backfill = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_old", "source_plan_version": 1, "base_trade_date": "2026-01-06"},
    )
    assert backfill.status_code == 200, backfill.text
    assert backfill.json()["plan"]["effective_trade_date"] == "2026-01-07"

    # 缺日历：无注入 + fuyao 不可用 → 422 拒推，且不触碰共享缓存
    v9_flow.set_trading_calendar()
    monkeypatch.setattr(v9_flow, "_fuyao_trading_days", lambda: None)
    from app.services import trading_day as shared_calendar

    before_cache = (
        shared_calendar._CACHE.day,
        shared_calendar._CACHE.verdict,
        shared_calendar._CACHE.probed_at,
    )
    no_cal = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_old", "source_plan_version": 1, "base_trade_date": "2026-01-06"},
    )
    assert no_cal.status_code == 422, no_cal.text
    after_cache = (
        shared_calendar._CACHE.day,
        shared_calendar._CACHE.verdict,
        shared_calendar._CACHE.probed_at,
    )
    assert after_cache == before_cache, "交易日历查询不得触碰共享 _CACHE"
    _assert_json_finite(backfill.json())


def test_group5_p1_1_unrelated_plan_on_target_day_does_not_block(tmp_path: Path, monkeypatch):
    """P1-1：目标日存在无关计划 pother 时，对 pa 的沿用仍成功 200 且仅产 pa 新草稿。"""
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    v9_flow.set_trading_calendar(trading_days={D1, D2})
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="pa")).status_code == 200
    assert client.post("/api/v9-flow/plans/pa/versions/1/confirm").status_code == 200
    # 目标日 D2 预先存在无关计划 pother
    assert client.post("/api/v9-flow/plans", json=_plan_body(D2, plan_id="pother")).status_code == 200
    assert client.post("/api/v9-flow/plans/pother/versions/1/confirm").status_code == 200
    co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "pa", "source_plan_version": 1, "target_trade_date": D2},
    )
    assert co.status_code == 200, co.text
    assert co.json()["plan"]["plan_id"] == "pa"
    assert co.json()["plan"]["effective_trade_date"] == D2
    assert co.json()["plan"]["status"] == "draft"
    versions_pa = client.get("/api/v9-flow/plans/pa").json()["versions"]
    assert [v["plan_version"] for v in versions_pa] == [1, 2]
    assert client.get("/api/v9-flow/plans/pother").json()["versions"][0]["status"] == "confirmed"


# ── 组 6：OFF 零副作用 / 边界防 500 / 只读零建表 / 单次读盘 ──────────────────

def test_group6_off_validation_and_readonly(tmp_path: Path, monkeypatch):
    client = _client(tmp_path)
    calls = [
        ("GET", "/api/v9-flow/health", None),
        ("POST", "/api/v9-flow/plans", _plan_body(D1)),
        ("POST", "/api/v9-flow/plans/plan_A/versions/1/confirm", None),
        ("GET", "/api/v9-flow/active", None),
        ("POST", "/api/v9-flow/carry-over", {"source_plan_id": "plan_A", "source_plan_version": 1}),
        ("POST", "/api/v9-flow/evidence/resolve",
         {"uid": "u", "event_time": 946684800000, "rule_version": "rv", "symbol": "000001.SZ"}),
        ("POST", "/api/v9-flow/reviews",
         {"review_report_id": "mkr_1", "review_report_date": D1, "evidence_refs": []}),
        ("GET", "/api/v9-flow/reviews", None),
        ("GET", "/api/v9-flow/reviews/mkr_1", None),
    ]
    for method, path, body in calls:
        resp = client.request(method, path, json=body)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["enabled"] is False and data["status"] == "disabled", data
        _assert_json_finite(data)
    assert not db_path(tmp_path).exists()

    _enable(monkeypatch)
    _clock(_at(D1, 8))
    # P3-7：启用后纯读接口在库文件不存在时不建库不建表
    assert client.get("/api/v9-flow/plans").json()["plans"] == []
    assert client.get("/api/v9-flow/plans/plan_A").json()["versions"] == []
    assert client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"] == []
    assert client.get("/api/v9-flow/reviews").json()["reviews"] == []
    assert client.get("/api/v9-flow/reviews/mkr_none").status_code == 404
    assert not db_path(tmp_path).exists(), "纯读接口不得建库"

    alerts_path = alert_store._path(tmp_path)
    alerts_path.parent.mkdir(parents=True, exist_ok=True)
    alerts_path.write_text("", encoding="utf-8")
    before = alerts_path.read_bytes()
    assert client.get("/api/v9-flow/reviews", params={"review_date": D1}).json()["reviews"] == []
    # 嵌套 NaN / Infinity 422
    bad_nan = '{"plan_id":"x","effective_trade_date":"' + D1 + '","symbols":[{"symbol":"000001.SZ","frozen_context":{"deep":{"p":NaN}}}]}'
    bad_inf = '{"plan_id":"x","effective_trade_date":"' + D1 + '","symbols":[],"frozen_context":{"p":Infinity}}'
    for body in (bad_nan, bad_inf):
        resp = client.post("/api/v9-flow/plans", content=body, headers={"content-type": "application/json"})
        assert resp.status_code == 422, resp.text
    # 敏感/交易字段规范化拒绝（覆盖点/空格/下划线）
    for key in ("limitPrice", "buyQty", "order-id", "orderNo", "order_no", "order id", "order.id", "buy qty"):
        resp = client.post("/api/v9-flow/plans", json=_plan_body(
            D1, symbols=[{"symbol": "000001.SZ", "frozen_context": {key: 1}}]
        ))
        assert resp.status_code == 422, (key, resp.text)
    # 前端自报 frozen_summary 拒绝
    fake_frozen = {
        "review_report_id": "mkr_x", "review_report_date": D1,
        "evidence_refs": [_ref(_alert("u", _at(D1, 9), "rv1:x"), frozen_summary={"fake": 1})],
    }
    assert client.post("/api/v9-flow/reviews", json=fake_frozen).status_code == 422
    assert client.get("/api/v9-flow/active", params={"trade_date": "bad-date"}).status_code == 422
    assert client.get("/api/v9-flow/active").status_code == 422
    assert alerts_path.read_bytes() == before


def test_group6_p2_5_bounds_no_500(tmp_path: Path, monkeypatch):
    """P2-5：体积/递归/版本号/时间戳/超长字符串全部 4xx，绝不 500。"""
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200

    # 1) 原始请求体 > 256KB → 413
    huge = b'{"plan_id":"x","effective_trade_date":"' + D1.encode() + b'","symbols":[{"symbol":"000001.SZ","frozen_context":{"pad":"' + b"A" * (300 * 1024) + b'"}}]}'
    r_big = client.post("/api/v9-flow/plans", content=huge, headers={"content-type": "application/json"})
    assert r_big.status_code in (413, 422), r_big.status_code
    assert r_big.status_code == 413
    # 2) 深嵌套 JSON（触发 RecursionError）→ 422
    deep = '{"plan_id":"x","effective_trade_date":"' + D1 + '","symbols":[],"frozen_context":' + "[" * 5000 + "]" * 5000 + "}"
    r_deep = client.post("/api/v9-flow/plans", content=deep, headers={"content-type": "application/json"})
    assert r_deep.status_code == 422, r_deep.status_code
    # 3) plan_version 超上界（path 与 body）→ 422
    r_ver = client.post("/api/v9-flow/plans/plan_A/versions/100000000000000000000/confirm")
    assert r_ver.status_code == 422, r_ver.status_code
    body_ver = _plan_body(D1, plan_id="plan_B")
    r_body_ver = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(_alert("u", _at(D1, 9), "rv1:x"), plan_id="plan_A", plan_version=10**20),
    )
    assert r_body_ver.status_code == 422, r_body_ver.status_code
    # 4) event_time 超界（10^30）→ 422；下界外也 422
    r_et = client.post(
        "/api/v9-flow/evidence/resolve",
        json={"uid": "u", "event_time": 10**30, "rule_version": "rv1:x", "rule_id": "r", "symbol": "000001.SZ", "link_origin": "manual_reference"},
    )
    assert r_et.status_code == 422, r_et.status_code
    r_et_low = client.post(
        "/api/v9-flow/evidence/resolve",
        json={"uid": "u", "event_time": 12345, "rule_version": "rv1:x", "rule_id": "r", "symbol": "000001.SZ", "link_origin": "manual_reference"},
    )
    assert r_et_low.status_code == 422, r_et_low.status_code
    # 5) 任意深度字符串超 500 → 422
    long_ctx = {"deep": {"nested": [{"note": "B" * 600}]}}
    r_long = client.post(
        "/api/v9-flow/plans",
        json=_plan_body(D1, plan_id="plan_L", frozen_context=long_ctx),
    )
    assert r_long.status_code == 422, r_long.status_code
    _assert_json_finite(body_ver)


def test_group6_p3_7_read_once_and_no_create_table(tmp_path: Path, monkeypatch):
    """P3-7：resolve_review 单次请求只整读 alerts.jsonl 一次。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_read"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    a1 = _alert("uid_r1", _at(D1, 9), rv)
    b1 = _alert("uid_r2", _at(D1, 10), rv, symbol="600519.SH")
    _write_alerts(tmp_path, [a1, b1])
    assert client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_read", "review_report_date": D1,
              "evidence_refs": [
                  _ref(a1, plan_id="plan_A", plan_version=1),
                  _ref(b1, plan_id="plan_A", plan_version=1),
              ]},
    ).status_code == 200

    calls = {"n": 0}
    real_read = v9ev.read_alerts

    def counting_read(data_dir):
        calls["n"] += 1
        return real_read(data_dir)

    monkeypatch.setattr(v9ev, "read_alerts", counting_read)
    resp = client.get("/api/v9-flow/reviews/mkr_read")
    assert resp.status_code == 200
    assert len(resp.json()["review"]["evidence_refs"]) == 2
    assert calls["n"] == 1, f"单次回读应仅读盘 1 次，实际 {calls['n']} 次"


# ── 组 7：e3245 口径 as_of / snapshot_ver 全链路透传留存 ────────────────────

def test_group7_asof_and_snapshot_ver_passthrough(tmp_path: Path, monkeypatch):
    """source_as_of / source_snapshot_hash 写入计划并在计划查询、复盘绑定、回读全链路留存。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_pass"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    body = _plan_body(
        D1, plan_id="plan_P", source_as_of="2026-09-10", source_snapshot_hash="sig_abc123"
    )
    created = client.post("/api/v9-flow/plans", json=body)
    assert created.status_code == 200, created.text
    plan = created.json()["plan"]
    assert plan["source_as_of"] == "2026-09-10"
    assert plan["source_snapshot_hash"] == "sig_abc123"

    listed = client.get("/api/v9-flow/plans", params={"plan_id": "plan_P"}).json()["plans"][0]
    assert listed["source_as_of"] == "2026-09-10"
    assert listed["source_snapshot_hash"] == "sig_abc123"
    detail = client.get("/api/v9-flow/plans/plan_P").json()["versions"][0]
    assert detail["source_as_of"] == "2026-09-10"
    assert detail["source_snapshot_hash"] == "sig_abc123"

    assert client.post("/api/v9-flow/plans/plan_P/versions/1/confirm").status_code == 200
    active = client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"][0]
    assert active["source_as_of"] == "2026-09-10"
    assert active["source_snapshot_hash"] == "sig_abc123"

    alert = _alert("uid_pass", _at(D1, 9), rv)
    _write_alerts(tmp_path, [alert])
    saved = client.post(
        "/api/v9-flow/reviews",
        json={
            "review_report_id": "mkr_pass",
            "review_report_date": D1,
            "evidence_refs": [_ref(alert, plan_id="plan_P", plan_version=1)],
        },
    )
    assert saved.status_code == 200, saved.text
    item = saved.json()["review"]["evidence_refs"][0]
    assert item["source_as_of"] == "2026-09-10"
    assert item["source_snapshot_hash"] == "sig_abc123"
    assert item["frozen_summary"]["source_as_of"] == "2026-09-10"
    assert item["frozen_summary"]["source_snapshot_hash"] == "sig_abc123"

    back = client.get("/api/v9-flow/reviews/mkr_pass").json()["review"]["evidence_refs"][0]
    assert back["source_as_of"] == "2026-09-10"
    assert back["source_snapshot_hash"] == "sig_abc123"
    assert back["frozen_summary"]["source_as_of"] == "2026-09-10"
    assert back["frozen_summary"]["source_snapshot_hash"] == "sig_abc123"

    res = client.post("/api/v9-flow/evidence/resolve", json=_ref(alert)).json()["resolution"]
    cand = next(c for c in res["candidate_plans"] if c["plan_id"] == "plan_P")
    assert cand["source_as_of"] == "2026-09-10"
    assert cand["source_snapshot_hash"] == "sig_abc123"
    _assert_json_finite(back)


# ── 组 8：R4 收尾（P2-2 错键不置 was_ever_verified / P3-1 键名长度） ────────

def test_group8_r4_event_record_found_only_after_key_and_snapshot_checks(tmp_path: Path, monkeypatch):
    """P2-2：错 rule_id / 错 rule_version / 缺快照 早退分支 event_record_found=False，绝不当已验证。"""
    _enable(monkeypatch)
    _persist_reports(monkeypatch, tmp_path, ["mkr_badkey"], D1)
    client = _client(tmp_path)
    rv = rule_version(RULE_V1)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_S")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_S/versions/1/confirm").status_code == 200

    live = _alert("uid_badkey", _at(D1, 9), rv)
    legacy = {"uid": "uid_legacy_badkey", "ts": _at(D1, 9, 30), "rule_id": "rule_v9_i1", "symbol": "000001.SZ"}
    _write_alerts(tmp_path, [live, legacy])

    # 错 rule_id → NOT_FOUND_UNKNOWN, event_record_found False
    ref_wrong_rid = _ref(live, rule_id="other_rule", plan_id="plan_S", plan_version=1)
    res1 = client.post("/api/v9-flow/evidence/resolve", json=ref_wrong_rid).json()["resolution"]
    assert res1["resolution_status"] == "NOT_FOUND_UNKNOWN" and res1["reason"] == "rule_id_mismatch"
    assert res1["event_record_found"] is False
    # 错 rule_version → NOT_FOUND_UNKNOWN, event_record_found False
    ref_wrong_rv = _ref(live, rule_version="rv1:deadbeefdeadbeef", plan_id="plan_S", plan_version=1)
    res2 = client.post("/api/v9-flow/evidence/resolve", json=ref_wrong_rv).json()["resolution"]
    assert res2["resolution_status"] == "NOT_FOUND_UNKNOWN" and res2["reason"] == "rule_version_key_mismatch"
    assert res2["event_record_found"] is False
    # 缺快照（老数据未知版本）→ UNAVAILABLE, event_record_found False
    res3 = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(legacy, plan_id="plan_S", plan_version=1),
    ).json()["resolution"]
    assert res3["resolution_status"] == "UNAVAILABLE"
    assert res3["event_record_found"] is False
    # 正确键 → RESOLVED, event_record_found True
    res_ok = client.post(
        "/api/v9-flow/evidence/resolve",
        json=_ref(live, plan_id="plan_S", plan_version=1),
    ).json()["resolution"]
    assert res_ok["resolution_status"] == "RESOLVED" and res_ok["event_record_found"] is True

    # 错键引用保存 → was_ever_verified False / 冻结态 NOT_FOUND_UNKNOWN
    saved = client.post(
        "/api/v9-flow/reviews",
        json={
            "review_report_id": "mkr_badkey",
            "review_report_date": D1,
            "evidence_refs": [ref_wrong_rid, ref_wrong_rv],
        },
    )
    assert saved.status_code == 200, saved.text
    for item in saved.json()["review"]["evidence_refs"]:
        assert item["was_ever_verified"] is False
        assert item["frozen_resolution_status"] == "NOT_FOUND_UNKNOWN"

    # 8 天后裁剪（原事件早已不在库）回读仍为 NOT_FOUND_UNKNOWN，绝不冒进 EXPIRED_PRUNED
    _write_alerts(tmp_path, [])
    _clock(_at(D1, 9) + 8 * 86400 * 1000)
    back = client.get("/api/v9-flow/reviews/mkr_badkey").json()["review"]["evidence_refs"]
    assert all(i["resolution_status"] == "NOT_FOUND_UNKNOWN" for i in back), back
    _assert_json_finite(back)


def test_group8_r4_p3_1_dict_key_length_bound(tmp_path: Path, monkeypatch):
    """P3-1：assert_strict_json 同步校验 dict 键名长度上限 500 → 422。"""
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    body = _plan_body(D1, plan_id="plan_K", frozen_context={"a": {"k" * 501: "ok"}})
    resp = client.post("/api/v9-flow/plans", json=body)
    assert resp.status_code == 422, resp.text
    ok = client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_K2", frozen_context={"a": {"k" * 500: "ok"}}))
    assert ok.status_code == 200, ok.text
