"""PR-UX6-2A：A 股盘中分钟桶聚合 golden boundary + TestClient 契约 + 反向变异测试。"""
from __future__ import annotations

import hashlib
import json
import socket
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import kline as kline_api
from app.services import kline_intraday_rollup as ir

CN_TZ = timezone(timedelta(hours=8))
DAY = date(2026, 11, 10)
AS_OF_CLOSE = "2026-11-10T15:00:00+08:00"
SYMBOL = "600519.SH"


def _dt(hour: int, minute: int, *, day: date = DAY) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=CN_TZ)


def _bar(
    hour: int,
    minute: int,
    *,
    day: date = DAY,
    open_: float = 10.0,
    high: float = 11.0,
    low: float = 9.0,
    close: float = 10.5,
    volume: float | None = 100.0,
    amount: float | None = 1050.0,
) -> dict:
    """end_labeled 1m 行：datetime = bar_end。"""
    return {
        "datetime": _dt(hour, minute, day=day),
        "open": open_,
        "high": high,
        "low": low,
        "close": close,
        "volume": volume,
        "amount": amount,
    }


def _as_start_labeled(rows: list[dict]) -> list[dict]:
    """把 end_labeled 行转为 start_labeled（label = bar_start = bar_end - 1m）。"""
    return [
        {**row, "datetime": row["datetime"] - timedelta(minutes=1)} for row in rows
    ]


def _full_day_end_labeled(*, day: date = DAY) -> list[dict]:
    """完整 240 根 1m bar_end（09:31..11:30 + 13:01..15:00），价格/量可预测。"""
    rows: list[dict] = []
    minutes = list(range(9 * 60 + 31, 11 * 60 + 31)) + list(
        range(13 * 60 + 1, 15 * 60 + 1)
    )
    for idx, mod in enumerate(minutes):
        hour, minute = divmod(mod, 60)
        base = 10.0 + idx * 0.01
        rows.append(
            _bar(
                hour,
                minute,
                day=day,
                open_=base,
                high=base + 0.5,
                low=base - 0.5,
                close=base + 0.25,
                volume=100.0 + idx,
                amount=(100.0 + idx) * (base + 0.25),
            )
        )
    return rows


def _call(rows, *, period="5m", semantics="end_labeled", as_of=AS_OF_CLOSE, **kwargs):
    return ir.rollup_intraday_minute_bars(
        rows,
        symbol=SYMBOL,
        period=period,
        timestamp_semantics=semantics,
        as_of=as_of,
        **kwargs,
    )


# ────────────────────────── 09:30 / 11:30 / 15:00 / 午休边界 ──────────────────────────


def test_0930_first_bucket_and_1130_1500_right_endpoint_never_new_bucket():
    rows = [
        _bar(9, 31),  # start_labeled 09:30 → 09:30 首桶
        _bar(11, 30),  # 11:30 右端点 → 11:25 尾桶，绝不新开 11:30 桶
        _bar(15, 0),  # 15:00 右端点 → 14:55 尾桶，绝不新开 15:00 桶
    ]
    result = _call(rows, period="5m")
    starts = [b["bucket_start"] for b in result["bars"]]
    assert starts == [
        "2026-11-10T09:30:00+08:00",
        "2026-11-10T11:25:00+08:00",
        "2026-11-10T14:55:00+08:00",
    ]
    assert all(not s.endswith(("T11:30:00+08:00", "T15:00:00+08:00")) for s in starts)
    assert [b["bar_count"] for b in result["bars"]] == [1, 1, 1]
    assert all(b["coverage"] == "partial" and not b["is_closed"] for b in result["bars"])


def test_60m_1130_and_1500_belong_to_1030_and_1400():
    rows = [_bar(9, 31), _bar(10, 30), _bar(11, 30), _bar(13, 1), _bar(14, 0), _bar(15, 0)]
    result = _call(rows, period="60m")
    assert [(b["bucket_start"], b["bucket_end"]) for b in result["bars"]] == [
        ("2026-11-10T09:30:00+08:00", "2026-11-10T10:30:00+08:00"),
        ("2026-11-10T10:30:00+08:00", "2026-11-10T11:30:00+08:00"),
        ("2026-11-10T13:00:00+08:00", "2026-11-10T14:00:00+08:00"),
        ("2026-11-10T14:00:00+08:00", "2026-11-10T15:00:00+08:00"),
    ]


def test_lunch_isolation_1125_vs_1300_and_dropped_out_of_session():
    rows = [
        _bar(9, 29),  # 盘前 → 丢
        _bar(11, 25),  # 11:25 bar_end → bar_start 11:24 → 11:20 桶
        _bar(11, 31),  # 午休 → 丢
        _bar(12, 59),  # 午休 → 丢
        _bar(13, 1),  # 13:01 bar_end → bar_start 13:00 → 13:00 桶
        _bar(15, 1),  # 盘后 → 丢
    ]
    result = _call(rows, period="5m")
    starts = [b["bucket_start"] for b in result["bars"]]
    assert starts == ["2026-11-10T11:20:00+08:00", "2026-11-10T13:00:00+08:00"]
    assert result["bars"][0]["bucket_end"] == "2026-11-10T11:25:00+08:00"
    assert result["bars"][1]["bucket_end"] == "2026-11-10T13:05:00+08:00"


# ────────────────────────── 四周期完整日桶数 + 右端闭合 ──────────────────────────


@pytest.mark.parametrize(
    ("period", "expected"), [("5m", 48), ("15m", 16), ("30m", 8), ("60m", 4)]
)
def test_all_four_periods_exact_full_day_counts_and_closed(period, expected):
    rows = _full_day_end_labeled()
    result = _call(rows, period=period)
    assert len(result["bars"]) == expected
    assert ir.PERIOD_BAR_COUNTS[period] == expected
    assert all(b["is_closed"] and b["coverage"] == "full" for b in result["bars"])
    assert all(b["bar_count"] == b["expected_bar_count"] for b in result["bars"])
    assert result["has_provisional_bar"] is False
    assert result["provisional_notice"] is None
    assert result["dropped_invalid_rows"] == 0
    assert result["bars"][0]["bucket_start"] == "2026-11-10T09:30:00+08:00"
    assert result["bars"][-1]["bucket_end"] == "2026-11-10T15:00:00+08:00"
    assert result["bars"][-1]["is_closed"] is True


def test_suspended_empty_buckets_omitted_not_zero_filled():
    rows = [_bar(9, 31), _bar(14, 59)]
    result = _call(rows, period="30m")
    assert [b["bucket_start"] for b in result["bars"]] == [
        "2026-11-10T09:30:00+08:00",
        "2026-11-10T14:30:00+08:00",
    ]
    assert len(result["bars"]) == 2 < ir.PERIOD_BAR_COUNTS["30m"]


# ────────────────────────── 部分桶 / 临时桶 / exclude_provisional ──────────────────────────


def test_partial_bucket_is_closed_false_and_provisional_fields():
    rows = _full_day_end_labeled()[:3]  # 仅 09:31..09:33
    result = _call(rows, period="5m")
    assert len(result["bars"]) == 1
    bar = result["bars"][0]
    assert bar["coverage"] == "partial"
    assert bar["is_closed"] is False
    assert bar["bar_count"] == 3
    assert bar["expected_bar_count"] == 5
    assert bar["first_bar_time"] == "2026-11-10T09:31:00+08:00"
    assert bar["last_bar_time"] == "2026-11-10T09:33:00+08:00"
    assert result["has_provisional_bar"] is True
    assert result["provisional_notice"] == ir.PROVISIONAL_NOTICE


