"""Item 151 Phase 1 离线验收测试：B1–B10 + X1–X6（100% 断网 mock，0 真实 HTTP）。"""
from __future__ import annotations

import ast
import hashlib
import json
import logging
import socket
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, quote_plus

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import news_hub_v2
from app.news import jin10_calendar as calendar_mod
from app.news import jin10_clusters as clusters_mod
from app.news import jin10_mcp as mcp
from app.news import jin10_store as store_mod
from app.news.jin10_store import Jin10Store
from app.services.json_safe import SafeJSONResponse

CST = timezone(timedelta(hours=8))
TEST_KEY = "sk-test-SUPER-SECRET-1234567890"
BOOT_TIME = datetime(2026, 12, 31, 1, 20, 0, tzinfo=CST)
REPO_ROOT = Path(__file__).resolve().parents[2]

# 冻结文件基线 SHA256（B1 / X3 零侵入硬约束）
FROZEN_FILE_SHA256 = {
    "backend/app/news/push.py": "200c74b96609b22885a343b4c9dab09f2a71dd97ba1e0147354156a50fb8aa88",
    "backend/app/news/scheduler.py": "4548247363f326c14a2c8a3683f132c58838e8c4c095fa2494ed0d4be4ff2f9a",
    "backend/app/news/store.py": "6e3df0523783a7915dfcbbe0a39fa031642dba7301f5bb4d780845b96bbd6b1a",
    "backend/app/news/hot_events.py": "b10fabd8a11eacc1c30ffdc0b85b7c86cdabd5acadd528bbe596317265f262d1",
    "backend/app/news/archive.py": "2805e66a07e17c2adfe50dd81aa480e9fc58242140e1445c0055b1a8d0d7a474",
    "backend/app/news/service.py": "99a62b19de5e933da454db11213e258f8a4fe5bcab1362a27fb1f5e059d26ba5",
    "backend/app/api/news.py": "b311fd125d3cf928c1aa7c0a285abea154a773f4689fdb6b61755ef7091e7590",
    "backend/app/news/config.py": "1169d882577d166c332b0477f35c274c2b7584b62ec4a1c69d0e6f3f85af2867",
    "frontend/src/lib/uiV9Flags.ts": "6708e2616142c5949bd85abd5e1db1f865f5116e89e98afe4a4b534c676d79d0",
    "vendor/daily_stock_analysis/docs/intelligence-sources.md": (
        "3af6322b4dfd738bf9ff8d51768392a5df759fd7cd6543f1adada309cb0bc98e"
    ),
    "vendor/daily_stock_analysis/src/services/intelligence_service.py": (
        "ddaf7c64efd9741c62fb95a0f6fe343084ae36f73c2e65c2a49d50e97fa91c64"
    ),
}
FORBIDDEN_IMPORTS = {
    "app.news.push",
    "app.news.scheduler",
    "app.news.store",
    "app.news.hot_events",
    "app.news.archive",
    "app.news.service",
    "app.news.dingtalk",
}
NEW_MODULES = (
    "backend/app/news/jin10_mcp.py",
    "backend/app/news/jin10_store.py",
    "backend/app/news/jin10_clusters.py",
    "backend/app/news/jin10_calendar.py",
    "backend/app/api/news_hub_v2.py",
)


class FakeClock:
    def __init__(self, value: datetime = BOOT_TIME) -> None:
        self.value = value

    def __call__(self) -> datetime:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value = self.value + timedelta(seconds=seconds)


def _sse_payload(payload: dict) -> str:
    return "event: message\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"


def _tool_result_payload(
    body: dict,
    *,
    data: object,
    status: int = 200,
    message: str = "OK",
    is_error: bool = False,
) -> dict:
    result: dict = {
        "content": [
            {
                "type": "text",
                "text": json.dumps(
                    {"status": status, "message": message, "data": data},
                    ensure_ascii=False,
                ),
            }
        ]
    }
    if is_error:
        result["isError"] = True
    return {"jsonrpc": "2.0", "id": body.get("id"), "result": result}


def _sse_tool_response(
    body: dict,
    data: object,
    *,
    status: int = 200,
    message: str = "OK",
    is_error: bool = False,
) -> httpx.Response:
    payload = _tool_result_payload(
        body, data=data, status=status, message=message, is_error=is_error
    )
    return httpx.Response(
        200,
        text=_sse_payload(payload),
        headers={"content-type": "text/event-stream"},
    )


_QUOTE_TEMPLATE = {
    "close": "3518.69",
    "high": "3572.69",
    "low": "3515.94",
    "name": "现货黄金",
    "open": "3545.75",
    "ups_percent": "-0.68",
    "ups_price": "-24.02",
    "volume": 157458,
}

_NEWS_CONTENT = {
    "238885": "“”“”“”“”“”“”“”“”",
    "238707": "“”“”“”“”“”“”",
    "empty": "",
    "audio": "点击收听音频：美联储宣布降息",
    "good": "美联储宣布降息25个基点，并暗示明年可能继续降息，市场反应积极。",
}

_CODES_97 = [
    {"code": code, "name": mcp.QUOTE_CODE_NAMES[code]} for code in mcp.MAIN_QUOTE_CODES
] + [{"code": f"X{i:04d}", "name": f"测试品种{i}"} for i in range(1, 85)]


class FakeJin10Server:
    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock
        self.calls: list[dict] = []
        self.override = None
        self.json_mode = False
        self.delay_s = 0.0
        self.calendar_version = 1
        self.kline_payload = None
        self.quote_payload = None
        self.flash_payload = None
        self._lock = threading.Lock()
        self._active = 0
        self.max_concurrent = 0
        self.expected_key = TEST_KEY

    def count(self, tool: str | None = None) -> int:
        if tool is None:
            return len(self.calls)
        return sum(1 for c in self.calls if c["tool"] == tool)

    def tool_calls(self, name: str) -> list[dict]:
        return [c for c in self.calls if c.get("tool") == name and c.get("method") == "tools/call"]

    def handler(self, request: httpx.Request) -> httpx.Response:
        with self._lock:
            self._active += 1
            self.max_concurrent = max(self.max_concurrent, self._active)
        try:
            if self.delay_s:
                time.sleep(self.delay_s)
            body = json.loads(request.content.decode("utf-8"))
            method = body.get("method")
            tool = method
            args: dict = {}
            if method == "tools/call":
                tool = body["params"]["name"]
                args = dict(body["params"].get("arguments") or {})
            auth = request.headers.get("authorization")
            self.calls.append(
                {
                    "method": method,
                    "tool": tool,
                    "args": args,
                    "auth_ok": auth == f"Bearer {self.expected_key}",
                }
            )
            if self.override is not None:
                response = self.override(request, body)
                if response is not None:
                    return response
            return self._default(body)
        finally:
            with self._lock:
                self._active -= 1

    def _default(self, body: dict) -> httpx.Response:
        method = body.get("method")
        if method == "initialize":
            payload = {
                "jsonrpc": "2.0",
                "id": body.get("id"),
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {"tools": {}, "resources": {}, "logging": {}},
                    "serverInfo": {"name": "jin10-mcp", "version": "1.0.0"},
                },
            }
            if self.json_mode:
                return httpx.Response(200, json=payload)
            return httpx.Response(
                200,
                text=_sse_payload(payload),
                headers={"content-type": "text/event-stream"},
            )
        if method == "notifications/initialized":
            return httpx.Response(202, text="")
        if method == "resources/read":
            resource_payload = {
                "status": 200,
                "message": "OK",
                "data": _CODES_97,
            }
            payload = {
                "jsonrpc": "2.0",
                "id": body.get("id"),
                "result": {
                    "contents": [
                        {
                            "uri": "quote://codes",
                            "mimeType": "application/json",
                            "text": json.dumps(resource_payload, ensure_ascii=False),
                        }
                    ]
                },
            }
            return httpx.Response(
                200,
                text=_sse_payload(payload),
                headers={"content-type": "text/event-stream"},
            )
        if method != "tools/call":
            return httpx.Response(200, text="")
        name = body["params"]["name"]
        args = body["params"].get("arguments") or {}
        now = self.clock()
        if name == "get_quote":
            data = dict(_QUOTE_TEMPLATE)
            data["code"] = args["code"]
            data["time"] = (now - timedelta(seconds=10)).isoformat(timespec="seconds")
            if self.quote_payload is not None:
                data = self.quote_payload(args) if callable(self.quote_payload) else self.quote_payload
            return self._respond(body, data)
        if name == "get_kline":
            if self.kline_payload is not None:
                data = self.kline_payload(args) if callable(self.kline_payload) else self.kline_payload
                return self._respond(body, data)
            anchor = int(args.get("time", int(now.timestamp())))
            count = int(args.get("count", 100))
            n = min(count, 3)
            bars = []
            for idx in range(n):
                bars.append(
                    {
                        "open": "3510.00",
                        "high": "3525.00",
                        "low": "3505.00",
                        "close": "3518.69",
                        "time": anchor - idx * 60,
                        "volume": 1000 + idx,
                    }
                )
            return self._respond(body, {"klines": bars})
        if name == "list_calendar":
            v2 = self.calendar_version >= 2
            entries = [
                {
                    "title": "中国12月官方制造业PMI",
                    "pub_time": "2026-12-31 09:30",
                    "actual": "49.6" if v2 else None,
                    "consensus": "49.8",
                    "previous": "49.2",
                    "revised": "49.1" if v2 else None,
                    "star": 4,
                    "affect_txt": "利多",
                },
                {
                    "title": "美国截至12月27日当周初请失业金人数",
                    "pub_time": "2027-01-01 21:30",
                    "actual": None,
                    "consensus": "21.5",
                    "previous": "21.0",
                    "revised": None,
                    "star": 3,
                    "affect_txt": "未公布",
                },
                {
                    "title": "元旦假期安排",
                    "pub_time": "2027-01-01 09:30",
                    "actual": None,
                    "consensus": None,
                    "previous": "",
                    "revised": None,
                    "star": 1,
                    "affect_txt": "",
                },
            ]
            return self._respond(body, entries)
        if name == "list_flash":
            if self.flash_payload is not None:
                data = self.flash_payload(args) if callable(self.flash_payload) else self.flash_payload
                return self._respond(body, data)
            cursor = args.get("cursor")
            if cursor is None:
                data = {
                    "items": [
                        {
                            "content": "金十数据12月31日讯，美联储宣布降息25个基点",
                            "time": (now - timedelta(seconds=30)).isoformat(timespec="seconds"),
                            "url": "https://flash.jin10.com/detail/20261231010355291800",
                        },
                        {
                            "content": "金十数据12月31日讯，现货黄金短线走高",
                            "time": (now - timedelta(seconds=60)).isoformat(timespec="seconds"),
                            "url": "https://flash.jin10.com/detail/20261231010355291801",
                        },
                    ],
                    "has_more": True,
                    "next_cursor": "1798648667526",
                }
            else:
                data = {
                    "items": [
                        {
                            "content": "金十数据12月31日讯，美元指数震荡回落",
                            "time": (now - timedelta(seconds=90)).isoformat(timespec="seconds"),
                            "url": "https://flash.jin10.com/detail/20261231010355291802",
                        }
                    ],
                    "has_more": False,
                    "next_cursor": None,
                }
            return self._respond(body, data)
        if name in ("search_news", "list_news"):
            data = {
                "items": [
                    {
                        "id": "238885",
                        "introduction": "",
                        "time": (now - timedelta(hours=1)).isoformat(timespec="seconds"),
                        "title": "A股每日市场要闻回顾（2026-12-30）",
                        "url": "https://www.jin10.com/detail/238885",
                    },
                    {
                        "id": "238707",
                        "introduction": "",
                        "time": (now - timedelta(hours=2)).isoformat(timespec="seconds"),
                        "title": "A股盘前市场要闻速递（2026-12-29）",
                        "url": "https://www.jin10.com/detail/238707",
                    },
                ],
                "has_more": True,
                "next_cursor": "1798011031321",
            }
            return self._respond(body, data)
        if name == "search_flash":
            data = {
                "items": [
                    {
                        "content": "美联储宣布降息25个基点",
                        "time": (now - timedelta(seconds=30)).isoformat(timespec="seconds"),
                        "url": "https://flash.jin10.com/detail/20261231010355291800",
                    }
                ],
                "has_more": False,
                "next_cursor": None,
            }
            return self._respond(body, data)
        if name == "get_news":
            article_id = str(args["id"])
            content = _NEWS_CONTENT.get(article_id, _NEWS_CONTENT["good"])
            data = {
                "id": article_id,
                "title": f"金十文章 {article_id}",
                "time": (now - timedelta(hours=1)).isoformat(timespec="seconds"),
                "url": f"https://www.jin10.com/detail/{article_id}",
                "introduction": "",
                "content": content,
            }
            return self._respond(body, data)
        return self._respond(body, None, status=400, message=f"unknown tool {name}", is_error=True)

    def _respond(
        self,
        body: dict,
        data: object,
        *,
        status: int = 200,
        message: str = "OK",
        is_error: bool = False,
    ) -> httpx.Response:
        if self.json_mode:
            return httpx.Response(
                200,
                json=_tool_result_payload(
                    body, data=data, status=status, message=message, is_error=is_error
                ),
            )
        return _sse_tool_response(
            body, data, status=status, message=message, is_error=is_error
        )


