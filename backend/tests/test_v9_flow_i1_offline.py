"""V9 I-1 离线合成闭环与故障注入测试（默认 OFF、跨日版本、五元关联链、四分失效态、日历幂等）。

预期独立于被测实现，直接从任务书契约推导：
- OFF 时全部 /api/v9-flow/* 返回 enabled=false/status=disabled 且 0 建库；
- 同一合成名单 000001.SZ / 600519.SH 跨 D0=2026-09-10 → D1=2026-09-11 → D2=2026-09-14；
- 同股多计划冲突、改版后旧事件迟到、7天/5000条裁剪四分态、交易日历幂等沿用；
- 告警裁剪/改版绝不冒用新证据，回读冻结摘要仍可读。
"""
from __future__ import annotations

import json
import math
import time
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
from app.services import alert_store
from app.services.v9_flow_evidence import resolve_evidence_ref
from app.services.v9_watch_plan_store import ConflictError, WatchPlanStore, db_path
from app.strategy.evidence_snapshot import EVIDENCE_SCHEMA_VERSION


def _previous_weekdays(base: date, count: int) -> list[date]:
    days: list[date] = []
    cur = base
    while len(days) < count:
        cur -= timedelta(days=1)
        if cur.weekday() < 5:
            days.append(cur)
    return sorted(days)


# 合成交易日按“当前日期前 3/2/1 个工作日”动态锚定，保证落在 7 天告警保留窗口内
_BASE_DATES = _previous_weekdays(datetime.now(CN_TZ).date(), 3)
D0, D1, D2 = _BASE_DATES[0].isoformat(), _BASE_DATES[1].isoformat(), _BASE_DATES[2].isoformat()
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
    v9_flow.set_trading_calendar()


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


def _ref(alert: dict, frozen_summary: dict | None = None, **kwargs) -> dict:
    return {
        "uid": alert["uid"],
        "event_time": alert["ts"],
        "rule_version": alert["rule_version"],
        "rule_id": alert["rule_id"],
        "symbol": alert["symbol"],
        "link_origin": "manual_reference",
        "frozen_summary": frozen_summary or {
            "symbol": alert["symbol"],
            "event_time": alert["ts"],
            "rule_version": alert["rule_version"],
            "message": alert["message"],
            "validation_status": alert["validation_status"],
        },
        **kwargs,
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


def _ts_for(date_str: str, hour: int = 10) -> int:
    return int(datetime.fromisoformat(f"{date_str}T{hour:02d}:30:00+08:00").timestamp() * 1000)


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
    ts = _ts_for(D1, 10)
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

    # D1 告警产生后按复合键 + 五元绑定解析 RESOLVED（显式绑定 v1，历史版仍可核验）
    _write_alerts(tmp_path, [alert])
    ref = _ref(alert, plan_id="plan_A", plan_version=1, review_date=D1, link_origin="auto_triggered_verified")
    res = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert res["resolution_status"] == "RESOLVED", res
    assert res["link_status"] == "VERIFIED_LINK"
    assert res["link_origin"] == "auto_triggered_verified"
    assert res["evidence_card"]["schema_version"] == "evidence_card_v1"

    # 复盘 D1 保存引用并回读全部 RESOLVED；人工/自动分栏
    review_body = {"review_date": D1, "plan_id": "plan_A", "plan_version": 2, "evidence_refs": [ref]}
    saved = client.post("/api/v9-flow/reviews", json=review_body)
    assert saved.status_code == 200 and saved.json()["review"]["resolution_counts"]["RESOLVED"] == 1, saved.text
    assert len(saved.json()["review"]["auto_triggered_verified"]) == 1
    assert saved.json()["review"]["manual_references"] == []
    reread = client.get(f"/api/v9-flow/reviews/{D1}").json()["review"]
    assert reread["resolution_counts"]["RESOLVED"] == 1
    assert reread["evidence_refs"][0]["frozen_summary"]["message"] == "合成告警"

    # 幂等重复保存同一清单
    assert client.post("/api/v9-flow/reviews", json=review_body).status_code == 200

    # 显式沿用生成 D2 draft 草稿；active?trade_date=D2 为空
    co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 2, "target_trade_date": D2},
    )
    assert co.status_code == 200, co.text
    draft = co.json()["plan"]
    assert draft["status"] == "draft" and draft["effective_trade_date"] == D2
    assert draft["carried_from_plan_id"] == "plan_A" and draft["carried_from_version"] == 2
    assert client.get("/api/v9-flow/active", params={"trade_date": D2}).json()["active_plans"] == []
    # 同一 D2 重复沿用幂等，不重复建草稿
    co2 = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 2, "target_trade_date": D2},
    ).json()
    assert co2["idempotent"] is True and co2["plan"]["plan_version"] == draft["plan_version"]
    assert len(client.get("/api/v9-flow/plans/plan_A").json()["versions"]) == 3
    _assert_json_finite(draft)


