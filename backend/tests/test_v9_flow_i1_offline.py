"""V9 I-1 R2 离线合成闭环：六组最小对照 + 反例 + 并发探针（零外网依赖）。

预期独立于被测实现，直接从 33 契约核定意见与 Grok R1 清单推导。
"""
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

    # 同一 source_snapshot_hash（签名），不同标的集合 → 各自独立保存、互不覆盖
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
    # 旧别名 stock_picker -> stock-picker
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

    # plan_A D1 v1 在 10:00 确认
    _clock(t10)
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/1/confirm").status_code == 200
    # plan_A D1 v2 在 11:00 确认（同日改版 → v1 superseded 且持久化 superseded_at_cst）
    _clock(t11)
    assert client.post(
        "/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_A", source_snapshot_hash="sig_v2")
    ).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_A/versions/2/confirm").status_code == 200
    # 提前确认 D2 v3：绝不得失效 D1 的 v2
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

    # 四种事件时刻：切换前 09:30 / 边界精确 10:00 / 切换时刻 11:00 / 切换后 13:00
    e_before = _alert("uid_before", _at(D1, 9, 30), rv1)
    e_boundary = _alert("uid_boundary", t10, rv1)
    e_switch = _alert("uid_switch", t11, rv1)
    e_after = _alert("uid_after", _at(D1, 13), rv1)
    _write_alerts(tmp_path, [e_before, e_boundary, e_switch, e_after])

    def resolve(alert, **kw):
        return client.post("/api/v9-flow/evidence/resolve", json=_ref(alert, **kw)).json()["resolution"]

    # 切换前：两版都未生效 → UNVERIFIED（不是静默归因，也不冒充生效）
    before = resolve(e_before, plan_id="plan_A", plan_version=1)
    assert before["link_status"] == "UNVERIFIED_LINK" and before["resolution_status"] == "RESOLVED"

    # 边界精确时刻 10:00：v1 生效（confirmed_at <= t）
    b1 = resolve(e_boundary, plan_id="plan_A", plan_version=1)
    assert b1["link_status"] == "VERIFIED_LINK" and b1["resolution_status"] == "RESOLVED"
    assert b1["candidate_plans"][0]["plan_version"] == 1
    b2 = resolve(e_boundary, plan_id="plan_A", plan_version=2)
    assert b2["link_status"] == "UNVERIFIED_LINK"

    # 切换时刻 11:00：v2 生效、v1 已过 superseded_at → v1 不再有效
    s1 = resolve(e_switch, plan_id="plan_A", plan_version=1)
    assert s1["link_status"] == "UNVERIFIED_LINK"
    s2 = resolve(e_switch, plan_id="plan_A", plan_version=2)
    assert s2["link_status"] == "VERIFIED_LINK"
    assert [c["plan_version"] for c in s2["candidate_plans"]] == [2]

    # 切换后 13:00：仍归属 v2；迟到事件 09:30 不归因当前最新 v2/v3
    after = resolve(e_after, plan_id="plan_A", plan_version=2)
    assert after["link_status"] == "VERIFIED_LINK"
    late_bad = resolve(e_before, plan_id="plan_A", plan_version=2)
    assert late_bad["link_status"] == "UNVERIFIED_LINK"
    # 事后确认禁止作为先前事件触发源：v1 确认于 10:00，09:30 事件绑定 v1 不 VERIFIED（见 before）
    assert before["link_status"] == "UNVERIFIED_LINK"

    # 同股双计划：plan_B D1 13:30 确认；14:00 事件无绑定 → UNVERIFIED 且列候选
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

    # 拒绝前端伪造 auto_triggered_verified 422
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
    # 先确认 v2，再试图确认 v1 → 409（拒绝旧版本反向覆盖同日更高已确认版）
    assert client.post("/api/v9-flow/plans/plan_R/versions/2/confirm").status_code == 200
    assert client.post("/api/v9-flow/plans/plan_R/versions/1/confirm").status_code == 409
    # 重复确认 → 409
    assert client.post("/api/v9-flow/plans/plan_R/versions/2/confirm").status_code == 409
    # 草稿不影响已确认版本
    assert {p["plan_version"] for p in client.get("/api/v9-flow/active", params={"trade_date": D1}).json()["active_plans"]} == {2}


