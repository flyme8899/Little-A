"""V9-S3a ETF 中心日频版纯只读查询与聚合服务。

只读取本地既有落盘数据（kline_etf_daily / fund_flow/etf_shares / adj_factor_etf /
etf_meta / news.sqlite 的 etf_flow），复用 fund_flow.query / etf_inflow / etf_meta /
store 的只读口径；零写盘、零外部网络请求、零新增外部依赖。

三个资金/份额口径物理分列，绝不混列或相互覆盖：
- exchange_reported_shares: 交易所实披份额变动（份）
- derived_estimate: 份额 × 收盘价派生估算净流入（亿元）
- article_authoritative: 领航者稿件权威净流入（亿元）
缺失一律 None，绝不补零。
"""
from __future__ import annotations

import math
import re
from datetime import timedelta
from itertools import pairwise
from pathlib import Path
from typing import Any

import polars as pl

from app.fund_flow import etf_inflow, etf_meta
from app.fund_flow import query as ff_query
from app.market_time import cn_today
from app.services.json_safe import json_safe

SCHEMA_VERSION = "etf_center_v1"
DATA_FREQUENCY = "daily_t0_post_close"
DEFERRED_CAPABILITIES = [
    "intraday_iopv_premium_discount",
    "intraday_minute_style_thermometer",
]
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ETF_CODE_RE = re.compile(r"^\d{6}$")
_SORT_FIELDS = frozenset({
    "amount", "pct_chg", "shares", "change_1d", "change_5d", "change_20d",
})
_SHARE_WINDOWS = (1, 5, 20)


def _data_dir(data_dir: Path | None) -> Path:
    if data_dir is not None:
        return Path(data_dir)
    from app.config import settings
    return Path(settings.data_dir)