def test_counterexample_same_symbol_multiple_plans_no_silent_attribution(tmp_path: Path, monkeypatch):
    """反例 ①：同股双计划同日生效，无唯一绑定凭证必须 UNVERIFIED_LINK 并列候选。"""
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv = rule_version(RULE_V1)
    for plan_id in ("plan_A", "plan_B"):
        assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id=plan_id)).status_code == 200
        assert client.post(f"/api/v9-flow/plans/{plan_id}/versions/1/confirm").status_code == 200

    alert = _alert("uid_ambiguous", _ts_for(D1, 11), rv)
    _write_alerts(tmp_path, [alert])
    # 仅按 symbol + trade_date，无 plan_id/plan_version 绑定
    ref = _ref(alert, link_origin="manual_reference")
    res = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert res["resolution_status"] == "UNVERIFIED_LINK", res
    assert res["link_status"] == "UNVERIFIED_LINK"
    assert res["reason"] == "ambiguous_plan_candidates"
    assert {c["plan_id"] for c in res["candidate_plans"]} == {"plan_A", "plan_B"}
    assert res["evidence_card"] is None
    _assert_json_finite(res)

    # 显式唯一绑定 plan_A v1 才 VERIFIED_LINK / RESOLVED
    bound = _ref(alert, plan_id="plan_A", plan_version=1, review_date=D1, link_origin="auto_triggered_verified")
    ok = client.post("/api/v9-flow/evidence/resolve", json=bound).json()["resolution"]
    assert ok["resolution_status"] == "RESOLVED" and ok["link_status"] == "VERIFIED_LINK"
    assert ok["ref"]["plan_id"] == "plan_A" and ok["ref"]["plan_version"] == 1

    # 人工引用与自动触发分栏，绝不冒充
    review = {"review_date": D1, "plan_id": "plan_A", "plan_version": 1, "evidence_refs": [ref, bound]}
    saved = client.post("/api/v9-flow/reviews", json=review).json()["review"]
    assert len(saved["manual_references"]) == 1
    assert len(saved["auto_triggered_verified"]) == 1
    assert saved["manual_references"][0]["link_origin"] == "manual_reference"
    assert saved["auto_triggered_verified"][0]["link_origin"] == "auto_triggered_verified"


def test_counterexample_late_old_event_after_plan_upgrade(tmp_path: Path, monkeypatch):
    """反例 ②：D1 v1 生效期事件在 v2 确认后迟到，必须归属 v1，禁止归因 v2。"""
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv = rule_version(RULE_V1)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1)).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    old_alert = _alert("uid_v1_event", _ts_for(D1, 9), rv)

    # 升版 v2 并确认（v1 superseded）
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, source_snapshot_hash="sha256:v2")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/2/confirm").status_code == 200
    _write_alerts(tmp_path, [old_alert])

    # 迟到事件按 event_time 历史生效版 v1 精确核验；显式绑定 v1
    bound_v1 = _ref(old_alert, plan_id="plan_A", plan_version=1, review_date=D1, link_origin="manual_reference")
    ok = client.post("/api/v9-flow/evidence/resolve", json=bound_v1).json()["resolution"]
    assert ok["resolution_status"] == "RESOLVED", ok
    assert ok["link_status"] == "VERIFIED_LINK"
    assert ok["ref"]["plan_version"] == 1

    # 若试图归因当前最新版 v2 → 必须拒绝（UNVERIFIED_LINK），禁止静默归因到 v2
    wrong_v2 = _ref(old_alert, plan_id="plan_A", plan_version=2, review_date=D1)
    bad = client.post("/api/v9-flow/evidence/resolve", json=wrong_v2).json()["resolution"]
    assert bad["resolution_status"] == "UNVERIFIED_LINK", bad
    assert bad["link_status"] == "UNVERIFIED_LINK"
    assert bad["link_reason"] == "bound_plan_version_not_effective_for_event"

    # 时间落在无生效计划版本的时刻（7 天保留窗口内）→ UNVERIFIED_LINK
    orphan = _alert("uid_orphan", _ts_for(D0, 9), rv)
    _write_alerts(tmp_path, [orphan])
    orphan_res = resolve_evidence_ref(tmp_path, _ref(orphan, review_date=D0), store=WatchPlanStore(tmp_path))
    assert orphan_res["resolution_status"] == "UNVERIFIED_LINK"
    assert orphan_res["link_reason"] == "no_effective_plan_version_for_event"


