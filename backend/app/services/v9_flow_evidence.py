"""V9 I-1 事件证据引用只读解析与五元可核验关联链（零改写既有告警/证据表）。

严格六态闭合枚举（``link_status`` 独立）：
``RESOLVED`` / ``EXPIRED_PRUNED`` / ``RULE_VERSION_MISMATCH`` /
``NOT_FOUND_UNKNOWN`` / ``STORAGE_READ_ERROR`` / ``UNAVAILABLE``。
"""
from __future__ import annotations

import json
import math
from datetime import datetime
from pathlib import Path
from typing import Any

from app.market_time import CN_TZ
from app.services import alert_store
from app.services.v9_watch_plan_store import (
    LINK_STATUSES,
    RESOLUTION_STATUSES,
    UNKNOWN,
    clock_ms,
    json_safe,
)
from app.strategy.evidence_card import build_evidence_card
from app.strategy.evidence_snapshot import normalize_event_evidence, rule_version


class StorageReadError(Exception):
    """隔离只读适配层捕获的底层读取失败（权限/IO/JSON 损坏）。"""


def read_alerts(data_dir: Path) -> list[dict[str, Any]]:
    """隔离只读适配层：读全部有效告警行，不触发 alert_store 任何写/prune。"""
    try:
        p = alert_store._path(data_dir)
        if not p.exists():
            return []
        out: list[dict[str, Any]] = []
        with alert_store._lock, p.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception as exc:
                    raise StorageReadError("alert_json_corrupted") from exc
                if isinstance(ev, dict) and _finite_ts(ev.get("ts")):
                    out.append(ev)
        return out
    except StorageReadError:
        raise
    except (OSError, ValueError, TypeError) as exc:
        raise StorageReadError(f"alert_storage_io_error:{type(exc).__name__}") from exc


def _finite_ts(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value)) and float(value) > 0


def _pruning_proof(event_time: int, alerts: list[dict[str, Any]], now_ms: int) -> tuple[bool, str]:
    """可核实的留存策略裁剪边界（需配合 was_ever_verified 与精确查无）。"""
    cutoff_ms = now_ms - alert_store.MAX_DAYS * 86400 * 1000
    if event_time < cutoff_ms:
        return True, "older_than_7_day_retention_window"
    if len(alerts) >= alert_store.MAX_RECORDS:
        oldest = min((int(a["ts"]) for a in alerts if _finite_ts(a.get("ts"))), default=None)
        if oldest is not None and event_time < oldest:
            return True, "older_than_5000_record_retention_floor"
    return False, "no_proven_pruning_boundary"


def _verify_link_chain(
    ref: dict[str, Any],
    *,
    store: Any,
    symbol: str | None,
    event_time: int,
) -> tuple[str, str, list[dict[str, Any]]]:
    """核验五元关联链：必须同时显式给出 (plan_id, plan_version) 且当时生效含该标的才 VERIFIED。"""
    candidates = (
        store.versions_in_effect(event_time, symbol)
        if store is not None and getattr(store, "path", None) is not None and store.path.exists()
        else []
    )
    if not symbol:
        return "UNVERIFIED_LINK", "missing_symbol", candidates
    requested_id = ref.get("plan_id")
    requested_version = ref.get("plan_version")
    if requested_id is not None and requested_version is not None:
        matched = [
            c
            for c in candidates
            if c["plan_id"] == requested_id and c["plan_version"] == requested_version
        ]
        if len(matched) == 1:
            return "VERIFIED_LINK", "ok", candidates
        return "UNVERIFIED_LINK", "bound_plan_version_not_effective_for_event", candidates
    if requested_id is not None and requested_version is None:
        return "UNVERIFIED_LINK", "plan_version_binding_required", candidates
    if requested_version is not None and requested_id is None:
        return "UNVERIFIED_LINK", "plan_id_binding_required", candidates
    if not candidates:
        return "UNVERIFIED_LINK", "no_effective_plan_version_for_event", candidates
    if len(candidates) > 1:
        return "UNVERIFIED_LINK", "ambiguous_plan_candidates", candidates
    return "UNVERIFIED_LINK", "explicit_plan_binding_required", candidates


