"""V9-S3a ETF 中心日频版纯只读查询与聚合服务。

严格复用主仓真实落盘路径与口径：
- 份额：`app.fund_flow.store`（list_dates / read_partition / partition_file）读
  `{data}/fund_flow/etf_shares/date=*/part.parquet`；
- 派生估算与拆分折算：`app.fund_flow.etf_inflow.latest_inflows` /
  `flows_diverged` / `confirmed_rebase_factors`；
- ETF 元数据：`app.fund_flow.etf_meta.load_index`；
- 折算因子：`adj_factor_etf/all.parquet`；
- 日 K：`kline_etf_daily/date=*/part.parquet`。

零写盘、零外部网络请求、零新增外部依赖；三个资金/份额口径物理分列，缺失一律 None。
"""
from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

import polars as pl

from app.fund_flow import etf_inflow, etf_meta
from app.fund_flow import store as ff_store
from app.services.json_safe import json_safe

SCHEMA_VERSION = "etf_center_v1"
DATA_FREQUENCY = "daily_t0_post_close"
DEFERRED_CAPABILITIES = [
    "intraday_iopv_premium_discount",
    "intraday_minute_style_thermometer",
]
_MAX_OUT_OF_WINDOW_SHARE_SCAN = 250
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ETF_CODE_RE = re.compile(r"^\d{6}$")
_SORT_FIELDS = frozenset({
    "amount", "pct_chg", "shares", "change_1d", "change_5d", "change_20d",
})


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


def _display_name(code: str, meta: dict[str, dict]) -> str:
    info = meta.get(code) or {}
    return str(info.get("short_name") or info.get("full_name") or "") or code


def _category(code: str, meta: dict[str, dict]) -> str | None:
    info = meta.get(code) or {}
    return str(info.get("index_code") or "").strip() or None


def _read_parquet(path: Path) -> pl.DataFrame | None:
    if not path.is_file():
        return None
    try:
        return pl.read_parquet(path)
    except Exception:  # noqa: BLE001 - 坏分区不把只读接口打成 500
        return None


def _partition_dates(base: Path) -> list[str]:
    if not base.is_dir():
        return []
    out: list[str] = []
    for item in base.iterdir():
        if item.is_dir() and item.name.startswith("date="):
            day = item.name[5:]
            if _DATE_RE.fullmatch(day) and (item / "part.parquet").is_file():
                out.append(day)
    return sorted(out)


def _kline_dates(root: Path) -> list[str]:
    return _partition_dates(root / "kline_etf_daily")


def _minute_dates(root: Path) -> list[str]:
    return _partition_dates(root / "kline_etf_minute")


def _share_dates(root: Path) -> list[str]:
    return ff_store.list_dates(root, "etf_shares")


def _kline_map(root: Path, day: str) -> dict[str, dict[str, Any]]:
    frame = _read_parquet(root / "kline_etf_daily" / f"date={day}" / "part.parquet")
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
    frame = ff_store.read_partition(root, "etf_shares", day)
    if frame.is_empty() or "code" not in frame.columns or "shares" not in frame.columns:
        return {}
    out: dict[str, float | None] = {}
    for code, shares in frame.select("code", "shares").iter_rows():
        text = str(code or "").strip()
        if _ETF_CODE_RE.fullmatch(text):
            out[text] = _finite(shares)
    return out


def _baseline_days(root: Path, day: str) -> dict[int, str | None]:
    dates = [d for d in _share_dates(root) if d <= day]
    return {
        window: (dates[index - window] if index - window >= 0 else None)
        for window in (1, 5, 20)
        for index in [dates.index(day) if day in dates else -1]
    }


def _confirmed_rebase(root: Path, baseline_days: dict[int, str | None], end_day: str) -> dict[str, list[tuple[str, float]]]:
    """复用主仓 confirmed_rebase_factors；回看锚点前移 2 个交易日覆盖登记日 vs 除权日偏移。"""
    earliest_base = min((v for v in baseline_days.values() if v is not None), default="")
    calendar = etf_inflow._trading_calendar(root)
    after = etf_inflow._previous_trading_day(calendar, earliest_base) if earliest_base else None
    if after:
        after = etf_inflow._previous_trading_day(calendar, after) or after
    return (
        etf_inflow.confirmed_rebase_factors(root, after=after, on_or_before=end_day)
        if after and end_day > after else {}
    )


