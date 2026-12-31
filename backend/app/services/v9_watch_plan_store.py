"""V9 I-1 版本化观察计划独立隔离存储（默认 OFF 时 0 建库 0 建表 0 触盘）。

物理隔离于 ``/api/lots``（实盘批次）与 ``/api/paper``（模拟盘）：
独立 SQLite 文件 ``data/user_data/v9_watch_plan.sqlite``，WAL 模式 + ``BEGIN IMMEDIATE``，
同 ``plan_id`` 的 ``plan_version`` 原子单调递增；冲突显式返回 409，绝不覆写既有版本。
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
from app.strategy.evidence_snapshot import UNKNOWN, data_as_unknown

SCHEMA_VERSION = "watch_plan_v1"
EVIDENCE_REF_SCHEMA_VERSION = "evidence_ref_v1"
REVIEW_REF_SCHEMA_VERSION = "review_evidence_ref_v1"

PLAN_STATUSES = frozenset({"draft", "confirmed", "superseded", "archived"})
RESOLUTION_STATUSES = frozenset(
    {"RESOLVED", "EXPIRED_PRUNED", "RULE_VERSION_MISMATCH", "UNAVAILABLE"}
)

PLAN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SYMBOL_RE = re.compile(r"^[0-9]{6}\.(SZ|SH|BJ)$")
FORBIDDEN_KEYS = frozenset(
    {
        "position", "positions", "qty", "quantity", "shares", "lots", "order", "orders",
        "order_price", "limit_price", "price", "amount", "account", "account_id",
        "trade", "trades", "submit", "auto_order", "paper", "live",
    }
)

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
    """CREATE TABLE IF NOT EXISTS review_evidence_refs (
        review_date TEXT NOT NULL PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at_cst TEXT NOT NULL
    )""",
)


class ConflictError(Exception):
    """并发/不可变约束冲突（映射 HTTP 409）。"""


def now_cst() -> str:
    from app.market_time import CN_TZ

    return datetime.now(CN_TZ).isoformat(timespec="milliseconds")


def json_safe(value: Any) -> Any:
    """严格有限值 JSON 收敛：NaN/Inf → 'unknown'，绝不产出 NaN/Infinity。"""
    return data_as_unknown(value)


def dumps_safe(value: Any) -> str:
    return json.dumps(json_safe(value), ensure_ascii=False, allow_nan=False, sort_keys=True)


def _validate_date(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} 必须为 YYYY-MM-DD 字符串")
    text = value.strip()
    if len(text) != 10:
        raise ValueError(f"{field} 必须为 YYYY-MM-DD 字符串")
    try:
        date.fromisoformat(text)
    except ValueError as exc:
        raise ValueError(f"{field} 非法日期: {text}") from exc
    if text != date.fromisoformat(text).isoformat():
        raise ValueError(f"{field} 必须为规范 YYYY-MM-DD")
    return text


def _validate_text(value: Any, field: str, *, allow_none: bool = True, max_len: int = 500) -> str | None:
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


def _assert_no_trading_fields(obj: Any, path: str = "root") -> None:
    """防御性拒绝实盘仓位/委托价/自动下单字段（严禁写入观察计划）。"""
    if isinstance(obj, dict):
        for key, val in obj.items():
            k = str(key).strip().lower()
            if k in FORBIDDEN_KEYS or "order" in k or "position" in k or "委托" in k or "仓位" in k:
                raise ValueError(f"{path}.{key} 含禁止的实盘/下单字段")
            _assert_no_trading_fields(val, f"{path}.{key}")
    elif isinstance(obj, (list, tuple)):
        for idx, item in enumerate(obj):
            _assert_no_trading_fields(item, f"{path}[{idx}]")


def validate_symbols(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not raw:
        raise ValueError("symbols 不能为空")
    if len(raw) > 200:
        raise ValueError("symbols 最多 200 条")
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
        note = _validate_text(item.get("read_only_note"), f"symbols[{idx}].read_only_note", max_len=500)
        ctx = item.get("frozen_context")
        if ctx is None:
            ctx = {}
        if not isinstance(ctx, dict):
            raise ValueError(f"symbols[{idx}].frozen_context 必须为对象")
        _assert_no_trading_fields(ctx, f"symbols[{idx}].frozen_context")
        out.append(
            {
                "symbol": sym,
                "read_only_note": note,
                "frozen_context": json_safe(ctx),
            }
        )
    return out


def validate_evidence_ref(raw: Any) -> dict[str, Any]:
    """校验 ``evidence_ref_v1`` 复合追溯键与冻结只读摘要。"""
    if not isinstance(raw, dict):
        raise ValueError("evidence_ref 必须为对象")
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
    frozen = raw.get("frozen_summary")
    if frozen is None:
        frozen = {}
    if not isinstance(frozen, dict):
        raise ValueError("frozen_summary 必须为对象")
    _assert_no_trading_fields(frozen, "frozen_summary")
    return json_safe(
        {
            "schema_version": EVIDENCE_REF_SCHEMA_VERSION,
            "uid": uid,
            "event_time": event_time,
            "rule_version": rule_version,
            "rule_id": rule_id,
            "symbol": symbol,
            "frozen_summary": frozen,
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

    def create_draft(self, body: dict[str, Any]) -> dict[str, Any]:
        plan_id = _validate_text(body.get("plan_id"), "plan_id", allow_none=False, max_len=64)
        if not plan_id or not PLAN_ID_RE.fullmatch(plan_id):
            raise ValueError("plan_id 格式非法")
        trade_date = _validate_date(body.get("effective_trade_date"), "effective_trade_date")
        symbols = validate_symbols(body.get("symbols"))
        frozen_context = body.get("frozen_context")
        if frozen_context is None:
            frozen_context = {}
        if not isinstance(frozen_context, dict):
            raise ValueError("frozen_context 必须为对象")
        _assert_no_trading_fields(frozen_context, "frozen_context")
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
        payload = json_safe(
            {
                "schema_version": SCHEMA_VERSION,
                "plan_id": plan_id,
                "status": "draft",
                "effective_trade_date": trade_date,
                "source_as_of": _validate_text(body.get("source_as_of"), "source_as_of", max_len=128),
                "source_page": _validate_text(body.get("source_page"), "source_page", max_len=128),
                "source_strategy": _validate_text(body.get("source_strategy"), "source_strategy", max_len=256),
                "source_snapshot_hash": _validate_text(
                    body.get("source_snapshot_hash"), "source_snapshot_hash", max_len=256
                ),
                "share_asof_mode": _validate_text(body.get("share_asof_mode"), "share_asof_mode", max_len=64),
                "carried_from_plan_id": carried_from_plan_id,
                "carried_from_version": carried_from_version,
                "symbols": symbols,
                "frozen_context": frozen_context,
                "created_at_cst": None,
                "confirmed_at_cst": None,
            }
        )
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT COALESCE(MAX(plan_version), 0) AS v FROM watch_plans WHERE plan_id = ?",
                    (plan_id,),
                ).fetchone()
                version = int(row["v"]) + 1
                payload["plan_version"] = version
                payload["created_at_cst"] = now_cst()
                conn.execute(
                    "INSERT INTO watch_plans (plan_id, plan_version, status, effective_trade_date, payload, created_at_cst) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (plan_id, version, "draft", trade_date, dumps_safe(payload), payload["created_at_cst"]),
                )
                conn.execute("COMMIT")
                return payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def confirm(self, plan_id: str, version: int) -> dict[str, Any]:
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
                    "SELECT payload, status FROM watch_plans WHERE plan_id = ? AND plan_version = ?",
                    (plan_id, version),
                ).fetchone()
                if target is None:
                    raise KeyError("计划版本不存在")
                if target["status"] == "confirmed":
                    raise ConflictError("该版本已确认，重复确认冲突")
                if target["status"] != "draft":
                    raise ConflictError(f"仅 draft 可确认，当前状态={target['status']}")
                newer_confirmed = conn.execute(
                    "SELECT MAX(plan_version) AS v FROM watch_plans WHERE plan_id = ? AND status = 'confirmed'",
                    (plan_id,),
                ).fetchone()
                if newer_confirmed is not None and newer_confirmed["v"] is not None and int(newer_confirmed["v"]) >= version:
                    raise ConflictError("存在更高已确认版本，乱序确认冲突")
                confirmed_at = now_cst()
                previous = conn.execute(
                    "SELECT plan_version, payload FROM watch_plans WHERE plan_id = ? AND status = 'confirmed'",
                    (plan_id,),
                ).fetchall()
                for row in previous:
                    old_payload = json.loads(row["payload"])
                    old_payload["status"] = "superseded"
                    conn.execute(
                        "UPDATE watch_plans SET status = 'superseded', payload = ? "
                        "WHERE plan_id = ? AND plan_version = ?",
                        (dumps_safe(old_payload), plan_id, int(row["plan_version"])),
                    )
                payload = json.loads(target["payload"])
                payload["status"] = "confirmed"
                payload["confirmed_at_cst"] = confirmed_at
                conn.execute(
                    "UPDATE watch_plans SET status = 'confirmed', confirmed_at_cst = ?, payload = ? "
                    "WHERE plan_id = ? AND plan_version = ?",
                    (confirmed_at, dumps_safe(payload), plan_id, version),
                )
                conn.execute("COMMIT")
                return payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def _rows(self, conn: sqlite3.Connection, where: str = "", params: tuple = ()) -> list[dict[str, Any]]:
        sql = "SELECT payload FROM watch_plans"
        if where:
            sql += " WHERE " + where
        sql += " ORDER BY plan_id, plan_version"
        return [json.loads(r["payload"]) for r in conn.execute(sql, params).fetchall()]

    def list_plans(self, *, plan_id: str | None = None, trade_date: str | None = None) -> list[dict[str, Any]]:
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

    def save_review(self, body: dict[str, Any]) -> dict[str, Any]:
        review_date = _validate_date(body.get("review_date"), "review_date")
        plan_id = _validate_text(body.get("plan_id"), "plan_id", allow_none=False, max_len=64)
        if not plan_id or not PLAN_ID_RE.fullmatch(plan_id):
            raise ValueError("plan_id 格式非法")
        plan_version = body.get("plan_version")
        if isinstance(plan_version, bool) or not isinstance(plan_version, int) or plan_version < 1:
            raise ValueError("plan_version 必须为正整数")
        raw_refs = body.get("evidence_refs")
        if not isinstance(raw_refs, list):
            raise ValueError("evidence_refs 必须为数组")
        refs = [validate_evidence_ref(r) for r in raw_refs]
        payload = json_safe(
            {
                "schema_version": REVIEW_REF_SCHEMA_VERSION,
                "review_date": review_date,
                "plan_id": plan_id,
                "plan_version": plan_version,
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
                    "SELECT payload FROM review_evidence_refs WHERE review_date = ?", (review_date,)
                ).fetchone()
                if existing is not None:
                    old = json.loads(existing["payload"])
                    comparable = {k: v for k, v in old.items() if k != "created_at_cst"}
                    new_comparable = {k: v for k, v in payload.items() if k != "created_at_cst"}
                    if comparable != new_comparable:
                        raise ConflictError("该复盘日引用清单已存在且不可变")
                    return old
                payload["created_at_cst"] = now_cst()
                conn.execute(
                    "INSERT INTO review_evidence_refs (review_date, payload, created_at_cst) VALUES (?, ?, ?)",
                    (review_date, dumps_safe(payload), payload["created_at_cst"]),
                )
                conn.execute("COMMIT")
                return payload
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def get_review(self, review_date: str) -> dict[str, Any] | None:
        if not self._path.exists():
            return None
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            row = conn.execute(
                "SELECT payload FROM review_evidence_refs WHERE review_date = ?", (review_date,)
            ).fetchone()
            return json.loads(row["payload"]) if row else None
        finally:
            conn.close()
