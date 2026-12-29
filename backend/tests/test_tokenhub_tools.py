"""TokenHub 搜索/网页抓取配置：Fetch 兜底切换、密钥脱敏、搜索提供方与优先级。"""

from __future__ import annotations

import importlib.util
import json
import logging
import sys
import types
from pathlib import Path

import httpx
import pytest

from app.config import settings
from app.news import etf_flow, mp_fetch
from app.news.mp_fetch import FetchFallbackError, fetch_article, redaction_secrets

_ROOT = Path(__file__).resolve().parents[2]
_VENDOR = _ROOT / "vendor" / "daily_stock_analysis"
_FIXTURES = Path(__file__).parent / "fixtures" / "etf_flow"
_LONG = (
    "https://mp.weixin.qq.com/s?__biz=MzkzMjYzNDk5NQ%3D%3D&mid=2247490079&idx=1"
    "&sn=2c4167ebf6a527f91b54fb5c3668ba60"
)
_FETCH_ENV = (
    "ETF_FLOW_FETCH_FALLBACK",
    "ETF_FLOW_FETCH_PROVIDER",
    "ETF_FLOW_FETCH_URL",
    "ETF_FLOW_FETCH_API_KEY",
    "DEEPSEEK_API_KEY",
    "TOKENHUB_API_KEY",
    "TOKENHUB_BASE_URL",
    "TOKENHUB_SEARCH_API_KEY",
    "TOKENHUB_SEARCH_ENABLED",
    "TOKENHUB_SEARCH_TIMEOUT",
    "TOKENHUB_SEARCH_MAX_RESULTS",
    "TOKENHUB_SEARCH_NEED_CONTENT",
    "AI_API_KEY",
    "AI_BASE_URL",
)


def _fixture(name: str) -> dict:
    return json.loads((_FIXTURES / name).read_text(encoding="utf-8"))


class Resp:
    def __init__(self, payload=None, status=200, text=""):
        self._payload = payload
        self.status_code = status
        self.text = text
        self.content = text.encode("utf-8")
        self.headers = {"content-type": "application/json"}

    def json(self):
        if self._payload is None:
            raise ValueError("not json")
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"http {self.status_code}")


class FetchClient:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls: list[dict] = []

    def post(self, url, headers=None, json=None, timeout=None):
        self.calls.append(
            {"url": url, "headers": dict(headers or {}), "json": json, "timeout": timeout}
        )
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def close(self):
        pass


@pytest.fixture
def clean_fetch_env(tmp_path, monkeypatch):
    for name in _FETCH_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "etf_flow_fetch_fallback", "")
    monkeypatch.setattr(settings, "etf_flow_fetch_provider", "")
    monkeypatch.setattr(settings, "etf_flow_fetch_url", "")
    monkeypatch.setattr(settings, "etf_flow_fetch_api_key", "")
    monkeypatch.setattr(settings, "deepseek_api_key", "")
    monkeypatch.setattr(settings, "tokenhub_api_key", "")
    monkeypatch.setattr(settings, "tokenhub_base_url", "https://tokenhub.tencentmaas.com/v1")
    monkeypatch.setattr(settings, "tokenhub_search_enabled", "")
    monkeypatch.setattr(settings, "tokenhub_search_api_key", "")
    monkeypatch.setattr(settings, "tokenhub_search_timeout", 20.0)
    monkeypatch.setattr(settings, "tokenhub_search_max_results", 5)
    monkeypatch.setattr(settings, "tokenhub_search_need_content", "")
    monkeypatch.setattr(settings, "ai_api_key", "")
    monkeypatch.setattr(settings, "ai_base_url", "https://api.deepseek.com/v1")
    return tmp_path