def _share_change_code(
    code: str,
    shares: float | None,
    baselines: dict[int, dict[str, float]],
    baseline_days: dict[int, str | None],
    rebase: dict[str, list[tuple[str, float]]],
    day: str,
) -> dict[int, float | None]:
    """份额差，跨已确认拆分/缩股登记日按 Πf 还原（对齐主仓 fund_flow/query.py）。"""
    out: dict[int, float | None] = {}
    for window in (1, 5, 20):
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


def _shares_payload(
    shares: float | None,
    changes: dict[int, float | None],
    as_of: str | None,
) -> dict[str, Any]:
    missing = (
        "no_etf_shares_partition" if as_of is None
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


def _article_payload(article: dict[str, float | None], computed: float | None) -> dict[str, Any]:
    flow_net = article.get("net_1d")
    has_any = any(article.get(key) is not None for key in ("net_1d", "net_5d", "net_20d"))
    return {
        "flow_net": flow_net,
        "flow_net_5d": article.get("net_5d"),
        "flow_net_20d": article.get("net_20d"),
        "flow_diverged": (
            bool(etf_inflow.flows_diverged(computed, flow_net))
            if has_any and computed is not None else None
        ),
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
    kline_dates = _kline_dates(root)
    share_dates = _share_dates(root)
    all_dates = sorted(set(kline_dates) | set(share_dates))
    if not all_dates:
        return {
            **_common_meta(None), "total": 0, "covered_etf_count": 0,
            "categories": [], "kline_as_of_trade_date": None,
            "shares_as_of_trade_date": None, "items": [],
        }
    day = trade_date or all_dates[-1]
    kline_day = day if day in kline_dates else None
    share_day = day if day in share_dates else None
    klines = _kline_map(root, day) if kline_day else {}
    shares = _shares_map(root, day) if share_day else {}
    codes = sorted(set(klines) | set(shares))
    if not codes:
        return {
            **_common_meta(day), "total": 0, "covered_etf_count": 0,
            "categories": [], "kline_as_of_trade_date": kline_day,
            "shares_as_of_trade_date": share_day, "items": [],
        }

    meta = _meta(root)
    baseline_days: dict[int, str | None] = {}
    baselines: dict[int, dict[str, float]] = {}
    rebase: dict[str, list[tuple[str, float]]] = {}
    inflows: dict[str, dict[str, float | None]] = {}
    if share_day is not None:
        baseline_days = _baseline_days(root, day)
        baselines = {
            window: (_shares_map(root, base_day) if base_day else {})
            for window, base_day in baseline_days.items()
        }
        rebase = _confirmed_rebase(root, baseline_days, day)
        inflows = etf_inflow.latest_inflows(root, as_of=day)
    # 权威稿件来自 news.sqlite，三列物理独立：份额未同步不得连坐置空
    articles = etf_inflow.navigator_by_code(root, day)

    all_items: list[dict[str, Any]] = []
    for code in codes:
        bar = klines.get(code, {})
        current_shares = shares.get(code) if share_day is not None else None
        changes = (
            _share_change_code(code, current_shares, baselines, baseline_days, rebase, day)
            if share_day is not None else {1: None, 5: None, 20: None}
        )
        derived = inflows.get(code) or {}
        all_items.append({
            "symbol": code,
            "name": _display_name(code, meta),
            "category": _category(code, meta),
            "close": bar.get("close"),
            "pct_chg": bar.get("pct_chg"),
            "amount": bar.get("amount"),
            "volume": bar.get("volume"),
            "kline_trade_date": bar.get("kline_trade_date"),
            "exchange_reported_shares": _shares_payload(current_shares, changes, share_day),
            "derived_estimate": _derived_payload(derived, share_day),
            "article_authoritative": _article_payload(
                articles.get(code) or {}, derived.get("net_inflow_1d") if share_day is not None else None
            ),
        })

    categories = sorted({item["category"] for item in all_items if item["category"]})
    if category:
        needle = category.strip().lower()
        all_items = [item for item in all_items if needle in (item["category"] or "").lower()]
    if q:
        needle = q.strip().lower()
        all_items = [
            item for item in all_items
            if needle in item["symbol"].lower() or needle in (item["name"] or "").lower()
        ]

    def sort_key(item: dict[str, Any]) -> tuple[int, float, str]:
        if sort_by in ("amount", "pct_chg"):
            val = _finite(item.get(sort_by))
        else:
            field = "shares" if sort_by == "shares" else sort_by
            val = _finite(item["exchange_reported_shares"].get(field))
        if val is None:
            return (1, 0.0, item["symbol"])
        return (0, -val if order == "desc" else val, item["symbol"])

    all_items.sort(key=sort_key)
    total = len(all_items)
    return _safe({
        **_common_meta(day),
        "total": total,
        "covered_etf_count": total,
        "categories": categories,
        "kline_as_of_trade_date": kline_day,
        "shares_as_of_trade_date": share_day,
        "items": all_items[offset:offset + limit],
    })


def _percentile(values: list[float], current: float) -> float:
    ordered = sorted(values)
    below = sum(1 for value in ordered if value < current)
    equal = sum(1 for value in ordered if value == current)
    return (below + 0.5 * equal) / len(ordered) if ordered else 0.0


def hot(
    *,
    root: Path,
    trade_date: str | None = None,
    window_days: int = 20,
    limit: int = 30,
) -> dict[str, Any]:
    methodology = {
        "formula": "0.6 * amount_percentile + 0.4 * share_change_abs_rank_pct",
        "weights": {"amount_percentile": 0.6, "share_change_abs_rank_pct": 0.4},
        "min_history_days": 5,
        "missing_policy": "任一核心分项缺失则 hot_score=null 且 unobservable_reason=UNOBSERVABLE_SAMPLING_GAP，绝不补零",
        "sources": ["kline_etf_daily", "fund_flow/etf_shares"],
        "forbidden_sources": ["/api/news/hot", "/api/news/mx-hot"],
    }
    dates = _kline_dates(root)
    if not dates:
        return _safe({
            **_common_meta(None), "sample_window_days": window_days,
            "covered_etf_count": 0, "minute_hot_status": "UNOBSERVABLE_SAMPLING_GAP",
            "methodology": methodology, "items": [],
        })
    day = trade_date or dates[-1]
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

    share_dates = _share_dates(root)
    share_day = day if day in share_dates else None
    changes: dict[str, float | None] = {}
    if share_day is not None:
        baseline_days = _baseline_days(root, day)
        baselines = {
            w: (_shares_map(root, base_day) if base_day else {})
            for w, base_day in baseline_days.items()
        }
        rebase = _confirmed_rebase(root, baseline_days, day)
        current_shares = _shares_map(root, day)
        changes = {
            code: _share_change_code(code, current_shares.get(code), baselines, baseline_days, rebase, day).get(1)
            for code in current_shares
        }
    abs_values = sorted(abs(v) for v in changes.values() if v is not None)

    items: list[dict[str, Any]] = []
    for code in sorted(current):
        values = amount_hist.get(code, [])
        amount = current[code].get("amount")
        pct = _percentile(values, amount) if len(values) >= 5 and amount is not None else None
        change_1d = changes.get(code)
        abs_pct = _percentile(abs_values, abs(change_1d)) if change_1d is not None and abs_values else None
        unobservable = pct is None or abs_pct is None
        score = None if unobservable else round(0.6 * pct + 0.4 * abs_pct, 6)
        items.append({
            "symbol": code,
            "name": _display_name(code, meta),
            "amount_percentile": pct,
            "share_change_1d": change_1d,
            "share_change_abs_rank_pct": abs_pct,
            "hot_score": score,
            "unobservable_reason": "UNOBSERVABLE_SAMPLING_GAP" if unobservable else None,
        })

    def hot_key(item: dict[str, Any]) -> tuple[int, float, str]:
        score = item["hot_score"]
        return (1, 0.0, item["symbol"]) if score is None else (0, -score, item["symbol"])

    items.sort(key=hot_key)
    return _safe({
        **_common_meta(day), "sample_window_days": len(history),
        "covered_etf_count": len(items),
        "minute_hot_status": "UNOBSERVABLE_SAMPLING_GAP",
        "methodology": methodology, "items": items[:limit],
    })


def compare(
    *,
    root: Path,
    symbols: list[str],
    weights: list[float] | None = None,
    days: int = 60,
) -> dict[str, Any]:
    # 先按 max_w 缩放防大数溢出，再归一化和=1.0；省略 weights 时默认等权 1/N
    if weights is None:
        normalized_weights = {sym: 1.0 / len(symbols) for sym in symbols}
    else:
        max_w = max(weights)
        scaled = [w / max_w for w in weights]
        total = sum(scaled)
        normalized_weights = {
            sym: round(w / total, 10) for sym, w in zip(symbols, scaled, strict=True)
        }
    dates = _kline_dates(root)[-days:]
    daily = {d: _kline_map(root, d) for d in dates}
    common = [
        d for d in dates
        if all(sym in daily[d] and daily[d][sym]["close"] is not None and daily[d][sym]["close"] > 0 for sym in symbols)
    ]
    base_trade_date = common[0] if common else None
    meta = _meta(root)
    share_dates = _share_dates(root)

    series: list[dict[str, Any]] = []
    base_prices: dict[str, float] = {}
    if base_trade_date is not None:
        base_prices = {sym: daily[base_trade_date][sym]["close"] for sym in symbols}
        for d in dates:
            if d < base_trade_date:
                continue
            prices = {
                sym: (daily[d].get(sym, {}).get("close") if (daily[d].get(sym, {}).get("close") or 0) > 0 else None)
                for sym in symbols
            }
            nav = {
                sym: (prices[sym] / base_prices[sym] if prices[sym] is not None else None)
                for sym in symbols
            }
            portfolio_nav = (
                sum(nav[sym] * normalized_weights[sym] for sym in symbols)
                if all(nav.get(sym) is not None for sym in symbols) else None
            )
            shares = {}
            if d in share_dates:
                current_shares = _shares_map(root, d)
                shares = {sym: current_shares.get(sym) for sym in symbols}
            else:
                shares = {sym: None for sym in symbols}
            series.append({
                "trade_date": d, "prices": prices, "normalized_nav": nav,
                "portfolio_nav": portfolio_nav, "shares": shares,
            })

    # 份额期变化仅取本次对比窗口内份额日，按 (start_day, end_day] 已确认登记日因子还原
    share_change_period: dict[str, float | None] = {sym: None for sym in symbols}
    if dates:
        window_start = base_trade_date or dates[0]
        period_share_dates = [d for d in share_dates if window_start <= d <= dates[-1]]
    else:
        period_share_dates = []
    if len(period_share_dates) >= 2:
        start_day, end_day = period_share_dates[0], period_share_dates[-1]
        start_shares = _shares_map(root, start_day)
        end_shares = _shares_map(root, end_day)
        calendar = etf_inflow._trading_calendar(root)
        before_start = etf_inflow._previous_trading_day(calendar, start_day) or start_day
        rebase = etf_inflow.confirmed_rebase_factors(root, after=before_start, on_or_before=end_day)
        for sym in symbols:
            start_val = start_shares.get(sym)
            end_val = end_shares.get(sym)
            if start_val is None or end_val is None:
                continue
            scale = 1.0
            for record_day, factor in rebase.get(sym, []):
                if start_day < record_day <= end_day and factor > 0:
                    scale *= factor
            share_change_period[sym] = end_val - start_val * scale

    summary: list[dict[str, Any]] = []
    for sym in symbols:
        closes = [(row["trade_date"], row["prices"][sym]) for row in series if row["prices"].get(sym) is not None]
        valid_days = len(closes)
        total_return_pct = None
        max_drawdown_pct = None
        if valid_days >= 2 and closes[0][1] > 0:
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
        summary.append({
            "symbol": sym, "name": _display_name(sym, meta),
            "valid_days": valid_days, "total_return_pct": total_return_pct,
            "max_drawdown_pct": max_drawdown_pct,
            "avg_daily_amount": (sum(amounts) / len(amounts)) if amounts else None,
            "share_change_period": share_change_period[sym],
        })

    return _safe({
        **_common_meta(dates[-1] if dates else None),
        "symbols": symbols, "weights": weights,
        "normalized_weights": normalized_weights,
        "price_basis": "unadjusted_close",
        "dividend_included": False,
        "cost_included": False,
        "rebalance_mode": "fixed_weight_daily_normalized",
        "methodology_note": "基于未复权日收盘价归一对比，不含分红、交易成本、滑点与申赎费用，不构成实盘或全收益",
        "base_trade_date": base_trade_date,
        "missing_reason": None if base_trade_date is not None else "no_common_valid_trade_date",
        "series": series, "summary": summary,
    })


def _exchange_of(symbol: str, meta: dict[str, dict]) -> str | None:
    info = meta.get(symbol) or {}
    raw = str(info.get("symbol") or info.get("code") or "")
    if raw.upper().endswith(".SH") or symbol.startswith(("51", "52", "56", "58")):
        return "sse"
    if raw.upper().endswith(".SZ") or symbol.startswith(("15", "16")):
        return "szse"
    return None


def _share_window_scan(
    root: Path, window_set: set[str], meta: dict[str, dict]
) -> tuple[dict[str, dict[str, int]], dict[str, str | None]]:
    """窗口内 etf_shares 单次读盘；每交易所单字典 {day: count}，全盘最新日倒序扫描。"""
    per_exchange_day_counts: dict[str, dict[str, int]] = {"sse": {}, "szse": {}}
    all_share_dates = _share_dates(root)
    for d in all_share_dates:
        if d not in window_set:
            continue
        frame = ff_store.read_partition(root, "etf_shares", d)
        if frame.is_empty() or "code" not in frame.columns:
            continue
        symbols_col = frame["symbol"].to_list() if "symbol" in frame.columns else frame["code"].to_list()
        codes = [str(c or "").strip() for c in frame["code"].to_list()]
        for code, sym in zip(codes, symbols_col, strict=False):
            ex = _exchange_of(str(sym or "").strip(), meta) or _exchange_of(code.split(".")[0], meta)
            if ex in per_exchange_day_counts:
                per_exchange_day_counts[ex][d] = per_exchange_day_counts[ex].get(d, 0) + 1
    latest_by_exchange: dict[str, str | None] = {"sse": None, "szse": None}
    for ex, counts in per_exchange_day_counts.items():
        if counts:
            latest_by_exchange[ex] = max(counts)
    unresolved = {ex for ex, latest in latest_by_exchange.items() if latest is None}
    scanned = 0
    if unresolved:
        # 窗口外分区仅用于补全全盘最新交易日，最多回看 _MAX_OUT_OF_WINDOW_SHARE_SCAN 个分区
        for d in reversed(all_share_dates):
            if not unresolved or scanned >= _MAX_OUT_OF_WINDOW_SHARE_SCAN:
                break
            if d in window_set:
                continue
            scanned += 1
            frame = ff_store.read_partition(root, "etf_shares", d)
            if frame.is_empty() or "code" not in frame.columns:
                continue
            symbols_col = frame["symbol"].to_list() if "symbol" in frame.columns else frame["code"].to_list()
            codes = [str(c or "").strip() for c in frame["code"].to_list()]
            for code, sym in zip(codes, symbols_col, strict=False):
                ex = _exchange_of(str(sym or "").strip(), meta) or _exchange_of(code.split(".")[0], meta)
                if ex in unresolved:
                    latest_by_exchange[ex] = d
                    unresolved.remove(ex)
                    if not unresolved:
                        break
    return per_exchange_day_counts, latest_by_exchange


def _exchange_share_stat(
    per_exchange_day_counts: dict[str, dict[str, int]],
    latest_by_exchange: dict[str, str | None],
    trading_dates: list[str], exchange: str,
) -> dict[str, Any]:
    own_dates = per_exchange_day_counts[exchange]
    present = set(own_dates)
    missing = [d for d in trading_dates if d not in present]
    return {
        "exchange": exchange, "exists": bool(own_dates),
        "latest_trade_date": latest_by_exchange[exchange],
        "covered_days": len(own_dates), "expected_days": len(trading_dates),
        "coverage_ratio": (len(own_dates) / len(trading_dates)) if trading_dates else None,
        "missing_dates": missing, "record_count": sum(own_dates.values()),
        "note": (
            f"{'上交所' if exchange == 'sse' else '深交所'}实披份额；最新交易日按全盘统计（窗口外最多回看 {_MAX_OUT_OF_WINDOW_SHARE_SCAN} 日），"
            "覆盖天数、缺失日、记录数与覆盖率仅按当前窗口统计"
        ),
    }


def _dataset_stat(root: Path, rel: str, trading_dates: list[str], extra_note: str = "") -> dict[str, Any]:
    base = root / rel
    all_dates = _partition_dates(base)
    window_set = set(trading_dates)
    dates = [d for d in all_dates if d in window_set]
    missing = [day for day in trading_dates if day not in set(dates)]
    records = 0
    for day in dates:
        frame = _read_parquet(base / f"date={day}" / "part.parquet")
        records += 0 if frame is None else frame.height
    return {
        "dataset": rel,
        "exists": bool(dates),
        "latest_trade_date": all_dates[-1] if all_dates else None,
        "covered_days": len(dates),
        "expected_days": len(trading_dates),
        "coverage_ratio": (len(dates) / len(trading_dates)) if trading_dates else None,
        "missing_dates": missing,
        "record_count": records,
        "note": extra_note or ("partition_scan_read_only" if dates else "partition_absent"),
    }


def coverage(*, root: Path, days: int = 30) -> dict[str, Any]:
    kline_dates = _kline_dates(root)
    share_dates = _share_dates(root)
    all_dates = sorted(set(kline_dates) | set(share_dates))
    trading_dates = all_dates[-days:] if all_dates else []
    meta = _meta(root)

    meta_path = root / "fund_flow/etf_meta/meta.parquet"
    adj_path = root / "adj_factor_etf/all.parquet"
    meta_frame = _read_parquet(meta_path)
    adj_frame = _read_parquet(adj_path)
    meta_exists = meta_frame is not None
    adj_exists = adj_frame is not None

    minute_stat = _dataset_stat(root, "kline_etf_minute", trading_dates, "ETF 分钟分区只读盘点；不足连续样本不可评估风格触发")
    minute_status = (
        "UNOBSERVABLE_SAMPLING_GAP" if minute_stat["covered_days"] < 5
        else f"partial_continuous_minute_partitions:{minute_stat['covered_days']}"
    )

    share_gap_dates = [day for day in trading_dates if day not in set(share_dates)] if trading_dates else []
    kline_stat = _dataset_stat(
        root, "kline_etf_daily", trading_dates,
        "股票/ETF 混编通用日 K 分区中的 ETF 专属覆盖盘点",
    )
    share_stat = _dataset_stat(
        root, "fund_flow/etf_shares", trading_dates,
        f"交易所实披份额按日分区；最新交易日按全盘统计（窗口外最多回看 {_MAX_OUT_OF_WINDOW_SHARE_SCAN} 日），覆盖天数、缺失日、记录数与覆盖率仅按当前窗口统计；缺日显式列出绝不补零",
    )
    per_exchange_day_counts, latest_by_exchange = _share_window_scan(root, set(trading_dates), meta)
    sse_stat = _exchange_share_stat(per_exchange_day_counts, latest_by_exchange, trading_dates, "sse")
    szse_stat = _exchange_share_stat(per_exchange_day_counts, latest_by_exchange, trading_dates, "szse")

    datasets = {
        "kline_etf_daily": kline_stat,
        "fund_flow/etf_shares": share_stat,
        "fund_flow/etf_shares_sse": sse_stat,
        "fund_flow/etf_shares_szse": szse_stat,
        "adj_factor_etf": {
            "dataset": "adj_factor_etf/all.parquet", "exists": adj_exists,
            "latest_trade_date": None, "covered_days": 0,
            "expected_days": len(trading_dates), "coverage_ratio": None,
            "missing_dates": [], "record_count": 0 if adj_frame is None else adj_frame.height,
            "note": "折算与登记日因子表（真实落盘文件名 all.parquet）",
        },
        "etf_meta": {
            "dataset": "fund_flow/etf_meta/meta.parquet", "exists": meta_exists,
            "latest_trade_date": None, "covered_days": 0,
            "expected_days": len(trading_dates), "coverage_ratio": None,
            "missing_dates": [], "record_count": 0 if meta_frame is None else meta_frame.height,
            "note": "ETF 名称/跟踪指数元数据参考表",
        },
        "kline_etf_minute": {**minute_stat, "note": minute_status},
    }
    out = {
        **_common_meta(all_dates[-1] if all_dates else None),
        "datasets": datasets,
        "minute_sample_status": minute_status,
        "share_gap_dates": share_gap_dates,
    }
    if not trading_dates:
        out["missing_reason"] = "no_trading_date_reference"
    return _safe(out)