# ── 组 3：同日两报告 × 多计划引用 × 跨日补录 × 伪造拒绝 × 幂等/冲突 ─────────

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
    for item in rev1["evidence_refs"]:
        assert item["link_status"] == "VERIFIED_LINK"
        assert item["was_ever_verified"] is True
        assert item["frozen_summary"]["message"] == "server_verified_summary"
        assert item["frozen_summary"]["frozen_resolution_status"] == "RESOLVED"
        assert item["frozen_summary"]["plan_effective_trade_date"] == D1
        assert item["frozen_summary"]["review_report_date"] == D1

    # 报 2 只引用 B
    rev2 = s2.json()["review"]
    assert len(rev2["evidence_refs"]) == 1 and rev2["evidence_refs"][0]["uid"] == "uid_B1"

    # 相同请求重试幂等，不重算冻结摘要
    retry = client.post("/api/v9-flow/reviews", json=r1)
    assert retry.status_code == 200 and retry.json()["idempotent"] is True
    assert retry.json()["review"]["evidence_refs"] == rev1["evidence_refs"]
    # 内容变更冲突 409
    assert client.post("/api/v9-flow/reviews", json={**r1, "evidence_refs": [ref_a]}).status_code == 409
    # 伪造报告 404（未保存/找不到）
    assert client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_ghost", "review_report_date": D1, "evidence_refs": []},
    ).status_code == 404
    # 失败后重试：先 422（无效计划版本）不落库，再正确提交成功
    bad = {"review_report_id": "mkr_2", "review_report_date": D1, "evidence_refs": [
        _ref(a1, plan_id="plan_A", plan_version=99)
    ]}
    assert client.post("/api/v9-flow/reviews", json=bad).status_code == 409  # 已存在不可变 → 409
    bad_new = {"review_report_id": "mkr_2b", "review_report_date": D1, "evidence_refs": [
        _ref(a1, plan_id="plan_A", plan_version=99)
    ]}
    assert client.post("/api/v9-flow/reviews", json=bad_new).status_code == 404  # 报告不存在优先拒绝

    # 按日列表返回两份报告（绝不静默选最新）
    day_list = client.get("/api/v9-flow/reviews", params={"review_date": D1}).json()["reviews"]
    assert {r["review_report_id"] for r in day_list} == {"mkr_1", "mkr_2"}
    # 精确回读
    assert client.get("/api/v9-flow/reviews/mkr_1").json()["review"]["review_report_id"] == "mkr_1"
    assert client.get("/api/v9-flow/reviews/mkr_2").json()["review"]["review_report_id"] == "mkr_2"
    assert client.get("/api/v9-flow/reviews/mkr_ghost").status_code == 404

    # 跨日补录（报告日期 D2，引用 D1 计划/事件）→ 两个日期均保留并显式可辨
    r3 = {"review_report_id": "mkr_3", "review_report_date": D2, "evidence_refs": [ref_a]}
    s3 = client.post("/api/v9-flow/reviews", json=r3)
    assert s3.status_code == 200, s3.text
    cross = s3.json()["review"]["evidence_refs"][0]
    assert cross["frozen_summary"]["review_report_date"] == D2
    assert cross["frozen_summary"]["plan_effective_trade_date"] == D1
    assert cross["review_report_date"] == D2

    # 回读隔离：裁剪 A 事件后，mkr_1 中 A 变 NOT_FOUND/EXPIRED 而 B 仍 RESOLVED，冻结摘要不变
    _write_alerts(tmp_path, [b1])
    back1 = client.get("/api/v9-flow/reviews/mkr_1").json()["review"]
    by_uid = {item["uid"]: item for item in back1["evidence_refs"]}
    assert by_uid["uid_A1"]["resolution_status"] == "NOT_FOUND_UNKNOWN"
    assert by_uid["uid_B1"]["resolution_status"] == "RESOLVED"
    assert by_uid["uid_A1"]["frozen_summary"]["uid"] == "uid_A1"
    assert by_uid["uid_A1"]["frozen_resolution_status"] == "RESOLVED"
    back2 = client.get("/api/v9-flow/reviews/mkr_2").json()["review"]
    assert back2["resolution_counts"]["RESOLVED"] == 1
    _assert_json_finite(back1)


