"""五档盘口跨交易日与无效时间戳/量值过滤回归 (纯离线合成测试)。

参考（MIT License）: shy3130/tick-stock-panel v0.5.5
commit 62dd454cf23f0ca7fbff6c6b45d5a7912092af70
backend/tests/test_depth_trade_date.py 与 backend/app/services/depth_service.py
(Copyright (c) 2026 tick-stock-panel contributors)，结合本仓 PR #319 M-Alert
封单状态/生命周期契约适配。
"""
from __future__ import annotations

import math
import os
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import pytest

from app.market_time import CN_TZ
from app.services import depth_service as depth_module
from app.services.depth_service import DepthService
from app.services.sealed_state import (
    SEALED_MODE_POST_CLOSE_FINALIZED,
    SEALED_MODE_REALTIME,
    SEALED_STATE_CONFIRMED,
    SEALED_STATE_OPENED,
    SEALED_STATE_STALE,
    SEALED_STATE_UNCONFIRMED,
    sealed_amount_decimal,
)

DAY = date(2026, 12, 21)
PREV_DAY = date(2026, 12, 18)
STAMP = datetime(2026, 12, 21, 10, 0, tzinfo=CN_TZ)
LAST = datetime(2026, 12, 18, 14, 55, tzinfo=CN_TZ)
UP = "600000.SH"
DOWN = "000001.SZ"


def _service(tmp_path: Path, enriched_date: date | None = DAY) -> DepthService:
    svc = DepthService()
    frame = pl.DataFrame({
        "symbol": [UP, DOWN],
        "signal_limit_up": [True, False],
        "signal_limit_down": [False, True],
    })
    svc.set_repo(SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        get_enriched_latest=lambda: (frame, enriched_date),
    ))
    return svc


def _file(tmp_path: Path, day: date = DAY) -> Path:
    return tmp_path / "depth5" / f"date={day}" / "part.parquet"


@pytest.mark.parametrize("source_time", [
    {"timestamp": LAST.timestamp() * 1000},  # 前一交易日毫秒时间戳
    {"datetime": LAST.replace(tzinfo=None)},  # 前一交易日 naive datetime
    {"datetime": "2026-12-21T16:01:00Z"},  # UTC 16:01 已是北京时间次日 00:01
    {"datetime": LAST.isoformat(), "timestamp": STAMP.timestamp() * 1000},  # 冲突: clock 跨日
    {"datetime": STAMP.isoformat(), "timestamp": LAST.timestamp() * 1000},  # 冲突: ts 跨日
    {"datetime": "invalid"},
    {"datetime": 12345},
    {"timestamp": float("nan")},
    {"timestamp": float("inf")},
    {"timestamp": 1e30},  # 有限但极端越界 (Windows time_t OverflowError)
    {"timestamp": 10**400},  # 超大 int: float() 本身 OverflowError
    {"timestamp": 0},
    {"timestamp": -1000},
    {"timestamp": True},
    {"timestamp": None},  # 显式空时间键, 不得按无时钟兜底
])
def test_bad_book_isolated_before_cache_and_disk(tmp_path, monkeypatch, source_time):
    svc = _service(tmp_path)
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    books = {
        UP: {"ask_volumes": [0], "bid_volumes": [10], **source_time},
        DOWN: {
            "bid_volumes": [0],
            "ask_volumes": [6.5],
            "datetime": "2026-12-20T16:15:00Z",  # UTC 16:15 = 北京 12-21 00:15 同日
        },
    }
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_POST_CLOSE_FINALIZED) == 1

    assert set(svc.get_sealed_map(DAY, False)) == {DOWN}
    down_info = svc.get_sealed_map(DAY, True)[DOWN]
    assert down_info["state"] == SEALED_STATE_CONFIRMED
    assert down_info["sealed"] is True
    rows = pl.read_parquet(_file(tmp_path)).to_dicts()
    assert len(rows) == 1
    assert rows[0]["symbol"] == DOWN
    assert rows[0]["fetched_at"] == datetime(2026, 12, 21, 0, 15, tzinfo=CN_TZ).timestamp()
    assert rows[0]["ask1_vol"] == 6.5  # 小数手数不被 Int64 截断


