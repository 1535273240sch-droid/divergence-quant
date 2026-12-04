"""回归测试：MHD 回测防前视偏差、多币种槽位仿真、风控风险上限及引擎实盘安全接线。"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from types import SimpleNamespace

import numpy as np
import pytest

from dquant.analytics.mhd_backtest import (
    MHDTrade,
    _build_stats,
    _simulate_instrument,
)
from dquant.contracts import (
    AIAction,
    AIReview,
    CandleBar,
    Instrument,
    InstrumentState,
    InstrumentType,
    PositionSide,
    RegimeState,
    Signal,
    SignalAction,
    SignalSide,
)
from dquant.core.mhd import MHDConfig, MHDResult, MHDSignal
from dquant.risk.calculator import calculate_fixed_fraction_size
from dquant.risk.manager import MarketRiskContext, RiskConfig, RiskManager, RiskRequest
from dquant.scheduler.engine import EngineOptions, TradingEngine


def _inst(inst_id: str = "ETH-USDT-SWAP") -> Instrument:
    return Instrument(
        inst_id=inst_id,
        inst_type=InstrumentType.SWAP,
        base=inst_id.split("-")[0],
        quote="USDT",
        ct_val=Decimal("1"),
        lot_sz=Decimal("1"),
        min_sz=Decimal("1"),
        tick_sz=Decimal("0.1"),
        state=InstrumentState.LIVE,
    )


def _signal(inst_id: str = "ETH-USDT-SWAP", ts_ms: int = 1_800_000_000_000) -> Signal:
    return Signal(
        signal_id=f"MHD:test:{inst_id}:long:{ts_ms}",
        inst_id=inst_id,
        side=SignalSide.LONG,
        action=SignalAction.OPEN,
        entry_type="market",
        price=Decimal("100"),
        stop_loss=Decimal("90"),
        take_profits=[],
        reason="test",
        strategy_name="MHD",
        created_ts_ms=ts_ms,
    )


def test_mhd_backtest_no_intrabar_trailing_lookahead(monkeypatch) -> None:
    """当根 K 线冲高回落时，必须先用上一根已确认的旧止损检查触发，不能用当根高点提前抬高止损。"""

    import dquant.analytics.mhd_backtest as bt

    # 构造 160 根 K 线；在第 140 根确认底背离开多 (entry=100, ATR=2, 初始止损=100-5=95)
    # 第 141 根：open=100, high=120, low=96, close=105
    # 若存在同根前视，会先拿 high=120 抬高止损到 115，然后判定 low=96 <= 115 在第 141 根就被止损；
    # 正确因果逻辑下，第 141 根检查旧止损 95 (low=96 > 95 未触发)，收盘后才抬高止损供第 142 根使用。
    n = 160
    rows = []
    for i in range(n):
        ts = i * 3_600_000
        open_px, high_px, low_px, close_px = 100.0, 101.0, 99.0, 100.0
        if i == 141:
            open_px, high_px, low_px, close_px = 100.0, 120.0, 96.0, 105.0
        elif i >= 142:
            open_px, high_px, low_px, close_px = 119.0, 122.0, 118.0, 120.0
        rows.append((ts, open_px, high_px, low_px, close_px, 100.0, 10000.0))

    sig = MHDSignal(
        kind="bottom",
        swing_index=137,
        confirmed_index=140,
        price=99.0,
        hist=-1.0,
        d_pair=1.5,
        d_peak=None,
        d=1.5,
        reference="pair",
        reference_index=130,
        pm=-0.5,
        hm=1.0,
    )
    monkeypatch.setattr(
        bt,
        "detect_mhd",
        lambda highs, lows, closes, cfg: MHDResult(
            hist=np.zeros(len(closes)),
            atr=np.full(len(closes), 2.0),
            signals=(sig,),
        ),
    )
    monkeypatch.setattr(
        bt,
        "atr_series",
        lambda highs, lows, closes, period: np.full(len(closes), 2.0),
    )

    trades, count = _simulate_instrument(
        "BTC-USDT-SWAP",
        "1H",
        rows,
        MHDConfig(),
        Decimal("2.5"),
        atr_period=14,
        fee_rate=0.0,
        slippage_rate=0.0,
        funding_rate_8h=0.0,
    )
    assert count == 1
    assert len(trades) == 1
    # 未在第 141 根错误止损，一直持有到数据结束盈利约 +20%
    assert trades[0].reason == "end_of_data"
    assert trades[0].exit_price == pytest.approx(120.0)


def test_build_stats_enforces_portfolio_slots_and_no_overcompounding() -> None:
    """多币种并发交易必须按槽位平摊资金且受 max_positions 限制，不能满仓连乘虚高。"""

    concurrent = [
        MHDTrade(
            inst_id=f"COIN{i}-USDT-SWAP",
            side="long",
            entry_ts_ms=1000,
            exit_ts_ms=5000,
            entry_price=100.0,
            exit_price=110.0,
            return_pct=10.0,
            bars_held=4,
            reason="atr_stop",
        )
        for i in range(6)
    ]
    stats = _build_stats(
        "1H",
        "mhd",
        concurrent,
        signals=6,
        bars=500,
        instruments=6,
        per_instrument={},
        max_positions=3,
    )
    assert stats.portfolio_slots == 3
    assert stats.trades == 3
    assert stats.skipped_by_capacity == 3
    # 3 个并发槽位各占 1/3 资金，每笔 +10% 对应组合收益约 (1 + 0.1/3)^3 - 1 ≈ +10.34%
    # （旧逻辑会错误叠乘为 1.1^6 - 1 ≈ 77.16%）
    assert 9.5 <= stats.total_return_pct <= 11.0


def test_fixed_fraction_applies_market_weekend_factors_and_risk_cap() -> None:
    """固定比例仓位必须响应 BTC 过滤、AI 半仓、周末折减及单笔最大风险上限。"""

    saturday_ts = int(datetime(2026, 10, 24, 12, tzinfo=UTC).timestamp() * 1000)
    ai_half = AIReview(
        review_id="r1",
        inst_id="ETH-USDT-SWAP",
        action=AIAction.HALF_SIZE,
        score_delta=0,
        comment_cn="波动放大",
        model_used="mock",
        cost_usd=Decimal("0"),
        created_ts_ms=saturday_ts,
    )
    manager = RiskManager(
        config=RiskConfig(fixed_fraction_risk_cap=Decimal("0.03")),
        instruments={"ETH-USDT-SWAP": _inst()},
    )
    # 权益 10000，50% * 3x = 15000 名义；
    # 叠加 BTC 逆势(0.5) * AI 半仓(0.5) * 周末(0.7) = 0.175 -> 2625 名义 -> 26 张；
    # 止损距离 10%，风险上限 3% * 0.175 * 10000 = 52.5 USDT -> 最多 5 张！
    decision = manager.evaluate(
        RiskRequest(
            signal=_signal(ts_ms=saturday_ts),
            equity=Decimal("10000"),
            instrument=_inst(),
            ts_ms=saturday_ts,
            market=MarketRiskContext(
                btc_regime=RegimeState.DOWNTREND,
                ai_review=ai_half,
            ),
            position_pct=Decimal("0.5"),
            position_multiplier=Decimal("1"),
            leverage=Decimal("3"),
        )
    )
    assert decision.approved is True
    assert decision.qty == Decimal("5")
    assert "risk_cap=0.03" in decision.detail

    # 纯计算器验证单笔 3% 风险上限裁剪
    capped = calculate_fixed_fraction_size(
        equity=Decimal("10000"),
        position_pct=Decimal("0.5"),
        position_multiplier=Decimal("1"),
        leverage=Decimal("3"),
        entry_price=Decimal("100"),
        instrument=_inst(),
        stop_loss_price=Decimal("90"),
        max_risk_fraction=Decimal("0.03"),
    )
    assert capped.risk_capped is True
    assert capped.qty == Decimal("30")  # 30 * (100 - 90) = 300 USDT = 3% 权益


@pytest.mark.asyncio
async def test_engine_protection_replace_places_new_before_canceling_old(tmp_path) -> None:
    """更新移动止损时必须先挂新单成功再撤旧单，新单失败时旧单绝不能被撤销。"""

    engine = TradingEngine(
        EngineOptions(source="synthetic", db_path=str(tmp_path / "e.db"), once=True)
    )
    engine._live_state_path = tmp_path / "live_state.json"
    engine._live_state = {
        "owners": {"BTC-USDT-SWAP:long": "MHD"},
        "protections": {"BTC-USDT-SWAP:long": {"algo_id": "OLD-1", "stop": "95"}},
        "risk_tracking": {},
    }

    events: list[str] = []

    class _FakeGateway:
        def __init__(self, should_fail: bool = False) -> None:
            self.should_fail = should_fail

        async def place_protection_order(self, req) -> str:  # noqa: ANN001
            events.append(f"place:{req.stop_loss}")
            if self.should_fail:
                raise RuntimeError("okx rejected")
            return "NEW-2"

    class _FakeAdapter:
        async def cancel_algo_order(self, inst_id: str, algo_id: str) -> None:
            events.append(f"cancel:{algo_id}")

    engine._adapter = _FakeAdapter()  # type: ignore[assignment]
    engine._gateway = _FakeGateway(should_fail=True)  # type: ignore[assignment]

    ok_fail = await engine._replace_live_protection(
        "BTC-USDT-SWAP", PositionSide.LONG, Decimal("1"), Decimal("98"), "src-1"
    )
    assert ok_fail is False
    assert events == ["place:98"]  # 未撤旧单
    assert engine._live_state["protections"]["BTC-USDT-SWAP:long"]["algo_id"] == "OLD-1"

    events.clear()
    engine._gateway = _FakeGateway(should_fail=False)  # type: ignore[assignment]
    ok_pass = await engine._replace_live_protection(
        "BTC-USDT-SWAP", PositionSide.LONG, Decimal("1"), Decimal("99"), "src-2"
    )
    assert ok_pass is True
    assert events == ["place:99", "cancel:OLD-1"]  # 先挂新单再撤旧单
    assert engine._live_state["protections"]["BTC-USDT-SWAP:long"]["algo_id"] == "NEW-2"


def test_engine_mhd_management_bar_matches_strategy_timeframe(tmp_path) -> None:
    """引擎移动止损周期必须跟随 MHD 配置周期，不再写死 4H。"""

    engine = TradingEngine(
        EngineOptions(source="synthetic", db_path=str(tmp_path / "e.db"), once=True)
    )
    assert (
        engine._mhd_management_bar(SimpleNamespace(params={"timeframe": "1H"}))
        is CandleBar.ONE_HOUR
    )
    assert (
        engine._mhd_management_bar(SimpleNamespace(params={"timeframe": "15m"}))
        is CandleBar.FIFTEEN_MINUTE
    )
    assert (
        engine._mhd_management_bar(SimpleNamespace(params={"timeframe": "AUTO"}))
        is CandleBar.ONE_HOUR
    )
    assert (
        engine._mhd_management_bar(SimpleNamespace(params={"timeframe": "4H"}))
        is CandleBar.FOUR_HOUR
    )


@pytest.mark.asyncio
async def test_engine_builds_real_pnl_and_market_risk_context(tmp_path) -> None:
    """引擎应真实跟踪当日/本周盈亏、峰值权益和 BTC 1H 涨跌幅上下文。"""

    engine = TradingEngine(
        EngineOptions(source="synthetic", db_path=str(tmp_path / "e.db"), once=True)
    )
    engine._live_state_path = tmp_path / "live_state.json"
    engine._live_state = {"owners": {}, "protections": {}, "risk_tracking": {}}
    await engine.collect_once()

    ts_ms = 1_800_000_000_000
    eq1, daily1, weekly1, peak1 = engine._sync_pnl_tracking(ts_ms)
    assert eq1 == Decimal("10000")
    assert daily1 == Decimal("0")
    assert weekly1 == Decimal("0")
    assert peak1 == Decimal("10000")

    engine._paper_realized_pnl = Decimal("-350")
    eq2, daily2, weekly2, peak2 = engine._sync_pnl_tracking(ts_ms + 60_000)
    assert eq2 == Decimal("9650")
    assert daily2 == Decimal("-350")
    assert weekly2 == Decimal("-350")
    assert peak2 == Decimal("10000")

    ctx = engine._build_market_risk_context("ETH-USDT-SWAP", ts_ms)
    assert ctx.btc_one_hour_return is not None
    assert ctx.btc_move_ts_ms is not None
