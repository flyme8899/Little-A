"""自定义数据源凭据脱敏 (P1-1) 与 429 Retry-After 退避 (P1-2) 回归测试。

全部使用 MockTransport / monkeypatch, sleep 与时钟均 mock, 零真实外网与零真实等待。
"""
from __future__ import annotations

import base64
import gzip
import json
import logging
import math
import traceback
import zlib
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from email.utils import format_datetime
from urllib.parse import parse_qs, quote, quote_plus, urlsplit

import httpx
import pytest

import app.data_providers.custom.provider as provider_mod
from app.data_providers.custom.config import AuthConfig, CustomSourceConfig, DatasetConfig
from app.data_providers.custom.provider import (
    _RATE_LIMIT_MAX_RETRIES,
    GenericHTTPProvider,
    _rate_limit_wait,
    mask_sensitive_text,
    mask_url_credentials,
)

SECRET = "s3cr3t-query-token-value"
CUSTOM_PARAM = "custom_auth_key"
SOURCE_URL = "https://quote.example/api/daily"


def _config(*, param: str = CUSTOM_PARAM, auth_type: str = "query", header: str = "Authorization"):
    return CustomSourceConfig(
        name="redact_test",
        display_name="Redact Test",
        auth=AuthConfig(type=auth_type, token_env="CUSTOM_TEST_TOKEN", param=param, header=header),
        datasets={
            "daily": DatasetConfig(
                url=SOURCE_URL,
                response_path="data",
                batch=100,
                field_map={"symbol": "symbol"},
            ),
            "adj_factor": DatasetConfig(
                url=SOURCE_URL,
                response_path="data",
                batch=2,
            ),
        },
    )


def _make_provider(
    monkeypatch: pytest.MonkeyPatch,
    handler,
    *,
    sleep_recorder: list[float] | None = None,
    **cfg_kwargs,
) -> GenericHTTPProvider:
    monkeypatch.setenv("CUSTOM_TEST_TOKEN", SECRET)
    if sleep_recorder is not None:
        monkeypatch.setattr(provider_mod.time, "sleep", sleep_recorder.append)
    else:
        monkeypatch.setattr(provider_mod.time, "sleep", lambda s: None)
    monkeypatch.setattr(provider_mod, "sleep_between_batches", lambda *a, **k: None)
    provider = GenericHTTPProvider(_config(**cfg_kwargs))
    provider._client.close()
    provider._client = httpx.Client(transport=httpx.MockTransport(handler))
    return provider


def _status_error(
    code: int,
    *,
    retry_after_header: str | int | None = None,
    body: dict | bytes | None = None,
    headers: dict | None = None,
) -> httpx.HTTPStatusError:
    hdrs = dict(headers or {})
    if retry_after_header is not None:
        hdrs["Retry-After"] = str(retry_after_header)
    req_url = f"{SOURCE_URL}?token={SECRET}&symbols=000001.SZ"
    req = httpx.Request("GET", req_url)
    if isinstance(body, bytes):
        content = body
    elif body is not None:
        content = json.dumps(body).encode("utf-8")
    else:
        content = b""
    resp = httpx.Response(code, headers=hdrs, content=content, request=req)
    return httpx.HTTPStatusError(
        f"{code} error for url '{req_url}'", request=req, response=resp,
    )


# ── P1-1: redact_url / redact_text 纯函数 ─────────────────────────


def test_redact_url_masks_userinfo_default_keys_and_preserves_non_sensitive():
    secrets = [
        "pw", "abc", "def", "ghi", "jkl", "mno", "pqr", "stu", "vwx", "yz1", "sig1", "sig2",
    ]
    url = (
        "https://user:pw@host:8443/api/daily?token=abc&api_key=def&apikey=ghi&KEY=jkl"
        "&SECRET=mno&access_token=pqr&auth=stu&password=vwx&passwd=yz1"
        "&signature=sig1&sig=sig2&symbols=000001.SZ,600000.SH&start=2026-01-01&period=1d"
    )
    out = mask_url_credentials(url)
    for value in secrets:
        assert value not in out
    assert "user:pw" not in out
    assert "***@host:8443" in out
    assert "/api/daily" in out
    assert "symbols=000001.SZ,600000.SH" in out
    assert "start=2026-01-01" in out
    assert "period=1d" in out


