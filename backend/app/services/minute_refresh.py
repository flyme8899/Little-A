"""盘中分钟K增量落盘服务 (全量分钟能力, 按能力路由)。

两段式拉取 (见 feat/minute-strategy 方案) + 逐只缺口定向补拉:
- 全天修复轮: 全市场日内分时批量并发脉冲一次拉当日全部分钟K — 冷启动
  (如 10 点才开服务, 补 9:30 起缺口) / 大面积覆盖滞后超阈值 / 连续空轮自愈时触发。
- 稳态增量轮: 传标的池/universe 单请求返回全市场每只最新 3 根, 靠
  _write_minute_partition 的 unique(symbol,datetime) 幂等合并滚出全天; 写盘前按逐只
  (首根/尾根/去重根数) 检测尾根滞后、内部断档与前段缺口, 仅对缺口标的做小批量全日
  窗口定向补拉并合并成单次原子写盘 (同一标的 60s 内至多一次定向尝试节流, 防停牌/限流放大)。
  PR #322 口径守卫: 分区 bar_convention 为 unknown (含口径元数据损坏 fail-closed) 时,
  不升级全市场修复脉冲也不触发全日定向补拉, 仅做正常稳态增量。

单轮合并写入当日 kline_minute 分区, 供分钟策略 (minute_filter) 读到新鲜数据。

数据源路由 (像其他能力一样可接入):
- 生效源由偏好 full_minute_data_provider 决定 (设置 → 数据源 → 全量分钟):
  TickFlow (Expert 档, intraday.batch + intraday.universe) 或声明 full_minute
  数据集的插件/自定义源。
- 自定义源契约 (docs/plugin-development.md): get_intraday_batch(symbols) 修复轮
  (未实现自动回退 get_minute 当日窗口); get_intraday_latest(count) 稳态增量
  (可选, 未实现自动降级为仅修复轮并放慢节奏至 >=60s)。
- 能力门控 Cap.INTRADAY_UNIVERSE: TickFlow 按档位探测, 自定义源声明数据集且
  被路由时由 policy._augment_custom_sources 补授 — 门控口径对两类源统一。

设计约束:
- 修复轮并发脉冲: TickFlow 路径全市场按 batch_size 分块 (5546/200 = 28 块)
  一次打出。任何 60s 滑动窗口至多一个脉冲 (28 < 48 安全 rpm); 单块失败不拖垮
  整轮, 失败块单独重试一次 (见 fetch_intraday_full_market_burst)。自定义源
  由 provider 自管批量与限速 (rpm 配置/内部并发), 服务不代限。
- 稳态轮单请求: 无脉冲并发, 间隔可低至 3s; 实际节奏 = max(间隔, 单轮完成),
  服务端响应 ~5s 时自动退化为响应节奏, 不会重叠请求。
- 固定节奏: 默认 6s 一轮 (clamp [3, 300]), 不补跑 (missed 轮次直接跳过);
  仅修复轮的自定义源下限抬到 60s (全天批量打不住 6s 节奏)。
- 仅连续竞价时段运行 (9:30-11:30 / 13:00-15:00), 午休/收盘自动暂停与恢复;
  午休后恢复因覆盖滞后会多跑一次修复轮, 幂等无害。
- 不与其他分钟能力冲突: 与 盘后分钟同步 (kline.minute.batch) / 分时监控路径
  分属不同限流池; 落盘走 _write_minute_partition 的 unique(symbol,datetime)
  合并, 与盘后同步写同一分区安全幂等。

分层: 本模块只做调度/落盘/状态; 取数全部经 kline_sync 边界层
(TickFlow: fetch_intraday_full_market_burst / fetch_intraday_universe_increment;
自定义: fetch_intraday_custom_batch / fetch_intraday_custom_latest),
保持插件化边界不泄漏。
"""
from __future__ import annotations

import contextlib
import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl

from app.market_time import cn_now, cn_today, in_continuous_session
from app.services import minute_adjust, preferences

logger = logging.getLogger(__name__)

# 轮询间隔允许范围 (秒): 稳态轮单请求无并发脉冲, 下限 3s;
# 上限 120s — universe 端点每标的只回最新 3 根, 间隔超过 3 分钟必留缺口,
# 每轮都会触发修复轮, 稳态设计失效, 故不允许配到 120s 以上。
REFRESH_INTERVAL_MIN = 3
REFRESH_INTERVAL_MAX = 120
# 等待步长 (秒): 循环小步睡眠, 便于快速停止与偏好热生效。
_LOOP_STEP_S = 2.0
# 当日覆盖滞后超过该分钟数 (≈ universe 单请求 3 根余量) → 触发全天修复轮。
_REPAIR_LAG_MINUTES = 3.0
# 连续空轮达到该次数 → 强制全天修复轮 (自愈 universe 端点持续异常)。
_EMPTY_ROUNDS_TO_REPAIR = 2
# 仅修复轮的自定义源 (无 get_intraday_latest 廉价增量): 全天批量节奏下限,
# 6s 一轮全市场拉取会把绝大多数源打爆。
_REPAIR_ONLY_MIN_INTERVAL_S = 60
# 增量轮确认范围覆盖率低于该比例 (或尾根滞后标的占比超 1-比例) → 回到全量修复;
# 低于 10% 的少量标的缺口由逐只定向补拉精确补齐, 不打全市场脉冲。
_INCREMENT_MIN_COVERAGE = 0.9
# 逐只区间缺口容忍的无成交分钟数: 冷门股个别分钟零成交常见, 超过 3 根才判内部断档。
_GAP_TOLERANCE_BARS = 3
# 同一标的两次定向补拉的最小间隔 (秒): 防停牌/源头限流时每 6s 重复打批量接口。
_CATCHUP_RETRY_INTERVAL_S = 60.0
# 零行缺失股连续 2 次确认未返回后的有限 TTL (秒): TTL 到期自动复查, 源恢复后不会永久漏补。
_MISSING_RECHECK_TTL_S = 180.0
# 开盘首根容忍最晚时间 (09:30 后 4 分钟, 兼容 bar_start=09:30 与 bar_end=09:31 口径):
# 首根晚于该时刻且未经全日定向核实 → 可能存在开盘以来前段缺口。
_LEADING_FIRST_BAR_LATEST_HM = (9, 34)