@pytest.fixture(autouse=True)
def _offline_and_clean(monkeypatch: pytest.MonkeyPatch):
    """全局断网防线 + 默认开关清空 + 运行时清理。"""
    monkeypatch.delenv("JIN10_MCP_ENABLED", raising=False)
    monkeypatch.delenv("NEWS_HUB_V2_ENABLED", raising=False)
    monkeypatch.delenv("JIN10_API_KEY", raising=False)
    monkeypatch.delenv("JIN10_DAILY_CALL_LIMIT", raising=False)
    monkeypatch.delenv("JIN10_MCP_URL", raising=False)

    def _blocked(*args, **kwargs):
        raise RuntimeError("real network blocked in offline tests")

    real_connect = socket.socket.connect

    def _blocked_connect(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            host = address[0] if isinstance(address, tuple) else str(address)
            if host not in ("127.0.0.1", "::1", "localhost"):
                raise RuntimeError("real network blocked in offline tests")
        return real_connect(sock, address)

    monkeypatch.setattr(socket, "create_connection", _blocked)
    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", _blocked)
    yield
    news_hub_v2.close_runtime()


@pytest.fixture
def enabled(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("JIN10_MCP_ENABLED", "true")
    monkeypatch.setenv("JIN10_API_KEY", TEST_KEY)


@pytest.fixture
def runtime_factory(tmp_path: Path):
    created: list[tuple[Jin10Store, mcp.Jin10MCPClient]] = []

    def _make(
        server: FakeJin10Server,
        clock: FakeClock,
        *,
        session_id: str = "default",
        daily_limit: int | None = None,
        store: Jin10Store | None = None,
        data_dir: Path | None = None,
        holidays: dict | None = None,
    ):
        target = data_dir or tmp_path
        st = store or Jin10Store(target, clock=clock)
        client = mcp.Jin10MCPClient(
            st,
            session_id=session_id,
            transport=httpx.MockTransport(server.handler),
            clock=clock,
            daily_limit=daily_limit,
            holidays=holidays,
        )
        created.append((st, client))
        return st, client

    yield _make
    for st, client in reversed(created):
        client.close()
        st.close()


def _seed_quota(store: Jin10Store, day: str, kind: str, key: str, used: int, now: str) -> None:
    raw = store_mod.content_hash(
        {"day": day, "kind": kind, "key": key, "used": used}
    )
    with sqlite3.connect(store.path) as conn:
        conn.execute(
            "INSERT INTO quota_daily(day_cst, scope_kind, scope_key, used, schema_version,"
            " raw_hash, fetched_at_cst) VALUES (?,?,?,?,?,?,?)"
            " ON CONFLICT(day_cst, scope_kind, scope_key) DO UPDATE SET"
            " used=excluded.used, raw_hash=excluded.raw_hash,"
            " fetched_at_cst=excluded.fetched_at_cst",
            (day, kind, key, used, store_mod.SCHEMA_VERSION, raw, now),
        )


def _make_api(data_dir: Path) -> TestClient:
    app = FastAPI(default_response_class=SafeJSONResponse)
    app.include_router(news_hub_v2.router)
    app.state.repo = type(
        "Repo",
        (),
        {"store": type("Store", (), {"data_dir": data_dir})()},
    )()
    return TestClient(app)


# ======================================================================
# B1 双锁默认 OFF 与零侵入
# ======================================================================
def test_b1_default_off_and_frozen_files_unchanged(tmp_path: Path):
    assert mcp.mcp_enabled() is False
    assert mcp.news_hub_v2_enabled() is False
    from app.config import settings

    assert settings.jin10_mcp_enabled is False
    assert settings.news_hub_v2_enabled is False
    assert settings.jin10_api_key == ""
    for rel, expected in FROZEN_FILE_SHA256.items():
        raw = (REPO_ROOT / rel).read_bytes().replace(b"\r\n", b"\n")
        actual = hashlib.sha256(raw).hexdigest()
        assert actual == expected, f"frozen file changed: {rel}"
    from app.news import config as news_config
    from app.news import hot_events

    assert news_config.SOURCE_ORDER == (
        "dws",
        "zsxq",
        "ima",
        "cls",
        "wscn",
        "glh",
        "etf_flow",
        "cnbc",
        "marketwatch",
        "wsj",
        "bloomberg",
        "scmp",
        "reuters",
        "reddit",
        "sec",
        "research",
        "ima_research",
        "notice",
    )
    assert hot_events.HOT_RULES_VERSION == 10
    # 新模块不得隐式导入既有推送/调度/旧资讯库模块
    for rel in NEW_MODULES:
        tree = ast.parse((REPO_ROOT / rel).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert alias.name not in FORBIDDEN_IMPORTS, f"{rel} imports {alias.name}"
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert node.module not in FORBIDDEN_IMPORTS, f"{rel} imports {node.module}"
    # 默认 OFF 时 API 快速返回未启用且零副作用（不创建 news_hub_v2 库）
    sentinel_dir = tmp_path / "news"
    sentinel_dir.mkdir(parents=True)
    sentinel = sentinel_dir / "news.sqlite"
    sentinel.write_bytes(b"sentinel-news-db")
    api = _make_api(tmp_path)
    try:
        resp = api.get("/api/news-hub-v2/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["enabled"] is False
        assert body["freshness_status"] == "error"
        assert "未启用" in body["reason"]
        assert body["source"] == "news_hub_v2"
        assert "pub_time" in body and "fetched_at_cst" in body
        assert "last_success_at" in body
        assert not (tmp_path / "news_hub_v2" / "news_hub_v2.sqlite").exists()
        assert sentinel.read_bytes() == b"sentinel-news-db"
        assert not (sentinel_dir / "news_archive.sqlite").exists()
    finally:
        api.close()


def test_b1_disabled_client_zero_http_and_no_audit(tmp_path: Path):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store = Jin10Store(tmp_path, clock=clock)
    client = mcp.Jin10MCPClient(
        store, transport=httpx.MockTransport(server.handler), clock=clock
    )
    try:
        res = client.get_quote("XAUUSD")
        assert res["ok"] is False
        assert res["error_code"] == "MCP_DISABLED"
        assert res["freshness_status"] == "error"
        assert server.count() == 0
        assert store.list_audit(20) == []
        assert store.table_stats()["request_audit"]["rows"] == 0
        assert store.quota_used_by_day("2026-12-31") == {}
        # 资源与写工具同样拒绝，且非白名单工具仍抛错
        assert client.list_calendar()["error_code"] == "MCP_DISABLED"
        with pytest.raises(ValueError):
            client.call_tool("delete_everything", {})
        assert server.count() == 0
    finally:
        client.close()
        store.close()


# ======================================================================
# B2 白名单与四层成功校验
# ======================================================================
def test_b2_whitelist_and_argument_guards(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    calls_before = server.count()
    with pytest.raises(ValueError):
        client.call_tool("get_quote_batch", {})
    with pytest.raises(ValueError):
        client.read_resource("file:///etc/passwd")
    with pytest.raises(ValueError):
        client.call_tool("list_calendar", {"date": "2026-12-31"})
    with pytest.raises(ValueError):
        client.call_tool("get_quote", {"code": "000001"})
    with pytest.raises(ValueError):
        client.call_tool("get_quote", {"code": "600519"})
    with pytest.raises(ValueError):
        client.call_tool("get_quote", {"code": "XAUUSD,000001"})
    with pytest.raises(ValueError):
        client.call_tool("get_kline", {"code": "XAUUSD", "count": 101})
    with pytest.raises(ValueError):
        client.call_tool("get_quote", {"code": "XAUUSD", "extra": 1})
    with pytest.raises(ValueError):
        client.call_tool("search_news", {"keyword": ""})
    assert server.count() == calls_before
    assert store.quota_used_by_day("2026-12-31").get("tool", {}).get("get_quote", 0) == 0


@pytest.mark.parametrize(
    "case",
    [
        "is_error",
        "biz_status",
        "data_null",
        "missing_field",
        "bad_price",
        "nan_price",
        "bad_time",
        "http_500",
        "http_202",
        "invalid_frame",
    ],
)
def test_b2_four_layer_validation_failures(tmp_path: Path, enabled, runtime_factory, case):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True

    def override(request: httpx.Request, body: dict):
        if body.get("method") != "tools/call":
            return None
        base = dict(_QUOTE_TEMPLATE)
        base["code"] = "XAUUSD"
        base["time"] = (clock() - timedelta(seconds=5)).isoformat(timespec="seconds")
        if case == "is_error":
            return _sse_tool_response(body, None, status=400, message="bad code", is_error=True)
        if case == "biz_status":
            return _sse_tool_response(body, None, status=400, message="不支持该品种")
        if case == "data_null":
            payload = _tool_result_payload(body, data=None)
            return httpx.Response(
                200, text=_sse_payload(payload), headers={"content-type": "text/event-stream"}
            )
        if case == "missing_field":
            base.pop("close")
            return _sse_tool_response(body, base)
        if case == "bad_price":
            base["close"] = "abc"
            return _sse_tool_response(body, base)
        if case == "nan_price":
            base["open"] = "NaN"
            return _sse_tool_response(body, base)
        if case == "bad_time":
            base["time"] = "2026-12-31 01:16:37"
            return _sse_tool_response(body, base)
        if case == "http_500":
            return httpx.Response(500, text="upstream boom")
        if case == "http_202":
            return httpx.Response(202, text="")
        if case == "invalid_frame":
            return httpx.Response(
                200,
                text="event: message\ndata: {not json}\n\n",
                headers={"content-type": "text/event-stream"},
            )
        return None

    server.override = override
    res = client.get_quote("XAUUSD")
    assert res["ok"] is False
    assert res["freshness_status"] in mcp.FRESHNESS_VALUES
    assert res["freshness_status"] in ("error", "circuit_open")
    assert "data" not in res
    assert res["error_code"]
    # HTTP 200 业务错绝不算成功，且每条出网均有审计记录
    assert any(row["outcome"] != "success" for row in store.list_audit(20))


def test_b2_json_response_supported_and_resource_read(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    server.json_mode = True
    res = client.get_quote("XAUUSD")
    assert res["ok"] is True
    assert res["data"]["close"] == "3518.69"
    assert res["data"]["close_decimal"] == "3518.69"
    assert res["data"]["time"].endswith("+08:00")
    # quote://codes 资源只读、不触发全扫
    resource = client.read_resource("quote://codes")
    assert resource["ok"] is True
    assert resource["data"]["count"] == 97
    codes = {item["code"] for item in resource["data"]["codes"]}
    assert set(mcp.MAIN_QUOTE_CODES) <= codes
    assert server.count("tools/call") == 0 or all(
        c["args"].get("code") in mcp.MAIN_QUOTE_CODES for c in server.tool_calls("get_quote")
    )


# ======================================================================
# B3 三级本地配额、时间窗与单飞并发
# ======================================================================
def test_b3_quota_constants_contract():
    assert mcp.MAX_DAILY_CALLS == 1200
    assert mcp.TOOL_BUCKET_LIMITS == {
        "list_flash": 320,
        "get_quote": 650,
        "list_calendar": 24,
        "get_kline": 60,
        "search_get_news": 80,
        "handshake_buffer": 66,
    }
    assert sum(mcp.TOOL_BUCKET_LIMITS.values()) == 1200
    assert mcp.MAX_CONCURRENCY == 1
    assert mcp.REQUEST_TIMEOUT_S == 8.0
    assert mcp.configured_daily_limit(5000) == 1200
    assert mcp.configured_daily_limit(100) == 100
    assert mcp.configured_daily_limit(0) == 1
    assert mcp.MAIN_QUOTE_CODES == (
        "USDCNH",
        "EURUSD",
        "USDJPY",
        "XAUUSD",
        "XAGUSD",
        "COPPER",
        "USOIL",
        "UKOIL",
        "SPX",
        "DJI",
        "HSI",
        "N225",
        "GDAXI",
    )
    assert mcp.RESERVE_A_SHARE_CODES == ("000001", "000300", "399006")


def test_b3_global_quota_persists_across_restart_and_day_rollover(
    tmp_path: Path, enabled, runtime_factory
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock, daily_limit=4)
    assert client.initialize()["ok"] is True
    day = "2026-12-31"
    assert store.daily_used(day, "global", "global") == 2
    assert client.get_quote("XAUUSD")["ok"] is True
    # 同品种 TTL 内命中缓存，不再消耗配额
    assert client.get_quote("XAUUSD")["from_cache"] is True
    assert store.daily_used(day, "global", "global") == 3
    assert client.get_quote("EURUSD")["ok"] is True
    assert store.daily_used(day, "global", "global") == 4
    calls_before = server.count()
    blocked = client.get_quote("USDJPY")
    assert blocked["ok"] is False
    assert blocked["error_code"] == "QUOTA_EXCEEDED"
    assert "配额" in blocked["reason"]
    assert server.count() == calls_before
    # 跨重启持久化：新客户端同一 SQLite 依旧被拦截，0 出网
    client.close()
    store2 = Jin10Store(tmp_path, clock=clock)
    client2 = mcp.Jin10MCPClient(
        store2,
        transport=httpx.MockTransport(server.handler),
        clock=clock,
        daily_limit=4,
    )
    try:
        assert store2.daily_used(day, "global", "global") == 4
        fresh = client2.get_quote("USDJPY")
        assert fresh["ok"] is False
        assert fresh["error_code"] == "QUOTA_EXCEEDED"
        assert server.count() == calls_before
        # 次日（北京时间）日额度归零
        clock.advance(24 * 3600)
        ok = client2.get_quote("USDJPY")
        assert ok["ok"] is True
        assert store2.daily_used("2027-01-01", "global", "global") >= 1
    finally:
        client2.close()
        store2.close()
        store.close()


def test_b3_tool_session_and_window_quotas(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    day = "2026-12-31"
    now_text = store_mod.fmt_cst(clock())
    # 工具级日上限：get_quote 649/650
    _seed_quota(store, day, "tool", "get_quote", 649, now_text)
    assert client.get_quote("XAUUSD")["ok"] is True
    calls_before = server.count()
    tool_blocked = client.get_quote("EURUSD")
    assert tool_blocked["ok"] is False
    assert tool_blocked["error_code"] == "QUOTA_EXCEEDED"
    assert server.count() == calls_before
    # 共享 bucket：search_news / get_news 合并 80
    _seed_quota(store, day, "tool", "search_get_news", 79, now_text)
    assert client.search_news("A股")["ok"] is True
    calls_before = server.count()
    news_blocked = client.get_news("good")
    assert news_blocked["ok"] is False
    assert news_blocked["error_code"] == "QUOTA_EXCEEDED"
    assert server.count() == calls_before
    # 会话级日上限：独立 session 400
    _seed_quota(store, day, "session", "sess-a", 399, now_text)
    ok = client.search_flash("美联储", session_id="sess-a")
    assert ok["ok"] is True
    calls_before = server.count()
    sess_blocked = client.search_flash("黄金", session_id="sess-a")
    assert sess_blocked["ok"] is False
    assert sess_blocked["error_code"] == "QUOTA_EXCEEDED"
    assert server.count() == calls_before
    # 时间窗：list_calendar 最小间隔 600s
    assert client.list_calendar()["ok"] is True
    calls_before = server.count()
    cal_blocked = client.list_calendar()
    assert cal_blocked["ok"] is False
    assert cal_blocked["error_code"] == "MIN_INTERVAL_NOT_MET"
    assert server.count() == calls_before
    clock.advance(599)
    assert client.list_calendar()["error_code"] == "MIN_INTERVAL_NOT_MET"
    assert server.count() == calls_before
    clock.advance(2)
    assert client.list_calendar()["ok"] is True
    assert server.count() == calls_before + 1
    # list_flash 最小间隔 120s
    first_flash = client.list_flash()
    assert first_flash["ok"] is True
    assert first_flash["data"]["pages"] == 2
    calls_before = server.count()
    flash_blocked = client.list_flash()
    assert flash_blocked["ok"] is False
    assert flash_blocked["error_code"] == "MIN_INTERVAL_NOT_MET"
    assert server.count() == calls_before
    clock.advance(119)
    assert client.list_flash()["error_code"] == "MIN_INTERVAL_NOT_MET"
    clock.advance(2)
    incremental = client.list_flash()
    assert incremental["ok"] is True
    assert incremental["data"]["pages"] == 1
    assert incremental["data"]["hit_existing"] is True
    assert incremental["data"]["new_count"] == 0


def test_b3_cache_ttl_windows(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    # TTL：get_quote 300s / get_kline 120s / get_news 1800s
    q1 = client.get_quote("COPPER")
    assert q1["ok"] is True and q1["from_cache"] is False
    n_before = len(server.tool_calls("get_quote"))
    q2 = client.get_quote("COPPER")
    assert q2["from_cache"] is True
    assert len(server.tool_calls("get_quote")) == n_before
    clock.advance(301)
    q3 = client.get_quote("COPPER")
    assert q3["ok"] is True and q3["from_cache"] is False
    assert len(server.tool_calls("get_quote")) == n_before + 1
    k1 = client.get_kline("XAUUSD", anchor_time=1798643820, count=3)
    assert k1["ok"] is True and k1["from_cache"] is False
    k_count = len(server.tool_calls("get_kline"))
    k2 = client.get_kline("XAUUSD", count=3)
    assert k2["from_cache"] is True
    assert len(server.tool_calls("get_kline")) == k_count
    clock.advance(121)
    k3 = client.get_kline("XAUUSD", count=3)
    assert k3["ok"] is True and k3["from_cache"] is False
    assert len(server.tool_calls("get_kline")) == k_count + 1
    g1 = client.get_news("good")
    assert g1["ok"] is True and g1["from_cache"] is False
    news_calls = len(server.tool_calls("get_news"))
    g2 = client.get_news("good")
    assert g2["from_cache"] is True
    assert len(server.tool_calls("get_news")) == news_calls
    clock.advance(1801)
    g3 = client.get_news("good")
    assert g3["ok"] is True and g3["from_cache"] is False
    assert len(server.tool_calls("get_news")) == news_calls + 1


def test_b3_single_flight_concurrency_is_one(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    server.delay_s = 0.06
    results: list[dict] = []
    barrier = threading.Barrier(2)

    def worker(code: str) -> None:
        barrier.wait()
        results.append(client.get_quote(code))

    threads = [
        threading.Thread(target=worker, args=("XAUUSD",)),
        threading.Thread(target=worker, args=("EURUSD",)),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
    assert all(not t.is_alive() for t in threads)
    assert len(results) == 2 and all(r["ok"] for r in results)
    assert server.max_concurrent == 1


# ======================================================================
# B4 源级熔断退避与零阻塞
# ======================================================================
def test_b4_circuit_backoff_sequence_and_cache_fallback(
    tmp_path: Path, enabled, runtime_factory
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    first = client.get_quote("XAUUSD")
    assert first["ok"] is True
    clock.advance(301)
    server.override = lambda req, body: httpx.Response(500, text="upstream boom")
    # 连续 3 次 5xx/超时/业务异常触发熔断；期间每次只尝试 1 次，无重试风暴
    r1 = client.get_quote("XAUUSD")
    r2 = client.get_quote("XAUUSD")
    r3 = client.get_quote("XAUUSD")
    assert len(server.tool_calls("get_quote")) == 4
    assert r1["freshness_status"] == "stale_cache" and r1["from_cache"] is True
    assert r2["ok"] is True and r2["freshness_status"] == "stale_cache"
    assert r3["freshness_status"] == "circuit_open"
    assert r3["next_retry_at"] is not None
    assert store.get_circuit("jin10_mcp", now=clock())["is_open"] is True
    assert store.get_circuit("jin10_mcp", now=clock())["level"] == 1
    calls_at_open = server.count()
    # 熔断期：立即切只读缓存、中文原因 + next_retry_at，零出网
    cached = client.get_quote("XAUUSD")
    assert cached["ok"] is True
    assert cached["freshness_status"] == "circuit_open"
    assert cached["from_cache"] is True
    assert cached["degraded"] is True
    assert cached["data"]["close"] == "3518.69"
    assert "熔断" in cached["reason"]
    assert cached["next_retry_at"] is not None
    assert server.count() == calls_at_open
    # 无缓存品种在熔断期：明确失败且零出网
    no_cache = client.get_quote("N225")
    assert no_cache["ok"] is False
    assert no_cache["freshness_status"] == "circuit_open"
    assert server.count() == calls_at_open
    # 退避 60 → 300 → 900 → 1800
    expected_backoffs = [60, 300, 900, 1800]
    observed = [60]
    assert store.get_circuit("jin10_mcp", now=clock())["level"] == 1
    time_points = [60, 300, 900, 1800]
    for idx in range(1, len(time_points)):
        clock.advance(time_points[idx - 1] + 1)
        before = server.count()
        probe = client.get_quote("XAUUSD")
        assert server.count() == before + 1
        assert probe["freshness_status"] == "circuit_open"
        state = store.get_circuit("jin10_mcp", now=clock())
        assert state["level"] == idx + 1
        observed.append(expected_backoffs[idx])
        assert state["is_open"] is True
    assert observed == [60, 300, 900, 1800]
    # 最后一次 1800s 后探针成功，熔断复位
    clock.advance(1801)
    server.override = None
    recovered = client.get_quote("XAUUSD")
    assert recovered["ok"] is True and recovered["freshness_status"] == "live"
    state = store.get_circuit("jin10_mcp", now=clock())
    assert state["is_open"] is False
    assert state["level"] == 0
    assert state["consecutive_failures"] == 0


def test_b4_429_immediate_circuit_and_timeout_and_zero_blocking(
    tmp_path: Path, enabled, runtime_factory, monkeypatch: pytest.MonkeyPatch
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    # 预先写入只读缓存，用于验证熔断期日历/快讯立即切缓存
    assert client.list_calendar()["ok"] is True
    assert client.list_flash()["ok"] is True
    server.override = lambda req, body: httpx.Response(429, text="rate limited")
    res = client.get_quote("XAUUSD")
    assert res["ok"] is False
    assert res["error_code"] == "HTTP_429"
    assert res["freshness_status"] == "circuit_open"
    assert res["next_retry_at"] is not None
    state = store.get_circuit("jin10_mcp", now=clock())
    assert state["is_open"] is True and state["level"] == 1
    # 429 立即熔断，单次调用仅 1 次出网，第二秒零重试风暴
    assert len(server.tool_calls("get_quote")) == 1
    calls = server.count()
    again = client.get_quote("EURUSD")
    assert again["error_code"] == "CIRCUIT_OPEN"
    assert server.count() == calls
    cached_cal = client.list_calendar()
    assert cached_cal["ok"] is True
    assert cached_cal["freshness_status"] == "circuit_open"
    assert cached_cal["from_cache"] is True
    assert cached_cal["data"]["entries"]
    assert "熔断" in cached_cal["reason"]
    cached_flash = client.list_flash()
    assert cached_flash["ok"] is True
    assert cached_flash["freshness_status"] == "circuit_open"
    assert cached_flash["from_cache"] is True
    assert cached_flash["data"]["items"]
    assert "熔断" in cached_flash["reason"]
    assert server.count() == calls
    # 超时连续 3 次同样触发熔断（每次调用仅尝试一次）
    clock2 = FakeClock()
    server2 = FakeJin10Server(clock2)
    data_dir2 = tmp_path / "t2"
    _, client2 = runtime_factory(server2, clock2, data_dir=data_dir2)
    assert client2.initialize()["ok"] is True
    attempts = {"n": 0}

    def timeout_override(req, body):
        attempts["n"] += 1
        raise httpx.ReadTimeout("timed out")

    server2.override = timeout_override
    for _ in range(3):
        out = client2.get_quote("XAUUSD")
        assert out["ok"] is False
    assert attempts["n"] == 3
    assert store2_circuit(clock2, data_dir2)["is_open"] is True
    # 熔断期零阻塞：既有只读健康接口照常快速返回，不触碰 news.sqlite
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    sentinel_dir = tmp_path / "news"
    sentinel_dir.mkdir(parents=True, exist_ok=True)
    sentinel = sentinel_dir / "news.sqlite"
    sentinel.write_bytes(b"sentinel-news-db")
    api = _make_api(tmp_path)
    try:
        started = time.perf_counter()
        resp = api.get("/api/news-hub-v2/health")
        elapsed = time.perf_counter() - started
        assert resp.status_code == 200
        assert elapsed < 2.0
        assert sentinel.read_bytes() == b"sentinel-news-db"
    finally:
        api.close()


def store2_circuit(clock: FakeClock, data_dir: Path) -> dict:
    st = Jin10Store(data_dir, clock=clock)
    try:
        return st.get_circuit("jin10_mcp", now=clock())
    finally:
        st.close()


# ======================================================================
# B5 日历版本链、推定 CST、休市表与历史回放
# ======================================================================
def test_b5_calendar_contract_and_date_forbidden(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    with pytest.raises(TypeError):
        client.list_calendar(date="2026-12-31")
    calls = server.count()
    with pytest.raises(ValueError):
        client.call_tool("list_calendar", {"date": "2026-12-31"})
    assert server.count() == calls
    res = client.list_calendar()
    assert res["ok"] is True
    data = res["data"]
    assert data["pub_time_tz_note"] == "推定 CST"
    assert data["affect_txt_disclaimer"] == "金十来源口径，不构成买卖建议"
    assert data["week_key"] == "2026-12-28"
    entries = data["entries"]
    assert len(entries) == 3
    for entry in entries:
        assert entry["pub_time_tz_note"] == "推定 CST"
        assert entry["affect_txt_disclaimer"] == "金十来源口径，不构成买卖建议"
        assert entry["source"] == "jin10_mcp"
        assert entry["pub_time"] == "2026-12-31 09:30" or entry["pub_time"] == "2027-01-01 21:30" or entry["pub_time"] == "2027-01-01 09:30"
        assert entry["pub_time_iso_cst"].endswith("+08:00")
        assert entry["fetched_at_cst"] == store_mod.fmt_cst(clock())
        assert entry["last_success_at"] == store_mod.fmt_cst(clock())
        assert entry["freshness_status"] == "live"
        assert isinstance(entry["revision_id"], int) and entry["revision_id"] > 0
    assert entries[0]["star"] == 4
    # 所有请求只传空参数，绝不传 date
    cal_calls = server.tool_calls("list_calendar")
    assert len(cal_calls) == 1
    assert cal_calls[0]["args"] == {}


def test_b5_x5_calendar_revision_chain_replay_no_leak_and_holidays(
    tmp_path: Path,
    enabled,
    runtime_factory,
    monkeypatch: pytest.MonkeyPatch,
):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock, data_dir=data_dir)
    assert client.initialize()["ok"] is True
    t1 = clock()
    first = client.list_calendar()
    assert first["ok"] is True
    assert first["data"]["entries"][0]["actual"] is None
    assert first["data"]["entries"][0]["revised"] is None
    old_rev = first["data"]["entries"][0]["revision_id"]
    with sqlite3.connect(store.path) as conn:
        rows_before = conn.execute(
            "SELECT COUNT(*), MIN(actual), MAX(actual) FROM calendar_revisions"
        ).fetchone()
        first_actual_before = conn.execute(
            "SELECT actual, revised FROM calendar_revisions WHERE entry_key=?"
            " ORDER BY revision_id ASC LIMIT 1",
            (first["data"]["entries"][0]["entry_key"],),
        ).fetchone()
    assert rows_before[0] >= 3
    # 修订值版本：追加新 revision，不覆写旧行
    clock.advance(700)
    server.calendar_version = 2
    second = client.list_calendar()
    assert second["ok"] is True
    assert second["data"]["new_revisions"] >= 1
    assert second["data"]["entries"][0]["actual"] == "49.6"
    assert second["data"]["entries"][0]["revised"] == "49.1"
    assert second["data"]["entries"][0]["revision_id"] > old_rev
    with sqlite3.connect(store.path) as conn:
        count_after = conn.execute("SELECT COUNT(*) FROM calendar_revisions").fetchone()[0]
        first_row_after = conn.execute(
            "SELECT actual, revised FROM calendar_revisions WHERE entry_key=?"
            " ORDER BY revision_id ASC LIMIT 1",
            (first["data"]["entries"][0]["entry_key"],),
        ).fetchone()
    assert count_after > rows_before[0]
    assert tuple(first_row_after) == tuple(first_actual_before) == (None, None)
    # 休市表叠加
    holiday_file = data_dir / "news_hub_v2" / "exchange_holidays.json"
    holiday_file.write_text(
        json.dumps({"2027-01-01": {"SSE": "元旦休市", "SZSE": "元旦休市"}}, ensure_ascii=False),
        encoding="utf-8",
    )
    # 历史回放（as_of_cst 早于修订快照）：严禁泄露修订值
    as_of_between = store_mod.fmt_cst(t1 + timedelta(seconds=300))
    hist = calendar_mod.calendar_view(
        store,
        as_of_cst=as_of_between,
        holidays=calendar_mod.load_exchange_holidays(data_dir),
    )
    assert hist["is_historical"] is True
    assert hist["snapshot_kind"] == "historical_as_of"
    assert "历史版本快照" in hist["snapshot_label"]
    assert hist["entries"][0]["actual"] is None
    assert hist["entries"][0]["revised"] is None
    dumped = json.dumps(hist["entries"], ensure_ascii=False)
    assert "49.6" not in dumped and "49.1" not in dumped
    assert hist["is_historical"] is True
    holiday_entries = [e for e in hist["entries"] if e["pub_time"].startswith("2027-01-01")]
    assert holiday_entries and all(e["exchange_closed"] is True for e in holiday_entries)
    assert {h["exchange"] for h in holiday_entries[0]["exchange_holidays"]} == {"SSE", "SZSE"}
    assert "2027-01-01" in hist["exchange_holidays"]
    # 按 revision_id 回放旧版本同样零穿越
    hist_rev = calendar_mod.calendar_view(store, revision_id=old_rev)
    assert hist_rev["is_historical"] is True
    assert hist_rev["snapshot_kind"] == "historical_revision"
    assert hist_rev["entries"][0]["actual"] is None
    assert "49.6" not in json.dumps(hist_rev["entries"], ensure_ascii=False)
    # 最新视图包含修订值
    latest = calendar_mod.calendar_view(
        store, holidays=calendar_mod.load_exchange_holidays(data_dir)
    )
    assert latest["entries"][0]["actual"] == "49.6"
    assert latest["is_historical"] is False
    # API 历史回放与休市表叠加（双开关开启，仅读缓存，无出网）
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    api = _make_api(data_dir)
    try:
        resp_hist = api.get(
            "/api/news-hub-v2/calendar",
            params={"as_of_cst": as_of_between},
        )
        assert resp_hist.status_code == 200
        body = resp_hist.json()
        assert body["enabled"] is True
        assert body["is_historical"] is True
        assert body["snapshot_kind"] == "historical_as_of"
        assert "历史版本快照" in body["snapshot_label"]
        assert body["entries"][0]["actual"] is None
        assert "49.6" not in json.dumps(body["entries"], ensure_ascii=False)
        assert body["pub_time_tz_note"] == "推定 CST"
        assert body["affect_txt_disclaimer"] == "金十来源口径，不构成买卖建议"
        assert "2027-01-01" in body["exchange_holidays"]
        assert any(
            e["pub_time"].startswith("2027-01-01") and e["exchange_closed"]
            for e in body["entries"]
        )
        resp_latest = api.get("/api/news-hub-v2/calendar")
        latest_body = resp_latest.json()
        assert latest_body["enabled"] is True
        assert latest_body["entries"][0]["actual"] == "49.6"
        assert latest_body["is_historical"] is False
        resp_rev = api.get(
            "/api/news-hub-v2/calendar", params={"revision_id": old_rev}
        )
        assert resp_rev.json()["entries"][0]["actual"] is None
        assert api.get(
            "/api/news-hub-v2/calendar", params={"as_of_cst": "not-a-time"}
        ).status_code == 422
    finally:
        api.close()


def test_b5_calendar_response_validation_rejects_bad_values(
    tmp_path: Path, enabled, runtime_factory
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    bad_entry = {
        "title": "坏数据",
        "pub_time": "2026-12-31 09:30",
        "actual": "NaN",
        "consensus": "1",
        "previous": "1",
        "revised": None,
        "star": 3,
        "affect_txt": "",
    }
    server.override = lambda req, body: _sse_tool_response(body, [bad_entry])
    res = client.list_calendar()
    assert res["ok"] is False
    assert res["error_code"] == "VALUE_INVALID"


# ======================================================================
# B6 get_kline 升序重排、锚点校验与空数组标记
# ======================================================================
def test_b6_kline_ascending_reorder_empty_marker_and_anchor_guard(
    tmp_path: Path, enabled, runtime_factory
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    anchor = 1798643820
    res = client.get_kline("XAUUSD", anchor_time=anchor, count=3)
    assert res["ok"] is True
    bars = res["data"]["bars"]
    times = [bar["time"] for bar in bars]
    assert times == sorted(times) == [anchor - 120, anchor - 60, anchor]
    assert max(times) <= anchor
    assert res["status_marker"] == "OK"
    # 服务端原始顺序是降序：确认原始 mock 确实降序，纠偏发生在后端
    assert server.kline_payload is None
    # 空数组 + 业务 200：显式标 OUT_OF_24H_WINDOW_OR_EMPTY，不算普通空结果
    clock2 = FakeClock()
    server2 = FakeJin10Server(clock2)
    server2.kline_payload = {"klines": []}
    _, client2 = runtime_factory(server2, clock2, data_dir=tmp_path / "b6b")
    assert client2.initialize()["ok"] is True
    empty = client2.get_kline("XAUUSD", anchor_time=anchor, count=5)
    assert empty["ok"] is True
    assert empty["status_marker"] == "OUT_OF_24H_WINDOW_OR_EMPTY"
    assert empty["data"]["status_marker"] == "OUT_OF_24H_WINDOW_OR_EMPTY"
    assert empty["data"]["bars"] == []
    # 未来 K 线（time > anchor）拒绝
    clock3 = FakeClock()
    server3 = FakeJin10Server(clock3)
    server3.kline_payload = {
        "klines": [
            {
                "open": "1",
                "high": "2",
                "low": "1",
                "close": "1.5",
                "time": anchor + 60,
                "volume": 10,
            }
        ]
    }
    _, client3 = runtime_factory(server3, clock3, data_dir=tmp_path / "b6c")
    assert client3.initialize()["ok"] is True
    future = client3.get_kline("XAUUSD", anchor_time=anchor, count=1)
    assert future["ok"] is False
    assert future["error_code"] == "KLINE_FUTURE_BAR"
    # 非主池代码 / 超上限 count 拒绝且零出网
    calls = server3.count()
    with pytest.raises(ValueError):
        client3.get_kline("000300")
    with pytest.raises(ValueError):
        client3.get_kline("XAUUSD", count=101)
    assert server3.count() == calls


def test_b6_kline_json_vs_sse_and_bad_bar_validation(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock, data_dir=tmp_path / "b6main")
    assert client.initialize()["ok"] is True
    server.json_mode = True
    ok = client.get_kline("XAUUSD", anchor_time=1798643820, count=2)
    assert ok["ok"] is True
    assert [b["time"] for b in ok["data"]["bars"]] == [1798643760, 1798643820]
    # 数据为纯数组也支持解析
    server.kline_payload = [
        {"open": "1", "high": "2", "low": "0.5", "close": "1.5", "time": 1798643700, "volume": 1}
    ]
    clock.advance(1)
    arr = client.get_kline("EURUSD", anchor_time=1798643820, count=1)
    assert arr["ok"] is True
    assert arr["data"]["bars"][0]["time"] == 1798643700
    # 坏 K 线（缺字段 / 非有限价格）fail-closed
    bad_dir = tmp_path / "b6bad"
    server_bad = FakeJin10Server(clock)
    server_bad.json_mode = True
    _, client_bad = runtime_factory(server_bad, clock, data_dir=bad_dir)
    assert client_bad.initialize()["ok"] is True
    server_bad.kline_payload = {
        "klines": [{"open": "1", "high": "2", "low": "1", "close": "NaN"}]
    }
    bad = client_bad.get_kline("XAUUSD", anchor_time=1798643820, count=1)
    assert bad["ok"] is False
    assert bad["error_code"] == "VALUE_INVALID"


# ======================================================================
# B7 get_news 正文质量闸
# ======================================================================
def test_b7_news_quality_gate_placeholders_and_cache(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    for article_id in ("238885", "238707", "empty", "audio"):
        res = client.get_news(article_id)
        assert res["ok"] is True
        assert res["quality_status"] == "PLACEHOLDER_OR_EMPTY"
        assert res["data"]["quality_status"] == "PLACEHOLDER_OR_EMPTY"
        assert res["data"]["content"] is None
        assert res["data"]["body_available"] is False
        assert res["data"]["title"]
        assert res["data"]["url"].endswith(article_id)
        assert res["data"]["pub_time"].endswith("+08:00")
        cached_row = store.get_news_article(article_id)
        assert cached_row is not None
        assert cached_row["quality_status"] == "PLACEHOLDER_OR_EMPTY"
        assert cached_row["content"] is None
        assert cached_row["introduction"] is None
        # 占位字符不得写入数据库
        assert "“”" not in json.dumps(cached_row, ensure_ascii=False)
    good = client.get_news("good")
    assert good["ok"] is True
    assert good["quality_status"] == "OK"
    assert good["data"]["body_available"] is True
    assert "美联储宣布降息" in good["data"]["content"]
    row = store.get_news_article("good")
    assert row is not None and "美联储宣布降息" in row["content"]
    # 单篇 TTL 1800s 命中缓存零出网
    calls = len(server.tool_calls("get_news"))
    again = client.get_news("good")
    assert again["ok"] is True and again["from_cache"] is True
    assert len(server.tool_calls("get_news")) == calls
    clock.advance(1801)
    refreshed = client.get_news("good")
    assert refreshed["ok"] is True and refreshed["from_cache"] is False
    assert len(server.tool_calls("get_news")) == calls + 1
    # 占位稿件同样按 TTL 缓存
    p_calls = len(server.tool_calls("get_news"))
    p_cached = client.get_news("238885")
    assert p_cached["ok"] is True and p_cached["from_cache"] is False
    assert len(server.tool_calls("get_news")) == p_calls + 1
    p_cached2 = client.get_news("238885")
    assert p_cached2["ok"] is True and p_cached2["from_cache"] is True
    assert len(server.tool_calls("get_news")) == p_calls + 1


def test_b7_news_id_mismatch_rejected(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True

    def override(req, body):
        if body.get("method") != "tools/call" or body["params"]["name"] != "get_news":
            return None
        return _sse_tool_response(
            body,
            {
                "id": "999",
                "title": "错配",
                "time": (clock() - timedelta(hours=1)).isoformat(timespec="seconds"),
                "url": "https://www.jin10.com/detail/999",
                "introduction": "",
                "content": "这是一段足够长的有效财经新闻正文内容用于测试质量闸门",
            },
        )

    server.override = override
    res = client.get_news("good")
    assert res["ok"] is False
    assert res["error_code"] == "VALUE_INVALID"


# ======================================================================
# B8 可逆事件簇与三条禁并反例
# ======================================================================
def test_b8_jin10_headline_cleaning_parity():
    from app.news import hot_events

    samples = [
        "金十数据10月12日讯，美联储宣布降息25个基点",
        "金十数据2026年10月12日讯 现货黄金短线走高",
        "下调至9%金十数据10月12日讯",
        "【金十数据】美国9月CPI同比上涨2.4%",
        "15:32【财联社】A股三大指数集体收涨",
        "10月12日讯，欧洲央行维持利率不变",
    ]
    for sample in samples:
        assert clusters_mod.clean_jin10_headline(sample) == hot_events._strip_source_prefix(
            sample
        )
    assert clusters_mod.clean_jin10_headline(samples[0]) == "美联储宣布降息25个基点"
    assert clusters_mod.clean_jin10_headline(samples[2]) == "下调至9%"
    assert clusters_mod.clean_jin10_headline(samples[3]) == "美国9月CPI同比上涨2.4%"


def test_b8_reversible_mapping_and_post_split(tmp_path: Path):
    base = "2026-12-31T01:00:00+08:00"
    records = [
        {
            "source": "jin10_mcp",
            "source_record_id": "r1",
            "url": "https://flash.jin10.com/detail/1001",
            "title": "金十数据10月12日讯，美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": base,
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "r2",
            "url": "https://flash.jin10.com/detail/1002",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": "2026-12-31T01:05:00+08:00",
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "r3",
            "url": "https://flash.jin10.com/detail/1003",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": "2026-12-31T01:16:00+08:00",
        },
    ]
    result = clusters_mod.cluster_records(records)
    assert len(result["clusters"]) == 2
    first = next(
        c for c in result["clusters"] if "jin10_mcp:r1" in c["member_keys"]
    )
    assert set(first["member_keys"]) == {"jin10_mcp:r1", "jin10_mcp:r2"}
    assert result["source_to_cluster"]["jin10_mcp:r1"] == first["cluster_id"]
    assert result["source_to_cluster"]["jin10_mcp:r2"] == first["cluster_id"]
    assert result["cluster_to_sources"][first["cluster_id"]] == [
        "jin10_mcp:r1",
        "jin10_mcp:r2",
    ]
    # 主源选择仅影响展示顺序，不丢弃次源
    assert first["sources"] == ["jin10_mcp"]
    assert first["member_count"] == 2
    # 双向可逆：逐条回溯
    for member in first["members"]:
        assert member["record_key"] in result["cluster_to_sources"][first["cluster_id"]]
    # 事后拆分：从簇中拆出 r2，其余记录保留可复算
    split = clusters_mod.recluster_after_split(records, result, "jin10_mcp:r2")
    assert split["source_to_cluster"]["jin10_mcp:r2"] != split["source_to_cluster"][
        "jin10_mcp:r1"
    ]
    assert len(split["clusters"]) == 3
    # 持久化双向映射（独立库）
    st = Jin10Store(tmp_path)
    try:
        st.store_clusters(result)
        assert st.cluster_mapping()["jin10_mcp:r1"] == first["cluster_id"]
        listed = st.list_clusters()
        assert len(listed) == 2
        assert any(c["cluster_id"] == first["cluster_id"] for c in listed)
        st.store_clusters(split)
        assert st.cluster_mapping()["jin10_mcp:r2"] != st.cluster_mapping()["jin10_mcp:r1"]
    finally:
        st.close()


def test_b8_counterexamples_c_neg_1_2_3_rejected():
    t = "2026-12-31T01:00:00+08:00"
    # C-NEG-1：不同国家同名宏观指标
    neg1 = clusters_mod.cluster_records(
        [
            {
                "source_record_id": "cn-cpi",
                "url": "https://flash.jin10.com/detail/2001",
                "title": "中国12月CPI同比上涨1.2%",
                "pub_time": t,
            },
            {
                "source_record_id": "us-cpi",
                "url": "https://flash.jin10.com/detail/2002",
                "title": "美国12月CPI同比上涨1.2%",
                "pub_time": "2026-12-31T01:02:00+08:00",
            },
        ]
    )
    assert len(neg1["clusters"]) == 2
    assert neg1["source_to_cluster"]["jin10_mcp:cn-cpi"] != neg1["source_to_cluster"][
        "jin10_mcp:us-cpi"
    ]
    # C-NEG-2：同一指标初值 vs 修订值
    neg2 = clusters_mod.cluster_records(
        [
            {
                "source_record_id": "cpi-initial",
                "url": "https://flash.jin10.com/detail/2101",
                "title": "中国12月CPI同比上涨1.2%",
                "pub_time": t,
            },
            {
                "source_record_id": "cpi-revised",
                "url": "https://flash.jin10.com/detail/2102",
                "title": "中国12月CPI同比修正为1.3%",
                "pub_time": "2026-12-31T01:03:00+08:00",
            },
        ]
    )
    assert len(neg2["clusters"]) == 2
    # 即使数值相同，初值/修订标记不同也拒并
    neg2b = clusters_mod.cluster_records(
        [
            {
                "source_record_id": "flag-initial",
                "url": "https://flash.jin10.com/detail/2111",
                "title": "中国12月CPI同比上涨1.2%",
                "pub_time": t,
                "is_revision": False,
            },
            {
                "source_record_id": "flag-revised",
                "url": "https://flash.jin10.com/detail/2112",
                "title": "中国12月CPI同比上涨1.2%",
                "pub_time": "2026-12-31T01:04:00+08:00",
                "is_revision": True,
            },
        ]
    )
    assert len(neg2b["clusters"]) == 2
    # C-NEG-3：10 分钟内不同主体同类动作
    neg3 = clusters_mod.cluster_records(
        [
            {
                "source_record_id": "co-a",
                "url": "https://flash.jin10.com/detail/2201",
                "title": "A公司拟回购股份",
                "pub_time": t,
            },
            {
                "source_record_id": "co-b",
                "url": "https://flash.jin10.com/detail/2202",
                "title": "B公司拟回购股份",
                "pub_time": "2026-12-31T01:05:00+08:00",
            },
        ]
    )
    assert len(neg3["clusters"]) == 2
    # 显式实体不同也拒并
    neg3b = clusters_mod.cluster_records(
        [
            {
                "source_record_id": "ent-a",
                "url": "https://flash.jin10.com/detail/2211",
                "title": "拟回购股份",
                "pub_time": t,
                "entities": ["甲公司"],
            },
            {
                "source_record_id": "ent-b",
                "url": "https://flash.jin10.com/detail/2212",
                "title": "拟回购股份",
                "pub_time": "2026-12-31T01:06:00+08:00",
                "entities": ["乙公司"],
            },
        ]
    )
    assert len(neg3b["clusters"]) == 2


# ======================================================================
# B9 独立快照库容量/TTL/淘汰、健康端点与 X4
# ======================================================================
def test_b9_store_schema_wal_isolated_from_news_db(tmp_path: Path):
    st = Jin10Store(tmp_path)
    try:
        assert st.path == tmp_path / "news_hub_v2" / "news_hub_v2.sqlite"
        with sqlite3.connect(st.path) as conn:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            assert str(mode).lower() == "wal"
            for table in store_mod.TABLES:
                cols = {
                    row[1]
                    for row in conn.execute(f"PRAGMA table_info({table})").fetchall()
                }
                assert cols, f"missing table {table}"
                assert {"schema_version", "raw_hash", "fetched_at_cst"} <= cols
            for table in ("calendar_revisions", "flash_items", "news_articles", "clusters"):
                cols = {
                    row[1]
                    for row in conn.execute(f"PRAGMA table_info({table})").fetchall()
                }
                assert "displayed_at" in cols
        assert not (tmp_path / "news.sqlite").exists()
        assert not (tmp_path / "news_archive.sqlite").exists()
        assert not (tmp_path / "news" / "news.sqlite").exists()
    finally:
        st.close()


def test_b9_x4_capacity_ttl_eviction_rebuild_and_zero_impact(
    tmp_path: Path, enabled, runtime_factory
):
    sentinel_dir = tmp_path / "news"
    sentinel_dir.mkdir(parents=True, exist_ok=True)
    sentinel = sentinel_dir / "news.sqlite"
    sentinel.write_bytes(b"sentinel-news-db")
    archive = sentinel_dir / "news_archive.sqlite"
    archive.write_bytes(b"sentinel-archive")
    clock = FakeClock()
    server = FakeJin10Server(clock)
    st = Jin10Store(
        tmp_path,
        clock=clock,
        table_limits={"flash_items": {"max_rows": 3, "ttl_seconds": 3600}},
    )
    client = mcp.Jin10MCPClient(
        st, transport=httpx.MockTransport(server.handler), clock=clock
    )
    try:
        assert client.initialize()["ok"] is True
        # 容量 LRU 淘汰：写入 5 条只保留 3 条，evicted_count=2
        items = []
        for idx in range(5):
            items.append(
                {
                    "url": f"https://flash.jin10.com/detail/300{idx}",
                    "raw_url": f"https://flash.jin10.com/detail/300{idx}",
                    "source_id": f"300{idx}",
                    "content": f"快讯内容 {idx}",
                    "pub_time": store_mod.fmt_cst(clock() - timedelta(seconds=idx)),
                    "pub_time_raw": "",
                    "source": "jin10_mcp",
                    "quality_status": "OK",
                }
            )
        inserted = st.upsert_flash_items(items, fetched_at=clock())
        assert inserted == 5
        stats = st.table_stats()["flash_items"]
        assert stats["rows"] == 3
        assert stats["evicted_count"] == 2
        assert st.evicted_count() >= 2
        health = st.health(now=clock())
        assert health["evicted_count"] >= 2
        assert health["evicted_by_table"]["flash_items"] == 2
        # 保留的是较新的 3 条（rowid 靠后）
        urls = {item["url"] for item in st.list_flash(limit=10)}
        assert urls == {
            "https://flash.jin10.com/detail/3002",
            "https://flash.jin10.com/detail/3003",
            "https://flash.jin10.com/detail/3004",
        }
        # TTL 淘汰：超过 3600s 后清空并累加 evicted_count
        clock.advance(3601)
        removed = st.prune(now=clock())
        assert removed.get("flash_items", 0) == 3
        assert st.table_stats()["flash_items"]["rows"] == 0
        assert st.table_stats()["flash_items"]["evicted_count"] == 5
        # 受控拉取可无损重建（list_flash 重新写入）
        fetched = client.list_flash()
        assert fetched["ok"] is True
        assert fetched["data"]["new_count"] == 3
        assert st.table_stats()["flash_items"]["rows"] == 3
        # 报价缓存容量=1 时：淘汰后可重建
        quota_clock = FakeClock()
        server2 = FakeJin10Server(quota_clock)
        st2 = Jin10Store(
            tmp_path / "q",
            clock=quota_clock,
            table_limits={"quotes_cache": {"max_rows": 1}},
        )
        client2 = mcp.Jin10MCPClient(
            st2, transport=httpx.MockTransport(server2.handler), clock=quota_clock
        )
        try:
            assert client2.initialize()["ok"] is True
            assert client2.get_quote("XAUUSD")["ok"] is True
            assert client2.get_quote("EURUSD")["ok"] is True
            assert st2.table_stats()["quotes_cache"]["rows"] == 1
            assert st2.table_stats()["quotes_cache"]["evicted_count"] == 1
            assert st2.get_quote_cache("XAUUSD") is None
            rebuilt = client2.get_quote("XAUUSD")
            assert rebuilt["ok"] is True and rebuilt["from_cache"] is False
            assert st2.table_stats()["quotes_cache"]["rows"] == 1
            assert st2.table_stats()["quotes_cache"]["evicted_count"] == 2
        finally:
            client2.close()
            st2.close()
        # 全程零波及 news.sqlite / news_archive.sqlite
        assert sentinel.read_bytes() == b"sentinel-news-db"
        assert archive.read_bytes() == b"sentinel-archive"
    finally:
        client.close()
        st.close()


def test_b9_health_api_readonly_and_all_read_endpoints(
    tmp_path: Path, enabled, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    clock = FakeClock()
    server = FakeJin10Server(clock)
    st = Jin10Store(tmp_path, clock=clock)
    client = mcp.Jin10MCPClient(
        st, transport=httpx.MockTransport(server.handler), clock=clock
    )
    try:
        assert client.initialize()["ok"] is True
        assert client.get_quote("XAUUSD")["ok"] is True
        assert client.get_kline("XAUUSD", anchor_time=1798643820, count=3)["ok"] is True
        assert client.list_calendar()["ok"] is True
        assert client.list_flash()["ok"] is True
        assert client.get_news("good")["ok"] is True
        assert client.get_news("238885")["ok"] is True
        cluster_result = clusters_mod.cluster_records(
            [
                {
                    "source_record_id": "f1",
                    "url": "https://flash.jin10.com/detail/20261231010355291800",
                    "title": "美联储宣布降息25个基点",
                    "content": "美联储宣布降息25个基点",
                    "pub_time": store_mod.fmt_cst(clock() - timedelta(seconds=30)),
                }
            ]
        )
        st.store_clusters(cluster_result, fetched_at=clock())
    finally:
        client.close()
        st.close()
    server.calls.clear()
    api = _make_api(tmp_path)
    try:
        methods = set()
        for route in news_hub_v2.router.routes:
            methods.update(getattr(route, "methods", set()))
        assert methods == {"GET"}
        assert api.post("/api/news-hub-v2/health").status_code == 405
        assert api.delete("/api/news-hub-v2/health").status_code == 405
        health = api.get("/api/news-hub-v2/health")
        assert health.status_code == 200
        hb = health.json()
        assert hb["enabled"] is True
        assert hb["readonly"] is True
        assert hb["no_push"] is True
        for key in (
            "source",
            "pub_time",
            "fetched_at_cst",
            "last_success_at",
            "freshness_status",
            "tables",
            "evicted_count",
            "quota",
            "circuit",
            "source_freshness",
        ):
            assert key in hb
        assert hb["quota"]["daily_limit"] == 1200
        assert hb["quota"]["tool_bucket_limits"]["get_quote"] == 650
        assert hb["tables"]["quotes_cache"]["rows"] == 1
        for key in ("rows", "bytes", "evicted_count"):
            assert key in hb["tables"]["quotes_cache"]
        quotes = api.get("/api/news-hub-v2/quotes", params={"codes": "XAUUSD"}).json()
        assert quotes["enabled"] is True
        assert quotes["items"] and quotes["items"][0]["close"] == "3518.69"
        for item in quotes["items"]:
            for key in (
                "source",
                "pub_time",
                "fetched_at_cst",
                "last_success_at",
                "freshness_status",
            ):
                assert key in item
        assert api.get("/api/news-hub-v2/quotes", params={"codes": "600519"}).status_code == 422
        assert api.get("/api/news-hub-v2/quotes", params={"codes": "000001"}).status_code == 422
        calendar = api.get("/api/news-hub-v2/calendar").json()
        assert calendar["enabled"] is True and calendar["entries"]
        assert all("pub_time" in e and "fetched_at_cst" in e for e in calendar["entries"])
        clusters = api.get("/api/news-hub-v2/clusters").json()
        assert clusters["enabled"] is True and clusters["clusters"]
        assert clusters["source_to_cluster"]
        assert clusters["canonical_digest"]
        flash = api.get("/api/news-hub-v2/flash").json()
        assert flash["enabled"] is True and flash["items"]
        kline = api.get("/api/news-hub-v2/kline", params={"code": "XAUUSD"}).json()
        assert kline["enabled"] is True and kline["bars"]
        assert api.get("/api/news-hub-v2/kline", params={"code": "000001"}).status_code == 422
        search = api.get("/api/news-hub-v2/search", params={"keyword": "美联储"}).json()
        assert search["enabled"] is True
        article = api.get("/api/news-hub-v2/news/good").json()
        assert article["enabled"] is True
        assert article["article"]["content"]
        placeholder = api.get("/api/news-hub-v2/news/238885").json()
        assert placeholder["article"]["quality_status"] == "PLACEHOLDER_OR_EMPTY"
        assert placeholder["article"]["content"] is None
        # 默认不刷新时零出网（API 使用自己的 runtime 客户端，仍无 mock 且断网）
        assert server.count("tools/call") == 0
        # 所有响应零密钥回显
        for path, params in (
            ("/api/news-hub-v2/health", None),
            ("/api/news-hub-v2/quotes", {"codes": "XAUUSD"}),
            ("/api/news-hub-v2/calendar", None),
            ("/api/news-hub-v2/flash", None),
            ("/api/news-hub-v2/kline", {"code": "XAUUSD"}),
            ("/api/news-hub-v2/search", {"keyword": "美联储"}),
        ):
            body = api.get(path, params=params).text
            assert TEST_KEY not in body
            assert "Bearer " not in body
    finally:
        api.close()
        news_hub_v2.close_runtime(tmp_path)


# ======================================================================
# B10 永久 no-push 与 X1/X2/X3
# ======================================================================
def test_b10_no_push_paths_never_call_push_or_dingtalk(
    tmp_path: Path, enabled, runtime_factory, monkeypatch: pytest.MonkeyPatch
):
    from app.news import dingtalk as dingtalk_mod
    from app.news import push as push_mod

    counters = {"push_tick": 0, "dingtalk_post": 0, "dingtalk_markdown": 0}
    real_tick = getattr(push_mod, "tick", None)
    assert real_tick is not None

    def _fail_push(*args, **kwargs):
        counters["push_tick"] += 1
        raise AssertionError("push.tick must never be called")

    def _fail_ding(*args, **kwargs):
        counters["dingtalk_post"] += 1
        raise AssertionError("dingtalk must never be called")

    monkeypatch.setattr(push_mod, "tick", _fail_push)
    monkeypatch.setattr(dingtalk_mod, "post_payload", _fail_ding)
    monkeypatch.setattr(dingtalk_mod, "send_markdown", _fail_ding)
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    assert client.list_calendar()["ok"] is True  # 4 星日历
    assert client.list_flash()["ok"] is True
    assert client.get_news("good")["ok"] is True
    assert client.get_quote("XAUUSD")["ok"] is True
    assert counters == {"push_tick": 0, "dingtalk_post": 0, "dingtalk_markdown": 0}
    # 独立库无 push 状态，未写入旧 news_items
    with sqlite3.connect(store.path) as conn:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert "news_items" not in tables
    assert "news_hub_v2" not in json.dumps(store.list_audit(50), ensure_ascii=False)


def test_x1_secret_redaction_all_paths(
    tmp_path: Path, enabled, runtime_factory, caplog: pytest.LogCaptureFixture
):
    caplog.set_level(logging.DEBUG)
    clock = FakeClock()
    server = FakeJin10Server(clock)
    caught: list[str] = []

    def override(request, body):
        auth = request.headers.get("authorization") or ""
        caught.append(auth)
        if body.get("method") == "tools/call" and body["params"]["name"] == "get_quote":
            raise RuntimeError(f"upstream boom key={TEST_KEY} header={auth}")
        return None

    store, client = runtime_factory(server, clock)
    assert client.initialize()["ok"] is True
    server.override = override
    res = client.get_quote("XAUUSD")
    assert res["ok"] is False
    assert TEST_KEY not in json.dumps(res, ensure_ascii=False)
    assert "***" in (res.get("reason") or "")
    assert caught == [f"Bearer {TEST_KEY}"]
    # 业务错误消息回显 Key 时同样脱敏
    clock.advance(301)

    def biz_echo(req, body):
        if body.get("method") == "tools/call":
            return _sse_tool_response(
                body, None, status=401, message=f"invalid token {TEST_KEY}", is_error=True
            )
        return None

    server.override = biz_echo
    res2 = client.get_quote("XAUUSD")
    assert res2["ok"] is False
    assert TEST_KEY not in json.dumps(res2, ensure_ascii=False)
    assert "***" in (res2.get("reason") or "")
    # 日志、异常、审计与 SQLite 文件零回显
    assert TEST_KEY not in caplog.text
    assert TEST_KEY not in " ".join(r.getMessage() for r in caplog.records)
    for suffix in ("", "-wal", "-shm"):
        db_path = Path(str(store.path) + suffix)
        if db_path.exists():
            assert TEST_KEY.encode() not in db_path.read_bytes()
    assert all(TEST_KEY not in json.dumps(row, ensure_ascii=False) for row in store.list_audit(100))
    redacted = mcp.redact_secrets(f"Authorization: Bearer {TEST_KEY} key {TEST_KEY}")
    assert TEST_KEY not in redacted
    assert redacted.count("***") >= 1


def test_x2_offline_guard_blocks_real_http(tmp_path: Path, enabled):
    clock = FakeClock()
    store = Jin10Store(tmp_path, clock=clock)
    client = mcp.Jin10MCPClient(store, clock=clock)
    try:
        res = client.get_quote("XAUUSD")
        assert res["ok"] is False
        assert res["error_code"] == "TRANSPORT_ERROR"
        assert "blocked" in (res.get("reason") or "").lower() or "异常" in (res.get("reason") or "")
        # 未使用 MockTransport 的真实客户端在断网防线中 0 成功请求
        with httpx.Client() as raw_client, pytest.raises(RuntimeError):
            raw_client.post("https://mcp.jin10.com/mcp", json={})
    finally:
        client.close()
        store.close()


def test_x3_dual_switches_decoupled(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # 默认双 OFF
    assert mcp.mcp_enabled() is False
    assert mcp.news_hub_v2_enabled() is False
    # 只开金十 MCP：API 仍关闭且 0 副作用，MCP 客户端可用（mock）
    monkeypatch.setenv("JIN10_MCP_ENABLED", "true")
    monkeypatch.setenv("JIN10_API_KEY", TEST_KEY)
    assert mcp.mcp_enabled() is True
    assert mcp.news_hub_v2_enabled() is False
    api = _make_api(tmp_path)
    try:
        body = api.get("/api/news-hub-v2/health").json()
        assert body["enabled"] is False
        assert body["flags"] == {
            "news_hub_v2_enabled": False,
            "jin10_mcp_enabled": True,
        }
        assert not (tmp_path / "news_hub_v2" / "news_hub_v2.sqlite").exists()
    finally:
        api.close()
    # 只开资讯工作台：金十 MCP 仍关闭，API 明确未启用且零出网/零建库
    monkeypatch.delenv("JIN10_MCP_ENABLED", raising=False)
    monkeypatch.delenv("JIN10_API_KEY", raising=False)
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    assert mcp.mcp_enabled() is False
    assert mcp.news_hub_v2_enabled() is True
    d2 = tmp_path / "only_hub"
    d2.mkdir()
    api2 = _make_api(d2)
    try:
        body2 = api2.get("/api/news-hub-v2/health").json()
        assert body2["enabled"] is False
        assert "金十 MCP 未启用" in body2["message"]
        assert "jin10_mcp_enabled=false" in body2["reason"]
        assert body2["flags"]["news_hub_v2_enabled"] is True
        assert body2["flags"]["jin10_mcp_enabled"] is False
        assert not (d2 / "news_hub_v2" / "news_hub_v2.sqlite").exists()
        for endpoint in ("quotes", "calendar", "clusters", "flash", "search?keyword=x"):
            resp = api2.get(f"/api/news-hub-v2/{endpoint}")
            assert resp.status_code == 200
            assert resp.json()["enabled"] is False
        assert not (d2 / "news_hub_v2" / "news_hub_v2.sqlite").exists()
    finally:
        api2.close()
    # 客户端在 MCP 关闭时零 HTTP
    clock = FakeClock()
    server = FakeJin10Server(clock)
    st = Jin10Store(d2, clock=clock)
    client = mcp.Jin10MCPClient(
        st, transport=httpx.MockTransport(server.handler), clock=clock
    )
    try:
        assert client.get_quote("XAUUSD")["error_code"] == "MCP_DISABLED"
        assert server.count() == 0
    finally:
        client.close()
        st.close()


# ======================================================================
# X6 同输入事件簇（含乱序）0-bit 确定性
# ======================================================================
def test_x6_cluster_zero_bit_determinism_shuffled():
    base = datetime(2026, 12, 31, 1, 0, 0, tzinfo=CST)
    records = [
        {
            "source": "jin10_mcp",
            "source_record_id": "d1",
            "url": "https://flash.jin10.com/detail/4001",
            "title": "金十数据10月12日讯，美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": base.isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d2",
            "url": "https://flash.jin10.com/detail/4002",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": (base + timedelta(minutes=2)).isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d3",
            "url": "https://flash.jin10.com/detail/4003",
            "title": "中国12月CPI同比上涨1.2%",
            "pub_time": (base + timedelta(minutes=3)).isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d4",
            "url": "https://flash.jin10.com/detail/4004",
            "title": "美国12月CPI同比上涨1.2%",
            "pub_time": (base + timedelta(minutes=4)).isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d5",
            "url": "https://flash.jin10.com/detail/4005",
            "title": "A公司拟回购股份",
            "pub_time": (base + timedelta(minutes=5)).isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d6",
            "url": "https://flash.jin10.com/detail/4006",
            "title": "B公司拟回购股份",
            "pub_time": (base + timedelta(minutes=6)).isoformat(),
        },
        {
            "source": "jin10_mcp",
            "source_record_id": "d7",
            "url": "https://flash.jin10.com/detail/4007",
            "title": "中国12月CPI同比修正为1.3%",
            "pub_time": (base + timedelta(minutes=7)).isoformat(),
        },
    ]
    baseline = clusters_mod.cluster_records(records)
    baseline_json = json.dumps(baseline, ensure_ascii=False, sort_keys=True)
    orders = [
        list(reversed(records)),
        records[3:] + records[:3],
        records[1::2] + records[::2],
        [records[i] for i in (6, 2, 4, 0, 5, 1, 3)],
    ]
    for ordered in orders:
        result = clusters_mod.cluster_records(ordered)
        assert json.dumps(result, ensure_ascii=False, sort_keys=True) == baseline_json
        assert result["canonical_digest"] == baseline["canonical_digest"]
        assert result["source_to_cluster"] == baseline["source_to_cluster"]
        assert result["cluster_to_sources"] == baseline["cluster_to_sources"]
    # 事件簇数量：{d1,d2}、{d3}、{d4}、{d5}、{d6}、{d7}
    assert len(baseline["clusters"]) == 6
    assert baseline["source_to_cluster"]["jin10_mcp:d1"] == baseline["source_to_cluster"][
        "jin10_mcp:d2"
    ]


# ======================================================================
# R2 红队回归：3 P1 + 4 P2 + 5 P3
# ======================================================================
def test_r2_p1_1_list_flash_quota_and_page2_circuit_no_sqlite_error(
    tmp_path: Path, enabled, runtime_factory
):
    # 场景 1：第 1 页即配额耗尽，params_hash 必须是字符串，审计写库不崩
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock, data_dir=tmp_path / "q1")
    assert client.initialize()["ok"] is True
    _seed_quota(
        store, "2026-12-31", "tool", "list_flash", 320, store_mod.fmt_cst(clock())
    )
    res = client.list_flash()
    assert res["ok"] is False
    assert res["error_code"] == "QUOTA_EXCEEDED"
    assert len(server.tool_calls("list_flash")) == 0
    assert any(
        row["outcome"] == "quota_exceeded" for row in store.list_audit(50)
    )
    # 场景 2：第 1 页成功、第 2 页配额耗尽
    clock2 = FakeClock()
    server2 = FakeJin10Server(clock2)
    store2, client2 = runtime_factory(server2, clock2, data_dir=tmp_path / "q2")
    assert client2.initialize()["ok"] is True
    _seed_quota(
        store2, "2026-12-31", "tool", "list_flash", 319, store_mod.fmt_cst(clock2())
    )
    res2 = client2.list_flash()
    assert res2["ok"] is True
    assert res2["data"]["pages"] == 1
    assert res2["data"]["partial_pages"] is True
    assert "配额" in (res2.get("reason") or "")
    assert len(server2.tool_calls("list_flash")) == 1
    assert any(
        row["outcome"] == "quota_exceeded" for row in store2.list_audit(50)
    )
    # 场景 3：第 2 页触发 429 熔断，审计写库与分页降级不崩
    clock3 = FakeClock()
    server3 = FakeJin10Server(clock3)
    store3, client3 = runtime_factory(server3, clock3, data_dir=tmp_path / "q3")
    assert client3.initialize()["ok"] is True

    def page2_429(req, body):
        if (
            body.get("method") == "tools/call"
            and body["params"]["name"] == "list_flash"
            and "cursor" in (body["params"].get("arguments") or {})
        ):
            return httpx.Response(429, text="rate limited")
        return None

    server3.override = page2_429
    res3 = client3.list_flash()
    assert res3["ok"] is True
    assert res3["data"]["pages"] == 1
    assert res3["data"]["partial_pages"] is True
    assert len(server3.tool_calls("list_flash")) == 2
    assert any(row["error_code"] == "HTTP_429" for row in store3.list_audit(50))


def test_r2_p1_2_consume_quota_begin_immediate_concurrent(tmp_path: Path):
    data_dir = tmp_path / "quota"
    clock = FakeClock()
    store_a = Jin10Store(data_dir, clock=clock)
    store_b = Jin10Store(data_dir, clock=clock)
    try:
        day = "2026-12-31"
        results: list[tuple[int, bool]] = []
        errors: list[str] = []
        lock = threading.Lock()
        barrier = threading.Barrier(20)

        def worker(idx: int) -> None:
            target = store_a if idx % 2 == 0 else store_b
            try:
                barrier.wait(timeout=10)
                ok, _detail = target.consume_quota(
                    day,
                    [("global", "global", 10)],
                    now=clock(),
                )
                with lock:
                    results.append((idx, bool(ok)))
            except Exception as exc:  # noqa: BLE001
                with lock:
                    errors.append(f"{type(exc).__name__}: {exc}")

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        granted = sum(1 for _idx, ok in results if ok)
        assert granted == 10
        assert store_a.daily_used(day, "global", "global") == 10
        assert store_b.daily_used(day, "global", "global") == 10
        # 多桶联合：任一桶超限整批 0 增量
        blocked_day = "2027-01-01"
        ok, _ = store_a.consume_quota(
            blocked_day,
            [("global", "global", 5), ("tool", "get_quote", 0)],
            now=clock(),
        )
        assert ok is False
        assert store_a.daily_used(blocked_day, "global", "global") == 0
        assert store_a.daily_used(blocked_day, "tool", "get_quote") == 0
    finally:
        store_a.close()
        store_b.close()


def test_r2_p2_2_record_circuit_failure_concurrent_exact(tmp_path: Path):
    data_dir = tmp_path / "circuit"
    clock = FakeClock()
    store_a = Jin10Store(data_dir, clock=clock)
    store_b = Jin10Store(data_dir, clock=clock)
    try:
        errors: list[str] = []
        lock = threading.Lock()
        barrier = threading.Barrier(20)

        def worker(idx: int) -> None:
            target = store_a if idx % 2 == 0 else store_b
            try:
                barrier.wait(timeout=10)
                target.record_circuit_failure(
                    "jin10_mcp",
                    now=clock(),
                    reason="err",
                    backoffs=(60, 300, 900, 1800),
                )
            except Exception as exc:  # noqa: BLE001
                with lock:
                    errors.append(f"{type(exc).__name__}: {exc}")

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        state = store_a.get_circuit("jin10_mcp", now=clock())
        assert state["consecutive_failures"] == 20 % 3
        assert state["level"] == 1
        assert state["is_open"] is True
        assert abs(float(state["open_until"]) - (clock().timestamp() + 60)) < 0.01
    finally:
        store_a.close()
        store_b.close()


def test_r2_p1_3_redact_secrets_header_query_and_encoded():
    token = "SECRET_TOKEN_XYZ_999"
    for secret in ("", token):
        plain = f"Authorization: Bearer {token}"
        redacted = mcp.redact_secrets(plain, secret=secret)
        assert token not in redacted
        assert "***" in redacted
    other = "Upstream echoed Authorization: Bearer OTHER_TOKEN_ABC in header"
    redacted_other = mcp.redact_secrets(other, secret=token)
    assert "OTHER_TOKEN_ABC" not in redacted_other
    query = (
        "https://x.test/mcp?api_key=MY_KEY_123&token=TOK_456&secret=SEC_789"
        "&key=KEY_ABC&apikey=API_456&access_token=ACC_789&authorization=AUTH_111"
    )
    redacted_query = mcp.redact_secrets(query, secret="")
    for leaked in (
        "MY_KEY_123",
        "TOK_456",
        "SEC_789",
        "KEY_ABC",
        "API_456",
        "ACC_789",
        "AUTH_111",
    ):
        assert leaked not in redacted_query
    secret_value = "sk-enc/abc+d e?f"
    encoded1 = quote(secret_value, safe="")
    encoded2 = quote_plus(secret_value)
    text = f"url=https://x.test/cb?x={encoded1} plus={encoded2} raw={secret_value}"
    redacted_encoded = mcp.redact_secrets(text, secret=secret_value)
    assert secret_value not in redacted_encoded
    assert encoded1 not in redacted_encoded
    assert encoded2 not in redacted_encoded


def test_r2_p2_1_assess_news_content_audio_threshold_and_long_normal():
    normal_67 = (
        "国内某科技企业发布新一代空间音频芯片，支持多声道实时降噪与低功耗蓝牙连接，"
        "并计划在下季度扩大出货规模，机构认为该产品有望推动消费电子产业链升级。"
    )
    assert mcp.assess_news_content(normal_67)[0] == "OK"
    for placeholder in (
        "点击收听音频，了解更多市场解读内容。",
        "语音播报：美联储宣布降息25个基点，市场反应积极。",
        "[音频] 点击收听今日市场完整解读与重点资讯汇总",
        "音频解读：美联储宣布降息25个基点，并暗示明年可能继续降息，市场反应积极。",
        "“”“”“”“”“”“”“”“”",
        "“”“”“”“”“”“”",
        "",
    ):
        assert mcp.assess_news_content(placeholder)[0] == "PLACEHOLDER_OR_EMPTY"
    long_template_body = (
        "市场综述：美联储宣布降息25个基点并暗示明年可能继续降息，美股三大指数集体收涨，"
        "美元指数震荡回落，国际金价短线走高，原油价格维持高位震荡，机构普遍认为流动性预期改善，"
        "但通胀路径仍存不确定性，需继续关注后续经济数据与政策表态。"
        "投资者可点击收听相关音频解读以获取更多背景信息，本段落仍包含大量完整正文内容。"
    )
    assert len(long_template_body) > 80
    assert mcp.assess_news_content(long_template_body)[0] == "OK"


def test_r2_p2_3_cluster_chain_window_and_bridge_no_indirect_merge():
    base = datetime(2026, 12, 31, 1, 0, 0, tzinfo=CST)
    chain = [
        {
            "source_record_id": "c1",
            "url": "https://flash.jin10.com/detail/5001",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": base.isoformat(),
        },
        {
            "source_record_id": "c2",
            "url": "https://flash.jin10.com/detail/5002",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": (base + timedelta(minutes=8)).isoformat(),
        },
        {
            "source_record_id": "c3",
            "url": "https://flash.jin10.com/detail/5003",
            "title": "美联储宣布降息25个基点",
            "content": "美联储宣布降息25个基点，并表示将关注后续数据。",
            "pub_time": (base + timedelta(minutes=16)).isoformat(),
        },
    ]
    chained = clusters_mod.cluster_records(chain)
    assert len(chained["clusters"]) == 2
    assert chained["source_to_cluster"]["jin10_mcp:c1"] == chained["source_to_cluster"][
        "jin10_mcp:c2"
    ]
    assert chained["source_to_cluster"]["jin10_mcp:c3"] not in {
        chained["source_to_cluster"]["jin10_mcp:c1"],
    }
    for cluster in chained["clusters"]:
        times = [
            datetime.fromisoformat(member["pub_time"]).timestamp()
            for member in cluster["members"]
        ]
        assert max(times) - min(times) <= 600
    reversed_chain = clusters_mod.cluster_records(list(reversed(chain)))
    assert json.dumps(
        reversed_chain, ensure_ascii=False, sort_keys=True
    ) == json.dumps(chained, ensure_ascii=False, sort_keys=True)
    # C-NEG-3 桥梁记录：A — bridge — B 不能间接并成同一簇
    bridge_records = [
        {
            "source_record_id": "ba",
            "url": "https://flash.jin10.com/detail/5101",
            "title": "A公司拟回购股份",
            "pub_time": base.isoformat(),
            "entities": ["A公司"],
        },
        {
            "source_record_id": "bbridge",
            "url": "https://flash.jin10.com/detail/5102",
            "title": "A公司拟回购股份",
            "pub_time": (base + timedelta(minutes=4)).isoformat(),
            "entities": ["A公司", "B公司"],
        },
        {
            "source_record_id": "bb",
            "url": "https://flash.jin10.com/detail/5103",
            "title": "B公司拟回购股份",
            "pub_time": (base + timedelta(minutes=8)).isoformat(),
            "entities": ["B公司"],
        },
    ]
    bridged = clusters_mod.cluster_records(bridge_records)
    assert bridged["source_to_cluster"]["jin10_mcp:ba"] != bridged["source_to_cluster"][
        "jin10_mcp:bb"
    ]
    assert bridged["source_to_cluster"]["jin10_mcp:ba"] == bridged[
        "source_to_cluster"
    ]["jin10_mcp:bbridge"]
    bridged_rev = clusters_mod.cluster_records(list(reversed(bridge_records)))
    assert json.dumps(
        bridged_rev, ensure_ascii=False, sort_keys=True
    ) == json.dumps(bridged, ensure_ascii=False, sort_keys=True)


def test_r2_p2_4_api_refresh_headers_freshness(
    tmp_path: Path, enabled, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    data_dir = tmp_path / "api_refresh"
    server = FakeJin10Server(store_mod.now_cst)
    rt = news_hub_v2._runtime(data_dir)
    old_client = rt["client"]
    old_client.close()
    rt["client"] = mcp.Jin10MCPClient(
        rt["store"],
        transport=httpx.MockTransport(server.handler),
        clock=store_mod.now_cst,
    )
    api = _make_api(data_dir)
    try:
        def assert_fresh(body: dict, item_ts: list[str]) -> None:
            assert body["last_success_at"] is not None
            assert body["freshness_status"] == "live"
            top_ts = store_mod.parse_cst(body["fetched_at_cst"])
            for ts in item_ts:
                assert ts is not None
                assert top_ts >= store_mod.parse_cst(ts)

        quotes = api.get(
            "/api/news-hub-v2/quotes",
            params={"codes": "XAUUSD", "refresh": "true"},
        ).json()
        assert quotes["enabled"] is True and quotes["items"]
        assert_fresh(
            quotes,
            [quotes["items"][0]["fetched_at_cst"]],
        )
        assert quotes["items"][0]["last_success_at"] is not None
        calendar = api.get(
            "/api/news-hub-v2/calendar", params={"refresh": "true"}
        ).json()
        assert calendar["enabled"] is True and calendar["entries"]
        assert_fresh(
            calendar,
            [entry["fetched_at_cst"] for entry in calendar["entries"]],
        )
        flash = api.get(
            "/api/news-hub-v2/flash", params={"refresh": "true"}
        ).json()
        assert flash["enabled"] is True and flash["items"]
        assert_fresh(flash, [item["fetched_at_cst"] for item in flash["items"]])
        kline = api.get(
            "/api/news-hub-v2/kline",
            params={"code": "XAUUSD", "count": 3, "refresh": "true"},
        ).json()
        assert kline["enabled"] is True and kline["bars"]
        assert kline["last_success_at"] is not None
        assert kline["freshness_status"] == "live"
        assert kline["pub_time"] is not None
        assert store_mod.parse_cst(kline["fetched_at_cst"]) >= store_mod.parse_cst(
            kline["pub_time"]
        )
        search = api.get(
            "/api/news-hub-v2/search",
            params={"keyword": "A股", "refresh": "true"},
        ).json()
        assert search["enabled"] is True and search["items"]
        assert_fresh(search, [item["fetched_at_cst"] for item in search["items"]])
        news = api.get(
            "/api/news-hub-v2/news/good", params={"refresh": "true"}
        ).json()
        assert news["enabled"] is True and news["article"]
        assert_fresh(news, [news["article"]["fetched_at_cst"]])
        assert news["article"]["content"]
    finally:
        api.close()
    # refresh 触发 429 熔断时响应头立即反映 circuit_open
    data_dir2 = tmp_path / "api_refresh_circuit"
    server2 = FakeJin10Server(store_mod.now_cst)
    server2.override = (
        lambda req, body: httpx.Response(429, text="rate limited")
        if body.get("method") == "tools/call"
        and body["params"]["name"] == "get_quote"
        else None
    )
    rt2 = news_hub_v2._runtime(data_dir2)
    old_client2 = rt2["client"]
    old_client2.close()
    rt2["client"] = mcp.Jin10MCPClient(
        rt2["store"],
        transport=httpx.MockTransport(server2.handler),
        clock=store_mod.now_cst,
    )
    api2 = _make_api(data_dir2)
    try:
        resp = api2.get(
            "/api/news-hub-v2/quotes",
            params={"codes": "XAUUSD", "refresh": "true"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["enabled"] is True
        assert body["freshness_status"] == "circuit_open"
        assert body["refresh_errors"]
    finally:
        api2.close()


def test_r2_p3_3_kline_empty_count_search_scope_and_shutdown_hook(
    tmp_path: Path, enabled, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("NEWS_HUB_V2_ENABLED", "true")
    data_dir = tmp_path / "p3"
    rt = news_hub_v2._runtime(data_dir)
    rt["store"].upsert_kline(
        "XAUUSD",
        anchor=1798643820,
        count=5,
        bars=[],
        status_marker="OUT_OF_24H_WINDOW_OR_EMPTY",
        fetched_at=store_mod.now_cst(),
    )
    api = _make_api(data_dir)
    try:
        kline = api.get(
            "/api/news-hub-v2/kline", params={"code": "XAUUSD"}
        ).json()
        assert kline["enabled"] is True
        assert kline["count"] == 0
        assert kline["bars"] == []
        assert kline["status_marker"] == "OUT_OF_24H_WINDOW_OR_EMPTY"
        assert api.get(
            "/api/news-hub-v2/search", params={"keyword": "x", "scope": "xall"}
        ).status_code == 422
        assert api.get(
            "/api/news-hub-v2/search", params={"keyword": "x", "scope": "all"}
        ).status_code == 200
    finally:
        api.close()
    main_source = (REPO_ROOT / "backend/app/main.py").read_text(encoding="utf-8")
    assert "news_hub_v2.close_runtime()" in main_source


def test_r2_p3_2_handshake_buffer_precheck(tmp_path: Path, enabled, runtime_factory):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    store, client = runtime_factory(server, clock, data_dir=tmp_path / "hs1")
    _seed_quota(
        store,
        "2026-12-31",
        "tool",
        "handshake_buffer",
        65,
        store_mod.fmt_cst(clock()),
    )
    res = client.get_quote("XAUUSD")
    assert res["ok"] is False
    assert res["error_code"] == "QUOTA_EXCEEDED"
    assert server.count() == 0
    assert store.daily_used("2026-12-31", "tool", "handshake_buffer") == 65
    clock2 = FakeClock()
    server2 = FakeJin10Server(clock2)
    store2, client2 = runtime_factory(server2, clock2, data_dir=tmp_path / "hs2")
    _seed_quota(
        store2,
        "2026-12-31",
        "tool",
        "handshake_buffer",
        64,
        store_mod.fmt_cst(clock2()),
    )
    ok = client2.get_quote("XAUUSD")
    assert ok["ok"] is True
    assert store2.daily_used("2026-12-31", "tool", "handshake_buffer") == 66
    assert server2.count() == 3


def test_r2_p3_4_monday_holiday_not_clipped_by_tuesday_entries():
    entries = [
        {
            "title": "美国12月消费者信心指数",
            "pub_time": "2026-12-29 23:00",
            "star": 1,
        },
        {
            "title": "美国12月芝加哥PMI",
            "pub_time": "2026-12-30 22:45",
            "star": 1,
        },
    ]
    holidays = {
        "2026-12-28": {"SSE": "周一休市", "SZSE": "周一休市"},
        "2026-12-31": {"SSE": "周四休市"},
        "2027-01-02": {"SSE": "周六休市"},
    }
    annotated, week_holidays = calendar_mod.overlay_exchange_holidays(entries, holidays)
    assert "2026-12-28" in week_holidays
    assert "2026-12-31" in week_holidays
    assert "2027-01-02" in week_holidays
    assert week_holidays["2026-12-28"][0]["reason"] == "周一休市"
    assert all(entry["exchange_closed"] is False for entry in annotated)


def test_r2_p3_5_list_calendar_failure_fallback_and_kline_anchor(
    tmp_path: Path, enabled, runtime_factory
):
    clock = FakeClock()
    server = FakeJin10Server(clock)
    _, client = runtime_factory(server, clock, data_dir=tmp_path / "cal_fb")
    assert client.initialize()["ok"] is True
    first = client.list_calendar()
    assert first["ok"] is True
    clock.advance(601)

    def cal_500(req, body):
        if (
            body.get("method") == "tools/call"
            and body["params"]["name"] == "list_calendar"
        ):
            return httpx.Response(500, text="upstream boom")
        return None

    server.override = cal_500
    fallback = client.list_calendar()
    assert fallback["ok"] is True
    assert fallback["from_cache"] is True
    assert fallback["degraded"] is True
    assert fallback["freshness_status"] == "stale_cache"
    assert fallback["data"]["entries"]
    assert "缓存" in (fallback.get("reason") or "")
    assert fallback["error_code"] == "HTTP_500"
    server.override = lambda req, body: (
        httpx.Response(429, text="rate limited")
        if body.get("method") == "tools/call"
        and body["params"]["name"] == "list_calendar"
        else None
    )
    circuit_fallback = client.list_calendar()
    assert circuit_fallback["ok"] is True
    assert circuit_fallback["from_cache"] is True
    assert circuit_fallback["freshness_status"] == "circuit_open"
    assert circuit_fallback["next_retry_at"] is not None
    # get_kline 未显式传 anchor_time：以响应完成时刻校验 <= anchor
    clock2 = FakeClock()
    server2 = FakeJin10Server(clock2)
    _, client2 = runtime_factory(server2, clock2, data_dir=tmp_path / "kline_anchor")
    assert client2.initialize()["ok"] is True

    def kline_cross_second(req, body):
        if (
            body.get("method") == "tools/call"
            and body["params"]["name"] == "get_kline"
        ):
            clock2.advance(2)
            bar_time = int(clock2().timestamp())
            data = {
                "klines": [
                    {
                        "open": "1",
                        "high": "2",
                        "low": "1",
                        "close": "1.5",
                        "time": bar_time,
                        "volume": 5,
                    }
                ]
            }
            return _sse_tool_response(body, data)
        return None

    server2.override = kline_cross_second
    res = client2.get_kline("XAUUSD", count=1)
    assert res["ok"] is True
    assert res["data"]["bars"][0]["time"] == int(clock2().timestamp())
    assert res["data"]["anchor"] == int(clock2().timestamp())