def test_fetch_default_deepseek_unchanged(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-deepseek-legacy-123456")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    client = FetchClient([Resp(_fixture("deepseek_fetch_table.json"))])
    fetched = fetch_article(_LONG, client, data_dir=clean_fetch_env)
    assert "| 512480 | 半导体ETF |" in fetched["content"]
    call = client.calls[0]
    assert call["url"] == mp_fetch.FETCH_URL
    assert call["headers"]["Authorization"] == "Bearer sk-deepseek-legacy-123456"
    assert call["json"] == {"url": _LONG}
    assert call["timeout"] == mp_fetch.FETCH_TIMEOUT


def test_fetch_tokenhub_provider_reuses_tokenhub_key(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-secret-123456")
    monkeypatch.setenv("TOKENHUB_BASE_URL", "https://tokenhub.tencentmaas.com/v1")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    client = FetchClient([Resp(_fixture("deepseek_fetch_table.json"))])
    fetch_article(_LONG, client, data_dir=clean_fetch_env)
    call = client.calls[0]
    assert call["url"] == "https://tokenhub.tencentmaas.com/v1/tools/fetch"
    assert call["headers"]["Authorization"] == "Bearer sk-tokenhub-secret-123456"
    assert mp_fetch.fallback_ready() is True


def test_fetch_ai_provider_reuses_ai_base_and_key(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("AI_BASE_URL", "https://ai.example.test/v1")
    monkeypatch.setenv("AI_API_KEY", "sk-ai-secret-abcdef")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "ai")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    client = FetchClient([Resp(_fixture("deepseek_fetch_table.json"))])
    fetch_article(_LONG, client, data_dir=clean_fetch_env)
    call = client.calls[0]
    assert call["url"] == "https://ai.example.test/v1/tools/fetch"
    assert call["headers"]["Authorization"] == "Bearer sk-ai-secret-abcdef"


def test_fetch_ai_provider_reads_saved_secrets_config(clean_fetch_env, monkeypatch):
    from app import secrets_store

    secrets_store.save(
        {
            "ai_base_url": "https://saved-ai.example/v1",
            "ai_api_key": "sk-saved-ai-secret-654321",
        }
    )
    monkeypatch.delenv("AI_BASE_URL", raising=False)
    monkeypatch.delenv("AI_API_KEY", raising=False)
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "ai")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    assert mp_fetch.ai_base_url() == "https://saved-ai.example/v1"
    assert mp_fetch.ai_api_key() == "sk-saved-ai-secret-654321"
    client = FetchClient([Resp(_fixture("deepseek_fetch_table.json"))])
    fetch_article(_LONG, client, data_dir=clean_fetch_env)
    call = client.calls[0]
    assert call["url"] == "https://saved-ai.example/v1/tools/fetch"
    assert call["headers"]["Authorization"] == "Bearer sk-saved-ai-secret-654321"


def test_fetch_explicit_url_and_key_override_provider(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-secret-123456")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    monkeypatch.setenv("ETF_FLOW_FETCH_URL", "https://custom.fetch.example/v9/fetch")
    monkeypatch.setenv("ETF_FLOW_FETCH_API_KEY", "sk-explicit-secret-777777")
    client = FetchClient([Resp(_fixture("deepseek_fetch_table.json"))])
    fetch_article(_LONG, client, data_dir=clean_fetch_env)
    call = client.calls[0]
    assert call["url"] == "https://custom.fetch.example/v9/fetch"
    assert call["headers"]["Authorization"] == "Bearer sk-explicit-secret-777777"

    monkeypatch.setenv("ETF_FLOW_FETCH_URL", "ftp://bad.example/fetch")
    bad = FetchClient([])
    with pytest.raises(FetchFallbackError, match="地址配置无效"):
        fetch_article(_LONG, bad, data_dir=clean_fetch_env)
    assert bad.calls == []

    monkeypatch.delenv("ETF_FLOW_FETCH_URL")
    monkeypatch.delenv("ETF_FLOW_FETCH_API_KEY")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "bogus")
    with pytest.raises(FetchFallbackError, match="提供方配置无效"):
        fetch_article(_LONG, bad, data_dir=clean_fetch_env)


def test_fetch_tokenhub_timeout_5xx_4xx_and_redaction(
    clean_fetch_env, monkeypatch, caplog
):
    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-secret-987654")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    caplog.set_level(logging.DEBUG)
    good = _fixture("deepseek_fetch_table.json")

    timeout_client = FetchClient([httpx.ReadTimeout("slow"), Resp(good)])
    fetch_article(_LONG, timeout_client, data_dir=clean_fetch_env)
    assert len(timeout_client.calls) == 2
    assert timeout_client.calls[1]["json"]["url"].startswith(
        "https://mp.weixin.qq.com/s?__biz=MzkzMjYzNDk5NQ==&"
    )

    five_xx = FetchClient([Resp(text="busy", status=503), Resp(good)])
    fetch_article(_LONG, five_xx, data_dir=clean_fetch_env)
    assert len(five_xx.calls) == 2

    four_xx = FetchClient(
        [Resp({"error": "bad key sk-tokenhub-secret-987654"}, status=401)]
    )
    with pytest.raises(FetchFallbackError, match="TokenHub fetch http 401"):
        fetch_article(_LONG, four_xx, data_dir=clean_fetch_env)
    assert len(four_xx.calls) == 1
    assert "sk-tokenhub-secret-987654" not in caplog.text
    assert "TokenHub fetch" in caplog.text
    assert "DeepSeek fetch" not in caplog.text


def test_fetch_requires_provider_key_message(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    with pytest.raises(FetchFallbackError, match="TOKENHUB_API_KEY"):
        fetch_article(_LONG, FetchClient([]), data_dir=clean_fetch_env)


def test_fallback_ready_validates_provider_and_url(clean_fetch_env, monkeypatch):
    from app.api.settings import get_settings

    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-deepseek-legacy-123456")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")
    assert mp_fetch.fallback_ready() is True

    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "bogus")
    assert mp_fetch.fallback_ready() is False
    assert get_settings()["web_tools"]["fetch_ready"] is False

    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-secret-123456")
    assert mp_fetch.fallback_ready() is True
    monkeypatch.setenv("ETF_FLOW_FETCH_URL", "ftp://bad.example/fetch")
    assert mp_fetch.fallback_ready() is False
    assert get_settings()["web_tools"]["fetch_ready"] is False
    monkeypatch.setenv("ETF_FLOW_FETCH_URL", "https://custom.fetch.example/v1/fetch")
    assert mp_fetch.fallback_ready() is True


