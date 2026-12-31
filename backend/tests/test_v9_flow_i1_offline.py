"""V9 I-1 离线合成闭环与故障注入测试（默认 OFF、跨日版本、证据裁剪/改版、并发与非法参数）。

预期独立于被测实现，直接从任务书契约推导：
- OFF 时全部 /api/v9-flow/* 返回 enabled=false/status=disabled 且 0 建库；
- 同一合成名单 000001.SZ / 600519.SH 跨 D0=2026-09-10 → D1=2026-09-11 → D2=2026-09-14；
- 告警裁剪/改版绝不冒用新证据，回读冻结摘要仍可读。
"""
from __future__ import annotations

import json
import math
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import v9_flow
from app.config import settings
from app.services import alert_store
from app.services.v9_watch_plan_store import (
    ConflictError,
    WatchPlanStore,
    db_path,
)
from app.strategy.evidence_snapshot import EVIDENCE_SCHEMA_VERSION

D0 = "2026-09-10"
D1 = "2026-09-11"
D2 = "2026-09-14"
SYMBOLS = [
    {"symbol": "000001.SZ", "read_only_note": "只读观察", "frozen_context": {"as_of": "2026-09-10T09:30:00+08:00"}},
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


def _client(tmp_path: Path) -> TestClient:
    v9_flow.close_runtime()
    app = FastAPI()
    app.include_router(v9_flow.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    return TestClient(app)


def _enabled(monkeypatch, value: bool = True) -> None:
    monkeypatch.setattr(settings, "v9_watch_plan_enabled", value)
    v9_flow.close_runtime()


def _plan_body(date_str: str, plan_id: str = "plan_A", **kwargs) -> dict:
    return {
        "plan_id": plan_id,
        "effective_trade_date": date_str,
        "source_as_of": "2026-09-10T09:30:00+08:00",
        "source_page": "stock_picker",
        "source_strategy": "synthetic_strategy",
        "source_snapshot_hash": "sha256:synthetic",
        "share_asof_mode": "as_of",
        "symbols": SYMBOLS,
        "frozen_context": {"as_of": "2026-09-10T09:30:00+08:00", "signature": "sig_1"},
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


def _ref(alert: dict, frozen_summary: dict | None = None) -> dict:
    return {
        "uid": alert["uid"],
        "event_time": alert["ts"],
        "rule_version": alert["rule_version"],
        "rule_id": alert["rule_id"],
        "symbol": alert["symbol"],
        "frozen_summary": frozen_summary or {
            "symbol": alert["symbol"],
            "event_time": alert["ts"],
            "rule_version": alert["rule_version"],
            "message": alert["message"],
            "validation_status": alert["validation_status"],
        },
    }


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


def test_off_default_zero_side_effect(tmp_path: Path, monkeypatch):
    _enabled(monkeypatch, False)
    client = _client(tmp_path)
    calls = [
        ("GET", "/api/v9-flow/health", None),
        ("POST", "/api/v9-flow/plans", _plan_body(D1)),
        ("GET", "/api/v9-flow/plans", None),
        ("GET", "/api/v9-flow/plans/plan_A", None),
        ("POST", "/api/v9-flow/plans/plan_A/versions/1/confirm", None),
        ("GET", "/api/v9-flow/active", None),
        ("POST", "/api/v9-flow/carry-over", {"source_plan_id": "plan_A", "source_plan_version": 1, "next_trade_date": D2}),
        ("POST", "/api/v9-flow/evidence/resolve", _ref(_alert("u1", 1000, "rv1:abc"))),
        ("POST", "/api/v9-flow/reviews", {"review_date": D1, "plan_id": "plan_A", "plan_version": 1, "evidence_refs": []}),
        ("GET", f"/api/v9-flow/reviews/{D1}", None),
    ]
    for method, path, body in calls:
        resp = client.request(method, path, json=body)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["enabled"] is False and data["status"] == "disabled", data
        assert data["no_push"] is True and data["readonly"] is True
        _assert_json_finite(data)
    assert not db_path(tmp_path).exists(), "OFF 时不得创建 v9_watch_plan.sqlite"


def test_full_cross_day_happy_path(tmp_path: Path, monkeypatch):
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv1 = rule_version(RULE_V1)
    ts = int(time.time() * 1000) - 60_000
    alert = _alert("uid_D1_1", ts, rv1)

    # D0 冻结名单创建 draft v1 → 确认生成 confirmed v1（effective_trade_date=D1）
    r = client.post("/api/v9-flow/plans", json=_plan_body(D1))
    assert r.status_code == 200, r.text
    p1 = r.json()["plan"]
    assert p1["plan_version"] == 1 and p1["status"] == "draft"
    c1 = client.post("/api/v9-flow/plans/plan_A/versions/1/confirm")
    assert c1.status_code == 200 and c1.json()["plan"]["status"] == "confirmed", c1.text
    assert c1.json()["plan"]["confirmed_at_cst"]

    # 同计划再建 draft v2 未确认；D1 active 仅返回 confirmed v1
    r = client.post("/api/v9-flow/plans", json=_plan_body(D1, source_snapshot_hash="sha256:v2"))
    assert r.status_code == 200 and r.json()["plan"]["plan_version"] == 2
    active = client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]
    assert [p["plan_version"] for p in active] == [1]
    assert all(p["status"] == "confirmed" for p in active)

    # 确认 v2 → v1 自动 superseded → active 仅返回 v2
    assert client.post("/api/v9-flow/plans/plan_A/versions/2/confirm").status_code == 200
    versions = client.get("/api/v9-flow/plans/plan_A").json()["versions"]
    assert {v["plan_version"]: v["status"] for v in versions} == {1: "superseded", 2: "confirmed"}
    active = client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]
    assert [p["plan_version"] for p in active] == [2]

    # D1 告警产生后按复合键解析 RESOLVED
    _write_alerts(tmp_path, [alert])
    res = client.post("/api/v9-flow/evidence/resolve", json=_ref(alert)).json()["resolution"]
    assert res["resolution_status"] == "RESOLVED", res
    assert res["evidence_card"]["schema_version"] == "evidence_card_v1"

    # 复盘 D1 保存引用并回读全部 RESOLVED
    review_body = {
        "review_date": D1,
        "plan_id": "plan_A",
        "plan_version": 2,
        "evidence_refs": [_ref(alert)],
    }
    saved = client.post("/api/v9-flow/reviews", json=review_body)
    assert saved.status_code == 200 and saved.json()["review"]["resolution_counts"]["RESOLVED"] == 1
    reread = client.get(f"/api/v9-flow/reviews/{D1}").json()["review"]
    assert reread["resolution_counts"]["RESOLVED"] == 1
    assert reread["evidence_refs"][0]["frozen_summary"]["message"] == "合成告警"

    # 幂等重复保存同一清单
    assert client.post("/api/v9-flow/reviews", json=review_body).status_code == 200

    # 显式沿用生成 D2 draft 草稿；active?trade_date=D2 为空
    co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 2, "next_trade_date": D2},
    )
    assert co.status_code == 200, co.text
    draft = co.json()["plan"]
    assert draft["status"] == "draft" and draft["effective_trade_date"] == D2
    assert draft["carried_from_plan_id"] == "plan_A" and draft["carried_from_version"] == 2
    assert client.get("/api/v9-flow/active", params={"trade_date": D2}).json()["active_plans"] == []
    # 同一 D2 重复沿用幂等，不重复建草稿
    co2 = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 2, "next_trade_date": D2},
    ).json()
    assert co2["idempotent"] is True and co2["plan"]["plan_version"] == draft["plan_version"]
    assert len(client.get("/api/v9-flow/plans/plan_A").json()["versions"]) == 3
    _assert_json_finite(draft)


