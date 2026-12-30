"""Item 151 Phase 1 独立快照库：news_hub_v2.sqlite。

与既有 ``news.sqlite`` / ``news_archive.sqlite`` 物理隔离（0 改动、0 写入）。
每张业务表都带 ``schema_version`` / ``raw_hash`` / ``fetched_at_cst``，支持
表级条数/体积上限、TTL 淘汰与 ``evicted_count`` 统计；淘汰后可由受控拉取重建。
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from contextlib import contextmanager, suppress
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from app.market_time import CN_TZ, cn_now

SCHEMA_VERSION = 1
DB_SUBDIR = "news_hub_v2"
DB_FILENAME = "news_hub_v2.sqlite"

TABLES = (
    "calendar_revisions",
    "quotes_cache",
    "kline_cache",
    "flash_items",
    "news_articles",
    "clusters",
    "cluster_members",
    "quota_daily",
    "quota_windows",
    "circuit_state",
    "request_audit",
    "source_state",
    "eviction_stats",
)

# 表级守恒上限（本地保护，可调低；不存在自动上调）。
DEFAULT_TABLE_LIMITS: dict[str, dict[str, Any]] = {
    "flash_items": {
        "max_rows": 2000,
        "max_bytes": 8_000_000,
        "ttl_seconds": 72 * 3600,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(content AS BLOB)) + length(CAST(url AS BLOB))",
    },
    "news_articles": {
        "max_rows": 500,
        "max_bytes": 8_000_000,
        "ttl_seconds": 30 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": (
            "length(CAST(coalesce(content,'') AS BLOB))"
            " + length(CAST(coalesce(title,'') AS BLOB))"
            " + length(CAST(coalesce(introduction,'') AS BLOB))"
        ),
    },
    "quotes_cache": {
        "max_rows": 13,
        "max_bytes": 1_000_000,
        "ttl_seconds": 7 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(payload_json AS BLOB))",
    },
    "kline_cache": {
        "max_rows": 13,
        "max_bytes": 2_000_000,
        "ttl_seconds": 7 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(bars_json AS BLOB))",
    },
    "clusters": {
        "max_rows": 2000,
        "max_bytes": 8_000_000,
        "ttl_seconds": 7 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(canonical_json AS BLOB))",
    },
    "cluster_members": {
        "max_rows": 10000,
        "max_bytes": 4_000_000,
        "ttl_seconds": 7 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(coalesce(entities_json,'') AS BLOB))",
    },
    "calendar_revisions": {
        "max_rows": 20000,
        "max_bytes": 16_000_000,
        "ttl_seconds": 400 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(payload_json AS BLOB))",
    },
    "request_audit": {
        "max_rows": 5000,
        "max_bytes": 4_000_000,
        "ttl_seconds": 30 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "length(CAST(coalesce(params_summary,'') AS BLOB))",
    },
    "quota_daily": {
        "max_rows": 5000,
        "max_bytes": 2_000_000,
        "ttl_seconds": 30 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "0",
    },
    "quota_windows": {
        "max_rows": 5000,
        "max_bytes": 2_000_000,
        "ttl_seconds": 30 * 86400,
        "order_col": "fetched_at_cst",
        "byte_expr": "0",
    },
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS calendar_revisions (
    revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_key TEXT NOT NULL,
    week_key TEXT NOT NULL,
    as_of_cst TEXT NOT NULL,
    pub_time TEXT NOT NULL,
    pub_time_iso_cst TEXT NOT NULL,
    pub_time_tz_note TEXT NOT NULL,
    title TEXT NOT NULL,
    star INTEGER NOT NULL,
    actual TEXT,
    consensus TEXT,
    previous TEXT,
    revised TEXT,
    affect_txt TEXT NOT NULL,
    affect_txt_disclaimer TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    displayed_at TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cal_entry ON calendar_revisions(entry_key, revision_id);
CREATE INDEX IF NOT EXISTS idx_cal_fetched ON calendar_revisions(fetched_at_cst);

CREATE TABLE IF NOT EXISTS quotes_cache (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    time_raw TEXT NOT NULL,
    time_cst TEXT NOT NULL,
    close_raw TEXT NOT NULL,
    open_raw TEXT NOT NULL,
    high_raw TEXT NOT NULL,
    low_raw TEXT NOT NULL,
    ups_price_raw TEXT NOT NULL,
    ups_percent_raw TEXT NOT NULL,
    volume INTEGER NOT NULL,
    close_decimal TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    last_success_at TEXT NOT NULL,
    displayed_at TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kline_cache (
    code TEXT PRIMARY KEY,
    anchor INTEGER NOT NULL,
    count INTEGER NOT NULL,
    bars_json TEXT NOT NULL,
    status_marker TEXT NOT NULL,
    last_success_at TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flash_items (
    url TEXT PRIMARY KEY,
    raw_url TEXT NOT NULL,
    source_id TEXT NOT NULL,
    content TEXT NOT NULL,
    pub_time TEXT NOT NULL,
    pub_time_raw TEXT NOT NULL,
    source TEXT NOT NULL,
    quality_status TEXT NOT NULL,
    last_success_at TEXT NOT NULL,
    displayed_at TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flash_pub ON flash_items(pub_time);

CREATE TABLE IF NOT EXISTS news_articles (
    article_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    pub_time TEXT NOT NULL,
    introduction TEXT,
    content TEXT,
    quality_status TEXT NOT NULL,
    source TEXT NOT NULL,
    last_success_at TEXT NOT NULL,
    displayed_at TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clusters (
    cluster_id TEXT PRIMARY KEY,
    first_pub_time TEXT NOT NULL,
    last_pub_time TEXT NOT NULL,
    member_count INTEGER NOT NULL,
    members_json TEXT NOT NULL,
    canonical_json TEXT NOT NULL,
    source TEXT NOT NULL,
    last_success_at TEXT NOT NULL,
    displayed_at TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cluster_members (
    source TEXT NOT NULL,
    source_record_id TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    normalized_url TEXT,
    normalized_title TEXT,
    body_fingerprint TEXT,
    entities_json TEXT,
    event_type TEXT,
    pub_time TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL,
    PRIMARY KEY (source, source_record_id)
);
CREATE INDEX IF NOT EXISTS idx_member_cluster ON cluster_members(cluster_id);

CREATE TABLE IF NOT EXISTS quota_daily (
    day_cst TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL,
    PRIMARY KEY (day_cst, scope_kind, scope_key)
);

CREATE TABLE IF NOT EXISTS quota_windows (
    window_key TEXT PRIMARY KEY,
    last_call_ts REAL NOT NULL,
    last_call_cst TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS circuit_state (
    source TEXT PRIMARY KEY,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    level INTEGER NOT NULL DEFAULT 0,
    open_until REAL,
    next_retry_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS request_audit (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_ts TEXT NOT NULL,
    response_ts TEXT,
    method TEXT NOT NULL,
    tool TEXT,
    session_id TEXT,
    params_hash TEXT,
    params_summary TEXT,
    http_status INTEGER,
    cursor_or_version TEXT,
    normalized_hash TEXT,
    freshness_status TEXT,
    outcome TEXT NOT NULL,
    error_code TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_state (
    source TEXT PRIMARY KEY,
    last_success_at TEXT,
    last_error TEXT,
    last_error_at TEXT,
    last_cursor TEXT,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eviction_stats (
    table_name TEXT PRIMARY KEY,
    evicted_count INTEGER NOT NULL DEFAULT 0,
    schema_version INTEGER NOT NULL,
    raw_hash TEXT NOT NULL,
    fetched_at_cst TEXT NOT NULL
);
"""


