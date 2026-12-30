"""Item 151 Phase 1 金十官方 MCP 客户端（默认关闭、纯只读、零推送、零后台轮询）。

覆盖 Phase 0C 硬契约：
- 唯一端点 POST https://mcp.jin10.com/mcp + Authorization: Bearer <JIN10_API_KEY>；
  支持 SSE (text/event-stream) 与 JSON 响应。
- 8 个只读工具白名单 + quote://codes 资源；锁定 13 只纯外盘/汇率/大宗主池。
- 单飞并发 1、单次超时 8s、单次尝试（禁止重试风暴）。
- 四层成功校验（传输/MCP 包络 → Schema → 语义值域 → 时点新鲜度）。
- 三级本地保护配额（日上限、工具、会话 + 时间窗）跨重启持久化；
  源级熔断 60s → 300s → 900s → 1800s，熔断期立即切只读缓存。
- 强制审计与零凭据脱敏。
"""
from __future__ import annotations

import json
import os
import re
import threading
import unicodedata
from collections.abc import Callable
from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import quote, quote_plus

import httpx

from app.config import settings
from app.market_time import CN_TZ
from app.news import jin10_calendar as calendar_mod
from app.news.jin10_store import (
    Jin10Store,
    content_hash,
    fmt_cst,
    now_cst,
    parse_cst,
    sha256_text,
)

JIN10_MCP_URL = "https://mcp.jin10.com/mcp"
PROTOCOL_VERSION = "2025-03-26"
REQUEST_TIMEOUT_S = 8.0
MAX_CALL_ATTEMPTS = 1
MAX_CONCURRENCY = 1
MAX_DAILY_CALLS = 1200

TOOL_WHITELIST = frozenset(
    {
        "get_kline",
        "get_news",
        "get_quote",
        "list_calendar",
        "list_flash",
        "list_news",
        "search_flash",
        "search_news",
    }
)
RESOURCE_WHITELIST = frozenset({"quote://codes"})