def test_redact_url_custom_param_multi_value_encoded_and_no_query():
    # 自定义参数名大小写不敏感 + 多值重复参数全部遮蔽
    out = mask_url_credentials(
        f"{SOURCE_URL}?{CUSTOM_PARAM}=v1&{CUSTOM_PARAM.upper()}=v2&symbols=000001.SZ",
        extra_param_names=(CUSTOM_PARAM.upper(),),
    )
    assert "v1" not in out and "v2" not in out
    assert "symbols=000001.SZ" in out
    qs = parse_qs(urlsplit(out).query)
    matched = [vals for k, vals in qs.items() if k.lower() == CUSTOM_PARAM.lower()]
    assert len(matched) == 2 and all(vals == ["***"] for vals in matched)

    # 编码后的参数名与编码后的参数值
    out_enc = mask_url_credentials(f"{SOURCE_URL}?t%6Fken=a%26b%3Dc&symbols=000001.SZ")
    assert "a%26b" not in out_enc and "a&b" not in out_enc
    assert parse_qs(urlsplit(out_enc).query)["token"] == ["***"]

    # 无查询串 URL 保留 host/路径、遮蔽 userinfo; 普通 URL 原样
    assert mask_url_credentials("https://u:p@host:8080/api") == "https://***@host:8080/api"
    assert mask_url_credentials("http://host/api") == "http://host/api"
    # 非法 IPv6 括号 URL 不抛异常且不返回原文
    bad = mask_url_credentials("http://[::1?token=supersecret")
    assert "supersecret" not in bad


def test_redact_text_mixed_urls_and_secret_variants_and_empty_secret():
    special = "my secret+/=x"
    text = (
        f"fail http://{SECRET}@a.example/p?token={SECRET}&x=1 and "
        f"https://b.example/q?k={SECRET} and Authorization: Bearer {special} "
        f"enc1={quote(special, safe='')} enc2={quote_plus(special, safe='')}"
    )
    out = mask_sensitive_text(text, extra_param_names=("k",), secret_values=(special, ""))
    assert SECRET not in out
    assert special not in out
    assert quote(special, safe="") not in out
    assert quote_plus(special, safe="") not in out
    assert "a.example/p" in out and "x=1" in out and "https://b.example/q" in out

    # 空字符串密钥绝不能触发全文替换
    plain = "keep every character of this text unchanged"
    assert mask_sensitive_text(plain, extra_param_names=(), secret_values=("",)) == plain


# ── P1-1: 端到端请求失败异常文本 / traceback / caplog ─────────────


def test_403_http_status_error_and_batch_logs_fully_redacted(monkeypatch, caplog):
    seen_params = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen_params.update(dict(request.url.params))
        return httpx.Response(403, json={"detail": "forbidden"})

    provider = _make_provider(monkeypatch, handler)
    try:
        with caplog.at_level(logging.DEBUG):
            df = provider.get_daily(["000001.SZ"], datetime(2026, 1, 1), datetime(2026, 1, 10))
        # 请求确实携带了密钥 (非空断言夹具)
        assert seen_params[CUSTOM_PARAM] == SECRET
        assert df.is_empty()
        assert SECRET not in caplog.text
        assert "custom daily" in caplog.text
        assert "403" in caplog.text
        assert "quote.example" in caplog.text
        assert "symbols" in caplog.text

        # test_dataset 直接上抛 httpx.HTTPStatusError: 类型/状态码/属性契约保留
        caplog.clear()
        with caplog.at_level(logging.DEBUG), pytest.raises(httpx.HTTPStatusError) as excinfo:
            provider.test_dataset("daily")
        err = excinfo.value
        assert err.response.status_code == 403
        assert err.__cause__ is None and err.__context__ is None and err.__suppress_context__ is True
        assert SECRET not in str(err)
        assert err.request is not None and err.response.request is not None
        assert "quote.example" in str(err.request.url) and "token" not in urlsplit(str(err.request.url)).query
        assert "custom_auth_key" in urlsplit(str(err.request.url)).query
        assert SECRET not in str(err.request.url)
        assert SECRET not in str(err.response.request.url)
        assert SECRET not in traceback.format_exc()
        assert SECRET not in caplog.text
        assert "403" in str(err) and "quote.example" in str(err)
    finally:
        provider.close()


