"""V9 I-1 事件证据引用只读解析与五元可核验关联链（零改写既有告警/证据表）。

严格按现网实况：
- 告警 ``uid`` 不在 ``evidence_card_v1`` 卡体内，且无独立 ``evidence_id`` / ``snapshot_version``；
- 证据失效状态机严格四分：``EXPIRED_PRUNED`` 必须有可证明的 7 天/5000 条裁剪依据；
  未知缺失 ``NOT_FOUND_UNKNOWN``、读失败 ``STORAGE_READ_ERROR``、规则改版 ``RULE_VERSION_MISMATCH`` 绝不混报；
- 五元链核验：事件三元组 + 当时生效计划版本 + 标的 + 规则 + 复盘报告；
  多候选或缺乏唯一绑定凭证 → ``UNVERIFIED_LINK``，人工引用与自动触发证据物理分栏。
"""
from __future__ import annotations

import json
import math
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from app.market_time import CN_TZ
from app.services import alert_store
from app.services.v9_watch_plan_store import (
    RESOLUTION_STATUSES,
    UNKNOWN,
    json_safe,
    validate_evidence_ref,
)
from app.strategy.evidence_card import build_evidence_card
from app.strategy.evidence_snapshot import normalize_event_evidence, rule_version


def _read_alerts(data_dir: Path) -> list[dict[str, Any]]:
    """只读读取当前保留窗口内告警（7 天 / 5000 条，不触发 alert_store 任何写/prune）。"""
    p = alert_store._path(data_dir)
    if not p.exists():
        return []
    out: list[dict[str, Any]] = []
    cutoff = (time.time() - alert_store.MAX_DAYS * 86400) * 1000
    with alert_store._lock, p.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception as exc:
                raise ValueError("告警存储解析失败") from exc
            if isinstance(ev, dict) and _finite_ts(ev.get("ts")) and int(ev["ts"]) >= cutoff:
                out.append(ev)
    out.sort(key=lambda x: int(x["ts"]), reverse=True)
    return out[: alert_store.MAX_RECORDS]


def _finite_ts(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value)) and float(value) > 0


def _identity_match(alert: dict[str, Any], ref: dict[str, Any]) -> bool:
    """uid + event_time + rule_version 精确匹配；缺 uid 时不回退模糊匹配。"""
    uid = ref.get("uid")
    if not isinstance(uid, str) or not uid.strip():
        return False
    if str(alert.get("uid") or "") != uid:
        return False
    if not _finite_ts(alert.get("ts")) or int(alert["ts"]) != int(ref["event_time"]):
        return False
    ref_rv = ref.get("rule_version")
    if ref_rv == UNKNOWN or not isinstance(ref_rv, str) or not ref_rv.strip():
        return False
    return str(alert.get("rule_version") or UNKNOWN) == ref_rv


def _card(event: dict[str, Any] | None) -> dict[str, Any]:
    return json_safe(
        build_evidence_card(
            event=event,
            rule=None,
            now_ms=event.get("ts") if isinstance(event, dict) else None,
        )
    )


def _event_trade_date(event_time: int) -> str:
    return datetime.fromtimestamp(event_time / 1000.0, tz=CN_TZ).date().isoformat()


def _pruning_evidence(data_dir: Path, event_time: int, alerts: list[dict[str, Any]]) -> tuple[bool, str]:
    """判断是否有可证明的 7 天 / 5000 条裁剪依据。"""
    cutoff_ms = (time.time() - alert_store.MAX_DAYS * 86400) * 1000
    if event_time < cutoff_ms:
        return True, "older_than_7_day_retention_window"
    if len(alerts) >= alert_store.MAX_RECORDS:
        oldest = min((int(a["ts"]) for a in alerts if _finite_ts(a.get("ts"))), default=None)
        if oldest is not None and event_time < oldest:
            return True, "older_than_5000_record_retention_floor"
    return False, "not_proven_pruned"


