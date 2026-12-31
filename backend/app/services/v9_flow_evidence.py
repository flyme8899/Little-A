"""V9 I-1 事件证据引用只读解析（零改写既有告警/证据表）。

严格按现网实况：
- 告警 ``uid`` 不在 ``evidence_card_v1`` 卡体内，且无独立 ``evidence_id`` / ``snapshot_version``；
- 告警保留 7 天 / 5000 条（``alert_store.MAX_DAYS`` / ``MAX_RECORDS``），裁剪后不可复用同标的/同规则新告警；
- 复合追溯键 ``(uid, event_time, rule_version)``，解析结果闭合枚举：
  ``RESOLVED`` / ``EXPIRED_PRUNED`` / ``RULE_VERSION_MISMATCH`` / ``UNAVAILABLE``。
"""
from __future__ import annotations

import json
import math
import time
from pathlib import Path
from typing import Any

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
            except Exception:  # noqa: BLE001 — 坏行跳过，不影响其余记录
                continue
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


def _card(rule: dict[str, Any] | None, event: dict[str, Any] | None) -> dict[str, Any]:
    return json_safe(
        build_evidence_card(
            event=event,
            rule=rule,
            now_ms=event.get("ts") if isinstance(event, dict) else None,
        )
    )


def resolve_evidence_ref(
    data_dir: Path,
    raw_ref: dict[str, Any] | None,
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """按复合键只读解析一条证据引用，永不冒用它条告警证据。"""
    try:
        ref = validate_evidence_ref(raw_ref)
    except ValueError as exc:
        return json_safe(
            {
                "schema_version": "evidence_ref_v1",
                "resolution_status": "UNAVAILABLE",
                "reason": "invalid_evidence_ref:" + str(exc),
                "ref": raw_ref,
                "evidence_card": None,
                "frozen_summary": raw_ref.get("frozen_summary") if isinstance(raw_ref, dict) else {},
                "current_rule_version": UNKNOWN,
                "now_ms": now_ms,
                "readonly": True,
                "no_substitution": True,
            }
        )
    alerts = _read_alerts(data_dir)
    if ref.get("rule_version") == UNKNOWN and alerts:
        any_uid = any(str(a.get("uid") or "") == ref.get("uid") for a in alerts)
        if any_uid:
            return json_safe(
                {
                    "schema_version": "evidence_ref_v1",
                    "resolution_status": "UNAVAILABLE",
                    "reason": "legacy_unknown_evidence",
                    "ref": ref,
                    "evidence_card": None,
                    "frozen_summary": ref["frozen_summary"],
                    "current_rule_version": UNKNOWN,
                    "now_ms": now_ms,
                    "readonly": True,
                    "no_substitution": True,
                }
            )
    matched = next((a for a in alerts if _identity_match(a, ref)), None)
    # 规则版本核对：以当前规则指纹（若调用方提供）或引用时冻结版本为准。
    rule_id = ref.get("rule_id")
    current_version = UNKNOWN
    if isinstance(current_rules, dict) and rule_id:
        r = current_rules.get(rule_id)
        if isinstance(r, dict):
            current_version = rule_version(r)
    if current_version == UNKNOWN and matched is not None:
        current_version = str(matched.get("rule_version") or UNKNOWN)
    if matched is None:
        # 同 uid 已消失（裁剪/删除）或从未存在；即便同标的/同规则有新告警也绝不冒用。
        reason = "alert_pruned_or_absent" if alerts else "no_alerts_available"
        status = "EXPIRED_PRUNED"
    elif current_version != UNKNOWN and current_version != ref["rule_version"]:
        status = "RULE_VERSION_MISMATCH"
        reason = "rule_version_changed"
    else:
        normalized = normalize_event_evidence(matched)
        if normalized.get("rule_version") == UNKNOWN or normalized.get("evidence_schema_version") == UNKNOWN:
            status = "UNAVAILABLE"
            reason = "legacy_unknown_evidence"
        else:
            status = "RESOLVED"
            reason = "ok"

    if status not in RESOLUTION_STATUSES:  # pragma: no cover — 防御性断言
        raise RuntimeError(f"非法解析状态: {status}")

    return json_safe(
        {
            "schema_version": "evidence_ref_v1",
            "resolution_status": status,
            "reason": reason,
            "ref": ref,
            "evidence_card": _card(matched, matched) if status == "RESOLVED" and matched is not None else None,
            "frozen_summary": ref["frozen_summary"],
            "current_rule_version": current_version if current_version != UNKNOWN else UNKNOWN,
            "now_ms": now_ms,
            "readonly": True,
            "no_substitution": True,
        }
    )


def resolve_review(
    data_dir: Path,
    review: dict[str, Any],
    *,
    current_rules: dict[str, dict[str, Any]] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """回读复盘引用清单并逐条实时核验当前解析状态。"""
    resolved = [
        resolve_evidence_ref(data_dir, item, current_rules=current_rules, now_ms=now_ms)
        for item in (review.get("evidence_refs") or [])
    ]
    return json_safe(
        {
            **review,
            "resolved_refs": resolved,
            "resolution_counts": {
                s: sum(1 for r in resolved if r["resolution_status"] == s)
                for s in ("RESOLVED", "EXPIRED_PRUNED", "RULE_VERSION_MISMATCH", "UNAVAILABLE")
            },
            "readonly": True,
            "no_substitution": True,
        }
    )
