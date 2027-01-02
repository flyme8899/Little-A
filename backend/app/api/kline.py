"""K 线 / 同步 API。"""
from __future__ import annotations

import concurrent.futures as _cf
import contextlib
import gzip
import json
import logging
import math
from datetime import date, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request, Response

from app.db_safe import is_valid_ext_ident
from app.indicators.pipeline import compute_enriched
from app.market_time import cn_now, cn_today, in_continuous_session
from app.price_limits import (
    is_no_limit_day,
    is_risk_warning_name,
    parse_listing_date,
    price_limit_pct,
)
from app.services import (
    kline_intraday_rollup,
    kline_rollup,
    kline_sync,
    minute_adjust,
    trading_day,
)
from app.services.json_safe import json_safe
from app.services.price_basis import minute_prev_close, minute_reads_are_adjusted, repo_data_dir

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/kline", tags=["kline"])


def _gzip_payload(request: Request, payload: dict, *, pref_key: str) -> dict | Response:
    """大 JSON 响应的传输压缩: 偏好开启 + 客户端接受 gzip + 响应超阈值才压。

    分时/日K各自使用独立偏好键 (沿用已有 *_batch_compress 存储键保证兼容)。
    level 6 实测 13MB ≈ 290ms CPU 压掉 87%; level 9 要 2.5s 不可用。
    datetime → isoformat, 与 FastAPI jsonable_encoder 输出一致
    (前端 since 增量按字符串字典序比较, 格式必须与非压缩路径相同)。
    """
    from app.services import preferences as _prefs
    _getters = {
        "minute_batch_compress": _prefs.get_minute_batch_compress,
        "daily_batch_compress": _prefs.get_daily_batch_compress,
    }
    getter = _getters.get(pref_key)
    compress_on = False
    if getter is not None:
        try:
            compress_on = bool(getter())
        except Exception:  # noqa: BLE001 — 偏好读取异常按不压缩返回原样
            compress_on = False
    # 统一走共享实现 (app.services.json_safe): 语义与原先本地的 _json_safe 一致,
    # 只是多覆盖 numpy 标量与 datetime/Path —— gzip 分支仍然要自己消毒, 因为它是
    # 手写 json.dumps 的 Response, 不经过默认响应类的 render。
    payload = json_safe(payload)
    headers = getattr(request, "headers", None) or {}
    if compress_on and "gzip" in (headers.get("accept-encoding") or ""):
        raw = json.dumps(
            payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False,
            default=lambda o: o.isoformat() if hasattr(o, "isoformat") else str(o),
        ).encode()
        if len(raw) > 1024:
            return Response(
                content=gzip.compress(raw, 6),
                media_type="application/json",
                headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
            )
    return payload


def _minute_allowed(capset) -> bool:
    """是否有分钟K权限 (TickFlow Pro+ 或 custom minute 源)。"""
    from app.tickflow.capabilities import Cap
    if capset.has(Cap.KLINE_MINUTE_BATCH):
        return True
    from app.services import preferences
    provider = preferences.get_minute_data_provider()
    _, fallback, error = kline_sync._resolve_minute_provider(provider)
    if error is not None:
        logger.warning("minute provider resolution failed while checking access: %s", error)
    return not fallback


@lru_cache(maxsize=8192)
def _name_pinyin_keys(name: str) -> tuple[str, ...]:
    """返回中文名称所有可能的拼音首字母串 (多音字展开为笛卡尔积)。

    '平安银行' -> ('PAYH',); '重庆百货' -> ('CQBH', 'CQMH', 'ZQBH', 'ZQMH')。
    非汉字字符原样保留: '万科A' -> ('WKA',)。
    股票名总量有限且不变, lru_cache 命中后单次查询 ≈ dict 查找, 全市场遍历 < 1ms。
    """
    from pypinyin import Style, pinyin
    if not name:
        return ()
    keys = [""]
    for group in pinyin(name, style=Style.FIRST_LETTER, heteronym=True):
        keys = [k + g.upper() for k in keys for g in group]
    return tuple(keys)


def _init_pinyin_dict() -> None:
    """加载 A 股高频多音字地名/词组词典, 使常见误读也能命中。

    pypinyin 默认词典对部分地名取常见读音 (如「重」→ chóng), 补充后「重庆」
    同时接受 zhòng/qìng (zq) 与 chóng/qīng (cq) 两种首字母, 与同花顺行为一致。
    幂等: 多次调用安全。
    """
    try:
        from pypinyin import load_phrases_dict
        # value 用二维 list: 每个字给一个或多个读音
        load_phrases_dict({
            "重庆": [["zhòng", "chóng"], ["qīng"]],
            "长安": [["cháng", "zhǎng"], ["ān"]],
            "长春": [["cháng", "zhǎng"], ["chūn"]],
            "长沙": [["cháng", "zhǎng"], ["shā"]],
            "长城": [["cháng", "zhǎng"], ["chéng"]],
            "长江": [["cháng", "zhǎng"], ["jiāng"]],
        })
    except Exception as exc:  # noqa: BLE001
        logger.warning("pypinyin phrases dict load failed (polyphone coverage may degrade): %s", exc)


_init_pinyin_dict()


def _match_pinyin(name: str, keyword: str) -> bool:
    """keyword 是否匹配 name 任一拼音首字母串的前缀 (支持多音字)。"""
    return any(k.startswith(keyword) for k in _name_pinyin_keys(name))


@router.get("/instruments/search")
def search_instruments(
    request: Request,
    q: str = Query("", min_length=0, max_length=50, description="搜索关键词"),
    limit: int = Query(20, ge=1, le=50),
    asset_types: str = Query("stock", description="逗号分隔的资产类型: stock,etf"),
):
    """模糊搜索标的 (代码 / 名称)。从内存 instruments 缓存中查。

    默认只搜股票, 保持既有调用方行为不变; 自选等场景传 asset_types=stock,etf
    可一并搜出 ETF, 结果附带 asset_type 字段供前端区分。
    """
    if not q.strip():
        return {"results": []}

    repo = request.app.state.repo
    import polars as pl

    types = [t.strip() for t in asset_types.split(",") if t.strip()]
    parts: list[pl.DataFrame] = []
    for t in types:
        df_t = repo.get_instruments_asset(t)
        if df_t.is_empty() or "symbol" not in df_t.columns:
            continue
        # dtype 全部归一到 Utf8: 股票/ETF 两份缓存来源不同 (ETF 含 legacy 合并), 防 concat SchemaError
        parts.append(df_t.with_columns([
            pl.col("symbol").cast(pl.Utf8).alias("symbol"),
            (pl.col("name").cast(pl.Utf8) if "name" in df_t.columns else pl.lit("")).alias("name"),
            (pl.col("code").cast(pl.Utf8) if "code" in df_t.columns else pl.lit("")).alias("code"),
            pl.lit(t).alias("asset_type"),
        ]).select(["symbol", "name", "code", "asset_type"]))
    if not parts:
        return {"results": []}
    df = pl.concat(parts, how="vertical")

    keyword = q.strip().upper()
    is_pinyin_query = keyword.isalpha() and keyword.isascii()

    # code/symbol 前缀优先，再 name 包含匹配
    prefix_mask = (
        pl.col("code").str.starts_with(keyword)
        | pl.col("symbol").str.to_uppercase().str.starts_with(keyword)
    )
    contains_mask = (
        pl.col("code").str.contains(keyword, literal=True)
        | pl.col("symbol").str.to_uppercase().str.contains(keyword, literal=True)
        | pl.col("name").str.contains(keyword, literal=True)
    )

    # 分层匹配: ① code/symbol 前缀 → ② 拼音首字母前缀(纯字母输入) → ③ 包含匹配
    prefix_hits = df.filter(prefix_mask).head(limit)
    if prefix_hits.height >= limit:
        matched = prefix_hits
    else:
        collected = [prefix_hits] if prefix_hits.height else []
        seen = set(prefix_hits["symbol"].to_list()) if prefix_hits.height else set()
        remaining = limit - prefix_hits.height

        # ② 拼音首字母前缀: 仅纯字母输入触发 (如 payh → 平安银行); 中文/代码输入零开销跳过
        if is_pinyin_query and remaining > 0:
            pinyin_rows = []
            for row in df.filter(~pl.col("symbol").is_in(seen)).iter_rows(named=True):
                if _match_pinyin(row["name"], keyword):
                    pinyin_rows.append(row)
                    if len(pinyin_rows) >= remaining:
                        break
            if pinyin_rows:
                collected.append(pl.DataFrame(pinyin_rows))
                seen.update(r["symbol"] for r in pinyin_rows)
                remaining -= len(pinyin_rows)

        # ③ 包含匹配补充
        if remaining > 0:
            contain_hits = df.filter(contains_mask & ~pl.col("symbol").is_in(seen)).head(remaining)
            if contain_hits.height:
                collected.append(contain_hits)

        matched = (
            pl.concat(collected, how="vertical") if len(collected) > 1
            else (collected[0] if collected else df.head(0))
        )
    rows = matched.select(["symbol", "name", "code", "asset_type"]).to_dicts()
    return {"results": rows}


@router.post("/instruments/names")
def instruments_names(request: Request, symbols: list[str]):
    """批量查标的名称 (股票 + ETF + 指数)。传入 symbol 列表, 返回 {symbol: name}。"""
    if not symbols:
        return {"names": {}}
    repo = request.app.state.repo
    return {"names": repo.get_name_map(symbols)}


def _get_stock_info(repo, symbol: str) -> dict:
    """从 instruments 内存缓存查标的名称 + 股本。

    该接口在个股弹窗打开时每秒被调用 (SSE invalidate 触发重拉), 走
    repo.get_instruments() 的 Polars 内存缓存按 symbol 过滤, 不再每请求
    DuckDB 扫 instruments parquet。列缺失时返回空 dict, 与旧 SQL 报错路径一致。
    """
    import polars as pl
    try:
        df = repo.get_instruments()
        needed = ("symbol", "name", "total_shares", "float_shares")
        if df.is_empty() or not all(c in df.columns for c in needed):
            return {}
        hit = df.filter(pl.col("symbol") == symbol).head(1)
        if hit.is_empty():
            return {}
        return {
            "name": hit["name"][0],
            "total_shares": hit["total_shares"][0],
            "float_shares": hit["float_shares"][0],
        }
    except Exception:  # noqa: BLE001
        return {}


def _get_asset_info(repo, symbol: str, asset_type: str) -> dict:
    """非股票标的 (ETF / 指数) 的名称信息 — 从对应 instruments 缓存查, 无股本概念。"""
    import polars as pl
    try:
        df = repo.get_instruments_asset(asset_type)
        if df.is_empty() or "symbol" not in df.columns or "name" not in df.columns:
            return {}
        hit = df.filter(pl.col("symbol") == symbol).head(1)
        if hit.is_empty():
            return {}
        return {"name": hit["name"][0]}
    except Exception:  # noqa: BLE001 — 资产维表查询失败按空信息降级
        return {}