@pytest.mark.parametrize("auth_type", ["query", "header", "bearer"])
def test_connect_error_preserves_type_and_masks_secret(monkeypatch, auth_type):
    def handler(request: httpx.Request) -> httpx.Response:
        token_hint = request.url.params.get(CUSTOM_PARAM) or request.headers.get(
            "X-Auth", request.headers.get("Authorization", "")
        )
        raise httpx.ConnectError(f"cannot reach {request.url} auth={token_hint}", request=request)

    provider = _make_provider(monkeypatch, handler, auth_type=auth_type, header="X-Auth")
    try:
        with pytest.raises(httpx.ConnectError) as excinfo:
            provider.test_dataset("daily")
        err = excinfo.value
        assert isinstance(err, httpx.RequestError)
        assert SECRET not in str(err)
        assert SECRET not in traceback.format_exc()
        assert "quote.example" in str(err)
        if err._request is not None:
            assert SECRET not in str(err.request.url)
    finally:
        provider.close()


def test_raw_monkeypatched_exception_log_still_redacted(monkeypatch, caplog):
    provider = _make_provider(monkeypatch, lambda r: httpx.Response(200, json={"data": []}))

    def raw_fail(*args, **kwargs):
        raise RuntimeError(f"boom https://u:p@quote.example/x?{CUSTOM_PARAM}={SECRET}&s=1 {SECRET}")

    monkeypatch.setattr(provider, "_request_rows", raw_fail)
    try:
        with caplog.at_level(logging.WARNING):
            df = provider.get_adj_factors(["000001.SZ"], None, None)
        assert df.is_empty()
        assert SECRET not in caplog.text
        assert "custom adj_factor" in caplog.text and "quote.example" in caplog.text
    finally:
        provider.close()


# ── P1-2: _rate_limit_wait 解析与优先级 ──────────────────────────


def test_rate_limit_wait_header_priority_and_case_insensitive():
    # 响应头优先于 body
    assert _rate_limit_wait(_status_error(429, retry_after_header="7", body={"retry_after": 3})) == 7.0
    # 大小写不敏感响应头 (plain dict / httpx.Headers)
    assert _rate_limit_wait(_status_error(429, headers={"retry-after": "1.5"})) == 1.5
    # 小数、0、负数裁剪到 [0.2, 30.0]
    assert _rate_limit_wait(_status_error(429, retry_after_header="1.25")) == 1.25
    assert _rate_limit_wait(_status_error(429, retry_after_header="0")) == 0.2
    assert _rate_limit_wait(_status_error(429, retry_after_header="-5")) == 0.2
    assert _rate_limit_wait(_status_error(429, retry_after_header="600")) == 30.0


def test_rate_limit_wait_http_date(monkeypatch):
    fixed_now = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)

    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return fixed_now.replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    monkeypatch.setattr(provider_mod, "datetime", _Clock)
    future = format_datetime(fixed_now + timedelta(seconds=8), usegmt=True)
    assert _rate_limit_wait(_status_error(429, retry_after_header=future)) == 8.0
    # 过期 HTTP-date 安全裁剪到 0.2s 下限
    past = format_datetime(fixed_now - timedelta(seconds=30), usegmt=True)
    assert _rate_limit_wait(_status_error(429, retry_after_header=past)) == 0.2


def test_rate_limit_wait_body_fallback_and_invalid_values():
    # 无响应头走 body; 非法响应头回退到有效 body
    assert _rate_limit_wait(_status_error(429, body={"retry_after": 3})) == 3.0
    assert _rate_limit_wait(_status_error(429, retry_after_header="not-a-date", body={"retry_after": 4})) == 4.0
    # 双缺失默认 2.0s
    assert _rate_limit_wait(_status_error(429)) == 2.0
    assert _rate_limit_wait(_status_error(429, retry_after_header="NaN")) == 2.0
    assert _rate_limit_wait(_status_error(429, retry_after_header="inf")) == 2.0
    assert _rate_limit_wait(_status_error(429, retry_after_header="-inf")) == 2.0

    # body 非法值: bool / NaN / inf / 非数值 / 对象 / 非 JSON 全部回退默认 2.0s
    for bad in (True, False, float("nan"), float("inf"), -float("inf"), "abc", None, {"x": 1}, [1]):
        exc = _status_error(429, body={"retry_after": bad})
        wait = _rate_limit_wait(exc)
        assert wait == 2.0 and math.isfinite(wait)
    assert _rate_limit_wait(_status_error(429, body=b"<html>overloaded</html>")) == 2.0
    # body 上限裁剪
    assert _rate_limit_wait(_status_error(429, body={"retry_after": 600})) == 30.0
    # 非 429 一律返回 None
    assert _rate_limit_wait(_status_error(502)) is None
    assert _rate_limit_wait(httpx.ConnectError("boom")) is None
    assert _rate_limit_wait(RuntimeError("429 in text is not http status")) is None