def test_utc_boundary_datetime_on_same_cn_day_accepted(tmp_path, monkeypatch):
    svc = _service(tmp_path)
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    # 北京 2026-12-21 00:30 == UTC 2026-12-20 16:30 (UTC 日期虽为前一天, 北京交易日是当天)
    books = {UP: {"ask_volumes": [0], "bid_volumes": [10], "datetime": "2026-12-20T16:30:00Z"}}
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_POST_CLOSE_FINALIZED) == 1
    assert svc.get_sealed_map(DAY, False)[UP]["sealed"] is True


@pytest.mark.parametrize("call_persist", [True, False])
def test_stale_poll_does_not_replace_valid_snapshot_or_report_previous_count(
    tmp_path, monkeypatch, call_persist
):
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_has_capability", lambda: True)
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    notices: list[int] = []
    monkeypatch.setattr(svc, "_notify_depth_updated", notices.append)

    book = {"ask_volumes": [10], "bid_volumes": [15], "timestamp": STAMP.timestamp() * 1000}
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: {UP: book})
    assert svc.run_once()["count"] == 1
    file_path = _file(tmp_path)
    original = file_path.read_bytes()
    first_map = dict(svc.get_sealed_map(DAY, False))
    assert first_map[UP]["sealed"] is False

    # 第二轮只剩昨日跨日盘口: 不得覆盖有效快照/推进年龄/推 SSE/写盘/虚报旧 count
    book.update(ask_volumes=[0], timestamp=LAST.timestamp() * 1000)
    assert svc._fetch_and_seal(persist=call_persist) == 0
    result = svc.run_once()
    assert not result["ok"] and result["count"] == 0
    assert notices == [1]
    assert svc.get_sealed_map(DAY, False)[UP]["sealed"] is False
    assert file_path.read_bytes() == original


def test_undated_books_only_allowed_on_receipt_day(tmp_path, monkeypatch):
    svc = _service(tmp_path, enriched_date=PREV_DAY)
    book = {UP: {"ask_volumes": [0], "bid_volumes": [10]}}
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)

    # 拉取日为 DAY, 但 enriched 候选日仍是上周五 PREV_DAY: 无来源时钟不可跨日猜测
    svc._seal_locked(book, [UP], [], PREV_DAY, persist=True)
    assert not svc.is_sealed_ready(PREV_DAY)
    assert not _file(tmp_path, PREV_DAY).exists()

    # enriched 候选日等于实际拉取日: 允许兜底 receipt 时间并落盘
    svc._seal_locked(book, [UP], [], DAY, persist=True)
    assert svc.is_sealed_ready(DAY)
    assert pl.read_parquet(_file(tmp_path))["fetched_at"][0] == STAMP.timestamp()

    # 通过 _fetch_and_seal 拉取时同样按 receipt 与 enriched_date 一致性过滤
    svc2 = _service(tmp_path, enriched_date=PREV_DAY)
    monkeypatch.setattr(svc2, "_call_depth_batch", lambda symbols: book)
    assert svc2._fetch_and_seal(persist=True) == 0
    assert not _file(tmp_path, PREV_DAY).exists()


def test_none_enriched_date_never_fetches_or_persists(tmp_path, monkeypatch):
    svc = _service(tmp_path, enriched_date=None)
    called = []
    monkeypatch.setattr(svc, "_call_depth_batch", lambda syms: called.append(syms) or {})
    assert svc._fetch_and_seal(persist=True) == 0
    assert called == []


@pytest.mark.parametrize("bad_fetched", [
    LAST.timestamp(),              # 跨日昨日
    datetime(2026, 12, 22, 0, 1, tzinfo=CN_TZ).timestamp(),  # 跨日次日
    0.0,
    -100.0,
    float("nan"),
    float("inf"),
    1e30,                          # 极端越界时间戳
    None,
])
@pytest.mark.parametrize("restore_first", [False, True])
def test_parquet_read_and_restore_filter_cross_day_and_invalid_rows(
    tmp_path, monkeypatch, bad_fetched, restore_first
):
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    pl.DataFrame({
        "symbol": [UP, DOWN],
        "sealed_up": [True, None],
        "sealed_down": [None, True],
        "ask1_vol": [0, 6],
        "bid1_vol": [10, 0],
        "status": ["limit_up", "limit_down"],
        "fetched_at": [bad_fetched, STAMP.timestamp()],
    }, schema={
        "symbol": pl.Utf8, "sealed_up": pl.Boolean, "sealed_down": pl.Boolean,
        "ask1_vol": pl.Float64, "bid1_vol": pl.Float64, "status": pl.Utf8,
        "fetched_at": pl.Float64,
    }).write_parquet(path)

    svc = _service(tmp_path)
    if restore_first:
        svc._restore_from_parquet(DAY)
        # 恢复路径与 parquet 直读路径都不得含跨日 UP (内存若为空则回退 parquet, 同样过滤)
    up_map = svc.get_sealed_map(DAY, False)
    assert set(up_map) == {DOWN}  # UP 已剔除, 不在 map 中即不可被 JOIN 成 confirmed
    assert UP not in up_map

    # 磁盘文件不被改写
    assert pl.read_parquet(path).height == 2

    # 对照: 当日有效 DOWN 在跌停方向可读 confirmed
    down_info = svc.get_sealed_map(DAY, True)[DOWN]
    assert down_info["sealed"] is True


