"""EventAttributionStore 强校验写入器与防篡改完整性验真（主仓阶段 2B-1，纯 stdlib）。

安全边界：SQLite 触发器是第一道防线，库外锚点 + 适配器/HTTP 前置 verify_integrity 是最终信任锚。
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from collections.abc import Mapping
from contextlib import contextmanager
from pathlib import Path

from .schema import (
    AGENT_STATUSES,
    ALL_REASON_CODES,
    ATTRIBUTION_STATUSES,
    BUDGET_BASE_FIELDS,
    BUDGET_COLUMNS,
    BUDGET_JSON_DICT_FIELDS,
    BUDGET_JSON_LIST_FIELDS,
    DISAMBIGUATION_STATUSES,
    ENTITY_TYPES,
    EVENT_COLUMNS,
    EVENT_STATUSES,
    EXCHANGES,
    EXCLUSION_COLUMNS,
    EXCLUSION_STATUSES,
    FALLBACK_REASONS,
    GENESIS_HASH,
    LINK_COLUMNS,
    MATCH_TYPES,
    PIT_STATUSES,
    RAW_HASH_FIELDS,
    REASON_TO_GROUP,
    RELATION_CONFIDENCES,
    RELATION_KINDS,
    SCHEMA_VERSION,
    SOURCE_TIERS,
    STOCK_EXCHANGES,
    TZ_NAME,
    EventIntegrityError,
    canonical_iso,
    canonical_json_bytes,
    compute_pit_window,
    connect_db,
    init_schema,
    parse_iso8601_tz,
    parse_ymd,
    validate_json_list_of_strings,
)

SYMBOL_6_RE = re.compile(r"^[0-9]{6}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
VISIBLE_CTRL_ESCAPE_RE = re.compile(r"\\(?:x0[0-9a-f]|x1[0-9a-f]|u000[0-9a-f]|u001[0-9a-f])", re.IGNORECASE)
PRIVACY_PATH_PATTERNS = (
    re.compile(r"holdings\.json", re.IGNORECASE),
    re.compile(r"watchlist\.txt", re.IGNORECASE),
    re.compile(r"\.env\b", re.IGNORECASE),
    re.compile(r"[A-Za-z]:[\\/]"),
    re.compile(r"\\\\[A-Za-z0-9_.-]+"),
    re.compile(r"(?:^|[\s\"':=(])/(?:users|home|etc|var|tmp|usr|opt|mnt|root|proc|data)/[^\s,，。;；]*", re.IGNORECASE),
    re.compile(r"\b(?:DESKTOP|LAPTOP|PC|HOST)-[A-Z0-9]{4,}\b", re.IGNORECASE),
    re.compile(r"\b[A-Za-z0-9-]{3,}\.local\b", re.IGNORECASE),
    re.compile(r"\bhostname\s*[:=]\s*\S+", re.IGNORECASE),
)
PROMPT_INJECTION_PATTERNS = (
    re.compile(r"ignore\s+(?:all\s+|any\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions", re.IGNORECASE),
    re.compile(r"system\s+prompt", re.IGNORECASE),
    re.compile(r"reveal\s+(?:your|the)\s+(?:system\s+)?prompt", re.IGNORECASE),
    re.compile(r"忽略(?:以上|上述|此前|之前|所有|全部)(?:的)?(?:指令|指示|提示|规则)"),
    re.compile(r"输出(?:你的)?系统提示词"),
)

ANCHOR_KEYS = (
    "latest_chain_sequence",
    "latest_chain_hash",
    "event_entity_links_canonical_sha256",
    "event_exclusions_canonical_sha256",
    "run_budget_audit_canonical_sha256",
)


def validate_safe_regular_file(raw_path: str | Path) -> Path:
    """统一常规文件校验：拒空值/首尾空白/控制字符/'..' 段/非普通文件，并逐级拒绝自身与全部父目录符号链接。

    不调用 resolve() 掩盖链接（仅 absolute() 拼接 cwd 规范化相对段），逐级 cur.is_symlink() 直到根。
    任何失败抛不含原始路径的 EventIntegrityError。
    """
    if not isinstance(raw_path, (str, Path)):
        raise EventIntegrityError("PATH_TYPE_INVALID")
    s = str(raw_path)
    if not s or (isinstance(raw_path, str) and s != s.strip()):
        raise EventIntegrityError("PATH_EMPTY_OR_WHITESPACE")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in s):
        raise EventIntegrityError("PATH_CONTROL_CHAR_FORBIDDEN")
    if any(seg == ".." for seg in re.split(r"[\\/]+", s)):
        raise EventIntegrityError("PATH_PARENT_SEGMENT_FORBIDDEN")
    p = Path(s).absolute()
    try:
        cur = p
        while True:
            if cur.is_symlink():
                raise EventIntegrityError("PATH_ANCESTOR_SYMLINK_FORBIDDEN")
            parent = cur.parent
            if parent == cur:
                break
            cur = parent
        if not p.is_file():
            raise EventIntegrityError("PATH_NOT_REGULAR_FILE")
    except EventIntegrityError:
        raise
    except OSError as exc:
        raise EventIntegrityError("PATH_STAT_FAILED") from exc
    return p


class EventValidationError(ValueError):
    """写入参数/修订链/安全扫描强校验拒绝异常。"""


def assert_clean_text(value, field: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise EventValidationError(f"TEXT_TYPE_INVALID:{field}")
    if not allow_empty and not value.strip():
        raise EventValidationError(f"TEXT_EMPTY:{field}")
    if "\x00" in value or CONTROL_CHAR_RE.search(value) or VISIBLE_CTRL_ESCAPE_RE.search(value):
        raise EventValidationError(f"CONTROL_CHAR_FORBIDDEN:{field}")
    for pat in PRIVACY_PATH_PATTERNS:
        if pat.search(value):
            raise EventValidationError(f"PRIVACY_OR_PATH_FORBIDDEN:{field}")
    for pat in PROMPT_INJECTION_PATTERNS:
        if pat.search(value):
            raise EventValidationError(f"PROMPT_INJECTION_FORBIDDEN:{field}")
    return value


def compute_raw_hash(fields: Mapping) -> str:
    payload = {k: fields[k] for k in RAW_HASH_FIELDS}
    return hashlib.sha256(canonical_json_bytes(payload)).hexdigest()


def compute_chain_hash(chain_sequence: int, prev_chain_hash: str, raw_hash: str) -> str:
    return hashlib.sha256(f"{chain_sequence}|{prev_chain_hash}|{raw_hash}".encode()).hexdigest()


def compute_audit_row_hash(audit_row: Mapping) -> str:
    payload = {}
    for k in BUDGET_BASE_FIELDS:
        payload[k] = bool(audit_row[k]) if k == "fallback_to_v22a" else (False if k == "tier0_holdings_included" else audit_row[k])
    return hashlib.sha256(canonical_json_bytes(payload)).hexdigest()


def build_budget_audit(**overrides) -> dict:
    base = {
        "run_id": "run_synthetic_default",
        "contract_version": "pro-lite-v2.2.1-event-attribution-schema-v1",
        "started_at": "2026-12-28T17:00:00+08:00",
        "finished_at": "2026-12-28T17:00:01+08:00",
        "decision_cutoff": "2026-12-28T18:00:00+08:00",
        "window_start": "2026-12-24T00:00:00+08:00",
        "window_end": "2026-12-28T18:00:00+08:00",
        "enabled_sources_json": ["cninfo_announcement"],
        "source_result_status_json": {"cninfo_announcement": "ok"},
        "total_requests_used": 0,
        "per_source_requests_json": {"cninfo_announcement": 0},
        "network_attempts": 0,
        "retry_count": 0,
        "redirect_count": 0,
        "cache_hit_count": 0,
        "response_bytes_total": 0,
        "wall_time_ms": 100,
        "pit_rejected_count": 0,
        "dedupe_rejected_count": 0,
        "ambiguous_entity_count": 0,
        "schema_rejected_count": 0,
        "quarantined_counts_json": {"quarantined_future": 0, "quarantined_stale": 0, "quarantined_invalid_ts": 0},
        "fallback_to_v22a": False,
        "fallback_reason": None,
        "agent_status": "disabled",
        "tier0_holdings_included": False,
        "input_snapshot_hash": "0" * 64,
        "output_db_hash": "0" * 64,
    }
    base.update(overrides)
    return base


def make_evidence_json(refs) -> str:
    return validate_json_list_of_strings(refs, "evidence_refs_json")


def compute_external_anchors(conn: sqlite3.Connection) -> dict:
    """计算库外链头与关联/排除规范摘要锚点（固定排序规范 JSON 哈希）。"""
    head = conn.execute("SELECT chain_sequence, chain_hash FROM event_records ORDER BY chain_sequence DESC LIMIT 1").fetchone()
    links = [dict(r) for r in conn.execute("SELECT * FROM event_entity_links ORDER BY event_id ASC, link_id ASC").fetchall()]
    excls = [dict(r) for r in conn.execute("SELECT * FROM event_exclusions ORDER BY created_at ASC, exclusion_id ASC").fetchall()]
    audits = [dict(r) for r in conn.execute("SELECT * FROM run_budget_audit ORDER BY run_id ASC").fetchall()]
    return {
        "latest_chain_sequence": int(head[0]) if head else 0,
        "latest_chain_hash": head[1] if head else GENESIS_HASH,
        "event_entity_links_canonical_sha256": hashlib.sha256(canonical_json_bytes(links)).hexdigest(),
        "event_exclusions_canonical_sha256": hashlib.sha256(canonical_json_bytes(excls)).hexdigest(),
        "run_budget_audit_canonical_sha256": hashlib.sha256(canonical_json_bytes(audits)).hexdigest(),
    }


def _validate_anchor_payload(anchors: Mapping) -> dict:
    if not isinstance(anchors, Mapping):
        raise EventIntegrityError("ANCHORS_NOT_MAPPING")
    norm = dict(anchors)
    aliases = {
        "latest_chain_sequence": ("chain_sequence",),
        "latest_chain_hash": ("chain_hash",),
        "event_entity_links_canonical_sha256": ("links_sha", "links_sha256"),
        "event_exclusions_canonical_sha256": ("exclusions_sha", "exclusions_sha256"),
        "run_budget_audit_canonical_sha256": ("audit_sha", "audit_sha256", "run_budget_audit_sha256"),
    }
    for canon, alts in aliases.items():
        if canon not in norm:
            for alt in alts:
                if alt in norm:
                    norm[canon] = norm[alt]
                    break
        else:
            for alt in alts:
                if alt in norm and norm[alt] != norm[canon]:
                    raise EventIntegrityError("ANCHORS_CONFLICTING_CANONICAL_AND_ALIAS")
    if any(k not in norm for k in ANCHOR_KEYS):
        raise EventIntegrityError("ANCHORS_MISSING_REQUIRED_KEYS")
    seq = norm["latest_chain_sequence"]
    if type(seq) is not int or seq < 0:
        raise EventIntegrityError("ANCHORS_SEQUENCE_INVALID")
    for k in ANCHOR_KEYS[1:]:
        v = norm[k]
        if not isinstance(v, str) or not HEX64_RE.fullmatch(v):
            raise EventIntegrityError("ANCHORS_HASH_FORMAT_INVALID")
    return {k: norm[k] for k in ANCHOR_KEYS}


def load_external_anchors(anchors_path) -> dict:
    """强制读取库外锚点文件；任何路径/类型/JSON/键值问题均抛 EventIntegrityError。"""
    if not isinstance(anchors_path, (str, Path)) or (isinstance(anchors_path, str) and not anchors_path):
        raise EventIntegrityError("ANCHORS_NOT_CONFIGURED")
    try:
        p = validate_safe_regular_file(anchors_path)
        raw = p.read_bytes()
        data = json.loads(raw.decode("utf-8"), parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
    except EventIntegrityError:
        raise
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise EventIntegrityError("ANCHORS_FILE_READ_OR_JSON_FAILED") from exc
    return _validate_anchor_payload(data)


def write_external_anchors_file(conn: sqlite3.Connection, anchors_path) -> dict:
    anchors = compute_external_anchors(conn)
    Path(anchors_path).write_bytes(
        (json.dumps(anchors, sort_keys=True, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    )
    return anchors


def _verify_chain_conn(conn: sqlite3.Connection) -> bool:
    rows = conn.execute("SELECT * FROM event_records ORDER BY chain_sequence ASC").fetchall()
    prev_hash = GENESIS_HASH
    expected_seq = 1
    for r in rows:
        d = dict(r)
        if d["chain_sequence"] != expected_seq or d["prev_chain_hash"] != prev_hash:
            return False
        if compute_raw_hash(d) != d["raw_hash"]:
            return False
        if compute_chain_hash(d["chain_sequence"], prev_hash, d["raw_hash"]) != d["chain_hash"]:
            return False
        prev_hash = d["chain_hash"]
        expected_seq += 1
    return True


def _verify_audit_conn(conn: sqlite3.Connection) -> bool:
    for r in conn.execute("SELECT * FROM run_budget_audit").fetchall():
        d = dict(r)
        if d["tier0_holdings_included"] != 0 or d["fallback_to_v22a"] not in (0, 1):
            return False
        if compute_audit_row_hash(d) != d["audit_row_hash"]:
            return False
    return True


def verify_integrity(
    conn: sqlite3.Connection,
    external_anchors: Mapping,
    *,
    raise_on_error: bool = True,
) -> bool:
    """库外锚点（5 键）最终验真守卫：成功返回 True。

    失败时默认抛 EventIntegrityError（适配器与 HTTP 直接 fail-closed）；传 raise_on_error=False 则返回 False。
    """
    try:
        norm = _validate_anchor_payload(external_anchors)
        if not _verify_chain_conn(conn):
            raise EventIntegrityError("CHAIN_INTEGRITY_FAILED")
        if not _verify_audit_conn(conn):
            raise EventIntegrityError("AUDIT_HASH_INTEGRITY_FAILED")
        cur = compute_external_anchors(conn)
        if cur != norm:
            raise EventIntegrityError("EXTERNAL_ANCHORS_MISMATCH")
        return True
    except (EventIntegrityError, sqlite3.Error, ValueError, TypeError, KeyError, OSError) as exc:
        if not raise_on_error:
            return False
        if isinstance(exc, EventIntegrityError):
            raise
        raise EventIntegrityError("INTEGRITY_CHECK_EXECUTION_FAILED") from exc


class EventAttributionStore:
    """强校验写入器（append-only 历史）与只读验真辅助。"""

    def __init__(self, db_path, *, readonly: bool = False, trading_day_stepper=None, anchors_path=None):
        self.db_path = str(Path(db_path).resolve())
        self.anchors_path = anchors_path
        self.readonly = readonly
        self.trading_day_stepper = trading_day_stepper
        self.conn = connect_db(self.db_path, readonly=readonly)
        self._closed = False
        if not readonly:
            init_schema(self.conn)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False

    def close(self) -> None:
        if not self._closed:
            self.conn.close()
            self._closed = True

    @contextmanager
    def _transaction(self):
        depth = getattr(self, "_tx_depth", 0)
        self._tx_depth = depth + 1
        try:
            yield
        except BaseException:
            if depth == 0:
                self.conn.rollback()
            raise
        else:
            if depth == 0:
                self.conn.commit()
        finally:
            self._tx_depth = depth

    @staticmethod
    def _enum(value, allowed, field: str) -> str:
        if not isinstance(value, str) or value not in allowed:
            raise EventValidationError(f"ENUM_INVALID:{field}={value!r}")
        return value

    def insert_event(self, record: Mapping) -> dict:
        with self._transaction():
            return self._insert_event_one(record)

    def insert_events(self, records: list[Mapping]) -> list[dict]:
        if not isinstance(records, list) or not records:
            raise EventValidationError("BATCH_EMPTY_OR_INVALID")
        color: dict[str, int] = {}
        edges = {r.get("event_id"): r.get("supersedes_event_id") for r in records}

        def visit(node: str) -> None:
            color[node] = 1
            nxt = edges.get(node)
            if nxt is not None:
                if nxt == node or color.get(nxt, 0) == 1:
                    raise EventValidationError("REVISION_CYCLE_FORBIDDEN")
                if nxt in edges:
                    visit(nxt)
            color[node] = 2

        for eid in list(edges.keys()):
            if color.get(eid, 0) == 0 and eid is not None:
                visit(eid)
        with self._transaction():
            return [self._insert_event_one(r) for r in records]

    def _insert_event_one(self, record: Mapping) -> dict:
        if not isinstance(record, Mapping):
            raise EventValidationError("EVENT_RECORD_MUST_BE_MAPPING")
        try:
            event_id = assert_clean_text(record.get("event_id"), "event_id")
            root_event_id = assert_clean_text(record.get("root_event_id"), "root_event_id")
            source_id = assert_clean_text(record.get("source_id"), "source_id")
            if record.get("schema_version", SCHEMA_VERSION) != SCHEMA_VERSION:
                raise EventValidationError("SCHEMA_VERSION_MISMATCH")
            if record.get("timezone", TZ_NAME) != TZ_NAME:
                raise EventValidationError("TIMEZONE_NAME_INVALID")
            as_of = record["as_of"]
            parse_ymd(as_of, "as_of")
            decision_cutoff_dt = parse_iso8601_tz(record.get("decision_cutoff"), "decision_cutoff")
            decision_cutoff = canonical_iso(decision_cutoff_dt)
            window_start_dt, window_end_dt = compute_pit_window(as_of, self.trading_day_stepper)
            window_start = canonical_iso(window_start_dt)
            window_end = canonical_iso(window_end_dt)

            revision = record.get("revision")
            if type(revision) is not int or revision < 1:
                raise EventValidationError("REVISION_MUST_BE_INT_GE_1")
            supersedes = record.get("supersedes_event_id")
            if supersedes is not None:
                supersedes = assert_clean_text(supersedes, "supersedes_event_id")

            event_status = self._enum(record.get("event_status", "active"), EVENT_STATUSES, "event_status")
            if record.get("pit_status") is not None:
                self._enum(record["pit_status"], PIT_STATUSES, "pit_status")
            attribution_requested = self._enum(record.get("attribution_status", "unverified"), ATTRIBUTION_STATUSES, "attribution_status")
            source_tier = self._enum(record.get("source_tier"), SOURCE_TIERS, "source_tier")
            cross_source_count = record.get("cross_source_count")
            if type(cross_source_count) is not int or cross_source_count < 0:
                raise EventValidationError("CROSS_SOURCE_COUNT_INVALID")
            verbatim = assert_clean_text(record.get("verbatim_excerpt"), "verbatim_excerpt")

            pit_status = "in_window"
            published_dt = None
            captured_dt = None
            event_at_dt = None
            try:
                published_dt = parse_iso8601_tz(record.get("published_at"), "published_at")
                captured_dt = parse_iso8601_tz(record.get("captured_at"), "captured_at")
                published_at = canonical_iso(published_dt)
                captured_at = canonical_iso(captured_dt)
            except ValueError:
                pit_status = "quarantined_invalid_ts"
                published_at = window_end
                captured_at = decision_cutoff

            event_at_in = record.get("event_at")
            if event_at_in == "unknown":
                event_at = "unknown"
            else:
                try:
                    event_at_dt = parse_iso8601_tz(event_at_in, "event_at")
                    event_at = canonical_iso(event_at_dt)
                except ValueError:
                    event_at = "unknown"
                    if pit_status == "in_window":
                        pit_status = "quarantined_invalid_ts"

            if pit_status == "in_window":
                if (published_dt is not None and published_dt < window_start_dt) or (
                    event_at_dt is not None and event_at_dt < window_start_dt
                ):
                    pit_status = "quarantined_stale"
                elif (
                    (published_dt is not None and (published_dt > window_end_dt or published_dt > decision_cutoff_dt))
                    or (event_at_dt is not None and event_at_dt > window_end_dt)
                ):
                    pit_status = "quarantined_future"

            fingerprint = record.get("fingerprint")
            if fingerprint is None:
                fingerprint = hashlib.sha256(f"{source_id}|{published_at}|{verbatim}".encode()).hexdigest()
            fingerprint = assert_clean_text(fingerprint, "fingerprint")

            if event_status == "retracted" and attribution_requested == "verified":
                raise EventValidationError("MUTUAL_EXCLUSION_RETRACTED_VERIFIED")
            if pit_status == "in_window" and event_status == "quarantined":
                raise EventValidationError("IN_WINDOW_CANNOT_BE_QUARANTINED_STATUS")

            if self.conn.execute("SELECT 1 FROM event_records WHERE event_id = ?", (event_id,)).fetchone():
                raise EventValidationError("EVENT_ID_ALREADY_EXISTS")
            if supersedes == event_id:
                raise EventValidationError("SELF_SUPERSEDE_FORBIDDEN")
            prev = self.conn.execute(
                "SELECT event_id, revision, source_id, event_status FROM event_records "
                "WHERE root_event_id = ? ORDER BY revision DESC LIMIT 1",
                (root_event_id,),
            ).fetchone()
            if prev is None:
                if revision != 1 or supersedes is not None:
                    raise EventValidationError("REVISION_OUT_OF_ORDER_INITIAL_NOT_1")
            else:
                if prev["event_status"] == "retracted":
                    raise EventValidationError("RETRACTED_TERMINAL_ROOT_FORBIDDEN")
                if prev["source_id"] != source_id:
                    raise EventValidationError("CROSS_SOURCE_OVERWRITE_FORBIDDEN")
                if supersedes != prev["event_id"] or revision != prev["revision"] + 1:
                    raise EventValidationError("REVISION_CHAIN_DISCONTINUOUS_OR_INVERTED")

            if supersedes is not None and not self.conn.execute(
                "SELECT 1 FROM event_records WHERE event_id = ?", (supersedes,)
            ).fetchone():
                raise EventValidationError("SUPERSEDES_TARGET_NOT_FOUND")
            seen = {event_id}
            cursor = supersedes
            while cursor is not None:
                if cursor in seen:
                    raise EventValidationError("REVISION_CYCLE_FORBIDDEN")
                seen.add(cursor)
                row = self.conn.execute(
                    "SELECT supersedes_event_id, root_event_id, source_id FROM event_records WHERE event_id = ?",
                    (cursor,),
                ).fetchone()
                if row is None or row["root_event_id"] != root_event_id or row["source_id"] != source_id:
                    raise EventValidationError("CROSS_SOURCE_ANCESTOR_MISMATCH")
                cursor = row["supersedes_event_id"]

            quarantined = pit_status != "in_window"
            if quarantined:
                event_status = "quarantined"
                attribution_status = "quarantined"
            else:
                attribution_status = (
                    "unverified" if (cross_source_count <= 1 or event_at == "unknown") else attribution_requested
                )

            fields = {
                "event_id": event_id,
                "root_event_id": root_event_id,
                "revision": revision,
                "supersedes_event_id": supersedes,
                "schema_version": SCHEMA_VERSION,
                "source_id": source_id,
                "source_tier": source_tier,
                "cross_source_count": cross_source_count,
                "event_status": event_status,
                "pit_status": pit_status,
                "attribution_status": attribution_status,
                "event_at": event_at,
                "published_at": published_at,
                "captured_at": captured_at,
                "as_of": as_of,
                "decision_cutoff": decision_cutoff,
                "window_start": window_start,
                "window_end": window_end,
                "timezone": TZ_NAME,
                "fingerprint": fingerprint,
                "verbatim_excerpt": verbatim,
            }
            raw_hash = compute_raw_hash(fields)
            last = self.conn.execute(
                "SELECT chain_sequence, chain_hash FROM event_records ORDER BY chain_sequence DESC LIMIT 1"
            ).fetchone()
            seq = int(last["chain_sequence"]) + 1 if last else 1
            prev_hash = last["chain_hash"] if last else GENESIS_HASH
            chain_hash = compute_chain_hash(seq, prev_hash, raw_hash)
            fields.update({"raw_hash": raw_hash, "prev_chain_hash": prev_hash, "chain_sequence": seq, "chain_hash": chain_hash})
            ph = ",".join("?" for _ in EVENT_COLUMNS)
            self.conn.execute(
                f"INSERT INTO event_records ({','.join(EVENT_COLUMNS)}) VALUES ({ph})",
                tuple(fields[c] for c in EVENT_COLUMNS),
            )
            return {
                "event_id": event_id,
                "root_event_id": root_event_id,
                "revision": revision,
                "chain_sequence": seq,
                "prev_chain_hash": prev_hash,
                "chain_hash": chain_hash,
                "raw_hash": raw_hash,
                "pit_status": pit_status,
                "event_status": event_status,
                "attribution_status": attribution_status,
                "quarantined": quarantined,
            }
        except sqlite3.IntegrityError as exc:
            self.conn.rollback()
            raise EventValidationError(f"DB_CONSTRAINT_REJECTED:{exc}") from exc

    def insert_link(self, link: Mapping) -> dict:
        if not isinstance(link, Mapping):
            raise EventValidationError("LINK_MUST_BE_MAPPING")
        try:
            with self._transaction():
                link_id = assert_clean_text(link.get("link_id"), "link_id")
                event_id = assert_clean_text(link.get("event_id"), "event_id")
                entity_type = self._enum(link.get("entity_type"), ENTITY_TYPES, "entity_type")
                exchange = self._enum(link.get("exchange", "GLOBAL" if entity_type != "stock" else None), EXCHANGES, "exchange")
                symbol = link.get("symbol")
                canonical_entity_id = assert_clean_text(link.get("canonical_entity_id"), "canonical_entity_id")
                taxonomy_version = assert_clean_text(link.get("taxonomy_version"), "taxonomy_version")
                valid_from = link.get("valid_from")
                parse_ymd(valid_from, "valid_from")
                effective_date = link.get("effective_date", valid_from)
                parse_ymd(effective_date, "effective_date")
                valid_to = link.get("valid_to")
                if valid_to is not None:
                    parse_ymd(valid_to, "valid_to")
                    if valid_to < valid_from:
                        raise EventValidationError("LINK_VALID_TO_BEFORE_VALID_FROM")
                if entity_type == "stock":
                    if exchange not in STOCK_EXCHANGES or not isinstance(symbol, str) or not SYMBOL_6_RE.match(symbol):
                        raise EventValidationError("STOCK_ENTITY_EXCHANGE_SYMBOL_INVALID")
                elif symbol is not None:
                    symbol = assert_clean_text(symbol, "symbol")

                link_revision = link.get("link_revision", 1)
                if type(link_revision) is not int or link_revision < 1:
                    raise EventValidationError("LINK_REVISION_INVALID")
                link_source = assert_clean_text(link.get("link_source"), "link_source")
                relation_kind = self._enum(link.get("relation_kind"), RELATION_KINDS, "relation_kind")
                relation_confidence = self._enum(link.get("relation_confidence"), RELATION_CONFIDENCES, "relation_confidence")
                disambiguation_status = self._enum(link.get("disambiguation_status"), DISAMBIGUATION_STATUSES, "disambiguation_status")
                ambiguous_reason = link.get("ambiguous_reason")
                if disambiguation_status == "ambiguous" or ambiguous_reason is not None:
                    ambiguous_reason = assert_clean_text(ambiguous_reason, "ambiguous_reason")
                match_type = self._enum(link.get("match_type"), MATCH_TYPES, "match_type")
                evidence_refs_json = make_evidence_json(link.get("evidence_refs_json"))
                assert_clean_text(evidence_refs_json, "evidence_refs_json")

                parent = self.conn.execute("SELECT decision_cutoff FROM event_records WHERE event_id = ?", (event_id,)).fetchone()
                if parent is None:
                    raise EventValidationError("LINK_PARENT_EVENT_NOT_FOUND")
                decision_cutoff = canonical_iso(parse_iso8601_tz(link.get("decision_cutoff", parent["decision_cutoff"]), "link.decision_cutoff"))
                row = {
                    "link_id": link_id,
                    "event_id": event_id,
                    "entity_type": entity_type,
                    "exchange": exchange,
                    "symbol": symbol,
                    "canonical_entity_id": canonical_entity_id,
                    "taxonomy_version": taxonomy_version,
                    "effective_date": effective_date,
                    "valid_from": valid_from,
                    "valid_to": valid_to,
                    "link_revision": link_revision,
                    "link_source": link_source,
                    "decision_cutoff": decision_cutoff,
                    "relation_kind": relation_kind,
                    "relation_confidence": relation_confidence,
                    "disambiguation_status": disambiguation_status,
                    "ambiguous_reason": ambiguous_reason,
                    "match_type": match_type,
                    "evidence_refs_json": evidence_refs_json,
                }
                ph = ",".join("?" for _ in LINK_COLUMNS)
                self.conn.execute(
                    f"INSERT INTO event_entity_links ({','.join(LINK_COLUMNS)}) VALUES ({ph})",
                    tuple(row[c] for c in LINK_COLUMNS),
                )
                return row
        except sqlite3.IntegrityError as exc:
            self.conn.rollback()
            raise EventValidationError(f"LINK_DB_CONSTRAINT_REJECTED:{exc}") from exc

    def insert_exclusion(self, exclusion: Mapping) -> dict:
        if not isinstance(exclusion, Mapping):
            raise EventValidationError("EXCLUSION_MUST_BE_MAPPING")
        try:
            with self._transaction():
                exclusion_id = assert_clean_text(exclusion.get("exclusion_id"), "exclusion_id")
                event_id = exclusion.get("event_id")
                if event_id is not None:
                    event_id = assert_clean_text(event_id, "event_id")
                    if not self.conn.execute("SELECT 1 FROM event_records WHERE event_id = ?", (event_id,)).fetchone():
                        raise EventValidationError("EXCLUSION_EVENT_NOT_FOUND")
                event_revision = exclusion.get("event_revision")
                if event_revision is not None and (type(event_revision) is not int or event_revision < 1):
                    raise EventValidationError("EXCLUSION_EVENT_REVISION_INVALID")
                as_of = exclusion.get("as_of")
                parse_ymd(as_of, "as_of")
                decision_cutoff = canonical_iso(parse_iso8601_tz(exclusion.get("decision_cutoff"), "exclusion.decision_cutoff"))
                entity_type = assert_clean_text(exclusion.get("entity_type"), "entity_type")
                subject_entity_id = assert_clean_text(exclusion.get("subject_entity_id"), "subject_entity_id")
                taxonomy_version = assert_clean_text(exclusion.get("taxonomy_version"), "taxonomy_version")
                excluded_from_topic = assert_clean_text(exclusion.get("excluded_from_topic"), "excluded_from_topic")
                exclusion_status = self._enum(exclusion.get("exclusion_status", "active"), EXCLUSION_STATUSES, "exclusion_status")
                reason_code = self._enum(exclusion.get("reason_code"), tuple(sorted(ALL_REASON_CODES)), "reason_code")
                reason_group = REASON_TO_GROUP[reason_code]
                if exclusion.get("reason_group") is not None and exclusion["reason_group"] != reason_group:
                    raise EventValidationError("EXCLUSION_REASON_GROUP_MISMATCH")
                created_at = canonical_iso(parse_iso8601_tz(exclusion.get("created_at", decision_cutoff), "created_at"))
                evidence_refs_json = make_evidence_json(exclusion.get("evidence_refs_json"))
                assert_clean_text(evidence_refs_json, "evidence_refs_json")

                if exclusion_status == "revoked" and not self.conn.execute(
                    "SELECT 1 FROM event_exclusions WHERE as_of = ? AND subject_entity_id = ? "
                    "AND excluded_from_topic = ? AND reason_code = ? AND exclusion_status = 'active' LIMIT 1",
                    (as_of, subject_entity_id, excluded_from_topic, reason_code),
                ).fetchone():
                    raise EventValidationError("REVOKE_WITHOUT_PRIOR_ACTIVE_EXCLUSION")

                row = {
                    "exclusion_id": exclusion_id,
                    "event_id": event_id,
                    "event_revision": event_revision,
                    "as_of": as_of,
                    "decision_cutoff": decision_cutoff,
                    "entity_type": entity_type,
                    "subject_entity_id": subject_entity_id,
                    "taxonomy_version": taxonomy_version,
                    "excluded_from_topic": excluded_from_topic,
                    "exclusion_status": exclusion_status,
                    "reason_code": reason_code,
                    "reason_group": reason_group,
                    "created_at": created_at,
                    "evidence_refs_json": evidence_refs_json,
                }
                ph = ",".join("?" for _ in EXCLUSION_COLUMNS)
                self.conn.execute(
                    f"INSERT INTO event_exclusions ({','.join(EXCLUSION_COLUMNS)}) VALUES ({ph})",
                    tuple(row[c] for c in EXCLUSION_COLUMNS),
                )
                return row
        except sqlite3.IntegrityError as exc:
            self.conn.rollback()
            raise EventValidationError(f"EXCLUSION_DB_CONSTRAINT_REJECTED:{exc}") from exc

    def insert_budget_audit(self, audit: Mapping) -> dict:
        if not isinstance(audit, Mapping):
            raise EventValidationError("AUDIT_MUST_BE_MAPPING")
        try:
            with self._transaction():
                if not set(audit.keys()).issubset(set(BUDGET_COLUMNS)):
                    raise EventValidationError("AUDIT_UNKNOWN_FIELDS")
                missing = [k for k in BUDGET_BASE_FIELDS if k not in audit]
                if missing:
                    raise EventValidationError("AUDIT_MISSING_FIELDS")
                row = {}
                for k in ("run_id", "contract_version", "agent_status"):
                    row[k] = assert_clean_text(audit[k], f"audit.{k}")
                if row["agent_status"] not in AGENT_STATUSES:
                    raise EventValidationError("AGENT_STATUS_INVALID")
                for k in ("started_at", "finished_at", "decision_cutoff", "window_start", "window_end"):
                    row[k] = canonical_iso(parse_iso8601_tz(audit[k], f"audit.{k}"))

                tier0 = audit["tier0_holdings_included"]
                if type(tier0) is not bool or tier0 is not False:
                    raise EventValidationError("TIER0_HOLDINGS_MUST_BE_STRICT_FALSE_BOOL")
                fallback = audit["fallback_to_v22a"]
                if type(fallback) is not bool:
                    raise EventValidationError("FALLBACK_TO_V22A_MUST_BE_STRICT_BOOL")

                total_req = audit["total_requests_used"]
                if type(total_req) is not int or not 0 <= total_req <= 15:
                    raise EventValidationError("BUDGET_REQUESTS_EXCEEDS_15_OR_INVALID")
                row["total_requests_used"] = total_req
                for k in ("network_attempts", "retry_count", "redirect_count", "cache_hit_count", "response_bytes_total"):
                    v = audit[k]
                    if type(v) is not int or v < 0:
                        raise EventValidationError(f"AUDIT_COUNTER_INVALID:{k}")
                    row[k] = v
                wall = audit["wall_time_ms"]
                if type(wall) is not int or not 0 <= wall <= 20000:
                    raise EventValidationError("BUDGET_WALL_TIME_EXCEEDS_20000_OR_INVALID")
                row["wall_time_ms"] = wall

                for k in BUDGET_JSON_LIST_FIELDS:
                    obj = audit[k]
                    if not isinstance(obj, list) or not all(isinstance(s, str) for s in obj):
                        raise EventValidationError(f"AUDIT_JSON_LIST_INVALID:{k}")
                    row[k] = canonical_json_bytes(obj).decode("utf-8")
                for k in BUDGET_JSON_DICT_FIELDS:
                    obj = audit[k]
                    if isinstance(obj, str):
                        try:
                            obj = json.loads(obj)
                        except json.JSONDecodeError as exc:
                            raise EventValidationError(f"AUDIT_JSON_INVALID:{k}") from exc
                    if not isinstance(obj, dict):
                        raise EventValidationError(f"AUDIT_JSON_DICT_INVALID:{k}")
                    if k == "per_source_requests_json":
                        if any(type(v) is not int or v < 0 for v in obj.values()):
                            raise EventValidationError("PER_SOURCE_REQUESTS_INVALID")
                        if sum(obj.values()) > 15 or total_req < sum(obj.values()):
                            raise EventValidationError("PER_SOURCE_REQUEST_BUDGET_EXCEEDS_15_OR_MISMATCH")
                    row[k] = canonical_json_bytes(obj).decode("utf-8")
                for k in ("pit_rejected_count", "dedupe_rejected_count", "ambiguous_entity_count", "schema_rejected_count"):
                    v = audit[k]
                    if type(v) is not int or v < 0:
                        raise EventValidationError(f"AUDIT_STAT_COUNTER_INVALID:{k}")
                    row[k] = v

                fallback_reason = audit["fallback_reason"]
                if fallback_reason is not None and fallback_reason not in FALLBACK_REASONS:
                    raise EventValidationError("FALLBACK_REASON_NOT_PREREGISTERED")
                row["fallback_reason"] = fallback_reason
                row["fallback_to_v22a"] = 1 if fallback else 0
                row["tier0_holdings_included"] = 0
                for k in ("input_snapshot_hash", "output_db_hash"):
                    row[k] = assert_clean_text(audit[k], f"audit.{k}")

                row["audit_row_hash"] = compute_audit_row_hash(row)
                given_hash = audit.get("audit_row_hash")
                if given_hash is not None and given_hash != row["audit_row_hash"]:
                    raise EventValidationError("AUDIT_ROW_HASH_MISMATCH")
                ph = ",".join("?" for _ in BUDGET_COLUMNS)
                self.conn.execute(
                    f"INSERT INTO run_budget_audit ({','.join(BUDGET_COLUMNS)}) VALUES ({ph})",
                    tuple(row[c] for c in BUDGET_COLUMNS),
                )
                row["fallback_to_v22a"] = bool(fallback)
                row["tier0_holdings_included"] = False
                return row
        except sqlite3.IntegrityError as exc:
            self.conn.rollback()
            raise EventValidationError(f"AUDIT_DB_CONSTRAINT_REJECTED:{exc}") from exc

    def verify_chain(self) -> bool:
        try:
            return _verify_chain_conn(self.conn)
        except (sqlite3.Error, ValueError, KeyError, TypeError):
            return False

    def verify_audit_hashes(self) -> bool:
        try:
            return _verify_audit_conn(self.conn)
        except (sqlite3.Error, ValueError, KeyError, TypeError):
            return False

    def external_anchors(self) -> dict:
        return compute_external_anchors(self.conn)

    def verify_integrity(
        self,
        external_anchors: Mapping | None = None,
        anchors_path: str | Path | None = None,
        *,
        raise_on_error: bool = True,
    ) -> bool:
        anc = external_anchors
        if anc is None:
            anc = load_external_anchors(anchors_path if anchors_path is not None else self.anchors_path)
        return verify_integrity(self.conn, anc, raise_on_error=raise_on_error)

    def stats(self) -> dict:
        q = self.conn
        head = q.execute("SELECT chain_sequence, chain_hash FROM event_records ORDER BY chain_sequence DESC LIMIT 1").fetchone()
        q_counts = {s: 0 for s in ("quarantined_future", "quarantined_stale", "quarantined_invalid_ts")}
        for s, n in q.execute("SELECT pit_status, COUNT(*) FROM event_records WHERE pit_status <> 'in_window' GROUP BY pit_status").fetchall():
            if s in q_counts:
                q_counts[s] = n
        return {
            "event_count": q.execute("SELECT COUNT(*) FROM event_records").fetchone()[0],
            "quarantined_count": sum(q_counts.values()),
            "entity_link_count": q.execute("SELECT COUNT(*) FROM event_entity_links").fetchone()[0],
            "exclusion_count": q.execute("SELECT COUNT(*) FROM event_exclusions").fetchone()[0],
            "chain_sequence_max": int(head[0]) if head else 0,
            "latest_chain_hash": head[1] if head else GENESIS_HASH,
        }