# ── P1-2: _request_rows_retry 配额 / 累计预算 / 非 429 隔离 ────────


def test_429_end_to_end_retry_uses_retry_after_and_redacts(monkeypatch, caplog):
    calls = 0
    sleeps: list[float] = []
    monkeypatch.setattr(provider_mod.time, "sleep", lambda s: sleeps.append(s))

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        assert request.url.params[CUSTOM_PARAM] == SECRET
        if calls <= 2:
            return httpx.Response(429, headers={"Retry-After": "3"}, json={"retry_after": 99})
        return httpx.Response(200, json={"data": [{"symbol": "000001.SZ"}]})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        with caplog.at_level(logging.DEBUG):
            rows = provider._request_rows_retry(provider._dataset("adj_factor"), ["000001.SZ"])
        assert rows == [{"symbol": "000001.SZ"}]
        assert calls == 3
        assert sleeps == [3.0, 3.0]
        assert SECRET not in caplog.text
        assert "429" in caplog.text
    finally:
        provider.close()


def test_429_exhausts_max_4_retries_and_raises_redacted(monkeypatch, caplog):
    calls = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(429, json={"retry_after": 1})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        with caplog.at_level(logging.WARNING), pytest.raises(httpx.HTTPStatusError) as excinfo:
            provider._request_rows_retry(provider._dataset("adj_factor"), ["000001.SZ"])
        assert excinfo.value.response.status_code == 429
        assert calls == _RATE_LIMIT_MAX_RETRIES + 1 == 5
        assert sleeps == [1.0] * _RATE_LIMIT_MAX_RETRIES
        assert SECRET not in str(excinfo.value)
        assert SECRET not in caplog.text
        assert "quote.example" in str(excinfo.value) and "429" in str(excinfo.value)
    finally:
        provider.close()


@pytest.mark.parametrize(
    ("retry_after_val", "expected_sleeps", "expected_calls"),
    [
        (30, [30.0, 30.0], 3),           # 再睡 30 会超过 60 → 停止, 累计恰好 60.0
        (25, [25.0, 25.0], 3),           # 50 + 25 = 75 > 60 → 停止, 累计 50.0 不越界
        (20, [20.0, 20.0, 20.0], 4),     # 恰好 60.0, 第 4 次尝试后停止等待
    ],
)
def test_429_total_wait_budget_hard_cap(monkeypatch, retry_after_val, expected_sleeps, expected_calls):
    sleeps: list[float] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(429, json={"retry_after": retry_after_val})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        with pytest.raises(httpx.HTTPStatusError):
            provider._request_rows_retry(provider._dataset("adj_factor"), ["000001.SZ"])
        assert sleeps == expected_sleeps
        assert sum(sleeps) <= 60.0
        assert calls == expected_calls
    finally:
        provider.close()


def test_non_429_keeps_short_backoff(monkeypatch):
    sleeps: list[float] = []
    provider = _make_provider(
        monkeypatch, lambda r: httpx.Response(502, json={}), sleep_recorder=sleeps,
    )
    try:
        with pytest.raises(httpx.HTTPStatusError) as excinfo:
            provider._request_rows_retry(provider._dataset("adj_factor"), ["000001.SZ"])
        assert excinfo.value.response.status_code == 502
        assert sleeps == [1.0]
    finally:
        provider.close()


@pytest.mark.parametrize(
    ("seq", "expected_calls", "expected_sleeps", "expected_status"),
    [
        # 第 1 个 500 用掉 ordinary=1; 两次 429 走限流配额; 第 2 个 500 ordinary 耗尽 → 抛 500
        ([500, 429, 429, 500, 200], 4, [1.0, 2.0, 2.0], 500),
        # 第 1 个 429 不阻止后续普通 500 走自己的短退避; 后续 429 仍有充足限流配额
        ([429, 500, 429, 429, 200], 5, [2.0, 1.0, 2.0, 2.0], None),
    ],
)
def test_non_429_and_429_quotas_isolated(monkeypatch, seq, expected_calls, expected_sleeps, expected_status):
    idx = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal idx
        code = seq[idx]
        idx += 1
        if code == 429:
            return httpx.Response(429, json={"retry_after": 2})
        return httpx.Response(code, json={"data": [{"symbol": "x"}]})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        if expected_status is None:
            rows = provider._request_rows_retry(provider._dataset("adj_factor"), ["x"], retries=1)
            assert rows == [{"symbol": "x"}]
        else:
            with pytest.raises(httpx.HTTPStatusError) as excinfo:
                provider._request_rows_retry(provider._dataset("adj_factor"), ["x"], retries=1)
            assert excinfo.value.response.status_code == expected_status
        assert idx == expected_calls
        assert sleeps == expected_sleeps
    finally:
        provider.close()