def test_fetch_redaction_covers_all_credentials(clean_fetch_env, monkeypatch):
    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-secret-aaaaaa")
    monkeypatch.setenv("AI_API_KEY", "sk-ai-secret-bbbbbb")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-deepseek-secret-cccccc")
    monkeypatch.setenv("ETF_FLOW_FETCH_API_KEY", "sk-explicit-secret-dddddd")
    secrets = redaction_secrets()
    assert set(secrets) == {
        "sk-tokenhub-secret-aaaaaa",
        "sk-ai-secret-bbbbbb",
        "sk-deepseek-secret-cccccc",
        "sk-explicit-secret-dddddd",
    }
    raw = "fail " + " ".join(secrets) + " Bearer abcdef https://x.test/?access_token=SECRET"
    redacted = etf_flow._public_error(RuntimeError(raw))
    for secret in secrets:
        assert secret not in redacted
    assert "Bearer ***" in redacted
    assert "access_token=***" in redacted


def test_tokenhub_search_config_defaults_and_bounds(clean_fetch_env, monkeypatch):
    assert mp_fetch.fetch_provider() == "deepseek"
    assert mp_fetch.tokenhub_base_url() == "https://tokenhub.tencentmaas.com/v1"
    assert mp_fetch.tokenhub_search_enabled() is False
    assert mp_fetch.tokenhub_search_timeout() == 20.0
    assert mp_fetch.tokenhub_search_max_results() == 5
    assert mp_fetch.tokenhub_search_need_content() is False
    assert mp_fetch.tokenhub_search_api_key() == ""

    monkeypatch.setenv("TOKENHUB_API_KEY", "sk-tokenhub-shared-111111")
    assert mp_fetch.tokenhub_search_api_key() == "sk-tokenhub-shared-111111"
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", "sk-tokenhub-search-222222")
    assert mp_fetch.tokenhub_search_api_key() == "sk-tokenhub-search-222222"
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", " , ")
    assert mp_fetch.tokenhub_search_api_key() == "sk-tokenhub-shared-111111"

    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_SEARCH_NEED_CONTENT", "1")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "oops")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "999")
    assert mp_fetch.tokenhub_search_enabled() is True
    assert mp_fetch.tokenhub_search_need_content() is True
    assert mp_fetch.tokenhub_search_timeout() == 20.0
    assert mp_fetch.tokenhub_search_max_results() == 50
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "12.5")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "0")
    assert mp_fetch.tokenhub_search_timeout() == 12.5
    assert mp_fetch.tokenhub_search_max_results() == 1
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "0.5")
    assert mp_fetch.tokenhub_search_timeout() == 20.0