def test_pruned_and_rule_version_mismatch_no_substitution(tmp_path: Path, monkeypatch):
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv1, rv2 = rule_version(RULE_V1), rule_version(RULE_V2)
    old_alert = _alert("uid_old", int(time.time() * 1000) - 10_000, rv1)
    new_alert = _alert("uid_new_later", int(time.time() * 1000), rv1)
    ref = _ref(old_alert, frozen_summary={"symbol": "000001.SZ", "message": "原告警冻结摘要", "rule_version": rv1})

    # 原告警存在 → RESOLVED
    _write_alerts(tmp_path, [old_alert])
    review_body = {"review_date": D1, "plan_id": "plan_A", "plan_version": 1, "evidence_refs": [ref]}
    assert client.post("/api/v9-flow/reviews", json=review_body).json()["review"]["resolution_counts"]["RESOLVED"] == 1

    # 模拟 7 天/5000 条裁剪：原告警消失，同标的/同规则更晚新告警出现
    _write_alerts(tmp_path, [new_alert])
    res = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert res["resolution_status"] == "EXPIRED_PRUNED", res
    assert res["frozen_summary"]["message"] == "原告警冻结摘要"
    assert res["evidence_card"] is None
    reread = client.get(f"/api/v9-flow/reviews/{D1}").json()["review"]
    assert reread["resolution_counts"]["EXPIRED_PRUNED"] == 1
    assert reread["resolved_refs"][0]["frozen_summary"]["message"] == "原告警冻结摘要"
    assert reread["resolved_refs"][0]["ref"]["uid"] == "uid_old"

    # 规则修改版本号 → RULE_VERSION_MISMATCH，绝不继承新规则证据
    _write_alerts(tmp_path, [old_alert])
    app_state = SimpleNamespace(monitor_engine=SimpleNamespace(_rules={"rule_v9_i1": RULE_V2}))
    client.app.state.monitor_engine = app_state.monitor_engine
    mismatch = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert mismatch["resolution_status"] == "RULE_VERSION_MISMATCH", mismatch
    assert mismatch["current_rule_version"] == rv2
    assert mismatch["evidence_card"] is None
    assert mismatch["frozen_summary"]["message"] == "原告警冻结摘要"
    _assert_json_finite(mismatch)