def test_restore_from_parquet_all_cross_day_keeps_existing_cache_and_not_ready(tmp_path, monkeypatch):
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    pl.DataFrame({
        "symbol": [UP], "sealed_up": [True], "sealed_down": [None],
        "ask1_vol": [0], "bid1_vol": [10], "fetched_at": [LAST.timestamp()],
    }).write_parquet(path)

    svc = _service(tmp_path)
    assert not svc.is_sealed_ready(DAY)
    assert svc.get_sealed_map(DAY, False) == {}
    svc._restore_from_parquet(DAY)
    assert not svc._sealed_ready


def test_partition_replacement_rechecks_session_date(tmp_path, monkeypatch):
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    frame = pl.DataFrame({
        "symbol": [UP], "sealed_up": [True], "bid1_vol": [10.0], "fetched_at": [LAST.timestamp()],
    })
    frame.write_parquet(path)
    svc = _service(tmp_path)
    assert not svc.is_sealed_ready(DAY)
    assert not svc.get_sealed_map(DAY, False)

    replacement = path.with_suffix(".new")
    frame.with_columns(pl.lit(STAMP.timestamp()).alias("fetched_at")).write_parquet(replacement)
    replacement.replace(path)
    assert svc.is_sealed_ready(DAY)
    assert svc.get_sealed_map(DAY, False)[UP]["sealed"] is True


@pytest.mark.parametrize("bad_vol", [
    None, [], ["-"], True, False, -1, -5.5, float("nan"), float("inf"), float("-inf"), "abc",
])
def test_invalid_volumes_never_fake_opened_or_sealed_and_never_crash(tmp_path, monkeypatch, bad_vol):
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    books = {
        UP: {"ask_volumes": [bad_vol], "bid_volumes": [bad_vol], "timestamp": STAMP.timestamp() * 1000},
    }
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_REALTIME) == 1
    info = svc.get_sealed_map(DAY, False)[UP]
    assert info["sealed"] is None  # 未知, 绝不是 False 假开板, 也不是 True 假封单
    assert info["state"] == SEALED_STATE_UNCONFIRMED
    assert info["vol"] is None
    row = pl.read_parquet(_file(tmp_path)).to_dicts()[0]
    assert row["bid1_vol"] is None


@pytest.mark.parametrize("container", [None, 5, "oops", {"0": 0}])
def test_non_list_volume_containers_are_safe_unknown(tmp_path, monkeypatch, container):
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    books = {UP: {"ask_volumes": container, "bid_volumes": container, "timestamp": STAMP.timestamp() * 1000}}
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    assert svc._fetch_and_seal(persist=True) == 1
    assert svc.get_sealed_map(DAY, False)[UP]["state"] == SEALED_STATE_UNCONFIRMED


def test_fractional_and_zero_volume_preserved_in_parquet(tmp_path, monkeypatch):
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    books = {
        UP: {"ask_volumes": [0], "bid_volumes": [125.5], "timestamp": STAMP.timestamp() * 1000},
        DOWN: {"bid_volumes": [0], "ask_volumes": [0], "timestamp": STAMP.timestamp() * 1000},
    }
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_POST_CLOSE_FINALIZED) == 2
    rows = {r["symbol"]: r for r in pl.read_parquet(_file(tmp_path)).to_dicts()}
    assert rows[UP]["bid1_vol"] == 125.5
    assert rows[DOWN]["ask1_vol"] == 0.0  # 跌停卖一真 0 与缺失 None 区分 (bid1_vol 仅 UP 方向存)
    assert svc.get_sealed_map(DAY, False)[UP]["vol"] == 125.5


