"""V9 I-1 版本化观察计划独立隔离存储（默认 OFF 时 0 建库 0 建表 0 触盘）。

物理隔离于 ``/api/lots``（实盘批次）与 ``/api/paper``（模拟盘）：
独立 SQLite 文件 ``data/user_data/v9_watch_plan.sqlite``，WAL 模式 + ``BEGIN IMMEDIATE``，
同 ``plan_id`` 的 ``plan_version`` 原子单调递增；按 ``(plan_id, effective_trade_date)`` 作用域生效；
冲突显式返回 409，绝不覆写既有版本。
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
from datetime import date, datetime
from pathlib import Path
from typing import Any

from app.config import settings
from app.market_time import CN_TZ
from app.strategy.evidence_snapshot import UNKNOWN, data_as_unknown

SCHEMA_VERSION = "watch_plan_v1"
EVIDENCE_REF_SCHEMA_VERSION = "evidence_ref_v1"
REVIEW_REF_SCHEMA_VERSION = "review_evidence_ref_v1"

PLAN_STATUSES = frozenset({"draft", "confirmed", "superseded", "archived"})
RESOLUTION_STATUSES = frozenset(
    {
        "RESOLVED",
        "EXPIRED_PRUNED",
        "RULE_VERSION_MISMATCH",
        "NOT_FOUND_UNKNOWN",
        "STORAGE_READ_ERROR",
        "UNAVAILABLE",
    }
)
LINK_STATUSES = frozenset({"VERIFIED_LINK", "UNVERIFIED_LINK"})
LINK_ORIGINS = frozenset({"manual_reference"})
SHARE_ASOF_MODES = frozenset({"display_compat", "strict_pit"})
SOURCE_PAGES = frozenset({"stock-picker"})
SOURCE_PAGE_ALIASES = {"stock_picker": "stock-picker"}

PLAN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SYMBOL_RE = re.compile(r"^[0-9]{6}\.(SZ|SH|BJ)$")
REPORT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
# 字段名规范化（小写 + 去除下划线/连字符）后匹配的禁用集合
FORBIDDEN_FIELD_NORM = frozenset(
    {
        "limitprice",
        "buyqty",
        "sellqty",
        "orderqty",
        "qty",
        "quantity",
        "shares",
        "lots",
        "position",
        "positions",
        "order",
        "orders",
        "orderid",
        "account",
        "accountid",
        "entrustprice",
        "side",
        "trade",
        "trades",
        "submit",
        "autoorder",
        "paper",
        "live",
        "price",
        "amount",
    }
)
MAX_STR_LEN = 500
MAX_SYMBOLS = 200
MAX_REFS = 200
MAX_DEPTH = 8
MAX_CONTAINER = 500

_TABLES_SQL = (
    """CREATE TABLE IF NOT EXISTS watch_plans (
        plan_id TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        effective_trade_date TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at_cst TEXT NOT NULL,
        confirmed_at_cst TEXT,
        PRIMARY KEY (plan_id, plan_version)
    )""",
    """CREATE INDEX IF NOT EXISTS idx_watch_plans_status_date
        ON watch_plans (status, effective_trade_date)""",
    """CREATE TABLE IF NOT EXISTS review_evidence_refs (
        review_report_id TEXT NOT NULL PRIMARY KEY,
        review_report_date TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at_cst TEXT NOT NULL
    )""",
    """CREATE INDEX IF NOT EXISTS idx_review_refs_date
        ON review_evidence_refs (review_report_date)""",
    """CREATE TABLE IF NOT EXISTS carry_over_drafts (
        carried_from_plan_id TEXT NOT NULL,
        carried_from_version INTEGER NOT NULL,
        target_trade_date TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        idempotency_key TEXT,
        PRIMARY KEY (carried_from_plan_id, carried_from_version, target_trade_date)
    )""",
)

# 确定性时钟注入（离线单测用于精确核验授权区间与迟到事件边界）
_CLOCK: dict[str, Any] = {"fn": None}


def set_clock_ms(fn: Any) -> None:
    """注入毫秒时钟提供者 ``fn() -> int``；传 None 恢复真实时钟。"""
    _CLOCK["fn"] = fn


def reset_clock() -> None:
    _CLOCK["fn"] = None


def clock_ms() -> int:
    fn = _CLOCK["fn"]
    if fn is not None:
        return int(fn())
    return now_cst_ms()


class ConflictError(Exception):
    """并发/不可变约束冲突（映射 HTTP 409）。"""


def ms_to_cst(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=CN_TZ).isoformat(timespec="milliseconds")


def now_cst_ms() -> int:
    return int(datetime.now(CN_TZ).timestamp() * 1000)


def now_cst() -> str:
    return ms_to_cst(clock_ms())


def json_safe(value: Any) -> Any:
    """严格有限值 JSON 收敛：NaN/Inf → 'unknown'，绝不产出 NaN/Infinity。"""
    return data_as_unknown(value)


def dumps_safe(value: Any) -> str:
    return json.dumps(json_safe(value), ensure_ascii=False, allow_nan=False, sort_keys=True)


def assert_strict_json(value: Any, *, _depth: int = 0) -> None:
    """递归拒收 NaN/Infinity、过深嵌套与超大容器（422），不静默转换。"""
    if _depth > MAX_DEPTH:
        raise ValueError(f"嵌套层级超过 {MAX_DEPTH}")
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise ValueError("入参含 NaN/Infinity，拒收")
        return
    if isinstance(value, dict):
        if len(value) > MAX_CONTAINER:
            raise ValueError("容器元素过多，拒收")
        for item in value.values():
            assert_strict_json(item, _depth=_depth + 1)
    elif isinstance(value, (list, tuple)):
        if len(value) > MAX_CONTAINER:
            raise ValueError("容器元素过多，拒收")
        for item in value:
            assert_strict_json(item, _depth=_depth + 1)


def validate_date(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} 必须为 YYYY-MM-DD 字符串")
    text = value.strip()
    if len(text) != 10:
        raise ValueError(f"{field} 必须为 YYYY-MM-DD 字符串")
    try:
        parsed = date.fromisoformat(text)
    except ValueError as exc:
        raise ValueError(f"{field} 非法日期: {text}") from exc
    if text != parsed.isoformat():
        raise ValueError(f"{field} 必须为规范 YYYY-MM-DD")
    return text


def _validate_text(
    value: Any, field: str, *, allow_none: bool = True, max_len: int = MAX_STR_LEN
) -> str | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f"{field} 不能为空")
    if not isinstance(value, str):
        raise ValueError(f"{field} 必须为字符串")
    text = value.strip()
    if not text:
        if allow_none:
            return None
        raise ValueError(f"{field} 不能为空")
    if len(text) > max_len:
        raise ValueError(f"{field} 超过 {max_len} 字符")
    return text


def assert_no_trading_fields(obj: Any, path: str = "root") -> None:
    """防御性拒绝实盘仓位/委托价/自动下单字段（规范化字段名后匹配）。"""
    if isinstance(obj, dict):
        for key, val in obj.items():
            raw = str(key).strip()
            norm = raw.lower().replace("_", "").replace("-", "")
            if norm in FORBIDDEN_FIELD_NORM or "委托" in raw or "仓位" in raw or "下单" in raw:
                raise ValueError(f"{path}.{key} 含禁止的实盘/下单字段")
            assert_no_trading_fields(val, f"{path}.{key}")
    elif isinstance(obj, (list, tuple)):
        for idx, item in enumerate(obj):
            assert_no_trading_fields(item, f"{path}[{idx}]")


def normalize_share_asof_mode(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or value not in SHARE_ASOF_MODES:
        raise ValueError("share_asof_mode 仅接受 display_compat / strict_pit / null")
    return value


def normalize_source_page(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("source_page 必须为字符串")
    text = value.strip()
    norm = SOURCE_PAGE_ALIASES.get(text, text)
    if norm not in SOURCE_PAGES:
        raise ValueError("source_page 仅接受 stock-picker（旧别名 stock_picker 自动映射）")
    return norm


def validate_symbols(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not raw:
        raise ValueError("symbols 不能为空")
    if len(raw) > MAX_SYMBOLS:
        raise ValueError(f"symbols 最多 {MAX_SYMBOLS} 条")
    assert_strict_json(raw)
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"symbols[{idx}] 必须为对象")
        sym = _validate_text(item.get("symbol"), f"symbols[{idx}].symbol", allow_none=False, max_len=16)
        if not sym or not SYMBOL_RE.fullmatch(sym):
            raise ValueError(f"symbols[{idx}].symbol 非法")
        if sym in seen:
            raise ValueError(f"symbols 重复标的: {sym}")
        seen.add(sym)
        note = _validate_text(
            item.get("read_only_note"), f"symbols[{idx}].read_only_note", max_len=MAX_STR_LEN
        )
        ctx = item.get("frozen_context")
        if ctx is None:
            ctx = {}
        if not isinstance(ctx, dict):
            raise ValueError(f"symbols[{idx}].frozen_context 必须为对象")
        assert_no_trading_fields(ctx, f"symbols[{idx}].frozen_context")
        out.append({"symbol": sym, "read_only_note": note, "frozen_context": json_safe(ctx)})
    return out


def validate_client_evidence_ref(raw: Any) -> dict[str, Any]:
    """校验前端提交的 ``evidence_ref_v1``（禁止自报 ``frozen_summary``）。"""
    if not isinstance(raw, dict):
        raise ValueError("evidence_ref 必须为对象")
    if raw.get("frozen_summary") is not None:
        raise ValueError("frozen_summary 由服务端核对后生成，不接受前端自报")
    assert_strict_json(raw)
    assert_no_trading_fields(raw, "evidence_ref")
    uid = _validate_text(raw.get("uid"), "uid", allow_none=True, max_len=128)
    event_time = raw.get("event_time")
    if isinstance(event_time, bool) or not isinstance(event_time, int) or event_time <= 0:
        raise ValueError("event_time 必须为正整数毫秒时间戳")
    rule_version = _validate_text(raw.get("rule_version"), "rule_version", allow_none=True, max_len=128)
    if rule_version is None:
        rule_version = UNKNOWN
    rule_id = _validate_text(raw.get("rule_id"), "rule_id", allow_none=True, max_len=128)
    symbol = _validate_text(raw.get("symbol"), "symbol", allow_none=True, max_len=16)
    if symbol is not None and not SYMBOL_RE.fullmatch(symbol):
        raise ValueError("symbol 非法")
    plan_id = _validate_text(raw.get("plan_id"), "plan_id", allow_none=True, max_len=64)
    if plan_id is not None and not PLAN_ID_RE.fullmatch(plan_id):
        raise ValueError("plan_id 格式非法")
    plan_version = raw.get("plan_version")
    if plan_version is not None and (
        isinstance(plan_version, bool) or not isinstance(plan_version, int) or plan_version < 1
    ):
        raise ValueError("plan_version 必须为正整数")
    link_origin = raw.get("link_origin")
    if link_origin is None:
        link_origin = "manual_reference"
    if link_origin not in LINK_ORIGINS:
        raise ValueError(
            "本版仅支持 manual_reference；auto_triggered_verified 需服务端唯一绑定凭证，拒绝前端自报"
        )
    return json_safe(
        {
            "schema_version": EVIDENCE_REF_SCHEMA_VERSION,
            "uid": uid,
            "event_time": event_time,
            "rule_version": rule_version,
            "rule_id": rule_id,
            "symbol": symbol,
            "plan_id": plan_id,
            "plan_version": plan_version,
            "link_origin": link_origin,
        }
    )


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def db_path(data_dir: Path) -> Path:
    """隔离数据库路径（仅启用时调用，OFF 时绝不触盘）。"""
    name = getattr(settings, "v9_watch_plan_db_name", "v9_watch_plan.sqlite")
    if not isinstance(name, str) or not name.endswith(".sqlite") or "/" in name or "\\" in name:
        name = "v9_watch_plan.sqlite"
    return Path(data_dir) / "user_data" / name


class WatchPlanStore:
    """独立隔离 SQLite 存储；实例化不触盘，首次写入才建库建表。"""

    def __init__(self, data_dir: Path) -> None:
        self._path = db_path(data_dir)
        self._lock = threading.Lock()

    @property
    def path(self) -> Path:
        return self._path

    def _open(self) -> sqlite3.Connection:
        return _connect(self._path)

    def _ensure_tables(self, conn: sqlite3.Connection) -> None:
        for sql in _TABLES_SQL:
            conn.execute(sql)

    # ── 观察计划 ──────────────────────────────────────────────────────────
    def _insert_draft_locked(
        self, conn: sqlite3.Connection, payload: dict[str, Any], trade_date: str
    ) -> dict[str, Any]:
        """(调用方持 self._lock 与 BEGIN IMMEDIATE) 原子递增 plan_version 并插入草稿。"""
        plan_id = payload["plan_id"]
        row = conn.execute(
            "SELECT COALESCE(MAX(plan_version), 0) AS v FROM watch_plans WHERE plan_id = ?",
            (plan_id,),
        ).fetchone()
        version = int(row["v"]) + 1
        created = json_safe(
            {
                **payload,
                "schema_version": SCHEMA_VERSION,
                "status": "draft",
                "effective_trade_date": trade_date,
                "plan_version": version,
                "created_at_cst": ms_to_cst(clock_ms()),
                "confirmed_at_cst": None,
                "confirmed_at_ms": None,
                "superseded_at_cst": None,
                "superseded_at_ms": None,
            }
        )
        conn.execute(
            "INSERT INTO watch_plans "
            "(plan_id, plan_version, status, effective_trade_date, payload, created_at_cst) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (
                plan_id,
                version,
                "draft",
                trade_date,
                dumps_safe(created),
                created["created_at_cst"],
            ),
        )
        return created

    def create_draft(self, body: dict[str, Any]) -> dict[str, Any]:
        assert_strict_json(body)
        assert_no_trading_fields(body, "plan")
        plan_id = _validate_text(body.get("plan_id"), "plan_id", allow_none=False, max_len=64)
        if not plan_id or not PLAN_ID_RE.fullmatch(plan_id):
            raise ValueError("plan_id 格式非法")
        trade_date = validate_date(body.get("effective_trade_date"), "effective_trade_date")
        symbols = validate_symbols(body.get("symbols"))
        frozen_context = body.get("frozen_context")
        if frozen_context is None:
            frozen_context = {}
        if not isinstance(frozen_context, dict):
            raise ValueError("frozen_context 必须为对象")
        assert_no_trading_fields(frozen_context, "frozen_context")
        carried_from_plan_id = _validate_text(
            body.get("carried_from_plan_id"), "carried_from_plan_id", max_len=64
        )
        if carried_from_plan_id and not PLAN_ID_RE.fullmatch(carried_from_plan_id):
            raise ValueError("carried_from_plan_id 格式非法")
        carried_from_version = body.get("carried_from_version")
        if carried_from_version is not None and (
            isinstance(carried_from_version, bool)
            or not isinstance(carried_from_version, int)
            or carried_from_version < 1
        ):
            raise ValueError("carried_from_version 必须为正整数")
        payload = {
            "plan_id": plan_id,
            "source_as_of": _validate_text(body.get("source_as_of"), "source_as_of", max_len=128),
            "source_page": normalize_source_page(body.get("source_page")),
            "source_strategy": _validate_text(body.get("source_strategy"), "source_strategy", max_len=256),
            "source_snapshot_hash": _validate_text(
                body.get("source_snapshot_hash"), "source_snapshot_hash", max_len=256
            ),
            "share_asof_mode": normalize_share_asof_mode(body.get("share_asof_mode")),
            "carried_from_plan_id": carried_from_plan_id,
            "carried_from_version": carried_from_version,
            "symbols": symbols,
            "frozen_context": frozen_context,
        }
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                created = self._insert_draft_locked(conn, payload, trade_date)
                conn.execute("COMMIT")
                return created
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def confirm(self, plan_id: str, version: int) -> dict[str, Any]:
        """按 (plan_id, effective_trade_date) 作用域确认；确认 D2 绝不失效 D1。"""
        if not PLAN_ID_RE.fullmatch(plan_id or ""):
            raise ValueError("plan_id 格式非法")
        if isinstance(version, bool) or not isinstance(version, int) or version < 1:
            raise ValueError("plan_version 必须为正整数")
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                target = conn.execute(
                    "SELECT payload, status, effective_trade_date FROM watch_plans "
                    "WHERE plan_id = ? AND plan_version = ?",
                    (plan_id, version),
                ).fetchone()
                if target is None:
                    raise KeyError("计划版本不存在")
                if target["status"] == "confirmed":
                    raise ConflictError("该版本已确认，重复确认冲突")
                if target["status"] != "draft":
                    raise ConflictError(f"仅 draft 可确认，当前状态={target['status']}")
                trade_date = target["effective_trade_date"]
                higher = conn.execute(
                    "SELECT MAX(plan_version) AS v FROM watch_plans "
                    "WHERE plan_id = ? AND effective_trade_date = ? AND status = 'confirmed'",
                    (plan_id, trade_date),
                ).fetchone()
                if higher is not None and higher["v"] is not None and int(higher["v"]) > version:
                    raise ConflictError("同日已存在更高已确认版本，拒绝旧版本反向覆盖")
                ms = clock_ms()
                at = ms_to_cst(ms)
                payload = json.loads(target["payload"])
                payload["status"] = "confirmed"
                payload["confirmed_at_cst"] = at
                payload["confirmed_at_ms"] = ms
                payload["superseded_at_cst"] = None
                payload["superseded_at_ms"] = None
                # 仅同一 (plan_id, effective_trade_date) 下更低 confirmed 置 superseded
                previous = conn.execute(
                    "SELECT plan_version, payload FROM watch_plans "
                    "WHERE plan_id = ? AND effective_trade_date = ? AND status = 'confirmed'",
                    (plan_id, trade_date),
                ).fetchall()
                for row in previous:
                    old_v = int(row["plan_version"])
                    if old_v >= version:
                        continue
                    old_payload = json.loads(row["payload"])
                    old_payload["status"] = "superseded"
                    old_payload["superseded_at_cst"] = at
                    old_payload["superseded_at_ms"] = ms
                    conn.execute(
                        "UPDATE watch_plans SET status = 'superseded', payload = ? "
                        "WHERE plan_id = ? AND plan_version = ?",
                        (dumps_safe(old_payload), plan_id, old_v),
                    )
                conn.execute(
                    "UPDATE watch_plans SET status = 'confirmed', confirmed_at_cst = ?, payload = ? "
                    "WHERE plan_id = ? AND plan_version = ?",
                    (at, dumps_safe(payload), plan_id, version),
                )
                conn.execute("COMMIT")
                return payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def _rows(
        self, conn: sqlite3.Connection, where: str = "", params: tuple = ()
    ) -> list[dict[str, Any]]:
        sql = "SELECT payload FROM watch_plans"
        if where:
            sql += " WHERE " + where
        sql += " ORDER BY plan_id, plan_version"
        return [json.loads(r["payload"]) for r in conn.execute(sql, params).fetchall()]

    def list_plans(
        self, *, plan_id: str | None = None, trade_date: str | None = None
    ) -> list[dict[str, Any]]:
        if not self._path.exists():
            return []
        clauses, params = [], []
        if plan_id:
            clauses.append("plan_id = ?")
            params.append(plan_id)
        if trade_date:
            clauses.append("effective_trade_date = ?")
            params.append(trade_date)
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            return self._rows(conn, " AND ".join(clauses), tuple(params))
        finally:
            conn.close()

    def get_plan(self, plan_id: str) -> list[dict[str, Any]]:
        return self.list_plans(plan_id=plan_id)

    def get_plan_version(self, plan_id: str, plan_version: int) -> dict[str, Any] | None:
        return next(
            (p for p in self.get_plan(plan_id) if p["plan_version"] == plan_version),
            None,
        )

    def active(self, trade_date: str) -> list[dict[str, Any]]:
        if not self._path.exists():
            return []
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            return self._rows(
                conn,
                "status = 'confirmed' AND effective_trade_date = ?",
                (trade_date,),
            )
        finally:
            conn.close()

    def versions_in_effect(self, event_time_ms: int, symbol: str | None) -> list[dict[str, Any]]:
        """按事件发生时刻（CST 日期 + 毫秒时刻）返回当时生效且含该标的的计划版本。

        - 生效判定：``confirmed_at_ms <= event_time_ms`` 且
          （``status == 'confirmed'`` 或 ``event_time_ms < superseded_at_ms``）；
        - 事后确认（``confirmed_at_ms > event_time_ms``）的计划绝不认作先前事件的触发源。
        """
        if not self._path.exists():
            return []
        trade_date = datetime.fromtimestamp(event_time_ms / 1000.0, tz=CN_TZ).date().isoformat()
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            rows = self._rows(
                conn,
                "effective_trade_date = ? AND status IN ('confirmed', 'superseded')",
                (trade_date,),
            )
        finally:
            conn.close()
        effective: list[dict[str, Any]] = []
        for p in rows:
            if symbol is not None and not any(
                s.get("symbol") == symbol for s in (p.get("symbols") or [])
            ):
                continue
            confirmed_ms = p.get("confirmed_at_ms")
            if confirmed_ms is None or event_time_ms < int(confirmed_ms):
                continue
            if p["status"] == "superseded":
                superseded_ms = p.get("superseded_at_ms")
                if superseded_ms is not None and event_time_ms >= int(superseded_ms):
                    continue
            effective.append(p)
        return effective

    def create_carry_over_draft(
        self,
        source_id: str,
        source_version: int,
        target_date: str,
        *,
        is_trading_day_fn: Any,
        idempotency_key: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """来源校验 + 幂等查重 + 新建草稿全部在同一 BEGIN IMMEDIATE 事务内完成。"""
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                rows = self._rows(
                    conn,
                    "plan_id = ? AND plan_version = ?",
                    (source_id, source_version),
                )
                source = rows[0] if rows else None
                if source is None:
                    raise KeyError("来源计划版本不存在")
                if source["status"] not in ("confirmed", "superseded"):
                    raise ValueError("仅 confirmed 或曾 confirmed 的来源计划可显式沿用")
                source_date = validate_date(source["effective_trade_date"], "effective_trade_date")
                if not is_trading_day_fn(date.fromisoformat(target_date)):
                    raise ValueError("目标日期不是交易日历中的有效交易日")
                if date.fromisoformat(target_date) <= date.fromisoformat(source_date):
                    raise ValueError("目标交易日必须晚于来源 effective_trade_date")
                # 同一幂等键若被其它来源/目标占用 → 409
                if idempotency_key is not None:
                    used = conn.execute(
                        "SELECT carried_from_plan_id, carried_from_version, target_trade_date "
                        "FROM carry_over_drafts WHERE idempotency_key = ?",
                        (idempotency_key,),
                    ).fetchone()
                    if used is not None and (
                        used["carried_from_plan_id"] != source_id
                        or int(used["carried_from_version"]) != source_version
                        or used["target_trade_date"] != target_date
                    ):
                        raise ConflictError("idempotency_key 已用于其它沿用来源或目标交易日")
                row = conn.execute(
                    "SELECT plan_version FROM carry_over_drafts "
                    "WHERE carried_from_plan_id = ? AND carried_from_version = ? "
                    "AND target_trade_date = ?",
                    (source_id, source_version, target_date),
                ).fetchone()
                if row is not None:
                    existing = conn.execute(
                        "SELECT payload FROM watch_plans WHERE plan_id = ? AND plan_version = ?",
                        (source_id, int(row["plan_version"])),
                    ).fetchone()
                    if existing is None:
                        raise ConflictError("幂等记录指向的计划版本不存在")
                    current = json.loads(existing["payload"])
                    if current["status"] != "draft":
                        raise ConflictError("该目标草稿已确认或已失效，重试不得降回 draft")
                    conn.execute("COMMIT")
                    return current, True
                same_day = self._rows(
                    conn,
                    "effective_trade_date = ? AND status IN ('draft', 'confirmed', 'superseded')",
                    (target_date,),
                )
                for p in same_day:
                    same_source = (
                        p.get("carried_from_plan_id") == source_id
                        and p.get("carried_from_version") == source_version
                        and p.get("symbols") == source.get("symbols")
                    )
                    if not same_source:
                        raise ConflictError("目标交易日已存在不同来源或不同内容的草稿/版本")
                draft_payload = {
                    "plan_id": source_id,
                    "source_as_of": source.get("source_as_of"),
                    "source_page": source.get("source_page"),
                    "source_strategy": source.get("source_strategy"),
                    "source_snapshot_hash": source.get("source_snapshot_hash"),
                    "share_asof_mode": source.get("share_asof_mode"),
                    "carried_from_plan_id": source_id,
                    "carried_from_version": source_version,
                    "symbols": source["symbols"],
                    "frozen_context": source.get("frozen_context") or {},
                }
                created = self._insert_draft_locked(conn, draft_payload, target_date)
                conn.execute(
                    "INSERT INTO carry_over_drafts "
                    "(carried_from_plan_id, carried_from_version, target_trade_date, "
                    "plan_version, idempotency_key) VALUES (?, ?, ?, ?, ?)",
                    (
                        source_id,
                        source_version,
                        target_date,
                        created["plan_version"],
                        idempotency_key,
                    ),
                )
                conn.execute("COMMIT")
                return created, False
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    # ── 复盘引用绑定（按真实 review_report_id） ────────────────────────────
    def save_review_skeleton(self, body: dict[str, Any], refs: list[dict[str, Any]]) -> dict[str, Any]:
        """不可变写入引用骨架（冻结摘要待服务端核验后一次写入）。"""
        review_report_id = body["review_report_id"]
        review_report_date = body["review_report_date"]
        payload = json_safe(
            {
                "schema_version": REVIEW_REF_SCHEMA_VERSION,
                "review_report_id": review_report_id,
                "review_report_date": review_report_date,
                "evidence_refs": refs,
                "created_at_cst": None,
            }
        )
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                existing = conn.execute(
                    "SELECT payload FROM review_evidence_refs WHERE review_report_id = ?",
                    (review_report_id,),
                ).fetchone()
                if existing is not None:
                    old = json.loads(existing["payload"])
                    comparable = {k: v for k, v in old.items() if k != "created_at_cst"}
                    new_comparable = {k: v for k, v in payload.items() if k != "created_at_cst"}
                    if comparable != new_comparable:
                        raise ConflictError("该复盘报告引用清单已存在且不可变")
                    return old
                payload["created_at_cst"] = now_cst()
                conn.execute(
                    "INSERT INTO review_evidence_refs "
                    "(review_report_id, review_report_date, payload, created_at_cst) "
                    "VALUES (?, ?, ?, ?)",
                    (
                        review_report_id,
                        review_report_date,
                        dumps_safe(payload),
                        payload["created_at_cst"],
                    ),
                )
                conn.execute("COMMIT")
                return payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def update_review_frozen(
        self, review_report_id: str, frozen_refs: list[dict[str, Any]]
    ) -> None:
        """服务端核验后一次性写入冻结摘要与核验结果（只写一次）。"""
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT payload FROM review_evidence_refs WHERE review_report_id = ?",
                    (review_report_id,),
                ).fetchone()
                if row is None:
                    raise KeyError("复盘绑定不存在")
                payload = json.loads(row["payload"])
                if any(r.get("frozen_summary") for r in payload.get("evidence_refs") or []):
                    raise ConflictError("冻结摘要已生成，不可重算")
                payload["evidence_refs"] = frozen_refs
                conn.execute(
                    "UPDATE review_evidence_refs SET payload = ? WHERE review_report_id = ?",
                    (dumps_safe(payload), review_report_id),
                )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def get_review(self, review_report_id: str) -> dict[str, Any] | None:
        if not self._path.exists():
            return None
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            row = conn.execute(
                "SELECT payload FROM review_evidence_refs WHERE review_report_id = ?",
                (review_report_id,),
            ).fetchone()
            return json.loads(row["payload"]) if row else None
        finally:
            conn.close()

    def list_reviews(self, review_date: str | None = None) -> list[dict[str, Any]]:
        """按 review_report_date 返回列表（绝不静默选最新）。"""
        if not self._path.exists():
            return []
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            if review_date is None:
                rows = conn.execute(
                    "SELECT payload FROM review_evidence_refs "
                    "ORDER BY review_report_date, review_report_id"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT payload FROM review_evidence_refs WHERE review_report_date = ? "
                    "ORDER BY review_report_id",
                    (review_date,),
                ).fetchall()
            return [json.loads(r["payload"]) for r in rows]
        finally:
            conn.close()