def _get_price_limit_info(
    repo,
    symbol: str,
    trade_date: date,
    asset_type: str,
    instrument_name: str | None,
) -> dict | None:
    """Return the date-aware limit rule and today's authoritative prices."""
    if asset_type == "index":
        return None

    info: dict = {
        "rate": price_limit_pct(
            symbol,
            trade_date,
            is_risk_warning=(
                asset_type == "stock" and is_risk_warning_name(instrument_name)
            ),
        ),
        "limit_up": None,
        "limit_down": None,
        "no_limit": False,
        "source": "rule",
    }

    # instrument 行一次取出: 今日权威涨跌停价 + listing_date 窗口判定共用
    row: dict | None = None
    try:
        import polars as pl

        instruments = repo.get_instruments_asset(asset_type)
        available = [
            column
            for column in ("symbol", "limit_up", "limit_down", "listing_date")
            if column in instruments.columns
        ]
        if "symbol" in available and len(available) > 1:
            hit = instruments.filter(pl.col("symbol") == symbol).select(available).head(1)
            if not hit.is_empty():
                row = hit.to_dicts()[0]
    except Exception:  # noqa: BLE001 — 维表缺失/异常按规则口径降级
        row = None

    # 注册制新股上市初期无涨跌幅: listing_date 命中窗口时 no_limit=True,
    # 压过 rate 与维表值 (前端不再画涨跌停带, y 轴按实际数据自适应)
    if row is not None:
        listing = parse_listing_date(row.get("listing_date"))
        if listing is not None and is_no_limit_day(symbol, listing, trade_date):
            info["no_limit"] = True
            return info

    if trade_date != cn_today():
        return info

    if row is None:
        return info

    has_authoritative_price = False
    for field in ("limit_up", "limit_down"):
        value = row.get(field)
        if value is None:
            continue
        try:
            numeric = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(numeric) and 0 < numeric < 10_000:
            info[field] = numeric
            has_authoritative_price = True
    if has_authoritative_price:
        info["source"] = "instrument"
    return info


def _get_previous_closes(
    repo,
    symbol: str,
    trade_dates: list[date],
    asset_type: str,
) -> dict[date, float | None]:
    """每个交易日的昨收，与分钟读取口径一致。

    分钟已投影到前复权时用前复权昨收。未投影（原始分钟）时，除权日把前复权昨收
    折回原始尺度，因子不变的日子用原始昨收。没有 raw_close 时退回前复权昨收。
    """
    if not trade_dates:
        return {}
    start = min(trade_dates) - timedelta(days=45)
    end = max(trade_dates)
    try:
        daily = repo.get_daily_asset(
            asset_type,
            symbol,
            start,
            end,
            columns=["date", "close", "raw_close"],
        ).sort("date")
    except Exception:  # noqa: BLE001 — 日线读取失败按无昨收降级
        daily = None
    if daily is None or daily.is_empty() or "date" not in daily.columns or "close" not in daily.columns:
        return {trade_date: None for trade_date in trade_dates}

    data_dir = repo_data_dir(repo)
    minute_root = (
        data_dir / ("kline_etf_minute" if asset_type == "etf" else "kline_minute")
        if isinstance(data_dir, Path) else None
    )
    has_raw = "raw_close" in daily.columns
    rows: list[tuple[date, float, float | None]] = []
    selected = ["date", "close", "raw_close"] if has_raw else ["date", "close"]
    for values in daily.select(selected).iter_rows():
        daily_date = values[0]
        close = values[1]
        raw = values[2] if has_raw else None
        if close is None:
            continue
        numeric = float(close)
        if not math.isfinite(numeric) or numeric <= 0:
            continue
        raw_numeric = None
        if raw is not None:
            try:
                raw_numeric = float(raw)
            except (TypeError, ValueError):
                raw_numeric = None
            if raw_numeric is not None and (not math.isfinite(raw_numeric) or raw_numeric <= 0):
                raw_numeric = None
        rows.append((daily_date, numeric, raw_numeric))

    result: dict[date, float | None] = {}
    for trade_date in trade_dates:
        previous = next((row for row in reversed(rows) if row[0] < trade_date), None)
        session = next((row for row in rows if row[0] == trade_date), None)
        if previous is None:
            result[trade_date] = None
            continue
        reads_adjusted = minute_reads_are_adjusted(
            data_dir, trade_date, minute_root=minute_root,
        )
        result[trade_date] = minute_prev_close(
            previous[1],
            day_close=session[1] if session else None,
            day_raw=session[2] if session else None,
            prev_raw=previous[2],
            reads_adjusted=reads_adjusted,
        )
    return result


@router.get("/daily")
def get_daily(
    request: Request,
    symbol: str = Query(..., description="标的代码,如 000001.SZ"),
    days: int = Query(120, ge=10, le=2000),
    start_date: str | None = Query(None, description="起始日期 YYYY-MM-DD, 优先于 days"),
    end_date: str | None = Query(None, description="截止日期 YYYY-MM-DD, 默认今天"),
    ext_columns: str | None = Query(None, description="逗号分隔的 ext 列: config_id.field_name"),
    adjustment: Annotated[
        Literal["none", "forward"] | None,
        Query(description="受控复权口径: 仅 none(原始价) | forward(前复权); 不传保持既有默认行为"),
    ] = None,
):
    """读取本地 enriched 表中某只股票的日 K。

    - 若 QuoteService 有实时行情, 追加/覆盖今日实时蜡烛
    - Free 用户: 若 enriched 表里没有该股票, 实时拉取 + 本地算 enriched 返回
    - ext_columns: 可选，动态 LEFT JOIN 扩展数据表，结果平铺到 stock_info.ext 下
      (key 为 "{config_id}__{field_name}")，供日K信息条等场景展示自定义字段
    - adjustment: 受控契约可选参数。不传时保持旧行为(前复权 OHLC, 历史行字段不变,
      live 行按 DF-06 补齐 raw_*); 传入 none/forward 时响应受控契约: 所有行统一
      raw_open/raw_high/raw_low/raw_close 齐备, OHLC 按所选口径投影, 并回传
      ``adjustment``。合法枚举仅 none | forward, 其它值 422 拒收。
    """
    import polars as pl

    adjustment = _validate_daily_adjustment(adjustment)
    repo = request.app.state.repo
    # 未传 end_date 时用北京今天: 实时注入只在内存缓存命中时补当日 K,
    # 缓存冷时 parquet 当日行能否进结果取决于这个窗口右端。
    end = date.fromisoformat(end_date) if end_date else cn_today()
    start = date.fromisoformat(start_date) if start_date else end - timedelta(days=days)

    asset_type = repo.resolve_asset_type(symbol)
    stock_info = _get_stock_info(repo, symbol) if asset_type == "stock" else _get_asset_info(repo, symbol, asset_type)
    stock_name = stock_info.get("name")

    # 从 enriched 表读取 (已含前复权 OHLCV + 技术指标 + 信号); ETF/指数走独立存储
    df = repo.get_daily_asset(asset_type, symbol, start, end)

    if df.is_empty():
        try:
            raw = kline_sync.sync_daily_batch([symbol], count=days + 30)
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"TickFlow fetch failed: {e}") from e
        if raw.is_empty():
            empty_resp = {"symbol": symbol, "name": stock_name, "stock_info": stock_info, "rows": []}
            if adjustment is not None:
                empty_resp["adjustment"] = adjustment
            return _gzip_payload(
                request,
                empty_resp,
                pref_key="daily_batch_compress",
            )
        # 拉除权因子做前复权 (Starter+ 有权限), 否则空 df → compute_enriched 退回未复权
        factors = pl.DataFrame()
        capset = getattr(request.app.state, "capabilities", None)
        try:
            from app.tickflow.capabilities import Cap
            if capset and capset.has(Cap.ADJ_FACTOR):
                factors = kline_sync.fetch_adj_factor_single(symbol)
        except Exception as e:  # noqa: BLE001
            logger.debug("单股除权因子拉取失败 %s: %s", symbol, e)
        enriched = compute_enriched(raw, factors=factors)
        rows = enriched.tail(days).to_dicts()
        if adjustment is not None:
            rows = [
                kline_rollup.project_row_adjustment(row, adjustment) for row in rows
            ]
        # 即使 live 模式也尝试追加实时蜡烛
        rows = _maybe_inject_live_candle(
            request, symbol, rows, asset_type, adjustment=adjustment
        )
        resp = {"symbol": symbol, "name": stock_name, "stock_info": stock_info, "rows": rows, "source": "live"}
        if adjustment is not None:
            resp["adjustment"] = adjustment
        return _gzip_payload(
            request,
            _attach_candle_markers(_attach_ext(resp, repo, symbol, ext_columns)),
            pref_key="daily_batch_compress",
        )

    rows = df.to_dicts()
    if adjustment is not None:
        rows = [kline_rollup.project_row_adjustment(row, adjustment) for row in rows]

    # 追加/覆盖今日实时蜡烛
    rows = _maybe_inject_live_candle(
        request, symbol, rows, asset_type, adjustment=adjustment
    )

    resp = {"symbol": symbol, "name": stock_name, "stock_info": stock_info, "rows": rows, "source": "enriched"}
    if adjustment is not None:
        resp["adjustment"] = adjustment
    return _gzip_payload(
        request,
        _attach_candle_markers(_attach_ext(resp, repo, symbol, ext_columns)),
        pref_key="daily_batch_compress",
    )


def _attach_candle_markers(resp: dict) -> dict:
    """单只股票的形态标记。算失败就给空列表，日 K 接口本身不能 500。"""
    try:
        from app.indicators.candles import markers_for_rows

        markers = markers_for_rows(resp.get("rows") or [])
    except Exception:  # noqa: BLE001 — 标记失败时日 K 仍返回
        logger.debug("candle markers failed", exc_info=True)
        markers = []
    out = dict(resp)
    out["candle_markers"] = markers
    return out


def _attach_ext(resp: dict, repo, symbol: str, ext_columns: str | None) -> dict:
    """按 ext_columns 规格为单只股票 LEFT JOIN 扩展数据，平铺到 stock_info['ext']。

    key 形如 "{config_id}__{field_name}"，与自选列表 enriched 接口保持一致。
    委托 screener._load_ext_value_maps 取值: 复用其 (路径,mtime) 签名缓存,
    个股弹窗每秒重拉时不再重复读 ext parquet; 任何 ext 表/字段缺失都静默跳过。
    """
    if not ext_columns or not ext_columns.strip():
        return resp

    specs: list[tuple[str, str]] = []
    for part in ext_columns.split(","):
        part = part.strip()
        if "." not in part:
            continue
        config_id, field_name = part.split(".", 1)
        config_id, field_name = config_id.strip(), field_name.strip()
        if config_id and field_name and is_valid_ext_ident(config_id):
            specs.append((config_id, field_name))
    if not specs:
        return resp

    try:
        from app.api.screener import _load_ext_value_maps
        value_maps = _load_ext_value_maps(repo, ext_columns)
    except Exception:  # noqa: BLE001
        value_maps = {}

    ext_values: dict = {}
    for config_id, field_name in specs:
        ext_col_name = f"{config_id}__{field_name}"
        vmap = value_maps.get(ext_col_name) or {}
        ext_values[ext_col_name] = vmap.get(symbol)

    stock_info = dict(resp.get("stock_info") or {})
    stock_info["ext"] = ext_values
    resp["stock_info"] = stock_info
    return resp


