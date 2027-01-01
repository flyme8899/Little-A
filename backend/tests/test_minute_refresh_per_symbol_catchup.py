"""Item 182 PR-C (P2-2) 分钟增量逐只补拉与盘中重启恢复离线回归测试。

许可与来源声明 (纯 MIT):
- MIT License, Copyright (c) 2026 tick-stock-panel contributors
- 参考来源: shy3130/tick-stock-panel v0.5.5 (commit 62dd454cf23f0ca7fbff6c6b45d5a7912092af70)
- 参考文件路径 (仅纯 MIT backend/ 下这三个文件, 未读取上游非 MIT 目录代码):
  - backend/app/services/minute_refresh.py
  - backend/tests/test_custom_minute_increment.py
  - backend/tests/test_custom_minute_increment_coverage.py

测试预期全部从外部可观察行为推导 (落盘分区每只标的的分钟序列完整性、请求标的范围与请求数、
bar_convention / auction_rows / manifest v3 契约), 不锁私有 helper 或内部调用顺序。
TickFlow 路径通过替换 `get_client()` 走真实 `fetch_intraday_universe_increment` /
`fetch_intraday_full_market_burst` (含真实分块、失败块单次重试与规范化); 自定义源走真实
`kline_sync.fetch_intraday_custom_latest` / `fetch_intraday_custom_batch` 边界包装与真实
`_write_minute_partition` parquet 原子合并落盘, 全程零网络访问。
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import pytest

from app.market_time import CN_TZ
from app.services import kline_sync, minute_coverage, minute_gaps, minute_refresh, preferences
from app.services.minute_refresh import MinuteRefreshService

DAY = date(2026, 12, 4)  # 周五 (交易日)
A = "600000.SH"
B = "000001.SZ"
C = "300750.SZ"
POOL20 = [f"{601000 + i}.SH" for i in range(18)] + [A, B]
assert len(set(POOL20)) == 20


def _hm_minutes(start_hm: tuple[int, int], end_hm: tuple[int, int]) -> list[datetime]:
    """连续竞价 bar 时间序列 (09:30 起含首尾, 午休跳过, 默认起点调用方给)。简化辅助: 09:31 起。"""
    start = datetime(DAY.year, DAY.month, DAY.day, start_hm[0], start_hm[1])
    end = datetime(DAY.year, DAY.month, DAY.day, end_hm[0], end_hm[1])
    out = []
    cur = start
    while cur <= end:
        out.append(cur)
        cur += timedelta(minutes=1)
    return out


def _session_grid(bar_start: bool = False) -> list[datetime]:
    """当日完整分钟网格: bar_end 09:31..11:30 + 13:01..15:00; bar_start 09:30..11:29 + 13:00..14:59。"""
    first = (9, 30) if bar_start else (9, 31)
    last_am = (11, 29) if bar_start else (11, 30)
    first_pm = (13, 0) if bar_start else (13, 1)
    last_pm = (14, 59) if bar_start else (15, 0)
    return _hm_minutes(first, last_am) + _hm_minutes(first_pm, last_pm)


def _bars(symbols: list[str], moments: list[datetime], with_auction_0930: bool = False) -> pl.DataFrame:
    rows = []
    for s in symbols:
        all_m = moments
        if with_auction_0930 and moments and moments[0].strftime("%H:%M") == "09:31":
            all_m = [datetime(DAY.year, DAY.month, DAY.day, 9, 30), *moments]
        for m in all_m:
            rows.append({
                "symbol": s,
                "datetime": m,
                "open": 10.0,
                "high": 10.1,
                "low": 9.9,
                "close": 10.05,
                "volume": 1000.0,
                "amount": 10050.0,
            })
    return pl.DataFrame(rows)


def _epoch_ms(dt: datetime) -> int:
    return int(dt.replace(tzinfo=CN_TZ).timestamp() * 1000)


def _compact_rows(rows: pl.DataFrame) -> dict[str, dict]:
    """把 (symbol, datetime, OHLCV) 行转换为 SDK CompactKlineData 列式 dict。"""
    out: dict[str, dict] = {}
    for s in rows["symbol"].unique().to_list():
        sub = rows.filter(pl.col("symbol") == s).sort("datetime")
        n = sub.height
        out[str(s)] = {
            "timestamp": [_epoch_ms(m) for m in sub["datetime"].to_list()],
            "open": sub["open"].to_list() if "open" in sub.columns else [10.0] * n,
            "high": sub["high"].to_list() if "high" in sub.columns else [10.1] * n,
            "low": sub["low"].to_list() if "low" in sub.columns else [9.9] * n,
            "close": sub["close"].to_list() if "close" in sub.columns else [10.05] * n,
            "volume": sub["volume"].to_list() if "volume" in sub.columns else [1000.0] * n,
            "amount": sub["amount"].to_list() if "amount" in sub.columns else [10050.0] * n,
        }
    return out


class _Clock:
    def __init__(self, h: int = 10, m: int = 1) -> None:
        self.now = datetime(2026, 12, 4, h, m, tzinfo=CN_TZ)

    def set(self, h: int, m: int, s: int = 0) -> None:
        self.now = self.now.replace(hour=h, minute=m, second=s, microsecond=0)


class _Server:
    """模拟上游分钟行情服务器: 持有各标的当日真实完整分钟序列, 可注入遗漏/失败/延迟。"""

    def __init__(self, clock: _Clock, symbols: list[str], *, bar_start: bool = False) -> None:
        self.clock = clock
        self.symbols = list(symbols)
        self.bar_start = bar_start
        self.omit_in_universe: set[str] = set()
        self.omit_in_latest: set[str] = set()
        self.fail_batch_symbols: set[str] = set()       # 含这些标的的 batch 抛异常 (可叠加 fail_times)
        self.fail_times_remaining = 0
        self.omit_batch_symbols: set[str] = set()       # batch 响应中静默漏掉
        self.universe_count_override: int | None = None # 模拟上游把 count 当整批总行数或自定义根数
        self.batch_calls: list[list[str]] = []
        self.universe_calls: list[int] = []
        self.batch_attempt_failures: list[list[str]] = []
        self._fetch_active = 0
        self.max_concurrent_fetch = 0
        self._lock = threading.Lock()

    def full_df(self, symbols: list[str], up_to: datetime | None = None) -> pl.DataFrame:
        end = up_to or self.clock.now.replace(tzinfo=None)
        moments = [m for m in _session_grid(self.bar_start) if m <= end]
        return _bars(symbols, moments)

    def latest_df(self, symbols: list[str], count: int = 3) -> pl.DataFrame:
        end = self.clock.now.replace(tzinfo=None)
        moments = [m for m in _session_grid(self.bar_start) if m <= end]
        frames = []
        for s in symbols:
            frames.append(_bars([s], moments[-count:]))
        return pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()

    # TickFlow klines 端点形状 (as_dataframe=False 列式 dict)
    class _Klines:
        def __init__(self, server: _Server) -> None:
            self.s = server

        def intraday_batch(self, symbols, count=300, **kwargs):
            s = self.s
            chunk = list(symbols)
            with s._lock:
                s.batch_calls.append(list(chunk))
                s._fetch_active += 1
                s.max_concurrent_fetch = max(s.max_concurrent_fetch, s._fetch_active)
            try:
                if s.fail_times_remaining > 0 and (set(chunk) & s.fail_batch_symbols):
                    s.fail_times_remaining -= 1
                    s.batch_attempt_failures.append(list(chunk))
                    raise RuntimeError("simulated upstream batch timeout")
                time.sleep(0.002)
                symbols_ok = [x for x in chunk if x not in s.omit_batch_symbols]
                df = s.full_df(symbols_ok)
                if df.is_empty():
                    return {}
                return _compact_rows(df)
            finally:
                with s._lock:
                    s._fetch_active -= 1

        def intraday_universe(self, universe, count=3, **kwargs):
            s = self.s
            with s._lock:
                s.universe_calls.append(int(count))
                s._fetch_active += 1
                s.max_concurrent_fetch = max(s.max_concurrent_fetch, s._fetch_active)
            try:
                time.sleep(0.002)
                ok = [x for x in s.symbols if x not in s.omit_in_universe]
                c = s.universe_count_override if s.universe_count_override is not None else count
                if s.universe_count_override is not None:
                    # 上游把 count 当成整批总行数: 只回第一只股票的 c 根
                    first = ok[:1]
                    df = s.latest_df(first, count=c)
                else:
                    df = s.latest_df(ok, count=c)
                return _compact_rows(df)
            finally:
                with s._lock:
                    s._fetch_active -= 1

    def client(self):
        return SimpleNamespace(klines=self._Klines(self))


class _CustomProvider:
    """自定义 full_minute 源: get_intraday_batch + get_intraday_latest 均委托同一 _Server。"""

    def __init__(self, server: _Server) -> None:
        self.s = server
        self.batch_requests: list[list[str]] = []
        self.latest_requests: list[int] = []
        self.fail_latest = False

    def get_intraday_batch(self, symbols):
        syms = list(symbols)
        self.batch_requests.append(list(syms))
        if self.s.fail_times_remaining > 0:
            self.s.fail_times_remaining -= 1
            raise RuntimeError("custom batch temporary failure")
        return self.s.full_df([x for x in syms if x not in self.s.omit_batch_symbols])

    def get_intraday_latest(self, count=3):
        self.latest_requests.append(int(count))
        if self.fail_latest:
            raise RuntimeError("custom latest failure")
        ok = [x for x in self.s.symbols if x not in self.s.omit_in_latest]
        return self.s.latest_df(ok, count=count)


class _FakeCapSet:
    def __init__(self, batch_size: int = 200) -> None:
        from app.tickflow.capabilities import Cap

        self._Cap = Cap
        self._batch_size = batch_size

    def has(self, cap) -> bool:
        return cap in (self._Cap.INTRADAY_BATCH, self._Cap.INTRADAY_UNIVERSE)

    def limits(self, cap):
        return SimpleNamespace(batch=self._batch_size, rpm=6000)


class _Repo:
    def __init__(self, data_dir: Path, symbols: list[str]) -> None:
        self.store = SimpleNamespace(data_dir=data_dir)
        self._symbols = symbols

    def get_instruments(self) -> pl.DataFrame:
        return pl.DataFrame({"symbol": list(self._symbols)})


class _Env:
    def __init__(self, tmp_path, monkeypatch, clock: _Clock, symbols: list[str],
                 kind: str, *, bar_start: bool = False, batch_size: int = 200) -> None:
        self.tmp = tmp_path
        self.data_dir = tmp_path / "data"
        self.clock = clock
        self.kind = kind
        self.server = _Server(clock, symbols, bar_start=bar_start)
        self.custom = _CustomProvider(self.server) if kind == "custom" else None
        self.batch_size = batch_size
        self.capset = _FakeCapSet(batch_size)
        tmp_path.mkdir(parents=True, exist_ok=True)

        pref_path = tmp_path / "preferences.json"
        monkeypatch.setattr(preferences, "_path", lambda: pref_path)
        preferences._invalidate_cache()
        pname = "myfm" if kind == "custom" else "tickflow"
        preferences.save({
            "minute_refresh_enabled": True,
            "full_minute_data_provider": pname,
            "minute_refresh_interval": 6,
        })
        monkeypatch.setattr(preferences, "get_full_minute_data_provider", lambda: pname)
        monkeypatch.setattr(minute_refresh, "cn_now", lambda: clock.now)
        monkeypatch.setattr(minute_refresh, "cn_today", lambda: clock.now.date())
        monkeypatch.setattr(minute_refresh, "_in_continuous_session", lambda now=None: True)
        from app.services import trading_day
        monkeypatch.setattr(trading_day, "is_trading_day", lambda now=None: True)
        monkeypatch.setattr(kline_sync, "get_client", lambda: self.server.client())
        if kind == "custom":
            monkeypatch.setattr(
                kline_sync, "_resolve_full_minute_provider",
                lambda name: (self.custom, False, None),
            )
        self.repo = _Repo(self.data_dir, symbols)
        self.svc = MinuteRefreshService(self.repo)
        self.svc.set_app_state(SimpleNamespace(capabilities=self.capset))

    def minute_dir(self) -> Path:
        return self.data_dir / "kline_minute"

    def part_path(self) -> Path:
        return self.minute_dir() / f"date={DAY.isoformat()}" / "part.parquet"

    def seed(self, df: pl.DataFrame, convention: str | None = None,
             auction_explicit: bool = False) -> None:
        kline_sync._write_minute_partition(df, self.minute_dir())
        if convention is not None:
            minute_coverage.declare_bar_convention(
                self.part_path(), bar_convention=convention,
                auction_explicit=auction_explicit,
            )

    def read_df(self) -> pl.DataFrame:
        part = self.part_path()
        return pl.read_parquet(part) if part.exists() else pl.DataFrame()

    def run_at(self, h: int, m: int) -> None:
        self.clock.set(h, m)
        self.svc._run_round()

    def times_of(self, symbol: str) -> list[datetime]:
        df = self.read_df()
        sub = df.filter(pl.col("symbol") == symbol).sort("datetime")
        return sub["datetime"].to_list()

    def assert_symbol_full_to(self, symbol: str, h: int, m: int) -> None:
        end = datetime(DAY.year, DAY.month, DAY.day, h, m)
        expected = [x for x in _session_grid(self.server.bar_start) if x <= end]
        if not self.server.bar_start:
            # 如果上游/种子包含 09:30 竞价行则容忍其额外存在, 但 09:31..h:m 必须 1:1 无缺无重
            pass
        got = self.times_of(symbol)
        got_set = set(got)
        assert len(got) == len(got_set), f"{symbol} 出现重复 (symbol, datetime) bar"
        missing = [x.strftime("%H:%M") for x in expected if x not in got_set]
        assert missing == [], f"{symbol} 缺少分钟 bar: {missing[:8]} (共 {len(missing)} 根)"
        assert max(got) == end, f"{symbol} 最新 bar {max(got)} != 预期 {end}"


@pytest.fixture
def make_env(tmp_path, monkeypatch):
    envs = []

    def _make(kind: str = "tickflow", symbols: list[str] | None = None,
              start_h: int = 10, start_m: int = 1, bar_start: bool = False,
              batch_size: int = 200) -> _Env:
        clock = _Clock(start_h, start_m)
        env = _Env(tmp_path / f"{kind}_{len(envs)}", monkeypatch, clock,
                   symbols if symbols is not None else list(POOL20), kind,
                   bar_start=bar_start, batch_size=batch_size)
        envs.append(env)
        return env

    yield _make
    preferences._invalidate_cache()


# ---------------------------------------------------------------------------
# 场景 1: 单股缺失/滞后被全局水位掩盖
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
@pytest.mark.parametrize("omit_b", [True, False], ids=["B_omitted", "B_latest3_interior_hole"])
@pytest.mark.parametrize("bar_start", [False, True], ids=["bar_end", "bar_start"])
def test_s1_per_symbol_lag_and_interior_hole_not_masked(make_env, kind, omit_b, bar_start):
    env = make_env(kind, bar_start=bar_start)
    end_seed = datetime(2026, 12, 4, 10, 1)
    b_cut = datetime(2026, 12, 4, 9, 40)
    others = [s for s in POOL20 if s != B]
    seed = pl.concat([
        env.server.full_df(others, up_to=end_seed),
        env.server.full_df([B], up_to=b_cut),
    ])
    env.seed(seed, convention="bar_start" if bar_start else "bar_end")
    env.server.omit_in_universe = {B} if omit_b else set()
    env.server.omit_in_latest = {B} if omit_b else set()

    for m in range(2, 7):  # 10:02..10:06
        env.run_at(10, m)

    env.assert_symbol_full_to(A, 10, 6)
    env.assert_symbol_full_to(B, 10, 6)
    assert len(env.times_of(B)) == len(set(env.times_of(B)))
    # B 是 20 只里唯一缺口股 (5% < 10%): 全程稳态增量 + 只对 B 定向补拉, 无 20 只全量脉冲
    assert env.svc.status()["last_mode"] == "increment"
    assert all(len(call) == 1 and call[0] == B for call in env.server.batch_calls)
    if kind == "custom":
        assert env.custom.batch_requests and all(call == [B] for call in env.custom.batch_requests)
    assert env.svc.status()["coverage_gaps"] == 0


def test_s1_widespread_lag_escalates_to_full_repair(make_env):
    """多数标的同步断档 (>10% 覆盖受损) 时仍走全天修复, 不做碎片化逐只补拉。"""
    env = make_env("tickflow", symbols=list(POOL20), start_h=10, start_m=1)
    stale = env.server.full_df(POOL20).filter(pl.col("datetime") <= datetime(2026, 12, 4, 9, 40))
    env.seed(stale, convention="bar_end")
    env.run_at(10, 6)
    assert env.svc.status()["last_mode"] == "full"
    for s in POOL20:
        assert max(env.times_of(s)) == datetime(2026, 12, 4, 10, 6)


# ---------------------------------------------------------------------------
# 场景 2: 单批部分失败 / 盘中新加入活跃股 (含限流与防重复 bar)
# ---------------------------------------------------------------------------


def test_s2a_tickflow_failed_chunk_recovered_by_targeted_catchup(make_env):
    """首轮 burst 某 10 只分块首拉+重试均失败: 下轮增量只给 3 根, 由定向补拉精确补齐全日。"""
    env = make_env("tickflow", symbols=list(POOL20), start_h=10, start_m=1, batch_size=10)
    sorted_syms = sorted(POOL20)  # _universe() 按代码排序后分块
    failed_group = set(sorted_syms[10:20])  # 第 2 个 10 只分块
    env.server.fail_batch_symbols = failed_group
    env.server.fail_times_remaining = 2  # 首次 + 单次重试都失败

    env.run_at(10, 1)  # 首轮全天修复: 第 2 块失败 (共尝试 2 次), 第 1 块成功落盘
    assert env.svc.status()["last_mode"] == "full"
    assert len(env.server.batch_attempt_failures) == 2
    seeded_symbols = set(env.read_df()["symbol"].to_list())
    assert seeded_symbols == set(sorted_syms[:10])
    calls_after_r1 = len(env.server.batch_calls)

    for m in range(2, 7):  # 10:02..10:06
        env.run_at(10, m)

    for s in POOL20:
        env.assert_symbol_full_to(s, 10, 6)
    # 恢复失败块的请求只包含失败块那 10 只标的 (1 个块), 绝不重打全市场 20 只全量脉冲
    repair_calls = env.server.batch_calls[calls_after_r1:]
    assert repair_calls, "失败块标的未被定向补拉"
    assert all(set(call) <= failed_group for call in repair_calls)
    assert set(s for call in repair_calls for s in call) == failed_group
    assert env.svc.status()["last_requests"] == 1  # 稳态回到单请求增量


def test_s2a_custom_partial_empty_then_recovered(make_env):
    """自定义源首轮部分返回 (静默漏掉 B 组), 后续轮次定向补齐且不重复打批量接口。"""
    env = make_env("custom", symbols=list(POOL20), start_h=10, start_m=1)
    env.server.omit_batch_symbols = set(POOL20[1:])  # 首轮只返回 POOL20[0] 一只
    env.run_at(10, 1)
    assert set(env.read_df()["symbol"].to_list()) == {POOL20[0]}
    env.server.omit_batch_symbols = set()
    env.custom.batch_requests.clear()

    for m in range(2, 7):
        env.run_at(10, m)

    # 首轮只回了 1 只, 其余 19 只在增量里首次出现时仅带 3 根尾 bar → 前段缺口一次性定向补拉
    assert env.custom.batch_requests, "缺失标的未定向补拉"
    assert all(len(call) < len(POOL20) or set(call) == set(POOL20[1:]) for call in env.custom.batch_requests)
    for s in POOL20:
        env.assert_symbol_full_to(s, 10, 6)


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
def test_s2b_new_active_symbol_at_10_03_caught_up_once(make_env, kind):
    """10:03 新进入活跃范围的标的本地 0 根、上游只有最新 3 根增量: 定向补一次全日, 后续纯增量。"""
    env = make_env(kind, symbols=list(POOL20), start_h=10, start_m=2)
    # 本地初始分区有 POOL20[1] 至 10:02; C 完全不在本地
    seed_b = POOL20[1]
    env.seed(env.server.full_df([seed_b]), convention="bar_end")
    active_pool = [seed_b]

    # 10:01/10:02 跑增量建立稳态 (C 不在标的池 instruments 内, 模拟新加入)
    env.repo._symbols = list(active_pool)
    # 种子分区已新鲜 (10:02), 从 10:02 跑一轮稳态增量
    env.server.symbols = list(active_pool)
    env.run_at(10, 2)
    assert C not in set(env.read_df()["symbol"].to_list())

    # 10:03 C 加入 instruments 活跃池并开始在上游 universe/latest 返回
    active_pool.append(C)
    env.repo._symbols = list(active_pool)
    env.server.symbols = list(active_pool)

    for m in range(3, 7):
        env.run_at(10, m)

    env.assert_symbol_full_to(C, 10, 6)
    if kind == "custom":
        # 自定义源 C 的补拉恰好 1 次、只含 C, 其余轮次仅 get_intraday_latest
        assert env.custom.batch_requests == [[C]]
        assert env.custom.latest_requests == [3, 3, 3, 3, 3]  # 10:02..10:06 共 5 轮增量
    else:
        # TickFlow 对 C 的补拉 burst 仅 1 次且标的集合恰为 {C}
        assert env.server.batch_calls == [[C]]
        assert len(env.server.universe_calls) == 5


def test_s2_no_duplicate_bars_across_overlapping_catchup_and_increment(make_env):
    env = make_env("tickflow")
    # B 本地只有 09:31..09:40, 上游增量回 B 的 09:41..10:06 重叠段
    env.seed(env.server.full_df([B]).filter(pl.col("datetime") <= datetime(2026, 12, 4, 9, 40)))
    for m in range(1, 7):
        env.run_at(10, m)
    df = env.read_df()
    assert df.height == df.select(["symbol", "datetime"]).unique().height
    b_times = env.times_of(B)
    assert b_times == _hm_minutes((9, 31), (10, 6))


def test_rate_limit_throttle_on_chronically_stale_symbol(make_env):
    """B 真实停牌/源头卡住永远停在 09:40: 同一标的 60s 内不重复打批量接口, 超 60s 才重试。"""
    env = make_env("custom")
    b_cut = datetime(2026, 12, 4, 9, 40)
    others = [s for s in POOL20 if s != B]
    seed = pl.concat([
        env.server.full_df(others, up_to=datetime(2026, 12, 4, 10, 1)),
        env.server.full_df([B], up_to=b_cut),
    ])
    # B 全天停牌/源头卡住: 增量不再返回 B, batch 对 B 也只回 09:40 前的数据
    env.server.omit_in_latest = {B}
    orig_batch = env.custom.get_intraday_batch

    def halted_batch(symbols):
        res = orig_batch(symbols)
        return res.filter(~((pl.col("symbol") == B) & (pl.col("datetime") > b_cut)))

    env.custom.get_intraday_batch = halted_batch
    env.seed(seed, convention="bar_end")
    env.custom.batch_requests.clear()

    # 10:01:00 起每 6s 一轮连续 10 轮 (10:01:00..10:01:54, 总跨度 54s < 60s)
    env.clock.set(10, 1, 0)
    env.svc._run_round()
    for s in range(6, 55, 6):
        env.clock.set(10, 1, s)
        env.svc._run_round()
    # 首轮 10:01:00 B 09:40 滞后触发 1 次定向补拉; 后续 9 轮 (6s 间隔) 全部被 60s 节流拦截
    assert env.custom.batch_requests == [[B]]
    # 时钟推进到距上次补拉超过 60s (10:02:06, 跨度 66s) → 允许重试一次且仍只针对 B
    env.clock.set(10, 2, 6)
    env.svc._run_round()
    assert env.custom.batch_requests == [[B], [B]]


def test_late_first_trade_symbol_verified_once(make_env):
    """C 真实首笔成交在 10:00 (早盘无成交): 前段核实只做一次, 后续轮次不再因首根晚而补拉。"""
    env = make_env("custom")
    orig_batch = env.custom.get_intraday_batch

    def late_c_batch(symbols):
        df = orig_batch(symbols)
        return df.filter(~((pl.col("symbol") == C) & (pl.col("datetime") < datetime(2026, 12, 4, 10, 0))))

    env.custom.get_intraday_batch = late_c_batch
    # C 在增量标的池内 (正常返回最新 3 根尾 bar), 但本地与 batch 均只有 10:00 起的真实成交
    env.server.symbols = [*POOL20, C]
    env.repo._symbols = [*POOL20, C]
    seed_c = late_c_batch([C]).filter(pl.col("datetime") <= datetime(2026, 12, 4, 10, 1))
    others = [s for s in POOL20 if s != C]
    env.seed(pl.concat([env.server.full_df(others, up_to=datetime(2026, 12, 4, 10, 1)), seed_c]), convention="bar_end")
    env.custom.batch_requests.clear()

    for m in range(2, 8):  # 10:02..10:07
        env.run_at(10, m)
    # C 的 09:31..09:59 在源上本就不存在: 第一次补拉核实后 _verified_leading 锁定 10:00 首根, 不再重复补
    c_batches = [call for call in env.custom.batch_requests if call == [C]]
    assert len(c_batches) == 1, f"C 前段缺口被重复补拉 {len(c_batches)} 次"


# ---------------------------------------------------------------------------
# 场景 3: 盘中重启恢复范围 + PR #322 minute_coverage 契约兼容
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
@pytest.mark.parametrize("b_state", ["stale_0940", "absent_from_disk"], ids=["B_stale_0940", "B_absent_on_disk"])
def test_s3a_restart_at_10_06_recovers_scope_and_gaps(make_env, kind, b_state):
    """10:05 运行后于 10:06 前重启 (全新 service/repo 实例, 内存清零): 重启后精准恢复并补齐 B。"""
    env = make_env(kind)
    healthy_syms = [s for s in POOL20 if s != B]
    parts = [env.server.full_df(healthy_syms, up_to=datetime(2026, 12, 4, 10, 5))]
    if b_state == "stale_0940":
        parts.append(env.server.full_df([B], up_to=datetime(2026, 12, 4, 9, 40)))
    env.seed(pl.concat(parts), convention="bar_end")
    minute_coverage.refresh_partition_manifest(env.part_path())
    old_manifest = json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())

    # 模拟盘中 10:06 重启: 全新 repository + service, 同一落盘数据目录与上游行情服务器
    restarted_repo = _Repo(env.data_dir, list(POOL20))
    restarted_svc = MinuteRefreshService(restarted_repo)
    restarted_svc.set_app_state(SimpleNamespace(capabilities=env.capset))
    env.svc = restarted_svc

    # 若 B 在增量中被漏报, 也须能靠磁盘恢复出的活跃范围补齐
    env.server.omit_in_universe = {B}
    env.server.omit_in_latest = {B}
    env.run_at(10, 6)

    for s in POOL20:
        env.assert_symbol_full_to(s, 10, 6)
    assert env.svc.status()["last_mode"] == "increment"
    if kind == "custom":
        assert env.custom.batch_requests == [[B]]
    else:
        assert env.server.batch_calls == [[B]]
    # 写盘后分区变化: 旧清单 stamp 与磁盘失配, summary 热路径不误信旧清单 (报 unknown 待核)
    assert minute_coverage.summary(env.minute_dir())["unknown_dates"] == [DAY.isoformat()]
    refreshed = minute_coverage.refresh_partition_manifest(env.part_path())
    assert refreshed is not None and refreshed["bar_convention"] == "bar_end"
    reloaded = json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())
    assert reloaded["stamp"] != old_manifest["stamp"]
    assert reloaded["stamp"] == minute_coverage.signature(env.part_path())
    assert reloaded["result"]["bar_convention"] == "bar_end"
    assert minute_coverage.summary(env.minute_dir())["manifest_version"] == 3


@pytest.mark.parametrize("meta_kind", ["declared_unknown", "corrupt_json", "illegal_enum", "bad_source"])
@pytest.mark.parametrize("global_stale", [False, True], ids=["lag_fresh", "lag_stale_gt3"])
@pytest.mark.parametrize("kind", ["tickflow", "custom"])
def test_s3b_unknown_convention_never_triggers_auto_full_backfill(make_env, meta_kind, global_stale, kind):
    """PR #322 unknown 口径: 无论尾根是否滞后或空轮计数多高, 均不打全量修复脉冲/定向全日补拉。"""
    env = make_env(kind)
    end_a = datetime(2026, 12, 4, 9, 40) if global_stale else datetime(2026, 12, 4, 10, 5)
    seed = pl.concat([
        env.server.full_df([A]).filter(pl.col("datetime") <= end_a),
        env.server.full_df([B]).filter(pl.col("datetime") <= datetime(2026, 12, 4, 9, 40)),
    ])
    env.seed(seed)
    meta = env.part_path().parent / "minute-convention.json"
    if meta_kind == "declared_unknown":
        minute_coverage.declare_bar_convention(env.part_path(), bar_convention="unknown")
    elif meta_kind == "corrupt_json":
        meta.write_bytes(b"{broken")
    elif meta_kind == "illegal_enum":
        meta.write_text(json.dumps({"bar_convention": "bar_mid", "convention_source": "declared"}), encoding="utf-8")
    else:
        meta.write_text(json.dumps({"bar_convention": "bar_end", "convention_source": "bogus"}), encoding="utf-8")

    assert minute_coverage.declared_convention_for_frame(env.part_path())[0] == "unknown"
    # 预置空轮升级计数与强制全量标记, 验证 unknown 守卫优先级
    env.svc._empty_rounds = 5
    env.svc._force_full = True
    for m in range(6, 9):
        env.run_at(10, m)
        assert env.svc.status()["last_mode"] == "increment"

    assert env.server.batch_calls == [], f"unknown 口径触发了 burst 批量拉取: {env.server.batch_calls}"
    if env.custom is not None:
        assert env.custom.batch_requests == []
    assert len(env.server.universe_calls) + len(env.custom.latest_requests if env.custom else []) >= 3

    # 既有 minute_gaps 自动补拉闸口对 unknown 依旧拦截
    called_sync = []
    res = minute_gaps.repair_minute_gaps(
        env.repo, None, dates=[DAY.isoformat()],
        sync_fn=lambda *a: called_sync.append(1) or 0,
    )
    assert res["status"] == "unknown"
    assert res["skipped_unknown_dates"] == [DAY.isoformat()]
    assert called_sync == []
    summary = minute_coverage.summary(env.minute_dir())
    assert summary["manifest_version"] == 3
    assert summary["unknown_days"] == 1