def test_settings_web_tools_status_is_masked(clean_fetch_env, monkeypatch):
    from app.api.settings import get_settings

    tokenhub_key = "sk-tokenhub-shared-123456"
    search_key = "sk-tokenhub-search-abcdef"
    monkeypatch.setenv("TOKENHUB_API_KEY", tokenhub_key)
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", search_key)
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "15")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "8")
    monkeypatch.setenv("TOKENHUB_SEARCH_NEED_CONTENT", "true")
    monkeypatch.setenv("ETF_FLOW_FETCH_PROVIDER", "tokenhub")
    monkeypatch.setenv("ETF_FLOW_FETCH_FALLBACK", "true")

    payload = get_settings()
    block = payload["web_tools"]
    assert block["fetch_provider"] == "tokenhub"
    assert block["fetch_fallback_enabled"] is True
    assert block["fetch_ready"] is True
    assert block["has_fetch_api_key"] is True
    assert block["has_tokenhub_api_key"] is True
    assert block["has_tokenhub_search_api_key"] is True
    assert block["tokenhub_search_enabled"] is True
    assert block["tokenhub_search_timeout_seconds"] == 15.0
    assert block["tokenhub_search_max_results"] == 8
    assert block["tokenhub_search_need_content"] is True
    assert block["fetch_api_key_masked"] == "sk-t••••••3456"
    assert block["tokenhub_api_key_masked"] == "sk-t••••••3456"
    assert block["tokenhub_search_api_key_masked"] == "sk-t••••••cdef"
    dumped = json.dumps(payload, ensure_ascii=False)
    assert tokenhub_key not in dumped
    assert search_key not in dumped


