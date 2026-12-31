"""event_attribution_schema_v1 四表 DDL 与纯 stdlib 常量/时间工具（主仓阶段 2B-1 移植）。

安全边界：SQLite 触发器与唯一约束为第一道防线；库外锚点（external anchors）与
适配器/HTTP 读取前置 verify_integrity 校验才是最终防篡改信任锚。
本模块纯 Python stdlib（仅复用 app.services.cn_trading_calendar），无任何磁盘默认路径。
"""
from __future__ import annotations

import json
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from app.services.cn_trading_calendar import (
    COVERAGE_END,
    COVERAGE_START,
    prev_cn_trading_day_offline,
)

SCHEMA_VERSION = "event_attribution_schema_v1"
SPEC_SHA256 = "24266a5b3955d3de7316722214ae04034d77d26e2c832f1f57b75226a5fcd592"
GENESIS_HASH = "0" * 64
TZ_NAME = "Asia/Shanghai"
CN_TZ = timezone(timedelta(hours=8), TZ_NAME)


class EventIntegrityError(RuntimeError):
    """库外锚点或防篡改链完整性校验失败（fail-closed 信任边界异常，区别于参数 422）。"""


EVENT_COLUMNS = ('event_id',
 'root_event_id',
 'revision',
 'supersedes_event_id',
 'schema_version',
 'source_id',
 'source_tier',
 'cross_source_count',
 'event_status',
 'pit_status',
 'attribution_status',
 'event_at',
 'published_at',
 'captured_at',
 'as_of',
 'decision_cutoff',
 'window_start',
 'window_end',
 'timezone',
 'fingerprint',
 'verbatim_excerpt',
 'raw_hash',
 'prev_chain_hash',
 'chain_sequence',
 'chain_hash')

RAW_HASH_FIELDS = ('event_id',
 'root_event_id',
 'revision',
 'supersedes_event_id',
 'schema_version',
 'source_id',
 'source_tier',
 'cross_source_count',
 'event_status',
 'pit_status',
 'attribution_status',
 'event_at',
 'published_at',
 'captured_at',
 'as_of',
 'decision_cutoff',
 'window_start',
 'window_end',
 'timezone',
 'fingerprint',
 'verbatim_excerpt')

LINK_COLUMNS = ('link_id',
 'event_id',
 'entity_type',
 'exchange',
 'symbol',
 'canonical_entity_id',
 'taxonomy_version',
 'effective_date',
 'valid_from',
 'valid_to',
 'link_revision',
 'link_source',
 'decision_cutoff',
 'relation_kind',
 'relation_confidence',
 'disambiguation_status',
 'ambiguous_reason',
 'match_type',
 'evidence_refs_json')

EXCLUSION_COLUMNS = ('exclusion_id',
 'event_id',
 'event_revision',
 'as_of',
 'decision_cutoff',
 'entity_type',
 'subject_entity_id',
 'taxonomy_version',
 'excluded_from_topic',
 'exclusion_status',
 'reason_code',
 'reason_group',
 'created_at',
 'evidence_refs_json')

BUDGET_BASE_FIELDS = ('run_id',
 'contract_version',
 'started_at',
 'finished_at',
 'decision_cutoff',
 'window_start',
 'window_end',
 'enabled_sources_json',
 'source_result_status_json',
 'total_requests_used',
 'per_source_requests_json',
 'network_attempts',
 'retry_count',
 'redirect_count',
 'cache_hit_count',
 'response_bytes_total',
 'wall_time_ms',
 'pit_rejected_count',
 'dedupe_rejected_count',
 'ambiguous_entity_count',
 'schema_rejected_count',
 'quarantined_counts_json',
 'fallback_to_v22a',
 'fallback_reason',
 'agent_status',
 'tier0_holdings_included',
 'input_snapshot_hash',
 'output_db_hash')

BUDGET_COLUMNS = ('run_id',
 'contract_version',
 'started_at',
 'finished_at',
 'decision_cutoff',
 'window_start',
 'window_end',
 'enabled_sources_json',
 'source_result_status_json',
 'total_requests_used',
 'per_source_requests_json',
 'network_attempts',
 'retry_count',
 'redirect_count',
 'cache_hit_count',
 'response_bytes_total',
 'wall_time_ms',
 'pit_rejected_count',
 'dedupe_rejected_count',
 'ambiguous_entity_count',
 'schema_rejected_count',
 'quarantined_counts_json',
 'fallback_to_v22a',
 'fallback_reason',
 'agent_status',
 'tier0_holdings_included',
 'input_snapshot_hash',
 'output_db_hash',
 'audit_row_hash')