def test_pr322_auction_rows_bar_end_and_manifest_v3_preserved(make_env):
    """含 09:30 竞价行的 bar_end 分区在补拉后: 09:30 不重复, auction_rows 正确, bar_convention 不退化 unknown。"""
    env = make_env("tickflow")
    grid_b = [m for m in _session_grid(False) if m <= datetime(2026, 12, 4, 9, 40)]
    grid_a = [m for m in _session_grid(False) if m <= datetime(2026, 12, 4, 10, 5)]
    seed = pl.concat([
        _bars([A], grid_a, with_auction_0930=True),
        _bars([B], grid_b, with_auction_0930=True),
    ])
    env.seed(seed, convention="bar_end", auction_explicit=True)

    # 多轮增量 + 定向补拉重叠写入同一分区
    for m in range(1, 7):
        env.run_at(10, m)

    for s in (A, B):
        t = env.times_of(s)
        assert t.count(datetime(2026, 12, 4, 9, 30)) == 1  # 09:30 竞价行只 1 根

    res = minute_coverage.refresh_partition_manifest(env.part_path())
    assert res is not None
    assert res["bar_convention"] == "bar_end"
    assert res["auction_explicit"] is True
    assert res["auction_rows"] == 2  # A、B 各一根 09:30 竞价行
    assert res["convention_source"] == "declared"
    assert res["level"] in ("partial", "full")  # 盘中未满 240 根应为 partial, 但绝不是 unknown
    saved = json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())
    assert saved["stamp"] == minute_coverage.signature(env.part_path())
    summary = minute_coverage.summary(env.minute_dir())
    assert summary["manifest_version"] == 3
    assert summary["unknown_days"] == 0