@pytest.fixture
def vendor_search(monkeypatch):
    def put_module(name, *, path=None, **attrs):
        mod = types.ModuleType(name)
        if path is not None:
            mod.__path__ = [str(path)]
        for key, value in attrs.items():
            setattr(mod, key, value)
        monkeypatch.setitem(sys.modules, name, mod)
        return mod

    put_module("newspaper", Article=object, Config=object)
    tenacity = put_module("tenacity")

    def _retry(*_args, **_kwargs):
        def wrap(fn):
            return fn

        return wrap

    tenacity.retry = _retry
    for attr in (
        "stop_after_attempt",
        "wait_exponential",
        "retry_if_exception_type",
        "before_sleep_log",
    ):
        setattr(tenacity, attr, lambda *_a, **_k: None)

    put_module("data_provider", path=_VENDOR / "data_provider")
    put_module("data_provider.us_index_mapping", is_us_index_code=lambda _code: False)
    put_module("src", path=_VENDOR / "src")
    put_module(
        "src.config",
        NEWS_STRATEGY_WINDOWS={"short": 3},
        normalize_news_strategy_profile=lambda _value: "short",
        resolve_news_window_days=lambda **_kwargs: 3,
    )
    put_module("src.data", path=_VENDOR / "src" / "data")
    put_module(
        "src.data.stock_mapping",
        canonicalize_foreign_stock_code=lambda code: code,
        foreign_stock_english_aliases=lambda *_a, **_k: {},
    )
    put_module("src.services", path=_VENDOR / "src" / "services")
    put_module(
        "src.services.run_diagnostics",
        record_provider_run=lambda *_a, **_k: None,
        record_provider_run_started=lambda *_a, **_k: None,
    )
    monkeypatch.delitem(sys.modules, "src.search_service", raising=False)
    spec = importlib.util.spec_from_file_location(
        "src.search_service", _VENDOR / "src" / "search_service.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "src.search_service", module)
    spec.loader.exec_module(module)
    for name in (
        "TOKENHUB_API_KEY",
        "TOKENHUB_SEARCH_API_KEY",
        "TOKENHUB_SEARCH_ENABLED",
        "TOKENHUB_BASE_URL",
        "TOKENHUB_SEARCH_TIMEOUT",
        "TOKENHUB_SEARCH_MAX_RESULTS",
        "TOKENHUB_SEARCH_NEED_CONTENT",
    ):
        monkeypatch.delenv(name, raising=False)
    return module


class _SearchResp:
    def __init__(self, payload=None, payload_raises=False):
        self.status_code = 200
        self._payload = payload
        self._payload_raises = payload_raises
        self.text = ""

    def json(self):
        if self._payload_raises:
            raise ValueError("not-json")
        return self._payload


def test_tokenhub_search_config_parsing(vendor_search, monkeypatch):
    config = vendor_search.tokenhub_search_config()
    assert config == {
        "enabled": False,
        "api_keys": [],
        "base_url": "https://tokenhub.tencentmaas.com/v1",
        "timeout": 20.0,
        "max_results": 5,
        "need_content": False,
    }
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", "key-a, key-b")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "oops")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "999")
    monkeypatch.setenv("TOKENHUB_SEARCH_NEED_CONTENT", "yes")
    config = vendor_search.tokenhub_search_config()
    assert config["enabled"] is True
    assert config["api_keys"] == ["key-a", "key-b"]
    assert config["timeout"] == 20.0
    assert config["max_results"] == 50
    assert config["need_content"] is True
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", "search-1,search-2")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "12.5")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "0")
    monkeypatch.setenv("TOKENHUB_BASE_URL", "https://tokenhub.example/v2/")
    config = vendor_search.tokenhub_search_config()
    assert config["api_keys"] == ["search-1", "search-2"]
    assert config["timeout"] == 12.5
    assert config["max_results"] == 1
    assert config["base_url"] == "https://tokenhub.example/v2"
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", " , ")
    monkeypatch.setenv("TOKENHUB_API_KEY", "shared-1, shared-2")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "0.5")
    config = vendor_search.tokenhub_search_config()
    assert config["api_keys"] == ["shared-1", "shared-2"]
    assert config["timeout"] == 20.0


def test_tokenhub_search_provider_parses_results_and_request(
    vendor_search, monkeypatch
):
    key = "sk-tokenhub-search-secret-0001"
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", key)
    monkeypatch.setenv("TOKENHUB_BASE_URL", "https://tokenhub.example/v1")
    monkeypatch.setenv("TOKENHUB_SEARCH_TIMEOUT", "12")
    monkeypatch.setenv("TOKENHUB_SEARCH_MAX_RESULTS", "2")
    monkeypatch.setenv("TOKENHUB_SEARCH_NEED_CONTENT", "true")
    calls: list[dict] = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append({"url": url, "headers": headers, "json": json, "timeout": timeout})
        return _SearchResp(
            {
                "type": "text",
                "results": [
                    {
                        "title": "标题一",
                        "site_name": "证券时报",
                        "date": "2026-12-29",
                        "url": "https://example.test/a",
                        "summary": "摘要一" * 200,
                    },
                    {
                        "title": "标题二",
                        "site_name": "",
                        "url": "https://www.example.org/b",
                        "snippet": "摘要二",
                    },
                    {"title": "标题三", "url": "https://example.test/c", "content": "正文"},
                ],
            }
        )

    monkeypatch.setattr(vendor_search.requests, "post", fake_post)
    service = vendor_search.SearchService()
    assert [p.name for p in service._providers] == ["TokenHub"]
    provider = service._providers[0]
    assert isinstance(provider, vendor_search.TokenHubSearchProvider)
    response = provider.search("腾讯云 TokenHub", max_results=5)
    assert response.success is True
    assert response.provider == "TokenHub"
    assert len(calls) == 1
    call = calls[0]
    assert call["url"] == "https://tokenhub.example/v1/tools/search"
    assert call["headers"] == {
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
    }
    assert call["json"] == {
        "query": "腾讯云 TokenHub",
        "count": 2,
        "need_content": True,
    }
    assert call["timeout"] == 12.0
    assert len(response.results) == 2
    first, second = response.results
    assert first.title == "标题一"
    assert first.source == "证券时报"
    assert first.published_date == "2026-12-29"
    assert first.url == "https://example.test/a"
    assert first.snippet.startswith("摘要一") and len(first.snippet) == 500
    assert second.source == "example.org"
    assert second.snippet == "摘要二"


