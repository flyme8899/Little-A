"""Item 182 PR-C (P2-2) 分钟增量逐只补拉与盘中重启恢复离线回归测试。

许可与来源声明 (纯 MIT):
- MIT License, Copyright (c) 2026 tick-stock-panel contributors
- 参考来源: shy3130/tick-stock-panel v0.5.5 (commit 62dd454cf23f0ca7fbff6c6b45d5a7912092af70)
- 参考文件路径 (仅纯 MIT backend/ 下这三个文件, 未读取任何 packages/tivelo-* 或 PolyForm 代码):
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
    """13:01 午后刚开盘, 上午尾根 11:30 不被判尾根滞后; 13:05 仍停在 11:30 的股被识别滞后。"""
    env = make_env("tickflow")
    am = [m for m in _session_grid(False) if m <= datetime(2026, 12, 4, 11, 30)]
    env.seed(_bars(POOL20, am), convention="bar_end")
    # 基线设计保留午休后恢复首轮一次全量修复 (docstring: 幂等无害); 恢复完成后稳态增量不得误伤 11:30 尾根
    env.run_at(13, 1)
    assert env.svc.status()["last_mode"] == "full"
    env.server.batch_calls.clear()
    env.run_at(13, 2)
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