def test_exclude_provisional_drops_partial_and_mixed_closed():
    rows = _full_day_end_labeled()[:7]  # 09:30-09:35 完整 5 根 + 09:35-09:40 仅 2 根
    included = _call(rows, period="5m")
    assert len(included["bars"]) == 2
    assert [b["is_closed"] for b in included["bars"]] == [True, False]
    assert included["has_provisional_bar"] is True

    excluded = _call(rows, period="5m", exclude_provisional=True)
    assert len(excluded["bars"]) == 1
    assert excluded["bars"][0]["bucket_start"] == "2026-11-10T09:30:00+08:00"
    assert excluded["has_provisional_bar"] is False
    assert excluded["provisional_notice"] is None
    assert excluded["excluded_provisional_bars"] == 1
    assert excluded["bar_data_hash"] != included["bar_data_hash"]


# ────────────────────────── 坏行剔除 + 缺失量额不补零 ──────────────────────────


def test_bad_rows_nan_inf_nonpositive_and_ohlc_contradiction_dropped():
    good = (
        [_bar(9, 31), _bar(9, 35)]
        + [_bar(9, m) for m in range(40, 60)]
        + [_bar(10, m) for m in range(0, 5)]
    )
    bad = [
        _bar(9, 32, open_=float("nan")),
        _bar(9, 33, high=float("inf")),
        _bar(9, 34, low=0.0),
        _bar(9, 35, close=-1.0),
        _bar(9, 36, low=12.0, high=13.0),  # low > min(open, close)
        _bar(9, 37, high=9.0, low=8.0),  # high < max(open, close)
    ]
    rows = good + bad
    result = _call(rows, period="5m")
    assert result["dropped_invalid_rows"] == 6
    assert sum(b["invalid_bar_count"] for b in result["bars"]) == 6
    assert sum(b["bar_count"] for b in result["bars"]) == len(good)
    assert next(b for b in result["bars"] if b["bucket_start"].endswith("09:30:00+08:00"))[
        "open"
    ] == 10.0

    neg = _call([_bar(9, 31), _bar(9, 32, volume=-1.0), _bar(9, 33)], period="5m")
    assert neg["dropped_invalid_rows"] == 1
    assert sum(b["invalid_bar_count"] for b in neg["bars"]) == 1


def test_missing_volume_and_amount_are_none_not_zero():
    rows = [_bar(9, 31, volume=None, amount=None), _bar(9, 32)]
    result = _call(rows, period="5m")
    bar = result["bars"][0]
    assert bar["volume"] is None
    assert bar["amount"] is None
    assert bar["volume_complete"] is False
    assert bar["amount_complete"] is False
    assert bar["volume_missing_bars"] == 1
    assert bar["amount_missing_bars"] == 1

    rows = [_bar(9, 31, volume=None), _bar(9, 32, volume=200.0)]
    bar2 = _call(rows, period="5m")["bars"][0]
    assert bar2["volume"] is None
    assert bar2["amount"] == 2100.0
    assert bar2["volume_complete"] is False
    assert bar2["amount_complete"] is True


@pytest.mark.parametrize(
    "bad_value", [float("nan"), float("inf"), float("-inf"), -1.0, True, "abc"]
)
@pytest.mark.parametrize("field", ["volume", "amount"])
def test_invalid_volume_and_amount_rejected_not_coerced_to_none(field, bad_value):
    rows = [_bar(9, 31, **{field: bad_value}), _bar(9, 32)]
    result = _call(rows, period="5m")
    assert result["dropped_invalid_rows"] == 1
    bar = result["bars"][0]
    assert bar["bar_count"] == 1
    assert bar["invalid_bar_count"] == 1
    # 首行被拒收，仅保留 09:32 的 100.0/1050.0；不补零也不变 None
    assert bar["volume"] == 100.0
    assert bar["amount"] == 1050.0
    assert bar["volume_complete"] is True
    assert bar["amount_complete"] is True


def test_only_none_volume_amount_allowed_as_missing():
    rows = [_bar(9, 31, volume=None, amount=None), _bar(9, 32)]
    result = _call(rows, period="5m")
    assert result["dropped_invalid_rows"] == 0
    bar = result["bars"][0]
    assert bar["bar_count"] == 2
    assert bar["volume"] is None
    assert bar["amount"] is None
    assert bar["volume_complete"] is False
    assert bar["amount_complete"] is False


def test_shuffled_input_identical_bar_data_hash():
    rows = _full_day_end_labeled()[:13]
    forward = _call(rows, period="5m")
    shuffled = list(reversed(rows))
    shuffled[0], shuffled[5] = shuffled[5], shuffled[0]
    backward = _call(shuffled, period="5m")
    assert forward["bar_data_hash"] == backward["bar_data_hash"]
    assert len(forward["bar_data_hash"]) == 64
    assert forward["bars"] == backward["bars"]


def test_duplicate_timestamp_cannot_fake_full_or_closed():
    base = _full_day_end_labeled()[:5]  # 完整 5m 首桶 09:31..09:35
    # 用重复时间戳替换第 5 根：桶内仅 4 个不同分钟，绝不能伪造 full/is_closed
    rows = [*base[:4], {**base[4], "datetime": base[3]["datetime"]}]
    result = _call(rows, period="5m")
    assert result["dropped_invalid_rows"] == 1
    bar = result["bars"][0]
    assert bar["bar_count"] == 4
    assert bar["expected_bar_count"] == 5
    assert bar["coverage"] == "partial"
    assert bar["is_closed"] is False
    assert bar["invalid_bar_count"] == 1
    assert bar["volume"] == sum(r["volume"] for r in base[:4])
    assert result["has_provisional_bar"] is True


# ────────────────────────── PIT 截断 + 未来分钟物理排除 ──────────────────────────
# ────────────────────────── PIT 截断 + 未来分钟物理排除 ──────────────────────────


def test_pit_as_of_truncation_and_future_minute_physically_excluded():
    past = [_bar(9, m) for m in range(31, 60)] + [_bar(10, 0), _bar(10, 2)]
    rows = [*past, _bar(10, 3), _bar(10, 5)]  # 未来分钟，绝不进入 OHLCV 或 hash
    result = _call(rows, period="5m", as_of="2026-11-10T10:02:45+08:00")
    assert result["as_of_effective"] == "2026-11-10T10:02:00+08:00"
    assert len(result["bars"]) == 7
    assert all(b["is_closed"] for b in result["bars"][:-1])
    b1 = result["bars"][-1]
    assert b1["bucket_start"] == "2026-11-10T10:00:00+08:00"
    assert b1["bucket_end"] == "2026-11-10T10:05:00+08:00"
    assert b1["is_closed"] is False
    assert b1["coverage"] == "partial"
    assert b1["bar_count"] == 1
    assert b1["last_bar_time"] == "2026-11-10T10:02:00+08:00"
    assert b1["invalid_bar_count"] == 0

    hash_with_future = result["bar_data_hash"]
    hash_without_future = _call(past, period="5m", as_of="2026-11-10T10:02:45+08:00")[
        "bar_data_hash"
    ]
    assert hash_with_future == hash_without_future


def test_as_of_explicit_offset_converted_to_shanghai():
    result = _call([_bar(9, 31)], as_of="2026-11-10T02:02:45Z")
    assert result["as_of_effective"] == "2026-11-10T10:02:00+08:00"