def test_5000_record_cap_pruning_and_unknown_legacy(tmp_path: Path, monkeypatch):
    """告警上限裁剪与历史老数据 unknown 显式降级。"""
    _enabled(monkeypatch, True)
    from app.services.v9_flow_evidence import resolve_evidence_ref
    from app.strategy.evidence_snapshot import rule_version

    rv = rule_version(RULE_V1)
    old = _alert("uid_pruned_cap", int(time.time() * 1000) - 5_000, rv)
    ref = _ref(old)
    # 5000 条更晚告警把老记录挤出窗口
    filler = [_alert(f"uid_f{i}", int(time.time() * 1000) - 4_000 + i, rv) for i in range(alert_store.MAX_RECORDS)]
    _write_alerts(tmp_path, [old, *filler])
    res = resolve_evidence_ref(tmp_path, ref)
    assert res["resolution_status"] == "EXPIRED_PRUNED"
    assert res["frozen_summary"]["message"] == old["message"]

    # 历史老数据无 rule_version / evidence_schema_version → UNAVAILABLE
    legacy = {"uid": "uid_legacy", "ts": int(time.time() * 1000) - 1000, "rule_id": "rule_v9_i1"}
    _write_alerts(tmp_path, [legacy])
    legacy_ref = {"uid": "uid_legacy", "event_time": legacy["ts"], "rule_version": "unknown", "rule_id": "rule_v9_i1", "frozen_summary": {"note": "历史只读"}}
    res2 = resolve_evidence_ref(tmp_path, legacy_ref)
    assert res2["resolution_status"] == "UNAVAILABLE", res2
    assert res2["frozen_summary"]["note"] == "历史只读"