def test_pr322_stale_manifest_invalidated_by_intraday_write_and_rechecked(make_env):
    """已落盘清单在 minute_refresh 写盘后 stamp 自动失效 (summary 报 unknown 不误报 full), 刷新后恢复。"""
    env = make_env("tickflow")
    seed = _bars(POOL20, _hm_minutes((9, 31), (10, 5)))
    env.seed(seed, convention="bar_end")
    first = minute_coverage.refresh_partition_manifest(env.part_path())
    assert first is not None
    before_stamp = json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())["stamp"]
    assert before_stamp == minute_coverage.signature(env.part_path())

    # minute_refresh 写入增量 bar 使 part.parquet 变化 → 旧 manifest stamp 不再匹配, summary 不沿用旧清单
    env.run_at(10, 6)
    after_bytes = json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())
    assert after_bytes["stamp"] == before_stamp  # 热路径不整表重写清单
    assert minute_coverage.signature(env.part_path()) != before_stamp
    s_stale = minute_coverage.summary(env.minute_dir())
    assert s_stale["unknown_dates"] == [DAY.isoformat()]

    refreshed = minute_coverage.refresh_partition_manifest(env.part_path())
    assert refreshed is not None and refreshed["bar_convention"] == "bar_end"
    assert json.loads((env.part_path().parent / "minute-coverage.json").read_bytes())["stamp"] == minute_coverage.signature(env.part_path())
    assert minute_coverage.summary(env.minute_dir())["manifest_version"] == 3


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
def test_bar_start_convention_increment_does_not_false_positive_catchup(make_env, kind):
    """bar_start 分区首根 09:30、最新标签比墙钟慢 1 分钟, 不被误判滞后/缺口而触发批量补拉。"""
    env = make_env(kind, bar_start=True)
    bars = [m for m in _session_grid(True) if m <= datetime(2026, 12, 4, 10, 4)]
    env.seed(_bars(POOL20, bars), convention="bar_start")
    for m in range(5, 7):  # 10:05..10:06 (bar_start 最新 10:04/10:05 均在 3 分钟余量内)
        env.run_at(10, m)
    assert env.svc.status()["last_mode"] == "increment"
    assert env.server.batch_calls == []
    if env.custom is not None:
        assert env.custom.batch_requests == []
    res = minute_coverage.refresh_partition_manifest(env.part_path())
    assert res["bar_convention"] == "bar_start"