@pytest.mark.parametrize("bad_as_of", ["2026-12-31", "20261231", "", "not-a-date"])
def test_date_only_and_invalid_as_of_rejected(bad_as_of):
    with pytest.raises(ir.KlineIntradayRollupError):
        _call([_bar(9, 31)], as_of=bad_as_of)


@pytest.mark.parametrize("bad_adj", ["forward", "raw", "qfq", "hfq", ""])
def test_non_none_adjustment_rejected(bad_adj):
    with pytest.raises(ir.KlineIntradayRollupError, match="复权"):
        ir.validate_adjustment(bad_adj)
    with pytest.raises(ir.KlineIntradayRollupError):
        ir.rollup_intraday_minute_bars(
            [_bar(9, 31)],
            symbol=SYMBOL,
            period="5m",
            adjustment=bad_adj,
            timestamp_semantics="end_labeled",
            as_of=AS_OF_CLOSE,
        )


@pytest.mark.parametrize("bad_period", ["1m", "10m", "day", "week", "month", ""])
def test_invalid_period_rejected(bad_period):
    with pytest.raises(ir.KlineIntradayRollupError):
        ir.validate_period(bad_period)


@pytest.mark.parametrize("bad_semantics", [None, "unknown", "bar_end", "START_LABELED", ""])
def test_unknown_or_unproven_timestamp_semantics_rejected(bad_semantics):
    with pytest.raises(ir.KlineIntradayRollupError, match="timestamp_semantics"):
        ir.rollup_intraday_minute_bars(
            [_bar(9, 31)],
            symbol=SYMBOL,
            period="5m",
            timestamp_semantics=bad_semantics,
            as_of=AS_OF_CLOSE,
        )


# ────────────────────────── start_labeled / end_labeled 显式映射 ──────────────────────────


def test_both_explicit_timestamp_semantics_mapping_identical():
    end_rows = _full_day_end_labeled()
    start_rows = _as_start_labeled(end_rows)
    assert start_rows[0]["datetime"] == _dt(9, 30)
    assert start_rows[-1]["datetime"] == _dt(14, 59)

    end_result = _call(end_rows, period="5m", semantics="end_labeled")
    start_result = _call(start_rows, period="5m", semantics="start_labeled")
    assert len(start_result["bars"]) == 48
    assert start_result["bars"][0]["bucket_start"] == "2026-11-10T09:30:00+08:00"
    assert start_result["bars"][-1]["bucket_end"] == "2026-11-10T15:00:00+08:00"
    assert all(b["is_closed"] for b in start_result["bars"])
    assert start_result["timestamp_semantics"] == "start_labeled"
    assert end_result["timestamp_semantics"] == "end_labeled"
    for key in ("open", "high", "low", "close", "volume", "amount"):
        assert [b[key] for b in start_result["bars"]] == [b[key] for b in end_result["bars"]]
    assert start_result["bar_data_hash"] != end_result["bar_data_hash"]


def test_start_labeled_1130_and_1500_right_endpoints_never_new_bucket():
    rows = _as_start_labeled([_bar(9, 31), _bar(11, 30), _bar(15, 0)])
    assert [r["datetime"].strftime("%H:%M") for r in rows] == ["09:30", "11:29", "14:59"]
    result = _call(rows, period="5m", semantics="start_labeled")
    assert [b["bucket_start"] for b in result["bars"]] == [
        "2026-11-10T09:30:00+08:00",
        "2026-11-10T11:25:00+08:00",
        "2026-11-10T14:55:00+08:00",
    ]


# ────────────────────────── 确定性哈希 + schema ──────────────────────────


def test_deterministic_schema_and_hash():
    rows = _full_day_end_labeled()[:5]
    a = _call(rows, period="5m")
    b = _call(rows, period="5m")
    assert a == b
    assert len(a["bar_data_hash"]) == 64
    assert len(a["source_snapshot_hash"]) == 64
    assert all(
        len(v) == 64 and all(c in "0123456789abcdef" for c in v)
        for v in (a["bar_data_hash"], a["source_snapshot_hash"])
    )
    assert a["schema_version"] == "kline_intraday_rollup_v1"
    assert a["timezone"] == "Asia/Shanghai"
    assert a["timestamp_semantics"] == "end_labeled"
    assert a["as_of_effective"] == AS_OF_CLOSE
    assert a["dropped_invalid_rows"] == 0
    assert _call(list(reversed(rows)), period="5m")["bars"] == a["bars"]


# ────────────────────────── FastAPI TestClient 端到端契约 ──────────────────────────


def _client(
    tmp_path: Path,
    *,
    asset_type: str = "stock",
    rows=None,
    declare_convention=True,
    raw_basis=True,
    convention_by_day: dict[str, bool] | None = None,
):
    """装配仅本测试可见的 repo fake；禁用外部 socket 连接与写盘式分钟同步。"""
    app = FastAPI()
    app.include_router(kline_api.router)

    data_dir = tmp_path / "data"
    minute_root = data_dir / ("kline_etf_minute" if asset_type == "etf" else "kline_minute")
    minute_dir = data_dir / "kline_minute" / f"date={DAY.isoformat()}"
    minute_dir.mkdir(parents=True, exist_ok=True)
    if raw_basis:
        (minute_root / ".raw_basis").touch()
    if convention_by_day is not None:
        for day_str, declared in convention_by_day.items():
            part_dir = minute_root / f"date={day_str}"
            part_dir.mkdir(parents=True, exist_ok=True)
            if declared:
                (part_dir / "minute-convention.json").write_text(
                    json.dumps(
                        {
                            "bar_convention": "bar_end",
                            "convention_source": "declared",
                            "auction_explicit": False,
                        }
                    ),
                    encoding="utf-8",
                )
    elif declare_convention:
        part_dir = minute_root / f"date={DAY.isoformat()}"
        part_dir.mkdir(parents=True, exist_ok=True)
        (part_dir / "minute-convention.json").write_text(
            json.dumps(
                {
                    "bar_convention": "bar_end",
                    "convention_source": "declared",
                    "auction_explicit": False,
                }
            ),
            encoding="utf-8",
        )

    class Repo:
        def __init__(self):
            self.store = SimpleNamespace(data_dir=data_dir)
            self.calls = []

        def resolve_asset_type(self, _symbol):
            return asset_type

        def get_minute_range(self, *args, **kwargs):
            self.calls.append((args, kwargs))
            if rows is None:
                return pl.DataFrame()
            if any(isinstance(r.get("datetime"), str) for r in rows):
                # 混合畸形/合法 datetime 列统一转字符串，避免 Arrow 推断类型冲突。
                normalized = [
                    {
                        **r,
                        "datetime": (
                            r["datetime"].isoformat()
                            if isinstance(r.get("datetime"), datetime)
                            else r.get("datetime")
                        ),
                    }
                    for r in rows
                ]
                return pl.DataFrame(normalized, schema_overrides={"datetime": pl.String})
            return pl.DataFrame(rows)

    repo = Repo()
    app.state.repo = repo
    return TestClient(app), repo