_DAILY_RAW_KEYS: tuple[str, ...] = ("raw_open", "raw_high", "raw_low", "raw_close")


def _validate_daily_adjustment(adjustment: str | None) -> str | None:
    """受控日 K 复权口径校验: 仅 None(旧调用保持原行为) | none | forward。

    FastAPI 查询参数用 Literal 已先在入口返回 422; 此处兜底直接函数调用与
    service 层口径, 任何 ``raw`` / ``qfq`` / 未知字符串一律 422 拒收。
    """
    if adjustment is None:
        return None
    try:
        return kline_rollup.validate_adjustment(adjustment)
    except kline_rollup.KlineRollupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _latest_live_candle(
    request: Request,
    symbol: str,
    asset_type: str = "stock",
    *,
    refresh_asset: bool = True,
    adjustment: str | None = None,
) -> dict | None:
    """从内存缓存读取单只标的的当日实时 enriched 行。

    DF-06 / CF-15: live 行统一补齐准确的 raw_open / raw_high / raw_low /
    raw_close。受控 adjustment="none" 时 OHLC 切换为原始价口径; "forward"
    或 None (旧契约) 时 OHLC 为前复权价, raw_* 仍恒为原始价且精确满足
    ``adjusted = raw * (adjusted_close / raw_close)``。绝不伪造或静默补零。
    """
    adjustment = _validate_daily_adjustment(adjustment)

    if asset_type == "stock":
        qs = getattr(request.app.state, "quote_service", None)
        if not qs:
            return None
        df_today, enriched_date = qs.get_enriched_today()
    elif asset_type in {"etf", "index"}:
        df_today, enriched_date = request.app.state.repo.get_enriched_latest_asset(
            asset_type, refresh=refresh_asset,
        )
    else:
        return None
    if df_today.is_empty():
        return None

    # 非交易日(周末/假日)缓存日期 != 北京今天, 跳过注入避免产生重复蜡烛。
    # 必须用 cn_today(): 美洲时区主机整个 A 股交易时段本地日期落后北京一天,
    # 旧代码盘中直接丢K。UTC 主机盘中(UTC 1:30-7:00)本地日期与北京相同, 并不丢K;
    # UTC 的旧症状是北京 00:00-08:00 把昨日残留快照误当实时K注入。
    if not enriched_date or enriched_date != cn_today():
        return None

    # 查找该 symbol 的实时 enriched 行
    import polars as pl
    try:
        q = df_today.filter(pl.col("symbol") == symbol).to_dicts()
        if not q:
            return None
        q = q[0]
    except Exception:  # noqa: BLE001 — 缓存行解析失败时不注入实时 K, 不阻断日 K
        return None

    close_price = kline_rollup.finite_positive(q.get("close"))
    if close_price is None:
        return None

    # 沿用完整日K接口原有的实时行投影, 避免增量接口形成第二套字段契约。
    # API 在非交易时段可能返回 open/high/low=0, 用 close 填充避免异常蜡烛。
    open_value = kline_rollup.finite_positive(q.get("open"))
    high_value = kline_rollup.finite_positive(q.get("high"))
    low_value = kline_rollup.finite_positive(q.get("low"))
    adjusted_open = open_value if open_value is not None else close_price
    adjusted_high = high_value if high_value is not None else close_price
    adjusted_low = low_value if low_value is not None else close_price
    live_row = {
        "date": str(enriched_date),
        "symbol": symbol,
        "open": adjusted_open,
        "high": adjusted_high,
        "low": adjusted_low,
        "close": close_price,
        "volume": q.get("volume"),
        "amount": q.get("amount"),
        "change_pct": q.get("change_pct"),
        "is_live": True,
    }
    # 原始价投影: 优先使用实时源行自带的 raw_*, 缺失时按同一复权因子反推
    # (与仓库既有 raw_of 口径一致); 非有限/<=0 一律 None, 绝不补零。
    raw_probe: dict = {
        "open": adjusted_open,
        "high": adjusted_high,
        "low": adjusted_low,
        "close": close_price,
    }
    for key in _DAILY_RAW_KEYS:
        if key in q:
            raw_probe[key] = q[key]
    raw_fields = kline_rollup.raw_ohlc_from_row(raw_probe)
    live_row.update(raw_fields)
    if adjustment == "none":
        live_row["open"] = raw_fields["raw_open"]
        live_row["high"] = raw_fields["raw_high"]
        live_row["low"] = raw_fields["raw_low"]
        live_row["close"] = raw_fields["raw_close"]
    for key in ("ma5", "ma10", "ma20", "ma30", "ma60",
                "macd_dif", "macd_dea", "macd_hist",
                "kdj_k", "kdj_d", "kdj_j",
                "boll_upper", "boll_lower",
                "rsi_6", "rsi_14", "rsi_24",
                "atr_14", "vol_ratio_5d"):
        if key in q and q[key] is not None:
            live_row[key] = q[key]
    return live_row


def _maybe_inject_live_candle(
    request: Request,
    symbol: str,
    rows: list[dict],
    asset_type: str = "stock",
    *,
    adjustment: str | None = None,
) -> list[dict]:
    """如果有当日实时 enriched 数据, 用实时数据生成今日蜡烛并追加/覆盖。"""
    live_row = _latest_live_candle(
        request, symbol, asset_type, adjustment=adjustment
    )
    if live_row is None:
        return rows

    # 如果已有今天的 enriched 行, 覆盖; 否则追加
    found = False
    for r in rows:
        if str(r.get("date")) == live_row["date"]:
            r.update(live_row)
            found = True
            break

    if not found:
        rows.append(live_row)

    return rows


@router.get("/daily/latest")
def get_daily_latest(
    request: Request,
    symbol: str = Query(..., description="标的代码,如 000001.SZ"),
    adjustment: Annotated[
        Literal["none", "forward"] | None,
        Query(description="受控复权口径: 仅 none(原始价) | forward(前复权); 不传保持既有默认行为"),
    ] = None,
):
    """返回内存中的当日单行 K 线, 供详情页实时增量更新。

    row 恒含 raw_open/raw_high/raw_low/raw_close; 传 adjustment=none 时
    OHLC 切换为原始价口径并回传 adjustment (非法值 422)。
    """
    adjustment = _validate_daily_adjustment(adjustment)
    repo = request.app.state.repo
    asset_type = repo.resolve_asset_type(symbol)
    row = _latest_live_candle(
        request, symbol, asset_type, refresh_asset=False, adjustment=adjustment
    )
    resp = {
        "symbol": symbol,
        "row": row,
        "source": "live" if row is not None else "none",
    }
    if adjustment is not None:
        resp["adjustment"] = adjustment
    return resp


def _rollup_data_synced_as_of(repo, asset_type: str) -> date | None:
    """只读查询仓库本地日线最新已同步落盘交易日 (不可查时 fail-closed 返回 None)。

    - 优先 ``repo.latest_enriched_date(asset_type)`` (与 rollup 读取的 enriched
      分区同源); stock 缺省时再回退 ``repo.latest_daily_date()``;
    - 仅用于周期桶收盘数据新鲜度判定 (``is_closed``), 不参与任何价格聚合;
    - 属性缺失 / 抛错 / 返回非日期 → ``None``, 由 service 严格判临时桶。
    """
    if asset_type == "stock":
        candidates: list[tuple[str, tuple]] = [
            ("latest_enriched_date", (asset_type,)),
            ("latest_daily_date", ()),
        ]
    else:
        candidates = [("latest_enriched_date", (asset_type,))]
    for method_name, args in candidates:
        try:
            getter = getattr(repo, method_name, None)
        except Exception:  # noqa: BLE001 — 只读探测, 不可查按 None
            continue
        if not callable(getter):
            continue
        try:
            value = getter(*args)
        except Exception:  # noqa: BLE001 — 只读探测, 不可查按 None
            continue
        if isinstance(value, datetime):
            value = value.date()
        if isinstance(value, str):
            try:
                value = date.fromisoformat(value[:10])
            except ValueError:
                continue
        if isinstance(value, date):
            return value
    return None


@router.get("/{symbol}/rollup")
def get_kline_rollup(
    request: Request,
    symbol: str,
    period: Annotated[
        Literal["week", "month"],
        Query(description="聚合周期: week=交易日历周(ISO 周一至周日) / month=自然月"),
    ] = "week",
    adjustment: Annotated[
        Literal["none", "forward"],
        Query(description="复权口径: 仅 none(不复权) | forward(前复权); raw/qfq/其它值 422 拒收"),
    ] = "forward",
    as_of: Annotated[
        date | None,
        Query(description="PIT 截点(北京时间交易日, 默认北京今天); 严格 trade_date <= as_of 先过滤"),
    ] = None,
    exclude_provisional: Annotated[
        bool,
        Query(description="true 时剔除当期未收盘临时桶(is_closed=False)"),
    ] = False,
):
    """周 K / 月 K OHLCV 只读聚合端点 (PR-UX1A, 严格 5 条硬口径)。

    - 源: 仅交易日日线; 时区 Asia/Shanghai; 周按交易日历周, 月按自然月
      (交易日/边界/末交易日复用 cn_trading_calendar 离线日历, 不另写漂移日历);
    - 桶: OHLCV + first_bar_time/last_bar_time/bar_count/is_closed/coverage
      + expected_trading_days + amount/volume 覆盖状态;
    - 复权: 整段同一口径, 仅 none | forward, 非法值 422 拒收;
    - 未收盘临时桶: is_closed=False + has_provisional_bar/provisional_notice;
      收盘判定结合北京当前时间与仓库日线最新同步日 (data_synced_as_of) 的数据
      新鲜度, 防止收盘后日线尚未入库时残缺末桶被误标已收盘;
    - 停牌不造零柱, 部分停牌 coverage=partial, 日历窗外 coverage=unknown;
      坏行 (NaN/Inf/<=0/OHLC 几何矛盾) 剔除并计入 invalid_bar_count /
      dropped_invalid_rows;
    - PIT: 先按 trade_date <= as_of 物理过滤, 再分组与计算 OHLCV;
    - 只读: 仅读取本地日线, 不写库、不触发任何外部同步/网络请求。
    """
    adjustment = _validate_daily_adjustment(adjustment) or "forward"
    repo = request.app.state.repo
    asset_type = repo.resolve_asset_type(symbol)
    cutoff = as_of or cn_today()
    data_synced_as_of = _rollup_data_synced_as_of(repo, asset_type)
    columns = ["date", "open", "high", "low", "close", "volume", "amount"]
    if asset_type != "index":
        # 指数无复权需求 (不读 raw_*); 股票/ETF enriched 落盘含原始价列。
        columns.extend(("raw_close", "raw_high", "raw_low"))
    df = repo.get_daily_asset(
        asset_type, symbol, date(1990, 1, 1), cutoff, columns=columns
    )
    rows = df.to_dicts() if df is not None and not df.is_empty() else []
    try:
        return kline_rollup.rollup_daily_bars(
            rows,
            symbol=symbol,
            period=period,
            adjustment=adjustment,
            as_of=cutoff,
            now=cn_now(),
            exclude_provisional=exclude_provisional,
            data_synced_as_of=data_synced_as_of,
        )
    except kline_rollup.KlineRollupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{symbol}/intraday-rollup")