EVENT_STATUSES = ('active', 'corrected', 'retracted', 'quarantined')

PIT_STATUSES = ('in_window', 'quarantined_future', 'quarantined_stale', 'quarantined_invalid_ts')

ATTRIBUTION_STATUSES = ('verified', 'unverified', 'quarantined')

SOURCE_TIERS = ('T1_OFFICIAL', 'T2_CROSS_VERIFIED', 'T3_SINGLE_OR_UNVERIFIED', 'T4_OPINION_OR_COMMENTARY')

ENTITY_TYPES = ('stock', 'sw3_industry', 'concept', 'macro_topic')

STOCK_EXCHANGES = ('SH', 'SZ', 'BJ')

EXCHANGES = ('SH', 'SZ', 'BJ', 'GLOBAL')

RELATION_KINDS = ('business_mapping', 'market_label', 'no_direct_industry_mapping', 'unverified_claim')

RELATION_CONFIDENCES = ('high', 'medium', 'low', 'unverified')

DISAMBIGUATION_STATUSES = ('resolved', 'ambiguous')

MATCH_TYPES = ('exact_code', 'exact_industry_alias', 'macro_whitelist')

EXCLUSION_STATUSES = ('active', 'revoked')

FALLBACK_REASONS = ('network_budget_exceeded',
 'wall_time_exceeded',
 'pit_validation_failed',
 'schema_validation_failed',
 'ambiguous_entity_exceeded',
 'source_unavailable',
 'audit_guard_triggered')

AGENT_STATUSES = ('not_run', 'disabled', 'completed', 'failed_closed_fallback')

BUDGET_JSON_LIST_FIELDS = ('enabled_sources_json',)

BUDGET_JSON_DICT_FIELDS = ('source_result_status_json', 'per_source_requests_json', 'quarantined_counts_json')


REASON_GROUPS = {'entity_source': ('ambiguous_entity', 'duplicate_event', 'source_unverified'),
 'factual': ('prior_day_theme_carryover',
             'non_top15_sector',
             'hard_risk_redlist',
             'no_direct_sw1_mapping'),
 'pit': ('pit_out_of_window', 'stale_revision'),
 'product_filter': ('pseudo_hotspot', 'budget_compression_drop')}

REASON_TO_GROUP = {code: grp for grp, codes in REASON_GROUPS.items() for code in codes}
ALL_REASON_CODES = frozenset(REASON_TO_GROUP)