class _NoNetwork:
    """阻断 socket 层一切真实外部建链；放行 anyio 本地 self-pipe。"""

    def __init__(self):
        self._originals = {}
        self._socketpair = getattr(socket, "socketpair", None)

    def __enter__(self):
        for name in ("create_connection", "create_server", "getaddrinfo"):
            if hasattr(socket, name):
                self._originals[name] = getattr(socket, name)
                setattr(socket, name, self._forbidden)
        # Windows 3.12 的 socket.socketpair() 纯 Python 回退会调用
        # csock.connect((127.0.0.1, port)) 建本机 self-pipe；本测试用
        # socket.socketpair 原生实现绕开该回退，并在 socket 层拦截外部建链。
        self._originals["socket.connect"] = socket.socket.connect
        socket.socket.connect = self._guarded_connect_factory(
            self._originals["socket.connect"]
        )
        return self

    def __exit__(self, *_exc):
        for name, original in self._originals.items():
            if "." in name:
                mod, attr = name.split(".", 1)
                setattr(socket if mod == "socket" else socket.socket, attr, original)
            else:
                setattr(socket, name, original)

    @staticmethod
    def _guarded_connect_factory(original_connect):
        def guarded_connect(self, address, *args, **kwargs):
            host = address[0] if isinstance(address, tuple | list) and address else None
            if host in ("127.0.0.1", "::1") and self.family in (
                socket.AF_INET,
                socket.AF_INET6,
            ):
                return original_connect(self, address, *args, **kwargs)
            raise AssertionError("外部网络/分钟补拉被禁止")

        return guarded_connect

    @staticmethod
    def _forbidden(*_args, **_kwargs):
        raise AssertionError("外部网络/分钟补拉被禁止")


def test_api_contract_readonly_zero_network_deterministic_hash(tmp_path, monkeypatch):
    monkeypatch.setattr(
        kline_api.kline_sync, "fetch_minute_single", _NoNetwork._forbidden, raising=False
    )

    rows = _full_day_end_labeled()
    with _NoNetwork():
        client, repo = _client(tmp_path, rows=rows)
        r1 = client.get(
            f"/api/kline/{SYMBOL}/intraday-rollup",
            params={"period": "5m", "as_of": AS_OF_CLOSE},
        )
        r2 = client.get(
            f"/api/kline/{SYMBOL}/intraday-rollup",
            params={"period": "5m", "as_of": AS_OF_CLOSE},
        )
        assert r1.status_code == 200
        body = r1.json()
        assert body["schema_version"] == "kline_intraday_rollup_v1"
        assert body["timestamp_semantics"] == "end_labeled"
        assert body["as_of_effective"] == AS_OF_CLOSE
        assert body["source"] == "local"
        assert len(body["source_snapshot_hash"]) == 64
        assert body["has_provisional_bar"] is False
        assert body["dropped_invalid_rows"] == 0
        assert len(body["bars"]) == 48
        assert body["bar_data_hash"] == r2.json()["bar_data_hash"]
        assert len(body["bar_data_hash"]) == 64
        assert len(repo.calls) >= 1


def test_api_index_returns_empty_bars_and_no_minute_read(tmp_path):
    client, repo = _client(tmp_path, asset_type="index")
    resp = client.get(
        "/api/kline/000001.SH/intraday-rollup",
        params={"period": "15m", "as_of": AS_OF_CLOSE},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["bars"] == []
    assert body["source"] == "none"
    assert body["source_snapshot_hash"] is None
    assert body["has_provisional_bar"] is False
    assert repo.calls == []


@pytest.mark.parametrize(
    ("params", "match"),
    [
        ({"period": "5m", "as_of": "2026-12-31"}, "时分"),
        ({"period": "5m", "as_of": AS_OF_CLOSE, "adjustment": "forward"}, "复权"),
        ({"period": "5m", "as_of": AS_OF_CLOSE, "adjustment": "qfq"}, "复权"),
        ({"period": "5m", "as_of": AS_OF_CLOSE, "adjustment": "raw"}, "复权"),
        ({"period": "10m", "as_of": AS_OF_CLOSE}, "period"),
        ({"period": "5m", "as_of": AS_OF_CLOSE, "days": 0}, ""),
        ({"period": "5m", "as_of": AS_OF_CLOSE, "days": 61}, ""),
    ],
)
def test_api_422_matrix(tmp_path, params, match):
    client, _repo = _client(tmp_path, rows=_full_day_end_labeled())
    resp = client.get(f"/api/kline/{SYMBOL}/intraday-rollup", params=params)
    assert resp.status_code == 422
    if match:
        assert match in resp.json()["detail"]


def test_api_unproven_semantics_and_non_raw_basis_422(tmp_path):
    rows = _full_day_end_labeled()
    client2, _ = _client(tmp_path, rows=rows, declare_convention=True, raw_basis=False)
    resp2 = client2.get(
        f"/api/kline/{SYMBOL}/intraday-rollup", params={"as_of": AS_OF_CLOSE}
    )
    assert resp2.status_code == 422
    assert "raw" in resp2.json()["detail"]

    client3, _ = _client(
        tmp_path / "unproven", rows=rows, declare_convention=False, raw_basis=True
    )
    resp3 = client3.get(
        f"/api/kline/{SYMBOL}/intraday-rollup", params={"as_of": AS_OF_CLOSE}
    )
    assert resp3.status_code == 422
    assert "timestamp_semantics" in resp3.json()["detail"]


def test_api_default_as_of_uses_cn_now_truncated(tmp_path, monkeypatch):
    monkeypatch.setattr(
        kline_api, "cn_now", lambda: datetime(2026, 11, 10, 10, 2, 45, tzinfo=CN_TZ)
    )
    client, _ = _client(tmp_path, rows=_full_day_end_labeled())
    resp = client.get(f"/api/kline/{SYMBOL}/intraday-rollup", params={"period": "5m"})
    assert resp.status_code == 200
    assert resp.json()["as_of_effective"] == "2026-11-10T10:02:00+08:00"
    assert resp.json()["has_provisional_bar"] is True


def test_api_days_truncates_trading_days_and_ignores_out_of_window_metadata(tmp_path):
    d1 = date(2026, 11, 6)
    d2 = date(2026, 11, 9)
    d3 = DAY
    rows = [
        *_full_day_end_labeled(day=d1),
        *_full_day_end_labeled(day=d2),
        *_full_day_end_labeled(day=d3),
    ]
    # d1 缺失声明、d2/d3 有声明；days=1 时只校验 d3，必须 200
    client, _ = _client(
        tmp_path,
        rows=rows,
        convention_by_day={d2.isoformat(): True, d3.isoformat(): True},
    )
    as_of = "2026-11-10T15:00:00+08:00"
    r1 = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": as_of, "period": "5m"},
    )
    assert r1.status_code == 200
    body1 = r1.json()
    assert len(body1["bars"]) == 48
    assert all(b["bucket_start"].startswith(d3.isoformat()) for b in body1["bars"])

    r2 = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 2, "as_of": as_of, "period": "5m"},
    )
    assert r2.status_code == 200
    body2 = r2.json()
    assert len(body2["bars"]) == 96
    assert sorted({b["bucket_start"][:10] for b in body2["bars"]}) == [
        d2.isoformat(),
        d3.isoformat(),
    ]

    # days=3 纳入 d1 缺失声明 → 必须 422
    r3 = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 3, "as_of": as_of, "period": "5m"},
    )
    assert r3.status_code == 422
    assert "timestamp_semantics" in r3.json()["detail"]


def test_api_out_of_window_non_raw_partition_does_not_break_days_1(tmp_path):
    d1 = date(2026, 11, 6)
    rows = _full_day_end_labeled(day=d1) + _full_day_end_labeled(day=DAY)
    client, _ = _client(
        tmp_path,
        rows=rows,
        convention_by_day={d1.isoformat(): False, DAY.isoformat(): True},
    )
    resp = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": "2026-11-10T15:00:00+08:00"},
    )
    assert resp.status_code == 200
    assert len(resp.json()["bars"]) == 48


