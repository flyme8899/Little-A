"""Wave UX-3 PR-UX3A `/api/local-briefing/*` 对抗反例、隐私隔离与同源契约测试。"""
from __future__ import annotations

import builtins
import contextlib
import hashlib
import json
import logging
import os
import re
import socket
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app import config as app_config
from app.api import local_briefing as lb_api
from app.services import auth as auth_service
from app.services import local_briefing_bridge as bridge
from app.services.local_briefing_bridge import (
    ComparisonItem,
    DailyQuery,
    DailyResponse,
    RedlistQuery,
    RedlistSnapshotFile,
    StatusQuery,
    StatusResponse,
)

SH_TZ = ZoneInfo("Asia/Shanghai")
TODAY = "2026-12-31"          # 周四，A 股交易日
PREV = "2026-12-30"           # 周三，A 股交易日
FROZEN_NOW = datetime(2026, 12, 31, 20, 30, 0, tzinfo=SH_TZ)
HASH_A = "a" * 64
HASH_B = "0123456789abcdef" * 4

EXPECTED_NEWS_SHA256 = "b311fd125d3cf928c1aa7c0a285abea154a773f4689fdb6b61755ef7091e7590"

_DRIVE_RE = re.compile(r"(?<![A-Za-z])[A-Za-z]:(?:\\|/(?!/))")
_UNC_RE = re.compile(r"\\\\[A-Za-z0-9_.-]+")
_POSIX_ABS_RE = re.compile(r"/(?:Users|home|etc|var|tmp|usr|opt|mnt|root|private|Volumes)/", re.IGNORECASE)
_F12_KEYS = {
    "report_date", "previous_trade_date", "gap_days", "as_of", "metric_key",
    "current_value", "previous_value", "delta", "unit", "comparison_status",
    "missing_reason", "source_ref",
}


# ---------------------------------------------------------------------------
# 测试时钟与客户端夹具
# ---------------------------------------------------------------------------
@pytest.fixture(autouse=True)
def _freeze_clock(monkeypatch):
    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            base = FROZEN_NOW if tz is None else FROZEN_NOW.astimezone(tz)
            if tz is None:
                return cls.fromtimestamp(base.timestamp())
            return cls.fromtimestamp(base.timestamp(), tz)

    monkeypatch.setattr(bridge, "datetime", _FrozenDateTime)


def _funnel_doc(trade_date: str = TODAY) -> dict:
    prev_date = PREV if trade_date == TODAY else "2026-12-29"
    return {
        "meta": {
            "trade_date": trade_date,
            "rule_contract_path": r"D:\tsp_research\daily_review\contracts\rule_contract.json",
            "secret_marker": "TOP_SECRET_MARKER_NEVER_EXPOSE",
        },
        "three_powers_radar": {
            "national_team_etf": {
                "etfs": [
                    {"symbol": "510300.SH", "name": "华泰柏瑞300", "pct_chg": 0.87, "amount_yi": 206.29,
                     "vr_med20": 4.82, "tail30_share_pct": 48.64},
                    {"symbol": "510310.SH", "name": "易方达300", "pct_chg": 0.82, "amount_yi": 26.71,
                     "vr_med20": 3.01, "tail30_share_pct": 68.2},
                ]
            }
        },
        "v20a": {
            "schema": "pro_lite_v20a/1.0",
            "display_version": "Pro-Lite v2.0-A",
            "as_of": trade_date,
            "summary_lines": [
                "指数 沪3611.0/+0.8% 深10497.8/+1.7%",
                "成交额 13186.0亿(0.93x)｜主力净流 +751.4亿",
                "情绪温度 🚀 发酵进攻｜涨停77/跌停16",
                "核心风险 52条(公告25/异动27)｜高危14",
                "环比(gap1) 沪+27.4 额+608.1 主力+1038.8",
            ],
            "previous_day_comparison": {
                "report_date": trade_date,
                "previous_trade_date": prev_date,
                "gap_days": 1,
                "items": [
                    {
                        "report_date": trade_date, "previous_trade_date": prev_date, "gap_days": 1,
                        "as_of": trade_date, "metric_key": "sh_close",
                        "current_value": 3610.97, "previous_value": 3583.57, "delta": 27.4,
                        "unit": "点", "comparison_status": "comparable", "missing_reason": None,
                        "source_ref": f"prev:daily_funnel_{prev_date.replace('-', '')}.json#market_summary.sh_close",
                    },
                    {
                        "report_date": trade_date, "previous_trade_date": prev_date, "gap_days": 1,
                        "as_of": trade_date, "metric_key": "ths_market_net1_yi",
                        "current_value": 751.41, "previous_value": None, "delta": None,
                        "unit": "亿", "comparison_status": "unavailable",
                        "missing_reason": "missing_previous_metric",
                        "source_ref": "prev:daily_funnel_prev.json#market_summary.ths_market_net1_yi",
                    },
                ],
            },
            "risk_index": [
                {
                    "symbol": "000158", "name": "常山北明", "risk_layer": "announcement_regulatory",
                    "severity": "high", "status": "active",
                    "trigger": "公司公告称「控股股东收到监管警示函」（原文：“严格履行信披义务”）",
                    "event_time": "2026-12-30", "as_of": trade_date, "evidence_ref": "ev:ar:1",
                    "local_cache": r"C:\Users\secret\AppData\cache.db",
                },
                {
                    "symbol": "000002", "name": "万科A", "risk_layer": "announcement_regulatory",
                    "severity": "medium", "status": "active",
                    "trigger": "业绩预告修正公告 原文：「净利润同比下降」",
                    "event_time": "2026-12-29", "as_of": trade_date, "evidence_ref": "ev:ar:2",
                },
                {
                    "symbol": "600519", "name": "贵州茅台", "risk_layer": "anomaly_attribution",
                    "severity": "high", "status": "active",
                    "trigger": "龙虎榜机构净买入与机构净卖额并列｜近10日跌停",
                    "event_time": trade_date, "as_of": trade_date, "evidence_ref": "ev:an:1",
                },
                {
                    "symbol": "300750", "name": "宁德时代", "risk_layer": "anomaly_attribution",
                    "severity": "low", "status": "active",
                    "trigger": "🔥🔥双榜过热(东财#3/同花顺#7)",
                    "event_time": trade_date, "as_of": trade_date, "evidence_ref": "ev:an:2",
                },
            ],
            "stock_cards": [
                {
                    "code": "600519", "name": "贵州茅台", "pool_key": "E.1", "pool": "E.1 短线强势池",
                    "line1": "600519 贵州茅台｜收 1400.0｜涨跌 +1.2%",
                    "line2": "公告/监管层: 无记录 ｜ 异动归因层: 1 条",
                    "facts": {"close": 1400.0, "pct_chg": 1.2, "amount_yi": 50.0},
                    "evidence_refs": ["ev:c:1"],
                    "source_path": "module_e_v17.subpools.short_term[0]",
                },
                {
                    "code": "000001", "name": "平安银行", "pool_key": "T.1", "pool": "趋势池",
                    "line1": "000001 平安银行｜收 11.0",
                    "line2": "公告/监管层: 无记录",
                    "facts": {"close": 11, "pct_chg": None},
                    "evidence_refs": ["ev:c:2"],
                },
            ],
        },
        "v22a_brief": {
            "schema_version": "pro_lite_v22a_brief_v1",
            "source_as_of": trade_date,
            "watchlist_checkup": {"tier0_holdings_included": True, "secret": "PRIVATE_HOLDINGS_SENTINEL"},
        },
    }


def _write_json(root: Path, name: str, data: object) -> bytes:
    raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
    (root / name).write_bytes(raw)
    return raw


def _write_funnel(root: Path, trade_date: str = TODAY, md: bool = True) -> bytes:
    compact = trade_date.replace("-", "")
    raw = _write_json(root, f"daily_funnel_{compact}.json", _funnel_doc(trade_date))
    if md:
        (root / f"daily_funnel_{compact}.md").write_text(
            f"# 盘后复盘 {trade_date}\n## L · 龙虎榜\n- 机构净买入 前 10｜机构净卖出 前 5\n"
            f"- 原件路径 D:\\tsp_research\\daily_review\\{compact} 与 \\\\NAS-host\\share\\report.md\n"
            f"- POSIX /home/ubuntu/secrets/brief.md 与主机 {socket.gethostname()}\n",
            encoding="utf-8",
        )
    return raw


class _Env:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
        self.mp = monkeypatch
        self.tmp_path = tmp_path
        self.root = tmp_path / "briefing_root"
        self.root.mkdir()

    def client(
        self,
        *,
        enabled: bool = True,
        peer: str = "127.0.0.1",
        auth_configured: bool = False,
        valid_sessions: set[str] | frozenset[str] = frozenset(),
        root_override: str | None = None,
        main_app: bool = False,
    ) -> TestClient:
        self.mp.setattr(app_config.settings, "local_briefing_bridge_enabled", enabled, raising=False)
        r = root_override if root_override is not None else str(self.root)
        self.mp.setattr(app_config.settings, "local_briefing_root", r, raising=False)
        self.mp.setattr(auth_service, "is_configured", lambda: auth_configured, raising=False)
        self.mp.setattr(auth_service, "is_valid_session", lambda t: t in valid_sessions, raising=False)
        if main_app:
            import app.main as main_mod

            return TestClient(
                main_mod.app,
                base_url="http://127.0.0.1",
                client=(peer, 50000),
                raise_server_exceptions=False,
            )
        app = FastAPI()
        app.include_router(lb_api.router)
        return TestClient(
            app,
            base_url="http://127.0.0.1",
            client=(peer, 50000),
            raise_server_exceptions=False,
        )


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> _Env:
    return _Env(monkeypatch, tmp_path)


def _assert_no_leak(text: str) -> None:
    assert not _DRIVE_RE.search(text), f"泄露盘符路径: {text[:300]}"
    assert not _UNC_RE.search(text), f"泄露 UNC 路径: {text[:300]}"
    assert not _POSIX_ABS_RE.search(text), f"泄露 POSIX 绝对路径: {text[:300]}"
    assert "Traceback" not in text and 'File "' not in text
    for host in filter(None, (os.environ.get("COMPUTERNAME"), socket.gethostname())):
        if len(host) >= 3 and host.lower() not in ("localhost",):
            assert host.lower() not in text.lower(), f"泄露主机名 {host}"


def _make_junction(link: Path, target: Path) -> bool:
    if sys.platform != "win32":
        return False
    r = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)],
        capture_output=True,
        text=True,
    )
    return r.returncode == 0 and link.is_junction()