def test_pruned_and_rule_version_mismatch_no_substitution(tmp_path: Path, monkeypatch):
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.strategy.evidence_snapshot import rule_version

    rv1, rv2 = rule_version(RULE_V1), rule_version(RULE_V2)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1)).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    old_alert = _alert("uid_old", _ts_for(D1, 10), rv1)
    new_alert = _alert("uid_new_later", int(time.time() * 1000), rv1)
    ref = _ref(
        old_alert,
        frozen_summary={"symbol": "000001.SZ", "message": "原告警冻结摘要", "rule_version": rv1},
        plan_id="plan_A",
        plan_version=1,
        review_date=D1,
    )

    _write_alerts(tmp_path, [old_alert])
    review_body = {"review_date": D1, "plan_id": "plan_A", "plan_version": 1, "evidence_refs": [ref]}
    assert client.post("/api/v9-flow/reviews", json=review_body).json()["review"]["resolution_counts"]["RESOLVED"] == 1

    # 原告警消失，同标的/同规则更晚新告警出现
    _write_alerts(tmp_path, [new_alert])
    res = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert res["resolution_status"] == "NOT_FOUND_UNKNOWN", res
    assert res["frozen_summary"]["message"] == "原告警冻结摘要"
    assert res["evidence_card"] is None
    reread = client.get(f"/api/v9-flow/reviews/{D1}").json()["review"]
    assert reread["resolution_counts"]["NOT_FOUND_UNKNOWN"] == 1
    assert reread["resolved_refs"][0]["frozen_summary"]["message"] == "原告警冻结摘要"

    # 规则修改版本号 → RULE_VERSION_MISMATCH，绝不继承新规则证据
    _write_alerts(tmp_path, [old_alert])
    client.app.state.monitor_engine = SimpleNamespace(_rules={"rule_v9_i1": RULE_V2})
    mismatch = client.post("/api/v9-flow/evidence/resolve", json=ref).json()["resolution"]
    assert mismatch["resolution_status"] == "RULE_VERSION_MISMATCH", mismatch
    assert mismatch["current_rule_version"] == rv2
    assert mismatch["evidence_card"] is None
    assert mismatch["frozen_summary"]["message"] == "原告警冻结摘要"
    _assert_json_finite(mismatch)