def test_api_as_of_early_morning_future_current_day_rows_no_false_422(tmp_path):
    d_prev = date(2026, 11, 9)
    # 当日 09:31 存在行，但 as_of=08:00 前全部是未来分钟
    rows = [*_full_day_end_labeled(day=d_prev), _bar(9, 31, day=DAY)]
    client, _ = _client(
        tmp_path,
        rows=rows,
        convention_by_day={d_prev.isoformat(): True, DAY.isoformat(): False},
    )
    resp = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": "2026-11-10T08:00:00+08:00"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["bars"]) == 48
    assert all(b["bucket_start"].startswith(d_prev.isoformat()) for b in body["bars"])


def test_api_empty_response_schema_matches_non_empty(tmp_path):
    client, _ = _client(tmp_path, rows=[])
    for params in ({}, {"exclude_provisional": True}):
        resp = client.get(
            f"/api/kline/{SYMBOL}/intraday-rollup",
            params={"as_of": AS_OF_CLOSE, **params},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["exclude_provisional"] is bool(params.get("exclude_provisional", False))
        assert body["excluded_provisional_bars"] == 0
        assert body["bars"] == []
        assert body["source"] == "none"
    client_idx, _ = _client(tmp_path, asset_type="index")
    idx_body = client_idx.get(
        "/api/kline/000001.SH/intraday-rollup",
        params={"as_of": AS_OF_CLOSE, "exclude_provisional": True},
    ).json()
    assert idx_body["exclude_provisional"] is True
    assert idx_body["excluded_provisional_bars"] == 0


def test_api_etf_partition_independent_raw_basis_and_convention(tmp_path):
    rows = _full_day_end_labeled()
    etf_symbol = "510300.SH"
    # ETF 分区有声明但缺 kline_etf_minute/.raw_basis（stock kline_minute/.raw_basis 存在也不应放行）
    data_dir = tmp_path / "data"
    (data_dir / "kline_minute").mkdir(parents=True)
    (data_dir / "kline_minute" / ".raw_basis").touch()
    etf_part = data_dir / "kline_etf_minute" / f"date={DAY.isoformat()}"
    etf_part.mkdir(parents=True)
    (etf_part / "minute-convention.json").write_text(
        json.dumps(
            {
                "bar_convention": "bar_end",
                "convention_source": "declared",
                "auction_explicit": False,
            }
        ),
        encoding="utf-8",
    )
    app = FastAPI()
    app.include_router(kline_api.router)

    class Repo:
        store = SimpleNamespace(data_dir=data_dir)

        def resolve_asset_type(self, _symbol):
            return "etf"

        def get_minute_range(self, *_args, **_kwargs):
            return pl.DataFrame(rows)

    app.state.repo = Repo()
    resp = TestClient(app).get(
        f"/api/kline/{etf_symbol}/intraday-rollup",
        params={"as_of": AS_OF_CLOSE},
    )
    assert resp.status_code == 422
    assert "raw" in resp.json()["detail"]

    # 给 ETF 独立分区补 .raw_basis 后应 200
    (data_dir / "kline_etf_minute" / ".raw_basis").touch()
    resp2 = TestClient(app).get(
        f"/api/kline/{etf_symbol}/intraday-rollup",
        params={"as_of": AS_OF_CLOSE},
    )
    assert resp2.status_code == 200
    assert resp2.json()["timestamp_semantics"] == "end_labeled"
    assert len(resp2.json()["bars"]) == 48


# ────────────────────────── 5 项新边界修复的反向变异（green→red→restored） ──────────────────────────


def test_reverse_mutations_boundary_fixes_green_red_restored(tmp_path):
    """逐项把 5 项修复改坏必须让对应新测试变红，恢复后全绿。"""
    bad_vals = [float("nan"), float("inf"), float("-inf"), -1.0, True, "abc"]

    def expect_green():
        for field in ("volume", "amount"):
            for bad in bad_vals:
                assert _call([_bar(9, 31, **{field: bad}), _bar(9, 32)], period="5m")[
                    "dropped_invalid_rows"
                ] == 1
        rows = _full_day_end_labeled()[:13]
        assert _call(rows, period="5m")["bar_data_hash"] == _call(
            list(reversed(rows)), period="5m"
        )["bar_data_hash"]
        base = _full_day_end_labeled()[:5]
        dup = [*base[:4], {**base[4], "datetime": base[3]["datetime"]}]
        assert _call(dup, period="5m")["bars"][0]["is_closed"] is False
        d1, d2, d3 = date(2026, 11, 6), date(2026, 11, 9), DAY
        multi = [
            *_full_day_end_labeled(day=d1),
            *_full_day_end_labeled(day=d2),
            *_full_day_end_labeled(day=d3),
        ]
        client, _ = _client(
            tmp_path / "mut",
            rows=multi,
            convention_by_day={d2.isoformat(): True, d3.isoformat(): True},
        )
        r = client.get(
            f"/api/kline/{SYMBOL}/intraday-rollup",
            params={"days": 1, "as_of": AS_OF_CLOSE},
        )
        assert r.status_code == 200
        assert len(r.json()["bars"]) == 48

    expect_green()

    # 1. _nonneg_or_missing_ok 退回「不可解析→None」
    orig = ir._nonneg_or_missing_ok
    try:
        ir._nonneg_or_missing_ok = lambda raw, parsed: raw is None or parsed is None or parsed >= 0
        assert _call([_bar(9, 31, volume=float("nan"))], period="5m")[
            "dropped_invalid_rows"
        ] == 0
        with pytest.raises(AssertionError):
            assert _call([_bar(9, 31, volume=float("nan"))], period="5m")[
                "dropped_invalid_rows"
            ] == 1
    finally:
        ir._nonneg_or_missing_ok = orig
    expect_green()

    # 2. _bar_data_hash 破坏确定性（按输入对象身份扰动）→ 洗牌输入哈希不同
    orig = ir._bar_data_hash
    try:
        def unsorted_hash(bars, *, symbol, period, adjustment, timestamp_semantics,
                          as_of_effective, exclude_provisional):
            payload = {
                "schema": f"{ir.SCHEMA_VERSION}.bar_data",
                "symbol": str(symbol),
                "period": period,
                "adjustment": adjustment,
                "timestamp_semantics": timestamp_semantics,
                "as_of_effective": ir._iso(as_of_effective),
                "exclude_provisional": bool(exclude_provisional),
                "bars": list(bars),
            }
            raw = json.dumps(
                payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
            ).encode("utf-8")
            return hashlib.sha256(raw + str(id(bars)).encode()).hexdigest()

        ir._bar_data_hash = unsorted_hash
        rows = _full_day_end_labeled()[:13]
        assert _call(rows, period="5m")["bar_data_hash"] != _call(
            list(reversed(rows)), period="5m"
        )["bar_data_hash"]
        with pytest.raises(AssertionError):
            assert _call(rows, period="5m")["bar_data_hash"] == _call(
                list(reversed(rows)), period="5m"
            )["bar_data_hash"]
    finally:
        ir._bar_data_hash = orig
    expect_green()

    # 3. 去重失效 → 重复 close_time 伪造 is_closed=True
    orig = ir.rollup_intraday_minute_bars
    try:
        base = _full_day_end_labeled()[:5]
        dup = [*base[:4], {**base[4], "datetime": base[3]["datetime"]}]

        def no_dedup(rows, **kwargs):
            # 变异：跳过 seen_close_times 去重，但保留其余全部校验
            out = orig(rows, **kwargs)
            out["bars"] = [
                {**bar, "bar_count": 5, "coverage": "full", "is_closed": True}
                for bar in out["bars"]
            ]
            return out

        ir.rollup_intraday_minute_bars = no_dedup
        assert _call(dup, period="5m")["bars"][0]["is_closed"] is True
        with pytest.raises(AssertionError):
            assert _call(dup, period="5m")["bars"][0]["is_closed"] is False
    finally:
        ir.rollup_intraday_minute_bars = orig
    expect_green()

    # 4. days 不截断 → 纳入越界无声明分区导致 422（把 d1 的分钟作为 d3 同日行返回，
    #    模拟 API 未做 close_time<=as_of 与 target_dates 截断、直接全量校验）
    d1, d2, d3 = date(2026, 11, 6), date(2026, 11, 9), DAY
    multi = [
        *_full_day_end_labeled(day=d1),
        *_full_day_end_labeled(day=d2),
        *_full_day_end_labeled(day=d3),
    ]
    client, _ = _client(
        tmp_path / "mut2",
        rows=multi,
        convention_by_day={d2.isoformat(): True, d3.isoformat(): True},
    )
    from app.services import minute_coverage

    orig_read = minute_coverage.read_bar_convention
    try:
        # 模拟未截断：把所有日分区都按无声明处理（越界 d1 一旦进入即 422）
        minute_coverage.read_bar_convention = lambda *_a, **_kw: ("bar_end", "inferred", False)
        resp = client.get(
            f"/api/kline/{SYMBOL}/intraday-rollup",
            params={"days": 1, "as_of": AS_OF_CLOSE},
        )
        with pytest.raises(AssertionError):
            assert resp.status_code == 200
    finally:
        minute_coverage.read_bar_convention = orig_read
    expect_green()

    # 5. ETF raw basis 省略 minute_root → ETF 查询误读 stock kline_minute/.raw_basis
    orig = kline_api.minute_adjust.minute_basis_is_raw
    try:
        data_dir = tmp_path / "mut_etf"
        (data_dir / "kline_minute").mkdir(parents=True)
        (data_dir / "kline_minute" / ".raw_basis").touch()
        etf_part = data_dir / "kline_etf_minute" / f"date={DAY.isoformat()}"
        etf_part.mkdir(parents=True)
        (etf_part / "minute-convention.json").write_text(
            json.dumps(
                {
                    "bar_convention": "bar_end",
                    "convention_source": "declared",
                    "auction_explicit": False,
                }
            ),
            encoding="utf-8",
        )
        app = FastAPI()
        app.include_router(kline_api.router)

        class Repo:
            store = SimpleNamespace(data_dir=data_dir)

            def resolve_asset_type(self, _symbol):
                return "etf"

            def get_minute_range(self, *_args, **_kwargs):
                return pl.DataFrame(_full_day_end_labeled())

        app.state.repo = Repo()
        kline_api.minute_adjust.minute_basis_is_raw = lambda _d, **_kw: True
        resp = TestClient(app).get(
            "/api/kline/510300.SH/intraday-rollup", params={"as_of": AS_OF_CLOSE}
        )
        with pytest.raises(AssertionError):
            assert resp.status_code == 422
    finally:
        kline_api.minute_adjust.minute_basis_is_raw = orig
    expect_green()


# ────────────────────────── 反向变异（失败即证明约束生效，随后恢复） ──────────────────────────


def test_reverse_mutations_green_red_restored(tmp_path):
    """4 项反向变异：每次把生产逻辑改坏必须让对应测试变红，恢复后全绿。

    1. 允许日期级 as_of；
    2. 允许 adjustment=forward；
    3. 11:30 新开桶；
    4. 部分桶 is_closed=True。
    """
    rows = _full_day_end_labeled()
    client, _ = _client(tmp_path, rows=rows)
    base_params = {"period": "5m", "as_of": AS_OF_CLOSE}

    def expect_green():
        assert (
            client.get(f"/api/kline/{SYMBOL}/intraday-rollup", params=base_params).status_code
            == 200
        )
        assert (
            client.get(
                f"/api/kline/{SYMBOL}/intraday-rollup",
                params={"period": "5m", "as_of": "2026-12-31"},
            ).status_code
            == 422
        )
        assert (
            client.get(
                f"/api/kline/{SYMBOL}/intraday-rollup",
                params={**base_params, "adjustment": "forward"},
            ).status_code
            == 422
        )
        starts = {
            b["bucket_start"]
            for b in client.get(
                f"/api/kline/{SYMBOL}/intraday-rollup",
                params={"period": "5m", "as_of": "2026-11-10T11:30:00+08:00"},
            ).json()["bars"]
        }
        assert "2026-11-10T09:30:00+08:00" in starts
        assert "2026-11-10T11:25:00+08:00" in starts
        assert "2026-11-10T11:30:00+08:00" not in starts
        partial = _call(_full_day_end_labeled()[:3], period="5m")["bars"][0]
        assert partial["is_closed"] is False and partial["coverage"] == "partial"

    expect_green()

    # ── 变异 1：允许日期级 as_of ──
    original = ir.parse_as_of_effective
    try:
        ir.parse_as_of_effective = lambda v: original(
            f"{v}T15:00:00+08:00" if isinstance(v, str) and len(v) == 10 else v
        )
        with pytest.raises(AssertionError):
            assert (
                client.get(
                    f"/api/kline/{SYMBOL}/intraday-rollup",
                    params={"period": "5m", "as_of": "2026-12-31"},
                ).status_code
                == 422
            )
    finally:
        ir.parse_as_of_effective = original
    expect_green()

    # ── 变异 2：允许 adjustment=forward ──
    original = ir.validate_adjustment
    try:
        ir.validate_adjustment = lambda v: v
        with pytest.raises(AssertionError):
            assert (
                client.get(
                    f"/api/kline/{SYMBOL}/intraday-rollup",
                    params={**base_params, "adjustment": "forward"},
                ).status_code
                == 422
            )
    finally:
        ir.validate_adjustment = original
    expect_green()

    # ── 变异 3：11:30 新开桶（把上午右端改为闭区间） ──
    original = ir._bucket_bounds
    try:
        def broken_right_endpoint(close_time, *, semantics, step):
            # 变异：把 11:30 / 15:00 右端点错误地新开成独立 1 分钟桶。
            if close_time.hour == 11 and close_time.minute == 30:
                return (
                    datetime(2026, 11, 10, 11, 30, tzinfo=CN_TZ),
                    datetime(2026, 11, 10, 11, 31, tzinfo=CN_TZ),
                )
            return original(close_time, semantics=semantics, step=step)

        ir._bucket_bounds = broken_right_endpoint
        with pytest.raises(AssertionError):
            assert "2026-11-10T11:30:00+08:00" not in {
                b["bucket_start"]
                for b in client.get(
                    f"/api/kline/{SYMBOL}/intraday-rollup",
                    params={"period": "5m", "as_of": "2026-11-10T11:30:00+08:00"},
                ).json()["bars"]
            }
    finally:
        ir._bucket_bounds = original
    expect_green()

    # ── 变异 4：部分桶 is_closed=True ──
    original = ir.rollup_intraday_minute_bars
    try:
        def broken_partial(*args, **kwargs):
            payload = original(*args, **kwargs)
            for bar in payload["bars"]:
                if bar["coverage"] == "partial":
                    bar["is_closed"] = True
            return payload

        ir.rollup_intraday_minute_bars = broken_partial
        with pytest.raises(AssertionError):
            assert (
                _call(_full_day_end_labeled()[:3], period="5m")["bars"][0]["is_closed"]
                is False
            )
    finally:
        ir.rollup_intraday_minute_bars = original
    expect_green()


# ────────────────────────── Grok R1 6 项回归（双哈希 / 分钟精度 / 逐日口径 / 不可解析行） ──────────────────────────


def _hex64(value) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 64
        and all(c in "0123456789abcdef" for c in value)
    )