# 逐只覆盖确认与定向补拉口径参考 (纯 MIT 目录, 未读取/引用上游非 MIT 目录或任何非 MIT 代码):
# MIT License, Copyright (c) 2026 tick-stock-panel contributors
# 来源: shy3130/tick-stock-panel v0.5.5 (commit 62dd454cf23f0ca7fbff6c6b45d5a7912092af70)
# 参考文件:
#   - backend/app/services/minute_refresh.py
#   - backend/tests/test_custom_minute_increment.py
#   - backend/tests/test_custom_minute_increment_coverage.py
# 本仓实现结合本地 _write_minute_partition 原子合并落盘链路净室改写, 不引入上游 observer/
# 内存暂存缓冲或额外依赖。


def _in_continuous_session(now=None) -> bool:
    """A股连续竞价时段 (北京时间): 9:30-11:30 / 13:00-15:00, 仅工作日。"""
    return in_continuous_session(now)


def _parquet_row_count(path: Path) -> int | None:
    try:
        import pyarrow.parquet as pq

        return int(pq.read_metadata(path).num_rows)
    except Exception:  # noqa: BLE001 — 行数仅作 sidecar 元数据
        return None


@dataclass
class _RefreshState:
    """服务运行状态 (status() 的内存镜像, 循环线程内更新)。"""

    rounds: int = 0
    last_round_at: float | None = None      # epoch 秒
    last_round_ms: float | None = None      # 单轮耗时
    last_rows: int = 0                      # 上轮写入行数 (合并后)
    last_symbols: int = 0                   # 上轮覆盖标的数
    last_requests: int = 0                  # 上轮请求数 (增量恒 1, 修复=分块数+重试)
    last_mode: str | None = None            # 上轮模式: "increment" / "full"
    last_error: str | None = None
    next_round_at: float | None = None      # epoch 秒
    extra: dict[str, Any] = field(default_factory=dict)


