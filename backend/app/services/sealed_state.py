"""封单（sealed）状态统一判定 — 涨停炸板 / 跌停翘板 / 梯队 / 看板 / 告警共用。

只有 ``confirmed`` 才产出有效封单量；``opened``（开板）显式清空旧封单量，
``unconfirmed``（sealed=None 未确认/未知）、``not_ready``（ready=False 数据未就绪）、
``stale``（age 超过新鲜度阈值，过期陈旧）分别归类，互不混同，也不与已开板混同。
所有消费 ``depth_service.get_sealed_map`` 的入口都走这里，保证三端口径一致。
"""
from __future__ import annotations

import math
from decimal import Decimal, InvalidOperation
from typing import Any

SEALED_STATE_CONFIRMED = "confirmed"
SEALED_STATE_OPENED = "opened"
SEALED_STATE_UNCONFIRMED = "unconfirmed"
SEALED_STATE_NOT_READY = "not_ready"
SEALED_STATE_STALE = "stale"
SEALED_STATES = frozenset({
    SEALED_STATE_CONFIRMED,
    SEALED_STATE_OPENED,
    SEALED_STATE_UNCONFIRMED,
    SEALED_STATE_NOT_READY,
    SEALED_STATE_STALE,
})

# 默认新鲜度阈值（秒）。depth_service 按实际轮询间隔给出 >= 此值的 ttl 并随 entry 下发。
DEFAULT_MAX_SEALED_AGE_SECONDS = 60.0

# 快照生命周期模式：只有 realtime 盘中新鲜快照可供实时告警消费。
SEALED_MODE_REALTIME = "realtime"
SEALED_MODE_NOON_FROZEN = "noon_frozen"
SEALED_MODE_POST_CLOSE_FINALIZED = "post_close_finalized"
SEALED_MODE_RESTORED_SNAPSHOT = "restored_snapshot"
SEALED_LIVE_ALERT_MODES = frozenset({SEALED_MODE_REALTIME})

UP_VOL_COL = "_sealed_vol_up"
DOWN_VOL_COL = "_sealed_vol_down"
UP_STATE_COL = "_sealed_state_up"
DOWN_STATE_COL = "_sealed_state_down"
UP_ALERTABLE_COL = "_sealed_alertable_up"
DOWN_ALERTABLE_COL = "_sealed_alertable_down"
SEALED_TEMP_COLUMNS = (
    UP_VOL_COL,
    DOWN_VOL_COL,
    UP_STATE_COL,
    DOWN_STATE_COL,
    UP_ALERTABLE_COL,
    DOWN_ALERTABLE_COL,
)


def _finite_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _positive_vol(value: Any) -> int | float | None:
    """有效封单量（手）；缺失 / 非正 / 非有限一律 None。"""
    num = _finite_number(value)
    if num is None or num <= 0:
        return None
    return int(num) if num.is_integer() else num


def decimal_exact(value: Any) -> Decimal | None:
    """把有限的数值转为精确 Decimal（阈值/金额比较用，避免二进制浮点尾差）。"""
    num = _finite_number(value)
    if num is None:
        return None
    try:
        return Decimal(str(value)) if not isinstance(value, Decimal) else value
    except (InvalidOperation, ValueError):
        try:
            return Decimal(str(num))
        except (InvalidOperation, ValueError):
            return None


def sealed_amount_decimal(vol: Any, price: Any) -> Decimal | None:
    """封单额（元）= 封单手数 × 100 × 同日未复权现价，精确 Decimal。

    任一因子缺失、非有限或 <= 0 时返回 None（禁止回退其它价格口径）。
    """
    vol_num = _finite_number(vol)
    price_num = _finite_number(price)
    if vol_num is None or vol_num <= 0 or price_num is None or price_num <= 0:
        return None
    vol_dec = decimal_exact(vol)
    price_dec = decimal_exact(price)
    if vol_dec is None or price_dec is None:
        return None
    return vol_dec * Decimal(100) * price_dec