# ---------------------------------------------------------------------------
# 1. 默认配置 / OFF 优先 404 零前置 IO / 路由冻结
# ---------------------------------------------------------------------------
def test_config_defaults_off_and_empty():
    from app.config import Settings

    assert Settings.model_fields["local_briefing_bridge_enabled"].default is False
    assert Settings.model_fields["local_briefing_root"].default == ""


def test_off_first_404_zero_os_stat_open_scandir(env: _Env, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)
    _write_json(env.root, f"redlist_{TODAY.replace('-', '')}.json", {
        "as_of": TODAY, "redlist_version": "v1", "source_snapshot_hash": HASH_A, "symbols": ["600519"],
    })
    counts = {"stat": 0, "open": 0, "scandir": 0}
    real_stat, real_open, real_scandir = os.stat, builtins.open, os.scandir

    def fake_stat(*a, **kw):
        counts["stat"] += 1
        return real_stat(*a, **kw)

    def fake_open(*a, **kw):
        counts["open"] += 1
        return real_open(*a, **kw)

    def fake_scandir(*a, **kw):
        counts["scandir"] += 1
        return real_scandir(*a, **kw)

    c = env.client(enabled=False)
    monkeypatch.setattr(os, "stat", fake_stat)
    monkeypatch.setattr(builtins, "open", fake_open)
    monkeypatch.setattr(os, "scandir", fake_scandir)
    try:
        r1 = c.get("/api/local-briefing/status")
        r2 = c.get("/api/local-briefing/daily")  # 缺参/非法参也应先 404 而非 422
        r3 = c.get("/api/local-briefing/daily?date=../../etc/passwd&root=D:/evil")
        r4 = c.get("/api/local-briefing/redlist?date=bad")
        r5 = c.get("/api/local-briefing/status", headers={"x-forwarded-for": "8.8.8.8"})
    finally:
        monkeypatch.undo()
        # 重新施加基础环境补丁避免影响后续测试（本测试独立运行内其余断言不依赖）
    assert [r.status_code for r in (r1, r2, r3, r4, r5)] == [404] * 5
    assert counts == {"stat": 0, "open": 0, "scandir": 0}
    for r in (r1, r2, r3, r4, r5):
        _assert_no_leak(r.text)