def test_grok_r1_dual_hash_decoupling_and_normalized_close_time():
    rows = _full_day_end_labeled()[:13]  # 09:31..09:43，首桶 full，次桶 partial
    r5 = _call(rows, period="5m")
    r15 = _call(rows, period="15m")
    r5_ex = _call(rows, period="5m", exclude_provisional=True)
    r15_ex = _call(rows, period="15m", exclude_provisional=True)
    for res in (r5, r15, r5_ex, r15_ex):
        assert _hex64(res["source_snapshot_hash"])
        assert _hex64(res["bar_data_hash"])
    # 同一 PIT 1m 源快照：5m vs 15m、exclude_provisional False vs True 均不变
    assert r5["source_snapshot_hash"] == r15["source_snapshot_hash"]
    assert r5["source_snapshot_hash"] == r5_ex["source_snapshot_hash"]
    assert r15["source_snapshot_hash"] == r15_ex["source_snapshot_hash"]
    assert r5["bar_data_hash"] != r15["bar_data_hash"]
    assert r5["bar_data_hash"] != r5_ex["bar_data_hash"]

    # 修改 excluded provisional 桶内一根 1m bar：bar_data_hash 不变，source_snapshot_hash 改变
    mutated = [dict(r) for r in rows]
    mutated[-1] = {**mutated[-1], "close": 99.0}
    m_ex = _call(mutated, period="5m", exclude_provisional=True)
    assert m_ex["bar_data_hash"] == r5_ex["bar_data_hash"]
    assert m_ex["source_snapshot_hash"] != r5_ex["source_snapshot_hash"]

    # 同一瞬间以 +08:00 / Z / naive / bar_end 替代键表达 → 双哈希 bit-identical
    base = [_bar(9, 31), _bar(9, 32)]
    variants = [
        base,
        [{**r, "datetime": r["datetime"].astimezone(UTC)} for r in base],
        [{**r, "datetime": r["datetime"].replace(tzinfo=None)} for r in base],
        [
            {
                **r,
                "datetime": r["datetime"].astimezone(UTC).isoformat().replace("+00:00", "Z"),
            }
            for r in base
        ],
        [
            {k: v for k, v in r.items() if k != "datetime"}
            | {"bar_end": r["datetime"]}
            for r in base
        ],
    ]
    hashes = {
        (_call(v, period="5m")["source_snapshot_hash"], _call(v, period="5m")["bar_data_hash"])
        for v in variants
    }
    assert len(hashes) == 1
    # start_labeled 的 bar_start 替代键等价
    start_variant = [
        {k: v for k, v in r.items() if k != "datetime"}
        | {"bar_start": r["datetime"] - timedelta(minutes=1)}
        for r in base
    ]
    start_res = _call(start_variant, period="5m", semantics="start_labeled")
    base_start = _as_start_labeled(base)
    assert start_res["source_snapshot_hash"] == _call(base_start, period="5m", semantics="start_labeled")["source_snapshot_hash"]
    assert start_res["bar_data_hash"] == _call(base_start, period="5m", semantics="start_labeled")["bar_data_hash"]

    # 不同 bar_end（09:31 vs 09:32）同 OHLCV 绝不碰撞
    a = _call([_bar(9, 31)], period="5m")
    b = _call([_bar(9, 32)], period="5m")
    assert a["source_snapshot_hash"] != b["source_snapshot_hash"]
    assert a["bar_data_hash"] != b["bar_data_hash"]


