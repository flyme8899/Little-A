"""Generic HTTP provider for custom market data sources."""
from __future__ import annotations

import base64
import json
import logging
import math
import os
import threading
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote, quote_plus, unquote, unquote_plus, urlsplit

import httpx
import polars as pl

from app.config import settings
from app.data_providers.base import AssetType
from app.data_providers.custom.config import CustomSourceConfig, DatasetConfig
from app.data_providers.custom.mapper import (
    apply_transforms,
    datetime_payload,
    extract_rows,
    map_rows,
)
from app.data_providers.normalizer import normalize_adj_factors, normalize_daily
from app.market_time import cn_now
from app.tickflow.rate_limits import chunked, sleep_between_batches

logger = logging.getLogger(__name__)

_REQUIRED = {
    "daily": {"symbol", "date", "open", "high", "low", "close", "volume", "amount"},
    "adj_factor": {"symbol", "trade_date", "ex_factor"},
    "realtime": {"symbol", "last_price", "prev_close", "open", "high", "low", "volume"},
    "minute": {"symbol", "datetime", "open", "high", "low", "close", "volume", "amount"},
    # full_minute (全量分钟) 与 minute 同形: 当日窗口批量拉取, 字段映射一致
    "full_minute": {"symbol", "datetime", "open", "high", "low", "close", "volume", "amount"},
    # financial 字段由数据源决定, 只要求能映射出 symbol
    "financial": {"symbol"},
}

# 小数制下 change_pct 的物理上限: A股最大涨跌停 30% (+容差)。
# 中位数口径下小数制批次不可能超过该值, 百分制批次(典型中位数 0.5~3)必然超过。
# 仅对 change_pct 有效——amplitude/turnover_rate 的两种单位在数值区间上重叠
# (百分制 0.05 = 0.05% 与小数制 0.05 = 5%), 无物理依据可判。
_PCT_FRACTION_MAX = 0.31

_PCT_COLUMNS = ("change_pct", "amplitude", "turnover_rate")

# ── 凭据脱敏（针对 Little-A-Stock 安全行为需求独立净室编写的自研实现） ──
_MASK = "***"
_QUERY_KEY_BLOCKLIST = frozenset({
    "token", "access_token", "refresh_token", "api_key", "apikey", "api-key",
    "key", "secret", "client_secret", "password", "passwd", "auth",
    "sig", "signature", "credential", "ticket",
})
# 传输压缩与长度头：httpx 读出的 body 已解压，重建响应必须剥掉这些头避免二次解码
_STRIP_TRANSPORT_HEADERS = frozenset({"content-encoding", "content-length", "transfer-encoding"})
# 文本扫描 URL 时的硬终止符：故意不含 () 与单引号，兼容密码/路径中的括号与引号
_TEXT_URL_HARD_END = frozenset({'"', "<", ">", "`"})

# 429 限流退避（参考 shy3130/tick-stock-panel 纯 MIT 文件 backend/app/data_providers/custom/provider.py）
_RATE_LIMIT_MAX_RETRIES = 4
_RATE_LIMIT_MAX_WAIT_S = 60.0
_RATE_LIMIT_DEFAULT_WAIT_S = 2.0
_RATE_LIMIT_MIN_WAIT_S = 0.2
_RATE_LIMIT_MAX_SINGLE_WAIT_S = 30.0

_DEC_WAIT_MIN = Decimal(str(_RATE_LIMIT_MIN_WAIT_S))
_DEC_WAIT_MAX = Decimal(str(_RATE_LIMIT_MAX_SINGLE_WAIT_S))
_DEC_WAIT_DEFAULT = Decimal(str(_RATE_LIMIT_DEFAULT_WAIT_S))
_DEC_WAIT_BUDGET = Decimal(str(_RATE_LIMIT_MAX_WAIT_S))

# 线程局部标记 + 常驻日志过滤器：仅在发起请求的本线程内屏蔽 httpx 全 URL INFO 日志
_LOG_LOCAL = threading.local()
_LOG_FILTER_GUARD = threading.Lock()
_LOG_FILTER_READY = False


def _httpx_record_allowed(record: logging.LogRecord) -> bool:
    return not getattr(_LOG_LOCAL, "quiet_request", False)


def _ensure_httpx_log_filter() -> None:
    global _LOG_FILTER_READY
    if not _LOG_FILTER_READY:
        with _LOG_FILTER_GUARD:
            if not _LOG_FILTER_READY:
                logging.getLogger("httpx").addFilter(_httpx_record_allowed)
                _LOG_FILTER_READY = True


@contextmanager
def _httpx_quiet_request() -> Iterator[None]:
    _ensure_httpx_log_filter()
    previous = getattr(_LOG_LOCAL, "quiet_request", False)
    _LOG_LOCAL.quiet_request = True
    try:
        yield
    finally:
        _LOG_LOCAL.quiet_request = previous


