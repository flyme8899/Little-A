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
    {
        "RESOLVED",
        "EXPIRED_PRUNED",
        "RULE_VERSION_MISMATCH",
        "NOT_FOUND_UNKNOWN",
        "STORAGE_READ_ERROR",
        "UNVERIFIED_LINK",
    }
)
LINK_ORIGINS = frozenset({"manual_reference", "auto_triggered_verified"})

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
    """CREATE INDEX IF NOT EXISTS idx_watch_plans_status_date
        ON watch_plans (status, effective_trade_date)""",
    """CREATE TABLE IF NOT EXISTS review_evidence_refs (
        review_date TEXT NOT NULL PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at_cst TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS carry_over_drafts (
        carried_from_plan_id TEXT NOT NULL,
        carried_from_version INTEGER NOT NULL,
        target_trade_date TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        idempotency_key TEXT,
        PRIMARY KEY (carried_from_plan_id, carried_from_version, target_trade_date)
    )""",
)


class ConflictError(Exception):
    """并发/不可变约束冲突（映射 HTTP 409）。"""


def now_cst() -> str:
    from app.market_time import CN_TZ

    return datetime.now(CN_TZ).isoformat(timespec="milliseconds")


def now_cst_ms() -> int:
    from app.market_time import CN_TZ

    return int(datetime.now(CN_TZ).timestamp() * 1000)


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
    plan_id = _validate_text(raw.get("plan_id"), "plan_id", allow_none=True, max_len=64)
    if plan_id is not None and not PLAN_ID_RE.fullmatch(plan_id):
        raise ValueError("plan_id 格式非法")
    plan_version = raw.get("plan_version")
    if plan_version is not None and (
        isinstance(plan_version, bool) or not isinstance(plan_version, int) or plan_version < 1
    ):
        raise ValueError("plan_version 必须为正整数")
    review_date = _validate_date(raw.get("review_date"), "review_date") if raw.get("review_date") is not None else None
    review_report_id = _validate_text(raw.get("review_report_id"), "review_report_id", max_len=128)
    link_origin = raw.get("link_origin")
    if link_origin is None:
        link_origin = "manual_reference"
    if link_origin not in LINK_ORIGINS:
        raise ValueError("link_origin 必须为 manual_reference 或 auto_triggered_verified")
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
            "plan_id": plan_id,
            "plan_version": plan_version,
            "review_date": review_date,
            "review_report_id": review_report_id,
            "link_origin": link_origin,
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
                confirmed_ms = now_cst_ms()
                previous = conn.execute(
                    "SELECT plan_version, payload FROM watch_plans WHERE plan_id = ? AND status = 'confirmed'",
                    (plan_id,),
                ).fetchall()
                for row in previous:
                    old_payload = json.loads(row["payload"])
                    old_payload["status"] = "superseded"
                    old_payload["superseded_at_ms"] = confirmed_ms
                    conn.execute(
                        "UPDATE watch_plans SET status = 'superseded', payload = ? "
                        "WHERE plan_id = ? AND plan_version = ?",
                        (dumps_safe(old_payload), plan_id, int(row["plan_version"])),
                    )
                payload = json.loads(target["payload"])
                payload["status"] = "confirmed"
                payload["confirmed_at_cst"] = confirmed_at
                payload["confirmed_at_ms"] = confirmed_ms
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

    def versions_for_date(self, trade_date: str, symbol: str | None = None) -> list[dict[str, Any]]:
        """返回该交易日曾处于 confirmed 或后续 superseded 的历史生效版本（按 event_time 归属校验）。"""
        conn = _connect(self._path)
        try:
            self._ensure_tables(conn)
            rows = self._rows(
                conn,
                "status IN ('confirmed', 'superseded') AND effective_trade_date = ?",
                (trade_date,),
            )
        finally:
            conn.close()
        if symbol is None:
            return rows
        return [p for p in rows if any(s.get("symbol") == symbol for s in p.get("symbols") or [])]

    def versions_at_event_time(self, event_time_ms: int, symbol: str | None = None) -> list[dict[str, Any]]:
        """按事件发生时刻所属交易日核验当时生效且含该标的的计划版本。

        - 交易日由 ``event_time_ms`` 转 CST 日期确定，与 ``effective_trade_date`` 精确对齐；
        - 同 ``plan_id`` 同日多版本时，若已记录 confirmed/superseded 毫秒边界则按事件时刻精确筛选；
        - 离线合成回放（确认时刻为当前真实时间、事件时刻为历史合成日）不因时钟差排除历史生效版，
          仍保留候选交由显式绑定或 UNVERIFIED_LINK 裁决，绝不静默归因。
        """
        from app.market_time import CN_TZ

        trade_date = datetime.fromtimestamp(event_time_ms / 1000.0, tz=CN_TZ).date().isoformat()
        rows = self.versions_for_date(trade_date, symbol)
        by_plan: dict[str, list[dict[str, Any]]] = {}
        for p in rows:
            by_plan.setdefault(p["plan_id"], []).append(p)
        effective: list[dict[str, Any]] = []
        for versions in by_plan.values():
            has_bounds = all(
                v.get("confirmed_at_ms") is not None and (v["status"] == "confirmed" or v.get("superseded_at_ms") is not None)
                for v in versions
            )
            if len(versions) > 1 and has_bounds:
                chosen = [
                    v for v in versions
                    if event_time_ms >= int(v["confirmed_at_ms"])
                    and (v["status"] == "confirmed" or event_time_ms < int(v["superseded_at_ms"]))
                ]
                # 离线合成回放（事件时刻早于所有确认时刻）不凭真实墙钟抹掉历史生效版，
                # 保留全部候选交由显式绑定/UNVERIFIED_LINK 裁决，绝不静默归因。
                if chosen:
                    effective.extend(chosen)
                else:
                    # 仅保留最早确认的历史版（superseded），绝不把后续升版列入候选
                    earliest = min(versions, key=lambda v: int(v.get("confirmed_at_ms") or 0))
                    effective.append(earliest)
            else:
                effective.extend(versions)
        return effective

    def create_carry_over_draft(
        self,
        source: dict[str, Any],
        target_date: str,
        *,
        idempotency_key: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """按唯一组合键 (carried_from_plan_id, carried_from_version, target_trade_date) 幂等创建草稿。"""
        source_id = source["plan_id"]
        source_version = source["plan_version"]
        draft_payload = {
            "plan_id": source_id,
            "effective_trade_date": target_date,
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
        with self._lock:
            conn = self._open()
            try:
                self._ensure_tables(conn)
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT plan_version FROM carry_over_drafts "
                    "WHERE carried_from_plan_id = ? AND carried_from_version = ? AND target_trade_date = ?",
                    (source_id, source_version, target_date),
                ).fetchone()
                if row is not None:
                    existing = conn.execute(
                        "SELECT payload FROM watch_plans WHERE plan_id = ? AND plan_version = ?",
                        (source_id, int(row["plan_version"])),
                    ).fetchone()
                    conn.execute("COMMIT")
                    return json.loads(existing["payload"]), True
                # 在同一事务/BEGIN IMMEDIATE 下原子递增 plan_version，避免嵌套获取 self._lock 死锁
                vrow = conn.execute(
                    "SELECT COALESCE(MAX(plan_version), 0) AS v FROM watch_plans WHERE plan_id = ?",
                    (source_id,),
                ).fetchone()
                version = int(vrow["v"]) + 1
                created = json_safe(
                    {
                        **draft_payload,
                        "schema_version": SCHEMA_VERSION,
                        "status": "draft",
                        "plan_version": version,
                        "created_at_cst": None,
                        "confirmed_at_cst": None,
                    }
                )
                for key in ("source_as_of", "source_page", "source_strategy", "source_snapshot_hash", "share_asof_mode"):
                    created[key] = _validate_text(created.get(key), key, max_len=256)
                created["symbols"] = validate_symbols(created["symbols"])
                _assert_no_trading_fields(created.get("frozen_context") or {}, "frozen_context")
                created["created_at_cst"] = now_cst()
                conn.execute(
                    "INSERT INTO watch_plans (plan_id, plan_version, status, effective_trade_date, payload, created_at_cst) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (source_id, version, "draft", target_date, dumps_safe(created), created["created_at_cst"]),
                )
                conn.execute(
                    "INSERT INTO carry_over_drafts "
                    "(carried_from_plan_id, carried_from_version, target_trade_date, plan_version, idempotency_key) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (source_id, source_version, target_date, created["plan_version"], idempotency_key),
                )
                conn.execute("COMMIT")
                return created, False
            except Exception:
                conn.execute("ROLLBACK")
                raise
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
        manual = [r for r in refs if r["link_origin"] == "manual_reference"]
        auto = [r for r in refs if r["link_origin"] == "auto_triggered_verified"]
        payload = json_safe(
            {
                "schema_version": REVIEW_REF_SCHEMA_VERSION,
                "review_date": review_date,
                "plan_id": plan_id,
                "plan_version": plan_version,
                "evidence_refs": refs,
                "manual_references": manual,
                "auto_triggered_verified": auto,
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