# ── 组 4：六态反例 + 冻结摘要与实时状态分列 ─────────────────────────────────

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

    # ① 虚构旧 uid（未曾验证）→ NOT_FOUND_UNKNOWN，绝不报 EXPIRED_PRUNED
    fake_old = _alert("uid_fake_old", _at(OLD_DAY, 9), rv)
    fake = client.post("/api/v9-flow/evidence/resolve", json=_ref(fake_old)).json()["resolution"]
    assert fake["resolution_status"] == "NOT_FOUND_UNKNOWN", fake

    # ② 超龄（>7 天）但仍在库可读 → 仍 RESOLVED
    aged = _alert("uid_aged", _at(OLD_DAY, 10), rv)
    _write_alerts(tmp_path, [aged])
    aged_res = client.post("/api/v9-flow/evidence/resolve", json=_ref(aged)).json()["resolution"]
    assert aged_res["resolution_status"] == "RESOLVED", aged_res

    # ③ 手工删除（已冻结 was_ever_verified，但无裁剪边界）→ NOT_FOUND_UNKNOWN
    _write_alerts(tmp_path, [live])
    frozen = client.post(
        "/api/v9-flow/reviews",
        json={"review_report_id": "mkr_state", "review_report_date": D1,
              "evidence_refs": [_ref(live, plan_id="plan_S", plan_version=1)]},
    ).json()["review"]
    assert frozen["resolution_counts"]["RESOLVED"] == 1
    frozen_item = frozen["evidence_refs"][0]
    assert frozen_item["was_ever_verified"] is True
    _write_alerts(tmp_path, [])
    deleted = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert deleted["resolution_status"] == "NOT_FOUND_UNKNOWN", deleted
    assert deleted["resolution_reason"] == "deleted_or_unproven_missing"
    assert deleted["frozen_resolution_status"] == "RESOLVED"

    # ④ 已证实裁剪：同一冻结引用，时钟推到 8 天后（event_time 早于 7 天下界）→ EXPIRED_PRUNED
    _clock(_at(D1, 9) + 8 * 86400 * 1000)
    pruned = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert pruned["resolution_status"] == "EXPIRED_PRUNED", pruned
    assert pruned["resolution_reason"] == "older_than_7_day_retention_window"
    assert pruned["frozen_resolution_status"] == "RESOLVED"
    assert pruned["evidence_card"] is None

    # ④b 5000 条上限裁剪：5000 条更新告警留存，冻结事件早于最早留存 → EXPIRED_PRUNED
    _clock(_at(D1, 10))
    base_ts = _at(D1, 9, 30)
    fillers = [_alert(f"uid_fill_{i}", base_ts + 1000 + i, rv) for i in range(alert_store.MAX_RECORDS)]
    _write_alerts(tmp_path, fillers)
    capped = client.get("/api/v9-flow/reviews/mkr_state").json()["review"]["evidence_refs"][0]
    assert capped["resolution_status"] == "EXPIRED_PRUNED", capped
    assert capped["resolution_reason"] == "older_than_5000_record_retention_floor"

    # ⑤ 损坏读失败 → STORAGE_READ_ERROR（不伪装成裁剪或不存在）
    _write_alerts(tmp_path, [live])
    p = alert_store._path(tmp_path)
    with p.open("a", encoding="utf-8") as fh:
        fh.write("{broken-json\n")
    broken = client.post("/api/v9-flow/evidence/resolve", json=_ref(live)).json()["resolution"]
    assert broken["resolution_status"] == "STORAGE_READ_ERROR"
    assert broken["error_code"] == "ALERT_STORAGE_READ_FAILED"

    # ⑥ 老数据缺 uid / 未知版本 → UNAVAILABLE
    legacy = {"ts": _at(D1, 11), "rule_id": "rule_v9_i1", "source": "monitor", "message": "老数据"}
    _write_alerts(tmp_path, [legacy])
    legacy_ref = {
        "uid": None, "event_time": legacy["ts"], "rule_version": rv,
        "rule_id": "rule_v9_i1", "symbol": "000001.SZ", "link_origin": "manual_reference",
    }
    unavail = client.post("/api/v9-flow/evidence/resolve", json=legacy_ref).json()["resolution"]
    assert unavail["resolution_status"] == "UNAVAILABLE", unavail
    assert "uid" in unavail["missing_fields"]
    unknown_ver = _alert("uid_nover", _at(D1, 12), "unknown")
    unknown_ver.pop("rule_version")
    unknown_ver.pop("evidence_schema_version")
    _write_alerts(tmp_path, [unknown_ver])
    unavail2 = client.post("/api/v9-flow/evidence/resolve", json=_ref(unknown_ver)).json()["resolution"]
    assert unavail2["resolution_status"] == "UNAVAILABLE", unavail2

    # ⑦ 规则改版 / 删除 → RULE_VERSION_MISMATCH（保留原版本，不继承新规则证据）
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