# ---------------------------------------------------------------------------
# 边界 / 缓存指纹 / 并发 / 限流补充
# ---------------------------------------------------------------------------


def test_fingerprint_uses_five_stat_fields_and_invalidates_on_atomic_replace(make_env):
    env = make_env("tickflow")
    env.seed(_bars([A], _hm_minutes((9, 31), (10, 5))), convention="bar_end")
    part = env.part_path()
    st = part.stat()
    fp = env.svc._part_fingerprint(part)
    assert fp == (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)
    assert len(fp) == 5

    # 预填缓存
    first_frame = env.svc._today_pair_frame()
    assert set(first_frame["symbol"].unique().to_list()) == {A}

    # 连续 35 轮同尺寸、强制同一 mtime_ns 原子替换不同标的文件: 每轮都必须读到最新文件内容
    tmp_dir = part.parent
    for i in range(35):
        sym = B if i % 2 == 0 else A  # 与 A 不同长度? B 为 9 字符同 A 长度 (000001.SZ 也是 9 字符)
        replacement = tmp_dir / f"swap_{i}.parquet"
        _bars([sym], _hm_minutes((9, 31), (10, 5))).write_parquet(replacement)
        forced_mtime = st.st_mtime_ns  # 固定同一 mtime_ns, 模拟同 tick 替换
        os.utime(replacement, ns=(forced_mtime, forced_mtime))
        os.replace(replacement, part)
        got = env.svc._today_pair_frame()
        assert set(got["symbol"].unique().to_list()) == {sym}, f"第 {i} 轮缓存未失效"


def test_lunch_break_boundary_not_false_stale(make_env):
    """午休及午后刚开盘 (11:30..13:02) 尾根 11:30 不被误判滞后触发全量; 13:06 单股滞后只对 B 补拉。"""
    env = make_env("tickflow")
    am = [m for m in _session_grid(False) if m <= datetime(2026, 12, 4, 11, 30)]
    env.seed(_bars(POOL20, am), convention="bar_end")
    for h, m in ((11, 30), (11, 45), (12, 30), (12, 59), (13, 0), (13, 1), (13, 2)):
        env.run_at(h, m)
        assert env.svc.status()["last_mode"] == "increment"
        assert env.server.batch_calls == []
    # 自 13:03 起连续每分钟运行, B 在增量中停报 (其他 19 只正常推进), 超 3 分钟余量后只对 B 定向补拉
    env.server.omit_in_universe = {B}
    for m in (3, 4, 5, 6):
        env.run_at(13, m)
    assert max(env.times_of(B)) == datetime(2026, 12, 4, 13, 6)
    assert env.server.batch_calls == [[B]]


def test_pair_stats_handles_nulls_empty_and_bad_schema(make_env):
    svc = make_env("tickflow").svc
    assert svc._pair_stats(pl.DataFrame()) == {}
    assert svc._pair_stats(pl.DataFrame({"symbol": ["600000.SH"], "datetime": [None]})) == {}
    assert svc._pair_stats(pl.DataFrame({"other": [1]})) == {}


def test_empty_universe_on_cold_start_keeps_baseline_error(make_env):
    env = make_env("tickflow", symbols=[])
    env.run_at(10, 1)
    assert env.svc.status()["last_error"] == "empty universe (instruments 未加载)"
    assert env.server.batch_calls == []
    assert env.svc.status()["rounds"] == 0


def test_concurrent_manual_and_scheduled_rounds_are_serialized_and_idempotent(make_env):
    env = make_env("tickflow")
    errors: list[BaseException] = []

    def worker():
        try:
            env.svc._run_round()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert errors == []
    assert all(not t.is_alive() for t in threads)
    # _round_lock 互斥: 服务端同一时刻最多一个在途拉取请求
    assert env.server.max_concurrent_fetch == 1
    df = env.read_df()
    assert df.height == df.select(["symbol", "datetime"]).unique().height
    assert env.svc.status()["rounds"] == 8


def test_increment_empty_rounds_still_escalate_to_full_for_normal_partition(make_env, monkeypatch):
    """非 unknown 正常分区: 保留基线连续 2 轮空增量第 3 轮自动升级全量修复的自愈契约。"""
    env = make_env("tickflow")
    env.seed(env.server.full_df(POOL20), convention="bar_end")
    client = env.server.client()
    real_universe = client.klines.intraday_universe
    calls = {"n": 0}

    def flaky_universe(universe, count=3, **kw):
        calls["n"] += 1
        if calls["n"] <= 2:
            return {}
        return real_universe(universe, count=count, **kw)

    client.klines.intraday_universe = flaky_universe
    monkeypatch.setattr(kline_sync, "get_client", lambda: client)
    env.run_at(10, 2)
    env.run_at(10, 3)
    assert env.svc.status()["last_mode"] is None  # 空轮未落盘
    env.run_at(10, 4)
    assert env.svc.status()["last_mode"] == "full"


# ---------------------------------------------------------------------------
# 77 送 Grok R1 前预检 5 项加固回归测试
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
@pytest.mark.parametrize(
    ("h", "m", "s"),
    [
        (11, 30, 0), (11, 31, 20), (11, 45, 10), (12, 30, 0), (12, 59, 59),
        (13, 0, 0), (13, 1, 15), (13, 2, 59),
    ],
    ids=["11:30", "11:31", "11:45", "12:30", "12:59", "13:00", "13:01", "13:02"],
)
def test_precheck_1a_lunch_window_all_1130_never_full_burst(make_env, kind, h, m, s):
    """11:30..13:02 午休及刚开盘, 全员尾根 11:30: lagging_n==0, 保持 increment 且 0 burst。"""
    env = make_env(kind)
    am = [x for x in _session_grid(False) if x <= datetime(2026, 12, 4, 11, 30)]
    env.seed(_bars(POOL20, am), convention="bar_end")
    env.clock.set(h, m, s)
    env.svc._run_round()
    assert env.svc.status()["last_mode"] == "increment"
    assert env.server.batch_calls == []
    if env.custom is not None:
        assert env.custom.batch_requests == []


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
def test_precheck_1b_second_offset_wall_lag_over_3_but_fresh_cutoff_stays_increment(make_env, kind):
    """10:05:30 墙钟差 3.5min > 3, 但尾根 10:02:00 未早于 _fresh_after()=10:02:00 → increment 0 burst。"""
    env = make_env(kind)
    bars = [x for x in _session_grid(False) if x <= datetime(2026, 12, 4, 10, 2)]
    env.seed(_bars(POOL20, bars), convention="bar_end")
    env.clock.set(10, 5, 30)
    env.svc._run_round()
    assert env.svc.status()["last_mode"] == "increment"
    assert env.server.batch_calls == []
    if env.custom is not None:
        assert env.custom.batch_requests == []