def test_main_app_registration_and_off_404(monkeypatch: pytest.MonkeyPatch):
    import app.main as main_mod

    routes = [r for r in main_mod.app.routes if getattr(r, "path", "").startswith("/api/local-briefing")]
    assert {r.path for r in routes} == {
        "/api/local-briefing/status", "/api/local-briefing/daily", "/api/local-briefing/redlist",
    }
    assert not any(getattr(r, "path", "") == "/api/ux/envelope" for r in main_mod.app.routes)
    for r in routes:
        assert set(r.methods) == {"GET"}
        assert isinstance(r, lb_api._OffGateFirstAPIRoute)
        assert r.response_model.model_config.get("extra") == "forbid"

    app = FastAPI()
    app.include_router(lb_api.router)
    src = Path(lb_api.__file__).read_text(encoding="utf-8")
    import ast

    tree = ast.parse(src)
    decorators = {
        node.func.attr
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
    }
    assert {"post", "put", "delete", "patch"}.isdisjoint(decorators)

    monkeypatch.setattr(app_config.settings, "local_briefing_bridge_enabled", False, raising=False)
    monkeypatch.setattr(auth_service, "is_configured", lambda: False, raising=False)
    mc = TestClient(main_mod.app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    assert mc.get("/api/local-briefing/status").status_code == 404
    assert mc.get("/api/local-briefing/daily").status_code == 404
    assert mc.get("/api/local-briefing/redlist?symbol=600519").status_code == 404


# ---------------------------------------------------------------------------
# 2. 配置隔离 / Query & Header 覆盖拒收 / 本机与认证门禁
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("bad_query", [
    {"root": "C:\\evil"},
    {"path": "/etc/passwd"},
    {"local_briefing_root": "D:\\evil"},
    {"unknown_extra": "1"},
    {"symbol": "600519"},
])
def test_config_and_extra_query_params_422(env: _Env, bad_query: dict):
    _write_funnel(env.root)
    c = env.client(enabled=True)
    for path in ("/status", "/daily"):
        r = c.get(f"/api/local-briefing{path}", params=bad_query)
        assert r.status_code == 422, (path, r.text)
        _assert_no_leak(r.text)
    # redlist 合法 symbol 下多带未知参数也 422
    q = {**bad_query, "symbol": "600519", "unexpected_extra_param": "1"}
    r = c.get("/api/local-briefing/redlist", params=q)
    assert r.status_code == 422
    _assert_no_leak(r.text)


def test_repeated_query_and_root_headers_422(env: _Env):
    c = env.client(enabled=True)
    assert c.get("/api/local-briefing/daily?date=2026-12-31&date=2026-12-30").status_code == 422
    for h in ("local_briefing_root", "x-local-briefing-root", "root", "path", "x-root"):
        r = c.get("/api/local-briefing/status", headers={h: r"D:\evil"})
        assert r.status_code == 422
        assert "D:" not in r.text and "evil" not in r.text


def test_loopback_peer_and_anti_xff_fail_closed(env: _Env):
    _write_funnel(env.root)
    # 未配置认证 + 公网 / 内网 IP → 404
    for peer in ("203.0.113.10", "192.168.1.50", "10.0.0.5", "172.16.1.9"):
        c = env.client(enabled=True, peer=peer)
        for url in ("/api/local-briefing/status", "/api/local-briefing/daily", "/api/local-briefing/redlist?symbol=600519"):
            r = c.get(url)
            assert r.status_code == 404
            _assert_no_leak(r.text)

    # 未配置认证 + 本机回环伪造代理头（XFF 伪造 127.0.0.1 或非回环）→ 404
    c_lo = env.client(enabled=True, peer="127.0.0.1")
    for hdr in (
        {"X-Forwarded-For": "1.2.3.4"},
        {"X-Forwarded-For": "127.0.0.1"},
        {"X-Real-IP": "8.8.8.8"},
        {"Forwarded": "for=1.2.3.4"},
        {"Via": "1.1 proxy"},
        {"X-Forwarded-Host": "evil.example"},
        {"X-Forwarded-Proto": "https"},
    ):
        r = c_lo.get("/api/local-briefing/daily", headers=hdr)
        assert r.status_code == 404, hdr
        _assert_no_leak(r.text)

    # 真实 IPv4 / IPv6 回环直连放行
    assert c_lo.get("/api/local-briefing/status").status_code == 200
    assert env.client(enabled=True, peer="::1").get("/api/local-briefing/status").status_code == 200


def test_auth_configured_requires_valid_session_401(env: _Env):
    _write_funnel(env.root)
    c_unauth = env.client(enabled=True, auth_configured=True)
    for url in ("/api/local-briefing/status", "/api/local-briefing/daily", "/api/local-briefing/redlist?symbol=600519"):
        r = c_unauth.get(url)
        assert r.status_code == 401
        assert r.json() == {"detail": "unauthorized"}
        r_bad = c_unauth.get(url, headers={"Cookie": "tf_session=bad-token"})
        assert r_bad.status_code == 401

    # 已认证会话（含远端已授权访问）放行
    c_auth = env.client(enabled=True, peer="203.0.113.20", auth_configured=True, valid_sessions={"good-sess"})
    r_ok = c_auth.get("/api/local-briefing/status", headers={"Cookie": "tf_session=good-sess"})
    assert r_ok.status_code == 200


# ---------------------------------------------------------------------------
# 3. 严格日期 / 交易日历 / symbol 规范化
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("bad_date", [
    "2026-02-31", "2026-13-01", "2026-00-10", "..", "../2026-12-31", "..\\2026-12-31",
    "2026-12-31.json", "*", "2026-12-*", "2026/12/31", "2026-12-31\n", "2026-12-31\x00",
    "2026-1-1", "２０２６-１２-３１", "2026-12-31 ", " C:\\tmp", "2026-12-31;ls",
])
def test_strict_date_422_and_zero_leak(env: _Env, bad_date: str):
    c = env.client(enabled=True)
    for url in ("/api/local-briefing/daily", "/api/local-briefing/redlist?symbol=600519"):
        r = c.get(url, params={"date": bad_date})
        assert r.status_code == 422, (bad_date, r.status_code)
        assert r.json() == {"detail": "invalid_query_parameter"}
        _assert_no_leak(r.text)


def test_non_trading_day_and_out_of_calendar_fail_closed(env: _Env):
    c = env.client(enabled=True)
    for d, rc in (
        ("2027-01-01", "non_trading_day"),   # 元旦休市
        ("2026-12-26", "non_trading_day"),   # 周六休市
        ("2028-01-03", "calendar_out_of_coverage"),
    ):
        r = c.get("/api/local-briefing/daily", params={"date": d})
        assert r.status_code == 200
        body = r.json()
        assert body["status"] == "unavailable" and body["reason_code"] == rc
        assert body["gap_days"] is None and body["summary_lines"] == []
        assert body["previous_day_comparison"] == []
        rr = c.get("/api/local-briefing/redlist", params={"date": d, "symbol": "600519"})
        rb = rr.json()
        assert rb["redlist_status"] == "redlist_unavailable"
        assert rb["redlist_version"] is None and rb["redlist_stale"] is False


@pytest.mark.parametrize("bad_sym", [
    "", "123", "1234567", "999999", "600519.SH600519", "SH600519.SZ", "600519.SZ",
    "../600519", "600519\n", "ABC123", "600519 C:\\foo", "600519*", "600519/SH", "600519 SH",
])
def test_symbol_invalid_422(env: _Env, bad_sym: str):
    c = env.client(enabled=True)
    r = c.get("/api/local-briefing/redlist", params={"symbol": bad_sym})
    assert r.status_code == 422, (bad_sym, r.text)
    _assert_no_leak(r.text)


@pytest.mark.parametrize("raw,expected", [
    ("600519", "600519.SH"), ("600519.SH", "600519.SH"), ("sh600519", "600519.SH"),
    ("SH.600519", "600519.SH"), ("000001", "000001.SZ"), ("300750.SZ", "300750.SZ"),
    ("430047", "430047.BJ"), ("920001.bj", "920001.BJ"),
])
def test_symbol_normalization_matches_frontend(env: _Env, raw: str, expected: str):
    c = env.client(enabled=True)
    r = c.get("/api/local-briefing/redlist", params={"symbol": raw})
    assert r.status_code == 200
    assert r.json()["symbol"] == expected


# ---------------------------------------------------------------------------
# 4. 路径 / Symlink / Junction / 非普通文件 / 资源上限 / Schema
# ---------------------------------------------------------------------------
def test_missing_file_and_root_unavailable(env: _Env):
    c = env.client(enabled=True)
    r = c.get("/api/local-briefing/daily", params={"date": TODAY})
    b = r.json()
    assert r.status_code == 200 and b["status"] == "unavailable"
    assert b["reason_code"] == "file_missing" and b["source_snapshot_hash"] is None
    assert b["markdown"] is None

    st = c.get("/api/local-briefing/status").json()
    assert st["status"] == "unavailable" and st["available_dates"] == []
    assert st["tier0_holdings_included"] is False

    empty_c = env.client(enabled=True, root_override="")
    eb = empty_c.get("/api/local-briefing/daily").json()
    assert eb["status"] == "unavailable" and eb["reason_code"] == "root_not_configured"

    missing_c = env.client(enabled=True, root_override=str(env.tmp_path / "no_such_dir"))
    mb = missing_c.get("/api/local-briefing/status").json()
    assert mb["status"] == "unavailable" and mb["reason_code"] == "root_unavailable"
    _assert_no_leak(missing_c.get("/api/local-briefing/daily").text)


def test_directory_named_as_json_rejected(env: _Env):
    (env.root / f"daily_funnel_{TODAY.replace('-', '')}.json").mkdir()
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "not_regular_file"


def test_symlink_file_and_parent_ancestor_rejected(env: _Env, monkeypatch: pytest.MonkeyPatch):
    outside = env.tmp_path / "outside_secret.json"
    outside.write_text(json.dumps(_funnel_doc()), encoding="utf-8")
    target_link = env.root / f"daily_funnel_{TODAY.replace('-', '')}.json"
    try:
        os.symlink(outside, target_link)
        used_real_link = True
    except OSError:
        target_link.write_bytes(outside.read_bytes())
        used_real_link = False

    if not used_real_link:
        real_is_symlink = Path.is_symlink

        def fake_is_symlink(self):
            if str(self) == str(target_link):
                return True
            return real_is_symlink(self)

        monkeypatch.setattr(Path, "is_symlink", fake_is_symlink)

    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "unsafe_path"
    monkeypatch.setattr(Path, "is_symlink", Path.is_symlink) if False else None

    # 父目录分量 symlink：直接对 _has_link_or_junction 的 root 路径父目录模拟
    monkeypatch.setattr(Path, "is_symlink", lambda self: str(self) == str(env.root.parent))
    st = env.client().get("/api/local-briefing/status").json()
    assert st["status"] == "unavailable" and st["reason_code"] == "unsafe_path"


def test_windows_junction_root_and_escape_rejected(env: _Env):
    if sys.platform != "win32":
        pytest.skip("Windows junction 仅 Windows 平台实测；POSIX symlink 由相邻用例实测覆盖")
    outside_dir = env.tmp_path / "outside_dir"
    outside_dir.mkdir()
    _write_funnel(outside_dir)

    # root 自身为 junction → 拒绝
    j_root = env.tmp_path / "junction_root"
    assert _make_junction(j_root, env.root)
    _write_funnel(env.root)
    c = env.client(enabled=True, root_override=str(j_root))
    b = c.get("/api/local-briefing/daily").json()
    assert b["status"] == "unavailable" and b["reason_code"] == "unsafe_path"
    st = c.get("/api/local-briefing/status").json()
    assert st["status"] == "unavailable"

    # 文件分量级 junction（目录型 junction 顶替 .json 路径）
    fake_j = env.root / "daily_funnel_20261229.json"
    assert _make_junction(fake_j, outside_dir)
    b2 = env.client().get("/api/local-briefing/daily", params={"date": "2026-12-29"}).json()
    assert b2["status"] == "unavailable"
    assert b2["reason_code"] in ("unsafe_path", "not_regular_file")


def test_real_symlink_root_and_listing_exclusion(env: _Env, monkeypatch: pytest.MonkeyPatch):
    # root 为指向外部目录的 symlink → 拒绝读取
    link_root = env.tmp_path / "symlink_root"
    real_is_symlink = Path.is_symlink
    try:
        os.symlink(env.root, link_root, target_is_directory=True)
        real_link = True
    except OSError:
        link_root.mkdir()
        real_link = False
        monkeypatch.setattr(
            Path, "is_symlink",
            lambda self: True if str(self) == str(link_root) else real_is_symlink(self),
        )
    _write_funnel(env.root)
    c = env.client(root_override=str(link_root))
    st = c.get("/api/local-briefing/status").json()
    assert st["status"] == "unavailable" and st["reason_code"] == "unsafe_path"
    b = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "unsafe_path"

    if real_link:
        # 普通 root 内的 symlink .json 文件也不得进入 available_dates
        outside_json = env.tmp_path / "outside_funnel.json"
        outside_json.write_text(json.dumps(_funnel_doc()), encoding="utf-8")
        sym_json = env.root / "daily_funnel_20261230.json"
        try:
            os.symlink(outside_json, sym_json)
            st2 = env.client().get("/api/local-briefing/status").json()
            assert "2026-12-30" not in st2["available_dates"]
        except OSError:
            pass


def test_file_size_boundary_and_over_limit(env: _Env):
    compact = TODAY.replace("-", "")
    raw = json.dumps(_funnel_doc(), ensure_ascii=False).encode("utf-8")
    exact = raw + b" " * (bridge.MAX_FILE_BYTES - len(raw))
    assert len(exact) == bridge.MAX_FILE_BYTES
    (env.root / f"daily_funnel_{compact}.json").write_bytes(exact)
    c = env.client()
    ok_b = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert ok_b["status"] == "available", ok_b

    (env.root / f"daily_funnel_{compact}.json").write_bytes(exact + b" ")
    over_b = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert over_b["status"] == "unavailable" and over_b["reason_code"] == "file_too_large"


def test_json_depth_and_array_length_limits(env: _Env):
    compact = TODAY.replace("-", "")
    # 嵌套 11 层包装 + 根对象 = 深度 12 通过；12 层包装 = 深度 13 拒绝
    def wrap(n: int) -> dict:
        inner: dict = {"x": 1}
        for i in range(n):
            inner = {f"k{i}": inner}
        return inner

    def depth_of(s: str) -> int:
        d, mx = 0, 0
        for ch in s:
            if ch == "{" or ch == "[":
                d += 1
                mx = max(mx, d)
            elif ch == "}" or ch == "]":
                d -= 1
        return mx

    # 校准嵌套层数使最大括号深度精确为 12
    n12 = next(n for n in range(1, 20) if depth_of(json.dumps(wrap(n))) == 11)
    doc12 = _funnel_doc()
    doc12["unused_branch"] = wrap(n12)
    raw12 = json.dumps(doc12).encode()
    assert depth_of(raw12.decode()) == 12
    bridge._check_bracket_depth(raw12.decode())
    (env.root / f"daily_funnel_{compact}.json").write_bytes(raw12)
    c = env.client()
    assert c.get("/api/local-briefing/daily", params={"date": TODAY}).json()["status"] == "available"

    doc13 = _funnel_doc()
    doc13["unused_branch"] = wrap(n12 + 1)
    _write_json(env.root, f"daily_funnel_{compact}.json", doc13)
    b = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "limit_exceeded"

    doc_arr = _funnel_doc()
    doc_arr["unused_array"] = [0] * 2001
    _write_json(env.root, f"daily_funnel_{compact}.json", doc_arr)
    b2 = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b2["status"] == "unavailable" and b2["reason_code"] == "limit_exceeded"

    doc_arr_ok = _funnel_doc()
    doc_arr_ok["unused_array"] = [0] * 2000
    _write_json(env.root, f"daily_funnel_{compact}.json", doc_arr_ok)
    assert c.get("/api/local-briefing/daily", params={"date": TODAY}).json()["status"] == "available"


@pytest.mark.parametrize("corrupt", ["not-json{{{", '{"v20a": NaN}', '{"v20a": Infinity}', '["array_root"]'])
def test_malformed_json_fail_closed(env: _Env, corrupt: str):
    (env.root / f"daily_funnel_{TODAY.replace('-', '')}.json").write_bytes(corrupt.encode())
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable"
    assert b["reason_code"] in ("json_invalid", "schema_invalid")


def test_schema_and_trade_date_mismatch_fail_closed(env: _Env):
    d1 = _funnel_doc()
    d1["v20a"]["risk_index"] = "not-a-list"
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", d1)
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "schema_invalid"

    d2 = _funnel_doc()
    d2["meta"]["trade_date"] = PREV
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", d2)
    b2 = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b2["status"] == "unavailable" and b2["reason_code"] == "trade_date_mismatch"


def test_pydantic_models_extra_forbid_everywhere():
    for m in (StatusQuery, DailyQuery, RedlistQuery):
        with pytest.raises(ValidationError):
            m.model_validate({"local_briefing_root": "D:\\x", **({"symbol": "600519"} if m is RedlistQuery else {})})
    with pytest.raises(ValidationError):
        ComparisonItem(metric_key="x", unexpected_key=1)
    with pytest.raises(ValidationError):
        RedlistSnapshotFile(as_of=TODAY, redlist_version="v1", symbols=[], extra_field="x")
    with pytest.raises(ValidationError):
        StatusResponse(
            status="unavailable", available_dates=[], latest_date=None, as_of=None,
            checked_at="2026-12-31T20:30:00+08:00", query_snapshot_id=None,
            source_snapshot_hash=None, reason_code="ok", extra="bad",
        )
    with pytest.raises(ValidationError):
        DailyResponse.model_validate({"status": "unavailable", "unknown": 1})


# ---------------------------------------------------------------------------
# 5. Status / Daily 公开字段投影、缺值不补零、510300/510310 分列、Markdown 净化
# ---------------------------------------------------------------------------
def test_status_available_dates_trading_calendar_filter_and_cap(env: _Env):
    for d in ("2026-12-29", "2026-12-30", "2026-12-31"):
        _write_json(env.root, f"daily_funnel_{d.replace('-', '')}.json", _funnel_doc(d))
    # 节假日 / 周末 / 非法日历日 / 不匹配文件名 / 目录同名 → 全排除
    for d in ("2027-01-01", "2026-12-26", "2026-02-31"):
        _write_json(env.root, f"daily_funnel_{d.replace('-', '')}.json", {})
    _write_json(env.root, "holdings.json", {"600519": 100})
    _write_json(env.root, "daily_funnel_20261228.txt", {})
    (env.root / "daily_funnel_20261228.json").mkdir()

    # 再补 70 个合法交易日测试 <=60 上限与倒序唯一
    from datetime import date, timedelta

    cur = date(2026, 1, 5)
    added = 0
    while added < 70:
        if bridge.is_cn_trading_day_offline(cur):
            ds = cur.isoformat()
            if not (env.root / f"daily_funnel_{cur.strftime('%Y%m%d')}.json").exists():
                _write_json(env.root, f"daily_funnel_{cur.strftime('%Y%m%d')}.json", {"meta": {"trade_date": ds}})
            added += 1
        cur += timedelta(days=1)

    st = env.client().get("/api/local-briefing/status").json()
    assert st["status"] == "available" and st["reason_code"] == "ok"
    assert st["available_dates"][0] == TODAY and st["latest_date"] == TODAY
    assert st["as_of"] == TODAY
    assert len(st["available_dates"]) == 60
    assert len(set(st["available_dates"])) == 60
    assert st["available_dates"] == sorted(st["available_dates"], reverse=True)
    assert "2027-01-01" not in st["available_dates"] and "2026-12-26" not in st["available_dates"]
    assert st["checked_at"].endswith("+08:00")
    assert st["tier0_holdings_included"] is False


def test_daily_public_projection_zero_fill_forbidden_and_etfs_split(env: _Env):
    raw = _write_funnel(env.root)
    (env.root / f"daily_funnel_{TODAY.replace('-', '')}.md").write_text(
        "原件 " + r"D:\tsp_research\daily_review\secret" + " 保留引号「机构净买入」", encoding="utf-8",
    )
    r = env.client().get("/api/local-briefing/daily", params={"date": TODAY})
    assert r.status_code == 200
    b = r.json()
    assert b["status"] == "available" and b["reason_code"] == "ok"
    assert b["date"] == TODAY and b["as_of"] == TODAY
    assert b["checked_at"] == "2026-12-31T20:30:00+08:00"
    assert b["source_snapshot_hash"] == hashlib.sha256(raw).hexdigest()
    assert b["query_snapshot_id"] and b["gap_days"] == 1
    assert b["tier0_holdings_included"] is False
    assert len(b["summary_lines"]) == 5 and b["summary_lines"][2].startswith("情绪温度")

    comp = b["previous_day_comparison"]
    assert len(comp) == 2 and all(set(row.keys()) == _F12_KEYS for row in comp)
    missing_row = next(x for x in comp if x["metric_key"] == "ths_market_net1_yi")
    assert missing_row["previous_value"] is None and missing_row["delta"] is None
    assert missing_row["comparison_status"] == "unavailable"

    # 510300 与 510310 独立分列，互不串值
    assert b["etf_510300"]["symbol"] == "510300.SH" and b["etf_510300"]["pct_chg"] == 0.87
    assert b["etf_510310"]["symbol"] == "510310.SH" and b["etf_510310"]["pct_chg"] == 0.82

    # 双层风险独立分列 + 原文引号与龙虎榜术语原样保真 + 路径净化
    ar = b["risk_announcement_regulatory"]
    an = b["risk_market_anomaly"]
    assert len(ar) == 2 and len(an) == 2
    assert "「控股股东收到监管警示函」" in ar[0]["trigger"] and "“严格履行信披义务”" in ar[0]["trigger"]
    assert "机构净买入" in an[0]["trigger"] and "龙虎榜" in an[0]["trigger"]
    assert "C:\\" not in ar[0]["trigger"] and "D:\\" not in r.text

    cands = b["selected_candidates"]
    assert [c["symbol"] for c in cands] == ["600519.SH", "000001.SZ"]
    assert cands[1]["pct_chg"] is None  # 缺失严格 null
    assert "source_path" not in cands[0]
    assert b["markdown"] and "机构净买入" in b["markdown"]
    _assert_no_leak(r.text)
    assert "TOP_SECRET_MARKER_NEVER_EXPOSE" not in r.text and "PRIVATE_HOLDINGS_SENTINEL" not in r.text


def test_daily_missing_etf_and_gap_days_stay_none(env: _Env):
    doc = _funnel_doc()
    doc["three_powers_radar"]["national_team_etf"]["etfs"] = [
        x for x in doc["three_powers_radar"]["national_team_etf"]["etfs"] if "510310" not in x["symbol"]
    ]
    doc["v20a"]["previous_day_comparison"]["gap_days"] = None
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "available"
    assert b["etf_510300"] is not None and b["etf_510310"] is None
    assert b["gap_days"] is None
    assert b["markdown"] is None  # 无 md 原件时诚实 null


def test_daily_default_date_latest_available_and_fallback_markdown(env: _Env):
    _write_funnel(env.root, PREV)
    _write_funnel(env.root, TODAY, md=False)
    compact = TODAY.replace("-", "")
    (env.root / f"daily_brief_{compact}.md").write_text("v2.2-A daily_brief 原件 机构净卖额", encoding="utf-8")
    b = env.client().get("/api/local-briefing/daily").json()
    assert b["status"] == "available" and b["date"] == TODAY
    assert b["markdown"] and "daily_brief" in b["markdown"]


# ---------------------------------------------------------------------------
# 6. Redlist 强同源 / 跨日过期 / source_snapshot_hash 严格缺省 null / 缺失回退
# ---------------------------------------------------------------------------
def _write_redlist(root: Path, date_str: str, **overrides) -> dict:
    payload = {
        "as_of": date_str,
        "redlist_version": f"v-{date_str}",
        "source_snapshot_hash": HASH_A,
        "symbols": ["600519", "000001.SZ"],
        "decision_cutoff": f"{date_str}T15:00:00+08:00",
        "query_snapshot_id": "qs_from_snapshot_01",
        "data_status": "ok",
    }
    payload.update(overrides)
    payload = {k: v for k, v in payload.items() if v is not _OMIT}
    _write_json(root, f"redlist_{date_str.replace('-', '')}.json", payload)
    return payload


class _Omit:
    pass


_OMIT = _Omit()


def test_redlist_three_states_and_ux2_contract(env: _Env):
    _write_funnel(env.root)
    _write_redlist(env.root, TODAY)
    c = env.client()

    on = c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert on["redlist_status"] == "on_redlist"
    assert on["redlist_version"] == f"v-{TODAY}"
    assert on["redlist_stale"] is False and on["redlist_stale_reason"] is None
    assert on["as_of"] == TODAY and on["symbol"] == "600519.SH"
    assert on["decision_cutoff"] == f"{TODAY}T15:00:00+08:00" and on["data_status"] == "ok"
    assert on["source_snapshot_hash"] == HASH_A and on["bar_data_hash"] is None
    assert on["query_snapshot_id"] and on["checked_at"].endswith("+08:00")

    off = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "300750"}).json()
    assert off["redlist_status"] == "not_on_redlist"
    assert off["redlist_version"] is None and off["redlist_stale"] is False
    assert off["query_snapshot_id"] and off["checked_at"] and off["source_snapshot_hash"] == HASH_A


