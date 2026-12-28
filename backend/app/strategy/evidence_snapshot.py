"""监控事件证据快照与对抗状态机（只读、零 I/O）。

设计纪律（对齐主仓既有约定）:

- **纯内存、只读**: 本模块不读不写任何文件, 也不改写任何历史事件记录; 所有输入
  由调用方以普通 Python mapping 传入 (参照 cross-repo 只读审计模块的零接触做法)。
- **缺失即 unknown**: 旧事件缺失新字段时显式还原为 ``"unknown"``, 绝不补零、绝不
  静默填默认值伪装已验证。``normalize_event_evidence`` 只返回浅拷贝, 不改写入参。
- **改参不继承**: 规则关键参数的规范化指纹变化 (``rule_version`` 变化) 时, 旧版本
  记录的验证状态不得继承到新参数上, ``resolve_validation`` 明确回落 ``"unknown"``。
- **不放开推送与准入**: 本模块不参与 ``pushes`` / ``annotate_strategy_push`` 判定。
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Iterable, Mapping
from enum import Enum
from typing import Any

EVIDENCE_SCHEMA_VERSION = "evidence_snapshot_v1"
UNKNOWN = "unknown"

MODE_INTRADAY = "intraday_forming"
MODE_EOD = "eod_snapshot"
MODE_CALENDAR = "calendar_only"
OBSERVATION_MODES: tuple[str, ...] = (MODE_INTRADAY, MODE_EOD, MODE_CALENDAR, UNKNOWN)

#: 事件快照字段 (全部随事件 dict 落盘, 并经 GET /api/alerts 原样透传)。
SNAPSHOT_FIELDS: tuple[str, ...] = (
    "evidence_schema_version",
    "observation_mode",
    "rule_version",
    "market_asof_ts",
    "validation_status",
    "validation_note",
    "episode",
    "episode_id",
)

#: 规则里随运行/展示变化的易变键: 不进参数指纹 (改它们不该改 rule_version)。
_VOLATILE_RULE_KEYS = frozenset(
    {
        "created_at",
        "updated_at",
        "runtime_warning",
        "resolved_symbol_count",
        "last_triggered_at",
        "intraday_pool_status",
    }
)


def _json_safe(value: Any) -> Any:
    """把任意值收敛为严格 JSON 可序列化形态; 非有限浮点显式记为 unknown。"""
    if isinstance(value, Enum):
        return value.value
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else UNKNOWN
    if isinstance(value, Mapping):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (set, frozenset)):
        items = [_json_safe(v) for v in value]
        return sorted(items, key=lambda x: json.dumps(x, sort_keys=True, default=str))
    if isinstance(value, (list, tuple)):
        return [_json_safe(v) for v in value]
    return str(value)


def _text(value: Any) -> str:
    if isinstance(value, str):
        text = value.strip()
        if text:
            return text
    return UNKNOWN


def data_as_unknown(value: Any) -> Any:
    """公开版 ``_json_safe``: 非有限浮点等不可序列化值显式收敛为 ``unknown``。"""
    return _json_safe(value)


def _timestamp(value: Any) -> int | str:
    """毫秒时间戳; 缺失/非法显式 unknown (绝不补 0)。"""
    if value is None or isinstance(value, bool):
        return UNKNOWN
    if isinstance(value, (int, float)) and math.isfinite(float(value)) and float(value) > 0:
        return int(value)
    return UNKNOWN


def _episode_no(value: Any) -> int | str:
    if isinstance(value, bool) or not isinstance(value, int):
        return UNKNOWN
    return value if value >= 1 else UNKNOWN


def canonical_rule_params(rule: Mapping[str, Any] | None) -> dict[str, Any]:
    """规则的规范化参数 (去掉易变运行字段, 收敛数值/容器形态)。"""
    if not isinstance(rule, Mapping):
        return {}
    return {
        str(key): _json_safe(value)
        for key, value in rule.items()
        if str(key) not in _VOLATILE_RULE_KEYS
    }


def rule_version(rule: Mapping[str, Any] | None) -> str:
    """规则参数规范化指纹: ``rv1:<sha256 前 16 位>``; 无参数时 ``unknown``。"""
    params = canonical_rule_params(rule)
    if not params:
        return UNKNOWN
    raw = json.dumps(
        params,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return "rv1:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def observation_mode(source: Any) -> str:
    """观测模式: 交易日历类规则 ``calendar_only``, 其它盘中规则 ``intraday_forming``。"""
    src = str(source or "").strip().lower()
    if not src or src == UNKNOWN:
        return UNKNOWN
    if src == "date":
        return MODE_CALENDAR
    if src in {"eod", "daily"}:
        return MODE_EOD
    return MODE_INTRADAY


def build_event_snapshot(
    rule: Mapping[str, Any] | None,
    source: Any,
    *,
    market_asof_ts: Any = None,
    validation_status: Any = None,
    validation_note: Any = None,
    episode: Any = None,
    episode_id: Any = None,
) -> dict[str, Any]:
    """构造单个事件的只读证据快照字段 (缺失一律显式 unknown)。"""
    return {
        "evidence_schema_version": EVIDENCE_SCHEMA_VERSION,
        "observation_mode": observation_mode(source),
        "rule_version": rule_version(rule),
        "market_asof_ts": _timestamp(market_asof_ts),
        "validation_status": _text(validation_status),
        "validation_note": _text(validation_note),
        "episode": _episode_no(episode),
        "episode_id": _text(episode_id),
    }


def _normalize_field(field: str, value: Any) -> Any:
    if field == "evidence_schema_version":
        return _text(value)
    if field == "observation_mode":
        text = _text(value)
        return text if text in OBSERVATION_MODES else UNKNOWN
    if field == "market_asof_ts":
        return _timestamp(value)
    if field == "episode":
        return _episode_no(value)
    return _text(value)


def normalize_event_evidence(event: Mapping[str, Any] | None) -> dict[str, Any]:
    """历史读取兼容: 返回浅拷贝, 缺失的新字段显式还原为 ``unknown``。

    绝不改写入参 (旧记录只读还原); 也不回写任何字段到磁盘。
    注意: 只补 :data:`SNAPSHOT_FIELDS`, 不触碰 ``bar_state`` / ``evidence_class``
    等既有展示字段 (旧记录缺失它们时前端本就不渲染徽章)。
    """
    base: dict[str, Any] = dict(event) if isinstance(event, Mapping) else {}
    for field in SNAPSHOT_FIELDS:
        base[field] = _normalize_field(field, base.get(field))
    return base


def record_validation(
    registry: dict[str, dict[str, Any]],
    rule: Mapping[str, Any] | None,
    validation_status: Any,
    validation_note: Any = None,
) -> dict[str, Any]:
    """把一次验证状态登记到内存注册表, 绑定当时的 rule_version。"""
    rule_id = str(rule.get("id") or "") if isinstance(rule, Mapping) else ""
    status = _text(validation_status)
    if not rule_id or status == UNKNOWN:
        return {"recorded": False, "reason": "missing_rule_id_or_status"}
    entry = {
        "rule_id": rule_id,
        "rule_version": rule_version(rule),
        "validation_status": status,
        "validation_note": _text(validation_note),
    }
    registry[rule_id] = entry
    return {"recorded": True, **entry}


def resolve_validation(
    registry: Mapping[str, Mapping[str, Any]] | None,
    rule_id: Any,
    current_rule_version: Any,
) -> tuple[str, str, str]:
    """按当前 rule_version 解析可用验证状态, 返回 ``(status, note, reason)``。

    改参不继承: 登记的 rule_version 与当前不一致时回落 ``unknown``。
    """
    key = str(rule_id or "").strip()
    if not key or not isinstance(registry, Mapping):
        return UNKNOWN, UNKNOWN, "no_recorded_validation"
    entry = registry.get(key)
    if not isinstance(entry, Mapping):
        return UNKNOWN, UNKNOWN, "no_recorded_validation"
    recorded = _text(entry.get("rule_version"))
    current = _text(current_rule_version)
    if recorded == UNKNOWN or current == UNKNOWN:
        return UNKNOWN, UNKNOWN, "rule_version_unknown"
    if recorded != current:
        return UNKNOWN, UNKNOWN, "rule_version_changed"
    return (
        _text(entry.get("validation_status")),
        _text(entry.get("validation_note")),
        "ok",
    )


def resolve_rule_validation(
    registry: Mapping[str, Mapping[str, Any]] | None,
    rule: Mapping[str, Any] | None,
) -> tuple[str, str, str]:
    """``resolve_validation`` 的规则对象便捷入口。"""
    rule_id = rule.get("id") if isinstance(rule, Mapping) else None
    return resolve_validation(registry, rule_id, rule_version(rule))


def market_data_status(
    asof_ts: Any,
    now_ms: Any,
    *,
    max_age_seconds: float = 900.0,
) -> str:
    """行情/快照新鲜度: ``fresh`` / ``stale`` / ``unknown`` (时间戳不明即不可判)。"""
    ts = _timestamp(asof_ts)
    if ts == UNKNOWN or isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)):
        return UNKNOWN
    if not math.isfinite(float(now_ms)):
        return UNKNOWN
    age_seconds = (float(now_ms) - float(ts)) / 1000.0
    return "stale" if age_seconds > max_age_seconds else "fresh"


class EpisodeTracker:
    """风险 episode 状态机: 同一风险解除后复发必须记为新的 episode。

    键为 ``(rule_id, subject, namespace)``; 状态机只在内存里。语义:

    - 首次 active → episode 1, ``recurred=False``;
    - 持续 active → 幂等地返回同一个 episode (不递增);
    - active=False → 置 resolved (再收到 False 幂等);
    - resolved 之后再次 active → episode+1, ``recurred=True``,
      ``episode_id`` 与旧 episode 不同 (不沿用旧已解除快照)。
    """

    def __init__(self) -> None:
        self._state: dict[tuple[str, str, str], dict[str, Any]] = {}

    @staticmethod
    def _episode_id(rule_id: str, subject: str, namespace: str, episode: int) -> str:
        return f"{rule_id}:{subject}:{namespace}:e{episode}"

    def _view(
        self,
        rule_id: str,
        subject: str,
        namespace: str,
        state: Mapping[str, Any],
    ) -> dict[str, Any]:
        episode = int(state["episode"])
        return {
            "episode": episode,
            "episode_id": self._episode_id(rule_id, subject, namespace, episode),
            "state": "active" if state.get("active") else "resolved",
            "recurred": bool(state.get("recurred")),
            "opened_at": state.get("opened_at"),
            "resolved_at": state.get("resolved_at"),
        }

    def observe(
        self,
        *,
        rule_id: Any,
        subject: Any,
        namespace: Any = "alert",
        active: bool,
        now: float | None = None,
    ) -> dict[str, Any]:
        rid, sub, ns = str(rule_id or ""), str(subject or ""), str(namespace or "alert")
        key = (rid, sub, ns)
        state = self._state.get(key)
        if active:
            if state is None:
                state = {
                    "episode": 1,
                    "active": True,
                    "recurred": False,
                    "opened_at": now,
                    "resolved_at": None,
                }
                self._state[key] = state
            elif not state.get("active"):
                state["episode"] = int(state["episode"]) + 1
                state["active"] = True
                state["recurred"] = True
                state["opened_at"] = now
                state["resolved_at"] = None
            return self._view(rid, sub, ns, state)
        if state is None:
            return {
                "episode": UNKNOWN,
                "episode_id": UNKNOWN,
                "state": "idle",
                "recurred": False,
                "opened_at": None,
                "resolved_at": None,
            }
        if state.get("active"):
            state["active"] = False
            state["resolved_at"] = now
        return self._view(rid, sub, ns, state)

    def resolve_missing(
        self,
        *,
        rule_id: Any,
        namespace: Any,
        active_subjects: Iterable[str],
        now: float | None = None,
    ) -> list[dict[str, Any]]:
        """把本轮未再命中的既有 subject 置为 resolved (风险解除)。"""
        rid, ns = str(rule_id or ""), str(namespace or "alert")
        alive = {str(s) for s in active_subjects}
        resolved: list[dict[str, Any]] = []
        for (key_rule, subject, key_ns), state in list(self._state.items()):
            if key_rule != rid or key_ns != ns or not state.get("active"):
                continue
            if subject in alive:
                continue
            resolved.append(self.observe(rule_id=rid, subject=subject, namespace=ns, active=False, now=now))
        return resolved

    def state_of(self, *, rule_id: Any, subject: Any, namespace: Any = "alert") -> dict[str, Any]:
        rid, sub, ns = str(rule_id or ""), str(subject or ""), str(namespace or "alert")
        state = self._state.get((rid, sub, ns))
        if state is None:
            return {"episode": UNKNOWN, "episode_id": UNKNOWN, "state": "idle", "recurred": False}
        return self._view(rid, sub, ns, state)


class EventReplayLedger:
    """旧事件重放账本: 按事件身份幂等, 重复重放不叠加、不污染新状态。

    身份优先取 ``uid``; 老记录缺 ``uid`` 时按 ``(ts, rule_id, source, type,
    symbol, message)`` 规范化指纹。入账时只做只读归一化 (缺字段 → unknown)。
    """

    def __init__(self) -> None:
        self._seen: dict[str, dict[str, Any]] = {}
        self._order: list[str] = []

    @staticmethod
    def identity(event: Mapping[str, Any]) -> str:
        uid = event.get("uid")
        if isinstance(uid, str) and uid.strip():
            return f"uid:{uid.strip()}"
        core = {
            key: event.get(key)
            for key in ("ts", "rule_id", "source", "type", "symbol", "message")
        }
        raw = json.dumps(
            _json_safe(core),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
        return "fp:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]

    def ingest(self, event: Mapping[str, Any]) -> dict[str, Any]:
        normalized = normalize_event_evidence(event)
        ident = self.identity(normalized)
        if ident in self._seen:
            return {
                "accepted": False,
                "duplicate": True,
                "identity": ident,
                "event": self._seen[ident],
            }
        self._seen[ident] = normalized
        self._order.append(ident)
        return {
            "accepted": True,
            "duplicate": False,
            "identity": ident,
            "event": normalized,
        }

    def events(self) -> list[dict[str, Any]]:
        return [self._seen[ident] for ident in self._order]

    def __len__(self) -> int:
        return len(self._order)

    def __contains__(self, event: Mapping[str, Any]) -> bool:
        return self.identity(event) in self._seen


class DataFreshnessTracker:
    """陈旧数据恢复状态机: 陈旧/不可判 → 恢复新鲜 → 正常重新判定且不继承旧陈旧态。"""

    def __init__(self, *, max_age_seconds: float = 900.0) -> None:
        self._max_age_seconds = float(max_age_seconds)
        self._state: dict[tuple[str, ...], dict[str, Any]] = {}

    def observe(
        self,
        key: tuple[str, ...] | str,
        *,
        asof_ts: Any,
        now_ms: Any,
        max_age_seconds: float | None = None,
    ) -> dict[str, Any]:
        state_key = (key,) if isinstance(key, str) else tuple(str(k) for k in key)
        limit = self._max_age_seconds if max_age_seconds is None else float(max_age_seconds)
        status = market_data_status(asof_ts, now_ms, max_age_seconds=limit)
        previous = self._state.get(state_key, {}).get("state", "idle")
        recovered = status == "fresh" and previous in ("stale", "unknown")
        entry = {
            "state": status,
            "previous": previous,
            "stale": status == "stale",
            "undecidable": status == UNKNOWN,
            "recovered": recovered,
        }
        self._state[state_key] = entry
        return dict(entry)

    def state_of(self, key: tuple[str, ...] | str) -> str:
        state_key = (key,) if isinstance(key, str) else tuple(str(k) for k in key)
        return str(self._state.get(state_key, {}).get("state", "idle"))