# ── R2: Grok R1 7 项问题根治专项回归 ──────────────────────────────


def _compressed_provider(monkeypatch, handler) -> GenericHTTPProvider:
    provider = _make_provider(monkeypatch, handler, auth_type="query")
    # 让 auth.param 直接用标准 token 名，同时自定义键也覆盖
    provider.config = CustomSourceConfig(
        name=provider.config.name,
        display_name=provider.config.display_name,
        auth=AuthConfig(type="query", token_env="CUSTOM_TEST_TOKEN", param="token"),
        datasets=provider.config.datasets,
    )
    return provider


def test_r2_cleanroom_old_symbols_removed():
    for old_name in ("SENSITIVE_QUERY_KEYS", "_URL_PATTERN", "redact_url", "redact_text"):
        assert not hasattr(provider_mod, old_name)
    assert callable(mask_url_credentials) and callable(mask_sensitive_text)


@pytest.mark.parametrize("encoding", ["gzip", "deflate"])
@pytest.mark.parametrize("status_code", [403, 429])
def test_r2_real_compressed_error_redaction_and_429_quota(monkeypatch, caplog, encoding, status_code):
    echo_url = f"https://u_name:pa(ss)word@quote.example/err?token={SECRET}&symbols=600519"
    raw_json = json.dumps({"detail": echo_url, "retry_after": 2, "echo": echo_url}).encode("utf-8")
    compressed = gzip.compress(raw_json) if encoding == "gzip" else zlib.compress(raw_json)

    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(
            status_code,
            headers={
                "Content-Encoding": encoding,
                "Content-Length": str(len(compressed)),
                "Location": echo_url,
            },
            content=compressed,
        )

    provider = _compressed_provider(monkeypatch, handler)
    sleeps: list[float] = []
    monkeypatch.setattr(provider_mod.time, "sleep", sleeps.append)
    err: httpx.HTTPError | None = None
    tb_text = ""
    try:
        with caplog.at_level(logging.DEBUG):
            try:
                if status_code == 403:
                    provider.test_dataset("daily")
                else:
                    provider._request_rows_retry(provider._dataset("daily"), ["600519.SH"])
            except httpx.HTTPError as caught:
                err = caught
                tb_text = traceback.format_exc()
        assert err is not None, f"{status_code} must raise HTTPError"
        assert isinstance(err, httpx.HTTPStatusError)
        assert err.response.status_code == status_code
        assert err.__cause__ is None and err.__context__ is None
        assert SECRET not in tb_text and "pa(ss)word" not in tb_text and "u_name" not in tb_text
        assert SECRET not in caplog.text and "pa(ss)word" not in caplog.text
        assert SECRET not in str(err) and SECRET not in err.response.text
        assert SECRET not in err.response.headers["location"]
        assert "content-encoding" not in err.response.headers
        if status_code == 403:
            assert calls == 1
            assert "retry-after" not in err.response.headers
            assert SECRET not in str(err.request.url)
            body_obj = err.response.json()
            assert body_obj["retry_after"] == 2
            assert SECRET not in body_obj["detail"]
        else:
            # 真实压缩 body 重建成功 → 429 走完整 4 次限流配额（每次 2s），未退化为 1s 普通重试
            assert calls == 5
            assert sleeps == [2.0] * 4
    finally:
        provider.close()