def test_precheck_2_concurrent_round_selects_mode_inside_lock_no_duplicate_full(make_env, monkeypatch):
    """线程1持锁冷启动 full 写盘期间, 线程2并发 _run_round: 等锁释放后基于最新盘面选 increment 而非再 full。"""
    env = make_env("tickflow", start_h=10, start_m=1)
    entered_first_full = threading.Event()
    release_first_full = threading.Event()
    client_holder = env.server.client()
    real_batch = client_holder.klines.intraday_batch
    state = {"calls": 0}

    def gated_batch(symbols, count=300, **kw):
        state["calls"] += 1
        if state["calls"] == 1:
            entered_first_full.set()
            release_first_full.wait(timeout=10.0)
        return real_batch(symbols, count=count, **kw)

    client_holder.klines.intraday_batch = gated_batch
    monkeypatch.setattr(kline_sync, "get_client", lambda: client_holder)
    errors: list[BaseException] = []

    def run_bg():
        try:
            env.svc._run_round()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t1 = threading.Thread(target=run_bg)
    t1.start()
    assert entered_first_full.wait(timeout=5.0), "线程1未进入首个全量 burst"
    t2 = threading.Thread(target=run_bg)
    t2.start()
    # 线程2在 _round_lock 外不得开始第二次 burst (选模式在锁内)
    time.sleep(0.05)
    assert state["calls"] == 1
    release_first_full.set()
    t1.join(timeout=10.0)
    t2.join(timeout=10.0)
    assert not t1.is_alive() and not t2.is_alive()
    assert errors == []
    # 全程只有 1 次全量 burst (线程1冷启动), 线程2拿到锁后读到新鲜分区选 increment (1 次 universe 请求)
    assert state["calls"] == 1, f"并发重复触发全量 burst: {state['calls']} 次"
    assert len(env.server.universe_calls) == 1
    assert env.svc.status()["last_mode"] == "increment"
    for s in POOL20:
        assert max(env.times_of(s)) == datetime(2026, 12, 4, 10, 1)
    df = env.read_df()
    assert df.height == df.select(["symbol", "datetime"]).unique().height


def test_precheck_3a_failed_batch_extra_req_zero_not_blacklisted_and_retries(make_env):
    """整批异常 extra_req==0: 不误登记 _verified_missing/_verified_leading, 过 60s 节流后重试成功补齐。"""
    env = make_env("custom")
    b_cut = datetime(2026, 12, 4, 9, 40)
    others = [s for s in POOL20 if s != B]
    seed = pl.concat([
        env.server.full_df(others, up_to=datetime(2026, 12, 4, 10, 1)),
        env.server.full_df([B], up_to=b_cut),
    ])
    env.seed(seed, convention="bar_end")
    env.server.omit_in_latest = {B}

    real_batch = env.custom.get_intraday_batch
    fail_switch = {"fail": True}
    attempts: list[list[str]] = []

    def flaky_batch(symbols):
        attempts.append(list(symbols))
        if fail_switch["fail"]:
            raise RuntimeError("simulated batch HTTP 502")
        return real_batch(symbols)

    env.custom.get_intraday_batch = flaky_batch
    env.run_at(10, 1)  # 首轮 B 09:40 滞后尝试定向补拉 → 异常被边界包装捕获返回 (空, 0)
    assert attempts == [[B]]
    assert B not in env.svc._verified_missing
    assert B not in env.svc._verified_leading
    assert max(env.times_of(B)) == b_cut
    assert env.svc.status()["coverage_gaps"] > 0

    env.clock.set(10, 1, 6)
    env.svc._run_round()
    assert attempts == [[B]]  # 6s 后仍被 60s 节流拦截
    fail_switch["fail"] = False
    env.run_at(10, 2)  # 10:02:00 距 10:01:00 恰好 60s
    assert attempts == [[B], [B]]
    env.assert_symbol_full_to(B, 10, 2)
    assert env.svc.status()["coverage_gaps"] == 0


def test_precheck_3b_partial_batch_omits_symbol_not_marked_verified_and_retries(make_env):
    """多标的批量只回 C 漏回 B: B 不登记 _verified_leading/_verified_missing, 60s 后重试补齐 B。"""
    env = make_env("custom")
    grid_to_03 = [x for x in _session_grid(False) if x <= datetime(2026, 12, 4, 10, 3)]
    others = [s for s in POOL20 if s not in (B, C)]
    seed_bc = _bars([B, C], [x for x in grid_to_03 if x >= datetime(2026, 12, 4, 10, 0)])
    seed = pl.concat([
        _bars(others, grid_to_03),
        seed_bc,
    ])
    env.seed(seed, convention="bar_end")
    env.repo._symbols = [*POOL20, C]
    env.server.symbols = [*POOL20, C]

    omit_b = {"v": True}
    real_batch = env.custom.get_intraday_batch

    def partial_batch(symbols):
        df = real_batch(symbols)
        if omit_b["v"]:
            return df.filter(pl.col("symbol") != B)
        return df

    env.custom.get_intraday_batch = partial_batch
    env.clock.set(10, 4, 0)
    env.svc._run_round()  # B/C 尾根 10:03 >= cutoff 10:01 且 lo=10:00>09:34 → 前段补拉目标 [B, C]
    assert env.custom.batch_requests[0] == [B, C]
    assert B not in env.svc._verified_leading
    assert B not in env.svc._verified_missing
    assert C in env.svc._verified_leading
    assert min(env.times_of(B)) == datetime(2026, 12, 4, 10, 0)
    assert max(env.times_of(B)) == datetime(2026, 12, 4, 10, 4)
    assert env.svc.status()["coverage_gaps"] > 0

    omit_b["v"] = False
    env.run_at(10, 5)  # 距首轮 60s 节流窗口结束, B 重试补齐
    assert len([call for call in env.custom.batch_requests if B in call]) == 2
    assert min(env.times_of(B)) == datetime(2026, 12, 4, 9, 31)


def test_precheck_3c_inc_symbols_clear_verified_missing_flag(make_env):
    """当日初始化后写入 TTL 内 _verified_missing, 下一轮增量含 C 时立即双清 _verified_missing 与 strikes。"""
    env = make_env("custom")
    # C 本地磁盘已齐至 10:05 (无前段/尾根缺口), 且增量持续返回 C: 第 2 轮 C 不会进 batch 补拉 (排除 extra_stats 清除旁路)
    seed_syms = [*POOL20, C]
    env.seed(_bars(seed_syms, _hm_minutes((9, 31), (10, 5))), convention="bar_end")
    env.server.symbols = list(seed_syms)
    # 先运行第 1 轮完成当日初始化 (_active_day == DAY), 避免初始化清空预设标记造成空转
    env.run_at(10, 5)
    assert env.svc._active_day == DAY
    future_ts = env.clock.now.timestamp() + 180.0
    env.svc._verified_missing[C] = future_ts
    env.svc._missing_empty_strikes[C] = 1
    assert C in env.svc._active_verified_missing(env.clock.now.timestamp())
    # 第 2 轮增量含 C (inc_symbols 含 C), 但 C 覆盖完整无需定向补拉 (走纯 inc_symbols 清除路径)
    env.run_at(10, 6)
    assert C not in env.svc._verified_missing
    assert C not in env.svc._missing_empty_strikes


@pytest.mark.parametrize("hole_kind", ["tail_lag", "interior_hole"], ids=["tail_lag", "interior_hole"])
def test_precheck_4_coverage_gaps_persist_during_throttle_and_clear_after_fix(make_env, hole_kind):
    """补拉失败进入 60s 节流后, 第 2 轮 (6s 后) coverage_gaps 仍 >0; 内部洞同样可见; 补齐后归 0。"""
    env = make_env("custom")
    others = [s for s in POOL20 if s != B]
    others_df = env.server.full_df(others, up_to=datetime(2026, 12, 4, 10, 6))
    if hole_kind == "tail_lag":
        b_df = env.server.full_df([B], up_to=datetime(2026, 12, 4, 9, 40))
        env.server.omit_in_latest = {B}
    else:
        all_b = env.server.full_df([B], up_to=datetime(2026, 12, 4, 10, 6))
        b_df = all_b.filter(
            (pl.col("datetime") <= datetime(2026, 12, 4, 9, 45))
            | (pl.col("datetime") >= datetime(2026, 12, 4, 9, 56))
        )
    env.seed(pl.concat([others_df, b_df]), convention="bar_end")

    fail_flag = {"v": True}
    real_batch = env.custom.get_intraday_batch

    def controlled_batch(symbols):
        if fail_flag["v"]:
            raise RuntimeError("simulated batch outage")
        return real_batch(symbols)

    env.custom.get_intraday_batch = controlled_batch
    env.run_at(10, 6)
    assert env.svc.status()["coverage_gaps"] == 1, f"首轮未消除缺口未记录 ({hole_kind})"

    env.clock.set(10, 6, 6)
    env.svc._run_round()
    assert env.svc.status()["last_mode"] == "increment"
    assert env.svc.status()["coverage_gaps"] > 0, f"节流窗口误清零 coverage_gaps ({hole_kind})"

    fail_flag["v"] = False
    env.run_at(10, 7)  # 10:07:00 距首轮 60s, 节流解除后成功补齐
    assert env.svc.status()["coverage_gaps"] == 0
    if hole_kind == "interior_hole":
        b_times = set(env.times_of(B))
        assert [x for x in _hm_minutes((9, 31), (10, 7)) if x not in b_times] == []
    else:
        env.assert_symbol_full_to(B, 10, 7)


def _seed_unknown_meta(env: _Env, *, meta_kind: str, global_stale: bool) -> None:
    end_a = datetime(2026, 12, 4, 9, 40) if global_stale else datetime(2026, 12, 4, 10, 5)
    seed = pl.concat([
        env.server.full_df([A], up_to=end_a),
        env.server.full_df([B], up_to=datetime(2026, 12, 4, 9, 40)),
    ])
    env.seed(seed)
    meta = env.part_path().parent / "minute-convention.json"
    if meta_kind == "declared_unknown":
        minute_coverage.declare_bar_convention(env.part_path(), bar_convention="unknown")
    else:
        meta.write_bytes(b"{corrupt json")