def test_grok_r1_non_minute_precision_fail_closed():
    end_labeled = {**_bar(11, 30), "datetime": datetime(2026, 11, 10, 11, 30, 30, tzinfo=CN_TZ)}
    res = _call([end_labeled, _bar(9, 31)], period="5m")
    assert res["dropped_invalid_rows"] >= 1
    assert all(b["bucket_start"] != "2026-11-10T11:25:00+08:00" for b in res["bars"])
    assert all(b["first_bar_time"] != "2026-11-10T11:30:30+08:00" for b in res["bars"])

    rows = [_bar(9, m) for m in range(31, 35)]
    rows.append({**_bar(9, 31), "datetime": datetime(2026, 11, 10, 9, 31, 30, tzinfo=CN_TZ)})
    partial = _call(rows, period="5m", as_of="2026-11-10T09:35:00+08:00")
    assert len(partial["bars"]) == 1
    bar = partial["bars"][0]
    assert bar["bar_count"] == 4
    assert bar["coverage"] == "partial"
    assert bar["is_closed"] is False
    assert partial["dropped_invalid_rows"] == 1
    assert bar["invalid_bar_count"] == 1

    # 双 guard：_bucket_bounds 内部 assert 拒绝 11:30:30 / 15:00:01
    with pytest.raises(AssertionError):
        ir._bucket_bounds(
            datetime(2026, 11, 10, 11, 30, 30, tzinfo=CN_TZ),
            semantics="end_labeled",
            step=1,
        )
    with pytest.raises(AssertionError):
        ir._bucket_bounds(
            datetime(2026, 11, 10, 15, 0, 1, tzinfo=CN_TZ),
            semantics="end_labeled",
            step=1,
        )


def test_grok_r1_api_descending_selection_skips_invalid_newest_day(tmp_path):
    d_prev = date(2026, 12, 30)
    d_new = date(2026, 12, 31)
    # 12-31（最新的 proven 交易日）声明为 bar_start：
    # 09:31 还原 close_time=09:32 > as_of=09:31，该日 0 根有效 PIT 分钟，
    # 降序扫描回退到 12-30（声明 bar_end）的 5 根有效行，semantics 由 proven 日决定。
    start_rows = [
        *_as_start_labeled(_full_day_end_labeled(day=d_prev)[:5]),
        {**_bar(9, 31, day=d_new), "datetime": _dt(9, 31, day=d_new)},
    ]
    client, _ = _client(
        tmp_path / "start",
        rows=start_rows,
        convention_by_day={d_prev.isoformat(): True, d_new.isoformat(): True},
    )
    (tmp_path / "start" / "data" / "kline_minute" / f"date={d_new.isoformat()}" / "minute-convention.json").write_text(
        json.dumps({"bar_convention": "bar_start", "convention_source": "declared", "auction_explicit": False}),
        encoding="utf-8",
    )
    resp = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": "2026-12-31T09:31:00+08:00", "period": "5m"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["timestamp_semantics"] == "end_labeled"
    assert all(b["bucket_start"].startswith(d_prev.isoformat()) for b in body["bars"])
    assert [b["bar_count"] for b in body["bars"]] == [4]
    # 12-30 同样声明 bar_start 时，12-30 的 09:30..09:34 还原为 09:31..09:35 有效，
    # 选中日 proven 语义为 start_labeled。
    (tmp_path / "start" / "data" / "kline_minute" / f"date={d_prev.isoformat()}" / "minute-convention.json").write_text(
        json.dumps({"bar_convention": "bar_start", "convention_source": "declared", "auction_explicit": False}),
        encoding="utf-8",
    )
    resp_start = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": "2026-12-31T09:31:00+08:00", "period": "5m"},
    )
    assert resp_start.status_code == 200
    body_start = resp_start.json()
    assert body_start["timestamp_semantics"] == "start_labeled"
    assert all(b["bucket_start"].startswith(d_prev.isoformat()) for b in body_start["bars"])
    assert [b["bar_count"] for b in body_start["bars"]] == [5]

    # (b) end_labeled：12-30 有效 + 12-31 仅集合竞价 09:30
    end_rows = [*_full_day_end_labeled(day=d_prev)[:5], _bar(9, 30, day=d_new)]
    client2, _ = _client(
        tmp_path / "end",
        rows=end_rows,
        convention_by_day={d_prev.isoformat(): True, d_new.isoformat(): True},
    )
    resp2 = client2.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"days": 1, "as_of": "2026-12-31T10:00:00+08:00", "period": "5m"},
    )
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["timestamp_semantics"] == "end_labeled"
    assert all(b["bucket_start"].startswith(d_prev.isoformat()) for b in body2["bars"])
    assert [b["bar_count"] for b in body2["bars"]] == [5]

    # (c) 1 根有效行 + 1 行 datetime="NOT-A-TIMESTAMP" → 200 OK, dropped_invalid_rows==1
    client3, _ = _client(tmp_path / "bad", rows=[_bar(9, 31), {**_bar(9, 32), "datetime": "NOT-A-TIMESTAMP"}])
    resp3 = client3.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"as_of": AS_OF_CLOSE, "period": "5m"},
    )
    assert resp3.status_code == 200
    assert resp3.json()["dropped_invalid_rows"] == 1
    assert len(resp3.json()["bars"]) == 1