def classify_sealed_entry(info: Any, *, max_age: float | None = None) -> dict:
    """把单只股票、单方向的封单信息归一为确定状态。

    返回 ``{"state", "sealed", "vol", "ready", "age", "alertable"}``:
    - state=confirmed: sealed=True 且就绪、未过期，保留有效封单量；
    - state=opened:    sealed=False 且就绪、未过期，封单量强制清空 None；
    - state=unconfirmed: sealed=None（待确认/未知），封单量 None；
    - state=not_ready: ready=False（数据未就绪），封单量 None；
    - state=stale:     age 超过新鲜度阈值（过期陈旧），封单量 None。
    已经带合法 ``state`` 的 entry 视为已判定结果（幂等）。
    """
    if not isinstance(info, dict):
        return {
            "state": SEALED_STATE_UNCONFIRMED,
            "sealed": None,
            "vol": None,
            "ready": False,
            "age": None,
            "alertable": False,
        }

    ready_raw = info.get("ready", True)
    ready = ready_raw is not False
    age = info.get("age")
    age_num = _finite_number(age)
    existing_state = info.get("state")
    alertable = info.get("alertable", True) is not False

    if max_age is not None:
        ttl_source = max_age
    else:
        ttl_source = info.get("ttl", DEFAULT_MAX_SEALED_AGE_SECONDS)
    ttl_num = _finite_number(ttl_source)
    stale = (
        info.get("stale") is True
        or (age_num is not None and ttl_num is not None and age_num > ttl_num)
    )

    if not ready:
        state = SEALED_STATE_NOT_READY
    elif existing_state in SEALED_STATES:
        state = existing_state
        if state == SEALED_STATE_CONFIRMED and stale:
            state = SEALED_STATE_STALE
    else:
        raw_sealed = info.get("sealed")
        if stale:
            state = SEALED_STATE_STALE
        elif raw_sealed is True:
            state = SEALED_STATE_CONFIRMED
        elif raw_sealed is False:
            state = SEALED_STATE_OPENED
        else:
            state = SEALED_STATE_UNCONFIRMED

    sealed_out = (
        True if state == SEALED_STATE_CONFIRMED
        else (False if state == SEALED_STATE_OPENED else None)
    )
    vol = _positive_vol(info.get("vol")) if state == SEALED_STATE_CONFIRMED else None
    return {
        "state": state,
        "sealed": sealed_out,
        "vol": vol,
        "ready": ready,
        "age": age,
        "alertable": alertable,
    }


def drop_sealed_columns(df):
    """移除历史残留的封单临时列，避免旧缓存触发告警。"""
    cols = [c for c in SEALED_TEMP_COLUMNS if c in df.columns]
    return df.drop(cols) if cols else df


def attach_sealed_columns(df, up_map: dict | None, down_map: dict | None, *, max_age: float | None = None):
    """把按方向分离的封单列注入 enriched 副本，供 ladder 告警/调试共用。

    注入列: ``_sealed_vol_up/_sealed_vol_down``（仅 confirmed 有值，其余 None）、
    ``_sealed_state_up/_sealed_state_down``（五态或 None=该方向无数据）与
    ``_sealed_alertable_up/_sealed_alertable_down``（是否实时可告警）。
    """
    import polars as pl

    up_map = up_map or {}
    down_map = down_map or {}
    df = drop_sealed_columns(df)
    syms = list(dict.fromkeys([*up_map.keys(), *down_map.keys()]))
    if not syms:
        return df

    rows = []
    for sym in syms:
        up = classify_sealed_entry(up_map.get(sym), max_age=max_age)
        down = classify_sealed_entry(down_map.get(sym), max_age=max_age)
        rows.append({
            "symbol": sym,
            UP_VOL_COL: up["vol"] if up["state"] == SEALED_STATE_CONFIRMED else None,
            DOWN_VOL_COL: down["vol"] if down["state"] == SEALED_STATE_CONFIRMED else None,
            UP_STATE_COL: up["state"] if sym in up_map else None,
            DOWN_STATE_COL: down["state"] if sym in down_map else None,
            UP_ALERTABLE_COL: up["alertable"] if sym in up_map else False,
            DOWN_ALERTABLE_COL: down["alertable"] if sym in down_map else False,
        })
    sealed_df = pl.DataFrame(rows, schema={
        "symbol": pl.Utf8,
        UP_VOL_COL: pl.Float64,
        DOWN_VOL_COL: pl.Float64,
        UP_STATE_COL: pl.Utf8,
        DOWN_STATE_COL: pl.Utf8,
        UP_ALERTABLE_COL: pl.Boolean,
        DOWN_ALERTABLE_COL: pl.Boolean,
    })
    return df.join(sealed_df, on="symbol", how="left")


def unadjusted_price_expr(df):
    """同日未复权现价表达式。

    只使用真实未复权 ``raw_close``；缺失列 / 缺失值 / 非正 / 非有限一律 None，
    绝不回退前复权 ``close``（无同日未复权证据时金额置空并禁止金额告警）。
    """
    import polars as pl

    if "raw_close" in df.columns:
        raw = pl.col("raw_close").cast(pl.Float64, strict=False)
        return pl.when(raw.is_not_null() & raw.is_finite() & (raw > 0)).then(raw).otherwise(None)
    return pl.lit(None, dtype=pl.Float64)