@pytest.mark.parametrize("meta_kind", ["declared_unknown", "corrupt_json"])
@pytest.mark.parametrize("global_stale", [False, True], ids=["lag_fresh", "lag_stale"])
def test_precheck_5_repair_only_custom_unknown_skips_full_batch(make_env, meta_kind, global_stale):
    """repair_only 自定义源 (无 get_intraday_latest) 面对 unknown 分区: 0 次 custom_batch, 安全跳过。"""
    env = make_env("custom")
    assert env.custom is not None
    env.custom.get_intraday_latest = None  # type: ignore[method-assign]
    _seed_unknown_meta(env, meta_kind=meta_kind, global_stale=global_stale)
    assert env.svc.repair_only() is True
    assert env.svc._bar_convention_unknown() is True
    env.svc._empty_rounds = 5

    env.run_at(10, 6)
    assert env.custom.batch_requests == [], f"repair_only 在 unknown 分区发起了批量拉取: {env.custom.batch_requests}"
    assert env.server.batch_calls == []
    assert env.svc.status()["last_requests"] == 0
    assert "unknown" in str(env.svc.status()["last_error"])

    (env.part_path().parent / "minute-convention.json").unlink(missing_ok=True)
    env.run_at(10, 7)
    assert env.custom.batch_requests


def test_precheck_3d_missing_zero_row_symbol_extra_req_zero_not_added_verified_missing(make_env):
    """本地 0 行缺失标的在 batch 异常 (extra_req==0) 时不入 _verified_missing, 60s 后能重试补齐。"""
    env = make_env("custom")
    # X 在 instruments 确认池, 但本地磁盘 0 行、增量也不返回 → 落入 missing_all 定向核实路径
    env.seed(env.server.full_df(POOL20, up_to=datetime(2026, 12, 4, 10, 5)), convention="bar_end")
    env.repo._symbols = [*POOL20, C]
    env.server.omit_in_latest = {C}

    attempts: list[list[str]] = []
    fail_switch = {"v": True}
    real_batch = env.custom.get_intraday_batch

    def flaky_batch(symbols):
        attempts.append(list(symbols))
        if fail_switch["v"]:
            raise RuntimeError("simulated outage for zero-row stock")
        return real_batch(symbols)

    env.custom.get_intraday_batch = flaky_batch
    env.run_at(10, 6)
    assert attempts == [[C]]  # 只对缺失股定向请求
    assert C not in env.svc._verified_missing
    assert C not in env.svc._missing_empty_strikes  # extra_req==0 (请求未成功) 不累计 strike
    assert env.times_of(C) == []  # 本轮失败未落盘任何行

    fail_switch["v"] = False
    env.run_at(10, 7)  # 距首轮 60s: 若被误拉黑则永不再重试, 此处应成功补齐
    assert attempts == [[C], [C]]
    assert len(env.times_of(C)) >= 30
    assert min(env.times_of(C)) == datetime(2026, 12, 4, 9, 31)


# ---------------------------------------------------------------------------
# Grok R1 2 P1 + 3 P3 清零回归测试 (PR #356 R2)
# ---------------------------------------------------------------------------


def _monday_bar_df(symbols: list[str], day: date, upto_hm: tuple[int, int],
                   first_trade_hm: tuple[int, int] = (9, 31), limit: int | None = None) -> pl.DataFrame:
    start = datetime(day.year, day.month, day.day, first_trade_hm[0], first_trade_hm[1])
    end = datetime(day.year, day.month, day.day, upto_hm[0], upto_hm[1])
    moments = []
    cur = start
    while cur <= end:
        moments.append(cur)
        cur += timedelta(minutes=1)
    if limit is not None:
        moments = moments[-limit:]
    return _bars(symbols, moments)