def get_kline_intraday_rollup(
    request: Request,
    symbol: str,
    period: Annotated[
        str,
        Query(description="分钟聚合周期: 5m | 15m | 30m | 60m"),
    ] = "5m",
    adjustment: Annotated[
        str,
        Query(
            description="复权口径: 仅 none; 分钟聚合不支持日级复权因子投影 (forward/raw/qfq 均 422)"
        ),
    ] = "none",
    as_of: Annotated[
        str | None,
        Query(
            description="PIT 截点显式 ISO-8601 时间戳(含时分); 缺省 cn_now(); 日期级固定 422"
        ),
    ] = None,
    days: Annotated[
        int,
        Query(ge=1, le=60, description="回溯最近交易日数量"),
    ] = 10,
    exclude_provisional: Annotated[
        bool,
        Query(description="true 时剔除未收盘临时桶(is_closed=False)"),
    ] = False,
):
    """A 股盘中分钟桶 OHLCV 只读聚合端点 (PR-UX6-2A; 纯后端)。

    - 严格口径: 上游 timestamp_semantics 必须先由源码/元数据证明再显式传入；
      股票 ``kline_minute`` 已由 ``kline_sync.py:2215-2229`` 与
      ``minute_gaps.py:38-43`` 等证明为 ``end_labeled`` (bar_end 09:31..11:30 /
      13:01..15:00)；其余分区无独立证据时为 ``unknown`` 并一律 422，绝不猜测。
    - 分钟聚合不做日级复权因子投影: 仅 ``adjustment=none``，并要求所涉交易日
      分钟分区均为 raw 口径（``minute_adjust.minute_basis_is_raw``）；
      非 raw 或口径冲突一律 422，绝不谎称 none。
    - 只读: 仅调用 ``repo.get_minute_range``，绝不触发分钟补拉/外部网络/写盘。
    """
    try:
        kline_intraday_rollup.validate_period(period)
        kline_intraday_rollup.validate_adjustment(adjustment)
    except kline_intraday_rollup.KlineIntradayRollupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    try:
        as_of_effective = kline_intraday_rollup.parse_as_of_effective(
            as_of if as_of is not None else cn_now()
        )
    except kline_intraday_rollup.KlineIntradayRollupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo = request.app.state.repo
    asset_type = repo.resolve_asset_type(symbol)
    response = {
        "symbol": symbol,
        "period": period,
        "adjustment": adjustment,
        "timezone": kline_intraday_rollup.TIMEZONE,
        "schema_version": kline_intraday_rollup.SCHEMA_VERSION,
        "as_of_effective": as_of_effective.isoformat(),
        "source": "none",
        "bars": [],
        "exclude_provisional": bool(exclude_provisional),
        "excluded_provisional_bars": 0,
    }

    # 指数分钟 K 不落本地仓库，固定返回空 bars；绝不触发任何外部同步。
    if asset_type == "index":
        response.update(
            {
                "timestamp_semantics": None,
                "bar_data_hash": None,
                "source_snapshot_hash": None,
                "has_provisional_bar": False,
                "provisional_notice": None,
                "dropped_invalid_rows": 0,
            }
        )
        return response

    end = as_of_effective.date()
    start = end - timedelta(days=days * 3 + 20)
    df = repo.get_minute_range([symbol], start, end, asset_type=asset_type)
    rows = df.to_dicts() if df is not None and not df.is_empty() else []
    if not rows or "datetime" not in rows[0]:
        response.update(
            {
                "timestamp_semantics": None,
                "bar_data_hash": None,
                "source_snapshot_hash": None,
                "has_provisional_bar": False,
                "provisional_notice": None,
                "dropped_invalid_rows": 0,
            }
        )
        return response

    # ── 证明上游实际分区口径 + raw 基准 ──
    data_dir = repo_data_dir(repo)
    if not data_dir:
        raise HTTPException(
            status_code=422,
            detail="无法解析本地仓库 data_dir，拒绝在无口径证据时生成分钟聚合桶",
        )
    from app.services import minute_coverage, minute_gaps

    # ── PIT + days 窗口先于元数据校验：只校验最终 target_dates 分区 ──
    # 先按 Asia/Shanghai-aware 解析每行的 datetime，统计不可解析行并物理排除未来时刻；
    # 再按已证明的逐日口径（declared）从新到旧扫描，选出 days 个有有效 PIT 连续交易分钟的交易日。
    unparseable_datetime_rows = 0
    rows_by_day: dict[str, list[tuple[dict, datetime]]] = {}
    for row in rows:
        parsed = kline_intraday_rollup._as_cn_datetime(row.get("datetime"))
        if parsed is None:
            unparseable_datetime_rows += 1
            continue
        if parsed > as_of_effective:
            continue
        rows_by_day.setdefault(parsed.date().isoformat(), []).append((row, parsed))

    def _empty_response() -> dict:
        response.update(
            {
                "timestamp_semantics": None,
                "bar_data_hash": None,
                "source_snapshot_hash": None,
                "has_provisional_bar": False,
                "provisional_notice": None,
                "dropped_invalid_rows": unparseable_datetime_rows,
            }
        )
        return response

    if not rows_by_day:
        return _empty_response()

    # 口径声明位于分区 Parquet 的父目录（date=YYYY-MM-DD/），由
    # kline_sync.py:2221-2229 股票专有写路径落盘；先由实际数据行反推交易日，
    # 逐日读取声明，缺失/损坏/unknown 一律 fail-closed 422，绝不静默猜测。
    minute_root = minute_gaps.minute_dir_for_asset(Path(data_dir), asset_type)
    selected_dates: list[str] = []
    selected_declared: set[str] = set()
    selected_rows: list[dict] = []
    semantics: kline_intraday_rollup.TimestampSemantics | None = None
    for day_str in sorted(rows_by_day, reverse=True):
        try:
            day = datetime.strptime(day_str, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(
                status_code=422, detail=f"分钟行 datetime 非法，无法解析交易日: {day_str!r}"
            ) from None
        part = minute_root / f"date={day.isoformat()}" / "part.parquet"
        declared, source, _auction = minute_coverage.read_bar_convention(part)
        if declared not in ("bar_end", "bar_start") or (
            source != minute_gaps.CONVENTION_SOURCE_DECLARED
        ):
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{symbol} 分钟分区的 timestamp_semantics 未经源码/元数据证明"
                    f"（交易日 {day_str} 声明 {declared!r}），拒绝猜测并拒绝生成聚合桶"
                ),
            )
        day_sem = "end_labeled" if declared == "bar_end" else "start_labeled"
        # valid_rows 仅用于判定该日是否含有效 PIT 连续交易段分钟条；
        # 选中后把该日全部已通过 parsed <= as_of_effective 的原始行交给服务层做唯一权威校验/去重/计数。
        valid_rows = False
        for _row, parsed in rows_by_day[day_str]:
            close_time = (
                parsed + timedelta(minutes=1) if day_sem == "start_labeled" else parsed
            )
            if close_time > as_of_effective:
                continue
            if (
                parsed.second != 0
                or parsed.microsecond != 0
                or kline_intraday_rollup._bucket_bounds(
                    close_time, semantics="end_labeled", step=1
                )
                is None
            ):
                continue
            valid_rows = True
        if not valid_rows:
            continue
        selected_dates.append(day_str)
        selected_declared.add(declared)
        selected_rows.extend([row for row, _ in rows_by_day[day_str]])
        if len(selected_dates) == days:
            break

    if not selected_dates:
        return _empty_response()

    if len(selected_declared) != 1:
        raise HTTPException(
            status_code=422,
            detail=(
                f"{symbol} 选中的多个交易日分钟分区 timestamp_semantics 冲突"
                f"（声明 {sorted(selected_declared)}），拒绝猜测并拒绝生成聚合桶"
            ),
        )
    declared = next(iter(selected_declared))
    semantics = "end_labeled" if declared == "bar_end" else "start_labeled"

    # 所涉交易日必须全部为 raw 口径；非 raw / 冲突均 422，不得声称 adjustment=none。
    non_raw = []
    for day_str in selected_dates:
        day = datetime.strptime(day_str, "%Y-%m-%d").date()
        basis_info = minute_adjust.resolve_day_basis(data_dir, day, minute_root=minute_root)
        if basis_info["basis"] != "raw" or basis_info.get("conflict"):
            non_raw.append(day_str)
    if non_raw or not minute_adjust.minute_basis_is_raw(data_dir, minute_root=minute_root):
        raise HTTPException(
            status_code=422,
            detail=(
                "分钟聚合仅支持 adjustment=none 且要求上游分区为原始(raw)口径；"
                "检测到前复权/口径冲突日期 "
                f"{non_raw or '全局 .raw_basis 缺失'}，禁止把日级复权因子投影到分钟线或谎称 none"
            ),
        )

    try:
        payload = kline_intraday_rollup.rollup_intraday_minute_bars(
            selected_rows,
            symbol=symbol,
            period=period,
            adjustment=adjustment,
            timestamp_semantics=semantics,
            as_of=as_of_effective,
            exclude_provisional=exclude_provisional,
        )
    except kline_intraday_rollup.KlineIntradayRollupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    payload["dropped_invalid_rows"] += unparseable_datetime_rows
    payload["source"] = "local" if payload["bars"] else "none"
    return payload


class DailyBatchRequest:
    """批量日K请求。"""
    symbols: list[str]
    days: int = 12


@router.post("/daily-batch")
def get_daily_batch(request: Request, body: dict):
    """批量获取多只股票最近 N 天日K (OHLCV)。

    用于自选列表迷你蜡烛图等场景，只返回基础列，不返回全部 enriched 指标。
    """
    symbols = body.get("symbols", [])
    days = body.get("days", 12)
    if not symbols:
        return {"data": {}}
    days = max(5, min(60, days))

    repo = request.app.state.repo
    from datetime import timedelta

    import polars as pl

    # 窗口右端必须是北京今天: QuoteService 当日 flush 的分区日期是北京交易日。
    # 美西主机整个 A 股交易时段、UTC 主机北京 00:00-08:00, date.today() 比北京早一天,
    # 迷你蜡烛会把当日实时 K 排除在窗口外。
    end = cn_today()
    start = end - timedelta(days=days * 2)  # 多取一些确保交易日够

    cols = ["symbol", "date", "open", "high", "low", "close", "volume"]

    # 按资产类型分组: stock 走批量缓存; etf/index 逐只查独立存储 (数量少, 成本可忽略)
    stock_symbols: list[str] = []
    etf_symbols: list[str] = []
    index_symbols: list[str] = []
    for s in symbols:
        t = repo.resolve_asset_type(s)
        if t == "etf":
            etf_symbols.append(s)
        elif t == "index":
            index_symbols.append(s)
        else:
            stock_symbols.append(s)

    frames: list[pl.DataFrame] = []
    if stock_symbols:
        df_stock = repo.get_daily_batch(stock_symbols, start, end, columns=cols)
        if not df_stock.is_empty():
            frames.append(df_stock)
    for sym in etf_symbols:
        sub = repo.get_etf_daily(sym, start, end, columns=cols)
        if not sub.is_empty():
            frames.append(sub)
    for sym in index_symbols:
        sub = repo.get_index_daily(sym, start, end, columns=cols)
        if not sub.is_empty():
            frames.append(sub)

    if not frames:
        return {"data": {}}
    df = pl.concat(frames, how="diagonal_relaxed")

    # 按 symbol 分组, 每只取最近 N 条。
    # partition_by 一次切分, 避免 N 只自选时对同一批数据做 N 次全帧过滤。
    result: dict[str, list[dict]] = {}
    for part in df.partition_by("symbol", maintain_order=True):
        sub = part.sort("date").tail(days)
        if not sub.is_empty():
            result[sub["symbol"][0]] = sub.to_dicts()

    # 日K批量同为大响应端点 (千只自选 MB 级), 与分时各自独立压缩开关
    return _gzip_payload(request, {"data": result}, pref_key="daily_batch_compress")