def _verify_link_chain(
    ref: dict[str, Any],
    matched: dict[str, Any] | None,
    store: Any,
    current_rules: dict[str, dict[str, Any]] | None,
) -> tuple[str, str, list[dict[str, Any]]]:
    """核验五元关联链，返回 (link_status, reason, candidate_plans)。"""
    event_time = int(ref["event_time"])
    symbol = ref.get("symbol") or (matched.get("symbol") if isinstance(matched, dict) else None)
    if not symbol:
        return "UNVERIFIED_LINK", "missing_symbol", []

    candidates = (
        store.versions_at_event_time(event_time, symbol)
        if store is not None and store.path.exists()
        else []
    )
    # 明确携带规则版本核验（如当前规则已改版，由上层 RULE_VERSION_MISMATCH 优先处理）
    if isinstance(current_rules, dict) and ref.get("rule_id"):
        rule = current_rules.get(ref["rule_id"])
        if isinstance(rule, dict) and rule_version(rule) != ref["rule_version"]:
            return "RULE_VERSION_MISMATCH", "rule_version_changed", []

    requested_id = ref.get("plan_id")
    requested_version = ref.get("plan_version")
    if requested_id is not None and requested_version is not None:
        unique = [
            p for p in candidates
            if p["plan_id"] == requested_id and p["plan_version"] == requested_version
        ]
        if len(unique) != 1:
            return "UNVERIFIED_LINK", "bound_plan_version_not_effective_for_event", candidates
        return "VERIFIED_LINK", "ok", unique

    if requested_id is not None and requested_version is None:
        id_candidates = [p for p in candidates if p["plan_id"] == requested_id]
        if len(id_candidates) == 1:
            return "VERIFIED_LINK", "ok", id_candidates
        return "UNVERIFIED_LINK", "ambiguous_plan_versions", id_candidates

    if len(candidates) == 1:
        return "VERIFIED_LINK", "ok", candidates
    if len(candidates) > 1:
        return "UNVERIFIED_LINK", "ambiguous_plan_candidates", candidates
    return "UNVERIFIED_LINK", "no_effective_plan_version_for_event", []


def _response(
    status: str,
    reason: str,
    ref: dict[str, Any],
    *,
    matched: dict[str, Any] | None = None,
    link_status: str = "UNVERIFIED_LINK",
    link_reason: str = "not_verified",
    candidate_plans: list[dict[str, Any]] | None = None,
    current_version: str = UNKNOWN,
    now_ms: int | None = None,
) -> dict[str, Any]:
    if status not in RESOLUTION_STATUSES:  # pragma: no cover — 防御性断言
        raise RuntimeError(f"非法解析状态: {status}")
    return json_safe(
        {
            "schema_version": "evidence_ref_v1",
            "resolution_status": status,
            "reason": reason,
            "link_status": link_status,
            "link_reason": link_reason,
            "link_origin": ref["link_origin"],
            "candidate_plans": [
                {"plan_id": p["plan_id"], "plan_version": p["plan_version"], "status": p["status"]}
                for p in (candidate_plans or [])
            ],
            "ref": ref,
            "evidence_card": _card(matched) if status == "RESOLVED" and matched is not None else None,
            "frozen_summary": ref["frozen_summary"],
            "current_rule_version": current_version,
            "now_ms": now_ms,
            "readonly": True,
            "no_substitution": True,
        }
    )


