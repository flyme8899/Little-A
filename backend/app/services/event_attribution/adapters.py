"""三类分离只读适配器（Pro-Lite / NewsHub / MonitorEvidence）与只读查询函数。

安全边界（最终信任锚）：每次读取前强制读取库外锚点文件并对数据库执行
verify_integrity(conn, external_anchors)。锚点未配置/缺失/损坏/哈希不符（含原生 SQL
写坏 chain_hash 或追加 link_revision+1 洗白 ambiguous 导致 links 摘要变化）一律抛
EventIntegrityError 拒读，绝不降级裸读。SQLite 触发器是第一道防线，本前置校验是最终锚。
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .schema import (
    REASON_GROUPS,
    EventIntegrityError,
    canonical_iso,
    connect_db,
    parse_iso8601_tz,
    parse_ymd,
)
from .store import load_external_anchors, verify_integrity


def _validated_cutoff_iso(decision_cutoff) -> str:
    return canonical_iso(parse_iso8601_tz(decision_cutoff, "decision_cutoff"))


def _check_regular_nonlink_file(path_value, kind: str) -> Path:
    if not isinstance(path_value, (str, Path)) or not str(path_value).strip():
        raise EventIntegrityError(f"{kind}_PATH_NOT_CONFIGURED")
    p = Path(path_value)
    try:
        if p.is_symlink() or not p.is_file():
            raise EventIntegrityError(f"{kind}_NOT_REGULAR_FILE")
    except OSError as exc:
        raise EventIntegrityError(f"{kind}_STAT_FAILED") from exc
    return p


@contextmanager
def open_verified_readonly_db(db_path, anchors_path) -> Iterator[sqlite3.Connection]:
    """前置锚点与完整性门：verify_integrity 通过前绝不执行任何业务查询。"""
    anchors = load_external_anchors(anchors_path)
    p = _check_regular_nonlink_file(db_path, "EVENT_DB")
    try:
        conn = connect_db(p, readonly=True)
    except (sqlite3.Error, OSError) as exc:
        raise EventIntegrityError("DB_READONLY_OPEN_FAILED") from exc
    try:
        try:
            query_only = conn.execute("PRAGMA query_only").fetchone()[0]
            fk_on = conn.execute("PRAGMA foreign_keys").fetchone()[0]
            rec_on = conn.execute("PRAGMA recursive_triggers").fetchone()[0]
            if not (query_only == 1 and fk_on == 1 and rec_on == 1):
                raise EventIntegrityError("DB_READ_ONLY_OR_PRAGMA_GUARD_FAILED")
            verify_integrity(conn, anchors)
        except sqlite3.Error as exc:
            raise EventIntegrityError("DB_INTEGRITY_QUERY_FAILED") from exc
        yield conn
    finally:
        conn.close()


class _BaseReadOnlyEventAdapter:
    consumer_name = "base"

    def __init__(self, db_path, anchors_path=None):
        self.db_path = db_path
        self.anchors_path = anchors_path

    def query(
        self,
        *,
        decision_cutoff=None,
        include_ambiguous=False,
        as_of=None,
        canonical_entity_id=None,
        entity_id=None,
        symbol=None,
        root_event_id=None,
        source_id=None,
        limit=None,
    ) -> list[dict]:
        # 参数校验全部在打开任何磁盘文件之前完成（非法参数 -> ValueError -> HTTP 422）
        cutoff_iso = _validated_cutoff_iso(decision_cutoff)
        cutoff_dt = parse_iso8601_tz(cutoff_iso, "decision_cutoff")
        if type(include_ambiguous) is not bool:
            raise ValueError("include_ambiguous must be bool")
        if entity_id is not None:
            if canonical_entity_id is not None and canonical_entity_id != entity_id:
                raise ValueError("entity_id and canonical_entity_id disagree")
            canonical_entity_id = entity_id
        if symbol is not None and (not isinstance(symbol, str) or len(symbol) != 6 or not symbol.isdigit()):
            raise ValueError("symbol must be 6-digit string")
        if as_of is not None:
            parse_ymd(as_of, "as_of")
        if limit is not None and (type(limit) is not int or limit < 1):
            raise ValueError("limit must be positive int")

        with open_verified_readonly_db(self.db_path, self.anchors_path) as conn:
            sql = "SELECT * FROM event_records WHERE published_at <= ? AND captured_at <= ?"
            params: list = [cutoff_iso, cutoff_iso]
            if as_of is not None:
                sql += " AND as_of = ?"
                params.append(as_of)
            if root_event_id is not None:
                sql += " AND root_event_id = ?"
                params.append(root_event_id)
            if source_id is not None:
                sql += " AND source_id = ?"
                params.append(source_id)
            sql += " ORDER BY root_event_id ASC, revision ASC, chain_sequence ASC"
            try:
                rows = [dict(r) for r in conn.execute(sql, tuple(params)).fetchall()]
                latest_by_root: dict[str, dict] = {}
                for r in rows:
                    pub_dt = parse_iso8601_tz(r["published_at"], "published_at")
                    cap_dt = parse_iso8601_tz(r["captured_at"], "captured_at")
                    if pub_dt > cutoff_dt or cap_dt > cutoff_dt:
                        continue
                    root = r["root_event_id"]
                    cur = latest_by_root.get(root)
                    if cur is None or r["revision"] > cur["revision"]:
                        latest_by_root[root] = r

                valid_events = [
                    latest_by_root[k]
                    for k in sorted(latest_by_root)
                    if latest_by_root[k]["pit_status"] == "in_window"
                    and latest_by_root[k]["event_status"] not in ("retracted", "quarantined")
                    and latest_by_root[k]["attribution_status"] != "quarantined"
                ]
                if not valid_events:
                    return []

                event_ids = [r["event_id"] for r in valid_events]
                placeholders = ",".join("?" for _ in event_ids)
                link_rows = [
                    dict(x)
                    for x in conn.execute(
                        f"SELECT * FROM event_entity_links WHERE event_id IN ({placeholders}) AND decision_cutoff <= ? "
                        "ORDER BY event_id ASC, canonical_entity_id ASC, relation_kind ASC, taxonomy_version ASC, link_revision DESC",
                        (*event_ids, cutoff_iso),
                    ).fetchall()
                ]
            except (sqlite3.Error, ValueError) as exc:
                raise EventIntegrityError("VERIFIED_QUERY_EXECUTION_FAILED") from exc

            latest_links: dict[tuple, dict] = {}
            for lr in link_rows:
                key = (lr["event_id"], lr["canonical_entity_id"], lr["relation_kind"], lr["taxonomy_version"])
                if key not in latest_links:
                    latest_links[key] = lr

            links_by_event: dict[str, list[dict]] = {eid: [] for eid in event_ids}
            for lr in sorted(latest_links.values(), key=lambda x: (x["event_id"], x["link_id"])):
                links_by_event[lr["event_id"]].append(lr)

            out: list[dict] = []
            for r in valid_events:
                ev_links = links_by_event.get(r["event_id"], [])
                selected = ev_links if include_ambiguous else [lk for lk in ev_links if lk["disambiguation_status"] == "resolved"]
                if canonical_entity_id is not None:
                    selected = [lk for lk in selected if lk["canonical_entity_id"] == canonical_entity_id]
                if symbol is not None:
                    selected = [lk for lk in selected if lk["symbol"] == symbol]
                if not selected and (canonical_entity_id is not None or symbol is not None or ev_links):
                    continue
                has_ambiguous = any(lk["disambiguation_status"] == "ambiguous" for lk in selected)
                item = dict(r)
                item["links"] = selected
                item["disambiguation_status"] = "ambiguous" if has_ambiguous else "resolved"
                item["consumer"] = self.consumer_name
                out.append(item)
                if limit is not None and len(out) >= limit:
                    break
            return out


class ProLiteEventAdapter(_BaseReadOnlyEventAdapter):
    consumer_name = "pro_lite"


class NewsHubEventAdapter(_BaseReadOnlyEventAdapter):
    consumer_name = "news_hub"


class MonitorEvidenceAdapter(_BaseReadOnlyEventAdapter):
    consumer_name = "monitor"


ADAPTER_BY_NAME = {
    "pro_lite": ProLiteEventAdapter,
    "news_hub": NewsHubEventAdapter,
    "monitor": MonitorEvidenceAdapter,
}


def query_exclusions_verified(
    db_path,
    anchors_path,
    *,
    decision_cutoff=None,
    as_of=None,
    subject_entity_id=None,
    reason_group=None,
    include_revoked=False,
    limit=None,
) -> list[dict]:
    cutoff_iso = _validated_cutoff_iso(decision_cutoff)
    if type(include_revoked) is not bool:
        raise ValueError("include_revoked must be bool")
    if as_of is not None:
        parse_ymd(as_of, "as_of")
    if reason_group is not None and reason_group not in REASON_GROUPS:
        raise ValueError("invalid reason_group")
    if limit is not None and (type(limit) is not int or limit < 1):
        raise ValueError("limit must be positive int")

    with open_verified_readonly_db(db_path, anchors_path) as conn:
        try:
            rows = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM event_exclusions WHERE decision_cutoff <= ? AND created_at <= ? "
                    "ORDER BY created_at ASC, exclusion_id ASC",
                    (cutoff_iso, cutoff_iso),
                ).fetchall()
            ]
        except sqlite3.Error as exc:
            raise EventIntegrityError("VERIFIED_EXCLUSIONS_QUERY_FAILED") from exc

    if not include_revoked:
        latest_by_key: dict[tuple, dict] = {}
        for r in rows:
            key = (r["as_of"], r["subject_entity_id"], r["excluded_from_topic"], r["reason_code"])
            latest_by_key[key] = r
        rows = [r for r in latest_by_key.values() if r["exclusion_status"] == "active"]

    out = []
    for r in rows:
        if as_of is not None and r["as_of"] != as_of:
            continue
        if subject_entity_id is not None and r["subject_entity_id"] != subject_entity_id:
            continue
        if reason_group is not None and r["reason_group"] != reason_group:
            continue
        out.append(r)
    out.sort(key=lambda x: (x["as_of"], x["subject_entity_id"], x["exclusion_id"]))
    if limit is not None:
        out = out[:limit]
    return out


def query_budget_audits_verified(db_path, anchors_path, *, decision_cutoff=None, limit: int = 100) -> list[dict]:
    cutoff_iso = _validated_cutoff_iso(decision_cutoff) if decision_cutoff is not None else None
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("limit must be int in 1..1000")
    with open_verified_readonly_db(db_path, anchors_path) as conn:
        try:
            rows = [dict(r) for r in conn.execute("SELECT * FROM run_budget_audit ORDER BY run_id ASC").fetchall()]
        except sqlite3.Error as exc:
            raise EventIntegrityError("VERIFIED_AUDIT_QUERY_FAILED") from exc

    out = []
    for r in rows:
        if cutoff_iso is not None and r["decision_cutoff"] > cutoff_iso:
            continue
        if r["tier0_holdings_included"] != 0 or r["fallback_to_v22a"] not in (0, 1):
            raise EventIntegrityError("AUDIT_PRIVACY_BOOL_INVARIANT_FAILED")
        r["tier0_holdings_included"] = False
        r["fallback_to_v22a"] = bool(r["fallback_to_v22a"])
        out.append(r)
    out.sort(key=lambda x: x["run_id"])
    return out[:limit]