@router.post("/minute-batch")
def get_minute_batch(request: Request, body: dict):
    """批量获取多只股票某天的分钟K (分时图用)。

    - 本地优先: 先从 kline_minute parquet 读, 完整的直接用
    - 缺失补拉: 本地不完整的 symbol 用 sync_minute_batch 批量实时拉 (不落库)
    - 需 Pro+ 权限 (kline.minute.batch)
    """
    from datetime import datetime

    import polars as pl

    from app.tickflow.capabilities import Cap

    symbols: list[str] = body.get("symbols", [])
    trade_date_str: str | None = body.get("date")
    # 增量响应: since (ISO datetime) 之前的K不回传, 客户端本地缓存合并。
    # since 应传客户端已持有的最后一根时间 — 形成中的动态K >= since, 每轮覆盖。
    since_str = body.get("since")
    since_dt: datetime | None = None
    if since_str:
        try:
            since_dt = datetime.fromisoformat(str(since_str))
            # 防御: 带 Z/偏移的 aware 输入 (如 toISOString) → 转北京墙钟再去 tz,
            # 否则与行里的 naive 北京时间比较会 TypeError 且差 8 小时
            if since_dt.tzinfo is not None:
                since_dt = since_dt.astimezone(ZoneInfo("Asia/Shanghai")).replace(tzinfo=None)
        except ValueError:
            since_dt = None
    # 自选分时本地优先标志: 全量分钟服务健康时, 股票缺口不再批量补拉
    # (本地分区由服务按间隔持续写入, 下一轮自然补全; 停牌/临停票补拉也是空, 无损)。
    # ETF 不在全量分钟 universe 内, 恒走补拉。服务不健康时回落现状补拉兜底。
    prefer_local = bool(body.get("prefer_local", False))
    if not symbols:
        return {"data": {}}

    repo = request.app.state.repo
    capset = request.app.state.capabilities

    # 权限守卫: 分钟K批量是 Pro+ 能力
    if not capset.has(Cap.KLINE_MINUTE_BATCH):
        raise HTTPException(status_code=403, detail="需要 Pro+ 权限 (kline.minute.batch)")

    trade_date = date.fromisoformat(trade_date_str) if trade_date_str else cn_today()

    # 非交易日(周末/节假日)才回退到最近有数据的交易日; 否则盘中会显示昨天而非今天。
    # 判据: 周末必回退; 工作日收盘后(>=15:30)仍无今日日K → 节假日, 回退。
    # (下方补拉已改为取到即落盘, 但只有真实交易时段才会写入当日分区,
    #  节假日当日分区恒为空, 不影响该回退判据。)
    if not trade_date_str:
        today = cn_today()
        # 周六/周日必非交易日; 工作日休市 (国庆等) 以交易日探针的「确定休市」为准,
        # 与 /api/index/minute 同口径 — 未知 (None) 维持下方收盘后判据
        need_fallback = today.weekday() >= 5 or trading_day.is_trading_day() is False
        if not need_fallback:
            now_cn = cn_now()
            after_close = now_cn.hour > 15 or (now_cn.hour == 15 and now_cn.minute >= 30)
            if after_close:
                latest_daily = repo.latest_daily_date()
                if latest_daily is None or latest_daily < today:
                    need_fallback = True
        if need_fallback:
            recent_date = repo.latest_minute_date_global()
            if recent_date is None:
                recent_date = repo.latest_daily_date()
            if recent_date is not None:
                trade_date = recent_date

    # Step 1: 本地优先 — 一次 scan 读全部 symbol 当日分钟K (股票 / ETF 分钟数据分开存储)
    etf_set = repo.get_etf_symbol_set()
    stock_syms = [s for s in symbols if s not in etf_set]
    etf_syms = [s for s in symbols if s in etf_set]
    df_local = repo.get_minute_batch(stock_syms, trade_date)
    if etf_syms:
        df_etf = repo.get_minute_batch(etf_syms, trade_date, asset_type="etf")
        if df_local.is_empty():
            df_local = df_etf
        elif not df_etf.is_empty():
            df_local = pl.concat([df_local, df_etf], how="diagonal_relaxed")

    # 期望条数 (盘中按当前时刻估算, 盘后 240)
    now = cn_now()
    h, m = now.hour, now.minute
    if trade_date != cn_today():
        expected = 240
    elif h < 9 or (h == 9 and m < 30):
        expected = 0
    elif h < 11 or (h == 11 and m <= 30):
        expected = (h - 9) * 60 + m - 30
    elif h < 13:
        expected = 120
    elif h < 15:
        expected = 120 + (h - 13) * 60 + m
    else:
        expected = 240

    # 本地状态分类 (补拉已改为取到即落盘, 完整性判定随之收紧):
    # - fresh:  根数 >= 期望-2 (时间边界容差), 直接用本地。原 0.9 比例阈值会让
    #           持久化数据在 90% 处冻结尾巴, 必须按根数差判。
    # - holes:  缺K → 全天重拉回填, 否则"最后一根+1min"的增量窗口永远不会
    #           回看洞。含两种: 中间的洞 (相邻间距非 1 分钟 / 非午休 91 分钟)
    #           与前部的洞 (首根显著晚于开盘 — 盘中重启/停机跨开盘的残留,
    #           连续的尾部K会被增量锚定锁死, 同样必须全天重拉)。
    # - stale:  仅尾部落后 → 增量拉, 请求量从"每轮全天"降为"每轮一根"量级。
    _lunch_gap_min = 91  # 11:30 → 13:01
    # 前部洞基准: 开盘后 6 分钟 (容许无集合竞价K的数据源)。晚开/停牌复牌的票
    # 也会命中 → 全天拉幂等, 至多多一次批量请求, 与中间洞同一代价模型。
    day_open_floor = datetime(trade_date.year, trade_date.month, trade_date.day, 9, 36, 0)

    def _has_holes(sub: pl.DataFrame) -> bool:
        if not sub.is_empty() and sub["datetime"][0] > day_open_floor:
            return True
        gaps = sub["datetime"].diff().dt.total_minutes().drop_nulls()
        return gaps.filter((gaps != 1) & (gaps != _lunch_gap_min)).len() > 0

    result: dict[str, list[dict]] = {}
    full_pull: list[str] = []          # 无数据或中间有洞 → 全天拉
    stale_last: dict[str, datetime] = {}  # 尾部落后 → symbol → 最后一根时间
    local_parts: dict[str, pl.DataFrame] = {}
    if not df_local.is_empty():
        for part in df_local.partition_by("symbol", maintain_order=True):
            local_parts[part["symbol"][0]] = part.sort("datetime")
    fresh_floor = max(0, expected - 2)
    for sym in symbols:
        sub = local_parts.get(sym, pl.DataFrame())
        if expected == 0 or sub.height >= fresh_floor:
            if not sub.is_empty():
                result[sym] = sub.to_dicts()
            continue
        if sub.is_empty() or _has_holes(sub):
            full_pull.append(sym)
        else:
            stale_last[sym] = sub["datetime"][-1]

    # prefer_local 生效判定: 仅当全量分钟服务健康 (freshness 契约, 见 minute_refresh.is_healthy)
    full_minute_healthy = False
    if prefer_local:
        svc = getattr(request.app.state, "minute_refresh", None)
        full_minute_healthy = bool(svc is not None and svc.is_healthy())
    if full_minute_healthy:
        # 纯尾部落后 (stale_last): 服务的增量轮下一轮就会补上, 股票不补拉省请求。
        # 空洞 (full_pull: 空分区 / 中间洞 / 前部洞): 服务增量锚定本地最新时间,
        # 永远不会回看洞 → 不压制, 由端点全天拉取并落盘修复。
        # ETF 不在服务 universe 内, 两类均维持补拉。
        for sym in stale_last:
            if sym not in etf_set:
                sub = local_parts.get(sym)
                if sub is not None and not sub.is_empty():
                    result[sym] = sub.to_dicts()
        stale_last = {s: t for s, t in stale_last.items() if s in etf_set}

    # Step 2: 补拉并落盘 (取到即写, upsert 语义; 下一轮命中本地, 请求量骤降)。
    # 落盘失败只降级 (log 后继续返回本轮数据), 不影响响应 —— 持久化是优化而非正确性前提。
    # 契约: 本端点只接受 stock/ETF (指数分钟K走 /api/index/minute 独立路径),
    # 按 asset_type 拆分调用 (自定义源 / TickFlow 路由均依赖 asset_type 正确传递)。
    day_start = datetime(trade_date.year, trade_date.month, trade_date.day, 9, 25, 0)
    session_end = datetime(trade_date.year, trade_date.month, trade_date.day, 15, 5, 0)
    lim = capset.limits(Cap.KLINE_MINUTE_BATCH)
    minute_dirs = {
        "stock": repo.store.data_dir / "kline_minute",
        "etf": repo.store.data_dir / "kline_etf_minute",
    }
    live_map: dict[str, pl.DataFrame] = {}

    def _pull(asset: str, sym_list: list[str], start: datetime) -> None:
        if not sym_list:
            return
        data_dir = repo.store.data_dir
        minute_dir = minute_dirs[asset]
        fetch_raw = (
            minute_adjust.minute_basis_is_raw(data_dir, minute_root=minute_dir)
            or minute_adjust.day_requires_raw(data_dir, trade_date, minute_root=minute_dir)
        )
        df_live = kline_sync.sync_minute_batch(
            sym_list,
            start_time=start,
            end_time=session_end,
            batch_size=lim.batch if lim else None,
            rpm=lim.rpm if lim else None,
            asset_type=asset,
            raw_basis=fetch_raw,
        )
        if df_live.is_empty():
            return
        try:
            # 读-改-写必须持仓库写锁 (与全量分钟服务/盘后同步同一纪律, Windows 临时文件占用)。
            # 仅在拿到真实目录时落盘: data_dir 异常 (非 Path) 时跳过, 只返回本轮数据。
            # 落盘必须是原始口径 (raw_basis=True 时 sync 已按 adjust='none' 取回);
            # 对外响应再统一复权投影。
            if isinstance(minute_dir, Path):
                with repo._write_lock:
                    kline_sync._write_minute_partition(df_live, minute_dir)
                if fetch_raw and "datetime" in df_live.columns:
                    try:
                        days = sorted({
                            d for d in df_live.select(pl.col("datetime").dt.date())
                            .to_series().to_list() if d is not None
                        })
                        for d in days:
                            minute_adjust.write_day_basis(
                                data_dir, d, basis="raw", source="minute_api",
                                row_count=None, caliber_ok=None,
                                minute_root=minute_dir,
                            )
                    except Exception as e:  # noqa: BLE001
                        logger.warning("minute-batch 落盘 sidecar 写入失败: %s", e)
        except Exception as e:  # noqa: BLE001
            logger.warning("minute-batch 补拉落盘失败 (降级为仅返回): %s", e)
        if minute_reads_are_adjusted(data_dir, trade_date, minute_root=minute_dir):
            df_live = minute_adjust.apply_minute_adjustment(
                df_live, repo.store.data_dir, asset,
            )
        for part in df_live.partition_by("symbol", maintain_order=True):
            live_map[part["symbol"][0]] = part.sort("datetime")

    _pull("stock", [s for s in full_pull if s not in etf_set], day_start)
    _pull("etf", [s for s in full_pull if s in etf_set], day_start)
    if stale_last:
        # 增量公共起点 = 最旧的最后一根本身: 最后一根是形成中的动态K (分钟内
        # 收盘/量/额持续变化), 必须重拉并以定版值覆盖; 重叠由 upsert/合并去重吸收
        inc_start = min(stale_last.values())
        if inc_start < session_end:
            _pull("stock", [s for s in stale_last if s not in etf_set], inc_start)
            _pull("etf", [s for s in stale_last if s in etf_set], inc_start)

    # 合并: 有增量/回填的 symbol = 本地 + 拉取 upsert; 仅拉到的 (missing) 直接进结果
    for sym, sub in local_parts.items():
        live = live_map.get(sym)
        if live is not None:
            merged = (
                pl.concat([sub, live])
                .unique(subset=["symbol", "datetime"], keep="last")
                .sort("datetime")
            )
            result[sym] = merged.to_dicts()
    for sym, live in live_map.items():
        if sym not in result:
            result[sym] = live.to_dicts()

    # since 增量过滤: 只回 >= since 的K (含动态最后一根), 无新增的 symbol 不回
    if since_dt is not None:
        result = {
            sym: [r for r in rows if r["datetime"] >= since_dt]
            for sym, rows in result.items()
        }
        result = {sym: rows for sym, rows in result.items() if rows}

    return _gzip_payload(
        request,
        {
            "data": result,
            "full_minute_local": full_minute_healthy,
            "incremental": since_dt is not None,
        },
        pref_key="minute_batch_compress",
    )