def test_duplicate_confirm_concurrency_and_invalid_params(tmp_path: Path, monkeypatch):
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    st = WatchPlanStore(tmp_path)

    st.create_draft(_plan_body(D1))
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 409

    # 并发确认同一 draft v2：仅一个成功，另一个 409
    st.create_draft(_plan_body(D1, source_snapshot_hash="v2"))
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: client.post("/api/v9-flow/plans/plan_A/versions/2/confirm").status_code, range(4)))
    assert results.count(200) == 1 and results.count(409) == 3, results

    # 并发创建同 plan_id 版本：版本号唯一且连续
    with ThreadPoolExecutor(max_workers=4) as pool:
        codes = list(pool.map(lambda _: client.post("/api/v9-flow/plans", json=_plan_body(D1)).status_code, range(4)))
    assert codes == [200] * 4
    versions = sorted(p["plan_version"] for p in st.get_plan("plan_A"))
    assert versions == [1, 2, 3, 4, 5, 6]

    # 非法日期 / 空标的 / NaN 载荷 / 禁止交易字段
    assert client.post("/api/v9-flow/plans", json=_plan_body("2026-02-30")).status_code == 422
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, symbols=[])).status_code == 422
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, symbols=[{"symbol": "000001.SZ", "frozen_context": {"qty": 100}}])).status_code == 422
    assert client.post("/api/v9-flow/plans", content='{"plan_id":"x","effective_trade_date":"2026-09-11","symbols":[],"frozen_context":{"p":NaN}}', headers={"content-type": "application/json"}).status_code == 422
    assert client.get("/api/v9-flow/active", params={"trade_date": "bad-date"}).status_code == 422

    # next_trade_date <= effective_trade_date 拒绝
    bad_co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 2, "next_trade_date": D1},
    )
    assert bad_co.status_code == 422, bad_co.text

    # 复盘不可变冲突 409
    review = {"review_date": D1, "plan_id": "plan_A", "plan_version": 2, "evidence_refs": []}
    assert client.post("/api/v9-flow/reviews", json=review).status_code == 200
    assert client.post("/api/v9-flow/reviews", json={**review, "plan_version": 1}).status_code == 409

    # 直接单元测试：乱序版本确认与同股多计划
    st.create_draft(_plan_body(D1, plan_id="plan_B"))
    with pytest.raises(KeyError):
        st.confirm("plan_B", 2)
    # 先确认 v1，再建 draft v2 并确认 v2 成功；随后乱序确认 v1 应冲突
    assert client.post("/api/v9-flow/plans/plan_B/versions/1/confirm").status_code == 200
    st.create_draft(_plan_body(D1, plan_id="plan_B"))
    assert client.post("/api/v9-flow/plans/plan_B/versions/2/confirm").status_code == 200
    with pytest.raises(ConflictError):
        st.confirm("plan_B", 1)


def test_same_symbol_multiple_plans_and_late_old_version_alert(tmp_path: Path, monkeypatch):
    """同股多计划互不覆盖；改版后旧告警晚到按 rule_version 归属，不挂新规则。"""
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv1, rv2 = rule_version(RULE_V1), rule_version(RULE_V2)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_B")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    assert client.post("/api/v9-flow/plans/plan_B/versions/1/confirm").status_code == 200
    active = client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]
    assert {p["plan_id"] for p in active} == {"plan_A", "plan_B"}

    late_old = _alert("uid_late_old_rule", int(time.time() * 1000) - 1000, rv1)
    _write_alerts(tmp_path, [late_old])
    client.app.state.monitor_engine = SimpleNamespace(_rules={"rule_v9_i1": RULE_V2})
    res = client.post("/api/v9-flow/evidence/resolve", json=_ref(late_old)).json()["resolution"]
    assert res["resolution_status"] == "RULE_VERSION_MISMATCH"
    assert res["current_rule_version"] == rv2
    assert res["ref"]["rule_version"] == rv1