@pytest.mark.parametrize("case", ["late4", "halt18"], ids=["4of20_late_to_0934", "18of20_suspended"])
def test_r2_p1_1_cross_day_resident_matches_fresh_service(make_env, monkeypatch, case):
    """常驻服务不重启跨交易日: 仅周一首轮 full, 后续全 increment, 与全新实例化对照服务完全一致。"""
    env_res = make_env("tickflow", start_h=10, start_m=5)
    # 周五盘中先跑 2 轮, 使常驻 svc 内存中确实留有 20 只前一日活跃股
    env_res.run_at(10, 5)
    env_res.run_at(10, 6)
    assert env_res.svc._active_day == DAY
    assert len(env_res.svc._active_symbols) == 20

    monday = date(2026, 12, 7)  # 周一
    assert monday.weekday() == 0
    schedule = [(9, 31, 0), (9, 31, 6), (9, 32, 0), (9, 33, 0), (9, 34, 0)]
    late_syms = set(POOL20[:4])

    def make_monday_fake(counter: dict):
        def _moments_for(s: str, hm: tuple[int, int]) -> list[datetime]:
            first = (9, 34) if (case == "late4" and s in late_syms) else (9, 31)
            if hm < first:
                return []
            return _monday_bar_df([s], monday, hm, first_trade_hm=first)["datetime"].to_list()

        def fake_inc(*a, **k):
            counter["inc"] += 1
            now_naive = env_clock_holder[0].now.replace(tzinfo=None)
            hm = (now_naive.hour, now_naive.minute)
            frames = []
            for s in POOL20:
                if case == "halt18" and s not in POOL20[:2]:
                    continue  # 18 只全天停牌无成交
                ms = _moments_for(s, hm)
                if ms:
                    frames.append(_bars([s], ms[-3:]))
            df = pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()
            return df, 1

        def fake_burst(symbols, capset, **k):
            counter["burst_syms"].append(list(symbols))
            now_naive = env_clock_holder[0].now.replace(tzinfo=None)
            hm = (now_naive.hour, now_naive.minute)
            frames = []
            for s in symbols:
                if case == "halt18" and s not in POOL20[:2]:
                    continue
                ms = _monday_bar_df(
                    [s], monday, hm,
                    first_trade_hm=((9, 34) if (case == "late4" and s in late_syms) else (9, 31)),
                )
                if not ms.is_empty():
                    frames.append(ms)
            return (pl.concat(frames, how="diagonal_relaxed") if frames else pl.DataFrame()), max(1, len(symbols) // 200)

        return fake_inc, fake_burst

    # 1) 常驻不重启服务跨日跑到周一
    env_clock_holder = [env_res.clock]
    c_res = {"inc": 0, "burst_syms": []}
    fi, fb = make_monday_fake(c_res)
    monkeypatch.setattr(kline_sync, "fetch_intraday_universe_increment", fi)
    monkeypatch.setattr(kline_sync, "fetch_intraday_full_market_burst", fb)
    res_modes = []
    for h, m, s in schedule:
        env_res.clock.now = datetime(monday.year, monday.month, monday.day, h, m, s, tzinfo=CN_TZ)
        env_res.svc._run_round()
        res_modes.append(env_res.svc.status()["last_mode"])
    def monday_bars_of(env, sym):
        part = env.data_dir / "kline_minute" / f"date={monday.isoformat()}" / "part.parquet"
        if not part.exists():
            return []
        df = pl.read_parquet(part)
        return sorted(df.filter(pl.col("symbol") == sym)["datetime"].to_list())

    res_final = {sym: monday_bars_of(env_res, sym) for sym in POOL20 if monday_bars_of(env_res, sym)}

    # 2) 全新实例化对照服务直接在周一跑同一时刻表 (独立 tmp 目录)
    env_ref = make_env("tickflow", start_h=9, start_m=31)
    env_clock_holder[0] = env_ref.clock
    c_ref = {"inc": 0, "burst_syms": []}
    fi2, fb2 = make_monday_fake(c_ref)
    monkeypatch.setattr(kline_sync, "fetch_intraday_universe_increment", fi2)
    monkeypatch.setattr(kline_sync, "fetch_intraday_full_market_burst", fb2)
    ref_modes = []
    for h, m, s in schedule:
        env_ref.clock.now = datetime(monday.year, monday.month, monday.day, h, m, s, tzinfo=CN_TZ)
        env_ref.svc._run_round()
        ref_modes.append(env_ref.svc.status()["last_mode"])
    ref_final = {sym: monday_bars_of(env_ref, sym) for sym in POOL20 if monday_bars_of(env_ref, sym)}

    assert res_modes[0] == "full"
    assert res_modes[1:] == ["increment"] * 4, f"跨日后续轮次未全走增量: {res_modes}"
    assert res_modes == ref_modes
    assert res_final == ref_final
    # 后续无任何额外全量 burst 请求
    assert len(c_res["burst_syms"]) == 1 and set(c_res["burst_syms"][0]) == set(POOL20)
    if case == "late4":
        assert min(res_final[POOL20[0]]) == datetime(2026, 12, 7, 9, 34)
    else:
        assert set(res_final) == set(POOL20[:2])


def _patch_tickflow_catchup_partial(client, fail_symbols: set[str], fail_state: dict):
    """包装真实 _Klines.intraday_batch: 含 fail_symbols 中标的且开关打开时抛错 (burst 内重试仍失败)。"""
    real = client.klines.intraday_batch

    def wrapped(symbols, count=300, **kw):
        syms = list(symbols)
        fail_state.setdefault("attempts", []).append(list(syms))
        if fail_state.get("fail_on", set()) & set(syms):
            raise RuntimeError("simulated tickflow chunk failure")
        return real(symbols, count=count, **kw)

    client.klines.intraday_batch = wrapped
    return wrapped


def test_r2_p1_2a_tickflow_whole_batch_failure_extra_req_gt0_no_permanent_blacklist(make_env, monkeypatch):
    """真实 fetch_intraday_full_market_burst 整批失败 (返回非零请求数) → C 不入 _verified_missing, 恢复后补齐。"""
    env = make_env("tickflow", start_h=10, start_m=2)
    # C 本地 0 行且增量漏报; 其余 20 只本地已齐至 10:02
    env.seed(env.server.full_df(POOL20, up_to=datetime(2026, 12, 4, 10, 2)), convention="bar_end")
    env.repo._symbols = [*POOL20, C]
    env.server.omit_in_universe = {C}

    client = env.server.client()
    fs = {"fail_on": {C}, "attempts": []}
    _patch_tickflow_catchup_partial(client, {C}, fs)
    monkeypatch.setattr(kline_sync, "get_client", lambda: client)

    # 首轮 10:03:00: C 唯一零行缺失股被定向补拉, 真实 burst 首拉+重试均抛错, 返回空 df 但 requests=2 (>0)
    env.run_at(10, 3)
    assert C not in env.svc._verified_missing, "首轮 burst 失败不应直接写入 _verified_missing"
    assert env.svc._missing_empty_strikes.get(C) == 1  # extra_req>0 首轮仅记 strike=1
    assert env.svc.status()["coverage_gaps"] >= 1
    assert len([a for a in fs["attempts"] if a == [C]]) == 2  # 真实 burst 单次重试发生 (2 次尝试)

    # 6s 节流窗口内即便源已恢复也不重打, 但缺口仍保留
    fs["fail_on"] = set()
    env.clock.set(10, 3, 6)
    env.svc._run_round()
    assert env.svc.status()["coverage_gaps"] >= 1

    # 60s 节流过后源恢复 → 自动重试并补齐 C 全天 bar, coverage_gaps 归 0
    env.run_at(10, 4)
    assert env.times_of(C)
    assert min(env.times_of(C)) == datetime(2026, 12, 4, 9, 31)
    assert max(env.times_of(C)) == datetime(2026, 12, 4, 10, 4)
    assert env.svc.status()["coverage_gaps"] == 0


def test_r2_p1_2b_tickflow_partial_chunk_failure_two_strike_ttl_and_recheck(make_env, monkeypatch):
    """部分分块失败 (D 成 C 败且 extra_today 非空): 首空返只记 strike, 连续 2 次入 180s TTL, 到期自动补齐。"""
    d_sym = "300751.SZ"
    env = make_env("tickflow", start_h=9, start_m=50, batch_size=1)
    # 其余 20 只健康到 09:50; C 与 D 本地均 0 行且增量漏报
    env.seed(env.server.full_df(POOL20, up_to=datetime(2026, 12, 4, 9, 50)), convention="bar_end")
    env.repo._symbols = [*POOL20, C, d_sym]
    env.server.omit_in_universe = {C, d_sym}

    client = env.server.client()
    real_batch_call = client.klines.intraday_batch
    state = {"fail_c": True, "trunc_d": True, "c_attempts": 0}

    def controlled_batch(symbols, count=300, **kw):
        syms = list(symbols)
        if syms == [C]:
            state["c_attempts"] += 1
            if state["fail_c"]:
                raise RuntimeError("simulated C chunk failure")
        df = real_batch_call(symbols, count=count, **kw)
        if state["trunc_d"] and syms == [d_sym] and df and d_sym in df:
            # D 所在分块成功但只返回截至 09:40 的数据 (模拟 D 09:40 后停牌): 截断列式 dict
            keep = [
                i for i, ts in enumerate(df[d_sym]["timestamp"])
                if datetime.fromtimestamp(ts / 1000, tz=CN_TZ).replace(tzinfo=None) <= datetime(2026, 12, 4, 9, 40)
            ]
            return {d_sym: {k: [vals[i] for i in keep] for k, vals in df[d_sym].items()}}
        return df

    client.klines.intraday_batch = controlled_batch
    monkeypatch.setattr(kline_sync, "get_client", lambda: client)

    # ① 第 1 次部分返回 (10:00 前: 用 09:50:00): D 分块成功返回 09:31..09:40 (extra_today 非空), C 分块抛错
    env.run_at(9, 50)
    assert state["c_attempts"] == 2  # burst 首拉 + 单次重试
    assert env.svc._missing_empty_strikes.get(C) == 1
    assert C not in env.svc._verified_missing
    assert C in env.svc._coverage_gaps and env.svc.status()["coverage_gaps"] >= 1

    # ② 60s 后第 2 次部分返回 (09:51:00): D 尾根 09:40 仍滞后仍在 targets 且成功返回, C 再次失败 → strike 2 入 TTL
    env.run_at(9, 51)
    assert C in env.svc._verified_missing
    assert abs(env.svc._verified_missing[C] - (env.clock.now.timestamp() + 180.0)) < 1e-6
    assert d_sym not in env.svc._verified_missing and d_sym not in env.svc._missing_empty_strikes

    # ③ 源在 09:53 (TTL 09:54 内) 已恢复 → TTL 内不重复探测 C
    state["fail_c"] = False
    state["trunc_d"] = False
    attempts_before = state["c_attempts"]
    env.run_at(9, 53)
    assert state["c_attempts"] == attempts_before

    # ④ 09:56 已过 180s TTL → 自动重试补齐 C, 最终 coverage_gaps 归 0
    env.run_at(9, 56)
    assert C not in env.svc._verified_missing
    assert min(env.times_of(C)) == datetime(2026, 12, 4, 9, 31)
    assert max(env.times_of(C)) == datetime(2026, 12, 4, 9, 56)
    assert env.svc.status()["coverage_gaps"] == 0


def test_r2_p1_2b_single_partial_omit_then_60s_retry_recovers(make_env, monkeypatch):
    """单次部分漏回 (strike=1) 不拉黑: 60s 后第二次源恢复直接补齐, 无需等 TTL。"""
    d_sym = "300751.SZ"
    env = make_env("tickflow", start_h=10, start_m=2, batch_size=1)
    env.seed(env.server.full_df(POOL20, up_to=datetime(2026, 12, 4, 10, 2)), convention="bar_end")
    env.repo._symbols = [*POOL20, C, d_sym]
    env.server.omit_in_universe = {C, d_sym}

    client = env.server.client()
    fs = {"fail_on": {C}, "attempts": []}
    _patch_tickflow_catchup_partial(client, {C}, fs)
    monkeypatch.setattr(kline_sync, "get_client", lambda: client)

    env.run_at(10, 3)  # D 成 C 败: C strike=1
    assert env.svc._missing_empty_strikes.get(C) == 1 and C not in env.svc._verified_missing
    assert C in env.svc._coverage_gaps
    fs["fail_on"] = set()
    env.run_at(10, 4)  # 60s 后第二次直接成功
    assert C not in env.svc._missing_empty_strikes and C not in env.svc._verified_missing
    assert min(env.times_of(C)) == datetime(2026, 12, 4, 9, 31)
    assert max(env.times_of(C)) == datetime(2026, 12, 4, 10, 4)
    assert env.svc.status()["coverage_gaps"] == 0


@pytest.mark.parametrize(
    ("lag_n", "expected_mode"),
    [(1, "increment"), (2, "full"), (3, "full")],
    ids=["1of20_5pct_increment", "2of20_10pct_full", "3of20_15pct_full"],
)
def test_r2_p3_1_exact_10_percent_boundary(make_env, lag_n, expected_mode):
    """20 标的池 1 只滞后 (5%) increment, 恰好 2 只 (10%) 与 3 只 (15%) full。"""
    env = make_env("tickflow", start_h=10, start_m=5)
    lag_syms = POOL20[:lag_n]
    ok_syms = POOL20[lag_n:]
    seed = pl.concat([
        env.server.full_df(ok_syms, up_to=datetime(2026, 12, 4, 10, 5)),
        env.server.full_df(lag_syms, up_to=datetime(2026, 12, 4, 9, 40)),
    ])
    env.seed(seed, convention="bar_end")
    env.run_at(10, 6)
    assert env.svc.status()["last_mode"] == expected_mode


@pytest.mark.parametrize("kind", ["tickflow", "custom"])
@pytest.mark.parametrize("bar_start", [False, True], ids=["bar_end", "bar_start"])
def test_r2_p3_2_after_close_anchor_increment_zero_burst_zero_gaps(make_env, kind, bar_start):
    """15:04 与 15:10 手动刷新完整收盘分区 (bar_end 至 15:00 / bar_start 至 14:59): increment 0 burst 0 缺口。"""
    end_h, end_m = (14, 59) if bar_start else (15, 0)
    grid = [x for x in _session_grid(bar_start=bar_start) if x <= datetime(2026, 12, 4, end_h, end_m)]
    env = make_env(kind, start_h=15, start_m=4, bar_start=bar_start)
    env.seed(_bars(POOL20, grid), convention="bar_start" if bar_start else "bar_end")
    for h, m in ((15, 4), (15, 10)):
        env.run_at(h, m)
        assert env.svc.status()["last_mode"] == "increment"
        assert env.server.batch_calls == []
        if env.custom is not None:
            assert env.custom.batch_requests == []
        assert env.svc.status()["coverage_gaps"] == 0


@pytest.mark.parametrize("bar_start", [False, True], ids=["bar_end", "bar_start"])
def test_r2_p3_2_after_close_still_catches_real_1430_lagging_stock(make_env, bar_start):
    """15:10 下 B 真实停在 14:30 仍被判滞后并定向补齐至收盘 (14:57 锚定不误伤正常收盘股)。"""
    end_h, end_m = (14, 59) if bar_start else (15, 0)
    full_grid = [x for x in _session_grid(bar_start=bar_start) if x <= datetime(2026, 12, 4, end_h, end_m)]
    b_grid = [x for x in full_grid if x <= datetime(2026, 12, 4, 14, 30)]
    others = [s for s in POOL20 if s != B]
    env = make_env("tickflow", start_h=15, start_m=10, bar_start=bar_start)
    env.seed(pl.concat([_bars(others, full_grid), _bars([B], b_grid)]), convention="bar_start" if bar_start else "bar_end")
    env.server.omit_in_universe = {B}

    env.run_at(15, 10)
    assert env.svc.status()["last_mode"] == "increment"
    assert env.server.batch_calls == [[B]]
    got = set(env.times_of(B))
    assert [x for x in full_grid if x not in got] == []
    assert max(env.times_of(B)) == datetime(2026, 12, 4, end_h, end_m)
    assert env.svc.status()["coverage_gaps"] == 0


# ---------------------------------------------------------------------------
# Grok R2 最后 2 项 P3 清零回归测试 (PR #356 R3) 与新增 `_state`/`_record_active` 覆盖
# ---------------------------------------------------------------------------


def _suspended_env(monkeysession_env, monkeypatch, sus: list[str], with_companion: bool = False):
    """构造健康 20 只增量股 + 本地 0 行停牌股 (可被增量漏报) 的离线环境, 返回 batch 记录器列表。"""
    env = monkeysession_env("custom", start_h=10, start_m=0)
    healthy = [s for s in POOL20 if s not in sus]
    env.seed(env.server.full_df(healthy, up_to=datetime(2026, 12, 4, 10, 0)), convention="bar_end")
    # 额外加一只持续尾根滞后的伴随股 (用于对照验证额外非空返回时缺口口径一致)
    comp = "300752.SZ"
    extra_syms = list(sus) + ([comp] if with_companion else [])
    env.repo._symbols = healthy + extra_syms
    env.server.symbols = healthy  # 健康股增量正常返回, 停牌股与伴随股增量均漏报

    calls: list[tuple[float, list[str]]] = []
    t0 = env.clock.now
    def fake_batch(symbols):
        syms = list(symbols)
        calls.append(((env.clock.now - t0).total_seconds(), syms))
        if with_companion and comp in syms:
            # 伴随股所在批量返回它 09:31..09:40 的非空数据, 其余停牌股仍未返回
            return _bars([comp], _hm_minutes((9, 31), (9, 40)))
        return pl.DataFrame()

    env.custom.get_intraday_batch = fake_batch
    return env, calls


@pytest.mark.parametrize("n_sus", [1, 2], ids=["1_suspended", "2_suspended"])
def test_r3_p3_1_one_hour_pure_empty_suspended_backoff_schedule(make_env, monkeypatch, n_sus):
    """纯整批空返停牌股 1 小时 600 轮: 仅 5 次定向请求 (0/60/240/840/2640s), 首轮有缺口, 退避期口径一致。"""
    sus = [C, "300751.SZ"][:n_sus]
    env, calls = _suspended_env(make_env, monkeypatch, sus, with_companion=False)
    t0 = env.clock.now

    first_round_gaps = None
    first_round_unverified = None
    after_second_gaps = []

    for step in range(600):
        env.clock.now = t0 + timedelta(seconds=6 * step)
        env.svc._run_round()
        if step == 0:
            first_round_gaps = env.svc.status()["coverage_gaps"]
            first_round_unverified = [s not in env.svc._verified_missing for s in sus]
        elif step >= 10:  # 从 t=60s 第 2 次空返后全部处于阶梯 TTL 退避期
            after_second_gaps.append(env.svc.status()["coverage_gaps"])

    assert first_round_unverified == [True] * n_sus  # 首轮零拉黑
    assert first_round_gaps == n_sus  # 首轮如实报告缺口
    assert len(calls) == 5, f"1 小时请求次数非 5: {calls}"
    assert [int(t) for t, _ in calls] == [0, 60, 240, 840, 2640]
    assert all(sorted(syms) == sorted(sus) for _, syms in calls)
    assert all(g == 0 for g in after_second_gaps), "第 2 次空返后退避期未统一清零 coverage_gaps"
    # 600 轮后停牌股仍在有限 TTL 与计数跟踪中 (绝不永久拉黑)
    for s in sus:
        assert env.svc._verified_missing.get(s, 0.0) > env.clock.now.timestamp()
        assert env.svc._missing_empty_strikes.get(s, 0) == 5

    # 停牌股在退避期内通过增量复牌/恢复返回 → 立即双清 TTL 与 strikes
    env.server.symbols = [s for s in POOL20 if s not in sus] + list(sus)
    env.clock.now = t0 + timedelta(seconds=3600)
    env.svc._run_round()
    for s in sus:
        assert s not in env.svc._verified_missing and s not in env.svc._missing_empty_strikes


def test_r3_p3_1_suspended_gap_and_schedule_unified_with_companion(make_env, monkeypatch):
    """同一停牌股在无伴随纯空返 vs 有返回数据的伴随股两种场景下, 停牌股请求时点与缺口口径完全一致。"""
    sus = [C]
    # 顺序跑两组 (不交错跑两实例, 避免模块级 monkeypatch 单槽指针互相覆盖)
    env_a, calls_a = _suspended_env(make_env, monkeypatch, sus, with_companion=False)
    t0_a = env_a.clock.now
    c_gap_seq_a: list[bool] = []
    for step in range(600):
        env_a.clock.now = t0_a + timedelta(seconds=6 * step)
        env_a.svc._run_round()
        c_gap_seq_a.append(C in env_a.svc._coverage_gaps)

    env_b, calls_b = _suspended_env(make_env, monkeypatch, sus, with_companion=True)
    t0_b = env_b.clock.now
    c_gap_seq_b: list[bool] = []
    for step in range(600):
        env_b.clock.now = t0_b + timedelta(seconds=6 * step)
        env_b.svc._run_round()
        c_gap_seq_b.append(C in env_b.svc._coverage_gaps)

    times_c_a = [int(t) for t, syms in calls_a if C in syms]
    times_c_b = [int(t) for t, syms in calls_b if C in syms]
    assert len(times_c_a) == len(times_c_b) == 5
    assert times_c_a == [0, 60, 240, 840, 2640]
    assert times_c_b == times_c_a  # 有无返回数据的伴随股, C 的拉取时点完全一致
    assert c_gap_seq_a == c_gap_seq_b  # 600 轮停牌股 C 的缺口布尔序列逐轮完全一致


def test_r3_p3_1_recovery_at_recheck_resumes_trading_clears_backoff(make_env, monkeypatch):
    """停牌股进入退避后, 若复查轮复牌返回数据, 立即清 strikes/TTL 并补齐落盘。"""
    sus = [C]
    env, _calls = _suspended_env(make_env, monkeypatch, sus, with_companion=False)
    # 改用可切换恢复的 batch
    state = {"resumed": False}

    def switchable_batch(symbols):
        if state["resumed"]:
            return env.server.full_df(list(symbols))
        return pl.DataFrame()

    env.custom.get_intraday_batch = switchable_batch
    t0 = env.clock.now
    for sec in (0, 60, 120):  # 0s 与 60s 两次空返进入 180s TTL (至 240s)
        env.clock.now = t0 + timedelta(seconds=sec)
        env.svc._run_round()
    assert C in env.svc._verified_missing and env.svc._missing_empty_strikes.get(C) == 2

    state["resumed"] = True
    env.server.symbols = [*POOL20, C]
    env.clock.now = t0 + timedelta(seconds=240)  # 恰好 TTL 到期复查时点, C 复牌且 batch 恢复
    env.svc._run_round()
    assert C not in env.svc._verified_missing and C not in env.svc._missing_empty_strikes
    assert min(env.times_of(C)) == datetime(2026, 12, 4, 9, 31)
    assert max(env.times_of(C)) == datetime(2026, 12, 4, 10, 4)


def _fill_all_nine_states(svc) -> None:
    now = svc._active_day
    day = now if isinstance(now, date) else DAY
    t = datetime(2026, 12, 4, 9, 35)
    svc._active_symbols = {A: t}
    svc._confirmed_symbols = [A]
    svc._coverage_gaps = {A}
    svc._verified_leading = {A: t}
    svc._verified_missing = {A: 9999.0}
    svc._missing_empty_strikes = {A: 3}
    svc._catchup_throttle = {A: 888.0}
    svc._disk_pairs = (day, (1, 2, 3, 4, 5), pl.DataFrame())
    svc._disk_stats_cache = (day, (1, 2, 3, 4, 5), {A: (t, t, 1)})


def _assert_all_nine_cleared(svc) -> None:
    assert svc._active_symbols == {}
    assert svc._confirmed_symbols is None
    assert svc._coverage_gaps == set()
    assert svc._verified_leading == {}
    assert svc._verified_missing == {}
    assert svc._missing_empty_strikes == {}
    assert svc._catchup_throttle == {}
    assert svc._disk_pairs is None
    assert svc._disk_stats_cache is None


def test_r3_p3_2_set_repo_uses_reset_inside_round_lock(make_env, monkeypatch):
    """set_repo 调用 _reset_day_tracking_state、调用瞬间持有 _round_lock、结束后释放锁且 9 项清零。"""
    env = make_env("custom")
    svc = env.svc
    svc._active_day = DAY
    _fill_all_nine_states(svc)

    orig_reset = svc._reset_day_tracking_state
    seen_lock_states: list[bool] = []

    def spy_reset():
        seen_lock_states.append(svc._round_lock.locked())
        orig_reset()

    monkeypatch.setattr(svc, "_reset_day_tracking_state", spy_reset)
    new_repo = _Repo(env.data_dir, [A])
    svc.set_repo(new_repo)

    assert seen_lock_states == [True]
    assert svc._round_lock.locked() is False
    assert svc._repo is new_repo
    assert svc._active_day is None
    _assert_all_nine_cleared(svc)


def test_r3_state_writes_and_info_log_are_inside_round_lock(make_env, monkeypatch):
    """_run_round 成功结束写 _state 与 logger.info 时持有 _round_lock, 返回后释放锁。"""
    env = make_env("tickflow", start_h=10, start_m=5)
    env.seed(env.server.full_df(POOL20, up_to=datetime(2026, 12, 4, 10, 5)), convention="bar_end")

    orig_info = minute_refresh.logger.info
    lock_during_info: list[bool] = []

    def spy_info(*args, **kwargs):
        lock_during_info.append(env.svc._round_lock.locked())
        return orig_info(*args, **kwargs)

    monkeypatch.setattr(minute_refresh.logger, "info", spy_info)
    env.run_at(10, 6)
    assert lock_during_info and all(lock_during_info)
    assert env.svc._round_lock.locked() is False
    assert env.svc.status()["last_mode"] == "increment"


def test_r3_record_active_independent_cross_day_resets_all_nine(make_env, monkeypatch):
    """不经 _restore_active_from_today, 直接 _record_active 跨日也清全部 9 项前一日状态并更新活跃股。"""
    env = make_env("custom")
    svc = env.svc
    prev_day = DAY
    day2 = date(2026, 12, 7)  # 下周一
    svc._active_day = prev_day
    _fill_all_nine_states(svc)

    df_day2 = pl.DataFrame({
        "symbol": [C],
        "datetime": [datetime(2026, 12, 7, 9, 31)],
        "open": [10.0], "high": [10.1], "low": [9.9], "close": [10.05],
        "volume": [100.0], "amount": [1005.0],
    })
    svc._record_active(df_day2, day2)

    assert svc._active_day == day2
    assert set(svc._active_symbols) == {C}
    assert svc._active_symbols[C] == datetime(2026, 12, 7, 9, 31)
    assert svc._confirmed_symbols is None
    assert svc._coverage_gaps == set()
    assert svc._verified_leading == {}
    assert svc._verified_missing == {}
    assert svc._missing_empty_strikes == {}
    assert svc._catchup_throttle == {}
    assert svc._disk_pairs is None
    assert svc._disk_stats_cache is None