def test_redlist_source_hash_missing_strict_null_never_bar_data_hash(env: _Env):
    for bad_hash in (_OMIT, None, "", "   ", "short", "g" * 64, "bar_hash_val", HASH_A[:63]):
        _write_redlist(env.root, TODAY, source_snapshot_hash=bad_hash)
        c = env.client()
        # not_on_redlist 缺同源哈希必须降级 redlist_unavailable，严禁把 bar_data_hash 当 source hash
        off = c.get("/api/local-briefing/redlist", params={"symbol": "300750", "date": TODAY}).json()
        assert off["redlist_status"] == "redlist_unavailable", bad_hash
        assert off["redlist_version"] is None and off["source_snapshot_hash"] is None
        assert off["bar_data_hash"] is None and off["redlist_stale"] is False

        # on_redlist 时源哈希缺省也严格为 null（绝不自造或用 bar_data_hash 顶替）
        on = c.get("/api/local-briefing/redlist", params={"symbol": "600519", "date": TODAY}).json()
        assert on["redlist_status"] == "on_redlist"
        assert on["source_snapshot_hash"] is None and on["bar_data_hash"] is None


def test_redlist_cross_day_forced_stale_and_no_false_not_on_list(env: _Env):
    # 当前上海时间为 2026-12-31 20:30，快照为 2026-12-30 → 跨日
    _write_redlist(env.root, PREV)
    c = env.client()
    on = c.get("/api/local-briefing/redlist", params={"date": PREV, "symbol": "600519"}).json()
    assert on["redlist_status"] == "on_redlist"
    assert on["redlist_stale"] is True and on["redlist_stale_reason"] == "cross_day_expired"
    assert on["as_of"] == PREV and on["redlist_version"] == f"v-{PREV}"

    off = c.get("/api/local-briefing/redlist", params={"date": PREV, "symbol": "300750"}).json()
    assert off["redlist_status"] == "redlist_unavailable"  # 昨日不在榜 ≠ 今日不在榜
    assert off["redlist_version"] is None
    assert off["redlist_stale"] is True and off["redlist_stale_reason"] == "cross_day_expired"


def test_redlist_unavailable_cases_stay_conservative(env: _Env):
    _write_funnel(env.root)
    c = env.client()
    # 无红榜文件（即便有 daily_funnel）→ 一律 unavailable + stale=false
    b0 = c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert b0["redlist_status"] == "redlist_unavailable"
    assert b0["redlist_version"] is None and b0["redlist_stale"] is False
    assert b0["source_snapshot_hash"] is None and b0["bar_data_hash"] is None

    # 缺 redlist_version / 坏 schema / 多余字段 / 内部 as_of 与日期参数不符
    _write_redlist(env.root, TODAY, redlist_version="")
    assert c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()["redlist_status"] == "redlist_unavailable"

    _write_redlist(env.root, TODAY, extra_unknown_key="x")
    b_extra = c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert b_extra["redlist_status"] == "redlist_unavailable" and b_extra["redlist_stale"] is False

    _write_redlist(env.root, TODAY, as_of=PREV)
    b_mis = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "600519"}).json()
    assert b_mis["redlist_status"] == "redlist_unavailable"

    (env.root / f"redlist_{TODAY.replace('-', '')}.json").write_bytes(b"{broken json")
    b_bad = c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert b_bad["redlist_status"] == "redlist_unavailable" and b_bad["redlist_version"] is None

    # as_of 为带时区 ISO +08:00 合法时间也归一输出 YYYY-MM-DD
    _write_redlist(env.root, TODAY, as_of=f"{TODAY}T15:00:00+08:00")
    assert c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()["as_of"] == TODAY