def test_tokenhub_search_empty_results_and_errors(vendor_search, monkeypatch, caplog):
    key = "sk-tokenhub-search-secret-9999"
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", key)
    monkeypatch.setenv("TOKENHUB_BASE_URL", "https://tokenhub.example/v1")
    service = vendor_search.SearchService()
    provider = service._providers[0]
    caplog.set_level(logging.DEBUG)

    monkeypatch.setattr(
        vendor_search.requests, "post", lambda *a, **k: _SearchResp({"type": "text", "results": []})
    )
    empty = provider.search("nothing", max_results=3)
    assert empty.success is True and empty.results == []

    def _raise(exc):
        def _inner(*_a, **_k):
            raise exc

        return _inner

    monkeypatch.setattr(
        vendor_search.requests,
        "post",
        _raise(vendor_search.requests.exceptions.Timeout("slow")),
    )
    timed_out = provider.search("slow", max_results=3)
    assert timed_out.success is False
    assert timed_out.error_message == "请求超时"

    monkeypatch.setattr(
        vendor_search.requests,
        "post",
        lambda *a, **k: _SearchResp({"error": f"bad key {key}"}, payload_raises=True),
    )
    bad_json = provider.search("bad-json", max_results=3)
    assert bad_json.success is False
    assert key not in (bad_json.error_message or "")

    def fake_401(*_args, **_kwargs):
        resp = _SearchResp({"error": "denied"})
        resp.status_code = 401
        resp.text = f"unauthorized Bearer {key} {key}"
        return resp

    monkeypatch.setattr(vendor_search.requests, "post", fake_401)
    unauthorized = provider.search("denied", max_results=3)
    assert unauthorized.success is False
    assert unauthorized.error_message.startswith("HTTP 401")
    assert key not in (unauthorized.error_message or "")
    assert "Bearer ***" in (unauthorized.error_message or "")

    monkeypatch.setattr(
        vendor_search.requests,
        "post",
        lambda *a, **k: _SearchResp({"type": "text", "results": {"bad": "shape"}}),
    )
    bad_shape = provider.search("shape", max_results=3)
    assert bad_shape.success is False

    provider._record_error(key)
    assert key not in caplog.text
    assert key[:8] not in caplog.text


def test_tokenhub_search_need_content_and_content_fallback(vendor_search, monkeypatch):
    key = "sk-tokenhub-search-secret-0002"
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", key)
    base_url = "https://tokenhub.example/v1"
    monkeypatch.setenv("TOKENHUB_BASE_URL", base_url)
    payload = {
        "type": "text",
        "results": [
            {
                "title": "有摘要也有正文",
                "url": "https://example.test/1",
                "site_name": "证券时报",
                "summary": "摘要",
                "snippet": "片段",
                "content": "正文内容" * 200,
            },
            {
                "title": "仅正文",
                "url": "https://example.test/2",
                "summary": "",
                "snippet": "",
                "content": "回退正文",
            },
        ],
    }
    monkeypatch.setattr(
        vendor_search.requests, "post", lambda *a, **k: _SearchResp(payload)
    )
    monkeypatch.setenv("TOKENHUB_SEARCH_NEED_CONTENT", "true")
    provider_on = vendor_search.TokenHubSearchProvider(
        ["key"], base_url=base_url, need_content=True
    )
    response_on = provider_on.search("query", max_results=2)
    assert response_on.success is True
    assert response_on.results[0].snippet.startswith("正文内容")
    assert len(response_on.results[0].snippet) == 500
    assert "摘要" not in response_on.results[0].snippet

    provider_off = vendor_search.TokenHubSearchProvider(
        ["key"], base_url=base_url, need_content=False
    )
    response_off = provider_off.search("query", max_results=2)
    assert response_off.success is True
    assert response_off.results[0].snippet == "摘要"
    assert response_off.results[1].snippet == "回退正文"