def canonical_json_bytes(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def canonical_iso(dt: datetime) -> str:
    """固定 32 字符 YYYY-MM-DDTHH:MM:SS.ffffff+08:00，字典序严格等价于时间序。"""
    return dt.astimezone(CN_TZ).isoformat(timespec="microseconds")


def parse_iso8601_tz(value, field: str = "timestamp") -> datetime:
    """严格解析带时区偏移的 ISO8601；缺失/无时区/非串/非法格式一律 ValueError。"""
    if not isinstance(value, str) or not value or value != value.strip() or ("T" not in value and "t" not in value):
        raise ValueError(f"INVALID_ISO8601_{field}")
    s = value[:-1] + "+00:00" if value.endswith(("Z", "z")) else value
    try:
        dt = datetime.fromisoformat(s)
    except ValueError as exc:
        raise ValueError(f"INVALID_ISO8601_{field}") from exc
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError(f"TIMEZONE_REQUIRED_{field}")
    return dt.astimezone(CN_TZ)


def parse_ymd(value, field: str = "date") -> date:
    if not isinstance(value, str) or len(value) != 10 or value[4] != "-" or value[7] != "-":
        raise ValueError(f"INVALID_DATE_{field}")
    try:
        d = datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError as exc:
        raise ValueError(f"INVALID_DATE_{field}") from exc
    if d.isoformat() != value:
        raise ValueError(f"INVALID_DATE_{field}")
    return d


def official_trading_day_stepper(d: date) -> date:
    """默认交易日回退步进：复用主仓 cn_trading_calendar.prev_cn_trading_day_offline。

    窗外（<2026-01-01 或 >2027-12-31）prev_cn_trading_day_offline 返回 None，
    本包装器统一转为 fail-closed ValueError，绝不外推周末规则。
    """
    if not isinstance(d, date) or d < COVERAGE_START or d > COVERAGE_END:
        raise ValueError("TRADING_CALENDAR_RANGE_EXCEEDED")
    prev = prev_cn_trading_day_offline(d)
    if prev is None:
        raise ValueError("TRADING_CALENDAR_RANGE_EXCEEDED")
    return prev


def compute_pit_window(as_of: str, trading_day_stepper=None) -> tuple[datetime, datetime]:
    d = parse_ymd(as_of, "as_of")
    step = trading_day_stepper if trading_day_stepper is not None else official_trading_day_stepper
    t1 = step(d)
    t2 = step(t1)
    start = datetime(t2.year, t2.month, t2.day, 0, 0, 0, tzinfo=CN_TZ)
    end = datetime(d.year, d.month, d.day, 18, 0, 0, tzinfo=CN_TZ)
    return start, end


def validate_json_list_of_strings(value, field: str) -> str:
    obj = value
    if isinstance(value, str):
        try:
            obj = json.loads(value)
        except json.JSONDecodeError as exc:
            raise ValueError(f"INVALID_JSON_{field}") from exc
    if not isinstance(obj, list) or not obj or not all(isinstance(x, str) and x.strip() for x in obj):
        raise ValueError(f"INVALID_JSON_{field}")
    return canonical_json_bytes(obj).decode("utf-8")


def ddl_statements() -> list[str]:
    return [
        """
        CREATE TABLE IF NOT EXISTS event_records (
            event_id TEXT PRIMARY KEY,
            root_event_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            supersedes_event_id TEXT NULL REFERENCES event_records(event_id),
            schema_version TEXT NOT NULL DEFAULT 'event_attribution_schema_v1' CHECK (schema_version = 'event_attribution_schema_v1'),
            source_id TEXT NOT NULL,
            source_tier TEXT NOT NULL CHECK (source_tier IN ('T1_OFFICIAL','T2_CROSS_VERIFIED','T3_SINGLE_OR_UNVERIFIED','T4_OPINION_OR_COMMENTARY')),
            cross_source_count INTEGER NOT NULL CHECK (cross_source_count >= 0),
            event_status TEXT NOT NULL CHECK (event_status IN ('active','corrected','retracted','quarantined')),
            pit_status TEXT NOT NULL CHECK (pit_status IN ('in_window','quarantined_future','quarantined_stale','quarantined_invalid_ts')),
            attribution_status TEXT NOT NULL CHECK (attribution_status IN ('verified','unverified','quarantined')),
            event_at TEXT NOT NULL,
            published_at TEXT NOT NULL,
            captured_at TEXT NOT NULL,
            as_of TEXT NOT NULL,
            decision_cutoff TEXT NOT NULL,
            window_start TEXT NOT NULL,
            window_end TEXT NOT NULL,
            timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai' CHECK (timezone = 'Asia/Shanghai'),
            fingerprint TEXT NOT NULL,
            verbatim_excerpt TEXT NOT NULL,
            raw_hash TEXT NOT NULL,
            prev_chain_hash TEXT NOT NULL,
            chain_sequence INTEGER NOT NULL UNIQUE CHECK (chain_sequence >= 1),
            chain_hash TEXT NOT NULL,
            UNIQUE (root_event_id, revision),
            CHECK (event_status <> 'retracted' OR attribution_status <> 'verified'),
            CHECK (pit_status = 'in_window' OR attribution_status <> 'verified'),
            CHECK (NOT (cross_source_count <= 1 OR event_at = 'unknown') OR attribution_status <> 'verified')
        )
        """,
        """CREATE INDEX IF NOT EXISTS idx_event_records_root_rev ON event_records(root_event_id, revision)""",
        """CREATE INDEX IF NOT EXISTS idx_event_records_asof_pub ON event_records(as_of, published_at)""",
        """
        CREATE TABLE IF NOT EXISTS event_entity_links (
            link_id TEXT PRIMARY KEY,
            event_id TEXT NOT NULL REFERENCES event_records(event_id),
            entity_type TEXT NOT NULL CHECK (entity_type IN ('stock','sw3_industry','concept','macro_topic')),
            exchange TEXT NOT NULL CHECK (exchange IN ('SH','SZ','BJ','GLOBAL')),
            symbol TEXT NULL,
            canonical_entity_id TEXT NOT NULL,
            taxonomy_version TEXT NOT NULL,
            effective_date TEXT NOT NULL,
            valid_from TEXT NOT NULL,
            valid_to TEXT NULL,
            link_revision INTEGER NOT NULL DEFAULT 1 CHECK (link_revision >= 1),
            link_source TEXT NOT NULL,
            decision_cutoff TEXT NOT NULL,
            relation_kind TEXT NOT NULL CHECK (relation_kind IN ('business_mapping','market_label','no_direct_industry_mapping','unverified_claim')),
            relation_confidence TEXT NOT NULL CHECK (relation_confidence IN ('high','medium','low','unverified')),
            disambiguation_status TEXT NOT NULL CHECK (disambiguation_status IN ('resolved','ambiguous')),
            ambiguous_reason TEXT NULL,
            match_type TEXT NOT NULL CHECK (match_type IN ('exact_code','exact_industry_alias','macro_whitelist')),
            evidence_refs_json TEXT NOT NULL,
            UNIQUE (event_id, canonical_entity_id, relation_kind, taxonomy_version, link_revision),
            CHECK (entity_type <> 'stock' OR (exchange IN ('SH','SZ','BJ') AND symbol IS NOT NULL AND length(symbol) = 6 AND symbol NOT GLOB '*[^0-9]*')),
            CHECK (entity_type NOT IN ('sw3_industry','concept') OR (length(trim(taxonomy_version)) > 0 AND length(trim(valid_from)) > 0)),
            CHECK (disambiguation_status <> 'ambiguous' OR (ambiguous_reason IS NOT NULL AND length(trim(ambiguous_reason)) > 0)),
            CHECK (valid_to IS NULL OR valid_to >= valid_from)
        )
        """,
        """CREATE INDEX IF NOT EXISTS idx_links_entity ON event_entity_links(canonical_entity_id, disambiguation_status)""",
        """
        CREATE TABLE IF NOT EXISTS event_exclusions (
            exclusion_id TEXT PRIMARY KEY,
            event_id TEXT NULL REFERENCES event_records(event_id),
            event_revision INTEGER NULL CHECK (event_revision IS NULL OR event_revision >= 1),
            as_of TEXT NOT NULL,
            decision_cutoff TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            subject_entity_id TEXT NOT NULL,
            taxonomy_version TEXT NOT NULL,
            excluded_from_topic TEXT NOT NULL,
            exclusion_status TEXT NOT NULL CHECK (exclusion_status IN ('active','revoked')),
            reason_code TEXT NOT NULL CHECK (reason_code IN ('prior_day_theme_carryover','non_top15_sector','hard_risk_redlist','no_direct_sw1_mapping','pit_out_of_window','stale_revision','ambiguous_entity','duplicate_event','source_unverified','pseudo_hotspot','budget_compression_drop')),
            reason_group TEXT NOT NULL CHECK (reason_group IN ('factual','pit','entity_source','product_filter')),
            created_at TEXT NOT NULL,
            evidence_refs_json TEXT NOT NULL
        )
        """,
        """CREATE INDEX IF NOT EXISTS idx_exclusions_status ON event_exclusions(exclusion_status, reason_group)""",
        """
        CREATE TABLE IF NOT EXISTS run_budget_audit (
            run_id TEXT PRIMARY KEY,
            contract_version TEXT NOT NULL,
            started_at TEXT NOT NULL,
            finished_at TEXT NOT NULL,
            decision_cutoff TEXT NOT NULL,
            window_start TEXT NOT NULL,
            window_end TEXT NOT NULL,
            enabled_sources_json TEXT NOT NULL,
            source_result_status_json TEXT NOT NULL,
            total_requests_used INTEGER NOT NULL CHECK (total_requests_used BETWEEN 0 AND 15),
            per_source_requests_json TEXT NOT NULL,
            network_attempts INTEGER NOT NULL CHECK (network_attempts >= 0),
            retry_count INTEGER NOT NULL CHECK (retry_count >= 0),
            redirect_count INTEGER NOT NULL CHECK (redirect_count >= 0),
            cache_hit_count INTEGER NOT NULL CHECK (cache_hit_count >= 0),
            response_bytes_total INTEGER NOT NULL CHECK (response_bytes_total >= 0),
            wall_time_ms INTEGER NOT NULL CHECK (wall_time_ms BETWEEN 0 AND 20000),
            pit_rejected_count INTEGER NOT NULL CHECK (pit_rejected_count >= 0),
            dedupe_rejected_count INTEGER NOT NULL CHECK (dedupe_rejected_count >= 0),
            ambiguous_entity_count INTEGER NOT NULL CHECK (ambiguous_entity_count >= 0),
            schema_rejected_count INTEGER NOT NULL CHECK (schema_rejected_count >= 0),
            quarantined_counts_json TEXT NOT NULL,
            fallback_to_v22a INTEGER NOT NULL CHECK (fallback_to_v22a IN (0, 1)),
            fallback_reason TEXT NULL CHECK (fallback_reason IS NULL OR fallback_reason IN ('network_budget_exceeded','wall_time_exceeded','pit_validation_failed','schema_validation_failed','ambiguous_entity_exceeded','source_unavailable','audit_guard_triggered')),
            agent_status TEXT NOT NULL,
            tier0_holdings_included INTEGER NOT NULL CHECK (tier0_holdings_included = 0),
            input_snapshot_hash TEXT NOT NULL,
            output_db_hash TEXT NOT NULL,
            audit_row_hash TEXT NOT NULL
        )
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_entity_links_no_update BEFORE UPDATE ON event_entity_links
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_ENTITY_LINKS_UPDATE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_entity_links_no_delete BEFORE DELETE ON event_entity_links
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_ENTITY_LINKS_DELETE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_entity_links_no_pk_overwrite BEFORE INSERT ON event_entity_links
        WHEN EXISTS (SELECT 1 FROM event_entity_links WHERE link_id = NEW.link_id)
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_ENTITY_LINKS_PK_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_entity_links_no_unique_overwrite BEFORE INSERT ON event_entity_links
        WHEN EXISTS (
            SELECT 1 FROM event_entity_links
            WHERE event_id = NEW.event_id
              AND canonical_entity_id = NEW.canonical_entity_id
              AND relation_kind = NEW.relation_kind
              AND taxonomy_version = NEW.taxonomy_version
              AND link_revision = NEW.link_revision
        )
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_ENTITY_LINKS_UNIQUE_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_records_no_unique_overwrite BEFORE INSERT ON event_records
        WHEN EXISTS (
            SELECT 1 FROM event_records
            WHERE (root_event_id = NEW.root_event_id AND revision = NEW.revision)
               OR chain_sequence = NEW.chain_sequence
        )
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_RECORDS_UNIQUE_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_records_no_update BEFORE UPDATE ON event_records
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_RECORDS_UPDATE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_records_no_delete BEFORE DELETE ON event_records
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_RECORDS_DELETE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_exclusions_no_update BEFORE UPDATE ON event_exclusions
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_EXCLUSIONS_UPDATE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_exclusions_no_delete BEFORE DELETE ON event_exclusions
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_EXCLUSIONS_DELETE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_run_budget_audit_no_update BEFORE UPDATE ON run_budget_audit
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_RUN_BUDGET_AUDIT_UPDATE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_run_budget_audit_no_delete BEFORE DELETE ON run_budget_audit
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_RUN_BUDGET_AUDIT_DELETE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_records_no_pk_overwrite BEFORE INSERT ON event_records
        WHEN EXISTS (SELECT 1 FROM event_records WHERE event_id = NEW.event_id)
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_RECORDS_PK_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_exclusions_no_pk_overwrite BEFORE INSERT ON event_exclusions
        WHEN EXISTS (SELECT 1 FROM event_exclusions WHERE exclusion_id = NEW.exclusion_id)
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_EVENT_EXCLUSIONS_PK_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_run_budget_audit_no_pk_overwrite BEFORE INSERT ON run_budget_audit
        WHEN EXISTS (SELECT 1 FROM run_budget_audit WHERE run_id = NEW.run_id)
        BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_RUN_BUDGET_AUDIT_PK_OVERWRITE'); END
        """,
        """
        CREATE TRIGGER IF NOT EXISTS trg_event_records_insert_guard BEFORE INSERT ON event_records
        BEGIN
            -- 0. retracted 终态禁止复活（同 root_event_id 最新行已撤稿时拒绝一切新 revision）
            SELECT CASE WHEN EXISTS (
                    SELECT 1 FROM event_records r
                    WHERE r.root_event_id = NEW.root_event_id
                      AND r.event_status = 'retracted'
                      AND r.revision = (SELECT MAX(revision) FROM event_records WHERE root_event_id = NEW.root_event_id)
                ) THEN RAISE(ABORT, 'RETRACTED_TERMINAL_ROOT_FORBIDDEN') END;
            -- 1. revision 必须为同 root 的 MAX(revision)+1（严禁跳号/倒挂/重复）
            SELECT CASE WHEN NEW.revision <> COALESCE(
                    (SELECT MAX(revision) FROM event_records WHERE root_event_id = NEW.root_event_id), 0
                ) + 1 THEN RAISE(ABORT, 'REVISION_NOT_IMMEDIATE_NEXT') END;
            -- 2. supersedes 自指 / 非严格前一 revision 最新行 / 跨源一律拒绝
            SELECT CASE WHEN NEW.supersedes_event_id IS NOT NULL AND NEW.supersedes_event_id = NEW.event_id
                THEN RAISE(ABORT, 'SELF_SUPERSEDE_FORBIDDEN') END;
            SELECT CASE WHEN NEW.revision = 1 AND NEW.supersedes_event_id IS NOT NULL
                THEN RAISE(ABORT, 'REVISION_ONE_CANNOT_SUPERSEDE') END;
            SELECT CASE WHEN NEW.revision > 1 AND (
                    NEW.supersedes_event_id IS NULL OR NOT EXISTS (
                        SELECT 1 FROM event_records p
                        WHERE p.event_id = NEW.supersedes_event_id
                          AND p.root_event_id = NEW.root_event_id
                          AND p.source_id = NEW.source_id
                          AND p.revision = NEW.revision - 1
                          AND p.revision = (SELECT MAX(revision) FROM event_records WHERE root_event_id = NEW.root_event_id)
                    )
                ) THEN RAISE(ABORT, 'INVALID_SUPERSEDE_TARGET') END;
            -- 3. chain_sequence 连续递增且 prev_chain_hash 严格链接前一行 chain_hash（GENESIS 初值 0*64）
            SELECT CASE WHEN NEW.chain_sequence <> COALESCE(
                    (SELECT MAX(chain_sequence) FROM event_records), 0
                ) + 1 THEN RAISE(ABORT, 'CHAIN_SEQUENCE_NOT_CONTIGUOUS') END;
            SELECT CASE WHEN NEW.prev_chain_hash <> COALESCE(
                    (SELECT chain_hash FROM event_records WHERE chain_sequence = NEW.chain_sequence - 1),
                    '0000000000000000000000000000000000000000000000000000000000000000'
                ) THEN RAISE(ABORT, 'PREV_CHAIN_HASH_MISMATCH') END;
            SELECT CASE WHEN NEW.event_status = 'retracted' AND NEW.attribution_status = 'verified'
                THEN RAISE(ABORT, 'RETRACTED_VERIFIED_FORBIDDEN') END;
            SELECT CASE WHEN NEW.pit_status <> 'in_window' AND NEW.attribution_status = 'verified'
                THEN RAISE(ABORT, 'PIT_VERIFIED_FORBIDDEN') END;
            SELECT CASE WHEN (NEW.cross_source_count <= 1 OR NEW.event_at = 'unknown') AND NEW.attribution_status = 'verified'
                THEN RAISE(ABORT, 'LOW_CROSS_SOURCE_VERIFIED_FORBIDDEN') END;
        END
        """
    ]


def init_schema(conn: sqlite3.Connection) -> None:
    cur = conn.cursor()
    cur.execute("PRAGMA page_size = 4096")
    cur.execute("PRAGMA auto_vacuum = NONE")
    for stmt in ddl_statements():
        cur.execute(stmt)
    conn.commit()


def connect_db(db_path, *, readonly: bool = False) -> sqlite3.Connection:
    p = Path(db_path).resolve()
    if readonly:
        uri = p.as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        conn.execute("PRAGMA query_only = ON")
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(p), timeout=5.0)
        conn.execute("PRAGMA journal_mode = DELETE")
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA recursive_triggers = ON")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn
