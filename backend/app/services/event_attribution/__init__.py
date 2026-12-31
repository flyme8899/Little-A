"""事件解释副基座 `event_attribution_schema_v1` 主仓独立纯后端包（阶段 2B-1，默认 OFF，量化零污染）。

安全边界：SQLite 触发器与唯一约束为第一道防线；库外锚点文件（external anchors）
加适配器/HTTP 每次读取前的 verify_integrity(conn, external_anchors) 为最终防篡改信任锚。
任何锚点缺失/损坏或不符均抛 EventIntegrityError 拒读，绝不降级裸读。
本包纯 Python 标准库 + 复用主仓 cn_trading_calendar，严禁回测/选股/因子/策略模块导入。
"""
from __future__ import annotations

from .adapters import (
    ADAPTER_BY_NAME,
    MonitorEvidenceAdapter,
    NewsHubEventAdapter,
    ProLiteEventAdapter,
    open_verified_readonly_db,
    query_budget_audits_verified,
    query_exclusions_verified,
    validate_safe_regular_file,
)
from .schema import (
    BUDGET_BASE_FIELDS,
    BUDGET_COLUMNS,
    GENESIS_HASH,
    REASON_GROUPS,
    SCHEMA_VERSION,
    SPEC_SHA256,
    EventIntegrityError,
    canonical_iso,
    connect_db,
    ddl_statements,
    init_schema,
    parse_iso8601_tz,
)
from .store import (
    EventAttributionStore,
    EventValidationError,
    build_budget_audit,
    compute_audit_row_hash,
    compute_chain_hash,
    compute_external_anchors,
    compute_raw_hash,
    load_external_anchors,
    verify_integrity,
    write_external_anchors_file,
)

__all__ = [
    "ADAPTER_BY_NAME",
    "BUDGET_BASE_FIELDS",
    "BUDGET_COLUMNS",
    "GENESIS_HASH",
    "REASON_GROUPS",
    "SCHEMA_VERSION",
    "SPEC_SHA256",
    "EventAttributionStore",
    "EventIntegrityError",
    "EventValidationError",
    "MonitorEvidenceAdapter",
    "NewsHubEventAdapter",
    "ProLiteEventAdapter",
    "build_budget_audit",
    "canonical_iso",
    "compute_audit_row_hash",
    "compute_chain_hash",
    "compute_external_anchors",
    "compute_raw_hash",
    "connect_db",
    "ddl_statements",
    "init_schema",
    "load_external_anchors",
    "open_verified_readonly_db",
    "parse_iso8601_tz",
    "query_budget_audits_verified",
    "query_exclusions_verified",
    "validate_safe_regular_file",
    "verify_integrity",
    "write_external_anchors_file",
]