def test_r2_url_with_parens_and_single_quotes_no_truncation(caplog, monkeypatch):
    u1 = "https://user:pa(ss)word@host/api"
    u2 = "https://user:pa'ss'word@host/api"
    out1 = mask_url_credentials(u1)
    out2 = mask_url_credentials(u2)
    assert "pa(ss)word" not in out1 and "user:" not in out1 and out1 == "https://***@host/api"
    assert "pa'ss'word" not in out2 and "user:" not in out2 and out2 == "https://***@host/api"
    assert mask_url_credentials("https://a:b@host/x?token=1") == "https://***@host/x?token=***"

    embedded = mask_sensitive_text(f"failed at {u1} then ({u2}) and u={u1}")
    assert "pa(ss)word" not in embedded and "pa'ss'word" not in embedded
    assert "host/api" in embedded

    u3 = "https://api.example.com/v1/data(raw)?token=TOPSECRET&symbols=600519"
    out3 = mask_url_credentials(u3)
    assert "TOPSECRET" not in out3
    assert "token=***" in out3
    assert "symbols=600519" in out3
    assert "api.example.com/v1/data(raw)" in out3

    # 异常与 caplog 全链路也无泄露
    def raise_with_url(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"connect failed: {u3} userinfo={u1} q={u2}", request=request)

    provider = _make_provider(monkeypatch, raise_with_url)
    try:
        with caplog.at_level(logging.DEBUG):
            df = provider.get_daily(["600519.SH"], None, None)
        assert df.is_empty()
        assert "TOPSECRET" not in caplog.text and "pa(ss)word" not in caplog.text
        assert "pa'ss'word" not in caplog.text
        assert "symbols=600519" in caplog.text and "api.example.com" in caplog.text
    finally:
        provider.close()


def test_r2_location_header_and_json_body_redacted_retry_after_preserved(monkeypatch, caplog):
    secret_url = f"https://user:pw123@quote.example/redirect?token={SECRET}&next=ok"
    payload = {"error": "overloaded", "login_url": secret_url, "retry_after": 1}
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(
                429,
                headers={"Location": secret_url, "X-Echo-Url": secret_url},
                json=payload,
            )
        return httpx.Response(200, json={"data": [{"symbol": "000001.SZ"}]})

    provider = _make_provider(monkeypatch, handler)
    sleeps: list[float] = []
    monkeypatch.setattr(provider_mod.time, "sleep", sleeps.append)
    try:
        err: httpx.HTTPStatusError | None = None
        try:
            provider._request_rows(provider._dataset("daily"), symbols=["000001.SZ"])
        except httpx.HTTPStatusError as e:
            err = e
        assert err is not None
        assert SECRET not in err.response.headers["location"] and "pw123" not in err.response.headers["location"]
        assert SECRET not in err.response.headers["x-echo-url"]
        assert "quote.example" in err.response.headers["location"]
        assert SECRET not in err.response.text and "pw123" not in err.response.text
        assert err.response.json()["retry_after"] == 1
        assert _rate_limit_wait(err) == 1.0

        calls = 0
        with caplog.at_level(logging.DEBUG):
            rows = provider._request_rows_retry(provider._dataset("daily"), ["000001.SZ"])
        assert rows == [{"symbol": "000001.SZ"}]
        assert sleeps == [1.0]  # body retry_after=1 生效，未被 Location/JSON 脱敏破坏
        assert SECRET not in caplog.text and "pw123" not in caplog.text
    finally:
        provider.close()


def test_r2_full_secret_collection_bare_values_no_leak(monkeypatch, caplog):
    cfg = CustomSourceConfig(
        name="bare_secret_test",
        display_name="Bare Secret",
        auth=AuthConfig(type="query", token_env="CUSTOM_TEST_TOKEN", param=CUSTOM_PARAM),
        datasets={
            "daily": DatasetConfig(
                url="https://url_user:urlpw_secret_777@quote.example/api/daily?api_key=urlquery_key_888",
                method="POST",
                params={"token": "hardcoded-param-token-999", "page": 1},
                body={"filters": [{"api_key": "nested-body-key-555"}, {"auth": {"password": "nested-body-pw-666"}}]},
            ),
        },
    )
    basic_b64 = base64.b64encode(b"url_user:urlpw_secret_777").decode("ascii")
    secrets_to_check = (
        SECRET,
        "urlpw_secret_777",
        "url_user",
        "urlquery_key_888",
        "hardcoded-param-token-999",
        "nested-body-key-555",
        "nested-body-pw-666",
        basic_b64,
    )

    def handler(request: httpx.Request) -> httpx.Response:
        # 非 URL 裸文本回显所有密钥（含无 scheme 的 Basic token），无 query 键名可匹配
        msg = (
            f"raw failure tok={secrets_to_check[4]} | {secrets_to_check[1]} {secrets_to_check[2]} "
            f"{secrets_to_check[3]} {secrets_to_check[4]} {secrets_to_check[5]} "
            f"{secrets_to_check[6]} Basic {basic_b64} {secrets_to_check[0]}"
        )
        raise httpx.ConnectError(msg, request=request)

    monkeypatch.setenv("CUSTOM_TEST_TOKEN", SECRET)
    monkeypatch.setattr(provider_mod.time, "sleep", lambda s: None)
    monkeypatch.setattr(provider_mod, "sleep_between_batches", lambda *a, **k: None)
    provider = GenericHTTPProvider(cfg)
    provider._client.close()
    provider._client = httpx.Client(transport=httpx.MockTransport(handler))
    try:
        with caplog.at_level(logging.DEBUG):
            df = provider.get_daily(["000001.SZ"], None, None)
            assert df.is_empty()
            try:
                provider.test_dataset("daily")
            except httpx.ConnectError as err:
                assert err.__context__ is None
                text_all = str(err) + caplog.text + traceback.format_exc()
            else:
                raise AssertionError("expected ConnectError")
        for s in secrets_to_check:
            assert s not in text_all, f"secret leaked: {s!r}"
        assert "custom daily" in caplog.text and "000001.SZ" in text_all
    finally:
        provider.close()