def _finite(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _safe(value: Any) -> Any:
    return json_safe(value, coerce=True)


def _meta(root: Path) -> dict[str, dict]:
    return etf_meta.load_index(root)


def _display_name(code: str, stored: Any, meta: dict[str, dict]) -> str:
    info = meta.get(code) or {}
    return (
        str(info.get("short_name") or info.get("full_name") or "")
        or (str(stored).strip() if stored is not None else "")
        or code
    )


def _category(code: str, meta: dict[str, dict]) -> str | None:
    info = meta.get(code) or {}
    idx = str(info.get("index_code") or "").strip()
    return idx or None


def _partition_path(root: Path, dataset: str, day: str) -> Path:
    if dataset == "fund_flow/etf_shares":
        return root / "fund_flow" / dataset / f"date={day}" / "part.parquet"
    return root / dataset / f"date={day}" / "part.parquet"


def _partition_dir(root: Path, dataset: str) -> Path:
    if dataset == "fund_flow/etf_shares":
        return root / "fund_flow" / dataset
    return root / dataset


def _partition(root: Path, dataset: str, day: str) -> pl.DataFrame | None:
    path = _partition_path(root, dataset, day)
    if not path.is_file():
        return None
    try:
        return pl.read_parquet(path)
    except Exception:  # noqa: BLE001 - 坏分区不可把只读接口打成 500
        return None


def _partition_dates(root: Path, dataset: str) -> list[str]:
    base = _partition_dir(root, dataset)
    if not base.is_dir():
        return []
    out: list[str] = []
    for item in base.iterdir():
        if item.is_dir() and item.name.startswith("date="):
            day = item.name[5:]
            if _DATE_RE.fullmatch(day) and (item / "part.parquet").is_file():
                out.append(day)
    return sorted(out)


def _kline_map(root: Path, day: str) -> dict[str, dict[str, Any]]:
    frame = _partition(root, "kline_etf_daily", day)
    if frame is None or frame.is_empty():
        return {}
    sym_col = "symbol" if "symbol" in frame.columns else ("code" if "code" in frame.columns else None)
    if sym_col is None:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for row in frame.iter_rows(named=True):
        raw_code = str(row.get(sym_col) or "").strip().upper()
        code = raw_code.split(".")[0] if "." in raw_code else raw_code
        if not _ETF_CODE_RE.fullmatch(code):
            continue
        close = _finite(row.get("close"))
        prev_close = _finite(row.get("prev_close"))
        pct_chg = _finite(row.get("pct_chg"))
        if pct_chg is None and close is not None and prev_close not in (None, 0.0):
            pct_chg = (close / prev_close - 1.0) * 100.0
        out[code] = {
            "symbol": code,
            "close": close,
            "pct_chg": pct_chg,
            "amount": _finite(row.get("amount")),
            "volume": _finite(row.get("volume")),
            "kline_trade_date": day,
        }
    return out


def _shares_map(root: Path, day: str) -> dict[str, float | None]:
    frame = _partition(root, "fund_flow/etf_shares", day)
    if frame is None or frame.is_empty() or "code" not in frame.columns or "shares" not in frame.columns:
        return {}
    out: dict[str, float | None] = {}
    for code, shares in frame.select("code", "shares").iter_rows():
        text = str(code or "").strip()
        if _ETF_CODE_RE.fullmatch(text):
            out[text] = _finite(shares)
    return out


def _baseline_days(root: Path, day: str) -> dict[int, str | None]:
    """份额窗口基准日：按已落盘份额日序列取前 1 / 5 / 20 份，缺窗口显式 None。"""
    dates = _partition_dates(root, "fund_flow/etf_shares")
    dates = [d for d in dates if d <= day]
    return {
        1: dates[-2] if len(dates) >= 2 else None,
        5: dates[-6] if len(dates) >= 6 else None,
        20: dates[-21] if len(dates) >= 21 else None,
    }


def _shares_payload(
    code: str,
    shares: float | None,
    changes: dict[int, float | None],
    as_of: str | None,
) -> dict[str, Any]:
    missing = (
        "no_etf_shares_partition"
        if as_of is None
        else ("shares_value_missing" if shares is None else None)
    )
    return {
        "shares": shares,
        "change_1d": changes.get(1),
        "change_5d": changes.get(5),
        "change_20d": changes.get(20),
        "as_of_trade_date": as_of,
        "source_kind": "exchange_reported_shares",
        "missing_reason": missing,
    }


def _derived_inflows(root: Path, day: str) -> dict[str, dict[str, float | None]]:
    """份额×收盘价派生估算净流入（亿元）；按已落盘相邻份额日计算，缺日/缺收盘留空。"""
    dates = [d for d in _partition_dates(root, "fund_flow/etf_shares") if d <= day]
    if len(dates) < 2:
        return {}
    steps: list[tuple[str, str, float | None]] = []
    for prev, cur in pairwise(dates):
        prev_shares = _shares_map(root, prev)
        cur_shares = _shares_map(root, cur)
        closes = _kline_map(root, cur)
        for code, now in cur_shares.items():
            before = prev_shares.get(code)
            close = closes.get(code, {}).get("close")
            if before is None or now is None or close is None or close <= 0:
                continue
            steps.append((code, cur, (now - before) * close / 1e8))
    out: dict[str, dict[str, float | None]] = {}
    for code in {s[0] for s in steps}:
        series = [value for c, _, value in steps if c == code]
        out[code] = {
            "net_inflow_1d": series[-1] if series else None,
            "net_inflow_5d": sum(series[-5:]) if len(series) >= 5 else None,
            "net_inflow_20d": sum(series[-20:]) if len(series) >= 20 else None,
        }
    return out


def _derived_payload(inflows: dict[str, float | None], as_of: str | None) -> dict[str, Any]:
    has_any = any(inflows.get(key) is not None for key in ("net_inflow_1d", "net_inflow_5d", "net_inflow_20d"))
    return {
        "inflow_1d_yi": inflows.get("net_inflow_1d"),
        "inflow_5d_yi": inflows.get("net_inflow_5d"),
        "inflow_20d_yi": inflows.get("net_inflow_20d"),
        "provenance": "fund_flow_shares_x_close",
        "source_kind": "derived_estimate",
        "missing_reason": None if has_any else "no_derived_inflow_sample",
    }


def _article_payload(article: dict[str, float | None]) -> dict[str, Any]:
    has_any = any(article.get(key) is not None for key in ("flow_net", "flow_net_5d", "flow_net_20d"))
    return {
        "flow_net": article.get("flow_net"),
        "flow_net_5d": article.get("flow_net_5d"),
        "flow_net_20d": article.get("flow_net_20d"),
        "flow_diverged": article.get("flow_diverged") if has_any else None,
        "source_kind": "article_authoritative",
        "missing_reason": None if has_any else "no_article_authoritative_flow",
    }


def _common_meta(as_of_trade_date: str | None) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "data_frequency": DATA_FREQUENCY,
        "as_of_trade_date": as_of_trade_date,
        "deferred_capabilities": list(DEFERRED_CAPABILITIES),
    }