def _minute_chart_payload(symbol: str, payload: dict) -> dict:
    """分时响应补上与日 K 买卖点相同的 t_trade. 失败时 marks 为空, K 线照常返回."""
    from app.services.trade_marks import t_trade_from_bars

    day = payload.get("date")
    rows = payload.get("rows")
    payload["t_trade"] = t_trade_from_bars(
        rows if isinstance(rows, list) else [],
        symbol=symbol,
        day=str(day)[:10] if day else None,
        prev_close=payload.get("prev_close"),
    )
    return payload


@router.get("/minute-range")
def get_minute_range(
    request: Request,
    symbol: str = Query(..., description="标的代码"),
    days: int = Query(10, ge=1, le=20, description="最近交易日数量"),
):
    """读取单只标的最近 N 个已落库交易日的分钟 K。"""
    import polars as pl

    repo = request.app.state.repo
    asset_type = repo.resolve_asset_type(symbol)
    stock_info = (
        _get_stock_info(repo, symbol)
        if asset_type == "stock"
        else _get_asset_info(repo, symbol, asset_type)
    )
    base_response = {
        "symbol": symbol,
        "name": stock_info.get("name"),
        "asset_type": asset_type,
        "requested_days": days,
    }

    # 指数分钟 K 不落本地仓库, 最新分时仍由 /api/index/minute 实时读取。
    if asset_type == "index":
        return _gzip_payload(
            request,
            {**base_response, "sessions": [], "source": "none"},
            pref_key="minute_batch_compress",
        )

    end = cn_today()
    start = end - timedelta(days=days * 3 + 20)
    minute = repo.get_minute_range([symbol], start, end, asset_type=asset_type)
    if minute.is_empty() or "datetime" not in minute.columns:
        return _gzip_payload(
            request,
            {**base_response, "sessions": [], "source": "none"},
            pref_key="minute_batch_compress",
        )

    minute = minute.with_columns(
        pl.col("datetime").dt.date().alias("_trade_date"),
    )
    trade_dates = sorted(minute["_trade_date"].unique().to_list())[-days:]
    previous_closes = _get_previous_closes(repo, symbol, trade_dates, asset_type)
    row_columns = [
        column
        for column in (
            "datetime", "open", "high", "low", "close", "volume", "amount"
        )
        if column in minute.columns
    ]
    sessions = []
    for trade_date in trade_dates:
        rows = (
            minute.filter(pl.col("_trade_date") == trade_date)
            .sort("datetime")
            .select(row_columns)
            .to_dicts()
        )
        if rows:
            sessions.append(_minute_chart_payload(symbol, {
                "date": trade_date.isoformat(),
                "prev_close": previous_closes.get(trade_date),
                "rows": rows,
            }))

    return _gzip_payload(
        request,
        {
            **base_response,
            "sessions": sessions,
            "source": "local" if sessions else "none",
        },
        pref_key="minute_batch_compress",
    )


@router.get("/minute")
def get_minute(
    request: Request,
    symbol: str = Query(..., description="标的代码"),
    trade_date: date | None = Query(  # noqa: B008 — FastAPI 查询参数默认值写法
        None, alias="date", description="交易日期, 默认最新"
    ),
    live: bool = Query(False, description="当日盘中跳过本地优先, 直接实时拉取(个股详情分时轮询用)"),
):
    """读取某只股票某天的分钟 K 线。

    - 本地有完整数据(240条) → 直接返回
    - 本地无数据或不完整 → 从有效分钟数据源实时拉取返回(不写入)
    - 自定义源失败时, 仅具备 TickFlow 单股分钟能力才回退 TickFlow
    - live=true 且当日连续竞价时段 → 跳过本地优先直接实时拉取:
      盘中分钟增量落盘的本地分区按 ≥60s 轮次更新, 90% 完整度启发式会让
      详情分时图停在上一增量轮, 与行情列表的节奏脱节
    """
    repo = request.app.state.repo
    capset = request.app.state.capabilities
    data_dir = repo.store.data_dir
    asset_type = repo.resolve_asset_type(symbol)
    minute_root = data_dir / ("kline_etf_minute" if asset_type == "etf" else "kline_minute")
    raw_basis = minute_adjust.minute_basis_is_raw(data_dir, minute_root=minute_root)
    stock_info = _get_stock_info(repo, symbol) if asset_type == "stock" else _get_asset_info(repo, symbol, asset_type)
    stock_name = stock_info.get("name")

    if trade_date is None:
        # 默认看今天, 而不是本地落盘的最近日 (盘中后者是昨天)。
        # 非交易日(周末/节假日)才回退到本地最近有数据的交易日。
        today = cn_today()
        # 同 /minute-batch: 周末必回退, 工作日休市以交易日探针「确定休市」为准
        need_fallback = today.weekday() >= 5 or trading_day.is_trading_day() is False
        if not need_fallback:
            now_cn = cn_now()
            after_close = now_cn.hour > 15 or (now_cn.hour == 15 and now_cn.minute >= 30)
            if after_close:
                latest_daily = repo.latest_daily_date()
                if latest_daily is None or latest_daily < today:
                    need_fallback = True
        if need_fallback:
            recent = repo.latest_minute_date(symbol, asset_type=asset_type)
            if recent is None:
                recent = repo.latest_daily_date()
            trade_date = recent if recent is not None else today
        else:
            trade_date = today
    if trade_date is None:
        # 本地无任何分钟K, 尝试从当前有效分钟源拉取当天
        trade_date = cn_today()
        raw_basis = raw_basis or minute_adjust.day_requires_raw(
            data_dir, trade_date, minute_root=minute_root,
        )
        project_basis = minute_reads_are_adjusted(
            data_dir, trade_date, minute_root=minute_root,
        )
        df = kline_sync.fetch_minute_single(
            symbol, trade_date, asset_type=asset_type, capset=capset,
            raw_basis=raw_basis,
        )
        if project_basis:
            df = minute_adjust.apply_minute_adjustment(df, repo.store.data_dir, asset_type)
        price_limit = _get_price_limit_info(
            repo, symbol, trade_date, asset_type, stock_name,
        )
        prev_close = _get_previous_closes(
            repo, symbol, [trade_date], asset_type,
        ).get(trade_date)
        return _gzip_payload(
            request,
            _minute_chart_payload(symbol, {
                "symbol": symbol, "name": stock_name, "stock_info": stock_info,
                "date": str(trade_date), "rows": df.to_dicts(),
                "source": "live" if not df.is_empty() else "none",
                "asset_type": asset_type,
                "price_limit": price_limit,
                "prev_close": prev_close,
            }),
            pref_key="minute_batch_compress",
        )

    prev_close = _get_previous_closes(
        repo, symbol, [trade_date], asset_type,
    ).get(trade_date)
    raw_basis = raw_basis or minute_adjust.day_requires_raw(
        data_dir, trade_date, minute_root=minute_root,
    )
    project_basis = minute_reads_are_adjusted(
        data_dir, trade_date, minute_root=minute_root,
    )
    price_limit = _get_price_limit_info(
        repo, symbol, trade_date, asset_type, stock_name,
    )

    if live and trade_date == cn_today() and in_continuous_session():
        # 详情分时轮询: 当日盘中实时拉取最新一根K, 不落盘; 拉空(源侧延迟/
        # 时段边界)则落回下方本地优先路径。
        live_df = kline_sync.fetch_minute_single(
            symbol, trade_date, asset_type=asset_type, capset=capset,
            raw_basis=raw_basis,
        )
        if not live_df.is_empty():
            if project_basis:
                live_df = minute_adjust.apply_minute_adjustment(
                    live_df, repo.store.data_dir, asset_type,
                )
            return _gzip_payload(
                request,
                _minute_chart_payload(symbol, {
                    "symbol": symbol, "name": stock_name, "stock_info": stock_info,
                    "date": str(trade_date), "rows": live_df.to_dicts(),
                    "source": "live", "asset_type": asset_type,
                    "price_limit": price_limit, "prev_close": prev_close,
                }),
                pref_key="minute_batch_compress",
            )

    df = repo.get_minute(symbol, trade_date, asset_type=asset_type)

    # 完整交易日应有 240 条分钟K；如果是今天(盘中)，期望条数按已交易分钟估算
    expected = 240
    today = cn_today()
    if trade_date == today:
        now = cn_now()
        h, m = now.hour, now.minute
        if h < 9 or (h == 9 and m < 30):
            expected = 0  # 还没开盘
        elif h < 11 or (h == 11 and m <= 30):
            expected = (h - 9) * 60 + m - 30  # 9:30 起
        elif h < 13:
            expected = 120  # 午休
        elif h < 15:
            expected = 120 + (h - 13) * 60 + m
        else:
            expected = 240

    is_complete = not df.is_empty() and len(df) >= expected * 0.9  # 允许 10% 容差

    if is_complete:
        return _gzip_payload(
            request,
            _minute_chart_payload(symbol, {
                "symbol": symbol, "name": stock_name, "stock_info": stock_info,
                "date": str(trade_date), "rows": df.to_dicts(), "source": "local",
                "asset_type": asset_type,
                "price_limit": price_limit,
                "prev_close": prev_close,
            }),
            pref_key="minute_batch_compress",
        )

    # 本地不完整或无数据 → 从当前有效分钟源实时拉取
    live_df = kline_sync.fetch_minute_single(
        symbol, trade_date, asset_type=asset_type, capset=capset,
        raw_basis=raw_basis,
    )
    if project_basis and not live_df.is_empty():
        live_df = minute_adjust.apply_minute_adjustment(
            live_df, repo.store.data_dir, asset_type,
        )
    return _gzip_payload(
        request,
        _minute_chart_payload(symbol, {
            "symbol": symbol, "name": stock_name, "stock_info": stock_info,
            "date": str(trade_date), "rows": live_df.to_dicts(),
            "source": "live" if not live_df.is_empty() else "none",
            "asset_type": asset_type,
            "price_limit": price_limit,
            "prev_close": prev_close,
        }),
        pref_key="minute_batch_compress",
    )