def test_strict_four_state_failure_matrix(tmp_path: Path, monkeypatch):
    """7 天/5000 条可证明裁剪、未知缺失、读失败、规则不符严格四分。"""
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    from app.services.v9_watch_plan_store import RESOLUTION_STATUSES
    from app.strategy.evidence_snapshot import rule_version

    assert {
        "RESOLVED", "EXPIRED_PRUNED", "RULE_VERSION_MISMATCH",
        "NOT_FOUND_UNKNOWN", "STORAGE_READ_ERROR", "UNVERIFIED_LINK",
    } == RESOLUTION_STATUSES
    rv = rule_version(RULE_V1)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1)).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200

    # ① 可证明 7 天裁剪：event_time 早于 7 天窗口下界
    old_ts = int((time.time() - 8 * 86400) * 1000)
    old_alert = _alert("uid_7d", old_ts, rv)
    ref_7d = _ref(old_alert)
    res_7d = client.post("/api/v9-flow/evidence/resolve", json=ref_7d).json()["resolution"]
    assert res_7d["resolution_status"] == "EXPIRED_PRUNED"
    assert res_7d["reason"] == "older_than_7_day_retention_window"

    # ② 可证明 5000 条上限裁剪：告警数达 5000 且 event_time 早于留存最早一条
    now = int(time.time() * 1000)
    old_cap = _alert("uid_cap_old", now - 120_000, rv)
    ref_cap = _ref(old_cap)
    filler = [_alert(f"uid_f{i}", now - 100_000 + i, rv) for i in range(alert_store.MAX_RECORDS)]
    _write_alerts(tmp_path, [old_cap, *filler])
    res_cap = resolve_evidence_ref(tmp_path, ref_cap)
    assert res_cap["resolution_status"] == "EXPIRED_PRUNED", res_cap
    assert res_cap["reason"] == "older_than_5000_record_retention_floor"

    # ③ 未知缺失（不达裁剪条件且无存储错误）
    absent = _alert("uid_absent", now - 10_000, rv)
    res_absent = client.post("/api/v9-flow/evidence/resolve", json=_ref(absent)).json()["resolution"]
    assert res_absent["resolution_status"] == "NOT_FOUND_UNKNOWN"
    assert res_absent["reason"] == "alert_absent_without_proven_pruning"

    # ④ 底层告警存储读取失败（坏行/IO）
    p = alert_store._path(tmp_path)
    with p.open("a", encoding="utf-8") as fh:
        fh.write("{broken-json-line\n")
    res_err = client.post("/api/v9-flow/evidence/resolve", json=_ref(absent)).json()["resolution"]
    assert res_err["resolution_status"] == "STORAGE_READ_ERROR", res_err
    assert "alert_storage_read_failed" in res_err["reason"]


def test_trading_calendar_and_idempotent_carry_over(tmp_path: Path, monkeypatch):
    """交易日历拒绝非交易日 + 注入日历解析下一交易日 + 并发重复沿用幂等防重。"""
    _enabled(monkeypatch, True)
    client = _client(tmp_path)
    weekend_candidate = (date.fromisoformat(D1) + timedelta(days=1))
    while weekend_candidate.weekday() < 5:
        weekend_candidate += timedelta(days=1)
    weekend = weekend_candidate.isoformat()
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1)).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200

    # 周末拒绝
    assert client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 1, "target_trade_date": weekend},
    ).status_code == 422
    # <= effective_trade_date 拒绝
    assert client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_A", "source_plan_version": 1, "target_trade_date": D1},
    ).status_code == 422

    # 注入确定性交易日历（D1 后下一交易日为 D2，跳过周末）
    v9_flow.set_trading_calendar(trading_days={D1, D2})
    co = client.post("/api/v9-flow/carry-over", json={"source_plan_id": "plan_A", "source_plan_version": 1})
    assert co.status_code == 200, co.text
    assert co.json()["plan"]["effective_trade_date"] == D2
    assert co.json()["idempotent"] is False

    # 显式 idempotency_key + 并发重放 6 次：仅 1 份草稿，全部幂等命中
    with ThreadPoolExecutor(max_workers=6) as pool:
        replies = list(pool.map(
            lambda _: client.post(
                "/api/v9-flow/carry-over",
                json={
                    "source_plan_id": "plan_A",
                    "source_plan_version": 1,
                    "target_trade_date": D2,
                    "idempotency_key": "carry-D1-D2-once",
                },
            ).json(),
            range(6),
        ))
    assert all(r["plan"]["plan_version"] == co.json()["plan"]["plan_version"] for r in replies)
    assert all(r["idempotent"] is True for r in replies)
    assert len(client.get("/api/v9-flow/plans/plan_A").json()["versions"]) == 2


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
    assert client.post("/api/v9-flow/plans/plan_B/versions/1/confirm").status_code == 200
    st.create_draft(_plan_body(D1, plan_id="plan_B"))
    assert client.post("/api/v9-flow/plans/plan_B/versions/2/confirm").status_code == 200
    with pytest.raises(ConflictError):
        st.confirm("plan_B", 1)