# ---------------------------------------------------------------------------
# 7. 零信息泄露（200 / 4xx / 5xx + caplog + 内部异常注入）
# ---------------------------------------------------------------------------
def test_zero_info_leak_across_status_codes_and_logs(env: _Env, caplog: pytest.MonkeyPatch, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)
    _write_redlist(env.root, TODAY)
    (env.root / ".env").write_text("API_KEY=TOP_SECRET_ENV_VALUE", encoding="utf-8")
    caplog.set_level(logging.DEBUG)
    c = env.client()
    responses = [
        c.get("/api/local-briefing/status"),
        c.get("/api/local-briefing/daily"),
        c.get("/api/local-briefing/redlist?symbol=600519"),
        c.get("/api/local-briefing/daily?date=2026-02-31"),
        c.get("/api/local-briefing/daily?root=D:\\secret\\root"),
        c.get("/api/local-briefing/daily?date=..\\..\\etc\\passwd"),
        c.get("/api/local-briefing/redlist?symbol=C:\\evil"),
        c.get("/api/local-briefing/status", headers={"local_briefing_root": "D:\\evil"}),
        c.get("/api/local-briefing/status", headers={"X-Forwarded-For": "8.8.8.8"}),
        env.client(auth_configured=True).get("/api/local-briefing/status"),
        env.client(enabled=False).get("/api/local-briefing/daily"),
    ]
    # 注入抛出含盘符与堆栈文本的内部异常 → 服务统一 fail-closed unavailable，绝不外泄
    def boom(*a, **kw):
        raise RuntimeError(r"D:\secret\path\boom.py Traceback (most recent call last): File 'x.py'")

    monkeypatch.setattr(bridge, "read_regular_file_bytes", boom)
    responses.append(c.get("/api/local-briefing/status"))
    responses.append(c.get("/api/local-briefing/daily", params={"date": TODAY}))
    responses.append(c.get("/api/local-briefing/redlist", params={"symbol": "600519"}))
    for r in responses:
        _assert_no_leak(r.text)
        assert "TOP_SECRET_ENV_VALUE" not in r.text and "boom.py" not in r.text
    # 业务侧 logger（app.* / local_briefing*）在全部 200/4xx/5xx 与内部异常注入下 0 泄露、0 原始异常
    app_records = [r.getMessage() for r in caplog.records if r.name.startswith(("app", "local_briefing"))]
    _assert_no_leak("\n".join(app_records))
    assert "boom.py" not in caplog.text and "Traceback" not in caplog.text
    # 干净 URL 下所有 logger（含 httpx/asyncio）caplog 全量同样 0 盘符/0 绝对路径/0 主机名
    caplog.clear()
    clean_resps = [
        c.get("/api/local-briefing/status"),
        c.get("/api/local-briefing/daily", params={"date": "2026-02-31"}),
        c.get("/api/local-briefing/daily", params={"date": "2026-12-30"}),
        c.get("/api/local-briefing/status"),
    ]
    for r in clean_resps:
        _assert_no_leak(r.text)
    _assert_no_leak(caplog.text)
    assert "TOP_SECRET_ENV_VALUE" not in caplog.text and "boom.py" not in caplog.text


# ---------------------------------------------------------------------------
# 8. Tier-0 隐私物理封死与零侧信道
# ---------------------------------------------------------------------------
def test_tier0_private_files_never_opened_and_zero_side_channel(env: _Env, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)
    _write_redlist(env.root, TODAY, symbols=["600519"])
    (env.root / "holdings.json").write_text(json.dumps({"600519": 999999, "secret": "HOLD_SECRET_123"}), encoding="utf-8")
    (env.root / ".env").write_text("TOKEN=ENV_SECRET_456", encoding="utf-8")
    (env.root / "watchlist.txt").write_text("300750\n", encoding="utf-8")
    (env.root / "watchlist.json").write_text('["300750"]', encoding="utf-8")
    for d in ("a1_staging", "a2_staging", "v22b_staging"):
        sub = env.root / d
        sub.mkdir()
        (sub / "daily_funnel_20261231.json").write_text(json.dumps(_funnel_doc()), encoding="utf-8")

    opened_paths: list[str] = []
    real_open = builtins.open

    def spy_open(file, *args, **kwargs):
        with contextlib.suppress(TypeError):
            opened_paths.append(os.path.abspath(os.fspath(file)))
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", spy_open)
    c = env.client()
    s = c.get("/api/local-briefing/status")
    d = c.get("/api/local-briefing/daily")
    r_in_hold = c.get("/api/local-briefing/redlist", params={"symbol": "600519"})
    r_out_hold = c.get("/api/local-briefing/redlist", params={"symbol": "000002"})
    # 对照：另一个不在持仓、也不在红榜的代码
    r_out_hold2 = c.get("/api/local-briefing/redlist", params={"symbol": "000003"})
    # 无红榜文件态对比（隔离侧信道第二场景）
    (env.root / f"redlist_{TODAY.replace('-', '')}.json").unlink()
    u1 = c.get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    u2 = c.get("/api/local-briefing/redlist", params={"symbol": "000003"}).json()

    forbidden_fragments = ("holdings.json", ".env", "watchlist", "a1_staging", "a2_staging", "v22b_staging", "v2.2-B")
    for p in opened_paths:
        low = p.lower().replace("/", "\\")
        assert not any(frag.lower() in low for frag in forbidden_fragments), p

    all_resp = "".join(x.text for x in (s, d, r_in_hold, r_out_hold, r_out_hold2))
    assert "HOLD_SECRET_123" not in all_resp and "ENV_SECRET_456" not in all_resp
    assert s.json()["tier0_holdings_included"] is False and d.json()["tier0_holdings_included"] is False

    # 侧信道：标的在私有持仓 vs 不在私有持仓，除 symbol 外逐字节一致
    j1, j2 = r_out_hold.json(), r_out_hold2.json()
    j1.pop("symbol")
    j2.pop("symbol")
    assert j1 == j2
    u1.pop("symbol")
    u2.pop("symbol")
    assert u1 == u2


# ---------------------------------------------------------------------------
# 9. sys.addaudithook / socket 阻断实证 +0 HTTP 与 0 写文件
# ---------------------------------------------------------------------------
_AUDIT_STATE: dict = {"registered": False, "active": False, "net": [], "loopback": [], "writes": [], "exec": [], "reads": []}


def _is_loopback_addr(val: object) -> bool:
    if isinstance(val, tuple) and val:
        host = str(val[0]).strip("[]")
        return host == "::1" or host.startswith("127.")
    return False


def _audit_hook(event: str, args: tuple) -> None:
    st = _AUDIT_STATE
    if not st["active"]:
        return
    if event == "socket.connect" and args:
        if _is_loopback_addr(args[1]):
            st["loopback"].append(str(args[1]))
            return  # asyncio Windows ProactorEventLoop 本机回环自管道（非外网 HTTP）
        st["net"].append((event, str(args)))
        raise RuntimeError("external socket connect blocked by UX3A audit hook")
    if event in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyname_ex"):
        host = args[0] if args else None
        if host in (None, "localhost", "127.0.0.1", "::1"):
            st["loopback"].append(str(host))
            return
        st["net"].append((event, str(args)))
        raise RuntimeError("external DNS lookup blocked by UX3A audit hook")
    if event == "open":
        mode, flags = args[1], args[2]
        write_mode = isinstance(mode, str) and any(ch in mode for ch in "wax+")
        write_flag = isinstance(flags, int) and bool(
            flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
        )
        if write_mode or write_flag:
            st["writes"].append(str(args[0]))
            raise RuntimeError("file write blocked by UX3A audit hook")
        st["reads"].append(str(args[0]))
    if event in ("subprocess.Popen", "os.system", "os.exec", "os.spawn", "os.startfile"):
        st["exec"].append(event)
        raise RuntimeError("external process blocked by UX3A audit hook")


def test_zero_http_zero_writes_and_root_isolation_via_audit_hook(env: _Env, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)
    _write_redlist(env.root, TODAY)
    c = env.client()

    # 使用单一持久 portal（裸 FastAPI 无业务 lifespan），预热一次确保事件循环与惰性 import 均在审计窗口外完成
    app = FastAPI()
    app.include_router(lb_api.router)
    portal_cm = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000), raise_server_exceptions=False)
    c = portal_cm.__enter__()
    c.get("/api/local-briefing/status")
    c.get("/api/local-briefing/daily")
    c.get("/api/local-briefing/redlist?symbol=600519")

    if not _AUDIT_STATE["registered"]:
        sys.addaudithook(_audit_hook)
        _AUDIT_STATE["registered"] = True

    def forbid_connect(*a, **kw):
        raise AssertionError("socket.create_connection called inside local briefing bridge")

    monkeypatch.setattr(socket, "create_connection", forbid_connect)
    _AUDIT_STATE["net"].clear()
    _AUDIT_STATE["writes"].clear()
    _AUDIT_STATE["exec"].clear()
    _AUDIT_STATE["reads"].clear()
    _AUDIT_STATE["active"] = True
    try:
        r1 = c.get("/api/local-briefing/status")
        r2 = c.get("/api/local-briefing/daily?date=2026-12-31")
        r3 = c.get("/api/local-briefing/redlist?symbol=600519")
        r4 = c.get("/api/local-briefing/daily?date=2026-12-29")  # 缺失文件分支也 0 写 0 网
        assert r1.status_code == r2.status_code == r3.status_code == r4.status_code == 200
    finally:
        _AUDIT_STATE["active"] = False
        portal_cm.__exit__(None, None, None)

    assert _AUDIT_STATE["net"] == []
    assert _AUDIT_STATE["writes"] == []
    assert _AUDIT_STATE["exec"] == []
    root_real = Path(os.path.realpath(env.root))
    real_reads = [p for p in _AUDIT_STATE["reads"] if p and not p.endswith((".pyc", ".pyo")) and Path(p).exists()]
    assert real_reads, "审计钩子未捕获到任何文件读取，自证无效"
    for p in real_reads:
        rp = Path(os.path.realpath(p))
        assert rp.is_relative_to(root_real), f"越出白名单 root 读取: {p}"