def now_cst() -> datetime:
    """当前北京时间（可被调用方/测试注入时钟替换）。"""
    return cn_now()


def fmt_cst(dt: datetime | None) -> str:
    if dt is None:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=CN_TZ)
    return dt.astimezone(CN_TZ).isoformat()


def parse_cst(value: str | datetime) -> datetime:
    """解析带时区的时间并转换到北京时间；无时区时间直接拒绝。"""
    if isinstance(value, datetime):
        dt = value
    else:
        text = str(value).strip()
        if not text:
            raise ValueError("空时间戳")
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("时间戳缺少时区")
    return dt.astimezone(CN_TZ)


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def content_hash(value: Any) -> str:
    if isinstance(value, str):
        return sha256_text(value)
    return sha256_text(canonical_json(value))


def news_hub_db_path(data_dir: Path | str) -> Path:
    base = Path(data_dir)
    if base.suffix.lower() == ".sqlite":
        return base
    return base / DB_SUBDIR / DB_FILENAME


class Jin10Store:
    """独立只读友好 SQLite 快照库。"""

    def __init__(
        self,
        data_dir: Path | str,
        *,
        table_limits: dict[str, dict[str, Any]] | None = None,
        clock=now_cst,
    ) -> None:
        self.path = news_hub_db_path(data_dir)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(
            str(self.path),
            check_same_thread=False,
            timeout=30.0,
            isolation_level=None,
        )
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self._conn.execute("PRAGMA busy_timeout=30000")
        self._conn.executescript(_SCHEMA)
        self.table_limits: dict[str, dict[str, Any]] = {}
        for table, base in DEFAULT_TABLE_LIMITS.items():
            self.table_limits[table] = dict(base)
        if table_limits:
            # 只允许显式下调（更小的 max_rows / max_bytes / ttl_seconds）。
            for table, override in table_limits.items():
                if table not in self.table_limits or not isinstance(override, dict):
                    continue
                target = self.table_limits[table]
                for key in ("max_rows", "max_bytes", "ttl_seconds"):
                    if key in override and override[key] is not None:
                        value = int(override[key])
                        if value >= 0:
                            base_val = int(target.get(key) or 0)
                            target[key] = min(value, base_val) if base_val else value
        self._ensure_eviction_rows()

    def close(self) -> None:
        with self._lock, suppress(sqlite3.Error):
            self._conn.close()

    def __enter__(self) -> Jin10Store:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ------------------------------------------------------------------
    # 内部工具
    # ------------------------------------------------------------------
    def _now(self) -> datetime:
        dt = self._clock()
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=CN_TZ)
        return dt.astimezone(CN_TZ)

    @contextmanager
    def _tx(self):
        """显式 BEGIN IMMEDIATE 写事务：跨连接串行化读-改-写并支持回滚。"""
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield self._conn
            except BaseException:
                with suppress(sqlite3.Error):
                    self._conn.execute("ROLLBACK")
                raise
            else:
                self._conn.execute("COMMIT")

    def _ensure_eviction_rows(self) -> None:
        now_text = fmt_cst(self._now())
        with self._tx():
            for table in TABLES:
                row = self._conn.execute(
                    "SELECT table_name FROM eviction_stats WHERE table_name=?", (table,)
                ).fetchone()
                if row is None:
                    raw = content_hash({"table": table, "evicted_count": 0})
                    self._conn.execute(
                        "INSERT INTO eviction_stats(table_name, evicted_count, schema_version,"
                        " raw_hash, fetched_at_cst) VALUES (?,?,?,?,?)",
                        (table, 0, SCHEMA_VERSION, raw, now_text),
                    )

    def apply_limits(self, now: datetime | None = None) -> dict[str, int]:
        """按 TTL 与表级条数/体积上限淘汰旧行，返回各表新增淘汰数。"""
        current = now.astimezone(CN_TZ) if now else self._now()
        now_text = fmt_cst(current)
        removed: dict[str, int] = {}
        with self._lock:
            for table, limit in self.table_limits.items():
                ttl = limit.get("ttl_seconds")
                order_col = limit.get("order_col", "fetched_at_cst")
                byte_expr = limit.get("byte_expr") or "0"
                max_rows = int(limit.get("max_rows") or 0)
                max_bytes = int(limit.get("max_bytes") or 0)
                deleted = 0
                with self._tx():
                    if ttl:
                        cutoff = fmt_cst(current - timedelta(seconds=int(ttl)))
                        cur = self._conn.execute(
                            f"DELETE FROM {table} WHERE fetched_at_cst < ?", (cutoff,)
                        )
                        deleted += max(cur.rowcount, 0)
                    count = int(
                        self._conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                    )
                    if max_rows and count > max_rows:
                        excess = count - max_rows
                        cur = self._conn.execute(
                            f"DELETE FROM {table} WHERE rowid IN ("
                            f"SELECT rowid FROM {table} ORDER BY {order_col} ASC, rowid ASC LIMIT ?)",
                            (excess,),
                        )
                        deleted += max(cur.rowcount, 0)
                    if max_bytes:
                        size = int(
                            self._conn.execute(
                                f"SELECT COALESCE(SUM({byte_expr}), 0) FROM {table}"
                            ).fetchone()[0]
                        )
                        while size > max_bytes:
                            row = self._conn.execute(
                                f"SELECT rowid, {byte_expr} AS sz FROM {table}"
                                f" ORDER BY {order_col} ASC, rowid ASC LIMIT 1"
                            ).fetchone()
                            if row is None:
                                break
                            self._conn.execute(
                                f"DELETE FROM {table} WHERE rowid=?", (row["rowid"],)
                            )
                            size -= int(row["sz"] or 0)
                            deleted += 1
                    if deleted:
                        self._bump_evicted(table, deleted, now_text)
                        removed[table] = deleted
        return removed

    def _bump_evicted(self, table: str, count: int, now_text: str) -> None:
        row = self._conn.execute(
            "SELECT evicted_count FROM eviction_stats WHERE table_name=?", (table,)
        ).fetchone()
        old = int(row[0]) if row else 0
        new = old + int(count)
        raw = content_hash({"table": table, "evicted_count": new})
        self._conn.execute(
            "INSERT INTO eviction_stats(table_name, evicted_count, schema_version, raw_hash,"
            " fetched_at_cst) VALUES (?,?,?,?,?) ON CONFLICT(table_name) DO UPDATE SET"
            " evicted_count=excluded.evicted_count, schema_version=excluded.schema_version,"
            " raw_hash=excluded.raw_hash, fetched_at_cst=excluded.fetched_at_cst",
            (table, new, SCHEMA_VERSION, raw, now_text),
        )

    def prune(self, now: datetime | None = None) -> dict[str, int]:
        return self.apply_limits(now)

    # ------------------------------------------------------------------
    # 日历版本链
    # ------------------------------------------------------------------
    def store_calendar_revisions(
        self,
        entries: list[dict[str, Any]],
        *,
        week_key: str,
        as_of_cst: str,
        fetched_at: datetime | None = None,
        pub_time_tz_note: str = "推定 CST",
        affect_txt_disclaimer: str = "金十来源口径，不构成买卖建议",
    ) -> dict[str, Any]:
        """只追加版本链：条目值变化才新增 revision_id，绝不覆写旧行。"""
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        as_of_text = fmt_cst(parse_cst(as_of_cst)) if as_of_cst else fetched_text
        out_entries: list[dict[str, Any]] = []
        new_count = 0
        with self._tx():
            for entry in entries:
                entry_key = entry.get("entry_key") or content_hash(
                    {
                        "title": entry["title"],
                        "pub_time": entry["pub_time"],
                    }
                )
                payload = {
                    "entry_key": entry_key,
                    "week_key": week_key,
                    "pub_time": entry["pub_time"],
                    "pub_time_iso_cst": entry.get("pub_time_iso_cst", ""),
                    "pub_time_tz_note": pub_time_tz_note,
                    "title": entry["title"],
                    "star": int(entry["star"]),
                    "actual": entry.get("actual"),
                    "consensus": entry.get("consensus"),
                    "previous": entry.get("previous"),
                    "revised": entry.get("revised"),
                    "affect_txt": entry.get("affect_txt", ""),
                    "affect_txt_disclaimer": affect_txt_disclaimer,
                }
                raw = content_hash(payload)
                latest = self._conn.execute(
                    "SELECT revision_id, raw_hash, payload_json, fetched_at_cst"
                    " FROM calendar_revisions"
                    " WHERE entry_key=? ORDER BY revision_id DESC LIMIT 1",
                    (entry_key,),
                ).fetchone()
                if latest is not None and latest["raw_hash"] == raw:
                    revision_id = int(latest["revision_id"])
                    stored_payload = json.loads(latest["payload_json"])
                    row_fetched_at = latest["fetched_at_cst"]
                else:
                    cur = self._conn.execute(
                        "INSERT INTO calendar_revisions(entry_key, week_key, as_of_cst,"
                        " pub_time, pub_time_iso_cst, pub_time_tz_note, title, star, actual,"
                        " consensus, previous, revised, affect_txt, affect_txt_disclaimer,"
                        " payload_json, schema_version, raw_hash, fetched_at_cst)"
                        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (
                            entry_key,
                            week_key,
                            as_of_text,
                            entry["pub_time"],
                            entry.get("pub_time_iso_cst", ""),
                            pub_time_tz_note,
                            entry["title"],
                            int(entry["star"]),
                            entry.get("actual"),
                            entry.get("consensus"),
                            entry.get("previous"),
                            entry.get("revised"),
                            entry.get("affect_txt", ""),
                            affect_txt_disclaimer,
                            canonical_json(payload),
                            SCHEMA_VERSION,
                            raw,
                            fetched_text,
                        ),
                    )
                    revision_id = int(cur.lastrowid)
                    stored_payload = payload
                    row_fetched_at = fetched_text
                    new_count += 1
                item = dict(stored_payload)
                item.update(
                    {
                        "revision_id": revision_id,
                        "fetched_at_cst": row_fetched_at,
                        "as_of_cst": as_of_text,
                        "source": "jin10_mcp",
                    }
                )
                out_entries.append(item)
        self.apply_limits(fetched)
        return {
            "entries": out_entries,
            "new_revisions": new_count,
            "week_key": week_key,
            "as_of_cst": as_of_text,
            "fetched_at_cst": fetched_text,
        }

    def calendar_snapshot(
        self,
        *,
        as_of_cst: str | None = None,
        revision_id: int | None = None,
    ) -> dict[str, Any]:
        cutoff_as_of = fmt_cst(parse_cst(as_of_cst)) if as_of_cst else None
        with self._lock:
            max_row = self._conn.execute(
                "SELECT COALESCE(MAX(revision_id), 0) AS r,"
                " (SELECT fetched_at_cst FROM calendar_revisions ORDER BY revision_id DESC LIMIT 1)"
                " AS latest_fetched FROM calendar_revisions"
            ).fetchone()
            latest_revision = int(max_row["r"] or 0)
            latest_fetched = max_row["latest_fetched"]
            where: list[str] = []
            params: list[Any] = []
            if cutoff_as_of is not None:
                where.append("fetched_at_cst <= ?")
                params.append(cutoff_as_of)
            if revision_id is not None:
                where.append("revision_id <= ?")
                params.append(int(revision_id))
            clause = (" WHERE " + " AND ".join(where)) if where else ""
            rows = self._conn.execute(
                "SELECT * FROM calendar_revisions" + clause + " ORDER BY revision_id ASC",
                params,
            ).fetchall()
        latest_by_entry: dict[str, sqlite3.Row] = {}
        for row in rows:
            latest_by_entry[row["entry_key"]] = row
        selected = sorted(
            latest_by_entry.values(), key=lambda r: (r["pub_time"], r["entry_key"])
        )
        entries = [json.loads(row["payload_json"]) for row in selected]
        for entry, row in zip(entries, selected, strict=True):
            entry.update(
                {
                    "revision_id": int(row["revision_id"]),
                    "fetched_at_cst": row["fetched_at_cst"],
                    "as_of_cst": row["as_of_cst"],
                    "source": "jin10_mcp",
                }
            )
        selected_max = max((int(r["revision_id"]) for r in selected), default=0)
        historical = False
        snapshot_kind = "latest"
        if cutoff_as_of is not None:
            historical = bool(latest_fetched and latest_fetched > cutoff_as_of)
            snapshot_kind = "historical_as_of" if historical else "latest_as_of"
        if revision_id is not None:
            if selected_max < latest_revision or int(revision_id) < latest_revision:
                historical = True
            snapshot_kind = "historical_revision" if historical else "latest_revision"
        identity = (
            f"revision-{selected_max}"
            if snapshot_kind in ("latest", "latest_revision")
            else (
                f"as_of:{cutoff_as_of}"
                if cutoff_as_of is not None
                else f"revision-{selected_max}"
            )
        )
        return {
            "entries": entries,
            "revision_max": selected_max,
            "latest_revision": latest_revision,
            "latest_fetched_at": latest_fetched,
            "is_historical": historical,
            "snapshot_kind": snapshot_kind,
            "snapshot_identity": identity,
            "as_of_cst": cutoff_as_of,
            "revision_id_filter": revision_id,
        }

    # ------------------------------------------------------------------
    # 行情 / 微图缓存
    # ------------------------------------------------------------------
    def upsert_quote(self, payload: dict[str, Any], fetched_at: datetime | None = None) -> None:
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        raw = content_hash(payload)
        with self._tx():
            self._conn.execute(
                "INSERT INTO quotes_cache(code, name, time_raw, time_cst, close_raw, open_raw,"
                " high_raw, low_raw, ups_price_raw, ups_percent_raw, volume, close_decimal,"
                " payload_json, last_success_at, schema_version, raw_hash, fetched_at_cst)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(code) DO UPDATE SET name=excluded.name,"
                " time_raw=excluded.time_raw, time_cst=excluded.time_cst,"
                " close_raw=excluded.close_raw, open_raw=excluded.open_raw,"
                " high_raw=excluded.high_raw, low_raw=excluded.low_raw,"
                " ups_price_raw=excluded.ups_price_raw,"
                " ups_percent_raw=excluded.ups_percent_raw, volume=excluded.volume,"
                " close_decimal=excluded.close_decimal, payload_json=excluded.payload_json,"
                " last_success_at=excluded.last_success_at,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (
                    payload["code"],
                    payload["name"],
                    payload["time"],
                    payload.get("time_cst") or payload["time"],
                    payload["close"],
                    payload["open"],
                    payload["high"],
                    payload["low"],
                    payload["ups_price"],
                    payload["ups_percent"],
                    int(payload["volume"]),
                    payload["close_decimal"],
                    canonical_json(payload),
                    fetched_text,
                    SCHEMA_VERSION,
                    raw,
                    fetched_text,
                ),
            )
        self.apply_limits(fetched)

    def get_quote_cache(self, code: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM quotes_cache WHERE code=?", (code,)
            ).fetchone()
        if row is None:
            return None
        return {
            "payload": json.loads(row["payload_json"]),
            "last_success_at": row["last_success_at"],
            "fetched_at_cst": row["fetched_at_cst"],
            "raw_hash": row["raw_hash"],
        }

    def all_quotes_cached(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM quotes_cache ORDER BY code ASC"
            ).fetchall()
        return [
            {
                "payload": json.loads(row["payload_json"]),
                "last_success_at": row["last_success_at"],
                "fetched_at_cst": row["fetched_at_cst"],
            }
            for row in rows
        ]

    def upsert_kline(
        self,
        code: str,
        *,
        anchor: int,
        count: int,
        bars: list[dict[str, Any]],
        status_marker: str,
        fetched_at: datetime | None = None,
    ) -> None:
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        raw = content_hash(
            {
                "code": code,
                "anchor": int(anchor),
                "bars": bars,
                "status_marker": status_marker,
            }
        )
        with self._tx():
            self._conn.execute(
                "INSERT INTO kline_cache(code, anchor, count, bars_json, status_marker,"
                " last_success_at, schema_version, raw_hash, fetched_at_cst)"
                " VALUES (?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(code) DO UPDATE SET anchor=excluded.anchor,"
                " count=excluded.count, bars_json=excluded.bars_json,"
                " status_marker=excluded.status_marker,"
                " last_success_at=excluded.last_success_at,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (
                    code,
                    int(anchor),
                    int(count),
                    canonical_json(bars),
                    status_marker,
                    fetched_text,
                    SCHEMA_VERSION,
                    raw,
                    fetched_text,
                ),
            )
        self.apply_limits(fetched)

    def get_kline_cache(self, code: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM kline_cache WHERE code=?", (code,)
            ).fetchone()
        if row is None:
            return None
        return {
            "code": row["code"],
            "anchor": int(row["anchor"]),
            "count": int(row["count"]),
            "bars": json.loads(row["bars_json"]),
            "status_marker": row["status_marker"],
            "last_success_at": row["last_success_at"],
            "fetched_at_cst": row["fetched_at_cst"],
        }

    # ------------------------------------------------------------------
    # 快讯 / 文章
    # ------------------------------------------------------------------
    def flash_exists(self, url: str) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM flash_items WHERE url=?", (url,)
            ).fetchone()
        return row is not None

    def upsert_flash_items(
        self,
        items: list[dict[str, Any]],
        *,
        fetched_at: datetime | None = None,
        last_success_at: datetime | None = None,
    ) -> int:
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        success_text = fmt_cst(last_success_at) if last_success_at else fetched_text
        inserted = 0
        with self._tx():
            for item in items:
                raw = content_hash(item)
                cur = self._conn.execute(
                    "INSERT OR IGNORE INTO flash_items(url, raw_url, source_id, content,"
                    " pub_time, pub_time_raw, source, quality_status, last_success_at,"
                    " schema_version, raw_hash, fetched_at_cst)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        item["url"],
                        item.get("raw_url", item["url"]),
                        item.get("source_id", ""),
                        item["content"],
                        item["pub_time"],
                        item.get("pub_time_raw", item["pub_time"]),
                        item.get("source", "jin10_mcp"),
                        item.get("quality_status", "OK"),
                        success_text,
                        SCHEMA_VERSION,
                        raw,
                        fetched_text,
                    ),
                )
                inserted += max(cur.rowcount, 0)
        self.apply_limits(fetched)
        return inserted

    def list_flash(
        self, *, limit: int = 50, as_of_cst: str | None = None
    ) -> list[dict[str, Any]]:
        params: list[Any] = []
        clause = ""
        if as_of_cst:
            clause = " WHERE fetched_at_cst <= ?"
            params.append(fmt_cst(parse_cst(as_of_cst)))
        params.append(int(limit))
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM flash_items"
                + clause
                + " ORDER BY pub_time DESC, url ASC LIMIT ?",
                params,
            ).fetchall()
        return [
            {
                "url": row["url"],
                "raw_url": row["raw_url"],
                "source_id": row["source_id"],
                "content": row["content"],
                "pub_time": row["pub_time"],
                "pub_time_raw": row["pub_time_raw"],
                "source": row["source"],
                "quality_status": row["quality_status"],
                "last_success_at": row["last_success_at"],
                "fetched_at_cst": row["fetched_at_cst"],
            }
            for row in rows
        ]

    def upsert_news_article(
        self,
        article: dict[str, Any],
        *,
        quality_status: str,
        fetched_at: datetime | None = None,
    ) -> None:
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        placeholder = quality_status == "PLACEHOLDER_OR_EMPTY"
        content = None if placeholder else article.get("content")
        introduction = None if placeholder else article.get("introduction")
        stored = {
            "id": str(article["id"]),
            "url": article["url"],
            "title": article["title"],
            "time": article["time"],
            "content": content,
            "introduction": introduction,
            "quality_status": quality_status,
        }
        raw = content_hash(stored)
        with self._tx():
            self._conn.execute(
                "INSERT INTO news_articles(article_id, url, title, pub_time, introduction,"
                " content, quality_status, source, last_success_at, schema_version, raw_hash,"
                " fetched_at_cst) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(article_id) DO UPDATE SET url=excluded.url,"
                " title=excluded.title, pub_time=excluded.pub_time,"
                " introduction=excluded.introduction, content=excluded.content,"
                " quality_status=excluded.quality_status, source=excluded.source,"
                " last_success_at=excluded.last_success_at,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (
                    stored["id"],
                    stored["url"],
                    stored["title"],
                    article["time"],
                    introduction,
                    content,
                    quality_status,
                    article.get("source", "jin10_mcp"),
                    fetched_text,
                    SCHEMA_VERSION,
                    raw,
                    fetched_text,
                ),
            )
        self.apply_limits(fetched)

    def get_news_article(self, article_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM news_articles WHERE article_id=?", (str(article_id),)
            ).fetchone()
        if row is None:
            return None
        return {
            "id": row["article_id"],
            "url": row["url"],
            "title": row["title"],
            "time": row["pub_time"],
            "introduction": row["introduction"],
            "content": row["content"],
            "quality_status": row["quality_status"],
            "source": row["source"],
            "last_success_at": row["last_success_at"],
            "fetched_at_cst": row["fetched_at_cst"],
        }

    def search_local(self, keyword: str, *, limit: int = 20, scope: str = "all") -> dict[str, Any]:
        term = (keyword or "").strip()
        if not term:
            return {"flash": [], "news": []}
        like = f"%{term}%"
        flash: list[dict[str, Any]] = []
        news: list[dict[str, Any]] = []
        with self._lock:
            if scope in ("all", "flash"):
                rows = self._conn.execute(
                    "SELECT * FROM flash_items WHERE content LIKE ?"
                    " ORDER BY pub_time DESC, url ASC LIMIT ?",
                    (like, int(limit)),
                ).fetchall()
                flash = [
                    {
                        "url": r["url"],
                        "content": r["content"],
                        "pub_time": r["pub_time"],
                        "source": r["source"],
                        "fetched_at_cst": r["fetched_at_cst"],
                        "last_success_at": r["last_success_at"],
                    }
                    for r in rows
                ]
            if scope in ("all", "news"):
                rows = self._conn.execute(
                    "SELECT * FROM news_articles WHERE title LIKE ? OR"
                    " coalesce(content,'') LIKE ? OR coalesce(introduction,'') LIKE ?"
                    " ORDER BY pub_time DESC, article_id ASC LIMIT ?",
                    (like, like, like, int(limit)),
                ).fetchall()
                news = [
                    {
                        "id": r["article_id"],
                        "url": r["url"],
                        "title": r["title"],
                        "pub_time": r["pub_time"],
                        "quality_status": r["quality_status"],
                        "source": r["source"],
                        "fetched_at_cst": r["fetched_at_cst"],
                        "last_success_at": r["last_success_at"],
                    }
                    for r in rows
                ]
        return {"flash": flash, "news": news}

    # ------------------------------------------------------------------
    # 事件簇
    # ------------------------------------------------------------------
    def store_clusters(
        self,
        result: dict[str, Any],
        *,
        fetched_at: datetime | None = None,
    ) -> None:
        """事务性替换派生事件簇与双向映射（源记录由 flash/news 保留，可随时重建）。"""
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        clusters = result.get("clusters") or []
        mapping = result.get("source_to_cluster") or {}
        keep_ids = {str(c["cluster_id"]) for c in clusters}
        with self._tx():
            member_rows = self._conn.execute(
                "SELECT source, source_record_id, cluster_id FROM cluster_members"
            ).fetchall()
            for row in member_rows:
                key = f"{row['source']}:{row['source_record_id']}"
                new_cluster = mapping.get(key)
                if new_cluster is None or new_cluster not in keep_ids:
                    self._conn.execute(
                        "DELETE FROM cluster_members WHERE source=? AND source_record_id=?",
                        (row["source"], row["source_record_id"]),
                    )
            existing = {
                r["cluster_id"]
                for r in self._conn.execute("SELECT cluster_id FROM clusters").fetchall()
            }
            for stale in existing - keep_ids:
                self._conn.execute("DELETE FROM clusters WHERE cluster_id=?", (stale,))
            for cluster in clusters:
                canonical = cluster.get("canonical_json") or canonical_json(cluster)
                raw = content_hash(canonical)
                self._conn.execute(
                    "INSERT INTO clusters(cluster_id, first_pub_time, last_pub_time,"
                    " member_count, members_json, canonical_json, source, last_success_at,"
                    " schema_version, raw_hash, fetched_at_cst)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?)"
                    " ON CONFLICT(cluster_id) DO UPDATE SET"
                    " first_pub_time=excluded.first_pub_time,"
                    " last_pub_time=excluded.last_pub_time,"
                    " member_count=excluded.member_count,"
                    " members_json=excluded.members_json,"
                    " canonical_json=excluded.canonical_json,"
                    " source=excluded.source, last_success_at=excluded.last_success_at,"
                    " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                    " fetched_at_cst=excluded.fetched_at_cst",
                    (
                        str(cluster["cluster_id"]),
                        cluster["first_pub_time"],
                        cluster["last_pub_time"],
                        int(cluster.get("member_count", len(cluster.get("members") or []))),
                        canonical_json(cluster.get("members") or []),
                        canonical,
                        cluster.get("source", "jin10_mcp"),
                        fetched_text,
                        SCHEMA_VERSION,
                        raw,
                        fetched_text,
                    ),
                )
                for member in cluster.get("member_records") or cluster.get("members") or []:
                    source = str(member.get("source", "jin10_mcp"))
                    record_id = str(member.get("source_record_id", ""))
                    key = f"{source}:{record_id}"
                    mraw = content_hash(
                        {
                            "key": key,
                            "cluster_id": cluster["cluster_id"],
                            "normalized_url": member.get("normalized_url"),
                            "normalized_title": member.get("normalized_title"),
                        }
                    )
                    self._conn.execute(
                        "INSERT INTO cluster_members(source, source_record_id, cluster_id,"
                        " normalized_url, normalized_title, body_fingerprint, entities_json,"
                        " event_type, pub_time, schema_version, raw_hash, fetched_at_cst)"
                        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
                        " ON CONFLICT(source, source_record_id) DO UPDATE SET"
                        " cluster_id=excluded.cluster_id,"
                        " normalized_url=excluded.normalized_url,"
                        " normalized_title=excluded.normalized_title,"
                        " body_fingerprint=excluded.body_fingerprint,"
                        " entities_json=excluded.entities_json,"
                        " event_type=excluded.event_type, pub_time=excluded.pub_time,"
                        " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                        " fetched_at_cst=excluded.fetched_at_cst",
                        (
                            source,
                            record_id,
                            str(cluster["cluster_id"]),
                            member.get("normalized_url"),
                            member.get("normalized_title"),
                            member.get("body_fingerprint"),
                            canonical_json(member.get("entities") or []),
                            member.get("event_type"),
                            member.get("pub_time"),
                            SCHEMA_VERSION,
                            mraw,
                            fetched_text,
                        ),
                    )
        self.apply_limits(fetched)

    def list_clusters(self, *, as_of_cst: str | None = None) -> list[dict[str, Any]]:
        params: list[Any] = []
        clause = ""
        if as_of_cst:
            clause = " WHERE fetched_at_cst <= ?"
            params.append(fmt_cst(parse_cst(as_of_cst)))
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM clusters" + clause + " ORDER BY first_pub_time ASC, cluster_id ASC",
                params,
            ).fetchall()
            member_rows = self._conn.execute(
                "SELECT * FROM cluster_members ORDER BY source ASC, source_record_id ASC"
            ).fetchall()
        members_by_cluster: dict[str, list[dict[str, Any]]] = {}
        for row in member_rows:
            members_by_cluster.setdefault(row["cluster_id"], []).append(
                {
                    "source": row["source"],
                    "source_record_id": row["source_record_id"],
                    "record_key": f"{row['source']}:{row['source_record_id']}",
                    "cluster_id": row["cluster_id"],
                    "normalized_url": row["normalized_url"],
                    "normalized_title": row["normalized_title"],
                    "body_fingerprint": row["body_fingerprint"],
                    "entities": json.loads(row["entities_json"] or "[]"),
                    "event_type": row["event_type"],
                    "pub_time": row["pub_time"],
                }
            )
        out: list[dict[str, Any]] = []
        for row in rows:
            canonical = json.loads(row["canonical_json"])
            out.append(
                {
                    "cluster_id": row["cluster_id"],
                    "first_pub_time": row["first_pub_time"],
                    "last_pub_time": row["last_pub_time"],
                    "member_count": int(row["member_count"]),
                    "members": json.loads(row["members_json"] or "[]"),
                    "member_records": members_by_cluster.get(row["cluster_id"], []),
                    "canonical_json": row["canonical_json"],
                    "canonical": canonical,
                    "source": row["source"],
                    "fetched_at_cst": row["fetched_at_cst"],
                    "last_success_at": row["last_success_at"],
                }
            )
        return out

    def cluster_mapping(self) -> dict[str, str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT source, source_record_id, cluster_id FROM cluster_members"
                " ORDER BY source ASC, source_record_id ASC"
            ).fetchall()
        return {
            f"{row['source']}:{row['source_record_id']}": row["cluster_id"] for row in rows
        }

    # ------------------------------------------------------------------
    # 配额 / 时间窗 / 熔断 / 审计 / 源状态
    # ------------------------------------------------------------------
    def daily_used(self, day_cst: str, scope_kind: str, scope_key: str) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT used FROM quota_daily WHERE day_cst=? AND scope_kind=? AND scope_key=?",
                (day_cst, scope_kind, scope_key),
            ).fetchone()
        return int(row[0]) if row else 0

    def consume_quota(
        self,
        day_cst: str,
        scopes: list[tuple[str, str, int]],
        *,
        now: datetime | None = None,
    ) -> tuple[bool, dict[str, Any]]:
        """原子检查并自增所有 scope；任一超限则全部不增。"""
        current = now.astimezone(CN_TZ) if now else self._now()
        now_text = fmt_cst(current)
        with self._tx():
            used: dict[tuple[str, str], int] = {}
            for kind, key, limit in scopes:
                row = self._conn.execute(
                    "SELECT used FROM quota_daily WHERE day_cst=? AND scope_kind=?"
                    " AND scope_key=?",
                    (day_cst, kind, key),
                ).fetchone()
                cur = int(row[0]) if row else 0
                used[(kind, key)] = cur
                if cur + 1 > int(limit):
                    return False, {
                        "scope_kind": kind,
                        "scope_key": key,
                        "used": cur,
                        "limit": int(limit),
                        "day_cst": day_cst,
                    }
            for kind, key, _limit in scopes:
                new_val = used[(kind, key)] + 1
                raw = content_hash(
                    {
                        "day": day_cst,
                        "kind": kind,
                        "key": key,
                        "used": new_val,
                    }
                )
                self._conn.execute(
                    "INSERT INTO quota_daily(day_cst, scope_kind, scope_key, used,"
                    " schema_version, raw_hash, fetched_at_cst) VALUES (?,?,?,1,?,?,?)"
                    " ON CONFLICT(day_cst, scope_kind, scope_key) DO UPDATE SET"
                    " used=quota_daily.used + 1, schema_version=excluded.schema_version,"
                    " raw_hash=excluded.raw_hash, fetched_at_cst=excluded.fetched_at_cst",
                    (day_cst, kind, key, SCHEMA_VERSION, raw, now_text),
                )
            return True, {
                "scopes": [
                    {"scope_kind": k, "scope_key": key, "used": used[(k, key)] + 1, "limit": lim}
                    for k, key, lim in scopes
                ]
            }

    def quota_used_by_day(self, day_cst: str) -> dict[str, dict[str, int]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT scope_kind, scope_key, used FROM quota_daily WHERE day_cst=?",
                (day_cst,),
            ).fetchall()
        out: dict[str, dict[str, int]] = {}
        for row in rows:
            out.setdefault(row["scope_kind"], {})[row["scope_key"]] = int(row["used"])
        return out

    def get_window_ts(self, window_key: str) -> float | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT last_call_ts FROM quota_windows WHERE window_key=?", (window_key,)
            ).fetchone()
        return float(row[0]) if row else None

    def set_window_ts(self, window_key: str, ts: float, when: datetime) -> None:
        when_text = fmt_cst(when)
        raw = content_hash({"window": window_key, "ts": ts})
        with self._tx():
            self._conn.execute(
                "INSERT INTO quota_windows(window_key, last_call_ts, last_call_cst,"
                " schema_version, raw_hash, fetched_at_cst) VALUES (?,?,?,?,?,?)"
                " ON CONFLICT(window_key) DO UPDATE SET"
                " last_call_ts=excluded.last_call_ts,"
                " last_call_cst=excluded.last_call_cst,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (window_key, float(ts), when_text, SCHEMA_VERSION, raw, when_text),
            )

    def get_circuit(self, source: str = "jin10_mcp", now: datetime | None = None) -> dict[str, Any]:
        current = now.astimezone(CN_TZ) if now else self._now()
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM circuit_state WHERE source=?", (source,)
            ).fetchone()
        return self._circuit_state_from_row(source, row, current)

    def _circuit_state_from_row(
        self, source: str, row: sqlite3.Row | None, current: datetime
    ) -> dict[str, Any]:
        if row is None:
            return {
                "source": source,
                "consecutive_failures": 0,
                "level": 0,
                "open_until": None,
                "next_retry_at": None,
                "last_error": None,
                "is_open": False,
                "retry_after_seconds": 0,
            }
        open_until = row["open_until"]
        now_ts = current.timestamp()
        is_open = open_until is not None and now_ts < float(open_until)
        return {
            "source": source,
            "consecutive_failures": int(row["consecutive_failures"]),
            "level": int(row["level"]),
            "open_until": open_until,
            "next_retry_at": row["next_retry_at"],
            "last_error": row["last_error"],
            "is_open": is_open,
            "retry_after_seconds": (
                max(0, round(float(open_until) - now_ts)) if is_open else 0
            ),
            "updated_at": row["updated_at"],
        }

    def _save_circuit(
        self,
        source: str,
        *,
        consecutive_failures: int,
        level: int,
        open_until: float | None,
        next_retry_at: str | None,
        last_error: str | None,
        when: datetime,
    ) -> dict[str, Any]:
        when_text = fmt_cst(when)
        raw = content_hash(
            {
                "source": source,
                "consecutive_failures": consecutive_failures,
                "level": level,
                "open_until": open_until,
                "next_retry_at": next_retry_at,
                "last_error": last_error,
            }
        )
        self._conn.execute(
            "INSERT INTO circuit_state(source, consecutive_failures, level, open_until,"
            " next_retry_at, last_error, updated_at, schema_version, raw_hash, fetched_at_cst)"
            " VALUES (?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(source) DO UPDATE SET"
            " consecutive_failures=excluded.consecutive_failures, level=excluded.level,"
            " open_until=excluded.open_until, next_retry_at=excluded.next_retry_at,"
            " last_error=excluded.last_error, updated_at=excluded.updated_at,"
            " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
            " fetched_at_cst=excluded.fetched_at_cst",
            (
                source,
                int(consecutive_failures),
                int(level),
                open_until,
                next_retry_at,
                last_error,
                when_text,
                SCHEMA_VERSION,
                raw,
                when_text,
            ),
        )
        row = self._conn.execute(
            "SELECT * FROM circuit_state WHERE source=?", (source,)
        ).fetchone()
        return self._circuit_state_from_row(source, row, when)

    def record_circuit_success(
        self, source: str = "jin10_mcp", now: datetime | None = None
    ) -> dict[str, Any]:
        when = now.astimezone(CN_TZ) if now else self._now()
        with self._tx():
            return self._save_circuit(
                source,
                consecutive_failures=0,
                level=0,
                open_until=None,
                next_retry_at=None,
                last_error=None,
                when=when,
            )

    def record_circuit_failure(
        self,
        source: str = "jin10_mcp",
        *,
        now: datetime | None = None,
        reason: str = "",
        immediate_open: bool = False,
        backoffs: tuple[int, ...] = (60, 300, 900, 1800),
    ) -> dict[str, Any]:
        when = now.astimezone(CN_TZ) if now else self._now()
        now_ts = when.timestamp()
        with self._tx():
            row = self._conn.execute(
                "SELECT * FROM circuit_state WHERE source=?", (source,)
            ).fetchone()
            state = self._circuit_state_from_row(source, row, when)
            prev_level = int(state.get("level") or 0)
            prev_open = state.get("open_until")
            probing = prev_level > 0 and prev_open is not None and now_ts >= float(prev_open)
            failures = int(state.get("consecutive_failures") or 0) + 1
            trip = immediate_open or probing or failures >= 3
            if trip:
                if prev_level <= 0:
                    new_level = 1
                elif probing or immediate_open:
                    new_level = min(prev_level + 1, len(backoffs))
                else:
                    new_level = prev_level
                backoff = int(backoffs[new_level - 1])
                open_until = now_ts + backoff
                next_retry_at = fmt_cst(when + timedelta(seconds=backoff))
                failures = 0
            else:
                new_level = prev_level
                open_until = prev_open
                next_retry_at = state.get("next_retry_at")
            return self._save_circuit(
                source,
                consecutive_failures=failures,
                level=new_level,
                open_until=open_until,
                next_retry_at=next_retry_at,
                last_error=(reason or "")[:240],
                when=when,
            )

    def record_audit(
        self,
        *,
        method: str,
        tool: str | None,
        session_id: str | None,
        request_ts: str,
        response_ts: str | None,
        params_hash: str,
        params_summary: str,
        http_status: int | None,
        cursor_or_version: str | None,
        normalized_hash: str | None,
        freshness_status: str,
        outcome: str,
        error_code: str | None,
        fetched_at: datetime | None = None,
    ) -> int:
        fetched = fetched_at.astimezone(CN_TZ) if fetched_at else self._now()
        fetched_text = fmt_cst(fetched)
        raw = content_hash(
            {
                "request_ts": request_ts,
                "response_ts": response_ts,
                "method": method,
                "tool": tool,
                "http_status": http_status,
                "cursor_or_version": cursor_or_version,
                "normalized_hash": normalized_hash,
                "freshness_status": freshness_status,
                "outcome": outcome,
                "error_code": error_code,
            }
        )
        with self._tx():
            cur = self._conn.execute(
                "INSERT INTO request_audit(request_ts, response_ts, method, tool, session_id,"
                " params_hash, params_summary, http_status, cursor_or_version, normalized_hash,"
                " freshness_status, outcome, error_code, schema_version, raw_hash,"
                " fetched_at_cst) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    request_ts,
                    response_ts,
                    method,
                    tool,
                    session_id,
                    params_hash,
                    (params_summary or "")[:500],
                    http_status,
                    cursor_or_version,
                    normalized_hash,
                    freshness_status,
                    outcome,
                    error_code,
                    SCHEMA_VERSION,
                    raw,
                    fetched_text,
                ),
            )
            audit_id = int(cur.lastrowid)
        self.apply_limits(fetched)
        return audit_id

    def list_audit(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM request_audit ORDER BY audit_id DESC LIMIT ?", (int(limit),)
            ).fetchall()
        return [dict(row) for row in rows]

    def touch_source_success(
        self,
        source: str,
        *,
        now: datetime | None = None,
        cursor: str | None = None,
    ) -> None:
        when = now.astimezone(CN_TZ) if now else self._now()
        when_text = fmt_cst(when)
        with self._tx():
            existing = self._conn.execute(
                "SELECT last_cursor FROM source_state WHERE source=?", (source,)
            ).fetchone()
            last_cursor = cursor if cursor is not None else (
                existing["last_cursor"] if existing else None
            )
            raw = content_hash(
                {"source": source, "last_success_at": when_text, "cursor": last_cursor}
            )
            self._conn.execute(
                "INSERT INTO source_state(source, last_success_at, last_error, last_error_at,"
                " last_cursor, schema_version, raw_hash, fetched_at_cst)"
                " VALUES (?,?,?,?,?,?,?,?)"
                " ON CONFLICT(source) DO UPDATE SET"
                " last_success_at=excluded.last_success_at, last_error=NULL,"
                " last_error_at=NULL, last_cursor=excluded.last_cursor,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (
                    source,
                    when_text,
                    None,
                    None,
                    last_cursor,
                    SCHEMA_VERSION,
                    raw,
                    when_text,
                ),
            )

    def touch_source_error(
        self,
        source: str,
        *,
        now: datetime | None = None,
        reason: str = "",
    ) -> None:
        when = now.astimezone(CN_TZ) if now else self._now()
        when_text = fmt_cst(when)
        with self._tx():
            existing = self._conn.execute(
                "SELECT last_success_at, last_cursor FROM source_state WHERE source=?",
                (source,),
            ).fetchone()
            last_success = existing["last_success_at"] if existing else None
            last_cursor = existing["last_cursor"] if existing else None
            raw = content_hash(
                {"source": source, "last_error": reason[:240], "at": when_text}
            )
            self._conn.execute(
                "INSERT INTO source_state(source, last_success_at, last_error, last_error_at,"
                " last_cursor, schema_version, raw_hash, fetched_at_cst)"
                " VALUES (?,?,?,?,?,?,?,?)"
                " ON CONFLICT(source) DO UPDATE SET"
                " last_error=excluded.last_error, last_error_at=excluded.last_error_at,"
                " schema_version=excluded.schema_version, raw_hash=excluded.raw_hash,"
                " fetched_at_cst=excluded.fetched_at_cst",
                (
                    source,
                    last_success,
                    (reason or "")[:240],
                    when_text,
                    last_cursor,
                    SCHEMA_VERSION,
                    raw,
                    when_text,
                ),
            )

    def get_source_state(self, source: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM source_state WHERE source=?", (source,)
            ).fetchone()
        if row is None:
            return None
        return {
            "source": row["source"],
            "last_success_at": row["last_success_at"],
            "last_error": row["last_error"],
            "last_error_at": row["last_error_at"],
            "last_cursor": row["last_cursor"],
        }

    # ------------------------------------------------------------------
    # 健康 / 统计
    # ------------------------------------------------------------------
    def table_stats(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        with self._lock:
            for table in TABLES:
                limit = self.table_limits.get(table, {})
                rows = int(self._conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
                byte_expr = limit.get("byte_expr") or "0"
                try:
                    size = int(
                        self._conn.execute(
                            f"SELECT COALESCE(SUM({byte_expr}), 0) FROM {table}"
                        ).fetchone()[0]
                    )
                except sqlite3.Error:
                    size = 0
                ev = self._conn.execute(
                    "SELECT evicted_count FROM eviction_stats WHERE table_name=?", (table,)
                ).fetchone()
                out[table] = {
                    "rows": rows,
                    "bytes": size,
                    "max_rows": limit.get("max_rows"),
                    "max_bytes": limit.get("max_bytes"),
                    "ttl_seconds": limit.get("ttl_seconds"),
                    "evicted_count": int(ev[0]) if ev else 0,
                }
        return out

    def evicted_count(self) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COALESCE(SUM(evicted_count), 0) FROM eviction_stats"
            ).fetchone()
        return int(row[0] or 0)

    def evicted_by_table(self) -> dict[str, int]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT table_name, evicted_count FROM eviction_stats ORDER BY table_name ASC"
            ).fetchall()
        return {row["table_name"]: int(row["evicted_count"]) for row in rows}

    def health(self, *, now: datetime | None = None) -> dict[str, Any]:
        current = now.astimezone(CN_TZ) if now else self._now()
        stats = self.table_stats()
        return {
            "db_path": str(self.path),
            "schema_version": SCHEMA_VERSION,
            "checked_at_cst": fmt_cst(current),
            "tables": stats,
            "evicted_count": self.evicted_count(),
            "evicted_by_table": self.evicted_by_table(),
        }