# 锁定主池 13 只（纯外盘/汇率/大宗）；A 股三大指数仅作候选储备，严禁隐式并入。
MAIN_QUOTE_CODES: tuple[str, ...] = (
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
RESERVE_A_SHARE_CODES: tuple[str, ...] = ("000001", "000300", "399006")
QUOTE_CODE_NAMES: dict[str, str] = {
    "USDCNH": "美元/人民币",
    "EURUSD": "欧元/美元",
    "USDJPY": "美元/日元",
    "XAUUSD": "现货黄金",
    "XAGUSD": "现货白银",
    "COPPER": "现货铜",
    "USOIL": "WTI原油",
    "UKOIL": "布伦特原油",
    "SPX": "标普500指数",
    "DJI": "道琼斯工业指数",
    "HSI": "香港恒生指数",
    "N225": "日经225指数",
    "GDAXI": "德国DAX30指数",
}

# 三级本地保护配额：320 + 650 + 24 + 60 + 80 + 66 = 1200。
# search_news 与 get_news 共用 search_get_news=80；list_news/search_flash 归缓冲池。
HANDSHAKE_BUFFER_BUCKET = "handshake_buffer"
SEARCH_NEWS_BUCKET = "search_get_news"
TOOL_BUCKET_LIMITS: dict[str, int] = {
    "list_flash": 320,
    "get_quote": 650,
    "list_calendar": 24,
    "get_kline": 60,
    SEARCH_NEWS_BUCKET: 80,
    HANDSHAKE_BUFFER_BUCKET: 66,
}
TOOL_DAILY_LIMITS: dict[str, int] = {
    "list_flash": 320,
    "get_quote": 650,
    "list_calendar": 24,
    "get_kline": 60,
    "search_news": 80,
    "get_news": 80,
    "search_flash": 66,
    "list_news": 66,
}
TOOL_BUCKETS: dict[str, str] = {
    "list_flash": "list_flash",
    "get_quote": "get_quote",
    "list_calendar": "list_calendar",
    "get_kline": "get_kline",
    "search_news": SEARCH_NEWS_BUCKET,
    "get_news": SEARCH_NEWS_BUCKET,
    "search_flash": HANDSHAKE_BUFFER_BUCKET,
    "list_news": HANDSHAKE_BUFFER_BUCKET,
}
SESSION_DAILY_LIMIT = 400
MIN_INTERVAL_SECONDS: dict[str, int] = {"list_flash": 120, "list_calendar": 600}
CACHE_TTL_SECONDS: dict[str, int] = {
    "get_quote": 300,
    "get_kline": 120,
    "get_news": 1800,
}
CIRCUIT_BACKOFFS: tuple[int, ...] = (60, 300, 900, 1800)
CIRCUIT_FAILURE_THRESHOLD = 3

FRESHNESS_VALUES = ("live", "delayed", "stale_cache", "circuit_open", "error")
FRESHNESS_LABELS = {
    "live": "实时",
    "delayed": "延迟",
    "stale_cache": "过期缓存（只读）",
    "circuit_open": "源级熔断（只读缓存）",
    "error": "异常降级",
}
QUALITY_OK = "OK"
QUALITY_PLACEHOLDER = "PLACEHOLDER_OR_EMPTY"

_TRUE_TOKENS = {"1", "true", "yes", "on"}
_FALSE_TOKENS = {"0", "false", "no", "off"}
_BEARER_RE = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")
_AUTH_HEADER_RE = re.compile(
    r"(?i)authorization\s*[:=]\s*(?:bearer\s+)?[^\s,;]+"
)
_SENSITIVE_QUERY_RE = re.compile(
    r"(?i)([?&](?:api_key|apikey|access_token|token|key|secret|authorization)=)[^&#\s]+"
)

_SCHEMAS: dict[str, dict[str, Any]] = {
    "get_kline": {"required": ("code",), "optional": ("time", "count")},
    "get_news": {"required": ("id",), "optional": ()},
    "get_quote": {"required": ("code",), "optional": ()},
    "list_calendar": {"required": (), "optional": ()},
    "list_flash": {"required": (), "optional": ("cursor",)},
    "list_news": {"required": (), "optional": ("cursor",)},
    "search_flash": {"required": ("keyword",), "optional": ()},
    "search_news": {"required": ("keyword",), "optional": ("cursor",)},
}

_QUOTE_REQUIRED_STR = (
    "close",
    "code",
    "high",
    "low",
    "name",
    "open",
    "time",
    "ups_percent",
    "ups_price",
)
_CALENDAR_REQUIRED = (
    "title",
    "pub_time",
    "actual",
    "consensus",
    "previous",
    "revised",
    "star",
    "affect_txt",
)
_CALENDAR_PUB_RE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$")
_ARTICLE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CURSOR_RE = re.compile(r"^\d{13}$")
_AUDIO_PLACEHOLDER_HINTS = (
    "点击收听",
    "收听音频",
    "语音播报",
    "语音播放",
    "播放音频",
    "[音频]",
    "（音频）",
    "(音频)",
    "音频解读",
    "听全文",
    "收听全文",
)
_AUDIO_SHORT_EFFECTIVE_LIMIT = 80
_NON_FINITE_TEXT = {"nan", "+nan", "-nan", "inf", "+inf", "-inf", "infinity", "+infinity", "-infinity"}


class ToolValidationError(Exception):
    def __init__(self, code: str, reason: str) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason


# ======================================================================
# 配置 / 开关 / 凭据（永不回显）
# ======================================================================
def _flag_value(env_name: str, attr: str) -> bool:
    raw = os.environ.get(env_name)
    if raw is not None and str(raw).strip() != "":
        token = str(raw).strip().lower()
        return token in _TRUE_TOKENS if token in (_TRUE_TOKENS | _FALSE_TOKENS) else False
    return bool(getattr(settings, attr, False))


def mcp_enabled() -> bool:
    """金十 MCP 出网总开关，默认关闭。"""
    return _flag_value("JIN10_MCP_ENABLED", "jin10_mcp_enabled")


def news_hub_v2_enabled() -> bool:
    """资讯工作台 v2 独立开关，默认关闭；与金十 MCP 开关解耦。"""
    return _flag_value("NEWS_HUB_V2_ENABLED", "news_hub_v2_enabled")


def jin10_api_key() -> str:
    """仅从环境变量/后端配置读取 API Key；不写死、不回显。"""
    raw = os.environ.get("JIN10_API_KEY")
    if raw is not None and str(raw).strip():
        return str(raw).strip()
    return str(getattr(settings, "jin10_api_key", "") or "").strip()


def jin10_mcp_url() -> str:
    raw = os.environ.get("JIN10_MCP_URL")
    if raw is not None and str(raw).strip():
        return str(raw).strip()
    return str(getattr(settings, "jin10_mcp_url", "") or JIN10_MCP_URL).strip() or JIN10_MCP_URL


def configured_daily_limit(override: int | None = None) -> int:
    """本地日上限只可下调，绝不自动上调（硬顶 MAX_DAILY_CALLS）。"""
    raw: Any = override
    if raw is None:
        env = os.environ.get("JIN10_DAILY_CALL_LIMIT")
        raw = env if env is not None and str(env).strip() else getattr(
            settings, "jin10_daily_call_limit", MAX_DAILY_CALLS
        )
    try:
        value = int(raw)
    except (TypeError, ValueError):
        value = MAX_DAILY_CALLS
    return max(1, min(value, MAX_DAILY_CALLS))


def redact_secrets(text: object, secret: str | None = None) -> str:
    value = str(text)
    key = jin10_api_key() if secret is None else str(secret)
    if key:
        encoded_forms = {
            key,
            quote(key, safe=""),
            quote_plus(key),
        }
        for form in sorted((f for f in encoded_forms if f), key=len, reverse=True):
            value = value.replace(form, "***")
    value = _BEARER_RE.sub("***", value)
    value = _AUTH_HEADER_RE.sub("***", value)
    return _SENSITIVE_QUERY_RE.sub(r"\1***", value)


def _safe_reason(text: object) -> str:
    return redact_secrets(text)[:300]


# ======================================================================
# 校验与解析小工具
# ======================================================================
def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_str(value: Any, field: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise ToolValidationError("SCHEMA_INVALID", f"{field} 必须为字符串")
    if not allow_empty and not value.strip():
        raise ToolValidationError("SCHEMA_INVALID", f"{field} 不能为空")
    return value


def _parse_decimal_string(value: Any, field: str) -> tuple[str, Decimal]:
    raw = _require_str(value, field)
    if raw.strip().lower() in _NON_FINITE_TEXT:
        raise ToolValidationError("VALUE_INVALID", f"{field} 为非有限数值: {raw}")
    try:
        dec = Decimal(raw.strip())
    except InvalidOperation as exc:
        raise ToolValidationError("VALUE_INVALID", f"{field} 非法价格串: {raw}") from exc
    if not dec.is_finite():
        raise ToolValidationError("VALUE_INVALID", f"{field} 必须为有限数值")
    return raw, dec


def _parse_datetime_field(value: Any, field: str, *, require_tz: bool = True) -> datetime:
    raw = _require_str(value, field)
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ToolValidationError("TIME_INVALID", f"{field} 时间戳非法: {raw}") from exc
    if require_tz and dt.tzinfo is None:
        raise ToolValidationError("TIME_INVALID", f"{field} 时间戳缺少时区")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=CN_TZ)
    return dt.astimezone(CN_TZ)


def _age_seconds(now: datetime, timestamp: str | datetime | None) -> int | None:
    if timestamp is None:
        return None
    try:
        dt = parse_cst(timestamp)
    except (ValueError, TypeError):
        return None
    return max(0, round((now - dt).total_seconds()))


def _freshness_from_age(age: int | None, *, live: int = 120, delayed: int = 900) -> str:
    if age is None:
        return "error"
    if age <= live:
        return "live"
    if age <= delayed:
        return "delayed"
    return "stale_cache"


def assess_news_content(content: str) -> tuple[str, str]:
    """B7 正文质量闸：有效字符 <15 判占位；短正文命中强音频占位模板才判占位。"""
    text = content or ""
    if not text.strip():
        return QUALITY_PLACEHOLDER, "空正文"
    chars: list[str] = []
    for ch in text:
        if ch.isspace():
            continue
        category = unicodedata.category(ch)
        if category.startswith("Z") or category.startswith("P"):
            continue
        if ch in "“”\"'‘’「」『』":
            continue
        chars.append(ch)
    if len(chars) < 15:
        return QUALITY_PLACEHOLDER, f"有效字符不足 15（实际 {len(chars)}）"
    lowered = text.lower()
    strong_audio_hit = next(
        (hint for hint in _AUDIO_PLACEHOLDER_HINTS if hint.lower() in lowered),
        None,
    )
    if strong_audio_hit is not None and len(chars) < _AUDIO_SHORT_EFFECTIVE_LIMIT:
        return QUALITY_PLACEHOLDER, f"音频占位提示: {strong_audio_hit}"
    compact = "".join(chars).lower()
    if any(compact == hint.lower() for hint in _AUDIO_PLACEHOLDER_HINTS):
        return QUALITY_PLACEHOLDER, "音频占位提示: 整段占位"
    return QUALITY_OK, ""


def _validate_tool_call(tool: str, arguments: dict[str, Any] | None) -> tuple[dict[str, Any], str]:
    if tool not in TOOL_WHITELIST:
        raise ValueError(f"工具不在只读白名单中: {tool}")
    args = dict(arguments or {})
    schema = _SCHEMAS[tool]
    allowed = set(schema["required"]) | set(schema["optional"])
    extra = set(args) - allowed
    if extra:
        if tool == "list_calendar" and "date" in extra:
            raise ValueError("list_calendar 严禁传 date 参数")
        raise ValueError(f"{tool} 不接受参数: {sorted(extra)}")
    for key in schema["required"]:
        if key not in args:
            raise ValueError(f"{tool} 缺少必填参数: {key}")
    if tool == "list_calendar" and args:
        raise ValueError("list_calendar 不接受任何参数（含 date）")
    if tool in ("get_quote", "get_kline"):
        code = args.get("code")
        if not isinstance(code, str) or not code.strip():
            raise ValueError("code 必须为非空字符串")
        code = code.strip()
        if code in RESERVE_A_SHARE_CODES:
            raise ValueError("A 股指数属于候选储备池，未获独立授权不得启用")
        if code not in MAIN_QUOTE_CODES:
            raise ValueError("品种不在锁定 13 只主池中（严禁全扫 97 品种或单次批量）")
        args["code"] = code
        if tool == "get_kline":
            if "time" in args and (
                not _is_int(args["time"]) or args["time"] < 0
            ):
                raise ValueError("get_kline.time 必须为非负整数（Unix 秒）")
            if "count" in args and (
                not _is_int(args["count"]) or not 1 <= args["count"] <= 100
            ):
                raise ValueError("get_kline.count 必须为 1..100 整数")
    if tool == "get_news":
        article_id = args.get("id")
        if not isinstance(article_id, str) or not _ARTICLE_ID_RE.fullmatch(article_id.strip()):
            raise ValueError("get_news.id 必须为合法文章 ID 字符串")
        args["id"] = article_id.strip()
    if tool in ("search_news", "search_flash"):
        keyword = args.get("keyword")
        if not isinstance(keyword, str) or not keyword.strip() or len(keyword) > 200:
            raise ValueError("keyword 必须为非空字符串（<=200 字符）")
        args["keyword"] = keyword.strip()
    if tool in ("list_flash", "list_news", "search_news") and "cursor" in args:
        cursor = args["cursor"]
        if not isinstance(cursor, str) or not cursor.strip() or len(cursor) > 128:
            raise ValueError("cursor 必须为非空字符串")
        args["cursor"] = cursor.strip()
    params_hash = content_hash({"tool": tool, "arguments": args})
    return args, params_hash


def _validate_initialize_result(result: dict[str, Any]) -> str:
    if not isinstance(result, dict):
        return "initialize 响应 result 不是对象"
    protocol = result.get("protocolVersion")
    if not isinstance(protocol, str) or not protocol.strip():
        return "initialize 响应缺少 protocolVersion"
    server_info = result.get("serverInfo")
    if server_info is not None and not isinstance(server_info, dict):
        return "initialize 响应 serverInfo 类型错误"
    return ""


def extract_business_payload(result: dict[str, Any]) -> dict[str, Any] | None:
    """从 MCP result 的结构化内容或 text content 中取出内层业务 JSON。"""
    if not isinstance(result, dict):
        return None
    structured = result.get("structuredContent")
    if isinstance(structured, dict):
        return structured
    for key in ("content", "contents"):
        items = result.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            text = item.get("text")
            if not isinstance(text, str):
                continue
            try:
                parsed = json.loads(text)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                return parsed
    return None


def validate_business_payload(payload: dict[str, Any] | None) -> tuple[str, str]:
    if not isinstance(payload, dict):
        return "SCHEMA_INVALID", "金十响应缺少业务包络 JSON"
    status = payload.get("status")
    if not _is_int(status):
        return "SCHEMA_INVALID", "金十业务 status 缺失或类型错误"
    message = redact_secrets(payload.get("message") or "")
    if status != 200:
        return "BUSINESS_STATUS", f"金十业务状态 {status}: {message}"
    if "data" not in payload or payload["data"] is None:
        return "SCHEMA_INVALID", "金十业务 data 为空"
    return "", ""


def parse_mcp_frames(text: str, content_type: str) -> list[dict[str, Any]]:
    stripped = (text or "").lstrip()
    if "text/event-stream" in (content_type or "").lower() or stripped.startswith(
        ("event:", "data:")
    ):
        frames: list[dict[str, Any]] = []
        for block in re.split(r"\r?\n\r?\n", (text or "").strip()):
            data_lines = [
                line[5:].lstrip()
                for line in block.splitlines()
                if line.startswith("data:")
            ]
            if not data_lines:
                continue
            payload = "\n".join(data_lines).strip()
            if not payload:
                continue
            obj = json.loads(payload)
            if isinstance(obj, dict):
                frames.append(obj)
            elif isinstance(obj, list):
                frames.extend(x for x in obj if isinstance(x, dict))
        if not frames:
            raise ValueError("SSE 响应中无合法 JSON-RPC 帧")
        return frames
    obj = json.loads((text or "").strip())
    if isinstance(obj, dict):
        return [obj]
    if isinstance(obj, list):
        return [x for x in obj if isinstance(x, dict)]
    raise ValueError("JSON 响应不是对象")


def _extract_list_meta(payload: dict[str, Any]) -> tuple[list[Any], bool, str | None]:
    data = payload.get("data")
    if isinstance(data, list):
        items = data
        meta: dict[str, Any] = payload
    elif isinstance(data, dict):
        items = None
        for key in ("items", "list", "flash", "news", "articles", "records"):
            if isinstance(data.get(key), list):
                items = data[key]
                break
        if items is None:
            raise ToolValidationError("SCHEMA_INVALID", "列表响应缺少 items/list 数组")
        meta = data
    else:
        raise ToolValidationError("SCHEMA_INVALID", "列表响应 data 类型错误")
    has_more = meta.get("has_more", payload.get("has_more", False))
    next_cursor = meta.get("next_cursor", payload.get("next_cursor"))
    if not isinstance(has_more, bool):
        raise ToolValidationError("SCHEMA_INVALID", "has_more 必须为布尔值")
    if next_cursor is not None and (
        not isinstance(next_cursor, str) or not _CURSOR_RE.fullmatch(next_cursor)
    ):
        raise ToolValidationError("SCHEMA_INVALID", "next_cursor 必须为 13 位毫秒时间戳字符串")
    if has_more and not next_cursor:
        raise ToolValidationError("SCHEMA_INVALID", "has_more=true 但缺少 next_cursor")
    return items, has_more, next_cursor


def _extract_klines(payload: dict[str, Any]) -> list[Any]:
    data = payload.get("data")
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("klines", "bars", "items", "list"):
            if isinstance(data.get(key), list):
                return data[key]
    raise ToolValidationError("SCHEMA_INVALID", "get_kline 响应缺少 klines 数组")


def _normalize_flash_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    raw = raw.split("#", 1)[0].rstrip("/")
    if "://" in raw:
        scheme, rest = raw.split("://", 1)
        if "/" in rest:
            host, path = rest.split("/", 1)
            raw = f"{scheme.lower()}://{host.lower()}/{path}"
        else:
            raw = f"{scheme.lower()}://{rest.lower()}"
    return raw


def _source_id_from_url(url: str) -> str:
    match = re.search(r"/(\d+)$", url)
    return match.group(1) if match else ""


def _envelope(
    *,
    ok: bool,
    tool: str,
    now: datetime,
    data: Any = None,
    pub_time: str | None = None,
    fetched_at_cst: str | None = None,
    last_success_at: str | None = None,
    freshness_status: str = "error",
    reason: str | None = None,
    error_code: str | None = None,
    from_cache: bool = False,
    status_marker: str | None = None,
    quality_status: str | None = None,
    next_retry_at: str | None = None,
    data_age_seconds: int | None = None,
    cursor_or_version: str | None = None,
    degraded: bool = False,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    freshness = freshness_status if freshness_status in FRESHNESS_VALUES else "error"
    env: dict[str, Any] = {
        "ok": bool(ok),
        "tool": tool,
        "source": "jin10_mcp",
        "pub_time": pub_time,
        "fetched_at_cst": fetched_at_cst or fmt_cst(now),
        "last_success_at": last_success_at,
        "freshness_status": freshness,
        "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
        "from_cache": bool(from_cache),
        "degraded": bool(degraded),
        "error_code": error_code,
        "reason": _safe_reason(reason) if reason else None,
        "next_retry_at": next_retry_at,
        "data_age_seconds": data_age_seconds,
        "cursor_or_version": cursor_or_version,
        "readonly": True,
        "no_push": True,
    }
    if data is not None:
        env["data"] = data
    if status_marker is not None:
        env["status_marker"] = status_marker
    if quality_status is not None:
        env["quality_status"] = quality_status
    if extra:
        env.update(extra)
    return env


def _annotate_cache_entry(
    item: dict[str, Any],
    *,
    now: datetime,
    freshness: str,
    source_state: dict[str, Any] | None,
) -> dict[str, Any]:
    pub_time = (
        item.get("pub_time_iso_cst")
        or item.get("pub_time")
        or item.get("time_cst")
        or item.get("time")
    )
    item["source"] = item.get("source") or "jin10_mcp"
    item["pub_time"] = pub_time
    if not item.get("fetched_at_cst"):
        item["fetched_at_cst"] = fmt_cst(now)
    if source_state is not None and not item.get("last_success_at"):
        item["last_success_at"] = source_state.get("last_success_at")
    item.setdefault("last_success_at", None)
    item["freshness_status"] = freshness
    item["freshness_label"] = FRESHNESS_LABELS.get(freshness, "异常降级")
    item["from_cache"] = True
    return item


def disabled_envelope(tool: str, *, now: datetime | None = None, reason: str | None = None) -> dict[str, Any]:
    current = now or now_cst()
    return _envelope(
        ok=False,
        tool=tool,
        now=current,
        freshness_status="error",
        error_code="MCP_DISABLED",
        reason=reason or "金十 MCP 未启用（jin10_mcp_enabled=false）",
    )


class Jin10MCPClient:
    """金十官方 MCP 只读客户端（单飞、带本地配额/熔断/审计）。"""

    def __init__(
        self,
        store: Jin10Store,
        *,
        session_id: str = "default",
        transport: httpx.BaseTransport | None = None,
        http_client: Any = None,
        clock: Callable[[], datetime] = now_cst,
        daily_limit: int | None = None,
        url: str | None = None,
        holidays: dict[str, Any] | None = None,
    ) -> None:
        self.store = store
        self.default_session_id = self._clean_session(session_id)
        self.clock = clock
        self.transport = transport
        self._http_client = http_client
        self._own_client: httpx.Client | None = None
        self.url = url or jin10_mcp_url()
        self._daily_limit_override = daily_limit
        self.holidays = holidays
        self._lock = threading.RLock()
        self._initialized = False
        self._rpc_seq = 0

    @staticmethod
    def _clean_session(value: str | None) -> str:
        text = str(value or "default").strip() or "default"
        clean = re.sub(r"[^A-Za-z0-9_.:-]", "_", text)[:64]
        return clean or "default"

    def close(self) -> None:
        with self._lock:
            if self._own_client is not None:
                self._own_client.close()
                self._own_client = None

    def __enter__(self) -> Jin10MCPClient:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ------------------------------------------------------------------
    # 基础
    # ------------------------------------------------------------------
    def _now(self) -> datetime:
        dt = self.clock()
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=CN_TZ)
        return dt.astimezone(CN_TZ)

    def _daily_limit(self) -> int:
        return configured_daily_limit(self._daily_limit_override)

    def _http(self) -> Any:
        if self._http_client is not None:
            return self._http_client
        if self._own_client is None:
            kwargs: dict[str, Any] = {
                "timeout": REQUEST_TIMEOUT_S,
                "follow_redirects": False,
            }
            if self.transport is not None:
                kwargs["transport"] = self.transport
            self._own_client = httpx.Client(**kwargs)
        return self._own_client

    def _next_rpc_id(self) -> int:
        self._rpc_seq += 1
        return self._rpc_seq

    def _params_summary(self, tool: str | None, arguments: dict[str, Any]) -> tuple[str, str]:
        params_hash = content_hash({"tool": tool, "arguments": arguments})
        summary = redact_secrets(
            json.dumps({"tool": tool, "arguments": arguments}, ensure_ascii=False, sort_keys=True)
        )[:400]
        return params_hash, summary

    def _quota_scopes(
        self, bucket: str, session_id: str, now: datetime
    ) -> tuple[str, list[tuple[str, str, int]]]:
        day = now.astimezone(CN_TZ).date().isoformat()
        scopes = [
            ("global", "global", self._daily_limit()),
            ("tool", bucket, TOOL_BUCKET_LIMITS.get(bucket, 0)),
            ("session", session_id, SESSION_DAILY_LIMIT),
        ]
        return day, scopes

    def _quota_precheck(
        self,
        bucket: str,
        session_id: str,
        now: datetime,
        *,
        extra_slots: int = 1,
        tool_slots: int = 1,
    ) -> tuple[bool, dict[str, Any]]:
        day, scopes = self._quota_scopes(bucket, session_id, now)
        for kind, key, limit in scopes:
            used = self.store.daily_used(day, kind, key)
            needed = (
                int(extra_slots) if kind in ("global", "session") else int(tool_slots)
            )
            if used + needed > int(limit):
                return False, {
                    "scope_kind": kind,
                    "scope_key": key,
                    "used": used,
                    "limit": int(limit),
                    "day_cst": day,
                    "needed": needed,
                }
        return True, {}

    def _audit_blocked(
        self,
        *,
        method: str,
        tool: str | None,
        session_id: str,
        now: datetime,
        params_hash: str,
        params_summary: str,
        outcome: str,
        error_code: str,
        freshness_status: str,
        http_status: int | None = None,
    ) -> None:
        self.store.record_audit(
            method=method,
            tool=tool,
            session_id=session_id,
            request_ts=fmt_cst(now),
            response_ts=None,
            params_hash=params_hash,
            params_summary=params_summary,
            http_status=http_status,
            cursor_or_version=None,
            normalized_hash=None,
            freshness_status=freshness_status,
            outcome=outcome,
            error_code=error_code,
            fetched_at=now,
        )

    # ------------------------------------------------------------------
    # 源级熔断 / 查询
    # ------------------------------------------------------------------
    def circuit_status(self, *, now: datetime | None = None) -> dict[str, Any]:
        return self.store.get_circuit("jin10_mcp", now=now or self._now())

    def _circuit_reason(self, state: dict[str, Any]) -> str:
        last_error = state.get("last_error") or "上游异常"
        retry = state.get("retry_after_seconds") or 0
        return (
            f"金十源级熔断中，已切换只读缓存；原因：{last_error}；"
            f"{retry} 秒后可重试（next_retry_at={state.get('next_retry_at')}）"
        )

    # ------------------------------------------------------------------
    # 单次 RPC 出网（配额 → HTTP → MCP 第 1 层）
    # ------------------------------------------------------------------
    def _outbound_rpc(
        self,
        method: str,
        params: dict[str, Any],
        *,
        tool: str,
        bucket: str,
        session_id: str,
        expect_http: int = 200,
        notification: bool = False,
    ) -> dict[str, Any]:
        # 单次调用只尝试 1 次；失败后的退避由源级熔断统一控制，避免重试风暴。
        now = self._now()
        session_id = self._clean_session(session_id)
        params_hash, params_summary = self._params_summary(tool, params)
        circuit = self.store.get_circuit("jin10_mcp", now=now)
        if circuit["is_open"]:
            self._audit_blocked(
                method=method,
                tool=tool,
                session_id=session_id,
                now=now,
                params_hash=params_hash,
                params_summary=params_summary,
                outcome="circuit_open",
                error_code="CIRCUIT_OPEN",
                freshness_status="circuit_open",
            )
            return {
                "ok": False,
                "kind": "circuit_open",
                "error_code": "CIRCUIT_OPEN",
                "reason": self._circuit_reason(circuit),
                "freshness_status": "circuit_open",
                "next_retry_at": circuit.get("next_retry_at"),
                "http_status": None,
                "request_ts": fmt_cst(now),
                "response_ts": None,
                "params_hash": params_hash,
                "params_summary": params_summary,
            }
        key = jin10_api_key()
        if not key:
            self._audit_blocked(
                method=method,
                tool=tool,
                session_id=session_id,
                now=now,
                params_hash=params_hash,
                params_summary=params_summary,
                outcome="missing_api_key",
                error_code="MISSING_API_KEY",
                freshness_status="error",
            )
            return {
                "ok": False,
                "kind": "missing_key",
                "error_code": "MISSING_API_KEY",
                "reason": "未配置 JIN10_API_KEY（需后端环境变量）",
                "freshness_status": "error",
                "next_retry_at": None,
                "http_status": None,
                "request_ts": fmt_cst(now),
                "response_ts": None,
                "params_hash": params_hash,
                "params_summary": params_summary,
            }
        day, scopes = self._quota_scopes(bucket, session_id, now)
        consumed, detail = self.store.consume_quota(day, scopes, now=now)
        if not consumed:
            self._audit_blocked(
                method=method,
                tool=tool,
                session_id=session_id,
                now=now,
                params_hash=params_hash,
                params_summary=params_summary,
                outcome="quota_exceeded",
                error_code="QUOTA_EXCEEDED",
                freshness_status="error",
            )
            return {
                "ok": False,
                "kind": "quota",
                "error_code": "QUOTA_EXCEEDED",
                "reason": (
                    f"本地保护配额已用尽（{detail.get('scope_kind')}="
                    f"{detail.get('scope_key')}，已用 {detail.get('used')}/"
                    f"{detail.get('limit')}，日 {detail.get('day_cst')}）"
                ),
                "freshness_status": "error",
                "next_retry_at": None,
                "http_status": None,
                "request_ts": fmt_cst(now),
                "response_ts": None,
                "params_hash": params_hash,
                "params_summary": params_summary,
                "quota_detail": detail,
            }
        rpc_id = None if notification else self._next_rpc_id()
        body: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if rpc_id is not None:
            body["id"] = rpc_id
        if params:
            body["params"] = params
        headers = {
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        request_ts = fmt_cst(self._now())
        try:
            response = self._http().post(
                self.url,
                content=json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                headers=headers,
            )
        except Exception as exc:  # noqa: BLE001 - 统一归一为脱敏传输错误
            after = self._now()
            reason = _safe_reason(f"金十 MCP 传输异常: {type(exc).__name__}: {exc}")
            state = self.store.record_circuit_failure(
                "jin10_mcp",
                now=after,
                reason=reason,
                backoffs=CIRCUIT_BACKOFFS,
            )
            freshness = "circuit_open" if state["is_open"] else "error"
            self.store.touch_source_error("jin10_mcp", now=after, reason=reason)
            self.store.record_audit(
                method=method,
                tool=tool,
                session_id=session_id,
                request_ts=request_ts,
                response_ts=fmt_cst(after),
                params_hash=params_hash,
                params_summary=params_summary,
                http_status=None,
                cursor_or_version=None,
                normalized_hash=None,
                freshness_status=freshness,
                outcome="transport_error",
                error_code="TRANSPORT_ERROR",
                fetched_at=after,
            )
            return {
                "ok": False,
                "kind": "transport_error",
                "error_code": "TRANSPORT_ERROR",
                "reason": reason,
                "freshness_status": freshness,
                "next_retry_at": state.get("next_retry_at"),
                "http_status": None,
                "request_ts": request_ts,
                "response_ts": fmt_cst(after),
                "params_hash": params_hash,
                "params_summary": params_summary,
            }
        after = self._now()
        response_ts = fmt_cst(after)
        http_status = int(response.status_code)

        def _transport_failure(
            *,
            code: str,
            reason: str,
            immediate: bool,
            expected_http: int | None = None,
        ) -> dict[str, Any]:
            reason_safe = _safe_reason(reason)
            state = self.store.record_circuit_failure(
                "jin10_mcp",
                now=after,
                reason=reason_safe,
                immediate_open=immediate,
                backoffs=CIRCUIT_BACKOFFS,
            )
            freshness = "circuit_open" if state["is_open"] else "error"
            self.store.touch_source_error("jin10_mcp", now=after, reason=reason_safe)
            self.store.record_audit(
                method=method,
                tool=tool,
                session_id=session_id,
                request_ts=request_ts,
                response_ts=response_ts,
                params_hash=params_hash,
                params_summary=params_summary,
                http_status=http_status,
                cursor_or_version=None,
                normalized_hash=None,
                freshness_status=freshness,
                outcome="transport_error",
                error_code=code,
                fetched_at=after,
            )
            return {
                "ok": False,
                "kind": "transport_error",
                "error_code": code,
                "reason": reason_safe,
                "freshness_status": freshness,
                "next_retry_at": state.get("next_retry_at"),
                "http_status": http_status,
                "request_ts": request_ts,
                "response_ts": response_ts,
                "params_hash": params_hash,
                "params_summary": params_summary,
                "expected_http": expected_http,
            }

        if http_status == 429:
            reason = "金十 MCP 触发上游限流 HTTP 429"
            return _transport_failure(code="HTTP_429", reason=reason, immediate=True, expected_http=expect_http)
        if http_status != expect_http:
            return _transport_failure(
                code=f"HTTP_{http_status}",
                reason=f"金十 MCP 返回非预期 HTTP {http_status}（期望 {expect_http}）",
                immediate=False,
                expected_http=expect_http,
            )
        if notification and http_status == 202:
            return {
                "ok": True,
                "http_status": http_status,
                "request_ts": request_ts,
                "response_ts": response_ts,
                "params_hash": params_hash,
                "params_summary": params_summary,
                "result": {},
                "method": method,
                "tool": tool,
                "session_id": session_id,
                "raw_hash": sha256_text(""),
            }
        text = response.text or ""
        content_type = response.headers.get("content-type", "")
        try:
            frames = parse_mcp_frames(text, content_type)
        except (ValueError, TypeError) as exc:
            return _transport_failure(
                code="INVALID_MCP_FRAME",
                reason=f"金十 MCP 帧解析失败: {exc}",
                immediate=False,
            )
        frame: dict[str, Any] | None = None
        if rpc_id is not None:
            for candidate in frames:
                if candidate.get("id") == rpc_id:
                    frame = candidate
                    break
        if frame is None:
            for candidate in frames:
                if "result" in candidate or "error" in candidate:
                    frame = candidate
                    break
        if frame is None:
            return _transport_failure(
                code="INVALID_MCP_FRAME",
                reason="金十 MCP 响应缺少 JSON-RPC result/error 帧",
                immediate=False,
            )
        if frame.get("error") is not None:
            err = frame.get("error")
            msg = err.get("message") if isinstance(err, dict) else str(err)
            return _transport_failure(
                code="MCP_RPC_ERROR",
                reason=f"金十 MCP JSON-RPC 错误: {redact_secrets(msg)}",
                immediate=False,
            )
        result = frame.get("result")
        if not isinstance(result, dict):
            return _transport_failure(
                code="INVALID_MCP_ENVELOPE",
                reason="金十 MCP 响应 result 不是对象",
                immediate=False,
            )
        if result.get("isError") is True:
            reason = _result_error_message(result)
            return _transport_failure(
                code="MCP_IS_ERROR",
                reason=f"金十 MCP 返回 isError=true: {reason}",
                immediate=False,
            )
        return {
            "ok": True,
            "http_status": http_status,
            "request_ts": request_ts,
            "response_ts": response_ts,
            "params_hash": params_hash,
            "params_summary": params_summary,
            "result": result,
            "method": method,
            "tool": tool,
            "session_id": session_id,
            "raw_hash": sha256_text(text),
        }

    # ------------------------------------------------------------------
    # 成功/失败收口
    # ------------------------------------------------------------------
    def _finalize_success(
        self,
        *,
        tool: str,
        method: str,
        session_id: str,
        params_hash: str,
        params_summary: str,
        transport: dict[str, Any],
        processed: dict[str, Any],
        now: datetime,
        audit: bool = True,
    ) -> None:
        freshness = processed.get("freshness_status") or "live"
        self.store.record_circuit_success("jin10_mcp", now=now)
        self.store.touch_source_success(
            "jin10_mcp", now=now, cursor=processed.get("cursor_or_version")
        )
        if audit:
            self.store.record_audit(
                method=method,
                tool=tool,
                session_id=session_id,
                request_ts=transport.get("request_ts") or fmt_cst(now),
                response_ts=transport.get("response_ts") or fmt_cst(now),
                params_hash=params_hash,
                params_summary=params_summary,
                http_status=transport.get("http_status"),
                cursor_or_version=processed.get("cursor_or_version"),
                normalized_hash=processed.get("normalized_hash"),
                freshness_status=freshness,
                outcome="success",
                error_code=None,
                fetched_at=now,
            )

    def _business_failure(
        self,
        *,
        tool: str,
        session_id: str,
        transport: dict[str, Any],
        params_hash: str,
        params_summary: str,
        now: datetime,
        error_code: str,
        reason: str,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        reason_safe = _safe_reason(reason)
        state = self.store.record_circuit_failure(
            "jin10_mcp",
            now=now,
            reason=reason_safe,
            backoffs=CIRCUIT_BACKOFFS,
        )
        self.store.touch_source_error("jin10_mcp", now=now, reason=reason_safe)
        freshness = "circuit_open" if state["is_open"] else "error"
        self.store.record_audit(
            method="tools/call",
            tool=tool,
            session_id=session_id,
            request_ts=transport.get("request_ts") or fmt_cst(now),
            response_ts=transport.get("response_ts") or fmt_cst(now),
            params_hash=params_hash,
            params_summary=params_summary,
            http_status=transport.get("http_status"),
            cursor_or_version=None,
            normalized_hash=transport.get("raw_hash"),
            freshness_status=freshness,
            outcome="business_failure",
            error_code=error_code,
            fetched_at=now,
        )
        source_state = self.store.get_source_state("jin10_mcp") or {}
        env = _envelope(
            ok=False,
            tool=tool,
            now=now,
            last_success_at=source_state.get("last_success_at"),
            freshness_status=freshness,
            reason=reason_safe,
            error_code=error_code,
            next_retry_at=state.get("next_retry_at") if state["is_open"] else None,
            extra=extra,
        )
        env["http_status"] = transport.get("http_status")
        env["request_ts"] = transport.get("request_ts")
        env["response_ts"] = transport.get("response_ts")
        return env

    def _envelope_from_transport_failure(
        self, tool: str, transport: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        source_state = self.store.get_source_state("jin10_mcp") or {}
        env = _envelope(
            ok=False,
            tool=tool,
            now=now,
            last_success_at=source_state.get("last_success_at"),
            freshness_status=transport.get("freshness_status") or "error",
            reason=transport.get("reason") or "金十 MCP 请求失败",
            error_code=transport.get("error_code") or "TRANSPORT_ERROR",
            next_retry_at=transport.get("next_retry_at"),
            data_age_seconds=None,
        )
        env["http_status"] = transport.get("http_status")
        env["request_ts"] = transport.get("request_ts")
        env["response_ts"] = transport.get("response_ts")
        return env

    # ------------------------------------------------------------------
    # 握手
    # ------------------------------------------------------------------
    def initialize(self, *, session_id: str | None = None) -> dict[str, Any]:
        sid = self._clean_session(session_id or self.default_session_id)
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope("initialize")
            now = self._now()
            if self._initialized:
                return _envelope(
                    ok=True,
                    tool="initialize",
                    now=now,
                    data={"initialized": True, "already_initialized": True},
                    freshness_status="live",
                    from_cache=True,
                )
            return self._initialize_locked(sid)

    def _initialize_locked(self, session_id: str) -> dict[str, Any]:
        params = {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "little-a-news-hub-v2", "version": "1.0.0"},
        }
        params_hash, params_summary = self._params_summary("initialize", params)
        tr = self._outbound_rpc(
            "initialize",
            params,
            tool="initialize",
            bucket=HANDSHAKE_BUFFER_BUCKET,
            session_id=session_id,
            expect_http=200,
        )
        if not tr["ok"]:
            return self._envelope_from_transport_failure("initialize", tr, self._now())
        err = _validate_initialize_result(tr["result"])
        if err:
            return self._business_failure(
                tool="initialize",
                session_id=session_id,
                transport=tr,
                params_hash=params_hash,
                params_summary=params_summary,
                now=self._now(),
                error_code="INIT_INVALID",
                reason=err,
            )
        protocol = tr["result"].get("protocolVersion")
        processed = {
            "data": {
                "protocol_version": protocol,
                "server_info": tr["result"].get("serverInfo"),
            },
            "freshness_status": "live",
            "cursor_or_version": str(protocol),
            "normalized_hash": content_hash(tr["result"]),
            "pub_time": None,
        }
        finished = self._now()
        self._finalize_success(
            tool="initialize",
            method="initialize",
            session_id=session_id,
            params_hash=params_hash,
            params_summary=params_summary,
            transport=tr,
            processed=processed,
            now=finished,
        )
        tr2 = self._outbound_rpc(
            "notifications/initialized",
            {},
            tool="notifications/initialized",
            bucket=HANDSHAKE_BUFFER_BUCKET,
            session_id=session_id,
            expect_http=202,
            notification=True,
        )
        if not tr2["ok"]:
            return self._envelope_from_transport_failure("initialize", tr2, self._now())
        finished2 = self._now()
        self._finalize_success(
            tool="notifications/initialized",
            method="notifications/initialized",
            session_id=session_id,
            params_hash=tr2["params_hash"],
            params_summary=tr2["params_summary"],
            transport=tr2,
            processed={
                "data": {"initialized": True},
                "freshness_status": "live",
                "cursor_or_version": "initialized",
                "normalized_hash": sha256_text("initialized"),
                "pub_time": None,
            },
            now=finished2,
        )
        self._initialized = True
        return _envelope(
            ok=True,
            tool="initialize",
            now=finished2,
            data={
                "initialized": True,
                "protocol_version": protocol,
                "server_info": tr["result"].get("serverInfo"),
            },
            freshness_status="live",
            cursor_or_version=str(protocol),
        )

    # ------------------------------------------------------------------
    # 通用工具调用
    # ------------------------------------------------------------------
    def _invoke(
        self,
        tool: str,
        args: dict[str, Any],
        session_id: str,
        params_hash: str,
        processor: Callable[[dict[str, Any], datetime], dict[str, Any]],
    ) -> dict[str, Any]:
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                self._audit_blocked(
                    method="tools/call",
                    tool=tool,
                    session_id=session_id,
                    now=now,
                    params_hash=params_hash,
                    params_summary=redact_secrets(
                        json.dumps({"tool": tool, "arguments": args}, ensure_ascii=False)
                    )[:400],
                    outcome="circuit_open",
                    error_code="CIRCUIT_OPEN",
                    freshness_status="circuit_open",
                )
                return _envelope(
                    ok=False,
                    tool=tool,
                    now=now,
                    freshness_status="circuit_open",
                    reason=self._circuit_reason(circuit),
                    error_code="CIRCUIT_OPEN",
                    next_retry_at=circuit.get("next_retry_at"),
                )
            bucket = TOOL_BUCKETS.get(tool, HANDSHAKE_BUFFER_BUCKET)
            extra_slots = 1 + (0 if self._initialized else 2)
            allowed, detail = self._quota_precheck(
                bucket, session_id, now, extra_slots=extra_slots
            )
            if allowed and not self._initialized:
                allowed, detail = self._quota_precheck(
                    HANDSHAKE_BUFFER_BUCKET,
                    session_id,
                    now,
                    extra_slots=2,
                    tool_slots=2,
                )
            if not allowed:
                reason = (
                    f"本地保护配额已用尽（{detail.get('scope_kind')}="
                    f"{detail.get('scope_key')}，已用 {detail.get('used')}/"
                    f"{detail.get('limit')}，日 {detail.get('day_cst')}）"
                )
                self._audit_blocked(
                    method="quota_precheck",
                    tool=tool,
                    session_id=session_id,
                    now=now,
                    params_hash=params_hash,
                    params_summary=redact_secrets(
                        json.dumps({"tool": tool, "arguments": args}, ensure_ascii=False)
                    )[:400],
                    outcome="quota_exceeded",
                    error_code="QUOTA_EXCEEDED",
                    freshness_status="error",
                )
                return _envelope(
                    ok=False,
                    tool=tool,
                    now=now,
                    freshness_status="error",
                    reason=reason,
                    error_code="QUOTA_EXCEEDED",
                )
            if not self._initialized:
                init_env = self._initialize_locked(session_id)
                if not init_env.get("ok"):
                    init_env = dict(init_env)
                    init_env["tool"] = tool
                    return init_env
            params_hash2, params_summary2 = self._params_summary(tool, args)
            tr = self._outbound_rpc(
                "tools/call",
                {"name": tool, "arguments": args},
                tool=tool,
                bucket=bucket,
                session_id=session_id,
                expect_http=200,
            )
            if not tr["ok"]:
                return self._envelope_from_transport_failure(tool, tr, self._now())
            payload = extract_business_payload(tr["result"])
            error_code, reason = validate_business_payload(payload)
            if error_code:
                return self._business_failure(
                    tool=tool,
                    session_id=session_id,
                    transport=tr,
                    params_hash=params_hash2,
                    params_summary=params_summary2,
                    now=self._now(),
                    error_code=error_code,
                    reason=reason,
                )
            try:
                processed = processor(payload or {}, self._now())
            except ToolValidationError as exc:
                return self._business_failure(
                    tool=tool,
                    session_id=session_id,
                    transport=tr,
                    params_hash=params_hash2,
                    params_summary=params_summary2,
                    now=self._now(),
                    error_code=exc.code,
                    reason=exc.reason,
                )
            except Exception as exc:  # noqa: BLE001 - 外部响应异常必须 fail-closed
                return self._business_failure(
                    tool=tool,
                    session_id=session_id,
                    transport=tr,
                    params_hash=params_hash2,
                    params_summary=params_summary2,
                    now=self._now(),
                    error_code="RESPONSE_PARSE_ERROR",
                    reason=f"解析金十响应失败: {type(exc).__name__}: {exc}",
                )
            finished = self._now()
            self._finalize_success(
                tool=tool,
                method="tools/call",
                session_id=session_id,
                params_hash=params_hash2,
                params_summary=params_summary2,
                transport=tr,
                processed=processed,
                now=finished,
            )
            env = _envelope(
                ok=True,
                tool=tool,
                now=finished,
                data=processed.get("data"),
                pub_time=processed.get("pub_time"),
                last_success_at=fmt_cst(finished),
                freshness_status=processed.get("freshness_status") or "live",
                status_marker=processed.get("status_marker"),
                quality_status=processed.get("quality_status"),
                cursor_or_version=processed.get("cursor_or_version"),
                extra=processed.get("extra"),
            )
            env["fetched_at_cst"] = fmt_cst(finished)
            env["http_status"] = tr.get("http_status")
            env["request_ts"] = tr.get("request_ts")
            env["response_ts"] = tr.get("response_ts")
            return env

    # ------------------------------------------------------------------
    # 降级 / 缓存辅助
    # ------------------------------------------------------------------
    def _degraded_from_cache(
        self,
        *,
        tool: str,
        cached_data: Any,
        cached_pub_time: str | None,
        cached_fetched_at: str | None,
        cached_last_success: str | None,
        now: datetime,
        freshness: str,
        error_code: str,
        reason: str,
        next_retry_at: str | None,
    ) -> dict[str, Any]:
        age = _age_seconds(now, cached_pub_time or cached_fetched_at)
        data = None
        if cached_data is not None:
            data = json.loads(json.dumps(cached_data, ensure_ascii=False))
            if isinstance(data, dict):
                data["freshness_status"] = freshness
                data["freshness_label"] = FRESHNESS_LABELS.get(freshness, "异常降级")
                data["fetched_at_cst"] = cached_fetched_at or data.get("fetched_at_cst")
                data["last_success_at"] = cached_last_success or data.get("last_success_at")
        return _envelope(
            ok=data is not None,
            tool=tool,
            now=now,
            data=data,
            pub_time=cached_pub_time,
            fetched_at_cst=cached_fetched_at,
            last_success_at=cached_last_success,
            freshness_status=freshness,
            reason=reason,
            error_code=error_code,
            from_cache=data is not None,
            degraded=True,
            next_retry_at=next_retry_at,
            data_age_seconds=age,
        )

    def _attach_cache_fallback(
        self,
        env: dict[str, Any],
        *,
        tool: str,
        cached_data: Any,
        cached_pub_time: str | None,
        cached_fetched_at: str | None,
        cached_last_success: str | None,
        now: datetime,
    ) -> dict[str, Any]:
        circuit = self.store.get_circuit("jin10_mcp", now=now)
        if circuit["is_open"]:
            freshness = "circuit_open"
            reason = (
                f"{env.get('reason') or '金十请求失败'}；已切换只读缓存（{self._circuit_reason(circuit)}）"
            )
            next_retry_at = circuit.get("next_retry_at")
        else:
            freshness = "stale_cache"
            reason = f"{env.get('reason') or '金十请求失败'}；已回退过期只读缓存"
            next_retry_at = env.get("next_retry_at")
        fallback = self._degraded_from_cache(
            tool=tool,
            cached_data=cached_data,
            cached_pub_time=cached_pub_time,
            cached_fetched_at=cached_fetched_at,
            cached_last_success=cached_last_success,
            now=now,
            freshness=freshness,
            error_code=env.get("error_code") or "STALE_CACHE_FALLBACK",
            reason=reason,
            next_retry_at=next_retry_at,
        )
        fallback["stale_fallback"] = True
        fallback["http_status"] = env.get("http_status")
        return fallback

    def _min_interval_block(
        self,
        tool: str,
        session_id: str,
        now: datetime,
        params_hash: str,
        args: dict[str, Any],
        windows: list[tuple[str, float, int]],
    ) -> dict[str, Any] | None:
        for window_key, last_ts, interval in windows:
            if last_ts is not None and now.timestamp() - last_ts < interval:
                wait = max(1, round(interval - (now.timestamp() - last_ts)))
                reason = f"{tool} 最小间隔未到（间隔 {interval}s，还需 {wait}s）"
                self._audit_blocked(
                    method="min_interval",
                    tool=tool,
                    session_id=session_id,
                    now=now,
                    params_hash=params_hash,
                    params_summary=redact_secrets(
                        json.dumps({"tool": tool, "arguments": args}, ensure_ascii=False)
                    )[:400],
                    outcome="min_interval_blocked",
                    error_code="MIN_INTERVAL_NOT_MET",
                    freshness_status="error",
                )
                return _envelope(
                    ok=False,
                    tool=tool,
                    now=now,
                    freshness_status="error",
                    reason=reason,
                    error_code="MIN_INTERVAL_NOT_MET",
                    next_retry_at=fmt_cst(
                        datetime.fromtimestamp(last_ts + interval, tz=CN_TZ)
                    ),
                    extra={"retry_after_seconds": wait, "window_key": window_key},
                )
        return None

    def _touch_windows(self, windows: list[tuple[str, int]], now: datetime) -> None:
        ts = now.timestamp()
        for window_key, _interval in windows:
            self.store.set_window_ts(window_key, ts, now)

    # ------------------------------------------------------------------
    # 行情 get_quote
    # ------------------------------------------------------------------
    def _process_quote(
        self, payload: dict[str, Any], now: datetime, code: str
    ) -> dict[str, Any]:
        data = payload.get("data")
        if not isinstance(data, dict):
            raise ToolValidationError("SCHEMA_INVALID", "get_quote.data 必须为对象")
        for field in _QUOTE_REQUIRED_STR:
            if field not in data:
                raise ToolValidationError("SCHEMA_INVALID", f"get_quote 缺少字段 {field}")
            _require_str(data[field], field)
        if not _is_int(data.get("volume")):
            raise ToolValidationError("SCHEMA_INVALID", "get_quote.volume 必须为整数")
        if data["code"] != code:
            raise ToolValidationError("VALUE_INVALID", "get_quote 返回代码与请求不一致")
        decimals: dict[str, str] = {}
        for field in ("open", "close", "high", "low", "ups_price", "ups_percent"):
            _, dec = _parse_decimal_string(data[field], field)
            decimals[field] = str(dec)
        dt = _parse_datetime_field(data["time"], "time", require_tz=True)
        time_cst = fmt_cst(dt)
        age = _age_seconds(now, time_cst)
        freshness = _freshness_from_age(age, live=120, delayed=900)
        normalized = {
            "code": code,
            "name": data["name"],
            "open": data["open"],
            "close": data["close"],
            "high": data["high"],
            "low": data["low"],
            "ups_price": data["ups_price"],
            "ups_percent": data["ups_percent"],
            "volume": int(data["volume"]),
            "time": data["time"],
            "time_cst": time_cst,
            "time_tz_note": "+08:00",
            "decimals": decimals,
            "close_decimal": decimals["close"],
            "source": "jin10_mcp",
            "pub_time": time_cst,
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": fmt_cst(now),
            "freshness_status": freshness,
            "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
            "price_string_preserved": True,
        }
        self.store.upsert_quote(normalized, fetched_at=now)
        return {
            "data": normalized,
            "pub_time": time_cst,
            "freshness_status": freshness,
            "cursor_or_version": f"quote:{code}",
            "normalized_hash": content_hash(normalized),
        }

    def get_quote(self, code: str, *, session_id: str | None = None) -> dict[str, Any]:
        args, params_hash = _validate_tool_call("get_quote", {"code": code})
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "get_quote"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            cache = self.store.get_quote_cache(args["code"])
            cached_payload = cache["payload"] if cache else None
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                return self._degraded_from_cache(
                    tool=tool,
                    cached_data=cached_payload,
                    cached_pub_time=(cached_payload or {}).get("pub_time"),
                    cached_fetched_at=(cache or {}).get("fetched_at_cst"),
                    cached_last_success=(cache or {}).get("last_success_at"),
                    now=now,
                    freshness="circuit_open",
                    error_code="CIRCUIT_OPEN",
                    reason=self._circuit_reason(circuit),
                    next_retry_at=circuit.get("next_retry_at"),
                )
            if cache is not None:
                cache_age = _age_seconds(now, cache["fetched_at_cst"])
                if cache_age is not None and cache_age < CACHE_TTL_SECONDS[tool]:
                    pub_time = cached_payload.get("pub_time") if cached_payload else None
                    age = _age_seconds(now, pub_time or cache["fetched_at_cst"])
                    freshness = _freshness_from_age(age, live=120, delayed=900)
                    data = json.loads(json.dumps(cached_payload, ensure_ascii=False))
                    data["freshness_status"] = freshness
                    data["freshness_label"] = FRESHNESS_LABELS.get(freshness, "异常降级")
                    data["fetched_at_cst"] = cache["fetched_at_cst"]
                    data["last_success_at"] = cache["last_success_at"]
                    return _envelope(
                        ok=True,
                        tool=tool,
                        now=now,
                        data=data,
                        pub_time=pub_time,
                        fetched_at_cst=cache["fetched_at_cst"],
                        last_success_at=cache["last_success_at"],
                        freshness_status=freshness,
                        from_cache=True,
                        data_age_seconds=age,
                        cursor_or_version=f"quote:{args['code']}",
                    )
            env = self._invoke(
                tool,
                args,
                sid,
                params_hash,
                lambda payload, finish: self._process_quote(payload, finish, args["code"]),
            )
            if not env["ok"] and cache is not None:
                return self._attach_cache_fallback(
                    env,
                    tool=tool,
                    cached_data=cached_payload,
                    cached_pub_time=(cached_payload or {}).get("pub_time"),
                    cached_fetched_at=cache["fetched_at_cst"],
                    cached_last_success=cache["last_success_at"],
                    now=self._now(),
                )
            return env

    # ------------------------------------------------------------------
    # 微图 get_kline
    # ------------------------------------------------------------------
    def _process_kline(
        self,
        payload: dict[str, Any],
        now: datetime,
        *,
        code: str,
        anchor: int | None,
        count: int,
    ) -> dict[str, Any]:
        effective_anchor = int(anchor) if anchor is not None else int(now.timestamp())
        raw_bars = _extract_klines(payload)
        parsed: list[dict[str, Any]] = []
        for index, bar in enumerate(raw_bars):
            if not isinstance(bar, dict):
                raise ToolValidationError("SCHEMA_INVALID", f"klines[{index}] 不是对象")
            for field in ("open", "high", "low", "close"):
                if field not in bar:
                    raise ToolValidationError("SCHEMA_INVALID", f"klines[{index}] 缺少 {field}")
                _parse_decimal_string(bar[field], f"klines[{index}].{field}")
            if not _is_int(bar.get("time")) or bar["time"] < 0:
                raise ToolValidationError("SCHEMA_INVALID", f"klines[{index}].time 非法")
            if not _is_int(bar.get("volume")):
                raise ToolValidationError("SCHEMA_INVALID", f"klines[{index}].volume 非法")
            parsed.append(
                {
                    "time": int(bar["time"]),
                    "open": bar["open"],
                    "high": bar["high"],
                    "low": bar["low"],
                    "close": bar["close"],
                    "volume": int(bar["volume"]),
                }
            )
        parsed.sort(key=lambda item: item["time"])
        if parsed and max(item["time"] for item in parsed) > effective_anchor:
            raise ToolValidationError(
                "KLINE_FUTURE_BAR",
                f"K 线时间晚于锚点（max={max(item['time'] for item in parsed)}"
                f" > anchor={effective_anchor}）",
            )
        if parsed:
            newest = datetime.fromtimestamp(parsed[-1]["time"], tz=CN_TZ)
            newest_cst = fmt_cst(newest)
            age = _age_seconds(now, newest_cst)
            freshness = _freshness_from_age(age, live=120, delayed=600)
            status_marker = "OK"
            pub_time: str | None = newest_cst
        else:
            freshness = "live"
            status_marker = "OUT_OF_24H_WINDOW_OR_EMPTY"
            pub_time = None
        normalized = {
            "code": code,
            "anchor": effective_anchor,
            "count": len(parsed),
            "bars": parsed,
            "status_marker": status_marker,
            "source": "jin10_mcp",
            "pub_time": pub_time,
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": fmt_cst(now),
            "freshness_status": freshness,
            "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
            "window_note": "金十 get_kline 仅覆盖近 24 小时；已强制按 time 升序重排",
        }
        self.store.upsert_kline(
            code,
            anchor=effective_anchor,
            count=int(count),
            bars=parsed,
            status_marker=status_marker,
            fetched_at=now,
        )
        return {
            "data": normalized,
            "pub_time": pub_time,
            "freshness_status": freshness,
            "status_marker": status_marker,
            "cursor_or_version": f"kline:{code}:{effective_anchor}",
            "normalized_hash": content_hash(normalized),
        }

    def get_kline(
        self,
        code: str,
        *,
        anchor_time: int | None = None,
        count: int | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        raw_args: dict[str, Any] = {"code": code}
        if anchor_time is not None:
            raw_args["time"] = anchor_time
        if count is not None:
            raw_args["count"] = count
        args, params_hash = _validate_tool_call("get_kline", raw_args)
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "get_kline"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            cache = self.store.get_kline_cache(args["code"])
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                cached_data = None
                if cache:
                    cached_data = self._kline_cache_data(cache)
                return self._degraded_from_cache(
                    tool=tool,
                    cached_data=cached_data,
                    cached_pub_time=(cached_data or {}).get("pub_time"),
                    cached_fetched_at=(cache or {}).get("fetched_at_cst"),
                    cached_last_success=(cache or {}).get("last_success_at"),
                    now=now,
                    freshness="circuit_open",
                    error_code="CIRCUIT_OPEN",
                    reason=self._circuit_reason(circuit),
                    next_retry_at=circuit.get("next_retry_at"),
                )
            # 若调用方未指定锚点/根数且缓存未过期，则命中本地缓存（TTL 120s）。
            request_anchor = args.get("time")
            request_count = args.get("count", 100)
            if cache is not None and request_anchor is None and request_count == cache["count"]:
                cache_age = _age_seconds(now, cache["fetched_at_cst"])
                if cache_age is not None and cache_age < CACHE_TTL_SECONDS[tool]:
                    data = self._kline_cache_data(cache, now=now)
                    return _envelope(
                        ok=True,
                        tool=tool,
                        now=now,
                        data=data,
                        pub_time=data.get("pub_time"),
                        fetched_at_cst=cache["fetched_at_cst"],
                        last_success_at=cache["last_success_at"],
                        freshness_status=data["freshness_status"],
                        from_cache=True,
                        status_marker=cache["status_marker"],
                        data_age_seconds=cache_age,
                        cursor_or_version=f"kline:{args['code']}:{cache['anchor']}",
                    )
            anchor = int(args["time"]) if "time" in args else None
            final_count = int(request_count)
            env = self._invoke(
                tool,
                args,
                sid,
                params_hash,
                lambda payload, finish: self._process_kline(
                    payload,
                    finish,
                    code=args["code"],
                    anchor=anchor,
                    count=final_count,
                ),
            )
            if not env["ok"] and cache is not None:
                cached_data = self._kline_cache_data(cache)
                return self._attach_cache_fallback(
                    env,
                    tool=tool,
                    cached_data=cached_data,
                    cached_pub_time=(cached_data or {}).get("pub_time"),
                    cached_fetched_at=cache["fetched_at_cst"],
                    cached_last_success=cache["last_success_at"],
                    now=self._now(),
                )
            return env

    def _kline_cache_data(
        self, cache: dict[str, Any], *, now: datetime | None = None
    ) -> dict[str, Any]:
        bars = cache.get("bars") or []
        if bars:
            newest = datetime.fromtimestamp(int(bars[-1]["time"]), tz=CN_TZ)
            pub_time: str | None = fmt_cst(newest)
        else:
            pub_time = None
        if now is not None:
            if pub_time is not None:
                age = _age_seconds(now, pub_time)
                freshness = _freshness_from_age(age, live=120, delayed=600)
            else:
                freshness = "live"
        else:
            freshness = "live"
        return {
            "code": cache["code"],
            "anchor": cache["anchor"],
            "count": cache["count"],
            "bars": bars,
            "status_marker": cache["status_marker"],
            "source": "jin10_mcp",
            "pub_time": pub_time,
            "fetched_at_cst": cache["fetched_at_cst"],
            "last_success_at": cache["last_success_at"],
            "freshness_status": freshness,
            "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
            "window_note": "金十 get_kline 仅覆盖近 24 小时；已强制按 time 升序重排",
        }

    # ------------------------------------------------------------------
    # 财经日历 list_calendar
    # ------------------------------------------------------------------
    def _parse_calendar_entry(self, raw: Any, index: int) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ToolValidationError("SCHEMA_INVALID", f"calendar[{index}] 不是对象")
        for field in _CALENDAR_REQUIRED:
            if field not in raw:
                raise ToolValidationError("SCHEMA_INVALID", f"calendar[{index}] 缺少 {field}")
        title = _require_str(raw["title"], f"calendar[{index}].title")
        pub_raw = _require_str(raw["pub_time"], f"calendar[{index}].pub_time")
        if not _CALENDAR_PUB_RE.fullmatch(pub_raw):
            raise ToolValidationError(
                "TIME_INVALID", f"calendar[{index}].pub_time 格式非法: {pub_raw}"
            )
        try:
            pub_dt = datetime.strptime(pub_raw, "%Y-%m-%d %H:%M").replace(tzinfo=CN_TZ)
        except ValueError as exc:
            raise ToolValidationError(
                "TIME_INVALID", f"calendar[{index}].pub_time 非法日期: {pub_raw}"
            ) from exc
        if not _is_int(raw["star"]) or not 1 <= raw["star"] <= 5:
            raise ToolValidationError("SCHEMA_INVALID", f"calendar[{index}].star 非法")
        for field in ("actual", "consensus", "previous", "revised"):
            value = raw[field]
            if value is not None:
                if not isinstance(value, str):
                    raise ToolValidationError(
                        "SCHEMA_INVALID", f"calendar[{index}].{field} 必须为字符串或 null"
                    )
                if value.strip().lower() in _NON_FINITE_TEXT:
                    raise ToolValidationError(
                        "VALUE_INVALID", f"calendar[{index}].{field} 为非有限数值"
                    )
        affect_txt = raw["affect_txt"]
        if not isinstance(affect_txt, str):
            raise ToolValidationError("SCHEMA_INVALID", f"calendar[{index}].affect_txt 必须为字符串")
        pub_time_iso = fmt_cst(pub_dt)
        entry = {
            "title": title,
            "pub_time": pub_raw,
            "pub_time_iso_cst": pub_time_iso,
            "star": int(raw["star"]),
            "actual": raw["actual"],
            "consensus": raw["consensus"],
            "previous": raw["previous"],
            "revised": raw["revised"],
            "affect_txt": affect_txt,
            "pub_time_tz_note": calendar_mod.PUB_TIME_TZ_NOTE,
            "affect_txt_disclaimer": calendar_mod.AFFECT_TXT_DISCLAIMER,
            "entry_key": content_hash({"title": title.strip(), "pub_time": pub_raw}),
        }
        return entry

    def _process_calendar(
        self,
        payload: dict[str, Any],
        now: datetime,
        holidays: dict[str, Any] | None,
    ) -> dict[str, Any]:
        data = payload.get("data")
        if not isinstance(data, list):
            raise ToolValidationError("SCHEMA_INVALID", "list_calendar.data 必须为数组")
        entries = [self._parse_calendar_entry(raw, idx) for idx, raw in enumerate(data)]
        effective_holidays = holidays if holidays is not None else self.holidays
        saved = calendar_mod.save_calendar_snapshot(
            self.store, entries, now=now, holidays=effective_holidays
        )
        for entry in saved["entries"]:
            entry["source"] = "jin10_mcp"
            entry["fetched_at_cst"] = fmt_cst(now)
            entry["last_success_at"] = fmt_cst(now)
            entry["freshness_status"] = "live"
            entry["freshness_label"] = FRESHNESS_LABELS["live"]
        saved["source"] = "jin10_mcp"
        saved["last_success_at"] = fmt_cst(now)
        revision_max = max(
            (int(entry.get("revision_id") or 0) for entry in saved["entries"]),
            default=0,
        )
        return {
            "data": saved,
            "pub_time": saved["entries"][0]["pub_time_iso_cst"] if saved["entries"] else None,
            "freshness_status": "live",
            "cursor_or_version": f"revision-{revision_max}" if revision_max else saved.get("week_key"),
            "normalized_hash": content_hash(saved),
        }

    def list_calendar(
        self,
        *,
        session_id: str | None = None,
        holidays: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        args, params_hash = _validate_tool_call("list_calendar", {})
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "list_calendar"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                return self._calendar_circuit_cache(
                    now=now, circuit=circuit, holidays=holidays
                )
            interval = MIN_INTERVAL_SECONDS[tool]
            windows = [
                (f"tool:{tool}", self.store.get_window_ts(f"tool:{tool}"), interval),
                (f"session:{sid}:{tool}", self.store.get_window_ts(f"session:{sid}:{tool}"), interval),
            ]
            blocked = self._min_interval_block(tool, sid, now, params_hash, args, windows)
            if blocked is not None:
                return blocked
            env = self._invoke(
                tool,
                args,
                sid,
                params_hash,
                lambda payload, finish: self._process_calendar(payload, finish, holidays),
            )
            if env["ok"]:
                self._touch_windows([("tool:list_calendar", interval), (f"session:{sid}:list_calendar", interval)], self._now())
                return env
            fallback = self._calendar_failure_fallback(env, holidays=holidays)
            return fallback if fallback is not None else env

    def _calendar_failure_fallback(
        self,
        env: dict[str, Any],
        *,
        holidays: dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        now = self._now()
        view = calendar_mod.calendar_view(
            self.store,
            holidays=holidays if holidays is not None else self.holidays,
        )
        raw_entries = view.get("entries") or []
        if not raw_entries:
            return None
        circuit = self.store.get_circuit("jin10_mcp", now=now)
        source_state = self.store.get_source_state("jin10_mcp") or {}
        freshness = "circuit_open" if circuit["is_open"] else "stale_cache"
        entries = []
        for entry in raw_entries:
            item = dict(entry)
            _annotate_cache_entry(
                item, now=now, freshness=freshness, source_state=source_state
            )
            entries.append(item)
        view["entries"] = entries
        view["source"] = "jin10_mcp"
        view["fetched_at_cst"] = fmt_cst(now)
        view["freshness_status"] = freshness
        view["freshness_label"] = FRESHNESS_LABELS.get(freshness, "异常降级")
        first_pub = entries[0].get("pub_time_iso_cst") or entries[0].get("pub_time")
        last_success = view.get("last_success_at") or source_state.get("last_success_at")
        latest_entry_ts = max(
            (e.get("fetched_at_cst") for e in entries if e.get("fetched_at_cst")),
            default=last_success,
        )
        fallback = _envelope(
            ok=True,
            tool="list_calendar",
            now=now,
            data=view,
            pub_time=first_pub,
            last_success_at=last_success,
            freshness_status=freshness,
            reason=f"{env.get('reason') or '金十请求失败'}；日历已回退只读缓存",
            error_code=env.get("error_code") or "STALE_CACHE_FALLBACK",
            from_cache=True,
            degraded=True,
            next_retry_at=(
                circuit.get("next_retry_at")
                if circuit["is_open"]
                else env.get("next_retry_at")
            ),
            data_age_seconds=_age_seconds(now, latest_entry_ts),
        )
        fallback["stale_fallback"] = True
        fallback["http_status"] = env.get("http_status")
        return fallback

    def _calendar_circuit_cache(
        self,
        *,
        now: datetime,
        circuit: dict[str, Any],
        holidays: dict[str, Any] | None,
    ) -> dict[str, Any]:
        view = calendar_mod.calendar_view(
            self.store,
            holidays=holidays if holidays is not None else self.holidays,
        )
        source_state = self.store.get_source_state("jin10_mcp") or {}
        entries = []
        for entry in view.get("entries") or []:
            item = dict(entry)
            _annotate_cache_entry(
                item, now=now, freshness="circuit_open", source_state=source_state
            )
            entries.append(item)
        if not entries:
            return _envelope(
                ok=False,
                tool="list_calendar",
                now=now,
                freshness_status="circuit_open",
                reason=self._circuit_reason(circuit),
                error_code="CIRCUIT_OPEN",
                next_retry_at=circuit.get("next_retry_at"),
            )
        view["entries"] = entries
        view["source"] = "jin10_mcp"
        view["fetched_at_cst"] = fmt_cst(now)
        view["freshness_status"] = "circuit_open"
        view["freshness_label"] = FRESHNESS_LABELS["circuit_open"]
        first_pub = entries[0].get("pub_time_iso_cst") or entries[0].get("pub_time")
        last_success = view.get("last_success_at")
        return _envelope(
            ok=True,
            tool="list_calendar",
            now=now,
            data=view,
            pub_time=first_pub,
            last_success_at=last_success,
            freshness_status="circuit_open",
            reason=f"{self._circuit_reason(circuit)}；日历已切换只读缓存",
            error_code="CIRCUIT_OPEN",
            from_cache=True,
            degraded=True,
            next_retry_at=circuit.get("next_retry_at"),
        )

    # ------------------------------------------------------------------
    # 快讯 list_flash
    # ------------------------------------------------------------------
    def _parse_flash_item(self, raw: Any, index: int) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ToolValidationError("SCHEMA_INVALID", f"flash[{index}] 不是对象")
        content = _require_str(raw.get("content"), f"flash[{index}].content")
        time_raw = _require_str(raw.get("time"), f"flash[{index}].time")
        url_raw = _require_str(raw.get("url"), f"flash[{index}].url")
        dt = _parse_datetime_field(time_raw, f"flash[{index}].time", require_tz=True)
        normalized_url = _normalize_flash_url(url_raw)
        if not normalized_url.startswith(("http://", "https://")):
            raise ToolValidationError("SCHEMA_INVALID", f"flash[{index}].url 非法")
        return {
            "content": content,
            "time": time_raw,
            "url": normalized_url,
            "raw_url": url_raw,
            "pub_time": fmt_cst(dt),
            "pub_time_raw": time_raw,
            "source_id": _source_id_from_url(normalized_url),
        }

    def _process_flash_page(
        self,
        payload: dict[str, Any],
        now: datetime,
        state: dict[str, Any],
    ) -> dict[str, Any]:
        items_raw, has_more, next_cursor = _extract_list_meta(payload)
        new_items: list[dict[str, Any]] = []
        seen_page: set[str] = set()
        hit_existing = bool(state.get("hit_existing"))
        for idx, raw in enumerate(items_raw):
            parsed = self._parse_flash_item(raw, idx)
            url = parsed["url"]
            if url in seen_page:
                continue
            seen_page.add(url)
            if self.store.flash_exists(url):
                state["hit_existing"] = True
                hit_existing = True
                break
            age = _age_seconds(now, parsed["pub_time"])
            freshness = _freshness_from_age(age, live=120, delayed=3600)
            item = {
                **parsed,
                "source": "jin10_mcp",
                "quality_status": QUALITY_OK,
                "fetched_at_cst": fmt_cst(now),
                "last_success_at": fmt_cst(now),
                "freshness_status": freshness,
                "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
            }
            new_items.append(item)
        inserted = self.store.upsert_flash_items(
            new_items, fetched_at=now, last_success_at=now
        )
        state["pages"] = int(state.get("pages") or 0) + 1
        pages = int(state["pages"])
        max_pages = int(state.get("max_pages") or 2)
        should_stop = hit_existing or not has_more or not next_cursor or pages >= max_pages
        page_data = {
            "items": new_items,
            "new_count": inserted,
            "has_more": has_more,
            "next_cursor": next_cursor,
            "hit_existing": hit_existing,
            "page": pages,
            "should_stop": should_stop,
            "source": "jin10_mcp",
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": fmt_cst(now),
            "freshness_status": "live",
            "freshness_label": FRESHNESS_LABELS["live"],
        }
        pub_time = new_items[0]["pub_time"] if new_items else None
        return {
            "data": page_data,
            "pub_time": pub_time,
            "freshness_status": "live",
            "cursor_or_version": next_cursor,
            "normalized_hash": content_hash(new_items),
        }

    def list_flash(
        self,
        *,
        session_id: str | None = None,
        max_pages: int = 2,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        raw_args: dict[str, Any] = {}
        if cursor is not None:
            raw_args["cursor"] = cursor
        args, params_hash = _validate_tool_call("list_flash", raw_args)
        if not _is_int(max_pages) or not 1 <= max_pages <= 2:
            raise ValueError("list_flash 单次最多 2 页")
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "list_flash"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                return self._flash_circuit_cache(now=now, circuit=circuit)
            interval = MIN_INTERVAL_SECONDS[tool]
            windows = [
                (f"tool:{tool}", self.store.get_window_ts(f"tool:{tool}"), interval),
                (f"session:{sid}:{tool}", self.store.get_window_ts(f"session:{sid}:{tool}"), interval),
            ]
            blocked = self._min_interval_block(tool, sid, now, params_hash, args, windows)
            if blocked is not None:
                return blocked
            state: dict[str, Any] = {"hit_existing": False, "pages": 0, "max_pages": max_pages}
            all_items: list[dict[str, Any]] = []
            current_cursor = args.get("cursor")
            pages_fetched = 0
            last_env: dict[str, Any] | None = None
            last_page: dict[str, Any] = {}
            had_success = False
            while pages_fetched < max_pages:
                page_args: dict[str, Any] = {}
                if current_cursor:
                    page_args["cursor"] = current_cursor
                page_args_norm, page_hash = _validate_tool_call("list_flash", page_args)
                env = self._invoke(
                    tool,
                    page_args_norm,
                    sid,
                    page_hash,
                    lambda payload, finish: self._process_flash_page(payload, finish, state),
                )
                if not env["ok"]:
                    if had_success and last_env is not None:
                        combined = _envelope(
                            ok=True,
                            tool=tool,
                            now=self._now(),
                            data={
                                "items": all_items,
                                "new_count": len(all_items),
                                "pages": pages_fetched,
                                "has_more": bool(last_page.get("has_more")),
                                "next_cursor": last_page.get("next_cursor"),
                                "hit_existing": bool(state.get("hit_existing")),
                                "should_stop": bool(last_page.get("should_stop")),
                                "partial_pages": True,
                                "source": "jin10_mcp",
                                "fetched_at_cst": fmt_cst(self._now()),
                                "last_success_at": fmt_cst(self._now()),
                                "freshness_status": "live",
                                "freshness_label": FRESHNESS_LABELS["live"],
                            },
                            pub_time=all_items[0]["pub_time"] if all_items else None,
                            last_success_at=self._now(),
                            freshness_status="live",
                            from_cache=False,
                            degraded=True,
                            reason=f"后续分页失败: {env.get('reason')}",
                            error_code=env.get("error_code"),
                            extra={"pages": pages_fetched, "partial_pages": True},
                        )
                        self._touch_windows(
                            [("tool:list_flash", interval), (f"session:{sid}:list_flash", interval)],
                            self._now(),
                        )
                        return combined
                    return env
                had_success = True
                last_env = env
                page_data = env.get("data") or {}
                last_page = page_data
                all_items.extend(page_data.get("items") or [])
                pages_fetched += 1
                current_cursor = page_data.get("next_cursor")
                if page_data.get("should_stop"):
                    break
            if last_env is None:
                return _envelope(
                    ok=False,
                    tool=tool,
                    now=self._now(),
                    freshness_status="error",
                    error_code="NO_PAGE",
                    reason="未取得快讯分页结果",
                )
            combined_data = {
                "items": all_items,
                "new_count": len(all_items),
                "pages": pages_fetched,
                "has_more": bool(last_page.get("has_more")),
                "next_cursor": last_page.get("next_cursor"),
                "hit_existing": bool(state.get("hit_existing")),
                "should_stop": bool(last_page.get("should_stop")),
                "source": "jin10_mcp",
                "fetched_at_cst": fmt_cst(self._now()),
                "last_success_at": fmt_cst(self._now()),
                "freshness_status": "live",
                "freshness_label": FRESHNESS_LABELS["live"],
            }
            last_env["data"] = combined_data
            last_env["pub_time"] = all_items[0]["pub_time"] if all_items else None
            last_env["cursor_or_version"] = combined_data.get("next_cursor")
            self._touch_windows(
                [("tool:list_flash", interval), (f"session:{sid}:list_flash", interval)],
                self._now(),
            )
            return last_env

    def _flash_circuit_cache(
        self, *, now: datetime, circuit: dict[str, Any]
    ) -> dict[str, Any]:
        rows = self.store.list_flash(limit=50)
        source_state = self.store.get_source_state("jin10_mcp") or {}
        last_success = source_state.get("last_success_at")
        items: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            _annotate_cache_entry(
                item,
                now=now,
                freshness="circuit_open",
                source_state=source_state,
            )
            items.append(item)
        if not items:
            return _envelope(
                ok=False,
                tool="list_flash",
                now=now,
                freshness_status="circuit_open",
                reason=self._circuit_reason(circuit),
                error_code="CIRCUIT_OPEN",
                next_retry_at=circuit.get("next_retry_at"),
            )
        data = {
            "items": items,
            "new_count": 0,
            "pages": 0,
            "has_more": False,
            "next_cursor": source_state.get("last_cursor"),
            "hit_existing": True,
            "should_stop": True,
            "source": "jin10_mcp",
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": last_success,
            "freshness_status": "circuit_open",
            "freshness_label": FRESHNESS_LABELS["circuit_open"],
        }
        return _envelope(
            ok=True,
            tool="list_flash",
            now=now,
            data=data,
            pub_time=items[0].get("pub_time"),
            last_success_at=last_success,
            freshness_status="circuit_open",
            reason=f"{self._circuit_reason(circuit)}；快讯已切换只读缓存",
            error_code="CIRCUIT_OPEN",
            from_cache=True,
            degraded=True,
            next_retry_at=circuit.get("next_retry_at"),
        )

    # ------------------------------------------------------------------
    # 文章 get_news / search_news / list_news / search_flash
    # ------------------------------------------------------------------
    def _process_news(
        self,
        payload: dict[str, Any],
        now: datetime,
        article_id: str,
    ) -> dict[str, Any]:
        data = payload.get("data")
        if not isinstance(data, dict):
            raise ToolValidationError("SCHEMA_INVALID", "get_news.data 必须为对象")
        for field in ("id", "title", "time", "url", "content"):
            if field not in data:
                raise ToolValidationError("SCHEMA_INVALID", f"get_news 缺少字段 {field}")
        article_id_out = _require_str(data["id"], "id")
        if str(article_id_out) != str(article_id):
            raise ToolValidationError("VALUE_INVALID", "get_news 返回 id 与请求不一致")
        title = _require_str(data["title"], "title")
        url = _require_str(data["url"], "url")
        if not isinstance(data["content"], str):
            raise ToolValidationError("SCHEMA_INVALID", "content 必须为字符串")
        introduction = data.get("introduction")
        if introduction is not None and not isinstance(introduction, str):
            raise ToolValidationError("SCHEMA_INVALID", "introduction 必须为字符串或 null")
        dt = _parse_datetime_field(data["time"], "time", require_tz=True)
        pub_time = fmt_cst(dt)
        quality_status, quality_reason = assess_news_content(data["content"])
        placeholder = quality_status == QUALITY_PLACEHOLDER
        normalized = {
            "id": str(article_id_out),
            "title": title,
            "url": url,
            "time": pub_time,
            "pub_time": pub_time,
            "introduction": None if placeholder else introduction,
            "content": None if placeholder else data["content"],
            "quality_status": quality_status,
            "quality_reason": quality_reason or None,
            "body_available": not placeholder,
            "source": "jin10_mcp",
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": fmt_cst(now),
            "freshness_status": "live",
            "freshness_label": FRESHNESS_LABELS["live"],
        }
        self.store.upsert_news_article(
            {
                "id": str(article_id_out),
                "url": url,
                "title": title,
                "time": pub_time,
                "content": data["content"],
                "introduction": introduction,
                "source": "jin10_mcp",
            },
            quality_status=quality_status,
            fetched_at=now,
        )
        return {
            "data": normalized,
            "pub_time": pub_time,
            "freshness_status": "live",
            "quality_status": quality_status,
            "cursor_or_version": f"news:{article_id_out}",
            "normalized_hash": content_hash(normalized),
        }

    def _news_from_cache(
        self, cached: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        age = _age_seconds(now, cached["fetched_at_cst"])
        freshness = _freshness_from_age(age, live=300, delayed=1800)
        placeholder = cached["quality_status"] == QUALITY_PLACEHOLDER
        data = {
            "id": cached["id"],
            "title": cached["title"],
            "url": cached["url"],
            "time": cached["time"],
            "pub_time": cached["time"],
            "introduction": cached["introduction"],
            "content": None if placeholder else cached["content"],
            "quality_status": cached["quality_status"],
            "quality_reason": None,
            "body_available": not placeholder,
            "source": cached["source"],
            "fetched_at_cst": cached["fetched_at_cst"],
            "last_success_at": cached["last_success_at"],
            "freshness_status": freshness,
            "freshness_label": FRESHNESS_LABELS.get(freshness, "异常降级"),
        }
        return data

    def get_news(self, article_id: str, *, session_id: str | None = None) -> dict[str, Any]:
        args, params_hash = _validate_tool_call("get_news", {"id": article_id})
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "get_news"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            cache = self.store.get_news_article(args["id"])
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                cached_data = self._news_from_cache(cache, now) if cache else None
                return self._degraded_from_cache(
                    tool=tool,
                    cached_data=cached_data,
                    cached_pub_time=(cached_data or {}).get("pub_time"),
                    cached_fetched_at=(cache or {}).get("fetched_at_cst"),
                    cached_last_success=(cache or {}).get("last_success_at"),
                    now=now,
                    freshness="circuit_open",
                    error_code="CIRCUIT_OPEN",
                    reason=self._circuit_reason(circuit),
                    next_retry_at=circuit.get("next_retry_at"),
                )
            if cache is not None:
                cache_age = _age_seconds(now, cache["fetched_at_cst"])
                if cache_age is not None and cache_age < CACHE_TTL_SECONDS[tool]:
                    data = self._news_from_cache(cache, now)
                    return _envelope(
                        ok=True,
                        tool=tool,
                        now=now,
                        data=data,
                        pub_time=data["pub_time"],
                        fetched_at_cst=cache["fetched_at_cst"],
                        last_success_at=cache["last_success_at"],
                        freshness_status=data["freshness_status"],
                        from_cache=True,
                        quality_status=cache["quality_status"],
                        data_age_seconds=cache_age,
                        cursor_or_version=f"news:{cache['id']}",
                    )
            env = self._invoke(
                tool,
                args,
                sid,
                params_hash,
                lambda payload, finish: self._process_news(payload, finish, args["id"]),
            )
            if not env["ok"] and cache is not None:
                cached_data = self._news_from_cache(cache, self._now())
                return self._attach_cache_fallback(
                    env,
                    tool=tool,
                    cached_data=cached_data,
                    cached_pub_time=cached_data.get("pub_time"),
                    cached_fetched_at=cache["fetched_at_cst"],
                    cached_last_success=cache["last_success_at"],
                    now=self._now(),
                )
            return env

    def _parse_article_list_item(self, raw: Any, index: int, *, prefix: str) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise ToolValidationError("SCHEMA_INVALID", f"{prefix}[{index}] 不是对象")
        for field in ("id", "title", "time", "url"):
            if field not in raw:
                raise ToolValidationError("SCHEMA_INVALID", f"{prefix}[{index}] 缺少 {field}")
        article_id = _require_str(raw["id"], f"{prefix}[{index}].id")
        title = _require_str(raw["title"], f"{prefix}[{index}].title")
        url = _require_str(raw["url"], f"{prefix}[{index}].url")
        dt = _parse_datetime_field(raw["time"], f"{prefix}[{index}].time", require_tz=True)
        introduction = raw.get("introduction")
        if introduction is not None and not isinstance(introduction, str):
            raise ToolValidationError("SCHEMA_INVALID", f"{prefix}[{index}].introduction 非法")
        return {
            "id": str(article_id),
            "title": title,
            "url": url,
            "introduction": introduction,
            "time": fmt_cst(dt),
            "pub_time": fmt_cst(dt),
        }

    def _process_news_list(
        self, payload: dict[str, Any], now: datetime, *, prefix: str
    ) -> dict[str, Any]:
        items_raw, has_more, next_cursor = _extract_list_meta(payload)
        items: list[dict[str, Any]] = []
        for idx, raw in enumerate(items_raw):
            item = self._parse_article_list_item(raw, idx, prefix=prefix)
            item.update(
                {
                    "source": "jin10_mcp",
                    "fetched_at_cst": fmt_cst(now),
                    "last_success_at": fmt_cst(now),
                    "freshness_status": "live",
                    "freshness_label": FRESHNESS_LABELS["live"],
                }
            )
            items.append(item)
        data = {
            "items": items,
            "has_more": has_more,
            "next_cursor": next_cursor,
            "count": len(items),
            "source": "jin10_mcp",
            "fetched_at_cst": fmt_cst(now),
            "last_success_at": fmt_cst(now),
            "freshness_status": "live",
            "freshness_label": FRESHNESS_LABELS["live"],
        }
        return {
            "data": data,
            "pub_time": items[0]["pub_time"] if items else None,
            "freshness_status": "live",
            "cursor_or_version": next_cursor,
            "normalized_hash": content_hash(items),
        }

    def search_news(
        self,
        keyword: str,
        *,
        cursor: str | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        raw_args: dict[str, Any] = {"keyword": keyword}
        if cursor is not None:
            raw_args["cursor"] = cursor
        args, params_hash = _validate_tool_call("search_news", raw_args)
        sid = self._clean_session(session_id or self.default_session_id)
        return self._invoke(
            "search_news",
            args,
            sid,
            params_hash,
            lambda payload, finish: self._process_news_list(payload, finish, prefix="search_news"),
        )

    def list_news(
        self, *, cursor: str | None = None, session_id: str | None = None
    ) -> dict[str, Any]:
        raw_args: dict[str, Any] = {}
        if cursor is not None:
            raw_args["cursor"] = cursor
        args, params_hash = _validate_tool_call("list_news", raw_args)
        sid = self._clean_session(session_id or self.default_session_id)
        return self._invoke(
            "list_news",
            args,
            sid,
            params_hash,
            lambda payload, finish: self._process_news_list(payload, finish, prefix="list_news"),
        )

    def search_flash(self, keyword: str, *, session_id: str | None = None) -> dict[str, Any]:
        args, params_hash = _validate_tool_call("search_flash", {"keyword": keyword})
        sid = self._clean_session(session_id or self.default_session_id)

        def _process(payload: dict[str, Any], now: datetime) -> dict[str, Any]:
            items_raw, has_more, next_cursor = _extract_list_meta(payload)
            items = []
            for idx, raw in enumerate(items_raw):
                parsed = self._parse_flash_item(raw, idx)
                parsed.update(
                    {
                        "source": "jin10_mcp",
                        "fetched_at_cst": fmt_cst(now),
                        "last_success_at": fmt_cst(now),
                        "freshness_status": "live",
                        "freshness_label": FRESHNESS_LABELS["live"],
                    }
                )
                items.append(parsed)
            data = {
                "items": items,
                "has_more": has_more,
                "next_cursor": next_cursor,
                "count": len(items),
                "source": "jin10_mcp",
                "fetched_at_cst": fmt_cst(now),
                "last_success_at": fmt_cst(now),
                "freshness_status": "live",
                "freshness_label": FRESHNESS_LABELS["live"],
            }
            return {
                "data": data,
                "pub_time": items[0]["pub_time"] if items else None,
                "freshness_status": "live",
                "cursor_or_version": next_cursor,
                "normalized_hash": content_hash(items),
            }

        return self._invoke("search_flash", args, sid, params_hash, _process)

    # ------------------------------------------------------------------
    # 资源 quote://codes
    # ------------------------------------------------------------------
    def read_resource(
        self, uri: str = "quote://codes", *, session_id: str | None = None
    ) -> dict[str, Any]:
        if uri not in RESOURCE_WHITELIST:
            raise ValueError(f"资源不在只读白名单中: {uri}")
        sid = self._clean_session(session_id or self.default_session_id)
        tool = "resources/read"
        with self._lock:
            if not mcp_enabled():
                return disabled_envelope(tool)
            now = self._now()
            circuit = self.store.get_circuit("jin10_mcp", now=now)
            if circuit["is_open"]:
                return _envelope(
                    ok=False,
                    tool=tool,
                    now=now,
                    freshness_status="circuit_open",
                    reason=self._circuit_reason(circuit),
                    error_code="CIRCUIT_OPEN",
                    next_retry_at=circuit.get("next_retry_at"),
                )
            if not self._initialized:
                init_env = self._initialize_locked(sid)
                if not init_env.get("ok"):
                    init_env = dict(init_env)
                    init_env["tool"] = tool
                    return init_env
            params = {"uri": uri}
            params_hash, params_summary = self._params_summary(tool, params)
            tr = self._outbound_rpc(
                "resources/read",
                params,
                tool=tool,
                bucket=HANDSHAKE_BUFFER_BUCKET,
                session_id=sid,
                expect_http=200,
            )
            if not tr["ok"]:
                return self._envelope_from_transport_failure(tool, tr, self._now())

            def _parse(payload: dict[str, Any], finish: datetime) -> dict[str, Any]:
                data = payload.get("data")
                if not isinstance(data, list):
                    raise ToolValidationError("SCHEMA_INVALID", "quote://codes data 必须为数组")
                codes = []
                seen: set[str] = set()
                for idx, raw in enumerate(data):
                    if not isinstance(raw, dict):
                        raise ToolValidationError("SCHEMA_INVALID", f"codes[{idx}] 不是对象")
                    code = _require_str(raw.get("code"), f"codes[{idx}].code")
                    name = _require_str(raw.get("name"), f"codes[{idx}].name")
                    if code in seen:
                        raise ToolValidationError("VALUE_INVALID", f"codes 重复: {code}")
                    seen.add(code)
                    codes.append({"code": code, "name": name})
                out = {
                    "uri": uri,
                    "codes": codes,
                    "count": len(codes),
                    "source": "jin10_mcp",
                    "pub_time": None,
                    "fetched_at_cst": fmt_cst(finish),
                    "last_success_at": fmt_cst(finish),
                    "freshness_status": "live",
                    "freshness_label": FRESHNESS_LABELS["live"],
                }
                return {
                    "data": out,
                    "pub_time": None,
                    "freshness_status": "live",
                    "cursor_or_version": f"codes:{len(codes)}",
                    "normalized_hash": content_hash(codes),
                }

            payload = extract_business_payload(tr["result"])
            error_code, reason = validate_business_payload(payload)
            if error_code:
                return self._business_failure(
                    tool=tool,
                    session_id=sid,
                    transport=tr,
                    params_hash=params_hash,
                    params_summary=params_summary,
                    now=self._now(),
                    error_code=error_code,
                    reason=reason,
                )
            try:
                processed = _parse(payload or {}, self._now())
            except ToolValidationError as exc:
                return self._business_failure(
                    tool=tool,
                    session_id=sid,
                    transport=tr,
                    params_hash=params_hash,
                    params_summary=params_summary,
                    now=self._now(),
                    error_code=exc.code,
                    reason=exc.reason,
                )
            finished = self._now()
            self._finalize_success(
                tool=tool,
                method="resources/read",
                session_id=sid,
                params_hash=params_hash,
                params_summary=params_summary,
                transport=tr,
                processed=processed,
                now=finished,
            )
            return _envelope(
                ok=True,
                tool=tool,
                now=finished,
                data=processed["data"],
                freshness_status="live",
                cursor_or_version=processed["cursor_or_version"],
            )

    # ------------------------------------------------------------------
    # 统一入口（白名单校验后路由）
    # ------------------------------------------------------------------
    def call_tool(
        self,
        tool: str,
        arguments: dict[str, Any] | None = None,
        *,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        args, _ = _validate_tool_call(tool, arguments)
        sid = session_id or self.default_session_id
        if tool == "get_quote":
            return self.get_quote(args["code"], session_id=sid)
        if tool == "get_kline":
            return self.get_kline(
                args["code"],
                anchor_time=args.get("time"),
                count=args.get("count"),
                session_id=sid,
            )
        if tool == "list_calendar":
            return self.list_calendar(session_id=sid)
        if tool == "list_flash":
            return self.list_flash(session_id=sid, cursor=args.get("cursor"))
        if tool == "get_news":
            return self.get_news(args["id"], session_id=sid)
        if tool == "search_news":
            return self.search_news(
                args["keyword"], cursor=args.get("cursor"), session_id=sid
            )
        if tool == "search_flash":
            return self.search_flash(args["keyword"], session_id=sid)
        if tool == "list_news":
            return self.list_news(cursor=args.get("cursor"), session_id=sid)
        raise ValueError(f"工具不在只读白名单中: {tool}")


def _result_error_message(result: dict[str, Any]) -> str:
    content = result.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text.strip():
                    try:
                        parsed = json.loads(text)
                    except ValueError:
                        return redact_secrets(text)[:200]
                    if isinstance(parsed, dict):
                        msg = parsed.get("message") or parsed.get("error") or parsed
                        return redact_secrets(str(msg))[:200]
                    return redact_secrets(str(parsed))[:200]
    return "上游工具报错"


__all__ = [
    "CACHE_TTL_SECONDS",
    "CIRCUIT_BACKOFFS",
    "CIRCUIT_FAILURE_THRESHOLD",
    "FRESHNESS_LABELS",
    "FRESHNESS_VALUES",
    "HANDSHAKE_BUFFER_BUCKET",
    "JIN10_MCP_URL",
    "MAIN_QUOTE_CODES",
    "MAX_CONCURRENCY",
    "MAX_DAILY_CALLS",
    "MIN_INTERVAL_SECONDS",
    "PROTOCOL_VERSION",
    "QUALITY_OK",
    "QUALITY_PLACEHOLDER",
    "REQUEST_TIMEOUT_S",
    "RESERVE_A_SHARE_CODES",
    "RESOURCE_WHITELIST",
    "SESSION_DAILY_LIMIT",
    "TOOL_BUCKET_LIMITS",
    "TOOL_DAILY_LIMITS",
    "TOOL_WHITELIST",
    "Jin10MCPClient",
    "ToolValidationError",
    "assess_news_content",
    "configured_daily_limit",
    "disabled_envelope",
    "extract_business_payload",
    "jin10_api_key",
    "jin10_mcp_url",
    "mcp_enabled",
    "news_hub_v2_enabled",
    "parse_mcp_frames",
    "redact_secrets",
    "validate_business_payload",
]