# ── 组 5：交易日历（连休跳日 / 缺日历拒推 / 过期补录）+ 8 线程并发┬幂等 ─────

def test_group5_calendar_and_concurrency(tmp_path: Path, monkeypatch):
    _enable(monkeypatch)
    client = _client(tmp_path)
    _clock(_at(D1, 8))
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_C")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_C/versions/1/confirm").status_code == 200

    # 连休跳日：注入日历中 D1 后连续休市，首个开放日为 D3
    d_next = TODAY + timedelta(days=1)
    d_gap = TODAY + timedelta(days=3)
    cal = {D1, d_gap.isoformat()}
    v9_flow.set_trading_calendar(trading_days=cal)
    # 周末/连休日显式 target → 422
    assert client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1,
              "target_trade_date": d_next.isoformat()},
    ).status_code == 422
    # 目标日解析：跳过 D2/连休，得到首个开放日 d_gap
    co = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1},
    )
    assert co.status_code == 200, co.text
    assert co.json()["plan"]["effective_trade_date"] == d_gap.isoformat()
    assert co.json()["idempotent"] is False
    assert co.json()["plan"]["status"] == "draft"
    assert client.get("/api/v9-flow/active", params={"trade_date": d_gap.isoformat()}).json()["active_plans"] == []

    # 8 线程并发同一来源+目标+幂等键：仅 1 份草稿，7 次幂等命中
    v9_flow.set_trading_calendar(trading_days={D1, d_gap.isoformat(), (d_gap + timedelta(days=1)).isoformat()})
    target2 = (d_gap + timedelta(days=1)).isoformat()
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
    # 同一幂等键换来源 → 409
    assert client.post("/api/v9-flow/plans", json=_plan_body(D1, plan_id="plan_C2")).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_C2/versions/1/confirm").status_code == 200
    swapped = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C2", "source_plan_version": 1,
              "target_trade_date": target2, "idempotency_key": "carry-once"},
    )
    assert swapped.status_code == 409, swapped.text

    # 已确认后重试绝不降回草稿 → 409
    draft_v = bodies[0]["plan"]["plan_version"]
    assert client.post(f"/api/v9-flow/plans/plan_C/versions/{draft_v}/confirm").status_code == 200
    retry = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_C", "source_plan_version": 1, "target_trade_date": target2},
    )
    assert retry.status_code == 409, retry.text

    # 过期补录：早期交易日来源 + base_trade_date 落在过去交易日 → 依日历核定首后续交易日
    v9_flow.set_trading_calendar(trading_days={"2026-01-05", "2026-01-06", "2026-01-07"})
    old_plan = _plan_body("2026-01-05", plan_id="plan_old")
    assert client.post("/api/v9-flow/plans", json=old_plan).status_code == 200
    assert client.post("/api/v9-flow/plans/plan_old/versions/1/confirm").status_code == 200
    backfill = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_old", "source_plan_version": 1, "base_trade_date": "2026-01-06"},
    )
    assert backfill.status_code == 200, backfill.text
    assert backfill.json()["plan"]["effective_trade_date"] == "2026-01-07"

    # 缺日历：无注入且主仓探针未知 → 拒绝推断 422
    v9_flow.set_trading_calendar()
    monkeypatch.setattr("app.services.trading_day.is_trading_day", lambda *a, **k: None)
    no_cal = client.post(
        "/api/v9-flow/carry-over",
        json={"source_plan_id": "plan_old", "source_plan_version": 1, "base_trade_date": "2026-01-06"},
    )
    assert no_cal.status_code == 422, no_cal.text
    assert "交易日历未知" in no_cal.text or "交易日" in no_cal.text
    _assert_json_finite(backfill.json())