def test_tokenhub_search_url_validation_dedupe_and_userinfo_redaction(
    vendor_search, monkeypatch
):
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", "tokenhub-key")
    calls: list[str] = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(url)
        return _SearchResp({"type": "text", "results": []})

    monkeypatch.setattr(vendor_search.requests, "post", fake_post)
    monkeypatch.setenv("TOKENHUB_BASE_URL", "https://tokenhub.example/v1/tools/search/")
    provider = vendor_search.TokenHubSearchProvider(
        ["tokenhub-key"], base_url="https://tokenhub.example/v1/tools/search/"
    )
    assert provider.is_available is True
    assert provider._search_url == "https://tokenhub.example/v1/tools/search"
    result = provider.search("q", max_results=1)
    assert result.success is True
    assert calls == ["https://tokenhub.example/v1/tools/search"]

    for bad_url in (
        "ftp://tokenhub.example/v1",
        "https://alice:secret@tokenhub.example/v1",
        "not-a-url",
    ):
        monkeypatch.setenv("TOKENHUB_BASE_URL", bad_url)
        bad = vendor_search.TokenHubSearchProvider(["tokenhub-key"], base_url=bad_url)
        assert bad.is_available is False
        monkeypatch.setattr(
            vendor_search.requests,
            "post",
            lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("should not call")),
        )
        no_call = bad.search("q", max_results=1)
        assert no_call.success is False
        assert no_call.error_message == "TOKENHUB_BASE_URL 无效"
        service = vendor_search.SearchService(bocha_keys=["bocha-key"])
        assert [p.name for p in service._providers] == ["Bocha"]

    safe = vendor_search.TokenHubSearchProvider._safe_error(
        "proxy http://alice:secret@host.example/x failed", "tokenhub-key"
    )
    assert "alice" not in safe
    assert "secret" not in safe
    assert "http://***@host.example/x" in safe


def test_tokenhub_priority_and_default_off(vendor_search, monkeypatch):
    default_service = vendor_search.SearchService(
        bocha_keys=["bocha-key"], anspire_keys=["anspire-key"]
    )
    assert [p.name for p in default_service._providers] == ["Anspire", "Bocha"]

    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", "tokenhub-key")
    with_anspire = vendor_search.SearchService(
        bocha_keys=["bocha-key"], anspire_keys=["anspire-key"]
    )
    assert [p.name for p in with_anspire._providers] == ["Anspire", "TokenHub", "Bocha"]

    without_anspire = vendor_search.SearchService(bocha_keys=["bocha-key"])
    assert [p.name for p in without_anspire._providers] == ["TokenHub", "Bocha"]

    monkeypatch.delenv("TOKENHUB_API_KEY")
    no_key = vendor_search.SearchService(bocha_keys=["bocha-key"])
    assert [p.name for p in no_key._providers] == ["Bocha"]


def test_tokenhub_failure_falls_back_to_next_provider(vendor_search, monkeypatch):
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    monkeypatch.setenv("TOKENHUB_API_KEY", "tokenhub-key")
    service = vendor_search.SearchService(bocha_keys=["bocha-key"])
    assert [p.name for p in service._providers] == ["TokenHub", "Bocha"]
    tokenhub_provider, bocha_provider = service._providers
    calls: list[str] = []

    def fake_tokenhub(query, api_key, max_results, days=7):
        calls.append("TokenHub")
        return vendor_search.SearchResponse(
            query=query,
            results=[],
            provider="TokenHub",
            success=False,
            error_message="HTTP 500",
        )

    def fake_bocha(query, api_key, max_results, days=7):
        calls.append("Bocha")
        return vendor_search.SearchResponse(
            query=query,
            results=[
                vendor_search.SearchResult(
                    title="公告",
                    snippet="内容",
                    url="https://example.test/news",
                    source="证券时报",
                )
            ],
            provider="Bocha",
            success=True,
        )

    monkeypatch.setattr(tokenhub_provider, "_do_search", fake_tokenhub)
    monkeypatch.setattr(bocha_provider, "_do_search", fake_bocha)
    response = service.search_stock_events("600519", "贵州茅台", event_types=["年报预告"])
    assert response.success is True
    assert response.provider == "Bocha"
    assert calls == ["TokenHub", "Bocha"]