def resolve_evidence_ref(
    data_dir: Path,
    raw_ref: dict[str, Any] | None,
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    store: Any = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """按复合键 + 五元绑定只读解析一条证据引用，永不冒用它条告警证据。"""
    try:
        ref = validate_evidence_ref(raw_ref)
    except ValueError as exc:
        return _response(
            "NOT_FOUND_UNKNOWN",
            "invalid_evidence_ref:" + str(exc),
            raw_ref if isinstance(raw_ref, dict) else {},
        )
    try:
        alerts = _read_alerts(data_dir)
    except (OSError, ValueError) as exc:
        return _response(
            "STORAGE_READ_ERROR",
            f"alert_storage_read_failed:{exc}",
            ref,
            now_ms=now_ms,
        )

    event_time = int(ref["event_time"])
    link_status, link_reason, candidates = _verify_link_chain(ref, None, store, current_rules)
    if link_status == "RULE_VERSION_MISMATCH":
        current = rule_version(current_rules[ref["rule_id"]])
        return _response(
            "RULE_VERSION_MISMATCH",
            link_reason,
            ref,
            link_status="VERIFIED_LINK",
            link_reason="rule_version_mismatch",
            candidate_plans=candidates,
            current_version=current,
            now_ms=now_ms,
        )

    matched = next((a for a in alerts if _identity_match(a, ref)), None)
    if (
        link_status == "UNVERIFIED_LINK"
        and link_reason == "bound_plan_version_not_effective_for_event"
        and ref.get("plan_version") is not None
        and ref.get("plan_id") is not None
    ):
        # 显式绑定到非该事件时刻生效的计划版本 → 禁止静默归因，直接 UNVERIFIED_LINK
        return _response(
            "UNVERIFIED_LINK",
            link_reason,
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidate_plans=candidates,
            now_ms=now_ms,
        )
    if matched is None:
        proven, prune_reason = _pruning_evidence(data_dir, event_time, alerts)
        status = "EXPIRED_PRUNED" if proven else "NOT_FOUND_UNKNOWN"
        return _response(
            status,
            prune_reason if proven else "alert_absent_without_proven_pruning",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidate_plans=candidates,
            now_ms=now_ms,
        )

    normalized = normalize_event_evidence(matched)
    if ref["rule_version"] == UNKNOWN or normalized.get("rule_version") == UNKNOWN:
        return _response(
            "NOT_FOUND_UNKNOWN",
            "legacy_unknown_evidence",
            ref,
            link_status=link_status,
            link_reason=link_reason,
            candidate_plans=candidates,
            now_ms=now_ms,
        )

    ref_rv = ref["rule_version"]
    current_version = str(matched.get("rule_version") or UNKNOWN)
    if isinstance(current_rules, dict) and ref.get("rule_id"):
        rule = current_rules.get(ref["rule_id"])
        if isinstance(rule, dict):
            current_version = rule_version(rule)
    if current_version != UNKNOWN and current_version != ref_rv:
        return _response(
            "RULE_VERSION_MISMATCH",
            "rule_version_changed",
            ref,
            matched=matched,
            link_status="VERIFIED_LINK",
            link_reason="rule_version_mismatch",
            candidate_plans=candidates,
            current_version=current_version,
            now_ms=now_ms,
        )

    # 五元链唯一验证通过才允许 RESOLVED；否则显式 UNVERIFIED_LINK（绝不静默归因）。
    if link_status != "VERIFIED_LINK":
        return _response(
            "UNVERIFIED_LINK",
            link_reason,
            ref,
            matched=None,
            link_status=link_status,
            link_reason=link_reason,
            candidate_plans=candidates,
            current_version=current_version,
            now_ms=now_ms,
        )
    return _response(
        "RESOLVED",
        "ok",
        ref,
        matched=matched,
        link_status="VERIFIED_LINK",
        link_reason="ok",
        candidate_plans=candidates,
        current_version=current_version,
        now_ms=now_ms,
    )


def resolve_review(
    data_dir: Path,
    review: dict[str, Any],
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    store: Any = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """回读复盘引用清单并逐条实时核验当前解析状态与五元关联链。"""
    refs = review.get("evidence_refs") or []
    resolved = [
        resolve_evidence_ref(data_dir, item, current_rules=current_rules, store=store, now_ms=now_ms)
        for item in refs
    ]
    resolved_manual = [r for r in resolved if r["link_origin"] == "manual_reference"]
    resolved_auto = [r for r in resolved if r["link_origin"] == "auto_triggered_verified"]
    return json_safe(
        {
            **review,
            "resolved_refs": resolved,
            "manual_references": resolved_manual,
            "auto_triggered_verified": resolved_auto,
            "resolution_counts": {
                s: sum(1 for r in resolved if r["resolution_status"] == s)
                for s in RESOLUTION_STATUSES
            },
            "readonly": True,
            "no_substitution": True,
        }
    )