# ── 组 6：OFF 零副作用 / 旧报告无引用 / NaN 与敏感字段 / 只读不改盘 ──────────

def test_group6_off_validation_and_readonly(tmp_path: Path, monkeypatch):
    client = _client(tmp_path)
    calls = [
        ("GET", "/api/v9-flow/health", None),
        ("POST", "/api/v9-flow/plans", _plan_body(D1)),
        ("POST", "/api/v9-flow/plans/plan_A/versions/1/confirm", None),
        ("GET", "/api/v9-flow/active", None),
        ("POST", "/api/v9-flow/carry-over", {"source_plan_id": "plan_A", "source_plan_version": 1}),
        ("POST", "/api/v9-flow/evidence/resolve",
         {"uid": "u", "event_time": 1, "rule_version": "rv", "symbol": "000001.SZ"}),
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
    assert not (tmp_path / "user_data").exists() or not list((tmp_path / "user_data").glob("*.sqlite"))

    _enable(monkeypatch)
    alerts_path = alert_store._path(tmp_path)
    alerts_path.parent.mkdir(parents=True, exist_ok=True)
    alerts_path.write_text("", encoding="utf-8")
    before = alerts_path.read_bytes()
    _clock(_at(D1, 8))
    # 旧报告无引用 → 按日列表空、精确回读 404
    assert client.get("/api/v9-flow/reviews", params={"review_date": D1}).json()["reviews"] == []
    assert client.get("/api/v9-flow/reviews/mkr_empty").status_code == 404
    # 嵌套 NaN / Infinity 422
    bad_nan = '{"plan_id":"x","effective_trade_date":"' + D1 + '","symbols":[{"symbol":"000001.SZ","frozen_context":{"deep":{"p":NaN}}}]}'
    bad_inf = '{"plan_id":"x","effective_trade_date":"' + D1 + '","symbols":[],"frozen_context":{"p":Infinity}}'
    for body in (bad_nan, bad_inf):
        resp = client.post("/api/v9-flow/plans", content=body, headers={"content-type": "application/json"})
        assert resp.status_code == 422, resp.text
    # 敏感/交易字段规范化拒绝（limitPrice / buyQty / order-id）
    for ctx in ({"limitPrice": 10.5}, {"buyQty": 100}, {"order-id": "o1"}):
        assert client.post("/api/v9-flow/plans", json=_plan_body(
            D1, symbols=[{"symbol": "000001.SZ", "frozen_context": ctx}]
        )).status_code == 422
    # 前端自报 frozen_summary 拒绝
    fake_frozen = {
        "review_report_id": "mkr_x", "review_report_date": D1,
        "evidence_refs": [_ref(_alert("u", _at(D1, 9), "rv1:x"), frozen_summary={"fake": 1})],
    }
    assert client.post("/api/v9-flow/reviews", json=fake_frozen).status_code == 422
    # 非法 active 日期
    assert client.get("/api/v9-flow/active", params={"trade_date": "bad-date"}).status_code == 422
    assert client.get("/api/v9-flow/active").status_code == 422
    # 只读访问 0 改 alerts.jsonl
    assert alerts_path.read_bytes() == before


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

    # 计划查询（列表）透传
    listed = client.get("/api/v9-flow/plans", params={"plan_id": "plan_P"}).json()["plans"][0]
    assert listed["source_as_of"] == "2026-09-10"
    assert listed["source_snapshot_hash"] == "sig_abc123"
    # 计划详情透传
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

    # 回读链路留存（实时状态重算后仍在）
    back = client.get("/api/v9-flow/reviews/mkr_pass").json()["review"]["evidence_refs"][0]
    assert back["source_as_of"] == "2026-09-10"
    assert back["source_snapshot_hash"] == "sig_abc123"
    assert back["frozen_summary"]["source_as_of"] == "2026-09-10"
    assert back["frozen_summary"]["source_snapshot_hash"] == "sig_abc123"

    # 解析候选也透传，便于人工选择时核对口径
    res = client.post("/api/v9-flow/evidence/resolve", json=_ref(alert)).json()["resolution"]
    cand = next(c for c in res["candidate_plans"] if c["plan_id"] == "plan_P")
    assert cand["source_as_of"] == "2026-09-10"
    assert cand["source_snapshot_hash"] == "sig_abc123"
    _assert_json_finite(back)