@router.post("/sync")
def sync_symbol(
    request: Request,
    symbol: str = Query(...),
    days: int = Query(250, ge=10, le=2000),
):
    """手动触发单股同步(Free 用户在 K 线页用)。"""
    repo = request.app.state.repo
    capset = request.app.state.capabilities
    zero: list[str] = []
    n = kline_sync.sync_and_persist_daily_batch([symbol], repo, capset, count=days, zero_row_out=zero)
    resp = {"symbol": symbol, "rows_written": n}
    if zero:
        resp["zero_row_symbols"] = zero
    return resp


@router.post("/sync_batch", deprecated=True, description="已废弃：单股同步请改用 POST /api/kline/sync（逐只调用）；批量同步请走每日管线。")
def sync_batch(
    request: Request,
    symbols: list[str],
    days: int = Query(250, ge=10, le=2000),
):
    repo = request.app.state.repo
    capset = request.app.state.capabilities
    zero: list[str] = []
    n = kline_sync.sync_and_persist_daily_batch(symbols, repo, capset, count=days, zero_row_out=zero)
    resp = {"symbols": symbols, "rows_written": n}
    if zero:
        # fail-loud (#302): 裸符号被跳过/上游 200 空数据的标的显式列出,
        # 不再"回填显示成功、实际全库 0 行"
        resp["zero_row_symbols"] = zero
    return resp


@router.post("/refresh_views")
def refresh_views(request: Request):
    """刷新所有 DuckDB 视图(解决视图状态不一致问题)。"""
    from app.jobs.daily_pipeline import _refresh_views
    repo = request.app.state.repo
    _refresh_views(repo)
    return {"status": "ok"}


@router.post("/sync_minute")
async def sync_minute(request: Request):
    """手动触发分钟 K 同步(全市场)。返回 pipeline job_id 可轮询进度。

    body 可选: { "days": int } — 指定拉取天数 (不传则用偏好设置)。
    """
    # 可选 body: { "days": int, "extend": bool }
    # days: 拉取天数; extend: 向前扩展模式 (从最早数据往前补)
    body = {}
    with contextlib.suppress(Exception):
        body = await request.json()
    return await trigger_minute_sync(
        request.app.state.repo,
        request.app.state.capabilities,
        override_days=body.get("days"),
        extend_flag=body.get("extend"),
    )


async def trigger_minute_sync(repo, capset, *, override_days=None, extend_flag=None) -> dict:
    """触发分钟K同步/向前扩展后台任务(HTTP 端点与 AI 助手共用同一条触发路径)。"""
    import asyncio

    from app.api.data import invalidate_storage_cache
    from app.services.pipeline_jobs import (
        JobCancelledError,
        job_store,
        release_run_slot,
        run_with_capacity,
        try_acquire_run_slot,
    )
    from app.services.preferences import get_minute_sync_days
    from app.tickflow.pools import get_pool

    if not _minute_allowed(capset):
        raise HTTPException(status_code=403, detail="需要 Pro+ 权限")
    # 分钟K全市场同步是长任务(数据量是日K的 ~240 倍),用更宽松的卡死阈值
    job_id, is_new = job_store.create(long_running=True)
    if not is_new:
        return {"status": "reused", "job_id": job_id}

    async def task() -> None:
        if not try_acquire_run_slot(job_id):
            job_store.fail(job_id, "已有数据任务在运行(或上一次任务卡死未结束),请稍后再试")
            return
        loop = asyncio.get_event_loop()

        def progress(stage: str, pct: int, msg: str) -> None:
            job_store.progress(job_id, stage, pct, msg)

        try:
            progress("sync_minute", 5, "解析标的池…")
            universe = sorted(set(get_pool("watchlist")) | set(get_pool("CN_Equity_A")))
            # 补充 instruments 全量标的，覆盖北交所、新股等
            inst_path = repo.store.data_dir / "instruments" / "instruments.parquet"
            if inst_path.exists():
                try:
                    import polars as pl
                    inst = pl.read_parquet(inst_path, columns=["symbol"])
                    universe = sorted(set(universe) | set(inst["symbol"].to_list()))
                except Exception:  # noqa: BLE001
                    pass
            # 剔除指数 symbol: 指数分钟K无本地存储, 落库会污染 kline_minute
            index_set = repo.get_index_symbol_set()
            universe = [s for s in universe if s not in index_set]
            progress("sync_minute", 10, f"标的池 {len(universe)} 只")

            days = override_days if override_days else get_minute_sync_days()
            # extend=1 → 向前扩展; days>=365 也自动向前扩展
            extend_backward = bool(extend_flag) or days >= 365

            def _on_chunk(done: int, total: int, seg_label: str) -> None:
                # 进度映射: 10% (标的池解析完) → 95%, 留 5% 给写入+刷新
                pct = 10 + int((done / max(total, 1)) * 85)
                progress("sync_minute", pct, f"拉取分钟K… {done}/{total} 批 [{seg_label}]")

            def _run():
                return kline_sync.sync_and_persist_minute(
                    universe, repo, capset, days=days,
                    extend_backward=extend_backward,
                    on_chunk_done=_on_chunk,
                )

            written = await loop.run_in_executor(_long_task_executor, run_with_capacity, job_id, _run)

            # 刷新视图
            from app.jobs.daily_pipeline import _refresh_single_view
            _refresh_single_view(repo, "kline_minute")

            progress("done", 100, f"分钟 K 同步完成,{written} 行")
            job_store.succeed(job_id, {"minute_rows": written, "universe_size": len(universe)})
            invalidate_storage_cache()
        except JobCancelledError:
            # 已由 terminate() 标记失败, 拉取线程在分块回调处自行退出
            invalidate_storage_cache()
        except Exception as e:  # noqa: BLE001
            job_store.fail(job_id, str(e))
            invalidate_storage_cache()
        finally:
            release_run_slot(job_id)

    asyncio.create_task(task())  # noqa: RUF006 — 既有后台任务语义, 不改生命周期
    return {"status": "started", "job_id": job_id}


@router.post("/sync_minute_single")
async def sync_minute_single(request: Request, body: dict):
    """手动拉取单只股票的分钟K并落库 (口径随基准标记: 未迁移=前复权, 已迁移=原始)。

    body: { "symbol": "000001.SZ" }
    用于个股分时图"获取数据"按钮: 本地无数据时单独拉取并持久化。
    """
    import asyncio

    from app.services.preferences import get_minute_sync_days

    symbol = body.get("symbol", "").strip()
    if not symbol:
        raise HTTPException(status_code=400, detail="symbol 不能为空")

    requested_days = body.get("days")
    if requested_days is not None:
        if isinstance(requested_days, bool) or not isinstance(requested_days, int):
            raise HTTPException(status_code=400, detail="days 必须是整数")
        if requested_days < 1 or requested_days > 30:
            raise HTTPException(status_code=400, detail="days 必须在 1 到 30 之间")

    repo = request.app.state.repo
    capset = request.app.state.capabilities

    # 指数分钟K无本地存储, 落库会污染股票分钟表 kline_minute;
    # 指数分钟数据走 /api/index/minute 实时读取, 此端点显式拒绝。
    if repo.resolve_asset_type(symbol) == "index":
        raise HTTPException(status_code=400, detail="指数分钟K不支持落库同步 (指数分钟数据走 /api/index/minute 实时读取)")

    if not _minute_allowed(capset):
        raise HTTPException(status_code=403, detail="需要 Pro+ 权限")

    days = requested_days if requested_days is not None else get_minute_sync_days()
    loop = asyncio.get_event_loop()

    def _run():
        return kline_sync.sync_and_persist_minute([symbol], repo, capset, days=days, force_full_days=True)

    written = await loop.run_in_executor(_long_task_executor, _run)

    # 刷新视图
    from app.jobs.daily_pipeline import _refresh_single_view
    _refresh_single_view(repo, "kline_minute")

    return {"status": "ok", "symbol": symbol, "rows": written}


@router.post("/minute-migrate")
async def minute_migrate(request: Request):
    """存量分钟K迁移为原始口径并启用读取时复权 (幂等, 见 services/minute_adjust)。

    - 用日K原始收盘价做锚点, 把历史"拉取时前复权"的分区换算回原始价;
    已是原始价的行 (全量分钟落盘) 锚点 k≈1 自动跳过;
    - 全部分区成功后创建 .raw_basis 标记: 此后读取自动复权投影、拉取改取原始价;
    - 失败不标记, 可重复调用续跑 (已换算分区二次运行为 no-op)。
    返回 { partitions, converted_symbols, skipped_no_daily, failed, marked }。
    """
    import asyncio

    repo = request.app.state.repo
    loop = asyncio.get_event_loop()
    stats = await loop.run_in_executor(
        _long_task_executor,
        lambda: minute_adjust.migrate_minute_to_raw(
            repo.store.data_dir, write_lock=repo._write_lock,
        ),
    )
    if stats.get("marked"):
        from app.jobs.daily_pipeline import _refresh_single_view
        _refresh_single_view(repo, "kline_minute")
        _refresh_single_view(repo, "kline_etf_minute")
    return {"status": "ok", **stats}