@pytest.mark.parametrize("bad_source_ts", [1e30, 10**400, float("nan"), -1])
def test_read_from_memory_extreme_source_ts_protected(tmp_path, monkeypatch, bad_source_ts):
    """PR #319 Grok 附注: _read_from_memory 直接面对内存中遗留/异常 source_ts 时也不崩。"""
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    svc = _service(tmp_path)
    svc._sealed_cache = {
        UP: {
            "sealed_up": True, "sealed_down": None,
            "ask1_vol": 0, "bid1_vol": 100,
            "status": "limit_up", "fetched_ts": STAMP.timestamp(), "source_ts": bad_source_ts,
        }
    }
    svc._sealed_ready = True
    svc._sealed_date = DAY
    svc._sealed_fetched_ts = depth_module.time.perf_counter()
    svc._sealed_mode = SEALED_MODE_REALTIME

    info = svc.get_sealed_map(DAY, False)[UP]
    assert info["sealed"] is not True
    assert info["state"] in (SEALED_STATE_STALE, SEALED_STATE_UNCONFIRMED)
    assert info["vol"] is None


def test_huge_timestamp_via_seal_locked_persist_false_does_not_crash(tmp_path):
    svc = _service(tmp_path)
    svc._seal_locked(
        {UP: {"ask_volumes": [0], "bid_volumes": [10], "timestamp": 10**400}},
        [UP], [], DAY, persist=False, mode=SEALED_MODE_REALTIME,
    )
    # 无有效来源时间: 不崩溃且在入缓存前过滤
    assert UP not in svc.get_sealed_map(DAY, False)


def test_m_alert_contract_unchanged_for_valid_books(tmp_path, monkeypatch):
    """双向镜像/开板清量/生命周期/Decimal 金额与 PR #319 口径一致。"""
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    books = {
        UP: {"ask_volumes": [0], "bid_volumes": [80], "timestamp": STAMP.timestamp() * 1000},
        DOWN: {"bid_volumes": [0], "ask_volumes": [120], "timestamp": STAMP.timestamp() * 1000},
    }
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda symbols: books)
    svc._fetch_and_seal(persist=False, mode=SEALED_MODE_REALTIME)

    up = svc.get_sealed_map(DAY, False)[UP]
    down = svc.get_sealed_map(DAY, True)[DOWN]
    assert up["state"] == SEALED_STATE_CONFIRMED and up["sealed"] is True and up["vol"] == 80
    assert down["state"] == SEALED_STATE_CONFIRMED and down["sealed"] is True and down["vol"] == 120
    assert up["alertable"] is True and up["age"] is not None
    # 反方向不产 confirmed 封单量
    assert svc.get_sealed_map(DAY, True)[UP]["vol"] is None
    assert svc.get_sealed_map(DAY, False)[DOWN]["vol"] is None
    assert sealed_amount_decimal(up["vol"], 10.05) == sealed_amount_decimal("80", "10.05")
    assert str(sealed_amount_decimal("80", "10.05")) == "80400.00"

    # 开板: 清旧量、state=opened
    books[UP]["ask_volumes"] = [5]
    svc._fetch_and_seal(persist=False, mode=SEALED_MODE_REALTIME)
    opened = svc.get_sealed_map(DAY, False)[UP]
    assert opened["state"] == SEALED_STATE_OPENED and opened["vol"] is None
    assert not math.isnan(opened["age"])


def test_partition_cache_version_includes_dev_ino_ctime_ns(tmp_path, monkeypatch):
    """显式断言缓存指纹为 (st_dev, st_ino, st_mtime_ns, st_ctime_ns, st_size)。"""
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    pl.DataFrame({
        "symbol": [UP], "sealed_up": [True], "bid1_vol": [10.0], "fetched_at": [STAMP.timestamp()],
    }).write_parquet(path)
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)

    captured: list[tuple[int, ...]] = []
    real_reader = depth_module._read_checked_partition

    def _spy(p, day, version):
        captured.append(version)
        return real_reader(p, day, version)

    monkeypatch.setattr(depth_module, "_read_checked_partition", _spy)
    svc = _service(tmp_path)
    assert svc.get_sealed_map(DAY, False)[UP]["sealed"] is True
    st = path.stat()
    assert captured and captured[-1] == (
        st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size,
    )