def test_dsa_config_and_registry_cover_tokenhub(monkeypatch):
    monkeypatch.syspath_prepend(str(_VENDOR))
    for name in (
        "ANSPIRE_API_KEYS",
        "BOCHA_API_KEYS",
        "MINIMAX_API_KEYS",
        "TAVILY_API_KEYS",
        "BRAVE_API_KEYS",
        "SERPAPI_API_KEYS",
        "SEARXNG_BASE_URLS",
        "SEARXNG_PUBLIC_INSTANCES_ENABLED",
        "TOKENHUB_API_KEY",
        "TOKENHUB_SEARCH_API_KEY",
        "TOKENHUB_SEARCH_ENABLED",
    ):
        monkeypatch.delenv(name, raising=False)
    import src.config as vendor_config

    cfg = types.SimpleNamespace(
        anspire_api_keys=[],
        bocha_api_keys=[],
        minimax_api_keys=[],
        tavily_api_keys=[],
        brave_api_keys=[],
        serpapi_keys=[],
        has_searxng_enabled=lambda: False,
    )
    capability = vendor_config.Config.has_search_capability_enabled.__get__(cfg)
    assert capability() is False
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "true")
    assert capability() is False
    monkeypatch.setenv("TOKENHUB_API_KEY", " , ")
    assert capability() is False
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", "   ")
    monkeypatch.setenv("TOKENHUB_API_KEY", "  ")
    assert capability() is False
    monkeypatch.setenv("TOKENHUB_SEARCH_API_KEY", " , ")
    monkeypatch.setenv("TOKENHUB_API_KEY", "tokenhub-key")
    assert capability() is True
    monkeypatch.setenv("TOKENHUB_SEARCH_ENABLED", "false")
    assert capability() is False

    import src.core.config_registry as registry

    for key in ("TOKENHUB_API_KEY", "TOKENHUB_SEARCH_API_KEY"):
        field = registry.get_field_definition(key)
        assert field["is_sensitive"] is True
        assert field["ui_control"] == "password"
        assert field["is_editable"] is True
    for key in (
        "TOKENHUB_BASE_URL",
        "TOKENHUB_SEARCH_ENABLED",
        "TOKENHUB_SEARCH_TIMEOUT",
        "TOKENHUB_SEARCH_MAX_RESULTS",
        "TOKENHUB_SEARCH_NEED_CONTENT",
    ):
        field = registry.get_field_definition(key)
        assert field["is_sensitive"] is False
        assert field["is_editable"] is True
    timeout_field = registry.get_field_definition("TOKENHUB_SEARCH_TIMEOUT")
    assert timeout_field["data_type"] == "number"
    assert timeout_field["ui_control"] == "number"
    assert timeout_field["validation"] == {"min": 1, "max": 600}
    schema_keys = {
        field["key"]
        for category in registry.build_schema_response()["categories"]
        for field in category["fields"]
    }
    assert {
        "TOKENHUB_API_KEY",
        "TOKENHUB_SEARCH_API_KEY",
        "TOKENHUB_BASE_URL",
        "TOKENHUB_SEARCH_ENABLED",
        "TOKENHUB_SEARCH_TIMEOUT",
        "TOKENHUB_SEARCH_MAX_RESULTS",
        "TOKENHUB_SEARCH_NEED_CONTENT",
    } <= schema_keys


def test_env_example_documents_tokenhub_without_real_keys():
    text = (_ROOT / ".env.example").read_text(encoding="utf-8")
    for name in (
        "TOKENHUB_API_KEY=",
        "TOKENHUB_BASE_URL=",
        "TOKENHUB_SEARCH_ENABLED=",
        "TOKENHUB_SEARCH_API_KEY=",
        "TOKENHUB_SEARCH_TIMEOUT=",
        "TOKENHUB_SEARCH_MAX_RESULTS=",
        "TOKENHUB_SEARCH_NEED_CONTENT=",
        "ETF_FLOW_FETCH_PROVIDER=",
        "ETF_FLOW_FETCH_URL=",
        "ETF_FLOW_FETCH_API_KEY=",
    ):
        assert name in text
    assert "sk-" not in text
