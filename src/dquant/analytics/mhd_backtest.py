"""MHD 多周期历史绩效回测。

使用与实盘 MHD 完全相同的 ``detect_mhd`` 信号、ATR 初始止损和 ATR 移动止损，
对 5m/15m/1H/4H/1D 逐周期做可重复的历史模拟，并把结果写入 ``backtest_runs`` 表，
供 API 和前端展示“哪个周期收益最高”。
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from dataclasses import asdict, dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from dquant.contracts import CandleBar
from dquant.core.indicators import atr as atr_series
from dquant.core.mhd import MHDConfig, detect_mhd
from dquant.db.models import BacktestRunModel, Base
from dquant.strategies.atr_stop import initial_stop, trailing_stop

DEFAULT_TIMEFRAMES = ("5m", "15m", "1H", "4H", "1D")
DEFAULT_MAX_BARS = 5000
DEFAULT_ATR_MULT = Decimal("2.5")


@dataclass(frozen=True)
class MHDTrade:
    inst_id: str
    side: str
    entry_ts_ms: int
    exit_ts_ms: int
    entry_price: float
    exit_price: float
    return_pct: float
    bars_held: int
    reason: str


@dataclass
class MHDTimeframeStats:
    timeframe: str
    entry_mode: str
    bars: int
    instruments: int
    signals: int
    trades: int
    wins: int
    win_rate_pct: float
    total_return_pct: float
    avg_return_pct: float
    max_drawdown_pct: float
    profit_factor: float | None
    avg_hold_bars: float
    portfolio_slots: int = 1
    skipped_by_capacity: int = 0
    trades_detail: list[MHDTrade] = field(default_factory=list)
    per_instrument: dict[str, dict[str, Any]] = field(default_factory=dict)

    def to_dict(self, *, include_trades: bool = False) -> dict[str, Any]:
        data = asdict(self)
        if not include_trades:
            data.pop("trades_detail", None)
        return data


def _db_path() -> Path:
    raw = os.environ.get("DQUANT_ENGINE_DB", "data/engine.db")
    path = Path(raw)
    if not path.is_absolute():
        path = Path.cwd() / path
    return path


def _load_candles(
    con: sqlite3.Connection, inst_id: str, timeframe: str, max_bars: int
) -> list[tuple]:
    rows = con.execute(
        "SELECT ts_ms, open, high, low, close, vol, vol_quote FROM candles "
        "WHERE inst_id=? AND bar=? AND confirmed=1 ORDER BY ts_ms",
        (inst_id, timeframe),
    ).fetchall()
    return rows[-max_bars:]


def _instrument_ids(
    con: sqlite3.Connection, timeframe: str, requested: list[str] | None
) -> list[str]:
    if requested:
        return [str(item) for item in requested if item]
    rows = con.execute(
        "SELECT DISTINCT inst_id FROM candles WHERE bar=? ORDER BY inst_id", (timeframe,)
    ).fetchall()
    return [str(row[0]) for row in rows]


def _simulate_body(
    inst_id: str,
    timeframe: str,
    rows: list[tuple],
    rr_ratio: float = 1.0,
    *,
    mhd_filter: bool = True,
    mhd_filter_lookback: int = 20,
    fee_rate: float = 0.0,
    slippage_rate: float = 0.0,
) -> tuple[list[MHDTrade], int]:
    """固定盈亏比的新入场逻辑。

    实心阴线 → 虚心阳线的第一根阳线收盘开多；
    虚心阳线 → 实心阴线的第一根阴线收盘开空。
    止损放在入场 K 线的最低/最高点，止盈为 ``rr_ratio`` R。
    ``mhd_filter`` 开启时，只接受最近 ``mhd_filter_lookback`` 根内已有
    同方向 MHD 背离确认的 K 线反转信号。
    """

    del timeframe
    if rr_ratio <= 0:
        raise ValueError("rr_ratio must be positive")
    if fee_rate < 0 or slippage_rate < 0:
        raise ValueError("fee_rate and slippage_rate must not be negative")
    if len(rows) < 3:
        return [], 0
    opens = [float(row[1]) for row in rows]
    highs = [float(row[2]) for row in rows]
    lows = [float(row[3]) for row in rows]
    closes = [float(row[4]) for row in rows]
    ts = [int(row[0]) for row in rows]
    body = [
        1 if closes[i] > opens[i] else (-1 if closes[i] < opens[i] else 0)
        for i in range(len(rows))
    ]
    mhd_signals = ()
    if mhd_filter:
        mhd_signals = detect_mhd(highs, lows, closes, MHDConfig()).signals

    def mhd_confirmed(side: str, index: int) -> bool:
        if not mhd_filter:
            return True
        expected = "bottom" if side == "long" else "top"
        return any(
            signal.kind == expected
            and 0 <= index - signal.confirmed_index <= mhd_filter_lookback
            for signal in mhd_signals
        )

    signals = sum(
        1
        for i in range(1, len(rows))
        if body[i] != 0 and body[i - 1] != 0 and body[i] != body[i - 1]
    )
    trades: list[MHDTrade] = []
    index = 1
    while index < len(rows) - 1:
        if body[index] == 0 or body[index - 1] == 0 or body[index] == body[index - 1]:
            index += 1
            continue
        side = "long" if body[index] == 1 else "short"
        if not mhd_confirmed(side, index):
            index += 1
            continue
        raw_entry = closes[index]
        entry = (
            raw_entry * (1.0 + slippage_rate)
            if side == "long"
            else raw_entry * (1.0 - slippage_rate)
        )
        stop = lows[index] if side == "long" else highs[index]
        risk = abs(raw_entry - stop)
        if entry <= 0 or risk <= 0:
            index += 1
            continue
        target = (
            raw_entry + float(rr_ratio) * risk
            if side == "long"
            else raw_entry - float(rr_ratio) * risk
        )
        exit_index = len(rows) - 1
        raw_exit = closes[-1]
        reason = "end_of_data"
        for j in range(index + 1, len(rows)):
            if side == "long":
                if lows[j] <= stop:
                    exit_index = j
                    raw_exit = min(opens[j], stop)
                    reason = "stop_1r"
                    break
                if highs[j] >= target:
                    exit_index = j
                    raw_exit = max(opens[j], target)
                    reason = f"target_{rr_ratio:g}r"
                    break
            else:
                if highs[j] >= stop:
                    exit_index = j
                    raw_exit = max(opens[j], stop)
                    reason = "stop_1r"
                    break
                if lows[j] <= target:
                    exit_index = j
                    raw_exit = min(opens[j], target)
                    reason = f"target_{rr_ratio:g}r"
                    break
        exit_price = (
            raw_exit * (1.0 - slippage_rate)
            if side == "long"
            else raw_exit * (1.0 + slippage_rate)
        )
        raw_return = (exit_price - entry) / entry * 100
        if side == "short":
            raw_return = -raw_return
        net_return = raw_return - 2.0 * fee_rate * 100.0
        trades.append(
            MHDTrade(
                inst_id=inst_id,
                side=side,
                entry_ts_ms=ts[index],
                exit_ts_ms=ts[exit_index],
                entry_price=entry,
                exit_price=exit_price,
                return_pct=net_return,
                bars_held=exit_index - index,
                reason=reason,
            )
        )
        index = exit_index + 1
    return trades, signals


def _simulate_mhd_body(
    inst_id: str,
    timeframe: str,
    rows: list[tuple],
    *,
    rr_ratio: float = 1.0,
    entry_window: int = 20,
    fee_rate: float = 0.0,
    slippage_rate: float = 0.0,
) -> tuple[list[MHDTrade], int]:
    """在现有 MHD 因子方向上，用实心转虚心作为入场触发。

    MHD 底背离 → 等第一根“实心阴线转虚心阳线”的 K 线开多；
    MHD 顶背离 → 等第一根“虚心阳线转实心阴线”的 K 线开空。
    止损为入场 K 线低/高点，止盈为 rr_ratio R，固定仓位。
    """

    del timeframe
    if rr_ratio <= 0 or entry_window < 1:
        raise ValueError("rr_ratio and entry_window must be positive")
    if len(rows) < 3:
        return [], 0
    opens = [float(row[1]) for row in rows]
    highs = [float(row[2]) for row in rows]
    lows = [float(row[3]) for row in rows]
    closes = [float(row[4]) for row in rows]
    ts = [int(row[0]) for row in rows]
    body = [
        1 if closes[i] > opens[i] else (-1 if closes[i] < opens[i] else 0)
        for i in range(len(rows))
    ]
    result = detect_mhd(highs, lows, closes, MHDConfig())
    signals = sorted(result.signals, key=lambda item: (item.confirmed_index, item.d))
    trades: list[MHDTrade] = []
    last_exit_index = -1
    for signal in signals:
        if signal.confirmed_index <= last_exit_index or signal.confirmed_index >= len(rows) - 1:
            continue
        side = "long" if signal.kind == "bottom" else "short"
        expected = 1 if side == "long" else -1
        entry_index: int | None = None
        start = max(1, signal.confirmed_index)
        end = min(len(rows) - 1, signal.confirmed_index + entry_window + 1)
        for j in range(start, end):
            if body[j] == expected and body[j - 1] == -expected:
                entry_index = j
                break
        if entry_index is None or entry_index >= len(rows) - 1:
            continue
        raw_entry = closes[entry_index]
        entry = (
            raw_entry * (1.0 + slippage_rate)
            if side == "long"
            else raw_entry * (1.0 - slippage_rate)
        )
        stop = lows[entry_index] if side == "long" else highs[entry_index]
        risk = abs(raw_entry - stop)
        if entry <= 0 or risk <= 0:
            continue
        target = (
            raw_entry + float(rr_ratio) * risk
            if side == "long"
            else raw_entry - float(rr_ratio) * risk
        )
        exit_index = len(rows) - 1
        raw_exit = closes[-1]
        reason = "end_of_data"
        for j in range(entry_index + 1, len(rows)):
            if side == "long":
                if lows[j] <= stop:
                    exit_index = j
                    raw_exit = min(opens[j], stop)
                    reason = "stop_1r"
                    break
                if highs[j] >= target:
                    exit_index = j
                    raw_exit = max(opens[j], target)
                    reason = f"target_{rr_ratio:g}r"
                    break
            else:
                if highs[j] >= stop:
                    exit_index = j
                    raw_exit = max(opens[j], stop)
                    reason = "stop_1r"
                    break
                if lows[j] <= target:
                    exit_index = j
                    raw_exit = min(opens[j], target)
                    reason = f"target_{rr_ratio:g}r"
                    break
        exit_price = (
            raw_exit * (1.0 - slippage_rate)
            if side == "long"
            else raw_exit * (1.0 + slippage_rate)
        )
        raw_return = (exit_price - entry) / entry * 100
        if side == "short":
            raw_return = -raw_return
        net_return = raw_return - 2.0 * fee_rate * 100.0
        trades.append(
            MHDTrade(
                inst_id=inst_id,
                side=side,
                entry_ts_ms=ts[entry_index],
                exit_ts_ms=ts[exit_index],
                entry_price=entry,
                exit_price=exit_price,
                return_pct=net_return,
                bars_held=exit_index - entry_index,
                reason=reason,
            )
        )
        last_exit_index = exit_index
    return trades, len(signals)


def _simulate_instrument(
    inst_id: str,
    timeframe: str,
    rows: list[tuple],
    config: MHDConfig,
    atr_mult: Decimal,
    *,
    atr_period: int = 14,
    fee_rate: float = 0.0,
    slippage_rate: float = 0.0,
    funding_rate_8h: float = 0.0,
) -> tuple[list[MHDTrade], int]:
    if len(rows) < config.warmup_bars + 10:
        return [], 0
    opens = [float(row[1]) for row in rows]
    highs = [float(row[2]) for row in rows]
    lows = [float(row[3]) for row in rows]
    closes = [float(row[4]) for row in rows]
    ts = [int(row[0]) for row in rows]
    result = detect_mhd(highs, lows, closes, config)
    atr_values = atr_series(highs, lows, closes, atr_period)
    signals = sorted(result.signals, key=lambda item: (item.confirmed_index, item.d))
    trades: list[MHDTrade] = []
    last_exit_index = -1
    for signal in signals:
        entry_index = signal.confirmed_index
        if entry_index <= last_exit_index or entry_index >= len(rows) - 1:
            continue
        raw_entry = closes[entry_index]
        entry = (
            raw_entry * (1.0 + slippage_rate)
            if signal.kind == "bottom"
            else raw_entry * (1.0 - slippage_rate)
        )
        atr_entry = atr_values[entry_index]
        if not (atr_entry == atr_entry) or atr_entry <= 0:
            continue
        side = "short" if signal.kind == "top" else "long"
        try:
            stop = initial_stop(
                side, Decimal(str(entry)), Decimal(str(float(atr_entry))), atr_mult
            )
        except ValueError:
            continue
        exit_index = len(rows) - 1
        raw_exit = closes[-1]
        reason = "end_of_data"
        # 严守因果律：先用上一根已收盘 K 线推算出的旧止损检查当前 K 线是否触发，
        # 仅当当前 K 线收盘未止损时，才用当前 K 线高低点与 ATR 更新下一根使用的移动止损。
        best_price = raw_entry
        for index in range(entry_index + 1, len(rows)):
            if side == "long":
                if lows[index] <= float(stop):
                    exit_index = index
                    raw_exit = min(opens[index], float(stop))
                    reason = "atr_stop"
                    break
                best_price = max(best_price, highs[index])
            else:
                if highs[index] >= float(stop):
                    exit_index = index
                    raw_exit = max(opens[index], float(stop))
                    reason = "atr_stop"
                    break
                best_price = min(best_price, lows[index])

            atr_now = atr_values[index]
            if not (atr_now == atr_now) or atr_now <= 0:
                atr_now = atr_entry
            atr_decimal = Decimal(str(float(atr_now)))
            stop = trailing_stop(
                side, Decimal(str(best_price)), atr_decimal, atr_mult, stop
            )
        exit_price = (
            raw_exit * (1.0 - slippage_rate)
            if side == "long"
            else raw_exit * (1.0 + slippage_rate)
        )
        if entry <= 0 or exit_price <= 0:
            continue
        raw_return = (exit_price - entry) / entry * 100
        if side == "short":
            raw_return = -raw_return
        net_return = raw_return - 2.0 * fee_rate * 100.0
        funding_periods = max(0.0, (ts[exit_index] - ts[entry_index]) / (8 * 3_600_000))
        funding_pct = funding_rate_8h * funding_periods * 100.0
        net_return = net_return - funding_pct if side == "long" else net_return + funding_pct
        trades.append(
            MHDTrade(
                inst_id=inst_id,
                side=side,
                entry_ts_ms=ts[entry_index],
                exit_ts_ms=ts[exit_index],
                entry_price=entry,
                exit_price=exit_price,
                return_pct=net_return,
                bars_held=exit_index - entry_index,
                reason=reason,
            )
        )
        last_exit_index = exit_index
    return trades, len(result.signals)


def _build_stats(
    timeframe: str,
    entry_mode: str,
    trades: list[MHDTrade],
    signals: int,
    bars: int,
    instruments: int,
    per_instrument: dict[str, dict[str, Any]],
    *,
    max_positions: int = 3,
) -> MHDTimeframeStats:
    """按时间顺序模拟组合槽位与真实资金占用，杜绝多币种并发交易叠乘虚高。"""

    candidates = sorted(trades, key=lambda item: (item.entry_ts_ms, item.inst_id))
    slots = 1 if instruments <= 1 else max(1, min(instruments, max_positions))
    slot_weight = 1.0 / slots

    active: list[MHDTrade] = []
    executed: list[MHDTrade] = []
    skipped_by_capacity = 0
    equity = 1.0
    peak = 1.0
    max_drawdown = 0.0

    def _settle_trade(trade: MHDTrade) -> None:
        nonlocal equity, peak, max_drawdown
        portfolio_r = (trade.return_pct / 100.0) * slot_weight
        equity = max(0.0, equity * (1.0 + portfolio_r))
        peak = max(peak, equity)
        if peak > 0:
            max_drawdown = max(max_drawdown, (peak - equity) / peak * 100.0)

    for trade in candidates:
        due = sorted(
            [item for item in active if item.exit_ts_ms <= trade.entry_ts_ms],
            key=lambda item: (item.exit_ts_ms, item.inst_id),
        )
        if due:
            due_ids = {id(item) for item in due}
            active = [item for item in active if id(item) not in due_ids]
            for closed in due:
                _settle_trade(closed)
        if len(active) >= slots or any(item.inst_id == trade.inst_id for item in active):
            skipped_by_capacity += 1
            continue
        active.append(trade)
        executed.append(trade)

    for remaining in sorted(active, key=lambda item: (item.exit_ts_ms, item.inst_id)):
        _settle_trade(remaining)

    wins = sum(1 for trade in executed if trade.return_pct > 0)
    sum_returns = sum(trade.return_pct for trade in executed)
    gross_profit = sum(trade.return_pct for trade in executed if trade.return_pct > 0)
    gross_loss = sum(trade.return_pct for trade in executed if trade.return_pct < 0)
    count = len(executed)
    total_return = (equity - 1.0) * 100.0 if equity > 0 else -100.0
    profit_factor = (
        gross_profit / abs(gross_loss)
        if gross_loss < 0
        else (999.0 if gross_profit > 0 else None)
    )
    return MHDTimeframeStats(
        timeframe=timeframe,
        entry_mode=entry_mode,
        bars=bars,
        instruments=instruments,
        signals=signals,
        trades=count,
        wins=wins,
        win_rate_pct=(wins / count * 100.0) if count else 0.0,
        total_return_pct=total_return,
        avg_return_pct=(sum_returns / count) if count else 0.0,
        max_drawdown_pct=max_drawdown,
        profit_factor=profit_factor,
        avg_hold_bars=(sum(t.bars_held for t in executed) / count) if count else 0.0,
        portfolio_slots=slots,
        skipped_by_capacity=skipped_by_capacity,
        trades_detail=executed,
        per_instrument=per_instrument,
    )


def run_mhd_backtests(
    *,
    timeframes: list[str] | None = None,
    inst_ids: list[str] | None = None,
    max_bars: int = DEFAULT_MAX_BARS,
    atr_mult: Decimal = DEFAULT_ATR_MULT,
    atr_period: int = 14,
    entry_mode: str = "mhd",
    rr_ratio: float = 1.0,
    mhd_filter: bool = True,
    mhd_filter_lookback: int = 20,
    entry_window: int = 20,
    fee_rate: float = 0.0005,
    slippage_rate: float = 0.0002,
    funding_rate_8h: float = 0.0001,
    max_positions: int = 3,
    persist: bool = True,
) -> list[MHDTimeframeStats]:
    """对指定周期执行历史回测；mhd_body = MHD 方向 + 实心转虚心入场 + 固定盈亏比。"""

    if entry_mode not in {"body", "mhd", "mhd_body"}:
        raise ValueError("entry_mode must be body, mhd or mhd_body")
    if rr_ratio <= 0:
        raise ValueError("rr_ratio must be positive")
    if atr_period < 2 or atr_period > 200:
        raise ValueError("atr_period must be between 2 and 200")
    if fee_rate < 0 or slippage_rate < 0:
        raise ValueError("fee_rate and slippage_rate must not be negative")

    selected_timeframes = [tf for tf in (timeframes or DEFAULT_TIMEFRAMES)]
    valid = {bar.value for bar in CandleBar}
    selected_timeframes = [tf for tf in selected_timeframes if tf in valid]
    db_path = _db_path()
    con = sqlite3.connect(db_path)
    stats_list: list[MHDTimeframeStats] = []
    try:
        for timeframe in selected_timeframes:
            instruments = _instrument_ids(con, timeframe, inst_ids)
            all_trades: list[MHDTrade] = []
            per_instrument: dict[str, dict[str, Any]] = {}
            total_signals = 0
            total_bars = 0
            for inst_id in instruments:
                rows = _load_candles(con, inst_id, timeframe, max_bars)
                if entry_mode == "mhd_body":
                    trades, signal_count = _simulate_mhd_body(
                        inst_id,
                        timeframe,
                        rows,
                        rr_ratio=rr_ratio,
                        entry_window=entry_window,
                        fee_rate=fee_rate,
                        slippage_rate=slippage_rate,
                    )
                elif entry_mode == "body":
                    trades, signal_count = _simulate_body(
                        inst_id,
                        timeframe,
                        rows,
                        rr_ratio=rr_ratio,
                        mhd_filter=mhd_filter,
                        mhd_filter_lookback=mhd_filter_lookback,
                        fee_rate=fee_rate,
                        slippage_rate=slippage_rate,
                    )
                else:
                    trades, signal_count = _simulate_instrument(
                        inst_id,
                        timeframe,
                        rows,
                        MHDConfig(),
                        atr_mult,
                        atr_period=atr_period,
                        fee_rate=fee_rate,
                        slippage_rate=slippage_rate,
                        funding_rate_8h=funding_rate_8h,
                    )
                total_signals += signal_count
                total_bars = max(total_bars, len(rows))
                all_trades.extend(trades)
                per_instrument[inst_id] = {
                    "bars": len(rows),
                    "signals": signal_count,
                    "trades": len(trades),
                    "return_pct": sum(t.return_pct for t in trades),
                }
            stats_list.append(
                _build_stats(
                    timeframe,
                    entry_mode,
                    all_trades,
                    total_signals,
                    total_bars,
                    len(instruments),
                    per_instrument,
                    max_positions=max_positions,
                )
            )
    finally:
        con.close()

    if persist and stats_list:
        _persist_results(
            stats_list,
            max_bars=max_bars,
            atr_mult=atr_mult,
            atr_period=atr_period,
            entry_mode=entry_mode,
            rr_ratio=rr_ratio,
            mhd_filter=mhd_filter,
            mhd_filter_lookback=mhd_filter_lookback,
            entry_window=entry_window,
            fee_rate=fee_rate,
            slippage_rate=slippage_rate,
            funding_rate_8h=funding_rate_8h,
        )
    return stats_list


def _persist_results(
    stats_list: list[MHDTimeframeStats],
    *,
    max_bars: int,
    atr_mult: Decimal,
    atr_period: int,
    entry_mode: str,
    rr_ratio: float,
    mhd_filter: bool,
    mhd_filter_lookback: int,
    entry_window: int,
    fee_rate: float,
    slippage_rate: float,
    funding_rate_8h: float,
) -> None:
    db_path = _db_path()
    engine = create_engine(f"sqlite:///{db_path.as_posix()}", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(engine, future=True)
    now_ms = int(time.time() * 1000)
    with session_factory() as session:
        for stats in stats_list:
            run_id = f"mhd-{stats.timeframe}-{now_ms}"
            session.merge(
                BacktestRunModel(
                    run_id=run_id,
                    strategy="MHD",
                    params={
                        "timeframe": stats.timeframe,
                        "entry_mode": entry_mode,
                        "rr_ratio": rr_ratio,
                        "mhd_filter": mhd_filter,
                        "mhd_filter_lookback": mhd_filter_lookback,
                        "entry_window": entry_window,
                        "fee_rate": fee_rate,
                        "slippage_rate": slippage_rate,
                        "funding_rate_8h": funding_rate_8h,
                        "max_bars": max_bars,
                        "atr_mult": float(atr_mult),
                        "atr_period": atr_period,
                    },
                    period=f"last {max_bars} bars",
                    metrics_json={
                        "created_ts_ms": now_ms,
                        "metrics": stats.to_dict(include_trades=stats.timeframe == "1H"),
                    },
                    report_path=None,
                )
            )
        session.commit()
    engine.dispose()


def latest_results() -> list[dict[str, Any]]:
    """返回每个周期最近一次回测记录（按周期去重）。"""

    db_path = _db_path()
    if not db_path.is_file():
        return []
    engine = create_engine(f"sqlite:///{db_path.as_posix()}", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(engine, future=True)
    latest: dict[str, dict[str, Any]] = {}
    try:
        with session_factory() as session:
            rows = session.execute(
                select(BacktestRunModel)
                .where(BacktestRunModel.strategy == "MHD")
                .order_by(BacktestRunModel.run_id.desc())
            ).scalars()
            for row in rows:
                try:
                    payload = json.loads(json.dumps(row.metrics_json, default=str))
                    metrics = payload.get("metrics", {})
                    timeframe = str(metrics.get("timeframe", ""))
                    if timeframe and timeframe not in latest:
                        latest[timeframe] = {
                            "run_id": row.run_id,
                            "timeframe": timeframe,
                            "created_ts_ms": payload.get("created_ts_ms"),
                            "params": row.params,
                            "metrics": metrics,
                        }
                except Exception:  # noqa: BLE001
                    continue
    finally:
        try:
            session.close()
        except Exception:  # noqa: BLE001
            pass
        engine.dispose()
    order = {tf: i for i, tf in enumerate(DEFAULT_TIMEFRAMES)}
    return sorted(latest.values(), key=lambda item: order.get(item["timeframe"], 99))


def latest_trades(timeframe: str = "1H", entry_mode: str = "mhd") -> list[dict[str, Any]]:
    """读取某周期、某入场模式最近一次回测保存的逐笔交易。"""

    db_path = _db_path()
    if not db_path.is_file():
        return []
    engine = create_engine(f"sqlite:///{db_path.as_posix()}", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(engine, future=True)
    try:
        with session_factory() as session:
            rows = session.execute(
                select(BacktestRunModel)
                .where(BacktestRunModel.strategy == "MHD")
                .where(BacktestRunModel.run_id.like(f"mhd-{timeframe}-%"))
                .order_by(BacktestRunModel.run_id.desc())
            ).scalars()
            for row in rows:
                params = row.params if isinstance(row.params, dict) else {}
                if params.get("entry_mode") != entry_mode:
                    continue
                payload = row.metrics_json or {}
                metrics = payload.get("metrics", {}) if isinstance(payload, dict) else {}
                trades = metrics.get("trades_detail")
                if isinstance(trades, list):
                    return trades
    finally:
        engine.dispose()
    return []


__all__ = [
    "DEFAULT_TIMEFRAMES",
    "MHDTimeframeStats",
    "latest_results",
    "latest_trades",
    "run_mhd_backtests",
]