# ---------------------------------------------------------------------------
# 10. 冻结文件守护与禁触边界
# ---------------------------------------------------------------------------
def test_frozen_news_sha_and_no_forbidden_imports_or_paths():
    backend_dir = Path(__file__).resolve().parents[1]
    news_bytes = (backend_dir / "app" / "api" / "news.py").read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(news_bytes).hexdigest() == EXPECTED_NEWS_SHA256

    import ast

    for py in (
        backend_dir / "app" / "services" / "local_briefing_bridge.py",
        backend_dir / "app" / "api" / "local_briefing.py",
    ):
        raw = py.read_bytes()
        assert b"\r" not in raw  # 纯 LF
        assert not raw.startswith(b"\xef\xbb\xbf")  # 无 BOM
        text = raw.decode("utf-8")
        assert "D:\\" not in text and "D:/" not in text
        tree = ast.parse(text)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not any(k in alias.name for k in ("httpx", "requests", "urllib", "subprocess", "v9_watch_plan"))
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert not any(k in node.module for k in ("v9_watch_plan", "news", "httpx", "requests"))
# ---------------------------------------------------------------------------
# R1 预检加固新增回归测试（P1-1 / P1-2 / P2-1 / P2-2 / P2-3）
# ---------------------------------------------------------------------------
def _v22a_only_doc(trade_date: str = TODAY) -> dict:
    prev_date = PREV if trade_date == TODAY else "2026-12-25"
    return {
        "extract_version": "v22a_funnel_desensitized_extract_v1",
        "meta": {
            "trade_date": trade_date,
            "prev_trade_date": prev_date,
            "calendar_source": "offline_test",
            "rule_contract_path": r"D:\tsp_research\secret\rule_contract.json",
        },
        "v22a_brief": {
            "schema_version": "pro_lite_v22a_brief_v1",
            "source_as_of": trade_date,
            "previous_trade_date": prev_date,
            "gap_days": 3,
            "tldr_5_lines": [
                {"index": i, "text": f"**速览{i}**：涨停 `77`｜原文「缩量企稳」", "evidence_refs": [f"ev:t:{i}"]}
                for i in range(1, 6)
            ],
            "market_compare_8": [
                {
                    "metric_key": "sh_close", "current": 3553.67, "previous": 3557.74,
                    "delta": -4.07, "unit": "点", "comparison_status": "comparable",
                    "missing_reason": None, "evidence_ref": f"ev:{trade_date}:MKT:sh_close",
                },
                {
                    "metric_key": "market_median_pct", "current": None, "previous": None,
                    "delta": None, "unit": "%", "comparison_status": "unavailable",
                    "missing_reason": "missing_previous_metric", "evidence_ref": f"ev:{trade_date}:MKT:median",
                },
            ],
            "three_powers": {
                "etf_rows": [
                    {"symbol": "510300.SH", "name": "华泰柏瑞300", "pct": 0.91, "amount_yi": 180.5,
                     "vol_ratio": 2.1, "tail30m_pct": 40.2},
                    {"symbol": "510310.SH", "name": "易方达300", "pct": 0.88, "amount_yi": 21.3,
                     "vol_ratio": 1.9, "tail30m_pct": 55.0},
                ]
            },
            "risk_red_list": {
                "high": [
                    {
                        "symbol": "000088", "name": "盐田港", "risk_types": ["临近解禁"],
                        "announcement": [{
                            "severity": "high", "event_time": "2026-12-25",
                            "raw_text": "2027-01-11解禁 原文：「占流通64.39%」",
                            "evidence_ref": f"ev:{trade_date}:000088:AR:1",
                        }],
                        "anomaly": [{
                            "severity": "medium", "event_time": trade_date,
                            "raw_text": "龙虎榜机构净卖出居前（原文：“异常波动”）",
                            "evidence_ref": f"ev:{trade_date}:000088:AN:1",
                        }],
                    }
                ],
                "high_count": 1,
            },
            "selected_dedup": {
                "breakout_and_lurk": [{
                    "symbol": "688239", "name": "航宇科技", "pool_tag": "breakout_and_lurk",
                    "primary_tag": "B突破", "close": 38.27, "pct_chg": 3.26,
                    "clean_status_text": "本次已检查项未触发", "evidence_refs": [f"ev:{trade_date}:B:1"],
                }],
                "inst_resonance": [{
                    "symbol": "300308", "name": "中际旭创", "pool_tag": "inst_resonance",
                    "primary_tag": "E.4", "close": 369.02, "pct_chg": None,
                    "clean_status_text": "本次已检查项未触发", "evidence_refs": [f"ev:{trade_date}:E4:1"],
                }],
                "trend_pullback": [{
                    "symbol": "688239", "name": "航宇科技", "pool_tag": "trend_pullback",
                    "primary_tag": "T.2", "close": 38.27, "pct_chg": 3.26,
                    "clean_status_text": "本次已检查项未触发", "evidence_refs": [f"ev:{trade_date}:T2:1"],
                }],
            },
            "watchlist_checkup": {"tier0_holdings_included": True, "secret": "V22A_PRIVATE_HOLDINGS_SENTINEL"},
        },
    }


def test_p1_1_daily_pure_v22a_brief_without_v20a_available(env: _Env):
    doc = _v22a_only_doc(TODAY)
    assert set(doc.keys()) == {"extract_version", "meta", "v22a_brief"}
    raw = _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    compact = TODAY.replace("-", "")
    (env.root / f"daily_brief_{compact}.md").write_text(
        f"# {TODAY} 盘后简报\n- 机构净买入 Top10 原件含路径 D:\\tsp_research\\daily_review\\x.md\n",
        encoding="utf-8",
    )
    r = env.client().get("/api/local-briefing/daily", params={"date": TODAY})
    assert r.status_code == 200
    b = r.json()
    assert b["status"] == "available", b
    assert b["reason_code"] == "ok" and b["date"] == TODAY and b["as_of"] == TODAY
    assert b["source_snapshot_hash"] == hashlib.sha256(raw).hexdigest()
    assert b["gap_days"] == 3
    assert len(b["summary_lines"]) == 5 and "速览1" in b["summary_lines"][0] and "「缩量企稳」" in b["summary_lines"][0]

    comp = b["previous_day_comparison"]
    assert len(comp) == 2 and all(set(row) == _F12_KEYS for row in comp)
    r0, r1 = comp
    assert r0["report_date"] == TODAY and r0["previous_trade_date"] == PREV and r0["as_of"] == TODAY
    assert r0["current_value"] == 3553.67 and r0["previous_value"] == 3557.74 and r0["delta"] == -4.07
    assert r0["source_ref"] == f"ev:{TODAY}:MKT:sh_close"
    assert r1["current_value"] is None and r1["previous_value"] is None and r1["delta"] is None

    assert b["etf_510300"] and b["etf_510300"]["symbol"] == "510300.SH" and b["etf_510300"]["pct_chg"] == 0.91
    assert b["etf_510310"] and b["etf_510310"]["symbol"] == "510310.SH" and b["etf_510310"]["pct_chg"] == 0.88

    ar, an = b["risk_announcement_regulatory"], b["risk_market_anomaly"]
    assert len(ar) == 1 and len(an) == 1
    assert "「占流通64.39%」" in ar[0]["trigger"] and ar[0]["severity"] == "high"
    assert "机构净卖出" in an[0]["trigger"] and "“异常波动”" in an[0]["trigger"]

    cands = b["selected_candidates"]
    assert [c["symbol"] for c in cands] == ["688239.SH", "300308.SZ"]  # 跨子池按 symbol 去重保序
    assert cands[1]["pct_chg"] is None and cands[0]["close"] == 38.27

    assert b["markdown"] and "机构净买入" in b["markdown"]
    assert "V22A_PRIVATE_HOLDINGS_SENTINEL" not in r.text
    assert b["tier0_holdings_included"] is False
    _assert_no_leak(r.text)


def test_p1_1_pure_v22a_source_as_of_mismatch_rejected(env: _Env):
    doc = _v22a_only_doc(TODAY)
    doc["v22a_brief"]["source_as_of"] = PREV
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "trade_date_mismatch"


def test_p1_2_redlist_default_date_scans_redlist_only_and_newer_than_daily(env: _Env, monkeypatch: pytest.MonkeyPatch):
    # 场景 A：目录仅有 redlist_*.json、完全无 daily_funnel_*.json，缺省 date 也能命中最新红榜日
    _write_redlist(env.root, PREV)
    prev_evening = datetime(2026, 12, 30, 20, 0, 0, tzinfo=SH_TZ)

    class _PrevDT(datetime):
        @classmethod
        def now(cls, tz=None):
            base = prev_evening if tz is None else prev_evening.astimezone(tz)
            return cls.fromtimestamp(base.timestamp()) if tz is None else cls.fromtimestamp(base.timestamp(), tz)

    with monkeypatch.context() as m:
        m.setattr(bridge, "datetime", _PrevDT)
        r_a = env.client().get("/api/local-briefing/redlist", params={"symbol": "600519"})
        ba = r_a.json()
        assert ba["redlist_status"] == "on_redlist" and ba["as_of"] == PREV and ba["redlist_stale"] is False

    # 场景 B：redlist 日期比 daily_funnel 更新 → 缺省 date 选最新 redlist 日（TODAY 而非 PREV）
    _write_funnel(env.root, PREV)  # 仅 PREV 的 daily_funnel（注意 PREV 比 TODAY 旧）
    _write_redlist(env.root, TODAY)
    b_only_prev_funnel = env.client().get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert b_only_prev_funnel["redlist_status"] == "on_redlist" and b_only_prev_funnel["as_of"] == TODAY

    # 场景 C（反向）：daily_funnel 更新于 redlist 时，仍按 redlist 最新交易日 PREV（缺省不误用 daily 日）
    _write_funnel(env.root, TODAY)
    (env.root / f"redlist_{TODAY.replace('-', '')}.json").unlink()
    b_c = env.client().get("/api/local-briefing/redlist", params={"symbol": "600519"}).json()
    assert b_c["as_of"] == PREV and b_c["redlist_stale"] is True and b_c["redlist_stale_reason"] == "cross_day_expired"


def test_p2_1_markdown_unsafe_and_oversize_fail_closed(env: _Env, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)  # 同时写入合法 JSON 与 daily_funnel_*.md
    compact = TODAY.replace("-", "")
    md_path = env.root / f"daily_funnel_{compact}.md"
    # 放一个可用 daily_brief 原件，验证主 md 超限时绝不静默回退冒充 available
    (env.root / f"daily_brief_{compact}.md").write_text("fallback brief", encoding="utf-8")
    c = env.client()

    md_path.write_bytes(b"#" * (bridge.MAX_FILE_BYTES + 1))
    b = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "file_too_large"

    md_path.write_bytes(b"# normal md")
    real_is_symlink = Path.is_symlink
    monkeypatch.setattr(
        Path, "is_symlink",
        lambda self: True if str(self) == str(md_path) else real_is_symlink(self),
    )
    b2 = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b2["status"] == "unavailable" and b2["reason_code"] == "unsafe_path"