def _share_change_code(
    code: str,
    shares: float | None,
    baselines: dict[int, dict[str, float]],
    baseline_days: dict[int, str | None],
    rebase: dict[str, list[tuple[str, float]]],
    day: str,
) -> dict[int, float | None]:
    out: dict[int, float | None] = {}
    for window in _SHARE_WINDOWS:
        base = baselines.get(window, {}).get(code)
        base_day = baseline_days.get(window)
        if shares is None or base is None or base_day is None:
            out[window] = None
            continue
        scale = 1.0
        for record_day, factor in rebase.get(code, []):
            if base_day < record_day <= day and factor > 0:
                scale *= factor
        out[window] = shares - base * scale
    return out


def ranking(
    *,
    root: Path,
    trade_date: str | None = None,
    sort_by: str = "amount",
    order: str = "desc",
    category: str | None = None,
    q: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    kline_dates = _partition_dates(root, "kline_etf_daily")
    share_dates = _partition_dates(root, "fund_flow/etf_shares")
    all_dates = sorted(set(kline_dates) | set(share_dates))
    if not all_dates:
        return {
            **_common_meta(None),
            "total": 0,
            "covered_etf_count": 0,
            "items": [],
        }
    day = trade_date or all_dates[-1]
    if trade_date is not None and trade_date not in all_dates:
        return {**_common_meta(day), "total": 0, "covered_etf_count": 0, "items": []}

    klines = _kline_map(root, day)
    shares = _shares_map(root, day)
    codes = sorted(set(klines) | set(shares))
    if not codes:
        return {**_common_meta(day), "total": 0, "covered_etf_count": 0, "items": []}

    meta = _meta(root)
    share_day = day if day in share_dates else None
    baseline_days: dict[int, str | None] = {}
    baselines: dict[int, dict[str, float]] = {}
    rebase: dict[str, list[tuple[str, float]]] = {}
    if share_day is not None:
        baseline_days = _baseline_days(root, day)
        baselines = {w: (_shares_map(root, base_day) if base_day else {}) for w, base_day in baseline_days.items()}
        rebase = ff_query._rebase_factors_for_windows(root, baseline_days, day)
    inflows = _derived_inflows(root, day)
    raw_articles = etf_inflow.navigator_by_code(root, day)
    articles = {
        code: {
            "flow_net": vals.get("net_1d"),
            "flow_net_5d": vals.get("net_5d"),
            "flow_net_20d": vals.get("net_20d"),
            "flow_diverged": None,
        }
        for code, vals in raw_articles.items()
    }

    items: list[dict[str, Any]] = []
    for code in codes:
        bar = klines.get(code, {})
        name = _display_name(code, None, meta)
        cat = _category(code, meta)
        current_shares = shares.get(code) if share_day is not None else None
        changes = (
            _share_change_code(code, current_shares, baselines, baseline_days, rebase, day)
            if share_day is not None else {1: None, 5: None, 20: None}
        )
        items.append({
            "symbol": code,
            "name": name,
            "category": cat,
            "close": bar.get("close"),
            "pct_chg": bar.get("pct_chg"),
            "amount": bar.get("amount"),
            "volume": bar.get("volume"),
            "kline_trade_date": bar.get("kline_trade_date"),
            "exchange_reported_shares": _shares_payload(code, current_shares, changes, share_day),
            "derived_estimate": _derived_payload(inflows.get(code) or {}, share_day),
            "article_authoritative": _article_payload(articles.get(code) or {}),
        })

    if category:
        needle = category.strip().lower()
        items = [item for item in items if needle in (item["category"] or "").lower()]
    if q:
        needle = q.strip().lower()
        items = [
            item for item in items
            if needle in item["symbol"].lower() or needle in (item["name"] or "").lower()
        ]

    def sort_key(item: dict[str, Any]) -> tuple[int, float, str]:
        def raw_value() -> float | None:
            if sort_by in ("amount", "pct_chg", "shares"):
                return item.get(sort_by)
            return item["exchange_reported_shares"].get(sort_by)
        val = _finite(raw_value())
        # nulls last 无论 asc / desc；次级键 symbol 升序保证确定性
        if val is None:
            return (1, 0.0, item["symbol"])
        primary = -val if order == "desc" else val
        return (0, primary, item["symbol"])

    items.sort(key=sort_key)
    total = len(items)
    return _safe({
        **_common_meta(day),
        "total": total,
        "covered_etf_count": total,
        "items": items[offset:offset + limit],
    })


def _percentile(values: list[float], current: float) -> float:
    """经验分位 0..1：小于等于当前值的样本比例（并列取中点）。"""
    ordered = sorted(values)
    below = sum(1 for value in ordered if value < current)
    equal = sum(1 for value in ordered if value == current)
    if not ordered:
        return 0.0
    return (below + 0.5 * equal) / len(ordered)


def hot(
    *,
    root: Path,
    trade_date: str | None = None,
    window_days: int = 20,
    limit: int = 30,
) -> dict[str, Any]:
    dates = _partition_dates(root, "kline_etf_daily")
    if not dates:
        return _safe({
            **_common_meta(None),
            "sample_window_days": window_days,
            "covered_etf_count": 0,
            "minute_hot_status": "UNOBSERVABLE_SAMPLING_GAP",
            "methodology": {
                "formula": "0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct",
                "weights": {"amount_percentile": 0.6, "share_change_abs_rank_pct": 0.4},
                "min_history_days": 5,
                "missing_policy": "任一核心分项缺失则 hot_score=null 且 unobservable_reason=UNOBSERVABLE_SAMPLING_GAP，绝不补零",
                "sources": ["kline_etf_daily", "fund_flow/etf_shares"],
                "forbidden_sources": ["/api/news/hot", "/api/news/mx-hot"],
            },
            "items": [],
        })
    day = trade_date or dates[-1]
    if trade_date is not None and trade_date not in dates:
        return _safe({
            **_common_meta(day),
            "sample_window_days": window_days,
            "covered_etf_count": 0,
            "minute_hot_status": "UNOBSERVABLE_SAMPLING_GAP",
            "methodology": {
                "formula": "0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct",
                "weights": {"amount_percentile": 0.6, "share_change_abs_rank_pct": 0.4},
                "min_history_days": 5,
                "sources": ["kline_etf_daily", "fund_flow/etf_shares"],
            },
            "items": [],
        })
    history = [d for d in dates if d <= day][-window_days:]
    history_klines = {d: _kline_map(root, d) for d in history}
    current = history_klines.get(day, {})
    meta = _meta(root)

    amount_hist: dict[str, list[float]] = {}
    for d in history:
        for code, bar in history_klines.get(d, {}).items():
            amount = bar.get("amount")
            if amount is not None:
                amount_hist.setdefault(code, []).append(amount)

    share_dates = _partition_dates(root, "fund_flow/etf_shares")
    share_day = day if day in share_dates else None
    current_shares = _shares_map(root, day) if share_day else {}
    baseline_days: dict[int, str | None] = {}
    baselines: dict[int, dict[str, float]] = {}
    rebase: dict[str, list[tuple[str, float]]] = {}
    changes: dict[str, float | None] = {}
    if share_day is not None:
        baseline_days = _baseline_days(root, day)
        baselines = {w: (_shares_map(root, base_day) if base_day else {}) for w, base_day in baseline_days.items()}
        rebase = ff_query._rebase_factors_for_windows(root, baseline_days, day)
        changes = {
            code: _share_change_code(code, current_shares.get(code), baselines, baseline_days, rebase, day).get(1)
            for code in current_shares
        }
    abs_values = sorted(abs(v) for v in changes.values() if v is not None)

    items: list[dict[str, Any]] = []
    for code in sorted(current):
        values = amount_hist.get(code, [])
        amount = current[code].get("amount")
        pct = (
            _percentile(values, amount)
            if len(values) >= 3 and amount is not None
            else None
        )
        change_1d = changes.get(code)
        abs_pct = None
        if change_1d is not None and abs_values:
            abs_pct = _percentile(abs_values, abs(change_1d))
        unobservable = pct is None or abs_pct is None
        score = None if unobservable else round(0.6 * pct + 0.4 * abs_pct, 6)
        items.append({
            "symbol": code,
            "name": _display_name(code, None, meta),
            "amount_percentile": pct,
            "share_change_1d": change_1d,
            "share_change_abs_rank_pct": abs_pct,
            "hot_score": score,
            "unobservable_reason": "UNOBSERVABLE_SAMPLING_GAP" if unobservable else None,
        })

    def hot_key(item: dict[str, Any]) -> tuple[int, float, str]:
        score = item["hot_score"]
        if score is None:
            return (1, 0.0, item["symbol"])
        return (0, -score, item["symbol"])

    items.sort(key=hot_key)
    return _safe({
        **_common_meta(day),
        "sample_window_days": len(history),
        "covered_etf_count": len(items),
        "minute_hot_status": "UNOBSERVABLE_SAMPLING_GAP",
        "methodology": {
            "formula": "0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct",
            "weights": {"amount_percentile": 0.6, "share_change_abs_rank_pct": 0.4},
            "min_history_days": 5,
            "missing_policy": "任一核心分项缺失则 hot_score=null 且 unobservable_reason=UNOBSERVABLE_SAMPLING_GAP，绝不补零",
            "sources": ["kline_etf_daily", "fund_flow/etf_shares"],
            "forbidden_sources": ["/api/news/hot", "/api/news/mx-hot"],
        },
        "items": items[:limit],
    })


def compare(
    *,
    root: Path,
    symbols: list[str],
    weights: list[float] | None = None,
    days: int = 60,
) -> dict[str, Any]:
    normalized_weights = None
    if weights is not None:
        total = sum(weights)
        normalized_weights = {
            sym: round(w / total, 10) for sym, w in zip(symbols, weights, strict=True)
        }
    dates = _partition_dates(root, "kline_etf_daily")[-days:]
    daily = {d: _kline_map(root, d) for d in dates}
    common = [d for d in dates if all(sym in daily[d] and daily[d][sym]["close"] is not None for sym in symbols)]
    base_trade_date = common[0] if common else None
    meta = _meta(root)
    share_dates = sorted(_partition_dates(root, "fund_flow/etf_shares"))

    series: list[dict[str, Any]] = []
    base_prices: dict[str, float] = {}
    if base_trade_date is not None:
        base_prices = {sym: daily[base_trade_date][sym]["close"] for sym in symbols}
        for d in dates:
            if d < base_trade_date:
                continue
            prices = {sym: daily[d].get(sym, {}).get("close") for sym in symbols}
            nav = {
                sym: (prices[sym] / base_prices[sym] if prices[sym] is not None and base_prices[sym] not in (None, 0.0) else None)
                for sym in symbols
            }
            if normalized_weights is not None and all(nav.get(sym) is not None for sym in symbols):
                portfolio_nav = sum(nav[sym] * normalized_weights[sym] for sym in symbols)
            else:
                portfolio_nav = None
            shares = {}
            if d in share_dates:
                current_shares = _shares_map(root, d)
                shares = {sym: current_shares.get(sym) for sym in symbols}
            else:
                shares = {sym: None for sym in symbols}
            series.append({
                "trade_date": d,
                "prices": prices,
                "normalized_nav": nav,
                "portfolio_nav": portfolio_nav,
                "shares": shares,
            })

    # 份额期变化：首个落盘份额 → 最后落盘份额（缺失为 null）
    period_start_shares = _shares_map(root, share_dates[0]) if share_dates else {}
    period_end_shares = _shares_map(root, share_dates[-1]) if share_dates else {}
    summary: list[dict[str, Any]] = []
    for sym in symbols:
        closes = [
            (row["trade_date"], row["prices"][sym])
            for row in series if row["prices"].get(sym) is not None
        ]
        valid_days = len(closes)
        total_return_pct = None
        max_drawdown_pct = None
        if valid_days >= 2 and closes[0][1] not in (None, 0.0):
            total_return_pct = (closes[-1][1] / closes[0][1] - 1.0) * 100.0
            peak = closes[0][1]
            mdd = 0.0
            for _, price in closes:
                peak = max(peak, price)
                if peak > 0:
                    mdd = min(mdd, (price / peak - 1.0) * 100.0)
            max_drawdown_pct = mdd
        amounts = [
            daily[d][sym]["amount"] for d in dates
            if sym in daily[d] and daily[d][sym]["amount"] is not None
        ]
        start_share = period_start_shares.get(sym)
        end_share = period_end_shares.get(sym)
        summary.append({
            "symbol": sym,
            "name": _display_name(sym, None, meta),
            "valid_days": valid_days,
            "total_return_pct": total_return_pct,
            "max_drawdown_pct": max_drawdown_pct,
            "avg_daily_amount": (sum(amounts) / len(amounts)) if amounts else None,
            "share_change_period": (
                (end_share - start_share)
                if start_share is not None and end_share is not None
                else None
            ),
        })

    return _safe({
        **_common_meta(dates[-1] if dates else None),
        "symbols": symbols,
        "weights": weights,
        "normalized_weights": normalized_weights,
        "cost_included": False,
        "methodology_note": "纯日频收盘归一对比，不含交易成本、滑点与申赎费用，不构成实盘收益",
        "base_trade_date": base_trade_date,
        "missing_reason": None if base_trade_date is not None else "no_common_valid_trade_date",
        "series": series,
        "summary": summary,
    })


def _dataset_stat(root: Path, rel: str, trading_dates: list[str], extra_note: str = "") -> dict[str, Any]:
    base = _partition_dir(root, rel)
    if not base.is_dir():
        return {
            "dataset": rel, "exists": False, "latest_trade_date": None,
            "covered_days": 0, "expected_days": len(trading_dates),
            "coverage_ratio": None, "missing_dates": list(trading_dates),
            "record_count": 0, "note": extra_note or "partition_absent",
        }
    dates = _partition_dates(root, rel)
    present = set(dates)
    expected = trading_dates[-len(trading_dates):]
    missing = [day for day in expected if day not in present]
    records = 0
    for day in dates:
        frame = _partition(root, rel, day)
        records += 0 if frame is None else frame.height
    return {
        "dataset": rel,
        "exists": bool(dates),
        "latest_trade_date": dates[-1] if dates else None,
        "covered_days": len(dates),
        "expected_days": len(expected),
        "coverage_ratio": (len(dates) / len(expected)) if expected else None,
        "missing_dates": missing,
        "record_count": records,
        "note": extra_note or "partition_scan_read_only",
    }


def coverage(*, root: Path, days: int = 30) -> dict[str, Any]:
    kline_dates = _partition_dates(root, "kline_etf_daily")
    share_dates = _partition_dates(root, "fund_flow/etf_shares")
    all_dates = sorted(set(kline_dates) | set(share_dates))
    trading_dates = all_dates[-days:] if all_dates else []
    today = cn_today()
    calendar = [
        (today - timedelta(days=offset)).isoformat()
        for offset in range(days - 1, -1, -1)
    ]

    meta_path = root / "fund_flow/etf_meta/meta.parquet"
    adj_path = root / "adj_factor_etf/part.parquet"
    meta_exists = meta_path.is_file()
    adj_exists = adj_path.is_file()
    meta_records = 0
    if meta_exists:
        try:
            meta_records = pl.read_parquet(meta_path).height
        except Exception:  # noqa: BLE001
            meta_records = 0
    adj_records = 0
    if adj_exists:
        try:
            adj_records = pl.read_parquet(adj_path).height
        except Exception:  # noqa: BLE001
            adj_records = 0

    minute_dates = _partition_dates(root, "kline_etf_minute")
    minute_status = (
        "UNOBSERVABLE_SAMPLING_GAP"
        if len(minute_dates) < 5
        else f"partial_continuous_minute_partitions:{len(minute_dates)}"
    )

    sse_dates: list[str] = []
    szse_dates: list[str] = []
    for day in share_dates:
        frame = _partition(root, "fund_flow/etf_shares", day)
        if frame is None or frame.is_empty() or "code" not in frame.columns:
            continue
        codes = [str(c or "") for c in frame["code"].to_list()]
        if any(c.startswith("5") for c in codes):
            sse_dates.append(day)
        if any(c.startswith("15") for c in codes):
            szse_dates.append(day)

    share_gap_dates = [
        day for day in (trading_dates or calendar[-days:])
        if day not in set(share_dates)
    ]
    kline_stat = _dataset_stat(
        root, "kline_etf_daily", trading_dates,
        "股票/ETF 混编通用日 K 分区中的 ETF 专属覆盖盘点",
    )
    share_stat = _dataset_stat(
        root, "fund_flow/etf_shares", trading_dates,
        "交易所实披份额按日分区；缺日显式列出绝不补零",
    )
    datasets = {
        "kline_etf_daily": kline_stat,
        "fund_flow/etf_shares": share_stat,
        "fund_flow/etf_shares_sse": {
            **share_stat,
            "covered_days": len(sse_dates),
            "latest_trade_date": sse_dates[-1] if sse_dates else None,
            "note": "上交所 5 开头代码份额落盘日（只读代码前缀分列）",
        },
        "fund_flow/etf_shares_szse": {
            **share_stat,
            "covered_days": len(szse_dates),
            "latest_trade_date": szse_dates[-1] if szse_dates else None,
            "note": "深交所 15 开头代码份额落盘日（只读代码前缀分列）",
        },
        "adj_factor_etf": {
            "dataset": "adj_factor_etf", "exists": adj_exists,
            "latest_trade_date": None, "covered_days": 0,
            "expected_days": len(trading_dates), "coverage_ratio": None,
            "missing_dates": [], "record_count": adj_records,
            "note": "折算与登记日因子表；按文件存在性与记录数盘点",
        },
        "etf_meta": {
            "dataset": "fund_flow/etf_meta/meta.parquet", "exists": meta_exists,
            "latest_trade_date": None, "covered_days": 0,
            "expected_days": len(trading_dates), "coverage_ratio": None,
            "missing_dates": [], "record_count": meta_records,
            "note": "ETF 名称/跟踪指数元数据参考表",
        },
        "kline_etf_minute": {
            "dataset": "kline_etf_minute", "exists": bool(minute_dates),
            "latest_trade_date": minute_dates[-1] if minute_dates else None,
            "covered_days": len(minute_dates),
            "expected_days": len(trading_dates),
            "coverage_ratio": (len(minute_dates) / len(trading_dates)) if trading_dates else None,
            "missing_dates": [d for d in trading_dates if d not in set(minute_dates)],
            "record_count": 0,
            "note": minute_status,
        },
    }
    return _safe({
        **_common_meta(all_dates[-1] if all_dates else None),
        "datasets": datasets,
        "minute_sample_status": minute_status,
        "share_gap_dates": share_gap_dates,
    })