def _response(
    status: str,
    reason: str,
    ref: dict[str, Any],
    *,
    matched: dict[str, Any] | None = None,
    rule: dict[str, Any] | None = None,
    link_status: str = "UNVERIFIED_LINK",
    link_reason: str = "not_verified",
    candidates: list[dict[str, Any]] | None = None,
    current_version: str = UNKNOWN,
    now_ms: int | None = None,
    error_code: str | None = None,
    missing_fields: list[str] | None = None,
    event_record_found: bool = False,
) -> dict[str, Any]:
    if status not in RESOLUTION_STATUSES:  # pragma: no cover
        raise RuntimeError(f"非法解析状态: {status}")
    if link_status not in LINK_STATUSES:  # pragma: no cover
        raise RuntimeError(f"非法关联状态: {link_status}")
    return json_safe(
        {
            "schema_version": "evidence_ref_v1",
            "resolution_status": status,
            "reason": reason,
            "link_status": link_status,
            "link_reason": link_reason,
            "link_origin": ref.get("link_origin") or "manual_reference",
            "candidate_plans": [
                {
                    "plan_id": p["plan_id"],
                    "plan_version": p["plan_version"],
                    "status": p["status"],
                    "effective_trade_date": p["effective_trade_date"],
                    "source_as_of": p.get("source_as_of"),
                    "source_snapshot_hash": p.get("source_snapshot_hash"),
                }
                for p in (candidates or [])
            ],
            "ref": ref,
            "evidence_card": (
                build_evidence_card(event=matched, rule=rule, now_ms=now_ms)
                if status == "RESOLVED" and matched is not None
                else None
            ),
            "frozen_summary": ref.get("frozen_summary") or {},
            "frozen_resolution_status": ref.get("frozen_resolution_status"),
            "event_record_found": event_record_found,
            "current_rule_version": current_version,
            "error_code": error_code,
            "missing_fields": missing_fields or [],
            "now_ms": now_ms,
            "readonly": True,
            "no_substitution": True,
        }
    )


def resolve_evidence_ref(
    data_dir: Path,
    ref: dict[str, Any],
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    store: Any = None,
    now_ms: int | None = None,
    alerts_view: tuple[list[dict[str, Any]], str | None] | None = None,
) -> dict[str, Any]:
    """按复合键 + 五元绑定只读解析一条证据引用；绝不冒用它条告警或新规则证据。

    ``current_rules``: ``None`` 表示规则存储未加载/不可读（绝不返回 RESOLVED）；
    空字典 ``{}`` 表示规则存储已加载但为空表（查不到 rule_id → RULE_VERSION_MISMATCH）。
    """
    now = clock_ms() if now_ms is None else int(now_ms)
    event_time = int(ref["event_time"])
    uid = ref.get("uid")
    ref_rv = ref.get("rule_version") or UNKNOWN
    ref_rid = ref.get("rule_id")
    symbol = ref.get("symbol")

    if alerts_view is not None:
        alerts, storage_error = alerts_view
    else:
        try:
            alerts, storage_error = read_alerts(data_dir), None
        except StorageReadError as exc:
            alerts, storage_error = [], str(exc)
    if storage_error is not None:
        return _response(
            "STORAGE_READ_ERROR",
            storage_error,
            ref,
            error_code="ALERT_STORAGE_READ_FAILED",
            now_ms=now,
        )

    same: dict[str, Any] | None = None
    if isinstance(uid, str) and uid.strip():
        same = next(
            (a for a in alerts if str(a.get("uid") or "") == uid and int(a["ts"]) == event_time),
            None,
        )
    link_status, link_reason, candidates = _verify_link_chain(
        ref, store=store, symbol=symbol, event_time=event_time
    )

    if same is None:
        if not (isinstance(uid, str) and uid.strip()):
            legacy = any(
                not str(a.get("uid") or "").strip() and int(a["ts"]) == event_time
                for a in alerts
            )
            if legacy:
                return _response(
                    "UNAVAILABLE",
                    "legacy_missing_uid",
                    ref,
                    link_status=link_status,
                    link_reason=link_reason,
                    candidates=candidates,
                    now_ms=now,
                    missing_fields=["uid"],
                )
            return _response(
                "NOT_FOUND_UNKNOWN",
                "unknown_uid",
                ref,
                link_status=link_status,
                link_reason=link_reason,
                candidates=candidates,
                now_ms=now,
            )
        proven, proof_reason = _pruning_proof(event_time, alerts, now)
        if bool(ref.get("was_ever_verified")) and proven:
            return _response(
                "EXPIRED_PRUNED",
                proof_reason,
                ref,
                link_status=link_status,
                link_reason=link_reason,
                candidates=candidates,
                now_ms=now,
            )
        reason = "deleted_or_unproven_missing" if not proven else "proven_boundary_but_unverified"
        return _response(
            "NOT_FOUND_UNKNOWN",
            reason,
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            now_ms=now,
        )

    # same found: 快照与版本核验
    norm = normalize_event_evidence(same)
    missing: list[str] = []
    if norm.get("evidence_schema_version") == UNKNOWN:
        missing.append("evidence_schema_version")
    if norm.get("rule_version") == UNKNOWN or ref_rv == UNKNOWN:
        missing.append("rule_version")
    if missing:
        return _response(
            "UNAVAILABLE",
            "legacy_or_missing_evidence",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            now_ms=now,
            missing_fields=missing,
            event_record_found=False,
        )
    recorded_rv = str(norm.get("rule_version"))
    real_rule_id = str(same.get("rule_id") or "")
    if ref_rid and real_rule_id and ref_rid != real_rule_id:
        return _response(
            "NOT_FOUND_UNKNOWN",
            "rule_id_mismatch",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            now_ms=now,
            event_record_found=False,
        )
    if ref_rv != recorded_rv:
        return _response(
            "NOT_FOUND_UNKNOWN",
            "rule_version_key_mismatch",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            now_ms=now,
            event_record_found=False,
        )

    if current_rules is None:
        # 规则存储未加载/不可读：绝不放行 RESOLVED
        return _response(
            "UNAVAILABLE",
            "rule_storage_unavailable",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            current_version=UNKNOWN,
            now_ms=now,
            missing_fields=["current_rules"],
            event_record_found=True,
        )

    rule = current_rules.get(real_rule_id) if real_rule_id else None
    if rule is None:
        return _response(
            "RULE_VERSION_MISMATCH",
            "rule_deleted",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            now_ms=now,
            event_record_found=True,
        )
    current_version = rule_version(rule)
    if current_version != recorded_rv:
        return _response(
            "RULE_VERSION_MISMATCH",
            "rule_version_changed",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidates=candidates,
            current_version=current_version,
            now_ms=now,
            event_record_found=True,
        )
    return _response(
        "RESOLVED",
        "ok",
        ref,
        matched=same,
        rule=rule,
        link_status=link_status,
        link_reason=link_reason,
        candidates=candidates,
        current_version=current_version,
        now_ms=now,
        event_record_found=True,
    )