def test_p2_2_not_on_redlist_requires_ok_data_status(env: _Env):
    c = env.client()
    for ds in ("unavailable", "stale", "error", "degraded", "OK"):
        _write_redlist(env.root, TODAY, data_status=ds)
        off = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "300750"}).json()
        assert off["redlist_status"] == "redlist_unavailable", ds
        assert off["redlist_version"] is None
    for ds in ("ok", "fresh", "ready"):
        _write_redlist(env.root, TODAY, data_status=ds)
        off = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "300750"}).json()
        assert off["redlist_status"] == "not_on_redlist" and off["data_status"] == ds


@pytest.mark.parametrize("hdr", [
    "briefing-root", "x-briefing-root", "local-briefing-path", "x-local-briefing-path",
    "briefing-path", "x-briefing-path", "local_briefing_path", "x_local_briefing_root",
])
def test_p2_3_normalized_forbidden_headers_422(env: _Env, hdr: str):
    c = env.client()
    for url in ("/api/local-briefing/status", "/api/local-briefing/daily", "/api/local-briefing/redlist?symbol=600519"):
        r = c.get(url, headers={hdr: r"D:\evil"})
        assert r.status_code == 422, (url, hdr)
        _assert_no_leak(r.text)


def test_p2_3_anchor_component_skipped_in_link_checks(env: _Env, monkeypatch: pytest.MonkeyPatch):
    _write_funnel(env.root)
    anchor_path = Path(Path(os.path.abspath(str(env.root))).anchor)
    seen: list[str] = []
    real_fn = bridge._has_link_or_junction

    def spy_has(comp: Path) -> bool:
        seen.append(str(comp))
        return real_fn(comp)

    monkeypatch.setattr(bridge, "_has_link_or_junction", spy_has)
    c = env.client()
    assert c.get("/api/local-briefing/status").status_code == 200
    assert c.get("/api/local-briefing/daily", params={"date": TODAY}).json()["status"] == "available"
    assert str(anchor_path) not in seen
    assert str(env.root) in seen  # 非 anchor 分量仍照常逐级检查
# ---------------------------------------------------------------------------
# R2 清零 Grok R1（2 P1 + 2 P2 + 5 P3）新增回归测试
# ---------------------------------------------------------------------------
def _asgi_get_sync(app, path: str, raw_headers: list[tuple[bytes, bytes]], peer: str = "127.0.0.1"):
    """直接以原始 ASGI headers 列表调用 app（可精确构造缺失/重复 Host 头，绕过客户端 Host 归一）。"""
    import asyncio

    async def _run():
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
            "method": "GET", "scheme": "http", "path": path, "raw_path": path.encode(),
            "query_string": b"", "root_path": "", "headers": raw_headers,
            "client": (peer, 50000), "server": ("127.0.0.1", 80),
        }
        messages = []
        received = False

        async def receive():
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": b"", "more_body": False}
            return {"type": "http.disconnect"}

        async def send(msg):
            messages.append(msg)

        await app(scope, receive, send)
        status = next(m["status"] for m in messages if m["type"] == "http.response.start")
        body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        return status, body

    return asyncio.run(_run())


@pytest.mark.parametrize("overrides", [
    {"data_status": _OMIT},
    {"data_status": None},
    {"data_status": ""},
    {"decision_cutoff": _OMIT},
    {"decision_cutoff": None},
    {"decision_cutoff": ""},
    {"decision_cutoff": "2026-12-31 15:00:00"},
    {"decision_cutoff": "2026-12-31T15:00:00+09:00"},
    {"query_snapshot_id": _OMIT},
    {"query_snapshot_id": None},
    {"query_snapshot_id": ""},
    {"query_snapshot_id": "has spaces invalid"},
])
def test_r2_p1_1_not_on_redlist_strict_same_source_fields(env: _Env, overrides: dict):
    _write_redlist(env.root, TODAY, **overrides)
    r = env.client().get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "300750"})
    assert r.status_code == 200
    b = r.json()
    assert b["redlist_status"] == "redlist_unavailable", overrides
    assert b["redlist_version"] is None and b["redlist_stale"] is False
    if "query_snapshot_id" in overrides and not overrides["query_snapshot_id"]:
        assert b["query_snapshot_id"] is None  # 严禁自造 qs_ 哈希回填
        # 同源字段缺 query_snapshot_id 时 on_redlist 也不得自造 qid
        on = env.client().get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "600519"}).json()
        assert on["query_snapshot_id"] is None


def test_r2_p1_1_not_on_redlist_uses_snapshot_original_qid_and_full_fields(env: _Env):
    _write_redlist(env.root, TODAY, query_snapshot_id="snap_qid_orig_99", data_status="fresh")
    b = env.client().get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "300750"}).json()
    assert b["redlist_status"] == "not_on_redlist"
    assert b["query_snapshot_id"] == "snap_qid_orig_99"
    assert b["decision_cutoff"] == f"{TODAY}T15:00:00+08:00"
    assert b["source_snapshot_hash"] == HASH_A and b["data_status"] == "fresh"


@pytest.mark.parametrize("bad_headers", [
    [(b"host", b"rebind.example.test")],
    [(b"host", b"192.168.1.99")],
    [(b"host", b"evil.example"), (b"host", b"127.0.0.1")],
    [(b"host", b"127.0.0.1"), (b"host", b"127.0.0.1")],  # 重复 Host
    [(b"host", b"")],                                    # 空 Host
    [(b"x-other", b"1")],                                # 缺失 Host
])
def test_r2_p1_2_host_header_checked_route_and_main_app(env: _Env, monkeypatch: pytest.MonkeyPatch, bad_headers):
    _write_funnel(env.root)
    monkeypatch.setattr(app_config.settings, "local_briefing_bridge_enabled", True, raising=False)
    monkeypatch.setattr(app_config.settings, "local_briefing_root", str(env.root), raising=False)
    monkeypatch.setattr(auth_service, "is_configured", lambda: False, raising=False)

    app = FastAPI()
    app.include_router(lb_api.router)
    for target in (app, __import__("app.main", fromlist=["app"]).app):
        st, body = _asgi_get_sync(target, "/api/local-briefing/status", bad_headers)
        assert st == 404, (target, bad_headers, st, body)
        _assert_no_leak(body.decode("utf-8", errors="replace"))

    # 合法回环 Host（含 localhost:port）正常放行
    for good in ([(b"host", b"127.0.0.1")], [(b"host", b"localhost:8080")], [(b"host", b"[::1]")]):
        # [::1] 是否被 _is_strict_loopback_host_header 放行取决于 _parse_ip；核心保证 127.0.0.1 / localhost 通
        st, _ = _asgi_get_sync(app, "/api/local-briefing/status", good)
        if good != [(b"host", b"[::1]")]:
            assert st == 200, (good, st)


def test_r2_p2_1_sanitize_text_paths_uris_traceback_hostnames_and_urls():
    cases = [
        "/srv/private/brief.json",
        "/workspace/private/brief.json",
        "/run/secrets/key",
        "/opt/internal/token.json",
        "file:///etc/passwd",
        "file://fileserver/share/private.md",
        "hostname=remote-box.internal",
        "host: remote-box.internal",
        "@remote-box",
    ]
    for c in cases:
        out = bridge.sanitize_text(c) or ""
        for needle in ("/srv/", "/workspace/", "/run/secrets", "/opt/internal", "file://", "etc/passwd", "remote-box"):
            assert needle not in out, (c, out)

    tb = (
        "前置中文\nTraceback (most recent call last):\n"
        '  File "D:\\app\\bridge.py", line 42, in load\n    return open(p)\n'
        "PermissionError: [Errno 13] 内部机密路径详情\n后续正常分析文字"
    )
    s_tb = bridge.sanitize_text(tb) or ""
    assert "Traceback" not in s_tb and 'File "' not in s_tb
    assert "bridge.py" not in s_tb and "内部机密路径详情" not in s_tb
    assert "前置中文" in s_tb and "后续正常分析文字" in s_tb
    # 单独一行 File "...", line N 也净化
    s_file = bridge.sanitize_text('见 File "/srv/app/x.py", line 9, in run 这里') or ""
    assert 'File "' not in s_file and "/srv/app" not in s_file

    # 合法 http(s) URL 完整原样保留
    for u in ("https://example.com/a/b", "http://example.org/x/y?z=1&k=2", "https://example.com/home/page"):
        txt = f"原文链接 {u} 保留"
        out = bridge.sanitize_text(txt)
        assert out == txt, (txt, out)

    # 日常比值与中文短语不误伤
    safe_txt = "上涨/下跌比 1/2，成交额 2026/12/31 口径"
    assert bridge.sanitize_text(safe_txt) == safe_txt


def test_r2_p2_1_daily_end_to_end_no_new_leaks(env: _Env):
    doc = _funnel_doc()
    doc["v20a"]["risk_index"][0]["trigger"] = (
        "风险来源 /srv/private/brief.json 与 file:///etc/passwd，hostname=remote-box.internal，参考 https://example.com/a/b\n"
        "Traceback (most recent call last):\n  File \"/workspace/secret/a.py\", line 3\nRuntimeError: /run/secrets/key"
    )
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    r = env.client().get("/api/local-briefing/daily", params={"date": TODAY})
    assert r.status_code == 200
    trig = r.json()["risk_announcement_regulatory"][0]["trigger"]
    assert "https://example.com/a/b" in trig
    assert "Traceback" not in trig and 'File "' not in trig and "remote-box" not in trig and "file://" not in trig
    _assert_no_leak(trig)