def _sensitive_name_set(extra_names: Iterable[str]) -> frozenset[str]:
    extra = {str(n).strip().lower() for n in extra_names if n and str(n).strip()}
    return frozenset(_QUERY_KEY_BLOCKLIST | extra)


def _mask_raw_query(raw_query: str, names: frozenset[str]) -> str:
    """按 & / 首个 = 切分原始 query，仅替换敏感键的值片段，非敏感片段逐字保留。"""
    if not raw_query:
        return raw_query
    masked: list[str] = []
    for piece in raw_query.split("&"):
        key_raw, eq, _value = piece.partition("=")
        if eq and unquote_plus(key_raw).strip().lower() in names:
            masked.append(f"{key_raw}={_MASK}")
        else:
            masked.append(piece)
    return "&".join(masked)


def _mask_url_piece(token: str, names: frozenset[str]) -> str:
    """用纯字符串切分遮蔽单个 http(s) URL token 的 userinfo 与 query，不依赖正则截断。"""
    sep_at = token.find("://")
    if sep_at < 0:
        return token
    prefix = token[: sep_at + 3]
    rest = token[sep_at + 3 :]
    auth_stop = len(rest)
    for idx, ch in enumerate(rest):
        if ch in "/?#" or ch.isspace() or ch in _TEXT_URL_HARD_END:
            auth_stop = idx
            break
    authority = rest[:auth_stop]
    _userinfo, at_sign, host_part = authority.rpartition("@")
    safe_authority = f"{_MASK}@{host_part}" if at_sign else authority

    tail = rest[auth_stop:]
    before_frag, frag_sep, fragment = tail.partition("#")
    path_part, q_sep, query_part = before_frag.partition("?")
    out = prefix + safe_authority + path_part
    if q_sep:
        out += "?" + _mask_raw_query(query_part, names)
    if frag_sep:
        out += "#" + (_mask_raw_query(fragment, names) if "=" in fragment else fragment)
    return out


def _literal_secret_variants(secrets: Iterable[str]) -> list[str]:
    variants: set[str] = set()
    for raw in secrets:
        if not isinstance(raw, str) or len(raw) < 3:
            continue
        candidates = (
            raw,
            unquote(raw),
            quote(raw, safe=""),
            quote_plus(raw, safe=""),
            base64.b64encode(raw.encode("utf-8")).decode("ascii"),
        )
        for cand in candidates:
            if len(cand) >= 3:
                variants.add(cand)
    return sorted(variants, key=len, reverse=True)


def mask_url_credentials(url: str, extra_param_names: Iterable[str] = ()) -> str:
    """遮蔽单个 URL 的 userinfo 与敏感查询参数值（独立纯函数）。"""
    return _mask_url_piece(str(url), _sensitive_name_set(extra_param_names))


def mask_sensitive_text(
    text: str,
    extra_param_names: Iterable[str] = (),
    secret_values: Iterable[str] = (),
) -> str:
    """对任意文本先替换已知密钥变体，再用字符扫描遮蔽所有 URL 的 userinfo 与敏感 query。"""
    names = _sensitive_name_set(extra_param_names)
    out = str(text)
    for variant in _literal_secret_variants(secret_values):
        if variant in out:
            out = out.replace(variant, _MASK)

    lowered = out.lower()
    total = len(out)
    pos = 0
    chunks: list[str] = []
    while pos < total:
        hit = lowered.find("http", pos)
        if hit < 0:
            chunks.append(out[pos:])
            break
        chunks.append(out[pos:hit])
        tail = lowered[hit:]
        if tail.startswith("https://"):
            scheme_len = 8
        elif tail.startswith("http://"):
            scheme_len = 7
        else:
            chunks.append(out[hit : hit + 4])
            pos = hit + 4
            continue
        end = hit + scheme_len
        while end < total and not out[end].isspace() and out[end] not in _TEXT_URL_HARD_END:
            end += 1
        token = out[hit:end]
        # 仅剥离比左括号多出的末尾右括号（成对括号保留，兼容路径 data(raw)）
        while token.endswith(")") and token.count(")") > token.count("("):
            token = token[:-1]
        stripped_len = len(out[hit:end]) - len(token)
        chunks.append(_mask_url_piece(token, names))
        if stripped_len > 0:
            chunks.append(out[end - stripped_len : end])
        pos = end
    return "".join(chunks)


def _decimal_from_retry_value(raw: Any) -> Decimal | None:
    """安全解析秒数或 RFC 7231 HTTP-date 为 Decimal；bool/NaN/inf/非法对象返回 None。"""
    if isinstance(raw, bool):
        return None
    if isinstance(raw, Decimal):
        return raw if raw.is_finite() else None
    if isinstance(raw, int):
        # Decimal(int) 直接精确构造，避免 float(10**400) 抛 OverflowError
        return Decimal(raw)
    if isinstance(raw, float):
        if not math.isfinite(raw):
            return None
        return Decimal(str(raw))
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    try:
        dec = Decimal(text)
    except InvalidOperation:
        dec = None
    if dec is not None:
        return dec if dec.is_finite() else None
    try:
        at = parsedate_to_datetime(text)
        if at.tzinfo is None:
            at = at.replace(tzinfo=UTC)
        delta = (at - datetime.now(UTC)).total_seconds()
    except (ValueError, TypeError, OverflowError):
        return None
    return Decimal(str(delta)) if math.isfinite(delta) else None