def resolve_review(
    data_dir: Path,
    review: dict[str, Any],
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    store: Any = None,
    now_ms: int | None = None,
    alerts_view: tuple[list[dict[str, Any]], str | None] | None = None,
) -> dict[str, Any]:
    """回读复盘引用清单并逐条实时核验六态与五元关联链；只整读 alerts.jsonl 一次。"""
    if alerts_view is None:
        try:
            alerts_view = (read_alerts(data_dir), None)
        except StorageReadError as exc:
            alerts_view = ([], str(exc))
    refs = review.get("evidence_refs") or []
    resolved = [
        resolve_evidence_ref(
            data_dir,
            item,
            current_rules=current_rules,
            store=store,
            now_ms=now_ms,
            alerts_view=alerts_view,
        )
        for item in refs
    ]
    merged: list[dict[str, Any]] = []
    for original, live in zip(refs, resolved, strict=False):
        merged.append(
            {
                **original,
                "resolution_status": live["resolution_status"],
                "resolution_reason": live["reason"],
                "link_status": live["link_status"],
                "link_reason": live["link_reason"],
                "candidate_plans": live["candidate_plans"],
                "evidence_card": live["evidence_card"],
                "current_rule_version": live["current_rule_version"],
                "error_code": live["error_code"],
                "missing_fields": live["missing_fields"],
                "frozen_summary": original.get("frozen_summary") or {},
                "frozen_resolution_status": original.get("frozen_resolution_status"),
            }
        )
    manual = [r for r in merged if r.get("link_origin") == "manual_reference"]
    auto = [r for r in merged if r.get("link_origin") == "auto_triggered_verified"]
    return json_safe(
        {
            **review,
            "evidence_refs": merged,
            "resolved_refs": merged,
            "manual_references": manual,
            "auto_triggered_verified": auto,
            "resolution_counts": {
                s: sum(1 for r in merged if r["resolution_status"] == s)
                for s in sorted(RESOLUTION_STATUSES)
            },
            "readonly": True,
            "no_substitution": True,
        }
    )


def event_trade_date(event_time_ms: int) -> str:
    return datetime.fromtimestamp(event_time_ms / 1000.0, tz=CN_TZ).date().isoformat()
