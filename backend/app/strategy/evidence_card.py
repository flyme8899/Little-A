"""只读「信号证据卡」统一 JSON 契约（``evidence_card_v1``）。

为后续 V9-S2 通用抽屉定标: 一张卡把「这条信号凭什么被看到」讲清楚, 且**全部只读**:

- 版本化: ``schema_version = "evidence_card_v1"``;
- 缺失即显式 ``unknown`` / ``null``, 绝不补零, 绝不带入合成假证据;
- 状态枚举对齐跨仓只读审计语义 ``PASS / WARN / BLOCK / INDETERMINATE``;
- 到期判定: ``expires_at = market_asof_ts + ttl``; 过期/陈旧进 ``blocks_and_missing.blocks``;
- 改参不继承: 事件记录的 ``rule_version`` 与当前规则指纹不一致 → 验证状态回落
  ``unknown`` 并记 ``rule_version_mismatch``;
- 纯内存: 不读不写文件, 不改写任何历史事件。

序列化用严格 JSON (``allow_nan=False``), 非有限浮点在构造期即被收敛为 ``unknown``。
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from typing import Any

from app.strategy.evidence_snapshot import (
    UNKNOWN,
    data_as_unknown,
    market_data_status,
    normalize_event_evidence,
    observation_mode,
    resolve_rule_validation,
    resolve_strategy_validation,
    rule_version,
)

EVIDENCE_CARD_SCHEMA_VERSION = "evidence_card_v1"
EVIDENCE_CARD_TTL_SECONDS = 900.0

#: 证据卡状态枚举（与跨仓只读审计的 PASS/WARN/BLOCK/INDETERMINATE 同词表）。
CARD_STATUSES: tuple[str, ...] = ("PASS", "WARN", "BLOCK", "INDETERMINATE")
CARD_PASS, CARD_WARN, CARD_BLOCK, CARD_INDETERMINATE = CARD_STATUSES

#: 需要外部证据源提供、缺失即 ``unknown`` 的字段（绝不补零/编造）。
REQUIRED_EVIDENCE_FIELDS: tuple[str, ...] = (
    "sample_purpose",
    "pool",
    "time_window",
    "executable_at",
    "cost_assumption",
    "benchmark_comparison",
)

BLOCK_STALE_MARKET_DATA = "stale_market_data"
BLOCK_EVIDENCE_EXPIRED = "evidence_expired"
MISSING_VALIDATION_UNKNOWN = "validation_status_unknown"
MISSING_RULE_VERSION_MISMATCH = "rule_version_mismatch"

#: 触发 WARN 的验证状态（与 ``validation_status.LABELS`` 同词表）。
_WARN_VALIDATION_STATUSES = frozenset({"reverse", "retired"})

#: 卡片字段全集（顺序固定, 便于对账夹具逐键比较）。
CARD_FIELDS: tuple[str, ...] = (
    "schema_version",
    "read_only",
    "rule_id",
    "rule_version",
    "market_asof_ts",
    "observation_mode",
    "evidence_schema_version",
    "sample_purpose",
    "pool",
    "time_window",
    "executable_at",
    "blocks_and_missing",
    "cost_assumption",
    "benchmark_comparison",
    "status",
    "expires_at",
    "validation_status",
    "validation_note",
    "episode",
    "episode_id",
    "event_ts",
    "stale",
)


def _evidence_value(value: Any) -> Any:
    if value is None:
        return UNKNOWN
    if isinstance(value, str):
        text = value.strip()
        return text if text else UNKNOWN
    safe = data_as_unknown(value)
    if safe in ({}, []):
        return UNKNOWN
    return safe


def _as_ts(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(float(value)) or float(value) <= 0:
        return None
    return int(value)


def build_evidence_card(
    event: Mapping[str, Any] | None = None,
    rule: Mapping[str, Any] | None = None,
    *,
    evidence: Mapping[str, Any] | None = None,
    now_ms: Any = None,
    validation_registry: Mapping[str, Mapping[str, Any]] | None = None,
    max_age_seconds: float = EVIDENCE_CARD_TTL_SECONDS,
    ttl_seconds: float = EVIDENCE_CARD_TTL_SECONDS,
) -> dict[str, Any]:
    """构造一张只读 ``evidence_card_v1`` 证据卡（不读文件、不改历史事件）。"""
    norm = normalize_event_evidence(event) if isinstance(event, Mapping) else None
    extra: Mapping[str, Any] = evidence if isinstance(evidence, Mapping) else {}

    rule_id = str((rule or {}).get("id") or "") if isinstance(rule, Mapping) else ""
    if not rule_id and norm is not None:
        rule_id = str(norm.get("rule_id") or "")

    current_version = rule_version(rule) if isinstance(rule, Mapping) else UNKNOWN
    recorded_version = norm["rule_version"] if norm is not None else UNKNOWN

    rule_version_mismatch = False
    if norm is not None:
        # 历史记录原样尊重: 事件缺 rule_version 就是 unknown, 不用当前规则回填。
        card_rule_version = recorded_version
        if recorded_version != UNKNOWN and current_version != UNKNOWN:
            rule_version_mismatch = recorded_version != current_version
    else:
        card_rule_version = current_version

    asof_raw = norm["market_asof_ts"] if norm is not None else None
    asof = _as_ts(asof_raw)
    now_ts = _as_ts(now_ms)

    if norm is not None:
        validation_status = norm["validation_status"]
        validation_note = norm["validation_note"]
    elif isinstance(rule, Mapping) and rule.get("type") == "strategy":
        registry = validation_registry if isinstance(validation_registry, dict) else None
        resolved_status, resolved_note, _reason = resolve_strategy_validation(
            rule, None, registry=registry
        )
        validation_status, validation_note = resolved_status, resolved_note
    elif isinstance(rule, Mapping):
        resolved_status, resolved_note, _reason = resolve_rule_validation(
            validation_registry if isinstance(validation_registry, Mapping) else {}, rule
        )
        validation_status, validation_note = resolved_status, resolved_note
    else:
        validation_status, validation_note = UNKNOWN, UNKNOWN

    if rule_version_mismatch:
        # 改参不继承: 旧参数的验证状态一律不许挂到新参数上。
        validation_status = UNKNOWN
        validation_note = UNKNOWN

    observation = (
        norm["observation_mode"] if norm is not None else observation_mode(
            (rule or {}).get("type") if isinstance(rule, Mapping) else None
        )
    )

    expires_at = int(asof + ttl_seconds * 1000) if asof is not None else UNKNOWN
    expired = expires_at != UNKNOWN and now_ts is not None and now_ts > expires_at
    freshness = (
        market_data_status(asof, now_ts, max_age_seconds=max_age_seconds)
        if (asof is not None and now_ts is not None)
        else UNKNOWN
    )
    stale = freshness == "stale"

    blocks: list[str] = []
    if stale:
        blocks.append(BLOCK_STALE_MARKET_DATA)
    if expired:
        blocks.append(BLOCK_EVIDENCE_EXPIRED)

    # 统一源: 六个核心证据字段先按同一规则解析 (extra 优先, 回退 event, 经 _evidence_value
    # 规范化), 卡片主体与 blocks_and_missing.missing 共用同一份 resolved, 杜绝
    # 「字段是 unknown 但 missing 漏列」的分裂。
    resolved_fields: dict[str, Any] = {}
    for field in REQUIRED_EVIDENCE_FIELDS:
        raw = extra.get(field)
        if raw is None and isinstance(event, Mapping):
            raw = event.get(field)
        resolved_fields[field] = _evidence_value(raw)

    missing: list[str] = []
    for field in REQUIRED_EVIDENCE_FIELDS:
        if resolved_fields[field] == UNKNOWN:
            missing.append(field)
    if asof is None:
        missing.append("market_asof_ts")
    if card_rule_version == UNKNOWN:
        missing.append("rule_version")
    if validation_status == UNKNOWN:
        missing.append(MISSING_VALIDATION_UNKNOWN)
    if rule_version_mismatch:
        missing.append(MISSING_RULE_VERSION_MISMATCH)

    if blocks:
        status = CARD_BLOCK
    elif missing:
        status = CARD_INDETERMINATE
    elif validation_status in _WARN_VALIDATION_STATUSES:
        status = CARD_WARN
    else:
        status = CARD_PASS

    card: dict[str, Any] = {
        "schema_version": EVIDENCE_CARD_SCHEMA_VERSION,
        "read_only": True,
        "rule_id": rule_id or UNKNOWN,
        "rule_version": card_rule_version,
        "market_asof_ts": asof if asof is not None else UNKNOWN,
        "observation_mode": observation,
        "evidence_schema_version": (
            norm["evidence_schema_version"] if norm is not None else UNKNOWN
        ),
        "sample_purpose": resolved_fields["sample_purpose"],
        "pool": resolved_fields["pool"],
        "time_window": resolved_fields["time_window"],
        "executable_at": resolved_fields["executable_at"],
        "blocks_and_missing": {"blocks": blocks, "missing": missing},
        "cost_assumption": resolved_fields["cost_assumption"],
        "benchmark_comparison": resolved_fields["benchmark_comparison"],
        "status": status,
        "expires_at": expires_at,
        "validation_status": validation_status,
        "validation_note": validation_note,
        "episode": norm["episode"] if norm is not None else UNKNOWN,
        "episode_id": norm["episode_id"] if norm is not None else UNKNOWN,
        "event_ts": _event_ts(norm),
        "stale": stale,
    }
    # 返回前递归兜底清洗: 任何非有限浮点/不可序列化值都收敛为 unknown,
    # 保证 json.dumps(allow_nan=False) 与 FastAPI 响应永不因 NaN/Inf 抛 500。
    return data_as_unknown(card)


def _event_ts(norm: Mapping[str, Any] | None) -> int | str:
    """事件时间戳: 仅有限数值可用, 非法/NaN/Inf 一律 unknown (不穿透到响应)。"""
    if norm is None:
        return UNKNOWN
    ts = _as_ts(norm.get("ts"))
    return ts if ts is not None else UNKNOWN


def card_to_json(card: Mapping[str, Any]) -> str:
    """严格 JSON 序列化（禁止 NaN/Infinity）: 对账夹具逐字节可比。"""
    return json.dumps(
        data_as_unknown(dict(card)),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