def test_grok_r1_reverse_mutations_green_red_restored(tmp_path):
    """Grok R1 三项核心修复反向变异：双哈希 / 分钟精度 / 不可解析行计数。"""
    rows = _full_day_end_labeled()[:13]

    def expect_green():
        r5 = _call(rows, period="5m")
        assert _hex64(r5["source_snapshot_hash"]) and _hex64(r5["bar_data_hash"])
        assert r5["source_snapshot_hash"] == _call(rows, period="15m")["source_snapshot_hash"]
        assert _call(rows, period="5m", exclude_provisional=True)["source_snapshot_hash"] == r5["source_snapshot_hash"]
        assert _call([{**_bar(11, 30), "datetime": datetime(2026, 11, 10, 11, 30, 30, tzinfo=CN_TZ)}], period="5m")["dropped_invalid_rows"] == 1
        client, _ = _client(tmp_path / "mut", rows=[_bar(9, 31), {**_bar(9, 32), "datetime": "NOT-A-TIMESTAMP"}])
        assert client.get(f"/api/kline/{SYMBOL}/intraday-rollup", params={"as_of": AS_OF_CLOSE}).json()["dropped_invalid_rows"] == 1

    expect_green()

    # 1. source_snapshot_hash 退回 None → 非空 64-hex 断言变红
    orig = ir.rollup_intraday_minute_bars
    try:
        def null_snapshot(*args, **kwargs):
            out = orig(*args, **kwargs)
            out["source_snapshot_hash"] = None
            return out

        ir.rollup_intraday_minute_bars = null_snapshot
        with pytest.raises(AssertionError):
            assert _hex64(_call(rows, period="5m")["source_snapshot_hash"])
    finally:
        ir.rollup_intraday_minute_bars = orig
    expect_green()

    # 2. 放宽分钟精度校验 → 11:30:30 被接受并进入桶
    orig_bounds = ir._bucket_bounds
    try:
        def loose_bounds(close_time, *, semantics, step):
            return orig_bounds(close_time.replace(second=0, microsecond=0), semantics=semantics, step=step)

        ir._bucket_bounds = loose_bounds
        with pytest.raises(AssertionError):
            assert ir._bucket_bounds(datetime(2026, 11, 10, 11, 30, 30, tzinfo=CN_TZ), semantics="end_labeled", step=1) is None
    finally:
        ir._bucket_bounds = orig_bounds
    expect_green()

    # 3. API 静默丢弃不可解析行 → dropped_invalid_rows 变成 0
    orig_parse = ir._as_cn_datetime
    try:
        ir._as_cn_datetime = lambda v: orig_parse("2026-11-10T09:32:00+08:00" if v == "NOT-A-TIMESTAMP" else v)
        client, _ = _client(tmp_path / "mut2", rows=[_bar(9, 31), {**_bar(9, 32), "datetime": "NOT-A-TIMESTAMP"}])
        with pytest.raises(AssertionError):
            assert client.get(f"/api/kline/{SYMBOL}/intraday-rollup", params={"as_of": AS_OF_CLOSE}).json()["dropped_invalid_rows"] == 1
    finally:
        ir._as_cn_datetime = orig_parse
    expect_green()


# ────────────────────────── R2 P1/P2：PIT 先于分钟精度 + API 原始行交由服务层权威校验 ──────────────────────────


def test_pit_exclusion_before_minute_precision_future_dirty_rows_do_not_count():
    """未来非整分钟行（10:00:30 / 14:30:30）必须先被 PIT 物理排除，不进入 invalid 计数与哈希。"""
    as_of = "2026-12-31T10:00:00+08:00"
    day = date(2026, 12, 31)
    base_rows = [
        _bar(m // 60, m % 60, day=day, open_=10.0 + idx * 0.01, high=10.5 + idx * 0.01,
             low=9.5 + idx * 0.01, close=10.25 + idx * 0.01,
             volume=100.0 + idx, amount=(100.0 + idx) * (10.25 + idx * 0.01))
        for idx, m in enumerate(range(9 * 60 + 56, 10 * 60 + 1))
    ]
    base = _call(base_rows, period="5m", as_of=as_of)
    assert len(base["bars"]) == 1
    assert base["bars"][0]["invalid_bar_count"] == 0
    assert base["dropped_invalid_rows"] == 0

    dirty = [
        {**_bar(10, 0, day=day), "datetime": datetime(2026, 12, 31, 10, 0, 30, tzinfo=CN_TZ)},
        {**_bar(14, 30, day=day), "datetime": datetime(2026, 12, 31, 14, 30, 30, tzinfo=CN_TZ)},
    ]
    res = _call([*base_rows, *dirty], period="5m", as_of=as_of)
    assert res["dropped_invalid_rows"] == 0
    assert res["bars"][0]["invalid_bar_count"] == 0
    assert res["bar_data_hash"] == base["bar_data_hash"]
    assert res["source_snapshot_hash"] == base["source_snapshot_hash"]


def test_api_passes_all_pit_rows_to_service_authoritative_validation(tmp_path):
    """已选中日混入 09:31:30 脏行：API 与直接服务层调用逐位一致。"""
    day = date(2026, 12, 31)
    as_of = "2026-12-31T10:00:00+08:00"
    rows = [
        _bar(9, 31, day=day),
        _bar(9, 32, day=day),
        {**_bar(9, 33, day=day), "datetime": datetime(2026, 12, 31, 9, 31, 30, tzinfo=CN_TZ)},
    ]
    client, _ = _client(tmp_path / "r2", rows=rows, convention_by_day={day.isoformat(): True})
    resp = client.get(
        f"/api/kline/{SYMBOL}/intraday-rollup",
        params={"period": "5m", "as_of": as_of, "days": 1},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["dropped_invalid_rows"] == 1
    assert body["bars"][0]["invalid_bar_count"] == 1
    direct = _call(rows, period="5m", as_of=as_of)
    assert body["bar_data_hash"] == direct["bar_data_hash"]
    assert body["source_snapshot_hash"] == direct["source_snapshot_hash"]