class MinuteRefreshService:
    """盘中分钟增量刷新: 单实例挂 app.state.minute_refresh, 后台守护线程。"""

    def __init__(self, repo) -> None:
        self._repo = repo
        self._app_state: Any | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._state = _RefreshState()
        self._round_lock = threading.Lock()  # 同时只允许一轮 (手动触发与定时轮互斥)
        self._empty_rounds = 0               # 连续空轮计数 (escalate 到全天修复)
        # 当日出现过分钟数据的活跃标的 → 最新分钟时间 (本会话观测 ∪ 当日分区, 重启可恢复)
        self._active_symbols: dict[str, datetime] = {}
        self._active_day: date | None = None
        self._confirmed_symbols: list[str] | None = None  # 全量修复确认/维表恢复的确认范围
        self._coverage_gaps: set[str] = set()  # 上轮补拉后仍未消除覆盖缺口的标的
        self._verified_leading: dict[str, datetime] = {}  # 已全日核实过的前段缺口 (标的 → 核实后首根时间)
        self._verified_missing: dict[str, float] = {}  # 标的 → 零行核实有效期截止 epoch 秒 (有限 TTL)
        self._missing_empty_strikes: dict[str, int] = {}  # 零行连续空确认计数 (防单块偶发失败误标)
        self._catchup_throttle: dict[str, float] = {}  # 标的 → 上次定向补拉尝试的北京时间 epoch 秒
        self._disk_pairs: tuple[date, tuple[int, int, int, int, int], pl.DataFrame] | None = None
        self._disk_stats_cache: tuple[date, tuple[int, int, int, int, int], dict[str, tuple[datetime, datetime, int]]] | None = None

    # ------------------------------------------------------------------
    # 生命周期
    # ------------------------------------------------------------------

    def set_repo(self, repo) -> None:
        self._repo = repo
        self._active_symbols = {}
        self._active_day = None
        self._confirmed_symbols = None
        self._coverage_gaps = set()
        self._verified_leading = {}
        self._verified_missing = {}
        self._missing_empty_strikes = {}
        self._catchup_throttle = {}
        self._disk_pairs = None
        self._disk_stats_cache = None

    def set_app_state(self, app_state: Any) -> None:
        self._app_state = app_state

    def start(self) -> bool:
        """启动后台线程 (幂等)。开关/时段/能力判断都在循环内每轮做, 热生效。"""
        if self._thread is not None and self._thread.is_alive():
            return True
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._loop, name="minute-refresh", daemon=True,
        )
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop.set()

    # ------------------------------------------------------------------
    # 门控
    # ------------------------------------------------------------------

    def capability_ok(self) -> bool:
        """Cap.INTRADAY_UNIVERSE (全量分钟) 存在。能力探测结果缓存在 app.state。

        门控挂在稳态增量的主能力上; TickFlow 路径全天修复轮用的 intraday.batch
        与其同属 Expert 档 (tiers.yaml), 两者必然同时持有。自定义源声明
        full_minute 数据集且被路由时, 由 policy._augment_custom_sources 补授
        同一能力键 — 门控口径对两类源统一。
        """
        capset = getattr(self._app_state, "capabilities", None) if self._app_state else None
        if capset is None:
            return False
        try:
            from app.tickflow.capabilities import Cap

            return capset.has(Cap.INTRADAY_UNIVERSE)
        except Exception:  # noqa: BLE001 — 能力探测异常按不具备能力处理
            return False

    def active_provider(self) -> str:
        """全量分钟生效源名 ("tickflow" 或自定义源名, 偏好 full_minute_data_provider)。"""
        try:
            return preferences.get_full_minute_data_provider()
        except Exception:  # noqa: BLE001 — 偏好文件异常按 TickFlow 处理
            return "tickflow"

    def _resolve_custom(self) -> tuple[object | None, str]:
        """解析自定义源。返回 (provider_or_None, effective_name):

        - 偏好 tickflow / 源未声明 full_minute 数据集 / 解析异常 → (None, "tickflow")
          (与 minute 数据集同纪律: 静默降级 TickFlow, 能力门控决定能否真正运行)
        - 成功 → (provider, name)
        """
        from app.services import kline_sync

        name = self.active_provider()
        if name == "tickflow":
            return (None, "tickflow")
        provider, use_tickflow, err = kline_sync._resolve_full_minute_provider(name)
        if use_tickflow:
            if err is not None:
                logger.warning(
                    "full_minute provider %s 解析失败, 本轮降级 TickFlow: %s", name, err,
                )
            return (None, "tickflow")
        return (provider, name)

    def _custom_supports_increment(self, provider: object) -> bool:
        """自定义源是否实现 get_intraday_latest (稳态增量); 否则仅修复轮。"""
        return callable(getattr(provider, "get_intraday_latest", None))

    def repair_only(self) -> bool:
        """当前生效源只能全天修复轮 (无廉价增量端点) — 节奏下限抬到 60s。"""
        provider, _name = self._resolve_custom()
        return provider is not None and not self._custom_supports_increment(provider)

    def _effective_interval(self) -> int:
        """本轮间隔: 偏好值; 仅修复轮的自定义源下限 60s (全天批量打不住 6s 节奏)。"""
        interval = preferences.get_minute_refresh_interval()
        if self.repair_only():
            return max(interval, _REPAIR_ONLY_MIN_INTERVAL_S)
        return interval

    def _gate_reason(self) -> str | None:
        """返回本轮不执行的原因 (None = 放行)。"""
        if not preferences.get_minute_refresh_enabled():
            return "disabled"
        if not self.capability_ok():
            return "capability"
        if not _in_continuous_session():
            return "outside_trading_hours"
        # 节假日 (工作日但休市): 周几门控覆盖不到, 由交易日探针剔除。
        # 未知 (None) 维持现状 — 空轮升级机制兜底 (探针失灵时的第二道防线)。
        from app.services import trading_day

        if trading_day.is_trading_day() is False:
            return "holiday"
        return None

    # ------------------------------------------------------------------
    # 主循环
    # ------------------------------------------------------------------

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                reason = self._gate_reason()
                if reason is None:
                    interval = self._effective_interval()
                    started = time.time()
                    self._run_round()
                    # 固定节奏: 下一轮 = max(本轮起点+间隔, 本轮完成), 不补跑
                    finish = time.time()
                    self._state.next_round_at = max(started + interval, finish)
                    # 等到下一轮 (小步睡眠保持可停/偏好热切换)
                    while not self._stop.is_set():
                        now = time.time()
                        gate = self._gate_reason()
                        if gate is not None:
                            self._state.next_round_at = None
                            break  # 门控关闭 → 回外层等待重评估
                        if now >= self._state.next_round_at:
                            break
                        self._stop.wait(min(_LOOP_STEP_S, max(0.0, self._state.next_round_at - now)))
                    continue
            except Exception as e:  # noqa: BLE001 — 单轮异常不终止后台循环
                self._state.last_error = f"round failed: {e}"
                logger.warning("全量分钟轮次异常: %s", e)
            self._stop.wait(_LOOP_STEP_S)

    # ------------------------------------------------------------------
    # 单轮
    # ------------------------------------------------------------------

    def _today_part_path(self) -> Path:
        return (
            Path(self._repo.store.data_dir)
            / "kline_minute"
            / f"date={cn_today().isoformat()}"
            / "part.parquet"
        )

    @staticmethod
    def _part_fingerprint(part: Path) -> tuple[int, int, int, int, int] | None:
        """五元文件指纹 (含 st_dev/st_ino/st_ctime_ns), 防 Linux 同尺寸同 tick 原子替换漏检。"""
        try:
            st = part.stat()
            return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)
        except OSError:
            return None

    def _bar_convention_unknown(self) -> bool:
        """PR #322 口径守卫: 显式声明 unknown 或口径元数据损坏 (fail-closed unknown)。"""
        try:
            from app.services import minute_coverage

            declared, _auction = minute_coverage.declared_convention_for_frame(self._today_part_path())
            return declared == "unknown"
        except Exception:  # noqa: BLE001 — 口径读取异常时不放大补拉范围
            return True

    def _today_pair_frame(self) -> pl.DataFrame:
        """当日分区 (symbol, datetime) 帧, 按五元指纹缓存; 分区不存在/读取异常返回空帧。"""
        day = cn_today()
        part = self._today_part_path()
        fp = self._part_fingerprint(part)
        if fp is None:
            return pl.DataFrame()
        cached = self._disk_pairs
        if cached is not None and cached[0] == day and cached[1] == fp:
            return cached[2]
        with contextlib.suppress(Exception):
            df = pl.read_parquet(part, columns=["symbol", "datetime"]).drop_nulls()
            if "symbol" in df.columns and df.schema["symbol"] != pl.Utf8:
                df = df.with_columns(pl.col("symbol").cast(pl.Utf8))
            if self._part_fingerprint(part) == fp:
                self._disk_pairs = (day, fp, df)
            return df
        return pl.DataFrame()

    @staticmethod
    def _pair_stats(pairs: pl.DataFrame) -> dict[str, tuple[datetime, datetime, int]]:
        """逐只统计 (最早分钟, 最新分钟, 去重分钟 bar 数)。"""
        if pairs.is_empty() or "symbol" not in pairs.columns or "datetime" not in pairs.columns:
            return {}
        clean = pairs.select(["symbol", "datetime"]).drop_nulls().unique(subset=["symbol", "datetime"])
        if clean.is_empty():
            return {}
        agg = clean.group_by("symbol").agg(
            pl.col("datetime").min().alias("lo"),
            pl.col("datetime").max().alias("hi"),
            pl.len().alias("n"),
        )
        return {
            str(s): (lo, hi, int(n))
            for s, lo, hi, n in agg.iter_rows()
            if s is not None and lo is not None and hi is not None
        }

    @staticmethod
    def _trading_minutes_between(lo: datetime, hi: datetime) -> int:
        """(lo, hi] 内的连续竞价分钟刻度数 (09:31..11:30 ∪ 13:01..15:00)。

        对 bar_end (09:31 起) 与 bar_start (09:30 起) 均适用: bar_start 含 09:30 时 n-1 与刻度差一致。
        """
        if hi <= lo:
            return 0
        s = lo.hour * 60 + lo.minute
        e = hi.hour * 60 + hi.minute
        morning = max(0, min(e, 690) - max(s + 1, 571) + 1)
        afternoon = max(0, min(e, 900) - max(s + 1, 781) + 1)
        return morning + afternoon

    @staticmethod
    def _fresh_after() -> datetime:
        """新鲜尾根截止时刻: 午休锚定 11:27, 收盘后锚定 14:57, 其余为 now 整分钟 - 3 分钟。"""
        now = cn_now().replace(tzinfo=None, second=0, microsecond=0)
        close_time = now.replace(hour=15, minute=0)
        if now >= close_time:
            return close_time - timedelta(minutes=_REPAIR_LAG_MINUTES)
        lunch_start = now.replace(hour=11, minute=30)
        if lunch_start <= now < now.replace(hour=13, minute=0):
            return lunch_start - timedelta(minutes=_REPAIR_LAG_MINUTES)
        cutoff = now - timedelta(minutes=_REPAIR_LAG_MINUTES)
        if now.hour == 13 and cutoff.hour == 12:
            cutoff -= timedelta(minutes=90)
        return cutoff

    def _today_disk_stats(self) -> dict[str, tuple[datetime, datetime, int]]:
        """当日磁盘分区的逐只 (首根, 尾根, 去重根数), 按分区五元指纹缓存。"""
        day = cn_today()
        part = self._today_part_path()
        fp = self._part_fingerprint(part)
        if fp is None:
            return {}
        cached = self._disk_stats_cache
        if cached is not None and cached[0] == day and cached[1] == fp:
            return cached[2]
        stats = self._pair_stats(self._today_pair_frame())
        if self._part_fingerprint(part) == fp:
            self._disk_stats_cache = (day, fp, stats)
        return stats

    def _today_symbol_latest(self) -> dict[str, datetime]:
        """合并磁盘分区与本会话观测到的各标的最新分钟时间。"""
        latest = {s: hi for s, (_lo, hi, _n) in self._today_disk_stats().items()}
        if self._active_day == cn_today():
            for s, hi in self._active_symbols.items():
                prev = latest.get(s)
                if prev is None or hi > prev:
                    latest[s] = hi
        return latest

    def _reset_day_tracking_state(self) -> None:
        """清空仅属于当前交易日的内存跟踪状态 (换日/换仓库/跨日重置共用)。"""
        self._active_symbols = {}
        self._confirmed_symbols = None
        self._coverage_gaps = set()
        self._verified_leading = {}
        self._verified_missing = {}
        self._missing_empty_strikes = {}
        self._catchup_throttle = {}
        self._disk_pairs = None
        self._disk_stats_cache = None

    def _active_verified_missing(self, now_ts: float) -> set[str]:
        """返回当前仍在 TTL 有效期内的零行核实标的集合, 并清理已过期条目。"""
        expired = [s for s, exp in self._verified_missing.items() if exp <= now_ts]
        for s in expired:
            del self._verified_missing[s]
        return set(self._verified_missing)

    def _restore_active_from_today(self) -> None:
        """重启/换日后从当日落盘分区恢复活跃标的及各自最新时间 (停牌股无当日行, 不会混入)。"""
        day = cn_today()
        if self._active_day == day and self._active_symbols:
            return
        if self._active_day != day:
            # 换日必须连同前一日活跃股与当日磁盘统计缓存一并清空, 避免跨日继承旧活跃池触发多余全量
            self._reset_day_tracking_state()
        self._active_day = day
        disk_latest = {s: hi for s, (_lo, hi, _n) in self._today_disk_stats().items()}
        merged = dict(self._active_symbols)
        for s, hi in disk_latest.items():
            prev = merged.get(s)
            if prev is None or hi > prev:
                merged[s] = hi
        self._active_symbols = merged

    def _restore_confirmed_scope(self) -> None:
        """盘中重启后确认范围为空时, 从仓库 instruments 维表恢复确认标的池。"""
        if self._confirmed_symbols:
            return
        scope = self._universe()
        if scope:
            self._confirmed_symbols = scope

    def _record_active(self, df: pl.DataFrame, day: date) -> None:
        """用本轮响应里当日的标的最新分钟时间更新活跃池。"""
        if self._active_day != day:
            self._reset_day_tracking_state()
            self._active_day = day
        if df.is_empty() or "symbol" not in df.columns or "datetime" not in df.columns:
            return
        today = df.filter(pl.col("datetime").dt.date() == day)
        if today.is_empty():
            return
        agg = today.group_by("symbol").agg(pl.col("datetime").max())
        for s, moment in agg.iter_rows():
            if s is None or moment is None:
                continue
            key = str(s)
            prev = self._active_symbols.get(key)
            if prev is None or moment > prev:
                self._active_symbols[key] = moment

    def _today_coverage_lag_minutes(self) -> float | None:
        """当日活跃标的覆盖滞后分钟数 (逐只看, 不被更新快的股票掩盖); None = 当日无数据。

        活跃标的是当日分区出现过的股票或本会话响应出现过的股票; 从未成交的停牌股不在其中。
        任何异常按无数据处理 → 本轮走全天修复 (unknown 口径由 _select_mode 单独拦截)。
        """
        with contextlib.suppress(Exception):
            latest = self._today_symbol_latest()
            if not latest:
                return None
            now = cn_now().replace(tzinfo=None)
            # 分区 datetime 为北京墙钟 naive, cn_now 带时区 → 剥齐再比
            return max((now - m).total_seconds() / 60 for m in latest.values())
        return None

    def _lagging_active_symbols(self) -> set[str]:
        cutoff = self._fresh_after()
        return {s for s, m in self._today_symbol_latest().items() if m < cutoff}

    def _select_mode(self) -> str:
        """选轮次模式: 稳态增量 (universe 单请求) vs 全天修复 (burst 脉冲)。

        - PR #322 `bar_convention == unknown`: 禁止因覆盖滞后/空轮升级触发自动全量补拉, 保持增量。
        - 少量 (<10%) 活跃标的滞后 → 仍走稳态增量, 由 _repair_symbol_coverage 逐只定向补拉;
        - 冷启动 / 大面积 (≥10%) 覆盖滞后 / 连续空轮 → 全天修复。
        """
        if self._bar_convention_unknown():
            return "increment"
        if self._empty_rounds >= _EMPTY_ROUNDS_TO_REPAIR:
            return "full"
        lag = self._today_coverage_lag_minutes()
        if lag is None:
            return "full"
        if lag > _REPAIR_LAG_MINUTES:
            latest = self._today_symbol_latest()
            if not latest:
                # 磁盘/内存无任何可交叉核实的活跃标的 (如外部注入 lag 而本地无行) → 全量修复兜底
                return "full"
            scope_n = len(self._confirmed_symbols or ()) or len(self._active_symbols) or len(latest)
            lagging_n = len(self._lagging_active_symbols() | self._coverage_gaps)
            # 精确整数比较 <10% 走增量, >=10% 走全量 (与 docstring 口径一致, 消除浮点边界误差)
            if lagging_n == 0 or (scope_n and lagging_n * 10 < scope_n):
                return "increment"
            return "full"
        return "increment"

    def _symbol_needs_catchup(self, s: str, lo: datetime, hi: datetime, n: int) -> bool:
        """单只标的是否仍有覆盖缺口: 尾根滞后 / 内部断档 / 未经全日核实的前段缺口。"""
        if hi < self._fresh_after():
            return True
        missing_inside = max(0, self._trading_minutes_between(lo, hi) - (n - 1))
        if missing_inside > _GAP_TOLERANCE_BARS:
            return True
        lead_h, lead_m = _LEADING_FIRST_BAR_LATEST_HM
        lead_cutoff = cn_now().replace(tzinfo=None, hour=lead_h, minute=lead_m, second=0, microsecond=0)
        return lo > lead_cutoff and self._verified_leading.get(s) != lo

    def _catchup_targets_from_stats(
        self,
        stats: dict[str, tuple[datetime, datetime, int]],
        inc_symbols: set[str],
    ) -> set[str]:
        """从逐只 (首根, 尾根, 去重根数) 推导需要全日定向补拉的标的集合。"""
        targets: set[str] = {
            s for s, (lo, hi, n) in stats.items()
            if self._symbol_needs_catchup(s, lo, hi, n)
        }
        now_ts = cn_now().timestamp()
        active_missing = self._active_verified_missing(now_ts)
        # 本会话已活跃但当轮完全未报出且磁盘无当日行的标的, 一并定向补拉 (TTL 内已核实的除外)
        active_today = set(self._active_symbols) if self._active_day == cn_today() else set()
        targets.update((active_today - set(stats) - active_missing) - inc_symbols)
        # 确认范围内本地完全无当日行且增量也未返回的标的 (如重启前首轮拉取失败): 不超过 10% 整数预算时
        # 触发两段确认定向核实 (连续空返 ≥2 次才入有限 TTL 的 _verified_missing)。
        expected = set(self._confirmed_symbols or ())
        missing_all = expected - set(stats) - active_missing
        budget = max(1, len(expected) // 10) if expected else 0
        if stats and missing_all and len(missing_all) <= budget:
            targets.update(missing_all - inc_symbols)
        return targets

    def _fetch_symbol_catchup(
        self,
        targets: set[str],
        custom: object | None,
        provider_name: str,
    ) -> tuple[pl.DataFrame, int, set[str]]:
        """对目标标的调用小批量全日窗口拉取 (同一标的 60s 内至多 1 次定向尝试防限流)。"""
        from app.services import kline_sync

        now_ts = cn_now().timestamp()
        todo = [
            s for s in sorted(targets)
            if now_ts - self._catchup_throttle.get(s, float("-inf")) >= _CATCHUP_RETRY_INTERVAL_S
        ]
        if not todo:
            return pl.DataFrame(), 0, set()
        # 记录本轮尝试时刻: 即便源头失败/停牌数据未变化, 也至少间隔 60s 才重试同一标的
        for s in todo:
            self._catchup_throttle[s] = now_ts
        if custom is not None:
            extra_df, extra_req = kline_sync.fetch_intraday_custom_batch(custom, provider_name, todo)
        else:
            capset = getattr(self._app_state, "capabilities", None) if self._app_state else None
            extra_df, extra_req = kline_sync.fetch_intraday_full_market_burst(todo, capset)
        return extra_df, extra_req, set(todo)

    def _repair_symbol_coverage(
        self,
        custom: object | None,
        provider_name: str,
        df: pl.DataFrame,
    ) -> tuple[pl.DataFrame, int, set[str]]:
        """增量响应按逐只覆盖校验并合并定向补拉结果 (单次原子写盘前合并, 不制造重复 bar)。"""
        if df.is_empty() or "datetime" not in df.columns or self._bar_convention_unknown():
            return df, 0, set()
        day = cn_today()
        today_df = df.filter(pl.col("datetime").dt.date() == day)
        disk_pairs = self._today_pair_frame()
        today_pairs = today_df.select(pl.col("symbol").cast(pl.Utf8), "datetime")
        if disk_pairs.is_empty():
            pairs = today_pairs
        else:
            pairs = pl.concat(
                [disk_pairs.select("symbol", "datetime"), today_pairs],
                how="vertical_relaxed",
            )
        stats = self._pair_stats(pairs)
        inc_symbols = set(today_df["symbol"].cast(pl.Utf8).unique().to_list()) if not today_df.is_empty() else set()
        # 增量新出现的标的立即从 _verified_missing 与 strikes 双清, 恢复正常跟踪
        for s in inc_symbols:
            self._verified_missing.pop(s, None)
            self._missing_empty_strikes.pop(s, None)
        targets = self._catchup_targets_from_stats(stats, inc_symbols)
        if not targets:
            return df, 0, set()
        extra_df, extra_req, attempted = self._fetch_symbol_catchup(targets, custom, provider_name)
        extra_today = (
            extra_df.filter(pl.col("datetime").dt.date() == day)
            if not extra_df.is_empty() and "datetime" in extra_df.columns
            else pl.DataFrame()
        )
        extra_stats = self._pair_stats(extra_today)
        # 补拉返回了当日数据的标的也从两集合清除 (恢复数据即时解除历史零行标记)
        for s in extra_stats:
            self._verified_missing.pop(s, None)
            self._missing_empty_strikes.pop(s, None)
        # 整批空返回 (extra_req==0 或当日数据为空, 含 TickFlow burst 失败仍报非零请求数) 不计 strike 不标零行;
        # 仅部分返回中零行未回的标的走两段确认: 首次只记 strike 保留缺口, 连续 ≥2 次才给 180s 有限 TTL
        if extra_req > 0 and not extra_today.is_empty():
            now_ts = cn_now().timestamp()
            for s in attempted - set(stats) - set(extra_stats):
                strikes = self._missing_empty_strikes.get(s, 0) + 1
                if strikes >= 2:
                    self._verified_missing[s] = now_ts + _MISSING_RECHECK_TTL_S
                    self._missing_empty_strikes.pop(s, None)
                else:
                    self._missing_empty_strikes[s] = strikes
        if extra_today.is_empty():
            return df, extra_req, attempted
        # 已做全日补拉核实: 仅对补拉实际返回了当日数据的股票以合并后首根时间登记
        for s in attempted:
            if s not in extra_stats:
                continue
            lo_candidates = [
                x for x in (stats.get(s, (None,))[0], extra_stats.get(s, (None,))[0])
                if x is not None
            ]
            if lo_candidates:
                self._verified_leading[s] = min(lo_candidates)
        merged = pl.concat([df, extra_today], how="diagonal_relaxed")
        return merged, extra_req, attempted

    def _run_round(self) -> None:
        from app.services import kline_sync

        t0 = time.perf_counter()
        custom, provider_name = self._resolve_custom()
        with self._round_lock:
            # 恢复/选模式/执行/状态更新全程在轮次锁内原子完成, 避免并发轮基于旧盘面重复全量
            self._restore_active_from_today()
            self._restore_confirmed_scope()
            unknown_conv = self._bar_convention_unknown()
            mode = self._select_mode()
            if mode == "increment" and custom is not None and not self._custom_supports_increment(custom):
                if unknown_conv:
                    # PR #322 unknown 禁全量补拉: 无廉价增量端点的源安全跳过本轮, 绝不升级全市场 batch
                    self._state.last_requests = 0
                    self._state.last_symbols = 0
                    self._state.last_error = "skipped repair-only custom round on unknown bar convention"
                    logger.warning(
                        "全量分钟[%s] 分区 bar_convention=unknown 且自定义源仅修复轮可用, 本轮安全跳过防全量补拉",
                        cn_today(),
                    )
                    return
                # 无廉价增量端点的源: 增量轮退化为修复轮 (全天批量幂等覆盖, 数据不丢)
                mode = "full"
            mode_label = "增量" if mode == "increment" else "全天修复"
            if mode == "increment":
                # fetch 计时只覆盖网络取数; full 分支的 universe 维表读取不计入
                fetch_started = time.perf_counter()
                if custom is not None:
                    latest = kline_sync.fetch_intraday_custom_latest(custom, provider_name)
                    df, requests = latest if latest is not None else (pl.DataFrame(), 0)
                else:
                    df, requests = kline_sync.fetch_intraday_universe_increment()
                self._state.last_symbols = (
                    df["symbol"].n_unique() if not df.is_empty() else 0
                )
            else:
                symbols = self._universe()
                self._state.last_symbols = len(symbols)
                if not symbols:
                    self._state.last_error = "empty universe (instruments 未加载)"
                    logger.warning("全量分钟[%s] 本轮中止: 标的池为空 (instruments 未加载)", mode_label)
                    return
                fetch_started = time.perf_counter()
                if custom is not None:
                    df, requests = kline_sync.fetch_intraday_custom_batch(
                        custom, provider_name, symbols,
                    )
                else:
                    capset = getattr(self._app_state, "capabilities", None) if self._app_state else None
                    df, requests = kline_sync.fetch_intraday_full_market_burst(symbols, capset)
            fetch_ms = (time.perf_counter() - fetch_started) * 1000
            if df.is_empty():
                self._state.last_requests = requests
                self._empty_rounds += 1
                self._state.last_error = f"intraday {mode} returned no data"
                logger.warning(
                    "全量分钟[%s] 本轮返回空数据: %d 请求, 取数 %.0fms",
                    mode_label, requests, fetch_ms,
                )
                return
            self._empty_rounds = 0
            extra_requests = 0
            attempted: set[str] = set()
            if mode == "increment":
                df, extra_requests, attempted = self._repair_symbol_coverage(
                    custom, provider_name, df,
                )
            self._state.last_requests = requests + extra_requests
            self._state.last_symbols = df["symbol"].n_unique() if not df.is_empty() else 0
            write_started = time.perf_counter()
            written = kline_sync._write_minute_partition(
                df, self._repo.store.data_dir / "kline_minute",
            )
            self._record_raw_day_sidecar(df, written)
            write_ms = (time.perf_counter() - write_started) * 1000
            day = cn_today()
            self._record_active(df, day)
            if mode == "full":
                self._confirmed_symbols = list(symbols)
            # 写盘后基于最新磁盘逐只统计统一计算真实未消除缺口 (覆盖尾根滞后/内部洞/前段缺口):
            # 节流窗口内未重试的标的缺口仍如实保留, 补齐后自动归零; unknown 口径保持不干预
            if unknown_conv:
                self._coverage_gaps = set()
            else:
                post_stats = self._today_disk_stats()
                bar_gaps = {
                    s for s, (lo, hi, n) in post_stats.items()
                    if self._symbol_needs_catchup(s, lo, hi, n)
                }
                missing_unconfirmed: set[str] = set()
                if mode == "increment":
                    now_ts = cn_now().timestamp()
                    active_missing = self._active_verified_missing(now_ts)
                    # 本轮 attempted 与上轮遗留仍在缺口集中的未落盘标的: 节流/单轮失败期间如实保留
                    missing_unconfirmed = (
                        (attempted | self._coverage_gaps) - set(post_stats) - active_missing
                    )
                self._coverage_gaps = bar_gaps | missing_unconfirmed

            self._state.rounds += 1
            self._state.last_round_at = time.time()
            self._state.last_round_ms = (time.perf_counter() - t0) * 1000
            self._state.last_rows = written
            self._state.last_mode = mode
            self._state.last_error = None
            logger.info(
                "全量分钟[%s] 第 %d 轮: 取数 %.0fms (%d 请求, %d 标的), "
                "落盘 %.0fms (%d 行), 总计 %.0fms",
                mode_label, self._state.rounds, fetch_ms, self._state.last_requests,
                self._state.last_symbols, write_ms, written, self._state.last_round_ms,
            )

    def _record_raw_day_sidecar(self, df: pl.DataFrame, written: int) -> None:
        """minute_refresh 落盘的是原始口径分钟: 成功写入当日分区后原子写 sidecar,
        终结新分区"无标记裸奔" (读取/写入守卫按日识别 basis=raw)。"""
        try:
            data_dir = Path(self._repo.store.data_dir)
            minute_root = data_dir / "kline_minute"
            if written <= 0 or df.is_empty() or "datetime" not in df.columns:
                return
            if not minute_root.is_dir():
                return
            days = sorted({
                d for d in df.select(pl.col("datetime").dt.date()).to_series().to_list()
                if d is not None
            })
            for day in days:
                row_count = (
                    written if len(days) == 1
                    else _parquet_row_count(minute_root / f"date={day.isoformat()}" / "part.parquet")
                )
                minute_adjust.write_day_basis(
                    data_dir,
                    day,
                    basis="raw",
                    source="minute_refresh",
                    row_count=row_count,
                    caliber_ok=None,
                    caliber_note=None,
                )
        except Exception as e:  # noqa: BLE001 — sidecar 写入失败不影响落盘主流程
            logger.warning("minute_refresh raw day sidecar 写入失败: %s", e)

    def _universe(self) -> list[str]:
        """全市场 A 股标的 (instruments 维表, 与盘后分钟同步同一来源)。"""
        inst = self._repo.get_instruments()
        if inst.is_empty() or "symbol" not in inst.columns:
            return []
        return inst["symbol"].cast(pl.Utf8).unique().sort().to_list()

    # ------------------------------------------------------------------
    # 状态
    # ------------------------------------------------------------------

    def is_healthy(self) -> bool:
        """读侧 freshness 判定: 本地 kline_minute 分区是否正被服务持续写入。

        条件: 偏好开启 + 轮询线程存活 + 最近一轮距现在 ≤ max(2*间隔, 30s)。
        健康时消费方 (自选分时等) 可信任本地分区、跳过批量补拉;
        连续失败轮不更新 last_round_at → 自动超时判不健康, 无需单独盯 last_error。
        """
        try:
            if not preferences.get_minute_refresh_enabled():
                return False
        except Exception:  # noqa: BLE001 — 偏好文件异常按不健康处理
            return False
        if self._thread is None or not self._thread.is_alive():
            return False
        last = self._state.last_round_at
        if last is None:
            return False
        interval = preferences.get_minute_refresh_interval()
        return (time.time() - float(last)) <= max(2.0 * interval, 30.0)

    def status(self) -> dict[str, Any]:
        import contextlib

        with contextlib.suppress(Exception):
            enabled = preferences.get_minute_refresh_enabled()
        running = self._thread is not None and self._thread.is_alive()
        gate = self._gate_reason()
        return {
            "enabled": enabled,
            "running": running,
            "healthy": self.is_healthy(),
            "provider": self.active_provider(),
            "provider_effective": self._resolve_custom()[1],
            "repair_only": self.repair_only(),
            "interval_seconds": preferences.get_minute_refresh_interval(),
            "capability_ok": self.capability_ok(),
            "in_trading_hours": _in_continuous_session(),
            "gate_reason": gate if (enabled and running) else (gate or "disabled"),
            "rounds": self._state.rounds,
            "last_round_at": self._state.last_round_at,
            "last_round_ms": self._state.last_round_ms,
            "last_rows": self._state.last_rows,
            "last_symbols": self._state.last_symbols,
            "last_requests": self._state.last_requests,
            "last_mode": self._state.last_mode,
            "coverage_gaps": len(self._coverage_gaps),
            "active_symbols": len(self._active_symbols),
            "next_round_at": self._state.next_round_at,
            "last_error": self._state.last_error,
        }

    def trigger_manual_round(self) -> dict[str, Any]:
        """手动触发一轮 (无视时段门控, 但仍受能力门控); 供状态页「立即刷新」。"""
        if not self.capability_ok():
            return {"ok": False, "reason": self._gate_reason() or "capability"}
        threading.Thread(target=self._run_round, daemon=True, name="minute-refresh-manual").start()
        return {"ok": True}