@router.post("/clear_minute")
async def clear_minute(request: Request):
    """清空全部分钟K数据 (仅 kline_minute, 不影响其他数据)。

    删除 data/kline_minute/ 下所有分区 parquet, 刷新视图。
    需二次确认: body { "confirm": true }。
    """
    import shutil

    body = await request.json() if request.method == "POST" else {}
    if not body.get("confirm"):
        raise HTTPException(status_code=400, detail="需传 confirm: true 以确认清空")

    repo = request.app.state.repo
    minute_dir = repo.store.data_dir / "kline_minute"

    # 统计待删除行数 (用于返回)
    removed = 0
    if minute_dir.exists():
        with contextlib.suppress(Exception):
            # execute_one (cursor+close): 直连 db.execute 的未消费结果集会在 Windows 上
            # 钉住分区句柄, 导致下方 rmtree 静默删不掉被钉文件
            result = repo.execute_one("SELECT COUNT(*) AS cnt FROM kline_minute")
            removed = result[0] if result else 0
        # 仅删 kline_minute 目录, 绝不触碰其他目录
        shutil.rmtree(minute_dir, ignore_errors=True)

    # 刷新视图 (重建空视图)
    from app.jobs.daily_pipeline import _refresh_single_view
    _refresh_single_view(repo, "kline_minute")

    from app.api.data import invalidate_storage_cache
    invalidate_storage_cache()

    logger.info("minute K cleared: %d rows removed", removed)
    return {"status": "ok", "removed": removed}


@router.post("/extend_history")
async def extend_history(request: Request):
    """向前扩展历史日K数据 — 独立于盘后管道。

    body: { "value": int, "unit": "day"|"month"|"year", "asset_type": "stock"|"etf"|"index" }
    asset_type 缺省为 stock (兼容旧调用)。三族各自独立落盘, 深度需分别补。
    返回 job_id,可轮询 /api/pipeline/jobs 查看进度。
    """
    import asyncio
    import traceback as _tb
    try:
        body = await request.json()
        value = body.get("value")
        unit = body.get("unit", "month")
        asset_type = body.get("asset_type", "stock")
        if not value or value <= 0:
            raise HTTPException(status_code=400, detail="value 必须为正整数")
        if unit not in ("day", "month", "year"):
            raise HTTPException(status_code=400, detail="unit 只支持 day/month/year")
        if asset_type not in ("stock", "etf", "index"):
            raise HTTPException(status_code=400, detail="asset_type 只支持 stock/etf/index")

        repo = request.app.state.repo
        capset = request.app.state.capabilities

        from app.tickflow.capabilities import Cap
        if not capset.has(Cap.KLINE_DAILY_BATCH):
            raise HTTPException(status_code=403, detail="需要 Pro+ 权限 (batch K-line)")

        from app.api.data import invalidate_storage_cache
        from app.services.extend_history import run_extend_history
        from app.services.pipeline_jobs import (
            JobCancelledError,
            job_store,
            release_run_slot,
            run_with_capacity,
            try_acquire_run_slot,
        )

        job_id, is_new = job_store.create()
        if not is_new:
            return {"status": "reused", "job_id": job_id}

        async def task() -> None:
            if not try_acquire_run_slot(job_id):
                job_store.fail(job_id, "已有数据任务在运行(或上一次任务卡死未结束),请稍后再试")
                return
            loop = asyncio.get_event_loop()

            def progress(stage: str, pct: int, msg: str,
                         stage_pct: int | None = None, skip_log: bool = False) -> None:
                job_store.progress(job_id, stage, pct, msg,
                                   stage_pct=stage_pct, skip_log=skip_log)

            try:
                result = await loop.run_in_executor(
                    _long_task_executor, run_with_capacity, job_id,
                    lambda: run_extend_history(repo, capset, value, unit,
                                               on_progress=progress, asset_type=asset_type),
                )
                if "error" in result:
                    job_store.fail(job_id, result["error"])
                else:
                    job_store.succeed(job_id, result)
                invalidate_storage_cache()
            except JobCancelledError:
                # 已由 terminate() 标记失败, 拉取线程在分块回调处自行退出
                invalidate_storage_cache()
            except Exception as e:
                logger.exception("extend_history failed: job_id=%s", job_id)
                job_store.fail(job_id, str(e))
                invalidate_storage_cache()
            finally:
                release_run_slot(job_id)

        asyncio.create_task(task())  # noqa: RUF006 — 既有后台任务语义, 不改生命周期
        return {"status": "started", "job_id": job_id}
    except HTTPException:
        raise
    except Exception as e:
        logger.error("extend_history error: %s\n%s", e, _tb.format_exc())
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/repair_daily")
async def repair_daily(request: Request):
    """修正 / 补全日K数据 — 从指定起始日期重拉到今天。

    典型场景: 昨天没看盘 / 服务挂了,本地日K缺了若干天。
    用户选起始日期,复用盘后管道全流程重拉 [start_date ~ 今天]。

    body: { "start_date": "YYYY-MM-DD" }
    返回 job_id,可轮询 /api/pipeline/jobs 查看进度。
    """
    import asyncio
    import traceback as _tb
    from datetime import date as _date
    try:
        body = await request.json()
        raw = body.get("start_date")
        if not raw:
            raise HTTPException(status_code=400, detail="start_date 必填 (YYYY-MM-DD)")
        try:
            start_date = _date.fromisoformat(str(raw))
        except ValueError as exc:
            raise HTTPException(
                status_code=400, detail="start_date 格式错误 (应为 YYYY-MM-DD)"
            ) from exc

        if start_date > cn_today():
            raise HTTPException(status_code=400, detail="起始日期不能晚于今天")

        repo = request.app.state.repo
        capset = request.app.state.capabilities

        from app.tickflow.capabilities import Cap
        if not capset.has(Cap.KLINE_DAILY_BATCH):
            raise HTTPException(status_code=403, detail="需要 Pro+ 权限 (batch K-line)")

        from app.api.data import invalidate_storage_cache
        from app.services.pipeline_jobs import (
            JobCancelledError,
            job_store,
            release_run_slot,
            run_with_capacity,
            try_acquire_run_slot,
        )
        from app.services.repair_daily import run_repair_daily

        job_id, is_new = job_store.create()
        if not is_new:
            return {"status": "reused", "job_id": job_id}

        async def task() -> None:
            if not try_acquire_run_slot(job_id):
                job_store.fail(job_id, "已有数据任务在运行(或上一次任务卡死未结束),请稍后再试")
                return
            loop = asyncio.get_event_loop()
            qs = getattr(request.app.state, "quote_service", None)

            def progress(stage: str, pct: int, msg: str,
                         stage_pct: int | None = None, skip_log: bool = False) -> None:
                job_store.progress(job_id, stage, pct, msg,
                                   stage_pct=stage_pct, skip_log=skip_log)

            def _run() -> dict:
                # 修正运行期间暂停实时行情, 防止覆写同一批 parquet 竞态
                if qs:
                    with qs.paused():
                        return run_repair_daily(repo, capset, start_date, on_progress=progress)
                return run_repair_daily(repo, capset, start_date, on_progress=progress)

            try:
                result = await loop.run_in_executor(_long_task_executor, run_with_capacity, job_id, _run)
                if "error" in result:
                    job_store.fail(job_id, result["error"])
                else:
                    job_store.succeed(job_id, result)
                invalidate_storage_cache()
            except JobCancelledError:
                # 已由 terminate() 标记失败, 拉取线程在分块回调处自行退出
                invalidate_storage_cache()
            except Exception as e:
                logger.exception("repair_daily failed: job_id=%s", job_id)
                job_store.fail(job_id, str(e))
                invalidate_storage_cache()
            finally:
                release_run_slot(job_id)

        asyncio.create_task(task())  # noqa: RUF006 — 既有后台任务语义, 不改生命周期
        return {"status": "started", "job_id": job_id}
    except HTTPException:
        raise
    except Exception as e:
        logger.error("repair_daily error: %s\n%s", e, _tb.format_exc())
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/rebuild_enriched")
async def rebuild_enriched(request: Request):
    """全量重算 enriched 表 — 不获取任何数据,仅基于已有 kline_daily + adj_factor 重算复权+指标。

    返回 job_id,可轮询 /api/pipeline/jobs 查看进度。
    """
    import asyncio
    try:
        repo = request.app.state.repo

        from app.api.data import invalidate_storage_cache
        from app.services.pipeline_jobs import (
            JobCancelledError,
            job_store,
            release_run_slot,
            run_with_capacity,
            try_acquire_run_slot,
        )

        job_id, is_new = job_store.create()
        if not is_new:
            return {"status": "reused", "job_id": job_id}

        async def task() -> None:
            if not try_acquire_run_slot(job_id):
                job_store.fail(job_id, "已有数据任务在运行(或上一次任务卡死未结束),请稍后再试")
                return
            loop = asyncio.get_event_loop()

            def progress(stage: str, pct: int, msg: str,
                         stage_pct: int | None = None, skip_log: bool = False) -> None:
                job_store.progress(job_id, stage, pct, msg,
                                   stage_pct=stage_pct, skip_log=skip_log)

            try:
                progress("rebuild_enriched", 10, "全量计算 enriched…")
                from app.indicators.pipeline import run_pipeline

                def _batch_progress(cur: int, tot: int) -> None:
                    pct = 10 + int(85 * cur / tot)
                    progress("rebuild_enriched", pct,
                             f"计算指标 批次 {cur}/{tot}",
                             stage_pct=int(100 * cur / tot), skip_log=True)

                written = await loop.run_in_executor(
                    _long_task_executor, run_with_capacity, job_id,
                    lambda: run_pipeline(on_batch_done=_batch_progress),
                )

                enriched_dir = repo.store.data_dir / "kline_daily_enriched"
                enriched_days = len(list(enriched_dir.glob("date=*"))) if enriched_dir.exists() else 0

                # 刷新视图
                d = repo.store.data_dir.as_posix()
                for view_name, glob in [
                    ("kline_enriched", f"{d}/kline_daily_enriched/**/*.parquet"),
                ]:
                    with contextlib.suppress(Exception):
                        repo.db.execute(
                            f"CREATE OR REPLACE VIEW {view_name} AS "
                            f"SELECT * FROM read_parquet('{glob}', union_by_name=true)"
                        )

                progress("rebuild_enriched", 100, f"完成,覆盖 {enriched_days} 天")
                job_store.succeed(job_id, {
                    "enriched_days": enriched_days,
                    "enriched_rows": written,
                })
                invalidate_storage_cache()
            except JobCancelledError:
                # 已由 terminate() 标记失败, 拉取线程在分块回调处自行退出
                invalidate_storage_cache()
            except Exception as e:
                logger.exception("rebuild_enriched failed: job_id=%s", job_id)
                job_store.fail(job_id, str(e))
                invalidate_storage_cache()
            finally:
                release_run_slot(job_id)

        asyncio.create_task(task())  # noqa: RUF006 — 既有后台任务语义, 不改生命周期
        return {"status": "started", "job_id": job_id}
    except Exception as e:
        import traceback as _tb
        logger.error("rebuild_enriched error: %s\n%s", e, _tb.format_exc())
        raise HTTPException(status_code=500, detail=str(e)) from e


# 长时间任务专用线程池（隔离于 FastAPI 默认线程池，防止阻塞请求处理）
_long_task_executor = _cf.ThreadPoolExecutor(max_workers=2, thread_name_prefix="long-task")