def test_r2_p2_2_main_app_front_off_gate_404_zero_auth_and_pure_memory(monkeypatch: pytest.MonkeyPatch):
    import app.main as main_mod

    monkeypatch.setattr(app_config.settings, "local_briefing_bridge_enabled", False, raising=False)
    monkeypatch.setattr(app_config.settings, "local_briefing_root", "unused-nonempty-config", raising=False)
    calls = {"n": 0}

    def counting_cfg() -> bool:
        calls["n"] += 1
        return True  # 模拟已配置鉴权；若前置 OFF 门未生效则会走到 401 而非 404

    monkeypatch.setattr(auth_service, "is_configured", counting_cfg, raising=False)
    for peer in ("127.0.0.1", "203.0.113.10"):
        c = TestClient(main_mod.app, base_url="http://127.0.0.1", client=(peer, 50000), raise_server_exceptions=False)
        for path in ("/api/local-briefing", "/api/local-briefing/status", "/api/local-briefing/daily", "/api/local-briefing/redlist"):
            r = c.get(path)
            assert r.status_code == 404, (peer, path, r.status_code, r.text)
            assert r.json() == {"detail": "Not Found"}
            _assert_no_leak(r.text)
    assert calls["n"] == 0  # 已配置鉴权场景下 is_configured 0 调用（纯内存 OFF 在最前）

    # 未配置鉴权公网场景同样最前置 404
    monkeypatch.setattr(auth_service, "is_configured", lambda: False, raising=False)
    for peer in ("127.0.0.1", "203.0.113.10"):
        c2 = TestClient(main_mod.app, base_url="http://127.0.0.1", client=(peer, 50000), raise_server_exceptions=False)
        assert c2.get("/api/local-briefing/status").status_code == 404


@pytest.mark.parametrize("raw,expected_rc", [
    (b'{"meta":{"trade_date":"2026-12-31"},"v20a": BROKEN', "json_invalid"),
    (b'{"foo": 1}', "schema_invalid"),
    (b'[1, 2, 3]', "schema_invalid"),
])
def test_r2_p3_1_status_validates_latest_json_consistent_with_daily(env: _Env, raw: bytes, expected_rc: str):
    (env.root / f"daily_funnel_{TODAY.replace('-', '')}.json").write_bytes(raw)
    c = env.client()
    st = c.get("/api/local-briefing/status").json()
    assert st["status"] == "unavailable" and st["reason_code"] == expected_rc
    d = c.get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert d["status"] == "unavailable" and d["reason_code"] == expected_rc


@pytest.mark.parametrize("mut,expected_rc", [
    (lambda d: d["meta"].update({"trade_date": 20261231}), "schema_invalid"),
    (lambda d: d["v20a"].update({"as_of": {"bad": 1}}), "schema_invalid"),
    (lambda d: d["v20a"].update({"as_of": "2026-02-31"}), "schema_invalid"),
    (lambda d: d["v20a"].update({"as_of": "2026/12/31"}), "schema_invalid"),
    (lambda d: d["v20a"].update({"as_of": PREV}), "trade_date_mismatch"),
    (lambda d: (d["meta"].pop("trade_date"), d["v20a"].pop("as_of"), d["v22a_brief"].pop("source_as_of")), "schema_invalid"),
])
def test_r2_p3_2_daily_internal_dates_strict(env: _Env, mut, expected_rc: str):
    doc = _funnel_doc()
    mut(doc)
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == expected_rc, b


def test_r2_p3_2_missing_meta_date_still_ok_when_v20a_as_of_valid_and_v22a_int_type(env: _Env):
    doc = _funnel_doc()
    doc["meta"].pop("trade_date")
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc)
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "available"

    doc2 = _v22a_only_doc()
    doc2["v22a_brief"]["source_as_of"] = 20261231  # int 类型必须 schema_invalid
    _write_json(env.root, f"daily_funnel_{TODAY.replace('-', '')}.json", doc2)
    b2 = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b2["status"] == "unavailable" and b2["reason_code"] == "schema_invalid"


def test_r2_p3_3_lone_surrogate_main_app_200_unavailable_schema_invalid(monkeypatch: pytest.MonkeyPatch):
    import tempfile

    import app.main as main_mod

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        raw_json = b'{"meta":{"trade_date":"2026-12-31"},"v20a":{"as_of":"2026-12-31","summary_lines":["ok","\\ud800"]}}'
        (root / f"daily_funnel_{TODAY.replace('-', '')}.json").write_bytes(raw_json)
        monkeypatch.setattr(app_config.settings, "local_briefing_bridge_enabled", True, raising=False)
        monkeypatch.setattr(app_config.settings, "local_briefing_root", str(root), raising=False)
        monkeypatch.setattr(auth_service, "is_configured", lambda: False, raising=False)
        c = TestClient(main_mod.app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000), raise_server_exceptions=False)
        r = c.get("/api/local-briefing/daily", params={"date": TODAY})
        assert r.status_code == 200, (r.status_code, r.text[:200])
        b = r.json()
        assert b["status"] == "unavailable" and b["reason_code"] == "schema_invalid"
        _assert_no_leak(r.text)

        # key 中孤立代理项也拦下；redlist 同样 200 优雅降级
        (root / f"daily_funnel_{TODAY.replace('-', '')}.json").write_bytes(
            b'{"meta":{"trade_date":"2026-12-31"},"v20a":{"as_of":"2026-12-31","\\ud800":"x"}}'
        )
        r2 = c.get("/api/local-briefing/daily", params={"date": TODAY})
        assert r2.status_code == 200 and r2.json()["status"] == "unavailable" and r2.json()["reason_code"] == "schema_invalid"

        with open(root / f"redlist_{TODAY.replace('-', '')}.json", "wb") as fh:
            fh.write(b'{"as_of":"2026-12-31","redlist_version":"v1","symbols":[],"decision_cutoff":"\\ud800"}')
        r3 = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "600519"})
        assert r3.status_code == 200 and r3.json()["redlist_status"] == "redlist_unavailable"


def test_r2_p3_4_reparse_point_attr_fallback_without_is_junction(env: _Env, monkeypatch: pytest.MonkeyPatch):
    from types import SimpleNamespace

    _write_funnel(env.root)
    target = env.root / f"daily_funnel_{TODAY.replace('-', '')}.json"
    real_lstat = bridge.os.lstat
    # 跨平台确定性模拟：去掉 is_junction（置 None），且 is_symlink 返回 False，仅由 st_file_attributes 识别
    monkeypatch.setattr(Path, "is_symlink", lambda self: False)
    monkeypatch.setattr(Path, "is_junction", None, raising=False)

    def fake_lstat(p):
        if str(p) == str(target):
            return SimpleNamespace(st_file_attributes=0x400)
        return real_lstat(p)  # 非目标路径原样返回真实 stat_result（避免破坏依赖 st_mode 的其他调用）

    monkeypatch.setattr(bridge.os, "lstat", fake_lstat)
    assert bridge._has_link_or_junction(target) is True
    b = env.client().get("/api/local-briefing/daily", params={"date": TODAY}).json()
    assert b["status"] == "unavailable" and b["reason_code"] == "unsafe_path"
    # 不存在路径 FileNotFoundError → False（留给后续报 file_missing）
    assert bridge._has_link_or_junction(env.root / "missing.json") is False


def test_r2_p3_5_all_strict_models_frozen_and_extra_forbid():
    models = (
        bridge.StatusResponse, bridge.DailyResponse, bridge.RedlistResponse,
        bridge.ComparisonItem, bridge.EtfQuote, bridge.RiskItem, bridge.CandidateItem,
        bridge.StatusQuery, bridge.DailyQuery, bridge.RedlistQuery, bridge.RedlistSnapshotFile,
    )
    for m in models:
        assert m.model_config.get("frozen") is True and m.model_config.get("extra") == "forbid"
    c = bridge.ComparisonItem(metric_key="sh_close")
    with pytest.raises(ValidationError):
        c.metric_key = "other"
    s = bridge.StatusResponse(
        status="unavailable", available_dates=[], latest_date=None, as_of=None,
        checked_at="2026-12-31T20:30:00+08:00", query_snapshot_id=None,
        source_snapshot_hash=None, reason_code="ok",
    )
    with pytest.raises(ValidationError):
        s.status = "available"
# ---------------------------------------------------------------------------
# R3 清零 Grok R2 最后 2 项 P3
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("raw,expected,forbidden", [
    ("path:/srv/private/x.json", "path:[redacted_path]", ("/srv", "private")),
    ("root:/home/u/a.json", "root:[redacted_path]", ("/home", "a.json")),
    ("/home/用户/私密/brief.json", "[redacted_path]", ("/home", "私密")),
    ("/home/u/my file.json", "[redacted_path]", ("/home", "file.json")),
])
def test_r3_p3_1_posix_path_4_groups_sanitized(raw: str, expected: str, forbidden: tuple[str, ...]):
    out = bridge.sanitize_text(raw)
    assert out == expected, (raw, out)
    for needle in forbidden:
        assert needle not in (out or "")


def test_r3_p3_1_url_hostname_sanitized_but_public_url_kept():
    assert bridge._LOCAL_HOSTNAMES, "测试环境应能取得本机主机名"
    host = bridge._LOCAL_HOSTNAMES[0]
    u_local = f"http://{host}:8000/api/x"
    out = bridge.sanitize_text(u_local) or ""
    assert host not in out.lower() and "[redacted_host]" in out and ":8000/api/x" in out
    # 内嵌在文本中的含本机名 URL 同样净化主机名
    out2 = bridge.sanitize_text(f"访问 http://{host.upper()}:8000/api/x 获取") or ""
    assert host not in out2.lower()
    # 公网 URL 原样保留
    assert bridge.sanitize_text("详见 https://example.com/a/b 结束") == "详见 https://example.com/a/b 结束"


def test_r3_p3_2_surrogate_non_display_fields_mutation_sensitive(env: _Env):
    # meta.trade_date 前 10 位合法但尾部带 \ud800 且不作展示/输出 → 唯一由 load_bounded_json 字符串扫描拦截
    doc = _funnel_doc()
    doc["meta"]["trade_date"] = "2026-12-31\ud800"
    raw = json.dumps(doc, ensure_ascii=True).encode("ascii")
    assert b"\\ud800" in raw
    (env.root / f"daily_funnel_{TODAY.replace('-', '')}.json").write_bytes(raw)
    c = env.client()
    r = c.get("/api/local-briefing/daily", params={"date": TODAY})
    assert r.status_code == 200
    b = r.json()
    assert b["status"] == "unavailable" and b["reason_code"] == "schema_invalid", b

    # redlist_version 带孤立代理项 → 200 redlist_unavailable
    snap_raw = json.dumps({
        "as_of": TODAY, "redlist_version": "v1\ud800", "source_snapshot_hash": HASH_A,
        "symbols": ["600519"], "decision_cutoff": f"{TODAY}T15:00:00+08:00",
        "query_snapshot_id": "qs_r3_test", "data_status": "ok",
    }, ensure_ascii=True).encode("ascii")
    (env.root / f"redlist_{TODAY.replace('-', '')}.json").write_bytes(snap_raw)
    rr = c.get("/api/local-briefing/redlist", params={"date": TODAY, "symbol": "600519"})
    assert rr.status_code == 200 and rr.json()["redlist_status"] == "redlist_unavailable"