def test_partition_same_size_and_forced_mtime_rapid_replace_35x(tmp_path, monkeypatch):
    """同字节尺寸且强制同一 mtime_ns 快速 os.replace 35 轮仍全部重读到新内容。"""
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    svc = _service(tmp_path)
    fixed_mtime = int(STAMP.timestamp() * 1_000_000_000)

    for i in range(35):
        stamp = STAMP.timestamp() if i % 2 == 0 else LAST.timestamp()
        replacement = path.with_suffix(".new")
        pl.DataFrame({
            "symbol": [UP], "sealed_up": [True], "bid1_vol": [10.0], "fetched_at": [stamp],
        }).write_parquet(replacement)
        os.utime(replacement, ns=(fixed_mtime, fixed_mtime))
        size = replacement.stat().st_size
        os.replace(replacement, path)
        st = path.stat()
        assert st.st_size == size and st.st_mtime_ns == fixed_mtime

        expected_valid = i % 2 == 0
        assert svc.is_sealed_ready(DAY) is expected_valid, f"round {i}"
        got = svc.get_sealed_map(DAY, False)
        assert (UP in got) is expected_valid, f"round {i}: {got}"


def test_explicit_none_timestamp_with_valid_datetime_confirmed(tmp_path, monkeypatch):
    """timestamp 显式为 None 但 datetime 为当日有效时钟: 不得误丢，端到端 confirmed。"""
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    book = {
        "ask_volumes": [0], "bid_volumes": [80],
        "timestamp": None, "datetime": STAMP.isoformat(),
    }

    # 1) _fetch_and_seal 端到端（含落盘）
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda syms: {UP: book})
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_REALTIME) == 1
    info = svc.get_sealed_map(DAY, False)[UP]
    assert info["state"] == SEALED_STATE_CONFIRMED and info["sealed"] is True and info["vol"] == 80
    assert pl.read_parquet(_file(tmp_path)).height == 1

    # 2) _seal_locked 直调（Grok P3 所指分支），persist=True / False 均保留
    for persist_flag in (True, False):
        svc2 = _service(tmp_path / f"direct_{persist_flag}")
        assert svc2._seal_locked(
            {UP: dict(book)}, [UP], [], DAY, persist=persist_flag, mode=SEALED_MODE_REALTIME,
        ) == 1
        assert svc2.get_sealed_map(DAY, False)[UP]["state"] == SEALED_STATE_CONFIRMED


def test_bad_timestamp_string_with_valid_datetime_still_rejected(tmp_path, monkeypatch):
    """timestamp 为非法非 None 字符串时不享受 datetime 回退，负例仍拒收。"""
    monkeypatch.setattr("app.services.depth_service.time.time", lambda: STAMP.timestamp())
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    book = {
        "ask_volumes": [0], "bid_volumes": [80],
        "timestamp": "bad", "datetime": STAMP.isoformat(),
    }
    svc = _service(tmp_path)
    monkeypatch.setattr(svc, "_call_depth_batch", lambda syms: {UP: book})
    assert svc._fetch_and_seal(persist=True, mode=SEALED_MODE_REALTIME) == 0
    assert svc.get_sealed_map(DAY, False) == {}

    svc2 = _service(tmp_path)
    assert svc2._seal_locked(
        {UP: dict(book)}, [UP], [], DAY, persist=False, mode=SEALED_MODE_REALTIME,
    ) == 0
    assert svc2.get_sealed_map(DAY, False) == {}


def test_restore_from_parquet_copies_inner_dicts_from_lru_cache(tmp_path, monkeypatch):
    path = _file(tmp_path)
    path.parent.mkdir(parents=True)
    pl.DataFrame({
        "symbol": [UP], "sealed_up": [True], "bid1_vol": [80.0], "fetched_at": [STAMP.timestamp()],
    }).write_parquet(path)
    monkeypatch.setattr("app.services.depth_service.cn_now", lambda: STAMP)
    svc = _service(tmp_path)
    svc._restore_from_parquet(DAY)
    svc._sealed_cache[UP]["bid1_vol"] = 999
    fresh = svc._persisted_cache(DAY)
    assert fresh[UP]["bid1_vol"] == 80.0