def test_r2_big_int_retry_after_10_pow_400_no_overflow(monkeypatch):
    # 纯函数级：超大正/负整数与 1e400 科学计数
    assert _rate_limit_wait(_status_error(429, body={"retry_after": 10**400})) == 30.0
    assert _rate_limit_wait(_status_error(429, body={"retry_after": -(10**400)})) == 0.2
    assert _rate_limit_wait(_status_error(429, retry_after_header="1e400")) == 30.0

@pytest.mark.parametrize("val,expected_sleep", [(10**400, 30.0), (-(10**400), 0.2)])
def test_r2_big_int_retry_after_end_to_end(monkeypatch, val, expected_sleep):
    sleeps: list[float] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(429, content=json.dumps({"retry_after": val}).encode())
        return httpx.Response(200, json={"data": [{"symbol": "ok"}]})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        rows = provider._request_rows_retry(provider._dataset("adj_factor"), ["600000.SH"])
        assert rows == [{"symbol": "ok"}]
        assert calls == 2
        assert sleeps == [expected_sleep]
    finally:
        provider.close()


@pytest.mark.parametrize("tail_ok", [False, True])
def test_r2_decimal_budget_8_3_24_1_27_6_exact(monkeypatch, tail_ok):
    waits = [8.3, 24.1, 27.6] if tail_ok else [8.3, 24.1, 27.6, 0.2]
    calls = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if tail_ok and calls == 4:
            return httpx.Response(200, json={"data": [{"symbol": "done"}]})
        val = waits[calls - 1]
        return httpx.Response(429, json={"retry_after": val})

    provider = _make_provider(monkeypatch, handler, sleep_recorder=sleeps)
    try:
        if tail_ok:
            # 8.3 + 24.1 + 27.6 浮点累加为 60.00000000000001，Decimal 必须允许第 3 次等待并成功返回
            rows = provider._request_rows_retry(provider._dataset("adj_factor"), ["600000.SH"])
            assert rows == [{"symbol": "done"}]
            assert calls == 4
        else:
            # 已累计恰好 60.0s，第 4 次再需等待即使 0.2s 也立即停止抛出
            with pytest.raises(httpx.HTTPStatusError):
                provider._request_rows_retry(provider._dataset("adj_factor"), ["600000.SH"])
            assert calls == 4
        assert sleeps == [8.3, 24.1, 27.6]
        assert sum(Decimal(str(x)) for x in sleeps) == Decimal("60.0")
    finally:
        provider.close()


def test_r2_thread_local_log_filter_restored_after_error(monkeypatch, caplog):
    import logging as std_logging

    from app.data_providers.custom import provider as pm

    provider = _make_provider(monkeypatch, lambda r: httpx.Response(403, json={}))
    try:
        provider.test_dataset("daily")
    except httpx.HTTPStatusError:
        pass
    finally:
        provider.close()
    # 请求结束后本线程过滤标记复位，普通日志（其它线程与后续本线程非请求日志）不被吞
    assert getattr(pm._LOG_LOCAL, "quiet_request", False) is False
    with caplog.at_level(std_logging.INFO, logger="httpx"):
        std_logging.getLogger("httpx").info("plain http log after request")
    assert "plain http log after request" in caplog.text
