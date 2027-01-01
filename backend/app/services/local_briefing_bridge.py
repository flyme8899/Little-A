"""Wave UX-3 PR-UX3A 本机盘后复盘只读桥接服务（默认 OFF，纯 stdlib + Pydantic，零外联零写入）。

安全与隐私边界：
- 仅消费服务端受控注入的 ``local_briefing_root``，文件名全部由已校验日期 digits 固定拼接，
  物理不接触 holdings.json / .env / watchlist / A1 / A2 / v2.2-B 等私有或未到期文件。
- 读取前校验：逐级拒绝符号链接与 Windows junction（含父目录分量）、realpath 归一后必须
  严格位于 root 内、stat.S_ISREG 普通文件、大小 <= 4 MiB、JSON 深度 <= 12、数组长度 <= 2,000。
- 仅投影 Pro-Lite v2.0-A / v2.2-A 白名单公开字段；所有响应/内部模型 extra="forbid"；
  所有异常统一映射稳定 reason_code，绝不把路径、盘符、主机名、堆栈或原始异常字符串外抛。
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import os
import re
import socket
import stat
from datetime import date, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, ValidationError

from app.services.cn_trading_calendar import is_cn_trading_day_offline

SH_TZ = ZoneInfo("Asia/Shanghai")
MAX_FILE_BYTES = 4_194_304
MAX_JSON_DEPTH = 12
MAX_ARRAY_LEN = 2_000
MAX_AVAILABLE_DATES = 60
MAX_LIST_ITEMS = 2_000
MAX_MARKDOWN_CHARS = 2_000_000

REASON_OK = "ok"
REASON_ROOT_NOT_CONFIGURED = "root_not_configured"
REASON_ROOT_UNAVAILABLE = "root_unavailable"
REASON_FILE_MISSING = "file_missing"
REASON_UNSAFE_PATH = "unsafe_path"
REASON_NOT_REGULAR_FILE = "not_regular_file"
REASON_FILE_TOO_LARGE = "file_too_large"
REASON_LIMIT_EXCEEDED = "limit_exceeded"
REASON_JSON_INVALID = "json_invalid"
REASON_SCHEMA_INVALID = "schema_invalid"
REASON_TRADE_DATE_MISMATCH = "trade_date_mismatch"
REASON_NON_TRADING_DAY = "non_trading_day"
REASON_CALENDAR_OUT_OF_COVERAGE = "calendar_out_of_coverage"
REASON_NO_AVAILABLE_DATE = "no_available_date"
REASON_INTERNAL_UNAVAILABLE = "internal_unavailable"

_STABLE_REASONS = frozenset({
    REASON_OK,
    REASON_ROOT_NOT_CONFIGURED,
    REASON_ROOT_UNAVAILABLE,
    REASON_FILE_MISSING,
    REASON_UNSAFE_PATH,
    REASON_NOT_REGULAR_FILE,
    REASON_FILE_TOO_LARGE,
    REASON_LIMIT_EXCEEDED,
    REASON_JSON_INVALID,
    REASON_SCHEMA_INVALID,
    REASON_TRADE_DATE_MISMATCH,
    REASON_NON_TRADING_DAY,
    REASON_CALENDAR_OUT_OF_COVERAGE,
    REASON_NO_AVAILABLE_DATE,
    REASON_INTERNAL_UNAVAILABLE,
})

_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_FUNNEL_NAME_RE = re.compile(r"daily_funnel_([0-9]{8})\.json")
_REDLIST_NAME_RE = re.compile(r"redlist_([0-9]{8})\.json")
_SYMBOL_RE = re.compile(r"(?:(SH|SZ|BJ)\.?)?([0-9]{6})(?:\.(SH|SZ|BJ))?")
_HEX64_RE = re.compile(r"[0-9a-fA-F]{64}")
_SAFE_TOKEN_RE = re.compile(r"[A-Za-z0-9_.:-]{1,128}")

_DRIVE_PATH_RE = re.compile(r"(?<![A-Za-z])[A-Za-z]:(?:\\|/(?!/))[^\s,，。;；\"'<>|?*]*")
_UNC_PATH_RE = re.compile(r"\\\\[^\s\\/]+(?:\\[^\s,，。;；\"'<>|?*]*)*")
_POSIX_ABS_RE = re.compile(
    r"(?<![A-Za-z0-9_/])/[A-Za-z0-9_.-]+/(?:[^\s/,，。;；<>|?*'\"\\]+/)*"
    r"[^\s/,，。;；<>|?*'\"\\]+(?: [^\s/,，。;；<>|?*'\"\\]+\.[A-Za-z0-9]{1,8})?"
)
_URL_PROTECT_RE = re.compile(r"https?://[^\s<>\"'`]+", re.IGNORECASE)
_FILE_URI_RE = re.compile(r"file://[^\s,，。;；\"'<>|?*]+", re.IGNORECASE)
_TRACE_BLOCK_RE = re.compile(
    r"Traceback \(most recent call last\):(?:[^\r\n]*(?:\r?\n|$))?(?:[ \t]+[^\r\n]*(?:\r?\n|$))*(?:[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception)\b[^\r\n]*(?:\r?\n|$))?",
)
_FILE_FRAME_RE = re.compile(r'File "[^"]*", line [0-9]+(?:, in [^\r\n,]+)?')
_HOST_KV_RE = re.compile(r"(?:hostname\s*[:=]\s*|\bhost\s*:\s*)[^\s,，。;；\"'<>]+", re.IGNORECASE)
_HOST_AT_RE = re.compile(r"@[A-Za-z0-9][A-Za-z0-9_.-]{2,}")
_WIN_BAD_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

_LOCAL_HOSTNAMES: tuple[str, ...] = tuple(
    sorted(
        {
            h
            for h in (
                (os.environ.get("COMPUTERNAME") or "").strip().lower(),
                (os.environ.get("HOSTNAME") or "").strip().lower(),
                (socket.gethostname() or "").strip().lower(),
            )
            if len(h) >= 3
        }
    )
)


class BridgeError(Exception):
    """仅携带稳定机器 reason_code 的内部受控异常（0 路径/0 原始异常串）。"""

    def __init__(self, reason_code: str) -> None:
        self.reason_code = reason_code if reason_code in _STABLE_REASONS else REASON_INTERNAL_UNAVAILABLE
        super().__init__(self.reason_code)


# ---------------------------------------------------------------------------
# 严格 Pydantic 模型（统一 extra="forbid"）
# ---------------------------------------------------------------------------
class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class StatusQuery(_StrictModel):
    pass


class DailyQuery(_StrictModel):
    date: str | None = None


class RedlistQuery(_StrictModel):
    date: str | None = None
    symbol: str


class StatusResponse(_StrictModel):
    status: Literal["available", "unavailable"]
    available_dates: list[str]
    latest_date: str | None
    as_of: str | None
    checked_at: str
    query_snapshot_id: str | None
    source_snapshot_hash: str | None
    tier0_holdings_included: Literal[False] = False
    reason_code: str


class ComparisonItem(_StrictModel):
    report_date: str | None = None
    previous_trade_date: str | None = None
    gap_days: int | None = None
    as_of: str | None = None
    metric_key: str | None = None
    current_value: float | int | None = None
    previous_value: float | int | None = None
    delta: float | int | None = None
    unit: str | None = None
    comparison_status: str | None = None
    missing_reason: str | None = None
    source_ref: str | None = None


class EtfQuote(_StrictModel):
    symbol: str
    name: str | None = None
    pct_chg: float | None = None
    amount_yi: float | None = None
    vr_med20: float | None = None
    tail30_share_pct: float | None = None


class RiskItem(_StrictModel):
    symbol: str | None = None
    name: str | None = None
    severity: str | None = None
    status: str | None = None
    trigger: str
    event_time: str | None = None
    as_of: str | None = None
    evidence_ref: str | None = None


class CandidateItem(_StrictModel):
    symbol: str
    name: str | None = None
    pool: str | None = None
    line1: str | None = None
    line2: str | None = None
    close: float | int | None = None
    pct_chg: float | int | None = None
    evidence_refs: list[str] = []


class DailyResponse(_StrictModel):
    status: Literal["available", "unavailable"]
    reason_code: str
    date: str | None
    as_of: str | None
    checked_at: str
    query_snapshot_id: str | None
    source_snapshot_hash: str | None
    gap_days: int | None
    summary_lines: list[str]
    previous_day_comparison: list[ComparisonItem]
    etf_510300: EtfQuote | None
    etf_510310: EtfQuote | None
    risk_announcement_regulatory: list[RiskItem]
    risk_market_anomaly: list[RiskItem]
    selected_candidates: list[CandidateItem]
    markdown: str | None
    tier0_holdings_included: Literal[False] = False


class RedlistSnapshotFile(_StrictModel):
    as_of: str
    redlist_version: str
    source_snapshot_hash: str | None = None
    symbols: list[str]
    decision_cutoff: str | None = None
    query_snapshot_id: str | None = None
    data_status: str | None = None


class RedlistResponse(_StrictModel):
    redlist_status: Literal["on_redlist", "not_on_redlist", "redlist_unavailable"]
    redlist_version: str | None
    redlist_stale: bool
    redlist_stale_reason: str | None
    as_of: str | None
    checked_at: str
    query_snapshot_id: str | None
    symbol: str
    decision_cutoff: str | None
    data_status: str
    source_snapshot_hash: str | None
    bar_data_hash: None = None
    tier0_holdings_included: Literal[False] = False


# ---------------------------------------------------------------------------
# 时间、日期、代码与哈希基础校验
# ---------------------------------------------------------------------------
def checked_at_now(now: datetime | None = None) -> str:
    dt = (now or datetime.now(SH_TZ)).astimezone(SH_TZ)
    return dt.isoformat(timespec="seconds")


def parse_strict_date(value: str | None) -> date:
    if value is None or not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        raise BridgeError(REASON_SCHEMA_INVALID)
    try:
        d = date.fromisoformat(value)
    except ValueError:
        raise BridgeError(REASON_SCHEMA_INVALID) from None
    if d.isoformat() != value:
        raise BridgeError(REASON_SCHEMA_INVALID)
    return d


def trading_day_verdict(d: date) -> bool:
    verdict = is_cn_trading_day_offline(d)
    if verdict is None:
        raise BridgeError(REASON_CALENDAR_OUT_OF_COVERAGE)
    if verdict is not True:
        raise BridgeError(REASON_NON_TRADING_DAY)
    return True


def normalize_symbol(value: str) -> str | None:
    """与前端 normalizeAshareSymbolCode 同口径：返回规范 ``XXXXXX.SH/SZ/BJ`` 或 None。"""
    if not isinstance(value, str) or not value or value != value.strip():
        return None
    if any(ord(ch) <= 32 or ord(ch) > 126 for ch in value):
        return None
    m = _SYMBOL_RE.fullmatch(value.upper())
    if not m:
        return None
    prefix, digits, suffix = m.groups()
    if prefix and suffix:
        return None
    if digits.startswith(("60", "68", "50", "51", "52", "56", "58")):
        inferred = "SH"
    elif digits.startswith(("00", "30", "15", "16")):
        inferred = "SZ"
    elif digits.startswith(("43", "83", "87", "88", "92")):
        inferred = "BJ"
    else:
        return None
    ex = suffix or prefix or inferred
    return f"{digits}.{inferred}" if ex == inferred else None


def valid_source_hash(value: Any) -> str | None:
    """仅接受真实非空 64 位十六进制 SHA-256 同源哈希；其余一律 None。"""
    if isinstance(value, str) and _HEX64_RE.fullmatch(value):
        return value.lower()
    return None


def _valid_iso_plus8(value: Any) -> bool:
    if not isinstance(value, str) or not value.endswith("+08:00"):
        return False
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return False
    return dt.tzinfo is not None and dt.utcoffset() is not None and dt.utcoffset().total_seconds() == 8 * 3600


def is_loopback_peer(host: str | None) -> bool:
    """仅信真实 TCP peer request.client.host 回环地址（不信 XFF）。"""
    if not host or not isinstance(host, str):
        return False
    raw = host.split("%", 1)[0].strip()
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return False
    return bool(addr.is_loopback)


# ---------------------------------------------------------------------------
# 文本净化（盘符 / UNC / POSIX 绝对路径 / 主机名 / 控制字符）
# ---------------------------------------------------------------------------
def sanitize_text(value: Any, extra_roots: tuple[str, ...] = (), max_len: int = 20_000) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise BridgeError(REASON_SCHEMA_INVALID) from None

    # 先占位保护合法 http(s) URL（占位符仅含 ASCII 字母数字，不触发任何路径/主机正则）
    urls: list[str] = []

    def _save_url(match: re.Match[str]) -> str:
        idx = len(urls)
        urls.append(match.group(0))
        token = f"QXZPHK{idx}QXZEND"
        salt = 0
        while token in value:
            salt += 1
            token = f"QXZPHK{idx}QXZEND{salt}QXZ"
        return token

    text = _URL_PROTECT_RE.sub(_save_url, value)
    for r in extra_roots:
        if isinstance(r, str) and len(r) >= 4:
            text = re.sub(re.escape(r), "[redacted_root]", text, flags=re.IGNORECASE)
            fwd = r.replace("\\", "/")
            if len(fwd) >= 4:
                text = re.sub(re.escape(fwd), "[redacted_root]", text, flags=re.IGNORECASE)
    text = _FILE_URI_RE.sub("[redacted_path]", text)
    text = _DRIVE_PATH_RE.sub("[redacted_path]", text)
    text = _UNC_PATH_RE.sub("[redacted_path]", text)
    text = _POSIX_ABS_RE.sub("[redacted_path]", text)
    text = _TRACE_BLOCK_RE.sub("[redacted_traceback]", text)
    text = _FILE_FRAME_RE.sub("[redacted_frame]", text)
    text = _HOST_KV_RE.sub("[redacted_host]", text)
    text = _HOST_AT_RE.sub("[redacted_host]", text)
    for h in _LOCAL_HOSTNAMES:
        text = re.sub(re.escape(h), "[redacted_host]", text, flags=re.IGNORECASE)
    text = _WIN_BAD_CHARS_RE.sub("", text)
    for idx, u in enumerate(urls):
        for h in _LOCAL_HOSTNAMES:
            u = re.sub(re.escape(h), "[redacted_host]", u, flags=re.IGNORECASE)
        token_prefix = f"QXZPHK{idx}QXZEND"
        text = re.sub(re.escape(token_prefix) + r"(?:[0-9]+QXZ)?", lambda _m, _u=u: _u, text, count=1)
    return text[:max_len]


def _opt_num(v: Any) -> float | int | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return v if math.isfinite(v) else None


def _opt_int(v: Any) -> int | None:
    if isinstance(v, bool) or not isinstance(v, int):
        return None
    return v


def _opt_str(v: Any, extra_roots: tuple[str, ...] = (), max_len: int = 2_000) -> str | None:
    if v is None:
        return None
    s = sanitize_text(v, extra_roots, max_len)
    return s if s else None


# ---------------------------------------------------------------------------
# 路径与资源安全读取
# ---------------------------------------------------------------------------
def _has_link_or_junction(p: Path) -> bool:
    try:
        if p.is_symlink():
            return True
        is_junc = getattr(p, "is_junction", None)
        if callable(is_junc) and is_junc():
            return True
        # Windows / Python 3.11 兜底：lstat 文件属性含重解析点标记即视为链接/junction
        st = os.lstat(p)
        reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
        if bool(getattr(st, "st_file_attributes", 0) & reparse_flag):
            return True
    except FileNotFoundError:
        return False
    except OSError:
        raise BridgeError(REASON_UNSAFE_PATH) from None
    return False


def _components_from_anchor(p: Path) -> list[Path]:
    parts: list[Path] = []
    cur = p
    while True:
        parts.append(cur)
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    parts.reverse()
    return parts


def _checked_root_dir(root_str: str) -> Path:
    if not isinstance(root_str, str) or not root_str or root_str != root_str.strip():
        raise BridgeError(REASON_ROOT_NOT_CONFIGURED)
    if "\x00" in root_str or any(ord(c) < 32 or ord(c) == 127 for c in root_str):
        raise BridgeError(REASON_UNSAFE_PATH)
    abs_root = Path(os.path.abspath(root_str))
    for comp in _components_from_anchor(abs_root):
        if str(comp) == abs_root.anchor:
            continue
        if _has_link_or_junction(comp):
            raise BridgeError(REASON_UNSAFE_PATH)
    real_root = Path(os.path.realpath(abs_root))
    try:
        st = os.stat(real_root, follow_symlinks=False)
    except OSError:
        raise BridgeError(REASON_ROOT_UNAVAILABLE) from None
    if not stat.S_ISDIR(st.st_mode):
        raise BridgeError(REASON_ROOT_UNAVAILABLE)
    return real_root


def read_regular_file_bytes(root_str: str, filename: str) -> tuple[bytes, Path]:
    """安全只读 root 直属白名单文件名；全部失败抛 BridgeError（0 路径泄露）。"""
    if not filename or os.path.basename(filename) != filename or ".." in filename:
        raise BridgeError(REASON_UNSAFE_PATH)
    real_root = _checked_root_dir(root_str)
    cand_abs = Path(os.path.abspath(os.path.join(str(real_root), filename)))
    if os.path.normcase(str(cand_abs.parent)) != os.path.normcase(str(real_root)):
        raise BridgeError(REASON_UNSAFE_PATH)
    # 逐级拒绝符号链接与 junction（含 root 自身及父目录分量）
    for comp in _components_from_anchor(cand_abs):
        if str(comp) == cand_abs.anchor:
            continue
        if _has_link_or_junction(comp):
            raise BridgeError(REASON_UNSAFE_PATH)
    real_cand = Path(os.path.realpath(cand_abs))
    if os.path.normcase(str(real_cand)) != os.path.normcase(str(cand_abs)):
        # realpath 后发生任何重定向（链接/junction 指向他处）一律拒绝
        raise BridgeError(REASON_UNSAFE_PATH)
    if os.path.normcase(str(real_cand.parent)) != os.path.normcase(str(real_root)):
        raise BridgeError(REASON_UNSAFE_PATH)
    try:
        st = os.stat(real_cand, follow_symlinks=False)
    except FileNotFoundError:
        raise BridgeError(REASON_FILE_MISSING) from None
    except OSError:
        raise BridgeError(REASON_UNSAFE_PATH) from None
    if not stat.S_ISREG(st.st_mode):
        raise BridgeError(REASON_NOT_REGULAR_FILE)
    if st.st_size > MAX_FILE_BYTES:
        raise BridgeError(REASON_FILE_TOO_LARGE)
    try:
        with open(real_cand, "rb") as fh:
            raw = fh.read(MAX_FILE_BYTES + 1)
    except FileNotFoundError:
        raise BridgeError(REASON_FILE_MISSING) from None
    except OSError:
        raise BridgeError(REASON_UNSAFE_PATH) from None
    if len(raw) > MAX_FILE_BYTES:
        raise BridgeError(REASON_FILE_TOO_LARGE)
    return raw, real_root


# ---------------------------------------------------------------------------
# JSON 资源上限与严格加载
# ---------------------------------------------------------------------------
def _check_bracket_depth(text: str) -> None:
    in_str = False
    escaped = False
    depth = 0
    for ch in text:
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                raise BridgeError(REASON_LIMIT_EXCEEDED)
        elif ch in "]}":
            depth -= 1
            if depth < 0:
                raise BridgeError(REASON_JSON_INVALID)


def _reject_constant(_val: str) -> Any:
    raise BridgeError(REASON_JSON_INVALID)


def load_bounded_json(raw: bytes) -> Any:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise BridgeError(REASON_JSON_INVALID) from None
    try:
        _check_bracket_depth(text)
        data = json.loads(text, parse_constant=_reject_constant)
    except BridgeError:
        raise
    except (ValueError, RecursionError):
        raise BridgeError(REASON_JSON_INVALID) from None

    def _assert_utf8_clean(stext: str) -> None:
        try:
            stext.encode("utf-8")
        except UnicodeEncodeError:
            raise BridgeError(REASON_SCHEMA_INVALID) from None

    stack: list[tuple[Any, int]] = [(data, 1)]
    while stack:
        node, depth = stack.pop()
        if isinstance(node, str):
            _assert_utf8_clean(node)
        elif isinstance(node, list):
            if depth > MAX_JSON_DEPTH or len(node) > MAX_ARRAY_LEN:
                raise BridgeError(REASON_LIMIT_EXCEEDED)
            stack.extend((item, depth + 1) for item in node)
        elif isinstance(node, dict):
            if depth > MAX_JSON_DEPTH:
                raise BridgeError(REASON_LIMIT_EXCEEDED)
            for k, v in node.items():
                if isinstance(k, str):
                    _assert_utf8_clean(k)
                stack.append((v, depth + 1))
    return data


# ---------------------------------------------------------------------------
# 公开字段投影辅助
# ---------------------------------------------------------------------------
def _resolve_date_and_path(root_str: str, raw_date: str | None) -> tuple[date, str]:
    if raw_date is not None:
        d = parse_strict_date(raw_date)
        trading_day_verdict(d)
        return d, f"daily_funnel_{d.strftime('%Y%m%d')}.json"
    dates, _ = list_available_dates(root_str)
    if not dates:
        raise BridgeError(REASON_NO_AVAILABLE_DATE)
    d = date.fromisoformat(dates[0])
    return d, f"daily_funnel_{d.strftime('%Y%m%d')}.json"


def list_available_dates(root_str: str) -> tuple[list[str], str | None]:
    """返回 (合法交易日倒序 <=60, 最新文件 sha256|None)；root 不可用时抛 BridgeError。"""
    real_root = _checked_root_dir(root_str)
    found: set[str] = set()
    try:
        with os.scandir(real_root) as it:
            for entry in it:
                m = _FUNNEL_NAME_RE.fullmatch(entry.name)
                if not m:
                    continue
                compact = m.group(1)
                try:
                    d = datetime.strptime(compact, "%Y%m%d").date()
                except ValueError:
                    continue
                if d.strftime("%Y%m%d") != compact:
                    continue
                if is_cn_trading_day_offline(d) is not True:
                    continue
                try:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    if getattr(entry, "is_junction", lambda: False)():
                        continue
                except OSError:
                    continue
                found.add(d.isoformat())
    except BridgeError:
        raise
    except OSError:
        raise BridgeError(REASON_ROOT_UNAVAILABLE) from None
    ordered = sorted(found, reverse=True)[:MAX_AVAILABLE_DATES]
    file_sha: str | None = None
    if ordered:
        raw, _ = read_regular_file_bytes(root_str, f"daily_funnel_{ordered[0].replace('-', '')}.json")
        doc = load_bounded_json(raw)
        if not isinstance(doc, dict) or not (isinstance(doc.get("v20a"), dict) or isinstance(doc.get("v22a_brief"), dict)):
            raise BridgeError(REASON_SCHEMA_INVALID)
        file_sha = hashlib.sha256(raw).hexdigest()
    return ordered, file_sha


def get_status(root_str: str, now: datetime | None = None) -> StatusResponse:
    checked_at = checked_at_now(now)
    root = root_str if isinstance(root_str, str) else ""
    if not root.strip():
        return StatusResponse(
            status="unavailable",
            available_dates=[],
            latest_date=None,
            as_of=None,
            checked_at=checked_at,
            query_snapshot_id=None,
            source_snapshot_hash=None,
            reason_code=REASON_ROOT_NOT_CONFIGURED,
        )
    try:
        dates, sha = list_available_dates(root)
    except Exception as exc:  # noqa: BLE001 - fail-closed 统一降级，禁止原始异常/路径外泄
        code = exc.reason_code if isinstance(exc, BridgeError) else REASON_INTERNAL_UNAVAILABLE
        return StatusResponse(
            status="unavailable",
            available_dates=[],
            latest_date=None,
            as_of=None,
            checked_at=checked_at,
            query_snapshot_id=None,
            source_snapshot_hash=None,
            reason_code=code,
        )
    latest = dates[0] if dates else None
    return StatusResponse(
        status="available" if latest else "unavailable",
        available_dates=dates,
        latest_date=latest,
        as_of=latest,
        checked_at=checked_at,
        query_snapshot_id=f"lb_{sha[:32]}" if sha else None,
        source_snapshot_hash=sha,
        reason_code=REASON_OK if latest else REASON_NO_AVAILABLE_DATE,
    )


def _project_comparison(v20: dict[str, Any], extra_roots: tuple[str, ...]) -> tuple[int | None, list[ComparisonItem]]:
    comp = v20.get("previous_day_comparison")
    if comp is None:
        return None, []
    if not isinstance(comp, dict):
        raise BridgeError(REASON_SCHEMA_INVALID)
    gap_days = _opt_int(comp.get("gap_days"))
    items_raw = comp.get("items")
    if items_raw is None:
        return gap_days, []
    if not isinstance(items_raw, list) or len(items_raw) > MAX_ARRAY_LEN:
        raise BridgeError(REASON_SCHEMA_INVALID)
    items: list[ComparisonItem] = []
    for row in items_raw:
        if not isinstance(row, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        items.append(ComparisonItem(
            report_date=_opt_str(row.get("report_date"), extra_roots, 32),
            previous_trade_date=_opt_str(row.get("previous_trade_date"), extra_roots, 32),
            gap_days=_opt_int(row.get("gap_days")),
            as_of=_opt_str(row.get("as_of"), extra_roots, 32),
            metric_key=_opt_str(row.get("metric_key"), extra_roots, 128),
            current_value=_opt_num(row.get("current_value")),
            previous_value=_opt_num(row.get("previous_value")),
            delta=_opt_num(row.get("delta")),
            unit=_opt_str(row.get("unit"), extra_roots, 32),
            comparison_status=_opt_str(row.get("comparison_status"), extra_roots, 32),
            missing_reason=_opt_str(row.get("missing_reason"), extra_roots, 256),
            source_ref=_opt_str(row.get("source_ref"), extra_roots, 512),
        ))
    return gap_days, items


def _project_etf(doc: dict[str, Any], digits: str, extra_roots: tuple[str, ...]) -> EtfQuote | None:
    # 优先 v2.0-A 顶层公开块 three_powers_radar.national_team_etf.etfs
    tpr = doc.get("three_powers_radar")
    nt = tpr.get("national_team_etf") if isinstance(tpr, dict) else None
    rows = nt.get("etfs") if isinstance(nt, dict) else None
    if isinstance(rows, list):
        for r in rows:
            if isinstance(r, dict) and str(r.get("symbol") or "").split(".")[0] == digits:
                return EtfQuote(
                    symbol=f"{digits}.SH",
                    name=_opt_str(r.get("name"), extra_roots, 128),
                    pct_chg=_opt_num(r.get("pct_chg")),
                    amount_yi=_opt_num(r.get("amount_yi")),
                    vr_med20=_opt_num(r.get("vr_med20")),
                    tail30_share_pct=_opt_num(r.get("tail30_share_pct")),
                )
    # 回退 v2.2-A 公开 brief 的 three_powers.etf_rows
    b = doc.get("v22a_brief")
    tp = b.get("three_powers") if isinstance(b, dict) else None
    erows = tp.get("etf_rows") if isinstance(tp, dict) else None
    if isinstance(erows, list):
        for r in erows:
            if isinstance(r, dict) and str(r.get("symbol") or "").split(".")[0] == digits:
                return EtfQuote(
                    symbol=f"{digits}.SH",
                    name=_opt_str(r.get("name"), extra_roots, 128),
                    pct_chg=_opt_num(r.get("pct")),
                    amount_yi=_opt_num(r.get("amount_yi")),
                    vr_med20=_opt_num(r.get("vol_ratio")),
                    tail30_share_pct=_opt_num(r.get("tail30m_pct")),
                )
    return None


def _project_risks(v20: dict[str, Any], extra_roots: tuple[str, ...]) -> tuple[list[RiskItem], list[RiskItem]]:
    raw = v20.get("risk_index")
    if raw is None:
        return [], []
    if not isinstance(raw, list) or len(raw) > MAX_ARRAY_LEN:
        raise BridgeError(REASON_SCHEMA_INVALID)
    ar: list[RiskItem] = []
    an: list[RiskItem] = []
    for rec in raw:
        if not isinstance(rec, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        layer = rec.get("risk_layer")
        trigger = sanitize_text(rec.get("trigger"), extra_roots, 4_000) or ""
        item = RiskItem(
            symbol=_opt_str(rec.get("symbol"), extra_roots, 32),
            name=_opt_str(rec.get("name"), extra_roots, 128),
            severity=_opt_str(rec.get("severity"), extra_roots, 32),
            status=_opt_str(rec.get("status"), extra_roots, 32),
            trigger=trigger,
            event_time=_opt_str(rec.get("event_time"), extra_roots, 64),
            as_of=_opt_str(rec.get("as_of"), extra_roots, 32),
            evidence_ref=_opt_str(rec.get("evidence_ref"), extra_roots, 256),
        )
        if layer == "announcement_regulatory":
            ar.append(item)
        elif layer == "anomaly_attribution":
            an.append(item)
    return ar, an


def _project_candidates(v20: dict[str, Any], extra_roots: tuple[str, ...]) -> list[CandidateItem]:
    raw = v20.get("stock_cards")
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_ARRAY_LEN:
        raise BridgeError(REASON_SCHEMA_INVALID)
    out: list[CandidateItem] = []
    for rec in raw[:MAX_LIST_ITEMS]:
        if not isinstance(rec, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        sym = normalize_symbol(str(rec.get("code") or rec.get("symbol") or ""))
        if sym is None:
            continue
        facts = rec.get("facts") if isinstance(rec.get("facts"), dict) else {}
        ev_raw = rec.get("evidence_refs")
        ev_refs: list[str] = []
        if isinstance(ev_raw, list):
            for e in ev_raw[:256]:
                s = _opt_str(e, extra_roots, 256)
                if s:
                    ev_refs.append(s)
        out.append(CandidateItem(
            symbol=sym,
            name=_opt_str(rec.get("name"), extra_roots, 128),
            pool=_opt_str(rec.get("pool") or rec.get("pool_key"), extra_roots, 128),
            line1=_opt_str(rec.get("line1"), extra_roots, 1_000),
            line2=_opt_str(rec.get("line2"), extra_roots, 2_000),
            close=_opt_num(facts.get("close")),
            pct_chg=_opt_num(facts.get("pct_chg")),
            evidence_refs=ev_refs,
        ))
    return out


def _read_optional_markdown(root_str: str, compact: str, extra_roots: tuple[str, ...]) -> str | None:
    for name in (f"daily_funnel_{compact}.md", f"daily_brief_{compact}.md"):
        try:
            raw, _ = read_regular_file_bytes(root_str, name)
        except BridgeError as exc:
            # 仅文件确实缺失时可尝试回退名/None；symlink/junction/超限/非普通文件一律 fail-closed 上抛
            if exc.reason_code == REASON_FILE_MISSING:
                continue
            raise
        text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
        return sanitize_text(text, extra_roots, MAX_MARKDOWN_CHARS)
    return None


def _project_daily_v22a_brief(
    b: dict[str, Any],
    target_str: str,
    extra_roots: tuple[str, ...],
) -> tuple[list[str], int | None, list[ComparisonItem], list[RiskItem], list[RiskItem], list[CandidateItem]]:
    """纯 Pro-Lite v2.2-A（无 v20a 键）公开块白名单投影；严禁读取 watchlist_checkup 或私有字段。"""
    tldr = b.get("tldr_5_lines")
    if tldr is not None and not isinstance(tldr, list):
        raise BridgeError(REASON_SCHEMA_INVALID)
    summary_lines: list[str] = []
    for item in (tldr or [])[:5]:
        if not isinstance(item, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        txt = _opt_str(item.get("text"), extra_roots, 2_000)
        if txt is not None:
            summary_lines.append(txt)

    gap_days = _opt_int(b.get("gap_days"))
    prev_date = _opt_str(b.get("previous_trade_date"), extra_roots, 32)
    mc = b.get("market_compare_8")
    if mc is not None and not isinstance(mc, list):
        raise BridgeError(REASON_SCHEMA_INVALID)
    comp_items: list[ComparisonItem] = []
    for row in (mc or [])[:MAX_ARRAY_LEN]:
        if not isinstance(row, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        comp_items.append(ComparisonItem(
            report_date=target_str,
            previous_trade_date=prev_date,
            gap_days=_opt_int(row.get("gap_days")) if row.get("gap_days") is not None else gap_days,
            as_of=target_str,
            metric_key=_opt_str(row.get("metric_key"), extra_roots, 128),
            current_value=_opt_num(row.get("current")),
            previous_value=_opt_num(row.get("previous")),
            delta=_opt_num(row.get("delta")),
            unit=_opt_str(row.get("unit"), extra_roots, 32),
            comparison_status=_opt_str(row.get("comparison_status"), extra_roots, 32),
            missing_reason=_opt_str(row.get("missing_reason"), extra_roots, 256),
            source_ref=_opt_str(row.get("evidence_ref"), extra_roots, 512),
        ))

    # risk_red_list.high：优先逐条展开 announcement / anomaly 原文子块以双层独立保真
    ar: list[RiskItem] = []
    an: list[RiskItem] = []
    rr = b.get("risk_red_list")
    if rr is not None and not isinstance(rr, dict):
        raise BridgeError(REASON_SCHEMA_INVALID)
    high = (rr or {}).get("high")
    if high is not None and not isinstance(high, list):
        raise BridgeError(REASON_SCHEMA_INVALID)
    for rec in (high or [])[:MAX_ARRAY_LEN]:
        if not isinstance(rec, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        sym_s = _opt_str(rec.get("symbol"), extra_roots, 32)
        name_s = _opt_str(rec.get("name"), extra_roots, 128)
        ann = rec.get("announcement")
        ano = rec.get("anomaly")
        if (ann is not None and not isinstance(ann, list)) or (ano is not None and not isinstance(ano, list)):
            raise BridgeError(REASON_SCHEMA_INVALID)
        emitted = False
        for sub in (ann or [])[:MAX_ARRAY_LEN]:
            if not isinstance(sub, dict):
                raise BridgeError(REASON_SCHEMA_INVALID)
            ar.append(RiskItem(
                symbol=sym_s, name=name_s,
                severity=_opt_str(sub.get("severity"), extra_roots, 32) or "high",
                status="active",
                trigger=sanitize_text(sub.get("raw_text"), extra_roots, 4_000) or "",
                event_time=_opt_str(sub.get("event_time"), extra_roots, 64),
                as_of=target_str,
                evidence_ref=_opt_str(sub.get("evidence_ref"), extra_roots, 256),
            ))
            emitted = True
        for sub in (ano or [])[:MAX_ARRAY_LEN]:
            if not isinstance(sub, dict):
                raise BridgeError(REASON_SCHEMA_INVALID)
            an.append(RiskItem(
                symbol=sym_s, name=name_s,
                severity=_opt_str(sub.get("severity"), extra_roots, 32) or "high",
                status="active",
                trigger=sanitize_text(sub.get("raw_text"), extra_roots, 4_000) or "",
                event_time=_opt_str(sub.get("event_time"), extra_roots, 64),
                as_of=target_str,
                evidence_ref=_opt_str(sub.get("evidence_ref"), extra_roots, 256),
            ))
            emitted = True
        if not emitted:
            # 无子层明细时按 risk_subitems/raw 或 risk_types 合成一条公开风险原文
            parts: list[str] = []
            subs = rec.get("risk_subitems")
            if isinstance(subs, list):
                for sub in subs[:64]:
                    if isinstance(sub, dict) and isinstance(sub.get("raw_text"), str):
                        parts.append(sub["raw_text"])
            rtypes = rec.get("risk_types")
            tag_s = "/".join(str(t) for t in rtypes[:8]) if isinstance(rtypes, list) else ""
            trig = parts[0] if parts else tag_s
            if trig:
                item = RiskItem(
                    symbol=sym_s, name=name_s, severity="high", status="active",
                    trigger=sanitize_text(trig, extra_roots, 4_000) or "",
                    event_time=None, as_of=target_str, evidence_ref=None,
                )
                if rec.get("risk_layer") == "anomaly_attribution":
                    an.append(item)
                else:
                    ar.append(item)
    ar = ar[:MAX_ARRAY_LEN]
    an = an[:MAX_ARRAY_LEN]

    # selected_dedup：固定公开三子池顺序投影，按规范 symbol 去重
    sd = b.get("selected_dedup")
    if sd is not None and not isinstance(sd, dict):
        raise BridgeError(REASON_SCHEMA_INVALID)
    cands: list[CandidateItem] = []
    seen_syms: set[str] = set()
    for key in ("breakout_and_lurk", "inst_resonance", "trend_pullback"):
        rows = (sd or {}).get(key)
        if rows is None:
            continue
        if not isinstance(rows, list) or len(rows) > MAX_ARRAY_LEN:
            raise BridgeError(REASON_SCHEMA_INVALID)
        for rec in rows:
            if len(cands) >= MAX_LIST_ITEMS:
                break
            if not isinstance(rec, dict):
                raise BridgeError(REASON_SCHEMA_INVALID)
            sym = normalize_symbol(str(rec.get("symbol") or rec.get("code") or ""))
            if sym is None or sym in seen_syms:
                continue
            seen_syms.add(sym)
            name_s = _opt_str(rec.get("name"), extra_roots, 128)
            pool_s = _opt_str(rec.get("pool_tag") or rec.get("primary_tag"), extra_roots, 128)
            tag_s = _opt_str(rec.get("primary_tag") or rec.get("pool_tag"), extra_roots, 64)
            ev_raw = rec.get("evidence_refs")
            ev_refs: list[str] = []
            if isinstance(ev_raw, list):
                for e in ev_raw[:256]:
                    es = _opt_str(e, extra_roots, 256)
                    if es:
                        ev_refs.append(es)
            cands.append(CandidateItem(
                symbol=sym,
                name=name_s,
                pool=pool_s,
                line1=f"{sym} {name_s or ''}｜{tag_s or ''}".rstrip("｜ "),
                line2=_opt_str(rec.get("clean_status_text"), extra_roots, 256),
                close=_opt_num(rec.get("close")),
                pct_chg=_opt_num(rec.get("pct_chg")),
                evidence_refs=ev_refs,
            ))
    return summary_lines, gap_days, comp_items, ar, an, cands


def _unavailable_daily(checked_at: str, reason_code: str, target_date: str | None) -> DailyResponse:
    return DailyResponse(
        status="unavailable",
        reason_code=reason_code if reason_code in _STABLE_REASONS else REASON_INTERNAL_UNAVAILABLE,
        date=target_date,
        as_of=None,
        checked_at=checked_at,
        query_snapshot_id=None,
        source_snapshot_hash=None,
        gap_days=None,
        summary_lines=[],
        previous_day_comparison=[],
        etf_510300=None,
        etf_510310=None,
        risk_announcement_regulatory=[],
        risk_market_anomaly=[],
        selected_candidates=[],
        markdown=None,
    )


def _check_internal_dates(
    doc: dict[str, Any],
    v20: dict[str, Any] | None,
    b: dict[str, Any] | None,
    target_str: str,
) -> None:
    """meta.trade_date / v20a.as_of / v22a_brief.source_as_of 存在非 None 即严格校验，至少 1 个合法。"""
    pairs: list[tuple[bool, Any]] = []
    meta = doc.get("meta")
    if isinstance(meta, dict):
        pairs.append(("trade_date" in meta, meta.get("trade_date")))
    if isinstance(v20, dict):
        pairs.append(("as_of" in v20, v20.get("as_of")))
    if isinstance(b, dict):
        pairs.append(("source_as_of" in b, b.get("source_as_of")))
    valid_count = 0
    for present, val in pairs:
        if not present or val is None:
            continue
        if not isinstance(val, str) or len(val) < 10 or not _DATE_RE.fullmatch(val[:10]):
            raise BridgeError(REASON_SCHEMA_INVALID)
        parse_strict_date(val[:10])
        if val[:10] != target_str:
            raise BridgeError(REASON_TRADE_DATE_MISMATCH)
        valid_count += 1
    if valid_count == 0:
        raise BridgeError(REASON_SCHEMA_INVALID)


def get_daily(root_str: str, raw_date: str | None, now: datetime | None = None) -> DailyResponse:
    checked_at = checked_at_now(now)
    target_str: str | None = None
    try:
        d, fname = _resolve_date_and_path(root_str, raw_date)
        target_str = d.isoformat()
        raw, real_root = read_regular_file_bytes(root_str, fname)
        doc = load_bounded_json(raw)
        if not isinstance(doc, dict):
            raise BridgeError(REASON_SCHEMA_INVALID)
        v20 = doc.get("v20a")
        b = doc.get("v22a_brief")
        has_v20 = isinstance(v20, dict)
        has_b = isinstance(b, dict)
        if not has_v20 and not has_b:
            raise BridgeError(REASON_SCHEMA_INVALID)

        _check_internal_dates(doc, v20 if has_v20 else None, b if has_b else None, target_str)

        extra_roots = (root_str, str(real_root), str(Path(os.path.abspath(root_str))))
        if has_v20:
            summary_raw = v20.get("summary_lines")
            summary_lines: list[str] = []
            if isinstance(summary_raw, list):
                for s in summary_raw[:5]:
                    txt = _opt_str(s, extra_roots, 2_000)
                    if txt is not None:
                        summary_lines.append(txt)
            elif summary_raw is None:
                if has_b and isinstance(b, dict):
                    tldr = b.get("tldr_5_lines")
                    if isinstance(tldr, list):
                        for item in tldr[:5]:
                            txt = _opt_str(item.get("text"), extra_roots, 2_000) if isinstance(item, dict) else None
                            if txt is not None:
                                summary_lines.append(txt)
            else:
                raise BridgeError(REASON_SCHEMA_INVALID)
            gap_days, comp_items = _project_comparison(v20, extra_roots)
            ar, an = _project_risks(v20, extra_roots)
            cands = _project_candidates(v20, extra_roots)
        else:
            assert isinstance(b, dict)
            summary_lines, gap_days, comp_items, ar, an, cands = _project_daily_v22a_brief(b, target_str, extra_roots)

        etf300 = _project_etf(doc, "510300", extra_roots)
        etf310 = _project_etf(doc, "510310", extra_roots)
        md = _read_optional_markdown(root_str, d.strftime("%Y%m%d"), extra_roots)

        file_sha = hashlib.sha256(raw).hexdigest()
        return DailyResponse(
            status="available",
            reason_code=REASON_OK,
            date=target_str,
            as_of=target_str,
            checked_at=checked_at,
            query_snapshot_id=f"lb_{file_sha[:32]}",
            source_snapshot_hash=file_sha,
            gap_days=gap_days,
            summary_lines=summary_lines,
            previous_day_comparison=comp_items,
            etf_510300=etf300,
            etf_510310=etf310,
            risk_announcement_regulatory=ar,
            risk_market_anomaly=an,
            selected_candidates=cands,
            markdown=md,
        )
    except BridgeError as exc:
        return _unavailable_daily(checked_at, exc.reason_code, target_str)
    except Exception:  # noqa: BLE001 - 防御性兜底 fail-closed，0 原始异常外泄
        return _unavailable_daily(checked_at, REASON_SCHEMA_INVALID, target_str)


def _list_available_redlist_dates(root_str: str) -> list[str]:
    """非递归扫描 root 直属合法交易日 redlist_YYYYMMDD.json（拒 symlink/junction/非普通文件）。"""
    real_root = _checked_root_dir(root_str)
    found: set[str] = set()
    try:
        with os.scandir(real_root) as it:
            for entry in it:
                m = _REDLIST_NAME_RE.fullmatch(entry.name)
                if not m:
                    continue
                compact = m.group(1)
                try:
                    d = datetime.strptime(compact, "%Y%m%d").date()
                except ValueError:
                    continue
                if d.strftime("%Y%m%d") != compact or is_cn_trading_day_offline(d) is not True:
                    continue
                try:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    p_entry = Path(entry.path)
                    if _has_link_or_junction(p_entry):
                        continue
                except OSError:
                    continue
                found.add(d.isoformat())
    except BridgeError:
        raise
    except OSError:
        raise BridgeError(REASON_ROOT_UNAVAILABLE) from None
    return sorted(found, reverse=True)[:MAX_AVAILABLE_DATES]


def _resolve_redlist_date(root_str: str, raw_date: str | None) -> date:
    if raw_date is not None:
        d = parse_strict_date(raw_date)
        trading_day_verdict(d)
        return d
    dates = _list_available_redlist_dates(root_str)
    if not dates:
        raise BridgeError(REASON_NO_AVAILABLE_DATE)
    return date.fromisoformat(dates[0])


def _unavailable_redlist(checked_at: str, symbol: str, as_of: str | None = None) -> RedlistResponse:
    return RedlistResponse(
        redlist_status="redlist_unavailable",
        redlist_version=None,
        redlist_stale=False,
        redlist_stale_reason=None,
        as_of=as_of,
        checked_at=checked_at,
        query_snapshot_id=None,
        symbol=symbol,
        decision_cutoff=None,
        data_status="unavailable",
        source_snapshot_hash=None,
    )


def get_redlist(
    root_str: str,
    raw_date: str | None,
    raw_symbol: str,
    now: datetime | None = None,
) -> RedlistResponse:
    checked_at = checked_at_now(now)
    norm_sym = normalize_symbol(raw_symbol)
    if norm_sym is None:
        # API 层已做 422 校验，此处防御性兜底
        raise BridgeError(REASON_SCHEMA_INVALID)
    try:
        d = _resolve_redlist_date(root_str, raw_date)
    except BridgeError:
        # 日期非法/非交易日/无可用红榜文件：格式合法但无可用快照 → 结构化 redlist_unavailable
        return _unavailable_redlist(checked_at, norm_sym)

    try:
        return _get_redlist_inner(root_str, d, checked_at, norm_sym, now)
    except Exception:  # noqa: BLE001 - fail-closed 兜底，0 原始异常/路径外泄
        return _unavailable_redlist(checked_at, norm_sym)


def _get_redlist_inner(
    root_str: str,
    d: date,
    checked_at: str,
    norm_sym: str,
    now: datetime | None,
) -> RedlistResponse:
    compact = d.strftime("%Y%m%d")
    try:
        raw, _ = read_regular_file_bytes(root_str, f"redlist_{compact}.json")
        payload = load_bounded_json(raw)
        snap = RedlistSnapshotFile.model_validate(payload)
    except BridgeError:
        return _unavailable_redlist(checked_at, norm_sym)
    except (ValidationError, ValueError):  # extra 字段 / 类型不符 / 缺必填 → fail-closed
        return _unavailable_redlist(checked_at, norm_sym)

    # 快照内部 as_of 的日期部分必须与文件名日期一致，否则口径冲突 fail-closed
    snap_as_of_raw = snap.as_of
    snap_date_str = snap_as_of_raw[:10] if isinstance(snap_as_of_raw, str) and len(snap_as_of_raw) >= 10 else ""
    if not _DATE_RE.fullmatch(snap_date_str) or snap_date_str != d.isoformat():
        return _unavailable_redlist(checked_at, norm_sym)
    if not (_valid_iso_plus8(snap_as_of_raw) or snap_as_of_raw == snap_date_str):
        return _unavailable_redlist(checked_at, norm_sym)

    # redlist_version 必须为真实非空安全字符串；否则规则/字段缺失 → unavailable
    ver = snap.redlist_version if _SAFE_TOKEN_RE.fullmatch(snap.redlist_version) else None
    if ver is None:
        return _unavailable_redlist(checked_at, norm_sym, as_of=snap_date_str)

    # 快照内代码严格规范化；非法成员视为快照损坏 fail-closed
    member_set: set[str] = set()
    for s in snap.symbols:
        ns = normalize_symbol(s)
        if ns is None:
            return _unavailable_redlist(checked_at, norm_sym, as_of=snap_date_str)
        member_set.add(ns)

    sha = valid_source_hash(snap.source_snapshot_hash)
    # query_snapshot_id 仅接受快照原始非空合法值，缺失/非法严禁自造 qs_... 替代
    qid = (
        snap.query_snapshot_id
        if isinstance(snap.query_snapshot_id, str) and _SAFE_TOKEN_RE.fullmatch(snap.query_snapshot_id)
        else None
    )

    today_sh = (now or datetime.now(SH_TZ)).astimezone(SH_TZ).date().isoformat()
    is_cross_day = snap_date_str != today_sh
    dc = _opt_str(snap.decision_cutoff, (), 64)
    raw_ds = snap.data_status
    data_status = _opt_str(raw_ds, (), 32) or "unavailable"

    # 跨日快照强制 redlist_stale=True + cross_day_expired（0 例外）：
    # - 榜内标的：保留 on_redlist 事实 + stale 标记 + redlist_version；
    # - 非榜内标的：严禁把昨日快照当作今日 not_on_redlist，降级 redlist_unavailable，
    #   同时保留跨日过期 redlist_stale=True（过期事实本身独立阻断 UX-2 步 3）。
    if is_cross_day:
        if norm_sym in member_set:
            return RedlistResponse(
                redlist_status="on_redlist",
                redlist_version=ver,
                redlist_stale=True,
                redlist_stale_reason="cross_day_expired",
                as_of=snap_date_str,
                checked_at=checked_at,
                query_snapshot_id=qid,
                symbol=norm_sym,
                decision_cutoff=dc,
                data_status=data_status,
                source_snapshot_hash=sha,
            )
        return RedlistResponse(
            redlist_status="redlist_unavailable",
            redlist_version=None,
            redlist_stale=True,
            redlist_stale_reason="cross_day_expired",
            as_of=snap_date_str,
            checked_at=checked_at,
            query_snapshot_id=qid,
            symbol=norm_sym,
            decision_cutoff=dc,
            data_status=data_status,
            source_snapshot_hash=sha,
        )

    on_list = norm_sym in member_set
    if on_list:
        return RedlistResponse(
            redlist_status="on_redlist",
            redlist_version=ver,
            redlist_stale=False,
            redlist_stale_reason=None,
            as_of=snap_date_str,
            checked_at=checked_at,
            query_snapshot_id=qid,
            symbol=norm_sym,
            decision_cutoff=dc,
            data_status=data_status,
            source_snapshot_hash=sha,
        )

    # not_on_redlist 五项同源硬条件全部来自快照原始合法字段（任一缺失/非法一律 unavailable）：
    # ① 非跨日（上方 is_cross_day 分支已分流）② 合法 64-hex source_snapshot_hash
    # ③ 原始 data_status 非空且在 (ok, fresh, ready) ④ 原始 decision_cutoff 严格 +08:00 ISO8601 ⑤ 原始 query_snapshot_id 合法
    if (
        sha is not None
        and raw_ds in ("ok", "fresh", "ready")
        and _valid_iso_plus8(snap.decision_cutoff)
        and qid is not None
        and checked_at
    ):
        return RedlistResponse(
            redlist_status="not_on_redlist",
            redlist_version=None,
            redlist_stale=False,
            redlist_stale_reason=None,
            as_of=snap_date_str,
            checked_at=checked_at,
            query_snapshot_id=qid,
            symbol=norm_sym,
            decision_cutoff=dc,
            data_status=data_status,
            source_snapshot_hash=sha,
        )
    return _unavailable_redlist(checked_at, norm_sym, as_of=snap_date_str)