def _rate_limit_wait(exc: Exception) -> float | None:
    """429 建议等待秒数（Decimal 解析并裁剪到 [0.2, 30.0] 后以 float 返回）；非 429 为 None。"""
    response = getattr(exc, "response", None)
    if response is None or getattr(response, "status_code", None) != 429:
        return None
    dec_wait: Decimal | None = None
    headers = getattr(response, "headers", None)
    raw_header: Any = None
    if headers is not None:
        raw_header = headers.get("Retry-After")
        if raw_header is None and hasattr(headers, "items"):
            for h_name, h_val in headers.items():
                if str(h_name).lower() == "retry-after":
                    raw_header = h_val
                    break
    if raw_header is not None:
        dec_wait = _decimal_from_retry_value(raw_header)
    if dec_wait is None:
        try:
            body = response.json()
        except Exception:  # noqa: BLE001 — 非 JSON 响应体安全回退默认等待
            body = None
        if isinstance(body, dict):
            dec_wait = _decimal_from_retry_value(body.get("retry_after"))
    if dec_wait is None:
        dec_wait = _DEC_WAIT_DEFAULT
    bounded = max(_DEC_WAIT_MIN, min(_DEC_WAIT_MAX, dec_wait))
    return float(bounded)


def _as_secret_literal(value: Any) -> str | None:
    """把标量配置值转为非空且非短噪声的密钥字面量；过滤空串/bool/None/NaN/过短数字。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if not isinstance(value, (str, int, float)):
        return None
    text = str(value)
    if len(text.strip()) < 3:
        return None
    return text


def _harvest_mapping_secrets(node: Any, names: frozenset[str], sink: list[str]) -> None:
    """递归遍历嵌套 dict/list，收集敏感键名下的标量值。"""
    if isinstance(node, dict):
        for k, v in node.items():
            key_norm = str(k).strip().lower()
            if key_norm in names:
                lit = _as_secret_literal(v)
                if lit is not None:
                    sink.append(lit)
                    if isinstance(v, str):
                        dec = unquote(v)
                        if dec != v:
                            sink.append(dec)
            if isinstance(v, (dict, list, tuple)):
                _harvest_mapping_secrets(v, names, sink)
    elif isinstance(node, (list, tuple)):
        for item in node:
            if isinstance(item, (dict, list, tuple)):
                _harvest_mapping_secrets(item, names, sink)


def _mask_json_string_leaves(value: Any, redact_fn: Callable[[str], str]) -> Any:
    """递归脱敏 JSON 中所有字符串值，数字/bool/None 原样保留（如 retry_after 数值）。"""
    if isinstance(value, str):
        return redact_fn(value)
    if isinstance(value, dict):
        return {k: _mask_json_string_leaves(v, redact_fn) for k, v in value.items()}
    if isinstance(value, list):
        return [_mask_json_string_leaves(v, redact_fn) for v in value]
    return value


def _normalize_pct_units(
    df: pl.DataFrame,
    pct_unit: str | None = None,
    transformed_cols: frozenset[str] = frozenset(),
) -> pl.DataFrame:
    """比例字段单位归一为契约小数制 (change_pct/amplitude/turnover_rate,
    0.0366 = 3.66%, CONTRIBUTING §3.1)。单位只认显式声明, 不靠数值猜:

      - pct_unit="percent"  → 三列无条件 /100 (声明即契约, 即使数值看着像小数制);
      - pct_unit="decimal"  → 原样透传 (即使数值看着像百分制也不动);
      - 未声明 → change_pct 保留截面中位数判定(涨跌停 30% 上限使其物理可判:
        样本 >= 5 用 |值| 中位数, 小样本退用最大值, 整批同除 100);
        amplitude/turnover_rate 置 None 交下游重算(enriched 管道按
        high/low/prev_close 与股本口径重算), 除非该列已被 transforms 显式
        处理过(视为用户已接管单位, 原样透传)。
    """
    dropped_undeclared = False
    for col in _PCT_COLUMNS:
        if col not in df.columns:
            continue
        df = df.with_columns(pl.col(col).cast(pl.Float64, strict=False).alias(col))
        if pct_unit == "percent":
            df = df.with_columns((pl.col(col) / 100).alias(col))
        elif pct_unit == "decimal" or col in transformed_cols:
            continue
        elif col == "change_pct":
            vals = df[col].drop_nulls().abs()
            if vals.is_empty():
                continue
            stat = vals.median() if vals.len() >= 5 else vals.max()
            if stat > _PCT_FRACTION_MAX:
                df = df.with_columns((pl.col(col) / 100).alias(col))
        else:
            df = df.with_columns(pl.lit(None, dtype=pl.Float64).alias(col))
            dropped_undeclared = True
    if dropped_undeclared:
        logger.warning(
            "自定义源 realtime 未声明 pct_unit: amplitude/turnover_rate 的单位"
            "无法从数值判定, 已置 None 交由下游按股本/价格口径重算;"
            "请在 realtime 数据集配置中显式声明 pct_unit: percent 或 decimal"
        )
    return df


class GenericHTTPProvider:
    """HTTP-backed custom source. It only handles fetching and schema mapping."""

    def __init__(self, config: CustomSourceConfig) -> None:
        self.config = config
        self.name = config.name
        self._client = httpx.Client(timeout=30.0)

    def close(self) -> None:
        self._client.close()

    def validate(self) -> list[str]:
        errors: list[str] = []
        for dataset, cfg in self.config.datasets.items():
            if not cfg.url:
                errors.append(f"{dataset}: url is required")
            required = _REQUIRED.get(dataset)
            if required:
                mapped = set(cfg.field_map.values())
                missing = sorted(required - mapped)
                if missing:
                    errors.append(f"{dataset}: missing mapped fields: {', '.join(missing)}")
            if cfg.pct_unit is not None:
                if dataset != "realtime":
                    errors.append(f"{dataset}: pct_unit 仅用于 realtime 数据集")
                elif cfg.pct_unit not in ("percent", "decimal"):
                    errors.append(f"{dataset}: pct_unit 必须是 percent 或 decimal")
            if dataset != "realtime":
                request_params = [cfg.symbols_param, cfg.start_param, cfg.end_param]
                if dataset in {"minute", "full_minute"}:
                    request_params.extend(
                        name for name in (cfg.asset_type_param, cfg.freq_param) if name
                    )
                duplicates = sorted({
                    name for name in request_params if request_params.count(name) > 1
                })
                if duplicates:
                    errors.append(
                        f"{dataset}: duplicate request parameter names: "
                        f"{', '.join(duplicates)}"
                    )
        return errors

    def _request_rows_retry(
        self, cfg, symbols: list[str], *, start_time=None, end_time=None, retries: int = 1
    ) -> list[dict]:
        """单批请求 + 退避重试。仍失败抛出, 由调用方决定隔离粒度 (#226)。

        429 独立配额最多重试 _RATE_LIMIT_MAX_RETRIES 次且累计等待用 Decimal 精确
        核算严格 <= 60.0s；非 429 保持原 retries 次短退避，配额互不混用。
        """
        ordinary = 0
        rate_retries = 0
        rate_waited = Decimal("0")
        while True:
            try:
                return self._request_rows(
                    cfg, symbols=symbols, start_time=start_time, end_time=end_time
                )
            except Exception as e:
                wait = _rate_limit_wait(e)
                if wait is not None:
                    wait_dec = Decimal(str(wait))
                    if (
                        rate_retries >= _RATE_LIMIT_MAX_RETRIES
                        or rate_waited + wait_dec > _DEC_WAIT_BUDGET
                    ):
                        raise
                    rate_retries += 1
                    rate_waited += wait_dec
                    logger.warning(
                        "custom %s: 429 rate limited, retrying in %.2fs (%d/%d, total wait %.2fs)",
                        self.name, wait, rate_retries, _RATE_LIMIT_MAX_RETRIES, float(rate_waited),
                    )
                    time.sleep(wait)
                    continue
                if ordinary >= retries:
                    raise
                ordinary += 1
                time.sleep(1.0 * ordinary)

    def get_daily(
        self,
        symbols: list[str],
        start_time: datetime | None,
        end_time: datetime | None,
        asset_type: str = "stock",  # noqa: ARG002
        on_chunk_done=None,
    ) -> pl.DataFrame:
        cfg = self._dataset("daily")
        frames: list[pl.DataFrame] = []
        chunks = chunked(symbols, cfg.batch)
        failed: list[str] = []
        for i, chunk in enumerate(chunks):
            sleep_between_batches(i, cfg.rpm)
            try:
                rows = self._request_rows_retry(
                    cfg, chunk, start_time=start_time, end_time=end_time
                )
            except Exception as e:  # noqa: BLE001
                # 单批失败只隔离该批 (#226): 之前任一批 502 会让整个 stage
                # 抛异常, 已成功批次的结果留在内存里全部丢弃
                failed.extend(chunk)
                logger.warning(
                    "custom daily: batch %d/%d failed (%d symbols), skipped: %s",
                    i + 1, len(chunks), len(chunk), self._redact(str(e)),
                )
                if on_chunk_done:
                    on_chunk_done(i + 1, len(chunks))
                continue
            df = self._mapped_frame(cfg, rows)
            df = normalize_daily(df, source=self.name)
            if not df.is_empty():
                frames.append(df)
            if on_chunk_done:
                on_chunk_done(i + 1, len(chunks))
        if failed:
            logger.warning(
                "custom daily: %d/%d symbols missing due to batch failures: %s",
                len(failed), len(symbols), ", ".join(failed[:20]),
            )
        return pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()

    def get_adj_factors(
        self,
        symbols: list[str],
        start_time: datetime | None,
        end_time: datetime | None,
        asset_type: str = "stock",  # noqa: ARG002
        on_chunk_done=None,
    ) -> pl.DataFrame:
        cfg = self._dataset("adj_factor")
        frames: list[pl.DataFrame] = []
        chunks = chunked(symbols, cfg.batch)
        failed: list[str] = []
        for i, chunk in enumerate(chunks):
            sleep_between_batches(i, cfg.rpm)
            try:
                rows = self._request_rows_retry(
                    cfg, chunk, start_time=start_time, end_time=end_time
                )
            except Exception as e:  # noqa: BLE001
                failed.extend(chunk)
                logger.warning(
                    "custom adj_factor: batch %d/%d failed (%d symbols), skipped: %s",
                    i + 1, len(chunks), len(chunk), self._redact(str(e)),
                )
                if on_chunk_done:
                    on_chunk_done(i + 1, len(chunks))
                continue
            df = self._mapped_frame(cfg, rows)
            df = normalize_adj_factors(df, source=self.name)
            if not df.is_empty():
                frames.append(df)
            if on_chunk_done:
                on_chunk_done(i + 1, len(chunks))
        if failed:
            logger.warning(
                "custom adj_factor: %d/%d symbols missing due to batch failures: %s",
                len(failed), len(symbols), ", ".join(failed[:20]),
            )
        return pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()

    def get_realtime(self) -> list[dict]:
        cfg = self._dataset("realtime")
        rows = self._request_rows(cfg)
        df = self._mapped_frame(cfg, rows)
        # 单位归一: 显式 pct_unit 声明优先; 未声明时 amplitude/turnover_rate
        # fail-closed 置 None(交下游重算), change_pct 保留截面判定
        df = _normalize_pct_units(
            df,
            pct_unit=cfg.pct_unit,
            transformed_cols=frozenset(cfg.transforms) & set(_PCT_COLUMNS),
        )
        if df.is_empty():
            return []
        return df.to_dicts()

    def get_minute(
        self,
        symbols: list[str],
        start_time: datetime | None,
        end_time: datetime | None,
        asset_type: AssetType = "stock",
        freq: str = "1m",
        on_chunk_done: Callable[[int, int], None] | None = None,
    ) -> pl.DataFrame:
        """拉取分钟 K。

        asset_type / freq 默认不传上游 (minute dataset URL 应返回 1m 数据)。
        在 dataset 配置中设置 asset_type_param / freq_param 后, 这两个参数会以
        配置的参数名注入请求 (GET → params, POST → body), 用于上游需区分
        stock/ETF/index 或固定频率的场景。
        """
        return self._fetch_minute_dataset(
            "minute", symbols, start_time, end_time, asset_type, freq, on_chunk_done,
        )

    def get_intraday_batch(
        self,
        symbols: list[str],
        count: int = 300,  # noqa: ARG002 — 与插件契约对齐, YAML 源按时间窗口取全天
        asset_type: AssetType = "stock",
    ) -> pl.DataFrame:
        """全量分钟修复轮: 按当日窗口批量拉取 full_minute 数据集 (chunked + rpm 限速)。

        与 get_minute 同形 (字段映射/归一一致), 区别仅在数据集名与窗口由调用方
        传当日值。稳态增量 (get_intraday_latest) YAML 声明式源不提供 — 服务自动
        降级为仅修复轮模式并放慢节奏。
        """
        # 当日窗口按北京时间墙钟 (naive, 与分钟K契约及 kline_sync.fetch_intraday_custom_batch
        # 回退路径同口径): datetime.now() 取服务器本地时区, UTC 主机上窗口整体早 8 小时
        end = cn_now().replace(tzinfo=None)
        start = end.replace(hour=0, minute=0, second=0, microsecond=0)
        return self._fetch_minute_dataset(
            "full_minute", symbols, start, end, asset_type, "1m", None,
        )

    def _fetch_minute_dataset(
        self,
        ds_name: str,
        symbols: list[str],
        start_time: datetime | None,
        end_time: datetime | None,
        asset_type: AssetType = "stock",
        freq: str = "1m",
        on_chunk_done: Callable[[int, int], None] | None = None,
    ) -> pl.DataFrame:
        cfg = self._dataset(ds_name)
        override: dict[str, Any] = {}
        if cfg.asset_type_param:
            override[cfg.asset_type_param] = asset_type
        if cfg.freq_param:
            override[cfg.freq_param] = freq
        frames: list[pl.DataFrame] = []
        chunks = chunked(symbols, cfg.batch)
        for i, chunk in enumerate(chunks):
            sleep_between_batches(i, cfg.rpm)
            rows = self._request_rows(
                cfg, symbols=chunk, start_time=start_time, end_time=end_time,
                override_params=override or None, override_body=override or None,
            )
            df = self._mapped_frame(cfg, rows)
            df = self._normalize_minute(df)
            if not df.is_empty():
                frames.append(df)
            if on_chunk_done:
                on_chunk_done(i + 1, len(chunks))
        return pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()

    def get_financials(
        self,
        table: str,
        symbols: list[str],
        latest_only: bool = True,
    ) -> pl.DataFrame:
        """拉取财务数据。table 包含四张财务报表及 shares 股本表。

        custom 源用一个 'financial' dataset 配置覆盖全部财务表; 请求时把 table 作为参数传给上游,
        上游根据 table 返回对应数据。字段由数据源决定, 这里只确保有 symbol 列。
        """
        cfg = self._dataset("financial")
        frames: list[pl.DataFrame] = []
        chunks = chunked(symbols, cfg.batch)
        for i, chunk in enumerate(chunks):
            sleep_between_batches(i, cfg.rpm)
            # 把 table 注入到请求参数 (上游据此区分财务表)
            extra_params = {**cfg.params, "table": table}
            extra_body = {**cfg.body, "table": table}
            if table == "shares":
                extra_params["latest"] = latest_only
                extra_body["latest"] = latest_only
            rows = self._request_rows(
                cfg, symbols=chunk,
                override_params=extra_params, override_body=extra_body,
            )
            df = self._mapped_frame(cfg, rows)
            if not df.is_empty():
                frames.append(df)
        if not frames:
            return pl.DataFrame()
        return pl.concat(frames, how="diagonal_relaxed")

    @classmethod
    def _normalize_minute(cls, df: pl.DataFrame) -> pl.DataFrame:
        """把映射后的 df 规范成 minute canonical 列。"""
        if df.is_empty():
            return df
        if "datetime" in df.columns and df.schema["datetime"] != pl.Datetime("us"):
            if df.schema["datetime"] == pl.Utf8:
                # 字符串 datetime 直接 cast 会整体置 null (polars 不做字符串解析);
                # 先解析再对齐微秒精度 (#225, 参照
                # kline_sync._enforce_minute_beijing_wallclock 的处理)。
                # Series 级立即解析: 表达式错误要到 collect 才抛, 无法按格式回退
                df = df.with_columns(cls._parse_datetime_series(df["datetime"]))
            df = df.with_columns(pl.col("datetime").cast(pl.Datetime("us"), strict=False))
        for col in ("open", "high", "low", "close", "volume", "amount"):
            if col in df.columns:
                df = df.with_columns(pl.col(col).cast(pl.Float64, strict=False))
        keep = [c for c in ("symbol", "datetime", "open", "high", "low", "close", "volume", "amount") if c in df.columns]
        return df.select(keep) if keep else pl.DataFrame()

    _DATETIME_STR_FORMATS = (
        None,  # 自动推断
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y/%m/%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    )

    @classmethod
    def _parse_datetime_series(cls, s: pl.Series) -> pl.Series:
        """逐格式尝试解析字符串 datetime; 均失败返回全 null (宽松语义)。"""
        for fmt in cls._DATETIME_STR_FORMATS:
            try:
                return (
                    s.str.to_datetime(strict=False, format=fmt)
                    if fmt else s.str.to_datetime(strict=False)
                )
            except Exception:  # noqa: BLE001 — 该格式不适用, 换下一个
                continue
        return pl.Series("datetime", [None] * s.len(), dtype=pl.Datetime("us"))

    def test_dataset(self, dataset: str, symbols: list[str] | None = None) -> dict:
        cfg = self._dataset(dataset)
        test_symbols = symbols or ["000001.SZ"]
        end_time = cn_now().replace(tzinfo=None)
        start_time = end_time - timedelta(days=7)
        if dataset == "realtime":
            rows = self._request_rows(cfg)
        elif dataset in {"minute", "full_minute"}:
            override: dict[str, Any] = {}
            if cfg.asset_type_param:
                override[cfg.asset_type_param] = "stock"
            if cfg.freq_param:
                override[cfg.freq_param] = "1m"
            rows = self._request_rows(
                cfg,
                symbols=test_symbols,
                start_time=start_time,
                end_time=end_time,
                override_params=override or None,
                override_body=override or None,
            )
        elif dataset in {"daily", "adj_factor"}:
            rows = self._request_rows(
                cfg,
                symbols=test_symbols,
                start_time=start_time,
                end_time=end_time,
            )
        else:
            rows = self._request_rows(cfg, symbols=test_symbols)
        df = self._mapped_frame(cfg, rows)
        return {
            "provider": self.name,
            "dataset": dataset,
            "rows": len(rows),
            "columns": df.columns,
            "preview": df.head(5).to_dicts() if not df.is_empty() else [],
        }

    def _dataset(self, name: str) -> DatasetConfig:
        cfg = self.config.datasets.get(name)
        if not cfg:
            raise ValueError(f"Custom data source '{self.name}' does not configure dataset '{name}'")
        return cfg

    def _mapped_frame(self, cfg: DatasetConfig, rows: list[dict]) -> pl.DataFrame:
        df = map_rows(rows, cfg.field_map)
        return apply_transforms(df, cfg.transforms)

    def _request_rows(
        self,
        cfg: DatasetConfig,
        *,
        symbols: list[str] | None = None,
        start_time: datetime | None = None,
        end_time: datetime | None = None,
        override_params: dict[str, Any] | None = None,
        override_body: dict[str, Any] | None = None,
    ) -> list[dict]:
        headers, auth_params = self._auth_parts()
        params = dict(cfg.params)
        params.update(auth_params)
        if override_params:
            params.update(override_params)
        body = dict(cfg.body)
        if override_body:
            body.update(override_body)
        if symbols:
            body[cfg.symbols_param] = symbols
            params.setdefault(cfg.symbols_param, ",".join(symbols))
        start_value = datetime_payload(start_time)
        end_value = datetime_payload(end_time)
        if start_value:
            body[cfg.start_param] = start_value
            params.setdefault(cfg.start_param, start_value)
        if end_value:
            body[cfg.end_param] = end_value
            params.setdefault(cfg.end_param, end_value)

        method = cfg.method.upper()
        request_kwargs: dict[str, Any] = {"headers": headers, "timeout": cfg.timeout}
        if method == "GET":
            request_kwargs["params"] = params
        else:
            request_kwargs["params"] = auth_params
            request_kwargs["json"] = body
        http_error: httpx.HTTPError | None = None
        try:
            with _httpx_quiet_request():
                resp = self._client.request(method, cfg.url, **request_kwargs)
                resp.raise_for_status()
        except httpx.HTTPError as exc:
            http_error = exc
        # 在 except 块之外抛出：__cause__ 与 __context__ 均为 None，彻底无原始异常链
        if http_error is not None:
            raise self._redacted_error(http_error) from None
        return extract_rows(resp.json(), cfg.response_path)

    def _extra_query_params(self) -> tuple[str, ...]:
        param = self.config.auth.param
        return (str(param),) if param else ()

    def _secret_param_names(self) -> frozenset[str]:
        return _sensitive_name_set(self._extra_query_params())

    def _secret_values(self) -> tuple[str, ...]:
        """收集 auth、URL userinfo/敏感 query、params 与嵌套 POST body 的全部密钥。"""
        names = self._secret_param_names()
        found: list[str] = []
        auth = self.config.auth
        for attr in ("value", "token"):
            lit = _as_secret_literal(getattr(auth, attr, None))
            if lit is not None:
                found.append(lit)
        if auth.token_env:
            token = _token_from_env(auth.token_env)
            lit = _as_secret_literal(token)
            if lit is not None:
                found.append(lit)

        for ds in self.config.datasets.values():
            raw_url = str(ds.url or "")
            if "://" in raw_url:
                try:
                    parts = urlsplit(raw_url)
                    netloc = parts.netloc
                except ValueError:
                    after_scheme = raw_url.split("://", 1)[1]
                    netloc = after_scheme.split("/", 1)[0]
                userinfo, at_mark, _host = netloc.rpartition("@")
                if at_mark:
                    u_raw, colon, p_raw = userinfo.partition(":")
                    u_dec = unquote(u_raw)
                    p_dec = unquote(p_raw) if colon else ""
                    for piece in (u_raw, p_raw, u_dec, p_dec):
                        lit = _as_secret_literal(piece)
                        if lit is not None:
                            found.append(lit)
                    if colon:
                        pair_text = f"{u_dec}:{p_dec}"
                        lit = _as_secret_literal(pair_text)
                        if lit is not None:
                            found.append(lit)
                        basic_b64 = base64.b64encode(pair_text.encode("utf-8")).decode("ascii")
                        found.append(basic_b64)
                        found.append("Basic " + basic_b64)
            # URL query 中的敏感键值（防止在 body/非 URL 文本中原样回显）
            query_raw = raw_url.partition("?")[2].partition("#")[0]
            if query_raw:
                for seg in query_raw.split("&"):
                    k_raw, eq, v_raw = seg.partition("=")
                    if eq and unquote_plus(k_raw).strip().lower() in names:
                        for candidate in (unquote_plus(v_raw), v_raw):
                            lit = _as_secret_literal(candidate)
                            if lit is not None:
                                found.append(lit)
            _harvest_mapping_secrets(ds.params, names, found)
            _harvest_mapping_secrets(ds.body, names, found)
        return tuple(dict.fromkeys(found))

    def _redact(self, text: str) -> str:
        return mask_sensitive_text(text, self._extra_query_params(), self._secret_values())

    def _redact_body_bytes(self, raw: bytes) -> bytes:
        if not raw:
            return b""
        if raw.lstrip()[:1] in (b"{", b"["):
            try:
                payload = json.loads(raw.decode("utf-8"))
                safe_payload = _mask_json_string_leaves(payload, self._redact)
                return json.dumps(safe_payload, ensure_ascii=False).encode("utf-8")
            except Exception:  # noqa: BLE001 — JSON 解析/序列化异常退回纯文本脱敏
                pass
        text = raw.decode("utf-8", errors="replace")
        return self._redact(text).encode("utf-8")

    def _build_safe_response(self, response: httpx.Response, safe_req: httpx.Request | None) -> httpx.Response:
        """剥除压缩/长度传输头后重建 Response：头值与响应体全部脱敏、retry_after 数值保留。"""
        clean_headers: list[tuple[str, str]] = []
        headers_obj = response.headers
        multi_items = getattr(headers_obj, "multi_items", None)
        items = list(multi_items()) if callable(multi_items) else list(headers_obj.items())
        for h_name, h_val in items:
            if str(h_name).lower() in _STRIP_TRANSPORT_HEADERS:
                continue
            clean_headers.append((str(h_name), self._redact(str(h_val))))
        try:
            decoded_content = response.content
        except Exception:  # noqa: BLE001 — 流读取异常退化为空响应体
            decoded_content = b""
        return httpx.Response(
            int(response.status_code),
            headers=clean_headers,
            content=self._redact_body_bytes(decoded_content),
            request=safe_req,
        )

    def _redacted_error(self, exc: httpx.HTTPError) -> httpx.HTTPError:
        """构造完全脱敏的安全异常，保留子类类型与状态码，失败兜底也绝不抛二次异常。"""
        safe_req: httpx.Request | None = None
        safe_resp: httpx.Response | None = None
        try:
            try:
                message = self._redact(str(exc))
            except Exception:  # noqa: BLE001 — 文本脱敏自身异常时使用固定无密钥消息
                message = "http request failed (redacted)"
            orig_req = getattr(exc, "_request", None)
            if orig_req is not None:
                try:
                    safe_url = self._redact(str(orig_req.url))
                    safe_req = httpx.Request(orig_req.method, safe_url)
                except Exception:  # noqa: BLE001 — request 重建失败仅省略 request 属性
                    safe_req = None

            if isinstance(exc, httpx.HTTPStatusError):
                status_code = 500
                try:
                    status_code = int(exc.response.status_code)
                except Exception:  # noqa: BLE001
                    status_code = 500
                try:
                    safe_resp = self._build_safe_response(exc.response, safe_req)
                except Exception:  # noqa: BLE001 — 重建失败退化为无敏感头/body 的空响应
                    safe_resp = None
                if safe_resp is None:
                    safe_resp = httpx.Response(status_code, content=b"", request=safe_req)
                return httpx.HTTPStatusError(message, request=safe_req, response=safe_resp)

            if isinstance(exc, httpx.RequestError):
                try:
                    return type(exc)(message, request=safe_req)
                except Exception:  # noqa: BLE001 — 子类构造不兼容退回 RequestError
                    return httpx.RequestError(message, request=safe_req)
            return httpx.HTTPError(message)
        except Exception:  # noqa: BLE001 — 终极兜底：任何二次异常都不允许逃逸原密钥
            fallback = "http request failed (redacted)"
            try:
                candidate = self._redact(str(exc))
                if candidate:
                    fallback = candidate
            except Exception:  # noqa: BLE001
                pass
            if isinstance(exc, httpx.HTTPStatusError):
                status = safe_resp.status_code if safe_resp is not None else 500
                minimal = safe_resp or httpx.Response(status, content=b"", request=safe_req)
                return httpx.HTTPStatusError(fallback, request=safe_req, response=minimal)
            return httpx.RequestError(fallback, request=safe_req)

    def _auth_parts(self) -> tuple[dict[str, str], dict[str, str]]:
        auth = self.config.auth
        if auth.type == "none":
            return {}, {}
        token = _token_from_env(auth.token_env) if auth.token_env else None
        if not token:
            logger.warning("custom data source %s auth token is not set", self.name)
            return {}, {}
        if auth.type == "bearer":
            return {auth.header: f"Bearer {token}"}, {}
        if auth.type == "header":
            return {auth.header: token}, {}
        if auth.type == "query":
            return {}, {auth.param: token}
        return {}, {}


def _token_from_env(name: str | None) -> str | None:
    if not name:
        return None
    token = os.getenv(name)
    if token:
        return token
    candidates = [settings.data_dir.parent / ".env", Path.cwd() / ".env", Path.cwd().parent / ".env"]
    env_path = next((path for path in candidates if path.exists()), None)
    if env_path is None:
        return None
    try:
        for line in env_path.read_text(encoding="utf-8").splitlines():
            text = line.strip()
            if not text or text.startswith("#") or "=" not in text:
                continue
            key, value = text.split("=", 1)
            if key.strip() == name:
                return value.strip().strip('"').strip("'")
    except Exception:  # noqa: BLE001
        return None
    return None
